import { readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { uptime } from 'node:os';
import { join } from 'node:path';

/*
 * One aio-exec process per state directory (docs/design/host-executor §3): two processes on one
 * journal would number events twice. The lock file holds the owner's pid and when this machine
 * booted; a lock whose process is gone (a SIGKILL), or that was written before the last boot (its
 * pid may now be another program's), is taken over. Taking over moves the stale file aside first
 * (a rename only one process can win), then creates a fresh lock exclusively.
 */

export class LockError extends Error {
  override name = 'LockError';
  constructor(
    message: string,
    /** The process that holds the lock, when one does. */
    readonly pid?: number,
  ) {
    super(message);
  }
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
};

/** When this machine booted, in seconds rounded to the minute (stable within a boot). */
const bootedAt = () => Math.round((Date.now() / 1000 - uptime()) / 60) * 60;

/** The holder a lock file names, if it is still running. */
function holder(text: string): number | undefined {
  const [pidText, bootText] = text.trim().split(/\s+/);
  const pid = Number(pidText);
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return undefined;
  const boot = Number(bootText);
  // Written before this boot: whatever runs under that pid now is not it.
  if (bootText !== undefined && Number.isFinite(boot) && Math.abs(boot - bootedAt()) > 120) return undefined;
  return alive(pid) ? pid : undefined;
}

/** Take the state directory's lock; the returned function releases it. */
export function acquireLock(stateDir: string): () => void {
  const path = join(stateDir, 'lock');
  const mine = `${process.pid} ${bootedAt()}\n`;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      writeFileSync(path, mine, { flag: 'wx', mode: 0o600 });
      return () => {
        try {
          if (readFileSync(path, 'utf8') === mine) rmSync(path, { force: true });
        } catch {}
      };
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    }
    let text: string;
    try {
      text = readFileSync(path, 'utf8');
    } catch {
      continue; // released meanwhile
    }
    const pid = holder(text);
    if (pid !== undefined) throw new LockError(`another executor (pid ${pid}) uses ${stateDir}`, pid);
    // Stale: move it aside (one process wins the rename), then check what was moved was the stale one.
    const aside = `${path}.stale-${process.pid}`;
    try {
      renameSync(path, aside);
    } catch {
      continue; // another process took it over first
    }
    const moved = readFileSync(aside, 'utf8');
    if (moved !== text) {
      // A live lock written in between: put it back.
      renameSync(aside, path);
      const p = holder(moved);
      throw new LockError(`another executor${p ? ` (pid ${p})` : ''} uses ${stateDir}`, p);
    }
    rmSync(aside, { force: true });
  }
  throw new LockError(`cannot take the lock in ${stateDir}`);
}
