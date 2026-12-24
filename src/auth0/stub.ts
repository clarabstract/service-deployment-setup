import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';

/** The membership stub, as its contract says to install it. */
export interface Stub {
  readonly code: string;
  /** SHA-256 of the file. */
  readonly hash: string;
}

export const STUB_RUNTIME = 'node22';

export const STUB_ACTIONS = {
  'post-login': {
    version: 'v3',
    secrets: ['CLAIM_NAMESPACE', 'SERVICE_AUDIENCE', 'HOUSEHOLD_ID', 'OWNER_AUTH0_USER_ID', 'OWNER_USER_ID'],
  },
  'credentials-exchange': {
    version: 'v2',
    secrets: ['CLAIM_NAMESPACE', 'SERVICE_AUDIENCE', 'HOUSEHOLD_ID', 'SCRIPT_CLIENT_ID', 'SCRIPT_USER_ID'],
  },
} as const;

/** What post-login is also told while the service has its admin UI on. */
export const STUB_ADMIN_SECRETS = ['ADMIN_UI_CLIENT_ID', 'SERVICE_ROLES'] as const;

/** The most the stub lets the three claims take together. */
export const LARGEST_CLAIMS = 4096;

/** The size of the owner's claims with these roles, counted as the stub does. */
export const ownerClaimsSize = (namespace: string, householdId: string, userId: string, roles: readonly string[]): number =>
  Buffer.byteLength(JSON.stringify({
    [`${namespace}user_id`]: userId, [`${namespace}tenants`]: { [householdId]: roles }, [`${namespace}default_tenant`]: householdId,
  }), 'utf8');

export function readStub(): Stub {
  const file = createRequire(import.meta.url).resolve('auth0-membership-stub/membership-stub.cjs');
  const bytes = readFileSync(file);
  return { code: bytes.toString('utf8'), hash: createHash('sha256').update(bytes).digest('hex') };
}
