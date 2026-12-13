import {
  commandExecution,
  PrefaceMemo,
  type Body,
  type BodyOf,
  type Decision,
  type HarnessEvent,
  type HarnessSession,
  type InputRecord,
  type ItemSummary,
  type RunSpec,
  type SteerResult,
} from '@agents-io/protocol';
import {
  PersonaHubError,
  type PersonaHubClient,
  type PersonaHubInteraction,
  type PersonaHubItem,
} from './client.js';
import {
  deriveClientMsgId,
  extractProvenance,
  formatNativeId,
  isNativeCommand,
  mapExternalInteractionResolution,
  mapHubItemToSummary,
  mapInteractionToRequestOpened,
  renderInputsText,
} from './map.js';
import { PersonaWsStream, type PersonaLog, type PersonaWsAuthMode, type PersonaWsFrame } from './ws.js';

/** Unbounded single-consumer async queue ended by `close()`. */
class AsyncQueue<T> implements AsyncIterable<T> {
  private items: T[] = [];
  private waiters: ((r: IteratorResult<T>) => void)[] = [];
  private closed = false;

  push(item: T): void {
    if (this.closed) return;
    const waiter = this.waiters.shift();
    if (waiter) waiter({ value: item, done: false });
    else this.items.push(item);
  }

  close(): void {
    this.closed = true;
    for (const waiter of this.waiters.splice(0)) {
      waiter({ value: undefined as never, done: true });
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: () => {
        if (this.items.length) return Promise.resolve({ value: this.items.shift() as T, done: false });
        if (this.closed) return Promise.resolve({ value: undefined as never, done: true });
        return new Promise((resolve) => this.waiters.push(resolve));
      },
    };
  }
}

const EPHEMERAL = new Set<Body['t']>(['text.delta', 'item.progress', 'headline']);

function levelOf(b: Body): HarnessEvent['level'] {
  switch (b.t) {
    case 'native':
      return 'debug';
    case 'item.started':
    case 'item.completed':
    case 'item.progress':
    case 'plan.updated':
    case 'diff.updated':
    case 'input.consumed':
    case 'session.bound':
      return 'detail';
    case 'text.delta':
      return b.stream === 'answer' ? 'primary' : 'detail';
    default:
      return 'primary';
  }
}

function audienceOf(b: Body): HarnessEvent['audience'] {
  switch (b.t) {
    case 'text.delta':
      return b.stream === 'answer' ? 'answer' : 'commentary';
    case 'text.snapshot':
      return 'answer';
    case 'item.started':
    case 'item.completed':
    case 'item.progress':
    case 'plan.updated':
    case 'diff.updated':
      return 'commentary';
    case 'request.opened':
    case 'request.resolved':
      return 'approval';
    case 'native':
      return 'internal';
    default:
      return 'status';
  }
}

interface OpenRequest {
  interactionId: string;
  turnId?: string;
  hubKind: 'approval' | 'choice' | 'question';
}

interface ActiveTurn {
  turnId: string;
  inputIds: string[];
  clientMsgIds: Set<string>;
  pendingSteers: Map<string, string[]>;
  starting: boolean;
  pendingFrames: PersonaWsFrame[];
  consumed: boolean;
  done: boolean;
  interrupted: boolean;
  sawActivity: boolean;
  streamedText: string;
  lastSnapshotText: string;
  items: Map<string, ItemSummary>;
  usage?: unknown;
}

export interface PersonaSessionOptions {
  client: PersonaHubClient;
  baseUrl: string;
  token: string;
  wsPath?: string;
  wsAuthMode?: PersonaWsAuthMode;
  machineId: string;
  sessionId: string;
  pollFallbackMs?: number;
  initialReconnectMs?: number;
  maxReconnectMs?: number;
  includePreface?: boolean;
  initialAfterSeq?: number;
  log?: PersonaLog;
  onClosed?: () => void;
}

const TOOL_KINDS = new Set([
  'tool_call',
  'tool_use',
  'tool_result',
  'command',
  'bash',
  'shell',
  'file_change',
  'edit',
  'write',
  'mcp_tool',
  'tool',
  'subagent',
  'workflow',
  'web_search',
  'hook',
  'compaction',
]);

/**
 * A single remote Persona Hub session driven as an agents-io `HarnessSession`.
 */
export class PersonaSession implements HarnessSession {
  private readonly queue = new AsyncQueue<HarnessEvent>();
  readonly events: AsyncIterable<HarnessEvent> = this.queue;

  private readonly machineId: string;
  private readonly sessionId: string;
  private readonly client: PersonaHubClient;
  private readonly includePreface: boolean;
  private readonly log: PersonaLog;
  private readonly onClosed?: () => void;
  private readonly memo = new PrefaceMemo();
  private readonly ws: PersonaWsStream;

  private turn: ActiveTurn | undefined;
  private readonly requests = new Map<string, OpenRequest>();
  private readonly resolvedRequestIds = new Set<string>();
  private readonly seenSeqs = new Set<number>();
  private baselineSeq = 0;
  private floorSeq = 0;
  private lastSeq = 0;
  private closed = false;

  constructor(opts: PersonaSessionOptions) {
    this.machineId = opts.machineId;
    this.sessionId = opts.sessionId;
    this.client = opts.client;
    this.includePreface = opts.includePreface !== false;
    this.log = opts.log ?? (() => {});
    this.onClosed = opts.onClosed;
    if (typeof opts.initialAfterSeq === 'number' && opts.initialAfterSeq > 0) {
      this.baselineSeq = opts.initialAfterSeq;
      this.lastSeq = opts.initialAfterSeq;
    }

    this.ws = new PersonaWsStream({
      baseUrl: opts.baseUrl,
      token: opts.token,
      wsPath: opts.wsPath,
      wsAuthMode: opts.wsAuthMode,
      machineId: this.machineId,
      sessionId: this.sessionId,
      getAfterSeq: () => this.lastSeq,
      pollFallbackMs: opts.pollFallbackMs,
      initialReconnectMs: opts.initialReconnectMs,
      maxReconnectMs: opts.maxReconnectMs,
      onEvent: (frame) => this.handleWsFrame(frame),
      onCatchUp: () => this.catchUp(),
      log: this.log,
    });
  }

  nativeId(): string {
    return formatNativeId(this.machineId, this.sessionId);
  }

  /** Current highest observed transcript sequence number. */
  get cursorSeq(): number {
    return this.lastSeq;
  }

  /**
   * Perform initial transcript sync (to avoid replaying old items) and start the WS stream.
   */
  async connect(skipInitialSync = false): Promise<void> {
    if (!skipInitialSync) {
      const synced = await this.client.fetchItems(this.machineId, this.sessionId, this.lastSeq);
      this.baselineSeq = Math.max(this.baselineSeq, synced.lastSeq);
      this.lastSeq = Math.max(this.lastSeq, synced.lastSeq);
    }
    await this.ws.start();
    this.emit({ t: 'session.bound', nativeId: this.nativeId() });
  }

  private emit(body: Body, extra: Partial<Omit<HarnessEvent, 'body' | 'ts'>> = {}): void {
    if (this.closed) return;
    this.queue.push({
      ts: Date.now(),
      level: levelOf(body),
      audience: audienceOf(body),
      durability: EPHEMERAL.has(body.t) || body.t === 'native' ? 'ephemeral' : 'durable',
      ...extra,
      body,
    });
  }

  private markSeq(seq: number | undefined): boolean {
    if (typeof seq !== 'number' || !Number.isFinite(seq) || seq <= 0) return true;
    if (seq <= this.baselineSeq || seq <= this.floorSeq || this.seenSeqs.has(seq)) return false;
    this.seenSeqs.add(seq);
    if (seq > this.lastSeq) this.lastSeq = seq;
    if (this.seenSeqs.size > 10_000) {
      const cutoff = this.lastSeq - 5_000;
      if (cutoff > this.floorSeq) {
        this.floorSeq = cutoff;
        for (const s of this.seenSeqs) {
          if (s <= cutoff) this.seenSeqs.delete(s);
        }
      }
    }
    return true;
  }

  // ---- HarnessSession lifecycle ---------------------------------------------

  async startTurn(turnId: string, inputs: InputRecord[], run?: RunSpec): Promise<void> {
    if (this.closed) throw new Error('persona session is closed');
    if (this.turn && !this.turn.done) throw new Error('turn already active');

    if (inputs.length === 1 && isNativeCommand(inputs[0]!)) {
      this.memo.reset();
    }
    const text = renderInputsText(inputs, { includePreface: this.includePreface, memo: this.memo });
    const clientMsgId = deriveClientMsgId(turnId, inputs);
    const provenance = extractProvenance(inputs);

    const turn: ActiveTurn = {
      turnId,
      inputIds: inputs.map((i) => i.inputId),
      clientMsgIds: new Set([clientMsgId]),
      pendingSteers: new Map(),
      starting: true,
      pendingFrames: [],
      consumed: false,
      done: false,
      interrupted: false,
      sawActivity: false,
      streamedText: '',
      lastSnapshotText: '',
      items: new Map(),
    };
    this.turn = turn;

    try {
      await this.client.sendMessage(this.machineId, this.sessionId, {
        text,
        client_msg_id: clientMsgId,
        ...(provenance ? { provenance } : {}),
      });
    } catch (err) {
      if (this.turn === turn) this.turn = undefined;
      this.memo.reset();
      throw err;
    }

    turn.starting = false;
    this.emit(
      {
        t: 'turn.started',
        turnId,
        inputIds: [...turn.inputIds],
        replyRoute: inputs[0]?.replyRoute ?? null,
        ...(run ? { run } : {}),
      },
      { turnId },
    );

    const buffered = turn.pendingFrames.splice(0);
    for (const frame of buffered) {
      this.handleWsFrame(frame);
    }
  }

  // The lane already checks ownership and persists a pending marker before promoting a queued input.
  // Keep the original input id and turn fence. An ambiguous write must propagate to that marker.
  steerQueued(inputs: InputRecord[], expectedTurnId: string): Promise<SteerResult> {
    return this.steer(inputs, expectedTurnId);
  }

  async steer(inputs: InputRecord[], expectedTurnId: string): Promise<SteerResult> {
    if (this.closed) return 'not_steerable';
    const turn = this.turn;
    if (!turn || turn.done) return 'no_active_turn';
    if (turn.turnId !== expectedTurnId) return 'stale';

    const text = renderInputsText(inputs, { includePreface: this.includePreface, memo: this.memo });
    const clientMsgId = deriveClientMsgId(expectedTurnId, inputs, 'aio-steer');
    const provenance = extractProvenance(inputs);
    // A matching echo can arrive before the HTTP response. Never fold a deferred message into
    // the initial input batch: unrelated assistant activity only acknowledges that first batch.
    turn.clientMsgIds.add(clientMsgId);
    turn.pendingSteers.set(clientMsgId, inputs.map(i => i.inputId));
    try {
      const receipt = await this.client.sendMessage(this.machineId, this.sessionId, {
        text,
        client_msg_id: clientMsgId,
        ...(provenance ? { provenance } : {}),
      });
      if (!turn.pendingSteers.has(clientMsgId)) return 'steered';
      if (this.turn !== turn || turn.done || receipt.kept || receipt.delivered !== 'yes') return 'unconfirmed';
      this.consumeSteer(turn, clientMsgId);
      return 'steered';
    } catch (err) {
      if (!turn.pendingSteers.has(clientMsgId)) return 'steered';
      if (err instanceof PersonaHubError &&
          (err.delivered === 'none' || err.status === 409 || err.status === 423 || err.code === 'agent_stopped')) {
        turn.clientMsgIds.delete(clientMsgId);
        turn.pendingSteers.delete(clientMsgId);
        return 'not_steerable';
      }
      return 'unconfirmed';
    }
  }

  private consumeSteer(turn: ActiveTurn, clientMsgId: string): void {
    const ids = turn.pendingSteers.get(clientMsgId);
    if (!ids || this.turn !== turn || turn.done) return;
    turn.pendingSteers.delete(clientMsgId);
    if (ids.length) this.emit({ t: 'input.consumed', inputIds: ids, turnId: turn.turnId }, { turnId: turn.turnId });
  }

  async interrupt(turnId: string): Promise<void> {
    const turn = this.turn;
    if (!turn || turn.done || turn.turnId !== turnId) return;
    turn.interrupted = true;
    await this.client.interrupt(this.machineId, this.sessionId);
  }

  /**
   * Answer a pending Hub interaction (`POST /api/v1/interactions/{id}/resolve` or `/choose`).
   * Satisfies `HarnessSession.respond`.
   */
  async respond(requestId: string, decision: Decision): Promise<void> {
    const req = this.requests.get(requestId);
    if (!req) throw new Error(`no open request ${requestId}`);
    await this.client.resolveInteraction(req.interactionId, decision, { kind: req.hubKind });
    this.requests.delete(requestId);
    this.resolvedRequestIds.add(requestId);
    this.emit(
      { t: 'request.resolved', requestId, decision, by: { kind: 'host' } },
      { ...(req.turnId ? { turnId: req.turnId } : {}) },
    );
    if (decision.kind === 'deny' && decision.interruptTurn && req.turnId) {
      await this.interrupt(req.turnId);
    }
  }

  /** Alias for `respond()`, matching the Persona Hub interaction resolution terminology. */
  async resolve(requestId: string, decision: Decision): Promise<void> {
    return this.respond(requestId, decision);
  }

  async close(reason: string): Promise<void> {
    if (this.closed) return;
    const turn = this.turn;
    if (turn && !turn.done) {
      this.cancelRequests(turn.turnId);
      this.finishTurn(turn, 'interrupted', {
        code: 'session_closed',
        retryable: false,
        message: reason,
      });
    }
    this.closed = true;
    this.ws.stop();
    this.onClosed?.();
    this.queue.close();
  }

  /**
   * Detach cleanly during host shutdown without interrupting the remote session
   * or emitting any further events (`HarnessAdapter.detach`).
   */
  detach(): void {
    if (this.closed) return;
    this.closed = true;
    this.ws.stop();
    this.requests.clear();
    this.turn = undefined;
    this.onClosed?.();
    this.queue.close();
  }

  // ---- Incoming WS & HTTP catch-up handling ---------------------------------

  private handleWsFrame(frame: PersonaWsFrame): void {
    if (this.closed) return;
    if (frame.machine_id && frame.machine_id !== this.machineId) return;
    if (frame.session_id && frame.session_id !== this.sessionId) return;

    if (this.turn?.starting) {
      this.turn.pendingFrames.push(frame);
      return;
    }

    switch (frame.type) {
      case 'subscribed':
      case 'ack':
      case 'pong':
      case 'heartbeat':
        return;

      case 'text.delta':
      case 'assistant.delta':
      case 'item.delta':
      case 'delta': {
        if (!this.markSeq(frame.seq)) return;
        const delta = typeof frame.delta === 'string' ? frame.delta : typeof frame.text === 'string' ? frame.text : '';
        if (!delta) return;
        const stream =
          frame.stream === 'reasoning' || frame.stream === 'command_output' ? frame.stream : 'answer';
        const turn = this.turn;
        if (turn && !turn.done) {
          turn.sawActivity = true;
          this.consume(turn);
          if (stream === 'answer') turn.streamedText += delta;
        }
        this.emit(
          { t: 'text.delta', delta, stream },
          { ...(turn && !turn.done ? { turnId: turn.turnId } : {}), ...(frame.item_id ? { itemId: frame.item_id } : {}) },
        );
        return;
      }

      case 'item':
      case 'transcript.item':
      case 'item.added':
      case 'item.updated':
      case 'item.started':
      case 'item.completed': {
        const item = frame.item ?? (frame as unknown as PersonaHubItem);
        if (item && typeof item === 'object') {
          this.handleItem(item, frame.type);
        }
        return;
      }

      case 'items':
      case 'transcript.items': {
        const list = Array.isArray(frame.items) ? [...frame.items] : [];
        list.sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
        for (const item of list) {
          this.handleItem(item);
        }
        return;
      }

      case 'agent.needs_you':
      case 'interaction.opened':
      case 'interaction.created':
      case 'interaction.pending': {
        if (!this.markSeq(frame.seq)) return;
        const rawInteraction: PersonaHubInteraction = frame.interaction ?? (frame as unknown as PersonaHubInteraction);
        const interactionId =
          rawInteraction.id ??
          rawInteraction.interaction_id ??
          frame.interaction_id ??
          frame.id;
        if (typeof interactionId === 'string' && interactionId) {
          this.openInteraction(interactionId, rawInteraction);
        }
        return;
      }

      case 'interaction.resolved':
      case 'interaction.closed':
      case 'interaction.answered': {
        if (!this.markSeq(frame.seq)) return;
        const interactionId = frame.interaction_id ?? frame.id ?? frame.interaction?.id;
        if (typeof interactionId !== 'string' || !interactionId) return;
        const req = this.requests.get(interactionId);
        if (!req) return;
        this.requests.delete(interactionId);
        this.resolvedRequestIds.add(interactionId);
        const { decision, by } = mapExternalInteractionResolution(frame);
        this.emit(
          { t: 'request.resolved', requestId: interactionId, decision, by },
          { ...(req.turnId ? { turnId: req.turnId } : {}) },
        );
        return;
      }

      case 'agent.finished':
      case 'turn.completed':
      case 'session.idle': {
        if (!this.markSeq(frame.seq)) return;
        const turn = this.turn;
        if (!turn || turn.done) return;
        if (frame.client_msg_id && !turn.clientMsgIds.has(frame.client_msg_id)) return;
        if (typeof frame.text === 'string' && frame.text) {
          turn.lastSnapshotText = frame.text;
        }
        if (frame.usage !== undefined) {
          turn.usage = frame.usage;
        }
        const statusStr = typeof frame.status === 'string' ? frame.status.toLowerCase() : '';
        if (statusStr === 'failed' || statusStr === 'error' || typeof frame.error === 'string') {
          this.finishTurn(turn, 'failed', {
            code: frame.code ?? 'agent_error',
            retryable: false,
            message: frame.error ?? frame.message ?? 'remote turn failed',
          });
        } else if (turn.interrupted || statusStr === 'interrupted' || statusStr === 'cancelled' || statusStr === 'canceled') {
          this.finishTurn(turn, 'interrupted');
        } else {
          this.finishTurn(turn, 'completed');
        }
        return;
      }

      case 'session.status':
      case 'session.updated': {
        if (!this.markSeq(frame.seq)) return;
        const st = (frame.status ?? frame.state ?? '').toLowerCase();
        if (st === 'offline' || st === 'interrupted' || st === 'error' || st === 'closed') {
          const msg = frame.message ?? frame.reason ?? `remote session became ${st}`;
          this.handleRemoteErrorOrOffline(st === 'error' ? 'session_error' : 'session_offline', msg, st === 'offline' || st === 'closed');
        } else if (st === 'idle') {
          const turn = this.turn;
          if (
            turn &&
            !turn.done &&
            (turn.sawActivity || (frame.client_msg_id !== undefined && turn.clientMsgIds.has(frame.client_msg_id)))
          ) {
            this.finishTurn(turn, turn.interrupted ? 'interrupted' : 'completed');
          }
          this.emit({ t: 'session.state', state: 'idle' });
        } else if (st === 'working' || st === 'running') {
          this.emit({ t: 'session.state', state: 'running' });
        } else if (st === 'blocked' || st === 'waiting') {
          this.emit({ t: 'session.state', state: 'requires_action' });
        }
        return;
      }

      case 'agent.error':
      case 'session.error':
      case 'session.offline':
      case 'session.closed': {
        if (!this.markSeq(frame.seq)) return;
        const msg = frame.message ?? frame.error ?? frame.reason ?? frame.type;
        const isTerminal = frame.type === 'session.offline' || frame.type === 'session.closed';
        this.handleRemoteErrorOrOffline(frame.code ?? frame.type, msg, isTerminal);
        return;
      }

      default:
        this.emit(
          { t: 'native', name: `persona/${frame.type}` },
          { ...(this.turn && !this.turn.done ? { turnId: this.turn.turnId } : {}), native: frame },
        );
    }
  }

  private handleItem(item: PersonaHubItem, hintType?: string): void {
    if (this.closed) return;
    if (!this.markSeq(item.seq)) return;

    const turn = this.turn && !this.turn.done ? this.turn : undefined;
    const at = turn ? { turnId: turn.turnId } : {};

    // User echo: marks turn inputs consumed when matching our client_msg_id.
    if (item.role === 'user') {
      if (turn && item.client_msg_id && turn.clientMsgIds.has(item.client_msg_id)) {
        turn.sawActivity = true;
        if (item.client_msg_id.startsWith('aio-steer:')) this.consumeSteer(turn, item.client_msg_id);
        else this.consume(turn);
      }
      return;
    }

    // Pending interaction carried in transcript item.
    if (item.kind === 'interaction' || item.interaction) {
      const rawInteraction = item.interaction ?? (item as unknown as PersonaHubInteraction);
      const interactionId = item.interaction_id ?? rawInteraction.id ?? rawInteraction.interaction_id ?? item.id;
      if (interactionId) {
        this.openInteraction(interactionId, rawInteraction);
      }
      return;
    }

    // Reasoning / thinking block.
    if (item.kind === 'reasoning' || item.kind === 'thinking') {
      if (turn) {
        turn.sawActivity = true;
        this.consume(turn);
      }
      if (item.text) {
        this.emit({ t: 'text.delta', delta: item.text, stream: 'reasoning' }, at);
      }
      return;
    }

    // Error item.
    if (item.kind === 'error') {
      if (turn) {
        this.finishTurn(turn, 'failed', {
          code: 'agent_error',
          retryable: false,
          message: item.text ?? 'remote agent error',
        });
      }
      return;
    }

    // Tool call / tool result item.
    const kindLower = item.kind?.toLowerCase() ?? '';
    const isTool =
      TOOL_KINDS.has(kindLower) ||
      hintType === 'item.started' ||
      hintType === 'item.completed' ||
      Boolean(item.tool_name || item.tool_use_id);
    if (isTool) {
      if (turn) {
        turn.sawActivity = true;
        this.consume(turn);
      }
      const summary = mapHubItemToSummary(item);
      if (hintType === 'item.started' && item.status === undefined) {
        summary.status = 'running';
      } else if (hintType === 'item.completed' && item.status === undefined) {
        summary.status = item.is_error ? 'failed' : 'completed';
      }

      if (summary.status === 'running') {
        if (turn) turn.items.set(summary.itemId, summary);
        this.emit({ t: 'item.started', item: summary }, { ...at, itemId: summary.itemId });
      } else {
        const prev = turn?.items.get(summary.itemId);
        const merged: ItemSummary = prev
          ? {
              ...prev,
              ...summary,
              title: item.title || item.tool_name ? summary.title : prev.title,
              type: item.kind === 'tool_result' ? prev.type : summary.type,
              inputSummary: summary.inputSummary ?? prev.inputSummary,
              tool: summary.tool ?? prev.tool,
            }
          : summary;
        if (item.kind === 'tool_result' && merged.type === 'command') {
          const execution = commandExecution(item.output);
          if (execution) merged.execution = execution;
        }
        turn?.items.delete(summary.itemId);
        this.emit({ t: 'item.completed', item: merged }, { ...at, itemId: merged.itemId });
      }
      return;
    }

    // Assistant text item.
    if (item.role === 'assistant' || item.kind === 'text' || item.text !== undefined) {
      const text = item.text ?? item.delta ?? '';
      if (!text) return;
      if (turn) {
        turn.sawActivity = true;
        this.consume(turn);
        turn.lastSnapshotText = text;
      }
      this.emit({ t: 'text.snapshot', text, final: Boolean(item.final) }, at);
    }
  }

  private openInteraction(interactionId: string, raw: PersonaHubInteraction): void {
    if (this.requests.has(interactionId) || this.resolvedRequestIds.has(interactionId)) return;
    const turn = this.turn && !this.turn.done ? this.turn : undefined;
    if (turn) {
      turn.sawActivity = true;
      this.consume(turn);
    }
    const { body, hubKind } = mapInteractionToRequestOpened(interactionId, raw);
    this.requests.set(interactionId, {
      interactionId,
      turnId: turn?.turnId,
      hubKind,
    });
    this.emit(body, {
      ...(turn ? { turnId: turn.turnId } : {}),
      ...(raw.tool_use_id ? { itemId: raw.tool_use_id } : {}),
    });
  }

  /** Fetch missed items via HTTP `/items?after_seq=N` and check session state for completion/offline. */
  async catchUp(): Promise<void> {
    if (this.closed) return;
    const res = await this.client.fetchItems(this.machineId, this.sessionId, this.lastSeq);
    const sorted = [...res.items].sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
    for (const item of sorted) {
      this.handleItem(item);
    }
    if (this.closed) return;
    const turn = this.turn;
    if (turn && !turn.done && !turn.starting) {
      const row = await this.client.getSession(this.machineId, this.sessionId).catch(() => undefined);
      if (!row || this.closed || turn.done) return;
      const st = row.status.toLowerCase();
      if (st === 'offline' || st === 'interrupted') {
        this.handleRemoteErrorOrOffline('session_offline', `remote session is ${st}`, st === 'offline');
      } else if (st === 'idle' && !row.starting && (row.pending_interactions ?? 0) === 0 && turn.sawActivity) {
        this.finishTurn(turn, turn.interrupted ? 'interrupted' : 'completed');
      }
    }
  }

  private handleRemoteErrorOrOffline(code: string, message: string, closeSession: boolean): void {
    const turn = this.turn;
    if (turn && !turn.done) {
      this.cancelRequests(turn.turnId);
      this.finishTurn(turn, 'failed', { code, retryable: false, message });
    }
    this.emit({ t: 'session.state', state: 'error' });
    if (closeSession && !this.closed) {
      this.emit({ t: 'notice', code: 'other', message }, { level: 'detail' });
      this.closed = true;
      this.ws.stop();
      this.onClosed?.();
      this.queue.close();
    }
  }

  private consume(turn: ActiveTurn): void {
    if (turn.consumed || turn.done) return;
    turn.consumed = true;
    if (turn.inputIds.length) {
      this.emit({ t: 'input.consumed', inputIds: [...turn.inputIds], turnId: turn.turnId }, { turnId: turn.turnId });
    }
  }

  private cancelRequests(turnId: string): void {
    for (const [id, req] of [...this.requests]) {
      if (req.turnId !== turnId) continue;
      this.requests.delete(id);
      this.resolvedRequestIds.add(id);
      this.emit({ t: 'request.resolved', requestId: id, decision: null, by: 'runtime_cancelled' }, { turnId });
    }
  }

  private finishTurn(
    turn: ActiveTurn,
    status: BodyOf<'turn.completed'>['status'],
    error?: BodyOf<'turn.completed'>['error'],
  ): void {
    if (turn.done) return;
    turn.done = true;
    this.cancelRequests(turn.turnId);
    for (const [itemId, item] of turn.items) {
      this.emit({ t: 'item.completed', item: { ...item, status: 'skipped' } }, { turnId: turn.turnId, itemId });
    }
    turn.items.clear();
    if (!turn.consumed) this.memo.reset();
    const finalText = (turn.lastSnapshotText || turn.streamedText).trim();
    if (status === 'completed' && finalText) {
      this.emit({ t: 'text.snapshot', text: finalText, final: true }, { turnId: turn.turnId });
    }
    const body: BodyOf<'turn.completed'> = {
      t: 'turn.completed',
      turnId: turn.turnId,
      status,
      ...(turn.usage !== undefined ? { usage: turn.usage } : {}),
      ...(error && status !== 'completed' ? { error } : {}),
    };
    this.emit(body, { turnId: turn.turnId });
    if (this.turn === turn) this.turn = undefined;
  }
}
