import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Type, type Static } from '@sinclair/typebox';
import { AIO_SKILL_NAME, AIO_SKILL_OLD_NAMES } from './aio-skill.js';

/*
 * A host's skill set (feature `skills`): the skill folders an operator publishes on a host
 * (`aio skills publish <dir>`), which every executor of that host installs where it installs the
 * aio skill, keeps current, and removes again once they leave the set. Each skill is a folder with a
 * `SKILL.md` and other text files; the set is bounded (`SKILL_SET_LIMITS`) so the whole of it goes
 * to an executor in one `skills.set` frame. Its version is the hash of its content
 * (`skillSetVersion`): the same folders give the same version wherever they are published.
 */

/**
 * Bounds of a skill set. `maxTotalBytes` keeps one `skills.set` frame (JSON escapes a text byte to
 * two at most: control characters other than tab, newline and carriage return are refused) under
 * `EXEC_LIMITS.maxFrame` (2 MiB).
 */
export const SKILL_SET_LIMITS = {
  maxSkills: 64,
  maxFilesPerSkill: 64,
  maxFiles: 512,
  maxFileBytes: 256 * 1024,
  maxTotalBytes: 768 * 1024,
  nameChars: 64,
  pathChars: 255,
  maxDepth: 8,
  /** Entries of an executor's report (`ExecSkillSetReport.targets`). */
  maxReportTargets: 256,
  noteChars: 512,
  pathReportChars: 4096,
} as const;

/** A skill's name: its folder's name, as harnesses take it (letters, digits, `.`, `_`, `-`). */
export const SKILL_NAME_PATTERN = '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$';
const SKILL_NAME_RE = new RegExp(SKILL_NAME_PATTERN);
/** One segment of a file's path inside a skill. */
const SEGMENT_RE = /^[A-Za-z0-9_][A-Za-z0-9._ +=@,-]*$/;

/** The names the aio skill has (now and before): a set may not take them (`aio skill` keeps those). */
export const SKILL_SET_RESERVED_NAMES: readonly string[] = [AIO_SKILL_NAME, ...AIO_SKILL_OLD_NAMES];

export const SkillSetFile = Type.Object({
  path: Type.String({ minLength: 1, maxLength: SKILL_SET_LIMITS.pathChars }),
  text: Type.String({ maxLength: SKILL_SET_LIMITS.maxFileBytes }),
});
export type SkillSetFile = Static<typeof SkillSetFile>;

export const SkillSetSkill = Type.Object({
  name: Type.String({ pattern: SKILL_NAME_PATTERN }),
  files: Type.Array(SkillSetFile, { minItems: 1, maxItems: SKILL_SET_LIMITS.maxFilesPerSkill }),
});
export type SkillSetSkill = Static<typeof SkillSetSkill>;

/** A set's content: its skills (any order; `canonicalSkillSet` sorts them). */
export const SkillSetContent = Type.Object({
  skills: Type.Array(SkillSetSkill, { maxItems: SKILL_SET_LIMITS.maxSkills }),
});
export type SkillSetContent = Static<typeof SkillSetContent>;

export class SkillSetError extends Error {
  override name = 'SkillSetError';
}

/** Why `text` is not a text file a set takes (NUL or another control character), or undefined. */
function textProblem(text: string): string | undefined {
  if (!(text as string & { isWellFormed(): boolean }).isWellFormed()) return 'not a text file (not UTF-8)';
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if ((c < 0x20 && c !== 0x09 && c !== 0x0a && c !== 0x0d) || c === 0x7f) return `not a text file (control character 0x${c.toString(16).padStart(2, '0')})`;
  }
  return undefined;
}

/** Why `path` cannot be a file's path inside a skill, or undefined. */
function pathProblem(path: string): string | undefined {
  if (path.length > SKILL_SET_LIMITS.pathChars) return `path longer than ${SKILL_SET_LIMITS.pathChars} characters`;
  const segs = path.split('/');
  if (segs.length > SKILL_SET_LIMITS.maxDepth) return `deeper than ${SKILL_SET_LIMITS.maxDepth} folders`;
  for (const s of segs) {
    if (!s || s === '.' || s === '..' || !SEGMENT_RE.test(s)) return `path ${JSON.stringify(path)} is not a plain relative path (letters, digits and . _ - + = @ , or space; no hidden names)`;
  }
  return undefined;
}

/**
 * Why `set` is not a set this host or executor takes (beyond its schema), or undefined: names
 * unique (also when case is ignored: a Mac's disk does), none reserved, each skill with `SKILL.md`,
 * plain relative paths, text only, within `SKILL_SET_LIMITS`.
 */
export function skillSetProblem(set: SkillSetContent): string | undefined {
  const L = SKILL_SET_LIMITS;
  if (set.skills.length > L.maxSkills) return `more than ${L.maxSkills} skills`;
  const names = new Set<string>();
  let files = 0;
  let bytes = 0;
  for (const s of set.skills) {
    if (!SKILL_NAME_RE.test(s.name)) return `skill name ${JSON.stringify(s.name)}: letters, digits, . _ - only (at most ${L.nameChars}), not starting with . _ -`;
    const lower = s.name.toLowerCase();
    if (SKILL_SET_RESERVED_NAMES.includes(lower)) return `skill name ${s.name} is agents-io's own (aio skill); choose another`;
    if (names.has(lower)) return `skill ${s.name} is in the set twice`;
    names.add(lower);
    if (s.files.length > L.maxFilesPerSkill) return `skill ${s.name}: more than ${L.maxFilesPerSkill} files`;
    if (!s.files.some((f) => f.path === 'SKILL.md')) return `skill ${s.name} has no SKILL.md`;
    const paths = new Set<string>();
    for (const f of s.files) {
      const p = pathProblem(f.path);
      if (p) return `skill ${s.name}: ${p}`;
      const lp = f.path.toLowerCase();
      if (paths.has(lp)) return `skill ${s.name}: ${f.path} is there twice`;
      // A file and a folder of the same name cannot both be.
      for (const other of paths) if (other.startsWith(`${lp}/`) || lp.startsWith(`${other}/`)) return `skill ${s.name}: ${f.path} is both a file and a folder`;
      paths.add(lp);
      const t = textProblem(f.text);
      if (t) return `skill ${s.name}: ${f.path}: ${t}`;
      const n = Buffer.byteLength(f.text, 'utf8');
      if (n > L.maxFileBytes) return `skill ${s.name}: ${f.path} is larger than ${L.maxFileBytes / 1024} KiB`;
      bytes += n;
    }
    files += s.files.length;
  }
  if (files > L.maxFiles) return `more than ${L.maxFiles} files in the set`;
  if (bytes > L.maxTotalBytes) return `the set is larger than ${L.maxTotalBytes / 1024} KiB of text`;
  return undefined;
}

const byString = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

/** The set with its skills sorted by name and each skill's files by path (what its version is the hash of). */
export function canonicalSkillSet(set: SkillSetContent): SkillSetContent {
  return {
    skills: [...set.skills]
      .sort((a, b) => byString(a.name, b.name))
      .map((s) => ({ name: s.name, files: [...s.files].sort((a, b) => byString(a.path, b.path)).map((f) => ({ path: f.path, text: f.text })) })),
  };
}

/** The set's version: the sha256 (hex) of its canonical JSON. The empty set has one too. */
export function skillSetVersion(set: SkillSetContent): string {
  return createHash('sha256').update(JSON.stringify(canonicalSkillSet(set)), 'utf8').digest('hex');
}

/** A version as people read it: its first 12 characters. */
export const shortSkillSetVersion = (v: string | undefined): string => (v ? v.slice(0, 12) : 'none');

/** The sha256 (hex) of one file's text, as written to disk (UTF-8). */
export const skillFileSha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

/** Bytes of text in the set. */
export const skillSetBytes = (set: SkillSetContent): number => set.skills.reduce((n, s) => n + s.files.reduce((m, f) => m + Buffer.byteLength(f.text, 'utf8'), 0), 0);

/**
 * Read a set from `dir`: each folder in it is a skill (its name the folder's), with every file
 * under it; files directly in `dir` and hidden names (`.git`, `.DS_Store`) are passed over. A
 * folder without `SKILL.md`, a link, a file that is not text, or one past the limits is refused
 * with what and where (`SkillSetError`), nothing read half.
 */
export function readSkillSetDir(dir: string): SkillSetContent {
  const root = resolve(dir);
  let st;
  try {
    st = lstatSync(root);
  } catch (e) {
    throw new SkillSetError(`${root}: ${(e as NodeJS.ErrnoException).code === 'ENOENT' ? 'no such folder' : (e as Error).message}`);
  }
  if (!st.isDirectory()) throw new SkillSetError(`${root} is not a folder (give the folder that holds the skill folders)`);
  const L = SKILL_SET_LIMITS;
  const skills: SkillSetSkill[] = [];
  let total = 0;
  let count = 0;
  const entries = readdirSync(root, { withFileTypes: true }).sort((a, b) => byString(a.name, b.name));
  for (const e of entries) {
    if (e.name.startsWith('.')) continue;
    if (e.isSymbolicLink()) throw new SkillSetError(`${join(root, e.name)} is a link: a set takes folders and files only`);
    if (!e.isDirectory()) continue;
    if (skills.length >= L.maxSkills) throw new SkillSetError(`${root}: more than ${L.maxSkills} skill folders`);
    const files: SkillSetFile[] = [];
    const walk = (abs: string, rel: string, depth: number): void => {
      for (const f of readdirSync(abs, { withFileTypes: true }).sort((a, b) => byString(a.name, b.name))) {
        if (f.name.startsWith('.')) continue;
        const fAbs = join(abs, f.name);
        const fRel = rel ? `${rel}/${f.name}` : f.name;
        if (f.isSymbolicLink()) throw new SkillSetError(`${fAbs} is a link: a set takes folders and files only`);
        if (f.isDirectory()) {
          if (depth + 1 >= L.maxDepth) throw new SkillSetError(`${fAbs}: deeper than ${L.maxDepth} folders`);
          walk(fAbs, fRel, depth + 1);
          continue;
        }
        if (!f.isFile()) throw new SkillSetError(`${fAbs} is not a regular file`);
        if (files.length >= L.maxFilesPerSkill) throw new SkillSetError(`${join(root, e.name)}: more than ${L.maxFilesPerSkill} files`);
        if (++count > L.maxFiles) throw new SkillSetError(`${root}: more than ${L.maxFiles} files`);
        const buf = readFileSync(fAbs);
        if (buf.byteLength > L.maxFileBytes) throw new SkillSetError(`${fAbs} is larger than ${L.maxFileBytes / 1024} KiB`);
        total += buf.byteLength;
        if (total > L.maxTotalBytes) throw new SkillSetError(`${root}: more than ${L.maxTotalBytes / 1024} KiB of text`);
        const text = buf.toString('utf8');
        if (!Buffer.from(text, 'utf8').equals(buf)) throw new SkillSetError(`${fAbs}: not a text file (not UTF-8)`);
        const tp = textProblem(text);
        if (tp) throw new SkillSetError(`${fAbs}: ${tp}`);
        files.push({ path: fRel, text });
      }
    };
    walk(join(root, e.name), '', 0);
    if (!files.some((f) => f.path === 'SKILL.md')) throw new SkillSetError(`${join(root, e.name)} has no SKILL.md (each folder in ${root} is a skill)`);
    skills.push({ name: e.name, files });
  }
  const set = { skills };
  const p = skillSetProblem(set);
  if (p) throw new SkillSetError(`${root}: ${p}`);
  return set;
}
