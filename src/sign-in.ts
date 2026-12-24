import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { adminPage } from './auth0/apps.ts';
import { GOOGLE_SIGN_IN } from './auth0/connections.ts';
import { claimsIn, decodeToken, membershipProblems } from './auth0/token-claims.ts';
import { readStub } from './auth0/stub.ts';
import { signInSubject, type LastApply } from './apply/last-apply.ts';
import { PublicAccess, openToAStranger } from './apply/public-access.ts';
import { auth0SignIn, googleCloud } from './apply/vendors.ts';
import { SIGN_IN_CALLBACK, SIGN_IN_PORT, ownerAuth0UserId, readConfig } from './config.ts';
import type { Report } from './report.ts';
import type { Secrets } from './secrets.ts';
import { ServiceTokenCheck, tokenCheckValues } from './service-code/token-check.ts';
import { EXIT, badInput, checkFailed, type ExitCode } from './setup-error.ts';
import { StateDir } from './state-dir.ts';
import { shownReason } from './vendors/auth0.ts';
import { CLOSED } from './vendors/google.ts';
import type { World } from './world.ts';

const WAIT_MS = 10 * 60_000;

/** `confirm-sign-in`: the one check that needs a person at a browser. */
export async function confirmSignIn(file: string, world: World, report: Report, secrets: Secrets): Promise<ExitCode> {
  const config = readConfig(file);
  const state = new StateDir(config.stateDir);
  const stub = readStub();
  const last = state.lastApply<LastApply>();
  if (last === undefined || JSON.stringify(last.config) !== JSON.stringify(config) || last.stubHash !== stub.hash) {
    throw badInput('No apply for this config, as it is now, has passed every check it can make without calling the service. Run apply first.');
  }
  const { address, scopes, ownerClientId, adminClientId } = last;
  const ownerId = ownerAuth0UserId(config);
  const subject = signInSubject(config, address, { ownerClientId, adminClientId }, last.roles, stub.hash);
  if (state.isProvenFor(subject)) {
    report.stub(true);
    report.line('Nobody has to sign in: nothing that the check depends on has changed since it passed.');
    return EXIT.ok;
  }
  if (!last.signInAddressIsRegistered) throw badInput(`The owner's app can't return to ${SIGN_IN_CALLBACK}. Run apply first, which adds it.`);
  const tokenCheck = new ServiceTokenCheck(config.service.folder, tokenCheckValues(address), world.environment);
  await tokenCheck.prepare();

  const googleToken = world.environment['GOOGLE_OAUTH_ACCESS_TOKEN'];
  if (googleToken) secrets.add(googleToken);
  report.stub(false);
  const google = googleToken ? googleCloud(world, secrets, config.google.project, googleToken) : undefined;
  let isClosed = state.standingFailure() !== undefined;
  if (google === undefined) {
    report.line("WARNING: GOOGLE_OAUTH_ACCESS_TOKEN isn't set. If a stranger gets in, this command can't close the service, and you would have to.");
  } else {
    try {
      for (const region of last.regions) isClosed = (await google.service(region, last.serviceName))?.ingress === CLOSED || isClosed;
    } catch {
      report.line(
        "WARNING: GOOGLE_OAUTH_ACCESS_TOKEN doesn't work: this command couldn't read the service in Cloud Run with it. If a stranger gets in, it can't " +
          'close the service either, and you would have to. Stop here and set a new one if you can.',
      );
    }
  }
  report.line(
    "NOTE: at the end, the refresh token of this check is revoked. If the Auth0 tenant's setting Refresh Token Revocation Deletes Grant is on, that also " +
      "ends the owner's other refresh tokens for this app and audience, such as a working chat sign-in.",
  );

  const signIn = auth0SignIn(world, secrets, config.auth0.domain);
  const unlock = state.lock();
  let refreshToken: string | undefined;
  /** One sign-in at the browser, up to its tokens. */
  const oneSignIn = async (who: string, scope: string) => {
    const verifier = secrets.add(randomBytes(32).toString('base64url'));
    const expected = randomBytes(32).toString('base64url');
    const query = new URLSearchParams({
      response_type: 'code', client_id: ownerClientId, redirect_uri: SIGN_IN_CALLBACK, audience: address.audience, scope,
      connection: GOOGLE_SIGN_IN, prompt: 'login', state: expected, code_challenge_method: 'S256',
      code_challenge: createHash('sha256').update(verifier).digest('base64url'),
    });
    const code = secrets.add(
      await waitForCode(expected, world.stop, () => report.line(`${who}\n\n  https://${config.auth0.domain}/authorize?${query}\n`)),
    );
    const answer = await signIn.token({
      grant_type: 'authorization_code', client_id: ownerClientId, code, code_verifier: verifier, redirect_uri: SIGN_IN_CALLBACK,
    });
    // Kept before anything can fail, so that it is always revoked.
    refreshToken = answer.refreshToken ?? refreshToken;
    if (answer.accessToken === undefined) throw checkFailed(`Auth0 gave no token for that sign-in (HTTP ${answer.status} ${answer.error})${because(answer.reason)}.`);
    return { accessToken: answer.accessToken };
  };
  const mustBeOwner = async (what: string, token: string): Promise<void> => {
    const verdict = await tokenCheck.check(token);
    if (verdict.kind === 'could not run') throw checkFailed(`The check of ${what} couldn't run: ${verdict.why}.`);
    if (verdict.kind === 'refused') throw checkFailed(`The service's own token check gives ${verdict.outcome} for ${what}.`);
    const problems = [
      ...(verdict.userId === config.owner.userId ? [] : ["the user isn't owner.user-id"]),
      ...(verdict.tenantId === config.owner.householdId ? [] : ["the tenant isn't owner.household-id"]),
      ...(verdict.roles.join() === 'CHAT' ? [] : ["the roles aren't CHAT alone"]),
      ...membershipProblems(token, address.namespace, { userId: config.owner.userId, householdId: config.owner.householdId, role: 'CHAT' }),
    ];
    if (problems.length > 0) throw checkFailed(`${what} isn't as it has to be: ${problems.join('; ')}.`);
    report.line(`Check: ${what}: passed`);
  };
  const strangerGotIn = async (found: string): Promise<never> => {
    state.writeFailedSignIn({ date: new Date(world.now()).toISOString(), found });
    const open = google !== undefined
      ? await new PublicAccess(google, last.serviceName, last.regions, report).close()
      : openToAStranger(last.serviceName, last.regions);
    throw checkFailed(
      `A STRANGER GETS IN: ${found}. ${open ?? "The service is closed to the internet."} ` +
        'It stays closed until you find the cause, confirm-sign-in passes and an apply follows.',
    );
  };

  /** The parts at the admin page, where what the owner sees and types is the result. */
  const tryAdminPage = async (): Promise<void> => {
    const page = adminPage(address);
    const ask = async (question: string): Promise<string> => {
      const answer = (await world.ask(question)).trim().toLowerCase();
      if (world.stop.aborted) throw checkFailed('Stopped before the sign-in check ended.');
      return answer;
    };
    if (isClosed) {
      report.line(
        "The service is closed to the internet, so nobody can reach the admin page. Once you have found why a stranger got in, and put it right, open it by hand for the next " +
          `parts: in Google Cloud's console, Cloud Run, ${last.serviceName} (${last.regions.join(', ')}), Networking, set Ingress to All.`,
      );
    }
    const second = await ask(
      `Admin page, 1 of 3. Whoever signed in second now opens ${page} in the SAME browser window, and signs in there. Type refused if the page refuses ` +
        'them, or let in if it shows them the service: ',
    );
    if (second === 'let in') await strangerGotIn('the admin page lets a second login in');
    if (second !== 'refused') throw checkFailed("You didn't say that the admin page refused the second login, so the check hasn't passed.");
    report.line('Check: the admin page refuses a second login: passed');

    const shown = await ask(
      `Admin page, 2 of 3. Close every private window. Then open ${page} in a new private window and sign in as the owner. Type shown if the page offers ` +
        "the service's operations, and among them one that the role CHAT may not run, if the service has one: ",
    );
    if (shown !== 'shown') throw checkFailed("You didn't say that the admin page shows the owner the service's operations, so the check hasn't passed.");
    report.line('Check: the admin page lets the owner in: passed');

    const out = await ask(
      'Admin page, 3 of 3. In that same private window, press sign out on the page, and then sign in. Stop at the first page of Auth0\'s that offers Google. ' +
        'Type signed out only if all of this happened: the tab came back to the admin page by itself; the page said that you are signed out, and not that you ' +
        "may still be known in this browser; and signing in then stopped at Auth0's sign-in page, the one that offers Google. An error page of Auth0's is none of these: ",
    );
    if (out !== 'signed out') {
      throw checkFailed(
        `Signing out on the admin page doesn't work: Auth0 refused the way back to ${page}, or it still remembers the browser. So the check hasn't passed. ` +
          'Nobody else gets in through this, and nothing was closed.',
      );
    }
    report.line('Check: signing out on the admin page ends the sign-in: passed');

    let choice = '';
    for (let silent = 0; choice !== 'asked' && choice !== 'not asked'; ) {
      choice = await ask('Go on to Google from there. Type asked if Google shows the account to choose, or not asked if it goes straight on: ');
      // Without anyone at the terminal every answer is empty, and there would be no end to it.
      if (choice === '' && ++silent === 5) throw checkFailed('Nobody said whether Google asked which account to use.');
    }
    if (choice === 'not asked') {
      report.line("WARNING: Google doesn't ask which account to use. Someone who picked the wrong one may not get to pick again. It lets nobody in.");
    }
  };

  let secondSignedIn = false;
  let passed = false;
  try {
    const both = `${scopes.read} ${scopes.write}`;
    const owner = await oneSignIn("1 of 2. Open this address and sign in as the owner:", `${both} offline_access`);
    const subjectFound = decodeToken(owner.accessToken)?.['sub'];
    if (subjectFound !== ownerId) {
      const number = typeof subjectFound === 'string' ? /^google-oauth2\|(\d+)$/.exec(subjectFound)?.[1] : undefined;
      throw checkFailed(
        `Whoever signed in first isn't the owner in the config. owner.google-account-id is ${config.owner.googleAccountId}, and the Google account that signed in ` +
          `is ${number ?? 'not known'}. If you signed in as yourself, the config may name someone else's account, which then gets in as the owner. Put it right and run apply.`,
      );
    }
    await mustBeOwner("the owner's first token", owner.accessToken);
    if (refreshToken === undefined) throw checkFailed('Auth0 gave the owner no refresh token.');
    const refreshed = await signIn.token({ grant_type: 'refresh_token', client_id: ownerClientId, refresh_token: refreshToken });
    refreshToken = refreshed.refreshToken ?? refreshToken;
    if (refreshed.accessToken === undefined) throw checkFailed(`Auth0 didn't refresh the owner's token (HTTP ${refreshed.status} ${refreshed.error})${because(refreshed.reason)}.`);
    await mustBeOwner("the owner's refreshed token", refreshed.accessToken);

    const second = await oneSignIn(
      "2 of 2. Open this address, in a private window, and sign in with a second Google account that ISN'T the owner's:", both,
    );
    secondSignedIn = true;
    const payload = decodeToken(second.accessToken);
    if (payload === undefined) throw checkFailed("The second login's token isn't a signed JWT.");
    if (payload['sub'] === ownerId) throw checkFailed("The second sign-in was the owner's own. It has to be another login.");
    const verdict = await tokenCheck.check(second.accessToken);
    if (claimsIn(payload, address.namespace).length > 0) await strangerGotIn("a second login's token holds a claim in the service's namespace");
    if (verdict.kind === 'caller') await strangerGotIn("the service's own token check lets a second login in");
    if (verdict.kind === 'could not run') throw checkFailed(`The check of the second login's token couldn't run: ${verdict.why}.`);
    const audiences = Array.isArray(payload['aud']) ? payload['aud'] : [payload['aud']];
    const problems = [
      ...(verdict.kind === 'refused' && verdict.outcome === 'unauthenticated' ? [] : ["the service's own token check doesn't give unauthenticated"]),
      ...(payload['iss'] === address.issuer ? [] : ["its issuer isn't the tenant"]),
      ...(audiences.includes(address.audience) ? [] : ["its audience isn't the service's"]),
      ...(typeof payload['exp'] === 'number' && payload['exp'] * 1000 > world.now() ? [] : ['it has expired']),
      ...(typeof payload['sub'] === 'string' && payload['sub'] !== '' ? [] : ['it has no subject']),
    ];
    if (problems.length > 0) throw checkFailed(`The second login's token proves nothing: ${problems.join('; ')}.`);
    report.line("Check: a second login's token holds no membership: passed");
    if (adminClientId !== null) await tryAdminPage();
    passed = true;
  } finally {
    if (secondSignedIn) {
      report.line(`The first private window still holds the second login's Auth0 session, if it is still open. Opening https://${config.auth0.domain}/v2/logout there ends it.`);
    }
    if (!passed && isClosed && adminClientId !== null) {
      report.line('If you opened the service by hand for this check, set its Ingress back to Internal.');
    }
    try {
      if (refreshToken !== undefined && !(await signIn.revoke(ownerClientId, refreshToken))) {
        report.line(
          `WARNING: the refresh token of this check couldn't be revoked. Do it in Auth0's dashboard: User Management, Users, the owner, ` +
            `Authorized Applications, revoke ${last.serviceName}-owner.`,
        );
      }
    } finally {
      unlock();
    }
  }

  const answer = await world.ask(
    `In Auth0's dashboard, look at the user ${ownerId}. Type yes if it has no linked identity at all, not even one that you control, and nothing on ` +
      'the tenant links accounts automatically: ',
  );
  if (answer.trim() !== 'yes') throw checkFailed("You didn't confirm that the owner's user has no linked identity, so the check hasn't passed.");
  state.writeSignIn({ date: new Date(world.now()).toISOString(), passedFor: subject });
  report.line(`Every part passed. The stub is proven. The next apply takes ${SIGN_IN_CALLBACK} off the owner's app${state.failedSignIn() === undefined ? '' : ', and opens the service'}.`);
  return EXIT.ok;
}

const because = (reason: string): string => (reason === '' ? '' : `: ${reason}`);

const same = (a: string, b: string): boolean => {
  const [x, y] = [Buffer.from(a), Buffer.from(b)];
  return x.length === y.length && timingSafeEqual(x, y);
};

/** Listens on 127.0.0.1 until Auth0 sends the browser back with this sign-in's `state`, and no longer. */
function waitForCode(expected: string, stop: AbortSignal, listening: () => void): Promise<string> {
  return new Promise((resolve, reject) => {
    let timer: NodeJS.Timeout | undefined;
    const finish = (settle: () => void): void => {
      clearTimeout(timer);
      stop.removeEventListener('abort', stopped);
      server.close();
      server.closeIdleConnections();
      settle();
    };
    const stopped = (): void => finish(() => reject(checkFailed('Stopped before the sign-in check ended.')));
    const server: Server = createServer((request, response) => {
      const say = (status: number, text: string): void => {
        response.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', connection: 'close', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' });
        response.end(text);
      };
      const url = new URL(request.url ?? '/', SIGN_IN_CALLBACK);
      if (request.method !== 'GET' || url.pathname !== '/callback') return say(404, 'Nothing is here.');
      // Another page may send the browser here too; only this sign-in's own answer counts.
      if (!same(url.searchParams.get('state') ?? '', expected)) return say(400, "This isn't the sign-in that is being waited for.");
      const code = url.searchParams.get('code');
      if (code === null || code === '') {
        const error = /^[a-z_]{1,60}$/.exec(url.searchParams.get('error') ?? '')?.[0] ?? 'no reason given';
        const reason = shownReason(url.searchParams.get('error_description'));
        say(200, 'Auth0 refused the sign-in. Go back to the terminal.');
        return finish(() => reject(checkFailed(`Auth0 refused the sign-in: ${error}${because(reason)}.`)));
      }
      say(200, 'Signed in. Go back to the terminal.');
      finish(() => resolve(code));
    });
    server.once('error', (error: NodeJS.ErrnoException) =>
      finish(() => reject(checkFailed(`Port ${SIGN_IN_PORT} on 127.0.0.1 can't be had (${error.code}). Stop the program that uses it.`))),
    );
    if (stop.aborted) return stopped();
    stop.addEventListener('abort', stopped);
    server.listen({ host: '127.0.0.1', port: SIGN_IN_PORT, exclusive: true }, () => {
      timer = setTimeout(() => finish(() => reject(checkFailed('Nobody signed in within 10 minutes.'))), WAIT_MS);
      listening();
    });
  });
}
