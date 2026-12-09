import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import net, { type Socket } from 'node:net';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { PassThrough, Writable, type Readable } from 'node:stream';
import type { SpawnOptions, SpawnedProcess } from '@anthropic-ai/claude-agent-sdk';
import {
  HOLD_PROTOCOL_VERSION,
  isControlRequestFrame,
  type HoldClientFrame,
  type HoldErrorFrame,
  type HoldHelloOkFrame,
  type HoldOptions,
  type HoldReattachOkFrame,
  type HoldServerFrame,
  type HoldSpawnOkFrame,
  type HoldTurnSnapshot,
} from './hold-protocol.js';

export interface HoldDaemonRecord {
  pid: number;
  socketPath: string;
  startedAt: number;
}

/** Short default state directory (Unix `sun_path` is ~104 bytes on macOS). */
export function defaultHoldStateDir(): string {
  return join(homedir(), '.agents-io', 'claude-hold');
}

export function defaultHoldSocketPath(stateDir: string): string {
  return join(stateDir, 'hold.sock');
}

function assertNotSymlinkDir(dir: string): void {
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

export function ensurePrivateHoldDir(dir: string): void {
  assertNotSymlinkDir(dir);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  assertNotSymlinkDir(dir);
  chmodSync(dir, 0o700);
}

/** Verify same UID and `0700`/`0600` permissions on the `aio-hold` socket and its directory. */
export function assertPrivateHoldSocket(socketPath: string): void {
  const uid = process.getuid?.();
  for (const [p, what] of [
    [socketPath, 'socket'],
    [dirname(socketPath), 'socket directory'],
  ] as const) {
    const st = lstatSync(p);
    if (st.isSymbolicLink()) {
      throw new Error(`aio-hold ${what} ${p} must not be a symlink`);
    }
    if (uid !== undefined && st.uid !== uid) {
      throw new Error(`aio-hold ${what} ${p} is owned by uid ${st.uid}, not ${uid}`);
    }
    if (st.mode & 0o077) {
      throw new Error(`aio-hold ${what} ${p} is accessible to other users (mode ${(st.mode & 0o777).toString(8)})`);
    }
  }
}

function readJsonFile<T>(file: string): T | undefined {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as T;
  } catch {
    return undefined;
  }
}

function writeJsonAtomic(file: string, value: unknown): void {
  ensurePrivateHoldDir(dirname(file));
  const tmp = `${file}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 });
  renameSync(tmp, file);
}

function removeFileQuiet(file: string): void {
  try {
    unlinkSync(file);
  } catch {
    // already gone
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

// ---- HoldTurnSnapshot persistence ------------------------------------------

const SAFE_ID = /^[A-Za-z0-9_-]{1,128}$/;

function snapshotFileFor(stateDir: string, nativeSessionId: string): string {
  const key = SAFE_ID.test(nativeSessionId)
    ? nativeSessionId
    : createHash('sha256').update(nativeSessionId).digest('hex').slice(0, 32);
  return join(stateDir, 'turns', `${key}.json`);
}

export function saveHoldTurnSnapshot(stateDir: string, snap: HoldTurnSnapshot): void {
  writeJsonAtomic(snapshotFileFor(stateDir, snap.nativeSessionId), snap);
}

export function loadHoldTurnSnapshot(stateDir: string, nativeSessionId: string): HoldTurnSnapshot | undefined {
  const snap = readJsonFile<HoldTurnSnapshot>(snapshotFileFor(stateDir, nativeSessionId));
  if (!snap || snap.version !== 1 || snap.nativeSessionId !== nativeSessionId || !snap.holdId || !snap.turnId) {
    return undefined;
  }
  return snap;
}

export function removeHoldTurnSnapshot(stateDir: string, nativeSessionId: string): void {
  removeFileQuiet(snapshotFileFor(stateDir, nativeSessionId));
}

// ---- Low-level JSONL Unix socket connection --------------------------------

export class HoldConnection {
  private readonly socket: Socket;
  private buffer = '';
  private closed = false;
  private readonly pending = new Map<string, { resolve: (f: HoldServerFrame) => void; reject: (e: Error) => void }>();
  private readonly pushListeners = new Set<(f: HoldServerFrame) => void>();
  private readonly closeListeners = new Set<(err?: Error) => void>();

  private constructor(socket: Socket) {
    this.socket = socket;
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => this.onData(chunk));
    socket.on('error', (err) => this.onClosed(err));
    socket.on('close', () => this.onClosed());
  }

  static connect(socketPath: string, timeoutMs = 5000): Promise<HoldConnection> {
    assertPrivateHoldSocket(socketPath);
    return new Promise((resolve, reject) => {
      const socket = net.connect(socketPath);
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        socket.destroy();
        reject(new Error(`timed out connecting to aio-hold at ${socketPath}`));
      }, timeoutMs);
      timer.unref?.();

      socket.once('connect', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(new HoldConnection(socket));
      });
      socket.once('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(new Error(`cannot connect to aio-hold at ${socketPath}: ${err.message}`));
      });
    });
  }

  sendRaw(frame: HoldClientFrame): void {
    if (this.closed || this.socket.destroyed || !this.socket.writable) return;
    this.socket.write(`${JSON.stringify(frame)}\n`);
  }

  request<T extends HoldServerFrame>(frame: HoldClientFrame & { id?: string }, timeoutMs = 10_000): Promise<T> {
    if (this.closed) return Promise.reject(new Error('aio-hold connection closed'));
    const id = frame.id ?? randomUUID();
    const withId = { ...frame, id };
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`aio-hold ${frame.t} timed out`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, {
        resolve: (f) => {
          clearTimeout(timer);
          if (f.t === 'error') {
            const err = Object.assign(new Error(f.message), { code: f.code });
            reject(err);
          } else {
            resolve(f as T);
          }
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });
      this.sendRaw(withId);
    });
  }

  async hello(clientId = `aio-${process.pid}`): Promise<HoldHelloOkFrame> {
    return this.request<HoldHelloOkFrame>({
      t: 'hello',
      protocolVersion: HOLD_PROTOCOL_VERSION,
      clientId,
    });
  }

  onPush(cb: (f: HoldServerFrame) => void): () => void {
    this.pushListeners.add(cb);
    return () => this.pushListeners.delete(cb);
  }

  onClose(cb: (err?: Error) => void): () => void {
    if (this.closed) {
      cb();
      return () => {};
    }
    this.closeListeners.add(cb);
    return () => this.closeListeners.delete(cb);
  }

  /** Gracefully close after flushing pending writes (used by `detach()`). */
  end(): void {
    if (this.closed) return;
    this.closed = true;
    this.rejectAllPending(new Error('aio-hold connection closed'));
    try {
      this.socket.end();
      setTimeout(() => {
        if (!this.socket.destroyed) this.socket.destroy();
      }, 250).unref?.();
    } catch {
      // ignore
    }
  }

  /** Gracefully end the socket and await write flush, bounded to `timeoutMs`. */
  async endAsync(timeoutMs = 250): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.rejectAllPending(new Error('aio-hold connection closed'));
    await new Promise<void>((resolveEnd) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (!this.socket.destroyed) this.socket.destroy();
        resolveEnd();
      };
      const timer = setTimeout(done, timeoutMs);
      timer.unref?.();
      try {
        if (this.socket.destroyed) {
          done();
          return;
        }
        this.socket.end(() => done());
      } catch {
        done();
      }
    });
  }

  destroy(): void {
    if (this.closed) return;
    this.closed = true;
    this.rejectAllPending(new Error('aio-hold connection closed'));
    try {
      this.socket.destroy();
    } catch {
      // ignore
    }
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    let nl: number;
    while ((nl = this.buffer.indexOf('\n')) !== -1) {
      const line = this.buffer.slice(0, nl);
      this.buffer = this.buffer.slice(nl + 1);
      if (!line.trim()) continue;
      let frame: HoldServerFrame;
      try {
        frame = JSON.parse(line) as HoldServerFrame;
      } catch {
        continue;
      }
      const id = 'id' in frame ? frame.id : undefined;
      if (id !== undefined) {
        const wait = this.pending.get(id);
        if (wait) {
          this.pending.delete(id);
          wait.resolve(frame);
          continue;
        }
      }
      for (const cb of this.pushListeners) {
        try {
          cb(frame);
        } catch {
          // listener isolation
        }
      }
    }
  }

  private onClosed(err?: Error): void {
    if (this.closed) return;
    this.closed = true;
    this.rejectAllPending(err ?? new Error('aio-hold socket closed'));
    for (const cb of [...this.closeListeners]) {
      try {
        cb(err);
      } catch {
        // ignore
      }
    }
    this.closeListeners.clear();
  }

  private rejectAllPending(err: Error): void {
    for (const [, p] of this.pending) p.reject(err);
    this.pending.clear();
  }
}

// ---- Daemon auto-spawn (`spawn: 'own'`) ------------------------------------

const daemonRecordFile = (stateDir: string) => join(stateDir, 'hold.json');

function candidateRoots(): string[] {
  const roots: string[] = [];
  const seen = new Set<string>();
  const addAncestors = (start: string, depth: number) => {
    let cur = start;
    for (let i = 0; i <= depth; i++) {
      if (!seen.has(cur)) {
        seen.add(cur);
        roots.push(cur);
      }
      const parent = dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  };
  const entry = process.argv[1];
  if (entry) {
    try {
      if (statSync(entry).isFile()) addAncestors(dirname(realpathSync(entry)), 6);
    } catch {
      // Ignore non-file entry paths (e.g. compiled single-file binaries).
    }
  }
  addAncestors(resolve(process.cwd()), 4);
  return roots;
}

export function resolveHoldDaemonCommand(
  daemonArgs: string[],
  daemonCommand?: { command: string; args: string[] },
): { command: string; args: string[] } {
  if (daemonCommand) {
    return {
      command: daemonCommand.command,
      args: [...daemonCommand.args, ...daemonArgs],
    };
  }
  for (const dir of candidateRoots()) {
    const monorepoTs = join(dir, 'harness', 'claude-code', 'src', 'hold-daemon.ts');
    const monorepoLoader = join(dir, 'scripts', 'source-loader.mjs');
    if (existsSync(monorepoTs) && existsSync(monorepoLoader)) {
      return {
        command: process.execPath,
        args: ['--experimental-transform-types', '--disable-warning=ExperimentalWarning', '--import', monorepoLoader, monorepoTs, ...daemonArgs],
      };
    }
    const pkgTs = join(dir, 'src', 'hold-daemon.ts');
    const pkgLoader = join(dir, '..', '..', 'scripts', 'source-loader.mjs');
    if (existsSync(pkgTs) && existsSync(pkgLoader)) {
      return {
        command: process.execPath,
        args: ['--experimental-transform-types', '--disable-warning=ExperimentalWarning', '--import', pkgLoader, pkgTs, ...daemonArgs],
      };
    }
  }
  for (const dir of candidateRoots()) {
    for (const jsEntry of [
      join(dir, 'dist', 'hold-daemon.js'),
      join(dir, 'harness', 'claude-code', 'dist', 'hold-daemon.js'),
      join(dir, 'node_modules', '@agents-io', 'harness-claude-code', 'dist', 'hold-daemon.js'),
    ]) {
      if (existsSync(jsEntry)) {
        return { command: process.execPath, args: [jsEntry, ...daemonArgs] };
      }
    }
  }
  throw new Error('cannot resolve aio-hold daemon command (provide HoldOptions.daemonCommand)');
}

async function probeHoldDaemonPid(socketPath: string): Promise<number | undefined> {
  if (!existsSync(socketPath)) return undefined;
  try {
    const conn = await HoldConnection.connect(socketPath, 1500);
    const hello = await conn.hello();
    conn.destroy();
    return hello.holdPid;
  } catch {
    return undefined;
  }
}

/**
 * Ensures an `aio-hold` daemon is running for `spawn: 'own'`.
 * Reuses an already-running daemon on `socketPath`; otherwise spawns a detached child
 * (`detached: true`, `stdio: 'ignore'`, `unref()`) so it outlives the `aio` daemon.
 */
export async function ensureOwnHoldDaemon(opts: HoldOptions & { startTimeoutMs?: number } = {}): Promise<{
  socketPath: string;
  stateDir: string;
  spawned: boolean;
}> {
  const stateDir = opts.stateDir ?? defaultHoldStateDir();
  const socketPath = opts.socketPath ?? defaultHoldSocketPath(stateDir);
  ensurePrivateHoldDir(stateDir);
  ensurePrivateHoldDir(dirname(socketPath));

  const existingPid = await probeHoldDaemonPid(socketPath);
  if (existingPid !== undefined) {
    return { socketPath, stateDir, spawned: false };
  }

  // `--state-dir`: the daemon stops once this state directory (or its socket) is gone (`watchOwnership`).
  const daemonArgs = ['--socket', socketPath, '--state-dir', stateDir];
  if (opts.idleExitMs !== undefined) daemonArgs.push('--idle-exit-ms', String(opts.idleExitMs));
  if (opts.ringMaxBytes !== undefined) daemonArgs.push('--ring-max-bytes', String(opts.ringMaxBytes));
  if (opts.ringMaxLines !== undefined) daemonArgs.push('--ring-max-lines', String(opts.ringMaxLines));
  if (opts.exitGraceMs !== undefined) daemonArgs.push('--exit-grace-ms', String(opts.exitGraceMs));

  const { command, args } = resolveHoldDaemonCommand(daemonArgs, opts.daemonCommand);
  const child = spawn(command, args, {
    detached: true,
    stdio: 'ignore',
    env: process.env,
    windowsHide: true,
  });

  const failed = new Promise<string>((resolve) => {
    child.once('exit', (code, sig) => resolve(`exited (${sig ?? `code ${code}`})`));
    child.once('error', (err) => resolve(`failed to start: ${err.message}`));
  });
  child.unref();

  const deadline = Date.now() + (opts.startTimeoutMs ?? 10_000);
  const waitReady = (async (): Promise<number | undefined> => {
    while (Date.now() < deadline) {
      const pid = await probeHoldDaemonPid(socketPath);
      if (pid !== undefined) return pid;
      await new Promise((r) => setTimeout(r, 50));
    }
    return undefined;
  })();

  const ready = await Promise.race([waitReady, failed]);
  if (typeof ready !== 'number') {
    const winnerPid = await probeHoldDaemonPid(socketPath);
    if (winnerPid !== undefined) {
      if (child.pid && child.pid !== winnerPid && pidAlive(child.pid)) {
        try {
          process.kill(child.pid, 'SIGTERM');
        } catch {
          // ignore
        }
      }
      return { socketPath, stateDir, spawned: false };
    }
    if (child.pid && pidAlive(child.pid)) {
      try {
        process.kill(child.pid, 'SIGTERM');
      } catch {
        // ignore
      }
    }
    throw new Error(`aio-hold on ${socketPath} ${typeof ready === 'string' ? ready : 'did not start in time'}`);
  }

  // Record the authoritative `hello.holdPid` (never a losing racer's dying child.pid).
  const won = child.pid !== undefined && ready === child.pid;
  if (!won && child.pid && pidAlive(child.pid)) {
    try {
      process.kill(child.pid, 'SIGTERM');
    } catch {
      // ignore
    }
  }
  writeJsonAtomic(daemonRecordFile(stateDir), {
    pid: ready,
    socketPath,
    startedAt: Date.now(),
  } satisfies HoldDaemonRecord);
  return { socketPath, stateDir, spawned: won };
}

/** Stop the `spawn: 'own'` `aio-hold` daemon recorded in `stateDir` (for tests and cleanup). */
export function stopOwnHoldDaemon(stateDir: string): boolean {
  const rec = readJsonFile<HoldDaemonRecord>(daemonRecordFile(stateDir));
  removeFileQuiet(daemonRecordFile(stateDir));
  if (!rec?.pid || !pidAlive(rec.pid)) return false;
  try {
    process.kill(rec.pid, 'SIGTERM');
  } catch {
    return false;
  }
  return true;
}

// ---- HoldProcessClient (`SpawnedProcess` implementation) --------------------

export interface HoldProcessClientCallbacks {
  onPid?: (pid: number | undefined) => void;
  onStderr?: (chunk: string) => void;
}

const MAX_SEQ_UUID_ENTRIES = 4096;

function extractLineUuid(line: string): string | undefined {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{')) return undefined;
  try {
    const parsed = JSON.parse(trimmed) as { uuid?: unknown };
    return typeof parsed?.uuid === 'string' && parsed.uuid ? parsed.uuid : undefined;
  } catch {
    return undefined;
  }
}

/**
 * `SpawnedProcess` implementation backed by `aio-hold` over a `0600` Unix socket.
 *
 * Enforces all 4 Agent SDK `0.3.x` integration invariants (`docs/design/survive-restart §3.2`):
 * 1. **Detached mode traps**: `detach()` sends `{ t: 'detach', holdId, epoch }`, closes the socket,
 *    and flips into detached mode where `killed === true` and `stdin.write()`, `stdin.end()`,
 *    `kill()`, and `SpawnOptions.signal` are all no-ops — preventing `ProcessTransport.close()`
 *    and `i_.killAll()` from EOFing or killing the held CLI.
 * 2. **Buffered `control_request` filter**: on reattach, suppresses historical `control_request`
 *    frames from `reattach.ok.buffered` so SDK `Query` relies on its initial `initialize` response
 *    for authoritative live pending requests.
 * 3. **`alive: false` drain-before-exit**: when `reattach.ok` reports `alive: false` with buffered
 *    stdout, keeps `exitCode === null` & `signalCode === null`, silently absorbs `stdin.write()`,
 *    drains all non-`control_request` buffered lines + EOF to `stdout`, and ONLY THEN sets
 *    `exitCode`/`signalCode` and emits `'exit'`.
 * 4. **Clean spawn buffering**: queues early `stdin.write()` frames (e.g. initial `initialize`)
 *    until `spawn.ok` returns `epoch`, then flushes them in order.
 */
export class HoldProcessClient extends EventEmitter implements SpawnedProcess {
  readonly holdId: string;
  readonly stdin: Writable;
  readonly stdout: Readable;

  private readonly conn: HoldConnection;
  private readonly outStream: PassThrough;
  private readonly callbacks: HoldProcessClientCallbacks;

  private _epoch = 0;
  private _pid: number | undefined;
  /** Highest seq received from `aio-hold` (never persisted directly while a turn runs). */
  private _latestReceivedSeq = 0;
  /** Conservative seq confirmed processed by `ClaudeCodeSession.onMessage` (safe to persist as `lastSeq`). */
  private _committedSeq = 0;
  /** Message uuid -> ring seq for advancing `_committedSeq` only AFTER `ClaudeCodeSession` handles that message. */
  private readonly seqByUuid = new Map<string, number>();
  private _detached = false;
  private _killed = false;
  private _pendingKillSignal: NodeJS.Signals | undefined;
  private _exitCode: number | null = null;
  private _signalCode: NodeJS.Signals | null = null;
  private _exitEmitted = false;
  private _exitedPendingDrain = false;
  private _remoteAlive = true;
  private _spawnReady = false;
  private readonly pendingStdin: string[] = [];
  private abortCleanup: (() => void) | undefined;
  private unsubPush: (() => void) | undefined;
  private unsubClose: (() => void) | undefined;

  private constructor(conn: HoldConnection, holdId: string, callbacks: HoldProcessClientCallbacks = {}) {
    super();
    this.conn = conn;
    this.holdId = holdId;
    this.callbacks = callbacks;
    this.outStream = new PassThrough();
    this.stdout = this.outStream;

    const self = this;
    this.stdin = new Writable({
      write(chunk, _encoding, cb) {
        // Invariant 1 (detached) & Invariant 3 (alive: false drain-before-exit): silent no-op.
        if (self._detached || self._exitedPendingDrain || !self._remoteAlive) {
          cb();
          return;
        }
        const data = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8');
        if (!self._spawnReady) {
          self.pendingStdin.push(data);
          cb();
          return;
        }
        self.conn.sendRaw({ t: 'stdin', holdId: self.holdId, epoch: self._epoch, data });
        cb();
      },
      final(cb) {
        // Never EOF/kill a held child on detached shutdown; for normal close, kill() / close handles it.
        cb();
      },
    });
    // Override `end` in detached mode so SDK `ProcessTransport.close()`'s `processStdin.end()` is a complete no-op.
    const origEnd = this.stdin.end.bind(this.stdin);
    this.stdin.end = ((...args: unknown[]) => {
      if (this._detached) return this.stdin;
      return (origEnd as (...a: unknown[]) => Writable)(...args);
    }) as Writable['end'];
  }

  /** Start a brand-new CLI child under `aio-hold` synchronously inside `spawnClaudeCodeProcess`. */
  static createForSpawn(
    conn: HoldConnection,
    holdId: string,
    sessionId: string,
    spawnOpts: SpawnOptions,
    callbacks: HoldProcessClientCallbacks = {},
  ): HoldProcessClient {
    const client = new HoldProcessClient(conn, holdId, callbacks);
    client.bindAbortSignal(spawnOpts.signal);
    client.subscribeConnection();

    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(spawnOpts.env ?? {})) {
      if (v !== undefined) env[k] = v;
    }
    delete env.CLAUDE_CODE_RESUME_INTERRUPTED_TURN;

    void conn
      .request<HoldSpawnOkFrame>({
        t: 'spawn',
        holdId,
        sessionId,
        command: spawnOpts.command,
        args: spawnOpts.args,
        ...(spawnOpts.cwd ? { cwd: spawnOpts.cwd } : {}),
        env,
      })
      .then(
        (ok) => {
          if (client._detached) return;
          client._epoch = ok.epoch;
          client._pid = ok.pid;
          client._spawnReady = true;
          client.callbacks.onPid?.(ok.pid);
          if (client._killed) {
            client.pendingStdin.length = 0;
            client.conn.sendRaw({
              t: 'kill',
              holdId: client.holdId,
              epoch: client._epoch,
              signal: client._pendingKillSignal ?? 'SIGTERM',
            });
            return;
          }
          for (const data of client.pendingStdin.splice(0)) {
            client.conn.sendRaw({ t: 'stdin', holdId: client.holdId, epoch: client._epoch, data });
          }
        },
        (err: Error) => {
          if (client._detached) return;
          client._remoteAlive = false;
          client.pendingStdin.length = 0;
          client.emit('error', err);
          client.finishStdoutAndExit(1, null);
        },
      );

    return client;
  }

  /**
   * Build a `HoldProcessClient` from an already-completed `reattach.ok` response.
   * Call `bindAbortSignal(spawnOpts.signal)` inside `spawnClaudeCodeProcess`.
   */
  static createForReattach(
    conn: HoldConnection,
    ok: HoldReattachOkFrame,
    afterSeq: number,
    callbacks: HoldProcessClientCallbacks = {},
  ): HoldProcessClient {
    const client = new HoldProcessClient(conn, ok.holdId, callbacks);
    client._epoch = ok.epoch;
    client._pid = ok.pid ?? undefined;
    client._committedSeq = afterSeq;
    client._latestReceivedSeq = afterSeq;
    client._spawnReady = true;
    client._remoteAlive = ok.alive;

    if (ok.pid !== null) {
      client.callbacks.onPid?.(ok.pid);
    }

    // Invariant 2: suppress historical `control_request` JSONL frames from reattach.ok.buffered.
    // Do NOT advance `_committedSeq` here: only advance after `ClaudeCodeSession` processes each frame.
    for (const item of ok.buffered) {
      client.trackReceivedLine(item.seq, item.data);
      if (isControlRequestFrame(item.data)) continue;
      client.outStream.write(`${item.data}\n`);
    }

    if (!ok.alive) {
      // Invariant 3: keep exitCode/signalCode null while buffered stdout drains to EOF;
      // only populate and emit 'exit' AFTER stdout reaches 'end'.
      client._exitedPendingDrain = true;
      client.outStream.once('end', () => {
        client._exitedPendingDrain = false;
        client.callbacks.onPid?.(undefined);
        if (!client._detached && !client._exitEmitted) {
          client._exitCode = ok.exitCode;
          client._signalCode = ok.signalCode;
          client._exitEmitted = true;
          client.emit('exit', client._exitCode, client._signalCode);
        }
        client.conn.destroy();
      });
      client.outStream.end();
    } else {
      client.subscribeConnection();
    }

    return client;
  }

  /** Bind the SDK's forwarded `SpawnOptions.signal`, respecting detached mode (Invariant 1). */
  bindAbortSignal(signal: AbortSignal | undefined): void {
    if (this.abortCleanup) {
      this.abortCleanup();
      this.abortCleanup = undefined;
    }
    if (!signal) return;
    const onAbort = () => {
      if (this._detached) return;
      this.kill('SIGTERM');
    };
    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
    this.abortCleanup = () => signal.removeEventListener('abort', onAbort);
  }

  get epoch(): number {
    return this._epoch;
  }

  get pid(): number | undefined {
    return this._pid;
  }

  /** Conservative committed sequence number safe to persist in `HoldTurnSnapshot.lastSeq`. */
  get committedSeq(): number {
    return this._committedSeq;
  }

  /** Highest sequence number received from `aio-hold` so far (for turn-start watermarking when idle). */
  get latestReceivedSeq(): number {
    return this._latestReceivedSeq;
  }

  /** Alias for `committedSeq` (never advances ahead of messages processed by `ClaudeCodeSession`). */
  get lastSeq(): number {
    return this._committedSeq;
  }

  /**
   * Called when idle right before a new turn writes its prompt to stdin: all prior turns' output
   * has already been processed, so `_committedSeq` can safely catch up to `_latestReceivedSeq`.
   */
  advanceCommittedToLatest(): number {
    if (this._latestReceivedSeq > this._committedSeq) {
      this._committedSeq = this._latestReceivedSeq;
      this.pruneSeqByUuid();
    }
    return this._committedSeq;
  }

  /**
   * Called ONLY AFTER `ClaudeCodeSession.onMessage` finishes handling a message with `uuid`,
   * advancing `_committedSeq` to that message's exact ring sequence number without skipping any
   * subsequent frame (such as `result`) that arrived in the same socket chunk.
   */
  commitMessageUuid(uuid: string | undefined): number {
    if (!uuid) return this._committedSeq;
    const seq = this.seqByUuid.get(uuid);
    if (seq !== undefined && seq > this._committedSeq) {
      this._committedSeq = seq;
      this.pruneSeqByUuid();
    }
    return this._committedSeq;
  }

  get remoteAlive(): boolean {
    return this._remoteAlive;
  }

  get detached(): boolean {
    return this._detached;
  }

  /** Invariant 1: returns `true` in detached mode so SDK `ProcessTransport.close()` & `i_.killAll()` never kill the held CLI. */
  get killed(): boolean {
    return this._detached || this._killed;
  }

  get exitCode(): number | null {
    return this._exitCode;
  }

  get signalCode(): NodeJS.Signals | null {
    return this._signalCode;
  }

  /** Invariant 1: no-op in detached mode; otherwise forwards `kill` to `aio-hold`. */
  kill(signal: NodeJS.Signals = 'SIGTERM'): boolean {
    if (this._detached) return true;
    this._killed = true;
    this._pendingKillSignal = signal;
    if (!this._remoteAlive) return false;
    if (this._spawnReady) {
      this.conn.sendRaw({ t: 'kill', holdId: this.holdId, epoch: this._epoch, signal });
    }
    return true;
  }

  /** Send `kill` and await `kill.ok` from `aio-hold` (bounded to `timeoutMs`). */
  async killAsync(signal: NodeJS.Signals = 'SIGTERM', timeoutMs = 500): Promise<boolean> {
    if (this._detached) return true;
    this._killed = true;
    this._pendingKillSignal = signal;
    if (!this._remoteAlive) return false;
    if (this._spawnReady && this._epoch > 0) {
      await Promise.race([
        this.conn.request({ t: 'kill', holdId: this.holdId, epoch: this._epoch, signal }, timeoutMs).catch(() => undefined),
        new Promise<void>((r) => setTimeout(r, timeoutMs).unref?.()),
      ]);
    }
    return true;
  }

  private flipDetachedSync(killed: boolean): void {
    if (killed) this._killed = true;
    this._detached = true;
    this.abortCleanup?.();
    this.abortCleanup = undefined;
    this.unsubPush?.();
    this.unsubPush = undefined;
    this.unsubClose?.();
    this.unsubClose = undefined;
    this.pendingStdin.length = 0;
    // End local stdout so SDK `ProcessTransport.readMessages()` exits immediately without waiting.
    if (!this.outStream.writableEnded) {
      this.outStream.end();
    }
  }

  /**
   * Invariant 1: cleanly detach from `aio-hold` without disturbing the held CLI process.
   * Sends `{ t: 'detach', holdId, epoch }`, closes the socket, flips into detached mode
   * (`killed === true`, `stdin.write`/`stdin.end`/`kill`/`signal` are all no-ops), and ends local stdout.
   */
  detach(): void {
    if (this._detached) return;
    const canSend = this._spawnReady && this._epoch > 0;
    this.flipDetachedSync(false);
    if (canSend) {
      this.conn.sendRaw({ t: 'detach', holdId: this.holdId, epoch: this._epoch });
    }
    this.conn.end();
  }

  /**
   * Detach and await `{ t: 'detach' }` acknowledgment / socket flush (bounded to `timeoutMs`)
   * so an immediate `process.exit(0)` after handover never drops the detach frame.
   */
  async detachAsync(timeoutMs = 500): Promise<void> {
    if (this._detached) return;
    const canSend = this._spawnReady && this._epoch > 0;
    const epoch = this._epoch;
    this.flipDetachedSync(false);
    if (canSend) {
      await Promise.race([
        this.conn.request({ t: 'detach', holdId: this.holdId, epoch }, timeoutMs).catch(() => undefined),
        new Promise<void>((r) => setTimeout(r, timeoutMs).unref?.()),
      ]);
    }
    await this.conn.endAsync(Math.min(250, timeoutMs));
  }

  /**
   * Terminate an idle held worker on graceful daemon stop without leaving an orphan CLI in `aio-hold`,
   * while still flipping into detached mode so SDK `Query.close()` exits immediately.
   */
  killAndDetach(signal: NodeJS.Signals = 'SIGTERM'): void {
    if (this._detached) return;
    const canSend = this._remoteAlive && this._spawnReady && this._epoch > 0;
    const epoch = this._epoch;
    this.flipDetachedSync(true);
    if (canSend) {
      this.conn.sendRaw({ t: 'kill', holdId: this.holdId, epoch, signal });
    }
    this.conn.end();
  }

  /**
   * Terminate an idle held worker and await `{ t: 'kill' }` acknowledgment / socket flush (bounded to `timeoutMs`).
   */
  async killAndDetachAsync(signal: NodeJS.Signals = 'SIGTERM', timeoutMs = 500): Promise<void> {
    if (this._detached) return;
    const canSend = this._remoteAlive && this._spawnReady && this._epoch > 0;
    const epoch = this._epoch;
    this.flipDetachedSync(true);
    if (canSend) {
      await Promise.race([
        this.conn.request({ t: 'kill', holdId: this.holdId, epoch, signal }, timeoutMs).catch(() => undefined),
        new Promise<void>((r) => setTimeout(r, timeoutMs).unref?.()),
      ]);
    }
    await this.conn.endAsync(Math.min(250, timeoutMs));
  }

  private trackReceivedLine(seq: number, data: string): void {
    if (seq > this._latestReceivedSeq) this._latestReceivedSeq = seq;
    const uuid = extractLineUuid(data);
    if (uuid) {
      this.seqByUuid.set(uuid, seq);
      while (this.seqByUuid.size > MAX_SEQ_UUID_ENTRIES) {
        const oldest = this.seqByUuid.keys().next().value;
        if (oldest === undefined) break;
        this.seqByUuid.delete(oldest);
      }
    }
  }

  private pruneSeqByUuid(): void {
    for (const [u, s] of this.seqByUuid) {
      if (s <= this._committedSeq) this.seqByUuid.delete(u);
    }
  }

  private subscribeConnection(): void {
    this.unsubPush = this.conn.onPush((frame) => {
      if (this._detached) return;
      if (frame.t === 'stdout' && frame.holdId === this.holdId) {
        this.trackReceivedLine(frame.seq, frame.data);
        if (!this.outStream.writableEnded) {
          this.outStream.write(`${frame.data}\n`);
        }
      } else if (frame.t === 'stderr' && frame.holdId === this.holdId) {
        this.callbacks.onStderr?.(frame.data);
      } else if (frame.t === 'exit' && frame.holdId === this.holdId) {
        this._remoteAlive = false;
        this.callbacks.onPid?.(undefined);
        this.finishStdoutAndExit(frame.code, frame.signal);
        this.conn.destroy();
      } else if (frame.t === 'error' && frame.holdId === this.holdId) {
        const errFrame = frame as HoldErrorFrame;
        if (errFrame.code === 'stale_epoch') {
          this._remoteAlive = false;
          this.emit('error', Object.assign(new Error(errFrame.message), { code: errFrame.code }));
          this.finishStdoutAndExit(1, null);
          this.conn.destroy();
        }
      }
    });

    this.unsubClose = this.conn.onClose((err) => {
      if (this._detached || this._exitEmitted || this._exitedPendingDrain) return;
      this._remoteAlive = false;
      this.callbacks.onPid?.(undefined);
      if (err) this.emit('error', err);
      this.finishStdoutAndExit(1, null);
    });
  }

  private finishStdoutAndExit(code: number | null, signal: NodeJS.Signals | null): void {
    if (this._exitEmitted) return;
    if (this.outStream.readableEnded) {
      this._exitCode = code;
      this._signalCode = signal;
      this._exitEmitted = true;
      this.emit('exit', code, signal);
      return;
    }
    this._exitedPendingDrain = true;
    this.outStream.once('end', () => {
      this._exitedPendingDrain = false;
      if (this._detached || this._exitEmitted) return;
      this._exitCode = code;
      this._signalCode = signal;
      this._exitEmitted = true;
      this.emit('exit', code, signal);
    });
    if (!this.outStream.writableEnded) {
      this.outStream.end();
    }
  }
}
