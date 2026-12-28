import type { Address } from '../address.ts';
import { ADMIN_APP, CHAT_APP, sharedApps, type SharedApp } from '../auth0/apps.ts';
import { CONNECTION_OF, WRITTEN_WAYS, appsOnGoogle, isConnectionOf, isGoogleSignIn, readConnections, wayOptionProblems, type WrittenWay } from '../auth0/connections.ts';
import { ACTION_NAME, KEY_SECRET, entryFor, readSettings, type ActionPackage } from '../auth0/membership-action.ts';
import { CONFIRMATION_IS_OFF, registeredItself, skipsConfirmation } from '../auth0/named-clients.ts';
import { REGIONS, type Config, type Region } from '../config.ts';
import { VendorError } from '../http.ts';
import type { ImportTarget, RootName } from '../infrastructure/infrastructure.ts';
import { readSavedState, type SavedState } from '../infrastructure/saved-state.ts';
import type { Names } from '../names.ts';
import type { Report } from '../report.ts';
import { badInput, refused } from '../setup-error.ts';
import type { Secrets } from '../secrets.ts';
import type { ServiceDescription } from '../service-code/describe.ts';
import type { StateDir } from '../state-dir.ts';
import { shownReason, type Auth0Action, type Auth0Api, type Auth0Binding, type Auth0Client, type Auth0Management } from '../vendors/auth0.ts';
import { CLOSED, type CloudRunService, type GoogleCloud, type Revision, type SecretVersion } from '../vendors/google.ts';
import { isFreePlan, type Neon, type NeonProject } from '../vendors/neon.ts';
import type { ServiceImage } from '../service-image/pack-service.ts';
import type { TenantParts, WrittenConnection } from './auth0-step.ts';
import { NamedClients, isByAddress, type Tenant } from './named-clients.ts';
import type { ServiceImages } from './service-images.ts';
import { withCredential } from './vendors.ts';
import { WayIn } from './way-in.ts';

const FREE = { actionsAndForms: 5, apps: 10, apis: 10 } as const;

/** Google's list prices a month in US dollars, past what is free, and when they were looked up. */
const PRICE = { date: '2026-12-27', perGigabyte: 0.1, freeBytes: 500_000_000, perSecretVersion: 0.06, freeSecretVersions: 6 } as const;
/** A run that would add more than this asks first. */
export const MOST_WITHOUT_ASKING = 5;

/** The label that only a revision started since the membership Action replaced the stub has. */
const SIGN_IN_LABEL = 'service-deployment-setup-sign-in';
export const isFromThisVersion = ({ labels }: Revision): boolean => labels[SIGN_IN_LABEL] !== undefined;

/** Something with a name the setup needs that its state doesn't record. */
export interface Found {
  readonly account: string;
  readonly kind: string;
  readonly name: string;
  readonly id: string;
  readonly madeAt: string | undefined;
  readonly root: RootName;
  readonly imports: readonly ImportTarget[];
}

/** Everything `apply` learns before it changes anything. */
export interface Look {
  readonly saved: { readonly auth0: SavedState; readonly neon: SavedState; readonly google: SavedState; readonly cloudRun: SavedState };
  /** Audiences the setup made an API for, other than this run's. */
  readonly oldAudiences: readonly string[];
  /** Regions other than this run's that the setup's state has a service in. */
  readonly oldRegions: readonly Region[];
  readonly tenant: TenantParts;
  /** True when --adopt is to write settings afresh that can't be read. */
  readonly settingsAreLost: boolean;
  /** Whether the Action has its key. */
  readonly actionHasKey: boolean;
  /** Every revision that serves, this run's region first, with its region and whether the service is closed there. */
  readonly serving: readonly (Revision & { readonly region: Region; readonly isClosed: boolean })[];
  /** Whether the service still has to move from a version of the setup that had the stub. */
  readonly isMoving: boolean;
  /** The secret that an earlier version kept the script's credential in, if it is there. */
  readonly scriptCredential: string | undefined;
  /** The pooled address of the login that an earlier version stored, if it is there. */
  readonly pooledAddress: string | undefined;
  readonly cost: { readonly added: number; readonly total: number };
  readonly found: readonly Found[];
  readonly notFound: readonly string[];
  /** The service in this run's region, as it was when the run started. */
  readonly service: CloudRunService | undefined;
  /** The image it ran then, when it had a revision that started. */
  readonly runningImage: string | undefined;
  readonly neonProjectId: string | undefined;
  readonly clients: NamedClients;
}

export interface LookOptions {
  readonly config: Config;
  readonly address: Address;
  readonly names: Names;
  readonly description: ServiceDescription;
  readonly signInSecrets: Readonly<Record<WrittenWay, string | undefined>>;
  readonly secrets: Secrets;
  readonly action: ActionPackage;
  /** Whether the check from outside will make its app and API for a moment. */
  readonly checksOtherApi: boolean;
  /** The image the owner named. */
  readonly given: { readonly ref: string } | undefined;
  /** The image this run put together, unless the owner named one. */
  readonly packed: ServiceImage | undefined;
  readonly images: ServiceImages;
  readonly projectNumber: string;
  readonly state: StateDir;
  readonly auth0: Auth0Management;
  readonly google: GoogleCloud;
  readonly neon: Neon;
  readonly newApi: boolean;
  readonly adopt: boolean;
  readonly acceptClients: ReadonlySet<string>;
  readonly report: Report;
  /** Told of the revisions that serve before anything can refuse the run. */
  readonly onServing: (serving: Look['serving']) => void;
  readonly sleep: (ms: number) => Promise<void>;
  readonly now: () => number;
}

const ROLE_KEY = 'service.is-membership-service';
export const identityOf = (config: Config, names: Names): Record<string, string> => ({
  'service.name': names.service,
  [ROLE_KEY]: String(config.service.isMembershipService),
  'google.project': config.google.project,
  'neon.organization': config.neon.organization,
  'auth0.domain': config.auth0.domain,
});

/** OpenTofu keeps a value of any type beside its type. */
function savedIdentity(auth0: SavedState): Record<string, string> | undefined {
  const input = auth0.attributes('terraform_data.identity')?.['input'];
  return input?.value ?? input ?? undefined;
}

export const cloudRunState = (region: Region): string => `cloud-run-${region}`;
const SERVICE = 'google_cloud_run_v2_service.service';
/** By the key that earlier versions gave it. */
const DATABASE_SECRET = 'google_secret_manager_secret.service["direct_database_url"]';

/**
 * Reads the vendors and the saved state, and throws code 3 with every
 * reason at once when the run can't go on. Changes nothing. Throws a WayIn
 * when an app nobody vouched for can get a token for the service, or
 * something the owner doesn't know of runs while Auth0 makes one.
 */
export async function look(options: LookOptions): Promise<Look> {
  const { config, address, names, packed, images, state, auth0, google, neon } = options;
  const saved = {
    auth0: readSavedState(state.stateFile('auth0')),
    neon: readSavedState(state.stateFile('neon')),
    google: readSavedState(state.stateFile('google')),
    cloudRun: readSavedState(state.stateFile(cloudRunState(config.google.region))),
  };
  const reasons: string[] = [];

  const first = savedIdentity(saved.auth0);
  if (first !== undefined) {
    const changed = Object.entries(identityOf(config, names)).filter(([key, value]) => first[key] !== undefined && first[key] !== value);
    const reasonOf = ([key, value]: readonly [string, string]): string => `${key} is ${value}, and the first run had ${first[key]}. It can't change.`;
    // Everything below would look in the wrong accounts. The service's role changes no account, so it waits until a way in has been looked for.
    if (changed.some(([key]) => key !== ROLE_KEY)) throw refusal(changed.map(reasonOf));
    reasons.push(...changed.map(reasonOf));
  }
  const oldAudiences = saved.auth0.keys('auth0_resource_server.service').filter((audience) => audience !== address.audience);
  if (oldAudiences.length > 0 && !options.newApi) {
    reasons.push(
      `The audience would change to ${address.audience}, and Auth0 has ${oldAudiences.join(' and ')}. ` +
        'With --new-api the run makes a new API, and every client has to sign in again.',
    );
  }
  const oldRegions = REGIONS.filter(
    (region) => region !== config.google.region && readSavedState(state.stateFile(cloudRunState(region))).has(SERVICE),
  );

  const serving = await withCredential('GOOGLE_OAUTH_ACCESS_TOKEN', () => servingRevisions(options, oldRegions));
  options.onServing(serving);
  const [settings, all, apis] = await Promise.all([auth0.settings(), auth0.allClients(), auth0.apis()]);
  const audiences = [address.audience, ...oldAudiences].filter((audience) => apis.some((api) => api.identifier === audience));
  const grants = (await Promise.all(audiences.map((audience) => auth0.grants(audience)))).flat();
  const tenant: Tenant = { settings, clients: all.filter((client) => client.global !== true), apis, audiences, grants };
  // Before anything that could refuse the run, since a refusal leaves the service open.
  const waysIn = grants.flatMap((grant) => {
    if (grant.default_for) return [`${grant.audience} has a default permission for ${grant.default_for}, so any such app gets in. Delete the grant ${grant.id} in Auth0.`];
    const client = tenant.clients.find((c) => c.client_id === grant.client_id);
    return client !== undefined && registeredItself(client) ? [`the app ${shownReason(client.name)}, ${client.client_id}, registered itself and has a grant on ${grant.audience}. Delete the app in Auth0.`] : [];
  });
  const actions = await auth0.actions();
  const named = actions.filter(({ name }) => name === ACTION_NAME);
  waysIn.push(...(await unknownInTokenPath(options, saved.auth0)));
  if (waysIn.length > 0) {
    throw new WayIn(
      `A stranger could get in:\n${waysIn.map((w) => `- ${w}`).join('\n')}\n` +
        "This run sets nothing up. Access that this run was to take away may still be in Auth0, and the next apply that gets as far as setting up Auth0 takes it away before the service can open. " +
        'Give an option such as --remake or --accept-client again then.',
    );
  }

  const clients = await NamedClients.look({
    config, address, scopes: options.description.scopes, state, auth0, report: options.report, adopt: options.adopt, accept: options.acceptClients,
    waiting: { sleep: options.sleep, now: options.now },
  }, tenant);
  const [inAuth0, inGoogle, inNeon] = await Promise.all([
    lookAtAuth0(options, saved.auth0, reasons, tenant, actions, named, all.length - tenant.clients.length + clients.moreApps),
    withCredential('GOOGLE_OAUTH_ACCESS_TOKEN', () => lookAtGoogle(options, saved, oldRegions, reasons)),
    withCredential('NEON_API_KEY', () => lookAtNeon(options, saved.neon, reasons)),
  ]);
  if ((skipsConfirmation(settings) || inAuth0.tenant.chatApp?.skip_non_verifiable_callback_uri_confirmation_prompt === true) && !clients.losesLoopbackAccess) {
    reasons.push(
      skipsConfirmation(settings) ? `${CONFIRMATION_IS_OFF}. Turn the confirmation on again in Auth0.`
        : `Auth0 is set not to ask for a confirmation when ${CHAT_APP.who} returns to a loopback address (its skip_non_verifiable_callback_uri_confirmation_prompt is on). Turn the confirmation on again in Auth0.`,
    );
  }
  const runningImage = serving.find(({ region }) => region === config.google.region)?.image;
  const cost = await withCredential('GOOGLE_OAUTH_ACCESS_TOKEN', async () => {
    const [stored, earlier, storedBytes] = await Promise.all([images.stored(), images.earlier(), google.storedImageBytes()]);
    return monthlyCost(names, inGoogle.versions, storedBytes, images.bytesAdded(stored, earlier, runningImage, packed, options.given?.ref));
  });

  reasons.push(...clients.refusals);
  const found = [...inAuth0.found, ...inNeon.found, ...inGoogle.found];
  if (found.length > 0 && !options.adopt) {
    reasons.push(
      `These have names the setup needs, and ${state.folder} has no record of making them: ` +
        `${found.map((f) => `${f.kind} ${f.name} (${f.id})`).join('; ')}. If an earlier run made them, --adopt takes them back.`,
    );
  }
  if (clients.badInput.length > 0) {
    throw badInput(`The named clients can't be used, and nothing was changed:\n${[...clients.badInput, ...reasons].map((r) => `- ${r}`).join('\n')}`);
  }
  if (reasons.length > 0) throw refusal(reasons);
  return {
    saved, oldAudiences, oldRegions, found,
    tenant: inAuth0.tenant, settingsAreLost: inAuth0.settingsAreLost, actionHasKey: inAuth0.actionHasKey, serving, cost,
    isMoving: stillMoves(serving),
    pooledAddress: inGoogle.versions.has(names.earlier.pooledDatabaseUrl) ? names.earlier.pooledDatabaseUrl : undefined,
    scriptCredential: inGoogle.versions.has(names.earlier.scriptCredential) ? names.earlier.scriptCredential : undefined,
    notFound: [...inAuth0.notFound, ...inNeon.notFound, ...inGoogle.notFound],
    service: inGoogle.service, runningImage, neonProjectId: inNeon.projectId, clients,
  };
}

async function servingRevisions({ config, names, google }: LookOptions, oldRegions: readonly Region[]): Promise<Look['serving']> {
  const found = await Promise.all([config.google.region, ...oldRegions].map(async (region) => {
    const service = await google.service(region, names.service);
    const name = service?.latestReadyRevision;
    const revision = name === undefined ? undefined : await google.revision(region, names.service, name);
    return revision === undefined ? [] : [{ ...revision, region, isClosed: service?.ingress === CLOSED }];
  }));
  return found.flat();
}

/** Once a revision of this version serves, one of an earlier version in a region the service leaves counts only while it is open. */
function stillMoves(serving: Look['serving']): boolean {
  const earlier = serving.filter((revision) => !isFromThisVersion(revision));
  return earlier.some(({ isClosed }) => !isClosed) || (earlier.length > 0 && earlier.length === serving.length);
}

/** What the project's stored things cost a month once the run has ended, and how much of that the run adds. */
function monthlyCost(names: Names, versions: ReadonlyMap<string, readonly SecretVersion[]>, storedBytes: number, bytesAdded: number): Look['cost'] {
  const bill = (bytes: number, secretVersions: number): number =>
    (Math.max(0, bytes - PRICE.freeBytes) / 1e9) * PRICE.perGigabyte + Math.max(0, secretVersions - PRICE.freeSecretVersions) * PRICE.perSecretVersion;
  const count = (without: readonly string[]): number => [...versions].reduce((sum, [name, list]) => sum + (without.includes(name) ? 0 : list.length), 0);
  const { pooledDatabaseUrl, scriptCredential } = names.earlier;
  const total = bill(storedBytes + bytesAdded, count([pooledDatabaseUrl, scriptCredential, names.secrets.databaseUrl]) + 1);
  return { added: total - bill(storedBytes, count([])), total };
}

/**
 * What stdout says of the cost, before anything is changed.
 *
 * @spec(framework-runtime:requirements.deploy.stays-free)
 */
export function costLines({ added, total }: Look['cost'], spendCap: string): string {
  const money = (amount: number): string => `$${Math.abs(amount).toFixed(2)}`;
  const change = Math.abs(added) < 0.005 ? 'adds $0.00 to' : added > 0 ? `adds ${money(added)} to` : `takes ${money(added)} off`;
  return (
    `This run ${change} the monthly bill at Google, which is then ${money(total)} for what the project stores: images past 0.5 GB at $${PRICE.perGigabyte.toFixed(2)} a GB, and ` +
    `active secret versions past ${PRICE.freeSecretVersions} at $${PRICE.perSecretVersion.toFixed(2)} each, in US dollars by Google's list prices of ${PRICE.date}. Auth0 and Neon add nothing. ` +
    'It is more if other projects on the billing account use the free amounts too.\n' +
    `Use can add to that, up to the spend cap on Cloud Run of ${spendCap}. The cap doesn't stop what is used before Google acts on it, network traffic out past the free 1 GiB, ` +
    "or reads of the login's address past the free 10,000 a month."
  );
}

/**
 * Rules, Hooks and Actions that are neither the setup's nor in
 * auth0.known-items. A list that can't be read is left to the read-back,
 * which fails the run for it.
 */
async function unknownInTokenPath({ config, names, auth0 }: LookOptions, saved: SavedState): Promise<string[]> {
  const listed = async <T>(read: () => Promise<readonly T[] | undefined>): Promise<readonly T[]> => {
    try {
      return (await read()) ?? [];
    } catch (error) {
      if (error instanceof VendorError) return [];
      throw error;
    }
  };
  const recorded = ['auth0_action.post_login', 'auth0_action.credentials_exchange'].map((address) => saved.attributes(address)?.['id']);
  const isOurs = ({ id, name }: Auth0Binding['action']): boolean => recorded.includes(id) || [ACTION_NAME, names.earlier.postLogin, names.earlier.credentialsExchange].includes(name ?? '');
  const [rules, hooks, ...bound] = await Promise.all([
    listed(() => auth0.enabledRules()), listed(() => auth0.enabledHooks()), listed(() => auth0.bindings('post-login')), listed(() => auth0.bindings('credentials-exchange')),
  ]);
  const running = [
    ...rules.map((rule) => ({ ...rule, kind: 'Rule' })),
    ...hooks.map((hook) => ({ ...hook, kind: 'Hook' })),
    ...bound.flat().filter(({ action }) => !isOurs(action)).map(({ action }) => ({ ...action, kind: 'Action' })),
  ];
  return running
    .filter(({ id }) => !config.auth0.knownItems.includes(id))
    .map(({ kind, id, name }) => `the ${kind} ${name ?? '(no name)'}, ${id}, runs while Auth0 makes a token, and is neither the setup's nor in auth0.known-items. Turn it off in Auth0, or list its ID there if you know what it does.`);
}

const refusal = (reasons: readonly string[]) => refused(`Refused, and nothing was changed:\n${reasons.map((r) => `- ${r}`).join('\n')}`);

/** `otherApps` is how many apps count towards the free plan's besides the ones in `tenant` and the setup's own. */
async function lookAtAuth0(
  options: LookOptions, saved: SavedState, reasons: string[], tenant: Tenant, actions: readonly Auth0Action[], named: readonly Auth0Action[], otherApps: number,
) {
  const { config, address, names, auth0, description, state } = options;
  const isMembership = config.service.isMembershipService;
  const { settings, clients, apis } = tenant;
  const connections: TenantParts['connections'] = {
    google: await lookAtWay('google', options, clients, reasons),
    ...(config.service.signInWays.includes('discord') ? { discord: await lookAtWay('discord', options, clients, reasons) } : {}),
  };
  if (settings.flags?.revoke_refresh_token_grant === true) {
    reasons.push(
      "Auth0 is set to delete a person's grant when a refresh token is revoked (Refresh Token Revocation Deletes Grant), so signing one script out would sign out " +
        'every chat client and script of that person. Turn it off, under Settings, Advanced.',
    );
  }
  await lookAtPasswords(options, reasons);
  if (settings.flags?.enable_dynamic_client_registration === true) {
    reasons.push('Dynamic client registration is on in the Auth0 tenant, so anyone could register an app. Turn it off.');
  }
  if (settings.client_id_metadata_document_dynamic_registration_supported === true) {
    reasons.push(
      'Auth0 takes unknown clients by their descriptions (client_id_metadata_document_dynamic_registration_supported), so anyone could register an app. Turn it off.',
    );
  }
  for (const client of clients.filter(registeredItself)) {
    reasons.push(`The app ${shownReason(client.name)}, ${client.client_id}, registered itself in the Auth0 tenant, and keeps working after registering is turned off. Delete it.`);
  }
  if (settings.default_audience) reasons.push('The Auth0 tenant has a default audience. Clear it.');
  const openToAll = await auth0.domainConnections();
  for (const connection of openToAll) {
    if (isGoogleSignIn(connection) || config.auth0.knownItems.includes(connection.id)) continue;
    reasons.push(
      `The Auth0 connection ${connection.name}, ${connection.id}, is open to every third-party app in the tenant (is_domain_connection). ` +
        'Turn that off in Auth0, or list its ID in auth0.known-items if you mean it.',
    );
  }
  const left = [
    ...(settings.client_id_metadata_document_supported === true ? ['client_id_metadata_document_supported'] : []),
    ...(openToAll.some(isGoogleSignIn) ? ['is_domain_connection of Google sign-in'] : []),
  ];
  if (left.length > 0 && config.service.namedClients.length === 0 && state.clients().length === 0 && !clients.some(isByAddress)) {
    reasons.push(
      'Auth0 is set to know clients by the addresses of their descriptions (client_id_metadata_document_supported), or its Google sign-in is open to third-party apps ' +
        `(is_domain_connection), and the tenant has no client registered by address. On now: ${left.join(' and ')}. ` +
        "If another service's config names a client, run that service's apply. If none does, turn both off in Auth0: the first under " +
        'Settings, Advanced, and the second under Authentication, Social, Google, where it says that the connection is promoted to the domain level.',
    );
  }

  const account = `Auth0 ${config.auth0.domain}`;
  const found: Found[] = [];
  const notFound: string[] = [];
  const one = <T>(kind: string, name: string, matches: readonly T[]): T | undefined => {
    if (matches.length > 1) reasons.push(`Auth0 has ${matches.length} of the kind ${kind} named ${name}, so the setup can't tell which is its own.`);
    return matches[0];
  };

  const isOurCheck = (client: Auth0Client): boolean => client.name === names.check.name;
  // What an earlier version made for this service alone. It is only there to be deleted.
  const earlier = <T extends { readonly name: string }>(kind: string, items: readonly T[], idOf: (item: T) => string, each: readonly (readonly [string, string])[]): string[] =>
    each.flatMap(([address_, name]) => {
      const recorded = saved.attributes(address_)?.['id'] as string | undefined;
      if (recorded !== undefined) return items.some((item) => idOf(item) === recorded) ? [recorded] : [];
      const item = one(kind, name, items.filter((candidate) => candidate.name === name));
      if (item === undefined) return [];
      found.push({ account, kind: `the ${kind} of an earlier version, which is then deleted,`, name, id: idOf(item), madeAt: undefined, root: 'auth0', imports: [] });
      return [idOf(item)];
    });
  const stub = {
    appIds: earlier('app', clients, (client) => client.client_id, [
      ['auth0_client.owner', names.earlier.ownerApp], ['auth0_client.script', names.earlier.scriptApp], ['auth0_client.admin[0]', names.earlier.adminApp],
    ]),
    actionIds: earlier('Action', actions, (action) => action.id, [
      ['auth0_action.post_login', names.earlier.postLogin], ['auth0_action.credentials_exchange', names.earlier.credentialsExchange],
    ]),
  };
  const shared = (app: SharedApp): Auth0Client | undefined => {
    const its = sharedApps(clients, app);
    if (its.length > 1) reasons.push(`Auth0 has ${its.length} apps marked as ${app.who}: ${its.map(({ client_id }) => client_id).join(' and ')}. Find out which one is in use, and delete the others.`);
    return its[0];
  };
  const chatApp = shared(CHAT_APP);
  const adminApp = shared(ADMIN_APP);

  const recordedApis = new Set(saved.keys('auth0_resource_server.service'));
  const unrecorded = apis.filter((api) => !recordedApis.has(api.identifier) && (api.identifier === address.audience || api.name === names.service));
  const api = one<Auth0Api>('API', names.service, unrecorded);
  if (api !== undefined && api.identifier !== address.audience) {
    reasons.push(`Auth0's API ${names.service} has the audience ${api.identifier}, and this config gives ${address.audience}.`);
  } else if (api !== undefined) {
    const key = `["${address.audience}"]`;
    const imports: ImportTarget[] = [
      { address: `auth0_resource_server.service${key}`, id: api.id },
      { address: `auth0_resource_server_scopes.service${key}`, id: api.identifier },
    ];
    found.push({ account, kind: 'the API', name: api.name ?? names.service, id: api.id, madeAt: undefined, root: 'auth0', imports });
  }
  if (!apis.some((a) => a.identifier === address.audience)) {
    if (!recordedApis.has(address.audience)) notFound.push(`${account}: the API ${address.audience}`);
  }

  const { action, settings: actionSettings, settingsAreLost } = lookAtAction(options, [address.audience, ...saved.keys('auth0_resource_server.service')], named, reasons);
  if (options.adopt && entryFor(actionSettings, address.audience) !== undefined) {
    found.push({ account, kind: "the service's own entry in the settings of", name: ACTION_NAME, id: action!.id, madeAt: undefined, root: 'auth0', imports: [] });
  }

  // What an earlier check left behind is deleted before this one makes its own.
  const temporary = options.checksOtherApi ? 1 : 0;
  const withCheck = options.checksOtherApi ? ', with the one the check makes and deletes,' : '';
  const missingApps = (isMembership || chatApp !== undefined ? 0 : 1) + (description.adminUi && adminApp === undefined ? 1 : 0);
  const appCount = clients.filter((client) => !isOurCheck(client)).length - stub.appIds.length + missingApps + otherApps + temporary;
  const apiCount = apis.filter((a) => !a.identifier.startsWith(names.check.apiPrefix)).length + (apis.some((a) => a.identifier === address.audience) ? 0 : 1) + temporary;
  const forms = await auth0.documents('forms');
  const { form } = options.action;
  const missingForms = isMembership && !forms.some(({ id, name }) => id === actionSettings?.membershipService?.signInFormId || name === form['name']) ? 1 : 0;
  const actionCount = actions.length - stub.actionIds.length + (isMembership && action === undefined ? 1 : 0);
  if (appCount > FREE.apps) reasons.push(`The Auth0 tenant would have ${appCount} apps${withCheck} and its free plan has ${FREE.apps}.`);
  if (apiCount > FREE.apis) reasons.push(`The Auth0 tenant would have ${apiCount} APIs${withCheck} and its free plan has ${FREE.apis}.`);
  if (actionCount + forms.length + missingForms > FREE.actionsAndForms) {
    reasons.push(`The Auth0 tenant would have ${actionCount} Actions and ${forms.length + missingForms} forms, and its free plan has ${FREE.actionsAndForms} of both together.`);
  }
  return {
    found, notFound, settingsAreLost, actionHasKey: action?.secrets?.some(({ name }) => name === KEY_SECRET) === true,
    tenant: { profileIsOn: settings.resource_parameter_profile === 'compatibility', chatApp, adminApp, action, settings: actionSettings, connections, stub } satisfies TenantParts,
  };
}

/** The one membership Action, and whether this service may use it as it is. */
function lookAtAction({ config, adopt }: LookOptions, own: readonly string[], named: readonly Auth0Action[], reasons: string[]) {
  const isMembership = config.service.isMembershipService;
  if (named.length > 1) reasons.push(`Auth0 has ${named.length} Actions named ${ACTION_NAME}, so the setup can't tell which is its own.`);
  const action = named[0];
  const settings = readSettings(action?.code);
  const nothing = { action, settings, settingsAreLost: false };
  const first = "Run the membership service's apply first.";
  if (action === undefined) {
    if (!isMembership) reasons.push(`The membership Action isn't in Auth0. ${first}`);
    return nothing;
  }
  if (!isMembership && !(action.secrets ?? []).some(({ name }) => name === KEY_SECRET)) reasons.push(`The membership Action has no key yet. ${first}`);
  if (settings === undefined) {
    if (isMembership && adopt) return { action, settings, settingsAreLost: true };
    reasons.push("The settings of the membership Action can't be read. The membership service's apply with --adopt writes them afresh, and every other service then needs an apply of its own.");
    return nothing;
  }
  const { membershipAudience, membershipService } = settings;
  if (isMembership && membershipAudience !== '' && !own.includes(membershipAudience)) {
    reasons.push(`service.is-membership-service is true, and the membership Action names another service as that one: ${membershipAudience}.`);
  }
  if (!isMembership && own.includes(membershipAudience)) reasons.push("service.is-membership-service isn't true, and the membership Action names this service as the membership service. It can't change.");
  if (config.service.signInWays.includes('password') && membershipService?.sendsMessages !== true) {
    reasons.push("The config offers a password, and the membership Action isn't set to send messages. In the membership service's config, give the keys of auth0.mail, with real-message-arrived true once a real message has arrived, and run its apply.");
  }
  return nothing;
}

/** The tenant's own mail and what guards its passwords, for the services that depend on them. */
async function lookAtPasswords({ config, auth0 }: LookOptions, reasons: string[]): Promise<void> {
  const offersPassword = config.service.signInWays.includes('password');
  const { mail } = config.auth0;
  if (mail !== undefined && (offersPassword || config.service.isMembershipService)) {
    const provider = await auth0.mailProvider();
    const where = 'See Branding, Email Provider, in Auth0.';
    if (provider === undefined) reasons.push(`The Auth0 tenant has no mail provider of its own. ${where}`);
    else {
      if (provider.name !== 'smtp') reasons.push(`The Auth0 tenant's mail provider isn't an SMTP server. ${where}`);
      if (!provider.enabled) reasons.push(`The Auth0 tenant's mail provider is off. ${where}`);
      if (provider.host !== mail.host) reasons.push(`The host of the Auth0 tenant's mail provider isn't auth0.mail.host, ${mail.host}. ${where}`);
      if (provider.fromAddress !== mail.fromAddress) reasons.push(`The from-address of the Auth0 tenant's mail provider isn't auth0.mail.from-address, ${mail.fromAddress}. ${where}`);
    }
  }
  if (!offersPassword) return;
  const { guessing, throttling, throttlesSignUps } = await auth0.passwordProtection();
  if (!guessing) reasons.push("Auth0's protection against guessed passwords doesn't block. Turn it on under Security, Attack Protection, Brute-force Protection.");
  if (!throttling) reasons.push("Auth0's throttling of suspicious addresses doesn't block. Turn it on under Security, Attack Protection, Suspicious IP Throttling.");
  if (!throttlesSignUps) reasons.push("Auth0's throttling of suspicious addresses doesn't cover sign-ups. Set it under Security, Attack Protection, Suspicious IP Throttling.");
  const sent = await Promise.all(['verify_email', 'verify_email_by_code'].map((template) => auth0.sendsMessage(template)));
  if (sent.includes(true)) reasons.push("Auth0 sends its own mail asking people to verify an address. Turn it off under Branding, Email Templates, for both kinds of Verification Email.");
}

/** Google or Discord sign-in in the tenant: whether this run may use it, and what it has to write. */
async function lookAtWay(way: WrittenWay, options: LookOptions, clients: readonly Auth0Client[], reasons: string[]): Promise<WrittenConnection> {
  const { config, names, auth0, signInSecrets, secrets } = options;
  const { title, secret, clientId } = WRITTEN_WAYS[way];
  const given = signInSecrets[way];
  const wanted = clientId(config);
  const connections = await readConnections(auth0);
  const connection = connections.find((one) => isConnectionOf(way, one));
  const lacks = (why: string) => badInput(`The environment lacks ${secret}, the secret of the client ${wanted}. ${why}`);
  if (connection === undefined) {
    if (connections.some(({ name }) => name === CONNECTION_OF[way].name)) reasons.push(`The Auth0 tenant has a connection named ${CONNECTION_OF[way].name} of another kind, so ${title} can't be made.`);
    if (given === undefined) throw lacks(`It is needed because the Auth0 tenant has no ${title} yet.`);
    return { id: undefined, write: { clientSecret: given, newKeys: true } };
  }
  const { options: found } = await auth0.connection(connection.id);
  if (way === 'google') for (const { problem } of appsOnGoogle(connection, clients, config, names.service)) if (problem !== undefined) reasons.push(problem);

  const kept = typeof found?.['client_secret'] === 'string' && found['client_secret'] !== '' ? secrets.add(found['client_secret']) : undefined;
  if (found?.['client_id'] !== wanted && given === undefined) throw lacks(`It is needed because the Auth0 tenant's ${title} doesn't have that client ID.`);
  if (given === undefined && wayOptionProblems(way, found, wanted).length === 0) return { id: connection.id, write: undefined };
  // Auth0 replaces all options at once, so the secret has to go with them.
  const clientSecret = given ?? kept;
  if (clientSecret === undefined) throw lacks(`It is needed because other settings of the Auth0 tenant's ${title} differ, and Auth0 doesn't show the secret it has.`);
  return { id: connection.id, write: { clientSecret, newKeys: given !== undefined } };
}

async function lookAtNeon(options: LookOptions, saved: SavedState, reasons: string[]) {
  const { config, names, neon } = options;
  const plan = await neon.plan(config.neon.organization);
  if (!isFreePlan(plan)) reasons.push(`Neon says the organisation ${config.neon.organization} is on the plan "${plan}", and not on the free one.`);
  const recorded = saved.attributes('neon_project.service')?.['id'] as string | undefined;
  const notFound: string[] = [];
  const found: Found[] = [];
  if (recorded !== undefined) {
    if (!(await neon.projectExists(recorded))) {
      reasons.push(`Neon no longer has the project ${recorded}, which held the service's data. No run puts an empty database in its place. Restore it in Neon.`);
    }
    return { found, notFound, projectId: recorded };
  }
  const projects: NeonProject[] = await neon.projectsNamed(config.neon.organization, names.service);
  if (projects.length > 1) reasons.push(`Neon has ${projects.length} projects named ${names.service}, so the setup can't tell which is its own.`);
  const project = projects[0];
  if (project !== undefined) {
    found.push({
      account: `Neon ${config.neon.organization}`, kind: 'the project', name: names.service, id: project.id, madeAt: project.createdAt,
      root: 'neon', imports: [{ address: 'neon_project.service', id: project.id }],
    });
  } else if (options.adopt) {
    reasons.push(`Neon has no project named ${names.service} in ${config.neon.organization}. --adopt never puts an empty database in place of one with data.`);
  }
  return { found, notFound, projectId: project?.id };
}

async function lookAtGoogle(options: LookOptions, saved: Look['saved'], oldRegions: readonly Region[], reasons: string[]) {
  const { config, names, google } = options;
  const { project, region } = config.google;
  const [versions, accountThere, exclusionThere, service] = await Promise.all([
    google.activeSecretVersions(),
    google.serviceAccountExists(names.accountEmail),
    google.logExclusionExists(names.logExclusion),
    google.service(region, names.service),
  ]);
  const account = `Google Cloud ${project}`;
  const found: Found[] = [];
  const notFound: string[] = [];
  const add = (there: boolean, recorded: boolean, item: Omit<Found, 'account'>): void => {
    if (recorded) return;
    if (there) found.push({ account, ...item });
    else notFound.push(`${account}: ${item.kind} ${item.name}`);
  };

  add(accountThere, saved.google.has('google_service_account.service'), {
    kind: 'the service account', name: names.accountEmail, id: names.accountEmail, madeAt: undefined, root: 'google',
    imports: [{ address: 'google_service_account.service', id: `projects/${project}/serviceAccounts/${names.accountEmail}` }],
  });
  const { databaseUrl } = names.secrets;
  const addressIsRecorded = saved.google.has(DATABASE_SECRET);
  add(versions.has(databaseUrl), addressIsRecorded, {
    kind: 'the secret', name: databaseUrl, id: `projects/${project}/secrets/${databaseUrl}`,
    madeAt: versions.has(databaseUrl) && !addressIsRecorded ? await google.secretCreatedAt(databaseUrl) : undefined, root: 'google',
    imports: [{ address: DATABASE_SECRET, id: `projects/${project}/secrets/${databaseUrl}` }],
  });
  const { scriptCredential, pooledDatabaseUrl } = names.earlier;
  // An ordinary run knows it by its name, and may find it after an earlier one that failed.
  if (options.adopt && versions.has(pooledDatabaseUrl) && !saved.google.has('google_secret_manager_secret.service["database_url"]')) {
    found.push({
      account, kind: "the secret of an earlier version with the login's pooled address, which is deleted once a new revision serves,", name: pooledDatabaseUrl,
      id: `projects/${project}/secrets/${pooledDatabaseUrl}`, madeAt: await google.secretCreatedAt(pooledDatabaseUrl), root: 'google', imports: [],
    });
  }
  if (versions.has(scriptCredential) && !saved.google.has('google_secret_manager_secret.service["script_credential"]')) {
    found.push({
      account, kind: 'the secret of an earlier version, which is then deleted,', name: scriptCredential, id: `projects/${project}/secrets/${scriptCredential}`,
      madeAt: await google.secretCreatedAt(scriptCredential), root: 'google', imports: [],
    });
  }
  add(exclusionThere, saved.google.has('google_logging_project_exclusion.requests'), {
    kind: 'the log exclusion', name: names.logExclusion, id: `projects/${project}/exclusions/${names.logExclusion}`, madeAt: undefined, root: 'google',
    imports: [{ address: 'google_logging_project_exclusion.requests', id: `projects/${project}/exclusions/${names.logExclusion}` }],
  });
  const servicePath = `projects/${project}/locations/${region}/services/${names.service}`;
  const serviceIsOurs = saved.cloudRun.has(SERVICE);
  add(service !== undefined, serviceIsOurs, {
    kind: 'the Cloud Run service', name: names.service, id: servicePath, madeAt: service?.createdAt, root: 'cloud-run',
    imports: [{ address: SERVICE, id: servicePath }],
  });
  // With a lost folder, a service left in another region would be forgotten there, and stay open.
  for (const other of REGIONS) {
    if (other === region || oldRegions.includes(other)) continue;
    if ((await google.service(other, names.service)) !== undefined) {
      reasons.push(`Cloud Run has a service ${names.service} in ${other} that the setup has no record of. Delete it, or set google.region to ${other}.`);
    }
  }

  const domain = config.service.customDomain;
  if (domain !== undefined) {
    const mapping = await google.domainMapping(region, domain);
    if (mapping !== undefined && mapping.service !== names.service) {
      reasons.push(`The domain ${domain} is mapped to the Cloud Run service ${mapping.service}.`);
    } else if (options.adopt && !serviceIsOurs) {
      if (mapping === undefined) notFound.push(`${account}: the domain mapping ${domain}`);
      else found.push({ account, kind: 'the domain mapping', name: domain, id: `${region}/${domain}`, madeAt: undefined, root: 'cloud-run', imports: [] });
    }
  }

  return { found, notFound, service, versions };
}
