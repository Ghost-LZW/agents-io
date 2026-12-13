import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { constants, existsSync, lstatSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { link, lstat, mkdir, open, realpath, rename, rmdir, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { ensurePrivateDir, readPrivateFile, writePrivateFile } from './keyfile.js';
import { isSecretShapedPath } from './workspace-files.js';

/** Checkpoint bodies stay private to the machine running the harness. Only path metadata crosses a link. */
export interface SessionCheckpointArgs {
  sessionKey: string;
  turnId: string;
  action: 'preview' | 'restore' | 'undo';
  preview?: string;
  files?: string[];
  opId?: string;
  undoId?: string;
}
export type CheckpointAction = Omit<SessionCheckpointArgs, 'sessionKey' | 'turnId'> & { turns: string[] };
export type CheckpointFile = {
  path: string;
  kind: 'added' | 'deleted' | 'modified';
  conflict?: 'changed' | 'overlap' | 'unsupported' | 'failed';
};
export interface SessionCheckpointAnswer {
  captured: number;
  missing: number;
  skipped: number;
  files: CheckpointFile[];
  preview?: string;
  undoId?: string;
  applied?: string[];
  stale?: boolean;
  busy?: boolean;
}

const MiB = 1024 * 1024;
const maxFile = 2 * MiB, maxBytes = 12 * MiB, maxPaths = 256;
const hash = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');
const missing = (e: unknown) => (e as NodeJS.ErrnoException)?.code === 'ENOENT';
const digest = (s: unknown) => hash(JSON.stringify(s));
type Image = { mode: number; body: string } | null;
type Change = { path: string; before: Image; after: Image; conflict?: CheckpointFile['conflict'] };
type Point = { skipped: number; changes: Change[] };
type Receipt = { salt: string; preview: string; changes: Change[]; result?: SessionCheckpointAnswer; undo?: SessionCheckpointAnswer };
type Baseline = { modes: Map<string,number>; protectedPaths: Set<string>; head: string; prefix: string; dirty: Map<string, Image | undefined>; skipped: number };
type Recording = { cwd: string; start: Baseline; overlap: boolean };
const same = (x: Image | undefined, y: Image) => x === y || (!!x && !!y && x.body === y.body && x.mode === y.mode);

function git(cwd: string, ...args: string[]) { return runGit(cwd, args); }
function runGit(cwd: string, args: string[], input?: string): Promise<Buffer> {
  const env = { ...process.env };
  for (const k of ['GIT_DIR', 'GIT_COMMON_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY']) delete env[k];
  return new Promise((accept, reject) => {
    const child = execFile('git', ['--no-optional-locks', '--literal-pathspecs', '-c', 'core.fsmonitor=false', ...args], {
      cwd, timeout: 1200, maxBuffer: maxFile, encoding: 'buffer',
      env: { ...env, GIT_NO_LAZY_FETCH: '1', GIT_TERMINAL_PROMPT: '0' },
    }, (err, output) => err ? reject(new Error('git snapshot unavailable')) : accept(output));
    child.stdin?.on('error', () => {}).end(input);
  });
}

function valid(path: string): boolean {
  return !!path && path.length < 2048 && !/[\\:\x00-\x1f\ufffd]/.test(path) && !isSecretShapedPath(path) &&
    path.split('/').every(part => !!part && !/^(?:\.{1,2}|\.git|\.aio-restore-.*)$/i.test(part));
}

async function checkedParent(cwd: string, path: string, create = false): Promise<string> {
  if (!valid(path) || await realpath(cwd) !== cwd) throw new Error('invalid checkpoint path');
  let base = cwd;
  for (const part of path.split('/').slice(0, -1)) {
    base = join(base, part);
    if (create) await mkdir(base).catch(e => { if (e.code !== 'EEXIST') throw e; });
    if (!(await lstat(base)).isDirectory() || existsSync(join(base, '.git'))) throw new Error('directory changed');
  }
  if (await realpath(base) !== base) throw new Error('directory moved');
  return join(cwd, path);
}

async function image(path: string): Promise<Image> {
  const st = await lstat(path);
  if (!st.isFile() || st.size > maxFile || st.nlink !== 1 || (st.mode & 0o7000)) throw new Error('unsupported file');
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const check = await file.stat();
    if (!check.isFile() || check.dev !== st.dev || check.ino !== st.ino || check.size !== st.size) throw new Error('file moved');
    const bytes = Buffer.alloc(st.size + 1);
    const { bytesRead } = await file.read(bytes, 0, bytes.length, 0);
    if (bytesRead !== st.size || st.ctimeMs !== (await file.stat()).ctimeMs) throw new Error('file changed');
    return { mode: st.mode & 0o777, body: bytes.subarray(0, bytesRead).toString('base64') };
  } finally { await file.close(); }
}

async function disk(cwd: string, path: string): Promise<Image | undefined> {
  try { return await image(await checkedParent(cwd, path)); }
  catch (err) { return missing(err) ? null : undefined; }
}

async function status(cwd: string) {
  const [ref, raw] = await Promise.all([
    git(cwd, 'rev-parse', '--show-prefix', '--revs-only', 'HEAD'),
    git(cwd, 'status', '--porcelain=v1', '-z', '--untracked-files=all', '--no-renames', '--ignore-submodules=all', '--', '.'),
  ]);
  const [base = '', head = ''] = ref.toString().split('\n');
  if (head && !/^[0-9a-f]{40,64}$/.test(head)) throw new Error('invalid repository revision');
  const paths = raw.toString().split('\0').filter(Boolean).map(row => {
    const full = row.slice(3);
    if (!full.startsWith(base)) throw new Error('invalid repository prefix');
    return full.slice(base.length);
  });
  return { prefix: base, head, paths };
}

async function batch<T>(paths: string[], visit: (path: string) => Promise<T>): Promise<T[]> {
  const result: T[] = [];
  for (let i = 0; i < paths.length; i += 6) result.push(...await Promise.all(paths.slice(i, i + 6).map(visit)));
  return result;
}

async function baseline(cwd: string): Promise<Baseline> {
  const [{ head, prefix, paths }, ignore, tracked] = await Promise.all([
    status(cwd),
    git(cwd, 'ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z', '--', '.'),
    git(cwd, 'ls-files', '-v', '-z', '--', '.'),
  ]);
  // Excluded files may later appear as added (force-add or edits to .gitignore).
  // Likewise skip-worktree and assume-unchanged entries can hide local modifications.
  const protectedPaths = new Set(ignore.toString().split('\0').filter(Boolean));
  const modes = new Map<string, number>();
  const files: string[] = [];
  for (const row of tracked.toString().split('\0')) {
    if (!row) continue;
    if (!row.startsWith('H ')) protectedPaths.add(row.slice(2));
    else if (valid(row.slice(2))) files.push(row.slice(2));
  }
  if (files.length) {
    const attrs = await runGit(cwd, ['check-attr', '-z', '--stdin', 'filter', 'working-tree-encoding', 'ident', 'eol'],
      files.join('\0') + '\0');
    const parts = attrs.toString().split('\0');
    for (let i = 0; i + 2 < parts.length; i += 3) {
      if (!['unspecified', 'unset', 'lf'].includes(parts[i + 2]!)) protectedPaths.add(parts[i]!);
    }
    // The Git index does not preserve private rwx permissions. Bound the stat pass on large checkouts.
    const until = Date.now() + 65;
    for (let i = 0; i < files.length && Date.now() < until; i += 64) {
      await Promise.all(files.slice(i, i + 64).map(async path => {
        const st = await lstat(join(cwd, path)).catch(() => undefined);
        if (st?.isFile() && st.nlink === 1 && !(st.mode & 0o7000)) modes.set(path, st.mode & 0o777);
        else protectedPaths.add(path);
      }));
    }
  }
  if (paths.length > maxPaths) throw new Error('working tree too large');
  const dirty = new Map<string, Image | undefined>();
  let size = 0, skipped = 0;
  await batch(paths, async path => {
    const data = valid(path) && size < maxBytes ? await disk(cwd, path) : undefined;
    size += data?.body.length ?? 0;
    const saved = size <= maxBytes ? data : undefined;
    dirty.set(path, saved);
    if (saved === undefined) skipped++;
  });
  return { head, prefix, dirty, skipped, protectedPaths, modes };
}

// Only paths clean at the start use the commit. Preserve staged and unstaged work byte for byte.
// A Git filter, LFS pointer or an EOL conversion is not a worktree image.
async function cleanFiles(cwd: string, head: string, paths: string[]) {
  const blobs = new Map<string, { mode: number; oid: string } | undefined>();
  if (!head || !paths.length) return blobs;
  const [entries, attrs, crlf] = await Promise.all([
    git(cwd, 'ls-tree', '-z', head, '--', ...paths),
    git(cwd, 'check-attr', '-z', 'filter', 'working-tree-encoding', 'ident', 'eol', '--', ...paths),
    git(cwd, 'config', '--get', 'core.autocrlf').then(b => b.toString().trim(), () => ''),
  ]);
  for (const row of entries.toString().split('\0').filter(Boolean)) {
    const [meta, path] = row.split('\t');
    const [mode, type, oid] = meta!.split(' ');
    if (path) blobs.set(path, type === 'blob' && (mode === '100644' || mode === '100755') && oid && crlf !== 'true'
      ? { mode: mode === '100755' ? 0o755 : 0o644, oid } : undefined);
  }
  const parts = attrs.toString().split('\0');
  for (let i = 0; i + 2 < parts.length; i += 3) {
    if (!['unspecified', 'unset', 'lf'].includes(parts[i + 2]!) && blobs.has(parts[i]!)) blobs.set(parts[i]!, undefined);
  }
  return blobs;
}

async function delta({ cwd, start, overlap }: Recording): Promise<Point> {
  const end = await status(cwd);
  if (start.prefix !== end.prefix) throw new Error('workspace moved');
  const names = new Set([...start.dirty.keys(), ...end.paths]);
  if (start.head !== end.head) {
    const diff = start.head && end.head
      ? await git(cwd, 'diff', '--relative', '--no-renames', '--no-ext-diff', '--name-only', '-z', start.head, end.head, '--', '.')
      : await git(cwd, 'ls-tree', '-r', '--name-only', '-z', start.head || end.head, '--', '.');
    for (const p of diff.toString().split('\0')) if (p) names.add(p);
  }
  let skipped = start.skipped, size = 0;
  const paths = [...names].filter(path => {
    if (start.dirty.has(path) && start.dirty.get(path) === undefined) return false;
    let excluded = start.protectedPaths.has(path);
    for (let i = path.indexOf('/'); i !== -1; i = path.indexOf('/', i + 1)) {
      if (start.protectedPaths.has(path.slice(0, i + 1))) excluded = true;
    }
    if (valid(path) && (!excluded || start.dirty.has(path))) return true;
    skipped++;
    return false;
  });
  if (paths.length > maxPaths) throw new Error('change too large');
  const refs = await cleanFiles(cwd, start.head, paths.filter(path => !start.dirty.has(path)));
  const changes: Change[] = [];
  await batch(paths, async path => {
    let before = start.dirty.get(path);
    if (!start.dirty.has(path)) {
      const entry = refs.get(path);
      if (!refs.has(path)) before = null;
      else if (entry && size < maxBytes) {
        const body = await git(cwd, 'cat-file', 'blob', entry.oid).catch(() => undefined);
        if (body) before = { mode: entry.mode, body: body.toString('base64') };
      }
    }
    const after = size < maxBytes ? await disk(cwd, path) : undefined;
    if (after === undefined || before === undefined) { skipped++; return; }
    if (before && !start.dirty.has(path)) {
      // Git remembers the executable bit, not private read/write permissions. Never broaden access.
      before.mode = start.modes.get(path) ?? (before.mode === 0o755 ? 0o700 : 0o600);
    }
    if (same(before, after)) return;
    size += (before?.body.length ?? 0) + (after?.body.length ?? 0);
    if (size > maxBytes) { skipped++; return; }
    changes.push({ path, before, after, ...(overlap ? { conflict: 'overlap' as const } : {}) });
  });
  return { skipped, changes: changes.sort((a, b) => a.path.localeCompare(b.path)) };
}

// Stage next to the file so publication is atomic and never replaces a newly created name.
// Check the displaced inode again. A racing writer keeps its bytes even when rollback cannot
// reclaim the name. Its original then remains in the private staging directory.
async function swap(cwd: string, path: string, from: Image, to: Image, salt: string): Promise<void> {
  if (!same(await disk(cwd, path), from)) throw new Error('file changed');
  const target = await checkedParent(cwd, path, to !== null);
  const dir = stage(target, salt);
  await mkdir(dir, { mode: 0o700 });
  const saved = join(dir, 'original'), next = join(dir, 'replacement');
  let displaced = false;
  try {
    if (to) {
      const file = await open(next, 'wx', 0o600);
      try {
        await file.writeFile(Buffer.from(to.body, 'base64'));
        await file.chmod(to.mode & 0o777);
        await file.sync();
      } finally { await file.close(); }
    }
    await checkedParent(cwd, path);
    if (from) {
      await rename(target, saved);
      displaced = true;
      if (!same(await image(saved), from)) throw new Error('file changed');
    }
    if (to) await link(next, target);
    displaced = false;
    if (from) await unlink(saved).catch(() => {});
  } finally {
    if (displaced) {
      try {
        await checkedParent(cwd, path);
        await link(saved, target);
        await unlink(saved);
      } catch { /* Preserve the displaced file if its original path was concurrently claimed. */ }
    }
    if (to) await unlink(next).catch(() => {});
    await rmdir(dir).catch(() => {});
  }
}

function describe(change: Change): CheckpointFile {
  const { path, before, after, conflict } = change;
  return { path, kind: !before ? 'added' : !after ? 'deleted' : 'modified', ...(conflict ? { conflict } : {}) };
}


// The small progress file is replaced before moving a name, then again after publishing it.
// This is separate from the immutable images, so a 100-file change does not rewrite 100 backups.
type Progress = { restored: string[]; moving?: { path: string; undo: boolean } };
const stage = (target: string, salt: string) => join(dirname(target), '.aio-restore-' + digest([salt, target]));

// Resolve the one possibly interrupted file. Only touch our own staging names. An empty destination
// and an intact original means publication never finished: put the exact original inode back.
async function recover(cwd: string, receipt: Receipt, progress: Progress): Promise<void> {
  const move = progress.moving;
  if (!move) return;
  const c = receipt.changes.find(x => x.path === move.path);
  if (!c) throw new Error('invalid recovery record');
  const target = await checkedParent(cwd, c.path, true);
  const dir = stage(target, receipt.salt);
  const saved = join(dir, 'original'), next = join(dir, 'replacement');
  const from = move.undo ? c.before : c.after, to = move.undo ? c.after : c.before;
  const st = await lstat(dir).catch(e => { if (!missing(e)) throw e; });
  if (st) {
    if (!st.isDirectory() || (st.mode & 0o077) || await realpath(dir) !== dir) throw new Error('staging directory changed');
    const original = await lstat(saved).catch(e => { if (!missing(e)) throw e; });
    let current = await lstat(target).catch(e => { if (!missing(e)) throw e; });
    const replacement = await lstat(next).catch(e => { if (!missing(e)) throw e; });
    const linked = (a: typeof original, b: typeof original) => a && b && a.dev === b.dev && a.ino === b.ino;
    if (original) {
      if (!current) {
        if (!same(await image(saved), from)) throw new Error('displaced file changed');
        await link(saved, target);
        current = await lstat(target);
      }
      if (!linked(current, original) && (!linked(current, replacement) || !same(await image(saved), from))) {
        throw new Error('workspace changed during recovery');
      }
      await unlink(saved);
    }
    if (replacement) await unlink(next);
    await rmdir(dir);
  }
  const current = await disk(cwd, c.path);
  if (same(current, to)) {
    progress.restored = progress.restored.filter(p => p !== c.path);
    if (!move.undo) progress.restored.push(c.path);
  } else if (!same(current, from)) throw new Error('workspace changed during recovery');
  delete progress.moving;
}

async function apply(cwd: string, receipt: Receipt, journal: string, undo: boolean): Promise<SessionCheckpointAnswer> {
  const progress: Progress = existsSync(journal) ? JSON.parse(readPrivateFile(journal)) : { restored: receipt.result?.applied ?? [] };
  const save = () => writePrivateFile(journal, JSON.stringify(progress));
  if (progress.moving) { await recover(cwd, receipt, progress); save(); }

  const move = async (c: Change, reverse: boolean) => {
    progress.moving = { path: c.path, undo: reverse };
    save();
    await swap(cwd, c.path, reverse ? c.before : c.after, reverse ? c.after : c.before, receipt.salt);
    progress.restored = progress.restored.filter(p => p !== c.path);
    if (!reverse) progress.restored.push(c.path);
    delete progress.moving;
    save();
  };
  const attempted = undo ? (receipt.result?.applied ?? [...progress.restored]) : [];
  const targets = undo ? receipt.changes.filter(c => attempted.includes(c.path)) : receipt.changes;
  const files: CheckpointFile[] = [];
  for (const c of targets) {
    const file = describe(c);
    files.push(file);
    if (undo !== progress.restored.includes(c.path)) continue;
    if (!same(await disk(cwd, c.path), undo ? c.before : c.after)) file.conflict = 'changed';
    else {
      try { await move(c, undo); }
      catch {
        if (progress.moving) {
          if (existsSync(stage(join(cwd, c.path), receipt.salt))) await recover(cwd, receipt, progress);
          else delete progress.moving;
          save();
        }
        file.conflict = 'failed';
      }
    }
    if (!file.conflict || undo) continue;
    for (const prior of [...receipt.changes].reverse()) {
      if (!progress.restored.includes(prior.path)) continue;
      try { await move(prior, true); }
      catch { if (progress.moving) throw new Error('recovery required'); }
    }
    break;
  }
  const applied = undo ? attempted.filter(p => !progress.restored.includes(p)) : [...progress.restored];
  return { captured: 0, missing: 0, skipped: 0, applied, files };
}

function scopeDir(base: string, name: string): string {
  const path = join(base, name);
  ensurePrivateDir(path);
  if (!lstatSync(path).isDirectory()) throw new Error('invalid checkpoint directory');
  return path;
}

const active = new Set<Recording>();
const related = (a: string, b: string) => a === b || a.startsWith(b + sep) || b.startsWith(a + sep);
const chains = new Map<string, Promise<unknown>>();
function serial<T>(key: string, f: () => Promise<T>): Promise<T> {
  const previous = Promise.allSettled([...chains].filter(([cwd]) => related(cwd, key)).map(([, chain]) => chain));
  const current = previous.then(f, f);
  chains.set(key, current);
  const done = () => { if (chains.get(key) === current) chains.delete(key); };
  void current.then(done, done);
  return current;
}

function root(cwd: string): string {
  const full = cwd === '~' || cwd.startsWith('~/') ? join(homedir(), cwd.slice(1)) : cwd;
  if (resolve(full) !== full.replace(/\/+$/, '')) throw new Error('absolute workspace required');
  return realpathSync(full);
}

/** One instance per host. The same machine can have both a local daemon and a loopback executor. */
export class WorkspaceCheckpoints {
  private readonly namespace: string;
  private readonly pending = new Map<string, Recording>();
  private nextSweep = 0;

  constructor(private readonly state: string, host: string) {
    this.namespace = hash(host);
  }

  private dir(): string {
    return scopeDir(scopeDir(this.state, 'turn-checkpoints'), this.namespace);
  }

  private sweep(dir: string): void {
    if (Date.now() < this.nextSweep) return;
    this.nextSweep = Date.now() + 60 * 1000;
    const files = readdirSync(dir).filter(file => /^(?:point|receipt|recent|progress)-[0-9a-f]{64}$/.test(file))
      .map(file => ({ file, path: join(dir, file), st: lstatSync(join(dir, file)) }))
      .sort((x, y) => y.st.mtimeMs - x.st.mtimeMs);
    let total = 0;
    for (const { file, path, st } of files) {
      total += st.size;
      const age = Date.now() - st.mtimeMs;
      if (age > 14 * 86400_000 || (total > 256 * MiB && file.startsWith('point-'))) rmSync(path, { force: true });
    }
  }

  async begin(rawCwd: string, turn: string): Promise<void> {
    try {
      const cwd = root(rawCwd);
      const state = realpathSync(this.state);
      if (state === cwd || state.startsWith(cwd + sep)) return;
      await serial(cwd, async () => {
        const start = await baseline(cwd);
        const point = { cwd, start, overlap: false };
        for (const other of active) if (related(other.cwd, cwd)) other.overlap = point.overlap = true;
        active.add(point);
        this.pending.set(turn, point);
      });
    } catch { /* A missing, slow or non-Git workspace must never reject a prompt. */ }
  }

  finish(turn: string, discard = false): Promise<void> {
    const point = this.pending.get(turn);
    if (!point) return Promise.resolve();
    this.pending.delete(turn);
    const { cwd } = point;
    return serial(cwd, async () => {
      try {
        if (discard) return;
        const changes = await delta(point);
        const dir = this.dir();
        writePrivateFile(join(dir, 'point-' + digest([cwd, turn])), JSON.stringify(changes));
        this.sweep(dir);
      } catch { /* Report a missing checkpoint on demand. */ }
      finally { active.delete(point); }
    });
  }

  async query(rawCwd: string, q: CheckpointAction): Promise<SessionCheckpointAnswer> {
    if (!Array.isArray(q.turns) || !q.turns.length || q.turns.length > 256 ||
        q.turns.some(turn => !turn || typeof turn !== 'string' || turn.length > 256)) throw new Error('invalid checkpoint scope');
    const cwd = root(rawCwd);
    return serial(cwd, async () => {
      const dir = this.dir();
      const busy = [...active].some(recording => related(recording.cwd, cwd));
      if (busy && q.action !== 'preview') return { files: [], captured: 0, missing: 0, skipped: 0, busy: true };
      const receiptPath = (id: string) => join(dir, 'receipt-' + digest([cwd, q.turns[0], id]));
      const progress = (id: string) => join(dir, 'progress-' + digest([cwd, q.turns[0], id]));
      const recent = join(dir, 'recent-' + digest([cwd, q.turns[0]]));
      if (q.action === 'undo') {
        if (!q.undoId || !/^[a-f0-9]{64}$/.test(q.undoId)) throw new Error('invalid undo');
        const file = receiptPath(q.undoId);
        const receipt: Receipt = JSON.parse(readPrivateFile(file));
        if (receipt.undo) return receipt.undo;
        const answer = await apply(cwd, receipt, progress(q.undoId), true);
        const failed = answer.files.some(f => f.conflict);
        if (!failed) {
          receipt.undo = answer;
          writePrivateFile(file, JSON.stringify(receipt));
          if (existsSync(recent) && readPrivateFile(recent) === q.undoId) rmSync(recent, { force: true });
        } else answer.undoId = q.undoId;
        return answer;
      }
      const restore = q.action === 'restore';
      if (!restore && q.action !== 'preview') throw new Error('invalid action');
      const id = digest([q.turns[0], q.opId]);
      const file = receiptPath(id);
      if (restore) {
        if (!q.opId || typeof q.opId !== 'string' || q.opId.length > 256 || !Array.isArray(q.files) ||
            !q.files.length || q.files.length > maxPaths || !q.preview) throw new Error('missing selection');
        if (existsSync(file)) {
          const receipt: Receipt = JSON.parse(readPrivateFile(file));
          if (receipt.preview !== q.preview || digest(receipt.changes.map(c => c.path)) !== digest(q.files)) throw new Error('operation changed');
          if (receipt.result) return receipt.result;
          const retried = await apply(cwd, receipt, progress(id), false);
          receipt.result = { ...retried, ...(retried.applied?.length ? { undoId: id } : {}) };
          writePrivateFile(file, JSON.stringify(receipt));
          return receipt.result;
        }
      }

      let captured = 0, skipped = 0, size = 0;
      const merged = new Map<string, Change>();
      for (const turn of q.turns) {
        const path = join(dir, 'point-' + digest([cwd, turn]));
        if (!existsSync(path)) continue;
        const point: Point = JSON.parse(readPrivateFile(path));
        captured++;
        skipped += point.skipped;
        for (const change of point.changes) {
          const previous = merged.get(change.path);
          if (previous) {
            if (!same(previous.after, change.before)) previous.conflict = 'changed';
            previous.conflict ??= change.conflict;
            previous.after = change.after;
          } else {
            size += (change.before?.body.length ?? 0) + (change.after?.body.length ?? 0);
            if (merged.size >= maxPaths || size > 2 * maxBytes) { skipped++; continue; }
            merged.set(change.path, change);
          }
        }
      }
      const changes = [...merged.values()].filter(c => !same(c.before, c.after));
      await batch(changes.map(c => c.path), async path => {
        const change = merged.get(path)!;
        const current = await disk(cwd, path);
        if (!same(current, change.after)) change.conflict ??= current === undefined ? 'unsupported' : 'changed';
      });
      const preview = digest([cwd, q.turns, changes]);
      const answer: SessionCheckpointAnswer = { captured, missing: q.turns.length - captured, skipped, files: changes.map(describe), preview, ...(busy ? { busy: true } : {}) };
      if (!restore) {
        if (existsSync(recent)) {
          const undoId = readPrivateFile(recent);
          const last = receiptPath(undoId);
          if (existsSync(last)) {
            const prior: Receipt = JSON.parse(readPrivateFile(last));
            if (!prior.undo && (!prior.result || prior.result.applied?.length)) answer.undoId = undoId;
          }
        }
        return answer;
      }
      const chosen = q.files!.map(path => merged.get(path));
      if (q.preview !== preview || new Set(chosen).size !== chosen.length ||
          chosen.some(c => !c || c.conflict || !changes.includes(c))) return { ...answer, stale: true };
      const receipt: Receipt = { salt: randomUUID(), preview, changes: chosen as Change[] };
      // Journal both images before the first mutation. Even a process exit leaves an undo handle.
      writePrivateFile(file, JSON.stringify(receipt));
      writePrivateFile(recent, id);
      const applied = await apply(cwd, receipt, progress(id), false);
      receipt.result = { ...answer, ...applied, captured, missing: answer.missing, skipped, ...(applied.applied?.length ? { undoId: id } : {}) };
      writePrivateFile(file, JSON.stringify(receipt));
      return receipt.result;
    });
  }
}
