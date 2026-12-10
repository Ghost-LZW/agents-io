import { existsSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

/*
 * One rule for every long-lived helper that outlives the process that started it (a socket
 * supervisor, a detached server, a keeper): it lives only while what owns it is still there.
 * What owns it is its socket path (the inode it bound, or the one that was there when the watch
 * began) and its state directory. Once the socket path is unlinked or replaced by another inode,
 * or the state directory is gone, nothing can reach the helper again, so it should stop.
 */

/** How often a helper checks that its socket and state directory are still its own. */
export const DEFAULT_OWNERSHIP_WATCH_MS = 3_000;

export interface OwnershipWatchOptions {
  /** The socket the helper serves on; watched by its identity (device and inode) at the start. */
  socketPath?: string;
  /** The directory the helper keeps its state in; it must go on existing as a directory. */
  stateDir?: string;
  /** Check interval (default {@link DEFAULT_OWNERSHIP_WATCH_MS}). */
  everyMs?: number;
  /** Called once, with why, when the socket or the state directory is gone; the watch has stopped by then. */
  onGone: (reason: string) => void;
}

export interface OwnershipWatch {
  /** Stop watching (idempotent). */
  stop(): void;
  /** Check now: why ownership is gone, or undefined while it holds. Does not call `onGone`. */
  check(): string | undefined;
}

type Identity = { kind: 'present'; id: string } | { kind: 'missing' } | { kind: 'unknown' };

/**
 * The identity (device and inode) of what is at `path` now, following symlinks; undefined when it
 * cannot be read. A helper takes it right after binding its socket, to tell later whether the path
 * is still its own: closing a listening Unix socket unlinks its path by name (libuv), so a helper
 * whose socket was replaced must not close it, or it removes its successor's.
 */
export function pathIdentity(path: string): string | undefined {
  const id = identity(path);
  return id.kind === 'present' ? id.id : undefined;
}

function identity(path: string): Identity {
  try {
    const st = statSync(path);
    return { kind: 'present', id: `${st.dev}:${st.ino}` };
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    // Anything else (a permission error, a slow file system) is not evidence that it is gone.
    return code === 'ENOENT' || code === 'ENOTDIR' ? { kind: 'missing' } : { kind: 'unknown' };
  }
}

/** Why `socketPath` / `stateDir` no longer belong to the helper, or undefined while they do. */
function goneReason(opts: OwnershipWatchOptions, socketId: string | undefined): string | undefined {
  if (opts.socketPath !== undefined) {
    const now = identity(opts.socketPath);
    if (now.kind === 'missing') return `socket ${opts.socketPath} was removed`;
    if (now.kind === 'present' && socketId !== undefined && now.id !== socketId) return `socket ${opts.socketPath} was replaced`;
  }
  if (opts.stateDir !== undefined) {
    try {
      if (!statSync(opts.stateDir).isDirectory()) return `state directory ${opts.stateDir} is no longer a directory`;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') return `state directory ${opts.stateDir} was removed`;
    }
  }
  return undefined;
}

/**
 * Watch a helper's socket path and state directory, calling `onGone` once when the socket path is
 * unlinked or replaced (a different inode) or the state directory no longer exists. The socket's
 * identity is taken now, so start the watch right after binding. The timer is unref'd: it never
 * keeps a process alive on its own.
 */
export function watchOwnership(opts: OwnershipWatchOptions): OwnershipWatch {
  const start = opts.socketPath !== undefined ? identity(opts.socketPath) : undefined;
  const socketId = start?.kind === 'present' ? start.id : undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  const stop = () => {
    if (timer) clearInterval(timer);
    timer = undefined;
  };
  const check = () => goneReason(opts, socketId);
  timer = setInterval(() => {
    const why = check();
    if (why === undefined) return;
    stop();
    opts.onGone(why);
  }, Math.max(10, opts.everyMs ?? DEFAULT_OWNERSHIP_WATCH_MS));
  timer.unref?.();
  return { stop, check };
}

/**
 * How to start a workspace package's helper script (`<script>.ts` / `<script>.js`) as its own
 * process. It is looked for from the running entry (`argv[1]`) and the working directory, never
 * beside the calling module: a single-file build has no files there, and its runtime passes its own
 * command instead (`aio-exec hold-daemon`, `aio-exec codex-own-guard`). The source tree comes first
 * (the `.ts` through the workspace's source loader), then a built `dist/<script>.js`. Undefined when
 * neither is found.
 */
export function helperScriptCommand(pkg: { dir: string; name: string }, script: string): { command: string; args: string[] } | undefined {
  const roots = helperRoots();
  const viaLoader = (loader: string, ts: string) => ({
    command: process.execPath,
    args: ['--experimental-transform-types', '--disable-warning=ExperimentalWarning', '--import', loader, ts],
  });
  for (const dir of roots) {
    const monorepoTs = join(dir, pkg.dir, 'src', `${script}.ts`);
    const monorepoLoader = join(dir, 'scripts', 'source-loader.mjs');
    if (existsSync(monorepoTs) && existsSync(monorepoLoader)) return viaLoader(monorepoLoader, monorepoTs);
    const pkgTs = join(dir, 'src', `${script}.ts`);
    const pkgLoader = join(dir, '..', '..', 'scripts', 'source-loader.mjs');
    if (existsSync(pkgTs) && existsSync(pkgLoader)) return viaLoader(pkgLoader, pkgTs);
  }
  for (const dir of roots) {
    for (const js of [join(dir, 'dist', `${script}.js`), join(dir, pkg.dir, 'dist', `${script}.js`), join(dir, 'node_modules', pkg.name, 'dist', `${script}.js`)]) {
      if (existsSync(js)) return { command: process.execPath, args: [js] };
    }
  }
  return undefined;
}

/** Where a helper script may be: the entry's directory and six above it, the working directory and four above it. */
function helperRoots(): string[] {
  const roots: string[] = [];
  const add = (start: string, depth: number) => {
    let cur = start;
    for (let i = 0; i <= depth; i++) {
      if (!roots.includes(cur)) roots.push(cur);
      const parent = dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }
  };
  const entry = process.argv[1];
  if (entry) {
    try {
      if (statSync(entry).isFile()) add(dirname(realpathSync(entry)), 6);
    } catch {
      // A compiled single-file binary's entry is no file.
    }
  }
  add(resolve(process.cwd()), 4);
  return roots;
}
