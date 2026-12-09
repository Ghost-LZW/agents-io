import { afterEach, describe, expect, it } from 'vitest';
import { FakeHarness } from '@agents-io/testkit';
import { HarnessEvent, check, type InputRecord, type Origin } from '@agents-io/protocol';
import { Hub, SqliteSessionLog, WaitDispatcher, WaitRegistry } from '../src/index.js';
import { bodies, draft, input, origin, setup, until } from './helpers.js';

/*
 * HC-11: `turn.completed.end` says why a turn ended, from what the harness reported or what the host
 * did itself, never from the agent's words; absent where it is not known. The adapters map their
 * harness's own reports (their own tests); here the lane names who asked for an interrupt, and the
 * wait notices carry it.
 */

describe('turn.completed.end: the schema', () => {
  it('the field is optional: a turn.completed without it, as older producers write it, still validates #HC-11', () => {
    const base = { ts: 1, level: 'primary', audience: 'status', durability: 'durable' } as const;
    expect(check(HarnessEvent, { ...base, body: { t: 'turn.completed', turnId: 't1', status: 'completed' } })).toBe(true);
    expect(check(HarnessEvent, { ...base, body: { t: 'turn.completed', turnId: 't1', status: 'failed', end: { reason: 'limit', limit: 'context' } } })).toBe(true);
    expect(check(HarnessEvent, { ...base, body: { t: 'turn.completed', turnId: 't1', status: 'interrupted', end: { reason: 'interrupted', by: 'person' } } })).toBe(true);
  });
});

describe('turn.completed.end: the lane names who stopped a turn', () => {
  const blocking = () =>
    new FakeHarness(
      (t) =>
        new Promise((_, reject) => {
          t.signal.addEventListener('abort', () => reject(new Error('aborted')));
        }),
    );

  const agentInput = (id: string): InputRecord => ({ ...input('go', { id }), origin: agentOrigin });
  const agentOrigin: Origin = { kind: 'agent', principal: { id: 'agent:helper', labels: ['agent'] }, evidence: 'daemon', via: 'session:helper', adapter: 'session' };

  it('a person interrupts: interrupted by person; an agent interrupts its own turn: by agent #HC-11', async () => {
    const a = setup({ harness: blocking() });
    await a.lane.command({ type: 'input', sessionKey: 's1', input: input('a', { id: 'a' }), mode: 'queue' });
    await until(() => bodies(a.events(), 'turn.started').length === 1);
    expect(await a.lane.command({ type: 'interrupt', sessionKey: 's1', origin: origin('fake:alice') })).toEqual({ ok: true });
    await until(() => bodies(a.events(), 'turn.completed').length === 1);
    expect(bodies(a.events(), 'turn.completed')[0]).toMatchObject({ status: 'interrupted', end: { reason: 'interrupted', by: 'person' } });

    const b = setup({ harness: blocking() });
    await b.lane.command({ type: 'input', sessionKey: 's1', input: agentInput('b'), mode: 'queue' });
    await until(() => bodies(b.events(), 'turn.started').length === 1);
    expect(await b.lane.command({ type: 'interrupt', sessionKey: 's1', origin: agentOrigin })).toEqual({ ok: true });
    await until(() => bodies(b.events(), 'turn.completed').length === 1);
    expect(bodies(b.events(), 'turn.completed')[0]).toMatchObject({ status: 'interrupted', end: { reason: 'interrupted', by: 'agent' } });
  });

  it('the host stops it itself (a run deadline): by host, whoever the interrupt is issued as #HC-11', async () => {
    const { lane, events } = setup({ harness: blocking() });
    await lane.command({ type: 'input', sessionKey: 's1', input: input('a', { id: 'a' }), mode: 'queue' });
    await until(() => bodies(events(), 'turn.started').length === 1);
    expect(await lane.command({ type: 'interrupt', sessionKey: 's1', origin: origin('fake:alice'), cancelQueue: true }, { stopBy: 'host' })).toEqual({ ok: true });
    await until(() => bodies(events(), 'turn.completed').length === 1);
    expect(bodies(events(), 'turn.completed')[0]).toMatchObject({ status: 'interrupted', end: { reason: 'interrupted', by: 'host' } });
  });

  it('a turn nobody stopped keeps what the harness said, and nothing when it said nothing #HC-11', async () => {
    const said = setup({
      harness: new FakeHarness(async (t) => {
        t.emit({ t: 'text.snapshot', text: 'done', final: true });
      }),
    });
    await said.lane.command({ type: 'input', sessionKey: 's1', input: input('a', { id: 'a' }), mode: 'queue' });
    await until(() => bodies(said.events(), 'turn.completed').length === 1);
    expect(bodies(said.events(), 'turn.completed')[0]).not.toHaveProperty('end');
  });
});

describe('turn.completed.end: wait notices carry it', () => {
  const closers: (() => void)[] = [];
  afterEach(() => {
    for (const c of closers.splice(0)) c();
  });

  it("a wait's turn notice block has the turn's end #HC-11", async () => {
    const log = new SqliteSessionLog({});
    closers.push(() => log.close());
    const hub = new Hub(log);
    const registry = new WaitRegistry({ db: log.db });
    const waits = new WaitDispatcher({ registry, log, onEvent: (fn) => hub.onEvent(fn), agentOf: () => 'main' });
    waits.start();
    closers.push(() => waits.stop());
    expect(waits.register({ id: 'wt_e', child: { sessionKey: 's' }, waiter: { person: 'me' }, events: ['turn'], until: 'turn', answerBy: 'person', madeBy: 'cli' }).ok).toBe(true);
    waits.kick('wt_e');
    hub.append('s', draft({ t: 'turn.started', turnId: 't1', inputIds: [], replyRoute: null }, { turnId: 't1' }));
    hub.append('s', draft({ t: 'turn.completed', turnId: 't1', status: 'completed', end: { reason: 'limit', limit: 'output' } }, { turnId: 't1' }));
    await until(() => registry.notices('me', { all: true }).length === 1);
    expect(registry.notices('me', { all: true })[0]!.block).toMatchObject({ event: 'turn.completed', status: 'completed', end: { reason: 'limit', limit: 'output' } });
  });
});
