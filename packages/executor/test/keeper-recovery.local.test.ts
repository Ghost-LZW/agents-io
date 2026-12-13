import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import {
  KeeperSupervisor, readCurrentSlot, readKeeperState, setCurrentSlot, writeKeeperState, writeSlotMeta,
} from '@agents-io/keeper';
import { EXECUTOR_SLOT_PROFILE } from '../src/slot-profile.js';

vi.mock('node:child_process', async (original) => ({
  ...await original<typeof import('node:child_process')>(), spawn: vi.fn(),
}));

const current = {
  version: '2.0.0', entry: 'main.js', source: 'fake', stagedAt: 1,
  schemaVersion: 1, minReaderVersion: 1, keeperFingerprint: 'fake',
};
const standby = { ...current, version: '1.0.0' };

function syntheticChild(pid: number) {
  const child = Object.assign(new EventEmitter(), { pid, connected: true, send: vi.fn() });
  const serving = {
    t: 'serving' as const, gen: pid - 42000, pid, startedAt: Date.now(), dbMinReaderVersion: 1,
    channels: [], listeners: [], handoverReadyMs: 0,
  };
  vi.mocked(spawn).mockReturnValueOnce(child as unknown as ChildProcess);
  return { child, serving, exit: () => child.emit('exit', null, 'SIGKILL') };
}

function setup(enabled = true) {
  vi.useFakeTimers();
  vi.spyOn(process, 'kill').mockReturnValue(true);
  vi.mocked(spawn).mockReset();
  const active = syntheticChild(42001);
  const first = syntheticChild(42002);
  const second = syntheticChild(42003);
  const retry = syntheticChild(42004);
  const slotsDir = mkdtempSync(join(tmpdir(), 'exec-recovery-'));
  onTestFinished(() => rmSync(slotsDir, { recursive: true, force: true }));
  writeSlotMeta(slotsDir, 'a', current);
  writeSlotMeta(slotsDir, 'b', standby);
  setCurrentSlot(slotsDir, 'a');
  const fatal = vi.fn<(pid: number) => never>();
  const keeper = new KeeperSupervisor({
    slotsDir, profile: EXECUTOR_SLOT_PROFILE, keeperFingerprint: 'fake',
    steadyHealthIntervalMs: 10, healthTimeoutMs: 5, rescueTimeoutMs: 20, rescueQuickCrashCount: 1,
    rollbackDrainTimeoutMs: 10, orphanSigkillWaitMs: 20, readyTimeoutMs: 15,
    stepBackBackoffMs: [10, 20], onRescueExitTimeout: fatal, recoverCurrentAfterRescueTimeout: enabled,
  });
  keeper['keeperState'].served[standby.version] = 1;
  const managed = keeper['spawnSlotChild']('a', current, false);
  keeper['installSteadyChild']('a', current, managed, active.serving);
  const update = () => keeper['handleControl'](
    { cmd: 'update', source: 'fake', sha256: 'invalid' }, { emit: vi.fn(), flushAndCloseForReload: vi.fn() },
  );
  return { keeper, active, first, second, retry, slotsDir, fatal, update };
}

async function exhaust(context = setup(), mixed = false, crash = false) {
  const { active, first, second, keeper, slotsDir } = context;
  if (!crash) await vi.advanceTimersByTimeAsync(35);
  active.exit();
  await vi.advanceTimersByTimeAsync(0);
  if (mixed) first.child.emit('message', first.serving);
  await vi.advanceTimersByTimeAsync(15);
  first.exit();
  await vi.advanceTimersByTimeAsync(25);
  expect(spawn).toHaveBeenCalledTimes(3);
  expect(readKeeperState(slotsDir).pending?.pid).toBe(second.child.pid);
  second.exit();
  await vi.advanceTimersByTimeAsync(0);
  expect(keeper.getStatus().state).toBe('degraded');
  expect(readKeeperState(slotsDir).lastHandover).toMatchObject({
    outcome: 'degraded', reason: expect.stringContaining('timed out after 15ms waiting for daemon startup progress'),
  });
  return context;
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it('recovers only current after cooldown, checks health and keeps the edge spent #TS-8 #TS-9', async () => {
  const { keeper, retry, slotsDir, fatal } = await exhaust();
  await vi.advanceTimersByTimeAsync(29_999);
  expect(spawn).toHaveBeenCalledTimes(3);
  await vi.advanceTimersByTimeAsync(1);
  expect(spawn).toHaveBeenCalledTimes(4);
  expect(vi.mocked(spawn).mock.calls[3]?.[1]).toContain(join(slotsDir, 'a', 'main.js'));
  expect(readKeeperState(slotsDir).activePid).toBe(retry.child.pid);
  retry.child.send.mockImplementation((message) => {
    if (message.t === 'health') setTimeout(() => retry.child.emit('message', {
      t: 'healthy', id: message.id, ok: true, sqliteOk: true, channelsDisconnected: 0, channelsTotal: 0,
      eventLoopLagMs: 0, channelsFailed: 0, tenantsFailed: 0,
    }), 1);
  });
  retry.child.emit('message', retry.serving);
  await vi.advanceTimersByTimeAsync(0);
  expect(keeper.getStatus().state).not.toBe('steady');
  await vi.advanceTimersByTimeAsync(100);
  expect(keeper.getStatus().state).toBe('steady');
  expect(readKeeperState(slotsDir)).toMatchObject({ active: 'a', failed: [], lastHandover: { outcome: 'degraded' } });
  expect(readCurrentSlot(slotsDir)).toBe('a');
  retry.child.send.mockReset();
  await vi.advanceTimersByTimeAsync(35);
  retry.exit();
  await vi.advanceTimersByTimeAsync(100_000);
  expect(keeper.getStatus().state).toBe('degraded');
  expect(spawn).toHaveBeenCalledTimes(4);
  expect(fatal).not.toHaveBeenCalled();
});

it('stops after one failed current boot and accepts an operator update', async () => {
  const { keeper, retry, slotsDir, update } = await exhaust(setup(), false, true);
  await vi.advanceTimersByTimeAsync(30_010);
  retry.child.emit('message', { t: 'starting', gen: 4, pid: retry.child.pid, stage: 'starting', records: 1 });
  await vi.advanceTimersByTimeAsync(5);
  expect(process.kill).toHaveBeenCalledWith(-retry.child.pid, 'SIGKILL');
  const requested = update();
  expect(readKeeperState(slotsDir).activePid).toBe(retry.child.pid);
  retry.exit();
  expect(await requested).toMatchObject({ code: 'invalid_source' });
  await vi.advanceTimersByTimeAsync(100_000);
  expect(keeper.getStatus().state).toBe('degraded');
  expect(readKeeperState(slotsDir).activePid).toBeUndefined();
  expect(spawn).toHaveBeenCalledTimes(4);
});

it('keeps the R1 exit fence on a child error without exit during standby cleanup', async () => {
  const { active, first, fatal, slotsDir } = setup();
  await vi.advanceTimersByTimeAsync(35);
  active.exit();
  await vi.advanceTimersByTimeAsync(15);
  first.child.emit('error', new Error('IPC failed'));
  await vi.advanceTimersByTimeAsync(100_000);
  expect(spawn).toHaveBeenCalledTimes(2);
  expect(readKeeperState(slotsDir).pending?.pid).toBe(first.child.pid);
  expect(fatal).toHaveBeenCalledWith(first.child.pid);
});

it('never retries when the standby is not proven', async () => {
  const { keeper, active } = setup();
  delete keeper['keeperState'].served[standby.version];
  await vi.advanceTimersByTimeAsync(35);
  active.exit();
  await vi.advanceTimersByTimeAsync(100_000);
  expect(keeper.getStatus().state).toBe('degraded');
  expect(spawn).toHaveBeenCalledTimes(1);
});

it('keeps recovery fenced until exit if stopped while booting', async () => {
  const { keeper, retry, slotsDir } = await exhaust();
  await vi.advanceTimersByTimeAsync(30_000);
  const stopping = keeper.stop();
  expect(readKeeperState(slotsDir).activePid).toBe(retry.child.pid);
  expect(process.kill).toHaveBeenCalledWith(-retry.child.pid, 'SIGKILL');
  retry.exit();
  await stopping;
  await vi.advanceTimersByTimeAsync(100_000);
  expect(readKeeperState(slotsDir).activePid).toBeUndefined();
  expect(spawn).toHaveBeenCalledTimes(4);
});

it('will not install current over an update queued during the initial probe', async () => {
  const { retry, keeper, update, slotsDir } = await exhaust();
  await vi.advanceTimersByTimeAsync(30_000);
  retry.child.emit('message', retry.serving);
  await vi.advanceTimersByTimeAsync(0);
  const requested = update();
  const probe = retry.child.send.mock.calls.find(([message]) => message.t === 'health')![0];
  retry.child.emit('message', {
    t: 'healthy', id: probe.id, ok: true, sqliteOk: true, channelsDisconnected: 0, channelsTotal: 0,
    eventLoopLagMs: 0, channelsFailed: 0, tenantsFailed: 0,
  });
  await vi.advanceTimersByTimeAsync(10);
  expect(process.kill).toHaveBeenCalledWith(-retry.child.pid, 'SIGKILL');
  expect(readKeeperState(slotsDir).activePid).toBe(retry.child.pid);
  retry.exit();
  expect(await requested).toMatchObject({ code: 'invalid_source' });
  expect(keeper.getStatus().state).toBe('degraded');
  expect(spawn).toHaveBeenCalledTimes(4);
});

it.each(['failed', 'unproven', 'incompatible'])('rejects already %s current even with matching disk state', async (scenario) => {
  const context = setup();
  const state = context.keeper['keeperState'];
  if (scenario === 'failed') state.failed.push({ version: current.version, stage: 'rescue', at: 1, reason: 'failed' });
  if (scenario === 'unproven') delete state.served[current.version];
  if (scenario === 'incompatible') {
    state.dbMinReaderVersion = 2;
    writeSlotMeta(context.slotsDir, 'b', { ...standby, schemaVersion: 2 });
  }
  await exhaust(context);
  await vi.advanceTimersByTimeAsync(100_000);
  expect(spawn).toHaveBeenCalledTimes(3);
});

it.each(['disabled', 'mixed', 'update', 'stop', 'symlink', 'current', 'standby', 'pid', 'pending', 'failed', 'schema', 'unproven', 'backup'])
  ('does not retry on %s', async (scenario) => {
    const { keeper, slotsDir, update } = await exhaust(setup(scenario !== 'disabled'), scenario === 'mixed');
    const state = readKeeperState(slotsDir);
    switch (scenario) {
      case 'update': expect(await update()).toMatchObject({ code: 'invalid_source' }); break;
      case 'stop': await keeper.stop(); break;
      case 'symlink': setCurrentSlot(slotsDir, 'b'); break;
      case 'current': writeSlotMeta(slotsDir, 'a', { ...current, entry: 'different.js' }); break;
      case 'standby': writeSlotMeta(slotsDir, 'b', { ...standby, stagedAt: 2 }); break;
      case 'pid': writeKeeperState(slotsDir, { ...state, activePid: 42009 }); break;
      case 'pending': writeKeeperState(slotsDir, { ...state, pending: { slot: 'b', version: '1.0.0', from: '2.0.0', at: 1, pid: 42009 } }); break;
      case 'failed': keeper['keeperState'].failed.push({ version: current.version, stage: 'rescue', at: 1, reason: 'failed' }); break;
      case 'schema': keeper['keeperState'].dbMinReaderVersion = 2; break;
      case 'unproven': delete keeper['keeperState'].served[current.version]; break;
      case 'backup': keeper['backupPath'] = 'backup'; break;
    }
    await vi.advanceTimersByTimeAsync(100_000);
    expect(spawn).toHaveBeenCalledTimes(3);
  });
