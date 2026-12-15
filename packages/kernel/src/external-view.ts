import { PROTOCOL_VERSION, SESSION_HISTORY_LIMIT_DEFAULT, SESSION_HISTORY_LIMIT_MAX, parseExecSrc, type KernelContext, type KernelSubscription, type SessionEvent, type SessionHistoryAnswer, type SessionHistoryPage, type SessionHistoryQuery, type Tier } from '@agents-io/protocol';
import { passes, withholdingFold, type SessionLog, type WithholdingFold } from '@agents-io/session';
import { launchedHere } from './session-caps.js';

/*
 * A session's events as a reader outside the daemon may see them while they come (the north
 * projections, core-slimming G9, and any module through `KernelContext.subscribeExternal`): U20
 * (INVARIANTS DL-7) for a live stream. Nothing of a checked turn
 * reaches the reader before its answer is past the host's exit check: an event `withholding` withholds
 * waits, and so does everything after it (the order stays the log's), until the check releases it;
 * one held for good is dropped (its text never reaches the reader). Withheld ephemeral events (text
 * deltas) are dropped, not kept: a checked turn does not stream (DL-7), and its snapshot says it all.
 * While no event of the log is checked (no `outbound.scoped` host ever declared a scope that took a
 * turn of this session), events go through as they come. The log is read once, as the view starts;
 * after that what is withheld is folded in as the durable events come (`withholdingFold`), so an
 * ephemeral event (a text delta) is decided without reading the log.
 */

/** Internal symbol attached to `KernelContext` by `kernelContext()` so built-in readers can query `hasChecked` in O(1). */
export const EXTERNAL_HAS_CHECKED = Symbol.for('agents-io.kernel.hasChecked');

/** What the gate reads of the kernel: a session's log, and its events as they come (`KernelContext.events` / `subscribe`). */
export type ExternalSource = Pick<KernelContext, 'events' | 'subscribe'> & {
  /** Optional O(1) session head seq (`SessionLog.head`). */
  head?(sessionKey: string): number;
  /** Optional O(1) U20 exit-check hint (`SessionLog.hasChecked`). When `false`, no durable event in the log so far is checked. */
  hasChecked?(sessionKey: string): boolean;
  /** Optional bounded backward log read (`SessionLog.readBefore`) for O(tail) replay on unchecked sessions. */
  readBefore?(sessionKey: string, beforeSeq: number, limit: number): { events: SessionEvent[]; more: boolean };
};

/** Pre-folded withholding state produced by `replayWithFold` so `ExternalView` never scans a checked session twice. */
export interface ExternalPreFold {
  fold: WithholdingFold;
  folded: number;
  active: boolean;
}

/** Whether `k` reports that `sessionKey` may contain a U20 exit-check event (fail-closed `true` when unsupported). */
export function sourceHasChecked(k: ExternalSource, sessionKey: string): boolean {
  if (typeof k.hasChecked === 'function') return k.hasChecked(sessionKey);
  const sym = (k as { [EXTERNAL_HAS_CHECKED]?: (sessionKey: string) => boolean })[EXTERNAL_HAS_CHECKED];
  if (typeof sym === 'function') return sym(sessionKey);
  return true;
}

/** Events that a checked turn may make withheld (`withholding`); every other kind never is. */
const MAY_WITHHOLD = new Set<string>(['text.delta', 'text.snapshot', 'item.started', 'item.completed', 'item.progress', 'diff.updated', 'headline', 'native', 'request.opened', 'input.admitted', 'session.compacted']);

/** An event that makes the log's later events checked (`withholding` reads them). */
function checks(e: SessionEvent): boolean {
  const b = e.body;
  if (b.t === 'turn.started' || b.t === 'turn.adopted' || b.t === 'turn.delivery_added') return b.checked === true;
  return b.t === 'topic.changed' && b.check !== undefined;
}

function replayEventsWithFold(
  all: readonly SessionEvent[],
  fromSeq: number,
): { shown: SessionEvent[]; waiting: SessionEvent[]; head: number; preFold: ExternalPreFold } {
  const head = all.at(-1)?.seq ?? 0;
  const from = all.filter((e) => e.seq > fromSeq && passes(e, 'full'));
  const fold = withholdingFold();
  let active = false;
  for (const e of all) {
    fold.push(e);
    if (!active && checks(e)) active = true;
  }
  const preFold: ExternalPreFold = { fold, folded: head, active };
  if (fold.none) return { shown: from, waiting: [], head, preFold };
  const shown: SessionEvent[] = [];
  const waiting: SessionEvent[] = [];
  for (const e of from) {
    const s = fold.of(e);
    // In the log's order: after the first one still checking, everything waits.
    if (waiting.length || s === 'checking') waiting.push(e);
    else if (s === undefined) shown.push(e);
  }
  return { shown, waiting, head, preFold };
}

function replayEvents(all: readonly SessionEvent[], fromSeq: number): { shown: SessionEvent[]; waiting: SessionEvent[]; head: number } {
  const { shown, waiting, head } = replayEventsWithFold(all, fromSeq);
  return { shown, waiting, head };
}

/**
 * Like `replay`, and when a checked session had to be folded from seq 0 also returns `preFold` so
 * an immediately following `ExternalView` reuses it instead of scanning the log a second time.
 *
 * When `k` provides O(1) `head` and `hasChecked` and the session has no U20 exit-check markers:
 * - If `fromSeq >= head`, returns immediately with 0 log reads.
 * - If `tail` is given and `head - fromSeq > tail` and `k.readBefore` is available, pages backward
 *   from `head + 1` in bounded chunks instead of scanning from `fromSeq` (O(tail) independent of
 *   session length), setting `truncated: true` iff earlier eligible events in `(fromSeq, head]`
 *   were omitted.
 * - Otherwise reads only `k.events(sessionKey, fromSeq)` (O(window)).
 */
export function replayWithFold(
  k: ExternalSource,
  sessionKey: string,
  fromSeq: number,
  tail?: number,
): { shown: SessionEvent[]; waiting: SessionEvent[]; head: number; preFold?: ExternalPreFold; truncated?: boolean } {
  if (typeof k.head === 'function' && !sourceHasChecked(k, sessionKey)) {
    const head = k.head(sessionKey);
    if (fromSeq >= head) {
      return { shown: [], waiting: [], head, ...(tail !== undefined ? { truncated: false } : {}) };
    }
    if (tail !== undefined && typeof k.readBefore === 'function' && head - fromSeq > tail) {
      const chunkSize = Math.min(Math.max(tail + 64, 128), 2048);
      let cursor = head + 1;
      const chunks: SessionEvent[][] = [];
      let totalKept = 0;
      for (;;) {
        const chunk = k.readBefore(sessionKey, cursor, chunkSize);
        if (!chunk.events.length) break;
        const kept: SessionEvent[] = [];
        let hitFloor = false;
        for (const e of chunk.events) {
          if (e.seq <= fromSeq) {
            hitFloor = true;
            continue;
          }
          if (passes(e, 'full')) kept.push(e);
        }
        if (kept.length) {
          chunks.push(kept);
          totalKept += kept.length;
        }
        cursor = chunk.events[0]!.seq;
        if (totalKept > tail || hitFloor || !chunk.more || cursor <= fromSeq + 1) break;
      }
      chunks.reverse();
      const collected = chunks.length === 1 ? chunks[0]! : chunks.flat();
      if (collected.length <= tail) {
        return { shown: collected, waiting: [], head, truncated: false };
      }
      return { shown: collected.slice(collected.length - tail), waiting: [], head, truncated: true };
    }
    const range = k.events(sessionKey, fromSeq);
    const actualHead = range.at(-1)?.seq ?? head;
    const shown = range.filter((e) => passes(e, 'full'));
    if (tail !== undefined) {
      if (shown.length > tail) return { shown: shown.slice(shown.length - tail), waiting: [], head: actualHead, truncated: true };
      return { shown, waiting: [], head: actualHead, truncated: false };
    }
    return { shown, waiting: [], head: actualHead };
  }
  const full = replayEventsWithFold(k.events(sessionKey, 0), fromSeq);
  if (tail !== undefined) {
    if (full.shown.length > tail) {
      return { shown: full.shown.slice(full.shown.length - tail), waiting: full.waiting, head: full.head, preFold: full.preFold, truncated: true };
    }
    return { ...full, truncated: false };
  }
  return full;
}

/**
 * A session's durable events from `fromSeq` as an external reader may read them now (U20): those
 * shown, and those still withheld (`checking`; give them to an `ExternalView` as `waiting`). Held
 * ones are left out, and so are `internal` ones: what the live view never gives
 * (`KernelContext.subscribe`'s default visibility), a replay does not either.
 */
export function replay(k: ExternalSource, sessionKey: string, fromSeq: number): { shown: SessionEvent[]; waiting: SessionEvent[]; head: number } {
  const { shown, waiting, head } = replayWithFold(k, sessionKey, fromSeq);
  return { shown, waiting, head };
}

type HistoryLog = Pick<SessionLog, 'read' | 'readBefore' | 'head' | 'hasChecked'>;
type HistoryOptions = { before?: number; limit?: number; tier?: Tier; external?: boolean };

function nonblank(id: unknown): id is string {
  return typeof id === 'string' && id.trim().length > 0;
}

/** The binding and consumption must both be visible. Only the intervening ready can be hidden. */
function matchesPaneReady(key: string, bound: SessionEvent, ready: SessionEvent, consumed: SessionEvent): boolean {
  const binding = bound.body;
  const input = consumed.body;
  if (binding.t !== 'session.bound' || ready.body.t !== 'session.ready' || input.t !== 'input.consumed' ||
      ready.visibility !== 'internal' || !passes(consumed, 'full')) return false;
  const obs = binding.observe;
  if (!launchedHere(obs) || !nonblank(obs?.pane?.mux) || !nonblank(obs.pane.id) ||
      obs.starting || obs.parent !== undefined || obs.sessionKind !== undefined ||
      !nonblank(binding.nativeId) || binding.nativeId.startsWith('pending:') || ready.body.nativeId !== binding.nativeId) return false;
  if (!nonblank(input.turnId) || consumed.turnId !== input.turnId ||
      !Array.isArray(input.inputIds) || !input.inputIds.length || !input.inputIds.every(nonblank)) return false;
  if (!Number.isSafeInteger(consumed.seq) || consumed.seq < 3 || !nonblank(consumed.harness) ||
      !Number.isSafeInteger(consumed.generation) || consumed.generation < 0 ||
      ![bound, ready, consumed].every((e, i) => e.v === PROTOCOL_VERSION && e.sessionKey === key &&
        e.seq === consumed.seq - 2 + i && e.durability === 'durable' && e.harness === consumed.harness &&
        e.generation === consumed.generation && e.parentItemId === undefined &&
        (e.turnId === undefined || e.turnId === input.turnId))) return false;
  // When the executor supplied cursors they must agree on the journal and binding.
  // A folded turn.started can advance the executor cursor without a new log row.
  if (bound.src === undefined && ready.src === undefined && consumed.src === undefined) return true;
  const a = bound.src && parseExecSrc(bound.src);
  const b = ready.src && parseExecSrc(ready.src);
  const c = consumed.src && parseExecSrc(consumed.src);
  return !!a && !!b && !!c && a.jid === b.jid && b.jid === c.jid && a.bid === b.bid && b.bid === c.bid && a.x < b.x && b.x < c.x;
}

/** Only the authorized local client method can request a proof, even though the default tier is full. */
export function historyLocal(log: HistoryLog, { sessionKey, before, limit, tier, verifyReadiness }: SessionHistoryQuery): SessionHistoryAnswer {
  const page = readHistoryPage(log, sessionKey, { before, limit, tier }, tier === 'full' && verifyReadiness === true);
  return { sessionKey, ...page };
}

/**
 * One page of durable events strictly before `before` (`seq < before`), ascending, bounded to
 * `limit` (default 200, max 500). `from` is the highest eligible `seq` left out (next page:
 * `before = from + 1`); absent when `more` is false.
 *
 * Uses `log.readBefore` in O(limit) chunks whenever U20 withholding does not apply (or `external`
 * is false); when `external` is true and the session has checked turns, applies the exact same U20
 * withholding gate as `replay()`.
 */
export function historyPage(log: HistoryLog, sessionKey: string, o: HistoryOptions = {}): SessionHistoryPage {
  return readHistoryPage(log, sessionKey, o, false);
}

function readHistoryPage(log: HistoryLog, sessionKey: string, o: HistoryOptions, verify: boolean): Omit<SessionHistoryAnswer, 'sessionKey'> {
  const limit = Math.min(Math.max(o.limit ?? SESSION_HISTORY_LIMIT_DEFAULT, 1), SESSION_HISTORY_LIMIT_MAX);
  const before = o.before ?? log.head(sessionKey) + 1;
  if (before <= 0) return { events: [], more: false };
  const tier: Tier = o.external ? 'full' : (o.tier ?? 'full');

  if (o.external && log.hasChecked?.(sessionKey)) {
    const eligible = replayEvents(log.read(sessionKey, 0), 0).shown.filter((e) => e.seq < before);
    if (eligible.length <= limit) return { events: eligible, more: false };
    const cut = eligible.length - limit;
    return { events: eligible.slice(cut), from: eligible[cut - 1]!.seq, more: true };
  }

  const chunkSize = Math.min(Math.max(limit * 2, 64), 1000);
  let cursor = before;
  const events: SessionEvent[] = [];
  const verified: number[] = [];
  let next: SessionEvent | undefined;
  let second: SessionEvent | undefined;
  let from: number | undefined;
  scan: for (;;) {
    const chunk = log.readBefore ? log.readBefore(sessionKey, cursor, chunkSize) : { events: log.read(sessionKey, 0), more: false };
    for (let i = chunk.events.length - 1; i >= 0; i--) {
      const e = chunk.events[i]!;
      if (e.seq >= before) continue;
      const visible = passes(e, tier);
      if (verify) {
        // Carry two raw neighbors across chunks. The extra visible row needed for "from"
        // can itself be the binding for the oldest consumption on the returned page.
        if (visible && next && second && matchesPaneReady(sessionKey, e, next, second)) verified.push(second.seq);
        second = next;
        next = e;
      }
      if (!visible) continue;
      if (events.length >= limit) {
        from = e.seq;
        break scan;
      }
      events.push(e);
    }
    if (!chunk.more || !chunk.events.length) break;
    cursor = chunk.events[0]!.seq;
  }
  return { events: events.reverse(), ...(from !== undefined ? { from } : {}), more: from !== undefined,
    ...(verified.length ? { verifiedReadyBefore: verified.reverse() } : {}) };
}

/** One backward page of durable events as an external reader may see them (U20, DL-7). */
export function historyExternal(
  log: HistoryLog,
  sessionKey: string,
  o: { before?: number; limit?: number } = {},
): SessionHistoryPage {
  return historyPage(log, sessionKey, { ...o, tier: 'full', external: true });
}

/** A subscription's events through the U20 gate: iterate it; `close` ends it. */
export class ExternalView implements AsyncIterable<SessionEvent> {
  private readonly sub: KernelSubscription;
  /** What the log withholds, folded as far as it was read: up to `folded`, its last seq. */
  private fold: WithholdingFold;
  private folded = 0;
  /** Some event folded in is checked: from then on events go through the gate. */
  private active = false;
  /** Whether `fold` has been populated from seq 0 (`false` on clean sessions until a live checked event arrives). */
  private hydrated = false;
  private readonly waiting: SessionEvent[] = [];
  private closed = false;

  /**
   * From `fromSeq` (as `KernelContext.subscribe`). `waiting`: events before it still withheld when
   * the reader read them (`replay`), given once released, before what comes after.
   */
  constructor(
    private readonly k: ExternalSource,
    private readonly sessionKey: string,
    o: { fromSeq?: number; waiting?: readonly SessionEvent[]; preFold?: ExternalPreFold } = {},
  ) {
    if (o.preFold) {
      this.fold = o.preFold.fold;
      this.folded = o.preFold.folded;
      this.active = o.preFold.active;
      this.hydrated = true;
    } else if (typeof k.head === 'function' && !sourceHasChecked(k, sessionKey) && !(o.waiting?.length)) {
      this.fold = withholdingFold();
      this.folded = k.head(sessionKey);
      this.active = false;
      this.hydrated = false;
    } else {
      this.fold = withholdingFold();
      this.hydrated = true;
      this.read();
    }
    this.waiting.push(...(o.waiting ?? []));
    this.sub = k.subscribe(sessionKey, o.fromSeq !== undefined ? { fromSeq: o.fromSeq } : {});
  }

  /** Live ephemeral events the reader lost by reading too slowly (`KernelSubscription.dropped`). */
  get dropped(): number {
    return this.sub.dropped;
  }

  close(): void {
    this.closed = true;
    this.sub.close();
  }

  /** Fold in what the log has after `folded`. */
  private read(): void {
    for (const e of this.k.events(this.sessionKey, this.folded)) this.take(e);
  }

  /** One-time full hydration when a previously clean session receives its first live checked event. */
  private hydrate(): void {
    this.fold = withholdingFold();
    this.folded = 0;
    this.hydrated = true;
    this.read();
  }

  private take(e: SessionEvent): void {
    if (e.seq <= this.folded) return;
    this.folded = e.seq;
    this.fold.push(e);
    if (!this.active && checks(e)) this.active = true;
  }

  /**
   * The log folded up to `e` before it is decided. A durable event next in seq is folded as it
   * came; past a gap (events the subscription does not give, `internal` ones) the log is read from
   * `folded`. An ephemeral event carries the seq of the durable one before it, already folded in:
   * nothing is read for it.
   */
  private advance(e: SessionEvent): void {
    if (e.seq <= this.folded) return;
    if (!this.hydrated) {
      if (e.durability !== 'ephemeral' && e.seq === this.folded + 1) {
        if (checks(e)) this.hydrate();
        else this.folded = e.seq;
        return;
      }
      const added = this.k.events(this.sessionKey, this.folded);
      if (added.some(checks)) this.hydrate();
      else if (added.length) this.folded = added.at(-1)!.seq;
      return;
    }
    if (e.durability !== 'ephemeral' && e.seq === this.folded + 1) this.take(e);
    else this.read();
  }

  async *[Symbol.asyncIterator](): AsyncIterator<SessionEvent> {
    for await (const e of this.sub) {
      if (this.closed) return;
      this.advance(e);
      if (!this.active || (!this.waiting.length && !MAY_WITHHOLD.has(e.body.t))) {
        yield e;
        continue;
      }
      // The log as folded up to `e`: what is withheld, and what was released since.
      const w = this.fold;
      if (w.none) {
        yield* this.waiting.splice(0);
        yield e;
        continue;
      }
      const state = w.of(e);
      if (state === undefined || e.durability !== 'ephemeral') this.waiting.push(e);
      while (this.waiting.length) {
        const s = w.of(this.waiting[0]!);
        if (s === 'checking') break;
        const next = this.waiting.shift()!;
        if (s === undefined) yield next;
      }
    }
  }
}
