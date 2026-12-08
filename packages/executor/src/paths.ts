import { createHash } from 'node:crypto';
import { lstatSync, realpathSync, rmdirSync, statSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import {
  MAX_UNIX_SOCKET_PATH_BYTES,
  readPackageVersionFromRoot,
  readReleaseVersion,
  resolvePackageRoot,
} from '@agents-io/keeper';
import { ensurePrivateDir } from '@agents-io/protocol';

/*
 * Where aio-exec keeps things (docs/design/host-executor §4.2, §4.7, §6.5):
 *   <state>/hosts/<hostId>/token                  the machine token (0600)
 *   <state>/hosts/<hostId>/dial.sha256            the hash of the host's dial token (§4.3)
 *   <state>/hosts/<hostId>/journal/               intents, results, events (§6.5)
 *   <state>/hosts/<hostId>/session-tokens/<bid>   session token per live binding (0600)
 *   <state>/joins/<sha256(code)>                  a join in progress, then which host it joined
 *   <state>/reach.sock                            local reach AF_UNIX socket (0600, or hashed fallback)
 *   <state>/lock                                  one process per state directory
 * The state directory is `$XDG_STATE_HOME/aio-exec` (default `~/.local/state/aio-exec`); the config
 * is `$XDG_CONFIG_HOME/aio-exec/config.json` (default `~/.config/aio-exec/config.json`). `--state`
 * and `--config` (or `AIO_EXEC_STATE`, `AIO_EXEC_CONFIG`) name others.
 */

type Env = Readonly<Record<string, string | undefined>>;

export function defaultStateDir(env: Env = process.env): string {
  if (env.AIO_EXEC_STATE) return resolve(env.AIO_EXEC_STATE);
  return join(env.XDG_STATE_HOME || join(homedir(), '.local', 'state'), 'aio-exec');
}

export function defaultConfigPath(env: Env = process.env): string {
  if (env.AIO_EXEC_CONFIG) return resolve(env.AIO_EXEC_CONFIG);
  return join(env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'aio-exec', 'config.json');
}

const assertPathSegment = (label: string, v: string): string => {
  if (!/^[A-Za-z0-9_-]+$/.test(v)) throw new Error(`invalid ${label}: ${v}`);
  return v;
};

export const hostDir = (state: string, hostId: string): string => join(state, 'hosts', assertPathSegment('hostId', hostId));
export const tokenPath = (state: string, hostId: string): string => join(hostDir(state, hostId), 'token');
export const dialHashPath = (state: string, hostId: string): string => join(hostDir(state, hostId), 'dial.sha256');
export const journalDir = (state: string, hostId: string): string => join(hostDir(state, hostId), 'journal');
export const sessionTokensDir = (state: string, hostId: string): string => join(hostDir(state, hostId), 'session-tokens');
export const sessionTokenPath = (state: string, hostId: string, bid: string): string => join(sessionTokensDir(state, hostId), assertPathSegment('bid', bid));
export const joinsDir = (state: string): string => join(state, 'joins');
export const defaultSlotsDir = (state: string): string => join(resolve(state), 'slots');

/**
 * Resolve the executor's release version:
 * 1. `<releaseRoot>/release.json` `"version"` (via `AIO_SLOT_DIR` or `process.argv[1]` ancestor)
 * 2. `packages/executor/package.json` `"version"`
 */
export function readExecutorVersion(env: NodeJS.ProcessEnv = process.env): string {
  const fromRelease = readReleaseVersion({ env });
  if (fromRelease) return fromRelease;

  const pkgRoot = resolvePackageRoot('packages/executor', {
    env,
    packageName: '@agents-io/executor',
  });
  if (pkgRoot) {
    const fromPkg = readPackageVersionFromRoot(pkgRoot);
    if (fromPkg) return fromPkg;
  }
  return '0.1.0';
}

const SUN_PATH_SAFE_MAX = 99;

function assertNotSymlinkDir(dir: string): void {
  try {
    const st = lstatSync(dir);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(`reach socket directory ${dir} must be a real directory, not a symlink`);
    }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw e;
  }
}

/**
 * Deterministic AF_UNIX path for the executor reach socket (`<= 99` UTF-8 bytes for macOS `sun_path`).
 * Uses `<stateDir>/reach.sock` when short enough, else a private deterministic directory under
 * `os.tmpdir()` (or `/tmp` if `os.tmpdir()` is too long), rejecting pre-created symlinks via `lstatSync`.
 */
export function reachSocketPath(stateDir: string): { path: string; cleanup(): void } {
  const inState = join(resolve(stateDir), 'reach.sock');
  if (Buffer.byteLength(inState, 'utf8') <= SUN_PATH_SAFE_MAX) {
    assertNotSymlinkDir(resolve(stateDir));
    ensurePrivateDir(resolve(stateDir), 'reach socket directory');
    assertNotSymlinkDir(resolve(stateDir));
    return { path: inState, cleanup: () => undefined };
  }
  const hash12 = createHash('sha256').update(resolve(stateDir)).digest('hex').slice(0, 12);
  const uid = process.getuid?.() ?? 0;
  const sub = `aio-r-${uid}-${hash12}`;
  const sysTmpCandidate = join(tmpdir(), sub);
  const dir = Buffer.byteLength(join(sysTmpCandidate, 's.sock'), 'utf8') <= SUN_PATH_SAFE_MAX ? sysTmpCandidate : join('/tmp', sub);
  const sock = join(dir, 's.sock');
  if (Buffer.byteLength(sock, 'utf8') > SUN_PATH_SAFE_MAX) {
    throw new Error(`reach socket path exceeds ${SUN_PATH_SAFE_MAX} bytes: ${sock}`);
  }
  assertNotSymlinkDir(dir);
  ensurePrivateDir(dir, 'reach socket directory');
  assertNotSymlinkDir(dir);
  return {
    path: sock,
    cleanup: () => {
      try {
        rmdirSync(dir);
      } catch {
        // Leave dir if non-empty or already gone.
      }
    },
  };
}

/** This program as a command line: Node with its flags and the script, or a compiled binary alone. */
export function selfCommand(p: { execPath: string; execArgv: readonly string[]; argv: readonly string[] } = process): string[] {
  const script = p.argv[1];
  try {
    if (script && statSync(script).isFile()) return [p.execPath, ...p.execArgv, script];
  } catch {}
  return [p.execPath];
}

function canonicalPath(dir: string): string {
  const abs = resolve(dir);
  const trailing: string[] = [];
  let cur = abs;
  for (;;) {
    try {
      const real = realpathSync(cur);
      return trailing.length > 0 ? join(real, ...trailing.reverse()) : real;
    } catch {
      const parent = dirname(cur);
      if (parent === cur) return abs;
      trailing.push(basename(cur));
      cur = parent;
    }
  }
}

/**
 * Deterministic AF_UNIX socket path for `aio-hold`:
 * uses `<holdStateDir>/hold.sock` (default `<stateDir>/claude-hold/hold.sock`) when UTF-8 bytes
 * `<= MAX_UNIX_SOCKET_PATH_BYTES` (103 macOS / 107 Linux), else
 * `/tmp/aio-h-<uid>-<sha256(realpath(holdStateDir)).slice(0,12)>/h.sock`.
 * Pure path calculation (no directory creation; `turns/` snapshots always stay under `holdStateDir`).
 */
export function holdSocketPath(stateDir: string, holdStateDir: string = join(resolve(stateDir), 'claude-hold')): string {
  const dir = resolve(holdStateDir);
  const direct = join(dir, 'hold.sock');
  if (Buffer.byteLength(direct, 'utf8') <= MAX_UNIX_SOCKET_PATH_BYTES) {
    return direct;
  }
  const hash12 = createHash('sha256').update(canonicalPath(dir)).digest('hex').slice(0, 12);
  const uid = process.getuid?.() ?? 0;
  return join('/tmp', `aio-h-${uid}-${hash12}`, 'h.sock');
}

/** `~` and `~/…` against the home directory; anything else as given. */
export function expandHome(p: string): string {
  if (p === '~') return homedir();
  if (p.startsWith('~/')) return join(homedir(), p.slice(2));
  return p;
}
