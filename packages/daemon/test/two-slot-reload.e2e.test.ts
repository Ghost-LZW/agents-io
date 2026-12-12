import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { isAlive, privateHomesEnv, spawnTracked } from '@agents-io/testkit';
import { LocalClient } from '@agents-io/kernel';
import type { HostSlotsStatus, SessionEvent } from '@agents-io/protocol';
import { SOURCE_LOADER } from './helpers.js';
import {
  REPO_ROOT,
  DAEMON_CLI_DIST,
  EXECUTOR_CLI_DIST,
  FAKE_BRIDGE_HARNESS,
  until,
  makeTmpDir,
  freePort,
  readJsonl,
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
  it('9. keeperRestartNeeded reflects keeper code changes (with reason) and keeper-reload adopts the running child (0 ms gap) while staying crash-safe #TS-3 #TS-8 #TS-10', async () => {
    const root = makeTmpDir('aio2s-t9-');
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

    const fpChanged = `sha256:${'c'.repeat(64)}`;
    // Releases v1 & v2 differ ONLY in release version stamp (identical keeper code).
    const slotV1 = makeSlotDir(root, 'src-v1', { version: '0.1.20261208030317+samekeeper' });
    const slotV2 = makeSlotDir(root, 'src-v2', { version: '0.1.20261208032444+samekeeper' });
    // Release v3 changes keeper code fingerprint; v4 keeps v3's keeper code with a newer version stamp.
    const slotV3 = makeSlotDir(root, 'src-v3', {
      version: '0.1.20261208040000+newkeeper',
      keeperFingerprint: fpChanged,
    });
    const slotV4 = makeSlotDir(root, 'src-v4', {
      version: '0.1.20261208040500+afterreload',
      keeperFingerprint: fpChanged,
    });

    const keeper = startKeeper(
      join(slotV1, 'bin', 'aio'),
      ['--slots-dir', slotsDir, '--config', cfgPath, '--seed', slotV1, '--probation', '600ms'],
      slotsDir,
      { AIO_KEEPER_ADOPT_GRACE_MS: '6000' },
    );
    const stV1 = await until(async () => {
      const s = await queryHostStatus(slotsDir);
      return s.state === 'steady' ? s : false;
    }, 15_000);
    expect(stV1.activeSlot).toBe('a');
    expect(stV1.keeperRestartNeeded).toBe(false);
    expect(stV1.keeperFingerprint).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(stV1.keeperRestartReason).toContain('matches current slot');

    // 9a: Update v1 -> v2 (different release version, identical keeper code) -> keeperRestartNeeded MUST be false!
    const upd1 = await runCli(DAEMON_CLI_DIST, [
      'host',
      'update',
      slotV2,
      '--slots-dir',
      slotsDir,
      '--wait-probation',
      '--probation',
      '600ms',
      '--json',
    ]);
    expect(upd1.exitCode, upd1.stderr + upd1.stdout).toBe(0);
    const stV2 = parseJsonStdout<{ ok: boolean; status: HostSlotsStatus }>(upd1).status;
    expect(stV2.state).toBe('steady');
    expect(stV2.activeSlot).toBe('b');
    expect(stV2.keeperVersion).toBe('0.1.20261208030317+samekeeper');
    expect(stV2.slots.b?.version).toBe('0.1.20261208032444+samekeeper');
    expect(stV2.keeperRestartNeeded).toBe(false);
    expect(stV2.keeperRestartReason).toContain('matches current slot');
    expect(stV2.keeperRestartReason).toContain('outside keeper');

    const ledgerAfterHandover = readJsonl<{ t: string; at: number; slot: string; pid: number }>(chanLedger);
    const handoverDisc = ledgerAfterHandover.filter((e) => e.t === 'disconnected' && e.slot === 'a').at(-1);
    const handoverConn = ledgerAfterHandover.find((e) => e.t === 'connected' && e.slot === 'b');
    const handoverGapMs = handoverDisc && handoverConn ? Math.max(0, handoverConn.at - handoverDisc.at) : -1;
    expect(handoverGapMs).toBeGreaterThanOrEqual(0);

    // 9b: Update v2 -> v3 (keeper code changed) -> keeperRestartNeeded MUST be true, then keeper-reload adopts child with 0 ms gap!
    const upd2 = await runCli(DAEMON_CLI_DIST, [
      'host',
      'update',
      slotV3,
      '--slots-dir',
      slotsDir,
      '--wait-probation',
      '--probation',
      '600ms',
      '--json',
    ]);
    expect(upd2.exitCode, upd2.stderr).toBe(0);
    const stV3 = parseJsonStdout<{ ok: boolean; status: HostSlotsStatus }>(upd2).status;
    expect(stV3.state).toBe('steady');
    expect(stV3.activeSlot).toBe('a');
    expect(stV3.keeperRestartNeeded).toBe(true);
    expect(stV3.keeperRestartReason).toContain('keeper code differs from slot a');

    // Keep an active LocalClient open across keeper-reload to prove continuous serving with zero disconnect.
    const sockPath = join(dataDir, 'run', 'aio.sock');
    const { client: liveClient } = await connectHostClient(sockPath, { name: 'reload-continuity' });

    const countBeforeReload = readJsonl(chanLedger).length;
    const childPidBeforeReload = stV3.slots.a?.pid!;
    const keeperPidBeforeReload = stV3.keeperPid;
    expect(childPidBeforeReload).toBeGreaterThan(0);

    if (typeof (process as unknown as { execve?: unknown }).execve === 'function') {
      const reloadT0 = Date.now();
      const reloadRes = await runCli(DAEMON_CLI_DIST, [
        'host',
        'keeper-reload',
        '--slots-dir',
        slotsDir,
        '--timeout',
        '20s',
        '--json',
      ]);
      const reloadWallMs = Date.now() - reloadT0;
      expect(reloadRes.exitCode, `stdout=${reloadRes.stdout}\nstderr=${reloadRes.stderr}`).toBe(0);
      const reloadJson = parseJsonStdout<{ ok: boolean; reloaded: boolean; status: HostSlotsStatus }>(reloadRes);

      const ledgerDuringReload = readJsonl<{ t: string; at: number; slot: string; pid: number }>(chanLedger).slice(
        countBeforeReload,
      );
      const reloadDisc = ledgerDuringReload.find((e) => e.t === 'disconnected');
      const reloadConn = ledgerDuringReload.find((e) => e.t === 'connected');
      const reloadGapMs =
        reloadDisc && reloadConn ? Math.max(0, reloadConn.at - reloadDisc.at) : reloadDisc ? reloadWallMs : 0;

      console.info(
        `[after-metrics] handoverGapMs=${handoverGapMs} reloadGapMs=${reloadGapMs} reloadWallMs=${reloadWallMs} keeperPid=${keeperPidBeforeReload}->${reloadJson.status.keeperPid} childPid=${childPidBeforeReload}->${reloadJson.status.slots.a?.pid}`,
      );

      expect(reloadJson.ok).toBe(true);
      expect(reloadJson.reloaded).toBe(true);
      expect(reloadJson.status.state).toBe('steady');
      expect(reloadJson.status.keeperPid).toBe(keeperPidBeforeReload);
      expect(reloadJson.status.keeperVersion).toBe('0.1.20261208040000+newkeeper');
      expect(reloadJson.status.keeperFingerprint).toBe(fpChanged);
      expect(reloadJson.status.keeperRestartNeeded).toBe(false);
      expect(reloadJson.status.keeperRestartReason).toContain('matches current slot');
      // Adopted running child: exact same PID, 0 ms channel consumer gap!
      expect(reloadJson.status.slots.a?.pid).toBe(childPidBeforeReload);
      expect(reloadGapMs).toBe(0);
      expect(reloadGapMs).toBeLessThanOrEqual(handoverGapMs);

      // Existing host client remained connected and sees the reloaded keeper status.
      const liveStatus = await until(async () => {
        const s = await liveClient.hostSlotsStatus();
        return s.keeperVersion === '0.1.20261208040000+newkeeper' ? s : false;
      }, 5_000);
      expect(liveStatus.keeperRestartNeeded).toBe(false);
      expect(liveStatus.slots.a?.pid).toBe(childPidBeforeReload);

      // 9c: Chained second keeper-reload on an ALREADY-adopted child also preserves PID & 0 ms gap,
      //     and a subsequent update drains the adopted child cleanly with zero overlap!
      const countBeforeReload2 = readJsonl(chanLedger).length;
      const reload2Res = await runCli(DAEMON_CLI_DIST, [
        'host',
        'keeper-reload',
        '--slots-dir',
        slotsDir,
        '--timeout',
        '20s',
        '--json',
      ]);
      expect(reload2Res.exitCode, reload2Res.stderr).toBe(0);
      const reload2Json = parseJsonStdout<{ ok: boolean; status: HostSlotsStatus }>(reload2Res);
      expect(reload2Json.status.slots.a?.pid).toBe(childPidBeforeReload);
      expect(readJsonl<{ t: string }>(chanLedger).slice(countBeforeReload2).some((e) => e.t === 'disconnected')).toBe(
        false,
      );

      const upd3 = await runCli(DAEMON_CLI_DIST, [
        'host',
        'update',
        slotV4,
        '--slots-dir',
        slotsDir,
        '--wait-probation',
        '--probation',
        '600ms',
        '--json',
      ]);
      expect(upd3.exitCode, upd3.stderr).toBe(0);
      const stV4 = parseJsonStdout<{ ok: boolean; status: HostSlotsStatus }>(upd3).status;
      expect(stV4.state).toBe('steady');
      expect(stV4.activeSlot).toBe('b');
      expect(stV4.keeperRestartNeeded).toBe(false);

      // 9d: Reload again so Slot B child is adopted, then SIGKILL keeper -> adopted child MUST self-drain (zero orphan)!
      const adoptedPidB = stV4.slots.b?.pid!;
      const reload3Res = await runCli(DAEMON_CLI_DIST, [
        'host',
        'keeper-reload',
        '--slots-dir',
        slotsDir,
        '--timeout',
        '20s',
        '--json',
      ]);
      expect(reload3Res.exitCode, reload3Res.stderr).toBe(0);
      expect(parseJsonStdout<{ status: HostSlotsStatus }>(reload3Res).status.slots.b?.pid).toBe(adoptedPidB);

      await keeper.sigkill();
      await until(() => !isAlive(adoptedPidB), 10_000);
      expect(isAlive(adoptedPidB)).toBe(false);

      // 9e: Write a corrupted `adopt` record into `keeper.json` before starting a fresh keeper ->
      //     adoption fails cleanly, clears `adopt`, reconciles via `settle()`, and serves steady with zero overlap!
      const keeperJsonPath = join(slotsDir, 'keeper.json');
      const rawKeeperJson = JSON.parse(readFileSync(keeperJsonPath, 'utf8')) as Record<string, unknown>;
      rawKeeperJson.adopt = {
        slot: 'b',
        version: '0.1.20261208040500+afterreload',
        pid: adoptedPidB,
        socketPath: join(slotsDir, 'adopt.sock'),
        token: 'corrupted-token',
        at: Date.now(),
        expiresAt: Date.now() + 15_000,
      };
      writeFileSync(keeperJsonPath, JSON.stringify(rawKeeperJson, null, 2) + '\n', { mode: 0o600 });

      const keeper2 = startKeeper(
        join(slotV4, 'bin', 'aio'),
        ['--slots-dir', slotsDir, '--config', cfgPath, '--probation', '600ms'],
        slotsDir,
      );
      const stAfterRestart = await until(async () => {
        const s = await queryHostStatus(slotsDir);
        return s.state === 'steady' && s.activeSlot === 'b' ? s : false;
      }, 15_000);
      expect(stAfterRestart.slots.b?.pid).toBeGreaterThan(0);
      expect(JSON.parse(readFileSync(keeperJsonPath, 'utf8')).adopt).toBeUndefined();

      // Verify max concurrent channel consumers across the ENTIRE test run NEVER exceeded 1!
      const allEvents = readJsonl<{ t: string; pid: number }>(chanLedger);
      const activePids = new Set<number>();
      let maxConcurrent = 0;
      for (const ev of allEvents) {
        if (ev.t === 'connected') {
          activePids.add(ev.pid);
          if (activePids.size > maxConcurrent) maxConcurrent = activePids.size;
        } else if (ev.t === 'disconnected') {
          activePids.delete(ev.pid);
        }
      }
      expect(maxConcurrent).toBe(1);

      await keeper2.stop();
      return;
    }

    await keeper.stop();
  }, 120_000);

  it('10. double host handover within seconds while remote executor replays keeps active session streaming and reports health.replay #TS-6 #TS-10', async () => {
    const root = makeTmpDir('aio2s-t10-');
    const dataDir = join(root, 'data');
    const slotsDir = join(root, 'slots');
    const chanLedger = join(root, 'chan-ledger.jsonl');
    const harnessLedger = join(root, 'harness-ledger.jsonl');
    const execPort = await freePort();

    const chanMod = writeFakeChannelModule(root);
    const harnessMod = writeFakeHarnessModule(root);
    const cfgPath = writeBaseConfig(root, {
      dataDir,
      channelMod: chanMod,
      channelConfig: { ledgerPath: chanLedger },
      harnessMod,
      harnessConfig: { ledgerPath: harnessLedger },
      extraHarnesses: {
        remoteBox: { use: 'remote', machine: 'box-r2', target: 'fake' },
      },
      defaultHarness: 'remoteBox',
      executorsPort: execPort,
    });

    const slotASrc = makeSlotDir(root, 'src-a', { version: '0.1.0' });
    const slotBSrc = makeSlotDir(root, 'src-b', { version: '0.2.0' });
    const slotCSrc = makeSlotDir(root, 'src-c', { version: '0.3.0' });
    const keeper = startKeeper(
      join(slotASrc, 'bin', 'aio'),
      ['--slots-dir', slotsDir, '--config', cfgPath, '--seed', slotASrc, '--probation', '400ms'],
      slotsDir,
      { AIO_KEEPER_STEADY_HEALTH_INTERVAL_MS: '200' },
    );

    await until(async () => (await queryHostStatus(slotsDir)).state === 'steady', 30_000);
    const sockPath = join(dataDir, 'run', 'aio.sock');

    const invRes = await runCli(DAEMON_CLI_DIST, [
      'executor',
      'invite',
      'box-r2',
      '--approved',
      '--config',
      cfgPath,
      '--socket',
      sockPath,
    ]);
    expect(invRes.exitCode, invRes.stderr).toBe(0);
    const inviteLink = invRes.stdout.trim().split('\n')[0]!.trim();

    const execStateDir = join(root, 'exec-state');
    const execWorkDir = join(root, 'exec-work');
    mkdirSync(execWorkDir, { recursive: true });
    const execCfgFile = join(root, 'exec-config.json');
    const execRecord = join(root, 'exec-record.jsonl');
    writeFileSync(
      execCfgFile,
      JSON.stringify({
        hosts: {},
        harnesses: {
          fake: {
            use: 'bridge',
            command: process.execPath,
            args: [...SOURCE_LOADER, FAKE_BRIDGE_HARNESS],
            env: { RECORD: execRecord },
          },
        },
        cwdRoots: [execWorkDir],
        defaultCwd: execWorkDir,
        observe: { enabled: false },
      }),
      'utf8',
    );

    const joinRes = await runCli(EXECUTOR_CLI_DIST, [
      'join',
      inviteLink,
      '--no-run',
      '--state',
      execStateDir,
      '--config',
      execCfgFile,
    ]);
    expect(joinRes.exitCode, joinRes.stderr).toBe(0);

    const execProc = spawnTracked(
      process.execPath,
      [EXECUTOR_CLI_DIST, 'run', '--state', execStateDir, '--config', execCfgFile, '--verbose'],
      { cwd: REPO_ROOT, env: privateHomesEnv(), stdio: ['ignore', 'pipe', 'pipe'] },
    );
    let execLog = '';
    execProc.stderr?.on('data', (c: Buffer) => (execLog += c.toString('utf8')));
    execProc.stdout?.on('data', (c: Buffer) => (execLog += c.toString('utf8')));

    const { client: c1 } = await connectHostClient(sockPath);
    await until(async () => {
      const machines = await c1.machines();
      return machines.some((m) => m.name === 'box-r2' && m.state === 'ready');
    }, 10_000);

    // Start a streaming turn emitting 12 items over ~2.4s on the remote machine.
    const sessionKey = 'local:remote-stream';
    await c1.input(sessionKey, 'tick 12 200', 'queue', 'in_stream_1');
    await until(async () => {
      const h = await c1.sessionHistory(sessionKey);
      return h.events.some((e) => e.body.t === 'item.completed');
    }, 10_000);
    c1.close();

    // Perform two rapid handovers back-to-back while the remote executor streams & replays.
    const upd1 = await runCli(DAEMON_CLI_DIST, [
      'host',
      'update',
      slotBSrc,
      '--slots-dir',
      slotsDir,
      '--wait-probation',
      '--probation',
      '400ms',
      '--json',
    ]);
    expect(upd1.exitCode, upd1.stderr + upd1.stdout).toBe(0);

    const upd2 = await runCli(DAEMON_CLI_DIST, [
      'host',
      'update',
      slotCSrc,
      '--slots-dir',
      slotsDir,
      '--wait-probation',
      '--probation',
      '400ms',
      '--json',
    ]);
    expect(upd2.exitCode, upd2.stderr).toBe(0);

    const { client: c3 } = await connectHostClient(sockPath);
    await until(async () => {
      const machines = await c3.machines();
      return machines.some((m) => m.name === 'box-r2' && m.state === 'ready');
    }, 15_000);

    await until(async () => {
      const h = await c3.sessionHistory(sessionKey);
      return h.events.some((e) => e.body.t === 'turn.completed');
    }, 20_000);

    const hist = await c3.sessionHistory(sessionKey, { limit: 100 });
    const itemTitles = hist.events
      .filter((e): e is SessionEvent & { body: { t: 'item.completed'; item: { title?: string } } } => e.body.t === 'item.completed')
      .map((e) => e.body.item.title);
    expect(itemTitles).toEqual(Array.from({ length: 12 }, (_, i) => `tick ${i + 1}`));
    expect(
      hist.events.some(
        (e) => e.body.t === 'text.snapshot' && e.body.final && e.body.text === 'ticked 12',
      ),
    ).toBe(true);

    // Send a post-handover turn to confirm the session continues streaming smoothly.
    await c3.input(sessionKey, 'after double handover', 'queue', 'in_stream_2');
    await until(async () => {
      const h = await c3.sessionHistory(sessionKey, { limit: 100 });
      return h.events.some((e) => e.body.t === 'text.snapshot' && e.body.text === 'echo: after double handover');
    }, 15_000);
    c3.close();

    const status = await until(async () => {
      const s = await queryHostStatus(slotsDir);
      return (s.health?.replay?.eventsApplied ?? 0) >= 5 ? s : false;
    }, 5_000);
    expect(status.state).toBe('steady');
    expect(status.activeSlot).toBe('a');
    expect(status.health?.ok).toBe(true);
    expect(status.health?.eventLoopLagMs).toBeGreaterThanOrEqual(0);
    expect(status.health?.maxEventLoopDelayMs).toBeGreaterThanOrEqual(0);
    expect(status.health?.replay?.eventsApplied).toBeGreaterThanOrEqual(5);

    expect(execLog).toMatch(/1012|handover|resumed/i);
    await keeper.stop();
  }, 120_000);
});
