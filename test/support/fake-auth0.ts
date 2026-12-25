// An Auth0 tenant in memory: its Management API, its sign-in endpoints, and
// the Actions it runs, which are the real stub's code.
import { createHash, generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { MANAGEMENT_SCOPES } from '../../src/vendors/auth0.ts';

type Row = Record<string, any>;
const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status });
let n = 0;
export const newId = (prefix: string): string => `${prefix}_${(++n).toString().padStart(6, '0')}`;

const number = (min: number, max = Infinity) => (value: string): boolean => /^\d+$/.test(value) && Number(value) >= min && Number(value) <= max;
const oneOf = (...allowed: string[]) => (value: string): boolean => allowed.includes(value);
const anyText = (): boolean => true;
const bool = oneOf('true', 'false');
const pages = { page: number(0), per_page: number(1, 100), include_totals: bool };
const actionPages = { page: number(0), per_page: number(1) };
/** As real Auth0 lists them in its refusal. `is_domain_connection` is in its answers, and can't be asked for. */
const CONNECTION_FIELDS = [
  'name', 'display_name', 'strategy', 'options', 'id', 'provisioning_ticket_url', 'metadata', 'show_as_button', 'clients', 'authentication',
  'connected_accounts', 'api_strategy', 'cross_app_access_requesting_app', 'cross_app_access_resource_app', 'enabled_clients',
];
const connectionFields = { fields: (value: string): boolean => value.split(',').every((field) => CONNECTION_FIELDS.includes(field)), include_fields: bool };
/**
 * The query parameters of each list and read the setup makes, from Auth0's API description:
 * https://auth0.com/docs/api/management/openapi.json. Of those it has, only the ones the setup has a use for.
 */
const QUERIES: readonly (readonly [RegExp, Readonly<Record<string, (value: string) => boolean>>])[] = [
  [/^(clients|resource-servers|rules|hooks)$/, pages],
  [/^grants$/, { ...pages, audience: anyText, client_id: anyText, user_id: anyText }],
  [/^client-grants$/, { ...pages, audience: anyText, client_id: anyText, subject_type: oneOf('client', 'user', 'anonymous_user'), default_for: oneOf('third_party_clients') }],
  [/^actions\/(actions|triggers\/[^/]+\/bindings)$/, actionPages],
  [/^connections$/, { ...pages, ...connectionFields }],
  [/^connections\/[^/]+$/, connectionFields],
  [/^connections\/[^/]+\/clients$/, { take: number(1, 1000), from: anyText }],
];
/** Why Auth0 would refuse the query, or undefined. A parameter that isn't listed above is refused, and so is any on another path. */
function queryProblem(path: string, query: URLSearchParams): string | undefined {
  const known = QUERIES.find(([pattern]) => pattern.test(path))?.[1] ?? {};
  for (const [name, value] of query) {
    if (!Object.hasOwn(known, name)) return `Additional properties not allowed: ${name}`;
    if (!known[name]!(value)) return `'${value}' isn't valid for property ${name}`;
  }
  return undefined;
}

const assertNoOptionsShown = (left: string[]): void => {
  if (!left.includes('options')) throw new Error("the setup asked for other connections' options");
};

export class FakeAuth0 {
  readonly domain = 'tenant.example.auth0.com';
  readonly setup = { id: 'setup-client', secret: 'setup-secret-0123456789' };
  scopes: string[] = [...MANAGEMENT_SCOPES];
  settings: Row = {
    resource_parameter_profile: 'audience', flags: { enable_dynamic_client_registration: false }, client_id_metadata_document_supported: false,
    client_id_metadata_document_dynamic_registration_supported: false, skip_non_verifiable_callback_uri_confirmation_prompt: null,
  };
  /** What clients publish at their addresses, as Auth0 maps it, or what is wrong with it. */
  readonly documents = new Map<string, Row>();
  /** People's agreements to an app, which Auth0 calls grants too. */
  agreements: Row[] = [];
  /** Each write to the Management API, in order, for the tests that are about the order. */
  readonly writes: string[] = [];
  clients: Row[] = [
    { client_id: 'global', name: 'All Applications', global: true },
    { client_id: 'setup-client', name: 'the setup', is_first_party: true, app_type: 'non_interactive', client_secret: 'setup-secret-0123456789' },
  ];
  apis: Row[] = [{ id: 'mgmt', identifier: `https://tenant.example.auth0.com/api/v2/`, is_system: true }];
  grants: Row[] = [];
  actions: Row[] = [];
  /** Values the tenant holds and never gives back. */
  actionSecrets = new Map<string, Record<string, string>>();
  bindings: Record<string, Row[]> = { 'post-login': [], 'credentials-exchange': [] };
  rules: Row[] = [];
  hooks: Row[] = [];
  connections: Row[] = [{ id: 'con_1', name: 'Username-Password-Authentication', strategy: 'auth0', clients: ['someone-else'] }];
  /** The users whose Auth0 user has a second identity. */
  readonly linked = new Set<string>();
  /** Every access and refresh token given out, for a search of what the run left behind. */
  readonly tokens: string[] = [];
  machineTokens = 0;
  readonly revoked: string[] = [];
  /** Turned on to make the tenant misbehave. */
  faults = { registersAnyone: false, ignoresGrants: false, ignoresScopes: false, tokenStatus: 0, revokeFails: false, readFails: '', hooksNotAllowed: false,
    /** Auth0 leaves the options of a connection out of its answer, or only the secret in them. */
    hidesOptions: false, hidesSecret: false,
    /** What a new app comes with beyond what was asked for. */
    newApp: {} as Row,
    /** While its setting is off, Auth0 reads no description, and says so. */
    previewNeedsSetting: false,
    /** Auth0 refuses to register a client, or says yes to a deletion and does nothing. */
    registerFails: false, registerAnswerLost: false, agreementsStay: false, clientGrantsStay: false, settingsFail: false,
    /** The address of a client whose settings Auth0 refuses to change. */
    clientChangesFail: '' };
  readonly #refresh = new Map<string, { sub: string; client: string; audience: string; scope: string }>();
  readonly #codes = new Map<string, { sub: string; client: string; audience: string; scope: string; challenge: string; redirect: string }>();
  readonly #key: KeyObject;

  constructor(keysFile: string) {
    const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    this.#key = privateKey;
    writeFileSync(keysFile, JSON.stringify({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'k1', use: 'sig', alg: 'RS256' }] }));
  }

  /** As when an app is made in the dashboard: it starts out on every connection. */
  newClient(id: string): void {
    for (const connection of this.connections) connection.clients.push(id);
  }
  get google(): Row | undefined {
    return this.connections.find((c) => c.name === 'google-oauth2');
  }
  named(address: string): Row | undefined {
    return this.clients.find((c) => c.external_client_id === address);
  }
  /** Puts a description at an address, a good one unless `change` says otherwise. */
  publish(address: string, change: Row = {}): void {
    this.documents.set(address, {
      name: 'Chat Client', app_type: 'regular_web', callbacks: ['https://client.example.com/oauth/callback'], grant_types: ['authorization_code', 'refresh_token'],
      token_endpoint_auth_method: 'none', ...change,
    });
  }
  /** A person agrees to a client, as on Auth0's page. */
  agree(clientId: string, user: string, audience: string): string {
    const id = newId('agr');
    this.agreements.push({ id, clientID: clientId, user_id: user, audience, scope: [] });
    return id;
  }
  /** Registers the client as an administrator, with Auth0's defaults and not the setup's settings. */
  register(address: string, more: Row = {}): Row {
    const { callbacks, name, app_type, grant_types, token_endpoint_auth_method } = this.documents.get(address)!;
    const known = this.named(address);
    const client = known ?? { client_id: newId('cimd') };
    Object.assign(client, {
      external_client_id: address, external_metadata_type: 'cimd', external_metadata_created_by: 'admin', third_party_security_mode: 'strict', is_first_party: false,
      callbacks: [...callbacks], name, app_type, grant_types: [...grant_types], token_endpoint_auth_method, redirection_policy: 'open_redirect_protection',
      oidc_support: { is_allowed: true }, refresh_token: { rotation_type: 'non-rotating', expiration_type: 'non-expiring' }, ...more,
    });
    if (known === undefined) this.clients.push(client);
    return client;
  }
  client(name: string): Row | undefined {
    return this.clients.find((c) => c.name === name);
  }

  /** The browser's part of a sign-in: gives where Auth0 sends it back to. */
  authorize(url: URL, sub: string): URL {
    const q = url.searchParams;
    const client = this.clients.find((c) => c.client_id === q.get('client_id'));
    const redirect = q.get('redirect_uri')!;
    if (!client?.callbacks?.includes(redirect)) throw new Error('callback mismatch');
    const connection = this.connections.find((c) => c.name === q.get('connection'));
    if (!connection?.clients.includes(client.client_id)) throw new Error('the app is not on that connection');
    const back = new URL(redirect);
    back.searchParams.set('state', q.get('state')!);
    const { denied } = this.#runActions('post-login', client, q.get('audience')!, sub, 'oidc-basic-profile');
    if (denied !== undefined) {
      back.searchParams.set('error', 'access_denied');
      back.searchParams.set('error_description', denied);
      return back;
    }
    const code = randomBytes(24).toString('base64url');
    this.tokens.push(code);
    this.#codes.set(code, {
      sub, client: client.client_id, audience: q.get('audience')!, scope: q.get('scope')!, challenge: q.get('code_challenge')!, redirect,
    });
    back.searchParams.set('code', code);
    return back;
  }

  #sign(payload: Row): string {
    const part = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url');
    const head = `${part({ alg: 'RS256', typ: 'at+jwt', kid: 'k1' })}.${part(payload)}`;
    const token = `${head}.${sign('RSA-SHA256', Buffer.from(head), this.#key).toString('base64url')}`;
    this.tokens.push(token);
    return token;
  }

  /** The handlers wait for nothing, so what they did is there as soon as they return. */
  #runActions(trigger: 'post-login' | 'credentials-exchange', client: Row, audience: string, sub: string, protocol: string): { claims: Row; denied?: string } {
    const claims: Row = {};
    let denied: string | undefined;
    for (const binding of this.bindings[trigger]!) {
      const action = this.actions.find((a) => a.id === binding.action.id);
      if (action === undefined || !action.code.includes('exports.')) continue;
      const module = { exports: {} as Row };
      new Function('exports', 'module', 'require', action.code)(module.exports, module, () => ({}));
      const handler = trigger === 'post-login' ? module.exports['onExecutePostLogin'] : module.exports['onExecuteCredentialsExchange'];
      void handler(
        { secrets: this.actionSecrets.get(action.id) ?? {}, resource_server: { identifier: audience }, client: { client_id: client.client_id },
          user: { user_id: sub, identities: this.linked.has(sub) ? [{}, {}] : [{}] }, transaction: { protocol } },
        { accessToken: { setCustomClaim: (k: string, v: unknown) => (claims[k] = v) }, access: { deny: (...why: string[]) => { denied = why.at(-1)!; } } },
      );
    }
    return denied === undefined ? { claims } : { claims, denied };
  }

  /** Gives no token when an Action denies it. */
  #issue(trigger: 'post-login' | 'credentials-exchange', client: Row, audience: string, sub: string, scopes: string[], protocol = ''): { token: string } | { denied: string } {
    const { claims, denied } = this.#runActions(trigger, client, audience, sub, protocol);
    if (denied !== undefined) return { denied };
    const now = Math.floor(Date.now() / 1000);
    const token = this.#sign({
      iss: `https://${this.domain}/`, sub, aud: audience, iat: now, exp: now + 3600, client_id: client.client_id, jti: randomBytes(8).toString('hex'),
      scope: scopes.join(' '), ...claims,
    });
    return { token };
  }

  async #token(body: Row): Promise<Response> {
    if (body['grant_type'] === 'client_credentials') {
      if (body['client_id'] === this.setup.id && body['audience'] === `https://${this.domain}/api/v2/`) {
        if (body['client_secret'] !== this.setup.secret) return json(401, { error: 'access_denied', error_description: 'Unauthorized' });
        const access_token = this.#sign({ scope: this.scopes.join(' ') });
        return json(200, { access_token, scope: this.scopes.join(' ') });
      }
      if (this.faults.tokenStatus !== 0) return json(this.faults.tokenStatus, { error: 'too_many_requests' });
      const client = this.clients.find((c) => c.client_id === body['client_id']);
      if (client === undefined || client.client_secret !== body['client_secret']) return json(401, { error: 'access_denied', error_description: 'Unauthorized' });
      const grant = this.grants.find((g) => g.client_id === client.client_id && g.audience === body['audience'] && g.subject_type === 'client');
      if (grant === undefined && !this.faults.ignoresGrants) return json(403, { error: 'access_denied', error_description: 'no grant' });
      let scopes: string[] = grant?.scope ?? [];
      const asked = String(body['scope'] ?? '').split(' ').filter((s) => s !== '');
      if (asked.length > 0) {
        if (this.faults.ignoresScopes) scopes = asked;
        else if (!asked.every((s) => scopes.includes(s))) return json(403, { error: 'access_denied', error_description: 'not granted' });
      }
      this.machineTokens++;
      const made = this.#issue('credentials-exchange', client, body['audience'], `${client.client_id}@clients`, scopes);
      if ('denied' in made) return json(403, { error: 'server_error', error_description: made.denied });
      return json(200, { access_token: made.token, token_type: 'Bearer', expires_in: 3600 });
    }
    let session: { sub: string; client: string; audience: string; scope: string } | undefined;
    if (body['grant_type'] === 'authorization_code') {
      const code = this.#codes.get(body['code']);
      this.#codes.delete(body['code']);
      if (code?.challenge !== createHash('sha256').update(String(body['code_verifier'])).digest('base64url')) return json(400, { error: 'invalid_grant' });
      session = code;
    } else {
      session = this.#refresh.get(body['refresh_token']);
      this.#refresh.delete(body['refresh_token']);
    }
    if (session === undefined || session.client !== body['client_id']) return json(403, { error: 'invalid_grant' });
    const client = this.clients.find((c) => c.client_id === session.client)!;
    const grant = this.grants.find((g) => g.client_id === session.client && g.audience === session.audience && g.subject_type === 'user');
    if (grant === undefined) return json(403, { error: 'access_denied' });
    const protocol = body['grant_type'] === 'refresh_token' ? 'oauth2-refresh-token' : 'oidc-basic-profile';
    const made = this.#issue('post-login', client, session.audience, session.sub, grant.scope, protocol);
    if ('denied' in made) return json(403, { error: 'access_denied', error_description: made.denied });
    const answer: Row = { access_token: made.token, token_type: 'Bearer', expires_in: 3600, scope: session.scope };
    if (session.scope.includes('offline_access')) {
      const refresh = `v1.${randomBytes(24).toString('base64url')}`;
      this.tokens.push(refresh);
      this.#refresh.set(refresh, session);
      answer['refresh_token'] = refresh;
    }
    return json(200, answer);
  }

  get liveRefreshTokens(): number {
    return this.#refresh.size;
  }

  async fetch(url: URL, method: string, headers: Headers, body: Row): Promise<Response> {
    if (url.pathname === '/oauth/token') return this.#token(body);
    if (url.pathname === '/oauth/revoke') {
      if (this.faults.revokeFails) return json(500, {});
      this.revoked.push(body['token']);
      this.#refresh.delete(body['token']);
      return new Response('', { status: 200 });
    }
    if (url.pathname === '/oidc/register') {
      if (!this.settings['flags'].enable_dynamic_client_registration && !this.faults.registersAnyone) return json(404, {});
      const client = { client_id: newId('tpc'), name: body['client_name'], is_first_party: false };
      this.clients.push(client);
      return json(200, { client_id: client.client_id });
    }
    if (!url.pathname.startsWith('/api/v2/')) return json(404, {});
    if (!this.tokens.includes((headers.get('authorization') ?? '').slice(7))) return json(401, {});
    const [kind, id, more] = url.pathname.slice('/api/v2/'.length).split('/').map(decodeURIComponent) as [string, string?, string?];
    if (this.faults.readFails !== '' && `${url.pathname}${decodeURIComponent(url.search)}`.includes(this.faults.readFails) && method === 'GET') return json(403, { errorCode: 'insufficient_scope' });
    if (kind === 'hooks' && this.faults.hooksNotAllowed) {
      return json(403, { statusCode: 403, error: 'Forbidden', message: 'Feature is deprecated to read-only.', errorCode: 'hooks_not_allowed' });
    }
    if (method !== 'GET' && !url.pathname.endsWith('/preview')) this.writes.push(`${method} ${url.pathname.slice('/api/v2/'.length)}`);
    const refused = queryProblem(url.pathname.slice('/api/v2/'.length), url.searchParams);
    if (refused !== undefined) {
      return json(400, { statusCode: 400, error: 'Bad Request', message: `Query validation error: ${refused}`, errorCode: 'invalid_query_string' });
    }
    const list = (key: string, rows: Row[]): Response => {
      const [page, size] = [Number(url.searchParams.get('page') ?? 0), Number(url.searchParams.get('per_page') ?? 50)];
      return json(200, { total: rows.length, [key]: rows.slice(page * size, (page + 1) * size) });
    };
    const strip = ({ client_secret: _, ...client }: Row): Row => client;
    const tables: Record<string, [string, () => Row[], (rows: Row[]) => void, string, string]> = {
      clients: ['clients', () => this.clients, (r) => (this.clients = r), 'client_id', 'cli'],
      'resource-servers': ['resource_servers', () => this.apis, (r) => (this.apis = r), 'id', 'api'],
      'client-grants': ['client_grants', () => this.grants, (r) => (this.grants = r), 'id', 'cgr'],
      rules: ['rules', () => this.rules, () => {}, 'id', 'rul'],
      hooks: ['hooks', () => this.hooks, () => {}, 'id', 'hok'],
    };
    if (kind === 'clients' && id === 'cimd') {
      const address = body['external_client_id'] as string;
      const document = this.documents.get(address);
      if (more === 'preview') {
        if (this.faults.previewNeedsSetting && this.settings['client_id_metadata_document_supported'] !== true) {
          return json(200, { errors: ['Client ID Metadata Document is not enabled for this tenant'] });
        }
        if (document === undefined) return json(200, { errors: ['Failed to fetch the metadata document'] });
        const { errors, validation = { valid: true, violations: [], warnings: [] }, ...fields } = document;
        if (errors !== undefined) return json(200, { errors });
        return json(200, { client_id: this.named(address)?.client_id, validation, mapped_fields: { external_client_id: address, ...fields } });
      }
      if (this.settings['client_id_metadata_document_supported'] !== true) return json(400, { message: 'client_id_metadata_document_supported is off' });
      if (this.faults.registerFails || document === undefined) return json(400, { message: 'the document changed' });
      const isNew = this.named(address) === undefined;
      const { client_id } = this.register(address, this.faults.newApp);
      return this.faults.registerAnswerLost ? json(400, { message: 'lost' }) : json(isNew ? 201 : 200, { client_id });
    }
    if (kind === 'grants') {
      if (method === 'DELETE') {
        if (!this.faults.agreementsStay) this.agreements = this.agreements.filter((a) => a.id !== id);
        return new Response(null, { status: 204 });
      }
      const by = { audience: 'audience', client_id: 'clientID', user_id: 'user_id' };
      return list('grants', this.agreements.filter((a) => Object.entries(by).every(([query, field]) => !url.searchParams.has(query) || a[field] === url.searchParams.get(query))));
    }
    if (kind === 'tenants' && method === 'PATCH' && this.faults.settingsFail) return json(400, { message: 'no' });
    if (kind === 'tenants') {
      if (method === 'PATCH') Object.assign(this.settings, body);
      return json(200, this.settings);
    }
    if (kind === 'actions' && id === 'triggers') return list('bindings', this.bindings[more!]!);
    if (kind === 'actions') return more === undefined ? list('actions', this.actions) : one(this.actions.find((a) => a.id === more));
    if (kind === 'connections' && more === 'clients' && method === 'PATCH') {
      const connection = this.connections.find((c) => c.id === id)!;
      for (const { client_id, status } of body as unknown as { client_id: string; status: boolean }[]) {
        connection.clients = connection.clients.filter((c: string) => c !== client_id);
        if (status) connection.clients.push(client_id);
      }
      return new Response(null, { status: 204 });
    }
    if (kind === 'connections' && more === 'clients') {
      return json(200, { clients: this.connections.find((c) => c.id === id)!.clients.map((client_id: string) => ({ client_id })) });
    }
    if (kind === 'connections') {
      if (method === 'POST') {
        this.connections.push({ id: newId('con'), clients: [], ...body });
        return json(201, this.connections.at(-1));
      }
      if (id === undefined) {
        // Only the fields asked for, so that no other sign-in's secret is ever read.
        const fields = url.searchParams.get('fields')!.split(',');
        if (url.searchParams.get('include_fields') === 'false') {
          assertNoOptionsShown(fields);
          return list('connections', this.connections.map(({ clients: _, options: __, ...shown }) => shown));
        }
        return list('connections', this.connections.map((c) => Object.fromEntries(fields.filter((f) => f in c).map((f) => [f, c[f]]))));
      }
      const connection = this.connections.find((c) => c.id === id);
      if (connection !== undefined && method === 'PATCH') Object.assign(connection, body);
      if (connection === undefined) return one(undefined);
      const { clients: _, options, ...shown }: Row = connection;
      const { client_secret: __, ...withoutSecret } = options ?? {};
      return json(200, this.faults.hidesOptions ? shown : { ...shown, options: this.faults.hidesSecret ? withoutSecret : options });
    }
    const table = tables[kind];
    if (table === undefined) return json(404, {});
    const [key, rows, set, idKey, prefix] = table;
    if (method === 'POST') {
      const made: Row = { [idKey]: newId(prefix), ...body, ...(kind === 'clients' ? { client_secret: randomBytes(24).toString('base64url') } : {}) };
      if (kind === 'clients') {
        this.tokens.push(made['client_secret'] as string);
        this.newClient(made['client_id'] as string);
      }
      set([...rows(), made]);
      return json(201, made);
    }
    if (method === 'PATCH' && kind === 'clients') {
      const row = rows().find((r) => r[idKey] === id);
      if (row === undefined) return one(undefined);
      if (row['external_client_id'] !== undefined && row['external_client_id'] === this.faults.clientChangesFail) return json(400, { message: 'no' });
      Object.assign(row, body);
      return json(200, strip(row));
    }
    if (method === 'DELETE' && kind === 'client-grants' && this.faults.clientGrantsStay) return new Response(null, { status: 204 });
    if (method === 'DELETE') {
      if (kind === 'clients') this.agreements = this.agreements.filter((a) => a.clientID !== id);
      set(rows().filter((row) => row[idKey] !== id));
      if (kind === 'clients') for (const connection of this.connections) connection.clients = connection.clients.filter((c: string) => c !== id);
      const gone = kind === 'clients' ? (g: Row) => g.client_id === id : (g: Row) => !this.apis.some((a) => a.identifier === g.audience);
      this.grants = this.grants.filter((g) => !gone(g));
      return new Response(null, { status: 204 });
    }
    if (id !== undefined) return one(rows().map(strip).find((row) => row[idKey] === id));
    const wanted = ['audience', 'client_id', 'subject_type', 'default_for'].filter((name) => url.searchParams.has(name));
    // Like the strictest reading of Auth0's docs: an unfiltered list has only the apps' own machine grants.
    const plain = kind === 'client-grants' && !wanted.includes('subject_type') && !wanted.includes('default_for');
    return list(key, rows().map(strip).filter((row) =>
      wanted.every((name) => row[name] === url.searchParams.get(name)) && (!plain || (row['subject_type'] === 'client' && row['default_for'] === undefined))));

    function one(row: Row | undefined): Response {
      return row === undefined ? json(404, { errorCode: 'inexistent' }) : json(200, row);
    }
  }
}
