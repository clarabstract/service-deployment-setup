import { randomBytes } from 'node:crypto';

const ALPHABET = '0123456789abcdefghjkmnpqrstvwxyz';
const WIRE_ID = /^[0-7][0-9a-hjkmnp-tv-z]{25}$/;

/** Whether `value` is an ID in wire form, as jwt-tenant-auth's `WireId` has it. */
export const isWireId = (value: unknown): value is string => typeof value === 'string' && WIRE_ID.test(value);

/** A new ID in wire form, with the layout of a version 7 UUID as the runtime's own IDs have. */
export function newWireId(now: number = Date.now()): string {
  const bytes = randomBytes(16);
  bytes.writeUIntBE(now, 0, 6);
  bytes[6] = (bytes[6]! & 0x0f) | 0x70;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  let value = BigInt(`0x${bytes.toString('hex')}`);
  let text = '';
  for (let i = 0; i < 26; i++) {
    text = ALPHABET[Number(value & 31n)] + text;
    value >>= 5n;
  }
  return text;
}
