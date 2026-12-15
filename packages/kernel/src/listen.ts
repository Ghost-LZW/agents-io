import { createHash, randomUUID } from 'node:crypto';
import {
  roleAddress,
  ROLE_ADDRESS_PREFIX,
  roleOfAddress,
  ANSWER_DUE_MAX,
  LISTEN_KINDS,
  LETTER_KINDS,
  LISTEN_LIMITS,
  TELL_TOPIC_MAX,
  TELL_TOPIC_PATTERN,
  cleanOneLine,
  validSummaryCursor,
  type CallerLimits,
  formatListenLine,
  formatListenSystemInput,
  formatWakeInput,
  type ListenAddRequest,
  type ListenConsentRequest,
  type ListenHoldRequest,
  type ListenHoldResult,
  type ListenItem,
  type ListenKind,
  type ListenListRequest,
  type ListenNextRequest,
  type ListenNextResult,
  type ListenSummaryRequest,
  type ListenSummaryResult,
  type ListenStopRequest,
  type ListenTimer,
  type ListenTimerAddRequest,
  type ListenTimerCancelRequest,
  type ListenTimerListRequest,
  type ListenTimerPauseRequest,
  type ListenTimerResumeRequest,
  type FarCall,
  type FarOutcome,
  type FarRelay,
  type Listener,
  type ObservePane,
  type Origin,
  type RestoreFailure,
  type SessionAskRequest,
  type SessionAskResult,
  type SessionTellRequest,
  type SessionTellResult,
  type Wait,
  type Waiter,
  type WakeStandingKind,
} from '@agents-io/protocol';
import {
  ListenManager,
  OWNER_LABEL,
  waitNoticeLine,
  type EnqueueItemResult,
  type EnqueueRuleItemInput,
  type ItemStanding,
  type Hub,
  type ListenLimits,
  type ListenTimerChange,
  type PushDeliveryOutcome,
  type RuleListenItemMeta,
  type TimerDeliveryOutcome,
  type WaitDelivery,
} from '@agents-io/session';
import type { DatabaseSync } from 'node:sqlite';
import { clientKeyIdOfOrigin } from './client-keys.js';
import type { LogFn, Outcome } from './gateway.js';
import type { IoItemOutcomeInput } from './io-items.js';
import { agentSessionOf, askWaitId, type KernelWaits } from './waits.js';

/*
 * Kernel side of wake, listen, timers, tell/ask, and pane typing
 * (docs/design/agent-reach §13–§14; INVARIANTS RF-16, RF-17, WN-9, OV-4).
 */

export interface TargetInfo {
  /** True when the session is a terminal the host did not start (an observed/adopted pane): items reach it typed into its pane (decision 85). */
  observed: boolean;
  /** True when agents-io projects turns for this target (hosted session, or adopted observed session with open lane). */
  projected?: boolean;
  pane?: ObservePane;
  machine?: string;
  harnessKind?: string;
  /** True when the target session has permanently ended (`endedAt !== undefined`). */
  ended?: boolean;
  /** Whether the target's harness supports exit-and-relaunch wake (`false` refuses `via: "exit"` with `not_yet`). */
  supportsExit?: boolean;
}

export type TimerResumeCheck =
  | { resumable: true }
  | { resumable: false; reason: 'session_ended' | 'session_archived' | 'machine_revoked' | 'agent_unavailable' | 'shared_session' | 'not_found' };

export interface KernelListenDeps {
  db?: DatabaseSync;
  hub: Hub;
  waits: KernelWaits;
  /**
   * Feature `session.role.address` (SI-12): a role label as the role it is (cleaned) and the live session holding it
   * now (`holder`, absent when none does); undefined when the label is no role (empty, too long).
   */
  resolveRole?(label: string): { role: string; holder?: string } | undefined;
  knownTarget(target: string): boolean;
  isSharedSession(target: string): boolean;
  targetInfo(target: string): TargetInfo | undefined;
  /**
   * Check whether agent session `sessionKey` is allowed to write a letter to the owner
   * (`aio tell owner`, IR-7): refuses guest, stranger, restricted turns, isolated/shared sessions,
   * and sessions whose upstream is not the owner.
   */
  canTellOwner?(sessionKey: string): { ok: true } | { ok: false; code: string; message: string };
  /** Classify whether a hosted target can be resumed for a due follow-up timer (aligned with `adoptRunningTurns`). */
  canResumeForTimer?(target: string): TimerResumeCheck;
  /**
   * Resolve the wake standing for a timer being armed by `origin` for `target`, and refuse with an
   * actionable error (`profile_mismatch`) when a non-owner targets an open fixed-profile session
   * whose launch profile is stronger than the caller's standing (`WN-3`, `ID-6`).
   */
  resolveTimerStanding?(
    target: string,
    origin: Origin,
  ): Promise<
    | { ok: true; wakeStanding: WakeStandingKind; wakeProfile?: string }
    | { ok: false; code: string; message: string }
  >;
  /**
   * Defense-in-depth delivery check for non-owner timers: refuse starting a turn if `target` is
   * currently open under a stronger fixed profile than the timer's standing (`WN-3`, `ID-6`).
   */
  checkTimerDeliveryProfile?(target: string, timer: ListenTimer): Promise<{ ok: true } | { ok: false; reason: string }>;
  /** Optional callback after a `{ session }` wait delivery is enqueued (`io.items`). */
  onSessionWaitDelivered?(w: Wait, d: WaitDelivery, summary: string, outcome: 'queued' | 'dropped', reason?: string): void;
  /** Whether `machine` (undefined or `'local'` is always live) currently has a live executor connection. */
  isMachineLive?(machine: string | undefined): boolean;
  /**
   * Deliver a batch of items as ONE queued `system` input to a hosted session (WN-3).
   * Call `markDelivered` inside `CommandHooks.decided` (`Hub.batch`) so `input.admitted` and
   * `listen_items.state = 'delivered'` commit atomically on the shared SQLite DB.
   */
  deliverSystemInput(target: string, text: string, items: ListenItem[], markDelivered?: () => void, o?: { owner?: boolean }): Promise<PushDeliveryOutcome>;
  /**
   * Deliver ONE direct follow-up timer wake as a queued `system` input (`wake:timer:<timerId>`)
   * with atomic `CommandHooks.decided` (`markDelivered` + streak increment).
   */
  deliverTimerInput?(
    target: string,
    text: string,
    item: ListenItem,
    timer: ListenTimer,
    channelContext: Record<string, string | number | boolean>,
    markDelivered?: () => void,
  ): Promise<TimerDeliveryOutcome>;
  /**
   * Deliver ONE IO rule `kind === 'request'` item directly as a queued hosted `system` input
   * (`origin.adapter = 'rule'`, `WN-3` atomic `Hub.batch` via `markDelivered`).
   */
  deliverRuleItem?(
    target: string,
    item: ListenItem,
    meta: RuleListenItemMeta,
    markDelivered: () => void,
  ): Promise<PushDeliveryOutcome>;
  /** Type ONE framed line (≤ 200 chars) into an observed pane via the checked OV-4 path (no consent needed, decision 85). */
  deliverPaneLine(target: string, line: string, items: ListenItem[], markDelivered?: () => void): Promise<PushDeliveryOutcome>;
  /** Optional hook for `exit` channel wake on harnesses that support exit-and-relaunch. */
  deliverExit?(target: string, items: ListenItem[]): Promise<PushDeliveryOutcome>;
  /**
   * RF-24: whether `target` is a session what is addressed to it may wake as input when it does not listen (ours, live,
   * not put away, not a task run, not a shared conversation, not isolated). Absent: nothing wakes a session (only
   * listeners, pulls and the direct timer and rule paths deliver).
   */
  wakeable?(target: string): boolean;
  /** Whether `target` has a turn running or input queued (a session event then waits for its pull: `aio wait` reads it in that turn). */
  isBusy?(target: string): boolean;
  /**
   * RF-24: the standing of who sends an item, decided as it is queued and stored with it (`EnqueueItemInput.standing`):
   * `owner` when the authenticated sender is the owner's side (the owner, the local CLI as the owner, a host, the
   * config, an agent session of the owner's that has owner standing at that moment: decision 85), so the item wakes
   * its session on the owner's behalf; else `other` (a restricted turn, as a `via: "input"` listener's wake). `session`:
   * an event of that session (its turn's end), sent with that session's standing. Never from an item's `from` text.
   * Absent: `other`.
   */
  senderStanding?(sender: { origin: Origin } | { session: string }): ItemStanding;
  /** Read-only check whether `code` was echoed on `target`'s terminal pane screen (`pane.screen.check`). */
  checkPaneEcho(target: string, code: string): Promise<boolean>;
  mayOperate?(target: string, origin: Origin): Promise<boolean>;
  /**
   * Called when `maxConsecutiveSelfWakes` trips for `target` so the gateway can also pause
   * agent self-turn schedules for `target` and return how many extra schedules were paused.
   */
  onSelfWakeLimit?(target: string, count: number, pausedTimers: number, trippedAt: number): number;
  /** Called strictly post-commit whenever a durable follow-up timer transitions state (`timers.wake`). */
  onItemDirty?(id: string): void;
  onLinkedSend?(item: IoItemOutcomeInput): void;
  onTimerChange?(ev: ListenTimerChange): void;
  /** Feature `dispatches` (EX-9): called when a new `session.ask` request is enqueued. */
  onAskDispatched?(info: {
    requestId: string;
    bySession?: string;
    byPrincipal?: string;
    target: string;
    line: string;
    waitId?: string;
    waiter?: Waiter;
  }): void;
  /** Follow a pending role question before the old holder can settle its dispatch by retiring. */
  onAskMoved?(waitId: string, target: string): void;
  /** Feature `dispatches` (EX-9): called when a session no longer has any active `answer` listener. */
  onAnswerListenerGone?(sessionKey: string): void;
  limits?: Partial<ListenLimits>;
  now?: () => number;
  log: LogFn;
  onRestoreFailure?: (failure: RestoreFailure) => void;
}

const ok = (value: unknown): Outcome => ({ ok: true, value });
const fail = (code: string, message: string, detail?: Record<string, unknown>): Outcome => ({ ok: false, code, message, ...(detail ? { detail } : {}) });

const isHost = (o: Origin) => o.kind === 'system' && o.adapter === 'host';
const isOwner = (o: Origin) => (o.principal?.labels ?? []).includes(OWNER_LABEL);

function workTopic(topic?: string) {
  return topic === undefined ? {} : { topic };
}

function invalidTopic(topic: unknown): boolean {
  return topic !== undefined && (typeof topic !== 'string' || topic.length > TELL_TOPIC_MAX || !TELL_TOPIC_PATTERN.test(topic));
}

/** Preserve explicit false across links and held roles. */
function tellMetadata(f: Pick<SessionTellRequest, 'topic' | 'urgent'>) {
  return {
    ...workTopic(f.topic),
    ...(f.urgent !== undefined ? { urgent: f.urgent } : {}),
  };
}

function madeBy(o: Origin): string {
  const self = agentSessionOf(o);
  if (self !== undefined) return `session:${self}`;
  if (isHost(o)) return o.via;
  if (o.adapter === 'local') return o.principal?.id ?? 'cli';
  return o.principal?.id ?? o.via;
}

/**
 * Whether a session made it (a timer) for itself: such a timer wakes it through the timer path and
 * counts toward the self-wake cap (decision 68). `madeBy` of a session origin is the identity the host
 * or executor witnessed, never a claim.
 */
function madeBySelf(target: string, by: string | undefined): boolean {
  return by === `session:${target}`;
}

/**
 * A valid link name (1 to 64 bytes of UTF-8, no control or format character, no line or paragraph
 * separator, no `/` or `:`, no space at either end), and without `@`, so that `<from>@<link>` splits back the same
 * way: what may follow the last `@` of a far address (RF-25).
 */
function linkName(s: string): boolean {
  return s.length > 0 && Buffer.byteLength(s, 'utf8') <= 64 && s.trim() === s && !/[/:@\p{Cc}\p{Cf}\u2028\u2029]/u.test(s);
}

/** `<target>@<link>` split at its last `@`, when what follows is a link's name and something precedes it. */
export function splitFarAddress(address: string): { target: string; link: string } | undefined {
  const at = address.lastIndexOf('@');
  if (at <= 0 || at === address.length - 1) return undefined;
  const link = address.slice(at + 1);
  const target = address.slice(0, at);
  if (!linkName(link) || !target.trim()) return undefined;
  return { target, link };
}

// Names supplied by callers are data, never the routing key. Scope retries to the original address
// (not its current role holder), sender and direction. A link can retry even without a clientId.
const askKey = (...parts: string[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32);
const REPLY_ADDRESS = /^reply:(li_(?:[0-9a-f]{12}|[0-9a-f]{32}))$/;
const dueCursor = (f: ListenSummaryRequest, seq: number) =>
  `d${seq}.${askKey('answerDue', f.target, f.topic ?? '', String(seq))}`;
const askRequestId = (from: string, target: string, clientId?: string) =>
  `ask_${clientId === undefined ? randomUUID().replaceAll('-', '') : askKey(from, target, clientId)}`;
const FAR_EVENTS = new Set(['needs_you', 'turn', 'finished', 'failed']);
/** Linked answer backoff (RF-25). A durable quiet reply stays at the last delay while the failure is temporary. */
const FAR_ANSWER_RETRY_MS = [2_000, 10_000, 30_000, 60_000, 120_000];

export class KernelListen {
  readonly manager: ListenManager;
  /** Pending session deliveries live with the wait claim. Only the next retry is in memory. */
  private readonly retries = new Set<ReturnType<typeof setTimeout>>();
  private stopped = false;
  /** The module's way to linked deployments (feature `reach.far`, RF-25); none: `<target>@<link>` is a local name. */
  private farRelay: FarRelay | undefined;

  constructor(private readonly d: KernelListenDeps) {
    this.manager = new ListenManager({
      ...(d.db ? { db: d.db } : {}),
      ...(d.now ? { now: d.now } : {}),
      ...(d.limits ? { limits: d.limits } : {}),
      log: (l, m) => d.log(l, m),
      ...(d.onRestoreFailure ? { onRestoreFailure: d.onRestoreFailure } : {}),
      mayDeliverDirect: (target, item) => this.mayDeliverDirect(target, item),
      onDeliver: (listener, items, markDelivered) => this.handlePushDeliver(listener, items, markDelivered),
      ...(d.deliverTimerInput ? { onDeliverTimer: (item, timer, markDelivered) => this.handleDeliverTimer(item, timer, markDelivered) } : {}),
      ...(d.deliverRuleItem
        ? {
            onDeliverRuleItem: (item, meta, markDelivered) => this.handleDeliverRuleItem(item, meta, markDelivered),
          }
        : {}),
      ...(d.wakeable
        ? {
            mayWake: (target: string, item: ListenItem) => this.mayWake(target, item),
            onWake: (target: string, items: ListenItem[], markDelivered: (itemIds?: readonly string[]) => number) => this.handleWake(target, items, markDelivered),
          }
        : {}),
      onTimerFired: (item, timer) => this.handleTimerFired(item, timer),
      onSelfWakeLimit: (target, count, pausedCount, trippedAt) => this.handleSelfWakeLimit(target, count, pausedCount, trippedAt),
      ...(d.onItemDirty ? { onItemDirty: d.onItemDirty } : {}),
      ...(d.onTimerChange ? { onTimerChange: (ev) => d.onTimerChange!(ev) } : {}),
      onListenerEnded: (listener) => this.handleListenerEnded(listener),
      onMoveAsk: (id, from, to) => this.moveAsk(id, from, to),
      onError: (err, ctx) => d.log('warn', `listen ${ctx}: ${(err as Error).message}`),
    });
    d.waits.setSessionWaitHandler((w, del) => this.onSessionWait(w, del));
  }

  start(): void {
    this.stopped = false;
    this.manager.start();
  }

  stop(): void {
    this.stopped = true;
    for (const timer of this.retries) clearTimeout(timer);
    this.retries.clear();
    this.manager.stop();
  }

  close(): void {
    this.stop();
    this.manager.close();
  }

  /** Wait until all in-flight push deliveries settle (tests & graceful shutdown). */
  idle(): Promise<void> {
    return this.manager.idle();
  }

  /** Mark listeners on `target` dead (e.g. session ended/closed), stop their backing waits, and notify the owner for any dropped pending timers (`WN-9`). */
  markTargetDead(target: string): Listener[] {
    return this.manager.markTargetDead(target, (timer) => {
      this.emitUndeliverableNotice(timer, 'session_ended');
    });
  }

  /** Reset consecutive self-wake streak for `target` (e.g. human input, external event, or owner resume). */
  resetStreak(target: string): void {
    this.manager.resetStreak(target);
  }

  /** Enqueue a bounded IO rule item (`kind: 'request'`, `skipRateCheck: true`, body up to 16_384 chars). */
  enqueueRuleItem(input: EnqueueRuleItemInput): EnqueueItemResult {
    return this.manager.enqueueRuleItem(input);
  }

  /** The state of one listen item (`pending`, `delivered`, …); undefined when there is no such item. */
  itemState(itemId: string): string | undefined {
    return this.manager.delivery(itemId)?.state;
  }

  /** Drop a pending listen item if not yet delivered or claimed in-flight. */
  dropPendingItem(itemId: string): boolean {
    return this.manager.dropPendingItem(itemId);
  }

  /** Write one wait-free owner feed notice (`WN-9`) for a timer that could not be delivered. */
  emitUndeliverableNotice(timer: ListenTimer, reason: string): void {
    this.d.waits.addOwnerNotice(
      `timer_undeliverable:${timer.id}`,
      {
        code: 'timer.undeliverable',
        text: `Follow-up timer ${timer.id} for ${timer.target} could not be delivered (${reason}): "${timer.note}"`,
        target: timer.target,
      },
      timer.target,
    );
  }

  /**
   * Record a post-admission wake start failure (e.g. `start_failed` / `input.rejected`) on the
   * timer's durable state and notify the owner's feed once (`WN-3`, `WN-9`).
   */
  recordWakeStartFailure(timerId: string, reason: string): void {
    const recorded = this.manager.recordTimerStartFailure(timerId, reason);
    const timer = this.manager.getTimer(timerId);
    if (timer && recorded) {
      this.emitUndeliverableNotice(timer, reason);
    }
  }

  /** Write one wait-free owner feed notice (`WN-9`) when a session hits `maxConsecutiveSelfWakes`. */
  emitSelfWakeLimitNotice(target: string, count: number, pausedCount: number, trippedAt: number): void {
    const max = this.manager.limits.maxConsecutiveSelfWakes;
    this.d.waits.addOwnerNotice(
      `self_wake_limit:${target}:${trippedAt}`,
      {
        code: 'timer.self_wake_limit',
        text: `Session ${target} reached ${count}/${max} consecutive self-wakes without human or external-channel input; paused ${pausedCount} self-wake item(s). Use \`aio timers resume <id>\` or \`aio timers cancel <id>\`.`,
        target,
      },
      target,
    );
  }

  // ---- Tell & Ask ---------------------------------------------------------

  /**
   * The limits that bind session `session` as a sender and as a target, with where it stands now
   * (`caller.whoami` → `limits`): tell/ask rates and caps, its self-wake streak, its listeners' expiry.
   */
  callerLimits(session: string): CallerLimits {
    const m = this.manager;
    return {
      ...m.senderRates(session),
      maxHops: m.limits.maxHops,
      lineMaxChars: m.limits.lineMaxChars,
      bodyMaxChars: m.limits.bodyMaxChars,
      selfWakes: { count: m.getStreak(session).count, max: m.limits.maxConsecutiveSelfWakes },
      listeners: m.activeListeners(session).map((l) => ({ id: l.id, via: l.channel.via, kinds: l.kinds, expiresAt: l.expiresAt })),
    };
  }

  /** A refused enqueue; one about a rate is retryable and says when (`detail.retryAt`, `detail.retryAfterMs`). */
  private refused(enq: { code: string; message: string; retryAt?: number }): Outcome {
    if (enq.retryAt === undefined) return fail(enq.code, enq.message);
    const now = (this.d.now ?? Date.now)();
    return { ok: false, code: enq.code, message: enq.message, retryable: true, detail: { retryAt: enq.retryAt, retryAfterMs: Math.max(0, enq.retryAt - now) } };
  }

  /**
   * `session.tell`: send a fire-and-forget notice (`expect: "none"`). Never requires a waiter.
   * Reports `{ delivery: "delivered" | "queued" | "unknown_recipient" }`.
   * Targeting `"owner"` writes a wait-free notice (`code: "tell"`, WN-9) directly to the owner's feed.
   */
  async tell(origin: Origin, f: SessionTellRequest): Promise<Outcome> {
    if (f.body !== undefined && typeof f.body !== 'string') return fail('bad_request', 'body must be a string');
    // Pulls and pane pointers have no answerable turn. An exact item address uses the existing
    // tell surface, never the displayed sender (which need not even be the waiter).
    const reply = REPLY_ADDRESS.exec(f.target);
    if (f.expect === 'quiet' && (!reply || f.urgent)) return fail('bad_request', 'quiet requires a reply target without urgent');
    if (reply) return this.answerAsk(origin, f, reply[1]!);
    // `<target>@<link>` (RF-25): a session or role of a deployment a module links this one to.
    const far = this.farOf(f.target);
    if (far) return this.tellFar(origin, f, far);
    // A role address (SI-12): the session holding the role now; none: held for the role until one does.
    const label = f.target !== 'owner' ? roleOfAddress(f.target) : undefined;
    if (label === undefined && f.target.startsWith(ROLE_ADDRESS_PREFIX)) return ok({ delivery: 'unknown_recipient', reason: `target ${JSON.stringify(f.target)} names no role (write role:<label>)` } satisfies SessionTellResult);
    if (label !== undefined) {
      const r = this.d.resolveRole?.(label);
      if (!r) return ok({ delivery: 'unknown_recipient', reason: `${f.target} names no role (a role is a label of 1 to 40 characters)` } satisfies SessionTellResult);
      if (r.holder === undefined) return this.tellHeld(origin, f, r.role);
      const out = await this.tell(origin, { ...f, target: r.holder });
      return out.ok ? ok({ ...(out.value as SessionTellResult), role: r.role, to: r.holder }) : out;
    }
    const self = agentSessionOf(origin);
    const clientId = clientKeyIdOfOrigin(origin);
    // A letter's kind (`problem`): only a letter to the owner has one.
    if (f.kind !== undefined) {
      if (f.target !== 'owner') return fail('bad_request', `kind ${JSON.stringify(f.kind)} is for a letter to the owner (target "owner"), not a tell to ${f.target}`);
      if (!(LETTER_KINDS as readonly string[]).includes(f.kind)) {
        return fail('bad_request', `unknown letter kind ${JSON.stringify(f.kind)} (valid: ${LETTER_KINDS.join(', ')})`);
      }
    }
    const letterKind = f.kind !== undefined ? { letterKind: f.kind } : {};
    if (clientId !== undefined) {
      // CK-2 / IR-7: a scoped client key with `tell:owner` may only send a hardened one-line owner letter.
      if (f.target !== 'owner') {
        return fail('forbidden', `client key ${clientId} may only send letters to "owner", not ${f.target}`);
      }
      const from = `client:${clientId}`;
      if (f.from !== undefined && f.from !== from) {
        return fail('forbidden', `client key ${clientId} may not send tell as ${f.from}`);
      }
      if (f.body !== undefined && f.body.trim().length > 0) {
        return fail(
          'bad_request',
          `letters to owner must be one line of at most ${LISTEN_LIMITS.letterLineMaxChars} characters; send a reference for longer text`,
        );
      }
      const cleaned = cleanOneLine(f.line, Number.MAX_SAFE_INTEGER);
      if (!cleaned) {
        return fail('bad_request', 'letter line must not be empty');
      }
      if (cleaned.length > LISTEN_LIMITS.letterLineMaxChars) {
        return fail(
          'bad_request',
          `letter line exceeds ${LISTEN_LIMITS.letterLineMaxChars} characters (${cleaned.length}); send a one-line summary with a reference for longer text`,
        );
      }
      const id = f.clientId ? `tell:owner:${from}:${f.clientId}` : `tell:owner:${randomUUID().replace(/-/g, '').slice(0, 12)}`;
      if (f.clientId !== undefined && this.d.waits.hasOwnerNotice(id)) {
        const res: SessionTellResult = { delivery: 'delivered', itemId: id };
        return ok(res);
      }
      if (!this.d.waits.hasOwnerFeed()) {
        const res: SessionTellResult = { delivery: 'unknown_recipient', reason: 'no owner feed configured' };
        return ok(res);
      }
      const lim = this.manager.consumeOwnerTellLimit({
        from,
        ...(f.hop !== undefined ? { hop: f.hop } : {}),
      });
      if (!lim.ok) return this.refused(lim);
      const seqs = this.d.waits.addOwnerNotice(id, { code: 'tell', text: cleaned, target: from.slice(0, 512), ...letterKind }, '');
      if (!seqs.length && !this.d.waits.hasOwnerNotice(id)) {
        const res: SessionTellResult = { delivery: 'unknown_recipient', reason: 'no owner feed configured' };
        return ok(res);
      }
      const res: SessionTellResult = { delivery: 'delivered', itemId: id };
      return ok(res);
    }
    if (self !== undefined) {
      if (f.from !== undefined && f.from !== self) {
        return fail('forbidden', `session ${self} may not send tell as ${f.from}`);
      }
    } else {
      const authErr = await this.checkAccess(origin, f.target);
      if (authErr) return authErr;
    }

    if (f.target === 'owner') {
      const from = self ?? f.from ?? madeBy(origin);
      if (self === undefined && f.from !== undefined) {
        const fromErr = await this.checkAccess(origin, f.from);
        if (fromErr) return fromErr;
      }
      if (self !== undefined) {
        if (this.d.canTellOwner) {
          const allowed = this.d.canTellOwner(self);
          if (!allowed.ok) return fail(allowed.code, allowed.message);
        }
        if (f.body !== undefined && f.body.trim().length > 0) {
          return fail(
            'bad_request',
            `letters to owner must be one line of at most ${LISTEN_LIMITS.letterLineMaxChars} characters; send a reference for longer text`,
          );
        }
        const cleaned = cleanOneLine(f.line, Number.MAX_SAFE_INTEGER);
        if (!cleaned) {
          return fail('bad_request', 'letter line must not be empty');
        }
        if (cleaned.length > LISTEN_LIMITS.letterLineMaxChars) {
          return fail(
            'bad_request',
            `letter line exceeds ${LISTEN_LIMITS.letterLineMaxChars} characters (${cleaned.length}); send a one-line summary with a reference for longer text`,
          );
        }
        const id = f.clientId ? `tell:owner:${from ?? ''}:${f.clientId}` : `tell:owner:${randomUUID().replace(/-/g, '').slice(0, 12)}`;
        if (f.clientId !== undefined && this.d.waits.hasOwnerNotice(id)) {
          const res: SessionTellResult = { delivery: 'delivered', itemId: id };
          return ok(res);
        }
        if (!this.d.waits.hasOwnerFeed()) {
          const res: SessionTellResult = { delivery: 'unknown_recipient', reason: 'no owner feed configured' };
          return ok(res);
        }
        const lim = this.manager.consumeOwnerTellLimit({
          from: self,
          ...(f.hop !== undefined ? { hop: f.hop } : {}),
        });
        if (!lim.ok) return this.refused(lim);
        const seqs = this.d.waits.addOwnerNotice(
          id,
          { code: 'tell', text: cleaned, target: self.slice(0, 512), ...letterKind },
          self.includes(':') ? self : '',
        );
        if (!seqs.length && !this.d.waits.hasOwnerNotice(id)) {
          const res: SessionTellResult = { delivery: 'unknown_recipient', reason: 'no owner feed configured' };
          return ok(res);
        }
        const res: SessionTellResult = { delivery: 'delivered', itemId: id };
        return ok(res);
      }
      const id = f.clientId ? `tell:owner:${from ?? ''}:${f.clientId}` : `tell:owner:${randomUUID().replace(/-/g, '').slice(0, 12)}`;
      const text = f.body ? `${f.line}\n\n${f.body}` : f.line;
      const seqs = this.d.waits.addOwnerNotice(
        id,
        { code: 'tell', text: text.slice(0, 2000), ...(from ? { target: from.slice(0, 512) } : {}), ...letterKind },
        from && from.includes(':') ? from : '',
      );
      if (!seqs.length) {
        const res: SessionTellResult = { delivery: 'unknown_recipient', reason: 'no owner feed configured' };
        return ok(res);
      }
      const res: SessionTellResult = { delivery: 'delivered', itemId: id };
      return ok(res);
    }

    if (!this.d.knownTarget(f.target)) {
      const res: SessionTellResult = { delivery: 'unknown_recipient', reason: `unknown target ${f.target}` };
      return ok(res);
    }
    if (this.d.isSharedSession(f.target)) {
      return fail('shared_session', `${f.target} is a shared conversation; agent tells are refused (RF-16)`);
    }

    const from = self ?? f.from ?? madeBy(origin);
    const enq = this.manager.enqueue({
      target: f.target,
      kind: 'tell',
      agentTell: self !== undefined || f.from !== undefined,
      localSender: self !== undefined || f.from !== undefined,
      ...tellMetadata(f),
      expect: 'none',
      from,
      standing: this.standingOf(origin),
      summary: f.line,
      ...(f.body !== undefined ? { body: f.body } : {}),
      ...(f.clientId !== undefined ? { clientId: f.clientId } : {}),
      ...(f.hop !== undefined ? { hop: f.hop } : {}),
    });
    if (!enq.ok) return this.refused(enq);

    // Wait briefly for an in-flight push delivery or woken puller to settle so delivery status is truthful.
    const status = await this.observeDelivery(f.target, enq.item.id, 'tell');
    const res: SessionTellResult = {
      delivery: status.delivered ? 'delivered' : 'queued',
      itemId: enq.item.id,
      ...(status.listenerId ? { listenerId: status.listenerId } : {}),
      ...(status.channel ? { channel: status.channel } : {}),
      ...(!status.delivered ? { queued: this.manager.pendingCount(f.target) } : {}),
      ...(status.reason ? { reason: status.reason } : {}),
    };
    return ok(res);
  }

  /**
   * A tell to a role nobody holds now (SI-12): queued on `role:<label>` and moved to the first session given the role
   * (`session.role.set`, `session.role.handover`). An agent session, the owner or a host may; a client key or any
   * other principal is refused.
   */
  private tellHeld(origin: Origin, f: SessionTellRequest, role: string): Outcome {
    const self = agentSessionOf(origin);
    if (clientKeyIdOfOrigin(origin) !== undefined) return fail('forbidden', 'a client key may only send letters to "owner"');
    if (f.kind !== undefined) return fail('bad_request', `kind ${JSON.stringify(f.kind)} is for a letter to the owner (target "owner")`);
    if (self !== undefined) {
      if (f.from !== undefined && f.from !== self) return fail('forbidden', `session ${self} may not send tell as ${f.from}`);
    } else if (!isHost(origin) && !isOwner(origin)) {
      return fail('forbidden', `${origin.principal?.id ?? 'this connection'} may not leave a tell for the role ${JSON.stringify(role)} while nobody holds it`);
    }
    const target = roleAddress(role);
    const enq = this.manager.enqueue({
      target,
      kind: 'tell',
      agentTell: self !== undefined || f.from !== undefined,
      localSender: self !== undefined || f.from !== undefined,
      ...tellMetadata(f),
      expect: 'none',
      from: self ?? f.from ?? madeBy(origin),
      standing: this.standingOf(origin),
      summary: f.line,
      ...(f.body !== undefined ? { body: f.body } : {}),
      ...(f.clientId !== undefined ? { clientId: f.clientId } : {}),
      ...(f.hop !== undefined ? { hop: f.hop } : {}),
    });
    if (!enq.ok) return this.refused(enq);
    const res: SessionTellResult = {
      delivery: 'queued',
      itemId: enq.item.id,
      queued: this.manager.pendingCount(target),
      role,
      reason: `no live session holds the role "${role}": held until one is given it`,
    };
    return ok(res);
  }

  private answerAsk(origin: Origin, f: SessionTellRequest, itemId: string): Outcome {
    if (f.kind !== undefined) return fail('bad_request', 'a letter kind is for a tell to the owner');
    const item = this.manager.receivedAsk(itemId);
    const self = agentSessionOf(origin);
    if (clientKeyIdOfOrigin(origin) !== undefined || (!isHost(origin) && !isOwner(origin) && (!self || self !== item?.target))
        || (f.from !== undefined && f.from !== item?.target)) {
      return fail('forbidden', 'only the recipient of a received question, its owner or host may answer it');
    }
    if (!item) return fail('not_found', 'no received question for that item');
    const line = cleanOneLine(f.line, this.manager.limits.lineMaxChars);
    if (!line) return fail('bad_request', 'an answer needs a line');
    const body = f.body;
    const text = body ? `${line}\n${body}` : line;
    const replyMode = f.expect === 'quiet' ? f.expect : undefined;
    const eventId = `reply:${itemId}:${replyMode ? 'quiet:' : ''}${askKey(f.clientId === undefined ? 'text' : 'client', f.clientId ?? text)}`;
    const waitId = this.manager.legacyAskWait(itemId) ?? askWaitId(itemId);
    if (!this.d.waits.dispatcher.answerAsk(waitId, item.target, line, eventId, body, replyMode)) {
      return fail('bad_state', 'this question is no longer waiting for an answer');
    }
    // The remote io commits asynchronously. Confirm only our own durable acceptance here.
    const linked = replyMode && this.d.waits.dispatcher.registry.get(waitId)?.ask?.far;
    return ok({ delivery: linked ? 'queued' : 'delivered', itemId, ...(replyMode ? { reason: replyMode } : {}) } satisfies SessionTellResult);
  }

  /**
   * `session.ask`: send a request (`expect: "reply"`). Requires a waiter (`f.waiter`, or an active
   * listener on `f.from` for `'answer'`), otherwise refused with `no_waiter`. A role address (SI-12) asks the session
   * holding the role now; nobody holding it is `unknown_recipient` (an ask needs a session to wait on: a tell is held).
   */
  async ask(origin: Origin, f: SessionAskRequest): Promise<Outcome> {
    if (invalidTopic(f.topic)) return fail('bad_request', `topic must be a nonblank single-line id of at most ${TELL_TOPIC_MAX} characters`);
    if (f.body !== undefined && typeof f.body !== 'string') return fail('bad_request', 'body must be a string');
    const far = this.farOf(f.target);
    if (far) return this.askFar(origin, f, far);
    const requestId = askRequestId(agentSessionOf(origin) ?? f.from ?? madeBy(origin), f.target, f.clientId);
    let target = f.target;
    let role: string | undefined;
    if (target.startsWith(ROLE_ADDRESS_PREFIX)) {
      const label = roleOfAddress(target);
      const r = label !== undefined ? this.d.resolveRole?.(label) : undefined;
      if (!r) return ok({ delivery: 'unknown_recipient', requestId, reason: `${target} names no role (a role is a label of 1 to 40 characters)` } satisfies SessionAskResult);
      if (r.holder === undefined)
        return ok({ delivery: 'unknown_recipient', requestId, role: r.role, reason: `no live session holds the role "${r.role}" to ask; aio tell role:${r.role} leaves a notice held until one does` } satisfies SessionAskResult);
      role = r.role;
      target = r.holder;
    }
    const self = agentSessionOf(origin);
    if (self !== undefined) {
      if (f.from !== undefined && f.from !== self) {
        return fail('forbidden', `session ${self} may not send ask as ${f.from}`);
      }
      if (f.waiter !== undefined && (!('session' in f.waiter) || f.waiter.session !== self)) {
        return fail('forbidden', `session ${self} may only use { session: ${self} } as ask waiter`);
      }
    } else {
      const authErr = await this.checkAccess(origin, target);
      if (authErr) return authErr;

      if (f.from !== undefined) {
        const fromErr = await this.checkAccess(origin, f.from);
        if (fromErr) return fromErr;
      }
    }

    const from = self ?? f.from ?? madeBy(origin);
    const listenerSession = self ?? f.from;
    const hasFromListener = listenerSession !== undefined && this.manager.activeListeners(listenerSession, 'answer').length > 0;
    const effectiveWaiter: Waiter | undefined = f.waiter ?? (listenerSession !== undefined && hasFromListener ? { session: listenerSession } : undefined);
    if (!effectiveWaiter) {
      return fail(
        'no_waiter',
        'session.ask requires a waiter (pass `waiter`, or attach an active listener for `session,answer` on the asking session); use session.tell for a fire-and-forget notice',
      );
    }

    return this.enqueueAsk(origin, f, { target, role, from, requestId, waiter: effectiveWaiter, listenerOnly: !f.waiter });
  }

  /** Local and received questions have exactly the same claim, admission, retry and completion path. */
  private async enqueueAsk(
    origin: Origin,
    f: Pick<SessionAskRequest, 'topic' | 'target' | 'from' | 'line' | 'body' | 'clientId' | 'hop' | 'timeoutMs'>,
    q: { target: string; role?: string; from: string; requestId: string; waiter: Waiter; listenerOnly?: boolean; far?: boolean },
  ): Promise<Outcome> {
    const { target, from, requestId, waiter, role } = q;
    if (!this.d.knownTarget(target)) return ok({ delivery: 'unknown_recipient', requestId, reason: `unknown target ${target}` });
    if (this.d.isSharedSession(target)) return fail('shared_session', `${target} is a shared conversation; agent requests are refused (RF-16)`);
    const info = this.d.targetInfo(target);
    if (info && (info.projected ?? !info.observed) === false) {
      return fail('not_answerable', `session ${target} does not project turns; use aio tell; it can answer with aio tell <you>`);
    }
    const itemId = `li_${askKey(q.far ? 'far' : 'local', from, f.target, f.clientId === undefined ? 'request' : 'client', f.clientId ?? requestId)}`;
    const farWaiter = q.far || (agentSessionOf(origin) === undefined && 'session' in waiter && this.isFarSession(waiter.session));
    const waitId = askWaitId(itemId);
    const enq = this.manager.enqueue({
      target, kind: 'ask', expect: 'reply', from, requestId, ...workTopic(f.topic),
      localSender: !q.far && (agentSessionOf(origin) !== undefined || f.from !== undefined),
      standing: q.far ? 'owner' : this.standingOf(origin),
      summary: f.line, body: f.body, clientId: f.clientId, hop: f.hop,
      ask: {
        itemId,
        register: () => this.d.waits.registerAsk(origin, target, waiter, {
          itemId, requestId, ...workTopic(f.topic),
          ...(q.listenerOnly ? { listenerOnly: true } : {}),
          ...(farWaiter ? { far: true } : {}),
          ...(f.timeoutMs !== undefined ? { expiresAt: (this.d.now ?? Date.now)() + f.timeoutMs } : {}),
        }),
      },
    });
    if (!enq.ok) return this.refused(enq);
    if (!enq.duplicate && !q.far) {
      const bySession = agentSessionOf(origin) ?? f.from;
      this.d.onAskDispatched?.({
        requestId, target, line: f.line, waitId, waiter,
        ...(bySession !== undefined ? { bySession } : {}),
        ...(origin.principal?.id !== undefined ? { byPrincipal: origin.principal.id } : isHost(origin) ? { byPrincipal: origin.via } : {}),
      });
    }
    const recipient = enq.item.target;
    const status = await this.observeDelivery(recipient, itemId, 'ask');
    return ok({
      delivery: status.delivered ? 'delivered' : 'queued',
      requestId: enq.item.requestId!, itemId, waitId,
      ...(role !== undefined ? { role, to: recipient } : {}),
      ...(status.listenerId ? { listenerId: status.listenerId } : {}),
      ...(status.channel ? { channel: status.channel } : {}),
      ...(!status.delivered ? { queued: this.manager.pendingCount(recipient) } : {}),
      ...(status.reason ? { reason: status.reason } : {}),
    } satisfies SessionAskResult);
  }

  /** Only an unclaimed item moves. Reset the cursor to the new child's log, never to a turn in progress. */
  private moveAsk(itemId: string, from: string, to: string | undefined): boolean {
    const dispatcher = this.d.waits.dispatcher;
    const w = dispatcher.registry.get(this.manager.legacyAskWait(itemId) ?? askWaitId(itemId));
    if (!w?.ask || w.state === 'done' || w.child.sessionKey !== from) return true;
    if (!to || (!w.ask.far && 'session' in w.waiter && w.waiter.session === to)) {
      dispatcher.stopWait(w.id);
      return false;
    }
    dispatcher.registry.update({ ...w, child: { sessionKey: to }, cursor: this.d.hub.log.head(to) });
    this.d.onAskMoved?.(w.id, to);
    return true;
  }

  // ---- Across deployments (feature `reach.far`, RF-25) --------------------

  /** Set the module's relay to linked deployments (`KernelContext.far.relay`); the returned function takes it away. */
  setFarRelay(r: FarRelay): () => void {
    this.farRelay = r;
    return () => {
      if (this.farRelay === r) this.farRelay = undefined;
    };
  }

  /** Whether a relay to linked deployments is set (a module links this deployment to others). */
  hasFarRelay(): boolean {
    return this.farRelay !== undefined;
  }

  /**
   * `<target>@<link>` names a session or a role of another deployment when a relay is set and the whole name is no
   * session here, nor a role a session here holds now: a local name always wins.
   */
  farOf(address: string): { target: string; link: string } | undefined {
    if (!this.farRelay || address === 'owner') return undefined;
    const far = splitFarAddress(address);
    if (!far) return undefined;
    if (this.d.knownTarget(address)) return undefined;
    const label = roleOfAddress(address);
    if (label !== undefined && this.d.resolveRole?.(label)?.holder !== undefined) return undefined;
    return far;
  }

  /** Whether a waiter session key is a session of a linked deployment (an ask that came from there waits for it). */
  isFarSession(sessionKey: string): boolean {
    return this.farOf(sessionKey) !== undefined;
  }

  /**
   * Who may send to another deployment: an agent session of this one that acts for the owner (owner standing: not a
   * guest's, a stranger's, a restricted or another tenant's session), as itself. It shows there as `<session>@<link>`.
   */
  private farSender(origin: Origin, f: { from?: string | undefined; target: string }, what: 'tell' | 'ask'): { ok: true; self: string } | { ok: false; out: Outcome } {
    const self = agentSessionOf(origin);
    if (self === undefined) {
      return { ok: false, out: fail('forbidden', `${f.target} is on another deployment: only an agent session sends a ${what} there (it shows there as <session>@<link>)`) };
    }
    if (f.from !== undefined && f.from !== self) return { ok: false, out: fail('forbidden', `session ${self} may not send ${what} as ${f.from}`) };
    if (this.standingOf(origin) !== 'owner') {
      return { ok: false, out: fail('forbidden', `session ${self} does not act for the owner here (a guest's, a stranger's, a restricted or another tenant's session): it may not reach another deployment`) };
    }
    return { ok: true, self };
  }

  /** The far side's answer as this side's: its `to` (a role's holder there) carries the link's name. */
  private farAnswer(out: FarOutcome, link: string, drop: readonly string[] = []): Outcome {
    if (!out.ok) return out;
    const v: Record<string, unknown> = { ...out.value };
    delete v.topic; // Delivery reports never supply the sender's topic.
    for (const k of drop) delete v[k];
    if (typeof v.to === 'string') v.to = `${v.to}@${link}`;
    return ok(v);
  }

  private async tellFar(origin: Origin, f: SessionTellRequest, far: { target: string; link: string }): Promise<Outcome> {
    if (f.kind !== undefined) return fail('bad_request', `kind ${JSON.stringify(f.kind)} is for a letter to the owner (target "owner"), not a tell to ${f.target}`);
    const who = this.farSender(origin, f, 'tell');
    if (!who.ok) return who.out;
    const lim = this.manager.consumeSendLimit({ from: who.self, to: f.target, ...(f.hop !== undefined ? { hop: f.hop } : {}) });
    if (!lim.ok) return this.refused(lim);
    const call: FarCall = {
      kind: 'tell',
      ...tellMetadata(f),
      target: far.target,
      from: who.self,
      line: f.line,
      ...(f.body !== undefined ? { body: f.body } : {}),
      ...(f.hop !== undefined ? { hop: f.hop } : {}),
      ...(f.clientId !== undefined ? { clientId: f.clientId } : {}),
    };
    return this.sendLinked(far.link, call);
  }

  private async askFar(origin: Origin, f: SessionAskRequest, far: { target: string; link: string }): Promise<Outcome> {
    const who = this.farSender(origin, f, 'ask');
    if (!who.ok) return who.out;
    // The answer comes back as a session event for the asking session (a wait there cannot name a waiter here).
    if (f.waiter !== undefined && (!('session' in f.waiter) || f.waiter.session !== who.self)) {
      return fail('forbidden', `session ${who.self} may only use { session: ${who.self} } as ask waiter`);
    }
    if (f.waiter === undefined && this.manager.activeListeners(who.self, 'answer').length === 0) {
      return fail(
        'no_waiter',
        'session.ask requires a waiter (pass `waiter`, or attach an active listener for `session,answer` on the asking session); use session.tell for a fire-and-forget notice',
      );
    }
    const lim = this.manager.consumeSendLimit({ from: who.self, to: f.target, ...(f.hop !== undefined ? { hop: f.hop } : {}) });
    if (!lim.ok) return this.refused(lim);
    const requestId = askRequestId(who.self, f.target, f.clientId);
    const call: FarCall = {
      kind: 'ask',
      ...workTopic(f.topic),
      target: far.target,
      from: who.self,
      line: f.line,
      requestId,
      ...(f.timeoutMs !== undefined ? { timeoutMs: f.timeoutMs } : {}),
      ...(f.body !== undefined ? { body: f.body } : {}),
      ...(f.hop !== undefined ? { hop: f.hop } : {}),
      ...(f.clientId !== undefined ? { clientId: f.clientId } : {}),
    };
    // The far side's wait is its own: nothing here can stop it by that id.
    return this.sendLinked(far.link, call);
  }

  /** Keep one sender-side receipt per acknowledged peer item. It never becomes an inbound message. */
  private async sendLinked(link: string, call: Exclude<FarCall, { kind: 'answer' | 'quietAnswer' }>): Promise<Outcome> {
    const result = await this.farSend(link, call);
    if (result.ok && typeof result.value.itemId === 'string') {
      const target = `${typeof result.value.to === 'string' ? result.value.to : call.target}@${link}`;
      try {
        this.d.onLinkedSend?.({
          id: `li:sent_${askKey(call.kind, link, call.from, result.value.itemId)}`,
          kind: call.kind, code: call.kind, at: Date.now(), sessionKey: call.from, summary: call.line,
          ...(call.kind === 'ask' ? { requestId: call.requestId } : {}),
          sent: { body: call.body, ...(call.kind === 'tell' ? tellMetadata(call) : workTopic(call.topic)) },
          from: { sessionKey: call.from }, rules: [`reach:${call.kind}`],
          destinations: [{ kind: 'agent', sessionKey: target, remote: true,
            outcome: result.value.delivery === 'delivered' ? 'delivered' : 'queued' }],
        });
      } catch {
        this.d.log('warn', 'listen: could not save the linked send receipt');
      }
    }
    return this.farAnswer(result, link, call.kind === 'ask' ? ['waitId'] : []);
  }

  private async farSend(link: string, call: FarCall): Promise<FarOutcome> {
    const r = this.farRelay;
    if (!r) return { ok: false, code: 'unavailable', message: 'no link to other deployments is set up here', retryable: true };
    try {
      return await r.send(link, call);
    } catch (err) {
      return { ok: false, code: 'unavailable', message: `link ${link}: ${(err as Error).message}`, retryable: true };
    }
  }

  /**
   * A tell, an ask or an ask's answer that came from deployment `link` (`KernelContext.far.receive`). It is from
   * `<from>@<link>`, with the owner's standing (the module hands in only what an owner-trusted link carried from an
   * agent of the owner's deployment there), and with the same loop guard as a local one; links do not chain: a target
   * that is no session or role here is `unknown_recipient`, never sent on.
   */
  async receiveFar(link: string, call: FarCall): Promise<FarOutcome> {
    const bad = (m: string): FarOutcome => ({ ok: false, code: 'bad_request', message: m });
    if (typeof link !== 'string' || !linkName(link)) return bad('a link\'s name is 1 to 64 bytes, without "/", ":", "@" or control characters');
    if (!call || typeof call !== 'object') return bad('a far call is an object');
    const str = (x: unknown, max: number) => typeof x === 'string' && x.trim().length > 0 && x.length <= max;
    if (!str(call.target, 512) || !str(call.from, 400) || !str(call.line, 20_000)) return bad('a far call names target, from and line');
    if (call.target === 'owner') return { ok: false, code: 'forbidden', message: 'a letter to the owner is sent on the sender\'s own deployment' };
    const from = `${call.from}@${link}`;
    const out = await this.receiveFarCall(from, call);
    return out.ok ? { ok: true, value: (out.value ?? {}) as Record<string, unknown> } : out;
  }

  private async receiveFarCall(from: string, call: FarCall): Promise<Outcome> {
    if (call.body !== undefined && typeof call.body !== 'string') return fail('bad_request', 'body must be a string');
    if (invalidTopic(call.topic)) return fail('bad_request', `topic must be a nonblank single-line id of at most ${TELL_TOPIC_MAX} characters`);
    if (call.kind === 'answer' || call.kind === 'quietAnswer') {
      if (call.kind === 'quietAnswer' && (!call.requestId || call.event !== 'turn' || ('urgent' in call && call.urgent))) {
        return fail('bad_request', 'a quiet answer requires a question and a turn without urgency');
      }
      if (call.topic !== undefined && !call.requestId) return fail('bad_request', 'answer topic requires a question');
      if (call.body !== undefined && !call.requestId) return fail('bad_request', 'answer body requires a question');
      if (!FAR_EVENTS.has(call.event)) return fail('bad_request', `an answer's event is needs_you, turn, finished or failed`);
      if (typeof call.clientId !== 'string' || !call.clientId) return fail('bad_request', 'an answer names its clientId');
      if (call.requestId !== undefined && (typeof call.requestId !== 'string' || !/^[A-Za-z0-9_.:-]{1,300}$/.test(call.requestId))) return fail('bad_request', 'invalid answer requestId');
      if (!this.d.knownTarget(call.target)) return ok({ delivery: 'unknown_recipient', reason: `unknown target ${call.target}` });
      const res = this.manager.enqueue({
        target: call.target,
        kind: 'session',
        expect: 'none',
        from,
        standing: 'owner',
        child: from,
        localSender: false,
        event: call.event,
        ...(call.kind === 'quietAnswer' ? { replyMode: 'quiet' as const } : {}),
        requestId: call.requestId,
        // Untrusted display metadata only. Never resolve a wait or fetch an original from this frame.
        ...workTopic(call.topic),
        summary: cleanOneLine(call.line, this.manager.limits.lineMaxChars) || call.event,
        ...(call.body ? { body: call.body } : {}),
        clientId: `far:${call.clientId}`,
        ...(call.requestId ? { ask: { itemId: `li_${askKey('far-answer', from, call.target, call.clientId)}` } } : {}),
        // Unlike a local wait's event, the far side says it: counted as any item from there (a refusal for a rate is
        // retryable, and the far side tries again).
      });
      if (!res.ok && call.requestId && res.code === 'queue_full') return { ...res, retryable: true };
      if (!res.ok) return this.refused(res);
      return ok({ delivery: 'queued', itemId: res.item.id });
    }
    if (call.kind !== 'tell' && call.kind !== 'ask') return fail('bad_request', 'a far call is a tell, an ask or an answer');
    if (call.kind === 'tell') {
      if (call.urgent !== undefined && typeof call.urgent !== 'boolean') return fail('bad_request', 'urgent must be a boolean');
    }
    if (call.hop !== undefined && (!Number.isInteger(call.hop) || call.hop < 0 || call.hop > 64)) return fail('bad_request', 'hop is an integer from 0 to 64');
    if (call.line.length > LISTEN_LIMITS.lineMaxChars) return fail('bad_request', 'line is too long');
    let target = call.target;
    let role: string | undefined;
    const label = roleOfAddress(target);
    if (label === undefined && target.startsWith(ROLE_ADDRESS_PREFIX)) return ok({ delivery: 'unknown_recipient', reason: `target ${JSON.stringify(target)} names no role (write role:<label>)` });
    if (label !== undefined) {
      const r = this.d.resolveRole?.(label);
      if (!r) return ok({ delivery: 'unknown_recipient', reason: `${target} names no role (a role is a label of 1 to 40 characters)` });
      role = r.role;
      if (r.holder === undefined) {
        if (call.kind === 'ask') return ok({ delivery: 'unknown_recipient', role, reason: `no live session holds the role "${role}" to ask` });
        // Held for the role, as a local tell to a role nobody holds (SI-12).
        const held = roleAddress(role);
        const enq = this.manager.enqueue({
          target: held,
          kind: 'tell',
          agentTell: true,
          localSender: false,
          ...tellMetadata(call),
          expect: 'none',
          from,
          standing: 'owner',
          summary: call.line,
          ...(call.body !== undefined ? { body: call.body } : {}),
          ...(call.clientId !== undefined ? { clientId: call.clientId } : {}),
          ...(call.hop !== undefined ? { hop: call.hop } : {}),
        });
        if (!enq.ok) return this.refused(enq);
        return ok({ delivery: 'queued', itemId: enq.item.id, queued: this.manager.pendingCount(held), role, reason: `no live session holds the role "${role}": held until one is given it` } satisfies SessionTellResult);
      }
      target = r.holder;
    }
    const roleOf = role !== undefined ? { role, to: target } : {};
    if (!this.d.knownTarget(target)) return ok({ delivery: 'unknown_recipient', reason: `unknown target ${target}`, ...roleOf });
    if (this.d.isSharedSession(target)) return fail('shared_session', `${target} is a shared conversation; agent ${call.kind}s are refused (RF-16)`);
    if (call.kind === 'tell') {
      const enq = this.manager.enqueue({
        target,
        kind: 'tell',
        agentTell: true,
        localSender: false,
        ...tellMetadata(call),
        expect: 'none',
        from,
        standing: 'owner',
        summary: call.line,
        ...(call.body !== undefined ? { body: call.body } : {}),
        ...(call.clientId !== undefined ? { clientId: call.clientId } : {}),
        ...(call.hop !== undefined ? { hop: call.hop } : {}),
      });
      if (!enq.ok) return this.refused(enq);
      const status = await this.observeDelivery(target, enq.item.id, 'tell');
      return ok({
        delivery: status.delivered ? 'delivered' : 'queued',
        itemId: enq.item.id,
        ...(status.listenerId ? { listenerId: status.listenerId } : {}),
        ...(status.channel ? { channel: status.channel } : {}),
        ...(!status.delivered ? { queued: this.manager.pendingCount(target) } : {}),
        ...(status.reason ? { reason: status.reason } : {}),
        ...roleOf,
      } satisfies SessionTellResult);
    }
    if (typeof call.requestId !== 'string' || !/^[A-Za-z0-9_.:-]{1,300}$/.test(call.requestId)) return fail('bad_request', 'an ask names its requestId');
    if (call.clientId !== undefined && (typeof call.clientId !== 'string' || !call.clientId || call.clientId.length > 256))
      return fail('bad_request', 'an ask clientId is a string of 1 to 256 characters');
    if (call.timeoutMs !== undefined && (!Number.isInteger(call.timeoutMs) || call.timeoutMs < 1000 || call.timeoutMs > 3_600_000))
      return fail('bad_request', 'an ask timeout is 1000 to 3600000 ms');
    return this.enqueueAsk(
      { kind: 'system', principal: null, evidence: 'daemon', via: `far:${from}`, adapter: 'host' },
      call,
      { target, role, from, requestId: call.requestId, waiter: { session: from }, far: true },
    );
  }

  private retryAfter(delay: number, run: () => void): void {
    const t = setTimeout(() => {
      this.retries.delete(t);
      if (!this.stopped) run();
    }, delay);
    t.unref?.();
    this.retries.add(t);
  }

  /** An answer for another deployment, retried with the same event and question identity. */
  private sendAnswerFar(w: Wait, d: WaitDelivery, far: { target: string; link: string }, event: 'needs_you' | 'turn' | 'finished' | 'failed', summary: string): void {
    const call: FarCall = {
      ...(d.answer?.replyMode && w.ask
        ? { kind: 'quietAnswer' as const, requestId: w.ask.requestId, event: 'turn' as const }
        : { kind: 'answer' as const, event, ...(w.ask ? { requestId: w.ask.requestId } : {}) }),
      target: far.target, from: w.child.sessionKey, line: summary,
      clientId: `wait:${w.id}:${askKey(d.eventId)}`,
      ...workTopic(w.ask?.topic),
      ...(w.ask && d.answer?.body ? { body: d.answer.body } : {}),
    };
    const attempt = (i: number): void => {
      void this.farSend(far.link, call).then((out) => {
        if (this.stopped) return; // the durable row is retried on the next start
        // A quiet reply has no wake or separate notification. Never retire its outbox record
        // on a temporary outage. Reuse the same client ID even if an acknowledgement was lost.
        const delay = FAR_ANSWER_RETRY_MS[i] ?? (call.kind === 'quietAnswer' ? FAR_ANSWER_RETRY_MS.at(-1) : undefined);
        // A rolling deployment can reject a well-formed quiet event because only one end
        // knows the new verb. Keep the original pending. Permission refusals remain terminal.
        const upgrading = call.kind === 'quietAnswer' && !out.ok &&
          (out.code === 'unknown_method' || out.code === 'unsupported' || out.code === 'bad_request');
        if (out.ok || (out.retryable !== true && !upgrading) || delay === undefined) {
          if (w.ask) this.d.waits.dispatcher.registry.ackAskDelivery(w.id, d.eventId);
          const reason = !out.ok ? out.code : out.value.delivery === 'unknown_recipient' ? 'unknown_recipient' : undefined;
          try {
            this.d.onSessionWaitDelivered?.(w, d, summary, reason ? 'dropped' : 'queued', reason);
          } catch {
            // best effort
          }
          if (!out.ok) this.d.log('warn', `listen: the answer of ${w.child.sessionKey} to ${far.target}@${far.link} was not delivered (${out.code}: ${out.message})`);
          return;
        }
        const after = out.detail?.retryAfterMs;
        const minDelay = typeof after === 'number' && Number.isFinite(after) ? Math.min(after, 3_600_000) : 0;
        this.retryAfter(Math.max(delay, minDelay), () => attempt(i + 1));
      });
    };
    attempt(0);
  }

  // ---- Listeners ----------------------------------------------------------

  async add(origin: Origin, f: ListenAddRequest): Promise<Outcome> {
    const authErr = await this.checkAccess(origin, f.target);
    if (authErr) return authErr;

    const actor = madeBy(origin);
    // P0-8: deduplicate by (target, madeBy, clientId) BEFORE `canAddListener` and BEFORE creating backing waits.
    if (f.clientId !== undefined) {
      const existing = this.manager.findListenerByClientId(f.target, actor, f.clientId);
      if (existing) return ok(existing);
    }

    const channel = f.channel ?? { via: 'queue' as const };
    const kinds: ListenKind[] = f.kinds?.length ? [...f.kinds] : [...LISTEN_KINDS];
    const info = this.d.targetInfo(f.target);

    // Channel validation at attach time.
    if (channel.via === 'input' || channel.via === 'line' || channel.via === 'exit') {
      if (this.d.isSharedSession(f.target)) {
        return fail('shared_session', `${f.target} is a shared conversation; automatic wake delivery is refused (RF-16)`);
      }
    }
    // Decision 85: typing into a session needs no consent from it, whoever opened its terminal; who may
    // add a listener at all is `checkAccess` above.
    if (channel.via === 'exit') {
      if (info?.supportsExit === false) {
        return fail('not_yet', `exit wake channel is not supported on ${info.harnessKind ?? 'this harness'} yet; use \`input\`, \`wait\`, or \`queue\``);
      }
    }

    // Check listener cap BEFORE registering backing waits so a refused attach never leaks waits.
    const capCheck = this.manager.canAddListener(f.target, channel.via);
    if (!capCheck.ok) return fail(capCheck.code, capCheck.message);

    // Register backing session waits if `--for session` with children is requested.
    const waitIds: string[] = [];
    if (kinds.includes('session') && f.children?.length) {
      for (const child of [...new Set(f.children)]) {
        if (child === f.target) {
          this.dropWaitIds(waitIds);
          return fail('wait_cycle', `session ${f.target} cannot wait on itself`);
        }
        const wr = await this.d.waits.add(origin, {
          child: { sessionKey: child },
          waiter: { session: f.target },
          events: ['needs_you', 'turn', 'finished'],
          until: 'end',
        });
        if (!wr.ok) {
          this.dropWaitIds(waitIds);
          return wr;
        }
        waitIds.push((wr.value as Wait).id);
      }
    }

    const r = this.manager.addListener({
      target: f.target,
      channel,
      kinds,
      ...(f.children?.length ? { children: f.children } : {}),
      ...(waitIds.length ? { waitIds } : {}),
      ...(f.ttlMinutes !== undefined ? { ttlMinutes: f.ttlMinutes } : {}),
      madeBy: actor,
      ...(f.note !== undefined ? { note: f.note } : {}),
      ...(f.clientId !== undefined ? { clientId: f.clientId } : {}),
    });
    if (!r.ok) {
      this.dropWaitIds(waitIds);
      return fail(r.code, r.message);
    }

    return ok(r.listener);
  }

  list(origin: Origin, f: ListenListRequest): Outcome {
    const self = agentSessionOf(origin);
    if (self !== undefined) {
      if (f.target !== undefined && f.target !== self) {
        return fail('forbidden', `session ${self} may only list listeners for ${self}`);
      }
      const res = this.manager.listListeners({
        target: self,
        ...(f.includeEnded !== undefined ? { includeEnded: f.includeEnded } : {}),
      });
      const me = madeBy(origin);
      const listeners = res.listeners.filter((l) => l.madeBy === me);
      const pendingByTarget = res.pendingByTarget[self] !== undefined ? { [self]: res.pendingByTarget[self]! } : {};
      return ok({ listeners, pendingByTarget });
    }
    const res = this.manager.listListeners({
      ...(f.target !== undefined ? { target: f.target } : {}),
      ...(f.includeEnded !== undefined ? { includeEnded: f.includeEnded } : {}),
    });
    if (isHost(origin) || isOwner(origin)) return ok(res);
    const me = madeBy(origin);
    const listeners = res.listeners.filter((l) => l.madeBy === me);
    const allowedTargets = new Set(listeners.map((l) => l.target));
    const pendingByTarget: Record<string, number> = {};
    for (const [k, v] of Object.entries(res.pendingByTarget)) {
      if (allowedTargets.has(k)) pendingByTarget[k] = v;
    }
    return ok({ listeners, pendingByTarget });
  }

  async stopListener(origin: Origin, f: ListenStopRequest): Promise<Outcome> {
    const cur = this.manager.getListener(f.listenerId);
    if (!cur) return fail('not_found', `no listener ${f.listenerId}`);
    const self = agentSessionOf(origin);
    if (self !== undefined) {
      if (cur.target !== self || cur.madeBy !== madeBy(origin)) {
        return fail('forbidden', `session ${self} may not stop listener ${f.listenerId}`);
      }
      return ok(this.manager.stopListener(f.listenerId));
    }
    if (!isHost(origin) && !isOwner(origin) && cur.madeBy !== madeBy(origin)) {
      const authErr = await this.checkAccess(origin, cur.target);
      if (authErr) return authErr;
    }
    return ok(this.manager.stopListener(f.listenerId));
  }

  /** A receipt is actionable only through the very address answerAsk would resolve.
   * The current holder of a session waiter can differ from the original sender. */
  answerDue(id: string, reader?: string) {
    if (!REPLY_ADDRESS.test(`reply:${id}`)) return;
    const waitId = this.manager.legacyAskWait(id) ?? askWaitId(id);
    const wait = this.d.waits.dispatcher.registry.get(waitId);
    if (!wait?.ask || wait.state !== 'active' || wait.ask.itemId !== id ||
        !wait.waiter || 'person' in wait.waiter || typeof wait.waiter.session !== 'string' || !wait.waiter.session ||
        (wait.ask.far && !splitFarAddress(wait.waiter.session)) ||
        !wait.until || typeof wait.until !== 'object' || wait.until.inputId !== `wake:${id}`) return;
    if (reader !== undefined && reader !== wait.child?.sessionKey &&
        (wait.ask.far || wait.waiter.session !== reader)) return;
    const item = this.manager.receivedAsk(id, true);
    if (!item || invalidTopic(item.topic) || item.expect !== 'reply' || item.replyTo !== `reply:${id}` ||
        item.target !== wait.child?.sessionKey || !item.requestId || item.requestId !== wait.ask.requestId ||
        !/^[A-Za-z0-9_.:-]{1,300}$/.test(item.requestId)) return;
    const { seq, target, requestId, replyTo, createdAt, summary, topic } = item;
    return { seq, target, id, requestId, replyTo, createdAt, summary, topic };
  }

  private duePage(f: ListenSummaryRequest, before: number): ListenSummaryResult['answerDue'] {
    const size = Math.min(f.limit ?? ANSWER_DUE_MAX, ANSWER_DUE_MAX);
    const rows: NonNullable<ReturnType<KernelListen['answerDue']>>[] = [];
    // Only probe active waits for this child by primary key. Keep at most one page plus lookahead.
    for (const id of this.d.waits.dispatcher.registry.activeAskItems(f.target)) {
      const item = this.answerDue(id);
      if (!item || item.target !== f.target || item.seq >= before || (f.topic !== undefined && item.topic !== f.topic)) continue;
      if (rows.some(r => r.id === id)) continue;
      rows.push(item);
      rows.sort((a, b) => b.seq - a.seq);
      if (rows.length > size + 1) rows.pop();
    }
    if (!rows.length) return;
    const items: NonNullable<ListenSummaryResult['answerDue']>['items'] = [];
    let bytes = 0;
    for (const { id, requestId, replyTo, createdAt, summary, topic } of rows.slice(0, size)) {
      const entry = { id, requestId, replyTo, createdAt, ...workTopic(topic),
        summary: cleanOneLine(summary.replace(/[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, ''), 120) };
      bytes += Buffer.byteLength(JSON.stringify(entry));
      if (items.length && bytes > 2048) break;
      items.push(entry);
    }
    const last = rows[items.length - 1]!;
    return { items, ...(rows.length > items.length ? { nextCursor: dueCursor(f, last.seq) } : {}) };
  }

  async summary(origin: Origin, f: ListenSummaryRequest): Promise<Outcome> {
    const authErr = await this.checkAccess(origin, f.target);
    if (authErr) return authErr;
    if (!validSummaryCursor(f.cursor, f.latest)) return fail('bad_request', 'invalid summary cursor');
    const continuation = f.cursor?.startsWith('d') ? f.cursor : undefined;
    const before = continuation ? Number(continuation.slice(1, continuation.indexOf('.'))) : Infinity;
    const allowed = clientKeyIdOfOrigin(origin) === undefined &&
      (agentSessionOf(origin) === f.target || isHost(origin) || (origin.kind === 'human' && isOwner(origin)));
    if (continuation && (!allowed || f.cursor !== dueCursor(f, before))) return fail('bad_request', 'invalid summary cursor');
    const page: ListenSummaryResult = continuation
      ? { target: f.target, count: 0, groups: [], hasMore: false }
      : this.manager.summary(f);
    if (allowed && (!f.cursor || continuation)) {
      const due = this.duePage(f, before);
      if (due) page.answerDue = due;
    }
    return ok(page);
  }

  async next(origin: Origin, f: ListenNextRequest, signal?: AbortSignal): Promise<Outcome> {
    const authErr = await this.checkAccess(origin, f.target);
    if (authErr) return authErr;
    if (f.waitId !== undefined && (f.item !== undefined || !f.child || f.kinds?.length !== 1 || f.kinds[0] !== 'session')) {
      return fail('bad_request', 'waitId filters session events from one child only');
    }
    const topicBatch = !f.kinds || (f.kinds.length === 1 && (f.kinds[0] === 'tell' || f.kinds[0] === 'session'));
    if (f.topic !== undefined && (f.item !== undefined || f.child !== undefined || !topicBatch)) {
      return fail('bad_request', 'topic filters a batch of tells or session events');
    }
    if (f.item !== undefined) {
      // items.list prefixes the stable listen id with its source namespace.
      const item = this.manager.readItem(f.target, f.item.startsWith('li:li_') ? f.item.slice(3) : f.item);
      if (!item) return fail('not_found', `${f.target} was sent no item ${f.item}`);
      return ok({ target: f.target, items: [item], remaining: this.manager.pendingCount(f.target) } satisfies ListenNextResult);
    }
    const res = await this.manager.next(
      f.target,
      {
        ...(f.waitMs !== undefined ? { waitMs: f.waitMs } : {}),
        ...(f.once !== undefined ? { once: f.once } : {}),
        ...(f.maxBatch !== undefined ? { maxBatch: f.maxBatch } : {}),
        ...(f.kinds !== undefined ? { kinds: f.kinds } : {}),
        ...(f.child !== undefined ? { child: f.child } : {}),
        ...(f.waitId !== undefined ? { waitId: f.waitId } : {}),
        ...(f.topic !== undefined ? { topic: f.topic } : {}),
      },
      signal,
    );
    return ok(res);
  }

  // ---- Echo-proved pane typing consent (OV-4, RF-17) ----------------------
  // Kept for compatibility: since decision 85 no delivery asks for it (`add`, `handlePushDeliver`, `mayDeliverDirect`).

  async consent(origin: Origin, f: ListenConsentRequest): Promise<Outcome> {
    const self = agentSessionOf(origin);
    if (self !== undefined) {
      if (f.target !== self) {
        return fail('forbidden', `session ${self} may only operate ${self}, not ${f.target}`);
      }
    } else if (!isHost(origin) && !isOwner(origin)) {
      return fail('forbidden', `${origin.principal?.id ?? 'this connection'} may not manage pane typing consent for ${f.target}`);
    }

    switch (f.op) {
      case 'status':
        return ok(this.manager.getConsent(f.target));
      case 'request': {
        const info = this.d.targetInfo(f.target);
        if (!info?.pane) {
          return fail(
            'pane_required',
            `pane typing consent on ${f.target} requires adopting the session with a known pane first (pull listening with \`aio listen add --for tell,ask\` works without adoption)`,
          );
        }
        return ok(this.manager.requestConsent(f.target, info.pane));
      }
      case 'verify': {
        if (!f.code) return fail('bad_request', 'consent verification requires `code`');
        const info = this.d.targetInfo(f.target);
        // Validate pending challenge, expiry, code, and pane identity BEFORE reading the pane screen.
        const pre = this.manager.canVerifyConsent(f.target, f.code, info?.pane);
        if (!pre.ok) return fail(pre.code, pre.message);
        const matched = await this.d.checkPaneEcho(f.target, f.code);
        const r = this.manager.verifyConsent(f.target, f.code, matched, info?.pane);
        if (!r.ok) return fail(r.code, r.message);
        // WN-9: write a wait-free audit notice to the owner's feed when pane typing consent is granted.
        this.d.waits.addOwnerNotice(
          `listen.consent.granted:${f.target}:${r.consent.grantedAt ?? Date.now()}`,
          {
            code: 'listen.consent.granted',
            text: `Echo-proved pane typing consent granted for ${f.target} (rate-limited to ${this.manager.limits.linePerHour}/hour; revoke anytime with \`aio listen consent revoke ${f.target}\`)`,
            target: f.target,
          },
          f.target,
        );
        return ok(r.consent);
      }
      case 'revoke': {
        const consent = this.manager.revokeConsent(f.target);
        // Stop any active `line` listeners on this target immediately (items stay queued for pull).
        for (const l of this.manager.activeListeners(f.target)) {
          if (l.channel.via === 'line' || (l.channel.via === 'input' && this.d.targetInfo(f.target)?.observed)) {
            this.manager.stopListener(l.id);
          }
        }
        this.d.waits.addOwnerNotice(
          `listen.consent.revoked:${f.target}:${consent.revokedAt ?? Date.now()}`,
          {
            code: 'listen.consent.revoked',
            text: `Pane typing consent revoked for ${f.target}`,
            target: f.target,
          },
          f.target,
        );
        return ok(consent);
      }
    }
  }

  // ---- Durable follow-up timers -------------------------------------------

  async addTimer(origin: Origin, f: ListenTimerAddRequest): Promise<Outcome> {
    const target = f.target ?? agentSessionOf(origin);
    if (!target) return fail('bad_request', 'target is required');
    const authErr = await this.checkAccess(origin, target);
    if (authErr) return authErr;
    // RF-16: refuse arming follow-up timers targeting shared conversations.
    if (this.d.isSharedSession(target)) {
      return fail('shared_session', `${target} is a shared conversation; follow-up timers are refused (RF-16)`);
    }
    let wakeStanding: WakeStandingKind | undefined;
    let wakeProfile: string | undefined;
    if (this.d.resolveTimerStanding) {
      const standingRes = await this.d.resolveTimerStanding(target, origin);
      if (!standingRes.ok) return fail(standingRes.code, standingRes.message);
      wakeStanding = standingRes.wakeStanding;
      wakeProfile = standingRes.wakeProfile;
    }
    const r = this.manager.addTimer({
      target,
      ...(f.delayMs !== undefined ? { delayMs: f.delayMs } : {}),
      ...(f.fireAt !== undefined ? { fireAt: f.fireAt } : {}),
      note: f.note,
      madeBy: madeBy(origin),
      ...(wakeStanding !== undefined ? { wakeStanding } : {}),
      ...(wakeProfile !== undefined ? { wakeProfile } : {}),
      bypassMinDelay: agentSessionOf(origin) === undefined,
      ...(f.clientId !== undefined ? { clientId: f.clientId } : {}),
    });
    return r.ok ? ok(r.timer) : fail(r.code, r.message, r.detail);
  }

  listTimers(origin: Origin, f: ListenTimerListRequest): Outcome {
    const self = agentSessionOf(origin);
    if (self !== undefined) {
      if (f.target !== undefined && f.target !== self) {
        return fail('forbidden', `session ${self} may only list timers for ${self}`);
      }
      const all = this.manager.listTimers({
        target: self,
        ...(f.includeEnded !== undefined ? { includeEnded: f.includeEnded } : {}),
      });
      const me = madeBy(origin);
      return ok(all.filter((t) => t.madeBy === me));
    }
    const all = this.manager.listTimers({
      ...(f.target !== undefined ? { target: f.target } : {}),
      ...(f.includeEnded !== undefined ? { includeEnded: f.includeEnded } : {}),
    });
    if (isHost(origin) || isOwner(origin)) return ok(all);
    const me = madeBy(origin);
    return ok(all.filter((t) => t.madeBy === me));
  }

  async cancelTimer(origin: Origin, f: ListenTimerCancelRequest): Promise<Outcome> {
    const cur = this.manager.getTimer(f.timerId);
    if (!cur) return fail('not_found', `no timer ${f.timerId}`);
    const self = agentSessionOf(origin);
    if (self !== undefined) {
      if (cur.target !== self || cur.madeBy !== madeBy(origin)) {
        return fail('forbidden', `session ${self} may not cancel timer ${f.timerId}`);
      }
      return ok(this.manager.cancelTimer(f.timerId));
    }
    if (!isHost(origin) && !isOwner(origin) && cur.madeBy !== madeBy(origin)) {
      const authErr = await this.checkAccess(origin, cur.target);
      if (authErr) return authErr;
    }
    return ok(this.manager.cancelTimer(f.timerId));
  }

  async pauseTimer(origin: Origin, f: ListenTimerPauseRequest): Promise<Outcome> {
    const cur = this.manager.getTimer(f.timerId);
    if (!cur) return fail('not_found', `no timer ${f.timerId}`);
    const self = agentSessionOf(origin);
    if (self !== undefined) {
      if (cur.target !== self || cur.madeBy !== madeBy(origin)) {
        return fail('forbidden', `session ${self} may not pause timer ${f.timerId}`);
      }
    } else if (!isHost(origin) && !isOwner(origin) && cur.madeBy !== madeBy(origin)) {
      const authErr = await this.checkAccess(origin, cur.target);
      if (authErr) return authErr;
    }
    if (cur.state !== 'armed' && cur.state !== 'paused') {
      return fail('bad_request', `timer ${f.timerId} is ${cur.state} and cannot be paused`);
    }
    return ok(this.manager.pauseTimer(f.timerId, 'owner'));
  }

  async resumeTimer(origin: Origin, f: ListenTimerResumeRequest): Promise<Outcome> {
    const cur = this.manager.getTimer(f.timerId);
    if (!cur) return fail('not_found', `no timer ${f.timerId}`);
    const ownerOrHost = isHost(origin) || isOwner(origin);
    const self = agentSessionOf(origin);
    if (self !== undefined) {
      if (cur.target !== self || cur.madeBy !== madeBy(origin)) {
        return fail('forbidden', `session ${self} may not resume timer ${f.timerId}`);
      }
      if (cur.pauseReason === 'self_wake_limit') {
        return fail('forbidden', `timer ${f.timerId} was paused by the self-wake limit; only the owner or host may resume it`);
      }
      const max = this.manager.limits.maxConsecutiveSelfWakes;
      if (cur.madeBy === `session:${cur.target}` && max > 0 && this.manager.getStreak(cur.target).count >= max) {
        const streak = this.manager.getStreak(cur.target);
        return fail(
          'self_wake_limit',
          `${cur.target} reached ${streak.count}/${max} consecutive self-wakes without human or external-channel input; only the owner or host may resume timers now`,
        );
      }
    } else {
      if (!ownerOrHost && cur.pauseReason === 'self_wake_limit') {
        return fail('forbidden', `timer ${f.timerId} was paused by the self-wake limit; only the owner or host may resume it`);
      }
      if (!ownerOrHost && cur.madeBy !== madeBy(origin)) {
        const authErr = await this.checkAccess(origin, cur.target);
        if (authErr) return authErr;
      }
    }
    if (cur.state !== 'paused') {
      return fail('bad_request', `timer ${f.timerId} is ${cur.state} and cannot be resumed`);
    }
    return ok(this.manager.resumeTimer(f.timerId, { resetStreak: ownerOrHost }));
  }

  /**
   * `listen.hold` (feature `reach.wake`, RF-24): read, or set, whether `f.target` holds what is addressed to it for a
   * pull (`hold: true`) instead of being woken with it as input while it does not listen (`false`, the default; what
   * waits is delivered now). A session for itself, the owner, a host, or whoever may operate it.
   */
  async hold(origin: Origin, f: ListenHoldRequest): Promise<Outcome> {
    if (f.target.startsWith(ROLE_ADDRESS_PREFIX)) return fail('bad_request', `${f.target} is a role: a hold is a session's own (name the session)`);
    const authErr = await this.checkAccess(origin, f.target);
    if (authErr) return authErr;
    const h = f.hold === undefined ? this.manager.getHold(f.target) : this.manager.setHold(f.target, f.hold, madeBy(origin));
    const res: ListenHoldResult = {
      target: f.target,
      hold: h !== undefined,
      ...(h ? { since: h.since, madeBy: h.madeBy } : {}),
      pending: this.manager.pendingCount(f.target),
    };
    return ok(res);
  }

  /** RF-24: the standing an item `origin` sends is queued with (`senderStanding`; absent: `other`). */
  private standingOf(origin: Origin): ItemStanding {
    return this.d.senderStanding?.({ origin }) ?? 'other';
  }

  // ---- Internal delivery & wait integration -------------------------------

  /**
   * RF-24: whether an addressed `item` (a tell, an ask, a session event) may wake `target`, which does not listen for
   * it and does not hold (`ListenManager` asked that first): a session `wakeable` says may be, whose machine is live
   * when it is a terminal the host follows; a session event only while it is idle (in a turn, `aio wait` pulls it).
   */
  private mayWake(target: string, item: ListenItem): boolean {
    if (target.startsWith(ROLE_ADDRESS_PREFIX)) return false;
    if (!this.d.wakeable?.(target)) return false;
    if (this.d.isSharedSession(target)) return false;
    const info = this.d.targetInfo(target);
    if (info?.ended) return false;
    if (info?.observed && this.d.isMachineLive && !this.d.isMachineLive(info.machine)) return false;
    if (item.kind === 'session' && this.d.isBusy?.(target)) return false;
    return true;
  }

  /**
   * RF-24: eligible interactive items go in as the session's input, as for a `via: "input"` listener:
   * one framed input (who it is from, untrusted), queued, so an idle session starts a turn with it, a busy one takes it
   * at its next input point (typed ahead where its terminal takes that, else queued with `queuedWhy`). The loop guard
   * ran when each item was accepted (hops, pair window, rates).
   */
  private async handleWake(target: string, items: ListenItem[], markDelivered: (itemIds?: readonly string[]) => number): Promise<PushDeliveryOutcome> {
    if (this.d.isSharedSession(target)) return 'deferred';
    // What the owner's side sent goes in on the owner's behalf (the session keeps its owner standing); the rest as a
    // restricted wake, each its own input, the owner's first. Standing is what each item was queued with (its sender
    // as authenticated then), never its `from` text nor the sender's standing now.
    const owner = new Set(items.filter((i) => this.manager.itemStanding(i.id) === 'owner').map((i) => i.id));
    const groups = [items.filter((i) => owner.has(i.id)), items.filter((i) => !owner.has(i.id))];
    for (const [n, group] of groups.entries()) {
      if (!group.length) continue;
      const ids = group.map((i) => i.id);
      const out = await this.d.deliverSystemInput(target, formatWakeInput(group), group, () => {
        markDelivered(ids);
      }, { owner: n === 0 });
      if (out !== 'delivered') return out;
    }
    return 'delivered';
  }

  /**
   * Decision 68 + 85: whether `item` may be handed to `target` now without a push listener. Every
   * session takes it the same way, whoever opened its terminal, and no session has to consent to it.
   * The one physical difference is a terminal the host did not start: it takes timers (its own, or
   * the owner's) and the owner's `observe` rule items only while its lane is open on a live machine
   * (a harness is never started for it), typed into its pane (`handleDeliverTimer`,
   * `typeIntoPane`). A rule item that grants `answer` standing (`expect: "reply"`) needs its whole
   * prompt, which one pane line cannot carry: for such a terminal it waits for `listen.next`.
   */
  private mayDeliverDirect(target: string, item: ListenItem): boolean {
    // Held for a role nobody holds (SI-12): nothing to deliver to until it is moved to a holder.
    if (target.startsWith('role:')) return false;
    const info = this.d.targetInfo(target);
    if (info?.observed !== true) return true;
    if (item.kind === 'timer') {
      if (!item.timerId) return false;
    } else if (item.kind !== 'request' || item.expect !== 'none') {
      return false;
    }
    if ((info.projected ?? false) === false) return false;
    return this.d.isMachineLive ? this.d.isMachineLive(info.machine) : true;
  }

  /** A direct rule item: hosted input, or for a terminal the host did not start, one line typed into its pane (decision 85). */
  private async handleDeliverRuleItem(item: ListenItem, meta: RuleListenItemMeta, markDelivered: () => void): Promise<PushDeliveryOutcome> {
    if (this.d.targetInfo(item.target)?.observed !== true) return this.d.deliverRuleItem!(item.target, item, meta, markDelivered);
    // RF-16, as on the hosted path: a shared conversation never takes a rule item.
    if (this.d.isSharedSession(item.target)) return 'dead';
    return this.typeIntoPane(item.target, [item], markDelivered);
  }

  private handleTimerFired(item: ListenItem, timer: ListenTimer): void {
    // Decision 40 + WN-9: a timer for a session that has permanently ended settles `'dropped'` with
    // ONE `timer.undeliverable` notice, whatever kind of session it was; a live one stays quiet.
    const info = this.d.targetInfo(timer.target);
    if (info?.ended) {
      this.manager.settleTimerDropped(item.id, timer.id, 'session_ended');
      this.emitUndeliverableNotice(timer, 'session_ended');
    }
  }

  private handleSelfWakeLimit(target: string, count: number, pausedTimers: number, trippedAt: number): void {
    const extraPaused = this.d.onSelfWakeLimit?.(target, count, pausedTimers, trippedAt) ?? 0;
    this.emitSelfWakeLimitNotice(target, count, pausedTimers + extraPaused, trippedAt);
  }

  private async handleDeliverTimer(
    item: ListenItem,
    timer: ListenTimer,
    markDelivered: () => number,
  ): Promise<TimerDeliveryOutcome> {
    const target = timer.target;
    const info = this.d.targetInfo(target);
    // Defense-in-depth (decision 27): re-check at delivery time; a refusal is `'deferred'` (never
    // `'dropped'`) so the item stays pullable via `listen.next` or a pane-typing listener.
    if (!this.mayDeliverDirect(target, item)) return 'deferred';
    if (!info && !this.d.knownTarget(target)) {
      this.emitUndeliverableNotice(timer, 'not_found');
      return { settled: 'dropped', reason: 'not_found' };
    }
    // Re-check shared_session at delivery time (RF-16).
    if (this.d.isSharedSession(target)) {
      this.emitUndeliverableNotice(timer, 'shared_session');
      return { settled: 'dropped', reason: 'shared_session' };
    }
    if (this.d.canResumeForTimer) {
      const check = this.d.canResumeForTimer(target);
      if (!check.resumable) {
        this.emitUndeliverableNotice(timer, check.reason);
        return { settled: 'dropped', reason: check.reason };
      }
    }
    if (this.d.checkTimerDeliveryProfile) {
      const profCheck = await this.d.checkTimerDeliveryProfile(target, timer);
      if (!profCheck.ok) {
        this.emitUndeliverableNotice(timer, profCheck.reason);
        return { settled: 'dropped', reason: profCheck.reason };
      }
    }

    const isSelf = madeBySelf(target, timer.madeBy);
    if (!isSelf && info?.observed === true) {
      // Decision 85: a timer someone else (the owner) armed for a terminal the host did not start is typed
      // into its pane as one framed line, like any item for it.
      const outcome = await this.typeIntoPane(target, [item], () => {
        markDelivered();
      });
      if (outcome === 'dead') {
        this.emitUndeliverableNotice(timer, 'session_ended');
        return { settled: 'dropped', reason: 'session_ended' };
      }
      return outcome;
    }
    const max = this.manager.limits.maxConsecutiveSelfWakes;
    const streak = isSelf ? this.manager.getStreak(target) : undefined;
    if (isSelf && max > 0 && streak!.count >= max) {
      return { paused: 'self_wake_limit' };
    }
    const nextCount = isSelf ? streak!.count + 1 : undefined;

    let text = `[timer ${timer.id}] ${timer.note}`;
    if (!isSelf && timer.madeBy) {
      text += `\nset by: ${timer.madeBy}`;
    }
    if (isSelf && max > 0 && nextCount === max) {
      text += `\n[self-wake ${nextCount}/${max}: further self-wakes are blocked until a person or outside event arrives]`;
    }

    const channelContext: Record<string, string | number | boolean> = {
      channel: 'timer',
      timerId: timer.id,
      firedAt: timer.firedAt ?? (this.d.now?.() ?? Date.now()),
      madeBy: timer.madeBy,
      ...(isSelf && max > 0 && nextCount !== undefined ? { selfWakeCount: nextCount, selfWakeMax: max } : {}),
    };

    const outcome = await this.d.deliverTimerInput!(target, text, item, timer, channelContext, () => {
      markDelivered();
    });
    if (typeof outcome === 'object' && 'settled' in outcome) {
      this.emitUndeliverableNotice(timer, outcome.reason);
    }
    return outcome;
  }

  private async handlePushDeliver(
    listener: Listener,
    items: ListenItem[],
    markDelivered?: (itemIds?: readonly string[]) => number,
  ): Promise<PushDeliveryOutcome> {
    const target = listener.target;
    // Re-check shared_session at delivery time (RF-16).
    if (this.d.isSharedSession(target)) return 'deferred';

    const info = this.d.targetInfo(target);
    const via = listener.channel.via;

    if (via === 'line' || (via === 'input' && info?.observed)) {
      const ids = items.map((i) => i.id);
      const outcome = await this.typeIntoPane(target, items, () => {
        if (markDelivered) markDelivered(ids);
        else this.manager.markDelivered(ids, undefined, false, 'listen');
      });
      if (outcome === 'dead') {
        for (const item of items) {
          if (item.kind === 'timer' && item.timerId) {
            const timer = this.manager.getTimer(item.timerId);
            if (timer) {
              this.manager.settleTimerDropped(item.id, timer.id, 'session_ended');
              this.emitUndeliverableNotice(timer, 'session_ended');
            }
          }
        }
      }
      return outcome;
    }

    if (via === 'input') {
      const text = formatListenSystemInput(items);
      const ids = items.map((i) => i.id);
      return this.d.deliverSystemInput(target, text, items, () => {
        if (markDelivered) markDelivered(ids);
        else this.manager.markDelivered(ids, undefined, false, 'listen');
      });
    }

    return 'deferred';
  }

  /**
   * OV-4 + RF-17 + decision 85: type `items` into `target`'s pane as ONE framed line (≤ 200 chars, no
   * body), only while its machine is live and within the per-pane line quota; the pane path itself
   * types only into an idle prompt (`deliverPaneLine` defers otherwise). No consent is asked of the
   * session: who may send at all was decided when the item was accepted. The line carries no body,
   * so the items stay unread until the session runs the command the line names (`listen.next`).
   */
  private async typeIntoPane(target: string, items: ListenItem[], markDelivered: () => void): Promise<PushDeliveryOutcome> {
    const info = this.d.targetInfo(target);
    if (this.d.isMachineLive && !this.d.isMachineLive(info?.machine)) return 'deferred';
    if (!this.manager.hasLineQuota(target, info?.pane)) return 'deferred';
    const line = formatListenLine(items);
    const ids = items.map((i) => i.id);
    const outcome = await this.d.deliverPaneLine(target, line, items, () => {
      markDelivered();
      this.manager.markTyped(ids);
    });
    if (outcome === 'delivered') {
      this.manager.bumpLineQuota(target, info?.pane);
      this.recordObserveTyped(target, line.length, info?.pane, ids);
    }
    return outcome;
  }

  private recordObserveTyped(target: string, chars: number, pane: ObservePane | undefined, itemIds: string[]): void {
    try {
      this.d.hub.append(target, {
        ts: this.d.now?.() ?? Date.now(),
        level: 'detail',
        audience: 'status',
        durability: 'durable',
        visibility: 'operators',
        body: {
          t: 'observe.typed',
          reason: 'listen.line',
          chars,
          ...(pane ? { pane } : {}),
          ...(itemIds.length ? { itemIds: itemIds.slice(0, 50) } : {}),
        },
      });
    } catch (err) {
      this.d.log('warn', `${target}: observe.typed not written: ${(err as Error).message}`);
    }
  }

  private handleListenerEnded(listener: Listener): void {
    if (listener.waitIds?.length) this.stopWaitIds(listener.waitIds);
    if (listener.kinds.includes('answer') && this.manager.activeListeners(listener.target, 'answer').length === 0) {
      const pending = this.d.waits.dispatcher.list({ waiter: listener.target, state: 'active' });
      for (const w of pending) {
        if (!w.ask?.listenerOnly) continue;
        this.dropPendingItem(w.ask.itemId);
        this.dropWaitIds([w.id]);
      }
      this.d.onAnswerListenerGone?.(listener.target);
    }
  }

  private stopWaitIds(waitIds: readonly string[]): void {
    for (const id of waitIds) {
      try {
        this.d.waits.dispatcher.stopWait(id);
      } catch (err) {
        this.d.log('warn', `listen stopWait ${id}: ${(err as Error).message}`);
      }
    }
  }

  private dropWaitIds(waitIds: readonly string[]): void {
    for (const id of waitIds) {
      try {
        this.d.waits.drop(id);
      } catch (err) {
        this.d.log('warn', `listen dropWait ${id}: ${(err as Error).message}`);
      }
    }
  }

  /** Receives claimed wait deliveries for `{ session }` waiters and enqueues them as `kind: 'session'`. */
  private onSessionWait(w: Wait, d: WaitDelivery): void {
    if (!('session' in w.waiter)) return;
    const target = w.waiter.session;
    const event =
      d.event === 'needs_you'
        ? 'needs_you'
        : d.block.status === 'failed'
          ? 'failed'
          : d.event === 'finished'
            ? 'finished'
            : 'turn';
    // Session items carry the id separately so a long link request id cannot crowd out the answer.
    const { requestId, ...block } = d.block;
    const summary = d.answer?.line ?? waitNoticeLine({ event: d.event, block }, 200);
    // An ask that came from another deployment (RF-25): its answer goes back through the link (tried again while no
    // relay is set: after a restart, until the module that links deployments is up).
    const far = (w.ask ? w.ask.far : !this.d.knownTarget(target)) ? splitFarAddress(target) : undefined;
    if (far) {
      this.sendAnswerFar(w, d, far, event, summary);
      return;
    }
    const res = this.manager.enqueue({
      target,
      kind: 'session',
      expect: 'none',
      from: w.child.sessionKey,
      standing: this.d.senderStanding?.({ session: w.child.sessionKey }) ?? 'other',
      child: w.child.sessionKey,
      localSender: true,
      event,
      summary,
      replyMode: d.answer?.replyMode,
      requestId,
      ...workTopic(w.ask?.topic),
      ...(w.ask && d.answer?.body ? { body: d.answer.body } : {}),
      clientId: `wait:${w.id}:${w.ask ? askKey(d.eventId) : d.eventId}`,
      ...(w.ask ? { ask: { itemId: `li_${askKey('answer', w.id, d.eventId)}` } } : {}),
      skipRateCheck: true,
    });
    if (w.ask) {
      if (!res.ok && res.code === 'queue_full') {
        this.retryAfter(2_000, () => this.onSessionWait(w, d));
        return;
      }
      this.d.waits.dispatcher.registry.ackAskDelivery(w.id, d.eventId);
    }
    try {
      this.d.onSessionWaitDelivered?.(
        w,
        d,
        summary,
        res.ok ? 'queued' : 'dropped',
        res.ok ? undefined : res.code,
      );
    } catch {
      // best effort
    }
  }

  private async observeDelivery(
    target: string,
    itemId: string,
    kind: ListenKind,
  ): Promise<{ delivered: boolean; listenerId?: string; channel?: Listener['channel']['via']; reason?: string }> {
    const active = this.manager.activeListeners(target, kind);
    const primary = active[0];
    // Let long pollers claim first. A quiet send need not wait for an unrelated admission on a busy target.
    await new Promise((r) => setImmediate(r));
    let row = this.manager.delivery(itemId);
    if (row?.state === 'pending' && (row.mode !== 'quiet' || primary?.channel.via === 'input' || primary?.channel.via === 'line')) {
      await this.manager.idleTarget(target);
      row = this.manager.delivery(itemId);
    }
    const delivered = row?.state === 'delivered';
    if (delivered && row?.mode === 'wake') return { delivered, channel: 'input' };
    if (delivered && row?.mode === 'pull' && (!primary || primary.channel.via === 'input' || primary.channel.via === 'line')) {
      return { delivered, channel: 'queue' };
    }
    const held = !delivered && !primary && this.manager.getHold(target) !== undefined;
    return {
      delivered,
      ...(primary ? { listenerId: primary.id, channel: primary.channel.via } : {}),
      ...(!delivered && !primary ? { reason: held ? 'held_for_pull' : row?.mode === 'quiet' ? 'quiet' : 'no_active_listener' } : {}),
    };
  }

  private async checkAccess(origin: Origin, target: string): Promise<Outcome | undefined> {
    const self = agentSessionOf(origin);
    if (self !== undefined) {
      if (target === self) return undefined;
      return fail('forbidden', `session ${self} may only operate ${self}, not ${target}`);
    }
    if (isHost(origin) || isOwner(origin)) return undefined;
    if (this.d.mayOperate && (await this.d.mayOperate(target, origin))) return undefined;
    return fail('forbidden', `${origin.principal?.id ?? 'this connection'} may not operate ${target}`);
  }
}
