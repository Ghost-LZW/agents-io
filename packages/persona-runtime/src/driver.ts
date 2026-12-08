import { randomUUID } from 'node:crypto';
import { basename } from 'node:path';
import { restoreEach, type BodyOf, type ContentBlock, type Decision, type RestoreFailure, type SessionEvent } from '@agents-io/protocol';
import {
  appToolName,
  interactionId,
  lightItem,
  mapSessionEventToItems,
  pageItems,
  stripPersonaContext,
  type ItemsPage,
  type ItemsQueryParams,
  type RuntimeItem,
} from './items.js';
import {
  PersonaRuntime,
  type CloseParams,
  type HubTool,
  type HubToolCallResult,
  type InboxPolicy,
  type InteractionPayload,
  type InteractionResolution,
  type InterruptParams,
  type ModesParams,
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
  origin?: string;
  inboxPolicy?: InboxPolicy;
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
    effort?: string;
    memoryDir?: string;
    supervisionInstructions?: string;
    origin?: string;
    inboxPolicy?: InboxPolicy;
    env?: Record<string, string>;
    assistantTools?: readonly HubTool[];
    /** Eagerly start the lane's harness child process so its real OS PID can be attested immediately. */
    eager?: boolean;
    /** Close any existing lane for `sessionKey` before reopening (e.g. `restart_worker: true`). */
    reset?: boolean;
  }): Promise<{ workerPid?: number; model?: string } | void>;
  /** Update run config (mode/effort) without closing or re-setting per-session instructions while busy. */
  updateRunConfig?(args: {
    sessionKey: string;
    mode?: string;
    effort?: string;
    origin?: string;
    env?: Record<string, string>;
  }): Promise<void> | void;
  /** Return the OS PID of the live harness child process backing `sessionKey`, if any. */
  getWorkerPid?(sessionKey: string): number | undefined;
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
    effort?: string;
    memoryDir?: string;
    origin?: string;
    inboxPolicy?: InboxPolicy;
    env?: Record<string, string>;
    assistantTools?: readonly HubTool[];
    callAssistantTool?: (name: string, toolArgs: Record<string, unknown>) => Promise<HubToolCallResult>;
  }): Promise<{ queued?: boolean; duplicate?: boolean; workerPid?: number } | void>;
  /** Interrupt the active turn on this session. */
  interrupt(sessionKey: string): Promise<{ settled?: boolean } | void>;
  /** Apply or clear authoritative per-session supervision instructions (rule 6 of Persona runtime spec). */
  setSupervisionInstructions?(sessionKey: string, instructions: string | null): Promise<void>;
  /** Resolve an open approval/question request on this session. */
  resolveRequest?(sessionKey: string, requestId: string, decision: Decision): Promise<void>;
  /** Optional local UI fallback when the phone dismisses an interaction. */
  fallbackResolve?(sessionKey: string, req: BodyOf<'request.opened'>): Promise<Decision | undefined>;
  /** Close/retire a session. */
  closeSession?(sessionKey: string, sessionId?: string): Promise<void>;
  /** Load persisted session metadata across daemon restarts. */
  loadPersistedSessions?(): PersistedSessionMeta[];
  /** Optional logger for startup restore warnings. */
  log?(level: 'warn' | 'error', msg: string): void;
  /** Optional structured startup restore failure callback. */
  onRestoreFailure?(failure: RestoreFailure): void;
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
  origin?: string;
  inboxPolicy?: InboxPolicy;
  /** Latest in-memory `caps.assistant_environment` snapshot (never persisted or logged). */
  env?: Record<string, string>;
  history: string;
  busy: boolean;
  updatedAt: number;
  items: RuntimeItem[];
  streamText: string;
  lastNonFinalText?: string;
  activeTurnId?: string;
  activeRequests: Map<string, { personaId: string; abort: AbortController }>;
  workerPid?: number;
  pendingClearSupervision?: boolean;
}

const VALID_SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;

/** For `origin: "inbox"` sessions, never allow or report auto, plan, or bypassPermissions modes. */
export function clampInboxMode(mode: string | undefined): string {
  const m = (mode ?? '').trim().toLowerCase();
  if (!m || m === 'auto' || m === 'plan' || m === 'bypass' || m === 'bypasspermissions' || m === 'bypass_permissions') {
    return 'default';
  }
  return mode!.trim();
}

export function sessionKeyFor(sessionId: string, origin?: string): string {
  return origin === 'inbox' ? `persona-rt-inbox:${sessionId}` : `persona-rt:${sessionId}`;
}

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
  private readonly personaAgent?: string;

  constructor(
    private readonly backend: AgentsIoRuntimeBackend,
    opts: { assistantDir?: string; agent?: string } = {},
  ) {
    this.assistantDir = opts.assistantDir;
    this.personaAgent = opts.agent;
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
    restoreEach(
      persisted,
      (meta) => {
        if (this.sessions.has(meta.id)) return;
        this.restoreFromMeta(meta);
      },
      {
        kind: 'persona_session',
        keyOf: (m) => m.sessionKey || m.id,
        sessionKeyOf: (m) => m.sessionKey || undefined,
        ...(this.backend.log ? { log: (l, m) => this.backend.log!(l, m) } : {}),
        ...(this.backend.onRestoreFailure ? { onFailure: (f) => this.backend.onRestoreFailure?.(f) } : {}),
      },
    );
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
      s.activeTurnId = b.turnId;
      s.busy = true;
      s.streamText = '';
      delete s.lastNonFinalText;
      this.runtime?.sessionsChanged(0);
      return;
    }

    if (b.t === 'text.delta') {
      if (b.stream === 'answer' && !ev.parentItemId) {
        s.streamText += b.delta;
        this.runtime?.stream(s.id, s.streamText);
      }
      return;
    }

    if (b.t === 'text.snapshot') {
      if (!b.final) {
        if (b.text.trim().length > 0) s.lastNonFinalText = b.text;
        return;
      }
      delete s.lastNonFinalText;
      this.runtime?.streamEnd(s.id);
      s.streamText = '';
      this.appendMapped(s, ev);
      return;
    }

    if (b.t === 'request.opened') {
      void this.handleRequestOpened(s, ev, b);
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

    if (b.t === 'input.rejected') {
      if (!s.activeTurnId) {
        this.runtime?.streamEnd(s.id);
        s.streamText = '';
        delete s.lastNonFinalText;
        s.busy = false;
      }
      this.appendMapped(s, ev);
      this.runtime?.sessionsChanged(0);
      return;
    }

    if (b.t === 'turn.completed') {
      const partial = s.streamText.trim().length > 0 ? s.streamText : (s.lastNonFinalText ?? '');
      delete s.activeTurnId;
      delete s.lastNonFinalText;
      this.runtime?.streamEnd(s.id);
      s.streamText = '';
      s.busy = false;
      if (b.status !== 'completed' && partial.trim().length > 0) {
        this.pushItem(s, { role: 'assistant', kind: 'text', text: partial });
      }
      this.appendMapped(s, ev);
      this.runtime?.sessionsChanged(0);
      if (s.pendingClearSupervision && s.supervisionInstructions !== undefined) {
        void this.retryClearSupervision(s);
      }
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
      const reportedMode = s.origin === 'inbox' ? clampInboxMode(s.permissionMode) : s.permissionMode;
      out.push({
        session_id: s.id,
        ...(this.personaAgent ? { agent: this.personaAgent } : {}),
        title: s.title,
        cwd: s.cwd,
        status,
        updated_at: new Date(s.updatedAt).toISOString(),
        rev: s.items.length,
        last_text: lastAssistant?.text ?? '',
        space_id: s.cwd,
        space_name: basename(s.cwd) || s.cwd,
        ...(s.model ? { model: s.model } : {}),
        ...(reportedMode ? { permission_mode: reportedMode } : {}),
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
    const isInbox = params.origin === 'inbox';
    const sessionKey = sessionKeyFor(id, params.origin);
    const assistant = params.assistant === true || isInbox || (this.assistantDir !== undefined && cwd === this.assistantDir);
    const rawMode = params.mode ?? params.permission_mode;
    const initialMode = isInbox ? clampInboxMode(rawMode) : rawMode;

    if (isInbox && (!params.origin_token || !params.inbox_policy)) {
      throw new RpcError('origin:inbox start requires origin_token and inbox_policy', 'invalid_origin');
    }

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
      ...(isInbox ? { origin: 'inbox', inboxPolicy: params.inbox_policy } : {}),
      ...(params.env ? { env: { ...params.env } } : {}),
      history: `aio:${id}`,
      busy: false,
      updatedAt: Date.now(),
      items: [],
      streamText: '',
      activeRequests: new Map(),
    };

    let opened: { workerPid?: number; model?: string } | void;
    try {
      if (params.supervision_instructions !== undefined) {
        await this.applySupervisionPolicy(s, params.supervision_instructions, { persist: false });
      }
      opened = await this.backend.openSession?.({
        sessionId: id,
        sessionKey,
        cwd,
        assistant,
        ...(params.model ? { model: params.model } : {}),
        ...(initialMode ? { mode: initialMode } : {}),
        ...(params.effort ? { effort: params.effort } : {}),
        ...(params.memory_dir ? { memoryDir: params.memory_dir } : {}),
        ...(s.supervisionInstructions ? { supervisionInstructions: s.supervisionInstructions } : {}),
        ...(s.origin ? { origin: s.origin } : {}),
        ...(s.inboxPolicy ? { inboxPolicy: s.inboxPolicy } : {}),
        ...(s.env ? { env: s.env } : {}),
        eager: isInbox,
      });
      if (isInbox) {
        const workerPid = opened?.workerPid ?? this.backend.getWorkerPid?.(sessionKey);
        await this.attestWorkerPid(id, params.origin_token!, workerPid);
        s.workerPid = workerPid;
      }
    } catch (err) {
      await this.backend.closeSession?.(sessionKey, id).catch(() => undefined);
      if (s.supervisionInstructions !== undefined) {
        await this.backend.setSupervisionInstructions?.(sessionKey, null).catch(() => undefined);
      }
      this.backend.deletePersistedSession?.(id);
      throw err;
    }

    if (opened?.model) s.model = opened.model;
    this.sessions.set(id, s);
    this.byKey.set(sessionKey, s);
    this.persist(s);

    const effectivePid = s.workerPid ?? opened?.workerPid ?? this.backend.getWorkerPid?.(sessionKey);
    if (assistant && effectivePid) this.setWorkerPid(id, effectivePid);

    if (assistant && this.runtime && this.runtime.assistantTools.length === 0 && this.runtime.hubConnected) {
      try {
        // Query session-less assistant toolset during start (before the row is owned by the node).
        await this.runtime.tools({ assistant: true });
      } catch {
        // best-effort preload; send() retries if still empty
      }
    }

    if (params.prompt || (Array.isArray(params.images) && params.images.length > 0)) {
      await this.send({
        session_id: id,
        text: params.prompt ?? '',
        ...(params.images ? { images: params.images } : {}),
        ...(params.client_msg_id ? { client_msg_id: params.client_msg_id } : {}),
        assistant,
        ...(initialMode ? { mode: initialMode } : {}),
        ...(params.memory_dir ? { memory_dir: params.memory_dir } : {}),
        ...(s.origin ? { origin: s.origin } : {}),
        ...(s.inboxPolicy ? { inbox_policy: s.inboxPolicy } : {}),
        ...(s.env ? { env: s.env } : {}),
      });
    }

    const rows = await this.listSessions();
    const row = rows.find((r) => r.session_id === id)!;
    return { session: row };
  }

  async send(params: SendParams): Promise<{ queued?: boolean; ok?: boolean }> {
    const isInboxCall = params.origin === 'inbox';
    let s = this.sessions.get(params.session_id) ?? this.rehydrateOne(params.session_id, params.origin);
    let supervisionApplied = false;
    if (!s) {
      // Per Persona runtime spec, send must handle sessions persisted by the node even when absent from memory.
      if (!VALID_SESSION_ID.test(params.session_id)) {
        throw new RpcError(`no session ${params.session_id}`, 'not_found');
      }
      const id = params.session_id;
      const sessionKey = sessionKeyFor(id, params.origin);
      const cwd = this.assistantDir ?? process.cwd();
      const assistant = params.assistant === true || isInboxCall || this.assistantDir !== undefined;
      const mode = isInboxCall ? clampInboxMode(params.mode) : params.mode;
      if (isInboxCall && (!params.origin_token || !params.inbox_policy)) {
        throw new RpcError('origin:inbox send requires origin_token and inbox_policy', 'invalid_origin', { delivered: 'none' });
      }
      s = {
        id,
        sessionKey,
        title: basename(cwd) || id,
        cwd,
        assistant,
        ...(mode ? { permissionMode: mode } : {}),
        ...(params.memory_dir ? { memoryDir: params.memory_dir } : {}),
        ...(isInboxCall ? { origin: 'inbox', inboxPolicy: params.inbox_policy } : {}),
        ...(params.env ? { env: { ...params.env } } : {}),
        // Fresh epoch token so clients detect that items could not be restored from disk.
        history: `aio:${id}:${randomUUID().slice(0, 8)}`,
        busy: false,
        updatedAt: Date.now(),
        items: [],
        streamText: '',
        activeRequests: new Map(),
      };
      try {
        if (params.supervision_instructions !== undefined) {
          await this.applySupervisionPolicy(s, params.supervision_instructions, { persist: false });
          supervisionApplied = true;
        }
        const opened = await this.backend.openSession?.({
          sessionId: id,
          sessionKey,
          cwd,
          assistant,
          ...(mode ? { mode } : {}),
          ...(params.memory_dir ? { memoryDir: params.memory_dir } : {}),
          ...(s.supervisionInstructions ? { supervisionInstructions: s.supervisionInstructions } : {}),
          ...(s.origin ? { origin: s.origin } : {}),
          ...(s.inboxPolicy ? { inboxPolicy: s.inboxPolicy } : {}),
          ...(s.env ? { env: s.env } : {}),
          eager: isInboxCall,
        });
        const workerPid = opened?.workerPid ?? this.backend.getWorkerPid?.(sessionKey);
        if (isInboxCall) {
          await this.attestWorkerPid(id, params.origin_token!, workerPid);
        }
        if (workerPid) s.workerPid = workerPid;
      } catch (err) {
        await this.backend.closeSession?.(sessionKey, id).catch(() => undefined);
        if (s.supervisionInstructions !== undefined) {
          await this.backend.setSupervisionInstructions?.(sessionKey, null).catch(() => undefined);
        }
        this.backend.deletePersistedSession?.(id);
        throw err;
      }
      this.sessions.set(id, s);
      this.byKey.set(sessionKey, s);
      this.persist(s);
      if (assistant && s.workerPid) this.setWorkerPid(id, s.workerPid);
    } else {
      // Handle origin attestation / worker respawn / origin transition on existing session.
      const wantInbox = isInboxCall || (params.origin === undefined && s.origin === 'inbox');
      if (params.env) s.env = { ...params.env };
      if (isInboxCall) {
        if (params.inbox_policy) s.inboxPolicy = params.inbox_policy;
        if (!s.inboxPolicy) {
          throw new RpcError('origin:inbox send requires inbox_policy', 'invalid_origin', { delivered: 'none' });
        }
        const needNewLane = s.origin !== 'inbox' || params.restart_worker === true;
        if (needNewLane) {
          const oldKey = s.sessionKey;
          await this.backend.closeSession?.(oldKey, s.id);
          this.byKey.delete(oldKey);
          s.origin = 'inbox';
          s.sessionKey = sessionKeyFor(s.id, 'inbox');
          if (oldKey !== s.sessionKey) {
            s.history = `aio:${s.id}:${randomUUID().slice(0, 8)}`;
            s.items = [];
          }
          this.byKey.set(s.sessionKey, s);
        }
        // Apply supervision policy and eager openSession (with latest env/policy) BEFORE attestWorkerPid,
        // so any lane rebuild caused by supervision/env updates happens first and we attest the actual process that runs the turn.
        if (params.supervision_instructions !== undefined) {
          await this.applySupervisionPolicy(s, params.supervision_instructions);
          supervisionApplied = true;
        }
        const opened = await this.backend.openSession?.({
          sessionId: s.id,
          sessionKey: s.sessionKey,
          cwd: s.cwd,
          assistant: true,
          mode: clampInboxMode(params.mode ?? s.permissionMode),
          ...(s.effort ? { effort: s.effort } : {}),
          ...(s.memoryDir ? { memoryDir: s.memoryDir } : {}),
          ...(s.supervisionInstructions ? { supervisionInstructions: s.supervisionInstructions } : {}),
          origin: 'inbox',
          inboxPolicy: s.inboxPolicy,
          ...(s.env ? { env: s.env } : {}),
          eager: true,
          ...(needNewLane ? { reset: true } : {}),
        });
        const pid = opened?.workerPid ?? this.backend.getWorkerPid?.(s.sessionKey);
        if (params.origin_token) {
          try {
            await this.attestWorkerPid(s.id, params.origin_token, pid);
          } catch (err) {
            if (needNewLane) await this.backend.closeSession?.(s.sessionKey, s.id).catch(() => undefined);
            throw err;
          }
        }
        if (pid) this.setWorkerPid(s.id, pid);
      } else if (params.origin === '' && params.restart_worker === true && s.origin === 'inbox') {
        const oldKey = s.sessionKey;
        await this.backend.closeSession?.(oldKey, s.id);
        this.byKey.delete(oldKey);
        delete s.origin;
        delete s.inboxPolicy;
        s.sessionKey = sessionKeyFor(s.id);
        if (oldKey !== s.sessionKey) {
          s.history = `aio:${s.id}:${randomUUID().slice(0, 8)}`;
          s.items = [];
        }
        this.byKey.set(s.sessionKey, s);
        if (this.backend.setSupervisionInstructions) {
          await this.backend.setSupervisionInstructions(s.sessionKey, s.supervisionInstructions ?? null);
        }
        const opened = await this.backend.openSession?.({
          sessionId: s.id,
          sessionKey: s.sessionKey,
          cwd: s.cwd,
          assistant: s.assistant,
          ...(params.mode ?? s.permissionMode ? { mode: params.mode ?? s.permissionMode } : {}),
          ...(s.effort ? { effort: s.effort } : {}),
          ...(s.memoryDir ? { memoryDir: s.memoryDir } : {}),
          ...(s.env ? { env: s.env } : {}),
          reset: true,
        });
        const pid = opened?.workerPid ?? this.backend.getWorkerPid?.(s.sessionKey);
        if (s.assistant && pid) this.setWorkerPid(s.id, pid);
      } else if (wantInbox && params.origin_token) {
        if (params.supervision_instructions !== undefined) {
          await this.applySupervisionPolicy(s, params.supervision_instructions);
          supervisionApplied = true;
        }
        const opened = await this.backend.openSession?.({
          sessionId: s.id,
          sessionKey: s.sessionKey,
          cwd: s.cwd,
          assistant: true,
          mode: clampInboxMode(params.mode ?? s.permissionMode),
          ...(s.effort ? { effort: s.effort } : {}),
          ...(s.memoryDir ? { memoryDir: s.memoryDir } : {}),
          ...(s.supervisionInstructions ? { supervisionInstructions: s.supervisionInstructions } : {}),
          origin: 'inbox',
          ...(s.inboxPolicy ? { inboxPolicy: s.inboxPolicy } : {}),
          ...(s.env ? { env: s.env } : {}),
          eager: true,
          ...(params.restart_worker === true ? { reset: true } : {}),
        });
        const pid = opened?.workerPid ?? this.backend.getWorkerPid?.(s.sessionKey);
        await this.attestWorkerPid(s.id, params.origin_token, pid);
        if (pid) this.setWorkerPid(s.id, pid);
      }
    }

    // Apply supervision policy before sending any prompt (rule 6: fail closed or busy refusal before send).
    if (!supervisionApplied && params.supervision_instructions !== undefined) {
      await this.applySupervisionPolicy(s, params.supervision_instructions);
    }

    const wasBusy = s.busy;
    if (params.assistant === true) s.assistant = true;
    const effectiveMode = s.origin === 'inbox' ? clampInboxMode(params.mode ?? s.permissionMode) : (params.mode ?? s.permissionMode);
    if (effectiveMode) s.permissionMode = effectiveMode;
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

    let res: { queued?: boolean; duplicate?: boolean; workerPid?: number } | void;
    try {
      res = await this.backend.sendInput({
        sessionId: s.id,
        sessionKey: s.sessionKey,
        text,
        ...(Array.isArray(params.images) && params.images.length > 0 ? { images: params.images } : {}),
        ...(params.context ? { context: params.context } : {}),
        ...(params.client_msg_id ? { clientMsgId: params.client_msg_id } : {}),
        assistant: isAssistant,
        ...(effectiveMode ? { mode: effectiveMode } : {}),
        ...(s.effort ? { effort: s.effort } : {}),
        ...(s.memoryDir ? { memoryDir: s.memoryDir } : {}),
        ...(s.origin ? { origin: s.origin } : {}),
        ...(s.inboxPolicy ? { inboxPolicy: s.inboxPolicy } : {}),
        ...(s.env ? { env: s.env } : {}),
        ...(assistantTools ? { assistantTools } : {}),
        ...(callAssistantTool ? { callAssistantTool } : {}),
      });
    } catch (err) {
      s.busy = wasBusy;
      this.runtime?.sessionsChanged(0);
      throw err;
    }

    if (res?.duplicate) {
      s.busy = wasBusy;
      this.runtime?.sessionsChanged(0);
      return { ok: true };
    }

    // Append visible user item WITHOUT bare `<persona-context>` snapshots (while preserving attributed
    // `<persona-context kind="...">` blocks for the Persona app) and with `client_msg_id` ONLY when provided.
    const hasImages = Array.isArray(params.images) && params.images.length > 0;
    const trimmedText = stripPersonaContext(text).trim();
    if (trimmedText || hasImages) {
      const userItem: Omit<RuntimeItem, 'id' | 'seq' | 'ts'> = {
        role: 'user',
        kind: 'text',
        text: trimmedText || '[image]',
        ...(params.client_msg_id ? { client_msg_id: params.client_msg_id } : {}),
      };
      this.pushItem(s, userItem);
    }

    const livePid = res?.workerPid ?? this.backend.getWorkerPid?.(s.sessionKey);
    if (isAssistant && livePid && livePid !== s.workerPid) this.setWorkerPid(s.id, livePid);
    if (wasBusy || res?.queued) return { queued: true };
    return { ok: true };
  }

  async modes(params: ModesParams): Promise<{ permission_mode?: string; effort?: string }> {
    const s = this.require(params.session_id);
    if (params.env) s.env = { ...params.env };
    if (params.origin === 'inbox') {
      s.origin = 'inbox';
      if (params.inbox_policy) s.inboxPolicy = params.inbox_policy;
      if (params.origin_token) {
        let pid = this.backend.getWorkerPid?.(s.sessionKey);
        if (!pid || params.restart_worker === true) {
          const opened = await this.backend.openSession?.({
            sessionId: s.id,
            sessionKey: s.sessionKey,
            cwd: s.cwd,
            assistant: true,
            mode: clampInboxMode(params.permission_mode ?? params.mode ?? s.permissionMode),
            ...(params.effort ?? s.effort ? { effort: params.effort ?? s.effort } : {}),
            ...(s.memoryDir ? { memoryDir: s.memoryDir } : {}),
            origin: 'inbox',
            ...(s.inboxPolicy ? { inboxPolicy: s.inboxPolicy } : {}),
            ...(s.env ? { env: s.env } : {}),
            eager: true,
            ...(params.restart_worker === true ? { reset: true } : {}),
          });
          pid = opened?.workerPid ?? this.backend.getWorkerPid?.(s.sessionKey);
        }
        await this.attestWorkerPid(s.id, params.origin_token, pid);
        if (pid) this.setWorkerPid(s.id, pid);
      }
    }
    const rawMode = params.permission_mode ?? params.mode;
    const nextMode = s.origin === 'inbox' ? clampInboxMode(rawMode ?? s.permissionMode) : (rawMode ?? s.permissionMode);
    if (nextMode) s.permissionMode = nextMode;
    if (typeof params.effort === 'string' && params.effort.trim()) {
      s.effort = params.effort.trim();
    }
    this.persist(s);
    // Apply mode/effort/env without re-calling setInstructions so switching modes mid-turn never throws busy.
    await this.backend.updateRunConfig?.({
      sessionKey: s.sessionKey,
      ...(nextMode ? { mode: nextMode } : {}),
      ...(s.effort ? { effort: s.effort } : {}),
      ...(s.origin ? { origin: s.origin } : {}),
      ...(s.env ? { env: s.env } : {}),
    });
    return {
      ...(nextMode ? { permission_mode: nextMode } : {}),
      ...(s.effort ? { effort: s.effort } : {}),
    };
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
        delete s.supervisionInstructions;
        delete s.pendingClearSupervision;
      } catch {
        // Keep supervisionInstructions and persisted meta so a subsequent send or turn end retries clearing.
        s.pendingClearSupervision = true;
      }
    }
    if (s.assistant) this.setWorkerPid(s.id, 0);
    await this.backend.closeSession?.(s.sessionKey, s.id);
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

  private async retryClearSupervision(s: ManagedSession): Promise<void> {
    if (!s.pendingClearSupervision || s.supervisionInstructions === undefined) return;
    try {
      await this.backend.setSupervisionInstructions?.(s.sessionKey, null);
      delete s.supervisionInstructions;
      delete s.pendingClearSupervision;
      this.persist(s);
    } catch {
      // still busy; next send or idle turn end will retry
    }
  }

  private async attestWorkerPid(sessionId: string, originToken: string, workerPid: number | undefined): Promise<void> {
    if (!this.runtime) {
      throw new RpcError('runtime connection is unavailable for origin attestation', 'launcher_incompatible', { delivered: 'none' });
    }
    if (typeof workerPid !== 'number' || !Number.isSafeInteger(workerPid) || workerPid <= 0 || workerPid === process.pid) {
      throw new RpcError(
        'origin:inbox requires a dedicated local harness child process PID for attestation',
        'origin_attestation_rejected',
        { delivered: 'none' },
      );
    }
    await this.runtime.attestOrigin({
      session_id: sessionId,
      origin: 'inbox',
      origin_token: originToken,
      worker_pid: workerPid,
    });
  }

  private async applySupervisionPolicy(s: ManagedSession, rawPolicy: string, opts: { persist?: boolean } = {}): Promise<void> {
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
    if (opts.persist !== false) this.persist(s);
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
      ...(s.origin ? { origin: s.origin } : {}),
      ...(s.inboxPolicy ? { inboxPolicy: s.inboxPolicy } : {}),
      history: s.history,
      updatedAt: s.updatedAt,
    });
  }

  private restoreFromMeta(meta: PersistedSessionMeta): ManagedSession {
    const events = this.backend.readSessionEvents?.(meta.sessionKey) ?? [];
    const items: RuntimeItem[] = [];
    let seq = 0;
    let lastEventSeq = 0;
    let lastNonFinalText: string | undefined;
    let sawFinalInTurn = false;
    for (const ev of events) {
      if (typeof ev.seq === 'number' && ev.seq > lastEventSeq) lastEventSeq = ev.seq;
      if (ev.body.t === 'turn.started') {
        lastNonFinalText = undefined;
        sawFinalInTurn = false;
      } else if (ev.body.t === 'text.snapshot') {
        if (ev.body.final) {
          sawFinalInTurn = true;
          lastNonFinalText = undefined;
        } else if (ev.body.text.trim().length > 0) {
          lastNonFinalText = ev.body.text;
        }
      } else if (ev.body.t === 'turn.completed') {
        if (ev.body.status !== 'completed' && !sawFinalInTurn && lastNonFinalText) {
          const sNum = ++seq;
          items.push({
            id: `${sNum}#0`,
            seq: sNum,
            ts: new Date(ev.ts).toISOString(),
            role: 'assistant',
            kind: 'text',
            text: lastNonFinalText,
          });
        }
        lastNonFinalText = undefined;
        sawFinalInTurn = false;
      }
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
      ...(meta.origin ? { origin: meta.origin } : {}),
      ...(meta.inboxPolicy ? { inboxPolicy: meta.inboxPolicy } : {}),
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

  private rehydrateOne(sessionId: string, origin?: string): ManagedSession | undefined {
    const persisted = this.backend.loadPersistedSessions?.() ?? [];
    const found = persisted.find((m) => m.id === sessionId);
    if (found) return this.restoreFromMeta(found);

    const sessionKey = sessionKeyFor(sessionId, origin);
    const events = this.backend.readSessionEvents?.(sessionKey) ?? [];
    if (events.length === 0) return undefined;
    const cwd = this.assistantDir ?? process.cwd();
    return this.restoreFromMeta({
      id: sessionId,
      sessionKey,
      title: basename(cwd) || sessionId,
      cwd,
      assistant: true,
      ...(origin ? { origin } : {}),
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

  private async handleRequestOpened(s: ManagedSession, ev: SessionEvent, req: BodyOf<'request.opened'>): Promise<void> {
    const rt = this.runtime;
    if (!rt) return;

    // Requests already decided automatically by the policy/resolver hook must never flash a phone card.
    if (req.resolver?.kind === 'auto') return;

    // Defense in depth: forbid_elicitation in inbox sessions immediately denies questions without showing phone cards.
    if (s.inboxPolicy?.forbid_elicitation && (req.kind === 'question' || req.kind === 'elicitation')) {
      await this.backend.resolveRequest?.(s.sessionKey, req.requestId, {
        kind: 'deny',
        message: 'User elicitation is forbidden in inbox conversations.',
      });
      return;
    }

    const pid = interactionId(rt.id, s.id, req.kind, req.requestId);
    const ac = new AbortController();
    s.activeRequests.set(req.requestId, { personaId: pid, abort: ac });
    rt.sessionsChanged(0);

    try {
      let decision: Decision | undefined;
      if (rt.phoneFirst(s.id)) {
        const forbidAlways = s.origin === 'inbox';
        const payload = buildInteractionPayload(pid, s.id, req, {
          native: ev.native,
          itemId: ev.itemId,
          cwd: s.cwd,
          forbidAlways,
        });
        const res = await rt.ask(payload, { signal: ac.signal });
        if (!res.dismiss) {
          decision = resolutionToDecision(req, res, { forbidAlways });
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

function isRecord(v: unknown): v is Record<string, unknown> {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

const SHELL_TOOL_RE = /^(bash|shell|command|run_command)$/i;

export function buildInteractionPayload(
  id: string,
  sessionId: string,
  req: BodyOf<'request.opened'>,
  opts: { native?: unknown; itemId?: string; cwd?: string; forbidAlways?: boolean } = {},
): InteractionPayload {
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

  const nativeObj = isRecord(opts.native) ? opts.native : undefined;
  const nativeToolName = typeof nativeObj?.toolName === 'string' && nativeObj.toolName.trim() ? nativeObj.toolName.trim() : undefined;
  const nativeInput = isRecord(nativeObj?.input) ? nativeObj.input : undefined;
  const blockedPath = typeof nativeObj?.blockedPath === 'string' && nativeObj.blockedPath.trim() ? nativeObj.blockedPath.trim() : undefined;
  const inputCwd = typeof nativeInput?.cwd === 'string' && nativeInput.cwd.trim() ? nativeInput.cwd.trim() : undefined;
  const cwd = inputCwd ?? opts.cwd;

  let toolName: string;
  let toolInput: Record<string, unknown>;

  const isShell =
    (nativeToolName !== undefined && SHELL_TOOL_RE.test(nativeToolName)) ||
    (nativeToolName === undefined && typeof nativeInput?.command === 'string') ||
    (nativeToolName === undefined && /^(bash|shell|command)\s*:/i.test(req.title));

  if (isShell) {
    toolName = 'Bash';
    if (nativeInput && typeof nativeInput.command === 'string') {
      toolInput = { ...nativeInput, command: nativeInput.command };
    } else {
      const colonIdx = req.title.indexOf(':');
      const fallbackCmd = req.inputPreview || (colonIdx >= 0 ? req.title.slice(colonIdx + 1).trim() : '');
      toolInput = fallbackCmd ? { ...(nativeInput ?? {}), command: fallbackCmd } : { ...(nativeInput ?? {}) };
    }
  } else if (nativeToolName) {
    toolName = appToolName(nativeToolName);
    if (nativeInput) {
      toolInput = {
        ...nativeInput,
        ...(blockedPath && nativeInput.path === undefined && nativeInput.file_path === undefined ? { path: blockedPath } : {}),
      };
    } else if (blockedPath) {
      toolInput = { path: blockedPath };
    } else if (req.inputPreview) {
      toolInput = { preview: req.inputPreview };
    } else {
      toolInput = {};
    }
  } else {
    const colonIdx = req.title.indexOf(':');
    const prefix = colonIdx > 0 ? req.title.slice(0, colonIdx).trim() : '';
    const canonical = prefix ? appToolName(prefix) : '';
    if (canonical && /^(Read|Edit|Write|Grep|Glob|WebFetch|WebSearch|TodoWrite|Agent)$/.test(canonical)) {
      toolName = canonical;
      const rest = req.inputPreview || req.title.slice(colonIdx + 1).trim();
      toolInput = rest ? { path: rest } : {};
    } else {
      toolName = req.title || 'Tool';
      toolInput = req.inputPreview ? { preview: req.inputPreview } : {};
    }
  }

  return {
    id,
    kind: 'permission',
    session_id: sessionId,
    tool_name: toolName,
    tool_input: toolInput,
    ...(opts.itemId ? { tool_use_id: opts.itemId } : {}),
    ...(cwd ? { cwd } : {}),
    ...(req.allowAlways && !opts.forbidAlways ? { always_label: 'Always allow for this session' } : {}),
    summary: req.title,
  };
}

export function resolutionToDecision(
  req: BodyOf<'request.opened'>,
  res: InteractionResolution,
  opts: { forbidAlways?: boolean } = {},
): Decision {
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
    return res.always && req.allowAlways && !opts.forbidAlways ? { kind: 'allow_session' } : { kind: 'allow_once' };
  }
  const msg = res.message ?? res.feedback;
  return { kind: 'deny', ...(msg ? { message: msg } : {}) };
}

/** Convenience factory wiring `AgentsIoRuntimeDriver` + `PersonaRuntime` with `caps.assistant: true`. */
export function createAgentsIoPersonaRuntime(
  backend: AgentsIoRuntimeBackend,
  opts: PersonaRuntimeOptions & { assistantDir?: string } = {},
): { runtime: PersonaRuntime; driver: AgentsIoRuntimeDriver } {
  const driver = new AgentsIoRuntimeDriver(backend, {
    ...(opts.assistantDir ? { assistantDir: opts.assistantDir } : {}),
    ...(opts.agent ? { agent: opts.agent } : {}),
  });
  const runtime = new PersonaRuntime(driver, {
    runtime: opts.runtime ?? 'agents-io',
    name: opts.name ?? 'agents-io',
    launcher: opts.launcher ?? 'agents-io',
    assistant: opts.assistant ?? true,
    supervisionPolicy: opts.supervisionPolicy ?? typeof backend.setSupervisionInstructions === 'function',
    inboxPolicy: opts.inboxPolicy ?? typeof backend.getWorkerPid === 'function',
    assistantEnvironment: opts.assistantEnvironment ?? true,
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
