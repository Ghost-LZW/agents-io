import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';

/** Default deduplication retention window: 30 days. */
export const DEFAULT_DEDUP_TTL_MS = 30 * 24 * 60 * 60 * 1000;

export interface ProviderStateRecord {
  cursor: string | null;
  state: unknown;
  updatedAt: number | null;
}

export interface ProviderStateUpdate {
  cursor?: string | null;
  state?: unknown;
}

export interface ProviderStoreOptions {
  /** SQLite file path, or `:memory:` when omitted. */
  path?: string;
  /** Deduplication retention in milliseconds (default 30 days). `0` disables TTL pruning. */
  dedupTtlMs?: number;
  /** Clock override for deterministic tests. */
  now?: () => number;
}

/**
 * Durable per-provider cursor/state and deduplication store backed by `node:sqlite`.
 * Credentials must never be written to this store.
 */
export class ProviderStore {
  readonly db: DatabaseSync;
  readonly path: string;
  private readonly dedupTtlMs: number;
  private readonly now: () => number;
  private closed = false;
  private q: {
    getState: StatementSync;
    upsertState: StatementSync;
    deleteExpiredKey: StatementSync;
    insertDedup: StatementSync;
    deleteDedup: StatementSync;
    hasDedup: StatementSync;
    pruneAll: StatementSync;
    pruneProvider: StatementSync;
  };

  constructor(opts: ProviderStoreOptions = {}) {
    this.path = opts.path ?? ':memory:';
    this.dedupTtlMs = opts.dedupTtlMs ?? DEFAULT_DEDUP_TTL_MS;
    this.now = opts.now ?? (() => Date.now());

    if (this.path !== ':memory:') {
      mkdirSync(dirname(this.path), { recursive: true });
    }

    this.db = new DatabaseSync(this.path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS provider_state (
        provider_id TEXT PRIMARY KEY,
        cursor TEXT,
        state_json TEXT,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS provider_dedup (
        provider_id TEXT NOT NULL,
        dedup_key TEXT NOT NULL,
        seen_at INTEGER NOT NULL,
        PRIMARY KEY (provider_id, dedup_key)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS idx_provider_dedup_seen_at
        ON provider_dedup (seen_at);
    `);

    this.q = {
      getState: this.db.prepare(
        'SELECT cursor, state_json, updated_at FROM provider_state WHERE provider_id = ?',
      ),
      upsertState: this.db.prepare(
        `INSERT INTO provider_state (provider_id, cursor, state_json, updated_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(provider_id) DO UPDATE SET
           cursor = excluded.cursor,
           state_json = excluded.state_json,
           updated_at = excluded.updated_at`,
      ),
      deleteExpiredKey: this.db.prepare(
        'DELETE FROM provider_dedup WHERE provider_id = ? AND dedup_key = ? AND seen_at <= ?',
      ),
      insertDedup: this.db.prepare(
        'INSERT OR IGNORE INTO provider_dedup (provider_id, dedup_key, seen_at) VALUES (?, ?, ?)',
      ),
      deleteDedup: this.db.prepare(
        'DELETE FROM provider_dedup WHERE provider_id = ? AND dedup_key = ?',
      ),
      hasDedup: this.db.prepare(
        'SELECT seen_at FROM provider_dedup WHERE provider_id = ? AND dedup_key = ?',
      ),
      pruneAll: this.db.prepare(
        'DELETE FROM provider_dedup WHERE seen_at <= ?',
      ),
      pruneProvider: this.db.prepare(
        'DELETE FROM provider_dedup WHERE provider_id = ? AND seen_at <= ?',
      ),
    };
  }

  /** Read persisted cursor and JSON state for `providerId`. */
  getState(providerId: string): ProviderStateRecord {
    const row = this.q.getState.get(providerId) as
      | { cursor: string | null; state_json: string | null; updated_at: number }
      | undefined;
    if (!row) {
      return { cursor: null, state: null, updatedAt: null };
    }
    let state: unknown = null;
    if (row.state_json !== null) {
      try {
        state = JSON.parse(row.state_json);
      } catch {
        state = null;
      }
    }
    return {
      cursor: row.cursor,
      state,
      updatedAt: row.updated_at,
    };
  }

  /** Update cursor and/or JSON state for `providerId`, preserving omitted fields. */
  setState(providerId: string, update: ProviderStateUpdate): ProviderStateRecord {
    const existing = this.getState(providerId);
    const nextCursor = update.cursor !== undefined ? update.cursor : existing.cursor;
    const nextState = update.state !== undefined ? update.state : existing.state;
    const stateJson = nextState === undefined || nextState === null ? null : JSON.stringify(nextState);
    const updatedAt = this.now();

    this.q.upsertState.run(providerId, nextCursor, stateJson, updatedAt);
    return {
      cursor: nextCursor,
      state: nextState === undefined ? null : nextState,
      updatedAt,
    };
  }

  /**
   * Atomically claim `(providerId, dedupKey)`.
   * Returns `true` if newly claimed, or `false` if already seen within the TTL window.
   */
  claimDedup(providerId: string, dedupKey: string): boolean {
    const ts = this.now();
    if (this.dedupTtlMs > 0) {
      this.q.deleteExpiredKey.run(providerId, dedupKey, ts - this.dedupTtlMs);
    }
    const res = this.q.insertDedup.run(providerId, dedupKey, ts);
    return Number(res.changes) > 0;
  }

  /** Release a claimed dedup key (e.g. after a transient emit failure so it can be retried). */
  unclaimDedup(providerId: string, dedupKey: string): void {
    this.q.deleteDedup.run(providerId, dedupKey);
  }

  /** Check whether `(providerId, dedupKey)` is currently claimed and not expired. */
  hasDedup(providerId: string, dedupKey: string): boolean {
    const row = this.q.hasDedup.get(providerId, dedupKey) as { seen_at: number } | undefined;
    if (!row) return false;
    if (this.dedupTtlMs > 0 && row.seen_at <= this.now() - this.dedupTtlMs) {
      return false;
    }
    return true;
  }

  /** Delete expired dedup entries. Returns the number of rows removed. */
  pruneDedup(providerId?: string): number {
    if (this.dedupTtlMs <= 0) return 0;
    const cutoff = this.now() - this.dedupTtlMs;
    const res =
      providerId !== undefined
        ? this.q.pruneProvider.run(providerId, cutoff)
        : this.q.pruneAll.run(cutoff);
    return Number(res.changes);
  }

  /** Close the underlying SQLite connection. Safe to call multiple times. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}
