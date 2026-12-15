import { randomBytes } from 'node:crypto';
import {
  closeSync,
  constants as fsConstants,
  fchmodSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { prepareSkillBase } from './skill-install.js';
import { SKILL_SET_LIMITS, skillFileSha256, type SkillSetSkill } from './skill-set.js';
import type { ExecSkillSetReport, ExecSkillSetTarget } from './exec-wire.js';

/*
 * Installing a host's skill set on a machine (feature `skills`). Each skill goes, as a folder, into
 * every skills folder given (`bases`: those the aio skill goes into). The install record
 * (`recordFile`, the executor's own) says, per skill folder this machine's executor wrote, which
 * host's set it is from (`owner`) and the hash of each file it wrote. From it:
 * - a folder of that name it did not write (by hand, another tool, another host's set): `conflict`, never touched;
 * - one it wrote and nobody edited: brought to the set's content (`updated`), or deleted once the skill left the set (`removed`);
 * - one it wrote and someone edited since: `modified`, left as is (also when the skill left the set).
 * A folder is replaced whole: written beside it under a hidden name, then renamed into place.
 */

export type SkillSetTargetState = 'installed' | 'updated' | 'unchanged' | 'removed' | 'conflict' | 'modified' | 'unsafe' | 'failed';

export interface SkillSetTargetResult {
  skill: string;
  path: string;
  state: SkillSetTargetState;
  note?: string;
}

export interface SkillSetInstallOptions {
  /** Whose set this is (the host's id): a folder another owner's set wrote is a conflict. */
  owner: string;
  skills: readonly SkillSetSkill[];
  /** The skills folders to install into (the aio skill's targets). */
  bases: readonly string[];
  /** The install record (JSON; written atomically, mode 600). */
  recordFile: string;
}

interface RecordEntry {
  owner: string;
  skill: string;
  /** Relative path -> sha256 of what was written. */
  files: Record<string, string>;
}

type Records = Record<string, RecordEntry>;

/** Names a desktop puts in a folder by itself; never part of a skill, never a sign of an edit. */
const IGNORED_NAMES = new Set(['.DS_Store']);

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

function readRecords(file: string): Records {
  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return {};
    throw e;
  }
  const parsed: unknown = JSON.parse(raw);
  const out: Records = {};
  const entries = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as { entries?: unknown }).entries : undefined;
  if (!entries || typeof entries !== 'object' || Array.isArray(entries)) return out;
  for (const [k, v] of Object.entries(entries as Record<string, unknown>)) {
    const e = v as Partial<RecordEntry> | null;
    if (!e || typeof e.owner !== 'string' || typeof e.skill !== 'string' || !e.files || typeof e.files !== 'object') continue;
    const files: Record<string, string> = {};
    for (const [p, h] of Object.entries(e.files)) if (typeof h === 'string') files[p] = h;
    out[k] = { owner: e.owner, skill: e.skill, files };
  }
  return out;
}

function writeRecords(file: string, records: Records): void {
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify({ v: 1, entries: records }, null, 2) + '\n', { mode: 0o600 });
    renameSync(tmp, file);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

type Tree = { files: Record<string, string> } | { problem: string };

/** What a skill folder holds: each file's relative path and hash; a link, another kind of file or too many: `problem`. */
function readTree(dir: string): Tree {
  const files: Record<string, string> = {};
  let n = 0;
  const max = SKILL_SET_LIMITS.maxFilesPerSkill * 4;
  const walk = (abs: string, rel: string, depth: number): string | undefined => {
    if (depth > SKILL_SET_LIMITS.maxDepth) return 'deeper than a skill of the set';
    for (const name of readdirSync(abs)) {
      if (IGNORED_NAMES.has(name)) continue;
      const p = join(abs, name);
      const r = rel ? `${rel}/${name}` : name;
      const st = lstatSync(p);
      if (st.isSymbolicLink()) return `it has a link (${r})`;
      if (st.isDirectory()) {
        const w = walk(p, r, depth + 1);
        if (w) return w;
        continue;
      }
      if (!st.isFile()) return `it has something that is not a file (${r})`;
      if (++n > max) return 'it has more files than a skill of the set';
      if (st.size > SKILL_SET_LIMITS.maxFileBytes) {
        files[r] = 'too-large';
        continue;
      }
      files[r] = skillFileSha256(readFileSync(p, 'utf8'));
    }
    return undefined;
  };
  const problem = walk(dir, '', 0);
  return problem ? { problem } : { files };
}

function sameFiles(a: Record<string, string>, b: Record<string, string>): boolean {
  const ka = Object.keys(a);
  return ka.length === Object.keys(b).length && ka.every((k) => b[k] === a[k]);
}

const wantFiles = (s: SkillSetSkill): Record<string, string> => Object.fromEntries(s.files.map((f) => [f.path, skillFileSha256(f.text)]));

/** A real folder of this user's, not writable by others: else why not. */
function ownDirProblem(dir: string): string | undefined {
  const st = lstatSync(dir);
  if (st.isSymbolicLink()) return 'it is a link';
  if (!st.isDirectory()) return 'it is not a folder';
  const uid = process.getuid?.();
  if (uid !== undefined && st.uid !== uid) return 'not ours';
  if ((st.mode & 0o022) !== 0) return `unsafe dir (mode ${(st.mode & 0o777).toString(8)})`;
  return undefined;
}

/** Write `skill` as `base/<name>`, replacing a folder there whole (written beside it, then renamed in). */
function writeSkillDir(base: string, skill: SkillSetSkill, replace: boolean): void {
  const dir = join(base, skill.name);
  const tag = `${process.pid}-${randomBytes(6).toString('hex')}`;
  const tmp = join(base, `.${skill.name}.aio-new-${tag}`);
  mkdirSync(tmp, { mode: 0o755 });
  try {
    for (const f of skill.files) {
      const p = join(tmp, ...f.path.split('/'));
      mkdirSync(dirname(p), { recursive: true, mode: 0o755 });
      const fd = openSync(p, fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0), 0o644);
      try {
        writeFileSync(fd, f.text, 'utf8');
        fchmodSync(fd, 0o644);
      } finally {
        closeSync(fd);
      }
    }
    if (!replace) {
      renameSync(tmp, dir);
      return;
    }
    const old = join(base, `.${skill.name}.aio-old-${tag}`);
    renameSync(dir, old);
    try {
      renameSync(tmp, dir);
    } catch (e) {
      renameSync(old, dir);
      throw e;
    }
    rmSync(old, { recursive: true, force: true });
  } catch (e) {
    rmSync(tmp, { recursive: true, force: true });
    throw e;
  }
}

type Lstat = 'missing' | 'present';
function presence(p: string): Lstat {
  try {
    lstatSync(p);
    return 'present';
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return 'missing';
    throw e;
  }
}

/**
 * Install `skills` (the whole set of `owner`) into every base: each skill put in place or kept
 * current, each skill of `owner`'s that left the set removed, a folder not written here for
 * `owner` never touched. One place failing is that place's `failed`; the others are still done.
 * Throws only when the install record cannot be read or written.
 */
export function installSkillSet(o: SkillSetInstallOptions): SkillSetTargetResult[] {
  const records = readRecords(o.recordFile);
  const want = new Map(o.skills.map((s) => [s.name, s]));
  const listed = [...new Set(o.bases.map((b) => resolve(b)))];
  // A place this owner's set was written to before is kept current (and emptied) even when it is not listed now.
  const recorded = Object.entries(records)
    .filter(([, e]) => e.owner === o.owner)
    .map(([k]) => dirname(k));
  const bases = [...new Set([...listed, ...recorded])];
  const out: SkillSetTargetResult[] = [];
  const attempt = (skill: string, path: string, op: () => SkillSetTargetResult): void => {
    try {
      out.push(op());
    } catch (e) {
      out.push({ skill, path, state: 'failed', note: messageOf(e) });
    }
  };

  for (const base of bases) {
    const isListed = listed.includes(base);
    // Removals first: a skill renamed only in case takes its old folder's place on a Mac's disk.
    for (const [dir, e] of Object.entries(records)) {
      if (dirname(dir) !== base || e.owner !== o.owner || want.has(e.skill)) continue;
      attempt(e.skill, dir, () => {
        if (presence(dir) === 'missing') {
          delete records[dir];
          return { skill: e.skill, path: dir, state: 'removed', note: 'it was gone already' };
        }
        const bad = ownDirProblem(dir);
        if (bad) return { skill: e.skill, path: dir, state: 'unsafe', note: `left the set; ${bad}: left as is` };
        const tree = readTree(dir);
        if ('problem' in tree || !sameFiles(tree.files, e.files)) {
          return { skill: e.skill, path: dir, state: 'modified', note: `left the set, but edited since it was installed${'problem' in tree ? ` (${tree.problem})` : ''}: left as is` };
        }
        rmSync(dir, { recursive: true, force: true });
        delete records[dir];
        return { skill: e.skill, path: dir, state: 'removed' };
      });
    }
    let baseProblem: string | undefined;
    let baseChecked = false;
    for (const skill of want.values()) {
      const dir = join(base, skill.name);
      const rec = records[dir];
      if (!isListed && rec?.owner !== o.owner) continue;
      attempt(skill.name, dir, () => {
        if (!baseChecked) {
          baseChecked = true;
          baseProblem = prepareSkillBase(base);
        }
        if (baseProblem) return { skill: skill.name, path: dir, state: 'unsafe', note: baseProblem };
        const files = wantFiles(skill);
        if (presence(dir) === 'missing') {
          if (rec && rec.owner !== o.owner) delete records[dir];
          writeSkillDir(base, skill, false);
          records[dir] = { owner: o.owner, skill: skill.name, files };
          return { skill: skill.name, path: dir, state: 'installed' };
        }
        if (!rec) return { skill: skill.name, path: dir, state: 'conflict', note: 'a skill of that name agents-io did not install is there: left as is' };
        if (rec.owner !== o.owner) return { skill: skill.name, path: dir, state: 'conflict', note: `another host's skill set (${rec.owner}) installed that name: left as is` };
        const bad = ownDirProblem(dir);
        if (bad) return { skill: skill.name, path: dir, state: 'unsafe', note: `${bad}: left as is` };
        const tree = readTree(dir);
        if (!('problem' in tree) && sameFiles(tree.files, files)) {
          records[dir] = { owner: o.owner, skill: skill.name, files };
          return { skill: skill.name, path: dir, state: 'unchanged' };
        }
        if ('problem' in tree || !sameFiles(tree.files, rec.files)) {
          return { skill: skill.name, path: dir, state: 'modified', note: `edited since it was installed${'problem' in tree ? ` (${tree.problem})` : ''}: left as is` };
        }
        writeSkillDir(base, skill, true);
        records[dir] = { owner: o.owner, skill: skill.name, files };
        return { skill: skill.name, path: dir, state: 'updated' };
      });
    }
  }
  writeRecords(o.recordFile, records);
  // A whole-folder update can replace the directory after an alias was visited.
  // Compare only this run's results after all writes, keeping a single install record.
  const conflicts = out.filter((t) => t.state === 'conflict' && !records[t.path]);
  if (conflicts.length) {
    const installed = new Map<string, string>();
    for (const t of out) {
      if (t.state !== 'installed' && t.state !== 'updated' && t.state !== 'unchanged') continue;
      if (records[t.path]?.owner !== o.owner) continue;
      const dir = safePhysicalDir(t.path);
      if (dir) installed.set(dir, t.skill);
    }
    for (const t of conflicts) {
      const dir = safePhysicalDir(t.path);
      if (dir && installed.get(dir) === t.skill) {
        t.state = 'unchanged';
        delete t.note;
      }
    }
  }
  return out;
}

// Both bases passed preparation. Never follow a link at the skill itself.
function safePhysicalDir(path: string): string | undefined {
  try {
    if (!ownDirProblem(path)) return realpathSync.native(path);
  } catch {
    // Keep the refusal if folder identity is uncertain.
  }
  return undefined;
}

const LEFT: ReadonlySet<string> = new Set(['conflict', 'modified', 'unsafe', 'failed']);

const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

/**
 * The report of an install (`ExecSkillSetReport`): `ok` when every place took every skill,
 * `refused` when some were left (`conflict`, `modified`, `unsafe`), `failed` on `error` or a place
 * that failed; the places left first, cut to the wire's bounds.
 */
export function skillSetReport(o: { version?: string; at?: number; targets?: readonly SkillSetTargetResult[]; error?: string; home?: string }): ExecSkillSetReport {
  const L = SKILL_SET_LIMITS;
  const targets = o.targets ?? [];
  const counts: Record<string, number> = {};
  for (const t of targets) counts[t.state] = (counts[t.state] ?? 0) + 1;
  const state = o.error !== undefined || counts.failed ? 'failed' : targets.some((t) => LEFT.has(t.state)) ? 'refused' : 'ok';
  const ordered = [...targets.filter((t) => LEFT.has(t.state)), ...targets.filter((t) => !LEFT.has(t.state))];
  const wire: ExecSkillSetTarget[] = ordered.slice(0, L.maxReportTargets).map((t) => ({
    skill: cut(t.skill, L.nameChars),
    path: cut(t.path, L.pathReportChars),
    state: t.state,
    ...(t.note !== undefined ? { note: cut(t.note, L.noteChars) } : {}),
  }));
  return {
    ...(o.version !== undefined ? { version: o.version } : {}),
    at: o.at ?? Date.now(),
    state,
    counts,
    targets: wire,
    ...(o.error !== undefined ? { error: cut(o.error, L.noteChars) } : {}),
    ...(o.home !== undefined ? { home: cut(o.home, L.pathReportChars) } : {}),
  };
}

/** A report in one line: `<version> ok: 3 installed, 1 unchanged` / `… refused: 1 conflict (…)`. */
export function formatSkillSetReport(r: ExecSkillSetReport): string {
  const counts = Object.entries(r.counts)
    .filter(([, n]) => n > 0)
    .map(([s, n]) => `${n} ${s}`)
    .join(', ');
  return `${r.state}${counts ? `: ${counts}` : ''}${r.error ? ` (${r.error})` : ''}`;
}
