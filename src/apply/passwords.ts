import { randomBytes } from 'node:crypto';

/** 256 random bits or more as text that needs no escaping, with what Neon's rules for a password ask. */
export function newPassword(bytes = 32): string {
  for (;;) {
    const text = randomBytes(bytes).toString('base64url');
    if (/[a-z]/.test(text) && /[A-Z]/.test(text) && /\d/.test(text) && !/(.)\1\1/.test(text) && !text.startsWith('-')) return text;
  }
}

/** The script's client secret, in 64 characters: Auth0 refuses one of fewer than 48. */
export const newClientSecret = (): string => newPassword(48);
