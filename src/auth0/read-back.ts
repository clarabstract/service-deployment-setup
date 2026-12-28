import type { Address } from '../address.ts';
import { isByAddress, type ExpectedClients } from '../apply/named-clients.ts';
import { SIGN_IN_WAYS, type Config, type SignInWay } from '../config.ts';
import type { Names } from '../names.ts';
import type { ServiceDescription } from '../service-code/describe.ts';
import { shownReason, type Auth0Client, type Auth0Management, type TenantSettings } from '../vendors/auth0.ts';
import { ADMIN_APP, CHAT_APP, adminPage, adminReturnProblems, appProblems, chatReturns, isUnfinished, sharedApps, type SharedApp } from './apps.ts';
import { hasAgreements } from './client-access.ts';
import { WRITTEN_WAYS, appsOnGoogle, isConnectionOf, isGoogleSignIn, readConnections, wayOptionProblems, type WrittenWay } from './connections.ts';
import { ACTION_TRIGGER, actionProblems, formWith, isAsSent, readSettings, waysOf, type ActionPackage, type ActionSettings } from './membership-action.ts';
import { CONFIRMATION_IS_OFF, clientProblems, registeredItself, skipsConfirmation } from './named-clients.ts';

export interface Installed {
  readonly config: Config;
  readonly address: Address;
  readonly names: Names;
  readonly description: Pick<ServiceDescription, 'scopes' | 'adminUi'>;
  /** The audience, and with --new-api the ones that go last. */
  readonly audiences: readonly string[];
  readonly action: ActionPackage;
  readonly actionId: string;
  readonly formId: string;
  readonly flowIds: Readonly<Record<string, string>>;
  /** What the Action's settings have to say, this service's part and all the others'. */
  readonly settings: ActionSettings;
  /** Only for a run of the membership service that is about to give the Action its key. */
  readonly mayLackTheKey: boolean;
  /** What the shared apps have to be on for this service's sake. */
  readonly ways: readonly SignInWay[];
  readonly clients: ExpectedClients;
}

export interface ReadBack {
  /** Settings that differ from the contract's Writes. */
  readonly differences: readonly string[];
  /** Ways in that are neither the setup's nor named by the owner. */
  readonly strangers: readonly string[];
  /** What an app of the setup's has beyond Writes that could hand a sign-in to a stranger. */
  readonly waysIn: readonly string[];
  /** What couldn't be read. */
  readonly unread: readonly string[];
  readonly firstPartyApps: readonly string[];
  /** The ones the config doesn't name. */
  readonly thirdPartyApps: readonly string[];
  /** Every app Auth0 counts, or undefined when they couldn't be read. */
  readonly appCount: number | undefined;
  /** Where the chat and script app may return to, each marked when this config doesn't list it. */
  readonly chatReturnAddresses: readonly string[];
  /** The ways of signing in that the shared apps are on. */
  readonly waysOn: readonly string[];
  /** The connections every third-party app may use. */
  readonly openToThirdParties: readonly string[];
  readonly appsOnGoogle: readonly string[];
  /** Connections to Google besides the one the setup writes. */
  readonly otherGoogleConnections: readonly string[];
  /** False when Auth0 says that the tenant can't have Hooks. */
  readonly hooksAllowed: boolean;
  readonly knownItems: readonly string[];
}

const same = (a: readonly string[] | undefined, b: readonly string[]): boolean =>
  a !== undefined && a.length === b.length && [...a].sort().join('\n') === [...b].sort().join('\n');

/** Reads everything the contract's `Auth0 settings` names, and compares it with what the setup installs. */
export async function readAuth0Back(auth0: Auth0Management, installed: Installed): Promise<ReadBack> {
  const { config, address, names, description, clients: named, settings: wantedSettings } = installed;
  const { scopes, adminUi } = description;
  const isMembership = config.service.isMembershipService;
  const differences: string[] = [...named.problems];
  const strangers: string[] = [];
  const waysIn: string[] = [];
  const unread: string[] = [];
  const firstPartyApps: string[] = [];
  const thirdPartyApps: string[] = [];
  let appCount: number | undefined;
  const openToThirdParties: string[] = [];
  const chatReturnAddresses: string[] = [];
  const waysOn: string[] = [];
  const openTo: string[] = [];
  const otherGoogleConnections: string[] = [];
  const known = new Map(config.auth0.knownItems.map((id) => [id, `${id} (not found among what runs now)`]));

  const part = async (what: string, read: () => Promise<void>): Promise<void> => {
    try {
      await read();
    } catch (error) {
      unread.push(`${what} (${error instanceof Error ? error.message : 'unknown error'})`);
    }
  };
  const expect = (what: string, found: unknown, wanted: unknown): void => {
    if (JSON.stringify(found) !== JSON.stringify(wanted)) {
      differences.push(`${what} is ${JSON.stringify(found) ?? 'not set'} and not ${JSON.stringify(wanted)}`);
    }
  };
  /** Something that runs while a token is issued: the setup's, the owner's word, or a stranger's. */
  const running = (kind: string, id: string, name: string | undefined): void => {
    const shown = `${kind} ${name ?? '(no name)'}, ${id}`;
    if (known.has(id)) known.set(id, shown);
    else strangers.push(shown);
  };

  let settings: TenantSettings | undefined;
  await part('the tenant settings', async () => {
    settings = await auth0.settings();
    if (settings.client_id_metadata_document_dynamic_registration_supported === true) differences.push('Auth0 takes unknown clients by their descriptions');
    if (settings.flags?.enable_dynamic_client_registration === true) differences.push('dynamic client registration is on');
    if (settings.default_audience) differences.push('the tenant has a default audience');
    if (skipsConfirmation(settings)) differences.push(`${CONFIRMATION_IS_OFF}. Turn the confirmation on again in Auth0`);
    expect("the tenant's resource parameter profile", settings.resource_parameter_profile, 'compatibility');
  });

  await part('the API', async () => {
    const api = (await auth0.apis()).find((found) => found.identifier === address.audience);
    if (api === undefined) return void differences.push(`there is no API ${address.audience}`);
    expect("the API's user access", api.subject_type_authorization?.user?.policy, 'require_client_grant');
    expect("the API's client access", api.subject_type_authorization?.client?.policy, isMembership ? 'deny_all' : 'require_client_grant');
    expect("the API's role setting, enforce_policies,", api.enforce_policies ?? false, false);
    expect("the API's token dialect", api.token_dialect, 'rfc9068_profile');
    expect("the API's signing algorithm", api.signing_alg, 'RS256');
    expect("the API's token lifetime", api.token_lifetime, 3600);
    expect("the API's token lifetime for browsers", api.token_lifetime_for_web ?? 3600, 3600);
    expect("the API's offline access", api.allow_offline_access ?? false, true);
    expect("the API's consent setting", api.skip_consent_for_verifiable_first_party_clients ?? false, config.auth0.allFirstPartyAppsAreMine);
    if (!same(api.scopes?.map((scope) => scope.value), [scopes.read, scopes.write, scopes.admin])) differences.push("the API's scopes aren't the service's three");
  });

  let clients: Auth0Client[] | undefined;
  await part('the apps', async () => {
    const all = await auth0.allClients();
    appCount = all.length;
    clients = all.filter((client) => client.global !== true);
    for (const client of clients) {
      const shown = `${shownReason(client.name)}, ${client.client_id}`;
      if (client.is_first_party !== false) firstPartyApps.push(shown);
      else if (client.external_client_id === undefined || !config.service.namedClients.includes(client.external_client_id)) {
        thirdPartyApps.push(client.external_client_id === undefined ? shown : `${shown}, ${shownReason(client.external_client_id)}`);
      }
      if (registeredItself(client)) differences.push(`the app ${shown}, registered itself. Delete it in Auth0`);
    }
  });
  const shared = (app: SharedApp): Auth0Client | undefined => {
    const found = sharedApps(clients ?? [], app);
    if (found.length > 1) differences.push(`Auth0 has ${found.length} apps marked as ${app.who}: ${found.map(({ client_id }) => client_id).join(' and ')}`);
    return found[0];
  };
  const chat = shared(CHAT_APP);
  const admin = shared(ADMIN_APP);

  await part('the grants', async () => {
    if (clients === undefined) return;
    const all = [scopes.read, scopes.write, scopes.admin];
    for (const audience of installed.audiences) {
      const isOld = audience !== address.audience;
      const wanted = [
        ...(isMembership ? [] : [{ who: CHAT_APP.who, clientId: chat?.client_id, scopes: all, isOptional: isOld }]),
        ...(adminUi ? [{ who: ADMIN_APP.who, clientId: admin?.client_id, scopes: all, isOptional: isOld }] : []),
        // Until the old API goes, a client may still have its grant there, and a new one never gets one.
        ...named.connected.map(({ address: at, clientId }) => ({ who: `the client ${at}`, clientId, scopes: [scopes.read, scopes.write], isOptional: isOld })),
      ];
      const grants = await auth0.grants(audience);
      for (const grant of grants) {
        const ours = wanted.find((w) => w.clientId !== undefined && grant.client_id === w.clientId && grant.subject_type === 'user');
        if (ours === undefined || grant.default_for) {
          waysIn.push(`the grant ${grant.id} on ${audience}, for ${grant.default_for ?? grant.client_id ?? 'an unnamed app'}, isn't one the setup gives`);
        } else if (!isOld && (grant.allow_all_scopes === true || !same(grant.scope, ours.scopes))) differences.push(`${ours.who} has other scopes than it is given`);
      }
      for (const w of wanted) {
        const count = grants.filter((g) => g.client_id === w.clientId && g.subject_type === 'user').length;
        if (count > 1 || (count === 0 && !w.isOptional)) differences.push(`${w.who} has ${count === 0 ? 'no grant' : `${count} grants`} on ${audience}`);
      }
    }
  });
  await part("the grants on the membership service's API", async () => {
    const { membershipAudience } = wantedSettings;
    if (isMembership || clients === undefined || membershipAudience === '') return;
    for (const grant of await auth0.grants(membershipAudience)) {
      if (grant.default_for || grant.subject_type !== 'user' || admin === undefined || grant.client_id !== admin.client_id) {
        differences.push(`the membership service's API has the grant ${grant.id}, for ${grant.default_for ?? grant.client_id ?? 'an unnamed app'}, which isn't the admin pages' app's`);
      }
    }
  });

  await part('the shared apps', async () => {
    if (clients === undefined) return;
    const judge = (app: SharedApp, client: Auth0Client): void => {
      const problems = appProblems(app, client);
      differences.push(...problems.differences);
      waysIn.push(...problems.waysIn);
    };
    if (chat === undefined) {
      if (!isMembership) differences.push(`${CHAT_APP.who} isn't there`);
    } else {
      judge(CHAT_APP, chat);
      const returns = chatReturns(chat, config.auth0.chatReturnAddresses);
      if (!isMembership) differences.push(...returns.missing.map((one) => `${CHAT_APP.who} may not return to ${one}`));
      waysIn.push(...returns.waysIn.map((one) => `${CHAT_APP.who} may return to ${one}, which no config could list. Take it off in Auth0`));
      chatReturnAddresses.push(...returns.addresses.map((one) => (one.isListed ? one.address : `${one.address}, which this config doesn't list`)));
    }
    if (admin === undefined) {
      if (adminUi) differences.push(`${ADMIN_APP.who} isn't there`);
      return;
    }
    judge(ADMIN_APP, admin);
    const returns = adminReturnProblems(admin, await auth0.apis(), await auth0.grantsOf(admin.client_id));
    differences.push(...returns.differences);
    waysIn.push(...returns.waysIn);
    const page = adminPage(address);
    for (const [what, list] of [['after signing in', admin.callbacks], ['after signing out', admin.allowed_logout_urls]] as const) {
      if ((list ?? []).includes(page) !== adminUi) differences.push(`${ADMIN_APP.who} may ${adminUi ? 'not ' : 'still '}return to ${page} ${what}`);
    }
  });

  await part('the named clients', async () => {
    if (clients === undefined) return;
    for (const { address: at, clientId, description } of named.connected) {
      const client = await auth0.client(clientId);
      if (client === undefined) {
        differences.push(`the client ${at} isn't there`);
        continue;
      }
      differences.push(...clientProblems(client, at, description).map((problem) => `the client ${at}: ${problem}`));
    }
    for (const { address: at, clientId } of named.without) {
      if (await hasAgreements(auth0, clientId, installed.audiences)) waysIn.push(`the client ${at} has lost its access, and people's agreements to it for this service are still there`);
    }
  });

  await part('the connections', async () => {
    const connections = await readConnections(auth0);
    for (const { address: at, clientId } of named.connected) {
      for (const connection of connections.filter((c) => c.clients.includes(clientId))) differences.push(`the client ${at} is enabled by name on the connection ${connection.name}. Close it for that app in Auth0, under Authentication, in the connection's Applications`);
    }
    let googleIsOpen = false;
    for (const connection of await auth0.domainConnections()) {
      const shown = `the connection ${connection.name}, ${connection.id}`;
      if (isGoogleSignIn(connection)) googleIsOpen = true;
      else if (known.has(connection.id)) known.set(connection.id, shown);
      else differences.push(`${shown}, is open to every third-party app and isn't in auth0.known-items`);
      openToThirdParties.push(shown);
    }
    if (clients !== undefined && settings !== undefined) {
      const byAddress = settings.client_id_metadata_document_supported === true;
      const wanted = named.needsSettings || clients.some(isByAddress);
      // While another service's client is in the tenant, that service's run turns them on.
      if (named.needsSettings || !wanted) {
        const state = (on: boolean): string => (on ? 'on' : 'off');
        if (byAddress !== wanted) differences.push(`the tenant's setting client_id_metadata_document_supported is ${state(byAddress)}`);
        if (googleIsOpen !== wanted) differences.push(`Google sign-in's domain level (is_domain_connection) is ${state(googleIsOpen)}`);
      }
    }
    // Without the apps nothing here can be told, and that they couldn't be read already fails the run.
    if (clients === undefined) return;
    // While a service moves, its entry isn't there, and its other ways wait too.
    const offered = new Map<SignInWay, boolean>(SIGN_IN_WAYS.map((way) => [
      way, way === 'google' || installed.ways.includes(way) || wantedSettings.services.some((entry) => entry.audience !== address.audience && waysOf(entry).includes(way)),
    ]));
    for (const app of [chat, admin]) {
      if (app === undefined) continue;
      const { who } = app === chat ? CHAT_APP : ADMIN_APP;
      for (const connection of connections.filter((one) => one.clients.includes(app.client_id))) {
        const way = SIGN_IN_WAYS.find((one) => isConnectionOf(one, connection));
        if (way === undefined || offered.get(way) !== true) {
          differences.push(`${who} is on the connection ${connection.name}, ${connection.id}, which no service offers. The setup leaves it on: find out who turned it on, and close it for that app in Auth0`);
        }
      }
      // One that this service doesn't use, and that no other has finished making, is on nothing yet.
      if (await isUnfinished(auth0, app)) continue;
      for (const way of installed.ways) {
        if (!connections.some((one) => isConnectionOf(way, one) && one.clients.includes(app.client_id))) differences.push(`${who} isn't on the connection for ${way}`);
      }
    }
    waysOn.push(...connections.filter((one) => [chat, admin].some((app) => app !== undefined && one.clients.includes(app.client_id))).map(({ name }) => name));
    for (const way of Object.keys(WRITTEN_WAYS) as WrittenWay[]) {
      if (way !== 'google' && !config.service.signInWays.includes(way)) continue;
      const connection = connections.find((one) => isConnectionOf(way, one));
      if (connection === undefined) differences.push(`the tenant has no ${WRITTEN_WAYS[way].title}`);
      else differences.push(...wayOptionProblems(way, (await auth0.connection(connection.id)).options, WRITTEN_WAYS[way].clientId(config)));
    }
    otherGoogleConnections.push(...connections.filter((c) => !isGoogleSignIn(c) && /^google-/.test(c.strategy)).map((c) => `${c.name}, of the kind ${c.strategy}, ${c.id}`));
    const google = connections.find(isGoogleSignIn);
    if (google === undefined) return;
    for (const { shown, problem } of appsOnGoogle(google, clients, config, names.service)) {
      openTo.push(shown);
      if (problem !== undefined) differences.push(problem);
    }
  });

  for (const trigger of [ACTION_TRIGGER.id, 'credentials-exchange'] as const) {
    await part(`the Actions bound to ${trigger}`, async () => {
      let ours = 0;
      for (const { action } of await auth0.bindings(trigger)) {
        if (action.id === installed.actionId) ours++;
        else running('the Action', action.id, action.name);
      }
      const right = trigger === ACTION_TRIGGER.id ? 1 : 0;
      if (ours !== right) differences.push(`the membership Action is bound to ${trigger} ${ours} times and not ${right}`);
    });
  }
  await part('the membership Action', async () => {
    const action = await auth0.action(installed.actionId);
    if (action === undefined) return void differences.push("the membership Action isn't there");
    differences.push(...actionProblems(action, installed.action, installed.mayLackTheKey).map((problem) => `the membership Action: ${problem}`));
    const settings = readSettings(action.code);
    if (settings === undefined) return void differences.push("the membership Action's settings can't be read");
    if (JSON.stringify(settings) !== JSON.stringify(wantedSettings)) differences.push("the membership Action's settings aren't as this run left them");
  });
  await part("the membership Action's form and flows", async () => {
    const { form, flows } = installed.action;
    if (!isAsSent(await auth0.document('forms', installed.formId), formWith(form, installed.flowIds))) differences.push("the membership Action's form isn't as the setup writes it");
    for (const [marker, flow] of Object.entries(flows)) {
      if (!isAsSent(await auth0.document('flows', installed.flowIds[marker]!), flow)) differences.push(`the membership Action's flow ${flow.name} isn't as the setup writes it`);
    }
  });
  await part('the Rules', async () => {
    for (const rule of await auth0.enabledRules()) running('the Rule', rule.id, rule.name);
  });
  let hooksAllowed = true;
  await part('the Hooks', async () => {
    const hooks = await auth0.enabledHooks();
    hooksAllowed = hooks !== undefined;
    for (const hook of hooks ?? []) running('the Hook', hook.id, hook.name);
  });
  return { differences, strangers, waysIn, unread, firstPartyApps, thirdPartyApps, appCount, chatReturnAddresses, waysOn, openToThirdParties, appsOnGoogle: openTo, otherGoogleConnections, hooksAllowed, knownItems: [...known.values()] };
}
