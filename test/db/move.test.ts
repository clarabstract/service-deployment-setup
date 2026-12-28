// The move of a service that an earlier version put online, with its own
// membership stub, to the membership Action: its order, what stays, and what
// a run that stops halfway leaves for the next one.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CHAT_APP } from '../../src/auth0/apps.ts';
import { ROLES } from '../support/cluster.ts';
import { makeItAnEarlierVersions } from '../support/earlier-version.ts';
import { DISCORD_CLIENT, IDS, OWNER, type FakeWorld } from '../support/fake-world.ts';
import { worlds } from '../support/worlds.ts';

const makeWorld = worlds('move');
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
  w.onRevision = () => {};
  w.auth0.faults.writeFails = '';
  const next = await w.apply();
  assert.equal(next.code, 0, next.err);
  await isMoved(w);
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
