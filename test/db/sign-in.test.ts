import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { IDS, OWNER, SECOND, type FakeWorld } from '../support/fake-world.ts';
import { ADMIN_ON } from '../support/fixture-service.ts';
import { worlds } from '../support/worlds.ts';

// Every sign-in uses the one port the contract names, so these run one after another, in one file.
const makeWorld = worlds('sign-in');
const CALLBACK = 'http://127.0.0.1:8976/callback';
const OPEN = 'INGRESS_TRAFFIC_ALL';
const CLOSED = 'INGRESS_TRAFFIC_INTERNAL_ONLY';

/** Goes through one sign-in as this user. Gives undefined when Auth0 shows the Action's form, and nothing comes back. */
const visit = async (w: FakeWorld, url: string, user: string): Promise<number | undefined> => {
  const back = await w.auth0.authorize(new URL(url), user);
  return back === undefined ? undefined : (await fetch(back)).status;
};
const signInAddress = (text: string): string | undefined => /https:\/\/tenant\.example\.auth0\.com\/authorize\S+/.exec(text)?.[0];
/** Signs in at each address the command prints, as these users in turn. */
function browser(w: FakeWorld, ...users: string[]): Promise<number | undefined>[] {
  const visits: Promise<number | undefined>[] = [];
  w.onOutput = (text) => {
    const url = signInAddress(text);
    if (url !== undefined) visits.push(visit(w, url, users.shift()!));
  };
  return visits;
}
/** The second account is shown the form that asks for a code, so the owner picks that. */
const held = (w: FakeWorld, visits?: Promise<unknown>[]): void => {
  let waits = 0;
  w.onWaiting = async () => {
    if (++waits !== 2) return;
    await visits?.[1];
    w.picksWhileWaiting = ['held'];
  };
};

test('confirm-sign-in proves the sign-in, until something it depends on changes', async () => {
  const w = await makeWorld();
  assert.equal((await w.confirm()).code, 2);
  await w.apply();
  const visits = browser(w, OWNER, SECOND);
  held(w, visits);
  w.answers = ['none'];
  w.calls.length = 0;
  const result = await w.confirm();
  assert.equal(result.code, 0, result.err);
  assert.deepEqual(await Promise.all(visits), [200, undefined]);
  assert.match(result.out, /the service lets the owner's first token in: passed/);
  assert.match(result.out, /is asked for an invite code or a verified address: passed/);
  assert.equal(w.calls.length, 1);
  assert.equal(w.auth0.liveRefreshTokens, 0);
  assert.equal(w.auth0.revoked.length, 1);
  const record = w.record('sign-in.json');
  assert.deepEqual(record.member, { userId: IDS.user, tenantId: IDS.household });
  assert.equal(record.passedFor.ownerAuth0UserId, OWNER);

  const proven = await w.apply();
  assert.equal(proven.code, 0, proven.err);
  assert.match(proven.out, /^Sign-in: proven/);
  const again = await w.confirm();
  assert.equal(again.code, 0);
  assert.match(again.out, /Nobody has to sign in/);

  w.configure({ returns: [] });
  assert.equal((await w.confirm()).code, 2);
  w.describe({ scopes: { read: 'wish-service:read', write: 'wish-service:write', admin: 'wish-service:all' } });
  assert.match((await w.apply()).out, /^Sign-in: UNPROVEN/);
});

test('the owner has to be let in first, and is told how', async () => {
  const w = await makeWorld();
  await w.apply();
  w.auth0.people.clear();
  const visits = browser(w, OWNER);
  w.picksWhileWaiting = ['not yet', 'held'];
  const result = await w.confirm();
  await Promise.all(visits);
  assert.equal(result.code, 5);
  assert.match(result.err, /let your own address in to wish-\S+, as its admin\. Then run confirm-sign-in again/);
  assert.equal(w.opened.length, 2);
  assert.equal(w.auth0.knownServices[0]!['audience'], w.audience());

  // Let in, but not as an admin.
  w.letIn(OWNER, { role: 'MEMBER' });
  browser(w, OWNER);
  const member = await w.confirm();
  assert.equal(member.code, 5);
  assert.match(member.err, /roles are not exactly the ones the service declares/);
});

test("the owner's tokens are held to the config's IDs, and to each other", async () => {
  const w = await makeWorld();
  w.configure({ owner: { 'user-id': IDS.action, 'household-id': IDS.action } });
  await w.apply();
  browser(w, OWNER);
  assert.match((await w.confirm()).err, /the user isn't owner\.user-id; the tenant isn't owner\.household-id/);
  w.configure({ owner: { 'user-id': IDS.user, 'household-id': IDS.household } });
  await w.apply();
  browser(w, OWNER);
  const print = w.onOutput;
  w.onOutput = (text) => {
    if (text.includes("the owner's first token: passed")) w.letIn(OWNER, { tenantId: IDS.action });
    print(text);
  };
  assert.match((await w.confirm()).err, /refreshed token isn't as it has to be: the tenant is another than in the first token/);
});

test("an admin scope that Auth0 doesn't give fails the check, and so does a service that refuses the owner", async () => {
  const w = await makeWorld();
  await w.apply();
  w.auth0.grants.find((g) => g['audience'] === w.audience())!['scope'].pop();
  browser(w, OWNER);
  assert.match((await w.confirm()).err, /first token isn't as it has to be/);
  await w.apply();
  w.misbehave = () => new Response('{}', { status: 401 });
  browser(w, OWNER);
  const refused = await w.confirm();
  assert.equal(refused.code, 5);
  assert.match(refused.err, /The service didn't let the owner's first token in: HTTP 401/);
});

test('the second login passes when Auth0 refuses it, and is tried again when the membership service was down', async () => {
  const w = await makeWorld();
  await w.apply();
  w.auth0.faults.showsNoForm = true;
  browser(w, OWNER, SECOND, SECOND);
  const print = w.onOutput;
  let seconds = 0;
  w.onOutput = (text) => {
    if (text.includes('Step 2 of')) w.auth0.faults.membershipIsDown = ++seconds === 1;
    print(text);
  };
  w.answers = ['none'];
  const result = await w.confirm();
  assert.equal(result.code, 0, result.err);
  assert.equal(seconds, 2);
  assert.match(result.out, /That is no result: the membership service couldn't be asked/);
  assert.match(result.out, /a second login is refused by Auth0: You need an invite to use this service[^\n]*: passed/);
});

test('a second login with a token that holds no membership passes', async () => {
  const w = await makeWorld();
  await w.apply();
  browser(w, OWNER, SECOND);
  const print = w.onOutput;
  w.onOutput = (text) => {
    if (text.includes('Step 2 of')) w.auth0.faults.skipsAction = true;
    print(text);
  };
  w.answers = ['none'];
  const result = await w.confirm();
  assert.equal(result.code, 0, result.err);
  assert.match(result.out, /a second login's token holds no membership: passed/);
});

test('an answer that has arrived counts in place of the pick', async () => {
  const w = await makeWorld();
  await w.apply();
  let visited: Promise<number | undefined> | undefined;
  const users = [OWNER, OWNER];
  w.onOutput = (text) => {
    const url = signInAddress(text);
    if (url !== undefined) visited = visit(w, url, users.shift()!);
  };
  // The pick that a page came is made after the answer is in.
  w.onWaiting = async () => { await visited; w.picksWhileWaiting = ['held']; };
  const result = await w.confirm();
  assert.equal(result.code, 5);
  assert.match(result.err, /the owner's own/);
});

test('a stranger who gets a membership closes the service until a sign-in check passes', async () => {
  const w = await makeWorld();
  await w.apply();
  w.letIn(SECOND, { userId: IDS.action, tenantId: IDS.action, role: 'MEMBER' });
  browser(w, OWNER, SECOND);
  const result = await w.confirm();
  assert.equal(result.code, 5);
  assert.match(result.err, /A STRANGER GETS IN/);
  assert.equal(w.service()!.ingress, CLOSED);
  assert.equal(w.auth0.liveRefreshTokens, 0);
  assert.deepEqual(Object.keys(w.record('failed-sign-in.json')).sort(), ['date', 'found', 'serviceWasOpen']);

  w.calls.length = 0;
  const kept = await w.apply();
  assert.equal(kept.code, 5);
  assert.match(kept.err, /stays closed/);
  assert.equal(w.calls.length, 0);
  w.auth0.people.delete(SECOND);
  browser(w, OWNER, SECOND);
  held(w);
  w.answers = ['none'];
  const passed = await w.confirm();
  assert.equal(passed.code, 0, passed.err);
  assert.match(passed.out, /first token in: not tried, since the service is closed/);
  assert.match(passed.out, /The service is open again.*run apply now/);
  assert.equal(w.service()!.ingress, OPEN);
  const after = await w.apply();
  assert.equal(after.code, 0, after.err);
  assert.equal(w.service()!.ingress, OPEN);
});

test("a second login's token with a claim in the namespace closes the service, though the token check refuses it", async () => {
  const w = await makeWorld();
  await w.apply();
  browser(w, OWNER, SECOND);
  const print = w.onOutput;
  w.onOutput = (text) => {
    if (text.includes('Step 2 of')) Object.assign(w.auth0.faults, { skipsAction: true, extraClaims: { [`${w.audience().slice(0, -3)}default_tenant`]: IDS.household } });
    print(text);
  };
  const result = await w.confirm();
  assert.equal(result.code, 5);
  assert.match(result.err, /A STRANGER GETS IN: a second login's token holds a claim/);
  assert.equal(w.service()!.ingress, CLOSED);
});

test('without a Google token the owner is told to close the service', async () => {
  const w = await makeWorld();
  await w.apply();
  w.environment['GOOGLE_OAUTH_ACCESS_TOKEN'] = undefined;
  w.letIn(SECOND, { userId: IDS.action, tenantId: IDS.action });
  browser(w, OWNER, SECOND);
  const result = await w.confirm();
  assert.equal(result.code, 5);
  assert.match(result.out, /GOOGLE_OAUTH_ACCESS_TOKEN isn't set/);
  assert.match(result.err, /THE SERVICE IS OPEN TO A STRANGER/);
});

test('what isn’t a pass leaves no record, and the refresh token is always revoked', async () => {
  const w = await makeWorld();
  await w.apply();
  const fails = async (expected: RegExp, users: string[], answers: string[] = [], isHeld = false): Promise<void> => {
    browser(w, ...users);
    if (isHeld) held(w);
    w.answers = answers;
    const result = await w.confirm();
    assert.equal(result.code, 5);
    assert.match(result.err, expected);
    assert.equal(w.auth0.liveRefreshTokens, 0);
    assert.equal(w.record('sign-in.json'), undefined);
    assert.equal(w.record('failed-sign-in.json'), undefined);
  };
  // Let in, so that Auth0 gives a token for it.
  w.letIn(SECOND, { userId: IDS.action, tenantId: IDS.action });
  await fails(/there is 100000000000000000001, and the Google account that signed in is 200000000000000000002/, [SECOND]);
  w.auth0.people.delete(SECOND);
  await fails(/the owner's own/, [OWNER, OWNER]);
  await fails(/didn't confirm/, [OWNER, SECOND], ['some'], true);

  const busy = createServer().listen(8976, '127.0.0.1');
  await new Promise((resolve) => busy.once('listening', resolve));
  await fails(/Port 8976/, []);
  await new Promise((resolve) => busy.close(resolve));

  w.auth0.faults.revokeFails = true;
  browser(w, OWNER, SECOND);
  held(w);
  w.answers = ['none'];
  assert.match((await w.confirm()).out, /couldn't be revoked/);
});

test('an answer with another state is not taken', async () => {
  const w = await makeWorld();
  await w.apply();
  const seen: number[] = [];
  const users = [OWNER, SECOND];
  w.onOutput = (text) => {
    const url = signInAddress(text);
    if (url === undefined) return;
    void (async () => {
      seen.push((await fetch(`${CALLBACK}?code=planted&state=wrong`)).status);
      await visit(w, url, users.shift()!);
    })();
  };
  w.auth0.faults.showsNoForm = true;
  w.answers = ['none'];
  assert.equal((await w.confirm()).code, 0);
  assert.deepEqual(seen, [400, 400]);
});

const PASSES = ['refused', 'shown', 'signed out', 'asked', 'none'];
async function withAdminPage(): Promise<FakeWorld> {
  const w = await makeWorld();
  w.describe(ADMIN_ON);
  const result = await w.apply();
  assert.equal(result.code, 0, result.err);
  w.auth0.faults.showsNoForm = true;
  return w;
}

test('with the admin UI on, the owner also tries its page', async () => {
  const w = await withAdminPage();
  const visits = browser(w, OWNER, SECOND);
  w.answers = ['refused', 'shown', 'signed out', 'not yet', 'not yet', 'not asked', 'none'];
  const result = await w.confirm();
  assert.equal(result.code, 0, result.err);
  assert.deepEqual(await Promise.all(visits), [200, 200]);
  assert.equal(w.questions.length, 7);
  assert.ok(result.out.includes(`\n  ${w.audience().replace('/mcp', '')}/admin/\n`));
  assert.match(result.out, /Google doesn't ask which account to use/);
  assert.match(result.out, /https:\/\/tenant\.example\.auth0\.com\/v2\/logout there ends it/);
  assert.match((await w.apply()).out, /^Sign-in: proven/);

  // Another role, or no admin UI any more, is another thing to prove.
  w.describe({ ...ADMIN_ON, roles: [...ADMIN_ON.roles, { name: 'MORE' }] });
  assert.match((await w.apply()).out, /^Sign-in: UNPROVEN/);
  w.describe();
  assert.match((await w.apply()).out, /^Sign-in: UNPROVEN/);
});

test('a slip at a question repeats that question alone, and each page opens in the right window', async () => {
  const w = await withAdminPage();
  const visits = browser(w, OWNER, SECOND);
  w.answers = PASSES.flatMap((answer) => ['not yet', answer]);
  const result = await w.confirm();
  assert.equal(result.code, 0, result.err);
  assert.equal(visits.length, 2);
  assert.equal(w.questions.length, 10);
  const page = `${w.audience().replace('/mcp', '')}/admin/`;
  const [owner, second, ...rest] = w.opened;
  assert.match(owner!, /^normal https:\/\/tenant\.example\.auth0\.com\/authorize\?/);
  assert.match(second!, /^private https:\/\/tenant\.example\.auth0\.com\/authorize\?/);
  // The owner's own window opens only once they have closed the others, so not by itself.
  assert.deepEqual(rest, [`private ${page}`, `private ${page}`, `private ${page}`, 'normal https://manage.auth0.com/', 'normal https://manage.auth0.com/']);
  assert.deepEqual([...result.out.matchAll(/^Step (\d) of 7: /gm)].map((m) => m[1]), ['1', '2', '3', '4', '5', '6', '7']);
  assert.ok(!result.out.includes("couldn't be opened from here"));
});

test('that the second login was let in can be taken back, and stands if it isn’t', async () => {
  const w = await withAdminPage();
  browser(w, OWNER, SECOND);
  w.answers = ['let in', 'back', ...PASSES];
  const result = await w.confirm();
  assert.equal(result.code, 0, result.err);
  assert.equal(w.record('failed-sign-in.json'), undefined);
  assert.equal(w.service()!.ingress, OPEN);

  // Stopped at the second question.
  const stopped = await withAdminPage();
  browser(stopped, OWNER, SECOND);
  stopped.answers = ['let in'];
  stopped.onQuestion = () => { if (stopped.questions.length === 2) stopped.stop.abort(); };
  assert.match((await stopped.confirm()).err, /A STRANGER GETS IN/);
  assert.equal(stopped.service()!.ingress, CLOSED);
});

test('without a browser to open, the owner is told to open each address', async () => {
  const w = await makeWorld();
  await w.apply();
  w.browserOpens = false;
  w.auth0.faults.showsNoForm = true;
  browser(w, OWNER, SECOND);
  w.answers = ['none'];
  const result = await w.confirm();
  assert.equal(result.code, 0, result.err);
  assert.equal(result.out.match(/Open the address yourself/g)?.length, 3);
  assert.match(result.out, /Step 3 of 3/);
});

test('a second login the admin page lets in closes the service, which then says how to go on', async () => {
  const w = await withAdminPage();
  browser(w, OWNER, SECOND);
  w.answers = ['let in'];
  const result = await w.confirm();
  assert.equal(result.code, 5);
  assert.match(result.err, /A STRANGER GETS IN: the admin page lets a second login in/);
  assert.equal(w.service()!.ingress, 'INGRESS_TRAFFIC_INTERNAL_ONLY');
  assert.ok(w.record('failed-sign-in.json') !== undefined);
  assert.equal(w.auth0.liveRefreshTokens, 0);
  assert.equal((await w.apply()).code, 5);

  // The service is open only from the first question on, and stays so only after the last.
  const seen: string[] = [];
  const during = (at: string): void => { seen.push(`${at} ${w.service()!.ingress === OPEN ? 'open' : 'closed'}`); };
  const watch = (): void => {
    seen.length = 0;
    browser(w, OWNER, SECOND);
    const print = w.onOutput!;
    w.onOutput = (text) => {
      if (text.includes('/authorize?')) during('sign-in');
      print(text);
    };
    w.onQuestion = () => during('question');
  };
  for (const answers of [['refused', 'not shown'], [...PASSES.slice(0, -1), 'some'], ['let in', 'let in']]) {
    watch();
    w.answers = [...answers];
    assert.equal((await w.confirm()).code, 5);
    assert.deepEqual(seen, ['sign-in closed', 'sign-in closed', ...answers.map(() => 'question open')]);
    assert.equal(w.service()!.ingress, CLOSED);
    assert.equal(w.record('sign-in.json'), undefined);
  }
  watch();
  w.answers = [...PASSES];
  const passed = await w.confirm();
  assert.equal(passed.code, 0, passed.err);
  assert.deepEqual(seen, ['sign-in closed', 'sign-in closed', ...PASSES.map(() => 'question open')]);
  assert.equal(w.service()!.ingress, OPEN);
  assert.equal((await w.apply()).code, 0);
  assert.equal(w.service()!.ingress, OPEN);
});

const failedBefore = (w: FakeWorld, serviceWasOpen = true): void =>
  writeFileSync(`${w.stateDir}/failed-sign-in.json`, JSON.stringify({ date: '2026-01-02T00:00:00.000Z', found: 'x', serviceWasOpen }));

test('a service that something else may have closed waits for apply after the sign-in check', async () => {
  for (const admin of [true, false]) {
    const w = admin ? await withAdminPage() : await makeWorld();
    if (!admin) await w.apply();
    w.auth0.faults.showsNoForm = true;
    failedBefore(w, false);
    w.google.ingressChanges.length = 0;
    browser(w, OWNER, SECOND);
    w.answers = admin ? [...PASSES] : ['none'];
    const passed = await w.confirm();
    assert.equal(passed.code, 0, passed.err);
    assert.match(passed.out, /still closed.*Run apply now/);
    assert.deepEqual(w.google.ingressChanges.map((c) => c.split(' ')[1]), admin ? [CLOSED, OPEN, CLOSED] : [CLOSED]);
    assert.equal((await w.apply()).code, 0);
    assert.equal(w.service()!.ingress, OPEN);
  }
});

test('stopping while the sign-in check has the service open closes it', async () => {
  const w = await withAdminPage();
  failedBefore(w);
  browser(w, OWNER, SECOND);
  w.answers = ['refused', 'shown'];
  w.onQuestion = () => { if (w.questions.length === 2) w.stop.abort(); };
  const result = await w.confirm();
  assert.equal(result.code, 5);
  assert.match(result.err, /Stopped/);
  assert.deepEqual(w.google.ingressChanges.slice(-3).map((c) => c.split(' ')[1]), [CLOSED, OPEN, CLOSED]);
});

test('a service left open after a failed sign-in check is closed before anyone signs in', async () => {
  const w = await withAdminPage();
  failedBefore(w);
  assert.equal(w.service()!.ingress, OPEN);
  browser(w, SECOND);
  assert.equal((await w.confirm()).code, 5);
  assert.equal(w.service()!.ingress, CLOSED);
});

test('a service that can’t be closed again is said to be open', async () => {
  const w = await withAdminPage();
  failedBefore(w);
  browser(w, OWNER, SECOND);
  w.onQuestion = () => { w.google.faults.ingressFails = true; };
  const result = await w.confirm();
  assert.equal(result.code, 5);
  assert.match(result.err, /admin page refused the second login[^]*THE SERVICE IS OPEN TO A STRANGER/);
});

test('a service that can’t be opened after the last part is left to apply', async () => {
  const w = await makeWorld();
  await w.apply();
  failedBefore(w);
  w.auth0.faults.showsNoForm = true;
  browser(w, OWNER, SECOND);
  w.answers = ['none'];
  w.onQuestion = () => { w.google.faults.ingressFails = true; };
  const result = await w.confirm();
  assert.equal(result.code, 5);
  assert.match(result.err, /couldn't be opened[^]*an apply opens it/);
  assert.equal(w.service()!.ingress, CLOSED);
  w.google.faults.ingressFails = false;
  assert.equal((await w.apply()).code, 0);
  assert.equal(w.service()!.ingress, OPEN);
});

test('an opening that Google does but doesn’t confirm is closed again', async () => {
  const w = await withAdminPage();
  failedBefore(w);
  browser(w, OWNER, SECOND);
  const print = w.onOutput;
  w.onOutput = (text) => {
    if (text.includes('a second login is refused')) w.google.faults.ingressAnswerIsLost = true;
    print(text);
  };
  const result = await w.confirm();
  assert.equal(result.code, 5);
  assert.deepEqual(w.google.ingressChanges.slice(-3).map((c) => c.split(' ')[1]), [CLOSED, OPEN, CLOSED]);
});

test('a stranger found after an apply was cut short leaves the opening to apply', async () => {
  const w = await withAdminPage();
  writeFileSync(`${w.stateDir}/opened-for-checks.json`, '{}');
  browser(w, OWNER, SECOND);
  w.answers = ['let in'];
  assert.equal((await w.confirm()).code, 5);
  assert.equal(w.record('failed-sign-in.json')['serviceWasOpen'], false);
});

test('after a failed sign-in check the next one needs a Google token that works', async () => {
  const w = await makeWorld();
  await w.apply();
  failedBefore(w);
  for (const token of [undefined, 'expired-google-token']) {
    w.environment['GOOGLE_OAUTH_ACCESS_TOKEN'] = token;
    const result = await w.confirm();
    assert.equal(result.code, 2);
    assert.match(result.err, /GOOGLE_OAUTH_ACCESS_TOKEN/);
    assert.ok(!result.out.includes('Step 1'));
  }
});

test('a service that apply closed is never opened by the sign-in check', async () => {
  const w = await withAdminPage();
  w.service()!.ingress = CLOSED;
  const closed = await w.confirm();
  assert.equal(closed.code, 2);
  assert.match(closed.err, /Run apply first/);

  // A way in that apply found, with a failed sign-in check as well.
  failedBefore(w);
  w.auth0.grants.push({ id: 'cgr_stranger', client_id: 'setup-client', audience: w.audience(), subject_type: 'client', scope: [] });
  assert.equal((await w.apply()).code, 5);
  assert.equal((await w.confirm()).code, 2);
  assert.equal(w.service()!.ingress, CLOSED);
});

test('a part at the admin page that fails, or that nobody answers, fails the check and closes nothing', async () => {
  const w = await withAdminPage();
  for (const [answers, expected] of [
    [[], /admin page refused the second login/], [['not yet'], /admin page refused the second login/], [['refused', 'not shown'], /shows the owner/],
    [['refused', 'shown', 'not signed out'], /Auth0 refused the way back .* or it still remembers the browser/],
    [['refused', 'shown'], /didn't say whether signing out/],
    [['refused', 'shown', 'signed out'], /Nobody said whether Google asked/], [['refused', 'shown', 'signed out', 'asked', 'some'], /nothing on the tenant links accounts/],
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

test('an earlier sign-in record goes when nobody confirms that nothing links accounts, and nothing is closed', async () => {
  for (const [how, answers, stops] of [['an answer', ['some'], false], ['no answer', [], false], ['a stop', [], true]] as [string, string[], boolean][]) {
    const w = await makeWorld();
    await w.apply();
    browser(w, OWNER, SECOND);
    held(w);
    w.answers = ['none'];
    assert.equal((await w.confirm()).code, 0);
    // It passed for other settings, and after a failure that it cleared.
    const record = w.record('sign-in.json');
    writeFileSync(`${w.stateDir}/sign-in.json`, JSON.stringify({ ...record, passedFor: { ...record.passedFor, roles: 'OTHER' } }));
    writeFileSync(`${w.stateDir}/failed-sign-in.json`, JSON.stringify({ date: '2026-01-01T00:00:00.000Z', found: 'x', serviceWasOpen: true }));
    browser(w, OWNER, SECOND);
    held(w);
    w.answers = answers;
    if (stops) w.onQuestion = () => w.stop.abort();
    const result = await w.confirm();
    assert.equal(result.code, 5, how);
    assert.match(result.err, stops ? /Stopped before the sign-in check ended/ : /nothing on the tenant links accounts/);
    assert.equal(w.record('sign-in.json'), undefined, how);
    assert.equal(w.service()!.ingress, 'INGRESS_TRAFFIC_ALL');
    w.stop = new AbortController();
    const next = await w.apply();
    assert.equal(next.code, 0, next.err);
    assert.match(next.out, /^Sign-in: UNPROVEN/);
    assert.equal(w.service()!.ingress, 'INGRESS_TRAFFIC_ALL');
  }
});

test('a check that fails before that question leaves an earlier sign-in record', async () => {
  const w = await makeWorld();
  await w.apply();
  browser(w, OWNER, SECOND);
  held(w);
  w.answers = ['none'];
  assert.equal((await w.confirm()).code, 0);
  const record = w.record('sign-in.json');
  writeFileSync(`${w.stateDir}/sign-in.json`, JSON.stringify({ ...record, passedFor: { ...record.passedFor, roles: 'OTHER' } }));
  browser(w, OWNER, OWNER);
  assert.equal((await w.confirm()).code, 5);
  assert.equal(w.record('sign-in.json').passedFor.roles, 'OTHER');
});

test('Auth0’s own reason is shown when it denies the owner', async () => {
  const w = await makeWorld();
  await w.apply();
  w.auth0.linked.add(OWNER);
  const visits = browser(w, OWNER);
  const atSignIn = await w.confirm();
  assert.equal(atSignIn.code, 5);
  assert.match(atSignIn.err, /Auth0 refused the owner's sign-in: access_denied: This login isn't set up in a way/);
  assert.deepEqual(await Promise.all(visits), [200]);

  // A denial of the refresh alone.
  w.auth0.linked.clear();
  w.onOutput = (text) => {
    const url = signInAddress(text);
    if (url !== undefined) void visit(w, url, OWNER);
    if (text.includes("the owner's first token: passed")) w.auth0.linked.add(OWNER);
  };
  const atRefresh = await w.confirm();
  assert.equal(atRefresh.code, 5);
  assert.match(atRefresh.err, /didn't refresh the owner's token \(HTTP 403 access_denied\): This login isn't set up in a way/);
});

test('a reason from Auth0 is cut and loses its control characters', async () => {
  const w = await makeWorld();
  await w.apply();
  w.onOutput = (text) => {
    const url = signInAddress(text);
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
  w.auth0.faults.showsNoForm = true;
  browser(w, OWNER, SECOND);
  w.answers = ['none'];
  const result = await w.confirm();
  assert.equal(result.code, 0, result.err);
  assert.ok(result.out.indexOf("GOOGLE_OAUTH_ACCESS_TOKEN doesn't work") < result.out.indexOf('Step 1') && result.out.includes("doesn't work"));
});

test("for the membership service the admin page's steps are the whole check", async () => {
  const w = await makeWorld('empty');
  w.describe(ADMIN_ON);
  w.configure({ isMembershipService: true });
  assert.equal((await w.apply()).code, 0);
  w.answers = [...PASSES];
  const result = await w.confirm();
  assert.equal(result.code, 0, result.err);
  assert.ok(!result.out.includes('/authorize?'));
  assert.deepEqual([...result.out.matchAll(/^Step (\d) of 5: /gm)].map((m) => m[1]), ['1', '2', '3', '4', '5']);
  assert.equal(w.auth0.revoked.length, 0);
  assert.equal(w.record('sign-in.json').member, null);
  assert.match((await w.apply()).out, /^Sign-in: proven/);

  // The owner's word that a stranger got in counts here as anywhere.
  w.describe({ ...ADMIN_ON, roles: [...ADMIN_ON.roles, { name: 'MORE' }] });
  await w.apply();
  w.answers = ['let in', 'let in'];
  assert.match((await w.confirm()).err, /A STRANGER GETS IN: the admin page/);
  assert.equal(w.service()!.ingress, CLOSED);
});

test('a closed service in a region being left doesn’t count as the service being closed', async () => {
  const w = await makeWorld();
  w.describe(ADMIN_ON);
  w.configure({ domain: 'wish.example.com' });
  w.domainAnswers = true;
  const first = await w.apply();
  assert.equal(first.code, 0, first.err);
  w.service('us-west1')!.ingress = 'INGRESS_TRAFFIC_INTERNAL_ONLY';
  w.configure({ domain: 'wish.example.com', region: 'us-east1' });
  w.domainAnswers = false;
  // The old region stays until the domain answers.
  assert.equal((await w.apply()).code, 6);
  assert.ok(w.service('us-west1') !== undefined);
  w.picksWhileWaiting = ['held'];
  const check = await w.confirm();
  assert.doesNotMatch(check.err, /The service is closed to the internet/);
  assert.equal(check.code, 5, check.err);
  w.service('us-east1')!.ingress = 'INGRESS_TRAFFIC_INTERNAL_ONLY';
  assert.match((await w.confirm()).err, /The service is closed to the internet/);
});
