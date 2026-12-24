import { createHash } from 'node:crypto';

/** The database in the service's Neon project, and the role that owns its tables. */
export const DATABASE = 'service';
export const OWNER_ROLE = 'tables_owner';

/** The exact names the setup gives things, all from the service's name. */
export interface Names {
  readonly service: string;
  readonly ownerApp: string;
  readonly scriptApp: string;
  readonly adminApp: string;
  readonly postLogin: string;
  readonly credentialsExchange: string;
  readonly login: string;
  readonly secrets: { readonly databaseUrl: string; readonly directDatabaseUrl: string; readonly scriptCredential: string };
  readonly logExclusion: string;
  /** The Artifact Registry repository of the service's images. */
  readonly imageRepository: string;
  /** 30 characters at most, which is all Google allows. */
  readonly accountId: string;
  readonly accountEmail: string;
  /** What the check from outside makes, and deletes again. */
  readonly check: { readonly name: string; readonly apiPrefix: string };
}

export function namesFor(service: string, project: string): Names {
  const fits = service.length >= 6 && service.length <= 30;
  const accountId = fits ? service : `${service.slice(0, 21)}-${createHash('sha256').update(service).digest('hex').slice(0, 8)}`;
  return {
    service,
    ownerApp: `${service}-owner`,
    scriptApp: `${service}-script`,
    adminApp: `${service}-admin`,
    postLogin: `${service}-post-login`,
    credentialsExchange: `${service}-credentials-exchange`,
    login: `${service}-login`,
    secrets: {
      databaseUrl: `${service}-database-url`,
      directDatabaseUrl: `${service}-direct-database-url`,
      scriptCredential: `${service}-script-credential`,
    },
    logExclusion: `${service}-request-logs`,
    imageRepository: `${service}-images`,
    accountId,
    accountEmail: `${accountId}@${project}.iam.gserviceaccount.com`,
    check: { name: `${service}-setup-check`, apiPrefix: `https://setup-check.invalid/${service}/` },
  };
}
