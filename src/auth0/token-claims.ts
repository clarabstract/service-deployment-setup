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

/** Whom a token is for, as the membership Action writes it. */
export interface Member {
  readonly userId: string;
  readonly tenantId: string;
  readonly roles: readonly string[];
}

/** The member a token names, with the roles they have in their default tenant; or what is wrong with the claims, by name and never by value. */
export function memberIn(payload: Record<string, unknown>, namespace: string): Member | string[] {
  const claim = (name: string): unknown => payload[namespace + name];
  const problems = ['user_id', 'tenants', 'default_tenant'].filter((name) => !Object.hasOwn(payload, namespace + name)).map((name) => `the claim ${name} is missing`);
  if (claimsIn(payload, namespace).some((name) => !['user_id', 'tenants', 'default_tenant', 'tenant_names'].includes(name.slice(namespace.length)))) {
    problems.push('there is a claim in the namespace that the membership Action never sets');
  }
  if (problems.length > 0) return problems;
  const [userId, tenants, tenantId] = [claim('user_id'), claim('tenants'), claim('default_tenant')];
  const isMap = typeof tenants === 'object' && tenants !== null && !Array.isArray(tenants);
  const roles = isMap && typeof tenantId === 'string' && Object.hasOwn(tenants, tenantId) ? (tenants as Record<string, unknown>)[tenantId] : undefined;
  if (typeof userId !== 'string') problems.push("the claim user_id isn't a text");
  if (!Array.isArray(roles) || !roles.every((role) => typeof role === 'string')) problems.push('the claim tenants has no roles for the default tenant');
  return problems.length > 0 ? problems : { userId: userId as string, tenantId: tenantId as string, roles: roles as string[] };
}
