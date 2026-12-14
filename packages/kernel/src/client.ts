import { createHash, randomUUID } from 'node:crypto';
import { createConnection, type Socket } from 'node:net';
import {
  BLOB_FRAME_MAX_BYTES,
  EXEC_RPC_LIMITS,
  FrameDecoder,
  PROTOCOL_VERSION,
  encodeFrame,
  proveByChild,
} from '@agents-io/protocol/lite';
import type {
  InboundReceiptResult,
  InboundRoutingRecord,
  MethodEntry,
  MachineStateSetAnswer,
  MachineStateSetRequest,
  RulesSetEnabledResult,
  AppointedDecisionsListAnswer,
  AppointedDecisionsListQuery,
  Appointment,
  AppointmentDraft,
  AppointmentsListAnswer,
  AgentsListAnswer,
  AttentionChanged,
  BackendAccess,
  BackendsForgetResult,
  BackendsKeyResult,
  BackendsListResult,
  ClientKeyBounds,
  ClientKeyScope,
  ClientsKeyResult,
  ClientsListResult,
  CallerWhoamiAnswer,
  HostBlobGetResult,
  HostBlobPutResult,
  HostBlobStatResult,
  HostSlotsStatus,
  SlotsChanged,
  TimersChanged,
  BindingTable,
  ClientResultFrame,
  ContentBlock,
  InboundItem,
  InboundRedispatchResult,
  ModelsAnswer,
  ModelsQuery,
  PlacementMachine,
  Placement,
  SessionCreateAnswer,
  SessionCreateArgs,
  SessionRenameAnswer,
  HostStatusAnswer,
  SessionRoleAnswer,
  SessionInfoAnswer,
  SessionInfoQuery,
  SessionFilesAnswer,
  SessionItemDiffAnswer,
  SessionItemDiffQuery,
  SessionItemFullAnswer,
  SessionItemFullQuery,
  SessionItemChildrenAnswer,
  SessionItemChildrenQuery,
  SessionDiffFileAnswer,
  SessionDiffFileQuery,
  RequestOverturnArgs,
  RequestOverturnResult,
  RequestsListAnswer,
  IoRuleDraft,
  IoRuleTestSample,
  RulesAddResult,
  RulesListArgs,
  RulesListResult,
  RulesRemoveResult,
  RulesTestResult,
  ItemsListAnswer,
  ItemsListQuery,
  SessionGitStatusAnswer,
  SessionGitStatusQuery,
  SessionGitDiffAnswer,
  SessionGitDiffQuery,
  SessionFsListAnswer,
  SessionFsListQuery,
  SessionFsReadAnswer,
  SessionFsReadQuery,
  SessionFsFindAnswer,
  SessionFsFindQuery,
  SessionAdoptAnswer,
  SessionAdoptArgs,
  SessionHistoryAnswer,
  SessionCaps,
  SessionCompactResult,
  SessionPrewarmResult,
  TestFaultResult,
  TenantApplyResult,
  TenantListResult,
  TenantRemoveResult,
  TestReplayResult,
  DeliverUpdateResult,
  ConversationCreateResult,
  MessageAckResult,
  InboundEnvelope,
  ScheduleDraft,
  SchedulePauseResult,
  ScheduleResumeResult,
  ScheduleView,
  TimerCancelResult,
  TimerPauseResult,
  TimerResumeResult,
  TimersListAnswer,
  SessionLaunch,
  SessionScope,
  RenderedMessage,
  ReplyRoute,
  ResultFrame,
  ExplainResult,
  RunEnded,
  RunStart,
  SessionEvent,
  Tier,
  Topic,
  TopicSwitchResult,
  TuiAttach,
  NoticesReadResult,
  DeliveriesListAnswer,
  DeliveriesListQuery,
  DispatchedAnswer,
  DispatchedQuery,
  Wait,
  WaitAddRequest,
  Watch,
  WatchDraft,
  WatchListFilter,
  SessionConfig,
  SessionConfigSet,
  SessionsPastAnswer,
  SessionArchiveAnswer,
  SessionRetireAnswer,
  SessionRetireRequest,
  SessionRoleHandoverRequest,
  SessionRoleHandoverAnswer,
  SessionCloseAnswer,
  ArchivedFilter,
  SessionsPastQuery,
  SessionReadAnswer,
  SessionReadQuery,
  ListenAddRequest,
  ListenConsent,
  ListenConsentRequest,
  ListenHoldRequest,
  ListenHoldResult,
  ListenListRequest,
  ListenListResult,
  ListenNextRequest,
  ListenNextResult,
  ListenSummaryRequest,
  ListenSummaryResult,
  ListenStopRequest,
  ListenTimer,
  ListenTimerAddRequest,
  ListenTimerCancelRequest,
  ListenTimerListRequest,
  ListenTimerPauseRequest,
  ListenTimerResumeRequest,
  Listener,
  SessionAskRequest,
  SessionAskResult,
  SessionTellRequest,
  SessionTellResult,
} from '@agents-io/protocol';
import { AsyncQueue } from '@agents-io/session/lite';
import type { ClientCommand, ServerFrame, SessionInfo } from './frames.js';
import type { HelloResult } from './host.js';
import type { VerifyResult } from './records.js';
import type { RunStartResult } from './runs.js';

export class CommandError extends Error {
  constructor(
    readonly code: string,
    message: string,
    /** What the refused value was and what there is instead (`ClientResultFrame.error.detail`, feature `session.create.place`). */
    readonly detail?: Record<string, unknown>,
    /** Whether the failed operation is transient and safe to retry with the same idempotency key. */
    readonly retryable?: boolean,
  ) {
    super(message === code ? code : `${code}: ${message}`);
    this.name = 'CommandError';
  }
}

export function sessionTokenFromEnv(env: Readonly<Record<string, string | undefined>> = process.env): string | undefined {
  const tok = env.AIO_SESSION_PASS?.trim() || env.AIO_SESSION_TOKEN?.trim();
  return tok || undefined;
}

export interface LocalClientConnectOptions {
  token?: string;
  connectTimeoutMs?: number;
  /**
   * Maximum budget (ms) to retry transient `ENOENT`/`ECONNREFUSED` socket errors across a two-slot
   * handover (default `3500` ms, capped by `connectTimeoutMs`). Pass `0` to fail immediately.
   */
  retryTimeoutMs?: number;
}

/** The daemon's socket is not there or refuses connections. */
export class DaemonUnavailable extends Error {
  override name = 'DaemonUnavailable';
}

/** A request the daemon sends a host (`inbound`, `policy`): answer with a value (ok) or throw (error result). */
export type DaemonRequestHandler = (frame: Record<string, unknown>) => Promise<unknown> | unknown;

export interface ClientSubscription extends AsyncIterable<SessionEvent> {
  readonly sessionKey: string;
  /** Log head when the subscription started. */
  readonly head: number;
  /** Feature `session.caps`: what the session can do, from `subscribe`'s answer; absent while unknown or from an older daemon. */
  readonly caps?: SessionCaps;
  /** Feature `session.placement`: where the session runs, from `subscribe`'s answer; absent from an older daemon. */
  readonly placement?: Placement;
  /** Stop receiving (sends `unsubscribe`). */
  close(): Promise<void>;
}

/** A local end: connects to the gateway's Unix socket and speaks the client frames. */
export class LocalClient {
  private readonly pending = new Map<string, { resolve: (r: ResultFrame) => void; timer?: NodeJS.Timeout }>();
  private readonly subs = new Map<string, AsyncQueue<SessionEvent>>();
  private closeCbs: ((reason: string) => void)[] = [];
  private closedReason: string | undefined;
  private readonly handlers = new Map<string, DaemonRequestHandler>();
  private readonly runEnded = new Map<string, RunEnded>();
  private readonly runWaiters = new Map<string, ((e: RunEnded) => void)[]>();
  private readonly attentionCbs: ((f: AttentionChanged) => void)[] = [];
  private readonly slotsCbs: ((f: SlotsChanged) => void)[] = [];
  private readonly timersCbs: ((f: TimersChanged) => void)[] = [];

  private constructor(
    private readonly socket: Socket,
    private readonly sessionToken?: string,
    private readonly sessionScoped: boolean = sessionToken !== undefined,
  ) {
    const decoder = new FrameDecoder();
    socket.on('data', (chunk) => {
      for (const f of decoder.push(chunk)) this.onFrame(f as ServerFrame);
    });
    const gone = (reason: string) => {
      if (this.closedReason !== undefined) return;
      this.closedReason = reason;
      for (const q of this.subs.values()) q.close();
      for (const [id, entry] of this.pending) {
        if (entry.timer) clearTimeout(entry.timer);
        entry.resolve({
          v: PROTOCOL_VERSION,
          type: 'result',
          id,
          ok: false,
          error: this.sessionScoped
            ? ({ code: 'executor_disconnected', message: reason, retryable: true } as NonNullable<ResultFrame['error']>)
            : { code: 'disconnected', message: reason },
        });
      }
      this.pending.clear();
      for (const cb of this.closeCbs.splice(0)) cb(reason);
    };
    socket.on('close', () => gone('connection closed'));
    socket.on('error', (e) => gone(e.message));
  }

  get isSessionTokenMode(): boolean {
    return this.sessionScoped;
  }

  static async connect(path: string, opts: LocalClientConnectOptions = {}): Promise<LocalClient> {
    const token = 'token' in opts ? opts.token : sessionTokenFromEnv();
    const socket = await connectSocketWithRetry(path, opts);
    const client = new LocalClient(socket, token);
    if (token !== undefined) {
      try {
        await client.sessionHello(token);
      } catch (e) {
        client.close();
        throw e;
      }
    }
    return client;
  }

  /**
   * Connect to an executor reach socket and authenticate via process-ancestry challenge/proof
   * (`session.challenge` + `session.prove`), putting the client into session-scoped mode.
   * Retries transient handover RPC errors (`host_unreachable`, `executor_disconnected`, `link_dropped`)
   * within `retryTimeoutMs`.
   */
  static async connectWithProof(
    path: string,
    opts: { connectTimeoutMs?: number; retryTimeoutMs?: number } = {},
  ): Promise<{ client: LocalClient; whoami: CallerWhoamiAnswer }> {
    const connectTimeoutMs = opts.connectTimeoutMs ?? EXEC_RPC_LIMITS.clientConnectTimeoutMs;
    const retryBudgetMs = Math.min(opts.retryTimeoutMs ?? 3500, connectTimeoutMs);
    const retryDeadline = Date.now() + Math.max(0, retryBudgetMs);
    const overallDeadline = Date.now() + Math.max(1, connectTimeoutMs);
    let backoffMs = 50;

    for (;;) {
      const remainingConnect = Math.max(1, overallDeadline - Date.now());
      const remainingRetry = Math.max(0, retryDeadline - Date.now());
      const socket = await connectSocketWithRetry(path, {
        connectTimeoutMs: remainingConnect,
        retryTimeoutMs: remainingRetry,
      });
      const client = new LocalClient(socket, undefined, true);
      try {
        const deadlineMs = EXEC_RPC_LIMITS.defaultDeadlineMs + EXEC_RPC_LIMITS.clientRpcMarginMs;
        const whoami = await proveByChild<CallerWhoamiAnswer>(async (op, body) => {
          const extra = body && typeof body === 'object' ? (body as Record<string, unknown>) : {};
          const r = await client.request({ type: op, ...extra }, deadlineMs);
          if (!r.ok) throw LocalClient.failError(r);
          return r.value;
        });
        return { client, whoami };
      } catch (e) {
        client.close();
        if (e instanceof CommandError) {
          const left = retryDeadline - Date.now();
          if (TRANSIENT_PROOF_CODES.has(e.code) && left > 0) {
            await new Promise<void>((r) => setTimeout(r, Math.min(backoffMs, left)));
            backoffMs = Math.min(400, backoffMs * 2);
            continue;
          }
          throw e;
        }
        if (e instanceof DaemonUnavailable) throw e;
        throw new CommandError('unproven', e instanceof Error ? e.message : String(e), undefined, false);
      }
    }
  }

  private async sessionHello(token: string): Promise<CallerWhoamiAnswer> {
    const r = await this.request(
      { type: 'session.hello', token },
      EXEC_RPC_LIMITS.defaultDeadlineMs + EXEC_RPC_LIMITS.clientRpcMarginMs,
    );
    if (!r.ok) {
      const err = r.error as { code?: string; message?: string; detail?: Record<string, unknown>; retryable?: boolean } | undefined;
      throw new CommandError(err?.code ?? 'unauthorized', err?.message ?? 'unauthorized', err?.detail, err?.retryable);
    }
    return r.value as CallerWhoamiAnswer;
  }

  /** Answer requests the daemon sends this connection (`inbound` pushes, `policy` callouts). */
  onRequest(type: 'inbound' | 'policy', handler: DaemonRequestHandler): void {
    this.handlers.set(type, handler);
  }

  private async answer(f: Record<string, unknown>): Promise<void> {
    const id = f.id as string;
    const h = this.handlers.get(f.type as string);
    const reply = (r: Omit<ResultFrame, 'v' | 'type' | 'id'>) => {
      if (this.closedReason === undefined) this.socket.write(encodeFrame({ v: PROTOCOL_VERSION, type: 'result', id, ...r }));
    };
    if (!h) return reply({ ok: false, error: { code: 'unsupported', message: `no handler for ${String(f.type)}` } });
    try {
      reply({ ok: true, value: await h(f) });
    } catch (e) {
      reply({ ok: false, error: { code: (e as { code?: string }).code ?? 'error', message: (e as Error).message } });
    }
  }

  /** `attention.changed` frames (feature `attention`): sent to a host whose `hello` asked `optIn: ["attention"]`. */
  onAttentionChanged(cb: (f: AttentionChanged) => void): void {
    this.attentionCbs.push(cb);
  }

  /** `slots.changed` frames (feature `host.slots`): sent to a host whose `hello` asked `optIn: ["slots"]`. */
  onSlotsChanged(cb: (f: SlotsChanged) => void): void {
    this.slotsCbs.push(cb);
  }

  /** `timers.changed` frames (feature `timers.wake`): sent to a host whose `hello` asked `optIn: ["timers"]`. */
  onTimersChanged(cb: (f: TimersChanged) => void): void {
    this.timersCbs.push(cb);
  }

  /** `host.slots.status`: query the keeper slot status snapshot (feature `host.slots`, TS-10). */
  async hostSlotsStatus(): Promise<HostSlotsStatus> {
    return this.call<HostSlotsStatus>('host.slots.status', {});
  }

  onClose(cb: (reason: string) => void): void {
    if (this.closedReason !== undefined) cb(this.closedReason);
    else this.closeCbs.push(cb);
  }

  private onFrame(raw: ServerFrame | { type: string; [k: string]: unknown }): void {
    if (!raw || typeof raw !== 'object') return;
    if (raw.type === 'inbound' || raw.type === 'policy') {
      if (typeof raw.id === 'string') void this.answer(raw as Record<string, unknown>);
      return;
    }
    if (raw.type === 'attention.changed') {
      for (const cb of this.attentionCbs) cb(raw as unknown as AttentionChanged);
      return;
    }
    if (raw.type === 'slots.changed') {
      for (const cb of this.slotsCbs) cb(raw as unknown as SlotsChanged);
      return;
    }
    if (raw.type === 'timers.changed') {
      for (const cb of this.timersCbs) cb(raw as unknown as TimersChanged);
      return;
    }
    if (raw.type === 'run.ended') {
      const e = raw as unknown as RunEnded;
      this.runEnded.set(e.runId, e);
      for (const w of this.runWaiters.get(e.runId)?.splice(0) ?? []) w(e);
      return;
    }
    if (raw.type !== 'result' && raw.type !== 'event' && raw.type !== 'closed') return; // unknown frames are ignored
    const f = raw as ServerFrame;
    switch (f.type) {
      case 'result': {
        const entry = this.pending.get(f.id);
        this.pending.delete(f.id);
        if (entry?.timer) clearTimeout(entry.timer);
        entry?.resolve(f);
        return;
      }
      case 'event':
        this.subs.get(f.event.sessionKey)?.push(f.event);
        return;
      case 'closed':
        this.subs.get(f.sessionKey)?.close();
        this.subs.delete(f.sessionKey);
        return;
    }
  }

  private sessionDeadlineMs(frame: Record<string, unknown>): number | undefined {
    if (!this.sessionScoped) return undefined;
    if (frame.type === 'listen.next' && frame.waitMs !== undefined) {
      const raw = frame.waitMs;
      const clamped =
        typeof raw === 'number' && Number.isFinite(raw) && raw >= 0
          ? Math.min(raw, EXEC_RPC_LIMITS.maxPollWaitMs)
          : EXEC_RPC_LIMITS.maxPollWaitMs;
      return clamped + EXEC_RPC_LIMITS.pollWireMarginMs + EXEC_RPC_LIMITS.clientRpcMarginMs;
    }
    return EXEC_RPC_LIMITS.defaultDeadlineMs + EXEC_RPC_LIMITS.clientRpcMarginMs;
  }

  private request(frame: Record<string, unknown>, deadlineMs?: number): Promise<ResultFrame> {
    if (this.closedReason !== undefined) {
      return Promise.reject(
        new CommandError(
          this.sessionScoped ? 'executor_disconnected' : 'disconnected',
          this.closedReason,
          undefined,
          this.sessionScoped ? true : undefined,
        ),
      );
    }
    const id = randomUUID();
    const budgetMs = deadlineMs ?? this.sessionDeadlineMs(frame);
    return new Promise((resolve) => {
      let timer: NodeJS.Timeout | undefined;
      if (budgetMs !== undefined) {
        timer = setTimeout(() => {
          const entry = this.pending.get(id);
          if (!entry) return;
          this.pending.delete(id);
          entry.resolve({
            v: PROTOCOL_VERSION,
            type: 'result',
            id,
            ok: false,
            error: {
              code: 'timeout',
              message: `request ${String(frame.type ?? '')} timed out after ${budgetMs} ms`,
              retryable: true,
            } as NonNullable<ResultFrame['error']>,
          });
        }, budgetMs);
        timer.unref();
      }
      this.pending.set(id, { resolve, ...(timer ? { timer } : {}) });
      this.socket.write(encodeFrame({ v: PROTOCOL_VERSION, id, ...frame }));
    });
  }

  private static failError(r: ResultFrame): CommandError {
    const raw = r.error;
    const err = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : undefined;
    const code = typeof err?.code === 'string' && err.code ? err.code : 'error';
    const message = typeof err?.message === 'string' ? err.message : code;
    const detail =
      err?.detail && typeof err.detail === 'object' && !Array.isArray(err.detail)
        ? (err.detail as Record<string, unknown>)
        : undefined;
    const retryable = typeof err?.retryable === 'boolean' ? err.retryable : undefined;
    return new CommandError(code, message, detail, retryable);
  }

  /**
   * Send any client frame (an `id` is added) and resolve with its whole result frame, `ok: false` too:
   * for a frame with `opId` (feature `client.opId`) the answer's `opId`, `seq` and `replayed`.
   */
  exchange(frame: Record<string, unknown>): Promise<ClientResultFrame> {
    return this.request(frame) as Promise<ClientResultFrame>;
  }

  /** Send a command; resolves with the result value, rejects with CommandError when `ok` is false. */
  async command<T = Record<string, unknown>>(command: ClientCommand): Promise<T> {
    const r = await this.request({ type: 'command', command });
    if (!r.ok) throw new CommandError(r.error?.code ?? 'error', r.error?.message ?? 'error');
    return r.value as T;
  }

  input(sessionKey: string, text: string, mode: 'queue' | 'steer' | 'interrupt' | 'observe' = 'queue', inputId?: string) {
    return this.command<{ inputId: string; disposition: string }>({
      type: 'input',
      sessionKey,
      mode,
      input: { content: [{ type: 'text', text }], ...(inputId ? { inputId } : {}) },
    });
  }

  /**
   * What the daemon speaks (`client.features`): its features as `host.hello` lists them. An older
   * daemon answers `invalid_frame`: none of them (the client behaves as before them).
   */
  async features(): Promise<string[]> {
    const r = await this.request({ type: 'client.features' });
    if (r.ok) return (r.value as { features?: string[] } | undefined)?.features ?? [];
    if (r.error?.code === 'invalid_frame') return [];
    throw new CommandError(r.error?.code ?? 'error', r.error?.message ?? 'error');
  }

  /**
   * The daemon's methods (`client.features`'s `methods`): each request it answers, read
   * or write, for the owner or any client. A daemon before the catalog lists none.
   */
  async methods(): Promise<MethodEntry[]> {
    const r = await this.request({ type: 'client.features' });
    if (r.ok) return (r.value as { methods?: MethodEntry[] } | undefined)?.methods ?? [];
    if (r.error?.code === 'invalid_frame') return [];
    throw new CommandError(r.error?.code ?? 'error', r.error?.message ?? 'error');
  }

  /**
   * The machines a session can run on (`machines`, feature `session.placement`): `local` first. An
   * older daemon answers `invalid_frame`: thrown as a `CommandError` like any refusal.
   */
  async machines(): Promise<PlacementMachine[]> {
    const r = await this.request({ type: 'machines' });
    if (!r.ok) throw new CommandError(r.error?.code ?? 'error', r.error?.message ?? 'error');
    return (r.value as { machines?: PlacementMachine[] } | undefined)?.machines ?? [];
  }

  /** How the host keeps itself (`status`, feature `host.status`): what it archives by itself and what its sweeps did. */
  async hostStatus(): Promise<HostStatusAnswer> {
    const r = await this.request({ type: 'status' });
    if (!r.ok) throw new CommandError(r.error?.code ?? 'error', r.error?.message ?? 'error');
    return r.value as HostStatusAnswer;
  }

  /** Put a machine into maintenance or take it out (`machine.state.set`, feature `machine.state`). */
  async machineStateSet(req: MachineStateSetRequest): Promise<MachineStateSetAnswer> {
    const r = await this.request({ type: 'machine.state.set', ...req });
    if (!r.ok) throw LocalClient.failError(r);
    return r.value as MachineStateSetAnswer;
  }

  /**
   * Create a session somewhere with something (`session.create`, feature `session.create.place`):
   * `opId` (default: a new UUID) makes a retry answer the first create. A refused value throws a
   * `CommandError` with its code and `detail`; an older daemon `invalid_frame`.
   */
  async createSession(args: SessionCreateArgs & { opId?: string }): Promise<SessionCreateAnswer> {
    const r = (await this.request({ type: 'session.create', ...args, opId: args.opId ?? randomUUID() })) as ResultFrame & { error?: { detail?: Record<string, unknown> } };
    if (!r.ok) throw new CommandError(r.error?.code ?? 'error', r.error?.message ?? 'error', r.error?.detail);
    return r.value as SessionCreateAnswer;
  }

  /** The model names a machine knows (`models`, feature `models`): `local`, or `machine`, or the session's. */
  async models(q: ModelsQuery = {}): Promise<ModelsAnswer> {
    const r = (await this.request({ type: 'models', ...q })) as ResultFrame & { error?: { detail?: Record<string, unknown> } };
    if (!r.ok) throw new CommandError(r.error?.code ?? 'error', r.error?.message ?? 'error', r.error?.detail);
    return r.value as ModelsAnswer;
  }

  /** What a session's next turn runs and what can be changed (`session.config`, feature `session.config`). */
  async sessionConfig(sessionKey: string): Promise<SessionConfig> {
    const r = (await this.request({ type: 'session.config', sessionKey })) as ResultFrame & { error?: { detail?: Record<string, unknown> } };
    if (!r.ok) throw new CommandError(r.error?.code ?? 'error', r.error?.message ?? 'error', r.error?.detail);
    return r.value as SessionConfig;
  }

  /**
   * Change a session's model, effort or mode from its next turn (`session.config.set`, feature
   * `session.config`): `opId` (default: a new UUID) makes a retry answer the first change. A refusal
   * throws a `CommandError` with its code and `detail`.
   */
  async setSessionConfig(sessionKey: string, set: SessionConfigSet & { opId?: string }): Promise<SessionConfig> {
    const r = (await this.request({ type: 'session.config.set', sessionKey, ...set, opId: set.opId ?? randomUUID() })) as ResultFrame & { error?: { detail?: Record<string, unknown> } };
    if (!r.ok) throw new CommandError(r.error?.code ?? 'error', r.error?.message ?? 'error', r.error?.detail);
    return r.value as SessionConfig;
  }

  /**
   * Earlier sessions, newest first (`sessions.past`, feature `sessions.past`): hosted and this
   * machine's harnesses' own; `next` is the next page's `before`. A refusal throws a `CommandError`
   * with its code and `detail`.
   */
  async sessionsPast(q: SessionsPastQuery = {}): Promise<SessionsPastAnswer> {
    const r = (await this.request({ type: 'sessions.past', ...q })) as ResultFrame & { error?: { detail?: Record<string, unknown> } };
    if (!r.ok) throw new CommandError(r.error?.code ?? 'error', r.error?.message ?? 'error', r.error?.detail);
    return r.value as SessionsPastAnswer;
  }

  /**
   * Read another session (`session.read`, docs/HOSTS.md §4.28): its brief, a page (`before`,
   * `limit`) or one turn (`turn`), by handle (`ref`) or `target`. A refusal throws a `CommandError`
   * with its code (the `RefReason`) and `detail`; an older daemon answers `invalid_frame`.
   */
  async sessionRead(q: SessionReadQuery): Promise<SessionReadAnswer> {
    const r = (await this.request({ type: 'session.read', ...q })) as ResultFrame & { error?: { detail?: Record<string, unknown> } };
    if (!r.ok) throw new CommandError(r.error?.code ?? 'error', r.error?.message ?? 'error', r.error?.detail);
    return r.value as SessionReadAnswer;
  }

  /** Identify this connection (`caller.whoami`): session key, agent, machine, scope, and isolated flag. */
  async whoami(): Promise<CallerWhoamiAnswer> {
    return this.value({ type: 'caller.whoami' });
  }

  /** List reachable agent sessions (`agents.list`, feature `agents.list`). */
  async agentsList(): Promise<AgentsListAnswer> {
    const r = await this.request({ type: 'agents.list' });
    if (!r.ok) throw LocalClient.failError(r);
    return r.value as AgentsListAnswer;
  }

  /** Send a fire-and-forget notice (`expect: "none"`) to another session (`session.tell`, feature `reach.tell`). */
  async tell(req: SessionTellRequest): Promise<SessionTellResult> {
    const r = await this.request({ type: 'session.tell', ...req });
    if (!r.ok) throw LocalClient.failError(r);
    return r.value as SessionTellResult;
  }

  /** Send a request (`expect: "reply"`) expecting a reply (`session.ask`, feature `reach.tell`). Requires a waiter. */
  async ask(req: SessionAskRequest): Promise<SessionAskResult> {
    const r = await this.request({ type: 'session.ask', ...req });
    if (!r.ok) throw LocalClient.failError(r);
    return r.value as SessionAskResult;
  }

  /** Attach or replace a listener (`listen.add`, feature `reach.listen`). */
  async listenAdd(req: ListenAddRequest): Promise<Listener> {
    const r = await this.request({ type: 'listen.add', ...req });
    if (!r.ok) throw LocalClient.failError(r);
    return r.value as Listener;
  }

  /** List active listeners and pending counts (`listen.list`, feature `reach.listen`). */
  async listenList(req: ListenListRequest = {}): Promise<ListenListResult> {
    const r = await this.request({ type: 'listen.list', ...req });
    if (!r.ok) throw LocalClient.failError(r);
    return r.value as ListenListResult;
  }

  /** Stop a listener and its backing session waits (`listen.stop`, feature `reach.listen`). */
  async listenStop(req: ListenStopRequest): Promise<Listener> {
    const r = await this.request({ type: 'listen.stop', ...req });
    if (!r.ok) throw LocalClient.failError(r);
    return r.value as Listener;
  }

  /** Read or set whether a session holds what is addressed to it for a pull (`listen.hold`, feature `reach.wake`, RF-24). */
  async listenHold(req: ListenHoldRequest): Promise<ListenHoldResult> {
    const r = await this.request({ type: 'listen.hold', ...req });
    if (!r.ok) throw LocalClient.failError(r);
    return r.value as ListenHoldResult;
  }

  /** One non-consuming page of unread tells (`listen.summary`, feature `reach.quiet`). */
  async listenSummary(req: ListenSummaryRequest): Promise<ListenSummaryResult> {
    const r = await this.request({ type: 'listen.summary', ...req });
    if (!r.ok) throw LocalClient.failError(r);
    return r.value as ListenSummaryResult;
  }

  /** Claim (or long-poll for) the next batch of pending items (`listen.next`, feature `reach.listen`). */
  async listenNext(req: ListenNextRequest): Promise<ListenNextResult> {
    const r = await this.request({ type: 'listen.next', ...req });
    if (!r.ok) throw LocalClient.failError(r);
    return r.value as ListenNextResult;
  }

  /** Request, echo-verify, revoke, or inspect pane-typing consent (`listen.consent`, feature `reach.listen.line`). */
  async listenConsent(req: ListenConsentRequest): Promise<ListenConsent> {
    const r = await this.request({ type: 'listen.consent', ...req });
    if (!r.ok) throw LocalClient.failError(r);
    return r.value as ListenConsent;
  }

  /** Arm a durable follow-up timer (`listen.timer.add`, feature `reach.listen`). */
  async listenTimerAdd(req: ListenTimerAddRequest): Promise<ListenTimer> {
    const r = await this.request({ type: 'listen.timer.add', ...req });
    if (!r.ok) throw LocalClient.failError(r);
    return r.value as ListenTimer;
  }

  /** List follow-up timers (`listen.timer.list`, feature `reach.listen`). */
  async listenTimerList(req: ListenTimerListRequest = {}): Promise<ListenTimer[]> {
    const r = await this.request({ type: 'listen.timer.list', ...req });
    if (!r.ok) throw LocalClient.failError(r);
    return r.value as ListenTimer[];
  }

  /** Cancel an armed or paused follow-up timer (`listen.timer.cancel`, feature `reach.listen`). */
  async listenTimerCancel(req: ListenTimerCancelRequest): Promise<ListenTimer> {
    const r = await this.request({ type: 'listen.timer.cancel', ...req });
    if (!r.ok) throw LocalClient.failError(r);
    return r.value as ListenTimer;
  }

  /** Pause an armed follow-up timer (`listen.timer.pause`, feature `timers.wake`). */
  async listenTimerPause(req: string | ListenTimerPauseRequest): Promise<ListenTimer> {
    const body = typeof req === 'string' ? { timerId: req } : req;
    const r = await this.request({ type: 'listen.timer.pause', ...body });
    if (!r.ok) throw LocalClient.failError(r);
    return r.value as ListenTimer;
  }

  /** Resume a paused follow-up timer (`listen.timer.resume`, feature `timers.wake`). */
  async listenTimerResume(req: string | ListenTimerResumeRequest): Promise<ListenTimer> {
    const body = typeof req === 'string' ? { timerId: req } : req;
    const r = await this.request({ type: 'listen.timer.resume', ...body });
    if (!r.ok) throw LocalClient.failError(r);
    return r.value as ListenTimer;
  }

  /**
   * Put a session away or back (`session.archive`, feature `session.archive`): `archived` (default
   * true); `opId` (default: none) makes a retry answer the first. A refusal throws a `CommandError`
   * with its code and `detail`.
   */
  async archive(sessionKey: string, archived = true, opId?: string, o: { close?: boolean; force?: boolean } = {}): Promise<SessionArchiveAnswer> {
    const r = (await this.request({ type: 'session.archive', sessionKey, archived, ...(opId !== undefined ? { opId } : {}), ...(o.close !== undefined ? { close: o.close } : {}), ...(o.force ? { force: true } : {}) })) as ResultFrame & { error?: { detail?: Record<string, unknown> } };
    if (!r.ok) throw new CommandError(r.error?.code ?? 'error', r.error?.message ?? 'error', r.error?.detail);
    return r.value as SessionArchiveAnswer;
  }

  /**
   * Retire a session (`session.retire`, feature `session.retire`, PL-13): settle its handoff, then
   * archive it and close its tab. From a session's own connection it retires that session; the owner
   * names one (`sessionKey`). A refusal throws a `CommandError` with its code and `detail`.
   */
  async retire(req: SessionRetireRequest): Promise<SessionRetireAnswer> {
    const r = (await this.request({ type: 'session.retire', ...req })) as ResultFrame & { error?: { detail?: Record<string, unknown> } };
    if (!r.ok) throw new CommandError(r.error?.code ?? 'error', r.error?.message ?? 'error', r.error?.detail);
    return r.value as SessionRetireAnswer;
  }

  /**
   * Set or clear a person's title on a session (`session.rename`, feature `session.rename`, SI-2):
   * `title` (1–200 chars after cleaning) or `null` to clear; `opId` (default: none) makes a retry
   * answer the first. A refusal throws a `CommandError` with its code and `detail`.
   */
  async renameSession(sessionKey: string, title: string | null, opId?: string): Promise<SessionRenameAnswer> {
    const r = (await this.request({ type: 'session.rename', sessionKey, title, ...(opId !== undefined ? { opId } : {}) })) as ResultFrame & { error?: { detail?: Record<string, unknown> } };
    if (!r.ok) throw new CommandError(r.error?.code ?? 'error', r.error?.message ?? 'error', r.error?.detail);
    return r.value as SessionRenameAnswer;
  }

  /**
   * Set or clear the owner's role on a session (`session.role.set`, feature `session.role`, SI-11):
   * `role` (1–40 chars after cleaning) or `null` to clear. Owner or host only. A refusal throws a
   * `CommandError` with its code and `detail`.
   */
  async setSessionRole(sessionKey: string, role: string | null, opId?: string, card?: { scope?: string | null; handoff?: string | null }): Promise<SessionRoleAnswer> {
    const r = (await this.request({
      type: 'session.role.set',
      sessionKey,
      role,
      ...(card?.scope !== undefined ? { scope: card.scope } : {}),
      ...(card?.handoff !== undefined ? { handoff: card.handoff } : {}),
      ...(opId !== undefined ? { opId } : {}),
    })) as ResultFrame & { error?: { detail?: Record<string, unknown> } };
    if (!r.ok) throw new CommandError(r.error?.code ?? 'error', r.error?.message ?? 'error', r.error?.detail);
    return r.value as SessionRoleAnswer;
  }

  /**
   * Hand the owner's role to another session in one step (`session.role.handover`, feature `session.role.handover`,
   * SI-12): the owner or a host, or from a session's own connection the session holding the role. A refusal throws a
   * `CommandError` with its code and `detail`.
   */
  async roleHandover(req: SessionRoleHandoverRequest & { opId?: string }): Promise<SessionRoleHandoverAnswer> {
    const r = (await this.request({ type: 'session.role.handover', ...req })) as ResultFrame & { error?: { detail?: Record<string, unknown> } };
    if (!r.ok) throw new CommandError(r.error?.code ?? 'error', r.error?.message ?? 'error', r.error?.detail);
    return r.value as SessionRoleHandoverAnswer;
  }

  /** What a session was started with and how it stands now (`session.info`, feature `session.info`, SI-3). */
  async sessionInfo(q: SessionInfoQuery): Promise<SessionInfoAnswer> {
    const r = (await this.request({ type: 'session.info', ...q })) as ResultFrame & { error?: { detail?: Record<string, unknown> } };
    if (!r.ok) throw new CommandError(r.error?.code ?? 'error', r.error?.message ?? 'error', r.error?.detail);
    return r.value as SessionInfoAnswer;
  }

  /** Folded file changes and reads for a session (`session.files`, feature `session.files`, SI-4). */
  async sessionFiles(sessionKey: string, opts?: { turnId?: string }): Promise<SessionFilesAnswer> {
    const r = (await this.request({
      type: 'session.files',
      sessionKey,
      ...(opts?.turnId ? { turnId: opts.turnId } : {}),
    })) as ResultFrame & { error?: { detail?: Record<string, unknown> } };
    if (!r.ok) throw new CommandError(r.error?.code ?? 'error', r.error?.message ?? 'error', r.error?.detail);
    return r.value as SessionFilesAnswer;
  }

  /** Structured hunks of one completed `file_change` item (`session.item.diff`, feature `session.item.diff`, SI-9). */
  async sessionItemDiff(q: SessionItemDiffQuery): Promise<SessionItemDiffAnswer> {
    const r = (await this.request({ type: 'session.item.diff', ...q })) as ResultFrame & { error?: { detail?: Record<string, unknown> } };
    if (!r.ok) throw new CommandError(r.error?.code ?? 'error', r.error?.message ?? 'error', r.error?.detail);
    return r.value as SessionItemDiffAnswer;
  }

  /** One page of an item's part, whole (`session.item.full`, feature `session.item.full`, docs/HOSTS.md §4.53). */
  async sessionItemFull(q: SessionItemFullQuery): Promise<SessionItemFullAnswer> {
    const r = (await this.request({ type: 'session.item.full', ...q })) as ResultFrame & { error?: { detail?: Record<string, unknown> } };
    if (!r.ok) throw new CommandError(r.error?.code ?? 'error', r.error?.message ?? 'error', r.error?.detail);
    return r.value as SessionItemFullAnswer;
  }

  /** A page of the items a subagent item's run produced (`session.item.children`, docs/HOSTS.md §4.54). */
  async sessionItemChildren(q: SessionItemChildrenQuery): Promise<SessionItemChildrenAnswer> {
    const r = (await this.request({ type: 'session.item.children', ...q })) as ResultFrame & { error?: { detail?: Record<string, unknown> } };
    if (!r.ok) throw new CommandError(r.error?.code ?? 'error', r.error?.message ?? 'error', r.error?.detail);
    return r.value as SessionItemChildrenAnswer;
  }

  /** Recorded session changes to one file across the session or a turn (`session.diff.file`, feature `session.item.diff`, SI-9). */
  async sessionDiffFile(q: SessionDiffFileQuery): Promise<SessionDiffFileAnswer> {
    const r = (await this.request({ type: 'session.diff.file', ...q })) as ResultFrame & { error?: { detail?: Record<string, unknown> } };
    if (!r.ok) throw new CommandError(r.error?.code ?? 'error', r.error?.message ?? 'error', r.error?.detail);
    return r.value as SessionDiffFileAnswer;
  }

  /** Open pending requests across sessions (or one session) (`requests.list`, feature `requests.list`). */
  async requestsList(opts: { sessionKey?: string; includeParked?: boolean } = {}): Promise<RequestsListAnswer> {
    const r = (await this.request({
      type: 'requests.list',
      ...(opts.sessionKey !== undefined ? { sessionKey: opts.sessionKey } : {}),
      ...(opts.includeParked !== undefined ? { includeParked: opts.includeParked } : {}),
    })) as ResultFrame & { error?: { detail?: Record<string, unknown> } };
    if (!r.ok) throw new CommandError(r.error?.code ?? 'error', r.error?.message ?? 'error', r.error?.detail);
    return r.value as RequestsListAnswer;
  }

  /** List configured and runtime owner appointments (`appointments.list`, feature `requests.appointed`). */
  async appointmentsList(opts: { includeAll?: boolean } = {}): Promise<AppointmentsListAnswer> {
    const r = await this.request({
      type: 'appointments.list',
      ...(opts.includeAll === true ? { includeAll: true } : {}),
    });
    if (!r.ok) throw LocalClient.failError(r);
    return r.value as AppointmentsListAnswer;
  }

  /** Create a runtime owner appointment (`appointments.add`, feature `requests.appointed`). */
  async appointmentsAdd(appointment: AppointmentDraft): Promise<Appointment> {
    const r = await this.request({ type: 'appointments.add', appointment });
    if (!r.ok) throw LocalClient.failError(r);
    return r.value as Appointment;
  }

  /** Revoke an owner appointment (`appointments.remove`, feature `requests.appointed`). */
  async appointmentsRemove(appointmentId: string): Promise<{ removed: boolean; appointment?: Appointment }> {
    const r = await this.request({ type: 'appointments.remove', appointmentId });
    if (!r.ok) throw LocalClient.failError(r);
    return r.value as { removed: boolean; appointment?: Appointment };
  }

  /** List requests answered by appointed agents (`requests.appointed.list`, feature `requests.appointed`). */
  async requestsAppointedList(q: AppointedDecisionsListQuery = {}): Promise<AppointedDecisionsListAnswer> {
    const r = await this.request({ type: 'requests.appointed.list', ...q });
    if (!r.ok) throw LocalClient.failError(r);
    return r.value as AppointedDecisionsListAnswer;
  }

  /** Overturn or record a post-hoc correction for an appointed-agent decision (`requests.overturn`, feature `requests.appointed`). */
  async requestsOverturn(args: RequestOverturnArgs): Promise<RequestOverturnResult> {
    const r = await this.request({ type: 'requests.overturn', ...args });
    if (!r.ok) throw LocalClient.failError(r);
    return r.value as RequestOverturnResult;
  }

  /** List active (or all) IO rules (`rules.list`, feature `io.rules`). */
  async rulesList(opts: RulesListArgs = {}): Promise<RulesListResult> {
    const r = await this.request({
      type: 'rules.list',
      ...(opts.includeAll === true ? { includeAll: true } : {}),
    });
    if (!r.ok) throw LocalClient.failError(r);
    return r.value as RulesListResult;
  }

  /** Add a runtime IO rule (`rules.add`, feature `io.rules`). */
  async rulesAdd(rule: IoRuleDraft): Promise<RulesAddResult> {
    const r = await this.request({ type: 'rules.add', rule });
    if (!r.ok) throw LocalClient.failError(r);
    return r.value as RulesAddResult;
  }

  /** Revoke/remove an IO rule (`rules.remove`, feature `io.rules`). */
  async rulesRemove(ruleId: string): Promise<RulesRemoveResult> {
    const r = await this.request({ type: 'rules.remove', ruleId });
    if (!r.ok) throw LocalClient.failError(r);
    return r.value as RulesRemoveResult;
  }

  /** Pause or resume an IO rule, built-in ones too (`rules.setEnabled`, feature `io.rules.pause`). */
  async rulesSetEnabled(ruleId: string, enabled: boolean): Promise<RulesSetEnabledResult> {
    const r = await this.request({ type: 'rules.setEnabled', ruleId, enabled });
    if (!r.ok) throw LocalClient.failError(r);
    return r.value as RulesSetEnabledResult;
  }

  /** Read-only dry-run simulation against active IO rules (`rules.test`, feature `io.rules`). */
  async rulesTest(sample: IoRuleTestSample): Promise<RulesTestResult> {
    const r = await this.request({ type: 'rules.test', sample });
    if (!r.ok) throw LocalClient.failError(r);
    return r.value as RulesTestResult;
  }

  /** Durable feed channel delivery receipts (`deliveries.list`, feature `feed.deliveries`, FD-2). */
  async deliveriesList(q: DeliveriesListQuery = {}): Promise<DeliveriesListAnswer> {
    const r = (await this.request({ type: 'deliveries.list', ...q })) as ResultFrame & { error?: { detail?: Record<string, unknown> } };
    if (!r.ok) throw new CommandError(r.error?.code ?? 'error', r.error?.message ?? 'error', r.error?.detail);
    return r.value as DeliveriesListAnswer;
  }

  /** Unified owner/host-only IO item record (`items.list`, feature `io.items`). */
  async itemsList(q: ItemsListQuery = {}): Promise<ItemsListAnswer> {
    const r = (await this.request({ type: 'items.list', ...q })) as ResultFrame & { error?: { detail?: Record<string, unknown> } };
    if (!r.ok) throw new CommandError(r.error?.code ?? 'error', r.error?.message ?? 'error', r.error?.detail);
    return r.value as ItemsListAnswer;
  }

  /** Live working-tree git status (`session.git.status`, feature `session.git`, SI-10). */
  async sessionGitStatus(q: SessionGitStatusQuery): Promise<SessionGitStatusAnswer> {
    const r = (await this.request({ type: 'session.git.status', ...q })) as ResultFrame & { error?: { detail?: Record<string, unknown> } };
    if (!r.ok) throw new CommandError(r.error?.code ?? 'error', r.error?.message ?? 'error', r.error?.detail);
    return r.value as SessionGitStatusAnswer;
  }

  /** Live uncommitted git diff for one file (`session.git.diff`, feature `session.git`, SI-10). */
  async sessionGitDiff(q: SessionGitDiffQuery): Promise<SessionGitDiffAnswer> {
    const r = (await this.request({ type: 'session.git.diff', ...q })) as ResultFrame & { error?: { detail?: Record<string, unknown> } };
    if (!r.ok) throw new CommandError(r.error?.code ?? 'error', r.error?.message ?? 'error', r.error?.detail);
    return r.value as SessionGitDiffAnswer;
  }

  /** Read-only single-directory listing (`session.fs.list`, feature `session.fs`, SI-10). */
  async sessionFsList(q: SessionFsListQuery): Promise<SessionFsListAnswer> {
    const r = (await this.request({ type: 'session.fs.list', ...q })) as ResultFrame & { error?: { detail?: Record<string, unknown> } };
    if (!r.ok) throw new CommandError(r.error?.code ?? 'error', r.error?.message ?? 'error', r.error?.detail);
    return r.value as SessionFsListAnswer;
  }

  /** Bounded text file read (`session.fs.read`, feature `session.fs`, SI-10). */
  async sessionFsRead(q: SessionFsReadQuery): Promise<SessionFsReadAnswer> {
    const r = (await this.request({ type: 'session.fs.read', ...q })) as ResultFrame & { error?: { detail?: Record<string, unknown> } };
    if (!r.ok) throw new CommandError(r.error?.code ?? 'error', r.error?.message ?? 'error', r.error?.detail);
    return r.value as SessionFsReadAnswer;
  }

  /** Bounded read-only file search (`session.fs.find`, feature `session.fs`, SI-10). */
  async sessionFsFind(q: SessionFsFindQuery): Promise<SessionFsFindAnswer> {
    const r = (await this.request({ type: 'session.fs.find', ...q })) as ResultFrame & { error?: { detail?: Record<string, unknown> } };
    if (!r.ok) throw new CommandError(r.error?.code ?? 'error', r.error?.message ?? 'error', r.error?.detail);
    return r.value as SessionFsFindAnswer;
  }

  /**
   * End a session's agent in the terminal it runs in, closing that tab only when agents-io opened it
   * (`session.close`, feature `session.close`): `force` stops a running turn first and closes over typed text. A
   * refusal throws a `CommandError` with its code and `detail`.
   */
  async closeSession(sessionKey: string, o: { force?: boolean } = {}): Promise<SessionCloseAnswer> {
    const r = (await this.request({ type: 'session.close', sessionKey, ...(o.force ? { force: true } : {}) })) as ResultFrame & { error?: { detail?: Record<string, unknown> } };
    if (!r.ok) throw new CommandError(r.error?.code ?? 'error', r.error?.message ?? 'error', r.error?.detail);
    return r.value as SessionCloseAnswer;
  }

  /**
   * Adopt a hand-opened terminal agent on demand (`session.adopt`, feature `session.adopt`):
   * opens (idempotently) its host session so history + live transcript events flow.
   */
  async adoptSession(args: SessionAdoptArgs): Promise<SessionAdoptAnswer> {
    const r = (await this.request({ type: 'session.adopt', ...args })) as ResultFrame & { error?: { detail?: Record<string, unknown> } };
    if (!r.ok) throw new CommandError(r.error?.code ?? 'error', r.error?.message ?? 'error', r.error?.detail);
    return r.value as SessionAdoptAnswer;
  }

  /**
   * Page backwards through a session's durable event log (`session.history`, feature
   * `session.history`, docs/HOSTS.md §4.31).
   */
  async sessionHistory(sessionKey: string, o: { before?: number; limit?: number; tier?: Tier } = {}): Promise<SessionHistoryAnswer> {
    const r = (await this.request({
      type: 'session.history',
      sessionKey,
      ...(o.before !== undefined ? { before: o.before } : {}),
      ...(o.limit !== undefined ? { limit: o.limit } : {}),
      ...(o.tier !== undefined ? { tier: o.tier } : {}),
    })) as ResultFrame & { error?: { detail?: Record<string, unknown> } };
    if (!r.ok) throw new CommandError(r.error?.code ?? 'error', r.error?.message ?? 'error', r.error?.detail);
    return r.value as SessionHistoryAnswer;
  }

  /**
   * The daemon's sessions. `archived` (feature `session.archive`): left out, the daemon's default
   * (`exclude`: not the archived ones); `include` for every one, `only` for those. `includeChildren`
   * (feature `dispatches`, EX-9): default false omits harness-spawned subagents.
   */
  async sessions(q: { archived?: ArchivedFilter; includeChildren?: boolean } = {}): Promise<SessionInfo[]> {
    const r = await this.request({
      type: 'sessions',
      ...(q.archived !== undefined ? { archived: q.archived } : {}),
      ...(q.includeChildren === true ? { includeChildren: true } : {}),
    });
    if (!r.ok) throw new CommandError(r.error?.code ?? 'error', r.error?.message ?? 'error');
    return r.value as SessionInfo[];
  }

  private async value<T>(frame: Record<string, unknown>): Promise<T> {
    const r = await this.request(frame);
    if (!r.ok) throw LocalClient.failError(r);
    return r.value as T;
  }

  /** How to start the harness's own terminal UI on a session (decision 15). */
  tuiAttach(sessionKey?: string): Promise<TuiAttach> {
    return this.value({ type: 'tui.attach', ...(sessionKey !== undefined ? { sessionKey } : {}) });
  }

  /** Create (or replace, same id) a watch as this connection's principal. */
  watchAdd(watch: WatchDraft): Promise<Watch> {
    return this.value({ type: 'watch.add', watch });
  }

  watchRemove(watchId: string): Promise<{ removed: boolean }> {
    return this.value({ type: 'watch.remove', watchId });
  }

  watchList(filter?: string | WatchListFilter): Promise<Watch[]> {
    const params = typeof filter === 'string' ? { sessionKey: filter } : (filter ?? {});
    return this.value({ type: 'watch.list', ...params });
  }

  /** Feature `waits`: someone (default: this connection's person) is told how a session goes. */
  waitAdd(f: WaitAddRequest): Promise<Wait> {
    return this.value({ type: 'wait.add', ...f });
  }

  /** Stop a wait (resumable). */
  waitRemove(waitId: string): Promise<Wait> {
    return this.value({ type: 'wait.remove', waitId });
  }

  waitResume(waitId: string): Promise<Wait> {
    return this.value({ type: 'wait.resume', waitId });
  }

  waitList(f: { child?: string; waiter?: string } = {}): Promise<Wait[]> {
    return this.value({ type: 'wait.list', ...f });
  }

  /** Feature `dispatches` (EX-9): durable dispatch records (who dispatched whom, who waits, and outcome). */
  dispatched(q: DispatchedQuery = {}): Promise<DispatchedAnswer> {
    return this.value({ type: 'dispatched.list', ...q });
  }

  /** This connection's person's feed (`waitMs`: wait that long for a row when there is none). */
  noticesRead(f: { after?: number; all?: boolean; wait?: string; limit?: number; waitMs?: number } = {}): Promise<NoticesReadResult> {
    return this.value({ type: 'notices.read', ...f });
  }

  noticesAck(f: { upTo?: number; wait?: string } = {}): Promise<{ acked: number }> {
    return this.value({ type: 'notices.ack', ...f });
  }

  /** Topics of flat conversations (decision 6), newest activity first. */
  topicList(f: { conversation?: string; sessionKey?: string } = {}): Promise<Topic[]> {
    return this.value({ type: 'topic.list', ...f });
  }

  /** Make a topic current: an existing one (`topicId`) or a new one (`new`). */
  topicSwitch(f: { conversation: string; topicId: string } | { conversation: string; new: { title?: string } }): Promise<TopicSwitchResult> {
    return this.value({ type: 'topic.switch', ...f });
  }

  // ---- host protocol (docs/HOSTS.md §4) ------------------------------------

  /** Any request frame; resolves with its value, rejects with CommandError. */
  call<T>(type: string, fields: Record<string, unknown> = {}): Promise<T> {
    return this.value<T>({ type, ...fields });
  }

  /** Authenticate as a host. `consumer` / `callouts` make this connection THE host (at most one). */
  hello(o: { token: string; name: string; consumer?: string; callouts?: boolean | string[]; takeover?: boolean; optIn?: string[] }): Promise<HelloResult> {
    return this.call('host.hello', o);
  }

  bindingsPut(table: BindingTable): Promise<{ version: string; previous?: string; changed: boolean; active: boolean; suspended?: string }> {
    return this.call('bindings.put', { table });
  }

  bindingsGet(): Promise<{ config: BindingTable | null; host: { table: BindingTable; putAt: number; active: boolean; suspended?: string } | null; hostConnected: boolean }> {
    return this.call('bindings.get');
  }

  runStart(o: Omit<RunStart, 'v' | 'type' | 'id'>): Promise<RunStartResult> {
    return this.call('run.start', o);
  }

  runCancel(runId: string, reason?: string): Promise<{ runId: string; cancelled: boolean }> {
    return this.call('run.cancel', { runId, ...(reason !== undefined ? { reason } : {}) });
  }

  /** Resolves with the run's `run.ended` (sent to this connection once it started or attached to the run). */
  runEndedOf(runId: string): Promise<RunEnded> {
    const e = this.runEnded.get(runId);
    if (e) return Promise.resolve(e);
    if (this.closedReason !== undefined) return Promise.reject(new CommandError('disconnected', this.closedReason));
    return new Promise((resolve, reject) => {
      const list = this.runWaiters.get(runId) ?? [];
      list.push(resolve);
      this.runWaiters.set(runId, list);
      this.onClose((reason) => reject(new CommandError('disconnected', reason)));
    });
  }

  deliver(o: { operationId: string; route: ReplyRoute; message: RenderedMessage }): Promise<{ operationId: string; status: string; attempts: number; providerMessageId?: string; providerThreadId?: string; error?: string; duplicate: boolean }> {
    return this.call('deliver', o);
  }

  /** Edit (with `final`, finalize) a message a `deliver` sent (`deliver.update`). */
  deliverUpdate(o: { operationId: string; route: ReplyRoute; providerMessageId: string; message: RenderedMessage; sequence: number; final?: boolean }): Promise<DeliverUpdateResult> {
    return this.call('deliver.update', o);
  }

  /** Earlier messages of the conversation a queued item is in (`history.read`). */
  historyRead(o: { cursor: number; scope: 'thread' | 'chat'; limit?: number }): Promise<{ messages: InboundEnvelope[] }> {
    return this.call('history.read', o);
  }

  /** Set (or replace) a schedule (`schedule.put`). */
  schedulePut(schedule: ScheduleDraft & { id: string }): Promise<{ schedule: ScheduleView }> {
    return this.call('schedule.put', { schedule });
  }

  scheduleRemove(scheduleId: string): Promise<{ scheduleId: string; removed: boolean }> {
    return this.call('schedule.remove', { scheduleId });
  }

  scheduleList(sessionKey?: string): Promise<{ schedules: ScheduleView[] }> {
    return this.call('schedule.list', sessionKey !== undefined ? { sessionKey } : {});
  }

  /** Pause a schedule (`schedule.pause`, feature `timers.wake`). */
  schedulePause(scheduleId: string): Promise<SchedulePauseResult> {
    return this.call('schedule.pause', { scheduleId });
  }

  /** Resume a paused schedule (`schedule.resume`, feature `timers.wake`). */
  scheduleResume(scheduleId: string): Promise<ScheduleResumeResult> {
    return this.call('schedule.resume', { scheduleId });
  }

  /** Unified list of follow-up timers and schedules (`timers.list`, feature `timers.wake`). */
  timersList(opts: { sessionKey?: string; includeEnded?: boolean } = {}): Promise<TimersListAnswer> {
    return this.call('timers.list', {
      ...(opts.sessionKey !== undefined ? { sessionKey: opts.sessionKey } : {}),
      ...(opts.includeEnded !== undefined ? { includeEnded: opts.includeEnded } : {}),
    });
  }

  /** Pause a follow-up timer (`timer.pause`, feature `timers.wake`). */
  timerPause(timerId: string): Promise<TimerPauseResult> {
    return this.call('timer.pause', { timerId });
  }

  /** Resume a paused follow-up timer (`timer.resume`, feature `timers.wake`). */
  timerResume(timerId: string): Promise<TimerResumeResult> {
    return this.call('timer.resume', { timerId });
  }

  /** Cancel an armed or paused follow-up timer (`timer.cancel`, feature `timers.wake`). */
  timerCancel(timerId: string): Promise<TimerCancelResult> {
    return this.call('timer.cancel', { timerId });
  }

  /** The channel's mark on a message, e.g. a reaction (`message.ack`). */
  messageAck(o: { route: ReplyRoute; messageId: string; state: 'working' | 'done' | 'failed' | 'none' }): Promise<MessageAckResult> {
    return this.call('message.ack', o);
  }

  /** A conversation made by a channel, e.g. a Lark group (`conversation.create`). */
  conversationCreate(o: { operationId: string; channel: string; account: string; name: string; description?: string; owner?: string; members?: string[] }): Promise<ConversationCreateResult> {
    return this.call('conversation.create', o);
  }

  verify(channelRef: string): Promise<VerifyResult> {
    return this.call('input.verify', { channelRef });
  }

  inboundRead(o: { consumer: string; after?: number; limit?: number; waitMs?: number }): Promise<{ items: InboundItem[]; acked: number; head: number }> {
    return this.call('inbound.read', o);
  }

  inboundReceipt(consumer: string, cursor: number, routing: InboundRoutingRecord[], requireQueued = false): Promise<InboundReceiptResult> {
    return this.call('inbound.receipt', { consumer, cursor, routing, ...(requireQueued ? { requireQueued } : {}) });
  }

  inboundAck(consumer: string, cursor: number): Promise<{ consumer: string; acked: number }> {
    return this.call('inbound.ack', { consumer, cursor });
  }

  /** Deliver a queued host-inbound item to a session with its original origin (idempotent per cursor). */
  inboundRedispatch(o: { cursor: number; agent?: string; session?: SessionScope; launch?: SessionLaunch }): Promise<InboundRedispatchResult> {
    return this.call('inbound.redispatch', o);
  }

  /** Compact a quiet live session's harness context as a turn of its own (`session.compact`, CT-3). */
  sessionCompact(o: { sessionKey: string; inputId?: string }): Promise<SessionCompactResult> {
    return this.call('session.compact', o);
  }

  /** Open a known session's harness without a turn, ahead of input (`session.prewarm`). */
  sessionPrewarm(o: { sessionKey: string }): Promise<SessionPrewarmResult> {
    return this.call('session.prewarm', o);
  }

  /** The tenants of a shared host (feature `tenants`; the host's own socket and token). */
  tenantList(): Promise<TenantListResult> {
    return this.call('tenant.list');
  }

  /** Read a tenant's directory again and run it (start, restart, or apply its channels live). */
  tenantApply(name: string): Promise<TenantApplyResult> {
    return this.call('tenant.apply', { name });
  }

  /** Stop one tenant's kernel; it stays stopped until `tenantApply`. */
  tenantStop(name: string): Promise<TenantApplyResult> {
    return this.call('tenant.stop', { name });
  }

  /** Stop a tenant, release its accounts, move (`purge`: delete) its directory. */
  tenantRemove(name: string, purge = false): Promise<TenantRemoveResult> {
    return this.call('tenant.remove', { name, ...(purge ? { purge: true } : {}) });
  }

  /** Test hook (feature `test.hooks`): hand a channel message accepted earlier to the gateway again, `times` times. */
  testReplay(o: { inputId: string; times?: number }): Promise<TestReplayResult> {
    return this.call('test.replay', o);
  }

  /** Test hook (feature `test.hooks`): drop the responses of a channel's next sends; clear; list. */
  testFault(o: { action: 'drop-response' | 'clear' | 'list'; channel?: string; account?: string; conversation?: string; next?: number }): Promise<TestFaultResult> {
    return this.call('test.fault', o);
  }

  /** The backends and the state kept for each (`backends.list`; the host token only). */
  backendsList(): Promise<BackendsListResult> {
    return this.call('backends.list');
  }

  /**
   * Issue, rotate or revoke a backend's key (`backends.key`). The key is in the answer of issue / rotate, once.
   * `access`: which of its keys (default the read-write one). A daemon whose `host.hello` features lack
   * `backends.access` ignores it and acts on the read-write key: check the answer's `access`.
   */
  backendsKey(backend: string, op: 'issue' | 'rotate' | 'revoke', access?: BackendAccess): Promise<BackendsKeyResult> {
    return this.call('backends.key', { backend, op, ...(access !== undefined ? { access } : {}) });
  }

  /** Remove a backend's queue items, cursor and send grants (`backends.forget`); its key stays. */
  backendsForget(backend: string): Promise<BackendsForgetResult> {
    return this.call('backends.forget', { backend });
  }

  /** List all scoped client keys (`clients.list`; host token only; never returns secrets). */
  clientsList(): Promise<ClientsListResult> {
    return this.call('clients.list');
  }

  /** Issue, rotate or revoke a scoped client key (`clients.key`; host token only). Secret is returned once on issue/rotate. */
  clientsKey(
    client: string,
    op: 'issue' | 'rotate' | 'revoke',
    opts?: { scopes?: readonly ClientKeyScope[]; bounds?: ClientKeyBounds; label?: string },
  ): Promise<ClientsKeyResult> {
    return this.call('clients.key', {
      client,
      op,
      ...(opts?.scopes !== undefined ? { scopes: opts.scopes } : {}),
      ...(opts?.bounds !== undefined ? { bounds: opts.bounds } : {}),
      ...(opts?.label !== undefined ? { label: opts.label } : {}),
    });
  }

  /** A blob's size, or null (`blob.stat`): with a backend's key, only one it was given or uploaded. */
  blobStat(ref: string): Promise<HostBlobStatResult> {
    return this.call('blob.stat', { ref });
  }

  /** A blob's bytes, or a range of them, at most `BLOB_FRAME_MAX_BYTES` (`blob.get`). */
  blobGet(o: { ref: string; offset?: number; length?: number }): Promise<HostBlobGetResult> {
    return this.call('blob.get', o);
  }

  /** One `blob.put` frame: a whole blob, or (`part`) one piece of an upload. */
  blobPut(o: { base64: string; part?: { upload: string; offset: number; last?: boolean }; mime?: string; name?: string }): Promise<HostBlobPutResult> {
    return this.call('blob.put', o);
  }

  /**
   * All the bytes of a blob, read in ranges of `chunk` bytes (default and at most
   * `BLOB_FRAME_MAX_BYTES`; smaller on a slow link) and checked against the ref (the SHA-256 of
   * the bytes): ranges are not checked one by one.
   */
  async readBlob(ref: string, o: { chunk?: number } = {}): Promise<Uint8Array> {
    const chunk = Math.max(1, Math.min(o.chunk ?? BLOB_FRAME_MAX_BYTES, BLOB_FRAME_MAX_BYTES));
    const parts: Buffer[] = [];
    let offset = 0;
    for (;;) {
      const r = await this.blobGet({ ref, offset, length: chunk });
      const b = Buffer.from(r.base64, 'base64');
      parts.push(b);
      offset += b.byteLength;
      if (offset >= r.size) break;
      if (b.byteLength === 0) throw new CommandError('blob_error', `blob ${ref} ended at ${offset} of ${r.size} bytes`);
    }
    const bytes = Buffer.concat(parts);
    const m = /^sha256:([0-9a-f]{64})$/.exec(ref);
    if (m && createHash('sha256').update(bytes).digest('hex') !== m[1]) throw new CommandError('blob_error', `the bytes read do not match ${ref}`);
    return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  /** Upload bytes, in one frame or in parts of `chunk` bytes (default and at most `BLOB_FRAME_MAX_BYTES`); the blob's ref. */
  async writeBlob(bytes: Uint8Array, o: { mime?: string; name?: string; chunk?: number; upload?: string } = {}): Promise<{ ref: string; size: number }> {
    const chunk = Math.max(1, Math.min(o.chunk ?? BLOB_FRAME_MAX_BYTES, BLOB_FRAME_MAX_BYTES));
    const meta = { ...(o.mime !== undefined ? { mime: o.mime } : {}), ...(o.name !== undefined ? { name: o.name } : {}) };
    const buf = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    const done = (r: HostBlobPutResult): { ref: string; size: number } => {
      if (!('ref' in r)) throw new CommandError('blob_error', 'the upload was not completed');
      return r;
    };
    if (buf.byteLength <= chunk) return done(await this.blobPut({ base64: buf.toString('base64'), ...meta }));
    const upload = o.upload ?? randomUUID();
    for (let offset = 0; ; offset += chunk) {
      const last = offset + chunk >= buf.byteLength;
      const r = await this.blobPut({ base64: buf.subarray(offset, offset + chunk).toString('base64'), part: { upload, offset, ...(last ? { last: true } : {}) }, ...meta });
      if (last) return done(r);
    }
  }

  /**
   * An input's routing record; given a delivery's operationId, the turn that made it and that
   * turn's inputs; with `chain`, an agent input's way back to the root of its chain.
   */
  explain(inputId: string, o: { chain?: boolean } = {}): Promise<ExplainResult> {
    return this.call('explain', { inputId, ...(o.chain ? { chain: true } : {}) });
  }

  /** One subscription per session per connection; subscribing again replaces it. */
  async subscribe(o: { sessionKey: string; tier: Tier; fromSeq?: number; callerWaits?: boolean }): Promise<ClientSubscription> {
    const q = new AsyncQueue<SessionEvent>();
    this.subs.get(o.sessionKey)?.close();
    this.subs.set(o.sessionKey, q);
    const { head, caps, placement } = await this.command<{ head: number; caps?: SessionCaps; placement?: Placement }>({
      type: 'subscribe',
      sessionKey: o.sessionKey,
      tier: o.tier,
      ...(o.fromSeq !== undefined ? { fromSeq: o.fromSeq } : {}),
      ...(o.callerWaits ? { callerWaits: true } : {}),
    });
    return {
      sessionKey: o.sessionKey,
      head,
      ...(caps ? { caps } : {}),
      ...(placement ? { placement } : {}),
      [Symbol.asyncIterator]: () => q[Symbol.asyncIterator](),
      close: async () => {
        if (this.subs.get(o.sessionKey) === q) this.subs.delete(o.sessionKey);
        q.close();
        if (this.closedReason === undefined) await this.command({ type: 'unsubscribe', sessionKey: o.sessionKey }).catch(() => undefined);
      },
    };
  }

  close(): void {
    this.socket.end();
    this.socket.destroy();
  }
}

const TRANSIENT_PROOF_CODES = new Set(['host_unreachable', 'executor_disconnected', 'link_dropped']);

async function connectSocketWithRetry(
  path: string,
  opts: { connectTimeoutMs?: number; retryTimeoutMs?: number } = {},
): Promise<Socket> {
  const connectTimeoutMs = opts.connectTimeoutMs ?? EXEC_RPC_LIMITS.clientConnectTimeoutMs;
  const retryBudgetMs = Math.min(opts.retryTimeoutMs ?? 3500, connectTimeoutMs);
  const retryDeadline = Date.now() + Math.max(0, retryBudgetMs);
  const overallDeadline = Date.now() + Math.max(1, connectTimeoutMs);
  let backoffMs = 50;
  for (;;) {
    const attemptTimeoutMs = Math.max(1, overallDeadline - Date.now());
    try {
      return await connectSocketOnce(path, attemptTimeoutMs);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      const transient = code === 'ENOENT' || code === 'ECONNREFUSED';
      const remaining = retryDeadline - Date.now();
      if (transient && remaining > 0) {
        await new Promise<void>((r) => setTimeout(r, Math.min(backoffMs, remaining)));
        backoffMs = Math.min(400, backoffMs * 2);
        continue;
      }
      if (err instanceof DaemonUnavailable) throw err;
      throw new DaemonUnavailable(
        `cannot connect to ${path}: ${code ?? (err as Error).message} (is \`aio serve\` running with this config? --socket / $AIO_SOCKET name another socket)`,
      );
    }
  }
}

function connectSocketOnce(path: string, timeoutMs: number): Promise<Socket> {
  return new Promise<Socket>((resolve, reject) => {
    const s = createConnection(path);
    const timer = setTimeout(() => {
      s.destroy();
      reject(new DaemonUnavailable(`timed out connecting to ${path} after ${timeoutMs} ms`));
    }, timeoutMs);
    timer.unref();
    const onError = (e: Error) => {
      clearTimeout(timer);
      s.destroy();
      reject(e);
    };
    s.once('error', onError);
    s.once('connect', () => {
      clearTimeout(timer);
      s.off('error', onError);
      resolve(s);
    });
  });
}
