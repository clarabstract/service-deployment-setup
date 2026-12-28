import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { CHAT_APP, adminPage } from './auth0/apps.ts';
import { GOOGLE_SIGN_IN } from './auth0/connections.ts';
import { TRY_AGAIN, readActionPackage } from './auth0/membership-action.ts';
import { claimsIn, decodeToken, memberIn } from './auth0/token-claims.ts';
import { callService, shownAnswer } from './apply/outside-check.ts';
import { signInSubject, type LastApply } from './apply/last-apply.ts';
import { PublicAccess, openToAStranger } from './apply/public-access.ts';
import { auth0SignIn, googleCloud } from './apply/vendors.ts';
import { SIGN_IN_CALLBACK, SIGN_IN_PORT, readConfig } from './config.ts';
import { stepText, wrap } from './layout.ts';
import type { Report } from './report.ts';
import type { Secrets } from './secrets.ts';
import { ServiceTokenCheck, tokenCheckValues } from './service-code/token-check.ts';
import { EXIT, SetupError, badInput, checkFailed, type ExitCode } from './setup-error.ts';
import { StateDir } from './state-dir.ts';
import { shownReason } from './vendors/auth0.ts';
import { CLOSED } from './vendors/google.ts';
import type { Choice, World } from './world.ts';

const WAIT_MS = 10 * 60_000;
const AUTH0_DASHBOARD = 'https://manage.auth0.com/';
const STOPPED = 'Stopped before the sign-in check ended.';
const NEEDS_TOKEN =
  'An earlier sign-in check failed, so the service has to stay closed until this one passes, and only this command opens it. It needs a ' +
  "GOOGLE_OAUTH_ACCESS_TOKEN that works for that, and there isn't one. Set a new one and run it again. Until then the service may be open: an apply closes it.";

/**
 * `confirm-sign-in`: the one check that needs a person at a browser.
 *
 * @spec(framework-runtime:requirements.deploy.only-intended-callers)
 */
export async function confirmSignIn(file: string, world: World, report: Report, secrets: Secrets): Promise<ExitCode> {
  const config = readConfig(file);
  const state = new StateDir(config.stateDir);
  const last = state.lastApply<LastApply>();
  if (last === undefined || JSON.stringify(last.config) !== JSON.stringify(config) || last.actionHash !== readActionPackage().hash) {
    throw badInput('No apply for this config, as it is now, has passed every check it can make without calling the service. Run apply first.');
  }
  const { address, scopes, chatClientId, adminClientId, ownerAuth0UserId: ownerId } = last;
  const subject = signInSubject(last);
  if (state.isProvenFor(subject)) {
    report.signIn(true);
    report.line('Nobody has to sign in: nothing that the check depends on has changed since it passed.');
    return EXIT.ok;
  }
  const tokenCheck = new ServiceTokenCheck(config.service.folder, tokenCheckValues(address), world.environment);
  await tokenCheck.prepare();

  const googleToken = world.environment['GOOGLE_OAUTH_ACCESS_TOKEN'];
  if (googleToken) secrets.add(googleToken);
  report.signIn(false);
  const google = googleToken ? googleCloud(world, secrets, config.google.project, googleToken) : undefined;
  // Then the service has to be closed, and only this check opens it again.
  const failedBefore = state.standingFailure();
  let isClosed = false;
  let wasOpen = false;
  if (google === undefined) {
    if (failedBefore !== undefined) throw badInput(NEEDS_TOKEN);
    report.line("WARNING: GOOGLE_OAUTH_ACCESS_TOKEN isn't set. If a stranger gets in, this command can't close the service, and you would have to.");
  } else {
    try {
      // In a region the service is leaving, a move closes it for good.
      isClosed = (await google.service(config.google.region, last.serviceName))?.ingress === CLOSED;
      // Open only for the checks of an apply that was cut short isn't open: that apply never passed.
      wasOpen = !isClosed && !state.openedForChecks;
    } catch {
      if (failedBefore !== undefined) throw badInput(NEEDS_TOKEN);
      report.line(
        "WARNING: GOOGLE_OAUTH_ACCESS_TOKEN doesn't work: this command couldn't read the service in Cloud Run with it. If a stranger gets in, it can't " +
          'close the service either, and you would have to. Stop here and set a new one if you can.',
      );
    }
  }
  if (isClosed && failedBefore === undefined && adminClientId !== null) {
    throw badInput("The service is closed to the internet, so nobody can reach the admin page, and it wasn't a sign-in check that closed it. Run apply first, which opens it once its checks pass.");
  }
  const access = google && new PublicAccess(google, last.serviceName, last.regions, report);
  /** Neither the owner nor anybody else gets a token for the membership service through the chat and script app. */
  const isMembership = chatClientId === null;
  const steps = isMembership ? 5 : adminClientId === null ? 3 : 7;
  report.line(
    `\n${wrap(
      `There are ${steps} steps. You need the owner's Google account, and a second Google account that you have let into nothing. Each page opens in your browser by itself if it can.`,
    )}${isMembership ? '' : `\n\n${wrap(
      "NOTE: at the end, the refresh token of this check is revoked. If the Auth0 tenant's setting Refresh Token Revocation Deletes Grant is on, that also " +
        "ends the owner's other refresh tokens for this app and audience, such as a working chat sign-in.",
    )}`}`,
  );

  const signIn = auth0SignIn(world, secrets, config.auth0.domain);
  const unlock = state.lock();
  let refreshToken: string | undefined;
  let step = 0;
  const showAgain = (title: string, todo: readonly string[], address?: string): void =>
    report.line(stepText(`Step ${step} of ${steps}: ${title}`, todo, address));
  const showStep = (title: string, todo: readonly string[], address?: string): void => {
    step++;
    showAgain(title, todo, address);
  };
  const showPage = async (page: string, inPrivate: boolean): Promise<void> => {
    if (!(await world.openPage(page, inPrivate))) report.line(`Open the address yourself${inPrivate ? ', in a private window' : ''}. It couldn't be opened from here.`);
  };
  /** Asks until the owner picks a result. The first choice is never one, so that a stray Enter decides nothing. Gives undefined when nobody answers. */
  const askResult = async <T extends string>(question: string, notYet: string, results: readonly Choice<T>[], whenNotYet?: () => Promise<void>): Promise<T | undefined> => {
    for (;;) {
      const picked = await world.choose<T | 'not yet'>(question, [{ value: 'not yet', name: notYet }, ...results]);
      if (world.stop.aborted) throw checkFailed(STOPPED);
      if (picked !== 'not yet') return picked;
      await whenNotYet?.();
    }
  };
  /** One sign-in at the browser, up to its token, a refusal, or that the owner picks that a page kept them from an answer. */
  const oneSignIn = async (title: string, todo: readonly string[], inPrivate: boolean, scope: string, pageThatHeldThem: string): Promise<SignInResult> => {
    const verifier = secrets.add(randomBytes(32).toString('base64url'));
    const expected = randomBytes(32).toString('base64url');
    const query = new URLSearchParams({
      response_type: 'code', client_id: chatClientId!, redirect_uri: SIGN_IN_CALLBACK, audience: address.audience, scope,
      connection: GOOGLE_SIGN_IN, prompt: 'login', state: expected, code_challenge_method: 'S256',
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    });
    const page = `https://${config.auth0.domain}/authorize?${query}`;
    const came = await waitForAnswer(expected, world.stop, async (noLongerAsked) => {
      showAgain(title, todo, page);
      await showPage(page, inPrivate);
      for (;;) {
        const picked = await world.choose('Waiting for the sign-in. Pick only if no sign-in comes back here:', [
          { value: 'not yet', name: 'Not done yet: open the page again' }, { value: 'held', name: pageThatHeldThem },
        ], noLongerAsked);
        if (picked !== 'not yet' || noLongerAsked.aborted) return picked === 'held';
        await showPage(page, inPrivate);
      }
    });
    if (came.kind !== 'code') return came;
    const answer = await signIn.token({
      grant_type: 'authorization_code', client_id: chatClientId!, code: secrets.add(came.code), code_verifier: verifier, redirect_uri: SIGN_IN_CALLBACK,
    });
    // Kept before anything can fail, so that it is always revoked.
    refreshToken = answer.refreshToken ?? refreshToken;
    if (answer.accessToken === undefined) throw checkFailed(`Auth0 gave no token for that sign-in (HTTP ${answer.status} ${answer.error})${because(answer.reason)}.`);
    return { kind: 'token', accessToken: answer.accessToken };
  };
  /** Holds one of the owner's tokens to what it has to be, and gives whom it is for. */
  const mustBeOwner = async (what: string, token: string, before?: SignedInMember): Promise<SignedInMember> => {
    const verdict = await tokenCheck.check(token);
    if (verdict.kind === 'could not run') throw checkFailed(`The check of ${what} couldn't run: ${verdict.why}.`);
    if (verdict.kind === 'refused') throw checkFailed(`The service's own token check gives ${verdict.outcome} for ${what}.`);
    const { userId, tenantId } = verdict;
    const member = memberIn(decodeToken(token) ?? {}, address.namespace);
    const isEveryRole = (roles: readonly string[]): boolean => [...roles].sort().join(' ') === [...last.roles].sort().join(' ');
    const missing = [scopes.read, scopes.write, scopes.admin].filter((scope) => !verdict.scopes.includes(scope));
    const isWanted = (found: string, inConfig: string | undefined, earlier: string | undefined): boolean =>
      (inConfig === undefined || found === inConfig) && (earlier === undefined || found === earlier);
    const problems = [
      ...(isWanted(userId, config.owner.userId, before?.userId) ? [] : [before === undefined ? "the user isn't owner.user-id" : 'the user is another than in the first token']),
      ...(isWanted(tenantId, config.owner.householdId, before?.tenantId) ? [] : [before === undefined ? "the tenant isn't owner.household-id" : 'the tenant is another than in the first token']),
      ...(isEveryRole(verdict.roles) ? [] : ['the roles are not exactly the ones the service declares. Make yourself an admin of this service in the membership service']),
      ...(missing.length === 0 ? [] : [`it lacks the scope ${missing.join(' and ')}`]),
      ...(Array.isArray(member)
        ? member
        : member.userId === userId && member.tenantId === tenantId && isEveryRole(member.roles) ? [] : ["its claims don't say what the token check finds"]),
    ];
    if (problems.length > 0) throw checkFailed(`${what} isn't as it has to be: ${problems.join('; ')}.`);
    report.line(`Check: ${what}: passed`);
    return { userId, tenantId };
  };
  const strangerGotIn = async (found: string): Promise<never> => {
    state.writeFailedSignIn({ date: new Date(world.now()).toISOString(), found, serviceWasOpen: wasOpen });
    const open = access !== undefined ? await access.close() : openToAStranger(last.serviceName, last.regions);
    opened = false;
    throw checkFailed(
      `A STRANGER GETS IN: ${found}. ${open ?? "The service is closed to the internet."} ` +
        `It stays closed until you have put the cause right and confirm-sign-in passes${state.standingFailure()?.serviceWasOpen ? '' : ', and then apply'}.`,
    );
  };

  /** Whether this check has opened the service, and so has to close it unless every part passes. */
  let opened = false;
  const openAgain = async (): Promise<void> => {
    if (failedBefore === undefined || opened) return;
    if (world.stop.aborted) throw checkFailed(STOPPED);
    // Before the call, which can fail after Google has done it.
    opened = true;
    try {
      await access!.open(config.google.region);
    } catch (error) {
      const next = state.standingFailure() === undefined ? 'Every part of the check passed, so an apply opens it.' : "So the check couldn't go on.";
      throw checkFailed(`The service couldn't be opened to the internet: ${error instanceof Error ? error.message : String(error)}\n${next}`);
    }
  };

  let secondSignedIn = false;
  /** The parts at the admin page, where what the owner sees and types is the result. */
  const tryAdminPage = async (): Promise<void> => {
    const page = adminPage(address);
    const openInPrivate = (): Promise<void> => showPage(page, true);

    showStep('the admin page refuses the second account', [
      ...(isMembership
        ? ['The admin page opens in a private window.', "Sign in there with a second Google account, that ISN'T the owner's and that you have let into nothing. Type no code."]
        : [
            'Leave the private window of step 2 open. The admin page opens beside it, as a private tab or window. If you open it yourself, use that private window.',
            'Sign in there with the second account again. Type no code.',
          ]),
      'See whether the account is refused, by the page or by Auth0, or the page shows it the service. Leave that window open.',
    ], page);
    secondSignedIn = true;
    await openInPrivate();
    const askSecond = (): Promise<'refused' | 'let in' | undefined> => askResult('What did the admin page do?', 'Not done yet: open the page again', [
      { value: 'refused', name: 'The second account was refused, or asked for an invite code' },
      { value: 'let in', name: 'It LET THE SECOND ACCOUNT IN and showed it the service' },
    ], openInPrivate);
    let second = await askSecond();
    while (second === 'let in') {
      const sure = await world.choose('That closes the service to the internet. Did the page really let the second account in?', [
        { value: 'back', name: 'No, go back to the question' },
        { value: 'let in', name: 'Yes, it let the second account in' },
      ]);
      // Only taking it back counts as that. Without an answer, what they said stands.
      if (sure !== 'back') break;
      second = await askSecond();
    }
    if (second === 'let in') await strangerGotIn('the admin page lets a second login in');
    if (second !== 'refused') throw checkFailed("You didn't say that the admin page refused the second login, so the check hasn't passed.");
    report.line('Check: the admin page refuses a second login: passed');

    showStep('the admin page lets the owner in', [
      'Close EVERY private window.',
      'Pick the first choice below, which opens the admin page in a new private window.',
      "Sign in there with the owner's account.",
      "See whether the page offers the service's operations, and among them one that needs the admin scope, if the service has one.",
    ], page);
    const shown = await askResult("Does the page offer the owner the service's operations?", 'Every private window is closed: open the page in a new one', [
      { value: 'shown', name: 'Yes, it offers them' },
      { value: 'not shown', name: 'No, it refuses the owner, or operations are missing' },
    ], openInPrivate);
    if (shown !== 'shown') throw checkFailed("You didn't say that the admin page shows the owner the service's operations, so the check hasn't passed.");
    report.line('Check: the admin page lets the owner in: passed');

    showStep('signing out on the admin page', [
      'In that same private window, press sign out on the page.',
      'The tab has to come back to the admin page by itself. The page has to say that you are signed out, and not that you may still be known in this browser.',
      "Press sign in. It has to stop at Auth0's sign-in page, the one that offers Google. Don't go on to Google yet.",
    ]);
    const out = await askResult('Did all of that happen?', 'Not done yet: ask me again', [
      { value: 'signed out', name: 'Yes, all of it' },
      { value: 'not signed out', name: 'No, or Auth0 showed an error page' },
    ]);
    if (out === undefined) throw checkFailed("You didn't say whether signing out on the admin page works, so the check hasn't passed.");
    if (out !== 'signed out') {
      throw checkFailed(
        `Signing out on the admin page doesn't work: Auth0 refused the way back to ${page}, or it still remembers the browser. So the check hasn't passed. ` +
          'Nobody else gets in through this.',
      );
    }
    report.line('Check: signing out on the admin page ends the sign-in: passed');

    showStep('Google asks which account to use', ["Go on to Google from Auth0's sign-in page.", 'See whether Google shows the accounts to choose from, or goes straight on.']);
    const choice = await askResult('What did Google do?', 'Not done yet: ask me again', [
      { value: 'asked', name: 'It showed the accounts to choose from' },
      { value: 'not asked', name: 'It went straight on' },
    ]);
    if (choice === undefined) throw checkFailed('Nobody said whether Google asked which account to use.');
    if (choice === 'not asked') {
      report.line("WARNING: Google doesn't ask which account to use. Someone who picked the wrong one may not get to pick again. It lets nobody in.");
    }
  };

  /** The parts at the scripts' address, where a token is the result. Gives whom the owner's tokens are for. */
  const trySignIns = async (): Promise<SignedInMember> => {
    const three = [scopes.read, scopes.write, scopes.admin].join(' ');
    step++;
    const owner = await oneSignIn(
      'sign in as the owner',
      ["Sign in with the owner's Google account in the page that opens, also if the service offers other ways to sign in.", 'If a page asks you for an invite code, type none, and pick that below.'],
      false, `${three} offline_access`, 'A page asked me for an invite code',
    );
    if (owner.kind === 'held') {
      throw checkFailed(
        `You haven't let yourself in to ${last.serviceName} yet. The membership service has listed it since that try. On its admin page, let your own address in to ${last.serviceName}, as its admin. Then run confirm-sign-in again.`,
      );
    }
    if (owner.kind === 'denied') throw checkFailed(`Auth0 refused the owner's sign-in: ${owner.error}${because(owner.reason)}.`);
    const subjectFound = decodeToken(owner.accessToken)?.['sub'];
    if (subjectFound !== ownerId) {
      const numberOf = (user: unknown): string => (typeof user === 'string' ? /^google-oauth2\|(\d+)$/.exec(user)?.[1] : undefined) ?? 'not known';
      throw checkFailed(
        `Whoever signed in first isn't the owner that the membership Action's settings name. The owner's Google account number there is ${numberOf(ownerId)}, and the Google account that signed in ` +
          `is ${numberOf(subjectFound)}. If you signed in as yourself, the membership service's config may name someone else's account, which then gets in to it as the owner. Put it right there and run its apply.`,
      );
    }
    const member = await mustBeOwner("the owner's first token", owner.accessToken);
    if (refreshToken === undefined) throw checkFailed('Auth0 gave the owner no refresh token.');
    const refreshed = await signIn.token({ grant_type: 'refresh_token', client_id: chatClientId!, refresh_token: refreshToken });
    refreshToken = refreshed.refreshToken ?? refreshToken;
    if (refreshed.accessToken === undefined) throw checkFailed(`Auth0 didn't refresh the owner's token (HTTP ${refreshed.status} ${refreshed.error})${because(refreshed.reason)}.`);
    await mustBeOwner("the owner's refreshed token", refreshed.accessToken, member);
    if (isClosed || failedBefore !== undefined) {
      report.line("Check: the service lets the owner's first token in: not tried, since the service is closed to the internet");
    } else {
      const answer = await callService(world, address.origin, () => owner.accessToken);
      if (!answer.isLetIn) throw checkFailed(`The service didn't let the owner's first token in: ${shownAnswer(answer)}.`);
      report.line("Check: the service lets the owner's first token in: passed");
    }

    step++;
    let second: SignInResult;
    for (;;) {
      secondSignedIn = true;
      second = await oneSignIn(
        'sign in with the second account',
        [
          "Sign in with a second Google account that ISN'T the owner's, in the PRIVATE window that opens. It has to be one that you have let into nothing.",
          'If a page asks for an invite code, type none. If it can be skipped, skip it and go on.',
          ...(adminClientId === null ? [] : ['Leave that window open for the next step.']),
        ],
        true, three, 'A page asked for an invite code, or said the address has to be verified, and offered no way on without a code',
      );
      if (second.kind !== 'denied' || !second.reason.includes(TRY_AGAIN)) break;
      report.line(`Auth0 refused the second login: ${second.error}${because(second.reason)}. That is no result: the membership service couldn't be asked. Try again.`);
    }
    if (second.kind === 'held') report.line('Check: a second login gets no token, and is asked for an invite code or a verified address: passed');
    else if (second.kind === 'denied') {
      if (second.error !== 'access_denied') throw checkFailed(`Auth0 ended the second login with ${second.error}${because(second.reason)}, which isn't a refusal, so it proves nothing.`);
      report.line(`Check: a second login is refused by Auth0${because(second.reason)}: passed`);
    } else await mustBeNobody(second.accessToken);
    return member;
  };
  const mustBeNobody = async (token: string): Promise<void> => {
    const payload = decodeToken(token);
    if (payload?.['sub'] === ownerId) throw checkFailed("The second sign-in was the owner's own. It has to be another login.");
    const verdict = await tokenCheck.check(token);
    if (verdict.kind === 'caller') await strangerGotIn("the service's own token check lets a second login in");
    if (payload === undefined) throw checkFailed("The second login's token isn't a signed JWT.");
    if (claimsIn(payload, address.namespace).length > 0) await strangerGotIn("a second login's token holds a claim in the service's namespace");
    if (verdict.kind === 'could not run') throw checkFailed(`The check of the second login's token couldn't run: ${verdict.why}.`);
    // A token that the service refuses for what it holds is a member's all the same.
    if (verdict.kind === 'refused' && verdict.outcome !== 'unauthenticated') await strangerGotIn(`the service's own token check gives ${verdict.outcome} for a second login, and not unauthenticated`);
    const audiences = Array.isArray(payload['aud']) ? payload['aud'] : [payload['aud']];
    const problems = [
      ...(payload['iss'] === address.issuer ? [] : ["its issuer isn't the tenant"]),
      ...(audiences.includes(address.audience) ? [] : ["its audience isn't the service's"]),
      ...(typeof payload['exp'] === 'number' && payload['exp'] * 1000 > world.now() ? [] : ['it has expired']),
      ...(typeof payload['sub'] === 'string' && payload['sub'] !== '' ? [] : ['it has no subject']),
    ];
    if (problems.length > 0) throw checkFailed(`The second login's token proves nothing: ${problems.join('; ')}.`);
    report.line("Check: a second login's token holds no membership: passed");
  };

  try {
    if (failedBefore !== undefined) {
      const open = await access!.close();
      if (open !== undefined) throw checkFailed(open);
      report.line(`The service stays closed to the internet for now, because of the sign-in check of ${failedBefore.date}: ${failedBefore.found}.`);
    }
    const member = isMembership ? null : await trySignIns();
    if (adminClientId !== null) {
      await openAgain();
      await tryAdminPage();
    }
    const openDashboard = (): Promise<void> => showPage(AUTH0_DASHBOARD, false);
    // Before the question, so that one left open by a killed command counts as not confirmed too.
    state.removeSignIn();
    showStep('nothing links accounts automatically', [
      "In Auth0's dashboard, look through Actions, Triggers and Extensions.",
      'See that nothing there links the accounts of people by itself, such as by their email address. The membership Action links none.',
    ], AUTH0_DASHBOARD);
    await openDashboard();
    const linked = await askResult('Does anything on the tenant link accounts automatically?', "Not done yet: open Auth0's dashboard again", [
      { value: 'none', name: 'No, nothing does' },
      { value: 'some', name: 'Yes, or not sure' },
    ], openDashboard);
    if (linked !== 'none') throw checkFailed("You didn't confirm that nothing on the tenant links accounts automatically, so the check hasn't passed.");
    if (failedBefore !== undefined && !failedBefore.serviceWasOpen && opened) {
      const open = await access!.close();
      if (open !== undefined) throw checkFailed(open);
      opened = false;
    }
    // Until this is written, the failed check stands, and whatever runs next closes the service.
    state.writeSignIn({ date: new Date(world.now()).toISOString(), passedFor: subject, member });
    if (failedBefore?.serviceWasOpen) await openAgain();
  } catch (error) {
    // Before the clean-up, which can take a while.
    const stillOpen = opened ? await access!.close() : undefined;
    if (stillOpen !== undefined) throw new SetupError(EXIT.checkFailed, `${error instanceof Error ? error.message : String(error)}\n${stillOpen}`);
    throw error;
  } finally {
    if (secondSignedIn) {
      report.line(`The first private window still holds the second login's Auth0 session, if it is still open. Opening https://${config.auth0.domain}/v2/logout there ends it.`);
    }
    try {
      if (refreshToken !== undefined && !(await signIn.revoke(chatClientId!, refreshToken))) {
        report.line(
          `WARNING: the refresh token of this check couldn't be revoked. Do it in Auth0's dashboard: User Management, Users, the owner, ` +
            `Authorized Applications, revoke ${CHAT_APP.name}.`,
        );
      }
    } finally {
      unlock();
    }
  }

  report.line('Every part passed. Sign-in is proven.');
  if (opened) {
    report.line("The service is open again. The check from outside, which is part of apply, hasn't called it since it was closed, so run apply now.");
  } else if (isClosed || failedBefore !== undefined) {
    report.line('The service is still closed to the internet: something other than a sign-in may have closed it. Run apply now, which opens it once its checks pass.');
  }
  return EXIT.ok;
}

const because = (reason: string): string => (reason === '' ? '' : `: ${reason}`);

const same = (a: string, b: string): boolean => {
  const [x, y] = [Buffer.from(a), Buffer.from(b)];
  return x.length === y.length && timingSafeEqual(x, y);
};

type Came = { readonly kind: 'code'; readonly code: string } | { readonly kind: 'denied'; readonly error: string; readonly reason: string } | { readonly kind: 'held' };
type SignInResult = Exclude<Came, { kind: 'code' }> | { readonly kind: 'token'; readonly accessToken: string };
interface SignedInMember {
  readonly userId: string;
  readonly tenantId: string;
}

/**
 * Listens on 127.0.0.1 until Auth0 sends the browser back with this sign-in's
 * `state`, and no longer. Meanwhile `ask` can end the wait by giving true. An
 * answer that has come by then counts in its place.
 */
async function waitForAnswer(expected: string, stop: AbortSignal, ask: (noLongerAsked: AbortSignal) => Promise<boolean>): Promise<Came> {
  let arrived: Came | undefined;
  const { promise, resolve, reject } = Promise.withResolvers<Came>();
  // It may fail while nothing waits for it yet.
  promise.catch(() => undefined);
  const server: Server = createServer((request, response) => {
    const say = (status: number, text: string): void => {
      response.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', connection: 'close', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' });
      response.end(text);
    };
    const arrive = (came: Came): void => resolve((arrived ??= came));
    const url = new URL(request.url ?? '/', SIGN_IN_CALLBACK);
    if (request.method !== 'GET' || url.pathname !== '/callback') return say(404, 'Nothing is here.');
    // Another page may send the browser here too; only this sign-in's own answer counts.
    if (!same(url.searchParams.get('state') ?? '', expected)) return say(400, "This isn't the sign-in that is being waited for.");
    const code = url.searchParams.get('code');
    if (code === null || code === '') {
      const error = /^[a-z_]{1,60}$/.exec(url.searchParams.get('error') ?? '')?.[0] ?? 'no reason given';
      say(200, 'Auth0 refused the sign-in. Go back to the terminal.');
      return arrive({ kind: 'denied', error, reason: shownReason(url.searchParams.get('error_description')) });
    }
    say(200, 'Signed in. Go back to the terminal.');
    arrive({ kind: 'code', code });
  });
  const stopped = (): void => reject(checkFailed(STOPPED));
  const noLongerAsked = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  let asking: Promise<boolean> | undefined;
  stop.addEventListener('abort', stopped);
  if (stop.aborted) stopped();
  try {
    await Promise.race([
      promise,
      new Promise<void>((listening, failed) => {
        server.once('error', (error: NodeJS.ErrnoException) => failed(checkFailed(`Port ${SIGN_IN_PORT} on 127.0.0.1 can't be had (${error.code}). Stop the program that uses it.`)));
        server.listen({ host: '127.0.0.1', port: SIGN_IN_PORT, exclusive: true }, listening);
      }),
    ]);
    timer = setTimeout(() => reject(checkFailed('Nobody signed in within 10 minutes.')), WAIT_MS);
    asking = ask(noLongerAsked.signal);
    // Without anybody to ask, only an answer ends the wait.
    const held = asking.then((isHeld) => (isHeld ? (arrived ?? { kind: 'held' as const }) : promise));
    return await Promise.race([promise, held]);
  } finally {
    clearTimeout(timer);
    stop.removeEventListener('abort', stopped);
    noLongerAsked.abort();
    // The question has to be gone from the terminal before the next one comes.
    await asking?.catch(() => undefined);
    server.close();
    server.closeIdleConnections();
  }
}
