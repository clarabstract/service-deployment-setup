import { generateKeyPairSync, randomBytes, sign, type KeyObject } from 'node:crypto';
import type { Address } from '../address.ts';
import { SETUP_MARK, takeOffConnections } from '../auth0/connections.ts';
import type { SignInWay } from '../config.ts';
import type { Fetch } from '../http.ts';
import type { Names } from '../names.ts';
import type { Report } from '../report.ts';
import type { Secrets } from '../secrets.ts';
import type { StateDir } from '../state-dir.ts';
import type { Auth0Management, Auth0SignIn, TokenAnswer } from '../vendors/auth0.ts';

export interface OutsideCheckOptions {
  readonly address: Address;
  readonly names: Names;
  readonly isMembershipService: boolean;
  readonly waysToSignIn: readonly SignInWay[];
  readonly auth0: Auth0Management;
  readonly signIn: Auth0SignIn;
  /** The setup's own app, which got its Management API token in this run and has no grant on any service's API. */
  readonly managementApp: { readonly clientId: string; readonly clientSecret: string };
  /** The issuer each key the service takes goes by, with what to call it. */
  readonly keys: readonly { readonly issuer: string; readonly who: string }[];
  /** Whether a token for another API is tried in this run, or else when it was last refused. */
  readonly otherApi: 'try' | { readonly lastPassed: string };
  /** Told when that token was refused. */
  readonly onOtherApiRefused: () => void;
  readonly fetch: Fetch;
  readonly sleep: (ms: number) => Promise<void>;
  readonly now: () => number;
  readonly secrets: Secrets;
  readonly report: Report;
}

/** How a check ended. `let in` means a stranger could get in the same way, which closes the service. */
type Outcome = 'passed' | 'failed' | "couldn't run" | 'let in';

/** The checks that the list of callers speaks of. */
const CHECK = {
  noGrant: 'an app with no grant gets no token',
  otherApi: 'a token for another API is refused',
  registering: 'nobody can register an app',
} as const;
const forgedCheck = (who: string): string => `a token in the name of ${who}, signed with another key, is refused`;
const MARK = 'service-deployment-setup-check';
const LARGEST_REFUSAL = 1024;
/** How long a service that was just started or opened may take to answer. */
const ANSWER_WITHIN_MS = 120_000;
/** As long as script-key-tokens makes one last. */
const TOKEN_SECONDS = 60;

interface Answer {
  readonly status: number;
  readonly bytes: number;
}

/** A token as script-key-tokens signs one, which counts only if `key` is the right one. */
export function forgeToken(key: KeyObject, issuer: string, audience: string, now: number): string {
  const part = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url');
  const iat = Math.floor(now / 1000);
  const text = `${part({ alg: 'ES256', typ: 'JWT' })}.${part({ iss: issuer, aud: audience, iat, exp: iat + TOKEN_SECONDS })}`;
  return `${text}.${sign('sha256', Buffer.from(text), { key, dsaEncoding: 'ieee-p1363' }).toString('base64url')}`;
}

/** `GET /`, which runs nothing: 401 is refused, and 404 with no body is let in. */
async function callOnce(fetch: Fetch, origin: string, token?: string): Promise<Answer> {
  try {
    const response = await fetch(`${origin}/`, {
      headers: token === undefined ? {} : { authorization: `Bearer ${token}` }, redirect: 'manual', signal: AbortSignal.timeout(65_000),
    });
    return { status: response.status, bytes: (await response.arrayBuffer()).byteLength };
  } catch {
    return { status: 0, bytes: 0 };
  }
}
const isLetIn = ({ status, bytes }: Answer): boolean => status === 404 && bytes === 0;

/** Calls until the service, and not Google in front of it, has answered, or for as long as a service that just started may take. */
export async function callService(
  { fetch, now, sleep }: Pick<OutsideCheckOptions, 'fetch' | 'now' | 'sleep'>, origin: string, token?: () => string,
): Promise<Answer & { readonly isLetIn: boolean }> {
  const until = now() + ANSWER_WITHIN_MS;
  for (;;) {
    const answer = await callOnce(fetch, origin, token?.());
    if (answer.status === 401 || isLetIn(answer) || now() >= until) return { ...answer, isLetIn: isLetIn(answer) };
    await sleep(3000);
  }
}
export const shownAnswer = ({ status, bytes }: Answer): string =>
  status === 0 ? 'it did not answer' : `HTTP ${status}, with ${bytes === 0 ? 'no body' : `a body of ${bytes} bytes`}`;

/**
 * Tries the service as strangers would. `apply` holds nothing that the
 * service should let in, so this only ever shows who is refused.
 *
 * @spec(framework-runtime:requirements.deploy.only-intended-callers)
 */
export class OutsideCheck {
  readonly #o: OutsideCheckOptions;
  #failed: string[] = [];
  #letIn = false;
  #otherToken: string | undefined;
  /** How each check ended last, by its name. */
  readonly #ended = new Map<string, string>();
  readonly #clients: string[] = [];
  readonly #apis: string[] = [];

  constructor(options: OutsideCheckOptions) {
    this.#o = options;
  }

  /** What failed or couldn't run, so far. */
  get failures(): readonly string[] {
    return this.#failed;
  }
  /** Whether a check found a way in for a stranger. */
  get strangerGotIn(): boolean {
    return this.#letIn;
  }

  #end(name: string, outcome: Outcome, detail = ''): void {
    const text = `${name}: ${outcome === 'let in' ? 'FAILED, a stranger gets in' : outcome}${detail === '' ? '' : ` (${detail})`}`;
    this.#o.report.line(`Check: ${text}`);
    this.#ended.set(name, text.slice(name.length + 2));
    if (outcome === 'passed') return;
    this.#failed.push(text);
    if (outcome === 'let in') this.#letIn = true;
  }

  /** The checks that call only Auth0. */
  async checkTokens(): Promise<void> {
    const { otherApi, report } = this.#o;
    await this.#checkNoGrant();
    await this.#checkRegistration();
    if (otherApi === 'try') await this.#getOtherToken();
    else {
      await this.#deleteLeftovers();
      report.line(`Check: ${CHECK.otherApi}: not tried in this run. It last passed on ${otherApi.lastPassed}, and nothing it depends on has changed. --check-other-api tries it again.`);
    }
  }

  async #checkNoGrant(): Promise<void> {
    const { address, signIn, managementApp } = this.#o;
    const answer = await signIn.clientCredentials(managementApp.clientId, managementApp.clientSecret, address.audience);
    // The token goes nowhere: that Auth0 gave it is enough.
    if (answer.accessToken !== undefined) return this.#end(CHECK.noGrant, 'let in');
    // Its credential worked a moment ago, so a 401 isn't about the grant.
    const refused = answer.status >= 400 && answer.status < 500 && answer.status !== 401 && answer.status !== 429;
    this.#end(CHECK.noGrant, refused ? 'passed' : "couldn't run", refused ? '' : `HTTP ${answer.status} ${answer.error}`.trim());
  }

  /** Makes an app and an API for a moment, and gets the app a token for that API. */
  async #getOtherToken(): Promise<void> {
    const { names, auth0, signIn, secrets, sleep } = this.#o;
    let client: { id: string; secret: string };
    let api: string;
    try {
      await this.#deleteLeftovers();
      const made = await auth0.createClient({
        name: names.check.name, app_type: 'non_interactive', grant_types: ['client_credentials'],
        token_endpoint_auth_method: 'client_secret_post', client_metadata: { [MARK]: names.service, [SETUP_MARK]: names.service },
      });
      this.#clients.push(made.client_id);
      await takeOffConnections(auth0, [made.client_id]);
      if (typeof made.client_secret !== 'string') throw new Error('Auth0 gave the temporary app no secret');
      client = { id: made.client_id, secret: secrets.add(made.client_secret) };
      api = `${names.check.apiPrefix}${randomBytes(8).toString('hex')}`;
      const created = await auth0.createApi({
        name: names.check.name, identifier: api, signing_alg: 'RS256', token_dialect: 'rfc9068_profile', token_lifetime: 3600, token_lifetime_for_web: 3600,
        subject_type_authorization: { user: { policy: 'deny_all' }, client: { policy: 'require_client_grant' } },
      });
      this.#apis.push(created.id);
      await auth0.createGrant({ client_id: client.id, audience: api, subject_type: 'client', scope: [] });
    } catch (error) {
      return this.#end(CHECK.otherApi, "couldn't run", error instanceof Error ? error.message : 'unknown error');
    }
    let answer: TokenAnswer;
    for (let attempt = 1; ; attempt++) {
      // A new app can take a moment to count. No token is used up by a refusal.
      answer = await signIn.clientCredentials(client.id, client.secret, api);
      if (answer.accessToken !== undefined || attempt === 5) break;
      await sleep(3000);
    }
    this.#otherToken = answer.accessToken;
    if (answer.accessToken === undefined) this.#end(CHECK.otherApi, "couldn't run", `Auth0 gave no token for the temporary API: HTTP ${answer.status} ${answer.error}`.trim());
  }

  async #checkRegistration(): Promise<void> {
    const name = CHECK.registering;
    const answer = await this.#o.signIn.register(this.#o.names.check.name);
    if (answer.clientId !== undefined) this.#clients.push(answer.clientId);
    if (answer.clientId !== undefined || (answer.status >= 200 && answer.status < 300)) return this.#end(name, 'let in');
    const refused = answer.status >= 400 && answer.status < 500 && answer.status !== 429;
    this.#end(name, refused ? 'passed' : "couldn't run", refused ? '' : `HTTP ${answer.status}`);
  }

  /** Whether the service, and not Google or the domain's old host, answers there. */
  async answersAt(origin: string): Promise<boolean> {
    return (await callOnce(this.#o.fetch, origin)).status === 401;
  }

  /** The checks that call the service, at one address. */
  async checkCalls(origin: string): Promise<void> {
    const { report, now, secrets, address, keys, onOtherApiRefused } = this.#o;
    report.line(`The checks from outside call ${origin}.`);
    const call = (token?: () => string) => callService(this.#o, origin, token);
    const refusal = (name: string, answer: Answer & { readonly isLetIn: boolean }): boolean => {
      if (answer.status === 401) return true;
      if (answer.isLetIn) this.#end(name, 'let in');
      else if (answer.status === 0 || answer.status === 404 || answer.status === 429 || answer.status >= 500) this.#end(name, "couldn't run", shownAnswer(answer));
      else this.#end(name, 'failed', shownAnswer(answer));
      return false;
    };

    const bare = 'a call with no token is refused';
    const first = await call();
    if (refusal(bare, first)) {
      if (first.bytes > LARGEST_REFUSAL) this.#end(bare, 'failed', `its body has ${first.bytes} bytes, over ${LARGEST_REFUSAL}`);
      else this.#end(bare, 'passed');
    }

    const otherToken = this.#otherToken;
    // Without the token, that check has already ended as one that couldn't run, or isn't made in this run.
    if (otherToken !== undefined && refusal(CHECK.otherApi, await call(() => otherToken))) {
      this.#end(CHECK.otherApi, 'passed');
      onOtherApiRefused();
    }

    for (const { issuer, who } of keys) {
      const { privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
      const name = forgedCheck(who);
      if (refusal(name, await call(() => secrets.add(forgeToken(privateKey, issuer, address.audience, now()))))) this.#end(name, 'passed');
    }
  }

  /**
   * The end of the check: what each caller got who might try to get in, and
   * how that is known. `isProven` is whether confirm-sign-in has passed for
   * the settings of this run.
   */
  tellCallers(state: StateDir, isProven: boolean): void {
    const { report, keys, otherApi, isMembershipService, waysToSignIn } = this.#o;
    const ended = (name: string): string => this.#ended.get(name) ?? 'not reached';
    const passed = (name: string): boolean => this.#ended.get(name) === 'passed';
    const tried = (names: readonly string[], good: string): string =>
      names.every(passed) ? `${good} Tried in this run.` : `NOT SHOWN. Tried in this run: ${names.map((name) => `${name}: ${ended(name)}`).join('; ')}.`;
    const failure = state.standingFailure();
    const record = state.signIn();
    const signedIn = (good: string): string => {
      if (failure !== undefined) return `NOT SHOWN. confirm-sign-in has to pass again, because of ${failure.date}: ${failure.found}.`;
      if (record === undefined) return 'not tried yet. confirm-sign-in tries it.';
      return isProven ? `${good} As confirm-sign-in last found, on ${record.date}.` : `${good} As confirm-sign-in last found, on ${record.date}, for other settings than now. Run it again.`;
    };
    const follows = (text: string): string => `${text} Not tried: it follows from the settings read back from Auth0.`;
    const letIn = isMembershipService
      ? 'The membership Action lets only the Google account in owner.google-account-id into the membership service.'
      : 'The membership Action asks the membership service about every sign-in, and gives no token to one that nobody has let in.';
    const offers = waysToSignIn.length === 0 ? 'Google alone' : ['Google', ...waysToSignIn.filter((way) => way !== 'google')].join(', ');
    const noGrant = tried([CHECK.noGrant], 'refused. Without a grant it gets no token for the service.');
    const other = otherApi === 'try' ? tried([CHECK.otherApi], 'A token for another API is refused.')
      : `A token for another API wasn't tried in this run. It was last refused on ${otherApi.lastPassed}; --check-other-api tries it again.`;
    const callers: [string, string][] = [
      ['the owner', signedIn(isMembershipService ? 'let in on the admin page.' : 'let in, with every role.')],
      [
        'a token in the name of a script key that another key signed',
        keys.length === 0 ? 'refused. The service takes no script key.' : tried(keys.map(({ who }) => forgedCheck(who)), `refused, for ${keys.map(({ who }) => who).join(', ')}.`),
      ],
      ['a stranger who signs up', follows(`refused. ${letIn}`)],
      ['one who uses a social account', follows(`refused. This service offers ${offers}. ${letIn}`)],
      ["one whose account gives the owner's email address", follows(`refused. An email address alone lets nobody in. ${letIn}`)],
      ['one who registers a client', tried([CHECK.registering], 'refused. Auth0 registers nothing for them.')],
      [
        "one whose client shows a description the owner didn't name",
        'refused. Auth0 knows only the clients an administrator registered. Not tried, on purpose: Auth0 also refuses an address it can\'t read, so a refusal would prove nothing. ' +
          'It follows from the settings read back from Auth0.',
      ],
      ['another app in the Auth0 tenant', `${noGrant} ${other}`],
      ['another Google account', signedIn('refused. Auth0 gives it no token the service takes.')],
      ["a password account made with the owner's email address", follows(`refused. An email address alone lets nobody in. ${letIn}`)],
    ];
    report.line(`Who can call the service:${callers.map(([who, what]) => `\n- ${who}: ${what}`).join('')}`);
    report.line("This check can't show that anybody is let in, since apply holds no token of a person or a script. confirm-sign-in shows it for you, and a script's own first call for its key.");
  }

  async #deleteLeftovers(): Promise<void> {
    const { auth0, names } = this.#o;
    for (const client of await auth0.clients()) {
      if (client.name === names.check.name && client.client_metadata?.[MARK] === names.service) await auth0.deleteClient(client.client_id);
    }
    for (const api of await auth0.apis()) if (api.identifier.startsWith(names.check.apiPrefix)) await auth0.deleteApi(api.id);
  }

  /** Deletes everything the check made. Gives what it couldn't delete. */
  async cleanUp(): Promise<string[]> {
    const left: string[] = [];
    for (const [ids, kind, remove] of [
      [this.#clients, 'app', (id: string) => this.#o.auth0.deleteClient(id)],
      [this.#apis, 'API', (id: string) => this.#o.auth0.deleteApi(id)],
    ] as const) {
      for (const id of ids.splice(0)) {
        try {
          await remove(id);
        } catch {
          left.push(`the temporary ${kind} ${id}`);
        }
      }
    }
    return left;
  }
}
