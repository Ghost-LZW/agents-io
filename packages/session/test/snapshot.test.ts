import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { spawnTracked, tmpDir } from '@agents-io/testkit';
import { SqliteSessionLog, snapshotSqliteFile } from '../src/index.js';

/*
 * The live-state preflight's snapshot (TS-5): a consistent copy of a database a serving daemon keeps
 * writing, taken without writing to it, fast enough to sit in every release.
 */

/** A "serving daemon": commits a batch every few milliseconds until killed. */
const WRITER = `
const { DatabaseSync } = require('node:sqlite');
const db = new DatabaseSync(process.argv[1]);
db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;');
const ins = db.prepare('INSERT INTO events (session_key, seq, json) VALUES (?, ?, ?)');
let seq = 0, n = 0;
setInterval(() => {
  db.exec('BEGIN');
  for (let i = 0; i < 20; i++) ins.run('writer', ++seq, JSON.stringify({ seq, pad: 'x'.repeat(400) }));
  db.exec('COMMIT');
  if (++n % 25 === 0) db.exec('PRAGMA wal_checkpoint(PASSIVE);');
  if (n === 1) process.stdout.write('ready\\n');
}, 3);
`;

function writerRows(path: string): number {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    return (db.prepare("SELECT count(*) AS n FROM events WHERE session_key = 'writer'").get() as { n: number }).n;
  } finally {
    db.close();
  }
}

describe('live-state preflight snapshot', () => {
  it('clones a database a daemon keeps writing: whole, at least what was committed before, one 0600 file, nothing written to the live one #TS-5', async () => {
    const dir = tmpDir('aio-snap-');
    const live = join(dir, 'log.sqlite');
    // The live database as a daemon leaves it: its body in the main file, a tail in the WAL, held open.
    const log = new SqliteSessionLog({ path: live, walCheckpointCommits: 0, walCheckpointBytes: 0 });
    log.db.exec('CREATE TABLE IF NOT EXISTS events_pad (k INTEGER PRIMARY KEY, v TEXT)');
    const pad = log.db.prepare('INSERT INTO events_pad (v) VALUES (?)');
    log.db.exec('BEGIN');
    for (let i = 0; i < 4000; i++) pad.run('y'.repeat(500));
    log.db.exec('COMMIT');
    log.db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
    log.db.exec('BEGIN');
    for (let i = 0; i < 1000; i++) pad.run('z'.repeat(500));
    log.db.exec('COMMIT');
    expect(statSync(`${live}-wal`).size).toBeGreaterThan(0);

    const writer = spawnTracked(process.execPath, ['-e', WRITER, live], { stdio: ['ignore', 'pipe', 'inherit'] });
    try {
      await new Promise<void>((resolve, reject) => {
        writer.stdout!.once('data', () => resolve());
        writer.once('exit', (code) => reject(new Error(`writer exited ${code}`)));
      });
      const before = writerRows(live);
      expect(before).toBeGreaterThan(0);

      const dst = join(dir, 'preflight', 'snapshot', 'log.sqlite');
      const r = await snapshotSqliteFile(live, dst);
      expect(r.method).toBe('clone');
      expect(r.cloneError).toBeUndefined();
      expect(r.bytes).toBe(statSync(dst).size);

      // One self-contained file, private, and whole.
      expect(existsSync(`${dst}-wal`)).toBe(false);
      expect(existsSync(`${dst}-shm`)).toBe(false);
      expect(statSync(dst).mode & 0o777).toBe(0o600);
      const copy = new DatabaseSync(dst, { readOnly: true });
      try {
        expect((copy.prepare('PRAGMA integrity_check').get() as { integrity_check: string }).integrity_check).toBe('ok');
        expect((copy.prepare('SELECT count(*) AS n FROM events_pad').get() as { n: number }).n).toBe(5000);
        expect(
          (copy.prepare("SELECT count(*) AS n FROM events WHERE session_key = 'writer'").get() as { n: number }).n,
        ).toBeGreaterThanOrEqual(before);
        expect(copy.prepare('SELECT schema_version FROM aio_schema_meta').get()).toEqual({ schema_version: log.schemaVersion });
      } finally {
        copy.close();
      }

      // Asked for SQLite's page copy, the same database is copied that way.
      const dst2 = join(dir, 'preflight', 'backup', 'log.sqlite');
      const b = await snapshotSqliteFile(live, dst2, { method: 'backup' });
      expect(b.method).toBe('backup');
      expect(writerRows(dst2)).toBeGreaterThanOrEqual(before);
    } finally {
      writer.kill('SIGKILL');
      log.close();
    }

    // Nobody has it open (no sidecars): nothing to pin, SQLite's copy of the quiet file, and no sidecar made.
    const quietPath = join(dir, 'quiet.sqlite');
    new SqliteSessionLog({ path: quietPath }).close();
    expect(existsSync(`${quietPath}-wal`)).toBe(false);
    const quiet = await snapshotSqliteFile(quietPath, join(dir, 'preflight', 'quiet', 'log.sqlite'));
    expect(quiet.method).toBe('backup');
    expect(existsSync(`${quietPath}-wal`)).toBe(false);
    expect(existsSync(`${quietPath}-shm`)).toBe(false);
  }, 30_000);
});
