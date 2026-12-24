import { createHash } from 'node:crypto';
import {
  PROTOCOL_VERSION,
  type Attention,
  type BodyOf,
  type Decision,
  type InputRecord,
  type ItemSummary,
  type ObserveDeclaration,
  type Origin,
  type ReplyRoute,
  type RunSpec,
  type SessionEvent,
} from '@agents-io/protocol';
import { inQueueOrder } from './queue-management.js';
import { foldTaskRuns, type TaskRuns } from './task-runs.js';
import { attentionFromSnapshot, emptyAttention, foldAttention } from './attention.js';

/** Bounds of the context handed to one turn. */
export const CONTEXT_DEFAULTS = { maxItems: 50, maxChars: 20_000 } as const;

/** How many distinct senders a session remembers for `Lane.participants` (most recent kept). */
export const PARTICIPANTS_MAX = 50;

/** Conversation kinds counted as group contexts for provenance tracking. */
const GROUPISH_KINDS: ReadonlySet<string> = new Set(['group', 'thread', 'meeting', 'call']);

/**
 * Someone who wrote in this session's conversations (a dispatched or context input from a
 * channel message): what the output tools offer as people to @ (`get_channel_context`, `mention`).
 */
export interface Participant {
  /** Channel id (`origin.adapter`). */
  channel: string;
  /** The sender's id on the channel (`channelContext.senderId`): what an adapter turns into a platform mention. */
  userId: string;
  name?: string;
  /** Principal id the gateway stamped, when it recognised the sender. */
  principal?: string;
  isBot?: boolean;
  /** Conversation the message was in (`channelContext.conversationId`). */
  conversationId?: string;
}

/** Content fingerprint of a `request.opened` body used to confirm a re-offer is the very same request (RQ-1, RS-7). */
export interface RequestFingerprint {
  kind: BodyOf<'request.opened'>['kind'];
  title: string;
  inputPreview?: string;
  questionsJson?: string;
  allowedDecisionsJson: string;
  allowAlways: boolean;
  requireHuman?: true;
  itemId?: string;
}

export function fingerprintOf(b: BodyOf<'request.opened'>, itemId?: string): RequestFingerprint {
  return {
    kind: b.kind,
    title: b.title,
    ...(b.inputPreview !== undefined ? { inputPreview: b.inputPreview } : {}),
    ...(b.questions !== undefined ? { questionsJson: JSON.stringify(b.questions) } : {}),
    allowedDecisionsJson: JSON.stringify(b.allowedDecisions),
    allowAlways: b.allowAlways === true,
    ...(b.requireHuman === true ? { requireHuman: true as const } : {}),
    ...(itemId !== undefined ? { itemId } : {}),
  };
}

/** Concrete resume instruction returned when an expired request is parked or answered late. */
export function buildResumeHint(sessionKey: string, title?: string, unparkable = false): string {
  if (sessionKey.startsWith('run:')) {
    return 'This task run timed out waiting for a response and cannot be resumed in place. Start a new run to try again.';
  }
  if (unparkable) {
    return 'Request expired and the session was closed. Send a new message to continue.';
  }
  return title
    ? `Request "${title}" expired unanswered and the turn was parked. Send a message in this conversation to resume.`
    : 'Request expired unanswered and the turn was parked. Send a message in this conversation to resume.';
}

/** SHA-256 content hash used to detect observe-only redeliveries without loading full records. */
export function observeContentHash(input: InputRecord): string {
  return createHash('sha256')
    .update(JSON.stringify([input.content, input.replyRoute, input.channelContext]))
    .digest('hex');
}

const carriedFlag = (i: InputRecord, k: 'external' | 'watched' | 'group') => i.cause?.carried?.[k] === true;

/** Arrived through a watch (context, trigger), is a digest of watched items, or relays a watched turn. */
export const isWatchedInput = (i: InputRecord): boolean => i.channelContext?.watch !== undefined || carriedFlag(i, 'watched');

/**
 * HX-13 (decision 68): a prompt typed by the person at `sessionKey`'s own terminal
 * (`kind: "human"`, `principal: null`, `adapter: "terminal"`, `via: "terminal:<sessionKey>"`).
 * Never matches another agent's message (`kind: "agent"`) or another session's terminal line.
 */
export const isOwnTerminalHumanOrigin = (o: Origin | undefined, sessionKey: string): boolean =>
  o?.kind === 'human' && !o.self && o.principal === null && o.adapter === 'terminal' && o.via === `terminal:${sessionKey}`;

/** From a sender without a principal (a digest carries its senders' content), or relays an external turn. */
export const isExternalInput = (i: InputRecord, sessionKey?: string): boolean =>
  (i.origin.principal === null &&
    (i.origin.kind !== 'system' || i.origin.adapter === 'watch') &&
    !(sessionKey !== undefined && isOwnTerminalHumanOrigin(i.origin, sessionKey))) ||
  carriedFlag(i, 'external');

/** From a group/thread/meeting/call conversation or watched group. */
export const isGroupInput = (i: InputRecord): boolean => {
  const k = i.channelContext?.conversationKind;
  return (typeof k === 'string' && GROUPISH_KINDS.has(k)) || i.channelContext?.watchGroup === true || carriedFlag(i, 'group');
};

/** Compact per-input metadata stored in v4 `session_inputs`. */
export interface SessionInputMeta {
  inputId: string;
  hasDispatched: boolean;
  queueFirstSeq: number | null;
  queueFirstTs: number | null;
  queueRecordSeq: number | null;
  queueAdmissions: number;
  hasObserve: boolean;
  observeFirstSeq: number | null;
  observeLastSeq: number | null;
  observeContentHash: string | null;
  observeIsHistory: boolean;
  wasHanded: boolean;
  isWatched: boolean;
  isExternal: boolean;
  isGroup: boolean;
}

/** Ordered observe-only input pointer returned by `observedInputs()`. */
export interface ObservedInputEntry {
  inputId: string;
  observeFirstSeq: number;
  observeLastSeq: number;
}

export type SessionRequestState = 'open' | 'resolved' | 'expired_parked' | 'expired_unparkable' | 'closed';

/** Turn-scoped request index row stored in v4 `session_requests`. */
export interface SessionRequestRecord {
  sessionKey: string;
  turnKey: string;
  requestId: string;
  state: SessionRequestState;
  openedSeq: number;
  resolvedSeq: number | null;
  latestSeq: number;
  audience: SessionEvent['audience'] | null;
  decision: Decision | null;
  by: BodyOf<'request.resolved'>['by'] | null;
  reason: string | null;
  allowSessionAs: 'allow_once' | null;
  secret: boolean;
  title: string | null;
  fingerprintJson: string | null;
  resumeHint: string | null;
  resolvedTs: number | null;
}

/** Open request summary returned by `openSessionRequests()`. */
export interface OpenSessionRequest {
  requestId: string;
  turnId?: string;
  audience?: SessionEvent['audience'];
  seq: number;
  requireHuman?: true;
}

/** Compact pending context pointer stored in `session_heads.lane_ctx_json`. */
export interface PendingContextMeta {
  inputId: string;
  seq: number;
  handId: string;
  revised: boolean;
  sentAt?: number;
  isExternal?: boolean;
  isGroup?: boolean;
}

/** Bounded per-session lane hydration context stored in `session_heads.lane_ctx_json`. */
export interface LaneContextSnapshot {
  hasDispatched: boolean;
  pendingCtx: PendingContextMeta[];
  ctxDropped: number;
  ctxSeen: { any: boolean; external: boolean; group: boolean };
  people: Participant[];
  awayToldBefore: boolean;
  observeDecl: ObserveDeclaration | null;
  /** The binding generation that declared `observeDecl` (absent: an older record, older than any binding). */
  observeGen?: number;
  turnStart: { turnId: string; seq: number } | null;
  lastTurnStartSeq: number;
}

/** Compact turn index row stored in v4 `session_turns`. */
export interface TurnIndexInfo {
  turnId: string;
  openedSeq: number;
  status: string | null;
  nativeTurnId: string | null;
}

/** Active session entry returned by `activeSessions()`. */
export interface ActiveSessionEntry {
  sessionKey: string;
  snapshot: SessionSnapshot;
}

export type SessionState = BodyOf<'session.state'>['state'];
export type Visibility = SessionEvent['visibility'];

/**
 * An event before the log stamps it. `harness`, `generation` and `visibility`
 * default to the session's last known binding and `participants`.
 */
export type EventDraft = Omit<SessionEvent, 'v' | 'sessionKey' | 'seq' | 'harness' | 'generation' | 'visibility'> & {
  harness?: string;
  generation?: number;
  visibility?: Visibility;
};

/**
 * Whether an event is ephemeral (never persisted, no seq of its own). Deltas and
 * progress are always ephemeral; headlines and non-final snapshots are ephemeral
 * when the producer says so; everything else is durable whatever it claims.
 */
export function isEphemeral(e: Pick<SessionEvent, 'body' | 'durability'>): boolean {
  const b = e.body;
  if (b.t === 'text.delta' || b.t === 'item.progress') return true;
  if (e.durability !== 'ephemeral') return false;
  return b.t === 'headline' || (b.t === 'text.snapshot' && !b.final);
}

/** What a late joiner needs to render the session without replaying it. */
export interface SessionSnapshot {
  sessionKey: string;
  /** Last durable seq folded into this snapshot; live events continue after it. */
  seq: number;
  harness: string;
  generation: number;
  state: SessionState;
  turn: {
    turnId: string;
    inputIds: string[];
    replyRoute: ReplyRoute | null;
    run?: RunSpec;
    owner?: string;
    deliveries: ReplyRoute[];
    /** U20: the turn is checked (`turn.started` / `turn.adopted` / `turn.delivery_added` said so); absent: no scope was declared. */
    checked?: boolean;
  } | null;
  /** Cumulative answer text of the current turn. */
  partialText: string;
  activeItems: ItemSummary[];
  taskRuns?: TaskRuns;
  pendingRequests: BodyOf<'request.opened'>[];
  /** Per-pending-request metadata (`openedAt` epoch ms, `turnId`, `itemId`, and optional `escalatedAt`), maintained alongside `pendingRequests`. */
  pendingMeta?: Record<string, { openedAt: number; turnId?: string; itemId?: string; escalatedAt?: number }>;
  plan: BodyOf<'plan.updated'>['steps'] | null;
  headline: string | null;
  /** Inputs admitted but not yet started, consumed, cancelled or rejected. */
  queued: string[];
  /** Once reordered, the snapshot is authoritative over original admission sequence. */
  queueControl?: { paused: string[]; editing: { inputId: string; until: number }[] };
  steering?: string[];
  panePromotion?: { inputId: string; position: number };
  /**
   * What is pending now (`foldAttention`, INVARIANTS LN-11); never changed in place, only replaced.
   * Every snapshot of a `BaseSessionLog` has it; a log of another make may leave it out.
   */
  attention?: Attention;
}

export function emptySnapshot(sessionKey: string): SessionSnapshot {
  return {
    sessionKey,
    seq: 0,
    harness: '',
    generation: 0,
    state: 'idle',
    turn: null,
    partialText: '',
    activeItems: [],
    pendingRequests: [],
    plan: null,
    headline: null,
    queued: [],
    attention: emptyAttention(),
  };
}

/** Content a snapshot shows; only `participants` events add it (approvals: anything not `internal`). */
const SHOWN: ReadonlySet<string> = new Set(['text.delta', 'text.snapshot', 'item.started', 'plan.updated', 'headline', 'request.opened']);

/**
 * Folds one event into a snapshot in place. Safe for durable and ephemeral events.
 * Every late joiner gets the same snapshot, so content from `operators`/`internal`
 * events is left out (lifecycle and removals still apply); replay from a seq for those.
 */
export function foldSnapshot(s: SessionSnapshot, e: SessionEvent): void {
  const b = e.body;
  const starting = b.t === 'turn.started' || b.t === 'turn.adopted';
  const turnId = starting ? b.turnId : e.turnId;
  const otherTurn = s.turn && s.state !== 'idle' && turnId !== undefined && turnId !== s.turn.turnId;
  const historical = otherTurn && (starting || b.t === 'session.state' || b.t === 'item.completed' || (SHOWN.has(b.t) && b.t !== 'request.opened'));
  // First, from the snapshot as it was (one stored before snapshots had it: from what it shows).
  const reinsert = b.t === 'input.admitted' && b.disposition === 'queued' && s.panePromotion?.inputId === b.inputId ? s.panePromotion.position : undefined;
  if (!historical) s.attention = foldAttention(s.attention ?? attentionFromSnapshot(s), e, reinsert);
  if (!isEphemeral(e)) s.seq = e.seq;
  if (e.harness) s.harness = e.harness;
  if (e.generation) s.generation = e.generation;
  if (historical) {
    // A detached job can report its terminal state while a later turn owns the screen.
    // Never let a historical launch replace the foreground turn or start new work.
    if (b.t === 'item.completed' && s.taskRuns?.items.some(task => task.itemId === b.item.itemId && task.background && task.state === 'running')) {
      const detail = b.item.detail?.kind === 'subagent' ? b.item.detail : b.item.execution;
      if (detail?.background && detail.run && detail.run !== 'running') foldTaskRuns(s, e);
    }
    return;
  }
  foldTaskRuns(s, e);
  if (SHOWN.has(b.t) && e.visibility !== 'participants' && !(b.t === 'request.opened' && e.visibility !== 'internal')) return;
  const release = (ids: string[]) => {
    if (!s.steering) return;
    s.steering = s.steering.filter((id) => !ids.includes(id));
    if (!s.steering.length) delete s.steering;
  };
  const drop = (ids: string[]) => {
    release(ids);
    if (s.panePromotion) {
      if (ids.includes(s.panePromotion.inputId)) delete s.panePromotion;
      else s.panePromotion.position -= s.queued.slice(0, s.panePromotion.position).filter(id => ids.includes(id)).length;
    }
    s.queued = s.queued.filter((id) => !ids.includes(id));
    if (!s.queued.length) delete s.queueControl;
    if (s.queueControl) {
      s.queueControl.paused = s.queueControl.paused.filter(id => !ids.includes(id));
      s.queueControl.editing = s.queueControl.editing.filter(row => !ids.includes(row.inputId));
    }
  };
  switch (b.t) {
    case 'session.state':
      s.state = b.state;
      break;
    case 'notice':
      if (b.queueChange && s.queued.length) {
        const { order, paused, editing } = b.queueChange;
        const present = new Set(s.queued);
        s.queued = inQueueOrder(s.queued, order);
        s.queueControl = { paused: paused.filter(id => present.has(id)), editing: editing.filter(row => present.has(row.inputId)) };
      }
      if (e.visibility === 'internal' && b.queueSteer) {
        const { inputId, pending } = b.queueSteer;
        if (pending && s.queued.includes(inputId)) s.steering = [...(s.steering ?? []), inputId];
        else release([inputId]);
      }
      break;
    case 'input.admitted':
      if (b.edited && s.queueControl) s.queueControl.editing = s.queueControl.editing.filter(row => row.inputId !== b.inputId);
      if (b.disposition === 'steer' && b.promoted) {
        const position = s.steering?.includes(b.inputId) ? -1 : s.queued.indexOf(b.inputId);
        drop([b.inputId]);
        if (position >= 0) s.panePromotion = { inputId: b.inputId, position };
      }
      if (reinsert !== undefined) delete s.panePromotion;
      if ((b.disposition === 'queued' || b.disposition === 'new_turn') && !s.queued.includes(b.inputId)) s.queued.splice(reinsert ?? s.queued.length, 0, b.inputId);
      break;
    case 'input.consumed':
    case 'input.cancelled':
    case 'input.rejected':
      drop(b.inputIds);
      break;
    case 'turn.started':
      s.turn = {
        turnId: b.turnId,
        inputIds: [...b.inputIds],
        replyRoute: b.replyRoute,
        ...(b.run ? { run: b.run } : {}),
        // Inputless harness turns can name the scoped holder in history.
        // Reopening a pane must not restore that attribution as control authority.
        ...(b.owner !== undefined && !(b.initiator === 'harness' && !b.inputIds.length) ? { owner: b.owner } : {}),
        deliveries: [],
        ...(b.checked !== undefined ? { checked: b.checked } : {}),
      };
      drop(b.inputIds);
      s.state = 'running';
      s.partialText = '';
      s.activeItems = [];
      s.plan = null;
      s.headline = null;
      break;
    case 'turn.adopted':
      // Same turn as the one the log already shows open: keep what it knew (route, owner, deliveries).
      if (s.turn?.turnId !== b.turnId) {
        s.turn = { turnId: b.turnId, inputIds: [...b.inputIds], replyRoute: null, ...(b.run ? { run: b.run } : {}), deliveries: [] };
        s.partialText = '';
        s.activeItems = [];
        s.plan = null;
      }
      if (b.checked !== undefined && s.turn) s.turn.checked = s.turn.checked === true || b.checked;
      drop(b.inputIds); // the harness runs them: they are not waiting any more
      s.state = 'running';
      break;
    case 'turn.delivery_added':
      if (s.turn?.turnId === b.turnId) {
        s.turn.deliveries.push(b.route);
        if (b.checked === true) {
          s.turn.checked = true;
          s.partialText = '';
        } else if (b.checked === false && s.turn.checked === undefined) s.turn.checked = false;
      }
      break;
    case 'turn.completed':
      if (s.turn?.turnId === b.turnId || !s.turn) {
        s.turn = null;
        s.activeItems = [];
        if (s.pendingMeta) {
          const kept: BodyOf<'request.opened'>[] = [];
          const nextMeta: Record<string, { openedAt: number; turnId?: string; itemId?: string; escalatedAt?: number }> = {};
          for (const r of s.pendingRequests) {
            const m = s.pendingMeta[r.requestId];
            if (m && m.turnId !== b.turnId) {
              kept.push(r);
              nextMeta[r.requestId] = m;
            }
          }
          s.pendingRequests = kept;
          if (Object.keys(nextMeta).length) s.pendingMeta = nextMeta;
          else delete s.pendingMeta;
        } else {
          s.pendingRequests = [];
        }
        if (s.state !== 'error') s.state = 'idle';
      }
      break;
    // U20: a checked turn's text is not shown to late joiners before it is checked (the host reads `text.snapshot`).
    case 'text.delta':
      if (b.stream === 'answer' && !s.turn?.checked) s.partialText += b.delta;
      break;
    case 'text.snapshot':
      if ((e.audience === 'answer' || e.audience === 'commentary') && !s.turn?.checked) s.partialText = b.text;
      break;
    case 'item.started':
      s.activeItems = [...s.activeItems.filter((i) => i.itemId !== b.item.itemId), b.item];
      break;
    case 'item.completed':
      s.activeItems = s.activeItems.filter((i) => i.itemId !== b.item.itemId);
      break;
    case 'request.opened': {
      const prev = s.pendingMeta?.[b.requestId];
      const ts = typeof e.ts === 'number' && Number.isFinite(e.ts) ? e.ts : Date.now();
      const reqTurnId = e.turnId ?? s.turn?.turnId;
      const samePending = prev !== undefined && prev.turnId === reqTurnId;
      const openedAt = samePending ? prev.openedAt : ts;
      const escalatedAt = samePending ? ts : undefined;
      const itemId = e.itemId !== undefined ? e.itemId : samePending ? prev.itemId : undefined;
      s.pendingRequests = [...s.pendingRequests.filter((r) => r.requestId !== b.requestId), b];
      s.pendingMeta = {
        ...(s.pendingMeta ?? {}),
        [b.requestId]: {
          openedAt,
          ...(reqTurnId !== undefined ? { turnId: reqTurnId } : {}),
          ...(itemId !== undefined ? { itemId } : {}),
          ...(escalatedAt !== undefined ? { escalatedAt } : {}),
        },
      };
      break;
    }
    case 'request.resolved':
      s.pendingRequests = s.pendingRequests.filter((r) => r.requestId !== b.requestId);
      if (s.pendingMeta) {
        delete s.pendingMeta[b.requestId];
        if (!Object.keys(s.pendingMeta).length) delete s.pendingMeta;
      }
      break;
    case 'plan.updated':
      s.plan = b.steps;
      break;
    case 'headline':
      s.headline = b.text;
      break;
  }
}

/**
 * Per-session event log. The single writer of `seq`: durable events get a
 * per-session, monotonic, gapless seq; ephemeral ones are kept only in a bounded
 * in-memory ring and carry the seq of the durable event they follow.
 */
export interface SessionLog {
  append(sessionKey: string, draft: EventDraft): SessionEvent;
  /** Durable events with `seq > fromSeq`, oldest first. */
  read(sessionKey: string, fromSeq: number, limit?: number): SessionEvent[];
  /** Optional fast path: durable events with `seq > fromSeq` whose stored JSON contains `needle`, oldest first. */
  readMatching?(sessionKey: string, fromSeq: number, needle: string): SessionEvent[];
  /** Optional fast path: durable events with `seq > fromSeq` relevant to session retention (`turn.started`/`turn.adopted`/`turn.completed`/`session.archived`). */
  readRetentionEvents?(sessionKey: string, fromSeq?: number): SessionEvent[];
  /** Optional fast path: durable `input.admitted` events with `seq > fromSeq`, oldest first. */
  readInputAdmitted?(sessionKey: string, fromSeq?: number): SessionEvent[];
  /**
   * Durable events with `seq < beforeSeq`, oldest first, bounded to the newest `limit`.
   * `more` is true when retained durable events exist before the returned slice.
   */
  readBefore?(sessionKey: string, beforeSeq: number, limit?: number): { events: SessionEvent[]; more: boolean };
  /** Whether any durable event in `sessionKey` carried a U20 exit-check marker (`checked: true` or `topic.changed.check`). */
  hasChecked?(sessionKey: string): boolean;
  /** Last durable seq (0 when empty). */
  head(sessionKey: string): number;
  /** Events with `seq <= floor` are no longer retained; a reader behind it needs a snapshot. */
  floor(sessionKey: string): number;
  /** Fold of every event so far, including ephemeral ones and trimmed history. */
  snapshot(sessionKey: string): SessionSnapshot;
  /**
   * Read-only view of the current fold without `structuredClone()`. Callers MUST NOT mutate the
   * returned object or nested arrays/maps. Optional: `Hub.peekSnapshot` falls back to `snapshot()`.
   */
  peekSnapshot?(sessionKey: string): Readonly<SessionSnapshot>;
  /**
   * The snapshot's `attention` alone (LN-11), without copying the rest. Optional for logs written
   * elsewhere: `Hub` falls back to `snapshot(sessionKey).attention`.
   */
  attention?(sessionKey: string): Attention;
  /** Recent ephemeral events (bounded ring). */
  ephemeral(sessionKey: string): SessionEvent[];
  sessions(): string[];
  /**
   * Run `fn` (synchronous) as one transaction of the log's store, together with anything
   * else written to the same database meanwhile: all of it commits, or a throw rolls all of
   * it back, the in-memory head, fold and ephemeral ring included, and rethrows. A call
   * inside another one is a savepoint of it. Only logs with a transactional store have it
   * (`SqliteSessionLog`); `Hub.batch` uses it.
   */
  transaction?<T>(fn: () => T): T;
  /** Optional v4 fast-start index: sessions with an active turn, pending request, or queued input. */
  activeSessions?(prefix?: string): ActiveSessionEntry[];
  /** Optional v4 fast-start index: O(1) lookup of one input's admission/observe/handed metadata. */
  hasInput?(sessionKey: string, inputId: string): SessionInputMeta | undefined;
  /** Optional v4 fast-start index: batched PK lookup of input metadata for a set of ids. */
  inputMeta?(sessionKey: string, inputIds: readonly string[]): Map<string, SessionInputMeta>;
  /** Optional v4 fast-start index: observe-only inputs of a session in first-seen order. */
  observedInputs?(sessionKey: string): ObservedInputEntry[];
  /** Optional v4 fast-start index: up to 2 distinct session keys matching `requestId`. */
  locateRequestSessions?(requestId: string, opts?: { openOnly?: boolean }): string[];
  /** Optional v4 fast-start index: turn-scoped or latest-by-seq request lookup (PR #138). */
  lookupRequest?(ref: { sessionKey: string; requestId: string; turnKey?: string; resolvedOnly?: boolean }): SessionRequestRecord | undefined;
  /** Optional v4 fast-start index: all request rows for a given `(sessionKey, turnKey)`. */
  turnRequests?(sessionKey: string, turnKey: string, opts?: { resolvedAfterSeq?: number }): SessionRequestRecord[];
  /** Optional v4 fast-start index: currently open requests for a session. */
  openSessionRequests?(sessionKey: string): OpenSessionRequest[];
  /** Optional v4 fast-start index: status and earliest opened seq of a turn. */
  turnStatus?(sessionKey: string, turnId: string): TurnIndexInfo | undefined;
  /** Optional v4 fast-start index: whether a non-`o:` turn recorded `nativeTurnId`. */
  hasNativeTurn?(sessionKey: string, nativeTurnId: string): boolean;
  /** Optional v4 fast-start index: compact bounded lane hydration context. */
  laneContext?(sessionKey: string): LaneContextSnapshot;
  /** Optional v4 fast-start index: point-fetch specific durable events by seq (PK lookup). */
  readBySeqs?(sessionKey: string, seqs: readonly number[]): SessionEvent[];
  close?(): void;
}

export interface LogOptions {
  /** Ephemeral ring size per session (default 256). */
  ephemeralRing?: number;
}

interface SessionMeta {
  head: number;
  fold: SessionSnapshot;
  ring: SessionEvent[];
}

/** Whether an event carries a U20 exit-check marker (`withholding` reads these). */
export function isCheckedEvent(e: SessionEvent): boolean {
  const b = e.body;
  if (b.t === 'turn.started' || b.t === 'turn.adopted' || b.t === 'turn.delivery_added') return b.checked === true;
  return b.t === 'topic.changed' && b.check !== undefined;
}

/** Shared seq/ring/fold logic; subclasses only store durable events. */
export abstract class BaseSessionLog implements SessionLog {
  private meta = new Map<string, SessionMeta>();
  /** Sessions known to hold at least one checked event (conservative hint for U20 backward paging). */
  protected readonly checkedSessions = new Set<string>();
  /**
   * Open undo frames, innermost last: each session's in-memory state as it was when the frame
   * opened (undefined: not loaded then), taken before its first append in the frame.
   */
  private frames: Map<string, SessionMeta | undefined>[] = [];
  protected readonly ringSize: number;

  constructor(opts: LogOptions = {}) {
    this.ringSize = opts.ephemeralRing ?? 256;
  }

  /**
   * For a subclass's `transaction`: from now on, what `append` changes in memory can be put
   * back (`rollbackMemory`) or kept (`commitMemory`). Frames nest like savepoints.
   */
  protected beginMemory(): void {
    this.frames.push(new Map());
  }

  /** The innermost frame's changes stay; an enclosing frame can still undo them. */
  protected commitMemory(): void {
    const frame = this.frames.pop();
    const outer = this.frames.at(-1);
    if (!frame || !outer) return;
    for (const [key, before] of frame) if (!outer.has(key)) outer.set(key, before);
  }

  /** Put back what `append` changed in memory since the innermost frame opened. */
  protected rollbackMemory(): void {
    const frame = this.frames.pop();
    if (!frame) return;
    for (const [key, before] of frame) {
      if (before) this.meta.set(key, before);
      else this.meta.delete(key); // restored from the store when next asked
    }
  }

  protected abstract persist(e: SessionEvent): void;
  protected abstract load(sessionKey: string, fromSeq: number, limit: number): SessionEvent[];
  /** Default backward slice over `load`; subclasses with indexed storage override in O(limit). */
  protected loadBefore(sessionKey: string, beforeSeq: number, limit: number): { events: SessionEvent[]; more: boolean } {
    const all = this.load(sessionKey, this.floor(sessionKey), Number.MAX_SAFE_INTEGER).filter((e) => e.seq < beforeSeq);
    if (all.length <= limit) return { events: all, more: false };
    return { events: all.slice(-limit), more: true };
  }
  protected markChecked(sessionKey: string): void {
    this.checkedSessions.add(sessionKey);
  }
  /** Restore head and fold for a session not seen in this process. */
  protected abstract restore(sessionKey: string): { head: number; fold: SessionSnapshot };
  abstract floor(sessionKey: string): number;
  abstract sessions(): string[];

  protected metaOf(sessionKey: string): SessionMeta {
    let m = this.meta.get(sessionKey);
    if (!m) {
      const r = this.restore(sessionKey);
      m = { head: r.head, fold: r.fold, ring: [] };
      this.meta.set(sessionKey, m);
    }
    return m;
  }

  append(sessionKey: string, draft: EventDraft): SessionEvent {
    const frame = this.frames.at(-1);
    if (frame && !frame.has(sessionKey)) {
      const was = this.meta.get(sessionKey);
      frame.set(sessionKey, was && { head: was.head, fold: structuredClone(was.fold), ring: [...was.ring] });
    }
    const m = this.metaOf(sessionKey);
    const ephemeral = isEphemeral(draft);
    // Spread first so unknown fields from newer producers are preserved.
    const e: SessionEvent = {
      ...draft,
      v: PROTOCOL_VERSION,
      sessionKey,
      seq: ephemeral ? m.head : m.head + 1,
      harness: draft.harness ?? m.fold.harness,
      generation: draft.generation ?? m.fold.generation,
      visibility: draft.visibility ?? 'participants',
      durability: ephemeral ? 'ephemeral' : 'durable',
    };
    if (ephemeral) {
      m.ring.push(e);
      if (m.ring.length > this.ringSize) m.ring.splice(0, m.ring.length - this.ringSize);
    } else {
      this.persist(e);
      m.head = e.seq;
      if (isCheckedEvent(e)) this.markChecked(sessionKey);
    }
    foldSnapshot(m.fold, e);
    return e;
  }

  read(sessionKey: string, fromSeq: number, limit = Number.MAX_SAFE_INTEGER): SessionEvent[] {
    return this.load(sessionKey, Math.max(fromSeq, this.floor(sessionKey)), limit);
  }

  readBefore(sessionKey: string, beforeSeq: number, limit = Number.MAX_SAFE_INTEGER): { events: SessionEvent[]; more: boolean } {
    if (beforeSeq <= this.floor(sessionKey) || limit <= 0) return { events: [], more: false };
    return this.loadBefore(sessionKey, beforeSeq, limit);
  }

  hasChecked(sessionKey: string): boolean {
    return this.checkedSessions.has(sessionKey);
  }

  head(sessionKey: string): number {
    return this.metaOf(sessionKey).head;
  }

  snapshot(sessionKey: string): SessionSnapshot {
    const snapshot = structuredClone(this.metaOf(sessionKey).fold);
    delete snapshot.panePromotion;
    return snapshot;
  }

  peekSnapshot(sessionKey: string): Readonly<SessionSnapshot> {
    return this.metaOf(sessionKey).fold;
  }

  attention(sessionKey: string): Attention {
    const m = this.metaOf(sessionKey);
    return structuredClone((m.fold.attention ??= attentionFromSnapshot(m.fold)));
  }

  ephemeral(sessionKey: string): SessionEvent[] {
    return [...this.metaOf(sessionKey).ring];
  }
}

export interface MemoryLogOptions extends LogOptions {
  /** Keep at most this many durable events per session; older ones are trimmed (default: all). */
  retain?: number;
}

export class MemorySessionLog extends BaseSessionLog {
  private events = new Map<string, SessionEvent[]>();
  private floors = new Map<string, number>();
  private readonly retain: number;

  constructor(opts: MemoryLogOptions = {}) {
    super(opts);
    this.retain = opts.retain ?? Number.POSITIVE_INFINITY;
  }

  protected persist(e: SessionEvent): void {
    let list = this.events.get(e.sessionKey);
    if (!list) this.events.set(e.sessionKey, (list = []));
    list.push(e);
    if (list.length > this.retain) {
      const cut = list.splice(0, list.length - this.retain);
      this.floors.set(e.sessionKey, cut.at(-1)!.seq);
    }
  }

  protected load(sessionKey: string, fromSeq: number, limit: number): SessionEvent[] {
    const list = this.events.get(sessionKey) ?? [];
    const out: SessionEvent[] = [];
    for (const e of list) {
      if (e.seq <= fromSeq) continue;
      out.push(e);
      if (out.length >= limit) break;
    }
    return out;
  }

  protected override loadBefore(sessionKey: string, beforeSeq: number, limit: number): { events: SessionEvent[]; more: boolean } {
    const list = this.events.get(sessionKey) ?? [];
    const out: SessionEvent[] = [];
    let more = false;
    for (let i = list.length - 1; i >= 0; i -= 1) {
      const e = list[i]!;
      if (e.seq >= beforeSeq) continue;
      if (out.length >= limit) {
        more = true;
        break;
      }
      out.push(e);
    }
    out.reverse();
    return { events: out, more };
  }

  protected restore(sessionKey: string) {
    return { head: 0, fold: emptySnapshot(sessionKey) };
  }

  floor(sessionKey: string): number {
    return this.floors.get(sessionKey) ?? 0;
  }

  sessions(): string[] {
    return [...this.events.keys()];
  }
}
