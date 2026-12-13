import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { KeeperSupervisor, readCurrentSlot, readKeeperState, setCurrentSlot, writeSlotMeta } from '@agents-io/keeper';
import { EXECUTOR_SLOT_PROFILE } from '../src/slot-profile.js';

vi.mock('node:child_process', async (original) => ({
  ...await original<typeof import('node:child_process')>(),
  spawn: vi.fn(),
}));

function fakeChild(pid: number) {
  return Object.assign(new EventEmitter(), { pid, connected: true, send: vi.fn() });
}

function serving(pid: number, gen: number) {
  return {
    t: 'serving' as const, gen, pid, startedAt: Date.now(), dbMinReaderVersion: 1,
    channels: [], listeners: [], handoverReadyMs: 0,
  };
}

function replyOffline(child: ReturnType<typeof fakeChild>, delay: number) {
  child.send.mockImplementation((msg) => {
    if (msg.t === 'health') setTimeout(() => child.emit('message', {
      t: 'healthy', id: msg.id, ok: true, sqliteOk: true, channelsDisconnected: 1, channelsTotal: 1,
      eventLoopLagMs: 5000, channelsFailed: 0, tenantsFailed: 0,
    }), delay);
  });
}

function setup() {
  vi.useFakeTimers();
  const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
  const active = fakeChild(41001);
  const spare = fakeChild(41002);
  vi.mocked(spawn).mockReset()
    .mockReturnValueOnce(active as unknown as ChildProcess)
    .mockReturnValueOnce(spare as unknown as ChildProcess);
  const slotsDir = mkdtempSync(join(tmpdir(), 'exec-rescue-'));
  onTestFinished(() => rmSync(slotsDir, { recursive: true, force: true }));
  const meta = {
    version: '2.0.0', entry: 'main.js', source: 'fake', stagedAt: 1,
    schemaVersion: 1, minReaderVersion: 1, keeperFingerprint: 'fake',
  };
  writeSlotMeta(slotsDir, 'a', meta);
  writeSlotMeta(slotsDir, 'b', { ...meta, version: '1.0.0' });
  setCurrentSlot(slotsDir, 'a');
  const fatal = vi.fn<(pid: number) => never>();
  const keeper = new KeeperSupervisor({
    slotsDir,
    profile: EXECUTOR_SLOT_PROFILE,
    keeperFingerprint: 'fake',
    steadyHealthIntervalMs: 10,
    healthTimeoutMs: 5,
    healthIntervalMs: 10,
    probationMs: 30,
    rescueTimeoutMs: 20,
    rollbackDrainTimeoutMs: 10,
    orphanSigkillWaitMs: 20,
    readyTimeoutMs: 15,
    onRescueExitTimeout: fatal,
  });
  keeper['keeperState'].served['1.0.0'] = 1;
  const child = keeper['spawnSlotChild']('a', meta, false);
  keeper['installSteadyChild']('a', meta, child, serving(active.pid, child.gen));
  return { active, spare, keeper, kill, fatal, slotsDir };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it('bounds a rescue drain when SIGKILL never yields exit, without releasing queued updates', async () => {
  const { keeper, fatal, kill, slotsDir } = setup();
  await vi.advanceTimersByTimeAsync(45);
  expect(keeper.getStatus().state).toBe('rescuing');
  expect(kill).toHaveBeenCalledWith(-41001, 'SIGKILL');
  const context = { emit: vi.fn(), flushAndCloseForReload: vi.fn() };
  const update = () => keeper['handleControl']({ cmd: 'update', source: 'fake' }, context);
  void update();
  await vi.advanceTimersByTimeAsync(19);
  expect(fatal).not.toHaveBeenCalled();
  expect(await update()).toMatchObject({ code: 'handover_in_progress', exitCode: 75 });
  await vi.advanceTimersByTimeAsync(1000);
  expect(spawn).toHaveBeenCalledTimes(1);
  expect(readKeeperState(slotsDir).activePid).toBe(41001);
  expect(fatal).toHaveBeenCalledTimes(1);
  expect(fatal).toHaveBeenCalledWith(41001);
  expect(vi.getTimerCount()).toBe(0);
});

it('does not start an unproven spare when rescue has no eligible target', async () => {
  const { keeper, fatal } = setup();
  delete keeper['keeperState'].served['1.0.0'];
  await vi.advanceTimersByTimeAsync(65);
  expect(fatal).toHaveBeenCalledWith(41001);
  expect(spawn).toHaveBeenCalledTimes(1);
});

it('excludes rescue during an update and leaves its handover waiting for actual exit', async () => {
  const { keeper, active, fatal, kill } = setup();
  keeper['mutatingOp'] = 'update';
  await vi.advanceTimersByTimeAsync(100);
  expect(keeper.getStatus().state).toBe('steady');
  expect(kill).not.toHaveBeenCalled();
  keeper['stopSteadyHealthLoop']();
  keeper['setState']('handing_over');
  const drain = keeper['drainAndAwaitExit'](keeper['activeChild']!, 'handover', 10);
  await vi.advanceTimersByTimeAsync(100);
  expect(kill).toHaveBeenCalledWith(-active.pid, 'SIGKILL');
  expect(fatal).not.toHaveBeenCalled();
  expect(spawn).toHaveBeenCalledTimes(1);
  active.emit('exit', null, 'SIGKILL');
  expect(await drain).toMatchObject({ forcedKill: true });
});

it('bounds failed rescue startup cleanup after the real readiness timeout', async () => {
  const { active, kill, fatal, slotsDir } = setup();
  await vi.advanceTimersByTimeAsync(35);
  active.emit('exit', 0, null);
  await vi.advanceTimersByTimeAsync(15);
  expect(kill).toHaveBeenCalledWith(-41002, 'SIGKILL');
  await vi.advanceTimersByTimeAsync(20);
  expect(readKeeperState(slotsDir).pending?.pid).toBe(41002);
  expect(spawn).toHaveBeenCalledTimes(2);
  expect(fatal).toHaveBeenCalledTimes(1);
  expect(fatal).toHaveBeenCalledWith(41002);
});

it('cancels escalation on late exit and promotes the spare only after healthy probation', async () => {
  const { active, spare, keeper, fatal, slotsDir } = setup();
  await vi.advanceTimersByTimeAsync(64);
  expect(spawn).toHaveBeenCalledTimes(1);
  active.emit('exit', null, 'SIGKILL');
  await vi.advanceTimersByTimeAsync(0);
  expect(spawn).toHaveBeenCalledTimes(2);
  replyOffline(spare, 1);
  spare.emit('message', serving(spare.pid, 2));
  await vi.advanceTimersByTimeAsync(25);
  expect(keeper.getStatus().state).toBe('probation');
  expect(readCurrentSlot(slotsDir)).toBe('a');
  await vi.advanceTimersByTimeAsync(25);
  expect(keeper.getStatus().lastHandover?.outcome).toBe('rescued');
  expect(readCurrentSlot(slotsDir)).toBe('b');
  expect(fatal).not.toHaveBeenCalled();
});

it('accepts slow late health with every host offline after an isolated missed probe', async () => {
  const { active, keeper, fatal, kill } = setup();
  await vi.advanceTimersByTimeAsync(16);
  replyOffline(active, 6);
  await vi.advanceTimersByTimeAsync(200);
  expect(keeper.getStatus().state).toBe('steady');
  expect(kill).not.toHaveBeenCalled();
  expect(fatal).not.toHaveBeenCalled();
});
