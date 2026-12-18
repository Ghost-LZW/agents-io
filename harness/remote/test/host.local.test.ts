import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it, vi } from 'vitest';
import { EXEC_BLOB_LIMITS, EXEC_CLOSE, EXEC_FEATURES, EXEC_HOST_FEATURES, execCid, execSrc, type ExecEv, type HostSlotsStatus } from '@agents-io/protocol';
import { nextReleaseOf } from '../src/feature.js';
import { ExecutorHost } from '../src/host.js';
import { HostLink } from '../src/link.js';
import { RemoteHarness, RemoteSession } from '../src/session.js';
import { enrolled, FakeLink, FakeLog, hello, JID, JID2, newHost, tmp, observeSessionKey } from './helpers.js';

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

  it('abandons a sent steer on SYNC if its turn has already settled #HX-5', async () => {
    const a = await machine();
    const at = { ts: 1, turnId: 't1', level: 'primary' as const, audience: 'status' as const, durability: 'durable' as const };
    a.log.append(KEY, { ...at, body: { t: 'turn.started', turnId: 't1', inputIds: ['first'], replyRoute: null } });
    a.host.enqueue(a.bid, 'steer', 's:followup', { gen: 1, turnId: 't1', inputs: [] }, 't1');
    a.link.connect(hello({ features: [EXEC_FEATURES.steerDriven] }));
    a.host.pump();
    await Promise.resolve();
    expect(rows(a.db, a.bid)[0]?.state).toBe('sent');
    a.link.close(1006, 'dropped');
    a.log.append(KEY, { ...at, body: { t: 'turn.completed', turnId: 't1', status: 'completed' } });
    const again = new FakeLink(a.host, a.machineId);
    again.connect(hello({ syncN: 1, features: [EXEC_FEATURES.steerDriven] }));
    expect(again.frames('cmd')).toEqual([]);
    expect(rows(a.db, a.bid)[0]?.state).toBe('abandoned');
  });

  it('supersedes an older link of the same machine (4409)', async () => {
    const a = await machine();
    a.link.connect(hello());
    const b = new FakeLink(a.host, a.machineId);
    b.connect(hello());
    expect(a.link.closed).toEqual({ code: EXEC_CLOSE.superseded, reason: 'superseded' });
    expect(a.host.isLive(a.machineId)).toBe(true);
    expect(b.frames('welcome')[0]).toMatchObject({ hostId: a.host.hostId, hostEpoch: a.host.hostEpoch, linkEpoch: 2, features: ['respond', 'question.confirm', 'respond.driven', 'launch.material', 'inventory', 'observed.512', 'session.compacted', 'agent.rpc', 'agent.rpc.as', 'agent.rpc.rules', 'update', 'closing.idle', 'task.receipt', 'agy.wake', 'eph', 'skills'] });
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

  it('withdraws an observed session\'s open cards on reset and revoke like any session\'s; a rebind answered `followed` keeps its screen cards (decision 68) #HX-11 #RS-7', async () => {
    const h = newHost();
    const { machineId } = await enrolled(h.host, 'box-a');
    const nat = '01000000-0000-7000-8000-0000000000aa';
    const key = observeSessionKey(machineId, nat);
    const { bid } = h.host.pin(key, 'observe', h.host.machine('box-a')!);
    h.host.adoptObserved({ sessionKey: key, machineId, harness: 'observe-claude', nativeId: nat, by: 'test' });
    const link = new FakeLink(h.host, machineId);
    link.connect(hello());
    const route = h.host.route(bid)!;
    const card = (requestId: string) =>
      h.log.append(key, {
        ts: 1,
        level: 'primary',
        audience: 'approval',
        durability: 'durable',
        body: { t: 'request.opened', requestId, kind: 'tool_approval', title: `Menu ${requestId}`, risk: {}, allowedDecisions: ['allow_once', 'deny'], allowAlways: false, defaultDeny: true },
      });
    const withdrawn = (requestId: string, reason: string) => ({ t: 'request.resolved', requestId, decision: null, by: 'runtime_cancelled', reason });
    const drained = () => route.queue.splice(0).map((item) => ('own' in item ? item.own.body : undefined));

    // The terminal followed again: the executor's answer says so, and the card on its screen stays the session's.
    card('r_menu');
    h.host.enqueue(bid, 'open', 'o:obs-1', { gen: 2, harness: 'observe-claude', resume: nat });
    h.host.pump();
    await Promise.resolve();
    h.host.answer(link, { t: 'res', cid: 'o:obs-1', ok: true, value: { mode: 'rebound', esid: `e_${'4'.repeat(26)}`, nativeId: nat, openRequests: [], followed: true } });
    expect(drained()).toEqual([]);

    // The executor's journal wiped: the card can no longer be answered there, so it is withdrawn.
    link.close(1006, 'dropped');
    new FakeLink(h.host, machineId).connect(hello({ jid: JID2 }));
    expect(drained()).toContainEqual(withdrawn('r_menu', 'executor_restarted'));
    h.log.append(key, { ts: 2, level: 'detail', audience: 'approval', durability: 'durable', body: withdrawn('r_menu', 'executor_restarted') as never });

    // The machine revoked: withdrawn too.
    card('r_menu_2');
    h.host.revoke('box-a', 'owner');
    expect(drained()).toContainEqual(withdrawn('r_menu_2', 'executor_revoked'));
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

  it('blob.chunk.get / blob.chunk: streams granted refs in chunks, refuses ungranted refs with forbidden, rehydrates grants from queued/sent outbox rows, and advertises blobs feature only when internalBlobs is wired', async () => {
    const db = new DatabaseSync(':memory:');
    const log = new FakeLog();
    const payload = Buffer.from('hello-pane-blob-stream-payload');
    const refA = 'sha256:' + 'a'.repeat(64);
    const refB = 'sha256:' + 'b'.repeat(64);
    const store = new Map<string, { bytes: Buffer; mime: string; name?: string }>([
      [refA, { bytes: payload, mime: 'image/png', name: 'shot.png' }],
      [refB, { bytes: Buffer.from('secret'), mime: 'text/plain' }],
    ]);
    const internalBlobs = {
      async stat(ref: string) {
        const entry = store.get(ref);
        return entry ? { size: entry.bytes.byteLength, mime: entry.mime, ...(entry.name ? { name: entry.name } : {}) } : undefined;
      },
      async readChunk(ref: string, offset: number, length: number) {
        const entry = store.get(ref);
        if (!entry || offset > entry.bytes.byteLength) return undefined;
        const slice = entry.bytes.subarray(offset, offset + length);
        return { bytes: new Uint8Array(slice), totalSize: entry.bytes.byteLength, mime: entry.mime, ...(entry.name ? { name: entry.name } : {}) };
      },
    };
    const host = ExecutorHost.of(db, { events: log.events, internalBlobs });
    host.publicUrl = 'http://h';
    const { machineId } = await enrolled(host, 'box-blobs', 'blobs-machine-1234567890');
    const m = host.machine('box-blobs')!;
    const bid = host.pin('chat:blobs', 'claude-a', m).bid;
    const link = new FakeLink(host, machineId);
    link.connect(hello());
    expect(link.frames('welcome')[0]!.features).toContain(EXEC_HOST_FEATURES.blobs);
    expect(link.frames('welcome')[0]!.features).toContain(EXEC_HOST_FEATURES.closingIdle);

    // Ungranted ref is refused `forbidden`.
    expect(await host.handleBlobChunkGet(machineId, { t: 'blob.chunk.get', reqId: 'r0', ref: refB, offset: 0, length: 64 })).toEqual({
      t: 'blob.chunk',
      reqId: 'r0',
      ref: refB,
      error: { code: 'forbidden', message: 'blob ref is not granted to this machine' },
    });

    // Enqueue startTurn with mediaBlocks -> grants refA to machineId.
    host.enqueue(
      bid,
      'startTurn',
      execCid.startTurn('t_blob_1'),
      {
        gen: 1,
        turnId: 't_blob_1',
        inputs: [
          {
            id: 'in_1',
            source: { channel: 'cli', account: 'default', conversationId: 'c1' },
            at: 1,
            content: [{ type: 'image', ref: refA, mime: 'image/png', name: 'shot.png' }],
          },
        ],
      },
      't_blob_1',
    );

    // Stream in 10-byte chunks.
    const c1 = await host.handleBlobChunkGet(machineId, { t: 'blob.chunk.get', reqId: 'r1', ref: refA, offset: 0, length: 10 });
    expect(c1).toEqual({
      t: 'blob.chunk',
      reqId: 'r1',
      ref: refA,
      offset: 0,
      totalSize: payload.byteLength,
      mime: 'image/png',
      name: 'shot.png',
      dataBase64: payload.subarray(0, 10).toString('base64'),
      eof: false,
    });
    const c2 = await host.handleBlobChunkGet(machineId, { t: 'blob.chunk.get', reqId: 'r2', ref: refA, offset: 10, length: 64 });
    expect(c2).toEqual({
      t: 'blob.chunk',
      reqId: 'r2',
      ref: refA,
      offset: 10,
      totalSize: payload.byteLength,
      mime: 'image/png',
      name: 'shot.png',
      dataBase64: payload.subarray(10).toString('base64'),
      eof: true,
    });
    // Out-of-range offset returns bad_request.
    const badOff = await host.handleBlobChunkGet(machineId, { t: 'blob.chunk.get', reqId: 'r3', ref: refA, offset: payload.byteLength, length: 10 });
    expect(badOff).toMatchObject({ t: 'blob.chunk', reqId: 'r3', ref: refA, error: { code: 'bad_request' } });

    // Simulate sending the outbox row (`state = 'sent'`) and restarting host on a fresh DB wrapper (new WeakMap entry via a copied db or separate test):
    // Move row to 'sent' and open a fresh SQLite DB / host? Wait: ExecutorHost.of caches per DatabaseSync instance, so test rehydration via a second DatabaseSync or file DB:
    const dir = tmp();
    const dbPath = join(dir, 'rehydrate.db');
    const db1 = new DatabaseSync(dbPath);
    const h1 = ExecutorHost.of(db1, { events: () => [], internalBlobs });
    h1.publicUrl = 'http://h';
    const m1 = await enrolled(h1, 'box-r', 'rehydrate-machine-1234');
    const mRow = h1.machine('box-r')!;
    const bid1 = h1.pin('chat:r', 'claude-a', mRow).bid;
    h1.enqueue(
      bid1,
      'startTurn',
      execCid.startTurn('t_r1'),
      {
        gen: 1,
        turnId: 't_r1',
        inputs: [{ id: 'i1', source: { channel: 'cli', account: 'default', conversationId: 'c1' }, at: 1, content: [{ type: 'file', ref: refA, mime: 'image/png' }] }],
      },
      't_r1',
    );
    db1.prepare("UPDATE module_executors_outbox SET state = 'sent' WHERE bid = ?").run(bid1);
    db1.close();

    const db2 = new DatabaseSync(dbPath);
    const h2 = ExecutorHost.of(db2, { events: () => [], internalBlobs });
    const rehydrated = await h2.handleBlobChunkGet(m1.machineId, { t: 'blob.chunk.get', reqId: 'r4', ref: refA, offset: 0, length: 100 });
    expect(rehydrated).toMatchObject({ t: 'blob.chunk', reqId: 'r4', ref: refA, totalSize: payload.byteLength, eof: true });
    expect(await h2.handleBlobChunkGet(m1.machineId, { t: 'blob.chunk.get', reqId: 'r5', ref: refB, offset: 0, length: 100 })).toMatchObject({
      t: 'blob.chunk',
      reqId: 'r5',
      ref: refB,
      error: { code: 'forbidden' },
    });
    db2.close();

    // HostLink handles blob.chunk.get frame over WebSocket events.
    const sentFrames: string[] = [];
    const fakeWs = Object.assign(new EventEmitter(), {
      OPEN: 1,
      CLOSED: 3,
      readyState: 1,
      bufferedAmount: 0,
      send: (d: string) => sentFrames.push(d),
      ping: () => {},
      close: () => {
        fakeWs.readyState = 3;
        fakeWs.emit('close');
      },
      terminate: () => {},
    });
    const wsLink = new HostLink(fakeWs as never, machineId, host, '127.0.0.1');
    fakeWs.emit('message', Buffer.from(JSON.stringify(hello())), false);
    fakeWs.emit('message', Buffer.from(JSON.stringify({ t: 'blob.chunk.get', reqId: 'ws1', ref: refA, offset: 0, length: 10 })), false);
    await new Promise((r) => setTimeout(r, 20));
    const parsedSent = sentFrames.map((s) => JSON.parse(s) as { t: string; reqId?: string; eof?: boolean });
    expect(parsedSent.some((f) => f.t === 'blob.chunk' && f.reqId === 'ws1' && f.eof === false)).toBe(true);
    wsLink.close(1000, 'done');
  });

  it('enforces cross-machine blob isolation, revoke grant cleanup, 0-byte & too_large handling, HostLink concurrency cap, and queued-only grant rehydration', async () => {
    const db = new DatabaseSync(':memory:');
    const log = new FakeLog();
    const refA = 'sha256:' + 'c'.repeat(64);
    const refEmpty = 'sha256:' + 'd'.repeat(64);
    const refHuge = 'sha256:' + 'e'.repeat(64);
    const refQueued = 'sha256:' + '1'.repeat(64);
    const refDone = 'sha256:' + '2'.repeat(64);
    const refAbandoned = 'sha256:' + '3'.repeat(64);
    let pauseRead: (() => void) | undefined;
    const internalBlobs = {
      async stat(ref: string) {
        if (ref === refEmpty) return { size: 0, mime: 'application/octet-stream', name: 'empty.bin' };
        if (ref === refHuge) return { size: EXEC_BLOB_LIMITS.maxBlobBytes + 1, mime: 'application/octet-stream' };
        return { size: 5, mime: 'text/plain', name: 'ok.txt' };
      },
      async readChunk(ref: string, offset: number, length: number) {
        if (ref === refA && pauseRead) {
          await new Promise<void>((resolve) => {
            const prev = pauseRead!;
            pauseRead = () => {
              prev();
              resolve();
            };
          });
        }
        if (ref === refEmpty) return { bytes: new Uint8Array(0), totalSize: 0, mime: 'application/octet-stream', name: 'empty.bin' };
        const buf = Buffer.from('hello').subarray(offset, offset + length);
        return { bytes: new Uint8Array(buf), totalSize: 5, mime: 'text/plain', name: 'ok.txt' };
      },
    };
    const host = ExecutorHost.of(db, { events: log.events, internalBlobs });
    host.publicUrl = 'http://h';
    const m1 = await enrolled(host, 'box-m1', 'm1-machine-123456789012');
    const m2 = await enrolled(host, 'box-m2', 'm2-machine-123456789012');
    const bid1 = host.pin('chat:m1', 'claude-a', host.machine('box-m1')!).bid;
    const grantBody = (turnId: string, ref: string) => ({
      gen: 1,
      turnId,
      inputs: [{ id: `in_${turnId}`, source: { channel: 'cli', account: 'default', conversationId: 'c1' }, at: 1, content: [{ type: 'file', ref, mime: 'application/octet-stream' }] }],
    });
    host.enqueue(bid1, 'startTurn', execCid.startTurn('t_m1_a'), grantBody('t_m1_a', refA), 't_m1_a');
    host.enqueue(bid1, 'startTurn', execCid.startTurn('t_m1_e'), grantBody('t_m1_e', refEmpty), 't_m1_e');
    host.enqueue(bid1, 'startTurn', execCid.startTurn('t_m1_h'), grantBody('t_m1_h', refHuge), 't_m1_h');

    // Cross-machine forbidden isolation: m2 cannot read m1's granted ref.
    expect(await host.handleBlobChunkGet(m2.machineId, { t: 'blob.chunk.get', reqId: 'x1', ref: refA, offset: 0, length: 64 })).toMatchObject({
      t: 'blob.chunk',
      reqId: 'x1',
      ref: refA,
      error: { code: 'forbidden' },
    });

    // 0-byte blob chunk returns eof: true and dataBase64: ''.
    expect(await host.handleBlobChunkGet(m1.machineId, { t: 'blob.chunk.get', reqId: 'z1', ref: refEmpty, offset: 0, length: 64 })).toEqual({
      t: 'blob.chunk',
      reqId: 'z1',
      ref: refEmpty,
      offset: 0,
      totalSize: 0,
      mime: 'application/octet-stream',
      name: 'empty.bin',
      dataBase64: '',
      eof: true,
    });

    // Over-limit blob returns too_large.
    expect(await host.handleBlobChunkGet(m1.machineId, { t: 'blob.chunk.get', reqId: 'h1', ref: refHuge, offset: 0, length: 64 })).toMatchObject({
      t: 'blob.chunk',
      reqId: 'h1',
      ref: refHuge,
      error: { code: 'too_large' },
    });

    // HostLink concurrency cap (MAX_BLOB_CHUNKS_IN_FLIGHT = 2) returns busy on 3rd concurrent request.
    const sentFrames: Array<Record<string, unknown>> = [];
    const ws = Object.assign(new EventEmitter(), {
      OPEN: 1,
      CLOSED: 3,
      readyState: 1,
      bufferedAmount: 0,
      send: (raw: string) => sentFrames.push(JSON.parse(raw) as Record<string, unknown>),
      ping: () => {},
      close: () => {
        ws.readyState = 3;
        ws.emit('close');
      },
      terminate: () => {},
    });
    const waiters: Array<() => void> = [];
    (internalBlobs as { readChunk: typeof internalBlobs.readChunk }).readChunk = async (ref, offset, length) => {
      if (ref === refA) await new Promise<void>((r) => waiters.push(r));
      const buf = Buffer.from('hello').subarray(offset, offset + length);
      return { bytes: new Uint8Array(buf), totalSize: 5, mime: 'text/plain', name: 'ok.txt' };
    };
    const link = new HostLink(ws as never, m1.machineId, host, '127.0.0.1');
    ws.emit('message', Buffer.from(JSON.stringify(hello())), false);
    ws.emit('message', Buffer.from(JSON.stringify({ t: 'blob.chunk.get', reqId: 'c1', ref: refA, offset: 0, length: 4 })), false);
    ws.emit('message', Buffer.from(JSON.stringify({ t: 'blob.chunk.get', reqId: 'c2', ref: refA, offset: 0, length: 4 })), false);
    ws.emit('message', Buffer.from(JSON.stringify({ t: 'blob.chunk.get', reqId: 'c3', ref: refA, offset: 0, length: 4 })), false);
    expect(sentFrames.find((f) => f.t === 'blob.chunk' && f.reqId === 'c3')).toMatchObject({
      t: 'blob.chunk',
      reqId: 'c3',
      ref: refA,
      error: { code: 'busy' },
    });
    while (waiters.length < 2) await new Promise((r) => setTimeout(r, 5));
    waiters.splice(0).forEach((w) => w());
    await new Promise((r) => setTimeout(r, 20));
    expect(sentFrames.find((f) => f.t === 'blob.chunk' && f.reqId === 'c1')).toMatchObject({ t: 'blob.chunk', reqId: 'c1', eof: false });
    expect(sentFrames.find((f) => f.t === 'blob.chunk' && f.reqId === 'c2')).toMatchObject({ t: 'blob.chunk', reqId: 'c2', eof: false });
    link.close(1000, 'done');

    // host.revoke() clears blob grants for that machine.
    host.revoke('box-m1', 'owner');
    expect(await host.handleBlobChunkGet(m1.machineId, { t: 'blob.chunk.get', reqId: 'rv1', ref: refA, offset: 0, length: 64 })).toMatchObject({
      t: 'blob.chunk',
      reqId: 'rv1',
      ref: refA,
      error: { code: 'forbidden' },
    });

    // Rehydration grants only 'queued' / 'sent' rows, never 'done' or 'abandoned'.
    const dbPath = join(tmp(), 'rehydrate-states.db');
    const db1 = new DatabaseSync(dbPath);
    const h1 = ExecutorHost.of(db1, { events: () => [], internalBlobs });
    h1.publicUrl = 'http://h';
    const mr = await enrolled(h1, 'box-rs', 'rehydrate-states-123456');
    const bidR = h1.pin('chat:rs', 'claude-a', h1.machine('box-rs')!).bid;
    h1.enqueue(bidR, 'startTurn', execCid.startTurn('t_q'), grantBody('t_q', refQueued), 't_q');
    h1.enqueue(bidR, 'startTurn', execCid.startTurn('t_d'), grantBody('t_d', refDone), 't_d');
    h1.enqueue(bidR, 'startTurn', execCid.startTurn('t_ab'), grantBody('t_ab', refAbandoned), 't_ab');
    db1.prepare("UPDATE module_executors_outbox SET state = 'done' WHERE turn_id = 't_d'").run();
    db1.prepare("UPDATE module_executors_outbox SET state = 'abandoned' WHERE turn_id = 't_ab'").run();
    db1.close();

    const db2 = new DatabaseSync(dbPath);
    const h2 = ExecutorHost.of(db2, { events: () => [], internalBlobs });
    expect(await h2.handleBlobChunkGet(mr.machineId, { t: 'blob.chunk.get', reqId: 'rq', ref: refQueued, offset: 0, length: 64 })).toMatchObject({
      t: 'blob.chunk',
      reqId: 'rq',
      ref: refQueued,
      eof: true,
    });
    expect(await h2.handleBlobChunkGet(mr.machineId, { t: 'blob.chunk.get', reqId: 'rd', ref: refDone, offset: 0, length: 64 })).toMatchObject({
      t: 'blob.chunk',
      reqId: 'rd',
      ref: refDone,
      error: { code: 'forbidden' },
    });
    expect(await h2.handleBlobChunkGet(mr.machineId, { t: 'blob.chunk.get', reqId: 'rab', ref: refAbandoned, offset: 0, length: 64 })).toMatchObject({
      t: 'blob.chunk',
      reqId: 'rab',
      ref: refAbandoned,
      error: { code: 'forbidden' },
    });
    db2.close();
  });

  it('pending: sentinel nativeId on session.bound is not persisted into host.setBinding / route.nativeId', async () => {
    const a = await machine();
    a.link.connect(hello());
    a.host.setBinding(a.bid, { esid: `e_${'e'.repeat(26)}`, nativeId: 'pending:launch-1' });
    expect(a.host.route(a.bid)?.nativeId).toBeUndefined();

    // RemoteSession stream receiving session.bound with pending: does not persist it on route.
    const kernel = { db: a.db, events: a.log.events } as never;
    const session = new RemoteSession(a.host, a.bid, a.m, KEY, 1, kernel, () => {});
    const it = session.events[Symbol.asyncIterator]();
    a.host.event(
      a.link,
      ev(a.bid, 1, {
        t: 'session.bound',
        nativeId: 'pending:launch-1',
        observe: { input: 'none', answers: 'none', interrupt: 'none', fidelity: 'transcript', origin: 'pane', starting: true },
      }),
    );
    const first = await it.next();
    expect((first.value as { body: { nativeId: string } }).body.nativeId).toBe('pending:launch-1');
    expect(a.host.route(a.bid)?.nativeId).toBeUndefined();

    // Once real nativeId arrives, it IS persisted.
    a.host.event(
      a.link,
      ev(a.bid, 2, {
        t: 'session.bound',
        nativeId: 'real-session-1',
        observe: { input: 'pane', answers: 'screen', interrupt: 'keys', fidelity: 'transcript', origin: 'pane' },
      }),
    );
    const second = await it.next();
    expect((second.value as { body: { nativeId: string } }).body.nativeId).toBe(`${a.machineId}/real-session-1`);
    expect(a.host.route(a.bid)?.nativeId).toBe('real-session-1');
    session.end();
  });

  it('RemoteHarness.open marks paneStart.state === pending as processLive() === false until a live session.bound with pane arrives #PL-9', async () => {
    const a = await machine();
    a.link.connect(hello({ exec: { impl: 'aio-exec', version: '0.2.0', features: [EXEC_FEATURES.pane] } }));
    const kernel = { db: a.db, events: a.log.events } as never;
    const harness = new RemoteHarness({
      name: '@box-a/claude',
      launch: { machine: 'box-a', target: 'claude-a' },
      placed: { cwdOf: () => '/work/proj', paneOf: () => ({ label: 'proj' }) },
      kernel,
      log: () => {},
    });
    const openP = harness.open({
      sessionKey: KEY,
      generation: 1,
      cwd: '/work/proj',
      run: { harness: '@box-a/claude', model: 'sonnet', profile: 'default' },
    });
    await Promise.resolve();
    const openCmd = a.link.frames('cmd').find((c) => c.op === 'open')!;
    const pendingEsid = `e_${'p'.repeat(26)}`;
    a.host.answer(a.link, {
      t: 'res',
      cid: openCmd.cid,
      ok: true,
      value: { hosting: 'pane', esid: pendingEsid, nativeId: 'nat-pending-1', paneStart: { state: 'pending' } },
    });
    const session = (await openP) as RemoteSession;
    expect(session.processLive()).toBe(false);

    const it = session.events[Symbol.asyncIterator]();
    a.host.event(a.link, {
      ...ev(openCmd.bid, 1, {
        t: 'session.bound',
        nativeId: 'nat-pending-1',
        observe: { input: 'pane', answers: 'screen', interrupt: 'keys', fidelity: 'transcript', origin: 'pane', pane: { mux: 'herdr', server: 'default', id: 'w1:p5' } },
      }),
      esid: pendingEsid,
      gen: 1,
    });
    const bound = await it.next();
    expect(bound.value).toMatchObject({ body: { t: 'session.bound', nativeId: `${a.machineId}/nat-pending-1` } });
    expect(session.processLive()).toBe(true);
    session.end();
    expect(session.processLive()).toBe(false);
  });

  it('offline/async pane open keeps processLive() === false until ExecutorHost.answer confirms started/rebound, and ignores stale/replayed/settled events #PL-9', async () => {
    const a = await machine(newHost(), 'box-a', 'chat:async-1');
    const priorEsid = `e_${'o'.repeat(26)}`;
    const newEsid = `e_${'n'.repeat(26)}`;
    // Seed a settled turn in the log so a replayed turn.started can be tested.
    a.log.append('chat:async-1', { ts: 1, turnId: 'turn-old', level: 'detail', audience: 'status', durability: 'durable', body: { t: 'turn.started', turnId: 'turn-old', inputIds: [], replyRoute: null } });
    a.log.append('chat:async-1', { ts: 2, turnId: 'turn-old', level: 'detail', audience: 'status', durability: 'durable', body: { t: 'turn.completed', turnId: 'turn-old', status: 'completed' } });
    a.log.append('chat:async-1', { ts: 3, turnId: 'turn-live', level: 'detail', audience: 'status', durability: 'durable', body: { t: 'turn.started', turnId: 'turn-live', inputIds: [], replyRoute: null } });

    const kernel = { db: a.db, events: a.log.events } as never;
    const harness = new RemoteHarness({
      name: '@box-a/claude',
      launch: { machine: 'box-a', target: 'claude-a' },
      placed: { cwdOf: () => '/work/proj', paneOf: () => ({ label: 'proj' }) },
      kernel,
      log: () => {},
    });
    // Machine is currently away when open() runs (e.g. reopenPaneSessions at startup before SYNC).
    const session = (await harness.open({
      sessionKey: 'chat:async-1',
      generation: 2,
      cwd: '/work/proj',
      run: { harness: '@box-a/claude', model: 'sonnet', profile: 'default' },
    })) as RemoteSession;
    expect(session.processLive()).toBe(false);

    a.link.connect(hello({ exec: { impl: 'aio-exec', version: '0.2.0', features: [EXEC_FEATURES.pane] } }));
    a.host.pump();
    await Promise.resolve();
    const openCmd = a.link.frames('cmd').find((c) => c.op === 'open')!;
    a.host.answer(a.link, {
      t: 'res',
      cid: openCmd.cid,
      ok: true,
      value: { mode: 'rebuilt', hosting: 'pane', esid: newEsid, paneStart: { state: 'pending' } },
    });
    expect(session.processLive()).toBe(false);

    const it = session.events[Symbol.asyncIterator]();
    // 1. Stale esid session.bound is fenced (dropped & acked): does NOT clear panePending or overwrite route.esid.
    a.host.event(a.link, {
      t: 'ev',
      bid: openCmd.bid,
      esid: priorEsid,
      gen: 2,
      x: 1,
      e: { ts: 10, level: 'detail', audience: 'status', durability: 'durable', body: { t: 'session.bound', nativeId: 'nat-1', observe: { input: 'pane', answers: 'screen', interrupt: 'keys', fidelity: 'transcript', origin: 'pane', pane: { mux: 'herdr', id: 'w1:p1' } } } },
    });

    // 2. Lower generation session.bound is fenced (dropped & acked): does NOT clear panePending.
    a.host.event(a.link, {
      t: 'ev',
      bid: openCmd.bid,
      esid: newEsid,
      gen: 1,
      x: 2,
      e: { ts: 11, level: 'detail', audience: 'status', durability: 'durable', body: { t: 'session.bound', nativeId: 'nat-1', observe: { input: 'pane', answers: 'screen', interrupt: 'keys', fidelity: 'transcript', origin: 'pane', pane: { mux: 'herdr', id: 'w1:p1' } } } },
    });

    // 3. Settled turn.started does NOT clear panePending (turn.started is dropped, turn.completed yields continuity).
    a.host.event(a.link, {
      t: 'ev',
      bid: openCmd.bid,
      esid: newEsid,
      gen: 2,
      x: 3,
      e: { ts: 12, turnId: 'turn-old', level: 'detail', audience: 'status', durability: 'durable', body: { t: 'turn.started', turnId: 'turn-old', inputIds: [], replyRoute: null } },
    });
    a.host.event(a.link, {
      t: 'ev',
      bid: openCmd.bid,
      esid: newEsid,
      gen: 2,
      x: 4,
      e: { ts: 12, turnId: 'turn-old', level: 'detail', audience: 'status', durability: 'durable', body: { t: 'turn.completed', turnId: 'turn-old', status: 'completed' } },
    });
    // Both stale session.bound frames (x=1, x=2) were skipped; first yielded event is x=4's continuity notice.
    const contEv = await it.next();
    expect(contEv.value).toMatchObject({ body: { t: 'notice', code: 'continuity' } });
    expect(a.host.route(openCmd.bid)!.esid).toBe(newEsid);
    expect(session.processLive()).toBe(false);

    // 4. Live host-dispatched turn.started (settled === undefined, even though filter drops duplicate turn.started) DOES clear panePending!
    a.host.event(a.link, {
      t: 'ev',
      bid: openCmd.bid,
      esid: newEsid,
      gen: 2,
      x: 5,
      e: { ts: 13, turnId: 'turn-live', level: 'detail', audience: 'status', durability: 'durable', body: { t: 'turn.started', turnId: 'turn-live', inputIds: [], replyRoute: null } },
    });
    a.host.event(a.link, {
      t: 'ev',
      bid: openCmd.bid,
      esid: newEsid,
      gen: 2,
      x: 6,
      e: { ts: 14, turnId: 'turn-live', level: 'primary', audience: 'answer', durability: 'durable', body: { t: 'text.snapshot', text: 'ok', final: true } },
    });
    const nextEv = await it.next();
    expect(nextEv.value).toMatchObject({ body: { t: 'text.snapshot', text: 'ok' } });
    expect(session.processLive()).toBe(true);
    session.end();

    // 5. Offline open followed by async rebound answer without pending state recovers processLive() immediately.
    const a2 = await machine(newHost(), 'box-a', 'chat:async-2');
    const h2 = new RemoteHarness({
      name: '@box-a/claude',
      launch: { machine: 'box-a', target: 'claude-a' },
      placed: { cwdOf: () => '/work/proj', paneOf: () => ({ label: 'proj' }) },
      kernel: { db: a2.db, events: a2.log.events } as never,
      log: () => {},
    });
    const s2 = (await h2.open({
      sessionKey: 'chat:async-2',
      generation: 1,
      cwd: '/work/proj',
      run: { harness: '@box-a/claude', model: 'sonnet', profile: 'default' },
    })) as RemoteSession;
    expect(s2.processLive()).toBe(false);
    a2.link.connect(hello({ exec: { impl: 'aio-exec', version: '0.2.0', features: [EXEC_FEATURES.pane] } }));
    a2.host.pump();
    await Promise.resolve();
    const openCmd2 = a2.link.frames('cmd').find((c) => c.op === 'open')!;
    a2.host.answer(a2.link, {
      t: 'res',
      cid: openCmd2.cid,
      ok: true,
      value: { mode: 'rebound', hosting: 'pane', esid: newEsid },
    });
    expect(s2.processLive()).toBe(true);
    s2.end();
  });

  it('reopens a Claude pane once for input submitted as its closed notice commits, before the next stream pull #PL-9 #RS-10', async () => {
    const { Hub, Lane, MemorySessionLog, defaultPolicy } = await import('@agents-io/session');
    const hub = new Hub(new MemorySessionLog());
    const log = new FakeLog();
    log.events = (key, from) => hub.log.read(key, from);
    const { host, db, link, bid } = await machine(newHost({ log }));
    const nativeId = '01000000-0000-7000-8000-00000000000a';
    const old = `e_${'e'.repeat(26)}`;
    const fresh = `e_${'f'.repeat(26)}`;
    const harness = new RemoteHarness({
      name: 'claude-a', launch: { machine: 'box-a', target: 'claude' },
      placed: { cwdOf: () => '/work', paneOf: () => ({ label: 'proj' }) },
      kernel: { db, events: (key, from) => log.events(key, from ?? 0) }, log: () => {},
    });
    let resume: string | undefined;
    const onHarnessClosed = vi.fn();
    const lane = new Lane({
      sessionKey: KEY, harness, hub, observable: true, consumeYieldBudgetMs: 0,
      policy: defaultPolicy({ owners: [], run: { harness: harness.id, model: 'sonnet', profile: 'default' } }),
      resumeFor: () => resume,
      onHarnessClosed,
    });
    link.connect(hello({ exec: { impl: 'aio-exec', version: '0.2.0', features: [EXEC_FEATURES.pane] } }));
    const send = link.send.bind(link);
    link.send = (cmd) => {
      send(cmd);
      if (cmd.t !== 'cmd' || cmd.op !== 'open') return;
      const first = cmd.gen === 1;
      queueMicrotask(() => host.answer(link, {
        t: 'res', cid: cmd.cid, ok: true,
        value: { hosting: 'pane', mode: first ? 'opened' : 'rebuilt', esid: first ? old : fresh, nativeId, paneStart: { state: first ? 'started' : 'pending' } },
      }));
    };
    await lane.prewarm();
    const bound = (id: string) => ({
      t: 'session.bound', nativeId,
      observe: { input: 'pane', answers: 'screen', interrupt: 'keys', fidelity: 'transcript', origin: 'pane', pane: { mux: 'herdr', server: 'default', id } },
    } as const);
    const message = 'closed herdr w1:p2 (asked by local:owner)';
    // A subscriber can send as soon as this row is visible, even while consume() yields before EOF.
    const submitted = new Promise((resolve) => {
      const off = hub.onEvent(({ body }) => {
        if (body.t === 'session.bound') resume = body.nativeId;
        if (body.t !== 'notice' || body.message !== message) return;
        off();
        resolve(lane.command({
          type: 'input', sessionKey: KEY, mode: 'queue',
          input: {
            inputId: 'in_resume', origin: { kind: 'human', principal: null, evidence: 'none', via: 'test', adapter: 'test' },
            content: [{ type: 'text', text: 'resume claude' }], replyRoute: null, channelContext: {},
          },
        }));
      });
    });
    host.event(link, ev(bid, 1, bound('w1:p2')));
    host.event(link, { ...ev(bid, 2, { t: 'notice', code: 'other', message }), closed: { reason: message } });
    expect(await submitted).toMatchObject({ ok: true, disposition: 'new_turn' });
    const start = link.frames('cmd').find((c) => c.op === 'startTurn')!;
    host.answer(link, { t: 'res', cid: start.cid, ok: true, value: { state: 'accepted' } });
    const { gen, turnId } = start;
    host.event(link, { ...ev(bid, 3, bound('w1:p3')), esid: fresh, gen });
    host.event(link, { ...ev(bid, 4, { t: 'input.consumed', turnId, inputIds: ['in_resume'] }, turnId), esid: fresh, gen });
    host.event(link, { ...ev(bid, 5, { t: 'turn.completed', turnId, status: 'completed' }, turnId), esid: fresh, gen });
    await lane.whenIdle();
    const events = hub.log.read(KEY, 0);
    expect(events.filter((e) => e.body.t === 'turn.completed')).toMatchObject([{ turnId, body: { status: 'completed' } }]);
    expect(events.filter((e) => e.body.t === 'input.rejected')).toEqual([]);
    expect(onHarnessClosed).toHaveBeenCalledTimes(1);
    expect(link.frames('cmd')).toMatchObject([
      { op: 'open', gen: 1 }, { op: 'open', gen: 2, resume: nativeId }, { op: 'startTurn', gen: 2, inputs: [{ inputId: 'in_resume' }] },
    ]);
    expect(host.route(bid)).toMatchObject({ esid: fresh, nativeId });
    expect(lane.harnessOpen()).toBe(true);
    await lane.close();
  });

  it('fences stale session.bound, session.closing, and closed events from an older generation or superseded esid without touching current placement or ending the live session #RS-10', async () => {
    const a = await machine(newHost(), 'box-a', 'chat:fence-1');
    const oldEsid = `e_${'1'.repeat(26)}`;
    const curEsid = `e_${'2'.repeat(26)}`;
    const harness = new RemoteHarness({
      name: '@box-a/claude',
      launch: { machine: 'box-a', target: 'claude-a' },
      placed: { cwdOf: () => '/work/proj', paneOf: () => ({ label: 'proj' }) },
      kernel: { db: a.db, events: a.log.events } as never,
      log: () => {},
    });
    a.link.connect(hello({ exec: { impl: 'aio-exec', version: '0.2.0', features: [EXEC_FEATURES.pane] } }));

    // Open generation 2 following a hand-opened terminal under `curEsid`.
    const openP = harness.open({
      sessionKey: 'chat:fence-1',
      generation: 2,
      cwd: '/work/proj',
      run: { harness: '@box-a/claude', model: 'sonnet', profile: 'default' },
    });
    await Promise.resolve();
    const openCmd = a.link.frames('cmd').find((c) => c.op === 'open')!;
    a.host.setBinding(openCmd.bid, { esid: oldEsid, nativeId: 'nat-1' });
    a.host.answer(a.link, {
      t: 'res',
      cid: openCmd.cid,
      ok: true,
      value: { mode: 'rebound', hosting: 'pane', esid: curEsid, nativeId: 'nat-1', paneStart: { state: 'started' } },
    });
    const session = (await openP) as RemoteSession;
    expect(session.processLive()).toBe(true);
    const it = session.events[Symbol.asyncIterator]();

    // Current session.bound for hand pane `w2:p9` (gen=2, curEsid) passes through.
    a.host.event(a.link, {
      t: 'ev',
      bid: openCmd.bid,
      esid: curEsid,
      gen: 2,
      x: 1,
      e: { ts: 100, level: 'primary', audience: 'status', durability: 'durable', body: { t: 'session.bound', nativeId: 'nat-1', observe: { input: 'pane', answers: 'screen', interrupt: 'keys', fidelity: 'transcript', where: 'herdr w2:p9', pane: { mux: 'herdr', server: 'default', id: 'w2:p9' } } } },
    });
    const first = await it.next();
    expect(first.done).toBe(false);
    expect(first.value).toMatchObject({ body: { t: 'session.bound', observe: { pane: { id: 'w2:p9' } } } });

    // Stale events for old closed tab `w1:p1`:
    // (a) superseded esid at gen=2: session.bound, session.closing, and ev.closed notice
    a.host.event(a.link, {
      t: 'ev',
      bid: openCmd.bid,
      esid: oldEsid,
      gen: 2,
      x: 2,
      e: { ts: 101, level: 'primary', audience: 'status', durability: 'durable', body: { t: 'session.bound', nativeId: 'nat-old', observe: { input: 'pane', answers: 'screen', interrupt: 'keys', fidelity: 'transcript', origin: 'pane', where: 'herdr w1:p1', pane: { mux: 'herdr', server: 'default', id: 'w1:p1' } } } },
    });
    a.host.event(a.link, {
      t: 'ev',
      bid: openCmd.bid,
      esid: oldEsid,
      gen: 2,
      x: 3,
      e: { ts: 102, level: 'detail', audience: 'status', durability: 'durable', body: { t: 'session.closing', why: 'idle', transcript: { instance: 'claude-a', nativeId: 'nat-1' }, pane: { mux: 'herdr', server: 'default', id: 'w1:p1' } } } as never,
    });
    a.host.event(a.link, {
      t: 'ev',
      bid: openCmd.bid,
      esid: oldEsid,
      gen: 2,
      x: 4,
      e: { ts: 103, level: 'primary', audience: 'status', durability: 'durable', body: { t: 'notice', code: 'other', message: 'closed herdr w1:p1 (asked by idle)' } },
      closed: { reason: 'closed herdr w1:p1 (asked by idle)' },
    });
    // (b) older generation (gen=1) even carrying curEsid: ev.closed must not tear down gen=2.
    a.host.event(a.link, {
      t: 'ev',
      bid: openCmd.bid,
      esid: curEsid,
      gen: 1,
      x: 5,
      e: { ts: 104, level: 'primary', audience: 'status', durability: 'durable', body: { t: 'notice', code: 'other', message: 'closed herdr w1:p1 (asked by idle)' } },
      closed: { reason: 'closed herdr w1:p1 (asked by idle)' },
    });
    // (c) current (gen=2, curEsid) live event proves all four stale events were dropped without ending the session.
    a.host.event(a.link, {
      t: 'ev',
      bid: openCmd.bid,
      esid: curEsid,
      gen: 2,
      x: 6,
      e: { ts: 105, level: 'primary', audience: 'status', durability: 'durable', body: { t: 'notice', code: 'other', message: 'still alive on w2:p9' } },
    });

    const alive = await it.next();
    expect(alive.done).toBe(false);
    expect(alive.value).toMatchObject({ body: { t: 'notice', message: 'still alive on w2:p9' } });
    expect(session.processLive()).toBe(true);
    expect(a.host.route(openCmd.bid)!.esid).toBe(curEsid);
    expect(a.host.route(openCmd.bid)!.nativeId).toBe('nat-1');

    // Finally, a fresh non-superseded esid transitioning in-place at the current generation (e.g. executor
    // restart switching to a new hand terminal) advances the binding, fences curEsid, and its ev.closed ends the session.
    const nextEsid = `e_${'3'.repeat(26)}`;
    a.host.event(a.link, {
      t: 'ev',
      bid: openCmd.bid,
      esid: nextEsid,
      gen: 2,
      x: 7,
      e: { ts: 106, level: 'primary', audience: 'status', durability: 'durable', body: { t: 'session.bound', nativeId: 'nat-1', observe: { input: 'pane', answers: 'screen', interrupt: 'keys', fidelity: 'transcript', where: 'herdr w3:p4', pane: { mux: 'herdr', server: 'default', id: 'w3:p4' } } } },
    });
    const transitioned = await it.next();
    expect(transitioned.done).toBe(false);
    expect(transitioned.value).toMatchObject({ body: { t: 'session.bound', observe: { pane: { id: 'w3:p4' } } } });
    expect(a.host.route(openCmd.bid)!.esid).toBe(nextEsid);

    // Now curEsid is superseded too: a late ev.closed from curEsid is fenced.
    a.host.event(a.link, {
      t: 'ev',
      bid: openCmd.bid,
      esid: curEsid,
      gen: 2,
      x: 8,
      e: { ts: 107, level: 'primary', audience: 'status', durability: 'durable', body: { t: 'notice', code: 'other', message: 'the agent in herdr w2:p9 exited' } },
      closed: { reason: 'the agent in herdr w2:p9 exited' },
    });
    // And a genuine close on the current (gen=2, nextEsid) DOES deliver and end the session.
    a.host.event(a.link, {
      t: 'ev',
      bid: openCmd.bid,
      esid: nextEsid,
      gen: 2,
      x: 9,
      e: { ts: 108, level: 'primary', audience: 'status', durability: 'durable', body: { t: 'notice', code: 'other', message: 'the agent in herdr w3:p4 exited' } },
      closed: { reason: 'the agent in herdr w3:p4 exited' },
    });
    const exited = await it.next();
    expect(exited.done).toBe(false);
    expect(exited.value).toMatchObject({ body: { t: 'notice', message: 'the agent in herdr w3:p4 exited' } });
    const ended = await it.next();
    expect(ended.done).toBe(true);
    expect(session.processLive()).toBe(false);
  });

  it('a session in a tab agents-io opened whose terminal switched conversation (/clear, /resume) ends as a followed terminal does: session_ended saying the new conversation is followed as a session of its own, never a claim that it exited (decision 68) #PL-9', async () => {
    const a = await machine(newHost(), 'box-a', 'chat:switch-1');
    const esid = `e_${'4'.repeat(26)}`;
    const oldId = '01000000-0000-7000-8000-00000000000a';
    const newId = '01000000-0000-7000-8000-00000000000b';
    const harness = new RemoteHarness({
      name: '@box-a/claude',
      launch: { machine: 'box-a', target: 'claude-a' },
      placed: { cwdOf: () => '/work/proj', paneOf: () => ({ label: 'proj' }) },
      kernel: { db: a.db, events: a.log.events } as never,
      log: () => {},
    });
    a.link.connect(hello({ exec: { impl: 'aio-exec', version: '0.2.0', features: [EXEC_FEATURES.pane] } }));
    const openP = harness.open({ sessionKey: 'chat:switch-1', generation: 1, cwd: '/work/proj', run: { harness: '@box-a/claude', model: 'sonnet', profile: 'default' } });
    await Promise.resolve();
    const openCmd = a.link.frames('cmd').find((c) => c.op === 'open')!;
    a.host.answer(a.link, { t: 'res', cid: openCmd.cid, ok: true, value: { mode: 'opened', hosting: 'pane', esid, nativeId: oldId, paneStart: { state: 'started' } } });
    const session = (await openP) as RemoteSession;
    const it = session.events[Symbol.asyncIterator]();
    a.host.event(a.link, { t: 'ev', bid: openCmd.bid, esid, gen: 1, x: 1, e: { ts: 100, level: 'primary', audience: 'status', durability: 'durable', body: { t: 'session.bound', nativeId: oldId, observe: { input: 'pane', answers: 'screen', interrupt: 'keys', fidelity: 'transcript', origin: 'pane', where: 'herdr w1:p2', pane: { mux: 'herdr', server: 'default', id: 'w1:p2' } } } } });
    expect((await it.next()).value).toMatchObject({ body: { t: 'session.bound' } });
    // The executor's close: the end notice is its reason (as an observed terminal's is).
    const message = `switched to conversation ${newId}: this session ended and its history is kept`;
    a.host.event(a.link, { t: 'ev', bid: openCmd.bid, esid, gen: 1, x: 2, e: { ts: 101, level: 'primary', audience: 'status', durability: 'durable', body: { t: 'notice', code: 'other', message } }, closed: { reason: message } });
    const notice = await it.next();
    expect(notice.done).toBe(false);
    expect(notice.value).toMatchObject({
      body: { t: 'notice', code: 'session_ended', message: "the terminal on box-a started a new conversation; this session ended and its history is kept. The pane's new conversation is followed as a session of its own" },
    });
    expect((await it.next()).done).toBe(true);
    expect(session.processLive()).toBe(false);
  });

  it('advances appliedX and acks non-logged session.state idle events and ackDropped(src) events without stalling #HX-7', async () => {
    const a = await machine();
    a.host.publicUrl = 'http://127.0.0.1:1';
    a.link.connect(hello());

    const harness = new RemoteHarness({
      name: 'claude-a',
      launch: { machine: 'box-a', target: 'claude' },
      kernel: { db: a.db, events: (k: string, from: number) => a.log.events(k, from), moduleOn: () => true } as never,
      log: () => {},
    });
    const openP = harness.open({ sessionKey: KEY, generation: 1, run: { harness: 'claude-a', model: 'm', profile: 'default' } });
    await Promise.resolve();
    const openCmd = a.link.frames('cmd').find((c) => c.op === 'open')!;
    const esid = `e_${'5'.repeat(26)}`;
    a.host.answer(a.link, { t: 'res', cid: openCmd.cid, ok: true, value: { mode: 'opened', esid } });
    const session = (await openP) as RemoteSession;
    const it = session.events[Symbol.asyncIterator]();

    // Emit three consecutive session.state: idle events (never logged by Lane).
    for (const x of [1, 2, 3]) {
      a.host.event(a.link, ev(a.bid, x, { t: 'session.state', state: 'idle' }));
    }
    expect((await it.next()).value).toMatchObject({ body: { t: 'session.state', state: 'idle' } });
    expect((await it.next()).value).toMatchObject({ body: { t: 'session.state', state: 'idle' } });
    expect((await it.next()).value).toMatchObject({ body: { t: 'session.state', state: 'idle' } });
    // Emit an event yielded with `src` that Lane cleanly absorbs without writing to the log, acknowledged via ackDropped(src).
    a.host.event(a.link, ev(a.bid, 4, { t: 'notice', code: 'other', message: 'absorbed-by-lane' }));
    const absorbed = await it.next();
    expect(absorbed.value?.src).toBe(execSrc(JID, a.bid, 4));
    session.ackDropped(absorbed.value!.src!);

    const waiting = it.next();
    await Promise.resolve();
    a.host.flush();
    expect(a.link.frames('ack').at(-1)).toEqual({ t: 'ack', a: { [a.bid]: 4 } });
    expect(a.host.route(a.bid)!.appliedX).toBe(4);

    await harness.detach();
    await waiting;
  });

  it('drops and acks unattached archived bindings and closes them on sync without disturbing live attached sessions #HX-7', async () => {
    const a = await machine();
    a.db.exec('CREATE TABLE session_index (session_key TEXT PRIMARY KEY, archived_at INTEGER)');
    a.db.prepare('INSERT INTO session_index (session_key, archived_at) VALUES (?, ?)').run(KEY, Date.now());
    a.link.connect(hello());

    // Unattached archived binding: incoming events drop and ack immediately.
    a.host.event(a.link, ev(a.bid, 1, { t: 'notice', code: 'other', message: 'stale-1' }));
    a.host.event(a.link, ev(a.bid, 2, { t: 'notice', code: 'other', message: 'stale-2' }));
    a.host.flush();
    expect(a.host.route(a.bid)!.queue).toHaveLength(0);
    expect(a.host.route(a.bid)!.appliedX).toBe(2);
    expect(a.link.frames('ack').at(-1)).toEqual({ t: 'ack', a: { [a.bid]: 2 } });

    // Reconnect sync closes the unattached archived binding so the executor can prune it.
    a.link.close(1006, 'dropped');
    const l2 = new FakeLink(a.host, a.machineId);
    const resume = l2.connect(hello({ syncN: 1, bindings: [{ bid: a.bid, esid: `e_${'6'.repeat(26)}`, gen: 1, lastX: 5, ackX: 2, he: 1, floorN: 0, maxN: 0, turns: [] }] }));
    expect(resume?.bindings[a.bid]).toBe('close');

    // Unarchived binding stays kept.
    a.db.prepare('UPDATE session_index SET archived_at = NULL WHERE session_key = ?').run(KEY);
    l2.close(1006, 'dropped');
    const l3 = new FakeLink(a.host, a.machineId);
    const resume2 = l3.connect(hello({ syncN: 2, bindings: [{ bid: a.bid, esid: `e_${'6'.repeat(26)}`, gen: 1, lastX: 5, ackX: 2, he: 1, floorN: 0, maxN: 0, turns: [] }] }));
    expect(resume2?.bindings[a.bid]).toBe('keep');
  });

  it('drops and acks queued and trailing events when open fails (e.g. input_unavailable) so exited bindings never pin send-window slots #HX-7', async () => {
    const a = await machine();
    a.host.publicUrl = 'http://127.0.0.1:1';
    a.link.connect(hello());

    const harness = new RemoteHarness({
      name: 'claude-a',
      launch: { machine: 'box-a', target: 'claude' },
      kernel: { db: a.db, events: (k: string, from: number) => a.log.events(k, from), moduleOn: () => true } as never,
      log: () => {},
    });
    const openP = harness.open({ sessionKey: KEY, generation: 1, run: { harness: 'claude-a', model: 'm', profile: 'default' } });
    await Promise.resolve();
    const openCmd = a.link.frames('cmd').find((c) => c.op === 'open')!;

    // Event emitted right before open fails (e.g. observeExitedNow notice) queues while open is pending.
    a.host.event(a.link, ev(a.bid, 1, { t: 'notice', code: 'other', message: 'the terminal agent exited; it cannot start again here yet' }));
    expect(a.host.route(a.bid)!.queue).toHaveLength(1);

    a.host.answer(a.link, { t: 'res', cid: openCmd.cid, ok: false, error: { code: 'input_unavailable', message: 'cannot restart', retryable: false } });
    await expect(openP).rejects.toThrow(/cannot restart/);

    // Trailing event arriving after open failed and session detached also drops and acks cleanly.
    a.host.event(a.link, ev(a.bid, 2, { t: 'notice', code: 'other', message: 'trailing notice' }));
    a.host.flush();
    expect(a.host.route(a.bid)!.queue).toHaveLength(0);
    expect(a.host.route(a.bid)!.appliedX).toBe(2);
    expect(a.link.frames('ack').at(-1)).toEqual({ t: 'ack', a: { [a.bid]: 2 } });
  });
});

describe('the release the host is handing over to, staged ahead (EU-7)', () => {
  const status = (o: Partial<HostSlotsStatus> = {}): HostSlotsStatus => ({
    keeperVersion: '0.1.0',
    keeperProtocol: 1,
    keeperPid: 1,
    keeperRestartNeeded: false,
    state: 'prewarming',
    op: 'update',
    activeSlot: 'a',
    currentSymlink: 'a',
    dbMinReaderVersion: 1,
    slots: {
      a: { version: '0.1.0', schemaVersion: 1, minReaderVersion: 1, stagedAt: 1 },
      b: { version: '0.2.0', schemaVersion: 1, minReaderVersion: 1, stagedAt: 2 },
    },
    failed: [],
    ...o,
  });

  it('is read from the keeper status: an update past staging whose spare slot holds a newer release, beside this one', () => {
    expect(nextReleaseOf(status(), '/srv/aio/slots/a')).toEqual({ releaseRoot: '/srv/aio/slots/b', version: '0.2.0' });
    expect(nextReleaseOf(status({ state: 'handing_over' }), '/srv/aio/slots/a')?.version).toBe('0.2.0');
    expect(nextReleaseOf(status({ state: 'steady' }), '/srv/aio/slots/a')).toBeUndefined();
    expect(nextReleaseOf(status({ op: 'reload' }), '/srv/aio/slots/a')).toBeUndefined();
    expect(nextReleaseOf(status({ op: undefined }), '/srv/aio/slots/a')).toBeUndefined();
    expect(nextReleaseOf(status({ failed: [{ version: '0.2.0', at: 1, stage: 'check', reason: 'x' }] }), '/srv/aio/slots/a')).toBeUndefined();
    // After a rollback the spare holds the older release: nothing to stage.
    expect(nextReleaseOf(status({ activeSlot: 'b' }), '/srv/aio/slots/b')).toBeUndefined();
    // Not running from a slot (a dev checkout): no sibling to read.
    expect(nextReleaseOf(status(), '/home/me/agents-io')).toBeUndefined();
    expect(nextReleaseOf(undefined, '/srv/aio/slots/a')).toBeUndefined();
  });

  it('offers its prebuilt bundle to the live executors that stage ahead, now and when one comes live, and serves its chunks beside its own', async () => {
    const h = newHost();
    const dir = tmp();
    const own = join(dir, 'own.tar.gz');
    writeFileSync(own, 'the running release bundle');
    const nextRoot = join(dir, 'slots', 'b');
    mkdirSync(join(nextRoot, 'executor-bundle'), { recursive: true });
    const nextBytes = Buffer.from('the next release bundle');
    writeFileSync(join(nextRoot, 'executor-bundle', 'aio-exec-portable.tar.gz'), nextBytes);
    const nextSha = createHash('sha256').update(nextBytes).digest('hex');
    h.host.configureUpdate({ version: '0.1.0', explicitBundle: own });

    const live = async (name: string, nonce: string, features: string[]) => {
      const { machineId } = await enrolled(h.host, name, nonce);
      const link = new FakeLink(h.host, machineId);
      Object.assign(link, { features });
      link.connect(hello());
      h.host.becameLive(link);
      return link;
    };
    const stages = await live('box-a', 'a'.repeat(22), [EXEC_FEATURES.update, EXEC_FEATURES.updatePrestage]);
    const older = await live('box-b', 'b'.repeat(22), [EXEC_FEATURES.update]);
    expect(stages.frames('update.prestage')).toEqual([]);

    h.host.setNextRelease({ releaseRoot: nextRoot, version: '0.2.0' });
    expect(stages.frames('update.prestage')).toEqual([
      { t: 'update.prestage', release: { version: '0.2.0', format: 'portable-js', sha256: nextSha, size: nextBytes.length, policy: 'offered' } },
    ]);
    expect(older.frames('update.prestage')).toEqual([]);
    // Told once per release, not on every keeper status.
    h.host.setNextRelease({ releaseRoot: nextRoot, version: '0.2.0' });
    expect(stages.frames('update.prestage').length).toBe(1);
    // One that comes live meanwhile is told too.
    const late = await live('box-c', 'c'.repeat(22), [EXEC_FEATURES.update, EXEC_FEATURES.updatePrestage]);
    expect(late.frames('update.prestage').map((f) => f.release.sha256)).toEqual([nextSha]);

    const chunk = (sha256: string) =>
      h.host.serveUpdateChunk({ t: 'update.chunk.get', id: 'c1', sha256, offset: 0, length: 1024 }, async () => true);
    expect(await chunk(nextSha)).toMatchObject({ ok: true, base64: nextBytes.toString('base64'), eof: true });
    const ownSha = createHash('sha256').update('the running release bundle').digest('hex');
    expect(await chunk(ownSha)).toMatchObject({ ok: true, eof: true });

    // The hand-over is over (or failed): the next release's chunks are no longer served.
    h.host.setNextRelease(undefined);
    expect(await chunk(nextSha)).toMatchObject({ ok: false, error: { code: 'bundle_changed' } });
  });
});
