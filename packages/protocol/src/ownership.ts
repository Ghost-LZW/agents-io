import { statSync } from 'node:fs';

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
