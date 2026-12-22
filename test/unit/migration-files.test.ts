import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import { IDEMPOTENCY_KEY_TABLE_SQL } from 'graphql-command-runner';
import { pendingMigrations, readMigrationFiles } from '../../src/database/migration-files.ts';
import { migrationProblems } from '../../src/database/migration-rules.ts';

const root = mkdtempSync(path.join(tmpdir(), 'migrations-'));
after(() => rmSync(root, { recursive: true, force: true }));
let n = 0;
const folder = (files: Record<string, string>): string => {
  const service = path.join(root, String(++n));
  mkdirSync(path.join(service, 'migrations'), { recursive: true });
  for (const [name, sql] of Object.entries(files)) writeFileSync(path.join(service, 'migrations', name), sql);
  return service;
};

test('SQL a migration may hold', async () => {
  for (const sql of [
    IDEMPOTENCY_KEY_TABLE_SQL,
    'savepoint a; rollback to a; release a',
    'revoke all on schema public from public',
    "create function f() returns int language sql security invoker as 'select 1'",
    "select 'grant select on t to x; commit;'",
    'create function f() returns int begin atomic select 1; end',
    'create role r',
    '',
  ]) {
    assert.deepEqual(await migrationProblems(sql), [], sql);
  }
});

test('SQL a migration may not hold', async () => {
  for (const sql of [
    'begin', 'start transaction', 'commit', 'end', 'rollback', 'abort', "prepare transaction 'x'", "commit prepared 'x'", 'commit and chain',
    "create function f() returns int language sql security definer as 'select 1'",
    "create or replace procedure p() language sql as 'select 1' security definer",
    'alter function f() security definer', 'alter routine f() external security definer', 'alter procedure p() security definer',
    'grant select on t to x', 'grant a to b', 'create schema s create table t(i int) grant select on t to x',
    'alter default privileges grant select on tables to x', 'alter default privileges revoke all on tables from x',
    'create role a in role b', 'create role a role b', 'create role a admin b', 'alter group g add user u',
    'alter extension x add function f()', 'alter extension x drop table t',
    'copy t from stdin', 'copy t to stdout', '\\d', 'selec 1',
  ]) {
    assert.notDeepEqual(await migrationProblems(sql), [], sql);
  }
});

test('files come in byte order, and only .sql ones', async () => {
  const files = await readMigrationFiles(folder({ 'b.sql': 'select 1', 'C.sql': 'select 2', 'a.sql': 'select 3', 'x.txt': 'selec', 'é.sql': 'select 4' }));
  assert.deepEqual(files.map((f) => f.name), ['C.sql', 'a.sql', 'b.sql', 'é.sql']);
});

test('a missing or empty folder, a bad file and a folder that leads out end with code 2', async () => {
  const bare = path.join(root, 'bare');
  mkdirSync(bare);
  await assert.rejects(readMigrationFiles(bare), { code: 2 });
  await assert.rejects(readMigrationFiles(folder({ 'x.txt': '' })), { code: 2 });
  await assert.rejects(readMigrationFiles(folder({ 'a.sql': 'select 1', 'b.sql': 'commit' })), { code: 2, message: /b\.sql: begins or ends/ });
  const linked = path.join(root, 'linked');
  mkdirSync(linked);
  symlinkSync(path.join(folder({ 'a.sql': 'select 1' }), 'migrations'), path.join(linked, 'migrations'), 'junction');
  await assert.rejects(readMigrationFiles(linked), { code: 2, message: /leads out/ });
});

test('what was applied has to be there still, unchanged and first', () => {
  const file = (name: string, hash = name) => ({ name, hash, sql: '' });
  assert.deepEqual(pendingMigrations([file('1'), file('2')], [file('1')]).map((f) => f.name), ['2']);
  assert.throws(() => pendingMigrations([file('2')], [file('1')]), { code: 3, message: /gone/ });
  assert.throws(() => pendingMigrations([file('1', 'x')], [file('1')]), { code: 3, message: /changed/ });
  assert.throws(() => pendingMigrations([file('1'), file('2'), file('3')], [file('1'), file('3')]), { code: 3, message: /sorts before/ });
});
