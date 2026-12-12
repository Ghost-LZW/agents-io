import { createHash } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from 'node:path';
import { Type, type Static } from '@sinclair/typebox';

/**
 * Hard bounds for on-demand session diffs, git status/diff, and workspace browsing
 * (docs/design/session-files-content, INVARIANTS SI-9, SI-10).
 * Every limit keeps answers far below `EXEC_LIMITS.maxFrame` (2 MiB).
 */
export const WORKSPACE_LIMITS = {
  // Diffs (`session.item.diff`, `session.diff.file`, `session.git.diff`)
  defaultMaxDiffLines: 400,
  maxDiffLines: 2000,
  defaultMaxDiffBytes: 128 * 1024,
  maxDiffBytes: 512 * 1024,
  maxDiffFilesPerItem: 100,
  maxItemsPerFileDiff: 100,
  maxLineChars: 4096,
  maxDiffInputLines: 4000,

  // Directory listing (`session.fs.list`)
  defaultListLimit: 200,
  maxListLimit: 500,

  // File reading (`session.fs.read`)
  defaultReadLines: 200,
  maxReadLines: 1000,
  defaultReadBytes: 64 * 1024,
  maxReadBytes: 256 * 1024,
  maxTextFileBytes: 4 * 1024 * 1024,
  // Raw byte reads (`session.fs.read` with `as: 'bytes'`): one chunk <= 1 MiB (base64 ~1.4 MiB, under maxFrame), any file <= 32 MiB.
  defaultReadChunkBytes: 1024 * 1024,
  maxReadChunkBytes: 1024 * 1024,
  maxByteFileBytes: 32 * 1024 * 1024,

  // File finding (`session.fs.find`)
  defaultFindLimit: 100,
  maxFindLimit: 500,
  defaultFindDepth: 8,
  maxFindDepth: 16,
  maxFindVisited: 20_000,

  // Git status (`session.git.status`)
  defaultGitStatusLimit: 200,
  maxGitStatusLimit: 1000,
  gitTimeoutMs: 10_000,

  // Path & query caps
  maxPathChars: 1024,
  maxQueryChars: 256,

  // Non-streamed item diff side-store caps
  maxStoredItemBytes: 256 * 1024,
  maxStoredItemsPerSession: 500,
  maxStoredBytesPerSession: 8 * 1024 * 1024,
} as const;

// ---- Diff schemas (SI-9) ---------------------------------------------------

export const DiffHunkLine = Type.Object({
  kind: Type.Union([Type.Literal('context'), Type.Literal('add'), Type.Literal('remove')]),
  text: Type.String(),
  oldLine: Type.Optional(Type.Integer({ minimum: 1 })),
  newLine: Type.Optional(Type.Integer({ minimum: 1 })),
});
export type DiffHunkLine = Static<typeof DiffHunkLine>;

export const DiffHunk = Type.Object({
  oldStart: Type.Integer({ minimum: 0 }),
  oldLines: Type.Integer({ minimum: 0 }),
  newStart: Type.Integer({ minimum: 0 }),
  newLines: Type.Integer({ minimum: 0 }),
  header: Type.Optional(Type.String()),
  lines: Type.Array(DiffHunkLine),
});
export type DiffHunk = Static<typeof DiffHunk>;

export const DiffPatchOp = Type.Union([
  Type.Literal('create'),
  Type.Literal('edit'),
  Type.Literal('delete'),
  Type.Literal('move'),
]);
export type DiffPatchOp = Static<typeof DiffPatchOp>;

export const DiffFilePatch = Type.Object({
  path: Type.String({ maxLength: WORKSPACE_LIMITS.maxPathChars }),
  op: DiffPatchOp,
  fromPath: Type.Optional(Type.String({ maxLength: WORKSPACE_LIMITS.maxPathChars })),
  added: Type.Optional(Type.Integer({ minimum: 0 })),
  removed: Type.Optional(Type.Integer({ minimum: 0 })),
  binary: Type.Optional(Type.Literal(true)),
  oversized: Type.Optional(Type.Literal(true)),
  size: Type.Optional(Type.Integer({ minimum: 0 })),
  outside: Type.Optional(Type.Literal(true)),
  secret: Type.Optional(Type.Literal(true)),
  redacted: Type.Optional(Type.Literal('secret')),
  hunks: Type.Array(DiffHunk),
});
export type DiffFilePatch = Static<typeof DiffFilePatch>;

export const ItemDiffSource = Type.Union([
  Type.Literal('store'),
  Type.Literal('log'),
  Type.Literal('transcript'),
  Type.Literal('turn_diff'),
  Type.Literal('none'),
]);
export type ItemDiffSource = Static<typeof ItemDiffSource>;

export const ItemDiffUnavailableReason = Type.Union([
  Type.Literal('no_content'),
  Type.Literal('truncated_in_transcript'),
  Type.Literal('compacted'),
  Type.Literal('rewritten'),
  Type.Literal('log_trimmed'),
  Type.Literal('evicted'),
  Type.Literal('machine_away'),
  Type.Literal('unsupported'),
  Type.Literal('not_found'),
  Type.Literal('outside_scope'),
  Type.Literal('secret'),
]);
export type ItemDiffUnavailableReason = Static<typeof ItemDiffUnavailableReason>;

export const SessionItemDiffAnswer = Type.Object({
  sessionKey: Type.String(),
  itemId: Type.String(),
  turnId: Type.Optional(Type.String()),
  source: ItemDiffSource,
  available: Type.Boolean(),
  reason: Type.Optional(ItemDiffUnavailableReason),
  files: Type.Array(DiffFilePatch),
  outside: Type.Integer({ minimum: 0 }),
  truncated: Type.Boolean(),
  nextCursor: Type.Optional(Type.String()),
});
export type SessionItemDiffAnswer = Static<typeof SessionItemDiffAnswer>;

export const SessionDiffFileEntry = Type.Object({
  itemId: Type.Optional(Type.String()),
  turnId: Type.Optional(Type.String()),
  seq: Type.Optional(Type.Integer({ minimum: 0 })),
  ts: Type.Optional(Type.Integer({ minimum: 0 })),
  source: ItemDiffSource,
  available: Type.Boolean(),
  reason: Type.Optional(ItemDiffUnavailableReason),
  patch: Type.Optional(DiffFilePatch),
});
export type SessionDiffFileEntry = Static<typeof SessionDiffFileEntry>;

export const SessionDiffFileAnswer = Type.Object({
  sessionKey: Type.String(),
  path: Type.String(),
  turnId: Type.Optional(Type.String()),
  source: Type.Literal('session_record'),
  entries: Type.Array(SessionDiffFileEntry),
  truncated: Type.Boolean(),
  nextCursor: Type.Optional(Type.String()),
});
export type SessionDiffFileAnswer = Static<typeof SessionDiffFileAnswer>;

/** Non-streamed diff captured when a harness completes a `file_change` item (SI-9). */
export interface CapturedItemDiff {
  itemId: string;
  turnId?: string;
  ts: number;
  files: DiffFilePatch[];
  /** Optional hint when the harness had no diff content for this item. */
  reason?: ItemDiffUnavailableReason;
}

/** Result returned by an adapter or transcript reader for on-demand item/file diff queries. */
export interface NativeItemDiffResult {
  found: boolean;
  turnId?: string;
  files: DiffFilePatch[];
  reason?: ItemDiffUnavailableReason;
  /** Multiple entries when queried by `path` across the transcript. */
  entries?: Array<{
    itemId?: string;
    turnId?: string;
    ts?: number;
    available: boolean;
    reason?: ItemDiffUnavailableReason;
    patch?: DiffFilePatch;
  }>;
}

// ---- Query argument interfaces ---------------------------------------------

export interface SessionItemDiffQuery {
  sessionKey: string;
  itemId: string;
  path?: string;
  cursor?: string;
  maxLines?: number;
  maxBytes?: number;
}

export interface SessionDiffFileQuery {
  sessionKey: string;
  path: string;
  turnId?: string;
  cursor?: string;
  maxLines?: number;
  maxBytes?: number;
}

// ---- Secrets-shaped path classification ------------------------------------

const SAFE_ENV_TEMPLATE = /^\.env\.(example|sample|template|dist|defaults?)$/i;
const SECRET_BASENAMES = new Set([
  '.env',
  '.npmrc',
  '.netrc',
  '.pypirc',
  '.pgpass',
  '.htpasswd',
  'id_rsa',
  'id_ed25519',
  'id_ecdsa',
  'id_dsa',
  'kubeconfig',
  'credentials.json',
  'secrets.json',
  'secrets.yaml',
  'secrets.yml',
  'secrets.toml',
  'secret.json',
  'secret.yaml',
  'secret.yml',
  'secret.toml',
]);

const SECRET_EXTS = /\.(pem|key|p12|pfx|jks|ppk|keystore)$/i;
const SECRET_PATTERN_BASENAME =
  /(^|[-_.])(credentials?|secrets?|service[-_]?account)([-_.].*)?\.(json|ya?ml|toml|ini|conf|cfg|txt|env)$/i;

/**
 * Classify whether a workspace-relative or absolute path looks like a secret/credential file
 * (`.env`, private keys, cloud/registry/kube credentials). Safe `.env.example` templates return false.
 */
export function isSecretShapedPath(rawPath: string): boolean {
  if (!rawPath) return false;
  const normalized = rawPath.replace(/\\/g, '/').replace(/\/+$/, '');
  const segments = normalized.split('/').filter((s) => s !== '' && s !== '.');
  if (!segments.length) return false;
  const base = segments[segments.length - 1]!;
  const lower = base.toLowerCase();

  if (lower === '.env' || (lower.startsWith('.env.') && !SAFE_ENV_TEMPLATE.test(lower))) return true;
  if (SECRET_BASENAMES.has(lower)) return true;
  if (SECRET_EXTS.test(lower)) return true;
  if (SECRET_PATTERN_BASENAME.test(lower)) return true;
  if (lower.startsWith('id_') && !lower.endsWith('.pub') && segments.some((s) => s === '.ssh')) return true;

  for (let i = 0; i < segments.length - 1; i++) {
    const seg = segments[i]!.toLowerCase();
    const next = segments[i + 1]!.toLowerCase();
    if (seg === '.aws' && (next === 'credentials' || next === 'config')) return true;
    if (seg === '.docker' && next === 'config.json') return true;
    if (seg === '.kube' && next === 'config') return true;
    if (seg === '.ssh' && (next === 'id_rsa' || next === 'id_ed25519' || next === 'id_ecdsa' || next === 'id_dsa' || next.endsWith('.pem') || next.endsWith('.key'))) return true;
  }
  return false;
}

// ---- Path scoping & normalization ------------------------------------------

export function expandHomePath(p: string, home: string = homedir()): string {
  const cleanHome = home && home !== '/' ? home.replace(/\/+$/, '') : '';
  if (!cleanHome) return p;
  if (p === '~') return cleanHome;
  if (p.startsWith('~/')) return cleanHome + p.slice(1);
  return p;
}

export function withinRealRoot(realTarget: string, realRoot: string): boolean {
  const root = realRoot === sep ? sep : realRoot.replace(/\/+$/, '');
  if (realTarget === root) return true;
  if (root === sep) return realTarget.startsWith(sep);
  return realTarget.startsWith(root + sep);
}

/**
 * Resolve a candidate path strictly inside `[cwd, ...extraDirs]` using realpath containment.
 * Rejects NUL bytes, `..` escapes, and symlinks resolving outside allowed roots.
 * When `allowMissing` is true (e.g. deleted files in git diff), resolves the nearest existing
 * ancestor via `realpathSync` and verifies no symlink/traversal escapes outside the root.
 */
export function resolveScopedPath(
  rawPath: string,
  cwd: string,
  extraDirs: readonly string[] = [],
  opts: { allowMissing?: boolean; home?: string } = {},
):
  | { ok: true; realPath: string; displayPath: string; rootIndex: number; rootReal: string; exists: boolean }
  | { ok: false; code: 'invalid_path' | 'outside_scope' | 'not_found'; message: string } {
  if (typeof rawPath !== 'string' || rawPath.includes('\0')) {
    return { ok: false, code: 'invalid_path', message: 'path must be a string without NUL bytes' };
  }
  if (rawPath.length > WORKSPACE_LIMITS.maxPathChars) {
    return { ok: false, code: 'invalid_path', message: `path exceeds ${WORKSPACE_LIMITS.maxPathChars} characters` };
  }
  const home = opts.home ?? homedir();
  const expandedCwd = expandHomePath(cwd, home);
  let realCwd: string;
  try {
    realCwd = realpathSync(expandedCwd);
  } catch {
    return { ok: false, code: 'not_found', message: 'session working directory does not exist on this machine' };
  }

  const roots: Array<{ raw: string; real: string }> = [{ raw: expandedCwd, real: realCwd }];
  for (const d of extraDirs) {
    if (!d) continue;
    try {
      const exp = expandHomePath(d, home);
      const r = realpathSync(exp);
      if (!roots.some((x) => x.real === r)) roots.push({ raw: exp, real: r });
    } catch {
      // ignore non-existent extraDir
    }
  }

  const trimmed = rawPath.trim();
  const expanded = trimmed === '' || trimmed === '.' ? realCwd : expandHomePath(trimmed, home);
  const candidate = isAbsolute(expanded) ? resolve(expanded) : resolve(realCwd, expanded);

  let realTarget: string | undefined;
  let exists = false;
  try {
    realTarget = realpathSync(candidate);
    exists = true;
  } catch {
    if (!opts.allowMissing) {
      // Distinguish symlink escape (dangling or pointing outside) from plain missing file.
      try {
        const lst = lstatSync(candidate);
        if (lst.isSymbolicLink()) {
          return { ok: false, code: 'outside_scope', message: 'symlink target is unavailable or outside session scope' };
        }
      } catch {
        // does not exist
      }
      // Still check ancestor containment so callers cannot probe outside-scope existence.
      const anc = resolveMissingTarget(candidate);
      if (!anc || !roots.some((r) => withinRealRoot(anc, r.real))) {
        return { ok: false, code: 'outside_scope', message: 'path is outside the session working directory and extra directories' };
      }
      return { ok: false, code: 'not_found', message: `path not found: ${trimmed}` };
    }
    const anc = resolveMissingTarget(candidate);
    if (!anc) return { ok: false, code: 'outside_scope', message: 'path cannot be resolved inside session scope' };
    realTarget = anc;
  }

  for (let i = 0; i < roots.length; i++) {
    const r = roots[i]!;
    if (withinRealRoot(realTarget, r.real)) {
      const rel = relative(r.real, realTarget).split(sep).join('/');
      const displayPath =
        i === 0
          ? rel || '.'
          : shortenToHome(realTarget, home);
      return { ok: true, realPath: realTarget, displayPath, rootIndex: i, rootReal: r.real, exists };
    }
  }
  return { ok: false, code: 'outside_scope', message: 'path is outside the session working directory and extra directories' };
}

function resolveMissingTarget(absCandidate: string): string | undefined {
  const parts: string[] = [];
  let cur = absCandidate;
  while (true) {
    try {
      const realAnc = realpathSync(cur);
      return parts.length ? join(realAnc, ...parts.reverse()) : realAnc;
    } catch {
      // A dangling/unresolvable symlink in the target or any intermediate component fails closed.
      try {
        if (lstatSync(cur).isSymbolicLink()) return undefined;
      } catch {
        // does not exist
      }
      const parent = dirname(cur);
      if (parent === cur) return undefined;
      const base = cur.slice(parent === sep ? 1 : parent.length + 1);
      if (!base || base === '..') return undefined;
      parts.push(base);
      cur = parent;
    }
  }
}

export function shortenToHome(absPath: string, home: string = homedir()): string {
  const cleanHome = home && home !== '/' ? posix.normalize(home.replace(/\\/g, '/')).replace(/\/+$/, '') : '';
  const clean = posix.normalize(absPath.replace(/\\/g, '/'));
  if (cleanHome && clean === cleanHome) return '~';
  if (cleanHome && clean.startsWith(`${cleanHome}/`)) return `~${clean.slice(cleanHome.length)}`;
  return clean;
}

/**
 * Pure lexical path normalization against `cwd` and `extraDirs` (for historical diff records
 * that may refer to paths on a remote machine or files deleted long ago).
 * Returns `{ inside: true, path }` when under `cwd` (relative) or an `extraDir` (`~/…` or normalized),
 * else `{ inside: false, hash, displayPath? }` where `displayPath` is the home-shortened (`~/…`) or
 * normalized POSIX path for owner recorded-edit views (never used for disk reads or non-owners).
 */
export function normalizeScopedRecordPath(
  rawPath: string,
  cwd: string | undefined,
  extraDirs: readonly string[] = [],
  home: string = homedir(),
): { inside: true; path: string } | { inside: false; hash: string; displayPath?: string } {
  const hash = createHash('sha256').update(rawPath).digest('hex').slice(0, 32);
  if (!rawPath || rawPath.trim() === '' || rawPath.includes('\0')) return { inside: false, hash };

  const clip = (p: string): string => p.slice(0, WORKSPACE_LIMITS.maxPathChars);
  const cleanSlash = rawPath.replace(/\\/g, '/').trim();
  const insideRel = (rel: string) => rel === '' || (rel !== '..' && !rel.startsWith('../') && !rel.startsWith('/'));

  const normHome = home && home !== '/' ? posix.normalize(home.replace(/\\/g, '/')).replace(/\/+$/, '') : '';
  const expand = (p: string): string => {
    const s = p.replace(/\\/g, '/').trim();
    if (normHome && s === '~') return normHome;
    if (normHome && s.startsWith('~/')) return normHome + s.slice(1);
    return s;
  };
  const cwdIsTilde = cwd !== undefined && (cwd === '~' || cwd.startsWith('~/'));
  const pathIsTilde = cleanSlash === '~' || cleanSlash.startsWith('~/');

  const classifyAbs = (absTarget: string): { inside: true; path: string } | { inside: false; hash: string; displayPath?: string } => {
    const clean = posix.normalize(absTarget);
    if (!clean.startsWith('/')) return { inside: false, hash };
    if (cwd) {
      const absCwd = posix.normalize(expand(cwd)).replace(/\/+$/, '') || '/';
      if (absCwd.startsWith('/')) {
        const rel = posix.relative(absCwd, clean);
        if (insideRel(rel)) return { inside: true, path: clip(rel || '.') };
      }
    }
    for (const ex of extraDirs) {
      if (!ex) continue;
      const absEx = posix.normalize(expand(ex)).replace(/\/+$/, '') || '/';
      if (!absEx.startsWith('/')) continue;
      const rel = posix.relative(absEx, clean);
      if (insideRel(rel)) return { inside: true, path: clip(shortenToHome(clean, home)) };
    }
    return { inside: false, hash, displayPath: clip(shortenToHome(clean, home)) };
  };

  // Relative paths in diff records are relative to cwd unless they traverse above it with `..`.
  if (!cleanSlash.startsWith('/') && !pathIsTilde) {
    const norm = posix.normalize(cleanSlash).replace(/^\.\//, '');
    if (insideRel(norm)) return { inside: true, path: clip(norm === '' ? '.' : norm) };
    if (cwdIsTilde) {
      const cTail = cwd === '~' ? '' : posix.normalize(cwd.slice(2));
      if (cTail !== '..' && !cTail.startsWith('../')) {
        const cleanCTail = cTail === '.' ? '' : cTail.replace(/^\/+/, '');
        const combined = posix.normalize(`${cleanCTail ? `${cleanCTail}/` : ''}${norm}`);
        if (combined !== '..' && !combined.startsWith('../')) {
          const cleanComb = combined === '.' ? '' : combined.replace(/^\/+/, '');
          const rel = posix.relative(`/${cleanCTail}`, `/${cleanComb}`);
          if (insideRel(rel)) return { inside: true, path: clip(rel || '.') };
          const tildePath = clip(cleanComb ? `~/${cleanComb}` : '~');
          for (const ex of extraDirs) {
            if (ex === '~' || ex.startsWith('~/')) {
              const eTail = ex === '~' ? '' : posix.normalize(ex.slice(2));
              if (eTail !== '..' && !eTail.startsWith('../')) {
                const relEx = posix.relative(`/${eTail === '.' ? '' : eTail}`, `/${cleanComb}`);
                if (insideRel(relEx)) return { inside: true, path: tildePath };
              }
            }
          }
          return { inside: false, hash, displayPath: tildePath };
        }
      }
      // Never expand local $HOME against a remote tilde-prefixed cwd when traversing above `~`.
      return { inside: false, hash, displayPath: clip(norm) };
    }
    if (cwd) {
      const absCwd = posix.normalize(expand(cwd)).replace(/\/+$/, '') || '/';
      if (absCwd.startsWith('/')) return classifyAbs(`${absCwd}/${norm}`);
    }
    return { inside: false, hash, displayPath: clip(norm) };
  }

  // Handle tilde-space comparison when both cwd and rawPath start with `~` (remote machines).
  if (cwdIsTilde && pathIsTilde) {
    const cTail = cwd === '~' ? '' : posix.normalize(cwd.slice(2));
    const pTail = cleanSlash === '~' ? '' : posix.normalize(cleanSlash.slice(2));
    if (pTail === '..' || pTail.startsWith('../')) {
      // Stay in lexical form rather than leaking the local daemon's $HOME into remote tilde space.
      return { inside: false, hash, displayPath: clip(`~/${pTail}`) };
    }
    const cleanTail = pTail === '.' ? '' : pTail.replace(/^\/+/, '');
    if (cTail !== '..' && !cTail.startsWith('../')) {
      const rel = posix.relative(`/${cTail === '.' ? '' : cTail}`, `/${cleanTail}`);
      if (insideRel(rel)) return { inside: true, path: clip(rel || '.') };
    }
    const tildePath = clip(cleanTail ? `~/${cleanTail}` : '~');
    for (const ex of extraDirs) {
      if (ex === '~' || ex.startsWith('~/')) {
        const eTail = ex === '~' ? '' : posix.normalize(ex.slice(2));
        if (eTail !== '..' && !eTail.startsWith('../')) {
          const rel = posix.relative(`/${eTail === '.' ? '' : eTail}`, `/${cleanTail}`);
          if (insideRel(rel)) return { inside: true, path: tildePath };
        }
      }
    }
    return { inside: false, hash, displayPath: tildePath };
  }

  if (pathIsTilde && !normHome) {
    const pTail = cleanSlash === '~' ? '' : posix.normalize(cleanSlash.slice(2));
    if (pTail === '..' || pTail.startsWith('../')) return { inside: false, hash, displayPath: clip(`~/${pTail}`) };
    const cleanTail = pTail === '.' ? '' : pTail.replace(/^\/+/, '');
    return { inside: false, hash, displayPath: clip(cleanTail ? `~/${cleanTail}` : '~') };
  }

  return classifyAbs(expand(cleanSlash));
}

// ---- Hunk & Diff pure builders/parsers -------------------------------------

export function clipDiffLine(text: string, maxChars: number = WORKSPACE_LIMITS.maxLineChars): string {
  const clean = text.endsWith('\r') ? text.slice(0, -1) : text;
  if (clean.length <= maxChars) return clean;
  return `${clean.slice(0, Math.max(0, maxChars - 1))}…`;
}

function splitLines(text: string): string[] {
  if (!text) return [];
  const raw = text.split('\n');
  if (raw.length > 0 && raw[raw.length - 1] === '') raw.pop();
  return raw;
}

/**
 * Convert structured patch hunks (`{ oldStart, oldLines, newStart, newLines, lines }`) into
 * normalized `DiffHunk[]` with per-line `oldLine` and `newLine` numbers.
 */
export function structuredPatchToHunks(
  patches: ReadonlyArray<{
    oldStart?: number;
    oldLines?: number;
    newStart?: number;
    newLines?: number;
    lines?: ReadonlyArray<string>;
  }>,
): { hunks: DiffHunk[]; added: number; removed: number } {
  const hunks: DiffHunk[] = [];
  let added = 0;
  let removed = 0;
  for (const p of patches) {
    if (!p || !Array.isArray(p.lines)) continue;
    const oldStart = typeof p.oldStart === 'number' && Number.isFinite(p.oldStart) && p.oldStart >= 0 ? Math.floor(p.oldStart) : 1;
    const newStart = typeof p.newStart === 'number' && Number.isFinite(p.newStart) && p.newStart >= 0 ? Math.floor(p.newStart) : 1;
    let oLine = oldStart;
    let nLine = newStart;
    let oCount = 0;
    let nCount = 0;
    const lines: DiffHunkLine[] = [];
    for (const raw of p.lines) {
      if (typeof raw !== 'string') continue;
      if (raw.startsWith('\\')) continue; // "\ No newline at end of file"
      if (raw.startsWith('+')) {
        lines.push({ kind: 'add', text: clipDiffLine(raw.slice(1)), newLine: nLine++ });
        nCount++;
        added++;
      } else if (raw.startsWith('-')) {
        lines.push({ kind: 'remove', text: clipDiffLine(raw.slice(1)), oldLine: oLine++ });
        oCount++;
        removed++;
      } else {
        const text = raw.startsWith(' ') ? raw.slice(1) : raw;
        lines.push({ kind: 'context', text: clipDiffLine(text), oldLine: oLine++, newLine: nLine++ });
        oCount++;
        nCount++;
      }
    }
    if (lines.length === 0) continue;
    hunks.push({
      oldStart,
      oldLines: typeof p.oldLines === 'number' && Number.isFinite(p.oldLines) && p.oldLines >= 0 ? Math.floor(p.oldLines) : oCount,
      newStart,
      newLines: typeof p.newLines === 'number' && Number.isFinite(p.newLines) && p.newLines >= 0 ? Math.floor(p.newLines) : nCount,
      lines,
    });
  }
  return { hunks, added, removed };
}

/** Build a single creation or deletion hunk from full text content. */
export function contentToCreateHunks(
  content: string,
  op: 'create' | 'delete' = 'create',
): { hunks: DiffHunk[]; added: number; removed: number } {
  const src = splitLines(content);
  if (src.length === 0) return { hunks: [], added: 0, removed: 0 };
  if (op === 'delete') {
    return {
      hunks: [
        {
          oldStart: 1,
          oldLines: src.length,
          newStart: 0,
          newLines: 0,
          lines: src.map((t, i) => ({ kind: 'remove' as const, text: clipDiffLine(t), oldLine: i + 1 })),
        },
      ],
      added: 0,
      removed: src.length,
    };
  }
  return {
    hunks: [
      {
        oldStart: 0,
        oldLines: 0,
        newStart: 1,
        newLines: src.length,
        lines: src.map((t, i) => ({ kind: 'add' as const, text: clipDiffLine(t), newLine: i + 1 })),
      },
    ],
    added: src.length,
    removed: 0,
  };
}

/**
 * Compute unified diff hunks with line numbers from `oldText` → `newText`.
 * Uses Myers O(ND) shortest edit script with a hard complexity cap so very large inputs
 * degrade gracefully to a direct remove+add hunk rather than hanging or OOMing.
 */
export function diffLinesToHunks(
  oldText: string,
  newText: string,
  contextLines = 3,
): { hunks: DiffHunk[]; added: number; removed: number } {
  if (oldText === newText) return { hunks: [], added: 0, removed: 0 };
  const a = splitLines(oldText);
  const b = splitLines(newText);
  if (a.length === 0) return contentToCreateHunks(newText, 'create');
  if (b.length === 0) return contentToCreateHunks(oldText, 'delete');

  // Trim shared prefix & suffix first for speed.
  let prefix = 0;
  const minLen = Math.min(a.length, b.length);
  while (prefix < minLen && a[prefix] === b[prefix]) prefix++;
  let suffix = 0;
  while (suffix < minLen - prefix && a[a.length - 1 - suffix] === b[b.length - 1 - suffix]) suffix++;

  const aMid = a.slice(prefix, a.length - suffix);
  const bMid = b.slice(prefix, b.length - suffix);

  type Op = { kind: 'context' | 'add' | 'remove'; text: string; oldLine?: number; newLine?: number };
  let ops: Op[];

  if (aMid.length + bMid.length > WORKSPACE_LIMITS.maxDiffInputLines) {
    // Bounded fallback for huge edits: show changed middle block with surrounding context.
    ops = [];
    const ctxBefore = Math.max(0, prefix - contextLines);
    for (let i = ctxBefore; i < prefix; i++) ops.push({ kind: 'context', text: a[i]!, oldLine: i + 1, newLine: i + 1 });
    for (let i = 0; i < aMid.length; i++) ops.push({ kind: 'remove', text: aMid[i]!, oldLine: prefix + i + 1 });
    for (let i = 0; i < bMid.length; i++) ops.push({ kind: 'add', text: bMid[i]!, newLine: prefix + i + 1 });
    const ctxAfter = Math.min(suffix, contextLines);
    for (let i = 0; i < ctxAfter; i++) {
      const oi = a.length - suffix + i;
      const ni = b.length - suffix + i;
      ops.push({ kind: 'context', text: a[oi]!, oldLine: oi + 1, newLine: ni + 1 });
    }
  } else {
    const midOps = myersDiff(aMid, bMid, prefix + 1, prefix + 1);
    ops = [];
    for (let i = 0; i < prefix; i++) ops.push({ kind: 'context', text: a[i]!, oldLine: i + 1, newLine: i + 1 });
    ops.push(...midOps);
    for (let i = 0; i < suffix; i++) {
      const oi = a.length - suffix + i;
      const ni = b.length - suffix + i;
      ops.push({ kind: 'context', text: a[oi]!, oldLine: oi + 1, newLine: ni + 1 });
    }
  }

  return groupOpsIntoHunks(ops, contextLines);
}

function myersDiff(
  a: readonly string[],
  b: readonly string[],
  oldBase: number,
  newBase: number,
): DiffHunkLine[] {
  const n = a.length;
  const m = b.length;
  const max = n + m;
  const maxD = Math.min(max, 1500);
  const offset = maxD;
  const v = new Int32Array(2 * maxD + 1);
  const trace: Int32Array[] = [];

  let foundD = -1;
  for (let d = 0; d <= maxD; d++) {
    trace.push(v.slice());
    for (let k = -d; k <= d; k += 2) {
      let x: number;
      if (k === -d || (k !== d && v[k - 1 + offset]! < v[k + 1 + offset]!)) {
        x = v[k + 1 + offset]!;
      } else {
        x = v[k - 1 + offset]! + 1;
      }
      let y = x - k;
      while (x < n && y < m && a[x] === b[y]) {
        x++;
        y++;
      }
      v[k + offset] = x;
      if (x >= n && y >= m) {
        foundD = d;
        break;
      }
    }
    if (foundD >= 0) break;
  }

  if (foundD < 0) {
    // Exceeded edit distance budget: emit remove then add.
    const out: DiffHunkLine[] = [];
    for (let i = 0; i < n; i++) out.push({ kind: 'remove', text: a[i]!, oldLine: oldBase + i });
    for (let j = 0; j < m; j++) out.push({ kind: 'add', text: b[j]!, newLine: newBase + j });
    return out;
  }

  // Backtrack shortest edit script.
  const rev: DiffHunkLine[] = [];
  let x = n;
  let y = m;
  for (let d = foundD; d > 0; d--) {
    const prev = trace[d]!;
    const k = x - y;
    let prevK: number;
    if (k === -d || (k !== d && prev[k - 1 + offset]! < prev[k + 1 + offset]!)) {
      prevK = k + 1;
    } else {
      prevK = k - 1;
    }
    const prevX = prev[prevK + offset]!;
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      x--;
      y--;
      rev.push({ kind: 'context', text: a[x]!, oldLine: oldBase + x, newLine: newBase + y });
    }
    if (x === prevX) {
      y--;
      rev.push({ kind: 'add', text: b[y]!, newLine: newBase + y });
    } else {
      x--;
      rev.push({ kind: 'remove', text: a[x]!, oldLine: oldBase + x });
    }
  }
  while (x > 0 && y > 0) {
    x--;
    y--;
    rev.push({ kind: 'context', text: a[x]!, oldLine: oldBase + x, newLine: newBase + y });
  }
  rev.reverse();
  return rev;
}

function groupOpsIntoHunks(
  ops: ReadonlyArray<DiffHunkLine>,
  contextLines: number,
): { hunks: DiffHunk[]; added: number; removed: number } {
  const changeIdx: number[] = [];
  let added = 0;
  let removed = 0;
  for (let i = 0; i < ops.length; i++) {
    const op = ops[i]!;
    if (op.kind === 'add') {
      added++;
      changeIdx.push(i);
    } else if (op.kind === 'remove') {
      removed++;
      changeIdx.push(i);
    }
  }
  if (changeIdx.length === 0) return { hunks: [], added: 0, removed: 0 };

  const ranges: Array<{ start: number; end: number }> = [];
  for (const idx of changeIdx) {
    const s = Math.max(0, idx - contextLines);
    const e = Math.min(ops.length - 1, idx + contextLines);
    const last = ranges[ranges.length - 1];
    if (last && s <= last.end + 1) {
      last.end = Math.max(last.end, e);
    } else {
      ranges.push({ start: s, end: e });
    }
  }

  const hunks: DiffHunk[] = [];
  for (const r of ranges) {
    const slice = ops.slice(r.start, r.end + 1).map((l) => ({ ...l, text: clipDiffLine(l.text) }));
    let oldStart = 0;
    let newStart = 0;
    let oldLines = 0;
    let newLines = 0;
    for (const l of slice) {
      if (l.oldLine !== undefined) {
        if (oldStart === 0) oldStart = l.oldLine;
        oldLines++;
      }
      if (l.newLine !== undefined) {
        if (newStart === 0) newStart = l.newLine;
        newLines++;
      }
    }
    hunks.push({ oldStart, oldLines, newStart, newLines, lines: slice });
  }
  return { hunks, added, removed };
}

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/;

function cleanGitPath(raw: string): string {
  const t = raw.trim();
  // Unquote git C-style quoted paths if wrapped in quotes.
  const unquoted = t.startsWith('"') && t.endsWith('"') && t.length >= 2 ? t.slice(1, -1) : t;
  return unquoted.replace(/^[ab]\//, '');
}

/**
 * Parse a standard unified diff (single-file or multi-file `diff --git` / `---` / `+++` / `@@`)
 * into structured `DiffFilePatch[]` with line numbers, rename metadata, and binary flags.
 */
export function parseUnifiedDiff(raw: string, fallbackPath?: string, fallbackOp: DiffPatchOp = 'edit'): DiffFilePatch[] {
  if (!raw || !raw.trim()) return [];
  const lines = raw.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  const files: DiffFilePatch[] = [];

  let cur: DiffFilePatch | undefined;
  let curHunk: DiffHunk | undefined;
  let oldLine = 0;
  let newLine = 0;
  let remOld = 0;
  let remNew = 0;
  let sawFromDevNull = false;
  let sawToDevNull = false;
  let pendingFrom: string | undefined;

  const finishHunk = () => {
    if (cur && curHunk && curHunk.lines.length > 0) {
      cur.hunks.push(curHunk);
    }
    curHunk = undefined;
    remOld = 0;
    remNew = 0;
  };
  const finishFile = () => {
    finishHunk();
    if (!cur) return;
    let a = 0;
    let r = 0;
    for (const h of cur.hunks) {
      for (const l of h.lines) {
        if (l.kind === 'add') a++;
        else if (l.kind === 'remove') r++;
      }
    }
    if (!cur.binary) {
      cur.added = a;
      cur.removed = r;
    }
    if (sawFromDevNull && cur.op !== 'move') cur.op = 'create';
    else if (sawToDevNull && cur.op !== 'move') cur.op = 'delete';
    files.push(cur);
    cur = undefined;
    sawFromDevNull = false;
    sawToDevNull = false;
    pendingFrom = undefined;
  };
  const ensureFile = (path?: string) => {
    if (!cur) {
      cur = { path: path || fallbackPath || '', op: fallbackOp, hunks: [] };
    } else if (path && !cur.path) {
      cur.path = path;
    }
    return cur;
  };

  for (const rawLine of lines) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;

    // While inside an active hunk with expected old/new lines remaining, parse hunk lines BEFORE
    // checking `--- ` / `+++ ` headers so deleting `-- comment` / `---` or adding `++ foo` never
    // breaks the hunk.
    if (curHunk && (remOld > 0 || remNew > 0)) {
      if (line.startsWith('\\')) continue;
      if (line.startsWith('+') && remNew > 0) {
        curHunk.lines.push({ kind: 'add', text: clipDiffLine(line.slice(1)), newLine: newLine++ });
        remNew--;
        continue;
      }
      if (line.startsWith('-') && remOld > 0) {
        curHunk.lines.push({ kind: 'remove', text: clipDiffLine(line.slice(1)), oldLine: oldLine++ });
        remOld--;
        continue;
      }
      if ((line.startsWith(' ') || line === '') && remOld > 0 && remNew > 0) {
        curHunk.lines.push({
          kind: 'context',
          text: clipDiffLine(line.startsWith(' ') ? line.slice(1) : ''),
          oldLine: oldLine++,
          newLine: newLine++,
        });
        remOld--;
        remNew--;
        continue;
      }
    }

    if (line.startsWith('diff --git ')) {
      finishFile();
      const m = /^diff --git (?:"?a\/(.+?)"?|\S+) (?:"?b\/(.+?)"?|\S+)$/.exec(line);
      const aPath = m?.[1];
      const bPath = m?.[2];
      cur = { path: bPath || aPath || fallbackPath || '', op: 'edit', hunks: [] };
      if (aPath && bPath && aPath !== bPath) {
        cur.op = 'move';
        cur.fromPath = aPath;
      }
      continue;
    }
    if (line.startsWith('new file mode ')) {
      ensureFile().op = 'create';
      continue;
    }
    if (line.startsWith('deleted file mode ')) {
      ensureFile().op = 'delete';
      continue;
    }
    if (line.startsWith('rename from ')) {
      pendingFrom = line.slice('rename from '.length).trim();
      const f = ensureFile();
      f.op = 'move';
      f.fromPath = pendingFrom;
      continue;
    }
    if (line.startsWith('rename to ')) {
      const to = line.slice('rename to '.length).trim();
      const f = ensureFile(to);
      f.op = 'move';
      f.path = to;
      if (pendingFrom) f.fromPath = pendingFrom;
      continue;
    }
    if (line.startsWith('Binary files ') && line.endsWith(' differ')) {
      const f = ensureFile();
      f.binary = true;
      continue;
    }
    if (line === 'GIT binary patch') {
      const f = ensureFile();
      f.binary = true;
      continue;
    }
    if (line.startsWith('--- ')) {
      finishHunk();
      if (cur && cur.hunks.length > 0) finishFile();
      const target = line.slice(4).split('\t')[0]!.trim();
      if (target === '/dev/null') {
        sawFromDevNull = true;
        ensureFile();
      } else {
        const cleaned = cleanGitPath(target);
        if (!cur) cur = { path: cleaned, op: fallbackOp, hunks: [] };
        else if (!cur.path) cur.path = cleaned;
      }
      continue;
    }
    if (line.startsWith('+++ ')) {
      const target = line.slice(4).split('\t')[0]!.trim();
      if (target === '/dev/null') {
        sawToDevNull = true;
        ensureFile().op = 'delete';
      } else {
        const cleaned = cleanGitPath(target);
        const f = ensureFile(cleaned);
        f.path = cleaned;
        if (sawFromDevNull) f.op = 'create';
      }
      continue;
    }

    const hm = HUNK_HEADER_RE.exec(line);
    if (hm) {
      finishHunk();
      ensureFile();
      const oStart = Number.parseInt(hm[1]!, 10);
      const oLines = hm[2] !== undefined ? Number.parseInt(hm[2], 10) : 1;
      const nStart = Number.parseInt(hm[3]!, 10);
      const nLines = hm[4] !== undefined ? Number.parseInt(hm[4], 10) : 1;
      const header = hm[5]?.trim();
      oldLine = oStart;
      newLine = nStart;
      remOld = oLines;
      remNew = nLines;
      curHunk = {
        oldStart: oStart,
        oldLines: oLines,
        newStart: nStart,
        newLines: nLines,
        ...(header ? { header } : {}),
        lines: [],
      };
      continue;
    }
  }

  finishFile();
  return files.filter((f) => f.path !== '' || f.hunks.length > 0 || f.binary);
}

/**
 * Parse apply-patch text (`*** Begin Patch` / `*** Add File:` / `*** Update File:` /
 * `*** Delete File:` / `*** Move to:` / `@@`) into `DiffFilePatch[]`.
 * Falls back to `parseUnifiedDiff` when no `*** ` file headers are present.
 */
export function parseApplyPatch(raw: string, fallbackPath?: string, fallbackOp: DiffPatchOp = 'edit'): DiffFilePatch[] {
  if (!raw || !raw.trim()) return [];
  if (!/^\*\*\* (Add|Update|Delete) File:/m.test(raw)) {
    return parseUnifiedDiff(raw, fallbackPath, fallbackOp);
  }
  const lines = raw.split('\n');
  const files: DiffFilePatch[] = [];
  let cur: DiffFilePatch | undefined;
  let curHunk: DiffHunk | undefined;
  let oLine = 1;
  let nLine = 1;

  const finishHunk = () => {
    if (cur && curHunk && curHunk.lines.length > 0) {
      curHunk.oldLines = curHunk.lines.filter((l) => l.kind !== 'add').length;
      curHunk.newLines = curHunk.lines.filter((l) => l.kind !== 'remove').length;
      cur.hunks.push(curHunk);
    }
    curHunk = undefined;
  };
  const finishFile = () => {
    finishHunk();
    if (!cur) return;
    let a = 0;
    let r = 0;
    for (const h of cur.hunks) {
      for (const l of h.lines) {
        if (l.kind === 'add') a++;
        else if (l.kind === 'remove') r++;
      }
    }
    cur.added = a;
    cur.removed = r;
    files.push(cur);
    cur = undefined;
  };

  for (const rawLine of lines) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (line === '*** Begin Patch' || line === '*** End Patch' || line === '*** End of File') continue;

    if (line.startsWith('*** Add File: ')) {
      finishFile();
      cur = { path: line.slice('*** Add File: '.length).trim(), op: 'create', hunks: [] };
      oLine = 0;
      nLine = 1;
      curHunk = { oldStart: 0, oldLines: 0, newStart: 1, newLines: 0, lines: [] };
      continue;
    }
    if (line.startsWith('*** Update File: ')) {
      finishFile();
      cur = { path: line.slice('*** Update File: '.length).trim(), op: 'edit', hunks: [] };
      oLine = 1;
      nLine = 1;
      continue;
    }
    if (line.startsWith('*** Delete File: ')) {
      finishFile();
      cur = { path: line.slice('*** Delete File: '.length).trim(), op: 'delete', hunks: [] };
      oLine = 1;
      nLine = 0;
      continue;
    }
    if (line.startsWith('*** Move to: ') && cur) {
      const to = line.slice('*** Move to: '.length).trim();
      cur.fromPath = cur.path;
      cur.path = to;
      cur.op = 'move';
      continue;
    }
    if (line.startsWith('@@') && cur) {
      finishHunk();
      const hm = HUNK_HEADER_RE.exec(line);
      if (hm) {
        oLine = Number.parseInt(hm[1]!, 10);
        nLine = Number.parseInt(hm[3]!, 10);
        const header = hm[5]?.trim();
        curHunk = {
          oldStart: oLine,
          oldLines: hm[2] !== undefined ? Number.parseInt(hm[2], 10) : 1,
          newStart: nLine,
          newLines: hm[4] !== undefined ? Number.parseInt(hm[4], 10) : 1,
          ...(header ? { header } : {}),
          lines: [],
        };
      } else {
        const header = line.slice(2).trim();
        curHunk = {
          oldStart: oLine,
          oldLines: 0,
          newStart: nLine,
          newLines: 0,
          ...(header ? { header } : {}),
          lines: [],
        };
      }
      continue;
    }
    if (!cur) continue;
    if (!curHunk) {
      curHunk = {
        oldStart: cur.op === 'create' ? 0 : oLine,
        oldLines: 0,
        newStart: cur.op === 'delete' ? 0 : nLine,
        newLines: 0,
        lines: [],
      };
    }
    if (line.startsWith('+')) {
      curHunk.lines.push({ kind: 'add', text: clipDiffLine(line.slice(1)), newLine: nLine++ });
    } else if (line.startsWith('-')) {
      curHunk.lines.push({ kind: 'remove', text: clipDiffLine(line.slice(1)), oldLine: oLine++ });
    } else if (line.startsWith(' ')) {
      curHunk.lines.push({ kind: 'context', text: clipDiffLine(line.slice(1)), oldLine: oLine++, newLine: nLine++ });
    }
  }
  finishFile();
  return files;
}

// ---- Scope, secrets, and pagination for diffs ------------------------------

export function applyScopeAndSecretsToPatches(
  patches: readonly DiffFilePatch[],
  opts: {
    cwd?: string;
    extraDirs?: readonly string[];
    home?: string;
    allowSecrets: boolean;
    /** When true (owner at full tier on recorded edits), include outside-scope patches tagged `outside: true` instead of omitting them. Default false (fail-closed). */
    allowOutside?: boolean;
    filterPath?: string;
  },
): { files: DiffFilePatch[]; outside: number; cut: boolean } {
  const allowOutside = opts.allowOutside === true;
  const outsideHashes = new Set<string>();
  const out: DiffFilePatch[] = [];
  let cut = false;
  const normFilter = opts.filterPath
    ? normalizeScopedRecordPath(opts.filterPath, opts.cwd, opts.extraDirs, opts.home)
    : undefined;
  const wantPath = normFilter
    ? normFilter.inside
      ? normFilter.path
      : allowOutside
        ? normFilter.displayPath
        : undefined
    : undefined;

  for (const p of patches) {
    const norm = normalizeScopedRecordPath(p.path, opts.cwd, opts.extraDirs, opts.home);
    let resolvedPath: string;
    let isOutside = false;
    if (norm.inside) {
      resolvedPath = norm.path;
    } else if (allowOutside && norm.displayPath) {
      resolvedPath = norm.displayPath;
      isOutside = true;
    } else {
      outsideHashes.add(norm.hash);
      continue;
    }

    let fromPath: string | undefined;
    if (p.fromPath) {
      const nf = normalizeScopedRecordPath(p.fromPath, opts.cwd, opts.extraDirs, opts.home);
      if (nf.inside) fromPath = nf.path;
      else if (allowOutside && nf.displayPath) fromPath = nf.displayPath;
    }
    if (opts.filterPath !== undefined && (wantPath === undefined || (resolvedPath !== wantPath && fromPath !== wantPath))) {
      continue;
    }

    if (out.length >= WORKSPACE_LIMITS.maxDiffFilesPerItem) {
      cut = true;
      continue;
    }

    const secret =
      isSecretShapedPath(resolvedPath) ||
      (fromPath !== undefined && isSecretShapedPath(fromPath)) ||
      (p.fromPath !== undefined && isSecretShapedPath(p.fromPath));
    if (secret && !opts.allowSecrets) {
      out.push({
        path: resolvedPath,
        op: p.op,
        ...(fromPath ? { fromPath } : {}),
        ...(p.added !== undefined ? { added: p.added } : {}),
        ...(p.removed !== undefined ? { removed: p.removed } : {}),
        ...(isOutside ? { outside: true as const } : {}),
        secret: true,
        redacted: 'secret',
        hunks: [],
      });
      continue;
    }
    const { outside: _prevOutside, ...restPatch } = p;
    out.push({
      ...restPatch,
      path: resolvedPath,
      ...(fromPath ? { fromPath } : {}),
      ...(isOutside ? { outside: true as const } : {}),
      ...(secret ? { secret: true as const } : {}),
    });
  }
  return { files: out, outside: outsideHashes.size, cut };
}

interface DiffCursor {
  f: number;
  h: number;
  l: number;
}

function parseDiffCursor(raw?: string): DiffCursor {
  if (!raw) return { f: 0, h: 0, l: 0 };
  const m = /^f:(\d+):h:(\d+):l:(\d+)$/.exec(raw.trim());
  if (!m) return { f: 0, h: 0, l: 0 };
  return {
    f: Math.max(0, Number.parseInt(m[1]!, 10)),
    h: Math.max(0, Number.parseInt(m[2]!, 10)),
    l: Math.max(0, Number.parseInt(m[3]!, 10)),
  };
}

function formatDiffCursor(c: DiffCursor): string {
  return `f:${c.f}:h:${c.h}:l:${c.l}`;
}

/**
 * Bound a list of `DiffFilePatch` objects by `maxLines` and `maxBytes`, starting from `cursor`.
 * Always makes forward progress (emits at least one line when one exists) so a caller can page
 * through any diff deterministically with `nextCursor`.
 */
/** Clamp an optional finite number to an integer in `[min, max]`, falling back on non-finite / NaN inputs. */
export function clampInt(v: unknown, fallback: number, min: number, max: number): number {
  const n = typeof v === 'number' && Number.isFinite(v) ? Math.floor(v) : fallback;
  return Math.max(min, Math.min(max, n));
}

export function paginateDiffFiles(
  files: readonly DiffFilePatch[],
  opts: { cursor?: string; maxLines?: number; maxBytes?: number } = {},
): { files: DiffFilePatch[]; truncated: boolean; nextCursor?: string } {
  const maxLines = clampInt(opts.maxLines, WORKSPACE_LIMITS.defaultMaxDiffLines, 1, WORKSPACE_LIMITS.maxDiffLines);
  const maxBytes = clampInt(opts.maxBytes, WORKSPACE_LIMITS.defaultMaxDiffBytes, 1024, WORKSPACE_LIMITS.maxDiffBytes);
  const start = parseDiffCursor(opts.cursor);

  const out: DiffFilePatch[] = [];
  let linesUsed = 0;
  let bytesUsed = 0;

  for (let fi = start.f; fi < files.length; fi++) {
    const file = files[fi]!;
    const hStart = fi === start.f ? start.h : 0;
    const baseCost = Buffer.byteLength(file.path, 'utf8') + 128;

    // Metadata-only file (binary / oversized / secret redacted / no hunks).
    if (file.hunks.length === 0) {
      if (out.length > 0 && bytesUsed + baseCost > maxBytes) {
        return { files: out, truncated: true, nextCursor: formatDiffCursor({ f: fi, h: 0, l: 0 }) };
      }
      out.push({ ...file, hunks: [] });
      bytesUsed += baseCost;
      continue;
    }

    const outHunks: DiffHunk[] = [];
    for (let hi = hStart; hi < file.hunks.length; hi++) {
      const hunk = file.hunks[hi]!;
      const lStart = fi === start.f && hi === start.h ? start.l : 0;
      const outLines: DiffHunkLine[] = [];

      for (let li = lStart; li < hunk.lines.length; li++) {
        const line = hunk.lines[li]!;
        const lineBytes = Buffer.byteLength(line.text, 'utf8') + 48;
        const hasProgress = linesUsed > 0 || out.length > 0 || outHunks.length > 0 || outLines.length > 0;
        if (hasProgress && (linesUsed + 1 > maxLines || bytesUsed + lineBytes > maxBytes)) {
          if (outLines.length > 0) outHunks.push({ ...hunk, lines: outLines });
          if (outHunks.length > 0) out.push({ ...file, hunks: outHunks });
          return { files: out, truncated: true, nextCursor: formatDiffCursor({ f: fi, h: hi, l: li }) };
        }
        outLines.push(line);
        linesUsed++;
        bytesUsed += lineBytes;
      }

      if (outLines.length > 0) outHunks.push({ ...hunk, lines: outLines });
    }
    if (outHunks.length > 0 || hStart === 0) {
      out.push({ ...file, hunks: outHunks });
      bytesUsed += baseCost;
    }
  }

  return { files: out, truncated: false };
}

/**
 * Bound a list of `SessionDiffFileEntry` objects (each with 0 or 1 `patch`) by `maxLines` and `maxBytes`.
 */
export function paginateDiffEntries(
  entries: readonly SessionDiffFileEntry[],
  opts: { cursor?: string; maxLines?: number; maxBytes?: number } = {},
): { entries: SessionDiffFileEntry[]; truncated: boolean; nextCursor?: string } {
  const maxLines = clampInt(opts.maxLines, WORKSPACE_LIMITS.defaultMaxDiffLines, 1, WORKSPACE_LIMITS.maxDiffLines);
  const maxBytes = clampInt(opts.maxBytes, WORKSPACE_LIMITS.defaultMaxDiffBytes, 1024, WORKSPACE_LIMITS.maxDiffBytes);
  const start = parseDiffCursor(opts.cursor);

  const out: SessionDiffFileEntry[] = [];
  let linesUsed = 0;
  let bytesUsed = 0;

  for (let ei = start.f; ei < entries.length; ei++) {
    const entry = entries[ei]!;
    const patch = entry.patch;
    const hStart = ei === start.f ? start.h : 0;
    const baseCost = 160;

    if (!patch || patch.hunks.length === 0) {
      if (out.length > 0 && bytesUsed + baseCost > maxBytes) {
        return { entries: out, truncated: true, nextCursor: formatDiffCursor({ f: ei, h: 0, l: 0 }) };
      }
      out.push(entry);
      bytesUsed += baseCost;
      continue;
    }

    const outHunks: DiffHunk[] = [];
    for (let hi = hStart; hi < patch.hunks.length; hi++) {
      const hunk = patch.hunks[hi]!;
      const lStart = ei === start.f && hi === start.h ? start.l : 0;
      const outLines: DiffHunkLine[] = [];

      for (let li = lStart; li < hunk.lines.length; li++) {
        const line = hunk.lines[li]!;
        const lineBytes = Buffer.byteLength(line.text, 'utf8') + 48;
        const hasProgress = linesUsed > 0 || out.length > 0 || outHunks.length > 0 || outLines.length > 0;
        if (hasProgress && (linesUsed + 1 > maxLines || bytesUsed + lineBytes > maxBytes)) {
          if (outLines.length > 0) outHunks.push({ ...hunk, lines: outLines });
          if (outHunks.length > 0) out.push({ ...entry, patch: { ...patch, hunks: outHunks } });
          return { entries: out, truncated: true, nextCursor: formatDiffCursor({ f: ei, h: hi, l: li }) };
        }
        outLines.push(line);
        linesUsed++;
        bytesUsed += lineBytes;
      }
      if (outLines.length > 0) outHunks.push({ ...hunk, lines: outLines });
    }
    if (outHunks.length > 0 || hStart === 0) {
      out.push({ ...entry, patch: { ...patch, hunks: outHunks } });
      bytesUsed += baseCost;
    }
  }

  return { entries: out, truncated: false };
}

// ---- Remote executor answer sanitization (SI-9) ----------------------------

const VALID_PATCH_OPS = new Set<DiffPatchOp>(['create', 'edit', 'delete', 'move']);
const VALID_LINE_KINDS = new Set(['context', 'add', 'remove']);
const VALID_SOURCES = new Set<ItemDiffSource>(['store', 'log', 'transcript', 'turn_diff', 'none']);
const VALID_REASONS = new Set<ItemDiffUnavailableReason>([
  'no_content',
  'truncated_in_transcript',
  'compacted',
  'rewritten',
  'log_trimmed',
  'evicted',
  'machine_away',
  'unsupported',
  'not_found',
  'outside_scope',
  'secret',
]);

function clampNonNegInt(v: unknown, max = 10_000_000): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.min(max, Math.floor(v)) : undefined;
}

function sanitizeHunks(raw: unknown, budget: { lines: number; bytes: number }): { hunks: DiffHunk[]; truncated: boolean } {
  if (!Array.isArray(raw)) return { hunks: [], truncated: false };
  const out: DiffHunk[] = [];
  let truncated = false;
  for (const h of raw) {
    if (!h || typeof h !== 'object' || Array.isArray(h)) continue;
    const hr = h as Record<string, unknown>;
    if (!Array.isArray(hr.lines)) continue;
    const lines: DiffHunkLine[] = [];
    for (const l of hr.lines) {
      if (!l || typeof l !== 'object' || Array.isArray(l)) continue;
      const lr = l as Record<string, unknown>;
      if (typeof lr.kind !== 'string' || !VALID_LINE_KINDS.has(lr.kind) || typeof lr.text !== 'string') continue;
      const text = clipDiffLine(lr.text);
      const cost = Buffer.byteLength(text, 'utf8') + 48;
      if (budget.lines <= 0 || budget.bytes < cost) {
        truncated = true;
        break;
      }
      budget.lines--;
      budget.bytes -= cost;
      const oldLine = clampNonNegInt(lr.oldLine, Number.MAX_SAFE_INTEGER);
      const newLine = clampNonNegInt(lr.newLine, Number.MAX_SAFE_INTEGER);
      lines.push({
        kind: lr.kind as DiffHunkLine['kind'],
        text,
        ...(oldLine !== undefined && oldLine >= 1 ? { oldLine } : {}),
        ...(newLine !== undefined && newLine >= 1 ? { newLine } : {}),
      });
    }
    if (lines.length > 0) {
      const header = typeof hr.header === 'string' && hr.header ? clipDiffLine(hr.header, 256) : undefined;
      out.push({
        oldStart: clampNonNegInt(hr.oldStart, Number.MAX_SAFE_INTEGER) ?? 0,
        oldLines: clampNonNegInt(hr.oldLines, Number.MAX_SAFE_INTEGER) ?? 0,
        newStart: clampNonNegInt(hr.newStart, Number.MAX_SAFE_INTEGER) ?? 0,
        newLines: clampNonNegInt(hr.newLines, Number.MAX_SAFE_INTEGER) ?? 0,
        ...(header ? { header } : {}),
        lines,
      });
    }
    if (truncated) break;
  }
  return { hunks: out, truncated };
}

/**
 * Sanitize one `DiffFilePatch` from an untrusted remote executor (SI-9):
 * enforces scope isolation (`cwd` + `extraDirs`), fail-closed secret redaction (`allowSecrets === true`
 * required to keep secret hunks), valid ops, path length, binary/oversized/secret invariants
 * (never hunks when binary/oversized/secret-redacted), and caller line/byte budgets.
 */
export function sanitizeDiffFilePatch(
  raw: unknown,
  budget: { lines: number; bytes: number },
  opts: { allowSecrets?: boolean; allowOutside?: boolean; cwd?: string; extraDirs?: readonly string[]; filterPath?: string } = {},
): { patch?: DiffFilePatch; outside?: boolean; truncated: boolean } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { truncated: false };
  const r = raw as Record<string, unknown>;
  if (typeof r.path !== 'string' || !r.path || r.path.includes('\0')) return { truncated: false };
  const allowOutside = opts.allowOutside === true;
  const rawPath = r.path.slice(0, WORKSPACE_LIMITS.maxPathChars);
  const norm = normalizeScopedRecordPath(rawPath, opts.cwd, opts.extraDirs);
  let path: string;
  let isOutside = false;
  if (norm.inside) {
    path = norm.path;
  } else if (allowOutside && norm.displayPath) {
    path = norm.displayPath;
    isOutside = true;
  } else {
    return { outside: true, truncated: false };
  }

  let fromPath: string | undefined;
  if (typeof r.fromPath === 'string' && r.fromPath && !r.fromPath.includes('\0')) {
    const nf = normalizeScopedRecordPath(r.fromPath.slice(0, WORKSPACE_LIMITS.maxPathChars), opts.cwd, opts.extraDirs);
    if (nf.inside) fromPath = nf.path;
    else if (allowOutside && nf.displayPath) fromPath = nf.displayPath;
  }

  if (opts.filterPath) {
    const nf = normalizeScopedRecordPath(opts.filterPath, opts.cwd, opts.extraDirs);
    const want = nf.inside ? nf.path : allowOutside ? nf.displayPath : undefined;
    if (want === undefined || (path !== want && fromPath !== want)) return { truncated: false };
  }

  const metaCost = Buffer.byteLength(path, 'utf8') + 128;
  if (budget.bytes < metaCost) return { truncated: true };
  budget.bytes -= metaCost;

  const op: DiffPatchOp = typeof r.op === 'string' && VALID_PATCH_OPS.has(r.op as DiffPatchOp) ? (r.op as DiffPatchOp) : 'edit';
  const added = clampNonNegInt(r.added);
  const removed = clampNonNegInt(r.removed);
  const size = clampNonNegInt(r.size, Number.MAX_SAFE_INTEGER);
  const binary = r.binary === true ? (true as const) : undefined;
  const oversized = r.oversized === true ? (true as const) : undefined;
  const secretPath =
    isSecretShapedPath(path) ||
    (fromPath !== undefined && isSecretShapedPath(fromPath)) ||
    (typeof r.fromPath === 'string' && isSecretShapedPath(r.fromPath));
  const secret = r.secret === true || secretPath ? (true as const) : undefined;
  // Fail-closed: secret-shaped files are always redacted unless explicitly permitted.
  const redacted = r.redacted === 'secret' || (secret && opts.allowSecrets !== true) ? ('secret' as const) : undefined;

  if (binary || oversized || redacted) {
    return {
      patch: {
        path,
        op,
        ...(fromPath ? { fromPath } : {}),
        ...(added !== undefined ? { added } : {}),
        ...(removed !== undefined ? { removed } : {}),
        ...(binary ? { binary } : {}),
        ...(oversized ? { oversized } : {}),
        ...(size !== undefined ? { size } : {}),
        ...(isOutside ? { outside: true as const } : {}),
        ...(secret ? { secret } : {}),
        ...(redacted ? { redacted } : {}),
        hunks: [],
      },
      truncated: false,
    };
  }

  const { hunks, truncated } = sanitizeHunks(r.hunks, budget);
  return {
    patch: {
      path,
      op,
      ...(fromPath ? { fromPath } : {}),
      ...(added !== undefined ? { added } : {}),
      ...(removed !== undefined ? { removed } : {}),
      ...(size !== undefined ? { size } : {}),
      ...(isOutside ? { outside: true as const } : {}),
      ...(secret ? { secret } : {}),
      hunks,
    },
    truncated,
  };
}

export function sanitizeItemDiffAnswer(
  raw: unknown,
  expected: {
    sessionKey: string;
    itemId: string;
    cwd?: string;
    extraDirs?: readonly string[];
    filterPath?: string;
    allowSecrets?: boolean;
    allowOutside?: boolean;
    maxLines?: number;
    maxBytes?: number;
  },
): SessionItemDiffAnswer {
  const r = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const source: ItemDiffSource = typeof r.source === 'string' && VALID_SOURCES.has(r.source as ItemDiffSource) ? (r.source as ItemDiffSource) : 'none';
  const reason = typeof r.reason === 'string' && VALID_REASONS.has(r.reason as ItemDiffUnavailableReason) ? (r.reason as ItemDiffUnavailableReason) : undefined;
  const turnId = typeof r.turnId === 'string' && r.turnId ? r.turnId.slice(0, 256) : undefined;
  const budget = {
    lines: Math.max(1, Math.min(WORKSPACE_LIMITS.maxDiffLines, Math.floor(expected.maxLines ?? WORKSPACE_LIMITS.defaultMaxDiffLines))),
    bytes: Math.max(1024, Math.min(WORKSPACE_LIMITS.maxDiffBytes, Math.floor(expected.maxBytes ?? WORKSPACE_LIMITS.defaultMaxDiffBytes))),
  };
  const files: DiffFilePatch[] = [];
  let hostTruncated = false;
  let extraOutside = 0;
  if (Array.isArray(r.files)) {
    for (const entry of r.files) {
      if (files.length >= WORKSPACE_LIMITS.maxDiffFilesPerItem) {
        hostTruncated = true;
        break;
      }
      const res = sanitizeDiffFilePatch(entry, budget, {
        allowSecrets: expected.allowSecrets,
        allowOutside: expected.allowOutside,
        cwd: expected.cwd,
        extraDirs: expected.extraDirs,
        filterPath: expected.filterPath,
      });
      if (res.outside) {
        extraOutside++;
        continue;
      }
      if (res.patch) files.push(res.patch);
      if (res.truncated) {
        hostTruncated = true;
        break;
      }
    }
  }
  const truncated = r.truncated === true || hostTruncated;
  const outside = Math.min(100_000, (clampNonNegInt(r.outside, 100_000) ?? 0) + extraOutside);
  // Never pass through a remote cursor when host-side sanitization clipped the payload (would skip lines).
  const nextCursor =
    !hostTruncated && truncated && typeof r.nextCursor === 'string' && r.nextCursor.length <= 64 ? r.nextCursor : undefined;
  const available = r.available === true && (files.length > 0 || (outside > 0 && !expected.filterPath));
  return {
    sessionKey: expected.sessionKey,
    itemId: expected.itemId,
    ...(turnId ? { turnId } : {}),
    source,
    available,
    ...(!available ? { reason: reason ?? (outside > 0 ? 'outside_scope' : 'no_content') } : {}),
    files,
    outside,
    truncated,
    ...(nextCursor ? { nextCursor } : {}),
  };
}

export function sanitizeDiffFileAnswer(
  raw: unknown,
  expected: {
    sessionKey: string;
    path: string;
    turnId?: string;
    cwd?: string;
    extraDirs?: readonly string[];
    allowSecrets?: boolean;
    allowOutside?: boolean;
    maxLines?: number;
    maxBytes?: number;
  },
): SessionDiffFileAnswer {
  const r = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const budget = {
    lines: Math.max(1, Math.min(WORKSPACE_LIMITS.maxDiffLines, Math.floor(expected.maxLines ?? WORKSPACE_LIMITS.defaultMaxDiffLines))),
    bytes: Math.max(1024, Math.min(WORKSPACE_LIMITS.maxDiffBytes, Math.floor(expected.maxBytes ?? WORKSPACE_LIMITS.defaultMaxDiffBytes))),
  };
  const entries: SessionDiffFileEntry[] = [];
  let hostTruncated = false;
  if (Array.isArray(r.entries)) {
    for (const item of r.entries) {
      if (entries.length >= WORKSPACE_LIMITS.maxItemsPerFileDiff) {
        hostTruncated = true;
        break;
      }
      if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
      const ir = item as Record<string, unknown>;
      const source: ItemDiffSource = typeof ir.source === 'string' && VALID_SOURCES.has(ir.source as ItemDiffSource) ? (ir.source as ItemDiffSource) : 'none';
      const reason = typeof ir.reason === 'string' && VALID_REASONS.has(ir.reason as ItemDiffUnavailableReason) ? (ir.reason as ItemDiffUnavailableReason) : undefined;
      const res =
        ir.patch !== undefined
          ? sanitizeDiffFilePatch(ir.patch, budget, {
              allowSecrets: expected.allowSecrets,
              allowOutside: expected.allowOutside,
              cwd: expected.cwd,
              extraDirs: expected.extraDirs,
              filterPath: expected.path,
            })
          : { truncated: false };
      if (ir.patch !== undefined && !res.patch) {
        // Drop entries whose patch was outside scope or did not match requested path.
        if (res.truncated) {
          hostTruncated = true;
          break;
        }
        continue;
      }
      if (res.truncated) hostTruncated = true;
      entries.push({
        ...(typeof ir.itemId === 'string' && ir.itemId ? { itemId: ir.itemId.slice(0, 256) } : {}),
        ...(typeof ir.turnId === 'string' && ir.turnId ? { turnId: ir.turnId.slice(0, 256) } : {}),
        ...(clampNonNegInt(ir.seq, Number.MAX_SAFE_INTEGER) !== undefined ? { seq: clampNonNegInt(ir.seq, Number.MAX_SAFE_INTEGER) } : {}),
        ...(clampNonNegInt(ir.ts, Number.MAX_SAFE_INTEGER) !== undefined ? { ts: clampNonNegInt(ir.ts, Number.MAX_SAFE_INTEGER) } : {}),
        source,
        available: ir.available === true && res.patch !== undefined,
        ...(reason ? { reason } : {}),
        ...(res.patch ? { patch: res.patch } : {}),
      });
      if (res.truncated) break;
    }
  }
  const truncated = r.truncated === true || hostTruncated;
  const nextCursor =
    !hostTruncated && truncated && typeof r.nextCursor === 'string' && r.nextCursor.length <= 64 ? r.nextCursor : undefined;
  const normExpectedPath = normalizeScopedRecordPath(expected.path, expected.cwd, expected.extraDirs);
  const canonicalPath = normExpectedPath.inside
    ? normExpectedPath.path
    : expected.allowOutside === true && normExpectedPath.displayPath
      ? normExpectedPath.displayPath
      : expected.path;
  return {
    sessionKey: expected.sessionKey,
    path: canonicalPath,
    ...(expected.turnId ? { turnId: expected.turnId } : {}),
    source: 'session_record',
    entries,
    truncated,
    ...(nextCursor ? { nextCursor } : {}),
  };
}
