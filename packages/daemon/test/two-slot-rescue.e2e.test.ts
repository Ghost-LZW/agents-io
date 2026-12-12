import { chmodSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { isAlive } from '@agents-io/testkit';
import type { HostSlotsStatus } from '@agents-io/protocol';
import {
  DAEMON_CLI_DIST,
  sleep,
  until,
  makeTmpDir,
  makeSlotDir,
  writeFakeChannelModule,
  writeFakeHarnessModule,
  runCli,
  parseJsonStdout,
  startKeeper,
  queryHostStatus,
  writeBaseConfig,
} from './two-slot-helpers.js';

describe('two-slot multi-process E2E (#TS-1 #TS-2 #TS-3 #TS-4 #TS-5 #TS-6 #TS-7 #TS-8 #TS-9 #TS-10)', () => {
  it('6. keeper SIGKILL mid-probation (self-drain + wedged orphan reaping), TS-9 post-probation crash-loop rescue without ping-pong, and degraded state when both slots fail #TS-8 #TS-9', async () => {
    const root = makeTmpDir('aio2s-t6-');
    const dataDir = join(root, 'data');
    const slotsDir = join(root, 'slots');
    const chanLedger = join(root, 'chan-ledger.jsonl');
    const harnessLedger = join(root, 'harness-ledger.jsonl');
    const crashLoopTrigger = join(root, 'crash-loop-trigger');

    const chanMod = writeFakeChannelModule(root);
    const harnessMod = writeFakeHarnessModule(root);
    const cfgPath = writeBaseConfig(root, {
      dataDir,
      channelMod: chanMod,
      channelConfig: { ledgerPath: chanLedger },
      harnessMod,
      harnessConfig: { ledgerPath: harnessLedger },
    });

    const slotASrc = makeSlotDir(root, 'src-a', { version: '0.1.0' });
    const slotBRevSrc = makeSlotDir(root, 'src-b-rev', { version: '0.2.0' });
    const slotBWedgedSrc = makeSlotDir(root, 'src-b-wedged', { version: '0.2.2', wedgeOnDisconnect: true });
    const slotBRescueSrc = makeSlotDir(root, 'src-b-rescue', {
      version: '0.2.3',
      crashTriggerFile: crashLoopTrigger,
      crashDelayMs: 60,
    });

    // 6a: Reversible keeper SIGKILL mid-probation -> detached Slot B self-drains on IPC `disconnect`.
    const keeper1 = startKeeper(
      join(slotASrc, 'bin', 'aio'),
      ['--slots-dir', slotsDir, '--config', cfgPath, '--seed', slotASrc, '--probation', '10s'],
      slotsDir,
    );
    await until(async () => (await queryHostStatus(slotsDir)).state === 'steady', 30_000);

    const upd1 = await runCli(DAEMON_CLI_DIST, [
      'host',
      'update',
      slotBRevSrc,
      '--slots-dir',
      slotsDir,
      '--probation',
      '10s',
      '--wait',
      '--json',
    ]);
    expect(upd1.exitCode, upd1.stderr + upd1.stdout).toBe(0);
    const slotBPid = parseJsonStdout<{ status: HostSlotsStatus }>(upd1).status.slots.b?.pid!;
    expect(slotBPid).toBeGreaterThan(0);

    await keeper1.sigkill();
    // Detached Slot B MUST self-drain and exit promptly on IPC `disconnect`!
    await until(() => !isAlive(slotBPid), 5_000);

    const keeper2 = startKeeper(
      join(slotASrc, 'bin', 'aio'),
      ['--slots-dir', slotsDir, '--config', cfgPath, '--probation', '10s'],
      slotsDir,
    );
    const stSettled1 = await until(async () => {
      const s = await queryHostStatus(slotsDir);
      return s.state === 'steady' && s.activeSlot === 'a' ? s : false;
    }, 15_000);
    expect(stSettled1.failed.some((f) => f.version === '0.2.0' && f.reason.includes('keeper_died_during_probation'))).toBe(true);

    // 6b: Wedged Slot B ignoring IPC `disconnect` & `SIGTERM` -> reaped by `settle()` via `-pid` SIGKILL!
    const upd2 = await runCli(DAEMON_CLI_DIST, [
      'host',
      'update',
      slotBWedgedSrc,
      '--slots-dir',
      slotsDir,
      '--probation',
      '10s',
      '--wait',
      '--json',
    ]);
    expect(upd2.exitCode, upd2.stderr).toBe(0);
    const wedgedPid = parseJsonStdout<{ status: HostSlotsStatus }>(upd2).status.slots.b?.pid!;
    await keeper2.sigkill();
    await sleep(300);
    expect(isAlive(wedgedPid)).toBe(true); // confirms it really ignored disconnect!

    const keeper3 = startKeeper(
      join(slotASrc, 'bin', 'aio'),
      ['--slots-dir', slotsDir, '--config', cfgPath, '--probation', '800ms'],
      slotsDir,
    );
    const stSettled2 = await until(async () => {
      const s = await queryHostStatus(slotsDir);
      return s.state === 'steady' && s.activeSlot === 'a' ? s : false;
    }, 15_000);
    expect(isAlive(wedgedPid)).toBe(false);
    expect(stSettled2.failed.some((f) => f.version === '0.2.2')).toBe(true);

    // 6c: Confirmed Slot B later crash-loops (5 quick exits) -> one-shot TS-9 rescue to Slot A!
    const upd3 = await runCli(DAEMON_CLI_DIST, [
      'host',
      'update',
      slotBRescueSrc,
      '--slots-dir',
      slotsDir,
      '--probation',
      '700ms',
      '--wait',
      '--wait-probation',
      '--json',
    ]);
    expect(upd3.exitCode, upd3.stderr).toBe(0);
    expect(parseJsonStdout<{ status: HostSlotsStatus }>(upd3).status.activeSlot).toBe('b');

    // Trigger rapid crash-loop on confirmed Slot B.
    writeFileSync(crashLoopTrigger, 'crash-loop');
    const stRescued = await until(async () => {
      const s = await queryHostStatus(slotsDir);
      return s.state === 'steady' && s.activeSlot === 'a' && s.failed.some((f) => f.version === '0.2.3') ? s : false;
    }, 25_000);
    expect(stRescued.currentSymlink).toBe('a');
    expect(stRescued.lastHandover?.outcome).toBe('rescued');
    await keeper3.stop();

    // 6d: Corrupt both slots -> keeper enters `degraded` while `keeper.sock` stays responsive!
    const brokenSlotA = makeSlotDir(root, 'src-broken-a', { version: '0.1.0', failServe: 'slot a broken' });
    const brokenSlotB = makeSlotDir(root, 'src-broken-b', { version: '0.2.3', failServe: 'slot b broken' });
    writeFileSync(join(slotsDir, 'a', 'bin', 'aio'), readFileSync(join(brokenSlotA, 'bin', 'aio')));
    chmodSync(join(slotsDir, 'a', 'bin', 'aio'), 0o755);
    writeFileSync(join(slotsDir, 'b', 'bin', 'aio'), readFileSync(join(brokenSlotB, 'bin', 'aio')));
    chmodSync(join(slotsDir, 'b', 'bin', 'aio'), 0o755);

    const keeper4 = startKeeper(
      join(slotASrc, 'bin', 'aio'),
      ['--slots-dir', slotsDir, '--config', cfgPath],
      slotsDir,
    );
    const stDegraded = await until(async () => {
      const s = await queryHostStatus(slotsDir);
      return s.state === 'degraded' ? s : false;
    }, 15_000);
    expect(stDegraded.state).toBe('degraded');
    expect(stDegraded.degradedReason).toBeTruthy();

    await keeper4.stop();
  }, 120_000);
});
