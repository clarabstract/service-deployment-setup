import type { Config } from '../config.ts';
import { databaseUrl, errorCode, parseDatabaseUrl, type Connect, type DatabaseTarget } from '../database/connection.ts';
import type { MigrationFile } from '../database/migration-files.ts';
import { pendingMigrations } from '../database/migration-files.ts';
import { ServiceDatabase } from '../database/service-database.ts';
import type { Names } from '../names.ts';
import type { Report } from '../report.ts';
import type { Secrets } from '../secrets.ts';
import type { ServiceDescription } from '../service-code/describe.ts';
import { EXIT, SetupError, checkFailed } from '../setup-error.ts';
import type { GoogleCloud } from '../vendors/google.ts';
import { ownerTarget, type Neon, type NeonDatabase } from '../vendors/neon.ts';
import { newPassword } from './passwords.ts';

export interface DatabaseStepOptions {
  readonly config: Config;
  readonly names: Names;
  readonly description: ServiceDescription;
  readonly files: readonly MigrationFile[];
  readonly neon: Neon;
  readonly google: GoogleCloud;
  readonly connect: Connect;
  readonly sleep: (ms: number) => Promise<void>;
  readonly secrets: Secrets;
  readonly report: Report;
}

/** What Neon's free plan gives a project, and from where on stdout warns. */
const FREE_BYTES = 1_000_000_000;
const WARN_FROM_BYTES = 700_000_000;

/** The service's database for one run: opened once, and closed when the run ends. */
export class DatabaseStep {
  readonly #o: DatabaseStepOptions;
  readonly #neon: NeonDatabase;
  readonly #owner: ReturnType<Connect>;
  readonly #service: ServiceDatabase;
  /** The password of a login this run made, which nobody has used yet. */
  #firstPassword: string | undefined;

  private constructor(options: DatabaseStepOptions, neon: NeonDatabase, owner: ReturnType<Connect>) {
    this.#o = options;
    this.#neon = neon;
    this.#owner = owner;
    this.#service = new ServiceDatabase(owner, {
      login: options.names.login, schemas: options.description.schemas, sharedTables: options.description.sharedTables,
    });
  }

  static async open(options: DatabaseStepOptions, projectId: string, database: string): Promise<DatabaseStep> {
    const neon = await options.neon.database(projectId, database);
    const password = options.secrets.add(await options.neon.ownerPassword(neon));
    const owner = options.connect(ownerTarget(neon, password));
    try {
      await owner`select 1`;
    } catch (error) {
      await owner.end({ timeout: 1 }).catch(() => {});
      throw new SetupError(EXIT.other, `The service's database can't be reached as the role that owns the tables (${errorCode(error)}).`);
    }
    return new DatabaseStep(options, neon, owner);
  }

  async close(): Promise<void> {
    await this.#owner.end({ timeout: 5 }).catch(() => {});
  }

  /** Compares the record with the folder. Only reads. */
  async pending(): Promise<MigrationFile[]> {
    return pendingMigrations(this.#o.files, await this.#service.appliedMigrations());
  }

  /**
   * Step 5, up to the read-back. Says whether the login's address has to be
   * made again. A login that is there keeps its password until then, so a
   * run that ends in between leaves the service that is answering as it was.
   */
  async setUp(remake: boolean): Promise<boolean> {
    const service = this.#service;
    const pending = await this.pending();
    try {
      await service.prepareRecord();
      await service.requireConnections(this.#o.description.maxDatabaseConnections);
      const toRemake = remake || !(await this.#addressWorks());
      // Before the runtime's tables, whose SQL grants it rights.
      if (!(await service.loginExists())) {
        this.#firstPassword = this.#o.secrets.add(newPassword());
        await service.setLoginPassword(this.#firstPassword);
      }
      await service.setLoginSettings();
      await service.makeRuntimeTables();
      await service.migrate(pending);
      await service.requireSchemas();
      await service.checkRuntimeTables();
      await service.setRights();
      await service.checkRights();
      return toRemake;
    } finally {
      this.#tellChanges();
    }
  }

  /** For the revision that still serves, when no new one took over. Does nothing when the table wasn't moved. */
  async moveKeyTableBack(): Promise<void> {
    try {
      await this.#service.moveKeyTableBack();
    } finally {
      this.#tellChanges();
    }
  }

  keyTableMovedFrom(): Promise<string | undefined> {
    return this.#service.keyTableMovedFrom();
  }

  async tellHowFull(): Promise<void> {
    const { neon, report } = this.#o;
    const stored = await neon.storedBytes(this.#neon.projectId);
    if (stored === undefined) return report.line("Neon didn't say how full the database is.");
    const text = `The database stores ${Math.ceil(stored / 1e6)} MB of the ${FREE_BYTES / 1e9} GB that Neon's free plan gives a project.`;
    report.line(
      stored < WARN_FROM_BYTES
        ? text
        : `WARNING: ${text} At the limit the service can add and change nothing until something is removed. Who ran what and the history are only ever added to.`,
    );
  }

  #tellChanges(): void {
    for (const change of this.#service.takeChanges()) this.#o.report.line(`Database: ${change}.`);
  }

  isMarkedChanged(): Promise<boolean> {
    return this.#service.isMarkedChanged();
  }
  clearMark(): Promise<void> {
    return this.#service.clearMark();
  }

  #target(password: string): DatabaseTarget {
    const { endpoint, database } = this.#neon;
    return { host: endpoint.directHost, port: 5432, database, user: this.#o.names.login, password };
  }

  /** The address in Secret Manager, for this run's memory only. Undefined when there is none, or not one the setup wrote. */
  async #storedAddress(): Promise<DatabaseTarget | undefined> {
    const { google, names, secrets } = this.#o;
    const text = await newestSecret(google, names.secrets.databaseUrl);
    if (text === undefined) return undefined;
    const target = parseDatabaseUrl(secrets.add(text));
    if (target !== undefined) secrets.add(target.password);
    return target;
  }

  /** Whether the stored address is this endpoint's direct one and still lets the login in. */
  async #addressWorks(): Promise<boolean> {
    if (!(await this.#service.loginExists())) return false;
    const stored = await this.#storedAddress();
    if (stored === undefined || databaseUrl(this.#target(stored.password)) !== databaseUrl(stored)) return false;
    const connection = this.#o.connect(stored);
    try {
      await connection`select 1`;
      return true;
    } catch (error) {
      const code = errorCode(error);
      if (code === '28P01') return false;
      throw new SetupError(EXIT.other, `The login's address couldn't be tried (${code}), so nothing was made again.`);
    } finally {
      await connection.end({ timeout: 5 }).catch(() => {});
    }
  }

  /** Ends the run with code 5 unless what Secret Manager gives now is the endpoint's direct address. */
  async checkStoredAddress(): Promise<void> {
    const stored = await this.#storedAddress();
    if (stored === undefined || databaseUrl(this.#target(stored.password)) !== databaseUrl(stored)) {
      throw checkFailed(`The secret ${this.#o.names.secrets.databaseUrl}, read back, isn't the direct address of the database's endpoint.`);
    }
  }

  /**
   * Gives the login a new password, which ends the old one at once, and gives
   * its address for Secret Manager. The endpoint is then restarted: it can
   * hold a client that no list of the database's sessions shows.
   */
  async remakeAddress(): Promise<string> {
    const { secrets, neon, report } = this.#o;
    const password = this.#firstPassword ?? secrets.add(newPassword());
    if (this.#firstPassword === undefined) {
      await this.#service.setLoginPassword(password);
      this.#tellChanges();
      await neon.restart(this.#neon);
      report.line("Restarted the database's endpoint, to end the login's old sessions.");
      await this.#reachAgain();
    }
    return secrets.add(databaseUrl(this.#target(password)));
  }

  /** The restart ended the owner's connection too; the next query makes another. */
  async #reachAgain(): Promise<void> {
    for (let attempt = 1; ; attempt++) {
      try {
        await this.#owner`select 1`;
        return;
      } catch (error) {
        if (attempt === 10) throw new SetupError(EXIT.other, `The database didn't come back after its restart (${errorCode(error)}).`);
        await this.#o.sleep(2000);
      }
    }
  }
}

/** The text of a secret's newest version, or undefined when it has none that can be read. */
export async function newestSecret(google: GoogleCloud, secret: string): Promise<string | undefined> {
  const all = (await google.activeSecretVersions()).get(secret) ?? [];
  const newest = [...all].sort((a, b) => Number(b.version) - Number(a.version))[0];
  return newest === undefined ? undefined : google.readSecret(newest);
}
