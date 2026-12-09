import { afterEach, describe, expect, it, vi } from 'vitest';
import type { LaneOptions } from '../src/lane.js';
import { ManualHarness, bodies, draft, input, setup, until } from './helpers.js';

/*
 * IN-10: every turn the session runs that the lane did not start (a delegation, the agent going on by
 * itself, one typed in its terminal) holds the queue like the lane's own; a refusal before anything
 * was typed (`agent_blocked`, retryable) is no turn: it ends `not_started` and its inputs stay queued
 * until the agent is free or they are withdrawn, however long that takes.
 */

const pane = (origin?: 'pane') => ({
  input: 'pane',
  answers: 'screen',
  interrupt: 'keys',
  fidelity: 'transcript',
  where: 'herdr w1:p9',
  note: 'messages are typed into herdr w1:p9 as you',
  ...(origin ? { origin } : {}),
});
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const refusal = { code: 'agent_blocked', retryable: true, message: 'herdr w1:p9: it is working' };

/** An observed session whose harness is open (a first turn ran), and a turn typed in its terminal open. */
async function observed(o: Partial<LaneOptions> = {}, origin?: 'pane') {
  const harness = new ManualHarness();
  const env = setup({ harness, observable: true, ...o });
  env.hub.append('s1', draft({ t: 'session.bound', nativeId: 'm_x/u1', observe: pane(origin) }));
  await env.lane.command({ type: 'input', sessionKey: 's1', input: input('first'), mode: 'queue' });
  await until(() => harness.session !== undefined && harness.session.starts.length === 1);
  const s = harness.session!;
  s.complete(s.starts[0]!.turnId, [s.starts[0]!.inputs[0]!.inputId]);
  await until(() => bodies(env.events(), 'turn.completed').length === 1);
  return { ...env, s };
}

describe('the lane holds its queue for turns it did not start (IN-10)', () => {
  afterEach(() => vi.useRealTimers());

  it('a turn typed in the terminal holds the queue: an input is admitted queued and starts no turn until that turn ends #IN-10', async () => {
    const { lane, s, events } = await observed();
    s.push({ t: 'turn.started', turnId: 'o:p-1', inputIds: [], replyRoute: null, initiator: 'foreign' }, { turnId: 'o:p-1' });
    await until(() => bodies(events(), 'turn.started').length === 2);
    const i = input('while it works');
    expect(await lane.command({ type: 'input', sessionKey: 's1', input: i, mode: 'queue' })).toMatchObject({ ok: true, disposition: 'queued' });
    // Asked to steer: nobody here owns a turn typed in the terminal; it waits all the same.
    const j = input('and this');
    expect(await lane.command({ type: 'input', sessionKey: 's1', input: j, mode: 'steer' })).toMatchObject({ ok: true, disposition: 'queued' });
    await sleep(60);
    expect(s.starts).toHaveLength(1);
    expect(lane.queued()).toEqual([i.inputId, j.inputId]);
    s.push({ t: 'turn.completed', turnId: 'o:p-1', status: 'completed' }, { turnId: 'o:p-1' });
    await until(() => s.starts.length === 2);
    expect(s.starts[1]!.inputs.map((x) => x.inputId)).toEqual([i.inputId, j.inputId]);
  });

  it('the agent saying it is idle ends the hold of a turn typed in the terminal whose end was not seen #IN-10', async () => {
    const { lane, s, events } = await observed();
    s.push({ t: 'turn.started', turnId: 'o:p-1', inputIds: [], replyRoute: null, initiator: 'foreign' }, { turnId: 'o:p-1' });
    await sleep(20);
    const i = input('later');
    expect(await lane.command({ type: 'input', sessionKey: 's1', input: i, mode: 'queue' })).toMatchObject({ ok: true, disposition: 'queued' });
    await sleep(40);
    expect(s.starts).toHaveLength(1);
    s.push({ t: 'session.state', state: 'idle' });
    await until(() => s.starts.length === 2);
    expect(s.starts[1]!.inputs.map((x) => x.inputId)).toEqual([i.inputId]);
    // Its end, coming after all, is recorded as a turn not the lane's: the lane's own turn goes on.
    s.push({ t: 'turn.completed', turnId: 'o:p-1', status: 'completed' }, { turnId: 'o:p-1' });
    await sleep(30);
    expect(lane.queued()).toEqual([]);
    s.complete(s.starts[1]!.turnId, [i.inputId]);
    await until(() => bodies(events(), 'input.consumed').length === 2);
    expect(bodies(events(), 'turn.completed').slice(-1)[0]).toMatchObject({ turnId: s.starts[1]!.turnId, status: 'completed' });
  });

  it('an observed turn whose end is never seen holds the queue at most blockedRetryMs: then the queue tries, and the executor refuses or types #IN-10', async () => {
    const { lane, s } = await observed({ blockedRetryMs: 150 });
    s.push({ t: 'turn.started', turnId: 'o:p-1', inputIds: [], replyRoute: null, initiator: 'foreign' }, { turnId: 'o:p-1' });
    await sleep(20);
    const i = input('later');
    await lane.command({ type: 'input', sessionKey: 's1', input: i, mode: 'queue' });
    await sleep(60);
    expect(s.starts).toHaveLength(1);
    await until(() => s.starts.length === 2, 1000);
  });

  it('after the turn typed in the terminal ends, the held input is delivered exactly once #IN-10 #IN-1', async () => {
    const { lane, s, events } = await observed();
    s.push({ t: 'turn.started', turnId: 'o:p-1', inputIds: [], replyRoute: null, initiator: 'foreign' }, { turnId: 'o:p-1' });
    await sleep(20);
    const i = input('once');
    await lane.command({ type: 'input', sessionKey: 's1', input: i, mode: 'queue' });
    await sleep(40);
    expect(s.starts).toHaveLength(1);
    s.push({ t: 'turn.completed', turnId: 'o:p-1', status: 'completed' }, { turnId: 'o:p-1' });
    // The agent also says it is idle: no second delivery.
    s.push({ t: 'session.state', state: 'idle' });
    await until(() => s.starts.length === 2);
    s.complete(s.starts[1]!.turnId, [i.inputId]);
    s.push({ t: 'session.state', state: 'idle' });
    await sleep(60);
    expect(s.starts.filter((x) => x.inputs.some((y) => y.inputId === i.inputId))).toHaveLength(1);
    expect(bodies(events(), 'input.consumed').filter((b) => b.t === 'input.consumed' && b.inputIds.includes(i.inputId))).toHaveLength(1);
    expect(lane.queued()).toEqual([]);
  });

  for (const origin of [undefined, 'pane'] as const) {
    it(`a refusal before typing (${origin ?? 'observed'}) is no failed turn: it ends not_started and the input stays queued, past 15 minutes and many refusals #IN-10`, async () => {
      vi.useFakeTimers({ toFake: ['Date'] });
      const { lane, s, events } = await observed({ blockedRetryMs: 10 * 60_000 }, origin);
      const i = input('please fix it');
      await lane.command({ type: 'input', sessionKey: 's1', input: i, mode: 'queue' });
      for (let k = 1; k <= 4; k += 1) {
        await until(() => s.starts.length === k + 1);
        expect(s.starts[k]!.inputs[0]!.inputId).toBe(i.inputId);
        const turnId = s.starts[k]!.turnId;
        s.push({ t: 'turn.completed', turnId, status: 'failed', error: refusal }, { turnId });
        await until(() => bodies(events(), 'turn.completed').length === k + 1);
        // Held: nothing more is tried until the agent is free (or blockedRetryMs, here far away).
        await sleep(30);
        expect(s.starts).toHaveLength(k + 1);
        // An input sent meanwhile waits behind it.
        if (k === 1) expect(await lane.command({ type: 'input', sessionKey: 's1', input: input('meanwhile'), mode: 'queue' })).toMatchObject({ ok: true, disposition: 'queued' });
        vi.setSystemTime(Date.now() + 5 * 60_000);
        s.push({ t: 'session.state', state: 'idle' });
      }
      await until(() => s.starts.length === 6);
      const ended = bodies(events(), 'turn.completed').slice(1);
      expect(ended).toHaveLength(4);
      for (const b of ended) expect(b).toMatchObject({ status: 'not_started', error: refusal });
      expect(ended.some((b) => b.t === 'turn.completed' && b.end !== undefined)).toBe(false);
      expect(bodies(events(), 'input.rejected')).toEqual([]);
      // Each refusal says the input waits again (the held marker): queued, with the refusal's reason on its turn.
      const requeued = bodies(events(), 'input.admitted').filter((b) => b.t === 'input.admitted' && b.inputId === i.inputId);
      expect(requeued.map((b) => b.t === 'input.admitted' && b.disposition)).toEqual(['new_turn', 'queued', 'queued', 'queued', 'queued']);
      // Free at last: it runs (with the one sent meanwhile, same sender and route), once.
      s.complete(s.starts[5]!.turnId, s.starts[5]!.inputs.map((x) => x.inputId));
      await until(() => bodies(events(), 'turn.completed').length === 6);
      expect(bodies(events(), 'turn.completed').slice(-1)[0]).toMatchObject({ status: 'completed' });
      expect(s.starts[5]!.inputs).toHaveLength(2);
      expect(lane.queued()).toEqual([]);
    });
  }

  it('without an idle signal the held queue tries again after blockedRetryMs, and holds again if refused #IN-10', async () => {
    const { lane, s, events } = await observed({ blockedRetryMs: 80 }, 'pane');
    const i = input('hi');
    await lane.command({ type: 'input', sessionKey: 's1', input: i, mode: 'queue' });
    for (let k = 1; k <= 3; k += 1) {
      await until(() => s.starts.length === k + 1);
      const turnId = s.starts[k]!.turnId;
      s.push({ t: 'turn.completed', turnId, status: 'failed', error: refusal }, { turnId });
    }
    await until(() => s.starts.length === 5);
    expect(bodies(events(), 'input.rejected')).toEqual([]);
    expect(s.starts.slice(1).every((x) => x.inputs[0]!.inputId === i.inputId)).toBe(true);
  });

  it('a held input withdrawn is never delivered #IN-10 #IN-1', async () => {
    const { lane, s, events } = await observed({ blockedRetryMs: 10 * 60_000 });
    const i = input('never mind');
    await lane.command({ type: 'input', sessionKey: 's1', input: i, mode: 'queue' });
    // Refused twice (held between): still queued.
    for (const k of [1, 2]) {
      await until(() => s.starts.length === k + 1);
      s.push({ t: 'turn.completed', turnId: s.starts[k]!.turnId, status: 'failed', error: refusal }, { turnId: s.starts[k]!.turnId });
      await until(() => bodies(events(), 'turn.completed').length === k + 1);
      if (k === 1) s.push({ t: 'session.state', state: 'idle' });
    }
    await until(() => lane.queued().length === 1);
    expect(await lane.take((x) => x.inputId === i.inputId, 'withdrawn')).toHaveLength(1);
    expect(bodies(events(), 'input.cancelled')).toEqual([{ t: 'input.cancelled', inputIds: [i.inputId], reason: 'withdrawn' }]);
    s.push({ t: 'session.state', state: 'idle' });
    await sleep(60);
    expect(s.starts).toHaveLength(3);
    // The next input starts a turn of its own.
    const j = input('next');
    await lane.command({ type: 'input', sessionKey: 's1', input: j, mode: 'queue' });
    await until(() => s.starts.length === 4);
    expect(s.starts[3]!.inputs.map((x) => x.inputId)).toEqual([j.inputId]);
  });

  it('a refusal after the paste (not retryable) is a failed turn: the input is rejected with the reason on its route, never typed again #IN-10', async () => {
    const { lane, s, events } = await observed();
    const i = input('pasted');
    await lane.command({ type: 'input', sessionKey: 's1', input: i, mode: 'queue' });
    await until(() => s.starts.length === 2);
    const turnId = s.starts[1]!.turnId;
    s.push({ t: 'turn.completed', turnId, status: 'failed', error: { ...refusal, retryable: false, message: 'our message was pasted but not sent' } }, { turnId });
    await until(() => bodies(events(), 'input.rejected').length === 1);
    expect(bodies(events(), 'turn.completed').slice(-1)[0]).toMatchObject({ status: 'failed' });
    expect(bodies(events(), 'input.rejected')[0]).toMatchObject({ inputIds: [i.inputId], reason: 'agent_blocked: our message was pasted but not sent', replyRoute: i.replyRoute });
  });
});
