import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import type { ContentBlock, Decision, RequestOpened, SessionEvent } from '@agents-io/protocol';
import {
  interactionId,
  lightItem,
  mapSessionEventToItems,
  pageItems,
  type ItemsPage,
  type ItemsQueryParams,
  type RuntimeItem,
} from './items.js';
import {
  PersonaRuntime,
  type CloseParams,
  type HubTool,
  type HubToolCallResult,
  type InteractionPayload,
  type InteractionResolution,
  type InterruptParams,
  type PersonaRuntimeOptions,
  type RenameParams,
  type RuntimeDriver,
  type RuntimeSessionRow,
  type SendParams,
  type StartParams,
} from './runtime.js';
import { RpcError } from './wire.js';

export interface PersistedSessionMeta {
  id: string;
  sessionKey: string;
  title: string;
  cwd: string;
  assistant: boolean;
  model?: string;
  permissionMode?: string;
  effort?: string;
  memoryDir?: string;
  supervisionInstructions?: string;
  history: string;
  updatedAt: number;
}

/**
 * Minimal execution backend an `AgentsIoRuntimeDriver` delegates turns to
 * (implemented by a `Gateway` / `LocalClient` adapter, or a fake in unit tests).
 */
export interface AgentsIoRuntimeBackend {
  /** Prepare or register a session key in agents-io (e.g. `session.prepare` or lane open). */
  openSession?(args: {
    sessionId: string;
    sessionKey: string;
    cwd: string;
    assistant: boolean;
    model?: string;
    mode?: string;
    memoryDir?: string;
    supervisionInstructions?: string;
    assistantTools?: readonly HubTool[];
  }): Promise<{ workerPid?: number; model?: string } | void>;
  /** Submit one turn's input (with optional hidden `<persona-context>` block and images for the model). */
  sendInput(args: {
    sessionId: string;
    sessionKey: string;
    text: string;
    images?: unknown[];
    context?: string;
    clientMsgId?: string;
    assistant: boolean;
    mode?: string;
    memoryDir?: string;
    assistantTools?: readonly HubTool[];
    callAssistantTool?: (name: string, toolArgs: Record<string, unknown>) => Promise<HubToolCallResult>;
  }): Promise<{ queued?: boolean; workerPid?: number } | void>;
  /** Interrupt the active turn on this session. */
  interrupt(sessionKey: string): Promise<{ settled?: boolean } | void>;
  /** Apply or clear authoritative per-session supervision instructions (rule 6 of Persona runtime spec). */
  setSupervisionInstructions?(sessionKey: string, instructions: string | null): Promise<void>;
  /** Resolve an open approval/question request on this session. */
  resolveRequest?(sessionKey: string, requestId: string, decision: Decision): Promise<void>;
  /** Optional local UI fallback when the phone dismisses an interaction. */
  fallbackResolve?(sessionKey: string, req: RequestOpened): Promise<Decision | undefined>;
  /** Close/retire a session. */
  closeSession?(sessionKey: string): Promise<void>;
  /** Load persisted session metadata across daemon restarts. */
  loadPersistedSessions?(): PersistedSessionMeta[];
  /** Save or update persisted session metadata. */
  savePersistedSession?(meta: PersistedSessionMeta): void;
  /** Delete persisted session metadata. */
  deletePersistedSession?(sessionId: string): void;
  /** Read durable session events to rebuild items after a restart. */
  readSessionEvents?(sessionKey: string): SessionEvent[];
  /** Ensure a live event subscription is active for `sessionKey` (optionally from `fromSeq`). */
  ensureSubscribed?(sessionKey: string, fromSeq?: number): void;
}

interface ManagedSession {
  id: string;
  sessionKey: string;
  title: string;
  /** Original cwd from `session.start` — preserved for the whole life of assistant chats. */
  cwd: string;
  assistant: boolean;
  model?: string;
  permissionMode?: string;
  effort?: string;
  memoryDir?: string;
  supervisionInstructions?: string;
  history: string;
  busy: boolean;
  updatedAt: number;
  items: RuntimeItem[];
  streamText: string;
  activeRequests: Map<string, { personaId: string; abort: AbortController }>;
  workerPid?: number;
}

const VALID_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;

/**
 * Bridges Persona runtime RPC calls (`session.start/send/interrupt`, streaming items,
 * phone-first interaction cards, `mcp.tools { assistant: true }`, and `assistantPid`)
 * onto an `agents-io` backend.
 */
export class AgentsIoRuntimeDriver implements RuntimeDriver {
  private readonly sessions = new Map<string, ManagedSession>();
  private readonly byKey = new Map<string, ManagedSession>();
  private runtime?: PersonaRuntime;
  private readonly assistantDir?: string;

  constructor(
    private readonly backend: AgentsIoRuntimeBackend,
    opts: { assistantDir?: string } = {},
  ) {
    this.assistantDir = opts.assistantDir;
  }

  attach(runtime: PersonaRuntime): void {
    this.runtime = runtime;
  }

  getSession(sessionId: string): ManagedSession | undefined {
    return this.sessions.get(sessionId);
  }

  getSessionByKey(sessionKey: string): ManagedSession | undefined {
    return this.byKey.get(sessionKey);
  }

  /** Rehydrate all persisted sessions from the backend store and durable event logs (called on daemon startup). */
  rehydrateAll(): void {
    const persisted = this.backend.loadPersistedSessions?.() ?? [];
    for (const meta of persisted) {
      if (this.sessions.has(meta.id)) continue;
      this.restoreFromMeta(meta);
    }
  }

  isAssistantSession(sessionId: string): boolean {
    const s = this.sessions.get(sessionId) ?? this.rehydrateOne(sessionId);
    if (!s) return false;
    return s.assistant || (this.assistantDir !== undefined && s.cwd === this.assistantDir);
  }

  /** Report (or clear with 0) the dedicated local worker PID of an assistant session. */
  setWorkerPid(sessionId: string, pid: number): boolean {
    const s = this.sessions.get(sessionId);
    if (!s || !s.assistant) return false;
    if (pid > 0) s.workerPid = pid;
    else delete s.workerPid;
    return this.runtime?.assistantPid(sessionId, pid) ?? false;
  }

  /**
   * Feed an `agents-io` `SessionEvent` (from Hub subscription) into the Persona runtime:
   * updates streaming deltas, appends persisted items, manages phone-first interaction cards,
   * and refreshes session status.
   */
  handleSessionEvent(sessionKey: string, ev: SessionEvent): void {
    const s = this.byKey.get(sessionKey);
    if (!s) return;
    const b = ev.body;
    s.updatedAt = ev.ts || Date.now();

    if (b.t === 'turn.started') {
      s.busy = true;
      s.streamText = '';
      this.runtime?.sessionsChanged(0);
      return;
    }

    if (b.t === 'text.delta') {
      s.streamText += b.delta;
      this.runtime?.stream(s.id, s.streamText);
      return;
    }

    if (b.t === 'text.snapshot') {
      this.runtime?.streamEnd(s.id);
      s.streamText = '';
      this.appendMapped(s, ev);
      return;
    }

    if (b.t === 'request.opened') {
      void this.handleRequestOpened(s, b);
      return;
    }

    if (b.t === 'request.resolved') {
      const entry = s.activeRequests.get(b.requestId);
      if (entry) {
        s.activeRequests.delete(b.requestId);
        entry.abort.abort();
        this.runtime?.cancelInteraction(entry.personaId);
      }
      this.runtime?.sessionsChanged(0);
      return;
    }

    if (b.t === 'turn.completed' || b.t === 'turn.failed' || b.t === 'turn.interrupted') {
      this.runtime?.streamEnd(s.id);
      s.streamText = '';
      s.busy = false;
      this.appendMapped(s, ev);
      this.runtime?.sessionsChanged(0);
      return;
    }

    this.appendMapped(s, ev);
  }

  // ---- RuntimeDriver methods ----------------------------------------------

  async listSessions(): Promise<RuntimeSessionRow[]> {
    const out: RuntimeSessionRow[] = [];
    for (const s of this.sessions.values()) {
      const lastAssistant = [...s.items].reverse().find((i) => i.role === 'assistant' && i.kind === 'text');
      const status = s.activeRequests.size > 0 ? 'blocked' : s.busy ? 'working' : s.items.length > 0 ? 'done' : 'idle';
      out.push({
        session_id: s.id,
        title: s.title,
        cwd: s.cwd,
        status,
        updated_at: new Date(s.updatedAt).toISOString(),
        rev: s.items.length,
        last_text: lastAssistant?.text ?? '',
        space_id: s.cwd,
        space_name: basename(s.cwd) || s.cwd,
        ...(s.model ? { model: s.model } : {}),
        ...(s.permissionMode ? { permission_mode: s.permissionMode } : {}),
        ...(s.effort ? { effort: s.effort } : {}),
        started_by_persona: true,
      });
    }
    return out;
  }

  async items(params: ItemsQueryParams): Promise<ItemsPage> {
    const s = this.require(params.session_id);
    return pageItems(s.items, params, { history: s.history, toSeq: s.items.length });
  }

  async cursor(sessionId: string): Promise<{ to_seq: number; history: string }> {
    const s = this.require(sessionId);
    return { to_seq: s.items.length, history: s.history };
  }

  async item(params: { session_id: string; item_id: string }): Promise<RuntimeItem> {
    const s = this.require(params.session_id);
    const it = s.items.find((x) => x.id === params.item_id);
    if (!it) throw new RpcError(`no item ${params.item_id}`, 'not_found');
    return it;
  }

  async start(params: StartParams): Promise<{ session: RuntimeSessionRow }> {
    const cwd = typeof params.cwd === 'string' && params.cwd.trim() ? params.cwd : process.cwd();
    const requestedId =
      typeof params.session_id === 'string' && VALID_SESSION_ID.test(params.session_id) && !this.sessions.has(params.session_id)
        ? params.session_id
        : undefined;
    const id = requestedId ?? `aio-${randomUUID().slice(0, 12)}`;
    const sessionKey = `persona-rt:${id}`;
    const assistant = params.assistant === true || (this.assistantDir !== undefined && cwd === this.assistantDir);
    const initialMode = params.mode ?? params.permission_mode;

    const s: ManagedSession = {
      id,
      sessionKey,
      title: basename(cwd) || id,
      cwd,
      assistant,
      ...(params.model ? { model: params.model } : {}),
      ...(initialMode ? { permissionMode: initialMode } : {}),
      ...(params.effort ? { effort: params.effort } : {}),
      ...(params.memory_dir ? { memoryDir: params.memory_dir } : {}),
      history: `aio:${id}`,
      busy: false,
      updatedAt: Date.now(),
      items: [],
      streamText: '',
      activeRequests: new Map(),
    };

    if (params.supervision_instructions !== undefined) {
      await this.applySupervisionPolicy(s, params.supervision_instructions);
    }

    this.sessions.set(id, s);
    this.byKey.set(sessionKey, s);
    this.persist(s);

    let assistantTools: readonly HubTool[] | undefined;
    if (assistant && this.runtime) {
      assistantTools = this.runtime.assistantTools;
      if (assistantTools.length === 0 && this.runtime.hubConnected) {
        try {
          // Query session-less assistant toolset during start (before the row is owned by the node).
          assistantTools = await this.runtime.tools({ assistant: true });
        } catch {
          assistantTools = this.runtime.assistantTools;
        }
      }
    }

    const opened = await this.backend.openSession?.({
      sessionId: id,
      sessionKey,
      cwd,
      assistant,
      ...(params.model ? { model: params.model } : {}),
      ...(initialMode ? { mode: initialMode } : {}),
      ...(params.memory_dir ? { memoryDir: params.memory_dir } : {}),
      ...(s.supervisionInstructions ? { supervisionInstructions: s.supervisionInstructions } : {}),
      ...(assistantTools ? { assistantTools } : {}),
    });
    if (opened?.model) {
      s.model = opened.model;
      this.persist(s);
    }
    if (assistant && opened?.workerPid) this.setWorkerPid(id, opened.workerPid);

    if (params.prompt || (Array.isArray(params.images) && params.images.length > 0)) {
      await this.send({
        session_id: id,
        text: params.prompt ?? '',
        ...(params.images ? { images: params.images } : {}),
        ...(params.client_msg_id ? { client_msg_id: params.client_msg_id } : {}),
        assistant,
        ...(initialMode ? { mode: initialMode } : {}),
        ...(params.memory_dir ? { memory_dir: params.memory_dir } : {}),
      });
    }

    const rows = await this.listSessions();
    const row = rows.find((r) => r.session_id === id)!;
    return { session: row };
  }

  async send(params: SendParams): Promise<{ queued?: boolean; ok?: boolean }> {
    let s = this.sessions.get(params.session_id) ?? this.rehydrateOne(params.session_id);
    if (!s) {
      // Per Persona runtime spec, send must handle sessions persisted by the node even when absent from memory.
      if (!VALID_SESSION_ID.test(params.session_id)) {
        throw new RpcError(`no session ${params.session_id}`, 'not_found');
      }
      const id = params.session_id;
      const sessionKey = `persona-rt:${id}`;
      const cwd = this.assistantDir ?? process.cwd();
      const assistant = params.assistant === true || this.assistantDir !== undefined;
      s = {
        id,
        sessionKey,
        title: basename(cwd) || id,
        cwd,
        assistant,
        ...(params.mode ? { permissionMode: params.mode } : {}),
        ...(params.memory_dir ? { memoryDir: params.memory_dir } : {}),
        // Fresh epoch token so clients detect that items could not be restored from disk.
        history: `aio:${id}:${randomUUID().slice(0, 8)}`,
        busy: false,
        updatedAt: Date.now(),
        items: [],
        streamText: '',
        activeRequests: new Map(),
      };
      this.sessions.set(id, s);
      this.byKey.set(sessionKey, s);
      this.persist(s);
      await this.backend.openSession?.({
        sessionId: id,
        sessionKey,
        cwd,
        assistant,
        ...(params.mode ? { mode: params.mode } : {}),
        ...(params.memory_dir ? { memoryDir: params.memory_dir } : {}),
      });
    }

    // Apply supervision policy before sending any prompt (rule 6: fail closed or busy refusal before send).
    if (params.supervision_instructions !== undefined) {
      await this.applySupervisionPolicy(s, params.supervision_instructions);
    }

    const wasBusy = s.busy;
    if (params.assistant === true) s.assistant = true;
    if (params.mode) s.permissionMode = params.mode;
    if (params.memory_dir) s.memoryDir = params.memory_dir;
    this.persist(s);

    const text = params.text ?? '';
    const isAssistant = this.isAssistantSession(s.id);
    let assistantTools: readonly HubTool[] | undefined;
    if (isAssistant && this.runtime) {
      assistantTools = this.runtime.assistantTools;
      if (assistantTools.length === 0 && this.runtime.hubConnected) {
        try {
          assistantTools = await this.runtime.tools({ assistant: true });
        } catch {
          // keep empty
        }
      }
    }

    const callAssistantTool =
      isAssistant && this.runtime
        ? (name: string, toolArgs: Record<string, unknown>) =>
            this.runtime!.callTool({ name, args: toolArgs, session_id: s.id, assistant: true })
        : undefined;

    s.busy = true;
    this.runtime?.sessionsChanged(0);

    let res: { queued?: boolean; workerPid?: number } | void;
    try {
      res = await this.backend.sendInput({
        sessionId: s.id,
        sessionKey: s.sessionKey,
        text,
        ...(Array.isArray(params.images) && params.images.length > 0 ? { images: params.images } : {}),
        ...(params.context ? { context: params.context } : {}),
        ...(params.client_msg_id ? { clientMsgId: params.client_msg_id } : {}),
        assistant: isAssistant,
        ...(params.mode ?? s.permissionMode ? { mode: params.mode ?? s.permissionMode } : {}),
        ...(s.memoryDir ? { memoryDir: s.memoryDir } : {}),
        ...(assistantTools ? { assistantTools } : {}),
        ...(callAssistantTool ? { callAssistantTool } : {}),
      });
    } catch (err) {
      s.busy = wasBusy;
      this.runtime?.sessionsChanged(0);
      throw err;
    }

    // Append visible user item WITHOUT `<persona-context>` and with `client_msg_id` ONLY when provided.
    const userItem: Omit<RuntimeItem, 'id' | 'seq' | 'ts'> = {
      role: 'user',
      kind: 'text',
      text: text || (Array.isArray(params.images) && params.images.length > 0 ? '[image]' : ''),
      ...(params.client_msg_id ? { client_msg_id: params.client_msg_id } : {}),
    };
    this.pushItem(s, userItem);

    if (isAssistant && res?.workerPid) this.setWorkerPid(s.id, res.workerPid);
    if (wasBusy || res?.queued) return { queued: true };
    return { ok: true };
  }

  async interrupt(params: InterruptParams): Promise<{ settled?: boolean }> {
    const s = this.require(params.session_id);
    for (const [reqId, active] of s.activeRequests) {
      s.activeRequests.delete(reqId);
      active.abort.abort();
      this.runtime?.cancelInteraction(active.personaId);
    }
    const res = await this.backend.interrupt(s.sessionKey);
    if (res?.settled === true) {
      this.runtime?.streamEnd(s.id);
      s.streamText = '';
      s.busy = false;
      this.runtime?.sessionsChanged(0);
      return { settled: true };
    }
    return {};
  }

  async rename(params: RenameParams): Promise<void> {
    const s = this.require(params.session_id);
    s.title = params.title;
    s.updatedAt = Date.now();
    this.persist(s);
  }

  async close(params: CloseParams): Promise<void> {
    const s = this.require(params.session_id);
    if (s.busy) await this.interrupt({ session_id: s.id });
    if (s.supervisionInstructions !== undefined) {
      try {
        await this.backend.setSupervisionInstructions?.(s.sessionKey, null);
      } catch {
        // best-effort clear on close
      }
      delete s.supervisionInstructions;
    }
    if (s.assistant) this.setWorkerPid(s.id, 0);
    await this.backend.closeSession?.(s.sessionKey);
    // Assistant chats stay in the runtime on interrupt-only close; explicit close drops non-assistant or releases worker.
    if (!s.assistant) {
      this.sessions.delete(s.id);
      this.byKey.delete(s.sessionKey);
      this.backend.deletePersistedSession?.(s.id);
    } else {
      this.persist(s);
    }
  }

  // ---- helpers ------------------------------------------------------------

  private async applySupervisionPolicy(s: ManagedSession, rawPolicy: string): Promise<void> {
    const next = rawPolicy.trim();
    const prev = s.supervisionInstructions ?? '';
    if (next === prev) return;
    if (s.busy) {
      throw new RpcError('cannot change supervision_instructions while session is busy', 'busy', { delivered: 'none' });
    }
    if (!this.backend.setSupervisionInstructions) {
      throw new RpcError('supervision policy channel is unavailable', 'assistant_supervision_runtime', { delivered: 'none' });
    }
    try {
      await this.backend.setSupervisionInstructions(s.sessionKey, next || null);
    } catch (err) {
      const code = (err as { code?: string })?.code;
      if (code === 'busy') {
        throw new RpcError(err instanceof Error ? err.message : 'session is busy', 'busy', { delivered: 'none' });
      }
      throw new RpcError(
        err instanceof Error ? err.message : 'failed to apply supervision policy',
        'assistant_supervision_runtime',
        { delivered: 'none' },
      );
    }
    if (next) s.supervisionInstructions = next;
    else delete s.supervisionInstructions;
    this.persist(s);
  }

  private persist(s: ManagedSession): void {
    this.backend.savePersistedSession?.({
      id: s.id,
      sessionKey: s.sessionKey,
      title: s.title,
      cwd: s.cwd,
      assistant: s.assistant,
      ...(s.model ? { model: s.model } : {}),
      ...(s.permissionMode ? { permissionMode: s.permissionMode } : {}),
      ...(s.effort ? { effort: s.effort } : {}),
      ...(s.memoryDir ? { memoryDir: s.memoryDir } : {}),
      ...(s.supervisionInstructions ? { supervisionInstructions: s.supervisionInstructions } : {}),
      history: s.history,
      updatedAt: s.updatedAt,
    });
  }

  private restoreFromMeta(meta: PersistedSessionMeta): ManagedSession {
    const events = this.backend.readSessionEvents?.(meta.sessionKey) ?? [];
    const items: RuntimeItem[] = [];
    let seq = 0;
    let lastEventSeq = 0;
    for (const ev of events) {
      if (typeof ev.seq === 'number' && ev.seq > lastEventSeq) lastEventSeq = ev.seq;
      const mapped = mapSessionEventToItems(ev, () => ++seq, { includeUserInputs: true });
      if (mapped.length > 0) items.push(...mapped);
    }
    const s: ManagedSession = {
      id: meta.id,
      sessionKey: meta.sessionKey,
      title: meta.title,
      cwd: meta.cwd,
      assistant: meta.assistant,
      ...(meta.model ? { model: meta.model } : {}),
      ...(meta.permissionMode ? { permissionMode: meta.permissionMode } : {}),
      ...(meta.effort ? { effort: meta.effort } : {}),
      ...(meta.memoryDir ? { memoryDir: meta.memoryDir } : {}),
      ...(meta.supervisionInstructions ? { supervisionInstructions: meta.supervisionInstructions } : {}),
      history: meta.history || `aio:${meta.id}`,
      busy: false,
      updatedAt: meta.updatedAt || Date.now(),
      items,
      streamText: '',
      activeRequests: new Map(),
    };
    this.sessions.set(s.id, s);
    this.byKey.set(s.sessionKey, s);
    this.backend.ensureSubscribed?.(s.sessionKey, lastEventSeq);
    return s;
  }

  private rehydrateOne(sessionId: string): ManagedSession | undefined {
    const persisted = this.backend.loadPersistedSessions?.() ?? [];
    const found = persisted.find((m) => m.id === sessionId);
    if (found) return this.restoreFromMeta(found);

    const sessionKey = `persona-rt:${sessionId}`;
    const events = this.backend.readSessionEvents?.(sessionKey) ?? [];
    if (events.length === 0) return undefined;
    const cwd = this.assistantDir ?? process.cwd();
    return this.restoreFromMeta({
      id: sessionId,
      sessionKey,
      title: basename(cwd) || sessionId,
      cwd,
      assistant: true,
      history: `aio:${sessionId}`,
      updatedAt: events[events.length - 1]?.ts ?? Date.now(),
    });
  }

  private require(sessionId: string): ManagedSession {
    const s = this.sessions.get(sessionId) ?? this.rehydrateOne(sessionId);
    if (!s) throw new RpcError(`no session ${sessionId}`, 'not_found');
    return s;
  }

  private pushItem(s: ManagedSession, partial: Omit<RuntimeItem, 'id' | 'seq' | 'ts'>): RuntimeItem {
    const seq = s.items.length + 1;
    const it: RuntimeItem = { id: `${seq}#0`, seq, ts: new Date().toISOString(), ...partial };
    s.items.push(it);
    s.updatedAt = Date.now();
    this.runtime?.append(s.id, { items: [lightItem(it)], fromSeq: seq - 1, toSeq: seq, history: s.history });
    return it;
  }

  private appendMapped(s: ManagedSession, ev: SessionEvent): void {
    const startSeq = s.items.length;
    let cursor = startSeq;
    const mapped = mapSessionEventToItems(ev, () => ++cursor);
    if (mapped.length === 0) return;
    s.items.push(...mapped);
    s.updatedAt = Date.now();
    this.runtime?.append(s.id, {
      items: mapped.map(lightItem),
      fromSeq: startSeq,
      toSeq: s.items.length,
      history: s.history,
    });
  }

  private async handleRequestOpened(s: ManagedSession, req: RequestOpened): Promise<void> {
    const rt = this.runtime;
    if (!rt) return;

    const pid = interactionId(rt.id, s.id, req.kind, req.requestId);
    const ac = new AbortController();
    s.activeRequests.set(req.requestId, { personaId: pid, abort: ac });
    rt.sessionsChanged(0);

    try {
      let decision: Decision | undefined;
      if (rt.phoneFirst(s.id)) {
        const payload = buildInteractionPayload(pid, s.id, req);
        const res = await rt.ask(payload, { signal: ac.signal });
        if (!res.dismiss) {
          decision = resolutionToDecision(req, res);
        }
      }
      if (!decision && !ac.signal.aborted) {
        decision = await this.backend.fallbackResolve?.(s.sessionKey, req);
      }
      if (decision && !ac.signal.aborted) {
        await this.backend.resolveRequest?.(s.sessionKey, req.requestId, decision);
      }
    } catch {
      // Aborted by interrupt or external resolution.
    } finally {
      if (s.activeRequests.get(req.requestId)?.abort === ac) {
        s.activeRequests.delete(req.requestId);
        rt.sessionsChanged(0);
      }
    }
  }
}

export function buildInteractionPayload(id: string, sessionId: string, req: RequestOpened): InteractionPayload {
  if (req.kind === 'question' && req.questions?.length) {
    return {
      id,
      kind: 'question',
      session_id: sessionId,
      questions: req.questions.map((q) => ({
        question: q.text,
        ...(q.header ? { header: q.header } : {}),
        ...(q.options?.length ? { options: q.options.map((o) => ({ label: o.label, ...(o.description ? { description: o.description } : {}) })) } : {}),
        ...(q.multiSelect ? { multi_select: true } : {}),
      })),
    };
  }
  return {
    id,
    kind: 'permission',
    session_id: sessionId,
    tool_name: req.title || 'Tool',
    tool_input: req.inputPreview ? { preview: req.inputPreview } : {},
    summary: req.title,
  };
}

export function resolutionToDecision(req: RequestOpened, res: InteractionResolution): Decision {
  if (req.kind === 'question') {
    const rawAnswers = res.answers ?? {};
    const answers: Record<string, string | string[]> = {};
    if (req.questions?.length) {
      for (const q of req.questions) {
        const v = rawAnswers[q.text] ?? rawAnswers[q.id];
        if (v !== undefined) answers[q.id] = q.multiSelect ? v.split(', ').filter(Boolean) : v;
      }
    } else {
      Object.assign(answers, rawAnswers);
    }
    return { kind: 'answer', answers };
  }
  if (res.allow === true || res.approve === true) {
    return res.always ? { kind: 'allow_session' } : { kind: 'allow_once' };
  }
  const msg = res.message ?? res.feedback;
  return { kind: 'deny', ...(msg ? { message: msg } : {}) };
}

/** Convenience factory wiring `AgentsIoRuntimeDriver` + `PersonaRuntime` with `caps.assistant: true`. */
export function createAgentsIoPersonaRuntime(
  backend: AgentsIoRuntimeBackend,
  opts: PersonaRuntimeOptions & { assistantDir?: string } = {},
): { runtime: PersonaRuntime; driver: AgentsIoRuntimeDriver } {
  const driver = new AgentsIoRuntimeDriver(backend, { assistantDir: opts.assistantDir });
  const runtime = new PersonaRuntime(driver, {
    runtime: opts.runtime ?? 'agents-io',
    name: opts.name ?? 'agents-io',
    launcher: opts.launcher ?? 'agents-io',
    assistant: opts.assistant ?? true,
    supervisionPolicy: opts.supervisionPolicy ?? typeof backend.setSupervisionInstructions === 'function',
    ...opts,
  });
  driver.attach(runtime);
  return { runtime, driver };
}

/** Build standard `ContentBlock[]` for agents-io from text and optional hidden `<persona-context>`. */
export function buildAssistantInputContent(text: string, context?: string): ContentBlock[] {
  const blocks: ContentBlock[] = [];
  if (context && context.trim()) {
    blocks.push({ type: 'text', text: `<persona-context>\n${context}\n</persona-context>` });
  }
  if (text) {
    blocks.push({ type: 'text', text });
  }
  return blocks;
}
