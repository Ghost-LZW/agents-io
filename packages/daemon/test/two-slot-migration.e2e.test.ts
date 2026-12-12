import { existsSync, readdirSync, readlinkSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { waitExit } from '@agents-io/testkit';
import type { HostSlotsStatus } from '@agents-io/protocol';
import { readSchemaMeta } from '@agents-io/session';
import {
  DAEMON_CLI_DIST,
  until,
  makeTmpDir,
  makeSlotDir,
  writeFakeChannelModule,
  writeFakeHarnessModule,
  runCli,
  parseJsonStdout,
  startKeeper,
  queryHostStatus,
  connectHostClient,
  writeBaseConfig,
} from './two-slot-helpers.js';

describe('two-slot multi-process E2E (#TS-1 #TS-2 #TS-3 #TS-4 #TS-5 #TS-6 #TS-7 #TS-8 #TS-9 #TS-10)', () => {
  it('4. probation failure (4a: crash after live additive v2 writes; 4b: channel disconnected > channelGraceMs) steps back to Slot A, quarantines version, preserves live probation rows & monotonic schema v2 #TS-6 #TS-7', async () => {
    const root = makeTmpDir('aio2s-t4-');
    const dataDir = join(root, 'data');
    const slotsDir = join(root, 'slots');
    const chanLedger = join(root, 'chan-ledger.jsonl');
    const harnessLedger = join(root, 'harness-ledger.jsonl');
    const crashTrigger = join(root, 'crash-slot-b');

    const chanMod = writeFakeChannelModule(root);
    const harnessMod = writeFakeHarnessModule(root);
    const cfgPath = writeBaseConfig(root, {
      dataDir,
      channelMod: chanMod,
      channelConfig: { ledgerPath: chanLedger, stayDisconnectedVersions: ['0.2.1'] },
      harnessMod,
      harnessConfig: { ledgerPath: harnessLedger },
    });

    const slotASrc = makeSlotDir(root, 'src-a', { version: '0.1.0', schemaVersion: 1, minReaderVersion: 1 });
    // 4a: Additive schema v2 (min_reader=1) that crashes during probation once triggered.
    const slotB4aSrc = makeSlotDir(root, 'src-b-4a', {
      version: '0.2.0',
      schemaVersion: 2,
      minReaderVersion: 1,
      crashTriggerFile: crashTrigger,
      crashDelayMs: 60,
    });
    // 4b: Channel stays `connected: false` past `channelGraceMs` (650ms).
    const slotB4bSrc = makeSlotDir(root, 'src-b-4b', {
      version: '0.2.1',
      schemaVersion: 1,
      minReaderVersion: 1,
    });

    const keeper = startKeeper(
      join(slotASrc, 'bin', 'aio'),
      ['--slots-dir', slotsDir, '--config', cfgPath, '--seed', slotASrc, '--probation', '5s'],
      slotsDir,
    );
    await until(async () => (await queryHostStatus(slotsDir)).state === 'steady', 30_000);
    const sockPath = join(dataDir, 'run', 'aio.sock');

    // Case 4a: Update to additive v2 Slot B (`--wait` returns once serving in probation).
    const upd4a = await runCli(DAEMON_CLI_DIST, [
      'host',
      'update',
      slotB4aSrc,
      '--slots-dir',
      slotsDir,
      '--wait',
      '--probation',
      '6s',
      '--json',
    ]);
    expect(upd4a.exitCode, upd4a.stderr).toBe(0);

    // Admit & complete a live user turn + settled outbox send during probation on Slot B.
    const { client: cB } = await connectHostClient(sockPath);
    await cB.input('local:main', 'PROBATION_LIVE_MSG', 'queue', 'in_prob_live_1');
    await until(async () => {
      const hist = await cB.sessionHistory('local:main');
      return hist.events.some((e) => e.body.t === 'text.snapshot' && e.body.text.includes('PROBATION_LIVE_MSG'));
    }, 8_000);
    const outboxRes = await cB.deliver({
      operationId: 'op_probation_1',
      route: { channel: 'fakechat', account: 'main', conversationId: 'conv_prob' },
      message: { text: 'settled during probation' },
    });
    expect(outboxRes.status).toBe('delivered');
    cB.close();

    // Crash Slot B during probation -> keeper steps back to Slot A automatically!
    writeFileSync(crashTrigger, 'boom');
    const stBack = await until(async () => {
      const s = await queryHostStatus(slotsDir);
      return s.state === 'steady' && s.activeSlot === 'a' && s.failed.some((f) => f.version === '0.2.0') ? s : false;
    }, 15_000);
    expect(stBack.currentSymlink).toBe('a');

    // Re-updating to quarantined 0.2.0 without `--retry` exits 65 (`version_failed`).
    const retryRefused = await runCli(DAEMON_CLI_DIST, [
      'host',
      'update',
      slotB4aSrc,
      '--slots-dir',
      slotsDir,
      '--json',
    ]);
    expect(retryRefused.exitCode).toBe(65);
    expect(parseJsonStdout<{ code: string }>(retryRefused).code).toBe('version_failed');

    // Live probation rows are preserved on Slot A, and `aio_schema_meta.schema_version` stayed 2 monotonically!
    const { client: cA2 } = await connectHostClient(sockPath);
    const histAfter = await cA2.sessionHistory('local:main');
    expect(histAfter.events.some((e) => e.body.t === 'text.snapshot' && e.body.text.includes('PROBATION_LIVE_MSG'))).toBe(true);
    const meta = readSchemaMeta(join(dataDir, 'log.sqlite'));
    expect(meta?.schemaVersion).toBe(2);
    expect(meta?.minReaderVersion).toBe(1);
    cA2.close();

    // Case 4b: Slot B channel stays `connected: false` past `channelGraceMs` -> automatic probation step-back!
    const upd4b = await runCli(DAEMON_CLI_DIST, [
      'host',
      'update',
      slotB4bSrc,
      '--slots-dir',
      slotsDir,
      '--wait',
      '--probation',
      '4s',
      '--json',
    ]);
    expect(upd4b.exitCode, upd4b.stderr).toBe(0);

    const stBack4b = await until(async () => {
      const s = await queryHostStatus(slotsDir);
      return s.state === 'steady' && s.activeSlot === 'a' && s.failed.some((f) => f.version === '0.2.1') ? s : false;
    }, 15_000);
    expect(stBack4b.failed.find((f) => f.version === '0.2.1')?.reason).toMatch(/disconnect|channel/i);

    await keeper.stop();
  }, 120_000);

  it('5. irreversible migration gate (exit 65), --allow-irreversible-migration 0600 VACUUM INTO backup, cutover symlink flip, rollback refusal, and SIGKILL mid-probation resumes Slot B #TS-7 #TS-8', async () => {
    const root = makeTmpDir('aio2s-t5-');
    const dataDir = join(root, 'data');
    const slotsDir = join(root, 'slots');
    const chanLedger = join(root, 'chan-ledger.jsonl');
    const harnessLedger = join(root, 'harness-ledger.jsonl');

    const chanMod = writeFakeChannelModule(root);
    const harnessMod = writeFakeHarnessModule(root);
    const cfgPath = writeBaseConfig(root, {
      dataDir,
      channelMod: chanMod,
      channelConfig: { ledgerPath: chanLedger },
      harnessMod,
      harnessConfig: { ledgerPath: harnessLedger },
    });

    const slotASrc = makeSlotDir(root, 'src-a', { version: '0.1.0', schemaVersion: 1, minReaderVersion: 1 });
    const slotBIrrevSrc = makeSlotDir(root, 'src-b-irrev', { version: '0.3.0', schemaVersion: 2, minReaderVersion: 2 });

    const keeper1 = startKeeper(
      join(slotASrc, 'bin', 'aio'),
      ['--slots-dir', slotsDir, '--config', cfgPath, '--seed', slotASrc, '--probation', '4s'],
      slotsDir,
    );
    const stA = await until(async () => {
      const s = await queryHostStatus(slotsDir);
      return s.state === 'steady' && s.activeSlot === 'a' ? s : false;
    }, 30_000);
    const pidA = stA.slots.a?.pid;

    // 1. Without `--allow-irreversible-migration`, refused with exit 65 (`incompatible_rollback_schema`).
    const refused = await runCli(DAEMON_CLI_DIST, [
      'host',
      'update',
      slotBIrrevSrc,
      '--slots-dir',
      slotsDir,
      '--wait',
      '--json',
    ]);
    expect(refused.exitCode).toBe(65);
    expect(parseJsonStdout<{ code: string }>(refused).code).toBe('incompatible_rollback_schema');
    expect((await queryHostStatus(slotsDir)).slots.a?.pid).toBe(pidA);

    // 2. With `--allow-irreversible-migration`: backup created (`0700` dir, `0600` file), `slots/current` flips at cutover!
    const allowed = await runCli(DAEMON_CLI_DIST, [
      'host',
      'update',
      slotBIrrevSrc,
      '--slots-dir',
      slotsDir,
      '--allow-irreversible-migration',
      '--probation',
      '4s',
      '--wait',
      '--json',
    ]);
    expect(allowed.exitCode, `stdout=${allowed.stdout}\nstderr=${allowed.stderr}`).toBe(0);
    const stProb = parseJsonStdout<{ ok: boolean; status: HostSlotsStatus }>(allowed).status;
    expect(stProb.state).toBe('probation');
    expect(stProb.activeSlot).toBe('b');
    expect(stProb.currentSymlink).toBe('b');
    expect(readlinkSync(join(slotsDir, 'current'))).toBe('b');
    expect(stProb.dbMinReaderVersion).toBe(2);

    // Verify 0700 backup dir and 0600 VACUUM INTO `log.sqlite`.
    const backupsRoot = join(dataDir, 'backups');
    expect(existsSync(backupsRoot)).toBe(true);
    const bDirs = readdirSync(backupsRoot).filter((n) => n.startsWith('pre-0.3.0-'));
    expect(bDirs.length).toBeGreaterThanOrEqual(1);
    const backupDir = join(backupsRoot, bDirs[0]!);
    expect(statSync(backupDir).mode & 0o777).toBe(0o700);
    const backupDb = join(backupDir, 'log.sqlite');
    expect(existsSync(backupDb)).toBe(true);
    expect(statSync(backupDb).mode & 0o777).toBe(0o600);

    // 3. Rollback to incompatible Slot A is refused with exit 65.
    const rbRefused = await runCli(DAEMON_CLI_DIST, ['host', 'rollback', '--slots-dir', slotsDir, '--json']);
    expect(rbRefused.exitCode).toBe(65);
    expect(parseJsonStdout<{ code: string }>(rbRefused).code).toBe('incompatible_rollback_schema');

    // 4. SIGKILL keeper mid-probation -> restart keeper -> MUST resume Slot B instead of boot-looping Slot A!
    const slotBPid1 = stProb.slots.b?.pid!;
    await keeper1.sigkill();
    await waitExit(slotBPid1, 4_000);

    const keeper2 = startKeeper(
      join(slotASrc, 'bin', 'aio'),
      ['--slots-dir', slotsDir, '--config', cfgPath, '--probation', '1s'],
      slotsDir,
    );
    const stResumed = await until(async () => {
      const s = await queryHostStatus(slotsDir);
      return s.state === 'steady' && s.activeSlot === 'b' ? s : false;
    }, 15_000);
    expect(stResumed.currentSymlink).toBe('b');
    expect(stResumed.slots.b?.version).toBe('0.3.0');

    // 5. `aio host restore-backup` warns without `--yes` (exit 2) and succeeds with `--yes`.
    const noYes = await runCli(DAEMON_CLI_DIST, [
      'host',
      'restore-backup',
      backupDir,
      '--to-slot',
      'a',
      '--slots-dir',
      slotsDir,
      '--json',
    ]);
    expect(noYes.exitCode).toBe(2);

    const withYes = await runCli(DAEMON_CLI_DIST, [
      'host',
      'restore-backup',
      backupDir,
      '--to-slot',
      'a',
      '--yes',
      '--slots-dir',
      slotsDir,
      '--json',
    ]);
    expect(withYes.exitCode, withYes.stderr).toBe(0);
    const stRestored = parseJsonStdout<{ ok: boolean; status: HostSlotsStatus }>(withYes).status;
    expect(stRestored.state).toBe('steady');
    expect(stRestored.activeSlot).toBe('a');
    expect(stRestored.currentSymlink).toBe('a');

    await keeper2.stop();
  }, 55_000);
});
