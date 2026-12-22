/** A token's payload, read without checking its signature: only ever beside the service's own token check. */
export function decodeToken(token: string): Record<string, unknown> | undefined {
  const parts = token.split('.');
  if (parts.length !== 3) return undefined;
  try {
    const payload: unknown = JSON.parse(Buffer.from(parts[1]!, 'base64url').toString('utf8'));
    return typeof payload === 'object' && payload !== null && !Array.isArray(payload) ? (payload as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

export const scopesOf = (payload: Record<string, unknown> | undefined): string[] =>
  typeof payload?.['scope'] === 'string' ? payload['scope'].split(' ').filter((scope) => scope !== '') : [];

export const claimsIn = (payload: Record<string, unknown>, namespace: string): string[] =>
  Object.keys(payload).filter((name) => name.startsWith(namespace));

export interface ExpectedMember {
  readonly userId: string;
  readonly householdId: string;
  readonly role: 'CHAT' | 'SCRIPT';
}

/** The claims in the namespace that aren't the stub's three with these values, by name and never by value. */
export function membershipProblems(token: string, namespace: string, expected: ExpectedMember): string[] {
  const payload = decodeToken(token);
  if (payload === undefined) return ["the token isn't a signed JWT"];
  const wanted: Record<string, unknown> = {
    user_id: expected.userId,
    tenants: { [expected.householdId]: [expected.role] },
    default_tenant: expected.householdId,
  };
  const problems: string[] = [];
  for (const [name, value] of Object.entries(wanted)) {
    if (!Object.hasOwn(payload, namespace + name)) problems.push(`the claim ${name} is missing`);
    else if (JSON.stringify(payload[namespace + name]) !== JSON.stringify(value)) problems.push(`the claim ${name} has another value`);
  }
  for (const name of claimsIn(payload, namespace)) {
    if (!Object.hasOwn(wanted, name.slice(namespace.length))) problems.push('there is a claim in the namespace that the stub never sets');
  }
  return problems;
}
