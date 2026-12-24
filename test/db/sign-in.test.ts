import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { OWNER, SECOND, type FakeWorld } from '../support/fake-world.ts';
import { ADMIN_ON } from '../support/fixture-service.ts';
import { worlds } from '../support/worlds.ts';

// Every sign-in uses the one port the contract names, so these run one after another, in one file.
const makeWorld = worlds('sign-in');
const CALLBACK = 'http://127.0.0.1:8976/callback';

/** Signs in at each address the command prints, as these users in turn. */
function browser(w: FakeWorld, ...users: string[]): Promise<number>[] {
  const visits: Promise<number>[] = [];
  w.onOutput = (text) => {
    const url = /https:\/\/tenant\.example\.auth0\.com\/authorize\S+/.exec(text)?.[0];
    if (url !== undefined) visits.push(fetch(w.auth0.authorize(new URL(url), users.shift()!)).then((r) => r.status));
  };
  return visits;
}

const callbacks = (w: FakeWorld): string[] => w.auth0.clients.find((c) => c['name'] === `${w.name}-owner`)!['callbacks'];

test('confirm-sign-in proves the stub, and the next apply takes its address away', async () => {
  const w = await makeWorld();
  assert.equal((await w.confirm()).code, 2);
  await w.apply();
  assert.ok(callbacks(w).includes(CALLBACK));
  const visits = browser(w, OWNER, SECOND);
  w.answers = ['yes'];
  const result = await w.confirm();
  assert.equal(result.code, 0, result.err);
  assert.deepEqual(await Promise.all(visits), [200, 200]);
  assert.equal(w.auth0.liveRefreshTokens, 0);
  assert.equal(w.auth0.revoked.length, 1);

  const proven = await w.apply();
  assert.equal(proven.code, 0, proven.err);
  assert.match(proven.out, /^Membership stub: proven/);
  assert.ok(!callbacks(w).includes(CALLBACK));
  const again = await w.confirm();
  assert.equal(again.code, 0);
  assert.match(again.out, /Nobody has to sign in/);

  // Another household is another thing to prove.
  w.configure({ household: '01jdq8m2k4t9v6x3c5b7n0p2r7' });
  assert.equal((await w.confirm()).code, 2);
  assert.match((await w.apply()).out, /^Membership stub: UNPROVEN/);
  assert.ok(callbacks(w).includes(CALLBACK));
});

test('a stranger with the household’s claims closes the service until both commands pass', async () => {
  const w = await makeWorld();
  await w.apply();
  const secrets = [...w.auth0.actionSecrets.values()].find((s) => 'OWNER_AUTH0_USER_ID' in s)!;
  // As if an Action gave the owner's claims to anyone: the second login gets them, once the owner has signed in.
  const visits: Promise<unknown>[] = [];
  const users = [OWNER, SECOND];
  w.onOutput = (text) => {
    const url = /https:\/\/tenant\S+\/authorize\S+/.exec(text)?.[0];
    if (url === undefined) return;
    const user = users.shift()!;
    secrets['OWNER_AUTH0_USER_ID'] = user;
    visits.push(fetch(w.auth0.authorize(new URL(url), user)));
  };
  const result = await w.confirm();
  assert.equal(result.code, 5);
  assert.match(result.err, /A STRANGER GETS IN/);
  assert.equal(w.service()!.ingress, 'INGRESS_TRAFFIC_INTERNAL_ONLY');
  assert.equal(w.auth0.liveRefreshTokens, 0);
  assert.deepEqual(Object.keys(w.record('failed-sign-in.json')).sort(), ['date', 'found']);
  secrets['OWNER_AUTH0_USER_ID'] = OWNER;

  w.calls.length = 0;
  const kept = await w.apply();
  assert.equal(kept.code, 5);
  assert.match(kept.err, /stays closed/);
  assert.equal(w.calls.length, 0);
  browser(w, OWNER, SECOND);
  w.answers = ['yes'];
  const passed = await w.confirm();
  assert.equal(passed.code, 0, passed.err);
  const opened = await w.apply();
  assert.equal(opened.code, 0, opened.err);
  assert.equal(w.service()!.ingress, 'INGRESS_TRAFFIC_ALL');
});

test('without a Google token the owner is told to close the service', async () => {
  const w = await makeWorld();
  await w.apply();
  w.environment['GOOGLE_OAUTH_ACCESS_TOKEN'] = undefined;
  const secrets = [...w.auth0.actionSecrets.values()].find((s) => 'OWNER_AUTH0_USER_ID' in s)!;
  const users = [OWNER, SECOND];
  w.onOutput = (text) => {
    const url = /https:\/\/tenant\S+\/authorize\S+/.exec(text)?.[0];
    if (url !== undefined) void fetch(w.auth0.authorize(new URL(url), (secrets['OWNER_AUTH0_USER_ID'] = users.shift()!)));
  };
  const result = await w.confirm();
  assert.equal(result.code, 5);
  assert.match(result.out, /GOOGLE_OAUTH_ACCESS_TOKEN isn't set/);
  assert.match(result.err, /THE SERVICE IS OPEN TO A STRANGER/);
});

test('what isn’t a pass leaves no record, and the refresh token is always revoked', async () => {
  const w = await makeWorld();
  await w.apply();
  const fails = async (expected: RegExp, users: string[], answers: string[] = []): Promise<void> => {
    browser(w, ...users);
    w.answers = answers;
    const result = await w.confirm();
    assert.equal(result.code, 5);
    assert.match(result.err, expected);
    assert.equal(w.auth0.liveRefreshTokens, 0);
    assert.equal(w.record('sign-in.json'), undefined);
    assert.equal(w.record('failed-sign-in.json'), undefined);
  };
  await fails(/is 100000000000000000001, and the Google account that signed in is 200000000000000000002/, [SECOND]);
  await fails(/the owner's own/, [OWNER, OWNER]);
  await fails(/didn't confirm/, [OWNER, SECOND], ['no']);

  const busy = createServer().listen(8976, '127.0.0.1');
  await new Promise((resolve) => busy.once('listening', resolve));
  await fails(/Port 8976/, []);
  await new Promise((resolve) => busy.close(resolve));

  w.auth0.faults.revokeFails = true;
  browser(w, OWNER, SECOND);
  w.answers = ['yes'];
  assert.match((await w.confirm()).out, /couldn't be revoked/);
});

test('an answer with another state is not taken', async () => {
  const w = await makeWorld();
  await w.apply();
  const seen: number[] = [];
  const users = [OWNER, SECOND];
  w.onOutput = (text) => {
    const url = /https:\/\/tenant\S+\/authorize\S+/.exec(text)?.[0];
    if (url === undefined) return;
    void (async () => {
      seen.push((await fetch(`${CALLBACK}?code=planted&state=wrong`)).status);
      await fetch(w.auth0.authorize(new URL(url), users.shift()!));
    })();
  };
  w.answers = ['yes'];
  assert.equal((await w.confirm()).code, 0);
  assert.deepEqual(seen, [400, 400]);
});

const PASSES = ['refused', 'shown', 'signed out', 'asked', 'yes'];
async function withAdminPage(): Promise<FakeWorld> {
  const w = await makeWorld();
  w.describe(ADMIN_ON);
  const result = await w.apply();
  assert.equal(result.code, 0, result.err);
  return w;
}

test('with the admin UI on, the owner also tries its page', async () => {
  const w = await withAdminPage();
  const visits = browser(w, OWNER, SECOND);
  w.answers = ['refused', 'shown', 'signed out', 'yes', '', 'not asked', 'yes'];
  const result = await w.confirm();
  assert.equal(result.code, 0, result.err);
  assert.deepEqual(await Promise.all(visits), [200, 200]);
  assert.equal(w.questions.length, 7);
  assert.ok(w.questions[0]!.includes(`${w.audience().replace('/mcp', '')}/admin/`));
  assert.match(result.out, /Google doesn't ask which account to use/);
  assert.match(result.out, /https:\/\/tenant\.example\.auth0\.com\/v2\/logout there ends it/);
  assert.match((await w.apply()).out, /^Membership stub: proven/);

  // Another role, or no admin UI any more, is another thing to prove.
  w.describe({ ...ADMIN_ON, roles: [...ADMIN_ON.roles, { name: 'MORE' }] });
  assert.match((await w.apply()).out, /^Membership stub: UNPROVEN/);
  w.describe();
  assert.match((await w.apply()).out, /^Membership stub: UNPROVEN/);
});

test('a second login the admin page lets in closes the service, which then says how to go on', async () => {
  const w = await withAdminPage();
  browser(w, OWNER, SECOND);
  w.answers = ['Let in'];
  const result = await w.confirm();
  assert.equal(result.code, 5);
  assert.match(result.err, /A STRANGER GETS IN: the admin page lets a second login in/);
  assert.equal(w.service()!.ingress, 'INGRESS_TRAFFIC_INTERNAL_ONLY');
  assert.ok(w.record('failed-sign-in.json') !== undefined);
  assert.equal(w.auth0.liveRefreshTokens, 0);
  assert.equal((await w.apply()).code, 5);

  browser(w, OWNER, SECOND);
  w.answers = ['no'];
  const closed = await w.confirm();
  assert.match(closed.out, /nobody can reach the admin page.*set Ingress to All/);
  assert.match(closed.out, /set its Ingress back to Internal/);
  browser(w, OWNER, SECOND);
  w.answers = [...PASSES];
  assert.equal((await w.confirm()).code, 0);
  assert.equal((await w.apply()).code, 0);
  assert.equal(w.service()!.ingress, 'INGRESS_TRAFFIC_ALL');
});

test('any other answer about the admin page fails the check and closes nothing', async () => {
  const w = await withAdminPage();
  for (const [answers, expected] of [
    [['yes'], /admin page refused the second login/], [[], /admin page refused the second login/], [['refused', 'yes'], /shows the owner/],
    [['refused', 'shown', 'yes'], /Auth0 refused the way back .* or it still remembers the browser/],
    [['refused', 'shown', 'signed out'], /Nobody said whether Google asked/], [['refused', 'shown', 'signed out', 'asked', 'no'], /no linked identity/],
  ] as [string[], RegExp][]) {
    browser(w, OWNER, SECOND);
    w.answers = [...answers];
    const result = await w.confirm();
    assert.equal(result.code, 5);
    assert.match(result.err, expected);
    assert.equal(w.record('sign-in.json'), undefined);
    assert.equal(w.record('failed-sign-in.json'), undefined);
    assert.equal(w.auth0.liveRefreshTokens, 0);
    assert.equal(w.service()!.ingress, 'INGRESS_TRAFFIC_ALL');
  }
});

test('Auth0’s own reason is shown when it denies the owner', async () => {
  const w = await makeWorld();
  await w.apply();
  w.auth0.linked.add(OWNER);
  const visits = browser(w, OWNER);
  const atSignIn = await w.confirm();
  assert.equal(atSignIn.code, 5);
  assert.match(atSignIn.err, /access_denied: The Auth0 user has a linked identity/);
  assert.deepEqual(await Promise.all(visits), [200]);

  // A denial of the refresh alone.
  w.auth0.linked.clear();
  w.onOutput = (text) => {
    const url = /https:\/\/tenant\S+\/authorize\S+/.exec(text)?.[0];
    if (url !== undefined) void fetch(w.auth0.authorize(new URL(url), OWNER));
    if (text.includes("the owner's first token: passed")) w.auth0.linked.add(OWNER);
  };
  const atRefresh = await w.confirm();
  assert.equal(atRefresh.code, 5);
  assert.match(atRefresh.err, /didn't refresh the owner's token \(HTTP 403 access_denied\): The Auth0 user has a linked identity/);
});

test('a reason from Auth0 is cut and loses its control characters', async () => {
  const w = await makeWorld();
  await w.apply();
  w.onOutput = (text) => {
    const url = /https:\/\/tenant\S+\/authorize\S+/.exec(text)?.[0];
    if (url === undefined) return;
    const back = new URL(CALLBACK);
    back.searchParams.set('state', new URL(url).searchParams.get('state')!);
    back.searchParams.set('error', 'access_denied');
    back.searchParams.set('error_description', `\u001b[31mred\u202e\n${'x'.repeat(400)}`);
    void fetch(back);
  };
  const result = await w.confirm();
  assert.equal(result.code, 5);
  assert.ok(result.err.includes(`: [31mred${'x'.repeat(293)}.`), result.err);
});

test('a Google token that doesn’t work is said before the first sign-in', async () => {
  const w = await makeWorld();
  await w.apply();
  w.environment['GOOGLE_OAUTH_ACCESS_TOKEN'] = 'expired-google-token';
  browser(w, OWNER, SECOND);
  w.answers = ['yes'];
  const result = await w.confirm();
  assert.equal(result.code, 0, result.err);
  assert.ok(result.out.indexOf("GOOGLE_OAUTH_ACCESS_TOKEN doesn't work") < result.out.indexOf('1 of 2') && result.out.includes("doesn't work"));
});
