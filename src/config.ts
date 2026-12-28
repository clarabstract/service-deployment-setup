import { createPublicKey } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { parseDocument } from 'yaml';
import { badInput } from './setup-error.ts';
import { isWireId } from './wire-id.ts';

export const REGIONS = ['us-west1', 'us-central1', 'us-east1'] as const;
export type Region = (typeof REGIONS)[number];

/** Where a new Neon project goes, by the Cloud Run region it is nearest to. */
export const NEON_REGION: Readonly<Record<Region, string>> = {
  'us-west1': 'aws-us-west-2',
  'us-central1': 'aws-us-east-2',
  'us-east1': 'aws-us-east-1',
};

/** Scripts, and `confirm-sign-in`, receive their sign-in here through the chat and script app. */
export const SIGN_IN_PORT = 8976;
export const SIGN_IN_CALLBACK = `http://127.0.0.1:${SIGN_IN_PORT}/callback`;

export const SIGN_IN_WAYS = ['google', 'discord', 'password'] as const;
export type SignInWay = (typeof SIGN_IN_WAYS)[number];

export interface ScriptPublicKey {
  readonly kty: 'EC';
  readonly crv: 'P-256';
  readonly x: string;
  readonly y: string;
}

/** The key of a script that runs with nobody present. */
export interface ScriptKey {
  readonly name: string;
  readonly publicKey: ScriptPublicKey;
  readonly userId: string;
  readonly tenantId: string;
  /** Whether the tenant was made for the script, and isn't somebody else's. */
  readonly hasOwnTenant: boolean;
  readonly roles: readonly string[];
  readonly access: 'read' | 'read-and-write';
  /** `YYYY-MM-DD`. */
  readonly lastDay?: string;
}

export interface SignInPage {
  readonly name?: string;
  readonly logoAddress?: string;
  readonly mainColour?: string;
  readonly backgroundColour?: string;
}

export interface MailAccount {
  readonly host: string;
  readonly fromAddress: string;
  readonly realMessageArrived: boolean;
}

export interface Config {
  readonly service: {
    /** Absolute. */
    readonly folder: string;
    /** Left out, the name in the service's description. */
    readonly name?: string;
    readonly customDomain?: string;
    /** What people call it. Left out, the name in the service's description. */
    readonly shownName?: string;
    /** The full address of each MCP client the owner trusts to connect given only the service's address. */
    readonly namedClients: readonly string[];
    readonly isMembershipService: boolean;
    readonly signInWays: readonly SignInWay[];
    readonly scriptKeys: readonly ScriptKey[];
  };
  /** Absolute. */
  readonly stateDir: string;
  readonly google: { readonly project: string; readonly region: Region };
  readonly neon: { readonly organization: string };
  readonly auth0: {
    readonly domain: string;
    readonly allFirstPartyAppsAreMine: boolean;
    readonly knownItems: readonly string[];
    readonly googleClientId: string;
    readonly otherGoogleApps: readonly string[];
    readonly discordClientId?: string;
    readonly chatReturnAddresses: readonly string[];
    readonly mail?: MailAccount;
    readonly signInPage: SignInPage;
  };
  readonly owner: {
    /** The number Google gives the account. The membership service's config alone has it. */
    readonly googleAccountId?: string;
    readonly userId?: string;
    readonly householdId?: string;
  };
  readonly membershipAction: { readonly userId?: string };
}

const HOST_LABEL = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
const HOST_NAME = new RegExp(`^(?=.{1,253}$)${HOST_LABEL}(?:\\.${HOST_LABEL})+$`);
const LAST_LABEL_NOT_A_NUMBER = /\.[a-z0-9-]*[a-z][a-z0-9-]*$/;

const isHostName = (value: string): boolean => HOST_NAME.test(value) && LAST_LABEL_NOT_A_NUMBER.test(value);

/** Why `name` can't be the Cloud Run service's name, or undefined when it can. */
export function serviceNameProblem(name: string): string | undefined {
  if (!/^[a-z](?:[a-z0-9-]*[a-z0-9])?$/.test(name)) {
    return 'must be lower case letters, digits and hyphens, starting with a letter and not ending in a hyphen';
  }
  if (name.length > 49) return 'must be 49 characters at most';
  return undefined;
}

type Check = (value: unknown) => string | undefined;

const isMap = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const text: Check = (v) => (typeof v === 'string' && v.trim() !== '' && v === v.trim() ? undefined : 'must be text');
const wireId: Check = (v) =>
  isWireId(v) ? undefined : 'must be an ID in wire form: 26 characters from 0-9 and a-z without i, l, o and u, the first 0 to 7';
const matching =
  (pattern: RegExp, message: string): Check =>
  (v) =>
    typeof v === 'string' && pattern.test(v) ? undefined : message;
const oneOf =
  (...values: readonly string[]): Check =>
  (v) =>
    typeof v === 'string' && values.includes(v) ? undefined : `must be one of ${values.join(', ')}`;

/** Whether `host`, as the URL class gives it, is the person's own computer. */
export const isLoopbackHost = (host: string): boolean => /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host) || host === '[::1]' || host === 'localhost';

/** Why an address can't be one the chat and script app may return to, or undefined when it can. */
export function redirectUrlProblem(value: unknown): string | undefined {
  if (typeof value !== 'string' || value === '') return 'must be text';
  if (/[*\s\\]/.test(value) || /[{}]/.test(value)) return 'must be an exact address, with no wildcard or white space';
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return 'must be an absolute address';
  }
  if (url.username !== '' || url.password !== '') return 'must hold no user name or password';
  if (value.includes('#')) return 'must have no fragment';
  if (url.protocol === 'https:') return undefined;
  if (url.protocol !== 'http:') return 'must be https, or http on a loopback address';
  if (!isLoopbackHost(url.hostname)) return 'may be http only on localhost or a loopback IP address, such as 127.0.0.1';
  // The URL class drops :80 and puts a name in lower case, so both are read from the text.
  if (!/^http:\/\/(?:localhost|[0-9.]+|\[[0-9a-f:]+\]):[1-9]\d{0,4}(?:[/?]|$)/i.test(value)) return 'must give its exact port';
  if (url.hostname === 'localhost' && !value.startsWith('http://localhost:')) return 'must have http://localhost in lower case';
  if (Number(url.port || 80) === SIGN_IN_PORT && ['127.0.0.1', 'localhost'].includes(url.hostname) && url.pathname === '/callback') {
    return `can't be ${SIGN_IN_CALLBACK}, by that or the name localhost, which is the scripts' own`;
  }
  return undefined;
}

const LARGEST_CLIENT_ADDRESS = 120;

/** Why an address can't be the one a client publishes its description at, or undefined when it can. */
export function clientAddressProblem(value: unknown): string | undefined {
  if (typeof value !== 'string' || value === '') return 'must be text';
  if (/[*\s\\{}\p{Cc}]/u.test(value)) return 'must be an exact address, with no wildcard or white space';
  if (!value.startsWith('https://')) return "must be the full https address of the client's own description";
  if (/[?#]/.test(value)) return 'must have no query or fragment';
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return 'must be an absolute address';
  }
  // From the text, since the URL class drops an empty user name.
  if (value.slice('https://'.length).split('/')[0]!.includes('@')) return 'must hold no user name or password';
  if (url.port === '0') return "can't have the port 0";
  if (url.pathname === '/') return "must have a path: a bare host isn't the address of a description";
  if (Buffer.byteLength(value) > LARGEST_CLIENT_ADDRESS) return `must be ${LARGEST_CLIENT_ADDRESS} bytes at most`;
  return undefined;
}

const trueOrFalse: Check = (v) => (typeof v === 'boolean' ? undefined : 'must be true or false');
const colour = matching(/^#[0-9A-Fa-f]{6}$/, 'must be a # and six hex digits, in quotes');

function logoAddressProblem(value: unknown): string | undefined {
  const problem = 'must be the full https address of a picture';
  if (typeof value !== 'string' || /[\s\p{Cc}]/u.test(value) || !value.startsWith('https://')) return problem;
  try {
    const url = new URL(value);
    return url.username === '' && url.password === '' ? undefined : problem;
  } catch {
    return problem;
  }
}

const list =
  (each: Check, least: number): Check =>
  (v) => {
    if (!Array.isArray(v)) return 'must be a list';
    if (v.length < least) return `must have at least ${least} entry`;
    for (const [i, entry] of v.entries()) {
      const problem = each(entry);
      if (problem !== undefined) return `entry ${i + 1} ${problem}`;
    }
    return new Set(v).size === v.length ? undefined : 'lists an entry twice';
  };

const POINT = /^[A-Za-z0-9_-]{43}$/;

/** Why a value can't be the public half of a script's key, or undefined when it can. Repeats none of it. */
export function publicKeyProblem(value: unknown): string | undefined {
  if (!isMap(value)) return 'must be the public half as make-script-key prints it: kty, crv, x and y';
  if (Object.hasOwn(value, 'd')) {
    return 'holds a private key. Throw this key away and make a new one with make-script-key: it has been in a file where it mustn\'t be';
  }
  const { kty, crv, x, y } = value;
  if (Object.keys(value).sort().join() !== 'crv,kty,x,y') return 'must have kty, crv, x and y, and nothing else';
  if (kty !== 'EC' || crv !== 'P-256') return 'must have the kty EC and the crv P-256';
  if (typeof x !== 'string' || typeof y !== 'string' || !POINT.test(x) || !POINT.test(y)) return 'must have an x and a y as make-script-key prints them';
  try {
    createPublicKey({ key: { kty, crv, x, y }, format: 'jwk' });
  } catch {
    return "isn't a point on the curve";
  }
  return undefined;
}

/** The same for one point, however its last characters are written. */
export const pointOf = ({ x, y }: Pick<ScriptPublicKey, 'x' | 'y'>): string =>
  [x, y].map((part) => Buffer.from(part, 'base64url').toString('base64url')).join('.');

export const LARGEST_SCRIPT_KEYS = 8;

export function lastDayProblem(value: unknown): string | undefined {
  const day = typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) ? new Date(`${value}T00:00:00Z`) : undefined;
  return day !== undefined && !Number.isNaN(day.getTime()) && day.toISOString().startsWith(value as string) ? undefined : 'must be a day, as YYYY-MM-DD';
}

const SCRIPT_KEY_PARTS: Readonly<Record<string, { readonly check: Check; readonly optional?: true }>> = {
  name: { check: matching(/^[a-z][a-z0-9-]{0,63}$/, 'must be 1 to 64 lower case letters, digits and hyphens, the first a letter') },
  'public-key': { check: publicKeyProblem },
  'user-id': { check: wireId },
  'own-tenant-id': { check: wireId, optional: true },
  'person-tenant-id': { check: wireId, optional: true },
  roles: { check: list(text, 1) },
  access: { check: oneOf('read', 'read-and-write'), optional: true },
  'last-day': { check: lastDayProblem, optional: true },
};

/** Reads `service.script-keys`, and gives what is wrong with it by itself. */
function readScriptKeys(value: unknown, owner: { userId: unknown; householdId: unknown }, problems: string[]): ScriptKey[] {
  const key = 'service.script-keys';
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) {
    problems.push(`${key}: must be a list`);
    return [];
  }
  if (value.length > LARGEST_SCRIPT_KEYS) problems.push(`${key}: has ${value.length} entries, and ${LARGEST_SCRIPT_KEYS} are the most a service takes`);
  const keys: ScriptKey[] = [];
  for (const [i, entry] of value.entries()) {
    const isNamed = isMap(entry) && SCRIPT_KEY_PARTS['name']!.check(entry['name']) === undefined;
    const who = isNamed ? `${key}: ${String((entry as Record<string, unknown>)['name'])}` : `${key}: entry ${i + 1}`;
    if (!isMap(entry)) {
      problems.push(`${who} must be a group of keys`);
      continue;
    }
    const before = problems.length;
    for (const part of Object.keys(entry)) {
      // A private half that was written beside the public one, and not in it.
      if (part === 'd' || part === 'private-key') problems.push(`${who} ${publicKeyProblem({ d: '' })}`);
      else if (!Object.hasOwn(SCRIPT_KEY_PARTS, part)) problems.push(`${who}: ${/^[a-z-]{1,40}$/.test(part) ? part : 'something in it'} isn't a key of an entry`);
    }
    for (const [part, { check, optional }] of Object.entries(SCRIPT_KEY_PARTS)) {
      const found = entry[part] ?? undefined;
      if (found === undefined) {
        if (optional !== true) problems.push(`${who}: ${part} is required`);
        continue;
      }
      const problem = check(found);
      if (problem !== undefined) problems.push(`${who}: ${part} ${problem}`);
    }
    const own = entry['own-tenant-id'] ?? undefined;
    const person = entry['person-tenant-id'] ?? undefined;
    if ((own === undefined) === (person === undefined)) problems.push(`${who}: needs exactly one of own-tenant-id and person-tenant-id`);
    if (problems.length > before) continue;
    const { kty, crv, x, y } = entry['public-key'] as ScriptPublicKey;
    keys.push({
      name: entry['name'] as string,
      publicKey: { kty, crv, x, y },
      userId: entry['user-id'] as string,
      tenantId: (own ?? person) as string,
      hasOwnTenant: own !== undefined,
      roles: entry['roles'] as string[],
      access: (entry['access'] ?? 'read') as ScriptKey['access'],
      ...(entry['last-day'] == null ? {} : { lastDay: entry['last-day'] as string }),
    });
  }
  const twice = (what: string, of: (one: ScriptKey) => string | undefined): void => {
    const seen = new Map<string, string>();
    for (const one of keys) {
      const mark = of(one);
      if (mark === undefined) continue;
      const other = seen.get(mark);
      if (other !== undefined) problems.push(`${key}: ${other} and ${one.name} have the same ${what}`);
      seen.set(mark, one.name);
    }
  };
  twice('name', (one) => one.name);
  twice('user-id', (one) => one.userId);
  twice('key', (one) => pointOf(one.publicKey));
  twice('own-tenant-id', (one) => (one.hasOwnTenant ? one.tenantId : undefined));
  for (const one of keys) {
    if (one.userId === owner.userId) problems.push(`${key}: ${one.name}: user-id must differ from owner.user-id`);
    if (one.hasOwnTenant && one.tenantId === owner.householdId) problems.push(`${key}: ${one.name}: own-tenant-id is owner.household-id. Give that as person-tenant-id if the script is to work there`);
  }
  return keys;
}

/** What only the service's description and today's date can show to be wrong with the script keys. */
export function scriptKeyProblems(keys: readonly ScriptKey[], roles: readonly string[], now: number): string[] {
  const today = new Date(now).toISOString().slice(0, 10);
  return keys.flatMap((key) => [
    ...key.roles.filter((role) => !roles.includes(role)).map((role) => `service.script-keys: ${key.name}: the service declares no role ${role}`),
    ...(key.lastDay !== undefined && key.lastDay < today ? [`service.script-keys: ${key.name}: its last-day, ${key.lastDay}, has passed. Take the entry out, or give a later day`] : []),
  ]);
}

/** What the membership Action takes for a picture's address in the messages it sends. */
const LOGO_IN_A_MESSAGE = /^https:\/\/[!#-&(-;=?-[\]^_a-z|~]{1,492}$/;

interface Key {
  readonly check: Check;
  readonly fallback?: unknown;
  readonly optional?: true;
}

const KEYS: Readonly<Record<string, Key>> = {
  'service.folder': { check: text },
  'service.name': {
    check: (v) => (typeof v === 'string' ? serviceNameProblem(v) : 'must be text'),
    optional: true,
  },
  'service.custom-domain': {
    check: (v) =>
      typeof v === 'string' && isHostName(v)
        ? undefined
        : 'must be a host name in lower case, with no scheme, port or path and no dot at the end',
    optional: true,
  },
  'service.named-clients': { check: list(clientAddressProblem, 0), fallback: [] },
  'service.is-membership-service': { check: trueOrFalse },
  'service.shown-name': {
    check: (v) =>
      typeof v === 'string' && [...v].length >= 1 && [...v].length <= 64 && v === v.trim() && !/[\p{Cc}\u2028\u2029]/u.test(v)
        ? undefined
        : 'must be 1 to 64 characters, with no control character or line break and no white space at either end',
    optional: true,
  },
  'service.sign-in-ways': { check: list(oneOf(...SIGN_IN_WAYS), 1), optional: true },
  // Read by itself, below.
  'service.script-keys': { check: () => undefined, optional: true },
  'state-dir': { check: text },
  'google.project': { check: matching(/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/, "must be a Google Cloud project's ID, not its number") },
  'google.region': { check: oneOf(...REGIONS), fallback: 'us-west1' },
  'neon.organization': { check: matching(/^[A-Za-z0-9-]+$/, "must be the Neon organisation's ID") },
  'auth0.domain': {
    check: (v) => (typeof v === 'string' && isHostName(v) ? undefined : "must be the tenant's domain in lower case, with no scheme"),
  },
  'auth0.all-first-party-apps-are-mine': {
    check: trueOrFalse,
    fallback: false,
  },
  'auth0.known-items': { check: list(text, 0), fallback: [] },
  'auth0.google-client-id': {
    check: matching(/^[A-Za-z0-9_-]+\.apps\.googleusercontent\.com$/, 'must be the client ID of your Google client, which ends in .apps.googleusercontent.com'),
  },
  'auth0.other-google-apps': { check: list(text, 0), fallback: [] },
  'auth0.discord-client-id': { check: matching(/^\d{1,32}$/, 'must be the client ID of your Discord application, digits only and in quotes'), optional: true },
  'auth0.chat-return-addresses': { check: list(redirectUrlProblem, 0), fallback: [] },
  'auth0.mail.host': { check: (v) => (typeof v === 'string' && isHostName(v) ? undefined : "must be the mail server's host name in lower case"), optional: true },
  'auth0.mail.from-address': { check: matching(/^[^\s@<>"]+@[^\s@<>"]+$/, 'must be the bare address that Auth0 sends as'), optional: true },
  'auth0.mail.real-message-arrived': { check: trueOrFalse, optional: true },
  'auth0.sign-in-page.name': { check: text, optional: true },
  'auth0.sign-in-page.logo-address': { check: logoAddressProblem, optional: true },
  'auth0.sign-in-page.main-colour': { check: colour, optional: true },
  'auth0.sign-in-page.background-colour': { check: colour, optional: true },
  'owner.google-account-id': {
    check: matching(/^\d{1,255}$/, "must be the Google account's number, digits only and in quotes, and not an email address"),
    optional: true,
  },
  'owner.user-id': { check: wireId, optional: true },
  'owner.household-id': { check: wireId, optional: true },
  'membership-action.user-id': { check: wireId, optional: true },
};

/** Keys that only earlier versions had, with what stderr says of each. */
const OLD_KEYS: Readonly<Record<string, string>> = {
  'google.spend-cap': 'The spend cap is fixed at 5 now, so this line can go',
  'owner.redirect-urls': 'auth0.chat-return-addresses took its place',
  'script.user-id': "service.script-keys took its place: make the script a key with make-script-key and add it with add-script-key. The rest of script can go",
  'script.access': "Each entry of service.script-keys has its own access, so this line can go",
};

/** Every group of keys, such as `auth0` and `auth0.mail`. */
const SECTIONS = new Set(
  [...Object.keys(KEYS), ...Object.keys(OLD_KEYS)].flatMap((key) => key.split('.').slice(0, -1).map((_, i, parts) => parts.slice(0, i + 1).join('.'))),
);

function flatten(root: Record<string, unknown>, problems: string[]): Map<string, unknown> {
  const found = new Map<string, unknown>();
  const read = (group: Record<string, unknown>, prefix: string): void => {
    for (const [name, value] of Object.entries(group)) {
      const key = `${prefix}${name}`;
      if (!SECTIONS.has(key)) found.set(key, value);
      else if (isMap(value)) read(value, `${key}.`);
      else if (value !== null) problems.push(`${key}: must be a group of keys`);
    }
  };
  read(root, '');
  return found;
}

/** Reads the config's text. `base` is the folder its relative paths start from. */
export function parseConfig(source: string, base: string): Config {
  const document = parseDocument(source, { uniqueKeys: true, prettyErrors: false });
  const [error] = document.errors;
  // By its line alone: the parser's own message can show what is written there.
  if (error !== undefined) throw badInput(`The config isn't valid YAML: line ${source.slice(0, error.pos[0]).split('\n').length} (${error.code}).`);
  const root: unknown = document.toJS();
  if (!isMap(root)) throw badInput('The config has to be a YAML file of keys.');

  const problems: string[] = [];
  const found = flatten(root, problems);
  const values: Record<string, unknown> = Object.create(null);
  for (const name of found.keys()) {
    if (Object.hasOwn(OLD_KEYS, name)) problems.push(`${name}: only earlier versions had it. ${OLD_KEYS[name]}.`);
    else if (!Object.hasOwn(KEYS, name)) problems.push(`${name}: isn't a key of the config`);
  }
  for (const [name, key] of Object.entries(KEYS)) {
    const value = found.get(name);
    if (value === undefined || value === null) {
      if (key.fallback !== undefined) values[name] = key.fallback;
      else if (key.optional !== true) problems.push(`${name}: is required`);
      continue;
    }
    const problem = key.check(value);
    if (problem === undefined) values[name] = value;
    else problems.push(`${name}: ${problem}`);
  }
  const has = (name: string): boolean => (found.get(name) ?? undefined) !== undefined;
  const scriptKeys = readScriptKeys(found.get('service.script-keys'), { userId: values['owner.user-id'], householdId: values['owner.household-id'] }, problems);
  const signInWays = (values['service.sign-in-ways'] ?? ['google']) as SignInWay[];
  const mailKeys = ['auth0.mail.host', 'auth0.mail.from-address', 'auth0.mail.real-message-arrived'].filter(has);
  const isMembershipService = values['service.is-membership-service'] === true;
  if (isMembershipService) {
    const needed = ['owner.google-account-id', 'owner.user-id', 'owner.household-id', 'membership-action.user-id'];
    for (const name of needed) if (!has(name)) problems.push(`${name}: is required for the membership service`);
    const why: Readonly<Record<string, string>> = {
      'service.named-clients': 'must be empty for the membership service, which decides who gets into the others',
      'service.script-keys': 'must be empty for the membership service, which takes no script',
      'auth0.chat-return-addresses': 'must be empty for the membership service, which takes no sign-in through the chat and script app',
    };
    for (const [name, text] of Object.entries(why)) if (Array.isArray(found.get(name)) && (found.get(name) as unknown[]).length > 0) problems.push(`${name}: ${text}`);
    if (has('service.sign-in-ways')) problems.push("service.sign-in-ways: can't be given for the membership service, which takes Google alone");
    if (isWireId(values['membership-action.user-id']) && values['membership-action.user-id'] === values['owner.user-id']) {
      problems.push('membership-action.user-id: must differ from owner.user-id');
    }
    if (typeof values['auth0.sign-in-page.logo-address'] === 'string' && !LOGO_IN_A_MESSAGE.test(values['auth0.sign-in-page.logo-address'])) {
      problems.push("auth0.sign-in-page.logo-address: can't go in the sign-in form's message. It must be 500 characters at most, in plain ASCII, with no quote, backquote, backslash, or any of < > { }");
    }
  } else if (values['service.is-membership-service'] === false) {
    if (has('membership-action.user-id')) problems.push('membership-action.user-id: is for the membership service alone');
    if (has('owner.google-account-id')) problems.push("owner.google-account-id: is for the membership service alone. Every other service's run reads it from the membership Action");
  }
  if (mailKeys.length > 0 && mailKeys.length < 3) problems.push('auth0.mail: needs host, from-address and real-message-arrived, or none of them');
  if (signInWays.includes('password')) {
    if (mailKeys.length === 0) problems.push('auth0.mail: is required while the service offers password');
    else if (values['auth0.mail.real-message-arrived'] === false) {
      problems.push("auth0.mail.real-message-arrived: must be true before the service offers password. Send a test message from Auth0's dashboard, and set it once the message has arrived");
    }
  }
  if (signInWays.includes('discord') && !has('auth0.discord-client-id')) problems.push('auth0.discord-client-id: is required while the service offers discord');
  if (problems.length > 0) throw badInput(`The config can't be used:\n${problems.map((p) => `- ${p}`).join('\n')}`);

  const page = (name: string): string | undefined => values[`auth0.sign-in-page.${name}`] as string | undefined;
  return {
    service: {
      folder: path.resolve(base, values['service.folder'] as string),
      name: values['service.name'] as string | undefined,
      customDomain: values['service.custom-domain'] as string | undefined,
      shownName: values['service.shown-name'] as string | undefined,
      namedClients: values['service.named-clients'] as string[],
      isMembershipService,
      signInWays: SIGN_IN_WAYS.filter((way) => signInWays.includes(way)),
      scriptKeys,
    },
    stateDir: path.resolve(base, values['state-dir'] as string),
    google: { project: values['google.project'] as string, region: values['google.region'] as Region },
    neon: { organization: values['neon.organization'] as string },
    auth0: {
      domain: values['auth0.domain'] as string,
      allFirstPartyAppsAreMine: values['auth0.all-first-party-apps-are-mine'] as boolean,
      knownItems: values['auth0.known-items'] as string[],
      googleClientId: values['auth0.google-client-id'] as string,
      otherGoogleApps: values['auth0.other-google-apps'] as string[],
      discordClientId: values['auth0.discord-client-id'] as string | undefined,
      chatReturnAddresses: values['auth0.chat-return-addresses'] as string[],
      ...(mailKeys.length === 0 ? {} : {
        mail: {
          host: values['auth0.mail.host'] as string,
          fromAddress: values['auth0.mail.from-address'] as string,
          realMessageArrived: values['auth0.mail.real-message-arrived'] as boolean,
        },
      }),
      signInPage: { name: page('name'), logoAddress: page('logo-address'), mainColour: page('main-colour'), backgroundColour: page('background-colour') },
    },
    owner: {
      googleAccountId: values['owner.google-account-id'] as string | undefined,
      userId: values['owner.user-id'] as string | undefined,
      householdId: values['owner.household-id'] as string | undefined,
    },
    membershipAction: { userId: values['membership-action.user-id'] as string | undefined },
  };
}

export function readConfig(file: string): Config {
  let source: string;
  try {
    source = readFileSync(file, 'utf8');
  } catch (error) {
    throw badInput(`The config ${file} can't be read (${(error as NodeJS.ErrnoException).code ?? 'unknown error'}).`);
  }
  return parseConfig(source, path.dirname(path.resolve(file)));
}

/** Auth0's own `user_id` of a Google login. */
export const googleUserId = (accountId: string): string => `google-oauth2|${accountId}`;
