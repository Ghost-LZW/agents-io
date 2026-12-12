import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { waitExit } from '@agents-io/testkit';
import { LocalClient } from '@agents-io/kernel';
import type { HostSlotsStatus } from '@agents-io/protocol';
import {
  DAEMON_CLI_DIST,
  trackedCleanups,
  until,
  makeTmpDir,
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
  it('11. two-slot handover confirms when log.sqlite holds a driven pane session with hand-resumed observe_json (no origin) and deleted pin #RS-10 #TS-3', async () => {
    const root = makeTmpDir('aio2s-t11-');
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

    const slotASrc = makeSlotDir(root, 'src-a', { version: '0.1.0' });
    const slotBSrc = makeSlotDir(root, 'src-b', { version: '0.2.0' });
    const keeper = startKeeper(
      join(slotASrc, 'bin', 'aio'),
      ['--slots-dir', slotsDir, '--config', cfgPath, '--seed', slotASrc, '--probation', '400ms'],
      slotsDir,
      { AIO_KEEPER_STEADY_HEALTH_INTERVAL_MS: '200' },
    );

    await until(async () => (await queryHostStatus(slotsDir)).state === 'steady', 15_000);
    const sockPath = join(dataDir, 'run', 'aio.sock');

    // Run one turn on a driven session first so `log.sqlite` and its tables are fully initialized.
    const { client: c1 } = await connectHostClient(sockPath);
    const sessionKey = 'mod:hub:hand-resumed-pane';
    await c1.input(sessionKey, 'initial turn', 'queue', 'in_hr_1');
    await until(async () => {
      const h = await c1.sessionHistory(sessionKey);
      return h.events.some((e) => e.body.t === 'turn.completed');
    }, 10_000);
    c1.close();

    // Inject the exact damaged outage row shape into `log.sqlite` (place flag with pane + session.placed +
    // observe_json lacking origin + deleted daemon_session_agents pin).
    const { DatabaseSync } = await import('node:sqlite');
    const db = new DatabaseSync(join(dataDir, 'log.sqlite'));
    try {
      const handObserve = {
        input: 'pane',
        answers: 'screen',
        interrupt: 'keys',
        fidelity: 'transcript',
        where: 'herdr w2:p9',
        pane: { mux: 'herdr', server: 'default', id: 'w2:p9' },
        note: "messages are typed into herdr w2:p9 (running without agents-io's settings: model, environment)",
      };
      db.prepare('INSERT OR REPLACE INTO daemon_flags (name, value) VALUES (?, ?)').run(
        `place:${sessionKey}`,
        JSON.stringify({ machine: 'box-a', instance: '@box-a/claude', kind: 'claude-code', pane: { label: 'Driven' } }),
      );
      db.prepare(
        `UPDATE session_index
         SET agent = COALESCE(agent, 'default'),
             pane_json = ?,
             observe_json = ?,
             observe_native = 'nat-hand-1',
             natives_json = '{"@box-a/claude":"nat-hand-1"}'
         WHERE session_key = ?`,
      ).run(JSON.stringify(handObserve.pane), JSON.stringify(handObserve), sessionKey);
      db.prepare('DELETE FROM daemon_session_agents WHERE session_key = ?').run(sessionKey);
    } finally {
      db.close();
    }

    // Two-slot update MUST activate Slot B cleanly and confirm probation (never boot-fatal, never degraded!).
    const upd = await runCli(DAEMON_CLI_DIST, [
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
    expect(upd.exitCode, upd.stderr + upd.stdout).toBe(0);

    const status = await queryHostStatus(slotsDir);
    expect(status.state).toBe('steady');
    expect(status.activeSlot).toBe('b');

    // Verify Slot B repaired the pin and classified the session as host-driven (`observed: false`).
    const dbVerify = new DatabaseSync(join(dataDir, 'log.sqlite'), { readOnly: true });
    try {
      const pinRow = dbVerify
        .prepare('SELECT agent FROM daemon_session_agents WHERE session_key = ?')
        .get(sessionKey) as { agent: string } | undefined;
      expect(pinRow?.agent).toBe('default');
    } finally {
      dbVerify.close();
    }
    const { client: c2 } = await connectHostClient(sockPath);
    const sessions = await c2.sessions();
    const info = sessions.find((s) => s.sessionKey === sessionKey);
    expect(info).toBeDefined();
    expect(info?.placement?.startedBy).toBe('host');

    // A normal driven session turn runs cleanly on the new slot.
    await c2.input('local:post-handover', 'hello slot b', 'queue', 'in_hr_2');
    await until(async () => {
      const h = await c2.sessionHistory('local:post-handover');
      return h.events.some((e) => e.body.t === 'turn.completed');
    }, 10_000);
    c2.close();

    await keeper.stop();
  }, 120_000);

  it('12. reports same-fatal diagnostic in aio host update error and aio host status when both slots die with the same daemon fatal #TS-6 #TS-8', async () => {
    const root = makeTmpDir('aio2s-t12-');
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

    const slotASrc = makeSlotDir(root, 'src-a', { version: '0.1.0' });
    const slotBSrc = makeSlotDir(root, 'src-b', { version: '0.1.1' });

    const keeper = startKeeper(
      join(slotASrc, 'bin', 'aio'),
      ['--slots-dir', slotsDir, '--config', cfgPath, '--seed', slotASrc, '--probation', '400ms'],
      slotsDir,
      { AIO_KEEPER_STEPBACK_BACKOFF_MS: '50,50' },
    );
    await until(async () => {
      const s = await queryHostStatus(slotsDir);
      return s.state === 'steady' && s.activeSlot === 'a' ? s : false;
    }, 15_000);

    // Introduce a real fatal-on-purpose shared DB state condition (schema newer than code) while Slot A is steady.
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
    const db = new DatabaseSync(join(dataDir, 'log.sqlite'));
    try {
      db.prepare('UPDATE aio_schema_meta SET schema_version = 99, min_reader_version = 99 WHERE id = 1').run();
    } finally {
      db.close();
    }

    // `aio host update --skip-preflight` bypasses live-state preflight so we exercise post-handover
    // step-back: activates Slot B (fails with schema incompatible), steps back to Slot A (same fatal!), and enters degraded.
    const upd = await runCli(DAEMON_CLI_DIST, [
      'host',
      'update',
      slotBSrc,
      '--slots-dir',
      slotsDir,
      '--skip-preflight',
      '--wait',
      '--probation',
      '400ms',
    ]);
    expect(upd.exitCode).toBe(1);
    expect(upd.stderr).toContain('previous slot a (0.1.0) failed with the same fatal as slot b (0.1.1)');
    expect(upd.stderr).toContain('state, data, or environment');
    expect(upd.stderr).toContain('99');

    // `aio host status` (both human text and JSON) surfaces the exact same-fatal diagnostic and daemon fatal line.
    const stHuman = await runCli(DAEMON_CLI_DIST, ['host', 'status', '--slots-dir', slotsDir]);
    expect(stHuman.exitCode).toBe(0);
    expect(stHuman.stdout).toContain('degraded:');
    expect(stHuman.stdout).toContain('previous slot a (0.1.0) failed with the same fatal as slot b (0.1.1)');
    expect(stHuman.stdout).toContain('99');

    const stJson = await queryHostStatus(slotsDir);
    expect(stJson.state).toBe('degraded');
    expect(stJson.degradedReason).toContain('previous slot a (0.1.0) failed with the same fatal as slot b (0.1.1)');
    expect(stJson.degradedReason).toContain('99');

    await keeper.stop();
  }, 120_000);

  it('13. what a kept daemon starts never inherits the keeper\'s control: an agent in a harness session runs `aio exec run` there; the slot it comes from stays', async () => {
    const root = makeTmpDir('aio2s-t13-');
    const dataDir = join(root, 'data');
    const slotsDir = join(root, 'slots');
    const harnessLedger = join(root, 'harness-ledger.jsonl');
    const harnessMod = writeFakeHarnessModule(root);
    const cfgPath = writeBaseConfig(root, { dataDir, harnessMod, harnessConfig: { ledgerPath: harnessLedger } });
    const slotASrc = makeSlotDir(root, 'src-a', { version: '0.1.0' });
    const keeper = startKeeper(join(slotASrc, 'bin', 'aio'), ['--slots-dir', slotsDir, '--config', cfgPath, '--seed', slotASrc, '--probation', '400ms'], slotsDir);
    await until(async () => {
      const s = await queryHostStatus(slotsDir);
      return s.state === 'steady' && s.activeSlot === 'a' ? s : false;
    }, 15_000);
    const local = await LocalClient.connect(join(dataDir, 'run', 'aio.sock'));
    trackedCleanups.push(() => local.close());
    await local.input('local:main', 'KEEPER_ENV_CHECK', 'queue', 'in_env_1');
    const check = await until(() => readJsonl<{ t: string; status: number; stdout: string; stderr: string }>(harnessLedger).find((e) => e.t === 'env_check'), 10_000);
    expect(check.stderr).toBe('');
    expect(check.status).toBe(0);
    expect(JSON.parse(check.stdout)).toMatchObject({ AIO_KEEPER_CONTROL: null, AIO_PREWARM: null, AIO_KEEPER_GEN: null, AIO_SLOTS_DIR: null, AIO_SLOT: 'a' });
    expect(JSON.parse(check.stdout).AIO_SLOT_DIR).toBeTruthy();
    await keeper.stop();
  }, 60_000);

  it('14. a keeper stopped from outside mid-probation (SIGTERM, as the kubelet evicting its pod) leaves why and what it did last on the slots volume; one killed outright leaves its last step; the next keeper cites either where it marks the release failed', async () => {
    const root = makeTmpDir('aio2s-t14-');
    const dataDir = join(root, 'data');
    const slotsDir = join(root, 'slots');
    const harnessMod = writeFakeHarnessModule(root);
    const cfgPath = writeBaseConfig(root, { dataDir, harnessMod, harnessConfig: { ledgerPath: join(root, 'harness-ledger.jsonl') } });
    const slotASrc = makeSlotDir(root, 'src-a', { version: '0.1.0' });
    const slotBSrc = makeSlotDir(root, 'src-b', { version: '0.2.0' });
    const slotCSrc = makeSlotDir(root, 'src-c', { version: '0.2.1' });
    const keepArgs = ['--slots-dir', slotsDir, '--config', cfgPath, '--probation', '60s'];
    const readLast = () => JSON.parse(readFileSync(join(slotsDir, 'keeper-last.json'), 'utf8')) as {
      pid: number;
      state?: string;
      pending?: { version: string };
      steps: Array<{ what: string }>;
      exit?: { why: string };
    };
    const updateOnProbation = async (src: string) => {
      const upd = await runCli(DAEMON_CLI_DIST, ['host', 'update', src, '--slots-dir', slotsDir, '--probation', '60s', '--wait', '--json']);
      expect(upd.exitCode, upd.stderr + upd.stdout).toBe(0);
      expect(parseJsonStdout<{ status: HostSlotsStatus }>(upd).status.state).toBe('probation');
    };
    const steadyOnA = () =>
      until(async () => {
        const s = await queryHostStatus(slotsDir);
        return s.state === 'steady' && s.activeSlot === 'a' ? s : false;
      }, 20_000);

    // 14a: SIGTERM to the keeper while 0.2.0 is on probation.
    const keeper1 = startKeeper(join(slotASrc, 'bin', 'aio'), [...keepArgs, '--seed', slotASrc], slotsDir);
    await steadyOnA();
    await updateOnProbation(slotBSrc);
    const during = readLast();
    expect(during.pid).toBe(keeper1.proc.pid);
    expect(during.state).toBe('probation');
    expect(during.pending?.version).toBe('0.2.0');
    expect(during.exit).toBeUndefined();

    keeper1.proc.kill('SIGTERM');
    await waitExit(keeper1.proc.pid!, 10_000);
    expect(keeper1.proc.exitCode).toBe(0);
    const ended = readLast();
    expect(ended.exit?.why).toBe('SIGTERM received');
    expect(ended.pending?.version).toBe('0.2.0');
    expect(ended.steps.some((s) => /state handing_over -> probation/.test(s.what))).toBe(true);
    expect(ended.steps.at(-1)?.what).toBe('stopped: serve child drained');

    const keeper2 = startKeeper(join(slotASrc, 'bin', 'aio'), keepArgs, slotsDir);
    const st2 = await steadyOnA();
    const failed = st2.failed.find((f) => f.version === '0.2.0');
    expect(failed?.reason).toBe('keeper_died_during_probation');
    expect(failed?.detail).toMatch(new RegExp(`^keeper pid ${keeper1.proc.pid} v0\\.1\\.0 ended: SIGTERM received at .*; last: stopped: serve child drained`));
    expect(st2.previousKeeper).toBe(failed?.detail);
    const statusText = await runCli(DAEMON_CLI_DIST, ['host', 'status', '--slots-dir', slotsDir]);
    expect(statusText.stdout).toContain('keeper_died_during_probation (keeper pid');
    expect(statusText.stdout).toContain('previous keeper: keeper pid');
    // The refusal of the same release again says it too.
    const again = await runCli(DAEMON_CLI_DIST, ['host', 'update', slotBSrc, '--slots-dir', slotsDir, '--json']);
    expect(again.exitCode).toBe(65);
    expect(again.stdout + again.stderr).toContain('SIGTERM received');
    const history = readFileSync(join(slotsDir, 'keeper-history.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l) as { pid: number; exit?: { why: string } });
    expect(history.at(-1)).toMatchObject({ pid: keeper1.proc.pid, exit: { why: 'SIGTERM received' } });

    // 14b: SIGKILL (out of memory, the node gone): no reason, but the last step is there and the next keeper says so.
    await updateOnProbation(slotCSrc);
    await keeper2.sigkill();
    const killed = readLast();
    expect(killed.exit).toBeUndefined();
    expect(killed.pending?.version).toBe('0.2.1');
    const keeper3 = startKeeper(join(slotASrc, 'bin', 'aio'), keepArgs, slotsDir);
    const st3 = await steadyOnA();
    expect(st3.failed.find((f) => f.version === '0.2.1')?.detail).toMatch(
      new RegExp(`^keeper pid ${keeper2.proc.pid} v0\\.1\\.0 ended without a word \\(killed outright.*\\); last: .*probation`),
    );
    await keeper3.stop();
  }, 120_000);
});
