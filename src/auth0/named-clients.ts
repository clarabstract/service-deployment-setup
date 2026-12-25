import { isLoopbackHost } from '../config.ts';
import { VendorError } from '../http.ts';
import type { ClientDescription } from '../state-dir.ts';
import { shownReason, type Auth0Client, type Auth0Management, type TenantSettings } from '../vendors/auth0.ts';
import { REFRESH_TOKEN, refreshTokenProblems } from './apps.ts';

/** What Auth0 made of a client's description when it read it today. */
export type Described =
  | { readonly kind: 'usable'; readonly description: ClientDescription }
  /** It was read, and it isn't one a client may have here. */
  | { readonly kind: 'unusable'; readonly why: string }
  | { readonly kind: 'unreadable'; readonly why: string }
  /** Auth0 says that it reads no descriptions while its setting is off. */
  | { readonly kind: 'setting is off'; readonly why: string };

/** The tenant's setting for a preview. No page of Auth0's says how it answers while that is off, so this takes the setting's name or a plain statement. */
const SAYS_SETTING_IS_OFF =
  /client_id_metadata_document_supported|(?:client id metadata documents?|cimd)\b[^.]*\b(?:not (?:enabled|supported|allowed|turned on)|disabled|(?:is|are|turned) off)/i;

/** Reads a description through Auth0's preview, which registers nothing. A failure of Auth0's own is thrown. */
export async function describeClient(auth0: Auth0Management, address: string, settingIsOn: boolean): Promise<Described> {
  let preview;
  try {
    preview = await auth0.previewClient(address);
  } catch (error) {
    if (!(error instanceof VendorError)) throw error;
    if (!settingIsOn && SAYS_SETTING_IS_OFF.test(error.message)) return { kind: 'setting is off', why: shownReason(error.message) };
    if ([400, 404, 422].includes(error.status)) return { kind: 'unreadable', why: shownReason(error.message) };
    throw error;
  }
  const texts = (list: unknown): string => shownReason((Array.isArray(list) ? list : []).map(String).join('; '));
  const { errors, validation, mapped_fields: fields } = preview;
  if (Array.isArray(errors) && errors.length > 0) {
    const why = texts(errors);
    return { kind: !settingIsOn && errors.some((text) => SAYS_SETTING_IS_OFF.test(String(text))) ? 'setting is off' : 'unreadable', why };
  }
  if (typeof validation?.valid !== 'boolean') return { kind: 'unreadable', why: "Auth0 doesn't say whether it is valid" };
  if (!validation.valid) return { kind: 'unusable', why: `Auth0 calls it invalid${texts(validation.violations) === '' ? '' : `: ${texts(validation.violations)}`}` };
  const method = fields?.token_endpoint_auth_method;
  if (method !== 'none') {
    return { kind: 'unusable', why: `its token_endpoint_auth_method is ${shownReason(method) || 'not given'} and not none, and Auth0's free plan takes no other` };
  }
  if (fields?.external_client_id !== undefined && fields.external_client_id !== address) {
    return { kind: 'unusable', why: `it gives the address ${shownReason(fields.external_client_id)}, and the config names ${address}` };
  }
  return {
    kind: 'usable',
    description: {
      name: fields?.name ?? '', callbacks: fields?.callbacks ?? [], appType: appType(fields?.app_type), grantTypes: fields?.grant_types ?? ['authorization_code'],
      authMethod: method,
    },
  };
}

/** Descriptions say `web` for what Auth0's apps call `regular_web`. */
const appType = (value: string | undefined): string => (value === undefined || value === 'web' ? 'regular_web' : value);

const same = (a: readonly string[], b: readonly string[]): boolean => JSON.stringify([...a].sort()) === JSON.stringify([...b].sort());

const showsDescription = (client: Auth0Client, description: ClientDescription): boolean =>
  client.name === description.name && same(client.callbacks ?? [], description.callbacks) && appType(client.app_type) === description.appType;

/**
 * Whether Auth0 has taken this description over, whatever the client's
 * settings are. Grant types are one of those settings, so they count only
 * when nothing else differs from what Auth0 had before.
 */
export const hasDescription = (client: Auth0Client, description: ClientDescription, before: Auth0Client | undefined): boolean =>
  showsDescription(client, description) &&
  (before === undefined || !showsDescription(before, description) || same(client.grant_types ?? [], grantTypesFor(description)));

/** Each thing that counts and differs between two descriptions. */
export function descriptionChanges(old: ClientDescription, now: ClientDescription): string[] {
  const changes: string[] = [];
  const compare = (what: string, a: string | readonly string[], b: string | readonly string[]): void => {
    const [x, y] = [[a].flat(), [b].flat()];
    if (!same(x, y)) changes.push(`${what}: ${x.map(shownReason).join(', ') || 'none'} -> ${y.map(shownReason).join(', ') || 'none'}`);
  };
  compare('name', old.name, now.name);
  compare('return addresses', old.callbacks, now.callbacks);
  compare('application type', old.appType, now.appType);
  compare('grant types', old.grantTypes, now.grantTypes);
  compare('authentication method', old.authMethod, now.authMethod);
  return changes;
}

/** Authorization code, and refresh token if the description asks for it. Nothing else it asks for is given. */
const grantTypesFor = (description: ClientDescription): string[] => [
  'authorization_code', ...(description.grantTypes.includes('refresh_token') ? ['refresh_token'] : []),
];

export const registeredByAdmin = (client: Auth0Client): boolean => client.external_metadata_type === 'cimd' && client.external_metadata_created_by === 'admin';
/** By either way of registering that needs no administrator. */
export const registeredItself = (client: Auth0Client): boolean => client.external_metadata_created_by === 'client';

export interface UnfixableProblem {
  readonly problem: string;
  /** What the owner does about it in Auth0. */
  readonly wayOut: string;
}

/** What is wrong with a client that registering it again can't put right. */
export function unfixableProblems(client: Auth0Client): UnfixableProblem[] {
  const found: UnfixableProblem[] = [];
  if (registeredItself(client)) found.push({ problem: 'it registered itself', wayOut: `Delete the app ${client.client_id} in Auth0.` });
  if (client.third_party_security_mode !== 'strict') {
    found.push({ problem: "it isn't in Auth0's strict mode, which is fixed when an app is made", wayOut: `Delete the app ${client.client_id} in Auth0.` });
  }
  if (client.skip_non_verifiable_callback_uri_confirmation_prompt === true) {
    found.push({ problem: 'its own skip_non_verifiable_callback_uri_confirmation_prompt is on', wayOut: `Turn that off for the app ${client.client_id} in Auth0.` });
  }
  return found;
}

/** How the client's settings differ from the contract's, by what Auth0 alone shows. */
export function settingProblems(client: Auth0Client, address: string): string[] {
  const problems = unfixableProblems(client).map(({ problem }) => problem);
  if (client.external_client_id !== address) problems.push(`its address in Auth0 is ${shownReason(client.external_client_id) || 'not set'}`);
  if (!registeredByAdmin(client) && !registeredItself(client)) problems.push("it wasn't registered by an administrator from its description");
  if (client.is_first_party !== false) problems.push("it isn't a third-party app");
  if (client.token_endpoint_auth_method !== 'none') problems.push('it signs in with a secret or a key');
  const grantTypes = client.grant_types ?? [];
  if (!grantTypes.includes('authorization_code')) problems.push('it lacks the grant type authorization_code');
  const others = grantTypes.filter((type) => type !== 'authorization_code' && type !== 'refresh_token');
  if (others.length > 0) problems.push(`it has the grant type ${others.join(' and ')}`);
  if ((client.web_origins ?? []).length > 0) problems.push(`it has the web origin ${client.web_origins!.map(shownReason).join(' and ')}`);
  if ((client.allowed_origins ?? []).length > 0) problems.push(`it has the origin for CORS ${client.allowed_origins!.map(shownReason).join(' and ')}`);
  if (client.redirection_policy !== 'open_redirect_protection') problems.push("Auth0's protection against open redirects isn't on for it");
  if (client.oidc_support?.is_allowed !== false) problems.push("OpenID Connect isn't off for it");
  problems.push(...refreshTokenProblems('it', client, REFRESH_TOKEN).map((text) => text.replace(/^it's/, 'its')));
  return problems;
}

/** How the client differs from a description, and from the settings that every named client has. */
export function clientProblems(client: Auth0Client, address: string, description: ClientDescription): string[] {
  const problems = settingProblems(client, address);
  const compare = (what: string, found: readonly string[], right: readonly string[]): void => {
    if (!same(found, right)) problems.push(`its ${what} in Auth0: ${found.map(shownReason).join(', ') || 'none'}, and not ${right.map(shownReason).join(', ') || 'none'}`);
  };
  compare('name', [client.name], [description.name]);
  compare('return addresses', client.callbacks ?? [], description.callbacks);
  compare('application type', [appType(client.app_type)], [description.appType]);
  const allowed = (client.grant_types ?? []).filter((type) => type === 'authorization_code' || type === 'refresh_token');
  if (allowed.includes('authorization_code')) compare('grant types', allowed, grantTypesFor(description));
  return problems;
}

/** What has to be sent to Auth0 for the settings its registering left otherwise. The return addresses come from the description alone. */
export function settingsToWrite(client: Auth0Client, description: ClientDescription): Record<string, unknown> {
  const right = grantTypesFor(description);
  return {
    ...(same(client.grant_types ?? [], right) ? {} : { grant_types: right }),
    ...((client.web_origins ?? []).length === 0 ? {} : { web_origins: [] }),
    ...((client.allowed_origins ?? []).length === 0 ? {} : { allowed_origins: [] }),
    ...(client.redirection_policy === 'open_redirect_protection' ? {} : { redirection_policy: 'open_redirect_protection' }),
    ...(client.oidc_support?.is_allowed === false ? {} : { oidc_support: { is_allowed: false } }),
    ...(refreshTokenProblems('it', client, REFRESH_TOKEN).length === 0 ? {} : { refresh_token: { ...REFRESH_TOKEN, policies: null } }),
  };
}

const hostOf = (address: string): URL | undefined => {
  try {
    return new URL(address);
  } catch {
    return undefined;
  }
};

/** Whether a program on the person's own computer could be what receives the sign-in there. */
export function isLoopbackAddress(address: string): boolean {
  const host = hostOf(address)?.hostname.toLowerCase().replace(/\.$/, '') ?? '';
  return isLoopbackHost(host) || host.endsWith('.localhost') || /^\[::ffff:7f[0-9a-f]{2}:[0-9a-f]{1,4}\]$/.test(host);
}
export const returnsToLoopback = (callbacks: readonly string[] | undefined): boolean => (callbacks ?? []).some(isLoopbackAddress);
export const isOnAnotherHost = (callback: string, address: string): boolean => hostOf(callback)?.host !== hostOf(address)?.host;

/** What Auth0's page names as where a client returns to. */
export const returnHosts = (description: ClientDescription): string[] => [
  ...new Set(description.callbacks.map((callback) => {
    const url = hostOf(callback);
    return shownReason(url === undefined || url.hostname === '' ? callback : url.hostname);
  })),
];

/** Whether Auth0 lets a sign-in go straight back to a loopback address, with no question to the person. */
export const skipsConfirmation = (settings: TenantSettings): boolean => settings.skip_non_verifiable_callback_uri_confirmation_prompt === true;
export const CONFIRMATION_IS_OFF = "Auth0 is set not to ask people to confirm a sign-in that returns to a loopback address (the tenant's skip_non_verifiable_callback_uri_confirmation_prompt is on)";

/** A description as stdout shows it, one line for each thing that counts. */
export function descriptionLines(address: string, description: ClientDescription): string[] {
  return [
    `name: ${shownReason(description.name) || '(none)'}`,
    `application type: ${shownReason(description.appType)}`,
    `grant types: ${description.grantTypes.map(shownReason).join(', ')}`,
    `authentication method: ${shownReason(description.authMethod)}`,
    ...description.callbacks.map((callback) => {
      const marks = [...(isLoopbackAddress(callback) ? ['a LOOPBACK address'] : []), ...(isOnAnotherHost(callback, address) ? ['on ANOTHER HOST than its description'] : [])];
      return `returns to: ${shownReason(callback)}${marks.length === 0 ? '' : ` (${marks.join(', ')})`}`;
    }),
  ];
}
