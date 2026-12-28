import type { Address } from '../address.ts';
import { WRITTEN_WAYS, type WrittenWay } from '../auth0/connections.ts';
import { decodeToken } from '../auth0/token-claims.ts';
import type { Config } from '../config.ts';
import { Api, VendorError } from '../http.ts';
import type { Secrets } from '../secrets.ts';
import type { FixedCaller } from '../service-code/token-check.ts';
import { EXIT, SetupError, badInput } from '../setup-error.ts';
import { Auth0Management, Auth0SignIn, MANAGEMENT_SCOPES } from '../vendors/auth0.ts';
import { GOOGLE_BASES, GoogleCloud, type GoogleApis } from '../vendors/google.ts';
import { Neon } from '../vendors/neon.ts';
import type { World } from '../world.ts';

export interface Credentials {
  readonly auth0ClientId: string;
  readonly auth0ClientSecret: string;
  readonly googleToken: string;
  readonly neonKey: string;
  /** The secrets of the owner's own clients at Google and Discord, on a run that is given them. */
  readonly signInSecrets: Readonly<Record<WrittenWay, string | undefined>>;
}

type Auth0Credentials = Pick<Credentials, 'auth0ClientId' | 'auth0ClientSecret'>;

/** The only two that confirm-client uses. */
export function readAuth0Credentials(environment: NodeJS.ProcessEnv, secrets: Secrets): Auth0Credentials {
  const missing = ['AUTH0_CLIENT_ID', 'AUTH0_CLIENT_SECRET'].filter((name) => !environment[name]);
  if (missing.length > 0) throw badInput(`The environment lacks ${missing.join(', ')}.`);
  return { auth0ClientId: environment['AUTH0_CLIENT_ID']!, auth0ClientSecret: secrets.add(environment['AUTH0_CLIENT_SECRET']!) };
}

/** Takes the run's credentials from the environment, and remembers them so that nothing prints them. */
export function readCredentials(environment: NodeJS.ProcessEnv, secrets: Secrets): Credentials {
  const names = ['AUTH0_CLIENT_ID', 'AUTH0_CLIENT_SECRET', 'GOOGLE_OAUTH_ACCESS_TOKEN', 'NEON_API_KEY'] as const;
  const missing = names.filter((name) => !environment[name]);
  if (missing.length > 0) throw badInput(`The environment lacks ${missing.join(', ')}.`);
  const value = (name: (typeof names)[number]): string => environment[name]!;
  for (const name of names.slice(1)) secrets.add(value(name));
  const given = (way: WrittenWay): string | undefined => {
    const secret = environment[WRITTEN_WAYS[way].secret];
    return secret ? secrets.add(secret) : undefined;
  };
  return {
    signInSecrets: { google: given('google'), discord: given('discord') },
    auth0ClientId: value('AUTH0_CLIENT_ID'), auth0ClientSecret: value('AUTH0_CLIENT_SECRET'),
    googleToken: value('GOOGLE_OAUTH_ACCESS_TOKEN'), neonKey: value('NEON_API_KEY'),
  };
}

export function googleCloud(world: World, secrets: Secrets, project: string, token: string): GoogleCloud {
  const headers = { authorization: `Bearer ${token}`, 'x-goog-user-project': project };
  const apis = Object.fromEntries(
    Object.entries(GOOGLE_BASES).map(([name, base]) => [
      name, new Api({ vendor: 'Google Cloud', base, fetch: world.fetch, secrets, headers: () => headers, sleep: world.sleep }),
    ]),
  ) as unknown as GoogleApis;
  return new GoogleCloud(apis, project, world.sleep);
}

export const neonApi = (world: World, secrets: Secrets, key: string): Neon =>
  new Neon(
    new Api({
      vendor: 'Neon', base: 'https://console.neon.tech/api/v2', fetch: world.fetch, secrets, sleep: world.sleep,
      headers: () => ({ authorization: `Bearer ${key}` }),
    }),
    world.sleep,
  );

export const auth0SignIn = (world: World, secrets: Secrets, domain: string): Auth0SignIn =>
  new Auth0SignIn(domain, world.fetch, (secret) => void secrets.add(secret));

/** Gets the setup's own Management API token, and refuses one with other scopes than the setup uses. */
export async function auth0Management(
  world: World, secrets: Secrets, config: Config, credentials: Auth0Credentials,
): Promise<{ management: Auth0Management; token: string }> {
  const base = `https://${config.auth0.domain}/api/v2`;
  const answer = await auth0SignIn(world, secrets, config.auth0.domain).clientCredentials(
    credentials.auth0ClientId, credentials.auth0ClientSecret, `${base}/`,
  );
  const token = answer.accessToken;
  if (token === undefined) {
    if (answer.status === 401 || answer.status === 403) {
      throw badInput(`Auth0 gives AUTH0_CLIENT_ID no token for its Management API (HTTP ${answer.status} ${answer.error}).`);
    }
    throw new SetupError(EXIT.other, `Auth0 gave no token for its Management API (HTTP ${answer.status} ${answer.error}).`);
  }
  const claimed = decodeToken(token)?.['scope'];
  const held = new Set((answer.scope ?? (typeof claimed === 'string' ? claimed : '')).split(' ').filter((scope) => scope !== ''));
  const missing = MANAGEMENT_SCOPES.filter((scope) => !held.has(scope));
  const others = [...held].filter((scope) => !(MANAGEMENT_SCOPES as readonly string[]).includes(scope));
  if (missing.length > 0 || others.length > 0) {
    throw badInput(
      `The grant of AUTH0_CLIENT_ID on Auth0's Management API has to list exactly the scopes the setup uses.${
        missing.length > 0 ? ` It lacks ${missing.join(', ')}.` : ''}${others.length > 0 ? ` It shouldn't have ${others.join(', ')}.` : ''}`,
    );
  }
  const management = new Auth0Management(
    new Api({ vendor: 'Auth0', base, fetch: world.fetch, secrets, sleep: world.sleep, headers: () => ({ authorization: `Bearer ${token}` }) }),
  );
  return { management, token };
}

/** Turns a vendor's refusal of a credential into code 2, naming the variable it came from. */
export async function withCredential<T>(variable: string, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof VendorError && error.status === 401) throw badInput(`${variable} isn't accepted (${error.message}).`);
    throw error;
  }
}

export const signInAppSetting = (address: Address, clientId: string): string => JSON.stringify({ issuer: address.issuer, clientId });

export const trustedIssuersSetting = (address: Address): string =>
  JSON.stringify([{ issuer: address.issuer, keysUrl: address.keysUrl, claims: { provider: 'auth0', namespace: address.namespace } }]);

/** The keys a service takes besides the tenant's own. */
export const fixedCallersSetting = (callers: readonly FixedCaller[]): string => JSON.stringify(callers);
