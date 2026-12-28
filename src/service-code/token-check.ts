import type { Address } from '../address.ts';
import type { ScriptKey, ScriptPublicKey } from '../config.ts';
import { badInput } from '../setup-error.ts';
import { runChild } from './child.ts';

/** What the setup, and never the description, tells the service's token check. */
export interface TokenCheckValues {
  readonly audience: string;
  readonly trustedIssuers: readonly {
    readonly issuer: string;
    readonly keysUrl: string;
    readonly claims: { readonly provider: 'auth0'; readonly namespace: string };
  }[];
  readonly fixedCallerIssuers?: readonly FixedCaller[];
}

/** An issuer whose tokens all count as one caller, checked against one key. As `fixedCallerIssuers` takes it. */
export interface FixedCaller {
  readonly issuer: string;
  readonly publicKey: ScriptPublicKey;
  readonly caller: { readonly userId: string; readonly tenantId: string; readonly roles: readonly string[]; readonly scopes: readonly string[] };
  readonly lastDay?: string;
}

/** What each script key counts as. Without the admin scope only the roles marked for chat would count. */
export const scriptKeyCallers = (keys: readonly ScriptKey[], scopes: { readonly read: string; readonly write: string; readonly admin: string }): FixedCaller[] =>
  keys.map(({ name, publicKey, userId, tenantId, roles, access, lastDay }) => ({
    issuer: `https://script-keys.invalid/${name}`, publicKey,
    caller: { userId, tenantId, roles, scopes: [scopes.read, ...(access === 'read-and-write' ? [scopes.write] : []), scopes.admin] },
    ...(lastDay === undefined ? {} : { lastDay }),
  }));

export const tokenCheckValues = (address: Address, fixedCallers: readonly FixedCaller[] = []): TokenCheckValues => ({
  audience: address.audience,
  ...(fixedCallers.length === 0 ? {} : { fixedCallerIssuers: fixedCallers }),
  trustedIssuers: [
    { issuer: address.issuer, keysUrl: address.keysUrl, claims: { provider: 'auth0', namespace: address.namespace } },
  ],
});

export type TokenVerdict =
  | { readonly kind: 'caller'; readonly userId: string; readonly tenantId: string; readonly roles: readonly string[]; readonly scopes: readonly string[] }
  | { readonly kind: 'refused'; readonly outcome: string }
  /** The issuer's keys couldn't be had, or the check itself failed: it proves nothing. */
  | { readonly kind: 'could not run'; readonly why: string };

// Resolved in two steps, each from where the package that asks sits, so that it is the very copy the host loads.
const WHERE_IS_THE_HOST = `process.send({ url: import.meta.resolve('service-surfaces-host') });`;

const script = (values: TokenCheckValues): string => `
const send = (message) => new Promise((resolve) => process.send(message, resolve));
let check;
try {
  const { createTokenCheck } = await import('jwt-tenant-auth');
  if (typeof createTokenCheck !== 'function') throw new Error('it has no createTokenCheck');
  check = createTokenCheck(${JSON.stringify(values)});
} catch (error) {
  await send({ unusable: String(error?.message ?? error).slice(0, 1000) });
  process.exit(0);
}
let token = '';
process.stdin.setEncoding('utf8');
for await (const chunk of process.stdin) token += chunk;
if (token === '') { await send({ ready: true }); process.exit(0); }
const headers = new Headers({ authorization: 'Bearer ' + token });
for (let attempt = 1; ; attempt++) {
  try {
    const result = await check.authenticate(headers);
    await send(result.ok === true ? { caller: result.caller } : { outcome: String(result.outcome) });
    break;
  } catch (error) {
    // Keys are fetched at most once in 30 seconds, so a second try has to wait that long.
    if (error?.name === 'IssuerKeysUnavailableError' && attempt < 3) await new Promise((resolve) => setTimeout(resolve, 31000));
    else { await send({ threw: String(error?.name) }); break; }
  }
}
`;

/** The service's own token check: jwt-tenant-auth as the service's runtime resolves it, in production mode. */
export class ServiceTokenCheck {
  readonly #folder: string;
  readonly #environment: NodeJS.ProcessEnv;
  readonly #values: TokenCheckValues;
  #hostFolder: string | undefined;

  constructor(serviceFolder: string, values: TokenCheckValues, environment: NodeJS.ProcessEnv) {
    this.#folder = serviceFolder;
    this.#values = values;
    this.#environment = environment;
  }

  async #run(token: string): Promise<Record<string, unknown>> {
    if (this.#hostFolder === undefined) {
      const { url } = (await runChild({ script: WHERE_IS_THE_HOST, folder: this.#folder, environment: this.#environment })) as { url: string };
      this.#hostFolder = await folderOf(url);
    }
    return (await runChild({
      script: script(this.#values), folder: this.#hostFolder, environment: this.#environment, input: token, timeoutMs: 120_000,
    })) as Record<string, unknown>;
  }

  /** Sets the check up on the setup's values and no token. Ends the run with code 2 when it can't be. */
  async prepare(): Promise<void> {
    let answer: Record<string, unknown>;
    try {
      answer = await this.#run('');
    } catch (error) {
      throw badInput(`The service's own jwt-tenant-auth can't be found or loaded: ${(error as Error).message}.`);
    }
    if (answer['ready'] !== true) throw badInput(`The service's own token check can't be set up: ${String(answer['unusable'])}`);
  }

  /** What the check makes of one access token, sent with no `Tenant-Id`. */
  async check(token: string): Promise<TokenVerdict> {
    let answer: Record<string, unknown>;
    try {
      answer = await this.#run(token);
    } catch (error) {
      return { kind: 'could not run', why: (error as Error).message };
    }
    const caller = answer['caller'] as { userId: string; tenantId: string; roles: string[]; scopes: string[] } | undefined;
    if (caller !== undefined) return { kind: 'caller', userId: caller.userId, tenantId: caller.tenantId, roles: caller.roles, scopes: caller.scopes };
    if (typeof answer['outcome'] === 'string') return { kind: 'refused', outcome: answer['outcome'] };
    return {
      kind: 'could not run',
      why: answer['threw'] === 'IssuerKeysUnavailableError' ? "the tenant's signing keys couldn't be fetched" : 'the token check failed',
    };
  }
}

async function folderOf(url: string): Promise<string> {
  const [{ fileURLToPath }, { realpath }, path] = await Promise.all([
    import('node:url'), import('node:fs/promises'), import('node:path'),
  ]);
  return path.dirname(await realpath(fileURLToPath(url)));
}
