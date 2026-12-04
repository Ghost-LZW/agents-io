import { DatabaseSync, type StatementSync } from 'node:sqlite';
import type { SessionEvent, Wait, WaitEvent, WaitNotice, WaitNoticeBlock, WaitState, Waiter } from '@agents-io/protocol';
import type { SessionLog } from './log.js';

/*
 * Waits (docs/design/waited-on): a durable promise that a waiter hears how a session (the child)
 * goes. `WaitRegistry` keeps the waits, the claims of what each one already told
 * (`wait_delivered`) and every person's feed (`wait_notices`) in SQLite, next to the session log.
 * `WaitDispatcher` reads each waited child's committed log after the wait's cursor and derives
 * the events (`turn`, `finished`); for a person waiter the feed row, the claim and the cursor are
 * written in one transaction, so a notice is never lost across a restart and never told twice.
 * The hub's event listener only wakes a pump: the pump reads the log, a missed wake-up loses nothing.
 */

const DAY = 86_400_000;

/** One row the dispatcher derived, before it is stored. */
export interface WaitDelivery {
  eventId: string;
  event: WaitEvent;
  block: WaitNoticeBlock;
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
  /** SQLite file, or `:memory:` (default). Ignored when `db` is given. */
  path?: string;
  /** Share an open database (`SqliteSessionLog.db`); the registry then never closes it. */
  db?: DatabaseSync;
  now?: () => number;
}

type Q = 'put' | 'del' | 'all' | 'claim' | 'delClaims' | 'notice' | 'read' | 'readWait' | 'unread' | 'unreadOf' | 'ack' | 'ackWait' | 'pruneClaims' | 'pruneNotices';

export class WaitRegistry {
  readonly db: DatabaseSync;
  private readonly ownsDb: boolean;
  private readonly now: () => number;
  private readonly waits = new Map<string, Wait>();
  private readonly q: Record<Q, StatementSync>;
  private depth = 0;

  constructor(o: WaitRegistryOptions = {}) {
    this.ownsDb = !o.db;
    this.db = o.db ?? new DatabaseSync(o.path ?? ':memory:');
    this.now = o.now ?? Date.now;
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS waits (id TEXT PRIMARY KEY, child TEXT NOT NULL, json TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS wait_delivered (
        wait_id TEXT NOT NULL, event_id TEXT NOT NULL, at INTEGER NOT NULL,
        PRIMARY KEY (wait_id, event_id)
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS wait_notices (
        seq INTEGER PRIMARY KEY AUTOINCREMENT, principal TEXT NOT NULL, at INTEGER NOT NULL,
        wait_id TEXT NOT NULL, event_id TEXT NOT NULL, child TEXT NOT NULL, event TEXT NOT NULL,
        final INTEGER NOT NULL, block TEXT NOT NULL, read_at INTEGER,
        UNIQUE (wait_id, event_id)
      );
      CREATE INDEX IF NOT EXISTS wait_notices_principal ON wait_notices (principal, seq);
    `);
    const p = (sql: string) => this.db.prepare(sql);
    const cols = 'seq, at, wait_id, event_id, event, child, final, block, read_at';
    this.q = {
      put: p('INSERT INTO waits (id, child, json) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET json = excluded.json'),
      del: p('DELETE FROM waits WHERE id = ?'),
      all: p('SELECT json FROM waits'),
      claim: p('INSERT OR IGNORE INTO wait_delivered (wait_id, event_id, at) VALUES (?, ?, ?)'),
      delClaims: p('DELETE FROM wait_delivered WHERE wait_id = ?'),
      notice: p('INSERT OR IGNORE INTO wait_notices (principal, at, wait_id, event_id, child, event, final, block) VALUES (?, ?, ?, ?, ?, ?, ?, ?)'),
      read: p(`SELECT ${cols} FROM wait_notices WHERE principal = ? AND seq > ? AND (? = 1 OR read_at IS NULL) ORDER BY seq LIMIT ?`),
      readWait: p(`SELECT ${cols} FROM wait_notices WHERE principal = ? AND seq > ? AND (? = 1 OR read_at IS NULL) AND wait_id = ? ORDER BY seq LIMIT ?`),
      unread: p('SELECT COUNT(*) AS n FROM wait_notices WHERE principal = ? AND read_at IS NULL'),
      unreadOf: p('SELECT 1 AS x FROM wait_notices WHERE wait_id = ? AND read_at IS NULL LIMIT 1'),
      ack: p('UPDATE wait_notices SET read_at = ? WHERE principal = ? AND seq <= ? AND read_at IS NULL'),
      ackWait: p('UPDATE wait_notices SET read_at = ? WHERE principal = ? AND seq <= ? AND wait_id = ? AND read_at IS NULL'),
      pruneClaims: p('DELETE FROM wait_delivered WHERE wait_id = ?'),
      // Only read rows: an unread one is what someone has not been told yet (WN-2), kept until read.
      pruneNotices: p('DELETE FROM wait_notices WHERE read_at IS NOT NULL AND read_at < ?'),
    };
    for (const r of this.q.all.all() as { json: string }[]) {
      const w = JSON.parse(r.json) as Wait;
      this.waits.set(w.id, w);
    }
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
    this.waits.set(w.id, structuredClone(w));
    return { wait: structuredClone(w), created: true };
  }

  /** Replace a stored wait's record (state, cursor). */
  update(w: Wait): void {
    if (!this.waits.has(w.id)) return;
    this.q.put.run(w.id, w.child.sessionKey, JSON.stringify(w));
    this.waits.set(w.id, structuredClone(w));
  }

  /** Forget a wait and its claims (a run that never started); its feed rows stay until pruned. */
  delete(id: string): boolean {
    if (!this.waits.has(id)) return false;
    this.tx(() => {
      this.q.del.run(id);
      this.q.delClaims.run(id);
    });
    this.waits.delete(id);
    return true;
  }

  /**
   * A person waiter's notice: the claim, the feed row and the wait's new cursor (and state) in one
   * transaction. A claim already there (the event was told before a crash) writes no second row.
   * Returns the row's seq when one was written.
   */
  deliver(w: Wait, d: WaitDelivery, cursor: number): number | undefined {
    if (!('person' in w.waiter)) throw new Error('deliver: not a person waiter');
    const person = w.waiter.person;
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
    this.waits.set(w.id, structuredClone(next));
    return seq;
  }

  notices(person: string, o: NoticeQuery = {}): WaitNotice[] {
    const after = o.after ?? 0;
    const all = o.all ? 1 : 0;
    const limit = o.limit ?? 100;
    const rows = (o.wait !== undefined ? this.q.readWait.all(person, after, all, o.wait, limit) : this.q.read.all(person, after, all, limit)) as {
      seq: number;
      at: number;
      wait_id: string;
      event_id: string;
      event: WaitEvent;
      child: string;
      final: number;
      block: string;
      read_at: number | null;
    }[];
    return rows.map((r) => ({ seq: Number(r.seq), at: Number(r.at), wait: r.wait_id, eventId: r.event_id, event: r.event, child: r.child, final: r.final === 1, read: r.read_at !== null, block: JSON.parse(r.block) as WaitNoticeBlock }));
  }

  unread(person: string): number {
    return Number((this.q.unread.get(person) as { n: number }).n);
  }

  /** Mark rows read: `seq <= upTo` (all without it), only `wait`'s when given. Returns how many were marked now. */
  ack(person: string, o: { upTo?: number; wait?: string } = {}): number {
    const upTo = o.upTo ?? Number.MAX_SAFE_INTEGER;
    const r = o.wait !== undefined ? this.q.ackWait.run(this.now(), person, upTo, o.wait) : this.q.ack.run(this.now(), person, upTo);
    return Number(r.changes);
  }

  /**
   * Waits done before `before` that have no unread row (`aio wait` still finds the wait of an unread
   * end), their claims, and feed rows read before it. An unread row is never pruned.
   */
  prune(before: number): string[] {
    const gone = [...this.waits.values()].filter((w) => w.state === 'done' && (w.endedAt ?? 0) < before && this.q.unreadOf.get(w.id) === undefined).map((w) => w.id);
    this.tx(() => {
      for (const id of gone) {
        this.q.del.run(id);
        this.q.pruneClaims.run(id);
      }
      this.q.pruneNotices.run(before);
    });
    for (const id of gone) this.waits.delete(id);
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
  maxChildren?: number;
  /** `lastText`: at most this many characters of the end of the child's answer (default 1000). */
  lastTextChars?: number;
  onError?(err: unknown, waitId: string): void;
}

export type RegisterResult = { ok: true; wait: Wait; created: boolean } | { ok: false; code: 'limit'; message: string };

const isRunKey = (key: string) => key.startsWith('run:');

export class WaitDispatcher {
  readonly registry: WaitRegistry;
  private readonly now: () => number;
  private readonly keepDoneMs: number;
  private readonly maxChildren: number;
  private readonly lastTextChars: number;
  /** Children with a scheduled pump. */
  private readonly due = new Set<string>();
  /** Long polls on a person's feed. */
  private readonly feedWaiters = new Map<string, Set<() => void>>();
  private unlisten: (() => void) | undefined;
  private pruneTimer: ReturnType<typeof setInterval> | undefined;
  private stopped = false;

  constructor(private readonly o: WaitDispatcherOptions) {
    this.registry = o.registry;
    this.now = o.now ?? Date.now;
    this.keepDoneMs = o.keepDoneMs ?? 7 * DAY;
    this.maxChildren = o.maxChildren ?? 100;
    this.lastTextChars = o.lastTextChars ?? 1000;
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
    const children = new Set(this.registry.list({ state: 'active' }).map((w) => w.child.sessionKey));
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
    const active = this.registry.list({ state: 'active' }).filter((x) => waiterKey(x.waiter) === key).length;
    if (active >= this.maxChildren) return { ok: false, code: 'limit', message: `${key} already waits on ${active} sessions (at most ${this.maxChildren}); remove some (aio wait remove <id>)` };
    const cursor = w.cursor ?? (isRunKey(w.child.sessionKey) ? 0 : this.o.log.head(w.child.sessionKey));
    const r = this.registry.add({ ...w, cursor, state: 'active', createdAt: this.now() });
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
    return this.registry.delete(id);
  }

  /** Stop telling: `stopped`, kept, resumable. */
  stopWait(id: string): Wait | undefined {
    const w = this.registry.get(id);
    if (!w) return undefined;
    if (w.state !== 'active') return w;
    const next: Wait = { ...w, state: 'stopped', endedAt: this.now() };
    this.registry.update(next);
    return next;
  }

  /** Resume a stopped wait from its cursor: what happened meanwhile is told now. */
  resume(id: string): { ok: true; wait: Wait } | { ok: false; code: 'not_found' | 'bad_state'; message: string } {
    const w = this.registry.get(id);
    if (!w) return { ok: false, code: 'not_found', message: `no wait ${id}` };
    if (w.state === 'done') return { ok: false, code: 'bad_state', message: `wait ${id} is done (its child's covered turn or end was told); wait again instead` };
    if (w.state === 'stopped') {
      const { endedAt: _e, ...rest } = w;
      this.registry.update({ ...rest, state: 'active' });
      this.pumpChild(w.child.sessionKey);
    }
    return { ok: true, wait: this.registry.get(id)! };
  }

  list(f: WaitListFilter = {}): Wait[] {
    return this.registry.list(f);
  }

  /**
   * A person's feed rows; with `waitMs`, when there is none yet, wait that long (or until `signal`
   * aborts) for one.
   */
  async notices(person: string, q: NoticeQuery, waitMs = 0, signal?: AbortSignal): Promise<WaitNotice[]> {
    let rows = this.registry.notices(person, q);
    if (rows.length || waitMs <= 0 || this.stopped || signal?.aborted) return rows;
    await new Promise<void>((resolve) => {
      const set = this.feedWaiters.get(person) ?? new Set();
      this.feedWaiters.set(person, set);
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
    rows = this.registry.notices(person, q);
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

  /**
   * Derive this wait's events from its child's log after its cursor and tell them. The cursor
   * moves only with a notice or to a `turn.completed` (never into a turn still going, whose start
   * and text the next read needs); a `run:` child's only with its end (its log is one turn).
   */
  private pump(w: Wait): void {
    if (!('person' in w.waiter)) return; // session waiters: a later increment
    const child = w.child.sessionKey;
    const run = isRunKey(child);
    const floor = this.o.log.floor(child);
    let cursor = Math.max(w.cursor, floor);
    const inputId = typeof w.until === 'object' ? w.until.inputId : undefined;
    let inputTurn: string | undefined;
    let lastAnswer: string | undefined;
    const texts = new Map<string, string>();
    let safe = cursor;
    let info: WaitNoticeBlock['child'] | undefined;
    const childInfo = () => {
      if (info) return info;
      const agent = this.o.agentOf?.(child);
      return (info = { sessionKey: child, ...(agent !== undefined ? { agent } : {}) });
    };
    const tell = (d: Omit<WaitDelivery, 'tell'>, seq: number): boolean => {
      const told = this.registry.deliver(w, { ...d, tell: d.final || w.events.includes(d.event) }, seq);
      w = this.registry.get(w.id)!;
      cursor = seq;
      if (told !== undefined) this.wakeFeed((w.waiter as { person: string }).person);
      return d.final;
    };
    for (const e of this.o.log.read(child, cursor)) {
      const b = e.body;
      switch (b.t) {
        case 'text.snapshot':
          if (b.final && e.audience === 'answer') {
            lastAnswer = b.text;
            if (e.turnId !== undefined) texts.set(e.turnId, b.text);
          }
          break;
        case 'turn.started':
        case 'turn.adopted':
          if (inputId !== undefined && b.inputIds.includes(inputId)) inputTurn = b.turnId;
          break;
        case 'input.consumed':
          if (inputId !== undefined && b.inputIds.includes(inputId)) inputTurn = b.turnId;
          break;
        case 'input.rejected':
        case 'input.cancelled':
          if (!run && inputId !== undefined && inputTurn === undefined && b.inputIds.includes(inputId)) {
            const block: WaitNoticeBlock = {
              event: 'turn.completed',
              wait: w.id,
              child: childInfo(),
              status: 'failed',
              error: { code: b.t === 'input.rejected' ? 'rejected' : 'cancelled', message: b.reason },
            };
            if (tell({ eventId: `rejected:${child}:${inputId}`, event: 'turn', block, final: true }, e.seq)) return;
          }
          break;
        case 'turn.completed': {
          if (run) break; // a run's one turn is its end: `finished`
          const covered = w.until === 'end' || w.until === 'turn' || (inputId !== undefined && inputTurn === b.turnId);
          if (covered) {
            const text = texts.get(b.turnId);
            const block: WaitNoticeBlock = {
              event: 'turn.completed',
              wait: w.id,
              child: childInfo(),
              turnId: b.turnId,
              status: b.status,
              ...(b.error ? { error: { code: b.error.code, ...(b.error.message !== undefined ? { message: b.error.message } : {}) } } : {}),
              ...(text !== undefined ? { lastText: this.cut(text) } : {}),
            };
            if (tell({ eventId: `turn:${child}:${b.turnId}`, event: 'turn', block, final: w.until !== 'end' }, e.seq)) return;
          }
          safe = e.seq;
          break;
        }
        case 'notice': {
          if (b.code !== 'session_ended') break;
          const end = this.o.ended?.(child);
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
      }
    }
    if (!run && safe > cursor) this.registry.update({ ...w, cursor: safe });
    else if (w.cursor < cursor) this.registry.update({ ...w, cursor });
  }

  private cut(text: string): string {
    return text.length > this.lastTextChars ? `…${text.slice(text.length - this.lastTextChars + 1)}` : text;
  }

  private wakeFeed(person: string): void {
    for (const wake of [...(this.feedWaiters.get(person) ?? [])]) wake();
  }
}

/** Events that can end a covered turn or the child: the only ones that wake a pump. */
function wakes(e: SessionEvent): boolean {
  const t = e.body.t;
  return t === 'turn.completed' || t === 'input.rejected' || t === 'input.cancelled' || (t === 'notice' && e.body.code === 'session_ended');
}
