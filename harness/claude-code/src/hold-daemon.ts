import { spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, rmdirSync, unlinkSync } from 'node:fs';
import net, { type Server, type Socket } from 'node:net';
import { basename, dirname } from 'node:path';
import { pathIdentity, watchOwnership, type OwnershipWatch } from '@agents-io/protocol';
import {
  DEFAULT_HOLD_EXIT_GRACE_MS,
  DEFAULT_HOLD_IDLE_EXIT_MS,
  DEFAULT_HOLD_RING_MAX_BYTES,
  DEFAULT_HOLD_RING_MAX_LINES,
  HOLD_PROTOCOL_VERSION,
  type HoldBufferedLine,
  type HoldClientFrame,
  type HoldErrorCode,
  type HoldServerFrame,
  type HoldSpawnFrame,
  type HoldWorkerSummary,
} from './hold-protocol.js';

interface RingEntry {
  seq: number;
  data: string;
  bytes: number;
}

interface ClientConn {
  socket: Socket;
  clientId?: string;
  greeted: boolean;
  buffer: string;
}

interface HeldWorker {
  holdId: string;
  sessionId: string;
  child: ChildProcess;
  pid: number | null;
  epoch: number;
  attached: { conn: ClientConn; epoch: number } | undefined;
  alive: boolean;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  ring: RingEntry[];
  ringBytes: number;
  nextSeq: number;
  evicted: boolean;
  stdoutBuf: string;
  graceTimer: ReturnType<typeof setTimeout> | undefined;
  killTimer: ReturnType<typeof setTimeout> | undefined;
}

/** CLI subcommand name registered on `claudeCodeHarnessModule.cli` and `aio-exec`. */
export const HOLD_DAEMON_COMMAND = 'hold-daemon';

export interface HoldDaemonOptions {
  socketPath: string;
  ringMaxBytes?: number;
  ringMaxLines?: number;
  exitGraceMs?: number;
  /**
   * The state directory that owns this daemon (`HoldOptions.stateDir`): once it is gone, the daemon
   * stops. The socket path is always watched: once it is unlinked or replaced, the daemon stops.
   */
  stateDir?: string;
  /** Stop after this long with no workers and no clients (default 5 min; 0 never). */
  idleExitMs?: number;
  /** How often the socket and state directory are checked (`watchOwnership`; default 3 s). */
  watchEveryMs?: number;
}

/** Why a {@link HoldDaemon} stopped. */
export type HoldDaemonStopReason = 'requested' | 'idle' | 'ownership';

/**
 * Detached Unix-socket supervisor (`aio-hold`) that holds Claude Code CLI child processes across
 * local `aio` daemon restarts.
 *
 * Security invariants:
 * - Directory is created `0700`, socket is chmodded `0600`.
 * - Child `env` is received only over the `0600` Unix socket, never logged or passed in argv.
 * - `CLAUDE_CODE_RESUME_INTERRUPTED_TURN` is always scrubbed from child `env`.
 * - Stdout payloads are kept strictly in a bounded in-memory ring buffer, never written to disk.
 *
 * Lifetime: it outlives the host that started it by design, but not what owns it. It stops (killing
 * its workers) once its socket path is unlinked or replaced or its state directory is removed, since
 * nothing could reach it again, and after `idleExitMs` with no workers and no clients
 * (`ensureOwnHoldDaemon` starts it again on demand). A daemon serving workers on an intact socket
 * never stops by itself.
 */
export class HoldDaemon {
  private readonly socketPath: string;
  private readonly ringMaxBytes: number;
  private readonly ringMaxLines: number;
  private readonly exitGraceMs: number;
  private readonly stateDir: string | undefined;
  private readonly idleExitMs: number;
  private readonly watchEveryMs: number | undefined;
  private ownership: OwnershipWatch | undefined;
  private idleTimer: ReturnType<typeof setTimeout> | undefined;
  /** Device and inode of the socket this daemon bound: it unlinks only that one, never a successor's. */
  private socketId: string | undefined;
  private resolveDone!: (reason: HoldDaemonStopReason) => void;
  /** Settles once the daemon has stopped, with why. */
  readonly done: Promise<HoldDaemonStopReason> = new Promise((resolve) => (this.resolveDone = resolve));
  private readonly workers = new Map<string, HeldWorker>();
  private readonly clients = new Set<ClientConn>();
  private server: Server | undefined;
  private closed = false;

  constructor(opts: HoldDaemonOptions) {
    this.socketPath = opts.socketPath;
    this.ringMaxBytes = Math.max(1024, opts.ringMaxBytes ?? DEFAULT_HOLD_RING_MAX_BYTES);
    this.ringMaxLines = Math.max(1, opts.ringMaxLines ?? DEFAULT_HOLD_RING_MAX_LINES);
    this.exitGraceMs = Math.max(100, opts.exitGraceMs ?? DEFAULT_HOLD_EXIT_GRACE_MS);
    this.stateDir = opts.stateDir;
    this.idleExitMs = Math.max(0, opts.idleExitMs ?? DEFAULT_HOLD_IDLE_EXIT_MS);
    this.watchEveryMs = opts.watchEveryMs;
  }

  async start(): Promise<void> {
    if (this.server) return;
    const dir = dirname(this.socketPath);
    assertRealPrivateDir(dir);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    assertRealPrivateDir(dir);
    chmodSync(dir, 0o700);

    // If a stale socket file exists and nothing is accepting connections on it, remove it.
    if (existsSync(this.socketPath)) {
      const alive = await probeSocket(this.socketPath);
      if (alive) {
        throw new Error(`aio-hold socket already active at ${this.socketPath}`);
      }
      try {
        unlinkSync(this.socketPath);
      } catch {
        // race or already removed
      }
    }

    const server = net.createServer((socket) => this.onConnection(socket));
    this.server = server;

    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error) => {
        server.off('listening', onListening);
        reject(err);
      };
      const onListening = () => {
        server.off('error', onError);
        try {
          chmodSync(this.socketPath, 0o600);
          resolve();
        } catch (err) {
          server.close();
          reject(err);
        }
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen(this.socketPath);
    });
    this.socketId = pathIdentity(this.socketPath);
    this.ownership = watchOwnership({
      socketPath: this.socketPath,
      ...(this.stateDir !== undefined ? { stateDir: this.stateDir } : {}),
      ...(this.watchEveryMs !== undefined ? { everyMs: this.watchEveryMs } : {}),
      onGone: (why) => {
        process.stderr.write(`aio-hold: ${why}; stopping\n`);
        void this.stop({ killWorkers: true, reason: 'ownership' });
      },
    });
    this.armIdle();
  }

  /** Start (or restart) the idle countdown when nothing uses the daemon; clear it otherwise. */
  private armIdle(): void {
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }
    if (this.closed || !this.server || this.idleExitMs <= 0) return;
    if (this.workers.size > 0 || this.clients.size > 0) return;
    this.idleTimer = setTimeout(() => {
      this.idleTimer = undefined;
      if (this.closed || this.workers.size > 0 || this.clients.size > 0) return;
      void this.stop({ killWorkers: true, reason: 'idle' });
    }, this.idleExitMs);
    this.idleTimer.unref?.();
  }

  /**
   * Stop accepting connections, kill all live workers (by default), and remove the socket if it is
   * still the one this daemon bound.
   */
  async stop(opts: { killWorkers?: boolean; reason?: HoldDaemonStopReason } = {}): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    const killWorkers = opts.killWorkers !== false;
    this.ownership?.stop();
    this.ownership = undefined;
    if (this.idleTimer) {
      clearTimeout(this.idleTimer);
      this.idleTimer = undefined;
    }

    for (const c of [...this.clients]) {
      try {
        c.socket.destroy();
      } catch {
        // ignore
      }
    }
    this.clients.clear();

    const exitWaits: Promise<void>[] = [];
    for (const w of this.workers.values()) {
      if (w.graceTimer) {
        clearTimeout(w.graceTimer);
        w.graceTimer = undefined;
      }
      if (w.killTimer) {
        clearTimeout(w.killTimer);
        w.killTimer = undefined;
      }
      if (killWorkers && w.alive) {
        exitWaits.push(
          new Promise<void>((resolve) => {
            const done = () => resolve();
            w.child.once('close', done);
            try {
              w.child.kill('SIGTERM');
            } catch {
              resolve();
              return;
            }
            const hard = setTimeout(() => {
              if (w.alive) {
                try {
                  w.child.kill('SIGKILL');
                } catch {
                  // already gone
                }
              }
              resolve();
            }, 2000);
            hard.unref?.();
          }),
        );
      }
    }
    await Promise.all(exitWaits);
    this.workers.clear();

    const server = this.server;
    this.server = undefined;
    const now = pathIdentity(this.socketPath);
    const replaced = this.socketId !== undefined && now !== undefined && now !== this.socketId;
    if (server && replaced) {
      // Closing a listening Unix socket unlinks its path by name (libuv), which is now a successor's
      // socket: leave the handle to the process exit instead. Nothing can reach it any more.
      server.unref();
    } else if (server) {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    if (!replaced) {
      try {
        unlinkSync(this.socketPath);
      } catch {
        // already gone (closing the server unlinks it)
      }
    }
    const sockDir = dirname(this.socketPath);
    if (/^aio-h-\d+-[0-9a-f]{12}$/.test(basename(sockDir))) {
      try {
        rmdirSync(sockDir);
      } catch {
        // Leave dir if non-empty or already gone.
      }
    }
    this.resolveDone(opts.reason ?? 'requested');
  }

  /** Snapshot of tracked workers (primarily for diagnostics and tests). */
  listWorkers(): HoldWorkerSummary[] {
    return [...this.workers.values()].map((w) => ({
      holdId: w.holdId,
      sessionId: w.sessionId,
      pid: w.pid,
      alive: w.alive,
      epoch: w.epoch,
      lastSeq: w.nextSeq - 1,
      exitCode: w.exitCode,
      signalCode: w.signalCode,
    }));
  }

  private onConnection(socket: Socket): void {
    const conn: ClientConn = { socket, greeted: false, buffer: '' };
    this.clients.add(conn);
    this.armIdle();
    socket.setEncoding('utf8');

    socket.on('data', (chunk: string) => {
      conn.buffer += chunk;
      let nl: number;
      while ((nl = conn.buffer.indexOf('\n')) !== -1) {
        const line = conn.buffer.slice(0, nl);
        conn.buffer = conn.buffer.slice(nl + 1);
        if (!line.trim()) continue;
        this.onLine(conn, line);
      }
    });

    const cleanup = () => {
      if (!this.clients.delete(conn)) return;
      // Detach any workers currently bound to this socket without disturbing the child processes.
      for (const w of this.workers.values()) {
        if (w.attached?.conn === conn) {
          w.attached = undefined;
        }
      }
      this.armIdle();
    };
    socket.on('close', cleanup);
    socket.on('error', cleanup);
  }

  private onLine(conn: ClientConn, line: string): void {
    let frame: HoldClientFrame;
    try {
      frame = JSON.parse(line) as HoldClientFrame;
    } catch {
      this.sendError(conn, undefined, 'invalid_frame', 'malformed JSON frame');
      return;
    }
    if (!frame || typeof frame !== 'object' || typeof frame.t !== 'string') {
      this.sendError(conn, undefined, 'invalid_frame', 'missing frame type');
      return;
    }

    switch (frame.t) {
      case 'hello':
        return this.onHello(conn, frame);
      case 'spawn':
        return this.onSpawn(conn, frame);
      case 'reattach':
        return this.onReattach(conn, frame);
      case 'stdin':
        return this.onStdin(conn, frame);
      case 'detach':
        return this.onDetach(conn, frame);
      case 'kill':
        return this.onKill(conn, frame);
      default:
        this.sendError(conn, (frame as { id?: string }).id, 'invalid_frame', `unknown frame type: ${String((frame as { t?: unknown }).t)}`);
    }
  }

  private onHello(conn: ClientConn, frame: Extract<HoldClientFrame, { t: 'hello' }>): void {
    if (frame.protocolVersion !== HOLD_PROTOCOL_VERSION) {
      this.sendError(
        conn,
        frame.id,
        'unsupported_version',
        `unsupported aio-hold protocolVersion ${String(frame.protocolVersion)} (expected ${HOLD_PROTOCOL_VERSION})`,
      );
      return;
    }
    conn.greeted = true;
    conn.clientId = typeof frame.clientId === 'string' ? frame.clientId : 'unknown';
    this.send(conn, {
      t: 'hello.ok',
      ...(frame.id !== undefined ? { id: frame.id } : {}),
      holdPid: process.pid,
      workers: this.listWorkers(),
    });
  }

  private onSpawn(conn: ClientConn, frame: HoldSpawnFrame): void {
    if (!frame.holdId || !frame.command || !Array.isArray(frame.args)) {
      this.sendError(conn, frame.id, 'invalid_frame', 'spawn requires holdId, command, and args', frame.holdId);
      return;
    }
    if (this.workers.has(frame.holdId)) {
      this.sendError(conn, frame.id, 'duplicate_worker', `worker ${frame.holdId} already exists`, frame.holdId);
      return;
    }

    // Reap any orphaned unattached worker for the same sessionId before spawning a replacement,
    // preventing idle CLI accumulation across SIGKILL restarts.
    if (frame.sessionId) {
      for (const existing of this.workers.values()) {
        if (existing.sessionId === frame.sessionId && existing.alive && !existing.attached) {
          this.terminateWorker(existing, 'SIGTERM');
        }
      }
    }

    // Build child env strictly from the socket payload; never inherit CLAUDE_CODE_RESUME_INTERRUPTED_TURN.
    const env: Record<string, string> = {};
    const srcEnv = frame.env ?? (process.env as Record<string, string | undefined>);
    for (const [k, v] of Object.entries(srcEnv)) {
      if (v !== undefined) env[k] = v;
    }
    delete env.CLAUDE_CODE_RESUME_INTERRUPTED_TURN;

    let child: ChildProcess;
    try {
      child = spawn(frame.command, frame.args, {
        cwd: frame.cwd,
        env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (err) {
      this.sendError(conn, frame.id, 'spawn_failed', `failed to spawn child: ${(err as Error).message}`, frame.holdId);
      return;
    }

    if (!child.pid) {
      let settled = false;
      child.once('error', (err) => {
        if (settled) return;
        settled = true;
        this.sendError(conn, frame.id, 'spawn_failed', `failed to spawn child: ${err.message}`, frame.holdId);
      });
      return;
    }

    const pid = child.pid;
    const worker: HeldWorker = {
      holdId: frame.holdId,
      sessionId: frame.sessionId ?? '',
      child,
      pid,
      epoch: 1,
      attached: { conn, epoch: 1 },
      alive: true,
      exitCode: null,
      signalCode: null,
      ring: [],
      ringBytes: 0,
      nextSeq: 1,
      evicted: false,
      stdoutBuf: '',
      graceTimer: undefined,
      killTimer: undefined,
    };
    this.workers.set(worker.holdId, worker);

    child.stdin?.on('error', () => {
      // Child exited before or during write; handled by close.
    });

    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => this.onWorkerStdout(worker, chunk));
    child.stdout?.on('error', () => undefined);

    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      if (worker.attached) {
        this.send(worker.attached.conn, { t: 'stderr', holdId: worker.holdId, data: chunk });
      }
    });
    child.stderr?.on('error', () => undefined);

    child.on('error', () => {
      // Spawn errors after pid exists are rare; close still settles exit state.
    });

    // Use 'close' so all buffered stdout lines are flushed into the ring BEFORE alive flips to false.
    child.once('close', (code, signal) => {
      if (worker.killTimer) {
        clearTimeout(worker.killTimer);
        worker.killTimer = undefined;
      }
      if (worker.stdoutBuf.length > 0) {
        const tail = worker.stdoutBuf;
        worker.stdoutBuf = '';
        this.recordLine(worker, tail);
      }
      worker.alive = false;
      worker.exitCode = code;
      worker.signalCode = signal;
      if (worker.attached) {
        this.send(worker.attached.conn, { t: 'exit', holdId: worker.holdId, code, signal });
      }
      if (!this.closed) {
        worker.graceTimer = setTimeout(() => {
          worker.graceTimer = undefined;
          if (!worker.alive) this.workers.delete(worker.holdId);
          this.armIdle();
        }, this.exitGraceMs);
        worker.graceTimer.unref?.();
      }
    });

    this.send(conn, {
      t: 'spawn.ok',
      ...(frame.id !== undefined ? { id: frame.id } : {}),
      holdId: worker.holdId,
      pid,
      epoch: worker.epoch,
    });
  }

  private onReattach(conn: ClientConn, frame: Extract<HoldClientFrame, { t: 'reattach' }>): void {
    const worker = this.workers.get(frame.holdId);
    if (!worker) {
      this.sendError(conn, frame.id, 'unknown_worker', `unknown worker ${frame.holdId}`, frame.holdId);
      return;
    }

    const afterSeq = typeof frame.afterSeq === 'number' && Number.isFinite(frame.afterSeq) ? Math.max(0, Math.floor(frame.afterSeq)) : 0;
    worker.epoch += 1;
    worker.attached = { conn, epoch: worker.epoch };

    const lastSeq = worker.nextSeq - 1;
    let gap = false;
    let buffered: HoldBufferedLine[] = [];

    if (afterSeq < lastSeq) {
      if (worker.ring.length === 0) {
        gap = true;
      } else {
        const firstSeq = worker.ring[0]!.seq;
        if (firstSeq > afterSeq + 1) gap = true;
        buffered = worker.ring.filter((e) => e.seq > afterSeq).map(({ seq, data }) => ({ seq, data }));
      }
    }

    this.send(conn, {
      t: 'reattach.ok',
      ...(frame.id !== undefined ? { id: frame.id } : {}),
      holdId: worker.holdId,
      pid: worker.pid,
      epoch: worker.epoch,
      alive: worker.alive,
      exitCode: worker.exitCode,
      signalCode: worker.signalCode,
      gap,
      buffered,
    });
  }

  private onStdin(conn: ClientConn, frame: Extract<HoldClientFrame, { t: 'stdin' }>): void {
    const worker = this.workers.get(frame.holdId);
    if (!worker) {
      this.sendError(conn, frame.id, 'unknown_worker', `unknown worker ${frame.holdId}`, frame.holdId);
      return;
    }
    if (!worker.attached || worker.attached.conn !== conn || worker.epoch !== frame.epoch) {
      this.sendError(conn, frame.id, 'stale_epoch', `stale epoch ${frame.epoch} for worker ${frame.holdId}`, frame.holdId);
      return;
    }
    if (!worker.alive || !worker.child.stdin || worker.child.stdin.destroyed) {
      this.sendError(conn, frame.id, 'worker_exited', `worker ${frame.holdId} already exited`, frame.holdId);
      return;
    }
    worker.child.stdin.write(frame.data);
  }

  private onDetach(conn: ClientConn, frame: Extract<HoldClientFrame, { t: 'detach' }>): void {
    const worker = this.workers.get(frame.holdId);
    if (!worker) {
      this.sendError(conn, frame.id, 'unknown_worker', `unknown worker ${frame.holdId}`, frame.holdId);
      return;
    }
    if (!worker.attached || worker.attached.conn !== conn || worker.epoch !== frame.epoch) {
      this.sendError(conn, frame.id, 'stale_epoch', `stale epoch ${frame.epoch} for worker ${frame.holdId}`, frame.holdId);
      return;
    }
    worker.attached = undefined;
    this.send(conn, {
      t: 'detach.ok',
      ...(frame.id !== undefined ? { id: frame.id } : {}),
      holdId: worker.holdId,
    });
  }

  private onKill(conn: ClientConn, frame: Extract<HoldClientFrame, { t: 'kill' }>): void {
    const worker = this.workers.get(frame.holdId);
    if (!worker) {
      this.sendError(conn, frame.id, 'unknown_worker', `unknown worker ${frame.holdId}`, frame.holdId);
      return;
    }
    if (!worker.attached || worker.attached.conn !== conn || worker.epoch !== frame.epoch) {
      this.sendError(conn, frame.id, 'stale_epoch', `stale epoch ${frame.epoch} for worker ${frame.holdId}`, frame.holdId);
      return;
    }
    const killed = this.terminateWorker(worker, frame.signal ?? 'SIGTERM');
    this.send(conn, {
      t: 'kill.ok',
      ...(frame.id !== undefined ? { id: frame.id } : {}),
      holdId: worker.holdId,
      killed,
    });
  }

  private terminateWorker(worker: HeldWorker, signal: NodeJS.Signals = 'SIGTERM'): boolean {
    if (!worker.alive) return false;
    let killed = false;
    try {
      killed = worker.child.kill(signal);
    } catch {
      killed = false;
    }
    if (signal !== 'SIGKILL' && !worker.killTimer) {
      worker.killTimer = setTimeout(() => {
        worker.killTimer = undefined;
        if (worker.alive) {
          try {
            worker.child.kill('SIGKILL');
          } catch {
            // already exited
          }
        }
      }, 2000);
      worker.killTimer.unref?.();
    }
    return killed;
  }

  private onWorkerStdout(worker: HeldWorker, chunk: string): void {
    worker.stdoutBuf += chunk;
    let nl: number;
    while ((nl = worker.stdoutBuf.indexOf('\n')) !== -1) {
      const line = worker.stdoutBuf.slice(0, nl).replace(/\r$/, '');
      worker.stdoutBuf = worker.stdoutBuf.slice(nl + 1);
      this.recordLine(worker, line);
    }
  }

  private recordLine(worker: HeldWorker, data: string): void {
    const seq = worker.nextSeq++;
    const bytes = Buffer.byteLength(data, 'utf8');

    // Push live to attached client first (even if single line exceeds ringMaxBytes).
    if (worker.attached) {
      this.send(worker.attached.conn, { t: 'stdout', holdId: worker.holdId, seq, data });
    }

    if (bytes > this.ringMaxBytes) {
      // Single oversized line cannot fit in bounded ring: drop ring and mark gap.
      worker.ring = [];
      worker.ringBytes = 0;
      worker.evicted = true;
      return;
    }

    worker.ring.push({ seq, data, bytes });
    worker.ringBytes += bytes;
    while (worker.ring.length > this.ringMaxLines || worker.ringBytes > this.ringMaxBytes) {
      const dropped = worker.ring.shift();
      if (!dropped) break;
      worker.ringBytes -= dropped.bytes;
      worker.evicted = true;
    }
  }

  private send(conn: ClientConn, frame: HoldServerFrame): void {
    if (conn.socket.destroyed || !conn.socket.writable) return;
    try {
      conn.socket.write(`${JSON.stringify(frame)}\n`);
    } catch {
      // socket closed mid-write
    }
  }

  private sendError(conn: ClientConn, id: string | undefined, code: HoldErrorCode, message: string, holdId?: string): void {
    this.send(conn, {
      t: 'error',
      ...(id !== undefined ? { id } : {}),
      code,
      message,
      ...(holdId !== undefined ? { holdId } : {}),
    });
  }
}

function probeSocket(socketPath: string): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.connect(socketPath);
    const done = (ok: boolean) => {
      s.destroy();
      resolve(ok);
    };
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
    s.setTimeout(1000, () => done(false));
  });
}

// ---- Standalone CLI entrypoint (`spawn: 'own'` or external supervisor) --------

function assertRealPrivateDir(dir: string): void {
  try {
    const st = lstatSync(dir);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(`aio-hold directory ${dir} must be a real directory, not a symlink`);
    }
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw err;
  }
}

function parseCliArgs(argv: readonly string[]): HoldDaemonOptions {
  let socketPath = '';
  let ringMaxBytes: number | undefined;
  let ringMaxLines: number | undefined;
  let exitGraceMs: number | undefined;
  let stateDir: string | undefined;
  let idleExitMs: number | undefined;

  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = argv[i + 1];
    if (a === '--socket' && next) {
      socketPath = next;
      i++;
    } else if (a === '--ring-max-bytes' && next) {
      const n = Number(next);
      if (Number.isFinite(n) && n > 0) ringMaxBytes = n;
      i++;
    } else if (a === '--ring-max-lines' && next) {
      const n = Number(next);
      if (Number.isFinite(n) && n > 0) ringMaxLines = n;
      i++;
    } else if (a === '--exit-grace-ms' && next) {
      const n = Number(next);
      if (Number.isFinite(n) && n > 0) exitGraceMs = n;
      i++;
    } else if (a === '--state-dir' && next) {
      stateDir = next;
      i++;
    } else if (a === '--idle-exit-ms' && next) {
      const n = Number(next);
      if (Number.isFinite(n) && n >= 0) idleExitMs = n;
      i++;
    }
  }
  if (!socketPath) throw new Error('aio-hold: missing required --socket <path>');
  return {
    socketPath,
    ...(ringMaxBytes !== undefined ? { ringMaxBytes } : {}),
    ...(ringMaxLines !== undefined ? { ringMaxLines } : {}),
    ...(exitGraceMs !== undefined ? { exitGraceMs } : {}),
    ...(stateDir !== undefined ? { stateDir } : {}),
    ...(idleExitMs !== undefined ? { idleExitMs } : {}),
  };
}

/**
 * Run the `aio-hold` Unix-socket daemon CLI until `SIGTERM`/`SIGINT` stops it, or it stops by
 * itself (its socket or `--state-dir` is gone, or it was idle for `--idle-exit-ms`).
 */
export async function runHoldDaemonCli(argv: readonly string[]): Promise<number> {
  let opts: HoldDaemonOptions;
  try {
    opts = parseCliArgs(argv);
  } catch (err: unknown) {
    process.stderr.write(`aio-hold failed to start: ${(err as Error).message}\n`);
    return 2;
  }
  const daemon = new HoldDaemon(opts);
  try {
    await daemon.start();
  } catch (err: unknown) {
    process.stderr.write(`aio-hold failed to start: ${(err as Error).message}\n`);
    return 1;
  }
  await new Promise<void>((resolve) => {
    let stopping = false;
    const shutdown = () => {
      if (stopping) return;
      stopping = true;
      void daemon.stop({ killWorkers: true }).finally(resolve);
    };
    process.once('SIGTERM', shutdown);
    process.once('SIGINT', shutdown);
    void daemon.done.then(() => resolve());
  });
  return 0;
}

const directEntry = process.argv[1];
const isDirectMain =
  (import.meta as { main?: boolean }).main ??
  (typeof directEntry === 'string' && /(?:^|[\\/])hold-daemon\.(?:[mc]?js|tsx?)$/.test(directEntry));

if (isDirectMain) {
  void runHoldDaemonCli(process.argv.slice(2)).then((code) => process.exit(code));
}
