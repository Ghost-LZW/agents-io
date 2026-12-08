import { createHash, randomBytes } from 'node:crypto';
import { chmodSync, lstatSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { writePrivateFile } from './keyfile.js';

/*
 * A host's session files (`HarnessFactoryInit.sessionFiles`): one private directory (0700) of
 * agents-io's own state on the machine that runs the harness (the daemon's data directory, an
 * executor's state directory), where an adapter keeps a file a session needs while it is open and
 * nowhere else: Claude Code's settings overlay (a resolved model's routing env laid over the
 * instance's own settings, INVARIANTS PL-2). Each file is 0600, named by its instance and session
 * (never by a secret), removed when its session ends; the host empties the directory at its start
 * (an executor under its lock, `resetSessionFiles`; a daemon, which has no lock, writes under its own
 * pid and sweeps the others', `sweepProcessSessionFiles`), so a crash leaves none past the next start.
 * Nothing here reads a file's content, logs it or puts it in an error: messages name paths only.
 */

/** The session files' directory under a host's own state directory. */
export function sessionFilesDir(stateDir: string): string {
  return join(stateDir, 'session-files');
}

/**
 * At the host's start: the directory made private (created 0700, or tightened to 0700: it is
 * agents-io's own) and every entry in it removed (a terminal UI a restarted executor follows again
 * gets its file written anew). Returns how many were removed.
 */
export function resetSessionFiles(dir: string, keep?: ReadonlySet<string>): number {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!lstatSync(dir).isDirectory()) throw new Error(`${dir} is not a directory`);
  chmodSync(dir, 0o700);
  const names = readdirSync(dir);
  let removed = 0;
  for (const name of names) {
    const full = join(dir, name);
    if (keep && (keep.has(full) || keep.has(name))) continue;
    rmSync(full, { recursive: true, force: true });
    removed += 1;
  }
  return removed;
}

/** Whether process `pid` is alive (another user's counts: it cannot be signalled, yet it runs). */
function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * A daemon's own session files directory: `<root>/<pid>`. A daemon has no lock of its own data
 * directory (a second one fails at its socket's listen, after it opened sessions), so each process
 * writes only under its own pid and sweeps the others' by `sweepProcessSessionFiles`.
 */
export function processSessionFilesDir(root: string, pid: number = process.pid): string {
  return join(root, String(pid));
}

/**
 * A daemon's sweep of `root` (made private, 0700): `'start'` (before any session opens) removes what
 * is under its own pid (a dead process's with the same pid), every entry that is not a pid's, and
 * every dead pid's directory, and leaves a live pid's (a daemon starting at the same time: this one,
 * or it, fails at its listen); `'listening'` (once this daemon holds its socket, the data directory is
 * its own) removes every entry but its own (a pid reused by an unrelated process included). Returns
 * how many entries were removed.
 */
export function sweepProcessSessionFiles(root: string, when: 'start' | 'listening', pid: number = process.pid): number {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  if (!lstatSync(root).isDirectory()) throw new Error(`${root} is not a directory`);
  chmodSync(root, 0o700);
  const own = String(pid);
  let n = 0;
  for (const name of readdirSync(root)) {
    const keep = name === own ? when === 'listening' : when === 'start' && /^[1-9][0-9]*$/.test(name) && processAlive(Number(name));
    if (keep) continue;
    rmSync(join(root, name), { recursive: true, force: true });
    n++;
  }
  return n;
}

const SAFE = /[^A-Za-z0-9._-]/g;

/**
 * A session file's name: `<owner>~<session>~<random>.json`, each part kept to safe characters (an
 * unsafe one becomes `_`; a long part is cut and given a hash of the whole, so two never meet).
 * The random part makes each write its own file (a session opened again never removes the next
 * one's); `stable` leaves it out (`<owner>~<session>.json`: a terminal UI that outlives its executor
 * is pointed at a name the restarted one writes again). Never a secret: an instance name and a
 * session key or binding id.
 */
export function sessionFileName(owner: string, session: string, stable = false): string {
  const part = (s: string) => {
    const safe = s.replace(SAFE, '_');
    return safe.length <= 64 && safe === s ? safe : `${safe.slice(0, 48)}-${createHash('sha256').update(s).digest('hex').slice(0, 12)}`;
  };
  return stable ? `${part(owner)}~${part(session)}.json` : `${part(owner)}~${part(session)}~${randomBytes(4).toString('hex')}.json`;
}

/**
 * Write a session file: 0600, whole (an exclusive temp file renamed over it), in `dir` made 0700
 * when missing. Returns its path. The content is never logged; an error names the path only.
 */
export function writeSessionFile(dir: string, name: string, content: string): string {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = lstatSync(dir);
  if (!st.isDirectory()) throw new Error(`${dir} is not a directory`);
  if (st.mode & 0o077) chmodSync(dir, 0o700);
  const path = join(dir, name);
  try {
    writePrivateFile(path, content);
  } catch (e) {
    throw new Error(`the session file ${path} could not be written (${(e as NodeJS.ErrnoException).code ?? 'error'})`);
  }
  return path;
}

/** Remove a session file; one already gone is fine. Never throws. */
export function removeSessionFile(path: string | undefined): void {
  if (!path) return;
  try {
    rmSync(path, { force: true });
  } catch {
    // gone, or the directory with it
  }
}
