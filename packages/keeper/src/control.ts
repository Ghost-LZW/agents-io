import { chmodSync, lstatSync, unlinkSync } from 'node:fs';
import { createConnection, createServer, type Server, type Socket } from 'node:net';
import { dirname } from 'node:path';
import type { HostSlotsStatus, OwnershipWatch, SlotId, SlotState } from '@agents-io/protocol';
import { watchOwnership } from '@agents-io/protocol/lite';
import {
  ensurePrivateSocketDir,
  MAX_UNIX_SOCKET_PATH_BYTES,
  resolveKeeperSocketPath,
  type KeeperSocketPathOptions,
} from './slots.js';

export { MAX_UNIX_SOCKET_PATH_BYTES, type KeeperSocketPathOptions };

export function keeperSocketPath(slotsDir: string, opts?: KeeperSocketPathOptions): string {
  return resolveKeeperSocketPath(slotsDir, 'keeper.sock', opts);
}

export class KeeperControlError extends Error {
  readonly code: string;
  readonly exitCode: number;
  readonly hint?: string;
  constructor(code: string, message: string, exitCode = 1, hint?: string) {
    super(message);
    this.name = 'KeeperControlError';
    this.code = code;
    this.exitCode = exitCode;
    this.hint = hint;
  }
}

export function assertSocketPathFits(sockPath: string): void {
  const bytes = Buffer.byteLength(sockPath, 'utf8');
  if (bytes > MAX_UNIX_SOCKET_PATH_BYTES) {
    throw new KeeperControlError(
      'socket_path_too_long',
      `keeper socket path exceeds OS sun_path limit (${bytes} > ${MAX_UNIX_SOCKET_PATH_BYTES} bytes): ${sockPath}`,
      2,
      `pass a shorter --slots-dir so <slotsDir>/keeper.sock is <= ${MAX_UNIX_SOCKET_PATH_BYTES} bytes`,
    );
  }
}

// ---- Wire protocol types (JSONL over keeper.sock) -------------------------

export type KeeperControlRequest =
  | { cmd: 'status'; id?: string }
  | {
      cmd: 'update';
      id?: string;
      source: string;
      sha256?: string;
      link?: boolean;
      retry?: boolean;
      force?: boolean;
      probationMs?: number;
      allowIrreversibleMigration?: boolean;
      skipPreflight?: boolean;
      preflightTimeoutMs?: number;
      maxSnapshotBytes?: number;
      wait?: boolean;
      waitProbation?: boolean;
    }
  | {
      /**
       * Stage `source` into the spare slot and switch nothing (EU-7): a later `update` with the same
       * `sha256` resumes the staged slot instead of unpacking again. Refused unless `steady`.
       */
      cmd: 'stage';
      id?: string;
      source: string;
      sha256: string;
    }
  | {
      cmd: 'reload';
      id?: string;
      probationMs?: number;
      skipPreflight?: boolean;
      preflightTimeoutMs?: number;
      maxSnapshotBytes?: number;
      wait?: boolean;
      waitProbation?: boolean;
    }
  | {
      cmd: 'rollback';
      id?: string;
      wait?: boolean;
      waitProbation?: boolean;
    }
  | {
      cmd: 'keeper-reload';
      id?: string;
    }
  | {
      cmd: 'restore-backup';
      id?: string;
      backupDir: string;
      toSlot: SlotId;
    };

export interface KeeperProgressEvent {
  t: 'progress';
  id?: string;
  event: string;
  state?: SlotState;
  message?: string;
  data?: Record<string, unknown>;
}

export interface KeeperControlResponse {
  t: 'response';
  id?: string;
  ok: boolean;
  error?: string;
  code?: string;
  exitCode: number;
  hint?: string;
  status?: HostSlotsStatus;
  reloading?: boolean;
  nextSlot?: SlotId;
  data?: Record<string, unknown>;
}

export type KeeperControlFrame = KeeperProgressEvent | KeeperControlResponse;

export interface KeeperCommandContext {
  /** Stream a progress event to the connected client. */
  emit(progress: Omit<KeeperProgressEvent, 't' | 'id'>): void;
  /**
   * Flush the final reload response to the connected client, close `keeper.sock`,
   * and inode-verify unlink it so `process.execve` can rebind cleanly.
   */
  flushAndCloseForReload(response: Omit<KeeperControlResponse, 't' | 'id'>): Promise<void>;
}

export type KeeperControlHandler = (
  req: KeeperControlRequest,
  ctx: KeeperCommandContext,
) => Promise<Omit<KeeperControlResponse, 't' | 'id'> | void>;

// ---- Liveness probe & stale socket cleanup --------------------------------

/** Probe whether a Unix domain socket currently has a live listener. */
export function canConnectSocket(sockPath: string, timeoutMs = 500): Promise<boolean> {
  return probeSocket(sockPath, timeoutMs).then((r) => r === 'alive');
}

function probeSocket(sockPath: string, timeoutMs = 500): Promise<'alive' | 'stale'> {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finishOk = (state: 'alive' | 'stale') => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      resolve(state);
    };
    const finishErr = (err: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      reject(err);
    };
    const socket = createConnection({ path: sockPath });
    const timer = setTimeout(() => finishOk('alive'), timeoutMs);
    socket.once('connect', () => finishOk('alive'));
    socket.once('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'ECONNREFUSED' || err.code === 'ENOENT') {
        finishOk('stale');
        return;
      }
      finishErr(err);
    });
  });
}

function unlinkIfSameInode(sockPath: string, expectedIno: number): void {
  try {
    const st = lstatSync(sockPath);
    if (st.ino !== expectedIno) return;
    unlinkSync(sockPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
  }
}

function writeLineFlush(socket: Socket, frame: KeeperControlFrame): Promise<void> {
  return new Promise((resolve) => {
    if (socket.destroyed || !socket.writable) {
      resolve();
      return;
    }
    const line = JSON.stringify(frame) + '\n';
    socket.write(line, 'utf8', () => resolve());
  });
}

function isValidRequest(raw: unknown): raw is KeeperControlRequest {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  const obj = raw as Record<string, unknown>;
  switch (obj.cmd) {
    case 'status':
    case 'reload':
    case 'rollback':
    case 'keeper-reload':
      return true;
    case 'update':
      return typeof obj.source === 'string' && obj.source.length > 0;
    case 'stage':
      return (
        typeof obj.source === 'string' &&
        obj.source.length > 0 &&
        typeof obj.sha256 === 'string' &&
        /^[0-9a-f]{64}$/i.test(obj.sha256)
      );
    case 'restore-backup':
      return (
        typeof obj.backupDir === 'string' &&
        obj.backupDir.length > 0 &&
        (obj.toSlot === 'a' || obj.toSlot === 'b')
      );
    default:
      return false;
  }
}

// ---- KeeperControlServer --------------------------------------------------

/**
 * Watch the bound `keeper.sock` (and the slots dir) with `watchOwnership` while listening: `onGone`
 * runs once the socket is unlinked or replaced or the directory is removed.
 */
export interface KeeperSocketWatch {
  stateDir?: string;
  everyMs?: number;
  onGone: (reason: string) => void;
}

const MAX_LINE_BYTES = 256 * 1024;

/**
 * While a command runs, the keeper sends a `working` progress frame this often, so a client's idle
 * deadline measures a silent keeper, not a slow step (extracting a release on a loaded machine).
 */
export const KEEPER_HEARTBEAT_MS = 10_000;

export class KeeperControlServer {
  readonly socketPath: string;
  private readonly handler: KeeperControlHandler;
  private readonly commandHintPrefix: string;
  private server: Server | null = null;
  private ino: number | null = null;
  private readonly sockets = new Set<Socket>();
  private closed = false;
  private readonly watchOpts: KeeperSocketWatch | undefined;
  private ownership: OwnershipWatch | undefined;
  private readonly heartbeatMs: number;

  constructor(
    socketPath: string,
    handler: KeeperControlHandler,
    opts?: { commandHintPrefix?: string; watch?: KeeperSocketWatch; heartbeatMs?: number },
  ) {
    this.socketPath = socketPath;
    this.handler = handler;
    this.commandHintPrefix = opts?.commandHintPrefix ?? 'aio host';
    this.watchOpts = opts?.watch;
    this.heartbeatMs = opts?.heartbeatMs ?? KEEPER_HEARTBEAT_MS;
  }

  private stopWatch(): void {
    this.ownership?.stop();
    this.ownership = undefined;
  }

  /** Why the watched socket or directory is no longer this keeper's, checked now; undefined while it is (or unwatched). */
  ownershipGone(): string | undefined {
    return this.ownership?.check();
  }

  /**
   * Bind `<slotsDir>/keeper.sock` (`0600`) after single-keeper liveness check
   * and inode-verified stale socket cleanup.
   */
  async listen(): Promise<void> {
    assertSocketPathFits(this.socketPath);
    ensurePrivateSocketDir(dirname(this.socketPath));

    let staleIno: number | null = null;
    try {
      const st = lstatSync(this.socketPath);
      const probe = await probeSocket(this.socketPath);
      if (probe === 'alive') {
        throw new KeeperControlError(
          'keeper_already_running',
          `keeper is already running and listening at ${this.socketPath}`,
          75,
          `inspect the running keeper with: ${this.commandHintPrefix} status --json`,
        );
      }
      if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
        throw new KeeperControlError(
          'socket_not_owned',
          `stale socket ${this.socketPath} is owned by uid ${st.uid} (expected ${process.getuid()})`,
          1,
        );
      }
      staleIno = st.ino;
    } catch (err) {
      if (err instanceof KeeperControlError) throw err;
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }

    if (staleIno !== null) {
      unlinkIfSameInode(this.socketPath, staleIno);
    }

    const server = createServer((socket) => this.handleConnection(socket));
    this.server = server;
    this.closed = false;

    await new Promise<void>((resolve, reject) => {
      const onErr = (err: Error) => {
        server.removeListener('listening', onListen);
        if ((err as NodeJS.ErrnoException).code === 'EADDRINUSE') {
          reject(
            new KeeperControlError(
              'keeper_already_running',
              `keeper socket ${this.socketPath} is already in use`,
              75,
            ),
          );
          return;
        }
        reject(err);
      };
      const onListen = () => {
        server.removeListener('error', onErr);
        resolve();
      };
      server.once('error', onErr);
      server.once('listening', onListen);
      server.listen(this.socketPath);
    });

    try {
      chmodSync(this.socketPath, 0o600);
    } catch {
      // Ignore on filesystems that do not support chmod on sockets.
    }
    try {
      this.ino = lstatSync(this.socketPath).ino;
    } catch {
      this.ino = null;
    }
    if (this.watchOpts) {
      this.stopWatch();
      const w = this.watchOpts;
      this.ownership = watchOwnership({
        socketPath: this.socketPath,
        ...(w.stateDir !== undefined ? { stateDir: w.stateDir } : {}),
        ...(w.everyMs !== undefined ? { everyMs: w.everyMs } : {}),
        onGone: w.onGone,
      });
    }
  }

  private handleConnection(socket: Socket): void {
    this.sockets.add(socket);
    socket.once('close', () => this.sockets.delete(socket));
    socket.on('error', () => {
      // Ignore client disconnects.
    });

    let buf = '';
    let handled = false;

    socket.on('data', (chunk: Buffer) => {
      if (handled) return;
      buf += chunk.toString('utf8');
      if (Buffer.byteLength(buf, 'utf8') > MAX_LINE_BYTES) {
        handled = true;
        void writeLineFlush(socket, {
          t: 'response',
          ok: false,
          code: 'request_too_large',
          error: 'control request line exceeded maximum size',
          exitCode: 2,
        }).then(() => socket.end());
        return;
      }
      const nl = buf.indexOf('\n');
      if (nl < 0) return;
      handled = true;
      const line = buf.slice(0, nl).trim();
      void this.dispatchLine(socket, line);
    });
  }

  private async dispatchLine(socket: Socket, line: string): Promise<void> {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      await writeLineFlush(socket, {
        t: 'response',
        ok: false,
        code: 'invalid_json',
        error: 'malformed JSON control request',
        exitCode: 2,
      });
      socket.end();
      return;
    }

    if (!isValidRequest(parsed)) {
      await writeLineFlush(socket, {
        t: 'response',
        ok: false,
        code: 'invalid_request',
        error: 'unknown or malformed keeper control command',
        exitCode: 2,
      });
      socket.end();
      return;
    }

    const reqId = typeof parsed.id === 'string' ? parsed.id : undefined;
    let reloadFlushed = false;

    const ctx: KeeperCommandContext = {
      emit: (progress) => {
        if (reloadFlushed || socket.destroyed || !socket.writable) return;
        const frame: KeeperProgressEvent = {
          t: 'progress',
          ...(reqId !== undefined ? { id: reqId } : {}),
          ...progress,
        };
        socket.write(JSON.stringify(frame) + '\n', 'utf8');
      },
      flushAndCloseForReload: async (response) => {
        reloadFlushed = true;
        this.stopWatch();
        // Unlink `keeper.sock` BEFORE writing the response so a client polling `waitForReady()`
        // immediately after receiving the ack can never connect back to the pre-execve keeper.
        if (this.ino !== null) {
          unlinkIfSameInode(this.socketPath, this.ino);
          this.ino = null;
        }
        const frame: KeeperControlResponse = {
          t: 'response',
          ...(reqId !== undefined ? { id: reqId } : {}),
          ...response,
        };
        await writeLineFlush(socket, frame);
        await new Promise<void>((resolve) => {
          if (socket.destroyed) {
            resolve();
            return;
          }
          let done = false;
          const finish = () => {
            if (done) return;
            done = true;
            clearTimeout(fallback);
            socket.removeListener('close', finish);
            socket.removeListener('error', finish);
            resolve();
          };
          const fallback = setTimeout(finish, 1_000);
          socket.once('close', finish);
          socket.once('error', finish);
          socket.end(finish);
        });
        await this.close();
      },
    };

    const startedAt = Date.now();
    const heartbeat =
      parsed.cmd !== 'status' && this.heartbeatMs > 0
        ? setInterval(() => {
            const elapsedMs = Date.now() - startedAt;
            ctx.emit({
              event: 'working',
              message: `still working on "${parsed.cmd}" (${Math.round(elapsedMs / 1000)}s)`,
              data: { elapsedMs },
            });
          }, this.heartbeatMs)
        : undefined;
    heartbeat?.unref?.();

    try {
      const res = await this.handler(parsed, ctx);
      clearInterval(heartbeat);
      if (reloadFlushed) return;
      const frame: KeeperControlResponse = {
        t: 'response',
        ...(reqId !== undefined ? { id: reqId } : {}),
        ...(res ?? { ok: true, exitCode: 0 }),
      };
      await writeLineFlush(socket, frame);
      socket.end();
    } catch (err) {
      clearInterval(heartbeat);
      if (reloadFlushed) return;
      const controlErr = err instanceof KeeperControlError ? err : null;
      const frame: KeeperControlResponse = {
        t: 'response',
        ...(reqId !== undefined ? { id: reqId } : {}),
        ok: false,
        code: controlErr?.code ?? 'internal_error',
        error: (err as Error).message || String(err),
        exitCode: controlErr?.exitCode ?? 1,
        ...(controlErr?.hint ? { hint: controlErr.hint } : {}),
      };
      await writeLineFlush(socket, frame);
      socket.end();
    }
  }

  /**
   * Unlink `keeper.sock`, optionally wait up to `drainMs` for active connections to finish
   * flushing and close, then destroy any remaining connections and close the server.
   */
  async close(opts?: { drainMs?: number }): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.stopWatch();

    let replaced = false;
    if (this.ino !== null) {
      try {
        replaced = lstatSync(this.socketPath).ino !== this.ino;
      } catch {
        replaced = false;
      }
      unlinkIfSameInode(this.socketPath, this.ino);
      this.ino = null;
    }

    const server = this.server;
    this.server = null;
    // Closing a listening Unix socket unlinks its path by name (libuv): when another keeper's socket
    // has replaced ours, leave the handle to the process exit rather than remove that one.
    if (server && replaced) server.unref();
    const serverClosed =
      server && !replaced
        ? new Promise<void>((resolve) => {
            server.close(() => resolve());
          })
        : Promise.resolve();

    const drainMs = opts?.drainMs ?? 0;
    if (drainMs > 0 && this.sockets.size > 0) {
      await new Promise<void>((resolveDrain) => {
        let done = false;
        const finish = () => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          for (const sock of this.sockets) {
            sock.removeListener('close', onSockClose);
          }
          resolveDrain();
        };
        const onSockClose = () => {
          if (this.sockets.size === 0) finish();
        };
        const timer = setTimeout(finish, drainMs);
        timer.unref?.();
        for (const sock of this.sockets) {
          sock.once('close', onSockClose);
        }
        if (this.sockets.size === 0) finish();
      });
    }

    for (const sock of this.sockets) {
      sock.destroy();
    }
    this.sockets.clear();

    await serverClosed;
  }
}

// ---- KeeperControlClient --------------------------------------------------

export interface KeeperClientRequestOptions {
  onProgress?: (event: KeeperProgressEvent) => void;
  timeoutMs?: number;
}

export class KeeperControlClient {
  readonly socketPath: string;
  private readonly commandHintPrefix: string;

  constructor(socketPath: string, opts?: { commandHintPrefix?: string }) {
    this.socketPath = socketPath;
    this.commandHintPrefix = opts?.commandHintPrefix ?? 'aio host';
  }

  request(req: KeeperControlRequest, opts: KeeperClientRequestOptions = {}): Promise<KeeperControlResponse> {
    assertSocketPathFits(this.socketPath);
    const timeoutMs = opts.timeoutMs ?? 60_000;

    return new Promise<KeeperControlResponse>((resolve, reject) => {
      let settled = false;
      let buf = '';

      const socket = createConnection({ path: this.socketPath });
      let timer: NodeJS.Timeout | null = null;
      const resetTimer = () => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
        if (timeoutMs > 0 && !settled) {
          timer = setTimeout(() => {
            finishErr(
              new KeeperControlError(
                'timeout',
                `keeper command "${req.cmd}" timed out after ${timeoutMs}ms`,
                124,
              ),
            );
          }, timeoutMs);
        }
      };

      const cleanup = () => {
        if (timer) clearTimeout(timer);
        socket.removeAllListeners();
        if (!socket.destroyed) socket.destroy();
      };

      const finishOk = (resp: KeeperControlResponse) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(resp);
      };

      const finishErr = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };

      socket.once('error', (err: NodeJS.ErrnoException) => {
        if (err.code === 'ENOENT' || err.code === 'ECONNREFUSED') {
          finishErr(
            new KeeperControlError(
              'no_keeper',
              `no keeper listening at ${this.socketPath}`,
              69,
              `start under \`${this.commandHintPrefix} keep\` (or pass --slots-dir)`,
            ),
          );
          return;
        }
        finishErr(err);
      });

      socket.once('connect', () => {
        socket.write(JSON.stringify(req) + '\n', 'utf8');
      });
      resetTimer();

      socket.on('data', (chunk: Buffer) => {
        buf += chunk.toString('utf8');
        let nl: number;
        while ((nl = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line) continue;
          let frame: KeeperControlFrame;
          try {
            frame = JSON.parse(line) as KeeperControlFrame;
          } catch {
            finishErr(new KeeperControlError('invalid_response', 'malformed JSON frame from keeper', 1));
            return;
          }
          if (frame.t === 'progress') {
            resetTimer();
            opts.onProgress?.(frame);
          } else if (frame.t === 'response') {
            finishOk(frame);
            return;
          }
        }
      });

      const onDisconnected = () => {
        if (!settled) {
          finishErr(
            new KeeperControlError(
              'connection_closed',
              `keeper closed control connection before sending a response for "${req.cmd}"`,
              1,
            ),
          );
        }
      };
      socket.once('end', onDisconnected);
      socket.once('close', onDisconnected);
    });
  }

  status(opts?: KeeperClientRequestOptions): Promise<KeeperControlResponse> {
    return this.request({ cmd: 'status' }, opts);
  }

  update(
    params: Omit<Extract<KeeperControlRequest, { cmd: 'update' }>, 'cmd'>,
    opts?: KeeperClientRequestOptions,
  ): Promise<KeeperControlResponse> {
    return this.request({ cmd: 'update', ...params }, opts);
  }

  stage(
    params: Omit<Extract<KeeperControlRequest, { cmd: 'stage' }>, 'cmd'>,
    opts?: KeeperClientRequestOptions,
  ): Promise<KeeperControlResponse> {
    return this.request({ cmd: 'stage', ...params }, opts);
  }

  reload(
    params: Omit<Extract<KeeperControlRequest, { cmd: 'reload' }>, 'cmd'> = {},
    opts?: KeeperClientRequestOptions,
  ): Promise<KeeperControlResponse> {
    return this.request({ cmd: 'reload', ...params }, opts);
  }

  rollback(
    params: Omit<Extract<KeeperControlRequest, { cmd: 'rollback' }>, 'cmd'> = {},
    opts?: KeeperClientRequestOptions,
  ): Promise<KeeperControlResponse> {
    return this.request({ cmd: 'rollback', ...params }, opts);
  }

  keeperReload(opts?: KeeperClientRequestOptions): Promise<KeeperControlResponse> {
    return this.request({ cmd: 'keeper-reload' }, opts);
  }

  restoreBackup(
    params: Omit<Extract<KeeperControlRequest, { cmd: 'restore-backup' }>, 'cmd'>,
    opts?: KeeperClientRequestOptions,
  ): Promise<KeeperControlResponse> {
    return this.request({ cmd: 'restore-backup', ...params }, opts);
  }

  /**
   * Poll `keeper.sock` until `status()` succeeds and `predicate(status)` returns true
   * (used by `aio host keeper-reload` after `process.execve`).
   */
  async waitForReady(opts: {
    timeoutMs?: number;
    pollMs?: number;
    predicate?: (status: HostSlotsStatus) => boolean;
  } = {}): Promise<HostSlotsStatus> {
    const timeoutMs = opts.timeoutMs ?? 30_000;
    const pollMs = opts.pollMs ?? 100;
    const predicate = opts.predicate ?? ((s) => s.state === 'steady');
    const deadline = Date.now() + timeoutMs;

    while (Date.now() < deadline) {
      try {
        const resp = await this.status({ timeoutMs: Math.min(2_000, Math.max(200, deadline - Date.now())) });
        if (resp.ok && resp.status && predicate(resp.status)) {
          return resp.status;
        }
      } catch {
        // Keeper still restarting; keep polling.
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) break;
      await new Promise((r) => setTimeout(r, Math.min(pollMs, remaining)));
    }
    throw new KeeperControlError(
      'timeout',
      `keeper at ${this.socketPath} did not become ready within ${timeoutMs}ms`,
      124,
    );
  }
}
