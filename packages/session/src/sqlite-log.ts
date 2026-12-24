import { randomBytes } from 'node:crypto';
import { chmodSync, constants as fsConstants, existsSync, mkdirSync, realpathSync, renameSync, rmSync, statSync } from 'node:fs';
import { copyFile as copyFileAsync } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync, backup as sqliteBackup, type StatementSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { nextBoundDeclaration, restoreEach, type BodyOf, type Decision, type InputRecord, type RestoreFailure, type SessionEvent } from '@agents-io/protocol';
import { attentionFromSnapshot } from './attention.js';
import {
  BaseSessionLog,
  buildResumeHint,
  CONTEXT_DEFAULTS,
  emptySnapshot,
  fingerprintOf,
  foldSnapshot,
  isCheckedEvent,
  isExternalInput,
  isGroupInput,
  isWatchedInput,
  observeContentHash,
  PARTICIPANTS_MAX,
  type ActiveSessionEntry,
  type LaneContextSnapshot,
  type LogOptions,
  type ObservedInputEntry,
  type OpenSessionRequest,
  type Participant,
  type PendingContextMeta,
  type SessionInputMeta,
  type SessionRequestRecord,
  type SessionRequestState,
  type SessionSnapshot,
  type TurnIndexInfo,
} from './log.js';

import { MIN_READER_VERSION, SCHEMA_VERSION } from './schema-version.js';

export { MIN_READER_VERSION, SCHEMA_VERSION };

/** Row stored in `aio_schema_meta` (singleton row `id = 1`). */
export interface SchemaMeta {
  schemaVersion: number;
  minReaderVersion: number;
  writtenBy: string;
  updatedAt: number;
}

/** Valid SQLite `PRAGMA wal_checkpoint(...)` modes. */
export type SqliteCheckpointMode = 'PASSIVE' | 'TRUNCATE' | 'RESTART' | 'FULL';

const CHECKPOINT_MODES = new Set<SqliteCheckpointMode>(['PASSIVE', 'TRUNCATE', 'RESTART', 'FULL']);

/**
 * Thrown during `SqliteSessionLog` startup when the database's `aio_schema_meta.min_reader_version`
 * exceeds this binary's `schemaVersion` (TS-7). Zero bytes are written before this error is raised.
 */
export class SchemaIncompatibleError extends Error {
  override name = 'SchemaIncompatibleError';
  readonly code = 'incompatible_schema' as const;
  constructor(
    readonly minReaderVersion: number,
    readonly readerSchemaVersion: number,
    readonly dbSchemaVersion: number,
    message = `database requires schema reader version >= ${minReaderVersion} (db schema_version=${dbSchemaVersion}), but this binary supports up to ${readerSchemaVersion}`,
  ) {
    super(message);
  }
}

export interface SqliteLogOptions extends LogOptions {
  /** File path, or `:memory:` (default). */
  path?: string;
  /** Override `SCHEMA_VERSION` for this connection (primarily for migration compatibility tests). */
  schemaVersion?: number;
  /** Override `MIN_READER_VERSION` for this connection (primarily for migration compatibility tests). */
  minReaderVersion?: number;
  /** Writer identifier recorded in `aio_schema_meta.written_by`. */
  writtenBy?: string;
  /** Optional logger for one-time v4 index backfill notifications. */
  log?: (level: 'debug' | 'info' | 'warn' | 'error', msg: string) => void;
  /** Optional callback notified when a single corrupt session/row is skipped during v4 startup catch-up/backfill. */
  onRestoreFailure?: (failure: RestoreFailure) => void;
  /** Outermost commits before scheduling a deferred `PASSIVE` WAL checkpoint (default `500`, `0` disables). */
  walCheckpointCommits?: number;
  /** WAL file size in bytes before scheduling a deferred `PASSIVE` checkpoint (default `4 MiB`, `0` disables). */
  walCheckpointBytes?: number;
}

const V4_TABLES_DDL = `
  CREATE TABLE IF NOT EXISTS session_heads (
    session_key          TEXT PRIMARY KEY,
    head_seq             INTEGER NOT NULL,
    snapshot_seq         INTEGER NOT NULL DEFAULT 0,
    snapshot_json        TEXT,
    has_active_turn      INTEGER NOT NULL DEFAULT 0,
    has_pending_requests INTEGER NOT NULL DEFAULT 0,
    has_queued_inputs    INTEGER NOT NULL DEFAULT 0,
    has_checked          INTEGER NOT NULL DEFAULT 0,
    checked_seq          INTEGER NOT NULL DEFAULT 0,
    lane_ctx_seq         INTEGER NOT NULL DEFAULT 0,
    lane_ctx_json        TEXT,
    updated_at           INTEGER NOT NULL DEFAULT 0
  ) WITHOUT ROWID;

  CREATE INDEX IF NOT EXISTS idx_session_heads_active
    ON session_heads(session_key)
    WHERE has_active_turn = 1 OR has_pending_requests = 1 OR has_queued_inputs = 1;

  CREATE INDEX IF NOT EXISTS idx_session_heads_stale
    ON session_heads(session_key)
    WHERE snapshot_seq < head_seq OR lane_ctx_seq < head_seq;

  CREATE TABLE IF NOT EXISTS session_inputs (
    session_key          TEXT NOT NULL,
    input_id             TEXT NOT NULL,
    has_dispatched       INTEGER NOT NULL DEFAULT 0,
    queue_first_seq      INTEGER,
    queue_first_ts       INTEGER,
    queue_record_seq     INTEGER,
    queue_admissions     INTEGER NOT NULL DEFAULT 0,
    has_observe          INTEGER NOT NULL DEFAULT 0,
    observe_first_seq    INTEGER,
    observe_last_seq     INTEGER,
    observe_content_hash TEXT,
    observe_is_history   INTEGER NOT NULL DEFAULT 0,
    was_handed           INTEGER NOT NULL DEFAULT 0,
    is_watched           INTEGER NOT NULL DEFAULT 0,
    is_external          INTEGER NOT NULL DEFAULT 0,
    is_group             INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY (session_key, input_id)
  ) WITHOUT ROWID;

  CREATE INDEX IF NOT EXISTS idx_session_inputs_observe
    ON session_inputs(session_key, observe_first_seq)
    WHERE has_observe = 1;

  CREATE TABLE IF NOT EXISTS session_requests (
    session_key      TEXT NOT NULL,
    turn_key         TEXT NOT NULL,
    request_id       TEXT NOT NULL,
    state            TEXT NOT NULL,
    opened_seq       INTEGER NOT NULL,
    resolved_seq     INTEGER,
    latest_seq       INTEGER NOT NULL,
    audience         TEXT,
    decision_json    TEXT,
    by_json          TEXT,
    reason           TEXT,
    allow_session_as TEXT,
    secret           INTEGER NOT NULL DEFAULT 0,
    title            TEXT,
    fingerprint_json TEXT,
    resume_hint      TEXT,
    resolved_ts      INTEGER,
    PRIMARY KEY (session_key, turn_key, request_id)
  ) WITHOUT ROWID;

  CREATE INDEX IF NOT EXISTS idx_session_requests_by_req_open
    ON session_requests(request_id, session_key)
    WHERE state = 'open';

  CREATE INDEX IF NOT EXISTS idx_session_requests_by_req
    ON session_requests(request_id, session_key);

  CREATE INDEX IF NOT EXISTS idx_session_requests_session_req_latest
    ON session_requests(session_key, request_id, latest_seq DESC);

  CREATE INDEX IF NOT EXISTS idx_session_requests_session_open
    ON session_requests(session_key, opened_seq, audience)
    WHERE state = 'open';

  CREATE TABLE IF NOT EXISTS session_turns (
    session_key    TEXT NOT NULL,
    turn_id        TEXT NOT NULL,
    opened_seq     INTEGER NOT NULL,
    status         TEXT,
    native_turn_id TEXT,
    PRIMARY KEY (session_key, turn_id)
  ) WITHOUT ROWID;

  CREATE INDEX IF NOT EXISTS idx_session_turns_native
    ON session_turns(session_key, native_turn_id)
    WHERE native_turn_id IS NOT NULL;

  CREATE TABLE IF NOT EXISTS aio_fast_start_meta (
    id            INTEGER PRIMARY KEY CHECK (id = 1),
    backfilled_at INTEGER NOT NULL
  );
`;

const V4_TRIGGERS_DDL = `
  CREATE TRIGGER IF NOT EXISTS aio_events_after_insert
  AFTER INSERT ON events
  BEGIN
    INSERT INTO session_heads (session_key, head_seq, updated_at)
    VALUES (NEW.session_key, NEW.seq, 0)
    ON CONFLICT(session_key) DO UPDATE SET
      head_seq = MAX(session_heads.head_seq, excluded.head_seq);
  END;

  CREATE TRIGGER IF NOT EXISTS aio_snapshots_after_insert
  AFTER INSERT ON snapshots
  BEGIN
    INSERT INTO session_heads (session_key, head_seq, snapshot_seq, snapshot_json)
    VALUES (NEW.session_key, NEW.seq, 0, NULL)
    ON CONFLICT(session_key) DO UPDATE SET
      head_seq = MAX(session_heads.head_seq, excluded.head_seq),
      snapshot_seq = 0,
      snapshot_json = NULL;
  END;

  CREATE TRIGGER IF NOT EXISTS aio_snapshots_after_update
  AFTER UPDATE ON snapshots
  BEGIN
    UPDATE session_heads
    SET head_seq = MAX(head_seq, NEW.seq),
        snapshot_seq = 0,
        snapshot_json = NULL
    WHERE session_key = NEW.session_key;
  END;
`;

function emptyLaneContext(): LaneContextSnapshot {
  return {
    hasDispatched: false,
    pendingCtx: [],
    ctxDropped: 0,
    ctxSeen: { any: false, external: false, group: false },
    people: [],
    awayToldBefore: false,
    observeDecl: null,
    turnStart: null,
    lastTurnStartSeq: 0,
  };
}

function noteParticipant(people: Participant[], input: InputRecord): void {
  const c = input.channelContext;
  if (!c || typeof c !== 'object') return;
  const userId = c.senderId;
  if (typeof userId !== 'string' || !userId || input.origin.self) return;
  const channel = input.origin.adapter;
  const idx = people.findIndex((p) => p.channel === channel && p.userId === userId);
  const prior = idx >= 0 ? people[idx] : undefined;
  const name = typeof c.senderName === 'string' && c.senderName ? c.senderName : prior?.name;
  const principal = input.origin.principal?.id ?? prior?.principal;
  const isBot =
    typeof c.senderIsBot === 'boolean'
      ? c.senderIsBot
      : input.origin.kind === 'agent' || input.origin.kind === 'system'
        ? true
        : prior?.isBot;
  const conversationId = typeof c.conversationId === 'string' ? c.conversationId : prior?.conversationId;
  if (idx >= 0) people.splice(idx, 1);
  people.push({
    channel,
    userId,
    ...(name ? { name } : {}),
    ...(principal ? { principal } : {}),
    ...(isBot ? { isBot } : {}),
    ...(conversationId ? { conversationId } : {}),
  });
  while (people.length > PARTICIPANTS_MAX) people.shift();
}

interface RawInputRow {
  input_id: string;
  has_dispatched: number;
  queue_first_seq: number | null;
  queue_first_ts: number | null;
  queue_record_seq: number | null;
  queue_admissions: number;
  has_observe: number;
  observe_first_seq: number | null;
  observe_last_seq: number | null;
  observe_content_hash: string | null;
  observe_is_history: number;
  was_handed: number;
  is_watched: number;
  is_external: number;
  is_group: number;
}

function toInputMeta(r: RawInputRow): SessionInputMeta {
  return {
    inputId: r.input_id,
    hasDispatched: r.has_dispatched === 1,
    queueFirstSeq: r.queue_first_seq,
    queueFirstTs: r.queue_first_ts,
    queueRecordSeq: r.queue_record_seq,
    queueAdmissions: r.queue_admissions,
    hasObserve: r.has_observe === 1,
    observeFirstSeq: r.observe_first_seq,
    observeLastSeq: r.observe_last_seq,
    observeContentHash: r.observe_content_hash,
    observeIsHistory: r.observe_is_history === 1,
    wasHanded: r.was_handed === 1,
    isWatched: r.is_watched === 1,
    isExternal: r.is_external === 1,
    isGroup: r.is_group === 1,
  };
}

interface RawRequestRow {
  session_key: string;
  turn_key: string;
  request_id: string;
  state: string;
  opened_seq: number;
  resolved_seq: number | null;
  latest_seq: number;
  audience: string | null;
  decision_json: string | null;
  by_json: string | null;
  reason: string | null;
  allow_session_as: string | null;
  secret: number;
  title: string | null;
  fingerprint_json: string | null;
  resume_hint: string | null;
  resolved_ts: number | null;
}

function toRequestRecord(r: RawRequestRow): SessionRequestRecord {
  return {
    sessionKey: r.session_key,
    turnKey: r.turn_key,
    requestId: r.request_id,
    state: r.state as SessionRequestState,
    openedSeq: r.opened_seq,
    resolvedSeq: r.resolved_seq,
    latestSeq: r.latest_seq,
    audience: (r.audience as SessionEvent['audience'] | null) ?? null,
    decision: r.decision_json !== null ? (JSON.parse(r.decision_json) as Decision) : null,
    by: r.by_json !== null ? (JSON.parse(r.by_json) as BodyOf<'request.resolved'>['by']) : null,
    reason: r.reason,
    allowSessionAs: r.allow_session_as === 'allow_once' ? 'allow_once' : null,
    secret: r.secret === 1,
    title: r.title,
    fingerprintJson: r.fingerprint_json,
    resumeHint: r.resume_hint,
    resolvedTs: r.resolved_ts,
  };
}

interface V4Statements {
  headGet: StatementSync;
  headUpsert: StatementSync;
  headRestoreAfterCompact: StatementSync;
  headChecked: StatementSync;
  headSessions: StatementSync;
  headAll: StatementSync;
  headActive: StatementSync;
  headStale: StatementSync;
  inputGet: StatementSync;
  inputFlags: StatementSync;
  inputWasHanded: StatementSync;
  inputMarkHanded: StatementSync;
  inputSeqs: StatementSync;
  inputUpsertWithRec: StatementSync;
  inputUpsertNoRec: StatementSync;
  inputObserved: StatementSync;
  reqOpen: StatementSync;
  reqOpenIfAbsent: StatementSync;
  reqResolve: StatementSync;
  reqTitle: StatementSync;
  reqCloseTurn: StatementSync;
  reqCloseOne: StatementSync;
  reqByReqOpen: StatementSync;
  reqByReq: StatementSync;
  reqBySessionTurnReq: StatementSync;
  reqBySessionReqLatest: StatementSync;
  reqBySessionReqLatestResolved: StatementSync;
  reqByTurn: StatementSync;
  reqByTurnAfter: StatementSync;
  reqSessionOpen: StatementSync;
  turnOpen: StatementSync;
  turnOpenIfAbsent: StatementSync;
  turnComplete: StatementSync;
  turnGet: StatementSync;
  turnOpenList: StatementSync;
  turnNative: StatementSync;
  eventBySeq: StatementSync;
  metaGet: StatementSync;
  metaSet: StatementSync;
}

interface DirtyHead {
  seq: number;
  fold: SessionSnapshot;
  ctx: LaneContextSnapshot;
  hasChecked: boolean;
}

interface V4UndoEntry {
  fold: SessionSnapshot | undefined;
  ctx: LaneContextSnapshot | undefined;
  dirtyHead?: DirtyHead | undefined;
}

interface InputFlagsLookup {
  wasHanded(inputId: string): boolean;
  flags(inputId: string): { isWatched: boolean; isExternal: boolean; isGroup: boolean } | undefined;
}

function applyLaneContextEvent(
  ctx: LaneContextSnapshot,
  e: SessionEvent,
  lookup: InputFlagsLookup,
  activeTurn: string | undefined,
): string[] {
  const b = e.body;
  const newlyHanded: string[] = [];
  if (b.t === 'input.admitted') {
    if (b.disposition !== 'observe_only') ctx.hasDispatched = true;
    if (b.input) {
      noteParticipant(ctx.people, b.input);
      const chCtx = b.input.channelContext;
      if (b.disposition === 'observe_only' && chCtx?.watchMode !== 'digest') {
        const id = b.input.inputId;
        const sentAt = typeof chCtx?.sentAt === 'number' ? chCtx.sentAt : undefined;
        const isExt = isExternalInput(b.input, e.sessionKey);
        const isGrp = isGroupInput(b.input);
        const idx = ctx.pendingCtx.findIndex((p) => p.inputId === id);
        if (idx >= 0) {
          const prior = ctx.pendingCtx[idx]!;
          ctx.pendingCtx[idx] = {
            inputId: id,
            seq: e.seq,
            handId: prior.handId,
            revised: prior.revised,
            ...(sentAt !== undefined ? { sentAt } : {}),
            ...(isExt ? { isExternal: true } : {}),
            ...(isGrp ? { isGroup: true } : {}),
          };
        } else {
          const revised = lookup.wasHanded(id);
          const entry: PendingContextMeta = {
            inputId: id,
            seq: e.seq,
            handId: revised ? `${id}@${e.seq}` : id,
            revised,
            ...(sentAt !== undefined ? { sentAt } : {}),
            ...(isExt ? { isExternal: true } : {}),
            ...(isGrp ? { isGroup: true } : {}),
          };
          let at = -1;
          if (chCtx?.history !== undefined && sentAt !== undefined) {
            for (let i = 0; i < ctx.pendingCtx.length; i++) {
              const u = ctx.pendingCtx[i]!.sentAt;
              if (typeof u === 'number' && u > sentAt) {
                at = i;
                break;
              }
            }
          }
          if (at < 0) ctx.pendingCtx.push(entry);
          else ctx.pendingCtx.splice(at, 0, entry);
          while (ctx.pendingCtx.length > CONTEXT_DEFAULTS.maxItems) {
            ctx.pendingCtx.shift();
            ctx.ctxDropped++;
          }
        }
      }
    }
  } else if (b.t === 'turn.started' || b.t === 'turn.adopted') {
    if (activeTurn !== b.turnId) return newlyHanded;
    ctx.awayToldBefore = false;
    ctx.lastTurnStartSeq = e.seq;
    if (!ctx.turnStart || ctx.turnStart.turnId !== b.turnId) {
      ctx.turnStart = { turnId: b.turnId, seq: e.seq };
    }
    const ids = new Set(b.inputIds);
    let last = -1;
    for (let i = 0; i < ctx.pendingCtx.length; i++) {
      if (ids.has(ctx.pendingCtx[i]!.handId)) last = i;
    }
    if (last >= 0) {
      const taken = ctx.pendingCtx.slice(0, last + 1);
      ctx.pendingCtx = ctx.pendingCtx.slice(last + 1);
      for (const p of taken) {
        newlyHanded.push(p.inputId);
        if (ids.has(p.handId)) {
          ctx.ctxSeen.any = true;
          if (p.isExternal) ctx.ctxSeen.external = true;
          if (p.isGroup) ctx.ctxSeen.group = true;
        }
      }
    }
    if (last >= 0 || b.inputIds.some((id) => id.startsWith('ctxo_'))) {
      ctx.ctxDropped = 0;
    }
    for (const id of b.inputIds) {
      const f = lookup.flags(id);
      if (f?.isWatched) {
        ctx.ctxSeen.any = true;
        if (f.isExternal) ctx.ctxSeen.external = true;
        if (f.isGroup) ctx.ctxSeen.group = true;
      }
    }
  } else if (b.t === 'turn.completed') {
    if (ctx.turnStart?.turnId === b.turnId) ctx.turnStart = null;
  } else if (b.t === 'notice') {
    if (b.code === 'executor_away') ctx.awayToldBefore = true;
  } else if (b.t === 'session.bound') {
    // What the binding that holds the session declares (decision 68): a later binding without a terminal clears it.
    const next = nextBoundDeclaration(ctx.observeDecl ? { observe: ctx.observeDecl, ...(ctx.observeGen !== undefined ? { generation: ctx.observeGen } : {}) } : undefined, e.generation, b.observe);
    ctx.observeDecl = next?.observe ?? null;
    if (next) ctx.observeGen = next.generation;
    else delete ctx.observeGen;
  }
  return newlyHanded;
}

function readMetaFromDb(db: DatabaseSync): SchemaMeta | null {
  const table = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'aio_schema_meta'")
    .get() as { name?: string } | undefined;
  if (!table) return null;
  const row = db
    .prepare('SELECT schema_version, min_reader_version, written_by, updated_at FROM aio_schema_meta WHERE id = 1')
    .get() as
    | {
        schema_version: number;
        min_reader_version: number;
        written_by: string;
        updated_at: number;
      }
    | undefined;
  if (!row) return null;
  return {
    schemaVersion: Number(row.schema_version),
    minReaderVersion: Number(row.min_reader_version),
    writtenBy: String(row.written_by),
    updatedAt: Number(row.updated_at),
  };
}

/**
 * Read `aio_schema_meta` from an existing SQLite database without writing any main-DB pages or
 * WAL/SHM sidecar files (TS-5, TS-7). Returns `null` when the file or metadata table does not exist.
 */
export function readSchemaMeta(dbPath: string): SchemaMeta | null {
  if (!dbPath || dbPath === ':memory:' || !existsSync(dbPath)) return null;
  let resolved: string;
  try {
    resolved = realpathSync(dbPath);
  } catch {
    resolved = resolve(dbPath);
  }
  // When no live `-wal` exists, opening with `immutable=1` prevents SQLite from creating `-wal`/`-shm`
  // sidecars on WAL-mode databases. When a `-wal` sidecar exists, open read-only so uncheckpointed
  // WAL frames are visible without writing new frames.
  const hasWal = existsSync(`${resolved}-wal`);
  const target = hasWal ? resolved : `${pathToFileURL(resolved).href}?mode=ro&immutable=1`;
  const db = new DatabaseSync(target, { readOnly: true });
  try {
    if (hasWal) db.exec('PRAGMA busy_timeout = 5000;');
    return readMetaFromDb(db);
  } finally {
    db.close();
  }
}

function isSystemTempDir(dir: string): boolean {
  const norm = resolve(dir);
  const candidates = new Set<string>([resolve(tmpdir())]);
  try {
    candidates.add(realpathSync(tmpdir()));
  } catch {
    // ignore
  }
  return candidates.has(norm);
}

/** How `snapshotSqliteFile` took its copy: a file clone under a pinned read, or SQLite's page-by-page backup. */
export type SqliteSnapshotMethod = 'clone' | 'backup';

export interface SqliteSnapshotResult {
  bytes: number;
  durationMs: number;
  method: SqliteSnapshotMethod;
  /** Why the clone was not used, when `method` is `backup` on a live (WAL) database. */
  cloneError?: string;
}

/**
 * Take a consistent online SQLite snapshot of `srcPath` into `destPath` without writing to `srcPath`.
 *
 * On a live WAL database (a `-wal` / `-shm` sidecar exists) it first tries a file clone: a read-only
 * connection pins a read transaction, and the main file and its `-wal` are copied with
 * `copyFile(COPYFILE_FICLONE)` (a reflink where the filesystem has them, `copy_file_range` otherwise,
 * which NFS 4.2 runs on the server) while it is held. Pinned, no checkpoint can move past the pinned
 * frame and the WAL cannot restart under it, so every page the main file could change during the copy
 * is also in the copied WAL; SQLite's own WAL recovery on the copy keeps exactly the complete commits
 * (the pinned state, or a later one). The copy is then opened, its WAL folded in, and its schema
 * metadata compared with what the pinned read saw; anything unexpected falls back to the backup.
 *
 * Otherwise (no sidecar: nobody has the database open, or the clone failed) it uses `node:sqlite`
 * `backup()` with `rate: 0x7fffffff` (the whole database in one step under one read snapshot), opening
 * a database without sidecars via `file:...?mode=ro&immutable=1` so SQLite never creates sidecars in
 * the live directory. Leaves `srcPath`'s bytes and mtime untouched and atomically renames the `0600`
 * temp file into `destPath`.
 */
export async function snapshotSqliteFile(
  srcPath: string,
  destPath: string,
  opts: { method?: 'auto' | 'backup' } = {},
): Promise<SqliteSnapshotResult> {
  if (typeof destPath !== 'string' || destPath.trim().length === 0) {
    throw new RangeError('snapshot destination path must be a non-empty string');
  }
  if (destPath.includes('\0')) {
    throw new RangeError('snapshot destination path must not contain NUL bytes');
  }
  let src = resolve(srcPath);
  try {
    src = realpathSync(src);
  } catch {
    // keep resolved path if realpath fails
  }
  const target = resolve(destPath);
  const parentDir = dirname(target);
  mkdirSync(parentDir, { recursive: true, mode: 0o700 });
  if (parentDir !== dirname(parentDir) && !isSystemTempDir(parentDir)) {
    try {
      chmodSync(parentDir, 0o700);
    } catch {
      // ignore chmod failure on non-owned parent dirs
    }
  }
  const hasWalSidecars = existsSync(`${src}-wal`) || existsSync(`${src}-shm`);
  const startedAt = Date.now();
  let cloneError: string | undefined;
  if (hasWalSidecars && opts.method !== 'backup') {
    try {
      await cloneSqliteSnapshot(src, target, parentDir);
      const bytes = statSync(target).size;
      return { bytes, durationMs: Math.max(0, Date.now() - startedAt), method: 'clone' };
    } catch (err) {
      cloneError = err instanceof Error ? err.message : String(err);
    }
  }
  await backupSqliteSnapshot(src, target, parentDir, hasWalSidecars);
  const bytes = statSync(target).size;
  return {
    bytes,
    durationMs: Math.max(0, Date.now() - startedAt),
    method: 'backup',
    ...(cloneError !== undefined ? { cloneError } : {}),
  };
}

function snapshotTempBase(parentDir: string): string {
  return join(parentDir, `.aio-snap-${process.pid}-${Date.now()}-${randomBytes(4).toString('hex')}`);
}

function removeQuietly(...paths: string[]): void {
  for (const p of paths) {
    try {
      rmSync(p, { force: true });
    } catch {
      // ignore cleanup failure
    }
  }
}

async function cloneSqliteSnapshot(src: string, target: string, parentDir: string): Promise<void> {
  const tmpDb = `${snapshotTempBase(parentDir)}.sqlite`;
  const sidecars = [`${tmpDb}-wal`, `${tmpDb}-shm`, `${tmpDb}-journal`];
  let pinnedMeta: SchemaMeta | null;
  try {
    const live = new DatabaseSync(src, { readOnly: true });
    try {
      live.exec('PRAGMA busy_timeout = 5000;');
      live.exec('BEGIN');
      // The first read takes the WAL read lock: from here no checkpoint moves past this snapshot.
      pinnedMeta = readMetaFromDb(live);
      await copyFileAsync(src, tmpDb, fsConstants.COPYFILE_FICLONE);
      if (existsSync(`${src}-wal`)) await copyFileAsync(`${src}-wal`, `${tmpDb}-wal`, fsConstants.COPYFILE_FICLONE);
    } finally {
      try {
        live.exec('ROLLBACK');
      } catch {
        // no transaction left to end
      }
      live.close();
    }
    for (const p of [tmpDb, `${tmpDb}-wal`]) {
      if (existsSync(p)) chmodSync(p, 0o600);
    }
    // Recover the copy (its own WAL, never the live one) and fold the WAL in: one self-contained file.
    const copy = new DatabaseSync(tmpDb);
    try {
      copy.exec('PRAGMA busy_timeout = 5000;');
      copy.exec('PRAGMA wal_checkpoint(TRUNCATE);');
      const copiedMeta = readMetaFromDb(copy);
      if (JSON.stringify(copiedMeta) !== JSON.stringify(pinnedMeta)) {
        throw new Error('the cloned copy does not read as the live database did');
      }
    } finally {
      copy.close();
    }
    removeQuietly(...sidecars);
    renameSync(tmpDb, target);
  } catch (err) {
    removeQuietly(tmpDb, ...sidecars);
    throw err;
  }
}

async function backupSqliteSnapshot(src: string, target: string, parentDir: string, hasWalSidecars: boolean): Promise<void> {
  const openTarget = hasWalSidecars ? src : `${pathToFileURL(src).href}?mode=ro&immutable=1`;
  const tmpTarget = `${snapshotTempBase(parentDir)}.tmp`;
  const db = new DatabaseSync(openTarget, { readOnly: true });
  try {
    if (hasWalSidecars) {
      db.exec('PRAGMA busy_timeout = 5000;');
    }
    await sqliteBackup(db, tmpTarget, { rate: 0x7fffffff });
    chmodSync(tmpTarget, 0o600);
    renameSync(tmpTarget, target);
  } catch (err) {
    removeQuietly(tmpTarget);
    throw err;
  } finally {
    try {
      db.close();
    } catch {
      // ignore close failure
    }
  }
}

/**
 * Durable log on `node:sqlite` (built into Node 22.5+/24). Only durable events are
 * written; ephemeral ones stay in the in-memory ring. `compact()` folds old events
 * into a stored snapshot so readers behind the floor get a snapshot instead.
 */
export class SqliteSessionLog extends BaseSessionLog {
  readonly db: DatabaseSync;
  readonly schemaVersion: number;
  readonly minReaderVersion: number;
  /** Schema metadata present in the DB before this instance opened/migrated it (0/0 for fresh DB). */
  readonly schemaBefore: { schemaVersion: number; minReaderVersion: number };
  /** True if opening this DB bumped schema_version, min_reader_version, or ran v4 backfill. */
  readonly schemaMigrated: boolean;
  /** Duration in milliseconds of schema metadata update + v4 initialization/backfill on open. */
  readonly schemaMigrationMs: number;
  private readonly logFn: SqliteLogOptions['log'];
  private readonly onRestoreFailure: SqliteLogOptions['onRestoreFailure'];
  private q: {
    insert: StatementSync;
    eventBySeq: StatementSync;
    range: StatementSync;
    rangeMatching: StatementSync;
    rangeRetention: StatementSync;
    before: StatementSync;
    blockNotices: StatementSync;
    anyChecked: StatementSync;
    upTo: StatementSync;
    snapGet: StatementSync;
    snapSeq: StatementSync;
    snapPut: StatementSync;
    del: StatementSync;
    sessions: StatementSync;
  };
  /** Prepared v4 fast-start statements; strictly `undefined` when `schemaVersion < 4`. */
  private q4: V4Statements | undefined;
  /** Durable-only folded snapshots per session (never tainted by ephemeral deltas). */
  private readonly durableFolds = new Map<string, SessionSnapshot>();
  /** Durable-only bounded lane context per session. */
  private readonly laneCtxs = new Map<string, LaneContextSnapshot>();
  /** Undo frames mirroring `BaseSessionLog.frames` for rollback-safe `durableFolds` / `laneCtxs`. */
  private readonly v4Frames: Map<string, V4UndoEntry>[] = [];
  /** Sessions verified to have no U20 checked events in SQLite (invalidated if a checked event is appended). */
  private readonly cleanSessions = new Set<string>();
  /** Depth of `transaction` calls in progress (names their savepoints). */
  private savepoints = 0;
  /** Coalesced `session_heads` updates deferred until outermost commit or SQL read. */
  private readonly dirtyHeads = new Map<string, DirtyHead>();
  private readonly dbPath: string;
  private readonly walCheckpointCommits: number;
  private readonly walCheckpointBytes: number;
  private commitsSinceCheckpoint = 0;
  private checkpointTimer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;

  /** Optional v4 fast-index methods (assigned ONLY when `this.schemaVersion >= 4`). */
  activeSessions?: (prefix?: string) => ActiveSessionEntry[];
  hasInput?: (sessionKey: string, inputId: string) => SessionInputMeta | undefined;
  inputMeta?: (sessionKey: string, inputIds: readonly string[]) => Map<string, SessionInputMeta>;
  observedInputs?: (sessionKey: string) => ObservedInputEntry[];
  locateRequestSessions?: (requestId: string, opts?: { openOnly?: boolean }) => string[];
  lookupRequest?: (ref: { sessionKey: string; requestId: string; turnKey?: string; resolvedOnly?: boolean }) => SessionRequestRecord | undefined;
  turnRequests?: (sessionKey: string, turnKey: string, opts?: { resolvedAfterSeq?: number }) => SessionRequestRecord[];
  openSessionRequests?: (sessionKey: string) => OpenSessionRequest[];
  turnStatus?: (sessionKey: string, turnId: string) => TurnIndexInfo | undefined;
  hasNativeTurn?: (sessionKey: string, nativeTurnId: string) => boolean;
  laneContext?: (sessionKey: string) => LaneContextSnapshot;
  readBySeqs?: (sessionKey: string, seqs: readonly number[]) => SessionEvent[];

  constructor(opts: SqliteLogOptions = {}) {
    super(opts);
    this.logFn = opts.log;
    this.onRestoreFailure = opts.onRestoreFailure;
    const schemaVersion = opts.schemaVersion ?? SCHEMA_VERSION;
    const minReaderVersion = opts.minReaderVersion ?? MIN_READER_VERSION;
    const writtenBy = opts.writtenBy ?? 'aio-session';
    if (!Number.isInteger(schemaVersion) || schemaVersion < 1) {
      throw new RangeError(`schemaVersion must be a positive integer, got ${schemaVersion}`);
    }
    if (!Number.isInteger(minReaderVersion) || minReaderVersion < 1 || minReaderVersion > schemaVersion) {
      throw new RangeError(`minReaderVersion must be an integer in [1, ${schemaVersion}], got ${minReaderVersion}`);
    }
    this.schemaVersion = schemaVersion;
    this.minReaderVersion = minReaderVersion;

    const dbPath = opts.path ?? ':memory:';
    this.dbPath = dbPath;
    this.walCheckpointCommits = opts.walCheckpointCommits ?? 500;
    this.walCheckpointBytes = opts.walCheckpointBytes ?? 4 * 1024 * 1024;
    // Pre-open read-only compatibility gate (TS-7): refuse incompatible DBs before touching RW handles or WAL sidecars.
    if (dbPath !== ':memory:' && existsSync(dbPath)) {
      const preMeta = readSchemaMeta(dbPath);
      if (preMeta && preMeta.minReaderVersion > schemaVersion) {
        throw new SchemaIncompatibleError(preMeta.minReaderVersion, schemaVersion, preMeta.schemaVersion);
      }
    }

    this.db = new DatabaseSync(dbPath);
    try {
      this.db.exec('PRAGMA busy_timeout = 5000;');
      // In-handle fail-fast gate before WAL switch or any DDL/INSERT.
      const existingMeta = readMetaFromDb(this.db);
      if (existingMeta && existingMeta.minReaderVersion > schemaVersion) {
        throw new SchemaIncompatibleError(existingMeta.minReaderVersion, schemaVersion, existingMeta.schemaVersion);
      }
      this.schemaBefore = existingMeta
        ? { schemaVersion: existingMeta.schemaVersion, minReaderVersion: existingMeta.minReaderVersion }
        : { schemaVersion: 0, minReaderVersion: 0 };
      const migrationStart = Date.now();

      this.db.exec(`
        PRAGMA journal_mode = WAL;
        PRAGMA synchronous = NORMAL;
        CREATE TABLE IF NOT EXISTS events (
          session_key TEXT NOT NULL,
          seq INTEGER NOT NULL,
          json TEXT NOT NULL,
          PRIMARY KEY (session_key, seq)
        ) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS snapshots (
          session_key TEXT PRIMARY KEY,
          seq INTEGER NOT NULL,
          json TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS aio_schema_meta (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          schema_version INTEGER NOT NULL,
          min_reader_version INTEGER NOT NULL,
          written_by TEXT NOT NULL,
          updated_at INTEGER NOT NULL
        );
      `);

      if (dbPath !== ':memory:') {
        this.db.exec(`
          PRAGMA wal_autocheckpoint = 0;
          PRAGMA cache_size = -65536;
          PRAGMA temp_store = MEMORY;
        `);
      }

      // Monotonic schema metadata update (TS-7): never downgrade schema_version, min_reader_version, or user_version on step-back.
      const now = Date.now();
      this.db
        .prepare(
          `INSERT INTO aio_schema_meta (id, schema_version, min_reader_version, written_by, updated_at)
           VALUES (1, ?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             schema_version = MAX(aio_schema_meta.schema_version, excluded.schema_version),
             min_reader_version = MAX(aio_schema_meta.min_reader_version, excluded.min_reader_version),
             written_by = excluded.written_by,
             updated_at = excluded.updated_at`,
        )
        .run(schemaVersion, minReaderVersion, writtenBy, now);
      const currentMeta = readMetaFromDb(this.db);
      const uvRow = this.db.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined;
      const nextUserVersion = Math.max(Number(uvRow?.user_version ?? 0), currentMeta?.schemaVersion ?? schemaVersion);
      this.db.exec(`PRAGMA user_version = ${nextUserVersion};`);

      this.q = {
        insert: this.db.prepare('INSERT INTO events (session_key, seq, json) VALUES (?, ?, ?)'),
        eventBySeq: this.db.prepare('SELECT json FROM events WHERE session_key = ? AND seq = ?'),
        range: this.db.prepare('SELECT json FROM events WHERE session_key = ? AND seq > ? ORDER BY seq LIMIT ?'),
        rangeMatching: this.db.prepare('SELECT json FROM events WHERE session_key = ? AND seq > ? AND instr(json, ?) > 0 ORDER BY seq'),
        rangeRetention: this.db.prepare(
          `SELECT json FROM events WHERE session_key = ? AND seq > ?
           AND (instr(json, '"turn.started"') > 0 OR instr(json, '"turn.adopted"') > 0 OR instr(json, '"turn.completed"') > 0 OR instr(json, '"session.archived"') > 0)
           ORDER BY seq`,
        ),
        before: this.db.prepare('SELECT json FROM events WHERE session_key = ? AND seq < ? ORDER BY seq DESC LIMIT ?'),
        blockNotices: this.db.prepare(`SELECT json FROM events WHERE session_key = ? AND seq <= ?
          AND instr(json, '"blocked"') > 0 ORDER BY seq DESC`),
        anyChecked: this.db.prepare('SELECT 1 FROM events WHERE session_key = ? AND (json LIKE ? OR json LIKE ?) LIMIT 1'),
        upTo: this.db.prepare('SELECT json FROM events WHERE session_key = ? AND seq > ? AND seq <= ? ORDER BY seq'),
        snapGet: this.db.prepare('SELECT seq, json FROM snapshots WHERE session_key = ?'),
        snapSeq: this.db.prepare('SELECT seq FROM snapshots WHERE session_key = ?'),
        snapPut: this.db.prepare(
          'INSERT INTO snapshots (session_key, seq, json) VALUES (?, ?, ?) ON CONFLICT(session_key) DO UPDATE SET seq = excluded.seq, json = excluded.json',
        ),
        del: this.db.prepare('DELETE FROM events WHERE session_key = ? AND seq <= ?'),
        sessions: this.db.prepare('SELECT session_key FROM events UNION SELECT session_key FROM snapshots'),
      };

      // Strict schemaVersion >= 4 gate (TS-7): v3 compatibility mode runs zero v4 DDL/triggers/backfill/reads/writes.
      let v4Backfilled = false;
      if (this.schemaVersion >= 4) {
        v4Backfilled = this.initV4();
      }
      const afterMeta = this.getSchemaMeta();
      this.schemaMigrationMs = Math.max(0, Date.now() - migrationStart);
      this.schemaMigrated =
        v4Backfilled ||
        (this.schemaBefore.schemaVersion > 0 &&
          (afterMeta.schemaVersion > this.schemaBefore.schemaVersion ||
            afterMeta.minReaderVersion > this.schemaBefore.minReaderVersion));
    } catch (err) {
      try {
        this.db.close();
      } catch {
        // ignore close error while propagating startup failure
      }
      throw err;
    }
  }

  private initV4(): boolean {
    this.db.exec(V4_TABLES_DDL);
    const p = (sql: string) => this.db.prepare(sql);
    const reqCols =
      'session_key, turn_key, request_id, state, opened_seq, resolved_seq, latest_seq, audience, decision_json, by_json, reason, allow_session_as, secret, title, fingerprint_json, resume_hint, resolved_ts';
    const inputCols =
      'input_id, has_dispatched, queue_first_seq, queue_first_ts, queue_record_seq, queue_admissions, has_observe, observe_first_seq, observe_last_seq, observe_content_hash, observe_is_history, was_handed, is_watched, is_external, is_group';

    this.q4 = {
      headGet: p(
        'SELECT head_seq, snapshot_seq, snapshot_json, has_checked, checked_seq, lane_ctx_seq, lane_ctx_json FROM session_heads WHERE session_key = ?',
      ),
      headUpsert: p(`
        INSERT INTO session_heads (
          session_key, head_seq, snapshot_seq, snapshot_json,
          has_active_turn, has_pending_requests, has_queued_inputs,
          has_checked, checked_seq, lane_ctx_seq, lane_ctx_json, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(session_key) DO UPDATE SET
          head_seq = MAX(session_heads.head_seq, excluded.head_seq),
          snapshot_seq = excluded.snapshot_seq,
          snapshot_json = excluded.snapshot_json,
          has_active_turn = excluded.has_active_turn,
          has_pending_requests = excluded.has_pending_requests,
          has_queued_inputs = excluded.has_queued_inputs,
          has_checked = MAX(session_heads.has_checked, excluded.has_checked),
          checked_seq = MAX(session_heads.checked_seq, excluded.checked_seq),
          lane_ctx_seq = excluded.lane_ctx_seq,
          lane_ctx_json = excluded.lane_ctx_json,
          updated_at = excluded.updated_at
      `),
      headRestoreAfterCompact: p(`
        UPDATE session_heads
        SET snapshot_seq = ?,
            snapshot_json = ?,
            lane_ctx_json = ?,
            updated_at = ?
        WHERE session_key = ?
      `),
      headChecked: p('SELECT has_checked, checked_seq, head_seq FROM session_heads WHERE session_key = ?'),
      headSessions: p('SELECT session_key FROM session_heads'),
      headAll: p('SELECT session_key, head_seq AS head FROM session_heads'),
      headActive: p(
        'SELECT session_key, snapshot_json FROM session_heads WHERE has_active_turn = 1 OR has_pending_requests = 1 OR has_queued_inputs = 1',
      ),
      headStale: p(
        'SELECT session_key, head_seq, snapshot_seq, snapshot_json, has_checked, checked_seq, lane_ctx_seq, lane_ctx_json FROM session_heads WHERE snapshot_seq < head_seq OR lane_ctx_seq < head_seq',
      ),
      inputGet: p(`SELECT ${inputCols} FROM session_inputs WHERE session_key = ? AND input_id = ?`),
      inputFlags: p('SELECT is_watched, is_external, is_group FROM session_inputs WHERE session_key = ? AND input_id = ?'),
      inputWasHanded: p('SELECT was_handed FROM session_inputs WHERE session_key = ? AND input_id = ?'),
      inputMarkHanded: p('UPDATE session_inputs SET was_handed = 1 WHERE session_key = ? AND input_id = ?'),
      inputSeqs: p('SELECT queue_first_seq, queue_record_seq, queue_admissions, observe_first_seq, observe_last_seq FROM session_inputs WHERE session_key = ?'),
      inputUpsertWithRec: p(`
        INSERT INTO session_inputs (
          session_key, input_id,
          has_dispatched,
          queue_first_seq, queue_first_ts, queue_record_seq, queue_admissions,
          has_observe, observe_first_seq, observe_last_seq, observe_content_hash, observe_is_history,
          was_handed,
          is_watched, is_external, is_group
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)
        ON CONFLICT(session_key, input_id) DO UPDATE SET
          has_dispatched = MAX(session_inputs.has_dispatched, excluded.has_dispatched),
          queue_first_seq = CASE
            WHEN excluded.queue_first_seq IS NULL THEN session_inputs.queue_first_seq
            WHEN session_inputs.queue_first_seq IS NULL THEN excluded.queue_first_seq
            ELSE MIN(session_inputs.queue_first_seq, excluded.queue_first_seq)
          END,
          queue_first_ts = CASE
            WHEN excluded.queue_first_seq IS NULL THEN session_inputs.queue_first_ts
            WHEN session_inputs.queue_first_seq IS NULL THEN excluded.queue_first_ts
            ELSE session_inputs.queue_first_ts
          END,
          queue_record_seq = CASE
            WHEN excluded.queue_record_seq IS NULL THEN session_inputs.queue_record_seq
            WHEN session_inputs.queue_record_seq IS NULL OR excluded.queue_admissions = 0 THEN excluded.queue_record_seq
            ELSE session_inputs.queue_record_seq
          END,
          queue_admissions = session_inputs.queue_admissions + excluded.queue_admissions,
          has_observe = MAX(session_inputs.has_observe, excluded.has_observe),
          observe_first_seq = CASE
            WHEN excluded.observe_first_seq IS NULL THEN session_inputs.observe_first_seq
            WHEN session_inputs.observe_first_seq IS NULL THEN excluded.observe_first_seq
            ELSE MIN(session_inputs.observe_first_seq, excluded.observe_first_seq)
          END,
          observe_last_seq = CASE
            WHEN excluded.observe_last_seq IS NULL THEN session_inputs.observe_last_seq
            ELSE excluded.observe_last_seq
          END,
          observe_content_hash = CASE
            WHEN excluded.has_observe = 1 THEN COALESCE(excluded.observe_content_hash, session_inputs.observe_content_hash)
            ELSE session_inputs.observe_content_hash
          END,
          observe_is_history = MAX(session_inputs.observe_is_history, excluded.observe_is_history),
          is_watched = excluded.is_watched,
          is_external = excluded.is_external,
          is_group = excluded.is_group
      `),
      inputUpsertNoRec: p(`
        INSERT INTO session_inputs (
          session_key, input_id,
          has_dispatched,
          queue_first_seq, queue_first_ts, queue_record_seq, queue_admissions,
          has_observe, observe_first_seq, observe_last_seq, observe_content_hash, observe_is_history,
          was_handed,
          is_watched, is_external, is_group
        ) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?, NULL, NULL, 0, 0, 0, 0, 0)
        ON CONFLICT(session_key, input_id) DO UPDATE SET
          has_dispatched = MAX(session_inputs.has_dispatched, excluded.has_dispatched),
          queue_first_seq = CASE
            WHEN excluded.queue_first_seq IS NULL THEN session_inputs.queue_first_seq
            WHEN session_inputs.queue_first_seq IS NULL THEN excluded.queue_first_seq
            ELSE MIN(session_inputs.queue_first_seq, excluded.queue_first_seq)
          END,
          queue_first_ts = CASE
            WHEN excluded.queue_first_seq IS NULL THEN session_inputs.queue_first_ts
            WHEN session_inputs.queue_first_seq IS NULL THEN excluded.queue_first_ts
            ELSE session_inputs.queue_first_ts
          END,
          queue_admissions = session_inputs.queue_admissions + excluded.queue_admissions,
          has_observe = MAX(session_inputs.has_observe, excluded.has_observe),
          observe_first_seq = CASE
            WHEN excluded.observe_first_seq IS NULL THEN session_inputs.observe_first_seq
            WHEN session_inputs.observe_first_seq IS NULL THEN excluded.observe_first_seq
            ELSE MIN(session_inputs.observe_first_seq, excluded.observe_first_seq)
          END
      `),
      inputObserved: p(
        'SELECT input_id, observe_first_seq, observe_last_seq FROM session_inputs WHERE session_key = ? AND has_observe = 1 ORDER BY observe_first_seq ASC',
      ),
      reqOpen: p(`
        INSERT INTO session_requests (
          session_key, turn_key, request_id, state, opened_seq, resolved_seq, latest_seq,
          audience, decision_json, by_json, reason, allow_session_as, secret, title, fingerprint_json, resume_hint, resolved_ts
        ) VALUES (?, ?, ?, 'open', ?, NULL, ?, ?, NULL, NULL, NULL, ?, ?, ?, ?, NULL, NULL)
        ON CONFLICT(session_key, turn_key, request_id) DO UPDATE SET
          state = 'open',
          opened_seq = excluded.opened_seq,
          resolved_seq = NULL,
          latest_seq = excluded.latest_seq,
          audience = excluded.audience,
          decision_json = NULL,
          by_json = NULL,
          reason = NULL,
          allow_session_as = excluded.allow_session_as,
          secret = excluded.secret,
          title = excluded.title,
          fingerprint_json = excluded.fingerprint_json,
          resume_hint = NULL,
          resolved_ts = NULL
      `),
      reqOpenIfAbsent: p(`
        INSERT INTO session_requests (
          session_key, turn_key, request_id, state, opened_seq, resolved_seq, latest_seq,
          audience, decision_json, by_json, reason, allow_session_as, secret, title, fingerprint_json, resume_hint, resolved_ts
        ) VALUES (?, ?, ?, 'open', ?, NULL, ?, ?, NULL, NULL, NULL, ?, ?, ?, ?, NULL, NULL)
        ON CONFLICT(session_key, turn_key, request_id) DO NOTHING
      `),
      reqResolve: p(`
        INSERT INTO session_requests (
          session_key, turn_key, request_id, state, opened_seq, resolved_seq, latest_seq,
          audience, decision_json, by_json, reason, allow_session_as, secret, title, fingerprint_json, resume_hint, resolved_ts
        ) VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, NULL, 0, NULL, NULL, ?, ?)
        ON CONFLICT(session_key, turn_key, request_id) DO UPDATE SET
          state = excluded.state,
          resolved_seq = excluded.resolved_seq,
          latest_seq = MAX(session_requests.opened_seq, excluded.resolved_seq),
          decision_json = excluded.decision_json,
          by_json = excluded.by_json,
          reason = excluded.reason,
          resume_hint = excluded.resume_hint,
          resolved_ts = excluded.resolved_ts
        WHERE session_requests.resolved_seq IS NULL
      `),
      reqTitle: p('SELECT title FROM session_requests WHERE session_key = ? AND turn_key = ? AND request_id = ?'),
      reqCloseTurn: p("UPDATE session_requests SET state = 'closed' WHERE session_key = ? AND turn_key = ? AND state = 'open'"),
      reqCloseOne: p("UPDATE session_requests SET state = 'closed' WHERE session_key = ? AND turn_key = ? AND request_id = ? AND state = 'open'"),
      reqByReqOpen: p("SELECT DISTINCT session_key FROM session_requests WHERE request_id = ? AND state = 'open' LIMIT 2"),
      reqByReq: p('SELECT DISTINCT session_key FROM session_requests WHERE request_id = ? LIMIT 2'),
      reqBySessionTurnReq: p(`SELECT ${reqCols} FROM session_requests WHERE session_key = ? AND turn_key = ? AND request_id = ?`),
      reqBySessionReqLatest: p(`SELECT ${reqCols} FROM session_requests WHERE session_key = ? AND request_id = ? ORDER BY latest_seq DESC LIMIT 1`),
      reqBySessionReqLatestResolved: p(
        `SELECT ${reqCols} FROM session_requests WHERE session_key = ? AND request_id = ? AND resolved_seq IS NOT NULL ORDER BY latest_seq DESC LIMIT 1`,
      ),
      reqByTurn: p(`SELECT ${reqCols} FROM session_requests WHERE session_key = ? AND turn_key = ?`),
      reqByTurnAfter: p(
        `SELECT ${reqCols} FROM session_requests WHERE session_key = ? AND turn_key = ? AND resolved_seq IS NOT NULL AND resolved_seq > ?`,
      ),
      reqSessionOpen: p("SELECT request_id, turn_key, audience, opened_seq, fingerprint_json FROM session_requests WHERE session_key = ? AND state = 'open'"),
      turnOpen: p(`
        INSERT INTO session_turns (session_key, turn_id, opened_seq, status, native_turn_id)
        VALUES (?, ?, ?, NULL, ?)
        ON CONFLICT(session_key, turn_id) DO UPDATE SET
          opened_seq = CASE WHEN session_turns.opened_seq = 0 THEN excluded.opened_seq ELSE session_turns.opened_seq END,
          native_turn_id = COALESCE(session_turns.native_turn_id, excluded.native_turn_id)
      `),
      turnOpenIfAbsent: p(`
        INSERT INTO session_turns (session_key, turn_id, opened_seq, status, native_turn_id)
        VALUES (?, ?, ?, NULL, NULL)
        ON CONFLICT(session_key, turn_id) DO NOTHING
      `),
      turnComplete: p(`
        INSERT INTO session_turns (session_key, turn_id, opened_seq, status, native_turn_id)
        VALUES (?, ?, 0, ?, NULL)
        ON CONFLICT(session_key, turn_id) DO UPDATE SET
          status = excluded.status
      `),
      turnGet: p('SELECT turn_id, opened_seq, status, native_turn_id FROM session_turns WHERE session_key = ? AND turn_id = ?'),
      turnOpenList: p('SELECT turn_id FROM session_turns WHERE session_key = ? AND status IS NULL'),
      turnNative: p('SELECT 1 FROM session_turns WHERE session_key = ? AND native_turn_id = ? LIMIT 1'),
      eventBySeq: p('SELECT json FROM events WHERE session_key = ? AND seq = ?'),
      metaGet: p('SELECT backfilled_at FROM aio_fast_start_meta WHERE id = 1'),
      metaSet: p('INSERT OR REPLACE INTO aio_fast_start_meta (id, backfilled_at) VALUES (1, ?)'),
    };

    const metaRow = this.q4.metaGet.get() as { backfilled_at: number } | undefined;
    let backfilled = false;
    if (!metaRow) {
      backfilled = true;
      this.backfillV4();
    } else {
      this.db.exec(V4_TRIGGERS_DDL);
      this.catchUpStaleSessions();
    }

    // Bind optional fast-index methods ONLY when schemaVersion >= 4.
    this.activeSessions = (prefix?: string) => this.v4ActiveSessions(prefix);
    this.hasInput = (sessionKey: string, inputId: string) => this.v4HasInput(sessionKey, inputId);
    this.inputMeta = (sessionKey: string, inputIds: readonly string[]) => this.v4InputMeta(sessionKey, inputIds);
    this.observedInputs = (sessionKey: string) => this.v4ObservedInputs(sessionKey);
    this.locateRequestSessions = (requestId: string, opts?: { openOnly?: boolean }) => this.v4LocateRequestSessions(requestId, opts);
    this.lookupRequest = (ref: { sessionKey: string; requestId: string; turnKey?: string; resolvedOnly?: boolean }) => this.v4LookupRequest(ref);
    this.turnRequests = (sessionKey: string, turnKey: string, opts?: { resolvedAfterSeq?: number }) => this.v4TurnRequests(sessionKey, turnKey, opts);
    this.openSessionRequests = (sessionKey: string) => this.v4OpenSessionRequests(sessionKey);
    this.turnStatus = (sessionKey: string, turnId: string) => this.v4TurnStatus(sessionKey, turnId);
    this.hasNativeTurn = (sessionKey: string, nativeTurnId: string) => this.v4HasNativeTurn(sessionKey, nativeTurnId);
    this.laneContext = (sessionKey: string) => this.v4LaneContext(sessionKey);
    this.readBySeqs = (sessionKey: string, seqs: readonly number[]) => this.v4ReadBySeqs(sessionKey, seqs);
    return backfilled;
  }

  private applyV4TableWrites(
    q4: V4Statements,
    e: SessionEvent,
    activeTurnBefore: string | undefined,
    newlyHanded: readonly string[],
    titleLookup?: (turnKey: string, requestId: string) => string | null,
    onReqTitle?: (turnKey: string, requestId: string, title: string | null) => void,
  ): void {
    const b = e.body;
    const key = e.sessionKey;
    if (b.t === 'input.admitted') {
      const inputId = b.inputId ?? b.input?.inputId;
      if (typeof inputId !== 'string') return;
      const isDispatched = b.disposition !== 'observe_only' ? 1 : 0;
      const isQueue = b.disposition === 'queued' || b.disposition === 'new_turn';
      const isObserve = b.disposition === 'observe_only';
      const qFirstSeq = isQueue ? e.seq : null;
      const qFirstTs = isQueue ? (typeof e.ts === 'number' && Number.isFinite(e.ts) ? e.ts : 0) : null;
      const qAdmissions = isQueue && !b.edited ? 1 : 0;
      const obsFirstSeq = isObserve ? e.seq : null;
      if (b.input !== undefined) {
        const qRecordSeq = isQueue ? e.seq : null;
        const obsLastSeq = isObserve ? e.seq : null;
        const obsHash = isObserve ? observeContentHash(b.input) : null;
        const obsIsHistory = isObserve && b.input.channelContext?.history !== undefined ? 1 : 0;
        const watched = isWatchedInput(b.input) ? 1 : 0;
        const external = isExternalInput(b.input, key) ? 1 : 0;
        const group = isGroupInput(b.input) ? 1 : 0;
        q4.inputUpsertWithRec.run(
          key,
          inputId,
          isDispatched,
          qFirstSeq,
          qFirstTs,
          qRecordSeq,
          qAdmissions,
          isObserve ? 1 : 0,
          obsFirstSeq,
          obsLastSeq,
          obsHash,
          obsIsHistory,
          watched,
          external,
          group,
        );
      } else {
        q4.inputUpsertNoRec.run(key, inputId, isDispatched, qFirstSeq, qFirstTs, qAdmissions, isObserve ? 1 : 0, obsFirstSeq);
      }
    } else if (b.t === 'turn.started' || b.t === 'turn.adopted') {
      const nativeTurnId = b.nativeTurnId !== undefined && !b.turnId.startsWith('o:') ? b.nativeTurnId : null;
      q4.turnOpen.run(key, b.turnId, e.seq, nativeTurnId);
      for (const id of newlyHanded) {
        q4.inputMarkHanded.run(key, id);
      }
    } else if (b.t === 'turn.completed') {
      q4.turnComplete.run(key, b.turnId, b.status);
      q4.reqCloseTurn.run(key, b.turnId);
    } else if (b.t === 'request.opened') {
      const turnKey = e.turnId ?? activeTurnBefore ?? '';
      const allowSessionAs = b.resolver?.kind === 'human' && b.resolver.allowSessionAs === 'allow_once' ? 'allow_once' : null;
      const secret = b.questions?.some((q) => q.secret) ? 1 : 0;
      const fpJson = JSON.stringify(fingerprintOf(b, e.itemId));
      q4.reqOpen.run(key, turnKey, b.requestId, e.seq, e.seq, e.audience ?? null, allowSessionAs, secret, b.title, fpJson);
      onReqTitle?.(turnKey, b.requestId, b.title);
    } else if (b.t === 'request.resolved') {
      const turnKey = e.turnId ?? activeTurnBefore ?? '';
      const state: SessionRequestState =
        b.reason === 'expired_parked' || b.reason === 'expired_unparkable' ? b.reason : 'resolved';
      let resumeHint: string | null = null;
      if (state === 'expired_parked' || state === 'expired_unparkable') {
        const title =
          titleLookup !== undefined
            ? titleLookup(turnKey, b.requestId)
            : ((q4.reqTitle.get(key, turnKey, b.requestId) as { title: string | null } | undefined)?.title ?? null);
        resumeHint = buildResumeHint(key, title ?? undefined, state === 'expired_unparkable');
      }
      const decisionJson = b.decision !== null ? JSON.stringify(b.decision) : null;
      const byJson = JSON.stringify(b.by);
      const reason = b.reason ?? null;
      const resolvedTs = typeof e.ts === 'number' && Number.isFinite(e.ts) ? e.ts : null;
      q4.reqResolve.run(key, turnKey, b.requestId, state, e.seq, e.seq, e.audience ?? null, decisionJson, byJson, reason, resumeHint, resolvedTs);
    }
  }

  private reconcileSnapshotAtFloor(
    q4: V4Statements,
    sessionKey: string,
    snap: SessionSnapshot,
    ctx: LaneContextSnapshot,
  ): void {
    const floor = snap.seq;
    // Prune pending context entries whose rows were deleted by compaction at or below the floor.
    if (ctx.pendingCtx.length > 0) {
      ctx.pendingCtx = ctx.pendingCtx.filter((p) => p.seq > floor);
    }
    // Reconcile open requests against restoredSnap.pendingRequests.
    const livePending = new Set<string>();
    for (const req of snap.pendingRequests) {
      const meta = snap.pendingMeta?.[req.requestId];
      const turnKey = meta?.turnId ?? '';
      livePending.add(`${turnKey}\u0000${req.requestId}`);
      const allowSessionAs = req.resolver?.kind === 'human' && req.resolver.allowSessionAs === 'allow_once' ? 'allow_once' : null;
      const secret = req.questions?.some((q) => q.secret) ? 1 : 0;
      const fpJson = JSON.stringify(fingerprintOf(req, meta?.itemId));
      const audience = req.resolver ? (req.resolver.kind === 'human' || req.resolver.kind === 'host' ? 'approval' : 'status') : 'approval';
      q4.reqOpenIfAbsent.run(sessionKey, turnKey, req.requestId, floor, floor, audience, allowSessionAs, secret, req.title, fpJson);
    }
    const openRows = q4.reqSessionOpen.all(sessionKey) as { request_id: string; turn_key: string }[];
    for (const r of openRows) {
      if (!livePending.has(`${r.turn_key}\u0000${r.request_id}`)) {
        q4.reqCloseOne.run(sessionKey, r.turn_key, r.request_id);
      }
    }
    // Reconcile open turns against restoredSnap.turn.
    const openTurns = q4.turnOpenList.all(sessionKey) as { turn_id: string }[];
    for (const t of openTurns) {
      if (snap.turn?.turnId !== t.turn_id) {
        q4.turnComplete.run(sessionKey, t.turn_id, 'completed');
      }
    }
    if (snap.turn) {
      q4.turnOpenIfAbsent.run(sessionKey, snap.turn.turnId, floor);
      if (ctx.turnStart?.turnId !== snap.turn.turnId) {
        ctx.turnStart = { turnId: snap.turn.turnId, seq: floor };
        ctx.lastTurnStartSeq = Math.max(ctx.lastTurnStartSeq, floor);
      }
    } else {
      ctx.turnStart = null;
    }
  }

  private writeSessionHead(
    q4: V4Statements,
    sessionKey: string,
    headSeq: number,
    fold: SessionSnapshot,
    ctx: LaneContextSnapshot,
    hasChecked: boolean,
    checkedSeq: number,
    now: number,
  ): void {
    q4.headUpsert.run(
      sessionKey,
      headSeq,
      headSeq,
      JSON.stringify(fold),
      fold.turn !== null ? 1 : 0,
      fold.pendingRequests.length > 0 ? 1 : 0,
      fold.queued.length > 0 ? 1 : 0,
      hasChecked ? 1 : 0,
      checkedSeq,
      headSeq,
      JSON.stringify(ctx),
      now,
    );
  }

  private flushDirtyHeads(sessionKey?: string): void {
    const q4 = this.q4;
    if (!q4 || this.dirtyHeads.size === 0) return;
    const now = Date.now();
    const frame = this.v4Frames.at(-1);
    const recordFrameBeforeFlush = (key: string, dirty: DirtyHead): void => {
      if (!frame || frame.has(key)) return;
      const curFold = this.durableFolds.get(key);
      const curCtx = this.laneCtxs.get(key);
      frame.set(key, {
        fold: curFold ? structuredClone(curFold) : undefined,
        ctx: curCtx ? structuredClone(curCtx) : undefined,
        dirtyHead: dirty,
      });
    };
    if (sessionKey !== undefined) {
      const dirty = this.dirtyHeads.get(sessionKey);
      if (!dirty) return;
      recordFrameBeforeFlush(sessionKey, dirty);
      this.writeSessionHead(q4, sessionKey, dirty.seq, dirty.fold, dirty.ctx, dirty.hasChecked, dirty.seq, now);
      this.dirtyHeads.delete(sessionKey);
      return;
    }
    for (const [key, dirty] of this.dirtyHeads) {
      recordFrameBeforeFlush(key, dirty);
      this.writeSessionHead(q4, key, dirty.seq, dirty.fold, dirty.ctx, dirty.hasChecked, dirty.seq, now);
    }
    this.dirtyHeads.clear();
  }

  private backfillV4(): void {
    const q4 = this.q4!;
    const hasExistingData =
      this.db.prepare('SELECT 1 FROM events LIMIT 1').get() !== undefined ||
      this.db.prepare('SELECT 1 FROM snapshots LIMIT 1').get() !== undefined;
    const t0 = performance.now();
    if (hasExistingData) {
      this.logFn?.('info', 'fast-start: one-time v4 index backfill starting (upgrading from schema v3)...');
    }

    const now = Date.now();
    let sessionCount = 0;
    let eventCount = 0;

    const own = !this.db.isTransaction;
    if (own) this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.exec('DELETE FROM session_heads; DELETE FROM session_inputs; DELETE FROM session_requests; DELETE FROM session_turns;');

      const snapshotsMap = new Map<string, SessionSnapshot>();
      const snapRows = this.db.prepare('SELECT session_key, seq, json FROM snapshots').all() as {
        session_key: string;
        seq: number;
        json: string;
      }[];
      restoreEach(
        snapRows,
        (row) => {
          const snap = JSON.parse(row.json) as SessionSnapshot;
          snap.attention ??= attentionFromSnapshot(snap);
          snapshotsMap.set(row.session_key, snap);
        },
        {
          kind: 'session_snapshot',
          keyOf: (r) => r.session_key,
          sessionKeyOf: (r) => r.session_key,
          ...(this.logFn ? { log: this.logFn } : {}),
          ...(this.onRestoreFailure ? { onFailure: this.onRestoreFailure } : {}),
        },
      );

      const seenSessions = new Set<string>();
      let curKey: string | null = null;
      let curFold: SessionSnapshot | null = null;
      let curCtx: LaneContextSnapshot | null = null;
      let curHasChecked = false;
      let curInputs = new Map<string, { wasHanded: boolean; isWatched: boolean; isExternal: boolean; isGroup: boolean }>();
      let curReqTitles = new Map<string, string | null>();

      const lookup: InputFlagsLookup = {
        wasHanded: (id) => curInputs.get(id)?.wasHanded === true,
        flags: (id) => curInputs.get(id),
      };

      const startSession = (key: string) => {
        curKey = key;
        seenSessions.add(key);
        curInputs = new Map();
        curReqTitles = new Map();
        const stored = snapshotsMap.get(key);
        if (stored) {
          curFold = stored;
          curCtx = emptyLaneContext();
          curHasChecked = stored.turn?.checked === true;
          this.reconcileSnapshotAtFloor(q4, key, curFold, curCtx);
          for (const req of stored.pendingRequests) {
            const turnKey = stored.pendingMeta?.[req.requestId]?.turnId ?? '';
            curReqTitles.set(`${turnKey}\u0000${req.requestId}`, req.title);
          }
        } else {
          curFold = emptySnapshot(key);
          curCtx = emptyLaneContext();
          curHasChecked = false;
        }
      };

      const flushSession = () => {
        if (curKey === null || curFold === null || curCtx === null) return;
        this.writeSessionHead(q4, curKey, curFold.seq, curFold, curCtx, curHasChecked, curFold.seq, now);
        sessionCount++;
      };

      const streamStmt = this.db.prepare('SELECT session_key, seq, json FROM events ORDER BY session_key, seq');
      restoreEach(
        streamStmt.iterate() as IterableIterator<{ session_key: string; seq: number; json: string }>,
        (row) => {
          if (row.session_key !== curKey) {
            if (curKey !== null) flushSession();
            startSession(row.session_key);
          }
          const e = JSON.parse(row.json) as SessionEvent;
          if (e.seq <= curFold!.seq) return;
          eventCount++;

          const activeTurnBefore = curFold!.turn?.turnId;
          const b = e.body;
          if (b.t === 'input.admitted' && b.input !== undefined) {
            const prev = curInputs.get(b.inputId);
            curInputs.set(b.inputId, {
              wasHanded: prev?.wasHanded === true,
              isWatched: isWatchedInput(b.input),
              isExternal: isExternalInput(b.input, e.sessionKey),
              isGroup: isGroupInput(b.input),
            });
          }

          foldSnapshot(curFold!, e);
          if (isCheckedEvent(e)) curHasChecked = true;
          const newlyHanded = applyLaneContextEvent(curCtx!, e, lookup, curFold!.turn?.turnId);
          for (const id of newlyHanded) {
            const prev = curInputs.get(id);
            if (prev) prev.wasHanded = true;
            else curInputs.set(id, { wasHanded: true, isWatched: false, isExternal: false, isGroup: false });
          }

          this.applyV4TableWrites(
            q4,
            e,
            activeTurnBefore,
            newlyHanded,
            (tk, rid) => curReqTitles.get(`${tk}\u0000${rid}`) ?? null,
            (tk, rid, title) => curReqTitles.set(`${tk}\u0000${rid}`, title),
          );
        },
        {
          kind: 'session_event',
          keyOf: (r) => `${r.session_key}#${r.seq}`,
          sessionKeyOf: (r) => r.session_key,
          ...(this.logFn ? { log: this.logFn } : {}),
          ...(this.onRestoreFailure ? { onFailure: this.onRestoreFailure } : {}),
        },
      );
      if (curKey !== null) {
        const finalKey = curKey;
        restoreEach([finalKey], () => flushSession(), {
          kind: 'session',
          keyOf: (k) => k,
          sessionKeyOf: (k) => k,
          ...(this.logFn ? { log: this.logFn } : {}),
          ...(this.onRestoreFailure ? { onFailure: this.onRestoreFailure } : {}),
        });
      }

      // Any completely compacted sessions present only in `snapshots`.
      restoreEach(
        snapshotsMap.keys(),
        (key) => {
          if (seenSessions.has(key)) return;
          startSession(key);
          flushSession();
        },
        {
          kind: 'session_snapshot',
          keyOf: (k) => k,
          sessionKeyOf: (k) => k,
          ...(this.logFn ? { log: this.logFn } : {}),
          ...(this.onRestoreFailure ? { onFailure: this.onRestoreFailure } : {}),
        },
      );

      this.db.exec(V4_TRIGGERS_DDL);
      q4.metaSet.run(now);
      if (own) this.db.exec('COMMIT');
    } catch (err) {
      if (own && this.db.isTransaction) {
        try {
          this.db.exec('ROLLBACK');
        } catch {
          // ignore
        }
      }
      throw err;
    }

    if (hasExistingData) {
      const ms = Math.round(performance.now() - t0);
      this.logFn?.(
        'info',
        `fast-start: one-time v4 index backfill complete (${sessionCount} sessions, ${eventCount} events in ${ms} ms); subsequent starts will not scan events.`,
      );
    }
  }

  private catchUpStaleSessions(): void {
    const q4 = this.q4!;
    const stale = q4.headStale.all() as {
      session_key: string;
      head_seq: number;
      snapshot_seq: number;
      snapshot_json: string | null;
      has_checked: number;
      checked_seq: number;
      lane_ctx_seq: number;
      lane_ctx_json: string | null;
    }[];
    if (stale.length === 0) return;

    const now = Date.now();
    restoreEach(
      stale,
      (row) => {
        const key = row.session_key;
        const nested = this.db.isTransaction;
        this.db.exec(nested ? 'SAVEPOINT aio_v4_catchup' : 'BEGIN IMMEDIATE');
        try {
          const storedSnap = this.storedSnapshot(key);
          const floor = storedSnap?.seq ?? 0;
          const compacted = floor > 0 && (row.snapshot_seq === 0 || row.snapshot_json === null || floor > row.snapshot_seq);

          let fold: SessionSnapshot;
          let ctx: LaneContextSnapshot;
          let hasChecked = row.has_checked === 1;
          let checkedSeq = row.checked_seq;
          let snapCursor: number;
          let ctxCursor: number;

          if (compacted) {
            fold = storedSnap!;
            ctx = row.lane_ctx_json ? (JSON.parse(row.lane_ctx_json) as LaneContextSnapshot) : emptyLaneContext();
            this.reconcileSnapshotAtFloor(q4, key, fold, ctx);
            checkedSeq = Math.max(checkedSeq, floor);
            if (fold.turn?.checked === true) hasChecked = true;
            snapCursor = floor;
            ctxCursor = Math.max(row.lane_ctx_seq, floor);
          } else {
            fold = row.snapshot_json ? this.readHead(key, row.snapshot_json) : emptySnapshot(key);
            ctx = row.lane_ctx_json ? (JSON.parse(row.lane_ctx_json) as LaneContextSnapshot) : emptyLaneContext();
            snapCursor = row.snapshot_seq;
            ctxCursor = row.lane_ctx_seq;
          }

          const fromSeq = Math.min(snapCursor, ctxCursor);
          const lookup: InputFlagsLookup = {
            wasHanded: (id) => (q4.inputWasHanded.get(key, id) as { was_handed: number } | undefined)?.was_handed === 1,
            flags: (id) => {
              const r = q4.inputFlags.get(key, id) as { is_watched: number; is_external: number; is_group: number } | undefined;
              return r ? { isWatched: r.is_watched === 1, isExternal: r.is_external === 1, isGroup: r.is_group === 1 } : undefined;
            },
          };

          const tail = this.load(key, fromSeq, Number.MAX_SAFE_INTEGER);
          for (const e of tail) {
            const activeTurnBefore = fold.turn?.turnId;
            const needFold = e.seq > snapCursor;
            const needCtx = e.seq > ctxCursor;
            if (needFold) {
              foldSnapshot(fold, e);
              snapCursor = e.seq;
            }
            if (isCheckedEvent(e)) hasChecked = true;
            checkedSeq = Math.max(checkedSeq, e.seq);
            if (needCtx) {
              const newlyHanded = applyLaneContextEvent(ctx, e, lookup, fold.turn?.turnId);
              this.applyV4TableWrites(q4, e, activeTurnBefore, newlyHanded);
              ctxCursor = e.seq;
            }
          }

          const finalSeq = Math.max(row.head_seq, fold.seq, snapCursor, ctxCursor);
          this.writeSessionHead(q4, key, finalSeq, fold, ctx, hasChecked, Math.max(checkedSeq, finalSeq), now);
          this.db.exec(nested ? 'RELEASE aio_v4_catchup' : 'COMMIT');
        } catch (err) {
          try {
            if (nested) this.db.exec('ROLLBACK TO aio_v4_catchup; RELEASE aio_v4_catchup');
            else if (this.db.isTransaction) this.db.exec('ROLLBACK');
          } catch {
            // ignore
          }
          throw err;
        }
      },
      {
        kind: 'session',
        keyOf: (r) => r.session_key,
        sessionKeyOf: (r) => r.session_key,
        ...(this.logFn ? { log: this.logFn } : {}),
        ...(this.onRestoreFailure ? { onFailure: this.onRestoreFailure } : {}),
      },
    );
  }

  private loadDurableState(sessionKey: string): { fold: SessionSnapshot; ctx: LaneContextSnapshot } {
    let fold = this.durableFolds.get(sessionKey);
    let ctx = this.laneCtxs.get(sessionKey);
    if (fold && ctx) return { fold, ctx };
    if (this.dirtyHeads.has(sessionKey)) this.flushDirtyHeads(sessionKey);
    const q4 = this.q4!;
    const row = q4.headGet.get(sessionKey) as
      | {
          head_seq: number;
          snapshot_seq: number;
          snapshot_json: string | null;
          has_checked: number;
          checked_seq: number;
          lane_ctx_seq: number;
          lane_ctx_json: string | null;
        }
      | undefined;
    if (!fold) {
      if (row?.snapshot_json) {
        fold = this.readHead(sessionKey, row.snapshot_json);
      } else {
        fold = this.storedSnapshot(sessionKey) ?? emptySnapshot(sessionKey);
      }
      this.durableFolds.set(sessionKey, fold);
    }
    if (!ctx) {
      ctx = row?.lane_ctx_json ? (JSON.parse(row.lane_ctx_json) as LaneContextSnapshot) : emptyLaneContext();
      this.laneCtxs.set(sessionKey, ctx);
    }
    return { fold, ctx };
  }

  protected override beginMemory(): void {
    super.beginMemory();
    if (this.q4) this.v4Frames.push(new Map());
  }

  protected override commitMemory(): void {
    super.commitMemory();
    if (!this.q4) return;
    const frame = this.v4Frames.pop();
    const outer = this.v4Frames.at(-1);
    if (!frame || !outer) return;
    for (const [key, before] of frame) {
      if (!outer.has(key)) outer.set(key, before);
    }
  }

  protected override rollbackMemory(): void {
    super.rollbackMemory();
    if (!this.q4) return;
    const frame = this.v4Frames.pop();
    if (!frame) return;
    for (const [key, before] of frame) {
      if (before.fold) this.durableFolds.set(key, before.fold);
      else this.durableFolds.delete(key);
      if (before.ctx) this.laneCtxs.set(key, before.ctx);
      else this.laneCtxs.delete(key);
      if (before.dirtyHead) this.dirtyHeads.set(key, before.dirtyHead);
      else this.dirtyHeads.delete(key);
      this.cleanSessions.delete(key);
    }
  }

  /** Return the current monotonic schema metadata row from `aio_schema_meta`. */
  getSchemaMeta(): SchemaMeta {
    const meta = readMetaFromDb(this.db);
    if (!meta) throw new Error('aio_schema_meta row missing');
    return meta;
  }

  /** Run a WAL checkpoint (`PRAGMA wal_checkpoint(<mode>)`; defaults to `PASSIVE`). */
  checkpoint(mode: SqliteCheckpointMode = 'PASSIVE'): void {
    if (!CHECKPOINT_MODES.has(mode)) {
      throw new RangeError(`invalid checkpoint mode: ${String(mode)}`);
    }
    this.commitsSinceCheckpoint = 0;
    this.db.exec(`PRAGMA wal_checkpoint(${mode});`);
  }

  private noteCommit(): void {
    this.commitsSinceCheckpoint++;
    this.maybeScheduleCheckpoint();
  }

  private maybeScheduleCheckpoint(): void {
    if (this.closed || this.dbPath === ':memory:' || this.checkpointTimer !== null) return;
    let shouldCheckpoint =
      this.walCheckpointCommits > 0 && this.commitsSinceCheckpoint >= this.walCheckpointCommits;
    if (!shouldCheckpoint && this.walCheckpointBytes > 0 && this.commitsSinceCheckpoint % 64 === 0) {
      try {
        shouldCheckpoint = statSync(`${this.dbPath}-wal`).size >= this.walCheckpointBytes;
      } catch {
        // WAL file may not exist yet or may have been removed.
      }
    }
    if (!shouldCheckpoint) return;
    this.checkpointTimer = setTimeout(() => {
      this.checkpointTimer = null;
      this.commitsSinceCheckpoint = 0;
      if (this.closed) return;
      try {
        this.checkpoint('PASSIVE');
      } catch {
        // Ignore transient checkpoint errors; subsequent commits will reschedule.
      }
    }, 0);
    this.checkpointTimer.unref?.();
  }

  /**
   * Create an online, consistent SQLite backup at `destPath` using `VACUUM INTO` (TS-7).
   * Ensures the parent directory exists with mode `0700`, writes to a sibling temporary file,
   * sets mode `0600`, and atomically renames into place.
   */
  backupTo(destPath: string): void {
    if (typeof destPath !== 'string' || destPath.trim().length === 0) {
      throw new RangeError('backup destination path must be a non-empty string');
    }
    if (destPath.includes('\0')) {
      throw new RangeError('backup destination path must not contain NUL bytes');
    }
    const target = resolve(destPath);
    const parentDir = dirname(target);
    mkdirSync(parentDir, { recursive: true, mode: 0o700 });
    if (parentDir !== dirname(parentDir) && !isSystemTempDir(parentDir)) {
      try {
        chmodSync(parentDir, 0o700);
      } catch {
        // ignore chmod failure on non-owned parent dirs
      }
    }
    const tmpTarget = join(parentDir, `.aio-backup-${process.pid}-${Date.now()}-${randomBytes(4).toString('hex')}.tmp`);
    const escaped = tmpTarget.replaceAll("'", "''");
    try {
      this.db.exec(`VACUUM INTO '${escaped}';`);
      chmodSync(tmpTarget, 0o600);
      renameSync(tmpTarget, target);
    } catch (err) {
      try {
        rmSync(tmpTarget, { force: true });
      } catch {
        // ignore cleanup failure
      }
      throw err;
    }
  }

  protected persist(e: SessionEvent): void {
    // Inside a batch whose transaction has ended (a failed statement can end all of it: SQLITE_FULL,
    // IOERR, a nested batch's), a write would autocommit on its own, ahead of what the batch rolls back.
    if (this.savepoints > 0 && !this.db.isTransaction) throw new Error('session log: the transaction this append belongs to has ended (an earlier statement failed); nothing more is written in it');

    const q4 = this.q4;
    if (!q4) {
      // The primary key makes a duplicate seq (two writers) fail loudly instead of forking the log.
      this.q.insert.run(e.sessionKey, e.seq, JSON.stringify(e));
      if (!this.db.isTransaction) this.noteCommit();
      return;
    }

    const key = e.sessionKey;
    const hadFold = this.durableFolds.has(key);
    const hadCtx = this.laneCtxs.has(key);
    const { fold: curFold, ctx: curCtx } = this.loadDurableState(key);
    const nextFold = structuredClone(curFold);
    const nextCtx = structuredClone(curCtx);
    const activeTurnBefore = nextFold.turn?.turnId;
    foldSnapshot(nextFold, e);

    const lookup: InputFlagsLookup = {
      wasHanded: (id) => (q4.inputWasHanded.get(key, id) as { was_handed: number } | undefined)?.was_handed === 1,
      flags: (id) => {
        const r = q4.inputFlags.get(key, id) as { is_watched: number; is_external: number; is_group: number } | undefined;
        return r ? { isWatched: r.is_watched === 1, isExternal: r.is_external === 1, isGroup: r.is_group === 1 } : undefined;
      },
    };
    const newlyHanded = applyLaneContextEvent(nextCtx, e, lookup, nextFold.turn?.turnId);

    const deferHead = this.savepoints > 0;
    const nested = this.db.isTransaction;
    this.db.exec(nested ? 'SAVEPOINT aio_persist' : 'BEGIN IMMEDIATE');
    try {
      this.q.insert.run(key, e.seq, JSON.stringify(e));
      this.applyV4TableWrites(q4, e, activeTurnBefore, newlyHanded);
      if (!deferHead) {
        this.writeSessionHead(q4, key, e.seq, nextFold, nextCtx, isCheckedEvent(e), e.seq, Date.now());
      }
      this.db.exec(nested ? 'RELEASE aio_persist' : 'COMMIT');
    } catch (err) {
      try {
        if (nested) this.db.exec('ROLLBACK TO aio_persist; RELEASE aio_persist');
        else if (this.db.isTransaction) this.db.exec('ROLLBACK');
      } catch {
        // nothing left to roll back
      }
      if (!hadFold) this.durableFolds.delete(key);
      if (!hadCtx) this.laneCtxs.delete(key);
      throw err;
    }

    const prevDirty = this.dirtyHeads.get(key);
    const frame = this.v4Frames.at(-1);
    if (frame && !frame.has(key)) {
      frame.set(key, {
        fold: hadFold ? structuredClone(curFold) : undefined,
        ctx: hadCtx ? structuredClone(curCtx) : undefined,
        dirtyHead: prevDirty,
      });
    }
    this.durableFolds.set(key, nextFold);
    this.laneCtxs.set(key, nextCtx);
    if (deferHead) {
      this.dirtyHeads.set(key, {
        seq: e.seq,
        fold: nextFold,
        ctx: nextCtx,
        hasChecked: Boolean(prevDirty?.hasChecked) || isCheckedEvent(e),
      });
    } else if (!nested) {
      this.noteCommit();
    }
  }

  protected load(sessionKey: string, fromSeq: number, limit: number): SessionEvent[] {
    const rows = this.q.range.all(sessionKey, fromSeq, Math.min(limit, 2 ** 31 - 1)) as { json: string }[];
    return rows.map((r) => JSON.parse(r.json) as SessionEvent);
  }

  readMatching(sessionKey: string, fromSeq: number, needle: string): SessionEvent[] {
    const rows = this.q.rangeMatching.all(sessionKey, fromSeq, needle) as { json: string }[];
    return rows.map((r) => JSON.parse(r.json) as SessionEvent);
  }

  readRetentionEvents(sessionKey: string, fromSeq = 0): SessionEvent[] {
    const rows = this.q.rangeRetention.all(sessionKey, fromSeq) as { json: string }[];
    return rows.map((r) => JSON.parse(r.json) as SessionEvent);
  }

  readInputAdmitted(sessionKey: string, fromSeq = 0): SessionEvent[] {
    const effectiveFrom = Math.max(fromSeq, this.floor(sessionKey));
    if (this.q4) {
      const rows = this.q4.inputSeqs.all(sessionKey) as Array<{
        queue_first_seq: number | null;
        queue_record_seq: number | null;
        queue_admissions: number;
        observe_first_seq: number | null;
        observe_last_seq: number | null;
      }>;
      if (rows.length === 0) return [];
      const seqSet = new Set<number>();
      let needsScan = false;
      for (const r of rows) {
        const hasAnySeq =
          r.queue_first_seq !== null ||
          r.queue_record_seq !== null ||
          r.observe_first_seq !== null ||
          r.observe_last_seq !== null;
        if (
          !hasAnySeq ||
          r.queue_admissions > 1 ||
          (r.queue_first_seq !== null && r.queue_record_seq !== null && r.queue_record_seq > r.queue_first_seq) ||
          (r.observe_first_seq !== null && r.observe_last_seq !== null && r.observe_last_seq > r.observe_first_seq)
        ) {
          needsScan = true;
          break;
        }
        if (r.queue_first_seq !== null && r.queue_first_seq > effectiveFrom) seqSet.add(r.queue_first_seq);
        if (r.queue_record_seq !== null && r.queue_record_seq > effectiveFrom) seqSet.add(r.queue_record_seq);
        if (r.observe_first_seq !== null && r.observe_first_seq > effectiveFrom) seqSet.add(r.observe_first_seq);
        if (r.observe_last_seq !== null && r.observe_last_seq > effectiveFrom) seqSet.add(r.observe_last_seq);
      }
      if (!needsScan) {
        if (seqSet.size === 0) return [];
        const seqs = [...seqSet].sort((a, b) => a - b);
        const out: SessionEvent[] = [];
        for (const seq of seqs) {
          const row = this.q.eventBySeq.get(sessionKey, seq) as { json: string } | undefined;
          if (!row) continue;
          const ev = JSON.parse(row.json) as SessionEvent;
          if (ev.body.t === 'input.admitted') out.push(ev);
        }
        return out;
      }
    }
    return this.readMatching(sessionKey, effectiveFrom, '"input.admitted"').filter((e) => e.body.t === 'input.admitted');
  }

  protected override loadBefore(sessionKey: string, beforeSeq: number, limit: number): { events: SessionEvent[]; more: boolean } {
    const cap = Math.min(limit, 2 ** 31 - 2);
    const rows = this.q.before.all(sessionKey, beforeSeq, cap + 1) as { json: string }[];
    const more = rows.length > cap;
    const slice = more ? rows.slice(0, cap) : rows;
    slice.reverse();
    return { events: slice.map((r) => JSON.parse(r.json) as SessionEvent), more };
  }

  protected override markChecked(sessionKey: string): void {
    super.markChecked(sessionKey);
    this.cleanSessions.delete(sessionKey);
  }

  override hasChecked(sessionKey: string): boolean {
    if (super.hasChecked(sessionKey)) return true;
    if (this.cleanSessions.has(sessionKey)) return false;
    if (this.q4) {
      if (this.dirtyHeads.has(sessionKey)) this.flushDirtyHeads(sessionKey);
      const row = this.q4.headChecked.get(sessionKey) as { has_checked: number; checked_seq: number; head_seq: number } | undefined;
      if (!row) {
        this.cleanSessions.add(sessionKey);
        return false;
      }
      if (row.has_checked === 1) {
        this.markChecked(sessionKey);
        return true;
      }
      if (row.checked_seq >= row.head_seq) {
        this.cleanSessions.add(sessionKey);
        return false;
      }
    }
    const hit = this.q.anyChecked.get(sessionKey, '%"checked":true%', '%"check":"%') !== undefined;
    if (hit) this.markChecked(sessionKey);
    else this.cleanSessions.add(sessionKey);
    return hit;
  }

  /** A pre-itemId fast-start head can outlive the block it cached. Only inspect such a head
   * when it is read. Find the original notice backwards in this session's index, then recover
   * attention from durable events, without replaying inputs or changing any other cached data.
   * A compacted-away notice cannot establish which call was blocked: keep its original state. */
  private readHead(key: string, json: string): SessionSnapshot {
    const snap = JSON.parse(json) as SessionSnapshot;
    snap.attention ??= attentionFromSnapshot(snap);
    const block = snap.attention.reasons.find(r => r.kind === 'blocked');
    if (!block?.turnId || block.itemId) return snap;
    for (const row of this.q.blockNotices.iterate(key, snap.attention.seq)) {
      const e = JSON.parse(row.json as string) as SessionEvent;
      const b = e.body;
      if (b.t !== 'notice' || b.code !== 'blocked' || !b.blocked || b.blocked.wentOn) continue;
      if (e.ts !== block.since || b.blocked.what !== 'tool' || !b.blocked.itemId || b.blocked.stopped) break;
      if (e.seq === snap.seq) {
        block.itemId = b.blocked.itemId;
        break;
      }
      const restored = this.storedSnapshot(key) ?? emptySnapshot(key);
      for (const record of this.q.upTo.iterate(key, restored.seq, snap.seq)) {
        foldSnapshot(restored, JSON.parse(record.json as string) as SessionEvent);
      }
      snap.attention = restored.attention;
      break;
    }
    return snap;
  }

  private storedSnapshot(sessionKey: string): SessionSnapshot | undefined {
    const row = this.q.snapGet.get(sessionKey) as { seq: number; json: string } | undefined;
    if (!row) return undefined;
    const snap = JSON.parse(row.json) as SessionSnapshot;
    // Stored before snapshots had an attention (LN-11): from what the snapshot shows.
    snap.attention ??= attentionFromSnapshot(snap);
    return snap;
  }

  protected restore(sessionKey: string) {
    if (this.q4) {
      if (this.dirtyHeads.has(sessionKey)) this.flushDirtyHeads(sessionKey);
      const row = this.q4.headGet.get(sessionKey) as
        | { head_seq: number; snapshot_seq: number; snapshot_json: string | null }
        | undefined;
      if (!row) return { head: 0, fold: emptySnapshot(sessionKey) };
      if (row.snapshot_json !== null && row.snapshot_seq === row.head_seq) {
        const fold = this.readHead(sessionKey, row.snapshot_json);
        this.durableFolds.set(sessionKey, structuredClone(fold));
        return { head: row.head_seq, fold };
      }
    }
    const fold = this.storedSnapshot(sessionKey) ?? emptySnapshot(sessionKey);
    for (const e of this.load(sessionKey, fold.seq, Number.MAX_SAFE_INTEGER)) foldSnapshot(fold, e);
    return { head: fold.seq, fold };
  }

  floor(sessionKey: string): number {
    const row = this.q.snapSeq.get(sessionKey) as { seq: number } | undefined;
    return row ? row.seq : 0;
  }

  /**
   * One transaction on this database (`SessionLog.transaction`): `BEGIN IMMEDIATE`, or a
   * savepoint when one is already open (by this log or by another writer of the same
   * connection, e.g. the daemon's records). A throw rolls the store and the memory view back.
   * The memory view follows only this log's own transactions: under another writer's, its
   * appends are in memory once the savepoint is released, so that writer must not roll back
   * after it (as for a plain `append` inside its transaction). Once the transaction has ended
   * underneath (a failed statement can end all of it), further appends in it throw instead of
   * autocommitting (`persist`).
   */
  transaction<T>(fn: () => T): T {
    const nested = this.db.isTransaction;
    const sp = `aio_log_${this.savepoints + 1}`;
    this.db.exec(nested ? `SAVEPOINT ${sp}` : 'BEGIN IMMEDIATE');
    this.savepoints++;
    this.beginMemory();
    try {
      const r = fn();
      if (this.savepoints === 1 && this.q4 && this.dirtyHeads.size > 0) {
        this.flushDirtyHeads();
      }
      this.db.exec(nested ? `RELEASE ${sp}` : 'COMMIT');
      this.commitMemory();
      if (!nested) this.noteCommit();
      return r;
    } catch (err) {
      // A failed statement may have ended the transaction already; the first error is the one to report.
      try {
        if (nested) this.db.exec(`ROLLBACK TO ${sp}; RELEASE ${sp}`);
        else if (this.db.isTransaction) this.db.exec('ROLLBACK');
      } catch {
        // nothing left to roll back
      }
      this.rollbackMemory();
      throw err;
    } finally {
      this.savepoints--;
    }
  }

  /** Fold and delete all but the newest `keep` durable events of a session. */
  compact(sessionKey: string, keep = 0): void {
    const cut = this.head(sessionKey) - keep;
    const from = this.floor(sessionKey);
    if (cut <= from) return;
    const fold = this.storedSnapshot(sessionKey) ?? emptySnapshot(sessionKey);
    // Only stored (durable) events are folded here, so ephemeral deltas never leak into it.
    for (const r of this.q.upTo.all(sessionKey, from, cut) as { json: string }[]) foldSnapshot(fold, JSON.parse(r.json) as SessionEvent);
    this.transaction(() => {
      this.q.snapPut.run(sessionKey, cut, JSON.stringify(fold));
      this.q.del.run(sessionKey, cut);
      const q4 = this.q4;
      if (q4) {
        const hadFold = this.durableFolds.has(sessionKey);
        const hadCtx = this.laneCtxs.has(sessionKey);
        const { fold: curFold, ctx: curCtx } = this.loadDurableState(sessionKey);
        const nextCtx = structuredClone(curCtx);
        if (nextCtx.pendingCtx.length > 0) {
          nextCtx.pendingCtx = nextCtx.pendingCtx.filter((p) => p.seq > cut);
        }
        const frame = this.v4Frames.at(-1);
        if (frame && !frame.has(sessionKey)) {
          frame.set(sessionKey, {
            fold: hadFold ? structuredClone(curFold) : undefined,
            ctx: hadCtx ? structuredClone(curCtx) : undefined,
            dirtyHead: this.dirtyHeads.get(sessionKey),
          });
        }
        if (this.dirtyHeads.has(sessionKey)) {
          this.flushDirtyHeads(sessionKey);
        }
        const headSeq = this.head(sessionKey);
        q4.headRestoreAfterCompact.run(headSeq, JSON.stringify(curFold), JSON.stringify(nextCtx), Date.now(), sessionKey);
        this.laneCtxs.set(sessionKey, nextCtx);
      }
    });
  }

  sessions(): string[] {
    if (this.q4) {
      if (this.dirtyHeads.size > 0) this.flushDirtyHeads();
      return (this.q4.headSessions.all() as { session_key: string }[]).map((r) => r.session_key);
    }
    return (this.q.sessions.all() as { session_key: string }[]).map((r) => r.session_key);
  }

  /**
   * Every session's last durable seq (its `head`), from the store in one query: without loading
   * any session's fold (a derived index catching up at start, `session.placement`).
   */
  heads(): Map<string, number> {
    if (this.q4) {
      if (this.dirtyHeads.size > 0) this.flushDirtyHeads();
      const rows = this.q4.headAll.all() as { session_key: string; head: number }[];
      return new Map(rows.map((r) => [r.session_key, r.head]));
    }
    const rows = this.db
      .prepare('SELECT session_key, MAX(seq) AS head FROM (SELECT session_key, seq FROM events UNION ALL SELECT session_key, seq FROM snapshots) GROUP BY session_key')
      .all() as { session_key: string; head: number }[];
    return new Map(rows.map((r) => [r.session_key, r.head]));
  }

  // ---- v4 fast-start index query implementations --------------------------

  private v4ActiveSessions(prefix?: string): ActiveSessionEntry[] {
    if (this.dirtyHeads.size > 0) this.flushDirtyHeads();
    const rows = this.q4!.headActive.all() as { session_key: string; snapshot_json: string | null }[];
    const out: ActiveSessionEntry[] = [];
    restoreEach(
      rows,
      (r) => {
        if (prefix !== undefined && !r.session_key.startsWith(prefix)) return;
        const snap = r.snapshot_json ? this.readHead(r.session_key, r.snapshot_json) : this.snapshot(r.session_key);
        out.push({ sessionKey: r.session_key, snapshot: snap });
      },
      {
        kind: 'session',
        keyOf: (r) => r.session_key,
        sessionKeyOf: (r) => r.session_key,
        ...(this.logFn ? { log: this.logFn } : {}),
        ...(this.onRestoreFailure ? { onFailure: this.onRestoreFailure } : {}),
      },
    );
    return out;
  }

  private v4HasInput(sessionKey: string, inputId: string): SessionInputMeta | undefined {
    const row = this.q4!.inputGet.get(sessionKey, inputId) as RawInputRow | undefined;
    return row ? toInputMeta(row) : undefined;
  }

  private v4InputMeta(sessionKey: string, inputIds: readonly string[]): Map<string, SessionInputMeta> {
    const out = new Map<string, SessionInputMeta>();
    if (inputIds.length === 0) return out;
    if (inputIds.length === 1) {
      const m = this.v4HasInput(sessionKey, inputIds[0]!);
      if (m) out.set(m.inputId, m);
      return out;
    }
    const uniq = [...new Set(inputIds)];
    const cols =
      'input_id, has_dispatched, queue_first_seq, queue_first_ts, queue_record_seq, queue_admissions, has_observe, observe_first_seq, observe_last_seq, observe_content_hash, observe_is_history, was_handed, is_watched, is_external, is_group';
    const chunkSize = 500;
    for (let i = 0; i < uniq.length; i += chunkSize) {
      const chunk = uniq.slice(i, i + chunkSize);
      const placeholders = chunk.map(() => '?').join(', ');
      const rows = this.db
        .prepare(`SELECT ${cols} FROM session_inputs WHERE session_key = ? AND input_id IN (${placeholders})`)
        .all(sessionKey, ...chunk) as unknown as RawInputRow[];
      for (const r of rows) out.set(r.input_id, toInputMeta(r));
    }
    return out;
  }

  private v4ObservedInputs(sessionKey: string): ObservedInputEntry[] {
    const rows = this.q4!.inputObserved.all(sessionKey) as {
      input_id: string;
      observe_first_seq: number | null;
      observe_last_seq: number | null;
    }[];
    const out: ObservedInputEntry[] = [];
    for (const r of rows) {
      if (r.observe_first_seq === null || r.observe_last_seq === null) continue;
      out.push({ inputId: r.input_id, observeFirstSeq: r.observe_first_seq, observeLastSeq: r.observe_last_seq });
    }
    return out;
  }

  private v4LocateRequestSessions(requestId: string, opts?: { openOnly?: boolean }): string[] {
    const stmt = opts?.openOnly ? this.q4!.reqByReqOpen : this.q4!.reqByReq;
    return (stmt.all(requestId) as { session_key: string }[]).map((r) => r.session_key);
  }

  private v4LookupRequest(ref: { sessionKey: string; requestId: string; turnKey?: string; resolvedOnly?: boolean }): SessionRequestRecord | undefined {
    if (ref.turnKey !== undefined) {
      const row = this.q4!.reqBySessionTurnReq.get(ref.sessionKey, ref.turnKey, ref.requestId) as RawRequestRow | undefined;
      if (!row || (ref.resolvedOnly && row.resolved_seq === null)) return undefined;
      return toRequestRecord(row);
    }
    const stmt = ref.resolvedOnly ? this.q4!.reqBySessionReqLatestResolved : this.q4!.reqBySessionReqLatest;
    const row = stmt.get(ref.sessionKey, ref.requestId) as RawRequestRow | undefined;
    return row ? toRequestRecord(row) : undefined;
  }

  private v4TurnRequests(sessionKey: string, turnKey: string, opts?: { resolvedAfterSeq?: number }): SessionRequestRecord[] {
    const rows =
      opts?.resolvedAfterSeq !== undefined
        ? (this.q4!.reqByTurnAfter.all(sessionKey, turnKey, opts.resolvedAfterSeq) as unknown as RawRequestRow[])
        : (this.q4!.reqByTurn.all(sessionKey, turnKey) as unknown as RawRequestRow[]);
    return rows.map(toRequestRecord);
  }

  private v4OpenSessionRequests(sessionKey: string): OpenSessionRequest[] {
    const rows = this.q4!.reqSessionOpen.all(sessionKey) as {
      request_id: string;
      turn_key: string;
      audience: string | null;
      opened_seq: number;
      fingerprint_json: string | null;
    }[];
    return rows.map((r) => {
      let requireHuman = false;
      if (r.fingerprint_json !== null) {
        try {
          requireHuman = (JSON.parse(r.fingerprint_json) as { requireHuman?: unknown }).requireHuman === true;
        } catch {
          requireHuman = false;
        }
      }
      return {
        requestId: r.request_id,
        ...(r.turn_key !== '' ? { turnId: r.turn_key } : {}),
        ...(r.audience !== null ? { audience: r.audience as SessionEvent['audience'] } : {}),
        seq: r.opened_seq,
        ...(requireHuman ? { requireHuman: true as const } : {}),
      };
    });
  }

  private v4TurnStatus(sessionKey: string, turnId: string): TurnIndexInfo | undefined {
    const row = this.q4!.turnGet.get(sessionKey, turnId) as
      | { turn_id: string; opened_seq: number; status: string | null; native_turn_id: string | null }
      | undefined;
    if (!row) return undefined;
    return { turnId: row.turn_id, openedSeq: row.opened_seq, status: row.status, nativeTurnId: row.native_turn_id };
  }

  private v4HasNativeTurn(sessionKey: string, nativeTurnId: string): boolean {
    return this.q4!.turnNative.get(sessionKey, nativeTurnId) !== undefined;
  }

  private v4LaneContext(sessionKey: string): LaneContextSnapshot {
    const cached = this.laneCtxs.get(sessionKey);
    if (cached) return structuredClone(cached);
    if (this.dirtyHeads.has(sessionKey)) this.flushDirtyHeads(sessionKey);
    const row = this.q4!.headGet.get(sessionKey) as { lane_ctx_json: string | null } | undefined;
    const ctx = row?.lane_ctx_json ? (JSON.parse(row.lane_ctx_json) as LaneContextSnapshot) : emptyLaneContext();
    this.laneCtxs.set(sessionKey, ctx);
    return structuredClone(ctx);
  }

  private v4ReadBySeqs(sessionKey: string, seqs: readonly number[]): SessionEvent[] {
    if (seqs.length === 0) return [];
    if (seqs.length === 1) {
      const row = this.q4!.eventBySeq.get(sessionKey, seqs[0]!) as { json: string } | undefined;
      return row ? [JSON.parse(row.json) as SessionEvent] : [];
    }
    const uniq = [...new Set(seqs)].sort((a, b) => a - b);
    const out: SessionEvent[] = [];
    const chunkSize = 500;
    for (let i = 0; i < uniq.length; i += chunkSize) {
      const chunk = uniq.slice(i, i + chunkSize);
      const placeholders = chunk.map(() => '?').join(', ');
      const rows = this.db
        .prepare(`SELECT json FROM events WHERE session_key = ? AND seq IN (${placeholders}) ORDER BY seq ASC`)
        .all(sessionKey, ...chunk) as { json: string }[];
      for (const r of rows) out.push(JSON.parse(r.json) as SessionEvent);
    }
    return out;
  }

  close(): void {
    this.closed = true;
    if (this.checkpointTimer !== null) {
      clearTimeout(this.checkpointTimer);
      this.checkpointTimer = null;
    }
    this.db.close();
  }
}
