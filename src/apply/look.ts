import type { Address } from '../address.ts';
import { GOOGLE_SIGN_IN, appsOnGoogle, googleOptionProblems, isGoogleSignIn, readConnections } from '../auth0/connections.ts';
import { registeredItself } from '../auth0/named-clients.ts';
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
import { shownReason, type Auth0Api, type Auth0Binding, type Auth0Client, type Auth0Management } from '../vendors/auth0.ts';
import type { CloudRunService, GoogleCloud, SpendCap } from '../vendors/google.ts';
import { isFreePlan, type Neon, type NeonProject } from '../vendors/neon.ts';
import type { ServiceImage } from '../service-image/pack-service.ts';
import { NamedClients, isByAddress, type Tenant } from './named-clients.ts';
import type { ServiceImages } from './service-images.ts';
import { withCredential } from './vendors.ts';
import { WayIn } from './way-in.ts';

const FREE = { actions: 5, apps: 10, apis: 10, secretVersions: 6, imageBytes: 500_000_000 } as const;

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

export interface GoogleSignIn {
  /** Undefined when the tenant has none yet. */
  readonly id: string | undefined;
  /** Whether its options have to be written, and with which secret. */
  readonly write: { readonly clientSecret: string; readonly newKeys: boolean } | undefined;
}

/** Everything `apply` learns before it changes anything. */
export interface Look {
  readonly saved: { readonly auth0: SavedState; readonly neon: SavedState; readonly google: SavedState; readonly cloudRun: SavedState };
  /** Audiences the setup made an API for, other than this run's. */
  readonly oldAudiences: readonly string[];
  /** Regions other than this run's that the setup's state has a service in. */
  readonly oldRegions: readonly Region[];
  readonly googleSignIn: GoogleSignIn;
  readonly profileIsOn: boolean;
  readonly found: readonly Found[];
  readonly notFound: readonly string[];
  /** The service in this run's region, as it was when the run started. */
  readonly service: CloudRunService | undefined;
  /** The image it ran then, when it had a revision that started. */
  readonly runningImage: string | undefined;
  /** Regions other than this run's that the setup made an image repository in. */
  readonly oldImageRegions: readonly Region[];
  readonly caps: readonly SpendCap[] | 'unknown';
  readonly neonProjectId: string | undefined;
  readonly clients: NamedClients;
}

export interface LookOptions {
  readonly config: Config;
  readonly address: Address;
  readonly names: Names;
  readonly description: ServiceDescription;
  readonly googleSignInSecret: string | undefined;
  readonly secrets: Secrets;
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
  readonly sleep: (ms: number) => Promise<void>;
  readonly now: () => number;
}

export const identityOf = (config: Config, names: Names): Record<string, string> => ({
  'service.name': names.service,
  'google.project': config.google.project,
  'neon.organization': config.neon.organization,
  'auth0.domain': config.auth0.domain,
});

/** OpenTofu keeps a value of any type beside its type. */
function savedIdentity(auth0: SavedState): Record<string, string> | undefined {
  const input = auth0.attributes('terraform_data.identity')?.['input'];
  return input?.value ?? input ?? undefined;
}

/** The admin page's app in the setup's state. */
export const ADMIN_APP = 'auth0_client.admin[0]';

export const cloudRunState = (region: Region): string => `cloud-run-${region}`;
const SERVICE = 'google_cloud_run_v2_service.service';
/** The image repositories, by region. */
export const IMAGES = 'google_artifact_registry_repository.images';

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
    for (const [key, value] of Object.entries(identityOf(config, names))) {
      if (first[key] !== undefined && first[key] !== value) reasons.push(`${key} is ${value}, and the first run had ${first[key]}. It can't change.`);
    }
    // Everything below would look in the wrong accounts.
    if (reasons.length > 0) throw refusal(reasons);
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
    lookAtAuth0(options, saved.auth0, reasons, tenant, all.length - tenant.clients.length + clients.moreApps),
    withCredential('GOOGLE_OAUTH_ACCESS_TOKEN', () => lookAtGoogle(options, saved, oldRegions, reasons)),
    withCredential('NEON_API_KEY', () => lookAtNeon(options, saved.neon, reasons)),
  ]);
  const running = inGoogle.service?.latestReadyRevision;
  const [runningImage, stored, storedBytes] = await withCredential('GOOGLE_OAUTH_ACCESS_TOKEN', () => Promise.all([
    running === undefined ? undefined : google.revisionImage(config.google.region, names.service, running), images.stored(), google.storedImageBytes(),
  ]));
  const tooMuch = images.allowanceProblem(stored, runningImage, packed, storedBytes, FREE.imageBytes);
  if (tooMuch !== undefined) reasons.push(tooMuch);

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
    googleSignIn: inAuth0.googleSignIn, profileIsOn: inAuth0.profileIsOn,
    notFound: [...inAuth0.notFound, ...inNeon.notFound, ...inGoogle.notFound],
    oldImageRegions: saved.google.keys(IMAGES).filter((region) => region !== config.google.region) as Region[],
    service: inGoogle.service, runningImage, caps: inGoogle.caps, neonProjectId: inNeon.projectId, clients,
  };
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
  const isOurs = ({ id, name }: Auth0Binding['action']): boolean => recorded.includes(id) || name === names.postLogin || name === names.credentialsExchange;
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
async function lookAtAuth0(options: LookOptions, saved: SavedState, reasons: string[], tenant: Tenant, otherApps: number) {
  const { config, address, names, auth0, description, state } = options;
  const { settings, clients, apis } = tenant;
  const actions = await auth0.actions();
  const googleSignIn = await lookAtGoogleSignIn(options, clients, reasons);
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
  let missing = { actions: 0, apps: 0, apis: 0 };
  const one = <T>(kind: string, name: string, matches: readonly T[]): T | undefined => {
    if (matches.length > 1) reasons.push(`Auth0 has ${matches.length} of the kind ${kind} named ${name}, so the setup can't tell which is its own.`);
    return matches[0];
  };

  const isOurCheck = (client: Auth0Client): boolean => client.name === names.check.name;
  // While the admin UI is off its app is wanted only to be deleted.
  const adminIsThere = clients.some((client) => client.name === names.adminApp);
  const apps = [['auth0_client.owner', names.ownerApp], ['auth0_client.script', names.scriptApp]];
  if (description.adminUi || adminIsThere) apps.push([ADMIN_APP, names.adminApp]);
  for (const [address_, name] of apps as [string, string][]) {
    const recorded = saved.attributes(address_)?.['id'] as string | undefined;
    if (recorded !== undefined) {
      if (!clients.some((client) => client.client_id === recorded)) missing.apps++;
      continue;
    }
    const app = one('app', name, clients.filter((client) => client.name === name));
    if (app === undefined) {
      missing.apps++;
      notFound.push(`${account}: the app ${name}`);
      continue;
    }
    const imports: ImportTarget[] = [
      { address: address_, id: app.client_id },
      { address: address_.replace('auth0_client.', 'auth0_client_credentials.'), id: app.client_id },
    ];
    found.push({ account, kind: address_ === ADMIN_APP && !description.adminUi ? "the admin page's app, which is then deleted because the admin UI is off," : 'the app', name, id: app.client_id, madeAt: undefined, root: 'auth0', imports });
  }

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
    const granted = {
      owner: { id: appId(saved, found, 'auth0_client.owner'), subject: 'user' },
      admin: { id: appId(saved, found, ADMIN_APP), subject: 'user' },
      script: { id: appId(saved, found, 'auth0_client.script'), subject: 'client' },
    };
    for (const grant of await auth0.grants(api.identifier)) {
      for (const [app, { id, subject }] of Object.entries(granted)) {
        if (grant.client_id !== undefined && grant.client_id === id && (grant.subject_type ?? 'client') === subject) {
          imports.push({ address: `auth0_client_grant.${app}${key}`, id: grant.id });
        }
      }
    }
    found.push({ account, kind: 'the API', name: api.name ?? names.service, id: api.id, madeAt: undefined, root: 'auth0', imports });
  }
  if (!apis.some((a) => a.identifier === address.audience)) {
    missing.apis++;
    if (!recordedApis.has(address.audience)) notFound.push(`${account}: the API ${address.audience}`);
  }

  for (const [address_, name, trigger] of [
    ['auth0_action.post_login', names.postLogin, 'post-login'],
    ['auth0_action.credentials_exchange', names.credentialsExchange, 'credentials-exchange'],
  ] as const) {
    const recorded = saved.attributes(address_)?.['id'] as string | undefined;
    if (recorded !== undefined) {
      if (!actions.some((action) => action.id === recorded)) missing.actions++;
      continue;
    }
    const action = one('Action', name, actions.filter((a) => a.name === name));
    if (action === undefined) {
      missing.actions++;
      notFound.push(`${account}: the Action ${name}`);
      continue;
    }
    const imports: ImportTarget[] = [{ address: address_, id: action.id }];
    if ((await auth0.bindings(trigger)).some((binding) => binding.action.id === action.id)) {
      imports.push({ address: address_.replace('auth0_action.', 'auth0_trigger_action.'), id: `${trigger}::${action.id}` });
    }
    found.push({ account, kind: 'the Action', name, id: action.id, madeAt: action.created_at, root: 'auth0', imports });
  }

  // What an earlier check left behind is deleted before this one makes its own.
  // The check from outside makes one app for a moment. An admin page's app that is to go is gone by then.
  const adminGoes = !description.adminUi && adminIsThere;
  const appCount = clients.filter((client) => !isOurCheck(client)).length + missing.apps + otherApps + (adminGoes ? 0 : 1);
  const apiCount = apis.filter((a) => !a.identifier.startsWith(names.check.apiPrefix)).length + missing.apis + 1;
  if (appCount > FREE.apps) reasons.push(`The Auth0 tenant would have ${appCount} apps, with the one the check makes and deletes, and its free plan has ${FREE.apps}.`);
  if (apiCount > FREE.apis) reasons.push(`The Auth0 tenant would have ${apiCount} APIs, with the one the check makes and deletes, and its free plan has ${FREE.apis}.`);
  if (actions.length + missing.actions > FREE.actions) {
    reasons.push(`The Auth0 tenant would have ${actions.length + missing.actions} Actions, and its free plan has ${FREE.actions}.`);
  }
  return { found, notFound, googleSignIn, profileIsOn: settings.resource_parameter_profile === 'compatibility' };
}

/** The tenant's Google sign-in: whether this run may use it, and what it has to write. */
async function lookAtGoogleSignIn(options: LookOptions, clients: readonly Auth0Client[], reasons: string[]): Promise<GoogleSignIn> {
  const { config, names, auth0, googleSignInSecret: given, secrets } = options;
  const connections = await readConnections(auth0);
  const connection = connections.find(isGoogleSignIn);
  const wanted = config.auth0.googleClientId;
  const lacks = (why: string) => badInput(`The environment lacks GOOGLE_SIGN_IN_CLIENT_SECRET, the secret of the Google client ${wanted}. ${why}`);
  if (connection === undefined) {
    if (connections.some((c) => c.name === GOOGLE_SIGN_IN)) reasons.push(`The Auth0 tenant has a connection named ${GOOGLE_SIGN_IN} of another kind, so Google sign-in can't be made.`);
    if (given === undefined) throw lacks('It is needed because the Auth0 tenant has no Google sign-in yet.');
    return { id: undefined, write: { clientSecret: given, newKeys: true } };
  }
  const { options: found } = await auth0.connection(connection.id);
  for (const { problem } of appsOnGoogle(connection, clients, config, names.service)) if (problem !== undefined) reasons.push(problem);

  const kept = typeof found?.['client_secret'] === 'string' && found['client_secret'] !== '' ? secrets.add(found['client_secret']) : undefined;
  const newKeys = found?.['client_id'] !== wanted;
  if (newKeys && given === undefined) throw lacks("It is needed because the Auth0 tenant's Google sign-in doesn't have that client ID.");
  if (given === undefined && googleOptionProblems(found, wanted).length === 0) return { id: connection.id, write: undefined };
  // Auth0 replaces all options at once, so the secret has to go with them.
  const clientSecret = given ?? kept;
  if (clientSecret === undefined) throw lacks("It is needed because other settings of the Auth0 tenant's Google sign-in differ, and Auth0 doesn't show the secret it has.");
  return { id: connection.id, write: { clientSecret, newKeys: given !== undefined } };
}

const appId = (saved: SavedState, found: readonly Found[], address: string): string | undefined =>
  (saved.attributes(address)?.['id'] as string | undefined) ??
  found.flatMap((f) => f.imports).find((target) => target.address === address)?.id;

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
  const { project, region, spendCap } = config.google;
  const secretNames = Object.values(names.secrets);
  const [versions, accountThere, exclusionThere, service, caps] = await Promise.all([
    google.activeSecretVersions(),
    google.serviceAccountExists(names.accountEmail),
    google.logExclusionExists(names.logExclusion),
    google.service(region, names.service),
    google.spendCaps(options.projectNumber),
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
  for (const [key, name] of [
    ['database_url', names.secrets.databaseUrl], ['direct_database_url', names.secrets.directDatabaseUrl],
    ['script_credential', names.secrets.scriptCredential],
  ] as const) {
    const there = versions.has(name);
    const recorded = saved.google.has(`google_secret_manager_secret.service["${key}"]`);
    add(there, recorded, {
      kind: 'the secret', name, id: `projects/${project}/secrets/${name}`,
      madeAt: there && !recorded ? await google.secretCreatedAt(name) : undefined, root: 'google',
      imports: [{ address: `google_secret_manager_secret.service["${key}"]`, id: `projects/${project}/secrets/${name}` }],
    });
  }
  add(exclusionThere, saved.google.has('google_logging_project_exclusion.requests'), {
    kind: 'the log exclusion', name: names.logExclusion, id: `projects/${project}/exclusions/${names.logExclusion}`, madeAt: undefined, root: 'google',
    imports: [{ address: 'google_logging_project_exclusion.requests', id: `projects/${project}/exclusions/${names.logExclusion}` }],
  });
  const imagesMadeAt = await google.imageRepositoryCreatedAt(region, names.imageRepository);
  const imagesPath = `projects/${project}/locations/${region}/repositories/${names.imageRepository}`;
  add(imagesMadeAt !== undefined, saved.google.has(`${IMAGES}["${region}"]`), {
    kind: 'the image repository', name: names.imageRepository, id: imagesPath, madeAt: imagesMadeAt || undefined, root: 'google',
    imports: [{ address: `${IMAGES}["${region}"]`, id: imagesPath }],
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

  const others = [...versions].filter(([name]) => !secretNames.includes(name)).reduce((sum, [, list]) => sum + list.length, 0);
  if (others + secretNames.length > FREE.secretVersions) {
    reasons.push(`Secret Manager would hold ${others + secretNames.length} active versions in ${project}, and ${FREE.secretVersions} are free.`);
  }
  const problem = spendCapProblem(caps, spendCap);
  if (problem !== undefined) reasons.push(problem);
  return { found, notFound, service, caps };
}

/** Why the caps there don't do, or undefined. No cap at all is fine: the setup makes one. */
export function spendCapProblem(caps: readonly SpendCap[] | 'unknown', wanted: number): string | undefined {
  if (caps === 'unknown' || caps.length === 0 || caps.some((cap) => cap.amount <= wanted)) return undefined;
  const lowest = [...caps].sort((a, b) => a.amount - b.amount)[0]!;
  return `The spend cap on Cloud Run is ${lowest.amount} ${lowest.currency} a month, above google.spend-cap, ${wanted}. Lower it in Google's console, or raise google.spend-cap.`;
}
