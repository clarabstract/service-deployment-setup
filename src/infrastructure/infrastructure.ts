/** The OpenTofu configurations under `infra`. */
export type RootName = 'auth0' | 'neon' | 'google' | 'cloud-run';

/** Something that exists already, for OpenTofu's own import to take in. */
export interface ImportTarget {
  /** The resource's address in the configuration. */
  readonly address: string;
  /** What the provider finds it by. */
  readonly id: string;
}

export interface RootRun {
  readonly root: RootName;
  /** The state file, absolute. */
  readonly state: string;
  /** In a file for the length of the run, so never a credential. */
  readonly variables: Readonly<Record<string, unknown>>;
  /** Ephemeral variables, which OpenTofu keeps in no file. */
  readonly secrets?: Readonly<Record<string, string>>;
  readonly imports?: readonly ImportTarget[];
  /** Which protected resources this run may delete. None, when left out. */
  readonly mayDelete?: (address: string) => boolean;
  /** Taken out of the state first, where they are in it, and left as they are at the vendor. */
  readonly forget?: readonly string[];
}

export interface Change {
  readonly address: string;
  readonly action: 'made' | 'changed' | 'deleted' | 'replaced' | 'took in';
}

/** What makes and changes the lasting things at the vendors. */
export interface Infrastructure {
  /** Ends the run with code 2 when OpenTofu is missing or too old. */
  check(): Promise<void>;
  /** Brings the vendor in line with the configuration, and gives what that changed. */
  apply(run: RootRun): Promise<Change[]>;
  destroy(run: RootRun): Promise<void>;
}

/** OpenTofu ended with an error. The message holds no credential. */
export class InfrastructureError extends Error {
  override readonly name = 'InfrastructureError';
}

/** Never deleted or made again by a run that doesn't say so: each holds something that can't be had back. */
export const PROTECTED_TYPES: ReadonlySet<string> = new Set([
  'neon_project', 'auth0_client', 'auth0_resource_server', 'google_secret_manager_secret', 'google_service_account',
  'google_artifact_registry_repository',
]);
