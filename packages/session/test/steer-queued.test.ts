import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { fakeHarnessCaps } from '@agents-io/testkit';
import type { HarnessSession, InputRecord } from '@agents-io/protocol';
import { Hub, Lane, MemorySessionLog, SqliteSessionLog } from '../src/index.js';
import { bodies, input, ManualHarness, origin, policy, setup, until } from './helpers.js';

const allow = async () => true;

async function running() {
  const harness = new ManualHarness({ ...fakeHarnessCaps, steer: 'native', interrupt: true });
  const rules = policy();
  const plan = vi.spyOn(rules, 'plan');
  const env = setup({ harness, policy: rules });
  const send = (record: InputRecord) => env.lane.command({ type: 'input', sessionKey: 's1', input: record, mode: 'queue' });
  await send(input('start', { id: 'first' }));
  await until(() => !!env.hub.snapshot('s1').turn);
  const session = harness.session!;
  const turnId = session.starts[0]!.turnId;
  const steer = vi.fn<NonNullable<HarnessSession['steerQueued']>>().mockResolvedValue('steered');
  Object.assign(session, { steerQueued: steer });
  const selected: InputRecord = { ...input('later', { id: 'selected' }), waitForTurn: true };
  selected.content.push({ type: 'image', mime: 'image/png', ref: 'blob:original' });
  await send(input('before', { id: 'before' }));
  await send(selected);
  await send(input('after', { id: 'after' }));
  const promote = () => env.lane.steerQueued('selected', allow);
  const withdraw = () => env.lane.take((record) => record.inputId === 'selected', 'withdrawn');
  return { ...env, harness, send, session, turnId, steer, selected, promote, withdraw, plan };
}

describe('durable same-turn dispatch', () => {
  it.each(['accepted', 'no receipt', 'declined', 'uncertain'] as const)('records the input before sending a %s steer and never duplicates a possible delivery', async result => {
    const harness = new ManualHarness({ ...fakeHarnessCaps, steer: 'native', interrupt: true });
    const { lane, hub, events } = setup({ harness });
    const send = (id: string, mode: 'queue' | 'steer' | 'interrupt', expectedTurnId?: string) =>
      lane.command({ sessionKey: 's1', type: 'input', input: input(id, { id }), mode, expectedTurnId });
    await send('first', 'queue');
    await until(() => !!hub.snapshot('s1').turn);
    const session = harness.session!;
    const turnId = session.starts[0]!.turnId;
    let inLog = false;
    const dispatch = vi.fn(async () => {
      inLog = bodies(events(), 'input.admitted').some(b => b.inputId === 'more' && b.disposition === 'steer');
      if (result === 'uncertain') throw new Error('reply lost');
      return result === 'declined' ? 'not_steerable' : 'steered';
    });
    const prepare = vi.fn(() => dispatch);
    Object.assign(session, { prepareSteer: prepare });
    Object.assign(harness, { dispatch: 'durable' });
    await send('more', 'steer', turnId);
    expect(prepare).toHaveBeenCalledWith([expect.objectContaining({ inputId: 'more' })], turnId);
    expect(inLog).toBe(true);
    expect(await send('more', 'steer', turnId)).toMatchObject({ disposition: 'duplicate' });
    expect(dispatch).toHaveBeenCalledOnce();
    expect(lane.queued()).toEqual(result === 'declined' ? ['more'] : []);
    expect(hub.snapshot('s1').queued).toEqual(lane.queued());
    if (result === 'declined') {
      expect(bodies(events(), 'input.admitted').at(-1)).toMatchObject({ inputId: 'more', disposition: 'queued', queuedWhy: 'harness' });
    }
    Reflect.deleteProperty(harness, 'dispatch');
    session.complete(turnId, result === 'accepted' ? ['first', 'more'] : ['first']);
    await until(() => bodies(events(), 'turn.completed').length === 1);
    if (result === 'declined') {
      await until(() => session.starts.length === 2);
      expect(session.starts[1]!.inputs.map(i => i.inputId)).toEqual(['more']);
    } else {
      expect(session.starts).toHaveLength(1);
      expect(bodies(events(), 'input.rejected').flatMap(b => b.inputIds)).toEqual(result === 'accepted' ? [] : ['more']);
    }
  });

  it('allows a same-id retry when prepareSteer rolled back before writing the outbox', async () => {
    const harness = new ManualHarness({ ...fakeHarnessCaps, steer: 'native', interrupt: true });
    const { lane, hub, events } = setup({ harness });
    await lane.command({ type: 'input', sessionKey: 's1', input: input('first'), mode: 'queue' });
    await until(() => !!hub.snapshot('s1').turn);
    const session = harness.session!;
    const send = () => lane.command({ type: 'input', sessionKey: 's1', input: input('more', { id: 'more' }), mode: 'steer' });
    const dispatch = vi.fn(async () => 'steered');
    const prepareSteer = vi.fn(() => dispatch).mockImplementationOnce(() => { throw new Error('rolled back'); });
    Object.assign(session, { prepareSteer });
    Object.assign(harness, { dispatch: 'durable' });
    await expect(send()).rejects.toThrow('rolled back');
    expect(bodies(events(), 'input.admitted').filter(b => b.inputId === 'more')).toHaveLength(0);
    expect(await send()).toMatchObject({ disposition: 'steer' });
    expect(dispatch).toHaveBeenCalledOnce();
  });

  it.each(['steered', 'not_steerable', 'unconfirmed'] as const)('owns a durable promotion exactly once across recovery: %s', async state => {
    const { harness, session, turnId, events, promote, lane, hub, steer } = await running();
    Object.assign(harness, { dispatch: 'durable' });
    let committed = false;
    const send = vi.fn(async () => {
      const snap = hub.snapshot('s1');
      committed = !snap.queued.includes('selected') && !snap.steering?.length &&
        bodies(events(), 'input.admitted').at(-1)?.disposition === 'steer';
      return state;
    });
    const prepareSteer = vi.fn(() => send).mockImplementationOnce(() => { throw new Error('rollback'); });
    Object.assign(session, { prepareSteer });
    await expect(promote()).rejects.toThrow('rollback');
    expect(hub.snapshot('s1').queued).toEqual(['before', 'selected', 'after']);
    expect(send).not.toHaveBeenCalled();
    const refused = state === 'not_steerable';
    expect(await promote()).toBe(refused ? 'queued' : state === 'steered' ? 'steered' : 'not_queued');
    expect(steer).not.toHaveBeenCalled();
    expect(send).toHaveBeenCalledOnce();
    expect(committed).toBe(true);
    const waiting = refused ? ['before', 'selected', 'after'] : ['before', 'after'];
    expect(lane.queued()).toEqual(waiting);
    expect(hub.snapshot('s1').queued).toEqual(waiting);
    for (const log of [new MemorySessionLog(), new SqliteSessionLog({ path: ':memory:' })]) {
      try {
        for (const e of events()) log.append('s1', e);
        const restored = new Hub(log);
        const next = new ManualHarness();
        const rebooted = new Lane({ sessionKey: 's1', harness: next, hub: restored, policy: policy() });
        expect(await rebooted.restoreQueued()).toEqual(waiting);
        await rebooted.settleLeftover();
        await until(() => !!next.session?.starts.length);
        const all = log.read('s1', 0);
        const rejected = bodies(all, 'input.rejected').flatMap(b => b.inputIds);
        expect(rejected.includes('selected')).toBe(!refused);
        expect(bodies(all, 'turn.completed').find(b => b.turnId === turnId)?.status).toBe('ambiguous');
        expect(next.session!.starts[0]!.inputs.map(i => i.inputId)).toEqual(refused ? ['before', 'selected', 'after'] : ['before', 'after']);
      } finally {
        if (log instanceof SqliteSessionLog) log.close();
      }
    }
  });

  it('keeps a tool-boundary input withdrawn by the idle watchdog #HC-8', async () => {
    const harness = new ManualHarness({ ...fakeHarnessCaps, steer: 'tool_boundary' });
    const { lane, hub } = setup({ harness });
    const submit = (id: string, mode: 'queue' | 'steer') => lane.command({ type: 'input', sessionKey: 's1', input: input(id, { id }), mode });
    await submit('first', 'queue');
    await until(() => !!hub.snapshot('s1').turn);
    const session = harness.session!;
    const { turnId } = session.starts[0]!;
    Object.assign(harness, { dispatch: 'durable' });
    Object.assign(session, { prepareSteer: () => async () => 'steered' });
    await submit('withdrawn', 'steer');
    Reflect.deleteProperty(harness, 'dispatch');
    session.push({ t: 'input.consumed', inputIds: ['first'], turnId }, { turnId });
    session.push({ t: 'turn.completed', turnId, status: 'failed', error: { code: 'idle_timeout', retryable: false } }, { turnId });
    await until(() => session.starts.length === 2);
    expect(session.starts[1]!.inputs.map(i => i.inputId)).toEqual(['withdrawn']);
  });

  it('queues Stop & send for a changed turn without interrupting the successor', async () => {
    const harness = new ManualHarness({ ...fakeHarnessCaps, steer: 'native', interrupt: true });
    const { lane, hub, events } = setup({ harness });
    await lane.command({ type: 'input', sessionKey: 's1', input: input('first'), mode: 'queue' });
    await until(() => !!hub.snapshot('s1').turn);
    const session = harness.session!;
    const result = await lane.command({ type: 'input', sessionKey: 's1', input: input('change', { id: 'change' }), mode: 'interrupt', expectedTurnId: 'earlier' });
    expect(result).toMatchObject({ disposition: 'queued' });
    expect(session.interrupts).toEqual([]);
    expect(bodies(events(), 'input.admitted').at(-1)).toMatchObject({ inputId: 'change', queuedWhy: 'turn_changed' });
  });
});

describe('promote one admission #IN-1 #IN-2 #IN-5', () => {
  it('reopens SQLite before and after acknowledgment without restoring the reserved input #RS-6', async () => {
    const { events, promote } = await running();
    expect(await promote()).toBe('steered');
    const directory = mkdtempSync(join(tmpdir(), 'queued-steer-'));
    try {
      for (const pending of [true, false]) {
        const path = join(directory, `${pending}.sqlite`);
        const log = new SqliteSessionLog({ path });
        for (const event of events()) {
          log.append('s1', event);
          if (pending && event.body.t === 'notice' && event.body.queueSteer?.pending) break;
        }
        log.close();
        const restored = new SqliteSessionLog({ path });
        try {
          const hub = new Hub(restored);
          const lane = new Lane({ sessionKey: 's1', harness: new ManualHarness(), hub, policy: policy() });
          expect(await lane.restoreQueued()).toEqual(['before', 'after']);
          expect(hub.snapshot('s1').attention?.reasons).toContainEqual(expect.objectContaining({ kind: 'queued', inputIds: ['before', 'after'] }));
          expect(await lane.steerQueued('selected', allow)).toBe('not_queued');
        } finally {
          restored.close();
        }
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('retains the hold on an unconsumed next-turn retry and enforces the ordinary retry limit #IN-2', async () => {
    const { session, turnId, events, selected } = await running();
    session.complete(turnId, ['first']);
    await until(() => session.starts.length === 2);
    session.complete(session.starts[1]!.turnId, ['before', 'after']);
    await until(() => session.starts.length === 3);
    expect(session.starts[2]!.inputs).toEqual([selected]);
    expect(bodies(events(), 'input.admitted').at(-1)).toMatchObject({ disposition: 'queued', queuedWhy: 'asked', input: selected });
    session.complete(session.starts[2]!.turnId, []);
    await until(() => bodies(events(), 'input.rejected').length === 1);
    expect(session.starts).toHaveLength(3);
  });

  it('serializes repeat and withdrawal, replays before consumption and never reruns a promotion #IN-1 #IN-5', async () => {
    const { session, turnId, steer, selected, promote, withdraw, lane, events } = await running();
    expect(await Promise.all([promote(), promote(), withdraw()])).toEqual(['steered', 'not_queued', []]);
    expect(steer).toHaveBeenCalledExactlyOnceWith([selected], turnId);
    expect(lane.queued()).toEqual(['before', 'after']);
    expect(bodies(events(), 'input.consumed')).toEqual([]);
    const replay = new Hub(new MemorySessionLog());
    for (const event of events()) replay.append('s1', event);
    const reopened = new Lane({ sessionKey: 's1', harness: new ManualHarness(), hub: replay, policy: policy() });
    expect(await reopened.restoreQueued()).toEqual(['before', 'after']);
    session.complete(turnId, ['first']);
    await until(() => session.starts.length === 2);
    expect(session.starts[1]!.inputs.map((record) => record.inputId)).toEqual(['before', 'after']);
    expect(bodies(events(), 'input.rejected')).toMatchObject([{ inputIds: ['selected'] }]);
  });

  it('leaves order intact on refusal or plan failure; withdrawal wins the race #IN-1 #CT-1', async () => {
    const { lane, promote, steer, withdraw, plan, selected, events } = await running();
    plan.mockImplementationOnce(() => { throw Error('plan failed'); });
    expect(await promote()).toBe('queued');
    plan.mockResolvedValueOnce({ harness: 'fake', model: 'm', profile: 'restricted' });
    expect(await promote()).toBe('queued');
    expect(steer).not.toHaveBeenCalled();
    steer.mockResolvedValueOnce('stale');
    expect(await promote()).toBe('queued');
    expect(lane.queued()).toEqual(['before', 'selected', 'after']);
    expect(await Promise.all([withdraw(), promote()])).toEqual([[selected], 'not_queued']);
    expect(bodies(events(), 'input.rejected')).toEqual([]);
    expect(steer).toHaveBeenCalledTimes(1);
  });

  it('does not promote a command, another principal, or across Stop #CT-1 #CT-2', async () => {
    const { lane, send, steer, session, promote, turnId } = await running();
    await send({ ...input('/command', { id: 'cmd' }), channelContext: { nativeCommand: true } });
    await send(input('foreign', { id: 'foreign', principal: 'fake:bob' }));
    for (const id of ['cmd', 'foreign']) expect(await lane.steerQueued(id, allow)).toBe('queued');
    await lane.command({ sessionKey: 's1', type: 'interrupt', origin: origin('fake:alice') });
    expect(await promote()).toBe('queued');
    expect(steer).not.toHaveBeenCalled();
    expect(session.interrupts).toEqual([turnId]);
    session.complete(turnId, ['first'], 'interrupted');
    await until(() => session.starts.length === 2);
    expect(session.starts[1]!.inputs.map((record) => record.inputId)).toEqual(['before', 'selected', 'after']);
  });

  it('reserves before dispatch; lost acknowledgment cannot replay, late consumption settles once #RS-6 #IN-1', async () => {
    const { lane, promote, session, turnId, steer, events } = await running();
    steer.mockRejectedValueOnce(Error('timeout'));
    expect(await promote()).toBe('not_queued');
    expect(await promote()).toBe('not_queued');
    expect(bodies(events(), 'input.admitted')).toHaveLength(4);
    const replay = new Hub(new MemorySessionLog());
    for (const event of events()) replay.append('s1', event);
    const reopened = new Lane({ sessionKey: 's1', harness: new ManualHarness(), hub: replay, policy: policy() });
    expect(await reopened.restoreQueued()).toEqual(['before', 'after']);
    expect(bodies(replay.log.read('s1', 0), 'input.rejected')).toMatchObject([{ inputIds: ['selected'], reason: 'steer_unconfirmed' }]);
    session.complete(turnId, ['first', 'selected']);
    await until(() => session.starts.length === 2);
    expect(bodies(events(), 'input.admitted').at(-1)).toMatchObject({ disposition: 'steer', inputId: 'selected' });
    expect(bodies(events(), 'input.rejected')).toEqual([]);
    expect(lane.queued()).toEqual([]);
  });
});

describe('editing the live input queue', () => {
  it('holds across completion and accepts one atomic edit with the original ID, sender, attachment and order', async () => {
    const { session, turnId, lane, promote, selected, events, hub } = await running();
    const inputId = 'selected';
    const previous = lane.queued();
    const ids = ['selected', 'after', 'before'];
    expect(await lane.manageQueue({ action: 'order', inputIds: ids, previous }, allow)).toEqual({ status: 'ok' });
    expect(hub.snapshot('s1').queued).toEqual(ids);
    expect(await lane.manageQueue({ action: 'order', inputIds: ids, previous }, allow)).toEqual({ status: 'conflict' });
    const r = await lane.manageQueue({ action: 'begin', inputId }, allow);
    expect(r.text).toBe('later');
    expect(await lane.manageQueue({ action: 'begin', inputId }, allow)).toEqual({ status: 'locked' });
    expect(await promote()).toBe('queued');
    expect(await lane.manageQueue({ action: 'save', inputId, lease: 'other', text: 'no' }, allow)).toEqual({ status: 'conflict' });
    session.complete(turnId, ['first']);
    await until(() => !hub.snapshot('s1').turn);
    expect(session.starts).toHaveLength(1);
    const save = { action: 'save' as const, inputId, lease: r.lease!, text: 'revised' };
    expect(await lane.manageQueue(save, async (_i, changed) => !changed)).toEqual({ status: 'gone' });
    expect(await lane.manageQueue({ action: 'renew', inputId, lease: r.lease! }, allow)).toMatchObject({ status: 'ok' });
    expect(await lane.manageQueue(save, allow)).toEqual({ status: 'ok' });
    await until(() => session.starts.length === 2);
    const sent = session.starts[1]!.inputs;
    expect(sent.map(x => x.inputId)).toEqual(ids);
    expect(sent[0]).toEqual({ ...selected, content: [{ type: 'text', text: 'revised' }, selected.content[1]] });
    expect(JSON.stringify(events())).not.toContain(r.lease);
    expect(await lane.manageQueue(save, allow)).toEqual({ status: 'gone' });
  });

  it('restores pause, edited contents and order from both replay paths without counting edits as starts', async () => {
    const { lane, events, session, turnId } = await running();
    const ids = ['after', 'selected', 'before'];
    await lane.manageQueue({ action: 'pause', inputIds: ids }, allow);
    await lane.manageQueue({ action: 'order', inputIds: ids, previous: lane.queued() }, allow);
    for (const text of ['first edit', 'final edit']) {
      const r = await lane.manageQueue({ action: 'begin', inputId: 'selected' }, allow);
      await lane.manageQueue({ action: 'save', inputId: 'selected', lease: r.lease!, text }, allow);
    }
    session.complete(turnId, ['first']);
    await until(() => events().some(e => e.body.t === 'turn.completed'));
    for (const log of [new MemorySessionLog(), new SqliteSessionLog({ path: ':memory:' })]) {
      try {
        const restored = new Hub(log);
        for (const event of events()) restored.append('s1', event);
        const harness = new ManualHarness();
        const again = new Lane({ sessionKey: 's1', harness, hub: restored, policy: policy() });
        expect(await again.restoreQueued()).toEqual(ids);
        expect(harness.session?.starts.length ?? 0).toBe(0);
        if (log instanceof SqliteSessionLog) expect(log.inputMeta('s1', ['selected']).get('selected')?.queueAdmissions).toBe(1);
        await again.manageQueue({ action: 'resume', inputIds: ids }, allow);
        await until(() => !!harness.session?.starts.length);
        const inputs = harness.session!.starts[0]!.inputs;
        expect(inputs.map(r => r.inputId)).toEqual(ids);
        expect(inputs[1]!.content[0]).toEqual({ type: 'text', text: 'final edit' });
      } finally { if (log instanceof SqliteSessionLog) log.close(); }
    }
  });

  it('wakes after the last renewal expires and never publishes a half-saved edit', async () => {
    const { lane, hub, session, turnId, events } = await running();
    const inputId = 'before';
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    try {
      const edit = await lane.manageQueue({ action: 'begin', inputId }, allow);
      const append = hub.append.bind(hub);
      const fail = vi.spyOn(hub, 'append').mockImplementation((key, draft) => {
        if (draft.body.t === 'input.admitted' && draft.body.edited) throw new Error('write failed');
        return append(key, draft);
      });
      await expect(lane.manageQueue({ action: 'save', inputId, lease: edit.lease!, text: 'uncommitted' }, allow)).rejects.toThrow('write failed');
      fail.mockRestore();
      expect(JSON.stringify(events())).not.toContain('uncommitted');
      await vi.advanceTimersByTimeAsync(60_000);
      const renewed = await lane.manageQueue({ action: 'renew', inputId, lease: edit.lease! }, allow);
      session.complete(turnId, ['first']);
      await vi.advanceTimersByTimeAsync(119_999);
      expect(hub.snapshot('s1').turn).toBeNull();
      expect(session.starts).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(renewed.until! - Date.now() + 1);
      expect(session.starts[1]!.inputs[0]!.content[0]).toEqual({ type: 'text', text: 'before' });
    } finally { vi.useRealTimers(); }
  });

  it('does not cross another sender or batch an edited message while the editor is away', async () => {
    const { lane, session, turnId, withdraw } = await running();
    const own = async (i: InputRecord) => i.inputId !== 'selected';
    expect(await lane.manageQueue({ action: 'order', previous: lane.queued(), inputIds: ['after', 'before', 'selected'] }, own)).toEqual({ status: 'gone' });
    expect(await lane.manageQueue({ action: 'order', previous: ['before', 'after'], inputIds: ['after', 'before'] }, own)).toEqual({ status: 'ok' });
    expect(lane.queued()).toEqual(['after', 'selected', 'before']);
    await lane.manageQueue({ action: 'begin', inputId: 'selected' }, allow);
    session.complete(turnId, ['first']);
    await until(() => session.starts.length === 2);
    expect(session.starts[1]!.inputs.map(r => r.inputId)).toEqual(['after']);
    await withdraw();
    session.complete(session.starts[1]!.turnId, ['after']);
    await until(() => session.starts.length === 3);
    expect(session.starts[2]!.inputs.map(r => r.inputId)).toEqual(['before']);
  });
});
