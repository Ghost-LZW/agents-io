import { held as queueHeld, planQueue, queueChange, type QueueEntry as Queued } from './queue-management.js';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  agyContinuations,
  shownRun,
  STEER_RESULTS,
  checkCompactedBody,
  checkLaunchRecord,
  classifyRequestRisk,
  nextBoundDeclaration,
  mediaBlocks,
  routeKey,
  type AgyContinuation,
  type AgentResolver,
  type BodyOf,
  type CapturedItemDiff,
  type Command,
  type Decision,
  type QueuedWhy,
  type HarnessAdapter,
  type HarnessAvailability,
  type HarnessCaps,
  type HarnessEvent,
  type HarnessSession,
  type ActivityControl,
  type ActivityReply,
  type InputMode,
  type InputRecord,
  type QueueAction,
  type QueueResult,
  type LiveFrame,
  type LiveStartArgs,
  type LiveTurnContext,
  type LoopGuardTrip,
  type ObserveDeclaration,
  type Origin,
  type OutboundKind,
  type ReplyRoute,
  type RequestNextAction,
  type RequestPassUp,
  type RequestHistory,
  type RequestRiskLevel,
  type RequestWaitState,
  type ResolvedBy,
  type Resolver,
  type RunSpec,
  type SessionEvent,
  type TurnContext,
  type TurnEnd,
  type TurnProvenance,
} from '@agents-io/protocol';
import type { Hub } from './hub.js';
import {
  buildResumeHint,
  CONTEXT_DEFAULTS,
  fingerprintOf,
  isExternalInput,
  observeContentHash,
  PARTICIPANTS_MAX,
  type EventDraft,
  type Participant,
  type RequestFingerprint,
  type SessionLog,
  type SessionSnapshot,
  type SessionState,
  type Visibility,
} from './log.js';
export { buildResumeHint, CONTEXT_DEFAULTS, PARTICIPANTS_MAX, type Participant } from './log.js';
import { OWNER_LABEL } from './identity.js';
import { trustedWakeStanding, withDefaults, type FullPolicy, type SessionPolicy } from './policy.js';
import { GROUPISH } from './watch.js';
import { LoopGuard, loopGuardMessage, turnCause, type LoopGuardOptions, type LoopGuardStats, type TurnCause } from './loop-guard.js';

export interface ModelReviewArgs {
  sessionKey: string;
  request: BodyOf<'request.opened'>;
  ctx: TurnContext;
  model: string;
  prompt?: string;
  /** The harness's own form of the request (its `request.opened` event's `native`). */
  native?: unknown;
  signal: AbortSignal;
}

/**
 * Host-provided model review. Return a decision, or `escalate` to hand the request on: to
 * `resolver` when given, else to the model resolver's `escalate`, else to `Policy.escalate`.
 */
export type ModelReviewer = (args: ModelReviewArgs) => Promise<Decision | { escalate: true; reason?: string; resolver?: Resolver }>;

/** Default maximum causal delegation chain depth for agent delegation rules (`RQ-8`, `io.rules`). */
export const DEFAULT_MAX_DELEGATION_DEPTH = 3;

/** Read-only snapshot of an open pending request inside `Lane`. */
export interface PendingRequestSnapshot {
  requestId: string;
  body: BodyOf<'request.opened'>;
  resolver: Resolver;
  turnId?: string;
  turnKey: string;
  openedAt: number;
  waitingSince: number;
  riskLevel: RequestRiskLevel;
  waitState: RequestWaitState;
  screen?: boolean;
  /** Answered in its terminal only (`answers: "none"`, or a pane card without choices): no deadline, no default, nobody here answers it. */
  inTerminal?: boolean;
  confirmed?: boolean;
  agentSessionKey?: string;
  appointmentId?: string;
  appointedBy?: string;
  agentDeadlineAt?: number;
  passUp?: RequestPassUp;
}

/** Options for `Lane.reopenRequest` when transitioning a pending request to a new resolver. */
export interface ReopenRequestOptions {
  /** Recheck a pending transition in the lane after asynchronous grant cleanup. */
  expectedTurnKey?: string;
  expectedAgent?: string;
  stillAuthorized?: () => boolean;
  passUp?: RequestPassUp;
  waitingSince?: number;
  agentDeadlineAt?: number;
  appendPassUpNote?: boolean;
  notice?: {
    code: BodyOf<'notice'>['code'];
    message: string;
    level?: 'detail' | 'primary';
  };
}

/** Policy parameters governing request reminders, expiry/parking, and declared question defaults (`RQ-7`). */
export interface RequestWaitPolicy {
  /** Sorted strictly increasing reminder offsets (ms) from `waitingSince` (default `[600_000, 7_200_000]`). */
  remindAfterMs?: readonly number[];
  /** Expiry/parking timeout (ms) from `waitingSince` (default `86_400_000` = 24h). */
  expireAfterMs?: number;
  /** Default delay (ms) before assuming declared defaults on eligible non-high-risk questions (default `600_000` = 10m). */
  questionDefaultAfterMs?: number;
  /** Optional upper cap (ms) on asker-supplied `request.opened.defaultAfterMs`. */
  questionDefaultMaxMs?: number;
}

/** Built-in standalone defaults for request waiting policy (`RQ-7`). */
export const DEFAULT_REQUEST_WAIT_POLICY: Readonly<{
  remindAfterMs: readonly number[];
  expireAfterMs: number;
  questionDefaultAfterMs: number;
}> = {
  remindAfterMs: [600_000, 7_200_000],
  expireAfterMs: 86_400_000,
  questionDefaultAfterMs: 600_000,
};

/** Grace window (ms) after `interrupt()` on request expiry before closing a local harness session. */
export const PARK_INTERRUPT_GRACE_MS = 10_000;

/** Persisted waiting-lifecycle state hydrated for a request across a daemon restart. */
export interface InitialRequestWaitState {
  history?: RequestHistory;
  state?: RequestWaitState;
  openedAt?: number;
  waitingSince?: number;
  reminderStage?: number;
  remindedAt?: number[];
  defaultAt?: number;
  expiresAt?: number;
  agentSessionKey?: string;
  appointmentId?: string;
  appointedBy?: string;
  agentDeadlineAt?: number;
  passUp?: RequestPassUp;
}

/** Waiting-lifecycle state transition emitted by `Lane` for `RequestWaitStore` / `RequestChangeEvent`. */
export interface RequestWaitStateUpdate {
  sessionKey: string;
  turnId?: string;
  /** Stable turn key: `turnId` when in a turn, else `idle:<openedAt>`. */
  turnKey: string;
  requestId: string;
  kind: BodyOf<'request.opened'>['kind'];
  title: string;
  state: RequestWaitState;
  openedAt: number;
  waitingSince: number;
  riskLevel: RequestRiskLevel;
  nextAction?: RequestNextAction;
  nextActionAt?: number;
  nextReminderIndex?: number;
  reminderStage: number;
  remindedAt: number[];
  defaultAt?: number;
  declaredDefaults?: Record<string, string | string[]>;
  expiresAt?: number;
  agentSessionKey?: string;
  appointmentId?: string;
  appointedBy?: string;
  agentDeadlineAt?: number;
  passUp?: RequestPassUp;
  parkedResumeHint?: string;
  settledAt?: number;
  settledReason?: string;
  /** Attribution and deliberate rationale only. The answer itself stays out of wait history. */
  outcome?: { by: ResolvedBy; decisionKind?: Decision['kind']; note?: string };
  /** True when this update is a state/milestone change after the initial open. */
  updated?: boolean;
  /** True when a reminder's durable stage advance was already committed atomically by `onRequestMilestone`. */
  reminderCommitted?: boolean;
}

/** Milestone notification emitted by `Lane` when a waiting reminder fires. */
export interface RequestMilestoneEvent {
  type: 'remind';
  sessionKey: string;
  turnId?: string;
  turnKey: string;
  requestId: string;
  request: BodyOf<'request.opened'>;
  /** 1-based reminder stage that fired (`1`, `2`, ...). */
  stage: number;
  totalStages: number;
  openedAt: number;
  waitingSince: number;
  remindedAt: number;
  riskLevel: RequestRiskLevel;
  nextAction?: RequestNextAction;
  nextActionAt?: number;
  nextReminderIndex?: number;
  defaultAt?: number;
  declaredDefaults?: Record<string, string | string[]>;
  expiresAt?: number;
  screen?: boolean;
  /** Answered in its terminal only (`answers: "none"`, or a pane card without choices): no deadline, no default, nobody here answers it. */
  inTerminal?: boolean;
}

/** Next scheduled milestone returned by `RequestScheduleDriver.nextMilestone` (docs/design/io-rules §2.3). */
export interface RequestNextMilestone {
  action: 'deliver_steps' | 'default_assume' | 'expire_park';
  at: number;
  token?: string;
  meta?: {
    nextAction?: RequestNextAction;
    nextActionAt?: number;
    nextReminderIndex?: number;
    defaultAt?: number;
    expiresAt?: number;
  };
}

/** Read-only query passed to `RequestScheduleDriver.nextMilestone`. */
export interface RequestMilestoneQuery {
  sessionKey: string;
  turnId?: string;
  turnKey: string;
  requestId: string;
  request: BodyOf<'request.opened'>;
  resolver: Resolver;
  ctx: TurnContext;
  openedAt: number;
  waitingSince: number;
  now: number;
  riskLevel: RequestRiskLevel;
  screen?: boolean;
  /** Answered in its terminal only (`answers: "none"`, or a pane card without choices): no deadline, no default, nobody here answers it. */
  inTerminal?: boolean;
  declaredDefaults?: Record<string, string | string[]>;
  /** Effective expiry ceiling from harness `req.expiresAt` / host `HumanResolver.timeoutMs` / `LaneOptions.requestTimeoutMs`. */
  expireCapAt?: number;
  reminderStage: number;
}

/** Arguments passed to `RequestScheduleDriver.fireSteps` when `deliver_steps` is due. */
export interface RequestStepFireArgs extends RequestMilestoneQuery {
  token?: string;
  initial?: boolean;
}

/** Result returned by `RequestScheduleDriver.fireSteps` so `Lane` stays synchronized with durable wait state. */
export interface RequestStepFireResult {
  delivered: boolean;
  state?: RequestWaitState;
  reminderStage?: number;
  remindedAt?: number[];
  nextAction?: RequestNextAction;
  nextActionAt?: number;
  nextReminderIndex?: number;
}

/**
 * Boundary-clean timed-step scheduler injected into `LaneOptions` so `Lane` owns `Lane.serial()`
 * timing, `RS-7` confirmation gating, and `settle()` ordering without importing `@agents-io/kernel`.
 */
export interface RequestScheduleDriver {
  /** An unavailable delegate can fall through to the human before a grant is created. */
  initialPassUp?(req: BodyOf<'request.opened'>): RequestPassUp | undefined;
  /** Rule review inputs lose their standing when the asking lane revokes the grant. */
  isGrantInputActive?(inputId: string, target: string): boolean;
  nextMilestone(ctx: RequestMilestoneQuery): RequestNextMilestone | undefined;
  fireSteps(ctx: RequestStepFireArgs): Promise<RequestStepFireResult>;
}

/** Summary of an expired-parked request returned by `LookupExpiredRequest`. */
export interface ExpiredRequestInfo {
  sessionKey: string;
  turnId?: string;
  requestId: string;
  resumeHint: string;
  expiredAt?: number;
}

/** Lookup helper for expired-parked requests across `Lane`, `Ingress`, `Gateway`, and `FeedDeliverer`. */
export type LookupExpiredRequest = (query: {
  sessionKey?: string;
  requestId: string;
  turnId?: string;
}) => ExpiredRequestInfo | undefined;

/** Stable turn key for `request_wait_state` and `feed_deliveries`: `turnId` or `idle:<openedAt>`. */
export function requestTurnKey(turnId: string | undefined, openedAt: number): string {
  return turnId !== undefined ? turnId : `idle:${openedAt}`;
}

/**
 * Validate declared defaults on a `request.opened` body (`RQ-6`, `RQ-7`).
 * Returns a map of `question.id -> defaultAnswer` only when the request is an eligible non-high-risk
 * `question` (never `elicitation`), has no `secret` questions, every question declares a valid
 * non-empty `defaultAnswer` matching `options[].label` (when options exist), and `decisionAllowed` permits it.
 */
export function validateDeclaredDefaults(req: BodyOf<'request.opened'>): Record<string, string | string[]> | undefined {
  if (req.kind !== 'question') return undefined;
  if (classifyRequestRisk(req) === 'high') return undefined;
  const questions = req.questions;
  if (!questions || questions.length === 0) return undefined;
  if (questions.some((q) => q.secret === true)) return undefined;

  const answers: Record<string, string | string[]> = {};
  for (const q of questions) {
    const da = q.defaultAnswer;
    const optLabels = q.options && q.options.length > 0 ? new Set(q.options.map((o) => o.label)) : undefined;
    if (q.multiSelect === true) {
      if (!Array.isArray(da) || da.length === 0) return undefined;
      for (const v of da) {
        if (typeof v !== 'string' || v.trim().length === 0) return undefined;
        if (optLabels && !optLabels.has(v)) return undefined;
      }
      answers[q.id] = [...da];
    } else {
      if (typeof da !== 'string' || da.trim().length === 0) return undefined;
      if (optLabels && !optLabels.has(da)) return undefined;
      answers[q.id] = da;
    }
  }
  if (!decisionAllowed(req, { kind: 'answer', answers })) return undefined;
  return answers;
}

export interface LaneOptions {
  agyContinuationOwner?: (proof: AgyContinuation) => string | undefined;
  /** Optional local file snapshots bracket actual dispatch, never admission or queue edits. */
  checkpoint?: { begin(turnId: string, harness: string): Promise<void> | undefined; finish(turnId: string, discard: boolean): void };
  sessionKey: string;
  harness: HarnessAdapter;
  hub: Hub;
  /**
   * U20 (`reply.check`): is this route checked by an `outbound.scoped` host's scope right now.
   * `undefined`: no scope is declared, and turn events carry no `checked`.
   */
  replyCheck?: (route: ReplyRoute | null) => boolean | undefined;
  /**
   * U20: wait (bounded by the caller) until the checked answer of `turnId` has settled, before the next
   * turn of this session starts: the order in a checked conversation stays, and a `held` notice
   * (`heldNotice`) reaches the next turn first.
   */
  settleGate?: (turnId: string) => Promise<void>;
  /**
   * HC-7 (feature `item.tool`): keep an MCP tool item's `tool { server, name }` in the log. Off (or
   * absent): it is left out, and the item reads as it did before the field existed.
   */
  itemTool?: () => boolean;
  policy?: SessionPolicy;
  cwd?: string;
  /** Native session/thread id to resume on first open. */
  resume?: string;
  /**
   * Several harnesses (named instances): the adapter a turn's `RunSpec.harness`
   * names. Each open uses it; a turn naming another adapter than the open
   * session's closes that session and opens the new one (next generation).
   * `harness` stays the adapter events are attributed to before the first open.
   * `run` (the turn's plan): another adapter object for the same id when that harness needs a new
   * process for it (a model it cannot switch to in-process, INVARIANTS PL-4): the binding is closed
   * and opened again on the same native session (`resumeFor` keys on the id).
   */
  harnessFor?: (name: string, run?: RunSpec) => HarnessAdapter;
  /** End an external terminal process before replacing its proxy. */
  beforeReplace?: (instance: string) => Promise<void>;
  /** Native id to resume when opening this adapter id (with `harnessFor`; wins over `resume`). */
  resumeFor?: (harnessId: string) => string | undefined;
  importHistoryFor?: (harnessId: string) => boolean;
  /**
   * The caps the lane probed and goes by from now on (`HarnessAdapter.probe`, before each open on a
   * new adapter), with that adapter's id: what a client is told the session can do (feature
   * `session.caps`, CL-1). `assumed`: a stand-in the harness did not declare (not to be told).
   * `version`: what the harness said it is in the same probe (feature `sessions.where`, SI-1), for
   * `placement.harness.version`; the host keeps it per instance.
   */
  onCaps?: (caps: HarnessCaps, harnessId: string, assumed: boolean, version?: string) => void;
  /** Feature `session.info` (SI-3): called once after `adapter.open(...)` resolves, so the host can record `session.started` when the start differs from the last. */
  onOpened?: (info: { session: HarnessSession; adapter: HarnessAdapter; run: RunSpec; by?: string }) => void;
  /**
   * Optional recovery hook invoked when a harness `open()` fails before any session has opened on
   * this lane (`!this.hasOpened`). When it returns a replacement `RunSpec` (e.g. falling back from
   * an optional hosting mode to the default one), the lane re-resolves the adapter, re-probes caps,
   * advances `generation`, and retries `open()` once with the replacement run.
   */
  onOpenFallback?: (
    err: unknown,
    run: RunSpec,
  ) =>
    | { run: RunSpec; onSucceeded?: () => void; onFailed?: (fallbackErr: unknown) => void }
    | Promise<{ run: RunSpec; onSucceeded?: () => void; onFailed?: (fallbackErr: unknown) => void } | undefined>
    | undefined;
  /**
   * Host MCP endpoint mounted into the harness. A function is called on every open
   * (each harness binding), so the host can mint one token per run.
   */
  mcp?: LaneMcp | ((args: { sessionKey: string; generation: number; harnessId: string }) => LaneMcp | undefined);
  harnessOptions?: Record<string, unknown>;
  modelReviewer?: ModelReviewer;
  /** Maximum causal delegation chain depth before escalating to `human` (default `3`, `RQ-8`). */
  maxDelegationDepth?: number;
  /** Owners eligible to preempt a pending agent request (RQ-8) or type into their terminal (IN-11). */
  ownerPrincipals?: () => readonly string[];
  /** Agent-tenant mode (`policy.agentOwner`, TN-7): suppress external `replyRoute` in escalated fallback routes on non-owner turns. */
  agentOwner?: boolean;
  /**
   * The route behind a route key a human resolver names, so a request asked of people who are
   * not in the turn's own conversation (e.g. the owner, about a guest's turn) gets its card there.
   */
  routeOf?: (routeKey: string) => ReplyRoute | undefined;
  /**
   * Optional per-request expiry override (ms) for standalone lanes and tests; honored as
   * `expireAfterMs` override when provided (default waiting policy parks at 24h).
   */
  requestTimeoutMs?: number;
  /** Per-request waiting policy resolver (deployment / agent / binding precedence). */
  requestWaitPolicy?: (req: BodyOf<'request.opened'>, ctx: TurnContext) => RequestWaitPolicy | undefined;
  /** Called whenever a waiting request opens, updates milestones, or settles. */
  onRequestWaitState?: (update: RequestWaitStateUpdate) => void;
  /** Called when a waiting reminder milestone fires (at most once per overdue catch-up). Return `false` if deferred/uncommitted. */
  onRequestMilestone?: (event: RequestMilestoneEvent) => boolean | void | Promise<boolean | void>;
  /** Boundary-clean IO Rules timed-step scheduler driver (`deliver_steps` / `default_assume` / `expire_park`). */
  requestScheduler?: RequestScheduleDriver;
  /** Hydrate persisted waiting state for a request across a daemon restart. */
  initialWaitState?: (args: { sessionKey: string; turnId?: string; turnKey: string; requestId: string }) => InitialRequestWaitState | undefined;
  /** Look up a persisted expired-parked request so late answers return `request_expired` + `resumeHint`. */
  lookupExpiredRequest?: LookupExpiredRequest;
  /** Grace window (ms) waiting for `turn.completed` after `interrupt()` on request expiry before closing a local harness (default 10_000). */
  parkInterruptGraceMs?: number;
  /** Grace window (ms) after local adopting harness reopen before withdrawing unconfirmed hydrated requests (default 2000). */
  requestConfirmGraceMs?: number;
  /** How many times an admitted-but-unconsumed input is re-queued before it is rejected (default 1). */
  requeueLimit?: number;
  /**
   * After a refusal before typing (`agent_blocked`, retryable: the turn ends `not_started`, IN-10) the
   * queue waits for the session's next idle signal or the end of a turn the agent runs by itself;
   * with neither, it tries again after this long (default 10 min), and again after each refusal. The
   * input is kept as long as the session lives, whatever the number of refusals: only a withdrawal
   * (`take`) or the lane closing takes it off the queue.
   */
  blockedRetryMs?: number;
  /** Synthetic ephemeral headline right after `turn.started` (default `Thinking…`; null disables). */
  thinkingHeadline?: string | null;
  newId?: (prefix: string) => string;
  /**
   * Context-only inputs (binding `context`, watch `context`; revisions latest-wins) are
   * handed to the next turn ahead of its triggering inputs, at most this many / this many
   * characters of content (the most recent win; one line says how many older ones were
   * left out). Defaults: `CONTEXT_DEFAULTS`. `maxItems: 0` turns the hand-over off.
   */
  context?: { maxItems?: number; maxChars?: number };
  /** Tee of raw harness events (conformance checks, debugging). */
  onHarnessEvent?: (e: HarnessEvent) => void;
  /** Non-streamed captured item diff hook (feature `session.item.diff`, SI-9). */
  onItemDiff?: (sessionKey: string, diff: CapturedItemDiff) => void;
  /**
   * The session may be an adopted terminal agent (docs/design/observe-only §5.5; a module's agent):
   * admission reads its latest `session.bound.observe` from the log at the first input. Without it
   * only a `session.bound.observe` the harness sends while the lane is open counts.
   */
  observable?: boolean;
  /**
   * Called after the completed turn has been written to the session log; `checked`: the turn was
   * checked (U20: `turn.started.checked`, or a checked route added to it).
   */
  onTurnCompleted?: (turnId: string, status: Exclude<BodyOf<'turn.completed'>['status'], 'not_started'>, checked: boolean) => void;
  /** A live (realtime voice) on this session ended, whichever side ended it (decision 11). */
  onLiveEnded?: (liveId: string, reason: string) => void;
  /**
   * Who spoke the delegation the harness just reported (decision 11 amendment), stamped like
   * an inbound sender (channel's `LiveEndpoint.speaker`, evidence capped, `Policy.identify`).
   * `atMs` is when the harness reported it. Undefined (or a throw): unknown speaker.
   */
  liveSpeaker?: (a: { liveId: string; atMs: number }) => Promise<LiveSpeakerOrigin | undefined>;
  /**
   * Hop and same-pair limits checked on every input that would start or join a turn
   * (docs/design/agent-messaging §4.4); defaults `LOOP_GUARD_DEFAULTS`. `false` turns it off.
   */
  loopGuard?: LoopGuardOptions | false;
  /**
   * The loop guard stopped an input (it was recorded as context with
   * `channelContext.loopGuard`, and a `loop_guard` notice is in this session's log),
   * e.g. to tell the sending session and record it for `explain`. Errors are ignored.
   */
  onLoopGuard?: (a: { sessionKey: string; input: InputRecord; trip: LoopGuardTrip }) => void;
  /** An input with a cause was admitted (as an input or as context), e.g. to index it for `explain --chain`. Errors are ignored. */
  onCause?: (a: { sessionKey: string; input: InputRecord }) => void;
  /** Called once after a live harness session's event stream closes on its own (outside `this.serial`). */
  onHarnessClosed?: () => void;
  /**
   * When true (isolated/attested lanes), only explicit `openHarness()` may spawn a harness process.
   * If a live harness exits while inputs are queued, `ensureSession` rejects the queued turn instead
   * of lazily spawning an unattested worker.
   */
  requireEagerOpen?: boolean;
  /**
   * Macrotask yield budget (ms) for `Lane.consume()` across the shared `Hub` slice clock
   * (default `CONSUME_YIELD_BUDGET_MS` = `8`).
   */
  consumeYieldBudgetMs?: number;
}

/** Default macrotask slice budget (ms) for `Lane.consume()`. */
export const CONSUME_YIELD_BUDGET_MS = 8;

/** A live running on the session (decision 11): what delegated inputs are attributed to. */
export interface LiveInfo {
  liveId: string;
  title: string;
  /** Where the live happens (the channel's media peer). */
  route: ReplyRoute;
  /** Route of the turn that opened it: delegated turns may send text there. */
  controlRoute: ReplyRoute | null;
  /** Principal id of whoever started it (the owner of the turn that called `live_join`); approvals of delegated turns are asked of them. */
  startedBy?: string | null;
}

/** A delegation's speaker as identified (`LaneOptions.liveSpeaker`). */
export interface LiveSpeakerOrigin {
  kind: Origin['kind'];
  principal: Origin['principal'];
  evidence: Origin['evidence'];
  displayName?: string;
}

export interface LaneMcp {
  url: string;
  token: string;
  transport?: 'http' | 'sse';
}

export type CommandResult =
  | { ok: true; disposition?: BodyOf<'input.admitted'>['disposition'] | 'duplicate' }
  | { ok: false; reason: string; message?: string };

/**
 * What a caller learns while a command runs (`Lane.command`, `Lane.observe`): the daemon keeps a
 * client's answer to a command that carries an op id (`client.opId`) with the event that decided it.
 */
export interface CommandHooks {
  /** A fresh ID-10 owner assertion, checked against this session again at dispatch.
   * Never part of the command, its recorded input or the turn's own authority. */
  ownerSteer?: (pane: boolean) => boolean;
  /**
   * Called once, inside the transaction (`Hub.batch`) of the event that decides the command, with
   * what the command then answers: an input's `input.admitted` (or its `input.rejected` when a
   * policy hook threw), an interrupt's `input.cancelled`. A throw rolls the event back and fails the
   * command, and the lane forgets an input it did not admit (the same one again is admitted then,
   * `admitting`); but a steered input, which the harness already has, is admitted all the same
   * (without the answer) before the command fails. Not called when the command writes no such event
   * (a duplicate, a refusal).
   */
  decided?(r: CommandResult, e: SessionEvent): void;
  /**
   * An interrupt without `turnId`: the turn it resolved (null: none ran), reported before it does
   * anything, so a retry can act on that turn and never on one that starts later (`pinned`).
   */
  resolved?(turnId: string | null): void;
  /** An interrupt: the turn resolved the first time (`resolved`; null: none ran). Acts on it only, like `turnId`. */
  pinned?: string | null;
  /**
   * An interrupt the host issues itself under its caller's origin (a run's deadline, the daemon stopping): who
   * the turn's `end.by` names, instead of the origin's kind (HC-11).
   */
  stopBy?: NonNullable<TurnEnd['by']>;
}

interface PaneSteer {
  selected?: Queued;
  preceding: Set<Queued>;
  cancelled?: boolean;
  ownerSteer?: CommandHooks['ownerSteer'];
}

/** A context-only input recorded but not yet handed to a turn. */
interface PendingContext {
  /** Latest revision. */
  input: InputRecord;
  /** Input id it is handed under: its own, or `<id>@<seq>` for a revision of one already handed. */
  handId: string;
  /** A revision of an input an earlier turn already saw. */
  revised: boolean;
}

/** What one turn is handed ahead of its triggering inputs. */
interface ContextBatch {
  /** Records as handed (marked `context: true`, the omitted-count line first). */
  records: InputRecord[];
  /** The pending entries this batch takes (handed or omitted), by original input id. */
  taken: [string, PendingContext][];
}

interface ActiveTurn {
  turnId: string;
  inputs: InputRecord[];
  attempts: Map<string, number>;
  owner: string | null;
  replyRoute: ReplyRoute | null;
  run: RunSpec | undefined;
  /**
   * The session runs this turn without the lane having started it (`turn.started.initiator`: `harness`,
   * a delegation or the agent going on by itself; `foreign`, typed in its terminal). It holds the
   * queue all the same (IN-10), until its `turn.completed` or the session's next idle signal.
   */
  unstarted?: 'harness' | 'foreign';
  /** Between planning and the harness accepting the turn. */
  starting: boolean;
  /**
   * The lane wrote this turn's `turn.started` itself with the dispatch (an adapter with
   * `dispatch: 'durable'`, docs/design/host-executor §6.2): from here on a failure ends the turn.
   */
  logged?: boolean;
  interruptRequested: boolean;
  /**
   * The lane asked the harness to stop this turn, and on whose behalf (`TurnEnd.by`; null: not known):
   * the first ask. Its `turn.completed.end` names them unless the turn finished anyway (HC-11).
   */
  stopBy?: TurnEnd['by'] | null;
  deliveries: ReplyRoute[];
  consumed: Set<string>;
  /** An uncertain direct dispatch was admitted already. A pending promotion still needs its admission on receipt. */
  promotions?: Map<string, 'pending' | 'confirmed' | 'unconfirmed'>;
  /** The harness reported consuming inputs this turn was not given. */
  foreignConsumed: boolean;
  /** Input ids of a turn adopted from a previous host; their records are not in memory. */
  adopted?: Set<string>;
  /** Sender and command facts only, for a working pane recovered across a host restart. */
  paneSources?: { origin: Origin; command: boolean }[];
  /**
   * The profile the harness actually runs the turn under, when known: the planned one for a turn
   * the lane started, the one the harness reports for a turn it started itself (a delegation).
   */
  harnessProfile?: string;
  /** The turn carries a delegation of this live (decision 11 amendment): approvals go to its starter. */
  live?: LiveTurnContext;
  /**
   * Context records handed ahead of the inputs (ids as handed). The harness may report
   * them consumed or not: neither requeues them nor makes the turn ambiguous.
   */
  context: InputRecord[];
  /**
   * Messages typed into this turn's terminal while it ran (IN-11), once typed: the turn's inputs as policy hooks
   * see them (`context().inputs`), as a steered input is, so what they carry (an inbox wake's hop, RF-24) holds for
   * what the turn does next. Kept apart from `inputs` (their admission and consumption are the typed message's own).
   */
  typedAhead?: InputRecord[];
  /** U20: the turn is checked (its reply route was in scope as it started, or a checked route was added). */
  checked?: boolean;
  /** Set when an unanswered request expired and parked this turn (`RQ-7`). */
  parkReason?: { code: string; message: string };
  /** Grace timer waiting for `turn.completed` after interrupt-on-park (local harnesses only). */
  parkTimer?: ReturnType<typeof setTimeout>;
}

/** A turn the log shows open from a previous host process. */
type Dangling = NonNullable<SessionSnapshot['turn']> & { parkReason?: { code: string; message: string } };

interface ResolvedRequestWaitPolicy {
  remindAfterMs: number[];
  expireAfterMs: number;
  questionDefaultAfterMs: number;
  questionDefaultMaxMs?: number;
}

interface PendingRequest {
  body: BodyOf<'request.opened'>;
  resolver: Resolver;
  turnId: string | undefined;
  audience: SessionEvent['audience'];
  timer?: ReturnType<typeof setTimeout>;
  abort?: AbortController;
  /**
   * A request of a terminal agent's pane or terminal (`session.bound.observe.answers` `"screen"` or
   * `"none"`, observe-only §6): a settling decision is pressed as keys in the pane (OV-5), whoever
   * gives it (decision 68); any owner may answer it, as an owner may type there.
   */
  screen?: boolean;
  /**
   * Answered in its terminal only, the one physical limit (decision 68): the session takes no answers
   * from here (`answers: "none"`), or the pane card has no choices to press. Nobody here answers it;
   * no deadline, no default.
   */
  inTerminal?: boolean;
  /**
   * Hydrated from `SessionSnapshot.pendingRequests` across a restart (`RS-7`): `false` until the
   * adopting harness re-offers / confirms `requestId`. Milestone timers are deferred while `false`.
   */
  confirmed?: boolean;
  /** Original `request.opened` timestamp (epoch ms). Never changes across escalation. */
  openedAt: number;
  /** Timestamp (epoch ms) when the request entered human/host waiting (reset on escalation). */
  waitingSince: number;
  /** Harness item id carried by `request.opened`, used to verify identity on restart confirmation/replay. */
  itemId?: string;
  /** Fail-closed risk level (`RQ-6`). */
  riskLevel: RequestRiskLevel;
  /** Current waiting-lifecycle state (`RQ-7`). */
  waitState: RequestWaitState;
  /** Number of reminder stages already delivered (`0` = none yet). */
  reminderStage: number;
  /** Epoch ms timestamps when each reminder stage fired. */
  remindedAt: number[];
  /** Epoch ms when declared defaults will be assumed automatically, if eligible. */
  defaultAt?: number;
  /** Validated declared defaults keyed by question id, if eligible. */
  declaredDefaults?: Record<string, string | string[]>;
  /** Effective expiry/park deadline (epoch ms); always `undefined` on a request answered in its terminal only (`inTerminal`). */
  expiresAt?: number;
  /** Next scheduled milestone action. */
  nextAction?: RequestNextAction;
  /** Epoch ms when `nextAction` is scheduled. */
  nextActionAt?: number;
  /** 1-based reminder index when `nextAction === 'remind'`. */
  nextReminderIndex?: number;
  /** Effective resolved waiting policy for this request. */
  waitPolicy: ResolvedRequestWaitPolicy;
  /** True once `onRequestWaitState` tracking has begun for this request. */
  waitTracked?: boolean;
  /** Appointed delegate session key (while `pending_agent` or carried for `passUp` attribution). */
  agentSessionKey?: string;
  /** Appointment id authorizing the delegate review. */
  appointmentId?: string;
  /** Owner principal who appointed the delegate. */
  appointedBy?: string;
  /** Turn context & generation captured for agent escalation / pass-on. */
  ctx?: TurnContext;
  gen?: number;
  /** Epoch ms deadline for an active `pending_agent` review. */
  agentDeadlineAt?: number;
  /** Findings carried when an appointed agent passed this request up to a person. */
  passUp?: RequestPassUp;
}

function sameRequestFingerprint(a: RequestFingerprint, b: RequestFingerprint): boolean {
  if (a.kind !== b.kind || a.title !== b.title || a.allowAlways !== b.allowAlways || a.requireHuman !== b.requireHuman) return false;
  if (a.allowedDecisionsJson !== b.allowedDecisionsJson) return false;
  if (a.questionsJson !== b.questionsJson) return false;
  if (a.itemId !== undefined && b.itemId !== undefined && a.itemId !== b.itemId) return false;
  // Codex `file_change` derives `inputPreview` from in-memory `fileItems` which may be absent after restart;
  // when both carry `itemId` on a `file_change`, `itemId` + `kind` + `title` identify the request.
  if (a.kind === 'file_change' && a.itemId !== undefined && b.itemId !== undefined) return true;
  return a.inputPreview === b.inputPreview;
}

function turnReqKey(turnId: string | undefined, requestId: string): string {
  return `${turnId ?? ''}\u0000${requestId}`;
}

/**
 * Unconfirmed resolution kept in memory strictly for replaying the very same request of an
 * unsettled turn after a crash between committing `request.resolved` and delivering `respond`
 * to an adopting harness (RQ-1, RS-7). Never reused across turns or harness processes.
 */
interface ReplayableResolved {
  turnId: string | undefined;
  decision: Decision | null;
  reason?: string;
  allowSessionAs?: 'allow_once';
  secret?: boolean;
  /** Settled as `runtime_cancelled` (a pane card's keys are not pressed for it). */
  cancelled?: boolean;
  fingerprint: RequestFingerprint;
  /** Rebuilt from the pre-restart durable log (delivery to the harness was not confirmed before crash). */
  fromLog: boolean;
  /** Binding generation in which we already forwarded this decision on a harness re-offer. */
  replayedGen?: number;
}

const principalId = (i: InputRecord) => i.origin.principal?.id;

/**
 * Inputs merge into one turn only if they share a principal and a reply route.
 * Unknown senders (principal null) never merge with anything.
 */
function batchKey(i: InputRecord): string | null {
  // Never batch timer or schedule wakes together (or with other inputs): each wake carries its own standing.
  if (i.wakeStanding !== undefined || (i.origin.kind === 'system' && (i.origin.adapter === 'timer' || i.origin.adapter === 'schedule'))) {
    return null;
  }
  const p = principalId(i);
  if (p === undefined) return null;
  return `${p}\u0000${i.replyRoute ? routeKey(i.replyRoute) : '-'}`;
}

/**
 * The harness's own command (`/compact`), marked by the daemon only (CT-2, CT-3): it runs as a
 * turn of its own, never batched with other inputs and handed no context (the context waits for
 * the next turn), so the harness reads nothing but the command.
 */
const isNativeCommand = (i: InputRecord) => i.channelContext.nativeCommand === true;
const paneCommand = (record: InputRecord) => isNativeCommand(record) || record.content.some(block => block.type === 'text' && block.text.trimStart().startsWith('/'));

const sameRoute = (a: ReplyRoute | null, b: ReplyRoute | null) =>
  (a === null && b === null) || (a !== null && b !== null && routeKey(a) === routeKey(b));

/** On whose behalf an interrupt stops a turn (`TurnEnd.by`), by the origin that asked: a person, an agent; else not known (null). */
const stopperOf = (o: Origin): TurnEnd['by'] | null => (o.kind === 'human' ? 'person' : o.kind === 'agent' ? 'agent' : null);

/**
 * The harness refused the lane's turn before anything of it reached the agent (observe-only §5.3:
 * `agent_blocked`, retryable; nothing consumed): the turn never began and ends `not_started` (IN-10).
 */
function refusedBeforeTyping(t: ActiveTurn, b: BodyOf<'turn.completed'>): boolean {
  return b.status === 'failed' && b.error?.code === AGENT_BLOCKED && b.error.retryable === true && t.consumed.size === 0 && !t.unstarted && !t.adopted?.size && !t.parkReason && !t.interruptRequested;
}

/**
 * A turn's `end` once the lane asked to stop it (`by`; null: on behalf of someone not known; undefined:
 * not asked), HC-11: a turn that did not complete reads `interrupted` by them, whatever the harness
 * said beyond that (it does not know who asked), unless it gave its own reason (a limit, a refusal) or
 * its own `by` (its watchdog). A turn that completed anyway, or whose outcome is not known
 * (`ambiguous`), keeps what the harness said.
 */
function stoppedEnd(b: BodyOf<'turn.completed'>, by: TurnEnd['by'] | null | undefined): TurnEnd | undefined {
  if (by === undefined || (b.status !== 'interrupted' && b.status !== 'failed')) return b.end;
  const e = b.end;
  if (e && ((e.reason !== 'interrupted' && e.reason !== 'failed') || e.by !== undefined)) return e;
  return { reason: 'interrupted', ...(by ? { by } : {}) };
}

/**
 * One per session; the single writer of its log and the only caller of its
 * harness session. The lane owns the input queue: the harness only ever sees
 * one batch (one principal, one reply route) per turn, and a steer only when its
 * caps allow and the principal owns the active turn.
 */
export class Lane {
  readonly sessionKey: string;
  private readonly policy: FullPolicy;
  private readonly newId: (prefix: string) => string;
  private queue: Queued[] = [];
  private editDeadline?: ReturnType<typeof setTimeout>;
  private turn: ActiveTurn | undefined;
  private session: HarnessSession | undefined;
  private unsubItemDiff: (() => void) | undefined;
  private caps: HarnessCaps | undefined;
  /** `caps` are a stand-in until the harness can say (`probe`'s `assumed`): probed again on the next open. */
  private capsAssumed = false;
  /** The adapter of the open session (or the last one, or `o.harness` before any). */
  private adapter: HarnessAdapter;
  private generation = 0;
  /** How many harness sessions this Lane instance has opened (`1` = the initial post-restart adoption open). */
  private sessionOpens = 0;
  private hasOpened = false;
  private lastRun: RunSpec | undefined;
  /** Profile the currently open `this.session` was launched with (cleared whenever `this.session` is cleared). */
  private sessionOpenedProfile: string | undefined;
  /** A hand-entered prompt may precede the first run planned by this lane. */
  private paneOpenRun?: RunSpec;
  /** Profile of the most recent turn verified to have started/consumed inputs (never overwritten by `start_failed`). */
  private lastVerifiedProfile: string | undefined;
  private state: SessionState = 'idle';
  private requests = new Map<string, PendingRequest>();
  /** Request ids resolved in this session (rebuilt from log); used only to distinguish `already_resolved` from `unknown_request` when no pending request matches. */
  private resolvedIds = new Set<string>();
  /** Resolved (turnId, requestId) pairs suppress duplicate live offers and settlements (RQ-1). */
  private resolvedByTurn = new Set<string>();
  /**
   * Latest expired-parked requests by `requestId` for returning `request_expired` + `resumeHint`
   * on late answers. Cleared whenever a newer turn opens or settles non-expired for `requestId`
   * (PR #138 reused-`requestId` invariant, `RQ-1`).
   */
  private expiredByRequest = new Map<string, { turnId: string | undefined; resumeHint: string; expiredAt?: number }>();
  /**
   * Request ids whose most recent resolution in this session was non-expired; prevents a stale
   * `lookupExpiredRequest` hit from overriding `already_resolved` when a later turn reused `requestId`.
   */
  private nonExpiredResolvedIds = new Set<string>();
  /** Grace timers waiting for `turn.completed` after interrupt-on-park (when not attached to `ActiveTurn`). */
  private parkTimers = new Set<ReturnType<typeof setTimeout>>();
  /**
   * Resolutions whose delivery to an adopting harness is unconfirmed (pre-restart unsettled turn
   * or failed in-process `respond`), keyed by `(turnId, requestId)` and cleared on turn completion,
   * dangling settlement, or harness process close/replacement (RQ-1, RS-7).
   */
  private replayableResolved = new Map<string, ReplayableResolved>();
  private known = new Set<string>();
  /**
   * Turns the session began with no input the lane gave (`turn.started` from the harness with no
   * `inputIds`: typed in its terminal, or a message another agent wrote there): a prompt such a turn
   * shows (`user_message`) is recorded as the input it is (HX-13). The most recent 256.
   */
  private readonly inputless = new Set<string>();
  private observedInputs = new Map<string, InputRecord>();
  private chain: Promise<unknown> = Promise.resolve();
  private idleWaiters: (() => void)[] = [];
  private closed = false;
  private closeReason = 'lane closed';
  private withdrawReason: string = LANE_CLOSED;
  private detached = false;
  private preserveQueue = false;
  private adoptionBarrier: { gen: number; promise: Promise<void>; resolve: () => void } | undefined;
  private confirmTimer: ReturnType<typeof setTimeout> | undefined;
  private dangling: Dangling | undefined;
  /** U20: the last checked turn, whose answer must settle before the next turn starts. */
  private checkedPending: string | undefined;
  /** The harness was opened (once) to give it a chance to adopt `dangling` before a new turn settles it. */
  private adoptionChecked = false;
  /** Provenance of recent turns, by turn id (bounded). */
  private provenances = new Map<string, TurnProvenance>();
  /**
   * What context-only and watched inputs handed to earlier turns bring into every later
   * turn (they stay in the harness conversation).
   */
  private ctxSeen = { any: false, external: false, group: false };
  private readonly ctxLimits: { maxItems: number; maxChars: number };
  /** Context-only inputs recorded but not handed to a turn yet: original input id → entry, in arrival order. */
  private pendingCtx = new Map<string, PendingContext>();
  /** Pending context pushed out by `maxItems` before a turn took it (reported in the omitted line). */
  private ctxDropped = 0;
  /** Original ids of context inputs already handed to a turn (bounded). */
  private handedCtx = new Set<string>();
  /** Senders of this session's inputs, least recent first (bounded, `PARTICIPANTS_MAX`), keyed by channel and user id. */
  private people = new Map<string, Participant>();
  private live: LiveInfo | undefined;
  /** The run delegated turns begin under while the live runs (`LiveStartArgs.delegationRun`): plan over no inputs. */
  private delegationRun: RunSpec | undefined;
  /** Delegations (live.handoff) waiting for the turn the harness starts for them. */
  private handoffs = new Map<string, InputRecord>();
  /** Lives the lane itself recorded as ended (closing with one open). */
  private endedLives = new Set<string>();
  /**
   * Delegations the loop guard stopped (bounded): recorded as context, but the harness has
   * them already, so a turn that carries one is interrupted and its consumed reports are
   * not this turn's inputs.
   */
  private stoppedHandoffs = new Set<string>();
  private readonly guard: LoopGuard | undefined;
  /** The chain of the last turn: an adopted turn (no inputs in memory) keeps it. */
  private lastCause: TurnCause | undefined;
  /** The availability the queue waits on (`HarnessAdapter.availabilityOf`), and its unsubscribe. */
  private awaitingAvail: { av: HarnessAvailability; off: () => void } | undefined;
  /** The away period (`HarnessAvailability.since`) the `executor_away` notice was recorded for. */
  private awayNoticed: number | undefined;
  /**
   * The terminal refused the last turn before typing (`agent_blocked`, observe-only §5.3; the turn
   * ended `not_started`, IN-10): the queue waits for the session's next idle signal (the harness's
   * `session.state idle`) or a turn the agent runs by itself; with neither, `blockedRetryMs`.
   */
  private blockedHold: { timer: ReturnType<typeof setTimeout>; reason: string } | undefined;
  /** An observed session's turn the agent runs by itself: when the queue tries again without its end (`probeUnstarted`). */
  private unstartedProbe: ReturnType<typeof setTimeout> | undefined;
  /**
   * A message typed into a terminal that takes input while it works (`ObserveDeclaration.typeAhead`,
   * IN-11), dispatched under its own id while `into` runs, not yet settled by the harness. `late`:
   * not settled within `blockedRetryMs`; the queue no longer waits for it.
   */
  private ahead: { id: string; inputs: InputRecord[]; into: string; run: RunSpec; consumed: boolean; late: boolean; timer: ReturnType<typeof setTimeout>; steer?: PaneSteer } | undefined;
  /** The terminal refused the last message typed while it worked: none is typed again until a request is answered or the agent is idle. */
  private aheadHeld = false;
  /** Wakes the pump when the oldest input queued while away expires. */
  private expiryTimer: ReturnType<typeof setTimeout> | undefined;
  /** `restoreQueued` ran (once per lane). */
  private restored = false;
  /** The queue `restoreQueued` took back was told about already (an `executor_away` notice after the last turn began): the away period goes on. */
  private awayToldBefore = false;
  /** True when the lane hydrated from v4 fast-start indexes instead of full-log `rebuildContext`. */
  private readonly fastHydrated: boolean;
  /** True when the durable log already contains at least one non-observe_only admission (survives live rollback). */
  private hasDispatchedFromLog = false;

  constructor(private readonly o: LaneOptions) {
    this.sessionKey = o.sessionKey;
    this.adapter = o.harness;
    this.policy = withDefaults(o.policy);
    this.newId = o.newId ?? ((p) => `${p}_${randomUUID()}`);
    this.guard = o.loopGuard === false ? undefined : new LoopGuard(o.loopGuard ?? {});
    this.ctxLimits = {
      maxItems: Math.max(0, o.context?.maxItems ?? CONTEXT_DEFAULTS.maxItems),
      maxChars: Math.max(1, o.context?.maxChars ?? CONTEXT_DEFAULTS.maxChars),
    };
    // A log written by an earlier host: continue its generations, and remember a turn it left open
    // so the harness can adopt it (turn.adopted) or the next turn settles it as ambiguous.
    const snap = o.hub.snapshot(o.sessionKey);
    this.generation = snap.generation;
    this.lastRun = snap.turn?.run;
    const log = o.hub.log;
    this.fastHydrated = Boolean(
      log.laneContext &&
        log.readBySeqs &&
        log.turnRequests &&
        log.hasInput &&
        log.inputMeta &&
        log.observedInputs &&
        log.lookupRequest &&
        this.ctxLimits.maxItems === CONTEXT_DEFAULTS.maxItems,
    );
    if (this.fastHydrated) {
      if (snap.seq > 0) this.hydrateFast(snap);
      else this.observeDecl = null;
    }
    // A turn a terminal a person opened runs (the binding that holds the session declares one agents-io
    // did not start, whoever started the session: decision 68) is that terminal's, never settled
    // `host_restarted` by the kernel: its observe session resumes from its cursor and ends the turn
    // when the transcript says so (or `process_exited` if the terminal exited). The lane holds it as
    // the turn it held before the restart, adopted: what was queued behind it waits for its end.
    const observed = snap.turn && o.observable ? this.observeDeclaration() : null;
    // `origin: "pane"`: the executor's marker on a binding the host launched (no part of the declaration's shape).
    if (snap.turn && observed !== null && (observed as { origin?: unknown }).origin !== 'pane') {
      this.turn = this.adoptedTurn(snap.turn.turnId, snap.turn.inputIds, snap.turn);
      // One typed in the terminal (no input of the lane's): a turn the agent runs by itself (IN-10).
      if (!snap.turn.inputIds.length) this.turn.unstarted = 'foreign';
      this.track(snap.turn.turnId, []);
      this.probeUnstarted(this.turn);
    } else {
      this.dangling = snap.turn ? { ...snap.turn } : undefined;
    }
    // Context recorded but not handed over before the previous host stopped is still handed to the next turn;
    // the ids it admitted stay known.
    if (!this.fastHydrated && snap.seq > 0) this.rebuildContext(log.read(o.sessionKey, 0));
  }

  private hydrateFast(snap: SessionSnapshot): void {
    const log = this.o.hub.log;
    const ctx = log.laneContext!(this.sessionKey);
    this.hasDispatchedFromLog = ctx.hasDispatched;
    this.ctxDropped = ctx.ctxDropped;
    this.ctxSeen = { ...ctx.ctxSeen };
    this.awayToldBefore = ctx.awayToldBefore;
    this.observeDecl = this.o.observable ? ctx.observeDecl : null;
    this.observeGen = this.o.observable ? ctx.observeGen : undefined;
    for (const p of ctx.people) {
      this.people.set(`${p.channel}\u0000${p.userId}`, p);
    }
    if (ctx.pendingCtx.length > 0) {
      const evs = log.readBySeqs!(this.sessionKey, ctx.pendingCtx.map((p) => p.seq));
      const bySeq = new Map(evs.map((e) => [e.seq, e]));
      for (const p of ctx.pendingCtx) {
        const e = bySeq.get(p.seq);
        if (e?.body.t === 'input.admitted' && e.body.input) {
          this.pendingCtx.set(p.inputId, { input: e.body.input, handId: p.handId, revised: p.revised });
        }
      }
    }
    const reqs = snap.turn
      ? log.turnRequests!(this.sessionKey, snap.turn.turnId)
      : log.turnRequests!(this.sessionKey, '', { resolvedAfterSeq: ctx.lastTurnStartSeq });
    for (const r of reqs) {
      if (r.resolvedSeq === null || r.fingerprintJson === null) continue;
      const reqTurnId = r.turnKey === '' ? undefined : r.turnKey;
      const k = turnReqKey(reqTurnId, r.requestId);
      this.replayableResolved.set(k, {
        turnId: reqTurnId,
        decision: r.decision,
        ...(r.reason !== null ? { reason: r.reason } : {}),
        ...(r.allowSessionAs ? { allowSessionAs: r.allowSessionAs } : {}),
        ...(r.secret ? { secret: true } : {}),
        ...(r.by === 'runtime_cancelled' ? { cancelled: true } : {}),
        fingerprint: JSON.parse(r.fingerprintJson) as RequestFingerprint,
        fromLog: true,
      });
      if (r.state === 'expired_parked' || r.state === 'expired_unparkable') {
        this.expiredByRequest.set(r.requestId, {
          turnId: reqTurnId,
          resumeHint: r.resumeHint ?? buildResumeHint(this.sessionKey, r.title ?? undefined, r.state === 'expired_unparkable'),
          ...(r.resolvedTs !== null ? { expiredAt: r.resolvedTs } : {}),
        });
      }
    }
  }

  private isKnownInput(inputId: string): boolean {
    return this.known.has(inputId) || (this.fastHydrated && this.o.hub.log.hasInput?.(this.sessionKey, inputId)?.hasDispatched === true);
  }

  private hasObservedInput(inputId: string): boolean {
    return this.observedInputs.has(inputId) || (this.fastHydrated && this.o.hub.log.hasInput?.(this.sessionKey, inputId)?.hasObserve === true);
  }

  private isResolvedInTurn(turnId: string | undefined, requestId: string): boolean {
    const k = turnReqKey(turnId, requestId);
    if (this.resolvedByTurn.has(k)) return true;
    if (!this.fastHydrated) return false;
    const rec = this.o.hub.log.lookupRequest?.({ sessionKey: this.sessionKey, turnKey: turnId ?? '', requestId });
    if (rec && rec.resolvedSeq !== null) {
      this.resolvedByTurn.add(k);
      return true;
    }
    return false;
  }

  private unsettledInputs(turnId: string, inputIds: string[]): string[] {
    const log = this.o.hub.log;
    if (this.fastHydrated && log.turnStatus && log.inputMeta) {
      const info = log.turnStatus(this.sessionKey, turnId);
      if (info) {
        const tail = log.read(this.sessionKey, Math.max(0, info.openedSeq - 1));
        return unsettledInputsOfFast(tail, log, this.sessionKey, turnId, inputIds);
      }
    }
    return unsettledInputsOf(log.read(this.sessionKey, 0), turnId, inputIds);
  }

  // ---- public API ---------------------------------------------------------

  /** Apply a command. Commands and harness events are processed one at a time. */
  command(cmd: Command, hooks?: CommandHooks): Promise<CommandResult> {
    return this.serial(() => this.handle(cmd, hooks));
  }

  /**
   * Record a context-only input: logged with its record (so a restart can rebuild it),
   * never starts a turn, handed to the next turn that starts here ahead of that turn's
   * own inputs. Same inputId = revision, latest wins. Digest items are not handed: their
   * digest turn carries them.
   */
  observe(input: InputRecord, hooks?: Pick<CommandHooks, 'decided'>): Promise<CommandResult> {
    return this.serial(async () => {
      // The same message again (a redelivery, also after a restart): not a revision. A message this
      // session first got from the conversation's history is the same message, whatever its rendering.
      const prior = this.observedInputs.get(input.inputId);
      if (prior) {
        if (sameContent(prior, input) || prior.channelContext.history !== undefined) return { ok: true, disposition: 'duplicate' } as const;
      } else if (this.fastHydrated) {
        const meta = this.o.hub.log.hasInput?.(this.sessionKey, input.inputId);
        if (meta?.hasObserve && (meta.observeIsHistory || meta.observeContentHash === observeContentHash(input))) {
          return { ok: true, disposition: 'duplicate' } as const;
        }
      }
      this.recordContext(input, hooks?.decided);
      this.indexCause(input);
      return { ok: true, disposition: 'observe_only' } as const;
    });
  }

  /**
   * U20: a checked answer was held. Recorded as context at once (not behind `serial`: the next turn
   * may be waiting in `settleGate` for exactly this), so the next turn reads it before its inputs.
   * The same input id again is ignored.
   */
  heldNotice(input: InputRecord): void {
    if (this.closed || this.hasObservedInput(input.inputId)) return;
    this.recordContext(input);
  }

  /**
   * U20: the card of a request was held by the exit check: the request settles as cancelled (the
   * harness gets a deny with `message`), so the turn does not wait for an answer nobody can give.
   */
  cancelRequest(requestId: string, message: string): void {
    if (!this.requests.has(requestId)) return;
    void this.serial(() => this.settle(requestId, { kind: 'deny', message }, 'runtime_cancelled')).catch(() => undefined);
  }

  /**
   * The running turn is also rendered on `route` (`run.start` with more `observe` routes than its
   * reply route): `turn.delivery_added { reason: 'mirror' }`, with `checked` while a scope is declared
   * (U20: a mirror in scope is checked like any added route, and makes the turn checked).
   */
  mirror(turnId: string, route: ReplyRoute): void {
    const t = this.turn;
    const at = t && t.turnId === turnId ? t : undefined;
    const checked = at ? this.addedChecked(at, route) : this.routeChecked(route);
    this.o.hub.append(this.sessionKey, { ts: Date.now(), turnId, level: 'detail', audience: 'status', durability: 'durable', body: { t: 'turn.delivery_added', turnId, route, reason: 'mirror', ...checked } });
  }

  /**
   * Earlier messages of the conversation a dispatched input came from (`ChannelAdapter.history`,
   * CHANNELS §1c), marked `channelContext.history`: recorded as context like `observe`, in
   * the order they were sent among the pending context, except those this session already has
   * (admitted, recorded as context, handed) and, for `chat`, all of them once this session has
   * dispatched anything. Never starts a turn. Resolves with the input ids recorded.
   */
  history(records: InputRecord[], scope: 'thread' | 'chat'): Promise<string[]> {
    return this.serial(async () => {
      if (this.closed || (scope === 'chat' && this.dispatched())) return [];
      const out: string[] = [];
      for (const r of records) {
        if (this.isKnownInput(r.inputId) || this.hasObservedInput(r.inputId)) continue;
        this.recordContext({ ...r, channelContext: { ...r.channelContext, history: scope } });
        out.push(r.inputId);
      }
      return out;
    });
  }

  /** Whether this session ever admitted an input to start or join a turn (across restarts: from its log). */
  dispatched(): boolean {
    return this.hasDispatchedFromLog || this.known.size > 0;
  }

  /**
   * Who wrote in this session, most recent first: the senders of its inputs (dispatched and
   * context) that came from channel messages, at most `PARTICIPANTS_MAX`; never this
   * deployment's own messages. Rebuilt from the log when the lane opens.
   */
  participants(): Participant[] {
    return [...this.people.values()].reverse();
  }

  private notePerson(input: InputRecord): void {
    const c = input.channelContext;
    const userId = c.senderId;
    if (typeof userId !== 'string' || !userId || input.origin.self) return;
    const channel = input.origin.adapter;
    const key = `${channel}\u0000${userId}`;
    const prior = this.people.get(key);
    const name = typeof c.senderName === 'string' && c.senderName ? c.senderName : prior?.name;
    const principal = input.origin.principal?.id ?? prior?.principal;
    const isBot = typeof c.senderIsBot === 'boolean' ? c.senderIsBot : prior?.isBot;
    const conversationId = typeof c.conversationId === 'string' ? c.conversationId : prior?.conversationId;
    this.people.delete(key);
    this.people.set(key, { channel, userId, ...(name ? { name } : {}), ...(principal ? { principal } : {}), ...(isBot ? { isBot } : {}), ...(conversationId ? { conversationId } : {}) });
    for (const k of this.people.keys()) {
      if (this.people.size <= PARTICIPANTS_MAX) break;
      this.people.delete(k);
    }
  }

  /** `decided`: the command this records answers `observe_only` (`observe`, a loop-guard stop). */
  private recordContext(input: InputRecord, decided?: CommandHooks['decided']): void {
    this.notePerson(input);
    const e = this.decide({ body: { t: 'input.admitted', inputId: input.inputId, disposition: 'observe_only', ...pid(input), input } }, { ok: true, disposition: 'observe_only' }, decided);
    // Known once written (with `decided`, it may roll back): the same message again is not a duplicate then.
    this.observedInputs.set(input.inputId, input);
    this.addContext(input, e.seq);
  }

  private indexCause(input: InputRecord): void {
    if (!input.cause || !this.o.onCause) return;
    try {
      this.o.onCause({ sessionKey: this.sessionKey, input });
    } catch {
      // indexing is best effort: the log has the record
    }
  }

  /**
   * The loop guard stopped `input`: it is recorded as context (labelled `loopGuard`,
   * handed to the next turn like any context), with a `loop_guard` notice for operators.
   * Never a turn, never anything on a channel.
   */
  private guarded(input: InputRecord, trip: LoopGuardTrip, decided?: CommandHooks['decided']): CommandResult {
    const t = { ...trip, sessionKey: this.sessionKey };
    const record: InputRecord = { ...input, replyRoute: input.replyRoute, channelContext: { ...input.channelContext, loopGuard: trip.tripped } };
    this.admitting(input, () => this.recordContext(record, decided));
    this.emit({ level: 'primary', visibility: 'operators', body: { t: 'notice', code: 'loop_guard', message: loopGuardMessage(trip, input.inputId) } });
    this.indexCause(record);
    try {
      this.o.onLoopGuard?.({ sessionKey: this.sessionKey, input: record, trip: t });
    } catch {
      // reporting elsewhere is best effort: this session's log has it
    }
    return { ok: true, disposition: 'observe_only' };
  }

  /**
   * The loop guard observed a limit exceedance in `observe` mode (`wouldLimit: true`):
   * the input is NOT stopped and continues to start/join a turn normally. An operator
   * notice is emitted and `onLoopGuard` records the observation.
   */
  private observedLoopGuard(input: InputRecord, trip: LoopGuardTrip): void {
    const t: LoopGuardTrip = { ...trip, sessionKey: this.sessionKey, wouldLimit: true };
    this.emit({ level: 'primary', visibility: 'operators', body: { t: 'notice', code: 'loop_guard', message: loopGuardMessage(t, input.inputId) } });
    try {
      this.o.onLoopGuard?.({ sessionKey: this.sessionKey, input, trip: t });
    } catch {
      // reporting elsewhere is best effort: this session's log has it
    }
  }

  /** In-memory loop guard mode and observe-mode counters (undefined when disabled). */
  loopGuardStats(): LoopGuardStats | undefined {
    return this.guard?.stats();
  }

  /** Context-only inputs the next turn will be handed (latest revisions, arrival order, before the bounds). */
  pendingContext(): InputRecord[] {
    return [...this.pendingCtx.values()].map((p) => p.input);
  }

  /** Record a `notice` in this session's log (e.g. a watch digest being delivered). */
  notice(message: string, level: 'primary' | 'detail' = 'detail'): Promise<void> {
    return this.serial(async () => {
      this.emit({ level, body: { t: 'notice', code: 'other', message } });
    });
  }

  /** Latest revision of every observe-only input, in first-seen order. */
  observed(): InputRecord[] {
    if (!this.fastHydrated) return [...this.observedInputs.values()];
    const log = this.o.hub.log;
    const entries = log.observedInputs!(this.sessionKey);
    const missingSeqs: number[] = [];
    for (const e of entries) {
      if (!this.observedInputs.has(e.inputId)) missingSeqs.push(e.observeLastSeq);
    }
    const fetchedBySeq = new Map<number, InputRecord>();
    if (missingSeqs.length > 0) {
      for (const ev of log.readBySeqs!(this.sessionKey, missingSeqs)) {
        if (ev.body.t === 'input.admitted' && ev.body.input) fetchedBySeq.set(ev.seq, ev.body.input);
      }
    }
    const out: InputRecord[] = [];
    const seen = new Set<string>();
    for (const e of entries) {
      const rec = this.observedInputs.get(e.inputId) ?? fetchedBySeq.get(e.observeLastSeq);
      if (rec) {
        out.push(rec);
        seen.add(e.inputId);
      }
    }
    for (const [id, rec] of this.observedInputs) {
      if (!seen.has(id)) out.push(rec);
    }
    return out;
  }

  /** Id of the adapter the session is (or was last) bound to; `harness` before the first open. */
  get harnessId(): string {
    return this.adapter.id;
  }

  /** Its harness session is open now (opened, not ended by itself, and backed by a live process). */
  harnessOpen(): boolean {
    return this.session !== undefined && !this.closed && (this.session.processLive?.() ?? true);
  }

  /** OS PID of the live harness child process backing this lane, when available. */
  workerPid(): number | undefined {
    return this.session?.workerPid?.();
  }

  /**
   * Eagerly open the harness session for this lane (spawning its child process if needed) and
   * return its OS PID when available.
   */
  openHarness(): Promise<number | undefined> {
    return this.serial(async () => {
      if (this.closed) return undefined;
      const run = this.lastRun ?? (await this.policy.plan({ sessionKey: this.sessionKey, inputs: [] }));
      this.lastRun = run;
      const s = await this.ensureSession(run, { eager: true });
      return s.workerPid?.();
    });
  }

  /**
   * Re-probe a non-live (closed or `panePending`) harness session without sending a remote `close`
   * command or disturbing active/queued turns (used by driven pane re-follow on executor reconnect, RS-10).
   */
  reopenPendingHarness(): Promise<boolean> {
    return this.serial(async () => {
      if (this.closed || this.harnessOpen()) return false;
      if (this.turn !== undefined || this.queue.length > 0) return false;
      if (this.session !== undefined) {
        const old = this.session;
        this.unsubItemDiff?.();
        this.unsubItemDiff = undefined;
        this.session = undefined;
        this.sessionOpenedProfile = undefined;
        this.replayableResolved.clear();
        old.detachSession?.();
      }
      const run = this.lastRun ?? (await this.policy.plan({ sessionKey: this.sessionKey, inputs: [] }));
      this.lastRun = run;
      await this.ensureSession(run, { eager: true });
      return this.harnessOpen();
    });
  }

  /** Queued input ids, in order. */
  queued(): string[] {
    return this.queue.map((q) => q.input.inputId);
  }

  manageQueue(request: QueueAction, authorize: (input: InputRecord, changed: boolean) => Promise<boolean>): Promise<QueueResult> {
    return this.serial(async (): Promise<QueueResult> => {
      if (this.closed || this.detached) return { status: 'gone' };
      const { result, next, replacement } = await planQueue(this.queue, request, authorize);
      if (!next) return result;
      if (this.closed || this.detached) return { status: 'gone' };
      this.commitQueue(next, replacement);
      if (request.action !== 'renew' && request.action !== 'begin') await this.wakeQueue();
      return result;
    });
  }

  private commitQueue(next: Queued[], replacement?: InputRecord) {
    // A replacement releases its own edit in the same event, including on logs without transactions.
    if (replacement) this.emit({ body: { t: 'input.admitted', inputId: replacement.inputId,
      disposition: 'queued', edited: true, ...pid(replacement), input: replacement } });
    else this.emit({ level: 'detail', body: { t: 'notice', code: 'other', message: 'Queue updated', queueChange: queueChange(next) } });
    this.queue = next;
    this.scheduleEdits();
  }

  private scheduleEdits(minDelay = 1) {
    clearTimeout(this.editDeadline);
    const at = this.queue.reduce((t, entry) => Math.min(t, entry.edit?.until ?? Infinity), Infinity);
    if (this.closed || !Number.isFinite(at)) return;
    this.editDeadline = setTimeout(() => {
      void this.serial(async () => {
        if (this.closed) return;
        const now = Date.now();
        if (this.queue.some(q => q.edit && q.edit.until <= now)) {
          this.commitQueue(this.queue.map(q => q.edit && q.edit.until <= now ? { ...q, edit: undefined } : q));
          await this.wakeQueue();
        } else this.scheduleEdits();
      }).catch(() => { if (!this.closed) this.scheduleEdits(1000); });
    }, Math.max(minDelay, Math.min(MAX_TIMER_MS, at - Date.now())));
    this.editDeadline.unref?.();
  }

  private async wakeQueue() {
    if (!this.queue.length || this.closed) return;
    if (!this.turn) await this.pump();
    else if (this.typesAhead()) await this.typeAheadQueued();
  }

  /** Advisory only. A sender sees its own pending IDs, never another writer's queue. The
   * writer must still pass the live checks, including the policy plan and terminal readiness. */
  steerStatus(expectedTurnId: string, sender: Origin, matches: (record: InputRecord) => boolean, ownerSteer?: CommandHooks['ownerSteer']) {
    return this.serial(async () => {
      const t = this.turn;
      const unavailable = { now: false, inputIds: [] as string[] };
      if (!t || t.turnId !== expectedTurnId || this.closed || this.detached || t.starting || t.interruptRequested ||
        t.stopBy !== undefined || t.parkReason || !this.harnessOpen() || this.readOnlyRefusal() || this.requests.size ||
        this.blockedHold || (this.ahead && !this.ahead.consumed) || this.availabilityOf(this.adapter)?.state() === 'away') return unavailable;
      const pane = this.observeDeclaration()?.input === 'pane';
      if (pane) {
        if (!this.steerablePane() || !this.sameOwner(t, sender, ownerSteer, true) || t.inputs.some(paneCommand)) return unavailable;
      } else if (!this.caps || this.caps.steer === 'none' || !t.run || t.unstarted || t.adopted || t.inputs.some(isNativeCommand) ||
        !t.owner || t.owner !== sender.principal?.id || (ownerSteer && !this.sameOwner(t, sender, ownerSteer, false))) return unavailable;
      const snapshot = this.o.hub.snapshot(this.sessionKey);
      if (snapshot.turn?.turnId !== t.turnId || snapshot.state !== 'running' || snapshot.pendingRequests.length) return unavailable;
      const queued = new Set(snapshot.queued);
      for (const id of snapshot.steering ?? []) queued.delete(id);
      const inputIds = !pane && typeof this.session?.steerQueued !== 'function' ? [] : this.queue.flatMap(q =>
        !q.edit && queued.has(q.input.inputId) && !(pane ? paneCommand(q.input) : isNativeCommand(q.input)) &&
        matches(q.input) === true ? [q.input.inputId] : []);
      return { now: !pane || (!this.aheadHeld && !this.queue.some(q => paneCommand(q.input))), inputIds };
    });
  }

  steerQueued(inputId: string, authorize: (record: InputRecord) => Promise<boolean>, expectedTurnId?: string, ownerSteer?: CommandHooks['ownerSteer']): Promise<'steered' | 'queued' | 'not_queued'> {
    const turn = this.turn;
    const selected = this.queue.find((entry) => entry.input.inputId === inputId);
    return this.serial(async () => {
      if (!selected || !this.queue.includes(selected) || (await authorize(selected.input)) !== true) return 'not_queued';
      if (!turn || this.turn !== turn || (expectedTurnId !== undefined && turn.turnId !== expectedTurnId)) return 'queued';
      if (!this.canPromote(turn, selected.input, selected, ownerSteer)) return 'queued';
      const result = await this.trySteer(selected.input, turn.turnId, undefined, selected, ownerSteer);
      if (typeof result === 'object' && result.ok) return 'steered';
      return this.queue.includes(selected) ? 'queued' : 'not_queued';
    });
  }

  /** Look up the original admissions once on the first owner keystroke after adoption. Do not
   * put those inputs back in the active batch, which would also make them eligible for replay. */
  private adoptedPaneSources(turn: ActiveTurn): { origin: Origin; command: boolean }[] {
    if (!turn.adopted?.size) return [];
    if (turn.paneSources) return turn.paneSources;
    const log = this.o.hub.log;
    const ids = turn.adopted;
    const events = log.inputMeta && log.readBySeqs
      ? log.readBySeqs(this.sessionKey, [...log.inputMeta(this.sessionKey, [...ids]).values()]
        .flatMap(meta => meta.queueRecordSeq === null ? [] : [meta.queueRecordSeq]))
      : log.read(this.sessionKey, 0);
    const records = new Map<string, { origin: Origin; command: boolean }>();
    for (const { body } of events) {
      if (body.t !== 'input.admitted' || !body.input || !ids.has(body.inputId)
        || (body.disposition !== 'queued' && body.disposition !== 'new_turn')) continue;
      records.set(body.inputId, { origin: body.input.origin, command: paneCommand(body.input) });
    }
    turn.paneSources = [...records.values()];
    return turn.paneSources;
  }

  /** A link's authenticated destination identity has no local sign-in method. Only a
   * new, kernel-checked request can use it. A terminal start alone proves nothing. */
  private sameOwner(turn: ActiveTurn, sender: Origin, checked: CommandHooks['ownerSteer'], pane: boolean): boolean {
    const { kind, principal, by, self } = sender;
    if (kind !== 'human' || self || !principal?.labels.includes(OWNER_LABEL) || !this.o.ownerPrincipals?.().includes(principal.id)
      || !by?.user || by.via === 'hub' || by.via?.startsWith('link:') || by.user.startsWith('link:')
      || (!by.via && !(checked && by.tenant && by.workspace)) || (checked && !checked(pane))) return false;
    const compatible = (origin: Origin) => {
      if (origin.kind !== 'human') return origin.kind !== 'peer';
      if (origin.self || origin.principal?.id !== principal.id) return false;
      if (!origin.by || isDeepStrictEqual(origin.by, by)) return true;
      // A local login and the same mapped person can share a turn. Promotion still
      // requires the exact recorded sender, checked separately by the gateway.
      return !!checked && !!by.via !== !!origin.by.via && !!by.tenant && !!by.workspace && origin.by.tenant === by.tenant &&
        origin.by.user === by.user && origin.by.workspace === by.workspace &&
        !origin.by.via?.startsWith('link:') && origin.by.via !== 'hub';
    };
    const adopted = this.adoptedPaneSources(turn);
    if (turn.unstarted) {
      // A foreign start can name a holder even though the lane itself owns
      // no part of the turn. Don't disregard a conflicting holder or a handoff
      // whose sender the lane could not recover.
      const start = this.o.hub.snapshot(this.sessionKey).turn;
      if (start?.turnId !== turn.turnId || (start.owner !== undefined && start.owner !== principal.id) ||
          start.inputIds.some(id => !turn.inputs.some(input => input.inputId === id))) return false;
    }
    // An adopted turn may have lost its start records. A different recorded
    // holder needs the actual background input explaining that attribution.
    if (turn.owner && turn.owner !== principal.id &&
        !turn.inputs.some(i => principalId(i) === turn.owner) &&
        !adopted.some(i => i.origin.principal?.id === turn.owner)) return false;
    return (!turn.adopted || adopted.length === turn.adopted.size) &&
      turn.inputs.every(entry => compatible(entry.origin)) && (turn.typedAhead ?? []).every(entry => compatible(entry.origin)) &&
      adopted.every(entry => !entry.command && compatible(entry.origin));
  }

  private ownerPaneInput(turn: ActiveTurn, input: InputRecord, checked?: CommandHooks['ownerSteer']): boolean {
    const route = input.replyRoute;
    return route?.channel === 'local' && route.account === 'local' && route.conversationId === this.sessionKey &&
      this.sameOwner(turn, input.origin, checked, true);
  }

  private paneSteerBlock(turn: ActiveTurn, input: InputRecord, owner = this.ownerPaneInput(turn, input)): QueuedWhy | undefined {
    if (paneCommand(input) || turn.inputs.some(paneCommand)) return 'command';
    if (owner) return undefined;
    const sender = input.origin;
    if (turn.foreignConsumed || !turn.owner || turn.owner !== principalId(input) || !turn.inputs.every(({ origin }) =>
      origin.principal?.id === turn.owner && origin.kind === sender.kind && origin.via === sender.via
      && origin.adapter === sender.adapter && isDeepStrictEqual(origin.by, sender.by))) return 'not_owner';
    if (turn.inputs.some(({ inputId }) => !turn.consumed.has(inputId))) return 'starting';
    return undefined;
  }

  private steerablePane(): boolean {
    const observe = this.observeDeclaration();
    return this.typesAhead() && this.harnessOpen() && !!observe?.pane && !observe.starting &&
      !observe.sessionKind && !observe.parent && observe.fidelity === 'transcript';
  }

  private canPromote(turn: ActiveTurn, input: InputRecord, selected?: Queued, ownerSteer?: CommandHooks['ownerSteer']): boolean {
    const snapshot = this.o.hub.snapshot(this.sessionKey);
    if (selected && (selected.edit || !this.queue.includes(selected) || !snapshot.queued.includes(input.inputId) || snapshot.steering?.includes(input.inputId))) return false;
    const observe = this.observeDeclaration();
    const ownerTyping = observe?.input === 'pane' && this.ownerPaneInput(turn, input, ownerSteer);
    if (observe?.input === 'pane') {
      if (!this.steerablePane() || (ownerSteer && !ownerTyping)) return false;
      if (this.paneSteerBlock(turn, input, ownerTyping)) return false;
      if (!ownerTyping && (!turn.run || snapshot.turn?.owner !== turn.owner)) return false;
      if (!selected && !this.queue.every(entry => (ownerTyping || entry.input.waitForTurn) && !paneCommand(entry.input))) return false;
    } else if (!selected || typeof this.session?.steerQueued !== 'function') return false;
    return !this.closed && !this.detached && !this.requests.size && !this.blockedHold && !this.ahead && (!this.aheadHeld || (ownerTyping && !!selected))
      && !turn.starting && !turn.interruptRequested && turn.stopBy === undefined && !turn.parkReason && (ownerTyping || (!turn.unstarted && !turn.adopted))
      && !isNativeCommand(input) && !turn.inputs.some(isNativeCommand) && !this.readOnlyRefusal()
      && this.availabilityOf(this.adapter)?.state() !== 'away'
      && snapshot.turn?.turnId === turn.turnId && snapshot.state === 'running' && !snapshot.pendingRequests.length;
  }

  /**
   * Take the queued inputs `match` selects out of the queue (recorded as
   * `input.cancelled` with `reason`), e.g. to hand them to another session.
   */
  take(match: (input: InputRecord) => boolean, reason: string): Promise<InputRecord[]> {
    return this.serial(async () => {
      const taken = this.queue.filter((q) => match(q.input));
      if (!taken.length) return [];
      const wasHeld = queueHeld(this.queue[0]!) && taken.includes(this.queue[0]!);
      this.queue = this.queue.filter((q) => !taken.includes(q));
      this.emit({ body: { t: 'input.cancelled', inputIds: taken.map((q) => q.input.inputId), reason } });
      this.notifyIdle();
      this.scheduleEdits();
      if (wasHeld) await this.wakeQueue();
      return taken.map((q) => q.input);
    });
  }

  /**
   * Whether an interrupt stops the running turn (CL-1): no turn, or a harness that does not say it
   * cannot be interrupted. (Commands are serial with the start of a turn: none sees one starting.)
   */
  stoppable(): boolean {
    return !this.turn || this.harnessStops();
  }

  /** The harness says it can be interrupted; an observed session also declares how (`observe.interrupt`, `none`: it cannot from here). */
  private harnessStops(): boolean {
    return this.caps?.interrupt !== false && this.observeDeclaration()?.interrupt !== 'none';
  }

  /** Whether the harness of the open binding (or the last one, or the lane's first) takes this session's new turn now (`HarnessAdapter.availabilityOf`). */
  available(): 'ready' | 'away' {
    return this.availabilityOf(this.adapter)?.state() ?? 'ready';
  }

  /** What `a` says of this session's machine (`HarnessAdapter.availabilityOf`); undefined: always ready. */
  private availabilityOf(a: HarnessAdapter): HarnessAvailability | undefined {
    return a.availabilityOf?.(this.sessionKey);
  }

  activeTurn(): { turnId: string; owner: string | null; inputIds: string[] } | undefined {
    const t = this.turn;
    return t && { turnId: t.turnId, owner: t.owner, inputIds: t.inputs.map((i) => i.inputId) };
  }

  /**
   * Profile of the currently open harness session, if live.
   * On a fixed-profile harness (`switchProfileMidSession === false`), always returns the launch
   * profile (`sessionOpenedProfile`) so a failed `start_failed` attempt can never corrupt it.
   */
  openProfile(): string | undefined {
    if (!this.session) return undefined;
    if (this.caps?.switchProfileMidSession === false) return this.sessionOpenedProfile;
    if (this.turn && !this.turn.starting && this.turn.run?.profile) return this.turn.run.profile;
    return this.sessionOpenedProfile;
  }

  /** Most recent verified running/open profile on this lane (never an unstarted `start_failed` attempt). */
  lastProfile(): string | undefined {
    return this.openProfile() ?? this.lastVerifiedProfile;
  }

  /** Whether the lane's probed harness supports switching profiles mid-session (`undefined` before real probe or when caps are assumed). */
  canSwitchProfileMidSession(): boolean | undefined {
    if (!this.caps || this.capsAssumed) return undefined;
    return this.caps.switchProfileMidSession;
  }

  /**
   * The running turn as policy hooks see it (reply route, inputs, deliveries), or
   * undefined when idle. Host tools resolve their destination from it.
   */
  currentTurn(): TurnContext | undefined {
    return this.turn ? this.context() : undefined;
  }

  /**
   * Where a turn's inputs came from (decision 4: tag, never block): who triggered
   * it, and whether its context holds watched / digest / context-only, external or
   * group content. Default: the running turn. Context-only inputs count for the turn
   * they are handed to and every later one (they stay in the harness conversation);
   * so do watched inputs (digests, watch triggers). Context recorded while a turn runs
   * is not in that turn: it counts from the next turn, which is handed it.
   */
  provenance(turnId?: string): TurnProvenance | undefined {
    const id = turnId ?? this.turn?.turnId;
    return id === undefined ? undefined : this.provenances.get(id);
  }

  /** The provenance of the most recent turns (up to 8, newest last), e.g. to keep it past the lane's close. */
  recentProvenance(): TurnProvenance[] {
    return [...this.provenances.values()].slice(-8);
  }

  /** `inputs` triggered the turn; `context` was handed ahead of them. */
  private track(turnId: string, inputs: InputRecord[], context: InputRecord[] = []): void {
    const ctx = context.filter((c) => c.channelContext.contextOmitted === undefined);
    // Relayed inputs (triggering or context) bring the producing turn's flags along (`isExternal` and the
    // others read `cause.carried`): an agent passing on a stranger's words is not a clean source.
    const cause = inputs.length ? turnCause(inputs) : this.lastCause;
    if (cause) this.lastCause = cause;
    const p: TurnProvenance = {
      sessionKey: this.sessionKey,
      turnId,
      triggeredBy: inputs.map((i) => i.origin.principal?.id ?? null),
      watched: this.ctxSeen.any || context.length > 0 || inputs.some(isWatched),
      external:
        this.ctxSeen.external ||
        ctx.some((i) => isExternalInput(i, this.sessionKey)) ||
        inputs.some((i) => isExternalInput(i, this.sessionKey)),
      group: this.ctxSeen.group || ctx.some(isGroup) || inputs.some(isGroup),
      ...(cause ? { cause } : {}),
    };
    this.provenances.set(turnId, p);
    for (const k of this.provenances.keys()) {
      if (this.provenances.size <= 256) break;
      this.provenances.delete(k);
    }
  }

  /** Harness binding generation of the open (or last) session. */
  get currentGeneration(): number {
    return this.generation;
  }

  /** Resolves when no turn is running or starting and the queue is empty. */
  whenIdle(): Promise<void> {
    if (!this.turn && this.queue.length === 0) return Promise.resolve();
    return new Promise((r) => this.idleWaiters.push(r));
  }

  /**
   * Close the harness session (its running turn is interrupted and recorded). When
   * `opts.preserveQueue` is true (graceful daemon stop for interactive sessions, RS-6), the
   * in-memory queue is cleared without emitting `input.rejected` so admitted unstarted inputs
   * survive in the log for the next host. Otherwise (permanent close: `session.close`, archive,
   * revoked executor, `run:*`), queued inputs are rejected right away (`lane_closed: <reason>`,
   * with their reply route so renderers tell the sender).
   */
  async close(reason = 'lane closed', opts?: { preserveQueue?: boolean; withdrawReason?: string }): Promise<void> {
    this.stopTimers(reason, opts?.preserveQueue, opts?.withdrawReason);
    await this.session?.close(reason);
  }

  /** The live running on this session, if any. */
  liveInfo(): LiveInfo | undefined {
    return this.live;
  }

  /**
   * Start realtime voice on this session's harness thread (decision 11). Opens the
   * harness when needed. Refuses a transport the harness's live does not list, before
   * `start`. A frames transport's video reaches only a live that declares `video`.
   * Resolves with the harness's SDP answer for the far side (webrtc).
   */
  async startLive(info: LiveInfo, args: Omit<LiveStartArgs, 'liveId'>): Promise<{ answerSdp?: string }> {
    const s = await this.serial(async () => {
      if (this.closed) throw new Error('session is closed');
      if (this.live) throw new Error(`a live (${this.live.title}) is already running in this session`);
      const s = await this.ensureSession(this.lastRun ?? (await this.policy.plan({ sessionKey: this.sessionKey, inputs: [] })));
      if (!s.live) throw new Error(`harness ${this.adapter.id} has no realtime voice (live)`);
      const takes = s.live.transports ?? ['webrtc'];
      if (!takes.includes(args.transport.type))
        throw new LiveTransportError(`harness ${this.adapter.id}'s live does not take the ${args.transport.type} transport (it takes: ${takes.join(', ')})`);
      this.live = info;
      // Delegated turns begin under the floor (decision 11 amendment): what the plan gives nobody.
      this.delegationRun = await this.policy.plan({ sessionKey: this.sessionKey, inputs: [], ...(this.lastRun ? { previous: this.lastRun } : {}) }).catch(() => undefined);
      return s;
    });
    const delegationRun = this.delegationRun;
    const t = args.transport;
    const transport = t.type === 'frames' && !s.live!.video ? { ...t, media: { frames: audioOnly(t.media.frames), send: (f: LiveFrame) => t.media.send(f) } } : t;
    try {
      const r = await s.live!.start({ liveId: info.liveId, ...args, transport, ...(delegationRun ? { delegationRun } : {}) });
      await this.serial(async () => {
        this.emit({
          body: { t: 'live.started', liveId: info.liveId, title: info.title, route: info.route, controlRoute: info.controlRoute, ...(info.startedBy ? { startedBy: info.startedBy } : {}) },
        });
      });
      return r;
    } catch (e) {
      await this.serial(async () => {
        if (this.live?.liveId === info.liveId) this.live = undefined;
      });
      throw e;
    }
  }

  /** Have the live's voice say `text`. */
  /**
   * Speak `text` in the running live. With an `operationId` (a tool call) it leaves the
   * record every side effect leaves (EX-2): a `delivery.settled` on the live's route in
   * this session's log, `delivered`, or `unknown` when the harness failed (it may have
   * spoken part of it). Returns that outcome. `kind` (U20, while settlements say what they were): the
   * settlement carries it and its `turnId`, as the outbox's do.
   */
  async liveSay(text: string, o: { operationId?: string; turnId?: string; kind?: OutboundKind } = {}): Promise<{ route: ReplyRoute; result: 'delivered' | 'unknown' }> {
    const live = this.live;
    if (!live || !this.session?.live) throw new Error('no live is running in this session');
    const record = (result: 'delivered' | 'unknown') => {
      if (o.operationId === undefined) return;
      const detail = o.kind !== undefined ? { kind: o.kind, ...(o.turnId !== undefined ? { turnId: o.turnId } : {}) } : {};
      this.emit({
        ...(o.turnId !== undefined ? { turnId: o.turnId } : {}),
        level: 'detail',
        visibility: 'operators',
        body: { t: 'delivery.settled', operationId: o.operationId, route: live.route, result, ...detail },
      });
    };
    try {
      await this.session.live.say(text);
    } catch (err) {
      record('unknown');
      throw err;
    }
    record('delivered');
    return { route: live.route, result: 'delivered' };
  }

  /** End the live (its `live.ended` follows from the harness). */
  async stopLive(): Promise<void> {
    if (!this.live) return;
    await this.session?.live?.stop();
  }

  /**
   * Hydrate durable `snapshot.pendingRequests` into `this.requests` for adoptable harnesses across
   * a restart (`RS-7`): each entry starts with `confirmed: false` and NO timeout timer armed so a
   * dead harness's request can never expire as `Denied (timeout)`. When the harness re-offers /
   * confirms `requestId`, `openRequest()` marks `confirmed = true` without duplicating
   * `request.opened` and arms the remaining timeout from `openedAt`.
   */
  hydratePendingRequests(): string[] {
    if (this.closed) return [];
    const snap = this.o.hub.snapshot(this.sessionKey);
    if (!snap.pendingRequests.length) return [];
    const hydrated: string[] = [];
    for (const req of snap.pendingRequests) {
      if (this.requests.has(req.requestId)) continue;
      const resolver = req.resolver;
      if (!resolver) continue;
      const meta = snap.pendingMeta?.[req.requestId];
      const path = this.answerPath(req);
      const openedAt = meta?.openedAt ?? Date.now();
      const turnId = meta?.turnId;
      const tKey = requestTurnKey(turnId, openedAt);
      const init = this.o.initialWaitState?.({
        sessionKey: this.sessionKey,
        ...(turnId !== undefined ? { turnId } : {}),
        turnKey: tKey,
        requestId: req.requestId,
      });
      const waitingSince = init?.waitingSince ?? meta?.escalatedAt ?? openedAt;
      const reminderStage = Math.max(0, Math.floor(init?.reminderStage ?? 0));
      const remindedAt = init?.remindedAt ? [...init.remindedAt] : [];
      const riskLevel = classifyRequestRisk(req);
      const waitPolicy = this.resolveWaitPolicy(req, this.context(turnId), resolver);
      const declaredDefaults = !path.inTerminal ? validateDeclaredDefaults(req) : undefined;
      const expiresAt = path.inTerminal ? undefined : (init?.expiresAt ?? this.computeEffectiveExpireAt(req, waitingSince, waitPolicy));
      const defaultAt = path.inTerminal
        ? undefined
        : (init?.defaultAt ?? this.computeDefaultAt(req, waitingSince, declaredDefaults, waitPolicy, expiresAt));
      const isAgent = resolver.kind === 'agent';
      const waitState: RequestWaitState = init?.state ?? (isAgent ? 'pending_agent' : reminderStage > 0 ? 'reminded' : 'open');
      const agentSessionKey = init?.agentSessionKey ?? (isAgent ? resolver.sessionKey : undefined);
      const appointmentId = init?.appointmentId ?? (isAgent ? resolver.appointmentId : undefined);
      const appointedBy = init?.appointedBy ?? (isAgent ? resolver.appointedBy : undefined);
      const agentDeadlineAt = init?.agentDeadlineAt ?? (isAgent ? openedAt + resolver.timeoutMs : undefined);
      const p: PendingRequest = {
        body: req,
        resolver,
        turnId,
        audience: audienceFor(resolver, 'approval'),
        confirmed: false,
        openedAt,
        waitingSince,
        ...(meta?.itemId !== undefined ? { itemId: meta.itemId } : {}),
        ...path,
        riskLevel,
        waitState,
        reminderStage,
        remindedAt,
        ...(declaredDefaults !== undefined ? { declaredDefaults } : {}),
        ...(defaultAt !== undefined ? { defaultAt } : {}),
        ...(expiresAt !== undefined ? { expiresAt } : {}),
        ...(agentSessionKey !== undefined ? { agentSessionKey } : {}),
        ...(appointmentId !== undefined ? { appointmentId } : {}),
        ...(appointedBy !== undefined ? { appointedBy } : {}),
        ...(agentDeadlineAt !== undefined ? { agentDeadlineAt } : {}),
        ...(init?.passUp !== undefined ? { passUp: init.passUp } : {}),
        waitPolicy,
        waitTracked: true,
      };
      this.requests.set(req.requestId, p);
      hydrated.push(req.requestId);
    }
    return hydrated;
  }

  /**
   * Drop in-memory unconfirmed hydrated requests without writing `request.resolved` (used when
   * reopening a temporarily unavailable adopting instance so the durable log stays intact while
   * `hasPendingRequest` does not report an unopened lane as answerable).
   */
  dropUnconfirmedRequests(): void {
    clearTimeout(this.confirmTimer);
    this.confirmTimer = undefined;
    for (const [id, p] of [...this.requests]) {
      if (p.confirmed === false) this.dropPending(id, p);
    }
  }

  /**
   * Withdraw open pending requests left in the log (e.g. idle session on a non-adopting harness
   * after restart, or a dead adopting harness) by emitting explicit `request.resolved`
   * (`decision: null, by: 'runtime_cancelled', reason`) for each (`RS-7`, `RQ-2`).
   */
  withdrawLeftoverRequests(reason: string = HOST_RESTARTED): Promise<string[]> {
    return this.serial(async () => {
      if (this.closed || this.detached) return [];
      return this.withdrawPending(reason, () => true);
    });
  }

  /**
   * Re-open a pending request with a new resolver (e.g. transitioning from `agent` to the next
   * `agent` step or to `human` waiting). Preserves immutable `openedAt` & `turnKey` in the log,
   * updates `waitingSince` & `passUp`, emits `request.opened`, and re-arms `requestScheduler`
   * inside `Lane.serial()`.
   */
  reopenRequest(requestId: string, resolver: Resolver, opts?: ReopenRequestOptions): Promise<boolean> {
    return this.serial(async () => {
      if (this.closed) return false;
      const p = this.requests.get(requestId);
      if (!p) return false;
      if (opts?.expectedTurnKey !== undefined && requestTurnKey(p.turnId, p.openedAt) !== opts.expectedTurnKey) return false;
      if (opts?.expectedAgent !== undefined && (p.resolver.kind !== 'agent' || p.resolver.sessionKey !== opts.expectedAgent)) return false;
      if (opts?.stillAuthorized && !opts.stillAuthorized()) return false;
      return this.applyReopenRequest(requestId, p, resolver, opts, this.generation);
    });
  }

  /**
   * Resolve a pending request inside `Lane.serial()`, with optional `byOverride` (used by `Gateway`
   * when an authorized session caller resolves a rule-delegated request with `by.kind = 'agent'`).
   * `Lane.settle()` still enforces `RQ-6` high-risk refusal, `allow_session`/`native` refusal, and
   * the human-only refusal of a request answered in its terminal only.
   */
  resolveRequest(
    requestId: string,
    decision: Decision,
    origin: Origin,
    opts?: { onBehalfOf?: string; byOverride?: ResolvedBy; reason?: string; expectedTurnKey?: string; stillAuthorized?: () => boolean; note?: string },
  ): Promise<CommandResult> {
    return this.serial(() => {
      if (this.closed) return Promise.resolve({ ok: false, reason: 'closed' } as const);
      if (opts?.stillAuthorized && !opts.stillAuthorized()) return Promise.resolve({ ok: false, reason: 'grant_expired' } as const);
      return this.resolveCommand(
        requestId,
        decision,
        origin,
        opts?.onBehalfOf,
        opts?.byOverride,
        opts?.reason,
        opts?.expectedTurnKey,
        opts?.note,
      );
    });
  }

  /** Read-only snapshot of a pending request currently held by this lane. */
  pendingRequest(requestId: string): PendingRequestSnapshot | undefined {
    const p = this.requests.get(requestId);
    return p ? this.toPendingSnapshot(requestId, p) : undefined;
  }

  /** Read-only snapshots of all pending requests currently held by this lane. */
  pendingRequests(): PendingRequestSnapshot[] {
    const out: PendingRequestSnapshot[] = [];
    for (const [id, p] of this.requests) {
      out.push(this.toPendingSnapshot(id, p));
    }
    return out;
  }

  private toPendingSnapshot(requestId: string, p: PendingRequest): PendingRequestSnapshot {
    return {
      requestId,
      body: p.body,
      resolver: p.resolver,
      ...(p.turnId !== undefined ? { turnId: p.turnId } : {}),
      turnKey: requestTurnKey(p.turnId, p.openedAt),
      openedAt: p.openedAt,
      waitingSince: p.waitingSince,
      riskLevel: p.riskLevel,
      waitState: p.waitState,
      ...(p.screen ? { screen: true } : {}),
      ...(p.inTerminal ? { inTerminal: true } : {}),
      ...(p.confirmed !== undefined ? { confirmed: p.confirmed } : {}),
      ...(p.agentSessionKey !== undefined ? { agentSessionKey: p.agentSessionKey } : {}),
      ...(p.appointmentId !== undefined ? { appointmentId: p.appointmentId } : {}),
      ...(p.appointedBy !== undefined ? { appointedBy: p.appointedBy } : {}),
      ...(p.agentDeadlineAt !== undefined ? { agentDeadlineAt: p.agentDeadlineAt } : {}),
      ...(p.passUp !== undefined ? { passUp: p.passUp } : {}),
    };
  }

  /**
   * Open the harness now instead of on the first input, e.g. so a resumed session
   * can adopt a turn that is still running natively. `run` defaults to the last turn's.
   * Awaits `adoptionBarrier` so initial events queued on open (`session.bound`,
   * `turn.adopted`, re-offered `request.opened`) drain through `consume()` before callers
   * proceed to `restoreQueued()`. When `opts.settleNow` is true (daemon startup recovery),
   * awaits `settleLeftover()` before returning if `this.dangling` was not adopted.
   */
  async open(run?: RunSpec, opts?: { settleNow?: boolean; confirmGraceMs?: number }): Promise<void> {
    let barrier: Promise<void> | undefined;
    await this.serial(async () => {
      if (this.closed) return;
      const targetRun = run ?? this.lastRun ?? (await this.policy.plan({ sessionKey: this.sessionKey, inputs: [] }));
      const targetAdapter = this.o.harnessFor ? this.o.harnessFor(targetRun.harness, targetRun) : this.o.harness;
      if (targetAdapter.adopts === true) this.hydratePendingRequests();
      await this.ensureSession(targetRun);
      barrier = this.adoptionBarrier?.promise;
    });
    if (barrier) await barrier;
    // RS-5: a turn left open by an earlier host gets this open (including its initial events)
    // as its chance to be adopted; if it is not, settle it now, not when some later input arrives.
    if (this.dangling && !this.adoptionChecked && !this.closed && !this.detached) {
      this.adoptionChecked = true;
      if (opts?.settleNow) await this.settleLeftover();
      else setTimeout(() => void this.settleLeftover().catch(() => undefined), 0);
    }
    // RS-7: for local adopting harnesses (not durable/remote bindings whose rebind is async),
    // schedule withdrawal of any hydrated unconfirmed or unhydrated legacy requests within grace.
    if (!this.closed && !this.detached && !this.dangling && !this.isDurableBinding()) {
      const hasUnconfirmed =
        [...this.requests.values()].some((p) => p.confirmed === false) ||
        this.o.hub.snapshot(this.sessionKey).pendingRequests.some((r) => !this.requests.has(r.requestId));
      if (hasUnconfirmed) {
        const graceMs = opts?.confirmGraceMs ?? this.o.requestConfirmGraceMs ?? UNCONFIRMED_REQUEST_GRACE_MS;
        if (graceMs <= 0) {
          await this.serial(async () => {
            if (!this.closed && !this.detached) this.withdrawUnconfirmed(HOST_RESTARTED);
          });
        } else {
          this.scheduleUnconfirmedWithdrawal(graceMs);
        }
      }
    }
  }

  /**
   * Open the harness ahead of input the host expects soon (`session.prewarm`): the first turn does
   * not wait for it to boot. No turn, nothing admitted. True when this call opened it; false when it
   * was open already or the lane is closed.
   */
  prewarm(): Promise<boolean> {
    return this.serial(async () => {
      if (this.closed || this.session) return false;
      await this.ensureSession(this.lastRun ?? (await this.policy.plan({ sessionKey: this.sessionKey, inputs: [] })));
      return true;
    });
  }

  /**
   * Where a native client (a terminal UI) can attach to this session (decision 15): the
   * harness binding, opened now when there is none, and its native session or thread id.
   */
  attachPoint(): Promise<{ harnessId: string; nativeId: string | undefined }> {
    return this.serial(async () => {
      if (this.closed) throw new Error(`${this.sessionKey}: ${LANE_CLOSED}`);
      const s = await this.ensureSession(this.lastRun ?? (await this.policy.plan({ sessionKey: this.sessionKey, inputs: [] })));
      return { harnessId: this.adapter.id, nativeId: s.nativeId() };
    });
  }

  /**
   * Add context to the open binding without a turn (`caps.injectWithoutTurn`), e.g. so a new
   * Codex thread gets a rollout a terminal can resume. False when there is no binding or the
   * harness cannot. Not an input: nothing is admitted or recorded as one.
   */
  injectContext(inputs: InputRecord[]): Promise<boolean> {
    return this.serial(async () => {
      const s = this.session;
      if (!s?.inject || !this.caps?.injectWithoutTurn) return false;
      await s.inject(inputs);
      return true;
    });
  }

  /**
   * End the harness binding but keep the lane (decision 15): a native client takes the native
   * session over, and the next turn opens a binding again (`harnessFor` picks the adapter).
   * Refused while a turn runs or a live is open.
   */
  release(reason: string): Promise<{ ok: true } | { ok: false; reason: 'busy' }> {
    return this.serial(async () => {
      if (this.turn || this.live) return { ok: false, reason: 'busy' } as const;
      const s = this.session;
      if (!s) return { ok: true } as const;
      this.unsubItemDiff?.();
      this.unsubItemDiff = undefined;
      this.session = undefined;
      this.sessionOpenedProfile = undefined;
      this.generation++;
      this.emit({ level: 'detail', body: { t: 'notice', code: 'runtime_restart', message: `harness binding released: ${reason}` } });
      await s.close(reason).catch(() => undefined);
      return { ok: true } as const;
    });
  }

  /**
   * Compact the harness's context now (host `session.compact`, CT-3): `input`, the harness's own
   * command (`nativeCommand`), starts a turn of its own, handed no context. Only when the session
   * is quiet: a turn running or starting, queued inputs, open requests or a live answer `busy` and
   * nothing is recorded. Inputs arriving while it runs queue behind it like behind any turn (only
   * the turn owner may steer, and nobody owns this one but the host). Answers the turn it started.
   */
  compact(input: InputRecord): Promise<CommandResult & { turnId?: string }> {
    return this.serial(async () => {
      if (this.closed) return { ok: false, reason: 'closed' };
      if (!isNativeCommand(input)) return { ok: false, reason: 'not_a_command' };
      if (this.isKnownInput(input.inputId)) return { ok: true, disposition: 'duplicate' };
      if (this.turn || this.queue.length || this.requests.size || this.live || this.dangling) return { ok: false, reason: 'busy' };
      this.known.add(input.inputId);
      await this.enqueue(input);
      // Its events are handled behind this call (serial): no turn here means it failed to start
      // (`input.rejected start_failed` is in the log).
      const t = this.turn as ActiveTurn | undefined; // set by the pump above (TS keeps the narrowing from the check)
      return t?.inputs.some((i) => i.inputId === input.inputId) ? { ok: true, disposition: 'new_turn', turnId: t.turnId } : { ok: false, reason: 'start_failed' };
    });
  }

  /**
   * Settle a turn an earlier host left open and nobody adopted (`turn.completed ambiguous
   * host_restarted`), without opening the harness: for a host that knows its harness cannot
   * adopt (its process died with the previous host). No-op when there is none or one runs.
   * If restored queued inputs were waiting behind `dangling`, pumps them now.
   */
  settleLeftover(reason: string = HOST_RESTARTED): Promise<void> {
    return this.serial(async () => {
      if (!this.turn && !this.closed && !this.detached) {
        this.settleDangling(reason);
        if (this.queue.length && !this.turn && !this.closed) await this.pump();
      }
    });
  }

  /**
   * Stop without touching the harness session (no interrupt, no close) and without
   * recording anything when its stream ends. For adapters with `HarnessAdapter.detach`:
   * call the adapter's own detach afterwards, and the running turn stays open in the log
   * for the next host to adopt (`adopts`) or settle (`settleLeftover`). When
   * `opts.preserveQueue` is true (or omitted on an adapter with `keepsQueue`), queued
   * inputs remain open in the log for the next host instead of being rejected.
   */
  detach(reason = 'detached', opts?: { preserveQueue?: boolean }): void {
    this.detached = true;
    this.stopTimers(reason, opts?.preserveQueue);
  }

  private stopTimers(reason: string, preserveQueue?: boolean, withdrawReason?: string): void {
    this.closed = true;
    clearTimeout(this.editDeadline);
    this.closeReason = reason;
    this.preserveQueue = preserveQueue ?? (this.detached && this.keepsQueue());
    this.withdrawReason = withdrawReason ?? (this.preserveQueue ? HOST_RESTARTED : LANE_CLOSED);
    this.adoptionBarrier?.resolve();
    this.adoptionBarrier = undefined;
    clearTimeout(this.confirmTimer);
    this.confirmTimer = undefined;
    if (this.turn?.parkTimer) {
      clearTimeout(this.turn.parkTimer);
      this.turn.parkTimer = undefined;
    }
    for (const pt of this.parkTimers) clearTimeout(pt);
    this.parkTimers.clear();
    if (!this.detached) {
      // On clean non-detach close, withdraw idle open requests immediately (and any open requests
      // with no live session to end a turn) so no dead request stays open in the log (RS-7).
      const now = Date.now();
      for (const [id, p] of [...this.requests]) {
        const ownedByActiveTurn = this.turn !== undefined && p.turnId === this.turn.turnId && this.session !== undefined;
        if (ownedByActiveTurn) continue;
        this.dropPending(id, p);
        this.resolvedIds.add(id);
        this.resolvedByTurn.add(turnReqKey(p.turnId, id));
        this.expiredByRequest.delete(id);
        this.nonExpiredResolvedIds.add(id);
        this.emit({
          ...(p.turnId !== undefined ? { turnId: p.turnId } : {}),
          audience: p.audience,
          body: { t: 'request.resolved', requestId: id, decision: null, by: 'runtime_cancelled', reason: this.withdrawReason },
        });
        this.notifySettledWaitState(p, 'withdrawn', now, this.withdrawReason);
      }
    }
    this.replayableResolved.clear();
    for (const p of this.requests.values()) {
      if (p.timer) clearTimeout(p.timer);
      p.abort?.abort();
    }
    this.stopWaitingAway();
    this.releaseHold();
    this.stopProbe();
    this.rejectQueue();
    this.rejectHandoffs([...this.handoffs.keys()], `${LANE_CLOSED}: ${reason}`);
    this.endLive(reason);
  }

  /**
   * The lane stops listening with a live still open (the harness has not reported its
   * `live.ended` yet, e.g. Codex waits for thread/realtime/closed): the lane records it now,
   * since a late one from the harness would not reach the log (LN-4). Lives do not survive
   * the lane (RS-7). A later `live.ended` from the harness for it is not recorded again.
   */
  private endLive(reason: string): void {
    const live = this.live;
    if (!live) return;
    this.live = undefined;
    this.endedLives.add(live.liveId);
    this.emit({ body: { t: 'live.ended', liveId: live.liveId, reason } });
    try {
      this.o.onLiveEnded?.(live.liveId, reason);
    } catch {
      // the log has it
    }
  }

  /**
   * Live delegations (`live.handoff`) the harness never started a turn for, dropped: pushed
   * out by the bound, their live ended, or the lane closed. No route: the voice side asked.
   */
  private rejectHandoffs(ids: string[], reason: string): void {
    if (!ids.length) return;
    for (const id of ids) this.handoffs.delete(id);
    this.emit({ body: { t: 'input.rejected', inputIds: ids, reason } });
  }

  /**
   * A closed lane's queue: when `preserveQueue` is set, clears memory without emitting
   * `input.rejected` and notifies idle waiters so shutdown stays bounded; otherwise emits
   * `input.rejected lane_closed: <reason>`, one event per reply route (in queue order) so a
   * renderer can tell each sender. Never touches the running turn's inputs.
   */
  private rejectQueue(): void {
    if (!this.queue.length) return;
    if (this.preserveQueue) {
      this.queue = [];
      this.notifyIdle();
      return;
    }
    const queued = this.queue;
    this.queue = [];
    const reason = `${LANE_CLOSED}: ${this.closeReason}`;
    for (const g of byRoute(queued.map((q) => q.input))) {
      this.emit({ body: { t: 'input.rejected', inputIds: g.ids, reason, ...(g.route ? { replyRoute: g.route } : {}) } });
    }
    this.notifyIdle();
  }

  // ---- serialisation ------------------------------------------------------

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.chain.then(fn, fn);
    this.chain = run.catch(() => {});
    return run;
  }

  // ---- event helpers ------------------------------------------------------

  /**
   * U20: `{ checked }` for a turn event while a scope is declared (nothing otherwise). Decided once per
   * turn, as it starts (`t.checked` keeps it); a route that leaves the scope later keeps the turn checked.
   */
  private checkedField(t: ActiveTurn | undefined, route: ReplyRoute | null): { checked?: boolean } {
    if (t?.checked !== undefined) return { checked: t.checked };
    const c = this.o.replyCheck?.(route);
    if (c === undefined) return {};
    if (t) t.checked = c;
    return { checked: c };
  }

  /** U20: `{ checked }` of a route by the scope now (nothing without one). */
  private routeChecked(route: ReplyRoute): { checked?: boolean } {
    const c = this.o.replyCheck?.(route);
    return c === undefined ? {} : { checked: c };
  }

  /** U20: `{ checked }` of a route added to a running turn; a checked one makes the turn checked from here on. */
  private addedChecked(t: ActiveTurn, route: ReplyRoute): { checked?: boolean } {
    const c = this.o.replyCheck?.(route);
    if (c === undefined) return {};
    if (c) t.checked = true;
    return { checked: c };
  }

  private emit(d: Partial<EventDraft> & Pick<EventDraft, 'body'>): SessionEvent {
    return this.o.hub.append(this.sessionKey, {
      ts: Date.now(),
      level: 'primary',
      audience: 'status',
      durability: 'durable',
      harness: this.adapter.id,
      generation: this.generation,
      ...d,
    });
  }

  /** `d` is the event that decides a command answering `r`: with `decided` (`CommandHooks`), both commit as one transaction. */
  private decide(d: Partial<EventDraft> & Pick<EventDraft, 'body'>, r: CommandResult, decided: CommandHooks['decided'] | undefined): SessionEvent {
    if (!decided) return this.emit(d);
    return this.o.hub.batch(() => {
      const e = this.emit(d);
      decided(r, e);
      return e;
    });
  }

  private emitHarness(e: HarnessEvent, gen: number, override: Partial<HarnessEvent> = {}): SessionEvent {
    let merged = withoutTool({ ...e, ...override }, this.o.itemTool?.() === true);
    // Whom a notice is sent to is the session layer's to say (`executor_away`), never a harness's:
    // a harness notice with a reply route would have the host post its text to any chat.
    if (merged.body.t === 'notice' && ('replyRoute' in merged.body || 'queueSteer' in merged.body || 'queueChange' in merged.body)) {
      const { replyRoute: _drop, queueSteer: _reservation, queueChange: _control, ...body } = merged.body;
      merged = { ...merged, body };
    }
    if (merged.body.t === 'input.admitted' && ('promoted' in merged.body || 'edited' in merged.body)) {
      const { promoted: _promotion, edited: _edit, ...body } = merged.body;
      merged = { ...merged, body };
    }
    // A run a harness says it began under shows as the lane's own do: a setting by its key, a variable's value hidden (`shownRun`).
    if ((merged.body.t === 'turn.started' || merged.body.t === 'turn.adopted') && merged.body.run) merged = { ...merged, body: { ...merged.body, run: shownRun(merged.body.run) } };
    return this.o.hub.append(this.sessionKey, {
      ...merged,
      harness: this.adapter.id,
      generation: gen,
      visibility: visibilityOf(merged),
    });
  }

  private setState(s: SessionState): void {
    if (this.state === s) return;
    this.state = s;
    this.emit({ body: { t: 'session.state', state: s } });
  }

  private refreshState(): void {
    if (!this.turn) return this.setState('idle');
    const waiting = [...this.requests.values()].some((r) => r.resolver.kind === 'human' || r.resolver.kind === 'host');
    this.setState(waiting ? 'requires_action' : 'running');
  }

  private context(turnId?: string): TurnContext {
    const t = this.turn && (!turnId || this.turn.turnId === turnId) ? this.turn : undefined;
    let delegationChain: string[] | undefined;
    if (t?.inputs.length || t?.typedAhead?.length) {
      const seen = new Set<string>();
      const chain: string[] = [];
      for (const inp of [...t.inputs, ...(t.typedAhead ?? [])]) {
        if (!inp.delegationChain?.length) continue;
        for (const sk of inp.delegationChain) {
          if (typeof sk === 'string' && sk.length > 0 && !seen.has(sk)) {
            seen.add(sk);
            chain.push(sk);
          }
        }
      }
      if (chain.length > 0) delegationChain = chain;
    }
    return {
      sessionKey: this.sessionKey,
      turnId: t?.turnId ?? turnId ?? '',
      run: t?.run ?? this.lastRun ?? { harness: this.adapter.id, model: 'default', profile: 'restricted' },
      inputs: t ? (t.typedAhead?.length ? [...t.inputs, ...t.typedAhead] : t.inputs) : [],
      replyRoute: t?.replyRoute ?? null,
      ...(t?.owner != null ? { owner: t.owner } : {}),
      deliveries: t ? [...t.deliveries] : [],
      ...(t?.live ? { live: t.live } : {}),
      ...(delegationChain !== undefined ? { delegationChain } : {}),
    };
  }

  // ---- commands -----------------------------------------------------------

  private async handle(cmd: Command, hooks: CommandHooks | undefined): Promise<CommandResult> {
    if (this.closed) return { ok: false, reason: 'closed' };
    if (cmd.sessionKey !== this.sessionKey) return { ok: false, reason: 'wrong_session' };
    switch (cmd.type) {
      case 'input': {
        const r = await this.input(cmd.input, cmd.mode, cmd.expectedTurnId, hooks?.decided, hooks?.ownerSteer);
        // Closed while its admission awaited a policy hook: it queued behind a lane that never runs again.
        if (this.closed) this.rejectQueue();
        return r;
      }
      case 'interrupt':
        return this.interrupt(cmd.origin, cmd.turnId, cmd.cancelQueue ?? false, hooks);
      case 'resolve':
        return this.resolveCommand(cmd.requestId, cmd.decision, cmd.origin, cmd.onBehalfOf, undefined, undefined, cmd.expectedTurnId, cmd.note);
      case 'control':
        return { ok: false, reason: 'unsupported' };
      case 'subscribe':
      case 'unsubscribe':
        return { ok: false, reason: 'use_hub_subscribe' };
    }
  }

  private revokedReview(input: InputRecord): boolean {
    return input.origin.kind === 'system' && input.origin.adapter === 'rule' &&
      input.origin.principal?.id === 'system:rule' && Boolean(input.delegationChain?.length) &&
      this.o.requestScheduler?.isGrantInputActive?.(input.inputId, this.sessionKey) === false;
  }

  /** `decided` (`CommandHooks`): with its admission, or its rejection when a policy hook threw. */
  private async input(input: InputRecord, mode: InputMode, expectedTurnId?: string, decided?: CommandHooks['decided'], ownerSteer?: CommandHooks['ownerSteer']): Promise<CommandResult> {
    if (this.isKnownInput(input.inputId)) return { ok: true, disposition: 'duplicate' };
    if (this.revokedReview(input)) return { ok: false, reason: 'grant_expired' };
    if (input.waitForTurn !== undefined && (mode !== 'queue' || input.waitForTurn !== true)) return { ok: false, reason: 'invalid_wait_for_turn' };
    this.known.add(input.inputId);
    this.notePerson(input);
    // A terminal that takes no input (docs/design/observe-only §5.5); anything else is admitted as for any session.
    const refused = this.readOnlyRefusal();
    if (refused !== undefined) {
      const r = { ok: false, reason: refused } as const;
      this.decide({ body: { t: 'input.rejected', inputIds: [input.inputId], reason: refused, ...(input.replyRoute ? { replyRoute: input.replyRoute } : {}) } }, r, decided);
      return r;
    }
    // The single loop checkpoint: every path that starts or joins a turn (queue, steer, interrupt) comes here.
    const trip = this.guard?.check(input);
    if (trip && !trip.wouldLimit) return this.guarded(input, trip, decided);
    this.indexCause(input);
    if (trip?.wouldLimit) this.observedLoopGuard(input, trip);

    // Why it waits if it is queued behind a running turn (`input.admitted.queuedWhy`): asked for, or the steer that fell back.
    let why: QueuedWhy | undefined = mode === 'queue' ? 'asked' : undefined;
    if (mode === 'steer') {
      const r = await this.trySteer(input, expectedTurnId, decided, undefined, ownerSteer);
      if (typeof r === 'object') return r;
      why = r;
    } else if (mode === 'interrupt' && this.turn && expectedTurnId && expectedTurnId !== this.turn.turnId) {
      // A Stop & send composed for the previous turn must never interrupt its successor.
      why = 'turn_changed';
    } else if (mode === 'interrupt' && this.turn && !this.stoppable()) {
      // CL-1: a harness that cannot be stopped from here: the input waits its turn, as a steer that cannot be is queued.
      this.emit({ turnId: this.turn.turnId, level: 'detail', body: { t: 'notice', code: 'other', message: 'interrupt degraded to queue: unsupported' } });
    } else if (mode === 'interrupt' && this.turn) {
      const t = this.turn;
      let allowed: boolean;
      try {
        allowed = (await this.policy.control({ sessionKey: this.sessionKey, op: 'interrupt', origin: input.origin, turn: this.context() })) === 'allow';
      } catch (err) {
        return this.hookFailed(input, err, decided);
      }
      if (allowed) {
        // Queued once its admission is written (with `decided`, it may roll back).
        this.admitting(input, () => this.decide({ body: { t: 'input.admitted', inputId: input.inputId, disposition: 'queued', ...pid(input), input } }, { ok: true, disposition: 'queued' }, decided));
        this.queue.unshift({ input, attempts: 0, at: Date.now() });
        await this.interruptTurn(t, stopperOf(input.origin));
        return { ok: true, disposition: 'queued' };
      }
    }
    return this.enqueue(input, decided, why, mode === 'steer' && !!expectedTurnId && !!ownerSteer);
  }

  /**
   * The latest `session.bound.observe` of this session (an adopted terminal agent), read from the
   * log once and then kept from the harness's events; `null` for any other session.
   */
  private observeDecl: ObserveDeclaration | null | undefined;
  /** The binding generation that declared `observeDecl`. */
  private observeGen: number | undefined;

  /** Whether `requestId` is currently live and awaiting resolution in this lane. */
  hasPendingRequest(requestId: string): boolean {
    return this.requests.has(requestId);
  }

  /**
   * Whether `requestId` may be answered right now (`RS-7`, `RQ-1`): true for confirmed requests
   * and for durable/remote bindings (which commit `request.resolved` + `prepareRespond` atomically
   * even while offline); false for unconfirmed hydrated requests on local adopting harnesses until
   * the harness confirms the request is still live.
   */
  isRequestAnswerable(requestId: string): boolean {
    const p = this.requests.get(requestId);
    if (!p) return false;
    if (p.confirmed === false && !this.isDurableBinding()) return false;
    return true;
  }

  private isDurableBinding(): boolean {
    return this.adapter.dispatch === 'durable' || this.session?.prepareRespond !== undefined;
  }

  /**
   * How a request of this session is answered (decision 68: a session the host started and one it follows are one
   * kind; only what the harness physically allows differs). `screen`: a terminal agent's pane or terminal, where a
   * settling decision is pressed as keys (OV-5). `inTerminal`: nothing here can answer it, as the session takes no
   * answers from here (`answers: "none"`) or the pane card has no choices to press. A `requireHuman` request is
   * neither: it goes to the policy as on any session.
   */
  private answerPath(b: BodyOf<'request.opened'>): { screen?: true; inTerminal?: true } {
    const o = this.observeDeclaration();
    if (!o || b.requireHuman === true || (o.answers !== 'none' && o.answers !== 'screen')) return {};
    return o.answers === 'none' || b.allowedDecisions.length === 0 ? { screen: true, inTerminal: true } : { screen: true };
  }

  private observeDeclaration(): ObserveDeclaration | null {
    if (this.observeDecl === undefined) {
      this.observeDecl = null;
      if (this.o.observable) for (const e of this.o.hub.log.read(this.sessionKey, 0)) if (e.body.t === 'session.bound') this.foldBound(e.generation, e.body.observe);
    }
    return this.observeDecl;
  }

  /** What the binding that holds the session declares, after a `session.bound` of `generation` (`nextBoundDeclaration`, decision 68). */
  private foldBound(generation: number, observe: ObserveDeclaration | undefined): void {
    const cur = this.observeDecl ? { observe: this.observeDecl, ...(this.observeGen !== undefined ? { generation: this.observeGen } : {}) } : undefined;
    const next = nextBoundDeclaration(cur, generation, observe);
    this.observeDecl = next?.observe ?? null;
    this.observeGen = next?.generation;
  }

  /**
   * Why typed input to a session typed into a terminal is refused (observe-only §5.5): `read_only: <note>`
   * while it takes none (`input: "none"`), the one physical limit. A terminal that takes input admits
   * what `policy.admit` admits, as any session, whoever started that terminal (decision 68).
   * Undefined: admitted as for any session.
   */
  private readOnlyRefusal(): string | undefined {
    const o = this.observeDeclaration();
    if (o?.input !== 'none') return undefined;
    return `read_only: ${o.note ?? 'this terminal agent takes no input from here; type in its terminal'}`;
  }

  /**
   * A policy hook threw while admitting `input` (before it was queued or steered): it is
   * settled at once (`input.rejected policy_error`, with its route so the sender is told,
   * like a turn that fails to start), and its id is forgotten so a retry is not a duplicate.
   */
  private hookFailed(input: InputRecord, err: unknown, decided?: CommandHooks['decided']): CommandResult {
    this.known.delete(input.inputId);
    const r = { ok: false, reason: 'policy_error' } as const;
    this.decide({ body: { t: 'input.rejected', inputIds: [input.inputId], reason: `policy_error: ${errMsg(err)}`, ...(input.replyRoute ? { replyRoute: input.replyRoute } : {}) } }, r, decided);
    return r;
  }

  /**
   * Write the admission of `input`, which `input` / `compact` remembered (`known`) beforehand: when
   * the write rolls back (with `decided`, its answer could not be kept, PR-3) the input is forgotten
   * too, so the same input again is admitted then, never answered `duplicate`. Not a steer: the
   * harness has that input whatever becomes of its answer (`trySteer`).
   */
  private admitting<T>(input: InputRecord, write: () => T): T {
    try {
      return write();
    } catch (err) {
      this.known.delete(input.inputId);
      throw err;
    }
  }

  private async enqueue(input: InputRecord, decided?: CommandHooks['decided'], hint?: QueuedWhy, pinnedSteer = false): Promise<CommandResult> {
    // A terminal that takes input while it works (IN-11): typed at once, into the turn that runs there.
    let typed: boolean | undefined;
    if (this.turn && this.queue.length === 0 && (hint === undefined || hint === 'asked') && this.canTypeAhead([input])) {
      const r = await this.typeAhead([input], decided);
      if (r) return r;
      typed = false;
    }
    // Held for a busy agent (IN-10): it waits like behind a turn.
    const idle = !this.turn && this.queue.length === 0 && !this.blockedHold && !this.ahead;
    const disposition = idle ? 'new_turn' : 'queued';
    const queuedWhy = idle ? undefined : this.queuedWhy(input, typed === false ? 'profile' : hint);
    // A later readiness event must not bypass the refused steer through automatic
    // type-ahead, including after a restart. Explicit promotion rechecks the caller.
    if (this.typesAhead() && (pinnedSteer || hint === 'turn_changed' || hint === 'not_owner' || queuedWhy === 'not_owner')) {
      input = { ...input, waitForTurn: true };
    }
    // Queued once its admission is written (with `decided`, it may roll back).
    this.admitting(input, () => this.decide({ body: { t: 'input.admitted', inputId: input.inputId, disposition, ...pid(input), input, ...(queuedWhy ? { queuedWhy } : {}) } }, { ok: true, disposition }, decided));
    this.queue.push({ input, attempts: 0, at: Date.now() });
    if (idle || (!this.turn && this.dangling)) await this.pump();
    else if (this.turn && !this.closed) {
      // Behind a turn whose machine went away: told and expired like a queue the gate holds (§9.3).
      const av = this.availabilityOf(this.adapter);
      if (av && av.state() === 'away') this.waitWhileAway(av);
    }
    return { ok: true, disposition };
  }

  /**
   * Why `input`, admitted now, waits in the queue instead of going into the running turn
   * (`input.admitted.queuedWhy`): what holds it here, else `hint` (the mode asked for, or why a steer
   * fell back), else what the session's terminal or harness cannot do.
   */
  private queuedWhy(input: InputRecord, hint: QueuedWhy | undefined): QueuedWhy {
    if (input.waitForTurn) return 'asked';
    const t = this.turn;
    if (!t) return this.blockedHold ? 'blocked' : 'behind';
    if (this.typesAhead()) {
      if (hint === 'turn_changed' || hint === 'not_owner') return hint;
      // A terminal typed into while it works (IN-11): what `canTypeAhead` found, in its order.
      if (this.aheadHeld || this.blockedHold) return 'blocked';
      if (this.queue.length || this.ahead) return 'behind';
      if (paneCommand(input)) return 'command';
      const av = this.availabilityOf(this.adapter);
      if (!this.session || this.detached || (av && av.state() === 'away')) return 'away';
      if (t.starting || t.interruptRequested) return 'starting';
      if (hint === 'blocked') return hint;
      if (hint === 'other') return this.paneSteerBlock(t, input) ?? (this.requests.size ? 'blocked' : 'other');
      return hint === 'profile' ? hint : 'other';
    }
    const o = this.observeDeclaration();
    // A pane without type-ahead or a harness that takes input only between turns.
    if (o?.input === 'pane' || !this.caps || this.caps.steer === 'none') return 'harness';
    if (this.queue.length) return 'behind';
    return hint ?? 'other';
  }

  /** The session's terminal takes a message typed while the agent works (`ObserveDeclaration.typeAhead`, IN-11). */
  private typesAhead(): boolean {
    const o = this.observeDeclaration();
    return o?.input === 'pane' && o.typeAhead === true;
  }

  /**
   * `inputs` may be typed now into the terminal while a turn runs there (IN-11): it takes input while
   * it works, the turn is under way (not starting, stopping or parked), nothing is in flight or held
   * from an earlier try, its machine is there, and they are messages (a command waits for the turn's end).
   */
  private canTypeAhead(inputs: InputRecord[], selected?: Queued, ownerSteer?: CommandHooks['ownerSteer']): boolean {
    const t = this.turn;
    if (!t || t.starting || t.interruptRequested || t.parkReason || !this.session || this.closed || this.detached) return false;
    if (this.ahead || this.blockedHold || !this.typesAhead()) return false;
    // A manual retry rechecks the live screen after a definite pre-paste refusal. Never retry automatically.
    if (this.aheadHeld && !(selected && this.ownerPaneInput(t, selected.input, ownerSteer))) return false;
    if (inputs.some((record) => (record.waitForTurn && record !== selected?.input) || paneCommand(record))) return false;
    const av = this.availabilityOf(this.adapter);
    return !(av && av.state() === 'away');
  }

  /**
   * Type `inputs` into the terminal while the turn there runs (IN-11): admitted `steer` into that turn
   * (the agent takes them at its next step; their routes hear its answer) and dispatched under an id of
   * their own, whose events the lane settles (`onAheadEvent`); the harness types nothing while its
   * pane shows a menu, a permission prompt or a question, and then they wait in the queue as before
   * (IN-10). `requeued`: they come from the head of the queue (admitted `queued` before). Undefined: not
   * typed (the policy would run them under another profile, or failed): they are queued as before.
   */
  private async typeAhead(inputs: InputRecord[], decided?: CommandHooks['decided'], steer?: PaneSteer): Promise<CommandResult | undefined> {
    const t = this.turn!;
    const [first, ...rest] = inputs;
    const selected = steer?.selected;
    const ownerTyping = !!steer && this.ownerPaneInput(t, first!, steer.ownerSteer);
    const previous = t.run ?? this.lastRun ?? (ownerTyping ? this.paneOpenRun : undefined);
    let run: RunSpec;
    try {
      run = await this.policy.plan({ sessionKey: this.sessionKey, inputs, ...(previous ? { previous } : {}) });
    } catch {
      return undefined;
    }
    // A verified owner may type into a restricted wake without upgrading it. Keep the active
    // settings too: a pending /model command must not be injected into a working prompt.
    if (previous && run.profile !== previous.profile &&
      !(ownerTyping && previous.profile === 'restricted' && run.profile === 'bypass')) return undefined;
    if (this.turn !== t || !this.canTypeAhead(inputs, selected, steer?.ownerSteer)) return undefined;
    if (steer && (run.harness !== previous?.harness || !this.canPromote(t, first!, selected, steer.ownerSteer))) return undefined;
    if (ownerTyping && previous) run = previous;
    const id = this.newId('turn');
    const admit = () => this.decide({ turnId: t.turnId, body: { t: 'input.admitted', inputId: first!.inputId, disposition: 'steer', ...(selected ? { promoted: true } : {}), ...pid(first!), input: first! } }, { ok: true, disposition: 'steer' }, decided);
    if (selected) {
      admit();
      this.queue.splice(this.queue.indexOf(selected), 1);
    } else this.admitting(first!, admit);
    const timer = setTimeout(() => void this.serial(() => this.aheadLate(id)).catch(() => undefined), this.o.blockedRetryMs ?? BLOCKED_RETRY_MS);
    timer.unref?.();
    this.ahead = { id, inputs, into: t.turnId, run, consumed: false, late: false, timer, steer };
    (t.typedAhead ??= []).push(...inputs);
    for (const i of rest) this.emit({ turnId: t.turnId, body: { t: 'input.admitted', inputId: i.inputId, disposition: 'steer', ...pid(i), input: i } });
    if (!steer) for (const record of inputs) this.addSteerRoute(t, record);
    try {
      await this.session!.startTurn(id, inputs, run);
    } catch (err) {
      // Refused before anything was typed, said at once: as when it comes on the stream.
      const code = (err as { code?: unknown } | null)?.code;
      this.settleAhead({ t: 'turn.completed', turnId: id, status: 'failed', error: { code: typeof code === 'string' ? code : 'start_failed', retryable: (err as { retryable?: unknown } | null)?.retryable !== false, message: errMsg(err) } });
      if (selected) return undefined;
    }
    return { ok: true, disposition: 'steer' };
  }

  /** The head of the queue typed in while the turn runs, when the terminal may take it now (IN-11). */
  private async typeAheadQueued(): Promise<void> {
    if (!this.turn || !this.queue.length || queueHeld(this.queue[0]!)) return;
    if (!this.canTypeAhead([this.queue[0]!.input])) return;
    const batch = this.takeBatch(true);
    if (!batch.length) return;
    if (!(await this.typeAhead(batch.map((q) => q.input)))) this.queue.unshift(...batch);
  }

  /** A message typed in while the turn ran was not settled within `blockedRetryMs`: the queue waits for it no longer. */
  private async aheadLate(id: string): Promise<void> {
    const a = this.ahead;
    if (!a || a.id !== id || this.closed) return;
    a.late = true;
    if (!this.turn) await this.pump();
  }

  /**
   * An event of the message typed in while a turn ran (IN-11), under its own id: its consumption is the
   * running turn's (`into`); a notice goes there; its end settles it: delivered, or refused before
   * anything was typed (queued again, as with a busy agent, IN-10), or failed (rejected with the
   * reason). If its terminal ran it as a turn of its own (the turn there had ended), that turn is the
   * lane's, as any it starts.
   */
  private onAheadEvent(e: HarnessEvent, gen: number): void | Promise<void> {
    const a = this.ahead!;
    const b = e.body;
    switch (b.t) {
      case 'input.consumed':
        if (a.steer) {
          if (a.consumed || b.inputIds.length !== 1 || b.inputIds[0] !== a.inputs[0]!.inputId) return;
          if (this.turn?.turnId === a.into) this.addSteerRoute(this.turn, a.inputs[0]!);
        }
        a.consumed = true;
        if (a.steer?.selected) this.aheadHeld = false;
        this.emitHarness(e, gen, { turnId: a.into, body: { ...b, turnId: a.into } });
        return;
      case 'turn.started': {
        this.clearAhead();
        const cur = this.turn;
        if (cur?.unstarted && !cur.inputs.length) this.letGo(cur);
        if (!this.turn) {
          const first = a.inputs[0]!;
          this.turn = {
            turnId: a.id,
            inputs: a.inputs,
            attempts: new Map(a.inputs.map((i) => [i.inputId, 0])),
            owner: principalId(first) ?? null,
            replyRoute: first.replyRoute,
            run: a.run,
            harnessProfile: a.run.profile,
            starting: false,
            interruptRequested: false,
            deliveries: [],
            consumed: new Set(),
            ...(a.steer ? { promotions: new Map([[first.inputId, 'confirmed' as const]]) } : {}),
            foreignConsumed: false,
            context: [],
          };
          this.track(a.id, a.inputs);
        }
        return this.onHarnessEvent(e, gen);
      }
      case 'turn.completed':
        this.settleAhead(b);
        if (!this.turn) return this.pump();
        return b.status === 'completed' && !a.steer?.selected ? this.typeAheadQueued() : undefined;
      default:
        // Its notice (where the terminal took it), anything else it says: the running turn's.
        if (e.turnId === a.id) this.emitHarness(e, gen, { turnId: a.into });
        else this.emitHarness(e, gen);
        return;
    }
  }

  private clearAhead(): void {
    if (this.ahead) clearTimeout(this.ahead.timer);
    this.ahead = undefined;
  }

  /**
   * The end of a message typed in while a turn ran (IN-11): delivered (nothing more to write); refused
   * before anything was typed (`retryable`, nothing consumed): queued again at the head, and no message
   * is typed in again until a request is answered, the agent is idle or the turn ends; else rejected
   * with the reason on its route (our text may be in its input box, or its delivery was not confirmed).
   */
  private settleAhead(b: BodyOf<'turn.completed'>): void {
    const a = this.ahead;
    if (!a || a.id !== b.turnId) return;
    this.clearAhead();
    if (a.consumed || (b.status === 'completed' && !a.steer)) return;
    const refused = b.error?.retryable === true && (!a.steer || b.error.code === AGENT_BLOCKED);
    if (b.status === 'failed' && !this.closed && (refused || (a.steer && b.error?.code === 'input_too_long'))) {
      // Refused before anything was typed: not the running turn's after all.
      const t = this.turn;
      if (t?.turnId === a.into && t.typedAhead) t.typedAhead = t.typedAhead.filter((i) => !a.inputs.includes(i));
      if (a.steer?.cancelled) {
        this.emit({ body: { t: 'input.cancelled', inputIds: a.inputs.map(record => record.inputId), reason: 'interrupt' } });
        return;
      }
      this.aheadHeld = true;
      const now = Date.now();
      const position = a.steer ? this.queue.findLastIndex(entry => a.steer!.preceding.has(entry)) + 1 : 0;
      this.queue.splice(position, 0, ...(a.steer?.selected ? [a.steer.selected] : a.inputs.map((input) => ({ input, attempts: 0, at: now }))));
      for (const i of a.inputs) this.emit({ body: { t: 'input.admitted', inputId: i.inputId, disposition: 'queued', ...pid(i), input: i, queuedWhy: 'blocked' } });
      return;
    }
    const reason = b.error ? `${b.error.code}: ${b.error.message ?? b.status}` : b.status === 'completed' ? 'not_consumed' : b.status;
    for (const g of byRoute(a.inputs)) this.emit({ body: { t: 'input.rejected', inputIds: g.ids, reason, ...(g.route ? { replyRoute: g.route } : {}) } });
  }

  /**
   * Returns a result when steered (or rejected: `policy.plan` threw, `hookFailed`); else falls back to
   * the queue, with why it did when it tried (`input.admitted.queuedWhy`), undefined when it did not. Only the policy hook's throw is a rejection: once the harness has the input, a
   * failure to keep its answer (`decided`) does not make it one.
   */
  private async trySteer(input: InputRecord, expectedTurnId?: string, decided?: CommandHooks['decided'], selected?: Queued, ownerSteer?: CommandHooks['ownerSteer']): Promise<CommandResult | QueuedWhy | undefined> {
    const t = this.turn;
    const degrade = (why: string): QueuedWhy => {
      if (t) this.emit({ turnId: t.turnId, level: 'detail', body: { t: 'notice', code: 'other', message: `steer degraded to queue: ${why}` } });
      return STEER_DEGRADED[why] ?? 'other';
    };
    if (!t) return undefined;
    if (this.typesAhead()) {
      if (expectedTurnId !== undefined && expectedTurnId !== t.turnId) return 'turn_changed';
      if (!selected && !this.canPromote(t, input, undefined, ownerSteer)) {
        if (!ownerSteer) return 'other';
        return this.ownerPaneInput(t, input, ownerSteer) ? 'blocked' : 'not_owner';
      }
      const preceding = new Set(selected ? this.queue.slice(0, this.queue.indexOf(selected)) : this.queue);
      const sent = await this.typeAhead([input], decided, { selected, preceding, ownerSteer });
      if (!sent && ownerSteer && !this.ownerPaneInput(t, input, ownerSteer)) return 'not_owner';
      return sent ?? 'profile';
    }
    // Typed in the agent's terminal (IN-10): nobody here owns it.
    if (this.observeDeclaration()?.input === 'pane') return degrade('unsupported');
    if (t.unstarted === 'foreign') return degrade('not_turn_owner');
    if (t.starting || !this.session || !t.run) return degrade('turn_starting');
    if (!this.caps || this.caps.steer === 'none') return degrade('unsupported');
    const p = principalId(input);
    if (p === undefined || p !== t.owner || (ownerSteer && !this.sameOwner(t, input.origin, ownerSteer, false))) return degrade('not_turn_owner');
    if (expectedTurnId && expectedTurnId !== t.turnId) return degrade('stale');
    // Steering must not change the turn's profile (permissions are never borrowed).
    let replan: RunSpec;
    try {
      replan = await this.policy.plan({ sessionKey: this.sessionKey, inputs: [...t.inputs, input], previous: t.run });
    } catch (err) {
      if (selected) return 'profile';
      return this.hookFailed(input, err, decided);
    }
    if (replan.profile !== t.run.profile) return degrade('profile_change');
    if (ownerSteer && !this.sameOwner(t, input.origin, ownerSteer, false)) return degrade('not_turn_owner');
    if (this.session.prepareSteer && this.adapter.dispatch === 'durable') {
      // The executor may receive the message even if the host dies before a reply arrives. Persist its
      // input id with the command, just as for startTurn. The executor never starts another turn for it.
      if (isNativeCommand(input)) return 'command';
      if (this.availabilityOf(this.adapter)?.state() === 'away') return 'away';
      const session = this.session;
      if (selected && (this.turn !== t || !this.canPromote(t, input, selected))) return 'other';
      // Promotion moves the queued input to this turn in the very same transaction as the outbox.
      // A rollback leaves the existing admission untouched. Recovery only has one owner to settle.
      const prepare = () => this.o.hub.batch(() => {
        const dispatch = session.prepareSteer!([input], t.turnId);
        if (dispatch) this.decide({ turnId: t.turnId, body: {
          t: 'input.admitted', inputId: input.inputId, disposition: 'steer', ...(selected ? { promoted: true } : {}), ...pid(input), input,
        } }, { ok: true, disposition: 'steer' }, decided);
        return dispatch;
      });
      const send = selected ? prepare() : this.admitting(input, prepare);
      if (!send) return 'harness';
      let result: Awaited<ReturnType<typeof send>>;
      try {
        result = await send();
      } catch {
        result = 'unconfirmed';
      }
      if (result === 'steered' || result === 'unconfirmed') {
        // A reply and a consumption receipt are different. Without a receipt the sender must
        // see the uncertainty. Never start a second turn with a possibly delivered message.
        (t.promotions ??= new Map()).set(input.inputId, result === 'steered' ? 'confirmed' : 'unconfirmed');
        t.inputs.push(input);
        this.track(t.turnId, t.inputs, t.context);
        t.attempts.set(input.inputId, selected?.attempts ?? 0);
        if (selected) this.queue = this.queue.filter(entry => entry !== selected);
        this.addSteerRoute(t, input);
        if (selected && result === 'unconfirmed') return 'other';
      } else if (selected) {
        // The queue in memory still holds its original position. Restore it in the snapshot too.
        this.emit({ body: { t: 'input.admitted', inputId: input.inputId, disposition: 'queued', ...pid(input), input, queuedWhy: 'harness' } });
        return 'harness';
      } else {
        // A positive refusal is safe to deliver once behind this turn. The receipt above is final.
        await this.enqueue(input, undefined, 'harness');
      }
      return { ok: true, disposition: 'steer' };
    }
    let res: Awaited<ReturnType<HarnessSession['steer']>>;
    if (selected) {
      if (this.turn !== t || !this.canPromote(t, input, selected)) return 'other';
      const mark = (pending: boolean) => this.emit({ turnId: t.turnId, visibility: 'internal', level: 'detail', body: {
        t: 'notice', code: 'other', message: pending ? 'Queued steer pending' : 'Queued steer refused', queueSteer: { inputId: input.inputId, pending },
      } });
      mark(true);
      try {
        res = await this.session.steerQueued!([input], t.turnId);
        if (!STEER_RESULTS.includes(res)) res = 'unconfirmed';
      } catch {
        res = 'unconfirmed';
      }
      if (res !== 'steered' && res !== 'unconfirmed') {
        mark(false);
        return 'other';
      }
      this.queue = this.queue.filter((entry) => entry !== selected);
      (t.promotions ??= new Map()).set(input.inputId, res === 'steered' ? 'confirmed' : 'pending');
    } else {
      try {
        res = await this.session.steer([input], t.turnId);
      } catch {
        res = 'unsupported';
      }
      if (res === 'unconfirmed') (t.promotions ??= new Map()).set(input.inputId, 'unconfirmed');
      else if (res !== 'steered') return degrade(res);
    }
    t.inputs.push(input);
    this.track(t.turnId, t.inputs, t.context);
    t.attempts.set(input.inputId, selected?.attempts ?? 0);
    if (selected && res === 'unconfirmed') return 'other';
    const admitted: Partial<EventDraft> & Pick<EventDraft, 'body'> = { turnId: t.turnId, body: { t: 'input.admitted', inputId: input.inputId, disposition: 'steer', ...(selected ? { promoted: true } : {}), ...pid(input), input } };
    let unkept: { err: unknown } | undefined;
    try {
      this.decide(admitted, { ok: true, disposition: 'steer' }, decided);
    } catch (err) {
      if (!decided) throw err;
      // Its answer could not be kept and rolled back with the admission, but the harness has the
      // input and a steer is not taken back: admitted all the same (its turn settles it), and the
      // command fails once the rest is recorded.
      this.emit(admitted);
      unkept = { err };
    }
    this.addSteerRoute(t, input);
    if (unkept) throw unkept.err;
    return { ok: true, disposition: 'steer' };
  }

  private addSteerRoute(turn: ActiveTurn, input: InputRecord): void {
    const extra = input.replyRoute;
    if (extra && !sameRoute(extra, turn.replyRoute) && !turn.deliveries.some((route) => sameRoute(route, extra))) {
      turn.deliveries.push(extra);
      this.emit({ turnId: turn.turnId, body: { t: 'turn.delivery_added', turnId: turn.turnId, route: extra, reason: 'steer', ...this.addedChecked(turn, extra) } });
    }
  }

  readItemFull(itemId: string) {
    if (!this.closed && !this.detached) return this.session?.readItemFull?.(itemId);
  }

  async activity(q: ActivityControl): Promise<ActivityReply> {
    const session = this.session;
    if (this.closed || this.detached || !session) return { state: 'gone' };
    if (!session.activity) return { state: 'unsupported' };
    return session.activity(q);
  }

  /** `hooks.pinned`: the turn a first attempt resolved acts as `turnId` (null: as if none ran); else `hooks.resolved` hears the one resolved now. */
  private async interrupt(origin: Origin, turnId: string | undefined, cancelQueue: boolean, hooks?: CommandHooks): Promise<CommandResult> {
    const pinned = turnId === undefined ? hooks?.pinned : undefined;
    const t = pinned === null ? undefined : this.turn;
    const want = turnId ?? pinned ?? undefined;
    if (want && t?.turnId !== want) return { ok: false, reason: 'stale_turn' };
    if (!t && !cancelQueue) return { ok: false, reason: 'no_active_turn' };
    const allowed = async (op: 'interrupt' | 'cancel_queue', turn?: TurnContext) =>
      (await this.policy.control({ sessionKey: this.sessionKey, op, origin, ...(turn ? { turn } : {}) })) === 'allow';
    if (t && !(await allowed('interrupt', this.context()))) return { ok: false, reason: 'forbidden' };
    // CL-1: a harness that says it cannot be interrupted from here is not asked to. Without
    // `cancelQueue` nothing is done; with it the queue is still cleared and the turn goes on (a notice says so).
    const stoppable = !t || this.harnessStops();
    if (!stoppable && !cancelQueue) return { ok: false, reason: 'unsupported' };
    // Before anything is done: a retry acts on this turn (or on none), never on one that starts later.
    if (turnId === undefined && pinned === undefined) hooks?.resolved?.(t?.turnId ?? null);
    if (cancelQueue) {
      // Its own op: owning the running turn says nothing about other principals' queued inputs.
      // Without it, a caller still cancels the inputs it queued itself.
      const me = origin.principal?.id;
      const all = await allowed('cancel_queue');
      const cancel = all ? this.queue : this.queue.filter((q) => me !== undefined && principalId(q.input) === me);
      if (!t && !all && cancel.length === 0) return { ok: false, reason: 'forbidden' };
      if (cancel.length) {
        // Taken off the queue once the cancellation is written (with `decided`, it may roll back).
        this.decide({ body: { t: 'input.cancelled', inputIds: cancel.map((q) => q.input.inputId), reason: 'interrupt' } }, { ok: true }, hooks?.decided);
        this.queue = this.queue.filter((q) => !cancel.includes(q));
      }
      if (this.ahead?.steer && (all || (me !== undefined && principalId(this.ahead.inputs[0]!) === me))) this.ahead.steer.cancelled = true;
    }
    if (t && stoppable) await this.interruptTurn(t, hooks?.stopBy ?? stopperOf(origin));
    else if (t) this.emit({ turnId: t.turnId, level: 'detail', body: { t: 'notice', code: 'other', message: 'interrupt unsupported: this harness cannot be stopped from here; the queue was cleared, the turn goes on' } });
    this.notifyIdle();
    return { ok: true };
  }

  /**
   * A turn the harness runs carries delegations the loop guard stopped: interrupt it (the
   * stop is in the log already as a `loop_guard` notice). Nothing is said on the live or
   * any channel: a breaker that talks may feed the agent on the other side; the voice side
   * learns the delegation ended from the interrupted turn.
   */
  /** The live a delegated turn's approvals refer to (its starter and control route). */
  private liveTurn(liveId: string): LiveTurnContext {
    const live = this.live?.liveId === liveId ? this.live : undefined;
    return { liveId, startedBy: live?.startedBy ?? null, controlRoute: live?.controlRoute ?? null };
  }

  /** `Policy.plan` for a turn the harness started for delegations; a failing plan gives the floor (restricted). */
  private async planDelegated(inputs: InputRecord[]): Promise<RunSpec> {
    try {
      return await this.policy.plan({ sessionKey: this.sessionKey, inputs, ...(this.lastRun ? { previous: this.lastRun } : {}) });
    } catch {
      const base = this.delegationRun ?? this.lastRun ?? { harness: this.adapter.id, model: 'default', profile: 'restricted' };
      return { ...base, profile: this.delegationRun?.profile ?? 'restricted' };
    }
  }

  /**
   * A delegation was folded into the running turn: re-plan over all of its inputs. The turn's
   * approvals follow the new plan; if the harness runs it under a profile neither planned nor the
   * live's floor (e.g. an owner's bypass turn a stranger's delegation joined), it is interrupted.
   */
  private async replanForDelegation(t: ActiveTurn, liveId: string): Promise<void> {
    t.live ??= this.liveTurn(liveId);
    const run = await this.planDelegated(t.inputs);
    if (t.run && run.profile === t.run.profile) return;
    t.run = run;
    await this.checkDelegatedProfile(t, t.harnessProfile);
  }

  /**
   * Decision 11 amendment: a turn carrying a delegation must not run wider than planned. The
   * harness began it under `actual` (when it says); accepted when that is the planned profile or
   * the live's floor (narrower: the plan's approvals still apply), otherwise interrupted.
   */
  private async checkDelegatedProfile(t: ActiveTurn, actual: string | undefined): Promise<void> {
    const planned = t.run?.profile;
    if (actual === undefined || planned === undefined || actual === planned) return;
    if (actual === this.delegationRun?.profile) {
      this.emit({ turnId: t.turnId, level: 'detail', visibility: 'operators', body: { t: 'notice', code: 'live_profile', message: `delegated turn ${t.turnId} planned ${planned}; the harness runs it under the live's ${actual} profile (sandbox), approvals per the plan` } });
      return;
    }
    this.emit({ turnId: t.turnId, level: 'detail', visibility: 'operators', body: { t: 'notice', code: 'live_profile', message: `turn ${t.turnId} carries a delegation planned ${planned} but runs under ${actual}; interrupted` } });
    if (t.turnId === this.turn?.turnId) await this.interruptTurn(t, 'host').catch(() => undefined);
  }

  private async interruptStopped(turnId: string, inputIds: string[]): Promise<void> {
    this.emit({ turnId, level: 'detail', visibility: 'operators', body: { t: 'notice', code: 'loop_guard', message: `loop guard: turn ${turnId} carries stopped delegation ${inputIds.join(', ')}; interrupted` } });
    if (this.turn?.turnId === turnId) this.turn.stopBy ??= 'host';
    try {
      await this.session?.interrupt(turnId);
    } catch {
      // the harness reports how the turn ended
    }
  }

  /** `by`: on whose behalf (`TurnEnd.by`; null: not known), kept for the turn's end (the first ask holds). */
  private async interruptTurn(t: ActiveTurn, by: TurnEnd['by'] | null): Promise<void> {
    if (t.stopBy === undefined) t.stopBy = by;
    if (t.starting) {
      t.interruptRequested = true;
      return;
    }
    await this.session?.interrupt(t.turnId);
  }

  // ---- context hand-over --------------------------------------------------

  /** A context-only input joins the pending context (latest revision wins, in its first-arrival position). */
  private addContext(input: InputRecord, seq: number): void {
    if (this.ctxLimits.maxItems === 0) return;
    if (input.channelContext.watchMode === 'digest') return; // the digest turn carries it
    const id = input.inputId;
    const prior = this.pendingCtx.get(id);
    if (prior) {
      this.pendingCtx.set(id, { ...prior, input });
      return;
    }
    // A revision of one an earlier turn already saw is handed again, under a fresh id
    // (harnesses key their messages by input id).
    const revised = this.handedCtx.has(id) || (this.fastHydrated && this.o.hub.log.hasInput?.(this.sessionKey, id)?.wasHanded === true);
    const entry: PendingContext = { input, handId: revised ? `${id}@${seq}` : id, revised };
    const at = input.channelContext.history !== undefined ? this.sentBefore(input) : -1;
    if (at < 0) this.pendingCtx.set(id, entry);
    else {
      // Fetched history is older than what arrived since: it goes where it was sent, so the turn reads the conversation in order.
      const entries = [...this.pendingCtx];
      entries.splice(at, 0, [id, entry]);
      this.pendingCtx = new Map(entries);
    }
    for (const k of this.pendingCtx.keys()) {
      if (this.pendingCtx.size <= this.ctxLimits.maxItems) break;
      this.pendingCtx.delete(k);
      this.ctxDropped++;
    }
  }

  /** Position of the first pending entry sent after `input` (both with `sentAt`), or -1. */
  private sentBefore(input: InputRecord): number {
    const t = input.channelContext.sentAt;
    if (typeof t !== 'number') return -1;
    let i = 0;
    for (const p of this.pendingCtx.values()) {
      const u = p.input.channelContext.sentAt;
      if (typeof u === 'number' && u > t) return i;
      i++;
    }
    return -1;
  }

  /**
   * The context to hand a turn: the most recent pending entries within the bounds, in
   * arrival order, each marked `context: true` and routed like the turn (adapters take
   * the turn's reply route from its first input); first a line saying how many older
   * ones were left out, if any.
   */
  private takeContext(turnId: string, route: ReplyRoute | null): ContextBatch {
    const entries = [...this.pendingCtx];
    if (!entries.length) return { records: [], taken: [] };
    const { maxChars } = this.ctxLimits;
    const kept: InputRecord[] = [];
    let chars = 0;
    for (let i = entries.length - 1; i >= 0; i--) {
      const [, p] = entries[i]!;
      const n = charsOf(p.input.content);
      if (kept.length && chars + n > maxChars) break;
      // Only the newest one can be over the limit on its own: it is clipped, never left out.
      const clip = n > maxChars;
      kept.unshift({
        ...p.input,
        inputId: p.handId,
        replyRoute: route,
        content: clip ? clipContent(p.input.content, maxChars) : p.input.content,
        channelContext: {
          ...p.input.channelContext,
          context: true,
          ...(p.revised ? { contextRevised: true } : {}),
          ...(clip ? { contextClipped: true } : {}),
        },
      });
      chars += Math.min(n, maxChars);
    }
    const omitted = this.ctxDropped + entries.length - kept.length;
    if (omitted > 0) {
      kept.unshift({
        inputId: `ctxo_${turnId}`,
        origin: { kind: 'system', principal: null, evidence: 'none', via: `session:${this.sessionKey}`, adapter: 'session' },
        content: [{ type: 'text', text: `[${omitted} older context message${omitted === 1 ? '' : 's'} omitted]` }],
        replyRoute: route,
        channelContext: { context: true, contextOmitted: omitted },
      });
    }
    return { records: kept, taken: entries };
  }

  /** The turn took this context: it is not handed again. */
  private commitContext(batch: ContextBatch, inputs: InputRecord[]): void {
    for (const [id, p] of batch.taken) {
      if (this.pendingCtx.get(id) === p) this.pendingCtx.delete(id);
      this.markHanded(id);
    }
    if (batch.taken.length) this.ctxDropped = 0;
    for (const r of batch.records) if (r.channelContext.contextOmitted === undefined) this.flagSeen(r);
    for (const r of inputs) if (isWatched(r)) this.flagSeen(r);
  }

  private markHanded(id: string): void {
    this.handedCtx.delete(id);
    this.handedCtx.add(id);
    for (const k of this.handedCtx) {
      if (this.handedCtx.size <= 4096) break;
      this.handedCtx.delete(k);
    }
  }

  private flagSeen(r: InputRecord): void {
    this.ctxSeen.any = true;
    if (isExternalInput(r, this.sessionKey)) this.ctxSeen.external = true;
    if (isGroup(r)) this.ctxSeen.group = true;
  }

  /**
   * Replay an earlier host's log: context recorded (`input.admitted` observe_only, with
   * its record) that no turn's inputs took is pending again, and what turns were handed
   * (context, watched inputs) restores the provenance carried into later turns.
   */
  private clearReplayableForTurn(turnId: string | undefined): void {
    for (const [k, rec] of [...this.replayableResolved]) {
      if (rec.turnId === turnId) this.replayableResolved.delete(k);
    }
  }

  private rebuildContext(events: SessionEvent[]): void {
    const records = new Map<string, InputRecord>();
    const openedMeta = new Map<string, { allowSessionAs?: 'allow_once'; secret?: boolean; title: string; fingerprint: RequestFingerprint }>();
    let activeTurnId: string | undefined;
    for (const e of events) {
      const b = e.body;
      // Admitted by an earlier host: the same input id again is a duplicate (IN-5 across restarts).
      if (b.t === 'input.admitted' && b.disposition !== 'observe_only') this.known.add(b.inputId);
      if (b.t === 'turn.started' || b.t === 'turn.adopted') {
        activeTurnId = b.turnId;
        this.clearReplayableForTurn(undefined);
        if (b.t === 'turn.started') this.noteInputless(b);
      } else if (b.t === 'turn.completed') {
        if (activeTurnId === b.turnId) activeTurnId = undefined;
        this.clearReplayableForTurn(b.turnId);
        for (const k of [...openedMeta.keys()]) {
          if (k.startsWith(`${b.turnId}\u0000`)) openedMeta.delete(k);
        }
      } else if (b.t === 'request.opened') {
        const reqTurnId = e.turnId ?? activeTurnId;
        const k = turnReqKey(reqTurnId, b.requestId);
        const allowSessionAs = b.resolver?.kind === 'human' && b.resolver.allowSessionAs === 'allow_once' ? ('allow_once' as const) : undefined;
        const secret = b.questions?.some((q) => q.secret) ? true : undefined;
        openedMeta.set(k, {
          ...(allowSessionAs ? { allowSessionAs } : {}),
          ...(secret ? { secret } : {}),
          title: b.title,
          fingerprint: fingerprintOf(b, e.itemId),
        });
        this.replayableResolved.delete(k);
        this.expiredByRequest.delete(b.requestId);
        this.nonExpiredResolvedIds.delete(b.requestId);
      } else if (b.t === 'request.resolved') {
        this.resolvedIds.add(b.requestId);
        const reqTurnId = e.turnId ?? activeTurnId;
        const k = turnReqKey(reqTurnId, b.requestId);
        this.resolvedByTurn.add(k);
        const meta = openedMeta.get(k);
        if (b.reason === 'expired_parked' || b.reason === 'expired_unparkable') {
          this.expiredByRequest.set(b.requestId, {
            turnId: reqTurnId,
            resumeHint: buildResumeHint(this.sessionKey, meta?.title, b.reason === 'expired_unparkable'),
            expiredAt: e.ts,
          });
          this.nonExpiredResolvedIds.delete(b.requestId);
        } else {
          this.expiredByRequest.delete(b.requestId);
          this.nonExpiredResolvedIds.add(b.requestId);
        }
        if (meta) {
          openedMeta.delete(k);
          this.replayableResolved.set(k, {
            turnId: reqTurnId,
            decision: b.decision,
            ...(b.reason !== undefined ? { reason: b.reason } : {}),
            ...(meta.allowSessionAs ? { allowSessionAs: meta.allowSessionAs } : {}),
            ...(meta.secret ? { secret: true } : {}),
            ...(b.by === 'runtime_cancelled' ? { cancelled: true } : {}),
            fingerprint: meta.fingerprint,
            fromLog: true,
          });
        }
      }
      if (b.t === 'input.admitted' && b.input) {
        records.set(b.inputId, b.input);
        this.notePerson(b.input);
        if (b.disposition === 'observe_only') {
          this.observedInputs.set(b.inputId, b.input);
          this.addContext(b.input, e.seq);
        }
      } else if (b.t === 'turn.started' || b.t === 'turn.adopted') {
        const ids = new Set(b.inputIds);
        // What a turn kept is the newest part of what was pending: everything up to the
        // newest entry it was handed was taken (handed, or left out as older).
        const entries = [...this.pendingCtx];
        let last = -1;
        entries.forEach(([, p], i) => {
          if (ids.has(p.handId)) last = i;
        });
        for (const [id, p] of entries.slice(0, last + 1)) {
          this.pendingCtx.delete(id);
          this.markHanded(id);
          if (ids.has(p.handId)) this.flagSeen(p.input);
        }
        if (last >= 0 || b.inputIds.some((id) => id.startsWith('ctxo_'))) this.ctxDropped = 0;
        for (const id of b.inputIds) {
          const r = records.get(id);
          if (r && isWatched(r)) this.flagSeen(r);
        }
      }
    }
  }

  // ---- turns --------------------------------------------------------------

  private takeBatch(typing = false): Queued[] {
    const head = this.queue.shift();
    if (!head) return [];
    const batch = [head];
    // A terminal parses a slash command as a single prompt, also when it came from plain text.
    const command = this.typesAhead() ? paneCommand : isNativeCommand;
    const key = command(head.input) ? null : batchKey(head.input);
    if (key !== null) {
      // Consecutive only: never let a later input jump ahead of someone else's.
      while (this.queue[0] && !queueHeld(this.queue[0]) && !(typing && this.queue[0].input.waitForTurn) && !command(this.queue[0].input) && batchKey(this.queue[0].input) === key) batch.push(this.queue.shift()!);
    }
    return this.withdrawRevokedReviews(batch);
  }

  private withdrawRevokedReviews(batch: Queued[]): Queued[] {
    const withdrawn = batch.filter((q) => this.revokedReview(q.input));
    if (!withdrawn.length) return batch;
    this.emit({ body: { t: 'input.cancelled', inputIds: withdrawn.map((q) => q.input.inputId), reason: 'withdrawn' } });
    return batch.filter((q) => !withdrawn.includes(q));
  }

  /** The caps the lane goes by from now on, told to `onCaps`. */
  private async probeCaps(adapter: HarnessAdapter): Promise<void> {
    const p = await adapter.probe();
    this.caps = p.caps;
    this.capsAssumed = p.assumed === true;
    this.o.onCaps?.(this.caps, adapter.id, this.capsAssumed, p.version);
  }

  private importGeneration?: number;
  private async ensureSession(run: RunSpec, opts?: { eager?: boolean }): Promise<HarnessSession> {
    const adapter = this.o.harnessFor ? this.o.harnessFor(run.harness, run) : this.o.harness;
    if (this.session && adapter !== this.adapter) {
      // Closing a proxy alone leaves its terminal process running. Do this inside
      // the lane, after the previous turn and before handing over any input.
      if (this.o.beforeReplace) await this.o.beforeReplace(this.adapter.id);
      // The turn names another harness (or the same one in a new process: its model changed, PL-4): end this binding, the next one opens below.
      const old = this.session;
      this.unsubItemDiff?.();
      this.unsubItemDiff = undefined;
      this.session = undefined;
      this.sessionOpenedProfile = undefined;
      this.replayableResolved.clear();
      const same = adapter.id === this.adapter.id;
      this.emit({ level: 'detail', body: { t: 'notice', code: 'runtime_restart', message: same ? `reopening harness ${adapter.id} on the same session: its model or effort changed` : `switching harness ${this.adapter.id} → ${adapter.id}` } });
      await old.close(same ? `reopening harness ${adapter.id}` : `switching to harness ${adapter.id}`).catch(() => undefined);
    }
    if (this.session && this.capsAssumed) {
      // Stand-in caps (`probe`'s `assumed`): asked again each turn until the harness can say.
      await this.probeCaps(adapter);
    }
    if (this.session) return this.session;
    if (this.o.requireEagerOpen && !opts?.eager) {
      throw new Error('worker_replaced: isolated worker exited; re-attest before running queued input');
    }
    if (!this.caps || adapter !== this.adapter || this.capsAssumed) await this.probeCaps(adapter);
    this.adapter = adapter;
    const resume = this.o.resumeFor ? this.o.resumeFor(adapter.id) : this.o.resume;
    let activeAdapter = adapter;
    let activeRun = run;
    let gen = ++this.generation;
    const openNum = ++this.sessionOpens;
    if (activeAdapter.adopts !== true || openNum > 1) this.replayableResolved.clear();
    const mcp = typeof this.o.mcp === 'function' ? this.o.mcp({ sessionKey: this.sessionKey, generation: gen, harnessId: activeAdapter.id }) : this.o.mcp;
    let s: HarnessSession;
    try {
      if (resume && this.o.importHistoryFor?.(adapter.id)) this.importGeneration = gen;
      s = await activeAdapter.open({
        sessionKey: this.sessionKey,
        generation: gen,
        cwd: this.o.cwd ?? process.cwd(),
        run: activeRun,
        ...(resume !== undefined ? { resume } : {}),
        ...(gen === this.importGeneration ? { importHistory: true } : {}),
        ...(mcp ? { mcp } : {}),
        ...(this.o.harnessOptions ? { options: this.o.harnessOptions } : {}),
      });
    } catch (err) {
      const fallback = !this.hasOpened && this.o.onOpenFallback ? await this.o.onOpenFallback(err, activeRun) : undefined;
      if (!fallback) throw err;
      const prevAdapter = this.adapter;
      const prevCaps = this.caps;
      const prevCapsAssumed = this.capsAssumed;
      try {
        const nextAdapter = this.o.harnessFor ? this.o.harnessFor(fallback.run.harness, fallback.run) : this.o.harness;
        await this.probeCaps(nextAdapter);
        this.adapter = nextAdapter;
        const nextGen = ++this.generation;
        const nextResume = this.o.resumeFor ? this.o.resumeFor(nextAdapter.id) : this.o.resume;
        const nextMcp = typeof this.o.mcp === 'function' ? this.o.mcp({ sessionKey: this.sessionKey, generation: nextGen, harnessId: nextAdapter.id }) : this.o.mcp;
        s = await nextAdapter.open({
          sessionKey: this.sessionKey,
          generation: nextGen,
          cwd: this.o.cwd ?? process.cwd(),
          run: fallback.run,
          ...(nextResume !== undefined ? { resume: nextResume } : {}),
          ...(nextMcp ? { mcp: nextMcp } : {}),
          ...(this.o.harnessOptions ? { options: this.o.harnessOptions } : {}),
        });
        gen = nextGen;
        activeAdapter = nextAdapter;
        activeRun = fallback.run;
        this.lastRun = activeRun;
      } catch (fallbackErr) {
        this.adapter = prevAdapter;
        this.caps = prevCaps;
        this.capsAssumed = prevCapsAssumed;
        fallback.onFailed?.(fallbackErr);
        throw fallbackErr;
      }
      fallback.onSucceeded?.();
    }
    this.session = s;
    this.hasOpened = true;
    this.sessionOpenedProfile = activeRun.profile;
    this.paneOpenRun = this.o.observable ? activeRun : undefined;
    this.unsubItemDiff?.();
    this.unsubItemDiff =
      this.o.onItemDiff && typeof s.onItemDiff === 'function'
        ? s.onItemDiff((diff) => {
            try {
              this.o.onItemDiff?.(this.sessionKey, diff);
            } catch {
              // never disrupt lane on item diff side-store failure
            }
          })
        : undefined;
    const by = this.queue[0]?.input?.origin?.principal?.id;
    try {
      this.o.onOpened?.({ session: s, adapter: activeAdapter, run: activeRun, ...(by ? { by } : {}) });
    } catch {
      // never fail a session open on an info hook
    }
    this.adoptionBarrier?.resolve();
    let resolveBarrier!: () => void;
    const barrierPromise = new Promise<void>((r) => {
      resolveBarrier = r;
    });
    this.adoptionBarrier = { gen, promise: barrierPromise, resolve: resolveBarrier };
    void this.consume(s, gen, () => {
      if (this.adoptionBarrier?.gen === gen) this.adoptionBarrier = undefined;
      resolveBarrier();
    });
    return s;
  }

  /**
   * A turn left open by an earlier host that no harness adopted: withdraw every open request
   * belonging to it (`decision: null, by: 'runtime_cancelled', reason`) BEFORE `turn.completed`,
   * settle the turn `ambiguous`, and reject its unconsumed inputs (`host_restarted`, no route:
   * the turn's card, finalized as ambiguous, already tells the sender).
   */
  private settleDangling(reason: string = HOST_RESTARTED): void {
    const d = this.dangling;
    if (!d) return;
    this.dangling = undefined;
    this.replayableResolved.clear();
    clearTimeout(this.confirmTimer);
    this.confirmTimer = undefined;
    this.withdrawPending(
      reason,
      (_id, p, meta) => {
        const tid = p?.turnId ?? meta?.turnId;
        return tid === undefined || tid === d.turnId;
      },
      d.turnId,
    );
    this.emit({
      turnId: d.turnId,
      body: { t: 'turn.completed', turnId: d.turnId, status: 'ambiguous', error: { code: 'host_restarted', retryable: false, message: 'turn was running when the previous host stopped' } },
    });
    const left = this.unsettledInputs(d.turnId, d.inputIds);
    if (left.length) this.emit({ body: { t: 'input.rejected', inputIds: left, reason: HOST_RESTARTED } });
  }

  private scheduleUnconfirmedWithdrawal(ms: number): void {
    clearTimeout(this.confirmTimer);
    this.confirmTimer = setTimeout(() => {
      this.confirmTimer = undefined;
      void this.serial(async () => {
        if (!this.closed && !this.detached) this.withdrawUnconfirmed(HOST_RESTARTED);
      }).catch(() => undefined);
    }, ms);
    this.confirmTimer.unref?.();
  }

  private withdrawUnconfirmed(reason: string): string[] {
    return this.withdrawPending(reason, (_id, p) => p === undefined || p.confirmed === false);
  }

  private withdrawPending(
    reason: string,
    predicate: (requestId: string, p: PendingRequest | undefined, meta?: { openedAt: number; turnId?: string }) => boolean,
    fallbackTurnId?: string,
    deferUntilCommit = false,
  ): string[] {
    const snap = this.o.hub.snapshot(this.sessionKey);
    const out: string[] = [];
    const seen = new Set<string>();
    const now = Date.now();
    const forget = (id: string, turnId: string | undefined, p?: PendingRequest) => {
      const remove = () => {
        if (p) this.dropPending(id, p);
        this.resolvedIds.add(id);
        this.resolvedByTurn.add(turnReqKey(turnId, id));
        this.replayableResolved.delete(turnReqKey(turnId, id));
        this.expiredByRequest.delete(id);
        this.nonExpiredResolvedIds.add(id);
      };
      if (deferUntilCommit) this.o.hub.afterCommit(remove);
      else remove();
    };
    for (const [id, p] of [...this.requests]) {
      seen.add(id);
      const meta = snap.pendingMeta?.[id];
      if (!predicate(id, p, meta)) continue;
      const turnId = p.turnId ?? meta?.turnId ?? fallbackTurnId;
      forget(id, turnId, p);
      out.push(id);
      this.emit({
        ...(turnId !== undefined ? { turnId } : {}),
        audience: p.audience,
        body: { t: 'request.resolved', requestId: id, decision: null, by: 'runtime_cancelled', reason },
      });
      this.notifySettledWaitState(deferUntilCommit ? { ...p } : p, 'withdrawn', now, reason);
    }
    for (const req of snap.pendingRequests) {
      if (seen.has(req.requestId)) continue;
      const meta = snap.pendingMeta?.[req.requestId];
      if (!predicate(req.requestId, undefined, meta)) continue;
      const turnId = meta?.turnId ?? fallbackTurnId;
      forget(req.requestId, turnId);
      seen.add(req.requestId);
      out.push(req.requestId);
      const audience = req.resolver ? audienceFor(req.resolver, 'approval') : 'approval';
      this.emit({
        ...(turnId !== undefined ? { turnId } : {}),
        audience,
        body: { t: 'request.resolved', requestId: req.requestId, decision: null, by: 'runtime_cancelled', reason },
      });
      if (this.o.onRequestWaitState) {
        const openedAt = meta?.openedAt ?? now;
        try {
          this.o.onRequestWaitState({
            sessionKey: this.sessionKey,
            ...(turnId !== undefined ? { turnId } : {}),
            turnKey: requestTurnKey(turnId, openedAt),
            requestId: req.requestId,
            kind: req.kind,
            title: req.title,
            state: 'withdrawn',
            openedAt,
            waitingSince: openedAt,
            riskLevel: classifyRequestRisk(req),
            reminderStage: 0,
            remindedAt: [],
            settledAt: now,
            settledReason: reason,
            updated: true,
          });
        } catch {
          // Never let a state-observer error break lane execution.
        }
      }
    }
    if (!deferUntilCommit && out.length && !this.closed) this.refreshState();
    return out;
  }

  /**
   * Before settling a turn left open by an earlier host, open the harness and let
   * the events it queued on open (a `turn.adopted`) run first: they are behind this
   * task in the chain. Returns true when the pump was deferred.
   */
  private async awaitAdoption(): Promise<boolean> {
    if (!this.dangling || this.adoptionChecked) return false;
    this.adoptionChecked = true;
    try {
      await this.ensureSession(this.lastRun ?? (await this.policy.plan({ sessionKey: this.sessionKey, inputs: [] })));
    } catch {
      return false; // the turn's own start reports the failure
    }
    const barrier = this.adoptionBarrier?.promise;
    const wake = () => setTimeout(() => void this.serial(() => this.pump()).catch(() => undefined), 0);
    if (barrier) void barrier.then(wake, wake);
    else wake();
    return true;
  }

  /** Start the next turn if idle. Loops past batches whose start fails. */
  private async pump(): Promise<void> {
    if (this.closed) this.rejectQueue();
    if (!this.turn && this.queue.length && !this.closed && (await this.awaitAdoption())) return;
    if (!this.turn && this.queue.length && !this.closed) this.settleDangling();
    // U20: the next turn waits for the checked answer of the last one to settle (bounded by the gate).
    if (!this.turn && this.queue.length && !this.closed && this.checkedPending !== undefined) {
      const turnId = this.checkedPending;
      this.checkedPending = undefined;
      await this.o.settleGate?.(turnId).catch(() => undefined);
    }
    // Held for the terminal's next idle signal (`agent_blocked`): the queue does not move until then.
    // A message typed in while the last turn ran is not settled yet (IN-11): the next waits for it.
    while (!this.turn && this.queue.length && !this.closed && !this.blockedHold && (!this.ahead || this.ahead.late)) {
      if (queueHeld(this.queue[0]!)) return;
      const batch = this.takeBatch();
      if (!batch.length) continue;
      const inputs = batch.map((q) => q.input);
      const t: ActiveTurn = {
        turnId: this.newId('turn'),
        inputs,
        attempts: new Map(batch.map((q) => [q.input.inputId, q.attempts])),
        owner: principalId(inputs[0]!) ?? null,
        replyRoute: inputs[0]!.replyRoute,
        run: undefined,
        starting: true,
        interruptRequested: false,
        deliveries: [],
        consumed: new Set(),
        foreignConsumed: false,
        context: [],
      };
      // Context recorded since the previous turn goes first: the model reads it before what it is asked.
      // A harness command reads none: it stays pending for the next turn.
      const ctx = isNativeCommand(inputs[0]!) ? { records: [], taken: [] } : this.takeContext(t.turnId, t.replyRoute);
      t.context = ctx.records;
      this.turn = t;
      this.clearReplayableForTurn(undefined);
      this.track(t.turnId, inputs, ctx.records);
      try {
        const run = await this.policy.plan({ sessionKey: this.sessionKey, inputs, ...(this.lastRun ? { previous: this.lastRun } : {}) });
        // The away gate (docs/design/host-executor §9.3): the harness this turn would run on takes
        // no turn now (its machine is not connected): the batch goes back to the head of the queue
        // as it was, never opened, started or rejected; the queue starts again when it is ready.
        const av = this.availabilityOf(this.o.harnessFor ? this.o.harnessFor(run.harness, run) : this.o.harness);
        if (av && av.state() === 'away') {
          this.turn = undefined;
          this.queue.unshift(...batch);
          this.waitWhileAway(av);
          break;
        }
        // Past the gate: a restored queue's "told before" belongs to an away period that is over.
        this.awayToldBefore = false;
        t.run = run;
        t.harnessProfile = run.profile;
        this.lastRun = run;
        const s = await this.ensureSession(run);
        const effectiveRun = this.lastRun ?? run;
        t.run = effectiveRun;
        t.harnessProfile = effectiveRun.profile;
        const checkpoint = this.o.checkpoint?.begin(t.turnId, effectiveRun.harness);
        if (checkpoint) await checkpoint.catch(() => {});
        if (this.closed) {
          this.o.checkpoint?.finish(t.turnId, true);
          this.turn = undefined;
          if (!this.preserveQueue) {
            this.queue.unshift(...batch);
            this.rejectQueue();
          }
          break;
        }
        // A transfer or owner answer can land during plan/open while lane.take
        // is still queued behind us. Never start a revoked review. Re-plan any
        // other inputs together, preserving their order and pending context.
        const remaining = this.withdrawRevokedReviews(batch);
        if (remaining.length !== batch.length) {
          this.o.checkpoint?.finish(t.turnId, true);
          this.turn = undefined;
          this.queue.unshift(...remaining);
          continue;
        }
        const handed = [...ctx.records, ...inputs];
        if (this.adapter.dispatch === 'durable' && s.prepareTurn) {
          this.dispatchDurably(s, t, handed, effectiveRun);
        } else {
          this.logTurnStarted(t, handed, effectiveRun);
        }
        this.commitContext(ctx, inputs);
        await s.startTurn(t.turnId, handed, effectiveRun);
        if (this.detached) break;
        t.starting = false;
        if (t.interruptRequested) await s.interrupt(t.turnId);
      } catch (err) {
        if (t.logged) {
          // Detached while `startTurn` was in flight: leave the open turn intact in the log for the next host to adopt or settle.
          if (this.detached) {
            t.starting = false;
            break;
          }
          // The turn is already open in the log before `startTurn`: settle `failed, retryable: true`
          // only on an explicit synchronous pre-send refusal (`preSend: true`); all other transport
          // or async errors settle `ambiguous, retryable: false` so dispatched inputs are never rerun.
          if (this.turn === t) {
            t.starting = false;
            const preSend = err !== null && typeof err === 'object' && (err as { preSend?: unknown }).preSend === true;
            this.endTurn(
              t,
              preSend
                ? { t: 'turn.completed', turnId: t.turnId, status: 'failed', error: { code: 'start_failed', retryable: true, message: errMsg(err) } }
                : { t: 'turn.completed', turnId: t.turnId, status: 'ambiguous', error: { code: 'start_failed', retryable: false, message: errMsg(err) } },
              undefined,
              this.generation,
            );
          }
          continue;
        }
        this.turn = undefined;
        // Closed/detached with preserveQueue before turn.started committed (e.g. policy.plan or ensureSession rejected during stop): keep batch in snapshot.queued.
        this.o.checkpoint?.finish(t.turnId, true);
        if (this.closed && this.preserveQueue) break;
        // No turn.started, so no card: the reply route lets renderers tell the sender (one batch, one route).
        this.emit({
          body: { t: 'input.rejected', inputIds: inputs.map((i) => i.inputId), reason: `start_failed: ${errMsg(err)}`, ...(t.replyRoute ? { replyRoute: t.replyRoute } : {}) },
        });
      }
    }
    if (!this.turn) this.refreshState();
    this.notifyIdle();
  }

  /**
   * Commit `turn.started` (including handed context IDs so `rebuildContext` knows what was handed)
   * before invoking `session.startTurn(...)`, closing the pre-`startTurn` crash window.
   */
  private logTurnStarted(t: ActiveTurn, handed: InputRecord[], run: RunSpec): void {
    const checked = this.checkedField(t, t.replyRoute);
    this.emit({
      turnId: t.turnId,
      body: { t: 'turn.started', turnId: t.turnId, inputIds: handed.map((i) => i.inputId), replyRoute: t.replyRoute, initiator: 'host', run: shownRun(run), ...(t.owner !== null ? { owner: t.owner } : {}), ...checked },
    });
    this.refreshState();
    t.logged = true;
    if (this.o.thinkingHeadline !== null) {
      this.emit({ turnId: t.turnId, durability: 'ephemeral', body: { t: 'headline', text: this.o.thinkingHeadline ?? 'Thinking…' } });
    }
  }

  /**
   * Durable dispatch (`HarnessAdapter.dispatch: 'durable'`, docs/design/host-executor §6.2): the
   * lane writes the turn's `turn.started` and the session records the dispatch (`prepareTurn`) in
   * one log transaction, then does what handling a harness's `turn.started` does (owner, U20
   * `checked`, state, headline). A throw rolls both back: the turn never started.
   */
  private dispatchDurably(s: HarnessSession, t: ActiveTurn, handed: InputRecord[], run: RunSpec): void {
    const checked = this.checkedField(t, t.replyRoute);
    this.o.hub.batch(() => {
      this.emit({
        turnId: t.turnId,
        body: { t: 'turn.started', turnId: t.turnId, inputIds: handed.map((i) => i.inputId), replyRoute: t.replyRoute, initiator: 'host', run: shownRun(run), ...(t.owner !== null ? { owner: t.owner } : {}), ...checked },
      });
      s.prepareTurn!(t.turnId, handed, run);
      this.refreshState();
    });
    t.logged = true;
    if (this.o.thinkingHeadline !== null) {
      this.emit({ turnId: t.turnId, durability: 'ephemeral', body: { t: 'headline', text: this.o.thinkingHeadline ?? 'Thinking…' } });
    }
  }

  /**
   * The queue waits for an away harness (`HarnessAdapter.availabilityOf`): inputs queued longer than
   * `expireAfterMs` are rejected `executor_away_expired` (with their reply route, IN-1); once in an
   * away period, not before its `noticeAt`, one `executor_away` notice is recorded, carrying the
   * reply route of the input at the head (the sender is told once); the lane looks again when the
   * harness is ready, the next input expires or the notice is due. Also while a turn runs on the
   * away harness (`enqueue`): the inputs queued behind it get the same notice and deadline.
   */
  private waitWhileAway(av: HarnessAvailability): void {
    if (this.awaitingAvail?.av !== av) {
      this.stopWaitingAway();
      const off = av.on((state) => {
        // Back: the queue moves; behind a turn in a terminal that takes input while it works (IN-11), its head is typed in now.
        if (state === 'ready') void this.serial(() => (this.turn ? this.typeAheadQueued() : this.pump())).catch(() => undefined);
      });
      this.awaitingAvail = { av, off };
    }
    clearTimeout(this.expiryTimer);
    this.expiryTimer = undefined;
    const now = Date.now();
    let wake = Infinity;
    const ttl = av.expireAfterMs;
    if (ttl !== undefined) {
      const expired = this.queue.filter((q) => (q.at ?? now) + ttl <= now);
      if (expired.length) {
        this.queue = this.queue.filter((q) => !expired.includes(q));
        for (const g of byRoute(expired.map((q) => q.input))) {
          this.emit({ body: { t: 'input.rejected', inputIds: g.ids, reason: `${AWAY_EXPIRED}: ${av.awayNotice()}`, ...(g.route ? { replyRoute: g.route } : {}) } });
        }
      }
      wake = Math.min(wake, ...this.queue.map((q) => (q.at ?? now) + ttl));
    }
    const head = this.queue[0];
    const since = av.since() ?? 0;
    if (this.awayToldBefore && this.awayNoticed === undefined) this.awayNoticed = since;
    this.awayToldBefore = false;
    if (head && this.awayNoticed !== since) {
      // A machine expected back soon (the host just started, or is stopping) is not reported offline yet.
      const due = av.noticeAt?.() ?? 0;
      if (due <= now) {
        this.awayNoticed = since;
        this.emit({ level: 'detail', body: { t: 'notice', code: 'executor_away', message: av.awayNotice(), ...(head.input.replyRoute ? { replyRoute: head.input.replyRoute } : {}) } });
      } else wake = Math.min(wake, due);
    }
    if (Number.isFinite(wake)) {
      this.expiryTimer = setTimeout(() => void this.serial(() => this.recheckAway()).catch(() => undefined), Math.min(Math.max(0, wake - now) + 1, 2 ** 31 - 1));
      this.expiryTimer.unref?.();
    }
  }

  /** A deadline of `waitWhileAway` passed: with a turn running the queue cannot move, so only look again. */
  private async recheckAway(): Promise<void> {
    if (this.closed) return;
    if (!this.turn) return this.pump();
    const av = this.awaitingAvail?.av;
    if (av && av.state() === 'away' && this.queue.length) this.waitWhileAway(av);
  }

  private stopWaitingAway(): void {
    this.awaitingAvail?.off();
    this.awaitingAvail = undefined;
    clearTimeout(this.expiryTimer);
    this.expiryTimer = undefined;
  }

  /** The adapter the queue would run on decides, as the next host's gateway does (`snapshot.harness`). */
  private keepsQueue(): boolean {
    return this.adapter.keepsQueue === true;
  }

  /**
   * Rebuild the queue an earlier host left in the log (`HarnessAdapter.keepsQueue`, docs/design/
   * host-executor §9.4): every input the snapshot shows queued (admitted, never started, consumed,
   * rejected or cancelled), except the inputs of the turn the log shows open (that turn settles
   * them), from the record its first admission carries, in admission order, ahead of anything
   * queued since. Its attempt count is the number of its re-admissions (`input.admitted` queued,
   * IN-2), so an input that was already requeued is not run a third time; its age counts from its
   * first admission. An id whose record the log lacks is rejected `host_restarted` (IN-1). Once
   * per lane; then the queue runs (or waits while the harness is away).
   */
  restoreQueued(): Promise<string[]> {
    return this.serial(async () => {
      if (this.restored || this.closed) return [];
      this.restored = true;
      const snap = this.o.hub.snapshot(this.sessionKey);
      const held = new Set([
        ...this.queue.map((q) => q.input.inputId),
        ...(this.turn?.inputs.map((i) => i.inputId) ?? []),
        ...(this.turn?.adopted ?? []),
        ...(snap.turn?.inputIds ?? []),
      ]);
      const uncertain = snap.steering ?? [];
      if (uncertain.length) this.emit({ body: { t: 'input.rejected', inputIds: uncertain, reason: 'steer_unconfirmed' } });
      const ids = snap.queued.filter((id) => !held.has(id) && !uncertain.includes(id));
      if (!ids.length) return [];
      const first = new Map<string, { input?: InputRecord; at: number; seq: number; admissions: number }>();
      let told = false;
      const log = this.o.hub.log;
      if (this.fastHydrated && log.inputMeta && log.readBySeqs && log.laneContext) {
        const metaMap = log.inputMeta(this.sessionKey, ids);
        const recordSeqs: number[] = [];
        for (const id of ids) {
          const m = metaMap.get(id);
          if (m && m.queueRecordSeq !== null) recordSeqs.push(m.queueRecordSeq);
        }
        const bySeq = new Map(log.readBySeqs(this.sessionKey, recordSeqs).map((e) => [e.seq, e]));
        for (const id of ids) {
          const m = metaMap.get(id);
          if (!m || m.queueFirstSeq === null || m.queueAdmissions <= 0) continue;
          const ev = m.queueRecordSeq !== null ? bySeq.get(m.queueRecordSeq) : undefined;
          const input = ev?.body.t === 'input.admitted' ? ev.body.input : undefined;
          first.set(id, { ...(input ? { input } : {}), at: m.queueFirstTs ?? 0, seq: m.queueFirstSeq, admissions: m.queueAdmissions });
        }
        told = log.laneContext(this.sessionKey).awayToldBefore;
      } else {
        const want = new Set(ids);
        for (const e of log.read(this.sessionKey, 0)) {
          const b = e.body;
          if (b.t === 'notice' && b.code === 'executor_away') told = true;
          else if (b.t === 'turn.started' || b.t === 'turn.adopted') told = false;
          if (b.t !== 'input.admitted' || !want.has(b.inputId) || (b.disposition !== 'queued' && b.disposition !== 'new_turn')) continue;
          const f = first.get(b.inputId);
          if (!f) first.set(b.inputId, { ...(b.input ? { input: b.input } : {}), at: e.ts, seq: e.seq, admissions: 1 });
          else {
            if (!b.edited) f.admissions++;
            if ((!f.input || b.edited) && b.input) f.input = b.input;
          }
        }
      }
      const restored: Queued[] = [];
      const lost: string[] = [];
      const withdrawn: string[] = [];
      // In order of first admission: the snapshot lists a requeued input after the inputs queued behind
      // it (its re-admission comes later), where the previous lane had put it back at the head.
      const order = (id: string) => first.get(id)?.seq ?? Number.MAX_SAFE_INTEGER;
      const controls = snap.queueControl;
      const pauses = new Set(controls?.paused);
      const deadlines = new Map(controls?.editing.map(row => [row.inputId, row.until]));
      for (const id of controls ? ids : [...ids].sort((a, b) => order(a) - order(b))) {
        const f = first.get(id);
        const until = deadlines.get(id);
        if (f?.input && this.revokedReview(f.input)) withdrawn.push(id);
        else if (f?.input) restored.push({ input: f.input, attempts: f.admissions - 1, at: f.at, ...(pauses.has(id) ? { paused: true } : {}),
          ...(until && until > Date.now() ? { edit: { until } } : {}) });
        else lost.push(id);
      }
      if (withdrawn.length) this.emit({ body: { t: 'input.cancelled', inputIds: withdrawn, reason: 'withdrawn' } });
      if (lost.length) this.emit({ body: { t: 'input.rejected', inputIds: lost, reason: HOST_RESTARTED } });
      // The previous host told the senders already: no second notice for the same outage.
      this.awayToldBefore = told;
      this.queue.unshift(...restored);
      this.scheduleEdits();
      // Skip pumping while `dangling` is still pending adoption: `turn.adopted` keeps restored items
      // queued behind the live turn, while `settleLeftover()` pumps them if the turn is not adopted.
      if (restored.length && !this.dangling) await this.pump();
      return restored.map((q) => q.input.inputId);
    });
  }

  private notifyIdle(): void {
    if (this.turn || this.queue.length) return;
    for (const w of this.idleWaiters.splice(0)) w();
  }

  // ---- harness events -----------------------------------------------------

  private async consume(s: HarnessSession, gen: number, onDrained: () => void): Promise<void> {
    let drained = false;
    let closedOnEvent = false;
    const markDrained = () => {
      if (drained) return;
      drained = true;
      onDrained();
    };
    const yieldBudgetMs = this.o.consumeYieldBudgetMs ?? CONSUME_YIELD_BUDGET_MS;
    try {
      const iter = s.events[Symbol.asyncIterator]();
      while (true) {
        let step: IteratorResult<HarnessEvent>;
        if (!drained) {
          const nextP = iter.next();
          let settled = false;
          void nextP.then(
            () => {
              settled = true;
            },
            () => {
              settled = true;
            },
          );
          // Keep this 0ms timer ref'd: during daemon startup Step 6 (before LocalServer/modules
          // listen in Step 9), an unref'd timer allows Node.js to exit cleanly with 0 ref'd handles
          // while `Lane.open()` is still awaiting `adoptionBarrier`. Always cleared in `finally`.
          const timer = setTimeout(() => {
            if (!settled) markDrained();
          }, 0);
          try {
            step = await nextP;
          } finally {
            clearTimeout(timer);
          }
          if (step.done) {
            markDrained();
            break;
          }
        } else {
          step = await iter.next();
          if (step.done) break;
        }
        const e = step.value;
        this.o.hub.beginSlice();
        if (gen !== this.generation || this.detached) {
          if (this.detached) break;
          const staleY = this.o.hub.maybeYield(yieldBudgetMs);
          if (staleY) await staleY;
          continue; // late event from an older binding
        }
        try {
          this.o.onHarnessEvent?.(e);
          // Re-checked when it runs: a switch to another harness may have started a new generation meanwhile.
          await this.serial(async () => {
            if (gen !== this.generation) return;
            const tail = this.handleEvent(e, gen);
            if (s.finalEvent !== e) return tail;
            // Retire the binding in the same serial step as its notice. The next pull
            // still acknowledges the event, but may come after another command.
            if (tail) await tail;
            if (!this.detached) closedOnEvent = await this.onHarnessClosed(s, gen);
          });
        } catch (err) {
          // One bad event (a throwing hook, a failed log write) must not end the stream: record it and go on.
          await this.serial(async () => {
            this.emit({ ...(e.turnId ? { turnId: e.turnId } : {}), level: 'detail', body: { t: 'notice', code: 'other', message: `handling harness event ${e.body.t} failed: ${errMsg(err)}` } });
          }).catch(() => undefined);
        }
        if (!this.closed && !this.detached) {
          const y = this.o.hub.maybeYield(yieldBudgetMs);
          if (y) await y;
        }
      }
    } catch (err) {
      markDrained();
      if (this.detached) return;
      await this.serial(async () => {
        this.emit({ level: 'detail', body: { t: 'notice', code: 'runtime_restart', message: `harness stream failed: ${errMsg(err)}` } });
      }).catch(() => undefined);
      // The lane gives up on this session: close it rather than leave it running unowned.
      await s.close('harness stream failed').catch(() => undefined);
    } finally {
      markDrained();
    }
    if (this.detached) return; // the turn keeps running natively; the next host adopts it
    const closed = closedOnEvent || await this.serial(() => this.onHarnessClosed(s, gen)).catch((err) => {
      // If `lane.close()` already ran and the caller tore down the underlying log while a
      // macrotask yield was in flight, do not surface a post-close unhandled rejection.
      if (this.closed) return false;
      throw err;
    });
    if (closed) this.o.onHarnessClosed?.();
  }

  private async onHarnessClosed(s: HarnessSession, gen: number): Promise<boolean> {
    if (this.session !== s || gen !== this.generation) return false;
    this.unsubItemDiff?.();
    this.unsubItemDiff = undefined;
    this.session = undefined;
    this.sessionOpenedProfile = undefined;
    this.replayableResolved.clear();
    clearTimeout(this.confirmTimer);
    this.confirmTimer = undefined;
    // A message typed in while a turn ran, not settled: its outcome is not known, never typed again.
    if (this.ahead) this.settleAhead({ t: 'turn.completed', turnId: this.ahead.id, status: 'ambiguous', error: { code: 'harness_closed', retryable: false } });
    const t = this.turn;
    if (t && !t.starting) {
      // The harness died mid-turn: outcome unknown, never auto-retried.
      await this.finishTurn(t, { t: 'turn.completed', turnId: t.turnId, status: 'ambiguous', error: { code: 'harness_closed', retryable: false } }, undefined, gen);
    }
    if (!this.detached && this.requests.size > 0) {
      const reason = this.closed ? this.withdrawReason : 'harness_closed';
      const now = Date.now();
      for (const [id, p] of [...this.requests]) {
        this.dropPending(id, p);
        this.resolvedIds.add(id);
        this.resolvedByTurn.add(turnReqKey(p.turnId, id));
        this.expiredByRequest.delete(id);
        this.nonExpiredResolvedIds.add(id);
        this.emit({
          ...(p.turnId !== undefined ? { turnId: p.turnId } : {}),
          audience: p.audience,
          body: { t: 'request.resolved', requestId: id, decision: null, by: 'runtime_cancelled', reason },
        });
        this.notifySettledWaitState(p, 'withdrawn', now, reason);
      }
      if (!this.closed) this.refreshState();
    }
    return true;
  }

  /**
   * An event that carries `src` (its adapter's cursor, docs/design/host-executor §6.3): the rows
   * its handling writes up to its first wait (its own row, and for a `turn.completed` the requests
   * it cancels and the inputs it rejects or requeues) commit as one transaction, all or none, so
   * the cursor in its row never says more or less than what was applied. Without `src`, as before.
   */
  private handleEvent(e: HarnessEvent, gen: number): void | Promise<void> {
    // Some observed terminal starts omit the empty list. Normalize only the
    // event shape, leaving owner and reply route untouched.
    if (e.body.t === 'turn.started' && e.body.inputIds === undefined &&
        (e.body.initiator === 'foreign' || e.body.initiator === 'harness')) {
      e = { ...e, body: { ...e.body, inputIds: [] } };
    }
    if (e.src === undefined) return this.onHarnessEvent(e, gen);
    let tail: void | Promise<void> = undefined;
    this.o.hub.batch(() => {
      tail = this.onHarnessEvent(e, gen);
    });
    return tail;
  }

  /** Handles one harness event; the part before a returned promise is synchronous (`handleEvent`). */
  private onHarnessEvent(e: HarnessEvent, gen: number): void | Promise<void> {
    const b = e.body;
    const t = this.turn;
    // A binding without a declaration before anything was read: the log, read when first needed, has it.
    // A single, explicit native import is history. Keep it out of live control, delivery and
    // completion hooks, including when an owner sends a first prompt while the process is loading.
    if (gen === this.importGeneration && e.turnId?.startsWith('o:acp:')) {
      if (b.t === 'turn.started') this.noteInputless(b);
      if (b.t === 'item.completed' && b.item.type === 'user_message') this.typedInput(e, b.item);
      if (b.t === 'turn.started' || b.t === 'turn.completed' || b.t === 'item.completed' || b.t === 'text.snapshot' || b.t === 'plan.updated') this.emitHarness(e, gen);
      return;
    }
    if (b.t === 'session.bound' && (b.observe !== undefined || this.observeDecl !== undefined)) {
      this.foldBound(gen, b.observe);
      // Bound again (its executor restarted or reconnected, or the host did) while a turn runs: what waited
      // for the terminal meanwhile is typed in now, where it takes input while it works (IN-11).
      if (this.turn && this.queue.length && this.typesAhead()) void this.serial(() => this.typeAheadQueued()).catch(() => undefined);
    }
    // A message typed in while a turn ran there (IN-11): its events are settled apart from that turn's.
    const of = 'turnId' in b && typeof b.turnId === 'string' ? b.turnId : e.turnId;
    if (this.ahead && of === this.ahead.id) return this.onAheadEvent(e, gen);
    // The terminal is back at its input (a request answered, the agent idle): a message held from it may be typed again.
    if ((b.t === 'request.resolved' || (b.t === 'session.state' && b.state === 'idle')) && this.aheadHeld) {
      this.aheadHeld = false;
      if (this.turn && this.queue.length) void this.serial(() => this.typeAheadQueued()).catch(() => undefined);
    }
    switch (b.t) {
      case 'live.handoff':
        return this.onHandoff(e, b, gen);
      case 'live.ended':
        if (this.endedLives.has(b.liveId)) return; // the lane already recorded it as it closed
        if (this.live?.liveId === b.liveId) this.live = undefined;
        this.emitHarness(e, gen);
        // Delegations of that live no turn took will never get one now.
        this.rejectHandoffs([...this.handoffs].filter(([, r]) => r.channelContext.liveId === b.liveId).map(([id]) => id), 'live_ended');
        this.o.onLiveEnded?.(b.liveId, b.reason);
        return;
      case 'turn.started': {
        this.clearReplayableForTurn(undefined);
        this.noteInputless(b);
        // A turn the lane did not start (a delegation, the agent going on by itself, one typed in its terminal) holds the queue (IN-10).
        if (b.initiator === 'harness' || b.initiator === 'foreign') {
          // Another turn the agent runs by itself: an earlier one whose end was not seen is over.
          if (t?.unstarted && t.turnId !== b.turnId && !t.inputs.length) this.letGo(t);
          if (!this.turn) return this.onUnstartedTurn(e, b, b.initiator, gen);
        }
        const ours = t && t.turnId === b.turnId;
        if (ours && t.logged) return;
        const owned = ours && b.owner === undefined && t.owner !== null ? { ...b, owner: t.owner } : b;
        // U20: checked is decided here, as the turn starts (a turn not ours: by its own reply route).
        const body = { ...owned, ...this.checkedField(ours ? t : undefined, ours ? t.replyRoute : b.replyRoute) };
        this.emitHarness(e, gen, { body });
        this.refreshState();
        if (ours && this.o.thinkingHeadline !== null) {
          this.emit({ turnId: b.turnId, durability: 'ephemeral', body: { t: 'headline', text: this.o.thinkingHeadline ?? 'Thinking…' } });
        }
        return;
      }
      case 'turn.adopted': {
        // A turn still running natively from an earlier host; the lane owns it from here on.
        const d = this.dangling?.turnId === b.turnId ? this.dangling : undefined;
        if (d) this.dangling = undefined;
        if (!t) {
          this.turn = this.adoptedTurn(b.turnId, b.inputIds, d, b.run);
          this.track(b.turnId, []);
        }
        const at = this.turn && this.turn.turnId === b.turnId ? this.turn : undefined;
        this.emitHarness(e, gen, { body: { ...b, ...this.checkedField(at, at?.replyRoute ?? null) } });
        this.refreshState();
        return;
      }
      case 'input.consumed':
        // A late receipt (including one for a restored input) is final, just as in
        // the durable snapshot. Do not let the next pump deliver that id again.
        if (this.queue.length) this.queue = this.queue.filter(q => !b.inputIds.includes(q.input.inputId));
        if (t && t.turnId === b.turnId) {
          for (const id of b.inputIds) {
            if (t.promotions?.get(id) === 'pending') {
              t.promotions.set(id, 'confirmed');
              const record = t.inputs.find((entry) => entry.inputId === id)!;
              this.emit({ turnId: t.turnId, body: { t: 'input.admitted', inputId: id, disposition: 'steer', promoted: true, ...pid(record), input: record } });
              this.addSteerRoute(t, record);
            }
            if (t.context.some((c) => c.inputId === id)) continue; // context: consumed or not, nothing to reconcile
            if (this.stoppedHandoffs.has(id)) continue; // a stopped delegation is context too
            if (t.inputs.some((i) => i.inputId === id) || t.adopted?.has(id)) t.consumed.add(id);
            else t.foreignConsumed = true;
          }
          if (t.consumed.size > 0 && t.run?.profile) {
            this.lastVerifiedProfile = t.run.profile;
            if (this.session && this.caps?.switchProfileMidSession !== false) {
              this.sessionOpenedProfile = t.run.profile;
            }
          }
        }
        this.emitHarness(e, gen);
        return;
      case 'request.opened':
        return this.openRequest(e, b, gen);
      case 'request.resolved': {
        const p = this.requests.get(b.requestId);
        if (p && e.turnId !== undefined && p.turnId !== undefined && e.turnId !== p.turnId) return; // stale turn cannot close a newer turn's reused requestId
        const reqTurnId = e.turnId ?? p?.turnId ?? this.turn?.turnId;
        const k = turnReqKey(reqTurnId, b.requestId);
        if (!p && this.isResolvedInTurn(reqTurnId, b.requestId)) return; // we already answered it in this turn (first wins)
        if (p) this.dropPending(b.requestId, p);
        // Secret question answers must never enter the durable log or external streams, even if resolved harness-side.
        const secret = p?.body.questions?.some((q) => q.secret) ? true : undefined;
        const decision = secret && b.decision?.kind === 'answer' ? null : b.decision;
        this.resolvedIds.add(b.requestId);
        this.resolvedByTurn.add(k);
        this.replayableResolved.delete(k);
        let by = b.by;
        if (typeof b.by === 'object') {
          const cleanWhere = sanitizeWhere(b.by.where) ?? (b.by.kind === 'harness' && Boolean(this.observeDecl) ? 'terminal' : undefined);
          if (cleanWhere !== b.by.where) {
            const { where: _w, ...rest } = b.by;
            by = cleanWhere !== undefined ? { ...rest, where: cleanWhere } : rest;
          }
        }
        const reason =
          b.reason === undefined && this.closed && !this.detached && decision === null && by === 'runtime_cancelled'
            ? this.withdrawReason
            : b.reason;
        if (reason === 'expired_parked' || reason === 'expired_unparkable') {
          this.expiredByRequest.set(b.requestId, {
            turnId: reqTurnId,
            resumeHint: buildResumeHint(this.sessionKey, p?.body.title, reason === 'expired_unparkable'),
            expiredAt: e.ts,
          });
          this.nonExpiredResolvedIds.delete(b.requestId);
        } else {
          this.expiredByRequest.delete(b.requestId);
          this.nonExpiredResolvedIds.add(b.requestId);
        }
        const body =
          by === b.by && decision === b.decision && reason === b.reason
            ? b
            : { ...b, decision, by, ...(reason !== undefined ? { reason } : {}) };
        this.emitHarness(e, gen, { ...(p ? { audience: p.audience } : {}), ...(body === b ? {} : { body }) });
        if (p) {
          const settledState: RequestWaitState =
            reason === 'expired_parked' || reason === 'expired_unparkable'
              ? 'expired_parked'
              : typeof by === 'object' && by.kind === 'default'
                ? 'default_assumed'
                : by === 'runtime_cancelled'
                  ? 'withdrawn'
                  : 'answered';
          this.notifySettledWaitState(p, settledState, e.ts, reason, undefined, { by, decisionKind: decision?.kind });
        }
        this.refreshState();
        return;
      }
      case 'turn.completed': {
        this.clearReplayableForTurn(b.turnId);
        const danglingPark = this.dangling?.turnId === b.turnId ? this.dangling.parkReason : undefined;
        if (this.dangling?.turnId === b.turnId) this.dangling = undefined;
        if (t && t.turnId === b.turnId && t.checked && !refusedBeforeTyping(t, b)) this.checkedPending = t.turnId;
        if (t && t.turnId === b.turnId) {
          this.endTurn(t, b, e, gen);
          return this.pump();
        }
        if (danglingPark && !b.error) {
          const end = stoppedEnd(b, 'host');
          this.emitHarness(e, gen, {
            body: { ...b, error: { code: danglingPark.code, retryable: false, message: danglingPark.message }, ...(end ? { end } : {}) },
          });
        } else {
          this.emitHarness(e, gen);
        }
        return;
      }
      case 'session.state':
        // The lane derives state from the turn lifecycle; harness states only add 'stalled'/'error'.
        if (b.state === 'stalled' || b.state === 'error') {
          this.state = b.state;
          this.emitHarness(e, gen);
        }
        // The terminal that refused an input is ready again: the held queue moves (not written: the lane's state says idle).
        if (b.state === 'idle' && this.blockedHold && !this.turn) {
          this.releaseHold();
          return this.pump();
        }
        // The agent is idle while a turn it ran by itself looks open (its end not seen yet, IN-10): that
        // turn holds the queue no longer. Its `turn.completed`, if it comes, is recorded as any turn's not ours.
        if (b.state === 'idle' && t?.unstarted && !t.inputs.length) {
          this.letGo(t);
          return this.pump();
        }
        return;
      case 'launch.material': {
        // What the owner's launch material gave this launch (PL-12): written by the process that launched; checked again here, whoever sent it (unknown state or source: dropped).
        const r = checkLaunchRecord(b);
        if (r) this.emitHarness({ ...e, body: r }, gen);
        return;
      }
      case 'session.compacted': {
        // Durable typed compaction boundary (HC-10): checked field by field with bounded summary text.
        const r = checkCompactedBody(b);
        if (r) this.emitHarness({ ...e, level: 'primary', audience: 'status', durability: 'durable', body: r }, gen);
        return;
      }
      case 'item.completed':
        if (b.item.type === 'user_message') this.typedInput(e, b.item);
        this.emitHarness(e, gen);
        return;
      case 'session.placed':
      case 'config.changed':
      case 'session.archived':
      case 'session.titled':
      case 'session.role':
      case 'session.started':
        // The daemon's own records of where it placed the session (PL-6), of a run-config change (PL-4), of putting it away (PL-11), of renaming it (SI-2), and of start metadata (SI-3): an adapter never writes them.
        return;
      default:
        this.emitHarness(e, gen);
    }
  }

  /** A `live.handoff`: the voice side delegated (decision 11). */
  private async onHandoff(e: HarnessEvent, b: BodyOf<'live.handoff'>, gen: number): Promise<void> {
    const t = this.turn;
    // The voice side delegated (decision 11): one input from the far side, no principal.
    const live = this.live?.liveId === b.liveId ? this.live : undefined;
    // Who spoke it, when the channel can tell (decision 11 amendment); otherwise unknown.
    const speaker = live && this.o.liveSpeaker ? await this.o.liveSpeaker({ liveId: b.liveId, atMs: e.ts }).catch(() => undefined) : undefined;
    const record: InputRecord = {
      inputId: b.inputId,
      origin: {
        kind: speaker?.kind ?? 'human',
        principal: speaker?.principal ?? null,
        evidence: speaker?.evidence ?? 'none',
        via: live ? routeKey(live.route) : `live:${b.liveId}`,
        adapter: live?.route.channel ?? 'live',
      },
      content: [{ type: 'transcript', text: b.text, startMs: 0, endMs: 0, stable: true }],
      replyRoute: live?.controlRoute ?? null,
      channelContext: {
        live: true,
        liveId: b.liveId,
        conversationKind: 'meeting',
        ...(live ? { liveTitle: live.title } : {}),
        ...(speaker?.displayName ? { senderName: speaker.displayName } : {}),
      },
    };
    // The same loop checkpoint as `input` (IN-8). The harness has started (or merged) the
    // delegation already: a stopped one is recorded as context like any stopped input, and
    // the turn that carries it is interrupted (here, or when the harness starts it).
    const trip = this.guard?.check(record, { delegation: true });
    if (trip) {
      if (trip.wouldLimit) {
        this.observedLoopGuard(record, trip);
      } else {
        this.stoppedHandoffs.add(b.inputId);
        for (const k of this.stoppedHandoffs) {
          if (this.stoppedHandoffs.size <= 64) break;
          this.stoppedHandoffs.delete(k);
        }
        this.guarded(record, trip);
        this.emitHarness(e, gen);
        if (t) await this.interruptStopped(t.turnId, [b.inputId]);
        return;
      }
    }
    this.emit({ body: { t: 'input.admitted', inputId: b.inputId, disposition: t ? 'steer' : 'new_turn', input: record } });
    this.emitHarness(e, gen);
    if (t) {
      // The harness folded it into the running turn: that turn's profile now follows all its inputs.
      t.inputs.push(record);
      await this.replanForDelegation(t, b.liveId);
    } else {
      this.handoffs.set(b.inputId, record);
      const evicted: string[] = [];
      for (const k of this.handoffs.keys()) {
        if (this.handoffs.size <= MAX_HANDOFFS) break;
        this.handoffs.delete(k);
        evicted.push(k);
      }
      this.rejectHandoffs(evicted, 'handoff_overflow');
    }
    return;
  }

  /** A turn still running from an earlier host, as the log left it (`d`), that the lane holds from here on. */
  private adoptedTurn(turnId: string, inputIds: string[], d: Dangling | undefined, run?: RunSpec): ActiveTurn {
    return {
      turnId,
      inputs: [],
      adopted: new Set(inputIds),
      attempts: new Map(),
      owner: d?.owner ?? null,
      replyRoute: d?.replyRoute ?? null,
      run: run ?? d?.run,
      starting: false,
      interruptRequested: false,
      deliveries: d ? [...d.deliveries] : [],
      consumed: new Set(),
      foreignConsumed: false,
      context: [],
      // U20: what the log said when the turn started survives the restart (replay keeps it).
      ...(d?.checked !== undefined ? { checked: d.checked } : {}),
      ...(d?.parkReason !== undefined ? { parkReason: d.parkReason } : {}),
    };
  }

  private noteInputless(b: BodyOf<'turn.started'>): void {
    if ((b.initiator !== 'foreign' && b.initiator !== 'harness') || b.inputIds.length) return;
    this.inputless.add(b.turnId);
    for (const k of this.inputless) {
      if (this.inputless.size <= 256) break;
      this.inputless.delete(k);
    }
  }

  /**
   * HX-13 (decision 68): a prompt the session took that no input of the lane's carried (typed in its
   * terminal, or a message another agent wrote there) is the input it is: `input.admitted` under the
   * item's id, its words and its media blocks (`ItemSummary.content`) as content, taken by its turn
   * (`input.consumed`), written before the item. A person at the terminal is a `human` origin the
   * host cannot name (`principal: null`, `evidence: "none"`, adapter `terminal`); another agent's
   * message an `agent` one whose chain is unknown (`cause.basis: "none"`). The `user_message` of a
   * turn the lane gave inputs to is their typed form, and stays only that.
   */
  private typedInput(e: HarnessEvent, item: BodyOf<'item.completed'>['item']): void {
    const turnId = e.turnId;
    if (e.parentItemId !== undefined || turnId === undefined || !this.inputless.has(turnId) || this.isKnownInput(item.itemId)) return;
    const media = mediaBlocks(item.content);
    const text = item.inputSummary ?? (media.length ? '' : item.title);
    if (!text && !media.length) return;
    const from = item.from;
    const name = from?.name?.trim() || from?.nativeId?.trim();
    const input: InputRecord = {
      inputId: item.itemId,
      origin: { kind: from ? 'agent' : 'human', principal: null, evidence: 'none', via: `terminal:${this.sessionKey}`, adapter: 'terminal' },
      content: [...(text ? [{ type: 'text' as const, text }] : []), ...media],
      replyRoute: null,
      ...(from ? { cause: { peer: name || 'agent', basis: 'none' as const } } : {}),
      channelContext: {
        ...(from?.name ? { senderName: from.name } : {}),
        ...(from?.nativeId ? { senderNativeId: from.nativeId } : {}),
      },
    };
    this.known.add(input.inputId);
    this.emit({ ts: e.ts, turnId, body: { t: 'input.admitted', inputId: input.inputId, disposition: 'new_turn', input } });
    this.emit({ ts: e.ts, turnId, body: { t: 'input.consumed', inputIds: [input.inputId], turnId } });
  }

  /**
   * A `turn.started` the lane did not start, with no turn of the lane's running (IN-10): the harness
   * began it itself (`harness`: for a delegation, or the agent going on by itself) or a person typed it
   * in the agent's terminal (`foreign`). The lane runs it like its own: the queue waits for it (inputs
   * sent meanwhile are `queued`), tools and provenance see it, its requests end with it. No reply
   * route: the voice speaks a delegation's answer, the terminal shows the rest.
   */
  private async onUnstartedTurn(e: HarnessEvent, b: BodyOf<'turn.started'>, initiator: 'harness' | 'foreign', gen: number): Promise<void> {
    const inputs = b.inputIds.map((id) => this.handoffs.get(id)).filter((r): r is InputRecord => !!r);
    for (const id of b.inputIds) this.handoffs.delete(id);
    const liveId = inputs.find((i) => i.channelContext.live === true)?.channelContext.liveId;
    const live = typeof liveId === 'string' ? this.liveTurn(liveId) : undefined;
    // Decision 11 amendment: planned from its own inputs like a text turn (the speaker's identity), not
    // inherited from the thread's last turn. A turn typed in the terminal is not the lane's to plan: it
    // runs as its terminal says, and the log records no run for it.
    const run = initiator === 'harness' ? await this.planDelegated(inputs) : undefined;
    // The turn holds the queue from here: a hold for the agent's idle signal gives way to it (its end moves the queue).
    this.releaseHold();
    this.turn = {
      turnId: b.turnId,
      inputs,
      attempts: new Map(),
      owner: null,
      replyRoute: null,
      run,
      unstarted: initiator,
      ...(b.run ? { harnessProfile: b.run.profile } : {}),
      ...(live ? { live } : {}),
      starting: false,
      interruptRequested: false,
      deliveries: [],
      consumed: new Set(inputs.map((i) => i.inputId)),
      foreignConsumed: false,
      context: [],
    };
    this.track(b.turnId, inputs);
    // Only attribute the log row. The inputless turn keeps its ordinary
    // policy, null active owner and null reply route.
    const proof = agyContinuations.get(e);
    agyContinuations.delete(e);
    const owner = proof && proof.sessionKey === this.sessionKey && proof.gen === gen && this.generation === gen &&
      initiator === 'harness' && !b.inputIds.length && b.owner === undefined && !this.queue.length && !this.ahead
      ? this.o.agyContinuationOwner?.(proof) : undefined;
    // The log records the run the lane planned; the harness's own (what it began under) is in the notice below when it differs.
    this.emitHarness(e, gen, { body: { ...b, ...(owner ? { owner } : {}), ...(run ? { run } : {}), ...this.checkedField(this.turn, null) } });
    this.refreshState();
    this.probeUnstarted(this.turn);
    if (initiator === 'foreign') return;
    const stopped = b.inputIds.filter((id) => this.stoppedHandoffs.has(id));
    if (stopped.length) await this.interruptStopped(b.turnId, stopped);
    else await this.checkDelegatedProfile(this.turn, b.run?.profile);
  }

  /**
   * A turn the agent runs by itself stops holding the queue (IN-10): the session said it is idle, or
   * (an observed session) its end was not seen for `blockedRetryMs`. The lane no longer counts it as
   * running; its `turn.completed`, if it comes, is recorded as a turn not the lane's.
   */
  private letGo(t: ActiveTurn): void {
    if (this.turn !== t) return;
    this.aheadHeld = false;
    this.stopProbe();
    if (t.parkTimer) {
      clearTimeout(t.parkTimer);
      t.parkTimer = undefined;
    }
    this.turn = undefined;
    this.refreshState();
  }

  /**
   * An observed session's turn the agent runs by itself (IN-10): if its end is not seen within
   * `blockedRetryMs` while inputs wait, the queue tries again: the executor types nothing into an
   * agent that is not ready (`agent_blocked`, the turn `not_started`), so a lost end never holds the
   * queue for good. A headless harness's own turn has its end reported by the harness: no probe.
   */
  private probeUnstarted(t: ActiveTurn): void {
    this.stopProbe();
    if (!this.observeDeclaration() || t.inputs.length) return;
    const timer = setTimeout(
      () =>
        void this.serial(async () => {
          if (this.closed || this.turn !== t) return;
          if (!this.queue.length) return this.probeUnstarted(t);
          this.letGo(t);
          await this.pump();
        }).catch(() => undefined),
      this.o.blockedRetryMs ?? BLOCKED_RETRY_MS,
    );
    timer.unref?.();
    this.unstartedProbe = timer;
  }

  private stopProbe(): void {
    clearTimeout(this.unstartedProbe);
    this.unstartedProbe = undefined;
  }

  private async finishTurn(t: ActiveTurn, b: BodyOf<'turn.completed'>, e: HarnessEvent | undefined, gen: number): Promise<void> {
    if (b.status === 'completed' && t.run?.profile) {
      this.lastVerifiedProfile = t.run.profile;
      if (this.session && this.caps?.switchProfileMidSession !== false) {
        this.sessionOpenedProfile = t.run.profile;
      }
    }
    this.endTurn(t, b, e, gen);
    await this.pump();
  }

  /**
   * Hold the queue for the terminal's next idle signal, or a turn the agent runs by itself (IN-10);
   * with neither, the queue tries again after `blockedRetryMs`, and holds again if refused again.
   */
  private holdForIdle(reason: string): void {
    this.releaseHold();
    const timer = setTimeout(() => void this.serial(() => this.blockedRetry()).catch(() => undefined), this.o.blockedRetryMs ?? BLOCKED_RETRY_MS);
    timer.unref?.();
    this.blockedHold = { timer, reason };
  }

  private releaseHold(): void {
    if (!this.blockedHold) return;
    clearTimeout(this.blockedHold.timer);
    this.blockedHold = undefined;
  }

  /** No idle signal came: the queue tries again (nothing is typed into an agent that is not ready). */
  private async blockedRetry(): Promise<void> {
    if (!this.blockedHold || this.closed) return;
    this.releaseHold();
    if (!this.turn) await this.pump();
  }

  /** The synchronous part of ending a turn: every row it writes, then the queue is ready for `pump`. */
  private endTurn(t: ActiveTurn, b: BodyOf<'turn.completed'>, e: HarnessEvent | undefined, gen: number): void {
    this.clearReplayableForTurn(t.turnId);
    // The turn a held message was to be typed into is over: the queue moves as for any turn's end (IN-11).
    if (this.turn === t) this.aheadHeld = false;
    if (t.parkTimer) {
      clearTimeout(t.parkTimer);
      t.parkTimer = undefined;
    }
    const cancelReason = this.closed ? this.withdrawReason : b.error?.code === 'harness_closed' ? 'harness_closed' : undefined;
    const settledNow = Date.now();
    for (const [id, p] of [...this.requests]) {
      if (p.turnId !== t.turnId) continue;
      this.dropPending(id, p);
      this.resolvedIds.add(id);
      this.resolvedByTurn.add(turnReqKey(t.turnId, id));
      this.expiredByRequest.delete(id);
      this.nonExpiredResolvedIds.add(id);
      this.emit({
        turnId: t.turnId,
        audience: p.audience,
        body: { t: 'request.resolved', requestId: id, decision: null, by: 'runtime_cancelled', ...(cancelReason ? { reason: cancelReason } : {}) },
      });
      this.notifySettledWaitState(p, 'withdrawn', settledNow, cancelReason ?? 'turn_completed');
    }
    if (this.turn === t) this.stopProbe();
    // Refused before anything was typed (observe-only §5.3; `agent_blocked`, retryable): the turn never
    // began, so it is not a failed reply (IN-10). It ends `not_started`; its inputs are queued again,
    // with no attempt counted, and wait for the agent to be free, for as long as the session lives.
    const notStarted = refusedBeforeTyping(t, b);
    // admitted ≠ consumed: consuming inputs we never gave this turn means the harness merged on its own.
    const status = notStarted ? 'not_started' : b.status === 'completed' && t.foreignConsumed ? 'ambiguous' : b.status;
    const error = t.parkReason
      ? { code: t.parkReason.code, retryable: false, message: t.parkReason.message }
      : b.error;
    const end = notStarted ? undefined : stoppedEnd(b, t.parkReason ? 'host' : t.stopBy);
    const body: BodyOf<'turn.completed'> = { ...b, status, ...(error !== undefined ? { error } : {}) };
    if (end) body.end = end;
    else delete body.end;
    if (e) this.emitHarness(e, gen, { body });
    else this.emit({ turnId: t.turnId, body });
    // A turn that never began is no turn of the session's to report (its inputs run in a later one).
    this.o.checkpoint?.finish(t.turnId, status === 'not_started');
    if (status !== 'not_started') this.o.onTurnCompleted?.(t.turnId, status, t.checked === true);

    const unconsumed = t.inputs.filter((i) => !t.consumed.has(i.inputId));
    // A turn the idle deadline ended (HC-8) ran its own inputs; follow-ups it never started go on
    // as the next turn instead of being rejected with it.
    const retry =
      status === 'completed' || (status === 'failed' && (b.error?.retryable === true || b.error?.code === STALL_REQUEUE_CODE));
    const limit = this.o.requeueLimit ?? 1;
    const requeue: Queued[] = [];
    const rejected: string[] = [];
    // Refused after our text was pasted (`agent_blocked`, not retryable: it may be in the agent's input
    // box): never typed again; the sender hears why, on its route.
    const blockedOut: InputRecord[] = [];
    const now = Date.now();
    for (const i of unconsumed) {
      const attempts = t.attempts.get(i.inputId) ?? 0;
      const promotion = t.promotions?.get(i.inputId);
      // HC-8: the boundary adapter has withdrawn these before use, or will adopt them without
      // writing again. A transport timeout alone never grants a second attempt.
      const withdrawn = promotion === 'confirmed' && this.caps?.steer === 'tool_boundary' && status === 'failed'
        && (b.error?.code === STALL_REQUEUE_CODE || b.error?.code === 'first_byte_timeout');
      if (promotion && !withdrawn) rejected.push(i.inputId);
      else if (notStarted) requeue.push({ input: i, attempts, at: now });
      else if (status === 'failed' && b.error?.code === AGENT_BLOCKED) blockedOut.push(i);
      else if (retry && attempts < limit) requeue.push({ input: i, attempts: attempts + 1, at: now });
      else rejected.push(i.inputId);
    }
    for (const g of byRoute(blockedOut)) this.emit({ body: { t: 'input.rejected', inputIds: g.ids, reason: `${AGENT_BLOCKED}: ${b.error?.message ?? 'the terminal was not ready'}`, ...(g.route ? { replyRoute: g.route } : {}) } });
    if (notStarted && requeue.length && !this.closed) this.holdForIdle(b.error?.message ?? 'the terminal was not ready');
    // Adopted from an earlier host: no records to requeue, and an earlier process may already have
    // recorded some consumed, so the log (not this process's `consumed`) says which are still open.
    if (t.adopted?.size) {
      const open = [...t.adopted].filter((id) => !t.consumed.has(id));
      const mine = new Set(t.inputs.map((i) => i.inputId)); // steered in by this process: settled above
      rejected.push(...this.unsettledInputs(t.turnId, open).filter((id) => !mine.has(id)));
    }
    if (rejected.length) {
      const reason = status === 'completed' || status === 'failed' ? 'not_consumed' : status;
      this.emit({ body: { t: 'input.rejected', inputIds: rejected, reason } });
    }
    for (const { input } of requeue) {
      const queuedWhy = input.waitForTurn ? 'asked' : notStarted ? 'blocked' : undefined;
      this.emit({ body: { t: 'input.admitted', inputId: input.inputId, disposition: 'queued', ...pid(input), input, ...(queuedWhy ? { queuedWhy } : {}) } });
    }
    if (!this.preserveQueue) this.queue.unshift(...requeue);

    this.turn = undefined;
    if (!this.queue.length) this.refreshState();
  }

  // ---- requests -----------------------------------------------------------

  // Gateway wrappers (including InstanceHarness for placed sessions) forward dispatch
  // but keep placeOf on their inner adapter. Missing inventory cannot prove the kind.
  private screenQuestionMigrationReason(): string | undefined {
    let adapter: HarnessAdapter | undefined = this.adapter;
    const seen = new Set<HarnessAdapter>();
    try {
      while (adapter && !seen.has(adapter)) {
        if (adapter.placeOf) {
          const migration = adapter.screenQuestionMigration;
          if (!migration?.kind || adapter.placeOf(this.sessionKey)?.kind !== migration.kind) return;
          return migration.reason;
        }
        seen.add(adapter);
        adapter = (adapter as { inner?: HarnessAdapter }).inner;
      }
    } catch {
      // Placement lookup must never prevent the new question from opening.
    }
  }

  // The legacy log has no call/index, so never use this comparison between two v2s.
  private supersededQuestions(e: HarnessEvent, live: PendingRequest): { ids: Set<string>; reason: string } | undefined {
    const b = live.body;
    const base = /^(m:(?:[a-z2-7]{8}|[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}):question:)v2:[a-f0-9]{16}$/.exec(b.requestId)?.[1];
    if (!base || this.closed || this.detached || !e.turnId?.trim() || live.turnId !== e.turnId || live.riskLevel !== 'low' ||
        e.durability !== 'durable' || e.itemId !== undefined || e.parentItemId !== undefined ||
        !live.confirmed || !live.screen || live.inTerminal || live.resolver.kind !== 'human' || live.passUp ||
        !this.isDurableBinding() || this.observeDeclaration()?.input !== 'pane') return;
    // Exact questionCard shape, excluding even matching secrets, defaults, proxy approvals and menus.
    const options = b.questions?.[0]?.options;
    if (!b.title.trim() || (options && (!options.length || options.some(o => !o.label.trim()))) ||
        !isDeepStrictEqual(b, {
          t: 'request.opened', requestId: b.requestId, kind: 'question', title: b.title, risk: {},
          questions: [{ id: 'answer', text: b.title, ...(options ? { options: options.map(({ label }) => ({ label })) } : {}) }],
          allowedDecisions: ['answer'], allowAlways: false, defaultDeny: false,
        })) return;
    const snap = this.o.hub.snapshot(this.sessionKey);
    if ([this.turn, this.dangling, snap.turn].some(t => t && t.turnId !== e.turnId) ||
        snap.pendingMeta?.[b.requestId] || !snap.pendingRequests.some(r => r.requestId.startsWith(base))) return;
    const reason = this.screenQuestionMigrationReason();
    if (!reason) return;
    const log = this.o.hub.log;
    if (!log.transaction || !log.lookupRequest || !log.openSessionRequests ||
        log.lookupRequest({ sessionKey: this.sessionKey, requestId: b.requestId })) return;
    // IN-11 delivery turns can leave no foreground turn on remount. The index keeps
    // the first start across adoptions and a terminal status even if an id is reused.
    const turn = log.turnStatus?.(this.sessionKey, e.turnId);
    if (!turn || turn.turnId !== e.turnId || turn.status !== null || turn.openedSeq <= 0) return;
    const start = log.read(this.sessionKey, turn.openedSeq - 1, 1)[0];
    if (start?.seq !== turn.openedSeq || start.durability !== 'durable' || start.harness !== this.adapter.id ||
        start.turnId !== e.turnId || (start.body.t !== 'turn.started' && start.body.t !== 'turn.adopted') ||
        start.body.turnId !== e.turnId) return;
    // A snapshot has just one entry per request id, even if two turns claim it.
    const open = new Map<string, number>();
    for (const row of log.openSessionRequests(this.sessionKey)) {
      open.set(row.requestId, !open.has(row.requestId) && row.turnId === e.turnId ? row.seq : 0);
    }
    const ids = new Set<string>();
    for (const old of snap.pendingRequests) {
      const { requestId, resolver, riskLevel, ...body } = old;
      if (!requestId.startsWith(base) || !/^[a-f0-9]{16}$/.test(requestId.slice(base.length))) continue;
      const meta = snap.pendingMeta?.[requestId];
      const p = this.requests.get(requestId);
      if (meta?.turnId !== e.turnId || meta.itemId !== undefined || meta.escalatedAt !== undefined ||
          resolver?.kind !== 'human' || (riskLevel !== undefined && riskLevel !== 'low') ||
          (p && (p.turnId !== e.turnId || !p.screen || p.inTerminal || p.resolver.kind !== 'human' || p.passUp || p.appointmentId)) ||
          !isDeepStrictEqual({ ...body, requestId: b.requestId }, b)) continue;
      // pendingMeta can infer a missing turn from the active one. Require the explicit
      // issuer turn on the retained open, and skip compacted or already settled rows.
      const record = log.lookupRequest({ sessionKey: this.sessionKey, turnKey: e.turnId, requestId });
      if (record?.state !== 'open' || record.secret || record.turnKey !== e.turnId || record.resolvedSeq !== null ||
          record.openedSeq <= turn.openedSeq || record.latestSeq !== record.openedSeq || record.openedSeq !== open.get(requestId) ||
          log.lookupRequest({ sessionKey: this.sessionKey, requestId, resolvedOnly: true })) continue;
      const opened = log.read(this.sessionKey, record.openedSeq - 1, 1)[0];
      if (opened?.seq !== record.openedSeq || opened.durability !== 'durable' || opened.ts !== meta.openedAt ||
          opened.turnId !== e.turnId || opened.harness !== this.adapter.id || opened.itemId !== undefined ||
          opened.parentItemId !== undefined || opened.body.t !== 'request.opened' || opened.body.resolver?.kind !== 'human' ||
          !isDeepStrictEqual(opened.body, old)) continue;
      ids.add(requestId);
    }
    return ids.size ? { ids, reason } : undefined;
  }

  private async openRequest(e: HarnessEvent, b: BodyOf<'request.opened'>, gen: number): Promise<void> {
    const path = this.answerPath(b);
    const reqTurnId = e.turnId ?? this.turn?.turnId;
    const fp = fingerprintOf(b, e.itemId);
    if (e.confirmOnly) {
      // A terminal proof can race a manual answer or withdrawal. It carries no authority
      // to replay a decision, replace an entry, or create one (including on a reused id).
      const p = this.requests.get(b.requestId);
      if (!p || p.confirmed !== false || !p.screen || p.inTerminal || !this.isDurableBinding() ||
          (p.resolver.kind !== 'human' && p.resolver.kind !== 'host') ||
          b.kind !== 'question' || !e.turnId || p.turnId !== e.turnId ||
          this.replayableResolved.has(turnReqKey(e.turnId, b.requestId)) ||
          !sameRequestFingerprint(fingerprintOf(p.body, p.itemId), fp)) return;
    }
    const key = turnReqKey(reqTurnId, b.requestId);
    // Replay a logged decision ONLY for the very same request of the same adopting turn/process
    // after a crash between committing `request.resolved` and delivering `respond` (RQ-1, RS-7).
    // Never replay for another turn, another harness process, or a different request reusing the id.
    const already = this.replayableResolved.get(key);
    const canReplay =
      already !== undefined &&
      this.adapter.adopts === true &&
      sameRequestFingerprint(already.fingerprint, fp) &&
      (already.fromLog
        ? this.sessionOpens === 1 &&
          (reqTurnId === undefined
            ? !this.turn
            : (this.turn?.turnId === reqTurnId && this.turn.adopted !== undefined) || this.dangling?.turnId === reqTurnId)
        : this.turn?.turnId === reqTurnId);
    if (canReplay) {
      if (already.replayedGen === gen) return;
      already.replayedGen = gen;
      // Replayed as `settle` delivered it: nothing is pressed for a request answered in its terminal only, nor
      // for a cancelled pane card (its keys would land in a person's terminal); everything else as on any session.
      if (path.inTerminal || (path.screen && already.cancelled === true)) return;
      // Mid-expiry SIGKILL safety (RQ-7, RS-7): NEVER replay `{ kind: 'deny' }` on an expired-parked request.
      // Instead mark `parkReason` and interrupt the turn cleanly so the model never sees a fake refusal.
      if (already.reason === 'expired_parked' || already.reason === 'expired_unparkable') {
        const resumeHint =
          this.expiredByRequest.get(b.requestId)?.resumeHint ??
          buildResumeHint(this.sessionKey, b.title, already.reason === 'expired_unparkable');
        if (reqTurnId !== undefined) {
          if (this.turn?.turnId === reqTurnId) {
            this.turn.parkReason = { code: 'request_expired_parked', message: resumeHint };
          } else if (this.dangling?.turnId === reqTurnId) {
            this.dangling.parkReason = { code: 'request_expired_parked', message: resumeHint };
          }
        }
        const s = this.session;
        if (s) {
          if (reqTurnId !== undefined && this.harnessStops()) {
            await this.interruptForPark(s, reqTurnId, gen);
          } else if (!this.isDurableBinding()) {
            await s.close('request_expired_parked').catch(() => undefined);
          }
        }
        return;
      }
      const toHarness: Decision =
        already.decision === null
          ? { kind: 'deny', message: 'request already cancelled or secret answer unavailable after restart' }
          : already.decision.kind === 'allow_session' && already.allowSessionAs === 'allow_once'
            ? { kind: 'allow_once' }
            : already.decision;
      const s = this.session;
      if (s) {
        try {
          await s.respond(b.requestId, toHarness);
        } catch (err) {
          this.emit({ ...(e.turnId ? { turnId: e.turnId } : {}), level: 'detail', body: { t: 'notice', code: 'other', message: `respond replay failed: ${errMsg(err)}` } });
        }
      }
      return;
    }
    if (already) this.replayableResolved.delete(key);
    // A live reconnect can re-offer the same request after respond already succeeded.
    // Only a matching, unconfirmed replay above may send the decision again.
    if (!already && reqTurnId !== undefined && this.isResolvedInTurn(reqTurnId, b.requestId)) return;
    // Harnesses replay pending requests after a reconnect or restart adoption: confirm hydrated
    // entries without duplicating `request.opened` and arm remaining milestones from `waitingSince`.
    const existing = this.requests.get(b.requestId);
    if (existing) {
      if (existing.confirmed === false) {
        const sameHydrated = existing.turnId === reqTurnId && sameRequestFingerprint(fingerprintOf(existing.body, existing.itemId), fp);
        if (!sameHydrated) {
          // A different request reused the id while an unconfirmed hydrated entry was still waiting:
          // withdraw the stale entry and open the new request normally.
          this.dropPending(b.requestId, existing);
          this.resolvedIds.add(b.requestId);
          this.resolvedByTurn.add(turnReqKey(existing.turnId, b.requestId));
          this.expiredByRequest.delete(b.requestId);
          this.nonExpiredResolvedIds.add(b.requestId);
          this.emit({
            ...(existing.turnId !== undefined ? { turnId: existing.turnId } : {}),
            audience: existing.audience,
            body: { t: 'request.resolved', requestId: b.requestId, decision: null, by: 'runtime_cancelled', reason: HOST_RESTARTED },
          });
          this.notifySettledWaitState(existing, 'withdrawn', Date.now(), HOST_RESTARTED);
        } else {
          existing.confirmed = true;
          if (e.itemId !== undefined) existing.itemId = e.itemId;
          existing.waitPolicy = this.resolveWaitPolicy(existing.body, this.context(existing.turnId), existing.resolver);
          // Refresh persisted wait state from RequestWaitStore if available.
          const init = this.o.initialWaitState?.({
            sessionKey: this.sessionKey,
            ...(existing.turnId !== undefined ? { turnId: existing.turnId } : {}),
            turnKey: requestTurnKey(existing.turnId, existing.openedAt),
            requestId: b.requestId,
          });
          if (init) {
            if (init.waitingSince !== undefined) existing.waitingSince = init.waitingSince;
            if (init.reminderStage !== undefined) existing.reminderStage = Math.max(0, Math.floor(init.reminderStage));
            if (init.remindedAt !== undefined) existing.remindedAt = [...init.remindedAt];
            if (init.state !== undefined) existing.waitState = init.state;
            if (!existing.inTerminal) {
              if (init.expiresAt !== undefined) existing.expiresAt = init.expiresAt;
              if (init.defaultAt !== undefined) existing.defaultAt = init.defaultAt;
            }
          }
          if (
            ![...this.requests.values()].some((r) => r.confirmed === false) &&
            !this.o.hub.snapshot(this.sessionKey).pendingRequests.some((r) => !this.requests.has(r.requestId))
          ) {
            clearTimeout(this.confirmTimer);
            this.confirmTimer = undefined;
          }
          if (existing.resolver.kind === 'auto') {
            await this.settle(b.requestId, existing.resolver.decision, { kind: 'auto' });
            return;
          }
          if (existing.resolver.kind === 'agent') {
            // Deterministic restart rule (RQ-8, RS-7): pass up any previously `pending_agent` request
            // immediately to `human` so no agent delegation is ever stranded across SIGKILL.
            const ctx = this.context(existing.turnId ?? e.turnId);
            const now = Date.now();
            const passUp: RequestPassUp = {
              by: existing.resolver.sessionKey,
              at: now,
              reason: HOST_RESTARTED,
              note: 'Host restarted while appointed agent review was pending.',
            };
            const next = await this.resolveEscalatedFromAgent(
              existing.body,
              ctx,
              existing.resolver.escalate,
              this.turn?.owner ?? ctx.owner ?? null,
            );
            await this.applyReopenRequest(
              b.requestId,
              existing,
              next,
              {
                passUp,
                waitingSince: now,
                notice: {
                  code: 'request_appointed_escalated',
                  message: `Escalated request "${existing.body.title}" from ${passUp.by} (${passUp.reason}): ${passUp.note}`,
                },
              },
              gen,
            );
            return;
          }
          if (existing.resolver.kind === 'model') {
            const ctx = this.context(existing.turnId ?? e.turnId);
            const owner = this.turn?.owner ?? null;
            if (!this.o.modelReviewer) {
              const next = existing.resolver.escalate ?? (await this.escalate(existing.body, ctx));
              const escalatedAt = Date.now();
              existing.resolver = next;
              existing.audience = audienceFor(next, 'approval');
              existing.waitingSince = escalatedAt;
              existing.reminderStage = 0;
              existing.remindedAt = [];
              existing.waitState = 'open';
              existing.waitPolicy = this.resolveWaitPolicy(existing.body, ctx, next);
              existing.declaredDefaults = !existing.inTerminal ? validateDeclaredDefaults(existing.body) : undefined;
              existing.expiresAt = existing.inTerminal ? undefined : this.computeEffectiveExpireAt(existing.body, escalatedAt, existing.waitPolicy);
              existing.defaultAt = existing.inTerminal
                ? undefined
                : this.computeDefaultAt(existing.body, escalatedAt, existing.declaredDefaults, existing.waitPolicy, existing.expiresAt);
              const preNotified =
                next.kind === 'human' || next.kind === 'host' ? this.prepareInitialWaitState(existing) : false;
              this.emit({
                turnId: existing.turnId,
                ...(existing.itemId !== undefined ? { itemId: existing.itemId } : {}),
                generation: gen,
                audience: existing.audience,
                body: { ...existing.body, riskLevel: existing.riskLevel, resolver: next },
              });
              if (next.kind === 'auto') {
                await this.settle(b.requestId, next.decision, { kind: 'auto' });
                return;
              }
              await this.arm(b.requestId, existing, { initial: true, preNotified });
            } else {
              this.startReview(b.requestId, existing, existing.resolver, ctx, owner, gen, e.native);
            }
          } else if ((existing.resolver.kind === 'human' || existing.resolver.kind === 'host') && !existing.inTerminal) {
            existing.waitTracked = true;
            await this.arm(b.requestId, existing);
          } else if (this.o.requestScheduler && existing.inTerminal) {
            if (this.o.requestScheduler.nextMilestone(this.buildMilestoneQuery(existing, Date.now())) !== undefined) {
              existing.waitTracked = true;
              await this.arm(b.requestId, existing);
            }
          }
          this.refreshState();
          return;
        }
      } else {
        return;
      }
    }
    // A request answered in its terminal only (`answerPath`: a terminal agent that takes no answers from here,
    // docs/design/observe-only §6, herdr's `blocked`; or a pane card with no choices, the executor's choiceless
    // "waiting in its terminal"): the physical limit of decision 68. Not the policy's: it waits, shown as needing
    // a person (nobody here can resolve it), with no deadline, until the harness resolves it or its turn ends;
    // never denied for want of someone to ask.
    if (path.inTerminal) {
      const resolver: Resolver = { kind: 'human', principals: [], routes: [], note: (this.observeDeclaration()?.note ?? 'answer in its terminal').slice(0, 500) };
      const now = Date.now();
      const openedAt = typeof e.ts === 'number' && Number.isFinite(e.ts) ? e.ts : now;
      const p: PendingRequest = {
        body: b,
        resolver,
        turnId: reqTurnId,
        audience: audienceFor(resolver, e.audience),
        ...path,
        confirmed: true,
        openedAt,
        waitingSince: now,
        riskLevel: classifyRequestRisk(b),
        waitState: 'open',
        reminderStage: 0,
        remindedAt: [],
        waitPolicy: this.resolveWaitPolicy(b, this.context(reqTurnId), resolver),
        ...(e.itemId !== undefined ? { itemId: e.itemId } : {}),
      };
      this.expiredByRequest.delete(b.requestId);
      this.nonExpiredResolvedIds.delete(b.requestId);
      this.requests.set(b.requestId, p);
      const trackObs =
        this.o.requestScheduler !== undefined &&
        this.o.requestScheduler.nextMilestone(this.buildMilestoneQuery(p, now)) !== undefined;
      const preNotified = trackObs ? this.prepareInitialWaitState(p) : false;
      this.emitHarness(e, gen, { body: { ...b, riskLevel: p.riskLevel, resolver }, audience: p.audience });
      if (trackObs) {
        await this.arm(b.requestId, p, { initial: true, preNotified });
      }
      this.refreshState();
      return;
    }
    const ctx = this.context(e.turnId);
    const owner = this.turn?.owner ?? null;
    let resolver: Resolver;
    try {
      resolver = await this.policy.resolve(b, ctx, e.native !== undefined ? { native: e.native } : undefined);
    } catch (err) {
      resolver = { kind: 'auto', decision: { kind: 'deny', message: `policy error: ${errMsg(err)}` } };
    }
    if (resolver.kind === 'model' && !this.o.modelReviewer) resolver = resolver.escalate ?? (await this.escalate(b, ctx));

    const riskLevel = classifyRequestRisk(b);
    if (resolver.kind === 'agent') resolver = await this.guardAgentResolver(b, resolver, ctx, reqTurnId, owner);
    const passUp = resolver.kind === 'human' ? this.o.requestScheduler?.initialPassUp?.(b) : undefined;
    if (passUp && resolver.kind === 'human') {
      resolver = { ...resolver, note: formatPassUpHumanNote(resolver.note, passUp) };
    }
    // A pane card (observe-only §6, `RQ-8` §5.6) is answered as any request is (decision 68): the policy's
    // resolver as it is, and whoever settles it, the decision is pressed as keys in the pane (`settle`, OV-5).
    // Only when the policy has nobody to ask does it go to the people who may type there (`screenPeople`): a
    // `human` that names nobody, or the automatic deny a policy gives for want of someone it may ask (a turn
    // a person started in the terminal names nobody). A pane, unlike a headless session, always has the
    // person at its terminal, so that refusal is never pressed into their terminal.
    if (path.screen && ((resolver.kind === 'human' && resolver.principals.length === 0) || (resolver.kind === 'auto' && resolver.decision.kind === 'deny'))) {
      resolver = this.screenPeople(resolver.kind === 'human' ? resolver : undefined, ctx);
    }

    if (b.kind === 'question' && resolver.kind === 'auto' && !decisionAllowed(b, resolver.decision)) {
      resolver = { kind: 'auto', decision: { kind: 'deny', message: 'Question resolver returned no answer.' } };
    }

    // A human request is shown where its people are: the routes the resolver names that the turn
    // does not reach get the turn's card with the buttons (a delegated turn's live control route,
    // decision 11 amendment; the owner's chat for a guest's turn, decision 15).
    const t = this.turn && (!e.turnId || this.turn.turnId === e.turnId) ? this.turn : undefined;
    if (t && resolver.kind === 'human') {
      const control = t.live?.controlRoute;
      for (const key of resolver.routes) {
        const at = control && routeKey(control) === key ? control : this.o.routeOf?.(key);
        if (!at || sameRoute(t.replyRoute, at) || t.deliveries.some((d) => sameRoute(d, at))) continue;
        t.deliveries.push(at);
        this.emit({ turnId: t.turnId, body: { t: 'turn.delivery_added', turnId: t.turnId, route: at, reason: 'approval', ...this.addedChecked(t, at) } });
      }
    }
    // A request without a turn id opened during a turn belongs to it; one opened while idle to no turn.
    const now = Date.now();
    const openedAt = typeof e.ts === 'number' && Number.isFinite(e.ts) ? e.ts : now;
    const waitingSince = now;
    const waitPolicy = this.resolveWaitPolicy(b, ctx, resolver);
    const declaredDefaults = validateDeclaredDefaults(b);
    const expiresAt = this.computeEffectiveExpireAt(b, waitingSince, waitPolicy);
    const defaultAt = this.computeDefaultAt(b, waitingSince, declaredDefaults, waitPolicy, expiresAt);
    const agentResolver = resolver.kind === 'agent' ? resolver : undefined;
    const p: PendingRequest = {
      body: b,
      resolver,
      turnId: reqTurnId,
      audience: audienceFor(resolver, e.audience),
      confirmed: true,
      openedAt,
      waitingSince,
      ...(e.itemId !== undefined ? { itemId: e.itemId } : {}),
      ...path,
      riskLevel,
      waitState: agentResolver ? 'pending_agent' : 'open',
      reminderStage: 0,
      remindedAt: [],
      ...(declaredDefaults !== undefined ? { declaredDefaults } : {}),
      ...(defaultAt !== undefined ? { defaultAt } : {}),
      ...(expiresAt !== undefined ? { expiresAt } : {}),
      ...(agentResolver ? this.pendingAgentFields(b, agentResolver, ctx, gen, now) : {}),
      ...(passUp ? { passUp } : {}),
      waitPolicy,
    };
    const obsolete = !already && !existing && this.supersededQuestions(e, p);
    let preNotified = false;
    const publish = () => {
      this.expiredByRequest.delete(b.requestId);
      this.nonExpiredResolvedIds.delete(b.requestId);
      this.requests.set(b.requestId, p);
      if (agentResolver) {
        this.notifyWaitState(p, { updated: false });
        preNotified = true;
      } else if (resolver.kind === 'human' || resolver.kind === 'host') {
        preNotified = this.prepareInitialWaitState(p);
      }
      this.emitHarness(e, gen, { body: { ...b, riskLevel: p.riskLevel, resolver }, audience: p.audience });
    };
    if (obsolete) {
      // The observer restores silently. Commit the open first in the same transaction as
      // every withdrawal so a crash cannot strand a partially migrated inbox.
      this.o.hub.batch(() => {
        this.o.hub.onRollback(() => this.dropPending(b.requestId, p));
        publish();
        this.withdrawPending(obsolete.reason, id => obsolete.ids.has(id), undefined, true);
      });
    } else publish();

    switch (resolver.kind) {
      case 'auto':
        await this.settle(b.requestId, resolver.decision, { kind: 'auto' });
        return;
      case 'model':
        this.startReview(b.requestId, p, resolver, ctx, owner, gen, e.native);
        return;
      case 'agent':
        // Passive `resolver.kind === 'agent'` marker: IO Rules engine drives delivery, grant, timeout, and pass-on.
        this.refreshState();
        return;
      case 'human':
      case 'host':
        await this.arm(b.requestId, p, { initial: true, preNotified });
        this.refreshState();
        return;
    }
  }

  /**
   * The people of a pane card the policy has nobody to ask for (observe-only §6): the turn's owner and any owner,
   * the ones who may type there (`canAnswerScreen`), on the turn's reply route, with the declaration's note.
   */
  private screenPeople(r: (Resolver & { kind: 'human' }) | undefined, ctx: TurnContext): Resolver & { kind: 'human' } {
    const owners = this.o.ownerPrincipals?.() ?? [];
    const turnOwner = ctx.owner ?? ctx.inputs.find((i) => i.origin.kind === 'human' && i.origin.principal)?.origin.principal?.id;
    const principals =
      turnOwner && (owners.length === 0 || owners.includes(turnOwner))
        ? [...new Set([turnOwner, ...owners])]
        : owners.length > 0
          ? [...owners]
          : turnOwner
            ? [turnOwner]
            : [];
    const route = ctx.replyRoute;
    return {
      ...r,
      kind: 'human',
      principals,
      routes: r !== undefined && r.routes.length > 0 ? r.routes : route ? [routeKey(route)] : [],
      note: r?.note ?? (this.observeDeclaration()?.note ?? 'or answer it in its terminal').slice(0, 500),
    };
  }

  /**
   * Passive defense-in-depth guards on an appointed `agent` resolver (`RQ-6`, `RQ-8`): Lane never
   * orchestrates agent reviews, but never leaves an obviously high-risk or self-targeted request in
   * `pending_agent`; such a request is escalated to its people instead.
   */
  private async guardAgentResolver(
    b: BodyOf<'request.opened'>,
    resolver: Extract<Resolver, { kind: 'agent' }>,
    ctx: TurnContext,
    turnId: string | undefined,
    owner: string | null,
  ): Promise<Resolver> {
    let refusal: string | undefined;
    if (classifyRequestRisk(b) === 'high' || b.kind === 'permissions' || b.requireHuman === true) {
      refusal = `high_risk_human_only: high-risk request "${b.title}" (${b.kind}) cannot be delegated to an agent`;
    } else if (resolver.sessionKey === this.sessionKey) {
      refusal = `self_resolution_forbidden: session ${this.sessionKey} cannot resolve its own request "${b.title}"`;
    }
    if (refusal === undefined) return resolver;
    this.emit({
      ...(turnId !== undefined ? { turnId } : {}),
      level: 'primary',
      audience: 'status',
      body: { t: 'notice', code: 'request_appointed_escalated', message: refusal },
    });
    return this.resolveEscalatedFromAgent(b, ctx, resolver.escalate, owner);
  }

  /** The `pending_agent` part of a request an appointed agent answers: its deadline and grant. */
  private pendingAgentFields(
    b: BodyOf<'request.opened'>,
    resolver: Extract<Resolver, { kind: 'agent' }>,
    ctx: TurnContext,
    gen: number,
    now: number,
  ): Partial<PendingRequest> {
    const agentDeadlineAt =
      b.expiresAt !== undefined && Number.isFinite(b.expiresAt) ? Math.min(now + resolver.timeoutMs, b.expiresAt) : now + resolver.timeoutMs;
    return {
      nextAction: 'agent_timeout',
      nextActionAt: agentDeadlineAt,
      agentSessionKey: resolver.sessionKey,
      appointmentId: resolver.appointmentId,
      appointedBy: resolver.appointedBy,
      agentDeadlineAt,
      waitTracked: true,
      ctx,
      gen,
    };
  }

  /** Whoever may type into an observed terminal (an owner, `Policy.control`) may answer its card too (observe-only §5.5, §6). */
  private async canAnswerScreen(origin: Origin): Promise<boolean> {
    try {
      return (await this.policy.control({ sessionKey: this.sessionKey, op: 'interrupt', origin })) === 'allow';
    } catch {
      return false;
    }
  }

  private startReview(id: string, p: PendingRequest, r: Resolver & { kind: 'model' }, ctx: TurnContext, owner: string | null, gen: number, native: unknown): void {
    const abort = new AbortController();
    p.abort = abort;
    this.armModelTimeout(id, p);
    const reviewer = this.o.modelReviewer!;
    void reviewer({
      sessionKey: this.sessionKey,
      request: p.body,
      ctx,
      model: r.model,
      ...(r.prompt !== undefined ? { prompt: r.prompt } : {}),
      ...(native !== undefined ? { native } : {}),
      signal: abort.signal,
    })
      .catch((err: unknown): { escalate: true; reason?: string; resolver?: Resolver } => ({ escalate: true, reason: errMsg(err) }))
      .then((out) =>
        this.serial(async () => {
          if (this.requests.get(id) !== p) return; // already settled (timeout, harness, turn end)
          if ('escalate' in out) {
            if (p.timer) clearTimeout(p.timer);
            // The reviewer's own resolver (a model one would review again: not taken), else the one
            // the resolve answer named for this case, else the policy's.
            const given = out.resolver && out.resolver.kind !== 'model' && out.resolver.kind !== 'agent' ? out.resolver : undefined;
            const next = given ?? r.escalate ?? (await this.escalate(p.body, ctx));
            const escalatedAt = Date.now();
            const waitPolicy = this.resolveWaitPolicy(p.body, ctx, next);
            const declaredDefaults = !p.inTerminal ? validateDeclaredDefaults(p.body) : undefined;
            const expiresAt = p.inTerminal ? undefined : this.computeEffectiveExpireAt(p.body, escalatedAt, waitPolicy);
            const defaultAt = p.inTerminal
              ? undefined
              : this.computeDefaultAt(p.body, escalatedAt, declaredDefaults, waitPolicy, expiresAt);
            const q: PendingRequest = {
              body: p.body,
              resolver: next,
              turnId: p.turnId,
              audience: audienceFor(next, 'approval'),
              confirmed: true,
              openedAt: p.openedAt,
              waitingSince: escalatedAt,
              ...(p.itemId !== undefined ? { itemId: p.itemId } : {}),
              ...(p.screen ? { screen: true } : {}),
              riskLevel: p.riskLevel,
              waitState: 'open',
              reminderStage: 0,
              remindedAt: [],
              ...(declaredDefaults !== undefined ? { declaredDefaults } : {}),
              ...(defaultAt !== undefined ? { defaultAt } : {}),
              ...(expiresAt !== undefined ? { expiresAt } : {}),
              waitPolicy,
            };
            this.requests.set(id, q);
            const preNotified = next.kind === 'human' || next.kind === 'host' ? this.prepareInitialWaitState(q) : false;
            // Re-open with the escalated resolver; subscribers upsert by requestId while preserving `openedAt`.
            this.emit({
              turnId: p.turnId,
              ...(p.itemId !== undefined ? { itemId: p.itemId } : {}),
              generation: gen,
              audience: q.audience,
              body: { ...p.body, riskLevel: q.riskLevel, resolver: next },
            });
            if (next.kind === 'auto') await this.settle(id, next.decision, { kind: 'auto' });
            else {
              await this.arm(id, q, { initial: true, preNotified });
              this.refreshState();
            }
            return;
          }
          await this.settle(id, out, { kind: 'model', id: r.model });
        }),
      )
      .catch(() => undefined); // failures are recorded inside; never an unhandled rejection
  }

  /**
   * Re-open an existing pending request with a new resolver inside `Lane.serial()`.
   * Preserves immutable `openedAt` & `turnId`, updates `waitingSince` & `passUp`, emits an
   * optional notice and re-emits `request.opened`, and arms `requestScheduler` for human/host resolvers.
   */
  private async applyReopenRequest(
    id: string,
    p: PendingRequest,
    resolver: Resolver,
    opts: ReopenRequestOptions | undefined,
    gen: number,
  ): Promise<boolean> {
    if (this.closed || this.requests.get(id) !== p) return false;
    if (p.timer) {
      clearTimeout(p.timer);
      p.timer = undefined;
    }
    p.abort?.abort();
    p.abort = undefined;

    const now = opts?.waitingSince ?? Date.now();
    const passUp = opts?.passUp
      ? {
          ...opts.passUp,
          ...(opts.passUp.note !== undefined ? { note: clipPassUpNote(opts.passUp.note, 1000) } : {}),
        }
      : p.passUp;
    const ctx = this.context(p.turnId);

    let next: Resolver = resolver;
    if (next.kind === 'human') {
      if (passUp && opts?.appendPassUpNote !== false) {
        next = {
          ...next,
          note: formatPassUpHumanNote(next.note, passUp),
        };
      }
      const t = this.turn && (!p.turnId || this.turn.turnId === p.turnId) ? this.turn : undefined;
      if (t) {
        const control = t.live?.controlRoute;
        for (const key of next.routes) {
          const at = control && routeKey(control) === key ? control : this.o.routeOf?.(key);
          if (!at || sameRoute(t.replyRoute, at) || t.deliveries.some((d) => sameRoute(d, at))) continue;
          t.deliveries.push(at);
          this.emit({
            turnId: t.turnId,
            body: { t: 'turn.delivery_added', turnId: t.turnId, route: at, reason: 'approval', ...this.addedChecked(t, at) },
          });
        }
      }
    }

    const waitPolicy = this.resolveWaitPolicy(p.body, ctx, next);
    const declaredDefaults = !p.inTerminal ? validateDeclaredDefaults(p.body) : undefined;
    const expiresAt = p.inTerminal ? undefined : this.computeEffectiveExpireAt(p.body, now, waitPolicy);
    const defaultAt = p.inTerminal
      ? undefined
      : this.computeDefaultAt(p.body, now, declaredDefaults, waitPolicy, expiresAt);
    const nextAgent = next.kind === 'agent' ? next : undefined;
    const nextAgentDeadlineAt = nextAgent
      ? opts?.agentDeadlineAt ??
        (p.body.expiresAt !== undefined && Number.isFinite(p.body.expiresAt)
          ? Math.min(now + nextAgent.timeoutMs, p.body.expiresAt)
          : now + nextAgent.timeoutMs)
      : undefined;

    const q: PendingRequest = {
      body: p.body,
      resolver: next,
      turnId: p.turnId,
      audience: audienceFor(next, 'approval'),
      confirmed: p.confirmed,
      openedAt: p.openedAt,
      waitingSince: now,
      ...(p.itemId !== undefined ? { itemId: p.itemId } : {}),
      ...(p.screen ? { screen: true } : {}),
      ...(p.inTerminal ? { inTerminal: true } : {}),
      riskLevel: p.riskLevel,
      waitState: nextAgent ? 'pending_agent' : 'open',
      reminderStage: 0,
      remindedAt: [],
      ...(declaredDefaults !== undefined ? { declaredDefaults } : {}),
      ...(defaultAt !== undefined ? { defaultAt } : {}),
      ...(expiresAt !== undefined ? { expiresAt } : {}),
      ...(nextAgent
        ? {
            nextAction: 'agent_timeout' as const,
            nextActionAt: nextAgentDeadlineAt,
            agentSessionKey: nextAgent.sessionKey,
            appointmentId: nextAgent.appointmentId,
            appointedBy: nextAgent.appointedBy,
            agentDeadlineAt: nextAgentDeadlineAt,
          }
        : {
            ...(p.agentSessionKey !== undefined ? { agentSessionKey: p.agentSessionKey } : {}),
            ...(p.appointmentId !== undefined ? { appointmentId: p.appointmentId } : {}),
            ...(p.appointedBy !== undefined ? { appointedBy: p.appointedBy } : {}),
          }),
      ...(passUp !== undefined ? { passUp } : {}),
      waitPolicy,
      waitTracked: true,
    };
    this.requests.set(id, q);

    let preNotified = false;
    if (nextAgent) {
      // The replacement request.opened below publishes this state. An update here
      // would still be paired with the previous resolver in the hub snapshot.
      this.notifyWaitState(q, { updated: false });
      preNotified = true;
    } else if (next.kind === 'human' || next.kind === 'host') {
      preNotified = this.prepareInitialWaitState(q);
    }

    if (opts?.notice) {
      this.emit({
        ...(p.turnId !== undefined ? { turnId: p.turnId } : {}),
        level: opts.notice.level ?? 'detail',
        audience: 'status',
        body: {
          t: 'notice',
          code: opts.notice.code,
          message: opts.notice.message,
        },
      });
    }

    // Re-open with the updated resolver; `log.ts` preserves original `pendingMeta[id].openedAt`.
    this.emit({
      ...(p.turnId !== undefined ? { turnId: p.turnId } : {}),
      ...(p.itemId !== undefined ? { itemId: p.itemId } : {}),
      generation: gen,
      audience: q.audience,
      body: { ...p.body, riskLevel: q.riskLevel, resolver: next },
    });

    if (next.kind === 'auto') {
      await this.settle(id, next.decision, { kind: 'auto' });
      return true;
    }
    if ((next.kind === 'human' || next.kind === 'host') && q.confirmed !== false) {
      await this.arm(id, q, { initial: true, preNotified });
    }
    this.refreshState();
    return true;
  }

  private isOwnerTurn(ctx: TurnContext): boolean {
    const owners = new Set(this.o.ownerPrincipals?.() ?? []);
    if (ctx.inputs.length > 0) {
      return ctx.inputs.every(
        (i) =>
          (i.origin.kind === 'human' &&
            (i.origin.principal?.labels.includes(OWNER_LABEL) === true ||
              (i.origin.principal?.id !== undefined && owners.has(i.origin.principal.id)))) ||
          trustedWakeStanding(i)?.kind === 'owner',
      );
    }
    return ctx.owner !== undefined && ctx.owner !== null && owners.has(ctx.owner);
  }

  private async resolveEscalatedFromAgent(
    b: BodyOf<'request.opened'>,
    ctx: TurnContext,
    preferred: Extract<Resolver, { kind: 'human' }> | undefined,
    owner: string | null,
  ): Promise<Resolver> {
    const suppressExternalRoute = this.o.agentOwner === true && !this.isOwnerTurn(ctx);
    const filterRoutes = (routes: readonly string[]): string[] => {
      if (!suppressExternalRoute) return [...routes];
      if (ctx.live?.startedBy && ctx.live.controlRoute) {
        const ck = routeKey(ctx.live.controlRoute);
        return routes.filter((r) => r === ck);
      }
      return [];
    };
    const fallbackRoutes = filterRoutes(ctx.replyRoute ? [routeKey(ctx.replyRoute)] : []);
    let next: Resolver = preferred
      ? { ...preferred, routes: filterRoutes(preferred.routes) }
      : await this.escalate(b, ctx);
    if (suppressExternalRoute && next.kind === 'human') {
      next = { ...next, routes: filterRoutes(next.routes) };
    }
    if (next.kind === 'agent' || next.kind === 'model') {
      const principals = this.fallbackHumanPrincipals(ctx, owner);
      next = {
        kind: 'human',
        principals,
        routes: fallbackRoutes,
      };
    }
    // RQ-6 fail-closed: an escalated high-risk request must never silently auto-allow.
    if (
      next.kind === 'auto' &&
      next.decision.kind !== 'deny' &&
      (classifyRequestRisk(b) === 'high' || b.requireHuman === true)
    ) {
      const principals = this.fallbackHumanPrincipals(ctx, owner);
      next = principals.length
        ? { kind: 'human', principals, routes: fallbackRoutes }
        : { kind: 'auto', decision: { kind: 'deny', message: 'high_risk_human_only: escalated high-risk request requires human approval' } };
    }
    return next;
  }

  private fallbackHumanPrincipals(ctx: TurnContext, owner?: string | null): string[] {
    const owners = this.o.ownerPrincipals?.() ?? [];
    if (owners.length > 0) return [...owners];
    const who = owner ?? ctx.owner ?? ctx.inputs.find((i) => i.origin.principal)?.origin.principal?.id;
    return who ? [who] : [];
  }

  private canPreemptAgentRequest(r: AgentResolver, principalId: string, origin?: Origin): boolean {
    if (principalId === r.appointedBy) return true;
    if (r.escalate?.principals && r.escalate.principals.length > 0) {
      return r.escalate.principals.includes(principalId);
    }
    const owners = this.o.ownerPrincipals?.() ?? [];
    if (owners.length > 0) return owners.includes(principalId);
    return origin?.principal?.labels?.includes('owner') === true;
  }

  /** `policy.escalate`, guarded like `resolve`: a throwing hook denies the request (with a notice). */
  private async escalate(b: BodyOf<'request.opened'>, ctx: TurnContext): Promise<Resolver> {
    try {
      return await this.policy.escalate(b, ctx);
    } catch (err) {
      const message = `policy error: ${errMsg(err)}`;
      this.emit({ ...(ctx.turnId ? { turnId: ctx.turnId } : {}), level: 'detail', body: { t: 'notice', code: 'other', message: `escalate failed for ${b.requestId}: ${errMsg(err)}` } });
      return { kind: 'auto', decision: { kind: 'deny', message } };
    }
  }

  private resolveWaitPolicy(req: BodyOf<'request.opened'>, ctx: TurnContext, resolver: Resolver): ResolvedRequestWaitPolicy {
    const custom = this.o.requestWaitPolicy?.(req, ctx);
    const ownTimeout = resolver.kind === 'human' ? resolver.timeoutMs : undefined;
    const rawExpire = ownTimeout ?? this.o.requestTimeoutMs ?? custom?.expireAfterMs ?? DEFAULT_REQUEST_WAIT_POLICY.expireAfterMs;
    const expireAfterMs = Number.isFinite(rawExpire) && rawExpire >= 1 ? Math.floor(rawExpire) : DEFAULT_REQUEST_WAIT_POLICY.expireAfterMs;
    const rawRemind = custom?.remindAfterMs !== undefined ? custom.remindAfterMs : DEFAULT_REQUEST_WAIT_POLICY.remindAfterMs;
    const remindAfterMs = [...new Set(rawRemind.filter((n) => Number.isFinite(n) && n > 0).map((n) => Math.floor(n)))].sort((a, b) => a - b);
    const rawDefault = custom?.questionDefaultAfterMs ?? DEFAULT_REQUEST_WAIT_POLICY.questionDefaultAfterMs;
    const questionDefaultAfterMs = Number.isFinite(rawDefault) && rawDefault >= 1 ? Math.floor(rawDefault) : DEFAULT_REQUEST_WAIT_POLICY.questionDefaultAfterMs;
    const questionDefaultMaxMs =
      custom?.questionDefaultMaxMs !== undefined && Number.isFinite(custom.questionDefaultMaxMs) && custom.questionDefaultMaxMs >= 1
        ? Math.floor(custom.questionDefaultMaxMs)
        : undefined;
    return {
      remindAfterMs,
      expireAfterMs,
      questionDefaultAfterMs,
      ...(questionDefaultMaxMs !== undefined ? { questionDefaultMaxMs } : {}),
    };
  }

  private computeEffectiveExpireAt(req: BodyOf<'request.opened'>, waitingSince: number, policy: ResolvedRequestWaitPolicy): number {
    const fromPolicy = waitingSince + policy.expireAfterMs;
    return req.expiresAt !== undefined && Number.isFinite(req.expiresAt) ? Math.min(fromPolicy, req.expiresAt) : fromPolicy;
  }

  private computeDefaultAt(
    req: BodyOf<'request.opened'>,
    waitingSince: number,
    declaredDefaults: Record<string, string | string[]> | undefined,
    policy: ResolvedRequestWaitPolicy,
    effectiveExpireAt: number | undefined,
  ): number | undefined {
    if (!declaredDefaults || effectiveExpireAt === undefined) return undefined;
    let effectiveDefaultAfterMs = policy.questionDefaultAfterMs;
    if (req.defaultAfterMs !== undefined && Number.isFinite(req.defaultAfterMs)) {
      effectiveDefaultAfterMs = Math.max(1_000, Math.floor(req.defaultAfterMs));
      if (policy.questionDefaultMaxMs !== undefined) {
        effectiveDefaultAfterMs = Math.min(effectiveDefaultAfterMs, policy.questionDefaultMaxMs);
      }
      if (policy.expireAfterMs > 1_000) {
        effectiveDefaultAfterMs = Math.min(effectiveDefaultAfterMs, policy.expireAfterMs - 1);
      }
    }
    const candidate = waitingSince + effectiveDefaultAfterMs;
    // Short harness `expiresAt` guard (§4.4): skip default_assume rather than compressing override window.
    return candidate < effectiveExpireAt ? candidate : undefined;
  }

  /** Guard timeout while a `model` reviewer runs (never fires human reminders or declared defaults). */
  private armModelTimeout(id: string, p: PendingRequest): void {
    if (p.timer) clearTimeout(p.timer);
    if (p.expiresAt === undefined) return;
    const ms = Math.min(MAX_TIMER_MS, Math.max(0, p.expiresAt - Date.now()));
    p.timer = setTimeout(() => {
      void this.serial(async () => {
        if (this.closed || this.requests.get(id) !== p) return;
        if (p.expiresAt !== undefined && Date.now() < p.expiresAt) {
          this.armModelTimeout(id, p);
          return;
        }
        await this.expireRequest(id);
      }).catch(() => undefined);
    }, ms);
    p.timer.unref?.();
  }

  /** Compute the earliest remaining milestone (`expire_park` > `default_assume` > `remind`). */
  private computeNextMilestone(p: PendingRequest): { action: RequestNextAction; at: number; reminderIndex?: number } | undefined {
    const expiresAt = p.inTerminal ? undefined : p.expiresAt;
    const defaultAt = p.inTerminal ? undefined : p.defaultAt;
    let best: { action: RequestNextAction; at: number; reminderIndex?: number } | undefined;

    const consider = (action: RequestNextAction, at: number, reminderIndex?: number) => {
      if (!best || at < best.at) {
        best = { action, at, ...(reminderIndex !== undefined ? { reminderIndex } : {}) };
      }
    };

    // Strict priority on ties: expire_park first, then default_assume, then remind.
    if (expiresAt !== undefined) consider('expire_park', expiresAt);
    if (defaultAt !== undefined && (expiresAt === undefined || defaultAt < expiresAt)) {
      consider('default_assume', defaultAt);
    }
    const nextStage = p.reminderStage + 1;
    if (nextStage <= p.waitPolicy.remindAfterMs.length) {
      const tRemind = p.waitingSince + p.waitPolicy.remindAfterMs[nextStage - 1]!;
      const beforeExpire = expiresAt === undefined || tRemind < expiresAt;
      const beforeDefault = defaultAt === undefined || tRemind < defaultAt;
      if (beforeExpire && beforeDefault) {
        consider('remind', tRemind, nextStage);
      }
    }
    return best;
  }

  private computeExpireCapAt(p: PendingRequest): number | undefined {
    if (p.inTerminal) return undefined;
    let cap: number | undefined;
    const applyCap = (candidate: number | undefined): void => {
      if (candidate === undefined || !Number.isFinite(candidate)) return;
      cap = cap === undefined ? candidate : Math.min(cap, candidate);
    };
    applyCap(p.body.expiresAt);
    if (p.resolver.kind === 'human' && p.resolver.timeoutMs !== undefined && Number.isFinite(p.resolver.timeoutMs) && p.resolver.timeoutMs >= 1) {
      applyCap(p.waitingSince + Math.floor(p.resolver.timeoutMs));
    }
    if (this.o.requestTimeoutMs !== undefined && Number.isFinite(this.o.requestTimeoutMs) && this.o.requestTimeoutMs >= 1) {
      applyCap(p.waitingSince + Math.floor(this.o.requestTimeoutMs));
    }
    return cap;
  }

  private buildMilestoneQuery(p: PendingRequest, now: number): RequestMilestoneQuery {
    const expireCapAt = this.computeExpireCapAt(p);
    return {
      sessionKey: this.sessionKey,
      ...(p.turnId !== undefined ? { turnId: p.turnId } : {}),
      turnKey: requestTurnKey(p.turnId, p.openedAt),
      requestId: p.body.requestId,
      request: p.body,
      resolver: p.resolver,
      ctx: this.context(p.turnId),
      openedAt: p.openedAt,
      waitingSince: p.waitingSince,
      now,
      riskLevel: p.riskLevel,
      ...(p.screen ? { screen: true } : {}),
      ...(p.inTerminal ? { inTerminal: true } : {}),
      ...(p.declaredDefaults !== undefined ? { declaredDefaults: p.declaredDefaults } : {}),
      ...(expireCapAt !== undefined ? { expireCapAt } : {}),
      reminderStage: p.reminderStage,
    };
  }

  private scheduleMilestoneTimer(id: string, p: PendingRequest, wakeAt = p.nextActionAt): void {
    if (p.timer) {
      clearTimeout(p.timer);
      p.timer = undefined;
    }
    if (wakeAt === undefined) return;
    const delay = Math.min(MAX_TIMER_MS, Math.max(0, wakeAt - Date.now()));
    p.timer = setTimeout(() => {
      void this.serial(() => this.arm(id, p, { fromTimer: true })).catch(() => undefined);
    }, delay);
    p.timer.unref?.();
  }

  /**
   * Compute and persist initial waiting-lifecycle metadata before emitting `request.opened`
   * so synchronous `RequestChangeEvent` and initial `FeedDelivery` subscribers see `nextAction`,
   * `nextActionAt`, `nextReminderIndex`, `defaultAt`, and `declaredDefaults` immediately.
   * Returns `true` when the initial state was persisted (skipped when already overdue at open).
   */
  private prepareInitialWaitState(p: PendingRequest, opts?: { updated?: boolean }): boolean {
    p.waitTracked = true;
    const now = Date.now();
    if (this.o.requestScheduler) {
      const next = this.o.requestScheduler.nextMilestone(this.buildMilestoneQuery(p, now));
      p.expiresAt = p.inTerminal ? undefined : next?.meta?.expiresAt;
      p.defaultAt = p.inTerminal ? undefined : next?.meta?.defaultAt;
      if (
        !p.inTerminal &&
        next &&
        (next.action === 'expire_park' || next.action === 'default_assume') &&
        next.at <= now
      ) {
        return false;
      }
      if (next && next.action === 'deliver_steps' && next.at <= now) {
        p.nextAction = next.meta?.nextAction;
        p.nextActionAt = next.meta?.nextActionAt;
        p.nextReminderIndex = next.meta?.nextReminderIndex;
      } else if (next) {
        p.nextAction = next.meta?.nextAction ?? (next.action === 'deliver_steps' ? 'remind' : next.action);
        p.nextActionAt = next.meta?.nextActionAt ?? next.at;
        p.nextReminderIndex = next.meta?.nextReminderIndex;
      } else {
        p.nextAction = undefined;
        p.nextActionAt = undefined;
        p.nextReminderIndex = undefined;
      }
      this.notifyWaitState(p, { updated: opts?.updated ?? false });
      return true;
    }
    const expiresAt = p.inTerminal ? undefined : p.expiresAt;
    const defaultAt = p.inTerminal ? undefined : p.defaultAt;
    if ((expiresAt !== undefined && now >= expiresAt) || (defaultAt !== undefined && now >= defaultAt)) {
      return false;
    }
    const next = this.computeNextMilestone(p);
    p.nextAction = next?.action;
    p.nextActionAt = next?.at;
    p.nextReminderIndex = next?.reminderIndex;
    this.notifyWaitState(p, { updated: opts?.updated ?? false });
    return true;
  }

  /** Re-evaluate and re-arm IO-rule milestones for all open confirmed human/host requests (e.g., after a live waiting caller attaches or disconnects). */
  rearmPendingRequests(): Promise<void> {
    if (this.requests.size === 0 || this.closed) return Promise.resolve();
    return this.serial(async () => {
      for (const [id, p] of this.requests) {
        if (this.closed) return;
        if (p.confirmed === false) continue;
        if (p.resolver.kind !== 'human' && p.resolver.kind !== 'host') continue;
        if (p.waitState === 'pending_agent') continue;
        if (!p.waitTracked) {
          const track =
            p.resolver.kind === 'host' ||
            p.resolver.principals.length > 0 ||
            (this.o.requestScheduler !== undefined &&
              this.o.requestScheduler.nextMilestone(this.buildMilestoneQuery(p, Date.now())) !== undefined);
          if (track) p.waitTracked = true;
        }
        await this.arm(id, p, { initial: false, preNotified: false });
      }
    });
  }

  /**
   * Schedule or catch up waiting milestones (`default_assume`, `remind`/`deliver_steps`, `expire_park`) for `p` (`RQ-7`).
   * Strictly gated by `p.confirmed !== false` (`RS-7`).
   * Evaluates overdue milestones in strict priority order:
   *   1. past `expiresAt` -> park immediately (0 channel pushes / reminders)
   *   2. past `defaultAt` -> assume default immediately (0 channel pushes / reminders)
   *   3. overdue timed steps / reminders -> catch up without bursts
   */
  private async arm(id: string, p: PendingRequest, opts?: { initial?: boolean; preNotified?: boolean; fromTimer?: boolean }): Promise<void> {
    if (p.timer) {
      clearTimeout(p.timer);
      p.timer = undefined;
    }
    if (this.closed || this.requests.get(id) !== p || p.confirmed === false) return;

    if (this.o.requestScheduler) {
      let curOpts = opts;
      for (let iter = 0; iter < 8; iter++) {
        if (this.closed || this.requests.get(id) !== p) return;
        const now = Date.now();
        const query = this.buildMilestoneQuery(p, now);
        const next = this.o.requestScheduler.nextMilestone(query);
        if (!next) {
          const changed =
            p.nextAction !== undefined ||
            p.nextActionAt !== undefined ||
            p.nextReminderIndex !== undefined ||
            p.expiresAt !== undefined ||
            p.defaultAt !== undefined;
          p.expiresAt = undefined;
          p.defaultAt = undefined;
          p.nextAction = undefined;
          p.nextActionAt = undefined;
          p.nextReminderIndex = undefined;
          if ((!curOpts?.preNotified && !curOpts?.fromTimer) || changed) {
            this.notifyWaitState(p, { updated: curOpts?.initial !== true });
          }
          return;
        }
        p.expiresAt = p.inTerminal ? undefined : next.meta?.expiresAt;
        p.defaultAt = p.inTerminal ? undefined : next.meta?.defaultAt;

        if (next.at <= now) {
          if (next.action === 'expire_park') {
            if (p.inTerminal) return;
            await this.expireRequest(id);
            return;
          }
          if (next.action === 'default_assume') {
            if (p.inTerminal) return;
            await this.assumeDefault(id);
            return;
          }
          let res: RequestStepFireResult;
          try {
            res = await this.o.requestScheduler.fireSteps({
              ...query,
              ...(next.token !== undefined ? { token: next.token } : {}),
              ...(curOpts?.initial ? { initial: true } : {}),
            });
          } catch {
            res = { delivered: false };
          }
          if (this.closed || this.requests.get(id) !== p) return;
          if (res.state !== undefined) p.waitState = res.state;
          if (res.reminderStage !== undefined) p.reminderStage = Math.max(p.reminderStage, res.reminderStage);
          if (res.remindedAt !== undefined) p.remindedAt = [...res.remindedAt];
          if (!res.delivered) {
            if (res.nextAction !== undefined || res.nextActionAt !== undefined) {
              p.nextAction = res.nextAction;
              p.nextActionAt = res.nextActionAt;
              p.nextReminderIndex = res.nextReminderIndex;
            }
            // Deferred or already settled: do not spin; schedule next future milestone if known.
            if (next.meta?.nextActionAt !== undefined && next.meta.nextActionAt > now) {
              this.scheduleMilestoneTimer(id, p, next.meta.nextActionAt);
            }
            return;
          }
          p.nextAction = res.nextAction;
          p.nextActionAt = res.nextActionAt;
          p.nextReminderIndex = res.nextReminderIndex;
          curOpts = { ...curOpts, preNotified: true };
          continue;
        }

        const nextAction = next.meta?.nextAction ?? (next.action === 'deliver_steps' ? 'remind' : next.action);
        const nextActionAt = next.meta?.nextActionAt ?? next.at;
        const nextReminderIndex = next.meta?.nextReminderIndex;
        const changed =
          p.nextAction !== nextAction ||
          p.nextActionAt !== nextActionAt ||
          p.nextReminderIndex !== nextReminderIndex;
        p.nextAction = nextAction;
        p.nextActionAt = nextActionAt;
        p.nextReminderIndex = nextReminderIndex;
        if ((!curOpts?.preNotified && !curOpts?.fromTimer) || changed) {
          this.notifyWaitState(p, { updated: curOpts?.initial !== true });
        }
        this.scheduleMilestoneTimer(id, p, next.at);
        return;
      }
      return;
    }

    const now = Date.now();
    const expiresAt = p.inTerminal ? undefined : p.expiresAt;
    const defaultAt = p.inTerminal ? undefined : p.defaultAt;

    if (expiresAt !== undefined && now >= expiresAt) {
      await this.expireRequest(id);
      return;
    }
    if (defaultAt !== undefined && now >= defaultAt) {
      await this.assumeDefault(id);
      return;
    }

    let highestOverdueStage = 0;
    for (let k = p.reminderStage + 1; k <= p.waitPolicy.remindAfterMs.length; k++) {
      const tRemind = p.waitingSince + p.waitPolicy.remindAfterMs[k - 1]!;
      if (expiresAt !== undefined && tRemind >= expiresAt) break;
      if (defaultAt !== undefined && tRemind >= defaultAt) break;
      if (tRemind <= now) highestOverdueStage = k;
      else break;
    }

    if (highestOverdueStage > 0) {
      p.reminderStage = highestOverdueStage;
      p.waitState = 'reminded';
      p.remindedAt.push(now);
      const next = this.computeNextMilestone(p);
      p.nextAction = next?.action;
      p.nextActionAt = next?.at;
      p.nextReminderIndex = next?.reminderIndex;
      const totalStages = p.waitPolicy.remindAfterMs.filter((offset) => {
        const at = p.waitingSince + offset;
        return (expiresAt === undefined || at < expiresAt) && (defaultAt === undefined || at < defaultAt);
      }).length;
      let delivered: boolean | void = true;
      if (this.o.onRequestMilestone) {
        try {
          delivered = await this.o.onRequestMilestone({
            type: 'remind',
            sessionKey: this.sessionKey,
            ...(p.turnId !== undefined ? { turnId: p.turnId } : {}),
            turnKey: requestTurnKey(p.turnId, p.openedAt),
            requestId: id,
            request: { ...p.body, resolver: p.resolver },
            stage: highestOverdueStage,
            totalStages: Math.max(totalStages, highestOverdueStage),
            openedAt: p.openedAt,
            waitingSince: p.waitingSince,
            remindedAt: now,
            riskLevel: p.riskLevel,
            ...(p.nextAction !== undefined ? { nextAction: p.nextAction } : {}),
            ...(p.nextActionAt !== undefined ? { nextActionAt: p.nextActionAt } : {}),
            ...(p.nextReminderIndex !== undefined ? { nextReminderIndex: p.nextReminderIndex } : {}),
            ...(defaultAt !== undefined ? { defaultAt } : {}),
            ...(p.declaredDefaults !== undefined ? { declaredDefaults: p.declaredDefaults } : {}),
            ...(expiresAt !== undefined ? { expiresAt } : {}),
            ...(p.screen ? { screen: true } : {}),
            ...(p.inTerminal ? { inTerminal: true } : {}),
          });
        } catch {
          // Reminder delivery failures must not abort milestone scheduling, and must not advance durable stage.
          delivered = false;
        }
      }
      if (this.closed || this.requests.get(id) !== p) return;
      if (delivered !== false) {
        this.notifyWaitState(p, {
          updated: true,
          ...(this.o.onRequestMilestone ? { reminderCommitted: true } : {}),
        });
      }
      this.scheduleMilestoneTimer(id, p);
      return;
    }

    const next = this.computeNextMilestone(p);
    const changed =
      p.nextAction !== next?.action ||
      p.nextActionAt !== next?.at ||
      p.nextReminderIndex !== next?.reminderIndex;
    p.nextAction = next?.action;
    p.nextActionAt = next?.at;
    p.nextReminderIndex = next?.reminderIndex;
    if ((!opts?.preNotified && !opts?.fromTimer) || changed) {
      this.notifyWaitState(p, { updated: opts?.initial !== true });
    }
    this.scheduleMilestoneTimer(id, p);
  }

  private notifyWaitState(
    p: PendingRequest,
    extra?: { parkedResumeHint?: string; settledAt?: number; settledReason?: string; outcome?: RequestWaitStateUpdate['outcome']; updated?: boolean; reminderCommitted?: boolean },
  ): void {
    if (!p.waitTracked || !this.o.onRequestWaitState) return;
    try {
      this.o.onRequestWaitState({
        sessionKey: this.sessionKey,
        ...(p.turnId !== undefined ? { turnId: p.turnId } : {}),
        turnKey: requestTurnKey(p.turnId, p.openedAt),
        requestId: p.body.requestId,
        kind: p.body.kind,
        title: p.body.title,
        state: p.waitState,
        openedAt: p.openedAt,
        waitingSince: p.waitingSince,
        riskLevel: p.riskLevel,
        ...(p.nextAction !== undefined ? { nextAction: p.nextAction } : {}),
        ...(p.nextActionAt !== undefined ? { nextActionAt: p.nextActionAt } : {}),
        ...(p.nextReminderIndex !== undefined ? { nextReminderIndex: p.nextReminderIndex } : {}),
        reminderStage: p.reminderStage,
        remindedAt: [...p.remindedAt],
        ...(p.defaultAt !== undefined ? { defaultAt: p.defaultAt } : {}),
        ...(p.declaredDefaults !== undefined ? { declaredDefaults: p.declaredDefaults } : {}),
        ...(p.expiresAt !== undefined ? { expiresAt: p.expiresAt } : {}),
        ...(p.agentSessionKey !== undefined ? { agentSessionKey: p.agentSessionKey } : {}),
        ...(p.appointmentId !== undefined ? { appointmentId: p.appointmentId } : {}),
        ...(p.appointedBy !== undefined ? { appointedBy: p.appointedBy } : {}),
        ...(p.agentDeadlineAt !== undefined ? { agentDeadlineAt: p.agentDeadlineAt } : {}),
        ...(p.passUp !== undefined ? { passUp: p.passUp } : {}),
        ...(extra?.parkedResumeHint !== undefined ? { parkedResumeHint: extra.parkedResumeHint } : {}),
        ...(extra?.settledAt !== undefined ? { settledAt: extra.settledAt } : {}),
        ...(extra?.settledReason !== undefined ? { settledReason: extra.settledReason } : {}),
        ...(extra?.outcome !== undefined ? { outcome: extra.outcome } : {}),
        ...(extra?.updated !== undefined ? { updated: extra.updated } : {}),
        ...(extra?.reminderCommitted !== undefined ? { reminderCommitted: extra.reminderCommitted } : {}),
      });
    } catch {
      // Never let a state-observer error break lane execution.
    }
  }

  private notifySettledWaitState(p: PendingRequest, state: RequestWaitState, settledAt: number, settledReason?: string, parkedResumeHint?: string, outcome?: RequestWaitStateUpdate['outcome']): void {
    p.waitState = state;
    p.nextAction = undefined;
    p.nextActionAt = undefined;
    p.nextReminderIndex = undefined;
    this.notifyWaitState(p, {
      settledAt,
      ...(outcome ? { outcome } : {}),
      ...(settledReason !== undefined ? { settledReason } : {}),
      ...(parkedResumeHint !== undefined ? { parkedResumeHint } : {}),
      updated: true,
    });
  }

  /**
   * Expire an unanswered request and park the turn cleanly without feeding a fake denial to the model (`RQ-7`).
   * Commits `request.resolved (expired_parked)` and durable `notice (request_expired_parked)` BEFORE any
   * async harness I/O, then interrupts the turn (with a local close fallback only when `!isDurableBinding()`).
   */
  private async expireRequest(id: string): Promise<void> {
    const p = this.requests.get(id);
    if (!p || this.closed || p.inTerminal) return;
    const now = Date.now();
    const t = p.turnId !== undefined && this.turn?.turnId === p.turnId ? this.turn : undefined;
    const isRun = this.sessionKey.startsWith('run:');
    const unparkable = t !== undefined && !this.harnessStops();
    const reason = unparkable ? 'expired_unparkable' : 'expired_parked';
    const resumeHint = buildResumeHint(this.sessionKey, p.body.title, unparkable);

    // 1. Commit durable expiry and terminal `request_wait_state` atomically before any async harness I/O.
    this.dropPending(id, p);
    const k = turnReqKey(p.turnId, id);
    this.resolvedIds.add(id);
    this.resolvedByTurn.add(k);
    this.replayableResolved.delete(k);
    this.expiredByRequest.set(id, { turnId: p.turnId, resumeHint, expiredAt: now });
    this.nonExpiredResolvedIds.delete(id);

    const noticeMsg = unparkable
      ? `Request "${p.body.title}" expired unanswered; this harness could not be cleanly interrupted so the session is being closed. ${resumeHint}`
      : isRun
        ? `Request "${p.body.title}" expired unanswered; task run timed out. ${resumeHint}`
        : `Request "${p.body.title}" expired unanswered; turn parked (not refused). ${resumeHint}`;

    this.o.hub.batch(() => {
      this.emit({
        ...(p.turnId !== undefined ? { turnId: p.turnId } : {}),
        audience: p.audience,
        body: { t: 'request.resolved', requestId: id, decision: null, by: 'timeout', reason },
      });
      this.emit({
        ...(p.turnId !== undefined ? { turnId: p.turnId } : {}),
        level: 'primary',
        audience: 'status',
        body: { t: 'notice', code: 'request_expired_parked', message: noticeMsg },
      });
      this.notifySettledWaitState(p, 'expired_parked', now, reason, resumeHint);
    });

    if (t) {
      t.parkReason = { code: 'request_expired_parked', message: resumeHint };
    }

    this.refreshState();

    // 2. End the turn cleanly without calling `session.respond(id, { kind: 'deny' })`.
    const s = this.session;
    const gen = this.generation;
    if (t && s) {
      if (!unparkable) {
        await this.interruptForPark(s, t.turnId, gen);
      } else if (!this.isDurableBinding()) {
        await s.close('request_expired_parked').catch(() => undefined);
      }
    }
  }

  private async interruptForPark(s: HarnessSession, turnId: string, gen: number): Promise<void> {
    try {
      if (this.turn?.turnId === turnId && this.turn.starting) {
        this.turn.interruptRequested = true;
      } else {
        await s.interrupt(turnId);
      }
    } catch (err) {
      this.emit({
        turnId,
        level: 'detail',
        body: { t: 'notice', code: 'other', message: `park interrupt failed: ${errMsg(err)}` },
      });
    }
    // Durable remote bindings enqueue a durable `interrupt` in the executor outbox and settle
    // authoritatively on reconnect — never run a local close fallback ahead of the executor journal.
    if (this.isDurableBinding()) return;

    const graceMs = this.o.parkInterruptGraceMs ?? PARK_INTERRUPT_GRACE_MS;
    const active = this.turn?.turnId === turnId ? this.turn : undefined;
    if (active?.parkTimer) clearTimeout(active.parkTimer);
    const timer = setTimeout(() => {
      this.parkTimers.delete(timer);
      void this.serial(async () => {
        if (this.closed || this.session !== s || this.generation !== gen) return;
        if (this.turn?.turnId !== turnId && this.dangling?.turnId !== turnId) return;
        await s.close('request_expired_parked').catch(() => undefined);
      }).catch(() => undefined);
    }, Math.max(0, graceMs));
    timer.unref?.();
    if (active) active.parkTimer = timer;
    else this.parkTimers.add(timer);
  }

  /** Settle an eligible non-high-risk `question` with its validated declared defaults (`RQ-6`, `RQ-7`). */
  private async assumeDefault(id: string): Promise<void> {
    const p = this.requests.get(id);
    if (!p || this.closed) return;
    const answers = p.declaredDefaults ?? validateDeclaredDefaults(p.body);
    if (!answers || p.inTerminal || classifyRequestRisk(p.body) === 'high' || !decisionAllowed(p.body, { kind: 'answer', answers })) {
      p.defaultAt = undefined;
      p.declaredDefaults = undefined;
      await this.arm(id, p);
      return;
    }
    const ok = await this.settle(id, { kind: 'answer', answers }, { kind: 'default', where: 'timeout' }, 'default_assumed');
    if (!ok) return;
    const summary = formatAssumedDefaults(p.body, answers);
    this.emit({
      ...(p.turnId !== undefined ? { turnId: p.turnId } : {}),
      level: 'primary',
      audience: 'status',
      body: {
        t: 'notice',
        code: 'request_default_assumed',
        message: `Assumed declared default for "${p.body.title}": ${summary}`,
      },
    });
  }

  private dropPending(id: string, p: PendingRequest): void {
    if (p.timer) {
      clearTimeout(p.timer);
      p.timer = undefined;
    }
    p.abort?.abort();
    this.requests.delete(id);
  }

  /** Record and deliver a decision. First caller wins; later ones get false. */
  private async settle(id: string, decision: Decision, by: ResolvedBy, reason?: string, note?: string): Promise<boolean> {
    const p = this.requests.get(id);
    if (!p) return false;
    // RQ-6 fail-closed defense-in-depth: neither a timeout, a declared default, nor an appointed
    // agent may ever allow or answer a high-risk request.
    const automatedNonHuman =
      by === 'timeout' || (typeof by === 'object' && (by.kind === 'default' || by.kind === 'agent'));
    if (automatedNonHuman && decision.kind !== 'deny' && (classifyRequestRisk(p.body) === 'high' || p.body.requireHuman === true)) {
      this.emit({
        ...(p.turnId !== undefined ? { turnId: p.turnId } : {}),
        level: 'detail',
        body: {
          t: 'notice',
          code: 'other',
          message: `high_risk_human_only: rejected non-deny automated decision (${decision.kind}) for high-risk request ${id}`,
        },
      });
      return false;
    }
    // RQ-8: appointed agents may only issue `allow_once`, `deny`, or `answer` (never `allow_session` or `native`).
    if (typeof by === 'object' && by.kind === 'agent' && (decision.kind === 'allow_session' || decision.kind === 'native')) {
      this.emit({
        ...(p.turnId !== undefined ? { turnId: p.turnId } : {}),
        level: 'detail',
        body: {
          t: 'notice',
          code: 'other',
          message: `decision_not_allowed: appointed agent may not issue ${decision.kind} for request ${id}`,
        },
      });
      return false;
    }
    // The native answer still goes to the harness, but a secret field never enters
    // the durable session event log or another channel's event stream.
    const secret = p.body.questions?.some((q) => q.secret) ? true : undefined;
    const recorded = secret && decision.kind === 'answer' ? null : decision;
    // The host keeps "always" itself (human resolver `allowSessionAs`): the harness gets a plain allow.
    const allowSessionAs = p.resolver.kind === 'human' && p.resolver.allowSessionAs === 'allow_once' ? ('allow_once' as const) : undefined;
    const toHarness: Decision = decision.kind === 'allow_session' && allowSessionAs === 'allow_once' ? { kind: 'allow_once' } : decision;
    // Whoever settles a pane's card (a person, the host, the agent a rule appointed, a default, the policy's
    // automatic or model answer), its decision is pressed as keys there through the checked procedure (OV-5),
    // as a native request is answered natively (decision 68). Not pressed: a cancelled card (the keys would
    // land in a person's terminal for nothing) and one answered in its terminal only (nothing to press).
    const pressed = !p.screen || (!p.inTerminal && by !== 'runtime_cancelled');
    const s = this.session;
    const settledAt = Date.now();
    const settledState: RequestWaitState =
      typeof by === 'object' && by.kind === 'default'
        ? 'default_assumed'
        : by === 'runtime_cancelled'
          ? 'withdrawn'
          : 'answered';
    const body: BodyOf<'request.resolved'> = { t: 'request.resolved', requestId: id, decision: recorded, by, ...(reason !== undefined ? { reason } : {}) };
    // Commit `request.resolved`, optional durable `prepareRespond`, and terminal `request_wait_state`
    // synchronously inside one `Hub.batch` transaction (eliminating settlement-vs-push TOCTOU).
    this.o.hub.batch(() => {
      this.emit({ turnId: p.turnId, audience: p.audience, body });
      if (pressed && s?.prepareRespond) {
        s.prepareRespond(id, toHarness);
      }
      this.notifySettledWaitState(p, settledState, settledAt, reason, undefined, {
        by, decisionKind: recorded?.kind, ...(!secret && note ? { note } : {}),
      });
    });
    this.dropPending(id, p);
    const k = turnReqKey(p.turnId, id);
    this.resolvedIds.add(id);
    this.resolvedByTurn.add(k);
    this.replayableResolved.delete(k);
    this.expiredByRequest.delete(id);
    this.nonExpiredResolvedIds.add(id);
    try {
      if (pressed) await s?.respond(id, toHarness);
    } catch (err) {
      if (this.adapter.adopts === true && !this.closed && s === this.session) {
        this.replayableResolved.set(k, {
          turnId: p.turnId,
          decision: recorded,
          ...(reason !== undefined ? { reason } : {}),
          ...(allowSessionAs ? { allowSessionAs } : {}),
          ...(secret ? { secret } : {}),
          fingerprint: fingerprintOf(p.body, p.itemId),
          fromLog: false,
        });
      }
      this.emit({ turnId: p.turnId, level: 'detail', body: { t: 'notice', code: 'other', message: `respond failed: ${errMsg(err)}` } });
    }
    this.refreshState();
    return true;
  }

  private async resolveCommand(
    requestId: string,
    decision: Decision,
    origin: Origin,
    onBehalfOf?: string,
    byOverride?: ResolvedBy,
    reason?: string,
    expectedTurnKey?: string,
    note?: string,
  ): Promise<CommandResult> {
    const p = this.requests.get(requestId);
    if (!p) {
      const memExpired = this.expiredByRequest.get(requestId);
      if (memExpired) {
        return { ok: false, reason: 'request_expired', message: memExpired.resumeHint };
      }
      if (!this.nonExpiredResolvedIds.has(requestId) && this.fastHydrated) {
        const rec = this.o.hub.log.lookupRequest?.({ sessionKey: this.sessionKey, requestId });
        if (rec) {
          if (rec.state === 'expired_parked' || rec.state === 'expired_unparkable') {
            return {
              ok: false,
              reason: 'request_expired',
              message: rec.resumeHint ?? buildResumeHint(this.sessionKey, rec.title ?? undefined, rec.state === 'expired_unparkable'),
            };
          }
          if (rec.state === 'resolved') {
            return { ok: false, reason: 'already_resolved' };
          }
          if (this.resolvedIds.has(requestId)) {
            return { ok: false, reason: 'already_resolved' };
          }
          const priorResolved = this.o.hub.log.lookupRequest?.({ sessionKey: this.sessionKey, requestId, resolvedOnly: true });
          return { ok: false, reason: priorResolved ? 'already_resolved' : 'unknown_request' };
        }
      }
      const expired = !this.nonExpiredResolvedIds.has(requestId)
        ? this.o.lookupExpiredRequest?.({ sessionKey: this.sessionKey, requestId })
        : undefined;
      if (expired) {
        return { ok: false, reason: 'request_expired', message: expired.resumeHint };
      }
      return { ok: false, reason: this.resolvedIds.has(requestId) ? 'already_resolved' : 'unknown_request' };
    }
    if (expectedTurnKey !== undefined && requestTurnKey(p.turnId, p.openedAt) !== expectedTurnKey) {
      return { ok: false, reason: byOverride ? 'grant_expired' : 'already_resolved' };
    }
    // Local adopting harness hydrated request not yet confirmed by harness re-offer: refuse
    // retryably instead of settling a potentially dead request or losing a secret answer (RS-7, RQ-1).
    if (p.confirmed === false && !this.isDurableBinding()) {
      return { ok: false, reason: 'request_reattaching' };
    }
    let by: ResolvedBy;
    const whereRaw = sanitizeWhere(origin.adapter);
    const whereObj = whereRaw ? { where: whereRaw } : {};
    if (byOverride !== undefined) {
      if (typeof byOverride === 'object' && byOverride.kind === 'agent') {
        if (p.resolver.kind !== 'agent') {
          return { ok: false, reason: 'grant_expired' };
        }
        if (origin.principal?.id !== `session:${p.resolver.sessionKey}`) {
          return { ok: false, reason: 'grant_expired' };
        }
        if (classifyRequestRisk(p.body) === 'high' || p.body.kind === 'permissions' || p.body.requireHuman === true) {
          return { ok: false, reason: 'high_risk_human_only' };
        }
        if (decision.kind === 'allow_session' || decision.kind === 'native') {
          return { ok: false, reason: 'decision_not_allowed' };
        }
      }
      by = byOverride;
    } else if (onBehalfOf !== undefined) {
      // A host relays a principal's answer: only a host connection may (system origin through the host adapter;
      // the gateway checks this too), and a human request still checks the principal.
      if (origin.kind !== 'system' || origin.adapter !== 'host' || !onBehalfOf) return { ok: false, reason: 'not_eligible' };
      const via = origin.principal?.id ?? origin.via;
      if (p.resolver.kind === 'human') {
        if (!p.resolver.principals.includes(onBehalfOf)) return { ok: false, reason: 'not_eligible' };
        by = { kind: 'human', id: onBehalfOf, via, ...whereObj };
      } else if (p.resolver.kind === 'agent') {
        if (!this.canPreemptAgentRequest(p.resolver, onBehalfOf)) return { ok: false, reason: 'not_eligible' };
        by = { kind: 'human', id: onBehalfOf, via, ...whereObj };
      } else if (p.resolver.kind === 'host') by = { kind: 'host', id: onBehalfOf, via, ...whereObj };
      else return { ok: false, reason: 'not_awaiting_resolve' };
    } else if (p.resolver.kind === 'human') {
      const id = origin.principal?.id;
      const answerableScreenCard = p.screen === true && p.inTerminal !== true;
      if (!id || (!p.resolver.principals.includes(id) && !(answerableScreenCard && (await this.canAnswerScreen(origin))))) {
        return { ok: false, reason: 'not_eligible' };
      }
      by = { kind: 'human', id, ...whereObj };
    } else if (p.resolver.kind === 'agent') {
      // Owner preemption (`RQ-8`): an eligible owner may directly answer a `pending_agent` request.
      const id = origin.principal?.id;
      if (origin.kind !== 'human' || !id || !this.canPreemptAgentRequest(p.resolver, id, origin)) {
        return { ok: false, reason: 'not_eligible' };
      }
      by = { kind: 'human', id, ...whereObj };
    } else if (p.resolver.kind === 'host') {
      if (origin.kind !== 'system') return { ok: false, reason: 'not_eligible' };
      by = { kind: 'host', ...(origin.principal ? { id: origin.principal.id } : {}), ...whereObj };
    } else return { ok: false, reason: 'not_awaiting_resolve' };
    if (!decisionAllowed(p.body, decision)) return { ok: false, reason: 'decision_not_allowed' };
    const settled = await this.settle(requestId, decision, by, reason, note);
    return settled ? { ok: true } : { ok: false, reason: 'not_eligible' };
  }
}

function clipPassUpNote(raw: string, maxChars: number): string | undefined {
  const cleaned = raw.replace(/\r\n?/g, '\n').trim();
  if (!cleaned) return undefined;
  return cleaned.length > maxChars ? `${cleaned.slice(0, Math.max(0, maxChars - 1))}…` : cleaned;
}

function formatPassUpHumanNote(existingNote: string | undefined, passUp: RequestPassUp): string {
  const header = `Passed up by ${passUp.by} (${passUp.reason})`;
  const detail = passUp.note ? `${header}: ${passUp.note}` : header;
  const combined = existingNote ? `${existingNote} — ${detail}` : detail;
  return combined.length > 500 ? `${combined.slice(0, 499)}…` : combined;
}

function sanitizeWhere(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw.trim().replace(/[^A-Za-z0-9._:@/-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 64);
  return cleaned.length > 0 ? cleaned : undefined;
}

function decisionAllowed(b: BodyOf<'request.opened'>, d: Decision): boolean {
  if (d.kind === 'allow_session' && !b.allowAlways) return false;
  return b.allowedDecisions.length === 0 || b.allowedDecisions.includes(d.kind);
}

/** Max safe 32-bit signed integer delay for `setTimeout` (~24.8 days). */
const MAX_TIMER_MS = 2_147_483_647;

function formatAssumedDefaults(req: BodyOf<'request.opened'>, answers: Record<string, string | string[]>): string {
  const qs = req.questions ?? [];
  if (!qs.length) {
    return Object.entries(answers)
      .map(([k, v]) => `${k} = ${Array.isArray(v) ? v.join(', ') : v}`)
      .join('; ');
  }
  return qs
    .map((q) => {
      const v = answers[q.id];
      const formatted = Array.isArray(v) ? v.join(', ') : String(v ?? '');
      const label = q.header || q.text || q.id;
      return `${label}: ${formatted}`;
    })
    .join('; ');
}

/** HC-7: an item's `tool` stays only where it is asked for (`LaneOptions.itemTool`). */
function withoutTool(e: HarnessEvent, keep: boolean): HarnessEvent {
  const b = e.body;
  if (keep || (b.t !== 'item.started' && b.t !== 'item.completed') || b.item.tool === undefined) return e;
  const { tool: _tool, ...item } = b.item;
  return { ...e, body: { ...b, item } };
}

function audienceFor(r: Resolver, fallback: SessionEvent['audience']): SessionEvent['audience'] {
  return r.kind === 'human' || r.kind === 'host' ? 'approval' : fallback === 'approval' ? 'status' : fallback;
}

function visibilityOf(e: HarnessEvent): Visibility {
  if (e.audience === 'internal') return 'internal';
  if (e.body.t === 'native' || e.level === 'debug') return 'operators';
  return 'participants';
}

/**
 * Principal of an admitted input; inputs that arrived via a watch also carry the
 * record itself, so the target session's log shows what arrived and from where.
 */
/** `turn.completed` error code of a turn the harness's idle deadline ended (HC-8): its unconsumed inputs are re-queued. */
export const STALL_REQUEUE_CODE = 'idle_timeout';

/** A terminal agent's pane refused typed input (observe-only §5.3): the input waits for its next idle signal. */
export const AGENT_BLOCKED = 'agent_blocked';

/** The reason a steer fell back to the queue (`trySteer`, its notice), as `input.admitted.queuedWhy`. */
const STEER_DEGRADED: Readonly<Record<string, QueuedWhy>> = {
  unsupported: 'harness',
  not_steerable: 'harness',
  not_turn_owner: 'not_owner',
  turn_starting: 'starting',
  stale: 'turn_changed',
  no_active_turn: 'turn_changed',
  profile_change: 'profile',
};
/** How long a pane-hosted session keeps trying a refused input (session-placement §5.2). */
export const BLOCKED_RETRY_MS = 10 * 60_000;
/** Grace window (ms) after local adopting harness reopen before withdrawing unconfirmed hydrated requests. */
export const UNCONFIRMED_REQUEST_GRACE_MS = 2_000;
/** `input.rejected` reason prefix: the lane closed (stop, restart, detach) with the input still queued. */
export const LANE_CLOSED = 'lane_closed';
/** `input.rejected` reason: an earlier host process left the input unsettled (a crash, or its turn was never adopted). */
export const HOST_RESTARTED = 'host_restarted';
/** `input.rejected` reason prefix: the input waited for an away harness longer than it may (`HarnessAvailability.expireAfterMs`). */
export const AWAY_EXPIRED = 'executor_away_expired';

/** Records grouped by reply route, in order of first appearance. */
function byRoute(inputs: InputRecord[]): { route: ReplyRoute | null; ids: string[] }[] {
  const groups = new Map<string, { route: ReplyRoute | null; ids: string[] }>();
  for (const i of inputs) {
    const k = i.replyRoute ? routeKey(i.replyRoute) : '-';
    const g = groups.get(k) ?? { route: i.replyRoute, ids: [] };
    g.ids.push(i.inputId);
    groups.set(k, g);
  }
  return [...groups.values()];
}

/** Same content, reply route and context: a context input delivered again, not revised. */
function sameContent(a: InputRecord, b: InputRecord): boolean {
  return JSON.stringify([a.content, a.replyRoute, a.channelContext]) === JSON.stringify([b.content, b.replyRoute, b.channelContext]);
}

/** Live delegations kept waiting for the turn the harness starts for them. */
const MAX_HANDOFFS = 32;

/** A definitive steer refusal can restore the same id to the queue. Only the last disposition
 *  after a steer owns it. An earlier queued admission of a turn's starting input is unrelated. */
function addOpenSteers(ids: Set<string>, events: SessionEvent[], turnId: string): void {
  const steers = new Set<string>();
  for (const e of events) {
    const b = e.body;
    if (b.t !== 'input.admitted') continue;
    if (b.disposition === 'steer' && e.turnId === turnId) {
      steers.add(b.inputId);
      ids.add(b.inputId);
    } else if ((b.disposition === 'queued' || b.disposition === 'new_turn') && steers.delete(b.inputId)) {
      ids.delete(b.inputId);
    }
  }
}

/** Inputs of `turnId` (started with `inputIds`, plus any steered into it) with no consumed / rejected / cancelled record. Excludes handed context-only inputs and synthetic omission markers. */
function unsettledInputsOf(events: SessionEvent[], turnId: string, inputIds: string[]): string[] {
  const ids = new Set(inputIds.filter((id) => !id.startsWith('ctxo_')));
  const observeOnly = new Set<string>();
  const dispatched = new Set<string>();
  for (const e of events) {
    const b = e.body;
    if (b.t === 'input.admitted') {
      if (b.disposition === 'observe_only') observeOnly.add(b.inputId);
      else dispatched.add(b.inputId);
    }
  }
  addOpenSteers(ids, events, turnId);
  for (const id of [...ids]) {
    if (dispatched.has(id)) continue;
    const base = id.replace(/@\d+$/, '');
    if (observeOnly.has(id) || (!dispatched.has(base) && observeOnly.has(base))) ids.delete(id);
  }
  for (const e of events) {
    const b = e.body;
    if (b.t === 'input.consumed' || b.t === 'input.rejected' || b.t === 'input.cancelled') for (const id of b.inputIds) ids.delete(id);
  }
  return [...ids];
}

/** Fast-start equivalent of `unsettledInputsOf`: scans only `seq >= turnStartSeq` and resolves `observe_only` vs `dispatched` membership via `session_inputs`. */
function unsettledInputsOfFast(
  tailEvents: SessionEvent[],
  log: SessionLog,
  sessionKey: string,
  turnId: string,
  inputIds: string[],
): string[] {
  const ids = new Set(inputIds.filter((id) => !id.startsWith('ctxo_')));
  addOpenSteers(ids, tailEvents, turnId);
  if (ids.size > 0) {
    const candidates = new Set<string>();
    for (const id of ids) {
      candidates.add(id);
      const base = id.replace(/@\d+$/, '');
      if (base !== id) candidates.add(base);
    }
    const meta = log.inputMeta!(sessionKey, [...candidates]);
    for (const id of [...ids]) {
      const m = meta.get(id);
      if (m?.hasDispatched) continue;
      const base = id.replace(/@\d+$/, '');
      const mb = meta.get(base);
      if (m?.hasObserve || (!mb?.hasDispatched && mb?.hasObserve)) ids.delete(id);
    }
  }
  for (const e of tailEvents) {
    const b = e.body;
    if (b.t === 'input.consumed' || b.t === 'input.rejected' || b.t === 'input.cancelled') {
      for (const id of b.inputIds) ids.delete(id);
    }
  }
  return [...ids];
}

/**
 * Inputs an earlier host process admitted and never started, consumed, rejected or
 * cancelled (`snapshot.queued`) for sessions that will not restore their queue (ended sessions,
 * removed agents, observed sessions whose observe adapter did not restore queued inputs):
 * records `input.rejected` with `reason` (default `host_restarted`) so no ghost IDs remain
 * in `snapshot.queued` (RS-6). Inputs of an open turn are left to that turn.
 * Returns the ids rejected.
 */
export function settleLeftoverInputs(hub: Hub, sessionKey: string, reason: string = HOST_RESTARTED): string[] {
  const snap = hub.snapshot(sessionKey);
  const ids = snap.queued.filter((id) => !snap.turn?.inputIds.includes(id));
  if (!ids.length) return [];
  hub.append(sessionKey, { ts: Date.now(), level: 'primary', audience: 'status', durability: 'durable', body: { t: 'input.rejected', inputIds: ids, reason } });
  return ids;
}

/**
 * Open requests left in `snapshot.pendingRequests` for sessions that cannot open a lane
 * (ended sessions, removed agents): emit explicit `request.resolved` (`decision: null`,
 * `by: 'runtime_cancelled'`, `reason`) so no ghost pending requests remain (`RS-7`, `RQ-2`).
 */
export function withdrawLeftoverRequestsFromLog(hub: Hub, sessionKey: string, reason: string = HOST_RESTARTED): string[] {
  const snap = hub.snapshot(sessionKey);
  if (!snap.pendingRequests.length) return [];
  const ids: string[] = [];
  for (const req of snap.pendingRequests) {
    const meta = snap.pendingMeta?.[req.requestId];
    const audience = req.resolver ? audienceFor(req.resolver, 'approval') : 'approval';
    hub.append(sessionKey, {
      ts: Date.now(),
      ...(meta?.turnId !== undefined ? { turnId: meta.turnId } : {}),
      level: 'primary',
      audience,
      durability: 'durable',
      body: { t: 'request.resolved', requestId: req.requestId, decision: null, by: 'runtime_cancelled', reason },
    });
    ids.push(req.requestId);
  }
  return ids;
}

function pid(i: InputRecord): { principalId?: string; input?: InputRecord } {
  const id = principalId(i);
  // Watched inputs, agent inputs (with a cause), and delegated review inputs (with a delegationChain) keep their record in the log.
  return { ...(id === undefined ? {} : { principalId: id }), ...(i.channelContext.watch !== undefined || i.cause || i.delegationChain?.length ? { input: i } : {}) };
}

/**
 * A flag the turn that produced `i` had (agent-messaging §4.7): an input relayed by an agent
 * carries it whether it triggers a turn or is handed as context. An agent principal (stamped
 * by the daemon, or recovered from the outbound index) is not external by itself; what it
 * carries still counts, so relaying never launders a source.
 */
const carried = (i: InputRecord, k: 'external' | 'watched' | 'group') => i.cause?.carried?.[k] === true;

/** Arrived through a watch (context, trigger), is a digest of watched items, or relays a watched turn. */
const isWatched = (i: InputRecord) => i.channelContext.watch !== undefined || carried(i, 'watched');

const isGroup = (i: InputRecord) => {
  const k = i.channelContext.conversationKind;
  return (typeof k === 'string' && GROUPISH.has(k)) || i.channelContext.watchGroup === true || carried(i, 'group');
};

/** Characters of content counted against `context.maxChars` (a media block counts as a short label). */
function charsOf(content: InputRecord['content']): number {
  let n = 0;
  for (const b of content) {
    switch (b.type) {
      case 'text':
      case 'quote':
      case 'transcript':
        n += b.text.length;
        break;
      case 'ref':
        n += b.uri.length + (b.title?.length ?? 0);
        break;
      case 'event':
        n += b.name.length + JSON.stringify(b.data).length;
        break;
      default:
        n += 32;
    }
  }
  return n;
}

/** Content cut to `max` characters in all (text-like blocks are clipped, the rest dropped once over). */
function clipContent(content: InputRecord['content'], max: number): InputRecord['content'] {
  let left = max;
  const out: InputRecord['content'] = [];
  for (const b of content) {
    if (left <= 0) break;
    if (b.type === 'text' || b.type === 'quote' || b.type === 'transcript') {
      const text = b.text.length > left ? `${b.text.slice(0, Math.max(0, left - 1))}…` : b.text;
      left -= text.length;
      out.push({ ...b, text });
    } else {
      const n = charsOf([b]);
      if (n > left) break;
      left -= n;
      out.push(b);
    }
  }
  return out;
}

function errMsg(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** A frames transport's inbound frames without the video ones (for a live that does not take video). */
async function* audioOnly(frames: AsyncIterable<LiveFrame>): AsyncIterable<LiveFrame> {
  for await (const f of frames) if (f.kind !== 'video') yield f;
}

/** `startLive` was given a transport the harness's live does not take (nothing was started). */
export class LiveTransportError extends Error {
  override name = 'LiveTransportError';
}
