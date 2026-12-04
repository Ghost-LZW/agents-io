import {
  agentInputOrigin,
  formatAddress,
  parseAddress,
  type AgentAddress,
  type ContentBlock,
  type InputCause,
  type InputRecord,
  type LoopGuardTrip,
  type Principal,
  type ReplyRoute,
  type TurnProvenance,
} from '@agents-io/protocol';

/*
 * Cause chains and the loop guard (docs/design/agent-messaging §4.3–§4.4). An input
 * an agent's turn produces carries `InputRecord.cause`: one hop more than the turn,
 * the same chain. The lane is the single checkpoint: an agent input over the hop limit,
 * or one more from a peer that already started too many turns in a session, does not
 * start a turn; it is recorded as context instead.
 */

/** Enforcement mode of the loop guard. */
export type LoopGuardMode = 'enforce' | 'observe';

/** In-memory loop guard counters (`LoopGuard.stats()`). */
export interface LoopGuardStats {
  mode: LoopGuardMode;
  observed: { total: number; hops: number; pair: number };
}

/** Hop and same-pair limits (config `policy.loopGuard`). */
export interface LoopGuardOptions {
  /** An agent input with a hop above this does not start a turn. Default 8. */
  maxHops?: number;
  /**
   * Per receiving session and peer: at most `maxTurns` turns started by that peer's agent
   * inputs within `windowMs` since the last turn a non-agent input started. Defaults 10 / 15 min.
   */
  pair?: { maxTurns?: number; windowMs?: number };
  /**
   * `'enforce'` (default): stop inputs over a limit (record as context).
   * `'observe'`: allow turns to proceed, keep counting accurately, and emit a `wouldLimit: true` observation.
   */
  mode?: LoopGuardMode;
  /**
   * Peer principal IDs exempt from the same-pair turn limit when carrying no agent cause chain
   * (e.g. a human-backed local runtime bridge where each message is a person typing).
   * May be a static list or a live getter queried at check time.
   */
  exemptPrincipals?: readonly string[] | (() => readonly string[] | undefined);
}

export const LOOP_GUARD_DEFAULTS = { maxHops: 8, pair: { maxTurns: 10, windowMs: 15 * 60_000 }, mode: 'enforce' } as const;

/**
 * The peer a same-pair count is kept for: an agent of this deployment by its name
 * (topic rotation keeps the principal), an outside sender by its channel identity.
 */
export function peerKey(input: InputRecord): string {
  const c = input.cause;
  if (c && (c.basis === 'internal' || c.basis === 'recovered')) {
    const a = parseAddress(c.peer);
    if (a) return `agent:${a.agent}`;
  }
  return c?.peer ?? input.origin.principal?.id ?? input.origin.via;
}

interface PairEntry {
  /** When each counted turn was admitted (within the window). */
  times: number[];
  /** Stopped since: every input from this peer is stopped until a non-agent input or the window passes. */
  trippedAt?: number;
}

/** One per lane: in memory (a restart clears the pair counts; the hop limit rides on the persisted cause). */
export class LoopGuard {
  readonly mode: LoopGuardMode;
  private readonly maxHops: number;
  private readonly maxTurns: number;
  private readonly windowMs: number;
  private readonly exemptStatic: ReadonlySet<string>;
  private readonly exemptGetter: (() => readonly string[] | undefined) | undefined;
  private pairs = new Map<string, PairEntry>();
  private observed = { total: 0, hops: 0, pair: 0 };

  constructor(
    o: LoopGuardOptions = {},
    private readonly now: () => number = Date.now,
  ) {
    this.mode = o.mode ?? LOOP_GUARD_DEFAULTS.mode;
    this.maxHops = Math.max(1, o.maxHops ?? LOOP_GUARD_DEFAULTS.maxHops);
    this.maxTurns = Math.max(1, o.pair?.maxTurns ?? LOOP_GUARD_DEFAULTS.pair.maxTurns);
    this.windowMs = Math.max(1, o.pair?.windowMs ?? LOOP_GUARD_DEFAULTS.pair.windowMs);
    if (typeof o.exemptPrincipals === 'function') {
      this.exemptStatic = new Set();
      this.exemptGetter = o.exemptPrincipals;
    } else {
      this.exemptStatic = new Set(o.exemptPrincipals ?? []);
      this.exemptGetter = undefined;
    }
  }

  private isExemptPrincipal(principalId: string): boolean {
    if (this.exemptStatic.has(principalId)) return true;
    const dynamic = this.exemptGetter?.();
    return dynamic !== undefined && dynamic.includes(principalId);
  }

  /** Current mode and observe-mode counters. */
  stats(): LoopGuardStats {
    return { mode: this.mode, observed: { ...this.observed } };
  }

  /**
   * An input about to start (or join) a turn: the trip if it must not (or, in `observe` mode,
   * an observation with `wouldLimit: true`), else undefined (and it is counted). Counted: agent
   * inputs, inputs of agents outside this daemon (`kind: "peer"`: clients of the external MCP
   * endpoint), and live delegations (`delegation`: the voice side's words, whose speaker nothing
   * attests — the far side of a meeting may be another agent), per peer. Only a person writing
   * here clears the pair counts: a human input with a principal (an identified person). Strangers,
   * system inputs (digests, host inputs, notices) and delegations do not: an unidentified sender
   * may be a bot the platform does not flag, and a loop must not be kept going by interleaving them.
   */
  check(input: InputRecord, o: { delegation?: boolean } = {}): LoopGuardTrip | undefined {
    const principalId = input.origin.principal?.id;
    if (principalId && this.isExemptPrincipal(principalId) && !o.delegation && input.cause === undefined) {
      return undefined;
    }
    if (!countsAsAgent(input) && !o.delegation) {
      if (isPersonHere(input)) this.pairs.clear();
      return undefined;
    }
    const hop = input.cause?.hop;
    const peer = peerKey(input);
    const t = this.now();

    if (this.mode === 'observe') {
      let e = this.pairs.get(peer);
      if (!e) {
        e = { times: [] };
        this.pairs.set(peer, e);
      }
      e.times = e.times.filter((x) => t - x < this.windowMs);
      const countBefore = e.times.length;
      e.times.push(t);

      if (hop !== undefined && hop > this.maxHops) {
        this.observed.total++;
        this.observed.hops++;
        return { tripped: 'hops', hop, limit: this.maxHops, wouldLimit: true };
      }
      if (countBefore >= this.maxTurns) {
        this.observed.total++;
        this.observed.pair++;
        return {
          tripped: 'pair',
          peer,
          count: countBefore,
          limit: this.maxTurns,
          windowMs: this.windowMs,
          ...(hop !== undefined ? { hop } : {}),
          wouldLimit: true,
        };
      }
      return undefined;
    }

    if (hop !== undefined && hop > this.maxHops) return { tripped: 'hops', hop, limit: this.maxHops };
    let e = this.pairs.get(peer);
    if (e?.trippedAt !== undefined && t - e.trippedAt >= this.windowMs) e = undefined;
    if (!e) {
      e = { times: [] };
      this.pairs.set(peer, e);
    }
    e.times = e.times.filter((x) => t - x < this.windowMs);
    const trip = (): LoopGuardTrip => ({ tripped: 'pair', peer, count: e!.times.length, limit: this.maxTurns, windowMs: this.windowMs, ...(hop !== undefined ? { hop } : {}) });
    if (e.trippedAt !== undefined) return trip();
    if (e.times.length >= this.maxTurns) {
      e.trippedAt = t;
      return trip();
    }
    e.times.push(t);
    return undefined;
  }
}

/** Inputs the loop guard counts as an agent's: this daemon's agents (`agent`) and agents outside it (`peer`). */
export function countsAsAgent(input: InputRecord): boolean {
  return input.origin.kind === 'agent' || input.origin.kind === 'peer';
}

/** What lifts the same-pair stop: an identified person (a human input with a principal), never an agent, system or unidentified sender. */
export function isPersonHere(input: InputRecord): boolean {
  return input.origin.kind === 'human' && input.origin.principal !== null;
}

/** One line for the `loop_guard` notice: what tripped, and what lifts it (or that it was observed only). */
export function loopGuardMessage(t: LoopGuardTrip, inputId: string): string {
  if (t.wouldLimit) {
    if (t.tripped === 'hops') {
      return `loop guard (observe / would_limit): input ${inputId} is hop ${t.hop} of an agent chain, over the limit of ${t.limit}; observed only, turn NOT stopped`;
    }
    const mins = Math.round((t.windowMs ?? 0) / 60_000);
    return `loop guard (observe / would_limit): ${t.peer} already started ${t.count} turns here within ${mins} min (limit ${t.limit}); input ${inputId} observed only, turn NOT stopped`;
  }
  if (t.tripped === 'hops') return `loop guard: input ${inputId} is hop ${t.hop} of an agent chain, over the limit of ${t.limit}; recorded as context, no turn started (a new message from a person starts a new chain)`;
  const mins = Math.round((t.windowMs ?? 0) / 60_000);
  return `loop guard: ${t.peer} already started ${t.count} turns here within ${mins} min (limit ${t.limit}); input ${inputId} recorded as context, no turn started (lifts when a person writes here, or after ${mins} min)`;
}

/** What a turn's chain is, as recorded in its provenance. */
export type TurnCause = NonNullable<TurnProvenance['cause']>;

/**
 * The chain a turn sits in: its triggering input with the highest hop (an input without
 * a known hop counts as 0, the root of its own chain). Undefined for a turn without inputs.
 */
export function turnCause(inputs: InputRecord[]): TurnCause | undefined {
  let best: InputRecord | undefined;
  let hop = 0;
  for (const i of inputs) {
    const h = i.cause?.hop ?? 0;
    if (best === undefined || h > hop) {
      best = i;
      hop = h;
    }
  }
  if (!best) return undefined;
  const linked = best.cause?.hop !== undefined;
  return {
    hop,
    chain: linked ? (best.cause!.chain ?? best.inputId) : best.inputId,
    rootPrincipal: linked ? (best.cause!.rootPrincipal ?? null) : (best.origin.principal?.id ?? null),
  };
}

/** A turn of this deployment that produced an input (what `causeFrom` needs to know about it). */
export interface ProducingTurn {
  from: AgentAddress;
  turnId: string;
  /** The turn's provenance (its chain and flags), when still known. */
  provenance?: Pick<TurnProvenance, 'external' | 'watched' | 'group' | 'cause'>;
}

/** The cause of an input a turn produced: one hop more, the same chain, the turn's flags carried over (never laundered). */
export function causeFrom(t: ProducingTurn, basis: 'internal' | 'recovered'): InputCause {
  const c = t.provenance?.cause;
  const p = t.provenance;
  return {
    peer: formatAddress(t.from),
    basis,
    hop: (c?.hop ?? 0) + 1,
    ...(c ? { chain: c.chain } : {}),
    from: { sessionKey: t.from.sessionKey, turnId: t.turnId },
    rootPrincipal: c?.rootPrincipal ?? null,
    ...(p ? { carried: { external: p.external, watched: p.watched, group: p.group } } : {}),
  };
}

/**
 * An input one of this deployment's agents sends to another session, stamped by the
 * daemon: kind `agent`, the agent's principal, evidence `daemon`, `via` = the sending
 * session, and the cause one hop past the sending turn (basis `internal`). For the
 * agent-messaging tools (`agent_send`, `agent_run`); the stamp is never the client's.
 */
export function agentInput(a: {
  inputId: string;
  turn: ProducingTurn;
  content: ContentBlock[];
  replyRoute: ReplyRoute | null;
  /** Default `agent:<agent>`; a host identity map may name another (never an owner). */
  principal?: Principal;
  channelContext?: InputRecord['channelContext'];
}): InputRecord {
  const cause = causeFrom(a.turn, 'internal');
  return {
    inputId: a.inputId,
    origin: agentInputOrigin(a.turn.from, a.principal),
    content: a.content,
    replyRoute: a.replyRoute,
    cause,
    source: {
      kind: 'agent_send',
      ...(cause.chain !== undefined ? { chainId: cause.chain } : {}),
      ...(cause.hop !== undefined ? { hop: cause.hop } : {}),
    },
    channelContext: { ...(a.channelContext ?? {}) },
  };
}
