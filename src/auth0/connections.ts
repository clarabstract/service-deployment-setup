import type { Config } from '../config.ts';
import type { Auth0Client, Auth0Connection, Auth0Management } from '../vendors/auth0.ts';

/** Both the name and the strategy of the one connection people sign in through. */
export const GOOGLE_SIGN_IN = 'google-oauth2';
/** In the metadata of each app the setup makes, with its service's name, so that another service's run knows it. */
export const SETUP_MARK = 'service-deployment-setup';

/** A connection, and the apps it is enabled for. */
export interface OpenConnection extends Auth0Connection {
  readonly clients: readonly string[];
}

export const isGoogleSignIn = (connection: Auth0Connection): boolean => connection.name === GOOGLE_SIGN_IN && connection.strategy === GOOGLE_SIGN_IN;

export async function readConnections(auth0: Auth0Management): Promise<OpenConnection[]> {
  const found: OpenConnection[] = [];
  for (const connection of await auth0.connections()) found.push({ ...connection, clients: await auth0.connectionClients(connection.id) });
  return found;
}

/** Puts apps on Google sign-in and on nothing else, or on no connection at all. Changes nothing for any other app. */
export async function placeApps(auth0: Auth0Management, onGoogle: readonly string[], onNothing: readonly string[]): Promise<string[]> {
  const changed: string[] = [];
  for (const connection of await readConnections(auth0)) {
    const wanted = isGoogleSignIn(connection) ? onGoogle : [];
    const changes = [...onGoogle, ...onNothing]
      .filter((id) => connection.clients.includes(id) !== wanted.includes(id))
      .map((id) => ({ client_id: id, status: wanted.includes(id) }));
    if (changes.length === 0) continue;
    await auth0.setConnectionClients(connection.id, changes);
    for (const { client_id, status } of changes) changed.push(`${status ? 'Opened' : 'Closed'} the Auth0 connection ${connection.name} ${status ? 'to' : 'for'} the app ${client_id}.`);
  }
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

const isEmpty = (value: unknown): boolean =>
  value === undefined || value === null || value === false || value === '' || (typeof value === 'object' && Object.keys(value as object).length === 0);

/** How the options found differ from the setup's, by name. No value of an option the setup doesn't write is shown. */
export function googleOptionProblems(options: Readonly<Record<string, unknown>> | undefined, clientId: string): string[] {
  if (options === undefined) return ["Auth0 doesn't show the options of Google sign-in"];
  const problems: string[] = [];
  const { client_id, client_secret: _, scope, ...others } = options;
  if (client_id !== clientId) problems.push("Google sign-in's client ID isn't auth0.google-client-id");
  if (scope !== undefined && (!Array.isArray(scope) || [...scope].sort().join() !== 'email,profile')) {
    problems.push('Google sign-in asks Google for other things than the basic profile and the email address');
  }
  const { client_id: _id, client_secret: _secret, scope: _scope, set_user_root_attributes: whenToSync, ...exact } = googleOptions('', '');
  for (const [name, value] of Object.entries(exact)) {
    if (JSON.stringify(others[name]) !== JSON.stringify(value)) problems.push(`Google sign-in's option ${name} isn't as the setup writes it`);
  }
  // Auth0 may leave out one that is at its default.
  const sync = others['set_user_root_attributes'];
  if (sync !== undefined && sync !== whenToSync) problems.push("Google sign-in's option set_user_root_attributes isn't as the setup writes it");
  for (const [name, value] of Object.entries(others)) {
    if (!Object.hasOwn(exact, name) && name !== 'set_user_root_attributes' && !isEmpty(value)) problems.push(`Google sign-in has the option ${name}, which the setup doesn't write`);
  }
  return problems;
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
    const shown = `${client?.name ?? '(no name)'}, ${id}`;
    const madeFor = client?.client_metadata?.[SETUP_MARK];
    if (madeFor !== undefined) {
      return {
        shown: `${shown}, ${madeFor === service ? "this service's" : "not this service's"}, marked as made by the setup`,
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

export const openToThirdParties = 'Google sign-in is open to third-party apps (is_domain_connection). Turn that off in Auth0.';
