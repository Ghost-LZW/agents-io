import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync as fsExistsSync,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  type Stats,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, isAbsolute, join, parse, resolve } from 'node:path';
import type { HarnessModule, SkillDirSpec } from './harness-module.js';
import { AIO_SKILL_NAME, AIO_SKILL_OLD_NAMES, AIO_SKILL_SHA256, AIO_SKILL_TEXT } from './aio-skill.js';

/**
 * `removed`: only for a copy under an old name (`AIO_SKILL_OLD_NAMES`) that install replaced.
 * `failed`: writing there failed (the reason in `note`); the other targets are still done.
 */
export type SkillInstallState = 'installed' | 'updated' | 'unchanged' | 'removed' | 'modified' | 'unsafe' | 'failed';
export type SkillStatusState = 'current' | 'outdated' | 'modified' | 'absent' | 'unsafe';
export type SkillRemoveState = 'removed' | 'absent' | 'modified' | 'unsafe';

export interface SkillTargetResult<S extends string = string> {
  path: string;
  state: S;
  note?: string;
}

/**
 * Where the install record (`skills.json`: the hash of each copy agents-io wrote) is kept, given only
 * when it is not the first place asked for: `path` the place used (absent: none could be used, the
 * copies are still installed), `unusable` the places before it, each with why.
 */
export interface SkillRecordInfo {
  path?: string;
  unusable: { path: string; problem: string }[];
}

export interface SkillOpResult<S extends string = string> {
  targets: SkillTargetResult<S>[];
  record?: SkillRecordInfo;
}

export interface CollectedSkillDirSpec extends SkillDirSpec {
  readonly kind?: string;
  readonly instanceDirs?: readonly string[];
}

export interface ResolveSkillTargetsOptions {
  home?: string;
  env?: Readonly<Record<string, string | undefined>>;
  specs?: readonly CollectedSkillDirSpec[];
  instanceDirs?: readonly string[] | Readonly<Record<string, readonly string[]>>;
  extraDirs?: readonly string[];
  includeDefaultTargets?: boolean;
  existsSync?: (path: string) => boolean;
}

export interface SkillOpOptions extends ResolveSkillTargetsOptions {
  /** The one place of the install record (no other is tried). */
  stateFile?: string;
  /**
   * The places of the install record, in order of preference: records are read from each that can
   * be read (the first wins for a path) and written to the first that can be written. Default
   * `defaultSkillStatePaths` (or `[stateFile]`).
   */
  stateFiles?: readonly string[];
}

export class SkillStateError extends Error {
  override name = 'SkillStateError';
}

function expandHome(p: string, home: string): string {
  if (p === '~') return home;
  if (p.startsWith('~/') || p.startsWith('~\\')) return join(home, p.slice(2));
  return p;
}

function errnoCode(err: unknown): string | undefined {
  return typeof err === 'object' && err !== null && 'code' in err ? String((err as { code?: unknown }).code) : undefined;
}

function realpathSafe(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

function isExemptRoot(dir: string): boolean {
  const r = resolve(dir);
  if (r === parse(r).root) return true;
  if (r === '/tmp' || r === '/private/tmp') return true;
  const sysTmp = resolve(tmpdir());
  const realTmp = realpathSafe(sysTmp);
  return r === sysTmp || r === realTmp;
}

function resolveHome(home?: string, env?: Readonly<Record<string, string | undefined>>): string {
  const fromEnv = env?.HOME?.trim();
  return resolve(home ?? (fromEnv || homedir()));
}

/**
 * Pure target resolution:
 * - Always includes `<home>/.agents/skills` (when `includeDefaultTargets !== false`).
 * - For each `SkillDirSpec`, checks `env` vars, `defaultDirs`, and `instanceDirs`, adding
 *   `<dir>/<subdir>` only when `<dir>` already exists on disk.
 * - Includes explicit `extraDirs` (`--dir <path>`).
 * - Deduplicates resolved paths.
 */
export function resolveSkillTargets(opts: ResolveSkillTargetsOptions = {}): string[] {
  const env = opts.env ?? process.env;
  const home = resolveHome(opts.home, env);
  const checkExists = opts.existsSync ?? fsExistsSync;
  const includeDefaults = opts.includeDefaultTargets ?? true;

  const seen = new Set<string>();
  const out: string[] = [];
  const add = (p: string) => {
    const abs = resolve(p);
    if (!seen.has(abs)) {
      seen.add(abs);
      out.push(abs);
    }
  };

  if (includeDefaults) {
    add(join(home, '.agents', 'skills'));
    for (const spec of opts.specs ?? []) {
      const candidates: string[] = [];
      for (const varName of spec.env ?? []) {
        const raw = env[varName]?.trim();
        if (raw) candidates.push(resolve(expandHome(raw, home)));
      }
      for (const dir of spec.defaultDirs ?? []) {
        if (dir.trim()) candidates.push(resolve(expandHome(dir.trim(), home)));
      }
      if (spec.instanceDirs !== undefined) {
        for (const dir of spec.instanceDirs) {
          if (dir.trim()) candidates.push(resolve(expandHome(dir.trim(), home)));
        }
      } else if (spec.instanceDirKey && opts.instanceDirs) {
        let dirs: readonly string[];
        if (Array.isArray(opts.instanceDirs)) {
          dirs = opts.instanceDirs;
        } else {
          const map = opts.instanceDirs as Readonly<Record<string, readonly string[]>>;
          const scopedKey = spec.kind ? `${spec.kind}:${spec.instanceDirKey}` : undefined;
          dirs = (scopedKey && map[scopedKey]) || map[spec.instanceDirKey] || [];
        }
        for (const dir of dirs) {
          if (dir.trim()) candidates.push(resolve(expandHome(dir.trim(), home)));
        }
      }
      for (const dir of candidates) {
        if (checkExists(dir)) add(join(dir, spec.subdir));
      }
    }
  }

  for (const extra of opts.extraDirs ?? []) {
    const trimmed = extra.trim();
    if (trimmed) add(resolve(expandHome(trimmed, home)));
  }

  return out;
}

/**
 * Where the install record goes by default: `$XDG_STATE_HOME/agents-io/skills.json` (default
 * `~/.local/state/agents-io/skills.json`), else `~/.agents-io/skills.json` (a `~/.local/state` left
 * owned by root by an old `sudo` install, for one).
 */
export function defaultSkillStatePaths(opts: { home?: string; env?: Readonly<Record<string, string | undefined>> } = {}): string[] {
  const home = resolveHome(opts.home, opts.env ?? process.env);
  return [resolveSkillStatePath({ ...opts, home }), join(home, '.agents-io', 'skills.json')];
}

/** The places of the install record, in order (`SkillOpOptions.stateFiles`). */
export function resolveSkillStatePaths(opts: SkillOpOptions = {}): string[] {
  const list = opts.stateFiles?.length ? opts.stateFiles : opts.stateFile ? [opts.stateFile] : defaultSkillStatePaths(opts);
  return [...new Set(list.map((p) => resolve(p)))];
}

/**
 * Resolve `$XDG_STATE_HOME/agents-io/skills.json` (default `<home>/.local/state/agents-io/skills.json`).
 */
export function resolveSkillStatePath(
  opts: { home?: string; env?: Readonly<Record<string, string | undefined>>; stateFile?: string } = {},
): string {
  if (opts.stateFile) return resolve(opts.stateFile);
  const env = opts.env ?? process.env;
  const home = resolveHome(opts.home, env);
  const xdg = env.XDG_STATE_HOME?.trim();
  const stateBase = xdg ? resolve(expandHome(xdg, home)) : join(home, '.local', 'state');
  return join(stateBase, 'agents-io', 'skills.json');
}

/**
 * A directory the skill or its record may be written under may be reached through a symlink (a
 * `~/.claude` linked to `/data00/<user>/.claude`) when the link and every link and directory it
 * leads to are ours; the skill folder, its file and the record's own folder never.
 */
const LINK_OK_LABELS = new Set(['base dir', 'parent dir', 'state parent']);
const MAX_LINK_HOPS = 8;

function checkDirStat(dir: string, st: Stats, label: string, hops = 0): string | undefined {
  const uid = process.getuid?.();
  if (st.isSymbolicLink()) {
    if (!LINK_OK_LABELS.has(label) || hops >= MAX_LINK_HOPS) return 'not ours';
    if (uid !== undefined && st.uid !== uid) return 'not ours';
    let next: string;
    let nextStat: Stats;
    try {
      next = resolve(dirname(dir), readlinkSync(dir));
      nextStat = lstatSync(next);
    } catch {
      return `unsafe dir (${label} is a link to nothing)`;
    }
    return checkDirStat(next, nextStat, label, hops + 1);
  }
  if (!st.isDirectory()) return `unsafe dir (${label} is not a directory)`;
  if (uid !== undefined && st.uid !== uid) return 'not ours';
  if ((st.mode & 0o022) !== 0) {
    return `unsafe dir (mode ${(st.mode & 0o777).toString(8)})`;
  }
  return undefined;
}

type LstatResult =
  | { kind: 'ok'; stat: Stats }
  | { kind: 'missing' }
  | { kind: 'notdir' };

function lstatSafe(path: string): LstatResult {
  try {
    return { kind: 'ok', stat: lstatSync(path) };
  } catch (err) {
    const code = errnoCode(err);
    if (code === 'ENOENT') return { kind: 'missing' };
    if (code === 'ENOTDIR') return { kind: 'notdir' };
    throw err;
  }
}

function findNotDirProblem(path: string, label: string): string {
  let cur = dirname(path);
  while (true) {
    const parent = dirname(cur);
    const res = lstatSafe(cur);
    if (res.kind === 'ok') {
      if (isExemptRoot(cur)) return `unsafe dir (${label} has non-directory ancestor)`;
      return checkDirStat(cur, res.stat, 'parent dir') ?? `unsafe dir (${label} is not a directory)`;
    }
    if (res.kind === 'missing' || parent === cur) {
      return `unsafe dir (${label} has non-directory ancestor)`;
    }
    cur = parent;
  }
}

function checkNearestAncestor(target: string, label: string): string | undefined {
  let cur = dirname(target);
  while (true) {
    const res = lstatSafe(cur);
    if (res.kind === 'ok') {
      if (isExemptRoot(cur)) return undefined;
      return checkDirStat(cur, res.stat, 'parent dir');
    }
    if (res.kind === 'notdir') {
      return findNotDirProblem(cur, label);
    }
    const parent = dirname(cur);
    if (parent === cur) return undefined;
    cur = parent;
  }
}

function assertSafeStateDir(stateDir: string, createIfMissing: boolean): boolean {
  const dir = resolve(stateDir);
  const parent = dirname(dir);

  const checkParentChain = (): string[] => {
    const missingParents: string[] = [];
    let cur = parent;
    let ancestorStat: Stats;
    while (true) {
      const res = lstatSafe(cur);
      if (res.kind === 'ok') {
        ancestorStat = res.stat;
        break;
      }
      if (res.kind === 'notdir') {
        throw new SkillStateError(`state directory ${dir}: ${findNotDirProblem(cur, 'state parent')}`);
      }
      const up = dirname(cur);
      if (up === cur) {
        throw new SkillStateError(`state directory ${dir}: filesystem root missing`);
      }
      missingParents.push(cur);
      cur = up;
    }
    if (!isExemptRoot(cur)) {
      const problem = checkDirStat(cur, ancestorStat, 'state parent');
      if (problem) throw new SkillStateError(`state parent ${cur}: ${problem}`);
    }
    return missingParents;
  };

  const stateRes = lstatSafe(dir);
  if (stateRes.kind === 'notdir') {
    throw new SkillStateError(`state directory ${dir}: ${findNotDirProblem(dir, 'state dir')}`);
  }

  if (stateRes.kind === 'ok') {
    if (!isExemptRoot(parent)) {
      const parentRes = lstatSafe(parent);
      if (parentRes.kind === 'notdir') {
        throw new SkillStateError(`state directory ${dir}: ${findNotDirProblem(parent, 'state parent')}`);
      }
      if (parentRes.kind === 'ok') {
        const problem = checkDirStat(parent, parentRes.stat, 'state parent');
        if (problem) throw new SkillStateError(`state parent ${parent}: ${problem}`);
      }
    }
    const problem = checkDirStat(dir, stateRes.stat, 'state dir');
    if (problem) throw new SkillStateError(`state directory ${dir}: ${problem}`);
    return true;
  }

  if (!createIfMissing) {
    if (!isExemptRoot(parent)) {
      const parentRes = lstatSafe(parent);
      if (parentRes.kind === 'notdir') {
        throw new SkillStateError(`state directory ${dir}: ${findNotDirProblem(parent, 'state parent')}`);
      }
      if (parentRes.kind === 'ok') {
        const problem = checkDirStat(parent, parentRes.stat, 'state parent');
        if (problem) throw new SkillStateError(`state parent ${parent}: ${problem}`);
      }
    }
    return false;
  }

  const missingParents = checkParentChain();

  for (let i = missingParents.length - 1; i >= 0; i--) {
    const seg = missingParents[i]!;
    try {
      mkdirSync(seg, { mode: 0o700 });
    } catch (err) {
      const code = errnoCode(err);
      if (code === 'ENOTDIR') {
        throw new SkillStateError(`state parent ${seg}: parent is not a directory`);
      }
      if (code !== 'EEXIST') {
        throw new SkillStateError(`cannot create state parent ${seg}: ${(err as Error).message}`);
      }
    }
    const segRes = lstatSafe(seg);
    if (segRes.kind === 'notdir') {
      throw new SkillStateError(`state parent ${seg}: not a directory`);
    }
    if (segRes.kind === 'missing') {
      throw new SkillStateError(`state parent ${seg} vanished`);
    }
    const problem = checkDirStat(seg, segRes.stat, 'state parent');
    if (problem) throw new SkillStateError(`state parent ${seg}: ${problem}`);
  }

  let created = false;
  try {
    mkdirSync(dir, { mode: 0o700 });
    created = true;
  } catch (err) {
    const code = errnoCode(err);
    if (code === 'ENOTDIR') {
      throw new SkillStateError(`state directory ${dir}: parent is not a directory`);
    }
    if (code !== 'EEXIST') {
      throw new SkillStateError(`cannot create state directory ${dir}: ${(err as Error).message}`);
    }
  }
  const afterRes = lstatSafe(dir);
  if (afterRes.kind === 'notdir') {
    throw new SkillStateError(`state directory ${dir}: parent is not a directory`);
  }
  if (afterRes.kind === 'missing') {
    throw new SkillStateError(`state directory ${dir} vanished`);
  }
  let st = afterRes.stat;
  const uid = process.getuid?.();
  if (created && !st.isSymbolicLink() && st.isDirectory() && (uid === undefined || st.uid === uid) && (st.mode & 0o777) !== 0o700) {
    chmodSync(dir, 0o700);
    st = lstatSync(dir);
  }
  const problem = checkDirStat(dir, st, 'state dir');
  if (problem) throw new SkillStateError(`state directory ${dir}: ${problem}`);
  return true;
}

function readSkillRecords(stateFile: string): Record<string, string> {
  const stateDir = dirname(stateFile);
  if (!assertSafeStateDir(stateDir, false)) return {};

  const res = lstatSafe(stateFile);
  if (res.kind === 'missing') return {};
  if (res.kind === 'notdir') {
    throw new SkillStateError(`state file ${stateFile}: not ours`);
  }
  const st = res.stat;
  if (st.isSymbolicLink() || !st.isFile()) {
    throw new SkillStateError(`state file ${stateFile}: not ours`);
  }
  const uid = process.getuid?.();
  if (uid !== undefined && st.uid !== uid) {
    throw new SkillStateError(`state file ${stateFile}: owned by uid ${st.uid}`);
  }
  if ((st.mode & 0o022) !== 0) {
    throw new SkillStateError(`state file ${stateFile}: unsafe mode ${(st.mode & 0o777).toString(8)}`);
  }

  const fd = openSync(stateFile, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  let raw: string;
  try {
    const fst = fstatSync(fd);
    if (!fst.isFile()) throw new SkillStateError(`state file ${stateFile}: not a file`);
    if (uid !== undefined && fst.uid !== uid) throw new SkillStateError(`state file ${stateFile}: wrong uid`);
    if ((fst.mode & 0o022) !== 0) throw new SkillStateError(`state file ${stateFile}: unsafe mode`);
    raw = readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new SkillStateError(`state file ${stateFile}: invalid JSON (${(err as Error).message})`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new SkillStateError(`state file ${stateFile}: expected JSON object`);
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(parsed)) {
    if (typeof v === 'string') out[k] = v;
  }
  return out;
}

function writeSkillRecords(stateFile: string, records: Record<string, string>): void {
  const stateDir = dirname(stateFile);
  assertSafeStateDir(stateDir, true);

  const existingRes = lstatSafe(stateFile);
  if (existingRes.kind === 'notdir') {
    throw new SkillStateError(`state file ${stateFile}: not ours`);
  }
  const existing = existingRes.kind === 'ok' ? existingRes.stat : undefined;
  if (existing) {
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new SkillStateError(`state file ${stateFile}: not ours`);
    }
    const uid = process.getuid?.();
    if (uid !== undefined && existing.uid !== uid) {
      throw new SkillStateError(`state file ${stateFile}: owned by uid ${existing.uid}`);
    }
  }

  const tmp = join(stateDir, `.skills.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0);
  let fd: number | undefined;
  try {
    fd = openSync(tmp, flags, 0o600);
    writeFileSync(fd, JSON.stringify(records, null, 2) + '\n', 'utf8');
    fchmodSync(fd, 0o600);
    closeSync(fd);
    fd = undefined;
    renameSync(tmp, stateFile);
  } catch (err) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore close errors
      }
    }
    rmSync(tmp, { force: true });
    throw err;
  }
}

/** Drop the record of a copy that is gone (one that cannot be looked at now is kept). */
function pruneVanishedRecords(records: Record<string, string>): void {
  for (const path of Object.keys(records)) {
    let kind: LstatResult['kind'];
    try {
      kind = lstatSafe(path).kind;
    } catch {
      continue;
    }
    if (kind === 'missing' || kind === 'notdir') delete records[path];
  }
}

interface TargetCheck {
  base: string;
  skillDir: string;
  skillFile: string;
  unsafeNote?: string;
  baseExists: boolean;
  skillDirExists: boolean;
  file?: { text: string; sha256: string };
}

function inspectTarget(base: string, name: string = AIO_SKILL_NAME): TargetCheck {
  const skillDir = join(base, name);
  const skillFile = join(skillDir, 'SKILL.md');

  const baseRes = lstatSafe(base);
  if (baseRes.kind === 'notdir') {
    return { base, skillDir, skillFile, unsafeNote: findNotDirProblem(base, 'base dir'), baseExists: false, skillDirExists: false };
  }
  if (baseRes.kind === 'ok') {
    const parent = dirname(base);
    if (!isExemptRoot(parent)) {
      const parentRes = lstatSafe(parent);
      if (parentRes.kind === 'notdir') {
        return { base, skillDir, skillFile, unsafeNote: findNotDirProblem(parent, 'parent dir'), baseExists: true, skillDirExists: false };
      }
      if (parentRes.kind === 'ok') {
        const note = checkDirStat(parent, parentRes.stat, 'parent dir');
        if (note) return { base, skillDir, skillFile, unsafeNote: note, baseExists: true, skillDirExists: false };
      }
    }
    const note = checkDirStat(base, baseRes.stat, 'base dir');
    if (note) return { base, skillDir, skillFile, unsafeNote: note, baseExists: true, skillDirExists: false };
  } else {
    const ancestorProblem = checkNearestAncestor(base, 'base dir');
    if (ancestorProblem) {
      return { base, skillDir, skillFile, unsafeNote: ancestorProblem, baseExists: false, skillDirExists: false };
    }
    return { base, skillDir, skillFile, baseExists: false, skillDirExists: false };
  }

  const dirRes = lstatSafe(skillDir);
  if (dirRes.kind === 'notdir') {
    return { base, skillDir, skillFile, unsafeNote: findNotDirProblem(skillDir, 'skill dir'), baseExists: true, skillDirExists: false };
  }
  if (dirRes.kind === 'ok') {
    const note = checkDirStat(skillDir, dirRes.stat, 'skill dir');
    if (note) return { base, skillDir, skillFile, unsafeNote: note, baseExists: true, skillDirExists: true };
  } else {
    return { base, skillDir, skillFile, baseExists: true, skillDirExists: false };
  }

  const fileRes = lstatSafe(skillFile);
  if (fileRes.kind === 'missing') {
    return { base, skillDir, skillFile, baseExists: true, skillDirExists: true };
  }
  if (fileRes.kind === 'notdir') {
    return { base, skillDir, skillFile, unsafeNote: findNotDirProblem(skillFile, 'skill file'), baseExists: true, skillDirExists: true };
  }
  const fileStat = fileRes.stat;
  if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
    return { base, skillDir, skillFile, unsafeNote: 'not ours', baseExists: true, skillDirExists: true };
  }
  const uid = process.getuid?.();
  if (uid !== undefined && fileStat.uid !== uid) {
    return { base, skillDir, skillFile, unsafeNote: 'not ours', baseExists: true, skillDirExists: true };
  }
  if ((fileStat.mode & 0o022) !== 0) {
    return {
      base,
      skillDir,
      skillFile,
      unsafeNote: `unsafe dir (file mode ${(fileStat.mode & 0o777).toString(8)})`,
      baseExists: true,
      skillDirExists: true,
    };
  }

  let fd: number;
  try {
    fd = openSync(skillFile, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0));
  } catch (err) {
    const code = errnoCode(err);
    if (code === 'ELOOP') {
      return { base, skillDir, skillFile, unsafeNote: 'not ours', baseExists: true, skillDirExists: true };
    }
    if (code === 'ENOTDIR') {
      return { base, skillDir, skillFile, unsafeNote: 'unsafe dir (not a directory)', baseExists: true, skillDirExists: true };
    }
    throw err;
  }
  try {
    const fst = fstatSync(fd);
    if (!fst.isFile()) {
      return { base, skillDir, skillFile, unsafeNote: 'not ours', baseExists: true, skillDirExists: true };
    }
    if (uid !== undefined && fst.uid !== uid) {
      return { base, skillDir, skillFile, unsafeNote: 'not ours', baseExists: true, skillDirExists: true };
    }
    if ((fst.mode & 0o022) !== 0) {
      return {
        base,
        skillDir,
        skillFile,
        unsafeNote: `unsafe dir (file mode ${(fst.mode & 0o777).toString(8)})`,
        baseExists: true,
        skillDirExists: true,
      };
    }
    const buf = readFileSync(fd);
    return {
      base,
      skillDir,
      skillFile,
      baseExists: true,
      skillDirExists: true,
      file: {
        text: buf.toString('utf8'),
        sha256: createHash('sha256').update(buf).digest('hex'),
      },
    };
  } finally {
    closeSync(fd);
  }
}

function ensureSafeDir(dir: string, label: string): string | undefined {
  const target = resolve(dir);
  const targetRes = lstatSafe(target);
  if (targetRes.kind === 'notdir') {
    return findNotDirProblem(target, label);
  }
  if (targetRes.kind === 'ok') {
    const parent = dirname(target);
    if (!isExemptRoot(parent)) {
      const parentRes = lstatSafe(parent);
      if (parentRes.kind === 'notdir') return findNotDirProblem(parent, 'parent dir');
      if (parentRes.kind === 'ok') {
        const parentProblem = checkDirStat(parent, parentRes.stat, 'parent dir');
        if (parentProblem) return parentProblem;
      }
    }
    return checkDirStat(target, targetRes.stat, label);
  }

  const missing: string[] = [target];
  let cur = dirname(target);
  let ancestorStat: Stats;
  while (true) {
    const res = lstatSafe(cur);
    if (res.kind === 'ok') {
      ancestorStat = res.stat;
      break;
    }
    if (res.kind === 'notdir') {
      return findNotDirProblem(cur, label);
    }
    const up = dirname(cur);
    if (up === cur) {
      return `unsafe dir (${label} root missing)`;
    }
    missing.push(cur);
    cur = up;
  }

  if (!isExemptRoot(cur)) {
    const problem = checkDirStat(cur, ancestorStat, 'parent dir');
    if (problem) return problem;
  }

  for (let i = missing.length - 1; i >= 0; i--) {
    const seg = missing[i]!;
    const segLabel = i === 0 ? label : 'parent dir';
    try {
      mkdirSync(seg, { mode: 0o755 });
    } catch (err) {
      const code = errnoCode(err);
      if (code === 'ENOTDIR') {
        return findNotDirProblem(seg, segLabel);
      }
      if (code !== 'EEXIST') throw err;
    }
    const segRes = lstatSafe(seg);
    if (segRes.kind === 'notdir') {
      return findNotDirProblem(seg, segLabel);
    }
    if (segRes.kind === 'missing') {
      return `unsafe dir (${segLabel} vanished)`;
    }
    const problem = checkDirStat(seg, segRes.stat, segLabel);
    if (problem) return problem;
  }
  return undefined;
}

/**
 * Make sure `base` (a skills folder: `~/.claude/skills`) can take a skill: created when missing
 * (mode 755), and it, its parent and any link to it ours and not writable by others. Why not, or
 * undefined. The skill set (`installSkillSet`) puts its folders under the same rule as the aio skill.
 */
export function prepareSkillBase(base: string): string | undefined {
  return ensureSafeDir(base, 'base dir');
}

function writeSkillFileAtomic(base: string, skillDir: string, skillFile: string): string | undefined {
  const baseProblem = ensureSafeDir(base, 'base dir');
  if (baseProblem) return baseProblem;
  const dirProblem = ensureSafeDir(skillDir, 'skill dir');
  if (dirProblem) return dirProblem;

  const tmp = join(skillDir, `.SKILL.md.${process.pid}.${randomBytes(6).toString('hex')}.tmp`);
  const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_EXCL | (fsConstants.O_NOFOLLOW ?? 0);
  let fd: number | undefined;
  try {
    fd = openSync(tmp, flags, 0o644);
    writeFileSync(fd, AIO_SKILL_TEXT, 'utf8');
    fchmodSync(fd, 0o644);
    closeSync(fd);
    fd = undefined;
    renameSync(tmp, skillFile);
    return undefined;
  } catch (err) {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // ignore close errors
      }
    }
    rmSync(tmp, { force: true });
    throw err;
  }
}

/** Copies under an old name (`AIO_SKILL_OLD_NAMES`) present at `base`; one whose folder is missing is not reported. */
function oldCopies(base: string): TargetCheck[] {
  return AIO_SKILL_OLD_NAMES.map((name) => inspectTarget(base, name)).filter(
    (c) => c.skillDirExists && (c.file !== undefined || c.unsafeNote !== undefined),
  );
}

/** agents-io wrote this copy and nobody edited it since: its hash is the one skills.json recorded. */
function isRecordedCopy(info: TargetCheck, records: Record<string, string>): boolean {
  const recorded = records[info.skillFile];
  return info.file !== undefined && recorded !== undefined && info.file.sha256 === recorded;
}

/** Delete a copy found ours, its folder when left empty, and its record. */
function deleteCopy(info: TargetCheck, records: Record<string, string>): void {
  unlinkSync(info.skillFile);
  try {
    rmdirSync(info.skillDir);
  } catch {
    // Leave skill folder if non-empty or already removed.
  }
  delete records[info.skillFile];
}

const OLD_NAME_NOTE = `old name, now ${AIO_SKILL_NAME}`;

/** The install record as read from its places (`SkillOpOptions.stateFiles`). */
interface RecordStore {
  files: string[];
  /** What each readable place holds. */
  read: Map<string, Record<string, string>>;
  /** The places that could not be read, with why. */
  unusable: Map<string, string>;
  /** All of them together, the first place winning for a path; changed in place by an operation. */
  records: Record<string, string>;
}

const messageOf = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** Read the record from every place that can be read; one that cannot is passed over, never fatal. */
function openRecords(files: string[]): RecordStore {
  const read = new Map<string, Record<string, string>>();
  const unusable = new Map<string, string>();
  for (const f of files) {
    try {
      read.set(f, readSkillRecords(f));
    } catch (e) {
      unusable.set(f, messageOf(e));
    }
  }
  const records: Record<string, string> = {};
  for (const f of [...files].reverse()) Object.assign(records, read.get(f) ?? {});
  return { files, read, unusable, records };
}

function sameRecords(a: Record<string, string>, b: Record<string, string>): boolean {
  const ka = Object.keys(a);
  return ka.length === Object.keys(b).length && ka.every((k) => b[k] === a[k]);
}

/**
 * Keep the record in the first place that takes it (`write`; nothing is written where it already
 * holds the same), or just name the first readable one; `SkillRecordInfo` when that is not the
 * first place, undefined when it is.
 */
function settleRecords(store: RecordStore, write: boolean): SkillRecordInfo | undefined {
  const unusable: { path: string; problem: string }[] = [];
  for (const f of store.files) {
    const held = store.read.get(f);
    if (held === undefined) {
      unusable.push({ path: f, problem: store.unusable.get(f) ?? 'cannot be read' });
      continue;
    }
    if (write && !sameRecords(held, store.records)) {
      try {
        writeSkillRecords(f, store.records);
      } catch (e) {
        unusable.push({ path: f, problem: messageOf(e) });
        continue;
      }
    }
    return unusable.length ? { path: f, unusable } : undefined;
  }
  return { unusable };
}

const withRecord = <S extends string>(targets: SkillTargetResult<S>[], record: SkillRecordInfo | undefined): SkillOpResult<S> =>
  record ? { targets, record } : { targets };

/**
 * Install or upgrade `aio/SKILL.md` across all resolved target directories, and remove a copy under
 * an old name that agents-io wrote and nobody edited once `aio` is in place beside it.
 * Never overwrites or deletes user-edited, foreign, or unsafe files/directories.
 */
export function installSkill(opts: SkillOpOptions = {}): SkillOpResult<SkillInstallState> {
  const store = openRecords(resolveSkillStatePaths(opts));
  const records = store.records;
  pruneVanishedRecords(records);

  const bases = resolveSkillTargets(opts);
  const targets: SkillTargetResult<SkillInstallState>[] = [];

  const installAt = (info: TargetCheck): SkillTargetResult<SkillInstallState> => {
    if (info.unsafeNote) return { path: info.skillFile, state: 'unsafe', note: info.unsafeNote };

    if (!info.file) {
      const postProblem = writeSkillFileAtomic(info.base, info.skillDir, info.skillFile);
      if (postProblem) return { path: info.skillFile, state: 'unsafe', note: postProblem };
      records[info.skillFile] = AIO_SKILL_SHA256;
      return { path: info.skillFile, state: 'installed' };
    }

    if (info.file.sha256 === AIO_SKILL_SHA256) {
      records[info.skillFile] = AIO_SKILL_SHA256;
      return { path: info.skillFile, state: 'unchanged' };
    }

    if (isRecordedCopy(info, records)) {
      const postProblem = writeSkillFileAtomic(info.base, info.skillDir, info.skillFile);
      if (postProblem) return { path: info.skillFile, state: 'unsafe', note: postProblem };
      records[info.skillFile] = AIO_SKILL_SHA256;
      return { path: info.skillFile, state: 'updated' };
    }

    return { path: info.skillFile, state: 'modified', note: 'left as is' };
  };

  // A target that fails (a folder it may not write, a full disk) is that target's `failed`; the others are still done.
  const attempt = (path: string, op: () => SkillTargetResult<SkillInstallState>): SkillTargetResult<SkillInstallState> => {
    try {
      return op();
    } catch (e) {
      return { path, state: 'failed', note: messageOf(e) };
    }
  };

  for (const base of bases) {
    const current = attempt(join(base, AIO_SKILL_NAME, 'SKILL.md'), () => installAt(inspectTarget(base)));
    targets.push(current);
    const inPlace = current.state === 'installed' || current.state === 'updated' || current.state === 'unchanged';
    let olds: TargetCheck[];
    try {
      olds = oldCopies(base);
    } catch {
      olds = [];
    }
    for (const old of olds) {
      targets.push(
        attempt(old.skillFile, () => {
          if (old.unsafeNote) return { path: old.skillFile, state: 'unsafe', note: `${OLD_NAME_NOTE}; ${old.unsafeNote}` };
          if (!isRecordedCopy(old, records)) return { path: old.skillFile, state: 'modified', note: `${OLD_NAME_NOTE}; left as is` };
          if (!inPlace) return { path: old.skillFile, state: 'unchanged', note: `${OLD_NAME_NOTE}; kept until ${AIO_SKILL_NAME} is in place here` };
          deleteCopy(old, records);
          return { path: old.skillFile, state: 'removed', note: OLD_NAME_NOTE };
        }),
      );
    }
  }

  // Where the record is kept never decides whether the skill is installed.
  return withRecord(targets, settleRecords(store, true));
}

/**
 * Inspect `aio/SKILL.md` status, and any copy under an old name, across all resolved targets without
 * modifying files or state. An old copy agents-io wrote is `outdated` (install replaces it).
 */
export function statusSkill(opts: SkillOpOptions = {}): SkillOpResult<SkillStatusState> {
  const store = openRecords(resolveSkillStatePaths(opts));
  const records = store.records;
  const bases = resolveSkillTargets(opts);
  const targets: SkillTargetResult<SkillStatusState>[] = [];

  for (const base of bases) {
    const info = inspectTarget(base);
    if (info.unsafeNote) {
      targets.push({ path: info.skillFile, state: 'unsafe', note: info.unsafeNote });
    } else if (!info.file) {
      targets.push({ path: info.skillFile, state: 'absent' });
    } else if (info.file.sha256 === AIO_SKILL_SHA256) {
      targets.push({ path: info.skillFile, state: 'current' });
    } else if (isRecordedCopy(info, records)) {
      targets.push({ path: info.skillFile, state: 'outdated' });
    } else {
      targets.push({ path: info.skillFile, state: 'modified', note: 'left as is' });
    }
    for (const old of oldCopies(base)) {
      if (old.unsafeNote) {
        targets.push({ path: old.skillFile, state: 'unsafe', note: `${OLD_NAME_NOTE}; ${old.unsafeNote}` });
      } else if (isRecordedCopy(old, records)) {
        targets.push({ path: old.skillFile, state: 'outdated', note: `${OLD_NAME_NOTE}; install replaces it` });
      } else {
        targets.push({ path: old.skillFile, state: 'modified', note: `${OLD_NAME_NOTE}; left as is` });
      }
    }
  }

  return withRecord(targets, settleRecords(store, false));
}

/**
 * Remove `aio/SKILL.md`, and any copy under an old name, from targets where it matches our recorded
 * hash (or, for `aio`, the current text). Never deletes user-edited, foreign, or unsafe files/directories.
 */
export function removeSkill(opts: SkillOpOptions = {}): SkillOpResult<SkillRemoveState> {
  const store = openRecords(resolveSkillStatePaths(opts));
  const records = store.records;
  pruneVanishedRecords(records);

  const bases = resolveSkillTargets(opts);
  const targets: SkillTargetResult<SkillRemoveState>[] = [];

  for (const base of bases) {
    const info = inspectTarget(base);
    if (info.unsafeNote) {
      targets.push({ path: info.skillFile, state: 'unsafe', note: info.unsafeNote });
    } else if (!info.file) {
      delete records[info.skillFile];
      targets.push({ path: info.skillFile, state: 'absent' });
    } else if (isRecordedCopy(info, records) || info.file.text === AIO_SKILL_TEXT) {
      deleteCopy(info, records);
      targets.push({ path: info.skillFile, state: 'removed' });
    } else {
      targets.push({ path: info.skillFile, state: 'modified', note: 'left as is' });
    }
    for (const old of oldCopies(base)) {
      if (old.unsafeNote) {
        targets.push({ path: old.skillFile, state: 'unsafe', note: `${OLD_NAME_NOTE}; ${old.unsafeNote}` });
      } else if (isRecordedCopy(old, records)) {
        deleteCopy(old, records);
        targets.push({ path: old.skillFile, state: 'removed', note: OLD_NAME_NOTE });
      } else {
        targets.push({ path: old.skillFile, state: 'modified', note: `${OLD_NAME_NOTE}; left as is` });
      }
    }
  }

  return withRecord(targets, settleRecords(store, true));
}

/**
 * Return true when at least one resolved target currently holds an up-to-date copy of `aio`.
 * Best-effort: never throws so daemon/executor startup hints cannot fail startup.
 */
export function hasCurrentSkill(opts: SkillOpOptions = {}): boolean {
  try {
    return statusSkill(opts).targets.some((t) => t.state === 'current');
  } catch {
    return false;
  }
}

export type SkillCliAction = 'install' | 'status' | 'remove';

/** `SkillRecordInfo` in one line: `install record kept in <path> (<path>: <why>)`, or `install record not kept (…)`. */
export function formatSkillRecord(r: SkillRecordInfo): string {
  const why = r.unusable.map((u) => `${u.path}: ${u.problem}`).join('; ');
  return r.path
    ? `install record kept in ${r.path}${why ? ` (${why})` : ''}`
    : `install record not kept (${why || 'no place for it'}): the copies are in place, but a later version will take them for edited ones and leave them`;
}

export interface CollectSkillInputsOptions {
  modules: readonly Pick<HarnessModule, 'kind' | 'defaults'>[];
  harnesses?: unknown;
  configBaseDir?: string;
  home?: string;
  env?: Readonly<Record<string, string | undefined>>;
}

/**
 * The config dir an instance's own `env` names through one of `spec.env` (`"env:NAME"` read from
 * `env`); `null` (the variable removed) or none: undefined.
 */
export function instanceEnvDir(
  rec: Readonly<Record<string, unknown>>,
  spec: Pick<SkillDirSpec, 'env'>,
  env?: Readonly<Record<string, string | undefined>>,
): string | undefined {
  const own = rec.env && typeof rec.env === 'object' && !Array.isArray(rec.env) ? (rec.env as Record<string, unknown>) : {};
  for (const name of spec.env ?? []) {
    const v = own[name];
    if (typeof v !== 'string' || !v.trim()) continue;
    const value = v.startsWith('env:') ? (env ?? process.env)[v.slice(4)] : v;
    if (value?.trim()) return value.trim();
  }
  return undefined;
}

/**
 * Collect `defaults.skillDirs` specs from harness modules and resolve any matching instance
 * config directories from a raw `harnesses` config section without failing on unrelated keys.
 */
export function collectSkillInputsFromModules(opts: CollectSkillInputsOptions): {
  specs: CollectedSkillDirSpec[];
  instanceDirs: Record<string, string[]>;
} {
  const home = resolveHome(opts.home, opts.env);
  const baseDir = opts.configBaseDir ?? process.cwd();
  const specs: CollectedSkillDirSpec[] = [];
  const instanceDirs: Record<string, string[]> = {};
  const defaultKind = opts.modules[0]?.kind;
  const entries =
    opts.harnesses && typeof opts.harnesses === 'object' && !Array.isArray(opts.harnesses)
      ? Object.values(opts.harnesses as Record<string, unknown>)
      : [];

  for (const mod of opts.modules) {
    const modSpecs = mod.defaults?.skillDirs ?? [];
    for (const spec of modSpecs) {
      if (!spec.instanceDirKey) {
        specs.push({ ...spec, kind: mod.kind });
        continue;
      }
      const perSpecDirs: string[] = [];
      for (const entry of entries) {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
        const rec = entry as Record<string, unknown>;
        const use = typeof rec.use === 'string' ? rec.use : defaultKind;
        if (use !== mod.kind) continue;
        if (spec.flavor !== undefined && rec.flavor !== spec.flavor) continue;
        // The instance's key, else a variable of its own `env` naming the dir (`env.CLAUDE_CONFIG_DIR`).
        const rawDir = typeof rec[spec.instanceDirKey] === 'string' ? (rec[spec.instanceDirKey] as string) : instanceEnvDir(rec, spec, opts.env);
        if (typeof rawDir !== 'string' || !rawDir.trim()) continue;
        const expanded = expandHome(rawDir.trim(), home);
        const resolved = isAbsolute(expanded) ? resolve(expanded) : resolve(baseDir, expanded);
        perSpecDirs.push(resolved);
        (instanceDirs[spec.instanceDirKey] ??= []).push(resolved);
      }
      specs.push({ ...spec, kind: mod.kind, instanceDirs: perSpecDirs });
    }
  }

  return { specs, instanceDirs };
}

/**
 * Execute `install` | `status` | `remove` and write human or `--json` output to stdout/stderr.
 * Shared by both the daemon CLI and standalone executor launcher.
 */
export function runSkillAction(
  action: SkillCliAction,
  opts: SkillOpOptions & { json?: boolean },
  io: {
    out?: (s: string) => void;
    err?: (s: string) => void;
  } = {},
): number {
  const out = io.out ?? ((s: string) => void process.stdout.write(s));
  const err = io.err ?? ((s: string) => void process.stderr.write(s));
  try {
    const result: SkillOpResult = action === 'install' ? installSkill(opts) : action === 'status' ? statusSkill(opts) : removeSkill(opts);
    if (opts.json) {
      out(JSON.stringify(result, null, 2) + '\n');
    } else {
      for (const t of result.targets) {
        out(`${t.path}: ${t.state}${t.note ? `: ${t.note}` : ''}\n`);
      }
    }
    // Say where the install record went when it is not the first place (or nowhere).
    if (result.record) err(`aio skill: ${formatSkillRecord(result.record)}\n`);
    return result.targets.some((t) => t.state === 'failed') ? 1 : 0;
  } catch (e) {
    const message = e instanceof Error ? e.message : String(e);
    if (opts.json) {
      out(JSON.stringify({ ok: false, error: { code: 'skill_io_failed', message } }, null, 2) + '\n');
    }
    err(`aio skill: ${message}\n`);
    return 1;
  }
}
