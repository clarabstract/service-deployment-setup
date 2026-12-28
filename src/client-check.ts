import { takeAccessAway } from './auth0/client-access.ts';
import { readConnections } from './auth0/connections.ts';
import { CONFIRMATION_IS_OFF, clientProblems, returnHosts, returnsToLoopback, skipsConfirmation } from './auth0/named-clients.ts';
import type { LastApply } from './apply/last-apply.ts';
import { isClientGrant } from './apply/named-clients.ts';
import { auth0Management, readAuth0Credentials } from './apply/vendors.ts';
import { readConfig, type Config } from './config.ts';
import { readSavedState } from './infrastructure/saved-state.ts';
import { stepText, wrap } from './layout.ts';
import type { Report } from './report.ts';
import type { Secrets } from './secrets.ts';
import { EXIT, badInput, checkFailed, type ExitCode } from './setup-error.ts';
import { StateDir } from './state-dir.ts';
import type { Choice, World } from './world.ts';

const AGREEMENT_WITHIN_MS = 60_000;
const NOTHING_CHANGED = 'Nothing else was changed: the client stays unproven and keeps its access.';

/** What of the config the address, the tenant and the owner follow from. */
const dependsOn = ({ service, google, auth0, owner }: Config): string =>
  JSON.stringify([service.name, service.customDomain, google.project, google.region, auth0.domain, owner.googleAccountId, owner.userId, owner.householdId]);

/**
 * `confirm-client`: the check of one named client, which needs the owner at a browser.
 *
 * @spec(framework-runtime:requirements.deploy.connects-by-address)
 * @spec(framework-runtime:requirements.deploy.only-intended-callers)
 */
export async function confirmClient(file: string, client: string, world: World, report: Report, secrets: Secrets): Promise<ExitCode> {
  const config = readConfig(file);
  if (!config.service.namedClients.includes(client)) throw badInput(`service.named-clients doesn't name ${client}.`);
  const credentials = readAuth0Credentials(world.environment, secrets);
  const state = new StateDir(config.stateDir);
  report.start();
  const unlock = state.lock();
  try {
    return await check(config, state, client, world, report, (await auth0Management(world, secrets, config, credentials)).management);
  } finally {
    unlock();
  }
}

type Auth0 = Awaited<ReturnType<typeof auth0Management>>['management'];

async function check(config: Config, state: StateDir, client: string, world: World, report: Report, auth0: Auth0): Promise<ExitCode> {
  const last = state.lastApply<LastApply>();
  const record = state.client(client);
  if (record !== undefined && record.mustBeAccepted !== null) {
    throw badInput(`${client} must be accepted: ${record.mustBeAccepted}. Run apply with --accept-client ${client} first. An apply without it takes away any access the client has left.`);
  }
  const isForThis = last !== undefined && dependsOn(last.config) === dependsOn(config);
  // A failed check may only be of a client the last apply names: that is what shows it, if the client's record is lost.
  if (!isForThis || !(last.config.service.namedClients ?? []).includes(client)) {
    const mayHaveAccess = record?.state === 'unproven' || record?.state === 'proven';
    throw badInput(
      (isForThis
        ? `The last apply that passed every check it can make without calling the service didn't name ${client}. Run apply first.`
        : 'No apply for this config, as it is now, has passed every check it can make without calling the service since one last found a way in for a stranger. Run apply first.') +
        (mayHaveAccess ? ' The client may have access here already. To take it away, stop naming it in the config and run apply.' : ''),
    );
  }
  if (record === undefined || record.clientId === null || record.description === null) throw badInput(`No apply has given ${client} access yet. Run apply first.`);
  const { address, scopes } = last;
  const { clientId, description } = record;

  const [found, grants, settings, connections] = await Promise.all([auth0.client(clientId), auth0.grants(address.audience), auth0.settings(), readConnections(auth0)]);
  const problems = found === undefined ? ["it isn't in the Auth0 tenant"] : clientProblems(found, client, description);
  const its = grants.filter((grant) => grant.client_id === clientId);
  if (its.length !== 1 || !isClientGrant(its[0]!, clientId, scopes)) problems.push(`it doesn't have the grant on ${address.audience} that the setup makes`);
  const mayReturnToLoopback = returnsToLoopback([...description.callbacks, ...(found?.callbacks ?? [])]);
  if (mayReturnToLoopback && skipsConfirmation(settings)) problems.push(CONFIRMATION_IS_OFF);
  for (const { name } of connections.filter((c) => c.clients.includes(clientId))) problems.push(`it is enabled by name on the connection ${name}`);
  if (problems.length > 0) throw badInput(`${client} can't be checked yet:\n${problems.map((p) => `- ${p}`).join('\n')}\nRun apply first, which puts right what it can and says what to do about the rest.`);
  if (record.state === 'proven') {
    report.line(`Nobody has to do anything: ${client} is proven already, since ${record.date}, and Auth0 still has it as it was.`);
    return EXIT.ok;
  }
  const status = await world.fetch(`${address.origin}/`, { redirect: 'manual', signal: AbortSignal.timeout(65_000) }).then(
    async (response) => {
      await response.arrayBuffer();
      return response.status;
    },
    () => 0,
  );
  if (status !== 401) {
    throw badInput(
      `The service doesn't answer at ${address.origin} as it should: ${status === 0 ? 'no answer' : `HTTP ${status}`}, and not its 401. ` +
        "It may be closed, or its own domain may not answer yet. Run apply first.",
    );
  }

  const ownerId = last.ownerAuth0UserId;
  const own = () => auth0.agreements(clientId, { audience: address.audience, userId: ownerId });
  report.line(
    wrap(
      `This check ends your own sign-in to this service through ${client}, if you have one, because Auth0 shows its page only to someone who hasn't agreed yet. ` +
        "Nobody else's sign-in ends, and none of your others.",
    ),
  );
  if (world.stop.aborted) throw stopped();
  await endOwn(own, (id) => auth0.deleteAgreement(id), world);

  const hosts = returnHosts(description);
  const steps = mayReturnToLoopback ? 2 : 1;
  const ask = async <T extends string>(question: string, notYet: string, results: readonly Choice<T>[], failing: readonly T[]): Promise<T> => {
    for (;;) {
      const picked = await world.choose<T | 'not yet'>(question, [{ value: 'not yet', name: notYet }, ...results]);
      if (world.stop.aborted) throw stopped();
      if (picked === undefined) throw checkFailed(`Nobody answered, so the check of ${client} hasn't passed. ${NOTHING_CHANGED}`);
      if (picked === 'not yet') continue;
      if (!failing.includes(picked) || (await isSure(picked, results))) return picked;
    }
  };
  /** An answer that takes the client's access away is asked once more. Only taking it back undoes it. */
  const isSure = async <T extends string>(picked: T, results: readonly Choice<T>[]): Promise<boolean> => {
    const sure = await world.choose(`That fails the check and takes the client's access away. You picked: ${results.find(({ value }) => value === picked)!.name}. Is that right?`, [
      { value: 'back', name: 'No, go back to the question' },
      { value: 'sure', name: 'Yes, that is what happened' },
    ]);
    if (world.stop.aborted) throw stopped();
    return sure !== 'back';
  };
  const fail = (why: string) => failed(why, { config, state, client, world, report, auth0 }, last);

  report.line(stepText(`Step 1 of ${steps}: agree to the client`, [
    `In the client, remove this service if it is there. Reconnecting isn't enough, since it may not go to Auth0.`,
    'Add the service again, with the address below as its MCP address, and sign in with your own Google account.',
    `Auth0 then shows a page that asks you to agree. See which host it says the client returns to. It has to be ${hosts.join(' or ')}.`,
    "DON'T AGREE if it is another host. If it is the right one, agree.",
  ], address.audience));
  for (;;) {
    const page = await ask('What did the page show that asked you to agree?', 'Not done yet: ask me again', [
      { value: 'right host', name: `It said that the client returns to ${hosts.join(' or ')}, and I agreed` },
      { value: 'other host', name: 'It gave ANOTHER HOST' },
      { value: 'no page', name: 'NO SUCH PAGE CAME, and the client is signed in' },
    ], ['other host']);
    if (page === 'other host') return fail("Auth0's page gave another host than the client's description");
    report.doing('Looking for your new agreement in Auth0.');
    if (!(await agreed(own, world))) {
      report.line(`Auth0 has no new agreement of yours to ${client} for this service, so you haven't signed in here through it, and that is no result yet. Do the step again, with the address ${address.audience}.`);
      continue;
    }
    if (page === 'right host') break;
    const sure = await isSure<string>(page, [{ value: page, name: "No page asked me to agree, and the client is signed in" }]);
    if (sure) return fail('Auth0 let the client in without asking the owner to agree');
  }
  report.line(`Check: Auth0's page asks before ${client} gets in, and names where it returns to: passed`);

  if (mayReturnToLoopback) {
    const showStep = (): void => report.line(stepText(`Step 2 of ${steps}: Auth0 asks again when you have agreed already`, [
      'Right away, and in the same browser, remove the service from the client and add it once more, with the same address.',
      "You have agreed already, so Auth0 shouldn't ask that again. It has to ask you to confirm the sign-in all the same, because the client returns to this computer.",
      'See which page comes, if any.',
    ], address.audience));
    showStep();
    for (;;) {
      const second = await ask('What happened?', 'Not done yet: ask me again', [
        { value: 'asked', name: 'Auth0 asked me to confirm the sign-in' },
        { value: 'straight back', name: 'A browser opened and went STRAIGHT BACK to the client, with no page to act on' },
        { value: 'other page', name: "Another page came first, such as the sign-in page or Google's list of accounts, and no confirmation after it" },
        { value: 'no browser', name: 'No browser opened' },
      ], ['straight back']);
      if (second === 'asked') break;
      if (second === 'straight back') return fail('Auth0 sent a sign-in to a loopback address with no confirmation');
      report.line('That is no result yet. Do the step once more.');
      showStep();
    }
    report.line(`Check: Auth0 asks to confirm each sign-in that returns to a loopback address: passed`);
  }

  state.writeClient({ ...record, state: 'proven', date: new Date(world.now()).toISOString() });
  report.line(`Every part passed. ${client} is proven.`);
  return EXIT.ok;
}

const stopped = () => checkFailed(`Stopped before the client check ended. ${NOTHING_CHANGED}`);

/** Deletes the owner's own agreement by its ID, and reads back that it is gone. */
async function endOwn(own: () => Promise<readonly { readonly id: string }[]>, remove: (id: string) => Promise<void>, world: World): Promise<void> {
  const until = world.now() + AGREEMENT_WITHIN_MS;
  try {
    for (const { id } of await own()) await remove(id);
    while ((await own()).length > 0) {
      if (world.now() >= until) throw new Error('Auth0 still lists it after a minute');
      if (world.stop.aborted) throw stopped();
      await world.sleep(3000);
    }
  } catch (error) {
    if (world.stop.aborted) throw stopped();
    throw checkFailed(`Your own agreement to the client couldn't be deleted, so there is nothing to check: ${error instanceof Error ? error.message : 'unknown error'}. ${NOTHING_CHANGED}`);
  }
}

async function agreed(own: () => Promise<readonly unknown[]>, world: World): Promise<boolean> {
  const until = world.now() + AGREEMENT_WITHIN_MS;
  for (;;) {
    if ((await own()).length > 0) return true;
    if (world.now() >= until) return false;
    if (world.stop.aborted) throw stopped();
    await world.sleep(3000);
  }
}

interface Failing {
  readonly config: Config;
  readonly state: StateDir;
  readonly client: string;
  readonly world: World;
  readonly report: Report;
  readonly auth0: Auth0;
}

/** Records the failure first, so that no `apply` gives the client its access back, and then takes the access away. */
async function failed(why: string, { state, client, world, report, auth0 }: Failing, last: LastApply): Promise<never> {
  const record = state.client(client)!;
  const clientId = record.clientId!;
  const date = new Date(world.now()).toISOString();
  state.writeClient({ ...record, mustBeAccepted: `it failed confirm-client on ${date}: ${why}` });
  // While an apply with --new-api hasn't finished, the old API is there too.
  const audiences = [...new Set([last.address.audience, ...readSavedState(state.stateFile('auth0')).keys('auth0_resource_server.service')])];
  const lines = [`${client} FAILED: ${why}.`];
  try {
    await takeAccessAway(auth0, clientId, audiences, world);
    report.line(`Took the access of the client ${client} away. An access token it already has works until it ends, an hour at most.`);
    lines.push(`It has no access here any more, and gets none until an apply is given --accept-client ${client}.`);
  } catch (error) {
    lines.push(`THE CLIENT STILL HAS ACCESS: it couldn't be taken away (${error instanceof Error ? error.message : 'unknown error'}). Run apply now, which takes it away.`);
  }
  try {
    const elsewhere = [...new Set((await auth0.grantsOf(clientId)).map((grant) => grant.audience))].filter((audience) => !audiences.includes(audience));
    if (elsewhere.length > 0) {
      const names = new Map((await auth0.apis()).map((api) => [api.identifier, api.name]));
      lines.push(`Check it for these other APIs in the tenant too, which have a grant for it and where nothing was changed:${elsewhere.map((a) => `\n- ${names.get(a) ?? a} (${a})`).join('')}`);
    }
  } catch {
    lines.push("Which other APIs in the tenant have a grant for it couldn't be read. See the app in Auth0, and check it there too.");
  }
  throw checkFailed(lines.join('\n'));
}
