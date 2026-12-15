import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fakeEnvelope } from '@agents-io/testkit';
import { DatabaseSync } from 'node:sqlite';
import { expect, it } from 'vitest';
import { channelRefOf, HostQueue, Router } from '@agents-io/session';
import type { InboundRoutingRecord } from '@agents-io/protocol';
import { IoItemStore } from '../src/io-items.js';

const day = 86_400_000;
const owner = { kind: 'human', principal: null, evidence: 'platform_signed', via: 'test', adapter: 'test' } as const;
const plain: InboundRoutingRecord = {
  operationId: 'a', sourceKey: 'key', sourceRef: 'ref', site: 'local', action: 'observe',
  status: 'queued', personalInbox: false, handler: null,
};
const assigned = { ...plain, handler: 'desk' };
const personal = { ...plain, operationId: 'b', personalInbox: true, status: 'pending' as const };

function setup(db: DatabaseSync, inboundDb = db) {
  let time = day;
  const now = () => time;
  const router = new Router({ db, agents: [], now });
  const queue = new HostQueue({ db: inboundDb, now });
  queue.register('backend:a', 'a');
  const open = () => new IoItemStore({
    recordsDb: db, routerDb: db, inboundDb, waitsDb: db, listenDb: db, now, authorize: () => ({ ok: true }),
  });
  function explain(inputId: string) {
    router.record({ inputId, at: now(), tableVersions: [], matched: [], principal: null, evidence: 'platform_signed' });
  }
  function add(inputId: string, text = inputId, to = 'a') {
    explain(inputId);
    const json = JSON.stringify({ to, input: { inputId }, envelope: { content: [{ type: 'text', text }] } });
    return Number(inboundDb.prepare('INSERT INTO host_inbound(channel_ref, at, target, json) VALUES (?, ?, ?, ?)')
      .run(inputId, now(), to, json).lastInsertRowid);
  }
  const count = () => db.prepare('SELECT count(*) AS n FROM routing_originals').get()!.n;
  return { open, queue, add, explain, count, advance: (ms: number) => { time += ms; } };
}

function original(store: IoItemStore, id: string, bodyOffset = 0) {
  const result = store.list(owner, { originalId: 'in:' + id, bodyOffset });
  if (!result.ok) throw new Error(result.code);
  return result.value.items[0];
}

it.each([true, false])('retains only selected projections through the queue cutoff until the router sweep (shared=%s)', async shared => {
  using db = new DatabaseSync(':memory:');
  using separate = new DatabaseSync(':memory:');
  const w = setup(db, shared ? db : separate);
  const store = w.open();
  const prefix = 'x'.repeat(49150) + '\0';
  const first = w.add('assigned', prefix + '🚲文\nBearer test-only');
  const last = w.add('personal', '');
  store.recordRouting('a', first, [assigned]);
  store.recordRouting('a', last, [personal]);
  store.recordRouting('a', w.add('ordinary'), [{ ...plain, receiptRef: 'accepted', status: 'delivered' }]);
  store.recordRouting('a', w.add('skip'), [{ ...plain, status: 'skipped' }]);
  w.queue.ack('backend:a', w.add('unrouted'));
  expect(w.count()).toBe(2);
  expect(db.prepare('SELECT count(*) AS n FROM routing_originals WHERE body_json LIKE ?').get('%test-only%')?.n).toBe(0);
  w.advance(day);
  expect(w.queue.prune()).toBe(0);
  expect(original(store, 'ordinary')?.body).toBe('ordinary');
  w.advance(1);
  expect(w.queue.prune()).toBe(5);
  expect(await w.queue.peek('a', { after: 0 })).toEqual([]);
  const again = w.open();
  for (const id of ['ordinary', 'skip', 'unrouted']) expect(original(again, id)).not.toHaveProperty('hasBody');
  expect(original(again, 'personal')).toMatchObject({ hasBody: true, body: '' });
  expect(original(again, 'assigned')?.body === prefix).toBe(true);
  expect(original(again, 'assigned', prefix.length)?.body).toBe('🚲文\nBearer [redacted]');
  expect(() => original(again, 'assigned', prefix.length + 1)).toThrow('bad_request');
  w.advance(6 * day);
  expect(w.count()).toBe(2);
  for (let i = 0; i < 995; i++) w.explain('tick');
  expect(w.count()).toBe(0);
  expect(original(again, 'assigned')).toBeUndefined();
});

it('uses the merged operations and first pin across staged changes, rejection, pruning and forget', () => {
  using db = new DatabaseSync(':memory:');
  const w = setup(db);
  const store = w.open();
  const pin = w.add('same', 'first');
  const later = w.add('same', 'later', 'b');
  expect(store.recordRouting('a', pin, [plain]).ok).toBe(true);
  expect(store.recordRouting('b', later, [personal, assigned]).ok).toBe(false);
  expect(w.count()).toBe(0);
  expect(store.recordRouting('b', later, [personal]).ok).toBe(true);
  store.recordRouting('a', pin, [assigned]);
  expect(w.count()).toBe(1);
  store.recordRouting('b', later, [{ ...personal, personalInbox: false }]);
  expect(w.count()).toBe(1);
  store.recordRouting('a', pin, [plain]);
  expect(w.count()).toBe(0);
  store.recordRouting('a', pin, [{ ...assigned, status: 'delivered' }]);
  store.recordRouting('a', pin, [plain]); // stale
  w.queue.ack('backend:a', pin);
  w.advance(day + 1);
  expect(w.queue.prune()).toBe(1);
  store.forgetRoutingSources('b');
  expect(original(store, 'same')?.body).toBe('first');
  store.forgetRoutingSources('a');
  expect(w.count()).toBe(0);
  expect(original(store, 'same')).not.toHaveProperty('hasBody');
  expect(store.recordRouting('b', later, [{ ...personal, operationId: 'new' }]).ok).toBe(true);
  expect(original(store, 'same')).not.toHaveProperty('hasBody');
});

it('rolls back a failed projection write and clears storage on explanation replacement', () => {
  using db = new DatabaseSync(':memory:');
  const w = setup(db);
  const store = w.open();
  const pin = w.add('one');
  db.exec('CREATE TEMP TRIGGER refuse BEFORE INSERT ON routing_originals BEGIN SELECT RAISE(IGNORE); END');
  expect(store.recordRouting('a', pin, [assigned])).toMatchObject({ ok: false, code: 'internal' });
  expect(db.prepare('SELECT routing FROM router_explain').get()?.routing).toBeNull();
  expect(db.prepare('SELECT 1 FROM routing_sources').get()).toBeUndefined();
  db.exec('DROP TRIGGER refuse');
  expect(store.recordRouting('a', pin, [assigned]).ok).toBe(true);
  db.exec('CREATE TEMP TRIGGER refuse_delete BEFORE DELETE ON routing_originals BEGIN SELECT RAISE(IGNORE); END');
  expect(store.recordRouting('a', pin, [plain])).toMatchObject({ ok: false, code: 'internal' });
  expect(original(store, 'one')?.routing).toEqual([assigned]);
  db.exec('DROP TRIGGER refuse_delete');
  w.explain('one');
  expect(w.count()).toBe(1);
  db.exec('INSERT OR REPLACE INTO router_explain(input_id, at, json) SELECT input_id, at, json FROM router_explain');
  expect(w.count()).toBe(0);
});

it.each([true, false])('upgrades available exact pins before first prune only once (shared=%s)', shared => {
  using db = new DatabaseSync(':memory:');
  using separate = new DatabaseSync(':memory:');
  const queueDb = shared ? db : separate;
  const w = setup(db, queueDb);
  // Start at the pre-upgrade schema, with operation links already established.
  db.exec(`
    ALTER TABLE router_explain ADD COLUMN routing TEXT;
    ALTER TABLE router_explain ADD COLUMN routing_cursor INTEGER;
    CREATE TABLE routing_sources(input_id TEXT, operation_id TEXT, cursor INTEGER, target TEXT,
      PRIMARY KEY(input_id, operation_id)) WITHOUT ROWID;
    CREATE INDEX routing_sources_cursor ON routing_sources(cursor);
  `);
  function seed(id: string, record: InboundRoutingRecord, to = 'a') {
    const cursor = w.add(id, 'original-' + id, to);
    db.prepare('UPDATE router_explain SET routing = ?, routing_cursor = ? WHERE input_id = ?')
      .run(JSON.stringify([record]), cursor, id);
    db.prepare('INSERT INTO routing_sources VALUES (?, ?, ?, ?)').run(id, record.operationId, cursor, 'a');
    return cursor;
  }
  seed('assigned', assigned);
  seed('personal', personal);
  seed('ordinary', plain);
  const gone = seed('gone', assigned);
  queueDb.prepare('DELETE FROM host_inbound WHERE cursor = ?').run(gone);
  const mismatch = seed('mismatch', assigned);
  queueDb.prepare("UPDATE host_inbound SET json = json_set(json, '$.input.inputId', 'other') WHERE cursor = ?").run(mismatch);
  seed('different-target', assigned, 'b');
  const later = w.add('gone', 'revision', 'b');
  w.queue.ack('backend:a', mismatch);
  w.advance(day + 1);
  const store = w.open();
  expect(w.count()).toBe(2);
  expect(original(store, 'mismatch')).not.toHaveProperty('hasBody');
  expect(original(store, 'different-target')).not.toHaveProperty('hasBody');
  expect(w.queue.prune()).toBe(4);
  expect(store.recordRouting('b', later, [personal]).ok).toBe(true);
  const again = w.open();
  expect(original(again, 'assigned')?.body).toBe('original-assigned');
  expect(original(again, 'personal')?.body).toBe('original-personal');
  expect(original(again, 'gone')).not.toHaveProperty('hasBody');
  expect(original(again, 'ordinary')).not.toHaveProperty('hasBody');
  expect(w.count()).toBe(2);
});

it('drops the last assignment after pruning and cannot recreate it from a later revision or cached page', () => {
  using db = new DatabaseSync(':memory:');
  const w = setup(db);
  const store = w.open();
  const pin = w.add('same', 'z'.repeat(50000));
  expect(store.recordRouting('a', pin, [assigned]).ok).toBe(true);
  w.queue.ack('backend:a', pin);
  w.advance(day + 1);
  expect(w.queue.prune()).toBe(1);
  w.add('same', 'later');
  const offset = original(store, 'same')?.bodyNext;
  expect(offset).toBe(49152);
  expect(store.recordRouting('a', pin, [plain]).ok).toBe(true);
  expect(original(store, 'same', offset)).not.toHaveProperty('body');
  expect(store.recordRouting('a', pin, [assigned]).ok).toBe(true);
  expect(w.count()).toBe(0);
  expect(original(store, 'same')).not.toHaveProperty('hasBody');
});

it.each(['edit', 'account', 'metadata'])('rejects an unproven fan-out after pruning and reopen (%s)', change => {
  using db = new DatabaseSync(':memory:');
  const w = setup(db);
  const first = w.open();
  w.explain('same');
  const env = fakeEnvelope({ id: 'same', text: 'original' });
  function append(to: string, envelope: typeof env) {
    return w.queue.append({
      account: envelope.account, channelRef: channelRefOf(envelope), envelope, to, bindingId: to, receivedAt: day,
      input: { inputId: 'same', origin: owner, content: envelope.content, channelContext: {} },
    }).cursor;
  }
  const a = append('a', env);
  const b = append('b', change === 'edit' ? fakeEnvelope({ id: 'same', text: 'edited' })
    : change === 'account' ? { ...env, account: 'other' } : { ...env, sender: { ...env.sender, channelUserId: 'other' } });
  expect(first.recordRouting('a', a, [plain]).ok).toBe(true);
  w.queue.ack('backend:a', a);
  w.advance(day + 1);
  expect(w.queue.prune()).toBe(1);
  expect(w.open().recordRouting('b', b, [personal]).ok).toBe(true);
  expect(original(w.open(), 'same')).not.toHaveProperty('hasBody');
  expect(w.count()).toBe(0);
});

it('fences a forgotten cursor while still queued, across a cached page, new receipts and reopen', () => {
  using db = new DatabaseSync(':memory:');
  using queue = new DatabaseSync(':memory:');
  const w = setup(db, queue);
  const store = w.open();
  const pin = w.add('same', 'x'.repeat(50000));
  const later = w.add('same', 'revision', 'b');
  expect(store.recordRouting('a', pin, [assigned]).ok).toBe(true);
  const offset = original(store, 'same')!.bodyNext!;
  expect(offset).toBe(49152);
  w.open().forgetRoutingSources('a');
  expect(original(store, 'same', offset)).not.toHaveProperty('hasBody');
  expect(w.open().recordRouting('b', later, [personal]).ok).toBe(true);
  expect(original(w.open(), 'same')).not.toHaveProperty('hasBody');
  expect(w.count()).toBe(0);
  const fresh = w.add('fresh');
  expect(store.recordRouting('a', fresh, [assigned]).ok).toBe(true);
  expect(original(store, 'fresh')?.body).toBe('fresh');
});

it('uses the authorized snapshot and cannot reselect a same-cursor replacement', () => {
  using db = new DatabaseSync(':memory:');
  using queue = new DatabaseSync(':memory:');
  const w = setup(db, queue);
  const store = w.open();
  const pin = w.add('one', 'x'.repeat(50000));
  db.function('swap', () => {
    queue.exec("UPDATE host_inbound SET json = json_set(json, '$.envelope.content[0].text', 'different')");
    return 1;
  });
  db.exec('CREATE TEMP TRIGGER swap AFTER INSERT ON routing_sources BEGIN SELECT swap(); END');
  expect(store.recordRouting('a', pin, [assigned]).ok).toBe(true);
  const page = original(store, 'one')!;
  expect(page.body).toBe('x'.repeat(49152));
  expect(store.recordRouting('a', pin, [plain]).ok).toBe(true);
  expect(original(store, 'one', page.bodyNext)).not.toHaveProperty('hasBody');
  expect(w.open().recordRouting('a', pin, [assigned]).ok).toBe(true);
  expect(original(store, 'one')).not.toHaveProperty('hasBody');
});

it('agrees on availability for malformed and mismatched queue rows and preserves invalid offset errors', () => {
  using db = new DatabaseSync(':memory:');
  const w = setup(db);
  const store = w.open();
  const pin = w.add('one');
  expect(store.recordRouting('a', pin, [plain]).ok).toBe(true);
  w.add('two');
  expect(() => original(store, 'two', 4)).toThrow('bad_request');
  for (const json of ["json_set(json, '$.to', 'wrong')", "json_set(json, '$.to', target, '$.envelope.content', json('[null]'))",
    "json_set(json, '$.envelope.content', json('[{\"type\":\"text\",\"text\":42}]'))", "'{'"]) {
    db.exec(`UPDATE host_inbound SET json = ${json}`);
    for (const id of ['one', 'two']) expect(original(store, id)).not.toHaveProperty('hasBody');
    const list = store.list(owner, {});
    expect(list.ok && list.value.items.every(i => !i.hasBody)).toBe(true);
  }
  db.exec("UPDATE router_explain SET routing = '{'");
  expect(w.open().recordRouting('a', pin, [assigned]).ok).toBe(false);
});

it.each(['delete', 'wal'])('migrates a linkless legacy pin on a shared file (%s)', journal => {
  const dir = mkdtempSync(join(tmpdir(), 'originals-'));
  try {
    const file = join(dir, 'test.db');
    using db = new DatabaseSync(file);
    db.exec('PRAGMA journal_mode=' + journal);
    using second = new DatabaseSync(file);
    const w = setup(db, journal === 'delete' ? second : db);
    const pin = w.add('legacy');
    db.exec('ALTER TABLE router_explain ADD COLUMN routing TEXT; ALTER TABLE router_explain ADD COLUMN routing_cursor INTEGER');
    db.prepare('UPDATE router_explain SET routing = ?, routing_cursor = ?').run(JSON.stringify([assigned]), pin);
    const store = w.open();
    expect(w.count()).toBe(1);
    expect(original(store, 'legacy')?.body).toBe('legacy');
    store.forgetRoutingSources('a');
    expect(original(w.open(), 'legacy')).not.toHaveProperty('hasBody');
    expect(w.count()).toBe(0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

it('rolls a refused identity write back with the receipt and treats a disappearing first page as unavailable', () => {
  using db = new DatabaseSync(':memory:');
  const w = setup(db);
  const store = w.open();
  const cursor = w.add('one');
  db.exec('CREATE TEMP TRIGGER refuse BEFORE INSERT ON routing_proofs BEGIN SELECT RAISE(IGNORE); END');
  expect(store.recordRouting('a', cursor, [plain])).toMatchObject({ ok: false, code: 'internal' });
  expect(db.prepare('SELECT routing_cursor FROM router_explain').get()?.routing_cursor).toBeNull();
  expect(db.prepare('SELECT 1 FROM routing_sources').get()).toBeUndefined();
  db.exec(`
    DROP TRIGGER refuse;
    CREATE TEMP TRIGGER stale AFTER INSERT ON routing_originals BEGIN
      UPDATE router_explain SET routing_cursor = 99;
    END;
  `);
  expect(store.recordRouting('a', cursor, [assigned])).toMatchObject({ ok: false, code: 'internal' });
  expect(db.prepare('SELECT routing_cursor FROM router_explain').get()?.routing_cursor).toBeNull();
  db.exec('DROP TRIGGER stale');
  expect(store.recordRouting('a', cursor, [assigned]).ok).toBe(true);
  expect(store.list(owner, {})).toMatchObject({ value: { items: [{ hasBody: true }] } });
  db.exec("DELETE FROM host_inbound; UPDATE routing_originals SET body_json = '{'");
  expect(original(store, 'one')).not.toHaveProperty('hasBody');
  const list = store.list(owner, {});
  expect(list.ok && list.value.items[0]?.hasBody).toBeUndefined();
});
