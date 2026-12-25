import type { Address } from '../address.ts';
import { redirectUrls } from '../apply/wanted.ts';
import type { Config } from '../config.ts';
import type { Auth0Client } from '../vendors/auth0.ts';
import { isGoogleSignIn, type OpenConnection } from './connections.ts';

/** An app the setup makes, as the contract's Writes has it. */
export interface WantedApp {
  readonly who: string;
  readonly clientId: string;
  readonly kind: 'native' | 'spa' | 'non_interactive';
  readonly isPublic: boolean;
  readonly grantTypes: readonly string[];
  readonly callbacks: readonly string[];
  readonly logoutUrls: readonly string[];
  readonly refreshToken: Readonly<Record<string, unknown>>;
  readonly onGoogle: boolean;
}

/** A year from the sign-in, and no sooner for want of use. The provider wants the second time to be the shorter one, so it is by one second. */
export const REFRESH_TOKEN = {
  rotation_type: 'rotating', expiration_type: 'expiring', leeway: 10, idle_token_lifetime: 31_557_599, token_lifetime: 31_557_600,
  infinite_idle_token_lifetime: false, infinite_token_lifetime: false,
} as const;

export const adminPage = (address: Address): string => `${address.origin}/admin/`;

export const ownerApp = (clientId: string, config: Config, proven: boolean): WantedApp => ({
  who: "the owner's app", clientId, kind: 'native', isPublic: true, grantTypes: ['authorization_code', 'refresh_token'],
  callbacks: redirectUrls(config, proven), logoutUrls: [], refreshToken: REFRESH_TOKEN, onGoogle: true,
});
export const adminApp = (clientId: string, address: Address): WantedApp => ({
  who: "the admin page's app", clientId, kind: 'spa', isPublic: true, grantTypes: ['authorization_code'],
  callbacks: [adminPage(address)], logoutUrls: [adminPage(address)], refreshToken: {}, onGoogle: true,
});
export const scriptApp = (clientId: string): WantedApp => ({
  who: "the script's app", clientId, kind: 'non_interactive', isPublic: false, grantTypes: ['client_credentials'],
  callbacks: [], logoutUrls: [], refreshToken: {}, onGoogle: false,
});

export interface AppProblems {
  readonly differences: string[];
  /** What the app has beyond Writes that could hand a sign-in to someone else. */
  readonly waysIn: string[];
}

export function refreshTokenProblems(who: string, app: Auth0Client, wanted: WantedApp['refreshToken']): string[] {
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

export function appProblems(wanted: WantedApp, clients: readonly Auth0Client[], connections: readonly OpenConnection[]): AppProblems {
  const { who, clientId } = wanted;
  const differences: string[] = [];
  const waysIn: string[] = [];
  const app = clients.find((client) => client.client_id === clientId);
  if (app === undefined) return { differences: [`${who} isn't there`], waysIn };
  const compare = (what: string, found: readonly string[] | undefined, right: readonly string[], opens: boolean): void => {
    const extra = (found ?? []).filter((value) => !right.includes(value));
    const missing = right.filter((value) => !(found ?? []).includes(value));
    if (extra.length > 0) (opens ? waysIn : differences).push(`${who} has the ${what} ${extra.join(' and ')}, which the setup doesn't give it`);
    if (missing.length > 0) differences.push(`${who} lacks the ${what} ${missing.join(' and ')}`);
  };
  if (app.app_type !== wanted.kind) differences.push(`${who} is of the kind ${app.app_type ?? 'none'} and not ${wanted.kind}`);
  if (app.is_first_party === false) differences.push(`${who} isn't first-party`);
  if (wanted.isPublic && app.token_endpoint_auth_method !== 'none') differences.push(`${who} signs in with a secret`);
  compare('grant type', app.grant_types, wanted.grantTypes, true);
  compare('return address', app.callbacks, wanted.callbacks, true);
  compare('logout address', app.allowed_logout_urls, wanted.logoutUrls, true);
  compare('web origin', app.web_origins, [], true);
  compare('origin for CORS', app.allowed_origins, [], false);
  differences.push(...refreshTokenProblems(who, app, wanted.refreshToken));
  for (const connection of connections) {
    const right = wanted.onGoogle && isGoogleSignIn(connection);
    if (connection.clients.includes(clientId) !== right) differences.push(`${who} ${right ? "isn't" : 'is'} enabled on the connection ${connection.name}`);
  }
  return { differences, waysIn };
}
