import type { Config } from './config.ts';
import { badInput } from './setup-error.ts';

/**
 * Every string that follows from where the service answers. Each is worked
 * out once, here, and the same string goes everywhere it is needed.
 */
export interface Address {
  /** The public address: an https origin with nothing after it. */
  readonly origin: string;
  /** The API's identifier and every token's `aud`. */
  readonly audience: string;
  /** What the claims' names start with. */
  readonly namespace: string;
  /** The Cloud Run address, which answers with or without a custom domain. */
  readonly runAppOrigin: string;
  /** The Auth0 tenant as an issuer, with its final slash. */
  readonly issuer: string;
  readonly keysUrl: string;
}

export function workOutAddress(config: Config, serviceName: string, projectNumber: string): Address {
  if (!/^\d+$/.test(projectNumber)) throw new Error('The project number is not a number.');
  const label = `${serviceName}-${projectNumber}`;
  if (label.length > 63) {
    throw badInput(`service.name: with the project number after it, ${label} is over 63 characters.`);
  }
  const runAppOrigin = `https://${label}.${config.google.region}.run.app`;
  const origin = config.service.customDomain === undefined ? runAppOrigin : `https://${config.service.customDomain}`;
  const issuer = `https://${config.auth0.domain}/`;
  return {
    origin,
    audience: `${origin}/mcp`,
    namespace: `${origin}/`,
    runAppOrigin,
    issuer,
    keysUrl: `${issuer}.well-known/jwks.json`,
  };
}
