#!/usr/bin/env node
// Time the live-state preflight's two snapshot methods on a synthetic database of a live host's shape,
// on the storage the host really uses, while a writer keeps committing (as a serving daemon does).
//
//   node scripts/bench-preflight-snapshot.mjs <scratch dir on the data volume> [--mib 1100] [--keep]
//
// Standalone (node:sqlite only), so it runs on a host with any release installed: it mirrors
// `snapshotSqliteFile` in packages/session/src/sqlite-log.ts (`clone` and `backup`). Prints one JSON line.
import { fork } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { constants, existsSync, mkdirSync, rmSync, statSync } from 'node:fs';
import { copyFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { DatabaseSync, backup } from 'node:sqlite';

if (process.argv[2] === '--writer') {
  // Child: the "serving daemon". Commits a small batch every 20 ms until told to stop.
  const db = new DatabaseSync(process.argv[3]);
  db.exec('PRAGMA busy_timeout = 5000; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA wal_autocheckpoint = 0;');
  const ins = db.prepare('INSERT INTO events (session_key, seq, json) VALUES (?, ?, ?)');
  let seq = 0;
  let commits = 0;
  const t = setInterval(() => {
    db.exec('BEGIN');
    for (let i = 0; i < 20; i++) ins.run('live-writer', ++seq, JSON.stringify({ t: 'text.delta', seq, pad: 'x'.repeat(600) }));
    db.exec('COMMIT');
    commits++;
    if (commits % 50 === 0) db.exec('PRAGMA wal_checkpoint(PASSIVE);');
  }, 20);
  process.on('message', (m) => {
    if (m === 'stop') {
      clearInterval(t);
      db.close();
      process.send?.({ commits, rows: seq }, () => process.exit(0));
    }
  });
  process.send?.('ready');
} else {
  await main();
}

async function main() {
  const dir = resolve(process.argv[2] ?? '');
  const mibArg = process.argv.indexOf('--mib');
  const targetBytes = (mibArg > 0 ? Number(process.argv[mibArg + 1]) : 1100) * 1024 * 1024;
  const keep = process.argv.includes('--keep');
  if (!process.argv[2]) throw new Error('usage: bench-preflight-snapshot.mjs <scratch dir> [--mib N] [--keep]');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const live = join(dir, 'log.sqlite');
  const out = { dir, targetMiB: targetBytes / 1048576 };
  let builder;
  let writer;
  try {
    const t0 = Date.now();
    builder = build(live, targetBytes);
    out.buildMs = Date.now() - t0;
    out.liveBytes = statSync(live).size;
    out.liveWalBytes = existsSync(`${live}-wal`) ? statSync(`${live}-wal`).size : 0;

    writer = fork(new URL(import.meta.url).pathname, ['--writer', live], { stdio: ['ignore', 'inherit', 'inherit', 'ipc'] });
    await new Promise((r) => writer.once('message', r));

    let t = Date.now();
    await backupSnapshot(live, join(dir, 'backup.sqlite'));
    out.backupMs = Date.now() - t;
    rmSync(join(dir, 'backup.sqlite'), { force: true });

    t = Date.now();
    const pinnedRows = await cloneSnapshot(live, join(dir, 'clone.sqlite'));
    out.cloneMs = Date.now() - t;
    out.cloneCopyMs = cloneCopyMs;

    const stopped = await new Promise((r) => {
      writer.once('message', r);
      writer.send('stop');
    });
    out.writer = stopped;

    // Correctness of the clone taken under concurrent commits: whole, and at least the pinned state.
    const c = new DatabaseSync(join(dir, 'clone.sqlite'), { readOnly: true });
    t = Date.now();
    out.cloneQuickCheck = c.prepare('PRAGMA quick_check').get().quick_check;
    out.quickCheckMs = Date.now() - t;
    const cloneRows = c.prepare("SELECT count(*) n FROM events WHERE session_key = 'live-writer'").get().n;
    out.cloneWriterRows = { pinned: pinnedRows, inCopy: cloneRows, ok: cloneRows >= pinnedRows };
    c.close();
  } catch (err) {
    out.error = err instanceof Error ? err.stack : String(err);
  } finally {
    if (writer && writer.exitCode === null) writer.kill('SIGKILL');
    builder?.close();
    if (!keep) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
  }
  console.log(JSON.stringify(out));
}

/** A database shaped like a live host's: `events` WITHOUT ROWID, ~700-byte JSON rows across ~450 sessions, a ~38 MB WAL. */
function build(path, targetBytes) {
  const db = new DatabaseSync(path);
  db.exec(`PRAGMA journal_mode = DELETE; PRAGMA synchronous = OFF;
    CREATE TABLE IF NOT EXISTS events (session_key TEXT NOT NULL, seq INTEGER NOT NULL, json TEXT NOT NULL, PRIMARY KEY (session_key, seq)) WITHOUT ROWID;
    CREATE TABLE IF NOT EXISTS aio_schema_meta (id INTEGER PRIMARY KEY CHECK (id = 1), schema_version INTEGER NOT NULL, min_reader_version INTEGER NOT NULL, written_by TEXT NOT NULL, updated_at INTEGER NOT NULL);
    CREATE TABLE IF NOT EXISTS session_turns (session_key TEXT NOT NULL, turn_key TEXT NOT NULL, json TEXT, PRIMARY KEY (session_key, turn_key)) WITHOUT ROWID;
    INSERT OR REPLACE INTO aio_schema_meta VALUES (1, 4, 1, 'bench', 0);`);
  const words = Array.from({ length: 4000 }, () => randomBytes(3 + (Math.random() * 6) | 0).toString('base64url'));
  const text = (n) => Array.from({ length: n }, () => words[(Math.random() * words.length) | 0]).join(' ');
  const ins = db.prepare('INSERT INTO events (session_key, seq, json) VALUES (?, ?, ?)');
  const turn = db.prepare('INSERT OR IGNORE INTO session_turns (session_key, turn_key, json) VALUES (?, ?, ?)');
  const sessions = Array.from({ length: 445 }, (_, i) => `remote:m${i % 4}:b_${randomBytes(12).toString('hex')}`);
  const seqs = new Map();
  let batch = 0;
  const walTail = 38 * 1024 * 1024;
  let inWal = false;
  for (;;) {
    db.exec('BEGIN');
    for (let i = 0; i < 2000; i++) {
      const s = sessions[(Math.random() * sessions.length) | 0];
      const seq = (seqs.get(s) ?? 0) + 1;
      seqs.set(s, seq);
      const body = { t: ['text.delta', 'item.progress', 'turn.started', 'text.snapshot'][seq % 4], turnId: `t_${(seq / 40) | 0}`, at: Date.now(), text: text(60 + ((Math.random() * 120) | 0)) };
      ins.run(s, seq, JSON.stringify(body));
      if (seq % 15 === 0) turn.run(s, `t_${(seq / 40) | 0}`, JSON.stringify({ status: 'completed' }));
    }
    db.exec('COMMIT');
    batch++;
    const size = statSync(path).size + (existsSync(`${path}-wal`) ? statSync(`${path}-wal`).size : 0);
    if (!inWal && size >= targetBytes - walTail) {
      // The body is in the main file; what follows stays in the WAL, uncheckpointed.
      db.exec('PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;');
      inWal = true;
    }
    if (size >= targetBytes) break;
  }
  // Leave the tail in the WAL, as a serving daemon's database has it (the caller closes it at the end).
  return db;
}

async function backupSnapshot(src, dst) {
  const db = new DatabaseSync(src, { readOnly: true });
  try {
    db.exec('PRAGMA busy_timeout = 5000;');
    await backup(db, dst, { rate: 0x7fffffff });
  } finally {
    db.close();
  }
}

var cloneCopyMs = 0; // var: main() runs before this line is reached
async function cloneSnapshot(src, dst) {
  const t0 = Date.now();
  const live = new DatabaseSync(src, { readOnly: true });
  let pinnedRows;
  try {
    live.exec('PRAGMA busy_timeout = 5000;');
    live.exec('BEGIN');
    pinnedRows = live.prepare("SELECT count(*) n FROM events WHERE session_key = 'live-writer'").get().n;
    await copyFile(src, dst, constants.COPYFILE_FICLONE);
    if (existsSync(`${src}-wal`)) await copyFile(`${src}-wal`, `${dst}-wal`, constants.COPYFILE_FICLONE);
  } finally {
    try {
      live.exec('ROLLBACK');
    } catch {}
    live.close();
  }
  cloneCopyMs = Date.now() - t0;
  const copy = new DatabaseSync(dst);
  try {
    copy.exec('PRAGMA busy_timeout = 5000; PRAGMA wal_checkpoint(TRUNCATE);');
  } finally {
    copy.close();
  }
  return pinnedRows;
}
