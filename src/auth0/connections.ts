import type { Config, SignInWay } from '../config.ts';
import { shownReason, type Auth0Client, type Auth0Connection, type Auth0Management } from '../vendors/auth0.ts';

/** Both the name and the strategy of Google sign-in. */
export const GOOGLE_SIGN_IN = 'google-oauth2';
/** In the metadata of each app the setup makes, with its service's name, so that another service's run knows it. */
export const SETUP_MARK = 'service-deployment-setup';

/** What the mark says on the two apps that all services share. */
export const FOR_ALL_SERVICES = 'all services';

/** The connection behind each way of signing in: its name and its strategy at Auth0. */
export const CONNECTION_OF: Readonly<Record<SignInWay, { readonly name: string; readonly strategy: string }>> = {
  google: { name: GOOGLE_SIGN_IN, strategy: GOOGLE_SIGN_IN },
  discord: { name: 'discord', strategy: 'oauth2' },
  password: { name: 'Username-Password-Authentication', strategy: 'auth0' },
};

/** A connection, and the apps it is enabled for. */
export interface OpenConnection extends Auth0Connection {
  readonly clients: readonly string[];
}

export const isConnectionOf = (way: SignInWay, { name, strategy }: Auth0Connection): boolean => name === CONNECTION_OF[way].name && strategy === CONNECTION_OF[way].strategy;
export const isGoogleSignIn = (connection: Auth0Connection): boolean => isConnectionOf('google', connection);

export async function readConnections(auth0: Auth0Management): Promise<OpenConnection[]> {
  const found: OpenConnection[] = [];
  for (const connection of await auth0.connections()) found.push({ ...connection, clients: await auth0.connectionClients(connection.id) });
  return found;
}

/** Opens a connection to apps, or closes it for them. Changes nothing for any other app. */
export async function setOpen(auth0: Auth0Management, connection: OpenConnection, apps: readonly string[], on: boolean): Promise<string[]> {
  const changes = apps.filter((id) => connection.clients.includes(id) !== on).map((id) => ({ client_id: id, status: on }));
  if (changes.length === 0) return [];
  await auth0.setConnectionClients(connection.id, changes);
  return changes.map(({ client_id }) => `${on ? 'Opened' : 'Closed'} the Auth0 connection ${connection.name} ${on ? 'to' : 'for'} the app ${client_id}.`);
}

/** Takes apps off every connection. Auth0 puts a new app on some by itself. */
export async function takeOffConnections(auth0: Auth0Management, apps: readonly string[]): Promise<string[]> {
  const changed: string[] = [];
  for (const connection of await readConnections(auth0)) changed.push(...(await setOpen(auth0, connection, apps, false)));
  return changed;
}

/** Every option of Google sign-in. Auth0 replaces all of them at once, so what isn't here is gone after a write. */
export const googleOptions = (clientId: string, clientSecret: string): Record<string, unknown> => ({
  client_id: clientId,
  client_secret: clientSecret,
  email: true,
  profile: true,
  scope: ['email', 'profile'],
  upstream_params: { prompt: { value: 'select_account' } },
  set_user_root_attributes: 'on_each_login',
});

/** Reads the profile at Discord. Whether the address is verified is Discord's own word, and nothing else's. */
const DISCORD_PROFILE = `function fetchUserProfile(accessToken, context, callback) {
  request.get({ url: 'https://discord.com/api/users/@me', headers: { Authorization: 'Bearer ' + accessToken }, json: true }, function (error, response, user) {
    if (error) return callback(error);
    if (response.statusCode !== 200 || !user || typeof user.id !== 'string') return callback(new Error('Discord gave no profile'));
    callback(null, {
      user_id: user.id,
      name: user.global_name || user.username,
      nickname: user.username,
      email: user.email || undefined,
      email_verified: user.verified === true
    });
  });
}`;

export const discordOptions = (clientId: string, clientSecret: string): Record<string, unknown> => ({
  client_id: clientId,
  client_secret: clientSecret,
  authorizationURL: 'https://discord.com/oauth2/authorize',
  tokenURL: 'https://discord.com/api/oauth2/token',
  scope: 'identify email',
  scripts: { fetchUserProfile: DISCORD_PROFILE },
  set_user_root_attributes: 'on_each_login',
});

type Options = Readonly<Record<string, unknown>>;

const isEmpty = (value: unknown): boolean =>
  value === undefined || value === null || value === false || value === '' || (typeof value === 'object' && Object.keys(value as object).length === 0);
const scopesIn = (scope: unknown): string => (Array.isArray(scope) ? scope : String(scope).split(/[ ,]+/)).slice().sort().join();

/** How the options found differ from the setup's, by name. No value of an option the setup doesn't write is shown. */
function optionProblems(title: string, key: string, found: Options | undefined, wanted: Options): string[] {
  if (found === undefined) return [`Auth0 doesn't show the options of ${title}`];
  const problems: string[] = [];
  const { client_id, client_secret: _, scope, set_user_root_attributes: sync, ...others } = found;
  const { client_id: id, client_secret: _secret, scope: scopes, set_user_root_attributes: whenToSync, ...exact } = wanted;
  if (client_id !== id) problems.push(`${title}'s client ID isn't ${key}`);
  if (scope !== undefined && scopesIn(scope) !== scopesIn(scopes)) problems.push(`${title} asks for other things than the basic profile and the email address`);
  // Auth0 may leave out one that is at its default.
  if (sync !== undefined && sync !== whenToSync) problems.push(`${title}'s option set_user_root_attributes isn't as the setup writes it`);
  for (const [name, value] of Object.entries(exact)) {
    if (JSON.stringify(others[name]) !== JSON.stringify(value)) problems.push(`${title}'s option ${name} isn't as the setup writes it`);
  }
  for (const [name, value] of Object.entries(others)) {
    if (!Object.hasOwn(exact, name) && !isEmpty(value)) problems.push(`${title} has the option ${name}, which the setup doesn't write`);
  }
  return problems;
}

/** The two ways whose options the setup writes, with a client of the owner's. */
export const WRITTEN_WAYS = {
  google: {
    title: 'Google sign-in', key: 'auth0.google-client-id', secret: 'GOOGLE_SIGN_IN_CLIENT_SECRET', options: googleOptions,
    clientId: (config: Config): string => config.auth0.googleClientId,
  },
  discord: {
    title: 'Discord sign-in', key: 'auth0.discord-client-id', secret: 'DISCORD_SIGN_IN_CLIENT_SECRET', options: discordOptions,
    clientId: (config: Config): string => config.auth0.discordClientId!,
  },
} as const;
export type WrittenWay = keyof typeof WRITTEN_WAYS;

export function wayOptionProblems(way: WrittenWay, options: Options | undefined, clientId: string): string[] {
  const { title, key, options: wanted } = WRITTEN_WAYS[way];
  return optionProblems(title, key, options, wanted(clientId, ''));
}

export interface OpenApp {
  readonly shown: string;
  /** Why Google sign-in mustn't be open to it. */
  readonly problem: string | undefined;
}

/** Each app Google sign-in is open to. An app needs the setup's mark, or the owner's word. */
export function appsOnGoogle(connection: OpenConnection, clients: readonly Auth0Client[], config: Config, service: string): OpenApp[] {
  return connection.clients.map((id) => {
    const client = clients.find((c) => c.client_id === id);
    const shown = `${shownReason(client?.name) || '(no name)'}, ${id}`;
    const madeFor = client?.client_metadata?.[SETUP_MARK];
    if (madeFor !== undefined) {
      return {
        shown: `${shown}, ${madeFor === service ? "this service's" : madeFor === FOR_ALL_SERVICES ? "every service's" : "not this service's"}, marked as made by the setup`,
        problem: client!.is_first_party === false ? `Google sign-in is open to the app ${shown}, which is marked as the setup's and isn't first-party. Close it for that app.` : undefined,
      };
    }
    if (config.auth0.otherGoogleApps.includes(id)) return { shown: `${shown}, not this service's, listed in the config`, problem: undefined };
    return {
      shown: `${shown}, not this service's`,
      problem: `Google sign-in is open to the app ${shown}, which no run of the setup made. Close it for that app, in Auth0 under Authentication, Social, Google, ` +
        "Applications, or list it in auth0.other-google-apps if you sign in through it. On a new tenant it can be Auth0's own Default App.",
    };
  });
}
