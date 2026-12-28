import { type Api, VendorError } from '../http.ts';

/** Exactly what the setup calls, by itself and through OpenTofu's provider. `init` lists them. */
export const MANAGEMENT_SCOPES = [
  'read:resource_servers', 'create:resource_servers', 'update:resource_servers', 'delete:resource_servers',
  'read:clients', 'create:clients', 'update:clients', 'delete:clients',
  'read:client_grants', 'create:client_grants', 'update:client_grants', 'delete:client_grants',
  'read:grants', 'delete:grants',
  'read:actions', 'create:actions', 'update:actions', 'delete:actions',
  'read:connections', 'create:connections', 'update:connections', 'read:connections_options', 'update:connections_options',
  'read:tenant_settings', 'update:tenant_settings',
  'read:forms', 'create:forms', 'update:forms', 'read:flows', 'create:flows', 'update:flows',
  'read:branding', 'update:branding',
  'read:email_provider', 'read:email_templates', 'read:attack_protection',
  'read:rules', 'read:hooks',
] as const;

export interface Auth0Client {
  readonly client_id: string;
  readonly name: string;
  readonly global?: boolean;
  readonly is_first_party?: boolean;
  readonly app_type?: string;
  readonly grant_types?: readonly string[];
  readonly callbacks?: readonly string[];
  readonly allowed_logout_urls?: readonly string[];
  readonly web_origins?: readonly string[];
  readonly allowed_origins?: readonly string[];
  readonly token_endpoint_auth_method?: string;
  readonly refresh_token?: Readonly<Record<string, unknown>>;
  readonly client_metadata?: Readonly<Record<string, string>>;
  /** The address of the description it was registered by. */
  readonly external_client_id?: string;
  readonly external_metadata_type?: string;
  /** `client` when it registered itself. */
  readonly external_metadata_created_by?: string;
  readonly third_party_security_mode?: string;
  readonly redirection_policy?: string;
  readonly oidc_support?: { readonly is_allowed?: boolean };
  readonly skip_non_verifiable_callback_uri_confirmation_prompt?: boolean | null;
}

/** What Auth0 makes of a client's description, without registering it. */
export interface Auth0Preview {
  /** Set when the description couldn't be fetched. */
  readonly errors?: readonly string[];
  readonly validation?: { readonly valid?: boolean; readonly violations?: readonly string[] };
  readonly mapped_fields?: {
    readonly external_client_id?: string;
    readonly name?: string;
    readonly app_type?: string;
    readonly callbacks?: readonly string[];
    readonly grant_types?: readonly string[];
    readonly token_endpoint_auth_method?: string;
  };
}

/** One person's consent to an app for one API, which Auth0 also calls a grant. */
export interface Auth0Agreement {
  readonly id: string;
  readonly clientID: string;
  readonly user_id: string;
  readonly audience: string;
}

export interface Auth0Api {
  readonly id: string;
  readonly identifier: string;
  readonly name?: string;
  readonly is_system?: boolean;
  readonly scopes?: readonly { readonly value: string }[];
  readonly signing_alg?: string;
  readonly token_lifetime?: number;
  readonly token_lifetime_for_web?: number;
  readonly enforce_policies?: boolean;
  readonly token_dialect?: string;
  readonly allow_offline_access?: boolean;
  readonly skip_consent_for_verifiable_first_party_clients?: boolean;
  readonly subject_type_authorization?: { readonly user?: { readonly policy?: string }; readonly client?: { readonly policy?: string } };
}

export interface Auth0Grant {
  readonly id: string;
  readonly client_id?: string;
  readonly audience: string;
  readonly scope?: readonly string[];
  readonly subject_type?: string;
  readonly allow_all_scopes?: boolean;
  readonly default_for?: string;
}

export interface Auth0Action {
  readonly id: string;
  readonly name: string;
  readonly code?: string;
  readonly runtime?: string;
  readonly status?: string;
  readonly created_at?: string;
  readonly all_changes_deployed?: boolean;
  readonly supported_triggers?: readonly { readonly id: string; readonly version: string }[];
  readonly dependencies?: readonly unknown[];
  readonly secrets?: readonly { readonly name: string }[];
  readonly deployed_version?: {
    readonly code?: string;
    readonly runtime?: string;
    readonly secrets?: readonly { readonly name: string }[];
    readonly dependencies?: readonly unknown[];
  };
}

/** One of Auth0's forms or flows, with whatever else Auth0 says of it. */
export type Auth0Document = Readonly<Record<string, unknown>> & { readonly id: string; readonly name?: string };

/** What the setup asks of the tenant's mail provider. Never its credentials as a whole. */
export interface MailProvider {
  readonly name: string;
  readonly enabled: boolean;
  readonly host: string | undefined;
  readonly fromAddress: string | undefined;
}

export interface Branding {
  readonly logo_url?: string | null;
  readonly colors?: { readonly primary?: string | null; readonly page_background?: unknown };
}

export interface Auth0Binding {
  readonly id: string;
  readonly display_name?: string;
  readonly action: { readonly id: string; readonly name?: string };
}

export interface Auth0Connection {
  readonly id: string;
  readonly name: string;
  readonly strategy: string;
}

/** What is only read of a connection by itself. */
export interface Auth0ConnectionDetails {
  /** Whether third-party apps may use it too. */
  readonly is_domain_connection?: boolean;
  /** They can hold its client secret. Undefined when Auth0 leaves them out. */
  readonly options?: Readonly<Record<string, unknown>>;
}

export interface TenantSettings {
  readonly default_audience?: string | null;
  readonly resource_parameter_profile?: string;
  readonly friendly_name?: string | null;
  readonly flags?: { readonly enable_dynamic_client_registration?: boolean; readonly revoke_refresh_token_grant?: boolean };
  /** Whether Auth0 knows a client by the address of its description. */
  readonly client_id_metadata_document_supported?: boolean;
  /** Whether it takes one nobody registered, too. */
  readonly client_id_metadata_document_dynamic_registration_supported?: boolean;
  readonly skip_non_verifiable_callback_uri_confirmation_prompt?: boolean | null;
}

export type Trigger = 'post-login' | 'credentials-exchange';

const id = encodeURIComponent;

/** Auth0's Management API for one tenant. */
export class Auth0Management {
  readonly #api: Api;
  constructor(api: Api) {
    this.#api = api;
  }

  /** `totals` is false for the Actions endpoints, which give totals unasked and don't document the parameter. */
  async #all<T>(path: string, key: string, totals = true): Promise<T[]> {
    const found: T[] = [];
    for (let page = 0; ; page++) {
      const answer = await this.#api.get<any>(`${path}${path.includes('?') ? '&' : '?'}per_page=50&page=${page}${totals ? '&include_totals=true' : ''}`);
      const items = (Array.isArray(answer) ? answer : answer[key]) as T[] | undefined;
      if (!Array.isArray(items)) throw new VendorError(`Auth0, GET ${path.split('?')[0]}`, 200, '', 'the answer has no list');
      found.push(...items);
      if (Array.isArray(answer) || typeof answer.total !== 'number' ? items.length < 50 : found.length >= answer.total || items.length === 0) {
        return found;
      }
    }
  }

  settings(): Promise<TenantSettings> {
    return this.#api.get<TenantSettings>('/tenants/settings');
  }
  async turnOnResourceParameter(): Promise<void> {
    await this.#api.request('PATCH', '/tenants/settings', { resource_parameter_profile: 'compatibility' });
  }
  async nameTenant(name: string): Promise<void> {
    await this.#api.request('PATCH', '/tenants/settings', { friendly_name: name });
  }
  branding(): Promise<Branding> {
    return this.#api.get<Branding>('/branding');
  }
  async changeBranding(body: Branding): Promise<void> {
    await this.#api.request('PATCH', '/branding', body);
  }
  /** Undefined when the tenant has none of its own. */
  async mailProvider(): Promise<MailProvider | undefined> {
    const found = await this.#api.find('/emails/provider?fields=name,enabled,default_from_address,credentials&include_fields=true');
    if (found === undefined) return undefined;
    return {
      name: String(found['name'] ?? ''), enabled: found['enabled'] === true,
      host: found['credentials']?.smtp_host as string | undefined, fromAddress: found['default_from_address'] as string | undefined,
    };
  }
  /** Whether Auth0 sends one of its own messages. One that was never set up isn't sent. */
  async sendsMessage(template: string): Promise<boolean> {
    return (await this.#api.find(`/email-templates/${id(template)}`))?.['enabled'] === true;
  }
  /** What is off, or doesn't cover what it should, of Auth0's protection of passwords. */
  async passwordProtection(): Promise<{ readonly guessing: boolean; readonly throttling: boolean; readonly throttlesSignUps: boolean }> {
    const [guessing, throttling] = await Promise.all([
      this.#api.get('/attack-protection/brute-force-protection'), this.#api.get('/attack-protection/suspicious-ip-throttling'),
    ]);
    const blocks = (one: Record<string, any>): boolean => one['enabled'] === true && Array.isArray(one['shields']) && one['shields'].includes('block');
    return { guessing: blocks(guessing), throttling: blocks(throttling), throttlesSignUps: Number(throttling['stage']?.['pre-user-registration']?.max_attempts) > 0 };
  }
  async setClientsByAddress(on: boolean): Promise<void> {
    await this.#api.request('PATCH', '/tenants/settings', { client_id_metadata_document_supported: on });
  }

  /** Every app Auth0 reports, the tenant's own hidden one included. */
  allClients(): Promise<Auth0Client[]> {
    return this.#all<Auth0Client>('/clients', 'clients');
  }
  /** Every app but the tenant's own global one. */
  async clients(): Promise<Auth0Client[]> {
    return (await this.allClients()).filter((client) => client.global !== true);
  }
  client(clientId: string): Promise<Auth0Client | undefined> {
    return this.#api.find<Auth0Client>(`/clients/${id(clientId)}`);
  }
  createClient(body: unknown): Promise<Auth0Client & { readonly client_secret?: string }> {
    return this.#api.request('POST', '/clients', body);
  }
  /** Has Auth0 read a client's description from its address, and registers nothing. */
  previewClient(address: string): Promise<Auth0Preview> {
    return this.#api.request('POST', '/clients/cimd/preview', { external_client_id: address });
  }
  /** Registers a client from its description, or updates the one that is there. */
  registerClient(address: string): Promise<{ readonly client_id: string }> {
    return this.#api.request('POST', '/clients/cimd/register', { external_client_id: address });
  }
  async changeClient(clientId: string, body: unknown): Promise<void> {
    await this.#api.request('PATCH', `/clients/${id(clientId)}`, body);
  }
  async deleteClient(clientId: string): Promise<void> {
    await this.#delete(`/clients/${id(clientId)}`);
  }

  /** Every API but Auth0's own. */
  async apis(): Promise<Auth0Api[]> {
    return (await this.#all<Auth0Api>('/resource-servers', 'resource_servers')).filter((api) => api.is_system !== true);
  }
  createApi(body: unknown): Promise<Auth0Api> {
    return this.#api.request('POST', '/resource-servers', body);
  }
  async deleteApi(apiId: string): Promise<void> {
    await this.#delete(`/resource-servers/${id(apiId)}`);
  }

  /**
   * Every grant on one API. Auth0 doesn't say whether an unfiltered list
   * leaves kinds out, so each kind is asked for too.
   */
  grants(audience: string): Promise<Auth0Grant[]> {
    return this.#grants(`audience=${id(audience)}`, ['', '&subject_type=client', '&subject_type=user', '&subject_type=anonymous_user', '&default_for=third_party_clients']);
  }
  /** Every grant of one app, on any API. */
  grantsOf(clientId: string): Promise<Auth0Grant[]> {
    return this.#grants(`client_id=${id(clientId)}`, ['', '&subject_type=client', '&subject_type=user', '&subject_type=anonymous_user']);
  }
  async #grants(query: string, kinds: readonly string[]): Promise<Auth0Grant[]> {
    const found = new Map<string, Auth0Grant>();
    for (const kind of kinds) {
      for (const grant of await this.#all<Auth0Grant>(`/client-grants?${query}${kind}`, 'client_grants')) found.set(grant.id, grant);
    }
    return [...found.values()];
  }
  async setGrantScopes(grantId: string, scope: readonly string[]): Promise<void> {
    await this.#api.request('PATCH', `/client-grants/${id(grantId)}`, { scope });
  }
  createGrant(body: unknown): Promise<Auth0Grant> {
    return this.#api.request('POST', '/client-grants', body);
  }
  async deleteGrant(grantId: string): Promise<void> {
    await this.#delete(`/client-grants/${id(grantId)}`);
  }

  /** People's agreements to one app: everyone's or one person's, for one API or for all. */
  async agreements(clientId: string, only: { readonly audience?: string; readonly userId?: string } = {}): Promise<Auth0Agreement[]> {
    const { audience, userId } = only;
    const query = `client_id=${id(clientId)}${audience === undefined ? '' : `&audience=${id(audience)}`}${userId === undefined ? '' : `&user_id=${id(userId)}`}`;
    // What is found here gets deleted, so Auth0's own filter isn't trusted alone.
    return (await this.#all<Auth0Agreement>(`/grants?${query}`, 'grants')).filter(
      (a) => a.clientID === clientId && (audience === undefined || a.audience === audience) && (userId === undefined || a.user_id === userId),
    );
  }
  /** By its own ID. Auth0's other call takes a user, and would end all of theirs. */
  async deleteAgreement(agreementId: string): Promise<void> {
    await this.#delete(`/grants/${id(agreementId)}`);
  }

  actions(): Promise<Auth0Action[]> {
    return this.#all<Auth0Action>('/actions/actions', 'actions', false);
  }
  action(actionId: string): Promise<Auth0Action | undefined> {
    return this.#api.find<Auth0Action>(`/actions/actions/${id(actionId)}`);
  }
  createAction(body: unknown): Promise<Auth0Action> {
    return this.#api.request('POST', '/actions/actions', body);
  }
  /** What the body leaves out, such as the secrets, stays as it is. */
  async changeAction(actionId: string, body: unknown): Promise<void> {
    await this.#api.request('PATCH', `/actions/actions/${id(actionId)}`, body);
  }
  async deployAction(actionId: string): Promise<void> {
    await this.#api.request('POST', `/actions/actions/${id(actionId)}/deploy`);
  }
  async deleteAction(actionId: string): Promise<void> {
    await this.#delete(`/actions/actions/${id(actionId)}`);
  }
  /** Puts these in place of the trigger's bindings, in this order. */
  async writeBindings(trigger: Trigger, bindings: readonly { readonly ref: { readonly type: 'binding_id' | 'action_id'; readonly value: string }; readonly display_name?: string }[]): Promise<void> {
    await this.#api.request('PATCH', `/actions/triggers/${trigger}/bindings`, { bindings });
  }
  /** The names and IDs alone. */
  documents(kind: 'forms' | 'flows'): Promise<Auth0Document[]> {
    return this.#all<Auth0Document>(`/${kind}`, kind);
  }
  document(kind: 'forms' | 'flows', documentId: string): Promise<Auth0Document | undefined> {
    return this.#api.find<Auth0Document>(`/${kind}/${id(documentId)}`);
  }
  createDocument(kind: 'forms' | 'flows', body: unknown): Promise<Auth0Document> {
    return this.#api.request('POST', `/${kind}`, body);
  }
  async changeDocument(kind: 'forms' | 'flows', documentId: string, body: unknown): Promise<void> {
    await this.#api.request('PATCH', `/${kind}/${id(documentId)}`, body);
  }
  bindings(trigger: Trigger): Promise<Auth0Binding[]> {
    return this.#all<Auth0Binding>(`/actions/triggers/${trigger}/bindings`, 'bindings', false);
  }
  async enabledRules(): Promise<{ readonly id: string; readonly name: string }[]> {
    return (await this.#all<{ id: string; name: string; enabled?: boolean }>('/rules', 'rules')).filter((rule) => rule.enabled !== false);
  }
  /** Undefined when Auth0 says the tenant can't have Hooks, as it does for each one created since 2023-10-16. */
  async enabledHooks(): Promise<{ readonly id: string; readonly name: string }[] | undefined> {
    try {
      return (await this.#all<{ id: string; name: string; enabled?: boolean }>('/hooks', 'hooks')).filter((hook) => hook.enabled !== false);
    } catch (error) {
      // This code alone: any other refusal means that Hooks may be there and weren't read.
      if (error instanceof VendorError && error.status === 403 && error.code === 'hooks_not_allowed') return undefined;
      throw error;
    }
  }

  /**
   * Every connection, without its options, which can hold secrets of other sign-ins.
   * Auth0 refuses `is_domain_connection` among the fields, though its answers have it.
   */
  connections(): Promise<Auth0Connection[]> {
    return this.#all<Auth0Connection>('/connections?fields=id,name,strategy&include_fields=true', 'connections');
  }
  /** Every connection that is open to all third-party apps. Asked for without the options and not by field, which Auth0 refuses for this one. */
  async domainConnections(): Promise<Auth0Connection[]> {
    const all = await this.#all<Auth0Connection & Auth0ConnectionDetails>('/connections?fields=options&include_fields=false', 'connections');
    return all.filter((connection) => connection.is_domain_connection === true).map(({ id, name, strategy }) => ({ id, name, strategy }));
  }
  async setDomainLevel(connectionId: string, on: boolean): Promise<void> {
    await this.#api.request('PATCH', `/connections/${id(connectionId)}`, { is_domain_connection: on });
  }
  /** One connection, with its options. */
  connection(connectionId: string): Promise<Auth0ConnectionDetails> {
    return this.#api.get<Auth0ConnectionDetails>(`/connections/${id(connectionId)}`);
  }
  createConnection(body: unknown): Promise<Auth0Connection> {
    return this.#api.request('POST', '/connections', body);
  }
  /** Replaces all of a connection's options. */
  async writeConnectionOptions(connectionId: string, options: unknown): Promise<void> {
    await this.#api.request('PATCH', `/connections/${id(connectionId)}`, { options });
  }
  async setConnectionClients(connectionId: string, changes: readonly { readonly client_id: string; readonly status: boolean }[]): Promise<void> {
    await this.#api.request('PATCH', `/connections/${id(connectionId)}/clients`, changes);
  }
  async connectionClients(connectionId: string): Promise<string[]> {
    const found: string[] = [];
    let from = '';
    do {
      const page = await this.#api.get(`/connections/${id(connectionId)}/clients?take=100${from === '' ? '' : `&from=${id(from)}`}`);
      found.push(...((page['clients'] ?? []) as { client_id: string }[]).map((client) => client.client_id));
      from = String(page['next'] ?? '');
    } while (from !== '');
    return found;
  }

  async #delete(path: string): Promise<void> {
    try {
      await this.#api.request('DELETE', path);
    } catch (error) {
      if (!(error instanceof VendorError && error.status === 404)) throw error;
    }
  }
}

export interface TokenAnswer {
  readonly status: number;
  readonly accessToken: string | undefined;
  readonly refreshToken: string | undefined;
  /** Auth0's `scope`, when it gives one. */
  readonly scope: string | undefined;
  readonly error: string;
  /** Auth0's `error_description`, fit to show. */
  readonly reason: string;
}

/** A text from Auth0 as a person may see it: no control or invisible formatting characters, and 300 characters at most. */
export const shownReason = (text: unknown): string => (typeof text === 'string' ? text.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, '').slice(0, 300) : '');

/** Auth0's sign-in endpoints for one tenant. No token or secret reaches an error from here. */
export class Auth0SignIn {
  readonly #domain: string;
  readonly #fetch: typeof globalThis.fetch;
  readonly #remember: (secret: string) => void;
  constructor(domain: string, fetch: typeof globalThis.fetch, remember: (secret: string) => void) {
    this.#domain = domain;
    this.#fetch = fetch;
    this.#remember = remember;
  }

  async #post(path: string, body: Record<string, unknown>): Promise<{ status: number; body: Record<string, unknown> }> {
    let response: Response;
    let text: string;
    try {
      response = await this.#fetch(`https://${this.#domain}${path}`, {
        method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json' }, body: JSON.stringify(body),
        redirect: 'error', signal: AbortSignal.timeout(30_000),
      });
      text = await response.text();
    } catch {
      return { status: 0, body: {} };
    }
    try {
      const parsed: unknown = JSON.parse(text);
      return { status: response.status, body: typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : {} };
    } catch {
      return { status: response.status, body: {} };
    }
  }

  async token(body: Record<string, unknown>): Promise<TokenAnswer> {
    const answer = await this.#post('/oauth/token', body);
    const textOf = (key: string): string | undefined => (typeof answer.body[key] === 'string' ? (answer.body[key] as string) : undefined);
    for (const key of ['access_token', 'refresh_token', 'id_token']) {
      const value = textOf(key);
      if (value !== undefined) this.#remember(value);
    }
    return {
      status: answer.status, accessToken: textOf('access_token'), refreshToken: textOf('refresh_token'), scope: textOf('scope'),
      error: /^[a-z_]{1,60}$/.test(textOf('error') ?? '') ? textOf('error')! : '',
      reason: shownReason(answer.body['error_description']),
    };
  }

  clientCredentials(clientId: string, clientSecret: string, audience: string, scope?: string): Promise<TokenAnswer> {
    return this.token({
      grant_type: 'client_credentials', client_id: clientId, client_secret: clientSecret, audience, ...(scope === undefined ? {} : { scope }),
    });
  }

  /** Tries to register a client, as a stranger would. */
  async register(name: string): Promise<{ status: number; clientId: string | undefined }> {
    const answer = await this.#post('/oidc/register', { client_name: name, redirect_uris: ['https://setup-check.invalid/callback'] });
    if (typeof answer.body['client_secret'] === 'string') this.#remember(answer.body['client_secret']);
    return { status: answer.status, clientId: typeof answer.body['client_id'] === 'string' ? answer.body['client_id'] : undefined };
  }

  /** Whether Auth0 took the refresh token back. */
  async revoke(clientId: string, refreshToken: string): Promise<boolean> {
    const answer = await this.#post('/oauth/revoke', { client_id: clientId, token: refreshToken });
    return answer.status === 200;
  }
}
