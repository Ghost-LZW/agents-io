import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';

/*
 * Ids, secrets and their hashes (docs/design/host-executor §2.2, §4.2): base32 is RFC 4648,
 * lowercase, no padding; secrets are base64url without padding.
 */

const B32 = 'abcdefghijklmnopqrstuvwxyz234567';

/** `n` random base32 characters (5 bits each). */
export function randomB32(n: number): string {
  const bytes = randomBytes(Math.ceil((n * 5) / 8));
  let out = '';
  let acc = 0;
  let bits = 0;
  for (const b of bytes) {
    acc = (acc << 8) | b;
    bits += 8;
    while (bits >= 5 && out.length < n) {
      out += B32[(acc >>> (bits - 5)) & 31];
      bits -= 5;
    }
    acc &= (1 << bits) - 1;
  }
  return out;
}

export const newHostId = () => `h_${randomB32(16)}`;
export const newMachineId = () => `m_${randomB32(20)}`;
/** 128 random bits (26 base32 characters, the last one carrying 2 spare bits). */
export const newBid = () => `b_${randomB32(26)}`;
export const newInviteCode = () => `aioi_${randomB32(26)}`;
/**
 * `@<machine>/<target>`: the adapter id of the sessions on a machine's executor instance `target`,
 * a placed (created) session's and an adopted terminal agent's (on the machine's observe instance) alike.
 */
export const placedAdapterId = (machine: string, target: string): string => `@${machine}/${target}`;
/**
 * The key of a session adopted from a machine's list of terminal agents: `s:<agent>:<12 base32>`, the
 * scheme of a created session's key, from the machine and the conversation, so adopting that
 * conversation again finds the same session. Keys of adoptions made before (`observe:<machineId>/<nativeId>`)
 * stay as they are: a key is an opaque id.
 */
export function adoptedSessionKey(agent: string | undefined, machineId: string, nativeId: string): string {
  const h = createHash('sha256').update(`adopt\u0000${machineId}\u0000${nativeId}`).digest();
  let out = '';
  for (let i = 0; i < 12; i++) out += B32[h[i]! & 31];
  return agent !== undefined ? `s:${agent}:${out}` : `s:${out}`;
}
/** 256 random bits in base64url: a machine token's secret, or a dial token's. */
export const newSecret = () => randomBytes(32).toString('base64url');

/** SHA-256, hex: how the host stores invite codes and machine tokens. */
export const sha256 = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');

/** Two hex SHA-256 digests compared in constant time. */
export function sameHash(a: string, b: string): boolean {
  const x = Buffer.from(a, 'hex');
  const y = Buffer.from(b, 'hex');
  return x.length === 32 && y.length === 32 && timingSafeEqual(x, y);
}
