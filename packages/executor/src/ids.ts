import { createHash, randomBytes } from 'node:crypto';

const B32 = 'abcdefghijklmnopqrstuvwxyz234567';

/** RFC 4648 base32, lowercase, no padding (docs/design/host-executor §2.2). */
export function base32(bytes: Uint8Array): string {
  let out = '';
  let bits = 0;
  let acc = 0;
  for (const b of bytes) {
    acc = (acc << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += B32[(acc >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += B32[(acc << (5 - bits)) & 31];
  return out;
}

/** `<prefix>_` + 128 random bits in base32 (26 characters): `esid`, `jid`, `instanceId`, a pane's launch id (`l`). */
export const randomId = (prefix: 'e' | 'j' | 'i' | 'l'): string => `${prefix}_${base32(randomBytes(16))}`;

/** 128 random bits, base64url: a join's `joinNonce`. */
export const randomNonce = (): string => randomBytes(16).toString('base64url');

export const sha256hex = (s: string): string => createHash('sha256').update(s).digest('hex');
