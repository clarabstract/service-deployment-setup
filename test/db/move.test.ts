// The move of a service that an earlier version put online, with its own
// membership stub, to the membership Action: its order, what stays, and what
// a run that stops halfway leaves for the next one.
import assert from 'node:assert/strict';
import { rmSync } from 'node:fs';
import { test } from 'node:test';
import { CHAT_APP } from '../../src/auth0/apps.ts';
import { readSettings } from '../../src/auth0/membership-action.ts';
import { ROLES } from '../support/cluster.ts';
import { makeItAnEarlierVersions } from '../support/earlier-version.ts';
import { DISCORD_CLIENT, IDS, OWNER, type FakeWorld } from '../support/fake-world.ts';
import { worlds } from '../support/worlds.ts';

const makeWorld = worlds('move');
const OPEN = 'INGRESS_TRAFFIC_ALL';
const CLOSED = 'INGRESS_TRAFFIC_INTERNAL_ONLY';
const TENANT = '0195f000-0000-7000-8000-000000000001';

const query = async (w: FakeWorld, sql: string): Promise<any[]> => {
  const db = w.database.connect(ROLES.superuser, { max: 1 });
  try {
    return [...(await db.unsafe(sql))];
  } finally {
    await db.end();
  }
};
const keyTable = async (w: FakeWorld): Promise<string> =>
  (await query(w, "select n.nspname from pg_class c join pg_namespace n on n.oid = c.relnamespace where c.relname = 'idempotency_key' and c.relkind = 'r'")).map((r) => r.nspname).join();
const entries = (w: FakeWorld): string[] => w.auth0.actionSettings.services.map(({ audience }) => audience);
const stubs = (w: FakeWorld): string[] => w.auth0.actions.map((a) => String(a['name'])).filter((name) => name.startsWith(w.name));
const pooled = (w: FakeWorld): boolean => w.google.secrets.has(`${w.name}-database-url`);

/** A service that 0.4.0 left online, with a row of the owner's in it. */
async function earlier(): Promise<FakeWorld> {
  const w = await makeWorld();
  const first = await w.apply();
  assert.equal(first.code, 0, first.err);
  await makeItAnEarlierVersions(w);
  await query(w, `insert into app.item (tenant_id, id) values ('${TENANT}', '${TENANT}')`);
  w.configure({ owner: { 'user-id': IDS.user, 'household-id': IDS.household } });
  w.auth0.writes.length = 0;
  w.google.deleted.length = 0;
  return w;
}
/** Everything that a finished move leaves, however many runs it took. */
async function isMoved(w: FakeWorld): Promise<void> {
  assert.deepEqual(entries(w), [w.audience()]);
  assert.deepEqual(stubs(w), []);
  assert.ok(Object.values(w.auth0.bindings).flat().every((b: any) => !b.action.name.startsWith(w.name)));
  assert.deepEqual(w.auth0.clients.filter((c) => c['name'].startsWith(`${w.name}-`)), []);
  assert.deepEqual([...w.google.secrets.keys()].filter((name) => name.startsWith(w.name)), [`${w.name}-direct-database-url`]);
  assert.ok(!w.google.registry.repositories.has(`us-west1/${w.name}-images`));
  assert.equal(await keyTable(w), 'service_runtime');
  assert.equal((await query(w, 'select * from app.item')).length, 1);
  assert.equal(w.auth0.grants.filter((g) => g['audience'] === w.audience()).length, 1);
}

test('a service moves in the contract’s order, and keeps its address, audience and data', async () => {
  const w = await earlier();
  const api = w.auth0.apis.find((a) => a['identifier'] === w.audience())!['id'];
  const url = w.secret('direct-database-url');
  const log: string[] = [];
  const stubIds = w.auth0.actions.filter((a) => a['name'].startsWith(w.name)).map((a) => a['id']);
  const appIds = w.auth0.clients.filter((c) => c['name'].startsWith(`${w.name}-`)).map((c) => c['client_id']);
  w.auth0.onWrite = (what) => {
    if (/bindings$/.test(what)) log.push('unbind');
    else if (stubIds.some((id) => what === `DELETE actions/actions/${id}` || what === `DELETE actions/${id}`)) log.push('stub');
    else if (appIds.some((id) => what === `DELETE clients/${id}`)) log.push('app');
  };
  w.onRevision = () => {
    log.push('revision');
    assert.deepEqual(entries(w), [], 'no entry before the revision serves');
    assert.ok(w.google.deleted.includes(`${w.name}-script-credential`));
    assert.ok(pooled(w), 'the revision before still reads the pooled address');
    assert.ok(w.google.registry.repositories.has(`us-west1/${w.name}-images`));
  };
  const result = await w.apply();
  assert.equal(result.code, 0, result.err);
  assert.deepEqual(log.filter((what, i) => what !== log[i - 1]), ['unbind', 'stub', 'app', 'revision']);
  await isMoved(w);
  assert.equal(w.auth0.apis.find((a) => a['identifier'] === w.audience())!['id'], api);
  assert.equal(w.secret('direct-database-url'), url);
  assert.ok(w.google.deleted.indexOf(`${w.name}-script-credential`) < w.google.deleted.indexOf(`${w.name}-database-url`));

  const at = (text: RegExp): number => {
    const found = result.out.search(text);
    assert.ok(found >= 0, `${text} isn't in stdout`);
    return found;
  };
  const steps = [/has moved to the membership Action/, /1\. Try to sign in/, /2\. .* let your own address in/, /3\. Sign in to the service/, /4\. .* owner\.user-id/, /5\. Run confirm-sign-in/, /6\. Give each chat client/, /7\. Move each script/].map(at);
  assert.deepEqual(steps, [...steps].sort((a, b) => a - b));
  at(/A token it wrote works for up to an hour more/);
  at(/^Sign-in: UNPROVEN/);

  const before = w.snapshot();
  const second = await w.apply();
  assert.equal(second.code, 0, second.err);
  assert.equal(w.snapshot(), before);
  assert.doesNotMatch(second.out, /has moved/);
});

test('rows in the key table move with it', async () => {
  const w = await earlier();
  const columns = await query(w, "select column_name as name, data_type as type, is_nullable as empty, column_default as value from information_schema.columns where table_name = 'idempotency_key' order by ordinal_position");
  const valueFor = ({ type }: any): string => (
    type === 'uuid' ? `'${TENANT}'` : /timestamp/.test(type) ? 'now()' : /json/.test(type) ? `'{}'` : /int|numeric/.test(type) ? '1' : type === 'bytea' ? "decode(repeat('00', 32), 'hex')" : type === 'boolean' ? 'true' : `'${'a'.repeat(64)}'`);
  const needed = columns.filter((c) => c.empty === 'NO' && c.value === null);
  await query(w, `insert into app.idempotency_key (${needed.map((c) => c.name).join()}) values (${needed.map(valueFor).join()})`);
  const result = await w.apply();
  assert.equal(result.code, 0, result.err);
  assert.equal((await query(w, 'select * from service_runtime.idempotency_key')).length, 1);
});

test('a stub that can’t be deleted ends the run before anything else, and the next one goes on', async () => {
  const w = await earlier();
  const [one] = w.auth0.actions.filter((a) => a['name'].startsWith(w.name));
  const path = w.auth0.writes;
  w.auth0.faults.writeFails = 'DELETE actions/';
  const cut = await w.apply();
  assert.notEqual(cut.code, 0);
  assert.ok(w.auth0.actions.includes(one!), path.join('\n'));
  assert.ok(w.auth0.clients.some((c) => c['name'] === `${w.name}-script`), 'its apps are still there');
  assert.equal(w.service()!.created, 1);
  assert.deepEqual(entries(w), []);
  assert.equal(await keyTable(w), 'app');
  w.auth0.faults.writeFails = '';
  assert.equal((await w.apply()).code, 0);
  await isMoved(w);
});

test('when the new revision doesn’t start, the old one gets its key table back, and nobody’s entry is written', async () => {
  const w = await earlier();
  w.revisionFails = true;
  w.onRevision = () => {};
  const failed = await w.apply();
  assert.equal(failed.code, 4, failed.err);
  assert.equal(await keyTable(w), 'app');
  assert.deepEqual(entries(w), []);
  assert.deepEqual(stubs(w), []);
  assert.ok(pooled(w));
  assert.match(failed.out, /The pooled address of the login, which an earlier version of the setup made, is still stored[^]*The revision r-1 reads it/);
  // A second failure changes nothing about that.
  assert.equal((await w.apply()).code, 4);
  assert.equal(await keyTable(w), 'app');
  assert.deepEqual(entries(w), []);
  w.revisionFails = false;
  const next = await w.apply();
  assert.equal(next.code, 0, next.err);
  assert.match(next.out, /has moved to the membership Action/);
  await isMoved(w);
});

test('a run cut off after the key table moved is put right by the next one, though that fails too', async () => {
  const w = await earlier();
  // As a killed run leaves it: moved, noted, and the old revision still serving.
  w.revisionFails = true;
  assert.equal((await w.apply()).code, 4);
  await query(w, `insert into service_deployment_setup.moved_key_table (from_schema) values ('app'); alter table app.idempotency_key set schema service_runtime`);
  w.auth0.settings['default_audience'] = 'x';
  assert.equal((await w.apply()).code, 3);
  assert.equal(await keyTable(w), 'app');
  delete w.auth0.settings['default_audience'];
  w.revisionFails = false;
  assert.equal((await w.apply()).code, 0);
  await isMoved(w);
});

test('a run that ends between the revision and the entry leaves the entry to the next one', async () => {
  const w = await earlier();
  w.onRevision = () => { w.auth0.faults.writeFails = 'PATCH actions/'; };
  const cut = await w.apply();
  assert.notEqual(cut.code, 0);
  assert.equal(w.service()!.ready, 2);
  assert.deepEqual(entries(w), []);
  assert.equal(await keyTable(w), 'service_runtime', 'the new revision serves, and looks for it here');
  assert.doesNotMatch(cut.out, /has moved/);
  w.onRevision = () => {};
  w.auth0.faults.writeFails = '';
  const next = await w.apply();
  assert.equal(next.code, 0, next.err);
  assert.match(next.out, /has moved to the membership Action/, 'the run that finishes the move says what comes next');
  await isMoved(w);
  assert.doesNotMatch((await w.apply()).out, /has moved/, 'and only that one');
});

test('Discord is turned on only after the new revision serves and the entry is in', async () => {
  const w = await earlier();
  w.configure({ ways: ['google', 'discord'], owner: { 'user-id': IDS.user } });
  w.environment['DISCORD_SIGN_IN_CLIENT_SECRET'] = DISCORD_CLIENT.secret;
  const discordOpen = (): boolean => w.auth0.connections.find((c) => c['name'] === 'discord')?.['clients'].length > 0;
  let entryWasIn: boolean | undefined;
  w.onRevision = () => assert.ok(!discordOpen());
  w.auth0.onWrite = (what, body) => {
    const id = w.auth0.connections.find((c) => c['name'] === 'discord')?.['id'];
    if (id !== undefined && what === `PATCH connections/${id}/clients` && JSON.stringify(body).includes('"status":true')) entryWasIn ??= entries(w).length === 1;
  };
  const result = await w.apply();
  assert.equal(result.code, 0, result.err);
  assert.equal(entryWasIn, true);
  assert.ok(discordOpen());
});

test('a sign-in after the move gets the membership, and none before it', async () => {
  const w = await earlier();
  w.revisionFails = true;
  await w.apply();
  assert.ok(w.auth0.people.has(OWNER));
  assert.ok(w.auth0.client(CHAT_APP.name) !== undefined);
  // With no entry, the membership Action knows nothing of the service, so no token of it has a membership.
  assert.deepEqual(entries(w), []);
  w.revisionFails = false;
  assert.equal((await w.apply()).code, 0);
  assert.deepEqual(entries(w), [w.audience()]);
});

test('the stub of another service that hasn’t moved is left alone, and has to be named', async () => {
  const w = await earlier();
  const other = await makeWorld(w);
  const refused = await other.apply();
  assert.notEqual(refused.code, 0);
  assert.equal(stubs(w).length, 2);
  other.configure({ known: w.auth0.actions.filter((a) => a['name'].startsWith(w.name)).map((a) => a['id']) });
  const result = await other.apply();
  assert.equal(result.code, 0, result.err);
  assert.equal(stubs(w).length, 2);
});

const oldRegion = (w: FakeWorld) => w.service('us-west1')!;
/** The same, on its way to another region. */
async function leavingItsRegion(): Promise<FakeWorld> {
  const w = await earlier();
  w.configure({ region: 'us-east1', owner: { 'user-id': IDS.user } });
  return w;
}
const EAST = 'us-east1';

test('the service in a region it leaves is closed before the entry goes in, and deleted after the last checks', async () => {
  const w = await leavingItsRegion();
  let closedAtEntry: string | undefined;
  w.auth0.onWrite = (what) => { if (/^PATCH actions\/actions\/|^PATCH actions\//.test(what)) closedAtEntry = oldRegion(w).ingress; };
  let atTheChecks: string | undefined;
  w.misbehave = () => { atTheChecks ??= w.service('us-west1')?.ingress; return undefined; };
  const result = await w.apply('--new-api');
  assert.equal(result.code, 0, result.err);
  assert.equal(closedAtEntry, CLOSED);
  assert.equal(atTheChecks, CLOSED, 'still there while the checks run');
  assert.equal(w.service('us-west1'), undefined);
  assert.deepEqual(entries(w), [w.audience(EAST)]);
});

test('when the service in the old region can’t be closed, no entry goes in', async () => {
  const w = await leavingItsRegion();
  w.google.faults.ingressFails = true;
  const failed = await w.apply('--new-api');
  assert.equal(failed.code, 5, failed.err);
  assert.match(failed.err, /The service in us-west1 runs an earlier version's revision and couldn't be closed/);
  assert.deepEqual(entries(w), []);
  assert.equal(await keyTable(w), 'service_runtime');
  w.google.faults.ingressFails = false;
  const next = await w.apply('--new-api');
  assert.equal(next.code, 0, next.err);
  assert.match(next.out, /has moved to the membership Action/);
  assert.deepEqual(entries(w), [w.audience(EAST)]);
});

test('an old region closed by a run that failed later doesn’t make the next run a move', async () => {
  const w = await leavingItsRegion();
  w.google.ingressChanges.length = 0;
  w.misbehave = () => new Response(null, { status: 500 });
  assert.equal((await w.apply('--new-api')).code, 5);
  assert.deepEqual(entries(w), [w.audience(EAST)]);
  assert.equal(oldRegion(w).ingress, CLOSED);
  assert.equal(w.google.ingressChanges.filter((what) => what.startsWith('us-west1')).length, 1);
  // The next one stops halfway, and leaves the entry, which people sign in by, where it is.
  let least = 1;
  w.auth0.onWrite = () => { least = Math.min(least, entries(w).length); };
  w.tofuFails = 'google';
  assert.notEqual((await w.apply('--new-api')).code, 0);
  assert.deepEqual([least, entries(w).length], [1, 1]);
  w.tofuFails = '';
  w.misbehave = undefined;
  const last = await w.apply('--new-api');
  assert.equal(last.code, 0, last.err);
  assert.doesNotMatch(last.out, /has moved/);
  assert.equal(least, 1);
  assert.ok(!w.google.ingressChanges.includes(`us-west1 ${OPEN}`), 'never opened again');
  assert.equal(w.service('us-west1'), undefined);
});

/** As a run leaves it that is killed once the new revision serves, before its mark goes. */
const markAsMoved = (w: FakeWorld): Promise<any[]> => query(w, `insert into service_deployment_setup.moved_key_table (from_schema) values ('app')`);

test('the key table stays where a revision of this version that serves looks for it, though the next run is refused early', async () => {
  const w = await earlier();
  assert.equal((await w.apply()).code, 0);
  await markAsMoved(w);
  w.configure({ org: 'org-2', owner: { 'user-id': IDS.user, 'household-id': IDS.household } });
  const refused = await w.apply();
  assert.equal(refused.code, 3, refused.err);
  assert.match(refused.err, /neon\.organization/);
  assert.equal(await keyTable(w), 'service_runtime');
  assert.doesNotMatch(refused.err, /key table/);
});

test('the key table stays, and stderr says so, when which revision serves can’t be told', async () => {
  const w = await earlier();
  assert.equal((await w.apply()).code, 0);
  await markAsMoved(w);
  // The state records a service that Google doesn't show, as with another project in the config.
  const kept = w.google.services;
  w.google.services = [];
  w.configure({ org: 'org-2', owner: { 'user-id': IDS.user } });
  const refused = await w.apply();
  assert.equal(refused.code, 3, refused.err);
  assert.match(refused.err, /A run moved the key table from app to service_runtime, and which revision serves couldn't be read, so the table stays there/);
  assert.equal(await keyTable(w), 'service_runtime');
  // Without a moved table there is nothing to say.
  await query(w, 'delete from service_deployment_setup.moved_key_table');
  assert.doesNotMatch((await w.apply()).err, /key table/);
  w.google.services = kept;
});

test('a run that is refused early still moves the table back for an earlier version’s revision', async () => {
  const w = await earlier();
  w.revisionFails = true;
  assert.equal((await w.apply()).code, 4);
  await markAsMoved(w);
  await query(w, 'alter table app.idempotency_key set schema service_runtime');
  w.configure({ org: 'org-2', owner: { 'user-id': IDS.user } });
  assert.equal((await w.apply()).code, 3);
  assert.equal(await keyTable(w), 'app');
});

test('Google failing before a new revision is asked for moves the key table back all the same', async () => {
  const w = await earlier();
  let tables = '';
  // From right after the database step, Google answers nothing any more.
  const apply = w.tofu.apply.bind(w.tofu);
  w.tofu.apply = async (run) => {
    if (run.root === 'google') {
      tables = await keyTable(w);
      w.google.token = 'expired';
      w.tofuFails = 'google';
    }
    return apply(run);
  };
  const failed = await w.apply();
  assert.notEqual(failed.code, 0);
  assert.equal(tables, 'service_runtime', 'it had moved by then');
  assert.equal(w.service()!.created, 1);
  assert.equal(await keyTable(w), 'app');
  assert.doesNotMatch(failed.err, /key table/);
});

test('a run that fails there leaves the key table for the new revision that a killed run left serving', async () => {
  const w = await earlier();
  assert.equal((await w.apply()).code, 0);
  await markAsMoved(w);
  w.tofuFails = 'google';
  assert.notEqual((await w.apply()).code, 0);
  assert.equal(await keyTable(w), 'service_runtime');
});

test('once a new revision was asked for, the key table stays when Google can’t say which one serves', async () => {
  const w = await earlier();
  w.onRevision = () => { w.google.token = 'expired'; };
  const failed = await w.apply();
  assert.notEqual(failed.code, 0);
  assert.match(failed.err, /which revision serves couldn't be read, so the table stays there/);
  assert.equal(await keyTable(w), 'service_runtime');
});

/** A move to another region with Discord, whose last checks failed, and whose old service somebody then opened by hand. */
async function reopened(): Promise<FakeWorld> {
  const w = await earlier();
  w.configure({ region: EAST, ways: ['google', 'discord'], owner: { 'user-id': IDS.user } });
  w.environment['DISCORD_SIGN_IN_CLIENT_SECRET'] = DISCORD_CLIENT.secret;
  w.misbehave = () => new Response(null, { status: 500 });
  const failed = await w.apply('--new-api');
  assert.equal(failed.code, 5, failed.err);
  assert.match(failed.out, /has moved to the membership Action/);
  w.misbehave = undefined;
  oldRegion(w).ingress = OPEN;
  w.google.ingressChanges.length = 0;
  w.auth0.writes.length = 0;
  return w;
}

test('an old region that was opened again is closed before Auth0 is touched, and the entry stays in', async () => {
  const w = await reopened();
  let least = 1;
  let atFirstWrite: string | undefined;
  w.auth0.onWrite = () => {
    atFirstWrite ??= oldRegion(w).ingress;
    least = Math.min(least, entries(w).length);
  };
  const next = await w.apply('--new-api');
  assert.equal(next.code, 0, next.err);
  assert.equal(atFirstWrite, CLOSED);
  assert.equal(least, 1);
  assert.equal(w.google.ingressChanges[0], `us-west1 ${CLOSED}`);
  assert.doesNotMatch(next.out, /has moved/);
  assert.equal(w.service('us-west1'), undefined);
});

test('when an old region that was opened again can’t be closed, the entry comes out, and goes in again once it can', async () => {
  const w = await reopened();
  w.google.faults.ingressFails = true;
  const failed = await w.apply('--new-api');
  assert.equal(failed.code, 5, failed.err);
  assert.match(failed.err, /The service in us-west1 runs an earlier version's revision and couldn't be closed[^]*entry isn't in the membership Action now/);
  assert.deepEqual(entries(w), []);
  // An entry that can't be taken out either is said, with what the owner has to do.
  w.google.faults.ingressFails = false;
  w.misbehave = () => new Response(null, { status: 500 });
  assert.equal((await w.apply('--new-api')).code, 5);
  assert.deepEqual(entries(w), [w.audience(EAST)]);
  oldRegion(w).ingress = OPEN;
  w.google.faults.ingressFails = true;
  w.auth0.faults.writeFails = 'PATCH actions/';
  const both = await w.apply('--new-api');
  assert.equal(both.code, 5, both.err);
  assert.match(both.err, /couldn't be taken out of the membership Action either[^]*Close it in Google Cloud's console/);
  w.google.faults.ingressFails = false;
  w.auth0.faults.writeFails = '';
  w.misbehave = undefined;
  const last = await w.apply('--new-api');
  assert.equal(last.code, 0, last.err);
  assert.deepEqual(entries(w), [w.audience(EAST)]);
});

test('the entry comes out of the Action that runs, though an earlier run saved the settings without it and couldn’t deploy them', async () => {
  const w = await reopened();
  const saved = (): string[] => entries(w);
  const running = (): string[] => readSettings(w.auth0.action!['deployed_version'].code)!.services.map(({ audience }) => audience);
  w.google.faults.ingressFails = true;
  w.auth0.faults.writeFails = `POST actions/actions/${w.auth0.action!['id']}/deploy`;
  const undeployed = await w.apply('--new-api');
  assert.equal(undeployed.code, 5, undeployed.err);
  assert.match(undeployed.err, /couldn't be taken out of the membership Action either/);
  assert.deepEqual([saved(), running()], [[], [w.audience(EAST)]]);
  // Again, with the entry gone from what is saved before the run begins.
  const again = await w.apply('--new-api');
  assert.equal(again.code, 5, again.err);
  assert.match(again.err, /couldn't be taken out of the membership Action either/);
  assert.doesNotMatch(again.err, /so nobody can sign in/);
  w.auth0.faults.writeFails = '';
  const out = await w.apply('--new-api');
  assert.equal(out.code, 5, out.err);
  assert.match(out.err, /entry isn't in the membership Action now, so nobody can sign in/);
  assert.deepEqual([saved(), running()], [[], []]);
});

test('a run back in the old region closes it first, and opens it only with a revision of this version', async () => {
  const w = await reopened();
  w.configure({ ways: ['google', 'discord'], owner: { 'user-id': IDS.user } });
  let atFirstWrite: string | undefined;
  let atRevision: string | undefined;
  w.auth0.onWrite = () => { atFirstWrite ??= oldRegion(w).ingress; };
  w.onRevision = () => { atRevision ??= oldRegion(w).ingress; };
  const back = await w.apply('--new-api');
  assert.equal(back.code, 0, back.err);
  assert.deepEqual([atFirstWrite, atRevision], [CLOSED, CLOSED]);
  assert.equal(oldRegion(w).ingress, OPEN);
  assert.equal(oldRegion(w).ready, 2);
  assert.equal(await keyTable(w), 'service_runtime');
  assert.equal(w.service(EAST), undefined);
});

test('the next steps are printed by the run that finishes a move to another region, when Google’s answer to the closing was lost', async () => {
  const w = await leavingItsRegion();
  w.onRevision = () => { w.google.faults.ingressAnswerIsLost = true; };
  const cut = await w.apply('--new-api');
  assert.equal(cut.code, 5, cut.err);
  assert.doesNotMatch(cut.out, /has moved/);
  w.onRevision = () => {};
  w.google.faults.ingressAnswerIsLost = false;
  const next = await w.apply('--new-api');
  assert.equal(next.code, 0, next.err);
  assert.match(next.out, /has moved to the membership Action/);
});

test('--adopt lists the pooled address that the run goes on to delete', async () => {
  const w = await earlier();
  rmSync(w.stateDir, { recursive: true });
  w.answers = ['no'];
  const refused = await w.apply('--adopt');
  assert.equal(refused.code, 3);
  assert.match(refused.err, new RegExp(`the login's pooled address, which is deleted once a new revision serves, ${w.name}-database-url`));
  assert.match(refused.err, new RegExp(`${w.name}-script-credential`));
  assert.ok(pooled(w));
  w.answers = ['yes'];
  const adopted = await w.apply('--adopt');
  assert.equal(adopted.code, 0, adopted.err);
  assert.ok(!pooled(w));
});
