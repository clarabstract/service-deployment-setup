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
  readonly stubHash: string;
  /** Whether the owner's app may return to confirm-sign-in's address. */
  readonly signInAddressIsRegistered: boolean;
  /** Every region the service is in. */
  readonly regions: readonly Region[];
}

export const signInSubject = (config: Config, address: Address, ownerClientId: string, stubHash: string): SignInSubject => ({
  ownerAuth0UserId: config.owner.auth0UserId,
  ownerUserId: config.owner.userId,
  householdId: config.owner.householdId,
  ownerClientId,
  namespace: address.namespace,
  audience: address.audience,
  stubHash,
});
