import { chmodSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { LocalClient, readTokenFile, tokenPath } from '@agents-io/kernel';
import type { HostSlotsStatus, SlotsChanged } from '@agents-io/protocol';
import { MIN_READER_VERSION, SCHEMA_VERSION } from '@agents-io/session';
import {
  DAEMON_CLI_DIST,
  DAEMON_CLI_URL,
  until,
  makeTmpDir,
  freePort,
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
  it('7. $AIO_TENANT isolation, --version/-V, --wait & --wait-probation, keeper-reload (execve), host.slots feature, host.slots.status, AdminStatus.slots, and slots.changed optIn #TS-10', async () => {
    const root = makeTmpDir('aio2s-t7-');
    const dataDir = join(root, 'data');
    const slotsDir = join(root, 'slots');
    const chanLedger = join(root, 'chan-ledger.jsonl');
    const harnessLedger = join(root, 'harness-ledger.jsonl');
    const consolePort = await freePort();

    const chanMod = writeFakeChannelModule(root);
    const harnessMod = writeFakeHarnessModule(root);
    const cfgPath = writeBaseConfig(root, {
      dataDir,
      channelMod: chanMod,
      channelConfig: { ledgerPath: chanLedger },
      harnessMod,
      harnessConfig: { ledgerPath: harnessLedger },
      consolePort,
    });

    const slotASrc = makeSlotDir(root, 'src-a', { version: '0.1.0' });
    const slotBSrc = makeSlotDir(root, 'src-b', {
      version: '0.2.0',
      keeperFingerprint: `sha256:${'b'.repeat(64)}`,
    });

    // Verify `aio --version`, `aio -V`, and `aio host version --json`.
    const vLong = await runCli(join(slotASrc, 'bin', 'aio'), ['--version']);
    expect(vLong.exitCode).toBe(0);
    expect(vLong.stdout).toContain('0.1.0');
    const vShort = await runCli(join(slotASrc, 'bin', 'aio'), ['-V']);
    expect(vShort.exitCode).toBe(0);
    expect(vShort.stdout).toContain('0.1.0');
    const vJson = await runCli(join(slotASrc, 'bin', 'aio'), ['host', 'version', '--json']);
    expect(vJson.exitCode).toBe(0);
    expect(parseJsonStdout(vJson)).toMatchObject({
      version: '0.1.0',
      schemaVersion: SCHEMA_VERSION,
      minReaderVersion: MIN_READER_VERSION,
      keeperProtocol: 1,
    });

    const keeper = startKeeper(
      join(slotASrc, 'bin', 'aio'),
      ['--slots-dir', slotsDir, '--config', cfgPath, '--seed', slotASrc, '--probation', '800ms'],
      slotsDir,
    );
    await until(async () => (await queryHostStatus(slotsDir)).state === 'steady', 30_000);
    const sockPath = join(dataDir, 'run', 'aio.sock');

    // 1. `$AIO_TENANT` is ignored by `aio host status`, while `--tenant other` is refused with exit 2.
    const envTenantStatus = await runCli(
      DAEMON_CLI_DIST,
      ['host', 'status', '--slots-dir', slotsDir, '--json'],
      { env: { AIO_TENANT: 'other' } },
    );
    expect(envTenantStatus.exitCode, envTenantStatus.stderr).toBe(0);
    const cliStatus = parseJsonStdout<HostSlotsStatus>(envTenantStatus);
    expect(cliStatus.state).toBe('steady');
    expect(cliStatus.activeSlot).toBe('a');

    const flagTenantRefused = await runCli(DAEMON_CLI_DIST, [
      '--tenant',
      'other',
      'host',
      'status',
      '--slots-dir',
      slotsDir,
    ]);
    expect(flagTenantRefused.exitCode).toBe(2);

    // 2. Host-role `LocalClient` with `optIn: ['slots']`, `host.slots` feature, `host.slots.status`, and `AdminStatus.slots`.
    const { client, hello } = await connectHostClient(sockPath, {
      name: 'e2e-cp',
      consumer: 'e2e-cp',
      optIn: ['slots'],
    });
    expect(hello.features).toContain('host.slots');
    expect(hello.optIn).toContain('slots');

    const pushed: SlotsChanged[] = [];
    client.onSlotsChanged((f) => pushed.push(f));

    // Wait until keeper has synced status into daemon (`host.slots.status` and `GET /api/status`).
    const rpcStatus = await until(async () => {
      try {
        return await client.hostSlotsStatus();
      } catch {
        return false;
      }
    }, 5_000);
    expect(rpcStatus).toMatchObject({
      state: cliStatus.state,
      activeSlot: cliStatus.activeSlot,
      currentSymlink: cliStatus.currentSymlink,
      keeperVersion: cliStatus.keeperVersion,
      keeperPid: cliStatus.keeperPid,
    });

    const hostToken = readTokenFile(tokenPath(sockPath));
    const httpRes = await fetch(`http://127.0.0.1:${consolePort}/api/status`, {
      headers: { Authorization: `Bearer ${hostToken}` },
    });
    expect(httpRes.status).toBe(200);
    const adminBody = (await httpRes.json()) as { slots?: HostSlotsStatus };
    expect(adminBody.slots).toMatchObject({
      state: cliStatus.state,
      activeSlot: cliStatus.activeSlot,
      currentSymlink: cliStatus.currentSymlink,
      keeperVersion: cliStatus.keeperVersion,
    });

    // 3. `aio host update --wait --wait-probation` parses cleanly and triggers `slots.changed` events!
    const updRes = await runCli(DAEMON_CLI_DIST, [
      'host',
      'update',
      slotBSrc,
      '--slots-dir',
      slotsDir,
      '--wait',
      '--wait-probation',
      '--probation',
      '800ms',
      '--json',
    ]);
    expect(updRes.exitCode, updRes.stderr).toBe(0);
    const updJson = parseJsonStdout<{ ok: boolean; status: HostSlotsStatus }>(updRes);
    expect(updJson.ok).toBe(true);
    expect(updJson.status.state).toBe('steady');
    expect(updJson.status.activeSlot).toBe('b');
    expect(updJson.status.keeperRestartNeeded).toBe(true);
    // `slots.changed` was pushed to the opted-in host-role connection before cutover (`prewarming`/`handing_over`).
    expect(pushed.length).toBeGreaterThanOrEqual(1);
    expect(pushed.some((p) => p.type === 'slots.changed' && (p.status.state === 'prewarming' || p.status.state === 'handing_over'))).toBe(true);

    // 4. `aio host keeper-reload` cleanly reloads via `process.execve` (when supported in this Node runtime).
    if (typeof (process as unknown as { execve?: unknown }).execve === 'function') {
      const reloadRes = await runCli(DAEMON_CLI_DIST, [
        'host',
        'keeper-reload',
        '--slots-dir',
        slotsDir,
        '--timeout',
        '20s',
        '--json',
      ]);
      expect(reloadRes.exitCode, `stdout=${reloadRes.stdout}\nstderr=${reloadRes.stderr}`).toBe(0);
      const reloadJson = parseJsonStdout<{ ok: boolean; reloaded: boolean; status: HostSlotsStatus }>(reloadRes);
      expect(reloadJson.ok).toBe(true);
      expect(reloadJson.reloaded).toBe(true);
      expect(reloadJson.status.state).toBe('steady');
      expect(reloadJson.status.keeperRestartNeeded).toBe(false);
      expect(reloadJson.status.keeperVersion).toBe('0.2.0');
    }

    await keeper.stop();
  }, 120_000);

  it('8. --env-file reaches pre-flight check, slot-bundled plugins & release.json hand over cleanly, and broken plugin export fails pre-flight before handover #TS-5', async () => {
    const root = makeTmpDir('aio2s-t8-');
    const dataDir = join(root, 'data');
    const slotsDir = join(root, 'slots');
    const cfgDir = join(root, 'etc-aio');
    const secretDir = join(root, 'secrets');
    mkdirSync(cfgDir, { recursive: true, mode: 0o700 });
    mkdirSync(secretDir, { recursive: true, mode: 0o700 });

    const envFile = join(secretDir, 'host.env');
    writeFileSync(envFile, 'KEEPER_E2E_TOKEN=secret-from-env-file\n', { mode: 0o600 });

    const chanLedger = join(root, 'chan-ledger.jsonl');
    const harnessLedger = join(root, 'harness-ledger.jsonl');
    const harnessMod = writeFakeHarnessModule(root);

    // Config references bare-specifier plugin `slot-e2e-chan` and `env:KEEPER_E2E_TOKEN` (only in `--env-file`).
    const cfgPath = join(cfgDir, 'aio.config.json');
    writeFileSync(
      cfgPath,
      JSON.stringify(
        {
          dataDir,
          cwd: root,
          local: { principal: 'owner' },
          policy: { owners: ['e2e:owner'] },
          harnesses: {
            fake: {
              use: 'module',
              module: harnessMod,
              config: { ledgerPath: harnessLedger },
            },
          },
          defaultHarness: 'fake',
          channels: [
            {
              type: 'module',
              module: 'slot-e2e-chan',
              account: 'primary',
              config: { ledgerPath: chanLedger, token: 'env:KEEPER_E2E_TOKEN' },
            },
          ],
          console: { enabled: false },
        },
        null,
        2,
      ),
    );

    const makeRealPluginRelease = (
      name: string,
      version: string,
      pluginTag: string,
      brokenExport = false,
    ): string => {
      const dir = join(root, name);
      mkdirSync(join(dir, 'bin'), { recursive: true, mode: 0o700 });
      mkdirSync(join(dir, 'plugins', 'slot-e2e-chan', 'dist'), { recursive: true, mode: 0o700 });

      // Production-style release entrypoint: NO AIO_TEST_HOOKS and NO AIO_TEST_SLOT_VERSION.
      const binPath = join(dir, 'bin', 'aio');
      writeFileSync(
        binPath,
        `#!/usr/bin/env node\nconst { run } = await import(${JSON.stringify(DAEMON_CLI_URL)});\nrun(process.argv.slice(2));\n`,
        { mode: 0o755 },
      );
      chmodSync(binPath, 0o755);
      writeFileSync(join(dir, 'package.json'), JSON.stringify({ type: 'module', bin: { aio: './bin/aio' } }) + '\n');
      writeFileSync(join(dir, 'release.json'), JSON.stringify({ version }) + '\n');

      writeFileSync(
        join(dir, 'plugins', 'slot-e2e-chan', 'package.json'),
        JSON.stringify({
          name: 'slot-e2e-chan',
          type: 'module',
          exports: { '.': { import: './dist/index.js', default: './dist/index.js' } },
        }),
      );
      const pluginSrc = brokenExport
        ? `export const createChannel = 12345;\n`
        : `import { appendFileSync } from 'node:fs';
export function createChannel(init) {
  const cfg = init.config || {};
  return {
    id: 'e2e',
    caps: () => ({ threads: false, typing: false, reactions: false, edit: false, delete: false, files: false, interactive: false }),
    async start(ctx) {
      appendFileSync(cfg.ledgerPath, JSON.stringify({ event: 'start', tag: ${JSON.stringify(pluginTag)}, token: cfg.token, slot: process.env.AIO_SLOT }) + '\\n');
      ctx.onState?.({ connected: true });
      await new Promise((res) => {
        if (ctx.signal.aborted) { res(); return; }
        ctx.signal.addEventListener('abort', () => res(), { once: true });
      });
    },
    async send() { return { ok: true }; },
    async close() {},
  };
}
`;
      writeFileSync(join(dir, 'plugins', 'slot-e2e-chan', 'dist', 'index.js'), pluginSrc);
      return dir;
    };

    const relV1 = makeRealPluginRelease('rel-v1', '0.1.20261208080001+v1', 'plugin-v1');
    const relBroken = makeRealPluginRelease('rel-broken', '0.1.20261208080002+broken', 'plugin-broken', true);
    const relV2 = makeRealPluginRelease('rel-v2', '0.1.20261208080003+v2', 'plugin-v2');

    const keeper = startKeeper(
      join(relV1, 'bin', 'aio'),
      [
        '--slots-dir',
        slotsDir,
        '--config',
        cfgPath,
        '--env-file',
        envFile,
        '--seed',
        relV1,
        '--probation',
        '600ms',
      ],
      slotsDir,
    );

    const stV1 = await until(async () => {
      const s = await queryHostStatus(slotsDir);
      return s.state === 'steady' ? s : false;
    }, 15_000);
    expect(stV1.activeSlot).toBe('a');
    expect(stV1.slots.a?.version).toBe('0.1.20261208080001+v1');
    const slotAPidBefore = stV1.slots.a?.pid;
    expect(slotAPidBefore).toBeGreaterThan(0);

    // 1. Broken plugin export in relBroken is caught by pre-flight check (stage='check') BEFORE handover!
    const badUpd = await runCli(DAEMON_CLI_DIST, [
      'host',
      'update',
      relBroken,
      '--slots-dir',
      slotsDir,
      '--wait',
      '--json',
    ]);
    expect(badUpd.exitCode).toBe(1);
    const badJson = parseJsonStdout<{ ok: boolean; code: string; error: string; status: HostSlotsStatus }>(badUpd);
    expect(badJson.ok).toBe(false);
    expect(badJson.code).toBe('check_failed');
    expect(badJson.error).toContain('is not a function');
    expect(badJson.status.activeSlot).toBe('a');
    expect(badJson.status.slots.a?.pid).toBe(slotAPidBefore);
    expect(badJson.status.lastHandover).toBeUndefined();
    expect(badJson.status.failed.find((f) => f.version === '0.1.20261208080002+broken')?.stage).toBe('check');

    // 2. Valid relV2 passes pre-flight check WITH `--env-file` and loads Slot B's updated plugin-v2!
    const goodUpd = await runCli(DAEMON_CLI_DIST, [
      'host',
      'update',
      relV2,
      '--slots-dir',
      slotsDir,
      '--wait-probation',
      '--probation',
      '600ms',
      '--json',
    ]);
    expect(goodUpd.exitCode, `stdout=${goodUpd.stdout}\nstderr=${goodUpd.stderr}`).toBe(0);
    const goodJson = parseJsonStdout<{ ok: boolean; status: HostSlotsStatus }>(goodUpd);
    expect(goodJson.ok).toBe(true);
    expect(goodJson.status.state).toBe('steady');
    expect(goodJson.status.activeSlot).toBe('b');
    expect(goodJson.status.currentSymlink).toBe('b');
    expect(goodJson.status.slots.b?.version).toBe('0.1.20261208080003+v2');

    const starts = readFileSync(chanLedger, 'utf8')
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { event: string; tag: string; token: string; slot: string });
    expect(starts).toEqual([
      { event: 'start', tag: 'plugin-v1', token: 'secret-from-env-file', slot: 'a' },
      { event: 'start', tag: 'plugin-v2', token: 'secret-from-env-file', slot: 'b' },
    ]);

    await keeper.stop();
  }, 50_000);
});
