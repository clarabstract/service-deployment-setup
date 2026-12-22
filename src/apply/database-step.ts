import type { Config } from '../config.ts';
import { databaseUrl, errorCode, parseDatabaseUrl, type Connect, type DatabaseTarget } from '../database/connection.ts';
import type { MigrationFile } from '../database/migration-files.ts';
import { pendingMigrations } from '../database/migration-files.ts';
import { ServiceDatabase } from '../database/service-database.ts';
import type { Names } from '../names.ts';
import type { Report } from '../report.ts';
import type { Secrets } from '../secrets.ts';
import type { ServiceDescription } from '../service-code/describe.ts';
import { EXIT, SetupError } from '../setup-error.ts';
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

/** The login's two addresses when they were made again, for Secret Manager. */
export interface NewAddresses {
  readonly pooled: string;
  readonly direct: string;
}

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
    this.#service = new ServiceDatabase(owner, { login: options.names.login, schemas: options.description.schemas });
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
   * Step 5, up to the read-back. Says whether the login's addresses have to
   * be made again. A login that is there keeps its password until then, so a
   * run that ends in between leaves the service that is answering as it was.
   */
  async setUp(remake: boolean): Promise<boolean> {
    const pending = await this.pending();
    try {
      await this.#service.prepareRecord();
      await this.#service.migrate(pending);
      await this.#service.requireSchemas();
      await this.#service.makeKeyTable();
      const toRemake = remake || !(await this.#addressesWork());
      if (!(await this.#service.loginExists())) {
        this.#firstPassword = this.#o.secrets.add(newPassword());
        await this.#service.setLoginPassword(this.#firstPassword);
      }
      await this.#service.setLoginSettings();
      await this.#service.setRights();
      await this.#service.checkRights();
      return toRemake;
    } finally {
      this.#tellChanges();
    }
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

  #targets(password: string): Record<'pooled' | 'direct', DatabaseTarget> {
    const { endpoint, database } = this.#neon;
    const target = (host: string): DatabaseTarget => ({ host, port: 5432, database, user: this.#o.names.login, password });
    return { pooled: target(endpoint.pooledHost), direct: target(endpoint.directHost) };
  }

  /** Whether both addresses in Secret Manager are this endpoint's and still let the login in. */
  async #addressesWork(): Promise<boolean> {
    const { google, names, secrets, connect } = this.#o;
    if (!(await this.#service.loginExists())) return false;
    const read = async (secret: string): Promise<DatabaseTarget | undefined> => {
      const text = await newestSecret(google, secret);
      if (text === undefined) return undefined;
      const target = parseDatabaseUrl(secrets.add(text));
      if (target !== undefined) secrets.add(target.password);
      return target;
    };
    const [pooled, direct] = await Promise.all([read(names.secrets.databaseUrl), read(names.secrets.directDatabaseUrl)]);
    if (pooled === undefined || direct === undefined || pooled.password !== direct.password) return false;
    const wanted = this.#targets(pooled.password);
    if (databaseUrl(wanted.pooled) !== databaseUrl(pooled) || databaseUrl(wanted.direct) !== databaseUrl(direct)) return false;
    for (const target of [pooled, direct]) {
      const connection = connect(target);
      try {
        await connection`select 1`;
      } catch (error) {
        const code = errorCode(error);
        if (code === '28P01') return false;
        throw new SetupError(EXIT.other, `One of the login's addresses couldn't be tried (${code}), so nothing was made again.`);
      } finally {
        await connection.end({ timeout: 5 }).catch(() => {});
      }
    }
    return true;
  }

  /**
   * Gives the login a new password, which ends the old one at once, and gives
   * its addresses for Secret Manager. The endpoint is then restarted: its
   * pooler can hold a client that no list of the database's sessions shows.
   */
  async remakeAddresses(): Promise<NewAddresses> {
    const { secrets, neon, report } = this.#o;
    const password = this.#firstPassword ?? secrets.add(newPassword());
    if (this.#firstPassword === undefined) {
      await this.#service.setLoginPassword(password);
      this.#tellChanges();
      await neon.restart(this.#neon);
      report.line("Restarted the database's endpoint, to end the login's old sessions.");
      await this.#reachAgain();
    }
    const targets = this.#targets(password);
    return { pooled: secrets.add(databaseUrl(targets.pooled)), direct: secrets.add(databaseUrl(targets.direct)) };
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
