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

/** `confirm-sign-in` listens here, so it can't be an address of the owner's app for good. */
export const SIGN_IN_PORT = 8976;
export const SIGN_IN_CALLBACK = `http://127.0.0.1:${SIGN_IN_PORT}/callback`;

export interface Config {
  readonly service: {
    /** Absolute. */
    readonly folder: string;
    /** Left out, the name in the service's description. */
    readonly name?: string;
    readonly customDomain?: string;
    /** The full address of each MCP client the owner trusts to connect given only the service's address. */
    readonly namedClients: readonly string[];
    readonly isMembershipService: boolean;
  };
  /** Absolute. */
  readonly stateDir: string;
  readonly google: { readonly project: string; readonly region: Region; readonly spendCap: number };
  readonly neon: { readonly organization: string };
  readonly auth0: {
    readonly domain: string;
    readonly allFirstPartyAppsAreMine: boolean;
    readonly knownItems: readonly string[];
    readonly googleClientId: string;
    readonly otherGoogleApps: readonly string[];
  };
  readonly owner: {
    /** The number Google gives the account. */
    readonly googleAccountId: string;
    readonly userId: string;
    readonly householdId: string;
    readonly redirectUrls: readonly string[];
  };
  readonly script: { readonly userId: string; readonly access: 'read' | 'read-and-write' };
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

/** Why an address can't be one the owner's app may return to, or undefined when it can. */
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
    return `can't be ${SIGN_IN_CALLBACK}, by that or the name localhost, which only confirm-sign-in uses`;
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
  'service.is-membership-service': { check: (v) => (typeof v === 'boolean' ? undefined : 'must be true or false'), optional: true },
  'state-dir': { check: text },
  'google.project': { check: matching(/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/, "must be a Google Cloud project's ID, not its number") },
  'google.region': { check: oneOf(...REGIONS), fallback: 'us-west1' },
  'google.spend-cap': {
    check: (v) => {
      if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) return 'must be a number above 0';
      // Google holds an amount as whole units and billionths.
      return v >= 1e-9 && v <= 1e12 ? undefined : 'must be an amount of money';
    },
    fallback: 1,
  },
  'neon.organization': { check: matching(/^[A-Za-z0-9-]+$/, "must be the Neon organisation's ID") },
  'auth0.domain': {
    check: (v) => (typeof v === 'string' && isHostName(v) ? undefined : "must be the tenant's domain in lower case, with no scheme"),
  },
  'auth0.all-first-party-apps-are-mine': {
    check: (v) => (typeof v === 'boolean' ? undefined : 'must be true or false'),
    fallback: false,
  },
  'auth0.known-items': { check: list(text, 0), fallback: [] },
  'auth0.google-client-id': {
    check: matching(/^[A-Za-z0-9_-]+\.apps\.googleusercontent\.com$/, 'must be the client ID of your Google client, which ends in .apps.googleusercontent.com'),
  },
  'auth0.other-google-apps': { check: list(text, 0), fallback: [] },
  'owner.google-account-id': {
    check: matching(/^\d{1,255}$/, "must be the Google account's number, digits only and in quotes, and not an email address"),
  },
  'owner.user-id': { check: wireId },
  'owner.household-id': { check: wireId },
  'owner.redirect-urls': { check: list(redirectUrlProblem, 1) },
  'script.user-id': { check: wireId },
  'script.access': { check: oneOf('read', 'read-and-write'), fallback: 'read' },
};

const SECTIONS = new Set(Object.keys(KEYS).flatMap((key) => (key.includes('.') ? [key.slice(0, key.indexOf('.'))] : [])));

const isMap = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function flatten(root: Record<string, unknown>, problems: string[]): Map<string, unknown> {
  const found = new Map<string, unknown>();
  for (const [name, value] of Object.entries(root)) {
    if (SECTIONS.has(name)) {
      if (value === null) continue;
      if (!isMap(value)) {
        problems.push(`${name}: must be a group of keys`);
        continue;
      }
      for (const [inner, entry] of Object.entries(value)) found.set(`${name}.${inner}`, entry);
    } else {
      found.set(name, value);
    }
  }
  return found;
}

/** Reads the config's text. `base` is the folder its relative paths start from. */
export function parseConfig(source: string, base: string): Config {
  const document = parseDocument(source, { uniqueKeys: true });
  if (document.errors.length > 0) throw badInput(`The config isn't valid YAML: ${document.errors[0]!.message}`);
  const root: unknown = document.toJS();
  if (!isMap(root)) throw badInput('The config has to be a YAML file of keys.');

  const problems: string[] = [];
  const found = flatten(root, problems);
  const values: Record<string, unknown> = Object.create(null);
  for (const name of found.keys()) {
    if (!Object.hasOwn(KEYS, name)) problems.push(`${name}: isn't a key of the config`);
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
  if (isWireId(values['script.user-id']) && values['script.user-id'] === values['owner.user-id']) {
    problems.push('script.user-id: must differ from owner.user-id');
  }
  const namedClients = (values['service.named-clients'] ?? []) as string[];
  if (namedClients.length > 0 && values['service.is-membership-service'] === true) {
    problems.push("service.named-clients: must be empty for the membership service, which decides who gets into the others");
  } else if (namedClients.length > 0 && (found.get('service.is-membership-service') ?? undefined) === undefined) {
    problems.push("service.is-membership-service: is required while service.named-clients names a client. It is true only for the service that decides who gets into your other services");
  }
  if (problems.length > 0) throw badInput(`The config can't be used:\n${problems.map((p) => `- ${p}`).join('\n')}`);

  return {
    service: {
      folder: path.resolve(base, values['service.folder'] as string),
      name: values['service.name'] as string | undefined,
      customDomain: values['service.custom-domain'] as string | undefined,
      namedClients,
      isMembershipService: values['service.is-membership-service'] === true,
    },
    stateDir: path.resolve(base, values['state-dir'] as string),
    google: {
      project: values['google.project'] as string,
      region: values['google.region'] as Region,
      spendCap: values['google.spend-cap'] as number,
    },
    neon: { organization: values['neon.organization'] as string },
    auth0: {
      domain: values['auth0.domain'] as string,
      allFirstPartyAppsAreMine: values['auth0.all-first-party-apps-are-mine'] as boolean,
      knownItems: values['auth0.known-items'] as string[],
      googleClientId: values['auth0.google-client-id'] as string,
      otherGoogleApps: values['auth0.other-google-apps'] as string[],
    },
    owner: {
      googleAccountId: values['owner.google-account-id'] as string,
      userId: values['owner.user-id'] as string,
      householdId: values['owner.household-id'] as string,
      redirectUrls: values['owner.redirect-urls'] as string[],
    },
    script: { userId: values['script.user-id'] as string, access: values['script.access'] as 'read' | 'read-and-write' },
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

/** Auth0's own `user_id` of the owner's login. */
export const ownerAuth0UserId = (config: Config): string => `google-oauth2|${config.owner.googleAccountId}`;

/** The http addresses the owner chose to list, each of which `apply` warns about. */
export const httpRedirectUrls = (config: Config): string[] =>
  config.owner.redirectUrls.filter((url) => new URL(url).protocol === 'http:');
