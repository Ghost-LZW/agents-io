import { EventEmitter } from 'node:events';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import { EXEC_CLOSE, EXEC_FEATURES, execCid, execSrc, type ExecEv } from '@agents-io/protocol';
import { ExecutorHost } from '../src/host.js';
import { HostLink } from '../src/link.js';
import { RemoteHarness } from '../src/session.js';
import { enrolled, FakeLink, FakeLog, hello, JID, JID2, newHost, tmp } from './helpers.js';

/*
 * The host's side of its executors without sockets (docs/design/host-executor §4.4, §5.1, §6.3,
 * §7.1): `hostEpoch`, the binding ownership check, the outbox and its SYNC table, acks from the
 * log's committed `src`.
 */

const KEY = 'chat:1';

/** An enrolled machine with one pinned session and a link object. */
async function machine(h = newHost(), name = 'box-a', key = KEY) {
  const { machineId } = await enrolled(h.host, name, name.padEnd(22, 'n').slice(0, 22));
  const m = h.host.machine(name)!;
  const row = h.host.pin(key, 'claude-a', m);
  return { ...h, machineId, m, bid: row.bid, link: new FakeLink(h.host, machineId) };
}

const rows = (db: DatabaseSync, bid: string) => db.prepare('SELECT n, cid, op, state FROM module_executors_outbox WHERE bid = ? ORDER BY n').all(bid) as { n: number; cid: string; op: string; state: string }[];
const ev = (bid: string, x: number, body: ExecEv['e']['body'], turnId?: string): ExecEv => ({
  t: 'ev',
  bid,
  esid: `e_${'e'.repeat(26)}`,
  gen: 1,
  x,
  e: { ts: 1, level: 'detail', audience: 'status', durability: 'durable', ...(turnId ? { turnId } : {}), body },
});

describe('executor host (host-executor §4.4, §5.1, §6.3, §7.1)', () => {
  it('raises hostEpoch by one per start; a stale process stops serving, a restored one raises above what the executor saw', () => {
    const file = join(tmp(), 'log.db');
    const older = ExecutorHost.of(new DatabaseSync(file));
    const newer = ExecutorHost.of(new DatabaseSync(file));
    expect([older.hostEpoch, newer.hostEpoch]).toEqual([1, 2]);
    expect(newer.hostId).toBe(older.hostId);
    // The older process hears `stale_host_epoch`: the stored epoch is a newer process's, so it stops and never raises.
    older.staleEpoch(2);
    expect(older.conflict).toMatch(/epoch_conflict/);
    expect(older.hostEpoch).toBe(1);
    // The newest process whose stored epoch is its own (restored from a backup) raises above `seen`.
    newer.staleEpoch(9);
    expect(newer.conflict).toBeUndefined();
    expect(newer.hostEpoch).toBe(10);
    expect(ExecutorHost.of(new DatabaseSync(file)).hostEpoch).toBe(11);
  });

  it('pins a session to its first machine: another machine for the same session and instance is machine_mismatch', async () => {
    const a = await machine();
    await enrolled(a.host, 'box-b', 'b'.repeat(22));
    expect(a.host.pin(KEY, 'claude-a', a.host.machine('box-a')!).bid).toBe(a.bid);
    expect(() => a.host.pin(KEY, 'claude-a', a.host.machine('box-b')!)).toThrow(/runs on machine box-a, not box-b/);
    // Another instance of the same session is its own binding.
    expect(a.host.pin(KEY, 'codex-b', a.host.machine('box-b')!).bid).not.toBe(a.bid);
  });

  it('checks every binding an executor names against its link: another machine\'s closes the link before anything changes, an unknown one is told to close #HX-3', async () => {
    const a = await machine();
    const { machineId: other } = await enrolled(a.host, 'box-b', 'b'.repeat(22));
    a.host.enqueue(a.bid, 'open', execCid.open(a.bid, 1, 1), { gen: 1, harness: 'claude', run: { harness: 'x', model: 'm', profile: 'default' } });
    const b = new FakeLink(a.host, other);
    const turns = [{ turnId: 't1', n: 1, state: 'running' as const }];
    expect(b.connect(hello({ bindings: [{ bid: a.bid, esid: `e_${'e'.repeat(26)}`, gen: 1, lastX: 5, ackX: 0, he: 1, floorN: 0, maxN: 1, turns }] }))).toBeUndefined();
    expect(b.closed).toEqual({ code: EXEC_CLOSE.protocol, reason: 'bid_mismatch' });
    expect(a.audits.filter((x) => x.what === 'bid_mismatch')).toEqual([{ machineId: other, what: 'bid_mismatch', data: { bid: a.bid } }]);
    expect(rows(a.db, a.bid)).toEqual([{ n: 1, cid: execCid.open(a.bid, 1, 1), op: 'open', state: 'queued' }]);
    expect(a.db.prepare('SELECT * FROM module_executors_cursors').all()).toEqual([]);

    // A binding the host does not have at all: `close` in resume, the link stays.
    const unknown = `b_${'u'.repeat(26)}`;
    const r = a.link.connect(hello({ bindings: [{ bid: unknown, esid: `e_${'e'.repeat(26)}`, gen: 1, lastX: 3, ackX: 0, he: 1, floorN: 0, maxN: 1, turns: [] }] }));
    expect(r).toMatchObject({ t: 'resume', bindings: { [unknown]: 'close' }, jidKnown: true, syncN: 1 });
    expect(a.link.closed).toBeUndefined();
    // Its frames are dropped; another machine's binding in an event closes the link.
    a.host.event(a.link, ev(unknown, 1, { t: 'notice', code: 'other', message: 'x' }));
    expect(a.link.closed).toBeUndefined();
    const c = new FakeLink(a.host, other);
    c.connect(hello());
    a.host.event(c, ev(a.bid, 1, { t: 'notice', code: 'other', message: 'x' }));
    expect(c.closed).toEqual({ code: EXEC_CLOSE.protocol, reason: 'bid_mismatch' });
  });

  it('numbers commands per binding, records each cid once, sends them in n order once live, records answers and racks them', async () => {
    const a = await machine();
    const run = { harness: 'claude-a', model: 'm', profile: 'default' };
    a.host.enqueue(a.bid, 'open', execCid.open(a.bid, 1, 1), { gen: 1, harness: 'claude', run });
    a.host.enqueue(a.bid, 'startTurn', execCid.startTurn('t1'), { gen: 1, turnId: 't1', inputs: [] }, 't1');
    a.host.enqueue(a.bid, 'startTurn', execCid.startTurn('t1'), { gen: 1, turnId: 't1', inputs: [] }, 't1');
    a.host.pump();
    await Promise.resolve();
    expect(rows(a.db, a.bid).map((r) => [r.n, r.op, r.state])).toEqual([
      [1, 'open', 'queued'],
      [2, 'startTurn', 'queued'],
    ]);
    a.link.connect(hello());
    a.host.pump();
    await Promise.resolve();
    expect(a.link.frames('cmd').map((c) => [c.n, c.cid, c.he])).toEqual([
      [1, execCid.open(a.bid, 1, 1), a.host.hostEpoch],
      [2, 't:t1', a.host.hostEpoch],
    ]);
    const esid = `e_${'s'.repeat(26)}`;
    a.host.answer(a.link, { t: 'res', cid: execCid.open(a.bid, 1, 1), ok: true, value: { esid, mode: 'opened', nativeId: 'n-1' } });
    a.host.flush();
    expect(a.link.frames('rack').at(-1)).toEqual({ t: 'rack', r: { [a.bid]: 1 } });
    expect(a.db.prepare('SELECT esid, native_id FROM module_executors_sessions WHERE bid = ?').get(a.bid)).toEqual({ esid, native_id: 'n-1' });
    a.host.answer(a.link, { t: 'res', cid: 't:t1', ok: true, value: { state: 'accepted' } });
    a.host.flush();
    expect(a.link.frames('rack').at(-1)).toEqual({ t: 'rack', r: { [a.bid]: 2 } });
    expect(rows(a.db, a.bid).map((r) => r.state)).toEqual(['done', 'accepted']);
    // A replayed copy of an answer changes nothing.
    a.host.answer(a.link, { t: 'res', cid: 't:t1', ok: true, value: { state: 'accepted' }, replayed: true });
    expect(rows(a.db, a.bid).map((r) => r.state)).toEqual(['done', 'accepted']);
  });

  it('ends a refused startTurn failed and an unknown one ambiguous, through the binding\'s stream #HX-8', async () => {
    const a = await machine();
    a.host.enqueue(a.bid, 'startTurn', 't:t1', { gen: 1, turnId: 't1', inputs: [] }, 't1');
    a.host.enqueue(a.bid, 'startTurn', 't:t2', { gen: 1, turnId: 't2', inputs: [] }, 't2');
    a.link.connect(hello());
    a.host.pump();
    await Promise.resolve();
    a.host.answer(a.link, { t: 'res', cid: 't:t1', ok: false, error: { code: 'busy', message: 'a turn runs', retryable: true } });
    a.host.answer(a.link, { t: 'res', cid: 't:t2', ok: true, value: { state: 'unknown' } });
    const q = a.host.route(a.bid)!.queue.map((i) => ('own' in i ? i.own.body : undefined));
    expect(q).toEqual([
      { t: 'turn.completed', turnId: 't1', status: 'failed', error: { code: 'busy', retryable: true, message: 'a turn runs' } },
      { t: 'turn.completed', turnId: 't2', status: 'ambiguous', error: { code: 'executor_restarted', retryable: false, message: expect.any(String) } },
    ]);
    expect(rows(a.db, a.bid).map((r) => r.state)).toEqual(['failed', 'lost']);
  });

  it('SYNC on the same journal: resends what provably never arrived, waits for what the replay settles, never reruns at or below floorN #HX-5', async () => {
    const a = await machine();
    for (const t of ['t1', 't2', 't3', 't4']) a.host.enqueue(a.bid, 'startTurn', `t:${t}`, { gen: 1, turnId: t, inputs: [] }, t);
    a.link.connect(hello());
    a.host.pump();
    await Promise.resolve();
    expect(rows(a.db, a.bid).every((r) => r.state === 'sent')).toBe(true);
    a.link.close(1006, 'dropped');

    const again = new FakeLink(a.host, a.machineId);
    const b = { bid: a.bid, esid: `e_${'e'.repeat(26)}`, gen: 1, lastX: 0, ackX: 0, he: 1, floorN: 1, maxN: 3 };
    const r = again.connect(hello({ syncN: 1, bindings: [{ ...b, turns: [{ turnId: 't2', n: 2, state: 'intent-orphaned' }, { turnId: 't3', n: 3, state: 'intent-inflight' }] }] }));
    expect(r).toMatchObject({ jidKnown: true, syncN: 2, acks: { [a.bid]: 0 }, racks: { [a.bid]: 1 }, bindings: { [a.bid]: 'keep' } });
    // t1: n ≤ floorN with no record → unknown, never resent. t2: orphaned → its replay ends it. t3: in flight → resent. t4: never received → resent.
    expect(rows(a.db, a.bid).map((x) => [x.cid, x.state])).toEqual([
      ['t:t1', 'lost'],
      ['t:t2', 'accepted'],
      ['t:t3', 'sent'],
      ['t:t4', 'sent'],
    ]);
    expect(again.frames('cmd').map((c) => c.cid)).toEqual(['t:t3', 't:t4']);
    expect(again.sent.findIndex((f) => f.t === 'resume')).toBeLessThan(again.sent.findIndex((f) => f.t === 'cmd'));
    const q = a.host.route(a.bid)!.queue.map((i) => ('own' in i ? i.own.body : undefined));
    expect(q).toEqual([{ t: 'turn.completed', turnId: 't1', status: 'ambiguous', error: { code: 'executor_reset', retryable: false, message: expect.any(String) } }]);
  });

  it('SYNC with another journal (wiped or reinstalled): what was in flight is ambiguous executor_reset, nothing is resent, the cursor starts over #HX-5', async () => {
    const a = await machine();
    a.host.enqueue(a.bid, 'startTurn', 't:t1', { gen: 1, turnId: 't1', inputs: [] }, 't1');
    a.link.connect(hello());
    a.host.pump();
    await Promise.resolve();
    a.link.close(1006, 'dropped');
    const again = new FakeLink(a.host, a.machineId);
    const r = again.connect(hello({ jid: JID2 }));
    expect(r).toMatchObject({ jidKnown: false });
    expect(again.frames('cmd')).toEqual([]);
    expect(rows(a.db, a.bid).map((x) => x.state)).toEqual(['lost']);
    expect(a.db.prepare('SELECT jid, applied_x FROM module_executors_cursors WHERE bid = ?').get(a.bid)).toEqual({ jid: JID2, applied_x: 0 });
    expect(a.host.route(a.bid)!.queue[0]).toMatchObject({ own: { body: { t: 'turn.completed', status: 'ambiguous', error: { code: 'executor_reset' } } } });
  });

  it('acks up to the highest x whose log row is committed; duplicates are acked and dropped; a hole resets the link; the cursor survives a restart #HX-7', async () => {
    const file = join(tmp(), 'log.db');
    const log = new FakeLog();
    const a = await machine(newHost({ file, log }));
    a.link.connect(hello());
    const route = a.host.route(a.bid)!;
    const body = (i: number) => ({ t: 'notice' as const, code: 'other' as const, message: `n${i}` });
    for (const x of [1, 2, 3]) a.host.event(a.link, ev(a.bid, x, body(x)));
    expect(route.queue).toHaveLength(3);
    // The lane handled 1 and 2 (their rows carry `src`); 3 was pulled, not yet written.
    log.append(KEY, { ...ev(a.bid, 1, body(1)).e, src: execSrc(JID, a.bid, 1) });
    log.append(KEY, { ...ev(a.bid, 2, body(2)).e, src: execSrc(JID, a.bid, 2) });
    a.host.handled(a.bid);
    a.host.flush();
    expect(a.link.frames('ack').at(-1)).toEqual({ t: 'ack', a: { [a.bid]: 2 } });
    // The proxy dropped 3 (never logged): it counts once everything below it is applied.
    a.host.droppedX(a.bid, 3);
    a.host.flush();
    expect(a.link.frames('ack').at(-1)).toEqual({ t: 'ack', a: { [a.bid]: 3 } });
    // A duplicate is acked again and not queued.
    route.queue.length = 0;
    a.host.event(a.link, ev(a.bid, 2, body(2)));
    a.host.flush();
    expect(route.queue).toHaveLength(0);
    expect(a.link.frames('ack').at(-1)).toEqual({ t: 'ack', a: { [a.bid]: 3 } });
    // A hole: not applied, the link is reset so the executor replays from the cursor.
    a.host.event(a.link, ev(a.bid, 5, body(5)));
    expect(a.link.closed).toEqual({ code: EXEC_CLOSE.protocol, reason: 'event hole' });
    expect(route.queue).toHaveLength(0);

    // A new process on the same database: the cursor from the checkpoint and the log's `src` (current journal only).
    log.append(KEY, { ...ev(a.bid, 4, body(4)).e, src: execSrc(JID, a.bid, 4) });
    log.append(KEY, { ...ev(a.bid, 9, body(9)).e, src: execSrc(JID2, a.bid, 9) });
    const next = ExecutorHost.of(new DatabaseSync(file), { events: log.events });
    expect(next.route(a.bid)!.appliedX).toBe(4);
    const l2 = new FakeLink(next, a.machineId);
    expect(l2.connect(hello({ syncN: 1, bindings: [{ bid: a.bid, esid: `e_${'e'.repeat(26)}`, gen: 1, lastX: 6, ackX: 0, he: 1, floorN: 0, maxN: 0, turns: [] }] }))).toMatchObject({ acks: { [a.bid]: 4 }, jidKnown: true });
  });

  it('a resume that never arrived is no rollback, twice in a row; a rolled-back journal restarts the cursor at its trim point, so its replay has no hole #HX-6 #HX-7', async () => {
    const a = await machine();
    const body = (i: number) => ({ t: 'notice' as const, code: 'other' as const, message: `n${i}` });
    expect(a.link.connect(hello())).toMatchObject({ syncN: 1 });
    for (const x of [1, 2, 3, 4, 5]) {
      a.host.event(a.link, ev(a.bid, x, body(x)));
      a.log.append(KEY, { ...ev(a.bid, x, body(x)).e, src: execSrc(JID, a.bid, x) });
    }
    a.host.handled(a.bid);
    a.host.flush();
    expect(a.host.route(a.bid)!.appliedX).toBe(5);
    a.link.close(1006, 'dropped');
    // The executor never stored syncN 1 (the link dropped before `resume`): it says 0 again, twice.
    for (let i = 0; i < 2; i++) {
      const l = new FakeLink(a.host, a.machineId);
      expect(l.connect(hello({ syncN: 0 }))).toMatchObject({ jidKnown: true, syncN: 1 });
      l.close(1006, 'dropped');
    }
    expect(a.host.route(a.bid)!.appliedX).toBe(5);
    // The same journal restored from an older copy: events to 3, trimmed to 2.
    const l = new FakeLink(a.host, a.machineId);
    const r = l.connect(hello({ syncN: 1, bindings: [{ bid: a.bid, esid: `e_${'e'.repeat(26)}`, gen: 1, lastX: 3, ackX: 2, he: 1, floorN: 0, maxN: 0, turns: [] }] }));
    expect(r).toMatchObject({ jidKnown: false, acks: { [a.bid]: 2 } });
    const route = a.host.route(a.bid)!;
    route.queue.length = 0;
    a.host.event(l, ev(a.bid, 3, body(3)));
    expect(l.closed).toBeUndefined();
    expect(route.queue).toHaveLength(1);
  });

  it('never sends a startTurn whose turn the log settled before the executor got it (abandoned) #HX-5', async () => {
    const a = await machine();
    a.host.enqueue(a.bid, 'startTurn', 't:t1', { gen: 1, turnId: 't1', inputs: [] }, 't1');
    a.host.enqueue(a.bid, 'startTurn', 't:t2', { gen: 1, turnId: 't2', inputs: [] }, 't2');
    // While the machine was away the host restarted and settled t1.
    const at = { ts: 1, turnId: 't1', level: 'primary' as const, audience: 'status' as const, durability: 'durable' as const };
    a.log.append(KEY, { ...at, body: { t: 'turn.started', turnId: 't1', inputIds: [], replyRoute: null } });
    a.log.append(KEY, { ...at, body: { t: 'turn.completed', turnId: 't1', status: 'ambiguous', error: { code: 'host_restarted', retryable: false } } });
    a.link.connect(hello());
    a.host.pump();
    await Promise.resolve();
    expect(rows(a.db, a.bid).map((x) => [x.cid, x.state])).toEqual([
      ['t:t1', 'abandoned'],
      ['t:t2', 'sent'],
    ]);
    expect(a.link.frames('cmd').map((c) => c.cid)).toEqual(['t:t2']);
  });

  it('supersedes an older link of the same machine (4409)', async () => {
    const a = await machine();
    a.link.connect(hello());
    const b = new FakeLink(a.host, a.machineId);
    b.connect(hello());
    expect(a.link.closed).toEqual({ code: EXEC_CLOSE.superseded, reason: 'superseded' });
    expect(a.host.isLive(a.machineId)).toBe(true);
    expect(b.frames('welcome')[0]).toMatchObject({ hostId: a.host.hostId, hostEpoch: a.host.hostEpoch, linkEpoch: 2, features: ['respond', 'respond.driven', 'launch.material', 'observed.512', 'session.compacted', 'agent.rpc', 'agent.rpc.as', 'update'] });
  });

  it('sync returns close for already-ended (fully applied and settled) or forgotten observe bindings, and keeps ones with unapplied events or unracked command results', async () => {
    const a = await machine();
    const endedKey = `observe:${a.machineId}/nat-ended`;
    const unappliedKey = `observe:${a.machineId}/nat-unapplied`;
    const unrackedKey = `observe:${a.machineId}/nat-unracked`;
    const forgottenKey = `observe:${a.machineId}/nat-forgotten`;
    const bEnded = a.host.pin(endedKey, 'observe', a.m).bid;
    const bUnapplied = a.host.pin(unappliedKey, 'observe', a.m).bid;
    const bUnracked = a.host.pin(unrackedKey, 'observe', a.m).bid;
    const bForgotten = a.host.pin(forgottenKey, 'observe', a.m).bid;

    // Initial sync establishes journal JID on all routes.
    a.link.connect(hello());

    a.host.adoptObserved({ sessionKey: endedKey, machineId: a.machineId, harness: 'observe-claude', nativeId: 'nat-ended', by: 'test' });
    a.host.observeEnded(endedKey, 'ended');
    a.log.append(endedKey, { ts: 1, level: 'detail', audience: 'status', durability: 'durable', src: execSrc(JID, bEnded, 2), body: { t: 'notice', code: 'other', message: 'done' } });

    a.host.adoptObserved({ sessionKey: unappliedKey, machineId: a.machineId, harness: 'observe-codex', nativeId: 'nat-unapplied', by: 'test' });
    a.host.observeEnded(unappliedKey, 'ended');
    a.log.append(unappliedKey, { ts: 1, level: 'detail', audience: 'status', durability: 'durable', src: execSrc(JID, bUnapplied, 1), body: { t: 'notice', code: 'other', message: 'partial' } });

    a.host.adoptObserved({ sessionKey: unrackedKey, machineId: a.machineId, harness: 'observe-claude', nativeId: 'nat-unracked', by: 'test' });
    a.host.observeEnded(unrackedKey, 'ended');
    a.log.append(unrackedKey, { ts: 1, level: 'detail', audience: 'status', durability: 'durable', src: execSrc(JID, bUnracked, 2), body: { t: 'notice', code: 'other', message: 'done' } });

    a.host.adoptObserved({ sessionKey: forgottenKey, machineId: a.machineId, harness: 'observe-agy', nativeId: 'nat-forgotten', by: 'test' });
    a.host.observeEnded(forgottenKey, 'forgotten');

    a.link.close(1006, 'dropped');
    const l2 = new FakeLink(a.host, a.machineId);
    const r = l2.connect(
      hello({
        syncN: 1,
        bindings: [
          { bid: bEnded, esid: `e_${'1'.repeat(26)}`, gen: 1, lastX: 2, ackX: 2, he: 1, floorN: 0, maxN: 0, turns: [] },
          { bid: bUnapplied, esid: `e_${'2'.repeat(26)}`, gen: 1, lastX: 3, ackX: 1, he: 1, floorN: 0, maxN: 0, turns: [] },
          { bid: bUnracked, esid: `e_${'3'.repeat(26)}`, gen: 1, lastX: 2, ackX: 2, he: 1, floorN: 0, maxN: 2, turns: [] },
          { bid: bForgotten, esid: `e_${'4'.repeat(26)}`, gen: 1, lastX: 5, ackX: 1, he: 1, floorN: 0, maxN: 0, turns: [] },
        ],
      }),
    );
    expect(r?.bindings).toEqual({
      [bEnded]: 'close',
      [bUnapplied]: 'keep',
      [bUnracked]: 'keep',
      [bForgotten]: 'close',
    });
  });

  it('withdrawOpenRequests emits structured reasons on rebind, rebuild, reset, and revoke #HX-11 #RS-7', async () => {
    const a = await machine();
    a.link.connect(hello());

    const openReq = (requestId: string) => {
      a.log.append(KEY, {
        ts: 1,
        turnId: 't1',
        level: 'primary',
        audience: 'approval',
        durability: 'durable',
        body: {
          t: 'request.opened',
          requestId,
          kind: 'tool_approval',
          title: `Approve ${requestId}`,
          risk: {},
          allowedDecisions: ['allow_once', 'deny'],
          allowAlways: false,
          defaultDeny: true,
        },
      });
    };

    const route = a.host.route(a.bid)!;

    // 1. Rebound with subset openRequests -> missing request withdrawn with reason 'harness_closed'.
    openReq('r_kept');
    openReq('r_dropped');
    a.host.enqueue(a.bid, 'open', 'o:1', { gen: 1 });
    a.host.pump();
    await Promise.resolve();
    a.host.answer(a.link, { t: 'res', cid: 'o:1', ok: true, value: { mode: 'rebound', esid: `e_${'1'.repeat(26)}`, openRequests: ['r_kept'] } });
    const dropped = route.queue.splice(0).map((item) => ('own' in item ? item.own.body : undefined));
    expect(dropped).toEqual([
      { t: 'request.resolved', requestId: 'r_dropped', decision: null, by: 'runtime_cancelled', reason: 'harness_closed' },
    ]);
    // Mark r_dropped resolved in log so subsequent checks only see remaining open requests.
    a.log.append(KEY, { ts: 2, turnId: 't1', level: 'detail', audience: 'approval', durability: 'durable', body: { t: 'request.resolved', requestId: 'r_dropped', decision: null, by: 'runtime_cancelled', reason: 'harness_closed' } });

    // 2. Rebuilt open -> remaining open request withdrawn with reason 'executor_restarted'.
    a.host.enqueue(a.bid, 'open', 'o:2', { gen: 2 });
    a.host.pump();
    await Promise.resolve();
    a.host.answer(a.link, { t: 'res', cid: 'o:2', ok: true, value: { mode: 'rebuilt', esid: `e_${'2'.repeat(26)}` } });
    const rebuilt = route.queue.splice(0).map((item) => ('own' in item ? item.own.body : undefined));
    expect(rebuilt).toEqual([
      { t: 'request.resolved', requestId: 'r_kept', decision: null, by: 'runtime_cancelled', reason: 'executor_restarted' },
    ]);
    a.log.append(KEY, { ts: 3, turnId: 't1', level: 'detail', audience: 'approval', durability: 'durable', body: { t: 'request.resolved', requestId: 'r_kept', decision: null, by: 'runtime_cancelled', reason: 'executor_restarted' } });

    // 3. Pane rebind (`hosting: 'pane'`): preserves terminal screen cards (no `requireHuman`) and withdraws only vanished `requireHuman: true` proxy requests.
    const openProxyReq = (requestId: string) => {
      a.log.append(KEY, {
        ts: 4,
        turnId: 't2',
        level: 'primary',
        audience: 'approval',
        durability: 'durable',
        body: {
          t: 'request.opened',
          requestId,
          kind: 'permissions',
          title: `Proxy ${requestId}`,
          risk: { network: true },
          allowedDecisions: ['allow_once', 'deny'],
          allowAlways: false,
          defaultDeny: true,
          requireHuman: true,
        },
      });
    };
    openReq('r_screen_card');
    openProxyReq('r_proxy_kept');
    openProxyReq('r_proxy_gone');
    a.host.enqueue(a.bid, 'open', 'o:pane-1', { gen: 3, pane: { start: 'turn' } });
    a.host.pump();
    await Promise.resolve();
    a.host.answer(a.link, {
      t: 'res',
      cid: 'o:pane-1',
      ok: true,
      value: { mode: 'rebound', hosting: 'pane', esid: `e_${'3'.repeat(26)}`, openRequests: ['r_proxy_kept'] },
    });
    const paneWithdrawn = route.queue.splice(0).map((item) => ('own' in item ? item.own.body : undefined));
    expect(paneWithdrawn).toEqual([
      { t: 'request.resolved', requestId: 'r_proxy_gone', decision: null, by: 'runtime_cancelled', reason: 'harness_closed' },
    ]);
    a.log.append(KEY, { ts: 5, turnId: 't2', level: 'detail', audience: 'approval', durability: 'durable', body: { t: 'request.resolved', requestId: 'r_proxy_gone', decision: null, by: 'runtime_cancelled', reason: 'harness_closed' } });

    // Pane rebind with `openRequests: []` withdraws remaining vanished proxy request while still preserving `r_screen_card`.
    a.host.enqueue(a.bid, 'open', 'o:pane-2', { gen: 4, pane: { start: 'turn' } });
    a.host.pump();
    await Promise.resolve();
    a.host.answer(a.link, {
      t: 'res',
      cid: 'o:pane-2',
      ok: true,
      value: { mode: 'rebound', hosting: 'pane', esid: `e_${'3'.repeat(26)}`, openRequests: [] },
    });
    const paneWithdrawnAllProxy = route.queue.splice(0).map((item) => ('own' in item ? item.own.body : undefined));
    expect(paneWithdrawnAllProxy).toEqual([
      { t: 'request.resolved', requestId: 'r_proxy_kept', decision: null, by: 'runtime_cancelled', reason: 'harness_closed' },
    ]);
    a.log.append(KEY, { ts: 6, turnId: 't2', level: 'detail', audience: 'approval', durability: 'durable', body: { t: 'request.resolved', requestId: 'r_proxy_kept', decision: null, by: 'runtime_cancelled', reason: 'harness_closed' } });

    // 4. Machine revocation -> remaining open screen request withdrawn with reason 'executor_revoked'.
    openReq('r_rev');
    a.host.revoke('box-a', 'owner');
    const revoked = route.queue.splice(0).map((item) => ('own' in item ? item.own.body : undefined));
    expect(revoked).toContainEqual({ t: 'request.resolved', requestId: 'r_rev', decision: null, by: 'runtime_cancelled', reason: 'executor_revoked' });
    expect(revoked).toContainEqual({ t: 'request.resolved', requestId: 'r_screen_card', decision: null, by: 'runtime_cancelled', reason: 'executor_revoked' });
  });

  it('advances appliedX and ack via droppedX when a remote executor re-offers an already-open request #HX-11 #RS-7', async () => {
    const a = await machine();
    a.host.publicUrl = 'http://127.0.0.1:1';
    a.link.connect(hello());

    // Log already contains open turn t1 (x=1) and open request r1 (x=2) from before restart/reconnect.
    a.log.append(KEY, {
      ts: 1,
      turnId: 't1',
      level: 'primary',
      audience: 'status',
      durability: 'durable',
      src: execSrc(JID, a.bid, 1),
      body: { t: 'turn.started', turnId: 't1', inputIds: ['i1'], replyRoute: null },
    });
    a.log.append(KEY, {
      ts: 2,
      turnId: 't1',
      level: 'primary',
      audience: 'approval',
      durability: 'durable',
      src: execSrc(JID, a.bid, 2),
      body: {
        t: 'request.opened',
        requestId: 'r1',
        kind: 'tool_approval',
        title: 'Approve r1',
        risk: {},
        allowedDecisions: ['allow_once', 'deny'],
        allowAlways: false,
        defaultDeny: true,
        resolver: { kind: 'human', principals: ['alice'], routes: [] },
      },
    });
    a.host.handled(a.bid);
    a.host.flush();
    expect(a.link.frames('ack').at(-1)).toEqual({ t: 'ack', a: { [a.bid]: 2 } });

    // Reconnect executor link (sync sets recvX = appliedX = 2).
    a.link.close(1006, 'dropped');
    const link2 = new FakeLink(a.host, a.machineId);
    link2.connect(hello({ syncN: 1, bindings: [{ bid: a.bid, esid: `e_${'e'.repeat(26)}`, gen: 1, lastX: 3, ackX: 2, he: 1, floorN: 0, maxN: 0, turns: [{ turnId: 't1', n: 1, state: 'running' }] }] }));

    const harness = new RemoteHarness({
      name: 'claude-a',
      launch: { machine: 'box-a', target: 'claude' },
      kernel: { db: a.db, events: (k: string, from: number) => a.log.events(k, from), moduleOn: () => true } as never,
      log: () => {},
    });
    const openP = harness.open({ sessionKey: KEY, generation: 1, run: { harness: 'claude-a', model: 'm', profile: 'default' } });
    await Promise.resolve();
    const openCmd = link2.frames('cmd').find((c) => c.op === 'open')!;
    a.host.answer(link2, { t: 'res', cid: openCmd.cid, ok: true, value: { mode: 'rebound', esid: `e_${'e'.repeat(26)}`, openRequests: ['r1'] } });
    const session = await openP;

    // Executor re-emits request.opened (x=3) for already-open r1; consumer confirms hydrated request without writing a duplicate log row.
    a.host.event(
      link2,
      ev(
        a.bid,
        3,
        {
          t: 'request.opened',
          requestId: 'r1',
          kind: 'tool_approval',
          title: 'Approve r1',
          risk: {},
          allowedDecisions: ['allow_once', 'deny'],
          allowAlways: false,
          defaultDeny: true,
        },
        't1',
      ),
    );
    const iter = session.events[Symbol.asyncIterator]();
    const first = await iter.next();
    // Skip proxy's own turn.adopted if yielded first.
    const opened = first.value?.body.t === 'turn.adopted' ? await iter.next() : first;
    expect(opened.value?.body).toMatchObject({ t: 'request.opened', requestId: 'r1' });

    // Resume generator past yield (as Lane.consume does before awaiting the next event) so droppedX runs.
    const waiting = iter.next();
    await Promise.resolve();
    a.host.flush();
    expect(link2.frames('ack').at(-1)).toEqual({ t: 'ack', a: { [a.bid]: 3 } });
    const cursor = a.db.prepare('SELECT applied_x FROM module_executors_cursors WHERE bid = ?').get(a.bid) as { applied_x: number };
    expect(cursor.applied_x).toBe(3);

    await harness.detach();
    await waiting;
  });

  it('sends a distinct respond command when turn 2 reuses the same requestId as turn 1 #HX-11 #RQ-1 #RS-7', async () => {
    const a = await machine();
    a.host.publicUrl = 'http://127.0.0.1:1';
    a.link.connect(hello({ exec: { impl: 'aio-exec', version: '0.1', features: [EXEC_FEATURES.respond, EXEC_FEATURES.respondDriven] } }));

    const harness = new RemoteHarness({
      name: 'claude-a',
      launch: { machine: 'box-a', target: 'claude' },
      kernel: { db: a.db, events: (k: string, from: number) => a.log.events(k, from), moduleOn: () => true } as never,
      log: () => {},
    });
    const openP = harness.open({ sessionKey: KEY, generation: 1, run: { harness: 'claude-a', model: 'm', profile: 'default' } });
    await Promise.resolve();
    const openCmd = a.link.frames('cmd').find((c) => c.op === 'open')!;
    a.host.answer(a.link, { t: 'res', cid: openCmd.cid, ok: true, value: { mode: 'opened', esid: `e_${'e'.repeat(26)}` } });
    const session = await openP;
    const iter = session.events[Symbol.asyncIterator]();

    // Turn 1 opens requestId "1", host responds allow_once, turn 1 completes.
    a.log.append(KEY, { ts: 1, turnId: 't1', level: 'primary', audience: 'status', durability: 'durable', body: { t: 'turn.started', turnId: 't1', inputIds: ['i1'], replyRoute: null } });
    a.host.event(a.link, ev(a.bid, 1, { t: 'request.opened', requestId: '1', kind: 'tool_approval', title: 'Run ls', risk: {}, allowedDecisions: ['allow_once', 'deny'], allowAlways: false, defaultDeny: true }, 't1'));
    const ev1 = await iter.next();
    expect(ev1.value?.body).toMatchObject({ t: 'request.opened', requestId: '1', title: 'Run ls' });
    a.log.append(KEY, { ts: 2, turnId: 't1', level: 'primary', audience: 'approval', durability: 'durable', body: { t: 'request.opened', requestId: '1', kind: 'tool_approval', title: 'Run ls', risk: {}, allowedDecisions: ['allow_once', 'deny'], allowAlways: false, defaultDeny: true } });
    session.prepareRespond!('1', { kind: 'allow_once' });
    a.log.append(KEY, { ts: 3, turnId: 't1', level: 'primary', audience: 'approval', durability: 'durable', body: { t: 'request.resolved', requestId: '1', decision: { kind: 'allow_once' }, by: { kind: 'human', id: 'alice' } } });
    await session.respond('1', { kind: 'allow_once' });
    a.log.append(KEY, { ts: 4, turnId: 't1', level: 'primary', audience: 'status', durability: 'durable', body: { t: 'turn.completed', turnId: 't1', status: 'completed' } });

    const r1Cmds = a.link.frames('cmd').filter((c) => c.op === 'respond');
    expect(r1Cmds).toHaveLength(1);
    expect(r1Cmds[0]).toMatchObject({ requestId: '1', decision: { kind: 'allow_once' } });

    // Turn 2 opens a different request with requestId "1", host responds deny -> MUST enqueue and send a second respond command with a distinct cid.
    a.log.append(KEY, { ts: 5, turnId: 't2', level: 'primary', audience: 'status', durability: 'durable', body: { t: 'turn.started', turnId: 't2', inputIds: ['i2'], replyRoute: null } });
    a.host.event(a.link, ev(a.bid, 2, { t: 'request.opened', requestId: '1', kind: 'tool_approval', title: 'Run rm', risk: {}, allowedDecisions: ['allow_once', 'deny'], allowAlways: false, defaultDeny: true }, 't2'));
    const ev2 = await iter.next();
    expect(ev2.value?.body).toMatchObject({ t: 'request.opened', requestId: '1', title: 'Run rm' });
    a.log.append(KEY, { ts: 6, turnId: 't2', level: 'primary', audience: 'approval', durability: 'durable', body: { t: 'request.opened', requestId: '1', kind: 'tool_approval', title: 'Run rm', risk: {}, allowedDecisions: ['allow_once', 'deny'], allowAlways: false, defaultDeny: true } });
    session.prepareRespond!('1', { kind: 'deny', message: 'nope' });
    a.log.append(KEY, { ts: 7, turnId: 't2', level: 'primary', audience: 'approval', durability: 'durable', body: { t: 'request.resolved', requestId: '1', decision: { kind: 'deny', message: 'nope' }, by: { kind: 'human', id: 'alice' } } });
    await session.respond('1', { kind: 'deny', message: 'nope' });

    const allRespondCmds = a.link.frames('cmd').filter((c) => c.op === 'respond');
    expect(allRespondCmds).toHaveLength(2);
    expect(allRespondCmds[1]).toMatchObject({ requestId: '1', decision: { kind: 'deny', message: 'nope' } });
    expect(allRespondCmds[1]!.cid).not.toBe(allRespondCmds[0]!.cid);

    await harness.detach();
  });

  it('rejects concurrent update.chunk.get frames on the same HostLink with busy and bumps updateSeqOf monotonically #EU-1', async () => {
    const a = await machine();
    const sent: Array<Record<string, unknown>> = [];
    const ws = Object.assign(new EventEmitter(), {
      OPEN: 1,
      CLOSED: 3,
      readyState: 1,
      bufferedAmount: 0,
      ping: () => undefined,
      send: (raw: string) => sent.push(JSON.parse(raw) as Record<string, unknown>),
      close: () => {
        ws.readyState = 3;
        ws.emit('close');
      },
      terminate: () => {
        ws.readyState = 3;
        ws.emit('close');
      },
    });

    let resolveChunk!: (v: unknown) => void;
    const origServe = a.host.serveUpdateChunk.bind(a.host);
    let intercept = true;
    (a.host as unknown as { serveUpdateChunk: ExecutorHost['serveUpdateChunk'] }).serveUpdateChunk = (req, waitBp) => {
      if (intercept) {
        return new Promise((r) => {
          resolveChunk = r;
        }) as ReturnType<ExecutorHost['serveUpdateChunk']>;
      }
      return origServe(req, waitBp);
    };

    const link = new HostLink(ws as never, a.machineId, a.host, '127.0.0.1');
    const seq0 = a.host.updateSeqOf(a.machineId);
    ws.emit(
      'message',
      JSON.stringify(hello({ exec: { impl: 'aio-exec', version: '0.1.0', features: [EXEC_FEATURES.update] } })),
      false,
    );
    const seq1 = a.host.updateSeqOf(a.machineId);
    expect(seq1).toBeGreaterThan(seq0);

    a.host.updateStatus(link, { t: 'update.status', report: { managed: true, state: 'idle' } });
    expect(a.host.updateSeqOf(a.machineId)).toBeGreaterThan(seq1);

    const sha = 'a'.repeat(64);
    ws.emit('message', JSON.stringify({ t: 'update.chunk.get', id: 'c1', sha256: sha, offset: 0, length: 16 }), false);
    ws.emit('message', JSON.stringify({ t: 'update.chunk.get', id: 'c2', sha256: sha, offset: 16, length: 16 }), false);

    const busyReply = sent.find((f) => f.t === 'update.chunk' && f.id === 'c2');
    expect(busyReply).toMatchObject({ t: 'update.chunk', id: 'c2', ok: false, error: { code: 'busy' } });

    resolveChunk({ t: 'update.chunk', id: 'c1', ok: true, offset: 0, size: 1, base64: 'QQ==', eof: true });
    await Promise.resolve();
    await Promise.resolve();

    intercept = false;
    ws.close();
  });

  it('superseded open failure does not end live session, only marks its row failed, and cleans up reopening and pendingOpenTokens #HX-5', async () => {
    const a = await machine();
    const mintedHashes: string[] = [];
    a.host.setReachCallbacks({
      sessionTokens: {
        mintSessionToken: () => {
          const id = `tok_${mintedHashes.length + 1}`;
          mintedHashes.push(id);
          return { token: `raw_${id}`, tokenHash: id };
        },
        bindSessionTokenEsid: () => {},
        hasActiveSessionToken: () => false,
        revokeMachineTokens: () => {},
        revokeBindingTokens: () => {},
      },
    });
    a.link.connect(hello({ exec: { impl: 'aio-exec', version: '0.1.0', features: [EXEC_FEATURES.agentRpc] } }));

    const lost = vi.fn();
    a.host.attach(a.bid, { wake: () => {}, end: () => {}, lost });

    // Case 1: open #1 is sent (minting a pendingOpenToken), then open #2 supersedes it before #1 answers with failure.
    const cid1 = execCid.open(a.bid, a.host.hostEpoch, 1);
    const cid2 = execCid.open(a.bid, a.host.hostEpoch, 2);
    a.host.enqueue(a.bid, 'open', cid1, { gen: 1, harness: 'claude', run: { harness: 'claude-a', model: 'm', profile: 'default' } });
    a.host.pump();
    await Promise.resolve();
    expect((a.host as unknown as { pendingOpenTokens: Map<string, string> }).pendingOpenTokens.has(cid1)).toBe(true);

    a.host.enqueue(a.bid, 'open', cid2, { gen: 2, harness: 'claude', run: { harness: 'claude-a', model: 'm', profile: 'default' } });
    a.host.answer(a.link, { t: 'res', cid: cid1, ok: false, error: { code: 'refused', message: 'superseded fail', retryable: false } });

    expect(lost).not.toHaveBeenCalled();
    expect(rows(a.db, a.bid).map((r) => [r.n, r.state])).toEqual([
      [1, 'failed'],
      [2, 'queued'],
    ]);
    expect((a.host as unknown as { pendingOpenTokens: Map<string, string> }).pendingOpenTokens.has(cid1)).toBe(false);

    // Case 2: superseded reopen_needed open failure cleans up reopening without failing the turn or ending the session.
    a.host.pump();
    await Promise.resolve();
    a.host.answer(a.link, { t: 'res', cid: cid2, ok: true, value: { esid: `e_${'s'.repeat(26)}`, mode: 'opened', nativeId: 'nat-1' } });
    a.host.enqueue(a.bid, 'startTurn', 't:t1', { gen: 2, turnId: 't1', inputs: [] }, 't1');
    a.host.pump();
    await Promise.resolve();
    a.host.answer(a.link, { t: 'res', cid: 't:t1', ok: false, error: { code: 'reopen_needed', message: 'switch', retryable: false } });
    a.host.pump();
    await Promise.resolve();

    const reopenOpen = rows(a.db, a.bid).find((r) => r.op === 'open' && r.cid.includes(':r:t1'))!;
    expect(reopenOpen).toBeDefined();
    const reopeningMap = (a.host as unknown as { reopening: Map<string, unknown> }).reopening;
    expect(reopeningMap.has(reopenOpen.cid)).toBe(true);

    // Enqueue a newer open (superseding the reopen open) and answer the reopen open with failure.
    const cid4 = execCid.open(a.bid, a.host.hostEpoch, 3);
    a.host.enqueue(a.bid, 'open', cid4, { gen: 3, harness: 'claude', run: { harness: 'claude-a', model: 'm', profile: 'default' } });
    a.host.answer(a.link, { t: 'res', cid: reopenOpen.cid, ok: false, error: { code: 'refused', message: 'reopen fail', retryable: false } });

    expect(lost).not.toHaveBeenCalled();
    expect(reopeningMap.has(reopenOpen.cid)).toBe(false);
    const failedRow = rows(a.db, a.bid).find((r) => r.n === reopenOpen.n)!;
    expect(failedRow.state).toBe('failed');
    // No turn.completed failed emitted for the superseded reopen.
    const ownBodies = a.host.route(a.bid)!.queue.map((item) => ('own' in item ? item.own.body : undefined));
    expect(ownBodies.some((b) => b?.t === 'turn.completed' && b.status === 'failed')).toBe(false);
  });

  it('marks stale-epoch sent and queued open rows abandoned on sync() and sendQueued() and never resends them #HX-5', async () => {
    const file = join(tmp(), 'stale-open.db');
    const h1 = newHost({ file });
    const { machineId } = await enrolled(h1.host);
    const m = h1.host.machine('box-a')!;
    const bid = h1.host.pin(KEY, 'claude-a', m).bid;
    const cidSent = execCid.open(bid, h1.host.hostEpoch, 1);
    const cidQueued = execCid.open(bid, h1.host.hostEpoch, 2);

    h1.host.enqueue(bid, 'open', cidSent, { gen: 1, harness: 'claude', run: { harness: 'claude-a', model: 'm', profile: 'default' } });
    const link1 = new FakeLink(h1.host, machineId);
    link1.connect(hello());
    h1.host.pump();
    await Promise.resolve();
    expect(rows(h1.db, bid).map((r) => [r.n, r.state])).toEqual([[1, 'sent']]);
    link1.close(1006, 'dropped');

    // Enqueue a second epoch-1 open while offline so it stays 'queued'.
    h1.host.enqueue(bid, 'open', cidQueued, { gen: 2, harness: 'claude', run: { harness: 'claude-a', model: 'm', profile: 'default' } });
    expect(rows(h1.db, bid).map((r) => [r.n, r.state])).toEqual([
      [1, 'sent'],
      [2, 'queued'],
    ]);

    // Restart host at epoch 2.
    const h2 = newHost({ file });
    expect(h2.host.hostEpoch).toBe(2);
    const link2 = new FakeLink(h2.host, machineId);
    link2.connect(hello({ syncN: 1, bindings: [{ bid, esid: `e_${'e'.repeat(26)}`, gen: 1, lastX: 0, ackX: 0, he: 1, floorN: 0, maxN: 0, turns: [] }] }));
    h2.host.pump();
    await Promise.resolve();

    expect(rows(h2.db, bid).map((r) => [r.n, r.state])).toEqual([
      [1, 'abandoned'],
      [2, 'abandoned'],
    ]);
    expect(link2.frames('cmd')).toEqual([]);
  });

  it('orders newer-epoch open ahead of older startTurn on sync() and sendQueued() without inverting intervening close #HX-5', async () => {
    // Path 1: sync() path — n=1 (open, ep1, sent), n=2 (startTurn, ep1, sent), n=3 (open, ep2, queued)
    {
      const file = join(tmp(), 'b1-sync.db');
      const h1 = newHost({ file });
      const { machineId } = await enrolled(h1.host);
      const m = h1.host.machine('box-a')!;
      const bid = h1.host.pin(KEY, 'claude-a', m).bid;
      h1.host.enqueue(bid, 'open', execCid.open(bid, 1, 1), { gen: 1, harness: 'claude', run: { harness: 'claude-a', model: 'm', profile: 'default' } });
      h1.host.enqueue(bid, 'startTurn', execCid.startTurn('t1'), { gen: 1, turnId: 't1', inputs: [] }, 't1');
      const link1 = new FakeLink(h1.host, machineId);
      link1.connect(hello());
      h1.host.pump();
      await Promise.resolve();
      link1.close(1006, 'dropped');

      const h2 = newHost({ file });
      h2.host.enqueue(bid, 'open', execCid.open(bid, 2, 1), { gen: 1, harness: 'claude', run: { harness: 'claude-a', model: 'm', profile: 'default' } });
      const link2 = new FakeLink(h2.host, machineId);
      link2.connect(hello({ syncN: 1, bindings: [{ bid, esid: `e_${'e'.repeat(26)}`, gen: 1, lastX: 0, ackX: 0, he: 1, floorN: 0, maxN: 0, turns: [] }] }));
      h2.host.pump();
      await Promise.resolve();

      expect(rows(h2.db, bid).map((r) => [r.n, r.op, r.state])).toEqual([
        [1, 'open', 'abandoned'],
        [2, 'startTurn', 'sent'],
        [3, 'open', 'sent'],
      ]);
      expect(link2.frames('cmd').map((c) => [c.n, c.op])).toEqual([
        [3, 'open'],
        [2, 'startTurn'],
      ]);
    }

    // Path 2: sendQueued() path — n=1 (open, ep1, queued), n=2 (startTurn, ep1, queued), n=3 (open, ep2, queued)
    {
      const file = join(tmp(), 'b1-queued.db');
      const h1 = newHost({ file });
      const { machineId } = await enrolled(h1.host);
      const m = h1.host.machine('box-a')!;
      const bid = h1.host.pin(KEY, 'claude-a', m).bid;
      h1.host.enqueue(bid, 'open', execCid.open(bid, 1, 1), { gen: 1, harness: 'claude', run: { harness: 'claude-a', model: 'm', profile: 'default' } });
      h1.host.enqueue(bid, 'startTurn', execCid.startTurn('t2'), { gen: 1, turnId: 't2', inputs: [] }, 't2');

      const h2 = newHost({ file });
      h2.host.enqueue(bid, 'open', execCid.open(bid, 2, 1), { gen: 1, harness: 'claude', run: { harness: 'claude-a', model: 'm', profile: 'default' } });
      const link2 = new FakeLink(h2.host, machineId);
      link2.connect(hello());
      h2.host.pump();
      await Promise.resolve();

      expect(rows(h2.db, bid).map((r) => [r.n, r.op, r.state])).toEqual([
        [1, 'open', 'abandoned'],
        [2, 'startTurn', 'sent'],
        [3, 'open', 'sent'],
      ]);
      expect(link2.frames('cmd').map((c) => [c.n, c.op])).toEqual([
        [3, 'open'],
        [2, 'startTurn'],
      ]);
    }

    // Path 3: close + open ordering preservation — n=1 (close, sent), n=2 (open, ep1, sent), n=3 (open, ep2, queued)
    // must NEVER invert n=3 (open) ahead of n=1 (close)!
    {
      const file = join(tmp(), 'close-open-sync.db');
      const h1 = newHost({ file });
      const { machineId } = await enrolled(h1.host);
      const m = h1.host.machine('box-a')!;
      const bid = h1.host.pin(KEY, 'claude-a', m).bid;
      h1.host.enqueue(bid, 'close', execCid.close(bid, 1), { reason: 'reopen' });
      h1.host.enqueue(bid, 'open', execCid.open(bid, 1, 2), { gen: 2, harness: 'claude', run: { harness: 'claude-a', model: 'm', profile: 'default' } });
      const link1 = new FakeLink(h1.host, machineId);
      link1.connect(hello());
      h1.host.pump();
      await Promise.resolve();
      link1.close(1006, 'dropped');

      const h2 = newHost({ file });
      h2.host.enqueue(bid, 'open', execCid.open(bid, 2, 2), { gen: 2, harness: 'claude', run: { harness: 'claude-a', model: 'm', profile: 'default' } });
      const link2 = new FakeLink(h2.host, machineId);
      link2.connect(hello({ syncN: 1, bindings: [{ bid, esid: `e_${'e'.repeat(26)}`, gen: 1, lastX: 0, ackX: 0, he: 1, floorN: 0, maxN: 0, turns: [] }] }));
      h2.host.pump();
      await Promise.resolve();

      expect(link2.frames('cmd').map((c) => [c.n, c.op])).toEqual([
        [1, 'close'],
        [3, 'open'],
      ]);
    }
  });

  it('superseded open success answer marks only its own row done without overwriting esid/nativeId or re-enqueuing startTurn #HX-5', async () => {
    const a = await machine();
    const boundTokens: Array<{ tokenHash: string; esid: string }> = [];
    a.host.setReachCallbacks({
      sessionTokens: {
        mintSessionToken: () => ({ token: 'raw_tok', tokenHash: 'hash_sup' }),
        bindSessionTokenEsid: (tokenHash, esid) => boundTokens.push({ tokenHash, esid }),
        hasActiveSessionToken: () => false,
        revokeMachineTokens: () => {},
        revokeBindingTokens: () => {},
      },
    });
    a.link.connect(hello({ exec: { impl: 'aio-exec', version: '0.1.0', features: [EXEC_FEATURES.agentRpc] } }));
    const cid1 = execCid.open(a.bid, a.host.hostEpoch, 1);
    const cid2 = execCid.open(a.bid, a.host.hostEpoch, 2);
    a.host.enqueue(a.bid, 'open', cid1, { gen: 1, harness: 'claude', run: { harness: 'claude-a', model: 'm', profile: 'default' } });
    a.host.pump();
    await Promise.resolve();
    a.host.enqueue(a.bid, 'open', cid2, { gen: 2, harness: 'claude', run: { harness: 'claude-a', model: 'm', profile: 'default' } });
    a.host.pump();
    await Promise.resolve();
    a.host.answer(a.link, { t: 'res', cid: cid2, ok: true, value: { esid: `e_${'b'.repeat(26)}`, mode: 'opened', nativeId: 'nat-new' } });
    // Now late ok=true answer arrives for superseded open #1.
    a.host.answer(a.link, { t: 'res', cid: cid1, ok: true, value: { esid: `e_${'a'.repeat(26)}`, mode: 'opened', nativeId: 'nat-old' } });

    const route = a.host.route(a.bid)!;
    expect(route.esid).toBe(`e_${'b'.repeat(26)}`);
    expect(route.nativeId).toBe('nat-new');
    expect(rows(a.db, a.bid).find((r) => r.cid === cid1)?.state).toBe('done');
    expect((a.host as unknown as { pendingOpenTokens: Map<string, string> }).pendingOpenTokens.has(cid1)).toBe(false);
    expect(boundTokens.some((t) => t.esid === `e_${'a'.repeat(26)}`)).toBe(false);
  });

  it('replayProgress() tracks unackedBytes, queuedEvents, and eventsApplied without subtracting post-hello live events #TS-10', async () => {
    const a = await machine();
    const ev1 = ev(a.bid, 1, { t: 'notice', code: 'other', message: 'first' });
    const ev2 = ev(a.bid, 2, { t: 'notice', code: 'other', message: 'second' });
    const bytes1 = JSON.stringify(ev1.e).length;
    const bytes2 = JSON.stringify(ev2.e).length;
    const totalBytes = bytes1 + bytes2;

    a.link.connect(
      hello({
        buffer: { state: 'ok', unackedBytes: totalBytes },
        bindings: [{ bid: a.bid, esid: `e_${'e'.repeat(26)}`, gen: 1, lastX: 2, ackX: 0, he: 1, floorN: 0, maxN: 0, turns: [] }],
      }),
    );
    expect(a.host.replayProgress()).toEqual({ eventsApplied: 0, queuedEvents: 0, unackedBytes: totalBytes });

    a.host.event(a.link, ev1);
    a.host.event(a.link, ev2);
    expect(a.host.replayProgress()).toEqual({ eventsApplied: 0, queuedEvents: 2, unackedBytes: totalBytes });

    // Apply event 1: shift from queue, write to log, signal handled.
    const route = a.host.route(a.bid)!;
    route.queue.shift();
    a.log.append(KEY, { ...ev1.e, src: execSrc(JID, a.bid, 1) });
    a.host.handled(a.bid);
    expect(a.host.replayProgress()).toEqual({ eventsApplied: 1, queuedEvents: 1, unackedBytes: totalBytes - bytes1 });

    // A live post-hello event (x=3 > replayTargetX=2) must NOT prematurely subtract from unackedBytes.
    const ev3 = ev(a.bid, 3, { t: 'notice', code: 'other', message: 'live-after-hello' });
    a.host.event(a.link, ev3);
    expect(route.evBytes.has(3)).toBe(false);

    // Apply event 2 (completing replayTargetX=2) and event 3.
    route.queue.shift();
    a.log.append(KEY, { ...ev2.e, src: execSrc(JID, a.bid, 2) });
    a.host.handled(a.bid);
    route.queue.shift();
    a.log.append(KEY, { ...ev3.e, src: execSrc(JID, a.bid, 3) });
    a.host.handled(a.bid);
    expect(a.host.replayProgress()).toEqual({ eventsApplied: 3, queuedEvents: 0, unackedBytes: 0 });
  });
});
