import { closeSync, openSync, readSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { NativePast, PastCursor, PastQuery } from '@agents-io/protocol';

/*
 * Codex's own earlier sessions on this machine (feature `sessions.past`,
 * docs/design/session-placement §4.2): `<CODEX_HOME>/sessions/YYYY/MM/DD/rollout-<ts>-<id>.jsonl`,
 * named in `<CODEX_HOME>/session_index.jsonl` (`id`, `thread_name`, `updated_at`; a later line
 * renames). A listing `stat`s the rollouts, sorts them newest first and opens only what the page
 * needs: at most 64 KiB from a rollout's start (its `session_meta` line: id, cwd, when it began,
 * whether it is a subagent's; and the first message a person typed when the index names none).
 * Never a transcript's body beyond that; archived sessions and subagent threads are left out.
 * With a directory, a rollout's directory is known only from its first line: the first 4 KiB of each
 * candidate are read for it (kept by path, size and mtime, so a later listing reads it again only
 * when the rollout changed) and the rest of the 64 KiB only for one that is listed. A file that
 * cannot be read (gone meanwhile, not readable) is passed over. A page goes on from where the last
 * one stopped without walking the folders again (`next` remembered for a minute).
 */

export const CODEX_PAST_HEAD_BYTES = 64 * 1024;
/** Without a directory, only the newest this many rollouts by mtime are looked at. */
export const CODEX_PAST_SCAN_MAX = 2000;
/** The session index is read whole up to this size (names only); past it, its last part. */
const INDEX_MAX_BYTES = 8 * 1024 * 1024;
const TITLE_MAX = 80;
/** Bytes of a rollout's start read to learn its directory, when a listing asks for one. */
export const CODEX_PAST_PROBE_BYTES = 4 * 1024;
/** Files read between turns of the event loop (a listing is synchronous reads). */
const YIELD_EVERY = 64;
/** How long, and how many, pages' continuations are remembered. */
const CONTINUE_MS = 60_000;
const CONTINUE_MAX = 16;
/** Rollout directories remembered (by path, size, mtime) at most. */
const PROBED_MAX = 20_000;
const ROLLOUT = /^rollout-.*-([0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12})\.jsonl$/;

/** How the listing reads a file's bytes (tests count them). */
export interface CodexPastIo {
  readRange(path: string, position: number, length: number): Buffer;
}

export const codexFileIo: CodexPastIo = {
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

/** The home an instance's sessions are in: `codexHome`, else its env's or this process's `CODEX_HOME`, else `~/.codex`. */
export function codexHomeOf(c: { codexHome?: string; env?: Record<string, string | undefined> }, env: Readonly<Record<string, string | undefined>> = process.env, home = homedir()): string {
  if (c.codexHome) return c.codexHome;
  const dir = c.env && 'CODEX_HOME' in c.env ? c.env.CODEX_HOME : env.CODEX_HOME;
  return dir || join(home, '.codex');
}

const after = (a: PastCursor, b: PastCursor) => a.lastAt < b.lastAt || (a.lastAt === b.lastAt && a.id > b.id);

function inDir(p: string, dir: string, under: boolean): boolean {
  const d = dir.length > 1 ? dir.replace(/\/+$/, '') : dir;
  const x = p.length > 1 ? p.replace(/\/+$/, '') : p;
  return x === d || (under && (d === '/' ? x.startsWith('/') : x.startsWith(`${d}/`)));
}

function titleLine(text: string): string | undefined {
  const line = text
    .split('\n')
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  if (!line) return undefined;
  const t = line.replace(/\s+/g, ' ');
  return t.length > TITLE_MAX ? `${t.slice(0, TITLE_MAX - 1)}…` : t;
}

/** `session_index.jsonl`: the latest name of each thread. */
export function codexThreadNames(home: string, io: CodexPastIo = codexFileIo): Map<string, string> {
  const path = join(home, 'session_index.jsonl');
  const names = new Map<string, string>();
  let size: number;
  try {
    size = statSync(path).size;
  } catch {
    return names;
  }
  const from = Math.max(0, size - INDEX_MAX_BYTES);
  const parts = io.readRange(path, from, size - from).toString('utf8').split('\n');
  if (from > 0) parts.shift();
  for (const l of parts) {
    if (!l.trim()) continue;
    try {
      const v = JSON.parse(l) as { id?: unknown; thread_name?: unknown };
      if (typeof v.id === 'string' && typeof v.thread_name === 'string' && v.thread_name.trim()) names.set(v.id, v.thread_name.trim());
    } catch {
      // not a line of the index
    }
  }
  return names;
}

interface Candidate {
  path: string;
  id: string;
  lastAt: number;
  bytes: number;
}

/** The rollouts under `sessions/` (year, month, day folders). */
function rollouts(home: string): Candidate[] {
  const out: Candidate[] = [];
  const walk = (dir: string, depth: number) => {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of names) {
      const path = join(dir, name);
      const m = ROLLOUT.exec(name);
      try {
        const st = statSync(path);
        if (st.isDirectory()) {
          if (depth < 4) walk(path, depth + 1);
        } else if (m && st.isFile()) out.push({ path, id: m[1]!.toLowerCase(), lastAt: Math.floor(st.mtimeMs), bytes: st.size });
      } catch {
        // gone meanwhile
      }
    }
  };
  walk(join(home, 'sessions'), 0);
  return out;
}

/** A JSON string value of `key` in a cut line (a `session_meta` line longer than the read). */
function fieldIn(text: string, key: string): string | undefined {
  const m = new RegExp(`"${key}"\\s*:\\s*("(?:[^"\\\\]|\\\\.)*")`).exec(text);
  if (!m) return undefined;
  try {
    return JSON.parse(m[1]!) as string;
  } catch {
    return undefined;
  }
}

/** The text a person typed in a rollout line: an `event_msg` `user_message`, or a user `message` that is not the instructions or the environment context. */
function typedText(v: Record<string, unknown>): string | undefined {
  const p = v.payload as Record<string, unknown> | undefined;
  if (!p || typeof p !== 'object') return undefined;
  let text: string | undefined;
  if (v.type === 'event_msg' && p.type === 'user_message' && typeof p.message === 'string') text = p.message;
  else if (v.type === 'response_item' && p.type === 'message' && p.role === 'user' && Array.isArray(p.content)) {
    const t = (p.content as { type?: unknown; text?: unknown }[]).filter((b) => b?.type === 'input_text' && typeof b.text === 'string').map((b) => (b.text as string).trim());
    text = t.filter((x) => x && !x.startsWith('<') && !x.startsWith('# AGENTS.md')).join('\n') || undefined;
  }
  const plain = text?.trim();
  return plain && !plain.startsWith('<') && !plain.startsWith('# AGENTS.md') ? plain : undefined;
}

/** A `session_meta` line's `source` or `thread_source` is a subagent's (in a line cut by the read: as far as it goes). */
const SUBAGENT_SOURCE = /"source"\s*:\s*(?:"subagent"|\{[^}]*"sub[Aa]gent"\s*:)/;
const THREAD_SOURCE_SUBAGENT = /"thread_source"\s*:\s*"subagent"/;

/** What a listed rollout says, from its start only (and the index's name). Undefined: not a session to list (a subagent/forked thread when `!includeChildren`, or not a rollout). `start`: its first bytes, already read. */
export function readCodexPast(c: Candidate, names: Map<string, string>, io: CodexPastIo = codexFileIo, start?: Buffer, includeChildren = false): Omit<NativePast, 'kind'> | undefined {
  const len = Math.min(c.bytes, CODEX_PAST_HEAD_BYTES);
  const have = start ? start.subarray(0, len) : Buffer.alloc(0);
  const text = (have.length < len ? Buffer.concat([have, io.readRange(c.path, have.length, len - have.length)]) : have).toString('utf8');
  const parts = text.split('\n');
  const whole = len >= c.bytes;
  let meta: Record<string, unknown> | undefined;
  let cwd: string | undefined;
  let createdAt: number | undefined;
  let first: string | undefined;
  let version: string | undefined;
  let client: string | undefined;
  let model: string | undefined;
  let effort: string | undefined;
  let gitBranch: string | undefined;
  let isSubagent = false;
  let parent: string | undefined;
  for (let i = 0; i < parts.length; i++) {
    const l = parts[i]!;
    if (!l.trim()) continue;
    // The last piece of a read that stops short of the end is cut.
    if (i === parts.length - 1 && !whole) {
      if (i === 0) {
        // A first line longer than the read: its leading fields are enough.
        if (fieldIn(l, 'type') !== 'session_meta') return undefined;
        const explicitParent = fieldIn(l, 'parent_thread_id') ?? fieldIn(l, 'parentThreadId');
        const forkedFrom = fieldIn(l, 'forked_from_id');
        if (SUBAGENT_SOURCE.test(l) || THREAD_SOURCE_SUBAGENT.test(l) || (explicitParent !== undefined && explicitParent.length > 0)) {
          isSubagent = true;
          parent = explicitParent ?? (forkedFrom && forkedFrom.length > 0 ? forkedFrom : undefined);
          if (!includeChildren) return undefined;
        }
        cwd = fieldIn(l, 'cwd');
        const ts = fieldIn(l, 'timestamp');
        if (ts !== undefined && Number.isFinite(Date.parse(ts))) createdAt = Date.parse(ts);
        version = fieldIn(l, 'cli_version');
        const orig = fieldIn(l, 'originator');
        const src = fieldIn(l, 'source');
        client = src && orig && src !== orig ? `${orig}/${src}` : (src ?? orig);
        gitBranch = fieldIn(l, 'branch');
        meta = {};
      }
      break;
    }
    let v: Record<string, unknown>;
    try {
      v = JSON.parse(l) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (!meta) {
      if (v.type !== 'session_meta' || !v.payload || typeof v.payload !== 'object') return undefined;
      meta = v.payload as Record<string, unknown>;
      // A subagent thread belongs to the session that spawned it; user-initiated forks (`forked_from_id` alone) remain standalone.
      const source = meta.source as Record<string, unknown> | string | undefined;
      const hasSourceSub =
        source === 'subagent' ||
        (source !== undefined && source !== null && typeof source === 'object' && ('subagent' in source || 'subAgent' in source));
      const subObj =
        source !== undefined && source !== null && typeof source === 'object'
          ? (((source as Record<string, unknown>).subagent ?? (source as Record<string, unknown>).subAgent) as Record<string, unknown> | undefined)
          : undefined;
      const threadSpawn =
        subObj && typeof subObj === 'object'
          ? ((subObj.thread_spawn ?? subObj.threadSpawn) as Record<string, unknown> | undefined)
          : undefined;
      const explicitParent =
        (typeof threadSpawn?.parent_thread_id === 'string' ? threadSpawn.parent_thread_id : undefined) ??
        (typeof threadSpawn?.parentThreadId === 'string' ? threadSpawn.parentThreadId : undefined) ??
        (typeof subObj?.parent_thread_id === 'string' ? subObj.parent_thread_id : undefined) ??
        (typeof meta.parent_thread_id === 'string' ? meta.parent_thread_id : undefined) ??
        (typeof meta.parentThreadId === 'string' ? meta.parentThreadId : undefined);
      const forkedFrom = typeof meta.forked_from_id === 'string' && meta.forked_from_id.length > 0 ? meta.forked_from_id : undefined;
      if (hasSourceSub || meta.thread_source === 'subagent' || (explicitParent !== undefined && explicitParent.length > 0)) {
        isSubagent = true;
        const rawParent = explicitParent ?? forkedFrom;
        if (rawParent) parent = rawParent;
        if (!includeChildren) return undefined;
      }
      if (typeof meta.cwd === 'string' && meta.cwd) cwd = meta.cwd;
      const ts = typeof meta.timestamp === 'string' ? meta.timestamp : typeof v.timestamp === 'string' ? v.timestamp : undefined;
      if (ts !== undefined && Number.isFinite(Date.parse(ts))) createdAt = Date.parse(ts);
      if (typeof meta.cli_version === 'string' && meta.cli_version) version = meta.cli_version;
      const orig = typeof meta.originator === 'string' && meta.originator ? meta.originator : undefined;
      const src = typeof source === 'string' && source ? source : undefined;
      client = src && orig && src !== orig ? `${orig}/${src}` : (src ?? orig);
      const git = meta.git as { branch?: unknown } | undefined;
      if (typeof git?.branch === 'string' && git.branch) gitBranch = git.branch;
      continue;
    }
    if (v.type === 'turn_context' && v.payload && typeof v.payload === 'object') {
      const tc = v.payload as Record<string, unknown>;
      if (model === undefined && typeof tc.model === 'string' && tc.model) model = tc.model;
      const eff = tc.effort ?? (tc.collaboration_mode as { settings?: { reasoning_effort?: unknown } } | undefined)?.settings?.reasoning_effort;
      if (effort === undefined && typeof eff === 'string' && eff) effort = eff;
    }
    if (first === undefined && !names.has(c.id)) {
      const typed = typedText(v);
      if (typed !== undefined) first = titleLine(typed);
    }
  }
  if (!meta) return undefined;
  const named = names.get(c.id);
  const title = named !== undefined ? titleLine(named) : first;
  return {
    nativeId: c.id,
    ...(cwd !== undefined ? { cwd } : {}),
    ...(title !== undefined ? { title, titleSource: named !== undefined ? ('native' as const) : ('first_message' as const) } : {}),
    ...(createdAt !== undefined ? { createdAt } : {}),
    lastAt: c.lastAt,
    bytes: c.bytes,
    ...(version !== undefined ? { version } : {}),
    ...(client !== undefined ? { client } : {}),
    ...(model !== undefined ? { model } : {}),
    ...(effort !== undefined ? { effort } : {}),
    ...(gitBranch !== undefined ? { gitBranch } : {}),
    ...(isSubagent ? { sessionKind: 'subagent' as const, ...(parent !== undefined ? { parent } : {}) } : {}),
  };
}

/** A rollout's directory from its first bytes (`null`: none said there), and those bytes. */
function probeCwd(c: Candidate, io: CodexPastIo): { cwd: string | null; start: Buffer } {
  const start = io.readRange(c.path, 0, Math.min(c.bytes, CODEX_PAST_PROBE_BYTES));
  const first = start.toString('utf8').split('\n')[0] ?? '';
  let cwd: string | undefined;
  try {
    const v = JSON.parse(first) as { payload?: { cwd?: unknown } };
    if (typeof v.payload?.cwd === 'string') cwd = v.payload.cwd;
  } catch {
    cwd = fieldIn(first, 'cwd');
  }
  return { cwd: cwd || null, start };
}

/** Directories of rollouts read before, by path (valid while the size and mtime are the same). */
const probed = new Map<string, { lastAt: number; bytes: number; cwd: string | null }>();

/** Pages' continuations: the rest of the sorted rollouts and the names, by home, query and the `next` given. */
const continued = new Map<string, { at: number; files: Candidate[]; names: Map<string, string> }>();
const continueKey = (home: string, q: PastQuery, c: PastCursor) => JSON.stringify([home, q.cwd ?? null, q.under === true, q.includeChildren === true, c.lastAt, c.id]);

const turn = () => new Promise<void>((r) => setImmediate(r));

/**
 * Codex's sessions in `home` (`HarnessAdapter.pastSessions`): those whose `session_meta.cwd` is
 * `q.cwd` (with `under`, inside it), or all; newest first, after `q.before`, at most `q.limit`.
 */
export async function codexPastSessions(home: string, q: PastQuery, io: CodexPastIo = codexFileIo): Promise<{ sessions: NativePast[]; next?: PastCursor }> {
  const now = Date.now();
  for (const [k, v] of continued) if (now - v.at > CONTINUE_MS) continued.delete(k);
  const key = q.before ? continueKey(home, q, q.before) : undefined;
  const memo = key !== undefined ? continued.get(key) : undefined;
  if (key !== undefined) continued.delete(key);
  let files: Candidate[];
  let names: Map<string, string>;
  if (memo) ({ files, names } = memo);
  else {
    files = rollouts(home);
    if (!files.length) return { sessions: [] };
    files.sort((a, b) => b.lastAt - a.lastAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    if (q.cwd === undefined) files = files.slice(0, CODEX_PAST_SCAN_MAX);
    names = codexThreadNames(home, io);
  }
  const under = q.under === true;
  const dirs = q.cwd === undefined ? undefined : [q.cwd];
  if (q.cwd !== undefined) {
    try {
      const real = realpathSync(q.cwd);
      if (real !== q.cwd) dirs!.push(real);
    } catch {
      // a directory that is gone may still have sessions
    }
  }
  const inDirs = (cwd: string | null | undefined) => !dirs || (typeof cwd === 'string' && dirs.some((d) => inDir(cwd, d, under)));
  const seen = new Set<string>();
  const sessions: NativePast[] = [];
  let i = 0;
  let opened = 0;
  for (; i < files.length && sessions.length < q.limit; i++) {
    const f = files[i]!;
    if (q.before && !after(f, q.before)) continue;
    if (seen.has(f.id)) continue;
    if (++opened % YIELD_EVERY === 0) await turn();
    let e: Omit<NativePast, 'kind'> | undefined;
    try {
      let start: Buffer | undefined;
      if (dirs) {
        // Its directory first (remembered, else from its first bytes): the rest is read only for one listed.
        const known = probed.get(f.path);
        let cwd = known && known.lastAt === f.lastAt && known.bytes === f.bytes ? known.cwd : undefined;
        if (cwd === undefined) {
          const p = probeCwd(f, io);
          ({ cwd, start } = p);
          if (probed.size >= PROBED_MAX) probed.clear();
          probed.set(f.path, { lastAt: f.lastAt, bytes: f.bytes, cwd });
        }
        if (cwd !== null && !inDirs(cwd)) continue;
      }
      e = readCodexPast(f, names, io, start, q.includeChildren === true);
    } catch {
      // gone meanwhile, or not readable: passed over
      continue;
    }
    if (!e) continue;
    if (!inDirs(e.cwd)) continue;
    seen.add(f.id);
    sessions.push({ ...e, kind: 'codex' });
  }
  const last = sessions.at(-1);
  const rest = files.slice(i);
  const more = rest.some((f) => !q.before || after(f, q.before));
  if (!(more && last)) return { sessions };
  const next = { lastAt: last.lastAt, id: last.nativeId };
  if (continued.size >= CONTINUE_MAX) continued.delete(continued.keys().next().value!);
  continued.set(continueKey(home, q, next), { at: now, files: rest, names });
  return { sessions, next };
}

/** One Codex native session's metadata (PL-10: first 64 KiB only, no tail added, never stored). */
export async function codexPastInfo(home: string, nativeId: string, io: CodexPastIo = codexFileIo): Promise<NativePast | undefined> {
  const want = nativeId.toLowerCase();
  const hit = rollouts(home).find((c) => c.id === want);
  if (!hit) return undefined;
  try {
    // Skip session_index.jsonl (up to 8 MiB of titles): session.info does not use titles and must stay within 64 KiB head bounds.
    const e = readCodexPast(hit, new Map(), io);
    return e ? { ...e, kind: 'codex', transcriptPath: hit.path } : undefined;
  } catch {
    return undefined;
  }
}
