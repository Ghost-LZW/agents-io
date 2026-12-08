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
  it('fresh DB initializes aio_schema_meta (4, 1), user_version = 4, and busy_timeout = 5000 #TS-7', () => {
    expect(SCHEMA_VERSION).toBe(4);
    expect(MIN_READER_VERSION).toBe(1);

    const dbPath = join(root, 'fresh.sqlite');
    const log = new SqliteSessionLog({ path: dbPath, writtenBy: 'test-v4' });
    try {
      const meta = log.getSchemaMeta();
      expect(meta.schemaVersion).toBe(4);
      expect(meta.minReaderVersion).toBe(1);
      expect(meta.writtenBy).toBe('test-v4');
      expect(meta.updatedAt).toBeGreaterThan(0);

      const uv = log.db.prepare('PRAGMA user_version').get() as { user_version: number };
      expect(uv.user_version).toBe(4);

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

  it('rollback compatibility: DB migrated to v3 with additive request tables opens cleanly in v2 and v1 readers #TS-7', () => {
    const dbPath = join(root, 'v3-rollback-wait-state.sqlite');

    // Start on v1 binary and write initial session events.
    const v1 = new SqliteSessionLog({ path: dbPath, schemaVersion: 1, minReaderVersion: 1, writtenBy: 'slot-a:1.0.0' });
    v1.append('s1', draft({ t: 'headline', text: 'before-upgrade' }));
    v1.close();

    // Upgrade to default v4 binary (SCHEMA_VERSION = 4, MIN_READER_VERSION = 1) and add additive tables + rows.
    const v3 = new SqliteSessionLog({ path: dbPath, writtenBy: 'slot-b:4.0.0' });
    expect(v3.getSchemaMeta()).toMatchObject({ schemaVersion: 4, minReaderVersion: 1, writtenBy: 'slot-b:4.0.0' });
    v3.db.exec(`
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
      CREATE TABLE IF NOT EXISTS request_appointments (
        id TEXT PRIMARY KEY,
        source TEXT NOT NULL,
        appointed_by TEXT NOT NULL,
        delegate_session_key TEXT NOT NULL,
        scope_json TEXT NOT NULL,
        timeout_ms INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS appointed_decisions (
        id TEXT PRIMARY KEY,
        session_key TEXT NOT NULL,
        turn_key TEXT NOT NULL,
        request_id TEXT NOT NULL,
        decided_at INTEGER NOT NULL
      );
    `);
    v3.db
      .prepare(
        `INSERT INTO request_wait_state
          (session_key, turn_key, request_id, state, opened_at, waiting_since, risk_level, reminder_stage, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run('s1', 't1', 'r1', 'reminded', 1000, 1000, 'high', 1, 2000);
    v3.db
      .prepare(
        `INSERT INTO request_appointments
          (id, source, appointed_by, delegate_session_key, scope_json, timeout_ms, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run('apt-1', 'runtime', 'fake:alice', 's:delegate', '{"agents":["worker"],"kinds":["question"],"maxRisk":"low"}', 60000, 1500);
    v3.db
      .prepare(
        `INSERT INTO appointed_decisions
          (id, session_key, turn_key, request_id, decided_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run('apd-1', 's1', 't1', 'r2', 2500);
    v3.append('s1', draft({ t: 'headline', text: 'during-v3' }));
    v3.close();

    // Roll back to v2 reader (v4 -> v2): must open cleanly, preserve data, and keep metadata monotonic at 4.
    const v2Back = new SqliteSessionLog({ path: dbPath, schemaVersion: 2, minReaderVersion: 1, writtenBy: 'slot-a:2.0.0' });
    try {
      expect(v2Back.read('s1', 0).map((e) => (e.body as { text: string }).text)).toEqual(['before-upgrade', 'during-v3']);
      v2Back.append('s1', draft({ t: 'headline', text: 'after-v2-rollback' }));
      expect(v2Back.getSchemaMeta()).toMatchObject({ schemaVersion: 4, minReaderVersion: 1 });
      expect((v2Back.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(4);
    } finally {
      v2Back.close();
    }

    // Roll back further to v1 reader (v4 -> v1): must open cleanly and keep reading/writing.
    const v1Back = new SqliteSessionLog({ path: dbPath, schemaVersion: 1, minReaderVersion: 1, writtenBy: 'slot-a:1.0.0' });
    try {
      expect(v1Back.read('s1', 0).map((e) => (e.body as { text: string }).text)).toEqual([
        'before-upgrade',
        'during-v3',
        'after-v2-rollback',
      ]);
      v1Back.append('s1', draft({ t: 'headline', text: 'after-v1-rollback' }));
      expect(v1Back.getSchemaMeta()).toMatchObject({ schemaVersion: 4, minReaderVersion: 1 });
      expect((v1Back.db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version).toBe(4);
    } finally {
      v1Back.close();
    }

    // Re-open on v3: all post-rollback events and additive v3 table rows remain intact.
    const v3Again = new SqliteSessionLog({ path: dbPath, writtenBy: 'slot-b:3.0.1' });
    try {
      expect(v3Again.read('s1', 0).map((e) => (e.body as { text: string }).text)).toEqual([
        'before-upgrade',
        'during-v3',
        'after-v2-rollback',
        'after-v1-rollback',
      ]);
      const waitRow = v3Again.db
        .prepare('SELECT state, risk_level, reminder_stage FROM request_wait_state WHERE session_key = ? AND turn_key = ? AND request_id = ?')
        .get('s1', 't1', 'r1') as { state: string; risk_level: string; reminder_stage: number } | undefined;
      expect(waitRow).toEqual({ state: 'reminded', risk_level: 'high', reminder_stage: 1 });
      const aptRow = v3Again.db
        .prepare('SELECT id, delegate_session_key FROM request_appointments WHERE id = ?')
        .get('apt-1') as { id: string; delegate_session_key: string } | undefined;
      expect(aptRow).toEqual({ id: 'apt-1', delegate_session_key: 's:delegate' });
      const decRow = v3Again.db
        .prepare('SELECT id, request_id, decided_at FROM appointed_decisions WHERE id = ?')
        .get('apd-1') as { id: string; request_id: string; decided_at: number } | undefined;
      expect(decRow).toEqual({ id: 'apd-1', request_id: 'r2', decided_at: 2500 });
    } finally {
      v3Again.close();
    }
  });

  it('rollback compatibility: additive io_item_outcomes table keeps SCHEMA_VERSION=4 / MIN_READER_VERSION=1 and opens cleanly in v1 readers #TS-7', () => {
    const dbPath = join(root, 'v4-rollback-io-items.sqlite');
    const v1 = new SqliteSessionLog({ path: dbPath, schemaVersion: 1, minReaderVersion: 1, writtenBy: 'slot-a:1.0.0' });
    v1.append('s1', draft({ t: 'headline', text: 'pre-items' }));
    v1.close();

    const v4 = new SqliteSessionLog({ path: dbPath, writtenBy: 'slot-b:4.1.0' });
    expect(v4.getSchemaMeta()).toMatchObject({ schemaVersion: 4, minReaderVersion: 1 });
    v4.db.exec(`
      CREATE TABLE IF NOT EXISTS io_item_outcomes (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        at INTEGER NOT NULL,
        code TEXT,
        session_key TEXT,
        request_id TEXT,
        event_id TEXT,
        summary TEXT,
        from_json TEXT NOT NULL,
        rule_ids_json TEXT NOT NULL,
        destinations_json TEXT NOT NULL,
        went_to_nobody INTEGER NOT NULL DEFAULT 0,
        upstream_json TEXT
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS io_item_outcomes_at ON io_item_outcomes (at DESC, id DESC);
    `);
    v4.db
      .prepare(
        `INSERT INTO io_item_outcomes (id, kind, at, code, session_key, event_id, from_json, rule_ids_json, destinations_json, went_to_nobody)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        'out:ev-1',
        'notice',
        123456,
        'turn.failed',
        'observe:term-1',
        'ev-1',
        '{"sessionKey":"observe:term-1"}',
        '["default:notice-upstream"]',
        '[{"kind":"nobody","reason":"no_upstream"}]',
        1,
      );
    v4.append('s1', draft({ t: 'headline', text: 'with-items' }));
    v4.close();

    const back = new SqliteSessionLog({ path: dbPath, schemaVersion: 1, minReaderVersion: 1, writtenBy: 'slot-a:1.0.0' });
    try {
      expect(back.read('s1', 0).map((e) => (e.body as { text: string }).text)).toEqual(['pre-items', 'with-items']);
      expect(back.getSchemaMeta()).toMatchObject({ schemaVersion: 4, minReaderVersion: 1 });
      const row = back.db.prepare('SELECT id, went_to_nobody FROM io_item_outcomes WHERE id = ?').get('out:ev-1') as
        | { id: string; went_to_nobody: number }
        | undefined;
      expect(row).toEqual({ id: 'out:ev-1', went_to_nobody: 1 });
    } finally {
      back.close();
    }
  });

  it('rollback compatibility: additive io_rules table keeps MIN_READER_VERSION = 1 and opens cleanly in v1 readers #TS-7', () => {
    const dbPath = join(root, 'v4-rollback-io-rules.sqlite');
    const v1 = new SqliteSessionLog({ path: dbPath, schemaVersion: 1, minReaderVersion: 1, writtenBy: 'slot-a:1.0.0' });
    v1.append('s1', draft({ t: 'headline', text: 'before-io-rules' }));
    v1.close();

    const upgraded = new SqliteSessionLog({ path: dbPath, writtenBy: 'slot-b:4.1.0' });
    expect(upgraded.getSchemaMeta().minReaderVersion).toBe(1);
    upgraded.db.exec(`
      CREATE TABLE IF NOT EXISTS io_rules (
        id TEXT PRIMARY KEY,
        source TEXT NOT NULL,
        label TEXT,
        enabled INTEGER NOT NULL DEFAULT 1,
        priority INTEGER NOT NULL DEFAULT 0,
        on_json TEXT NOT NULL,
        when_json TEXT,
        steps_json TEXT NOT NULL,
        created_by TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER,
        revoked_at INTEGER,
        revoked_by TEXT
      ) WITHOUT ROWID;
    `);
    upgraded.db
      .prepare(
        `INSERT INTO io_rules (id, source, label, enabled, priority, on_json, when_json, steps_json, created_by, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        'owner-ch',
        'runtime',
        'Push to chat channel',
        1,
        0,
        '["request"]',
        null,
        '[{"after":30000,"target":{"kind":"channel","channel":"chat-channel"},"standing":"answer"}]',
        'owner:alice',
        1000,
      );
    upgraded.append('s1', draft({ t: 'headline', text: 'with-io-rules' }));
    upgraded.close();

    // Roll back to v1 reader: must open without schema error and ignore io_rules cleanly.
    const rolledBack = new SqliteSessionLog({ path: dbPath, schemaVersion: 1, minReaderVersion: 1, writtenBy: 'slot-a:1.0.0' });
    try {
      expect(rolledBack.read('s1', 0).map((e) => (e.body as { text: string }).text)).toEqual(['before-io-rules', 'with-io-rules']);
      rolledBack.append('s1', draft({ t: 'headline', text: 'after-rollback' }));
    } finally {
      rolledBack.close();
    }

    // Roll forward again: io_rules row is still intact.
    const forward = new SqliteSessionLog({ path: dbPath, writtenBy: 'slot-b:4.1.0' });
    try {
      const row = forward.db.prepare('SELECT id, source, enabled FROM io_rules WHERE id = ?').get('owner-ch') as
        | { id: string; source: string; enabled: number }
        | undefined;
      expect(row).toEqual({ id: 'owner-ch', source: 'runtime', enabled: 1 });
    } finally {
      forward.close();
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

  it('sets wal_autocheckpoint = 0, coalesces session_heads per tx, handles savepoints & compact, and defers PASSIVE checkpoint #TS-7', async () => {
    const dbPath = join(root, 'coalesce-wal.sqlite');
    const log = new SqliteSessionLog({
      path: dbPath,
      writtenBy: 'test-v4',
      walCheckpointCommits: 3,
      walCheckpointBytes: 0,
    });
    try {
      const autoCp = log.db.prepare('PRAGMA wal_autocheckpoint').get() as { wal_autocheckpoint?: number };
      expect(autoCp.wal_autocheckpoint).toBe(0);

      // Count full writeSessionHead upserts into session_heads across a multi-event transaction
      // (ignore aio_events_after_insert trigger writes which keep updated_at = 0 and snapshot_json = NULL).
      log.db.exec(`
        CREATE TABLE _head_writes (n INTEGER NOT NULL);
        INSERT INTO _head_writes VALUES (0);
        CREATE TRIGGER _count_head_ins AFTER INSERT ON session_heads
          WHEN NEW.updated_at != 0
          BEGIN UPDATE _head_writes SET n = n + 1; END;
        CREATE TRIGGER _count_head_upd AFTER UPDATE ON session_heads
          WHEN NEW.updated_at != 0 AND (NEW.snapshot_json IS NOT OLD.snapshot_json OR NEW.updated_at != OLD.updated_at)
          BEGIN UPDATE _head_writes SET n = n + 1; END;
      `);
      const headWrites = () => (log.db.prepare('SELECT n FROM _head_writes').get() as { n: number }).n;

      log.transaction(() => {
        log.append('s1', draft({ t: 'headline', text: 'e1' }));
        log.append('s1', draft({ t: 'headline', text: 'e2' }));
        log.append('s1', draft({ t: 'headline', text: 'e3' }));
        // No SQL write to session_heads while inside the transaction before commit/read.
        expect(headWrites()).toBe(0);

        // Nested savepoint rollback must preserve outer dirty head.
        expect(() =>
          log.transaction(() => {
            log.append('s1', draft({ t: 'headline', text: 'rolled-back' }));
            throw new Error('inner rollback');
          }),
        ).toThrow(/inner rollback/);

        log.append('s1', draft({ t: 'headline', text: 'e4' }));
        expect(headWrites()).toBe(0);
      });

      // Exactly 1 SQL upsert into session_heads for all 4 committed events on s1!
      expect(headWrites()).toBe(1);
      expect(log.head('s1')).toBe(4);
      expect(log.read('s1', 0).map((e) => (e.body as { text: string }).text)).toEqual(['e1', 'e2', 'e3', 'e4']);

      // Nested savepoint that forces flushDirtyHeads() via a SQL read (e.g. sessions()) and then rolls back
      // MUST restore dirtyHeads so the outer commit still persists session_heads on disk!
      log.transaction(() => {
        log.append('s_sp_flush', draft({ t: 'turn.started', turnId: 't_sp', inputIds: ['i_sp'] }, { turnId: 't_sp' }));
        expect(() =>
          log.transaction(() => {
            expect(log.sessions()).toContain('s_sp_flush');
            throw new Error('rollback after inner flush');
          }),
        ).toThrow(/rollback after inner flush/);
      });
      const spActive = log.activeSessions!().find((a) => a.sessionKey === 's_sp_flush');
      expect(spActive).toBeDefined();
      expect(spActive!.snapshot.turn?.turnId).toBe('t_sp');

      // compact() inside an outer transaction: outer commit must not clobber compacted lane_ctx_json.
      const inputBody = (id: string) => ({
        t: 'input.admitted' as const,
        inputId: id,
        disposition: 'observe_only' as const,
        input: {
          inputId: id,
          origin: { kind: 'human' as const, principal: { id: 'p:1', labels: ['owner'] }, evidence: 'platform_signed' as const, via: 'c:1', adapter: 'c' },
          content: [{ type: 'text' as const, text: `ctx-${id}` }],
          replyRoute: null,
          channelContext: { context: true },
        },
      });
      log.append('s_compact', draft(inputBody('c1')));
      log.append('s_compact', draft(inputBody('c2')));
      log.append('s_compact', draft(inputBody('c3')));
      log.transaction(() => {
        log.append('s_compact', draft(inputBody('c4')));
        log.compact('s_compact', 1); // cut = 3 -> filters c1,c2,c3 out of pendingCtx
      });
      const ctxAfter = log.laneContext!('s_compact');
      expect(ctxAfter.pendingCtx.map((p) => p.inputId)).toEqual(['c4']);

      // Reopen a fresh log on the same DB to verify persisted lane_ctx_json wasn't clobbered.
      const reopen = new SqliteSessionLog({ path: dbPath, writtenBy: 'test-v4-reopen' });
      try {
        expect(reopen.laneContext!('s_compact').pendingCtx.map((p) => p.inputId)).toEqual(['c4']);
      } finally {
        reopen.close();
      }

      // Deferred PASSIVE checkpoint runs outside COMMIT after walCheckpointCommits (= 3).
      const cpLogPath = join(root, 'deferred-cp.sqlite');
      const cpLog = new SqliteSessionLog({
        path: cpLogPath,
        writtenBy: 'test-cp',
        walCheckpointCommits: 3,
        walCheckpointBytes: 0,
      });
      try {
        // Spy on checkpoint() to prove it fires asynchronously after the 3rd commit, not inside COMMIT.
        const cpModes: string[] = [];
        const origCp = cpLog.checkpoint.bind(cpLog);
        cpLog.checkpoint = (mode = 'PASSIVE') => {
          cpModes.push(mode);
          origCp(mode);
        };
        cpLog.append('s1', draft({ t: 'headline', text: 'a' }));
        cpLog.append('s1', draft({ t: 'headline', text: 'b' }));
        cpLog.append('s1', draft({ t: 'headline', text: 'c' }));
        // Synchronously right after the 3rd commit, deferred checkpoint hasn't fired yet.
        expect(cpModes).toEqual([]);
        await new Promise((r) => setTimeout(r, 25));
        expect(cpModes).toEqual(['PASSIVE']);
      } finally {
        cpLog.close();
      }
    } finally {
      log.close();
    }
  });
});
