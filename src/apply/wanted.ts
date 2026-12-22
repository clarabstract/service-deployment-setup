import { SIGN_IN_CALLBACK, type Config } from '../config.ts';
import type { ServiceDescription } from '../service-code/describe.ts';

type Scopes = ServiceDescription['scopes'];

/** Where the owner's app may return to: with confirm-sign-in's address only while the stub is unproven. */
export const redirectUrls = (config: Config, proven: boolean): string[] => [
  ...config.owner.redirectUrls,
  ...(proven ? [] : [SIGN_IN_CALLBACK]),
];

export const scriptScopes = (config: Config, scopes: Scopes): string[] =>
  config.script.access === 'read' ? [scopes.read] : [scopes.read, scopes.write];
