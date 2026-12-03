import { execFile } from 'node:child_process';
import { existsSync, statSync } from 'node:fs';
import net from 'node:net';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import WebSocket from 'ws';
import {
  buildUntrustedPeerReply,
  type NativeChannelOutcome,
  type NativeSessionInfo,
} from './types.js';

export interface CodexRpcClient {
  call<T = unknown>(method: string, params?: Record<string, unknown>, timeoutMs?: number): Promise<T>;
  onNotification(cb: (method: string, params: Record<string, unknown>) => void): () => void;
  close(): void;
}

export interface CodexThreadRecord {
  id: string;
  name?: string | null;
  cwd?: string | null;
  status?: { type?: string; [k: string]: unknown } | string | null;
  preview?: string | null;
  source?: string | null;
  cliVersion?: string | null;
  updatedAt?: number | string | null;
  turns?: Array<{
    id?: string;
    status?: string;
    items?: Array<{
      type?: string;
      text?: string;
      content?: Array<{ type?: string; text?: string }>;
    }>;
  }>;
}

export interface CodexNativeConfig {
  /** Override Codex daemon Unix socket path (default `$CODEX_HOME/app-server-control/app-server-control.sock`). */
  socketPath?: string;
  /** Path or command name of the `codex` CLI binary (default `'codex'`). */
  codexPath?: string;
  /** How to deliver when target thread is loaded & idle. Default `'turn_start'`. */
  idleDelivery?: 'turn_start' | 'queue';
  /** Allow `--resume` when target thread is persisted but not loaded on the daemon. Default false. */
  resumeIfUnloaded?: boolean;
  /** RPC and CLI timeout in ms. Default 15000. */
  timeoutMs?: number;
  /** Environment passed to `codex queue` and socket resolution. */
  env?: NodeJS.ProcessEnv;
}

export interface CodexNativeDeps {
  connect?: (socketPath: string, timeoutMs: number) => Promise<CodexRpcClient>;
  runQueueCli?: (args: {
    codexPath: string;
    socketPath: string;
    thread: string;
    message: string;
    resume: boolean;
    timeoutMs: number;
    env?: NodeJS.ProcessEnv;
  }) => Promise<{ stdout: string; stderr: string }>;
  socketExists?: (socketPath: string) => boolean;
}

/** Default shared Codex app-server daemon socket path. */
export function defaultCodexDaemonSocket(env: NodeJS.ProcessEnv = process.env): string {
  const codexHome = env.CODEX_HOME?.trim() || join(homedir(), '.codex');
  return join(codexHome, 'app-server-control', 'app-server-control.sock');
}

function assertSameUserSocket(socketPath: string): void {
  const uid = process.getuid?.();
  if (uid === undefined) return;
  for (const [p, label] of [
    [socketPath, 'socket'],
    [dirname(socketPath), 'socket directory'],
  ] as const) {
    const st = statSync(p);
    if (st.uid !== uid) {
      throw new Error(`codex daemon ${label} ${p} is owned by uid ${st.uid}, not ${uid}`);
    }
    if (st.mode & 0o077) {
      throw new Error(`codex daemon ${label} ${p} has unsafe permissions ${(st.mode & 0o777).toString(8)}`);
    }
  }
}

/** Connect to Codex app-server over WebSocket-over-Unix-Domain-Socket. */
export function connectCodexUnixRpc(socketPath: string, timeoutMs = 10_000): Promise<CodexRpcClient> {
  assertSameUserSocket(socketPath);
  return new Promise((resolve, reject) => {
    const ws = new WebSocket('ws://localhost/', {
      perMessageDeflate: false,
      handshakeTimeout: timeoutMs,
      createConnection: () => net.connect(socketPath),
    });
    let nextId = 1;
    let opened = false;
    let closed = false;
    const pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout }>();
    const listeners = new Set<(method: string, params: Record<string, unknown>) => void>();

    const failAll = (reason: string) => {
      if (closed) return;
      closed = true;
      for (const p of pending.values()) {
        clearTimeout(p.timer);
        p.reject(new Error(reason));
      }
      pending.clear();
    };

    ws.on('message', (data, isBinary) => {
      if (isBinary) return;
      let msg: { id?: number; method?: string; params?: Record<string, unknown>; result?: unknown; error?: { message?: string; code?: number } };
      try {
        msg = JSON.parse(data.toString());
      } catch {
        return;
      }
      if (typeof msg.id === 'number' && pending.has(msg.id)) {
        const p = pending.get(msg.id)!;
        pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.error) {
          p.reject(new Error(msg.error.message ?? JSON.stringify(msg.error)));
        } else {
          p.resolve(msg.result);
        }
      } else if (typeof msg.method === 'string') {
        const params = (msg.params && typeof msg.params === 'object' ? msg.params : {}) as Record<string, unknown>;
        for (const cb of [...listeners]) {
          try {
            cb(msg.method, params);
          } catch {
            // isolate listener errors
          }
        }
      }
    });

    ws.on('error', (err) => {
      if (!opened) reject(new Error(`codex daemon connect failed (${socketPath}): ${err.message}`));
      failAll(`codex daemon socket error: ${err.message}`);
    });

    ws.on('close', (code) => {
      if (!opened) reject(new Error(`codex daemon closed during handshake (${code})`));
      failAll(`codex daemon socket closed (${code})`);
    });

    ws.on('open', () => {
      opened = true;
      resolve({
        call<T = unknown>(method: string, params: Record<string, unknown> = {}, rpcTimeoutMs = timeoutMs): Promise<T> {
          if (closed) return Promise.reject(new Error('codex rpc client is closed'));
          const id = nextId++;
          return new Promise<T>((res, rej) => {
            const timer = setTimeout(() => {
              pending.delete(id);
              rej(new Error(`codex rpc timeout on ${method}`));
            }, rpcTimeoutMs);
            timer.unref?.();
            pending.set(id, { resolve: res as (v: unknown) => void, reject: rej, timer });
            ws.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
          });
        },
        onNotification(cb) {
          listeners.add(cb);
          return () => {
            listeners.delete(cb);
          };
        },
        close() {
          failAll('codex rpc client closed');
          try {
            ws.close();
          } catch {
            // ignore
          }
          setTimeout(() => {
            try {
              ws.terminate();
            } catch {
              // ignore
            }
          }, 500).unref();
        },
      });
    });
  });
}

function defaultRunCodexQueueCli(args: {
  codexPath: string;
  socketPath: string;
  thread: string;
  message: string;
  resume: boolean;
  timeoutMs: number;
  env?: NodeJS.ProcessEnv;
}): Promise<{ stdout: string; stderr: string }> {
  const cliArgs = [
    'queue',
    '--remote',
    `unix://${args.socketPath}`,
    '--thread',
    args.thread,
    '--message',
    args.message,
    ...(args.resume ? ['--resume'] : []),
  ];
  return new Promise((resolve, reject) => {
    execFile(
      args.codexPath,
      cliArgs,
      {
        timeout: args.timeoutMs,
        env: args.env ?? process.env,
        maxBuffer: 1024 * 1024,
      },
      (err, stdout, stderr) => {
        if (err) {
          const detail = stderr.trim() || stdout.trim() || err.message;
          reject(new Error(`codex queue failed: ${detail}`));
          return;
        }
        resolve({ stdout, stderr });
      },
    );
  });
}

/** Parse queued message receipt UUID from `codex queue` stdout. */
export function parseCodexQueueReceipt(stdout: string): string | undefined {
  const m = /Queued message\s+(\S+)\s+for thread\s+(\S+?)\.?(?:\s|$)/i.exec(stdout.trim());
  return m?.[1];
}

function threadStatusType(status: CodexThreadRecord['status']): string {
  if (!status) return 'unknown';
  if (typeof status === 'string') return status;
  return typeof status.type === 'string' ? status.type : 'unknown';
}

function extractLastAgentMessage(thread: CodexThreadRecord | undefined, targetTurnId?: string): string | undefined {
  const turns = thread?.turns ?? [];
  const turn = targetTurnId
    ? turns.find((t) => t.id === targetTurnId)
    : turns[turns.length - 1];
  if (!turn?.items) return undefined;
  const parts: string[] = [];
  for (const item of turn.items) {
    if (item.type === 'agentMessage') {
      if (typeof item.text === 'string' && item.text) parts.push(item.text);
      else if (Array.isArray(item.content)) {
        for (const c of item.content) {
          if (typeof c.text === 'string' && c.text) parts.push(c.text);
        }
      }
    }
  }
  const joined = parts.join('\n').trim();
  return joined || undefined;
}

/**
 * Native Codex delivery channel over the shared local app-server daemon (`unix://`).
 * - Enumerates via `thread/list` + `thread/loaded/list`.
 * - Delivers via `turn/start` (idle) or `codex queue` (busy, non-interrupting).
 * - Collects replies via `turn/started`, `item/agentMessage/delta`, `turn/completed`.
 * - Signals fallback when daemon is unavailable or target thread is not loaded (e.g. `--no-daemon` TUI).
 */
export class CodexNativeChannel {
  private readonly socketPath: string;
  private readonly codexPath: string;
  private readonly idleDelivery: 'turn_start' | 'queue';
  private readonly resumeIfUnloaded: boolean;
  private readonly timeoutMs: number;
  private readonly env: NodeJS.ProcessEnv | undefined;
  private readonly connectFn: (socketPath: string, timeoutMs: number) => Promise<CodexRpcClient>;
  private readonly runQueueCli: NonNullable<CodexNativeDeps['runQueueCli']>;
  private readonly socketExistsFn: (socketPath: string) => boolean;

  constructor(cfg: CodexNativeConfig = {}, deps: CodexNativeDeps = {}) {
    this.env = cfg.env;
    this.socketPath = cfg.socketPath ?? defaultCodexDaemonSocket(cfg.env);
    this.codexPath = cfg.codexPath ?? 'codex';
    this.idleDelivery = cfg.idleDelivery ?? 'turn_start';
    this.resumeIfUnloaded = cfg.resumeIfUnloaded ?? false;
    this.timeoutMs = cfg.timeoutMs ?? 15_000;
    this.connectFn = deps.connect ?? connectCodexUnixRpc;
    this.runQueueCli = deps.runQueueCli ?? defaultRunCodexQueueCli;
    this.socketExistsFn = deps.socketExists ?? existsSync;
  }

  private async openClient(): Promise<CodexRpcClient | undefined> {
    if (!this.socketExistsFn(this.socketPath)) return undefined;
    try {
      const client = await this.connectFn(this.socketPath, this.timeoutMs);
      await client.call('initialize', { clientInfo: { name: 'agents-io-native-dispatch', version: '0.1.0' } });
      return client;
    } catch {
      return undefined;
    }
  }

  async listSessions(): Promise<{ available: boolean; reason?: string; sessions: NativeSessionInfo[] }> {
    const client = await this.openClient();
    if (!client) {
      return { available: false, reason: 'codex_daemon_unavailable', sessions: [] };
    }
    try {
      const [listRes, loadedRes] = await Promise.all([
        client.call<{ data?: CodexThreadRecord[] }>('thread/list', {}),
        client.call<{ data?: string[] }>('thread/loaded/list', {}),
      ]);
      const loadedSet = new Set(loadedRes?.data ?? []);
      const seen = new Set<string>();
      const sessions: NativeSessionInfo[] = [];

      for (const t of listRes?.data ?? []) {
        seen.add(t.id);
        const loaded = loadedSet.has(t.id);
        sessions.push({
          kind: 'codex',
          id: t.id,
          ...(t.name ? { name: t.name } : {}),
          ...(t.cwd ? { cwd: t.cwd } : {}),
          status: threadStatusType(t.status),
          ...(t.cliVersion ? { version: t.cliVersion } : {}),
          loaded,
          addressableNative: loaded || this.resumeIfUnloaded,
          ...(!loaded && !this.resumeIfUnloaded ? { unaddressableReason: 'codex_thread_not_loaded_on_daemon' } : {}),
          meta: { source: t.source ?? undefined, preview: t.preview ?? undefined },
        });
      }

      // Include loaded threads not yet persisted into thread/list (brand-new pre-turn threads).
      for (const id of loadedSet) {
        if (seen.has(id)) continue;
        let record: CodexThreadRecord | undefined;
        try {
          const read = await client.call<{ thread?: CodexThreadRecord }>('thread/read', { threadId: id, includeTurns: false });
          record = read?.thread;
        } catch {
          // best effort
        }
        sessions.push({
          kind: 'codex',
          id,
          ...(record?.name ? { name: record.name } : {}),
          ...(record?.cwd ? { cwd: record.cwd } : {}),
          status: threadStatusType(record?.status),
          ...(record?.cliVersion ? { version: record.cliVersion } : {}),
          loaded: true,
          addressableNative: true,
        });
      }

      return { available: true, sessions };
    } catch (err) {
      return { available: false, reason: `codex_daemon_error: ${(err as Error).message}`, sessions: [] };
    } finally {
      client.close();
    }
  }

  async deliver(args: {
    target: string;
    stampedText: string;
    waitForReply: boolean;
    replyTimeoutMs: number;
  }): Promise<NativeChannelOutcome> {
    const client = await this.openClient();
    if (!client) {
      return {
        delivered: false,
        canFallback: true,
        fallbackReason: 'codex_daemon_unavailable',
      };
    }

    try {
      const [listRes, loadedRes] = await Promise.all([
        client.call<{ data?: CodexThreadRecord[] }>('thread/list', {}),
        client.call<{ data?: string[] }>('thread/loaded/list', {}),
      ]);
      const loadedSet = new Set(loadedRes?.data ?? []);
      const threads = listRes?.data ?? [];

      // Match by exact thread UUID or exact session name.
      let matched = threads.find((t) => t.id === args.target || (t.name && t.name === args.target));
      let threadId = matched?.id ?? (loadedSet.has(args.target) ? args.target : undefined);
      let isLoaded = threadId ? loadedSet.has(threadId) : false;

      if (!threadId) {
        return {
          delivered: false,
          canFallback: true,
          fallbackReason: 'codex_thread_not_found_on_daemon',
        };
      }

      if (!isLoaded && !this.resumeIfUnloaded) {
        return {
          delivered: false,
          canFallback: true,
          fallbackReason: 'codex_thread_not_loaded_on_daemon',
        };
      }

      // Inspect live status so idle threads can use turn/start and busy threads queue without interrupting.
      let status = threadStatusType(matched?.status);
      try {
        const read = await client.call<{ thread?: CodexThreadRecord }>('thread/read', { threadId, includeTurns: false });
        if (read?.thread) {
          matched = read.thread;
          status = threadStatusType(read.thread.status);
        }
      } catch {
        // use status from thread/list
      }

      const isIdle = isLoaded && status === 'idle';
      const useTurnStart = isIdle && this.idleDelivery === 'turn_start';

      // Set up reply listener BEFORE issuing turn/start or codex queue so fast notifications are never missed.
      let replyPromise: Promise<{ text: string; turnId?: string } | undefined> | undefined;
      let unsub: (() => void) | undefined;
      let expectedTurnId: string | undefined;
      let waitForNewTurn = !useTurnStart;

      if (args.waitForReply) {
        // Subscribe this client connection to the thread's live notifications (`turn/started`,
        // `item/agentMessage/delta`, `turn/completed`) before issuing `turn/start` or `codex queue`.
        // Closing our WS in `finally` drops only this connection's subscription without closing the thread.
        try {
          await client.call('thread/resume', { threadId });
        } catch {
          // Best-effort: continue even if server already subscribed or rejects resume on mock clients.
        }
        replyPromise = new Promise<{ text: string; turnId?: string } | undefined>((resolve) => {
          let settled = false;
          let activeTurnId: string | undefined;
          const deltas: string[] = [];

          const finish = (res: { text: string; turnId?: string } | undefined) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            unsub?.();
            resolve(res);
          };

          const timer = setTimeout(() => finish(undefined), args.replyTimeoutMs);
          timer.unref?.();

          unsub = client.onNotification((method, params) => {
            const notifThreadId = typeof params.threadId === 'string' ? params.threadId : undefined;
            if (notifThreadId && notifThreadId !== threadId) return;

            if (method === 'turn/started') {
              const turn = params.turn as { id?: string } | undefined;
              const tid = typeof turn?.id === 'string' ? turn.id : undefined;
              if (expectedTurnId && tid && tid !== expectedTurnId) return;
              // For queued messages on a busy thread, capture the first turn that starts AFTER enqueue.
              if (waitForNewTurn || !activeTurnId || (expectedTurnId && tid === expectedTurnId)) {
                activeTurnId = tid;
                deltas.length = 0;
                waitForNewTurn = false;
              }
              return;
            }

            if (method === 'item/agentMessage/delta') {
              const tid = typeof params.turnId === 'string' ? params.turnId : undefined;
              if (activeTurnId && tid && tid !== activeTurnId) return;
              if (!activeTurnId && waitForNewTurn) return;
              const delta =
                typeof params.delta === 'string'
                  ? params.delta
                  : typeof params.text === 'string'
                    ? params.text
                    : undefined;
              if (delta) deltas.push(delta);
              return;
            }

            if (method === 'turn/completed') {
              const turn = params.turn as { id?: string; items?: CodexThreadRecord['turns'] extends Array<infer U> ? U extends { items?: infer I } ? I : never : never } | undefined;
              const tid = typeof turn?.id === 'string' ? turn.id : undefined;
              // If queued while a previous turn was still running, wait for the NEXT turn (ours) to start & complete.
              if (waitForNewTurn && !activeTurnId) return;
              if (expectedTurnId && tid && tid !== expectedTurnId) return;
              if (activeTurnId && tid && tid !== activeTurnId) return;

              const deltaText = deltas.join('').trim();
              if (deltaText) {
                finish({ text: deltaText, ...(tid ? { turnId: tid } : activeTurnId ? { turnId: activeTurnId } : {}) });
                return;
              }
              // Fall back to agentMessage items inside the turn/completed payload or thread/read.
              const fromPayload = extractLastAgentMessage({ id: threadId!, turns: turn ? [turn] : [] }, tid);
              if (fromPayload) {
                finish({ text: fromPayload, ...(tid ? { turnId: tid } : {}) });
                return;
              }
              void client
                .call<{ thread?: CodexThreadRecord }>('thread/read', { threadId, includeTurns: true })
                .then((r) => {
                  const text = extractLastAgentMessage(r?.thread, tid ?? activeTurnId);
                  finish(text ? { text, ...(tid ? { turnId: tid } : {}) } : undefined);
                })
                .catch(() => finish(undefined));
            }
          });
        });
      }

      let channelUsed: 'native:codex-turn-start' | 'native:codex-queue';
      let receiptId: string | undefined;

      if (useTurnStart) {
        const res = await client.call<{ turn?: { id?: string } }>('turn/start', {
          threadId,
          input: [{ type: 'text', text: args.stampedText }],
        });
        channelUsed = 'native:codex-turn-start';
        receiptId = res?.turn?.id ?? `codex-turn:${threadId}`;
        expectedTurnId = res?.turn?.id;
      } else {
        const cli = await this.runQueueCli({
          codexPath: this.codexPath,
          socketPath: this.socketPath,
          thread: threadId,
          message: args.stampedText,
          resume: !isLoaded && this.resumeIfUnloaded,
          timeoutMs: this.timeoutMs,
          env: this.env,
        });
        channelUsed = 'native:codex-queue';
        receiptId = parseCodexQueueReceipt(cli.stdout) ?? `codex-queue:${threadId}`;
      }

      let reply = undefined;
      if (replyPromise) {
        const collected = await replyPromise;
        if (collected?.text) {
          reply = buildUntrustedPeerReply({
            text: collected.text,
            kind: 'codex',
            channel: channelUsed,
            remoteSessionId: threadId,
            ...(collected.turnId ? { remoteTurnId: collected.turnId } : {}),
          });
        }
      }

      return {
        delivered: true,
        channelUsed,
        receiptId,
        ...(reply ? { reply } : {}),
        fallbackReason: '',
        canFallback: false,
      };
    } catch (err) {
      return {
        delivered: false,
        canFallback: true,
        fallbackReason: `codex_native_error: ${(err as Error).message}`,
      };
    } finally {
      client.close();
    }
  }
}
