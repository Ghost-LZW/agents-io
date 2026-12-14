import { closeSync, constants, fstatSync, openSync, readSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { sqlStore, sessionStores, openCodeStore, type SessionStore, type NativeKind } from './native-kind.js';
import { localDocument, documentHeader } from './native-documents.js';
import { journalSessions } from './native-sql.js';
import type { BindCandidate, BindProc } from './bind.js';

// Native stores stay authoritative. A virtual path identifies a single SQLite conversation to
// Binder (several open terminals may write the same physical database).
const DB_MARK = '#session=';
export function dbSession(path: string) {
  return /#session=([\w-]+)$/.exec(path)?.[1];
}
export const databasePath = (path: string) => path.slice(0, path.lastIndexOf(DB_MARK));
export const validSession = (id: unknown): id is string => typeof id === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(id);
export function parsed(s: unknown): Record<string, any> | undefined {
  if (typeof s !== 'string') return;
  try {
    const v = JSON.parse(s);
    return v && typeof v === 'object' && !Array.isArray(v) ? v : undefined;
  } catch {
    return;
  }
}

export function withDb<T>(path: string, read: (db: DatabaseSync, v2: boolean) => T): T {
  const db = new DatabaseSync(path, { readOnly: true, timeout: 40 });
  try {
    db.exec('PRAGMA query_only = ON; PRAGMA trusted_schema = OFF; BEGIN');
    const v2 = !!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='session_v2'").get();
    return read(db, v2);
  } finally {
    db.close();
  }
}

export function readPart(path: string, max: number, tail = false) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) return '';
    const size = Math.min(max, st.size);
    const data = Buffer.allocUnsafe(size);
    const n = readSync(fd, data, 0, size, tail ? st.size - size : 0);
    const raw = data.toString('utf8', 0, n);
    return tail && size < st.size ? raw.slice(raw.indexOf('\n') + 1) : raw;
  } finally {
    closeSync(fd);
  }
}
function head(path: string, size = 32 * 1024) {
  try {
    return readPart(path, size);
  } catch {
    return '';
  }
}
export function when(v: unknown) {
  const n = typeof v === 'string' ? Date.parse(v) : typeof v === 'number' ? v : 0;
  return n > 0 && Number.isSafeInteger(n) ? n : 0;
}

export const museTime = (v: unknown) => when(typeof v === 'number' && v >= 1e14 ? Math.trunc(v / 1000) : v);
/** A retained frame holds serialized child records in their original sequence. */
export function museFrames(row: Record<string, any>): Record<string, any>[] {
  if (!Array.isArray(row.children)) return [row];
  return row.children.flatMap((c) => parsed(c?.record_json) ?? []);
}

export type NativeFile = BindCandidate & {
  cwd?: string;
  version?: string;
  steer?: true;
  state?: 'idle' | 'running' | 'requires_action';
  children?: { id: string; state: 'running' | 'exited' | 'failed'; startedAt: number; role?: string }[];
};

function local(path: string): string | undefined {
  try {
    return realpathSync(path);
  } catch {
    return;
  }
}
function contained(root: string, path: string) {
  const rel = relative(root, path);
  return !!rel && !isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + sep);
}

function databases(kind: SessionStore, paths: string[], id?: string): NativeFile[] {
  const result: NativeFile[] = [];
  for (const file of new Set(paths.map(local))) {
    if (!file || !statSync(file, { throwIfNoEntry: false })?.isFile()) continue;
    try {
      withDb(file, (db, v2) => {
        if (!openCodeStore(kind)) {
          for (const row of journalSessions(db, kind, id)) {
            if (!validSession(row.id) || typeof row.cwd !== 'string' || !isAbsolute(row.cwd)) continue;
            result.push({
              path: file + DB_MARK + row.id,
              nativeId: row.id,
              cwd: resolve(row.cwd),
              birthSec: row.birth / 1000,
              mtimeSec: row.changed / 1000,
            });
          }
          return;
        }
        const table = v2 ? 'session_v2' : 'session';
        const columns = new Set(
          db
            .prepare('PRAGMA table_info(' + table + ')')
            .all()
            .map((r) => r.name),
        );
        const hasState = columns.has('time_busy') && columns.has('time_idle');
        const steer =
          kind === 'opencode' &&
          v2 &&
          hasState &&
          db
            .prepare('PRAGMA table_info(session_inbox)')
            .all()
            .some((col) => col.name === 'delivery');
        const fields = (hasState ? ',time_busy,time_idle' : '') + (columns.has('version') ? ',version' : '');
        const where = (columns.has('time_archived') ? ' AND time_archived IS NULL' : '') + (id ? ' AND id=?' : '');
        const rows = db
          .prepare(
            'SELECT id,directory,time_created,time_updated' +
              fields +
              ' FROM ' +
              table +
              ' WHERE parent_id IS NULL' +
              where +
              ' ORDER BY time_updated DESC LIMIT 128',
          )
          .all(...(id ? [id] : []));
        const children =
          id &&
          db.prepare(
            'SELECT id,time_created' +
              fields +
              (columns.has('agent') ? ',agent' : '') +
              (columns.has('idle_outcome') ? ',idle_outcome' : '') +
              ' FROM ' +
              table +
              ' WHERE parent_id=? ORDER BY time_updated DESC LIMIT 64',
          );
        for (const r of rows) {
          if (!validSession(r.id) || typeof r.directory !== 'string' || !isAbsolute(r.directory)) continue;
          const item: NativeFile = {
            nativeId: r.id,
            path: file + DB_MARK + r.id,
            cwd: r.directory,
            birthSec: when(r.time_created) / 1000,
            mtimeSec: when(r.time_updated) / 1000,
          };
          if (typeof r.version === 'string') item.version = r.version.slice(0, 64);
          if (steer) item.steer = true;
          if (hasState) item.state = when(r.time_busy) > when(r.time_idle) ? 'running' : 'idle';
          if (children && id)
            item.children = children.all(r.id).flatMap((c) =>
              validSession(c.id)
                ? [
                    {
                      id: c.id,
                      startedAt: when(c.time_created),
                      state:
                        when(c.time_busy) > when(c.time_idle)
                          ? ('running' as const)
                          : c.idle_outcome === 'failed'
                            ? ('failed' as const)
                            : ('exited' as const),
                      ...(typeof c.agent === 'string' ? { role: c.agent.slice(0, 128) } : {}),
                    },
                  ]
                : [],
            );
          result.push(item);
        }
      });
    } catch {
      /* missing, upgrading or temporarily locked */
    }
  }
  return result;
}

function directories(dir: string) {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => join(dir, d.name));
  } catch {
    return [];
  }
}

function files(dir: string, suffix: RegExp) {
  try {
    return readdirSync(dir, { withFileTypes: true })
      .filter((d) => d.isFile() && suffix.test(d.name))
      .map((d) => join(dir, d.name));
  } catch {
    return [];
  }
}

type Source = { file: string; id?: string; cwd?: string; meta?: string; started?: number };
function* sources(root: string, kind: NativeKind): Generator<Source> {
  if (localDocument(kind)) {
    for (const file of files(root, /\.json$/)) {
      const id = basename(file, '.json');
      if (validSession(id) && !/-backup\d+$/.test(id)) yield { file, id };
    }
  } else if (kind === 'pi' || kind === 'omp' || kind === 'droid') {
    for (const dir of [root, ...directories(root)]) for (const file of files(dir, /\.jsonl$/)) yield { file };
  } else if (kind === 'cline') {
    for (const dir of directories(root)) {
      const id = basename(dir);
      if (validSession(id)) yield { file: join(dir, id + '.messages.json'), id, meta: join(dir, id + '.json') };
    }
  } else if (kind === 'qoder-cn' || kind === 'codebuddy') {
    for (const dir of directories(root)) {
      if (basename(dir) === 'subagents') continue;
      for (const file of files(dir, /\.jsonl$/)) {
        const id = basename(file, '.jsonl');
        if (!id.startsWith('agent-') && validSession(id)) yield { file, id };
      }
    }
  } else if (kind === 'kiro') {
    // V2 puts a transcript next to its manifest. V3 nests the pair one level
    // below the workspace hash. Task directories are not independent sessions.
    const legacy = join(root, 'cli');
    for (const file of files(legacy, /^[\da-f-]{36}\.jsonl$/i)) {
      const id = basename(file, '.jsonl');
      yield { file, id, meta: join(legacy, id + '.json') };
    }
    for (const project of directories(root)) {
      if (project === legacy || basename(project).startsWith('.')) continue;
      for (const dir of directories(project)) {
        const id = basename(dir);
        if (/^sess_[\da-f-]{36}$/i.test(id)) yield { file: join(dir, 'messages.jsonl'), id, meta: join(dir, 'session.json') };
      }
    }
  } else if (kind === 'muse') {
    for (const year of directories(root).filter((p) => /^\d{4}$/.test(basename(p))))
      for (const month of directories(year).filter((p) => /^\d{2}$/.test(basename(p))))
        for (const day of directories(month).filter((p) => /^\d{2}$/.test(basename(p))))
          for (const dir of directories(day)) {
            const id = basename(dir);
            if (validSession(id)) yield { file: join(dir, 'session.jsonl'), id };
          }
  } else if (kind === 'copilot') {
    for (const dir of directories(root)) yield { file: join(dir, 'events.jsonl'), id: basename(dir) };
  } else if (kind === 'gemini' || kind === 'qwen-code') {
    const projects = parsed(head(join(dirname(root), 'projects.json'), 512 * 1024))?.projects ?? {};
    const cwdBySlug = new Map(Object.entries(projects).map(([cwd, slug]) => [slug, cwd]));
    for (const dir of directories(root)) {
      const cwd = head(join(dir, '.project_root'), 4096).trim() || cwdBySlug.get(basename(dir));
      for (const file of files(join(dir, 'chats'), /\.(?:json|jsonl)$/)) yield { file, cwd };
    }
  } else if (kind === 'cursor' || (kind === 'grok' && basename(root) === 'projects')) {
    for (const dir of directories(root)) {
      const base = join(dir, 'agent-transcripts');
      for (const file of files(base, /\.jsonl$/)) yield { file, id: basename(file, '.jsonl') };
      for (const sub of directories(base)) {
        const id = basename(sub);
        if (!validSession(id)) continue;
        const meta = kind === 'grok' ? join(dirname(root), 'sessions', id, 'meta.json') : undefined;
        yield { file: join(sub, id + '.jsonl'), id, meta };
      }
    }
  } else if (kind === 'grok') {
    for (const d of directories(root))
      for (const dir of [d, ...directories(d)]) {
        yield { file: join(dir, 'chat_history.jsonl'), id: basename(dir), meta: join(dir, 'summary.json') };
      }
  } else if (kind === 'kimi') {
    const dirs = new Map<string, string>();
    const index = head(join(dirname(root), 'session_index.jsonl'), 2 * 1024 * 1024);
    for (const line of index.split('\n')) {
      const record = parsed(line);
      if (validSession(record?.sessionId) && typeof record?.workDir === 'string') dirs.set(record.sessionId, record.workDir);
    }
    for (const project of directories(root))
      for (const dir of directories(project)) {
        const id = basename(dir);
        const state = parsed(head(join(dir, 'state.json'), 256 * 1024));
        const main = Object.keys(state?.agents ?? {}).find((k) => validSession(k) && state?.agents[k]?.type === 'main' && !state.agents[k].parentAgentId);
        yield { file: join(dir, 'agents', main ?? 'main', 'wire.jsonl'), id, cwd: dirs.get(id) ?? state?.workDir };
        yield { file: join(dir, 'context.jsonl'), id, cwd: dirs.get(id) ?? state?.workDir };
      }
  }
}

export function nativeRoots(kind: NativeKind, home: string, env: NodeJS.ProcessEnv): string[] {
  switch (kind) {
    case 'opencode':
      return [env.OPENCODE_DB, join(env.XDG_DATA_HOME || join(home, '.local', 'share'), 'opencode', 'opencode.db')].filter(
        (f): f is string => !!f && isAbsolute(f),
      );
    case 'amp':
      return [env.AMP_THREADS_DIR || join(env.XDG_DATA_HOME || join(home, '.local', 'share'), 'amp', 'threads')].filter(isAbsolute);
    case 'auggie':
      return [join(home, '.augment', 'sessions')];
    case 'kilo':
      return [join(env.XDG_DATA_HOME || join(home, '.local', 'share'), 'kilo', 'kilo.db')];
    case 'goose':
      return [join(env.XDG_DATA_HOME || join(home, '.local', 'share'), 'goose', 'sessions', 'sessions.db')];
    case 'devin':
      return [join(env.XDG_DATA_HOME || join(home, '.local', 'share'), 'devin', 'cli', 'sessions.db')];
    case 'hermes': {
      const base = env.HERMES_HOME || join(home, '.hermes');
      return [base, ...directories(join(base, 'profiles'))].map((dir) => join(dir, 'state.db'));
    }
    case 'cline':
      return [env.CLINE_SESSION_DATA_DIR || join(home, '.cline', 'data', 'sessions')];
    case 'qoder-cn':
      return [join(home, '.qoder', 'projects')];
    case 'codebuddy':
      return [join(home, '.codebuddy', 'projects')];
    case 'pi':
      return [join(env.PI_CODING_AGENT_DIR || join(home, '.pi', 'agent'), 'sessions')];
    case 'omp':
      return [join(home, '.omp', 'agent', 'sessions')];
    case 'droid':
      return [join(home, '.factory', 'sessions')];
    case 'gemini':
      return [join(env.GEMINI_CLI_HOME ?? home, '.gemini', 'tmp')];
    case 'qwen-code':
      return [join(home, '.qwen', 'tmp')];
    case 'cursor':
      return [join(home, '.cursor', 'projects')];
    case 'kiro': {
      const base = join(home, '.kiro');
      return [...new Set([join(env.KIRO_HOME || base, 'sessions'), join(base, 'sessions')])];
    }
    case 'muse':
      return [join(env.XDG_DATA_HOME || join(home, '.local', 'share'), 'muse', 'sessions')];
    case 'copilot':
      return [join(env.COPILOT_HOME || join(home, '.copilot'), 'session-state')];
    case 'grok': {
      const base = env.GROK_HOME || join(home, '.grok');
      return [join(base, 'sessions'), join(base, 'agent-host', 'projects'), join(base, 'agent-host-daemon', 'projects')];
    }
    case 'kimi':
      return [join(home, '.kimi-code', 'sessions'), join(home, '.kimi', 'sessions')];
    default:
      return [];
  }
}

function describe(kind: NativeKind, source: Source, path: string, birth: number, updated: number): NativeFile | undefined {
  if (localDocument(kind)) {
    const doc = parsed(head(path, 8 * 1024 * 1024));
    const header = doc && documentHeader(kind, path, doc);
    if (!header || header.id !== source.id) return;
    return { path, nativeId: header.id, cwd: header.cwd, birthSec: (when(header.created) || birth) / 1000, mtimeSec: updated / 1000,
      ...(header.version ? { version: header.version } : {}) };
  }
  const raw = head(path);
  const first = parsed(raw.split('\n', 1)[0]) ?? {};
  const meta = source.meta ? parsed(head(source.meta)) : undefined;
  if (kind === 'kiro') {
    const v3 = basename(path) === 'messages.jsonl';
    if (!meta || meta.parentSessionId || meta.parent_session_id || (v3 ? meta.id : meta.session_id) !== source.id) return;
    const start = when(meta.createdAt ?? meta.created_at);
    if (start) birth = start;
  }
  if (kind === 'muse') {
    // Ignore arbitrary nested sessionId fields on tool calls and linked child runs.
    const records = raw.split('\n').flatMap((line) => {
      const row = parsed(line);
      return row ? museFrames(row) : [];
    });
    const header = records.find((r) => r.payload_type === 'runtime.session.metadata');
    if (!header || (header.stream?.id && header.stream.id !== source.id)) return;
    const info = header.payload?.record;
    const cwd = info?.workspace_root;
    const version = info?.build?.semver;
    return {
      path,
      nativeId: source.id!,
      birthSec: (museTime(header.recorded_at) || birth) / 1000,
      mtimeSec: updated / 1000,
      ...(typeof cwd === 'string' && isAbsolute(cwd) ? { cwd: resolve(cwd) } : {}),
      ...(typeof version === 'string' ? { version: version.slice(0, 64) } : {}),
    };
  }
  if (kind === 'cline') {
    if (!meta || (meta.session_id && meta.session_id !== source.id) || meta.parent_session_id || meta.parentSessionId) return;
    birth = when(meta.started_at) || birth;
  }
  if (kind === 'qoder-cn' || kind === 'codebuddy') {
    const headers = raw
      .split('\n')
      .map((line) => parsed(line))
      .filter((r) => !!r);
    if (!headers.length || headers.some((r) => r.isSidechain || r.parentSessionId || (r.sessionId && r.sessionId !== source.id))) return;
    const cwd = headers.find((r) => typeof r.cwd === 'string')?.cwd ?? headers.find((r) => r.type === 'workspace-directories')?.directories?.[0];
    source = { ...source, cwd };
  }
  const header = first.type === 'session' || first.type === 'session_start' || first.type === 'session.start';
  const sessionId = ['kiro', 'qoder-cn', 'codebuddy', 'cline'].includes(kind)
    ? source.id
    : (first.sessionId ??
      first.session_id ??
      first.data?.sessionId ??
      (header ? first.id : undefined) ??
      /"sessionId"\s*:\s*"([\w-]{1,128})"/.exec(raw)?.[1]);
  const id = source.id ?? sessionId ?? (kind === 'droid' ? basename(path, '.jsonl') : undefined);
  if (
    !validSession(id) ||
    !raw ||
    (source.id && sessionId && source.id !== sessionId) ||
    (meta?.sessionId && meta.sessionId !== id) ||
    (meta?.info?.id && meta.info.id !== id)
  )
    return;
  const cwd =
    source.cwd ??
    first.cwd ??
    first.data?.context?.cwd ??
    first.data?.context?.gitRoot ??
    meta?.cwd ??
    meta?.info?.cwd ??
    meta?.workspacePaths?.[0] ??
    meta?.workspace_root ??
    (kind === 'gemini' || kind === 'qwen-code' ? /\*\*Workspace Directories:\*\*\s*\\n\s*-\s*([^\\"]+)/.exec(raw)?.[1] : undefined);
  const conversationCreated =
    when(first.startTime ?? first.data?.startTime ?? first.timestamp ?? meta?.info?.createdAt) || when(/"startTime"\s*:\s*"([^"]+)"/.exec(raw)?.[1]);
  return {
    path,
    nativeId: id,
    birthSec: (conversationCreated || birth) / 1000,
    mtimeSec: updated / 1000,
    ...(typeof cwd === 'string' && isAbsolute(cwd) ? { cwd: resolve(cwd) } : {}),
    ...(header && typeof first.version === 'string' ? { version: first.version.slice(0, 64) } : {}),
  };
}

function matches(row: NativeFile, p: BindProc, exact = false) {
  if (row.cwd) return p.cwd ? row.cwd === p.cwd || row.cwd === p.cwdReal || local(row.cwd) === (p.cwdReal || local(p.cwd) || p.cwd) : exact;
  if (exact) return true;
  // Cursor Desktop and the CLI share a project slug. Only compare observed paths, never
  // reconstruct a cwd from a lossy slug.
  if (p.kind === 'cursor' || p.kind === 'grok') {
    const slug = row.path
      .split(sep + 'agent-transcripts' + sep)[0]
      ?.split(sep)
      .pop();
    return !!slug && [p.cwd, p.cwdReal].some((c) => c && c.replace(/^\/+/, '').replace(/[^a-zA-Z0-9-]/g, '-') === slug);
  }
  return false;
}

type CacheEntry = { until: number; rows: NativeFile[] };
/** The expensive path is metadata discovery. Walk only stores with a running matching CLI,
 * share one result per kind for a scan and remember headers of unchanged files. */
export class NativeCatalog {
  private lists = new Map<string, CacheEntry>();
  private headers = new Map<string, { stamp: string; row?: NativeFile }>();

  constructor(
    private home: string,
    private env: NodeJS.ProcessEnv,
  ) {}

  private scan(kind: NativeKind, exact?: string) {
    const now = Date.now();
    const key = (sqlStore(kind) || localDocument(kind)) && exact ? kind + ':' + exact : kind;
    const current = this.lists.get(key);
    if (current && current.until > now) return current.rows;
    const roots = nativeRoots(kind, this.home, this.env);
    const rows = sqlStore(kind) ? databases(kind, roots, exact) : this.files(roots, kind, localDocument(kind) ? exact : undefined);
    if (this.lists.size >= 256) this.lists.clear();
    this.lists.set(key, { until: now + (sqlStore(kind) ? 450 : 2500), rows });
    return rows;
  }

  private files(roots: string[], kind: NativeKind, exact?: string) {
    const rows: NativeFile[] = [];
    const seen = new Set<string>();
    const recent: { path: string; source: Source; mtime: number; birth: number; size: number }[] = [];
    for (const base of roots) {
      const root = local(base);
      if (!root) continue;
      const paths: Iterable<Source> = exact ? [{ file: join(root, exact + '.json'), id: exact }] : sources(root, kind);
      for (const source of paths) {
        try {
          const st = statSync(source.file, { throwIfNoEntry: false });
          if (!st?.isFile() || st.size === 0) continue;
          const path = local(source.file);
          if (!path || !contained(root, path) || seen.has(path)) continue;
          seen.add(path);
          recent.push({ source, path, mtime: st.mtimeMs, birth: st.birthtimeMs, size: st.size });
        } catch {
          /* rotated during enumeration */
        }
      }
    }
    if (this.headers.size > 4096) this.headers.clear();
    // Whole-file journals are rewritten frequently. Bound cold parsing across all
    // projects, cache rejected stubs too, and prioritize explicit lookups above.
    let budget = 24 * 1024 * 1024;
    for (const { path, source, mtime, birth, size } of recent.sort((a, b) => b.mtime - a.mtime).slice(0, 512)) {
      const stamp = [mtime, birth, size, source.cwd].join('/');
      const cached = this.headers.get(path);
      let row = cached?.stamp === stamp ? cached.row : undefined;
      if (localDocument(kind) && cached?.stamp !== stamp) {
        if (size > Math.min(budget, 8 * 1024 * 1024)) continue;
        budget -= size;
      }
      if (cached?.stamp !== stamp || (source.meta && !row?.cwd)) {
        row = describe(kind, source, path, birth, mtime);
        this.headers.set(path, { stamp, row });
      }
      if (row) rows.push(row);
    }
    return rows;
  }

  /** Only expand a CLI resume prefix when one saved filename matches it. */
  resumeId(kind: NativeKind, id: string) {
    if (kind !== 'auggie' || !validSession(id) || id.length >= 36) return id;
    const [root] = nativeRoots(kind, this.home, this.env);
    const matches = root ? files(root, /\.json$/).map(file => basename(file, '.json')).filter(value =>
      validSession(value) && !/-backup\d+$/.test(value) && value.startsWith(id)) : [];
    return matches.length === 1 ? matches[0]! : id;
  }

  private steering(row: NativeFile) {
    const home = this.env.GEMINI_CLI_HOME || this.home;
    for (const root of row.cwd ? [row.cwd, home] : [home]) {
      const enabled = parsed(head(join(root, '.gemini', 'settings.json'), 512 * 1024))?.experimental?.modelSteering;
      if (typeof enabled === 'boolean') return enabled;
    }
    return false;
  }

  find(kind: NativeKind, id: string, p?: BindProc): NativeFile | undefined {
    if (!validSession(id)) return;
    const files = this.scan(kind, id).filter((row) => row.nativeId === id && (!p || matches(row, p, true)));
    if (files.length !== 1) return;
    const row = files[0]!;
    return kind === 'gemini' && p && this.steering(row) ? { ...row, steer: true as const } : row;
  }

  candidates(kind: NativeKind, p: BindProc) {
    return p.cwd ? this.scan(kind).filter((row) => matches(row, p)) : [];
  }

  exists(path: string) {
    const id = dbSession(path);
    if (!id) return;
    const file = databasePath(path);
    for (const kind of sessionStores) {
      if (nativeRoots(kind, this.home, this.env).some((root) => root === file || local(root) === file)) return this.find(kind, id)?.path === path;
    }
    return false;
  }
}
