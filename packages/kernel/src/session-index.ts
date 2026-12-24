import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import { posix } from 'node:path';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import {
  WORKSPACE_LIMITS,
  automaticTitleFor,
  nextBoundDeclaration,
  normalizeScopedRecordPath,
  paginateDiffFiles,
  restoreEach,
  routeKey,
  titleLine,
  type AutomaticTitle,
  type BodyOf,
  type CapturedItemDiff,
  type ContextUsage,
  type HarnessModule,
  type InputRecord,
  type ObserveDeclaration,
  type ObservePane,
  type Origin,
  type RestoreFailure,
  type SessionCounts,
  type SessionEvent,
  type SessionFileEntry,
  type SessionFilesAnswer,
} from '@agents-io/protocol';
import { OWNER_LABEL } from '@agents-io/session';
import { heldByTerminal, launchedHere, planSetsModel } from './session-caps.js';

/*
 * The session index (feature `session.placement`, INVARIANTS PL-6; docs/design/session-placement
 * §1.2.2): one row per session, derived from its log plus the launch and pin tables, so that
 * listing sessions (`sessions`, `SessionInfo.placement`) never reads a whole log. It keeps only
 * what placement reads, and nothing the log and those tables do not have: what is set for a
 * session (`run:<key>`) is read from its table, never copied here.
 *
 * - Folded from each durable event as it is appended (`Hub.onAppend`: in the event's transaction
 *   when the log's database is the records' one, so the row commits or rolls back with it).
 * - Built at open, in one transaction: the first time (the table is new) by one scan of each
 *   session's log, the tables filling what the log does not say (a session from before
 *   `session.placed`); afterwards a row behind its log's head is caught up from where it stopped,
 *   a missing row is built, and a row a fold failed on (`dirty`) is built again from its log.
 * - Never deleted: a log trimmed by retention keeps its row, and a rebuild only fills rows that are
 *   missing or dirty (a dirty one keeps what only it still knows: what the trimmed part said).
 * - For listing earlier sessions (feature `sessions.past`, §4.2): when the session began and last
 *   changed (its first and latest durable event), what `session.placed` said (agent, machine, kind,
 *   title), the first line of its first input and every native id it was ever bound to (a harness
 *   may bind a session to a new native id mid-way; the listing lists each of them once, as hosted). A database from before these columns gets them
 *   added at open and filled by one scan of each log (a trimmed log: from what is left); `listed_seq`
 *   says how far they are folded, so a row an older daemon moved on (after a rollback) is caught up too.
 * - Whether the session is put away (feature `session.archive`, PL-11): `archived_at`, the time of
 *   the `session.archived { archived: true }` in force, cleared by one with `false` and by any
 *   `input.admitted` but `observe_only` (an input it took puts it back). `archived_seq` says how far
 *   that is folded: a table from before the column has no such event in any log (only a daemon
 *   with the column writes it), so the column starts empty and folded up to each row's seq; a row
 *   an older daemon moved on (an input it admitted after a rollback) is caught up from there.
 * - What the latest launch got from the owner's launch material (docs/design/launch-material,
 *   PL-12): `launch_json`, folded from `launch.material` (the latest wins). A table from before the
 *   column gets it added at open, empty: only a daemon with the column writes the event (an executor
 *   sends it only to a host that lists the feature), so no older log has one.
 */

/** Folded start record from `session.started` (or synthesized from pre-feature logs), kept in `origin_json` / `start_json`. */
export type IndexedStart = Omit<BodyOf<'session.started'>, 't'> & {
  /** Event timestamp (epoch ms) when recorded. */
  at?: number;
  /** True when synthesized from pre-feature events (without a `session.started` event). */
  synthesized?: true;
  /** An older log's `session.started.adopted` (a terminal a person started; no part of the event's shape now, decision 68): read for display only. */
  adopted?: boolean;
};

/**
 * Durable per-machine harness context-window report (feature `session.context.limit`, INVARIANTS SI-8):
 * keyed strictly by `(machine, kind, exact modelId)` — never shared across machines, harness kinds,
 * or distinct model strings (such as `[1m]` variants).
 */
export interface LearnedContextWindow {
  machine: string;
  kind: string;
  modelId: string;
  window: number;
  reportedAt: number;
  harnessVersion?: string;
}

/** One row of the index. */
export interface IndexRow {
  sessionKey: string;
  /** From `session.placed` (what the first open chose), an observed session's `session.bound`, or the launch and pin tables. */
  cwd?: string;
  /** The native id per instance it was bound to (`session.bound`'s `harness`). */
  natives: Record<string, string>;
  /** The latest `session.bound.observe` (an observed terminal agent) and the native id it came with. */
  observe?: ObserveDeclaration;
  observeNative?: string;
  pane?: ObservePane;
  /**
   * What the session runs, and the instance (`SessionEvent.harness`) it runs on: the latest the
   * harness reported (`session.ready`, `model.fallback`, `permission.mode`), else the model a turn
   * planned (`turn.started.run.model`). A turn planning another model than the turn before it (a
   * `/model` the harness did not report again) replaces it; any report after that wins again.
   */
  modelId?: string;
  modelHarness?: string;
  /** Feature `sessions.past`: what `session.placed` said (the latest), when it began and last changed (epoch ms), the first line of its first input (80 characters). */
  agent?: string;
  machine?: string;
  kind?: string;
  title?: string;
  firstLine?: string;
  /** Opt-in on a new, independent session only. Zero until its first title change. */
  autoTitleSeq?: number;
  nativeTitle?: string;
  createdAt?: number;
  lastAt?: number;
  /** Feature `session.archive`: when it was put away (the `session.archived` event's `ts`); absent when it is not. */
  archivedAt?: number;
  /** When the session ended (epoch ms of its `notice { code: 'session_ended' }`, cleared on a new `session.bound`); absent while not ended. */
  endedAt?: number;
  /** Feature `session.rename` (SI-2): the explicit conversation title and its event seq. */
  renamedTitle?: string;
  renamedSeq?: number;
  /** Who set it (`session.titled.by`): `session:<key>` when the session named its own work. */
  renamedBy?: string;
  /** The agent's own description (`aio rename me`), even while another title owns the conversation. */
  selfTitle?: string;
  /** Feature `session.role` (SI-11): the owner's role from the latest `session.role`, and who set it. */
  role?: string;
  roleBy?: string;
  /** Latest non-local reply route from `turn.started.replyRoute` (for `AdminSession.conversation`, no whole-log read). */
  lastRoute?: string;
  /** Launch material (PL-12): what the latest `launch.material` said (never the text); `at` its time. */
  launch?: { state: 'applied' | 'skipped'; rev?: string; ignored?: string[]; reason?: string; at: number };
  /** Feature `session.info` (SI-3): first start record (origin), latest start record, latest permission mode, and event counts. */
  origin?: IndexedStart;
  start?: IndexedStart;
  permissionMode?: string;
  counts?: SessionCounts;
  /** Feature `session.context`: latest single-message context window occupancy from `usage.context`. */
  context?: ContextUsage;
  /** The last durable seq folded in. */
  seq: number;
  /** `session.placed` was written (or the row was built from a log that had run): none is written again. */
  placed: boolean;
}

/** What the index is built from besides the events. */
export interface IndexSources {
  /** Every session the log has, with its head. */
  heads(): Map<string, number>;
  /** The log's durable events of a session after `fromSeq` (from its floor when trimmed). */
  read(sessionKey: string, fromSeq: number): SessionEvent[];
  /** Sessions the tables know that may have no log yet (a prepared launch). */
  tableSessions(): string[];
  /** What the launch and pin tables say of a session (for a row the log does not fill). */
  tables(sessionKey: string): { cwd?: string };
  /** Home directory for normalizing paths to `~/…` in `session.files` (default `os.homedir()`). */
  home?: string;
  /** Registered harness commands and default labels, the same for live folds and replay. */
  harnesses?: readonly Pick<HarnessModule, 'defaults' | 'declares'>[];
  /** A session whose row could not be built (left dirty: tried again at the next open; the others are built). */
  warn?(sessionKey: string, message: string): void;
  /** Optional structured startup restore failure callback. */
  onRestoreFailure?(failure: RestoreFailure): void;
}

const DDL = `CREATE TABLE IF NOT EXISTS session_index (
  session_key TEXT PRIMARY KEY, cwd TEXT, natives_json TEXT, observe_json TEXT, observe_native TEXT, pane_json TEXT,
  model_id TEXT, model_harness TEXT, model_planned TEXT, seq INTEGER NOT NULL DEFAULT 0, placed INTEGER NOT NULL DEFAULT 0, dirty INTEGER NOT NULL DEFAULT 0
) WITHOUT ROWID`;

/** Columns added for listing earlier sessions (feature `sessions.past`): added to an older table at open, then filled from the logs. */
const LISTING_COLUMNS = ['agent TEXT', 'machine TEXT', 'kind TEXT', 'title TEXT', 'first_line TEXT', 'created_at INTEGER', 'last_at INTEGER', 'bound_json TEXT', 'listed_seq INTEGER'] as const;

/** Columns added for archiving (feature `session.archive`): added to an older table at open, already folded (no log has the event yet). */
const ARCHIVE_COLUMNS = ['archived_at INTEGER', 'archived_seq INTEGER'] as const;

/** The column added for launch material (PL-12): added to an older table at open, empty (no older log has the event). */
const LAUNCH_COLUMNS = ['launch_json TEXT'] as const;

/** Explicit conversation titles, agent self-names and standalone automatic titles (SI-2). */
const RENAME_COLUMNS = ['renamed_title TEXT', 'renamed_seq INTEGER', 'renamed_by TEXT', 'self_title TEXT', 'auto_title_seq INTEGER', 'title_input_seq INTEGER', 'native_title TEXT', 'queued_titles_json TEXT'] as const;

/** Columns added for session roles (feature `session.role`, SI-11): added to an older table at open, empty (no older log has the event). */
const ROLE_COLUMNS = ['role TEXT', 'role_by TEXT'] as const;

/** Columns added for `AdminSession.conversation` (SI-1): folded from `turn.started.replyRoute`, caught up on older tables at open. */
const ROUTE_COLUMNS = ['last_route TEXT', 'route_seq INTEGER'] as const;

/** Columns added for `session.info` (SI-3): first start (`origin_json`), latest start (`start_json`), permission mode, counts, and catch-up seq. */
const INFO_COLUMNS = ['origin_json TEXT', 'start_json TEXT', 'perm_mode TEXT', 'counts_json TEXT', 'info_seq INTEGER'] as const;

/** Columns added for session end tracking (`ended_at` from `notice { code: 'session_ended' }`, cleared on `session.bound`, and catch-up seq). */
const ENDED_COLUMNS = ['ended_at INTEGER', 'ended_seq INTEGER'] as const;

/** Columns added for `session.context` and extended counts (`compactions`, `outputTokens`, cumulative output watermark, dedup compaction id, catch-up seqs). */
const CONTEXT_COLUMNS = ['context_json TEXT', 'context_seq INTEGER', 'counts_ext_seq INTEGER', 'output_cum INTEGER', 'last_compaction_id TEXT'] as const;

/** Columns added for `session.files` (SI-4): per-turn diff/detail reconciliation state, producer truncation flag, and catch-up seqs. */
const FILES_COLUMNS = ['files_seq INTEGER', 'files_turn_json TEXT', 'files_truncated INTEGER NOT NULL DEFAULT 0', 'files_outside_seq INTEGER'] as const;

/** Column added for durable learned context windows (SI-8): last harness-confirmed wire model id (distinct from unconfirmed `model_planned`). */
const MODEL_CONFIRMED_COLUMNS = ['model_confirmed TEXT'] as const;

/** Watermark for observed `first_line` backfill so observed sessions without a `user_message` are never re-scanned on restart. */
const FIRST_LINE_COLUMNS = ['first_line_seq INTEGER'] as const;

/**
 * The binding generation of `observe_json` (decision 68): a later binding that declares no terminal
 * clears it (`nextBoundDeclaration`). Added empty to an older table: such a row's declaration counts
 * as older than any binding.
 */
const OBSERVE_GEN_COLUMNS = ['observe_gen INTEGER'] as const;

const FILES_DDL = `CREATE TABLE IF NOT EXISTS session_files (
  session_key TEXT NOT NULL,
  path TEXT NOT NULL,
  changed INTEGER NOT NULL DEFAULT 0,
  added INTEGER NOT NULL DEFAULT 0,
  removed INTEGER NOT NULL DEFAULT 0,
  read INTEGER NOT NULL DEFAULT 0,
  last_at INTEGER NOT NULL DEFAULT 0,
  last_item_id TEXT,
  outside INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (session_key, path)
) WITHOUT ROWID`;

const FILES_OUTSIDE_DDL = `CREATE TABLE IF NOT EXISTS session_files_outside (
  session_key TEXT NOT NULL,
  path_hash TEXT NOT NULL,
  PRIMARY KEY (session_key, path_hash)
) WITHOUT ROWID`;

const ITEM_DIFFS_DDL = `CREATE TABLE IF NOT EXISTS session_item_diffs (
  session_key TEXT NOT NULL,
  item_id TEXT NOT NULL,
  turn_id TEXT,
  ts INTEGER NOT NULL,
  bytes INTEGER NOT NULL,
  ord INTEGER NOT NULL,
  json TEXT NOT NULL,
  PRIMARY KEY (session_key, item_id)
) WITHOUT ROWID`;

const ITEM_DIFFS_META_DDL = `CREATE TABLE IF NOT EXISTS session_item_diffs_meta (
  session_key TEXT PRIMARY KEY,
  next_ord INTEGER NOT NULL DEFAULT 0,
  evicted INTEGER NOT NULL DEFAULT 0
)`;

const LEARNED_WINDOWS_DDL = `CREATE TABLE IF NOT EXISTS learned_context_windows (
  machine TEXT NOT NULL,
  kind TEXT NOT NULL,
  model_id TEXT NOT NULL,
  context_window INTEGER NOT NULL,
  reported_at INTEGER NOT NULL,
  harness_version TEXT,
  PRIMARY KEY (machine, kind, model_id)
) WITHOUT ROWID`;

const FILES_LIMIT = 500;
const MAX_LINE_DELTA = 10_000_000;
const MAX_ACTIVE_TURN_ACCS = 16;

interface LineCounts {
  added: number;
  removed: number;
}

interface TurnFileAcc {
  item: Map<string, LineCounts>;
  diff: Map<string, LineCounts>;
  applied: Map<string, LineCounts>;
}

interface SerializedTurnEntry {
  key: string;
  item: Array<[string, LineCounts]>;
  diff: Array<[string, LineCounts]>;
  applied: Array<[string, LineCounts]>;
}

function clampDelta(v: unknown): number {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 ? Math.min(MAX_LINE_DELTA, Math.floor(v)) : 0;
}

function clampSafe(n: number): number {
  return Math.max(0, Math.min(Number.MAX_SAFE_INTEGER, Math.floor(n)));
}

function parseTurnAccs(raw: string | number | null | undefined): Map<string, TurnFileAcc> {
  const out = new Map<string, TurnFileAcc>();
  if (typeof raw !== 'string' || !raw) return out;
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return out;
    for (const entry of parsed as SerializedTurnEntry[]) {
      if (!entry || typeof entry.key !== 'string') continue;
      const toMap = (xs: unknown): Map<string, LineCounts> => {
        const m = new Map<string, LineCounts>();
        if (!Array.isArray(xs)) return m;
        for (const pair of xs) {
          if (Array.isArray(pair) && typeof pair[0] === 'string' && pair[1] && typeof pair[1] === 'object') {
            const c = pair[1] as { added?: unknown; removed?: unknown };
            m.set(pair[0], {
              added: typeof c.added === 'number' && Number.isFinite(c.added) ? clampSafe(c.added) : 0,
              removed: typeof c.removed === 'number' && Number.isFinite(c.removed) ? clampSafe(c.removed) : 0,
            });
          }
        }
        return m;
      };
      out.set(entry.key, { item: toMap(entry.item), diff: toMap(entry.diff), applied: toMap(entry.applied) });
    }
  } catch {
    // ignore malformed legacy state
  }
  return out;
}

function serializeTurnAccs(accs: Map<string, TurnFileAcc>): string | null {
  if (!accs.size) return null;
  const list: SerializedTurnEntry[] = [];
  for (const [key, acc] of accs) {
    list.push({
      key,
      item: [...acc.item.entries()],
      diff: [...acc.diff.entries()],
      applied: [...acc.applied.entries()],
    });
  }
  return JSON.stringify(list);
}

function touchTurnAcc(accs: Map<string, TurnFileAcc>, key: string): TurnFileAcc {
  let acc = accs.get(key);
  if (acc) {
    // Move to MRU position.
    accs.delete(key);
    accs.set(key, acc);
    return acc;
  }
  acc = { item: new Map(), diff: new Map(), applied: new Map() };
  accs.set(key, acc);
  while (accs.size > MAX_ACTIVE_TURN_ACCS) {
    const oldest = accs.keys().next().value;
    if (oldest !== undefined) accs.delete(oldest);
    else break;
  }
  return acc;
}

function cwdOfEvent(e: SessionEvent): string | undefined {
  const b = e.body;
  if (b.t === 'session.placed' && typeof b.cwd === 'string' && b.cwd) return b.cwd;
  if (b.t === 'session.bound' && b.observe) {
    const cwd = (b.observe as { cwd?: unknown }).cwd;
    if (typeof cwd === 'string' && cwd) return cwd;
  }
  return undefined;
}

/**
 * Normalize a file path for `session.files` (docs/design/session-info §4.5, INVARIANTS SI-4):
 * - `{ kind: 'inside', path }` relative to the session's `cwd` when inside it (segment-aware, so `..env` is never misclassified);
 * - `{ kind: 'outside', path, hash }` when outside `cwd` — `path` is home-shortened (`~/…`) if under `home`
 *   (or compared in `~/` space when both `cwd` and path are tilde-prefixed), else normalized POSIX `/…`
 *   (or `../…` when `cwd` is unknown). Stored in `session_files` with `outside = 1`: visible with `outside: true`
 *   to the owner at `full` tier, omitted (counted in `outside`) for non-owner callers.
 */
export function normalizeSessionPath(
  rawPath: string,
  cwd: string | undefined,
  home: string = homedir(),
): { kind: 'inside'; path: string } | { kind: 'outside'; path: string; hash: string } | undefined {
  if (!rawPath || rawPath.trim() === '' || rawPath.includes('\0')) return undefined;
  const clip = (p: string): string => p.slice(0, WORKSPACE_LIMITS.maxPathChars);
  const normHome = home && home !== '/' ? posix.normalize(home).replace(/\/+$/, '') : '';
  const hashOf = (s: string) => createHash('sha256').update(s).digest('hex').slice(0, 32);
  const insideRel = (rel: string): boolean => rel === '' || (rel !== '..' && !rel.startsWith('../') && !rel.startsWith('/'));

  const normTildeTail = (p: string): { ok: true; tail: string } | { ok: false } => {
    if (p === '~') return { ok: true, tail: '' };
    const tail = posix.normalize(p.slice(2));
    if (tail === '..' || tail.startsWith('../')) return { ok: false };
    return { ok: true, tail: tail === '.' ? '' : tail.replace(/^\/+/, '') };
  };

  const rawCwd = cwd && cwd.trim() !== '' ? cwd : undefined;
  const cwdIsTilde = rawCwd !== undefined && (rawCwd === '~' || rawCwd.startsWith('~/'));
  const pathIsTilde = rawPath === '~' || rawPath.startsWith('~/');

  const expandTilde = (p: string): string => {
    if (!normHome) return p;
    if (p === '~') return normHome;
    if (p.startsWith('~/')) return normHome + p.slice(1);
    return p;
  };
  const absCwd = rawCwd
    ? (() => {
        const e = expandTilde(rawCwd);
        return e.startsWith('/') ? posix.normalize(e).replace(/\/+$/, '') || '/' : undefined;
      })()
    : undefined;

  const classifyAbs = (abs: string): { kind: 'inside'; path: string } | { kind: 'outside'; path: string; hash: string } => {
    const clean = posix.normalize(abs);
    if (absCwd) {
      const rel = posix.relative(absCwd, clean);
      if (insideRel(rel)) return { kind: 'inside', path: clip(rel || '.') };
    }
    if (normHome) {
      if (clean === normHome) return { kind: 'outside', path: '~', hash: hashOf(clean) };
      if (clean.startsWith(`${normHome}/`)) return { kind: 'outside', path: clip(`~${clean.slice(normHome.length)}`), hash: hashOf(clean) };
    }
    return { kind: 'outside', path: clip(clean), hash: hashOf(clean) };
  };

  // Compare tilde-prefixed paths against a tilde-prefixed cwd directly in `~/` space so remote
  // executors' `~/` paths are never mis-expanded against the daemon's local homedir.
  if (pathIsTilde && cwdIsTilde) {
    const ct = normTildeTail(rawCwd);
    const pt = normTildeTail(rawPath);
    if (!pt.ok) {
      const pTail = posix.normalize(rawPath.slice(2));
      return { kind: 'outside', path: clip(`~/${pTail}`), hash: hashOf(rawPath) };
    }
    if (ct.ok) {
      const rel = posix.relative(`/${ct.tail}`, `/${pt.tail}`);
      if (insideRel(rel)) return { kind: 'inside', path: clip(rel || '.') };
    }
    const tildePath = clip(pt.tail ? `~/${pt.tail}` : '~');
    return { kind: 'outside', path: tildePath, hash: hashOf(tildePath) };
  }

  if (pathIsTilde) {
    if (normHome) return classifyAbs(normHome + rawPath.slice(1));
    const pt = normTildeTail(rawPath);
    if (!pt.ok) {
      const pTail = posix.normalize(rawPath.slice(2));
      return { kind: 'outside', path: clip(`~/${pTail}`), hash: hashOf(rawPath) };
    }
    const tildePath = clip(pt.tail ? `~/${pt.tail}` : '~');
    return { kind: 'outside', path: tildePath, hash: hashOf(tildePath) };
  }
  if (rawPath.startsWith('/')) return classifyAbs(rawPath);

  // Relative path (already relative to cwd unless a segment traverses out via `..`).
  const norm = posix.normalize(rawPath);
  if (norm === '..' || norm.startsWith('../')) {
    if (cwdIsTilde) {
      const ct = normTildeTail(rawCwd);
      if (ct.ok) {
        const combined = posix.normalize(`${ct.tail ? `${ct.tail}/` : ''}${norm}`);
        if (combined !== '..' && !combined.startsWith('../')) {
          const cleanComb = combined === '.' ? '' : combined.replace(/^\/+/, '');
          const rel = posix.relative(`/${ct.tail}`, `/${cleanComb}`);
          if (insideRel(rel)) return { kind: 'inside', path: clip(rel || '.') };
          const tildePath = clip(cleanComb ? `~/${cleanComb}` : '~');
          return { kind: 'outside', path: tildePath, hash: hashOf(tildePath) };
        }
      }
      // Never expand local $HOME when traversing above `~` in remote tilde space.
      return { kind: 'outside', path: clip(norm), hash: hashOf(norm) };
    }
    if (absCwd) return classifyAbs(`${absCwd}/${norm}`);
    return { kind: 'outside', path: clip(norm), hash: hashOf(norm) };
  }
  return { kind: 'inside', path: clip(norm) };
}

/**
 * Pure fold of durable events into `SessionFilesAnswer` (shared for U20-filtered external reads
 * and per-turn `--turn` queries; matches `SessionIndex.foldFiles` / `files` semantics).
 * Fail-closed: `allowOutside` defaults to `false` (omitting outside paths and counting them in `outside`).
 */
export function foldEventsToSessionFiles(
  events: readonly SessionEvent[],
  opts: {
    initialCwd?: string;
    home?: string;
    limit?: number;
    turnId?: string;
    allow?: (e: SessionEvent) => boolean;
    allowOutside?: boolean;
    extraDirs?: readonly string[];
  } = {},
): SessionFilesAnswer {
  const cap = Math.max(1, Math.min(FILES_LIMIT, Math.floor(opts.limit ?? FILES_LIMIT)));
  const home = opts.home ?? homedir();
  const allowOutside = opts.allowOutside === true;
  const extraDirs = opts.extraDirs ?? [];
  let cwd = opts.initialCwd;
  const filesMap = new Map<
    string,
    { changed: boolean; added: number; removed: number; read: boolean; lastAt: number; lastItemId?: string; outside: boolean }
  >();
  const turnAccs = new Map<string, TurnFileAcc>();
  let producerTruncated = false;

  const isOutsideEntry = (norm: { kind: 'inside'; path: string } | { kind: 'outside'; path: string; hash: string }): boolean => {
    if (norm.kind === 'inside') return false;
    if (extraDirs.length === 0) return true;
    return !normalizeScopedRecordPath(norm.path, cwd, extraDirs, home).inside;
  };

  const upsertChange = (p: string, deltaA: number, deltaR: number, ts: number, itemId: string | undefined, outsideFlag: boolean) => {
    const cur = filesMap.get(p);
    if (!cur) {
      filesMap.set(p, {
        changed: true,
        added: clampSafe(deltaA),
        removed: clampSafe(deltaR),
        read: false,
        lastAt: ts,
        ...(itemId ? { lastItemId: itemId } : {}),
        outside: outsideFlag,
      });
    } else {
      cur.changed = true;
      cur.added = clampSafe(cur.added + deltaA);
      cur.removed = clampSafe(cur.removed + deltaR);
      if (!outsideFlag) cur.outside = false;
      if (ts >= cur.lastAt) {
        cur.lastAt = ts;
        if (itemId) cur.lastItemId = itemId;
      }
    }
  };

  const upsertRead = (p: string, ts: number, itemId: string | undefined, outsideFlag: boolean) => {
    const cur = filesMap.get(p);
    if (!cur) {
      filesMap.set(p, {
        changed: false,
        added: 0,
        removed: 0,
        read: true,
        lastAt: ts,
        ...(itemId ? { lastItemId: itemId } : {}),
        outside: outsideFlag,
      });
    } else {
      cur.read = true;
      if (!outsideFlag) cur.outside = false;
      if (ts >= cur.lastAt) {
        cur.lastAt = ts;
        if (itemId) cur.lastItemId = itemId;
      }
    }
  };

  for (const e of events) {
    if (e.durability === 'ephemeral') continue;
    const nextCwd = cwdOfEvent(e);
    if (nextCwd !== undefined) cwd = nextCwd;
    const b = e.body;
    if (b.t === 'turn.completed') {
      turnAccs.delete(`${e.generation}:${b.turnId}`);
      continue;
    }
    if (opts.allow && !opts.allow(e)) continue;
    if (opts.turnId !== undefined && e.turnId !== opts.turnId) continue;
    if (b.t === 'item.completed' && b.item.status === 'completed' && b.item.detail) {
      const d = b.item.detail;
      if (d.kind !== 'subagent' && d.cut === true) producerTruncated = true;
      const ts = typeof e.ts === 'number' && Number.isFinite(e.ts) ? Math.floor(e.ts) : 0;
      const itemId = b.item.itemId || undefined;
      if (d.kind === 'file') {
        const acc = touchTurnAcc(turnAccs, `${e.generation}:${e.turnId ?? '__none__'}`);
        for (const f of d.files) {
          const targetPath = f.op === 'move' && f.to ? f.to : f.path;
          if (!targetPath) continue;
          const norm = normalizeSessionPath(targetPath, cwd, home);
          if (!norm) continue;
          const p = norm.path;
          const outFlag = isOutsideEntry(norm);
          const add = clampDelta(f.added);
          const rem = clampDelta(f.removed);
          const prevItem = acc.item.get(p) ?? { added: 0, removed: 0 };
          const nextItem = { added: clampSafe(prevItem.added + add), removed: clampSafe(prevItem.removed + rem) };
          acc.item.set(p, nextItem);
          const prevDiff = acc.diff.get(p) ?? { added: 0, removed: 0 };
          const want = { added: Math.max(nextItem.added, prevDiff.added), removed: Math.max(nextItem.removed, prevDiff.removed) };
          const prevApplied = acc.applied.get(p) ?? { added: 0, removed: 0 };
          const deltaA = want.added - prevApplied.added;
          const deltaR = want.removed - prevApplied.removed;
          acc.applied.set(p, want);
          upsertChange(p, deltaA, deltaR, ts, itemId, outFlag);
        }
      } else if (d.kind === 'read') {
        for (const f of d.files) {
          if (!f.path) continue;
          const norm = normalizeSessionPath(f.path, cwd, home);
          if (!norm) continue;
          upsertRead(norm.path, ts, itemId, isOutsideEntry(norm));
        }
      }
    } else if (b.t === 'diff.updated' && b.files.length > 0) {
      if (b.files.length >= FILES_LIMIT) producerTruncated = true;
      const ts = typeof e.ts === 'number' && Number.isFinite(e.ts) ? Math.floor(e.ts) : 0;
      const itemId = e.itemId ?? undefined;
      const acc = touchTurnAcc(turnAccs, `${e.generation}:${e.turnId ?? '__none__'}`);
      for (const f of b.files) {
        if (!f.path) continue;
        const norm = normalizeSessionPath(f.path, cwd, home);
        if (!norm) continue;
        const p = norm.path;
        const outFlag = isOutsideEntry(norm);
        const a = clampDelta(f.added);
        const r = clampDelta(f.removed);
        acc.diff.set(p, { added: a, removed: r });
        const prevItem = acc.item.get(p) ?? { added: 0, removed: 0 };
        const want = { added: Math.max(prevItem.added, a), removed: Math.max(prevItem.removed, r) };
        const prevApplied = acc.applied.get(p) ?? { added: 0, removed: 0 };
        const deltaA = want.added - prevApplied.added;
        const deltaR = want.removed - prevApplied.removed;
        acc.applied.set(p, want);
        upsertChange(p, deltaA, deltaR, ts, itemId, outFlag);
      }
    }
  }

  let omittedOutside = 0;
  const visible: Array<[string, { changed: boolean; added: number; removed: number; read: boolean; lastAt: number; lastItemId?: string; outside: boolean }]> = [];
  for (const entry of filesMap.entries()) {
    if (entry[1].outside && !allowOutside) {
      omittedOutside++;
      continue;
    }
    visible.push(entry);
  }
  const sorted = visible.sort((a, b) => (b[1].lastAt !== a[1].lastAt ? b[1].lastAt - a[1].lastAt : a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const truncated = sorted.length > cap || producerTruncated;
  const files: SessionFileEntry[] = sorted.slice(0, cap).map(([path, r]) => ({
    path,
    ...(r.changed ? { changed: { added: r.added, removed: r.removed } } : {}),
    ...(r.read ? { read: true as const } : {}),
    ...(r.outside ? { outside: true as const } : {}),
    lastAt: r.lastAt,
    ...(r.lastItemId ? { lastItemId: r.lastItemId } : {}),
  }));
  return { files, outside: omittedOutside, truncated };
}

/** A listing's position (`sessions.past`): newest first by `last_at`, then by key. */
export interface IndexPosition {
  lastAt: number;
  sessionKey: string;
}

type Raw = Record<string, string | number | null>;

/** Column groups a dirty row's rebuild keeps from the old row when the log it still has says nothing of them. */
const KEPT_GROUPS = [['cwd'], ['observe_json', 'observe_native', 'pane_json', 'observe_gen'], ['model_id', 'model_harness', 'model_planned', 'model_confirmed'], ['agent'], ['machine'], ['kind'], ['title'], ['first_line'], ['launch_json'], ['last_route'], ['origin_json'], ['start_json'], ['perm_mode'], ['counts_json'], ['context_json']] as const;


/** Fold output token counts from a durable `usage` payload into `counts.outputTokens`, keeping cumulative snapshots separate from per-turn deltas. */
function applyOutputTokens(counts: SessionCounts, raw: unknown, prevCum: number): { changed: boolean; nextCum: number } {
  if (!raw || typeof raw !== 'object') return { changed: false, nextCum: prevCum };
  const u = raw as Record<string, unknown>;
  // Cumulative snapshot (Codex app-server `total.outputTokens` or rollout fallback `total.output_tokens`).
  const total = u.total as Record<string, unknown> | undefined;
  if (total && typeof total === 'object') {
    const cumRaw =
      typeof total.outputTokens === 'number' && Number.isFinite(total.outputTokens) && total.outputTokens >= 0
        ? total.outputTokens
        : typeof total.output_tokens === 'number' && Number.isFinite(total.output_tokens) && total.output_tokens >= 0
          ? total.output_tokens
          : undefined;
    if (cumRaw !== undefined) {
      const cur = Math.round(cumRaw);
      const delta = cur >= prevCum ? cur - prevCum : cur;
      if (delta > 0) {
        counts.outputTokens = (counts.outputTokens ?? 0) + delta;
        return { changed: true, nextCum: cur };
      }
      return { changed: cur !== prevCum, nextCum: cur };
    }
    return { changed: false, nextCum: prevCum };
  }
  // Incremental per-turn or per-request delta (`output_tokens`, `usage.output_tokens`, `outputTokens`).
  const inner = u.usage && typeof u.usage === 'object' ? (u.usage as Record<string, unknown>) : undefined;
  const delta =
    typeof u.output_tokens === 'number' && Number.isFinite(u.output_tokens) && u.output_tokens > 0
      ? u.output_tokens
      : inner && typeof inner.output_tokens === 'number' && Number.isFinite(inner.output_tokens) && inner.output_tokens > 0
        ? inner.output_tokens
        : typeof u.outputTokens === 'number' && Number.isFinite(u.outputTokens) && u.outputTokens > 0
          ? u.outputTokens
          : undefined;
  if (delta !== undefined) {
    counts.outputTokens = (counts.outputTokens ?? 0) + Math.round(delta);
    return { changed: true, nextCum: prevCum };
  }
  return { changed: false, nextCum: prevCum };
}

export class SessionIndex {
  private readonly q: Record<
    | 'get'
    | 'touch'
    | 'ensure'
    | 'all'
    | 'dirty'
    | 'drop'
    | 'times'
    | 'page'
    | 'natives'
    | 'archived'
    | 'archivedAt'
    | 'roleHolders'
    | 'routed'
    | 'infoed'
    | 'ended'
    | 'contexted'
    | 'countsExted'
    | 'filesSeq'
    | 'filesOutsideSeq'
    | 'firstLineSeq'
    | 'observedKeys'
    | 'paneKeys'
    | 'unarchivedKeys'
    | 'drivenCandidateKeys'
    | 'upsertFileChange'
    | 'upsertFileRead'
    | 'addOutside'
    | 'listFiles'
    | 'listInsideFiles'
    | 'listAllFiles'
    | 'countStoredOutside'
    | 'countOutside'
    | 'listOutsideHashes'
    | 'delOutsideHash'
    | 'markLegacyOutsideFiles'
    | 'dropFiles'
    | 'dropOutside'
    | 'putItemDiff'
    | 'getItemDiff'
    | 'listItemDiffs'
    | 'listItemDiffsTurn'
    | 'itemDiffsStats'
    | 'oldestItemDiff'
    | 'delItemDiff'
    | 'bumpItemDiffOrd'
    | 'getItemDiffMeta'
    | 'markItemDiffEvicted'
    | 'upsertLearnedWindow'
    | 'getLearnedWindow'
    | 'listLearnedWindows'
    | 'contextRows'
    | 'getRow'
    | 'getAllRows'
    | 'getRev',
    StatementSync
  >;
  private readonly setters = new Map<string, StatementSync>();
  private readonly automaticTitle: AutomaticTitle;

  constructor(
    private readonly db: DatabaseSync,
    private readonly src: IndexSources,
  ) {
    this.automaticTitle = automaticTitleFor(src.harnesses ?? []);
    const existed = this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'session_index'").get() !== undefined;
    const learnedExisted = this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'learned_context_windows'").get() !== undefined;
    this.db.exec(DDL);
    this.db.exec(FILES_DDL);
    this.db.exec(FILES_OUTSIDE_DDL);
    this.db.exec(ITEM_DIFFS_DDL);
    this.db.exec(ITEM_DIFFS_META_DDL);
    this.db.exec(LEARNED_WINDOWS_DDL);
    this.db.exec('CREATE INDEX IF NOT EXISTS session_files_recent ON session_files (session_key, last_at DESC, path ASC)');
    this.db.exec('CREATE INDEX IF NOT EXISTS session_item_diffs_ord ON session_item_diffs (session_key, ord ASC)');
    // A table from before the listing columns: they are added, and filled from the logs below.
    const have = new Set((this.db.prepare('PRAGMA table_info(session_index)').all() as { name: string }[]).map((c) => c.name));
    const missing = LISTING_COLUMNS.filter((c) => !have.has(c.split(' ')[0]!));
    for (const c of missing) this.db.exec(`ALTER TABLE session_index ADD COLUMN ${c}`);
    // A table from before archiving: no log has a `session.archived` yet (only a daemon with these columns writes one), so every row is folded up to its seq.
    const archiveMissing = ARCHIVE_COLUMNS.filter((c) => !have.has(c.split(' ')[0]!));
    for (const c of archiveMissing) this.db.exec(`ALTER TABLE session_index ADD COLUMN ${c}`);
    if (existed && archiveMissing.length) this.db.exec('UPDATE session_index SET archived_seq = seq');
    for (const c of LAUNCH_COLUMNS) if (!have.has(c.split(' ')[0]!)) this.db.exec(`ALTER TABLE session_index ADD COLUMN ${c}`);
    for (const c of RENAME_COLUMNS) if (!have.has(c.split(' ')[0]!)) this.db.exec(`ALTER TABLE session_index ADD COLUMN ${c}`);
    if (existed && !have.has('self_title')) {
      this.db.exec("UPDATE session_index SET self_title = renamed_title WHERE renamed_by = 'session:' || session_key");
    }
    if (existed && !have.has('title_input_seq')) {
      this.db.exec('UPDATE session_index SET title_input_seq = auto_title_seq WHERE auto_title_seq IS NOT NULL AND first_line IS NOT NULL');
    }
    for (const c of ROLE_COLUMNS) if (!have.has(c.split(' ')[0]!)) this.db.exec(`ALTER TABLE session_index ADD COLUMN ${c}`);
    for (const c of ROUTE_COLUMNS) if (!have.has(c.split(' ')[0]!)) this.db.exec(`ALTER TABLE session_index ADD COLUMN ${c}`);
    for (const c of INFO_COLUMNS) if (!have.has(c.split(' ')[0]!)) this.db.exec(`ALTER TABLE session_index ADD COLUMN ${c}`);
    for (const c of ENDED_COLUMNS) if (!have.has(c.split(' ')[0]!)) this.db.exec(`ALTER TABLE session_index ADD COLUMN ${c}`);
    for (const c of CONTEXT_COLUMNS) if (!have.has(c.split(' ')[0]!)) this.db.exec(`ALTER TABLE session_index ADD COLUMN ${c}`);
    for (const c of FILES_COLUMNS) if (!have.has(c.split(' ')[0]!)) this.db.exec(`ALTER TABLE session_index ADD COLUMN ${c}`);
    const modelConfirmedMissing = MODEL_CONFIRMED_COLUMNS.filter((c) => !have.has(c.split(' ')[0]!));
    for (const c of modelConfirmedMissing) this.db.exec(`ALTER TABLE session_index ADD COLUMN ${c}`);
    if (existed && modelConfirmedMissing.length) {
      this.db.exec(
        `UPDATE session_index
         SET model_confirmed = model_id
         WHERE model_id IS NOT NULL
           AND (model_planned IS NULL
             OR model_planned != model_id
             OR json_extract(origin_json, '$.modelFrom') = 'reported'
             OR json_extract(start_json, '$.modelFrom') = 'reported')`,
      );
    }
    const firstLineMissing = FIRST_LINE_COLUMNS.filter((c) => !have.has(c.split(' ')[0]!));
    for (const c of firstLineMissing) this.db.exec(`ALTER TABLE session_index ADD COLUMN ${c}`);
    if (existed && firstLineMissing.length) {
      this.db.exec(
        "UPDATE session_index SET first_line_seq = seq WHERE first_line IS NOT NULL OR observe_json IS NULL OR COALESCE(json_extract(observe_json, '$.origin'), '') = 'pane'",
      );
    }
    for (const c of OBSERVE_GEN_COLUMNS) if (!have.has(c.split(' ')[0]!)) this.db.exec(`ALTER TABLE session_index ADD COLUMN ${c}`);
    const fileCols = new Set((this.db.prepare('PRAGMA table_info(session_files)').all() as { name: string }[]).map((c) => c.name));
    if (!fileCols.has('outside')) this.db.exec('ALTER TABLE session_files ADD COLUMN outside INTEGER NOT NULL DEFAULT 0');
    // The listing's order (`page`), without a scan and sort of the whole table.
    this.db.exec('CREATE INDEX IF NOT EXISTS session_index_listing ON session_index (last_at DESC, session_key ASC)');
    // Who holds a role (`roleHolders`, SI-12): a role address is resolved on every delivery to it.
    this.db.exec('CREATE INDEX IF NOT EXISTS session_index_role ON session_index (role) WHERE role IS NOT NULL');
    // Connection-local TEMP revision counter so raw SQL writes outside `SessionIndex` (e.g. tests or recovery)
    // automatically invalidate the in-memory row cache with zero schema or disk impact.
    this.db.exec(`
      CREATE TEMP TABLE IF NOT EXISTS _aio_session_index_rev (id INTEGER PRIMARY KEY, rev INTEGER NOT NULL);
      INSERT OR IGNORE INTO _aio_session_index_rev (id, rev) VALUES (1, 0);
      CREATE TEMP TRIGGER IF NOT EXISTS _aio_session_index_rev_ins AFTER INSERT ON session_index BEGIN UPDATE _aio_session_index_rev SET rev = rev + 1 WHERE id = 1; END;
      CREATE TEMP TRIGGER IF NOT EXISTS _aio_session_index_rev_upd AFTER UPDATE ON session_index BEGIN UPDATE _aio_session_index_rev SET rev = rev + 1 WHERE id = 1; END;
      CREATE TEMP TRIGGER IF NOT EXISTS _aio_session_index_rev_del AFTER DELETE ON session_index BEGIN UPDATE _aio_session_index_rev SET rev = rev + 1 WHERE id = 1; END;
    `);
    const INDEX_ROW_COLUMNS =
      'session_key, natives_json, seq, placed, cwd, observe_json, observe_native, pane_json, model_id, model_harness, agent, machine, kind, title, first_line, native_title, auto_title_seq, created_at, last_at, archived_at, ended_at, renamed_title, renamed_seq, renamed_by, self_title, role, role_by, last_route, launch_json, origin_json, start_json, perm_mode, counts_json, context_json';
    this.q = {
      get: this.db.prepare('SELECT * FROM session_index WHERE session_key = ?'),
      getRow: this.db.prepare(`SELECT ${INDEX_ROW_COLUMNS} FROM session_index WHERE session_key = ?`),
      getAllRows: this.db.prepare(`SELECT ${INDEX_ROW_COLUMNS} FROM session_index`),
      getRev: this.db.prepare('SELECT rev FROM temp._aio_session_index_rev WHERE id = 1'),
      // Every durable event: the row exists and its seq moves on (so does how far archiving, routes, info, end, context, extended counts, and files are folded: `foldOne` folds them too).
      touch: this.db.prepare(
        'INSERT INTO session_index (session_key, seq, archived_seq, route_seq, info_seq, ended_seq, context_seq, counts_ext_seq, files_seq, files_outside_seq, first_line_seq) VALUES (?1, ?2, ?2, ?2, ?2, ?2, ?2, ?2, ?2, ?2, ?2) ON CONFLICT(session_key) DO UPDATE SET seq = MAX(seq, excluded.seq), archived_seq = MAX(COALESCE(archived_seq, 0), excluded.seq), route_seq = MAX(COALESCE(route_seq, 0), excluded.seq), info_seq = MAX(COALESCE(info_seq, 0), excluded.seq), ended_seq = MAX(COALESCE(ended_seq, 0), excluded.seq), context_seq = MAX(COALESCE(context_seq, 0), excluded.seq), counts_ext_seq = MAX(COALESCE(counts_ext_seq, 0), excluded.seq), files_seq = MAX(COALESCE(files_seq, 0), excluded.seq), files_outside_seq = MAX(COALESCE(files_outside_seq, 0), excluded.seq), first_line_seq = CASE WHEN session_index.first_line IS NULL THEN MAX(COALESCE(session_index.first_line_seq, 0), excluded.seq) ELSE NULL END',
      ),
      ensure: this.db.prepare('INSERT OR IGNORE INTO session_index (session_key) VALUES (?)'),
      all: this.db.prepare('SELECT session_key, seq, dirty, listed_seq, archived_seq, route_seq, info_seq, ended_seq, context_seq, counts_ext_seq, files_seq, files_outside_seq, first_line_seq, observe_json, model_planned, first_line, agent FROM session_index'),
      dirty: this.db.prepare('INSERT INTO session_index (session_key, dirty) VALUES (?, 1) ON CONFLICT(session_key) DO UPDATE SET dirty = 1'),
      drop: this.db.prepare('DELETE FROM session_index WHERE session_key = ?'),
      // Every durable event's time: the first is when the session began, the latest when it last changed.
      times: this.db.prepare(
        'UPDATE session_index SET created_at = CASE WHEN ?1 IS NULL THEN created_at ELSE MIN(COALESCE(created_at, ?1), ?1) END, last_at = CASE WHEN ?1 IS NULL THEN last_at ELSE MAX(COALESCE(last_at, ?1), ?1) END, listed_seq = MAX(COALESCE(listed_seq, 0), ?3) WHERE session_key = ?2',
      ),
      page: this.db.prepare(
        'SELECT session_key FROM session_index WHERE last_at IS NOT NULL AND (?1 IS NULL OR last_at < ?1 OR (last_at = ?1 AND session_key > ?2)) ORDER BY last_at DESC, session_key ASC LIMIT ?3',
      ),
      natives: this.db.prepare('SELECT session_key, machine, natives_json, observe_native, bound_json FROM session_index WHERE natives_json IS NOT NULL OR observe_native IS NOT NULL OR bound_json IS NOT NULL'),
      archived: this.db.prepare('UPDATE session_index SET archived_seq = MAX(COALESCE(archived_seq, 0), ?1) WHERE session_key = ?2'),
      archivedAt: this.db.prepare('SELECT archived_at FROM session_index WHERE session_key = ?'),
      roleHolders: this.db.prepare('SELECT session_key, last_at, ended_at, archived_at FROM session_index WHERE role = ?'),
      routed: this.db.prepare('UPDATE session_index SET route_seq = MAX(COALESCE(route_seq, 0), ?1) WHERE session_key = ?2'),
      infoed: this.db.prepare('UPDATE session_index SET info_seq = MAX(COALESCE(info_seq, 0), ?1) WHERE session_key = ?2'),
      ended: this.db.prepare('UPDATE session_index SET ended_seq = MAX(COALESCE(ended_seq, 0), ?1) WHERE session_key = ?2'),
      contexted: this.db.prepare('UPDATE session_index SET context_seq = MAX(COALESCE(context_seq, 0), ?1) WHERE session_key = ?2'),
      countsExted: this.db.prepare('UPDATE session_index SET counts_ext_seq = MAX(COALESCE(counts_ext_seq, 0), ?1) WHERE session_key = ?2'),
      filesSeq: this.db.prepare('UPDATE session_index SET files_seq = MAX(COALESCE(files_seq, 0), ?1) WHERE session_key = ?2'),
      filesOutsideSeq: this.db.prepare('UPDATE session_index SET files_outside_seq = MAX(COALESCE(files_outside_seq, 0), ?1) WHERE session_key = ?2'),
      firstLineSeq: this.db.prepare('UPDATE session_index SET first_line_seq = MAX(COALESCE(first_line_seq, 0), ?1) WHERE session_key = ?2'),
      observedKeys: this.db.prepare(
        "SELECT session_key FROM session_index WHERE observe_json IS NOT NULL AND COALESCE(json_extract(observe_json, '$.origin'), '') != 'pane' AND agent IS NULL",
      ),
      paneKeys: this.db.prepare(
        "SELECT session_key FROM session_index WHERE (pane_json IS NOT NULL OR json_extract(observe_json, '$.origin') = 'pane') AND archived_at IS NULL",
      ),
      unarchivedKeys: this.db.prepare('SELECT session_key FROM session_index WHERE archived_at IS NULL'),
      drivenCandidateKeys: this.db.prepare(
        'SELECT session_key FROM session_index WHERE agent IS NOT NULL OR pane_json IS NOT NULL OR observe_json IS NOT NULL',
      ),
      upsertFileChange: this.db.prepare(
        `INSERT INTO session_files (session_key, path, changed, added, removed, read, last_at, last_item_id, outside)
         VALUES (?1, ?2, 1, MIN(9007199254740991, MAX(0, ?3)), MIN(9007199254740991, MAX(0, ?4)), 0, ?5, ?6, ?7)
         ON CONFLICT(session_key, path) DO UPDATE SET
           changed = 1,
           added = MIN(9007199254740991, MAX(0, added + ?3)),
           removed = MIN(9007199254740991, MAX(0, removed + ?4)),
           last_at = MAX(last_at, ?5),
           last_item_id = CASE WHEN ?6 IS NOT NULL AND ?5 >= last_at THEN ?6 ELSE last_item_id END,
           outside = CASE WHEN outside = 0 OR ?7 = 0 THEN 0 ELSE 1 END`,
      ),
      upsertFileRead: this.db.prepare(
        `INSERT INTO session_files (session_key, path, changed, added, removed, read, last_at, last_item_id, outside)
         VALUES (?1, ?2, 0, 0, 0, 1, ?3, ?4, ?5)
         ON CONFLICT(session_key, path) DO UPDATE SET
           read = 1,
           last_at = MAX(last_at, ?3),
           last_item_id = CASE WHEN ?4 IS NOT NULL AND ?3 >= last_at THEN ?4 ELSE last_item_id END,
           outside = CASE WHEN outside = 0 OR ?5 = 0 THEN 0 ELSE 1 END`,
      ),
      addOutside: this.db.prepare('INSERT OR IGNORE INTO session_files_outside (session_key, path_hash) VALUES (?1, ?2)'),
      listFiles: this.db.prepare('SELECT path, changed, added, removed, read, last_at, last_item_id, outside FROM session_files WHERE session_key = ?1 ORDER BY last_at DESC, path ASC LIMIT ?2'),
      listInsideFiles: this.db.prepare('SELECT path, changed, added, removed, read, last_at, last_item_id, outside FROM session_files WHERE session_key = ?1 AND outside = 0 ORDER BY last_at DESC, path ASC LIMIT ?2'),
      listAllFiles: this.db.prepare('SELECT path, changed, added, removed, read, last_at, last_item_id, outside FROM session_files WHERE session_key = ?1 ORDER BY last_at DESC, path ASC'),
      countStoredOutside: this.db.prepare('SELECT COUNT(*) AS n FROM session_files WHERE session_key = ?1 AND outside = 1'),
      countOutside: this.db.prepare('SELECT COUNT(*) AS n FROM session_files_outside WHERE session_key = ?1'),
      listOutsideHashes: this.db.prepare('SELECT path_hash FROM session_files_outside WHERE session_key = ?1'),
      delOutsideHash: this.db.prepare('DELETE FROM session_files_outside WHERE session_key = ?1 AND path_hash = ?2'),
      markLegacyOutsideFiles: this.db.prepare("UPDATE session_files SET outside = 1 WHERE session_key = ?1 AND (path LIKE '~/%' OR path = '~' OR path LIKE '/%' OR path = '..' OR path LIKE '../%')"),
      dropFiles: this.db.prepare('DELETE FROM session_files WHERE session_key = ?1'),
      dropOutside: this.db.prepare('DELETE FROM session_files_outside WHERE session_key = ?1'),
      putItemDiff: this.db.prepare(
        `INSERT INTO session_item_diffs (session_key, item_id, turn_id, ts, bytes, ord, json)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)
         ON CONFLICT(session_key, item_id) DO UPDATE SET
           turn_id = excluded.turn_id,
           ts = excluded.ts,
           bytes = excluded.bytes,
           ord = excluded.ord,
           json = excluded.json`,
      ),
      getItemDiff: this.db.prepare('SELECT json FROM session_item_diffs WHERE session_key = ?1 AND item_id = ?2'),
      listItemDiffs: this.db.prepare('SELECT json FROM session_item_diffs WHERE session_key = ?1 ORDER BY ord ASC'),
      listItemDiffsTurn: this.db.prepare('SELECT json FROM session_item_diffs WHERE session_key = ?1 AND turn_id = ?2 ORDER BY ord ASC'),
      itemDiffsStats: this.db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(bytes), 0) AS total FROM session_item_diffs WHERE session_key = ?1'),
      oldestItemDiff: this.db.prepare('SELECT item_id FROM session_item_diffs WHERE session_key = ?1 ORDER BY ord ASC LIMIT 1'),
      delItemDiff: this.db.prepare('DELETE FROM session_item_diffs WHERE session_key = ?1 AND item_id = ?2'),
      bumpItemDiffOrd: this.db.prepare(
        `INSERT INTO session_item_diffs_meta (session_key, next_ord, evicted) VALUES (?1, 1, 0)
         ON CONFLICT(session_key) DO UPDATE SET next_ord = next_ord + 1
         RETURNING next_ord`,
      ),
      getItemDiffMeta: this.db.prepare('SELECT evicted FROM session_item_diffs_meta WHERE session_key = ?1'),
      markItemDiffEvicted: this.db.prepare(
        `INSERT INTO session_item_diffs_meta (session_key, next_ord, evicted) VALUES (?1, 0, 1)
         ON CONFLICT(session_key) DO UPDATE SET evicted = 1`,
      ),
      upsertLearnedWindow: this.db.prepare(
        `INSERT INTO learned_context_windows (machine, kind, model_id, context_window, reported_at, harness_version)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)
         ON CONFLICT(machine, kind, model_id) DO UPDATE SET
           context_window = excluded.context_window,
           reported_at = excluded.reported_at,
           harness_version = CASE
             WHEN excluded.reported_at > learned_context_windows.reported_at THEN excluded.harness_version
             ELSE COALESCE(excluded.harness_version, learned_context_windows.harness_version)
           END
         WHERE excluded.reported_at >= learned_context_windows.reported_at`,
      ),
      getLearnedWindow: this.db.prepare(
        'SELECT machine, kind, model_id, context_window, reported_at, harness_version FROM learned_context_windows WHERE machine = ?1 AND kind = ?2 AND model_id = ?3',
      ),
      listLearnedWindows: this.db.prepare(
        'SELECT machine, kind, model_id, context_window, reported_at, harness_version FROM learned_context_windows ORDER BY machine ASC, kind ASC, model_id ASC',
      ),
      contextRows: this.db.prepare(
        'SELECT machine, kind, model_id, model_confirmed, start_json, origin_json, context_json, last_at FROM session_index WHERE context_json IS NOT NULL',
      ),
    };
    // One transaction (a first build folds every event of every log); inside one already open, part of it.
    const own = !this.db.isTransaction;
    if (own) this.db.exec('BEGIN IMMEDIATE');
    try {
      this.build(!existed);
      if (!existed || !learnedExisted) this.seedLearnedContextWindows();
      if (own) this.db.exec('COMMIT');
    } catch (e) {
      if (own && this.db.isTransaction) this.db.exec('ROLLBACK');
      throw e;
    }
  }

  /**
   * Fill the index from the logs and tables: every session when the table is new; else a missing
   * or dirty row (built), and a row behind its head (caught up from its seq). One read of each log at most.
   */
  private build(fresh: boolean): void {
    const have = new Map(
      (this.q.all.all() as { session_key: string; seq: number; dirty: number; listed_seq: number | null; archived_seq: number | null; route_seq: number | null; info_seq: number | null; ended_seq: number | null; context_seq: number | null; counts_ext_seq: number | null; files_seq: number | null; files_outside_seq: number | null; first_line_seq: number | null; observe_json: string | null; model_planned: string | null; first_line: string | null; agent: string | null }[]).map((r) => [r.session_key, r]),
    );
    const heads = this.src.heads();
    restoreEach(
      heads,
      ([key, head]) => {
        const row = have.get(key);
        const observedRow = row !== undefined && !planSetsModel(parse<ObserveDeclaration>(row.observe_json));
        const staleObservedModel = row !== undefined && row.model_planned !== null && observedRow;
        // Each session in its own savepoint: one that fails is left as it was, marked dirty.
        this.db.exec('SAVEPOINT session_index_row');
        try {
          if (row !== undefined && !fresh) {
            if (row.dirty || staleObservedModel) this.rebuild(key, staleObservedModel);
            else {
              // The listing columns of a row from before them (or one an older daemon moved on): from where they stopped, up to where the row is.
              const listed = row.listed_seq ?? 0;
              if (listed < row.seq) for (const e of this.src.read(key, listed)) if (e.seq <= row.seq && e.durability !== 'ephemeral') this.foldListing(e);
              // Whether it is archived, the same way (`archived_seq`): what an older daemon moved the row past.
              const archivedTo = row.archived_seq ?? 0;
              if (archivedTo < row.seq) for (const e of this.src.read(key, archivedTo)) if (e.seq <= row.seq && e.durability !== 'ephemeral') this.foldArchive(e, true);
              // Latest reply route (`route_seq`): for older tables before `last_route` existed.
              const routeTo = row.route_seq ?? 0;
              if (routeTo < row.seq) for (const e of this.src.read(key, routeTo)) if (e.seq <= row.seq && e.durability !== 'ephemeral') this.foldRoute(e, true);
              // Session info (`info_seq`): counts and `session.started` for older tables.
              const infoTo = row.info_seq ?? 0;
              if (infoTo < row.seq) {
                for (const e of this.src.read(key, infoTo)) if (e.seq <= row.seq && e.durability !== 'ephemeral') this.foldInfo(e, true);
              }
              // Ended state (`ended_seq`): `notice { code: 'session_ended' }` / `session.bound` for older tables.
              const endedTo = row.ended_seq ?? 0;
              if (endedTo < row.seq) {
                for (const e of this.src.read(key, endedTo)) if (e.seq <= row.seq && e.durability !== 'ephemeral') this.foldEnded(e, true);
              }
              // Context fullness (`context_seq`): latest `usage.context` for older tables.
              const contextTo = row.context_seq ?? 0;
              if (contextTo < row.seq) {
                for (const e of this.src.read(key, contextTo)) if (e.seq <= row.seq && e.durability !== 'ephemeral') this.foldContext(e, true);
              }
              // Extended counters (`counts_ext_seq`): `compactions` and `outputTokens` backfilled without double-counting the original five counters.
              const countsExtTo = row.counts_ext_seq ?? 0;
              if (countsExtTo < row.seq) {
                for (const e of this.src.read(key, countsExtTo)) if (e.seq <= row.seq && e.durability !== 'ephemeral') this.foldCountsExt(e, true);
              }
              // File activity (`files_seq`, `files_outside_seq`): replay with historical cwd so upgrades
              // across cwd changes and from pre-outside-path databases match live folding (SI-4, PL-6).
              const filesTo = row.files_seq ?? 0;
              const filesOutsideTo = row.files_outside_seq ?? 0;
              if (filesOutsideTo < row.seq) {
                const retained = this.src.read(key, 0).filter((e) => e.seq <= row.seq && e.durability !== 'ephemeral');
                const trimmed = row.seq > 0 && (retained.length === 0 || retained[0]!.seq > 1);
                if (!trimmed) {
                  this.q.dropFiles.run(key);
                  this.q.dropOutside.run(key);
                  this.update(key, { files_turn_json: null, files_truncated: 0 });
                  let histCwd: string | undefined = this.src.tables(key).cwd;
                  for (const e of retained) {
                    const nextCwd = cwdOfEvent(e);
                    if (nextCwd !== undefined) histCwd = nextCwd;
                    this.foldFiles(e, true, histCwd);
                  }
                } else {
                  this.q.markLegacyOutsideFiles.run(key);
                  const legacyHashes = new Set((this.q.listOutsideHashes.all(key) as Array<{ path_hash: string }>).map((r) => r.path_hash));
                  const recoveredHashes = new Set<string>();
                  const recoveryTurnAccs = new Map<string, TurnFileAcc>();
                  const curRow = this.raw(key);
                  let histCwd: string | undefined =
                    (typeof curRow?.cwd === 'string' && curRow.cwd ? curRow.cwd : undefined) ?? this.src.tables(key).cwd;
                  for (const e of retained) {
                    const nextCwd = cwdOfEvent(e);
                    if (nextCwd !== undefined) histCwd = nextCwd;
                    if (e.seq <= filesTo) {
                      if (legacyHashes.size > 0 && e.seq > filesOutsideTo) {
                        this.foldFiles(e, false, histCwd, legacyHashes, recoveredHashes, recoveryTurnAccs);
                      }
                    } else {
                      this.foldFiles(e, true, histCwd);
                    }
                  }
                  for (const h of recoveredHashes) this.q.delOutsideHash.run(key, h);
                }
                this.q.filesSeq.run(row.seq, key);
                this.q.filesOutsideSeq.run(row.seq, key);
              } else if (filesTo < row.seq) {
                let histCwd: string | undefined = this.src.tables(key).cwd;
                for (const e of this.src.read(key, 0)) {
                  if (e.seq > row.seq) break;
                  if (e.durability === 'ephemeral') continue;
                  const nextCwd = cwdOfEvent(e);
                  if (nextCwd !== undefined) histCwd = nextCwd;
                  if (e.seq > filesTo) this.foldFiles(e, true, histCwd);
                }
                this.q.filesOutsideSeq.run(row.seq, key);
              }
              // Backfill `first_line` for observed rows folded before `user_message` items populated it,
              // bounded by `first_line_seq` and run before tail catch-up so `(row.seq, head]` is never read twice.
              const firstLineTo = row.first_line_seq ?? 0;
              if (observedRow && row.first_line == null && firstLineTo < row.seq) {
                let foundLine: string | undefined;
                for (const e of this.src.read(key, firstLineTo)) {
                  if (e.seq > row.seq) break;
                  if (e.durability === 'ephemeral') continue;
                  const line = promptFirstLine(e);
                  if (line !== undefined) {
                    foundLine = line;
                    this.update(key, { first_line: line, first_line_seq: null });
                    break;
                  }
                }
                if (foundLine === undefined) this.q.firstLineSeq.run(row.seq, key);
              }
              if (head > row.seq) for (const e of this.src.read(key, row.seq)) this.fold(e);
            }
          } else this.buildRow(key);
          this.db.exec('RELEASE session_index_row');
        } catch (e) {
          this.db.exec('ROLLBACK TO session_index_row');
          this.db.exec('RELEASE session_index_row');
          this.q.dirty.run(key);
          throw e;
        }
      },
      {
        kind: 'session_index',
        keyOf: ([key]) => key,
        sessionKeyOf: ([key]) => key,
        onFailure: (f) => {
          this.src.warn?.(f.key, f.reason);
          this.src.onRestoreFailure?.(f);
        },
      },
    );
    // Sessions whose log was trimmed away completely (`!heads.has(key)`): still heal stale observed
    // planned models and mark legacy `~/…` / `/…` `session_files` rows as `outside = 1`.
    if (!fresh) {
      restoreEach(
        have,
        ([key, row]) => {
          if (heads.has(key)) return;
          if ((row.files_outside_seq ?? 0) < row.seq || row.files_outside_seq == null) {
            this.q.markLegacyOutsideFiles.run(key);
            this.q.filesOutsideSeq.run(row.seq, key);
          }
          if (row.model_planned === null || planSetsModel(parse<ObserveDeclaration>(row.observe_json))) return;
          const old = this.raw(key);
          if (!old) return;
          const sets: Record<string, string | number | null> = { model_planned: null };
          if (old.model_id === old.model_planned) {
            sets.model_id = null;
            sets.model_harness = null;
          }
          this.update(key, sets);
        },
        {
          kind: 'session_index',
          keyOf: ([key]) => key,
          sessionKeyOf: ([key]) => key,
          onFailure: (f) => {
            this.src.warn?.(f.key, f.reason);
            this.src.onRestoreFailure?.(f);
          },
        },
      );
    }
    // A session the tables know without a log (prepared, never opened): its row, not placed yet.
    restoreEach(
      this.src.tableSessions().filter((key) => !heads.has(key) && !have.has(key)),
      (key) => {
        this.fill(key, false);
      },
      {
        kind: 'session_index',
        keyOf: (key) => key,
        sessionKeyOf: (key) => key,
        onFailure: (f) => {
          this.src.warn?.(f.key, f.reason);
          this.src.onRestoreFailure?.(f);
        },
      },
    );
  }

  /**
   * A row from its log: a session that has run (a `session.placed` in it or not) is past its first
   * open; one with only topic bookkeeping (a new topic's key before its lane opened) is not.
   */
  private buildRow(key: string, skipFiles = false): void {
    let ran = false;
    const events = this.src.read(key, 0);
    for (const e of events) {
      if (skipFiles) {
        if (e.durability !== 'ephemeral') this.foldOne(e, true);
      } else {
        this.fold(e);
      }
      if (e.body.t !== 'topic.changed' && e.body.t !== 'session.titled' && e.body.t !== 'session.role' && e.body.t !== 'session.started') ran = true;
    }
    this.fill(key, ran);
  }

  /** A row a fold failed on (or a stale observed row being healed), built again from its log; what the log no longer has (trimmed) is kept from the old row. */
  private rebuild(key: string, dropPlannedModel = false): void {
    const old = this.raw(key)!;
    const retained = this.src.read(key, 0).filter((e) => e.durability !== 'ephemeral');
    const trimmed = retained.length === 0 || retained[0]!.seq > 1;
    this.q.drop.run(key);
    this.invalidateRow(key);
    if (!trimmed) {
      this.q.dropFiles.run(key);
      this.q.dropOutside.run(key);
      this.buildRow(key, false);
    } else {
      // The placement and first question can both precede the retained suffix. Never reinterpret
      // a later transcript as a new session's first question during recovery.
      if (typeof old.auto_title_seq === 'number') {
        this.q.touch.run(key, 0);
        this.update(key, {
          auto_title_seq: old.auto_title_seq, title_input_seq: old.title_input_seq ?? null,
          first_line: old.first_line ?? null, native_title: old.native_title ?? null,
          agent: old.agent ?? null, queued_titles_json: old.queued_titles_json ?? null,
          // A report in the retained suffix may have been ignored under an earlier rename or role.
          renamed_title: old.renamed_title ?? null, renamed_seq: old.renamed_seq ?? null, renamed_by: old.renamed_by ?? null,
          role: old.role ?? null, role_by: old.role_by ?? null,
        });
      } else if (old.first_line || old.queued_titles_json) {
        // A plain conversation can also have a first line or an unconsumed draft before
        // the retained suffix. Restore those without seeding native title eligibility.
        this.q.touch.run(key, 0);
        this.update(key, { first_line: old.first_line ?? null, queued_titles_json: old.queued_titles_json ?? null, agent: old.agent ?? null });
      }
      this.buildRow(key, true);
    }
    const now = this.raw(key)!;
    const sets: Record<string, string | number | null> = {};
    for (const group of KEPT_GROUPS) {
      if (dropPlannedModel && group[0] === 'model_id') {
        // An observed row healed from a poisoned `model_planned`: only keep a trimmed-away
        // report (`model_id !== model_planned`), never the plan itself.
        if (now.model_id === null && old.model_id !== null && old.model_id !== undefined && old.model_id !== old.model_planned) {
          sets.model_id = old.model_id;
          sets.model_harness = old.model_harness ?? null;
        }
        continue;
      }
      if (group.every((c) => now[c] === null) && group.some((c) => old[c] !== null)) for (const c of group) sets[c] = old[c] ?? null;
    }
    const natives = { ...(parse<Record<string, string>>(old.natives_json) ?? {}), ...(parse<Record<string, string>>(now.natives_json) ?? {}) };
    if (Object.keys(natives).length) sets.natives_json = JSON.stringify(natives);
    // Every native id it was bound to: the old row's and the log's.
    const bound = [...new Set([...(parse<string[]>(old.bound_json) ?? []), ...(parse<string[]>(now.bound_json) ?? [])])];
    if (bound.length) sets.bound_json = JSON.stringify(bound);
    if (old.placed === 1) sets.placed = 1;
    // Archived: the old row's when the log it still has says nothing of it (its `session.archived` trimmed away, no input since).
    if (typeof old.archived_at === 'number' && now.archived_at === null && !retained.some((e) => archiveChange(e) !== undefined)) sets.archived_at = old.archived_at;
    // Ended: the old row's when the log it still has holds neither `session_ended` nor a later `session.bound`.
    if (typeof old.ended_at === 'number' && now.ended_at === null && !retained.some((e) => e.body.t === 'session.bound' || (e.body.t === 'notice' && e.body.code === 'session_ended'))) sets.ended_at = old.ended_at;
    // A trimmed conversation rename and a trimmed self-name survive independently, unless cleared.
    if (typeof old.renamed_title === 'string' && now.renamed_title === null && !retained.some((e) => e.body.t === 'session.titled' && e.visibility !== 'internal')) {
      sets.renamed_title = old.renamed_title;
      if (typeof old.renamed_seq === 'number') sets.renamed_seq = old.renamed_seq;
      if (typeof old.renamed_by === 'string') sets.renamed_by = old.renamed_by;
    }
    if (typeof old.self_title === 'string' && now.self_title === null && !retained.some((e) => e.body.t === 'session.titled' && e.body.by === `session:${key}`)) {
      sets.self_title = old.self_title;
    }
    // Role (SI-11): the old row's when the log it still has holds no `session.role` (it was trimmed away).
    if (typeof old.role === 'string' && now.role === null && !retained.some((e) => e.body.t === 'session.role')) {
      sets.role = old.role;
      if (typeof old.role_by === 'string') sets.role_by = old.role_by;
    }
    // Original launch & cumulative counts (SI-3): when the log was trimmed before seq 1, never let the retained
    // suffix overwrite an earlier `origin_json` or undercount `counts_json`.
    if (trimmed) {
      if (typeof old.origin_json === 'string') sets.origin_json = old.origin_json;
      if (typeof old.files_turn_json === 'string') sets.files_turn_json = old.files_turn_json;
      if (old.files_truncated === 1) sets.files_truncated = 1;
      const oldCounts = parse<SessionCounts>(old.counts_json);
      if (oldCounts) {
        const oldSeq = typeof old.seq === 'number' ? old.seq : 0;
        const merged: SessionCounts = { ...oldCounts };
        let cum = typeof old.output_cum === 'number' ? old.output_cum : 0;
        let lastCmp = typeof old.last_compaction_id === 'string' ? old.last_compaction_id : undefined;
        for (const e of retained) {
          if (e.seq <= oldSeq) continue;
          const b = e.body;
          if (b.t === 'input.admitted' && !b.edited && b.disposition !== 'observe_only') merged.messages++;
          else if (b.t === 'turn.started') merged.turns++;
          else if (b.t === 'item.completed') {
            merged.steps++;
            if (b.item.type === 'subagent') merged.subagents++;
          } else if (b.t === 'session.compacted' && b.status === 'completed') {
            if (!b.compactionId || b.compactionId !== lastCmp) {
              merged.compactions = (merged.compactions ?? 0) + 1;
              if (b.compactionId) lastCmp = b.compactionId;
            }
          } else if (b.t === 'request.opened') merged.requests++;
          else if (b.t === 'session.bound') cum = 0;
          else if (b.t === 'usage') cum = applyOutputTokens(merged, b.usage, cum).nextCum;
        }
        sets.counts_json = JSON.stringify(merged);
        sets.output_cum = cum;
        if (lastCmp !== undefined) sets.last_compaction_id = lastCmp;
      }
    }
    // When it began: the earlier of the two (a trimmed log's first event is later than the session's).
    if (typeof old.created_at === 'number' && (typeof now.created_at !== 'number' || old.created_at < now.created_at)) sets.created_at = old.created_at;
    if (typeof old.last_at === 'number' && (typeof now.last_at !== 'number' || old.last_at > now.last_at)) sets.last_at = old.last_at;
    this.update(key, sets);
    if (trimmed) {
      this.q.markLegacyOutsideFiles.run(key);
      const oldSeq = typeof old.files_seq === 'number' ? old.files_seq : typeof old.seq === 'number' ? old.seq : 0;
      const oldOutsideSeq = typeof old.files_outside_seq === 'number' ? old.files_outside_seq : 0;
      const legacyHashes =
        oldOutsideSeq < oldSeq
          ? new Set((this.q.listOutsideHashes.all(key) as Array<{ path_hash: string }>).map((r) => r.path_hash))
          : new Set<string>();
      const recoveredHashes = new Set<string>();
      const recoveryTurnAccs = new Map<string, TurnFileAcc>();
      let histCwd: string | undefined =
        (typeof old.cwd === 'string' && old.cwd ? old.cwd : undefined) ?? this.src.tables(key).cwd;
      for (const e of retained) {
        const nextCwd = cwdOfEvent(e);
        if (nextCwd !== undefined) histCwd = nextCwd;
        if (e.seq <= oldSeq) {
          if (legacyHashes.size > 0 && e.seq > oldOutsideSeq) {
            this.foldFiles(e, false, histCwd, legacyHashes, recoveredHashes, recoveryTurnAccs);
          }
        } else {
          this.foldFiles(e, true, histCwd);
        }
      }
      for (const h of recoveredHashes) this.q.delOutsideHash.run(key, h);
      const finalSeq = typeof now.seq === 'number' ? now.seq : oldSeq;
      this.q.filesSeq.run(finalSeq, key);
      this.q.filesOutsideSeq.run(finalSeq, key);
    }
  }

  /** What the tables say, where the log said nothing. */
  private fill(key: string, ran: boolean): void {
    const t = this.src.tables(key);
    this.q.ensure.run(key);
    this.invalidateRow(key);
    const row = this.get(key)!;
    const sets: Record<string, string | number> = {};
    if (row.cwd === undefined && t.cwd !== undefined) sets.cwd = t.cwd;
    if (ran) sets.placed = 1;
    this.update(key, sets);
  }

  /**
   * One durable event, as appended (`Hub.onAppend`) or read back at a build. A fold that fails
   * marks the row dirty (built again from its log at the next open: a later event moving its seq
   * past this one must not hide it) and throws.
   */
  fold(e: SessionEvent): void {
    if (e.durability === 'ephemeral') return;
    this.checkExternalRev();
    try {
      this.foldOne(e);
      this.invalidateRow(e.sessionKey);
    } catch (err) {
      try {
        this.q.dirty.run(e.sessionKey);
      } catch {
        // the database itself fails: the next open finds the row behind or missing, or this event's transaction rolled back
      }
      this.invalidateRow(e.sessionKey);
      throw err;
    }
  }

  private foldOne(e: SessionEvent, skipFiles = false): void {
    const key = e.sessionKey;
    this.q.touch.run(key, e.seq);
    this.invalidateRow(key);
    this.foldListing(e);
    this.foldArchive(e, false);
    this.foldRoute(e, false);
    this.foldInfo(e, false);
    this.foldEnded(e, false);
    this.foldContext(e, false);
    this.foldCountsExt(e, false);
    const b = e.body;
    switch (b.t) {
      case 'session.placed':
        this.update(key, { placed: 1, ...(b.cwd !== undefined ? { cwd: b.cwd } : {}) });
        break;
      case 'session.role':
        this.update(key, { role: b.role, role_by: b.role !== null ? b.by : null });
        break;
      case 'session.titled':
        if (b.by === `session:${key}`) this.update(key, { self_title: b.title });
        // An internal self-name changes agents.list only. Replay must make the same decision
        // even when the original topic, supplied title or person's rename has been trimmed.
        if (e.visibility === 'internal') break;
        this.update(key, { renamed_title: b.title, renamed_seq: b.title !== null ? e.seq : null, renamed_by: b.title !== null ? (b.by ?? null) : null });
        this.advanceTitle(key, e.seq);
        break;
      case 'session.bound': {
        const row = this.raw(key);
        const pending = b.nativeId.startsWith('pending:');
        const sets: Record<string, string | number | null> = {};
        if (!pending) {
          const natives = parse<Record<string, string>>(row?.natives_json) ?? {};
          natives[e.harness] = b.nativeId;
          sets.natives_json = JSON.stringify(natives);
        }
        // What the binding that holds the session declares (decision 68): a later binding without a terminal clears what an earlier one declared.
        const prior = typeof row?.observe_json === 'string' ? parse<ObserveDeclaration>(row.observe_json) : undefined;
        const held = nextBoundDeclaration(prior ? { observe: prior, ...(typeof row?.observe_gen === 'number' ? { generation: row.observe_gen } : {}) } : undefined, e.generation, b.observe);
        if (prior !== undefined && held === undefined) {
          sets.observe_json = null;
          sets.observe_native = null;
          sets.pane_json = null;
          sets.observe_gen = null;
        }
        if (b.observe) {
          sets.observe_json = JSON.stringify(b.observe);
          sets.observe_gen = e.generation;
          if (!pending) sets.observe_native = b.nativeId;
          sets.pane_json = b.observe.pane ? JSON.stringify(b.observe.pane) : null;
          const cwd = (b.observe as { cwd?: unknown }).cwd;
          if (typeof cwd === 'string' && cwd) sets.cwd = cwd;
          if (!planSetsModel(b.observe) && row?.model_planned !== null && row?.model_planned !== undefined) {
            sets.model_planned = null;
            if (row.model_id === row.model_planned) {
              sets.model_id = null;
              sets.model_harness = null;
            }
          }
        }
        if (Object.keys(sets).length) this.update(key, sets);
        break;
      }
      // What the harness reports running: the latest report wins (and confirms the wire model id).
      case 'session.ready':
        if (b.nativeTitle && b.nativeId && !b.nativeId.startsWith('pending:')) {
          const r = this.raw(key);
          const bound = parse<ObserveDeclaration>(r?.observe_json);
          if (r && typeof r.auto_title_seq === 'number' && e.seq > r.auto_title_seq && e.seq === r.seq &&
              typeof r.title_input_seq === 'number' && e.seq > r.title_input_seq && !r.native_title && !r.renamed_title && !r.title &&
              !r.last_route && !r.role && r.ended_at == null && r.observe_gen === e.generation && r.observe_native === b.nativeId &&
              parse<Record<string, string>>(r.natives_json)?.[e.harness] === b.nativeId &&
              bound?.labelId === b.nativeTitle.labelId && bound.pane?.mux === 'herdr' && launchedHere(bound) && !bound.starting) {
            const title = this.automaticTitle(b.nativeTitle.title, typeof r.agent === 'string' ? r.agent : undefined, true);
            if (title) {
              this.update(key, { native_title: title });
              this.advanceTitle(key, e.seq);
            }
          }
        }
        if (b.model) this.update(key, { model_id: b.model, model_harness: e.harness, model_confirmed: b.model });
        break;
      case 'model.fallback':
        this.update(key, { model_id: b.to, model_harness: e.harness, model_confirmed: b.to });
        break;
      case 'permission.mode':
        if (b.model) this.update(key, { model_id: b.model, model_harness: e.harness, model_confirmed: b.model });
        break;
      // What the latest launch got from the owner's launch material (PL-12): names and a rev, never the text.
      case 'launch.material':
        this.update(key, {
          launch_json: JSON.stringify({
            state: b.state,
            ...(b.rev !== undefined ? { rev: b.rev } : {}),
            ...(b.ignored?.length ? { ignored: b.ignored } : {}),
            ...(b.reason !== undefined ? { reason: b.reason } : {}),
            at: typeof e.ts === 'number' && Number.isFinite(e.ts) ? Math.floor(e.ts) : 0,
          }),
        });
        break;
      case 'turn.started': {
        // A turn on another instance, or planning another model than the turn before (`/model`, a
        // preset): that is what runs now until a report says more. The same plan again keeps the
        // report; a turn with no plan (one the harness's own terminal started) says nothing.
        // An observed (hand-opened) session runs whatever its person chose: a plan means nothing.
        if (!b.run?.model) break;
        const r = this.raw(key);
        if (!planSetsModel(parse<ObserveDeclaration>(r?.observe_json))) break;
        const planned = b.run.model;
        if (r?.model_harness !== e.harness || r?.model_planned !== planned) {
          const keepConfirmed = r?.model_harness === e.harness && r?.model_confirmed === planned ? planned : null;
          this.update(key, { model_id: planned, model_harness: e.harness, model_planned: planned, model_confirmed: keepConfirmed });
        }
        break;
      }
    }
    if (!skipFiles) this.foldFiles(e, false);
  }

  /**
   * What a listing of earlier sessions reads of one event (feature `sessions.past`): its time, what
   * `session.placed` says (the latest wins), and the first line of the first input a turn was asked
   * for (not one kept only as context). Folding the same event again changes nothing.
   */
  private foldListing(e: SessionEvent): void {
    const key = e.sessionKey;
    const b = e.body;
    // An idle binding released by end-and-archive emits its own durable notice before the
    // archive event. Neither changes the conversation's position, including on log replay.
    const archiveRelease = b.t === 'notice' && b.code === 'runtime_restart' && b.message === 'harness binding released: end and archive';
    const bookkeeping = b.t === 'session.archived' || b.t === 'session.titled' || b.t === 'session.role' || b.t === 'session.started' || (b.t === 'session.ready' && b.nativeTitle && !b.model && !b.version) || archiveRelease;
    const ts = !bookkeeping && typeof e.ts === 'number' && Number.isFinite(e.ts) ? Math.floor(e.ts) : null;
    this.q.times.run(ts, key, e.seq);
    this.invalidateRow(key);
    if (b.t === 'session.placed') {
      const sets: Record<string, string | number | null> = { machine: b.machine };
      if (b.autoTitle && b.title === undefined) {
        const r = this.raw(key);
        if (r?.auto_title_seq == null) {
          // A direct first input can precede placement. Only a submitted owner input can
          // carry its heading into a later opt-in, never a peer's display-only line.
          const first = r?.title_input_seq != null && typeof r.first_line === 'string' ? this.automaticTitle(r.first_line, b.agent) : undefined;
          sets.first_line = first ?? null;
          sets.auto_title_seq = first || r?.renamed_title ? e.seq : 0;
        }
      }
      if (b.agent !== undefined) sets.agent = b.agent;
      if (b.kind !== undefined) sets.kind = b.kind;
      if (b.title !== undefined) sets.title = b.title;
      this.update(key, sets);
      this.learnFromRow(this.raw(key));
    } else if (b.t === 'session.bound') {
      if (!b.nativeId.startsWith('pending:')) {
        // Kept, never replaced: an earlier native id of the session is still its own.
        const bound = parse<string[]>(this.raw(key)?.bound_json) ?? [];
        if (!bound.includes(b.nativeId)) this.update(key, { bound_json: JSON.stringify([...bound, b.nativeId]) });
      }
    } else if (b.t === 'input.admitted' || b.t === 'input.cancelled' || b.t === 'input.rejected' || b.t === 'input.consumed' ||
               b.t === 'turn.started' || (b.t === 'item.completed' && b.item.type === 'user_message')) {
      const r = this.raw(key);
      if (!r || r.first_line != null) return;
      // Plain local conversations use the same safe heading and draft rules as opted-in
      // sessions. Keep channel routes and hand-opened transcripts on their own paths.
      const local = b.t === 'input.admitted' && localInput(b.input);
      const echo = b.t === 'item.completed' && (r.placed || r.title_input_seq);
      if (r.auto_title_seq != null || r.queued_titles_json ||
          ((local || echo) && !r.last_route && !heldByTerminal(parse<ObserveDeclaration>(r.observe_json)))) {
        this.foldQuestion(e, r);
      } else {
        const line = promptFirstLine(e);
        if (line !== undefined) this.update(key, { first_line: line, first_line_seq: null });
      }
    }
  }

  private advanceTitle(key: string, seq: number): void {
    const prior = this.raw(key)?.auto_title_seq;
    if (typeof prior === 'number' && seq > prior) this.update(key, { auto_title_seq: seq });
  }

  /** A submitted question can qualify for a native name without supplying a safe heading.
   * Keep just null for that case in the queue, and nothing for a control message. */
  private foldQuestion(e: SessionEvent, r: Raw): void {
    const b = e.body;
    const key = e.sessionKey;
    const agent = typeof r.agent === 'string' ? r.agent : undefined;
    let line: SubmittedHeading | undefined;
    if (b.t === 'input.admitted' && b.disposition !== 'observe_only') {
      if (standaloneInput(b.input)) line = submittedHeading(b.input, key, agent, r, this.automaticTitle);
      if (b.disposition === 'queued') {
        if (line === undefined && !r.queued_titles_json) return;
        const queued = new Map(parse<[string, SubmittedHeading][]>(r.queued_titles_json));
        if (line !== undefined) queued.set(b.inputId, line);
        else queued.delete(b.inputId);
        this.update(key, { queued_titles_json: queued.size ? JSON.stringify([...queued]) : null });
        return;
      }
    } else if (r.queued_titles_json && (b.t === 'turn.started' || b.t === 'input.consumed' || b.t === 'input.cancelled' || b.t === 'input.rejected')) {
      const queued = new Map(parse<[string, SubmittedHeading][]>(r.queued_titles_json));
      for (const id of b.inputIds) {
        const candidate = queued.get(id);
        if (candidate !== undefined && (b.t === 'turn.started' || b.t === 'input.consumed')) {
          if (candidate && typeof candidate === 'object') {
            const display = r.auto_title_seq == null && this.automaticTitle(candidate.display, agent);
            if (display) line ??= { display };
          } else line ??= this.automaticTitle(candidate ?? '', agent) ?? null;
        }
        queued.delete(id);
      }
      if (!line) this.update(key, { queued_titles_json: queued.size ? JSON.stringify([...queued]) : null });
    }
    if (line === undefined) return;
    if (line === null) {
      if (r.title_input_seq == null) this.update(key, { title_input_seq: e.seq });
      return;
    }
    if (typeof line === 'object') {
      this.update(key, { first_line: line.display, first_line_seq: null, queued_titles_json: null });
      return;
    }
    this.update(key, { title_input_seq: r.title_input_seq ?? e.seq, first_line: line, first_line_seq: null, queued_titles_json: null });
    if (!r.renamed_title && !r.title && !r.native_title) this.advanceTitle(key, e.seq);
  }

  /**
   * Whether the session is archived (feature `session.archive`, PL-11), from one event:
   * `session.archived` sets or clears `archived_at`; an input it admitted (not `observe_only`) clears
   * it. Every event moves `archived_seq` on (`touch` does when `fold` runs; `catchUp`: here).
   * Folding the same event again changes nothing.
   */
  private foldArchive(e: SessionEvent, catchUp: boolean): void {
    const change = archiveChange(e);
    const sets: Record<string, number | null> = {};
    if (change === true) {
      // Archived since the first `session.archived` of a run of them (the daemon writes none for no change).
      if (this.raw(e.sessionKey)?.archived_at == null) sets.archived_at = typeof e.ts === 'number' && Number.isFinite(e.ts) ? Math.floor(e.ts) : Date.now();
    } else if (change === false) sets.archived_at = null;
    if (catchUp) this.q.archived.run(e.seq, e.sessionKey);
    this.update(e.sessionKey, sets);
  }

  /** Latest reply route from `turn.started.replyRoute` (for `AdminSession.conversation`, no whole-log read). */
  private foldRoute(e: SessionEvent, catchUp: boolean): void {
    const b = e.body;
    if (b.t === 'turn.started' && b.replyRoute) {
      this.update(e.sessionKey, { last_route: b.replyRoute.channel === 'local' ? null : routeKey(b.replyRoute) });
    }
    if (catchUp) this.q.routed.run(e.seq, e.sessionKey);
  }

  /**
   * Feature `session.info` (SI-3): fold `session.started` into `origin_json` (first) and `start_json`
   * (latest), backfill reported `model`/`version` onto `origin_json` from `session.ready` and
   * `permission.mode`, track latest `perm_mode`, and increment the five session counters.
   */
  private foldInfo(e: SessionEvent, catchUp: boolean): void {
    const key = e.sessionKey;
    const b = e.body;
    const sets: Record<string, string | number | null> = {};
    const raw = this.raw(key);

    if (b.t === 'session.started') {
      const { t: _t, ...rest } = b;
      const rec: IndexedStart = { ...rest, at: typeof e.ts === 'number' && Number.isFinite(e.ts) ? Math.floor(e.ts) : Date.now() };
      sets.start_json = JSON.stringify(rec);
      const curOrigin = parse<IndexedStart>(raw?.origin_json);
      if ((!curOrigin || curOrigin.synthesized) && !b.restart) sets.origin_json = JSON.stringify(rec);
      if (b.permissionMode) sets.perm_mode = b.permissionMode;
    } else if (b.t === 'session.ready') {
      const origin = parse<IndexedStart>(raw?.origin_json);
      if (origin) {
        let changed = false;
        const next = { ...origin };
        if (b.model && (!next.model || next.modelFrom === 'asked')) {
          next.model = b.model;
          next.modelFrom = 'reported';
          changed = true;
        }
        if (b.version && (!next.version || next.versionFrom === 'probe')) {
          next.version = b.version;
          next.versionFrom = 'reported';
          changed = true;
        }
        if (changed) sets.origin_json = JSON.stringify(next);
      }
      if (b.version) {
        const start = parse<IndexedStart>(raw?.start_json);
        if (start && start.version !== b.version) {
          sets.start_json = JSON.stringify({ ...start, version: b.version, versionFrom: 'reported' });
        }
      }
    } else if (b.t === 'permission.mode') {
      sets.perm_mode = b.mode;
      const origin = parse<IndexedStart>(raw?.origin_json);
      if (origin) {
        let changed = false;
        const next = { ...origin };
        if (b.model && (!next.model || next.modelFrom === 'asked')) {
          next.model = b.model;
          next.modelFrom = 'reported';
          changed = true;
        }
        if (!next.permissionMode && b.mode) {
          next.permissionMode = b.mode;
          changed = true;
        }
        if (changed) sets.origin_json = JSON.stringify(next);
      }
    }

    // Original five counters (SI-3): input.admitted (non-observe_only), turn.started, item.completed, request.opened, subagent items.
    // Extended counters (`compactions`, `outputTokens`) are folded separately under `counts_ext_seq` (`foldCountsExt`) so upgraded indexes backfill them without double-counting.
    const counts = parse<SessionCounts>(raw?.counts_json) ?? { messages: 0, turns: 0, steps: 0, requests: 0, subagents: 0 };
    let countChanged = raw?.counts_json == null;
    if (b.t === 'input.admitted' && !b.edited && b.disposition !== 'observe_only') {
      counts.messages++;
      countChanged = true;
    } else if (b.t === 'turn.started') {
      counts.turns++;
      countChanged = true;
    } else if (b.t === 'item.completed') {
      counts.steps++;
      if (b.item.type === 'subagent') counts.subagents++;
      countChanged = true;
    } else if (b.t === 'request.opened') {
      counts.requests++;
      countChanged = true;
    }
    if (countChanged) sets.counts_json = JSON.stringify(counts);

    if (catchUp) this.q.infoed.run(e.seq, key);
    this.update(key, sets);
    if (b.t === 'session.started') this.learnFromRow(this.raw(key));
  }

  /** Fold extended counters (`compactions` and `outputTokens`) under their own checkpoint (`counts_ext_seq`) for PL-6 upgrade safety. */
  private foldCountsExt(e: SessionEvent, catchUp: boolean): void {
    const key = e.sessionKey;
    const b = e.body;
    const raw = this.raw(key);
    const sets: Record<string, string | number | null> = {};
    if (b.t === 'session.bound') {
      if (raw?.output_cum !== 0) sets.output_cum = 0;
    } else if (b.t === 'session.compacted' && b.status === 'completed') {
      const prevId = typeof raw?.last_compaction_id === 'string' ? raw.last_compaction_id : undefined;
      if (!b.compactionId || b.compactionId !== prevId) {
        const counts = parse<SessionCounts>(raw?.counts_json) ?? { messages: 0, turns: 0, steps: 0, requests: 0, subagents: 0 };
        counts.compactions = (counts.compactions ?? 0) + 1;
        sets.counts_json = JSON.stringify(counts);
        if (b.compactionId) sets.last_compaction_id = b.compactionId;
      }
    } else if (b.t === 'usage') {
      const counts = parse<SessionCounts>(raw?.counts_json) ?? { messages: 0, turns: 0, steps: 0, requests: 0, subagents: 0 };
      const prevCum = typeof raw?.output_cum === 'number' ? raw.output_cum : 0;
      const r = applyOutputTokens(counts, b.usage, prevCum);
      if (r.changed) sets.counts_json = JSON.stringify(counts);
      if (r.nextCum !== prevCum) sets.output_cum = r.nextCum;
    }
    if (catchUp) this.q.countsExted.run(e.seq, key);
    this.update(key, sets);
  }

  /** Fold session end state: `notice { code: 'session_ended' }` records `ended_at`; a new `session.bound` clears it. */
  private foldEnded(e: SessionEvent, catchUp: boolean): void {
    const b = e.body;
    if (b.t === 'notice' && b.code === 'session_ended') {
      const ts = typeof e.ts === 'number' && Number.isFinite(e.ts) ? Math.floor(e.ts) : Date.now();
      this.update(e.sessionKey, { ended_at: ts });
    } else if (b.t === 'session.bound') {
      this.update(e.sessionKey, { ended_at: null });
    }
    if (catchUp) this.q.ended.run(e.seq, e.sessionKey);
  }

  /** Fold latest single-message context window occupancy (`usage.context`, feature `session.context`, `session.context.limit`). */
  private foldContext(e: SessionEvent, catchUp: boolean): void {
    const b = e.body;
    if (b.t === 'usage' && b.context && typeof b.context.used === 'number' && Number.isInteger(b.context.used) && b.context.used >= 0) {
      const rawSrc = b.context.limitSource;
      const validSrc = rawSrc === 'harness' || rawSrc === 'model' || rawSrc === 'config';
      // Only default omitted `limitSource` (legacy events) to `'harness'`; an invalid or host-derived
      // value (such as `'learned'`) on an event drops `limit` too so it cannot be promoted to `'harness'`.
      const srcAllowed = rawSrc === undefined || validSrc;
      const limit = srcAllowed && typeof b.context.limit === 'number' && Number.isInteger(b.context.limit) && b.context.limit >= 1 ? b.context.limit : undefined;
      const limitSource = limit !== undefined ? (validSrc ? rawSrc : ('harness' as const)) : undefined;
      const updatedAt =
        typeof b.context.updatedAt === 'number' && Number.isFinite(b.context.updatedAt)
          ? Math.floor(b.context.updatedAt)
          : typeof e.ts === 'number' && Number.isFinite(e.ts)
            ? Math.floor(e.ts)
            : Date.now();
      const ctx: ContextUsage = { used: b.context.used, ...(limit !== undefined ? { limit, limitSource } : {}), updatedAt };
      this.update(e.sessionKey, { context_json: JSON.stringify(ctx) });
      if (limit !== undefined && limitSource === 'harness') {
        this.learnFromRow(this.raw(e.sessionKey), ctx);
      }
    }
    if (catchUp) this.q.contexted.run(e.seq, e.sessionKey);
  }

  /** Extract and durably record a learned harness context window from a folded `session_index` row when eligible. */
  private learnFromRow(raw: Raw | undefined, ctxOverride?: ContextUsage): void {
    if (!raw) return;
    const ctx = ctxOverride ?? parse<ContextUsage>(raw.context_json);
    if (!ctx || typeof ctx.limit !== 'number' || !Number.isInteger(ctx.limit) || ctx.limit < 1) return;
    if (ctx.limitSource !== undefined && ctx.limitSource !== 'harness') return;
    const modelId = confirmedModelOf(raw);
    if (!modelId) return;
    const start = parse<IndexedStart>(raw.start_json);
    const origin = parse<IndexedStart>(raw.origin_json);
    const machine =
      (typeof start?.machine === 'string' && start.machine) ||
      (typeof origin?.machine === 'string' && origin.machine) ||
      (typeof raw.machine === 'string' && raw.machine) ||
      undefined;
    const kind =
      (typeof start?.kind === 'string' && start.kind) ||
      (typeof origin?.kind === 'string' && origin.kind) ||
      (typeof raw.kind === 'string' && raw.kind) ||
      undefined;
    if (!machine || !kind) return;
    const reportedAt =
      typeof ctx.updatedAt === 'number' && Number.isFinite(ctx.updatedAt)
        ? Math.floor(ctx.updatedAt)
        : typeof raw.last_at === 'number' && Number.isFinite(raw.last_at)
          ? Math.floor(raw.last_at)
          : 0;
    const harnessVersion = cleanHarnessVersion(start?.version) ?? cleanHarnessVersion(origin?.version);
    this.recordLearnedContextWindow({
      machine,
      kind,
      modelId,
      window: ctx.limit,
      reportedAt,
      ...(harnessVersion !== undefined ? { harnessVersion } : {}),
    });
  }

  /**
   * Durably record a harness-reported context window for `(machine, kind, exact modelId)` (SI-8).
   * Newer reports replace older ones (`reportedAt >= existing.reportedAt`).
   */
  recordLearnedContextWindow(entry: LearnedContextWindow): void {
    const machine = entry.machine.trim();
    const kind = entry.kind.trim();
    const modelId = entry.modelId;
    if (!machine || machine.length > 128 || !kind || kind.length > 64 || !modelId || modelId.length > 256) return;
    if (!Number.isInteger(entry.window) || entry.window < 1) return;
    if (!Number.isFinite(entry.reportedAt) || entry.reportedAt < 0) return;
    const ver = cleanHarnessVersion(entry.harnessVersion);
    this.q.upsertLearnedWindow.run(machine, kind, modelId, entry.window, Math.floor(entry.reportedAt), ver ?? null);
    this.learnedWindowCache.delete(`${machine}\n${kind}\n${modelId}`);
  }

  /** Look up a durably learned harness context window for the exact `(machine, kind, modelId)` triple. */
  learnedContextWindow(machine: string, kind: string, modelId: string): LearnedContextWindow | undefined {
    if (!machine || !kind || !modelId) return undefined;
    const ck = `${machine}\n${kind}\n${modelId}`;
    if (this.learnedWindowCache.has(ck)) return this.learnedWindowCache.get(ck);
    const r = this.q.getLearnedWindow.get(machine, kind, modelId) as
      | { machine: string; kind: string; model_id: string; context_window: number; reported_at: number; harness_version: string | null }
      | undefined;
    const out: LearnedContextWindow | undefined =
      !r || !Number.isInteger(r.context_window) || r.context_window < 1
        ? undefined
        : {
            machine: r.machine,
            kind: r.kind,
            modelId: r.model_id,
            window: r.context_window,
            reportedAt: r.reported_at,
            ...(r.harness_version ? { harnessVersion: r.harness_version } : {}),
          };
    this.learnedWindowCache.set(ck, out);
    return out;
  }

  /** List all durably learned harness context windows. */
  listLearnedContextWindows(): LearnedContextWindow[] {
    const rows = this.q.listLearnedWindows.all() as Array<{
      machine: string;
      kind: string;
      model_id: string;
      context_window: number;
      reported_at: number;
      harness_version: string | null;
    }>;
    return rows.map((r) => ({
      machine: r.machine,
      kind: r.kind,
      modelId: r.model_id,
      window: r.context_window,
      reportedAt: r.reported_at,
      ...(r.harness_version ? { harnessVersion: r.harness_version } : {}),
    }));
  }

  /** Harness-confirmed model id of a session (excludes unconfirmed planned aliases from `turn.started.run.model`). */
  confirmedModelId(key: string): string | undefined {
    return confirmedModelOf(this.raw(key));
  }

  /** One-time upgrade / fresh-build backfill: seed `learned_context_windows` from folded harness-reported `session_index` rows. */
  private seedLearnedContextWindows(): void {
    const rows = this.q.contextRows.all() as Raw[];
    for (const r of rows) this.learnFromRow(r);
  }

  /**
   * Feature `session.files` (SI-4, PL-6): fold completed `item.detail` (`file` and `read`) and
   * `diff.updated` into `session_files` / `session_files_outside`.
   *
   * Deduplication / reconciliation rule:
   * - `item.started` is ignored; only `item.completed` with `status === 'completed'` is folded.
   * - `files_turn_json` holds a bounded LRU map (max 16) keyed by `generation:turnId` (serialized
   *   as `[path, counts]` tuples so filenames like `__proto__` never collide with Object.prototype),
   *   retired on `turn.completed`. Within each turn, `max(item, diff)` reconciles item-level and
   *   cumulative turn-level counts without double-counting even across interleaved turns.
   * - Producer truncation (`detail.cut === true` or `diff.updated` hitting 500) sets `files_truncated = 1`.
   */
  private foldFiles(
    e: SessionEvent,
    catchUp: boolean,
    cwdOverride?: string,
    onlyLegacyHashes?: ReadonlySet<string>,
    recoveredHashes?: Set<string>,
    turnAccsOverride?: Map<string, TurnFileAcc>,
  ): void {
    const key = e.sessionKey;
    const b = e.body;
    if (b.t === 'turn.completed') {
      if (turnAccsOverride) {
        turnAccsOverride.delete(`${e.generation}:${b.turnId}`);
      } else if (!onlyLegacyHashes) {
        const raw = this.raw(key);
        if (typeof raw?.files_turn_json === 'string' && raw.files_turn_json) {
          const accs = parseTurnAccs(raw.files_turn_json);
          if (accs.delete(`${e.generation}:${b.turnId}`)) {
            this.update(key, { files_turn_json: serializeTurnAccs(accs) });
          }
        }
      }
      if (catchUp) this.q.filesSeq.run(e.seq, key);
      return;
    }
    if (b.t === 'item.completed' && b.item.status === 'completed' && b.item.detail) {
      const d = b.item.detail;
      const raw = this.raw(key);
      const cwd = cwdOverride ?? (typeof raw?.cwd === 'string' && raw.cwd ? raw.cwd : undefined) ?? this.src.tables(key).cwd;
      const home = this.src.home ?? homedir();
      const ts = typeof e.ts === 'number' && Number.isFinite(e.ts) ? Math.floor(e.ts) : 0;
      const itemId = b.item.itemId || null;
      const sets: Record<string, string | number | null> = {};
      if (!onlyLegacyHashes && d.kind !== 'subagent' && d.cut === true && raw?.files_truncated !== 1) sets.files_truncated = 1;
      if (d.kind === 'file') {
        const accs = turnAccsOverride ?? parseTurnAccs(raw?.files_turn_json);
        const acc = touchTurnAcc(accs, `${e.generation}:${e.turnId ?? '__none__'}`);
        let touched = false;
        for (const f of d.files) {
          const targetPath = f.op === 'move' && f.to ? f.to : f.path;
          if (!targetPath) continue;
          const norm = normalizeSessionPath(targetPath, cwd, home);
          if (!norm) continue;
          if (onlyLegacyHashes) {
            if (norm.kind !== 'outside' || !onlyLegacyHashes.has(norm.hash)) continue;
            recoveredHashes?.add(norm.hash);
          }
          const p = norm.path;
          const outsideFlag = norm.kind === 'outside' ? 1 : 0;
          const add = clampDelta(f.added);
          const rem = clampDelta(f.removed);
          const prevItem = acc.item.get(p) ?? { added: 0, removed: 0 };
          const nextItem = { added: clampSafe(prevItem.added + add), removed: clampSafe(prevItem.removed + rem) };
          acc.item.set(p, nextItem);
          const prevDiff = acc.diff.get(p) ?? { added: 0, removed: 0 };
          const want = { added: Math.max(nextItem.added, prevDiff.added), removed: Math.max(nextItem.removed, prevDiff.removed) };
          const prevApplied = acc.applied.get(p) ?? { added: 0, removed: 0 };
          const deltaA = want.added - prevApplied.added;
          const deltaR = want.removed - prevApplied.removed;
          acc.applied.set(p, want);
          this.q.upsertFileChange.run(key, p, deltaA, deltaR, ts, itemId, outsideFlag);
          touched = true;
        }
        if (touched && !turnAccsOverride) sets.files_turn_json = serializeTurnAccs(accs);
      } else if (d.kind === 'read') {
        for (const f of d.files) {
          if (!f.path) continue;
          const norm = normalizeSessionPath(f.path, cwd, home);
          if (!norm) continue;
          if (onlyLegacyHashes) {
            if (norm.kind !== 'outside' || !onlyLegacyHashes.has(norm.hash)) continue;
            recoveredHashes?.add(norm.hash);
          }
          const outsideFlag = norm.kind === 'outside' ? 1 : 0;
          this.q.upsertFileRead.run(key, norm.path, ts, itemId, outsideFlag);
        }
      }
      this.update(key, sets);
    } else if (b.t === 'diff.updated' && b.files.length > 0) {
      const raw = this.raw(key);
      const cwd = cwdOverride ?? (typeof raw?.cwd === 'string' && raw.cwd ? raw.cwd : undefined) ?? this.src.tables(key).cwd;
      const home = this.src.home ?? homedir();
      const ts = typeof e.ts === 'number' && Number.isFinite(e.ts) ? Math.floor(e.ts) : 0;
      const itemId = e.itemId ?? null;
      const sets: Record<string, string | number | null> = {};
      if (!onlyLegacyHashes && b.files.length >= FILES_LIMIT && raw?.files_truncated !== 1) sets.files_truncated = 1;
      const accs = turnAccsOverride ?? parseTurnAccs(raw?.files_turn_json);
      const acc = touchTurnAcc(accs, `${e.generation}:${e.turnId ?? '__none__'}`);
      let touched = false;
      for (const f of b.files) {
        if (!f.path) continue;
        const norm = normalizeSessionPath(f.path, cwd, home);
        if (!norm) continue;
        if (onlyLegacyHashes) {
          if (norm.kind !== 'outside' || !onlyLegacyHashes.has(norm.hash)) continue;
          recoveredHashes?.add(norm.hash);
        }
        const p = norm.path;
        const outsideFlag = norm.kind === 'outside' ? 1 : 0;
        const a = clampDelta(f.added);
        const r = clampDelta(f.removed);
        acc.diff.set(p, { added: a, removed: r });
        const prevItem = acc.item.get(p) ?? { added: 0, removed: 0 };
        const want = { added: Math.max(prevItem.added, a), removed: Math.max(prevItem.removed, r) };
        const prevApplied = acc.applied.get(p) ?? { added: 0, removed: 0 };
        const deltaA = want.added - prevApplied.added;
        const deltaR = want.removed - prevApplied.removed;
        acc.applied.set(p, want);
        this.q.upsertFileChange.run(key, p, deltaA, deltaR, ts, itemId, outsideFlag);
        touched = true;
      }
      if (touched && !turnAccsOverride) sets.files_turn_json = serializeTurnAccs(accs);
      this.update(key, sets);
    }
    if (catchUp) this.q.filesSeq.run(e.seq, key);
  }

  /**
   * Feature `session.files` (SI-4, `session.diff.outside`): folded file changes and reads for `key`,
   * newest first, capped at `limit` (default 500).
   * Fail-closed: `allowOutside` defaults to `false` (omitting entries outside `cwd + extraDirs` and
   * counting them in `outside`). Owners at `full` tier pass `allowOutside: true` and receive outside
   * entries tagged `outside: true`.
   */
  files(
    key: string,
    limitOrOpts: number | { limit?: number; allowOutside?: boolean; extraDirs?: readonly string[]; cwd?: string } = FILES_LIMIT,
  ): SessionFilesAnswer {
    const opts = typeof limitOrOpts === 'number' ? { limit: limitOrOpts } : limitOrOpts;
    const cap = Math.max(1, Math.min(FILES_LIMIT, Math.floor(opts.limit ?? FILES_LIMIT)));
    const allowOutside = opts.allowOutside === true;
    const extraDirs = opts.extraDirs ?? [];
    const raw = this.raw(key);
    const cwd = opts.cwd ?? (typeof raw?.cwd === 'string' && raw.cwd ? raw.cwd : undefined) ?? this.src.tables(key).cwd;
    const home = this.src.home ?? homedir();
    const legacyOutside = Number((this.q.countOutside.get(key) as { n?: number } | undefined)?.n ?? 0);

    type FileRow = {
      path: string;
      changed: number;
      added: number;
      removed: number;
      read: number;
      last_at: number;
      last_item_id: string | null;
      outside: number;
    };

    const rowIsOutside = (r: FileRow): boolean => {
      if (r.outside === 0) return false;
      if (extraDirs.length === 0) return true;
      return !normalizeScopedRecordPath(r.path, cwd, extraDirs, home).inside;
    };

    const toEntry = (r: FileRow, isOut: boolean): SessionFileEntry => ({
      path: r.path,
      ...(r.changed ? { changed: { added: r.added, removed: r.removed } } : {}),
      ...(r.read ? { read: true as const } : {}),
      ...(isOut ? { outside: true as const } : {}),
      lastAt: r.last_at,
      ...(r.last_item_id ? { lastItemId: r.last_item_id } : {}),
    });

    if (allowOutside) {
      const rows = this.q.listFiles.all(key, cap + 1) as FileRow[];
      const truncated = rows.length > cap || raw?.files_truncated === 1;
      const files = rows.slice(0, cap).map((r) => toEntry(r, rowIsOutside(r)));
      return { files, outside: legacyOutside, truncated };
    }

    if (extraDirs.length === 0) {
      const rows = this.q.listInsideFiles.all(key, cap + 1) as FileRow[];
      const truncated = rows.length > cap || raw?.files_truncated === 1;
      const storedOutside = Number((this.q.countStoredOutside.get(key) as { n?: number } | undefined)?.n ?? 0);
      const files = rows.slice(0, cap).map((r) => toEntry(r, false));
      return { files, outside: legacyOutside + storedOutside, truncated };
    }

    const allRows = this.q.listAllFiles.all(key) as FileRow[];
    const included: SessionFileEntry[] = [];
    let omittedOutside = 0;
    let hasMore = false;
    for (const r of allRows) {
      if (rowIsOutside(r)) {
        omittedOutside++;
        continue;
      }
      if (included.length < cap) included.push(toEntry(r, false));
      else hasMore = true;
    }
    const truncated = hasMore || raw?.files_truncated === 1;
    return { files: included, outside: legacyOutside + omittedOutside, truncated };
  }

  /**
   * Store captured non-streamed item diff hunks (feature `session.item.diff`, SI-9) with per-item
   * (256 KiB) and per-session (500 items / 8 MiB) FIFO caps. Never enters the event stream.
   */
  putItemDiff(key: string, diff: CapturedItemDiff): void {
    let payload = diff;
    let json = JSON.stringify(payload);
    let bytes = Buffer.byteLength(json, 'utf8');
    if (bytes > WORKSPACE_LIMITS.maxStoredItemBytes) {
      const paged = paginateDiffFiles(diff.files, {
        maxBytes: Math.floor(WORKSPACE_LIMITS.maxStoredItemBytes * 0.8),
        maxLines: WORKSPACE_LIMITS.maxDiffLines,
      });
      payload = { ...diff, files: paged.files };
      json = JSON.stringify(payload);
      bytes = Buffer.byteLength(json, 'utf8');
      if (bytes > WORKSPACE_LIMITS.maxStoredItemBytes) {
        this.q.markItemDiffEvicted.run(key);
        return;
      }
    }
    const row = this.q.bumpItemDiffOrd.get(key) as { next_ord?: number } | undefined;
    const ord = typeof row?.next_ord === 'number' ? row.next_ord : 1;
    this.q.putItemDiff.run(key, payload.itemId, payload.turnId ?? null, Math.floor(payload.ts), bytes, ord, json);
    let stats = this.q.itemDiffsStats.get(key) as { n?: number; total?: number } | undefined;
    let evicted = false;
    while (
      stats &&
      ((stats.n ?? 0) > WORKSPACE_LIMITS.maxStoredItemsPerSession || (stats.total ?? 0) > WORKSPACE_LIMITS.maxStoredBytesPerSession)
    ) {
      const old = this.q.oldestItemDiff.get(key) as { item_id?: string } | undefined;
      if (!old?.item_id) break;
      this.q.delItemDiff.run(key, old.item_id);
      evicted = true;
      stats = this.q.itemDiffsStats.get(key) as { n?: number; total?: number } | undefined;
    }
    if (evicted) this.q.markItemDiffEvicted.run(key);
  }

  getItemDiff(key: string, itemId: string): CapturedItemDiff | undefined {
    const r = this.q.getItemDiff.get(key, itemId) as { json?: string } | undefined;
    return parse<CapturedItemDiff>(r?.json);
  }

  listItemDiffs(key: string, turnId?: string): CapturedItemDiff[] {
    const rows = (
      turnId !== undefined ? this.q.listItemDiffsTurn.all(key, turnId) : this.q.listItemDiffs.all(key)
    ) as Array<{ json: string }>;
    const out: CapturedItemDiff[] = [];
    for (const r of rows) {
      const parsed = parse<CapturedItemDiff>(r.json);
      if (parsed) out.push(parsed);
    }
    return out;
  }

  hasEvictedItemDiffs(key: string): boolean {
    const r = this.q.getItemDiffMeta.get(key) as { evicted?: number } | undefined;
    return r?.evicted === 1;
  }

  /**
   * Sessions newest first (feature `sessions.past`): by when they last changed, then by key, after
   * `before`, at most `limit`. Sessions with no event (prepared, never opened) are not listed.
   */
  page(before: IndexPosition | undefined, limit: number): string[] {
    return (this.q.page.all(before?.lastAt ?? null, before?.sessionKey ?? '', limit) as { session_key: string }[]).map((r) => r.session_key);
  }

  /**
   * Every session's native ids, each it was ever bound to, and where `session.placed` last said it
   * ran (feature `sessions.past`: a native session a hosted one was bound to is listed once, as hosted).
   */
  natives(): { sessionKey: string; machine?: string; nativeIds: string[] }[] {
    return (this.q.natives.all() as { session_key: string; machine: string | null; natives_json: string | null; observe_native: string | null; bound_json: string | null }[]).map((r) => ({
      sessionKey: r.session_key,
      ...(r.machine ? { machine: r.machine } : {}),
      nativeIds: [...new Set([...(parse<string[]>(r.bound_json) ?? []), ...Object.values(parse<Record<string, string>>(r.natives_json) ?? {}), ...(r.observe_native ? [r.observe_native] : [])])],
    }));
  }

  /** Feature `session.archive`: when the session was put away, undefined when it is not (one column, not the whole row). */
  archivedAt(key: string): number | undefined {
    if (this.withinDepth === 0) this.checkExternalRev();
    if (this.rowCache.has(key)) return this.rowCache.get(key)?.archivedAt;
    if (this.rowCacheComplete && !this.dirtyKeys.has(key)) return undefined;
    const v = (this.q.archivedAt.get(key) as { archived_at: number | null } | undefined)?.archived_at;
    return typeof v === 'number' ? v : undefined;
  }

  roleLabels(): string[] {
    const rows = this.db.prepare('SELECT DISTINCT role FROM session_index WHERE role IS NOT NULL ORDER BY role').all();
    return rows.map(row => String(row.role));
  }

  /**
   * Feature `session.role.address` (SI-12): the sessions the owner gave the role `role` (exact, cleaned), with when
   * each was last active, ended and put away (one indexed read, not the rows).
   */
  roleHolders(role: string): { sessionKey: string; lastAt: number; endedAt?: number; archivedAt?: number }[] {
    return (this.q.roleHolders.all(role) as { session_key: string; last_at: number | null; ended_at: number | null; archived_at: number | null }[]).map((r) => ({
      sessionKey: r.session_key,
      lastAt: typeof r.last_at === 'number' ? r.last_at : 0,
      ...(typeof r.ended_at === 'number' ? { endedAt: r.ended_at } : {}),
      ...(typeof r.archived_at === 'number' ? { archivedAt: r.archived_at } : {}),
    }));
  }

  /** Keys of sessions a terminal agents-io did not open holds (their binding declares one, not `origin: "pane"`) that no configured agent placed (candidates for the startup pin heal). */
  observedKeys(): string[] {
    return (this.q.observedKeys.all() as { session_key: string }[]).map((r) => r.session_key);
  }

  /** Non-archived session keys that ran in a pane (`pane_json` or `observe.origin === 'pane'`). */
  paneKeys(): string[] {
    return (this.q.paneKeys.all() as { session_key: string }[]).map((r) => r.session_key);
  }

  /** Keys of every session that is not archived (what a live session is to the blob store's retention). */
  unarchivedKeys(): string[] {
    return (this.q.unarchivedKeys.all() as { session_key: string }[]).map((r) => r.session_key);
  }

  /** Keys of sessions that have a recorded agent, pane, or observe row (candidates for startup pin repair). */
  drivenCandidateKeys(): string[] {
    return (this.q.drivenCandidateKeys.all() as { session_key: string }[]).map((r) => r.session_key);
  }

  /**
   * Run `f` with the persistent in-memory row cache warmed (`get` / `archivedAt`).
   * With `{ preload: true }`, loads all rows once in a single narrow-column scan if not yet
   * warmed; subsequent writes invalidate only the affected session key.
   */
  within<T>(f: () => T, opts?: { preload?: boolean }): T {
    if (this.withinDepth === 0) this.checkExternalRev();
    if (opts?.preload && !this.rowCacheComplete) {
      this.preloadRows();
    }
    this.withinDepth++;
    try {
      return f();
    } finally {
      this.withinDepth--;
    }
  }

  private readonly rowCache = new Map<string, IndexRow | undefined>();
  private readonly dirtyKeys = new Set<string>();
  private rowCacheComplete = false;
  private withinDepth = 0;
  private seenRev = -1;
  private readonly learnedWindowCache = new Map<string, LearnedContextWindow | undefined>();

  private readRev(): number {
    return (this.q.getRev.get() as { rev: number } | undefined)?.rev ?? 0;
  }

  private checkExternalRev(): void {
    const rev = this.readRev();
    if (rev === this.seenRev) return;
    this.rowCache.clear();
    this.dirtyKeys.clear();
    this.rowCacheComplete = false;
    this.seenRev = rev;
  }

  private preloadRows(): void {
    this.rowCache.clear();
    this.dirtyKeys.clear();
    for (const r of this.q.getAllRows.all() as Raw[]) {
      const key = r.session_key as string;
      this.rowCache.set(key, this.parseRow(key, r));
    }
    this.rowCacheComplete = true;
    this.seenRev = this.readRev();
  }

  private invalidateRow(key: string): void {
    this.rowCache.delete(key);
    if (this.rowCacheComplete) this.dirtyKeys.add(key);
    this.seenRev = this.readRev();
  }

  get(key: string): IndexRow | undefined {
    if (this.withinDepth === 0) this.checkExternalRev();
    if (this.rowCache.has(key)) return this.rowCache.get(key);
    if (this.rowCacheComplete && !this.dirtyKeys.has(key)) return undefined;
    const row = this.readRow(key);
    this.rowCache.set(key, row);
    this.dirtyKeys.delete(key);
    return row;
  }

  private readRow(key: string): IndexRow | undefined {
    const r = this.q.getRow.get(key) as Raw | undefined;
    if (!r) return undefined;
    return this.parseRow(key, r);
  }

  private parseRow(key: string, r: Raw): IndexRow {
    const s = (c: string) => (typeof r[c] === 'string' && r[c] !== '' ? (r[c] as string) : undefined);
    const out: IndexRow = { sessionKey: key, natives: parse<Record<string, string>>(r.natives_json) ?? {}, seq: typeof r.seq === 'number' ? r.seq : 0, placed: r.placed === 1 };
    const put = <K extends keyof IndexRow>(k: K, v: IndexRow[K] | undefined) => {
      if (v !== undefined) out[k] = v;
    };
    put('cwd', s('cwd'));
    put('observe', parse<ObserveDeclaration>(r.observe_json));
    put('observeNative', s('observe_native'));
    put('pane', parse<ObservePane>(r.pane_json));
    put('modelId', s('model_id'));
    put('modelHarness', s('model_harness'));
    put('agent', s('agent'));
    put('machine', s('machine'));
    put('kind', s('kind'));
    put('title', s('title'));
    put('firstLine', s('first_line'));
    put('nativeTitle', s('native_title'));
    put('autoTitleSeq', typeof r.auto_title_seq === 'number' ? r.auto_title_seq : undefined);
    put('createdAt', typeof r.created_at === 'number' ? r.created_at : undefined);
    put('lastAt', typeof r.last_at === 'number' ? r.last_at : undefined);
    put('archivedAt', typeof r.archived_at === 'number' ? r.archived_at : undefined);
    put('endedAt', typeof r.ended_at === 'number' ? r.ended_at : undefined);
    put('renamedTitle', s('renamed_title'));
    put('renamedSeq', typeof r.renamed_seq === 'number' ? r.renamed_seq : undefined);
    put('renamedBy', s('renamed_by'));
    put('selfTitle', s('self_title'));
    put('role', s('role'));
    put('roleBy', s('role_by'));
    put('lastRoute', s('last_route'));
    put('launch', parse<NonNullable<IndexRow['launch']>>(r.launch_json));
    put('origin', parse<IndexedStart>(r.origin_json));
    put('start', parse<IndexedStart>(r.start_json));
    put('permissionMode', s('perm_mode'));
    put('counts', parse<SessionCounts>(r.counts_json));
    put('context', parse<ContextUsage>(r.context_json));
    return out;
  }

  private raw(key: string): Raw | undefined {
    return this.q.get.get(key) as Raw | undefined;
  }

  private update(key: string, sets: Record<string, string | number | null>): void {
    const cols = Object.keys(sets);
    if (!cols.length) return;
    this.checkExternalRev();
    const sql = `UPDATE session_index SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE session_key = ?`;
    let st = this.setters.get(sql);
    if (!st) this.setters.set(sql, (st = this.db.prepare(sql)));
    st.run(...cols.map((c) => sets[c]!), key);
    this.invalidateRow(key);
  }
}

/**
 * What an event says of whether its session is archived (feature `session.archive`): `true` put
 * away, `false` put back (`session.archived { archived: false }`, or an input it admitted that is
 * not `observe_only` and carries the input: a person's, a scheduled or watch one, a harness's
 * delegation; not a failed turn's retry, which admits again an input it had taken already and
 * carries none), undefined nothing.
 */
export function archiveChange(e: SessionEvent): boolean | undefined {
  const b = e.body;
  if (b.t === 'session.archived') return b.archived;
  if (b.t === 'input.admitted' && b.disposition !== 'observe_only' && b.input !== undefined) return false;
  return undefined;
}

const SYNTHETIC_USER_TITLES = new Set(['a background task finished', 'a message from another agent', 'a system prompt']);

function localInput(input: InputRecord | undefined): input is InputRecord {
  return !!input && !input.channelRef && (!input.replyRoute || input.replyRoute.channel === 'local');
}

/** A local person or a hub user's direct message. Exclude channel routes, timers and agent work. */
export function standaloneInput(input: InputRecord | undefined): input is InputRecord {
  if (!localInput(input) ||
      input.wakeStanding || input.correlation || input.delegationChain || input.channelContext?.nativeCommand) return false;
  const source = input.source?.kind;
  if (input.origin?.kind === 'human') return !input.cause && (!source || source === 'owner_device' || source === 'owner_voice');
  return input.origin?.kind === 'peer' && (!source || source === 'a2a') && (!input.cause || input.cause.basis === 'none');
}

// A dispatch or setup preface can arrive through a local client with the same origin as a
// person. Unlike a command, path or attachment, it must not enable a later harness title.
const WORKER_MESSAGE = /^(?:\[(?:from (?:agent|worker)|worker|dispatch|agents-io (?:wake|peer message)|aio (?:notice|request))\b|from (?:agent|worker) \S+\s*:|<?task[- ]notification\b|a background task finished|a system prompt|a message from another agent)/i;
const WORKER_BRIEF = /^(?:#+\s*(?:task|brief|job|role)\b|(?:#{1,6}\s*)?(?:agents\.md|facts at dispatch|the brief\b|how to answer\b|(?:worker task|assigned task|task brief|job(?: instructions)?|critical rules|instructions|system(?: prompt)?|assistant|developer|user|tool|task|role|context)\s*[:：]))/i;
const WORKER_SETUP = /^(?:#{1,6}\s*)?(?:you (?:are|will act as|have been (?:assigned|dispatched|tasked))|follow these instructions|do not respond to this message|act as|your (?:role|task|job) is|you continue the work of session|你是|你的角色|请扮演|あなたは)/i;

/** Only an owner's independent conversation can opt in to native titles and tab mirroring.
 * HX-13 also admits the person typing at the session's own terminal without a named principal. */
export function titleOwnerOrigin(origin: Origin, key: string): boolean {
  if (origin.kind !== 'human' || origin.self) return false;
  return origin.principal ? origin.principal.labels.includes(OWNER_LABEL) :
    origin.evidence === 'device_only' || (origin.adapter === 'terminal' && origin.via === `terminal:${key}`);
}

// Preserve the original string/null queue entries for qualifying inputs. A display-only
// draft must never establish a submitted owner input, even across placement or restart.
type SubmittedHeading = string | null | { display: string };

function submittedHeading(input: InputRecord, key: string, agent: string | undefined, row: Raw, automaticTitle: AutomaticTitle): SubmittedHeading | undefined {
  const { origin } = input;
  if (origin.self || input.channelContext?.listenPaneLine || input.content.some(c => c.type === 'event')) return;
  const owner = titleOwnerOrigin(origin, key);
  // In an opted-in session a peer can only follow an owner's submitted input.
  if (row.auto_title_seq != null && (origin.kind === 'peer' ? row.title_input_seq == null : !owner)) return;
  const text = input.content.flatMap(c => c.type === 'text' ? [c.text] : []).join('\n');
  const heading = titleLine(text.slice(0, 4096)) ?? '';
  if (WORKER_MESSAGE.test(heading) || WORKER_BRIEF.test(heading) || WORKER_SETUP.test(heading)) return;
  const line = automaticTitle(text, agent);
  if (row.auto_title_seq == null && (row.placed || !owner)) return line ? { display: line } : undefined;
  return line ?? null;
}

/**
 * First-line summary from either a host-admitted input or an observed transcript `user_message` item
 * (`titleLine`: without the harness's `[Image #N]`-like placeholders). An observed prompt whose full
 * text is only placeholders falls back to its item title, as one without text does (`[1 image]`).
 */
function promptFirstLine(e: SessionEvent): string | undefined {
  const b = e.body;
  if (b.t === 'input.admitted' && b.disposition !== 'observe_only' && b.input) {
    const text = b.input.content.flatMap((c) => (c.type === 'text' && typeof c.text === 'string' ? [c.text] : [])).join('\n');
    return titleLine(text);
  }
  if (b.t === 'item.completed' && b.item.type === 'user_message') {
    const hasFull = typeof b.item.inputSummary === 'string' && b.item.inputSummary.length > 0;
    if (!hasFull && SYNTHETIC_USER_TITLES.has(b.item.title)) return undefined;
    const line = (hasFull ? titleLine(b.item.inputSummary!) : undefined) ?? titleLine(b.item.title);
    return line !== undefined && line !== '(empty)' ? line : undefined;
  }
  return undefined;
}

function confirmedModelOf(raw: Record<string, string | number | null> | undefined): string | undefined {
  if (!raw || typeof raw.model_id !== 'string' || !raw.model_id) return undefined;
  if (typeof raw.model_confirmed !== 'string' || raw.model_confirmed !== raw.model_id) return undefined;
  return raw.model_confirmed;
}

function cleanHarnessVersion(v: unknown): string | undefined {
  if (typeof v !== 'string') return undefined;
  const s = v.trim();
  if (!s || s === 'observe' || s === 'unknown' || s.length > 128) return undefined;
  return s;
}

function parse<T>(v: string | number | null | undefined): T | undefined {
  if (typeof v !== 'string' || v === '') return undefined;
  try {
    return JSON.parse(v) as T;
  } catch {
    return undefined;
  }
}
