import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import type { SignInWay } from '../config.ts';
import type { Auth0Action, Auth0Document } from '../vendors/auth0.ts';

/** The one Action all services share, and how its contract says to install it. */
export const ACTION_NAME = 'membership-action';
export const ACTION_RUNTIME = 'node22';
export const ACTION_TRIGGER = { id: 'post-login', version: 'v3' } as const;
export const KEY_SECRET = 'MEMBERSHIP_SIGNING_KEY';
/** The issuer that the Action's own calls name. */
export const ACTION_ISSUER = 'https://auth0-membership-action.invalid/';
/** What an app is told of a sign-in that couldn't be judged. */
export const TRY_AGAIN = "Signing in isn't working right now. Try again in a few minutes.";

/** The most that the claims may take together, by jwt-tenant-auth's contract. */
export const LARGEST_CLAIMS = 4096;

/** One service's own part of the Action's settings. */
export interface ServiceEntry {
  readonly name: string;
  readonly audience: string;
  readonly claimNamespace: string;
  readonly roles: readonly string[];
  readonly adminScope: string;
  readonly adminPagesClientId: string;
  readonly adminPageAddress?: string;
  readonly scriptsAddress: string;
  /** The Action ignores it. Any run reads here what the other services offer. */
  readonly waysToSignIn: readonly SignInWay[];
}

export interface MembershipPart {
  readonly claimNamespace: string;
  readonly roles: readonly string[];
  readonly adminPagesClientId: string;
  readonly adminPageAddress: string;
  readonly owner: { readonly auth0UserId: string; readonly userId: string; readonly tenantId: string };
  readonly tokenIssuer: string;
  readonly address: string;
  readonly signInFormId: string;
  readonly sendsMessages: boolean;
  readonly logoAddress?: string;
}

export interface ActionSettings {
  readonly membershipAudience: string;
  readonly membershipService: MembershipPart | undefined;
  readonly services: readonly ServiceEntry[];
}

export interface ActionPackage {
  /** The file as the package has it, with an empty settings block. */
  readonly code: string;
  /** SHA-256 of it: the Action's code outside its settings. */
  readonly hash: string;
  readonly form: Readonly<Record<string, unknown>>;
  /** Each flow, by the text that stands for its ID in the form. */
  readonly flows: Readonly<Record<string, Readonly<Record<string, unknown>> & { readonly name: string }>>;
}

const BLOCK = /(\/\/ settings: start\r?\nconst MEMBERSHIP_AUDIENCE = )("[^\r\n]*")(;\r?\nconst SETTINGS = )("[^\r\n]*")(;\r?\n\/\/ settings: end)/g;
const EMPTY = '""';

export function readActionPackage(): ActionPackage {
  const file = (name: string): string => readFileSync(createRequire(import.meta.url).resolve(`auth0-membership-action/${name}`), 'utf8');
  const code = file('membership-action.cjs');
  const { form, flows } = JSON.parse(file('sign-in-form.json')) as Pick<ActionPackage, 'form' | 'flows'>;
  if (withoutSettings(code) !== code) throw new Error("The membership Action's file has no empty settings block.");
  return { code, hash: createHash('sha256').update(code).digest('hex'), form, flows };
}

/** The code with an empty settings block, or undefined when it hasn't exactly one block. */
export function withoutSettings(code: string): string | undefined {
  if ([...code.matchAll(BLOCK)].length !== 1) return undefined;
  return code.replace(BLOCK, (_, a: string, _audience, b: string, _settings, c: string) => a + EMPTY + b + EMPTY + c);
}

export function withSettings(code: string, { membershipAudience, membershipService, services }: ActionSettings): string {
  const settings = JSON.stringify({ ...(membershipService === undefined ? {} : { membershipService }), services });
  return code.replace(BLOCK, (_, a: string, _audience, b: string, _settings, c: string) => a + JSON.stringify(membershipAudience) + b + JSON.stringify(settings) + c);
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === 'object' && value !== null && !Array.isArray(value);

/** The settings in an installed Action's code, or undefined when they can't be read. */
export function readSettings(code: string | undefined): ActionSettings | undefined {
  const [found, ...others] = [...(code ?? '').matchAll(BLOCK)];
  if (found === undefined || others.length > 0) return undefined;
  try {
    const membershipAudience: unknown = JSON.parse(found[2]!);
    const settings: unknown = JSON.parse(JSON.parse(found[4]!) as string);
    if (typeof membershipAudience !== 'string' || !isObject(settings) || !Array.isArray(settings['services'])) return undefined;
    if (!settings['services'].every((entry) => isObject(entry) && typeof entry['audience'] === 'string')) return undefined;
    const own = settings['membershipService'];
    if (own !== undefined && !isObject(own)) return undefined;
    return { membershipAudience, membershipService: own as unknown as MembershipPart | undefined, services: settings['services'] as ServiceEntry[] };
  } catch {
    return undefined;
  }
}

/** The ways an entry offers. Google always counts, since every service takes it. */
export const waysOf = (entry: ServiceEntry): readonly string[] => ['google', ...(Array.isArray(entry.waysToSignIn) ? entry.waysToSignIn : [])];

export const entryFor = (settings: ActionSettings | undefined, audience: string): ServiceEntry | undefined =>
  settings?.services.find((entry) => entry.audience === audience);

/** Names the parts that differ between two states of the settings and that this run has no say in. */
export function foreignChanges(before: ActionSettings, after: ActionSettings, own: readonly string[], ownsMembershipPart: boolean): string[] {
  const changed: string[] = [];
  const others = (settings: ActionSettings): ServiceEntry[] => settings.services.filter(({ audience }) => !own.includes(audience));
  const text = (value: unknown): string => JSON.stringify(value) ?? '';
  for (const audience of new Set([...others(before), ...others(after)].map((entry) => entry.audience))) {
    const its = (settings: ActionSettings): ServiceEntry[] => others(settings).filter((entry) => entry.audience === audience);
    if (text(its(before)) !== text(its(after))) changed.push(`the membership Action's entry for ${audience}`);
  }
  if (!ownsMembershipPart) {
    if (before.membershipAudience !== after.membershipAudience) changed.push("the membership Action's MEMBERSHIP_AUDIENCE");
    if (text(before.membershipService) !== text(after.membershipService)) changed.push("the membership Action's part for the membership service");
  }
  return changed;
}

/** The size of the owner's claims with these roles, counted as the Action does. */
export const ownerClaimsSize = (namespace: string, tenantId: string, userId: string, roles: readonly string[]): number =>
  Buffer.byteLength(JSON.stringify({
    [`${namespace}user_id`]: userId, [`${namespace}tenants`]: { [tenantId]: roles }, [`${namespace}default_tenant`]: tenantId,
  }), 'utf8');

/** What is wrong with the installed Action, its settings aside. */
export function actionProblems(action: Auth0Action, wanted: ActionPackage, mayLackTheKey: boolean): string[] {
  const problems: string[] = [];
  if (withoutSettings(action.code ?? '') !== wanted.code) problems.push("its code isn't the package's file");
  if (action.deployed_version?.code !== action.code) problems.push("the code that runs isn't its code");
  if (action.runtime !== ACTION_RUNTIME || action.deployed_version?.runtime !== ACTION_RUNTIME) problems.push(`its runtime isn't ${ACTION_RUNTIME}`);
  const triggers = action.supported_triggers ?? [];
  if (triggers.length !== 1 || triggers[0]!.id !== ACTION_TRIGGER.id || triggers[0]!.version !== ACTION_TRIGGER.version) {
    problems.push(`its trigger isn't ${ACTION_TRIGGER.id} ${ACTION_TRIGGER.version}`);
  }
  if (action.all_changes_deployed !== true) problems.push('it has changes that are not deployed');
  if ((action.dependencies ?? []).length > 0) problems.push('it has dependencies');
  const secrets = (action.secrets ?? []).map(({ name }) => name);
  if (secrets.some((name) => name !== KEY_SECRET) || secrets.length > 1) problems.push(`it has other secrets than ${KEY_SECRET}`);
  if (secrets.length === 0 && !mayLackTheKey) problems.push(`it has no secret ${KEY_SECRET}`);
  return problems;
}

/** The form's body with the flows' own IDs in it. */
export function formWith(form: ActionPackage['form'], flowIds: Readonly<Record<string, string>>): Record<string, unknown> {
  const put = (value: unknown): unknown => {
    if (typeof value === 'string') return flowIds[value] ?? value;
    if (Array.isArray(value)) return value.map(put);
    return isObject(value) ? Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, put(inner)])) : value;
  };
  return put(form) as Record<string, unknown>;
}

/** What Auth0 adds to a form or a flow by itself. */
const OWN_FIELDS = ['id', 'created_at', 'updated_at', 'embedded_at', 'submitted_at', 'executed_at', 'flow_count', 'links'];
const isEmpty = (value: unknown): boolean =>
  value === undefined || value === null || value === '' || (typeof value === 'object' && Object.keys(value as object).length === 0);

/** Whether Auth0 has a form or a flow just as it was sent. A field that Auth0 adds and leaves empty doesn't count. */
export function isAsSent(found: Auth0Document | undefined, sent: unknown): boolean {
  const same = (a: unknown, b: unknown, isTop = false): boolean => {
    if (Array.isArray(b)) return Array.isArray(a) && a.length === b.length && b.every((item, i) => same(a[i], item));
    if (!isObject(b)) return a === b || (isEmpty(a) && isEmpty(b));
    if (!isObject(a)) return false;
    return [...new Set([...Object.keys(a), ...Object.keys(b)])].every((key) =>
      Object.hasOwn(b, key) ? same(a[key], b[key]) : (isTop && OWN_FIELDS.includes(key)) || isEmpty(a[key]));
  };
  return found !== undefined && same(found, sent, true);
}

/** The flow IDs in a form that Auth0 has, by the text that stands for each in the package's. */
export function flowIdsIn(found: unknown, form: ActionPackage['form'], markers: readonly string[]): Record<string, string> {
  const ids: Record<string, string> = {};
  const walk = (a: unknown, b: unknown): void => {
    if (typeof b === 'string') {
      if (markers.includes(b) && typeof a === 'string' && a !== b) ids[b] ??= a;
    } else if (Array.isArray(b)) b.forEach((item, i) => walk(Array.isArray(a) ? a[i] : undefined, item));
    else if (isObject(b)) for (const [key, item] of Object.entries(b)) walk(isObject(a) ? a[key] : undefined, item);
  };
  walk(found, form);
  return ids;
}
