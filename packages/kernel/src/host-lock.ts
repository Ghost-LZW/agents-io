import { createHash } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  unlinkSync,
  writeSync,
  type Stats,
} from 'node:fs';
import { createConnection, createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { ConfigError } from './config-error.js';

/** Maximum Unix domain socket `sun_path` byte length portable across macOS (104 - NUL) and Linux (108 - NUL). */
export const MAX_SUN_PATH_BYTES = 103;
/** Stale threshold for the `O_EXCL` acquire micro-lock (`host.lock.acquire`). */
export const HOST_LOCK_MICRO_STALE_MS = 5000;
/** Maximum time to wait for a concurrent `O_EXCL` acquire micro-lock before failing. */
export const HOST_LOCK_ACQUIRE_TIMEOUT_MS = 3000;

export interface HostLockOptions {
  /** Override system tmpdir for long-path fallback (mainly for tests). */
  tmpDir?: string;
  /** Override `sun_path` byte limit (default 103, mainly for tests). */
  maxSunPathBytes?: number;
  /** Override micro-lock stale age in ms (default 5000). */
  staleAcquireMs?: number;
  /** Override micro-lock retry timeout in ms (default 3000). */
  acquireTimeoutMs?: number;
}

export interface ResolvedHostLockPath {
  readonly dbDir: string;
  readonly lockPath: string;
  readonly fallback: boolean;
}

/**
 * Resolve the `host.lock` socket path for `logPath` (TS-1).
 *
 * Keyed to `realpathSync(dirname(logPath))` (after creating the parent directory `0700` so first
 * boot never hits `ENOENT`), skipping only `:memory:`. When `<dbDir>/host.lock` exceeds macOS's
 * 103-byte `sun_path` limit, falls back to `<tmpdir>/aio-lock-<uid>/<sha256(dbDir).slice(0,16)>.sock`
 * inside a `0700` directory verified owned by the current UID.
 */
export function resolveHostLockPath(logPath: string, opts?: Pick<HostLockOptions, 'tmpDir' | 'maxSunPathBytes'>): ResolvedHostLockPath | undefined {
  if (logPath === ':memory:') return undefined;
  const rawDir = dirname(resolve(logPath));
  mkdirSync(rawDir, { recursive: true, mode: 0o700 });
  const dbDir = realpathSync(rawDir);
  const maxBytes = opts?.maxSunPathBytes ?? MAX_SUN_PATH_BYTES;
  const direct = join(dbDir, 'host.lock');
  if (Buffer.byteLength(direct) <= maxBytes) {
    return { dbDir, lockPath: direct, fallback: false };
  }

  const uid = process.getuid?.();
  const uidTag = uid !== undefined ? String(uid) : 'user';
  const hash = createHash('sha256').update(dbDir).digest('hex').slice(0, 16);
  let fallbackDir = join(opts?.tmpDir ?? tmpdir(), `aio-lock-${uidTag}`);
  let lockPath = join(fallbackDir, `${hash}.sock`);
  if (Buffer.byteLength(lockPath) > maxBytes && opts?.tmpDir === undefined) {
    fallbackDir = join('/tmp', `aio-lock-${uidTag}`);
    lockPath = join(fallbackDir, `${hash}.sock`);
  }
  if (Buffer.byteLength(lockPath) > maxBytes) {
    throw new ConfigError(`host lock path exceeds ${maxBytes} bytes (${Buffer.byteLength(lockPath)}): ${lockPath}`);
  }
  ensurePrivateDir(fallbackDir);
  return { dbDir, lockPath, fallback: true };
}

/**
 * Pure Node.js kernel-reclaimed `0600` Unix domain socket data-directory lock (TS-1).
 *
 * Because the OS kernel immediately stops accepting connections on a listening Unix domain socket
 * when its owning process exits or is `SIGKILL`ed (`connect()` returns `ECONNREFUSED`), a crashed
 * host never leaves an unrecoverable lock behind. Stale-socket unlink + rebind is serialized with
 * a short-lived `0600` `O_EXCL` micro-lock (`*.acquire`) that recovers automatically if its creator
 * PID is dead (`ESRCH`) or older than 5 s.
 */
export class HostLock {
  private released = false;

  private constructor(
    readonly dbDir: string,
    readonly lockPath: string,
    readonly fallback: boolean,
    private server: Server | undefined,
    private ino: number | undefined,
  ) {}

  /** Acquire the data-directory lock for `logPath`, or return `undefined` for `:memory:`. */
  static async acquire(logPath: string, opts?: HostLockOptions): Promise<HostLock | undefined> {
    const resolved = resolveHostLockPath(logPath, opts);
    if (!resolved) return undefined;
    const { dbDir, lockPath, fallback } = resolved;
    const acquirePath = `${lockPath}.acquire`;
    const releaseMicro = await acquireMicroLock(acquirePath, {
      staleMs: opts?.staleAcquireMs ?? HOST_LOCK_MICRO_STALE_MS,
      timeoutMs: opts?.acquireTimeoutMs ?? HOST_LOCK_ACQUIRE_TIMEOUT_MS,
    });
    let server: Server | undefined;
    try {
      const existing = lstatOrUndefined(lockPath);
      if (existing) {
        if (!existing.isSocket()) {
          throw new ConfigError(`${lockPath} exists and is not a socket; refusing to remove it`);
        }
        const probe = await probeSocket(lockPath);
        if (probe === 'alive') {
          throw new ConfigError(
            `another host holds data directory ${dbDir} (lock: ${lockPath}); stop the running host or use a different dataDir/logPath`,
          );
        }
        if (probe === 'refused') {
          assertOwned(existing, `stale host lock ${lockPath}`);
          try {
            unlinkSync(lockPath);
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
          }
        } else if (probe === 'error') {
          assertOwned(existing, `host lock ${lockPath}`);
          throw new ConfigError(`cannot probe host lock ${lockPath}`);
        }
      }

      server = createServer((socket) => {
        socket.destroy();
      });
      await new Promise<void>((res, rej) => {
        server!.once('error', rej);
        server!.listen(lockPath, () => {
          server!.off('error', rej);
          res();
        });
      });
      chmodSync(lockPath, 0o600);
      const ino = lstatSync(lockPath).ino;
      server.unref();
      const lock = new HostLock(dbDir, lockPath, fallback, server, ino);
      server = undefined;
      return lock;
    } catch (err) {
      if (server) {
        try {
          server.close();
        } catch {
          // ignore close failure during rollback
        }
      }
      throw err;
    } finally {
      releaseMicro();
    }
  }

  /** Close the listening lock socket and unlink `lockPath` only if its inode still matches ours. */
  async release(): Promise<void> {
    if (this.released) return;
    this.released = true;
    const srv = this.server;
    const ino = this.ino;
    this.server = undefined;
    this.ino = undefined;
    if (srv) {
      await new Promise<void>((res) => {
        try {
          srv.close(() => res());
        } catch {
          res();
        }
      });
    }
    if (ino !== undefined) {
      const st = lstatOrUndefined(this.lockPath);
      if (st?.isSocket() && st.ino === ino) {
        try {
          unlinkSync(this.lockPath);
        } catch {
          // ignore ENOENT if already unlinked
        }
      }
    }
  }
}

async function acquireMicroLock(
  acquirePath: string,
  opts: { staleMs: number; timeoutMs: number },
): Promise<() => void> {
  const deadline = Date.now() + Math.max(0, opts.timeoutMs);
  for (;;) {
    try {
      const fd = openSync(acquirePath, constants.O_CREAT | constants.O_EXCL | constants.O_WRONLY, 0o600);
      let ino: number;
      try {
        const payload = JSON.stringify({ pid: process.pid, startedAt: Date.now() });
        writeSync(fd, payload);
        fchmodSync(fd, 0o600);
        ino = fstatSync(fd).ino;
      } finally {
        closeSync(fd);
      }
      return () => {
        const st = lstatOrUndefined(acquirePath);
        if (st && st.ino === ino) {
          try {
            unlinkSync(acquirePath);
          } catch {
            // ignore ENOENT
          }
        }
      };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'EEXIST') throw err;

      const st = lstatOrUndefined(acquirePath);
      if (!st) continue;
      if (!st.isFile()) {
        throw new ConfigError(`${acquirePath} exists and is not a regular file; refusing to remove it`);
      }
      assertOwned(st, `host lock acquire file ${acquirePath}`);

      const stale = isAcquireStale(acquirePath, st, opts.staleMs);
      if (stale) {
        const current = lstatOrUndefined(acquirePath);
        if (current && current.ino === st.ino) {
          try {
            unlinkSync(acquirePath);
          } catch (unlinkErr) {
            if ((unlinkErr as NodeJS.ErrnoException).code !== 'ENOENT') throw unlinkErr;
          }
        }
        continue;
      }

      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        throw new ConfigError(`timed out waiting for host lock acquisition at ${acquirePath}`);
      }
      await sleep(Math.min(25, remaining));
    }
  }
}

function isAcquireStale(acquirePath: string, st: Stats, staleMs: number): boolean {
  let raw: string;
  try {
    raw = readFileSync(acquirePath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw err;
  }
  const now = Date.now();
  try {
    const parsed = JSON.parse(raw) as { pid?: unknown; startedAt?: unknown };
    if (typeof parsed.pid === 'number' && Number.isInteger(parsed.pid) && parsed.pid > 0) {
      if (isPidDead(parsed.pid)) return true;
    }
    if (typeof parsed.startedAt === 'number' && Number.isFinite(parsed.startedAt)) {
      if (now - parsed.startedAt > staleMs) return true;
      return false;
    }
  } catch {
    // Partially written or corrupted micro-lock: wait until staleMs passes before reclaiming.
  }
  return now - st.mtimeMs > staleMs;
}

function isPidDead(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

function ensurePrivateDir(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = lstatSync(dir);
  if (!st.isDirectory()) {
    throw new ConfigError(`host lock directory ${dir} is not a directory`);
  }
  assertOwned(st, `host lock directory ${dir}`);
  if ((st.mode & 0o077) !== 0) {
    chmodSync(dir, 0o700);
    const updated = lstatSync(dir);
    if ((updated.mode & 0o077) !== 0) {
      throw new ConfigError(`host lock directory ${dir} is accessible to other users (mode ${(updated.mode & 0o777).toString(8)})`);
    }
  }
}

function lstatOrUndefined(path: string): Stats | undefined {
  try {
    return lstatSync(path);
  } catch {
    return undefined;
  }
}

function assertOwned(st: Stats, what: string): void {
  const uid = process.getuid?.();
  if (uid !== undefined && st.uid !== uid) {
    throw new ConfigError(`${what} is owned by uid ${st.uid}, not ${uid}`);
  }
}

function probeSocket(path: string): Promise<'alive' | 'refused' | 'enoent' | 'error'> {
  return new Promise((res) => {
    const s = createConnection(path);
    s.once('connect', () => {
      s.destroy();
      res('alive');
    });
    s.once('error', (err: NodeJS.ErrnoException) => {
      s.destroy();
      if (err.code === 'ECONNREFUSED') res('refused');
      else if (err.code === 'ENOENT') res('enoent');
      else res('error');
    });
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((res) => setTimeout(res, ms));
}
