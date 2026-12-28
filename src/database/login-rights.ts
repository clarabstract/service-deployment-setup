import { installHistorySql } from 'pg-record-history';
import type { Sql, TransactionSql } from 'postgres';
import { HISTORY_SCHEMA, RUNTIME_SCHEMA, type SharedTable } from '../service-code/runtime-schemas.ts';
import { quoteIdentifier as id } from './sql-text.ts';

type Db = Sql | TransactionSql;

export const SETUP_SCHEMA = 'service_deployment_setup';
export const KEY_TABLE = 'idempotency_key';
export const RUN_TABLE = 'operation_run';
/** What the runner names the tenant of a transaction by. */
const TENANT_SETTING = 'app.tenant_id';

export const historySql = (login: string): string => installHistorySql({ login, tenantSetting: TENANT_SETTING });
/** The login's only settings of its own: the server ends a transaction held open, and a statement no request waits for. */
export const LOGIN_SETTINGS: readonly string[] = ['idle_in_transaction_session_timeout=60s', 'statement_timeout=60s'];

export interface RightsTarget {
  readonly login: string;
  /** The service's own, as the description names them. */
  readonly schemas: readonly string[];
  readonly sharedTables: readonly SharedTable[];
}

interface Relation {
  readonly oid: string;
  readonly schema: string;
  readonly name: string;
  readonly kind: 'tenant' | 'key' | 'run' | 'shared' | 'global' | 'history' | 'history that grows' | 'invoker view' | 'tenant sequence' | 'nothing';
}

const RIGHTS: Readonly<Record<Exclude<Relation['kind'], 'shared'>, readonly string[]>> = {
  tenant: ['SELECT', 'INSERT', 'UPDATE', 'DELETE'],
  key: ['SELECT', 'INSERT', 'UPDATE'],
  // The service can't read back who ran what.
  run: ['INSERT'],
  history: ['SELECT'],
  'history that grows': ['SELECT', 'INSERT'],
  global: ['SELECT'],
  'invoker view': ['SELECT'],
  'tenant sequence': ['USAGE'],
  nothing: [],
};

function rightsOn(relation: Relation, target: RightsTarget): readonly string[] {
  if (relation.kind !== 'shared') return RIGHTS[relation.kind];
  const list = target.sharedTables.find(({ name }) => name === relation.name)!;
  return [
    'SELECT',
    ...(list.insert === 'everyone' || list.insert.length > 0 ? ['INSERT'] : []),
    ...(list.update.length > 0 ? ['UPDATE'] : []),
    ...(list.delete.length > 0 ? ['DELETE'] : []),
  ];
}

/** A listed shared table that the login gets no right on, with why. */
export class UnusableSharedTableError extends Error {}

/**
 * The oid of the table that each name in `sharedTables` stands for: the first
 * thing of exactly that name in the service's schemas that the login may use,
 * whatever its kind, since that is what the service's own statements reach.
 * Checks all of them, so that no right is given when one can't be used.
 *
 * @spec(partly: "framework-runtime:requirements.tenancy.shared-by-every-tenant")
 */
async function findSharedTables(db: Db, target: RightsTarget): Promise<string[]> {
  const schemas = target.schemas as string[];
  const found = await db<{
    name: string; oid: string | null; schema: string | null; kind: string; tenant: boolean; related: boolean; secured: boolean;
  }[]>`
    select wanted.name, c.oid::text, c.nspname as schema, c.relkind as kind,
      exists (select 1 from pg_catalog.pg_attribute a
        where a.attrelid = c.oid and a.attname = 'tenant_id' and a.attnum > 0 and not a.attisdropped) as tenant,
      c.relispartition or exists (select 1 from pg_catalog.pg_inherits i where c.oid in (i.inhrelid, i.inhparent)) as related,
      c.relrowsecurity and c.relforcerowsecurity as secured
    from unnest(${target.sharedTables.map(({ name }) => name)}::text[]) wanted(name)
    left join lateral (
      select c.*, n.nspname from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace
      where c.relname::text = wanted.name and n.nspname = any(${schemas}) and pg_catalog.has_schema_privilege(${target.login}, n.oid, 'USAGE')
      order by array_position(${schemas}::text[], n.nspname::text) limit 1
    ) c on true`;
  const problems = found.flatMap(({ name, oid, schema, kind, tenant, related, secured }) => {
    if (oid === null) return [`none of the service's schemas has the shared table ${name}`];
    const shown = `${schema}.${name}, which the service names as a shared table,`;
    if (kind !== 'r') return [`${shown} isn't an ordinary table`];
    return [
      ...(tenant ? [`${shown} has a tenant_id`] : []),
      ...(related ? [`${shown} is a partition, or inherits or is inherited from`] : []),
      ...(secured ? [] : [`${shown} doesn't have row-level security both enabled and forced`]),
    ];
  });
  if (problems.length > 0) throw new UnusableSharedTableError(problems.join('; '));
  return found.map(({ oid }) => oid!);
}

const TABLE_RIGHTS = ['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER', 'MAINTAIN'];
/** The rights that can be given on one column alone. */
const COLUMN_RIGHTS = ['SELECT', 'INSERT', 'UPDATE', 'REFERENCES'];

/** What the login can really do on each listed shared table beyond its list, whichever role or PUBLIC it has it through. */
async function tooMuchOnSharedTables(db: Db, target: RightsTarget, all: readonly Relation[]): Promise<string[]> {
  const problems: string[] = [];
  for (const relation of all) {
    if (relation.kind !== 'shared') continue;
    const [held] = await db<{ rights: string[] }[]>`
      select array(select r from unnest(${TABLE_RIGHTS}::text[]) r where pg_catalog.has_table_privilege(${target.login}, ${relation.oid}::oid, r)
        union select r from unnest(${COLUMN_RIGHTS}::text[]) r where pg_catalog.has_any_column_privilege(${target.login}, ${relation.oid}::oid, r)) as rights`;
    const listed = rightsOn(relation, target);
    const extra = held!.rights.filter((right) => !listed.includes(right)).sort();
    if (extra.length > 0) problems.push(`the login can do more on the shared table ${relation.schema}.${relation.name} than its list says: ${extra.join(', ')}`);
  }
  return problems;
}

/** Everything table-like in the named schemas and the runtime's own, sorted into the kinds the contract grants by. */
async function relations(db: Db, target: RightsTarget): Promise<Relation[]> {
  const shared = await findSharedTables(db, target);
  return db<Relation[]>`
    with named as (
      select c.oid, n.nspname, c.relname, c.relkind, c.reloptions,
        exists (select 1 from pg_catalog.pg_attribute a
          where a.attrelid = c.oid and a.attname = 'tenant_id' and a.attnum > 0 and not a.attisdropped) as has_tenant
      from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace
      where n.nspname = any(${[...target.schemas, RUNTIME_SCHEMA, HISTORY_SCHEMA]}) and c.relkind in ('r', 'p', 'v', 'm', 'f', 'S')
    ), tenant as (
      select oid from named where relkind in ('r', 'p') and has_tenant and nspname = any(${target.schemas as string[]})
    ), above_tenant as (
      -- Reading one reads its descendants' rows too, past their policies.
      with recursive above as (
        select i.inhparent as oid from pg_catalog.pg_inherits i join pg_catalog.pg_attribute a on a.attrelid = i.inhrelid
        where a.attname = 'tenant_id' and a.attnum > 0 and not a.attisdropped
        union select i.inhparent from pg_catalog.pg_inherits i join above on above.oid = i.inhrelid
      ) select oid from above
    ), tenant_sequence as (
      -- Owned by a tenant table's column (serial, identity).
      select d.objid as oid from pg_catalog.pg_depend d join tenant t on t.oid = d.refobjid
      where d.classid = 'pg_catalog.pg_class'::regclass and d.refclassid = 'pg_catalog.pg_class'::regclass
        and d.refobjsubid > 0 and d.deptype in ('a', 'i')
      union
      -- Or read by a tenant table's column default.
      select d.refobjid from pg_catalog.pg_depend d
        join pg_catalog.pg_attrdef f on f.oid = d.objid join tenant t on t.oid = f.adrelid
      where d.classid = 'pg_catalog.pg_attrdef'::regclass and d.refclassid = 'pg_catalog.pg_class'::regclass
    )
    select oid::text, nspname as schema, relname as name,
      case
        when nspname = ${HISTORY_SCHEMA} then case
          when relkind not in ('r', 'p') then 'nothing'
          when relname in ('record_version', 'shared_record_version') then 'history that grows' else 'history' end
        when nspname = ${RUNTIME_SCHEMA} then case
          when relkind = 'r' and relname = ${KEY_TABLE} then 'key'
          when relkind = 'r' and relname = ${RUN_TABLE} then 'run' else 'nothing' end
        when oid::text = any(${shared}) then 'shared'
        when oid in (select oid from tenant) then 'tenant'
        when oid in (select oid from above_tenant) then 'nothing'
        when relkind in ('r', 'p') then 'global'
        when relkind = 'v' and coalesce((select o.option_value::boolean from pg_catalog.pg_options_to_table(reloptions) o
          where o.option_name = 'security_invoker'), false) then 'invoker view'
        when relkind = 'S' and oid in (select oid from tenant_sequence) then 'tenant sequence'
        else 'nothing'
      end as kind
    from named order by nspname, relname`;
}

const qualified = (relation: Relation): string => `${id(relation.schema)}.${id(relation.name)}`;

/**
 * Takes every right on the database, the named schemas and the runtime's own
 * from the login, gives back what the contract lists, and revokes `TEMPORARY` from `PUBLIC`.
 * Run it in a transaction, so that a service that is answering never sees a
 * moment without its rights.
 */
export async function setLoginRights(tx: TransactionSql, target: RightsTarget): Promise<void> {
  const login = id(target.login);
  const [{ database } = { database: '' }] = await tx<{ database: string }[]>`select current_database() as database`;
  const statements = [
    `REVOKE ALL ON DATABASE ${id(database)} FROM ${login}`,
    `REVOKE TEMPORARY ON DATABASE ${id(database)} FROM PUBLIC`,
    `GRANT CONNECT ON DATABASE ${id(database)} TO ${login}`,
  ];
  for (const schema of [...target.schemas, RUNTIME_SCHEMA, HISTORY_SCHEMA]) {
    statements.push(
      `REVOKE ALL ON ALL TABLES IN SCHEMA ${id(schema)} FROM ${login}`,
      `REVOKE ALL ON ALL SEQUENCES IN SCHEMA ${id(schema)} FROM ${login}`,
      `REVOKE ALL ON ALL ROUTINES IN SCHEMA ${id(schema)} FROM ${login}`,
      `REVOKE ALL ON SCHEMA ${id(schema)} FROM ${login}`,
      `GRANT USAGE ON SCHEMA ${id(schema)} TO ${login}`,
    );
  }
  await tx.unsafe(statements.splice(0).join(';\n'));
  for (const relation of await relations(tx, target)) {
    // The history's own SQL gives the rights there, below.
    if (relation.schema === HISTORY_SCHEMA) continue;
    const rights = rightsOn(relation, target);
    if (rights.length === 0) continue;
    const kind = relation.kind === 'tenant sequence' ? 'SEQUENCE' : 'TABLE';
    statements.push(`GRANT ${rights.join(', ')} ON ${kind} ${qualified(relation)} TO ${login}`);
  }
  await tx.unsafe(statements.join(';\n'));
  await tx.unsafe(historySql(target.login));
}

interface Held {
  /** Such as `table public.item`. */
  readonly object: string;
  readonly oid: string;
  readonly catalog: string;
  readonly right: string;
  readonly through: 'login' | 'PUBLIC';
  readonly grantable: boolean;
}

/** Every right the login has, by itself or through PUBLIC, on the database, the named schemas and all in them. */
async function heldRights(db: Db, target: RightsTarget): Promise<Held[]> {
  const schemas = [...target.schemas, SETUP_SCHEMA, RUNTIME_SCHEMA, HISTORY_SCHEMA];
  return db<Held[]>`
    with login as (select oid from pg_catalog.pg_roles where rolname = ${target.login}),
    namespace as (select * from pg_catalog.pg_namespace where nspname = any(${schemas})),
    object as (
      select 'pg_database' as catalog, d.oid, 'database ' || d.datname as object,
        coalesce(d.datacl, pg_catalog.acldefault('d', d.datdba)) as acl
      from pg_catalog.pg_database d where d.datname = current_database()
      union all
      select 'pg_namespace', n.oid, 'schema ' || n.nspname, coalesce(n.nspacl, pg_catalog.acldefault('n', n.nspowner))
      from namespace n
      union all
      select 'pg_class', c.oid,
        case c.relkind when 'S' then 'sequence ' when 'v' then 'view ' when 'm' then 'materialized view '
          when 'f' then 'foreign table ' else 'table ' end || n.nspname || '.' || c.relname,
        coalesce(c.relacl, pg_catalog.acldefault(case c.relkind when 'S' then 's' else 'r' end::"char", c.relowner))
      from pg_catalog.pg_class c join namespace n on n.oid = c.relnamespace where c.relkind in ('r', 'p', 'v', 'm', 'f', 'S')
      union all
      select 'pg_attribute', c.oid, 'column ' || n.nspname || '.' || c.relname || '.' || a.attname, a.attacl
      from pg_catalog.pg_attribute a join pg_catalog.pg_class c on c.oid = a.attrelid join namespace n on n.oid = c.relnamespace
      where a.attacl is not null and not a.attisdropped
      union all
      select 'pg_proc', p.oid, 'function ' || n.nspname || '.' || p.proname, coalesce(p.proacl, pg_catalog.acldefault('f', p.proowner))
      from pg_catalog.pg_proc p join namespace n on n.oid = p.pronamespace
      union all
      select 'pg_type', t.oid, 'type ' || n.nspname || '.' || t.typname, coalesce(t.typacl, pg_catalog.acldefault('T', t.typowner))
      from pg_catalog.pg_type t join namespace n on n.oid = t.typnamespace
    )
    select o.catalog, o.oid::text, o.object, x.privilege_type as right, x.is_grantable as grantable,
      case when x.grantee = 0 then 'PUBLIC' else 'login' end as through
    from object o cross join lateral pg_catalog.aclexplode(o.acl) x
    where x.grantee = 0 or x.grantee = (select oid from login)
    order by o.object, x.privilege_type, x.grantee`;
}

/** What `installHistorySql` lets the login call. The rest there works for the tables' triggers alone. */
const HISTORY_CALLS = [
  'versions', 'version_at', 'find_version', 'is_shared', 'exact_json', 'digest_of', 'text_edit', 'edited_text', 'difference', 'with_difference',
  'rebuild', 'add_version',
];

async function calledByHistory(db: Db): Promise<ReadonlySet<string>> {
  const rows = await db<{ oid: string }[]>`
    select p.oid::text from pg_catalog.pg_proc p join pg_catalog.pg_namespace n on n.oid = p.pronamespace
    where n.nspname = ${HISTORY_SCHEMA} and p.proname = any(${HISTORY_CALLS})`;
  return new Set(rows.map(({ oid }) => oid));
}

/** What in the runtime's two schemas another role than the tables' owner owns. */
export async function foreignOwners(db: Db): Promise<string[]> {
  const rows = await db<{ object: string; owner: string }[]>`
    with own as (select oid, nspname, nspowner from pg_catalog.pg_namespace where nspname = any(${[RUNTIME_SCHEMA, HISTORY_SCHEMA]}))
    select object, pg_catalog.pg_get_userbyid(owner) as owner from (
      select 'the schema ' || nspname as object, nspowner as owner from own
      union all select n.nspname || '.' || c.relname, c.relowner from pg_catalog.pg_class c join own n on n.oid = c.relnamespace
        where c.relkind in ('r', 'p', 'v', 'm', 'f', 'S')
      union all select 'the function ' || n.nspname || '.' || p.proname, p.proowner from pg_catalog.pg_proc p join own n on n.oid = p.pronamespace
      union all select 'the type ' || n.nspname || '.' || t.typname, t.typowner from pg_catalog.pg_type t join own n on n.oid = t.typnamespace
        where t.typrelid = 0 and t.typelem = 0
    ) o where owner <> (select oid from pg_catalog.pg_roles where rolname = current_user) order by 1`;
  return rows.map(({ object, owner }) => `${object} belongs to ${owner}, and not to the role that owns the tables`);
}

/** Each of the runner's tables that sits in a schema of the service's, where the service would use it in place of the runtime's own. */
export async function runtimeTablesElsewhere(db: Db, target: RightsTarget): Promise<string[]> {
  const rows = await db<{ schema: string; name: string }[]>`
    select n.nspname as schema, c.relname as name from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace
    where n.nspname = any(${target.schemas as string[]}) and c.relname = any(${[KEY_TABLE, RUN_TABLE]}) and c.relkind in ('r', 'p', 'v', 'm', 'f')
    order by array_position(${target.schemas as string[]}::text[], n.nspname::text), 2`;
  return rows.map(({ schema, name }) => `${schema}.${name}`);
}

/** A right PUBLIC has by default on what a migration makes, and the login may keep. */
const PUBLIC_DEFAULTS: Readonly<Record<string, string>> = { pg_proc: 'EXECUTE', pg_type: 'USAGE' };

/**
 * Everything about the login that isn't as the contract's Writes says, and
 * every `SECURITY DEFINER` function no extension owns. Empty when all is
 * well. Only reads.
 */
export async function loginProblems(db: Db, target: RightsTarget): Promise<string[]> {
  const problems: string[] = [];
  const [role] = await db<{ oid: string; attributes: string[]; login: boolean; expires: boolean }[]>`
    select oid::text, rolcanlogin as login, rolvaliduntil is not null as expires,
      array_remove(array[
        case when rolsuper then 'SUPERUSER' end, case when rolbypassrls then 'BYPASSRLS' end,
        case when rolcreaterole then 'CREATEROLE' end, case when rolcreatedb then 'CREATEDB' end,
        case when rolreplication then 'REPLICATION' end], null) as attributes
    from pg_catalog.pg_roles where rolname = ${target.login}`;
  if (role === undefined) return [`there is no login ${target.login}`];
  if (!role.login) problems.push('the login may not log in');
  if (role.expires) problems.push("the login's password has an end date");
  for (const attribute of role.attributes) problems.push(`the login has ${attribute}`);

  const memberships = await db<{ name: string }[]>`
    select r.rolname as name from pg_catalog.pg_auth_members m join pg_catalog.pg_roles r on r.oid = m.roleid
    where m.member = ${role.oid}::oid order by 1`;
  for (const { name } of memberships) problems.push(`the login is in the role ${name}`);

  const settings = await db<{ database: string | null; setting: string }[]>`
    select d.datname as database, unnest(s.setconfig) as setting
    from pg_catalog.pg_db_role_setting s left join pg_catalog.pg_database d on d.oid = s.setdatabase
    where s.setrole = ${role.oid}::oid`;
  for (const wanted of LOGIN_SETTINGS) {
    if (!settings.some((s) => s.database === null && s.setting === wanted)) problems.push(`the login lacks the setting ${wanted}`);
  }
  for (const { database, setting } of settings) {
    if (database === null && LOGIN_SETTINGS.includes(setting)) continue;
    problems.push(`the login has a setting of its own, ${setting.split('=')[0]}`);
  }

  // Shared dependencies name what a role owns, in every database, and each object whose rights mention it.
  const owned = await db<{ object: string }[]>`
    select case when d.dbid in (0, (select oid from pg_catalog.pg_database where datname = current_database()))
        then pg_catalog.pg_describe_object(d.classid, d.objid, d.objsubid) else 'something in another database' end as object
    from pg_catalog.pg_shdepend d
    where d.refclassid = 'pg_catalog.pg_authid'::regclass and d.refobjid = ${role.oid}::oid and d.deptype = 'o'`;
  for (const { object } of owned) problems.push(`the login owns ${object}`);

  const expected = new Map<string, Set<string>>();
  let all: Relation[];
  try {
    all = await relations(db, target);
  } catch (error) {
    // Changed since the rights were given.
    if (error instanceof UnusableSharedTableError) return [...problems, error.message];
    throw error;
  }
  for (const relation of all) expected.set(relation.oid, new Set(rightsOn(relation, target)));
  problems.push(...(await tooMuchOnSharedTables(db, target, all)));
  const held = await heldRights(db, target);
  const named = new Set([...target.schemas, RUNTIME_SCHEMA, HISTORY_SCHEMA].map((schema) => `schema ${schema}`));
  const missing = new Map([...expected].map(([oid, rights]) => [oid, new Set(rights)]));
  let mayConnect = false;
  const mayUse = new Set<string>();
  const historyFunctions = await calledByHistory(db);
  const mayCall = new Set<string>();
  for (const right of held) {
    const shown = `${right.right} on ${right.object}${right.through === 'PUBLIC' ? ' through PUBLIC' : ''}`;
    let allowed: boolean;
    switch (right.catalog) {
      case 'pg_database':
        allowed = right.right === 'CONNECT';
        mayConnect ||= allowed && right.through === 'login';
        break;
      case 'pg_namespace':
        allowed = right.right === 'USAGE' && named.has(right.object);
        if (allowed && right.through === 'login') mayUse.add(right.object);
        break;
      case 'pg_class':
        allowed = expected.get(right.oid)?.has(right.right) ?? false;
        if (allowed && right.through === 'login') missing.get(right.oid)?.delete(right.right);
        break;
      default:
        if (historyFunctions.has(right.oid) && right.catalog === 'pg_proc') {
          allowed = right.right === 'EXECUTE' && right.through === 'login';
          if (allowed) mayCall.add(right.oid);
          break;
        }
        allowed = right.through === 'PUBLIC' && PUBLIC_DEFAULTS[right.catalog] === right.right;
        // Nothing in the setup's own schema or the runtime's, not even what PUBLIC has by default. Its tables' row types count as
        // the tables, which PUBLIC has no right on.
        if ([SETUP_SCHEMA, RUNTIME_SCHEMA, HISTORY_SCHEMA].some((schema) => right.object.startsWith(`function ${schema}.`))) allowed = false;
    }
    if (!allowed) problems.push(`the login has ${shown}`);
    else if (right.grantable) problems.push(`the login may grant ${shown} on`);
  }
  if (!mayConnect) problems.push('the login lacks CONNECT on the database');
  for (const schema of named) if (!mayUse.has(schema)) problems.push(`the login lacks USAGE on ${schema}`);
  if ([...historyFunctions].some((oid) => !mayCall.has(oid))) problems.push('the login lacks EXECUTE on a function of the history');
  for (const rights of missing.values()) {
    if (rights.size > 0) {
      problems.push(`the login lacks ${[...rights].join(', ')} on something in the named schemas`);
      break;
    }
  }

  // Rights given to the login itself anywhere the comparison above doesn't look.
  const seen = new Set(held.filter((h) => h.through === 'login').map((h) => h.oid));
  const elsewhere = await db<{ oid: string; object: string }[]>`
    select d.objid::text as oid,
      case when d.dbid in (0, (select oid from pg_catalog.pg_database where datname = current_database()))
        then pg_catalog.pg_describe_object(d.classid, d.objid, d.objsubid) else 'something in another database' end as object
    from pg_catalog.pg_shdepend d
    where d.refclassid = 'pg_catalog.pg_authid'::regclass and d.refobjid = ${role.oid}::oid and d.deptype = 'a'`;
  for (const { oid, object } of elsewhere) if (!seen.has(oid) || object === 'something in another database') problems.push(`the login has a right on ${object}`);

  // What PUBLIC may do in the other schemas, beyond Postgres's own defaults and what extensions bring.
  const open = await db<{ right: string; object: string }[]>`
    with other as (
      select oid, nspname, nspacl from pg_catalog.pg_namespace
      where nspname !~ '^pg_' and nspname <> 'information_schema' and nspname <> all(${[...target.schemas, SETUP_SCHEMA, RUNTIME_SCHEMA, HISTORY_SCHEMA]})
    ), object as (
      select 'pg_namespace'::regclass as catalog, oid, 'schema ' || nspname as object, nspacl as acl from other
      union all
      select 'pg_class'::regclass, c.oid, n.nspname || '.' || c.relname, c.relacl
      from pg_catalog.pg_class c join other n on n.oid = c.relnamespace where c.relkind in ('r', 'p', 'v', 'm', 'f', 'S')
      union all
      select 'pg_class'::regclass, c.oid, 'column ' || n.nspname || '.' || c.relname || '.' || a.attname, a.attacl
      from pg_catalog.pg_attribute a join pg_catalog.pg_class c on c.oid = a.attrelid join other n on n.oid = c.relnamespace
      where not a.attisdropped
    )
    select x.privilege_type as right, o.object from object o cross join lateral pg_catalog.aclexplode(o.acl) x
    where x.grantee = 0 and not (o.catalog = 'pg_namespace'::regclass and x.privilege_type = 'USAGE')
      and not exists (select 1 from pg_catalog.pg_depend d
        where d.classid = o.catalog and d.objid = o.oid and d.refclassid = 'pg_catalog.pg_extension'::regclass and d.deptype = 'e')
    order by 2, 1`;
  for (const { right, object } of open) problems.push(`the login has ${right} on ${object} through PUBLIC`);

  const definers = await db<{ name: string }[]>`
    select p.oid::regprocedure::text as name from pg_catalog.pg_proc p
    where p.prosecdef and not exists (select 1 from pg_catalog.pg_depend d
      where d.classid = 'pg_catalog.pg_proc'::regclass and d.objid = p.oid
        and d.refclassid = 'pg_catalog.pg_extension'::regclass and d.deptype = 'e')
    order by 1`;
  for (const { name } of definers) problems.push(`the function ${name} is SECURITY DEFINER, and no extension owns it`);
  return problems;
}

/** The rights the login has now, as text to compare one moment with another. */
export async function rightsFingerprint(db: Db, target: RightsTarget): Promise<string> {
  const held = await heldRights(db, target);
  return JSON.stringify(held.map((h) => [h.catalog, h.oid, h.object, h.right, h.through, h.grantable]));
}
