import { execFile } from 'node:child_process';
import { closeSync, createReadStream, lstatSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { createInterface } from 'node:readline';
import { Type, type Static } from '@sinclair/typebox';
import {
  WORKSPACE_LIMITS,
  DiffHunk,
  clampInt,
  clipDiffLine,
  contentToCreateHunks,
  expandHomePath,
  isSecretShapedPath,
  normalizeScopedRecordPath,
  paginateDiffFiles,
  parseUnifiedDiff,
  resolveScopedPath,
  sanitizeDiffFilePatch,
  shortenToHome,
  withinRealRoot,
  type DiffFilePatch,
} from './workspace-files.js';

const EMPTY_TREE_HASH = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const BINARY_PROBE_BYTES = 8192;
const CHECK_IGNORE_CHUNK = 500;

/** Slice `text` to at most `maxBytes` UTF-8 bytes without splitting a multibyte code point. */
function sliceUtf8Bytes(text: string, maxBytes: number): string {
  const buf = Buffer.from(text, 'utf8');
  if (buf.length <= maxBytes) return text;
  let end = maxBytes;
  // Walk back past trailing UTF-8 continuation bytes (10xxxxxx).
  let cont = 0;
  while (end > 0 && cont < 3 && (buf[end - 1]! & 0xc0) === 0x80) {
    end--;
    cont++;
  }
  // If the byte at `end - 1` is a multibyte lead byte whose full sequence exceeds `maxBytes`, trim it too.
  if (end > 0 && (buf[end - 1]! & 0x80) !== 0) {
    const lead = buf[end - 1]!;
    const seqLen = (lead & 0xe0) === 0xc0 ? 2 : (lead & 0xf0) === 0xe0 ? 3 : (lead & 0xf8) === 0xf0 ? 4 : 1;
    if (end - 1 + seqLen > maxBytes) end--;
  }
  return buf.subarray(0, Math.max(0, end)).toString('utf8');
}

function mapFsError(err: unknown, fallbackMessage: string): WorkspaceOpError {
  const code = (err as NodeJS.ErrnoException | undefined)?.code;
  if (code === 'ENOENT') return { ok: false, code: 'not_found', message: fallbackMessage };
  if (code === 'ENOTDIR') return { ok: false, code: 'not_a_directory', message: fallbackMessage };
  if (code === 'EISDIR') return { ok: false, code: 'not_a_file', message: fallbackMessage };
  return { ok: false, code: 'failed', message: fallbackMessage };
}

// ---- Schemas (SI-10) -------------------------------------------------------

export const GitFileStatusKind = Type.Union([
  Type.Literal('added'),
  Type.Literal('modified'),
  Type.Literal('deleted'),
  Type.Literal('renamed'),
  Type.Literal('copied'),
  Type.Literal('untracked'),
  Type.Literal('conflicted'),
]);
export type GitFileStatusKind = Static<typeof GitFileStatusKind>;

export const SessionGitStatusEntry = Type.Object({
  path: Type.String({ maxLength: WORKSPACE_LIMITS.maxPathChars }),
  fromPath: Type.Optional(Type.String({ maxLength: WORKSPACE_LIMITS.maxPathChars })),
  index: Type.String({ maxLength: 4 }),
  worktree: Type.String({ maxLength: 4 }),
  status: GitFileStatusKind,
  changed: Type.Boolean(),
  secret: Type.Optional(Type.Literal(true)),
});
export type SessionGitStatusEntry = Static<typeof SessionGitStatusEntry>;

export const SessionGitStatusAnswer = Type.Union([
  Type.Object({
    isGit: Type.Literal(false),
    reason: Type.Union([Type.Literal('not_a_git_repo'), Type.Literal('git_unavailable')]),
  }),
  Type.Object({
    isGit: Type.Literal(true),
    branch: Type.Optional(Type.String()),
    head: Type.Optional(Type.String()),
    ahead: Type.Optional(Type.Integer({ minimum: 0 })),
    behind: Type.Optional(Type.Integer({ minimum: 0 })),
    entries: Type.Array(SessionGitStatusEntry),
    total: Type.Integer({ minimum: 0 }),
    truncated: Type.Boolean(),
    nextCursor: Type.Optional(Type.String()),
  }),
]);
export type SessionGitStatusAnswer = Static<typeof SessionGitStatusAnswer>;

export const GitDiffScope = Type.Union([Type.Literal('head'), Type.Literal('staged'), Type.Literal('unstaged')]);
export type GitDiffScope = Static<typeof GitDiffScope>;

export const SessionGitDiffAnswer = Type.Union([
  Type.Object({
    isGit: Type.Literal(false),
    reason: Type.Union([Type.Literal('not_a_git_repo'), Type.Literal('git_unavailable')]),
  }),
  Type.Object({
    isGit: Type.Literal(true),
    path: Type.String({ maxLength: WORKSPACE_LIMITS.maxPathChars }),
    scope: GitDiffScope,
    status: Type.Union([
      Type.Literal('added'),
      Type.Literal('modified'),
      Type.Literal('deleted'),
      Type.Literal('renamed'),
      Type.Literal('untracked'),
      Type.Literal('clean'),
    ]),
    fromPath: Type.Optional(Type.String({ maxLength: WORKSPACE_LIMITS.maxPathChars })),
    binary: Type.Optional(Type.Literal(true)),
    oversized: Type.Optional(Type.Literal(true)),
    size: Type.Optional(Type.Integer({ minimum: 0 })),
    secret: Type.Optional(Type.Literal(true)),
    redacted: Type.Optional(Type.Literal('secret')),
    added: Type.Optional(Type.Integer({ minimum: 0 })),
    removed: Type.Optional(Type.Integer({ minimum: 0 })),
    hunks: Type.Array(DiffHunk),
    truncated: Type.Boolean(),
    nextCursor: Type.Optional(Type.String()),
  }),
]);
export type SessionGitDiffAnswer = Static<typeof SessionGitDiffAnswer>;

export const FsEntryKind = Type.Union([
  Type.Literal('file'),
  Type.Literal('dir'),
  Type.Literal('symlink'),
  Type.Literal('other'),
]);
export type FsEntryKind = Static<typeof FsEntryKind>;

export const SessionFsEntry = Type.Object({
  name: Type.String({ maxLength: 512 }),
  path: Type.String({ maxLength: WORKSPACE_LIMITS.maxPathChars }),
  kind: FsEntryKind,
  size: Type.Optional(Type.Integer({ minimum: 0 })),
  mtimeMs: Type.Optional(Type.Integer({ minimum: 0 })),
  ignored: Type.Boolean(),
  changed: Type.Boolean(),
  secret: Type.Optional(Type.Literal(true)),
  symlinkTargetOutside: Type.Optional(Type.Literal(true)),
});
export type SessionFsEntry = Static<typeof SessionFsEntry>;

export const SessionFsListAnswer = Type.Object({
  path: Type.String({ maxLength: WORKSPACE_LIMITS.maxPathChars }),
  extraDirs: Type.Optional(Type.Array(Type.String({ maxLength: WORKSPACE_LIMITS.maxPathChars }))),
  entries: Type.Array(SessionFsEntry),
  truncated: Type.Boolean(),
  nextCursor: Type.Optional(Type.String()),
});
export type SessionFsListAnswer = Static<typeof SessionFsListAnswer>;

export const SessionFsReadAnswer = Type.Union([
  Type.Object({
    path: Type.String({ maxLength: WORKSPACE_LIMITS.maxPathChars }),
    kind: Type.Literal('text'),
    size: Type.Integer({ minimum: 0 }),
    mtimeMs: Type.Integer({ minimum: 0 }),
    startLine: Type.Integer({ minimum: 1 }),
    endLine: Type.Integer({ minimum: 0 }),
    content: Type.String(),
    truncated: Type.Boolean(),
    nextStartLine: Type.Optional(Type.Integer({ minimum: 1 })),
    secret: Type.Optional(Type.Literal(true)),
  }),
  Type.Object({
    path: Type.String({ maxLength: WORKSPACE_LIMITS.maxPathChars }),
    kind: Type.Literal('bytes'),
    size: Type.Integer({ minimum: 0 }),
    mtimeMs: Type.Integer({ minimum: 0 }),
    mime: Type.String({ maxLength: 128 }),
    offset: Type.Integer({ minimum: 0 }),
    base64: Type.String({ maxLength: Math.ceil(WORKSPACE_LIMITS.maxReadChunkBytes / 3) * 4 }),
    eof: Type.Boolean(),
    secret: Type.Optional(Type.Literal(true)),
  }),
  Type.Object({
    path: Type.String({ maxLength: WORKSPACE_LIMITS.maxPathChars }),
    kind: Type.Literal('binary'),
    size: Type.Integer({ minimum: 0 }),
    mtimeMs: Type.Integer({ minimum: 0 }),
  }),
  Type.Object({
    path: Type.String({ maxLength: WORKSPACE_LIMITS.maxPathChars }),
    kind: Type.Literal('oversized'),
    size: Type.Integer({ minimum: 0 }),
    mtimeMs: Type.Integer({ minimum: 0 }),
    maxBytes: Type.Integer({ minimum: 1 }),
  }),
  Type.Object({
    path: Type.String({ maxLength: WORKSPACE_LIMITS.maxPathChars }),
    kind: Type.Literal('secret'),
    size: Type.Integer({ minimum: 0 }),
    mtimeMs: Type.Integer({ minimum: 0 }),
    secret: Type.Literal(true),
  }),
]);
export type SessionFsReadAnswer = Static<typeof SessionFsReadAnswer>;

export const SessionFsFindAnswer = Type.Object({
  path: Type.String({ maxLength: WORKSPACE_LIMITS.maxPathChars }),
  entries: Type.Array(SessionFsEntry),
  truncated: Type.Boolean(),
  nextCursor: Type.Optional(Type.String()),
});
export type SessionFsFindAnswer = Static<typeof SessionFsFindAnswer>;

// ---- Query argument interfaces ---------------------------------------------

export interface SessionGitStatusQuery {
  sessionKey: string;
  limit?: number;
  cursor?: string;
}

export interface SessionGitDiffQuery {
  sessionKey: string;
  path: string;
  scope?: GitDiffScope;
  cursor?: string;
  maxLines?: number;
  maxBytes?: number;
}

export interface SessionFsListQuery {
  sessionKey: string;
  path?: string;
  includeIgnored?: boolean;
  limit?: number;
  cursor?: string;
}

export interface SessionFsReadQuery {
  sessionKey: string;
  /** Request a single read beyond the workspace. The host decides from the authenticated origin. */
  outside?: true;
  /** A resource requested automatically by a preview of this document. */
  assetOf?: string;
  path: string;
  startLine?: number;
  maxLines?: number;
  maxBytes?: number;
  /** `'bytes'`: raw chunk `[offset, offset+maxBytes)` base64-encoded (answer kind `bytes`). */
  as?: 'bytes';
  offset?: number;
}

export interface SessionFsFindQuery {
  sessionKey: string;
  query?: string;
  glob?: string;
  path?: string;
  maxDepth?: number;
  includeIgnored?: boolean;
  limit?: number;
  cursor?: string;
}

export type WorkspaceOpError = { ok: false; code: 'invalid_path' | 'outside_scope' | 'not_found' | 'not_a_file' | 'not_a_directory' | 'failed'; message: string };

// ---- Git subprocess helper (read-only, no shell, no ext diff) --------------

function runGit(
  cwd: string,
  args: readonly string[],
  opts: { stdin?: Buffer; maxBuffer?: number; literalPathspecs?: boolean } = {},
): Promise<{ ok: true; stdout: Buffer } | { ok: false; enoent: boolean; maxBufferExceeded: boolean; code: number | null; stderr: string }> {
  return new Promise((resolve) => {
    const child = execFile(
      'git',
      [
        '--no-pager',
        ...(opts.literalPathspecs === false ? [] : ['--literal-pathspecs']),
        '-c',
        'core.quotePath=false',
        '-c',
        'core.fsmonitor=false',
        '-c',
        'diff.mnemonicPrefix=false',
        '-c',
        'diff.noprefix=false',
        '-c',
        'diff.external=',
        ...args,
      ],
      {
        cwd,
        timeout: WORKSPACE_LIMITS.gitTimeoutMs,
        maxBuffer: opts.maxBuffer ?? 8 * 1024 * 1024,
        encoding: 'buffer',
        env: { ...process.env, GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0' },
      },
      (err, stdout, stderr) => {
        if (err) {
          const e = err as NodeJS.ErrnoException & { code?: string | number };
          const enoent = e.code === 'ENOENT';
          const maxBufferExceeded = e.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
          resolve({
            ok: false,
            enoent,
            maxBufferExceeded,
            code: typeof e.code === 'number' ? e.code : null,
            stderr: Buffer.isBuffer(stderr) ? stderr.toString('utf8') : String(stderr ?? ''),
          });
          return;
        }
        resolve({ ok: true, stdout: Buffer.isBuffer(stdout) ? stdout : Buffer.from(String(stdout)) });
      },
    );
    if (opts.stdin && child.stdin) {
      child.stdin.on('error', () => {});
      child.stdin.end(opts.stdin);
    }
  });
}

async function detectGitRepo(realCwd: string): Promise<
  | { isGit: true; topLevel: string; cwdPrefix: string }
  | { isGit: false; reason: 'not_a_git_repo' | 'git_unavailable' }
> {
  const res = await runGit(realCwd, ['rev-parse', '--show-toplevel']);
  if (!res.ok) return { isGit: false, reason: res.enoent ? 'git_unavailable' : 'not_a_git_repo' };
  const rawTop = res.stdout.toString('utf8').trim();
  if (!rawTop) return { isGit: false, reason: 'not_a_git_repo' };
  let topLevel: string;
  try {
    topLevel = realpathSync(rawTop);
  } catch {
    topLevel = rawTop;
  }
  const rel = relative(topLevel, realCwd).split(sep).join('/');
  const cwdPrefix = rel && rel !== '.' && !rel.startsWith('..') ? rel : '';
  return { isGit: true, topLevel, cwdPrefix };
}

function stripCwdPrefix(repoRelPath: string, cwdPrefix: string): string | undefined {
  const clean = repoRelPath.replace(/\\/g, '/').replace(/^\.\//, '');
  if (!cwdPrefix) return clean;
  if (clean === cwdPrefix) return '.';
  if (clean.startsWith(`${cwdPrefix}/`)) return clean.slice(cwdPrefix.length + 1);
  return undefined;
}

function toRepoRelPath(cwdRelPath: string, cwdPrefix: string): string {
  const clean = cwdRelPath.replace(/\\/g, '/').replace(/^\.\//, '');
  if (!cwdPrefix) return clean;
  return clean === '.' || clean === '' ? cwdPrefix : `${cwdPrefix}/${clean}`;
}

function classifyPorcelainStatus(index: string, worktree: string, kind: '1' | '2' | 'u' | '?'): GitFileStatusKind {
  if (kind === '?') return 'untracked';
  if (kind === 'u') return 'conflicted';
  if (kind === '2') return index === 'C' || worktree === 'C' ? 'copied' : 'renamed';
  if (index === 'A') return 'added';
  if (index === 'D' || worktree === 'D') return 'deleted';
  if (index === 'R' || worktree === 'R') return 'renamed';
  if (index === 'C' || worktree === 'C') return 'copied';
  return 'modified';
}

function isChangedPath(relPath: string, isDir: boolean, changedPaths: ReadonlySet<string>): boolean {
  if (changedPaths.size === 0) return false;
  if (changedPaths.has(relPath)) return true;
  if (isDir) {
    const prefix = relPath === '.' || relPath === '' ? '' : `${relPath}/`;
    for (const p of changedPaths) {
      if (!prefix || p.startsWith(prefix)) return true;
    }
  }
  return false;
}

function parseOffsetCursor(cursor?: string): number {
  if (!cursor) return 0;
  const m = /^o:(\d+)$/.exec(cursor.trim());
  if (!m) return 0;
  return Math.max(0, Number.parseInt(m[1]!, 10));
}

function formatOffsetCursor(offset: number): string {
  return `o:${offset}`;
}

/**
 * Read live working-tree git status inside session `cwd` (feature `session.git`, SI-10).
 * Non-git directories return `{ isGit: false, reason: 'not_a_git_repo' }`.
 */
export async function workspaceGitStatus(opts: {
  cwd: string;
  limit?: number;
  cursor?: string;
  changedPaths?: ReadonlySet<string>;
  home?: string;
}): Promise<{ ok: true; value: SessionGitStatusAnswer } | WorkspaceOpError> {
  const scoped = resolveScopedPath('.', opts.cwd, [], { home: opts.home });
  if (!scoped.ok) return scoped;
  const repo = await detectGitRepo(scoped.realPath);
  if (!repo.isGit) return { ok: true, value: repo };

  const res = await runGit(scoped.realPath, [
    'status',
    '--porcelain=v2',
    '-z',
    '--branch',
    '--untracked-files=all',
    '--',
    '.',
  ]);
  if (!res.ok) {
    return { ok: false, code: 'failed', message: res.stderr.trim() || 'git status failed' };
  }

  const tokens = res.stdout.toString('utf8').split('\0');
  let branch: string | undefined;
  let head: string | undefined;
  let ahead: number | undefined;
  let behind: number | undefined;
  const entries: SessionGitStatusEntry[] = [];
  const changed = opts.changedPaths ?? new Set<string>();

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i]!;
    if (!tok) continue;
    if (tok.startsWith('# branch.oid ')) {
      const v = tok.slice('# branch.oid '.length).trim();
      if (v && v !== '(initial)') head = v;
      continue;
    }
    if (tok.startsWith('# branch.head ')) {
      const v = tok.slice('# branch.head '.length).trim();
      if (v) branch = v;
      continue;
    }
    if (tok.startsWith('# branch.ab ')) {
      const m = /^\+(\d+)\s+-(\d+)$/.exec(tok.slice('# branch.ab '.length).trim());
      if (m) {
        ahead = Number.parseInt(m[1]!, 10);
        behind = Number.parseInt(m[2]!, 10);
      }
      continue;
    }
    if (tok.startsWith('# ')) continue;

    if (tok.startsWith('? ')) {
      const repoPath = tok.slice(2);
      const rel = stripCwdPrefix(repoPath, repo.cwdPrefix);
      if (!rel) continue;
      const secret = isSecretShapedPath(rel);
      entries.push({
        path: rel,
        index: '?',
        worktree: '?',
        status: 'untracked',
        changed: isChangedPath(rel, false, changed),
        ...(secret ? { secret: true as const } : {}),
      });
      continue;
    }

    if (tok.startsWith('1 ')) {
      // `1 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <path>`
      const xy = tok.slice(2, 4);
      const parts = tok.split(' ');
      if (parts.length < 9) continue;
      const repoPath = parts.slice(8).join(' ');
      const rel = stripCwdPrefix(repoPath, repo.cwdPrefix);
      if (!rel) continue;
      const index = xy[0] ?? '.';
      const worktree = xy[1] ?? '.';
      const secret = isSecretShapedPath(rel);
      entries.push({
        path: rel,
        index,
        worktree,
        status: classifyPorcelainStatus(index, worktree, '1'),
        changed: isChangedPath(rel, false, changed),
        ...(secret ? { secret: true as const } : {}),
      });
      continue;
    }

    if (tok.startsWith('2 ')) {
      // `2 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <X><score> <path>\0<origPath>\0`
      const xy = tok.slice(2, 4);
      const parts = tok.split(' ');
      const origRepoPath = tokens[i + 1];
      i++; // consume origPath token
      if (parts.length < 10) continue;
      const repoPath = parts.slice(9).join(' ');
      const rel = stripCwdPrefix(repoPath, repo.cwdPrefix);
      if (!rel) continue;
      const origRel = origRepoPath ? stripCwdPrefix(origRepoPath, repo.cwdPrefix) : undefined;
      const index = xy[0] ?? '.';
      const worktree = xy[1] ?? '.';
      const secret =
        isSecretShapedPath(rel) ||
        (origRel !== undefined && isSecretShapedPath(origRel)) ||
        (origRepoPath !== undefined && isSecretShapedPath(origRepoPath));
      entries.push({
        path: rel,
        ...(origRel ? { fromPath: origRel } : {}),
        index,
        worktree,
        status: classifyPorcelainStatus(index, worktree, '2'),
        changed: isChangedPath(rel, false, changed) || (origRel !== undefined && isChangedPath(origRel, false, changed)),
        ...(secret ? { secret: true as const } : {}),
      });
      continue;
    }

    if (tok.startsWith('u ')) {
      // `u <XY> <sub> <m1> <m2> <m3> <mW> <h1> <h2> <h3> <path>`
      const xy = tok.slice(2, 4);
      const parts = tok.split(' ');
      if (parts.length < 11) continue;
      const repoPath = parts.slice(10).join(' ');
      const rel = stripCwdPrefix(repoPath, repo.cwdPrefix);
      if (!rel) continue;
      const secret = isSecretShapedPath(rel);
      entries.push({
        path: rel,
        index: xy[0] ?? 'U',
        worktree: xy[1] ?? 'U',
        status: 'conflicted',
        changed: isChangedPath(rel, false, changed),
        ...(secret ? { secret: true as const } : {}),
      });
    }
  }

  const limit = clampInt(opts.limit, WORKSPACE_LIMITS.defaultGitStatusLimit, 1, WORKSPACE_LIMITS.maxGitStatusLimit);
  const offset = parseOffsetCursor(opts.cursor);
  const page = entries.slice(offset, offset + limit);
  const truncated = offset + page.length < entries.length;
  return {
    ok: true,
    value: {
      isGit: true,
      ...(branch ? { branch } : {}),
      ...(head ? { head } : {}),
      ...(ahead !== undefined ? { ahead } : {}),
      ...(behind !== undefined ? { behind } : {}),
      entries: page,
      total: entries.length,
      truncated,
      ...(truncated ? { nextCursor: formatOffsetCursor(offset + page.length) } : {}),
    },
  };
}

/** Detect binary content by inspecting at most the first 8 KiB (never reading whole large files). */
export function probeBinaryBuffer(buf: Buffer): boolean {
  if (buf.length === 0) return false;
  let ctrl = 0;
  for (let i = 0; i < buf.length; i++) {
    const b = buf[i]!;
    if (b === 0) return true;
    if (b < 0x09 || (b >= 0x0e && b <= 0x1f)) ctrl++;
  }
  if (ctrl / buf.length > 0.3) return true;
  // Validate UTF-8, trimming up to 3 trailing bytes in case an 8 KiB probe split a multibyte sequence.
  let end = buf.length;
  if (buf.length === BINARY_PROBE_BYTES) {
    let trim = 0;
    while (trim < 3 && end > 0 && (buf[end - 1]! & 0xc0) === 0x80) {
      end--;
      trim++;
    }
    if (end > 0 && (buf[end - 1]! & 0x80) !== 0 && (buf[end - 1]! & 0xc0) !== 0x80) {
      end--;
    }
  }
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(buf.subarray(0, end));
    return false;
  } catch {
    return true;
  }
}

function isBinaryFileProbe(realPath: string, size: number): boolean {
  if (size <= 0) return false;
  const fd = openSync(realPath, 'r');
  try {
    const len = Math.min(BINARY_PROBE_BYTES, size);
    const buf = Buffer.alloc(len);
    const n = readSync(fd, buf, 0, len, 0);
    return probeBinaryBuffer(buf.subarray(0, n));
  } finally {
    closeSync(fd);
  }
}

/**
 * Read the uncommitted working-tree diff of one file against HEAD (or staged/unstaged) inside
 * session `cwd` (feature `session.git`, SI-10). Handles renames, deletions, untracked files,
 * unborn HEAD, binary files, oversized untracked files, secrets, and non-git directories.
 */
export async function workspaceGitDiff(opts: {
  cwd: string;
  path: string;
  scope?: GitDiffScope;
  cursor?: string;
  maxLines?: number;
  maxBytes?: number;
  allowSecrets: boolean;
  home?: string;
}): Promise<{ ok: true; value: SessionGitDiffAnswer } | WorkspaceOpError> {
  const scope: GitDiffScope = opts.scope ?? 'head';
  const scoped = resolveScopedPath(opts.path, opts.cwd, [], { allowMissing: true, home: opts.home });
  if (!scoped.ok) return scoped;
  if (scoped.displayPath === '.') {
    return { ok: false, code: 'invalid_path', message: 'git diff requires a file path, not "."' };
  }
  const relPath = scoped.displayPath;

  // Never allow directory diffs (which would aggregate multiple files, including nested secret files).
  if (scoped.exists) {
    let targetStat;
    try {
      targetStat = lstatSync(scoped.realPath);
    } catch (err) {
      return mapFsError(err, `cannot stat ${relPath}`);
    }
    if (targetStat.isDirectory()) {
      return { ok: false, code: 'not_a_file', message: `${relPath} is a directory, not a file` };
    }
  }

  const cwdScoped = resolveScopedPath('.', opts.cwd, [], { home: opts.home });
  if (!cwdScoped.ok) return cwdScoped;
  const repo = await detectGitRepo(cwdScoped.realPath);
  if (!repo.isGit) return { ok: true, value: repo };

  const secretTarget = isSecretShapedPath(relPath);
  if (secretTarget && !opts.allowSecrets) {
    return {
      ok: true,
      value: {
        isGit: true,
        path: relPath,
        scope,
        status: 'modified',
        secret: true,
        redacted: 'secret',
        hunks: [],
        truncated: false,
      },
    };
  }

  // Check if the file is renamed in staged status so we can pass both old & new paths to `git diff -M`
  // and detect cross-cwd renames from secret-shaped files.
  let renameFrom: string | undefined;
  let renameFromRepo: string | undefined;
  const stRes = await runGit(cwdScoped.realPath, ['status', '--porcelain=v2', '-z', '--untracked-files=no', '--', '.']);
  if (stRes.ok) {
    const tokens = stRes.stdout.toString('utf8').split('\0');
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i]!;
      if (!tok.startsWith('2 ')) continue;
      const origRepo = tokens[i + 1];
      i++;
      const parts = tok.split(' ');
      if (parts.length < 10) continue;
      const curRel = stripCwdPrefix(parts.slice(9).join(' '), repo.cwdPrefix);
      if (curRel === relPath && origRepo) {
        renameFromRepo = origRepo;
        renameFrom = stripCwdPrefix(origRepo, repo.cwdPrefix);
        break;
      }
    }
  }
  const secretRenameFrom =
    (renameFrom !== undefined && isSecretShapedPath(renameFrom)) ||
    (renameFromRepo !== undefined && isSecretShapedPath(renameFromRepo));
  if (secretRenameFrom && !opts.allowSecrets) {
    return {
      ok: true,
      value: {
        isGit: true,
        path: relPath,
        ...(renameFrom ? { fromPath: renameFrom } : {}),
        scope,
        status: 'renamed',
        secret: true,
        redacted: 'secret',
        hunks: [],
        truncated: false,
      },
    };
  }

  // Handle untracked file when scope includes working tree (`head` or `unstaged`).
  if (scope !== 'staged' && scoped.exists) {
    const untrackRes = await runGit(cwdScoped.realPath, ['ls-files', '--others', '--exclude-standard', '--', relPath]);
    if (untrackRes.ok && untrackRes.stdout.toString('utf8').trim() !== '') {
      let st;
      try {
        st = lstatSync(scoped.realPath);
      } catch (err) {
        return mapFsError(err, `cannot stat ${relPath}`);
      }
      if (!st.isFile()) {
        return { ok: false, code: 'not_a_file', message: `${relPath} is not a regular file` };
      }
      if (st.size > WORKSPACE_LIMITS.maxTextFileBytes) {
        return {
          ok: true,
          value: {
            isGit: true,
            path: relPath,
            scope,
            status: 'untracked',
            oversized: true,
            size: st.size,
            ...(secretTarget ? { secret: true as const } : {}),
            hunks: [],
            truncated: false,
          },
        };
      }
      let isBin: boolean;
      try {
        isBin = isBinaryFileProbe(scoped.realPath, st.size);
      } catch (err) {
        return mapFsError(err, `cannot read ${relPath}`);
      }
      if (isBin) {
        return {
          ok: true,
          value: {
            isGit: true,
            path: relPath,
            scope,
            status: 'untracked',
            binary: true,
            size: st.size,
            ...(secretTarget ? { secret: true as const } : {}),
            hunks: [],
            truncated: false,
          },
        };
      }
      let text: string;
      try {
        text = readFileSync(scoped.realPath, 'utf8');
      } catch (err) {
        return mapFsError(err, `cannot read ${relPath}`);
      }
      const { hunks, added, removed } = contentToCreateHunks(text, 'create');
      const patch: DiffFilePatch = { path: relPath, op: 'create', added, removed, hunks };
      const paged = paginateDiffFiles([patch], { cursor: opts.cursor, maxLines: opts.maxLines, maxBytes: opts.maxBytes });
      const outPatch = paged.files[0];
      return {
        ok: true,
        value: {
          isGit: true,
          path: relPath,
          scope,
          status: 'untracked',
          size: st.size,
          ...(secretTarget ? { secret: true as const } : {}),
          added,
          removed,
          hunks: outPatch?.hunks ?? [],
          truncated: paged.truncated,
          ...(paged.nextCursor ? { nextCursor: paged.nextCursor } : {}),
        },
      };
    }
  }

  // Determine HEAD ref (empty tree on unborn repos).
  const headCheck = await runGit(cwdScoped.realPath, ['rev-parse', '--verify', 'HEAD']);
  const headRef = headCheck.ok ? 'HEAD' : EMPTY_TREE_HASH;
  const pathSpecs = renameFrom ? [renameFrom, relPath] : [relPath];
  const diffArgs =
    scope === 'staged'
      ? ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '-M', '--cached', headRef, '--', ...pathSpecs]
      : scope === 'unstaged'
        ? ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '-M', '--', ...pathSpecs]
        : ['diff', '--no-ext-diff', '--no-textconv', '--no-color', '-M', headRef, '--', ...pathSpecs];

  const diffRes = await runGit(cwdScoped.realPath, diffArgs, { maxBuffer: 16 * 1024 * 1024 });
  if (!diffRes.ok) {
    if (diffRes.maxBufferExceeded) {
      let size: number | undefined;
      if (scoped.exists) {
        try {
          size = statSync(scoped.realPath).size;
        } catch {
          // ignore
        }
      }
      return {
        ok: true,
        value: {
          isGit: true,
          path: relPath,
          ...(renameFrom ? { fromPath: renameFrom } : {}),
          scope,
          status: renameFrom ? 'renamed' : 'modified',
          oversized: true,
          ...(size !== undefined ? { size } : {}),
          ...(secretTarget || secretRenameFrom ? { secret: true as const } : {}),
          hunks: [],
          truncated: false,
        },
      };
    }
    return { ok: false, code: 'failed', message: diffRes.stderr.trim() || 'git diff failed' };
  }
  const rawDiff = diffRes.stdout.toString('utf8');
  if (!rawDiff.trim()) {
    return {
      ok: true,
      value: {
        isGit: true,
        path: relPath,
        scope,
        status: 'clean',
        ...(secretTarget ? { secret: true as const } : {}),
        hunks: [],
        truncated: false,
      },
    };
  }

  const parsed = parseUnifiedDiff(rawDiff, relPath, 'edit');
  const repoTarget = toRepoRelPath(relPath, repo.cwdPrefix);
  // Require an exact scoped path match — never fall back to `parsed[0]`.
  const hit = parsed.find((p) => p.path === repoTarget || stripCwdPrefix(p.path, repo.cwdPrefix) === relPath);
  if (!hit) {
    return {
      ok: true,
      value: {
        isGit: true,
        path: relPath,
        scope,
        status: 'clean',
        ...(secretTarget ? { secret: true as const } : {}),
        hunks: [],
        truncated: false,
      },
    };
  }

  const status =
    hit.op === 'move'
      ? 'renamed'
      : hit.op === 'create'
        ? 'added'
        : hit.op === 'delete'
          ? 'deleted'
          : 'modified';
  const fromPath = hit.fromPath ? (stripCwdPrefix(hit.fromPath, repo.cwdPrefix) ?? renameFrom) : renameFrom;
  const hitRel = stripCwdPrefix(hit.path, repo.cwdPrefix);
  const anySecret =
    secretTarget ||
    secretRenameFrom ||
    isSecretShapedPath(hit.path) ||
    (hitRel !== undefined && isSecretShapedPath(hitRel)) ||
    (fromPath !== undefined && isSecretShapedPath(fromPath)) ||
    (hit.fromPath !== undefined && isSecretShapedPath(hit.fromPath));
  if (anySecret && !opts.allowSecrets) {
    return {
      ok: true,
      value: {
        isGit: true,
        path: relPath,
        ...(fromPath ? { fromPath } : {}),
        scope,
        status,
        secret: true,
        redacted: 'secret',
        hunks: [],
        truncated: false,
      },
    };
  }

  if (hit.binary) {
    let size: number | undefined;
    if (scoped.exists) {
      try {
        size = statSync(scoped.realPath).size;
      } catch {
        // ignore
      }
    }
    return {
      ok: true,
      value: {
        isGit: true,
        path: relPath,
        ...(fromPath ? { fromPath } : {}),
        scope,
        status,
        binary: true,
        ...(size !== undefined ? { size } : {}),
        ...(anySecret ? { secret: true as const } : {}),
        hunks: [],
        truncated: false,
      },
    };
  }

  const paged = paginateDiffFiles([{ ...hit, path: relPath }], {
    cursor: opts.cursor,
    maxLines: opts.maxLines,
    maxBytes: opts.maxBytes,
  });
  return {
    ok: true,
    value: {
      isGit: true,
      path: relPath,
      ...(fromPath ? { fromPath } : {}),
      scope,
      status,
      ...(anySecret ? { secret: true as const } : {}),
      ...(hit.added !== undefined ? { added: hit.added } : {}),
      ...(hit.removed !== undefined ? { removed: hit.removed } : {}),
      hunks: paged.files[0]?.hunks ?? [],
      truncated: paged.truncated,
      ...(paged.nextCursor ? { nextCursor: paged.nextCursor } : {}),
    },
  };
}

// ---- Batched gitignore check -----------------------------------------------

async function gitCheckIgnoreBatch(realCwd: string, relPaths: readonly string[]): Promise<Set<string>> {
  const ignored = new Set<string>();
  if (relPaths.length === 0) return ignored;
  for (let i = 0; i < relPaths.length; i += CHECK_IGNORE_CHUNK) {
    const chunk = relPaths.slice(i, i + CHECK_IGNORE_CHUNK);
    const stdin = Buffer.from(chunk.join('\0') + '\0', 'utf8');
    const res = await runGit(realCwd, ['check-ignore', '-z', '--stdin'], { stdin, literalPathspecs: false });
    // git check-ignore exits 1 when none of the paths are ignored (not an error).
    if (res.ok) {
      for (const p of res.stdout.toString('utf8').split('\0')) {
        if (p) ignored.add(p.replace(/\\/g, '/').replace(/\/+$/, ''));
      }
    }
  }
  return ignored;
}

// ---- Workspace FS: list, read, find (SI-10) --------------------------------

function allowedRealRoots(cwd: string, extraDirs: readonly string[], home: string): string[] {
  const roots: string[] = [];
  for (const d of [cwd, ...extraDirs]) {
    if (!d) continue;
    try {
      const exp = d === '~' ? home : d.startsWith('~/') ? `${home.replace(/\/+$/, '')}${d.slice(1)}` : d;
      const r = realpathSync(exp);
      if (!roots.includes(r)) roots.push(r);
    } catch {
      // skip missing
    }
  }
  return roots;
}

/**
 * List one directory inside session `cwd` + `extraDirs` (feature `session.fs`, SI-10).
 * Read-only; never follows symlinks escaping scope; annotates `ignored`, `changed`, and `secret`.
 */
export async function workspaceFsList(opts: {
  cwd: string;
  extraDirs?: readonly string[];
  path?: string;
  includeIgnored?: boolean;
  limit?: number;
  cursor?: string;
  changedPaths?: ReadonlySet<string>;
  home?: string;
}): Promise<{ ok: true; value: SessionFsListAnswer } | WorkspaceOpError> {
  const home = opts.home ?? homedir();
  const extraDirs = opts.extraDirs ?? [];
  const scoped = resolveScopedPath(opts.path ?? '.', opts.cwd, extraDirs, { home });
  if (!scoped.ok) return scoped;
  let dirStat;
  try {
    dirStat = statSync(scoped.realPath);
  } catch {
    return { ok: false, code: 'not_found', message: `directory not found: ${opts.path ?? '.'}` };
  }
  if (!dirStat.isDirectory()) {
    return { ok: false, code: 'not_a_directory', message: `${scoped.displayPath} is not a directory` };
  }

  const roots = allowedRealRoots(opts.cwd, extraDirs, home);
  let rawNames: string[];
  try {
    rawNames = readdirSync(scoped.realPath);
  } catch (err) {
    return mapFsError(err, `cannot read directory: ${scoped.displayPath}`);
  }
  const isGitDir = scoped.rootIndex === 0 ? (await detectGitRepo(roots[0]!)).isGit : false;

  const candidates: Array<{
    name: string;
    path: string;
    gitRel?: string;
    kind: SessionFsEntry['kind'];
    size?: number;
    mtimeMs?: number;
    symlinkTargetOutside?: true;
  }> = [];

  for (const name of rawNames) {
    if (!name || name.includes('\0')) continue;
    const full = join(scoped.realPath, name);
    let lst;
    try {
      lst = lstatSync(full);
    } catch {
      continue;
    }
    let kind: SessionFsEntry['kind'] = 'other';
    let size: number | undefined;
    let symlinkTargetOutside: true | undefined;
    if (lst.isDirectory()) kind = 'dir';
    else if (lst.isFile()) {
      kind = 'file';
      size = lst.size;
    } else if (lst.isSymbolicLink()) {
      kind = 'symlink';
      try {
        const targetReal = realpathSync(full);
        if (!roots.some((r) => withinRealRoot(targetReal, r))) {
          symlinkTargetOutside = true;
        }
      } catch {
        symlinkTargetOutside = true;
      }
    }

    const displayPath =
      scoped.rootIndex === 0
        ? scoped.displayPath === '.'
          ? name
          : `${scoped.displayPath}/${name}`
        : shortenToHome(full, home);
    const gitRel = scoped.rootIndex === 0 ? displayPath : undefined;
    candidates.push({
      name: name.slice(0, 512),
      path: displayPath.slice(0, WORKSPACE_LIMITS.maxPathChars),
      ...(gitRel ? { gitRel } : {}),
      kind,
      ...(size !== undefined ? { size } : {}),
      mtimeMs: Math.max(0, Math.floor(lst.mtimeMs)),
      ...(symlinkTargetOutside ? { symlinkTargetOutside } : {}),
    });
  }

  const ignoredSet = isGitDir
    ? await gitCheckIgnoreBatch(
        roots[0]!,
        candidates.map((c) => c.gitRel!).filter(Boolean),
      )
    : new Set<string>();

  const changed = opts.changedPaths ?? new Set<string>();
  const includeIgnored = opts.includeIgnored !== false;

  const entries: SessionFsEntry[] = [];
  for (const c of candidates) {
    const ignored = c.gitRel !== undefined ? ignoredSet.has(c.gitRel) : false;
    if (!includeIgnored && ignored) continue;
    const secret = isSecretShapedPath(c.path);
    entries.push({
      name: c.name,
      path: c.path,
      kind: c.kind,
      ...(c.size !== undefined ? { size: c.size } : {}),
      ...(c.mtimeMs !== undefined ? { mtimeMs: c.mtimeMs } : {}),
      ignored,
      changed: isChangedPath(c.path, c.kind === 'dir', changed),
      ...(secret ? { secret: true as const } : {}),
      ...(c.symlinkTargetOutside ? { symlinkTargetOutside: true as const } : {}),
    });
  }

  // Sort directories first, then alphabetically by name.
  entries.sort((a, b) => {
    const ad = a.kind === 'dir' ? 0 : 1;
    const bd = b.kind === 'dir' ? 0 : 1;
    if (ad !== bd) return ad - bd;
    return a.name.localeCompare(b.name);
  });

  const limit = clampInt(opts.limit, WORKSPACE_LIMITS.defaultListLimit, 1, WORKSPACE_LIMITS.maxListLimit);
  const offset = parseOffsetCursor(opts.cursor);
  const page = entries.slice(offset, offset + limit);
  const truncated = offset + page.length < entries.length;
  const extraDisplay =
    scoped.displayPath === '.' && roots.length > 1
      ? roots.slice(1).map((r) => shortenToHome(r, home))
      : undefined;

  return {
    ok: true,
    value: {
      path: scoped.displayPath,
      ...(extraDisplay?.length ? { extraDirs: extraDisplay } : {}),
      entries: page,
      truncated,
      ...(truncated ? { nextCursor: formatOffsetCursor(offset + page.length) } : {}),
    },
  };
}

const MIME_BY_EXT: Readonly<Record<string, string>> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif',
  bmp: 'image/bmp', ico: 'image/x-icon', svg: 'image/svg+xml', html: 'text/html', htm: 'text/html', css: 'text/css',
  js: 'text/javascript', json: 'application/json', pdf: 'application/pdf', woff: 'font/woff', woff2: 'font/woff2',
  mp4: 'video/mp4', webm: 'video/webm', mp3: 'audio/mpeg', wav: 'audio/wav',
};

/** MIME type from the file extension (`session.fs.read` with `as: 'bytes'`); unknown → `application/octet-stream`. */
export function mimeForPath(p: string): string {
  const base = p.slice(p.lastIndexOf('/') + 1);
  const dot = base.lastIndexOf('.');
  const ext = dot >= 0 ? base.slice(dot + 1).toLowerCase() : '';
  return Object.hasOwn(MIME_BY_EXT, ext) ? MIME_BY_EXT[ext]! : 'application/octet-stream';
}

function readByteRange(realPath: string, offset: number, n: number): Buffer {
  const fd = openSync(realPath, 'r');
  try {
    const buf = Buffer.alloc(n);
    let got = 0;
    while (got < n) {
      const r = readSync(fd, buf, got, n - got, offset + got);
      if (r <= 0) break;
      got += r;
    }
    return buf.subarray(0, got);
  } finally {
    closeSync(fd);
  }
}

/**
 * Read one file in bounded ranges inside the session or authorized owner roots
 * (feature `session.fs`, SI-10). Binary, oversized (>4 MiB), and blocked secret files return
 * metadata (`kind`, `size`, `mtimeMs`) only. With `as: 'bytes'` one chunk (<= 1 MiB) of any in-scope
 * file up to 32 MiB is returned base64-encoded (secret-shaped files stay `secret` unless `allowSecrets`).
 */
export async function workspaceFsRead(opts: {
  cwd: string;
  extraDirs?: readonly string[];
  path: string;
  startLine?: number;
  maxLines?: number;
  maxBytes?: number;
  as?: 'bytes';
  offset?: number;
  allowSecrets: boolean;
  /** Additional roots for one owner read, set by the local host or executor, never by the client. */
  outsideRoots?: readonly string[];
  assetOf?: string;
  home?: string;
}): Promise<{ ok: true; value: SessionFsReadAnswer } | WorkspaceOpError> {
  const home = opts.home ?? homedir();
  const extra = opts.extraDirs ?? [];
  function resolveRead(path: string) {
    if (!opts.outsideRoots?.length || typeof path !== 'string') return resolveScopedPath(path, opts.cwd, extra, { home });
    // As with executor placement, check both the requested path and the resolved file.
    const candidate = resolve(expandHomePath(opts.cwd, home), expandHomePath(path.trim(), home));
    const roots = opts.outsideRoots.filter((root) => withinRealRoot(candidate, root));
    return resolveScopedPath(path, opts.cwd, [...extra, ...roots], { home });
  }
  // A document's automatic dependencies can use its real directory and the normal
  // workspace. A symlink in a report cannot silently turn into another owner read.
  let scoped = resolveRead(opts.path);
  if (scoped.ok && opts.assetOf !== undefined && opts.outsideRoots?.length) {
    const doc = resolveRead(opts.assetOf);
    if (!doc.ok) return doc;
    if (!withinRealRoot(scoped.realPath, dirname(doc.realPath))) {
      scoped = resolveScopedPath(opts.path, opts.cwd, extra, { home });
    }
  }
  if (!scoped.ok) return scoped;

  let st;
  try {
    st = statSync(scoped.realPath);
  } catch {
    return { ok: false, code: 'not_found', message: `file not found: ${opts.path}` };
  }
  if (!st.isFile()) {
    return { ok: false, code: 'not_a_file', message: `${scoped.displayPath} is not a regular file` };
  }

  const size = st.size;
  const mtimeMs = Math.max(0, Math.floor(st.mtimeMs));
  const secret = isSecretShapedPath(scoped.displayPath) || isSecretShapedPath(opts.path) || isSecretShapedPath(scoped.realPath);

  if (secret && (!opts.allowSecrets || opts.assetOf !== undefined)) {
    return { ok: true, value: { path: scoped.displayPath, kind: 'secret', size, mtimeMs, secret: true } };
  }
  if (opts.as === 'bytes') {
    if (size > WORKSPACE_LIMITS.maxByteFileBytes) {
      return {
        ok: true,
        value: { path: scoped.displayPath, kind: 'oversized', size, mtimeMs, maxBytes: WORKSPACE_LIMITS.maxByteFileBytes },
      };
    }
    const offset = clampInt(opts.offset, 0, 0, Number.MAX_SAFE_INTEGER);
    const want = clampInt(opts.maxBytes, WORKSPACE_LIMITS.defaultReadChunkBytes, 1, WORKSPACE_LIMITS.maxReadChunkBytes);
    let chunk: Buffer;
    try {
      chunk = offset >= size ? Buffer.alloc(0) : readByteRange(scoped.realPath, offset, Math.min(want, size - offset));
    } catch (err) {
      return mapFsError(err, `cannot read file: ${scoped.displayPath}`);
    }
    return {
      ok: true,
      value: {
        path: scoped.displayPath,
        kind: 'bytes',
        size,
        mtimeMs,
        mime: mimeForPath(scoped.displayPath),
        offset,
        base64: chunk.toString('base64'),
        eof: offset + chunk.length >= size,
        ...(secret ? { secret: true as const } : {}),
      },
    };
  }
  if (size > WORKSPACE_LIMITS.maxTextFileBytes) {
    return {
      ok: true,
      value: {
        path: scoped.displayPath,
        kind: 'oversized',
        size,
        mtimeMs,
        maxBytes: WORKSPACE_LIMITS.maxTextFileBytes,
      },
    };
  }
  let isBin: boolean;
  try {
    isBin = isBinaryFileProbe(scoped.realPath, size);
  } catch (err) {
    return mapFsError(err, `cannot read file: ${scoped.displayPath}`);
  }
  if (isBin) {
    return { ok: true, value: { path: scoped.displayPath, kind: 'binary', size, mtimeMs } };
  }

  const startLine = clampInt(opts.startLine, 1, 1, Number.MAX_SAFE_INTEGER);
  const maxLines = clampInt(opts.maxLines, WORKSPACE_LIMITS.defaultReadLines, 1, WORKSPACE_LIMITS.maxReadLines);
  const maxBytes = clampInt(opts.maxBytes, WORKSPACE_LIMITS.defaultReadBytes, 1024, WORKSPACE_LIMITS.maxReadBytes);

  const outLines: string[] = [];
  let bytesUsed = 0;
  let lineNo = 0;
  let endLine = startLine - 1;
  let truncated = false;

  const stream = createReadStream(scoped.realPath, { encoding: 'utf8' });
  const rl = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const raw of rl) {
      lineNo++;
      if (lineNo < startLine) continue;
      const line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
      const lineBytes = Buffer.byteLength(line, 'utf8') + (outLines.length > 0 ? 1 : 0);
      if (outLines.length >= maxLines || (outLines.length > 0 && bytesUsed + lineBytes > maxBytes)) {
        truncated = true;
        break;
      }
      if (outLines.length === 0 && lineBytes > maxBytes) {
        // Guarantee forward progress even on a single huge minified line by clipping cleanly on UTF-8 boundary.
        outLines.push(sliceUtf8Bytes(line, maxBytes));
        endLine = lineNo;
        truncated = true;
        break;
      }
      outLines.push(line);
      bytesUsed += lineBytes;
      endLine = lineNo;
    }
  } catch (err) {
    return mapFsError(err, `cannot read file: ${scoped.displayPath}`);
  } finally {
    rl.close();
    stream.destroy();
  }

  return {
    ok: true,
    value: {
      path: scoped.displayPath,
      kind: 'text',
      size,
      mtimeMs,
      startLine,
      endLine: outLines.length > 0 ? endLine : 0,
      content: outLines.join('\n'),
      truncated,
      ...(truncated ? { nextStartLine: endLine + 1 } : {}),
      ...(secret ? { secret: true as const } : {}),
    },
  };
}

type GlobToken =
  | { kind: 'globstar_dir' }
  | { kind: 'globstar' }
  | { kind: 'star' }
  | { kind: 'qmark' }
  | { kind: 'lit'; ch: string };

/**
 * Compile a simple glob (`*`, `?`, `**`) into an $O(|pattern| \cdot |text|)$ dynamic-programming matcher
 * (case-insensitive, zero RegExp backtracking / immune to ReDoS).
 */
function compileSimpleGlob(pattern: string): (text: string) => boolean {
  const clean = pattern.trim().replace(/\\/g, '/').slice(0, WORKSPACE_LIMITS.maxQueryChars).toLowerCase();
  const tokens: GlobToken[] = [];
  let i = 0;
  while (i < clean.length) {
    const ch = clean[i]!;
    if (ch === '*') {
      if (clean[i + 1] === '*') {
        while (clean[i] === '*') i++;
        if (clean[i] === '/') {
          // Collapse adjacent `**/` tokens.
          if (tokens[tokens.length - 1]?.kind !== 'globstar_dir') tokens.push({ kind: 'globstar_dir' });
          i++;
        } else if (tokens[tokens.length - 1]?.kind !== 'globstar') {
          tokens.push({ kind: 'globstar' });
        }
      } else {
        if (tokens[tokens.length - 1]?.kind !== 'star') tokens.push({ kind: 'star' });
        i++;
      }
    } else if (ch === '?') {
      tokens.push({ kind: 'qmark' });
      i++;
    } else {
      tokens.push({ kind: 'lit', ch });
      i++;
    }
  }

  return (rawText: string): boolean => {
    const text = rawText.toLowerCase();
    const n = text.length;
    let dp = new Uint8Array(n + 1);
    dp[0] = 1;
    for (const tok of tokens) {
      const next = new Uint8Array(n + 1);
      if (tok.kind === 'lit') {
        for (let j = 1; j <= n; j++) {
          if (dp[j - 1] && text[j - 1] === tok.ch) next[j] = 1;
        }
      } else if (tok.kind === 'qmark') {
        for (let j = 1; j <= n; j++) {
          if (dp[j - 1] && text[j - 1] !== '/') next[j] = 1;
        }
      } else if (tok.kind === 'star') {
        for (let j = 0; j <= n; j++) {
          if (dp[j] || (j > 0 && next[j - 1] && text[j - 1] !== '/')) next[j] = 1;
        }
      } else if (tok.kind === 'globstar') {
        let seen = false;
        for (let j = 0; j <= n; j++) {
          if (dp[j]) seen = true;
          if (seen) next[j] = 1;
        }
      } else {
        // globstar_dir (`**/`): matches zero chars OR any prefix ending at a `/` boundary.
        let seen = false;
        for (let j = 0; j <= n; j++) {
          if (dp[j] || (j > 0 && seen && text[j - 1] === '/')) next[j] = 1;
          if (dp[j]) seen = true;
        }
      }
      dp = next;
    }
    return dp[n] === 1;
  };
}

/**
 * Find files by name inside session `cwd` + `extraDirs` (feature `session.fs`, SI-10).
 * Bounded by `maxDepth` (default 8 / max 16), `maxFindVisited` (20,000), and `limit` (default 100 / max 500).
 * Never follows symlinks; respects `.gitignore` by default (batched per BFS level).
 */
export async function workspaceFsFind(opts: {
  cwd: string;
  extraDirs?: readonly string[];
  path?: string;
  query?: string;
  glob?: string;
  maxDepth?: number;
  includeIgnored?: boolean;
  limit?: number;
  cursor?: string;
  changedPaths?: ReadonlySet<string>;
  home?: string;
}): Promise<{ ok: true; value: SessionFsFindAnswer } | WorkspaceOpError> {
  const home = opts.home ?? homedir();
  const extraDirs = opts.extraDirs ?? [];
  const scoped = resolveScopedPath(opts.path ?? '.', opts.cwd, extraDirs, { home });
  if (!scoped.ok) return scoped;
  let dirStat;
  try {
    dirStat = statSync(scoped.realPath);
  } catch {
    return { ok: false, code: 'not_found', message: `directory not found: ${opts.path ?? '.'}` };
  }
  if (!dirStat.isDirectory()) {
    return { ok: false, code: 'not_a_directory', message: `${scoped.displayPath} is not a directory` };
  }

  const query = opts.query?.trim().toLowerCase().slice(0, WORKSPACE_LIMITS.maxQueryChars) || undefined;
  const globMatch = opts.glob?.trim() ? compileSimpleGlob(opts.glob) : undefined;
  const hasSlashGlob = Boolean(opts.glob?.includes('/'));
  const maxDepth = clampInt(opts.maxDepth, WORKSPACE_LIMITS.defaultFindDepth, 1, WORKSPACE_LIMITS.maxFindDepth);
  const limit = clampInt(opts.limit, WORKSPACE_LIMITS.defaultFindLimit, 1, WORKSPACE_LIMITS.maxFindLimit);
  const offset = parseOffsetCursor(opts.cursor);
  const includeIgnored = opts.includeIgnored === true;
  const changed = opts.changedPaths ?? new Set<string>();

  const roots = allowedRealRoots(opts.cwd, extraDirs, home);
  const isGitDir = scoped.rootIndex === 0 ? (await detectGitRepo(roots[0]!)).isGit : false;

  const matches: SessionFsEntry[] = [];
  let visited = 0;
  let hitVisitCap = false;

  interface QueueItem {
    realDir: string;
    displayPrefix: string;
    depth: number;
  }
  let level: QueueItem[] = [{ realDir: scoped.realPath, displayPrefix: scoped.displayPath, depth: 0 }];

  while (level.length > 0 && !hitVisitCap && matches.length < offset + limit + 1) {
    const batch: Array<{
      name: string;
      full: string;
      displayPath: string;
      gitRel?: string;
      kind: SessionFsEntry['kind'];
      size?: number;
      mtimeMs: number;
      depth: number;
      symlinkTargetOutside?: true;
    }> = [];

    for (const cur of level) {
      let names: string[];
      try {
        names = readdirSync(cur.realDir).sort();
      } catch {
        continue;
      }

      for (const name of names) {
        if (!name || name === '.git' || name.includes('\0')) continue;
        visited++;
        if (visited > WORKSPACE_LIMITS.maxFindVisited) {
          hitVisitCap = true;
          break;
        }
        const full = join(cur.realDir, name);
        let lst;
        try {
          lst = lstatSync(full);
        } catch {
          continue;
        }
        let kind: SessionFsEntry['kind'] = 'other';
        let symlinkTargetOutside: true | undefined;
        if (lst.isDirectory()) kind = 'dir';
        else if (lst.isFile()) kind = 'file';
        else if (lst.isSymbolicLink()) {
          kind = 'symlink';
          try {
            const targetReal = realpathSync(full);
            if (!roots.some((r) => withinRealRoot(targetReal, r))) {
              symlinkTargetOutside = true;
            }
          } catch {
            symlinkTargetOutside = true;
          }
        }
        const displayPath =
          scoped.rootIndex === 0
            ? cur.displayPrefix === '.'
              ? name
              : `${cur.displayPrefix}/${name}`
            : shortenToHome(full, home);
        batch.push({
          name: name.slice(0, 512),
          full,
          displayPath: displayPath.slice(0, WORKSPACE_LIMITS.maxPathChars),
          ...(scoped.rootIndex === 0 ? { gitRel: displayPath } : {}),
          kind,
          ...(kind === 'file' ? { size: lst.size } : {}),
          mtimeMs: Math.max(0, Math.floor(lst.mtimeMs)),
          depth: cur.depth,
          ...(symlinkTargetOutside ? { symlinkTargetOutside } : {}),
        });
      }
      if (hitVisitCap) break;
    }

    const ignoredSet = isGitDir
      ? await gitCheckIgnoreBatch(
          roots[0]!,
          batch.map((b) => b.gitRel!).filter(Boolean),
        )
      : new Set<string>();

    const nextLevel: QueueItem[] = [];
    for (const b of batch) {
      const ignored = b.gitRel !== undefined ? ignoredSet.has(b.gitRel) : false;
      if (!includeIgnored && ignored) continue;

      if (b.kind === 'dir' && b.depth + 1 < maxDepth) {
        nextLevel.push({ realDir: b.full, displayPrefix: b.displayPath, depth: b.depth + 1 });
      }

      const nameLower = b.name.toLowerCase();
      const pathLower = b.displayPath.toLowerCase();
      const queryOk = !query || nameLower.includes(query) || pathLower.includes(query);
      const globOk = !globMatch || (hasSlashGlob ? globMatch(b.displayPath) : globMatch(b.name) || globMatch(b.displayPath));
      if (!queryOk || !globOk) continue;

      const secret = isSecretShapedPath(b.displayPath);
      matches.push({
        name: b.name,
        path: b.displayPath,
        kind: b.kind,
        ...(b.size !== undefined ? { size: b.size } : {}),
        mtimeMs: b.mtimeMs,
        ignored,
        changed: isChangedPath(b.displayPath, b.kind === 'dir', changed),
        ...(secret ? { secret: true as const } : {}),
        ...(b.symlinkTargetOutside ? { symlinkTargetOutside: true as const } : {}),
      });
      if (matches.length >= offset + limit + 1) break;
    }

    level = nextLevel;
  }

  const page = matches.slice(offset, offset + limit);
  const moreMatches = matches.length > offset + limit;
  const truncated = moreMatches || hitVisitCap;
  return {
    ok: true,
    value: {
      path: scoped.displayPath,
      entries: page,
      truncated,
      ...(moreMatches ? { nextCursor: formatOffsetCursor(offset + page.length) } : {}),
    },
  };
}

// ---- Remote executor answer sanitizers (SI-10) -----------------------------

const VALID_GIT_STATUS = new Set<GitFileStatusKind>(['added', 'modified', 'deleted', 'renamed', 'copied', 'untracked', 'conflicted']);
const VALID_GIT_DIFF_STATUS = new Set(['added', 'modified', 'deleted', 'renamed', 'untracked', 'clean']);
const VALID_FS_KIND = new Set<FsEntryKind>(['file', 'dir', 'symlink', 'other']);

function safeNonNeg(v: unknown, max = Number.MAX_SAFE_INTEGER): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.min(max, Math.floor(v)) : undefined;
}

function safeRelPath(raw: unknown, cwd?: string, extraDirs?: readonly string[]): string | undefined {
  if (typeof raw !== 'string' || !raw || raw.includes('\0')) return undefined;
  const trimmed = raw.slice(0, WORKSPACE_LIMITS.maxPathChars);
  const norm = normalizeScopedRecordPath(trimmed, cwd, extraDirs);
  return norm.inside ? norm.path : undefined;
}

const SAFE_CURSOR_RE = /^[A-Za-z0-9:._-]{1,64}$/;
const SAFE_GIT_CODE_RE = /^[A-Za-z0-9.?! ]{1,2}$/;
const SAFE_GIT_HEAD_RE = /^[0-9a-f]{4,64}$/i;

function safeCursor(v: unknown): string | undefined {
  return typeof v === 'string' && SAFE_CURSOR_RE.test(v) ? v : undefined;
}

function safeGitCode(v: unknown): string {
  return typeof v === 'string' && SAFE_GIT_CODE_RE.test(v) ? v : '.';
}

export function sanitizeGitStatusAnswer(
  raw: unknown,
  opts: { cwd?: string; limit?: number; changedPaths?: ReadonlySet<string> } = {},
): SessionGitStatusAnswer {
  const r = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  if (r.isGit === false) {
    return { isGit: false, reason: r.reason === 'git_unavailable' ? 'git_unavailable' : 'not_a_git_repo' };
  }
  const cap = clampInt(opts.limit, WORKSPACE_LIMITS.defaultGitStatusLimit, 1, WORKSPACE_LIMITS.maxGitStatusLimit);
  const entries: SessionGitStatusEntry[] = [];
  let hostTruncated = false;
  if (Array.isArray(r.entries)) {
    for (const item of r.entries) {
      if (entries.length >= cap) {
        hostTruncated = true;
        break;
      }
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const e = item as Record<string, unknown>;
      const path = safeRelPath(e.path, opts.cwd);
      if (!path) continue;
      const fromPath = e.fromPath !== undefined ? safeRelPath(e.fromPath, opts.cwd) : undefined;
      const status: GitFileStatusKind =
        typeof e.status === 'string' && VALID_GIT_STATUS.has(e.status as GitFileStatusKind)
          ? (e.status as GitFileStatusKind)
          : 'modified';
      const secret =
        e.secret === true ||
        isSecretShapedPath(path) ||
        (fromPath !== undefined && isSecretShapedPath(fromPath)) ||
        (typeof e.fromPath === 'string' && isSecretShapedPath(e.fromPath));
      const changed = opts.changedPaths
        ? isChangedPath(path, false, opts.changedPaths) || (fromPath !== undefined && isChangedPath(fromPath, false, opts.changedPaths))
        : e.changed === true;
      entries.push({
        path,
        ...(fromPath ? { fromPath } : {}),
        index: safeGitCode(e.index),
        worktree: safeGitCode(e.worktree),
        status,
        changed,
        ...(secret ? { secret: true as const } : {}),
      });
    }
  }
  const truncated = r.truncated === true || hostTruncated;
  const nextCursor = !hostTruncated && truncated ? safeCursor(r.nextCursor) : undefined;
  const head = typeof r.head === 'string' && SAFE_GIT_HEAD_RE.test(r.head) ? r.head : undefined;
  return {
    isGit: true,
    ...(typeof r.branch === 'string' && r.branch ? { branch: clipDiffLine(r.branch, 256) } : {}),
    ...(head ? { head } : {}),
    ...(safeNonNeg(r.ahead, 1_000_000) !== undefined ? { ahead: safeNonNeg(r.ahead, 1_000_000) } : {}),
    ...(safeNonNeg(r.behind, 1_000_000) !== undefined ? { behind: safeNonNeg(r.behind, 1_000_000) } : {}),
    entries,
    total: Math.max(entries.length, safeNonNeg(r.total, 1_000_000) ?? entries.length),
    truncated,
    ...(nextCursor ? { nextCursor } : {}),
  };
}

export function sanitizeGitDiffAnswer(
  raw: unknown,
  expected: { path: string; scope: GitDiffScope; cwd?: string; allowSecrets?: boolean; maxLines?: number; maxBytes?: number },
): SessionGitDiffAnswer {
  const r = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  if (r.isGit === false) {
    return { isGit: false, reason: r.reason === 'git_unavailable' ? 'git_unavailable' : 'not_a_git_repo' };
  }
  const expectedRel = safeRelPath(expected.path, expected.cwd);
  const remotePath = r.path !== undefined ? safeRelPath(r.path, expected.cwd) : expectedRel;
  // Fail closed if the remote answer returned an out-of-scope path or a different file than requested.
  const pathMismatch =
    (r.path !== undefined && remotePath === undefined) ||
    (expectedRel !== undefined && remotePath !== undefined && remotePath !== expectedRel);
  const displayPath = expectedRel ?? expected.path.slice(0, WORKSPACE_LIMITS.maxPathChars);
  const fromPath = r.fromPath !== undefined ? safeRelPath(r.fromPath, expected.cwd) : undefined;
  const status = (
    typeof r.status === 'string' && VALID_GIT_DIFF_STATUS.has(r.status) ? r.status : 'modified'
  ) as Extract<SessionGitDiffAnswer, { isGit: true }>['status'];

  const anySecret =
    r.secret === true ||
    isSecretShapedPath(expected.path) ||
    (expectedRel !== undefined && isSecretShapedPath(expectedRel)) ||
    (typeof r.path === 'string' && isSecretShapedPath(r.path)) ||
    (typeof r.fromPath === 'string' && isSecretShapedPath(r.fromPath)) ||
    (fromPath !== undefined && isSecretShapedPath(fromPath));

  if (anySecret && expected.allowSecrets !== true) {
    return {
      isGit: true,
      path: displayPath,
      ...(fromPath ? { fromPath } : {}),
      scope: expected.scope,
      status,
      secret: true,
      redacted: 'secret',
      hunks: [],
      truncated: false,
    };
  }
  if (pathMismatch || !remotePath) {
    return {
      isGit: true,
      path: displayPath,
      scope: expected.scope,
      status: 'clean',
      ...(anySecret ? { secret: true as const } : {}),
      hunks: [],
      truncated: false,
    };
  }

  const budget = {
    lines: clampInt(expected.maxLines, WORKSPACE_LIMITS.defaultMaxDiffLines, 1, WORKSPACE_LIMITS.maxDiffLines),
    bytes: clampInt(expected.maxBytes, WORKSPACE_LIMITS.defaultMaxDiffBytes, 1024, WORKSPACE_LIMITS.maxDiffBytes),
  };
  const { patch, truncated: hostTruncated } = sanitizeDiffFilePatch(
    {
      path: remotePath,
      op: status === 'renamed' ? 'move' : status === 'added' || status === 'untracked' ? 'create' : status === 'deleted' ? 'delete' : 'edit',
      ...(fromPath ? { fromPath } : {}),
      added: r.added,
      removed: r.removed,
      binary: r.binary,
      oversized: r.oversized,
      size: r.size,
      secret: anySecret ? true : r.secret,
      redacted: r.redacted,
      hunks: r.hunks,
    },
    budget,
    { allowSecrets: expected.allowSecrets, cwd: expected.cwd },
  );
  const truncated = r.truncated === true || hostTruncated;
  const nextCursor = !hostTruncated && truncated ? safeCursor(r.nextCursor) : undefined;
  return {
    isGit: true,
    path: patch?.path ?? remotePath,
    ...(patch?.fromPath ? { fromPath: patch.fromPath } : {}),
    scope: expected.scope,
    status,
    ...(patch?.binary ? { binary: true as const } : {}),
    ...(patch?.oversized ? { oversized: true as const } : {}),
    ...(patch?.size !== undefined ? { size: patch.size } : {}),
    ...(patch?.secret || anySecret ? { secret: true as const } : {}),
    ...(patch?.redacted ? { redacted: patch.redacted } : {}),
    ...(patch?.added !== undefined ? { added: patch.added } : {}),
    ...(patch?.removed !== undefined ? { removed: patch.removed } : {}),
    hunks: patch?.hunks ?? [],
    truncated,
    ...(nextCursor ? { nextCursor } : {}),
  };
}

function sanitizeFsEntries(
  raw: unknown,
  cap: number,
  opts: { cwd?: string; extraDirs?: readonly string[]; changedPaths?: ReadonlySet<string> },
): { entries: SessionFsEntry[]; hostTruncated: boolean } {
  const entries: SessionFsEntry[] = [];
  let hostTruncated = false;
  if (!Array.isArray(raw)) return { entries, hostTruncated };
  for (const item of raw) {
    if (entries.length >= cap) {
      hostTruncated = true;
      break;
    }
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const e = item as Record<string, unknown>;
    if (typeof e.name !== 'string' || !e.name || e.name.includes('\0') || e.name.includes('/')) continue;
    const path = safeRelPath(e.path, opts.cwd, opts.extraDirs);
    if (!path) continue;
    const kind: FsEntryKind = typeof e.kind === 'string' && VALID_FS_KIND.has(e.kind as FsEntryKind) ? (e.kind as FsEntryKind) : 'other';
    const size = safeNonNeg(e.size);
    const mtimeMs = safeNonNeg(e.mtimeMs);
    const secret = e.secret === true || isSecretShapedPath(path);
    const changed = opts.changedPaths ? isChangedPath(path, kind === 'dir', opts.changedPaths) : e.changed === true;
    entries.push({
      name: e.name.slice(0, 512),
      path,
      kind,
      ...(size !== undefined ? { size } : {}),
      ...(mtimeMs !== undefined ? { mtimeMs } : {}),
      ignored: e.ignored === true,
      changed,
      ...(secret ? { secret: true as const } : {}),
      ...(e.symlinkTargetOutside === true ? { symlinkTargetOutside: true as const } : {}),
    });
  }
  return { entries, hostTruncated };
}

export function sanitizeFsListAnswer(
  raw: unknown,
  opts: { path: string; cwd?: string; extraDirs?: readonly string[]; limit?: number; changedPaths?: ReadonlySet<string> },
): SessionFsListAnswer {
  const r = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const cap = clampInt(opts.limit, WORKSPACE_LIMITS.defaultListLimit, 1, WORKSPACE_LIMITS.maxListLimit);
  const { entries, hostTruncated } = sanitizeFsEntries(r.entries, cap, opts);
  const truncated = r.truncated === true || hostTruncated;
  const nextCursor = !hostTruncated && truncated ? safeCursor(r.nextCursor) : undefined;
  const safePath = safeRelPath(r.path, opts.cwd, opts.extraDirs) ?? opts.path;
  // Never trust arbitrary remote `r.extraDirs`; only surface the host-configured extraDirs at `.`.
  const extraDirs =
    safePath === '.' && opts.extraDirs?.length
      ? opts.extraDirs
          .filter((d) => typeof d === 'string' && d.length > 0 && !d.includes('\0'))
          .slice(0, 32)
          .map((d) => shortenToHome(d).slice(0, WORKSPACE_LIMITS.maxPathChars))
      : undefined;
  return {
    path: safePath,
    ...(extraDirs?.length ? { extraDirs } : {}),
    entries,
    truncated,
    ...(nextCursor ? { nextCursor } : {}),
  };
}

export function sanitizeFsReadAnswer(
  raw: unknown,
  opts: { path: string; cwd?: string; extraDirs?: readonly string[]; allowSecrets?: boolean; allowOutside?: boolean; maxLines?: number; maxBytes?: number; as?: 'bytes'; offset?: number },
): SessionFsReadAnswer {
  const r = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  // Only the executor knows its home and real paths. It echoes the exact requested name
  // on owner reads. An unrelated in-scope response cannot substitute for an outside file.
  const exact = opts.allowOutside === true && r.path === opts.path && !opts.path.includes('\0') && opts.path.length <= WORKSPACE_LIMITS.maxPathChars;
  const expectedRel = safeRelPath(opts.path, opts.cwd, opts.extraDirs) ?? (exact ? opts.path : undefined);
  const remotePath = exact || r.path === undefined ? expectedRel : safeRelPath(r.path, opts.cwd, opts.extraDirs);
  const pathMismatch = !expectedRel || remotePath !== expectedRel;
  const displayPath = expectedRel ?? opts.path.slice(0, WORKSPACE_LIMITS.maxPathChars);
  const size = safeNonNeg(r.size) ?? 0;
  const mtimeMs = safeNonNeg(r.mtimeMs) ?? 0;
  const secret =
    r.secret === true ||
    isSecretShapedPath(opts.path) ||
    (expectedRel !== undefined && isSecretShapedPath(expectedRel)) ||
    (typeof r.path === 'string' && isSecretShapedPath(r.path)) ||
    (remotePath !== undefined && isSecretShapedPath(remotePath));

  if (r.kind === 'secret' || (secret && opts.allowSecrets !== true)) {
    return { path: displayPath, kind: 'secret', size, mtimeMs, secret: true };
  }
  if (opts.as === 'bytes' && r.kind === 'bytes') {
    if (size > WORKSPACE_LIMITS.maxByteFileBytes) {
      return { path: displayPath, kind: 'oversized', size, mtimeMs, maxBytes: WORKSPACE_LIMITS.maxByteFileBytes };
    }
    const want = clampInt(opts.maxBytes, WORKSPACE_LIMITS.defaultReadChunkBytes, 1, WORKSPACE_LIMITS.maxReadChunkBytes);
    const reqOffset = clampInt(opts.offset, 0, 0, Number.MAX_SAFE_INTEGER);
    const b64 = typeof r.base64 === 'string' ? r.base64 : '';
    const validB64 =
      b64.length <= Math.ceil(WORKSPACE_LIMITS.maxReadChunkBytes / 3) * 4 && /^[A-Za-z0-9+/]*={0,2}$/.test(b64) && b64.length % 4 === 0;
    const chunk = pathMismatch || !validB64 || safeNonNeg(r.offset) !== reqOffset ? Buffer.alloc(0) : Buffer.from(b64, 'base64').subarray(0, want);
    return {
      path: displayPath,
      kind: 'bytes',
      size,
      mtimeMs,
      mime: mimeForPath(displayPath),
      offset: reqOffset,
      base64: chunk.toString('base64'),
      eof: reqOffset + chunk.length >= size,
      ...(secret ? { secret: true as const } : {}),
    };
  }
  if (r.kind === 'binary') {
    return { path: displayPath, kind: 'binary', size, mtimeMs };
  }
  if (r.kind === 'oversized' || (opts.as !== 'bytes' && size > WORKSPACE_LIMITS.maxTextFileBytes)) {
    return {
      path: displayPath,
      kind: 'oversized',
      size,
      mtimeMs,
      maxBytes: safeNonNeg(r.maxBytes, WORKSPACE_LIMITS.maxTextFileBytes) ?? WORKSPACE_LIMITS.maxTextFileBytes,
    };
  }
  // Fail closed if remote replied with an out-of-scope path, mismatched file, or non-'text' kind.
  if (r.kind !== 'text' || pathMismatch) {
    return {
      path: displayPath,
      kind: 'text',
      size: 0,
      mtimeMs: 0,
      startLine: 1,
      endLine: 0,
      content: '',
      truncated: false,
      ...(secret ? { secret: true as const } : {}),
    };
  }

  const maxLines = clampInt(opts.maxLines, WORKSPACE_LIMITS.defaultReadLines, 1, WORKSPACE_LIMITS.maxReadLines);
  const maxBytes = clampInt(opts.maxBytes, WORKSPACE_LIMITS.defaultReadBytes, 1024, WORKSPACE_LIMITS.maxReadBytes);
  const startLine = Math.max(1, safeNonNeg(r.startLine) ?? 1);
  const rawContent = typeof r.content === 'string' ? r.content : '';
  const lines = rawContent === '' ? [] : rawContent.split('\n');
  const kept: string[] = [];
  let bytesUsed = 0;
  let hostTruncated = false;
  for (const l of lines) {
    const cost = Buffer.byteLength(l, 'utf8') + (kept.length > 0 ? 1 : 0);
    if (kept.length >= maxLines || (kept.length > 0 && bytesUsed + cost > maxBytes)) {
      hostTruncated = true;
      break;
    }
    if (kept.length === 0 && cost > maxBytes) {
      kept.push(sliceUtf8Bytes(l, maxBytes));
      hostTruncated = true;
      break;
    }
    kept.push(l);
    bytesUsed += cost;
  }
  const endLine = kept.length > 0 ? startLine + kept.length - 1 : 0;
  const truncated = r.truncated === true || hostTruncated;
  const nextStartLine = truncated ? (endLine > 0 ? endLine + 1 : startLine) : undefined;
  return {
    path: remotePath,
    kind: 'text',
    size,
    mtimeMs,
    startLine,
    endLine,
    content: kept.join('\n'),
    truncated,
    ...(nextStartLine !== undefined ? { nextStartLine } : {}),
    ...(secret ? { secret: true as const } : {}),
  };
}

export function sanitizeFsFindAnswer(
  raw: unknown,
  opts: { path: string; cwd?: string; extraDirs?: readonly string[]; limit?: number; changedPaths?: ReadonlySet<string> },
): SessionFsFindAnswer {
  const r = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const cap = clampInt(opts.limit, WORKSPACE_LIMITS.defaultFindLimit, 1, WORKSPACE_LIMITS.maxFindLimit);
  const { entries, hostTruncated } = sanitizeFsEntries(r.entries, cap, opts);
  const truncated = r.truncated === true || hostTruncated;
  const nextCursor = !hostTruncated && truncated ? safeCursor(r.nextCursor) : undefined;
  return {
    path: safeRelPath(r.path, opts.cwd, opts.extraDirs) ?? opts.path,
    entries,
    truncated,
    ...(nextCursor ? { nextCursor } : {}),
  };
}
