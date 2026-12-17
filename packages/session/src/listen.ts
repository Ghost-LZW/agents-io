import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import {
  CONSENT_CODE_PATTERN,
  LISTEN_KINDS,
  LISTEN_LIMITS,
  LISTEN_SUMMARY_MAX,
  cleanOneLine,
  restoreEach,
  type ListenChannel,
  type ListenConsent,
  type ListenExpect,
  type ListenItem,
  type ListenKind,
  type RestoreFailure,
  type RestoreLog,
  type ListenNextResult,
  type ListenSummaryRequest,
  type ListenSummaryResult,
  type ListenState,
  type ListenTimer,
  type ListenTimerState,
  type Listener,
  type ObservePane,
  type TimerPauseReason,
  type WakeStandingKind,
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
 * - The interactive cap (`pendingCap`, default 50) never counts or evicts quiet tells. Their
 *   pending rows are durable history, sharing the same sequence, claims and dedup as other items.
 * - Long-poll `next()` leaves items pending if the caller disconnects before receiving them.
 * - Durable timers fire atomically (timer state + listen_item in one transaction), catching up
 *   immediately on startup after a crash or restart.
 * - Echo-proved pane consent records (`evidence: "echo"`, 60 s codes, immediate revoke) are kept for
 *   the `listen.consent` method; since decision 85 they gate no delivery.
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
  ruleBodyMaxChars: number;
  paneLineMaxChars: number;
  timerNoteMaxChars: number;
  maxTimerDelayMs: number;
  minTimerDelayMs: number;
  maxTimersPerTarget: number;
  maxConsecutiveSelfWakes: number;
  maxHops: number;
  pairCount: number;
  pairWindowMs: number;
  perMinute: number;
  perHour: number;
  linePerHour: number;
  consentChallengeMs: number;
  pullGraceMs: number;
};

export type PushDeliveryOutcome = 'delivered' | 'deferred' | 'dead';

export type TimerDeliveryOutcome =
  | 'delivered'
  | 'deferred'
  | { settled: 'dropped'; reason: string }
  | { paused: 'self_wake_limit' };

export class SelfWakeLimitError extends Error {
  override name = 'SelfWakeLimitError';
  readonly code = 'self_wake_limit' as const;
  constructor(
    readonly target: string,
    readonly count: number,
    readonly max: number,
    message = `session ${target} reached ${count}/${max} consecutive self-wakes without human or external-channel input`,
  ) {
    super(message);
  }
}

export interface WakeStreak {
  target: string;
  count: number;
  lastWakeAt: number;
  trippedAt?: number;
  pausedByLimit: boolean;
}

export type ListenTimerChangeAction = 'added' | 'paused' | 'resumed' | 'cancelled' | 'fired' | 'expired';

export interface ListenTimerChange {
  action: ListenTimerChangeAction;
  timerId: string;
  sessionKey: string;
  timer?: ListenTimer;
  ts: number;
}

export interface RuleListenItemMeta {
  ruleId: string;
  stepIndex: number;
  inputId: string;
  delegationChain?: string[];
  standing: 'observe' | 'answer';
}

export interface ListenManagerOptions {
  /** SQLite file, or `:memory:` (default). Ignored when `db` is given. */
  path?: string;
  /** Share an open database (`SqliteSessionLog.db`); never closed by ListenManager. */
  db?: DatabaseSync;
  now?: () => number;
  limits?: Partial<ListenLimits>;
  log?: RestoreLog;
  onRestoreFailure?: (failure: RestoreFailure) => void;
  /**
   * Whether `item` may be handed straight to `target` now through `onDeliverTimer` / `onDeliverRuleItem`,
   * without a push listener (one condition for every session, decision 68). Items it refuses stay for
   * push listeners and `listen.next`. Absent: nothing is delivered directly except `standing: 'answer'` rule items.
   */
  mayDeliverDirect?: (target: string, item: ListenItem) => boolean;
  /**
   * Push delivery hook for `input`, `line`, and `exit` channels (serialized per target).
   * `markDelivered` may be invoked inside a shared-DB SQLite transaction (e.g. `Hub.batch` via
   * `CommandHooks.decided`) so `listen_items.state` transitions to `'delivered'` atomically with
   * `input.admitted` (WN-3).
   */
  onDeliver?: (listener: Listener, items: ListenItem[], markDelivered: (itemIds?: readonly string[]) => number) => Promise<PushDeliveryOutcome> | PushDeliveryOutcome;
  /**
   * Dedicated non-listener direct delivery hook for due `kind === 'timer'` items on hosted targets
   * (serialized per target via `inFlight`). `markDelivered` commits `listen_items.state = 'delivered'`,
   * `listen_timers.delivered_at`, and the self-wake streak increment atomically inside `Hub.batch`
   * (throwing `SelfWakeLimitError` if the streak cap was reached so `Hub.batch` rolls back).
   */
  onDeliverTimer?: (item: ListenItem, timer: ListenTimer, markDelivered: () => number) => Promise<TimerDeliveryOutcome> | TimerDeliveryOutcome;
  /**
   * Dedicated non-listener direct delivery hook for IO rule `kind === 'request'` items on hosted
   * targets (serialized per target via `inFlight`). `markDelivered` commits `listen_items.state = 'delivered'`
   * atomically inside `Hub.batch` (`WN-3`).
   */
  onDeliverRuleItem?: (
    item: ListenItem,
    meta: RuleListenItemMeta,
    markDelivered: () => void,
  ) => Promise<PushDeliveryOutcome> | PushDeliveryOutcome;
  /**
   * Whether an interactive item may wake `target` now through `onWake` (RF-24). Quiet history never gets
   * here. A hold, a matching listener or an active matching pull takes precedence. Urgency bypasses
   * the grace between polls. Absent: never.
   */
  mayWake?: (target: string, item: ListenItem) => boolean;
  /** Invalidate an item by id. Read it after the outer transaction commits. */
  onItemDirty?: (id: string) => void;
  /**
   * Deliver addressed items to a session that does not listen as its input (a turn, framed as from whom), batched and
   * serialized per target like push delivery. `markDelivered` commits `listen_items.state = 'delivered'` inside the
   * admission's transaction (`WN-3`). `'deferred'`/`'dead'` leave the items pending for a pull or a later try.
   */
  onWake?: (target: string, items: ListenItem[], markDelivered: (itemIds?: readonly string[]) => number) => Promise<PushDeliveryOutcome> | PushDeliveryOutcome;
  /** Called right after Phase 1 fires a due timer into `listen_items` (e.g. to settle ended observed targets). */
  onTimerFired?: (item: ListenItem, timer: ListenTimer) => void;
  /** Called once when `maxConsecutiveSelfWakes` trips for `target` and remaining self-set timers are auto-paused. */
  onSelfWakeLimit?: (target: string, count: number, pausedCount: number, trippedAt: number) => void;
  /**
   * Called strictly post-commit whenever a durable follow-up timer transitions state
   * (`added`, `paused`, `resumed`, `cancelled`, `fired`, `expired`). Never invoked inside
   * `markDelivered` while an enclosing SQLite transaction (`Hub.batch`) is uncommitted.
   */
  onTimerChange?: (ev: ListenTimerChange) => void;
  /** Called whenever a listener transitions to `stopped`, `expired`, or `dead`. */
  onListenerEnded?: (listener: Listener) => void;
  /** Move the pending question's wait in the same transaction. False drops a would-be self ask. */
  onMoveAsk?: (id: string, from: string, to: string | undefined) => boolean;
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
  /** Set only by the authenticated tell producer, independently of wake standing (RF-24). */
  agentTell?: boolean;
  /** True only when the producer knows from is a local session key. Never infer this from the name of a peer. */
  localSender?: boolean;
  topic?: string;
  urgent?: boolean;
  body?: string;
  child?: string;
  event?: string;
  requestId?: string;
  timerId?: string;
  clientId?: string;
  hop?: number;
  /** Internal kernel/timer/wait producers skip sender/pair rate caps. */
  skipRateCheck?: boolean;
  replyMode?: 'quiet';
  /** A question or its answer keeps its identity when the holder changes. Bind a new question before delivery. */
  ask?: { itemId: string; register?: () => { ok: true } | Extract<EnqueueItemResult, { ok: false }> };
  /**
   * The sender's standing as the producer authenticated it when it sent this (RF-24): `owner`, the item wakes its
   * session on the owner's behalf; absent, as anyone else's (a restricted wake). Stored with the item and never
   * derived from `from` (a name anyone's channel or principal may look like): `itemStanding`.
   */
  standing?: ItemStanding;
}

/** Who an item was sent with (RF-24): the owner's side (`owner`) or anyone else (`other`). */
export type ItemStanding = 'owner' | 'other';

export interface EnqueueRuleItemInput {
  target: string;
  expect: ListenExpect;
  from: string;
  summary: string;
  body?: string;
  requestId?: string;
  clientId: string;
  hop?: number;
  meta: RuleListenItemMeta;
}

export type EnqueueItemResult =
  | { ok: true; item: ListenItem; duplicate: boolean; pendingCount: number }
  | {
      ok: false;
      code: 'self' | 'loop_guard' | 'rate_limited' | 'queue_full' | 'bad_request' | 'limit' | 'not_found' | 'forbidden';
      message: string;
      /** For a refusal about a rate (the sender's per-minute or per-hour cap, the per-pair cap): when its window ends. */
      retryAt?: number;
    };

/** One rate window as it stands now: at most `max` in `windowMs`, `used` so far, `resetsAt` when the window ends (absent: none used). */
export interface RateUsage {
  max: number;
  windowMs: number;
  used: number;
  resetsAt?: number;
}

/** The tell/ask rates that bind one sender now (`aio whoami --json`, RF-16). */
export interface SenderRates {
  perMinute: RateUsage;
  perHour: RateUsage;
  /** The cap per receiving session, and the sessions this sender reached within the window. */
  perPair: { max: number; windowMs: number; pairs: { target: string; used: number; resetsAt: number }[] };
}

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
  topic: string | null;
  urgent: number | null;
  delivery_mode: 'quiet' | 'wake' | 'listen' | 'pull' | null;
  has_body: number;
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
  typed_at?: number | null;
  read_at?: number | null;
  meta_json?: string | null;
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
  state: ListenTimerState;
  created_at: number;
  fired_at: number | null;
  cancelled_at: number | null;
  paused_at: number | null;
  pause_reason: TimerPauseReason | null;
  delivered_at: number | null;
  delivery_error: string | null;
  wake_standing: WakeStandingKind | null;
  wake_profile: string | null;
  made_by: string;
  client_id: string | null;
};

type RawStreak = {
  target: string;
  count: number;
  last_wake_at: number;
  tripped_at: number | null;
  paused_by_limit: number;
};

type DeliveryWork =
  | { kind: 'timer'; item: ListenItem; timer: ListenTimer }
  | { kind: 'rule'; item: ListenItem; meta: RuleListenItemMeta }
  | { kind: 'wake'; batch: ListenItem[] }
  | { kind: 'listener'; listener: Listener; batch: ListenItem[] };

const INTERACTIVE = "state = 'pending' AND delivery_mode IS NULL";
const TYPED_UNREAD = "state = 'delivered' AND typed_at IS NOT NULL AND read_at IS NULL";
const QUIET_REPLIES = `kind = 'session' AND delivery_mode = 'quiet' AND request_id IS NOT NULL AND state = 'pending'`;
const UNREAD_TELLS = `kind = 'tell' AND (state = 'pending' OR (${TYPED_UNREAD}))`;
const PENDING_QUIET = "target = ? AND state = 'pending' AND kind = 'tell' AND delivery_mode = 'quiet'";
const DROPPABLE = `${INTERACTIVE} AND expect = 'none' AND kind NOT IN ('timer', 'request') AND NOT (kind = 'session' AND request_id IS NOT NULL)`;

// A UTF-16 unit takes at most three bytes in SQLite's UTF-8. Avoid materializing large
// originals for a claim, wake or retry. toItem checks the exact JS length and local budget.
const ITEM_COLUMNS = `seq, id, target, kind, expect, from_id, summary, topic, urgent, delivery_mode,
  body IS NOT NULL AS has_body,
  CASE WHEN kind = 'request' OR octet_length(body) <= ${3 * LISTEN_LIMITS.bodyMaxChars} THEN body END AS body,
  child, event, request_id, timer_id, client_id, hop, created_at, delivered_at, state, typed_at, read_at, meta_json`;

/** Only these kinds have an original in the listen ledger (items.list). */
function hasOriginal(kind: ListenKind, requestId?: string | null, event?: string | null): boolean {
  return kind === 'tell' || kind === 'ask' || (kind === 'session' && requestId != null && event != null);
}

type ListenFilter = { kinds?: readonly ListenKind[]; child?: string; topic?: string; waitId?: string };
type PullOptions = ListenFilter & { waitMs?: number; once?: boolean; maxBatch?: number };

/**
 * Interactive items of these kinds can wake a session (RF-24). Timers and rule items have their
 * own direct paths. A tell parked in quiet history is never an interactive item.
 */
export const WAKE_KINDS: ReadonlySet<ListenKind> = new Set<ListenKind>(['tell', 'ask', 'answer', 'session', 'mail', 'ref.read']);

/** A session's choice to hold its items for a pull instead of being woken (`listen.hold`, RF-24). */
export interface ListenHold {
  target: string;
  since: number;
  madeBy: string;
}

function parseRuleMeta(raw: string | null | undefined): RuleListenItemMeta | undefined {
  if (!raw) return undefined;
  try {
    const v = JSON.parse(raw) as Partial<RuleListenItemMeta>;
    if (!v || typeof v !== 'object') return undefined;
    if (typeof v.ruleId !== 'string' || !v.ruleId) return undefined;
    if (typeof v.stepIndex !== 'number' || !Number.isInteger(v.stepIndex) || v.stepIndex < 0) return undefined;
    if (typeof v.inputId !== 'string' || !v.inputId) return undefined;
    if (v.standing !== 'observe' && v.standing !== 'answer') return undefined;
    const delegationChain = Array.isArray(v.delegationChain)
      ? v.delegationChain.filter((s): s is string => typeof s === 'string' && s.length > 0)
      : undefined;
    return {
      ruleId: v.ruleId,
      stepIndex: v.stepIndex,
      inputId: v.inputId,
      ...(delegationChain && delegationChain.length > 0 ? { delegationChain } : {}),
      standing: v.standing,
    };
  } catch {
    return undefined;
  }
}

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
    ...(r.paused_at !== null && r.paused_at !== undefined ? { pausedAt: Number(r.paused_at) } : {}),
    ...(r.pause_reason !== null && r.pause_reason !== undefined ? { pauseReason: r.pause_reason } : {}),
    ...(r.delivered_at !== null && r.delivered_at !== undefined ? { deliveredAt: Number(r.delivered_at) } : {}),
    ...(r.delivery_error !== null && r.delivery_error !== undefined ? { deliveryError: r.delivery_error } : {}),
    ...(r.wake_standing !== null && r.wake_standing !== undefined ? { wakeStanding: r.wake_standing } : {}),
    ...(r.wake_profile !== null && r.wake_profile !== undefined ? { wakeProfile: r.wake_profile } : {}),
    madeBy: r.made_by,
    ...(r.client_id !== null ? { clientId: r.client_id } : {}),
  };
}

function toStreak(target: string, r: RawStreak | undefined): WakeStreak {
  if (!r) return { target, count: 0, lastWakeAt: 0, pausedByLimit: false };
  return {
    target: r.target,
    count: Number(r.count),
    lastWakeAt: Number(r.last_wake_at),
    ...(r.tripped_at !== null ? { trippedAt: Number(r.tripped_at) } : {}),
    pausedByLimit: Number(r.paused_by_limit) !== 0,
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
  private readonly pullWaiters = new Map<string, Map<() => void, ListenFilter>>();
  /** When each target last pulled (`next`): a session that pulled within `pullGraceMs` listens (RF-24). */
  private readonly lastPulledAt = new Map<string, Map<ListenKind, number>>();
  /** Items created before this never wake (RF-24, `listen_meta.wake_since`). */
  private readonly wakeSince: number;
  /** Timer IDs that have already emitted a post-commit `'fired'` change notification. */
  private readonly emittedFiredTimers = new Set<string>();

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
        state TEXT NOT NULL,
        meta_json TEXT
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
        paused_at INTEGER,
        pause_reason TEXT,
        delivered_at INTEGER,
        delivery_error TEXT,
        wake_standing TEXT,
        wake_profile TEXT,
        made_by TEXT NOT NULL,
        client_id TEXT
      );
      CREATE INDEX IF NOT EXISTS listen_timers_armed ON listen_timers (state, fire_at);

      CREATE TABLE IF NOT EXISTS listen_wake_streaks (
        target TEXT PRIMARY KEY,
        count INTEGER NOT NULL DEFAULT 0,
        last_wake_at INTEGER NOT NULL DEFAULT 0,
        tripped_at INTEGER,
        paused_by_limit INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE IF NOT EXISTS listen_rates (
        key TEXT PRIMARY KEY,
        window_start INTEGER NOT NULL,
        count INTEGER NOT NULL
      ) WITHOUT ROWID;

      CREATE TABLE IF NOT EXISTS listen_holds (
        target TEXT PRIMARY KEY,
        since INTEGER NOT NULL,
        made_by TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS listen_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);
    // RF-24: only items queued since waking began wake anyone; what waited before (for sessions that never pulled)
    // stays for a pull instead of waking every such session at once on the first start.
    this.db.prepare("INSERT INTO listen_meta (key, value) VALUES ('wake_since', ?) ON CONFLICT(key) DO NOTHING").run(String(this.now()));
    this.wakeSince = Number((this.db.prepare("SELECT value FROM listen_meta WHERE key = 'wake_since'").get() as { value: string }).value);

    // P0-8 + TS-7: purely additive idempotent SQLite migrations on pre-existing DBs.
    const itemCols = (this.db.prepare('PRAGMA table_info(listen_items)').all() as { name: string }[]).map((c) => c.name);
    if (!itemCols.includes('meta_json')) this.db.exec('ALTER TABLE listen_items ADD COLUMN meta_json TEXT');
    // A pane line carries no body: an item typed into a pane is delivered but not read until `listen.next` returns it.
    if (!itemCols.includes('typed_at')) this.db.exec('ALTER TABLE listen_items ADD COLUMN typed_at INTEGER');
    if (!itemCols.includes('read_at')) this.db.exec('ALTER TABLE listen_items ADD COLUMN read_at INTEGER');
    // RF-24: the sender's standing when it was queued ('owner'; NULL: anyone else's, and every item older than this).
    if (!itemCols.includes('standing')) this.db.exec('ALTER TABLE listen_items ADD COLUMN standing TEXT');
    // An older row has no evidence of how it was delivered. Never infer that from the sender
    // or a listener which may have gone away since. A pending 'quiet' row cannot wake or be evicted.
    if (!itemCols.includes('delivery_mode')) this.db.exec('ALTER TABLE listen_items ADD COLUMN delivery_mode TEXT');
    if (!itemCols.includes('topic')) this.db.exec('ALTER TABLE listen_items ADD COLUMN topic TEXT');
    if (!itemCols.includes('urgent')) this.db.exec('ALTER TABLE listen_items ADD COLUMN urgent INTEGER');
    this.db.exec(`
      CREATE INDEX IF NOT EXISTS listen_interactive ON listen_items (target, seq) WHERE ${INTERACTIVE};
      CREATE INDEX IF NOT EXISTS listen_by_timer ON listen_items (timer_id, seq) WHERE timer_id IS NOT NULL;
      CREATE INDEX IF NOT EXISTS listen_pending_kind ON listen_items (target, kind, seq) WHERE state = 'pending';
      CREATE INDEX IF NOT EXISTS listen_pending_child ON listen_items (target, child, seq) WHERE state = 'pending' AND child IS NOT NULL;
      CREATE INDEX IF NOT EXISTS listen_quiet_reply ON listen_items (target, seq) WHERE ${QUIET_REPLIES};
      CREATE INDEX IF NOT EXISTS listen_quiet_reply_topic ON listen_items (target, topic, seq) WHERE topic IS NOT NULL AND (${QUIET_REPLIES});
      CREATE INDEX IF NOT EXISTS listen_tell_unread ON listen_items (target, seq) WHERE ${UNREAD_TELLS};
      CREATE INDEX IF NOT EXISTS listen_topic ON listen_items (target, topic, seq) WHERE topic IS NOT NULL AND (${UNREAD_TELLS});
    `);
    // pendingCount is in the hot path of every send and claim. Keep it independent of the size
    // of the unread history. The triggers follow retarget, admission and rollback in the same DB.
    if (!this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'listen_pending_counts'").get()) {
      this.tx(() => this.db.exec(`
        CREATE TABLE listen_pending_counts (target TEXT PRIMARY KEY, n INTEGER NOT NULL) WITHOUT ROWID;
        INSERT INTO listen_pending_counts SELECT target, COUNT(*) FROM listen_items WHERE state = 'pending' GROUP BY target;
        CREATE TRIGGER listen_pending_insert AFTER INSERT ON listen_items WHEN NEW.state = 'pending' BEGIN
          INSERT INTO listen_pending_counts VALUES (NEW.target, 1) ON CONFLICT(target) DO UPDATE SET n = n + 1;
        END;
        CREATE TRIGGER listen_pending_change AFTER UPDATE OF state, target ON listen_items BEGIN
          UPDATE listen_pending_counts SET n = n - 1 WHERE OLD.state = 'pending' AND target = OLD.target;
          DELETE FROM listen_pending_counts WHERE target = OLD.target AND n = 0;
          INSERT INTO listen_pending_counts SELECT NEW.target, 1 WHERE NEW.state = 'pending'
            ON CONFLICT(target) DO UPDATE SET n = n + 1;
        END;
        CREATE TRIGGER listen_pending_delete AFTER DELETE ON listen_items WHEN OLD.state = 'pending' BEGIN
          UPDATE listen_pending_counts SET n = n - 1 WHERE target = OLD.target;
          DELETE FROM listen_pending_counts WHERE target = OLD.target AND n = 0;
        END;
      `));
    }
    this.db.exec('CREATE INDEX IF NOT EXISTS listen_items_typed_unread ON listen_items (target, seq) WHERE typed_at IS NOT NULL AND read_at IS NULL');

    const listenerCols = (this.db.prepare('PRAGMA table_info(listeners)').all() as { name: string }[]).map((c) => c.name);
    if (!listenerCols.includes('client_id')) this.db.exec('ALTER TABLE listeners ADD COLUMN client_id TEXT');
    this.db.exec('CREATE UNIQUE INDEX IF NOT EXISTS listeners_dedup ON listeners (target, made_by, client_id) WHERE client_id IS NOT NULL');

    const timerCols = (this.db.prepare('PRAGMA table_info(listen_timers)').all() as { name: string }[]).map((c) => c.name);
    if (!timerCols.includes('client_id')) this.db.exec('ALTER TABLE listen_timers ADD COLUMN client_id TEXT');
    if (!timerCols.includes('paused_at')) this.db.exec('ALTER TABLE listen_timers ADD COLUMN paused_at INTEGER');
    if (!timerCols.includes('pause_reason')) this.db.exec('ALTER TABLE listen_timers ADD COLUMN pause_reason TEXT');
    if (!timerCols.includes('delivered_at')) this.db.exec('ALTER TABLE listen_timers ADD COLUMN delivered_at INTEGER');
    if (!timerCols.includes('delivery_error')) this.db.exec('ALTER TABLE listen_timers ADD COLUMN delivery_error TEXT');
    if (!timerCols.includes('wake_standing')) this.db.exec('ALTER TABLE listen_timers ADD COLUMN wake_standing TEXT');
    if (!timerCols.includes('wake_profile')) this.db.exec('ALTER TABLE listen_timers ADD COLUMN wake_profile TEXT');
    this.db.exec('CREATE UNIQUE INDEX IF NOT EXISTS listen_timers_dedup ON listen_timers (target, made_by, client_id) WHERE client_id IS NOT NULL');

    const p = (sql: string) => this.db.prepare(sql);
    // Merge two ordered index ranges under one LIMIT, preserving the old tell indexes.
    const preview = (latest: boolean, byTopic: boolean) => {
      const range = `target = ? AND ${byTopic ? 'topic = ? AND ' : ''}seq ${latest ? '<' : '>'} ?`;
      const columns = 'seq, id, topic, urgent, from_id, summary, created_at';
      return p(`SELECT ${columns}, NULL AS request_id FROM listen_items INDEXED BY ${byTopic ? 'listen_topic' : 'listen_tell_unread'}
        WHERE ${UNREAD_TELLS} AND ${range}
        UNION ALL
        SELECT ${columns}, request_id FROM listen_items INDEXED BY ${byTopic ? 'listen_quiet_reply_topic' : 'listen_quiet_reply'}
        WHERE ${QUIET_REPLIES} AND ${range}
        ORDER BY seq ${latest ? 'DESC' : 'ASC'} LIMIT ?`);
    };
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
      lRetarget: p('UPDATE listeners SET target = ?, made_by = ? WHERE id = ?'),
      // Items
      iByDedup: p(`SELECT ${ITEM_COLUMNS} FROM listen_items WHERE target = ? AND from_id = ? AND client_id = ?`),
      iInsert: p(
        'INSERT INTO listen_items (id, target, kind, expect, from_id, summary, body, child, event, request_id, timer_id, client_id, hop, created_at, delivered_at, state, meta_json, standing, topic, urgent, delivery_mode) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?)',
      ),
      iAskMetadata: p(`SELECT seq, id, target, kind, expect, from_id, substr(summary, 1, 200) AS summary,
        topic, urgent, NULL AS body, child, event, request_id, timer_id, client_id, hop, created_at,
        delivered_at, state, typed_at, read_at, meta_json FROM listen_items WHERE id = ? AND kind = 'ask'
        AND (meta_json IS NULL OR json_valid(meta_json))`),
      iById: p(`SELECT ${ITEM_COLUMNS} FROM listen_items WHERE id = ?`),
      iDelivery: p('SELECT state, delivery_mode AS mode FROM listen_items WHERE id = ?'),
      iRetarget: p("UPDATE listen_items SET target = ? WHERE id = ? AND state = 'pending'"),
      iStanding: p('SELECT standing FROM listen_items WHERE id = ?'),
      iPendingCount: p('SELECT n FROM listen_pending_counts WHERE target = ?'),
      iPendingCounts: p('SELECT target, n FROM listen_pending_counts'),
      iRetry: p(`SELECT target FROM listen_pending_counts c
        WHERE EXISTS (SELECT 1 FROM listen_items INDEXED BY listen_interactive WHERE target = c.target AND ${INTERACTIVE})
           OR EXISTS (SELECT 1 FROM listeners WHERE target = c.target AND state = 'active')`),
      iInteractiveCount: p(`SELECT COUNT(*) AS n FROM listen_items INDEXED BY listen_interactive WHERE target = ? AND ${INTERACTIVE}`),
      iPendingNoticeCount: p(`SELECT COUNT(*) AS n FROM listen_items INDEXED BY listen_interactive WHERE target = ? AND ${DROPPABLE}`),
      iOldestNotice: p(`SELECT id FROM listen_items INDEXED BY listen_interactive WHERE target = ? AND ${DROPPABLE} ORDER BY seq LIMIT 1`),
      iDrop: p("UPDATE listen_items SET state = 'dropped' WHERE id = ?"),
      iDropPending: p("UPDATE listen_items SET state = 'dropped' WHERE id = ? AND state = 'pending'"),
      iDropByTimer: p("UPDATE listen_items SET state = 'dropped', delivered_at = NULL WHERE timer_id = ?"),
      iDropPendingForPause: p("UPDATE listen_items SET state = 'dropped', client_id = NULL WHERE id = ? AND state = 'pending'"),
      iMove: p("SELECT seq, id, kind, from_id, client_id, meta_json FROM listen_items WHERE target = ? AND state = 'pending' AND seq > ? ORDER BY seq LIMIT ?"),
      iSummary: preview(false, false),
      iSummaryTopic: preview(false, true),
      iLatest: preview(true, false),
      iLatestTopic: preview(true, true),
      iPendingTimers: p(`SELECT ${ITEM_COLUMNS} FROM listen_items INDEXED BY listen_pending_kind WHERE target = ? AND state = 'pending' AND kind = 'timer' ORDER BY seq ASC LIMIT ?`),
      iPendingRuleItems: p(`SELECT ${ITEM_COLUMNS} FROM listen_items INDEXED BY listen_pending_kind WHERE target = ? AND state = 'pending' AND kind = 'request' AND meta_json IS NOT NULL ORDER BY seq ASC LIMIT ?`),
      iPendingRuleItemsByTarget: p("SELECT id FROM listen_items WHERE target = ? AND state = 'pending' AND kind = 'request'"),
      iPendingTimersByTarget: p("SELECT id, timer_id FROM listen_items WHERE target = ? AND state = 'pending' AND kind = 'timer' AND timer_id IS NOT NULL"),
      iPendingSelfTimers: p(
        "SELECT li.id AS item_id, li.timer_id AS timer_id FROM listen_items li JOIN listen_timers lt ON lt.id = li.timer_id WHERE li.target = ? AND li.state = 'pending' AND li.kind = 'timer' AND lt.made_by = ?",
      ),
      iMarkDelivered: p("UPDATE listen_items SET state = 'delivered', delivered_at = ?, delivery_mode = ? WHERE id = ? AND state = 'pending'"),
      iClaim: p("UPDATE listen_items SET state = 'delivered', delivered_at = ?, read_at = ?, delivery_mode = 'pull' WHERE id = ? AND state = 'pending'"),
      iMarkTyped: p("UPDATE listen_items SET typed_at = COALESCE(typed_at, ?) WHERE id = ? AND state = 'delivered'"),
      iMarkRead: p('UPDATE listen_items SET read_at = COALESCE(read_at, ?) WHERE id = ?'),
      // Consents
      cGet: p('SELECT * FROM listen_consents WHERE target = ?'),
      cPut: p(
        'INSERT INTO listen_consents (target, pane_json, state, code, expires_at, granted_at, revoked_at, evidence) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(target) DO UPDATE SET pane_json=excluded.pane_json, state=excluded.state, code=excluded.code, expires_at=excluded.expires_at, granted_at=excluded.granted_at, revoked_at=excluded.revoked_at, evidence=excluded.evidence',
      ),
      // Timers
      tPut: p(
        'INSERT INTO listen_timers (id, target, fire_at, note, state, created_at, fired_at, cancelled_at, paused_at, pause_reason, delivered_at, delivery_error, wake_standing, wake_profile, made_by, client_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      ),
      tByDedup: p('SELECT * FROM listen_timers WHERE target = ? AND made_by = ? AND client_id = ?'),
      tGet: p('SELECT * FROM listen_timers WHERE id = ?'),
      tAll: p('SELECT * FROM listen_timers ORDER BY fire_at ASC, created_at ASC'),
      tByTarget: p('SELECT * FROM listen_timers WHERE target = ? ORDER BY fire_at ASC, created_at ASC'),
      tArmedCount: p("SELECT COUNT(*) AS n FROM listen_timers WHERE target = ? AND state IN ('armed', 'paused')"),
      tArmedCountByMaker: p("SELECT COUNT(*) AS n FROM listen_timers WHERE target = ? AND made_by = ? AND state IN ('armed', 'paused')"),
      tDue: p("SELECT * FROM listen_timers WHERE state = 'armed' AND fire_at <= ? ORDER BY fire_at ASC"),
      tNext: p("SELECT MIN(fire_at) AS next_at FROM listen_timers WHERE state = 'armed'"),
      tFire: p("UPDATE listen_timers SET state = 'fired', fired_at = ? WHERE id = ? AND state = 'armed'"),
      tCancel: p("UPDATE listen_timers SET state = 'cancelled', cancelled_at = ?, paused_at = NULL, pause_reason = NULL WHERE id = ? AND state IN ('armed', 'paused')"),
      tPause: p("UPDATE listen_timers SET state = 'paused', paused_at = ?, pause_reason = ? WHERE id = ? AND state = 'armed'"),
      tPauseForLimit: p("UPDATE listen_timers SET state = 'paused', paused_at = ?, pause_reason = ?, fired_at = NULL, delivery_error = NULL WHERE id = ? AND state IN ('armed', 'fired')"),
      tArmedSelfByTarget: p("SELECT id FROM listen_timers WHERE target = ? AND made_by = ? AND state = 'armed'"),
      tPauseSelfByTarget: p("UPDATE listen_timers SET state = 'paused', paused_at = ?, pause_reason = ? WHERE target = ? AND made_by = ? AND state = 'armed'"),
      tResume: p("UPDATE listen_timers SET state = 'armed', paused_at = NULL, pause_reason = NULL, delivery_error = NULL WHERE id = ? AND state = 'paused'"),
      tRetarget: p("UPDATE listen_timers SET target = ?, made_by = ? WHERE id = ? AND state IN ('armed', 'paused')"),
      tMarkDelivered: p('UPDATE listen_timers SET delivered_at = COALESCE(delivered_at, ?) WHERE id = ? AND delivery_error IS NULL'),
      tSetDeliveryError: p('UPDATE listen_timers SET delivery_error = ? WHERE id = ?'),
      tRecordStartFailure: p('UPDATE listen_timers SET delivery_error = ?, delivered_at = NULL WHERE id = ? AND delivery_error IS NULL'),
      // Self-wake streaks
      sGet: p('SELECT * FROM listen_wake_streaks WHERE target = ?'),
      sUpsert: p(
        'INSERT INTO listen_wake_streaks (target, count, last_wake_at, tripped_at, paused_by_limit) VALUES (?, ?, ?, ?, ?) ON CONFLICT(target) DO UPDATE SET count = excluded.count, last_wake_at = excluded.last_wake_at, tripped_at = excluded.tripped_at, paused_by_limit = excluded.paused_by_limit',
      ),
      sReset: p(
        'INSERT INTO listen_wake_streaks (target, count, last_wake_at, tripped_at, paused_by_limit) VALUES (?, 0, 0, NULL, 0) ON CONFLICT(target) DO UPDATE SET count = 0, tripped_at = NULL, paused_by_limit = 0',
      ),
      // Rates
      rGet: p('SELECT window_start, count FROM listen_rates WHERE key = ?'),
      rByPrefix: p('SELECT key, window_start, count FROM listen_rates WHERE substr(key, 1, ?) = ?'),
      rPut: p('INSERT INTO listen_rates (key, window_start, count) VALUES (?, ?, ?) ON CONFLICT(key) DO UPDATE SET window_start=excluded.window_start, count=excluded.count'),
      rPrune: p('DELETE FROM listen_rates WHERE window_start < ?'),
      // Holds (RF-24)
      hGet: p('SELECT target, since, made_by FROM listen_holds WHERE target = ?'),
      hPut: p('INSERT INTO listen_holds (target, since, made_by) VALUES (?, ?, ?) ON CONFLICT(target) DO NOTHING'),
      hDel: p('DELETE FROM listen_holds WHERE target = ?'),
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

  /** Retry push delivery (and direct hosted timer / rule delivery) for any target with pending items. */
  retryDeferred(): void {
    if (!this.started || this.stopped || (!this.o.onDeliver && !this.o.onDeliverTimer && !this.o.onDeliverRuleItem && !this.o.onWake)) return;
    const targets = this.q.iRetry!.all() as { target: string }[];
    restoreEach(
      targets.map((row) => row.target),
      (target) => this.triggerDelivery(target),
      {
        kind: 'listen_target',
        keyOf: (t) => t,
        sessionKeyOf: (t) => t,
        ...(this.o.log ? { log: this.o.log } : this.o.onError ? { log: (_l, m) => this.o.onError?.(new Error(m), 'retryDeferred') } : {}),
        ...(this.o.onRestoreFailure ? { onFailure: this.o.onRestoreFailure } : {}),
      },
    );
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
    for (const set of this.pullWaiters.values()) for (const wake of [...set.keys()]) wake();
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

  private toItem(r: RawItem): ListenItem {
    // Questions and their answers deduplicate by their original address, including across a move
    // to another holder. Their public clientId need not be unique among the successor's items.
    const reach = (r.kind === 'ask' || r.kind === 'session') && r.meta_json
      ? JSON.parse(r.meta_json) as { replyMode?: 'quiet'; clientId?: string; legacyWaitId?: string; historical?: boolean } : undefined;
    const clientId = reach?.clientId ?? r.client_id;
    const byRef = r.has_body && hasOriginal(r.kind, r.request_id, r.event)
      && (r.body === null || r.body.length > this.limits.bodyMaxChars);
    return {
      id: r.id,
      seq: Number(r.seq),
      target: r.target,
      kind: r.kind,
      expect: reach?.historical ? 'none' : r.expect,
      from: r.from_id,
      summary: r.summary,
      ...(reach?.replyMode ? { replyMode: reach.replyMode } : {}),
      ...(r.topic !== null ? { topic: r.topic } : {}),
      ...(r.urgent !== null ? { urgent: r.urgent === 1 } : {}),
      ...(byRef ? { bodyRef: `li:${r.id}` } : r.body !== null ? { body: r.body } : {}),
      ...(r.child !== null ? { child: r.child } : {}),
      ...(r.event !== null ? { event: r.event } : {}),
      ...(r.request_id !== null ? { requestId: r.request_id } : {}),
      ...(r.kind === 'ask' && (reach?.legacyWaitId || /^li_[0-9a-f]{32}$/.test(r.id)) ? { replyTo: `reply:${r.id}` } : {}),
      ...(r.timer_id !== null ? { timerId: r.timer_id } : {}),
      ...(clientId != null ? { clientId } : {}),
      hop: Number(r.hop),
      createdAt: Number(r.created_at),
      ...(r.delivered_at !== null ? { deliveredAt: Number(r.delivered_at) } : {}),
      state: r.state,
    };
  }

  /** Look up an already-enqueued item by `(target, from, clientId)` for idempotency checks. */
  findByClientId(target: string, from: string, clientId: string): ListenItem | undefined {
    const prior = this.q.iByDedup!.get(target.trim(), from.trim(), clientId) as RawItem | undefined;
    return prior ? this.toItem(prior) : undefined;
  }

  /** Older questions used random wait ids. Only a verified migration records the association here. */
  legacyAskWait(id: string): string | undefined {
    if (!/^li_[0-9a-f]{12}$/.test(id)) return;
    const raw = this.q.iAskMetadata!.get(id) as RawItem | undefined;
    if (raw?.kind === 'ask' && raw.meta_json) return (JSON.parse(raw.meta_json) as { legacyWaitId?: string }).legacyWaitId;
    return;
  }

  /** Only a delivered item is a receipt. A pane line alone just names an unread item. */
  receivedAsk(id: string, metadataOnly = false): ListenItem | undefined {
    const r = (metadataOnly ? this.q.iAskMetadata : this.q.iById)!.get(id) as RawItem | undefined;
    return r?.kind === 'ask' && r.state === 'delivered' && (r.typed_at == null || r.read_at != null) ? this.toItem(r) : undefined;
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

  /** Mark all active listeners for `target` dead (e.g. target session ended/gone) and expire any pending fired timer items for `target`. */
  markTargetDead(target: string, onExpiredTimer?: (timer: ListenTimer) => void): Listener[] {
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
    const expiredTimerIds: string[] = [];
    this.tx(() => {
      const pendingTimers = this.q.iPendingTimersByTarget!.all(target) as { id: string; timer_id: string }[];
      for (const row of pendingTimers) {
        if (this.inFlightItems.has(row.id)) continue;
        const dropped = this.q.iDropPending!.run(row.id);
        if (Number(dropped.changes) > 0) {
          this.q.tSetDeliveryError!.run('session_ended', row.timer_id);
          expiredTimerIds.push(row.timer_id);
        }
      }
      const pendingRules = this.q.iPendingRuleItemsByTarget!.all(target) as { id: string }[];
      for (const row of pendingRules) {
        if (this.inFlightItems.has(row.id)) continue;
        this.q.iDropPending!.run(row.id);
      }
    });
    for (const timerId of expiredTimerIds) {
      const timer = this.getTimer(timerId);
      if (timer) {
        if (onExpiredTimer) {
          try {
            onExpiredTimer(timer);
          } catch (err) {
            this.o.onError?.(err, `markTargetDead:${timer.id}`);
          }
        }
        this.emitTimerChange('expired', timer, now);
      }
    }
    return ended;
  }

  /**
   * Move what waits for `from` to `to` (feature `session.role.handover`, INVARIANTS SI-12): its pending items (not a
   * timer's unless `timers: true`, nor a rule item giving `from` answer standing, whose grant is `from`'s, nor
   * one already being delivered; one `to` sent itself, one from `dropFrom`, or one `to` already has, is dropped), with
   * `listeners: true` its live listeners (a listener a session made for itself is the new target's own; one for a
   * delivery channel `to` already listens on is stopped instead), and with `timers: true` its armed/paused timers
   * (a timer deduplicating against one already on `to` is cancelled instead). Then `to`'s delivery is kicked (unless
   * `kick: false`). Returns the counts.
   */
  retarget(from: string, to: string, o: { listeners?: boolean; timers?: boolean; dropFrom?: readonly string[]; kick?: boolean } = {}): { items: number; listeners: number; timers: number; dropped: number } {
    this.sweepExpired();
    if (!from || !to || from === to) return { items: 0, listeners: 0, timers: 0, dropped: 0 };
    let items = 0;
    let dropped = 0;
    let listeners = 0;
    let timers = 0;
    const now = this.now();
    const ended: Listener[] = [];
    const timerChanges: { action: ListenTimerChangeAction; timer: ListenTimer }[] = [];
    this.tx(() => {
      // Incoming rows retain their original seq, possibly below a drained recipient's old watermark.
      try {
        this.db.prepare(`DELETE FROM listen_meta WHERE key = ? AND NOT EXISTS (
          SELECT 1 FROM listen_items INDEXED BY listen_pending_kind WHERE ${PENDING_QUIET} AND seq <= CAST(listen_meta.value AS INTEGER)
        )`).run(`quiet-hint:${to}`, to);
      } catch { /* Optional metadata must never block a move. */ }
      for (const raw of this.pages(this.q.iMove!, [from], 256)) {
        if (this.inFlightItems.has(raw.id) || (raw.kind === 'timer' && !o.timers)) continue;
        if (raw.kind === 'request' && parseRuleMeta(raw.meta_json)?.standing === 'answer') continue;
        const dup = raw.client_id !== null && raw.client_id !== undefined && this.q.iByDedup!.get(to, raw.from_id, raw.client_id) !== undefined;
        const drop = raw.from_id === to || dup || o.dropFrom?.includes(raw.from_id);
        const selfAsk = raw.kind === 'ask' && this.o.onMoveAsk?.(raw.id, from, drop ? undefined : to) === false;
        if (drop || selfAsk) {
          if (Number(this.q.iDropPending!.run(raw.id).changes ?? 0) > 0) {
            this.noteItem(raw.id);
            dropped++;
          }
          continue;
        }
        if (Number(this.q.iRetarget!.run(to, raw.id).changes ?? 0) > 0) {
          this.noteItem(raw.id);
          items++;
        }
      }
      if (o.timers) {
        const rows = this.q.tByTarget!.all(from) as RawTimer[];
        for (const r of rows) {
          if (r.state !== 'armed' && r.state !== 'paused') continue;
          const t = toTimer(r);
          const madeBy = t.madeBy === `session:${from}` ? `session:${to}` : t.madeBy;
          const clash = t.clientId !== undefined && this.q.tByDedup!.get(to, madeBy, t.clientId) !== undefined;
          if (clash) {
            if (Number(this.q.tCancel!.run(now, t.id).changes ?? 0) > 0) {
              timerChanges.push({ action: 'cancelled', timer: { ...t, state: 'cancelled', cancelledAt: now } });
            }
            continue;
          }
          if (Number(this.q.tRetarget!.run(to, madeBy, t.id).changes ?? 0) > 0) {
            timers++;
            timerChanges.push({ action: 'added', timer: { ...t, target: to, madeBy } });
          }
        }
      }
      if (!o.listeners) return;
      const theirs = this.listenersForTarget(to).filter((l) => l.state === 'active' || l.state === 'stale');
      for (const l of this.listenersForTarget(from).filter((x) => x.state === 'active' || x.state === 'stale')) {
        const madeBy = l.madeBy === `session:${from}` ? `session:${to}` : l.madeBy;
        const clash = theirs.some((t) => t.channel.via === l.channel.via || (l.clientId !== undefined && t.clientId === l.clientId && t.madeBy === madeBy));
        if (clash) {
          this.q.lSetState!.run('stopped', now, l.id);
          ended.push({ ...l, state: 'stopped', stoppedAt: now });
          continue;
        }
        this.q.lRetarget!.run(to, madeBy, l.id);
        listeners++;
      }
    });
    for (const l of ended) this.notifyEnded(l);
    for (const c of timerChanges) this.emitTimerChange(c.action, c.timer, now);
    if (timers > 0 && this.started) this.scheduleNextTimer();
    // `kick: false`: the caller sends more first (a role's card) and kicks `to` itself, so it all goes in one delivery.
    if (o.kick !== false && this.selectNextDelivery(to)) this.triggerDelivery(to);
    this.wakePullers(to);
    return { items, listeners, timers, dropped };
  }

  listListeners(f: { target?: string; includeEnded?: boolean } = {}): { listeners: Listener[]; pendingByTarget: Record<string, number> } {
    this.sweepExpired();
    const rows = (f.target !== undefined ? this.q.lByTarget!.all(f.target) : this.q.lAll!.all()) as RawListener[];
    const listeners = rows
      .map(toListener)
      .filter((l) => f.includeEnded === true || l.state === 'active' || l.state === 'stale');
    const count = f.target !== undefined ? this.pendingCount(f.target) : 0;
    const pendingByTarget = f.target !== undefined ? (count ? { [f.target]: count } : {}) : this.pendingCounts();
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
    restoreEach(
      rows,
      (r) => {
        this.q.lSetState!.run('expired', now, r.id);
        const u: Listener = { ...toListener(r), state: 'expired', stoppedAt: now };
        ended.push(u);
        this.notifyEnded(u);
      },
      {
        kind: 'listener',
        keyOf: (r) => r.id,
        sessionKeyOf: (r) => r.target,
        ...(this.o.log ? { log: this.o.log } : this.o.onError ? { log: (_l, m) => this.o.onError?.(new Error(m), 'sweepExpired') } : {}),
        ...(this.o.onRestoreFailure ? { onFailure: this.o.onRestoreFailure } : {}),
      },
    );
    return ended;
  }

  private listenersForTarget(target: string): Listener[] {
    return (this.q.lByTarget!.all(target) as RawListener[]).map(toListener);
  }

  private mayDeliverDirect(target: string, item: ListenItem): boolean {
    return this.o.mayDeliverDirect ? this.o.mayDeliverDirect(target, item) : false;
  }

  private selectDirectTimerDelivery(target: string): { kind: 'timer'; item: ListenItem; timer: ListenTimer } | undefined {
    if (!this.o.onDeliverTimer) return undefined;
    const pendingTimers = (this.q.iPendingTimers!.all(target, 100) as RawItem[])
      .map((r) => this.toItem(r))
      .filter((i) => !this.inFlightItems.has(i.id));
    for (const item of pendingTimers) {
      const timer = item.timerId ? this.getTimer(item.timerId) : undefined;
      if (!timer) {
        // Orphan timer item whose timer row no longer exists: settle cleanly so it never loops.
        this.q.iDropPending!.run(item.id);
        continue;
      }
      // Refused items are skipped, never returned, so they cannot starve push listeners or pullers.
      if (this.mayDeliverDirect(target, item)) return { kind: 'timer', item, timer };
    }
    return undefined;
  }

  private selectDirectRuleDelivery(target: string): { kind: 'rule'; item: ListenItem; meta: RuleListenItemMeta } | undefined {
    if (!this.o.onDeliverRuleItem) return undefined;
    const pendingRules = (this.q.iPendingRuleItems!.all(target, 100) as RawItem[]).filter((r) => !this.inFlightItems.has(r.id));
    for (const raw of pendingRules) {
      const meta = parseRuleMeta(raw.meta_json);
      if (!meta) continue;
      // A session the predicate refuses (a terminal the host follows) takes every rule item, `answer` or
      // `observe`, the way it takes any item: pulled with `listen.next`, or as a pane line once consented (`RF-17`).
      const item = this.toItem(raw);
      if (this.mayDeliverDirect(target, item)) return { kind: 'rule', item, meta };
    }
    return undefined;
  }

  /** Keyset pages remain valid as a claim or handover removes rows from the result set. */
  private *pages(stmt: StatementSync, args: string[], size: number): Generator<RawItem> {
    let after = 0;
    for (;;) {
      const rows = stmt.all(...args, after, size) as RawItem[];
      yield* rows;
      if (rows.length < size) return;
      after = rows[rows.length - 1]!.seq;
    }
  }

  /** Filter before LIMIT. Never scan a prefix of quiet tells looking for a different kind. */
  private candidates(target: string, source: 'push' | 'typed' | 'pending' | 'interactive' | 'unreadTell', f: ListenFilter = {}): Generator<RawItem> {
    const kinds = f.kinds?.length ? dedupeKinds(f.kinds) : LISTEN_KINDS;
    // Both quiet tells and historical asks still support explicit push. Quiet answers never
    // leave pull-only history through a listener, even one subscribed to several kinds.
    const interactive = source === 'interactive' || (source === 'push' && !kinds.includes('tell') && !kinds.includes('ask'));
    const where = source === 'typed' ? TYPED_UNREAD : source === 'unreadTell' ? UNREAD_TELLS
      : interactive ? INTERACTIVE : "state = 'pending'";
    const args = [target];
    const filters: string[] = [where];
    if (source === 'push' && !interactive) filters.push("(delivery_mode IS NULL OR kind <> 'session')");
    let index = source === 'typed' ? 'listen_items_typed_unread' : source === 'unreadTell' ? 'listen_tell_unread'
      : interactive ? 'listen_interactive' : 'listen_items_target_state';
    if (f.topic !== undefined) {
      filters.push('topic = ?');
      args.push(f.topic);
      if (source === 'unreadTell') index = 'listen_topic';
    }
    if (f.child !== undefined) {
      filters.push('child = ?');
      args.push(f.child);
      if (source === 'pending') index = 'listen_pending_child';
    }
    if (f.waitId !== undefined) {
      // Ask receipts keep their public clientId in metadata across role transfers. Match the
      // exact wait prefix in either layout. An underscore in a wait id is not a wildcard.
      filters.push("kind = 'session' AND instr(COALESCE(client_id, json_extract(meta_json, '$.clientId')), ?) = 1");
      args.push(`wait:${f.waitId}:`);
    }
    if (kinds.length !== LISTEN_KINDS.length && source !== 'unreadTell') {
      filters.push(`kind IN (${kinds.map(() => '?').join(',')})`);
      args.push(...kinds);
      if ((source === 'pending' || source === 'push') && kinds.length === 1 && !f.child) index = 'listen_pending_kind';
    }
    // Only the filter shape varies. Every caller value (including each kind) is a bound parameter.
    const sql = `SELECT ${ITEM_COLUMNS} FROM listen_items INDEXED BY ${index}
      WHERE target = ? AND ${filters.join(' AND ')} AND seq > ? ORDER BY seq LIMIT ?`;
    return this.pages(this.q[sql] ??= this.db.prepare(sql), args, this.limits.maxBatch);
  }

  private selectPushDelivery(target: string): { listener: Listener; batch: ListenItem[] } | undefined {
    if (!this.o.onDeliver) return undefined;
    for (const listener of this.activeListeners(target)) {
      if (!PUSH_CHANNELS.has(listener.channel.via)) continue;
      const batch: ListenItem[] = [];
      for (const raw of this.candidates(target, 'push', { kinds: listener.kinds })) {
        if (this.inFlightItems.has(raw.id)) continue;
        const item = this.toItem(raw);
        // A direct timer/rule delivery must not also go to a generic push listener.
        if (raw.kind === 'timer') {
          if (batch.length || (this.o.onDeliverTimer && this.mayDeliverDirect(target, item))) continue;
          // One at a time for the observed pane's self-wake streak.
          return { listener, batch: [item] };
        }
        if (raw.kind === 'request') {
          const meta = parseRuleMeta(raw.meta_json);
          if (meta && this.mayDeliverDirect(target, item) && (meta.standing === 'answer' || this.o.onDeliverRuleItem)) continue;
        }
        // An answered input must identify exactly one question. Pulls can still claim several by id.
        if (item.kind === 'ask' && batch.length) break;
        batch.push(item);
        if (item.kind === 'ask' || batch.length === this.limits.maxBatch) break;
      }
      if (batch.length) return { listener, batch };
    }
    return undefined;
  }

  /** A matching live pull takes precedence even over urgency. Only the grace between polls is bypassed. */
  private pulling(target: string, kind: ListenKind, item?: ListenItem): boolean {
    for (const f of this.pullWaiters.get(target)?.values() ?? []) {
      if (f.kinds?.length && !f.kinds.includes(kind)) continue;
      if (f.child !== undefined && item && f.child !== item.child) continue;
      if (f.topic !== undefined && (kind !== (f.kinds?.[0] ?? 'tell') || (item && f.topic !== item.topic))) continue;
      return true;
    }
    if (item?.urgent) return false;
    const at = this.lastPulledAt.get(target)?.get(kind);
    return at !== undefined && this.now() - at < this.limits.pullGraceMs;
  }

  listensFor(target: string, kind: ListenKind): boolean {
    return this.activeListeners(target, kind).length > 0 || this.pulling(target, kind);
  }

  private notePull(target: string, f: ListenFilter): void {
    const times = this.lastPulledAt.get(target) ?? new Map<ListenKind, number>();
    const now = this.now();
    const kinds = f.kinds?.length ? f.kinds : f.topic !== undefined ? ['tell' as const] : LISTEN_KINDS;
    for (const k of kinds) times.set(k, now);
    this.lastPulledAt.set(target, times);
  }

  /**
   * The standing item `id` was queued with (RF-24): `owner` only when its producer said so as it queued it
   * (`EnqueueItemInput.standing`); anything else, an unknown item included, is `other`.
   */
  itemStanding(id: string): ItemStanding {
    const r = this.q.iStanding!.get(id) as { standing: string | null } | undefined;
    return r?.standing === 'owner' ? 'owner' : 'other';
  }

  /** The session's hold (`listen.hold`, RF-24), undefined when it is woken. */
  getHold(target: string): ListenHold | undefined {
    const r = this.q.hGet!.get(target) as { target: string; since: number; made_by: string } | undefined;
    return r ? { target: r.target, since: Number(r.since), madeBy: r.made_by } : undefined;
  }

  /**
   * Hold `target`'s addressed items for a pull (`hold: true`), or wake it with them again (`false`, and what waits is
   * delivered now). Durable; the same value again changes nothing. Returns the hold now.
   */
  setHold(target: string, hold: boolean, madeBy: string): ListenHold | undefined {
    if (hold) this.q.hPut!.run(target, this.now(), madeBy);
    else if (Number(this.q.hDel!.run(target).changes ?? 0) > 0 && this.selectNextDelivery(target)) this.triggerDelivery(target);
    return this.getHold(target);
  }

  private selectWakeDelivery(target: string): { kind: 'wake'; batch: ListenItem[] } | undefined {
    if (!this.o.onWake || !this.o.mayWake || target.startsWith('role:')) return undefined;
    if (this.getHold(target)) return undefined;
    const batch: ListenItem[] = [];
    const listening = new Set(this.activeListeners(target).flatMap((l) => l.kinds));
    for (const raw of this.candidates(target, 'interactive')) {
      if (this.inFlightItems.has(raw.id) || !WAKE_KINDS.has(raw.kind) || raw.created_at < this.wakeSince || listening.has(raw.kind)) continue;
      const item = this.toItem(raw);
      if (this.pulling(target, item.kind, item) || !this.o.mayWake(target, item)) continue;
      if (item.kind === 'ask' && batch.length) break;
      batch.push(item);
      if (item.kind === 'ask' || batch.length >= this.limits.maxBatch) break;
    }
    return batch.length ? { kind: 'wake', batch } : undefined;
  }

  private selectNextDelivery(target: string): DeliveryWork | undefined {
    const directTimer = this.selectDirectTimerDelivery(target);
    if (directTimer) return directTimer;
    const directRule = this.selectDirectRuleDelivery(target);
    if (directRule) return directRule;
    const wake = this.selectWakeDelivery(target);
    if (wake) return wake;
    const push = this.selectPushDelivery(target);
    return push ? { kind: 'listener', ...push } : undefined;
  }

  private notifyEnded(l: Listener): void {
    try {
      this.o.onListenerEnded?.(l);
    } catch (err) {
      this.o.onError?.(err, `listenerEnded:${l.id}`);
    }
  }

  private emitTimerChange(action: ListenTimerChangeAction, timer: ListenTimer, ts = this.now()): void {
    if (!this.o.onTimerChange) return;
    try {
      this.o.onTimerChange({
        action,
        timerId: timer.id,
        sessionKey: timer.target,
        timer,
        ts,
      });
    } catch (err) {
      this.o.onError?.(err, `timerChange:${action}:${timer.id}`);
    }
  }

  private emitTimerFiredOnce(timer: ListenTimer, ts = this.now()): void {
    if (this.emittedFiredTimers.has(timer.id)) return;
    this.emittedFiredTimers.add(timer.id);
    if (this.emittedFiredTimers.size > 10_000) {
      const oldest = this.emittedFiredTimers.values().next().value;
      if (oldest !== undefined) this.emittedFiredTimers.delete(oldest);
    }
    this.emitTimerChange('fired', timer, ts);
  }

  private willDeliverTimerInPhase2(target: string, item: ListenItem): boolean {
    if (this.o.onDeliverTimer && this.mayDeliverDirect(target, item)) return true;
    if (this.o.onDeliver && this.activeListeners(target, 'timer').some((l) => PUSH_CHANNELS.has(l.channel.via))) return true;
    return false;
  }

  // ---- Items, queueing, rate/loop guards ----------------------------------

  /**
   * Enforce the same hop, pair loop-guard, and per-sender rate limits used by `enqueue()`
   * for an agent letter targeting `"owner"` (`aio tell owner`, IR-7).
   */
  consumeOwnerTellLimit(input: {
    from: string;
    hop?: number;
  }): { ok: true } | { ok: false; code: 'bad_request' | 'loop_guard' | 'rate_limited'; message: string; retryAt?: number } {
    return this.consumeSendLimit({ ...input, to: 'owner' });
  }

  /**
   * The loop guard and rates of a send that is not queued here (a letter to the owner; a tell or ask to another
   * deployment, RF-25): hops, the pair window `from -> to`, and the sender's per-minute and per-hour rates, as `enqueue`
   * applies them to an item.
   */
  consumeSendLimit(input: {
    from: string;
    to: string;
    hop?: number;
  }): { ok: true } | { ok: false; code: 'bad_request' | 'loop_guard' | 'rate_limited'; message: string; retryAt?: number } {
    this.sweepExpired();
    const from = input.from.trim();
    const to = input.to;
    if (!from) return { ok: false, code: 'bad_request', message: 'from is required' };
    const hop = input.hop ?? 0;
    if (hop > this.limits.maxHops) {
      return {
        ok: false,
        code: 'loop_guard',
        message: `hop count ${hop} exceeds max ${this.limits.maxHops} (stopped to prevent an agent loop)`,
      };
    }

    const pairKey = JSON.stringify(['pair', from, to]);
    const minKey = JSON.stringify(['min', from]);
    const hrKey = JSON.stringify(['hr', from]);

    const exhausted = (
      [
        {
          code: 'loop_guard',
          message: `pair ${from} -> ${to} reached ${this.limits.pairCount} messages in ${Math.round(this.limits.pairWindowMs / 60_000)} min`,
          key: pairKey,
          max: this.limits.pairCount,
          windowMs: this.limits.pairWindowMs,
        },
        { code: 'rate_limited', message: `${from} exceeded ${this.limits.perMinute} messages per minute`, key: minKey, max: this.limits.perMinute, windowMs: 60_000 },
        { code: 'rate_limited', message: `${from} exceeded ${this.limits.perHour} messages per hour`, key: hrKey, max: this.limits.perHour, windowMs: 3_600_000 },
      ] as const
    ).filter((cap) => !this.peekRate(cap.key, cap.max, cap.windowMs));
    if (exhausted.length > 0) {
      const ref = this.rateRefusal(exhausted);
      if (!ref.ok) {
        return {
          ok: false,
          code: ref.code as 'loop_guard' | 'rate_limited',
          message: ref.message,
          ...(ref.retryAt !== undefined ? { retryAt: ref.retryAt } : {}),
        };
      }
    }

    this.tx(() => {
      this.bumpRate(pairKey, this.limits.pairWindowMs);
      this.bumpRate(minKey, 60_000);
      this.bumpRate(hrKey, 3_600_000);
    });
    return { ok: true };
  }

  private noteItem(id: string): void {
    try {
      this.o.onItemDirty?.(id);
    } catch (err) {
      this.o.onError?.(err, `itemChanged:${id}`);
    }
  }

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
    // Internal role cards and routed inputs are bounded prompts. The session.tell producers
    // set agentTell explicitly, including false for an owner's message to a session.
    const systemTell = input.kind === 'tell' && input.skipRateCheck && input.agentTell === undefined;
    const body = !systemTell && hasOriginal(input.kind, input.requestId, input.event)
      ? input.body : input.body?.slice(0, this.limits.bodyMaxChars);
    const hop = input.hop ?? 0;

    // Idempotent duplicate check before bumping any rate counter.
    if (input.ask || input.clientId !== undefined) {
      const prior = (input.ask ? this.q.iById!.get(input.ask.itemId) : this.q.iByDedup!.get(target, from, input.clientId!)) as RawItem | undefined;
      if (prior) {
        return { ok: true, item: this.toItem(prior), duplicate: true, pendingCount: this.pendingCount(target) };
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
      // A refusal names every exhausted cap (the first one sets the code) and says when the last of
      // their windows ends: a retry at that time is not refused by any of them again.
      const exhausted = (
        [
          {
            code: 'loop_guard',
            message: `pair ${from} -> ${target} reached ${this.limits.pairCount} messages in ${Math.round(this.limits.pairWindowMs / 60_000)} min`,
            key: pairKey,
            max: this.limits.pairCount,
            windowMs: this.limits.pairWindowMs,
          },
          { code: 'rate_limited', message: `${from} exceeded ${this.limits.perMinute} messages per minute`, key: minKey, max: this.limits.perMinute, windowMs: 60_000 },
          { code: 'rate_limited', message: `${from} exceeded ${this.limits.perHour} messages per hour`, key: hrKey, max: this.limits.perHour, windowMs: 3_600_000 },
        ] as const
      ).filter((cap) => !this.peekRate(cap.key, cap.max, cap.windowMs));
      if (exhausted.length > 0) return this.rateRefusal(exhausted);
    }

    const now = this.now();
    const id = input.ask?.itemId ?? mintId('li');
    const quietAnswer = input.kind === 'session' && input.replyMode === 'quiet';
    const quiet = quietAnswer || (input.kind === 'tell' && input.expect === 'none' && input.agentTell === true && input.urgent !== true);
    let queueFull = false;
    let refused: Extract<EnqueueItemResult, { ok: false }> | undefined;

    this.tx(() => {
      const dropNeeded = quiet ? 0 : Math.max(0, this.interactiveCount(target) - this.limits.pendingCap + 1);
      if (dropNeeded > 0) {
        const droppable = Number((this.q.iPendingNoticeCount!.get(target) as { n: number }).n);
        if (droppable < dropNeeded) {
          queueFull = true;
          return;
        }
      }
      if (input.ask?.register) {
        const binding = input.ask.register();
        if (!binding.ok) {
          refused = binding;
          return;
        }
      }
      if (dropNeeded > 0) {
        for (let i = 0; i < dropNeeded; i++) {
          const oldest = this.q.iOldestNotice!.get(target) as { id: string } | undefined;
          if (!oldest) break;
          this.q.iDrop!.run(oldest.id);
          this.noteItem(oldest.id);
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
        input.ask ? null : input.clientId ?? null,
        hop,
        now,
        'pending',
        input.ask || input.localSender !== undefined ? JSON.stringify({
          ...(quietAnswer ? { replyMode: input.replyMode } : {}),
          ...(input.ask && input.clientId !== undefined ? { clientId: input.clientId } : {}),
          ...(input.localSender !== undefined ? { localSender: input.localSender } : {}),
        }) : null,
        input.standing === 'owner' ? 'owner' : null,
        input.topic ?? null,
        input.urgent !== undefined ? Number(input.urgent) : null,
        quiet ? 'quiet' : null,
      );
    });

    if (refused) return refused;
    if (queueFull) {
      return {
        ok: false,
        code: 'queue_full',
        message: `${target} already has ${this.limits.pendingCap} pending requests (requests are never dropped automatically)`,
      };
    }

    const item = this.toItem(this.q.iById!.get(id) as RawItem);
    if (item.kind === 'tell' || item.kind === 'ask' || (item.kind === 'session' && item.requestId)) this.noteItem(id);
    const pendingCount = this.pendingCount(target);

    // Kick push delivery FIRST (claims into `inFlightItems` synchronously before any await)
    // so concurrent pullers never claim the same item twice.
    // A parked notice alone must never kick an unrelated wake (including a deferred wake).
    if (!quiet || (!quietAnswer && this.activeListeners(target, 'tell').some((l) => PUSH_CHANNELS.has(l.channel.via)))) this.triggerDelivery(target);
    this.wakePullers(target);

    return { ok: true, item, duplicate: false, pendingCount };
  }

  /**
   * Enqueue a bounded IO rule item (`kind: 'request'`, `skipRateCheck: true`, body up to
   * `ruleBodyMaxChars = 16_384`, deterministic `clientId`, structured `meta_json`).
   * Protected from `pendingCap` notice eviction and excluded from `claimBatch` pullers when
   * `meta.standing === 'answer'` and the target takes rule items as input (not a followed terminal).
   */
  enqueueRuleItem(input: EnqueueRuleItemInput): EnqueueItemResult {
    this.sweepExpired();
    const target = input.target.trim();
    const from = input.from.trim();
    const clientId = input.clientId.trim();
    if (!target || !from || !clientId) {
      return { ok: false, code: 'bad_request', message: 'target, from, and clientId are required' };
    }
    const summary = cleanOneLine(input.summary, this.limits.lineMaxChars);
    if (!summary) return { ok: false, code: 'bad_request', message: 'summary line must not be empty' };
    const body = input.body !== undefined ? input.body.slice(0, this.limits.ruleBodyMaxChars) : undefined;
    const hop = input.hop ?? 0;

    const prior = this.q.iByDedup!.get(target, from, clientId) as RawItem | undefined;
    if (prior) {
      return { ok: true, item: this.toItem(prior), duplicate: true, pendingCount: this.pendingCount(target) };
    }

    const now = this.now();
    const id = mintId('li');
    const metaJson = JSON.stringify(input.meta);
    let queueFull = false;

    this.tx(() => {
      const count = this.interactiveCount(target);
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
          this.noteItem(oldest.id);
        }
      }
      this.q.iInsert!.run(
        id,
        target,
        'request',
        input.expect,
        from,
        summary,
        body ?? null,
        null,
        null,
        input.requestId ?? null,
        null,
        clientId,
        hop,
        now,
        'pending',
        metaJson,
        null, null, null, null,
      );
    });

    if (queueFull) {
      return {
        ok: false,
        code: 'queue_full',
        message: `${target} already has ${this.limits.pendingCap} pending requests (requests are never dropped automatically)`,
      };
    }

    const item = this.toItem(this.q.iById!.get(id) as RawItem);
    const pendingCount = this.pendingCount(target);

    if (this.selectNextDelivery(target)) {
      this.triggerDelivery(target);
    }
    if (input.meta.standing !== 'answer' || !this.mayDeliverDirect(target, item)) {
      this.wakePullers(target);
    }

    return { ok: true, item, duplicate: false, pendingCount };
  }

  /** Drop a pending listen item if it has not been delivered or claimed in-flight. */
  dropPendingItem(itemId: string): boolean {
    if (this.inFlightItems.has(itemId)) return false;
    const dropped = Number(this.q.iDropPending!.run(itemId).changes ?? 0) > 0;
    if (dropped) this.noteItem(itemId);
    return dropped;
  }

  /** Snapshot only the two ends of the pending range. The caller commits the hint on admission. */
  quietHint(target: string, ids: readonly string[]): (() => void) | undefined {
    const batch = JSON.stringify(ids);
    // session.tell producers set localSender (true or false). Exclude internal role cards and
    // routed chat held as tells. An explicit input listener may also take quiet items directly.
    // Drive point lookups from the bounded batch. IN can instead scan the target's entire queue.
    const eligible = this.db.prepare(`SELECT COUNT(*) FROM json_each(?) AS batch
      CROSS JOIN listen_items AS i ON i.id = batch.value
      WHERE target = ? AND state = 'pending'
        AND kind = 'tell' AND expect = 'none' AND json_type(meta_json, '$.localSender') IS NOT NULL
      HAVING COUNT(*) = ? AND MAX(delivery_mode IS NULL) = 1`).get(batch, target, ids.length);
    if (!eligible) return;
    const key = `quiet-hint:${target}`;
    const edge = (order: 'ASC' | 'DESC') => (this.db.prepare(`SELECT seq FROM listen_items INDEXED BY listen_pending_kind
      WHERE ${PENDING_QUIET} AND id NOT IN (SELECT value FROM json_each(?))
      ORDER BY seq ${order} LIMIT 1`).get(target, batch) as { seq: number } | undefined)?.seq;
    const oldest = edge('ASC');
    if (oldest === undefined) return;
    const prior = this.db.prepare('SELECT value FROM listen_meta WHERE key = ?').get(key);
    if (prior && oldest <= Number(prior.value)) return;
    const newest = edge('DESC')!;
    return () => {
      try {
        this.db.prepare('INSERT OR REPLACE INTO listen_meta (key, value) VALUES (?, ?)').run(key, String(newest));
      } catch { /* A missed watermark may repeat a hint, but cannot undo delivery. */ }
    };
  }

  delivery(id: string): { state: RawItem['state']; mode: RawItem['delivery_mode'] } | undefined {
    return this.q.iDelivery!.get(id) as { state: RawItem['state']; mode: RawItem['delivery_mode'] } | undefined;
  }

  pendingCount(target: string): number {
    return Number((this.q.iPendingCount!.get(target) as { n: number } | undefined)?.n ?? 0);
  }

  private interactiveCount(target: string): number {
    return Number((this.q.iInteractiveCount!.get(target) as { n: number }).n);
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
   * untouched (`WHERE state = 'pending'`). For any transitioned `kind === 'timer'` item, also
   * records `listen_timers.delivered_at` and increments the self-wake streak when self-set.
   * Returns how many rows transitioned.
   */
  markDelivered(itemIds: readonly string[], at = this.now(), enforceLimit = false, mode?: 'wake' | 'listen'): number {
    if (!itemIds.length) return 0;
    let changed = 0;
    this.tx(() => {
      for (const id of itemIds) {
        const rawItem = this.q.iById!.get(id) as RawItem | undefined;
        let selfTimerTarget: string | undefined;
        let timerId: string | undefined;
        if (rawItem?.state === 'pending' && rawItem.kind === 'timer' && rawItem.timer_id) {
          timerId = rawItem.timer_id;
          const rawTimer = this.q.tGet!.get(rawItem.timer_id) as RawTimer | undefined;
          if (rawTimer && rawTimer.made_by === `session:${rawTimer.target}`) {
            selfTimerTarget = rawTimer.target;
            if (enforceLimit && this.limits.maxConsecutiveSelfWakes > 0) {
              const cur = toStreak(rawTimer.target, this.q.sGet!.get(rawTimer.target) as RawStreak | undefined);
              if (cur.count >= this.limits.maxConsecutiveSelfWakes) {
                throw new SelfWakeLimitError(rawTimer.target, cur.count, this.limits.maxConsecutiveSelfWakes);
              }
            }
          }
        }
        const res = this.q.iMarkDelivered!.run(at, mode ?? null, id);
        if (Number(res.changes) > 0) {
          this.noteItem(id);
          changed += Number(res.changes);
          if (timerId !== undefined) {
            this.q.tMarkDelivered!.run(at, timerId);
          }
          if (selfTimerTarget !== undefined) {
            this.bumpStreakInTx(selfTimerTarget, at, false);
          }
        }
      }
    });
    return changed;
  }

  /**
   * Atomically mark a single direct-timer item delivered, stamp `listen_timers.delivered_at`,
   * and (when `isSelf`) increment `listen_wake_streaks.count` inside a nested `SAVEPOINT`.
   * When `enforceLimit` is true and `streak.count >= maxConsecutiveSelfWakes`, throws
   * `SelfWakeLimitError` so an enclosing `Hub.batch` rolls back `input.admitted`.
   */
  private markTimerDelivered(
    itemId: string,
    timerId: string,
    target: string,
    isSelf: boolean,
    enforceLimit: boolean,
    at = this.now(),
  ): number {
    let changed = 0;
    this.tx(() => {
      if (isSelf && enforceLimit && this.limits.maxConsecutiveSelfWakes > 0) {
        const cur = toStreak(target, this.q.sGet!.get(target) as RawStreak | undefined);
        if (cur.count >= this.limits.maxConsecutiveSelfWakes) {
          throw new SelfWakeLimitError(target, cur.count, this.limits.maxConsecutiveSelfWakes);
        }
      }
      const res = this.q.iMarkDelivered!.run(at, 'wake', itemId);
      this.q.tMarkDelivered!.run(at, timerId);
      changed = Number(res.changes);
      if (changed > 0 && isSelf) {
        this.bumpStreakInTx(target, at, false);
      }
    });
    return changed;
  }

  /** Settle a pending timer item as `'dropped'` and record `delivery_error` on its timer row atomically. */
  settleTimerDropped(itemId: string, timerId: string, reason: string): void {
    const now = this.now();
    let changed = false;
    this.tx(() => {
      const itemRes = this.q.iDropPending!.run(itemId);
      const timerRes = this.q.tSetDeliveryError!.run(reason, timerId);
      changed = Number(itemRes.changes) > 0 || Number(timerRes.changes) > 0;
    });
    if (changed) {
      const timer = this.getTimer(timerId);
      if (timer) this.emitTimerChange('expired', timer, now);
    }
  }

  /**
   * Record a post-admission wake start failure (e.g. `start_failed` / `input.rejected`) on the
   * timer row idempotently: records `delivery_error`, clears `delivered_at`, and marks the
   * corresponding `listen_items` row `'dropped'`. Returns `true` iff this call recorded the failure.
   */
  recordTimerStartFailure(timerId: string, reason: string): boolean {
    const now = this.now();
    let recorded = false;
    this.tx(() => {
      const res = this.q.tRecordStartFailure!.run(reason, timerId);
      if (Number(res.changes) > 0) {
        this.q.iDropByTimer!.run(timerId);
        recorded = true;
      }
    });
    if (recorded) {
      const timer = this.getTimer(timerId);
      if (timer) this.emitTimerChange('expired', timer, now);
    }
    return recorded;
  }

  /** Read only a page of metadata. No body, request, poll registration, read marker or wake. */
  summary({ target, topic, cursor, latest, limit = latest ? 12 : LISTEN_SUMMARY_MAX }: ListenSummaryRequest): ListenSummaryResult {
    const size = Math.min(LISTEN_SUMMARY_MAX, Math.max(1, limit));
    const bound = latest ? Number(cursor?.slice(1) ?? Number.MAX_SAFE_INTEGER + 1) : Number(cursor ?? 0);
    const query = topic === undefined
      ? (latest ? this.q.iLatest : this.q.iSummary)
      : (latest ? this.q.iLatestTopic : this.q.iSummaryTopic);
    const range = topic === undefined ? [target, bound] : [target, topic, bound];
    const rows = query!.all(...range, ...range, size + 1) as RawItem[];
    const subjects: ListenSummaryResult['subjects'] = latest ? [] : undefined;
    const hasMore = rows.length > size;
    if (hasMore) rows.pop();
    const groups = new Map<string, ListenSummaryResult['groups'][number]>();
    for (const r of rows) {
      const reply = r.request_id === null ? {} : { requestId: r.request_id };
      const key = r.request_id !== null ? 'reply:' + r.request_id : r.topic === null ? 'from:' + r.from_id : 'topic:' + r.topic;
      const sample = {
        id: r.id,
        from: r.from_id,
        summary: r.summary,
        createdAt: r.created_at,
        ...(r.urgent !== null ? { urgent: r.urgent === 1 } : {}),
      };
      subjects?.push({ ...sample, ...reply, ...(r.topic === null ? {} : { topic: r.topic }) });
      let group = groups.get(key);
      if (!group) {
        group = {
          ...reply,
          ...(r.topic === null ? {} : { topic: r.topic }),
          ...(r.topic === null || r.request_id !== null ? { from: r.from_id } : {}),
          ids: [], count: 0, sample,
        };
        groups.set(key, group);
      }
      group.ids.push(r.id);
      group.count++;
      // Prefer the most recent urgent sample if the session is holding one for a pull.
      if (latest ? !group.sample.urgent && sample.urgent : !group.sample.urgent || sample.urgent) group.sample = sample;
    }
    const last = rows.at(-1);
    const nextCursor = latest ? (hasMore && last ? 'b' + last.seq : undefined) : last ? String(last.seq) : cursor;
    return { ...(subjects ? { subjects } : {}), target, groups: [...groups.values()], count: rows.length, hasMore, ...(nextCursor !== undefined ? { nextCursor } : {}) };
  }

  private claimable(raw: RawItem): boolean {
    if (this.inFlightItems.has(raw.id)) return false;
    // A hosted rule with answer standing belongs to its direct admission, never a batch pull.
    return raw.kind !== 'request' || parseRuleMeta(raw.meta_json)?.standing !== 'answer' || !this.mayDeliverDirect(raw.target, this.toItem(raw));
  }

  /**
   * Claim one page transactionally. A plain pull still drains unread pane lines first. A tell-only
   * pull follows the original sequence across pending (quiet or interactive) and typed notices.
   */
  claimBatch(target: string, maxBatch = this.limits.maxBatch, kinds?: readonly ListenKind[], child?: string, topic?: string, waitId?: string): { items: ListenItem[]; remaining: number } {
    const cap = Math.min(Math.max(1, maxBatch), this.limits.maxBatch);
    const now = this.now();
    const items: ListenItem[] = [];
    const claimedTimers: ListenItem[] = [];
    const f = { kinds, child, topic, waitId };
    const tells = kinds?.length ? kinds.length === 1 && kinds[0] === 'tell' : topic !== undefined;
    this.tx(() => {
      for (const source of tells ? ['unreadTell'] as const : ['typed', 'pending'] as const) {
        for (const raw of this.candidates(target, source, f)) {
          if (raw.state === 'delivered') {
            // A pane line pointed at this body. Keep its original delivery time and method.
            this.q.iMarkRead!.run(now, raw.id);
            if (raw.kind === 'ask') this.noteItem(raw.id);
            items.push(this.toItem(raw));
          } else if (this.claimable(raw) && Number(this.q.iClaim!.run(now, now, raw.id).changes) > 0) {
            const claimed = { ...this.toItem(raw), state: 'delivered' as const, deliveredAt: now };
            items.push(claimed);
            this.noteItem(raw.id);
            if (raw.kind === 'timer') claimedTimers.push(claimed);
          }
          if (items.length === cap) return;
        }
      }
    });
    this.emitClaimedTimers(claimedTimers, now);
    return { items, remaining: this.pendingCount(target) };
  }

  private emitClaimedTimers(claimed: readonly ListenItem[], now: number): void {
    for (const item of claimed) {
      if (item.kind === 'timer' && item.timerId) {
        const timer = this.getTimer(item.timerId);
        if (timer) this.emitTimerFiredOnce(timer, now);
      }
    }
  }

  /**
   * Record that `itemIds` (already delivered) reached their session as a pane line, which carries no
   * body: until the session reads them (`readItem`, `listen.next`) they stay unread.
   */
  markTyped(itemIds: readonly string[], at = this.now()): void {
    this.tx(() => {
      for (const id of itemIds) this.q.iMarkTyped!.run(at, id);
    });
  }

  /**
   * One item sent to `target`, by id, with its body or original id, marked read; a pending one (not being
   * delivered right now) is claimed as `listen.next` would. Undefined when `target` has no such
   * item or it was dropped.
   */
  readItem(target: string, id: string): ListenItem | undefined {
    const now = this.now();
    let item: ListenItem | undefined;
    let claimed = false;
    this.tx(() => {
      const raw = this.q.iById!.get(id) as RawItem | undefined;
      if (!raw || raw.target !== target || raw.state === 'dropped') return;
      item = this.toItem(raw);
      claimed = raw.state === 'pending' && !this.inFlightItems.has(id) && Number(this.q.iClaim!.run(now, now, id).changes) > 0;
      if (claimed) item = { ...item, state: 'delivered', deliveredAt: now };
      else {
        this.q.iMarkRead!.run(now, id);
        if (raw.kind === 'ask' && raw.typed_at != null && raw.read_at == null) this.noteItem(id);
      }
    });
    if (claimed) {
      this.noteItem(id);
      this.emitClaimedTimers([item!], now);
    }
    return item;
  }

  /**
   * Pull or long-poll for the next batch of pending items (`listen.next` / `aio listen --once`).
   * If `signal` aborts before items arrive, nothing is claimed and items remain pending.
   */
  async next(
    target: string,
    o: PullOptions = {},
    signal?: AbortSignal,
  ): Promise<ListenNextResult> {
    try {
      return await this.pull(target, o, signal);
    } finally {
      // A long poll that ends is a pull too: the grace (RF-24) counts from its end.
      this.notePull(target, o);
    }
  }

  private async pull(
    target: string,
    o: PullOptions,
    signal?: AbortSignal,
  ): Promise<ListenNextResult> {
    if (signal?.aborted) {
      return { target, items: [], remaining: this.pendingCount(target) };
    }
    this.sweepExpired();
    this.q.lTouchPoll!.run(this.now(), target);
    this.notePull(target, o);
    const maxBatch = Math.min(Math.max(1, o.maxBatch ?? this.limits.maxBatch), this.limits.maxBatch);
    const waitMs = Math.min(Math.max(0, o.waitMs ?? 0), this.limits.maxWaitMs);

    const first = this.claimBatch(target, maxBatch, o.kinds, o.child, o.topic, o.waitId);
    if (first.items.length > 0 || waitMs <= 0 || this.stopped || signal?.aborted) {
      return { target, items: first.items, remaining: first.remaining, ...(first.items.length === 0 && waitMs > 0 ? { timedOut: true } : {}) };
    }

    const deadline = this.now() + waitMs;
    while (!this.stopped && !signal?.aborted) {
      const remainingMs = deadline - this.now();
      if (remainingMs <= 0) break;
      const set = this.pullWaiters.get(target) ?? new Map<() => void, ListenFilter>();
      this.pullWaiters.set(target, set);
      let done!: () => void;
      await new Promise<void>((resolve) => {
        done = () => {
          clearTimeout(t);
          signal?.removeEventListener('abort', done);
          resolve();
        };
        const t = setTimeout(done, remainingMs);
        t.unref?.();
        set.set(done, o);
        signal?.addEventListener('abort', done, { once: true });
      });
      // A different kind can signal us too. Keep the matching pull registered until this
      // continuation runs, so an urgent item arriving in the same tick still goes to the poll.
      set.delete(done);
      if (!set.size) this.pullWaiters.delete(target);
      if (signal?.aborted || this.stopped) {
        // Disconnect leaves items pending (never claims after abort).
        return { target, items: [], remaining: this.pendingCount(target) };
      }
      const claimed = this.claimBatch(target, maxBatch, o.kinds, o.child, o.topic, o.waitId);
      if (claimed.items.length > 0) {
        return { target, items: claimed.items, remaining: claimed.remaining };
      }
    }

    return { target, items: [], remaining: this.pendingCount(target), timedOut: true };
  }

  /**
   * Kick serialized push delivery (and direct hosted timer delivery) for `target`. Guarantees at
   * most one active delivery at a time per target session; items arriving mid-delivery are drained
   * after the active one finishes.
   */
  triggerDelivery(target: string): void {
    if (!this.started || this.stopped || (!this.o.onDeliver && !this.o.onDeliverTimer && !this.o.onDeliverRuleItem && !this.o.onWake)) return;
    if (this.inFlight.has(target)) {
      this.pendingRedeliver.add(target);
      return;
    }
    const first = this.selectNextDelivery(target);
    if (!first) return;

    this.inFlight.add(target);
    // Reserve the first batch's item IDs synchronously before returning so concurrent pullers cannot claim them.
    if (first.kind === 'timer' || first.kind === 'rule') {
      this.inFlightItems.add(first.item.id);
    } else {
      for (const item of first.batch) this.inFlightItems.add(item.id);
    }
    const run = this.runDeliveryLoop(target, first).finally(() => {
      this.inFlight.delete(target);
      this.activeDeliveries.delete(target);
    });
    this.activeDeliveries.set(target, run);
  }

  private async runDeliveryLoop(target: string, initial: DeliveryWork): Promise<void> {
    let current: DeliveryWork | undefined = initial;
    let firstPass = true;
    while (!this.stopped && current) {
      this.pendingRedeliver.delete(target);
      if (current.kind === 'timer') {
        const { item, timer } = current;
        if (!firstPass) this.inFlightItems.add(item.id);
        firstPass = false;

        const isSelf = timer.madeBy === `session:${target}`;
        // Phase 2 pre-check: enforce self-wake cap even if multiple pre-armed timers fired in Phase 1.
        if (isSelf && this.limits.maxConsecutiveSelfWakes > 0 && this.getStreak(target).count >= this.limits.maxConsecutiveSelfWakes) {
          try {
            this.tripSelfWakeLimit(target, timer.id, item.id);
          } finally {
            this.inFlightItems.delete(item.id);
          }
          current = this.selectNextDelivery(target);
          continue;
        }

        let outcome: TimerDeliveryOutcome = 'deferred';
        try {
          outcome = await this.o.onDeliverTimer!(item, timer, () => this.markTimerDelivered(item.id, timer.id, target, isSelf, true));
        } catch (err) {
          if (err instanceof SelfWakeLimitError) {
            outcome = { paused: 'self_wake_limit' };
          } else {
            this.o.onError?.(err, `deliverTimer:${target}:${timer.id}`);
            outcome = 'deferred';
          }
        }

        try {
          if (outcome === 'delivered') {
            // Conditional no-op when `decided` already committed; also closes Crash Point E duplicates.
            this.markTimerDelivered(item.id, timer.id, target, isSelf, false);
            const latest = this.getTimer(timer.id);
            if (latest) this.emitTimerFiredOnce(latest, latest.deliveredAt ?? this.now());
          } else if (typeof outcome === 'object' && 'settled' in outcome) {
            this.settleTimerDropped(item.id, timer.id, outcome.reason);
          } else if (typeof outcome === 'object' && 'paused' in outcome) {
            this.tripSelfWakeLimit(target, timer.id, item.id);
          }
        } finally {
          this.inFlightItems.delete(item.id);
        }

        if (outcome === 'deferred') {
          this.wakePullers(target);
          return;
        }

        current = this.selectNextDelivery(target);
        continue;
      }

      if (current.kind === 'rule') {
        const { item, meta } = current;
        if (!firstPass) this.inFlightItems.add(item.id);
        firstPass = false;

        let outcome: PushDeliveryOutcome = 'deferred';
        try {
          outcome = await this.o.onDeliverRuleItem!(item, meta, () => {
            this.markDelivered([item.id], this.now(), false);
          });
        } catch (err) {
          this.o.onError?.(err, `deliverRule:${target}:${meta.ruleId}`);
          outcome = 'deferred';
        }

        try {
          if (outcome === 'delivered') {
            // Conditional no-op when `decided` already committed `listen_items.state = 'delivered'`.
            this.markDelivered([item.id], this.now(), false);
          } else if (outcome === 'dead') {
            this.q.iDropPending!.run(item.id);
          }
        } finally {
          this.inFlightItems.delete(item.id);
        }

        if (outcome === 'deferred') {
          if (meta.standing !== 'answer') this.wakePullers(target);
          return;
        }

        current = this.selectNextDelivery(target);
        continue;
      }

      if (current.kind === 'wake') {
        const { batch } = current;
        if (!firstPass) for (const item of batch) this.inFlightItems.add(item.id);
        firstPass = false;
        const ids = batch.map((i) => i.id);
        let outcome: PushDeliveryOutcome = 'deferred';
        try {
          outcome = await this.o.onWake!(target, batch, (some) => this.markDelivered(some ?? ids, this.now(), true, 'wake'));
        } catch (err) {
          this.o.onError?.(err, `wake:${target}`);
          outcome = 'deferred';
        }
        try {
          // Conditional no-op when the admission already committed the items' delivery.
          if (outcome === 'delivered') this.markDelivered(ids, this.now(), false, 'wake');
        } finally {
          for (const item of batch) this.inFlightItems.delete(item.id);
        }
        if (outcome !== 'delivered') {
          // Left pending: a pull takes them, or a later idle event or sweep tries again.
          this.wakePullers(target);
          return;
        }
        current = this.selectNextDelivery(target);
        continue;
      }

      const { listener, batch } = current;
      if (!firstPass) {
        for (const item of batch) this.inFlightItems.add(item.id);
      }
      firstPass = false;

      // Phase 2 pre-check for observed-target timer items delivered through a pane-typing listener.
      const singleTimerItem = batch.length === 1 && batch[0]!.kind === 'timer' && batch[0]!.timerId ? batch[0]! : undefined;
      const singleTimer = singleTimerItem?.timerId ? this.getTimer(singleTimerItem.timerId) : undefined;
      const isSelfObservedTimer = singleTimer !== undefined && singleTimer.madeBy === `session:${target}`;
      if (isSelfObservedTimer && this.limits.maxConsecutiveSelfWakes > 0 && this.getStreak(target).count >= this.limits.maxConsecutiveSelfWakes) {
        try {
          this.tripSelfWakeLimit(target, singleTimer.id, singleTimerItem!.id);
        } finally {
          for (const item of batch) this.inFlightItems.delete(item.id);
        }
        current = this.selectNextDelivery(target);
        continue;
      }

      let outcome: PushDeliveryOutcome | 'paused_limit' = 'deferred';
      const batchIds = batch.map((item) => item.id);
      try {
        outcome = await this.o.onDeliver!(listener, batch, (ids) => this.markDelivered(ids ?? batchIds, this.now(), true, 'listen'));
      } catch (err) {
        if (err instanceof SelfWakeLimitError) {
          outcome = 'paused_limit';
        } else {
          this.o.onError?.(err, `deliver:${target}`);
          outcome = 'deferred';
        }
      }

      try {
        if (outcome === 'delivered') {
          // Conditional no-op when `onDeliver` already marked items delivered atomically (`WHERE state = 'pending'`).
          this.markDelivered(batchIds, this.now(), false, 'listen');
          for (const item of batch) {
            if (item.kind === 'timer' && item.timerId) {
              const latest = this.getTimer(item.timerId);
              if (latest) this.emitTimerFiredOnce(latest, latest.deliveredAt ?? this.now());
            }
          }
        } else if (outcome === 'paused_limit') {
          this.tripSelfWakeLimit(target, singleTimer?.id, singleTimerItem?.id);
        } else if (outcome === 'dead') {
          const now = this.now();
          this.q.lSetState!.run('dead', now, listener.id);
          this.notifyEnded({ ...listener, state: 'dead', stoppedAt: now });
        }
      } finally {
        for (const item of batch) this.inFlightItems.delete(item.id);
      }

      if (outcome !== 'delivered' && outcome !== 'paused_limit') {
        // 'deferred' or 'dead': items stay pending (if deferred, pullers can claim them or a later idle event retries).
        if (outcome === 'deferred') this.wakePullers(target);
        return;
      }

      current = this.selectNextDelivery(target);
    }
  }

  private wakePullers(target: string): void {
    const set = this.pullWaiters.get(target);
    if (!set) return;
    for (const wake of [...set.keys()]) wake();
  }

  // ---- Durable follow-up timers & self-wake streak accounting -------------

  getStreak(target: string): WakeStreak {
    return toStreak(target, this.q.sGet!.get(target) as RawStreak | undefined);
  }

  resetStreak(target: string): void {
    this.q.sReset!.run(target);
  }

  countActiveTimers(target: string, madeBy?: string): number {
    if (madeBy !== undefined) {
      return Number((this.q.tArmedCountByMaker!.get(target, madeBy) as { n: number }).n);
    }
    return Number((this.q.tArmedCount!.get(target) as { n: number }).n);
  }

  private bumpStreakInTx(target: string, at: number, enforceLimit: boolean): number {
    const cur = toStreak(target, this.q.sGet!.get(target) as RawStreak | undefined);
    if (enforceLimit && this.limits.maxConsecutiveSelfWakes > 0 && cur.count >= this.limits.maxConsecutiveSelfWakes) {
      throw new SelfWakeLimitError(target, cur.count, this.limits.maxConsecutiveSelfWakes);
    }
    const next = cur.count + 1;
    this.q.sUpsert!.run(target, next, at, cur.trippedAt ?? null, cur.pausedByLimit ? 1 : 0);
    return next;
  }

  /**
   * Atomically assert `streak.count < maxConsecutiveSelfWakes` and increment `count` inside an
   * active SQLite transaction (e.g. `ScheduleDispatcher`'s `CommandHooks.decided`). Throws
   * `SelfWakeLimitError` if the cap is already reached so `Hub.batch` rolls back `input.admitted`.
   */
  incrementSelfWakeStreakInTx(target: string, at = this.now()): number {
    let next = 0;
    this.tx(() => {
      next = this.bumpStreakInTx(target, at, true);
    });
    return next;
  }

  /**
   * Record one consecutive self-wake for `target` (used for agent self-turn schedules).
   * If already at `maxConsecutiveSelfWakes`, trips the circuit-breaker and pauses remaining
   * armed self-set timers for `target`.
   */
  recordSelfWake(
    target: string,
    at = this.now(),
  ): { ok: true; count: number } | { ok: false; count: number; max: number; pausedCount: number; trippedAt: number } {
    if (this.limits.maxConsecutiveSelfWakes > 0 && this.getStreak(target).count >= this.limits.maxConsecutiveSelfWakes) {
      const tripped = this.tripSelfWakeLimit(target);
      return {
        ok: false,
        count: tripped.count,
        max: this.limits.maxConsecutiveSelfWakes,
        pausedCount: tripped.pausedCount,
        trippedAt: tripped.trippedAt,
      };
    }
    const count = this.incrementSelfWakeStreakInTx(target, at);
    return { ok: true, count };
  }

  /**
   * Trip the consecutive self-wake circuit-breaker for `target`: optionally drops `pendingItemId`
   * and pauses `triggerTimerId`, pauses all remaining `'armed'` self-set timers for `target`,
   * records `paused_by_limit = 1` + `tripped_at` in `listen_wake_streaks`, and invokes
   * `onSelfWakeLimit` once per trip.
   */
  tripSelfWakeLimit(
    target: string,
    triggerTimerId?: string,
    pendingItemId?: string,
  ): { count: number; pausedCount: number; trippedAt: number; newlyTripped: boolean } {
    const now = this.now();
    let count = 0;
    let pausedCount = 0;
    let trippedAt = now;
    let newlyTripped = false;
    const pausedIds = new Set<string>();
    this.tx(() => {
      const cur = toStreak(target, this.q.sGet!.get(target) as RawStreak | undefined);
      count = cur.count;
      const alreadyTripped = cur.pausedByLimit && cur.trippedAt !== undefined;
      trippedAt = alreadyTripped ? cur.trippedAt! : now;
      newlyTripped = !alreadyTripped;

      if (pendingItemId !== undefined) {
        this.q.iDropPendingForPause!.run(pendingItemId);
      }
      if (triggerTimerId !== undefined) {
        const ch = Number(this.q.tPauseForLimit!.run(now, 'self_wake_limit', triggerTimerId).changes);
        if (ch > 0) {
          pausedCount += ch;
          pausedIds.add(triggerTimerId);
        }
      }
      // Pause ALL excess pending `'fired'` self-set timer items for `target` in the same transaction
      // so simultaneous pre-armed batches report an exact `pausedCount` in the single WN-9 notice.
      const pendingSelf = this.q.iPendingSelfTimers!.all(target, `session:${target}`) as { item_id: string; timer_id: string }[];
      for (const row of pendingSelf) {
        this.q.iDropPendingForPause!.run(row.item_id);
        const ch = Number(this.q.tPauseForLimit!.run(now, 'self_wake_limit', row.timer_id).changes);
        if (ch > 0) {
          pausedCount += ch;
          pausedIds.add(row.timer_id);
        }
      }
      const armedSelf = this.q.tArmedSelfByTarget!.all(target, `session:${target}`) as { id: string }[];
      if (armedSelf.length > 0) {
        const ch = Number(this.q.tPauseSelfByTarget!.run(now, 'self_wake_limit', target, `session:${target}`).changes);
        pausedCount += ch;
        if (ch > 0) {
          for (const row of armedSelf) pausedIds.add(row.id);
        }
      }
      this.q.sUpsert!.run(target, cur.count, cur.lastWakeAt || now, trippedAt, 1);
    });
    if (this.started) this.scheduleNextTimer();
    for (const id of pausedIds) {
      this.emittedFiredTimers.delete(id);
      const t = this.getTimer(id);
      if (t) this.emitTimerChange('paused', t, now);
    }
    if (newlyTripped) {
      try {
        this.o.onSelfWakeLimit?.(target, count, pausedCount, trippedAt);
      } catch (err) {
        this.o.onError?.(err, `selfWakeLimit:${target}`);
      }
    }
    return { count, pausedCount, trippedAt, newlyTripped };
  }

  pauseSelfTimersForTarget(target: string, reason: TimerPauseReason = 'self_wake_limit'): number {
    const now = this.now();
    let pausedIds: string[] = [];
    this.tx(() => {
      const armedSelf = this.q.tArmedSelfByTarget!.all(target, `session:${target}`) as { id: string }[];
      if (armedSelf.length > 0) {
        const res = this.q.tPauseSelfByTarget!.run(now, reason, target, `session:${target}`);
        if (Number(res.changes) > 0) pausedIds = armedSelf.map((r) => r.id);
      }
    });
    if (pausedIds.length > 0 && this.started) this.scheduleNextTimer();
    for (const id of pausedIds) {
      this.emittedFiredTimers.delete(id);
      const t = this.getTimer(id);
      if (t) this.emitTimerChange('paused', t, now);
    }
    return pausedIds.length;
  }

  addTimer(o: {
    target: string;
    delayMs?: number;
    fireAt?: number;
    note: string;
    madeBy: string;
    clientId?: string;
    /** Kernel-computed wake standing captured at arm time (`owner`, `self`, or `other`). */
    wakeStanding?: WakeStandingKind;
    /** Session open profile captured at arm time (for `self` / `other` standing). */
    wakeProfile?: string;
    /** Owner and host callers bypass `minTimerDelayMs` (allowing short or immediate 0 ms timers). */
    bypassMinDelay?: boolean;
  }):
    | { ok: true; timer: ListenTimer }
    | { ok: false; code: 'bad_request' | 'limit' | 'self_wake_limit'; message: string; detail?: Record<string, unknown> } {
    const target = o.target.trim();
    const note = cleanOneLine(o.note, this.limits.timerNoteMaxChars);
    if (!target || !note) return { ok: false, code: 'bad_request', message: 'target and note are required' };
    // P0-8: deduplicate by (target, madeBy, clientId) BEFORE checking minDelay, streak, or quota.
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
    const isAgentCaller = o.madeBy.startsWith('session:');
    if (isAgentCaller && !o.bypassMinDelay && this.limits.minTimerDelayMs > 0) {
      const delayMs = fireAt - now;
      if (delayMs < this.limits.minTimerDelayMs) {
        const minSec = Math.round(this.limits.minTimerDelayMs / 1000);
        const gotSec = Math.max(0, Math.round(delayMs / 1000));
        return {
          ok: false,
          code: 'bad_request',
          detail: { minDelayMs: this.limits.minTimerDelayMs },
          message: `timer delay must be at least ${minSec}s (got ${gotSec}s); wait longer before checking again`,
        };
      }
    }
    const isSelf = o.madeBy === `session:${target}`;
    if (isSelf && this.limits.maxConsecutiveSelfWakes > 0) {
      const streak = this.getStreak(target);
      if (streak.count >= this.limits.maxConsecutiveSelfWakes) {
        return {
          ok: false,
          code: 'self_wake_limit',
          message: `${target} reached ${streak.count}/${this.limits.maxConsecutiveSelfWakes} consecutive self-wakes without human or external-channel input; stop re-arming timers and wait for a person or outside event`,
        };
      }
    }
    const armedCount = Number((this.q.tArmedCount!.get(target) as { n: number }).n);
    if (armedCount >= this.limits.maxTimersPerTarget) {
      return { ok: false, code: 'limit', message: `${target} already has ${armedCount} active timers (at most ${this.limits.maxTimersPerTarget})` };
    }
    const timer: ListenTimer = {
      id: mintId('lt'),
      target,
      fireAt,
      note,
      state: 'armed',
      createdAt: now,
      ...(o.wakeStanding !== undefined ? { wakeStanding: o.wakeStanding } : {}),
      ...(o.wakeProfile !== undefined ? { wakeProfile: o.wakeProfile } : {}),
      madeBy: o.madeBy,
      ...(o.clientId !== undefined ? { clientId: o.clientId } : {}),
    };
    this.q.tPut!.run(
      timer.id,
      timer.target,
      timer.fireAt,
      timer.note,
      timer.state,
      timer.createdAt,
      null,
      null,
      null,
      null,
      null,
      null,
      timer.wakeStanding ?? null,
      timer.wakeProfile ?? null,
      timer.madeBy,
      timer.clientId ?? null,
    );
    this.emitTimerChange('added', timer, now);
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
    return rows.map(toTimer).filter((t) => f.includeEnded === true || t.state === 'armed' || t.state === 'paused');
  }

  cancelTimer(id: string): ListenTimer | undefined {
    const cur = this.getTimer(id);
    if (!cur) return undefined;
    if (cur.state !== 'armed' && cur.state !== 'paused') return cur;
    const now = this.now();
    this.q.tCancel!.run(now, id);
    if (this.started) this.scheduleNextTimer();
    const updated = this.getTimer(id);
    if (updated) this.emitTimerChange('cancelled', updated, now);
    return updated;
  }

  pauseTimer(id: string, reason: TimerPauseReason = 'owner'): ListenTimer | undefined {
    const cur = this.getTimer(id);
    if (!cur) return undefined;
    if (cur.state !== 'armed') return cur;
    const now = this.now();
    this.q.tPause!.run(now, reason, id);
    if (this.started) this.scheduleNextTimer();
    const updated = this.getTimer(id);
    if (updated) this.emitTimerChange('paused', updated, now);
    return updated;
  }

  resumeTimer(id: string, o: { resetStreak?: boolean } = {}): ListenTimer | undefined {
    const cur = this.getTimer(id);
    if (!cur) return undefined;
    if (cur.state !== 'paused') return cur;
    const now = this.now();
    this.tx(() => {
      this.q.tResume!.run(id);
      if (o.resetStreak) {
        this.q.sReset!.run(cur.target);
      }
    });
    this.emittedFiredTimers.delete(id);
    const resumed = this.getTimer(id);
    if (resumed) this.emitTimerChange('resumed', resumed, now);
    if (cur.fireAt <= this.now()) {
      this.fireDueTimers();
    } else if (this.started) {
      this.scheduleNextTimer();
    }
    return this.getTimer(id);
  }

  /**
   * Fire every armed timer whose `fireAt <= now()` atomically (marking timer fired + enqueuing
   * the `timer` item in one SQLite transaction), enforcing `maxConsecutiveSelfWakes` in Phase 1,
   * then wake pullers and push/direct-timer deliveries.
   */
  fireDueTimers(): ListenItem[] {
    const now = this.now();
    const due = this.q.tDue!.all(now) as RawTimer[];
    const fired: ListenItem[] = [];
    const targets = new Set<string>();

    restoreEach(
      due,
      (r) => {
        const isSelf = r.made_by === `session:${r.target}`;
        if (isSelf && this.limits.maxConsecutiveSelfWakes > 0 && this.getStreak(r.target).count >= this.limits.maxConsecutiveSelfWakes) {
          this.tripSelfWakeLimit(r.target, r.id);
          return;
        }
        const itemId = mintId('li');
        let created = false;
        this.tx(() => {
          const res = this.q.tFire!.run(now, r.id);
          if (Number(res.changes) === 0) return;
          let count = this.interactiveCount(r.target);
          while (count >= this.limits.pendingCap) {
            const oldest = this.q.iOldestNotice!.get(r.target) as { id: string } | undefined;
            if (!oldest) break;
            this.q.iDrop!.run(oldest.id);
            this.noteItem(oldest.id);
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
            null,
            null, null, null, null,
          );
          created = true;
        });
        if (created) {
          const item = this.toItem(this.q.iById!.get(itemId) as RawItem);
          const timer = this.getTimer(r.id);
          fired.push(item);
          if (timer) {
            try {
              this.o.onTimerFired?.(item, timer);
            } catch (err) {
              this.o.onError?.(err, `timerFired:${r.id}`);
            }
            const afterHook = this.getTimer(r.id);
            if (afterHook && afterHook.deliveryError === undefined && !this.willDeliverTimerInPhase2(r.target, item)) {
              this.emitTimerFiredOnce(afterHook, afterHook.firedAt ?? now);
            }
          }
          targets.add(r.target);
        }
      },
      {
        kind: 'timer',
        keyOf: (r) => r.id,
        sessionKeyOf: (r) => r.target,
        ...(this.o.log ? { log: this.o.log } : this.o.onError ? { log: (_l, m) => this.o.onError?.(new Error(m), 'fireDueTimers') } : {}),
        ...(this.o.onRestoreFailure ? { onFailure: this.o.onRestoreFailure } : {}),
      },
    );

    restoreEach(
      targets,
      (target) => {
        if (this.selectNextDelivery(target)) this.triggerDelivery(target);
        this.wakePullers(target);
      },
      {
        kind: 'listen_target',
        keyOf: (t) => t,
        sessionKeyOf: (t) => t,
        ...(this.o.log ? { log: this.o.log } : this.o.onError ? { log: (_l, m) => this.o.onError?.(new Error(m), 'fireDueTimers') } : {}),
        ...(this.o.onRestoreFailure ? { onFailure: this.o.onRestoreFailure } : {}),
      },
    );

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

  /**
   * Who ever addressed an item to `target` (`from` of every tell, ask, answer, wait notice, timer and
   * rule item, in any state: delivered, typed, pulled, pending or dropped), each once. Items are never
   * deleted, so this is everything handed to `target` through listening (RF-22: whose words it holds).
   */
  sendersTo(target: string): string[] {
    return (this.db.prepare('SELECT DISTINCT from_id FROM listen_items WHERE target = ?').all(target) as { from_id: string }[]).map((r) => r.from_id);
  }

  /**
   * One read by a session's agent (`session.read`, and `items.list` in session scope; RF-22): the
   * same per-sender caps as a tell or ask (`perMinute`, `perHour`), counted in buckets of their own
   * so reading never spends what telling has, nor the other way round. A slot is taken only when
   * both windows allow it; a refusal says when to try again (`retryAt`).
   */
  takeReadQuota(reader: string): { ok: true } | { ok: false; message: string; retryAt: number } {
    const windows = [
      { key: JSON.stringify(['read-min', reader]), max: this.limits.perMinute, ms: 60_000, what: 'reads per minute' },
      { key: JSON.stringify(['read-hr', reader]), max: this.limits.perHour, ms: 3_600_000, what: 'reads per hour' },
    ];
    for (const w of windows) {
      if (this.peekRate(w.key, w.max, w.ms)) continue;
      const now = this.now();
      const r = this.q.rGet!.get(w.key) as { window_start: number } | undefined;
      const retryAt = r ? Math.max(now, Number(r.window_start) + w.ms) : now;
      const seconds = Math.max(1, Math.ceil((retryAt - now) / 1000));
      return { ok: false, message: `${reader} reached ${w.max} ${w.what}; retry in ${seconds} s (${new Date(retryAt).toISOString()})`, retryAt };
    }
    for (const w of windows) this.bumpRate(w.key, w.ms);
    return { ok: true };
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

  /**
   * The tell/ask rates that bind `from` now: the per-minute and per-hour caps with what is used of
   * them, and the per-pair cap with each session `from` reached within its window. Reads only.
   */
  senderRates(from: string): SenderRates {
    const pairs: SenderRates['perPair']['pairs'] = [];
    const prefix = JSON.stringify(['pair', from]).slice(0, -1) + ',';
    for (const r of this.q.rByPrefix!.all(prefix.length, prefix) as { key: string; window_start: number; count: number }[]) {
      const usage = this.rateUsage(r.key, this.limits.pairCount, this.limits.pairWindowMs);
      if (!usage.used || usage.resetsAt === undefined) continue;
      let target: unknown;
      try {
        target = (JSON.parse(r.key) as unknown[])[2];
      } catch {
        continue;
      }
      if (typeof target === 'string') pairs.push({ target, used: usage.used, resetsAt: usage.resetsAt });
    }
    pairs.sort((a, b) => a.target.localeCompare(b.target));
    return {
      perMinute: this.rateUsage(JSON.stringify(['min', from]), this.limits.perMinute, 60_000),
      perHour: this.rateUsage(JSON.stringify(['hr', from]), this.limits.perHour, 3_600_000),
      perPair: { max: this.limits.pairCount, windowMs: this.limits.pairWindowMs, pairs },
    };
  }

  // ---- Rate helpers -------------------------------------------------------

  private rateUsage(key: string, max: number, windowMs: number): RateUsage {
    const now = this.now();
    const r = this.q.rGet!.get(key) as { window_start: number; count: number } | undefined;
    if (!r || now - Number(r.window_start) >= windowMs) return { max, windowMs, used: 0 };
    return { max, windowMs, used: Number(r.count), resetsAt: Number(r.window_start) + windowMs };
  }

  /**
   * A refusal about a rate: the first exhausted cap sets the code, the message names each of them and
   * ends with when to try again, the end of the latest of their windows; `retryAt` carries the time.
   */
  private rateRefusal(
    exhausted: readonly { code: 'loop_guard' | 'rate_limited'; message: string; key: string; windowMs: number }[],
  ): EnqueueItemResult {
    const now = this.now();
    let retryAt = now;
    for (const cap of exhausted) {
      const r = this.q.rGet!.get(cap.key) as { window_start: number } | undefined;
      if (r) retryAt = Math.max(retryAt, Number(r.window_start) + cap.windowMs);
    }
    const seconds = Math.max(1, Math.ceil((retryAt - now) / 1000));
    const message = exhausted.map((cap) => cap.message).join('; ');
    return { ok: false, code: exhausted[0]!.code, message: `${message}; retry in ${seconds} s (${new Date(retryAt).toISOString()})`, retryAt };
  }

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
