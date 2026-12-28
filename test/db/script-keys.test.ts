// The keys of scripts that run with nobody present, from the config to the
// revision that takes them, and out again.
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { test } from 'node:test';
import { decodeToken } from '../../src/auth0/token-claims.ts';
import { newWireId } from '../../src/wire-id.ts';
import { IDS, type FakeWorld } from '../support/fake-world.ts';
import { DESCRIPTION } from '../support/fixture-service.ts';
import { worlds } from '../support/worlds.ts';

const makeWorld = worlds('keys');
const OPEN = 'INGRESS_TRAFFIC_ALL';
const CLOSED = 'INGRESS_TRAFFIC_INTERNAL_ONLY';

type Entry = Record<string, any>;
const newKey = (): Entry => ({ ...generateKeyPairSync('ec', { namedCurve: 'P-256' }).publicKey.export({ format: 'jwk' }) });
const entry = (name: string, more: Entry = {}): Entry => ({ name, 'public-key': newKey(), 'user-id': newWireId(), 'own-tenant-id': newWireId(), roles: ['SCRIPT'], ...more });
const issuerOf = (name: string): string => `https://script-keys.invalid/${name}`;
const taken = (w: FakeWorld): any[] => JSON.parse(w.service()!.revisions[w.service()!.ready - 1]!.settings['FIXED_CALLERS'] ?? '[]');

async function withKeys(...scriptKeys: Entry[]): Promise<FakeWorld> {
  const w = await makeWorld();
  w.configure({ scriptKeys });
  const result = await w.apply();
  assert.equal(result.code, 0, result.err);
  return w;
}
/** Has Cloud Run start a revision with other script keys than it was given. */
const startsWith = (w: FakeWorld, change: (callers: any[]) => unknown): void => {
  w.onRevision = () => {
    const revision = w.service()!.revisions.at(-1)!;
    revision.settings = { ...revision.settings, FIXED_CALLERS: JSON.stringify(change(JSON.parse(revision.settings['FIXED_CALLERS'] ?? '[]'))) };
  };
};

test('the service gets each key with what it counts as, and stdout says what the script needs', async () => {
  const nightly = entry('nightly', { access: 'read-and-write', 'last-day': '2099-01-31' });
  const reader = entry('reader', { 'own-tenant-id': undefined, 'person-tenant-id': IDS.household });
  const w = await makeWorld();
  w.configure({ scriptKeys: [nightly, reader] });
  const forged: string[] = [];
  w.misbehave = (token) => {
    if (token !== undefined && String(decodeToken(token)?.['iss']).startsWith('https://script-keys.invalid/')) forged.push(token);
    return undefined;
  };
  const first = await w.apply();
  assert.equal(first.code, 0, first.err);
  assert.deepEqual(taken(w), [
    {
      issuer: issuerOf('nightly'), publicKey: nightly['public-key'],
      caller: { userId: nightly['user-id'], tenantId: nightly['own-tenant-id'], roles: ['SCRIPT'], scopes: ['wish-service:read', 'wish-service:write', 'wish-service:admin'] }, lastDay: '2099-01-31',
    },
    { issuer: issuerOf('reader'), publicKey: reader['public-key'], caller: { userId: reader['user-id'], tenantId: IDS.household, roles: ['SCRIPT'], scopes: ['wish-service:read', 'wish-service:admin'] } },
  ]);
  assert.match(first.out, new RegExp(`The script key nightly, as the service takes it:\n- issuer: ${issuerOf('nightly')}\n- audience: ${w.audience()}\n- roles: SCRIPT\n- access: read-and-write\n- tenant: ${nightly['own-tenant-id']}\n- last day: 2099-01-31\n`));
  assert.match(first.out, /script key reader[^]*That tenant is somebody else's: whoever holds the key can read its data/);

  // Each name was tried with a key that the setup made up, for this audience, and as a real token would be.
  assert.deepEqual(forged.map((token) => decodeToken(token)!['iss']), [issuerOf('nightly'), issuerOf('reader')]);
  for (const token of forged) {
    const { aud, iat, exp } = decodeToken(token)! as { aud: string; iat: number; exp: number };
    assert.equal(aud, w.audience());
    assert.ok(exp - iat <= 60 && !w.takesKeyOf(token));
  }
  assert.equal(first.out.match(/Check: .*script key .*: passed/g)?.length, 2);

  const before = w.snapshot();
  const second = await w.apply();
  assert.equal(second.code, 0, second.err);
  assert.equal(w.snapshot(), before);
  assert.doesNotMatch(second.out, /Took out/);
});

test('a key taken out of the config ends with the revision that took it, and stdout says when', async () => {
  const kept = entry('kept');
  const w = await withKeys(kept, entry('gone'));
  w.configure({ scriptKeys: [kept] });
  const result = await w.apply();
  assert.equal(result.code, 0, result.err);
  assert.deepEqual(taken(w).map(({ issuer }) => issuer), [issuerOf('kept')]);
  assert.match(result.out, /Took out the script key https:\/\/script-keys\.invalid\/gone\. The last revision that took it, r-1, stopped getting requests at 2026-12-27T10:11:12Z/);
  w.configure();
  assert.equal((await w.apply()).code, 0);
  assert.equal(w.service()!.revisions.at(-1)!.settings['FIXED_CALLERS'], undefined);
});

test('a key put in another’s place under the same name takes the old one out', async () => {
  const old = entry('nightly');
  const w = await withKeys(old);
  const replacing = { ...old, 'public-key': newKey() };
  w.configure({ scriptKeys: [replacing] });
  const result = await w.apply();
  assert.equal(result.code, 0, result.err);
  assert.deepEqual(taken(w).map(({ publicKey }) => publicKey), [replacing['public-key']]);
  assert.match(result.out, /Took out the script key https:\/\/script-keys\.invalid\/nightly/);
});

test('a time that Google doesn’t give is code 5', async () => {
  const w = await withKeys(entry('gone'));
  w.configure();
  w.google.faults.hidesWhenStopped = true;
  const result = await w.apply();
  assert.equal(result.code, 5);
  assert.match(result.err, /doesn't say when the revision r-1 stopped getting requests/);
  assert.doesNotMatch(result.err, /still takes/);
});

test('a run that ends before the key is out says that it still works, and how to end it at once', async () => {
  const w = await withKeys(entry('gone'));
  w.configure();
  w.revisionFails = true;
  const failed = await w.apply();
  assert.equal(failed.code, 4);
  assert.match(failed.err, /ended before it could take out the script key https:\/\/script-keys\.invalid\/gone \(us-west1\)\. The service still takes what is signed with it\. Closing the service in Google Cloud's console ends that at once/);
  // Also when nothing at Google was reached yet.
  w.tofuFails = 'neon';
  assert.match((await w.apply()).err, /ended before it could take out the script key/);
  w.tofuFails = '';
  w.revisionFails = false;
  const next = await w.apply();
  assert.equal(next.code, 0, next.err);
  assert.match(next.out, /Took out the script key/);
});

test('a revision that takes a key the config doesn’t name closes the service', async () => {
  const w = await withKeys(entry('nightly'));
  w.configure({ scriptKeys: [entry('other')] });
  startsWith(w, (callers) => [...callers, { ...callers[0], issuer: issuerOf('stranger'), publicKey: newKey() }]);
  const result = await w.apply();
  assert.equal(result.code, 5);
  assert.match(result.err, /trusts what this config doesn't name[^]*script-keys\.invalid\/stranger/);
  assert.equal(w.service()!.ingress, CLOSED);
});

test('a name with another key than the config’s closes the service too', async () => {
  const w = await makeWorld();
  w.configure({ scriptKeys: [entry('nightly')] });
  startsWith(w, ([one]) => [{ ...one, publicKey: newKey() }]);
  const result = await w.apply();
  assert.equal(result.code, 5);
  assert.match(result.err, /trusts what this config doesn't name/);
  assert.equal(w.service()!.ingress, CLOSED);
});

for (const [name, change, expected] of [
  ['lacks a key', () => [], /doesn't take the key of https:\/\/script-keys\.invalid\/nightly/],
  ['counts a key for more', ([one]: any[]) => [{ ...one, caller: { ...one.caller, roles: ['SCRIPT', 'CHAT'] } }], /counts for something else than the config says/],
  ['has another last day', ([one]: any[]) => [{ ...one, lastDay: '2099-12-31' }], /counts for something else than the config says/],
  ['can’t be read', () => 'x', /can't be read/],
] as [string, (callers: any[]) => unknown, RegExp][]) {
  test(`a revision whose list of keys ${name} is code 5`, async () => {
    const w = await makeWorld();
    assert.equal((await w.apply()).code, 0);
    w.configure({ scriptKeys: [entry('nightly')] });
    startsWith(w, change);
    const result = await w.apply();
    assert.equal(result.code, 5, result.err);
    assert.match(result.err, expected);
    assert.equal(w.service()!.ingress, OPEN);
  });
}

test('a token in a key’s name that another key signed closes the service when it is let in', async () => {
  const w = await withKeys(entry('nightly'));
  w.misbehave = (token) => (token !== undefined && decodeToken(token)?.['iss'] === issuerOf('nightly') ? new Response(null, { status: 404 }) : undefined);
  const result = await w.apply();
  assert.equal(result.code, 5);
  assert.match(result.err, /script key .*nightly.*a stranger gets in/);
  assert.equal(w.service()!.ingress, CLOSED);
});

test('a key that has ended, has a role the service lacks, or that the service can’t take is refused before anything changes', async () => {
  const w = await makeWorld();
  const before = w.snapshot();
  for (const [key, expected] of [
    [entry('nightly', { 'last-day': '2026-01-01' }), /has passed/], [entry('nightly', { roles: ['KEEPER'] }), /declares no role KEEPER/],
  ] as const) {
    w.configure({ scriptKeys: [key] });
    const result = await w.apply();
    assert.equal(result.code, 2, result.err);
    assert.match(result.err, expected);
  }
  w.describe({ settings: DESCRIPTION.settings.filter(({ setting }) => setting !== 'fixedCallerIssuers') });
  w.configure({ scriptKeys: [entry('nightly')] });
  const old = await w.apply();
  assert.equal(old.code, 2, old.err);
  assert.equal(w.snapshot(), before);
});

test('a run that fails once the new revision serves doesn’t say that the key still works', async () => {
  const w = await withKeys(entry('gone'));
  w.configure();
  w.google.faults.revisionRunsAs = 'someone@else';
  const failed = await w.apply();
  assert.equal(failed.code, 5);
  assert.match(failed.err, /runs as someone@else/);
  assert.deepEqual(taken(w), []);
  assert.doesNotMatch(failed.err, /still takes/);
});
