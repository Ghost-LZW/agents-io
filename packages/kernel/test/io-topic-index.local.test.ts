import { DatabaseSync } from 'node:sqlite';
import { expect, it, vi } from 'vitest';
import { IoItemStore } from '../src/io-items.js';

function open(db: DatabaseSync) {
  return new IoItemStore({
    recordsDb: db, routerDb: db, listenDb: db, waitsDb: db, authorize: () => ({ ok: true }),
  });
}

it('allows absent sources and a listen store that predates topic', () => {
  using db = new DatabaseSync(':memory:');
  open(db);
  db.exec('CREATE TABLE listen_items (id TEXT PRIMARY KEY, created_at INTEGER, request_id TEXT)');
  open(db);
  expect(db.prepare("SELECT name FROM sqlite_schema WHERE name = 'listen_items_topic'").get()).toBeUndefined();
});

it('seeks sparse topic history on existing sources and keeps the unfiltered inbound time index', () => {
  using db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE router_explain (input_id TEXT PRIMARY KEY, at INTEGER NOT NULL, json TEXT NOT NULL);
    CREATE INDEX router_explain_at ON router_explain (at);
    INSERT INTO router_explain VALUES ('bad', 1, '{'), ('hit', 1, '{"topic":"job"}'), ('null', 1, '{"topic":null}');
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i < 100)
      INSERT INTO router_explain SELECT i, i, '{}' FROM n;
    CREATE TABLE listen_items (
      id TEXT PRIMARY KEY, target, kind, from_id, meta_json, summary, body, child, event, request_id,
      created_at INTEGER, delivered_at, state, topic TEXT, urgent, delivery_mode
    );
  `);
  open(db);
  db.exec("INSERT INTO router_explain (input_id, at, json) VALUES ('later', 2, 'invalid')");
  const version = db.prepare('PRAGMA schema_version');
  const before = version.get();
  const store = open(db);
  expect(version.get()).toEqual(before);

  // Explain the statements actually prepared for a page, including cursor predicates.
  const prepare = vi.spyOn(db, 'prepare');
  const owner = { kind: 'human', principal: null, evidence: 'platform_signed', via: 'test', adapter: 'test' } as const;
  function plan(table: string) {
    const sql = prepare.mock.calls.find(([s]) => s.includes(`FROM ${table}`) && s.includes('LIMIT ?'))![0];
    const details = db.prepare('EXPLAIN QUERY PLAN ' + sql).all().map(row => row.detail).join(' ');
    return details;
  }
  expect(store.list(owner, { topic: 'job' })).toMatchObject({ value: { items: [{ id: 'in:hit' }] } });
  for (const [table, index, key] of [
    ['router_explain', 'router_explain_topic', '<expr>'],
    ['listen_items', 'listen_items_topic', 'topic'],
    ['io_item_outcomes', 'io_item_outcomes_sent_topic', 'sent_topic'],
  ] as const) {
    const details = plan(table);
    expect(details).toContain(`SEARCH ${table} USING INDEX ${index} (${key}=?`);
    expect(details).not.toContain('TEMP B-TREE');
    expect(db.prepare(`PRAGMA index_list(${table})`).all()).toContainEqual(expect.objectContaining({ name: index, partial: 1 }));
  }
  prepare.mockClear();
  store.list(owner, { kind: 'channel_message' });
  expect(plan('router_explain')).toContain('USING INDEX router_explain_at_id');
});
