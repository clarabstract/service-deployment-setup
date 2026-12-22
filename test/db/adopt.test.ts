import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { worlds } from '../support/worlds.ts';

const makeWorld = worlds('adopt');

test('a lost folder refuses the run, and --adopt takes everything back after a yes', async () => {
  const w = await makeWorld();
  await w.apply();
  const old = { database: w.secret('database-url'), script: w.secret('script-credential') };
  const ids = w.auth0.clients.map((c) => c['client_id']);
  rmSync(w.stateDir, { recursive: true });
  const before = w.snapshot();
  const refused = await w.apply();
  assert.equal(refused.code, 3);
  assert.match(refused.err, /--adopt takes them back/);
  w.answers = ['y'];
  assert.equal((await w.apply('--adopt')).code, 3);
  assert.equal(w.snapshot(), before);

  w.answers = ['yes'];
  const adopted = await w.apply('--adopt');
  assert.equal(adopted.code, 0, adopted.err);
  assert.match(adopted.err, /the project wish-\S+, ID proj_\d+, made 2026-01-02/);
  assert.match(adopted.out, /there is no sign-in record/);
  assert.deepEqual(w.auth0.clients.map((c) => c['client_id']), ids);
  assert.equal(w.neon.projects.length, 1);
  assert.notEqual(w.secret('database-url'), old.database);
  assert.notEqual(w.secret('script-credential'), old.script);
  assert.equal((await w.apply()).code, 0);
});

test('refusing to adopt closes nothing, even when an earlier run was cut short', async () => {
  const w = await makeWorld();
  await w.apply();
  rmSync(w.stateDir, { recursive: true });
  mkdirSync(w.stateDir);
  writeFileSync(`${w.stateDir}/opened-for-checks.json`, '{}');
  const result = await w.apply('--adopt');
  assert.equal(result.code, 3);
  assert.match(result.err, /ended before it could close/);
  assert.equal(w.service()!.ingress, 'INGRESS_TRAFFIC_ALL');
});

test('a service found closed stays closed until a sign-in check has passed', async () => {
  const w = await makeWorld();
  await w.apply();
  w.service()!.ingress = 'INGRESS_TRAFFIC_INTERNAL_ONLY';
  rmSync(w.stateDir, { recursive: true });
  w.answers = ['yes'];
  const result = await w.apply('--adopt');
  assert.equal(result.code, 5);
  assert.match(result.err, /stays closed/);
  assert.ok(w.record('failed-sign-in.json') !== undefined);
  assert.equal(w.service()!.ingress, 'INGRESS_TRAFFIC_INTERNAL_ONLY');
});

test('without the Neon project, or with two of a name, nothing is taken back', async () => {
  const w = await makeWorld();
  await w.apply();
  rmSync(w.stateDir, { recursive: true });
  const project = w.neon.projects[0]!;
  w.neon.projects = [];
  assert.match((await w.apply('--adopt')).err, /never puts an empty database/);
  w.neon.projects = [project, { ...project, id: 'proj_two' }];
  const two = await w.apply('--adopt');
  assert.equal(two.code, 3);
  assert.match(two.err, /2 projects named/);
  assert.equal(w.questions.length, 0);
  assert.equal((await w.apply('--adopt', '--new-api')).code, 2);
});
