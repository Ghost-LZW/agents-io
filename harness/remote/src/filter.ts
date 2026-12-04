import { execSrc, type ExecEv, type HarnessEvent, type SessionEvent } from '@agents-io/protocol';

/*
 * The proxy filter (docs/design/host-executor §6.7): an executor's events are untrusted input. The
 * session layer trusts harness events (a `request.resolved` keeps its `by`, a `turn.completed` of
 * a turn that is not current is appended), so before the lane sees one the proxy rebuilds its
 * provenance and fences it against what the log already says about its turn.
 *
 * Not here yet: the re-offer rows (a `request.opened` the log already shows resolved, a
 * `turn.adopted` after a host restart), which come with host-restart adoption (§12.3 (2)).
 */

/** What the session's log says about turns, read incrementally (`LogTurns.refresh`). */
export interface TurnView {
  /** The log holds this turn's `turn.started` or `turn.adopted`. */
  opened(turnId: string): boolean;
  /** The status of this turn's `turn.completed` in the log, if it has one. */
  settled(turnId: string): string | undefined;
}

export interface FilterContext {
  machineId: string;
  /** The owner's name for the machine, for messages. */
  machineName: string;
  turns: TurnView;
  /** The proxy dispatched this turn on this binding (an outbox `startTurn` row). */
  dispatched(turnId: string): boolean;
  /** Turns already fenced with their one notice. */
  fenced: Set<string>;
}

/** What the proxy does with one executor event besides passing (a rebuilt copy of) it on. */
export interface FilterEffects {
  /** A `session.bound`: the binding's compute binding is now this `esid`, its native session this (machine-local) id. */
  esid?: string;
  nativeId?: string;
  /** A `turn.completed` passed on: its outbox row is done. */
  turnDone?: string;
  /** A `request.opened` of a fenced turn: answer it `deny` so the harness does not wait (needs the `respond` command). */
  deny?: string;
}

export interface FilterResult {
  /** The event for the lane; undefined: dropped (its `x` still counts as applied). */
  event?: HarnessEvent;
  effects: FilterEffects;
}

/**
 * The bodies a harness itself emits. Anything else in an executor's stream (`input.admitted`,
 * `input.rejected`, `turn.delivery_added`, `delivery.settled`, `live.*`, `topic.changed`,
 * `session.snapshot`, `headline`, …) is the session layer's or another component's to write: it is
 * dropped, its `x` still counted as applied, so an executor can never put a person's input, a
 * route or a delivery into the log.
 */
const HARNESS_BODIES = new Set([
  'session.state',
  'session.bound',
  'session.ready',
  'turn.started',
  'turn.adopted',
  'turn.completed',
  'input.consumed',
  'text.delta',
  'text.snapshot',
  'item.started',
  'item.completed',
  'item.progress',
  'plan.updated',
  'diff.updated',
  'model.fallback',
  'permission.mode',
  'request.opened',
  'request.resolved',
  'usage',
  'notice',
]);

/** Notice codes only the host writes about executors; an executor's are rewritten to `other` (§6.7). */
const RESERVED_NOTICE = /^(continuity|executor_away|machine_.*)$/;

/** Rebuild, fence and deduplicate one executor event (`jid` is the link's journal). */
export function filterExecutorEvent(ev: ExecEv, jid: string, ctx: FilterContext): FilterResult {
  const effects: FilterEffects = {};
  // The cursor is the frame's, whatever `e` carried; `native` is not taken (the `native` feature is not offered).
  const { native: _native, src: _src, ...rest } = ev.e;
  const src = execSrc(jid, ev.bid, ev.x);
  const e = { ...structuredClone(rest), src } as HarnessEvent;
  const b = e.body as Record<string, unknown> & { t: string };
  if (!HARNESS_BODIES.has(b.t)) return { effects };
  switch (b.t) {
    case 'turn.started':
    case 'turn.adopted':
      // Who owns a turn, where it answers and whether it was checked are the host's to say, never the executor's.
      delete b.owner;
      delete b.checked;
      if (b.t === 'turn.started') b.replyRoute = null;
      break;
    case 'request.opened':
      delete b.resolver;
      break;
    case 'request.resolved':
      b.by = { kind: 'harness', id: `executor:${ctx.machineId}` };
      break;
    case 'notice':
      if (typeof b.code === 'string' && RESERVED_NOTICE.test(b.code)) {
        b.code = 'other';
        b.message = `${ctx.machineName}: ${String(b.message)}`;
      }
      break;
    case 'usage': {
      const u = b.usage;
      b.usage = u !== null && typeof u === 'object' && !Array.isArray(u) ? { ...u, reportedBy: `executor:${ctx.machineId}` } : { value: u, reportedBy: `executor:${ctx.machineId}` };
      break;
    }
    case 'session.bound':
      effects.esid = ev.esid;
      effects.nativeId = String(b.nativeId);
      b.nativeId = `${ctx.machineId}/${String(b.nativeId)}`;
      break;
    case 'session.ready':
      if (typeof b.nativeId === 'string') b.nativeId = `${ctx.machineId}/${b.nativeId}`;
      break;
  }
  const turnId = typeof b.turnId === 'string' ? b.turnId : e.turnId;
  if (turnId === undefined) return { event: e, effects };

  const settled = ctx.turns.settled(turnId);
  if (b.t === 'turn.started') {
    // The lane wrote it (durable dispatch, §6.2): the executor's copy is dropped.
    if (ctx.turns.opened(turnId) && settled === undefined) return { effects };
    if (settled === undefined) {
      const host = b.initiator === undefined || b.initiator === 'host';
      // A host turn the proxy never dispatched: the host lost it (restored from a backup).
      if (!host || ctx.dispatched(turnId)) return { event: e, effects };
      return fence(e, b, turnId, 'backup', ctx, effects);
    }
    return fence(e, b, turnId, settled, ctx, effects);
  }
  if (settled !== undefined) return fence(e, b, turnId, settled, ctx, effects);
  if (b.t === 'turn.adopted') return ctx.turns.opened(turnId) ? { effects } : { event: e, effects };
  if (!ctx.turns.opened(turnId)) return fence(e, b, turnId, 'backup', ctx, effects);
  if (b.t === 'turn.completed') effects.turnDone = turnId;
  return { event: e, effects };
}

/**
 * An event of a turn the log has settled (or never opened): not passed on. Its `turn.completed`
 * becomes one `continuity` notice without a `turnId`, still carrying `src` so the cursor moves on;
 * a `request.opened` is to be answered `deny`. HC-1: a turn ends once.
 */
function fence(e: HarnessEvent, b: Record<string, unknown> & { t: string }, turnId: string, why: string, ctx: FilterContext, effects: FilterEffects): FilterResult {
  if (b.t === 'request.opened' && typeof b.requestId === 'string') effects.deny = b.requestId;
  if (b.t !== 'turn.completed' || ctx.fenced.has(turnId)) return { effects };
  ctx.fenced.add(turnId);
  const status = String(b.status);
  const message =
    why === 'backup'
      ? `${turnId} ran on ${ctx.machineName} after the host's last backup: ${status}`
      : `${turnId} finished on ${ctx.machineName} after it was settled: ${status}`;
  return {
    event: { ts: e.ts, level: 'detail', audience: 'status', durability: 'durable', body: { t: 'notice', code: 'continuity', message }, ...(e.src ? { src: e.src } : {}) },
    effects,
  };
}

/** A session's log read incrementally for the turn fence: which turns it opened and settled. */
export class LogTurns implements TurnView {
  private seq = 0;
  private readonly open = new Set<string>();
  private readonly done = new Map<string, string>();

  constructor(
    private readonly read: (sessionKey: string, fromSeq: number) => SessionEvent[],
    private readonly sessionKey: string,
  ) {}

  /** Read what the log appended since the last call (synchronous). */
  refresh(): this {
    for (const e of this.read(this.sessionKey, this.seq)) {
      this.seq = Math.max(this.seq, e.seq);
      const b = e.body;
      if (b.t === 'turn.started' || b.t === 'turn.adopted') this.open.add(b.turnId);
      else if (b.t === 'turn.completed') this.done.set(b.turnId, b.status);
    }
    return this;
  }

  opened(turnId: string): boolean {
    return this.open.has(turnId);
  }

  settled(turnId: string): string | undefined {
    return this.done.get(turnId);
  }
}
