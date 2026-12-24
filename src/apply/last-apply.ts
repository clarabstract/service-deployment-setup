import type { Address } from '../address.ts';
import type { Config, Region } from '../config.ts';
import type { ServiceDescription } from '../service-code/describe.ts';
import type { SignInSubject } from '../state-dir.ts';

/** The `apply` that `confirm-sign-in` checks the sign-in of. No credential is in it. */
export interface LastApply {
  readonly config: Config;
  readonly serviceName: string;
  readonly address: Address;
  readonly scopes: ServiceDescription['scopes'];
  readonly ownerClientId: string;
  /** The admin page's app, or null while the admin UI is off. */
  readonly adminClientId: string | null;
  readonly roles: readonly string[];
  readonly stubHash: string;
  /** Whether the owner's app may return to confirm-sign-in's address. */
  readonly signInAddressIsRegistered: boolean;
  /** Every region the service is in. */
  readonly regions: readonly Region[];
}

export const signInSubject = (
  config: Config, address: Address, apps: { readonly ownerClientId: string; readonly adminClientId: string | null }, roles: readonly string[], stubHash: string,
): SignInSubject => ({
  googleAccountId: config.owner.googleAccountId,
  ownerUserId: config.owner.userId,
  householdId: config.owner.householdId,
  ownerClientId: apps.ownerClientId,
  adminClientId: apps.adminClientId,
  roles: [...roles].sort().join(' '),
  namespace: address.namespace,
  audience: address.audience,
  stubHash,
});
