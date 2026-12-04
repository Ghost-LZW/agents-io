import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';

/*
 * Owner-only files for secrets: the daemon's host token (packages/kernel/src/token.ts) and an
 * executor's machine token (docs/design/host-executor §4.2). A file is 0600, written whole by an
 * exclusive create then a rename; it is refused when others can read it or it is not ours. Its
 * directory is 0700 when created here, and refused when it is not ours (or root's) or others can
 * write it, so nobody can swap the file or plant names in it.
 */

export type KeyfileProblem = 'missing' | 'not_file' | 'owner' | 'mode' | 'dir_owner' | 'dir_mode';

export class KeyfileError extends Error {
  override name = 'KeyfileError';
  constructor(
    message: string,
    readonly problem: KeyfileProblem,
  ) {
    super(message);
  }
}

/**
 * Write atomically, owner-only. The temp name is random and created exclusively (`wx`: never
 * through a file or symlink someone else placed there).
 */
export function writePrivateFile(path: string, content: string): void {
  const tmp = `${path}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    writeFileSync(tmp, content, { mode: 0o600, flag: 'wx' });
    chmodSync(tmp, 0o600);
    renameSync(tmp, path);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

/** The file's content; refuses a missing file, one that is not a regular file, not ours, or accessible to others. */
export function readPrivateFile(path: string): string {
  let st;
  try {
    st = statSync(path);
  } catch {
    throw new KeyfileError(`no file at ${path}`, 'missing');
  }
  if (!st.isFile()) throw new KeyfileError(`${path} is not a regular file`, 'not_file');
  const uid = process.getuid?.();
  if (uid !== undefined && st.uid !== uid) throw new KeyfileError(`${path} is owned by uid ${st.uid}, not ${uid}`, 'owner');
  if (st.mode & 0o077) throw new KeyfileError(`${path} is accessible to other users (mode ${(st.mode & 0o777).toString(8)}); refusing to use it`, 'mode');
  return readFileSync(path, 'utf8');
}

/**
 * The directory of a private file: ours (or root's) and not writable by group or others. A sticky
 * shared directory (`/tmp`) is refused too. `label` names it in the message.
 */
export function checkPrivateDir(dir: string, label = 'directory'): void {
  const uid = process.getuid?.();
  if (uid === undefined) return;
  const st = statSync(dir);
  if (st.uid !== uid && st.uid !== 0) throw new KeyfileError(`${label} ${dir} is owned by uid ${st.uid}, not ${uid}`, 'dir_owner');
  if (st.mode & 0o022) throw new KeyfileError(`${label} ${dir} is writable by other users (mode ${(st.mode & 0o777).toString(8)}); use a private directory`, 'dir_mode');
}

/** Create the directory (and missing parents) 0700 if it is missing, then `checkPrivateDir`. */
export function ensurePrivateDir(dir: string, label = 'directory'): void {
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    chmodSync(dir, 0o700);
  }
  checkPrivateDir(dir, label);
}
