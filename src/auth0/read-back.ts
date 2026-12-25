import type { Address } from '../address.ts';
import { isByAddress, type ExpectedClients } from '../apply/named-clients.ts';
import { scriptScopes } from '../apply/wanted.ts';
import type { Config } from '../config.ts';
import type { Names } from '../names.ts';
import type { ServiceDescription } from '../service-code/describe.ts';
import { shownReason, type Auth0Action, type Auth0Client, type Auth0Management, type TenantSettings, type Trigger } from '../vendors/auth0.ts';
import { appProblems, type WantedApp } from './apps.ts';
import { hasAgreements } from './client-access.ts';
import { appsOnGoogle, googleOptionProblems, isGoogleSignIn, readConnections } from './connections.ts';
import { CONFIRMATION_IS_OFF, clientProblems, registeredItself, returnsToLoopback, skipsConfirmation } from './named-clients.ts';
import { STUB_ACTIONS, STUB_ADMIN_SECRETS, STUB_RUNTIME, type Stub } from './stub.ts';

export interface Installed {
  readonly config: Config;
  readonly address: Address;
  readonly names: Names;
  readonly scopes: ServiceDescription['scopes'];
  readonly stub: Stub;
  /** The audience, and with --new-api the ones that go last. */
  readonly audiences: readonly string[];
  readonly apps: {
    readonly owner: WantedApp;
    readonly script: WantedApp;
    /** Undefined while the service has its admin UI off. Then neither the app nor a trace of it may be there. */
    readonly admin: WantedApp | undefined;
  };
  readonly actionIds: Readonly<Record<Trigger, string>>;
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
  const { config, address, names, scopes, stub, apps, actionIds, clients: named } = installed;
  const differences: string[] = [...named.problems];
  const strangers: string[] = [];
  const waysIn: string[] = [];
  const unread: string[] = [];
  const firstPartyApps: string[] = [];
  const thirdPartyApps: string[] = [];
  let appCount: number | undefined;
  const openToThirdParties: string[] = [];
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
    expect("the tenant's resource parameter profile", settings.resource_parameter_profile, 'compatibility');
  });

  await part('the API', async () => {
    const api = (await auth0.apis()).find((found) => found.identifier === address.audience);
    if (api === undefined) return void differences.push(`there is no API ${address.audience}`);
    expect("the API's user access", api.subject_type_authorization?.user?.policy, 'require_client_grant');
    expect("the API's client access", api.subject_type_authorization?.client?.policy, 'require_client_grant');
    expect("the API's role setting, enforce_policies,", api.enforce_policies ?? false, false);
    expect("the API's token dialect", api.token_dialect, 'rfc9068_profile');
    expect("the API's signing algorithm", api.signing_alg, 'RS256');
    expect("the API's token lifetime", api.token_lifetime, 3600);
    expect("the API's consent setting", api.skip_consent_for_verifiable_first_party_clients ?? false, config.auth0.allFirstPartyAppsAreMine);
    if (!same(api.scopes?.map((scope) => scope.value), [scopes.read, scopes.write])) differences.push("the API's scopes aren't the service's two");
  });

  await part('the grants', async () => {
    for (const audience of installed.audiences) {
      const wanted = [
        { ...apps.owner, subject: 'user', scopes: [scopes.read, scopes.write] },
        ...(apps.admin === undefined ? [] : [{ ...apps.admin, subject: 'user', scopes: [scopes.read, scopes.write] }]),
        { ...apps.script, subject: 'client', scopes: scriptScopes(config, scopes) },
        ...named.connected.map(({ address: at, clientId }) => ({
          who: `the client ${at}`, clientId, subject: 'user', scopes: [scopes.read, scopes.write],
          // Until the old API goes, a client may still have its grant there, and a new one never gets one.
          isOptional: audience !== address.audience,
        })),
      ];
      const grants = await auth0.grants(audience);
      for (const grant of grants) {
        const ours = wanted.find((w) => grant.client_id === w.clientId && (grant.subject_type ?? 'client') === w.subject);
        if (ours === undefined || grant.default_for) {
          strangers.push(`the grant ${grant.id} on ${audience}, for ${grant.default_for ?? grant.client_id ?? 'an unnamed app'}`);
          continue;
        }
        if (grant.allow_all_scopes === true || !same(grant.scope, ours.scopes)) differences.push(`${ours.who} has other scopes than it is given`);
      }
      for (const w of wanted) {
        const matching = grants.filter((g) => g.client_id === w.clientId);
        if ('isOptional' in w && matching.length > 1) differences.push(`${w.who} has ${matching.length} grants on ${audience}`);
        if ('isOptional' in w && w.isOptional) continue;
        if (!grants.some((g) => g.client_id === w.clientId && (g.subject_type ?? 'client') === w.subject)) differences.push(`${w.who} has no grant on ${audience}`);
      }
    }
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
    if (apps.admin === undefined && clients.some((client) => client.name === names.adminApp)) {
      differences.push(`the admin UI is off, and its app ${names.adminApp} is still there`);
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
      if (settings !== undefined && skipsConfirmation(settings) && returnsToLoopback(client.callbacks)) differences.push(`the client ${at} may return to a loopback address, and ${CONFIRMATION_IS_OFF}`);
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
    for (const app of [apps.owner, apps.script, apps.admin]) {
      if (app === undefined) continue;
      const problems = appProblems(app, clients, connections);
      differences.push(...problems.differences);
      waysIn.push(...problems.waysIn);
    }
    otherGoogleConnections.push(...connections.filter((c) => !isGoogleSignIn(c) && /^google-/.test(c.strategy)).map((c) => `${c.name}, of the kind ${c.strategy}, ${c.id}`));
    const google = connections.find(isGoogleSignIn);
    if (google === undefined) return void differences.push('the tenant has no Google sign-in');
    for (const { shown, problem } of appsOnGoogle(google, clients, config, names.service)) {
      openTo.push(shown);
      if (problem !== undefined) differences.push(problem);
    }
    const { options } = await auth0.connection(google.id);
    differences.push(...googleOptionProblems(options, config.auth0.googleClientId));
  });

  for (const trigger of ['post-login', 'credentials-exchange'] as const) {
    await part(`the Actions bound to ${trigger}`, async () => {
      let ours = 0;
      for (const { action } of await auth0.bindings(trigger)) {
        if (action.id === actionIds[trigger]) ours++;
        else if (Object.values(actionIds).includes(action.id)) differences.push(`the stub's other Action is bound to ${trigger}`);
        else running('the Action', action.id, action.name);
      }
      if (ours !== 1) differences.push(`the stub's Action is bound to ${trigger} ${ours} times and not once`);
    });
    const name = trigger === 'post-login' ? names.postLogin : names.credentialsExchange;
    await part(`the Action ${name}`, async () => {
      const action = await auth0.action(actionIds[trigger]);
      if (action === undefined) differences.push(`the Action ${name} isn't there`);
      else differences.push(...stubProblems(action, trigger, stub, apps.admin !== undefined).map((problem) => `the Action ${name}: ${problem}`));
    });
  }
  await part('the Rules', async () => {
    for (const rule of await auth0.enabledRules()) running('the Rule', rule.id, rule.name);
  });
  let hooksAllowed = true;
  await part('the Hooks', async () => {
    const hooks = await auth0.enabledHooks();
    hooksAllowed = hooks !== undefined;
    for (const hook of hooks ?? []) running('the Hook', hook.id, hook.name);
  });
  return { differences, strangers, waysIn, unread, firstPartyApps, thirdPartyApps, appCount, openToThirdParties, appsOnGoogle: openTo, otherGoogleConnections, hooksAllowed, knownItems: [...known.values()] };
}

function stubProblems(action: Auth0Action, trigger: Trigger, stub: Stub, toldTheAdminApp: boolean): string[] {
  const { version, secrets } = STUB_ACTIONS[trigger];
  const wanted = trigger === 'post-login' && toldTheAdminApp ? [...secrets, ...STUB_ADMIN_SECRETS] : secrets;
  const problems: string[] = [];
  if (action.code !== stub.code || action.deployed_version?.code !== stub.code) problems.push("its code isn't the stub's file");
  if (action.runtime !== STUB_RUNTIME || action.deployed_version?.runtime !== STUB_RUNTIME) problems.push(`its runtime isn't ${STUB_RUNTIME}`);
  const triggers = action.supported_triggers ?? [];
  if (triggers.length !== 1 || triggers[0]!.id !== trigger || triggers[0]!.version !== version) problems.push(`its trigger isn't ${trigger} ${version}`);
  if (action.all_changes_deployed !== true) problems.push('it has changes that are not deployed');
  if ((action.dependencies ?? []).length > 0) problems.push('it has dependencies');
  if (!same(action.secrets?.map((secret) => secret.name), wanted)) problems.push("its secrets aren't the ones its handler needs");
  return problems;
}
