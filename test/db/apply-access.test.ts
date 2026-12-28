// What closes the service, what opens it again, and what does neither.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { ADMIN_ON } from '../support/fixture-service.ts';
import { worlds } from '../support/worlds.ts';

const makeWorld = worlds('access');
const OPEN = 'INGRESS_TRAFFIC_ALL';
const CLOSED = 'INGRESS_TRAFFIC_INTERNAL_ONLY';

test('a grant or an Action nobody named closes the service, and it opens again when that is gone', async () => {
  const w = await makeWorld();
  await w.apply();
  w.auth0.grants.push({ id: 'cgr_stranger', client_id: 'setup-client', audience: w.audience(), subject_type: 'client', scope: [] });
  const bad = await w.apply();
  assert.equal(bad.code, 5);
  assert.match(bad.err, /cgr_stranger/);
  assert.equal(w.service()!.ingress, CLOSED);
  w.auth0.grants = w.auth0.grants.filter((g) => g['id'] !== 'cgr_stranger');
  assert.equal((await w.apply()).code, 0);
  assert.equal(w.service()!.ingress, OPEN);

  w.auth0.actions.push({ id: 'act_other', name: 'other', code: '' });
  w.auth0.bindings['post-login']!.unshift({ id: 'b', action: { id: 'act_other', name: 'other' } });
  assert.equal((await w.apply()).code, 5);
  assert.equal(w.service()!.ingress, CLOSED);
  w.configure({ known: ['act_other'] });
  const named = await w.apply();
  assert.equal(named.code, 0, named.err);
  assert.match(named.out, /known-items:\n- the Action other, act_other/);
  assert.equal(w.auth0.bindings['post-login']![0]!['id'], 'b');
});

test('a default grant for third-party apps closes the service', async () => {
  const w = await makeWorld();
  await w.apply();
  w.auth0.grants.push({ id: 'cgr_default', default_for: 'third_party_clients', audience: w.audience(), subject_type: 'user', scope: [] });
  const result = await w.apply();
  assert.equal(result.code, 5);
  assert.match(result.err, /cgr_default/);
  assert.equal(w.service()!.ingress, CLOSED);
});

test('stopping while the service is open for the checks closes it', async () => {
  const w = await makeWorld();
  w.misbehave = () => {
    w.stop.abort();
    return new Response('busy', { status: 503 });
  };
  const result = await w.apply();
  assert.equal(result.code, 1);
  assert.match(result.err, /Stopped/);
  assert.equal(w.service()!.ingress, CLOSED);
  assert.deepEqual(w.google.ingressChanges.map((c) => c.split(' ')[1]), [OPEN, CLOSED]);
});

test('a run killed while the service was open for the checks is made good by the next one', async () => {
  const w = await makeWorld();
  await w.apply();
  writeFileSync(`${w.stateDir}/lock`, '999999999');
  writeFileSync(`${w.stateDir}/opened-for-checks.json`, '{}');
  w.misbehave = () => new Response('busy', { status: 503 });
  assert.equal((await w.apply()).code, 5);
  assert.equal(w.service()!.ingress, CLOSED);
  assert.equal(w.record('opened-for-checks.json'), undefined);
  w.misbehave = undefined;
  assert.equal((await w.apply()).code, 0);
  assert.equal(w.service()!.ingress, OPEN);
  assert.equal(w.record('opened-for-checks.json'), undefined);
});

test('stopping after a way in was found still closes the service', async () => {
  const w = await makeWorld();
  await w.apply();
  w.misbehave = (token) => {
    if (token !== undefined) w.stop.abort();
    return token === undefined ? new Response(null, { status: 404 }) : new Response('busy', { status: 503 });
  };
  const result = await w.apply();
  assert.equal(result.code, 5);
  assert.match(result.err, /a stranger gets in/);
  assert.equal(w.service()!.ingress, CLOSED);
});

test('stopping once the old password has ended still starts the revision with the new one', async () => {
  const w = await makeWorld();
  await w.apply();
  w.onRestart = () => w.stop.abort();
  const result = await w.apply('--remake', 'database');
  assert.equal(result.code, 1);
  assert.match(result.err, /Stopped/);
  assert.equal(w.service()!.ready, 2);
});

test('a standing failed sign-in closes the service even when a check then can’t run', async () => {
  const w = await makeWorld();
  await w.apply();
  writeFileSync(`${w.stateDir}/failed-sign-in.json`, JSON.stringify({ date: '2026-01-02T00:00:00.000Z', found: 'x' }));
  w.auth0.settings['default_audience'] = 'x';
  const refused = await w.apply();
  assert.equal(refused.code, 3);
  assert.match(refused.err, /ended before it could close/);
  assert.equal(w.service()!.ingress, OPEN);
  delete w.auth0.settings['default_audience'];
  w.auth0.faults.tokenStatus = 503;
  assert.equal((await w.apply()).code, 5);
  assert.equal(w.service()!.ingress, CLOSED);
});

test('a list that can’t be read fails the run and leaves the service open', async () => {
  const w = await makeWorld();
  await w.apply();
  w.auth0.faults.readFails = '/hooks';
  const result = await w.apply();
  assert.equal(result.code, 5);
  assert.match(result.err, /couldn't read the Hooks/);
  assert.equal(w.service()!.ingress, OPEN);
});

test('a tenant that can’t have Hooks passes, and the run says so', async () => {
  const w = await makeWorld();
  w.auth0.faults.hooksNotAllowed = true;
  const result = await w.apply();
  assert.equal(result.code, 0);
  assert.match(result.out, /this tenant can't have Hooks/);
});

for (const fault of ['registersAnyone', 'ignoresGrants'] as const) {
  test(`the check from outside closes the service when Auth0 ${fault}`, async () => {
    const w = await makeWorld();
    await w.apply();
    w.auth0.faults[fault] = true;
    const result = await w.apply();
    assert.equal(result.code, 5);
    assert.match(result.err, /a stranger gets in/);
    assert.equal(w.service()!.ingress, CLOSED);
  });
}

test('a service that lets a call without a token in is closed, and one that merely fails is left as it was', async () => {
  const w = await makeWorld();
  await w.apply();
  w.misbehave = (token) => (token === undefined ? new Response('x'.repeat(2000), { status: 401 }) : undefined);
  const large = await w.apply();
  assert.equal(large.code, 5);
  assert.match(large.err, /2000 bytes/);
  assert.equal(w.service()!.ingress, OPEN);
  w.misbehave = () => new Response('busy', { status: 503 });
  const busy = await w.apply();
  assert.equal(busy.code, 5);
  assert.match(busy.err, /spend cap/);
  assert.equal(w.service()!.ingress, OPEN);
  w.misbehave = () => new Response(null, { status: 404 });
  assert.equal((await w.apply()).code, 5);
  assert.equal(w.service()!.ingress, CLOSED);
  // Closed when the run starts, so any failure closes it again.
  w.misbehave = () => new Response('busy', { status: 503 });
  assert.equal((await w.apply()).code, 5);
  assert.deepEqual(w.google.ingressChanges.slice(-2).map((c) => c.split(' ')[1]), [OPEN, CLOSED]);
});

test('when the service can’t be closed, the owner is told plainly', async () => {
  const w = await makeWorld();
  await w.apply();
  w.google.faults.ingressFails = true;
  w.auth0.faults.registersAnyone = true;
  const result = await w.apply();
  assert.equal(result.code, 5);
  assert.match(result.err, /THE SERVICE IS OPEN TO A STRANGER/);
});

test('a changed role is refused only after a way in was looked for', async () => {
  const w = await makeWorld();
  assert.equal((await w.apply()).code, 0);
  w.describe(ADMIN_ON);
  w.configure({ isMembershipService: true });
  const refused = await w.apply();
  assert.equal(refused.code, 3, refused.err);
  assert.match(refused.err, /service\.is-membership-service is true, and the first run had false/);
  assert.equal(w.service()!.ingress, OPEN);
  w.auth0.grants.push({ id: 'cgr_all', audience: w.audience(), default_for: 'third_party_clients', subject_type: 'user', scope: [] });
  const bad = await w.apply();
  assert.equal(bad.code, 5, bad.err);
  assert.equal(w.service()!.ingress, CLOSED);
});
