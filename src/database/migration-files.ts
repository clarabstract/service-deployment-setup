import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { badInput, refused } from '../setup-error.ts';
import { migrationProblems } from './migration-rules.ts';

export interface MigrationFile {
  readonly name: string;
  readonly sql: string;
  /** SHA-256 of the file's bytes, in hex. */
  readonly hash: string;
}

/** A migration the database's record says was applied. */
export interface AppliedMigration {
  readonly name: string;
  readonly hash: string;
}

const byBytes = (a: string, b: string): number => Buffer.compare(Buffer.from(a), Buffer.from(b));

/** The service's migrations, in the order they are applied, read as data and held to the contract's rules. */
export async function readMigrationFiles(serviceFolder: string): Promise<MigrationFile[]> {
  const folder = path.join(serviceFolder, 'migrations');
  let realFolder: string;
  let names: string[];
  try {
    realFolder = realpathSync(folder);
    names = readdirSync(realFolder).filter((name) => name.endsWith('.sql')).sort(byBytes);
  } catch {
    throw badInput(`The service has no folder ${folder} that can be read.`);
  }
  if (realFolder !== path.join(realpathSync(serviceFolder), 'migrations')) {
    throw badInput(`The folder ${folder} leads out of the service's folder.`);
  }
  if (names.length === 0) throw badInput(`The folder ${folder} has no .sql file.`);

  const files: MigrationFile[] = [];
  const problems: string[] = [];
  for (const name of names) {
    const file = path.join(realFolder, name);
    let bytes: Buffer;
    try {
      if (realpathSync(file) !== file) {
        problems.push(`${name}: leads out of the migrations folder`);
        continue;
      }
      if (!statSync(file).isFile()) {
        problems.push(`${name}: isn't a file`);
        continue;
      }
      bytes = readFileSync(file);
    } catch {
      problems.push(`${name}: can't be read`);
      continue;
    }
    let sql: string;
    try {
      sql = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
      problems.push(`${name}: isn't UTF-8 text`);
      continue;
    }
    if (sql.includes('\0')) {
      problems.push(`${name}: holds a zero byte`);
      continue;
    }
    problems.push(...(await migrationProblems(sql)).map((problem) => `${name}: ${problem}`));
    files.push({ name, sql, hash: createHash('sha256').update(bytes).digest('hex') });
  }
  if (problems.length > 0) {
    throw badInput(`The service's migrations can't be used:\n${problems.map((p) => `- ${p}`).join('\n')}`);
  }
  return files;
}

/** The files still to apply. Refuses when what was applied and what is in the folder no longer agree. */
export function pendingMigrations(files: readonly MigrationFile[], applied: readonly AppliedMigration[]): MigrationFile[] {
  const inFolder = new Map(files.map((file) => [file.name, file]));
  const inDatabase = new Set(applied.map((entry) => entry.name));
  const problems: string[] = [];
  for (const entry of applied) {
    const file = inFolder.get(entry.name);
    if (file === undefined) problems.push(`${entry.name}: was applied, and is gone from the folder`);
    else if (file.hash !== entry.hash) problems.push(`${entry.name}: has changed since it was applied`);
  }
  const last = [...inDatabase].sort(byBytes).at(-1);
  const pending = files.filter((file) => !inDatabase.has(file.name));
  for (const file of pending) {
    if (last !== undefined && byBytes(file.name, last) < 0) {
      problems.push(`${file.name}: is new, but sorts before ${last}, which was already applied`);
    }
  }
  if (problems.length > 0) {
    throw refused(`The migrations don't follow on from what the database has:\n${problems.map((p) => `- ${p}`).join('\n')}`);
  }
  return pending;
}
