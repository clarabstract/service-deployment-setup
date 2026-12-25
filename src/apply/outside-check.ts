import { randomBytes } from 'node:crypto';
import type { Address } from '../address.ts';
import { SETUP_MARK, placeApps } from '../auth0/connections.ts';
import { decodeToken, membershipProblems, scopesOf } from '../auth0/token-claims.ts';
import type { Config } from '../config.ts';
import type { Fetch } from '../http.ts';
import type { Names } from '../names.ts';
import type { Report } from '../report.ts';
import type { Secrets } from '../secrets.ts';
import type { ServiceDescription } from '../service-code/describe.ts';
import type { ServiceTokenCheck } from '../service-code/token-check.ts';
import type { StateDir } from '../state-dir.ts';
import type { Auth0Management, Auth0SignIn, TokenAnswer } from '../vendors/auth0.ts';
import { scriptScopes } from './wanted.ts';

export interface ScriptCredential {
  readonly clientId: string;
  readonly clientSecret: string;
}

export interface OutsideCheckOptions {
  readonly config: Config;
  readonly address: Address;
  readonly names: Names;
  readonly scopes: ServiceDescription['scopes'];
  readonly script: ScriptCredential;
  readonly auth0: Auth0Management;
  readonly signIn: Auth0SignIn;
  readonly tokenCheck: ServiceTokenCheck;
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
  scriptToken: "the script's credential gets a token the service's own check accepts",
  otherApp: 'an app with no grant gets no token',
  otherApi: 'a token for another API is refused',
  registering: 'nobody can register an app',
  scriptCall: "a call with the script's token is let in",
} as const;
const MARK = 'service-deployment-setup-check';
const LARGEST_REFUSAL = 1024;
const ANSWER_WITHIN_MS = 120_000;

interface Answer {
  readonly status: number;
  readonly bytes: number;
}

/**
 * The check from outside: first what Auth0 alone can answer, then the
 * calls to the service. It asks Auth0 for three tokens at most.
 */
export class OutsideCheck {
  readonly #o: OutsideCheckOptions;
  #failed: string[] = [];
  #letIn = false;
  #scriptToken: string | undefined;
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
    await this.#checkScriptToken();
    await this.#checkUngrantedScope();
    await this.#checkStrangers();
    await this.#checkRegistration();
  }

  async #checkScriptToken(): Promise<void> {
    const name = CHECK.scriptToken;
    const { config, address, script, signIn, tokenCheck, sleep, scopes } = this.#o;
    let answer: TokenAnswer;
    for (let attempt = 1; ; attempt++) {
      answer = await signIn.clientCredentials(script.clientId, script.clientSecret, address.audience);
      // A new secret or grant can take a moment to count. No token is used up by a refusal.
      if (answer.accessToken !== undefined || attempt === 5) break;
      await sleep(3000);
    }
    const token = answer.accessToken;
    if (token === undefined) return this.#end(name, "couldn't run", `Auth0 gave no token: HTTP ${answer.status} ${answer.error}`.trim());
    const verdict = await tokenCheck.check(token);
    if (verdict.kind === 'could not run') return this.#end(name, "couldn't run", verdict.why);
    if (verdict.kind === 'refused') return this.#end(name, 'failed', `the token check gives ${verdict.outcome}`);
    const problems: string[] = [];
    if (verdict.userId !== config.script.userId) problems.push("the user isn't script.user-id");
    if (verdict.tenantId !== config.owner.householdId) problems.push("the tenant isn't owner.household-id");
    if (verdict.roles.join() !== 'SCRIPT') problems.push("the roles aren't SCRIPT alone");
    problems.push(...membershipProblems(token, address.namespace, { userId: config.script.userId, householdId: config.owner.householdId, role: 'SCRIPT' }));
    const granted = scriptScopes(config, scopes);
    const held = scopesOf(decodeToken(token));
    if (held.length !== granted.length || !granted.every((scope) => held.includes(scope))) problems.push("its scopes aren't the ones the app is granted");
    if (problems.length > 0) return this.#end(name, 'failed', problems.join('; '));
    this.#scriptToken = token;
    this.#end(name, 'passed');
  }

  async #checkUngrantedScope(): Promise<void> {
    const name = "the script's app gets no scope it wasn't granted";
    const { config, address, script, signIn, scopes } = this.#o;
    const granted = scriptScopes(config, scopes);
    const asked = config.script.access === 'read' ? scopes.write : `${scopes.read}-setup-check`;
    const answer = await signIn.clientCredentials(script.clientId, script.clientSecret, address.audience, `${scopes.read} ${asked}`);
    if (answer.accessToken === undefined) {
      const refused = answer.status >= 400 && answer.status < 500 && answer.status !== 401 && answer.status !== 429;
      return this.#end(name, refused ? 'passed' : "couldn't run", refused ? '' : `HTTP ${answer.status} ${answer.error}`.trim());
    }
    const payload = decodeToken(answer.accessToken);
    if (payload === undefined) return this.#end(name, 'failed', "the token isn't a signed JWT");
    const held = [...scopesOf(payload), ...(answer.scope ?? '').split(' ').filter((scope) => scope !== '')];
    if (held.some((scope) => !granted.includes(scope))) return this.#end(name, 'let in', 'Auth0 gave a scope beyond the grant');
    this.#end(name, 'passed');
  }

  /** An app with no grant on the service's API, which also gets a token for another API. */
  async #checkStrangers(): Promise<void> {
    const name = CHECK.otherApp;
    const other = CHECK.otherApi;
    const { address, names, auth0, signIn, secrets, sleep } = this.#o;
    let client: { id: string; secret: string };
    let api: string;
    try {
      await this.#deleteLeftovers();
      const made = await auth0.createClient({
        name: names.check.name, app_type: 'non_interactive', grant_types: ['client_credentials'],
        token_endpoint_auth_method: 'client_secret_post', client_metadata: { [MARK]: names.service, [SETUP_MARK]: names.service },
      });
      this.#clients.push(made.client_id);
      await placeApps(auth0, [], [made.client_id]);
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
      const why = error instanceof Error ? error.message : 'unknown error';
      this.#end(name, "couldn't run", why);
      this.#end(other, "couldn't run", why);
      return;
    }
    // The token for the other API comes first: it shows that Auth0 knows the new app, so that a refusal means something.
    let answer: TokenAnswer;
    for (let attempt = 1; ; attempt++) {
      answer = await signIn.clientCredentials(client.id, client.secret, api);
      if (answer.accessToken !== undefined || attempt === 5) break;
      await sleep(3000);
    }
    this.#otherToken = answer.accessToken;
    if (answer.accessToken === undefined) {
      this.#end(other, "couldn't run", `Auth0 gave no token for the temporary API: HTTP ${answer.status} ${answer.error}`.trim());
      return this.#end(name, "couldn't run", "Auth0 doesn't know the temporary app");
    }
    const refused = await signIn.clientCredentials(client.id, client.secret, address.audience);
    if (refused.accessToken !== undefined) return this.#end(name, 'let in');
    const plain = refused.status >= 400 && refused.status < 500 && refused.status !== 429;
    this.#end(name, plain ? 'passed' : "couldn't run", plain ? '' : `HTTP ${refused.status} ${refused.error}`.trim());
  }

  async #checkRegistration(): Promise<void> {
    const name = CHECK.registering;
    const answer = await this.#o.signIn.register(this.#o.names.check.name);
    if (answer.clientId !== undefined) this.#clients.push(answer.clientId);
    if (answer.clientId !== undefined || (answer.status >= 200 && answer.status < 300)) return this.#end(name, 'let in');
    const refused = answer.status >= 400 && answer.status < 500 && answer.status !== 429;
    this.#end(name, refused ? 'passed' : "couldn't run", refused ? '' : `HTTP ${answer.status}`);
  }

  /** `GET /`, which runs nothing: 401 is refused, and 404 with no body is let in. */
  async #call(origin: string, token?: string): Promise<Answer> {
    try {
      const response = await this.#o.fetch(`${origin}/`, {
        headers: token === undefined ? {} : { authorization: `Bearer ${token}` }, redirect: 'manual', signal: AbortSignal.timeout(65_000),
      });
      return { status: response.status, bytes: (await response.arrayBuffer()).byteLength };
    } catch {
      return { status: 0, bytes: 0 };
    }
  }

  /** Whether the service, and not Google or the domain's old host, answers there. */
  async answersAt(origin: string): Promise<boolean> {
    return (await this.#call(origin)).status === 401;
  }

  /** The checks that call the service, at one address. */
  async checkCalls(origin: string): Promise<void> {
    const { report, sleep, now } = this.#o;
    report.line(`The checks from outside call ${origin}.`);
    const decided = (answer: Answer): boolean => answer.status === 401 || (answer.status === 404 && answer.bytes === 0);
    const until = now() + ANSWER_WITHIN_MS;
    const call = async (token?: string): Promise<Answer> => {
      for (;;) {
        const answer = await this.#call(origin, token);
        if (decided(answer) || now() >= until) return answer;
        await sleep(3000);
      }
    };
    const shown = (answer: Answer): string =>
      answer.status === 0 ? 'it did not answer' : `HTTP ${answer.status}, with ${answer.bytes === 0 ? 'no body' : `a body of ${answer.bytes} bytes`}`;
    const refusal = (name: string, answer: Answer): boolean => {
      if (answer.status === 401) return true;
      if (answer.status === 404 && answer.bytes === 0) this.#end(name, 'let in');
      else if (answer.status === 0 || answer.status === 404 || answer.status === 429 || answer.status >= 500) this.#end(name, "couldn't run", shown(answer));
      else this.#end(name, 'failed', shown(answer));
      return false;
    };

    const bare = 'a call with no token is refused';
    const first = await call();
    const bareRefused = refusal(bare, first);
    if (bareRefused && first.bytes > LARGEST_REFUSAL) this.#end(bare, 'failed', `its body has ${first.bytes} bytes, over ${LARGEST_REFUSAL}`);
    else if (bareRefused) this.#end(bare, 'passed');

    const other = CHECK.otherApi;
    // Without the token, that check has already ended as one that couldn't run.
    if (this.#otherToken !== undefined && refusal(other, await call(this.#otherToken))) this.#end(other, 'passed');

    const script = CHECK.scriptCall;
    if (this.#scriptToken === undefined) return this.#end(script, "couldn't run", 'there is no token');
    let answer = await call(this.#scriptToken);
    // The service may have to fetch the tenant's keys first.
    for (let i = 0; i < 3 && answer.status === 401; i++) {
      await sleep(3000);
      answer = await call(this.#scriptToken);
    }
    if (answer.status !== 404 || answer.bytes !== 0) return this.#end(script, answer.status === 0 ? "couldn't run" : 'failed', shown(answer));
    if (!bareRefused) return this.#end(script, 'failed', "it proves nothing while the call with no token isn't refused");
    this.#end(script, 'passed');
  }

  /**
   * The end of the check: what each caller got who might try to get in, and
   * how that is known. `isProven` is whether confirm-sign-in has passed for
   * the settings of this run.
   */
  tellCallers(state: StateDir, isProven: boolean): void {
    const { report } = this.#o;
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
    const byNumber = "The membership stub knows the owner by the number of their Google account alone, so the token holds no membership and the service refuses it.";
    const callers: [string, string][] = [
      ['the owner', signedIn('let in, with the role CHAT alone.')],
      ['the script', tried([CHECK.scriptToken, CHECK.scriptCall], 'let in, with the role SCRIPT alone.')],
      ['a stranger who signs up', follows(`refused. ${byNumber}`)],
      ['one who uses a social account', follows(`refused. The service's apps offer no social sign-in but Google. ${byNumber}`)],
      ["one whose account gives the owner's email address", follows(`refused. No email address counts. ${byNumber}`)],
      ['one who registers a client', tried([CHECK.registering], 'refused. Auth0 registers nothing for them.')],
      [
        "one whose client shows a description the owner didn't name",
        'refused. Auth0 knows only the clients an administrator registered. Not tried, on purpose: Auth0 also refuses an address it can\'t read, so a refusal would prove nothing. ' +
          'It follows from the settings read back from Auth0.',
      ],
      ['another app in the Auth0 tenant', tried([CHECK.otherApp, CHECK.otherApi], 'refused. Without a grant it gets no token for the service, and one for another API is refused.')],
      ['another Google account', signedIn('refused. Its token holds no membership.')],
      ["a password account made with the owner's email address", follows(`refused. The service's apps offer no sign-in with a password. ${byNumber}`)],
    ];
    report.line(`Who can call the service:${callers.map(([who, what]) => `\n- ${who}: ${what}`).join('')}`);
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
