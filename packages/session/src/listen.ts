import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import {
  CONSENT_CODE_PATTERN,
  LISTEN_KINDS,
  LISTEN_LIMITS,
  cleanOneLine,
  type ListenChannel,
  type ListenConsent,
  type ListenExpect,
  type ListenItem,
  type ListenKind,
  type ListenNextResult,
  type ListenState,
  type ListenTimer,
  type Listener,
  type ObservePane,
} from '@agents-io/protocol';

/*
 * Wake, listen, durable follow-up timers, tell/ask queueing, rate/loop guards, and echo-proved
 * pane-typing consent (docs/design/agent-reach §13–§14; INVARIANTS RF-16, RF-17, OV-4).
 *
 * Guarantees:
 * - One SQLite database (shared with SessionLog / WaitRegistry): listeners, queued items, timers,
 *   consents, and rate counters survive daemon restarts.
 * - Batched delivery: multiple items arriving for the same target are claimed and delivered together
 *   (up to `maxBatch`).
 * - At most one active push delivery at a time per target session (`inFlight` lock); items arriving
 *   during a delivery queue up and drain in the next batch once the active delivery completes.
 * - Pending cap (`pendingCap`, default 50) drops the oldest pending notice (`expect: "none"`) and
 *   NEVER drops a pending request (`expect: "reply"`).
 * - Long-poll `next()` leaves items pending if the caller disconnects before receiving them.
 * - Durable timers fire atomically (timer state + listen_item in one transaction), catching up
 *   immediately on startup after a crash or restart.
 * - Pane typing consent requires echo-proved challenge verification (`evidence: "echo"`), expires
 *   pending codes in 60 s, and revokes immediately.
 */

export type ListenLimits = {
  perTarget: number;
  defaultMinutes: number;
  maxMinutes: number;
  pendingCap: number;
  maxBatch: number;
  maxWaitMs: number;
  lineMaxChars: number;
  bodyMaxChars: number;
  paneLineMaxChars: number;
  timerNoteMaxChars: number;
  maxTimerDelayMs: number;
  maxTimersPerTarget: number;
  maxHops: number;
  pairCount: number;
  pairWindowMs: number;
  perMinute: number;
  perHour: number;
  linePerHour: number;
  consentChallengeMs: number;
};

export type PushDeliveryOutcome = 'delivered' | 'deferred' | 'dead';

export interface ListenManagerOptions {
  /** SQLite file, or `:memory:` (default). Ignored when `db` is given. */
  path?: string;
  /** Share an open database (`SqliteSessionLog.db`); never closed by ListenManager. */
  db?: DatabaseSync;
  now?: () => number;
  limits?: Partial<ListenLimits>;
  /**
   * Push delivery hook for `input`, `line`, and `exit` channels (serialized per target).
   * `markDelivered` may be invoked inside a shared-DB SQLite transaction (e.g. `Hub.batch` via
   * `CommandHooks.decided`) so `listen_items.state` transitions to `'delivered'` atomically with
   * `input.admitted` (WN-3).
   */
  onDeliver?: (listener: Listener, items: ListenItem[], markDelivered: (itemIds?: readonly string[]) => number) => Promise<PushDeliveryOutcome> | PushDeliveryOutcome;
  /** Called whenever a listener transitions to `stopped`, `expired`, or `dead`. */
  onListenerEnded?: (listener: Listener) => void;
  onError?: (err: unknown, context: string) => void;
}

export interface AddListenerInput {
  target: string;
  channel: ListenChannel;
  kinds?: ListenKind[];
  children?: string[];
  waitIds?: string[];
  ttlMinutes?: number;
  madeBy: string;
  note?: string;
  clientId?: string;
}

export type AddListenerResult =
  | { ok: true; listener: Listener; replaced?: Listener }
  | { ok: false; code: 'limit' | 'bad_request'; message: string };

export interface EnqueueItemInput {
  target: string;
  kind: ListenKind;
  expect: ListenExpect;
  from: string;
  summary: string;
  body?: string;
  child?: string;
  event?: string;
  requestId?: string;
  timerId?: string;
  clientId?: string;
  hop?: number;
  /** Internal kernel/timer/wait producers skip sender/pair rate caps. */
  skipRateCheck?: boolean;
}

export type EnqueueItemResult =
  | { ok: true; item: ListenItem; duplicate: boolean; pendingCount: number }
  | { ok: false; code: 'self' | 'loop_guard' | 'rate_limited' | 'queue_full' | 'bad_request'; message: string };

const PUSH_CHANNELS = new Set<ListenChannel['via']>(['input', 'line']);
const PUSH_PRIORITY: Record<ListenChannel['via'], number> = { input: 0, line: 1, exit: 2, wait: 3, queue: 4 };
const CODE_ALPHABET = '0123456789abcdefghjkmnpqrstvwxyz';

function samePane(a: ObservePane | undefined, b: ObservePane | undefined): boolean {
  if (!a || !b) return false;
  return a.mux === b.mux && a.server === b.server && a.id === b.id;
}

export function paneQuotaKey(target: string, pane?: ObservePane): string {
  return pane ? JSON.stringify(['line-pane', pane.mux, pane.server ?? '', pane.id]) : JSON.stringify(['line', target]);
}

function mintId(prefix: string): string {
  return `${prefix}_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
}

function mintConsentCode(): string {
  const bytes = randomBytes(12);
  let body = '';
  for (let i = 0; i < 12; i++) body += CODE_ALPHABET[bytes[i]! & 31];
  return `aio-consent-${body}`;
}

type RawListener = {
  id: string;
  target: string;
  channel_json: string;
  kinds_json: string;
  children_json: string | null;
  wait_ids_json: string | null;
  state: ListenState;
  created_at: number;
  expires_at: number;
  last_polled_at: number | null;
  stopped_at: number | null;
  made_by: string;
  note: string | null;
  client_id: string | null;
};

type RawItem = {
  seq: number;
  id: string;
  target: string;
  kind: ListenKind;
  expect: ListenExpect;
  from_id: string;
  summary: string;
  body: string | null;
  child: string | null;
  event: string | null;
  request_id: string | null;
  timer_id: string | null;
  client_id: string | null;
  hop: number;
  created_at: number;
  delivered_at: number | null;
  state: 'pending' | 'delivered' | 'dropped';
};

type RawConsent = {
  target: string;
  pane_json: string | null;
  state: 'pending' | 'granted' | 'revoked';
  code: string | null;
  expires_at: number | null;
  granted_at: number | null;
  revoked_at: number | null;
  evidence: 'echo' | null;
};

type RawTimer = {
  id: string;
  target: string;
  fire_at: number;
  note: string;
  state: 'armed' | 'fired' | 'cancelled';
  created_at: number;
  fired_at: number | null;
  cancelled_at: number | null;
  made_by: string;
  client_id: string | null;
};

function toListener(r: RawListener): Listener {
  return {
    id: r.id,
    target: r.target,
    channel: JSON.parse(r.channel_json) as ListenChannel,
    kinds: JSON.parse(r.kinds_json) as ListenKind[],
    ...(r.children_json ? { children: JSON.parse(r.children_json) as string[] } : {}),
    ...(r.wait_ids_json ? { waitIds: JSON.parse(r.wait_ids_json) as string[] } : {}),
    state: r.state,
    createdAt: Number(r.created_at),
    expiresAt: Number(r.expires_at),
    ...(r.last_polled_at !== null ? { lastPolledAt: Number(r.last_polled_at) } : {}),
    ...(r.stopped_at !== null ? { stoppedAt: Number(r.stopped_at) } : {}),
    madeBy: r.made_by,
    ...(r.note !== null ? { note: r.note } : {}),
    ...(r.client_id !== null ? { clientId: r.client_id } : {}),
  };
}

function toItem(r: RawItem): ListenItem {
  return {
    id: r.id,
    seq: Number(r.seq),
    target: r.target,
    kind: r.kind,
    expect: r.expect,
    from: r.from_id,
    summary: r.summary,
    ...(r.body !== null ? { body: r.body } : {}),
    ...(r.child !== null ? { child: r.child } : {}),
    ...(r.event !== null ? { event: r.event } : {}),
    ...(r.request_id !== null ? { requestId: r.request_id } : {}),
    ...(r.timer_id !== null ? { timerId: r.timer_id } : {}),
    ...(r.client_id !== null ? { clientId: r.client_id } : {}),
    hop: Number(r.hop),
    createdAt: Number(r.created_at),
    ...(r.delivered_at !== null ? { deliveredAt: Number(r.delivered_at) } : {}),
    state: r.state,
  };
}

function toConsent(r: RawConsent, now: number): ListenConsent {
  if (r.state === 'pending' && r.expires_at !== null && now > Number(r.expires_at)) {
    return {
      target: r.target,
      ...(r.pane_json ? { pane: JSON.parse(r.pane_json) as ObservePane } : {}),
      state: 'none',
    };
  }
  return {
    target: r.target,
    ...(r.pane_json ? { pane: JSON.parse(r.pane_json) as ObservePane } : {}),
    state: r.state,
    ...(r.state === 'pending' && r.code !== null ? { code: r.code } : {}),
    ...(r.state === 'pending' && r.expires_at !== null ? { expiresAt: Number(r.expires_at) } : {}),
    ...(r.granted_at !== null ? { grantedAt: Number(r.granted_at) } : {}),
    ...(r.revoked_at !== null ? { revokedAt: Number(r.revoked_at) } : {}),
    ...(r.evidence !== null ? { evidence: r.evidence } : {}),
  };
}

function toTimer(r: RawTimer): ListenTimer {
  return {
    id: r.id,
    target: r.target,
    fireAt: Number(r.fire_at),
    note: r.note,
    state: r.state,
    createdAt: Number(r.created_at),
    ...(r.fired_at !== null ? { firedAt: Number(r.fired_at) } : {}),
    ...(r.cancelled_at !== null ? { cancelledAt: Number(r.cancelled_at) } : {}),
    madeBy: r.made_by,
    ...(r.client_id !== null ? { clientId: r.client_id } : {}),
  };
}

export class ListenManager {
  readonly db: DatabaseSync;
  readonly limits: ListenLimits;
  private readonly ownsDb: boolean;
  private readonly now: () => number;
  private readonly q: Record<string, StatementSync>;
  private depth = 0;

  /** Targets that currently have a push delivery in flight (at most one per target). */
  private readonly inFlight = new Set<string>();
  /** Item IDs currently held by an in-flight push delivery (excluded from concurrent pull claims). */
  private readonly inFlightItems = new Set<string>();
  /** Targets that received more items while a delivery was in flight. */
  private readonly pendingRedeliver = new Set<string>();
  /** In-flight delivery promises, for `idle()` / clean shutdown. */
  private readonly activeDeliveries = new Map<string, Promise<void>>();
  /** Long-poll pull waiters per target. */
  private readonly pullWaiters = new Map<string, Set<() => void>>();

  private timerHandle: ReturnType<typeof setTimeout> | undefined;
  private sweepHandle: ReturnType<typeof setInterval> | undefined;
  private started = false;
  private stopped = false;

  constructor(private readonly o: ListenManagerOptions = {}) {
    this.ownsDb = !o.db;
    this.db = o.db ?? new DatabaseSync(o.path ?? ':memory:');
    this.now = o.now ?? Date.now;
    this.limits = { ...LISTEN_LIMITS, ...o.limits };

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS listeners (
        id TEXT PRIMARY KEY,
        target TEXT NOT NULL,
        channel_json TEXT NOT NULL,
        kinds_json TEXT NOT NULL,
        children_json TEXT,
        wait_ids_json TEXT,
        state TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER NOT NULL,
        last_polled_at INTEGER,
        stopped_at INTEGER,
        made_by TEXT NOT NULL,
        note TEXT,
        client_id TEXT
      );
      CREATE INDEX IF NOT EXISTS listeners_target_state ON listeners (target, state);

      CREATE TABLE IF NOT EXISTS listen_items (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE,
        target TEXT NOT NULL,
        kind TEXT NOT NULL,
        expect TEXT NOT NULL,
        from_id TEXT NOT NULL,
        summary TEXT NOT NULL,
        body TEXT,
        child TEXT,
        event TEXT,
        request_id TEXT,
        timer_id TEXT,
        client_id TEXT,
        hop INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        delivered_at INTEGER,
        state TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS listen_items_target_state ON listen_items (target, state, seq);
      CREATE UNIQUE INDEX IF NOT EXISTS listen_items_dedup ON listen_items (target, from_id, client_id) WHERE client_id IS NOT NULL;

      CREATE TABLE IF NOT EXISTS listen_consents (
        target TEXT PRIMARY KEY,
        pane_json TEXT,
        state TEXT NOT NULL,
        code TEXT,
        expires_at INTEGER,
        granted_at INTEGER,
        revoked_at INTEGER,
        evidence TEXT
      );

      CREATE TABLE IF NOT EXISTS listen_timers (
        id TEXT PRIMARY KEY,
        target TEXT NOT NULL,
        fire_at INTEGER NOT NULL,
        note TEXT NOT NULL,
        state TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        fired_at INTEGER,
        cancelled_at INTEGER,
        made_by TEXT NOT NULL,
        client_id TEXT
      );
      CREATE INDEX IF NOT EXISTS listen_timers_armed ON listen_timers (state, fire_at);

      CREATE TABLE IF NOT EXISTS listen_rates (
        key TEXT PRIMARY KEY,
        window_start INTEGER NOT NULL,
        count INTEGER NOT NULL
      ) WITHOUT ROWID;
    `);

    // P0-8: idempotent SQLite migration for `client_id` on pre-existing DBs before creating unique indexes.
    const listenerCols = (this.db.prepare('PRAGMA table_info(listeners)').all() as { name: string }[]).map((c) => c.name);
    if (!listenerCols.includes('client_id')) this.db.exec('ALTER TABLE listeners ADD COLUMN client_id TEXT');
    this.db.exec('CREATE UNIQUE INDEX IF NOT EXISTS listeners_dedup ON listeners (target, made_by, client_id) WHERE client_id IS NOT NULL');

    const timerCols = (this.db.prepare('PRAGMA table_info(listen_timers)').all() as { name: string }[]).map((c) => c.name);
    if (!timerCols.includes('client_id')) this.db.exec('ALTER TABLE listen_timers ADD COLUMN client_id TEXT');
    this.db.exec('CREATE UNIQUE INDEX IF NOT EXISTS listen_timers_dedup ON listen_timers (target, made_by, client_id) WHERE client_id IS NOT NULL');

    const p = (sql: string) => this.db.prepare(sql);
    this.q = {
      // Listeners
      lPut: p(
        'INSERT INTO listeners (id, target, channel_json, kinds_json, children_json, wait_ids_json, state, created_at, expires_at, last_polled_at, stopped_at, made_by, note, client_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET channel_json=excluded.channel_json, kinds_json=excluded.kinds_json, children_json=excluded.children_json, wait_ids_json=excluded.wait_ids_json, state=excluded.state, expires_at=excluded.expires_at, last_polled_at=excluded.last_polled_at, stopped_at=excluded.stopped_at, note=excluded.note, client_id=excluded.client_id',
      ),
      lByDedup: p('SELECT * FROM listeners WHERE target = ? AND made_by = ? AND client_id = ?'),
      lGet: p('SELECT * FROM listeners WHERE id = ?'),
      lByTarget: p('SELECT * FROM listeners WHERE target = ? ORDER BY created_at ASC'),
      lAll: p('SELECT * FROM listeners ORDER BY created_at ASC'),
      lExpired: p("SELECT * FROM listeners WHERE state IN ('active', 'stale') AND expires_at <= ?"),
      lSetState: p('UPDATE listeners SET state = ?, stopped_at = ? WHERE id = ?'),
      lTouchPoll: p("UPDATE listeners SET last_polled_at = ? WHERE target = ? AND state IN ('active', 'stale')"),
      lSetWaitIds: p('UPDATE listeners SET wait_ids_json = ? WHERE id = ?'),
      // Items
      iByDedup: p('SELECT * FROM listen_items WHERE target = ? AND from_id = ? AND client_id = ?'),
      iInsert: p(
        'INSERT INTO listen_items (id, target, kind, expect, from_id, summary, body, child, event, request_id, timer_id, client_id, hop, created_at, delivered_at, state) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)',
      ),
      iById: p('SELECT * FROM listen_items WHERE id = ?'),
      iPendingCount: p("SELECT COUNT(*) AS n FROM listen_items WHERE target = ? AND state = 'pending'"),
      iPendingNoticeCount: p("SELECT COUNT(*) AS n FROM listen_items WHERE target = ? AND state = 'pending' AND expect = 'none'"),
      iPendingCounts: p("SELECT target, COUNT(*) AS n FROM listen_items WHERE state = 'pending' GROUP BY target"),
      iOldestNotice: p("SELECT id FROM listen_items WHERE target = ? AND state = 'pending' AND expect = 'none' ORDER BY seq ASC LIMIT 1"),
      iDrop: p("UPDATE listen_items SET state = 'dropped' WHERE id = ?"),
      iPending: p("SELECT * FROM listen_items WHERE target = ? AND state = 'pending' ORDER BY seq ASC LIMIT ?"),
      iMarkDelivered: p("UPDATE listen_items SET state = 'delivered', delivered_at = ? WHERE id = ? AND state = 'pending'"),
      // Consents
      cGet: p('SELECT * FROM listen_consents WHERE target = ?'),
      cPut: p(
        'INSERT INTO listen_consents (target, pane_json, state, code, expires_at, granted_at, revoked_at, evidence) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(target) DO UPDATE SET pane_json=excluded.pane_json, state=excluded.state, code=excluded.code, expires_at=excluded.expires_at, granted_at=excluded.granted_at, revoked_at=excluded.revoked_at, evidence=excluded.evidence',
      ),
      // Timers
      tPut: p(
        'INSERT INTO listen_timers (id, target, fire_at, note, state, created_at, fired_at, cancelled_at, made_by, client_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ),
      tByDedup: p('SELECT * FROM listen_timers WHERE target = ? AND made_by = ? AND client_id = ?'),
      tGet: p('SELECT * FROM listen_timers WHERE id = ?'),
      tAll: p('SELECT * FROM listen_timers ORDER BY fire_at ASC, created_at ASC'),
      tByTarget: p('SELECT * FROM listen_timers WHERE target = ? ORDER BY fire_at ASC, created_at ASC'),
      tArmedCount: p("SELECT COUNT(*) AS n FROM listen_timers WHERE target = ? AND state = 'armed'"),
      tDue: p("SELECT * FROM listen_timers WHERE state = 'armed' AND fire_at <= ? ORDER BY fire_at ASC"),
      tNext: p("SELECT MIN(fire_at) AS next_at FROM listen_timers WHERE state = 'armed'"),
      tFire: p("UPDATE listen_timers SET state = 'fired', fired_at = ? WHERE id = ? AND state = 'armed'"),
      tCancel: p("UPDATE listen_timers SET state = 'cancelled', cancelled_at = ? WHERE id = ? AND state = 'armed'"),
      // Rates
      rGet: p('SELECT window_start, count FROM listen_rates WHERE key = ?'),
      rPut: p('INSERT INTO listen_rates (key, window_start, count) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET window_start=excluded.window_start, count=excluded.count'),
      rPrune: p('DELETE FROM listen_rates WHERE window_start < ?'),
    };
  }

  start(): void {
    this.stopped = false;
    this.started = true;
    this.sweepExpired();
    this.fireDueTimers();
    this.sweepHandle ??= setInterval(() => {
      this.sweepExpired();
      this.fireDueTimers();
      this.pruneRates();
      this.retryDeferred();
    }, 30_000);
    this.sweepHandle.unref?.();
    // Kick push delivery for any target with both an active push listener and pending items after restart.
    this.retryDeferred();
  }

  /** Retry push delivery for any target with pending items matching an active push listener. */
  retryDeferred(): void {
    if (!this.started || this.stopped || !this.o.onDeliver) return;
    const counts = this.pendingCounts();
    for (const target of Object.keys(counts)) {
      if (this.selectPushDelivery(target)) this.triggerDelivery(target);
    }
  }

  private pruneRates(): void {
    // Keep rate windows for at least 2 hours (longest window is 1 hour).
    this.q.rPrune!.run(this.now() - 2 * 3_600_000);
  }

  stop(): void {
    this.stopped = true;
    this.started = false;
    if (this.timerHandle) clearTimeout(this.timerHandle);
    this.timerHandle = undefined;
    if (this.sweepHandle) clearInterval(this.sweepHandle);
    this.sweepHandle = undefined;
    for (const set of this.pullWaiters.values()) for (const wake of [...set]) wake();
    this.pullWaiters.clear();
  }

  close(): void {
    this.stop();
    if (this.ownsDb) this.db.close();
  }

  /** Wait until all in-flight push deliveries settle (tests & graceful shutdown). */
  async idle(): Promise<void> {
    while (this.activeDeliveries.size > 0) {
      await Promise.all([...this.activeDeliveries.values()]);
    }
  }

  /** Wait until any in-flight push delivery for `target` settles (never blocks on other targets). */
  async idleTarget(target: string): Promise<void> {
    while (this.activeDeliveries.has(target)) {
      await this.activeDeliveries.get(target);
    }
  }

  /** Check whether a new listener on `(target, via)` fits within `perTarget` without mutating state. */
  canAddListener(target: string, via: ListenChannel['via']): { ok: true } | { ok: false; code: 'limit'; message: string } {
    this.sweepExpired();
    const existing = this.listenersForTarget(target.trim()).filter((l) => l.state === 'active' || l.state === 'stale');
    const sameChannel = existing.find((l) => l.channel.via === via);
    if (!sameChannel && existing.length >= this.limits.perTarget) {
      return {
        ok: false,
        code: 'limit',
        message: `${target} already has ${existing.length} active listeners (at most ${this.limits.perTarget}); stop one first`,
      };
    }
    return { ok: true };
  }

  /** Look up an already-enqueued item by `(target, from, clientId)` for idempotency checks. */
  findByClientId(target: string, from: string, clientId: string): ListenItem | undefined {
    const prior = this.q.iByDedup!.get(target.trim(), from.trim(), clientId) as RawItem | undefined;
    return prior ? toItem(prior) : undefined;
  }

  /** Look up an existing listener by `(target, madeBy, clientId)` for idempotency checks. */
  findListenerByClientId(target: string, madeBy: string, clientId: string): Listener | undefined {
    const prior = this.q.lByDedup!.get(target.trim(), madeBy, clientId) as RawListener | undefined;
    return prior ? toListener(prior) : undefined;
  }

  /** Look up an existing timer by `(target, madeBy, clientId)` for idempotency checks. */
  findTimerByClientId(target: string, madeBy: string, clientId: string): ListenTimer | undefined {
    const prior = this.q.tByDedup!.get(target.trim(), madeBy, clientId) as RawTimer | undefined;
    return prior ? toTimer(prior) : undefined;
  }

  // ---- Listeners ----------------------------------------------------------

  addListener(input: AddListenerInput): AddListenerResult {
    this.sweepExpired();
    const target = input.target.trim();
    if (!target) return { ok: false, code: 'bad_request', message: 'target is required' };
    if (input.clientId !== undefined) {
      const prior = this.findListenerByClientId(target, input.madeBy, input.clientId);
      if (prior) return { ok: true, listener: prior };
    }
    const kinds = dedupeKinds(input.kinds?.length ? input.kinds : [...LISTEN_KINDS]);
    const ttlMinutes = Math.min(Math.max(1, input.ttlMinutes ?? this.limits.defaultMinutes), this.limits.maxMinutes);
    const now = this.now();
    const existing = this.listenersForTarget(target).filter((l) => l.state === 'active' || l.state === 'stale');
    const sameChannel = existing.find((l) => l.channel.via === input.channel.via);
    if (!sameChannel && existing.length >= this.limits.perTarget) {
      return {
        ok: false,
        code: 'limit',
        message: `${target} already has ${existing.length} active listeners (at most ${this.limits.perTarget}); stop one first`,
      };
    }

    let replaced: Listener | undefined;
    const id = mintId('ls');
    const listener: Listener = {
      id,
      target,
      channel: input.channel,
      kinds,
      ...(input.children?.length ? { children: [...new Set(input.children)] } : {}),
      ...(input.waitIds?.length ? { waitIds: [...new Set(input.waitIds)] } : {}),
      state: 'active',
      createdAt: now,
      expiresAt: now + ttlMinutes * 60_000,
      madeBy: input.madeBy,
      ...(input.note ? { note: cleanOneLine(input.note, 200) } : {}),
      ...(input.clientId !== undefined ? { clientId: input.clientId } : {}),
    };

    this.tx(() => {
      if (sameChannel) {
        this.q.lSetState!.run('stopped', now, sameChannel.id);
        replaced = { ...sameChannel, state: 'stopped', stoppedAt: now };
      }
      this.q.lPut!.run(
        listener.id,
        listener.target,
        JSON.stringify(listener.channel),
        JSON.stringify(listener.kinds),
        listener.children ? JSON.stringify(listener.children) : null,
        listener.waitIds ? JSON.stringify(listener.waitIds) : null,
        listener.state,
        listener.createdAt,
        listener.expiresAt,
        null,
        null,
        listener.madeBy,
        listener.note ?? null,
        listener.clientId ?? null,
      );
    });

    if (replaced) this.notifyEnded(replaced);

    if (PUSH_CHANNELS.has(listener.channel.via) && this.pendingCount(target) > 0) {
      this.triggerDelivery(target);
    }

    return { ok: true, listener, ...(replaced ? { replaced } : {}) };
  }

  getListener(id: string): Listener | undefined {
    this.sweepExpired();
    const r = this.q.lGet!.get(id) as RawListener | undefined;
    return r ? toListener(r) : undefined;
  }

  updateListenerWaitIds(id: string, waitIds: string[]): Listener | undefined {
    const cur = this.getListener(id);
    if (!cur) return undefined;
    this.q.lSetWaitIds!.run(waitIds.length ? JSON.stringify(waitIds) : null, id);
    return { ...cur, ...(waitIds.length ? { waitIds } : {}) };
  }

  stopListener(id: string): Listener | undefined {
    this.sweepExpired();
    const cur = this.getListener(id);
    if (!cur) return undefined;
    if (cur.state !== 'active' && cur.state !== 'stale') return cur;
    const now = this.now();
    this.q.lSetState!.run('stopped', now, id);
    const updated: Listener = { ...cur, state: 'stopped', stoppedAt: now };
    this.notifyEnded(updated);
    return updated;
  }

  /** Mark all active listeners for `target` dead (e.g. target session ended/gone). */
  markTargetDead(target: string): Listener[] {
    this.sweepExpired();
    const now = this.now();
    const active = this.listenersForTarget(target).filter((l) => l.state === 'active' || l.state === 'stale');
    const ended: Listener[] = [];
    for (const l of active) {
      this.q.lSetState!.run('dead', now, l.id);
      const u: Listener = { ...l, state: 'dead', stoppedAt: now };
      ended.push(u);
      this.notifyEnded(u);
    }
    return ended;
  }

  listListeners(f: { target?: string; includeEnded?: boolean } = {}): { listeners: Listener[]; pendingByTarget: Record<string, number> } {
    this.sweepExpired();
    const rows = (f.target !== undefined ? this.q.lByTarget!.all(f.target) : this.q.lAll!.all()) as RawListener[];
    const listeners = rows
      .map(toListener)
      .filter((l) => f.includeEnded === true || l.state === 'active' || l.state === 'stale');
    const allCounts = this.pendingCounts();
    const pendingByTarget = f.target !== undefined ? (allCounts[f.target] ? { [f.target]: allCounts[f.target]! } : {}) : allCounts;
    return { listeners, pendingByTarget };
  }

  activeListeners(target: string, kind?: ListenKind): Listener[] {
    this.sweepExpired();
    return this.listenersForTarget(target)
      .filter((l) => l.state === 'active' && (kind === undefined || l.kinds.includes(kind)))
      .sort((a, b) => PUSH_PRIORITY[a.channel.via] - PUSH_PRIORITY[b.channel.via]);
  }

  sweepExpired(): Listener[] {
    const now = this.now();
    const rows = this.q.lExpired!.all(now) as RawListener[];
    const ended: Listener[] = [];
    for (const r of rows) {
      this.q.lSetState!.run('expired', now, r.id);
      const u: Listener = { ...toListener(r), state: 'expired', stoppedAt: now };
      ended.push(u);
      this.notifyEnded(u);
    }
    return ended;
  }

  private listenersForTarget(target: string): Listener[] {
    return (this.q.lByTarget!.all(target) as RawListener[]).map(toListener);
  }

  private selectPushDelivery(target: string): { listener: Listener; batch: ListenItem[] } | undefined {
    const pushListeners = this.activeListeners(target).filter((l) => PUSH_CHANNELS.has(l.channel.via));
    if (!pushListeners.length) return undefined;
    const pending = (this.q.iPending!.all(target, 1000) as RawItem[])
      .map(toItem)
      .filter((i) => !this.inFlightItems.has(i.id));
    if (!pending.length) return undefined;
    for (const listener of pushListeners) {
      const batch = pending.filter((i) => listener.kinds.includes(i.kind)).slice(0, this.limits.maxBatch);
      if (batch.length > 0) return { listener, batch };
    }
    return undefined;
  }

  private notifyEnded(l: Listener): void {
    try {
      this.o.onListenerEnded?.(l);
    } catch (err) {
      this.o.onError?.(err, `listenerEnded:${l.id}`);
    }
  }

  // ---- Items, queueing, rate/loop guards ----------------------------------

  enqueue(input: EnqueueItemInput): EnqueueItemResult {
    this.sweepExpired();
    const target = input.target.trim();
    const from = input.from.trim();
    if (!target || !from) return { ok: false, code: 'bad_request', message: 'target and from are required' };
    if (input.kind !== 'timer' && from === target) {
      return { ok: false, code: 'self', message: `a session (${target}) cannot tell or ask itself` };
    }
    const summary = cleanOneLine(input.summary, this.limits.lineMaxChars);
    if (!summary) return { ok: false, code: 'bad_request', message: 'summary line must not be empty' };
    const body = input.body !== undefined ? input.body.slice(0, this.limits.bodyMaxChars) : undefined;
    const hop = input.hop ?? 0;

    // Idempotent duplicate check before bumping any rate counter.
    if (input.clientId !== undefined) {
      const prior = this.q.iByDedup!.get(target, from, input.clientId) as RawItem | undefined;
      if (prior) {
        return { ok: true, item: toItem(prior), duplicate: true, pendingCount: this.pendingCount(target) };
      }
    }

    if (hop > this.limits.maxHops) {
      return {
        ok: false,
        code: 'loop_guard',
        message: `hop count ${hop} exceeds max ${this.limits.maxHops} (stopped to prevent an agent loop)`,
      };
    }

    const pairKey = JSON.stringify(['pair', from, target]);
    const minKey = JSON.stringify(['min', from]);
    const hrKey = JSON.stringify(['hr', from]);

    if (!input.skipRateCheck) {
      // Check all rate limits before mutating counters so a refused send doesn't burn unrelated buckets.
      if (!this.peekRate(pairKey, this.limits.pairCount, this.limits.pairWindowMs)) {
        return {
          ok: false,
          code: 'loop_guard',
          message: `pair ${from} -> ${target} reached ${this.limits.pairCount} messages in ${Math.round(this.limits.pairWindowMs / 60_000)} min`,
        };
      }
      if (!this.peekRate(minKey, this.limits.perMinute, 60_000)) {
        return { ok: false, code: 'rate_limited', message: `${from} exceeded ${this.limits.perMinute} messages per minute` };
      }
      if (!this.peekRate(hrKey, this.limits.perHour, 3_600_000)) {
        return { ok: false, code: 'rate_limited', message: `${from} exceeded ${this.limits.perHour} messages per hour` };
      }
    }

    const now = this.now();
    const id = mintId('li');
    let queueFull = false;

    this.tx(() => {
      const count = this.pendingCount(target);
      const dropNeeded = Math.max(0, count - this.limits.pendingCap + 1);
      if (dropNeeded > 0) {
        const droppable = Number((this.q.iPendingNoticeCount!.get(target) as { n: number }).n);
        if (droppable < dropNeeded) {
          queueFull = true;
          return;
        }
        for (let i = 0; i < dropNeeded; i++) {
          const oldest = this.q.iOldestNotice!.get(target) as { id: string } | undefined;
          if (!oldest) break;
          this.q.iDrop!.run(oldest.id);
        }
      }
      if (!input.skipRateCheck) {
        this.bumpRate(pairKey, this.limits.pairWindowMs);
        this.bumpRate(minKey, 60_000);
        this.bumpRate(hrKey, 3_600_000);
      }
      this.q.iInsert!.run(
        id,
        target,
        input.kind,
        input.expect,
        from,
        summary,
        body ?? null,
        input.child ?? null,
        input.event ?? null,
        input.requestId ?? null,
        input.timerId ?? null,
        input.clientId ?? null,
        hop,
        now,
        'pending',
      );
    });

    if (queueFull) {
      return {
        ok: false,
        code: 'queue_full',
        message: `${target} already has ${this.limits.pendingCap} pending requests (requests are never dropped automatically)`,
      };
    }

    const item = toItem(this.q.iById!.get(id) as RawItem);
    const pendingCount = this.pendingCount(target);

    // Kick push delivery FIRST (claims into `inFlightItems` synchronously before any await)
    // so concurrent pullers never claim the same item twice.
    if (this.selectPushDelivery(target)) {
      this.triggerDelivery(target);
    }
    this.wakePullers(target);

    return { ok: true, item, duplicate: false, pendingCount };
  }

  pendingCount(target: string): number {
    return Number((this.q.iPendingCount!.get(target) as { n: number }).n);
  }

  pendingCounts(): Record<string, number> {
    const out: Record<string, number> = {};
    for (const r of this.q.iPendingCounts!.all() as { target: string; n: number }[]) {
      out[r.target] = Number(r.n);
    }
    return out;
  }

  /**
   * Mark pending items delivered inside the caller's active SQLite transaction (e.g. `Hub.batch`
   * via `CommandHooks.decided`), using a nested `SAVEPOINT`. Items already marked delivered are
   * untouched (`WHERE state = 'pending'`). Returns how many rows transitioned.
   */
  markDelivered(itemIds: readonly string[], at = this.now()): number {
    if (!itemIds.length) return 0;
    let changed = 0;
    this.tx(() => {
      for (const id of itemIds) {
        const res = this.q.iMarkDelivered!.run(at, id);
        changed += Number(res.changes);
      }
    });
    return changed;
  }

  /**
   * Claim up to `maxBatch` pending items for `target` atomically in one transaction.
   * Marks them `delivered`.
   */
  claimBatch(target: string, maxBatch = this.limits.maxBatch, kinds?: readonly ListenKind[], child?: string): { items: ListenItem[]; remaining: number } {
    const cap = Math.min(Math.max(1, maxBatch), this.limits.maxBatch);
    const now = this.now();
    const claimed: ListenItem[] = [];
    this.tx(() => {
      const candidates = (this.q.iPending!.all(target, 1000) as RawItem[])
        .map(toItem)
        .filter((i) => !this.inFlightItems.has(i.id) && (!kinds?.length || kinds.includes(i.kind)) && (child === undefined || i.child === child))
        .slice(0, cap);
      for (const item of candidates) {
        const res = this.q.iMarkDelivered!.run(now, item.id);
        if (Number(res.changes) > 0) {
          claimed.push({ ...item, state: 'delivered', deliveredAt: now });
        }
      }
    });
    return { items: claimed, remaining: this.pendingCount(target) };
  }

  /**
   * Pull or long-poll for the next batch of pending items (`listen.next` / `aio listen --once`).
   * If `signal` aborts before items arrive, nothing is claimed and items remain pending.
   */
  async next(
    target: string,
    o: { waitMs?: number; once?: boolean; maxBatch?: number; kinds?: ListenKind[]; child?: string } = {},
    signal?: AbortSignal,
  ): Promise<ListenNextResult> {
    if (signal?.aborted) {
      return { target, items: [], remaining: this.pendingCount(target) };
    }
    this.sweepExpired();
    this.q.lTouchPoll!.run(this.now(), target);
    const maxBatch = Math.min(Math.max(1, o.maxBatch ?? this.limits.maxBatch), this.limits.maxBatch);
    const waitMs = Math.min(Math.max(0, o.waitMs ?? 0), this.limits.maxWaitMs);

    const first = this.claimBatch(target, maxBatch, o.kinds, o.child);
    if (first.items.length > 0 || waitMs <= 0 || this.stopped || signal?.aborted) {
      return { target, items: first.items, remaining: first.remaining, ...(first.items.length === 0 && waitMs > 0 ? { timedOut: true } : {}) };
    }

    const deadline = this.now() + waitMs;
    while (!this.stopped && !signal?.aborted) {
      const remainingMs = deadline - this.now();
      if (remainingMs <= 0) break;
      await new Promise<void>((resolve) => {
        const set = this.pullWaiters.get(target) ?? new Set();
        this.pullWaiters.set(target, set);
        const done = () => {
          clearTimeout(t);
          set.delete(done);
          signal?.removeEventListener('abort', done);
          resolve();
        };
        const t = setTimeout(done, remainingMs);
        t.unref?.();
        set.add(done);
        signal?.addEventListener('abort', done, { once: true });
      });
      if (signal?.aborted || this.stopped) {
        // Disconnect leaves items pending (never claims after abort).
        return { target, items: [], remaining: this.pendingCount(target) };
      }
      const claimed = this.claimBatch(target, maxBatch, o.kinds, o.child);
      if (claimed.items.length > 0) {
        return { target, items: claimed.items, remaining: claimed.remaining };
      }
    }

    return { target, items: [], remaining: this.pendingCount(target), timedOut: true };
  }

  /**
   * Kick serialized push delivery for `target`. Guarantees at most one active delivery at a time
   * per target session; items arriving mid-delivery are batched into the next delivery after the
   * active one finishes.
   */
  triggerDelivery(target: string): void {
    if (!this.started || this.stopped || !this.o.onDeliver) return;
    if (this.inFlight.has(target)) {
      this.pendingRedeliver.add(target);
      return;
    }
    const first = this.selectPushDelivery(target);
    if (!first) return;

    this.inFlight.add(target);
    // Reserve the first batch's item IDs synchronously before returning so concurrent pullers cannot claim them.
    for (const item of first.batch) this.inFlightItems.add(item.id);
    const run = this.runDeliveryLoop(target, first).finally(() => {
      this.inFlight.delete(target);
      this.activeDeliveries.delete(target);
    });
    this.activeDeliveries.set(target, run);
  }

  private async runDeliveryLoop(
    target: string,
    initial: { listener: Listener; batch: ListenItem[] },
  ): Promise<void> {
    let current: { listener: Listener; batch: ListenItem[] } | undefined = initial;
    let firstPass = true;
    while (!this.stopped && current) {
      this.pendingRedeliver.delete(target);
      const { listener, batch } = current;
      if (!firstPass) {
        for (const item of batch) this.inFlightItems.add(item.id);
      }
      firstPass = false;

      let outcome: PushDeliveryOutcome = 'deferred';
      const batchIds = batch.map((item) => item.id);
      try {
        outcome = await this.o.onDeliver!(listener, batch, (ids) => this.markDelivered(ids ?? batchIds));
      } catch (err) {
        this.o.onError?.(err, `deliver:${target}`);
        outcome = 'deferred';
      }

      try {
        if (outcome === 'delivered') {
          // Conditional no-op when `onDeliver` already marked items delivered atomically (`WHERE state = 'pending'`).
          this.markDelivered(batchIds);
        } else if (outcome === 'dead') {
          const now = this.now();
          this.q.lSetState!.run('dead', now, listener.id);
          this.notifyEnded({ ...listener, state: 'dead', stoppedAt: now });
        }
      } finally {
        for (const item of batch) this.inFlightItems.delete(item.id);
      }

      if (outcome !== 'delivered') {
        // 'deferred' or 'dead': items stay pending (if deferred, pullers can claim them or a later idle event retries).
        if (outcome === 'deferred') this.wakePullers(target);
        return;
      }

      current = this.selectPushDelivery(target);
    }
  }

  private wakePullers(target: string): void {
    const set = this.pullWaiters.get(target);
    if (!set) return;
    for (const wake of [...set]) wake();
  }

  // ---- Durable follow-up timers -------------------------------------------

  addTimer(o: { target: string; delayMs?: number; fireAt?: number; note: string; madeBy: string; clientId?: string }): { ok: true; timer: ListenTimer } | { ok: false; code: 'bad_request' | 'limit'; message: string } {
    const target = o.target.trim();
    const note = cleanOneLine(o.note, this.limits.timerNoteMaxChars);
    if (!target || !note) return { ok: false, code: 'bad_request', message: 'target and note are required' };
    // P0-8: deduplicate by (target, madeBy, clientId) BEFORE checking `armedCount >= maxTimersPerTarget`.
    if (o.clientId !== undefined) {
      const prior = this.findTimerByClientId(target, o.madeBy, o.clientId);
      if (prior) return { ok: true, timer: prior };
    }
    const now = this.now();
    const fireAt = o.fireAt !== undefined ? Math.floor(o.fireAt) : o.delayMs !== undefined ? now + o.delayMs : NaN;
    if (!Number.isFinite(fireAt)) return { ok: false, code: 'bad_request', message: 'delayMs or fireAt is required' };
    if (fireAt - now > this.limits.maxTimerDelayMs) {
      return { ok: false, code: 'bad_request', message: `timer delay exceeds maximum (${Math.round(this.limits.maxTimerDelayMs / 86_400_000)} days)` };
    }
    const armedCount = Number((this.q.tArmedCount!.get(target) as { n: number }).n);
    if (armedCount >= this.limits.maxTimersPerTarget) {
      return { ok: false, code: 'limit', message: `${target} already has ${armedCount} armed timers (at most ${this.limits.maxTimersPerTarget})` };
    }
    const timer: ListenTimer = {
      id: mintId('lt'),
      target,
      fireAt,
      note,
      state: 'armed',
      createdAt: now,
      madeBy: o.madeBy,
      ...(o.clientId !== undefined ? { clientId: o.clientId } : {}),
    };
    this.q.tPut!.run(timer.id, timer.target, timer.fireAt, timer.note, timer.state, timer.createdAt, null, null, timer.madeBy, timer.clientId ?? null);
    if (fireAt <= now) {
      this.fireDueTimers();
    } else if (this.started) {
      this.scheduleNextTimer();
    }
    return { ok: true, timer: this.getTimer(timer.id) ?? timer };
  }

  getTimer(id: string): ListenTimer | undefined {
    const r = this.q.tGet!.get(id) as RawTimer | undefined;
    return r ? toTimer(r) : undefined;
  }

  listTimers(f: { target?: string; includeEnded?: boolean } = {}): ListenTimer[] {
    const rows = (f.target !== undefined ? this.q.tByTarget!.all(f.target) : this.q.tAll!.all()) as RawTimer[];
    return rows.map(toTimer).filter((t) => f.includeEnded === true || t.state === 'armed');
  }

  cancelTimer(id: string): ListenTimer | undefined {
    const cur = this.getTimer(id);
    if (!cur) return undefined;
    if (cur.state !== 'armed') return cur;
    const now = this.now();
    this.q.tCancel!.run(now, id);
    if (this.started) this.scheduleNextTimer();
    return this.getTimer(id);
  }

  /**
   * Fire every armed timer whose `fireAt <= now()` atomically (marking timer fired + enqueuing
   * the `timer` item in one SQLite transaction), then wake pullers and push listeners.
   */
  fireDueTimers(): ListenItem[] {
    const now = this.now();
    const due = this.q.tDue!.all(now) as RawTimer[];
    const fired: ListenItem[] = [];
    const targets = new Set<string>();

    for (const r of due) {
      const itemId = mintId('li');
      let created = false;
      this.tx(() => {
        const res = this.q.tFire!.run(now, r.id);
        if (Number(res.changes) === 0) return;
        let count = this.pendingCount(r.target);
        while (count >= this.limits.pendingCap) {
          const oldest = this.q.iOldestNotice!.get(r.target) as { id: string } | undefined;
          if (!oldest) break;
          this.q.iDrop!.run(oldest.id);
          count--;
        }
        this.q.iInsert!.run(
          itemId,
          r.target,
          'timer',
          'none',
          `timer:${r.id}`,
          r.note,
          null,
          null,
          'timer',
          null,
          r.id,
          `timer:${r.id}`,
          0,
          now,
          'pending',
        );
        created = true;
      });
      if (created) {
        fired.push(toItem(this.q.iById!.get(itemId) as RawItem));
        targets.add(r.target);
      }
    }

    for (const target of targets) {
      if (this.selectPushDelivery(target)) this.triggerDelivery(target);
      this.wakePullers(target);
    }

    if (this.started) this.scheduleNextTimer();
    return fired;
  }

  private scheduleNextTimer(): void {
    if (this.timerHandle) {
      clearTimeout(this.timerHandle);
      this.timerHandle = undefined;
    }
    if (this.stopped) return;
    const row = this.q.tNext!.get() as { next_at: number | null } | undefined;
    if (!row || row.next_at === null) return;
    const delay = Math.max(0, Math.min(Number(row.next_at) - this.now(), 2_147_483_647));
    this.timerHandle = setTimeout(() => {
      this.timerHandle = undefined;
      this.fireDueTimers();
    }, delay);
    this.timerHandle.unref?.();
  }

  // ---- Echo-proved pane typing consent (OV-4, RF-17) ----------------------

  getConsent(target: string): ListenConsent {
    const r = this.q.cGet!.get(target) as RawConsent | undefined;
    if (!r) return { target, state: 'none' };
    return toConsent(r, this.now());
  }

  isConsented(target: string, currentPane?: ObservePane): boolean {
    const c = this.getConsent(target);
    if (c.state !== 'granted' || c.evidence !== 'echo') return false;
    // If consent was granted for a specific pane, require that the target still occupies that exact pane (OV-4, RF-17).
    if (c.pane && (!currentPane || !samePane(c.pane, currentPane))) return false;
    return true;
  }

  /**
   * Issue a single-use challenge code (`aio-consent-<12 chars>`, valid 60 s) that must be echoed
   * inside the pane and confirmed on screen before `verifyConsent` grants `evidence: "echo"`.
   */
  requestConsent(target: string, pane?: ObservePane): ListenConsent {
    const now = this.now();
    const code = mintConsentCode();
    const expiresAt = now + this.limits.consentChallengeMs;
    this.q.cPut!.run(target, pane ? JSON.stringify(pane) : null, 'pending', code, expiresAt, null, null, null);
    return { target, ...(pane ? { pane } : {}), state: 'pending', code, expiresAt };
  }

  /**
   * Validate a pending consent challenge BEFORE querying the pane screen (`pane.screen.check`).
   * Ensures invalid/expired/mismatched codes never trigger an executor screen read.
   */
  canVerifyConsent(
    target: string,
    code: string,
    currentPane?: ObservePane,
  ): { ok: true } | { ok: false; code: 'consent_invalid' | 'consent_expired'; message: string } {
    if (!CONSENT_CODE_PATTERN.test(code)) {
      return { ok: false, code: 'consent_invalid', message: 'invalid consent code format' };
    }
    const r = this.q.cGet!.get(target) as RawConsent | undefined;
    if (!r || r.state !== 'pending' || !r.code) {
      return { ok: false, code: 'consent_invalid', message: `no pending consent challenge for ${target}; request a new one` };
    }
    const now = this.now();
    if (r.expires_at !== null && now > Number(r.expires_at)) {
      return { ok: false, code: 'consent_expired', message: `consent challenge for ${target} expired; request a new one` };
    }
    const a = Buffer.from(code);
    const b = Buffer.from(r.code);
    if (a.length !== b.length || !timingSafeEqual(a, b)) {
      return { ok: false, code: 'consent_invalid', message: 'consent code does not match the pending challenge' };
    }
    if (r.pane_json) {
      const storedPane = JSON.parse(r.pane_json) as ObservePane;
      if (currentPane && !samePane(storedPane, currentPane)) {
        return { ok: false, code: 'consent_invalid', message: `pane for ${target} changed since consent was requested; request a new challenge` };
      }
    }
    return { ok: true };
  }

  /**
   * Verify a pending consent challenge. Requires:
   * 1. Active `pending` challenge not expired (`now <= expiresAt`);
   * 2. Exact constant-time match on `code` and matching pane;
   * 3. `screenMatched === true` (proved by reading the pane's visible screen for the echoed code).
   */
  verifyConsent(
    target: string,
    code: string,
    screenMatched: boolean,
    currentPane?: ObservePane,
  ): { ok: true; consent: ListenConsent } | { ok: false; code: 'consent_invalid' | 'consent_expired' | 'consent_not_echoed'; message: string } {
    const pre = this.canVerifyConsent(target, code, currentPane);
    if (!pre.ok) return pre;
    if (!screenMatched) {
      return {
        ok: false,
        code: 'consent_not_echoed',
        message: `consent code was not found on ${target}'s terminal screen; echo the code inside that pane first`,
      };
    }
    const r = this.q.cGet!.get(target) as RawConsent;
    const now = this.now();
    const paneJson = currentPane ? JSON.stringify(currentPane) : r.pane_json;
    this.q.cPut!.run(target, paneJson, 'granted', null, null, now, null, 'echo');
    return { ok: true, consent: this.getConsent(target) };
  }

  /** Revoke pane-typing consent immediately; takes effect on the very next delivery. */
  revokeConsent(target: string): ListenConsent {
    const now = this.now();
    const r = this.q.cGet!.get(target) as RawConsent | undefined;
    this.q.cPut!.run(target, r?.pane_json ?? null, 'revoked', null, null, null, now, null);
    return this.getConsent(target);
  }

  /** Check whether the hourly pane line quota (`linePerHour`, default 4 / hour) allows a send without consuming it. */
  hasLineQuota(target: string, pane?: ObservePane): boolean {
    return this.peekRate(paneQuotaKey(target, pane), this.limits.linePerHour, 3_600_000);
  }

  /** Consume one slot of the hourly pane line quota after a confirmed delivery. */
  bumpLineQuota(target: string, pane?: ObservePane): void {
    this.bumpRate(paneQuotaKey(target, pane), 3_600_000);
  }

  /** Check & consume one slot of the pane line rate limit (`linePerHour`, default 4 / hour). */
  consumeLineQuota(target: string, pane?: ObservePane): boolean {
    if (!this.hasLineQuota(target, pane)) return false;
    this.bumpLineQuota(target, pane);
    return true;
  }

  // ---- Rate helpers -------------------------------------------------------

  private peekRate(key: string, max: number, windowMs: number): boolean {
    const now = this.now();
    const r = this.q.rGet!.get(key) as { window_start: number; count: number } | undefined;
    if (!r || now - Number(r.window_start) >= windowMs) return max > 0;
    return Number(r.count) < max;
  }

  private bumpRate(key: string, windowMs: number): number {
    const now = this.now();
    const r = this.q.rGet!.get(key) as { window_start: number; count: number } | undefined;
    const fresh = !r || now - Number(r.window_start) >= windowMs;
    const windowStart = fresh ? now : Number(r!.window_start);
    const count = (fresh ? 0 : Number(r!.count)) + 1;
    this.q.rPut!.run(key, windowStart, count);
    return count;
  }

  private tx(fn: () => void): void {
    const sp = `ls_${++this.depth}`;
    this.db.exec(`SAVEPOINT ${sp}`);
    try {
      fn();
      this.db.exec(`RELEASE ${sp}`);
    } catch (e) {
      try {
        this.db.exec(`ROLLBACK TO ${sp}`);
        this.db.exec(`RELEASE ${sp}`);
      } catch {}
      throw e;
    } finally {
      this.depth--;
    }
  }
}

function dedupeKinds(kinds: readonly ListenKind[]): ListenKind[] {
  return LISTEN_KINDS.filter((k) => kinds.includes(k));
}
