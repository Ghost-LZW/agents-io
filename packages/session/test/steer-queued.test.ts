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
  return { ...env, send, session, turnId, steer, selected, promote, withdraw, plan };
}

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
