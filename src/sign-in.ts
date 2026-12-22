import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import { claimsIn, decodeToken, membershipProblems } from './auth0/token-claims.ts';
import { readStub } from './auth0/stub.ts';
import { signInSubject, type LastApply } from './apply/last-apply.ts';
import { PublicAccess, openToAStranger } from './apply/public-access.ts';
import { auth0SignIn, googleCloud } from './apply/vendors.ts';
import { SIGN_IN_CALLBACK, SIGN_IN_PORT, readConfig } from './config.ts';
import type { Report } from './report.ts';
import type { Secrets } from './secrets.ts';
import { ServiceTokenCheck, tokenCheckValues } from './service-code/token-check.ts';
import { EXIT, badInput, checkFailed, type ExitCode } from './setup-error.ts';
import { StateDir } from './state-dir.ts';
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
  const { address, scopes, ownerClientId } = last;
  const subject = signInSubject(config, address, ownerClientId, stub.hash);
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
  if (!googleToken) {
    report.line("WARNING: GOOGLE_OAUTH_ACCESS_TOKEN isn't set. If a stranger gets in, this command can't close the service, and you would have to.");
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
      connection: config.owner.connection, prompt: 'login', state: expected, code_challenge_method: 'S256',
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
    if (answer.accessToken === undefined) throw checkFailed(`Auth0 gave no token for that sign-in (HTTP ${answer.status} ${answer.error}).`);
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
    const open = googleToken
      ? await new PublicAccess(googleCloud(world, secrets, config.google.project, googleToken), last.serviceName, last.regions, report).close()
      : openToAStranger(last.serviceName, last.regions);
    throw checkFailed(
      `A STRANGER GETS IN: ${found}. ${open ?? "The service is closed to the internet."} ` +
        'It stays closed until you find the cause, confirm-sign-in passes and an apply follows.',
    );
  };

  try {
    const both = `${scopes.read} ${scopes.write}`;
    const owner = await oneSignIn("1 of 2. Open this address and sign in as the owner:", `${both} offline_access`);
    await mustBeOwner("the owner's first token", owner.accessToken);
    if (refreshToken === undefined) throw checkFailed('Auth0 gave the owner no refresh token.');
    const refreshed = await signIn.token({ grant_type: 'refresh_token', client_id: ownerClientId, refresh_token: refreshToken });
    refreshToken = refreshed.refreshToken ?? refreshToken;
    if (refreshed.accessToken === undefined) throw checkFailed(`Auth0 didn't refresh the owner's token (HTTP ${refreshed.status} ${refreshed.error}).`);
    await mustBeOwner("the owner's refreshed token", refreshed.accessToken);

    const second = await oneSignIn(
      `2 of 2. Open this address, in a private window, and sign in with a second login through ${config.owner.connection} that ISN'T the owner's:`, both,
    );
    const payload = decodeToken(second.accessToken);
    if (payload === undefined) throw checkFailed("The second login's token isn't a signed JWT.");
    if (payload['sub'] === config.owner.auth0UserId) throw checkFailed("The second sign-in was the owner's own. It has to be another login.");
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
  } finally {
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
    `In Auth0's dashboard, look at the user ${config.owner.auth0UserId}. Type yes if it has no linked identity that you don't control, and nothing on ` +
      'the tenant links accounts automatically: ',
  );
  if (answer.trim() !== 'yes') throw checkFailed("You didn't confirm that the owner's user has no identity you don't control, so the check hasn't passed.");
  state.writeSignIn({ date: new Date(world.now()).toISOString(), passedFor: subject });
  report.line(`Every part passed. The stub is proven. The next apply takes ${SIGN_IN_CALLBACK} off the owner's app${state.failedSignIn() === undefined ? '' : ', and opens the service'}.`);
  return EXIT.ok;
}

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
        say(200, 'Auth0 refused the sign-in. Go back to the terminal.');
        return finish(() => reject(checkFailed(`Auth0 refused the sign-in: ${error}.`)));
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
