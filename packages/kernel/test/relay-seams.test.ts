import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Type } from '@sinclair/typebox';
import {
  HOST_EVENT_FRAME_TYPES,
  HostEventFrame,
  KEEPER_PROTOCOL_VERSION,
  OwnerByRule,
  ScheduleView,
  TimerChangeEvent,
  TimersChanged,
  check,
  errors,
  type HostSlotsStatus,
  type KernelContext,
  type ModuleManifest,
  type Origin,
  type RequestBy,
  type RequestChangeEvent,
  type SlotsChanged,
  type TimerChangeEvent as TimerChangeEventType,
  type TimersChanged as TimersChangedType,
} from '@agents-io/protocol';
import {
  FinalFiringError,
  Hub,
  ListenManager,
  ScheduleDispatcher,
  ScheduleRegistry,
  SelfWakeLimitError,
  SqliteSessionLog,
  buildResumeHint,
  type ListenTimerChange,
  type ScheduleChange,
} from '@agents-io/session';
import { FakeChannel, FakeHarness } from '@agents-io/testkit';
import { LocalClient } from '../src/client.js';
import { resolveConfig } from '../src/config.js';
import { coreRegistries } from '../src/core.js';
import { Gateway } from '../src/gateway.js';
import { ModuleRegistry } from '../src/modules.js';
import { readTokenFile, tokenPath } from '../src/token.js';
import { cleanups, tmp, until } from './helpers.js';

const OWNER_BY: RequestBy = { tenant: 't-owner', user: 'u-owner' };

function ownerOrigin(by: RequestBy | null = OWNER_BY, principal = { id: 'fake:alice', labels: ['owner'] }): Origin {
  return {
    kind: 'human',
    principal,
    evidence: 'platform_signed',
    via: 'module:relay',
    adapter: 'relay',
    ...(by !== null ? { by } : {}),
  };
}

function peerOrigin(id = 'external:peer-1', labels: string[] = ['external']): Origin {
  return {
    kind: 'peer',
    principal: { id, labels },
    evidence: 'device_only',
    via: 'module:relay',
    adapter: 'relay',
  };
}

function sampleSlotsStatus(overrides: Partial<HostSlotsStatus> = {}): HostSlotsStatus {
  return {
    keeperVersion: '0.1.0',
    keeperProtocol: KEEPER_PROTOCOL_VERSION,
    keeperPid: process.pid,
    keeperRestartNeeded: false,
    state: 'steady',
    activeSlot: 'a',
    currentSymlink: 'a',
    dbMinReaderVersion: 1,
    slots: {
      a: { version: '0.1.0', schemaVersion: 3, minReaderVersion: 1, stagedAt: 1_700_000_000_000 },
    },
    failed: [],
    ...overrides,
  };
}

async function startRelayGateway(opts: {
  rawOwnerBy?: unknown;
  slotsStatus?: () => HostSlotsStatus | undefined;
  backends?: Record<string, { history?: boolean }>;
  maxConsecutiveSelfWakes?: number;
  now?: () => number;
  harness?: FakeHarness;
  dirPrefix?: string;
} = {}) {
  const dir = tmp(opts.dirPrefix ?? 'aio-relay-');
  let ctx!: KernelContext;
  const relayMod: ModuleManifest<{ ownerBy?: unknown }> = {
    id: 'relay',
    kind: 'feature',
    needs: ['kernel:timers', 'kernel:slots'],
    config: {
      section: 'relay',
      defaultEnabled: false,
      schema: { ownerBy: Type.Optional(Type.Array(OwnerByRule)) },
      resolve: (raw) => ({ ...(raw.ownerBy !== undefined ? { ownerBy: raw.ownerBy } : {}) }),
    },
    setup(kernel) {
      ctx = kernel;
      return {};
    },
  };
  const base = coreRegistries();
  const registries = {
    ...base,
    moduleRegistry: new ModuleRegistry([...base.moduleRegistry.modules.map((m) => m.manifest), relayMod]),
  };
  const raw: Record<string, unknown> = {
    dataDir: dir,
    cwd: dir,
    policy: {
      owners: ['fake:alice'],
      timerMinSeconds: 0,
      maxConsecutiveSelfWakes: opts.maxConsecutiveSelfWakes ?? 5,
    },
    local: { principal: 'me' },
    relay: {
      enabled: true,
      ...(opts.rawOwnerBy !== undefined ? { ownerBy: opts.rawOwnerBy } : {}),
    },
    ...(opts.backends ? { backends: opts.backends } : {}),
  };
  const config = {
    ...resolveConfig(raw, { env: {}, baseDir: dir, cwd: dir, ...registries }),
    socketPath: join(dir, 'run', 'aio.sock'),
  };
  const gw = await Gateway.start({
    config,
    ...registries,
    harness: opts.harness ?? new FakeHarness(),
    channels: [{ adapter: new FakeChannel('fake') }],
    ...(opts.slotsStatus ? { slotsStatus: opts.slotsStatus } : {}),
    ...(opts.now ? { reachListen: { now: opts.now } } : {}),
    logger: () => {},
  });
  cleanups.push(() => gw.stop().then(() => undefined));
  return { dir, config, gw, k: () => ctx };
}

it('checks raw ownerBy before any turn eligibility or promotion lookup #ID-10 #IN-11', async () => {
  const { k } = await startRelayGateway({ rawOwnerBy: [OWNER_BY] });
  const { steerStatus, steerQueued } = k().lanes;
  const by = { ...OWNER_BY, workspace: 'desk' };
  const refuses = [
    ownerOrigin(null), ownerOrigin({ ...by, user: 'guest' }), ownerOrigin({ ...by, tenant: 'elsewhere' }),
    ownerOrigin({ ...by, via: 'link:home' }), ownerOrigin({ ...by, user: 'link:stable' }),
    ownerOrigin(by, { id: 'fake:guest', labels: ['owner'] }), peerOrigin('fake:alice', ['owner']),
  ];
  for (const actor of refuses) {
    await expect(steerStatus!('s:closed', 'visible', actor, () => true)).rejects.toThrow('invalid steer origin');
    await expect(steerQueued!('s:closed', 'held', actor, async () => true, 'visible')).rejects.toThrow('invalid steer origin');
  }
  const mapped = ownerOrigin(by);
  expect(await steerStatus!('s:closed', 'visible', mapped, () => true)).toEqual({ now: false, inputIds: [] });
  expect(await steerQueued!('s:closed', 'held', mapped, async () => true, 'visible')).toBe('not_queued');
  await expect(steerQueued!('s:closed', 'held', mapped, async () => true, '')).rejects.toThrow('expectedTurnId');
});

describe('Seam B1: TimerChangeEvent & TimersChanged protocol schemas', () => {
  it('registers timers.changed in HOST_EVENT_FRAME_TYPES and validates all timer & schedule variants #PR-1', () => {
    expect(HOST_EVENT_FRAME_TYPES).toContain('timers.changed');

    const sampleTimer = {
      id: 'lt_abc123',
      target: 's:main',
      fireAt: 1_700_000_060_000,
      note: 'follow up',
      state: 'armed' as const,
      createdAt: 1_700_000_000_000,
      madeBy: 'session:s:main',
    };
    const sampleSchedule = {
      id: 'sc_1',
      when: { everyMinutes: 10 },
      action: 'turn',
      target: { sessionKey: 's:main' },
      text: 'check status',
      createdBy: 'host:ctrl',
      createdAt: 1_700_000_000_000,
      nextAt: 1_700_000_600_000,
    };

    for (const action of ['added', 'paused', 'resumed', 'cancelled', 'fired', 'expired'] as const) {
      const ev: TimerChangeEventType = {
        kind: 'timer',
        action,
        timerId: sampleTimer.id,
        sessionKey: sampleTimer.target,
        timer: sampleTimer,
        ts: 1_700_000_000_000,
      };
      expect(errors(TimerChangeEvent, ev)).toEqual([]);
      const frame: TimersChangedType = { v: 1, type: 'timers.changed', ...ev };
      expect(errors(TimersChanged, frame)).toEqual([]);
      expect(errors(HostEventFrame, frame)).toEqual([]);
    }

    for (const action of ['put', 'paused', 'resumed', 'removed', 'fired', 'updated'] as const) {
      const ev: TimerChangeEventType = {
        kind: 'schedule',
        action,
        scheduleId: sampleSchedule.id,
        sessionKey: 's:main',
        ...(action !== 'removed' ? { schedule: sampleSchedule } : {}),
        ts: 1_700_000_000_000,
      };
      expect(errors(TimerChangeEvent, ev)).toEqual([]);
      const frame: TimersChangedType = { v: 1, type: 'timers.changed', ...ev };
      expect(errors(TimersChanged, frame)).toEqual([]);
      expect(errors(HostEventFrame, frame)).toEqual([]);
    }

    expect(check(TimerChangeEvent, { kind: 'timer', action: 'bogus', timerId: 'lt_1', sessionKey: 's:1', ts: 1 })).toBe(false);
    expect(check(TimersChanged, { v: 1, type: 'timers.changed', kind: 'schedule', action: 'added', scheduleId: 'sc_1', ts: 1 })).toBe(false);
  });
});

describe('Seam B1: ListenManager post-commit onTimerChange & rollback safety', () => {
  it('emits every timer lifecycle transition post-commit and never emits phantom fired on Hub.batch rollback or SelfWakeLimitError #WN-3', async () => {
    const log = new SqliteSessionLog(':memory:');
    cleanups.push(() => log.close());
    const hub = new Hub(log);

    let clock = 1_000_000;
    const changes: ListenTimerChange[] = [];
    let attempt = 0;
    let deliveryMode: 'rollback_then_commit' | 'drop' | 'defer' | 'commit' = 'rollback_then_commit';

    const mgr = new ListenManager({
      db: log.db,
      now: () => clock,
      limits: { minTimerDelayMs: 0, maxConsecutiveSelfWakes: 2 },
      mayDeliverDirect: (target) => target === 's:hosted' || target === 's:drop' || target === 's:limit',
      onDeliverTimer: (_item, timer, markDelivered) => {
        if (timer.target === 's:drop') {
          return { settled: 'dropped', reason: 'session_ended' };
        }
        if (deliveryMode === 'defer') return 'deferred';
        if (deliveryMode === 'rollback_then_commit') {
          attempt++;
          if (attempt === 1) {
            // Simulate Hub.batch rolling back AFTER markDelivered() ran inside the same SQLite tx.
            expect(() =>
              hub.batch(() => {
                hub.append(timer.target, {
                  ts: clock,
                  level: 'detail',
                  audience: 'status',
                  durability: 'durable',
                  body: { t: 'notice', code: 'other', message: 'uncommitted' },
                });
                expect(markDelivered()).toBe(1);
                throw new Error('simulated batch failure');
              }),
            ).toThrow('simulated batch failure');
            throw new Error('simulated batch failure');
          }
          hub.batch(() => {
            expect(markDelivered()).toBe(1);
          });
          return 'delivered';
        }
        hub.batch(() => {
          markDelivered();
        });
        return 'delivered';
      },
      onTimerChange: (ev) => changes.push(ev),
    });
    cleanups.push(() => mgr.close());
    mgr.start();

    // 1. add -> dedup (no duplicate event) -> pause -> pause no-op -> resume -> cancel -> cancel no-op
    const added = mgr.addTimer({ target: 's:hosted', delayMs: 5_000, note: 't1', madeBy: 'owner:alice', clientId: 'cid-1' });
    expect(added.ok).toBe(true);
    if (!added.ok) return;
    const dedup = mgr.addTimer({ target: 's:hosted', delayMs: 5_000, note: 't1', madeBy: 'owner:alice', clientId: 'cid-1' });
    expect(dedup.ok).toBe(true);
    mgr.pauseTimer(added.timer.id, 'owner');
    mgr.pauseTimer(added.timer.id, 'owner'); // no-op
    mgr.resumeTimer(added.timer.id);
    mgr.cancelTimer(added.timer.id);
    mgr.cancelTimer(added.timer.id); // no-op

    expect(changes.map((c) => c.action)).toEqual(['added', 'paused', 'resumed', 'cancelled']);
    expect(changes.every((c) => c.timerId === added.timer.id && c.sessionKey === 's:hosted')).toBe(true);
    changes.length = 0;

    // 2. Hub.batch rollback after markDelivered() -> ZERO phantom 'fired' events; retry commits -> ONE 'fired' event!
    const tRollback = mgr.addTimer({ target: 's:hosted', delayMs: 1_000, note: 'rollback test', madeBy: 'owner:alice' });
    expect(tRollback.ok).toBe(true);
    if (!tRollback.ok) return;
    changes.length = 0;

    clock += 2_000;
    mgr.fireDueTimers();
    await mgr.idle();
    // First attempt rolled back inside Hub.batch -> deferred, ZERO 'fired' emitted!
    expect(changes).toEqual([]);
    expect(mgr.getTimer(tRollback.timer.id)?.deliveredAt).toBeUndefined();

    // Retry succeeds and commits Hub.batch -> exactly ONE 'fired' event emitted post-commit!
    mgr.retryDeferred();
    await mgr.idle();
    expect(changes.map((c) => ({ action: c.action, timerId: c.timerId, deliveredAt: c.timer?.deliveredAt }))).toEqual([
      { action: 'fired', timerId: tRollback.timer.id, deliveredAt: clock },
    ]);
    changes.length = 0;

    // 3. Direct markDelivered inside rolled-back Hub.batch -> never emits 'fired'
    deliveryMode = 'defer';
    const tDirect = mgr.addTimer({ target: 's:hosted', delayMs: 1_000, note: 'direct batch', madeBy: 'owner:alice' });
    expect(tDirect.ok).toBe(true);
    if (!tDirect.ok) return;
    changes.length = 0;
    clock += 2_000;
    const firedItems = mgr.fireDueTimers();
    await mgr.idle();
    expect(firedItems).toHaveLength(1);
    expect(changes).toEqual([]);
    expect(() =>
      hub.batch(() => {
        expect(mgr.markDelivered([firedItems[0]!.id], clock, false)).toBe(1);
        throw new Error('direct rollback');
      }),
    ).toThrow('direct rollback');
    expect(changes).toEqual([]);

    // 4. markTargetDead settles pending fired timer item -> 'expired'
    mgr.markTargetDead('s:hosted');
    expect(changes).toHaveLength(1);
    expect(changes[0]).toMatchObject({
      action: 'expired',
      timerId: tDirect.timer.id,
      sessionKey: 's:hosted',
      timer: { deliveryError: 'session_ended' },
    });
    changes.length = 0;

    // 5. Phase-2 { settled: 'dropped' } -> 'expired' (never 'fired')
    deliveryMode = 'commit';
    const tDrop = mgr.addTimer({ target: 's:drop', delayMs: 1_000, note: 'drop me', madeBy: 'owner:alice' });
    expect(tDrop.ok).toBe(true);
    if (!tDrop.ok) return;
    changes.length = 0;
    clock += 2_000;
    mgr.fireDueTimers();
    await mgr.idle();
    expect(changes.map((c) => ({ action: c.action, timerId: c.timerId, err: c.timer?.deliveryError }))).toEqual([
      { action: 'expired', timerId: tDrop.timer.id, err: 'session_ended' },
    ]);
    changes.length = 0;

    // 6. SelfWakeLimitError / maxConsecutiveSelfWakes auto-pause -> 'paused' (never phantom 'fired' for blocked timers)
    // Seed streak = 1 (max = 2), arm 3 self-set timers: first fires (streak->2), second & third auto-pause!
    mgr.recordSelfWake('s:limit');
    const s1 = mgr.addTimer({ target: 's:limit', delayMs: 1_000, note: 'self 1', madeBy: 'session:s:limit' });
    const s2 = mgr.addTimer({ target: 's:limit', delayMs: 1_000, note: 'self 2', madeBy: 'session:s:limit' });
    const s3 = mgr.addTimer({ target: 's:limit', delayMs: 5_000, note: 'self 3', madeBy: 'session:s:limit' });
    expect(s1.ok && s2.ok && s3.ok).toBe(true);
    if (!s1.ok || !s2.ok || !s3.ok) return;
    changes.length = 0;

    clock += 2_000;
    mgr.fireDueTimers();
    await mgr.idle();

    expect(changes.filter((c) => c.action === 'fired').map((c) => c.timerId)).toEqual([s1.timer.id]);
    expect(changes.filter((c) => c.action === 'paused').map((c) => c.timerId).sort()).toEqual([s2.timer.id, s3.timer.id].sort());
    for (const ev of changes.filter((c) => c.action === 'paused')) {
      expect(ev.timer?.pauseReason).toBe('self_wake_limit');
      expect(ev.timer?.state).toBe('paused');
    }

    // Also verify explicit SelfWakeLimitError thrown inside onDeliverTimer emits ZERO 'fired', only 'paused'.
    const log2 = new SqliteSessionLog(':memory:');
    cleanups.push(() => log2.close());
    const hub2 = new Hub(log2);
    const changes2: ListenTimerChange[] = [];
    let clock2 = 2_000_000;
    const mgr2 = new ListenManager({
      db: log2.db,
      now: () => clock2,
      limits: { minTimerDelayMs: 0, maxConsecutiveSelfWakes: 1 },
      mayDeliverDirect: () => true,
      onDeliverTimer: (_item, _timer, markDelivered) => {
        // Bump streak to limit right before markDelivered() inside Hub.batch so markDelivered throws SelfWakeLimitError!
        try {
          hub2.batch(() => {
            mgr2.incrementSelfWakeStreakInTx('s:race', clock2);
            markDelivered();
          });
          return 'delivered';
        } catch (err) {
          if (err instanceof SelfWakeLimitError) return { paused: 'self_wake_limit' };
          throw err;
        }
      },
      onTimerChange: (ev) => changes2.push(ev),
    });
    cleanups.push(() => mgr2.close());
    mgr2.start();
    const tRace = mgr2.addTimer({ target: 's:race', delayMs: 1_000, note: 'race', madeBy: 'session:s:race' });
    expect(tRace.ok).toBe(true);
    if (!tRace.ok) return;
    changes2.length = 0;
    clock2 += 2_000;
    mgr2.fireDueTimers();
    await mgr2.idle();
    expect(changes2.map((c) => c.action)).toEqual(['paused']);
    expect(changes2[0]!.timer?.pauseReason).toBe('self_wake_limit');
  });

  it('never emits premature phantom fired in Phase 1 for delayMs: 0 or overdue resume before mgr.start() on hosted targets #WN-3', async () => {
    const log = new SqliteSessionLog(':memory:');
    cleanups.push(() => log.close());
    const hub = new Hub(log);

    let clock = 5_000_000;
    const changes: ListenTimerChange[] = [];
    const mgr = new ListenManager({
      db: log.db,
      now: () => clock,
      limits: { minTimerDelayMs: 0, maxConsecutiveSelfWakes: 5 },
      mayDeliverDirect: (target) => target === 's:pre-commit' || target === 's:pre-drop',
      onDeliverTimer: (_item, timer, markDelivered) => {
        if (timer.target === 's:pre-drop') {
          return { settled: 'dropped', reason: 'session_ended' };
        }
        hub.batch(() => {
          expect(markDelivered()).toBe(1);
        });
        return 'delivered';
      },
      onTimerChange: (ev) => changes.push(ev),
    });
    cleanups.push(() => mgr.close());

    // Intentionally NOT calling mgr.start() yet (mirrors Gateway Step 9 before Step 10).
    const tCommit = mgr.addTimer({ target: 's:pre-commit', delayMs: 0, note: 'immediate commit', madeBy: 'owner:alice' });
    const tDrop = mgr.addTimer({ target: 's:pre-drop', delayMs: 0, note: 'immediate drop', madeBy: 'owner:alice' });
    const tPaused = mgr.addTimer({ target: 's:pre-commit', delayMs: 500, note: 'overdue resume', madeBy: 'owner:alice' });
    expect(tCommit.ok && tDrop.ok && tPaused.ok).toBe(true);
    if (!tCommit.ok || !tDrop.ok || !tPaused.ok) return;

    mgr.pauseTimer(tPaused.timer.id, 'owner');
    clock += 1_000;
    mgr.resumeTimer(tPaused.timer.id);

    // Phase 1 fired all three into pending listen_items, but ZERO phantom 'fired' events may be emitted before Phase 2 runs!
    expect(changes.filter((c) => c.action === 'fired')).toEqual([]);
    expect(changes.map((c) => `${c.timerId}:${c.action}`)).toEqual([
      `${tCommit.timer.id}:added`,
      `${tDrop.timer.id}:added`,
      `${tPaused.timer.id}:added`,
      `${tPaused.timer.id}:paused`,
      `${tPaused.timer.id}:resumed`,
    ]);
    changes.length = 0;

    // Starting ListenManager drains deferred items through Phase 2: committed timers emit post-commit 'fired' with deliveredAt; dropped timer emits only 'expired'.
    mgr.start();
    await mgr.idle();

    expect(changes.filter((c) => c.timerId === tCommit.timer.id)).toMatchObject([
      { action: 'fired', timerId: tCommit.timer.id, timer: { deliveredAt: clock } },
    ]);
    expect(changes.filter((c) => c.timerId === tPaused.timer.id)).toMatchObject([
      { action: 'fired', timerId: tPaused.timer.id, timer: { deliveredAt: clock } },
    ]);
    expect(changes.filter((c) => c.timerId === tDrop.timer.id)).toMatchObject([
      { action: 'expired', timerId: tDrop.timer.id, timer: { deliveryError: 'session_ended' } },
    ]);
  });
});

describe('Seam B1: ScheduleRegistry & ScheduleDispatcher onScheduleChange', () => {
  it('emits put, paused, resumed, fired, one-shot auto-removed, lastFailure updated, and removed post-commit #SC-1', async () => {
    let clock = 1_700_000_000_000;
    const events: ScheduleChange[] = [];
    const registry = new ScheduleRegistry({
      now: () => clock,
      timeZone: 'UTC',
      onScheduleChange: (ev) => events.push(ev),
    });
    cleanups.push(() => registry.close());

    let mode: 'ok' | 'final_fail' | 'transient_fail' = 'ok';
    const dispatcher = new ScheduleDispatcher({
      registry,
      lanes: () => {
        throw new Error('unused');
      },
      toHost: async () => {
        if (mode === 'final_fail') throw new FinalFiringError('host denied');
        if (mode === 'transient_fail') throw new Error('temporary network blip');
      },
      now: () => clock,
      onError: () => {},
    });
    cleanups.push(() => dispatcher.stop());
    dispatcher.start();
    await dispatcher.idle();

    // 1. Recurring schedule: put -> pause -> pause no-op -> resume -> fired -> final failure (updated) -> transient fail (no event) -> recordWakeFailure (updated) -> remove -> remove no-op
    const rec = registry.put({ id: 'sc_rec', when: { everyMinutes: 5 }, action: 'host', text: 'ping' }, 'host:ctrl');
    expect(events.map((e) => ({ action: e.action, id: e.scheduleId }))).toEqual([{ action: 'put', id: rec.id }]);
    events.length = 0;

    dispatcher.pause(rec.id, 'owner');
    dispatcher.pause(rec.id, 'owner'); // no-op
    dispatcher.resume(rec.id);
    expect(events.map((e) => e.action)).toEqual(['paused', 'resumed']);
    expect(events[0]!.schedule?.paused).toBe(true);
    expect(events[1]!.schedule?.paused).toBeUndefined();
    events.length = 0;

    // Fire recurring schedule
    clock += 5 * 60_000 + 1;
    await dispatcher.tick();
    expect(events.map((e) => e.action)).toEqual(['fired']);
    expect(events[0]!.schedule?.lastFiredAt).toBe(clock);
    events.length = 0;

    // Final failure on recurring schedule updates lastFailure -> 'updated'
    mode = 'final_fail';
    clock += 5 * 60_000 + 1;
    await dispatcher.tick();
    expect(events.map((e) => e.action)).toEqual(['updated']);
    expect(events[0]!.schedule?.lastFailure?.reason).toBe('host denied');
    events.length = 0;

    // Transient failure -> retries later, emits ZERO events
    mode = 'transient_fail';
    clock += 5 * 60_000 + 1;
    await dispatcher.tick();
    expect(events).toEqual([]);

    // Post-admission wake failure -> 'updated'
    expect(registry.recordWakeFailure(rec.id, clock + 999, clock + 1000, 'start_failed')).toBe(true);
    expect(events.map((e) => e.action)).toEqual(['updated']);
    expect(events[0]!.schedule?.lastFailure?.reason).toBe('start_failed');
    events.length = 0;

    // Remove existing -> 'removed'; remove missing -> no-op
    expect(registry.remove(rec.id)).toBe(true);
    expect(registry.remove(rec.id)).toBe(false);
    expect(events).toEqual([{ action: 'removed', scheduleId: rec.id, ts: clock }]);
    events.length = 0;

    // 2. One-shot schedule: put -> expired resume fails (no event) -> fire -> 'fired' then auto-'removed'
    mode = 'ok';
    const one = registry.put({ id: 'sc_once', when: { at: clock + 60_000 }, action: 'host', text: 'once' }, 'host:ctrl');
    expect(events.map((e) => e.action)).toEqual(['put']);
    events.length = 0;

    clock += 60_001;
    await dispatcher.tick();
    expect(events.map((e) => e.action)).toEqual(['fired', 'removed']);
    expect(events[0]!.schedule?.nextAt).toBeNull();
    expect(events[1]!.schedule).toBeUndefined();
    expect(registry.get(one.id)).toBeUndefined();
    events.length = 0;

    // Resume of expired paused one-shot throws ScheduleError('expired') and emits nothing
    const exp = registry.put({ id: 'sc_exp', when: { at: clock + 1_000 }, action: 'host', text: 'exp' }, 'host:ctrl');
    dispatcher.pause(exp.id, 'owner');
    events.length = 0;
    clock += 5_000;
    expect(() => dispatcher.resume(exp.id)).toThrow(/no upcoming firing time/);
    expect(events).toEqual([]);

    // 3. One-shot schedule with an earlier kept failure strips stale lastFailure when retry fires on restart
    let keptMode: 'keep_fail' | 'ok' = 'keep_fail';
    const keptEvents: ScheduleChange[] = [];
    const keptReg = new ScheduleRegistry({
      now: () => clock,
      timeZone: 'UTC',
      onScheduleChange: (ev) => keptEvents.push(ev),
    });
    cleanups.push(() => keptReg.close());

    const disp1 = new ScheduleDispatcher({
      registry: keptReg,
      lanes: () => {
        throw new Error('unused');
      },
      toHost: async () => {
        if (keptMode === 'keep_fail') throw new FinalFiringError('peer module off', { keep: true });
      },
      now: () => clock,
      onError: () => {},
    });
    disp1.start();
    await disp1.idle();
    const keptOne = keptReg.put({ id: 'sc_kept_once', when: { at: clock + 1_000 }, action: 'host', text: 'retry once' }, 'host:ctrl');
    keptEvents.length = 0;
    clock += 2_000;
    await disp1.tick();
    expect(keptEvents.map((e) => e.action)).toEqual(['updated']);
    expect(keptEvents[0]!.schedule?.lastFailure?.reason).toBe('peer module off');
    disp1.stop();
    keptEvents.length = 0;

    // Simulate restart past LATE_MS: new dispatcher retries the kept one-shot and succeeds -> fired event must NOT carry stale lastFailure!
    keptMode = 'ok';
    clock += 120_000;
    const disp2 = new ScheduleDispatcher({
      registry: keptReg,
      lanes: () => {
        throw new Error('unused');
      },
      toHost: async () => {},
      now: () => clock,
      onError: () => {},
    });
    cleanups.push(() => disp2.stop());
    disp2.start();
    await disp2.idle();
    expect(keptEvents.map((e) => e.action)).toEqual(['fired', 'removed']);
    expect(keptEvents[0]!.schedule?.id).toBe(keptOne.id);
    expect(keptEvents[0]!.schedule?.nextAt).toBeNull();
    expect(keptEvents[0]!.schedule?.lastFiredAt).toBe(clock);
    expect(keptEvents[0]!.schedule?.lastFailure).toBeUndefined();
    expect(keptEvents[1]!.schedule).toBeUndefined();
  });
});

describe('Seam B1: Gateway timers.changed optIn, LocalClient.onTimersChanged, and KernelContext.timers.onChange', () => {
  it('enforces OPT_INS host-role gating (PB-1/PB-7), ID-10 origin checks, ScheduleView mapping, defensive cloning, and listener isolation #ID-10 #PB-1 #PB-7', async () => {
    let clock = 1_700_000_000_000;
    const { config, gw, k } = await startRelayGateway({
      rawOwnerBy: [OWNER_BY],
      backends: { alpha: {} },
      now: () => clock,
    });
    const hostToken = readTokenFile(tokenPath(config.socketPath));

    // Seed a hosted session so timers can be armed and fired on it.
    const cli = await LocalClient.connect(config.socketPath);
    cleanups.push(() => cli.close());
    await cli.input('s:main', 'seed');
    await until(() => gw.hub.log.read('s:main', 0).some((e) => e.body.t === 'turn.completed'));

    // 1. Host-role connection WITH optIn: ['timers'] receives timers.changed frames.
    const cHost = await LocalClient.connect(config.socketPath);
    cleanups.push(() => cHost.close());
    const hostFrames: TimersChangedType[] = [];
    cHost.onTimersChanged((f) => hostFrames.push(f));
    const hHost = await cHost.hello({ token: hostToken, name: 'ctrl', consumer: 'c1', optIn: ['timers'] });
    expect(hHost.host).toBe(true);
    expect(hHost.optIn).toContain('timers');

    // 2. Non-host connection (host token, no consumer/callouts) asking optIn: ['timers'] gets optIn: [] and zero frames.
    const cNonHost = await LocalClient.connect(config.socketPath);
    cleanups.push(() => cNonHost.close());
    const nonHostFrames: TimersChangedType[] = [];
    cNonHost.onTimersChanged((f) => nonHostFrames.push(f));
    const hNonHost = await cNonHost.hello({ token: hostToken, name: 'observer', optIn: ['timers'] });
    expect(hNonHost.host).toBe(false);
    expect(hNonHost.optIn).toEqual([]);

    // 3. Backend read-write (PB-1) and read-only (PB-7) connections asking optIn: ['timers'] get optIn: [] and zero frames.
    const rwKey = await cHost.backendsKey('alpha', 'issue', 'readwrite');
    const roKey = await cHost.backendsKey('alpha', 'issue', 'read');
    const cRw = await LocalClient.connect(config.socketPath);
    const cRo = await LocalClient.connect(config.socketPath);
    cleanups.push(() => cRw.close(), () => cRo.close());
    const rwFrames: TimersChangedType[] = [];
    const roFrames: TimersChangedType[] = [];
    cRw.onTimersChanged((f) => rwFrames.push(f));
    cRo.onTimersChanged((f) => roFrames.push(f));
    const hRw = await cRw.hello({ token: rwKey.key!, name: 'alpha-rw', optIn: ['timers'] });
    const hRo = await cRo.hello({ token: roKey.key!, name: 'alpha-ro', optIn: ['timers'] });
    expect(hRw.optIn).toEqual([]);
    expect(hRo.optIn).toEqual([]);

    // 4. ID-10 refusals on KernelContext.timers.onChange
    const timers = k().timers!;
    expect(typeof timers.onChange).toBe('function');
    expect(() => timers.onChange!(peerOrigin(), () => {})).toThrow(/requires an owner origin|refused origin/);
    expect(() => timers.onChange!(ownerOrigin(null), () => {})).toThrow(/requires origin\.by matching ownerBy/);
    expect(() => timers.onChange!(ownerOrigin({ tenant: 't-other', user: 'u-owner' }), () => {})).toThrow(/does not match ownerBy/);
    expect(() => timers.onChange!(ownerOrigin({ ...OWNER_BY, via: 'link:peer-hub' }), () => {})).toThrow(/through a link never has owner standing/);
    expect(() => timers.onChange!(ownerOrigin({ tenant: 't-owner', user: 'link:peer:u-owner' }), () => {})).toThrow(/through a link never has owner standing/);
    expect(() => timers.onChange!(ownerOrigin(OWNER_BY, { id: 'fake:bob', labels: ['owner'] }), () => {})).toThrow(/not one of policy\.owners/);
    expect(() => timers.onChange!(ownerOrigin(OWNER_BY, { id: 'fake:alice', labels: [] }), () => {})).toThrow(/must carry the owner label/);
    expect(() => timers.onChange!(ownerOrigin(), 'not-a-fn' as never)).toThrow(/takes a listener function/);

    // 4b. Direct Gateway.onTimerChange defense-in-depth rejects peer, agent, and non-owner origins
    const unauthorizedEvents: TimerChangeEventType[] = [];
    const unsubPeerDirect = gw.onTimerChange(peerOrigin(), (ev) => unauthorizedEvents.push(ev));
    const unsubNonOwnerDirect = gw.onTimerChange(
      ownerOrigin(OWNER_BY, { id: 'fake:bob', labels: [] }),
      (ev) => unauthorizedEvents.push(ev),
    );
    const unsubAgentDirect = gw.onTimerChange(
      { kind: 'agent', principal: { id: 'fake:alice', labels: ['owner'] }, evidence: 'local', via: 'session:s:main', adapter: 'local' },
      (ev) => unauthorizedEvents.push(ev),
    );
    cleanups.push(unsubPeerDirect, unsubNonOwnerDirect, unsubAgentDirect);

    // 5. Throwing listener isolation + defensive cloning + unsubscribe
    const modEventsA: TimerChangeEventType[] = [];
    const modEventsB: TimerChangeEventType[] = [];
    const unsubThrow = timers.onChange!(ownerOrigin(), () => {
      throw new Error('boom listener');
    });
    const unsubA = timers.onChange!(ownerOrigin(), (ev) => {
      // Mutate delivered object to verify defensive cloning protects subscriber B.
      if (ev.kind === 'timer' && ev.timer) ev.timer.note = 'MUTATED';
      if (ev.kind === 'schedule' && ev.schedule) ev.schedule.text = 'MUTATED';
      modEventsA.push(ev);
    });
    const unsubB = timers.onChange!(ownerOrigin(), (ev) => {
      modEventsB.push(ev);
    });

    // Trigger timer lifecycle: add -> pause -> resume -> cancel
    const t1 = await timers.add('s:main', { delayMs: 60_000, note: 'check build' });
    await timers.pause(ownerOrigin(), t1.id, 'timer');
    await timers.resume(ownerOrigin(), t1.id, 'timer');
    await timers.cancelAs(ownerOrigin(), t1.id, 'timer');

    // Trigger schedule lifecycle: put -> pause -> resume -> remove
    const sc = await gw.putSchedule(ownerOrigin(), {
      id: 'sc_mod',
      when: { everyMinutes: 10 },
      action: 'turn',
      target: { sessionKey: 's:main' },
      text: 'standup check',
    });
    expect(sc.ok).toBe(true);
    await timers.pause(ownerOrigin(), 'sc_mod', 'schedule');
    await timers.resume(ownerOrigin(), 'sc_mod', 'schedule');
    await timers.cancelAs(ownerOrigin(), 'sc_mod', 'schedule');

    // Verify subscriber B received unmutated copies despite throwing listener & subscriber A mutating its copy!
    expect(modEventsB.map((e) => `${e.kind}:${e.action}`)).toEqual([
      'timer:added',
      'timer:paused',
      'timer:resumed',
      'timer:cancelled',
      'schedule:put',
      'schedule:paused',
      'schedule:resumed',
      'schedule:removed',
    ]);
    expect(modEventsB[0]!.kind === 'timer' && modEventsB[0]!.timer?.note).toBe('check build');
    const scPut = modEventsB[4]!;
    expect(scPut.kind).toBe('schedule');
    if (scPut.kind === 'schedule') {
      expect(scPut.schedule?.text).toBe('standup check');
      expect(errors(ScheduleView, scPut.schedule)).toEqual([]);
    }

    // Host opted-in connection received all 8 schema-valid timers.changed frames; non-host & backends received 0!
    await until(() => hostFrames.length >= 8);
    expect(hostFrames.map((f) => `${f.kind}:${f.action}`)).toEqual([
      'timer:added',
      'timer:paused',
      'timer:resumed',
      'timer:cancelled',
      'schedule:put',
      'schedule:paused',
      'schedule:resumed',
      'schedule:removed',
    ]);
    for (const f of hostFrames) {
      expect(errors(TimersChanged, f)).toEqual([]);
      expect(errors(HostEventFrame, f)).toEqual([]);
    }
    expect(nonHostFrames).toEqual([]);
    expect(rwFrames).toEqual([]);
    expect(roFrames).toEqual([]);
    expect(unauthorizedEvents).toEqual([]);

    // Non-'turn' schedule with empty target.sessionKey omits sessionKey on TimerChangeSchedule (minLength: 1 safe)
    const emptyKeyEvs: TimerChangeEventType[] = [];
    const unsubEmptyKey = timers.onChange!(ownerOrigin(), (ev) => emptyKeyEvs.push(ev));
    cleanups.push(unsubEmptyKey);
    const hostEmpty = await gw.putSchedule(ownerOrigin(), {
      id: 'sc_host_empty_key',
      when: { everyMinutes: 15 },
      action: 'host',
      target: { sessionKey: '' },
      text: 'host ping',
    });
    expect(hostEmpty.ok).toBe(true);
    const emptyPut = emptyKeyEvs.find((e) => e.kind === 'schedule' && e.scheduleId === 'sc_host_empty_key');
    expect(emptyPut).toBeDefined();
    expect(emptyPut && 'sessionKey' in emptyPut).toBe(false);
    expect(errors(TimerChangeEvent, emptyPut)).toEqual([]);
    await timers.cancelAs(ownerOrigin(), 'sc_host_empty_key', 'schedule');
    unsubEmptyKey();
    await until(() => hostFrames.length >= 10);
    hostFrames.length = 0;

    // Unsubscribe stops further notifications
    unsubThrow();
    unsubA();
    unsubB();
    const beforeCount = modEventsB.length;
    const t2 = await timers.add('s:main', { delayMs: 60_000, note: 'after unsub' });
    expect(modEventsB.length).toBe(beforeCount);
    await until(() => hostFrames.length >= 1);
    expect(hostFrames[0]!.kind === 'timer' && hostFrames[0]!.timerId).toBe(t2.id);

    // Host connection WITHOUT optIn: ['timers'] receives zero timers.changed frames after takeover.
    const cNoOpt = await LocalClient.connect(config.socketPath);
    cleanups.push(() => cNoOpt.close());
    const noOptFrames: TimersChangedType[] = [];
    cNoOpt.onTimersChanged((f) => noOptFrames.push(f));
    const hNoOpt = await cNoOpt.hello({ token: hostToken, name: 'ctrl2', consumer: 'c1', takeover: true });
    expect(hNoOpt.host).toBe(true);
    await timers.cancelAs(ownerOrigin(), t2.id, 'timer');
    await new Promise((r) => setTimeout(r, 50));
    expect(noOptFrames).toEqual([]);
  });

  it('emits WN-9 timer.undeliverable owner feed notice and timer:expired when session_ended drops a pending fired timer via markTargetDead #WN-9', async () => {
    let clock = 1_700_000_000_000;
    const { config, gw, k } = await startRelayGateway({
      rawOwnerBy: [OWNER_BY],
      now: () => clock,
      dirPrefix: 'aio-mark-dead-notice-',
    });

    const cli = await LocalClient.connect(config.socketPath);
    cleanups.push(() => cli.close());
    await cli.input('s:ending', 'seed');
    await until(() => gw.hub.log.read('s:ending', 0).some((e) => e.body.t === 'turn.completed'));

    const timers = k().timers!;
    const timerEvs: TimerChangeEventType[] = [];
    const unsub = timers.onChange!(ownerOrigin(), (ev) => timerEvs.push(ev));
    cleanups.push(unsub);

    const armed = await timers.add('s:ending', { delayMs: 1_000, note: 'check after exit' });
    timerEvs.length = 0;

    // Defer Phase-2 delivery so the fired timer stays pending in listen_items when session_ended arrives.
    gw.listen.stop();
    clock += 2_000;
    const firedItems = gw.listen.manager.fireDueTimers();
    expect(firedItems).toHaveLength(1);
    // No premature phantom 'fired' emitted while stopped!
    expect(timerEvs).toEqual([]);

    // Session ends -> hub.onEvent triggers KernelListen.markTargetDead('s:ending').
    gw.hub.append('s:ending', {
      ts: clock,
      level: 'detail',
      audience: 'status',
      durability: 'durable',
      visibility: 'operators',
      body: { t: 'notice', code: 'session_ended', message: 'session exited' },
    });

    // 1. TimerChangeEvent reports 'expired' with deliveryError: 'session_ended' (never 'fired').
    expect(timerEvs).toHaveLength(1);
    expect(timerEvs[0]).toMatchObject({
      kind: 'timer',
      action: 'expired',
      timerId: armed.id,
      sessionKey: 's:ending',
      timer: { deliveryError: 'session_ended' },
    });

    // 2. WN-9 timer.undeliverable owner feed notice was emitted once for the dropped timer.
    const feed = await cli.noticesRead({ limit: 50 });
    const matching = feed.notices.filter(
      (n) => n.source === 'notice' && n.block.code === 'timer.undeliverable' && n.eventId === `timer_undeliverable:${armed.id}`,
    );
    expect(matching).toHaveLength(1);
    expect(matching[0]!.block.text).toContain('session_ended');
    expect(matching[0]!.block.text).toContain('check after exit');
  });
});

describe('Seam B2: KernelContext.slots read + change seam', () => {
  it('exposes slots outside keeper (undefined before first sync), returns defensive clones, notifies on updateSlotsStatus, isolates throwing listeners, and unsubscribes cleanly #TS-10', async () => {
    // 1. Standalone gateway (no slotsStatus): KernelContext.slots is still exposed so modules can subscribe pre-sync.
    const off = await startRelayGateway({ rawOwnerBy: [OWNER_BY], dirPrefix: 'aio-slots-seam-off-' });
    const slotsOff = off.k().slots;
    expect(slotsOff).toBeDefined();
    expect(slotsOff!.status()).toBeUndefined();

    const preSync: HostSlotsStatus[] = [];
    const unsubPre = slotsOff!.onChange((s) => preSync.push(s));
    const firstSync = sampleSlotsStatus({ state: 'prewarming' });
    off.gw.updateSlotsStatus(firstSync);
    expect(preSync).toEqual([firstSync]);
    expect(slotsOff!.status()).toEqual(firstSync);
    unsubPre();

    // 2. Keeper-managed gateway: defensive cloning + listener isolation + host.slotsChanged parity
    let current = sampleSlotsStatus({ state: 'steady' });
    const on = await startRelayGateway({
      rawOwnerBy: [OWNER_BY],
      slotsStatus: () => current,
      dirPrefix: 'aio-slots-seam-on-',
    });
    const slotsOn = on.k().slots!;
    const read1 = slotsOn.status()!;
    expect(read1).toEqual(current);
    // Mutating returned snapshot must NOT affect subsequent status() reads.
    read1.state = 'degraded';
    read1.failed.push({ version: '9.9.9', at: 1, stage: 'test', reason: 'mutated' });
    expect(slotsOn.status()!.state).toBe('steady');
    expect(slotsOn.status()!.failed).toEqual([]);

    // Connect opted-in host to verify slots.changed fires alongside KernelContext.slots.onChange.
    const cHost = await LocalClient.connect(on.config.socketPath);
    cleanups.push(() => cHost.close());
    const hostSlots: SlotsChanged[] = [];
    cHost.onSlotsChanged((f) => hostSlots.push(f));
    await cHost.hello({
      token: readTokenFile(tokenPath(on.config.socketPath)),
      name: 'ctrl',
      consumer: 'c1',
      optIn: ['slots'],
    });

    const subA: HostSlotsStatus[] = [];
    const subB: HostSlotsStatus[] = [];
    const unsubThrow = slotsOn.onChange(() => {
      throw new Error('slot listener boom');
    });
    const unsubA = slotsOn.onChange((s) => {
      // Mutate received copy to verify listener B and kernel state are isolated.
      s.state = 'degraded';
      s.failed.push({ version: '0.0.0', at: 1, stage: 'mut', reason: 'mut' });
      subA.push(s);
    });
    const unsubB = slotsOn.onChange((s) => {
      subB.push(s);
    });

    const next = sampleSlotsStatus({ state: 'handing_over', activeSlot: 'b' });
    current = next;
    on.gw.updateSlotsStatus(next);

    expect(subA).toHaveLength(1);
    expect(subB).toEqual([next]);
    expect(slotsOn.status()).toEqual(next);
    await until(() => hostSlots.length === 1);
    expect(hostSlots[0]!.status).toEqual(next);

    // Unsubscribe stops further updates.
    unsubThrow();
    unsubA();
    unsubB();
    on.gw.updateSlotsStatus(sampleSlotsStatus({ state: 'steady', activeSlot: 'b', currentSymlink: 'b' }));
    expect(subB).toHaveLength(1);
    await until(() => hostSlots.length === 2);
  });
});

describe('Seam B3: resumeHint on RequestChangeEvent (resolved)', () => {
  it('attaches full resumeHint for owner and title-scrubbed peer-safe hint for non-owner across turned and turnless expired_parked / expired_unparkable, and omits resumeHint on normal resolutions #RQ-7', async () => {
    const { gw, k } = await startRelayGateway({ rawOwnerBy: [OWNER_BY], dirPrefix: 'aio-req-hint-' });
    const reqs = k().requests!;
    const peer = peerOrigin('external:holder-1');

    // Make `peer` the holder of `s:peer` by running one peer-originated turn in `s:peer`.
    const admit = await k().lanes.input('s:peer', {
      inputId: 'seed-peer',
      origin: peer,
      content: [{ type: 'text', text: 'hello' }],
      replyRoute: null,
      channelContext: {},
    });
    expect(admit).toMatchObject({ ok: true });
    await until(() => gw.hub.log.read('s:peer', 0).some((e) => e.body.t === 'turn.completed'));

    const ownerEvs: RequestChangeEvent[] = [];
    const peerEvs: RequestChangeEvent[] = [];
    const unsubOwner = reqs.onChange(ownerOrigin(), (ev) => ownerEvs.push(ev));
    const unsubPeer = reqs.onChange(peer, (ev) => peerEvs.push(ev));
    cleanups.push(unsubOwner, unsubPeer);

    const ts = Date.now();

    // Helper to seed an open request + wait row (turned or turnless) and resolve it.
    const openAndResolve = (args: {
      requestId: string;
      turnId?: string;
      title: string;
      decision: { kind: 'allow_once' } | { kind: 'deny' } | null;
      by: 'timeout' | 'runtime_cancelled' | { kind: 'human'; id: string };
      reason?: string;
    }) => {
      const openedAt = ts;
      const turnKey = args.turnId ?? `idle:${openedAt}`;
      gw.requestWait.upsertOpen({
        sessionKey: 's:peer',
        turnKey,
        requestId: args.requestId,
        kind: 'tool_approval',
        title: args.title,
        openedAt,
        waitingSince: openedAt,
        riskLevel: 'low',
        nextAction: 'expire_park',
        nextActionAt: openedAt + 60_000,
        expiresAt: openedAt + 60_000,
        updatedAt: openedAt,
      });
      gw.hub.append('s:peer', {
        ts: openedAt,
        ...(args.turnId !== undefined ? { turnId: args.turnId } : {}),
        level: 'primary',
        audience: 'status',
        durability: 'durable',
        body: {
          t: 'request.opened',
          requestId: args.requestId,
          kind: 'tool_approval',
          title: args.title,
          risk: {},
          allowedDecisions: ['allow_once', 'deny'],
          defaultDeny: true,
        },
      });
      gw.hub.append('s:peer', {
        ts: openedAt + 1_000,
        ...(args.turnId !== undefined ? { turnId: args.turnId } : {}),
        level: 'primary',
        audience: 'status',
        durability: 'durable',
        body: {
          t: 'request.resolved',
          requestId: args.requestId,
          decision: args.decision,
          by: args.by,
          ...(args.reason !== undefined ? { reason: args.reason } : {}),
        },
      });
    };

    // 1. Turned expired_parked
    openAndResolve({
      requestId: 'req-turned-parked',
      turnId: 'turn-1',
      title: 'Run secret deploy command',
      decision: null,
      by: 'timeout',
      reason: 'expired_parked',
    });

    // 2. Turnless expired_parked (keyed "idle:" + openedAt in request_wait_state)
    openAndResolve({
      requestId: 'req-turnless-parked',
      title: 'Approve private migration',
      decision: null,
      by: 'timeout',
      reason: 'expired_parked',
    });

    // 3. Turned expired_unparkable
    openAndResolve({
      requestId: 'req-turned-unparkable',
      turnId: 'turn-2',
      title: 'Touch confidential token file',
      decision: null,
      by: 'timeout',
      reason: 'expired_unparkable',
    });

    // 4. Turnless expired_unparkable
    openAndResolve({
      requestId: 'req-turnless-unparkable',
      title: 'Rotate internal secret key',
      decision: null,
      by: 'timeout',
      reason: 'expired_unparkable',
    });

    // 5. Normal non-expired resolutions (allow_once and deny) -> MUST omit resumeHint
    openAndResolve({
      requestId: 'req-allowed',
      turnId: 'turn-3',
      title: 'Read README',
      decision: { kind: 'allow_once' },
      by: { kind: 'human', id: 'fake:alice' },
    });
    openAndResolve({
      requestId: 'req-denied',
      turnId: 'turn-3',
      title: 'Delete folder',
      decision: { kind: 'deny' },
      by: { kind: 'human', id: 'fake:alice' },
    });

    const ownerRes = (id: string) => ownerEvs.find((e) => e.type === 'resolved' && e.requestId === id);
    const peerRes = (id: string) => peerEvs.find((e) => e.type === 'resolved' && e.requestId === id);

    // 1. Turned expired_parked
    const o1 = ownerRes('req-turned-parked');
    const p1 = peerRes('req-turned-parked');
    expect(o1 && o1.type === 'resolved' && o1.resumeHint).toBe(buildResumeHint('s:peer', 'Run secret deploy command', false));
    expect(o1 && o1.type === 'resolved' && o1.resumeHint).toContain('Run secret deploy command');
    expect(p1 && p1.type === 'resolved' && p1.resumeHint).toBe(buildResumeHint('s:peer', undefined, false));
    expect(p1 && p1.type === 'resolved' && p1.resumeHint).not.toContain('Run secret deploy command');

    // 2. Turnless expired_parked
    const o2 = ownerRes('req-turnless-parked');
    const p2 = peerRes('req-turnless-parked');
    expect(o2 && o2.type === 'resolved' && o2.resumeHint).toBe(buildResumeHint('s:peer', 'Approve private migration', false));
    expect(o2 && o2.type === 'resolved' && o2.resumeHint).toContain('Approve private migration');
    expect(p2 && p2.type === 'resolved' && p2.resumeHint).toBe(buildResumeHint('s:peer', undefined, false));
    expect(p2 && p2.type === 'resolved' && p2.resumeHint).not.toContain('Approve private migration');

    // 3. Turned expired_unparkable
    const o3 = ownerRes('req-turned-unparkable');
    const p3 = peerRes('req-turned-unparkable');
    expect(o3 && o3.type === 'resolved' && o3.resumeHint).toBe(buildResumeHint('s:peer', 'Touch confidential token file', true));
    expect(p3 && p3.type === 'resolved' && p3.resumeHint).toBe(buildResumeHint('s:peer', undefined, true));
    expect(p3 && p3.type === 'resolved' && p3.resumeHint).not.toContain('Touch confidential token file');

    // 4. Turnless expired_unparkable
    const o4 = ownerRes('req-turnless-unparkable');
    const p4 = peerRes('req-turnless-unparkable');
    expect(o4 && o4.type === 'resolved' && o4.resumeHint).toBe(buildResumeHint('s:peer', 'Rotate internal secret key', true));
    expect(p4 && p4.type === 'resolved' && p4.resumeHint).toBe(buildResumeHint('s:peer', undefined, true));
    expect(p4 && p4.type === 'resolved' && p4.resumeHint).not.toContain('Rotate internal secret key');

    // 5. Normal resolutions omit resumeHint completely
    for (const id of ['req-allowed', 'req-denied']) {
      const o = ownerRes(id);
      const p = peerRes(id);
      expect(o && o.type === 'resolved').toBe(true);
      expect(p && p.type === 'resolved').toBe(true);
      expect(o && 'resumeHint' in o).toBe(false);
      expect(p && 'resumeHint' in p).toBe(false);
    }
  });
});
