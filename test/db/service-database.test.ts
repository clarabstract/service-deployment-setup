import assert from 'node:assert/strict';
import { after, before, beforeEach, test } from 'node:test';
import type { Sql } from 'postgres';
import type { MigrationFile } from '../../src/database/migration-files.ts';
import type { RightsTarget } from '../../src/database/login-rights.ts';
import { ServiceDatabase } from '../../src/database/service-database.ts';
import type { SharedTable } from '../../src/service-code/runtime-schemas.ts';
import { clusterSql, createTestDatabase, type TestDatabase } from '../support/cluster.ts';

const LOGIN = 'wish-login';
const target: RightsTarget = { login: LOGIN, schemas: ['app', 'public'], sharedTables: [] };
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

async function setUp(files: MigrationFile[], wanted: RightsTarget = target): Promise<ServiceDatabase> {
  const service = new ServiceDatabase(owner, wanted);
  await service.prepareRecord();
  if (!(await service.loginExists())) await service.setLoginPassword('aB3-xyz_12345');
  await service.setLoginSettings();
  await service.makeRuntimeTables();
  await service.migrate(files);
  await service.requireSchemas();
  await service.checkRuntimeTables();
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
    'service_runtime.idempotency_key': 'INSERT,SELECT,UPDATE', 'service_runtime.operation_run': 'INSERT', 'service_deployment_setup.applied_migrations': '',
    'record_history.kept_name': 'SELECT', 'record_history.record_version': 'INSERT,SELECT', 'record_history.shared_record_version': 'INSERT,SELECT',
  })) {
    assert.equal(await rights(table), expected, table);
  }
  const login = db.connect(LOGIN, { password: 'aB3-xyz_12345', max: 1 });
  assert.equal((await login`show idle_in_transaction_session_timeout`)[0]!['idle_in_transaction_session_timeout'], '1min');
  assert.equal((await login`show statement_timeout`)[0]!['statement_timeout'], '1min');
  assert.equal((await owner`show statement_timeout`)[0]!['statement_timeout'], '0');
  await assert.rejects(login`create temporary table x (i int)`, { code: '42501' });
  await assert.rejects(login`select * from service_deployment_setup.applied_migrations`, { code: '42501' });
  await login`set app.tenant_id = '00000000-0000-0000-0000-000000000001'`;
  await assert.rejects(login`select * from service_runtime.operation_run`, { code: '42501' });
  await assert.rejects(login`delete from record_history.record_version`, { code: '42501' });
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

const OLD_KEY_TABLE = `${TABLES}; CREATE TABLE app.idempotency_key (tenant_id uuid, old int); INSERT INTO app.idempotency_key (old) VALUES (7)`;
const whereIsTheKeyTable = async (): Promise<string[]> =>
  (await owner<{ s: string }[]>`select n.nspname as s from pg_class c join pg_namespace n on n.oid = c.relnamespace where c.relname = 'idempotency_key'`).map(({ s }) => s);

test('a key table of an earlier version is moved with its rows, and back until a new revision serves', async () => {
  await owner.unsafe(OLD_KEY_TABLE);
  const service = await setUp([]);
  await service.checkRights();
  assert.deepEqual(await whereIsTheKeyTable(), ['service_runtime']);
  assert.equal(await service.isMarkedChanged(), true);
  assert.equal((await owner`select old from service_runtime.idempotency_key`)[0]!['old'], 7);
  assert.equal(await rights('service_runtime.idempotency_key'), 'INSERT,SELECT,UPDATE');
  // Another run, after one that was killed, still knows where it was.
  const next = new ServiceDatabase(owner, target);
  await next.moveKeyTableBack();
  assert.deepEqual(await whereIsTheKeyTable(), ['app']);
  assert.equal((await owner`select old from app.idempotency_key`)[0]!['old'], 7);
  assert.match(next.takeChanges().join(), /moved the table idempotency_key back to app/);
  assert.equal(await rights('app.idempotency_key'), 'INSERT,SELECT,UPDATE');
  await next.moveKeyTableBack();
  const last = await setUp([]);
  await last.clearMark();
  await last.moveKeyTableBack();
  assert.deepEqual(await whereIsTheKeyTable(), ['service_runtime']);
});

test('moving back before anything was set up does nothing', async () => {
  const service = new ServiceDatabase(owner, target);
  await service.moveKeyTableBack();
  assert.deepEqual(service.takeChanges(), []);
});

test('a runtime table in a schema of the service’s too is code 5 and named', async () => {
  for (const table of ['idempotency_key', 'operation_run']) {
    await assert.rejects(setUp([migration(`CREATE SCHEMA IF NOT EXISTS app; CREATE TABLE app.${table} (i int)`)]), { code: 5, message: new RegExp(`app\\.${table}`) });
    await owner.unsafe(`DROP TABLE app.${table}`);
  }
});

test('a schema of the runtime’s, or something in one, that another role owns is code 5', async () => {
  const service = await setUp([migration(TABLES)]);
  await service.checkRuntimeTables();
  await db.asSuperuser('CREATE TABLE service_runtime.extra (i int); ALTER TABLE service_runtime.extra OWNER TO table_owner');
  await assert.rejects(service.checkRuntimeTables(), { code: 5, message: /service_runtime\.extra belongs to table_owner/ });
  await db.asSuperuser('DROP TABLE service_runtime.extra; ALTER SCHEMA record_history OWNER TO table_owner');
  await assert.rejects(service.checkRuntimeTables(), { code: 5, message: /schema record_history belongs to table_owner/ });
});

test('a migration can change the runtime’s rights by mistake, and they are put right', async () => {
  const service = await setUp([migration(TABLES)]);
  await service.clearMark();
  await owner.unsafe(`GRANT SELECT, DELETE ON service_runtime.operation_run TO "${LOGIN}"; GRANT UPDATE ON record_history.record_version TO "${LOGIN}"`);
  await assert.rejects(service.checkRights(), { code: 5, message: /DELETE on table service_runtime\.operation_run[^]*SELECT on table service_runtime|UPDATE on table record_history/ });
  await service.setRights();
  assert.equal(await service.isMarkedChanged(), true);
  await service.checkRights();
  assert.equal(await rights('service_runtime.operation_run'), 'INSERT');
});

test('a history another version made isn’t changed, and is code 4', async () => {
  const service = await setUp([migration(TABLES)]);
  await owner.unsafe("CREATE OR REPLACE FUNCTION record_history.installed_format() RETURNS text LANGUAGE sql IMMUTABLE AS $$select '99'$$");
  await assert.rejects(service.setRights(), { code: 4, message: /RH101/ });
});

test('the database has to take more than two instances’ connections and the setup’s', async () => {
  const service = new ServiceDatabase(owner, target);
  const [row] = await owner<{ n: number }[]>`select current_setting('max_connections')::int - current_setting('superuser_reserved_connections')::int as n`;
  const fits = Math.ceil((row!.n - 2) / 2) - 1;
  await service.requireConnections(fits);
  await assert.rejects(service.requireConnections(fits + 1), { code: 4, message: /needs more than/ });
});

const shared = (name: string, rest: Partial<SharedTable> = {}): RightsTarget => ({ ...target, sharedTables: [{ name, insert: [], update: [], delete: [], ...rest }] });

const SECURED = (table: string): string => `ALTER TABLE ${table} ENABLE ROW LEVEL SECURITY, FORCE ROW LEVEL SECURITY;`;

test('a shared table gets the rights its list asks for, and loses one no longer listed', async () => {
  const service = await setUp([migration(TABLES + SECURED('app.country'))], shared('country', { insert: 'everyone', update: ['ADMIN'], delete: ['ADMIN'] }));
  await service.checkRights();
  assert.equal(await rights('app.country'), 'DELETE,INSERT,SELECT,UPDATE');
  await (await setUp([], shared('country', { insert: ['CHAT'] }))).checkRights();
  assert.equal(await rights('app.country'), 'INSERT,SELECT');
  await (await setUp([], shared('country'))).checkRights();
  assert.equal(await rights('app.country'), 'SELECT');
  await setUp([], shared('country', { delete: ['ADMIN'] }));
  await (await setUp([], target)).checkRights();
  assert.equal(await rights('app.country'), 'SELECT');
});

test('a shared table is the first thing of exactly that name in the service’s schemas, or code 4', async () => {
  const files = `${TABLES}
    CREATE TABLE public.country (code text); CREATE TABLE app."Odd ""name" (i int);
    CREATE VIEW app.region AS SELECT 1; CREATE TABLE public.region (i int);
    ${['app.country', 'app."Odd ""name"', 'public.region', 'app.item', 'app.part_a'].map(SECURED).join('\n')}`;
  await (await setUp([migration(files)], shared('country', { insert: 'everyone' }))).checkRights();
  assert.equal(await rights('app.country'), 'INSERT,SELECT');
  assert.equal(await rights('public.country'), 'SELECT');
  await (await setUp([], shared('Odd "name', { update: ['ADMIN'] }))).checkRights();
  assert.equal(await rights('app."Odd ""name"'), 'SELECT,UPDATE');
  for (const [name, expected] of [
    ['region', /app\.region, .* isn't an ordinary table/], ['item', /app\.item, .* has a tenant_id/], ['part', /isn't an ordinary table/], ['part_a', /is a partition/],
    ['Country', /none of the service's schemas has the shared table Country/], ['operation_run', /none of the service's schemas/],
  ] as const) {
    await assert.rejects(setUp([], shared(name, { insert: 'everyone' })), { code: 4, message: expected }, name);
  }
  assert.equal(await rights('public.region'), 'SELECT');
});

test('a shared table without forced row-level security, or in an inheritance, is code 4, and no right changes', async () => {
  await setUp([migration(`${TABLES}${SECURED('app.country')}
    CREATE TABLE app.plain (i int); CREATE TABLE app.enabled (i int); ALTER TABLE app.enabled ENABLE ROW LEVEL SECURITY;
    CREATE TABLE app.forced (i int); ALTER TABLE app.forced FORCE ROW LEVEL SECURITY;
    CREATE TABLE app.parent (i int); CREATE TABLE app.child () INHERITS (app.parent);${SECURED('app.parent')}${SECURED('app.child')}`)]);
  await owner.unsafe(`GRANT DELETE ON app.country TO "${LOGIN}"`);
  for (const [name, expected] of [
    ['plain', /row-level security/], ['enabled', /row-level security/], ['forced', /row-level security/],
    ['parent', /inherits or is inherited from/], ['child', /inherits or is inherited from/], ['absent', /none of the service's schemas/],
  ] as const) {
    const both = { ...target, sharedTables: ['country', name].map((one) => ({ name: one, insert: 'everyone' as const, update: [], delete: [] })) };
    await assert.rejects(setUp([], both), { code: 4, message: expected }, name);
    assert.equal(await rights('app.country'), 'DELETE,SELECT', name);
  }
});

test('more on a shared table than its list says is code 5, whatever the login has it through', async () => {
  const service = await setUp([migration(TABLES + SECURED('app.country'))], shared('country', { insert: ['ADMIN'] }));
  await service.checkRights();
  for (const [give, take, expected] of [
    [`GRANT DELETE ON app.country TO "${LOGIN}"`, `REVOKE DELETE ON app.country FROM "${LOGIN}"`, /than its list says: DELETE/],
    ['GRANT UPDATE ON app.country TO PUBLIC', 'REVOKE UPDATE ON app.country FROM PUBLIC', /than its list says: UPDATE/],
    ['GRANT UPDATE (code) ON app.country TO PUBLIC', 'REVOKE UPDATE (code) ON app.country FROM PUBLIC', /than its list says: UPDATE/],
    [`GRANT pg_write_all_data TO "${LOGIN}"`, `REVOKE pg_write_all_data FROM "${LOGIN}"`, /than its list says: DELETE, UPDATE/],
  ] as const) {
    await db.asSuperuser(give);
    await assert.rejects(service.checkRights(), { code: 5, message: expected }, give);
    await db.asSuperuser(take);
  }
  await service.checkRights();
  await owner.unsafe('ALTER TABLE app.country NO FORCE ROW LEVEL SECURITY');
  await assert.rejects(service.checkRights(), { code: 5, message: /row-level security/ });
});

test('a table that a tenant’s table inherits from gives the login nothing, however far up it is', async () => {
  const service = await setUp([migration(`${TABLES}
    CREATE TABLE app.top (i int); CREATE TABLE app.middle () INHERITS (app.top);
    CREATE SCHEMA other; CREATE TABLE other.low (tenant_id uuid) INHERITS (app.middle);
    CREATE TABLE app.base (i int); CREATE TABLE app.plain_child () INHERITS (app.base);`)]);
  await service.checkRights();
  assert.equal(await rights('app.top'), '');
  assert.equal(await rights('app.middle'), '');
  assert.equal(await rights('app.base'), 'SELECT');
  assert.equal(await rights('app.plain_child'), 'SELECT');
  await owner.unsafe(`GRANT SELECT ON app.top TO "${LOGIN}"`);
  await assert.rejects(service.checkRights(), { code: 5, message: /SELECT on table app\.top/ });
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
  ['a lost call to the history', `REVOKE EXECUTE ON ALL FUNCTIONS IN SCHEMA record_history FROM "${LOGIN}"`, /lacks EXECUTE/],
  ['a call to the history through PUBLIC', 'GRANT EXECUTE ON ALL FUNCTIONS IN SCHEMA record_history TO PUBLIC', /EXECUTE on function record_history\.\w+ through PUBLIC/],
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
