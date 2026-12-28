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
  /** The chat and script app's, or null for the membership service, which it never reaches. */
  readonly chatClientId: string | null;
  /** The admin pages' app's, or null while the admin UI is off. */
  readonly adminClientId: string | null;
  readonly roles: readonly string[];
  /** The owner's Auth0 user, by the membership Action's settings. */
  readonly ownerAuth0UserId: string;
  /** The membership Action's code outside its settings. */
  readonly actionHash: string;
  /** Every region the service is in. */
  readonly regions: readonly Region[];
}

/** What a sign-in check passes for, besides whom the token was for. */
export const signInSubject = (last: Omit<LastApply, 'config' | 'serviceName' | 'regions'>): SignInSubject => ({
  ownerAuth0UserId: last.ownerAuth0UserId,
  chatClientId: last.chatClientId,
  adminClientId: last.adminClientId,
  adminUi: last.adminClientId !== null,
  roles: [...last.roles].sort().join(' '),
  adminScope: last.scopes.admin,
  namespace: last.address.namespace,
  audience: last.address.audience,
  actionHash: last.actionHash,
});
