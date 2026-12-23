import type { Address } from '../address.ts';
import type { Config } from '../config.ts';
import { redirectUrls, scriptScopes } from '../apply/wanted.ts';
import type { Names } from '../names.ts';
import type { ServiceDescription } from '../service-code/describe.ts';
import type { Auth0Action, Auth0Management, Trigger } from '../vendors/auth0.ts';
import { STUB_ACTIONS, STUB_RUNTIME, type Stub } from './stub.ts';

export interface Installed {
  readonly config: Config;
  readonly address: Address;
  readonly names: Names;
  readonly scopes: ServiceDescription['scopes'];
  readonly stub: Stub;
  /** The audience, and with --new-api the ones that go last. */
  readonly audiences: readonly string[];
  readonly proven: boolean;
  readonly ownerClientId: string;
  readonly scriptClientId: string;
  readonly actionIds: Readonly<Record<Trigger, string>>;
}

export interface ReadBack {
  /** Settings that differ from the contract's Writes. */
  readonly differences: readonly string[];
  /** Ways in that are neither the setup's nor named by the owner. */
  readonly strangers: readonly string[];
  /** What couldn't be read. */
  readonly unread: readonly string[];
  readonly firstPartyApps: readonly string[];
  /** False when Auth0 says that the tenant can't have Hooks. */
  readonly hooksAllowed: boolean;
  readonly knownItems: readonly string[];
}

const same = (a: readonly string[] | undefined, b: readonly string[]): boolean =>
  a !== undefined && a.length === b.length && [...a].sort().join('\n') === [...b].sort().join('\n');

/** Reads everything the contract's `Auth0 settings` names, and compares it with what the setup installs. */
export async function readAuth0Back(auth0: Auth0Management, installed: Installed): Promise<ReadBack> {
  const { config, address, names, scopes, stub, ownerClientId, scriptClientId, actionIds } = installed;
  const differences: string[] = [];
  const strangers: string[] = [];
  const unread: string[] = [];
  const firstPartyApps: string[] = [];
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

  await part('the tenant settings', async () => {
    const settings = await auth0.settings();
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
        { who: "the owner's app", clientId: ownerClientId, subject: 'user', scopes: [scopes.read, scopes.write] },
        { who: "the script's app", clientId: scriptClientId, subject: 'client', scopes: scriptScopes(config, scopes) },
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
        if (!grants.some((g) => g.client_id === w.clientId && (g.subject_type ?? 'client') === w.subject)) differences.push(`${w.who} has no grant on ${audience}`);
      }
    }
  });

  await part('the apps', async () => {
    const clients = await auth0.clients();
    for (const client of clients) if (client.is_first_party !== false) firstPartyApps.push(`${client.name}, ${client.client_id}`);
    const owner = clients.find((client) => client.client_id === ownerClientId);
    if (owner === undefined) differences.push("the owner's app isn't there");
    else {
      expect("the owner's app's kind", owner.app_type, 'native');
      expect("the owner's app's way to sign in with a secret", owner.token_endpoint_auth_method, 'none');
      if (!same(owner.grant_types, ['authorization_code', 'refresh_token'])) differences.push("the owner's app's grant types differ");
      if (!same(owner.callbacks, redirectUrls(config, installed.proven))) differences.push("the owner's app's redirect addresses differ");
      const refresh = owner.refresh_token ?? {};
      for (const [name, wanted] of Object.entries({
        rotation_type: 'rotating', expiration_type: 'expiring', leeway: 0, idle_token_lifetime: 1296000, token_lifetime: 2592000,
        infinite_idle_token_lifetime: false, infinite_token_lifetime: false,
      })) {
        expect(`the owner's app's refresh token setting ${name}`, refresh[name] ?? (typeof wanted === 'boolean' ? false : undefined), wanted);
      }
      if (Array.isArray(refresh['policies']) && refresh['policies'].length > 0) differences.push("the owner's app has a multi-resource refresh token policy");
    }
    const script = clients.find((client) => client.client_id === scriptClientId);
    if (script === undefined) differences.push("the script's app isn't there");
    else {
      if (!same(script.grant_types, ['client_credentials'])) differences.push("the script's app's grant types differ");
      if ((script.callbacks ?? []).length > 0) differences.push("the script's app has a redirect address");
      const policies = script.refresh_token?.['policies'];
      if (Array.isArray(policies) && policies.length > 0) differences.push("the script's app has a multi-resource refresh token policy");
    }
  });

  await part("the owner's connection", async () => {
    const connection = await auth0.connectionNamed(config.owner.connection);
    if (connection === undefined) return void differences.push(`there is no connection ${config.owner.connection}`);
    if (!(await auth0.connectionClients(connection.id)).includes(ownerClientId)) differences.push(`the owner's app isn't enabled on ${config.owner.connection}`);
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
      else differences.push(...stubProblems(action, trigger, stub).map((problem) => `the Action ${name}: ${problem}`));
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
  return { differences, strangers, unread, firstPartyApps, hooksAllowed, knownItems: [...known.values()] };
}

function stubProblems(action: Auth0Action, trigger: Trigger, stub: Stub): string[] {
  const { version, secrets } = STUB_ACTIONS[trigger];
  const problems: string[] = [];
  if (action.code !== stub.code || action.deployed_version?.code !== stub.code) problems.push("its code isn't the stub's file");
  if (action.runtime !== STUB_RUNTIME || action.deployed_version?.runtime !== STUB_RUNTIME) problems.push(`its runtime isn't ${STUB_RUNTIME}`);
  const triggers = action.supported_triggers ?? [];
  if (triggers.length !== 1 || triggers[0]!.id !== trigger || triggers[0]!.version !== version) problems.push(`its trigger isn't ${trigger} ${version}`);
  if (action.all_changes_deployed !== true) problems.push('it has changes that are not deployed');
  if ((action.dependencies ?? []).length > 0) problems.push('it has dependencies');
  if (!same(action.secrets?.map((secret) => secret.name), secrets)) problems.push("its secrets aren't the ones its handler needs");
  return problems;
}
