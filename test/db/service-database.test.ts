import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import type { Sql } from 'postgres';
import type { MigrationFile } from '../../src/database/migration-files.ts';
import { ServiceDatabase } from '../../src/database/service-database.ts';
import { clusterSql, createTestDatabase, type TestDatabase } from '../support/cluster.ts';

const LOGIN = 'wish-login';
const target = { login: LOGIN, schemas: ['app', 'public'] };
let n = 0;
let ownerRole: string;
let db: TestDatabase;
let owner: Sql;
const open: TestDatabase[] = [];

const migration = (sql: string, name = `${String(++n).padStart(4, '0')}.sql`): MigrationFile => ({ name, sql, hash: name });

const TABLES = `
CREATE SCHEMA app;
CREATE TYPE app.colour AS ENUM ('red');
CREATE TABLE app.item (tenant_id uuid NOT NULL, id bigserial, n int GENERATED ALWAYS AS IDENTITY, PRIMARY KEY (tenant_id, id));
CREATE TABLE app.part (tenant_id uuid NOT NULL, d date) PARTITION BY RANGE (d);
CREATE TABLE app.part_a PARTITION OF app.part DEFAULT;
CREATE TABLE app.country (code text PRIMARY KEY, s serial);
CREATE VIEW app.safe WITH (security_invoker = on) AS SELECT * FROM app.item;
CREATE VIEW app.unsafe AS SELECT * FROM app.item;
CREATE MATERIALIZED VIEW app.mat AS SELECT * FROM app.country;
CREATE FUNCTION app.f() RETURNS int LANGUAGE sql AS 'select 1';`;

before(async () => {
  // As Neon's API makes the owner: it may make roles, and gets round row-level security.
  ownerRole = `neon_owner_${process.pid}`;
  await clusterSql(`CREATE ROLE ${ownerRole} LOGIN PASSWORD '${ownerRole}' CREATEROLE CREATEDB BYPASSRLS`);
});

beforeEach(async () => {
  await Promise.all(open.splice(0).map((d) => d.drop()));
  await clusterSql(`DROP ROLE IF EXISTS "${LOGIN}"`);
  db = await createTestDatabase('setup');
  open.push(db);
  await clusterSql(`ALTER DATABASE ${db.name} OWNER TO ${ownerRole}; GRANT TEMPORARY ON DATABASE ${db.name} TO PUBLIC`);
  owner = db.connect(ownerRole, { max: 1, prepare: false });
});

after(async () => {
  await Promise.all(open.map((d) => d.drop()));
  await clusterSql(`DROP ROLE IF EXISTS "${LOGIN}"; DROP ROLE IF EXISTS ${ownerRole}`);
});

async function setUp(files: MigrationFile[]): Promise<ServiceDatabase> {
  const service = new ServiceDatabase(owner, target);
  await service.prepareRecord();
  await service.migrate(files);
  await service.requireSchemas();
  await service.makeKeyTable();
  if (!(await service.loginExists())) await service.setLoginPassword('aB3-xyz_12345');
  await service.setLoginSettings();
  await service.setRights();
  return service;
}

const rights = async (table: string): Promise<string> => {
  const [row] = await owner<{ r: string }[]>`
    select coalesce(string_agg(x.privilege_type, ',' order by x.privilege_type), '') as r
    from pg_class c, aclexplode(c.relacl) x where c.oid = ${table}::regclass and x.grantee = ${`"${LOGIN}"`}::regrole`;
  return row!.r;
};

test('the login gets its rights by kind of object, and the read-back passes', async () => {
  const service = await setUp([migration(TABLES)]);
  await service.checkRights();
  for (const [table, expected] of Object.entries({
    'app.item': 'DELETE,INSERT,SELECT,UPDATE', 'app.part': 'DELETE,INSERT,SELECT,UPDATE', 'app.part_a': 'DELETE,INSERT,SELECT,UPDATE',
    'app.item_id_seq': 'USAGE', 'app.country': 'SELECT', 'app.country_s_seq': '', 'app.safe': 'SELECT', 'app.unsafe': '', 'app.mat': '',
    'app.idempotency_key': 'INSERT,SELECT,UPDATE', 'service_deployment_setup.applied_migrations': '',
  })) {
    assert.equal(await rights(table), expected, table);
  }
  const login = db.connect(LOGIN, { password: 'aB3-xyz_12345', max: 1 });
  assert.equal((await login`show idle_in_transaction_session_timeout`)[0]!['idle_in_transaction_session_timeout'], '1min');
  assert.equal((await login`show statement_timeout`)[0]!['statement_timeout'], '1min');
  assert.equal((await owner`show statement_timeout`)[0]!['statement_timeout'], '0');
  await assert.rejects(login`create temporary table x (i int)`, { code: '42501' });
  await assert.rejects(login`select * from service_deployment_setup.applied_migrations`, { code: '42501' });
});

test('a second run changes nothing and leaves no mark', async () => {
  const files = [migration(TABLES)];
  const first = await setUp(files);
  assert.equal(await first.isMarkedChanged(), true);
  await first.clearMark();
  const second = await setUp([]);
  assert.deepEqual(second.takeChanges(), []);
  assert.equal(await second.isMarkedChanged(), false);
});

test('a changed right is marked and put right', async () => {
  const service = await setUp([migration(TABLES)]);
  await service.clearMark();
  await owner.unsafe(`GRANT TRUNCATE ON app.item TO "${LOGIN}"`);
  await assert.rejects(service.checkRights(), { code: 5, message: /TRUNCATE on table app\.item/ });
  await service.setRights();
  assert.equal(await service.isMarkedChanged(), true);
  await service.checkRights();
});

test('a migration that fails is undone, and the ones before it stay', async () => {
  const service = new ServiceDatabase(owner, target);
  await service.prepareRecord();
  const files = [migration(TABLES, 'a.sql'), migration('create table app.half (i int); select 1/0', 'b.sql'), migration('select 1', 'c.sql')];
  await assert.rejects(service.migrate(files), { code: 4, message: /b\.sql failed.*22012/s });
  assert.deepEqual((await service.appliedMigrations()).map((m) => m.name), ['a.sql']);
  assert.equal((await owner`select to_regclass('app.half') is null as gone`)[0]!['gone'], true);
  assert.equal(await service.isMarkedChanged(), true);
});

test('a transaction statement a DO block hides fails in the database', async () => {
  const service = new ServiceDatabase(owner, target);
  await service.prepareRecord();
  await assert.rejects(service.migrate([migration('DO $$ BEGIN COMMIT; END $$')]), { code: 4 });
  await assert.rejects(service.migrate([migration('create index concurrently x on t (i)')]), { code: 4 });
});

test('a session setting or role one file leaves does not reach the next', async () => {
  const service = new ServiceDatabase(owner, target);
  await service.prepareRecord();
  await service.migrate([migration(`${TABLES}; SET search_path TO app; SET standard_conforming_strings TO off`), migration('create table plain (i int)')]);
  assert.equal((await owner`select to_regclass('public.plain') is not null as there`)[0]!['there'], true);
});

test('a missing schema is code 4', async () => {
  await assert.rejects(setUp([migration('select 1')]), { code: 4, message: /app/ });
});

test('a key table that is there is kept with its rows', async () => {
  await setUp([migration(`${TABLES}; CREATE TABLE app.idempotency_key (tenant_id uuid, old int); INSERT INTO app.idempotency_key (old) VALUES (7)`)]);
  assert.equal((await owner`select old from app.idempotency_key`)[0]!['old'], 7);
});

const wrong: [string, string, RegExp][] = [
  ['a role', `CREATE ROLE extra_role; GRANT extra_role TO "${LOGIN}"`, /in the role extra_role/],
  ['an attribute', `ALTER ROLE "${LOGIN}" CREATEROLE`, /CREATEROLE/],
  ['a setting', `ALTER ROLE "${LOGIN}" SET search_path TO x`, /setting of its own, search_path/],
  ['an owned table', `CREATE TABLE app.mine (i int); ALTER TABLE app.mine OWNER TO "${LOGIN}"`, /owns table app\.mine/],
  ['a right through PUBLIC on a table', 'GRANT SELECT ON app.mat TO PUBLIC', /SELECT on materialized view app\.mat through PUBLIC/],
  ['TEMPORARY through PUBLIC', 'GRANT TEMPORARY ON DATABASE :db TO PUBLIC', /TEMPORARY on database/],
  ['CREATE through PUBLIC', 'GRANT CREATE ON SCHEMA app TO PUBLIC', /CREATE on schema app through PUBLIC/],
  ['a column right', `GRANT UPDATE (code) ON app.country TO "${LOGIN}"`, /UPDATE on column app\.country\.code/],
  ['a right to grant', `GRANT SELECT ON app.country TO "${LOGIN}" WITH GRANT OPTION`, /may grant/],
  ['a right outside the named schemas', `CREATE SCHEMA other; CREATE TABLE other.t (i int); GRANT SELECT ON other.t TO "${LOGIN}"`, /right on table other\.t/],
  ['a right through PUBLIC outside the named schemas', 'CREATE SCHEMA other; CREATE TABLE other.t (i int); GRANT SELECT ON other.t TO PUBLIC', /SELECT on other\.t through PUBLIC/],
  ['a right on the record', 'GRANT USAGE ON SCHEMA service_deployment_setup TO PUBLIC', /USAGE on schema service_deployment_setup/],
  ['a definer function', "CREATE FUNCTION app.d() RETURNS int LANGUAGE sql SECURITY DEFINER AS 'select 1'", /app\.d\(\) is SECURITY DEFINER/],
  ['a lost right', `REVOKE DELETE ON app.item FROM "${LOGIN}"`, /lacks DELETE/],
];
for (const [what, sql, expected] of wrong) {
  test(`the read-back finds ${what}`, async () => {
    const service = await setUp([migration(TABLES)]);
    await db.asSuperuser(sql.replaceAll(':db', db.name));
    await assert.rejects(service.checkRights(), { code: 5, message: expected });
    if (what === 'a role') await db.asSuperuser('DROP ROLE extra_role');
  });
}

test('a password in a failed statement is not in the error', async () => {
  const service = new ServiceDatabase(db.connect('service_login', { max: 1 }), target);
  await assert.rejects(service.setLoginPassword('hunter2-hunter2'), (error: Error) => {
    assert.match(error.message, /42501/);
    assert.doesNotMatch(error.message + String(error.stack), /hunter2/);
    assert.equal(error.cause, undefined);
    return true;
  });
});

test('a database default can’t make the server read a file’s strings differently', async () => {
  const sql = String.raw`SELECT 'x\' || ' ; COMMIT; CREATE TABLE public.escaped (id int); BEGIN; SELECT ' || ' ';`;
  await setUp([migration(TABLES)]);
  await db.asSuperuser(`ALTER DATABASE "${db.name}" SET standard_conforming_strings = off`);
  const fresh = db.connect(ownerRole, { max: 1, prepare: false });
  await new ServiceDatabase(fresh, target).migrate([{ name: '0009_escape.sql', sql, hash: 'h' }]);
  assert.equal((await owner`select 1 from pg_class where relname = 'escaped'`).length, 0);
});
