// Stands in for OpenTofu: does to the fake vendors what the configurations
// under `infra` do to the real ones, and writes a state file as OpenTofu does.
import { createHash } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { InfrastructureError, PROTECTED_TYPES, type Change, type Infrastructure, type RootRun } from '../../src/infrastructure/infrastructure.ts';
import { readSavedState } from '../../src/infrastructure/saved-state.ts';
import { newId } from './fake-auth0.ts';
import type { FakeWorld } from './fake-world.ts';

type Row = Record<string, any>;

export class FakeTofu implements Infrastructure {
  readonly #w: FakeWorld;
  /** What each run was given, without the ephemeral values. */
  readonly runs: { root: RootRun['root']; variables: RootRun['variables']; imports?: RootRun['imports'] }[] = [];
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
    for (const address of old.addresses) {
      if (next.has(address) || run.forget?.includes(address)) continue;
      if (PROTECTED_TYPES.has(address.split('.')[0]!) && run.mayDelete?.(address) !== true) throw new InfrastructureError(`would delete ${address}`);
      changes.push({ address, action: 'deleted' });
      // What the setup should have let go of is really gone then.
      if (address.startsWith('google_secret_manager_secret.')) this.#w.google.secrets.delete(old.attributes(address)!['id'] as string);
    }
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

  #write(file: string, resources: ReadonlyMap<string, Row>): void {
    mkdirSync(path.dirname(file), { recursive: true });
    const list = [...resources].map(([address, attributes]) => {
      const [, type, name, key] = /^([^.]+)\.([^[]+)(?:\[(.*)\])?$/.exec(address)!;
      return { mode: 'managed', type, name, instances: [{ ...(key === undefined ? {} : { index_key: JSON.parse(key) }), attributes }] };
    });
    writeFileSync(file, JSON.stringify({ version: 4, resources: list }));
  }

  auth0(v: Row, _run: RootRun, upsert: Upsert, old: ReturnType<typeof readSavedState>, next: Map<string, Row>): undefined {
    const t = this.#w.auth0;
    next.set('terraform_data.identity', { id: 'i', input: { value: v['identity'], type: ['map', 'string'] } });
    for (const audience of v['audiences'] as string[]) {
      const key = `[${JSON.stringify(audience)}]`;
      const { read, write, admin } = v['scopes'];
      const body = {
        identifier: audience, name: v['name'], signing_alg: 'RS256', token_dialect: 'rfc9068_profile', enforce_policies: false, token_lifetime: 3600,
        token_lifetime_for_web: 3600, allow_offline_access: true, skip_consent_for_verifiable_first_party_clients: v['skip_consent'],
        scopes: [read, write, admin].map((value) => ({ value })),
        subject_type_authorization: { user: { policy: 'require_client_grant' }, client: { policy: v['client_access'] } },
      };
      const id = upsert(`auth0_resource_server.service${key}`, (i) => t.apis.some((a) => a['id'] === i), () => {
        t.apis.push({ id: newId('api') });
        return t.apis.at(-1)!['id'];
      }, body);
      Object.assign(t.apis.find((a) => a['id'] === id)!, body);
      next.set(`auth0_resource_server_scopes.service${key}`, { id: audience });
    }
    const gone = old.keys('auth0_resource_server.service').filter((a) => !v['audiences'].includes(a));
    t.apis = t.apis.filter((a) => !gone.includes(a['identifier']));
    t.grants = t.grants.filter((g) => !gone.includes(g['audience']));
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

  google(v: Row, _run: RootRun, upsert: Upsert): undefined {
    const g = this.#w.google;
    for (const api of v['apis'] as string[]) g.enabled.add(api);
    const email = `${v['account_id']}@${v['project']}.iam.gserviceaccount.com`;
    upsert('google_service_account.service', () => g.accounts.has(email), () => (g.accounts.add(email), email));
    const secret = v['database_secret'] as string;
    upsert('google_secret_manager_secret.service["direct_database_url"]', () => g.secrets.has(secret), () => (g.secrets.set(secret, []), secret));
    upsert('google_secret_manager_secret_iam_member.service["direct_database_url"]', () => true, () => secret, {});
    const bindings = g.roles.get(secret) ?? [];
    const member = `serviceAccount:${email}`;
    if (!bindings.some((b) => b['members'].includes(member))) g.roles.set(secret, [...bindings, { role: 'roles/secretmanager.secretAccessor', members: [member] }]);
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
        region: v['region'], name: v['name'], ingress: v['ingress'], config: '', settings: {}, secretSettings: {}, image: '', marker: '', revisions: [], created: 0, ready: 0,
      };
      g.services.push(service);
      return `projects/p/locations/${v['region']}/services/${v['name']}`;
    }, { config });
    service!.ingress = v['ingress'];
    const labels = { 'service-deployment-setup': v['revision_marker'], 'service-deployment-setup-sign-in': 'membership-action' };
    next.set(address, { id, config, template: [{ labels }] });
    if (service!.config === config) return undefined;
    Object.assign(service!, { config, settings: v['settings'], secretSettings: v['secret_settings'], image: v['image'], marker: v['revision_marker'] });
    service!.created++;
    service!.revisions.push({ image: v['image'], settings: v['settings'], secretSettings: v['secret_settings'], account: v['service_account'], labels });
    if (this.#w.internalErrors > 0) {
      this.#w.internalErrors--;
      return 'Error: Error code 7, message: The service has encountered an internal error. Please try again later';
    }
    this.#w.onRevision();
    if (this.#w.revisionFails) return 'Error: the user-provided container failed to start';
    service!.ready = service!.created;
    return undefined;
  }
}

type Upsert = (address: string, exists: (id: string) => boolean, make: () => string, attributes?: Row) => string;
