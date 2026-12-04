import { createHash, randomBytes } from 'node:crypto';

/*
 * Ids and tokens of the agent mailbox (docs/design/agent-mailbox §3.2, §4.2): base32 in lower case
 * (RFC 4648 alphabet), so every id is safe in a URL, a thread name and a session key.
 */

const ALPHABET = 'abcdefghijklmnopqrstuvwxyz234567';

/** Lower-case RFC 4648 base32, no padding. */
export function base32(bytes: Uint8Array): string {
  let out = '';
  let bits = 0;
  let value = 0;
  for (const b of bytes) {
    value = (value << 8) | b;
    bits += 8;
    while (bits >= 5) {
      out += ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out;
}

/** This mailbox, to its pals: `p_` + 16 base32 (80 bits). */
export const mintMailboxId = (): string => `p_${base32(randomBytes(10))}`;

/** A letter id: `lt_` + 26 base32 (130 bits). */
export const mintLetterId = (): string => `lt_${base32(randomBytes(17)).slice(0, 26)}`;

/** A letter id derived from `seed` (the same seed, the same id: a retried send, a reply to one letter). */
export const letterIdOf = (seed: string): string => `lt_${base32(createHash('sha256').update(seed).digest()).slice(0, 26)}`;

/** An invite code: 128 bits. */
export const mintInviteCode = (): string => base32(randomBytes(16));

/** A pair request: `rq_` + 8 base32. */
export const mintRequestId = (): string => `rq_${base32(randomBytes(5))}`;

/** A bearer token: `mbx_` + 256 bits base64url. The side that checks it keeps only `tokenHash`. */
export const mintToken = (): string => `mbx_${randomBytes(32).toString('base64url')}`;

export const tokenHash = (token: string): string => createHash('sha256').update(token).digest('hex');

/** A new chain id for a letter a person wrote (hop 1 of a new chain). */
export const mintChain = (): string => `c_${base32(randomBytes(10))}`;

export const LETTER_ID = /^lt_[a-z2-7]{26}$/;
export const MAILBOX_ID = /^p_[a-z2-7]{16}$/;
export const THREAD = /^[a-z0-9][a-z0-9_-]{0,63}$/;
/** A pal's local id: what the CLI names and the envelope's `channelUserId` carries. */
export const PAL_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;

/** Lower-case ASCII words joined by `-`, at most `max` characters; empty when nothing is left. */
export function slugOf(text: string, max: number): string {
  const s = text
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, max)
    .replace(/-+$/g, '');
  return s;
}

/** A pal's local id from its name: its slug (else `pal`), `-2`, `-3` … on a clash. */
export function palIdOf(name: string, taken: (id: string) => boolean): string {
  const base = slugOf(name, 36) || 'pal';
  if (!taken(base)) return base;
  for (let i = 2; ; i++) if (!taken(`${base}-${i}`)) return `${base}-${i}`;
}

/** A thread for a letter that names none: the subject's slug, else `t_` + 8 hex. */
export function threadOf(subject: string): string {
  const s = slugOf(subject, 64);
  return s && THREAD.test(s) ? s : `t_${randomBytes(4).toString('hex')}`;
}
