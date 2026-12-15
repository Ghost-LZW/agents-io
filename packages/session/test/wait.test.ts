import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Body, ReplyRoute, Wait } from '@agents-io/protocol';
import { Hub, SqliteSessionLog, WaitDispatcher, WaitRegistry, waitNoticeLine, type ChildEnd, type WaitChannel, type WaitRate } from '../src/index.js';
import { draft, input } from './helpers.js';

/*
 * Waits (docs/design/waited-on, increment 1): a person waiter's feed, derived from the child's
 * committed log by cursor; durable across restarts, never told twice.
 */

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function world(o: { path?: string; ended?: (k: string) => ChildEnd | undefined; now?: () => number; keepDoneMs?: number; channel?: WaitChannel; rate?: WaitRate } = {}) {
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
    ...(o.channel ? { channel: o.channel } : {}),
    ...(o.rate ? { rate: o.rate } : {}),
  });
  const add = (b: Body, extra: Parameters<typeof draft>[1] = {}, key = 's') => hub.append(key, draft(b, extra));
  const turn = (id: string, text: string, key = 's', inputIds: string[] = [], status: 'completed' | 'failed' = 'completed') => {
    add({ t: 'turn.started', turnId: id, inputIds, replyRoute: null }, { turnId: id }, key);
    add({ t: 'text.snapshot', text, final: true }, { turnId: id, audience: 'answer' }, key);
    add({ t: 'turn.completed', turnId: id, status }, { turnId: id }, key);
  };
  const person = (id: string, w: Partial<Omit<Wait, 'child'>> & { child: string }) =>
    waits.register({ id, child: { sessionKey: w.child }, waiter: { person: 'me' }, events: w.events ?? ['needs_you', 'turn', 'finished'], until: w.until ?? 'turn', answerBy: 'person', madeBy: 'cli', ...(w.ask ? { ask: w.ask } : {}) });
  const feed = (q: Parameters<WaitRegistry['notices']>[1] = { all: true }) => registry.notices('me', q).map(({ block, ...row }) => {
    if (block.event === 'notice') throw new Error(`Unexpected wait-free notice ${row.eventId}`);
    return { ...row, block };
  });
  return { log, hub, registry, waits, add, turn, person, feed };
}

const settle = () => new Promise((r) => setImmediate(r));

describe('wait dispatcher: events from the committed log', () => {
  it('keeps the input waiter across older turn replay and restart #WN-2', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aio-wait-'));
    dirs.push(dir);
    const path = join(dir, 'log.sqlite');
    const first = world({ path });
    first.waits.start();
    expect(first.person('wt_in', { child: 's', until: { inputId: 'in' } }).ok).toBe(true);
    first.add({ t: 'turn.started', turnId: 'b', inputIds: ['in'], replyRoute: null }, { ts: 10 });
    first.add({ t: 'input.consumed', turnId: 'b', inputIds: ['in'] }, { ts: 11 });
    first.turn('a', 'old');
    await settle();
    expect(first.feed()).toEqual([]);
    first.waits.stop();
    first.log.close();
    const next = world({ path });
    next.waits.start();
    next.add({ t: 'turn.completed', turnId: 'a', status: 'completed' });
    next.add({ t: 'session.state', state: 'idle' }, { turnId: 'a' });
    await settle();
    expect(next.hub.snapshot('s')).toMatchObject({ state: 'running', turn: { turnId: 'b' }, attention: { turnId: 'b' } });
    next.add({ t: 'headline', text: 'working' });
    expect(next.hub.snapshot('s').headline).toBe('working');
    next.add({ t: 'text.snapshot', text: 'new', final: true }, { turnId: 'b', audience: 'answer' });
    next.add({ t: 'turn.completed', turnId: 'b', status: 'completed' });
    await settle();
    expect(next.hub.snapshot('s')).toMatchObject({ turn: null, state: 'idle', attention: { state: 'idle' } });
    expect(next.feed()).toMatchObject([{ final: true, block: { turnId: 'b', lastText: 'new' } }]);
    next.waits.stop();
    next.log.close();
  });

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
    // Resuming a stopped wait also respects opt-in maxChildren.
    waits.stopWait('wt_1');
    expect(reg('wt_2', 'b')).toMatchObject({ ok: true, created: true });
    expect(waits.resume('wt_1')).toMatchObject({ ok: false, code: 'limit' });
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

/** A channel that records what the dispatcher asks of it (docs/design/waited-on §6.1). */
function recorder(to: ReplyRoute | null = { channel: 'fake', account: 'default', conversationId: 'dm-owner' }) {
  const route = to ?? undefined;
  const mirrors: string[] = [];
  const lines: { operationId: string; text: string; actions?: { id: string; label: string }[] }[] = [];
  const channel: WaitChannel = {
    route: () => route,
    mirrorable: () => true,
    mirror: (child, turnId) => (mirrors.push(`${child}:${turnId}`), true),
    send: async (_w, _r, l) => void lines.push(l),
  };
  return { channel, mirrors, lines };
}

/** `human`: asked of a person (`me`, the waiter, or the principals named); `false`: answered by the policy. */
const question = (requestId: string, human: boolean | string[] = true): Body => ({
  t: 'request.opened',
  requestId,
  kind: 'question',
  title: 'Which branch?',
  risk: {},
  questions: [{ id: '0', text: 'Rebase onto which branch?', options: [{ label: 'main' }, { label: 'release' }], multiSelect: false }],
  allowedDecisions: ['answer', 'deny'],
  allowAlways: false,
  defaultDeny: false,
  resolver: human ? { kind: 'human', principals: human === true ? ['me'] : human, routes: [] } : { kind: 'auto', decision: { kind: 'deny', message: 'no' } },
});

describe('input-scoped wait associations', () => {
  const itemId = 'li_question';
  const requestId = 'ask_example';
  const inputId = `wake:${itemId}`;
  const bound = { child: 's', until: { inputId }, ask: { itemId, requestId } };
  const admit = (w: ReturnType<typeof world>, item = itemId) => {
    const wake = input('question', { id: `wake:${item}` });
    w.add({ t: 'input.admitted', inputId: wake.inputId, disposition: 'queued', input: {
      ...wake, origin: { ...wake.origin, kind: 'system', adapter: 'listen' }, waitForTurn: true, channelContext: { askItem: item },
    } });
  };
  const take = (w: ReturnType<typeof world>, turnId: string, ...inputIds: string[]) => {
    w.add({ t: 'turn.started', turnId, inputIds, replyRoute: null, initiator: 'host' }, { turnId });
    w.add({ t: 'input.consumed', turnId, inputIds }, { turnId });
  };

  it.each(['taken', 'queued'] as const)('replays a %s receipt with new wording before the delivery turn ends #IN-11 #RF-16 #WN-2', (terminalHandoff) => {
    const dir = mkdtempSync(join(tmpdir(), 'aio-wait-'));
    dirs.push(dir);
    const path = join(dir, 'log.sqlite');
    const first = world({ path });
    first.person('wt_ask', bound);
    first.person('wt_owner', { child: 's', until: { inputId } });
    admit(first);
    take(first, 'delivery', inputId);
    first.add({ t: 'notice', code: 'other', message: 'Accepted by the pane', terminalHandoff }, { turnId: 'delivery' });
    first.waits.pumpChild('s');
    first.log.close();

    const next = world({ path });
    next.add({ t: 'session.state', state: 'stalled' }, { turnId: 'delivery' });
    next.waits.start();
    next.add({ t: 'text.snapshot', final: true, text: 'unrelated output' }, { turnId: 'delivery', audience: 'answer' });
    next.add({ t: 'turn.completed', turnId: 'delivery', status: 'completed' });
    next.waits.pumpChild('s');
    expect(next.feed()).toMatchObject([
      { wait: 'wt_owner', event: 'needs_you', block: { message: 'Accepted by the pane' } },
      { wait: 'wt_owner', final: true, block: { lastText: 'unrelated output' } },
    ]);
    expect(next.registry.get('wt_ask')?.state).toBe('active');
    expect(next.waits.answerAsk('wt_ask', 's', 'explicit answer', 'reply:1')).toBe(true);
    expect(next.feed({ wait: 'wt_ask' })).toMatchObject([{ block: { requestId, lastText: 'explicit answer' } }]);
    next.waits.stop();
    next.log.close();
  });

  it.each([
    'taken into turn o:native-7 in the terminal; its answer is there',
    'taken into turn already running in the terminal; its answer is there',
    'queued in the terminal while it worked: the agent takes it at its next step; its answer is there',
  ])('keeps both asks open across restart when the pane reports “%s” #IN-11 #RF-16 #WN-2', (message) => {
    const dir = mkdtempSync(join(tmpdir(), 'aio-wait-'));
    dirs.push(dir);
    const path = join(dir, 'log.sqlite');
    const first = world({ path });
    first.waits.register({
      ...bound, id: 'wt_a', child: { sessionKey: 's' }, waiter: { session: 's:caller' },
      events: ['needs_you', 'turn'], answerBy: 'person', madeBy: 'session:s:caller',
    });
    first.person('wt_owner', { child: 's', until: { inputId } });
    admit(first);
    take(first, 'A', inputId);
    first.add({ t: 'turn.adopted', turnId: 'A', nativeTurnId: 'native-7', inputIds: [inputId] });
    first.waits.pumpChild('s');

    // B's cursor is already past A's consumption. B is a delivery receipt, even though
    // it has its own host turn and the terminal's native id need not match either id.
    first.person('wt_b', { child: 's', until: { inputId: 'wake:li_b' }, ask: { itemId: 'li_b', requestId: 'ask_b' } });
    admit(first, 'li_b');
    take(first, 'B', 'wake:li_b');
    first.add({ t: 'notice', code: 'other', message }, { turnId: 'B' });
    first.add({ t: 'notice', code: 'other', message: 'reconnected' }, { turnId: 'B' });
    first.add({ t: 'turn.completed', turnId: 'B', status: 'completed' });
    first.waits.pumpChild('s');
    expect(first.feed()).toEqual([]);
    expect(first.registry.get('wt_a')).toMatchObject({ state: 'active', cursor: 0 });
    expect(first.registry.get('wt_b')?.state).toBe('active');
    first.log.close();

    const next = world({ path });
    next.add({ t: 'turn.adopted', turnId: 'A', inputIds: [inputId] });
    next.add(question('owner-only'), { turnId: 'A' });
    next.add({ t: 'session.state', state: 'stalled' }, { turnId: 'A' });
    next.waits.start();
    expect(next.registry.pendingAskDeliveries()).toEqual([]);
    expect(next.feed()).toMatchObject([
      { wait: 'wt_owner', block: { request: { requestId: 'owner-only', answerable: true } } },
      { wait: 'wt_owner', block: { state: 'stalled' } },
    ]);
    next.add({ t: 'text.snapshot', final: true, text: 'private final' }, { turnId: 'A', audience: 'answer' });
    next.add({ t: 'turn.completed', turnId: 'A', status: 'completed' });
    next.waits.pumpChild('s');
    expect(next.feed().at(-1)).toMatchObject({ wait: 'wt_owner', block: { lastText: 'private final' } });
    expect(next.registry.pendingAskDeliveries()).toEqual([]);
    expect(next.waits.answerAsk('wt_a', 's', 'answer A', `reply:${itemId}:1`)).toBe(true);
    expect(next.waits.answerAsk('wt_a', 's', 'answer A', `reply:${itemId}:1`)).toBe(true);
    expect(next.waits.answerAsk('wt_a', 's', 'another answer', `reply:${itemId}:2`)).toBe(false);
    expect(next.waits.answerAsk('wt_b', 's', 'answer B', 'reply:li_b:1')).toBe(true);
    expect(next.registry.pendingAskDeliveries()).toMatchObject([{ delivery: {
      answer: { line: 'answer A' }, block: { requestId, lastText: 'answer A' },
    } }]);
    expect(next.feed({ wait: 'wt_b' })).toMatchObject([{ block: { requestId: 'ask_b', lastText: 'answer B' } }]);
    next.waits.stop();
    next.log.close();
  });

  it.each([
    { t: 'input.consumed' as const, turnId: 'B', inputIds: ['owner', 'second'] },
    { t: 'turn.adopted' as const, turnId: 'A', inputIds: [inputId, 'owner'] },
  ])('keeps the ask mixed through a later adoption and timeout after $t on $turnId #IN-11 #RF-16 #WN-2', (event) => {
    let now = 1;
    const w = world({ now: () => now });
    w.person('wt_ask', { ...bound, ask: { ...bound.ask, expiresAt: 5000 } });
    admit(w);
    take(w, 'A', inputId);
    w.add({ t: 'input.admitted', disposition: 'queued', inputId: 'owner', input: input('private', { id: 'owner' }) });
    // A replayed consumption can arrive under the separate dispatch id without a start or notice.
    w.add(event);
    w.add({ t: 'turn.adopted', turnId: 'A', inputIds: [inputId] });
    w.add(question('private'), { turnId: 'A' });
    w.waits.pumpChild('s');
    expect(w.feed()).toEqual([]);
    w.add({ t: 'turn.completed', turnId: 'A', status: 'failed', error: { code: 'other', message: 'private', retryable: false } });
    w.waits.pumpChild('s');
    expect(w.feed()).toEqual([]);
    now = 5000;
    w.waits.pumpChild('s');
    expect(w.feed()).toMatchObject([{ final: true, block: { requestId, error: { code: 'ask_timeout' } } }]);
    expect(JSON.stringify(w.feed())).not.toContain('private');
    w.log.close();
  });

  it('keeps a clean adopted ask isolated while other inputs only wait or fail to start #IN-11 #WN-2', () => {
    const w = world();
    w.person('wt_ask', bound);
    admit(w);
    take(w, 'older', 'earlier');
    w.add({ t: 'turn.completed', turnId: 'older', status: 'completed' });
    take(w, 'A', inputId);
    w.add({ t: 'input.admitted', disposition: 'queued', inputId: 'later', queuedWhy: 'asked' });
    w.add({ t: 'turn.started', turnId: 'B', inputIds: ['later'], replyRoute: null });
    w.add({ t: 'turn.completed', turnId: 'B', status: 'not_started' });
    w.add({ t: 'turn.adopted', turnId: 'A', inputIds: [inputId] });
    w.add({ t: 'input.consumed', turnId: 'A', inputIds: [inputId] });
    w.add({ t: 'notice', code: 'other', message: 'queued in the terminal log' }, { turnId: 'A' });
    w.add({ t: 'notice', code: 'other', message: 'taken into turn o:native-7 later in the terminal; its answer is there' }, { turnId: 'A' });
    w.add({ t: 'notice', code: 'other', message: 'Accepted by the pane', terminalHandoff: 'queued' }, { turnId: 'B' });
    w.add({ t: 'notice', code: 'api_retry', message: 'Retrying', terminalHandoff: 'taken' }, { turnId: 'A' });
    w.add(question('followup'), { turnId: 'A' });
    w.waits.pumpChild('s');
    w.add({ t: 'text.snapshot', text: 'answer A', final: true }, { turnId: 'A', audience: 'answer' });
    w.add({ t: 'turn.completed', turnId: 'A', status: 'completed' });
    w.waits.pumpChild('s');
    expect(w.feed()).toMatchObject([
      { event: 'needs_you', block: { requestId, request: { requestId: 'followup', answerable: true } } },
      { final: true, block: { requestId, lastText: 'answer A' } },
    ]);
    w.log.close();
  });

  it('reports an isolated completion even without text when there is no pane handoff #IN-11 #WN-2', () => {
    const w = world();
    w.person('wt_ask', bound);
    admit(w);
    take(w, 'A', inputId);
    w.add({ t: 'turn.completed', turnId: 'A', status: 'completed' });
    w.waits.pumpChild('s');
    expect(w.feed()).toMatchObject([{ final: true, block: { requestId, turnId: 'A', status: 'completed' } }]);
    w.log.close();
  });

  it('retains only the consumed turn’s complete final answer across a restart before acknowledgement #WN-2 #RF-16', () => {
    const dir = mkdtempSync(join(tmpdir(), 'aio-wait-'));
    dirs.push(dir);
    const path = join(dir, 'log.sqlite');
    const first = world({ path });
    first.waits.register({
      ...bound, ask: { ...bound.ask, topic: 'restart' }, id: 'wt_ask', child: { sessionKey: 's' }, waiter: { session: 's:caller' },
      events: ['turn'], answerBy: 'person', madeBy: 'session:s:caller',
    });
    first.person('wt_person', bound);
    const text = 'Results\n' + 'All checks passed.\n'.repeat(512) + 'Final stop: 東京 🚉\n';
    admit(first);
    first.turn('unconsumed', 'unrelated retry', 's', [inputId]);
    first.add({ t: 'turn.started', turnId: 'right', inputIds: [inputId], replyRoute: null });
    first.add({ t: 'input.consumed', turnId: 'right', inputIds: [inputId] });
    first.add({ t: 'text.snapshot', text, final: true }, { turnId: 'right', audience: 'answer' });
    first.add({ t: 'text.snapshot', text: 'unrelated late answer', final: true }, { turnId: 'old', audience: 'answer' });
    first.add({ t: 'text.snapshot', text: 'commentary', final: true }, { turnId: 'right', audience: 'commentary' });
    first.add({ t: 'turn.completed', turnId: 'right', status: 'completed' });
    first.waits.pumpChild('s');
    first.log.close();

    const next = world({ path });
    const pending = next.registry.pendingAskDeliveries();
    expect(pending).toMatchObject([{ wait: { id: 'wt_ask', state: 'done', ask: { topic: 'restart' } }, delivery: {
      eventId: 'turn:s:right', answer: { body: text }, block: { topic: 'restart', requestId, turnId: 'right' },
    } }]);
    const { delivery } = pending[0]!;
    expect(delivery.block.lastText).toBe('…' + text.slice(-999));
    expect(waitNoticeLine(delivery, 200).length).toBeLessThan(260);
    expect(next.feed()).toMatchObject([{ wait: 'wt_person', block: { lastText: delivery.block.lastText } }]);
    expect(JSON.stringify(next.feed())).not.toContain('Results');
    next.registry.ackAskDelivery('wt_ask', delivery.eventId);
    expect(next.registry.pendingAskDeliveries()).toEqual([]);
    next.log.close();
  });

  it('keeps the queued admission behind the cursor across an unrelated completion and restart #WN-2 #RF-16', () => {
    const dir = mkdtempSync(join(tmpdir(), 'aio-wait-'));
    dirs.push(dir);
    const path = join(dir, 'log.sqlite');
    const first = world({ path });
    first.add({ t: 'turn.started', turnId: 'old', inputIds: ['other'], replyRoute: null });
    first.person('wt_ask', bound);
    admit(first);
    first.add({ t: 'text.snapshot', final: true, text: 'previous answer' }, { turnId: 'old', audience: 'answer' });
    first.add({ t: 'turn.completed', turnId: 'old', status: 'completed' });
    first.waits.pumpChild('s');
    expect(first.feed()).toEqual([]);
    first.log.close();

    const next = world({ path });
    next.add({ t: 'turn.started', turnId: 'bound', inputIds: [inputId], replyRoute: null });
    next.add({ t: 'input.consumed', turnId: 'bound', inputIds: [inputId] });
    next.add({ t: 'text.snapshot', final: true, text: 'related answer' }, { turnId: 'bound', audience: 'answer' });
    next.add({ t: 'turn.completed', turnId: 'bound', status: 'completed' });
    next.waits.start();
    const rows = next.feed();
    expect(rows).toMatchObject([{ final: true, block: { requestId, lastText: 'related answer', turnId: 'bound' } }]);
    expect(waitNoticeLine(rows[0]!)).toContain(requestId);
    next.waits.stop();
    next.log.close();
  });

  it('ignores unrelated and untagged attention, text and status even when closure is in the same slice #WN-2', () => {
    const w = world({ ended: () => ({ status: 'failed', exitCode: 2, error: { code: 'unrelated' } }) });
    w.person('wt_input', { child: 's', until: { inputId: 'wanted' } });
    w.person('wt_ask', bound);
    w.add({ t: 'turn.started', turnId: 'old', inputIds: ['other'], replyRoute: null });
    w.add({ t: 'text.snapshot', text: 'unrelated answer', final: true }, { turnId: 'old', audience: 'answer' });
    w.add({ t: 'notice', code: 'executor_away', message: 'unrelated status' }, { turnId: 'old' });
    for (const tag of [{ turnId: 'old' }, {}]) {
      w.add(question('unrelated request'), tag);
      w.add({ t: 'session.state', state: 'stalled' }, tag);
    }
    w.waits.pumpChild('s');
    expect(w.feed()).toEqual([]);
    w.add({ t: 'turn.completed', turnId: 'old', status: 'failed', error: { code: 'unrelated', retryable: false } });
    w.add({ t: 'notice', code: 'session_ended', message: 'unrelated reason' });
    w.waits.pumpChild('s');
    const rows = w.feed().map((n) => n.block);
    expect(rows).toHaveLength(2);
    expect(rows).toEqual(expect.arrayContaining([
      expect.objectContaining({ event: 'agent.finished', status: 'ended' }),
      expect.objectContaining({ event: 'turn.completed', status: 'failed', requestId, error: { code: 'ask_closed' } }),
    ]));
    expect(JSON.stringify(rows)).not.toMatch(/unrelated|lastText|exitCode/);
    w.log.close();
  });

  it('keeps attention and answer context within the exact input, including retries after unconsumed turns #WN-2 #RF-16', () => {
    const w = world();
    w.person('wt_ask', { ...bound, ask: { ...bound.ask, topic: 'attention' } });
    w.turn('spoof', 'unrelated spoof', 's', [inputId]);
    admit(w);
    w.turn('old', 'unrelated answer', 's', ['another']);
    w.turn('unconsumed', 'unrelated retry', 's', [inputId]);
    w.waits.pumpChild('s');
    expect(w.feed()).toEqual([]);
    admit(w);
    w.add({ t: 'turn.started', turnId: 'retry', inputIds: [inputId], replyRoute: null });
    w.add({ t: 'turn.completed', turnId: 'retry', status: 'not_started' });
    w.add({ t: 'turn.started', turnId: 'right', inputIds: [inputId], replyRoute: null });
    w.add({ t: 'input.consumed', turnId: 'right', inputIds: [inputId] });
    w.add({ t: 'notice', code: 'executor_away', message: 'unrelated notice' }, { turnId: 'old' });
    w.add({ t: 'text.snapshot', text: 'unrelated late answer', final: true }, { turnId: 'old', audience: 'answer' });
    w.add(question('followup'), { turnId: 'right' });
    w.add({ t: 'session.state', state: 'stalled' }, { turnId: 'right' });
    w.waits.pumpChild('s');
    expect(w.feed()).toMatchObject([
      { event: 'needs_you', block: { requestId, request: { requestId: 'followup' } } },
      { event: 'needs_you', block: { requestId, state: 'stalled' } },
    ]);
    w.add({ t: 'text.snapshot', text: 'correct', final: true }, { turnId: 'right', audience: 'answer' });
    w.add({ t: 'turn.completed', turnId: 'right', status: 'completed' });
    w.waits.pumpChild('s');
    expect(w.feed()).toHaveLength(3);
    expect(w.feed().map((n) => n.block.topic)).toEqual(['attention', 'attention', 'attention']);
    expect(w.feed()[2]).toMatchObject({ final: true, block: { requestId, turnId: 'right', lastText: 'correct' } });
    expect(JSON.stringify(w.feed())).not.toContain('unrelated');
    w.log.close();
  });

  it('discards mixed turn output and only accepts a specific explicit reply #RF-16 #WN-2', () => {
    const w = world();
    w.person('wt_ask', bound);
    admit(w);
    w.add({ t: 'turn.started', turnId: 'mixed', inputIds: [inputId], replyRoute: null });
    w.add({ t: 'input.consumed', turnId: 'mixed', inputIds: [inputId] });
    w.add({ t: 'input.consumed', turnId: 'mixed', inputIds: ['someone-else'] });
    w.add(question('mixed-request'), { turnId: 'mixed' });
    w.add({ t: 'text.snapshot', text: 'mixed answer', final: true }, { turnId: 'mixed', audience: 'answer' });
    w.add({ t: 'turn.completed', turnId: 'mixed', status: 'completed' });
    w.turn('other', 'unrelated');
    w.waits.pumpChild('s');
    expect(w.feed()).toEqual([]);
    expect(w.waits.answerAsk('wt_ask', 'other', 'wrong', 'r1')).toBe(false);
    expect(w.waits.answerAsk('wt_ask', 's', 'separate', 'r2', undefined, 'quiet')).toBe(false);
    expect(w.feed()).toEqual([]);
    expect(w.waits.answerAsk('wt_ask', 's', 'separate', 'r2')).toBe(true);
    expect(w.feed()).toMatchObject([{ block: { lastText: 'separate', requestId } }]);
    w.log.close();
  });

  it.each(['input.cancelled', 'input.rejected'] as const)('only closes the specific admitted input on %s, omitting raw reasons #WN-2 #RF-16', (t) => {
    const w = world();
    w.person('wt_ask', bound);
    admit(w);
    w.add({ t, inputIds: ['someone-else'], reason: 'unrelated' });
    w.waits.pumpChild('s');
    expect(w.feed()).toEqual([]);
    w.add({ t, inputIds: [inputId], reason: 'private runtime message' });
    w.waits.pumpChild('s');
    expect(w.feed()).toMatchObject([{ final: true, block: { requestId, status: 'failed', error: { code: t.split('.')[1] } } }]);
    expect(JSON.stringify(w.feed())).not.toContain('private');
    w.log.close();
  });
});

describe('wait dispatcher: needs_you (increment 2)', () => {
  it('a request a person is asked is one needs_you (not the end); auto-answered ones, a re-opened one and one answered before it is read are not; the turn after it is still told #WN-2', async () => {
    const w = world();
    w.waits.start();
    w.person('wt_q', { child: 's' });
    w.add({ t: 'turn.started', turnId: 't1', inputIds: [], replyRoute: null }, { turnId: 't1' });
    w.add(question('q_auto', false), { turnId: 't1' });
    w.add(question('q1'), { turnId: 't1' });
    await settle();
    w.add(question('q1'), { turnId: 't1' });
    w.add({ t: 'request.resolved', requestId: 'q1', decision: { kind: 'answer', answers: { '0': 'main' } }, by: { kind: 'human', id: 'me' } }, { turnId: 't1' });
    await settle();
    expect(w.feed()).toEqual([
      expect.objectContaining({
        eventId: 'needs_you:s:t1:q1',
        event: 'needs_you',
        final: false,
        block: expect.objectContaining({ event: 'agent.needs_you', turnId: 't1', request: { requestId: 'q1', kind: 'question', title: 'Which branch?', questions: [expect.objectContaining({ text: 'Rebase onto which branch?' })], answerable: true } }),
      }),
    ]);
    expect(w.registry.get('wt_q')).toMatchObject({ state: 'active' });
    expect(waitNoticeLine(w.feed()[0]!)).toBe('s (main) needs you: Rebase onto which branch?  1) main  2) release');
    w.add({ t: 'text.snapshot', text: 'on main now', final: true }, { turnId: 't1', audience: 'answer' });
    w.add({ t: 'turn.completed', turnId: 't1', status: 'completed' }, { turnId: 't1' });
    await settle();
    expect(w.feed().map((n) => n.eventId)).toEqual(['needs_you:s:t1:q1', 'turn:s:t1']);
    expect(w.feed()[1]!.block.lastText).toBe('on main now');

    // Read late (after a restart): a request already answered is not told.
    w.person('wt_late', { child: 's', until: 'end' });
    w.waits.stop();
    w.add({ t: 'turn.started', turnId: 't2', inputIds: [], replyRoute: null }, { turnId: 't2' });
    w.add(question('q2'), { turnId: 't2' });
    w.add({ t: 'request.resolved', requestId: 'q2', decision: null, by: 'timeout' }, { turnId: 't2' });
    w.waits.start();
    expect(w.feed().filter((n) => n.wait === 'wt_late').map((n) => n.eventId)).toEqual([]);

    // Reused requestId in a later turn (including when turn 1's resolution and turn 2's opening
    // are read in the same pump batch) must NOT be masked or deduplicated against turn 1 (RQ-1).
    w.person('wt_reuse', { child: 's', until: 'end' });
    w.waits.stop();
    w.add({ t: 'turn.started', turnId: 't3', inputIds: [], replyRoute: null }, { turnId: 't3' });
    w.add(question('q1'), { turnId: 't3' });
    w.add({ t: 'request.resolved', requestId: 'q1', decision: { kind: 'answer', answers: { '0': 'ok' } }, by: { kind: 'human', id: 'me' } }, { turnId: 't3' });
    w.add({ t: 'turn.completed', turnId: 't3', status: 'completed' }, { turnId: 't3' });
    w.add({ t: 'turn.started', turnId: 't4', inputIds: [], replyRoute: null }, { turnId: 't4' });
    w.add(question('q1'), { turnId: 't4' });
    w.waits.start();
    await settle();
    expect(w.feed().filter((n) => n.wait === 'wt_reuse' && n.event === 'needs_you').map((n) => n.eventId)).toEqual(['needs_you:s:t4:q1']);
  });

  it('a run child\'s question is needs_you, then its end is finished; any child\'s stall, observed or hosted, is needs_you with no request #WN-2', async () => {
    const w = world({ ended: () => ({ status: 'completed', exitCode: 0 }) });
    w.waits.start();
    w.person('wt_run_r', { child: 'run:r', until: 'end' });
    w.add({ t: 'turn.started', turnId: 'tr', inputIds: [], replyRoute: null }, { turnId: 'tr' }, 'run:r');
    w.add(question('q9'), { turnId: 'tr' }, 'run:r');
    // Asked of someone else (a chat identity): told, but the waiter may not answer it.
    w.add(question('q10', ['lark-bot:ou_x']), { turnId: 'tr' }, 'run:r');
    await settle();
    expect(w.feed().filter((n) => n.child === 'run:r').map((n) => n.block.request?.answerable)).toEqual([true, false]);
    w.add({ t: 'turn.completed', turnId: 'tr', status: 'completed' }, { turnId: 'tr' }, 'run:r');
    w.add({ t: 'notice', code: 'session_ended', message: 'run r completed' }, {}, 'run:r');
    await settle();
    expect(w.feed().filter((n) => n.child === 'run:r').map((n) => `${n.event}:${n.final}`)).toEqual(['needs_you:false', 'needs_you:false', 'finished:true']);

    const obs = 'observe:m1/abc';
    w.person('wt_obs', { child: obs, until: 'end' });
    w.person('wt_plain', { child: 'p', until: 'end' });
    w.add({ t: 'notice', code: 'stalled', message: 'no visible progress for 12 min' } as never, {}, obs);
    w.add({ t: 'session.state', state: 'stalled' }, {}, obs);
    w.add({ t: 'session.state', state: 'stalled' }, {}, 'p');
    await settle();
    const stalled = w.feed().filter((n) => n.child === obs);
    expect(stalled).toEqual([expect.objectContaining({ event: 'needs_you', final: false, block: expect.objectContaining({ request: null, state: 'stalled', message: 'no visible progress for 12 min' }) })]);
    expect(stalled[0]!.eventId).toMatch(/^needs_you:observe:m1\/abc:stalled:\d+$/);
    // A hosted child's stall is the same `needs_you` (decision 68: one kind of session).
    const hosted = w.feed().filter((n) => n.child === 'p');
    expect(hosted).toEqual([expect.objectContaining({ event: 'needs_you', final: false, block: expect.objectContaining({ request: null, state: 'stalled' }) })]);
    expect(hosted[0]!.eventId).toMatch(/^needs_you:p:stalled:\d+$/);
    // Read again: the claims hold.
    w.waits.pumpChild(obs);
    w.waits.pumpChild('p');
    expect(w.feed().filter((n) => n.child === obs)).toHaveLength(1);
    expect(w.feed().filter((n) => n.child === 'p')).toHaveLength(1);
  });
});

describe('wait dispatcher: a person\'s channel (increment 2)', () => {
  it('a covered turn is mirrored once and the end is one line, both only after the row; a re-read or a restart asks neither again #WN-7', async () => {
    const path = join(mkdtempSync(join(tmpdir(), 'aio-wait-ch-')), 'log.sqlite');
    dirs.push(join(path, '..'));
    const r = recorder();
    const a = world({ path, channel: r.channel });
    a.waits.start();
    a.person('wt_m', { child: 's' });
    a.add({ t: 'turn.started', turnId: 't1', inputIds: [], replyRoute: null }, { turnId: 't1' });
    await settle();
    expect(r.mirrors).toEqual(['s:t1']);
    a.waits.pumpChild('s');
    a.waits.stop();
    a.log.close();

    const b = world({ path, channel: r.channel });
    b.waits.start();
    b.add({ t: 'text.snapshot', text: 'done it', final: true }, { turnId: 't1', audience: 'answer' });
    b.add({ t: 'turn.completed', turnId: 't1', status: 'completed' }, { turnId: 't1' });
    await settle();
    b.waits.pumpChild('s');
    expect(r.mirrors).toEqual(['s:t1']);
    expect(r.lines).toEqual([{ operationId: 'wait:wt_m:turn:s:t1', text: 's (main) turn completed. done it' }]);
    b.log.close();
  });

  it('no route: the feed only; a run\'s own wait is not mirrored by the dispatcher (its route is one of the run\'s observe routes) #WN-7', async () => {
    const none = recorder(null);
    const w = world({ channel: none.channel });
    w.waits.start();
    w.person('wt_n', { child: 's' });
    w.turn('t1', 'x');
    await settle();
    expect(none.mirrors).toEqual([]);
    expect(none.lines).toEqual([]);
    expect(w.feed()).toHaveLength(1);

    const r = recorder();
    const v = world({ channel: r.channel, ended: () => ({ status: 'completed', exitCode: 0 }) });
    v.waits.start();
    v.waits.register({ id: 'wt_run_r1', child: { sessionKey: 'run:r1' }, waiter: { person: 'me' }, events: ['needs_you', 'finished'], until: 'end', answerBy: 'person', madeBy: 'run.start', cursor: 0 });
    v.add({ t: 'turn.started', turnId: 'tr', inputIds: [], replyRoute: null }, { turnId: 'tr' }, 'run:r1');
    v.add({ t: 'turn.completed', turnId: 'tr', status: 'completed' }, { turnId: 'tr' }, 'run:r1');
    v.add({ t: 'notice', code: 'session_ended', message: 'run r1 completed' }, {}, 'run:r1');
    await settle();
    expect(r.mirrors).toEqual([]);
    expect(r.lines.map((l) => l.operationId)).toEqual([expect.stringMatching(/^wait:wt_run_r1:ended:run:r1:\d+$/)]);
    expect(r.lines[0]!.text).toBe('run:r1 (dev) finished: completed.');
  });

  it('past waits.rate.perChild, mirrors fold into one digest line per window with a Stop notices button; the feed still gets every row; the end line is always sent #WN-7', async () => {
    let now = 1_000_000;
    const r = recorder();
    const w = world({ channel: r.channel, rate: { count: 2, windowMs: 60_000 }, now: () => now });
    w.waits.start();
    w.person('wt_r', { child: 's', until: 'end' });
    for (const t of ['t1', 't2', 't3', 't4']) w.turn(t, t);
    await settle();
    expect(r.mirrors).toEqual(['s:t1', 's:t2']);
    expect(r.lines).toEqual([
      {
        operationId: `wait:wt_r:digest:${now}`,
        text: 's: more than 2 notices in 1 min; the rest of them are in /waits (aio notify) until the window ends. Stop them: /waits stop wt_r',
        actions: [{ id: 'wait:wt_r:stop', label: 'Stop notices' }],
      },
    ]);
    expect(w.feed()).toHaveLength(4);
    now += 61_000;
    w.turn('t5', 't5');
    await settle();
    expect(r.mirrors).toEqual(['s:t1', 's:t2', 's:t5']);
    // An until-"turn" wait's end line goes out whatever the rate says (the same person and child: past it, its mirror folds).
    w.person('wt_end', { child: 's' });
    w.person('wt_end2', { child: 's' });
    w.turn('t6', 't6');
    await settle();
    expect(r.lines.filter((l) => l.operationId.includes(':turn:')).map((l) => l.operationId)).toEqual(['wait:wt_end:turn:s:t6', 'wait:wt_end2:turn:s:t6']);
  });
});
