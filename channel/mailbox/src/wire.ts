import { checkFile, checkPart } from './group-files.js';
import { cleanRole } from '@agents-io/protocol';
import { LETTER_ID, MAILBOX_ID, THREAD } from './ids.js';

/*
 * The mailbox's wire contract (docs/design/agent-mailbox §4.2, §5): the package's own, versioned
 * `v: 1`, the same on every transport. Nothing here is the kernel's.
 */

export const PREFIX = '/mailbox/v1';

export type LetterKind = 'ask' | 'task' | 'note' | 'reply';
export const KINDS: readonly LetterKind[] = ['ask', 'task', 'note', 'reply'];

/** A letter on the wire. No `from`: the receiver knows the sender from the token. */
export interface Letter {
  v: 1;
  id: string;
  thread: string;
  kind: LetterKind;
  inReplyTo: string | null;
  subject: string;
  body: string;
  hop: number;
  chain: string;
  sentAt: number;
  /** The writing agent's name, shown, never used to route; absent for a letter its person wrote. */
  agent?: string;
}

/** A side's card as its pals see it. */
export interface Card {
  id: string;
  name: string;
  machine?: string;
  bio: string;
}

/** What a receiver reports back about a letter it got (§5.5). */
export type LetterState = 'queued' | 'delivered' | 'held' | 'context' | 'answering' | 'draft' | 'answered' | 'ignored' | 'expired' | 'failed';

export type MailEvent =
  | GroupEvent
  | { type: 'letter'; letter: Letter }
  | { type: 'state'; id: string; state: LetterState; at: number }
  | { type: 'pal'; state: 'approved' | 'declined' | 'removed' | 'updated'; me: Card; addrs: string[] };

export interface Member {
  id: string;
  kind: 'person' | 'agent' | 'role';
  agent?: string;
  name: string;
  daemon: string;
  addedBy: string;
}

export interface Group {
  files?: boolean;
  id: string;
  name: string;
  home: string;
  members: Member[];
  seq: number;
}

export type GroupFile = { id: string; name: string; mime: string; size: number; sha256: string };
export interface Submission {
  file?: GroupFile;
  id: string;
  group: string;
  text: string;
  mentions: string[];
  replyTo?: string;
}

export interface Post extends Submission {
  seq: number;
  author: { person: string; daemon?: string; agent?: string };
  hop: number;
  chain: string;
  sentAt: number;
}

export type GroupEvent = { type: 'group'; group: string; invitation: number } & (
  | { action: 'invite'; name: string }
  | { action: 'join' | 'leave' | 'removed' | 'file.hello'; files?: boolean }
  | { action: 'roster'; files?: boolean; members: Member[]; revision: number; last: number }
  | { action: 'agent.add' | 'agent.remove'; agent: string }
  | { action: 'rate'; member: string }
  | { action: 'file'; sender: string; id: string; index: number; data: string }
  | { action: 'submit'; post: Submission; agent?: string }
  | { action: 'post'; post: Post }
);

export interface PairRequestBody {
  v: 1;
  code: string;
  me: Card;
  addrs: string[];
  /** What the inviter presents to the joiner. */
  token: string;
}

export interface PairAnswer {
  v: 1;
  request: string;
  /** What the joiner presents to the inviter. */
  token: string;
  me: Card;
  addrs: string[];
  state: 'pending';
}

export const LIMITS = {
  subject: 200,
  body: 16 * 1024,
  event: 64 * 1024,
  name: 40,
  machine: 255,
  bio: 80,
  /** A letter older than this, or this far ahead of us, is dropped (§4.2). */
  maxAgeMs: 7 * 24 * 3600_000,
  maxAheadMs: 24 * 3600_000,
  /** Events per poll answer. */
  pollBatch: 10,
  /** Longest a poll waits, seconds. */
  pollWaitS: 30,
} as const;

/** A wire error (`{ error: { code, message } }` with an HTTP status). */
export class WireError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown, max: number): v is string => typeof v === 'string' && v.length <= max;

const positive = (value: unknown): value is number => Number.isSafeInteger(value) && Number(value) > 0;
const person = (value: unknown): value is string => typeof value === 'string' && MAILBOX_ID.test(value);
const label = (value: unknown): value is string => str(value, LIMITS.name) && !!value.trim();
export const agentName = (value: unknown): value is string => typeof value === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value);
export function roleLabel(value: unknown): string | undefined {
  if (typeof value !== 'string' || !value.startsWith('role:')) return undefined;
  const label = value.slice(5);
  const cleaned = cleanRole(label);
  return cleaned.ok && cleaned.role === label ? label : undefined;
}
const groupAgent = (value: unknown): value is string => agentName(value) || roleLabel(value) !== undefined;
export const memberId = (daemon: string, agent?: string): string => agent ? `${daemon}:${agent}` : daemon;
function memberRef(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const split = value.indexOf(':');
  return split < 0 ? person(value) : person(value.slice(0, split)) && groupAgent(value.slice(split + 1));
}

export function submission(group: string, raw: unknown): Submission {
  if (!isObj(raw) || typeof raw.id !== 'string' || !LETTER_ID.test(raw.id) || typeof raw.text !== 'string' || !raw.text.trim()
    || !Array.isArray(raw.mentions) || !raw.mentions.every(memberRef) || (raw.replyTo !== undefined && (typeof raw.replyTo !== 'string' || !LETTER_ID.test(raw.replyTo))))
    throw new WireError(400, 'bad_post', 'expected a post id, text, member ids and optional replyTo');
  if (Buffer.byteLength(raw.text) > LIMITS.body) throw new WireError(413, 'too_large', 'post exceeds 16 KiB');
  return { group, id: raw.id, text: raw.text, ...(raw.file !== undefined ? { file: checkFile(raw.file) } : {}), mentions: [...new Set<string>(raw.mentions)], ...(raw.replyTo ? { replyTo: raw.replyTo } : {}) };
}

function groupEvent(raw: Record<string, unknown>): GroupEvent {
  const { group, invitation, action, post, members, revision, last } = raw;
  const invalid = new WireError(400, 'bad_group', 'invalid group event');
  if (typeof group !== 'string' || !/^g_[a-z2-7]{16}$/.test(group) || !positive(invitation)) throw invalid;
  const base = { type: 'group' as const, group, invitation };
  switch (action) {
    case 'file':
      if (typeof raw.sender !== 'string' || !MAILBOX_ID.test(raw.sender)) throw invalid;
      return { ...base, action, sender: raw.sender, ...checkPart(raw.id, raw.index, raw.data) };
    case 'invite':
      if (!label(raw.name)) throw invalid;
      return { ...base, action, name: raw.name };
    case 'join': case 'leave': case 'removed': case 'file.hello':
      return { ...base, action, ...(raw.files === true && { files: true }) };
    case 'agent.add': case 'agent.remove':
      if (!groupAgent(raw.agent)) throw invalid;
      return { ...base, action, agent: raw.agent };
    case 'rate':
      if (typeof raw.member !== 'string' || !memberRef(raw.member)) throw invalid;
      return { ...base, action, member: raw.member };
    case 'roster': {
      if (!positive(revision) || !(last === 0 || positive(last)) || !Array.isArray(members)) throw invalid;
      const roster = members.map((member: unknown): Member => {
        if (isObj(member) && member.kind === 'role' && person(member.daemon) && member.addedBy === member.daemon && typeof member.agent === 'string' && member.id === memberId(member.daemon, member.agent) && typeof member.name === 'string' && member.name === roleLabel(member.agent))
          return { id: member.id, daemon: member.daemon, kind: 'role', name: member.name, addedBy: member.daemon, agent: member.agent };
        if (isObj(member) && member.kind === 'agent' && person(member.daemon) && member.addedBy === member.daemon && agentName(member.agent) && member.id === memberId(member.daemon, member.agent) && label(member.name))
          return { id: member.id, daemon: member.daemon, kind: 'agent', name: member.name, addedBy: member.daemon, agent: member.agent };
        if (!isObj(member) || !person(member.id) || member.daemon !== member.id || member.kind !== 'person' || !label(member.name) || !person(member.addedBy)) throw invalid;
        return { id: member.id, daemon: member.id, kind: 'person', name: member.name, addedBy: member.addedBy };
      });
      const handles = roster.filter(member => member.kind !== 'role');
      if (new Set(roster.map(member => member.id)).size !== roster.length || new Set(handles.map(member => member.name)).size !== handles.length) throw invalid;
      return { ...base, action, members: roster, revision, last, ...(raw.files === true && { files: true }) };
    }
    case 'submit':
      if (raw.agent !== undefined && !groupAgent(raw.agent)) throw invalid;
      return { ...base, action, post: submission(group, post), ...(raw.agent ? { agent: raw.agent } : {}) };
    case 'post':
      if (!isObj(post) || !isObj(post.author) || !person(post.author.person) || !positive(post.seq) || !positive(post.hop) || !str(post.chain, 128) || !positive(post.sentAt)) throw invalid;
      if (post.author.agent !== undefined && !groupAgent(post.author.agent)) throw invalid;
      return { ...base, action, post: { ...submission(group, post), author: { person: post.author.person, ...(post.author.agent ? { daemon: post.author.person, agent: post.author.agent } : {}) }, seq: post.seq, hop: post.hop, chain: post.chain, sentAt: post.sentAt } };
    default: throw invalid;
  }
}

/** A card as received, its name and bio clipped to the limits; throws `WireError` 400 for a bad one. */
export function readCard(v: unknown): Card {
  if (!isObj(v) || typeof v.id !== 'string' || !MAILBOX_ID.test(v.id) || typeof v.name !== 'string' || !v.name.trim()) throw new WireError(400, 'bad_card', 'me: { id, name, bio }');
  const machine = typeof v.machine === 'string' ? v.machine.trim().slice(0, LIMITS.machine) : '';
  return { id: v.id, name: v.name.trim().slice(0, LIMITS.name), ...(machine ? { machine } : {}), bio: typeof v.bio === 'string' ? v.bio.slice(0, LIMITS.bio) : '' };
}

/** Addresses as received (`<transport>:<opaque>`, only `http:` ones are used here); at most 8. */
export function readAddrs(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v.filter((a): a is string => typeof a === 'string' && /^http:https?:\/\/[^\s]+$/.test(a) && a.length <= 512).slice(0, 8);
}

/**
 * A letter as received (§4.2): unknown keys (a `from`) dropped, an unknown kind read as `note`
 * (a newer sender never makes an older receiver start a turn), limits checked (`413`), shape
 * checked (`400`), age checked against `now` (`400 stale`).
 */
export function readLetter(v: unknown, now: number): Letter {
  if (!isObj(v)) throw new WireError(400, 'bad_letter', 'a letter is an object');
  if (v.v !== 1) throw new WireError(400, 'bad_version', 'letter v must be 1');
  if (typeof v.id !== 'string' || !LETTER_ID.test(v.id)) throw new WireError(400, 'bad_letter', 'id: lt_ and 26 base32 characters');
  if (typeof v.thread !== 'string' || !THREAD.test(v.thread)) throw new WireError(400, 'bad_letter', 'thread: ^[a-z0-9][a-z0-9_-]{0,63}$');
  const kind: LetterKind = KINDS.includes(v.kind as LetterKind) ? (v.kind as LetterKind) : 'note';
  const inReplyTo = v.inReplyTo === null || v.inReplyTo === undefined ? null : typeof v.inReplyTo === 'string' && LETTER_ID.test(v.inReplyTo) ? v.inReplyTo : undefined;
  if (inReplyTo === undefined) throw new WireError(400, 'bad_letter', 'inReplyTo: a letter id or null');
  if (kind === 'reply' && !inReplyTo) throw new WireError(400, 'bad_letter', 'a reply needs inReplyTo');
  if (typeof v.subject !== 'string' || typeof v.body !== 'string') throw new WireError(400, 'bad_letter', 'subject and body are strings');
  if (!str(v.subject, LIMITS.subject) || Buffer.byteLength(v.body) > LIMITS.body) throw new WireError(413, 'too_large', `subject at most ${LIMITS.subject} characters, body at most ${LIMITS.body} bytes`);
  if (!Number.isInteger(v.hop) || (v.hop as number) < 1) throw new WireError(400, 'bad_letter', 'hop: an integer from 1');
  if (typeof v.chain !== 'string' || !v.chain || v.chain.length > 128) throw new WireError(400, 'bad_letter', 'chain: a string');
  if (typeof v.sentAt !== 'number' || !Number.isFinite(v.sentAt)) throw new WireError(400, 'bad_letter', 'sentAt: ms');
  if (v.sentAt < now - LIMITS.maxAgeMs || v.sentAt > now + LIMITS.maxAheadMs) throw new WireError(400, 'stale', 'sentAt is more than 7 days old or more than 1 day ahead');
  const agent = typeof v.agent === 'string' && v.agent && v.agent.length <= 64 ? v.agent : undefined;
  return { v: 1, id: v.id, thread: v.thread, kind, inReplyTo, subject: v.subject, body: v.body, hop: v.hop as number, chain: v.chain, sentAt: v.sentAt, ...(agent ? { agent } : {}) };
}

const STATES: readonly LetterState[] = ['queued', 'delivered', 'held', 'context', 'answering', 'draft', 'answered', 'ignored', 'expired', 'failed'];

/** An event as received; throws `WireError` 400 for a bad one. */
export function readEvent(v: unknown, now: number): MailEvent {
  if (!isObj(v)) throw new WireError(400, 'bad_event', 'an event is an object');
  if (JSON.stringify(v).length > LIMITS.event) throw new WireError(413, 'too_large', `an event is at most ${LIMITS.event} bytes`);
  switch (v.type) {
    case 'group':
      return groupEvent(v);
    case 'letter':
      return { type: 'letter', letter: readLetter(v.letter, now) };
    case 'state':
      if (typeof v.id !== 'string' || !LETTER_ID.test(v.id) || !STATES.includes(v.state as LetterState)) throw new WireError(400, 'bad_event', 'state: { id, state, at }');
      return { type: 'state', id: v.id, state: v.state as LetterState, at: typeof v.at === 'number' ? v.at : now };
    case 'pal':
      if (!['approved', 'declined', 'removed', 'updated'].includes(v.state as string)) throw new WireError(400, 'bad_event', 'pal: state approved | declined | removed | updated');
      return { type: 'pal', state: v.state as 'approved', me: readCard(v.me), addrs: readAddrs(v.addrs) };
    default:
      throw new WireError(400, 'bad_event', 'type: letter | state | pal');
  }
}

/** An invite link (§3.1): where to reach the inviter, the code and the inviter's name. */
export function parseInvite(link: string): { base: string; code: string; name?: string } {
  let u: URL;
  try {
    u = new URL(link.trim());
  } catch {
    throw new WireError(400, 'bad_link', 'not an invite link (http(s)://…/mailbox/v1/join#c=…)');
  }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new WireError(400, 'bad_link', 'an invite link is http(s)');
  const path = u.pathname.replace(/\/+$/, '');
  if (!path.endsWith(`${PREFIX}/join`)) throw new WireError(400, 'bad_link', `an invite link ends in ${PREFIX}/join#c=…`);
  const frag = new URLSearchParams(u.hash.replace(/^#/, ''));
  const code = frag.get('c');
  if (!code || !/^[a-z2-7]{16,64}$/.test(code)) throw new WireError(400, 'bad_link', 'the link has no invite code (#c=…)');
  const name = frag.get('n') ?? undefined;
  return { base: `${u.protocol}//${u.host}${path.slice(0, -`${PREFIX}/join`.length)}`, code, ...(name ? { name } : {}) };
}

/** The base URL of an `http:` address, or undefined. */
export const httpBase = (addr: string): string | undefined => (addr.startsWith('http:') ? addr.slice('http:'.length).replace(/\/+$/, '') : undefined);
