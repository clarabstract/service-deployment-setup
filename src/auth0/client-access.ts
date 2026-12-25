import type { Auth0Agreement, Auth0Grant, Auth0Management } from '../vendors/auth0.ts';

const GONE_WITHIN_MS = 60_000;

export interface Waiting {
  readonly sleep: (ms: number) => Promise<void>;
  readonly now: () => number;
}

/** Looks until `read` finds nothing, for a minute at most, and gives what is still there then. */
async function untilNone<T>(read: () => Promise<readonly T[]>, { sleep, now }: Waiting): Promise<readonly T[]> {
  const until = now() + GONE_WITHIN_MS;
  for (;;) {
    const left = await read();
    if (left.length === 0 || now() >= until) return left;
    await sleep(3000);
  }
}

/** Ends every person's agreement to a client, for these APIs or for all, and reads back that none is left. `onFound` is told of each API as soon as one is seen. */
export async function endAgreements(
  auth0: Auth0Management, clientId: string, audiences: readonly string[] | 'all', waiting: Waiting, onFound?: (audience: string) => void,
): Promise<void> {
  const read = async (): Promise<Auth0Agreement[]> => {
    const found: Auth0Agreement[] = [];
    for (const audience of audiences === 'all' ? [undefined] : audiences) {
      const some = await auth0.agreements(clientId, audience === undefined ? {} : { audience });
      for (const agreement of some) onFound?.(agreement.audience);
      found.push(...some);
    }
    return found;
  };
  const left = await untilNone(async () => {
    const found = await read();
    for (const { id } of found) await auth0.deleteAgreement(id);
    // Read again at once, so that nothing is waited for when Auth0 shows the change right away.
    return found.length === 0 ? found : read();
  }, waiting);
  if (left.length > 0) throw new Error(`Auth0 still lists ${left.length} agreements of people to it after a minute`);
}

/**
 * Takes a client's access away: its grants first, so that nobody can agree
 * again in between, then everyone's agreements, which ends the refresh
 * tokens they gave it. Both are read back. Gives whether there was any.
 */
export async function takeAccessAway(
  auth0: Auth0Management, clientId: string, audiences: readonly string[] | 'all', waiting: Waiting,
  more: {
    /** The APIs to begin with. */
    readonly first?: readonly string[];
    /** Told of each API as its grant goes. */
    readonly cutOff?: (audience: string) => void;
    /** Told of the API of each grant or agreement as soon as it is seen, so that a run that fails knows there was one. */
    readonly onFound?: (audience: string) => void;
  } = {},
): Promise<boolean> {
  let hadAny = false;
  const onFound = (audience: string): void => {
    hadAny = true;
    more.onFound?.(audience);
  };
  const read = async (): Promise<Auth0Grant[]> => {
    const found = (await auth0.grantsOf(clientId)).filter((grant) => audiences === 'all' || audiences.includes(grant.audience));
    for (const { audience } of found) onFound(audience);
    return found;
  };
  const isFirst = (grant: Auth0Grant): number => (more.first?.includes(grant.audience) ? 0 : 1);
  const grants = (await read()).sort((a, b) => isFirst(a) - isFirst(b));
  for (const grant of grants) {
    await auth0.deleteGrant(grant.id);
    more.cutOff?.(grant.audience);
  }
  const left = await untilNone(read, waiting);
  if (left.length > 0) throw new Error(`Auth0 still lists its grant on ${left.map((grant) => grant.audience).join(' and ')} after a minute`);
  await endAgreements(auth0, clientId, audiences, waiting, onFound);
  return hadAny;
}

export async function hasAgreements(auth0: Auth0Management, clientId: string, audiences: readonly string[] | 'all'): Promise<boolean> {
  if (audiences === 'all') return (await auth0.agreements(clientId)).length > 0;
  for (const audience of audiences) if ((await auth0.agreements(clientId, { audience })).length > 0) return true;
  return false;
}
