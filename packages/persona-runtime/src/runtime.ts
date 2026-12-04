import { randomUUID } from 'node:crypto';
import { existsSync, lstatSync, statSync } from 'node:fs';
import { connect, type Socket } from 'node:net';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { lightItem, type ItemsPage, type ItemsQueryParams, type RuntimeItem } from './items.js';
import { Peer, RpcError } from './wire.js';

export const PROTOCOL_VERSION = 1;
const STREAM_INTERVAL_MS = 120;
const SEND_CACHE_TTL_MS = 10 * 60_000;
const RETRY_BASE_MS = 1000;
const RETRY_MAX_MS = 30_000;
const CONFLICT_RETRY_MS = 30_000;
const ASK_RESUME_WAIT_MS = 120_000;
const ASK_RETRY_INTERVAL_MS = 1000;
const WATCH_REPLAY_MAX_PAGES = 8;

export type SessionStatus = 'working' | 'blocked' | 'done' | 'idle' | 'offline';

export interface RuntimeSessionRow {
  session_id: string;
  agent?: string;
  title: string;
  cwd: string;
  status: SessionStatus;
  updated_at: string;
  rev: number;
  last_text?: string;
  space_id?: string;
  space_name?: string;
  model?: string;
  permission_mode?: string;
  effort?: string;
  started_by_persona?: boolean;
  starting?: boolean;
  start_error?: string;
}

export interface InboxPolicy {
  deny_read_paths?: string[];
  forbid_elicitation: boolean;
  force_command_ask: boolean;
}

export interface StartParams {
  session_id?: string;
  cwd: string;
  prompt?: string;
  images?: unknown[];
  client_msg_id?: string;
  assistant?: boolean;
  launcher?: string;
  model?: string;
  permission_mode?: string;
  effort?: string;
  mode?: string;
  memory_dir?: string;
  supervision_instructions?: string;
  origin?: string;
  origin_token?: string;
  inbox_policy?: InboxPolicy;
  env?: Record<string, string>;
}

export interface SendParams {
  session_id: string;
  text?: string;
  images?: unknown[];
  client_msg_id?: string;
  assistant?: boolean;
  context?: string;
  mode?: string;
  memory_dir?: string;
  supervision_instructions?: string;
  origin?: string;
  origin_token?: string;
  inbox_policy?: InboxPolicy;
  env?: Record<string, string>;
  restart_worker?: boolean;
}

export interface ModesParams {
  session_id: string;
  permission_mode?: string;
  mode?: string;
  effort?: string;
  assistant?: boolean;
  origin?: string;
  origin_token?: string;
  inbox_policy?: InboxPolicy;
  env?: Record<string, string>;
  restart_worker?: boolean;
}

export interface InterruptParams {
  session_id: string;
}

export interface RenameParams {
  session_id: string;
  title: string;
}

export interface CloseParams {
  session_id: string;
}

export interface InteractionPayload {
  id: string;
  kind: 'permission' | 'question' | 'plan';
  session_id: string;
  tool_name?: string;
  tool_input?: Record<string, unknown>;
  tool_use_id?: string;
  cwd?: string;
  summary?: string;
  always_label?: string;
  questions?: Array<{
    question: string;
    header?: string;
    options?: Array<{ label: string; description?: string }>;
    multi_select?: boolean;
  }>;
  plan?: string;
}

export interface InteractionResolution {
  allow?: boolean;
  always?: boolean;
  approve?: boolean;
  message?: string;
  feedback?: string;
  answers?: Record<string, string>;
  dismiss?: boolean;
}

export interface HubTool {
  name: string;
  description?: string;
  inputSchema?: Record<string, unknown>;
  input_schema?: Record<string, unknown>;
  shell?: { command?: string; path?: string };
}

export interface HubToolCallResult {
  content?: Array<{ type: string; text?: string; mime_type?: string }>;
  is_error?: boolean;
}

export interface RuntimeDriver {
  listSessions(): Promise<RuntimeSessionRow[]>;
  items(params: ItemsQueryParams): Promise<ItemsPage>;
  cursor?(sessionId: string): Promise<number | { to_seq: number; history?: string }>;
  item?(params: { session_id: string; item_id: string }): Promise<RuntimeItem>;
  start?(params: StartParams): Promise<{ session: RuntimeSessionRow }>;
  send?(params: SendParams): Promise<{ queued?: boolean; ok?: boolean } | void>;
  interrupt?(params: InterruptParams): Promise<{ settled?: boolean } | void>;
  modes?(params: ModesParams): Promise<{ permission_mode?: string; effort?: string } | void>;
  rename?(params: RenameParams): Promise<void>;
  close?(params: CloseParams): Promise<void>;
  hasLocalClient?(sessionId: string): boolean;
  isAssistantSession?(sessionId: string): boolean;
  watchChanged?(sessionId: string, watching: boolean): void;
}

export interface PersonaRuntimeOptions {
  runtime?: string;
  name?: string;
  version?: string;
  launcher?: string;
  launcherModel?: string;
  agent?: string;
  socketPath?: string;
  assistant?: boolean;
  supervisionPolicy?: boolean;
  inboxPolicy?: boolean;
  assistantEnvironment?: boolean;
  answerFirst?: 'auto' | 'phone' | 'local';
  pushDelayMs?: number;
  retryMs?: number;
  conflictRetryMs?: number;
  askResumeWaitMs?: number;
  askRetryMs?: number;
  onHub?: (connected: boolean) => void;
  log?: (msg: string) => void;
}

interface WatchState {
  last: number;
  history?: string;
}

interface StreamState {
  text: string;
  sentAt: number;
  timer?: ReturnType<typeof setTimeout>;
  published: boolean;
}

interface CachedSend {
  p: Promise<unknown>;
  at: number;
  done: boolean;
  unknown: boolean;
}

function normalizeExplicitRoot(home: string, root: string): string {
  if (root === '~') return home;
  if (root.startsWith('~/')) return join(home, root.slice(2));
  if (!isAbsolute(root)) return join(home, root);
  return resolve(root);
}

function defaultPersonaDataDir(home: string): string {
  const current = join(home, '.persona');
  const legacy = join(home, '.jarvis');
  try {
    lstatSync(legacy);
    try {
      const a = statSync(current);
      const b = statSync(legacy);
      if (a.dev === b.dev && a.ino === b.ino) return current;
    } catch {
      // current missing or unreadable; legacy exists
    }
    return legacy;
  } catch {
    return current;
  }
}

export function defaultSocketPath(env: NodeJS.ProcessEnv = process.env): string {
  const home = homedir();
  const explicit = env.PERSONA_RUNTIME_SOCKET?.trim();
  if (explicit) {
    if (explicit === '~') return home;
    if (explicit.startsWith('~/')) return join(home, explicit.slice(2));
    return explicit;
  }
  const envHome = env.PERSONA_HOME?.trim();
  if (envHome) return join(normalizeExplicitRoot(home, envHome), 'runtime.sock');
  return join(defaultPersonaDataDir(home), 'runtime.sock');
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error('aborted'));
      return;
    }
    const onAbort = () => {
      clearTimeout(t);
      reject(signal!.reason ?? new Error('aborted'));
    };
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    t.unref?.();
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Persona runtime client speaking the `runtime.sock` JSON-lines RPC protocol,
 * with first-class support for `caps.assistant`, streaming items/deltas,
 * phone-first interactions, `mcp.tools { assistant: true }`, and `runtime.assistant_pids`.
 */
export class PersonaRuntime {
  readonly id: string;
  readonly name: string;
  readonly version: string;
  readonly instance: string;
  private readonly socketPath: string;
  private readonly assistantCap: boolean;
  private readonly supervisionPolicyCap: boolean;
  private readonly inboxPolicyCap: boolean;
  private readonly assistantEnvironmentCap: boolean;
  private readonly answerFirst: 'auto' | 'phone' | 'local';
  private readonly pushDelayMs: number;
  private readonly retryBaseMs: number;
  private readonly conflictRetryMs: number;
  private readonly askResumeWaitMs: number;
  private readonly askRetryMs: number;
  private readonly log: (msg: string) => void;

  private peer?: Peer;
  private readyPeer?: Peer;
  private stopped = true;
  private runGen = 0;
  private retryTimer?: ReturnType<typeof setTimeout>;
  private retryMs: number;
  private pushTimer?: ReturnType<typeof setTimeout>;
  private warnedConflict = false;

  private hubOnline = false;
  private hubBacks = 0;
  private features: string[] = [];
  private readonly listed = new Set<string>();
  private readonly watched = new Map<string, WatchState>();
  private readonly streams = new Map<string, StreamState>();
  private readonly sends = new Map<string, CachedSend>();
  private readonly driven = new Map<string, number>();
  private readonly asking = new Map<string, Set<string>>(); // session_id -> active interaction ids
  private readonly cancellations = new Set<string>();
  private readonly assistantPids = new Map<string, number>();
  private cachedAssistantTools: HubTool[] = [];

  constructor(
    private readonly driver: RuntimeDriver,
    private readonly opts: PersonaRuntimeOptions = {},
  ) {
    this.id = opts.runtime ?? 'agents-io';
    this.name = opts.name ?? 'agents-io';
    this.version = opts.version ?? '0.1.0';
    this.instance = randomUUID();
    this.socketPath = opts.socketPath ?? defaultSocketPath();
    this.assistantCap = opts.assistant === true && typeof driver.start === 'function' && typeof driver.send === 'function';
    this.supervisionPolicyCap = this.assistantCap && opts.supervisionPolicy === true;
    this.inboxPolicyCap = this.assistantCap && opts.inboxPolicy === true;
    this.assistantEnvironmentCap = this.assistantCap && opts.assistantEnvironment === true;
    this.answerFirst = opts.answerFirst ?? 'auto';
    this.pushDelayMs = opts.pushDelayMs ?? 50;
    this.retryBaseMs = opts.retryMs ?? RETRY_BASE_MS;
    this.conflictRetryMs = opts.conflictRetryMs ?? CONFLICT_RETRY_MS;
    this.askResumeWaitMs = opts.askResumeWaitMs ?? ASK_RESUME_WAIT_MS;
    this.askRetryMs = opts.askRetryMs ?? ASK_RETRY_INTERVAL_MS;
    this.retryMs = this.retryBaseMs;
    this.log = opts.log ?? (() => {});
  }

  get hubConnected(): boolean {
    return this.hubOnline;
  }

  get ready(): boolean {
    return this.peer !== undefined && this.peer === this.readyPeer && !this.peer.isClosed;
  }

  nodeHas(feature: string): boolean {
    return this.features.includes(feature);
  }

  /** Whether this session currently has an active phone interaction card. */
  isAsking(sessionId: string): boolean {
    return (this.asking.get(sessionId)?.size ?? 0) > 0;
  }

  /** Cached hub assistant tools (from `mcp.tools { assistant: true }`). */
  get assistantTools(): readonly HubTool[] {
    return this.cachedAssistantTools;
  }

  /**
   * Whether an interaction for `sessionId` goes to the phone first.
   * Per Persona runtime spec §"Assistant (optional)" #1: assistant chats ALWAYS ask the phone first
   * whenever a hub is connected, regardless of whether a local UI is open.
   */
  phoneFirst(sessionId: string): boolean {
    if (!this.hubOnline) return false;
    if (this.driver.isAssistantSession?.(sessionId)) return true;
    if (this.answerFirst === 'phone') return true;
    if (this.answerFirst === 'local') return false;
    const lastDriven = this.driven.get(sessionId) ?? 0;
    if (Date.now() - lastDriven < 6 * 3_600_000) return true;
    return !(this.driver.hasLocalClient?.(sessionId) ?? false);
  }

  start(): void {
    if (!this.stopped) return;
    this.stopped = false;
    this.runGen++;
    this.open();
  }

  stop(): void {
    this.stopped = true;
    this.runGen++;
    if (this.retryTimer) clearTimeout(this.retryTimer);
    if (this.pushTimer) clearTimeout(this.pushTimer);
    for (const st of this.streams.values()) {
      if (st.timer) clearTimeout(st.timer);
    }
    this.streams.clear();
    this.watched.clear();
    this.readyPeer = undefined;
    const p = this.peer;
    this.peer = undefined;
    p?.close(new Error('runtime stopped'));
  }

  /**
   * Report a dedicated local worker PID for an assistant conversation (`runtime.assistant_pids`).
   * Pass `0` (or `<= 0`) when the worker exits. Never reports the main runtime process PID.
   */
  assistantPid(sessionId: string, pid: number): boolean {
    if (!sessionId) return false;
    if (pid === process.pid) {
      this.log(`refusing to report main runtime process PID (${pid}) as assistantPid for ${sessionId}`);
      return false;
    }
    if (Number.isInteger(pid) && pid > 0) {
      this.assistantPids.set(sessionId, pid);
    } else {
      this.assistantPids.delete(sessionId);
    }
    return this.reportAssistantPids();
  }

  /** Notify node that the session list changed (debounced unless `delayMs === 0`). */
  sessionsChanged(delayMs = this.pushDelayMs): void {
    if (this.stopped || !this.ready) return;
    if (delayMs <= 0) {
      if (this.pushTimer) clearTimeout(this.pushTimer);
      this.pushTimer = undefined;
      void this.pushSessions();
      return;
    }
    if (this.pushTimer) return;
    this.pushTimer = setTimeout(() => {
      this.pushTimer = undefined;
      void this.pushSessions();
    }, delayMs);
    this.pushTimer.unref?.();
  }

  /** Push newly persisted items to any active watcher (and refresh session list `rev`). */
  append(
    sessionId: string,
    batch: { items: RuntimeItem[]; fromSeq: number; toSeq: number; history: string; update?: boolean },
  ): void {
    const w = this.watched.get(sessionId);
    if (w && this.ready && this.readyPeer) {
      const msg: Record<string, unknown> = {
        session_id: sessionId,
        items: batch.items.map(lightItem),
        from_seq: batch.fromSeq,
        to_seq: batch.toSeq,
        history: batch.history,
        ...(batch.update ? { update: true } : {}),
      };
      this.readyPeer.notify('session.items', msg);
      w.last = Math.max(w.last, batch.toSeq);
      w.history = batch.history;
    }
    this.sessionsChanged();
  }

  /** Publish cumulative live text being generated (throttled to <= 120 ms). */
  stream(sessionId: string, text: string): void {
    if (!this.watched.has(sessionId) || !this.ready || !this.readyPeer) return;
    let s = this.streams.get(sessionId);
    if (!s) {
      s = { text: '', sentAt: 0, published: false };
      this.streams.set(sessionId, s);
    }
    s.text = text;
    const elapsed = Date.now() - s.sentAt;
    if (elapsed >= STREAM_INTERVAL_MS) {
      if (s.timer) {
        clearTimeout(s.timer);
        s.timer = undefined;
      }
      this.sendStream(sessionId, s);
    } else if (!s.timer) {
      s.timer = setTimeout(() => {
        s!.timer = undefined;
        this.sendStream(sessionId, s!);
      }, STREAM_INTERVAL_MS - elapsed);
      s.timer.unref?.();
    }
  }

  /**
   * Retire published live text (sends empty boundary `session.delta { session_id, text: "" }`),
   * even after the final viewer leaves so the Hub clears any cached streaming reply.
   */
  streamEnd(sessionId: string): void {
    const s = this.streams.get(sessionId);
    if (s?.timer) clearTimeout(s.timer);
    this.streams.delete(sessionId);
    if ((s?.published || this.watched.has(sessionId)) && this.ready && this.readyPeer) {
      this.readyPeer.notify('session.delta', { session_id: sessionId, text: '' });
    }
  }

  /**
   * Send a card (permission / question / plan) to the phone and wait for a resolution.
   * Retries resumable runtime-chosen ids on `node_gone`/`closed`/hub-loss for up to `askResumeWaitMs` (default 2 min).
   */
  async ask(
    interaction: InteractionPayload,
    opts: { signal?: AbortSignal; timeoutSeconds?: number } = {},
  ): Promise<InteractionResolution> {
    const sid = interaction.session_id;
    let set = this.asking.get(sid);
    if (!set) {
      set = new Set();
      this.asking.set(sid, set);
    }
    set.add(interaction.id);
    this.sessionsChanged(0);

    const onAbort = () => {
      this.cancelInteraction(interaction.id);
    };
    opts.signal?.addEventListener('abort', onAbort, { once: true });

    try {
      let lost: { at: number; backs: number } | undefined;
      const resumable = (): boolean => {
        if (!lost || lost.backs !== this.hubBacks) {
          lost = { at: Date.now(), backs: this.hubBacks };
        }
        return Date.now() - lost.at < this.askResumeWaitMs;
      };

      for (;;) {
        if (opts.signal?.aborted) throw opts.signal.reason ?? new Error('aborted');
        const p = this.readyPeer;
        if (!this.ready || !p || !this.hubOnline) {
          if (!resumable()) return { dismiss: true };
          await sleepAbortable(this.askRetryMs, opts.signal);
          continue;
        }
        try {
          if (!this.listed.has(sid)) await this.pushSessions();
          const params: Record<string, unknown> = { interaction };
          if (opts.timeoutSeconds) params.timeout_seconds = opts.timeoutSeconds;
          const res = await p.call<InteractionResolution>('interaction.create', params, {
            timeoutMs: 0,
            signal: opts.signal,
          });
          return res ?? { dismiss: true };
        } catch (err) {
          if (opts.signal?.aborted) throw err;
          if (err instanceof RpcError && (err.code === 'node_gone' || err.code === 'closed') && resumable()) {
            await sleepAbortable(this.askRetryMs, opts.signal);
            continue;
          }
          this.log(`interaction.create failed: ${err instanceof Error ? err.message : String(err)}`);
          return { dismiss: true };
        }
      }
    } finally {
      opts.signal?.removeEventListener('abort', onAbort);
      const cur = this.asking.get(sid);
      cur?.delete(interaction.id);
      if (cur && cur.size === 0) this.asking.delete(sid);
      this.sessionsChanged(0);
    }
  }

  /** Withdraw an open interaction card from the phone. */
  cancelInteraction(id: string): void {
    if (!id) return;
    if (this.ready && this.readyPeer && this.hubOnline) {
      this.readyPeer.notify('interaction.cancel', { id });
      return;
    }
    this.cancellations.add(id);
  }

  /** Fetch hub tools (`mcp.tools`), passing `{ assistant: true }` for assistant chats. */
  async tools(opts: { assistant?: boolean; sessionId?: string; signal?: AbortSignal } = {}): Promise<HubTool[]> {
    if (!this.ready || !this.readyPeer || !this.hubOnline) return [];
    const params: Record<string, unknown> = {};
    if (opts.assistant) params.assistant = true;
    if (opts.sessionId) params.session_id = opts.sessionId;
    const res = await this.readyPeer.call<{ tools?: HubTool[] }>('mcp.tools', params, {
      timeoutMs: 15_000,
      signal: opts.signal,
    });
    const list = Array.isArray(res?.tools) ? res.tools.filter((t) => t && typeof t.name === 'string' && t.name !== '') : [];
    if (opts.assistant && !opts.sessionId) this.cachedAssistantTools = list;
    return list;
  }

  /** Call a hub MCP tool (`mcp.call`), passing `assistant: true` only for assistant chats. */
  async callTool(
    params: { name: string; args?: Record<string, unknown>; session_id: string; assistant?: boolean },
    opts: { signal?: AbortSignal } = {},
  ): Promise<HubToolCallResult> {
    if (!this.ready || !this.readyPeer) throw new RpcError('runtime not connected to node', 'closed');
    if (params.assistant && !this.driver.isAssistantSession?.(params.session_id)) {
      throw new RpcError('assistant MCP tools may only be called from an assistant session', 'forbidden');
    }
    const call: Record<string, unknown> = {
      name: params.name,
      args: params.args ?? {},
      session_id: params.session_id,
    };
    if (params.assistant) call.assistant = true;
    return this.readyPeer.call<HubToolCallResult>('mcp.call', call, { timeoutMs: 0, signal: opts.signal });
  }

  /**
   * Attest an `origin: "inbox"` session's dedicated descendant worker PID before loading tools or running turns
   * (`session.attest_origin`). Refuses to send `process.pid` itself.
   */
  async attestOrigin(
    params: { session_id: string; origin: string; origin_token: string; worker_pid: number },
    opts: { signal?: AbortSignal } = {},
  ): Promise<{ ok: true }> {
    const p = this.readyPeer;
    if (!this.ready || !p) throw new RpcError('not connected to the node', 'closed');
    if (
      !params.session_id ||
      !params.origin ||
      !params.origin_token ||
      !Number.isSafeInteger(params.worker_pid) ||
      params.worker_pid <= 0 ||
      params.worker_pid === process.pid
    ) {
      throw new RpcError('attestOrigin requires session_id, origin, origin_token, and a dedicated descendant worker_pid', 'invalid_worker_pid');
    }
    const res = await p.call<{ ok?: boolean }>(
      'session.attest_origin',
      {
        session_id: params.session_id,
        origin: params.origin,
        origin_token: params.origin_token,
        worker_pid: params.worker_pid,
      },
      { timeoutMs: 10_000, signal: opts.signal },
    );
    if (res?.ok !== true) {
      throw new RpcError('origin attestation was not accepted by the node', 'origin_attestation_rejected');
    }
    return { ok: true };
  }

  // ---- internal connection & RPC handling ---------------------------------

  private helloPayload(): Record<string, unknown> {
    const caps: Record<string, boolean> = {
      start: typeof this.driver.start === 'function',
      send: typeof this.driver.send === 'function',
      interrupt: typeof this.driver.interrupt === 'function',
      ...(typeof this.driver.modes === 'function' ? { modes: true } : {}),
      rename: typeof this.driver.rename === 'function',
      close: typeof this.driver.close === 'function',
      assistant: this.assistantCap,
      ...(this.supervisionPolicyCap ? { supervision_policy: true } : {}),
      ...(this.inboxPolicyCap ? { inbox_policy: true } : {}),
      ...(this.assistantEnvironmentCap ? { assistant_environment: true } : {}),
    };
    const h: Record<string, unknown> = {
      runtime: this.id,
      name: this.name,
      version: this.version,
      instance: this.instance,
      caps,
    };
    if (this.opts.agent) h.agent = this.opts.agent;
    if (this.opts.launcher && caps.start) {
      h.launcher = this.opts.launcher;
      if (this.opts.launcherModel) h.launcher_model = this.opts.launcherModel;
    }
    return h;
  }

  private open(): void {
    if (this.stopped) return;
    const gen = this.runGen;
    let socket: Socket;
    try {
      socket = connect(this.socketPath);
    } catch {
      this.scheduleReconnect();
      return;
    }
    let adopted = false;
    socket.once('error', () => {
      // handled on close
    });
    socket.once('connect', () => {
      if (this.stopped || gen !== this.runGen) {
        socket.destroy();
        return;
      }
      adopted = true;
      void this.adopt(socket, gen);
    });
    socket.once('close', () => {
      if (!this.stopped && gen === this.runGen && !adopted) {
        this.scheduleReconnect();
      }
    });
  }

  private scheduleReconnect(explicitDelayMs?: number): void {
    if (this.stopped) return;
    const delay = explicitDelayMs ?? (existsSync(this.socketPath) ? Math.min(this.retryBaseMs, 1000) : this.retryMs);
    if (explicitDelayMs === undefined) {
      this.retryMs = Math.min(this.retryMs * 2, RETRY_MAX_MS);
    }
    if (this.retryTimer) clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      this.open();
    }, delay);
    this.retryTimer.unref?.();
  }

  private async adopt(socket: Socket, gen: number): Promise<void> {
    if (this.peer) {
      const old = this.peer;
      this.peer = undefined;
      this.readyPeer = undefined;
      old.close(new Error('replaced'));
    }
    const p = new Peer(socket, {
      prefix: 'a',
      onRequest: (method, params) => this.handleRequest(method, params),
      onEvent: (event, params) => this.handleEvent(event, params),
    });
    this.peer = p;

    let conflictDelay: number | undefined;
    try {
      const res = await p.call<{ protocol?: number; hub?: boolean; features?: string[] }>(
        'runtime.hello',
        this.helloPayload(),
        { timeoutMs: 15_000 },
      );
      if (this.stopped || this.peer !== p || gen !== this.runGen) {
        p.close();
        return;
      }
      this.warnedConflict = false;
      this.retryMs = this.retryBaseMs;
      this.readyPeer = p;
      this.features = Array.isArray(res?.features) ? res.features : [];
      this.setHubConnected(Boolean(res?.hub));
      this.flushCancellations();
      await this.pushSessions();
    } catch (err) {
      if (err instanceof RpcError && err.code === 'runtime_conflict') {
        conflictDelay = this.conflictRetryMs;
        if (!this.warnedConflict) {
          this.warnedConflict = true;
          this.log(`runtime.hello conflict: ${err.message} (retrying every ${Math.round(this.conflictRetryMs / 1000)}s)`);
        }
      } else {
        this.log(`runtime.hello failed: ${err instanceof Error ? err.message : String(err)}`);
      }
      p.close(err);
    }

    await p.done;
    if (this.peer === p) {
      this.peer = undefined;
      this.readyPeer = undefined;
      this.listed.clear();
      for (const sid of this.watched.keys()) this.driver.watchChanged?.(sid, false);
      this.watched.clear();
      this.setHubConnected(false);
    }
    if (!this.stopped && gen === this.runGen) this.scheduleReconnect(conflictDelay);
  }

  private setHubConnected(connected: boolean): void {
    const changed = this.hubOnline !== connected;
    this.hubOnline = connected;
    if (connected) {
      if (changed) this.hubBacks++;
      this.flushCancellations();
      this.reportAssistantPids();
      if (this.assistantCap) {
        void this.tools({ assistant: true }).catch((err) => {
          this.log(`mcp.tools(assistant) refresh failed: ${err instanceof Error ? err.message : String(err)}`);
        });
      }
    } else {
      this.cachedAssistantTools = [];
    }
    if (changed) this.opts.onHub?.(connected);
  }

  private flushCancellations(): void {
    if (!this.ready || !this.readyPeer || !this.hubOnline) return;
    for (const id of [...this.cancellations]) {
      if (!this.readyPeer.notify('interaction.cancel', { id })) break;
      this.cancellations.delete(id);
    }
  }

  private reportAssistantPids(): boolean {
    if (!this.assistantCap || !this.ready || !this.readyPeer || !this.nodeHas('assistant_pids')) return false;
    return this.readyPeer.notify('runtime.assistant_pids', { pids: Object.fromEntries(this.assistantPids) });
  }

  private sendStream(sessionId: string, s: StreamState): void {
    if (!this.watched.has(sessionId) || this.streams.get(sessionId) !== s || !this.ready || !this.readyPeer) return;
    s.sentAt = Date.now();
    s.published = true;
    this.readyPeer.notify('session.delta', { session_id: sessionId, text: s.text });
  }

  private async pushSessions(): Promise<void> {
    if (!this.ready || !this.readyPeer) return;
    try {
      const rows = await this.driver.listSessions();
      const annotated = rows.map((row) =>
        this.isAsking(row.session_id) && row.status !== 'offline' ? { ...row, status: 'blocked' as const } : row,
      );
      this.listed.clear();
      for (const row of annotated) this.listed.add(row.session_id);
      this.readyPeer?.notify('runtime.sessions', { sessions: annotated });
      this.reportAssistantPids();
    } catch (err) {
      this.log(`listSessions failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  private handleEvent(event: string, params: Record<string, unknown>): void {
    if (event === 'runtime.hub') {
      this.setHubConnected(Boolean(params.connected));
    } else if (event === 'runtime.driven') {
      if (typeof params.session_id === 'string' && params.session_id) {
        this.driven.set(params.session_id, Date.now());
      }
    }
  }

  private async handleRequest(method: string, params: Record<string, unknown>): Promise<unknown> {
    switch (method) {
      case 'session.items':
        return this.driver.items(params as unknown as ItemsQueryParams);
      case 'session.item':
        if (!this.driver.item) throw new RpcError('item not supported', 'unsupported');
        return this.driver.item(params as { session_id: string; item_id: string });
      case 'session.watch':
        return this.handleWatch(params);
      case 'session.unwatch':
        return this.handleUnwatch(params);
      case 'session.start': {
        if (!this.driver.start) throw new RpcError('start not supported', 'unsupported');
        const res = await this.driver.start(params as unknown as StartParams);
        if (res?.session?.session_id) this.driven.set(res.session.session_id, Date.now());
        this.sessionsChanged(0);
        return res;
      }
      case 'session.send':
      case 'session.send_unseen':
        return this.handleSend(method === 'session.send_unseen', params as unknown as SendParams);
      case 'session.interrupt': {
        if (!this.driver.interrupt) throw new RpcError('interrupt not supported', 'unsupported');
        const sid = String(params.session_id ?? '');
        const openCards = this.asking.get(sid);
        if (openCards) {
          for (const cid of openCards) this.cancelInteraction(cid);
        }
        const res = await this.driver.interrupt({ session_id: sid });
        this.sessionsChanged(0);
        return res?.settled === true ? { ok: true, settled: true } : { ok: true };
      }
      case 'session.modes': {
        if (!this.driver.modes) throw new RpcError('modes not supported', 'unsupported');
        const res = await this.driver.modes(params as unknown as ModesParams);
        this.sessionsChanged(0);
        return {
          ok: true,
          ...(res?.permission_mode ? { permission_mode: res.permission_mode } : {}),
          ...(res?.effort ? { effort: res.effort } : {}),
        };
      }
      case 'session.rename': {
        if (!this.driver.rename) throw new RpcError('rename not supported', 'unsupported');
        await this.driver.rename(params as unknown as RenameParams);
        this.sessionsChanged(0);
        return { ok: true };
      }
      case 'session.close': {
        if (!this.driver.close) throw new RpcError('close not supported', 'unsupported');
        const sid = String(params.session_id ?? '');
        await this.driver.close({ session_id: sid });
        this.assistantPid(sid, 0);
        this.sessionsChanged(0);
        return { ok: true };
      }
      default:
        throw new RpcError(`unsupported method ${method}`, 'unsupported');
    }
  }

  private async handleWatch(params: Record<string, unknown>): Promise<unknown> {
    const sid = String(params.session_id ?? '');
    if (!sid) throw new RpcError('session_id required', 'invalid_params');
    const sinceSeq = typeof params.since_seq === 'number' ? params.since_seq : 0;
    const knownHistory = typeof params.history === 'string' && params.history ? params.history : undefined;

    const prev = this.watched.get(sid);
    const wasWatching = prev !== undefined;
    let last = sinceSeq;
    let history = knownHistory ?? prev?.history;

    if (sinceSeq > 0) {
      let after = sinceSeq;
      for (let i = 0; i < WATCH_REPLAY_MAX_PAGES; i++) {
        const page = await this.driver.items({ session_id: sid, after_seq: after });
        const historyChanged = Boolean(page.history) && history !== undefined && page.history !== history;
        if ((page.items?.length ?? 0) > 0 || page.to_seq !== last || historyChanged || page.from_seq === 0) {
          const moreAfter = i === WATCH_REPLAY_MAX_PAGES - 1 && page.more_after === true;
          this.readyPeer?.notify('session.items', {
            session_id: sid,
            items: page.items,
            history: page.history,
            from_seq: page.from_seq ?? after,
            to_seq: page.to_seq,
            ...(moreAfter ? { more_after: true } : {}),
          });
          last = page.to_seq;
        }
        if (page.history !== undefined) history = page.history;
        if (!page.more_after) break;
        after = page.to_seq;
      }
    } else if (this.driver.cursor) {
      const cur = await this.driver.cursor(sid);
      const curSeq = typeof cur === 'number' ? cur : cur.to_seq;
      const curHistory = typeof cur === 'number' ? undefined : cur.history;
      last = curSeq;
      history = curHistory ?? history;
    }

    this.watched.set(sid, { last, history });
    if (!wasWatching) this.driver.watchChanged?.(sid, true);
    return { ok: true, to_seq: last, ...(history !== undefined ? { history } : {}) };
  }

  private handleUnwatch(params: Record<string, unknown>): unknown {
    const sid = String(params.session_id ?? '');
    if (this.watched.delete(sid)) this.driver.watchChanged?.(sid, false);
    return { ok: true };
  }

  private handleSend(replacing: boolean, params: SendParams): Promise<unknown> {
    if (!this.driver.send) throw new RpcError('send not supported', 'unsupported');
    this.driven.set(params.session_id, Date.now());
    const key = typeof params.client_msg_id === 'string' && params.client_msg_id ? params.client_msg_id : undefined;

    if (key) {
      const cached = this.sends.get(key);
      if (cached) {
        const expired = cached.done && Date.now() - cached.at > SEND_CACHE_TTL_MS;
        const canReplace = replacing && cached.done && cached.unknown;
        if (expired || canReplace) {
          this.sends.delete(key);
        } else {
          return cached.p;
        }
      }
    }

    const entry: CachedSend = { p: Promise.resolve(), at: Date.now(), done: false, unknown: false };
    const p = (async () => {
      try {
        const res = await this.driver.send!(params);
        this.sessionsChanged(0);
        return res ?? { ok: true };
      } catch (err) {
        const delivered = err instanceof RpcError ? err.data?.delivered : undefined;
        if (delivered === 'unknown') {
          entry.unknown = true;
        } else if (key) {
          // Refusal with delivered !== 'unknown' (e.g. 'none' or plain error) may be retried immediately.
          this.sends.delete(key);
        }
        throw err;
      } finally {
        entry.done = true;
        entry.at = Date.now();
      }
    })();
    entry.p = p;
    if (key) this.sends.set(key, entry);
    return p;
  }
}
