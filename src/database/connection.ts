import postgres from 'postgres';

/** One login's way to one database. It holds a password, so it is never printed. */
export interface DatabaseTarget {
  readonly host: string;
  readonly port: number;
  readonly database: string;
  readonly user: string;
  readonly password: string;
}

export type Connect = (target: DatabaseTarget) => postgres.Sql;

/**
 * Opens one connection, checking the server's certificate against Node's own
 * authorities and its name against the host, as `sslmode=verify-full` does.
 */
export const connectVerified: Connect = (target) =>
  postgres({
    host: target.host,
    port: target.port,
    database: target.database,
    user: target.user,
    password: target.password,
    ssl: { rejectUnauthorized: true, servername: target.host },
    max: 1,
    prepare: false,
    connect_timeout: 30,
    onnotice: () => {},
  });

/** The address a service gets: one host, and `sslmode=verify-full` as its only query parameter. */
export function databaseUrl(target: DatabaseTarget): string {
  const port = target.port === 5432 ? '' : `:${target.port}`;
  const [user, password, database] = [target.user, target.password, target.database].map(encodeURIComponent);
  return `postgresql://${user}:${password}@${target.host}${port}/${database}?sslmode=verify-full`;
}

/** Reads back an address `databaseUrl` wrote. Gives undefined for any other text. */
export function parseDatabaseUrl(text: string): DatabaseTarget | undefined {
  try {
    const url = new URL(text);
    const target: DatabaseTarget = {
      host: url.hostname,
      port: url.port === '' ? 5432 : Number(url.port),
      database: decodeURIComponent(url.pathname.slice(1)),
      user: decodeURIComponent(url.username),
      password: decodeURIComponent(url.password),
    };
    return databaseUrl(target) === text ? target : undefined;
  } catch {
    return undefined;
  }
}

/** Postgres's or the network's code for an error, and nothing of its text. */
export function errorCode(error: unknown): string {
  const code = typeof error === 'object' && error !== null ? (error as { code?: unknown }).code : undefined;
  return typeof code === 'string' && /^[A-Za-z0-9_]{1,40}$/.test(code) ? code : 'unknown error';
}
