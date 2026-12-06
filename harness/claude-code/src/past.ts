import { closeSync, openSync, readSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { NativePast, PastCursor, PastQuery } from '@agents-io/protocol';

/*
 * Claude Code's own earlier sessions on this machine (feature `sessions.past`,
 * docs/design/session-placement §4.2): `<config dir>/projects/<slug(cwd)>/<id>.jsonl`. A listing
 * `stat`s the candidate files, sorts them newest first and opens only what the page needs: at most
 * 64 KiB from a file's start (when it began, its directory, the first line a person typed) and 64 KiB
 * from its end (the title Claude Code writes: `custom-title`, `ai-title`, an older `summary`). Never
 * a transcript's body beyond those lines; side chains and subagent transcripts are left out. A file
 * that cannot be read (gone meanwhile, not readable) is passed over. A page goes on from where the
 * last one stopped without listing the folders again (`next` remembered for a minute).
 */

/** Bytes read from a listed file's start and from its end, at most. */
export const PAST_HEAD_BYTES = 64 * 1024;
export const PAST_TAIL_BYTES = 64 * 1024;
/** Without a directory, only the newest this many files by mtime are looked at. */
export const PAST_SCAN_MAX = 2000;
const TITLE_MAX = 80;
/** Files read between turns of the event loop (a listing is synchronous reads). */
const YIELD_EVERY = 64;
/** How long, and how many, pages' continuations are remembered. */
const CONTINUE_MS = 60_000;
const CONTINUE_MAX = 16;
const SESSION_FILE = /^([A-Za-z0-9][A-Za-z0-9_-]{0,127})\.jsonl$/;
const PASTED = /<\/?pasted_content\b[^>]*>/g;

/** How the listing reads a file's bytes (tests count them). */
export interface PastIo {
  readRange(path: string, position: number, length: number): Buffer;
}

export const fileIo: PastIo = {
  readRange(path, position, length) {
    const fd = openSync(path, 'r');
    try {
      const b = Buffer.alloc(length);
      const n = readSync(fd, b, 0, length, position);
      return b.subarray(0, n);
    } finally {
      closeSync(fd);
    }
  },
};

/** Claude's project folder name for a cwd: every character outside `[A-Za-z0-9-]` becomes `-` (lossy: each file's own `cwd` is checked). */
export const claudeProjectSlug = (cwd: string): string => cwd.replace(/[^A-Za-z0-9-]/g, '-');

/** The config dir an instance's sessions are in: `configDir`, else its env's or this process's `CLAUDE_CONFIG_DIR`, else `~/.claude`. */
export function claudeConfigDirOf(c: { configDir?: string; env?: Record<string, string | undefined> }, env: Readonly<Record<string, string | undefined>> = process.env, home = homedir()): string {
  if (c.configDir) return c.configDir;
  // The instance's env is over this process's (an undefined value removes the variable for the CLI too).
  const dir = c.env && 'CLAUDE_CONFIG_DIR' in c.env ? c.env.CLAUDE_CONFIG_DIR : env.CLAUDE_CONFIG_DIR;
  return dir || join(home, '.claude');
}

/** `a` comes after `b` in the listing's order (newest first, then id ascending). */
export function pastAfter(a: PastCursor, b: PastCursor): boolean {
  return a.lastAt < b.lastAt || (a.lastAt === b.lastAt && a.id > b.id);
}

/** `p` is `dir` or (with `under`) inside it. */
export function pastInDir(p: string, dir: string, under: boolean): boolean {
  const d = dir.length > 1 ? dir.replace(/\/+$/, '') : dir;
  const x = p.length > 1 ? p.replace(/\/+$/, '') : p;
  return x === d || (under && (d === '/' ? x.startsWith('/') : x.startsWith(`${d}/`)));
}

/** The first line of a text, collapsed and cut to 80 characters. */
export function titleLine(text: string): string | undefined {
  const line = text
    .replace(PASTED, '')
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  if (!line) return undefined;
  const t = line.replace(/\s+/g, ' ');
  return t.length > TITLE_MAX ? `${t.slice(0, TITLE_MAX - 1)}…` : t;
}

interface Candidate {
  path: string;
  id: string;
  lastAt: number;
  bytes: number;
  parentHint?: string;
  isSubagent?: boolean;
}

/** Complete JSON lines of a chunk (`partialStart`: its first line may be cut; the last one is when the chunk stops short of the file's end). */
function lines(buf: Buffer, partialStart: boolean, whole: boolean): Record<string, unknown>[] {
  const parts = buf.toString('utf8').split('\n');
  if (partialStart) parts.shift();
  if (!whole) parts.pop();
  const out: Record<string, unknown>[] = [];
  for (const l of parts) {
    if (!l.trim()) continue;
    try {
      const v = JSON.parse(l) as unknown;
      if (v && typeof v === 'object' && !Array.isArray(v)) out.push(v as Record<string, unknown>);
    } catch {
      // a line cut by the read, or not JSON: skipped
    }
  }
  return out;
}

/** The text a person typed on a user line, or undefined for tool results, meta, command records and other noise. */
function typedText(v: Record<string, unknown>, allowSidechain = false): string | undefined {
  if (v.type !== 'user' || v.isMeta === true || (!allowSidechain && v.isSidechain === true) || v.isCompactSummary === true) return undefined;
  const msg = v.message as { content?: unknown } | undefined;
  const content = msg?.content;
  let text: string | undefined;
  if (typeof content === 'string') text = content;
  else if (Array.isArray(content)) {
    if (content.some((b) => (b as { type?: unknown })?.type === 'tool_result')) return undefined;
    const t = content.filter((b) => (b as { type?: unknown })?.type === 'text' && typeof (b as { text?: unknown }).text === 'string').map((b) => (b as { text: string }).text);
    text = t.length ? t.join('\n') : undefined;
  }
  if (text === undefined) return undefined;
  const plain = text.replace(PASTED, '').trim();
  if (!plain || plain.startsWith('<') || plain.startsWith('# AGENTS.md') || plain.startsWith('Caveat: ') || plain.startsWith('[Request interrupted by user') || plain.startsWith('This session is being continued')) return undefined;
  return plain;
}

/** The harness's own title on a line: `custom-title` (a rename) wins over `ai-title`, which wins over an older `summary`. */
export function nativeTitle(v: Record<string, unknown>): { rank: number; title: string } | undefined {
  const s = (x: unknown) => (typeof x === 'string' && x.trim() ? x.trim() : undefined);
  if (v.type === 'custom-title' && s(v.customTitle)) return { rank: 3, title: s(v.customTitle)! };
  if (v.type === 'ai-title' && s(v.aiTitle)) return { rank: 2, title: s(v.aiTitle)! };
  if (v.type === 'summary' && s(v.summary)) return { rank: 1, title: s(v.summary)! };
  return undefined;
}

/** What a listed file says: from its start and its end only. Undefined: not a session to list (a side chain when `!includeChildren`, or nothing said in it). */
export function readClaudePast(c: Candidate, io: PastIo = fileIo, includeChildren = false): Omit<NativePast, 'kind'> | undefined {
  const headLen = Math.min(c.bytes, PAST_HEAD_BYTES);
  const head = lines(io.readRange(c.path, 0, headLen), false, headLen >= c.bytes);
  let cwd: string | undefined;
  let createdAt: number | undefined;
  let first: string | undefined;
  let said = false;
  let isSubagent = c.isSubagent === true || c.id.startsWith('agent-');
  let parent: string | undefined = c.parentHint;
  let version: string | undefined;
  let client: string | undefined;
  let model: string | undefined;
  let gitBranch: string | undefined;
  let best: { rank: number; title: string } | undefined;
  const titled = (v: Record<string, unknown>) => {
    const t = nativeTitle(v);
    if (t && (!best || t.rank >= best.rank)) best = t;
    if (typeof v.gitBranch === 'string' && v.gitBranch) gitBranch = v.gitBranch;
  };
  for (const v of head) {
    if (v.type === 'user' || v.type === 'assistant') {
      // A side chain's file (an older Claude Code's subagent transcript next to the sessions) starts with `isSidechain: true`;
      // an inline sidechain message later in a parent transcript does not make the parent a subagent.
      if (!said && v.isSidechain === true) {
        isSubagent = true;
      }
      if (!said && (v.isSidechain === true || isSubagent) && !includeChildren) return undefined;
      said = true;
    }
    if (isSubagent && parent === undefined) {
      const sid = typeof v.parentSessionId === 'string' && v.parentSessionId ? v.parentSessionId : typeof v.sessionId === 'string' && v.sessionId && v.sessionId !== c.id ? v.sessionId : undefined;
      if (sid) parent = sid;
    }
    if (cwd === undefined && typeof v.cwd === 'string' && v.cwd) cwd = v.cwd;
    if (version === undefined && typeof v.version === 'string' && v.version) version = v.version;
    if (client === undefined && typeof v.entrypoint === 'string' && v.entrypoint) client = v.entrypoint;
    if (model === undefined && v.type === 'assistant' && (isSubagent || v.isSidechain !== true)) {
      const m = (v.message as { model?: unknown } | undefined)?.model;
      if (typeof m === 'string' && m && m !== '<synthetic>') model = m;
    }
    if (createdAt === undefined && typeof v.timestamp === 'string') {
      const t = Date.parse(v.timestamp);
      if (Number.isFinite(t)) createdAt = t;
    }
    if (first === undefined) {
      const typed = typedText(v, includeChildren && isSubagent);
      if (typed !== undefined) first = titleLine(typed);
    }
    titled(v);
  }
  if (!said) return undefined;
  if (isSubagent && !includeChildren) return undefined;
  if (c.bytes > headLen) {
    // Its first line is cut (by this read, or it is the head's last, unfinished one): skipped.
    const from = Math.max(headLen, c.bytes - PAST_TAIL_BYTES);
    for (const v of lines(io.readRange(c.path, from, c.bytes - from), true, true)) titled(v);
  }
  const b = best as { rank: number; title: string } | undefined;
  const title = b ? titleLine(b.title) : first;
  return {
    nativeId: c.id,
    ...(cwd !== undefined ? { cwd } : {}),
    ...(title !== undefined ? { title, titleSource: b ? ('native' as const) : ('first_message' as const) } : {}),
    ...(createdAt !== undefined ? { createdAt } : {}),
    lastAt: c.lastAt,
    bytes: c.bytes,
    ...(version !== undefined ? { version } : {}),
    ...(client !== undefined ? { client } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(gitBranch !== undefined ? { gitBranch } : {}),
    ...(isSubagent ? { sessionKind: 'subagent' as const, ...(parent !== undefined ? { parent } : {}) } : {}),
  };
}

/** The transcripts of a project folder (top level only by default; with `includeChildren`, also `<parentId>/subagents/agent-*.jsonl` and legacy `agent-*.jsonl`). */
function filesOf(folder: string, includeChildren: boolean): Candidate[] {
  let names: string[];
  try {
    names = readdirSync(folder);
  } catch {
    return [];
  }
  const out: Candidate[] = [];
  for (const name of names) {
    const path = join(folder, name);
    const m = SESSION_FILE.exec(name);
    if (m) {
      const isAgentFile = name.startsWith('agent-');
      if (isAgentFile && !includeChildren) continue;
      try {
        const st = statSync(path);
        if (!st.isFile()) continue;
        out.push({ path, id: m[1]!, lastAt: Math.floor(st.mtimeMs), bytes: st.size, ...(isAgentFile ? { isSubagent: true } : {}) });
      } catch {
        // gone meanwhile
      }
      continue;
    }
    if (includeChildren && /^[A-Za-z0-9][A-Za-z0-9-]{0,127}$/.test(name)) {
      const subDir = join(folder, name, 'subagents');
      let subNames: string[];
      try {
        subNames = readdirSync(subDir);
      } catch {
        continue;
      }
      for (const sn of subNames) {
        const sm = SESSION_FILE.exec(sn);
        if (!sm || !sn.startsWith('agent-')) continue;
        const sp = join(subDir, sn);
        try {
          const st = statSync(sp);
          if (!st.isFile()) continue;
          out.push({ path: sp, id: sm[1]!, lastAt: Math.floor(st.mtimeMs), bytes: st.size, parentHint: name, isSubagent: true });
        } catch {}
      }
    }
  }
  return out;
}

/** Pages' continuations: the rest of the sorted files, by config dir, query and the `next` given. */
const continued = new Map<string, { at: number; files: Candidate[] }>();
const continueKey = (dir: string, q: PastQuery, c: PastCursor) => JSON.stringify([dir, q.cwd ?? null, q.under === true, q.includeChildren === true, c.lastAt, c.id]);

const turn = () => new Promise<void>((r) => setImmediate(r));

/**
 * Claude Code's sessions in `configDir` (`HarnessAdapter.pastSessions`): in `q.cwd`'s project folder
 * (and its realpath's; with `under`, the folders whose name starts with its slug), or in every
 * project folder; newest first, after `q.before`, at most `q.limit`. A file whose own `cwd` is not
 * the one asked (the slug is lossy) is passed over.
 */
export async function claudePastSessions(configDir: string, q: PastQuery, io: PastIo = fileIo): Promise<{ sessions: NativePast[]; next?: PastCursor }> {
  const now = Date.now();
  for (const [k, v] of continued) if (now - v.at > CONTINUE_MS) continued.delete(k);
  const key = q.before ? continueKey(configDir, q, q.before) : undefined;
  const memo = key !== undefined ? continued.get(key) : undefined;
  if (key !== undefined) continued.delete(key);
  const under = q.under === true;
  let dirs: string[] | undefined;
  if (q.cwd !== undefined) {
    dirs = [q.cwd];
    try {
      const real = realpathSync(q.cwd);
      if (real !== q.cwd) dirs.push(real);
    } catch {
      // a directory that is gone may still have sessions
    }
  }
  let files: Candidate[];
  if (memo) files = memo.files;
  else {
    const projects = join(configDir, 'projects');
    let folders: string[];
    try {
      folders = readdirSync(projects);
    } catch {
      return { sessions: [] };
    }
    if (dirs) {
      const slugs = dirs.map(claudeProjectSlug);
      folders = folders.filter((f) => slugs.some((s) => f === s || (under && f.startsWith(s === '-' ? '-' : `${s}-`))));
    }
    const includeChildren = q.includeChildren === true;
    files = folders.flatMap((f) => filesOf(join(projects, f), includeChildren));
    files.sort((a, b) => b.lastAt - a.lastAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    if (q.cwd === undefined) files = files.slice(0, PAST_SCAN_MAX);
  }
  const seen = new Set<string>();
  const sessions: NativePast[] = [];
  let i = 0;
  let opened = 0;
  for (; i < files.length && sessions.length < q.limit; i++) {
    const f = files[i]!;
    if (q.before && !pastAfter(f, q.before)) continue;
    if (seen.has(f.id)) continue;
    if (++opened % YIELD_EVERY === 0) await turn();
    let e: Omit<NativePast, 'kind'> | undefined;
    try {
      e = readClaudePast(f, io, q.includeChildren === true);
    } catch {
      // gone meanwhile, or not readable: passed over
      continue;
    }
    if (!e) continue;
    if (dirs && (e.cwd === undefined || !dirs.some((d) => pastInDir(e.cwd!, d, under)))) continue;
    seen.add(f.id);
    sessions.push({ ...e, kind: 'claude-code' });
  }
  const last = sessions.at(-1);
  const rest = files.slice(i);
  const more = rest.some((f) => !q.before || pastAfter(f, q.before));
  if (!(more && last)) return { sessions };
  const next = { lastAt: last.lastAt, id: last.nativeId };
  if (continued.size >= CONTINUE_MAX) continued.delete(continued.keys().next().value!);
  continued.set(continueKey(configDir, q, next), { at: now, files: rest });
  return { sessions, next };
}

/** One Claude Code native session's metadata (PL-10: at most 64 KiB head + 64 KiB tail, never stored). */
export async function claudePastInfo(configDir: string, nativeId: string, io: PastIo = fileIo): Promise<NativePast | undefined> {
  if (!SESSION_FILE.test(`${nativeId}.jsonl`) || nativeId.startsWith('agent-')) return undefined;
  const projects = join(configDir, 'projects');
  let folders: string[];
  try {
    folders = readdirSync(projects);
  } catch {
    return undefined;
  }
  for (const folder of folders) {
    const path = join(projects, folder, `${nativeId}.jsonl`);
    let st;
    try {
      st = statSync(path);
      if (!st.isFile()) continue;
    } catch {
      continue;
    }
    try {
      const e = readClaudePast({ path, id: nativeId, lastAt: Math.floor(st.mtimeMs), bytes: st.size }, io);
      if (e) return { ...e, kind: 'claude-code', transcriptPath: path };
    } catch {
      return undefined;
    }
  }
  return undefined;
}
