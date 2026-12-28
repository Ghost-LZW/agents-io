import type { KernelDatabase, KernelStatement } from '@agents-io/protocol';
import type { Letter, LetterKind, LetterState, MailEvent } from './wire.js';

/*
 * The mailbox's tables in the kernel database (`module_mailbox_*`, docs/design/agent-mailbox §2.1,
 * §8.4): this side's card, the pals, the letters both ways, the outbox per pal, and the open
 * approvals of letter turns. Every write is one statement, committed when it returns: a letter
 * answered `delivered` (or acked) is on disk first.
 */

/** How the pal relationship stands, seen from this side. */
export type PalState =
  /** They asked us (a pair request waits for the owner's approve). */
  | 'request'
  /** We asked them and wait for their owner's approve. */
  | 'asked'
  | 'approved'
  /** We declined their request: their token polls only until the answer is taken. */
  | 'declined'
  | 'removed'
  /** Removed or declined for good: that mailbox id's pair requests are refused. */
  | 'blocked';

/** The modes of increment 2 (`confirm` comes with the held-letter cards, increment 3). */
export type Mode = 'context' | 'draft' | 'answer';
export const MODES: readonly Mode[] = ['context', 'draft', 'answer'];

export interface PalRow {
  id: string;
  mailboxId: string;
  name: string;
  machine?: string;
  localName?: boolean;
  bio: string;
  state: PalState;
  mode: Mode;
  tokenHash: string | null;
  addrs: string[];
  request: string | null;
  reachable: boolean;
  lastPoll: number | null;
  createdAt: number;
  updatedAt: number;
}

/** A letter row: `phase` is the store's (§8.4), `state` what `aio mail` shows (§5.5). */
export interface LetterRow {
  pal: string;
  id: string;
  dir: 'in' | 'out';
  kind: LetterKind;
  thread: string;
  subject: string;
  body: string;
  inReplyTo: string | null;
  hop: number;
  chain: string;
  sentAt: number;
  agent: string | null;
  /** In: `received` (committed, not placed yet), `placed`. Out: `sent`. */
  phase: 'received' | 'placed' | 'sent';
  state: LetterState;
  /** The pal's mode when the letter came in. */
  mode: Mode | null;
  /** Where it was placed: the input id and session (in). */
  inputId: string | null;
  session: string | null;
  /** A reply waiting for the owner: its text and the cause it goes out with. */
  draft: { text: string; hop: number; chain: string } | null;
  at: number;
  updatedAt: number;
}

export interface OutboxRow {
  seq: number;
  pal: string;
  event: MailEvent;
  bytes: number;
  at: number;
}

export interface ApprovalRow {
  requestId: string;
  session: string;
  pal: string;
  letter: string | null;
  summary: string;
  at: number;
}

type Q =
  | 'meGet' | 'meSet'
  | 'palGet' | 'palByToken' | 'palByMailbox' | 'palByRequest' | 'palAll' | 'palPut'
  | 'letterGet' | 'letterById' | 'letterPut' | 'letterByPhase' | 'letterBySession' | 'letterAll' | 'letterByInput' | 'letterPrune' | 'draftsFor'
  | 'outAdd' | 'outFor' | 'outOne' | 'outDel' | 'outDelPal' | 'outCount' | 'outTotal' | 'outOld'
  | 'apAdd' | 'apAll' | 'apDel';

// Eight compact part references cost one event slot. Count all bytes and
// charge ordinary events at their original rate, including the group post.
const outboxBudget = `SELECT COUNT(*) - (COALESCE(SUM(CASE WHEN
  json_extract(event,'$.type')='group' AND json_extract(event,'$.action')='file'
  AND json_extract(event,'$.data')='' THEN 1 ELSE 0 END),0) * 7 / 8) AS n,
  COALESCE(SUM(bytes),0) AS b FROM module_mailbox_outbox`;

export class MailboxStore {
  private readonly q: Record<Q, KernelStatement>;

  constructor(private readonly db: KernelDatabase) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS module_mailbox_me (k TEXT PRIMARY KEY, v TEXT NOT NULL) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS module_mailbox_pals (
        id TEXT PRIMARY KEY, mailbox_id TEXT NOT NULL, name TEXT NOT NULL, bio TEXT NOT NULL, state TEXT NOT NULL,
        mode TEXT NOT NULL, token_hash TEXT, addrs TEXT NOT NULL, request TEXT, reachable INTEGER NOT NULL,
        last_poll INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS module_mailbox_pals_token ON module_mailbox_pals (token_hash);
      CREATE INDEX IF NOT EXISTS module_mailbox_pals_mailbox ON module_mailbox_pals (mailbox_id);
      CREATE TABLE IF NOT EXISTS module_mailbox_letters (
        pal TEXT NOT NULL, id TEXT NOT NULL, dir TEXT NOT NULL, kind TEXT NOT NULL, thread TEXT NOT NULL,
        subject TEXT NOT NULL, body TEXT NOT NULL, in_reply_to TEXT, hop INTEGER NOT NULL, chain TEXT NOT NULL,
        sent_at INTEGER NOT NULL, agent TEXT, phase TEXT NOT NULL, state TEXT NOT NULL, mode TEXT,
        input_id TEXT, session TEXT, draft TEXT, at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        PRIMARY KEY (pal, id, dir)) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS module_mailbox_letters_id ON module_mailbox_letters (id);
      CREATE INDEX IF NOT EXISTS module_mailbox_letters_phase ON module_mailbox_letters (phase);
      CREATE INDEX IF NOT EXISTS module_mailbox_letters_session ON module_mailbox_letters (session, state);
      CREATE TABLE IF NOT EXISTS module_mailbox_outbox (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, pal TEXT NOT NULL, event TEXT NOT NULL, bytes INTEGER NOT NULL, at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS module_mailbox_outbox_pal ON module_mailbox_outbox (pal, seq);
      CREATE TABLE IF NOT EXISTS module_mailbox_approvals (
        request_id TEXT PRIMARY KEY, session TEXT NOT NULL, pal TEXT NOT NULL, letter TEXT, summary TEXT NOT NULL, at INTEGER NOT NULL) WITHOUT ROWID;
    `);
    const p = (sql: string) => db.prepare(sql);
    const columns = p('PRAGMA table_info(module_mailbox_pals)').all() as { name: string }[];
    if (!columns.some(column => column.name === 'machine')) db.exec('ALTER TABLE module_mailbox_pals ADD COLUMN machine TEXT');
    if (!columns.some(column => column.name === 'local_name')) db.exec('ALTER TABLE module_mailbox_pals ADD COLUMN local_name INTEGER');
    this.q = {
      meGet: p('SELECT v FROM module_mailbox_me WHERE k = ?'),
      meSet: p('INSERT INTO module_mailbox_me (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v'),
      palGet: p('SELECT * FROM module_mailbox_pals WHERE id = ?'),
      palByToken: p('SELECT * FROM module_mailbox_pals WHERE token_hash = ?'),
      palByMailbox: p('SELECT * FROM module_mailbox_pals WHERE mailbox_id = ? ORDER BY updated_at DESC'),
      palByRequest: p('SELECT * FROM module_mailbox_pals WHERE request = ?'),
      palAll: p('SELECT * FROM module_mailbox_pals ORDER BY created_at'),
      palPut: p(`INSERT INTO module_mailbox_pals (id, mailbox_id, name, bio, state, mode, token_hash, addrs, request, reachable, last_poll, created_at, updated_at, machine, local_name)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET mailbox_id = excluded.mailbox_id, name = excluded.name, bio = excluded.bio, state = excluded.state, mode = excluded.mode,
          machine = excluded.machine, local_name = excluded.local_name,
          token_hash = excluded.token_hash, addrs = excluded.addrs, request = excluded.request, reachable = excluded.reachable, last_poll = excluded.last_poll, updated_at = excluded.updated_at`),
      letterGet: p('SELECT * FROM module_mailbox_letters WHERE pal = ? AND id = ? AND dir = ?'),
      letterById: p('SELECT * FROM module_mailbox_letters WHERE id = ? ORDER BY at'),
      letterPut: p(`INSERT INTO module_mailbox_letters (pal, id, dir, kind, thread, subject, body, in_reply_to, hop, chain, sent_at, agent, phase, state, mode, input_id, session, draft, at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(pal, id, dir) DO UPDATE SET phase = excluded.phase, state = excluded.state, input_id = excluded.input_id, session = excluded.session,
          draft = excluded.draft, updated_at = excluded.updated_at`),
      letterByPhase: p('SELECT * FROM module_mailbox_letters WHERE phase = ? ORDER BY at'),
      letterBySession: p('SELECT * FROM module_mailbox_letters WHERE session = ? AND state = ? ORDER BY at'),
      letterAll: p('SELECT * FROM module_mailbox_letters ORDER BY at, id'),
      letterByInput: p('SELECT * FROM module_mailbox_letters WHERE input_id = ?'),
      draftsFor: p("SELECT * FROM module_mailbox_letters WHERE pal = ? AND dir = 'in' AND state IN ('draft', 'failed') AND draft IS NOT NULL"),
      letterPrune: p("DELETE FROM module_mailbox_letters WHERE at < ? AND draft IS NULL AND state NOT IN ('draft', 'held', 'answering')"),
      outAdd: p('INSERT INTO module_mailbox_outbox (pal, event, bytes, at) VALUES (?, ?, ?, ?)'),
      outOne: p('SELECT * FROM module_mailbox_outbox WHERE pal = ? AND seq = ?'),
      outFor: p('SELECT * FROM module_mailbox_outbox WHERE pal = ? ORDER BY seq LIMIT ?'),
      outDel: p('DELETE FROM module_mailbox_outbox WHERE pal = ? AND seq = ?'),
      outDelPal: p('DELETE FROM module_mailbox_outbox WHERE pal = ?'),
      outCount: p(outboxBudget + ' WHERE pal = ?'),
      outTotal: p(outboxBudget),
      outOld: p('SELECT * FROM module_mailbox_outbox WHERE at < ? ORDER BY seq'),
      apAdd: p('INSERT INTO module_mailbox_approvals (request_id, session, pal, letter, summary, at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(request_id) DO NOTHING'),
      apAll: p('SELECT * FROM module_mailbox_approvals ORDER BY at'),
      apDel: p('DELETE FROM module_mailbox_approvals WHERE request_id = ?'),
    };
  }

  // ---- this side ----

  me(k: string): string | undefined {
    return (this.q.meGet.get(k) as { v: string } | undefined)?.v;
  }

  setMe(k: string, v: string): void {
    this.q.meSet.run(k, v);
  }

  // ---- pals ----

  pal(id: string): PalRow | undefined {
    return palRow(this.q.palGet.get(id));
  }

  palByToken(hash: string): PalRow | undefined {
    return palRow(this.q.palByToken.get(hash));
  }

  palsByMailbox(mailboxId: string): PalRow[] {
    return this.q.palByMailbox.all(mailboxId).map((r) => palRow(r)!);
  }

  palByRequest(request: string): PalRow | undefined {
    return palRow(this.q.palByRequest.get(request));
  }

  pals(): PalRow[] {
    return this.q.palAll.all().map((r) => palRow(r)!);
  }

  putPal(p: PalRow): void {
    this.q.palPut.run(p.id, p.mailboxId, p.name, p.bio, p.state, p.mode, p.tokenHash, JSON.stringify(p.addrs), p.request, p.reachable ? 1 : 0, p.lastPoll, p.createdAt, p.updatedAt, p.machine ?? null, p.localName === undefined ? null : Number(p.localName));
  }

  // ---- letters ----

  letter(pal: string, id: string, dir: 'in' | 'out'): LetterRow | undefined {
    return letterRow(this.q.letterGet.get(pal, id, dir));
  }

  lettersById(id: string): LetterRow[] {
    return this.q.letterById.all(id).map((r) => letterRow(r)!);
  }

  letterByInput(inputId: string): LetterRow | undefined {
    return letterRow(this.q.letterByInput.get(inputId));
  }

  /** Insert, or update a row's phase, state, placement and draft (the rest of a letter never changes). */
  putLetter(l: LetterRow): void {
    this.q.letterPut.run(
      l.pal, l.id, l.dir, l.kind, l.thread, l.subject, l.body, l.inReplyTo, l.hop, l.chain, l.sentAt, l.agent,
      l.phase, l.state, l.mode, l.inputId, l.session, l.draft ? JSON.stringify(l.draft) : null, l.at, l.updatedAt,
    );
  }

  lettersInPhase(phase: LetterRow['phase']): LetterRow[] {
    return this.q.letterByPhase.all(phase).map((r) => letterRow(r)!);
  }

  lettersOf(session: string, state: LetterState): LetterRow[] {
    return this.q.letterBySession.all(session, state).map((r) => letterRow(r)!);
  }

  letters(): LetterRow[] {
    return this.q.letterAll.all().map((r) => letterRow(r)!);
  }

  draftsFor(pal: string): LetterRow[] {
    return this.q.draftsFor.all(pal).map((row) => letterRow(row)!);
  }

  pruneLetters(before: number): void {
    this.q.letterPrune.run(before);
  }

  // ---- outbox ----

  enqueue(pal: string, event: MailEvent, at: number): number {
    const json = JSON.stringify(event);
    return Number((this.q.outAdd.run(pal, json, Buffer.byteLength(json), at) as { lastInsertRowid: number | bigint }).lastInsertRowid);
  }

  outboxRow(pal: string, seq: number): OutboxRow | undefined {
    const row = this.q.outOne.get(pal, seq) as (Omit<OutboxRow, 'event'> & { event: string }) | undefined;
    return row && { ...row, event: JSON.parse(row.event) as MailEvent };
  }

  outbox(pal: string, limit: number): OutboxRow[] {
    return (this.q.outFor.all(pal, limit) as { seq: number; pal: string; event: string; bytes: number; at: number }[]).map((r) => ({ ...r, event: JSON.parse(r.event) as MailEvent }));
  }

  /** Remove one event of `pal`'s outbox; whether it was there. */
  dequeue(pal: string, seq: number): boolean {
    return Number((this.q.outDel.run(pal, seq) as { changes: number | bigint }).changes) > 0;
  }

  dropOutbox(pal: string): void {
    this.q.outDelPal.run(pal);
  }

  outboxSize(pal?: string): { events: number; bytes: number } {
    const r = (pal === undefined ? this.q.outTotal.get() : this.q.outCount.get(pal)) as { n: number; b: number };
    return { events: Number(r.n), bytes: Number(r.b) };
  }

  outboxOlderThan(at: number): OutboxRow[] {
    return (this.q.outOld.all(at) as { seq: number; pal: string; event: string; bytes: number; at: number }[]).map((r) => ({ ...r, event: JSON.parse(r.event) as MailEvent }));
  }

  // ---- open approvals of letter turns ----

  addApproval(a: ApprovalRow): void {
    this.q.apAdd.run(a.requestId, a.session, a.pal, a.letter, a.summary, a.at);
  }

  approvals(): ApprovalRow[] {
    return (this.q.apAll.all() as { request_id: string; session: string; pal: string; letter: string | null; summary: string; at: number }[]).map((r) => ({ requestId: r.request_id, session: r.session, pal: r.pal, letter: r.letter, summary: r.summary, at: r.at }));
  }

  dropApproval(requestId: string): void {
    this.q.apDel.run(requestId);
  }
}

function palRow(r: unknown): PalRow | undefined {
  if (!r) return undefined;
  const x = r as Record<string, unknown>;
  return {
    id: x.id as string,
    mailboxId: x.mailbox_id as string,
    name: x.name as string,
    ...(typeof x.machine === 'string' ? { machine: x.machine } : {}),
    ...(x.local_name != null ? { localName: x.local_name === 1 } : {}),
    bio: x.bio as string,
    state: x.state as PalState,
    mode: x.mode as Mode,
    tokenHash: (x.token_hash as string | null) ?? null,
    addrs: JSON.parse(x.addrs as string) as string[],
    request: (x.request as string | null) ?? null,
    reachable: Number(x.reachable) === 1,
    lastPoll: x.last_poll === null || x.last_poll === undefined ? null : Number(x.last_poll),
    createdAt: Number(x.created_at),
    updatedAt: Number(x.updated_at),
  };
}

function letterRow(r: unknown): LetterRow | undefined {
  if (!r) return undefined;
  const x = r as Record<string, unknown>;
  return {
    pal: x.pal as string,
    id: x.id as string,
    dir: x.dir as 'in' | 'out',
    kind: x.kind as LetterKind,
    thread: x.thread as string,
    subject: x.subject as string,
    body: x.body as string,
    inReplyTo: (x.in_reply_to as string | null) ?? null,
    hop: Number(x.hop),
    chain: x.chain as string,
    sentAt: Number(x.sent_at),
    agent: (x.agent as string | null) ?? null,
    phase: x.phase as LetterRow['phase'],
    state: x.state as LetterState,
    mode: (x.mode as Mode | null) ?? null,
    inputId: (x.input_id as string | null) ?? null,
    session: (x.session as string | null) ?? null,
    draft: x.draft ? (JSON.parse(x.draft as string) as LetterRow['draft']) : null,
    at: Number(x.at),
    updatedAt: Number(x.updated_at),
  };
}

/** A letter as the wire carries it, from its row. */
export function wireLetter(l: LetterRow): Letter {
  return { v: 1, id: l.id, thread: l.thread, kind: l.kind, inReplyTo: l.inReplyTo, subject: l.subject, body: l.body, hop: l.hop, chain: l.chain, sentAt: l.sentAt, ...(l.agent ? { agent: l.agent } : {}) };
}
