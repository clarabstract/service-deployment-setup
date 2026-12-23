// An Auth0 tenant in memory: its Management API, its sign-in endpoints, and
// the Actions it runs, which are the real stub's code.
import { generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { MANAGEMENT_SCOPES } from '../../src/vendors/auth0.ts';

type Row = Record<string, any>;
const json = (status: number, body: unknown): Response => new Response(JSON.stringify(body), { status });
let n = 0;
export const newId = (prefix: string): string => `${prefix}_${(++n).toString().padStart(6, '0')}`;

export class FakeAuth0 {
  readonly domain = 'tenant.example.auth0.com';
  readonly setup = { id: 'setup-client', secret: 'setup-secret-0123456789' };
  scopes: string[] = [...MANAGEMENT_SCOPES];
  settings: Row = { resource_parameter_profile: 'audience', flags: { enable_dynamic_client_registration: false } };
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
  connections: Row[] = [{ id: 'con_1', name: 'Username-Password-Authentication', clients: ['someone-else'] }];
  /** Every access and refresh token given out, for a search of what the run left behind. */
  readonly tokens: string[] = [];
  machineTokens = 0;
  readonly revoked: string[] = [];
  /** Turned on to make the tenant misbehave. */
  faults = { registersAnyone: false, ignoresGrants: false, ignoresScopes: false, tokenStatus: 0, revokeFails: false, readFails: '', hooksNotAllowed: false };
  readonly #refresh = new Map<string, { sub: string; client: string; audience: string; scope: string }>();
  readonly #codes = new Map<string, { sub: string; client: string; audience: string; scope: string; challenge: string; redirect: string }>();
  readonly #key: KeyObject;

  constructor(keysFile: string) {
    const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
    this.#key = privateKey;
    writeFileSync(keysFile, JSON.stringify({ keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'k1', use: 'sig', alg: 'RS256' }] }));
  }

  /** The browser's part of a sign-in: gives where Auth0 sends it back to. */
  authorize(url: URL, sub: string): URL {
    const q = url.searchParams;
    const client = this.clients.find((c) => c.client_id === q.get('client_id'));
    const redirect = q.get('redirect_uri')!;
    if (!client?.callbacks?.includes(redirect)) throw new Error('callback mismatch');
    const code = randomBytes(24).toString('base64url');
    this.tokens.push(code);
    this.#codes.set(code, {
      sub, client: client.client_id, audience: q.get('audience')!, scope: q.get('scope')!, challenge: q.get('code_challenge')!, redirect,
    });
    const back = new URL(redirect);
    back.searchParams.set('code', code);
    back.searchParams.set('state', q.get('state')!);
    return back;
  }

  #sign(payload: Row): string {
    const part = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url');
    const head = `${part({ alg: 'RS256', typ: 'at+jwt', kid: 'k1' })}.${part(payload)}`;
    const token = `${head}.${sign('RSA-SHA256', Buffer.from(head), this.#key).toString('base64url')}`;
    this.tokens.push(token);
    return token;
  }

  async #issue(trigger: 'post-login' | 'credentials-exchange', client: Row, audience: string, sub: string, scopes: string[]): Promise<string> {
    const claims: Row = {};
    for (const binding of this.bindings[trigger]!) {
      const action = this.actions.find((a) => a.id === binding.action.id);
      if (action === undefined || !action.code.includes('exports.')) continue;
      const module = { exports: {} as Row };
      new Function('exports', 'module', 'require', action.code)(module.exports, module, () => ({}));
      const handler = trigger === 'post-login' ? module.exports['onExecutePostLogin'] : module.exports['onExecuteCredentialsExchange'];
      await handler(
        { secrets: this.actionSecrets.get(action.id) ?? {}, resource_server: { identifier: audience }, client: { client_id: client.client_id }, user: { user_id: sub } },
        { accessToken: { setCustomClaim: (k: string, v: unknown) => (claims[k] = v) }, access: { deny: (...why: string[]) => { throw new Error(why.join()); } } },
      );
    }
    const now = Math.floor(Date.now() / 1000);
    return this.#sign({
      iss: `https://${this.domain}/`, sub, aud: audience, iat: now, exp: now + 3600, client_id: client.client_id, jti: randomBytes(8).toString('hex'),
      scope: scopes.join(' '), ...claims,
    });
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
      const access_token = await this.#issue('credentials-exchange', client, body['audience'], `${client.client_id}@clients`, scopes);
      return json(200, { access_token, token_type: 'Bearer', expires_in: 3600 });
    }
    let session: { sub: string; client: string; audience: string; scope: string } | undefined;
    if (body['grant_type'] === 'authorization_code') {
      const code = this.#codes.get(body['code']);
      this.#codes.delete(body['code']);
      const { createHash } = await import('node:crypto');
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
    const access_token = await this.#issue('post-login', client, session.audience, session.sub, grant.scope);
    const answer: Row = { access_token, token_type: 'Bearer', expires_in: 3600, scope: session.scope };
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
    if (this.faults.readFails !== '' && url.pathname.includes(this.faults.readFails) && method === 'GET') return json(403, { errorCode: 'insufficient_scope' });
    if (kind === 'hooks' && this.faults.hooksNotAllowed) {
      return json(403, { statusCode: 403, error: 'Forbidden', message: 'Feature is deprecated to read-only.', errorCode: 'hooks_not_allowed' });
    }
    if (kind === 'actions' && url.searchParams.has('include_totals')) return json(400, { errorCode: 'invalid_query_string' });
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
    if (kind === 'tenants') {
      if (method === 'PATCH') Object.assign(this.settings, body);
      return json(200, this.settings);
    }
    if (kind === 'actions' && id === 'triggers') return list('bindings', this.bindings[more!]!);
    if (kind === 'actions') return more === undefined ? list('actions', this.actions) : one(this.actions.find((a) => a.id === more));
    if (kind === 'connections' && more === 'clients') {
      return json(200, { clients: this.connections.find((c) => c.id === id)!.clients.map((client_id: string) => ({ client_id })) });
    }
    if (kind === 'connections') return list('connections', this.connections.filter((c) => c.name === url.searchParams.get('name')));
    const table = tables[kind];
    if (table === undefined) return json(404, {});
    const [key, rows, set, idKey, prefix] = table;
    if (method === 'POST') {
      const made = { [idKey]: newId(prefix), ...body, ...(kind === 'clients' ? { client_secret: randomBytes(24).toString('base64url') } : {}) };
      if (kind === 'clients') this.tokens.push(made['client_secret'] as string);
      set([...rows(), made]);
      return json(201, made);
    }
    if (method === 'DELETE') {
      set(rows().filter((row) => row[idKey] !== id));
      const gone = kind === 'clients' ? (g: Row) => g.client_id === id : (g: Row) => !this.apis.some((a) => a.identifier === g.audience);
      this.grants = this.grants.filter((g) => !gone(g));
      return new Response(null, { status: 204 });
    }
    if (id !== undefined) return one(rows().map(strip).find((row) => row[idKey] === id));
    const wanted = ['audience', 'subject_type', 'default_for'].filter((name) => url.searchParams.has(name));
    // Like the strictest reading of Auth0's docs: an unfiltered list has only the apps' own machine grants.
    const plain = kind === 'client-grants' && !wanted.includes('subject_type') && !wanted.includes('default_for');
    return list(key, rows().map(strip).filter((row) =>
      wanted.every((name) => row[name] === url.searchParams.get(name)) && (!plain || (row['subject_type'] === 'client' && row['default_for'] === undefined))));

    function one(row: Row | undefined): Response {
      return row === undefined ? json(404, { errorCode: 'inexistent' }) : json(200, row);
    }
  }
}
