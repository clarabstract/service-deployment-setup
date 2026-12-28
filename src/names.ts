import { createHash } from 'node:crypto';

/** The database in the service's Neon project, and the role that owns its tables. */
export const DATABASE = 'service';
export const OWNER_ROLE = 'tables_owner';

/** The one Artifact Registry repository that every service in the project shares, and where it is. */
export const IMAGE_REPOSITORY = 'service-images';
export const IMAGE_LOCATION = 'us';

/** The exact names the setup gives things, all from the service's name. */
export interface Names {
  readonly service: string;
  readonly login: string;
  /** The login's direct address, under the name earlier versions stored it by, so that it is kept. */
  readonly secrets: { readonly databaseUrl: string };
  readonly logExclusion: string;
  /** 30 characters at most, which is all Google allows. */
  readonly accountId: string;
  readonly accountEmail: string;
  /** What the check from outside makes, and deletes again. */
  readonly check: { readonly name: string; readonly apiPrefix: string };
  /** What only earlier versions of the setup made, for finding and deleting it. */
  readonly earlier: {
    readonly ownerApp: string;
    readonly scriptApp: string;
    readonly adminApp: string;
    readonly postLogin: string;
    readonly credentialsExchange: string;
    readonly pooledDatabaseUrl: string;
    readonly scriptCredential: string;
    readonly imageRepository: string;
  };
}

export function namesFor(service: string, project: string): Names {
  const fits = service.length >= 6 && service.length <= 30;
  const accountId = fits ? service : `${service.slice(0, 21)}-${createHash('sha256').update(service).digest('hex').slice(0, 8)}`;
  return {
    service,
    login: `${service}-login`,
    secrets: { databaseUrl: `${service}-direct-database-url` },
    logExclusion: `${service}-request-logs`,
    accountId,
    accountEmail: `${accountId}@${project}.iam.gserviceaccount.com`,
    check: { name: `${service}-setup-check`, apiPrefix: `https://setup-check.invalid/${service}/` },
    earlier: {
      ownerApp: `${service}-owner`,
      scriptApp: `${service}-script`,
      adminApp: `${service}-admin`,
      postLogin: `${service}-post-login`,
      credentialsExchange: `${service}-credentials-exchange`,
      pooledDatabaseUrl: `${service}-database-url`,
      scriptCredential: `${service}-script-credential`,
      imageRepository: `${service}-images`,
    },
  };
}
