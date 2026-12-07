import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import type { SessionEvent } from '@agents-io/protocol';
import { attentionFromSnapshot } from './attention.js';
import { BaseSessionLog, emptySnapshot, foldSnapshot, type LogOptions, type SessionSnapshot } from './log.js';

/** Current `log.sqlite` schema version written by this binary (TS-7). */
export const SCHEMA_VERSION = 1;
/** Oldest `SCHEMA_VERSION` binary guaranteed to safely read and write this DB (TS-7). */
export const MIN_READER_VERSION = 1;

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

/**
 * Durable log on `node:sqlite` (built into Node 22.5+/24). Only durable events are
 * written; ephemeral ones stay in the in-memory ring. `compact()` folds old events
 * into a stored snapshot so readers behind the floor get a snapshot instead.
 */
export class SqliteSessionLog extends BaseSessionLog {
  readonly db: DatabaseSync;
  readonly schemaVersion: number;
  readonly minReaderVersion: number;
  private q: {
    insert: StatementSync;
    range: StatementSync;
    before: StatementSync;
    anyChecked: StatementSync;
    upTo: StatementSync;
    snapGet: StatementSync;
    snapPut: StatementSync;
    del: StatementSync;
    sessions: StatementSync;
  };
  /** Sessions verified to have no U20 checked events in SQLite (invalidated if a checked event is appended). */
  private readonly cleanSessions = new Set<string>();
  /** Depth of `transaction` calls in progress (names their savepoints). */
  private savepoints = 0;

  constructor(opts: SqliteLogOptions = {}) {
    super(opts);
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
        range: this.db.prepare('SELECT json FROM events WHERE session_key = ? AND seq > ? ORDER BY seq LIMIT ?'),
        before: this.db.prepare('SELECT json FROM events WHERE session_key = ? AND seq < ? ORDER BY seq DESC LIMIT ?'),
        anyChecked: this.db.prepare('SELECT 1 FROM events WHERE session_key = ? AND (json LIKE ? OR json LIKE ?) LIMIT 1'),
        upTo: this.db.prepare('SELECT json FROM events WHERE session_key = ? AND seq > ? AND seq <= ? ORDER BY seq'),
        snapGet: this.db.prepare('SELECT seq, json FROM snapshots WHERE session_key = ?'),
        snapPut: this.db.prepare(
          'INSERT INTO snapshots (session_key, seq, json) VALUES (?, ?, ?) ON CONFLICT(session_key) DO UPDATE SET seq = excluded.seq, json = excluded.json',
        ),
        del: this.db.prepare('DELETE FROM events WHERE session_key = ? AND seq <= ?'),
        sessions: this.db.prepare('SELECT session_key FROM events UNION SELECT session_key FROM snapshots'),
      };
    } catch (err) {
      try {
        this.db.close();
      } catch {
        // ignore close error while propagating startup failure
      }
      throw err;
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
    this.db.exec(`PRAGMA wal_checkpoint(${mode});`);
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
    // The primary key makes a duplicate seq (two writers) fail loudly instead of forking the log.
    this.q.insert.run(e.sessionKey, e.seq, JSON.stringify(e));
  }

  protected load(sessionKey: string, fromSeq: number, limit: number): SessionEvent[] {
    const rows = this.q.range.all(sessionKey, fromSeq, Math.min(limit, 2 ** 31 - 1)) as { json: string }[];
    return rows.map((r) => JSON.parse(r.json) as SessionEvent);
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
    const hit = this.q.anyChecked.get(sessionKey, '%"checked":true%', '%"check":"%') !== undefined;
    if (hit) this.markChecked(sessionKey);
    else this.cleanSessions.add(sessionKey);
    return hit;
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
    const fold = this.storedSnapshot(sessionKey) ?? emptySnapshot(sessionKey);
    for (const e of this.load(sessionKey, fold.seq, Number.MAX_SAFE_INTEGER)) foldSnapshot(fold, e);
    return { head: fold.seq, fold };
  }

  floor(sessionKey: string): number {
    return this.storedSnapshot(sessionKey)?.seq ?? 0;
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
      this.db.exec(nested ? `RELEASE ${sp}` : 'COMMIT');
      this.commitMemory();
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
    });
  }

  sessions(): string[] {
    return (this.q.sessions.all() as { session_key: string }[]).map((r) => r.session_key);
  }

  /**
   * Every session's last durable seq (its `head`), from the store in one query: without loading
   * any session's fold (a derived index catching up at start, `session.placement`).
   */
  heads(): Map<string, number> {
    const rows = this.db
      .prepare('SELECT session_key, MAX(seq) AS head FROM (SELECT session_key, seq FROM events UNION ALL SELECT session_key, seq FROM snapshots) GROUP BY session_key')
      .all() as { session_key: string; head: number }[];
    return new Map(rows.map((r) => [r.session_key, r.head]));
  }

  close(): void {
    this.db.close();
  }
}
