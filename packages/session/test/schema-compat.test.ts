import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, describe, expect, it } from 'vitest';
import {
  MIN_READER_VERSION,
  SCHEMA_VERSION,
  SchemaIncompatibleError,
  SqliteSessionLog,
  readSchemaMeta,
} from '../src/index.js';
import { draft } from './helpers.js';

const root = mkdtempSync(join(tmpdir(), 'aio-schema-compat-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

function sha256File(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

describe('SQLite schema compatibility gate, monotonic metadata, and online backup', () => {
  it('fresh DB initializes aio_schema_meta (2, 1), user_version = 2, and busy_timeout = 5000 #TS-7', () => {
    expect(SCHEMA_VERSION).toBe(2);
    expect(MIN_READER_VERSION).toBe(1);

    const dbPath = join(root, 'fresh.sqlite');
    const log = new SqliteSessionLog({ path: dbPath, writtenBy: 'test-v2' });
    try {
      const meta = log.getSchemaMeta();
      expect(meta.schemaVersion).toBe(2);
      expect(meta.minReaderVersion).toBe(1);
      expect(meta.writtenBy).toBe('test-v2');
      expect(meta.updatedAt).toBeGreaterThan(0);

      const uv = log.db.prepare('PRAGMA user_version').get() as { user_version: number };
      expect(uv.user_version).toBe(2);

      const bt = log.db.prepare('PRAGMA busy_timeout').get() as { timeout?: number; busy_timeout?: number };
      expect(bt.timeout ?? bt.busy_timeout).toBe(5000);
    } finally {
      log.close();
    }
  });

  it('additive upgrade (1, 1) -> (2, 1) and step-back to (1, 1) preserves data and keeps metadata monotonic #TS-7', () => {
    const dbPath = join(root, 'monotonic.sqlite');

    // v1 initial open & write
    const v1 = new SqliteSessionLog({ path: dbPath, schemaVersion: 1, minReaderVersion: 1, writtenBy: 'slot-a:0.1.0' });
    v1.append('s1', draft({ t: 'headline', text: 'from-v1' }));
    v1.close();

    // v2 additive upgrade (schemaVersion = 2, minReaderVersion = 1)
    const v2 = new SqliteSessionLog({ path: dbPath, schemaVersion: 2, minReaderVersion: 1, writtenBy: 'slot-b:0.2.0' });
    expect(v2.getSchemaMeta()).toMatchObject({ schemaVersion: 2, minReaderVersion: 1, writtenBy: 'slot-b:0.2.0' });
    expect((v2.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(2);
    v2.append('s1', draft({ t: 'headline', text: 'from-v2-probation' }));
    v2.close();

    // Step back to v1 (schemaVersion = 1, minReaderVersion = 1)
    const back = new SqliteSessionLog({ path: dbPath, schemaVersion: 1, minReaderVersion: 1, writtenBy: 'slot-a:0.1.0' });
    try {
      // Data written during v2 probation is preserved intact.
      const events = back.read('s1', 0);
      expect(events.map((e) => (e.body as { text: string }).text)).toEqual(['from-v1', 'from-v2-probation']);

      // Monotonic MAX(): schema_version and user_version MUST NOT downgrade back to 1.
      const meta = back.getSchemaMeta();
      expect(meta.schemaVersion).toBe(2);
      expect(meta.minReaderVersion).toBe(1);
      expect((back.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(2);
    } finally {
      back.close();
    }
  });

  it('rollback compatibility: DB migrated to v2 with request_wait_state rows opens cleanly in a v1 reader #TS-7', () => {
    const dbPath = join(root, 'v2-rollback-wait-state.sqlite');

    // Start on v1 binary and write initial session events.
    const v1 = new SqliteSessionLog({ path: dbPath, schemaVersion: 1, minReaderVersion: 1, writtenBy: 'slot-a:1.0.0' });
    v1.append('s1', draft({ t: 'headline', text: 'before-upgrade' }));
    v1.close();

    // Upgrade to default v2 binary (SCHEMA_VERSION = 2, MIN_READER_VERSION = 1) and add v2 additive table + row.
    const v2 = new SqliteSessionLog({ path: dbPath, writtenBy: 'slot-b:2.0.0' });
    expect(v2.getSchemaMeta()).toMatchObject({ schemaVersion: 2, minReaderVersion: 1, writtenBy: 'slot-b:2.0.0' });
    v2.db.exec(`
      CREATE TABLE IF NOT EXISTS request_wait_state (
        session_key TEXT NOT NULL,
        turn_key TEXT NOT NULL,
        request_id TEXT NOT NULL,
        state TEXT NOT NULL,
        opened_at INTEGER NOT NULL,
        waiting_since INTEGER NOT NULL,
        risk_level TEXT NOT NULL,
        reminder_stage INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (session_key, turn_key, request_id)
      ) WITHOUT ROWID;
    `);
    v2.db
      .prepare(
        `INSERT INTO request_wait_state
          (session_key, turn_key, request_id, state, opened_at, waiting_since, risk_level, reminder_stage, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run('s1', 't1', 'r1', 'reminded', 1000, 1000, 'high', 1, 2000);
    v2.append('s1', draft({ t: 'headline', text: 'during-v2' }));
    v2.close();

    // Roll back to v1 reader (schemaVersion = 1, minReaderVersion = 1): must open cleanly and keep reading/writing.
    const v1Back = new SqliteSessionLog({ path: dbPath, schemaVersion: 1, minReaderVersion: 1, writtenBy: 'slot-a:1.0.0' });
    try {
      expect(v1Back.read('s1', 0).map((e) => (e.body as { text: string }).text)).toEqual(['before-upgrade', 'during-v2']);
      v1Back.append('s1', draft({ t: 'headline', text: 'after-rollback' }));
      expect(v1Back.getSchemaMeta()).toMatchObject({ schemaVersion: 2, minReaderVersion: 1 });
      expect((v1Back.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(2);
    } finally {
      v1Back.close();
    }

    // Re-open on v2: both post-rollback events and additive v2 table rows remain intact.
    const v2Again = new SqliteSessionLog({ path: dbPath, writtenBy: 'slot-b:2.0.1' });
    try {
      expect(v2Again.read('s1', 0).map((e) => (e.body as { text: string }).text)).toEqual([
        'before-upgrade',
        'during-v2',
        'after-rollback',
      ]);
      const row = v2Again.db
        .prepare('SELECT state, risk_level, reminder_stage FROM request_wait_state WHERE session_key = ? AND turn_key = ? AND request_id = ?')
        .get('s1', 't1', 'r1') as { state: string; risk_level: string; reminder_stage: number } | undefined;
      expect(row).toEqual({ state: 'reminded', risk_level: 'high', reminder_stage: 1 });
    } finally {
      v2Again.close();
    }
  });

  it('opening a DB with min_reader_version > reader schemaVersion fails fast and writes 0 bytes #TS-7', () => {
    const subDir = join(root, 'incompat');
    mkdirSync(subDir, { recursive: true });
    const dbPath = join(subDir, 'log.sqlite');
    const v2 = new SqliteSessionLog({ path: dbPath, schemaVersion: 2, minReaderVersion: 2, writtenBy: 'slot-b:0.3.0' });
    v2.append('s1', draft({ t: 'headline', text: 'irreversible-row' }));
    v2.close();

    const filesBefore = readdirSync(subDir).sort();
    const statBefore = statSync(dbPath);
    const hashBefore = sha256File(dbPath);

    let caught: unknown;
    try {
      new SqliteSessionLog({ path: dbPath, schemaVersion: 1, minReaderVersion: 1, writtenBy: 'slot-a:0.1.0' });
    } catch (err) {
      caught = err;
    }

    expect(caught).toBeInstanceOf(SchemaIncompatibleError);
    const err = caught as SchemaIncompatibleError;
    expect(err.code).toBe('incompatible_schema');
    expect(err.minReaderVersion).toBe(2);
    expect(err.readerSchemaVersion).toBe(1);
    expect(err.dbSchemaVersion).toBe(2);

    // Zero bytes written and no new WAL/SHM sidecar files created.
    expect(readdirSync(subDir).sort()).toEqual(filesBefore);
    const statAfter = statSync(dbPath);
    expect(statAfter.size).toBe(statBefore.size);
    expect(statAfter.mtimeMs).toBe(statBefore.mtimeMs);
    expect(sha256File(dbPath)).toBe(hashBefore);
  });

  it('readSchemaMeta reads without modifying DB or creating WAL files, and returns null for missing or pre-meta DBs #TS-7', () => {
    // Non-existent path and :memory:
    expect(readSchemaMeta(join(root, 'does-not-exist.sqlite'))).toBeNull();
    expect(readSchemaMeta(':memory:')).toBeNull();

    // Pre-meta legacy DB (no aio_schema_meta table)
    const legacyPath = join(root, 'legacy-premeta.sqlite');
    const legacyDb = new DatabaseSync(legacyPath);
    legacyDb.exec('CREATE TABLE events (session_key TEXT NOT NULL, seq INTEGER NOT NULL, json TEXT NOT NULL);');
    legacyDb.close();
    expect(readSchemaMeta(legacyPath)).toBeNull();
    expect(existsSync(`${legacyPath}-wal`)).toBe(false);

    // Closed WAL-mode DB with aio_schema_meta: readSchemaMeta must leave 0 sidecars and identical bytes.
    const roDir = join(root, 'ro-check');
    mkdirSync(roDir, { recursive: true });
    const roPath = join(roDir, 'log.sqlite');
    const created = new SqliteSessionLog({ path: roPath, schemaVersion: 3, minReaderVersion: 2, writtenBy: 'slot-b:0.4.0' });
    created.append('s1', draft({ t: 'headline', text: 'hello' }));
    created.close();

    const filesBefore = readdirSync(roDir).sort();
    const hashBefore = sha256File(roPath);
    const meta = readSchemaMeta(roPath);
    expect(meta).toMatchObject({ schemaVersion: 3, minReaderVersion: 2, writtenBy: 'slot-b:0.4.0' });
    expect(readdirSync(roDir).sort()).toEqual(filesBefore);
    expect(existsSync(`${roPath}-wal`)).toBe(false);
    expect(existsSync(`${roPath}-shm`)).toBe(false);
    expect(sha256File(roPath)).toBe(hashBefore);

    // Live open DB with uncheckpointed WAL frames: readSchemaMeta sees live metadata.
    const live = new SqliteSessionLog({ path: roPath, schemaVersion: 4, minReaderVersion: 2, writtenBy: 'slot-a:0.5.0' });
    try {
      live.append('s1', draft({ t: 'headline', text: 'wal-row' }));
      expect(readSchemaMeta(roPath)).toMatchObject({ schemaVersion: 4, minReaderVersion: 2, writtenBy: 'slot-a:0.5.0' });
    } finally {
      live.close();
    }
  });

  it('checkpoint() and backupTo() produce a consistent 0600 backup in a 0700 dir with WAL rows and quoted paths #TS-7', () => {
    const dbPath = join(root, 'live-backup.sqlite');
    const log = new SqliteSessionLog({ path: dbPath, schemaVersion: 2, minReaderVersion: 1, writtenBy: 'slot-a:0.2.0' });
    try {
      log.append('s1', draft({ t: 'headline', text: 'row-1' }));
      log.append('s1', draft({ t: 'headline', text: 'row-2-in-wal' }));

      // Destination with spaces and single quotes in both parent dir and filename.
      const backupDir = join(root, "pre-upgrade 'backup' dir");
      const destPath = join(backupDir, "log's snapshot 1.sqlite");
      log.backupTo(destPath);

      // Verify directory 0700 and file 0600 permissions (POSIX).
      if (process.platform !== 'win32') {
        expect(statSync(backupDir).mode & 0o777).toBe(0o700);
        expect(statSync(destPath).mode & 0o777).toBe(0o600);
      }

      // Backup is readable and contains all committed rows (including WAL rows) and metadata.
      const meta = readSchemaMeta(destPath);
      expect(meta).toMatchObject({ schemaVersion: 2, minReaderVersion: 1 });
      const checkLog = new SqliteSessionLog({ path: destPath, schemaVersion: 2, minReaderVersion: 1 });
      try {
        expect(checkLog.read('s1', 0).map((e) => (e.body as { text: string }).text)).toEqual(['row-1', 'row-2-in-wal']);
      } finally {
        checkLog.close();
      }

      // Overwriting an existing backup replaces it atomically with newer rows.
      log.append('s1', draft({ t: 'headline', text: 'row-3-after' }));
      log.backupTo(destPath);
      if (process.platform !== 'win32') {
        expect(statSync(destPath).mode & 0o777).toBe(0o600);
      }
      const checkLog2 = new SqliteSessionLog({ path: destPath, schemaVersion: 2, minReaderVersion: 1 });
      try {
        expect(checkLog2.read('s1', 0).map((e) => (e.body as { text: string }).text)).toEqual([
          'row-1',
          'row-2-in-wal',
          'row-3-after',
        ]);
      } finally {
        checkLog2.close();
      }

      // Checkpoint modes succeed and NUL byte path is refused.
      log.checkpoint();
      log.checkpoint('TRUNCATE');
      expect(() => log.backupTo(join(backupDir, 'bad\0path.sqlite'))).toThrow(/NUL/);
    } finally {
      log.close();
    }
  });
});
