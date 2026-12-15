import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { restoreEach, waitActionId, type BodyOf, type FeedNoticeBlock, type ReplyRoute, type RestoreFailure, type RestoreLog, type SessionEvent, type Wait, type WaitEvent, type WaitNotice, type WaitNoticeBlock, type WaitState, type Waiter } from '@agents-io/protocol';
import type { OwnerFeedGroup } from './identity.js';
import type { SessionLog } from './log.js';
import { oneLine, waitNoticeLine } from './wait-line.js';

export { waitNoticeLine };

/*
 * Waits (docs/design/waited-on): a durable promise that a waiter hears how a session (the child)
 * goes. `WaitRegistry` keeps the waits, the claims of what each one already told
 * (`wait_delivered`) and every person's feed (`wait_notices`) in SQLite, next to the session log.
 * `WaitDispatcher` reads each waited child's committed log after the wait's cursor and derives
 * the events (`needs_you`, `turn`, `finished`); for a person waiter the feed row, the claim and the
 * cursor are written in one transaction, so a notice is never lost across a restart and never told
 * twice. Only then is the person's channel touched, at most once (`WaitChannel`): the child's covered
 * turn is mirrored onto their route (claimed `mirror:<turnId>` first), and the line that ends the
 * wait goes through the outbox under `wait:<waitId>:<eventId>`. The hub's event listener only wakes
 * a pump: the pump reads the log, a missed wake-up loses nothing.
 */

const DAY = 86_400_000;

/** One row the dispatcher derived, before it is stored. */
export interface WaitDelivery {
  eventId: string;
  event: WaitEvent;
  block: WaitNoticeBlock;
  /** Only a bound ask may carry an original for a session waiter. Never append this to a general notice. */
  answer?: { line?: string; body?: string; replyMode?: 'quiet' };
  /** The wait ends with it (`done`). */
  final: boolean;
  /** Written to the feed (an event the wait does not ask for only moves the cursor, unless it ends the wait). */
  tell: boolean;
}

export interface WaitListFilter {
  child?: string;
  /** A person id or a session key. */
  waiter?: string;
  state?: WaitState;
}

export interface NoticeQuery {
  after?: number;
  all?: boolean;
  wait?: string;
  limit?: number;
}

/** `person:<id>` or `session:<key>`: whom a wait tells. */
export const waiterKey = (w: Waiter): string => ('person' in w ? `person:${w.person}` : `session:${w.session}`);

export interface WaitRegistryOptions {
  /** Invalidate the original item projection after a binding or lifecycle change. */
  onAskDirty?: (itemId: string) => void;
  /** SQLite file, or `:memory:` (default). Ignored when `db` is given. */
  path?: string;
  /** Share an open database (`SqliteSessionLog.db`); the registry then never closes it. */
  db?: DatabaseSync;
  now?: () => number;
  /** Map any principal alias of a person to that person's single canonical feed principal. */
  canonicalPerson?: (person: string) => string;
  log?: RestoreLog;
  onRestoreFailure?: (failure: RestoreFailure) => void;
}

type Q = 'put' | 'del' | 'all' | 'claim' | 'delClaims' | 'notice' | 'freeNotice' | 'hasFreeNotice' | 'read' | 'readWait' | 'unread' | 'unreadOf' | 'ack' | 'ackRead' | 'ackWait' | 'ackWaitRead' | 'ackEvent' | 'ackEventRead' | 'pruneClaims' | 'pruneNotices' | 'delPersonNotices' | 'rateGet' | 'ratePut' | 'pruneRates';

interface RawNoticeRow {
  seq: number;
  at: number;
  wait_id: string | null;
  source: 'wait' | 'notice';
  event_id: string;
  event: WaitEvent | 'notice';
  child: string;
  final: number;
  block: string;
  read_at: number | null;
}

function rowToNotice(r: RawNoticeRow): WaitNotice {
  return {
    seq: Number(r.seq),
    at: Number(r.at),
    wait: r.wait_id,
    source: r.source ?? (r.wait_id === null ? 'notice' : 'wait'),
    eventId: r.event_id,
    event: r.event,
    child: r.child,
    final: r.final === 1,
    read: r.read_at !== null,
    block: JSON.parse(r.block) as WaitNoticeBlock | FeedNoticeBlock,
  };
}

/** `waits.rate.perChild`: at most `count` channel notices per (waiter, child) in `windowMs`; past it one digest line per window. */
export interface WaitRate {
  count: number;
  windowMs: number;
}

export class WaitRegistry {
  readonly db: DatabaseSync;
  private readonly ownsDb: boolean;
  private readonly now: () => number;
  private readonly canon: (person: string) => string;
  private readonly waits = new Map<string, Wait>();
  private readonly activeAsks = new Map<string, Set<string>>();
  private readonly onAskDirty?: (itemId: string) => void;
  private readonly readListeners = new Set<(person: string, notices: WaitNotice[]) => void>();
  private readonly q: Record<Q, StatementSync>;
  private depth = 0;

  constructor(o: WaitRegistryOptions = {}) {
    this.onAskDirty = o.onAskDirty;
    this.ownsDb = !o.db;
    this.db = o.db ?? new DatabaseSync(o.path ?? ':memory:');
    this.now = o.now ?? Date.now;
    this.canon = o.canonicalPerson ?? ((p) => p);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS waits (id TEXT PRIMARY KEY, child TEXT NOT NULL, json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS wait_delivered (
        wait_id TEXT NOT NULL, event_id TEXT NOT NULL, at INTEGER NOT NULL,
        PRIMARY KEY (wait_id, event_id)
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS wait_ask_delivery (
        wait_id TEXT NOT NULL, event_id TEXT NOT NULL, delivery TEXT NOT NULL,
        PRIMARY KEY (wait_id, event_id)
      );
      CREATE TABLE IF NOT EXISTS wait_notices (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, principal TEXT NOT NULL, at INTEGER NOT NULL,
        wait_id TEXT, source TEXT NOT NULL DEFAULT 'wait', event_id TEXT NOT NULL, child TEXT NOT NULL, event TEXT NOT NULL,
        final INTEGER NOT NULL, block TEXT NOT NULL, read_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS wait_notices_principal ON wait_notices (principal, seq);
      CREATE TABLE IF NOT EXISTS wait_rates (
        key TEXT PRIMARY KEY, window_start INTEGER NOT NULL, count INTEGER NOT NULL, folded INTEGER NOT NULL
      ) WITHOUT ROWID;
    `);
    this.migrateWaitNotices();
    this.db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS wait_notices_wait_event ON wait_notices (wait_id, event_id) WHERE wait_id IS NOT NULL;
      CREATE UNIQUE INDEX IF NOT EXISTS wait_notices_free_event ON wait_notices (principal, event_id) WHERE wait_id IS NULL;
      CREATE INDEX IF NOT EXISTS idx_wait_notices_free_at ON wait_notices(at) WHERE wait_id IS NULL;
    `);
    const p = (sql: string) => this.db.prepare(sql);
    const cols = 'seq, at, wait_id, source, event_id, event, child, final, block, read_at';
    this.q = {
      put: p('INSERT INTO waits (id, child, json) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET child = excluded.child, json = excluded.json'),
      del: p('DELETE FROM waits WHERE id = ?'),
      all: p('SELECT id, json FROM waits'),
      claim: p('INSERT OR IGNORE INTO wait_delivered (wait_id, event_id, at) VALUES (?, ?, ?)'),
      delClaims: p('DELETE FROM wait_delivered WHERE wait_id = ?'),
      notice: p("INSERT OR IGNORE INTO wait_notices (principal, at, wait_id, source, event_id, child, event, final, block) VALUES (?, ?, ?, 'wait', ?, ?, ?, ?, ?)"),
      freeNotice: p("INSERT OR IGNORE INTO wait_notices (principal, at, wait_id, source, event_id, child, event, final, block) VALUES (?, ?, NULL, 'notice', ?, ?, 'notice', 0, ?)"),
      hasFreeNotice: p('SELECT 1 FROM wait_notices WHERE principal = ? AND wait_id IS NULL AND event_id = ? LIMIT 1'),
      read: p(`SELECT ${cols} FROM wait_notices WHERE principal = ? AND seq > ? AND (? = 1 OR read_at IS NULL) ORDER BY seq LIMIT ?`),
      readWait: p(`SELECT ${cols} FROM wait_notices WHERE principal = ? AND seq > ? AND (? = 1 OR read_at IS NULL) AND wait_id = ? ORDER BY seq LIMIT ?`),
      unread: p('SELECT COUNT(*) AS n FROM wait_notices WHERE principal = ? AND read_at IS NULL'),
      unreadOf: p('SELECT 1 AS x FROM wait_notices WHERE wait_id = ? AND read_at IS NULL LIMIT 1'),
      ack: p('UPDATE wait_notices SET read_at = ? WHERE principal = ? AND seq <= ? AND read_at IS NULL'),
      ackRead: p(`UPDATE wait_notices SET read_at = ? WHERE principal = ? AND seq <= ? AND read_at IS NULL RETURNING ${cols}`),
      ackWait: p('UPDATE wait_notices SET read_at = ? WHERE principal = ? AND seq <= ? AND wait_id = ? AND read_at IS NULL'),
      ackWaitRead: p(`UPDATE wait_notices SET read_at = ? WHERE principal = ? AND seq <= ? AND wait_id = ? AND read_at IS NULL RETURNING ${cols}`),
      ackEvent: p('UPDATE wait_notices SET read_at = ? WHERE principal = ? AND event_id = ? AND read_at IS NULL'),
      ackEventRead: p(`UPDATE wait_notices SET read_at = ? WHERE principal = ? AND event_id = ? AND read_at IS NULL RETURNING ${cols}`),
      pruneClaims: p('DELETE FROM wait_delivered WHERE wait_id = ?'),
      // Only read rows: an unread one is what someone has not been told yet (WN-2), kept until read.
      pruneNotices: p('DELETE FROM wait_notices WHERE read_at IS NOT NULL AND read_at < ?'),
      delPersonNotices: p('DELETE FROM wait_notices WHERE principal = ?'),
      rateGet: p('SELECT window_start, count, folded FROM wait_rates WHERE key = ?'),
      ratePut: p('INSERT INTO wait_rates (key, window_start, count, folded) VALUES (?, ?, ?, ?) ON CONFLICT(key) DO UPDATE SET window_start = excluded.window_start, count = excluded.count, folded = excluded.folded'),
      pruneRates: p('DELETE FROM wait_rates WHERE window_start < ?'),
    };
    restoreEach(
      this.q.all.all() as { id?: string; json: string }[],
      (r) => {
        const w = JSON.parse(r.json) as Wait;
        if (!w || typeof w.id !== 'string') throw new Error('malformed wait row');
        this.replace(w.id, w);
      },
      {
        kind: 'wait',
        keyOf: (r) => r.id ?? '<wait>',
        ...(o.log ? { log: o.log } : {}),
        ...(o.onRestoreFailure ? { onFailure: o.onRestoreFailure } : {}),
      },
    );
  }

  /** Additive migration (WN-9): older DBs have `wait_id TEXT NOT NULL` and no `source` column. */
  private migrateWaitNotices(): void {
    const info = this.db.prepare('PRAGMA table_info(wait_notices)').all() as { name: string; notnull: number }[];
    const waitCol = info.find((c) => c.name === 'wait_id');
    const hasSource = info.some((c) => c.name === 'source');
    if (waitCol && waitCol.notnull === 0 && hasSource) return;
    this.tx(() => {
      this.db.exec(`
        CREATE TABLE wait_notices_new (
          seq INTEGER PRIMARY KEY AUTOINCREMENT, principal TEXT NOT NULL, at INTEGER NOT NULL,
          wait_id TEXT, source TEXT NOT NULL DEFAULT 'wait', event_id TEXT NOT NULL, child TEXT NOT NULL, event TEXT NOT NULL,
          final INTEGER NOT NULL, block TEXT NOT NULL, read_at INTEGER
        );
        INSERT INTO wait_notices_new (seq, principal, at, wait_id, source, event_id, child, event, final, block, read_at)
          SELECT seq, principal, at, wait_id, ${hasSource ? 'source' : "'wait'"}, event_id, child, event, final, block, read_at FROM wait_notices;
        DROP TABLE wait_notices;
        ALTER TABLE wait_notices_new RENAME TO wait_notices;
        CREATE INDEX IF NOT EXISTS wait_notices_principal ON wait_notices (principal, seq);
      `);
    });
  }

  /** Resolve `person` to the person's single canonical feed principal. */
  canonicalPerson(person: string): string {
    return this.canon(person);
  }

  /**
   * Fold existing `wait_notices` rows belonging to alias principals of each owner person into that
   * person's single `canonical` principal, without emitting notifications or minting new seqs.
   *
   * - For duplicated wait-free rows (`wait_id IS NULL`, same `event_id`), if ANY copy across the
   *   person's principals has `read_at IS NOT NULL`, the surviving canonical row inherits the
   *   earliest `read_at` (`MIN(read_at)`); otherwise it stays unread (`NULL`). Duplicate alias
   *   rows are deleted.
   * - Alias-only rows (wait-free or wait-backed) are rehomed in place to `principal = canonical`,
   *   preserving their `seq`, `at`, `read_at`, and `block`.
   * - Uses `wait_notices_principal (principal, seq)` and `wait_notices_free_event (principal, event_id)`:
   *   zero full-table scan and idempotent on repeated startups.
   */
  foldPrincipals(groups: readonly OwnerFeedGroup[]): { folded: number; rehomed: number } {
    let folded = 0;
    let rehomed = 0;
    const byAlias = this.db.prepare('SELECT seq, wait_id, event_id, read_at FROM wait_notices WHERE principal = ? ORDER BY seq ASC');
    const findCanonicalFree = this.db.prepare('SELECT seq, read_at FROM wait_notices WHERE principal = ? AND wait_id IS NULL AND event_id = ?');
    const setReadAt = this.db.prepare('UPDATE wait_notices SET read_at = ? WHERE seq = ?');
    const rehomeRow = this.db.prepare('UPDATE wait_notices SET principal = ?, read_at = ? WHERE seq = ?');
    const rehomeWaitRow = this.db.prepare('UPDATE wait_notices SET principal = ? WHERE seq = ?');
    const delRow = this.db.prepare('DELETE FROM wait_notices WHERE seq = ?');

    this.tx(() => {
      for (const g of groups) {
        const aliases = [...new Set(g.principals)].filter((p) => p !== g.canonical);
        if (aliases.length === 0) continue;
        // Group alias wait-free rows by event_id so multi-alias duplicates also fold cleanly.
        const freeByEvent = new Map<string, Array<{ seq: number; readAt: number | null }>>();
        const waitSeqs: number[] = [];
        for (const alias of aliases) {
          const rows = byAlias.all(alias) as Array<{ seq: number; wait_id: string | null; event_id: string; read_at: number | null }>;
          for (const r of rows) {
            const seq = Number(r.seq);
            const readAt = r.read_at === null ? null : Number(r.read_at);
            if (r.wait_id === null) {
              const list = freeByEvent.get(r.event_id) ?? [];
              list.push({ seq, readAt });
              freeByEvent.set(r.event_id, list);
            } else {
              waitSeqs.push(seq);
            }
          }
        }
        for (const [eventId, aliasRows] of freeByEvent) {
          aliasRows.sort((a, b) => a.seq - b.seq);
          const existing = findCanonicalFree.get(g.canonical, eventId) as { seq: number; read_at: number | null } | undefined;
          let earliestRead: number | null = existing && existing.read_at !== null ? Number(existing.read_at) : null;
          for (const r of aliasRows) {
            if (r.readAt !== null && (earliestRead === null || r.readAt < earliestRead)) earliestRead = r.readAt;
          }
          if (existing) {
            const canonSeq = Number(existing.seq);
            const canonRead = existing.read_at === null ? null : Number(existing.read_at);
            if (earliestRead !== null && (canonRead === null || earliestRead < canonRead)) {
              setReadAt.run(earliestRead, canonSeq);
            }
            for (const r of aliasRows) {
              delRow.run(r.seq);
              folded++;
            }
          } else {
            const [winner, ...dups] = aliasRows;
            rehomeRow.run(g.canonical, earliestRead, winner!.seq);
            rehomed++;
            for (const d of dups) {
              delRow.run(d.seq);
              folded++;
            }
          }
        }
        for (const seq of waitSeqs) {
          rehomeWaitRow.run(g.canonical, seq);
          rehomed++;
        }
      }
    });
    return { folded, rehomed };
  }

  /** Secondary index of registry ids only. Receipt and reply eligibility are checked at read time. */
  *activeAskItems(child: string): Iterable<string> {
    for (const id of this.activeAsks.get(child) ?? []) {
      const item = this.waits.get(id)?.ask?.itemId;
      if (item) yield item;
    }
  }

  private replace(id: string, next?: Wait): void {
    const old = this.waits.get(id);
    if (next) this.waits.set(id, next);
    else this.waits.delete(id);
    const before = old?.state === 'active' && old.ask ? old : undefined;
    const after = next?.state === 'active' && next.ask ? next : undefined;
    if (!before && !after) return;
    if (before && after && before.child.sessionKey === after.child.sessionKey &&
        before.ask!.itemId === after.ask!.itemId && before.ask!.requestId === after.ask!.requestId &&
        waiterKey(before.waiter) === waiterKey(after.waiter)) return; // cursor advance
    if (before) {
      const ids = this.activeAsks.get(before.child.sessionKey);
      ids?.delete(id);
      if (!ids?.size) this.activeAsks.delete(before.child.sessionKey);
    }
    if (after) {
      const ids = this.activeAsks.get(after.child.sessionKey) ?? new Set<string>();
      ids.add(id);
      this.activeAsks.set(after.child.sessionKey, ids);
    }
    // Restoration has no subscribers. New asks already announce their own enqueue.
    if (!old) return;
    if (before) this.onAskDirty?.(before.ask!.itemId);
    if (after && after.ask!.itemId !== before?.ask?.itemId) this.onAskDirty?.(after.ask!.itemId);
  }

  get(id: string): Wait | undefined {
    const w = this.waits.get(id);
    return w && structuredClone(w);
  }

  list(f: WaitListFilter = {}): Wait[] {
    return [...this.waits.values()]
      .filter((w) => (f.child === undefined || w.child.sessionKey === f.child) && (f.state === undefined || w.state === f.state))
      .filter((w) => f.waiter === undefined || ('person' in w.waiter ? w.waiter.person === f.waiter : w.waiter.session === f.waiter))
      .sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1))
      .map((w) => structuredClone(w));
  }

  /** Store a new wait; one with the same id already there is kept as it is (`created: false`). */
  add(w: Wait): { wait: Wait; created: boolean } {
    const prior = this.waits.get(w.id);
    if (prior) return { wait: structuredClone(prior), created: false };
    this.q.put.run(w.id, w.child.sessionKey, JSON.stringify(w));
    this.replace(w.id, structuredClone(w));
    return { wait: structuredClone(w), created: true };
  }

  /** Replace a stored wait's record (state, cursor). */
  update(w: Wait): void {
    if (!this.waits.has(w.id)) return;
    this.q.put.run(w.id, w.child.sessionKey, JSON.stringify(w));
    this.replace(w.id, structuredClone(w));
  }

  /** Forget a wait and its claims (a run that never started); its feed rows stay until pruned. */
  delete(id: string): boolean {
    if (!this.waits.has(id)) return false;
    this.tx(() => {
      this.q.del.run(id);
      this.q.delClaims.run(id);
      this.db.prepare('DELETE FROM wait_ask_delivery WHERE wait_id = ?').run(id);
    });
    this.replace(id);
    return true;
  }

  /**
   * A person waiter's notice: the claim, the feed row and the wait's new cursor (and state) in one
   * transaction. A claim already there (the event was told before a crash) writes no second row.
   * Returns the row's seq when one was written.
   */
  deliver(w: Wait, d: WaitDelivery, cursor: number): number | undefined {
    if (!('person' in w.waiter)) throw new Error('deliver: not a person waiter');
    const person = this.canon(w.waiter.person);
    const now = this.now();
    const next: Wait = { ...w, cursor, ...(d.final ? { state: 'done' as const, endedAt: now } : {}) };
    let seq: number | undefined;
    this.tx(() => {
      const fresh = Number(this.q.claim.run(w.id, d.eventId, now).changes) > 0;
      if (fresh && d.tell) {
        const r = this.q.notice.run(person, now, w.id, d.eventId, w.child.sessionKey, d.event, d.final ? 1 : 0, JSON.stringify(d.block));
        if (Number(r.changes) > 0) seq = Number(r.lastInsertRowid);
      }
      this.q.put.run(w.id, w.child.sessionKey, JSON.stringify(next));
    });
    this.replace(w.id, structuredClone(next));
    return seq;
  }

  /**
   * A session waiter's delivery: atomically claims `(wait_id, event_id)` and advances the wait's
   * cursor (and marks it `done` when `d.final`). Returns true when fresh and requested (`d.tell`).
   */
  deliverSession(w: Wait, d: WaitDelivery, cursor: number): boolean {
    if (!('session' in w.waiter)) throw new Error('deliverSession: not a session waiter');
    const now = this.now();
    const next: Wait = { ...w, cursor, ...(d.final ? { state: 'done' as const, endedAt: now } : {}) };
    let tell = false;
    this.tx(() => {
      const fresh = Number(this.q.claim.run(w.id, d.eventId, now).changes) > 0;
      if (fresh && d.tell) {
        tell = true;
        // A crash after the claim but before local enqueue or link acknowledgement must not eat the answer.
        if (w.ask) this.db.prepare('INSERT INTO wait_ask_delivery VALUES (?, ?, ?)').run(w.id, d.eventId, JSON.stringify(d));
      }
      this.q.put.run(w.id, w.child.sessionKey, JSON.stringify(next));
    });
    this.replace(w.id, structuredClone(next));
    return tell;
  }

  pendingAskDeliveries(): { wait: Wait; delivery: WaitDelivery }[] {
    const rows = this.db.prepare('SELECT wait_id, delivery FROM wait_ask_delivery ORDER BY rowid').all();
    return rows.flatMap((r) => {
      const wait = this.get(String(r.wait_id));
      return wait?.ask ? [{ wait, delivery: JSON.parse(String(r.delivery)) as WaitDelivery }] : [];
    });
  }

  ackAskDelivery(id: string, eventId: string): void {
    this.db.prepare('DELETE FROM wait_ask_delivery WHERE wait_id = ? AND event_id = ?').run(id, eventId);
  }

  claimed(id: string, eventId: string): boolean {
    return this.db.prepare('SELECT 1 FROM wait_delivered WHERE wait_id = ? AND event_id = ?').get(id, eventId) !== undefined;
  }

  /**
   * Write a wait-free feed row (WN-9): `wait_id = NULL`, `source = "notice"`, idempotent per
   * `(principal, eventId)`. Returns the row's seq when newly inserted.
   */
  putNotice(principal: string, eventId: string, block: Omit<FeedNoticeBlock, 'event'>, child = ''): number | undefined {
    const now = this.now();
    const full: FeedNoticeBlock = { event: 'notice', ...block };
    const r = this.q.freeNotice.run(this.canon(principal), now, eventId, child, JSON.stringify(full));
    return Number(r.changes) > 0 ? Number(r.lastInsertRowid) : undefined;
  }

  /** Whether a wait-free feed notice with `eventId` already exists for `principal`. */
  hasNoticeEventId(principal: string, eventId: string): boolean {
    return this.q.hasFreeNotice.get(this.canon(principal), eventId) !== undefined;
  }

  /** Claim `eventId` for a wait outside a feed row (`mirror:<turnId>`): true the first time only. */
  claim(waitId: string, eventId: string): boolean {
    return Number(this.q.claim.run(waitId, eventId, this.now()).changes) > 0;
  }

  /**
   * Count one channel notice under `key` (a waiter and a child) in the current window of `r`:
   * `ok` while within `r.count`; past it `fold` is true once per window (the digest line goes out
   * then), and the window's start names that line. Kept in SQLite: a restart resets nothing.
   */
  rate(key: string, r: WaitRate): { ok: boolean; fold: boolean; windowStart: number } {
    const now = this.now();
    const row = this.q.rateGet.get(key) as { window_start: number; count: number; folded: number } | undefined;
    const fresh = !row || now - Number(row.window_start) >= r.windowMs;
    const windowStart = fresh ? now : Number(row!.window_start);
    const count = (fresh ? 0 : Number(row!.count)) + 1;
    const ok = count <= r.count;
    const fold = !ok && (fresh || Number(row!.folded) === 0);
    this.q.ratePut.run(key, windowStart, count, fold ? 1 : fresh ? 0 : Number(row!.folded));
    return { ok, fold, windowStart };
  }

  /** Subscribe to rows transitioned from unread to read via `ack` or `ackEventIds`. */
  onRead(fn: (person: string, notices: WaitNotice[]) => void): () => void {
    this.readListeners.add(fn);
    return () => void this.readListeners.delete(fn);
  }

  private emitRead(person: string, notices: WaitNotice[]): void {
    if (!notices.length || !this.readListeners.size) return;
    for (const fn of [...this.readListeners]) {
      try {
        fn(person, notices);
      } catch {
        // Listener errors must never abort notice acknowledgement.
      }
    }
  }

  notices(person: string, o: NoticeQuery = {}): WaitNotice[] {
    const canonical = this.canon(person);
    const after = o.after ?? 0;
    const all = o.all ? 1 : 0;
    const limit = o.limit ?? 100;
    const rows = (o.wait !== undefined ? this.q.readWait.all(canonical, after, all, o.wait, limit) : this.q.read.all(canonical, after, all, limit)) as unknown as RawNoticeRow[];
    return rows.map(rowToNotice);
  }

  /** Read notices across multiple canonical people, merged in ascending `seq` order, each tagged with its canonical `person`. */
  noticesFor(persons: readonly string[], o: NoticeQuery = {}): Array<{ person: string; notice: WaitNotice }> {
    const canonicals = [...new Set(persons.map((p) => this.canon(p)))];
    if (canonicals.length === 0) return [];
    if (canonicals.length === 1) {
      const p = canonicals[0]!;
      return this.notices(p, o).map((notice) => ({ person: p, notice }));
    }
    const limit = o.limit ?? 100;
    const merged: Array<{ person: string; notice: WaitNotice }> = [];
    for (const p of canonicals) {
      for (const notice of this.notices(p, { ...o, limit })) {
        merged.push({ person: p, notice });
      }
    }
    merged.sort((a, b) => a.notice.seq - b.notice.seq);
    return merged.length > limit ? merged.slice(0, limit) : merged;
  }

  unread(person: string): number {
    return Number((this.q.unread.get(this.canon(person)) as { n: number }).n);
  }

  /** Total unread count across multiple canonical people (deduplicated by canonical principal). */
  unreadFor(persons: readonly string[]): number {
    let total = 0;
    for (const p of new Set(persons.map((x) => this.canon(x)))) {
      total += this.unread(p);
    }
    return total;
  }

  /** Delete every feed notice row belonging to `person` (used when revoking a scoped client key). */
  purgePerson(person: string): number {
    return Number(this.q.delPersonNotices.run(this.canon(person)).changes);
  }

  /** Mark rows read: `seq <= upTo` (all without it), only `wait`'s when given. Returns how many were marked now. */
  ack(person: string, o: { upTo?: number; wait?: string } = {}): number {
    const canonical = this.canon(person);
    const upTo = o.upTo ?? Number.MAX_SAFE_INTEGER;
    if (this.readListeners.size > 0) {
      const rows = (o.wait !== undefined ? this.q.ackWaitRead.all(this.now(), canonical, upTo, o.wait) : this.q.ackRead.all(this.now(), canonical, upTo)) as unknown as RawNoticeRow[];
      if (rows.length > 0) {
        const notices = rows.map(rowToNotice).sort((a, b) => a.seq - b.seq);
        this.emitRead(canonical, notices);
      }
      return rows.length;
    }
    const r = o.wait !== undefined ? this.q.ackWait.run(this.now(), canonical, upTo, o.wait) : this.q.ack.run(this.now(), canonical, upTo);
    return Number(r.changes);
  }

  /** Mark unread rows for `person` matching any of `eventIds` as read (e.g. a `needs_you` request answered). */
  ackEventIds(person: string, eventIds: readonly string[]): number {
    if (!eventIds.length) return 0;
    const canonical = this.canon(person);
    const now = this.now();
    let total = 0;
    const notify = this.readListeners.size > 0;
    const acked: WaitNotice[] = [];
    this.tx(() => {
      for (const id of eventIds) {
        if (notify) {
          const rows = this.q.ackEventRead.all(now, canonical, id) as unknown as RawNoticeRow[];
          for (const r of rows) acked.push(rowToNotice(r));
          total += rows.length;
        } else {
          total += Number(this.q.ackEvent.run(now, canonical, id).changes);
        }
      }
    });
    if (acked.length > 0) {
      acked.sort((a, b) => a.seq - b.seq);
      this.emitRead(canonical, acked);
    }
    return total;
  }

  /**
   * Waits done before `before` that have no unread row (`aio wait` still finds the wait of an unread
   * end), their claims, and feed rows read before it. An unread row is never pruned.
   */
  prune(before: number): string[] {
    const pending = new Set(this.db.prepare('SELECT DISTINCT wait_id FROM wait_ask_delivery').all().map((r) => r.wait_id));
    const gone = [...this.waits.values()].filter((w) => w.state === 'done' && (w.endedAt ?? 0) < before && !pending.has(w.id) && this.q.unreadOf.get(w.id) === undefined).map((w) => w.id);
    this.tx(() => {
      for (const id of gone) {
        this.q.del.run(id);
        this.q.pruneClaims.run(id);
      }
      this.q.pruneNotices.run(before);
      this.q.pruneRates.run(before);
    });
    for (const id of gone) this.replace(id);
    return gone;
  }

  close(): void {
    if (this.ownsDb) this.db.close();
  }

  /** One transaction (a savepoint, so it nests in one the caller holds). */
  private tx(fn: () => void): void {
    const sp = `wt_${++this.depth}`;
    this.db.exec(`SAVEPOINT ${sp}`);
    try {
      fn();
      this.db.exec(`RELEASE ${sp}`);
    } catch (e) {
      try {
        this.db.exec(`ROLLBACK TO ${sp}`);
        this.db.exec(`RELEASE ${sp}`);
      } catch {
        // the transaction is gone already: the first error is the one to report
      }
      throw e;
    } finally {
      this.depth--;
    }
  }
}

/** How a `run:` child ended, for its `finished` (as its `run.ended` says). */
export interface ChildEnd {
  status: string;
  exitCode?: number;
  error?: { code: string; message?: string };
}

/**
 * Where a person waiter is told besides the feed (docs/design/waited-on §6.1): the kernel's side of
 * a channel. Called only after the feed row, the claim and the cursor are written, at most once each.
 */
export interface WaitChannel {
  /** The wait's route now (its own, or the deployment's default for the person); undefined: the feed only. */
  route(w: Wait): ReplyRoute | undefined;
  /** Whether the child's turn can be mirrored on `route` now: it runs, and does not reach the route already (its reply route, a mirror, a request's card). */
  mirrorable(child: string, turnId: string, route: ReplyRoute): boolean;
  /** Render the child's running turn on `route` too (`Lane.mirror`); false when it cannot. */
  mirror(child: string, turnId: string, route: ReplyRoute): boolean;
  /** One plain line on `route` through the outbox (once per `operationId`, whatever it settles). */
  send(w: Wait, route: ReplyRoute, line: { operationId: string; text: string; actions?: { id: string; label: string }[] }): Promise<unknown>;
}

export interface WaitDispatcherOptions {
  registry: WaitRegistry;
  /** The session log (committed events) and the hub's listener of them. */
  log: Pick<SessionLog, 'read' | 'head' | 'floor'>;
  onEvent(fn: (e: SessionEvent) => void): () => void;
  /** The agent of a session, shown with the child. */
  agentOf?(sessionKey: string): string | undefined;
  /** How a `run:` child ended (its run's outcome), for `finished`. */
  ended?(sessionKey: string): ChildEnd | undefined;
  /**
   * Before a wait on `child` is pumped first (at start, when it is added): a child that ended in an
   * earlier process without its `session_ended` notice gets it now.
   */
  settle?(sessionKey: string): void;
  now?: () => number;
  /** Done waits and read rows are kept this long (default 7 days); unread rows, and their waits, until read. */
  keepDoneMs?: number;
  /** Active waits per waiter (default 100). */
  /** Optional cap on active waits per waiter (default: unlimited). */
  maxChildren?: number;
  /** `lastText`: at most this many characters of the end of the child's answer (default 1000). */
  lastTextChars?: number;
  /** A person waiter's channel (mirrored turns, the end line, digest lines); without it, the feed only. */
  channel?: WaitChannel;
  /** Delivered once per claimed event for a session waiter (`{ session: string }`). */
  onSessionWait?(w: Wait, d: WaitDelivery): void;
  /** Called once when a wait finishes (`state` transitions to `"done"` on a final delivery). */
  onWaitDone?(w: Wait, d: WaitDelivery): void;
  /** `waits.rate.perChild` (default 10 per 15 min): channel notices per (waiter, child) before they fold into a digest line. */
  rate?: WaitRate;
  onError?(err: unknown, waitId: string): void;
}

export type RegisterResult = { ok: true; wait: Wait; created: boolean } | { ok: false; code: 'limit'; message: string };

const isRunKey = (key: string) => key.startsWith('run:');

/** IN-11: older executors and stored notices have only the original PaneInput.lineEvents wording. */
function isPaneHandoff({ terminalHandoff, message }: BodyOf<'notice'>): boolean {
  if (terminalHandoff !== undefined) return terminalHandoff === 'taken' || terminalHandoff === 'queued';
  return message === 'queued in the terminal while it worked: the agent takes it at its next step; its answer is there'
    || /^taken into turn (?:o:\S+|already running) in the terminal; its answer is there$/.test(message);
}

export class WaitDispatcher {
  readonly registry: WaitRegistry;
  private readonly now: () => number;
  private readonly keepDoneMs: number;
  private readonly maxChildren: number | undefined;
  private readonly lastTextChars: number;
  private readonly rate: WaitRate;
  /** Children with a scheduled pump. */
  private readonly due = new Set<string>();
  /** Long polls on a person's feed. */
  private readonly feedWaiters = new Map<string, Set<() => void>>();
  private unlisten: (() => void) | undefined;
  private pruneTimer: ReturnType<typeof setInterval> | undefined;
  private readonly deadlines = new Map<string, ReturnType<typeof setTimeout>>();
  private stopped = false;

  constructor(private readonly o: WaitDispatcherOptions) {
    this.registry = o.registry;
    this.now = o.now ?? Date.now;
    this.keepDoneMs = o.keepDoneMs ?? 7 * DAY;
    this.maxChildren = o.maxChildren;
    this.lastTextChars = o.lastTextChars ?? 1000;
    this.rate = o.rate ?? { count: 10, windowMs: 900_000 };
  }

  /** Listen to the log and pump every active wait from its cursor (what was committed while stopped too). */
  start(): void {
    this.stopped = false;
    this.unlisten ??= this.o.onEvent((e) => {
      if (wakes(e) && this.registry.list({ child: e.sessionKey, state: 'active' }).length) this.schedule(e.sessionKey);
    });
    this.prune();
    this.pruneTimer ??= setInterval(() => this.prune(), 3_600_000);
    this.pruneTimer.unref?.();
    for (const { wait, delivery } of this.registry.pendingAskDeliveries()) this.o.onSessionWait?.(wait, delivery);
    const active = this.registry.list({ state: 'active' });
    for (const w of active) this.armDeadline(w);
    const children = new Set(active.map((w) => w.child.sessionKey));
    for (const child of children) {
      this.settle(child);
      this.pumpChild(child);
    }
  }

  stop(): void {
    this.stopped = true;
    this.unlisten?.();
    this.unlisten = undefined;
    if (this.pruneTimer) clearInterval(this.pruneTimer);
    this.pruneTimer = undefined;
    for (const t of this.deadlines.values()) clearTimeout(t);
    this.deadlines.clear();
    for (const set of this.feedWaiters.values()) for (const wake of [...set]) wake();
  }

  /**
   * Register a wait (an existing id is kept as it is: a re-sent `run.start`). A new one starts at the
   * head of the child's log, or at its start for a `run:` child (one turn: it is told how it ended
   * even when it ended already), and is pumped at once.
   */
  register(w: Omit<Wait, 'cursor' | 'state' | 'createdAt'> & { cursor?: number }): RegisterResult {
    const prior = this.registry.get(w.id);
    if (prior) return { ok: true, wait: prior, created: false };
    const key = waiterKey(w.waiter);
    if (this.maxChildren !== undefined) {
      const active = this.registry.list({ state: 'active' }).filter((x) => waiterKey(x.waiter) === key).length;
      if (active >= this.maxChildren)
        return { ok: false, code: 'limit', message: `${key} already waits on ${active} sessions (at most ${this.maxChildren}); remove some (aio wait remove <id>) or raise waits.maxChildren` };
    }
    const cursor = w.cursor ?? (isRunKey(w.child.sessionKey) ? 0 : this.o.log.head(w.child.sessionKey));
    const r = this.registry.add({ ...w, cursor, state: 'active', createdAt: this.now() });
    this.armDeadline(r.wait);
    return { ok: true, ...r };
  }

  /** After `register`: settle the child and tell what is already in its log. */
  kick(waitId: string): void {
    const w = this.registry.get(waitId);
    if (!w || w.state !== 'active') return;
    this.settle(w.child.sessionKey);
    this.pumpChild(w.child.sessionKey);
  }

  /** Forget a wait whose child never started (a run whose lane did not open). */
  delete(id: string): boolean {
    this.clearDeadline(id);
    return this.registry.delete(id);
  }

  /** Stop telling: `stopped`, kept, resumable. */
  stopWait(id: string): Wait | undefined {
    const w = this.registry.get(id);
    if (!w) return undefined;
    if (w.state !== 'active') return w;
    this.clearDeadline(id);
    const next: Wait = { ...w, state: 'stopped', endedAt: this.now() };
    this.registry.update(next);
    return next;
  }

  /** Resume a stopped wait from its cursor: what happened meanwhile is told now. */
  resume(id: string): { ok: true; wait: Wait } | { ok: false; code: 'not_found' | 'bad_state' | 'limit'; message: string } {
    const w = this.registry.get(id);
    if (!w) return { ok: false, code: 'not_found', message: `no wait ${id}` };
    if (w.state === 'done') return { ok: false, code: 'bad_state', message: `wait ${id} is done (its child's covered turn or end was told); wait again instead` };
    if (w.state === 'stopped') {
      if (this.maxChildren !== undefined) {
        const key = waiterKey(w.waiter);
        const active = this.registry.list({ state: 'active' }).filter((x) => waiterKey(x.waiter) === key).length;
        if (active >= this.maxChildren)
          return { ok: false, code: 'limit', message: `${key} already waits on ${active} sessions (at most ${this.maxChildren}); remove some (aio wait remove <id>) or raise waits.maxChildren` };
      }
      const { endedAt: _e, ...rest } = w;
      this.registry.update({ ...rest, state: 'active' });
      this.armDeadline(w);
      this.pumpChild(w.child.sessionKey);
    }
    return { ok: true, wait: this.registry.get(id)! };
  }

  list(f: WaitListFilter = {}): Wait[] {
    return this.registry.list(f);
  }

  /** Live subscribers notified whenever a new row is stored in a person's feed. */
  private readonly noticeListeners = new Set<(person: string, notice: WaitNotice) => void>();

  /** Subscribe to new rows appended to any person's feed (both wait-backed and wait-free WN-9). */
  onNotice(fn: (person: string, notice: WaitNotice) => void): () => void {
    this.noticeListeners.add(fn);
    return () => void this.noticeListeners.delete(fn);
  }

  /** Subscribe to feed rows transitioned to read (`ack` / `ackEventIds`) for any person. */
  onNoticeRead(fn: (person: string, notice: WaitNotice) => void): () => void {
    return this.registry.onRead((person, notices) => {
      for (const notice of notices) {
        try {
          fn(person, notice);
        } catch (err) {
          this.o.onError?.(err, `feed-read:${person}:${notice.seq}`);
        }
      }
    });
  }

  /** Write a wait-free feed row (WN-9) for `person` and wake any long-poll on their feed. */
  addNotice(person: string, eventId: string, block: Omit<FeedNoticeBlock, 'event'>, child = ''): number | undefined {
    const canonical = this.registry.canonicalPerson(person);
    const seq = this.registry.putNotice(canonical, eventId, block, child);
    if (seq !== undefined) {
      this.wakeFeed(canonical);
      this.notifyFeed(canonical, seq);
    }
    return seq;
  }

  /**
   * A person's feed rows; with `waitMs`, when there is none yet, wait that long (or until `signal`
   * aborts) for one.
   */
  async notices(person: string, q: NoticeQuery, waitMs = 0, signal?: AbortSignal): Promise<WaitNotice[]> {
    const canonical = this.registry.canonicalPerson(person);
    let rows = this.registry.notices(canonical, q);
    if (rows.length || waitMs <= 0 || this.stopped || signal?.aborted) return rows;
    await new Promise<void>((resolve) => {
      const set = this.feedWaiters.get(canonical) ?? new Set();
      this.feedWaiters.set(canonical, set);
      const done = () => {
        clearTimeout(t);
        set.delete(done);
        signal?.removeEventListener('abort', done);
        resolve();
      };
      const t = setTimeout(done, waitMs);
      set.add(done);
      signal?.addEventListener('abort', done, { once: true });
    });
    rows = this.registry.notices(canonical, q);
    return rows;
  }

  /** Read every wait on `child` up to the log's head, now (synchronous: a person waiter's notice is in the feed when it returns). */
  pumpChild(child: string): void {
    this.due.delete(child);
    for (const w of this.registry.list({ child, state: 'active' })) {
      try {
        this.pump(w);
      } catch (err) {
        this.o.onError?.(err, w.id);
      }
    }
  }

  /** Resolves once no pump is scheduled (tests, shutdown). */
  async idle(): Promise<void> {
    while (this.due.size) await new Promise((r) => setImmediate(r));
  }

  private schedule(child: string): void {
    if (this.due.has(child) || this.stopped) return;
    this.due.add(child);
    queueMicrotask(() => {
      if (this.due.has(child)) this.pumpChild(child);
    });
  }

  private settle(child: string): void {
    try {
      this.o.settle?.(child);
    } catch (err) {
      this.o.onError?.(err, child);
    }
  }

  private prune(): void {
    try {
      this.registry.prune(this.now() - this.keepDoneMs);
    } catch (err) {
      this.o.onError?.(err, 'prune');
    }
  }

  private clearDeadline(id: string): void {
    clearTimeout(this.deadlines.get(id));
    this.deadlines.delete(id);
  }

  private armDeadline(w: Wait): void {
    if (w.ask?.expiresAt === undefined || this.stopped) return;
    this.clearDeadline(w.id);
    const timer = setTimeout(() => {
      this.deadlines.delete(w.id);
      // Resolve the current child again. The question might have moved with a role.
      const current = this.registry.get(w.id);
      if (current?.state === 'active') this.pumpChild(current.child.sessionKey);
    }, Math.max(0, w.ask.expiresAt - this.now()));
    timer.unref?.();
    this.deadlines.set(w.id, timer);
  }

  /** No old item can safely be tied to this waiter. Settle via the durable delivery path.
   * Session notifications wait for start(), which replays committed claims exactly once. */
  failUnboundAsk(w: Wait, far: boolean): void {
    const token = `unbound:${w.id}`;
    this.deliver({ ...w, ask: { itemId: token, requestId: token, ...(far ? { far: true } : {}) } }, {
      event: 'turn', final: true, eventId: token,
      block: { event: 'turn.completed', wait: w.id, child: w.child, status: 'failed',
        error: { code: 'ask_unbound', message: 'No matching question receipt after upgrade. Ask again if still needed.' } },
    }, this.o.log.head(w.child.sessionKey), true);
  }

  /** A pulled question can be answered by its recipient without assigning any of its turns to the asker. */
  answerAsk(id: string, child: string, line: string, eventId: string, body?: string, replyMode?: 'quiet'): boolean {
    this.pumpChild(child);
    const w = this.registry.get(id);
    if (!w?.ask || w.child.sessionKey !== child || (replyMode && !('session' in w.waiter))) return false;
    if (w.state !== 'active') return w.state === 'done' && this.registry.claimed(id, eventId);
    this.finishAsk(w, { status: 'completed', lastText: this.cut(body ? `${line}\n${body}` : line) }, eventId, { line, body, replyMode });
    return true;
  }

  /** An expiry or a close is about the question only. It never borrows the child's current status or output. */
  private finishAsk(w: Wait, outcome: Pick<WaitNoticeBlock, 'status' | 'error' | 'lastText'>, eventId = `ask:${w.ask!.itemId}`, answer?: WaitDelivery['answer']): void {
    this.deliver(w, {
      eventId,
      event: 'turn',
      final: true,
      block: { event: 'turn.completed', wait: w.id, child: w.child, ...outcome },
      ...(answer && 'session' in w.waiter ? { answer } : {}),
    }, this.o.log.head(w.child.sessionKey));
  }

  /** All paths, including an explicit answer, use the same durable claim and notification. */
  private deliver(w: Wait, d: Omit<WaitDelivery, 'tell'>, cursor: number, deferSession = false): Wait {
    const delivery: WaitDelivery = { ...d, tell: d.final || w.events.includes(d.event) };
    if (w.ask) {
      delivery.block.requestId = w.ask.requestId;
      if (w.ask.topic !== undefined) delivery.block.topic = w.ask.topic;
    }
    if (d.final) this.clearDeadline(w.id);
    if ('person' in w.waiter) {
      const person = this.registry.canonicalPerson(w.waiter.person);
      const seq = this.registry.deliver(w, delivery, cursor);
      w = this.registry.get(w.id)!;
      if (seq !== undefined) {
        this.wakeFeed(person);
        this.notifyFeed(person, seq);
        this.onTold(w, delivery);
      }
    } else {
      const told = this.registry.deliverSession(w, delivery, cursor);
      w = this.registry.get(w.id)!;
      if (told && !deferSession) {
        try {
          this.o.onSessionWait?.(w, delivery);
        } catch (err) {
          this.o.onError?.(err, w.id);
        }
      }
    }
    if (d.final) {
      try {
        this.o.onWaitDone?.(w, delivery);
      } catch (err) {
        this.o.onError?.(err, w.id);
      }
    }
    return w;
  }

  /**
   * Derive this wait's events from its child's log after its cursor and tell them. The cursor
   * moves only with a notice that ends a turn or the wait, or to a `turn.completed` (never into a
   * turn still going, whose start and text the next read needs); a `run:` child's only with its end
   * (its log is one turn). A `needs_you` and a mirror are claimed by id instead, so reading the same
   * turn again tells neither twice.
   */
  private pump(w: Wait): void {
    const isPerson = 'person' in w.waiter;
    const child = w.child.sessionKey;
    const run = isRunKey(child);
    const floor = this.o.log.floor(child);
    let cursor = Math.max(w.cursor, floor);
    const inputId = typeof w.until === 'object' ? w.until.inputId : undefined;
    let inputTurn: string | undefined;
    // A caller may choose an input id. For an ask also require the kernel's own durable admission,
    // and keep that evidence behind the cursor while the input waits for a turn or a retry.
    let admitted: number | undefined;
    let consumed = false;
    let mixed = false;
    let lastAnswer: string | undefined;
    let lastNotice: string | undefined;
    const texts = new Map<string, string>();
    let safe = cursor;
    let info: WaitNoticeBlock['child'] | undefined;
    const childInfo = () => {
      if (info) return info;
      const agent = this.o.agentOf?.(child);
      return (info = { sessionKey: child, ...(agent !== undefined ? { agent } : {}) });
    };
    const events = this.o.log.read(child, cursor);
    // Track whether a `request.opened` at index `i` is already closed later in this slice (same turn
    // or settled turn), so an earlier turn's resolution never masks a later turn reusing the same id.
    const isClosedLater = (fromIdx: number, requestId: string, turnId: string | undefined): boolean => {
      for (let j = fromIdx + 1; j < events.length; j++) {
        const later = events[j]!;
        if (later.body.t === 'request.resolved' && later.body.requestId === requestId && (turnId === undefined || later.turnId === undefined || later.turnId === turnId)) {
          return true;
        }
        if (turnId !== undefined && later.body.t === 'turn.completed' && later.body.turnId === turnId) {
          return true;
        }
      }
      return false;
    };
    /** `advance`: the cursor moves to `seq` (a turn's end, the wait's end); else it stays and the claim dedupes. */
    const tell = (d: Omit<WaitDelivery, 'tell'>, seq: number, advance = true): boolean => {
      w = this.deliver(w, d, advance ? seq : w.cursor);
      if (advance) cursor = seq;
      return d.final;
    };
    const covers = (turnId: string | undefined) => inputId === undefined || (!mixed && inputTurn !== undefined && inputTurn === turnId);
    const deadline = w.ask?.expiresAt;
    for (let i = 0; i < events.length; i++) {
      const e = events[i]!;
      if (deadline !== undefined && e.ts > deadline) break;
      const b = e.body;
      switch (b.t) {
        case 'input.admitted':
          if (w.ask && inputTurn !== undefined && b.disposition === 'steer' && e.turnId === inputTurn) mixed = true;
          if (w.ask && b.inputId === inputId && b.input?.origin.kind === 'system' && b.input.origin.adapter === 'listen'
              && b.input.channelContext.askItem === w.ask.itemId && b.input.waitForTurn && b.disposition !== 'steer') {
            admitted = e.seq;
          }
          break;
        case 'text.snapshot':
          if (b.final && e.audience === 'answer' && covers(e.turnId)) {
            lastAnswer = b.text;
            if (e.turnId !== undefined) texts.set(e.turnId, b.text);
          }
          break;
        case 'turn.started':
        case 'turn.adopted':
        case 'input.consumed': {
          const takesInput = inputId !== undefined && b.inputIds.includes(inputId);
          if (w.ask) {
            if (admitted === undefined) break;
            if (inputTurn !== undefined && inputTurn !== b.turnId) {
              // A pane can take another input under a separate host turn while this one
              // is still open. A dispatch alone can fail before anything is typed.
              if (b.t === 'input.consumed' && b.inputIds.some((id) => id !== inputId)) mixed = true;
              break;
            }
            // Only a fresh turn can answer. A steer into an older turn or a second input in this
            // one makes its output ambiguous. The recipient can still answer by item id.
            if (b.t === 'input.consumed') {
              if (inputTurn !== b.turnId) break;
              if (takesInput) consumed = true;
            } else if (!takesInput && inputTurn !== b.turnId) break;
            if (b.inputIds.some((id) => id !== inputId)) mixed = true;
          }
          if (takesInput && inputTurn !== b.turnId) {
            inputTurn = b.turnId;
            lastAnswer = lastNotice = undefined;
          }
          // An ask's final answer may still be invalidated by a later steer. Never mirror the live stream.
          if (isPerson && !w.ask && (b.t !== 'input.consumed' || takesInput) && covers(b.turnId)) this.mirror(w, b.turnId);
          break;
        }
        case 'notice':
          if (b.code !== 'session_ended') {
            if (!covers(e.turnId)) break;
            // The receiving turn may predate this ask's cursor. The receipt on the
            // delivery turn alone tells us that its completion only confirms delivery.
            if (w.ask && b.code === 'other' && isPaneHandoff(b)) mixed = true;
            else lastNotice = b.message;
            break;
          }
          {
            if (w.ask) {
              this.finishAsk(w, { status: 'failed', error: { code: 'ask_closed' } });
              return;
            }
            const end = inputId === undefined || inputTurn !== undefined ? this.o.ended?.(child) : undefined;
            const block: WaitNoticeBlock = {
              event: 'agent.finished',
              wait: w.id,
              child: childInfo(),
              ...(end ? { status: end.status, ...(end.exitCode !== undefined ? { exitCode: end.exitCode } : {}), ...(end.error ? { error: end.error } : {}) } : { status: 'ended' }),
              ...(lastAnswer !== undefined ? { lastText: this.cut(lastAnswer) } : {}),
            };
            tell({ eventId: `ended:${child}:${e.seq}`, event: 'finished', block, final: true }, e.seq);
            return;
          }
        case 'request.opened': {
          // The attention rule (attention.ts): a request a person is asked is `needs_you`.
          if (b.resolver?.kind !== 'human' || isClosedLater(i, b.requestId, e.turnId)) break;
          if (!covers(e.turnId) || (w.ask && !consumed)) break;
          const block: WaitNoticeBlock = {
            event: 'agent.needs_you',
            wait: w.id,
            child: childInfo(),
            ...(e.turnId !== undefined ? { turnId: e.turnId } : {}),
            request: {
              requestId: b.requestId,
              kind: b.kind,
              title: b.title,
              ...(b.expiresAt !== undefined ? { expiresAt: b.expiresAt } : {}),
              // A secret question's text is shown; its answer never is (it is not in the log).
              ...(b.questions?.length ? { questions: b.questions.slice(0, 8).map((q) => ({ ...q, ...(q.options ? { options: q.options.slice(0, 8) } : {}) })) } : {}),
              // The lane answers only a listed principal (`resolveCommand`): the waiter may answer
              // when it is one (the resolver step lists the person waiters, and every owner for an owner).
              answerable: isPerson ? b.resolver.principals.includes((w.waiter as { person: string }).person) : false,
            },
            ...(lastAnswer !== undefined ? { lastText: this.cut(lastAnswer) } : {}),
          };
          const eventId = e.turnId !== undefined ? `needs_you:${child}:${e.turnId}:${b.requestId}` : `needs_you:${child}:${b.requestId}`;
          tell({ eventId, event: 'needs_you', block, final: false }, e.seq, false);
          break;
        }
        case 'session.state': {
          // A child whose harness reports it stalled, whatever its origin: `needs_you`, with no request.
          if (b.state !== 'stalled' || !covers(e.turnId) || (w.ask && !consumed)) break;
          const block: WaitNoticeBlock = {
            event: 'agent.needs_you',
            wait: w.id,
            child: childInfo(),
            request: null,
            state: 'stalled',
            ...(lastNotice !== undefined ? { message: lastNotice } : {}),
            ...(lastAnswer !== undefined ? { lastText: this.cut(lastAnswer) } : {}),
          };
          tell({ eventId: `needs_you:${child}:stalled:${e.seq}`, event: 'needs_you', block, final: false }, e.seq, false);
          break;
        }
        case 'input.rejected':
        case 'input.cancelled':
          if (inputId !== undefined && b.inputIds.includes(inputId) && (w.ask ? admitted !== undefined : inputTurn === undefined)) {
            const block: WaitNoticeBlock = {
              event: 'turn.completed',
              wait: w.id,
              child: childInfo(),
              status: 'failed',
              error: { code: b.t === 'input.rejected' ? 'rejected' : 'cancelled', ...(!w.ask ? { message: b.reason } : {}) },
            };
            if (tell({ eventId: `rejected:${child}:${inputId}`, event: 'turn', block, final: true }, e.seq)) return;
          }
          break;
        case 'turn.completed': {
          if (run && !w.ask) break; // a run's one turn is its end: `finished`
          // Keep the admission and any intervening consumption replayable until our own turn ends.
          if (inputTurn !== undefined && inputTurn !== b.turnId) break;
          if (b.status === 'not_started' || (w.ask && (!consumed || mixed))) {
            // Unconsumed inputs can be requeued (IN-10), even on 'completed'. A consumed but
            // mixed turn has no attributable answer. Only an explicit reply can settle it.
            if (inputTurn === b.turnId) {
              if (consumed) admitted = undefined;
              inputTurn = lastAnswer = lastNotice = undefined;
              texts.delete(b.turnId);
              mixed = consumed = false;
            }
            safe = e.seq;
            break;
          }
          if (covers(b.turnId)) {
            const text = texts.get(b.turnId);
            const block: WaitNoticeBlock = {
              event: 'turn.completed',
              wait: w.id,
              child: childInfo(),
              turnId: b.turnId,
              status: b.status,
              ...(b.error ? { error: { code: b.error.code, ...(b.error.message !== undefined ? { message: b.error.message } : {}) } } : {}),
              ...(b.end ? { end: b.end } : {}),
              ...(text !== undefined ? { lastText: this.cut(text) } : {}),
            };
            // Only this isolated, consumed turn can supply an original. Keep it with the durable
            // delivery through retries, independently of the short notice above.
            const answer = w.ask && 'session' in w.waiter && text ? { body: text } : undefined;
            if (tell({ eventId: `turn:${child}:${b.turnId}`, event: 'turn', block, final: w.until !== 'end', ...(answer ? { answer } : {}) }, e.seq)) return;
          }
          safe = e.seq;
          break;
        }
      }
    }
    if (deadline !== undefined && this.now() >= deadline) {
      this.finishAsk(w, { status: 'failed', error: { code: 'ask_timeout' } });
      return;
    }
    if (deadline !== undefined && !this.deadlines.has(w.id)) this.armDeadline(w);
    if (admitted !== undefined) safe = Math.min(safe, admitted - 1);
    if (!run && safe > cursor) this.registry.update({ ...w, cursor: safe });
    else if (w.cursor < cursor) this.registry.update({ ...w, cursor });
  }

  /**
   * A covered turn of the child, on the person's route (WN-7): one rendering, by the turn mirror
   * the compositor already draws (progress, the request's buttons and forms, the answer). Claimed
   * first, so a re-read or a restart never asks twice. A run's own wait has its route among the
   * run's observe routes already (`run.start`).
   */
  private mirror(w: Wait, turnId: string): void {
    const ch = this.o.channel;
    if (!ch || (w.madeBy === 'run.start' && isRunKey(w.child.sessionKey))) return;
    const route = ch.route(w);
    if (!route || !this.registry.claim(w.id, `mirror:${turnId}`)) return;
    try {
      // Counted against the rate only when it would show something.
      if (!ch.mirrorable(w.child.sessionKey, turnId, route) || !this.allowed(w, route)) return;
      ch.mirror(w.child.sessionKey, turnId, route);
    } catch (err) {
      this.o.onError?.(err, w.id);
    }
  }

  /**
   * After a row was written: the person's channel, at most once. The line that ends the wait is
   * always sent; a stalled child's `needs_you` is a line too (its request card is the mirrored turn
   * otherwise), within the rate.
   */
  private onTold(w: Wait, d: Omit<WaitDelivery, 'tell'>): void {
    const ch = this.o.channel;
    if (!ch) return;
    const route = ch.route(w);
    if (!route) return;
    const stalled = d.event === 'needs_you' && d.block.request === null;
    if (!d.final && !stalled && !w.ask) return;
    if (!d.final && !this.allowed(w, route)) return;
    this.line(w, route, { operationId: `wait:${w.id}:${d.eventId}`, text: waitNoticeLine({ event: d.event, block: d.block }) });
  }

  /** Within `waits.rate.perChild`? Past it, one digest line per window with a Stop notices button. */
  private allowed(w: Wait, route: ReplyRoute): boolean {
    const r = this.registry.rate(`${waiterKey(w.waiter)}|${w.child.sessionKey}`, this.rate);
    if (r.ok) return true;
    if (r.fold) {
      const minutes = Math.max(1, Math.round(this.rate.windowMs / 60_000));
      this.line(w, route, {
        operationId: `wait:${w.id}:digest:${r.windowStart}`,
        text: `${w.child.sessionKey}: more than ${this.rate.count} notices in ${minutes} min; the rest of them are in /waits (aio notify) until the window ends. Stop them: /waits stop ${w.id}`,
        actions: [{ id: waitActionId(w.id, 'stop'), label: 'Stop notices' }],
      });
    }
    return false;
  }

  private line(w: Wait, route: ReplyRoute, l: { operationId: string; text: string; actions?: { id: string; label: string }[] }): void {
    try {
      void this.o.channel!.send(w, route, l).catch((err: unknown) => this.o.onError?.(err, w.id));
    } catch (err) {
      this.o.onError?.(err, w.id);
    }
  }

  private cut(text: string): string {
    return text.length > this.lastTextChars ? `…${text.slice(text.length - this.lastTextChars + 1)}` : text;
  }

  private wakeFeed(person: string): void {
    for (const wake of [...(this.feedWaiters.get(person) ?? [])]) wake();
  }

  private notifyFeed(person: string, seq: number): void {
    if (!this.noticeListeners.size) return;
    const row = this.registry.notices(person, { after: seq - 1, all: true, limit: 1 })[0];
    if (!row || row.seq !== seq) return;
    for (const fn of [...this.noticeListeners]) {
      try {
        fn(person, row);
      } catch (err) {
        this.o.onError?.(err, `feed:${person}:${seq}`);
      }
    }
  }
}

/** Events that can be told (or start a covered turn that is mirrored): the only ones that wake a pump. */
function wakes(e: SessionEvent): boolean {
  const b = e.body;
  switch (b.t) {
    case 'turn.completed':
    case 'input.rejected':
    case 'input.cancelled':
    // A covered turn starting (mirrored), an input taken into one (`until: { inputId }`).
    case 'turn.started':
    case 'turn.adopted':
    case 'input.consumed':
      return true;
    case 'request.opened':
      return b.resolver?.kind === 'human';
    case 'session.state':
      return b.state === 'stalled';
    case 'notice':
      return b.code === 'session_ended';
    default:
      return false;
  }
}
