import { asyncQuestions, questionAnswer, questionCard, questionReplies, questionReply, type AsyncQuestion } from './questions.js';
import type {
  Audience,
  Body,
  BodyOf,
  CapturedItemDiff,
  Decision,
  HarnessEvent,
  HarnessLive,
  HarnessOpenArgs,
  HarnessSession,
  HarnessSessionStarted,
  InputRecord,
  ItemSummary,
  Level,
  LiveStartArgs,
  RunSpec,
  SteerResult,
  TurnEnd,
} from '@agents-io/protocol';
import { blockedNotice, PrefaceMemo } from '@agents-io/protocol';
import { codexOutputBlock, codexSandboxed } from './blocked.js';
import type { RequestId } from './generated/RequestId.js';
import type { CollaborationMode } from './generated/CollaborationMode.js';
import type { ThreadStatus } from './generated/v2/ThreadStatus.js';
import type { TurnError } from './generated/v2/TurnError.js';
import type { TurnStartParams } from './generated/v2/TurnStartParams.js';
import type { SandboxMode } from './generated/v2/SandboxMode.js';
import type { TurnStartResponse } from './generated/v2/TurnStartResponse.js';
import type { TurnSteerParams } from './generated/v2/TurnSteerParams.js';
import type { TurnSteerResponse } from './generated/v2/TurnSteerResponse.js';
import type { TurnInterruptParams } from './generated/v2/TurnInterruptParams.js';
import type { ThreadUnsubscribeParams } from './generated/v2/ThreadUnsubscribeParams.js';
import type { ThreadResumeParams } from './generated/v2/ThreadResumeParams.js';
import type { ThreadResumeResponse } from './generated/v2/ThreadResumeResponse.js';
import type { ThreadTurnsListParams } from './generated/v2/ThreadTurnsListParams.js';
import type { ThreadTurnsListResponse } from './generated/v2/ThreadTurnsListResponse.js';
import type { ErrorNotification } from './generated/v2/ErrorNotification.js';
import type { ThreadStatusChangedNotification } from './generated/v2/ThreadStatusChangedNotification.js';
import type { ThreadTokenUsageUpdatedNotification } from './generated/v2/ThreadTokenUsageUpdatedNotification.js';
import type { TurnStartedNotification } from './generated/v2/TurnStartedNotification.js';
import type { TurnCompletedNotification } from './generated/v2/TurnCompletedNotification.js';
import type { TurnDiffUpdatedNotification } from './generated/v2/TurnDiffUpdatedNotification.js';
import type { TurnPlanUpdatedNotification } from './generated/v2/TurnPlanUpdatedNotification.js';
import type { ItemStartedNotification } from './generated/v2/ItemStartedNotification.js';
import type { ItemCompletedNotification } from './generated/v2/ItemCompletedNotification.js';
import type { AgentMessageDeltaNotification } from './generated/v2/AgentMessageDeltaNotification.js';
import type { ReasoningSummaryTextDeltaNotification } from './generated/v2/ReasoningSummaryTextDeltaNotification.js';
import type { ReasoningTextDeltaNotification } from './generated/v2/ReasoningTextDeltaNotification.js';
import type { McpToolCallProgressNotification } from './generated/v2/McpToolCallProgressNotification.js';
import type { ServerRequestResolvedNotification } from './generated/v2/ServerRequestResolvedNotification.js';
import type { ModelReroutedNotification } from './generated/v2/ModelReroutedNotification.js';
import type { ItemGuardianApprovalReviewStartedNotification } from './generated/v2/ItemGuardianApprovalReviewStartedNotification.js';
import type { ItemGuardianApprovalReviewCompletedNotification } from './generated/v2/ItemGuardianApprovalReviewCompletedNotification.js';
import type { GuardianApprovalReviewAction } from './generated/v2/GuardianApprovalReviewAction.js';
import type { ThreadInjectItemsParams } from './generated/v2/ThreadInjectItemsParams.js';
import { declineFor, isApprovalMethod, openedFor, responseFor, UnsupportedDecisionError, type ApprovalMethod } from './approvals.js';
import {
  asCompleted,
  displayCommand,
  asStarted,
  extractCodexFilePatches,
  decodeClientId,
  diffStats,
  encodeClientId,
  errorCode,
  FALLBACK_PROFILE,
  planSteps,
  renderInputs,
  resolveProfile,
  sandboxPolicyOf,
  summarizeItem,
  turnEnd,
  turnError,
  turnStatus,
  type CodexProfile,
  type MediaResolver,
} from './map.js';
import { AsyncQueue } from './queue.js';
import { RpcError, type RpcClient } from './rpc.js';

/** Per-session options, read from `HarnessOpenArgs.options`. */
export interface CodexOpenOptions {
  /** agents-io profile name → Codex approval/sandbox settings. Built in: `bypass` (never ask, danger-full-access: YOLO). */
  profiles?: Record<string, CodexProfile>;
  /** Extra Codex config overrides for thread/start / thread/resume (same keys as config.toml). */
  config?: Record<string, unknown>;
  resolveMedia?: MediaResolver;
  /** Prefix each input with a one-line `[sender …]` context line (default true). */
  preface?: boolean;
  baseInstructions?: string;
  developerInstructions?: string;
  ephemeral?: boolean;
  /**
   * Realtime voice on the thread (decision 11). Set by the harness when the connection
   * opted into the experimental API; per-session options can turn it off.
   */
  live?: boolean;
  /** Name the host MCP endpoint is mounted under (default `agents_io`). */
  mcpServerName?: string;
  /**
   * `mcp_servers.<name>.default_tools_approval_mode` for the host endpoint: `approve`
   * (default; the host checks destinations itself), `auto`, `prompt`, `writes`, or null to leave Codex's default.
   */
  mcpApprovalMode?: 'auto' | 'prompt' | 'writes' | 'approve' | null;
  /**
   * Internal: when true, `open()` only adopts a running turn on an already-running Unix
   * `app-server` and fails fast instead of spawning a new server or non-adopted session.
   */
  adoptOnly?: boolean;
}

interface Turn {
  questions: Map<string, { question: AsyncQuestion; sending?: string; resolved?: boolean }>;
  turnId: string;
  run?: RunSpec;
  initiator: Initiator;
  codexTurnId?: string;
  bound: Promise<string | undefined>;
  bind(id: string | undefined): void;
  startInputs: string[];
  steerInputs: Set<string>;
  consumed: Set<string>;
  openItems: Map<string, ItemSummary>;
  itemAudience: Map<string, Audience>;
  /** Reasoning item → which delta stream it uses and the last part index seen. */
  reasoning: Map<string, { kind: 'summary' | 'raw'; part: number }>;
  usage?: unknown;
  error?: TurnError;
  lastAnswer?: { itemId: string; text: string };
  lastDiff?: string;
  /** Events may have been missed (connection dropped, or adopted after a host restart). */
  gap?: boolean;
  done: boolean;
  finished: Promise<void>;
  finish(): void;
}

interface PendingRequest {
  rpcId: RequestId;
  method: ApprovalMethod;
  params: unknown;
  turnId?: string;
  /** Not yet re-sent by Codex since the last reconnect. */
  unconfirmed?: boolean;
  /** Answered while the connection was down; sent when Codex replays the request. */
  answer?: Decision;
}

/** What survives a host restart for a turn still running in a detached app-server. */
export interface TurnSnapshot {
  turnId: string;
  codexTurnId: string;
  run?: RunSpec;
  initiator?: Initiator;
  startInputs: string[];
  steerInputs: string[];
  consumed: string[];
}

interface Applied {
  model?: string;
  effort?: string;
  profile: string;
  /** The session's own approval policy and sandbox the thread has now (`ownPerms`): `''` (or absent) when it has the profile's. */
  perms?: string;
}

/**
 * Feature `session.create.settings`: the approval policy and sandbox a run's own settings set
 * (`approval_policy`, `sandbox_mode`), as one string (`''`: none, the profile's apply). A turn whose
 * run carries others than the thread has sends them all, so a turn without the owner's (another
 * agent's, a channel's) never runs under the owner's sandbox or approval policy.
 */
export function ownPerms(run: RunSpec | undefined): string {
  const s = run?.settings;
  const approval = typeof s?.approval_policy === 'string' ? s.approval_policy : undefined;
  const sandbox = typeof s?.sandbox_mode === 'string' ? s.sandbox_mode : undefined;
  return approval === undefined && sandbox === undefined ? '' : JSON.stringify([approval ?? null, sandbox ?? null]);
}

/** Hooks into the shared app-server connection, implemented by CodexHarness. */
export interface SessionHost {
  readonly rpc: RpcClient;
  detach(session: CodexSession): void;
  /** Persist (or clear, with undefined) the running turn so a restarted host can adopt it. */
  saveTurn?(threadId: string, snap: TurnSnapshot | undefined): void;
}

type Extra = Partial<Omit<HarnessEvent, 'body' | 'ts'>>;
type Initiator = 'host' | 'harness' | 'foreign';

/** Realtime voice running on the thread (experimental `thread/realtime/*`, protocol v3). */
interface LiveState {
  liveId: string;
  /** Waits for `thread/realtime/sdp` (the answer to the far side's offer). */
  answer?: { resolve(sdp: string): void; reject(e: Error): void };
  /** A delegation waiting for the turn Codex starts for it. */
  handoff?: { inputId: string };
  /** The run delegated turns begin under (`LiveStartArgs.delegationRun`), kept as the thread's default while the live runs. */
  delegation?: RunSpec;
  ended: boolean;
}

/** How long `live.start` waits for Codex's SDP answer. */
const LIVE_ANSWER_TIMEOUT_MS = 30_000;

const EPHEMERAL = new Set<Body['t']>(['text.delta', 'item.progress', 'headline']);

export class CodexSession implements HarnessSession {
  private readonly queue = new AsyncQueue<HarnessEvent>();
  readonly events: AsyncIterable<HarnessEvent> = this.queue;
  private active: Turn | undefined;
  private requests = new Map<string, PendingRequest>();
  private clientIds = new Map<string, string[]>();
  /** What the model was already shown in input prefaces; reset when it may have lost it. */
  private memo = new PrefaceMemo();
  private state: BodyOf<'session.state'>['state'] | undefined;
  /** The thread's commands run in a sandbox (the last permissions sent): only then is an EPERM the sandbox's. */
  private sandboxed: boolean | undefined;
  private closed = false;
  private finishedCodexTurns = new Set<string>();
  /** File paths of fileChange items, for approval previews. */
  private fileItems = new Map<string, string[]>();
  private liveState: LiveState | undefined;
  /** A `thread/settings/update` in flight: turn/start waits for it, so its overrides are computed against what the thread has. */
  private settling: Promise<void> = Promise.resolve();
  readonly live?: HarnessLive;
  readonly started?: HarnessSessionStarted;
  private readonly itemDiffListeners = new Set<(diff: CapturedItemDiff) => void>();

  onItemDiff(cb: (diff: CapturedItemDiff) => void): () => void {
    this.itemDiffListeners.add(cb);
    return () => this.itemDiffListeners.delete(cb);
  }

  constructor(
    private readonly host: SessionHost,
    readonly threadId: string,
    private readonly args: HarnessOpenArgs,
    private readonly opts: CodexOpenOptions,
    private applied: Applied,
    adopt?: TurnSnapshot,
    started?: HarnessSessionStarted,
  ) {
    if (started) this.started = started;
    this.emit({ t: 'session.bound', nativeId: threadId }, { level: 'detail' });
    if (opts.live) {
      this.live = {
        start: (a) => this.liveStart(a),
        say: (text) => this.liveRequest('thread/realtime/appendSpeech', { threadId: this.threadId, text }),
        stop: () => this.liveStop(),
      };
    }
    if (adopt) {
      const t = this.newTurn(adopt.turnId, adopt.run, adopt.startInputs, adopt.initiator ?? 'host');
      t.bind(adopt.codexTurnId);
      for (const id of adopt.steerInputs) t.steerInputs.add(id);
      for (const id of adopt.consumed) t.consumed.add(id);
      for (const ids of [adopt.startInputs, ...adopt.steerInputs.map((i) => [i])]) this.clientIds.set(encodeClientId(ids), ids);
      t.gap = true;
      this.active = t;
      this.emit(
        { t: 'turn.adopted', turnId: adopt.turnId, nativeTurnId: adopt.codexTurnId, inputIds: [...adopt.startInputs, ...adopt.steerInputs], ...(adopt.run ? { run: adopt.run } : {}) },
        { turnId: adopt.turnId },
      );
    }
  }

  /** Turn id of a turn adopted from a previous host process, if any. */
  adoptedTurnId(): string | undefined {
    return this.active?.gap ? this.active.turnId : undefined;
  }

  nativeId(): string {
    return this.threadId;
  }

  workerPid(): number | undefined {
    return this.host.rpc.pid;
  }

  // ---- commands ---------------------------------------------------------------

  async startTurn(turnId: string, inputs: InputRecord[], run?: RunSpec): Promise<void> {
    if (this.closed) throw new Error('codex session is closed');
    if (this.active) throw new Error(`turn ${this.active.turnId} is still active`);
    const effective = run ?? this.args.run;
    const t = this.newTurn(turnId, effective, inputs.map((i) => i.inputId));
    this.active = t;
    this.emit(
      { t: 'turn.started', turnId, inputIds: t.startInputs, replyRoute: inputs[0]?.replyRoute ?? null, run: effective, initiator: 'host' },
      { turnId },
    );

    const clientUserMessageId = encodeClientId(t.startInputs);
    this.clientIds.set(clientUserMessageId, t.startInputs);
    try {
      const input = await renderInputs(inputs, { resolveMedia: this.opts.resolveMedia, preface: this.opts.preface, memo: this.memo });
      await this.settling;
      // collaborationMode is in Codex's experimental schema (unchanged from 0.160 to 0.171);
      // the checked-in stable TurnStartParams generator omits that one field.
      const params: TurnStartParams & { collaborationMode?: CollaborationMode } = {
        threadId: this.threadId,
        input,
        clientUserMessageId,
        ...this.overrides(effective),
        ...(effective.mode ? { collaborationMode: {
          mode: effective.mode,
          settings: {
            model: effective.model && effective.model !== 'default' ? effective.model : (this.applied.model ?? effective.model),
            reasoning_effort: (effective.effort ?? this.applied.effort ?? null) as CollaborationMode['settings']['reasoning_effort'],
            developer_instructions: null,
          },
        } } : {}),
      };
      const res = await this.host.rpc.request<TurnStartResponse>('turn/start', params);
      this.applied = { model: effective.model || this.applied.model, effort: effective.effort ?? this.applied.effort, profile: effective.profile, perms: ownPerms(effective) };
      if (!t.codexTurnId) t.bind(res.turn.id);
      this.saveTurn(t);
    } catch (e) {
      t.bind(undefined);
      this.memo.reset();
      if (t.done) return;
      const unknown = !(e instanceof RpcError);
      this.finishTurn(t, unknown ? 'ambiguous' : 'failed', {
        code: unknown ? 'harness_unreachable' : 'turn_start_rejected',
        retryable: false,
        message: (e as Error).message,
      });
    }
  }

  steerQueued(inputs: InputRecord[], expectedTurnId: string): Promise<SteerResult> {
    return this.steer(inputs, expectedTurnId, true);
  }

  async steer(inputs: InputRecord[], expectedTurnId: string, queued = false): Promise<SteerResult> {
    const t = this.active;
    if (!t || t.done) return 'no_active_turn';
    if (t.turnId !== expectedTurnId) return 'stale';
    const codexTurnId = await t.bound;
    if (!codexTurnId || t.done) return 'no_active_turn';
    const ids = inputs.map((i) => i.inputId);
    const clientUserMessageId = encodeClientId(ids);
    this.clientIds.set(clientUserMessageId, ids);
    for (const id of ids) t.steerInputs.add(id);
    const rollback = () => {
      this.memo.reset();
      for (const id of ids) t.steerInputs.delete(id);
      this.clientIds.delete(clientUserMessageId);
    };
    let params: TurnSteerParams;
    try {
      const input = await renderInputs(inputs, { resolveMedia: this.opts.resolveMedia, preface: this.opts.preface, memo: this.memo });
      if (queued && (this.active !== t || t.done || this.requests.size || [...t.questions.values()].some((question) => !question.resolved))) {
        rollback();
        return 'not_steerable';
      }
      params = { threadId: this.threadId, expectedTurnId: codexTurnId, clientUserMessageId, input };
    } catch (e) {
      rollback();
      if (queued) return 'not_steerable';
      throw e;
    }
    try {
      const response = await this.host.rpc.request<TurnSteerResponse>('turn/steer', params);
      if (queued && response?.turnId !== codexTurnId) throw new Error('Unconfirmed steer turn');
      this.saveTurn(t);
      return 'steered';
    } catch (e) {
      if (queued && !classifySteerError(e)) {
        this.memo.reset();
        if (!t.done) this.saveTurn(t);
        throw e;
      }
      if (!(e instanceof RpcError)) {
        if (t.done) return 'unconfirmed';
        // Outcome unknown (timed out, connection lost): Codex may have taken it. Keep the
        // inputs on the turn so a later userMessage echo of the clientId still counts them as
        // consumed; whatever is never echoed is unconsumed at turn end and reconciled there.
        this.memo.reset();
        this.saveTurn(t);
        this.emit(
          { t: 'notice', code: 'continuity', message: `codex steer of ${ids.join(', ')} unconfirmed (${(e as Error).message})` },
          { turnId: t.turnId, level: 'detail' },
        );
        return 'unconfirmed';
      }
      const r = classifySteerError(e);
      rollback();
      if (r) return r;
      if (t.done) return 'no_active_turn';
      throw e;
    }
  }

  async interrupt(turnId: string): Promise<void> {
    const t = this.active;
    if (!t || t.turnId !== turnId || t.done) return;
    const codexTurnId = await t.bound;
    if (!codexTurnId || t.done) return;
    const params: TurnInterruptParams = { threadId: this.threadId, turnId: codexTurnId };
    try {
      await this.host.rpc.request('turn/interrupt', params);
    } catch (e) {
      // "no active turn to interrupt": it ended on its own; turn/completed reports how.
      if (!(e instanceof RpcError)) throw e;
    }
  }

  async respond(requestId: string, decision: Decision): Promise<void> {
    const turn = this.active;
    const pending = turn?.questions.get(requestId);
    if (pending && turn?.codexTurnId && !turn.done && !pending.resolved && !pending.sending) {
      const answer = questionAnswer(decision);
      pending.sending = answer;
      const params: TurnSteerParams = {
        threadId: this.threadId, expectedTurnId: turn.codexTurnId,
        input: [{ type: 'text', text: questionReply(pending.question, answer), text_elements: [] }],
      };
      try {
        await this.host.rpc.request('turn/steer', params);
      } catch (error) {
        if (pending.resolved) return;
        if (error instanceof RpcError) delete pending.sending;
        throw error;
      }
      this.resolveQuestion(turn, requestId, answer);
      return;
    }
    const r = this.requests.get(requestId);
    if (!r || r.answer) throw new Error(`unknown or already resolved request ${requestId}`);
    r.answer = decision;
    // Connection down (reconnecting), or back but the request not yet replayed: a write now
    // may be lost. Codex replays the request on the new connection and the answer goes out
    // then (onServerRequest); until then it is not resolved.
    if (this.host.rpc.closed === undefined && !r.unconfirmed) await this.sendAnswer(requestId, r, decision);
  }

  private resolveQuestion(turn: Turn, requestId: string, answer?: string): void {
    const pending = turn.questions.get(requestId);
    if (!pending || pending.resolved) return;
    pending.resolved = true;
    this.emit({
      t: 'request.resolved', requestId,
      decision: answer === undefined ? null : { kind: 'answer', answers: { answer } },
      by: answer === undefined ? { kind: 'harness' } : pending.sending === answer ? { kind: 'host' } : { kind: 'human', where: 'terminal' },
    }, { turnId: turn.turnId, audience: 'approval' });
  }

  private async sendAnswer(requestId: string, r: PendingRequest, decision: Decision): Promise<void> {
    let answer: { result: unknown; interrupt: boolean };
    let unreadable: Error | undefined;
    try {
      answer = responseFor(r.method, r.params, decision);
    } catch (e) {
      const decline = declineFor(r.method);
      if (e instanceof UnsupportedDecisionError || decline === undefined) throw e;
      // Params the answer cannot be built from (HC-9): decline, so Codex is answered and the turn goes on.
      answer = { result: decline, interrupt: false };
      unreadable = new Error(`codex ${r.method}: could not answer ${decision.kind} (${(e as Error)?.message ?? String(e)}); declined instead`);
    }
    this.requests.delete(requestId);
    this.host.rpc.respond(r.rpcId, answer.result);
    // The adapter cannot know who decided; the session layer, which called respond, can rewrite `by`.
    const sent: Decision = unreadable ? { kind: 'deny', message: unreadable.message } : decision;
    this.emit({ t: 'request.resolved', requestId, decision: sent, by: { kind: 'host' } }, { turnId: this.liveTurnId(r.turnId), audience: 'approval' });
    if (unreadable) throw unreadable;
    if (answer.interrupt && r.turnId) await this.interrupt(r.turnId);
  }

  async close(reason: string): Promise<void> {
    if (this.closed) return;
    const t = this.active;
    if (t && !t.done) {
      await this.interrupt(t.turnId).catch(() => undefined);
      await Promise.race([t.finished, delay(3000)]);
      if (!t.done) this.finishTurn(t, 'ambiguous', { code: 'session_closed', retryable: false, message: reason });
    }
    if (this.liveState && !this.liveState.ended) {
      await this.liveStop().catch(() => undefined);
      this.liveEnded('session closed');
    }
    this.closed = true;
    const params: ThreadUnsubscribeParams = { threadId: this.threadId };
    await this.host.rpc.request('thread/unsubscribe', params, 5000).catch(() => undefined);
    this.host.detach(this);
    this.queue.close();
  }

  /**
   * Leave without touching the running turn: no interrupt, no unsubscribe. Used
   * when the host shuts down but the app-server (unix transport) keeps running;
   * a later `open({ resume })` adopts the turn from the persisted snapshot.
   */
  detachFromServer(): void {
    if (this.closed) return;
    if (this.active && !this.active.done) this.saveTurn(this.active);
    this.closed = true;
    this.queue.close();
  }

  /**
   * After a new connection to the same app-server: rejoin the thread (Codex
   * replays requests still pending, with the same ids) and settle a turn that
   * ended while we were away.
   */
  async reattach(): Promise<void> {
    if (this.closed) return;
    for (const r of this.requests.values()) r.unconfirmed = true;
    if (this.active) this.active.gap = true;
    const params: ThreadResumeParams = { threadId: this.threadId, excludeTurns: true };
    const res = await this.host.rpc.request<ThreadResumeResponse>('thread/resume', params);
    await this.afterResume(res.thread.status);
    // Replays arrive right after the resume response; whatever is not replayed was answered elsewhere.
    setTimeout(() => {
      for (const [id, r] of this.requests) if (r.unconfirmed) this.cancelRequest(id, { kind: 'harness' });
    }, 2000).unref();
  }

  /** Called once the thread is (re)joined. Settles an adopted or gapped turn if Codex no longer runs it. Returns false if the turn was lost. */
  async afterResume(status: ThreadStatus): Promise<boolean> {
    const t = this.active;
    if (!t || t.done || !t.codexTurnId) return false;
    this.emit({ t: 'notice', code: 'continuity', message: `reattached to codex turn ${t.codexTurnId}; events during the gap were not replayed` }, { turnId: t.turnId, level: 'detail' });
    const list = await this.host.rpc
      .request<ThreadTurnsListResponse>('thread/turns/list', { threadId: this.threadId, limit: 20, sortDirection: 'desc' } satisfies ThreadTurnsListParams)
      .catch(() => undefined);
    if (t.done) return true;
    const turn = list?.data.find((x) => x.id === t.codexTurnId);
    if (turn && turn.status === 'inProgress') {
      for (const item of turn.items) this.questionItem(t, item);
      return true;
    }
    if (!turn) {
      // Active with a turn we cannot see: keep ours unless Codex shows another one running.
      if (status.type === 'active' && !list?.data.some((x) => x.status === 'inProgress')) return true;
      this.finishTurn(t, 'ambiguous', { code: 'turn_lost', retryable: false, message: 'codex no longer knows this turn' });
      return false;
    }
    let st = turnStatus(turn.status);
    if (st === 'completed' && turn.error) st = 'failed';
    for (const item of turn.items) {
      if (item.type === 'userMessage') this.questionItem(t, item);
      if (item.type === 'agentMessage' && !item.questions?.length && item.phase !== 'commentary') t.lastAnswer = { itemId: item.id, text: item.text };
    }
    const error = turn.error && st !== 'completed' ? turnError(turn.error) : undefined;
    this.finishTurn(t, st, error, undefined, turnEnd(st, error));
    return true;
  }

  /** The app-server went away. Whatever was running has an unknown outcome. */
  transportClosed(reason: string): void {
    if (this.closed) return;
    const t = this.active;
    if (t && !t.done) this.finishTurn(t, 'ambiguous', { code: 'harness_exited', retryable: false, message: reason });
    for (const id of [...this.requests.keys()]) this.cancelRequest(id);
    this.liveEnded(`harness exited: ${reason}`);
    this.setState('error');
    this.closed = true;
    this.queue.close();
  }

  // ---- inbound from app-server --------------------------------------------------

  /**
   * A notification never throws out of the mapping (HC-9): one whose shape this adapter does not
   * expect (a newer codex) is recorded as `native` with a detail-level notice, and the session goes on.
   */
  onNotification(method: string, params: unknown): void {
    try {
      this.mapNotification(method, params);
    } catch (e) {
      this.native(method, params, this.liveTurnId(this.active?.turnId));
      this.emit(
        { t: 'notice', code: 'other', message: `codex ${method} has a shape this adapter does not map (${(e as Error)?.message ?? String(e)}); recorded as native` },
        { turnId: this.liveTurnId(this.active?.turnId), level: 'detail' },
      );
    }
  }

  /** Something on this connection that concerns every session on it (a server request without a thread), as `native`. */
  recordNative(method: string, params: unknown): void {
    this.native(method, params);
  }

  /** A notice from the adapter outside any turn (an unverified codex version, decision 17). */
  notice(message: string): void {
    this.emit({ t: 'notice', code: 'other', message }, { level: 'detail' });
  }

  private mapNotification(method: string, params: unknown): void {
    switch (method) {
      case 'turn/started': {
        const p = params as TurnStartedNotification;
        if (!this.turnOrForeign(p.turn.id)) this.native(method, params);
        return;
      }
      case 'turn/completed': {
        const p = params as TurnCompletedNotification;
        const t = this.turnFor(p.turn.id);
        if (!t) return this.native(method, params);
        const err = p.turn.error ?? t.error;
        let status = turnStatus(p.turn.status);
        if (status === 'completed' && err) status = 'failed';
        const error = err && status !== 'completed' ? turnError(err) : undefined;
        this.finishTurn(t, status, error, params, turnEnd(status, error));
        return;
      }
      case 'item/started':
      case 'item/completed':
        return this.onItem(method, params as ItemStartedNotification | ItemCompletedNotification);
      case 'item/agentMessage/delta':
      case 'item/reasoning/summaryTextDelta':
      case 'item/reasoning/textDelta':
      case 'item/commandExecution/outputDelta': {
        const p = params as AgentMessageDeltaNotification;
        const t = this.turnFor(p.turnId);
        if (!t) return this.native(method, params);
        if (method === 'item/agentMessage/delta') {
          this.emit({ t: 'text.delta', delta: p.delta, stream: 'answer' }, { turnId: t.turnId, itemId: p.itemId, audience: t.itemAudience.get(p.itemId) ?? 'answer' });
        } else if (method === 'item/commandExecution/outputDelta') {
          this.emit({ t: 'text.delta', delta: p.delta, stream: 'command_output' }, { turnId: t.turnId, itemId: p.itemId, level: 'detail' });
        } else {
          // Reasoning reaches participants like Claude's thinking (`commentary`, detail level), so
          // process UIs (the Lark thinking bubble) show it. One stream per item (the first seen:
          // summary or raw text), so a model sending both is not shown twice; a new part starts a paragraph.
          const kind = method === 'item/reasoning/summaryTextDelta' ? 'summary' : 'raw';
          let r = t.reasoning.get(p.itemId);
          if (!r) t.reasoning.set(p.itemId, (r = { kind, part: -1 }));
          if (r.kind !== kind) return;
          const part = kind === 'summary' ? (params as ReasoningSummaryTextDeltaNotification).summaryIndex : (params as ReasoningTextDeltaNotification).contentIndex;
          const delta = r.part >= 0 && part !== r.part ? `\n\n${p.delta}` : p.delta;
          r.part = part;
          this.emit({ t: 'text.delta', delta, stream: 'reasoning' }, { turnId: t.turnId, itemId: p.itemId, level: 'detail', audience: 'commentary' });
        }
        return;
      }
      case 'item/mcpToolCall/progress': {
        const p = params as McpToolCallProgressNotification;
        const t = this.turnFor(p.turnId);
        if (!t) return this.native(method, params);
        this.emit({ t: 'item.progress', itemId: p.itemId, text: p.message }, { turnId: t.turnId, itemId: p.itemId, level: 'detail' });
        return;
      }
      case 'turn/plan/updated': {
        const p = params as TurnPlanUpdatedNotification;
        const t = this.turnFor(p.turnId);
        if (!t) return this.native(method, params);
        this.emit({ t: 'plan.updated', steps: planSteps(p.plan) }, { turnId: t.turnId, native: p.explanation ? { explanation: p.explanation } : undefined });
        return;
      }
      case 'turn/diff/updated': {
        const p = params as TurnDiffUpdatedNotification;
        const t = this.turnFor(p.turnId);
        if (!t) return this.native(method, params);
        const files = diffStats(p.diff).slice(0, 500);
        const key = JSON.stringify(files);
        if (key === t.lastDiff) return; // Codex re-sends the aggregate diff after each file item
        t.lastDiff = key;
        this.emit({ t: 'diff.updated', files }, { turnId: t.turnId, level: 'detail', native: params });
        return;
      }
      case 'thread/tokenUsage/updated': {
        const p = params as ThreadTokenUsageUpdatedNotification;
        // Never binds: after thread/resume Codex reports the usage of the thread's last turn (an
        // earlier one), which can arrive between our turn/start and its answer.
        const t = this.turnFor(p.turnId, false);
        if (t) t.usage = p.tokenUsage;
        const last = p.tokenUsage?.last;
        const usedRaw =
          typeof last?.inputTokens === 'number' && Number.isFinite(last.inputTokens) && last.inputTokens >= 0
            ? last.inputTokens
            : typeof last?.totalTokens === 'number' && Number.isFinite(last.totalTokens) && last.totalTokens >= 0
              ? last.totalTokens
              : undefined;
        const win = p.tokenUsage?.modelContextWindow;
        const limit = typeof win === 'number' && Number.isFinite(win) && win >= 1 ? Math.round(win) : undefined;
        const context = usedRaw !== undefined ? { used: Math.round(usedRaw), ...(limit !== undefined ? { limit, limitSource: 'harness' as const } : {}), updatedAt: Date.now() } : undefined;
        this.emit({ t: 'usage', usage: p.tokenUsage, ...(context ? { context } : {}) }, { turnId: t?.turnId, level: 'debug', audience: 'internal' });
        return;
      }
      case 'thread/status/changed': {
        const p = params as ThreadStatusChangedNotification;
        const s = sessionState(p.status);
        if (s) this.setState(s);
        return;
      }
      case 'error': {
        const p = params as ErrorNotification;
        const t = this.turnFor(p.turnId);
        if (p.willRetry) {
          const code = errorCode(p.error.codexErrorInfo);
          this.emit(
            { t: 'notice', code: code === 'rateLimitExceeded' || code === 'usageLimitExceeded' ? 'rate_limited' : 'api_retry', message: p.error.message },
            { turnId: t?.turnId, level: 'detail', native: params },
          );
        } else {
          if (t) t.error = p.error; // turn/completed follows and carries the failure
          this.native(method, params, t?.turnId);
        }
        return;
      }
      case 'serverRequest/resolved': {
        const p = params as ServerRequestResolvedNotification;
        // Still pending here means another client answered it, or Codex dropped it (turn ended).
        if (this.requests.has(String(p.requestId))) this.cancelRequest(String(p.requestId), { kind: 'harness' });
        return;
      }
      case 'item/autoApprovalReview/started':
      case 'item/autoApprovalReview/completed':
        return this.onAutoReview(method, params as ItemGuardianApprovalReviewStartedNotification | ItemGuardianApprovalReviewCompletedNotification);
      case 'thread/realtime/sdp':
      case 'thread/realtime/transcript/done':
      case 'thread/realtime/itemAdded':
      case 'thread/realtime/error':
      case 'thread/realtime/closed':
      case 'thread/realtime/started':
        return this.onLive(method, params);
      case 'model/rerouted': {
        const p = params as ModelReroutedNotification;
        const t = this.turnFor(p.turnId);
        this.emit({ t: 'notice', code: 'other', message: `model rerouted ${p.fromModel} → ${p.toModel}` }, { turnId: t?.turnId, native: params });
        return;
      }
      default:
        return this.native(method, params);
    }
  }

  /**
   * Every server request gets an answer (HC-9): one this adapter does not implement gets an error
   * now; an approval becomes a request the session layer resolves, offering the decisions that map
   * back (a newer field or variant is left out); one whose params cannot be read at all gets its
   * decline, so the turn goes on.
   */
  onServerRequest(id: RequestId, method: string, params: unknown): void {
    if (!isApprovalMethod(method)) {
      // Dynamic tools, auth refresh, attestation: this adapter registers none of them.
      this.host.rpc.respondError(id, -32601, `@agents-io/harness-codex does not handle ${method}`);
      this.native(method, params);
      return;
    }
    if (this.closed) {
      // Between close() and leaving the server: nothing would ever resolve it here.
      this.host.rpc.respondError(id, -32603, `@agents-io/harness-codex cannot answer ${method}: the session is closed`);
      return;
    }
    const raw = (params && typeof params === 'object' ? params : {}) as { turnId?: unknown; itemId?: unknown };
    const p = { turnId: typeof raw.turnId === 'string' ? raw.turnId : undefined, itemId: typeof raw.itemId === 'string' ? raw.itemId : undefined };
    const requestId = String(id);
    const known = this.requests.get(requestId);
    if (known) {
      // Replayed to a new connection (same id): already open on our stream.
      known.rpcId = id;
      known.params = params;
      known.unconfirmed = false;
      if (known.answer) {
        this.sendAnswer(requestId, known, known.answer).catch((e: Error) =>
          this.emit({ t: 'notice', code: 'other', message: `answer to request ${requestId} failed: ${e.message}` }, { turnId: known.turnId, level: 'detail' }),
        );
      }
      return;
    }
    const t = p.turnId ? this.turnFor(p.turnId) : this.active;
    let opened: ReturnType<typeof openedFor>;
    try {
      opened = openedFor(method, params, p.itemId ? this.fileItems.get(p.itemId) : undefined);
    } catch (e) {
      return this.declineUnreadable(id, method, params, t?.turnId, e);
    }
    this.requests.set(requestId, { rpcId: id, method, params, turnId: t?.turnId });
    this.emit(
      { t: 'request.opened', requestId, ...opened },
      { turnId: t?.turnId, itemId: p.itemId, audience: 'approval', native: { method, params } },
    );
  }

  /** An approval whose params cannot be read: its decline (or an error where it has none), recorded as native with a notice. */
  private declineUnreadable(id: RequestId, method: ApprovalMethod, params: unknown, turnId: string | undefined, e: unknown): void {
    const decline = declineFor(method);
    if (decline !== undefined) this.host.rpc.respond(id, decline);
    else this.host.rpc.respondError(id, -32602, `@agents-io/harness-codex cannot read ${method}`);
    this.native(method, params, turnId);
    this.emit(
      { t: 'notice', code: 'other', message: `codex ${method} could not be read (${(e as Error)?.message ?? String(e)}); ${decline !== undefined ? 'declined' : 'answered with an error'} so the turn goes on` },
      { turnId, level: 'detail' },
    );
  }

  /**
   * With `approvalsReviewer: auto_review` Codex decides by itself and the request
   * never reaches clients. It is reported as `notice{auto_review}` (when it starts,
   * then its outcome), not as a request: nothing here can answer it, so it must never
   * reach a resolver or the lane's policy, which would record a decision Codex ignores.
   */
  private onAutoReview(
    method: 'item/autoApprovalReview/started' | 'item/autoApprovalReview/completed',
    p: ItemGuardianApprovalReviewStartedNotification | ItemGuardianApprovalReviewCompletedNotification,
  ): void {
    const t = this.turnFor(p.turnId);
    const title = reviewTitle(p.action);
    const extra = { turnId: t?.turnId, itemId: p.targetItemId ?? undefined, native: { method, params: p } } satisfies Extra;
    if (method === 'item/autoApprovalReview/started') {
      this.emit({ t: 'notice', code: 'auto_review', message: `auto review: ${title}` }, { ...extra, level: 'detail' });
      return;
    }
    // Its auto review denied the call (feature `notice.blocked`): a block by the harness, the call never runs.
    if (p.review.status === 'denied') {
      this.emit(blockedNotice({ by: 'harness', what: 'tool', kind: 'auto review', ...(p.targetItemId ? { itemId: p.targetItemId } : {}), title, ...(p.review.rationale ? { reason: p.review.rationale } : {}) }), extra);
      return;
    }
    const why = p.review.rationale ? ` (${p.review.rationale})` : '';
    this.emit({ t: 'notice', code: 'auto_review', message: `auto review ${p.review.status}: ${title}${why}` }, extra);
  }

  /** Add context to the thread without starting a turn (`thread/inject_items`, raw Responses API items). */
  async inject(inputs: InputRecord[]): Promise<void> {
    if (this.closed) throw new Error('codex session is closed');
    const rendered = await renderInputs(inputs, { resolveMedia: this.opts.resolveMedia, preface: this.opts.preface, memo: this.memo });
    const content = rendered.map((u) =>
      u.type === 'text' ? { type: 'input_text', text: u.text } : u.type === 'image' && 'url' in u ? { type: 'input_image', image_url: u.url } : { type: 'input_text', text: `[${u.type} not injectable]` },
    );
    const params: ThreadInjectItemsParams = { threadId: this.threadId, items: [{ type: 'message', role: 'user', content }] };
    try {
      await this.host.rpc.request('thread/inject_items', params);
    } catch (e) {
      this.memo.reset();
      throw e;
    }
  }

  // ---- internals ----------------------------------------------------------------

  private questionItem(t: Turn, item: ItemCompletedNotification['item']): boolean {
    if (item.type === 'userMessage') {
      const replies = item.content.flatMap(part => part.type === 'text' ? questionReplies(part.text) : []);
      for (const reply of replies) this.resolveQuestion(t, `q:${reply.questionItemId}`, reply.answer);
      return replies.some(reply => t.questions.has(`q:${reply.questionItemId}`));
    }
    if (item.type !== 'agentMessage' || !item.questions?.length) return false;
    const questions = asyncQuestions(item.id, item.questions);
    for (const question of questions) {
      const requestId = `q:${question.id}`;
      if (t.questions.has(requestId)) continue;
      t.questions.set(requestId, { question });
      this.emit(questionCard(requestId, question), { turnId: t.turnId, itemId: item.id, audience: 'approval' });
    }
    return questions.length > 0;
  }

  private onItem(method: 'item/started' | 'item/completed', p: ItemStartedNotification | ItemCompletedNotification): void {
    const t = method === 'item/started' ? this.turnOrForeign(p.turnId) : this.turnFor(p.turnId);
    if (!t) return this.native(method, p);
    const item = p.item;
    if (item.type === 'fileChange') this.fileItems.set(item.id, item.changes.map((c) => c.path));
    const started = method === 'item/started';
    if (this.questionItem(t, item)) return;

    if (item.type === 'userMessage' && item.clientId) {
      const ids = this.clientIds.get(item.clientId) ?? decodeClientId(item.clientId);
      const ours = ids.filter((id) => t.startInputs.includes(id) || t.steerInputs.has(id));
      if (ours.length) {
        if (!started) {
          const fresh = ours.filter((id) => !t.consumed.has(id));
          for (const id of fresh) t.consumed.add(id);
          if (fresh.length) this.saveTurn(t);
          if (fresh.length) this.emit({ t: 'input.consumed', inputIds: fresh, turnId: t.turnId }, { turnId: t.turnId, itemId: item.id, level: 'detail' });
        }
        return;
      }
    }

    const m = summarizeItem(item, this.args.cwd);
    if (!m) return this.native(method, p, t.turnId);
    const extra = { turnId: t.turnId, itemId: item.id, audience: m.audience, level: m.level } satisfies Extra;
    if (started) {
      t.openItems.set(item.id, m.summary);
      t.itemAudience.set(item.id, m.audience);
      this.emit({ t: 'item.started', item: asStarted(m.summary) }, extra);
      if (item.type === 'contextCompaction') {
        this.memo.reset();
        this.emit({ t: 'session.compacted', scope: 'context', status: 'running', compactionId: `compaction:${item.id}` }, { turnId: t.turnId });
        this.emit({ t: 'notice', code: 'compacting', message: 'compacting context' }, { turnId: t.turnId, level: 'detail' });
      }
      return;
    }
    t.openItems.delete(item.id);
    this.emit({ t: 'item.completed', item: asCompleted(m.summary) }, extra);
    // Codex's side blocked the call (its exec policy, a tool's safety policy, the sandbox; its auto review says so
    // itself, `onAutoReview`): feature `notice.blocked`.
    if (m.summary.status === 'failed' && (item.type === 'commandExecution' || item.type === 'mcpToolCall')) {
      const out = item.type === 'commandExecution' ? (item.aggregatedOutput ?? '') : JSON.stringify(item.error ?? item.result ?? '');
      const block = codexOutputBlock(out, { sandboxed: item.type === 'commandExecution' && this.sandboxed === true });
      if (block && block.kind !== 'auto review') this.emit(blockedNotice({ ...block, what: 'tool', itemId: item.id, title: m.summary.title }), { turnId: t.turnId, itemId: item.id });
    }
    if (item.type === 'fileChange' && m.summary.status === 'completed' && this.itemDiffListeners.size > 0) {
      const files = extractCodexFilePatches(item.changes);
      const captured: CapturedItemDiff = {
        itemId: item.id,
        turnId: t.turnId,
        ts: Date.now(),
        files,
        ...(files.every((f) => f.hunks.length === 0) ? { reason: 'no_content' } : {}),
      };
      for (const cb of this.itemDiffListeners) {
        try {
          cb(captured);
        } catch {
          // listener errors never disrupt the session stream
        }
      }
    }
    if (item.type === 'contextCompaction') {
      this.emit({ t: 'session.compacted', scope: 'context', status: 'completed', compactionId: `compaction:${item.id}` }, { turnId: t.turnId });
    }
    if (item.type === 'agentMessage') {
      this.emit({ t: 'text.snapshot', text: item.text, final: false }, extra);
      if (m.audience === 'commentary') {
        const line = item.text.trim().split('\n')[0];
        if (line) this.emit({ t: 'headline', text: line.slice(0, 120) }, { turnId: t.turnId, itemId: item.id, audience: 'commentary' });
      } else t.lastAnswer = { itemId: item.id, text: item.text };
    }
  }

  /** `end`: why Codex says the turn ended (`turnEnd`), only where Codex reported its end. */
  private finishTurn(t: Turn, status: BodyOf<'turn.completed'>['status'], error?: BodyOf<'turn.completed'>['error'], native?: unknown, end?: TurnEnd): void {
    if (t.done) return;
    for (const [id, r] of this.requests) if (r.turnId === t.turnId) this.cancelRequest(id);
    for (const id of t.questions.keys()) this.resolveQuestion(t, id);
    // A turn ends with every item it started ended (HC-1). Codex may never complete one: it abandons
    // the answer it was writing when steered (item/started, no item/completed, not in the turn's
    // items). After a reconnect, their item/completed may have been sent while we were disconnected.
    // Either way the item ends here, skipped; its partial text never becomes the answer (only a
    // completed agentMessage sets lastAnswer).
    const unseen = t.gap ? 'completion not observed (reconnected)' : 'not completed by codex before the turn ended';
    for (const [itemId, item] of t.openItems) {
      this.emit(
        { t: 'item.completed', item: { ...item, status: 'skipped', result: { preview: unseen, truncated: null, isError: false } } },
        { turnId: t.turnId, itemId, level: 'detail' },
      );
      if (item.type === 'compaction') {
        this.emit({ t: 'session.compacted', scope: 'context', status: 'failed', compactionId: `compaction:${itemId}`, error: unseen }, { turnId: t.turnId });
      }
    }
    t.openItems.clear();
    const missing = t.startInputs.filter((id) => !t.consumed.has(id));
    // An input the model may not have read took its preface with it.
    if (missing.length || [...t.steerInputs].some((id) => !t.consumed.has(id))) this.memo.reset();
    if (status === 'completed' && missing.length) {
      // admitted ≠ consumed: Codex did not echo these inputs' clientId, so we cannot claim the turn used them.
      this.emit({ t: 'notice', code: 'continuity', message: `codex did not confirm inputs ${missing.join(', ')}` }, { turnId: t.turnId, level: 'detail' });
      status = 'ambiguous';
    }
    if (t.lastAnswer) {
      this.emit({ t: 'text.snapshot', text: t.lastAnswer.text, final: true }, { turnId: t.turnId, itemId: t.lastAnswer.itemId, audience: 'answer' });
    }
    t.done = true;
    if (t.codexTurnId) {
      this.finishedCodexTurns.add(t.codexTurnId);
      if (this.finishedCodexTurns.size > 64) this.finishedCodexTurns.delete(this.finishedCodexTurns.values().next().value!);
    }
    // The model's provider refused (Codex's policy errors, `turnEnd` `declined`): feature `notice.blocked`.
    if (end?.reason === 'declined' && error) {
      this.emit(blockedNotice({ by: 'policy', what: 'reply', kind: error.code, ...(error.message ? { reason: error.message } : {}), stopped: true }), { turnId: t.turnId });
    }
    const body: BodyOf<'turn.completed'> = { t: 'turn.completed', turnId: t.turnId, status };
    if (t.usage !== undefined) body.usage = t.usage;
    if (error) body.error = error;
    if (end) body.end = end;
    this.emit(body, { turnId: t.turnId, native });
    if (this.active === t) this.active = undefined;
    for (const [cid, ids] of this.clientIds) if (ids.every((id) => t.startInputs.includes(id) || t.steerInputs.has(id))) this.clientIds.delete(cid);
    t.bind(undefined);
    this.host.saveTurn?.(this.threadId, undefined);
    this.fileItems.clear();
    t.finish();
    // A host turn's overrides persist on the thread: put the live's delegation default back.
    if (this.liveState?.delegation && !this.liveState.ended) void this.applyDelegation();
  }

  private saveTurn(t: Turn): void {
    if (!this.host.saveTurn || t.done || !t.codexTurnId) return;
    this.host.saveTurn(this.threadId, {
      turnId: t.turnId,
      codexTurnId: t.codexTurnId,
      run: t.run,
      initiator: t.initiator,
      startInputs: t.startInputs,
      steerInputs: [...t.steerInputs],
      consumed: [...t.consumed],
    });
  }

  private cancelRequest(requestId: string, by: BodyOf<'request.resolved'>['by'] = 'runtime_cancelled'): void {
    const r = this.requests.get(requestId);
    if (!r) return;
    this.requests.delete(requestId);
    this.emit({ t: 'request.resolved', requestId, decision: null, by }, { turnId: this.liveTurnId(r.turnId), audience: 'approval' });
  }

  /** Our active turn for a Codex turn id. Binds an unbound turn (events can precede the turn/start response). */
  private turnFor(codexTurnId: string | null | undefined, bind = true): Turn | undefined {
    const t = this.active;
    if (!t || t.done || !codexTurnId) return undefined;
    if (t.codexTurnId === codexTurnId) return t;
    if (t.codexTurnId === undefined && bind) {
      t.bind(codexTurnId);
      return t;
    }
    return undefined; // a turn some other client started while ours runs
  }

  /**
   * A Codex turn we did not start (another client on the thread, e.g. a TUI, or
   * one already running when we attached): `turn.started{initiator:'foreign'}`
   * with a minted turnId, so its items, approvals and completion map normally.
   */
  private foreignTurn(codexTurnId: string): Turn {
    // A turn the voice side asked for (decision 11): it carries the delegation as its input.
    const handoff = this.liveState?.handoff;
    if (this.liveState) this.liveState.handoff = undefined;
    const inputs = handoff ? [handoff.inputId] : [];
    const initiator: Initiator = handoff ? 'harness' : 'foreign';
    // What the thread's settings were when Codex began it (decision 11 amendment): the session layer
    // stops a delegated turn that began wider than planned. An update still in flight counts as not applied.
    const run: RunSpec | undefined = handoff
      ? { harness: this.args.run.harness, model: this.applied.model ?? this.args.run.model, ...(this.applied.effort ? { effort: this.applied.effort } : {}), profile: this.applied.profile }
      : undefined;
    const t = this.newTurn(`codex:${codexTurnId}`, run, inputs, initiator);
    t.bind(codexTurnId);
    this.active = t;
    this.emit(
      { t: 'turn.started', turnId: t.turnId, inputIds: inputs, replyRoute: null, initiator, nativeTurnId: codexTurnId, ...(run ? { run } : {}) },
      { turnId: t.turnId },
    );
    // Codex never echoes a delegation as a userMessage with our clientId: it is consumed by construction.
    for (const id of inputs) t.consumed.add(id);
    if (inputs.length) this.emit({ t: 'input.consumed', inputIds: inputs, turnId: t.turnId }, { turnId: t.turnId, level: 'detail' });
    return t;
  }

  // ---- live (realtime voice) ----------------------------------------------------

  private async liveStart(a: LiveStartArgs): Promise<{ answerSdp: string }> {
    if (this.closed) throw new Error('codex session is closed');
    if (a.transport.type !== 'webrtc') throw new Error(`codex realtime takes the webrtc transport, not ${a.transport.type}`);
    if (this.liveState && !this.liveState.ended) throw new Error(`live ${this.liveState.liveId} is already running on this thread`);
    const st: LiveState = { liveId: a.liveId, ended: false };
    this.liveState = st;
    const answer = new Promise<string>((resolve, reject) => {
      st.answer = { resolve, reject };
      setTimeout(() => reject(new Error(`no SDP answer from codex within ${LIVE_ANSWER_TIMEOUT_MS / 1000}s`)), LIVE_ANSWER_TIMEOUT_MS).unref();
    });
    answer.catch(() => undefined);
    try {
      await this.host.rpc.request('thread/realtime/start', {
        threadId: this.threadId,
        version: 'v3',
        outputModality: 'audio',
        transport: a.transport,
        ...(a.instructions ? { initialItems: [{ role: 'developer', text: a.instructions }] } : {}),
        ...(a.voice ? { voice: a.voice } : {}),
      });
      const sdp = await answer;
      st.answer = undefined;
      if (a.delegationRun) {
        st.delegation = a.delegationRun;
        await this.applyDelegation();
      }
      return { answerSdp: sdp };
    } catch (e) {
      st.answer = undefined;
      if (!st.ended) {
        st.ended = true;
        if (this.liveState === st) this.liveState = undefined;
        await this.host.rpc.request('thread/realtime/stop', { threadId: this.threadId }, 5000).catch(() => undefined);
      }
      throw e;
    }
  }

  /**
   * Keep the thread's default settings (what turns Codex starts by itself for delegations
   * begin under) at the live's delegation run (decision 11 amendment): `thread/settings/update`
   * with the profile's approval policy, reviewer and sandbox. Called when the live starts and
   * after every turn ends, since a host turn's `turn/start` overrides persist on the thread.
   * `applied` changes only once Codex answered, so a delegated turn that begins meanwhile is
   * reported under the old (possibly wider) profile. A failed update leaves a notice.
   */
  private applyDelegation(): Promise<void> {
    const run = async () => {
      const st = this.liveState;
      const d = st?.delegation;
      if (!st || st.ended || !d || this.closed || this.applied.profile === d.profile) return;
      const p = resolveProfile(d.profile, this.opts.profiles);
      try {
        await this.host.rpc.request('thread/settings/update', {
          threadId: this.threadId,
          approvalPolicy: p.approvalPolicy ?? FALLBACK_PROFILE.approvalPolicy!,
          approvalsReviewer: p.approvalsReviewer ?? 'user',
          sandboxPolicy: sandboxPolicyOf(p) ?? sandboxPolicyOf(FALLBACK_PROFILE)!,
        });
        this.applied = { ...this.applied, profile: d.profile, perms: '' };
      } catch (e) {
        this.emit({ t: 'notice', code: 'other', message: `could not set the thread's settings for delegated turns (${d.profile}): ${(e as Error).message}` }, { level: 'detail' });
      }
    };
    const next = this.settling.then(run, run);
    this.settling = next;
    return next;
  }

  private async liveStop(): Promise<void> {
    const st = this.liveState;
    if (!st || st.ended) return;
    await this.host.rpc.request('thread/realtime/stop', { threadId: this.threadId }, 10_000).catch((e: Error) => {
      // The server may already have closed it; `thread/realtime/closed` (or the fallback below) ends it.
      this.emit({ t: 'notice', code: 'other', message: `realtime stop: ${e.message}` }, { level: 'detail' });
    });
    // Normally `thread/realtime/closed` follows; do not leave the live open if it never comes.
    setTimeout(() => this.liveEnded('stopped', st), 5000).unref();
  }

  private async liveRequest(method: string, params: unknown): Promise<void> {
    if (!this.liveState || this.liveState.ended) throw new Error('no live session is running on this thread');
    await this.host.rpc.request(method, params);
  }

  private liveEnded(reason: string, which?: LiveState): void {
    const st = this.liveState;
    if (!st || st.ended || (which && which !== st)) return;
    st.ended = true;
    this.liveState = undefined;
    st.answer?.reject(new Error(`realtime closed: ${reason}`));
    this.emit({ t: 'live.ended', liveId: st.liveId, reason }, { level: 'primary' });
  }

  private onLive(method: string, params: unknown): void {
    const st = this.liveState;
    if (!st) return this.native(method, params);
    const p = params as Record<string, unknown>;
    switch (method) {
      case 'thread/realtime/sdp':
        if (typeof p.sdp === 'string') st.answer?.resolve(p.sdp);
        return;
      case 'thread/realtime/transcript/done': {
        const role = p.role === 'user' || p.role === 'assistant' ? p.role : undefined;
        const text = typeof p.text === 'string' ? p.text.trim() : '';
        if (role && text) this.emit({ t: 'live.transcript', liveId: st.liveId, role, text }, { audience: role === 'assistant' ? 'answer' : 'status' });
        return;
      }
      case 'thread/realtime/itemAdded': {
        const item = (p.item ?? {}) as { type?: unknown; handoff_id?: unknown; item_id?: unknown; input_transcript?: unknown };
        if (item.type !== 'handoff_request') return this.native(method, params);
        const id = typeof item.handoff_id === 'string' ? item.handoff_id : typeof item.item_id === 'string' ? item.item_id : `${Date.now()}`;
        const inputId = `live:${st.liveId}:${id}`;
        const text = typeof item.input_transcript === 'string' ? item.input_transcript : '';
        this.emit({ t: 'live.handoff', liveId: st.liveId, inputId, text }, { level: 'detail', native: params });
        const t = this.active;
        if (t && !t.done) {
          // Codex folds a delegation made while a turn runs into that turn.
          t.steerInputs.add(inputId);
          t.consumed.add(inputId);
          this.emit({ t: 'input.consumed', inputIds: [inputId], turnId: t.turnId }, { turnId: t.turnId, level: 'detail' });
        } else st.handoff = { inputId };
        return;
      }
      case 'thread/realtime/error':
        this.emit({ t: 'notice', code: 'other', message: `realtime error: ${typeof p.message === 'string' ? p.message : JSON.stringify(p)}` }, { level: 'detail' });
        return;
      case 'thread/realtime/closed':
        return this.liveEnded(typeof p.reason === 'string' && p.reason ? p.reason : 'closed');
      default:
        return; // thread/realtime/started: nothing to add
    }
  }

  /** turnFor, or a new foreign turn when nothing of ours is running. */
  private turnOrForeign(codexTurnId: string | null | undefined): Turn | undefined {
    const t = this.turnFor(codexTurnId);
    if (t || !codexTurnId || this.closed) return t;
    if (this.active && !this.active.done) return undefined;
    if (this.finishedCodexTurns.has(codexTurnId)) return undefined; // late event for a turn that already ended
    return this.foreignTurn(codexTurnId);
  }

  private liveTurnId(turnId: string | undefined): string | undefined {
    return turnId && this.active?.turnId === turnId && !this.active.done ? turnId : undefined;
  }

  private newTurn(turnId: string, run: RunSpec | undefined, startInputs: string[], initiator: Initiator = 'host'): Turn {
    let bindFn!: (id: string | undefined) => void;
    let finishFn!: () => void;
    const bound = new Promise<string | undefined>((r) => (bindFn = r));
    const finished = new Promise<void>((r) => (finishFn = r));
    const t: Turn = {
      turnId,
      run,
      initiator,
      bound,
      bind: (id) => {
        if (id && !t.codexTurnId) t.codexTurnId = id;
        bindFn(t.codexTurnId);
      },
      startInputs,
      steerInputs: new Set(),
      consumed: new Set(),
      openItems: new Map(),
      questions: new Map(),
      itemAudience: new Map(),
      reasoning: new Map(),
      done: false,
      finished,
      finish: finishFn,
    };
    return t;
  }

  /**
   * turn/start overrides persist for later turns, so only send what changed. A
   * profile switch, or a change of the session's own approval policy and sandbox
   * (`ownPerms`: a turn with the owner's settings, then one without them), sends
   * every permission field (the run's own over the profile's, defaults for what
   * neither sets), so nothing the previous turn set carries over.
   */
  private overrides(run: RunSpec): Partial<TurnStartParams> {
    const o: Partial<TurnStartParams> = {};
    if (run.model && run.model !== this.applied.model) o.model = run.model;
    if (run.effort && run.effort !== this.applied.effort) o.effort = run.effort;
    if (run.profile !== this.applied.profile || ownPerms(run) !== (this.applied.perms ?? '')) {
      const p = resolveProfile(run.profile, this.opts.profiles);
      const own = run.settings ?? {};
      o.approvalPolicy = (typeof own.approval_policy === 'string' ? (own.approval_policy as TurnStartParams['approvalPolicy']) : undefined) ?? p.approvalPolicy ?? FALLBACK_PROFILE.approvalPolicy!;
      o.approvalsReviewer = p.approvalsReviewer ?? 'user';
      o.sandboxPolicy = (typeof own.sandbox_mode === 'string' ? sandboxPolicyOf({ sandbox: own.sandbox_mode as SandboxMode }) : undefined) ?? sandboxPolicyOf(p) ?? sandboxPolicyOf(FALLBACK_PROFILE)!;
      this.sandboxed = codexSandboxed(o.sandboxPolicy?.type);
    }
    return o;
  }

  private setState(s: BodyOf<'session.state'>['state']): void {
    if (s === this.state) return;
    this.state = s;
    this.emit({ t: 'session.state', state: s }, { level: 'detail' });
  }

  private native(name: string, params: unknown, turnId?: string): void {
    this.emit({ t: 'native', name }, { turnId, level: 'debug', audience: 'internal', native: params });
  }

  private emit(body: Body, extra: Extra = {}): void {
    if (this.closed) return;
    const e: HarnessEvent = {
      ts: Date.now(),
      level: (extra.level ?? 'primary') as Level,
      audience: extra.audience ?? 'status',
      durability: EPHEMERAL.has(body.t) ? 'ephemeral' : 'durable',
      body,
    };
    if (extra.turnId) e.turnId = extra.turnId;
    if (extra.itemId) e.itemId = extra.itemId;
    if (extra.native !== undefined) e.native = extra.native;
    this.queue.push(e);
  }
}

function reviewTitle(a: GuardianApprovalReviewAction): string {
  switch (a.type) {
    case 'command':
      return `Run: ${displayCommand(a.command)}`;
    case 'execve':
      return `Run: ${a.argv.join(' ') || a.program}`;
    case 'writeStdin':
      return 'Write to terminal';
    case 'applyPatch':
      return `Apply file changes (${a.files.join(', ')})`;
    case 'networkAccess':
      return `Network access to ${a.host}`;
    case 'mcpToolCall':
      return `${a.server}.${a.toolName}`;
    case 'requestPermissions':
      return a.reason ?? 'Grant additional permissions';
  }
}

function sessionState(s: ThreadStatus): BodyOf<'session.state'>['state'] | undefined {
  switch (s.type) {
    case 'idle':
      return 'idle';
    case 'active':
      return s.activeFlags.length ? 'requires_action' : 'running';
    case 'systemError':
      return 'error';
    case 'notLoaded':
      return undefined;
  }
}

/** turn/steer failures Codex reports as a JSON-RPC error (-32600 invalid request). */
export function classifySteerError(e: unknown): SteerResult | undefined {
  if (!(e instanceof RpcError)) return undefined;
  const data = e.data as { codexErrorInfo?: unknown } | undefined;
  const info = data?.codexErrorInfo;
  const msg = e.message.toLowerCase();
  if ((info && typeof info === 'object' && 'activeTurnNotSteerable' in info) || msg.includes('cannot steer')) return 'not_steerable';
  if (msg.includes('expected active turn id')) return 'stale';
  if (msg.includes('no active turn')) return 'no_active_turn';
  return undefined;
}

const delay = (ms: number) => new Promise<void>((r) => setTimeout(r, ms).unref());
