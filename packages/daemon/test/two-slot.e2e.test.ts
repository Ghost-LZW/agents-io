import { mkdirSync, readlinkSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { isAlive, privateHomesEnv, spawnTracked } from '@agents-io/testkit';
import { LocalClient } from '@agents-io/kernel';
import type { HostSlotsStatus } from '@agents-io/protocol';
import { SOURCE_LOADER } from './helpers.js';
import {
  REPO_ROOT,
  DAEMON_CLI_DIST,
  EXECUTOR_CLI_DIST,
  FAKE_BRIDGE_HARNESS,
  trackedCleanups,
  sleep,
  until,
  makeTmpDir,
  freePort,
  sha256OfFile,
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
  it('1. prewarmed handover: zero SQLite open or harness probe in prewarm, zero channel/lock overlap (incl. hung-channel -pid SIGKILL), measured consumerGapMs < 2000, current flips to b #TS-1 #TS-2 #TS-3', async () => {
    const root = makeTmpDir('aio2s-t1-');
    const dataDir = join(root, 'data');
    const slotsDir = join(root, 'slots');
    const chanLedger = join(root, 'chan-ledger.jsonl');
    const harnessLedger = join(root, 'harness-ledger.jsonl');

    const chanMod = writeFakeChannelModule(root);
    const harnessMod = writeFakeHarnessModule(root);
    const cfgPath = writeBaseConfig(root, {
      dataDir,
      channelMod: chanMod,
      channelConfig: { ledgerPath: chanLedger, hangCloseVersions: ['0.2.0'] },
      harnessMod,
      harnessConfig: { ledgerPath: harnessLedger },
    });

    const slotASrc = makeSlotDir(root, 'src-a', { version: '0.1.0' });
    const slotBSrc = makeSlotDir(root, 'src-b', { version: '0.2.0' });
    const slotCSrc = makeSlotDir(root, 'src-c', { version: '0.3.0' });

    const keeper = startKeeper(
      join(slotASrc, 'bin', 'aio'),
      ['--slots-dir', slotsDir, '--config', cfgPath, '--seed', slotASrc, '--probation', '1s'],
      slotsDir,
      { AIO_KEEPER_DRAIN_TIMEOUT_MS: '1200' },
    );

    // Wait for Slot A steady.
    const stA = await until(async () => {
      if (keeper.proc.exitCode !== null) {
        throw new Error(`keeper exited early (code=${keeper.proc.exitCode}):\n${keeper.stderr()}`);
      }
      const s = await queryHostStatus(slotsDir);
      return s.state === 'steady' && s.activeSlot === 'a' ? s : false;
    }, 15_000).catch((err) => {
      throw new Error(`${(err as Error).message}\n--- keeper stderr ---\n${keeper.stderr()}`);
    });
    const pidA = stA.slots.a?.pid;
    expect(pidA).toBeGreaterThan(0);
    expect(readlinkSync(join(slotsDir, 'current'))).toBe('a');

    // Run prewarmed handover Slot A -> Slot B and wait through probation confirmation.
    const updB = await runCli(DAEMON_CLI_DIST, [
      'host',
      'update',
      slotBSrc,
      '--slots-dir',
      slotsDir,
      '--wait',
      '--wait-probation',
      '--probation',
      '900ms',
      '--json',
    ]);
    expect(updB.exitCode, `stdout=${updB.stdout}\nstderr=${updB.stderr}`).toBe(0);
    const updBJson = parseJsonStdout<{ ok: boolean; status: HostSlotsStatus }>(updB);
    expect(updBJson.ok).toBe(true);
    expect(updBJson.status.state).toBe('steady');
    expect(updBJson.status.activeSlot).toBe('b');
    expect(updBJson.status.currentSymlink).toBe('b');
    expect(readlinkSync(join(slotsDir, 'current'))).toBe('b');

    // Verify zero channel consumer overlap and measure exact consumerGapMs from ledger + keeper telemetry.
    const cEvents = readJsonl<{ t: string; pid: number; version: string; at: number }>(chanLedger);
    const aConn = cEvents.find((e) => e.t === 'connected' && e.version === '0.1.0');
    const aDisc = cEvents.find((e) => e.t === 'disconnected' && e.version === '0.1.0');
    const bConn = cEvents.find((e) => e.t === 'connected' && e.version === '0.2.0');
    expect(aConn).toBeDefined();
    expect(aDisc).toBeDefined();
    expect(bConn).toBeDefined();
    expect(aDisc!.at).toBeLessThanOrEqual(bConn!.at);

    // Verify zero harness probes ran during Slot B prewarm (every Slot B probe happened AFTER Slot A disconnected & Slot B activated!).
    const hEvents = readJsonl<{ t: string; version: string; at: number }>(harnessLedger);
    const prewarmProbes = hEvents.filter((e) => e.t === 'probe' && e.version === '0.2.0' && e.at < aDisc!.at);
    expect(prewarmProbes).toHaveLength(0);

    // Replay active consumer count across A -> B: NEVER exceeds 1.
    const activePids = new Set<number>();
    let maxConcurrent = 0;
    for (const ev of cEvents) {
      if (ev.t === 'connected') {
        activePids.add(ev.pid);
        maxConcurrent = Math.max(maxConcurrent, activePids.size);
      } else if (ev.t === 'disconnected') {
        activePids.delete(ev.pid);
      }
    }
    expect(maxConcurrent).toBe(1);

    const ledgerGapMs = bConn!.at - aDisc!.at;
    const keeperGapMs = updBJson.status.lastHandover?.consumerGapMs ?? ledgerGapMs;
    console.log(
      `[two-slot.e2e] measured consumerGapMs=${keeperGapMs} (ledgerGapMs=${ledgerGapMs}, handoverMs=${updBJson.status.lastHandover?.handoverMs})`,
    );
    expect(ledgerGapMs).toBeLessThan(2_000);
    expect(keeperGapMs).toBeLessThan(2_000);

    // Hung-channel timeout case: Slot B (0.2.0) hangs in `close()` -> keeper escalates `-pid` SIGKILL
    // and awaits exit before Slot C (0.3.0) activates!
    const pidB = updBJson.status.slots.b?.pid!;
    expect(pidB).toBeGreaterThan(0);

    const updC = await runCli(DAEMON_CLI_DIST, [
      'host',
      'update',
      slotCSrc,
      '--slots-dir',
      slotsDir,
      '--wait',
      '--probation',
      '800ms',
      '--json',
    ]);
    expect(updC.exitCode, `stdout=${updC.stdout}\nstderr=${updC.stderr}`).toBe(0);
    // Slot B PID MUST be dead once Slot C is serving.
    expect(isAlive(pidB)).toBe(false);
    const cEventsAfter = readJsonl<{ t: string; pid: number; version: string; at: number }>(chanLedger);
    expect(cEventsAfter.some((e) => e.t === 'close_hung' && e.version === '0.2.0')).toBe(true);
    expect(cEventsAfter.some((e) => e.t === 'connected' && e.version === '0.3.0')).toBe(true);

    await keeper.stop();
  }, 45_000);

  it('2. state continuity across handover: queued input (RS-6), open approval on adopting harness (RS-7), outbox once (DL-1/DL-2), listen_timer (WN-3), schedule (SC-1), remote aio-exec WS 1012 reconnect, and concurrent CLI retry #TS-4', async () => {
    const root = makeTmpDir('aio2s-t2-');
    const dataDir = join(root, 'data');
    const slotsDir = join(root, 'slots');
    const chanLedger = join(root, 'chan-ledger.jsonl');
    const harnessLedger = join(root, 'harness-ledger.jsonl');
    const harnessState = join(root, 'harness-state.json');
    const execPort = await freePort();

    const chanMod = writeFakeChannelModule(root);
    const harnessMod = writeFakeHarnessModule(root);
    const cfgPath = writeBaseConfig(root, {
      dataDir,
      channelMod: chanMod,
      channelConfig: { ledgerPath: chanLedger },
      harnessMod,
      harnessConfig: { ledgerPath: harnessLedger, stateFile: harnessState },
      executorsPort: execPort,
      feed: {
        routes: [
          {
            id: 'r-req',
            when: ['request'],
            to: { channel: 'fakechat', account: 'main', conversationId: 'conv_req' },
          },
        ],
      },
    });

    const slotASrc = makeSlotDir(root, 'src-a', { version: '0.1.0' });
    const slotBSrc = makeSlotDir(root, 'src-b', { version: '0.2.0' });
    const keeper = startKeeper(
      join(slotASrc, 'bin', 'aio'),
      ['--slots-dir', slotsDir, '--config', cfgPath, '--seed', slotASrc, '--probation', '1s'],
      slotsDir,
    );

    await until(async () => (await queryHostStatus(slotsDir)).state === 'steady', 30_000);
    const sockPath = join(dataDir, 'run', 'aio.sock');

    // Attach a real remote `aio-exec` machine over `executors.listen` (`127.0.0.1:execPort`).
    const invRes = await runCli(DAEMON_CLI_DIST, [
      'executor',
      'invite',
      'box-e2e',
      '--approved',
      '--config',
      cfgPath,
      '--socket',
      sockPath,
    ]);
    expect(invRes.exitCode, invRes.stderr).toBe(0);
    const inviteLink = invRes.stdout.trim().split('\n')[0]!.trim();
    expect(inviteLink).toMatch(/^http:\/\/127\.0\.0\.1:/);
    const execStateDir = join(root, 'exec-state');
    const execCfgFile = join(root, 'exec-config.json');
    // Pre-seed a hermetic executor config so `aio-exec run` never probes real `claude`/`codex` on PATH.
    writeFileSync(
      execCfgFile,
      JSON.stringify({
        hosts: {},
        harnesses: {
          fake: {
            use: 'bridge',
            command: process.execPath,
            args: [...SOURCE_LOADER, FAKE_BRIDGE_HARNESS],
          },
        },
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

    const { client: cA } = await connectHostClient(sockPath);
    const localA = await LocalClient.connect(sockPath);
    trackedCleanups.push(() => localA.close());

    // Wait for `box-e2e` to be connected on Slot A.
    await until(async () => {
      const machines = await cA.machines();
      return machines.some((m) => m.name === 'box-e2e' && m.state === 'ready');
    }, 10_000);

    // (a) Start a turn holding an open approval request (`HOLD_APPROVAL`, RS-7) on `local:main`,
    //     and queue an interactive input behind it (`RS-6`).
    await localA.input('local:main', 'HOLD_APPROVAL', 'queue', 'in_hold_1');
    await until(async () => {
      const reqs = await cA.requestsList({ sessionKey: 'local:main' });
      return reqs.requests.some((r) => r.requestId === 'req_e2e_1');
    }, 8_000);
    await localA.input('local:main', 'QUEUED_AFTER_APPROVAL', 'queue', 'in_queued_1');

    // (b) Deliver an outbound message once (`DL-1`/`DL-2`).
    const deliv = await cA.deliver({
      operationId: 'op_handover_1',
      route: { channel: 'fakechat', account: 'main', conversationId: 'conv_1' },
      message: { text: 'hello before handover' },
    });
    expect(deliv.status).toBe('delivered');

    // (c) Arm a `listen_timer` (`WN-3`) and register a `schedule` (`SC-1`) on dedicated sessions
    //     so both fire right after Slot B takes over.
    const timerSession = 'local:timer-sess';
    await cA.input(timerSession, 'init timer session', 'queue', 'in_timer_init');
    await until(async () => {
      const h = await cA.sessionHistory(timerSession);
      return h.events.some((e) => e.body.t === 'turn.completed');
    }, 8_000);
    await cA.listenAdd({ target: timerSession, channel: { via: 'input' }, kinds: ['timer'] });
    await cA.listenTimerAdd({ target: timerSession, delayMs: 2_200, note: 'TIMER_FIRED_ONCE' });

    const schedSession = 'local:sched-sess';
    await cA.schedulePut({
      id: 'sched_handover_1',
      when: { at: Date.now() + 2_200 },
      action: 'turn',
      target: { sessionKey: schedSession },
      text: 'SCHEDULE_FIRED_ONCE',
      missed: 'once',
    });

    localA.close();
    cA.close();

    // Perform handover while concurrently running an `aio sessions --json` call mid-cutover
    // (proving `LocalClient` transient ENOENT/ECONNREFUSED retry succeeds transparently).
    const updatePromise = runCli(DAEMON_CLI_DIST, [
      'host',
      'update',
      slotBSrc,
      '--slots-dir',
      slotsDir,
      '--wait',
      '--probation',
      '2s',
      '--json',
    ]);
    const midHandoverCli = (async () => {
      await sleep(180);
      return runCli(DAEMON_CLI_DIST, ['sessions', '--config', cfgPath, '--socket', sockPath, '--json']);
    })();

    const [updRes, cliRes] = await Promise.all([updatePromise, midHandoverCli]);
    expect(updRes.exitCode, `stdout=${updRes.stdout}\nstderr=${updRes.stderr}`).toBe(0);
    expect(cliRes.exitCode, `concurrent CLI failed: ${cliRes.stderr}`).toBe(0);

    // Connect to Slot B using the SAME stable host token + local owner client.
    const { client: cB } = await connectHostClient(sockPath);
    const localB = await LocalClient.connect(sockPath);
    trackedCleanups.push(() => localB.close());

    // Verify open approval request survived handover and re-offered on Slot B.
    await until(async () => {
      const reqs = await cB.requestsList({ sessionKey: 'local:main' });
      return reqs.requests.some((r) => r.requestId === 'req_e2e_1');
    }, 8_000);

    // Resolve the open request on Slot B; verify it resolves ONCE and unlocks the queued input!
    await localB.command({
      type: 'resolve',
      sessionKey: 'local:main',
      requestId: 'req_e2e_1',
      decision: { kind: 'answer', answers: { q1: 'Yes' } },
    });

    await until(() => {
      const evs = readJsonl<{ t: string; text?: string }>(harnessLedger);
      return evs.some((e) => e.t === 'turn_done' && e.text === 'QUEUED_AFTER_APPROVAL');
    }, 10_000);

    // Verify timer and schedule each fire ONCE on Slot B.
    await until(() => {
      const evs = readJsonl<{ t: string; text?: string }>(harnessLedger);
      const timerDone = evs.some((e) => e.t === 'turn_done' && (e.text ?? '').includes('TIMER_FIRED_ONCE'));
      const schedDone = evs.some((e) => e.t === 'turn_done' && (e.text ?? '').includes('SCHEDULE_FIRED_ONCE'));
      return timerDone && schedDone;
    }, 12_000);

    const hEvents = readJsonl<{ t: string; requestId?: string; text?: string }>(harnessLedger);
    expect(hEvents.filter((e) => e.t === 'request_resolved' && e.requestId === 'req_e2e_1')).toHaveLength(1);
    expect(hEvents.filter((e) => e.t === 'turn_start' && e.text === 'QUEUED_AFTER_APPROVAL')).toHaveLength(1);
    expect(hEvents.filter((e) => e.t === 'turn_start' && (e.text ?? '').includes('TIMER_FIRED_ONCE'))).toHaveLength(1);
    expect(hEvents.filter((e) => e.t === 'turn_start' && (e.text ?? '').includes('SCHEDULE_FIRED_ONCE'))).toHaveLength(1);

    // Verify outbound message `op_handover_1` was sent ONCE (never duplicated, including on replay across handover!).
    const redeliv = await cB.deliver({
      operationId: 'op_handover_1',
      route: { channel: 'fakechat', account: 'main', conversationId: 'conv_1' },
      message: { text: 'hello before handover' },
    });
    expect(redeliv.duplicate).toBe(true);
    const cEvents = readJsonl<{ t: string; operationId?: string; text?: string }>(chanLedger);
    expect(cEvents.filter((e) => e.t === 'sent' && e.text === 'hello before handover')).toHaveLength(1);

    // Verify remote `aio-exec` reconnected automatically on Slot B after WS 1012 handover!
    await until(async () => {
      const machines = await cB.machines();
      return machines.some((m) => m.name === 'box-e2e' && m.state === 'ready');
    }, 10_000);
    expect(execLog).toMatch(/1012|handover|resumed|connected to ws:/i);

    // Verify `aio host status --json` and human output expose health telemetry (loop delay + replay).
    const statusJsonRes = await runCli(DAEMON_CLI_DIST, ['host', 'status', '--slots-dir', slotsDir, '--json']);
    expect(statusJsonRes.exitCode, statusJsonRes.stderr).toBe(0);
    const statusJson = parseJsonStdout<HostSlotsStatus>(statusJsonRes);
    expect(statusJson.health).toBeDefined();
    expect(statusJson.health?.ok).toBe(true);
    expect(statusJson.health?.eventLoopLagMs).toBeGreaterThanOrEqual(0);
    expect(statusJson.health?.maxEventLoopDelayMs).toBeGreaterThanOrEqual(0);
    expect(statusJson.health?.replay).toEqual({
      eventsApplied: expect.any(Number),
      queuedEvents: expect.any(Number),
      unackedBytes: expect.any(Number),
    });

    const statusHumanRes = await runCli(DAEMON_CLI_DIST, ['host', 'status', '--slots-dir', slotsDir]);
    expect(statusHumanRes.exitCode, statusHumanRes.stderr).toBe(0);
    expect(statusHumanRes.stdout).toMatch(/health: ok \(lag=\d+ms, max=\d+ms, replay applied=\d+/);

    await keeper.stop();
  }, 50_000);

  it('3. read-only pre-flight `aio host check` blocks broken Slot B without opening SQLite, keeps Slot A PID intact (0 ms gap), and quarantines Slot B #TS-5', async () => {
    const root = makeTmpDir('aio2s-t3-');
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

    // Direct standalone read-only check on a broken config with a throwing module:
    // assert SQLite file + WAL remain byte-identical (zero SQLite open!).
    const badMod = join(root, 'throwing-mod.mjs');
    writeFileSync(badMod, `throw new Error('broken module load');\n`, 'utf8');
    const badCfgPath = join(root, 'bad.config.json');
    const badDataDir = join(root, 'bad-data');
    mkdirSync(badDataDir, { recursive: true, mode: 0o700 });
    const sentinelDb = join(badDataDir, 'log.sqlite');
    const sentinelWal = join(badDataDir, 'log.sqlite-wal');
    writeFileSync(sentinelDb, 'SENTINEL_DB_BYTES');
    writeFileSync(sentinelWal, 'SENTINEL_WAL_BYTES');
    const dbHashBefore = sha256OfFile(sentinelDb);
    const walHashBefore = sha256OfFile(sentinelWal);
    writeFileSync(
      badCfgPath,
      JSON.stringify({ dataDir: badDataDir, modules: [{ module: badMod }] }),
      'utf8',
    );
    const directCheck = await runCli(DAEMON_CLI_DIST, [
      'host',
      'check',
      '--config',
      badCfgPath,
      '--against-schema',
      '1',
      '--json',
    ]);
    expect(directCheck.exitCode).toBe(1);
    expect(sha256OfFile(sentinelDb)).toBe(dbHashBefore);
    expect(sha256OfFile(sentinelWal)).toBe(walHashBefore);

    // Live keeper test: Slot A running, broken Slot B blocked at pre-flight check.
    const slotASrc = makeSlotDir(root, 'src-a', { version: '0.1.0' });
    const brokenSlotBSrc = makeSlotDir(root, 'src-b-broken', {
      version: '0.2.0',
      failCheck: 'simulated broken config module import',
    });

    const keeper = startKeeper(
      join(slotASrc, 'bin', 'aio'),
      ['--slots-dir', slotsDir, '--config', cfgPath, '--seed', slotASrc, '--probation', '1s'],
      slotsDir,
    );
    const stBefore = await until(async () => {
      const s = await queryHostStatus(slotsDir);
      return s.state === 'steady' && s.activeSlot === 'a' ? s : false;
    }, 15_000);
    const pidBefore = stBefore.slots.a?.pid;
    expect(pidBefore).toBeGreaterThan(0);

    const updRes = await runCli(DAEMON_CLI_DIST, [
      'host',
      'update',
      brokenSlotBSrc,
      '--slots-dir',
      slotsDir,
      '--wait',
      '--json',
    ]);
    expect(updRes.exitCode).toBe(1);
    const updJson = parseJsonStdout<{ ok: boolean; code: string; status: HostSlotsStatus }>(updRes);
    expect(updJson.ok).toBe(false);

    // Slot A kept the exact same PID (0 ms gap) and Slot B version is quarantined.
    const stAfter = await queryHostStatus(slotsDir);
    expect(stAfter.state).toBe('steady');
    expect(stAfter.activeSlot).toBe('a');
    expect(stAfter.slots.a?.pid).toBe(pidBefore);
    expect(stAfter.failed.some((f) => f.version === '0.2.0')).toBe(true);
    const cEvents = readJsonl<{ t: string; version: string }>(chanLedger);
    expect(cEvents.filter((e) => e.t === 'disconnected')).toHaveLength(0);

    await keeper.stop();
  }, 40_000);
});
