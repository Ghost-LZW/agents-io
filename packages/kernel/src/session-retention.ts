import type { LogFn } from './gateway.js';

/*
 * What the host archives by itself (INVARIANTS SR-1, config `sessionRetention`), the same for every kind of session
 * (decision 68: nothing here asks who started it or where it runs):
 *
 * 1. Dead at start: its harness is gone (known not running), it had turns and none of them completed but failed, and
 *    nothing happened in it for `deadAfterMs` (default 10 min). Archived, and its upstream told once (a `notice`
 *    `session.archived`, routed by the default notice-upstream rule like any session notice).
 * 2. Ended: its harness is gone and nothing happened in it for `endedAfterMs` (default 3 days, what xm shows as
 *    recently ended). Archived with a quiet record (an IO item that went to nobody).
 * 3. Never by this: a session with a role, a harness that runs or cannot be told, an open request, queued input
 *    (its own or a tell or ask waiting for it), a live wait on it or of it, a retire in progress, the owner's session,
 *    the local default session, a backend's (keyed by its id) or the owner's feed, a session a binding names, one a channel conversation feeds, one
 *    `keep` lists. A session put back by hand (`aio unarchive`, not by a message) is not dead at start any more: only
 *    rule 2 applies to it, counted from when it was put back.
 *
 * "Nothing happened" counts from the latest of its last event (`lastAt`), its end and its put-back. An archive here is
 * `archiveSession` as a host (`by: "host:retention"`, with `reason` and `why`): never a deletion, reversible.
 */

export const DAY_MS = 86_400_000;
export const DEFAULT_RETENTION_SWEEP_MS = 60_000;

export type RetentionRule = 'dead_at_start' | 'ended';

/** Why a session is never archived by retention now (the first that holds). */
export type RetentionKeep =
  | 'role'
  | 'configured'
  | 'owner_feed'
  | 'channel'
  | 'keep_listed'
  | 'retiring'
  | 'parked'
  | 'running'
  | 'running_unknown'
  | 'open_request'
  | 'queued'
  | 'waiter'
  | 'quiet_too_short';

/** What a sweep knows of a session, gathered by the host. */
export interface RetentionFacts {
  /** Set when one of rule 3's exceptions holds (checked first). */
  keep?: RetentionKeep;
  /** Whether a process of its harness holds it now; undefined: cannot be told (its machine away, nothing observed). */
  running: boolean | undefined;
  /** When something last happened in it: the latest of its last event, its end, and its put-back by hand. */
  quietSince: number;
  /** Turns started, and of those how many completed other than `failed` (undefined: not read; only rule 1 needs it). */
  turns?: { started: number; completedOk: number };
  /** It was put back by hand (`aio unarchive`): rule 1 no longer applies. */
  putBackByHand?: boolean;
}

export interface RetentionLimits {
  /** Rule 1's window, ms; 0: off. */
  deadAfterMs: number;
  /** Rule 2's window, ms; 0: off. */
  endedAfterMs: number;
}

export type RetentionVerdict = { archive: true; rule: RetentionRule; why: string } | { archive: false; keep: RetentionKeep | 'not_dead' };

function span(ms: number): string {
  if (ms >= DAY_MS && ms % DAY_MS === 0) return `${ms / DAY_MS} day${ms === DAY_MS ? '' : 's'}`;
  if (ms >= 3_600_000 && ms % 3_600_000 === 0) return `${ms / 3_600_000} h`;
  if (ms >= 60_000) return `${Math.round(ms / 60_000)} min`;
  return `${Math.round(ms / 1000)} s`;
}

/** Rule 1 and rule 2 over what the host gathered (pure). */
export function retentionVerdict(f: RetentionFacts, limits: RetentionLimits, now: number): RetentionVerdict {
  if (f.keep) return { archive: false, keep: f.keep };
  if (f.running === true) return { archive: false, keep: 'running' };
  if (f.running === undefined) return { archive: false, keep: 'running_unknown' };
  const quiet = now - f.quietSince;
  const dead = !f.putBackByHand && f.turns !== undefined && f.turns.started > 0 && f.turns.completedOk === 0;
  if (dead && limits.deadAfterMs > 0 && quiet >= limits.deadAfterMs) {
    const n = f.turns!.started;
    return { archive: true, rule: 'dead_at_start', why: `its harness is gone and it never completed a turn (${n === 1 ? 'its one turn' : `all ${n} turns`} failed); nothing happened in it for ${span(quiet)}` };
  }
  if (limits.endedAfterMs > 0 && quiet >= limits.endedAfterMs) {
    return { archive: true, rule: 'ended', why: `its harness is gone and nothing happened in it for ${span(quiet)} (over ${span(limits.endedAfterMs)}), with nothing queued, asked or waited on` };
  }
  return { archive: false, keep: dead || limits.endedAfterMs > 0 ? 'quiet_too_short' : 'not_dead' };
}

export interface SessionRetentionOptions {
  /** The limits now (read at every sweep: a changed config applies at the next). */
  limits(): RetentionLimits;
  /** One sweep over every session not archived (the host's: gather facts, decide, archive); answers how many it archived by each rule. */
  sweepOnce(now: number): Promise<{ deadAtStart: number; ended: number }>;
  log: LogFn;
  /** How often (default 1 min; 0: never by itself). */
  sweepEveryMs?: number;
  now?: () => number;
}

/** The limits of `SessionRetention` a test may override (`GatewayOptions.sessionRetention`). */
export type SessionRetentionTiming = Pick<SessionRetentionOptions, 'sweepEveryMs' | 'now'>;

/** Runs the host's sweeps, one at a time, and keeps what they did for `aio status`. */
export class SessionRetention {
  private readonly now: () => number;
  private readonly timer: NodeJS.Timeout | undefined;
  private running: Promise<{ deadAtStart: number; ended: number }> | undefined;
  private closed = false;
  readonly sweepEveryMs: number;
  lastSweepAt: number | undefined;
  readonly archived = { deadAtStart: 0, ended: 0 };

  constructor(private readonly o: SessionRetentionOptions) {
    this.now = o.now ?? Date.now;
    this.sweepEveryMs = o.sweepEveryMs ?? DEFAULT_RETENTION_SWEEP_MS;
    if (this.sweepEveryMs > 0) {
      this.timer = setInterval(() => void this.sweep(), this.sweepEveryMs);
      this.timer.unref?.();
    }
  }

  /** One sweep now (a sweep already running is answered instead of starting another); never throws. */
  sweep(): Promise<{ deadAtStart: number; ended: number }> {
    if (this.closed) return Promise.resolve({ deadAtStart: 0, ended: 0 });
    if (this.running) return this.running;
    const l = this.o.limits();
    if (l.deadAfterMs <= 0 && l.endedAfterMs <= 0) return Promise.resolve({ deadAtStart: 0, ended: 0 });
    const at = this.now();
    this.running = this.o
      .sweepOnce(at)
      .then(
        (r) => {
          this.lastSweepAt = at;
          this.archived.deadAtStart += r.deadAtStart;
          this.archived.ended += r.ended;
          if (r.deadAtStart || r.ended) this.o.log('info', `retention: archived ${r.deadAtStart} dead at start, ${r.ended} ended`);
          return r;
        },
        (e: unknown) => {
          this.o.log('warn', `retention: sweep failed: ${(e as Error)?.message ?? String(e)}`);
          return { deadAtStart: 0, ended: 0 };
        },
      )
      .finally(() => {
        this.running = undefined;
      });
    return this.running;
  }

  close(): void {
    this.closed = true;
    if (this.timer) clearInterval(this.timer);
  }
}
