// Stands in for OpenTofu: does to the fake vendors what the configurations
// under `infra` do to the real ones, and writes a state file as OpenTofu does.
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { STUB_ACTIONS, STUB_ADMIN_SECRETS } from '../../src/auth0/stub.ts';
import { InfrastructureError, PROTECTED_TYPES, type Change, type Infrastructure, type RootRun } from '../../src/infrastructure/infrastructure.ts';
import { readSavedState } from '../../src/infrastructure/saved-state.ts';
import { newId } from './fake-auth0.ts';
import type { FakeWorld } from './fake-world.ts';

type Row = Record<string, any>;

export class FakeTofu implements Infrastructure {
  readonly #w: FakeWorld;
  /** What each run was given, without the ephemeral values. */
  readonly runs: { root: RootRun['root']; variables: RootRun['variables']; imports?: RootRun['imports'] }[] = [];
  /** Whether the admin page's app was ever deleted while the stub still knew it. */
  deletedWhileTold = false;
  constructor(world: FakeWorld) {
    this.#w = world;
  }
  async check(): Promise<void> {}

  async apply(run: RootRun): Promise<Change[]> {
    this.runs.push({ root: run.root, variables: run.variables, imports: run.imports });
    if (this.#w.tofuFails === run.root) throw new InfrastructureError(`OpenTofu's apply for ${run.root} failed`);
    const old = readSavedState(run.state);
    const next = new Map<string, Row>();
    const changes: Change[] = [];
    const v = run.variables as Row;
    const imported = (address: string): string | undefined => run.imports?.find((i) => i.address === address)?.id;
    /** The ID of what is there already, by the state or an import, or of a new one. */
    const upsert = (address: string, exists: (id: string) => boolean, make: () => string, attributes: Row = {}): string => {
      const before = old.attributes(address)?.['id'] as string | undefined ?? imported(address);
      if (imported(address) !== undefined && !old.has(address)) changes.push({ address, action: 'took in' });
      const there = before !== undefined && exists(before);
      const id = there ? before : make();
      if (!there) changes.push({ address, action: 'made' });
      else if (old.has(address) && Object.entries(attributes).some(([k, v]) => JSON.stringify(old.attributes(address)![k]) !== JSON.stringify(v))) changes.push({ address, action: 'changed' });
      next.set(address, { id, ...attributes });
      return id;
    };
    const fail = this[run.root === 'cloud-run' ? 'cloudRun' : run.root](v, run, upsert, old, next);
    for (const address of [...this.#addresses(old)]) {
      if (next.has(address)) continue;
      if (PROTECTED_TYPES.has(address.split('.')[0]!) && run.mayDelete?.(address) !== true) throw new InfrastructureError(`would delete ${address}`);
      changes.push({ address, action: 'deleted' });
    }
    const nowhere = run.imports?.find((i) => !next.has(i.address) && /^auth0_client(_grant|_credentials)?\.admin/.test(i.address));
    if (nowhere !== undefined) throw new InfrastructureError(`Configuration for import target does not exist: ${nowhere.address}`);
    this.#write(run.state, next);
    if (fail !== undefined) throw new InfrastructureError(fail);
    return changes;
  }

  async destroy(run: RootRun): Promise<void> {
    this.runs.push({ root: run.root, variables: run.variables });
    const v = run.variables as Row;
    this.#w.google.services = this.#w.google.services.filter((s) => !(s.region === v['region'] && s.name === v['name']));
    this.#write(run.state, new Map());
  }

  #addresses(state: ReturnType<typeof readSavedState>): string[] {
    return ['auth0_client.admin', 'auth0_resource_server.service', 'google_artifact_registry_repository.images'].flatMap((r) => state.keys(r).map((k) => `${r}[${JSON.stringify(k)}]`));
  }

  #write(file: string, resources: ReadonlyMap<string, Row>): void {
    mkdirSync(path.dirname(file), { recursive: true });
    const list = [...resources].map(([address, attributes]) => {
      const [, type, name, key] = /^([^.]+)\.([^[]+)(?:\[(.*)\])?$/.exec(address)!;
      return { mode: 'managed', type, name, instances: [{ ...(key === undefined ? {} : { index_key: JSON.parse(key) }), attributes }] };
    });
    writeFileSync(file, JSON.stringify({ version: 4, resources: list }));
  }

  auth0(v: Row, run: RootRun, upsert: Upsert, old: ReturnType<typeof readSavedState>, next: Map<string, Row>): undefined {
    const t = this.#w.auth0;
    next.set('terraform_data.identity', { id: 'i', input: { value: v['identity'], type: ['map', 'string'] } });
    const mark = { 'service-deployment-setup': v['name'] };
    const app = (address: string, more: Row): string => {
      const body = {
        is_first_party: true, client_metadata: mark, allowed_logout_urls: [], web_origins: [], allowed_origins: [],
        ...more, ...(address === 'auth0_client.admin[0]' ? t.faults.newApp : {}),
      };
      const id = upsert(address, (i) => t.clients.some((c) => c.client_id === i), () => {
        const made = { client_id: newId('cli'), client_secret: randomBytes(20).toString('hex') };
        t.clients.push(made);
        t.newClient(made.client_id);
        return made.client_id;
      }, body);
      Object.assign(t.clients.find((c) => c.client_id === id)!, body);
      return id;
    };
    const owner = app('auth0_client.owner', {
      name: `${v['name']}-owner`, app_type: 'native', grant_types: ['authorization_code', 'refresh_token'], callbacks: v['callbacks'],
      token_endpoint_auth_method: 'none',
      refresh_token: { rotation_type: 'rotating', expiration_type: 'expiring', leeway: 10, idle_token_lifetime: 31557599, token_lifetime: 31557600 },
    });
    const script = app('auth0_client.script', { name: `${v['name']}-script`, app_type: 'non_interactive', grant_types: ['client_credentials'], callbacks: [] });
    if (old.attributes('auth0_client_credentials.script')?.['client_secret_wo_version'] !== v['script_secret_version']) {
      if (run.secrets!['script_secret']!.length < 48) throw new InfrastructureError('400 Bad Request: Client secret too short, min length is 48');
      t.clients.find((c) => c.client_id === script)!['client_secret'] = run.secrets!['script_secret'];
    }
    next.set('auth0_client_credentials.script', { id: script, client_secret_wo_version: v['script_secret_version'] });
    const oldAdmin = old.attributes('auth0_client.admin[0]')?.['id'] as string | undefined;
    if (oldAdmin !== undefined && !v['admin_ui'] && t.clients.some((c) => c.client_id === oldAdmin)) {
      if (run.mayDelete?.('auth0_client.admin[0]') !== true) throw new InfrastructureError('would delete the admin app');
      if (old.has('auth0_client_credentials.admin[0]') && !run.forget?.includes('auth0_client_credentials.admin[0]')) {
        throw new InfrastructureError('403 Forbidden: Insufficient scope, expected any of: update:client_keys');
      }
      this.deletedWhileTold ||= [...t.actionSecrets.values()].some((s) => s['ADMIN_UI_CLIENT_ID'] === oldAdmin);
      t.clients = t.clients.filter((c) => c.client_id !== oldAdmin);
      t.grants = t.grants.filter((g) => g['client_id'] !== oldAdmin);
      for (const connection of t.connections) connection['clients'] = connection['clients'].filter((c: string) => c !== oldAdmin);
    }
    let admin: string | undefined;
    if (v['admin_ui']) {
      admin = app('auth0_client.admin[0]', {
        name: `${v['name']}-admin`, app_type: 'spa', grant_types: ['authorization_code'], callbacks: [v['admin_page']], allowed_logout_urls: [v['admin_page']],
        token_endpoint_auth_method: 'none',
      });
      next.set('auth0_client_credentials.admin[0]', { id: admin });
    }
    for (const audience of v['audiences'] as string[]) {
      const key = `[${JSON.stringify(audience)}]`;
      const body = {
        identifier: audience, name: v['name'], signing_alg: 'RS256', token_dialect: 'rfc9068_profile', enforce_policies: false, token_lifetime: 3600,
        skip_consent_for_verifiable_first_party_clients: v['skip_consent'], scopes: [{ value: v['scopes'].read }, { value: v['scopes'].write }],
        subject_type_authorization: { user: { policy: 'require_client_grant' }, client: { policy: 'require_client_grant' } },
      };
      const id = upsert(`auth0_resource_server.service${key}`, (i) => t.apis.some((a) => a['id'] === i), () => {
        t.apis.push({ id: newId('api') });
        return t.apis.at(-1)!['id'];
      }, body);
      Object.assign(t.apis.find((a) => a['id'] === id)!, body);
      const wanted = [
        ['owner', owner, 'user', [v['scopes'].read, v['scopes'].write]], ['script', script, 'client', v['script_scopes']],
        ...(admin === undefined ? [] : [['admin', admin, 'user', [v['scopes'].read, v['scopes'].write]] as const]),
      ] as const;
      for (const [name, client, subject_type, scope] of wanted) {
        const grant = { client_id: client, audience, subject_type, scope };
        const grantId = upsert(`auth0_client_grant.${name}${key}`, (i) => t.grants.some((g) => g['id'] === i), () => {
          t.grants.push({ id: newId('cgr') });
          return t.grants.at(-1)!['id'];
        }, grant);
        Object.assign(t.grants.find((g) => g['id'] === grantId)!, grant);
      }
    }
    const gone = old.keys('auth0_resource_server.service').filter((a) => !v['audiences'].includes(a));
    t.apis = t.apis.filter((a) => !gone.includes(a['identifier']));
    t.grants = t.grants.filter((g) => !gone.includes(g['audience']));
    for (const [address, trigger, name] of [['post_login', 'post-login', 'post-login'], ['credentials_exchange', 'credentials-exchange', 'credentials-exchange']] as const) {
      const wanted = STUB_ACTIONS[trigger];
      const values: Record<string, string> = {
        CLAIM_NAMESPACE: v['namespace'], SERVICE_AUDIENCE: v['audience'], HOUSEHOLD_ID: v['household_id'], OWNER_AUTH0_USER_ID: v['owner_auth0_user_id'],
        OWNER_USER_ID: v['owner_user_id'], SCRIPT_CLIENT_ID: script, SCRIPT_USER_ID: v['script_user_id'],
        ADMIN_UI_CLIENT_ID: admin ?? '', SERVICE_ROLES: v['roles'],
      };
      const names = [...wanted.secrets, ...(trigger === 'post-login' && admin !== undefined && v['admin_told'] ? STUB_ADMIN_SECRETS : [])];
      const secrets = names.map((s) => ({ name: s }));
      const body = {
        name: `${v['name']}-${name}`, code: v['stub_code'], runtime: v['stub_runtime'], all_changes_deployed: true, dependencies: [], secrets,
        supported_triggers: [{ id: trigger, version: wanted.version }], deployed_version: { code: v['stub_code'], runtime: v['stub_runtime'], secrets },
      };
      const id = upsert(`auth0_action.${address}`, (i) => t.actions.some((a) => a['id'] === i), () => {
        t.actions.push({ id: newId('act'), created_at: '2026-01-02T03:04:05Z' });
        return t.actions.at(-1)!['id'];
      }, body);
      Object.assign(t.actions.find((a) => a['id'] === id)!, body);
      t.actionSecrets.set(id, Object.fromEntries(names.map((s) => [s, values[s]!])));
      if (!t.bindings[trigger]!.some((b) => b['action'].id === id)) t.bindings[trigger]!.push({ id: newId('bnd'), action: { id, name: body.name } });
    }
    return undefined;
  }

  neon(v: Row, _run: RootRun, upsert: Upsert): undefined {
    const { neon } = this.#w;
    upsert('neon_project.service', (id) => neon.projects.some((p) => p.id === id), () => {
      neon.projects.push({ id: newId('proj'), name: v['name'], org: v['organization'], region: v['region'], database: v['database'] });
      return neon.projects.at(-1)!.id;
    });
    return undefined;
  }

  google(v: Row, _run: RootRun, upsert: Upsert, old: ReturnType<typeof readSavedState>): undefined {
    const g = this.#w.google;
    for (const api of v['apis'] as string[]) g.enabled.add(api);
    const email = `${v['account_id']}@${v['project']}.iam.gserviceaccount.com`;
    upsert('google_service_account.service', () => g.accounts.has(email), () => (g.accounts.add(email), email));
    for (const [key, name] of Object.entries(v['secrets'] as Record<string, string>)) {
      upsert(`google_secret_manager_secret.service["${key}"]`, () => g.secrets.has(name), () => (g.secrets.set(name, []), name));
    }
    for (const key of ['database_url', 'direct_database_url']) {
      const bindings = g.roles.get(v['secrets'][key]) ?? [];
      const member = `serviceAccount:${email}`;
      if (!bindings.some((b) => b['members'].includes(member))) g.roles.set(v['secrets'][key], [...bindings, { role: 'roles/secretmanager.secretAccessor', members: [member] }]);
    }
    const { repositories } = g.registry;
    for (const region of v['image_regions'] as string[]) {
      const key = `${region}/${v['image_repository']}`;
      upsert(`google_artifact_registry_repository.images["${region}"]`, () => repositories.has(key), () => (repositories.set(key, new Map()), key));
    }
    for (const region of old.keys('google_artifact_registry_repository.images')) {
      if (!v['image_regions'].includes(region)) repositories.delete(`${region}/${v['image_repository']}`);
    }
    upsert('google_logging_project_exclusion.requests', () => g.exclusions.has(v['log_exclusion']), () => (g.exclusions.add(v['log_exclusion']), v['log_exclusion']));
    return undefined;
  }

  cloudRun(v: Row, _run: RootRun, upsert: Upsert, _old: unknown, next: Map<string, Row>): string | undefined {
    const g = this.#w.google;
    const config = createHash('sha256').update(JSON.stringify([v['image'], v['settings'], v['secret_settings'], v['revision_marker'], v['service_account']])).digest('hex');
    const address = 'google_cloud_run_v2_service.service';
    let service = g.service(v['region'], v['name']);
    const id = upsert(address, () => service !== undefined, () => {
      service = {
        region: v['region'], name: v['name'], ingress: v['ingress'], config: '', settings: {}, secretSettings: {}, image: '', marker: '', images: [], created: 0, ready: 0,
      };
      g.services.push(service);
      return `projects/p/locations/${v['region']}/services/${v['name']}`;
    }, { config });
    service!.ingress = v['ingress'];
    next.set(address, { id, config, template: [{ labels: { 'service-deployment-setup': v['revision_marker'] } }] });
    if (service!.config === config) return undefined;
    Object.assign(service!, { config, settings: v['settings'], secretSettings: v['secret_settings'], image: v['image'], marker: v['revision_marker'] });
    service!.created++;
    service!.images.push(v['image']);
    if (this.#w.internalErrors > 0) {
      this.#w.internalErrors--;
      return 'Error: Error code 7, message: The service has encountered an internal error. Please try again later';
    }
    if (this.#w.revisionFails) return 'Error: the user-provided container failed to start';
    service!.ready = service!.created;
    return undefined;
  }
}

type Upsert = (address: string, exists: (id: string) => boolean, make: () => string, attributes?: Row) => string;
