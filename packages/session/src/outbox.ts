import {
  normalizeDeliverRoute,
  redactLine,
  restoreEachAsync,
  routeKey,
  type OutboundKind,
  type OutboundStatus,
  type ChannelAdapter,
  type Policy,
  type RenderedMessage,
  type ReplyCheck,
  type ReplyRoute,
  type RestoreFailure,
  type SendOp,
  type SendResult,
  type TurnContext,
} from '@agents-io/protocol';
import type { Hub } from './hub.js';

/** Maximum UTF-16 length of a persisted outbox recovery preview. */
export const OUTBOX_PREVIEW_MAX_CHARS = 240;

/**
 * Sanitize and bound outbound text for crash-recovery notices: collapses whitespace,
 * strips credential-like tokens via `redactLine`, and truncates to `<= 240` UTF-16 units.
 */
export function sanitizeOutboxPreview(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const collapsed = raw.replace(/[\r\n\t]+/g, ' ');
  const cleaned = redactLine(collapsed).trim();
  if (!cleaned) return undefined;
  if (cleaned.length <= OUTBOX_PREVIEW_MAX_CHARS) return cleaned;
  let end = OUTBOX_PREVIEW_MAX_CHARS - 1;
  const cu = cleaned.charCodeAt(end - 1);
  if (cu >= 0xd800 && cu <= 0xdbff) end -= 1;
  return `${cleaned.slice(0, end)}…`;
}

/** Idempotent edit/finalize target persisted in an in-flight mark for crash recovery. */
export interface OutboxEditRecovery {
  providerMessageId: string;
  kind: 'edit' | 'finalize';
}

export type DeliveryStatus = OutboundStatus;

export interface DeliveryRecord {
  operationId: string;
  sessionKey: string;
  route: ReplyRoute;
  status: DeliveryStatus;
  replyCheck?: ReplyCheck;
  attempts: number;
  providerMessageId?: string;
  /** Every platform message the send produced, in order, when the adapter split it (`SendResult.providerMessageIds`). */
  providerMessageIds?: string[];
  /** The platform thread (topic) the message is in, when the adapter reports one (`SendResult.providerThreadId`). */
  providerThreadId?: string;
  /** Canonical platform conversation id when the adapter reports one (`SendResult.providerConversationId`). */
  providerConversationId?: string;
  /** The person a user-handle target named, when the adapter reports them (`SendResult.providerPerson`). */
  providerPerson?: { channelUserId: string; displayName?: string };
  error?: string;
  /** `held` (and a denied exit check): why, as the agent is told (never content). */
  reason?: string;
  /** `rejected` by the exit check (`deny`, U20): never sent; taken like `held` by readers and the agent. */
  denied?: true;
}

/** The exit check's answer (U20): `hold` = not sent, the host takes it. */
export interface ExitVerdict {
  verdict: 'allow' | 'deny' | 'hold';
  reason?: string;
}

/**
 * An attempt that has started and not settled yet. Written before the adapter is
 * called, so a process that dies mid-send leaves it behind: on restart `recoverAsync`
 * replays once only when the channel declares `outboundDedup` within its window (or for
 * an idempotent `edit`/`finalize` on an edit-capable channel), and otherwise settles it
 * as `unknown` without resending.
 */
export interface InFlightDelivery {
  operationId: string;
  sessionKey: string;
  route: ReplyRoute;
  turnId?: string;
  /** The inputs it answers, when no turn made it (`Delivery.inputIds`): kept for its settlement after a restart. */
  inputIds?: string[];
  /**
   * What `OutboxOptions.atSend` took when the delivery started (JSON data, e.g. who sent it), kept
   * so that a settlement after a restart hands it to `onSettled` too. Absent when it took nothing.
   */
  atSend?: unknown;
  /** What the send was (U20): its settlement after a restart says so too. */
  kind?: OutboundKind;
  requestId?: string;
  checked?: true;
  /** Message payload kept for crash-recovery replay (dedup-capable `send` or `edit`/`finalize`). */
  msg?: RenderedMessage;
  /** A checked quote must never become an ordinary send on retry or restart. */
  ifUnanswered?: true;
  /** Sender identity (`SendOp.as`) kept for crash-recovery replay. */
  as?: string;
  /** Out-of-band cause chain (`SendOp.cause`) kept for crash-recovery replay. */
  cause?: SendOp['cause'];
  /** Sanitized, bounded (<= 240 chars) summary included in uncertain-delivery notices. */
  preview?: string;
  /** Idempotent edit/finalize target for crash-recovery replay when `caps.edit === true`. */
  edit?: OutboxEditRecovery;
  /** Internal flag: suppress emitting an uncertain-delivery notice if this send settles `unknown` after a crash. */
  suppressUncertainNotice?: true;
  /** The attempt that was started (1-based). */
  attempts: number;
  startedAt: number;
}

/**
 * Where deliveries are remembered: settled outcomes and in-flight marks. Must be
 * durable for idempotency across restarts (the daemon keeps it in its SQLite records).
 */
export interface OutboxStore {
  /** The settled outcome of an operation. */
  get(operationId: string): DeliveryRecord | undefined;
  /** Settle: write the outcome and drop the operation's in-flight mark. */
  put(rec: DeliveryRecord): void;
  /** Mark an attempt as started, before the adapter is called (replaces an earlier mark). */
  begin(rec: InFlightDelivery): void;
  /** The in-flight mark of an operation that has no settled outcome. */
  inFlight(operationId: string): InFlightDelivery | undefined;
  /** Every in-flight mark that has no settled outcome. */
  allInFlight(): InFlightDelivery[];
}

export class MemoryOutboxStore implements OutboxStore {
  private m = new Map<string, DeliveryRecord>();
  private f = new Map<string, InFlightDelivery>();
  get(id: string) {
    return this.m.get(id);
  }
  put(rec: DeliveryRecord) {
    this.m.set(rec.operationId, rec);
    this.f.delete(rec.operationId);
  }
  begin(rec: InFlightDelivery) {
    this.f.set(rec.operationId, rec);
  }
  inFlight(id: string) {
    return this.m.has(id) ? undefined : this.f.get(id);
  }
  allInFlight() {
    return [...this.f.values()].filter((r) => !this.m.has(r.operationId));
  }
}

/** Throw this (or any error with `retryable: false`) from an attempt to stop retrying. */
export class DeliveryRejected extends Error {
  readonly retryable = false;
}

export interface OutboxOptions {
  /** Where `delivery.settled` events are written. */
  hub?: Hub;
  store?: OutboxStore;
  /**
   * The store and `onSettled` write into the hub log's database, on the same connection (the
   * daemon's records and SQLite log): a settlement — the outcome, what `onSettled` writes and
   * `delivery.settled` — then commits as one transaction (`Hub.batch`) or not at all. One
   * that fails (any of the three throws, `onSettled` included, or a crash in the middle)
   * leaves the in-flight mark, which `recover` (or the next `deliver` of that id) settles as
   * `unknown`. A refusal of the outbound check (`policy`) is settled before any attempt, with no
   * mark: when that settlement fails nothing is recorded, the caller gets the error, and the
   * next `deliver` of that id checks again (nothing was sent). Unset, or on a hub whose log has
   * no transactions (`SessionLog.transaction`), each of the three commits on its own and
   * `onSettled` is best effort. Leave it unset for a store on another connection: it would wait
   * for the log's lock.
   */
  atomic?: boolean;
  /** Checked when a delivery names the turn it comes from (agent-initiated sends). */
  policy?: Pick<Policy, 'outbound'>;
  maxAttempts?: number;
  baseDelayMs?: number;
  maxDelayMs?: number;
  /**
   * Upper bound of one attempt (default 60 s). An attempt that runs out settles as
   * `unknown` without a retry: the platform may have received it.
   */
  attemptTimeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
  /**
   * Every settled outcome of a delivery (not a duplicate answered from the store), e.g. to
   * index which turn sent which platform message (agent-messaging §4.3.3) and to explain a
   * side effect by its operationId. Errors are ignored, except with `atomic`: there what it
   * writes is part of the settlement, and its error fails the settlement (rolled back, rethrown).
   * `atSend` is what `OutboxOptions.atSend` took, also for a mark settled later (`recover`).
   */
  onSettled?: (d: Pick<Delivery, 'sessionKey' | 'turnId' | 'inputIds' | 'kind' | 'requestId' | 'checked'>, rec: DeliveryRecord, atSend?: unknown) => void;
  /**
   * Taken once when a delivery starts (send time), handed back to `onSettled` as `atSend`:
   * what the sending turn was then (its provenance), or who sent it, which may be gone by the
   * time the delivery settles (the lane closed, the process restarted). Kept in the in-flight
   * mark (`InFlightDelivery.atSend`), so it must be JSON data for a store that persists marks.
   * Errors are ignored.
   */
  atSend?: (d: Pick<Delivery, 'operationId' | 'sessionKey' | 'turnId'>) => unknown;
  /** The chain position an agent-authored send (`as` set) carries out-of-band (`SendOp.cause`). */
  causeOf?: (d: Delivery) => SendOp['cause'] | undefined;
  /**
   * The exit check of a delivery that says what it is (`Delivery.kind`, U20), after `policy`:
   * `undefined` = no check applies (sent as before). `hold` settles `held`, `deny` `rejected`;
   * a throw denies.
   */
  exit?: (d: Delivery) => Promise<ExitVerdict | undefined> | undefined;
  /** Settlements carry `kind`, `turnId`, `requestId` (an `outbound.scoped` host is declared, U20). */
  detailed?: () => boolean;
}

export interface Delivery {
  operationId: string;
  sessionKey: string;
  route: ReplyRoute;
  turnId?: string;
  /**
   * The inputs a delivery no turn made answers (a system reply to a command), for `onSettled`;
   * kept in the in-flight mark, so a settlement after a restart has them too.
   */
  inputIds?: string[];
  /**
   * The turn this send comes from. When given, `Policy.outbound` must allow the
   * destination. Leave out for the turn's own reply route rendering.
   */
  from?: TurnContext | null;
  /** What this send is (U20): asked of `OutboxOptions.exit` and carried by the settlement when detailed. */
  kind?: OutboundKind;
  /** The card's request (`question` / `request`). */
  requestId?: string;
  /** What the exit check sees; `send` defaults it to the message. */
  content?: RenderedMessage;
  /** The turn's reply on a route the turn started checked on (`turn.started.checked`, U20). */
  checked?: boolean;
  /** `kind` is only for the settlement: the exit check already ran (or does not apply, e.g. closing a card). */
  exitChecked?: boolean;
  /** Optional message payload persisted in the in-flight mark for crash-recovery replay. */
  msg?: RenderedMessage;
  /** Ask the adapter to check for a prior own reply just before writing. */
  ifUnanswered?: true;
  /** Optional sender identity (`SendOp.as`) persisted in the in-flight mark for crash-recovery replay. */
  as?: string;
  /** Optional cause chain (`SendOp.cause`) persisted in the in-flight mark for crash-recovery replay. */
  cause?: SendOp['cause'];
  /** Optional preview text (sanitized and bounded to <= 240 chars before persistence). */
  preview?: string;
  /** Optional idempotent edit/finalize target for crash-recovery replay when `caps.edit === true`. */
  edit?: OutboxEditRecovery;
  /** Internal flag: suppress emitting an uncertain-delivery notice if this send settles `unknown` after a crash. */
  suppressUncertainNotice?: true;
}

export interface OutboxRecoverOptions {
  /**
   * Resolve the exact running channel adapter for `(route.channel, route.account)`.
   * Must enforce `DL-4` multi-account isolation (never fall back to another account).
   */
  resolveChannel: (route: ReplyRoute) => ChannelAdapter | undefined;
  /**
   * Called when an interrupted delivery settles as `'unknown'` after a crash, unless
   * `record.suppressUncertainNotice === true`.
   */
  onUncertain?: (record: InFlightDelivery, settled: DeliveryRecord) => void | Promise<void>;
  /** Clock override for checking `outboundDedup.windowMs` expiration (default `Date.now`). */
  now?: () => number;
  /** Per-replay timeout in ms (default `OutboxOptions.attemptTimeoutMs ?? 60_000`). */
  attemptTimeoutMs?: number;
  /** Logger for per-row restore failures during startup recovery. */
  log?: (level: 'info' | 'warn' | 'error', msg: string) => void;
  /** Callback for per-row restore failures during startup recovery. */
  onRestoreFailure?: (failure: RestoreFailure) => void;
}

/**
 * Delivery obligations: one operationId produces at most one settled outcome, and
 * the attempt runs again only while the outcome is still open. Each attempt is
 * marked in flight in the store before the adapter is called; a mark left by a
 * process that died is settled as `unknown` (by `recover`, or by the next
 * `deliver` of that id) and never replayed. Retries use exponential backoff; an
 * outcome that stays unclear (retries run out, an attempt times out) is `unknown`.
 * A settlement that throws is not a failed attempt: the error reaches the caller,
 * nothing is sent again, and with `atomic` nothing of it is kept but the in-flight
 * mark (settled `unknown` like a crash's, with an error that says what happened). An
 * outbound refusal has no mark (nothing was attempted): its failed settlement leaves
 * nothing, and the next `deliver` of that id checks again.
 */
export class Outbox {
  private readonly store: OutboxStore;
  private inflight = new Map<string, Promise<DeliveryRecord>>();
  /** Operations whose settlement failed in this process: why, for the error their in-flight mark is settled with. */
  private unrecorded = new Map<string, string>();
  private draining = false;
  private closed = false;
  private wake!: () => void;
  /** Resolves when stopping begins: retries waiting in backoff stop waiting. */
  private readonly stopping = new Promise<void>((r) => (this.wake = r));

  constructor(private readonly o: OutboxOptions = {}) {
    this.store = o.store ?? new MemoryOutboxStore();
  }

  /** The settled outcome of an operation (one in flight has none yet). */
  get(operationId: string): DeliveryRecord | undefined {
    return this.store.get(operationId);
  }

  /** Join an operation already being sent, without choosing a second reply policy. */
  pending(operationId: string): Promise<DeliveryRecord> | undefined {
    return this.inflight.get(operationId);
  }

  deliver(d: Delivery, attempt: (n: number, cause?: SendOp['cause']) => Promise<SendResult | void>): Promise<DeliveryRecord> {
    const done = this.store.get(d.operationId);
    if (done) return Promise.resolve(done);
    const running = this.inflight.get(d.operationId);
    if (running) return running;
    // Nothing is sent and nothing recorded: the store may be closed already.
    if (this.closed) return Promise.resolve({ operationId: d.operationId, sessionKey: d.sessionKey, route: d.route, status: 'rejected', attempts: 0, error: 'outbox closed' });
    // Marked in flight by an earlier process (not recovered yet): unknown, never resent.
    const stale = this.store.inFlight(d.operationId);
    if (stale) return Promise.resolve(this.settleStale(stale));
    const p = this.run(d, attempt).finally(() => this.inflight.delete(d.operationId));
    this.inflight.set(d.operationId, p);
    return p;
  }

  /** `deliver` around `adapter.send`. The adapter also gets the operationId for its own dedup. */
  send(adapter: ChannelAdapter, d: Delivery & { msg: RenderedMessage; as?: string }): Promise<DeliveryRecord> {
    const delivery: Delivery = {
      ...d,
      ...(d.kind !== undefined && d.content === undefined ? { content: d.msg } : {}),
      ...(d.preview === undefined && !d.ifUnanswered ? { preview: d.msg.text } : {}),
    };
    return this.deliver(delivery, (_n, cause) => sendAttempt(adapter, d, d.msg, cause));
  }

  /**
   * Settle every in-flight mark an earlier process left (the platform may or may
   * not have received it) as `unknown`, with `delivery.settled` in its session.
   * Nothing is resent. Synchronous fallback for callers without async recovery.
   */
  recover(): DeliveryRecord[] {
    return this.store
      .allInFlight()
      .filter((r) => !this.inflight.has(r.operationId))
      .map((r) => this.settleStale(r));
  }

  /**
   * Crash-recovery pass at daemon startup (after channels initialize for outbound use).
   * Registers every stale `operationId` in `this.inflight` synchronously before awaiting so
   * concurrent `deliver`/`send` calls join the same outcome instead of duplicating work.
   *
   * Replays **once** (guarded by `attemptTimeoutMs`, respecting exact `(channel, account)`
   * isolation via `resolveChannel`) only when:
   * - `edit` + `providerMessageId` + `msg` are present and `caps.edit === true`, OR
   * - `msg` is present and `caps.outboundDedup.windowMs > 0` with `now - startedAt <= windowMs`.
   *
   * Otherwise settles `'unknown'` without resending and invokes `onUncertain(record, settled)`
   * unless `record.suppressUncertainNotice === true`.
   */
  async recoverAsync(opts: OutboxRecoverOptions): Promise<DeliveryRecord[]> {
    if (this.closed) return [];
    const stale = this.store.allInFlight().filter((r) => !this.inflight.has(r.operationId));
    if (!stale.length) return [];
    const out: DeliveryRecord[] = [];
    await restoreEachAsync(
      stale,
      async (r) => {
        const p = this.recoverOne(r, opts).finally(() => this.inflight.delete(r.operationId));
        this.inflight.set(r.operationId, p);
        out.push(await p);
      },
      {
        kind: 'outbox',
        keyOf: (r) => r.operationId,
        sessionKeyOf: (r) => r.sessionKey,
        ...(opts.log ? { log: opts.log } : {}),
        ...(opts.onRestoreFailure ? { onFailure: opts.onRestoreFailure } : {}),
      },
    );
    return out;
  }

  /**
   * Stopping: no more retries (a delivery waiting for one settles `unknown` now),
   * and wait at most `ms` for the attempts that are running. One still running
   * after that keeps its in-flight mark and the next `recover` settles it.
   */
  async drain(ms: number): Promise<void> {
    this.draining = true;
    this.wake();
    const all = Promise.all([...this.inflight.values()].map((p) => p.catch(() => undefined)));
    let t: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([all, new Promise((r) => (t = setTimeout(r, ms)))]);
    clearTimeout(t);
  }

  /** The store and the log are about to close: nothing is written any more, new deliveries are refused. */
  close(): void {
    this.draining = true;
    this.closed = true;
    this.wake();
  }

  /**
   * An in-flight mark nobody is running: left by an earlier process, or by a settlement that
   * failed in this one. Unknown either way (the platform may have it), never resent.
   */
  private settleStale(r: InFlightDelivery, detail?: string): DeliveryRecord {
    const failed = this.unrecorded.get(r.operationId);
    const rec = this.settle(
      deliveryMetaOf(r),
      {
        operationId: r.operationId,
        sessionKey: r.sessionKey,
        route: r.route,
        status: 'unknown',
        attempts: r.attempts,
        error:
          failed !== undefined
            ? `recording its outcome failed in this process (${failed}); not resent`
            : detail ?? 'in flight when the previous process stopped; not resent',
      },
      r.atSend,
    );
    this.unrecorded.delete(r.operationId);
    return rec;
  }

  private async notifyUncertain(opts: OutboxRecoverOptions, r: InFlightDelivery, settled: DeliveryRecord): Promise<void> {
    if (this.closed || r.suppressUncertainNotice || !opts.onUncertain) return;
    try {
      await opts.onUncertain(r, settled);
    } catch {
      // best effort: recovery must still complete for all remaining in-flight records
    }
  }

  private async recoverOne(r: InFlightDelivery, opts: OutboxRecoverOptions): Promise<DeliveryRecord> {
    if (this.closed) {
      return { operationId: r.operationId, sessionKey: r.sessionKey, route: r.route, status: 'rejected', attempts: r.attempts, error: 'outbox closed' };
    }
    const already = this.store.get(r.operationId);
    if (already) return already;
    // A settlement that failed in THIS process already finished its adapter attempt: never replay (DL-1).
    if (this.unrecorded.has(r.operationId)) {
      const failed = this.unrecorded.get(r.operationId)!;
      const candidate: DeliveryRecord = {
        operationId: r.operationId,
        sessionKey: r.sessionKey,
        route: r.route,
        status: 'unknown',
        attempts: r.attempts,
        error: `recording its outcome failed in this process (${failed}); not resent`,
      };
      await this.notifyUncertain(opts, r, candidate);
      return this.settleStale(r);
    }

    const now = opts.now ?? Date.now;
    const timeout = opts.attemptTimeoutMs ?? this.o.attemptTimeoutMs ?? 60_000;
    const adapter = opts.resolveChannel(r.route);
    let caps: ReturnType<ChannelAdapter['caps']> | undefined;
    if (adapter) {
      try {
        caps = adapter.caps(r.route.account);
      } catch {
        caps = undefined;
      }
    }

    let replay: (() => Promise<SendResult | void>) | undefined;
    let skipReason: string | undefined;

    if (!adapter || !caps) {
      skipReason = 'in flight when the previous process stopped (channel unavailable); not resent';
    } else if (r.ifUnanswered && (r.edit || !canCheckReply(adapter, r.route))) {
      skipReason = 'in flight when the previous process stopped (reply check unavailable); not resent';
    } else if (r.edit !== undefined) {
      if (r.edit.providerMessageId && r.msg !== undefined && caps.edit === true) {
        // Bound `finalize` replays by `outboundDedup.windowMs` when declared so a channel that emits
        // overflow messages on finalize cannot send un-deduplicable overflow past its platform dedup TTL.
        const finalizeExpired =
          r.edit.kind === 'finalize' &&
          caps.outboundDedup !== undefined &&
          caps.outboundDedup.windowMs > 0 &&
          (!Number.isFinite(r.startedAt) || now() - r.startedAt > caps.outboundDedup.windowMs);
        if (finalizeExpired) {
          skipReason = 'in flight when the previous process stopped (dedup window expired); not resent';
        } else if (r.edit.kind === 'finalize' && typeof adapter.finalize === 'function') {
          const msg = r.msg;
          const id = r.edit.providerMessageId;
          replay = async () => {
            await adapter.finalize!(r.route, id, msg);
            return { providerMessageId: id };
          };
        } else if (typeof adapter.edit === 'function') {
          const msg = r.msg;
          const id = r.edit.providerMessageId;
          replay = async () => {
            await adapter.edit!(r.route, id, msg, {
              operationId: r.operationId,
              sequence: now(),
              ...(r.as !== undefined ? { as: r.as } : {}),
              ...(r.cause ? { cause: r.cause } : {}),
              replay: true,
            });
            return { providerMessageId: id };
          };
        } else {
          skipReason = 'in flight when the previous process stopped (channel cannot edit); not resent';
        }
      } else {
        skipReason = 'in flight when the previous process stopped (edit payload unavailable or channel cannot edit); not resent';
      }
    } else if (r.msg === undefined) {
      skipReason = 'in flight when the previous process stopped; not resent';
    } else if (!caps.outboundDedup || !(caps.outboundDedup.windowMs > 0)) {
      skipReason = 'in flight when the previous process stopped (channel does not support outbound dedup); not resent';
    } else if (!Number.isFinite(r.startedAt) || now() - r.startedAt > caps.outboundDedup.windowMs) {
      skipReason = 'in flight when the previous process stopped (dedup window expired); not resent';
    } else {
      const msg = r.msg;
      replay = () => sendAttempt(adapter, r, msg, r.cause, true);
    }

    if (!replay) {
      const candidate: DeliveryRecord = {
        operationId: r.operationId,
        sessionKey: r.sessionKey,
        route: r.route,
        status: 'unknown',
        attempts: r.attempts,
        error: skipReason ?? 'in flight when the previous process stopped; not resent',
      };
      // Notify before deleting the in-flight mark so a crash between the two cannot lose the notice
      // (callers such as `addOwnerNotice` are idempotent by operationId).
      await this.notifyUncertain(opts, r, candidate);
      return this.settleStale(r, skipReason);
    }

    let res: SendResult | void | typeof TIMED_OUT = undefined;
    let replayErr: unknown;
    let threw = false;
    try {
      res = await withTimeout(Promise.resolve().then(replay), timeout);
    } catch (err) {
      replayErr = err;
      threw = true;
    }

    // Settlement stays outside the replay try/catch (DL-1).
    const meta = deliveryMetaOf(r);
    const attempts = r.attempts + 1;
    const settleRecovered = (rec: DeliveryRecord): DeliveryRecord => {
      try {
        return this.settle(meta, rec, r.atSend);
      } catch (err) {
        let marked = true;
        try {
          marked = this.store.inFlight(r.operationId) !== undefined;
        } catch {
          // keep reason
        }
        if (marked) this.unrecorded.set(r.operationId, err instanceof Error ? err.message : String(err));
        throw err;
      }
    };

    if (threw) {
      const errMsg = attemptError(r, replayErr);
      // A refusal on replay says nothing about the interrupted attempt.
      if (!r.ifUnanswered && (replayErr as { retryable?: unknown })?.retryable === false) {
        return settleRecovered({
          operationId: r.operationId,
          sessionKey: r.sessionKey,
          route: r.route,
          status: 'rejected',
          attempts,
          error: errMsg,
        });
      }
      const settled = settleRecovered({
        operationId: r.operationId,
        sessionKey: r.sessionKey,
        route: r.route,
        status: 'unknown',
        attempts,
        error: `recovery replay failed: ${errMsg}`,
      });
      if (this.closed) return settled;
      await this.notifyUncertain(opts, r, settled);
      return settled;
    }

    if (res === TIMED_OUT) {
      const settled = settleRecovered({
        operationId: r.operationId,
        sessionKey: r.sessionKey,
        route: r.route,
        status: 'unknown',
        attempts,
        error: `recovery replay timed out after ${timeout} ms`,
      });
      if (this.closed) return settled;
      await this.notifyUncertain(opts, r, settled);
      return settled;
    }

    return settleRecovered({
      operationId: r.operationId,
      sessionKey: r.sessionKey,
      route: r.route,
      status: 'delivered',
      attempts,
      ...sentCheck(r, res),
      ...(res && res.providerMessageId !== undefined ? { providerMessageId: res.providerMessageId } : {}),
      ...(res && res.providerMessageIds?.length ? { providerMessageIds: [...res.providerMessageIds] } : {}),
      ...(res && res.providerThreadId !== undefined ? { providerThreadId: res.providerThreadId } : {}),
      ...(res && res.providerConversationId !== undefined ? { providerConversationId: res.providerConversationId } : {}),
      ...(res && res.providerPerson !== undefined ? { providerPerson: { ...res.providerPerson } } : {}),
    });
  }

  private async run(d: Delivery, attempt: (n: number, cause?: SendOp['cause']) => Promise<SendResult | void>): Promise<DeliveryRecord> {
    const max = this.o.maxAttempts ?? 5;
    const base = this.o.baseDelayMs ?? 200;
    const cap = this.o.maxDelayMs ?? 10_000;
    const timeout = this.o.attemptTimeoutMs ?? 60_000;
    const sleep = this.o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
    const rec: DeliveryRecord = { operationId: d.operationId, sessionKey: d.sessionKey, route: d.route, status: 'unknown', attempts: 0 };
    let atSend: unknown;
    try {
      atSend = this.o.atSend?.(d);
    } catch {
      // best effort, like onSettled
    }
    const settle = (rec: DeliveryRecord) => {
      try {
        return this.settle(d, rec, atSend);
      } catch (err) {
        // Its in-flight mark is settled later as unknown, saying so. Without one (the outbound
        // check refused it before any attempt) nothing is recorded: the next deliver checks again.
        let marked = true;
        try {
          marked = this.store.inFlight(d.operationId) !== undefined;
        } catch {
          // keep the reason, in case
        }
        if (marked) this.unrecorded.set(d.operationId, err instanceof Error ? err.message : String(err));
        throw err;
      }
    };

    if (d.from !== undefined && this.o.policy?.outbound) {
      let verdict: string;
      try {
        verdict = await this.o.policy.outbound({ from: d.from, to: d.route });
      } catch (err) {
        // Fail closed: a check that cannot answer denies.
        return settle({ ...rec, status: 'rejected', error: `outbound check failed: ${err instanceof Error ? err.message : String(err)}` });
      }
      if (verdict !== 'allow') return settle({ ...rec, status: 'rejected', error: `outbound denied: ${routeKey(d.route)}` });
    }

    if (d.kind !== undefined && !d.exitChecked && this.o.exit) {
      let v: ExitVerdict | undefined;
      try {
        // A plain `undefined` (no check applies) costs no tick: a send without a scoped host goes out as before.
        const p = this.o.exit(d);
        v = p === undefined ? undefined : await p;
      } catch (err) {
        return settle({ ...rec, status: 'rejected', error: `exit check failed: ${err instanceof Error ? err.message : String(err)}` });
      }
      if (v?.verdict === 'hold') return settle({ ...rec, status: 'held', ...(v.reason !== undefined ? { reason: v.reason } : {}) });
      if (v && v.verdict !== 'allow') return settle({ ...rec, status: 'rejected', error: `outbound denied: ${routeKey(d.route)}`, denied: true, ...(v.reason !== undefined ? { reason: v.reason } : {}) });
    }

    const cause = d.cause ?? (d.as !== undefined ? this.o.causeOf?.(d) : undefined);
    const persistedMsg = d.msg ?? (d.edit ? d.content : undefined);
    const preview = d.ifUnanswered ? undefined : sanitizeOutboxPreview(d.preview ?? persistedMsg?.text ?? d.content?.text);
    const firstStartedAt = Date.now();

    for (let n = 1; n <= max; n++) {
      // Closed while waiting (policy check): never sent, and there is no store to mark in.
      if (this.closed) return { ...rec, status: 'rejected', error: 'outbox closed' };
      rec.attempts = n;
      this.store.begin({
        operationId: d.operationId,
        sessionKey: d.sessionKey,
        route: d.route,
        ...(d.turnId !== undefined ? { turnId: d.turnId } : {}),
        ...(d.inputIds?.length ? { inputIds: [...d.inputIds] } : {}),
        ...(atSend !== undefined ? { atSend } : {}),
        ...(d.kind !== undefined ? { kind: d.kind } : {}),
        ...(d.requestId !== undefined ? { requestId: d.requestId } : {}),
        ...(d.checked === true ? { checked: true } : {}),
        ...(persistedMsg !== undefined ? { msg: persistedMsg } : {}),
        ...(d.ifUnanswered === true ? { ifUnanswered: true } : {}),
        ...(d.as !== undefined ? { as: d.as } : {}),
        ...(cause !== undefined ? { cause } : {}),
        ...(preview !== undefined ? { preview } : {}),
        ...(d.edit !== undefined ? { edit: d.edit } : {}),
        ...(d.suppressUncertainNotice ? { suppressUncertainNotice: true } : {}),
        attempts: n,
        startedAt: firstStartedAt,
      });
      let r: SendResult | void | typeof TIMED_OUT;
      try {
        r = await withTimeout(Promise.resolve().then(() => attempt(n, cause)), timeout);
      } catch (err) {
        const retryable = (err as { retryable?: unknown })?.retryable;
        if (retryable === false) {
          // A later refusal cannot rule out delivery on an earlier attempt.
          if (d.ifUnanswered && n > 1) return settle({ ...rec, error: 'an earlier attempt may have delivered the reply' });
          if (d.ifUnanswered && err instanceof Error && 'replyCheck' in err && err.replyCheck === 'already_replied') {
            return settle({ ...rec, status: 'skipped', replyCheck: 'already_replied' });
          }
          return settle({ ...rec, status: 'rejected', error: attemptError(d, err) });
        }
        rec.error = attemptError(d, err);
        // History failures are handled inside send. An unclassified throw may
        // follow a write, so only retry a guarded send on an explicit retry signal.
        if (d.ifUnanswered && retryable !== true) return settle(rec);
        if (n < max) {
          if (!this.draining) await Promise.race([sleep(Math.min(cap, base * 2 ** (n - 1))), this.stopping]);
          if (this.draining) return settle({ ...rec, error: `${rec.error}; not retried: stopping` });
        }
        continue;
      }
      // The attempt is over; settling is outside its `try`: a settlement that throws is not a failed send and never sends again.
      // Timed out: the platform may have it: unknown, not retried.
      if (r === TIMED_OUT) return settle({ ...rec, error: `attempt ${n} timed out after ${timeout} ms` });
      if (d.ifUnanswered) delete rec.error;
      return settle({
        ...rec,
        status: 'delivered',
        ...sentCheck(d, r),
        ...(r && r.providerMessageId !== undefined ? { providerMessageId: r.providerMessageId } : {}),
        ...(r && r.providerMessageIds?.length ? { providerMessageIds: [...r.providerMessageIds] } : {}),
        ...(r && r.providerThreadId !== undefined ? { providerThreadId: r.providerThreadId } : {}),
        ...(r && r.providerConversationId !== undefined ? { providerConversationId: r.providerConversationId } : {}),
        ...(r && r.providerPerson !== undefined ? { providerPerson: { ...r.providerPerson } } : {}),
      });
    }
    return settle(rec);
  }

  /**
   * Settle an operation as `held` without sending (an output tool's message the host took before
   * it was recorded, U20). Once per operationId like any delivery.
   */
  hold(d: Delivery, reason?: string): DeliveryRecord {
    const done = this.store.get(d.operationId);
    if (done) return done;
    return this.settle(d, { operationId: d.operationId, sessionKey: d.sessionKey, route: d.route, status: 'held', attempts: 0, ...(reason !== undefined ? { reason } : {}) });
  }

  /**
   * The outcome, then `onSettled`, then `delivery.settled`. With `atomic`, in one transaction:
   * a throw of any of the three (the log refuses the event, the index cannot be written) rolls
   * all three back and leaves the in-flight mark. Without it, `onSettled` is best effort.
   */
  private settle(d: Pick<Delivery, 'sessionKey' | 'turnId' | 'inputIds' | 'kind' | 'requestId' | 'checked'>, rec: DeliveryRecord, atSend?: unknown): DeliveryRecord {
    // Closed: the in-flight mark stays, and the next process settles it as unknown.
    if (this.closed) return rec;
    const hub = this.o.hub;
    // Only a log with transactions can take the three back together; on another, each commits on its own.
    const atomic = this.o.atomic === true && hub?.log.transaction !== undefined;
    // A checked turn's sends say what they were even if the scope went meanwhile: readers release its text by them.
    let detailed = d.checked === true;
    try {
      detailed ||= this.o.detailed?.() === true;
    } catch {
      // not detailed
    }
    const write = () => {
      this.store.put(rec);
      if (atomic) {
        // Not caught: a failed write may have ended the whole transaction (SQLITE_FULL, IOERR),
        // and what came after it would commit on its own.
        this.o.onSettled?.(d, rec, atSend);
      } else {
        try {
          this.o.onSettled?.(d, rec, atSend);
        } catch {
          // an index is best effort; the outcome is recorded
        }
      }
      hub?.append(d.sessionKey, {
        ts: Date.now(),
        ...(d.turnId !== undefined ? { turnId: d.turnId } : {}),
        level: 'detail',
        audience: 'status',
        durability: 'durable',
        visibility: 'operators',
        body: {
          t: 'delivery.settled',
          operationId: rec.operationId,
          route: rec.route,
          result: rec.status,
          ...(rec.replyCheck ? { replyCheck: rec.replyCheck } : {}),
          ...(rec.providerMessageId !== undefined ? { providerMessageId: rec.providerMessageId } : {}),
          // U20: a scoped host tells its turn's answer from a tool's message by kind, not by operationId.
          ...(detailed && d.kind !== undefined ? { kind: d.kind } : {}),
          ...(detailed && d.turnId !== undefined ? { turnId: d.turnId } : {}),
          ...(detailed && d.requestId !== undefined ? { requestId: d.requestId } : {}),
          ...(rec.status === 'held' || (detailed && rec.reason !== undefined) ? (rec.reason !== undefined ? { reason: rec.reason } : {}) : {}),
          ...(detailed && rec.denied ? { denied: true } : {}),
        },
      });
    };
    if (atomic) hub.batch(write);
    else write();
    return rec;
  }
}

const TIMED_OUT = Symbol('timed out');

function canCheckReply(adapter: ChannelAdapter, route: ReplyRoute): boolean {
  return adapter.supportsReplyCheck === true && adapter.id === route.channel && !!route.replyToMessageId &&
    'route' in normalizeDeliverRoute(route, { ifUnanswered: true });
}

/** Normal attempts and deduplicated replays use the very same send contract. */
function sendAttempt(adapter: ChannelAdapter, d: Delivery | InFlightDelivery, msg: RenderedMessage, cause?: SendOp['cause'], replay = false) {
  if (d.ifUnanswered && !canCheckReply(adapter, d.route)) throw new DeliveryRejected('reply check unavailable');
  return adapter.send(d.route, msg, {
    operationId: d.operationId,
    ...(d.ifUnanswered === true ? { ifUnanswered: true } : {}),
    ...(d.as !== undefined ? { as: d.as } : {}),
    ...(cause ? { cause } : {}),
    ...(replay ? { replay: true } : {}),
  });
}

function attemptError(d: Delivery | InFlightDelivery, err: unknown): string {
  if (d.ifUnanswered) return 'quoted reply delivery failed';
  return err instanceof Error ? err.message : String(err);
}

function sentCheck(d: Delivery | InFlightDelivery, res: SendResult | void): Pick<DeliveryRecord, 'replyCheck'> {
  const check = d.ifUnanswered === true && res && res.replyCheck;
  return check === 'checked' || check === 'unverified' ? { replyCheck: check } : {};
}

function deliveryMetaOf(r: InFlightDelivery): Pick<Delivery, 'sessionKey' | 'turnId' | 'inputIds' | 'kind' | 'requestId' | 'checked'> {
  return {
    sessionKey: r.sessionKey,
    ...(r.turnId !== undefined ? { turnId: r.turnId } : {}),
    ...(r.inputIds?.length ? { inputIds: r.inputIds } : {}),
    ...(r.kind !== undefined ? { kind: r.kind } : {}),
    ...(r.requestId !== undefined ? { requestId: r.requestId } : {}),
    ...(r.checked ? { checked: true } : {}),
  };
}

/** `p`, or `TIMED_OUT` after `ms`. A late outcome of `p` is ignored (a late rejection too). */
async function withTimeout<T>(p: Promise<T>, ms: number): Promise<T | typeof TIMED_OUT> {
  p.catch(() => undefined);
  let t: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([p, new Promise<typeof TIMED_OUT>((r) => (t = setTimeout(() => r(TIMED_OUT), ms)))]);
  } finally {
    clearTimeout(t);
  }
}
