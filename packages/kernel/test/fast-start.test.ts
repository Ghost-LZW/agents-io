import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { PROTOCOL_VERSION, type HarnessEvent, type InputRecord, type ReplyRoute, type SessionEvent } from '@agents-io/protocol';
import { Hub, SqliteSessionLog, WaitRegistry } from '@agents-io/session';
import { FakeChannel, FakeHarness } from '@agents-io/testkit';
import { LogTurns } from '../../../harness/remote/src/filter.js';
import { resolveConfig } from '../src/config.js';
import { coreRegistries } from '../src/core.js';
import { FeedDeliverer } from '../src/feed-deliverer.js';
import { Gateway } from '../src/gateway.js';
import { DaemonRecords } from '../src/records.js';
import { SessionIndex } from '../src/session-index.js';
import { cleanups, tmp } from './helpers.js';

const route = (conversationId = 'c1'): ReplyRoute => ({ channel: 'fake', account: 'default', conversationId });

function makeInput(id: string, text: string, conversationId = 'c1'): InputRecord {
  return {
    inputId: id,
    origin: { kind: 'human', principal: { id: 'fake:alice', labels: ['owner'] }, evidence: 'platform_signed', via: `fake:default:${conversationId}`, adapter: 'fake' },
    content: [{ type: 'text', text }],
    replyRoute: route(conversationId),
    channelContext: { senderId: 'alice', senderName: 'Alice', conversationId },
  };
}

/** Seed a synthetic v3 SQLite log + populated daemon_* (incl. tombstoned daemon_outbox) + wait_notices. */
function seedKernelDb(dataDir: string, totalEvents: number, numSessions = 117): { dbPath: string; totalSeeded: number } {
  mkdirSync(dataDir, { recursive: true });
  const dbPath = join(dataDir, 'log.sqlite');
  const v3 = new SqliteSessionLog({ path: dbPath, schemaVersion: 3, minReaderVersion: 1, writtenBy: 'v3-seed' });
  const db = v3.db;

  // Zipf weights across interactive + 7 historical run:* sessions.
  const weights: number[] = [];
  let sumW = 0;
  for (let i = 0; i < numSessions; i++) {
    const w = 1 / Math.pow(i + 1, 1.15);
    weights.push(w);
    sumW += w;
  }
  const counts = weights.map((w) => Math.max(8, Math.round((w / sumW) * totalEvents)));
  const insertEv = db.prepare('INSERT INTO events (session_key, seq, json) VALUES (?, ?, ?)');
  const baseTs = Date.now() - 3_600_000;
  let totalSeeded = 0;

  db.exec('BEGIN IMMEDIATE');
  try {
    for (let s = 0; s < numSessions; s++) {
      const isRun = s >= numSessions - 7;
      const key = isRun ? `run:r${String(s).padStart(3, '0')}` : `s:main:${String(s).padStart(3, '0')}`;
      const target = counts[s]!;
      let seq = 0;
      const push = (body: SessionEvent['body'], extra: Partial<SessionEvent> = {}) => {
        seq++;
        totalSeeded++;
        const ev: SessionEvent = {
          v: PROTOCOL_VERSION,
          sessionKey: key,
          seq,
          harness: 'fake',
          generation: 1,
          visibility: 'participants',
          ts: baseTs + seq * 10,
          level: 'primary',
          audience: 'status',
          durability: 'durable',
          ...extra,
          body,
        };
        insertEv.run(key, seq, JSON.stringify(ev));
      };

      push({ t: 'session.placed', machine: 'local', kind: 'fake', cwd: dataDir });
      push({ t: 'session.bound', nativeId: `nat_${s}` });
      let turnIdx = 0;
      while (seq < target - 5) {
        turnIdx++;
        const tid = `t_${s}_${turnIdx}`;
        const iid = `in_${s}_${turnIdx}`;
        push({ t: 'input.admitted', inputId: iid, disposition: 'new_turn', input: makeInput(iid, `msg ${s}/${turnIdx}`, `c_${s}`) });
        push({ t: 'turn.started', turnId: tid, inputIds: [iid], replyRoute: route(`c_${s}`) }, { turnId: tid });
        if (turnIdx % 5 === 0 && seq < target - 4) {
          const rid = `req_${s}_${turnIdx}`;
          push(
            {
              t: 'request.opened',
              requestId: rid,
              kind: 'tool_approval',
              title: `Approve ${rid}`,
              risk: {},
              allowedDecisions: ['allow_once', 'deny'],
              allowAlways: false,
              defaultDeny: true,
              resolver: { kind: 'human', principals: ['fake:alice'], routes: [] },
            },
            { turnId: tid, audience: 'approval' },
          );
          push(
            { t: 'request.resolved', requestId: rid, decision: { kind: 'allow_once' }, by: { kind: 'human', id: 'fake:alice' } },
            { turnId: tid, audience: 'approval' },
          );
        }
        push({ t: 'text.snapshot', text: `reply ${s}/${turnIdx}`.repeat(6), final: true }, { turnId: tid, audience: 'answer' });
        push({ t: 'input.consumed', turnId: tid, inputIds: [iid] }, { turnId: tid });
        push({ t: 'turn.completed', turnId: tid, status: 'completed' }, { turnId: tid });
      }
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  // Populate daemon_* tables (including DL-2 tombstones `at = 0` in daemon_outbox) and wait_notices.
  const records = new DaemonRecords({ db });
  const waits = new WaitRegistry({ db });
  const daemonRows = Math.max(500, Math.floor(totalEvents / 10));
  const liveAt = Date.now() - 60_000;
  const insIn = db.prepare('INSERT OR IGNORE INTO daemon_inputs (account, channel_ref, at, json) VALUES (?, ?, ?, ?)');
  const insOut = db.prepare('INSERT OR IGNORE INTO daemon_outbox (operation_id, at, json) VALUES (?, ?, ?)');
  const insOb = db.prepare('INSERT OR IGNORE INTO daemon_outbound (operation_id, channel, provider_message_id, sent_message_id, at, json, backend) VALUES (?, ?, ?, ?, ?, ?, ?)');
  const insObPart = db.prepare('INSERT OR IGNORE INTO daemon_outbound_parts (channel, provider_message_id, operation_id, at) VALUES (?, ?, ?, ?)');
  const insCause = db.prepare('INSERT OR IGNORE INTO daemon_causes (input_id, session_key, chain, hop, at, json) VALUES (?, ?, ?, ?, ?, ?)');
  const insNotice = db.prepare(
    "INSERT OR IGNORE INTO wait_notices (principal, at, wait_id, source, event_id, child, event, final, block) VALUES (?, ?, NULL, 'notice', ?, ?, 'notice', 0, ?)",
  );

  db.exec('BEGIN IMMEDIATE');
  try {
    for (let i = 0; i < daemonRows; i++) {
      insIn.run('default', `ref_${i}`, liveAt, '{}');
      // Half of daemon_outbox are permanent tombstones (at = 0, DL-2).
      insOut.run(`op_${i}`, i % 2 === 0 ? 0 : liveAt, '{"status":"delivered"}');
      insOb.run(`op_${i}`, 'fake', `pm_${i}`, `pm_${i}`, liveAt, '{}', i % 10 === 0 ? 'be1' : null);
      insObPart.run('fake', `pmp_${i}`, `op_${i}`, liveAt);
      insCause.run(`in_${i}`, 's:main:000', 'c1', 0, liveAt, '{}');
      insNotice.run('fake:alice', liveAt - 86_400_000 * 60, `other:${i}`, 's:main:000', '{"event":"notice","code":"other","text":"old"}');
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  // Keep references used so linters stay happy.
  expect(records.db).toBe(db);
  expect(waits.db).toBe(db);
  v3.close();
  return { dbPath, totalSeeded };
}

function explain(db: DatabaseSync, sql: string, ...params: (string | number | null)[]): string[] {
  return (db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as { detail: string }[]).map((r) => r.detail);
}

describe('Fast start on large logs (kernel layer, A1/A3)', () => {
  it('A1: EXPLAIN QUERY PLAN for DaemonRecords startup prunes and FeedDeliverer critical backfill has zero full-table SCANs #DL-2 #TS-7', () => {
    const db = new DatabaseSync(':memory:');
    new DaemonRecords({ db });
    new WaitRegistry({ db });
    try {
      const plans: Record<string, string[]> = {
        inPrune: explain(db, 'DELETE FROM daemon_inputs WHERE at < ?', 1000),
        outPrune: explain(db, "UPDATE daemon_outbox SET at = 0, json = json_remove(json, '$.error') WHERE at > 0 AND at < ?", 1000),
        obPrune: explain(db, 'DELETE FROM daemon_outbound WHERE at < ? AND backend IS NULL', 1000),
        obPartPrune: explain(
          db,
          'DELETE FROM daemon_outbound_parts WHERE at < ? AND operation_id NOT IN (SELECT operation_id FROM daemon_outbound WHERE backend IS NOT NULL)',
          1000,
        ),
        causePrune: explain(db, 'DELETE FROM daemon_causes WHERE at < ?', 1000),
        criticalBackfill: explain(
          db,
          `SELECT seq, principal, at, event_id, child, block, read_at FROM wait_notices
           WHERE wait_id IS NULL AND (event_id LIKE 'turn_cut:%' OR event_id LIKE 'request_parked:%') AND at >= ?
           ORDER BY +seq ASC`,
          1000,
        ),
      };

      for (const [name, lines] of Object.entries(plans)) {
        const joined = lines.join(' | ');
        expect(joined, `${name} must not full-table SCAN daemon_*`).not.toMatch(/SCAN daemon_\w+\b(?! USING (?:COVERING )?INDEX)/);
        expect(joined, `${name} must not full-table SCAN wait_notices`).not.toMatch(/SCAN wait_notices\b(?! USING (?:COVERING )?INDEX)/);
      }
      expect(plans.inPrune.join(' ')).toContain('idx_daemon_inputs_at');
      expect(plans.outPrune.join(' ')).toContain('idx_daemon_outbox_live_at');
      expect(plans.obPrune.join(' ')).toContain('idx_daemon_outbound_prune');
      expect(plans.obPartPrune.join(' ')).toContain('idx_daemon_outbound_parts_at');
      expect(plans.obPartPrune.join(' ')).toContain('idx_daemon_outbound_backend');
      expect(plans.causePrune.join(' ')).toContain('idx_daemon_causes_at');
      expect(plans.criticalBackfill.join(' ')).toContain('idx_wait_notices_free_at');
    } finally {
      db.close();
    }
  });

  it('A1: end-to-end Gateway.start() on 1x (5k) vs 10x (50k) synthetic Zipf logs scales O(1)/O(active) (ratio < 2.0, ceiling < 500ms) #TS-7 #RS-2 #DL-2', async () => {
    const dirWarm = tmp('aio-fs-gw-warm-');
    const dir1x = tmp('aio-fs-gw-1x-');
    const dir10x = tmp('aio-fs-gw-10x-');
    seedKernelDb(dirWarm, 1_000, 30);
    const s1x = seedKernelDb(dir1x, 5_000, 117);
    const s10x = seedKernelDb(dir10x, 50_000, 117);

    const reg = coreRegistries();
    const startOnce = async (dir: string) => {
      const cfg = resolveConfig({ dataDir: dir, policy: { owners: ['fake:alice'] }, local: { principal: 'me' }, cwd: dir }, { env: {}, baseDir: dir, cwd: dir, ...reg });
      const t0 = performance.now();
      const gw = await Gateway.start({
        config: cfg,
        ...reg,
        listen: false,
        harness: new FakeHarness(),
        logger: () => {},
      });
      const elapsed = performance.now() - t0;
      await gw.stop();
      return elapsed;
    };

    // First start runs one-time v3->v4 backfill + SessionIndex build.
    await startOnce(dirWarm);
    await startOnce(dir1x);
    await startOnce(dir10x);

    // Measure steady-state starts (what restarts and two-slot handovers run) using the median of 5 interleaved runs.
    await startOnce(dirWarm);
    const samples1x: number[] = [];
    const samples10x: number[] = [];
    for (let i = 0; i < 5; i++) {
      samples1x.push(await startOnce(dir1x));
      samples10x.push(await startOnce(dir10x));
    }
    const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;
    const ms1x = median(samples1x);
    const ms10x = median(samples10x);
    const ratio = ms10x / Math.max(ms1x, 10);

    console.info(`[fast-start A1] Gateway.start() median(5) 1x (${s1x.totalSeeded} evs): ${ms1x.toFixed(1)} ms | 10x (${s10x.totalSeeded} evs): ${ms10x.toFixed(1)} ms | ratio: ${ratio.toFixed(2)}x`);
    expect(ms1x).toBeLessThan(500);
    expect(ms10x).toBeLessThan(500);
    expect(ratio).toBeLessThan(2.0);
  }, 30_000);

  it('A3: SessionIndex first_line_seq watermark avoids repeated full-session scans on observed sessions without user_message, and observedKeys()/paneKeys() match #PL-6 #PL-10', () => {
    const log = new SqliteSessionLog({ path: ':memory:' });
    const readCalls: Array<{ key: string; fromSeq: number }> = [];
    const makeSources = () => ({
      heads: () => log.heads(),
      read: (key: string, fromSeq: number) => {
        readCalls.push({ key, fromSeq });
        return log.read(key, fromSeq);
      },
      tableSessions: () => [],
      tables: () => ({}),
    });

    const obsDecl = { input: 'pane' as const, answers: 'screen' as const, interrupt: 'keys' as const, fidelity: 'transcript' as const };
    const paneDecl = { ...obsDecl, origin: 'pane' as const, pane: { id: 'p1', label: 'tab1' } };

    const idx1 = new SessionIndex(log.db, makeSources());
    idx1.fold(log.append('obs:1', { ts: 100, level: 'primary', audience: 'status', durability: 'durable', harness: 'observe', body: { t: 'session.bound', nativeId: 'n1', observe: obsDecl } }));
    idx1.fold(log.append('obs:1', { ts: 110, level: 'primary', audience: 'status', durability: 'durable', harness: 'observe', body: { t: 'headline', text: 'working' } }));
    idx1.fold(log.append('pane:1', { ts: 120, level: 'primary', audience: 'status', durability: 'durable', harness: 'observe', body: { t: 'session.bound', nativeId: 'n2', observe: paneDecl } }));
    idx1.fold(log.append('plain:1', { ts: 130, level: 'primary', audience: 'status', durability: 'durable', harness: 'fake', body: { t: 'headline', text: 'hi' } }));

    expect(idx1.observedKeys()).toEqual(['obs:1']);
    expect(idx1.paneKeys()).toEqual(['pane:1']);

    // Reopen SessionIndex: observed session with NULL first_line and caught-up first_line_seq must do ZERO log.read calls!
    readCalls.length = 0;
    const idx2 = new SessionIndex(log.db, makeSources());
    expect(readCalls).toEqual([]);
    expect(idx2.observedKeys()).toEqual(['obs:1']);
    expect(idx2.paneKeys()).toEqual(['pane:1']);

    // Append one new tail event (still no user_message) without folding live -> reopen reads ONLY from seq=2 once, never seq=0!
    log.append('obs:1', { ts: 140, level: 'primary', audience: 'status', durability: 'durable', harness: 'observe', body: { t: 'headline', text: 'still working' } });
    readCalls.length = 0;
    const idx3 = new SessionIndex(log.db, makeSources());
    expect(readCalls).toEqual([{ key: 'obs:1', fromSeq: 2 }]);
    expect(idx3.get('obs:1')?.firstLine).toBeUndefined();

    // Next reopen: ZERO reads again!
    readCalls.length = 0;
    new SessionIndex(log.db, makeSources());
    expect(readCalls).toEqual([]);
    log.close();
  });

  it('A3: FeedDeliverer.lookupResolvedOutcome() uses O(1) lookupRequest (turn-scoped & legacyUnscoped) without scanning events #FD-5 #RQ-1', () => {
    const log = new SqliteSessionLog({ path: ':memory:' });
    const hub = new Hub(log);
    const waits = new WaitRegistry({ db: log.db });
    hub.append('s1', { ts: 100, level: 'primary', audience: 'status', durability: 'durable', body: { t: 'turn.started', turnId: 't1', inputIds: [], replyRoute: null }, turnId: 't1' });
    hub.append('s1', {
      ts: 110,
      turnId: 't1',
      level: 'primary',
      audience: 'approval',
      durability: 'durable',
      body: { t: 'request.opened', requestId: 'r1', kind: 'tool_approval', title: 'Run?', risk: {}, allowedDecisions: ['allow_once', 'deny'], allowAlways: false, defaultDeny: true },
    });
    hub.append('s1', {
      ts: 200,
      turnId: 't1',
      level: 'primary',
      audience: 'approval',
      durability: 'durable',
      body: { t: 'request.resolved', requestId: 'r1', decision: { kind: 'allow_once' }, by: { kind: 'human', id: 'fake:alice', where: 'web' } },
    });

    let readCalls = 0;
    const origRead = log.read.bind(log);
    log.read = (...args) => {
      readCalls++;
      return origRead(...args);
    };

    const fd = new FeedDeliverer({
      db: log.db,
      hub,
      waits: { dispatcher: { registry: waits } } as never,
      channels: new Map([['fake', new FakeChannel('fake')]]),
      owners: () => ['fake:alice'],
      log: () => {},
    });
    const lookup = (fd as unknown as {
      lookupResolvedOutcome(s: string, r: string, sec: boolean, t?: string, legacy?: boolean): { summary: string; closedAt: number; answeredBy?: unknown };
    }).lookupResolvedOutcome.bind(fd);

    const outScoped = lookup('s1', 'r1', false, 't1', false);
    expect(outScoped.closedAt).toBe(200);
    expect(outScoped.summary).toContain('Allowed');
    expect(readCalls).toBe(0);

    const outLegacy = lookup('s1', 'r1', false, undefined, true);
    expect(outLegacy.closedAt).toBe(200);
    expect(outLegacy.summary).toContain('Allowed');
    expect(readCalls).toBe(0);
    log.close();
  });

  it('A3: Gateway.harnessKernel().turnView() matches LogTurns parity (allowSessionAs downgrade, openTurn, nativeTurn, openRequests, first-wins) without scanning events #HX-9 #RQ-1', async () => {
    const dir = tmp('aio-fs-turnview-');
    const reg = coreRegistries();
    const cfg = resolveConfig({ dataDir: dir, policy: { owners: ['fake:alice'] }, local: { principal: 'me' }, cwd: dir }, { env: {}, baseDir: dir, cwd: dir, ...reg });
    const gw = await Gateway.start({ config: cfg, ...reg, listen: false, harness: new FakeHarness(), logger: () => {} });
    cleanups.push(() => gw.stop().then(() => undefined));

    const hub = (gw as unknown as { hub: Hub }).hub;
    const kernel = (gw as unknown as { harnessKernel(): { head?: (k: string) => number; turnView?: (k: string) => ReturnType<NonNullable<import('@agents-io/protocol').HarnessKernel['turnView']>> } }).harnessKernel();
    expect(kernel.head).toBeDefined();
    expect(kernel.turnView).toBeDefined();

    const key = 's:remote:1';
    const add = (body: HarnessEvent['body'], extra: Partial<SessionEvent> = {}) =>
      hub.append(key, { ts: Date.now(), level: 'primary', audience: 'status', durability: 'durable', ...extra, body });

    // Observed `o:` turn must NOT populate nativeTurn; normal host turn MUST populate nativeTurn.
    add({ t: 'turn.started', turnId: 'o:nat-obs', inputIds: [], replyRoute: null, nativeTurnId: 'nat-obs' }, { turnId: 'o:nat-obs' });
    add({ t: 'turn.completed', turnId: 'o:nat-obs', status: 'completed' }, { turnId: 'o:nat-obs' });
    // Orphan `turn.completed` without prior `turn.started`/`turn.adopted`: settled() records status while opened() stays false.
    add({ t: 'turn.completed', turnId: 't-orphan', status: 'interrupted' }, { turnId: 't-orphan' });

    add({ t: 'turn.started', turnId: 't1', inputIds: ['i1'], replyRoute: null, nativeTurnId: 'nat-host-1' }, { turnId: 't1' });
    add(
      {
        t: 'request.opened',
        requestId: 'r1',
        kind: 'tool_approval',
        title: 'Run cmd',
        risk: {},
        allowedDecisions: ['allow_once', 'allow_session', 'deny'],
        allowAlways: true,
        defaultDeny: true,
        resolver: { kind: 'human', principals: ['fake:alice'], routes: [], allowSessionAs: 'allow_once' },
      },
      { turnId: 't1', audience: 'approval' },
    );
    add(
      { t: 'request.resolved', requestId: 'r1', decision: { kind: 'allow_session' }, by: { kind: 'human', id: 'fake:alice' } },
      { turnId: 't1', audience: 'approval' },
    );
    // Duplicate resolution must not overwrite first-wins decision.
    add(
      { t: 'request.resolved', requestId: 'r1', decision: { kind: 'deny' }, by: 'timeout' },
      { turnId: 't1', audience: 'approval' },
    );
    add(
      {
        t: 'request.opened',
        requestId: 'r2',
        kind: 'tool_approval',
        title: 'Still open',
        risk: {},
        allowedDecisions: ['allow_once', 'deny'],
        allowAlways: false,
        defaultDeny: true,
      },
      { turnId: 't1', audience: 'approval' },
    );
    add(
      {
        t: 'request.opened',
        requestId: 'r3_proxy',
        kind: 'permissions',
        title: 'Use secret',
        risk: { network: true },
        allowedDecisions: ['allow_once', 'deny'],
        allowAlways: false,
        defaultDeny: true,
        requireHuman: true,
      },
      { turnId: 't1', audience: 'approval' },
    );

    const view = kernel.turnView!(key);
    const ref = new LogTurns((k, from) => hub.log.read(k, from), key).refresh();

    expect(kernel.head!(key)).toBe(hub.log.head(key));
    expect(view.opened('t1')).toBe(ref.opened('t1'));
    expect(view.opened('nope')).toBe(false);
    expect(view.opened('t-orphan')).toBe(false);
    expect(view.opened('t-orphan')).toBe(ref.opened('t-orphan'));
    expect(view.settled('t-orphan')).toBe('interrupted');
    expect(view.settled('t-orphan')).toBe(ref.settled('t-orphan'));
    expect(view.settled('o:nat-obs')).toBe('completed');
    expect(view.settled('t1')).toBeUndefined();
    expect(view.nativeTurn('nat-obs')).toBe(false);
    expect(view.nativeTurn('nat-host-1')).toBe(true);
    expect(view.activeTurn()).toBe('t1');
    expect(view.openTurn()).toEqual({ turnId: 't1', inputIds: ['i1'] });
    expect(view.resolvedRequest('r1', 't1')?.decision).toEqual({ kind: 'allow_once' });
    expect(view.resolvedRequest('r1', 't1')).toEqual(ref.resolvedRequest('r1', 't1'));
    expect(view.openRequests()).toEqual(ref.openRequests());
    expect(view.openRequests().find((r) => r.requestId === 'r3_proxy')?.requireHuman).toBe(true);
    expect(view.openRequests().find((r) => r.requestId === 'r2')?.requireHuman).toBeUndefined();
  });

  it('A3: Gateway.persistedCatalogModel() bounds reads to current turn and uses readBefore() only when mid-turn config.changed exists #PL-4 #RS-7', async () => {
    const dir = tmp('aio-fs-catalog-');
    const reg = coreRegistries();
    const cfg = resolveConfig({ dataDir: dir, policy: { owners: ['fake:alice'] }, local: { principal: 'me' }, cwd: dir }, { env: {}, baseDir: dir, cwd: dir, ...reg });
    const gw = await Gateway.start({ config: cfg, ...reg, listen: false, harness: new FakeHarness(), logger: () => {} });
    cleanups.push(() => gw.stop().then(() => undefined));

    const hub = (gw as unknown as { hub: Hub }).hub;
    const key = 's:cat:1';
    // Historical events before turn.started (including an earlier config.changed).
    hub.append(key, { ts: 100, level: 'detail', audience: 'status', durability: 'durable', body: { t: 'config.changed', model: 'cat-before', modelSource: 'catalog' } });
    for (let i = 0; i < 200; i++) {
      hub.append(key, { ts: 101 + i, level: 'detail', audience: 'status', durability: 'durable', body: { t: 'headline', text: `h-${i}` } });
    }
    hub.append(key, { ts: 500, turnId: 't-cur', level: 'primary', audience: 'status', durability: 'durable', body: { t: 'turn.started', turnId: 't-cur', inputIds: [], replyRoute: null } });

    const readFromSeqs: number[] = [];
    const origRead = hub.log.read.bind(hub.log);
    hub.log.read = (k, fromSeq, limit) => {
      readFromSeqs.push(fromSeq);
      return origRead(k, fromSeq, limit);
    };

    const persisted = (gw as unknown as { persistedCatalogModel(k: string, inst: string): string | undefined }).persistedCatalogModel.bind(gw);

    // 1. Common case: NO mid-turn config.changed -> reads only from turnStartSeq - 1 (never 0!).
    persisted(key, 'default');
    expect(readFromSeqs).toEqual([201]);

    // 2. Mid-turn config.changed -> walks backward via readBefore() and recovers 'cat-before' without read(key, 0)!
    hub.append(key, { ts: 600, turnId: 't-cur', level: 'detail', audience: 'status', durability: 'durable', body: { t: 'config.changed', model: 'cat-next', modelSource: 'catalog' } });
    readFromSeqs.length = 0;
    const model = persisted(key, 'default');
    expect(model).toBe('cat-before');
    expect(readFromSeqs).toEqual([201]);
  });
});
