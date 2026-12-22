import { IDEMPOTENCY_KEY_TABLE_SQL } from 'graphql-command-runner';
import type { Sql, TransactionSql } from 'postgres';
import { EXIT, SetupError, checkFailed } from '../setup-error.ts';
import { errorCode } from './connection.ts';
import { KEY_TABLE, LOGIN_SETTINGS, SETUP_SCHEMA, loginProblems, rightsFingerprint, setLoginRights, type RightsTarget } from './login-rights.ts';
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
  get changes(): readonly string[] {
    return this.#changes;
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
        only_row boolean PRIMARY KEY DEFAULT true CHECK (only_row), since timestamptz NOT NULL DEFAULT now());`);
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

  /** Only once a new revision has started. */
  async clearMark(): Promise<void> {
    await this.#sql`delete from service_deployment_setup.database_changed`;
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

  /** Ends the login's sessions where this role may. Gives how many are left. */
  async endLoginSessions(): Promise<number> {
    const left = async (): Promise<number> => {
      const rows = await this.#sql`select 1 from pg_catalog.pg_stat_activity where usename = ${this.#target.login}`;
      return rows.length;
    };
    try {
      await this.#sql`select pg_catalog.pg_terminate_backend(pid) from pg_catalog.pg_stat_activity where usename = ${this.#target.login}`;
    } catch {
      return left();
    }
    for (let i = 0; i < 20 && (await left()) > 0; i++) await new Promise((resolve) => setTimeout(resolve, 50));
    return left();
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

  /** Makes the runner's table in the first schema when nothing there has its name. Never changes one that is there. */
  async makeKeyTable(): Promise<void> {
    const schema = this.#target.schemas[0]!;
    const found = await this.#sql`
      select 1 from pg_catalog.pg_class c join pg_catalog.pg_namespace n on n.oid = c.relnamespace
      where n.nspname = ${schema} and c.relname = ${KEY_TABLE}`;
    if (found.length > 0) return;
    await this.markChanged();
    try {
      await this.#sql.begin(async (tx) => {
        await tx.unsafe(`SET LOCAL search_path TO ${id(schema)}`);
        await tx.unsafe(IDEMPOTENCY_KEY_TABLE_SQL);
      });
    } catch (error) {
      throw databaseFailed(`The runner's ${KEY_TABLE} table couldn't be made: ${message(error)} (${errorCode(error)})`);
    }
    this.#changes.push(`made the table ${schema}.${KEY_TABLE}`);
  }

  /** Revokes and grants in one transaction. A change is marked before it is committed. */
  async setRights(): Promise<void> {
    class Unmarked extends Error {}
    const run = async (mayChange: boolean): Promise<boolean> => {
      let changed = false;
      await this.#sql.begin(async (tx: TransactionSql) => {
        const before = await rightsFingerprint(tx, this.#target);
        await setLoginRights(tx, this.#target);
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
