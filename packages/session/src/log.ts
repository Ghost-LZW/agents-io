import {
  PROTOCOL_VERSION,
  type Attention,
  type BodyOf,
  type ItemSummary,
  type ReplyRoute,
  type RunSpec,
  type SessionEvent,
} from '@agents-io/protocol';
import { attentionFromSnapshot, emptyAttention, foldAttention } from './attention.js';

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
  pendingRequests: BodyOf<'request.opened'>[];
  /** Per-pending-request metadata (`openedAt` epoch ms, `turnId`, `itemId`, and optional `escalatedAt`), maintained alongside `pendingRequests`. */
  pendingMeta?: Record<string, { openedAt: number; turnId?: string; itemId?: string; escalatedAt?: number }>;
  plan: BodyOf<'plan.updated'>['steps'] | null;
  headline: string | null;
  /** Inputs admitted but not yet started, consumed, cancelled or rejected. */
  queued: string[];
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
  // First, from the snapshot as it was (one stored before snapshots had it: from what it shows).
  s.attention = foldAttention(s.attention ?? attentionFromSnapshot(s), e);
  if (!isEphemeral(e)) s.seq = e.seq;
  if (e.harness) s.harness = e.harness;
  if (e.generation) s.generation = e.generation;
  const b = e.body;
  if (SHOWN.has(b.t) && e.visibility !== 'participants' && !(b.t === 'request.opened' && e.visibility !== 'internal')) return;
  const drop = (ids: string[]) => (s.queued = s.queued.filter((q) => !ids.includes(q)));
  switch (b.t) {
    case 'session.state':
      s.state = b.state;
      break;
    case 'input.admitted':
      if ((b.disposition === 'queued' || b.disposition === 'new_turn') && !s.queued.includes(b.inputId)) s.queued.push(b.inputId);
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
        ...(b.owner !== undefined ? { owner: b.owner } : {}),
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
    return structuredClone(this.metaOf(sessionKey).fold);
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
