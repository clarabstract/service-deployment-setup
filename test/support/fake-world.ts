// The setup's whole outside in memory, but for Postgres, which is real, and
// the service's own code, which runs in child processes as it does for real.
import assert from 'node:assert/strict';
import { createPublicKey, verify } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import postgres from 'postgres';
import { decodeToken } from '../../src/auth0/token-claims.ts';
import { run } from '../../src/cli.ts';
import type { DatabaseTarget } from '../../src/database/connection.ts';
import { OWNER_ROLE } from '../../src/names.ts';
import type { World } from '../../src/world.ts';
import { PACKAGE_ROOT, clusterInfo, clusterSql, createTestDatabase, type TestDatabase } from './cluster.ts';
import { FakeAuth0, type Person } from './fake-auth0.ts';
import { FakeGoogle } from './fake-google.ts';
import { FAKE_BASE, FakeRegistry, IMAGE, OTHER_IMAGE } from './fake-registry.ts';
import { FakeTofu } from './fake-tofu.ts';
import { DESCRIPTION, makeService } from './fixture-service.ts';

export const OWNER = 'google-oauth2|100000000000000000001';
export const SECOND = 'google-oauth2|200000000000000000002';
export const GOOGLE_CLIENT = { id: '123-abc.apps.googleusercontent.com', secret: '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789' };
export const IDS = { user: '01jdq8m2k4t9v6x3c5b7n0p2r4', household: '01jdq8m2k4t9v6x3c5b7n0p2r5', action: '01jdq8m2k4t9v6x3c5b7n0p2r6' };
export const DISCORD_CLIENT = { id: '112233445566778899', secret: 'discord-client-secret-0123456789' };
export { IMAGE, OTHER_IMAGE };
const NEON_KEY = 'neon-key-0123456789abcdef';
const OWNER_PASSWORD = 'neon-owner-password-0123456789';

const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status });
let count = 0;

class FakeNeon {
  plan = 'free';
  storedBytes: number | undefined = 50_000_000;
  projects: { id: string; name: string; org: string; region: string; database: string }[] = [];
  restarts = 0;
  readonly #restart: () => Promise<void>;
  constructor(restart: () => Promise<void>) {
    this.#restart = restart;
  }
  async fetch(url: URL, method: string, headers: Headers): Promise<Response> {
    if (headers.get('authorization') !== `Bearer ${NEON_KEY}`) return json(401, { message: 'no' });
    const parts = url.pathname.replace('/api/v2/', '').split('/');
    if (parts[0] === 'organizations') return json(200, { id: parts[1], plan: this.plan });
    if (parts.length === 1) return json(200, { projects: this.projects.filter((p) => p.name.includes(url.searchParams.get('search')!)).map((p) => ({ ...p, created_at: '2026-01-02T03:04:05Z' })) });
    const project = this.projects.find((p) => p.id === parts[1]);
    if (project === undefined) return json(404, { message: 'no project' });
    const rest = parts.slice(2).join('/');
    if (rest === '') return json(200, { project: { ...project, synthetic_storage_size: this.storedBytes } });
    if (rest === 'branches') return json(200, { branches: [{ id: 'br', default: true }] });
    if (rest === 'branches/br/databases') return json(200, { databases: [{ name: project.database, owner_name: OWNER_ROLE }] });
    if (rest === 'endpoints') return json(200, { endpoints: [{ id: 'ep', branch_id: 'br', type: 'read_write', hosts: { read_write_host: 'ep.neon.test', read_write_pooled_host: 'ep-pooler.neon.test' } }] });
    if (rest.endsWith('/reveal_password')) return json(200, { password: OWNER_PASSWORD });
    if (rest === 'endpoints/ep/restart' && method === 'POST') {
      this.restarts++;
      await this.#restart();
      return json(200, { operations: [{ id: 'op' }] });
    }
    return rest === 'operations/op' ? json(200, { operation: { status: 'finished' } }) : json(404, {});
  }
}

export interface Result {
  code: number;
  out: string;
  err: string;
}

interface Change {
  region?: string;
  domain?: string;
  known?: string[];
  returns?: string[];
  org?: string;
  owner?: object;
  googleClient?: string;
  otherApps?: string[];
  clients?: string[];
  ways?: string[];
  scriptKeys?: object[];
  mail?: object;
  page?: object;
  mine?: boolean;
  isMembershipService?: boolean;
}

export class FakeWorld {
  readonly folder: string;
  readonly name: string;
  readonly auth0: FakeAuth0;
  readonly google: FakeGoogle;
  readonly neon: FakeNeon;
  readonly tofu: FakeTofu;
  readonly database: TestDatabase;
  /** What the owner types, in turn. */
  answers: string[] = [];
  questions: string[] = [];
  /** Each address opened in the browser, and in which kind of window. */
  opened: string[] = [];
  browserOpens = true;
  /** What the owner picks while a sign-in is waited for. Without any, they wait for the sign-in itself. */
  picksWhileWaiting: ('held' | 'not yet')[] = [];
  /** Runs as a pick is asked for. */
  onWaiting: (() => Promise<void>) | undefined;
  input = '';
  /** Runs as a revision starts, before it can fail. */
  onRevision: () => void = () => {};
  environment: Record<string, string | undefined>;
  revisionFails = false;
  base = FAKE_BASE;
  /** How often Cloud Run still fails by itself. */
  internalErrors = 0;
  tofuFails = '';
  domainAnswers = false;
  /** Hosts nobody answers at. */
  down = new Set<string>();
  /** What the service answers, when it isn't as it should be. */
  misbehave: ((token: string | undefined) => Response | undefined) | undefined;
  readonly calls: string[] = [];
  /** Sees each address the owner is told to open. */
  onOutput: (text: string) => void = () => {};
  onQuestion: ((question: string) => void) | undefined;
  #clock = 0;
  stop = new AbortController();
  /** Runs as the database's endpoint restarts. */
  onRestart: () => void = () => {};

  private constructor(folder: string, name: string, database: TestDatabase, tenant?: FakeWorld) {
    this.folder = folder;
    this.name = name;
    this.database = database;
    mkdirSync(folder, { recursive: true });
    const keysFile = path.join(folder, 'keys.json');
    this.auth0 = tenant?.auth0 ?? new FakeAuth0(keysFile);
    this.google = tenant?.google ?? new FakeGoogle();
    this.neon = new FakeNeon(() => (this.onRestart(),
      clusterSql(`SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = '${database.name}'`)));
    this.tofu = new FakeTofu(this);
    this.environment = {
      ...process.env, AUTH0_CLIENT_ID: this.auth0.setup.id, AUTH0_CLIENT_SECRET: this.auth0.setup.secret,
      GOOGLE_OAUTH_ACCESS_TOKEN: this.google.token, NEON_API_KEY: NEON_KEY,
      GOOGLE_SIGN_IN_CLIENT_SECRET: GOOGLE_CLIENT.secret, DISCORD_SIGN_IN_CLIENT_SECRET: undefined,
    };
    this.#keysFile = tenant === undefined ? keysFile : tenant.#keysFile;
    this.describe();
    this.configure();
  }

  readonly #keysFile: string;
  /** Has the service describe itself anew, with its admin UI off unless `more` says otherwise. */
  describe(more: object = {}): void {
    makeService(path.join(this.folder, 'service'), this.#keysFile, { ...DESCRIPTION, name: this.name, ...more });
  }

  /** A service in a tenant where the membership service has been set up, with the owner let in as this one's admin. With `tenant`, in that one's accounts. */
  static async make(root: string, tenant?: FakeWorld | 'empty'): Promise<FakeWorld> {
    const name = `wish-${process.pid}-${++count}`;
    await clusterSql(`DO $$ BEGIN CREATE ROLE ${OWNER_ROLE} LOGIN PASSWORD '${OWNER_PASSWORD}' CREATEROLE CREATEDB BYPASSRLS;
      EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL; END $$`);
    const database = await createTestDatabase('apply');
    await clusterSql(`ALTER DATABASE ${database.name} OWNER TO ${OWNER_ROLE}; GRANT TEMPORARY ON DATABASE ${database.name} TO PUBLIC`);
    const world = new FakeWorld(path.join(root, name), name, database, tenant === 'empty' ? undefined : tenant);
    if (tenant === undefined) {
      world.auth0.installMembership({ auth0UserId: OWNER, userId: IDS.user, tenantId: IDS.household });
      world.letIn(OWNER);
    }
    return world;
  }

  /** As the owner does in the membership service. */
  letIn(user: string, person: Partial<Person> = {}): void {
    this.auth0.people.set(user, { userId: IDS.user, tenantId: IDS.household, role: 'ADMIN', ...person });
  }

  async drop(): Promise<void> {
    await this.database.drop();
    await clusterSql(`DROP ROLE IF EXISTS "${this.name}-login"`);
  }

  get stateDir(): string {
    return path.join(this.folder, 'state');
  }

  configure(change: Change = {}): void {
    const isMembership = change.isMembershipService === true;
    writeFileSync(path.join(this.folder, 'config.yaml'), JSON.stringify({
      service: {
        folder: './service', ...(change.domain === undefined ? {} : { 'custom-domain': change.domain }), 'is-membership-service': isMembership,
        ...(change.clients === undefined ? {} : { 'named-clients': change.clients }), ...(change.ways === undefined ? {} : { 'sign-in-ways': change.ways }),
        ...(change.scriptKeys === undefined ? {} : { 'script-keys': change.scriptKeys }),
      },
      'state-dir': this.stateDir,
      google: { project: this.google.project, region: change.region ?? 'us-west1' },
      neon: { organization: change.org ?? 'org-1' },
      auth0: {
        domain: this.auth0.domain, 'all-first-party-apps-are-mine': change.mine ?? true, 'known-items': change.known ?? [], 'google-client-id': change.googleClient ?? GOOGLE_CLIENT.id,
        'other-google-apps': change.otherApps ?? [], 'chat-return-addresses': change.returns ?? (isMembership ? [] : ['https://chat.example.com/callback']),
        ...(change.ways?.includes('discord') ? { 'discord-client-id': DISCORD_CLIENT.id } : {}),
        ...(change.mail === undefined ? {} : { mail: change.mail }), ...(change.page === undefined ? {} : { 'sign-in-page': change.page }),
      },
      ...(isMembership
        ? { owner: { 'google-account-id': OWNER.split('|')[1], 'user-id': IDS.user, 'household-id': IDS.household }, 'membership-action': { 'user-id': IDS.action } }
        : change.owner === undefined ? {} : { owner: change.owner }),
    }));
  }

  audience(region = 'us-west1'): string {
    return `https://${this.name}-${this.google.number}.${region}.run.app/mcp`;
  }
  service(region = 'us-west1') {
    return this.google.service(region, this.name);
  }
  secret(name: string): string {
    return this.google.secrets.get(`${this.name}-${name}`)?.findLast((v) => v.state === 'ENABLED')?.value ?? '';
  }
  record(name: string): any {
    const file = path.join(this.stateDir, name);
    return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : undefined;
  }

  #connect = (target: DatabaseTarget): postgres.Sql => {
    assert.match(target.host, /^ep\.neon\.test$/);
    assert.equal(target.database, 'service');
    return postgres({
      host: '127.0.0.1', port: this.#port, user: target.user, password: target.password, database: this.database.name, max: 1, prepare: false, onnotice: () => {},
    });
  };
  #port = 0;

  #serviceAnswers(url: URL, headers: Headers): Response {
    const token = headers.get('authorization')?.slice(7);
    this.calls.push(url.origin);
    const service = this.google.services.find((s) => url.host === `${s.name}-${this.google.number}.${s.region}.run.app`) ??
      this.google.services.find((s) => this.google.mappings.some((m) => m.domain === url.host && m.service === s.name && m.region === s.region));
    if (service === undefined || service.ingress !== 'INGRESS_TRAFFIC_ALL') return new Response('<html>Google: not found</html>', { status: 404 });
    const odd = this.misbehave?.(token);
    if (odd !== undefined) return odd;
    const payload = token === undefined ? undefined : decodeToken(token);
    const { settings } = service.revisions[service.ready - 1]!;
    const audience = `${settings['PUBLIC_ADDRESS']}/mcp`;
    const isPersons = payload?.[`${settings['PUBLIC_ADDRESS']}/user_id`] !== undefined && !isFixedCallers(String(payload['iss']));
    if (payload?.['aud'] !== audience || !(isPersons || this.takesKeyOf(token!, settings))) return json(401, { error: 'unauthenticated' });
    return new Response(null, { status: 404 });
  }

  /** Whether a fixed caller's key, as the service was given it, signed the token. */
  takesKeyOf(token: string, settings = this.service()!.revisions[this.service()!.ready - 1]!.settings): boolean {
    const [head, body, signature] = token.split('.') as [string, string, string];
    const caller = (JSON.parse(settings['FIXED_CALLERS'] ?? '[]') as { issuer: string; publicKey: object }[]).find(({ issuer }) => issuer === decodeToken(token)?.['iss']);
    return caller !== undefined && verify(
      'sha256', Buffer.from(`${head}.${body}`), { key: createPublicKey({ key: caller.publicKey as never, format: 'jwk' }), dsaEncoding: 'ieee-p1363' }, Buffer.from(signature, 'base64url'),
    );
  }

  #fetch: typeof fetch = async (input, init) => {
    const url = new URL(String(input));
    if (this.down.has(url.host)) throw new TypeError('fetch failed');
    const headers = new Headers(init?.headers);
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
    if (url.host === this.auth0.domain) return this.auth0.fetch(url, method, headers, body);
    if (url.host === 'console.neon.tech') return this.neon.fetch(url, method, headers);
    if (FakeRegistry.hosts(url.host)) return this.google.registry.fetch(url, method, headers, init?.body as Buffer | undefined);
    if (url.host.endsWith('.googleapis.com')) return this.google.fetch(url, method, headers, body);
    if (url.host.endsWith('.run.app')) return this.#serviceAnswers(url, headers);
    if (this.google.mappings.some((m) => m.domain === url.host) && this.domainAnswers) return this.#serviceAnswers(url, headers);
    throw new TypeError(`fetch failed: ${url.host}`);
  };

  /** Runs one command, and holds everything it left behind to condition C4: no credential, token or code is in it. */
  async run(...args: string[]): Promise<Result> {
    this.#port = (await clusterInfo()).port;
    let out = '';
    let err = '';
    const world: World = {
      environment: this.environment, fetch: this.#fetch, connect: this.#connect, infrastructure: () => this.tofu, baseImage: () => this.base,
      readInput: async () => this.input,
      sleep: async (ms) => void (this.#clock += ms), now: () => Date.now() + this.#clock,
      stdout: (text) => { out += text; this.onOutput(text); },
      stderr: (text) => void (err += text),
      ask: async (question) => { this.questions.push(question); this.onQuestion?.(question); return this.answers.shift() ?? ''; },
      choose: async (question, choices, noLongerAsked) => {
        if (noLongerAsked !== undefined) {
          await this.onWaiting?.();
          const pick = this.picksWhileWaiting.shift();
          if (pick !== undefined) return choices.find((c) => c.value === pick)!.value;
          if (!noLongerAsked.aborted) {
            await new Promise<void>((resolve, reject) => {
              const waited = setTimeout(() => reject(new Error('the test signed nobody in')), 20_000);
              noLongerAsked.addEventListener('abort', () => { clearTimeout(waited); resolve(); });
            });
          }
          return undefined;
        }
        this.questions.push(question);
        this.onQuestion?.(question);
        const answer = this.answers.shift();
        const picked = choices.find((c) => c.value === answer);
        assert.ok(answer === undefined || picked !== undefined, `${answer} is no choice of: ${question}`);
        return picked?.value;
      },
      openPage: async (address, inPrivate) => (this.opened.push(`${inPrivate ? 'private' : 'normal'} ${address}`), this.browserOpens),
      stop: this.stop.signal,
    };
    const code = await run(args, world);
    this.#searchForSecrets(out, err);
    assert.ok(!existsSync(path.join(this.stateDir, 'lock')), 'the lock is gone');
    assert.deepEqual(this.auth0.clients.filter((c) => c['name'].endsWith('setup-check')), [], 'no temporary app is left');
    assert.deepEqual(this.auth0.apis.filter((a) => a['identifier'].startsWith('https://setup-check')), [], 'no temporary API is left');
    return { code, out, err };
  }

  apply(...more: string[]): Promise<Result> {
    return this.run('apply', path.join(this.folder, 'config.yaml'), '--image', IMAGE, ...more);
  }
  /** `apply` as an owner runs it, with the image made from the service's folder. */
  deploy(...more: string[]): Promise<Result> {
    return this.run('apply', path.join(this.folder, 'config.yaml'), ...more);
  }
  confirm(): Promise<Result> {
    return this.run('confirm-sign-in', path.join(this.folder, 'config.yaml'));
  }

  confirmClient(address: string): Promise<Result> {
    return this.run('confirm-client', path.join(this.folder, 'config.yaml'), address);
  }
  clientRecord(address: string): any {
    return this.record('clients.json')?.find((r: any) => r.address === address);
  }

  readonly #everySecret = new Set<string>([NEON_KEY, OWNER_PASSWORD, GOOGLE_CLIENT.secret, DISCORD_CLIENT.secret]);
  #searchForSecrets(out: string, err: string): void {
    for (const value of [this.auth0.setup.secret, this.google.token, ...this.auth0.tokens]) this.#everySecret.add(value);
    for (const versions of this.google.secrets.values()) for (const { value } of versions) if (value !== '') this.#everySecret.add(value);
    for (const client of this.auth0.clients) if (client['client_secret'] !== undefined) this.#everySecret.add(client['client_secret']);
    for (const held of this.auth0.actionSecrets.values()) for (const value of Object.values(held)) if (value.startsWith('{')) this.#everySecret.add(value).add(JSON.parse(value).d);
    for (const url of [...this.#everySecret].filter((v) => v.startsWith('postgresql://'))) this.#everySecret.add(new URL(url).password);
    const left: [string, string][] = [['stdout', out], ['stderr', err], ['OpenTofu’s variables', JSON.stringify(this.tofu.runs)]];
    if (existsSync(this.stateDir)) {
      for (const file of readdirSync(this.stateDir)) left.push([file, readFileSync(path.join(this.stateDir, file), 'utf8')]);
    }
    for (const [where, text] of left) {
      for (const secret of this.#everySecret) assert.ok(!text.includes(secret), `${where} holds a secret: ${secret.slice(0, 12)}...`);
    }
  }

  /** Everything at the vendors, to compare two moments. */
  snapshot(): string {
    const { clients, apis, grants, actions, bindings, settings, connections, agreements, forms, flows, branding } = this.auth0;
    const { services, secrets, accounts, exclusions, budgets, mappings, enabled } = this.google;
    return JSON.stringify([clients, apis, grants, actions, bindings, settings, connections, agreements, forms, flows, branding, services, [...secrets], [...accounts], [...exclusions], budgets, mappings, [...enabled], this.neon.projects,
      [...this.google.registry.repositories].map(([key, images]) => [key, [...images].map(([name, { tags }]) => [name, [...tags]])])]);
  }
}

const isFixedCallers = (issuer: string): boolean => new URL(issuer).hostname.endsWith('.invalid');

/** A folder outside any git working tree, as `state-dir` has to be. The run's own TEMP is inside the package. */
export const tempRoot = (label: string): string =>
  mkdtempSync(path.join(process.env['LOCALAPPDATA'] === undefined ? '/tmp' : path.join(process.env['LOCALAPPDATA'], 'Temp'), `setup-${label}-`));
