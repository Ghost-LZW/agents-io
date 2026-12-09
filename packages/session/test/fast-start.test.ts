import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { PROTOCOL_VERSION, type ChannelAdapter, type HarnessAdapter, type HarnessEvent, type InputRecord, type SessionEvent } from '@agents-io/protocol';
import { FakeHarness } from '@agents-io/testkit';
import {
  Compositor,
  Hub,
  Lane,
  MemoryOutboxStore,
  Outbox,
  SCHEMA_VERSION,
  SqliteSessionLog,
  WaitRegistry,
} from '../src/index.js';
import { draft, input, origin, policy, route, until } from './helpers.js';

const root = mkdtempSync(join(tmpdir(), 'aio-fast-start-session-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** Seed a synthetic v3 SQLite log (`schemaVersion: 3`, 0 snapshots) with Zipf session distribution. */
function seedZipfV3Db(dbPath: string, totalEvents: number, numSessions = 117): { heavySession: string; activeSession: string; queuedSession: string } {
  const v3 = new SqliteSessionLog({ path: dbPath, schemaVersion: 3, minReaderVersion: 1, writtenBy: 'v3-seed' });
  const db = v3.db;

  // Zipf weights (exponent 1.15) across interactive + 7 historical `run:` sessions.
  const weights: number[] = [];
  let sumW = 0;
  for (let i = 0; i < numSessions; i++) {
    const w = 1 / Math.pow(i + 1, 1.15);
    weights.push(w);
    sumW += w;
  }

  const counts = weights.map((w) => Math.max(8, Math.round((w / sumW) * totalEvents)));
  const insertStmt = db.prepare('INSERT INTO events (session_key, seq, json) VALUES (?, ?, ?)');
  const baseTs = 1_700_000_000_000;

  const heavySession = 's:main:000';
  const activeSession = 's:main:000';
  const queuedSession = 's:main:001';

  db.exec('BEGIN IMMEDIATE');
  try {
    for (let s = 0; s < numSessions; s++) {
      const isRun = s >= numSessions - 7;
      const key = isRun ? `run:r${String(s).padStart(3, '0')}` : `s:main:${String(s).padStart(3, '0')}`;
      const target = counts[s]!;
      let seq = 0;
      const push = (body: SessionEvent['body'], extra: Partial<SessionEvent> = {}) => {
        seq++;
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
        insertStmt.run(key, seq, JSON.stringify(ev));
      };

      push({ t: 'session.bound', nativeId: `nat_${s}` });
      let turnIdx = 0;
      while (seq < target - 5) {
        turnIdx++;
        const tid = `t_${s}_${turnIdx}`;
        const iid = `in_${s}_${turnIdx}`;
        push({
          t: 'input.admitted',
          inputId: iid,
          disposition: 'new_turn',
          input: {
            inputId: iid,
            origin: origin('fake:alice'),
            content: [{ type: 'text', text: `prompt ${s}/${turnIdx}` }],
            replyRoute: route(`c_${s}`),
            channelContext: { senderId: 'alice', senderName: 'Alice', conversationId: `c_${s}` },
          },
        });
        push({ t: 'turn.started', turnId: tid, inputIds: [iid], replyRoute: route(`c_${s}`) }, { turnId: tid });
        if (turnIdx % 4 === 0 && seq < target - 4) {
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
        push({ t: 'text.snapshot', text: `answer ${s}/${turnIdx} `.repeat(8), final: true }, { turnId: tid, audience: 'answer' });
        push({ t: 'input.consumed', turnId: tid, inputIds: [iid] }, { turnId: tid });
        push({ t: 'turn.completed', turnId: tid, status: 'completed' }, { turnId: tid });
      }

      // Active handover state on top 2 heavy sessions.
      if (key === activeSession) {
        const tid = 't_active_0';
        const iid = 'in_active_0';
        push({
          t: 'input.admitted',
          inputId: iid,
          disposition: 'new_turn',
          input: input('active prompt', { id: iid, route: route('c_0') }),
        });
        push({ t: 'turn.started', turnId: tid, inputIds: [iid], replyRoute: route('c_0') }, { turnId: tid });
        push({ t: 'render.anchor', turnId: tid, route: route('c_0'), providerMessageId: 'msg-anchor-0' }, { turnId: tid });
        push(
          {
            t: 'request.opened',
            requestId: 'req_open_0',
            kind: 'question',
            title: 'Active question',
            risk: {},
            allowedDecisions: ['answer', 'deny'],
            allowAlways: false,
            defaultDeny: false,
            questions: [{ id: 'q1', text: 'Pick one?' }],
            resolver: { kind: 'human', principals: ['fake:alice'], routes: [] },
          },
          { turnId: tid, audience: 'approval' },
        );
      } else if (key === queuedSession) {
        push({
          t: 'input.admitted',
          inputId: 'in_queued_1',
          disposition: 'queued',
          input: input('queued prompt', { id: 'in_queued_1', route: route('c_1') }),
        });
      }
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  } finally {
    v3.close();
  }
  return { heavySession, activeSession, queuedSession };
}

function explain(log: SqliteSessionLog, sql: string, ...params: (string | number | null)[]): string[] {
  return (log.db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...params) as { detail: string }[]).map((r) => r.detail);
}

describe('Fast start on large logs (session layer, A1/A3/A4)', () => {
  it('A1: EXPLAIN QUERY PLAN for every v4 startup & lookup query has zero SCAN events and zero SCAN wait_notices #TS-7 #RS-2 #RQ-1', () => {
    const dbPath = join(root, 'eqp.sqlite');
    const log = new SqliteSessionLog({ path: dbPath });
    const waits = new WaitRegistry({ db: log.db });
    try {
      log.append('s1', draft({ t: 'input.admitted', inputId: 'i1', disposition: 'new_turn', input: input('hi', { id: 'i1' }) }));
      log.append('s1', draft({ t: 'turn.started', turnId: 't1', inputIds: ['i1'], replyRoute: route(), nativeTurnId: 'nt1' }, { turnId: 't1' }));
      log.append('s1', draft({ t: 'request.opened', requestId: 'r1', kind: 'tool_approval', title: 'Run?', risk: {}, allowedDecisions: ['allow_once'], allowAlways: false, defaultDeny: true }, { turnId: 't1', audience: 'approval' }));
      waits.putNotice('fake:alice', 'turn_cut:t1', { code: 'turn_cut', text: 'cut', target: 's1' }, 's1');

      const plans: Record<string, string[]> = {
        stale: explain(log, 'SELECT session_key, head_seq, snapshot_seq, lane_ctx_seq FROM session_heads WHERE snapshot_seq < head_seq OR lane_ctx_seq < head_seq'),
        sessions: explain(log, 'SELECT session_key FROM session_heads'),
        heads: explain(log, 'SELECT session_key, head_seq AS head FROM session_heads'),
        active: explain(log, 'SELECT session_key, snapshot_json FROM session_heads WHERE has_active_turn = 1 OR has_pending_requests = 1 OR has_queued_inputs = 1'),
        reqOpen: explain(log, "SELECT DISTINCT session_key FROM session_requests WHERE request_id = ? AND state = 'open' LIMIT 2", 'r1'),
        reqAll: explain(log, 'SELECT DISTINCT session_key FROM session_requests WHERE request_id = ? LIMIT 2', 'r1'),
        reqLatest: explain(log, 'SELECT * FROM session_requests WHERE session_key = ? AND request_id = ? ORDER BY latest_seq DESC LIMIT 1', 's1', 'r1'),
        reqLatestResolved: explain(log, 'SELECT * FROM session_requests WHERE session_key = ? AND request_id = ? AND resolved_seq IS NOT NULL ORDER BY latest_seq DESC LIMIT 1', 's1', 'r1'),
        reqSessionOpen: explain(log, "SELECT request_id, turn_key, audience, opened_seq FROM session_requests WHERE session_key = ? AND state = 'open'", 's1'),
        turnNative: explain(log, 'SELECT 1 FROM session_turns WHERE session_key = ? AND native_turn_id = ? LIMIT 1', 's1', 'nt1'),
        inputPk: explain(log, 'SELECT * FROM session_inputs WHERE session_key = ? AND input_id = ?', 's1', 'i1'),
        inputObs: explain(log, 'SELECT input_id, observe_last_seq FROM session_inputs WHERE session_key = ? AND has_observe = 1 ORDER BY observe_first_seq ASC', 's1'),
        hasChecked: explain(log, 'SELECT has_checked, checked_seq, head_seq FROM session_heads WHERE session_key = ?', 's1'),
        waitNotices: explain(
          log,
          `SELECT seq, principal, at, event_id, child, block, read_at FROM wait_notices WHERE wait_id IS NULL AND (event_id LIKE 'turn_cut:%') AND at >= ? ORDER BY +seq ASC`,
          0,
        ),
      };

      for (const [name, lines] of Object.entries(plans)) {
        const joined = lines.join(' | ');
        expect(joined, `${name} must not SCAN events`).not.toMatch(/SCAN events\b/);
        expect(joined, `${name} must not SCAN wait_notices`).not.toMatch(/SCAN wait_notices\b/);
      }
      expect(plans.stale.join(' ')).toContain('idx_session_heads_stale');
      expect(plans.active.join(' ')).toContain('idx_session_heads_active');
      expect(plans.reqOpen.join(' ')).toContain('idx_session_requests_by_req_open');
      expect(plans.reqAll.join(' ')).toContain('idx_session_requests_by_req');
      expect(plans.reqLatest.join(' ')).toContain('idx_session_requests_session_req_latest');
      expect(plans.reqLatestResolved.join(' ')).toContain('idx_session_requests_session_req_latest');
      expect(plans.reqSessionOpen.join(' ')).toContain('idx_session_requests_session_open');
      expect(plans.turnNative.join(' ')).toContain('idx_session_turns_native');
      expect(plans.inputObs.join(' ')).toContain('idx_session_inputs_observe');
      expect(plans.waitNotices.join(' ')).toContain('idx_wait_notices_free_at');
    } finally {
      log.close();
    }
  });

  it('A1: 1x (5k) vs 10x (50k) Zipf logs keep startup, Lane open, Hub.locate, restoreQueued, Compositor.restore, and hasChecked O(1)/O(active) #TS-7 #RS-2 #RS-6', async () => {
    const dbWarm = join(root, 'zipf-warm.sqlite');
    const db1x = join(root, 'zipf-1x.sqlite');
    const db10x = join(root, 'zipf-10x.sqlite');
    const sWarm = seedZipfV3Db(dbWarm, 1_000, 30);
    const s1x = seedZipfV3Db(db1x, 5_000, 117);
    const s10x = seedZipfV3Db(db10x, 50_000, 117);

    // One-time v3->v4 upgrade first, checkpointed so each timed iteration can copy a clean single-file DB.
    for (const p of [dbWarm, db1x, db10x]) {
      const upgraded = new SqliteSessionLog({ path: p });
      upgraded.checkpoint('TRUNCATE');
      upgraded.close();
    }

    const measure = async (dbPath: string, keys: { heavySession: string; activeSession: string; queuedSession: string }, expectedSessions: number) => {
      const wall0 = performance.now();
      const cpu0 = process.cpuUsage();
      const log = new SqliteSessionLog({ path: dbPath });
      let readRows = 0;
      const origRead = log.read.bind(log);
      log.read = (sessionKey: string, fromSeq: number) => {
        const rows = origRead(sessionKey, fromSeq);
        readRows += rows.length;
        return rows;
      };
      try {
        const hub = new Hub(log);
        const heads = log.heads();
        const sessions = log.sessions();
        hub.rebuildIndex();
        const locatedOpen = hub.locate({ requestId: 'req_open_0' });
        const locatedHist = hub.locate({ requestId: 'req_0_4' });
        const checked = log.hasChecked(keys.heavySession);
        const activeLane = new Lane({ sessionKey: keys.activeSession, harness: new FakeHarness(), hub, policy: policy(), thinkingHeadline: null });
        const queuedLane = new Lane({ sessionKey: keys.queuedSession, harness: new FakeHarness(), hub, policy: policy(), thinkingHeadline: null });
        const restored = await queuedLane.restoreQueued();
        const sentQuestions: string[] = [];
        const adapter: ChannelAdapter = {
          id: 'fake',
          caps: () => ({ edit: true, threads: false, buttons: true, streaming: false, defaultTier: 'normal' }),
          send: async (_r, msg) => {
            sentQuestions.push(msg.text);
            return { providerMessageId: 'sent-1' };
          },
          edit: async () => ({}),
          delete: async () => {},
        };
        const comp = new Compositor({ sessionKey: keys.activeSession, hub, adapter, outbox: new Outbox(new MemoryOutboxStore()) });
        comp.start();
        const cpu = process.cpuUsage(cpu0);
        const cpuMs = (cpu.user + cpu.system) / 1000;
        const wallMs = performance.now() - wall0;

        expect(heads.size).toBe(expectedSessions);
        expect(sessions.length).toBe(expectedSessions);
        expect(locatedOpen).toBe(keys.activeSession);
        expect(locatedHist).toBe(keys.activeSession);
        expect(checked).toBe(false);
        expect(activeLane.dispatched()).toBe(true);
        expect(restored).toEqual(['in_queued_1']);
        await until(() => sentQuestions.some((t) => t.includes('Pick one?')));
        comp.stop();
        await activeLane.close();
        await queuedLane.close();
        return { cpuMs, wallMs, readRows };
      } finally {
        log.close();
      }
    };

    // Prime JIT once on a separate DB before timing 5 interleaved 1x vs 10x runs (each on a fresh copy so restoreQueued stays identical).
    await measure(dbWarm, sWarm, 30);
    const samples1x: Array<{ cpuMs: number; wallMs: number; readRows: number }> = [];
    const samples10x: Array<{ cpuMs: number; wallMs: number; readRows: number }> = [];
    for (let i = 0; i < 5; i++) {
      const iter1x = join(root, `zipf-1x-iter-${i}.sqlite`);
      const iter10x = join(root, `zipf-10x-iter-${i}.sqlite`);
      copyFileSync(db1x, iter1x);
      copyFileSync(db10x, iter10x);
      samples1x.push(await measure(iter1x, s1x, 117));
      samples10x.push(await measure(iter10x, s10x, 117));
    }
    const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;
    const cpu1x = median(samples1x.map((s) => s.cpuMs));
    const cpu10x = median(samples10x.map((s) => s.cpuMs));
    const wall1x = median(samples1x.map((s) => s.wallMs));
    const wall10x = median(samples10x.map((s) => s.wallMs));

    // O(1)/O(active) row-read parity: 10x larger log reads the exact same bounded event count.
    expect(samples10x[0]!.readRows).toBe(samples1x[0]!.readRows);
    expect(samples10x[0]!.readRows).toBeLessThanOrEqual(20);
    // Process CPU time (scheduler-noise independent) stays O(1) across 1x vs 10x.
    expect(cpu1x).toBeLessThan(250);
    expect(cpu10x).toBeLessThan(250);
    expect(cpu10x / Math.max(cpu1x, 10)).toBeLessThan(2.5);
    // Wall-clock hang bound even under CPU saturation.
    expect(wall1x).toBeLessThan(2500);
    expect(wall10x).toBeLessThan(2500);
  }, 30_000);

  it('A4: v3->v4 one-time backfill logs once, 2nd start is fast, and v4->v3->v4 step-back catches up delta + compact() reconciliation #TS-7', () => {
    const dbPath = join(root, 'upgrade-stepback.sqlite');

    // 1. Seed a genuine v3 DB (schemaVersion: 3, 0 snapshots, no v4 tables, no fast-index methods).
    const v3 = new SqliteSessionLog({ path: dbPath, schemaVersion: 3, minReaderVersion: 1, writtenBy: 'slot-v3' });
    expect(v3.activeSessions).toBeUndefined();
    expect(v3.laneContext).toBeUndefined();
    expect(v3.lookupRequest).toBeUndefined();
    expect(v3.db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'session_heads'").get()).toBeUndefined();

    v3.append('s-stay', draft({ t: 'input.admitted', inputId: 'i1', disposition: 'new_turn', input: input('stay', { id: 'i1' }) }));
    v3.append('s-stay', draft({ t: 'turn.started', turnId: 't1', inputIds: ['i1'], replyRoute: route() }, { turnId: 't1' }));
    v3.append('s-stay', draft({ t: 'turn.completed', turnId: 't1', status: 'completed' }, { turnId: 't1' }));

    v3.append('s-compact', draft({ t: 'input.admitted', inputId: 'ic1', disposition: 'new_turn', input: input('c', { id: 'ic1' }) }));
    v3.append('s-compact', draft({ t: 'turn.started', turnId: 'tc1', inputIds: ['ic1'], replyRoute: route() }, { turnId: 'tc1' }));
    v3.append(
      's-compact',
      draft(
        {
          t: 'request.opened',
          requestId: 'req-c1',
          kind: 'tool_approval',
          title: 'Compact req',
          risk: {},
          allowedDecisions: ['allow_once', 'deny'],
          allowAlways: false,
          defaultDeny: true,
        },
        { turnId: 'tc1', audience: 'approval' },
      ),
    );
    v3.close();

    // 2. First v4 open: runs one-time backfill and logs before & after.
    const logs: Array<{ level: string; msg: string }> = [];
    const v4First = new SqliteSessionLog({
      path: dbPath,
      writtenBy: 'slot-v4',
      log: (level, msg) => logs.push({ level, msg }),
    });
    expect(v4First.getSchemaMeta()).toMatchObject({ schemaVersion: SCHEMA_VERSION, minReaderVersion: 1 });
    expect(logs.some((l) => l.level === 'info' && l.msg.includes('one-time v4 index backfill starting'))).toBe(true);
    expect(logs.some((l) => l.level === 'info' && /backfill complete \(2 sessions, 6 events in \d+ ms\)/.test(l.msg))).toBe(true);
    expect(v4First.openSessionRequests!('s-compact').map((r) => r.requestId)).toEqual(['req-c1']);
    expect(v4First.activeSessions!().map((a) => a.sessionKey)).toEqual(['s-compact']);
    v4First.close();

    // 3. Second v4 start: skips backfill completely and runs fast.
    const logs2: Array<{ level: string; msg: string }> = [];
    const t0 = performance.now();
    const v4Second = new SqliteSessionLog({
      path: dbPath,
      writtenBy: 'slot-v4',
      log: (level, msg) => logs2.push({ level, msg }),
    });
    const secondMs = performance.now() - t0;
    expect(logs2).toEqual([]);
    expect(secondMs).toBeLessThan(250);
    v4Second.close();

    // 4. Step back to v3 writer: append to existing session, brand-new session, and resolve + compact `s-compact`.
    const v3Back = new SqliteSessionLog({ path: dbPath, schemaVersion: 3, minReaderVersion: 1, writtenBy: 'slot-v3-back' });
    expect(v3Back.activeSessions).toBeUndefined();
    v3Back.append('s-stay', draft({ t: 'headline', text: 'v3-delta' }));
    v3Back.append('s-new-v3', draft({ t: 'input.admitted', inputId: 'in-v3', disposition: 'queued', input: input('from v3', { id: 'in-v3' }) }));
    v3Back.append('s-compact', draft({ t: 'request.resolved', requestId: 'req-c1', decision: { kind: 'allow_once' }, by: { kind: 'human', id: 'fake:alice' } }, { turnId: 'tc1' }));
    v3Back.append('s-compact', draft({ t: 'turn.completed', turnId: 'tc1', status: 'completed' }, { turnId: 'tc1' }));
    v3Back.compact('s-compact', 0);
    expect(v3Back.getSchemaMeta()).toMatchObject({ schemaVersion: 4, minReaderVersion: 1 });

    // Verify triggers marked ONLY the 3 touched sessions stale (and snapshot_seq=0 for compacted s-compact).
    const staleBeforeReopen = (
      v3Back.db
        .prepare('SELECT session_key FROM session_heads WHERE snapshot_seq < head_seq OR lane_ctx_seq < head_seq ORDER BY session_key')
        .all() as { session_key: string }[]
    ).map((r) => r.session_key);
    expect(staleBeforeReopen).toEqual(['s-compact', 's-new-v3', 's-stay']);
    v3Back.close();

    // 5. Re-upgrade to v4: delta catch-up + compact reconciliation without full backfill.
    const logs3: Array<{ level: string; msg: string }> = [];
    const v4Re = new SqliteSessionLog({ path: dbPath, writtenBy: 'slot-v4-re', log: (level, msg) => logs3.push({ level, msg }) });
    try {
      expect(logs3).toEqual([]);
      expect(v4Re.getSchemaMeta()).toMatchObject({ schemaVersion: 4, minReaderVersion: 1 });
      // Untouched stale rows should now be 0.
      const staleAfter = v4Re.db.prepare('SELECT session_key FROM session_heads WHERE snapshot_seq < head_seq OR lane_ctx_seq < head_seq').all();
      expect(staleAfter).toEqual([]);
      // Compacted resolved request must NOT stay stuck 'open'!
      expect(v4Re.openSessionRequests!('s-compact')).toEqual([]);
      expect(v4Re.turnStatus!('s-compact', 'tc1')?.status).not.toBeNull();
      expect(v4Re.snapshot('s-compact').pendingRequests).toEqual([]);
      expect(v4Re.snapshot('s-compact').turn).toBeNull();
      // New v3 session and delta on s-stay are fully caught up.
      expect(v4Re.snapshot('s-stay').headline).toBe('v3-delta');
      expect(v4Re.activeSessions!().map((a) => a.sessionKey)).toEqual(['s-new-v3']);
      expect(v4Re.hasInput!('s-new-v3', 'in-v3')?.queueFirstSeq).toBe(1);
    } finally {
      v4Re.close();
    }
  });

  it('A4: shared-DB external BEGIN IMMEDIATE nesting uses SAVEPOINT and Hub.batch rollback leaves zero stale durableFold/laneCtx #TS-7 #LN-10', () => {
    const dbPath = join(root, 'tx-nesting.sqlite');
    const log = new SqliteSessionLog({ path: dbPath });
    const hub = new Hub(log);
    try {
      // External writer opens BEGIN IMMEDIATE while log.savepoints === 0.
      log.db.exec('BEGIN IMMEDIATE');
      const e1 = log.append('s-ext', draft({ t: 'input.admitted', inputId: 'ext-1', disposition: 'new_turn', input: input('ext', { id: 'ext-1' }) }));
      expect(e1.seq).toBe(1);
      log.db.exec('COMMIT');
      expect(log.head('s-ext')).toBe(1);
      expect(log.hasInput!('s-ext', 'ext-1')?.hasDispatched).toBe(true);

      // Hub.batch rollback must restore both BaseSessionLog.meta AND durableFold / laneCtx.
      expect(() =>
        hub.batch(() => {
          hub.append('s-ext', draft({ t: 'input.admitted', inputId: 'rolled-back-obs', disposition: 'observe_only', input: input('ctx', { id: 'rolled-back-obs' }) }));
          hub.append('s-ext', draft({ t: 'turn.started', turnId: 't-rb', inputIds: ['ext-1'], replyRoute: route() }, { turnId: 't-rb' }));
          throw new Error('force-rollback');
        }),
      ).toThrow('force-rollback');

      expect(log.head('s-ext')).toBe(1);
      expect(log.snapshot('s-ext').turn).toBeNull();
      expect(log.laneContext!('s-ext').pendingCtx).toEqual([]);
      expect(log.laneContext!('s-ext').turnStart).toBeNull();
      expect(log.hasInput!('s-ext', 'rolled-back-obs')).toBeUndefined();

      // Next append after rollback succeeds with seq=2 and clean state.
      const e2 = log.append('s-ext', draft({ t: 'headline', text: 'clean-after-rb' }));
      expect(e2.seq).toBe(2);
      expect(log.snapshot('s-ext').headline).toBe('clean-after-rb');
    } finally {
      log.close();
    }
  });

  it('A3: Hub.batch locate() isolation and multi-session bare requestId ambiguity (open & historical, no cross-session seq comparison) #LN-10 #RQ-1 #RS-7', () => {
    const dbPath = join(root, 'hub-locate.sqlite');
    const log = new SqliteSessionLog({ path: dbPath });
    const hub = new Hub(log);
    try {
      // Uncommitted writes inside Hub.batch must NOT leak to locate().
      let insideLocateTurn: string | undefined;
      let insideLocateReq: string | undefined;
      hub.batch(() => {
        hub.append('s-batch', draft({ t: 'turn.started', turnId: 't-batch', inputIds: [], replyRoute: null }, { turnId: 't-batch' }));
        hub.append(
          's-batch',
          draft({ t: 'request.opened', requestId: 'r-batch', kind: 'tool_approval', title: 'B', risk: {}, allowedDecisions: ['allow_once'], allowAlways: false, defaultDeny: true }, { turnId: 't-batch' }),
        );
        insideLocateTurn = hub.locate({ turnId: 't-batch' });
        insideLocateReq = hub.locate({ requestId: 'r-batch' });
      });
      expect(insideLocateTurn).toBeUndefined();
      expect(insideLocateReq).toBeUndefined();
      expect(hub.locate({ turnId: 't-batch' })).toBe('s-batch');
      expect(hub.locate({ requestId: 'r-batch' })).toBe('s-batch');

      // Multi-session open ambiguity -> undefined.
      hub.append('s-a', draft({ t: 'request.opened', requestId: 'dup-open', kind: 'tool_approval', title: 'A', risk: {}, allowedDecisions: ['allow_once'], allowAlways: false, defaultDeny: true }));
      hub.append('s-b', draft({ t: 'request.opened', requestId: 'dup-open', kind: 'tool_approval', title: 'B', risk: {}, allowedDecisions: ['allow_once'], allowAlways: false, defaultDeny: true }));

      // Multi-session historical ambiguity -> undefined after restart (never compare per-session seq).
      for (let i = 0; i < 5; i++) hub.append('s-a', draft({ t: 'headline', text: `pad-${i}` }));
      hub.append('s-a', draft({ t: 'request.opened', requestId: 'dup-hist', kind: 'tool_approval', title: 'HA', risk: {}, allowedDecisions: ['allow_once'], allowAlways: false, defaultDeny: true }));
      hub.append('s-a', draft({ t: 'request.resolved', requestId: 'dup-hist', decision: null, by: 'timeout', reason: 'expired_parked' }));
      hub.append('s-b', draft({ t: 'request.opened', requestId: 'dup-hist', kind: 'tool_approval', title: 'HB', risk: {}, allowedDecisions: ['allow_once'], allowAlways: false, defaultDeny: true }));
      hub.append('s-b', draft({ t: 'request.resolved', requestId: 'dup-hist', decision: { kind: 'allow_once' }, by: { kind: 'human', id: 'fake:alice' } }));

      // Single-session historical lookup resolves unambiguously after restart.
      hub.append('s-a', draft({ t: 'request.opened', requestId: 'uniq-hist', kind: 'tool_approval', title: 'U', risk: {}, allowedDecisions: ['allow_once'], allowAlways: false, defaultDeny: true }));
      hub.append('s-a', draft({ t: 'request.resolved', requestId: 'uniq-hist', decision: { kind: 'allow_once' }, by: { kind: 'human', id: 'fake:alice' } }));
    } finally {
      log.close();
    }

    const log2 = new SqliteSessionLog({ path: dbPath });
    const hub2 = new Hub(log2);
    try {
      hub2.rebuildIndex();
      expect(hub2.locate({ requestId: 'dup-open' })).toBeUndefined();
      expect(hub2.locate({ requestId: 'dup-hist' })).toBeUndefined();
      expect(hub2.locate({ requestId: 'uniq-hist' })).toBe('s-a');
    } finally {
      log2.close();
    }
  });

  it('A3: Lane parity across restart — unsettledInputsOf (observe_only + revised @seq + steer), dispatched, ctxDropped, handedCtx, ctxSeen, observed, custom maxItems, hasChecked #RS-2 #RS-6 #IN-1 #IN-5', async () => {
    const dbPath = join(root, 'lane-parity.sqlite');
    const log1 = new SqliteSessionLog({ path: dbPath });
    const hub1 = new Hub(log1);

    // 1. Pre-turn observe_only + handedCtx revision + ctxDropped + ctxSeen + dispatched + unsettledInputsOf.
    const extObs: InputRecord = {
      inputId: 'obs-1',
      origin: origin(null),
      content: [{ type: 'text', text: 'external msg v1' }],
      replyRoute: route('g1'),
      channelContext: { conversationKind: 'group', senderId: 'u1', senderName: 'U1' },
    };
    const lane1 = new Lane({ sessionKey: 's-ctx', harness: new FakeHarness(), hub: hub1, policy: policy(), thinkingHeadline: null });
    await lane1.observe(extObs);
    expect(lane1.dispatched()).toBe(false);

    // Run turn 1 so obs-1 becomes handedCtx and sets ctxSeen.
    await lane1.command({ type: 'input', sessionKey: 's-ctx', origin: origin('fake:alice'), input: input('go 1', { id: 'disp-1' }), mode: 'queue' });
    await lane1.whenIdle();
    expect(lane1.dispatched()).toBe(true);

    // Revise obs-1 after it was handed, and push >50 more observe_only items to trigger ctxDropped.
    await lane1.observe({ ...extObs, content: [{ type: 'text', text: 'external msg v2' }] });
    for (let i = 0; i < 52; i++) {
      await lane1.observe({
        inputId: `obs-ovf-${i}`,
        origin: origin('fake:bob'),
        content: [{ type: 'text', text: `overflow ${i}` }],
        replyRoute: route('g1'),
        channelContext: {},
      });
    }
    await lane1.close();

    // Reopen lane on a fresh SqliteSessionLog (fast-hydrated!).
    log1.close();
    const log2 = new SqliteSessionLog({ path: dbPath });
    const hub2 = new Hub(log2);
    const seenInputs: InputRecord[][] = [];
    const captureHarness: HarnessAdapter = {
      id: 'fake',
      probe: async () => ({ ok: true, caps: { steer: false, interrupt: true, approvals: true, questions: true } }),
      open: async () => {
        const q: HarnessEvent[] = [];
        let wake: (() => void) | undefined;
        const push = (e: HarnessEvent) => {
          q.push(e);
          wake?.();
        };
        return {
          events: {
            [Symbol.asyncIterator]: () => ({
              next: async () => {
                while (!q.length) await new Promise<void>((r) => (wake = r));
                return { value: q.shift()!, done: false };
              },
            }),
          },
          startTurn: async (turnId, inputs) => {
            seenInputs.push(inputs);
            push({ ts: Date.now(), turnId, level: 'primary', audience: 'status', durability: 'durable', body: { t: 'turn.started', turnId, inputIds: inputs.map((i) => i.inputId), replyRoute: route('g1') } });
            push({ ts: Date.now(), turnId, level: 'primary', audience: 'status', durability: 'durable', body: { t: 'input.consumed', turnId, inputIds: inputs.map((i) => i.inputId) } });
            push({ ts: Date.now(), turnId, level: 'primary', audience: 'status', durability: 'durable', body: { t: 'turn.completed', turnId, status: 'completed' } });
          },
          steer: async () => 'not_steerable',
          interrupt: async () => {},
          respond: async () => {},
          close: async () => {},
        };
      },
    };
    try {
      const lane2 = new Lane({ sessionKey: 's-ctx', harness: captureHarness, hub: hub2, policy: policy(), thinkingHeadline: null });
      // dispatched() survives restart!
      expect(lane2.dispatched()).toBe(true);
      // Redelivery of obs-ovf-0 with same content is duplicate!
      const dupObs = await lane2.observe({
        inputId: 'obs-ovf-0',
        origin: origin('fake:bob'),
        content: [{ type: 'text', text: 'overflow 0' }],
        replyRoute: route('g1'),
        channelContext: {},
      });
      expect(dupObs).toEqual({ ok: true, disposition: 'duplicate' });
      // Duplicate dispatched input is rejected as duplicate!
      const dupDisp = await lane2.command({ type: 'input', sessionKey: 's-ctx', origin: origin('fake:alice'), input: input('go 1', { id: 'disp-1' }), mode: 'queue' });
      expect(dupDisp).toEqual({ ok: true, disposition: 'duplicate' });
      // Lazy observed() returns all 53 observe_only inputs in first-seen order with latest revision of obs-1!
      const obsList = lane2.observed();
      expect(obsList.length).toBe(53);
      expect(obsList[0]!.inputId).toBe('obs-1');
      expect((obsList[0]!.content[0] as { text: string }).text).toBe('external msg v2');
      expect(obsList[52]!.inputId).toBe('obs-ovf-51');

      // Revise obs-1 again after restart -> handedCtx from SQLite marks contextRevised: true!
      await lane2.observe({ ...extObs, content: [{ type: 'text', text: 'external msg v3' }] });
      await lane2.command({ type: 'input', sessionKey: 's-ctx', origin: origin('fake:alice'), input: input('go 2', { id: 'disp-2' }), mode: 'queue' });
      await lane2.whenIdle();

      const handed = seenInputs[0]!;
      expect(handed[0]!.inputId).toMatch(/^ctxo_/);
      expect(handed[0]!.channelContext.contextOmitted).toBeGreaterThanOrEqual(3);
      const revisedRec = handed.find((r) => r.inputId.startsWith('obs-1@'));
      expect(revisedRec?.channelContext.contextRevised).toBe(true);

      // Custom maxItems falls back cleanly to rebuildContext with custom bound.
      const customLane = new Lane({
        sessionKey: 's-ctx',
        harness: new FakeHarness(),
        hub: hub2,
        policy: policy(),
        thinkingHeadline: null,
        context: { maxItems: 5 },
      });
      expect(customLane.dispatched()).toBe(true);
      await customLane.close();
      await lane2.close();

      // 2. unsettledInputsOf() fast path: pre-turn observe_only + revised @seq + turn.adopted + mid-turn steer.
      hub2.append('s-unsettled', draft({ t: 'input.admitted', inputId: 'ctx-pre', disposition: 'observe_only', input: input('ctx', { id: 'ctx-pre' }) }));
      hub2.append('s-unsettled', draft({ t: 'input.admitted', inputId: 'real-1', disposition: 'new_turn', input: input('r1', { id: 'real-1' }) }));
      hub2.append('s-unsettled', draft({ t: 'turn.started', turnId: 't-u1', inputIds: ['ctx-pre', 'ctx-pre@1', 'real-1'], replyRoute: null }, { turnId: 't-u1' }));
      hub2.append('s-unsettled', draft({ t: 'turn.adopted', turnId: 't-u1', inputIds: ['ctx-pre', 'ctx-pre@1', 'real-1'] }, { turnId: 't-u1' }));
      hub2.append('s-unsettled', draft({ t: 'input.admitted', inputId: 'steer-1', disposition: 'steer', input: input('s1', { id: 'steer-1' }) }, { turnId: 't-u1' }));

      const laneUnsettled = new Lane({ sessionKey: 's-unsettled', harness: new FakeHarness(), hub: hub2, policy: policy(), thinkingHeadline: null });
      await laneUnsettled.settleLeftover();
      const rejectedEv = log2.read('s-unsettled', 0).find((e) => e.body.t === 'input.rejected');
      expect(rejectedEv?.body.t === 'input.rejected' ? rejectedEv.body.inputIds.sort() : []).toEqual(['real-1', 'steer-1']);
      await laneUnsettled.close();

      // 3. hasChecked() O(1) parity.
      expect(log2.hasChecked('s-unsettled')).toBe(false);
      hub2.append('s-checked', draft({ t: 'turn.started', turnId: 'tc', inputIds: [], replyRoute: null, checked: true }, { turnId: 'tc' }));
      expect(log2.hasChecked('s-checked')).toBe(true);
    } finally {
      log2.close();
    }

    const log3 = new SqliteSessionLog({ path: dbPath });
    try {
      expect(log3.hasChecked('s-unsettled')).toBe(false);
      expect(log3.hasChecked('s-checked')).toBe(true);
    } finally {
      log3.close();
    }
  });

  it('A3: PR #138 turn-scoped requestId reuse (expired T1 -> open T2 & resolved T2) and idle turnless replayableResolved cleared across turns #RQ-1 #RQ-7 #RS-7', async () => {
    const dbPath = join(root, 'pr138-parity.sqlite');
    const log1 = new SqliteSessionLog({ path: dbPath });
    const hub1 = new Hub(log1);

    // Case A: Turn 1 expires req-1, then restart -> resolveCommand returns request_expired + resumeHint.
    hub1.append('s-exp', draft({ t: 'turn.started', turnId: 't1', inputIds: [], replyRoute: null }, { turnId: 't1' }));
    hub1.append(
      's-exp',
      draft({ t: 'request.opened', requestId: 'req-1', kind: 'tool_approval', title: 'Run tool', risk: {}, allowedDecisions: ['allow_once', 'deny'], allowAlways: false, defaultDeny: true }, { turnId: 't1' }),
    );
    hub1.append('s-exp', draft({ t: 'request.resolved', requestId: 'req-1', decision: null, by: 'timeout', reason: 'expired_parked' }, { turnId: 't1' }));
    hub1.append('s-exp', draft({ t: 'turn.completed', turnId: 't1', status: 'interrupted' }, { turnId: 't1' }));

    // Case B: Turn 1 expires req-reuse, Turn 2 reuses req-reuse and resolves non-expired -> restart -> already_resolved (never stale request_expired).
    hub1.append('s-reuse', draft({ t: 'turn.started', turnId: 't1', inputIds: [], replyRoute: null }, { turnId: 't1' }));
    hub1.append(
      's-reuse',
      draft({ t: 'request.opened', requestId: 'req-reuse', kind: 'tool_approval', title: 'Old', risk: {}, allowedDecisions: ['allow_once'], allowAlways: false, defaultDeny: true }, { turnId: 't1' }),
    );
    hub1.append('s-reuse', draft({ t: 'request.resolved', requestId: 'req-reuse', decision: null, by: 'timeout', reason: 'expired_parked' }, { turnId: 't1' }));
    hub1.append('s-reuse', draft({ t: 'turn.completed', turnId: 't1', status: 'interrupted' }, { turnId: 't1' }));
    hub1.append('s-reuse', draft({ t: 'turn.started', turnId: 't2', inputIds: [], replyRoute: null }, { turnId: 't2' }));
    hub1.append(
      's-reuse',
      draft({ t: 'request.opened', requestId: 'req-reuse', kind: 'tool_approval', title: 'New', risk: {}, allowedDecisions: ['allow_once'], allowAlways: false, defaultDeny: true }, { turnId: 't2' }),
    );
    hub1.append('s-reuse', draft({ t: 'request.resolved', requestId: 'req-reuse', decision: { kind: 'allow_once' }, by: { kind: 'human', id: 'fake:alice' } }, { turnId: 't2' }));
    hub1.append('s-reuse', draft({ t: 'turn.completed', turnId: 't2', status: 'completed' }, { turnId: 't2' }));

    // Case C: Turn 1 expires req-open2, Turn 2 reuses req-open2 and is still OPEN (latest_seq DESC sorts T2 above T1).
    hub1.append('s-open2', draft({ t: 'turn.started', turnId: 't1', inputIds: [], replyRoute: null }, { turnId: 't1' }));
    hub1.append(
      's-open2',
      draft({ t: 'request.opened', requestId: 'req-open2', kind: 'tool_approval', title: 'Old', risk: {}, allowedDecisions: ['allow_once'], allowAlways: false, defaultDeny: true }, { turnId: 't1' }),
    );
    hub1.append('s-open2', draft({ t: 'request.resolved', requestId: 'req-open2', decision: null, by: 'timeout', reason: 'expired_parked' }, { turnId: 't1' }));
    hub1.append('s-open2', draft({ t: 'turn.completed', turnId: 't1', status: 'interrupted' }, { turnId: 't1' }));
    hub1.append('s-open2', draft({ t: 'turn.started', turnId: 't2', inputIds: [], replyRoute: null }, { turnId: 't2' }));
    hub1.append(
      's-open2',
      draft({ t: 'request.opened', requestId: 'req-open2', kind: 'tool_approval', title: 'New Open', risk: {}, allowedDecisions: ['allow_once'], allowAlways: false, defaultDeny: true }, { turnId: 't2' }),
    );

    // Case D: Idle turnless request resolved BEFORE a later turn must NOT be replayed after restart;
    // idle turnless request resolved AFTER the last turn IS replayable.
    hub1.append('s-idle', draft({ t: 'request.opened', requestId: 'req-pre-turn', kind: 'tool_approval', title: 'Pre', risk: {}, allowedDecisions: ['allow_once'], allowAlways: false, defaultDeny: true }));
    hub1.append('s-idle', draft({ t: 'request.resolved', requestId: 'req-pre-turn', decision: { kind: 'allow_once' }, by: { kind: 'human', id: 'fake:alice' } }));
    hub1.append('s-idle', draft({ t: 'turn.started', turnId: 't-mid', inputIds: [], replyRoute: null }, { turnId: 't-mid' }));
    hub1.append('s-idle', draft({ t: 'turn.completed', turnId: 't-mid', status: 'completed' }, { turnId: 't-mid' }));
    hub1.append('s-idle', draft({ t: 'request.opened', requestId: 'req-post-turn', kind: 'tool_approval', title: 'Post', risk: {}, allowedDecisions: ['allow_once'], allowAlways: false, defaultDeny: true }));
    hub1.append('s-idle', draft({ t: 'request.resolved', requestId: 'req-post-turn', decision: { kind: 'allow_once' }, by: { kind: 'human', id: 'fake:alice' } }));

    // First-wins conflict guard on duplicate request.resolved in same turn.
    hub1.append('s-idle', draft({ t: 'request.resolved', requestId: 'req-post-turn', decision: { kind: 'deny' }, by: 'timeout', reason: 'expired_parked' }));
    log1.close();

    const log2 = new SqliteSessionLog({ path: dbPath });
    const hub2 = new Hub(log2);
    try {
      // First-wins preserved original allow_once decision!
      const rec = log2.lookupRequest!({ sessionKey: 's-idle', turnKey: '', requestId: 'req-post-turn' });
      expect(rec?.state).toBe('resolved');
      expect(rec?.decision).toEqual({ kind: 'allow_once' });

      // Case A
      const laneExp = new Lane({ sessionKey: 's-exp', harness: new FakeHarness(), hub: hub2, policy: policy(), thinkingHeadline: null });
      const resA = await laneExp.command({ type: 'resolve', sessionKey: 's-exp', origin: origin('fake:alice'), requestId: 'req-1', decision: { kind: 'allow_once' } });
      expect(resA).toMatchObject({ ok: false, reason: 'request_expired' });
      expect(resA.ok === false && resA.message).toContain('Run tool');
      await laneExp.close();

      // Case B (even if lookupExpiredRequest still returns stale T1 expiry, Lane returns already_resolved!)
      const laneReuse = new Lane({
        sessionKey: 's-reuse',
        harness: new FakeHarness(),
        hub: hub2,
        policy: policy(),
        thinkingHeadline: null,
        lookupExpiredRequest: () => ({ turnId: 't1', resumeHint: 'STALE_HINT' }),
      });
      const resB = await laneReuse.command({ type: 'resolve', sessionKey: 's-reuse', origin: origin('fake:alice'), requestId: 'req-reuse', decision: { kind: 'allow_once' } });
      expect(resB).toEqual({ ok: false, reason: 'already_resolved' });
      await laneReuse.close();

      // Case C: latest_seq DESC returns T2 open above T1 expired!
      const latestOpen2 = log2.lookupRequest!({ sessionKey: 's-open2', requestId: 'req-open2' });
      expect(latestOpen2?.turnKey).toBe('t2');
      expect(latestOpen2?.state).toBe('open');

      // Case D: turnRequests with resolvedAfterSeq = lastTurnStartSeq returns ONLY req-post-turn.
      const ctxIdle = log2.laneContext!('s-idle');
      const replayable = log2.turnRequests!('s-idle', '', { resolvedAfterSeq: ctxIdle.lastTurnStartSeq });
      expect(replayable.map((r) => r.requestId)).toEqual(['req-post-turn']);
    } finally {
      log2.close();
    }
  });

  it('A2: Lane.hydrateFast() gates observeDecl on o.observable so taken-over sessions do not leak read_only refusals #OV-5 #RS-2', async () => {
    const dbPath = join(root, 'observe-decl-gate.sqlite');
    const log1 = new SqliteSessionLog({ path: dbPath });
    log1.append(
      's-obs',
      draft({
        t: 'session.bound',
        nativeId: 'nat-obs',
        observe: { input: 'none', answers: 'screen', interrupt: 'none', fidelity: 'transcript', note: 'terminal only' },
      }),
    );
    log1.close();

    const log2 = new SqliteSessionLog({ path: dbPath });
    const hub2 = new Hub(log2);
    try {
      // Non-observable lane (e.g. taken-over session reopened with observable falsy) must NOT reject input with read_only.
      const laneTakenOver = new Lane({ sessionKey: 's-obs', harness: new FakeHarness(), hub: hub2, policy: policy(), thinkingHeadline: null });
      const resTakenOver = await laneTakenOver.command({ type: 'input', sessionKey: 's-obs', origin: origin('fake:alice'), input: input('hello after takeover', { id: 'in-takeover' }), mode: 'queue' });
      expect(resTakenOver.ok).toBe(true);
      await laneTakenOver.whenIdle();
      await laneTakenOver.close();

      // Observable lane MUST still enforce read_only from hydrated observeDecl.
      const laneObserved = new Lane({ sessionKey: 's-obs', harness: new FakeHarness(), hub: hub2, policy: policy(), thinkingHeadline: null, observable: true });
      const resObserved = await laneObserved.command({ type: 'input', sessionKey: 's-obs', origin: origin('fake:alice'), input: input('blocked', { id: 'in-blocked' }), mode: 'queue' });
      expect(resObserved).toMatchObject({ ok: false, reason: 'read_only: terminal only' });
      await laneObserved.close();
    } finally {
      log2.close();
    }
  });

  it('A2: Hub.locate({ requestId }) does not cache truncated LIMIT 2 open matches when 3+ sessions hold the same bare requestId #RQ-1 #RS-7', () => {
    const dbPath = join(root, 'hub-locate-3way.sqlite');
    const log1 = new SqliteSessionLog({ path: dbPath });
    for (const key of ['s1', 's2', 's3']) {
      log1.append(key, draft({ t: 'turn.started', turnId: `t-${key}`, inputIds: [], replyRoute: null }, { turnId: `t-${key}` }));
      log1.append(
        key,
        draft(
          {
            t: 'request.opened',
            requestId: 'r-shared',
            kind: 'tool_approval',
            title: `Approve ${key}`,
            risk: {},
            allowedDecisions: ['allow_once', 'deny'],
            allowAlways: false,
            defaultDeny: true,
          },
          { turnId: `t-${key}`, audience: 'approval' },
        ),
      );
    }
    log1.close();

    const log2 = new SqliteSessionLog({ path: dbPath });
    const hub2 = new Hub(log2);
    try {
      // Without rebuildIndex(), 3 open sessions must return undefined and must NOT cache only 2 of them.
      expect(hub2.locate({ requestId: 'r-shared' })).toBeUndefined();

      // Resolve one of the 3 sessions: 2 sessions still hold r-shared open, so locate() MUST still return undefined!
      hub2.append('s1', draft({ t: 'request.resolved', requestId: 'r-shared', decision: { kind: 'allow_once' }, by: { kind: 'human', id: 'fake:alice' } }, { turnId: 't-s1' }));
      expect(hub2.locate({ requestId: 'r-shared' })).toBeUndefined();

      // Resolve a second session: now only s3 holds r-shared open, so locate() resolves to s3.
      hub2.append('s2', draft({ t: 'request.resolved', requestId: 'r-shared', decision: { kind: 'allow_once' }, by: { kind: 'human', id: 'fake:alice' } }, { turnId: 't-s2' }));
      expect(hub2.locate({ requestId: 'r-shared' })).toBe('s3');
    } finally {
      log2.close();
    }
  });

  it('A4: v3 step-back compact() catch-up prunes stale pendingCtx <= floor and v3 compacted backfill seeds request titles for resumeHint #TS-7 #RS-7', () => {
    // Part 1: v3 step-back compact() catch-up prunes stale pendingCtx entries <= floor.
    const dbStepPath = join(root, 'compact-prune-pending-ctx.sqlite');
    const v4Init = new SqliteSessionLog({ path: dbStepPath });
    for (let i = 0; i < 40; i++) {
      v4Init.append('s-ctx', draft({ t: 'input.admitted', inputId: `obs-${i}`, disposition: 'observe_only', input: input(`ctx ${i}`, { id: `obs-${i}` }) }));
    }
    expect(v4Init.laneContext!('s-ctx').pendingCtx.length).toBe(40);
    v4Init.close();

    const v3Step = new SqliteSessionLog({ path: dbStepPath, schemaVersion: 3, minReaderVersion: 1, writtenBy: 'v3-step' });
    v3Step.compact('s-ctx', 0);
    v3Step.close();

    const v4CaughtUp = new SqliteSessionLog({ path: dbStepPath });
    try {
      expect(v4CaughtUp.laneContext!('s-ctx').pendingCtx).toEqual([]);
      for (let i = 0; i < 20; i++) {
        v4CaughtUp.append('s-ctx', draft({ t: 'input.admitted', inputId: `obs-new-${i}`, disposition: 'observe_only', input: input(`new ${i}`, { id: `obs-new-${i}` }) }));
      }
      const ctxAfter = v4CaughtUp.laneContext!('s-ctx');
      expect(ctxAfter.pendingCtx.length).toBe(20);
      expect(ctxAfter.ctxDropped).toBe(0);
    } finally {
      v4CaughtUp.close();
    }

    // Part 2: backfillV4() seeds curReqTitles from stored snapshot pendingRequests for post-floor expired_parked resumeHint.
    const dbTitlePath = join(root, 'backfill-seeded-req-title.sqlite');
    const v3Seed = new SqliteSessionLog({ path: dbTitlePath, schemaVersion: 3, minReaderVersion: 1, writtenBy: 'v3-seed' });
    v3Seed.append('s-title', draft({ t: 'turn.started', turnId: 't1', inputIds: [], replyRoute: null }, { turnId: 't1' }));
    v3Seed.append(
      's-title',
      draft(
        {
          t: 'request.opened',
          requestId: 'r-title',
          kind: 'tool_approval',
          title: 'Run migration script',
          risk: {},
          allowedDecisions: ['allow_once', 'deny'],
          allowAlways: false,
          defaultDeny: true,
        },
        { turnId: 't1', audience: 'approval' },
      ),
    );
    v3Seed.compact('s-title', 0);
    v3Seed.append('s-title', draft({ t: 'request.resolved', requestId: 'r-title', decision: null, by: 'timeout', reason: 'expired_parked' }, { turnId: 't1' }));
    v3Seed.close();

    const v4Upgraded = new SqliteSessionLog({ path: dbTitlePath });
    try {
      const rec = v4Upgraded.lookupRequest!({ sessionKey: 's-title', turnKey: 't1', requestId: 'r-title' });
      expect(rec?.state).toBe('expired_parked');
      expect(rec?.resumeHint).toContain('Run migration script');
    } finally {
      v4Upgraded.close();
    }
  });

  it('A2: fastHydrated resolveCommand returns already_resolved when T1 resolved r1 and T2 closed r1 unresolved, and orphan turn.completed records status #RQ-1 #RS-7', async () => {
    const dbPath = join(root, 'parity-edge-cases.sqlite');
    const log1 = new SqliteSessionLog({ path: dbPath });
    // T1 opens & resolves r1; T2 reuses r1 and completes without request.resolved (state === 'closed').
    log1.append('s-closed', draft({ t: 'turn.started', turnId: 't1', inputIds: [], replyRoute: null }, { turnId: 't1' }));
    log1.append(
      's-closed',
      draft({ t: 'request.opened', requestId: 'r1', kind: 'tool_approval', title: 'T1 req', risk: {}, allowedDecisions: ['allow_once'], allowAlways: false, defaultDeny: true }, { turnId: 't1' }),
    );
    log1.append('s-closed', draft({ t: 'request.resolved', requestId: 'r1', decision: { kind: 'allow_once' }, by: { kind: 'human', id: 'fake:alice' } }, { turnId: 't1' }));
    log1.append('s-closed', draft({ t: 'turn.completed', turnId: 't1', status: 'completed' }, { turnId: 't1' }));
    log1.append('s-closed', draft({ t: 'turn.started', turnId: 't2', inputIds: [], replyRoute: null }, { turnId: 't2' }));
    log1.append(
      's-closed',
      draft({ t: 'request.opened', requestId: 'r1', kind: 'tool_approval', title: 'T2 req', risk: {}, allowedDecisions: ['allow_once'], allowAlways: false, defaultDeny: true }, { turnId: 't2' }),
    );
    log1.append('s-closed', draft({ t: 'turn.completed', turnId: 't2', status: 'completed' }, { turnId: 't2' }));

    // Orphan turn.completed without prior turn.started/turn.adopted.
    log1.append('s-orphan', draft({ t: 'turn.completed', turnId: 't-orphan', status: 'interrupted' }, { turnId: 't-orphan' }));
    log1.close();

    const log2 = new SqliteSessionLog({ path: dbPath });
    const hub2 = new Hub(log2);
    try {
      expect(log2.lookupRequest!({ sessionKey: 's-closed', requestId: 'r1' })?.state).toBe('closed');
      expect(log2.lookupRequest!({ sessionKey: 's-closed', requestId: 'r1', resolvedOnly: true })?.state).toBe('resolved');

      const lane = new Lane({ sessionKey: 's-closed', harness: new FakeHarness(), hub: hub2, policy: policy(), thinkingHeadline: null });
      const res = await lane.command({ type: 'resolve', sessionKey: 's-closed', origin: origin('fake:alice'), requestId: 'r1', decision: { kind: 'allow_once' } });
      expect(res).toEqual({ ok: false, reason: 'already_resolved' });
      await lane.close();

      expect(log2.turnStatus!('s-orphan', 't-orphan')).toEqual({
        turnId: 't-orphan',
        openedSeq: 0,
        status: 'interrupted',
        nativeTurnId: null,
      });
    } finally {
      log2.close();
    }
  });
});
