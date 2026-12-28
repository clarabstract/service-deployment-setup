import type { Address } from '../address.ts';
import { SIGN_IN_CALLBACK, redirectUrlProblem } from '../config.ts';
import { checkFailed } from '../setup-error.ts';
import type { Auth0Api, Auth0Client, Auth0Grant, Auth0Management } from '../vendors/auth0.ts';
import { FOR_ALL_SERVICES, SETUP_MARK, readConnections, takeOffConnections } from './connections.ts';
import { registeredItself } from './named-clients.ts';

/** Which of the two apps that all services share this one is. */
const SHARED_MARK = 'service-deployment-setup-shared';

/** A year from the sign-in, and no sooner for want of use. The provider wants the second time to be the shorter one, so it is by one second. */
export const REFRESH_TOKEN = {
  rotation_type: 'rotating', expiration_type: 'expiring', leeway: 10, idle_token_lifetime: 31_557_599, token_lifetime: 31_557_600,
  infinite_idle_token_lifetime: false, infinite_token_lifetime: false,
} as const;

/** One of the two apps that all services share, as the contract's Writes has it. */
export interface SharedApp {
  readonly id: 'chat-and-script' | 'admin-pages';
  readonly who: string;
  readonly name: string;
  readonly kind: 'native' | 'spa';
  readonly refreshToken: Readonly<Record<string, unknown>>;
}

export const CHAT_APP: SharedApp = {
  id: 'chat-and-script', who: 'the chat and script app', name: 'Chat clients and scripts', kind: 'native', refreshToken: REFRESH_TOKEN,
};
/** Seven days from the sign-in, and three without use. */
export const ADMIN_APP: SharedApp = {
  id: 'admin-pages', who: "the admin pages' app", name: 'Admin pages', kind: 'spa',
  refreshToken: { ...REFRESH_TOKEN, token_lifetime: 604_800, idle_token_lifetime: 259_200 },
};
export const GRANT_TYPES = ['authorization_code', 'refresh_token'] as const;

export const adminPage = (address: Pick<Address, 'origin'>): string => `${address.origin}/admin/`;
/** The admin page of the service an API is for, or undefined for an API that isn't one of the setup's. */
export const adminPageOf = (audience: string): string | undefined => (/^https:\/\/[^/]+\/mcp$/.test(audience) ? `${audience.slice(0, -'mcp'.length)}admin/` : undefined);

/** Finds a shared app by its mark. An app that isn't an administrator's own never counts. */
export const sharedApps = (clients: readonly Auth0Client[], app: SharedApp): Auth0Client[] =>
  clients.filter((client) => client.client_metadata?.[SHARED_MARK] === app.id && client.is_first_party !== false && !registeredItself(client));

/** Whether a run stopped before it gave the app anything: until then, whatever connection it is on is Auth0's own doing. */
export const isUnfinished = async (auth0: Auth0Management, client: Auth0Client): Promise<boolean> =>
  [...(client.callbacks ?? []), ...(client.allowed_logout_urls ?? [])].length === 0 && (await auth0.grantsOf(client.client_id)).length === 0;

/** Takes an app that can't do anything yet off every connection, since Auth0 puts a new one on some by itself. */
export async function takeOffEveryConnection(auth0: Auth0Management, who: string, clientId: string): Promise<string[]> {
  const lines = await takeOffConnections(auth0, [clientId]);
  const left = (await readConnections(auth0)).filter(({ clients }) => clients.includes(clientId)).map(({ name }) => name);
  if (left.length > 0) throw checkFailed(`${who}, ${clientId}, was taken off every connection, and Auth0 still shows it on ${left.join(' and ')}. Run apply again.`);
  return lines;
}

/** Makes a shared app, and takes it off every connection before it can do anything. */
export async function makeSharedApp(auth0: Auth0Management, app: SharedApp): Promise<string> {
  const { client_id } = await auth0.createClient({
    name: app.name, ...settingsOf(app), callbacks: [], allowed_logout_urls: [], allowed_origins: [], web_origins: [], cross_origin_authentication: false,
    client_metadata: { [SETUP_MARK]: FOR_ALL_SERVICES, [SHARED_MARK]: app.id },
  });
  await takeOffEveryConnection(auth0, app.who, client_id);
  return client_id;
}

const settingsOf = (app: SharedApp): Record<string, unknown> => ({
  app_type: app.kind, is_first_party: true, oidc_conformant: true, grant_types: [...GRANT_TYPES], token_endpoint_auth_method: 'none',
  jwt_configuration: { alg: 'RS256' }, refresh_token: app.refreshToken,
});

/** What a run writes to a shared app that is there: only what differs, and never anything that lets someone in, which the read-back judges. */
export function settingsToRight(app: SharedApp, client: Auth0Client): Record<string, unknown> {
  const change: Record<string, unknown> = {};
  if (client.app_type !== app.kind) change['app_type'] = app.kind;
  if (client.token_endpoint_auth_method !== 'none') change['token_endpoint_auth_method'] = 'none';
  if (GRANT_TYPES.some((type) => !(client.grant_types ?? []).includes(type))) change['grant_types'] = [...new Set([...(client.grant_types ?? []), ...GRANT_TYPES])];
  if (refreshTokenProblems(app.who, client, app.refreshToken).length > 0) change['refresh_token'] = app.refreshToken;
  return change;
}

export interface AppProblems {
  readonly differences: string[];
  /** What the app has beyond Writes that could hand a sign-in to someone else. */
  readonly waysIn: string[];
}

export function refreshTokenProblems(who: string, app: Auth0Client, wanted: SharedApp['refreshToken']): string[] {
  const problems: string[] = [];
  const refresh = app.refresh_token ?? {};
  for (const [name, right] of Object.entries(wanted)) {
    const found = refresh[name] ?? (typeof right === 'boolean' ? false : undefined);
    if (found !== right) problems.push(`${who}'s refresh token setting ${name} is ${JSON.stringify(found) ?? 'not set'} and not ${JSON.stringify(right)}`);
  }
  const policies = refresh['policies'];
  if (Array.isArray(policies) && policies.length > 0) problems.push(`${who} has a multi-resource refresh token policy`);
  return problems;
}

/** What is wrong with a shared app whatever it is for: all but its return addresses and its connections. */
export function appProblems(app: SharedApp, client: Auth0Client): AppProblems {
  const { who } = app;
  const differences: string[] = [];
  const waysIn: string[] = [];
  const extra = (what: string, found: readonly string[] | undefined, right: readonly string[], list: string[]): void => {
    const beyond = (found ?? []).filter((value) => !right.includes(value));
    if (beyond.length > 0) list.push(`${who} has the ${what} ${beyond.join(' and ')}, which the setup doesn't give it. Take it off in Auth0`);
  };
  if (client.app_type !== app.kind) differences.push(`${who} is of the kind ${client.app_type ?? 'none'} and not ${app.kind}`);
  if (client.is_first_party === false) differences.push(`${who} isn't first-party`);
  if (client.token_endpoint_auth_method !== 'none') differences.push(`${who} signs in with a secret`);
  extra('grant type', client.grant_types, GRANT_TYPES, waysIn);
  for (const type of GRANT_TYPES) if (!(client.grant_types ?? []).includes(type)) differences.push(`${who} lacks the grant type ${type}`);
  extra('web origin', client.web_origins, [], waysIn);
  extra('origin for CORS', client.allowed_origins, [], differences);
  if (app === CHAT_APP) extra('logout address', client.allowed_logout_urls, [], waysIn);
  if (app === CHAT_APP && client.skip_non_verifiable_callback_uri_confirmation_prompt === true) differences.push(`${who} skips the confirmation of a sign-in that returns to a loopback address`);
  differences.push(...refreshTokenProblems(who, client, app.refreshToken));
  return { differences, waysIn };
}

export interface ChatReturns {
  /** Every address the app may return to, and whether this config lists it. The scripts' own counts as listed. */
  readonly addresses: readonly { readonly address: string; readonly isListed: boolean }[];
  readonly missing: readonly string[];
  /** Ones that no config could list. */
  readonly waysIn: readonly string[];
}

export function chatReturns(client: Auth0Client, listed: readonly string[]): ChatReturns {
  const right = [SIGN_IN_CALLBACK, ...listed];
  const found = client.callbacks ?? [];
  return {
    addresses: found.map((address) => ({ address, isListed: right.includes(address) })),
    missing: right.filter((address) => !found.includes(address)),
    waysIn: found.filter((address) => address !== SIGN_IN_CALLBACK && redirectUrlProblem(address) !== undefined),
  };
}

/** What is wrong with where the admin pages' app may return to. `granted` are the APIs with a grant for its users. */
export function adminReturnProblems(client: Auth0Client, apis: readonly Auth0Api[], granted: readonly Auth0Grant[]): AppProblems {
  const differences: string[] = [];
  const waysIn: string[] = [];
  const isGranted = (audience: string): boolean => granted.some((grant) => grant.audience === audience && grant.client_id === client.client_id && grant.subject_type === 'user');
  for (const address of new Set([...(client.callbacks ?? []), ...(client.allowed_logout_urls ?? [])])) {
    const api = apis.find(({ identifier }) => adminPageOf(identifier) === address);
    if (api === undefined) waysIn.push(`${ADMIN_APP.who} may return to ${address}, which is no service's admin page. Take it off in Auth0`);
    else if (!isGranted(api.identifier)) {
      differences.push(`${ADMIN_APP.who} may return to ${address}, though it has no grant on the API ${api.name ?? ''} (${api.identifier}). A run for that service left it behind, and its next apply puts it right`);
    }
  }
  return { differences, waysIn };
}
