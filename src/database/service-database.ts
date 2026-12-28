import { IDEMPOTENCY_KEY_TABLE_SQL, OPERATION_RUN_TABLE_SQL } from 'graphql-command-runner';
import type { Sql, TransactionSql } from 'postgres';
import { HISTORY_SCHEMA, RUNTIME_SCHEMA } from '../service-code/runtime-schemas.ts';
import { EXIT, SetupError, checkFailed } from '../setup-error.ts';
import { errorCode } from './connection.ts';
import {
  KEY_TABLE, LOGIN_SETTINGS, RUN_TABLE, SETUP_SCHEMA, UnusableSharedTableError, foreignOwners, historySql, loginProblems, rightsFingerprint,
  runtimeTablesElsewhere, setLoginRights, type RightsTarget,
} from './login-rights.ts';
import type { AppliedMigration, MigrationFile } from './migration-files.ts';
import { quoteIdentifier as id, quoteLiteral } from './sql-text.ts';

const databaseFailed = (message: string): SetupError => new SetupError(EXIT.databaseOrRevision, message);

const message = (error: unknown): string => (error instanceof Error ? error.message : 'unknown error');

/** What the setup reads and does in a service's database, as the role that owns the tables. */
export class ServiceDatabase {
  readonly #sql: Sql;
  readonly #target: RightsTarget;
  readonly #changes: string[] = [];

  constructor(owner: Sql, target: RightsTarget) {
    this.#sql = owner;
    this.#target = target;
  }

  /** What was changed, for stdout. */
  takeChanges(): string[] {
    return this.#changes.splice(0);
  }

  /** What the record says was applied; nothing when there is no record yet. Only reads. */
  async appliedMigrations(): Promise<AppliedMigration[]> {
    const [found] = await this.#sql<{ there: boolean }[]>`
      select to_regclass(${`${SETUP_SCHEMA}.applied_migrations`}) is not null as there`;
    if (found?.there !== true) return [];
    return this.#sql<AppliedMigration[]>`select name, sha256 as hash from service_deployment_setup.applied_migrations`;
  }

  async prepareRecord(): Promise<void> {
    await this.#sql.unsafe(`
      CREATE SCHEMA IF NOT EXISTS ${SETUP_SCHEMA};
      CREATE TABLE IF NOT EXISTS ${SETUP_SCHEMA}.applied_migrations (
        name text PRIMARY KEY, sha256 text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now());
      CREATE TABLE IF NOT EXISTS ${SETUP_SCHEMA}.database_changed (
        only_row boolean PRIMARY KEY DEFAULT true CHECK (only_row), since timestamptz NOT NULL DEFAULT now());
      CREATE TABLE IF NOT EXISTS ${SETUP_SCHEMA}.moved_key_table (
        only_row boolean PRIMARY KEY DEFAULT true CHECK (only_row), from_schema text NOT NULL);`);
  }

  /** Whether something changed for which no new revision has started yet. */
  async isMarkedChanged(): Promise<boolean> {
    const [row] = await this.#sql<{ marked: boolean }[]>`
      select exists (select 1 from service_deployment_setup.database_changed) as marked`;
    return row?.marked === true;
  }

  /** Committed before the change it is for, so that a run that stops in between is made good by the next. */
  async markChanged(): Promise<void> {
    await this.#sql`insert into service_deployment_setup.database_changed default values on conflict do nothing`;
  }

  /** Only once a new revision has started. From then on the key table stays where it was moved to. */
  async clearMark(): Promise<void> {
    await this.#sql.begin(async (tx) => {
      await tx`delete from service_deployment_setup.moved_key_table`;
      await tx`delete from service_deployment_setup.database_changed`;
    });
  }

  async loginExists(): Promise<boolean> {
    const rows = await this.#sql`select 1 from pg_catalog.pg_roles where rolname = ${this.#target.login}`;
    return rows.length > 0;
  }

  /** Makes the login, or gives it a new password. The statement's text never reaches an error. */
  async setLoginPassword(password: string): Promise<void> {
    const verb = (await this.loginExists()) ? 'ALTER' : 'CREATE';
    try {
      await this.#sql.unsafe(`${verb} ROLE ${id(this.#target.login)} LOGIN PASSWORD ${quoteLiteral(password)}`);
    } catch (error) {
      throw new SetupError(EXIT.other, `The service's login couldn't be given a password (${errorCode(error)}).`);
    }
    this.#changes.push(verb === 'CREATE' ? `made the login ${this.#target.login}` : `gave the login ${this.#target.login} a new password`);
  }

  /** The login's own settings, put right where they differ. */
  async setLoginSettings(): Promise<void> {
    const login = id(this.#target.login);
    const rows = await this.#sql<{ database: string | null; settings: string[] }[]>`
      select d.datname as database, s.setconfig as settings from pg_catalog.pg_db_role_setting s
        left join pg_catalog.pg_database d on d.oid = s.setdatabase
      where s.setrole = (select oid from pg_catalog.pg_roles where rolname = ${this.#target.login})`;
    if (rows.length === 1 && rows[0]!.database === null && [...rows[0]!.settings].sort().join() === [...LOGIN_SETTINGS].sort().join()) return;
    await this.#sql.begin(async (tx) => {
      for (const { database } of rows) {
        await tx.unsafe(`ALTER ROLE ${login}${database === null ? '' : ` IN DATABASE ${id(database)}`} RESET ALL`);
      }
      for (const setting of LOGIN_SETTINGS) {
        const [name, value] = setting.split('=');
        await tx.unsafe(`ALTER ROLE ${login} SET ${name} = '${value}'`);
      }
    });
    this.#changes.push(`set ${LOGIN_SETTINGS.join(' and ')} on the login`);
  }

  /** Applies the files in order, each in a transaction that also records it. Stops at the first that fails. */
  async migrate(files: readonly MigrationFile[]): Promise<void> {
    if (files.length === 0) return;
    await this.markChanged();
    for (const file of files) {
      try {
        // A connection of its own per file, since a file may change its session's settings.
        const connection = await this.#sql.reserve();
        try {
          await connection.unsafe('BEGIN');
          try {
            // The file was parsed with this on. A default an earlier file set could make the server read its strings differently.
            await connection.unsafe('SET LOCAL standard_conforming_strings = on');
            await connection.unsafe(file.sql);
            await connection.unsafe('RESET ROLE');
            await connection`
              insert into service_deployment_setup.applied_migrations (name, sha256) values (${file.name}, ${file.hash})`;
            await connection.unsafe('COMMIT');
          } catch (error) {
            await connection.unsafe('ROLLBACK').catch(() => {});
            throw error;
          }
          await connection.unsafe('DISCARD ALL');
        } finally {
          connection.release();
        }
      } catch (error) {
        throw databaseFailed(
          `The migration ${file.name} failed, and the ones before it stay applied: ${message(error)} (${errorCode(error)})`,
        );
      }
      this.#changes.push(`applied the migration ${file.name}`);
    }
  }

  async requireSchemas(): Promise<void> {
    const rows = await this.#sql<{ name: string }[]>`
      select wanted as name from unnest(${this.#target.schemas as string[]}::text[]) wanted
      where not exists (select 1 from pg_catalog.pg_namespace where nspname = wanted)`;
    if (rows.length > 0) {
      throw databaseFailed(`After the migrations the database has no schema ${rows.map((r) => r.name).join(', ')}, which the service names.`);
    }
  }

  /** Ends the run with code 4 unless twice what an instance holds, and the setup's own two, fit under the database's limit. */
  async requireConnections(perInstance: number): Promise<void> {
    const [row] = await this.#sql<{ usable: number }[]>`
      select current_setting('max_connections')::int - current_setting('superuser_reserved_connections')::int as usable`;
    const needed = 2 * perInstance + 2;
    if (row!.usable <= needed) {
      throw databaseFailed(
        `The database takes ${row!.usable} connections, and the service needs more than ${needed}: ${perInstance} for each of two instances while a new revision takes over, and 2 for the setup.`,
      );
    }
  }

  async #isThere(schema: string, table: string): Promise<boolean> {
    const rows = await this.#sql`
      select 1 from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace
      where n.nspname = ${schema} and c.relname = ${table}`;
    return rows.length > 0;
  }

  /**
   * Makes the runtime's own tables, before the service's migrations, which
   * may use them. The login has to be there. An earlier version's key table
   * is moved here with its rows. A table that is there already is never changed.
   *
   * @spec(framework-runtime:requirements.changes.who-ran-what)
   * @spec(partly: "framework-runtime:requirements.changes.history-kept")
   */
  async makeRuntimeTables(): Promise<void> {
    await this.#sql.unsafe(`CREATE SCHEMA IF NOT EXISTS ${RUNTIME_SCHEMA}`);
    const make = async (table: string, sql: string): Promise<void> => {
      if (await this.#isThere(RUNTIME_SCHEMA, table)) return;
      await this.markChanged();
      try {
        await this.#sql.begin(async (tx) => {
          await tx.unsafe(`SET LOCAL search_path TO ${RUNTIME_SCHEMA}`);
          await tx.unsafe(sql);
        });
      } catch (error) {
        throw databaseFailed(`The runtime's table ${table} couldn't be made: ${message(error)} (${errorCode(error)})`);
      }
      this.#changes.push(`made the table ${RUNTIME_SCHEMA}.${table}`);
    };
    if (!(await this.#isThere(RUNTIME_SCHEMA, KEY_TABLE))) await this.#moveKeyTable();
    await make(KEY_TABLE, IDEMPOTENCY_KEY_TABLE_SQL);
    await make(RUN_TABLE, OPERATION_RUN_TABLE_SQL);
    const [history] = await this.#sql`select 1 from pg_catalog.pg_namespace where nspname = ${HISTORY_SCHEMA}`;
    // One that is there gets its rights with the others, after the migrations.
    if (history !== undefined) return;
    await this.markChanged();
    try {
      await this.#sql.unsafe(historySql(this.#target.login));
    } catch (error) {
      throw databaseFailed(`The record history couldn't be made: ${message(error)} (${errorCode(error)})`);
    }
    this.#changes.push(`made the schema ${HISTORY_SCHEMA}`);
  }

  async #moveKeyTable(): Promise<void> {
    for (const schema of this.#target.schemas) {
      if (!(await this.#isThere(schema, KEY_TABLE))) continue;
      await this.markChanged();
      await this.#sql.begin(async (tx) => {
        await tx`insert into service_deployment_setup.moved_key_table (from_schema) values (${schema})
          on conflict (only_row) do update set from_schema = excluded.from_schema`;
        await tx.unsafe(`ALTER TABLE ${id(schema)}.${KEY_TABLE} SET SCHEMA ${RUNTIME_SCHEMA}`);
      });
      this.#changes.push(`moved the table ${schema}.${KEY_TABLE} to ${RUNTIME_SCHEMA}, with its rows`);
      return;
    }
  }

  /**
   * Puts the key table back where the revision that still serves looks for
   * it, also when an earlier run moved it and was killed. Does nothing when
   * none was moved, or a new revision has served since.
   */
  async moveKeyTableBack(): Promise<void> {
    const schema = await this.keyTableMovedFrom();
    if (schema === undefined) return;
    await this.#sql.begin(async (tx) => {
      await tx.unsafe(`ALTER TABLE ${RUNTIME_SCHEMA}.${KEY_TABLE} SET SCHEMA ${id(schema)}`);
      await tx`delete from service_deployment_setup.moved_key_table`;
    });
    this.#changes.push(`moved the table ${KEY_TABLE} back to ${schema}, for the revision that still serves`);
  }

  /** The schema a run moved the key table from, when no run has seen a new revision serve since. */
  async keyTableMovedFrom(): Promise<string | undefined> {
    const [found] = await this.#sql<{ there: boolean }[]>`
      select to_regclass(${`${SETUP_SCHEMA}.moved_key_table`}) is not null as there`;
    if (found?.there !== true) return undefined;
    const [row] = await this.#sql<{ schema: string }[]>`select from_schema as schema from service_deployment_setup.moved_key_table`;
    return row?.schema;
  }

  /** What has to hold of the runtime's tables once the migrations have run. */
  async checkRuntimeTables(): Promise<void> {
    const elsewhere = await runtimeTablesElsewhere(this.#sql, this.#target);
    if (elsewhere.length > 0) {
      throw checkFailed(
        `The runtime's tables are in ${RUNTIME_SCHEMA}, and there is one in a schema of the service's too, which the service would use in its place: ${elsewhere.join(', ')}. ` +
          'Move its rows and drop it, in a migration.',
      );
    }
    const foreign = await foreignOwners(this.#sql);
    if (foreign.length > 0) throw checkFailed(`The runtime's tables aren't as they have to be:\n${foreign.map((p) => `- ${p}`).join('\n')}`);
  }

  /** Revokes and grants in one transaction. A change is marked before it is committed. */
  async setRights(): Promise<void> {
    class Unmarked extends Error {}
    const run = async (mayChange: boolean): Promise<boolean> => {
      let changed = false;
      await this.#sql.begin(async (tx: TransactionSql) => {
        const before = await rightsFingerprint(tx, this.#target);
        try {
          await setLoginRights(tx, this.#target);
        } catch (error) {
          if (error instanceof UnusableSharedTableError) throw databaseFailed(`After the migrations ${error.message}.`);
          // Such as a history that another version made.
          throw databaseFailed(`The login couldn't be given its rights: ${message(error)} (${errorCode(error)})`);
        }
        changed = (await rightsFingerprint(tx, this.#target)) !== before;
        if (changed && !mayChange) throw new Unmarked();
      });
      return changed;
    };
    try {
      await run(await this.isMarkedChanged());
      return;
    } catch (error) {
      if (!(error instanceof Unmarked)) throw error;
    }
    await this.markChanged();
    if (await run(true)) this.#changes.push("changed the login's rights");
  }

  /** Ends the run with code 5 unless the login and the functions are as the contract says. */
  async checkRights(): Promise<void> {
    const problems = await loginProblems(this.#sql, this.#target);
    if (problems.length > 0) {
      throw checkFailed(`The database isn't as it has to be:\n${problems.map((p) => `- ${p}`).join('\n')}`);
    }
  }
}
