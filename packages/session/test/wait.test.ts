import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Body, Wait } from '@agents-io/protocol';
import { Hub, SqliteSessionLog, WaitDispatcher, WaitRegistry, type ChildEnd } from '../src/index.js';
import { draft } from './helpers.js';

/*
 * Waits (docs/design/waited-on, increment 1): a person waiter's feed, derived from the child's
 * committed log by cursor; durable across restarts, never told twice.
 */

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function world(o: { path?: string; ended?: (k: string) => ChildEnd | undefined; now?: () => number; keepDoneMs?: number } = {}) {
  const log = new SqliteSessionLog(o.path ? { path: o.path } : {});
  const hub = new Hub(log);
  const registry = new WaitRegistry({ db: log.db, ...(o.now ? { now: o.now } : {}) });
  const waits = new WaitDispatcher({
    registry,
    log,
    onEvent: (fn) => hub.onEvent(fn),
    agentOf: (k) => (k.startsWith('run:') ? 'dev' : 'main'),
    ...(o.ended ? { ended: o.ended } : {}),
    ...(o.now ? { now: o.now } : {}),
    ...(o.keepDoneMs !== undefined ? { keepDoneMs: o.keepDoneMs } : {}),
  });
  const add = (b: Body, extra: Parameters<typeof draft>[1] = {}, key = 's') => hub.append(key, draft(b, extra));
  const turn = (id: string, text: string, key = 's', inputIds: string[] = [], status: 'completed' | 'failed' = 'completed') => {
    add({ t: 'turn.started', turnId: id, inputIds, replyRoute: null }, { turnId: id }, key);
    add({ t: 'text.snapshot', text, final: true }, { turnId: id, audience: 'answer' }, key);
    add({ t: 'turn.completed', turnId: id, status }, { turnId: id }, key);
  };
  const person = (id: string, w: Partial<Omit<Wait, 'child'>> & { child: string }) =>
    waits.register({ id, child: { sessionKey: w.child }, waiter: { person: 'me' }, events: w.events ?? ['needs_you', 'turn', 'finished'], until: w.until ?? 'turn', answerBy: 'person', madeBy: 'cli' });
  const feed = (q: Parameters<WaitRegistry['notices']>[1] = { all: true }) => registry.notices('me', q);
  return { log, hub, registry, waits, add, turn, person, feed };
}

const settle = () => new Promise((r) => setImmediate(r));

describe('wait dispatcher: events from the committed log', () => {
  it('until "turn": the next turn of a session is one notice with its answer, then the wait is done; a repeated turn.completed is not a second #WN-2', async () => {
    const w = world();
    w.waits.start();
    w.turn('t0', 'before the wait');
    expect(w.person('wt_a', { child: 's' }).ok).toBe(true);
    w.waits.kick('wt_a');
    expect(w.feed()).toEqual([]);
    w.turn('t1', 'Done: the test now waits for the server.');
    await settle();
    expect(w.feed()).toEqual([
      expect.objectContaining({ wait: 'wt_a', eventId: 'turn:s:t1', event: 'turn', child: 's', final: true, read: false, block: { event: 'turn.completed', wait: 'wt_a', child: { sessionKey: 's', agent: 'main' }, turnId: 't1', status: 'completed', lastText: 'Done: the test now waits for the server.' } }),
    ]);
    expect(w.registry.get('wt_a')).toMatchObject({ state: 'done', endedAt: expect.any(Number) });
    // Done: later turns, and the same turn.completed again, tell nothing.
    w.add({ t: 'turn.completed', turnId: 't1', status: 'completed' }, { turnId: 't1' });
    w.turn('t2', 'later');
    await settle();
    expect(w.feed()).toHaveLength(1);
  });

  it('a run child yields no `turn`: its session_ended notice is one `finished` with its status, exit code and last text #WN-2', async () => {
    const w = world({ ended: () => ({ status: 'failed', exitCode: 1, error: { code: 'boom' } }) });
    w.waits.start();
    w.person('wt_run_r1', { child: 'run:r1', until: 'end' });
    w.turn('turn_run', `${'x'.repeat(1200)}tail`, 'run:r1', ['in_run'], 'failed');
    await settle();
    expect(w.feed()).toEqual([]);
    w.add({ t: 'notice', code: 'session_ended', message: 'run r1 failed' }, {}, 'run:r1');
    await settle();
    const [n] = w.feed();
    expect(n).toMatchObject({ event: 'finished', final: true, eventId: expect.stringMatching(/^ended:run:r1:\d+$/), block: { event: 'agent.finished', status: 'failed', exitCode: 1, error: { code: 'boom' }, child: { sessionKey: 'run:r1', agent: 'dev' } } });
    expect(n!.block.lastText).toHaveLength(1000);
    expect(n!.block.lastText!.endsWith('tail')).toBe(true);
    expect(w.registry.get('wt_run_r1')!.state).toBe('done');
  });

  it('a run waited on after it ended is told how it ended (its log is read from the start) #WN-2', () => {
    const w = world({ ended: () => ({ status: 'completed', exitCode: 0 }) });
    w.turn('turn_run', 'all good', 'run:r2', ['in']);
    w.add({ t: 'notice', code: 'session_ended', message: 'run r2 completed' }, {}, 'run:r2');
    w.waits.start();
    w.person('wt_late', { child: 'run:r2', until: 'end' });
    w.waits.kick('wt_late');
    expect(w.feed()).toEqual([expect.objectContaining({ event: 'finished', block: expect.objectContaining({ status: 'completed', exitCode: 0, lastText: 'all good' }) })]);
  });

  it('until {inputId}: only the turn that takes that input; an input rejected before any turn is a failed `turn`, and the wait is done #WN-2', async () => {
    const w = world();
    w.waits.start();
    w.person('wt_in', { child: 's', until: { inputId: 'in_mine' } });
    w.turn('t_other', 'someone else', 's', ['in_other']);
    w.turn('t_mine', 'my answer', 's', ['in_mine']);
    await settle();
    expect(w.feed().map((n) => [n.eventId, n.block.lastText])).toEqual([['turn:s:t_mine', 'my answer']]);

    w.person('wt_rej', { child: 's', until: { inputId: 'in_bad' } });
    w.add({ t: 'input.rejected', inputIds: ['in_bad'], reason: 'start_failed: no harness' });
    await settle();
    expect(w.feed({ wait: 'wt_rej', all: true })).toEqual([
      expect.objectContaining({ event: 'turn', final: true, eventId: 'rejected:s:in_bad', block: expect.objectContaining({ status: 'failed', error: { code: 'rejected', message: 'start_failed: no harness' } }) }),
    ]);
    expect(w.registry.get('wt_rej')!.state).toBe('done');
  });

  it('events the wait does not ask for move the cursor without a row; the event that ends it is always told #WN-2', async () => {
    const w = world({ ended: () => ({ status: 'completed', exitCode: 0 }) });
    w.waits.start();
    w.person('wt_end', { child: 's', until: 'end', events: ['finished'] });
    w.turn('t1', 'one');
    w.turn('t2', 'two');
    await settle();
    expect(w.feed()).toEqual([]);
    expect(w.registry.get('wt_end')!.cursor).toBe(w.log.head('s'));
    w.add({ t: 'notice', code: 'session_ended', message: 'ended' });
    await settle();
    expect(w.feed().map((n) => n.event)).toEqual(['finished']);
  });
});

describe('wait dispatcher: durable', () => {
  const file = () => {
    const d = mkdtempSync(join(tmpdir(), 'aio-wait-'));
    dirs.push(d);
    return join(d, 'log.sqlite');
  };

  it('what is committed while no dispatcher runs is told at the next start, once; a restart tells nothing twice #WN-2', async () => {
    const path = file();
    const a = world({ path });
    a.waits.start();
    a.person('wt_r', { child: 's', until: 'end' });
    a.turn('t1', 'first');
    await settle();
    expect(a.feed().map((n) => n.eventId)).toEqual(['turn:s:t1']);
    a.waits.stop();
    // The daemon is gone; the log goes on (a turn settled at the next start, say).
    a.turn('t2', 'while stopped');
    a.log.close();

    const b = world({ path });
    b.waits.start();
    expect(b.feed().map((n) => n.eventId)).toEqual(['turn:s:t1', 'turn:s:t2']);
    b.waits.stop();
    b.log.close();

    const c = world({ path });
    c.waits.start();
    c.turn('t3', 'after');
    await settle();
    expect(c.feed().map((n) => n.eventId)).toEqual(['turn:s:t1', 'turn:s:t2', 'turn:s:t3']);
    c.log.close();
  });

  it('a cursor that went back (a crash before it was written) tells nothing twice: the claim holds #WN-2', () => {
    const w = world();
    w.waits.start();
    w.person('wt_c', { child: 's', until: 'end' });
    w.turn('t1', 'one');
    w.waits.pumpChild('s');
    const wait = w.registry.get('wt_c')!;
    w.registry.update({ ...wait, cursor: 0 });
    w.waits.pumpChild('s');
    expect(w.feed()).toHaveLength(1);
  });

  it('deliver is one transaction: when a statement in it fails, there is no row, no claim and the cursor did not move #WN-2', () => {
    const w = world();
    w.person('wt_tx', { child: 's', until: 'end' });
    const wait = w.registry.get('wt_tx')!;
    const d = { eventId: 'turn:s:t1', event: 'turn' as const, block: { event: 'turn.completed' as const, wait: 'wt_tx', child: { sessionKey: 's' }, status: 'completed' }, final: false, tell: true };
    // The wait's record is the last statement in the savepoint; a value JSON cannot hold makes it throw.
    expect(() => w.registry.deliver({ ...wait, poison: 1n } as unknown as Wait, d, 7)).toThrow();
    expect(w.feed()).toEqual([]);
    expect(w.registry.get('wt_tx')!.cursor).toBe(wait.cursor);
    expect(new WaitRegistry({ db: w.registry.db }).get('wt_tx')!.cursor).toBe(wait.cursor);
    // No claim was left behind: the same event is told once now.
    expect(w.registry.deliver(wait, d, 7)).toBeTypeOf('number');
    expect(w.feed().map((n) => n.eventId)).toEqual(['turn:s:t1']);
  });

  it('notices: unread until acked (per wait or up to a seq); a long poll returns when a row comes #WN-2', async () => {
    const w = world();
    w.waits.start();
    w.person('wt_p', { child: 's', until: 'end' });
    const polled = w.waits.notices('me', { wait: 'wt_p' }, 2000);
    w.turn('t1', 'one');
    expect((await polled).map((n) => n.eventId)).toEqual(['turn:s:t1']);
    w.turn('t2', 'two');
    await settle();
    expect(w.registry.unread('me')).toBe(2);
    expect(w.registry.ack('me', { upTo: w.feed()[0]!.seq })).toBe(1);
    expect(w.feed({}).map((n) => n.eventId)).toEqual(['turn:s:t2']);
    expect(w.registry.ack('me', { wait: 'wt_p' })).toBe(1);
    expect(w.registry.unread('me')).toBe(0);
    expect(w.feed({ all: true }).every((n) => n.read)).toBe(true);
    // Nobody else's feed.
    expect(w.registry.notices('someone-else', { all: true })).toEqual([]);
  });
});

describe('wait dispatcher: stop, resume, limits, pruning', () => {
  it('a stopped wait tells nothing; resumed, it tells what happened meanwhile from its cursor; a done one cannot be resumed #WN-8', async () => {
    const w = world();
    w.waits.start();
    w.person('wt_s', { child: 's', until: 'end' });
    w.waits.stopWait('wt_s');
    w.turn('t1', 'while stopped');
    await settle();
    expect(w.feed()).toEqual([]);
    expect(w.waits.resume('wt_s')).toMatchObject({ ok: true, wait: { state: 'active' } });
    expect(w.feed().map((n) => n.eventId)).toEqual(['turn:s:t1']);
    w.person('wt_d', { child: 's' });
    w.turn('t2', 'done');
    await settle();
    expect(w.waits.resume('wt_d')).toMatchObject({ ok: false, code: 'bad_state' });
    expect(w.waits.resume('nope')).toMatchObject({ ok: false, code: 'not_found' });
  });

  it('at most maxChildren active waits per waiter; the same id again is the same wait #WN-1', () => {
    const log = new SqliteSessionLog();
    const hub = new Hub(log);
    const waits = new WaitDispatcher({ registry: new WaitRegistry({ db: log.db }), log, onEvent: (fn) => hub.onEvent(fn), maxChildren: 1 });
    const reg = (id: string, child: string) => waits.register({ id, child: { sessionKey: child }, waiter: { person: 'me' }, events: ['turn'], until: 'turn', answerBy: 'person', madeBy: 'cli' });
    expect(reg('wt_1', 'a')).toMatchObject({ ok: true, created: true });
    expect(reg('wt_1', 'b')).toMatchObject({ ok: true, created: false, wait: { child: { sessionKey: 'a' } } });
    expect(reg('wt_2', 'b')).toMatchObject({ ok: false, code: 'limit' });
    expect(waits.register({ id: 'wt_3', child: { sessionKey: 'b' }, waiter: { person: 'you' }, events: ['turn'], until: 'turn', answerBy: 'person', madeBy: 'cli' }).ok).toBe(true);
  });

  it('done waits and their read rows are pruned after keepDoneMs; nothing is kept for longer (no memory) #WN-2', async () => {
    let now = 1_000_000;
    const w = world({ now: () => now, keepDoneMs: 1000 });
    w.waits.start();
    w.person('wt_old', { child: 's' });
    w.turn('t1', 'one');
    await settle();
    w.registry.ack('me');
    now += 5000;
    w.waits.stop();
    w.waits.start();
    expect(w.registry.get('wt_old')).toBeUndefined();
    expect(w.feed()).toEqual([]);
  });

  it('an unread row is never pruned, nor its done wait: someone away longer than keepDoneMs still reads how it went #WN-2', async () => {
    let now = 1_000_000;
    const w = world({ now: () => now, keepDoneMs: 1000 });
    w.waits.start();
    w.person('wt_away', { child: 's' });
    w.turn('t1', 'one');
    await settle();
    now += 5000;
    w.waits.stop();
    w.waits.start();
    expect(w.registry.get('wt_away')).toMatchObject({ state: 'done' });
    expect(w.feed({}).map((n) => n.eventId)).toEqual(['turn:s:t1']);
    // Read now: kept keepDoneMs more (aio notify --all), then pruned with its wait.
    w.registry.ack('me');
    w.waits.stop();
    w.waits.start();
    expect(w.feed()).toHaveLength(1);
    now += 5000;
    w.waits.stop();
    w.waits.start();
    expect(w.registry.get('wt_away')).toBeUndefined();
    expect(w.feed()).toEqual([]);
  });
});
