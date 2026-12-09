import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { inspectGzipTarHeaders, readCurrentSlot } from '@agents-io/keeper';
import { ensurePrivateDir, writePrivateFile, type HostSlotsStatus } from '@agents-io/protocol';
// @ts-expect-error ESM build script without .d.ts
import { buildExecBundle } from '../../../scripts/build-exec-bundle.mjs';
import { hostDir, tokenPath } from '../src/paths.js';
import { FakeHost, HOST_ID, TOKEN, loader, root } from './helpers.js';

const BUNDLE_DIST_MAIN = join(root, 'packages', 'executor', 'dist', 'main.js');
const SOURCE_MAIN = join(root, 'packages', 'executor', 'src', 'main.ts');

const trackedProcs: ChildProcess[] = [];
const trackedDirs: string[] = [];
const trackedHosts: FakeHost[] = [];

function makeTmpDir(prefix = 'aioek-'): string {
  const dir = mkdtempSync(join('/tmp', prefix));
  trackedDirs.push(dir);
  return dir;
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function until<T>(
  fn: () => Promise<T | undefined | false> | T | undefined | false,
  timeoutMs = 20_000,
  pollMs = 50,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown;
  while (Date.now() < deadline) {
    try {
      const v = await fn();
      if (v !== undefined && v !== false) return v;
    } catch (err) {
      lastErr = err;
    }
    await sleep(pollMs);
  }
  throw new Error(`timed out after ${timeoutMs}ms${lastErr ? `: ${(lastErr as Error).message}` : ''}`);
}

function runNodeCli(
  entry: string,
  args: string[],
  opts: { env?: NodeJS.ProcessEnv; cwd?: string; useSourceLoader?: boolean } = {},
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return new Promise((resolveRun, rejectRun) => {
    const nodeArgs = opts.useSourceLoader ? [...loader, entry, ...args] : [entry, ...args];
    const child = spawn(process.execPath, nodeArgs, {
      cwd: opts.cwd,
      env: { ...process.env, ...opts.env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += String(d)));
    child.stderr.on('data', (d) => (stderr += String(d)));
    child.once('error', rejectRun);
    child.once('exit', (code, signal) => {
      resolveRun({ exitCode: code ?? (signal ? 128 : 1), stdout, stderr });
    });
  });
}

function startKeepProcess(
  entry: string,
  args: string[],
  env: NodeJS.ProcessEnv = {},
): { proc: ChildProcess; logs: string[] } {
  const logs: string[] = [];
  const proc = spawn(process.execPath, [entry, ...args], {
    env: {
      ...process.env,
      AIO_EXEC_PROBATION_MS: '350',
      AIO_KEEPER_HEALTH_INTERVAL_MS: '50',
      AIO_KEEPER_CHANNEL_GRACE_MS: '1000',
      AIO_KEEPER_DRAIN_TIMEOUT_MS: '3000',
      AIO_KEEPER_ROLLBACK_DRAIN_TIMEOUT_MS: '2000',
      AIO_KEEPER_STEPBACK_BACKOFF_MS: '30,60',
      ...env,
    },
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  proc.stdout?.on('data', (d) => logs.push(String(d)));
  proc.stderr?.on('data', (d) => logs.push(String(d)));
  trackedProcs.push(proc);
  return { proc, logs };
}

async function stopKeepProcess(proc: ChildProcess): Promise<void> {
  if (proc.exitCode !== null || proc.signalCode !== null) return;
  try {
    proc.kill('SIGTERM');
  } catch {
    return;
  }
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (proc.exitCode !== null || proc.signalCode !== null) return;
    await sleep(40);
  }
  if (proc.pid) {
    try {
      process.kill(-proc.pid, 'SIGKILL');
    } catch {
      try {
        proc.kill('SIGKILL');
      } catch {}
    }
  }
}

afterEach(async () => {
  for (const p of trackedProcs.splice(0)) {
    await stopKeepProcess(p);
  }
  for (const h of trackedHosts.splice(0)) {
    await h.close().catch(() => {});
  }
  for (const d of trackedDirs.splice(0)) {
    rmSync(d, { recursive: true, force: true });
  }
}, 30_000);

describe('aio exec keep, update, rollback, and portable bundle', () => {
  it('builds a zero-.node portable tarball that runs version and read-only check outside any monorepo #TS-5 #EU-1', async () => {
    const base = makeTmpDir('aioek-bundle-');
    const outDir = join(base, 'dist-exec');
    const bundle = await buildExecBundle({ root, outDir, version: '0.2.0-smoke.1' });

    expect(existsSync(bundle.tarballPath)).toBe(true);
    expect(existsSync(bundle.sha256Path)).toBe(true);
    const shaFileLine = readFileSync(bundle.sha256Path, 'utf8').trim();
    expect(shaFileLine.startsWith(bundle.sha256)).toBe(true);
    expect(createHash('sha256').update(readFileSync(bundle.tarballPath)).digest('hex')).toBe(
      bundle.sha256,
    );

    // Passes keeper tar header inspection and contains zero .node native addons.
    await inspectGzipTarHeaders(bundle.tarballPath);
    const listing = spawnSync('tar', ['-tzf', bundle.tarballPath], { encoding: 'utf8' });
    expect(listing.status).toBe(0);
    const entries = listing.stdout.split('\n').map((l) => l.trim()).filter(Boolean);
    expect(entries.some((e) => e.endsWith('.node'))).toBe(false);
    expect(entries.some((e) => e.includes('bufferutil') || e.includes('utf-8-validate'))).toBe(false);

    // Extract into an isolated directory under /tmp with zero parent node_modules.
    const isolated = makeTmpDir('aioek-iso-');
    const extractRes = spawnSync('tar', ['-xzf', bundle.tarballPath, '-C', isolated], {
      encoding: 'utf8',
    });
    expect(extractRes.status).toBe(0);

    const entry = join(isolated, 'packages', 'executor', 'dist', 'main.js');
    const ver = await runNodeCli(entry, ['version', '--json'], { cwd: isolated });
    expect(ver.exitCode, ver.stderr).toBe(0);
    const verJson = JSON.parse(ver.stdout) as Record<string, unknown>;
    expect(verJson.version).toBe('0.2.0-smoke.1');
    expect(verJson.schemaVersion).toBe(1);
    expect(verJson.minReaderVersion).toBe(1);
    expect(verJson.keeperProtocol).toBe(1);
    expect(String(verJson.keeperFingerprint)).toMatch(/^sha256:[0-9a-f]{64}$/);

    // Read-only `check --json` validates config + loads all configured harness ESM modules with zero lock.
    const cfgDir = makeTmpDir('aioek-cfg-');
    const stateDir = join(cfgDir, 'state');
    const cfgPath = join(cfgDir, 'config.json');
    writeFileSync(
      cfgPath,
      JSON.stringify({
        hosts: { [HOST_ID]: { url: 'ws://127.0.0.1:1/executor' } },
        harnesses: {
          claude: { use: 'claude-code' },
          codex: { use: 'codex' },
          br: { use: 'bridge', command: process.execPath, args: ['-e', '0'] },
        },
        observe: { enabled: false },
      }),
    );
    const chk = await runNodeCli(
      entry,
      ['check', '--config', cfgPath, '--state', stateDir, '--json'],
      { cwd: isolated },
    );
    expect(chk.exitCode, chk.stderr).toBe(0);
    const chkJson = JSON.parse(chk.stdout) as Record<string, unknown>;
    expect(chkJson.ok).toBe(true);
    expect(chkJson.version).toBe('0.2.0-smoke.1');
    expect(chkJson.harnesses).toEqual(['claude', 'codex', 'br']);
    // Strictly read-only: no lock file created.
    expect(existsSync(join(stateDir, 'lock'))).toBe(false);

    // Invalid config fails `check --json` honestly with exit 1.
    const badCfg = join(cfgDir, 'bad-config.json');
    writeFileSync(badCfg, '{not-json');
    const badChk = await runNodeCli(
      entry,
      ['check', '--config', badCfg, '--state', stateDir, '--json'],
      { cwd: isolated },
    );
    expect(badChk.exitCode).toBe(1);
    expect(JSON.parse(badChk.stdout)).toMatchObject({ ok: false, code: 'check_failed' });
  }, 30_000);

  it('supervises executor across auto-seed, tarball update, probation commit, and rollback with real FakeHost #TS-5 #TS-6 #EU-2', async () => {
    const base = makeTmpDir('aioek-e2e-');
    const bundleOut = join(base, 'bundles');
    const b1 = await buildExecBundle({ root, outDir: bundleOut, version: '0.1.0' });
    const b2 = await buildExecBundle({ root, outDir: bundleOut, version: '0.2.0' });

    const rel1Dir = join(base, 'rel-0.1.0');
    mkdirSync(rel1Dir, { recursive: true });
    expect(spawnSync('tar', ['-xzf', b1.tarballPath, '-C', rel1Dir]).status).toBe(0);

    const host = new FakeHost();
    trackedHosts.push(host);
    const url = await host.ready();

    const stateDir = join(base, 'state');
    const slotsDir = join(stateDir, 'slots');
    const work = join(base, 'work');
    mkdirSync(work, { recursive: true });
    ensurePrivateDir(hostDir(stateDir, HOST_ID));
    writePrivateFile(tokenPath(stateDir, HOST_ID), TOKEN);
    const cfgPath = join(base, 'config.json');
    writeFileSync(
      cfgPath,
      JSON.stringify({
        hosts: { [HOST_ID]: { url } },
        harnesses: {
          fake: {
            use: 'bridge',
            command: process.execPath,
            args: [join(root, 'harness', 'jsonl-bridge', 'test', 'fixtures', 'fake_harness.mjs')],
          },
        },
        cwdRoots: [work],
        defaultCwd: work,
        observe: { enabled: false },
      }),
    );

    const rel1Entry = join(rel1Dir, 'packages', 'executor', 'dist', 'main.js');
    // Safe auto-seed: rel1Dir has `release.json`, so `aio exec keep` without `--seed` auto-seeds slot `a`.
    const { proc, logs } = startKeepProcess(rel1Entry, [
      'keep',
      '--state',
      stateDir,
      '--config',
      cfgPath,
      '--probation',
      '350ms',
    ]);

    const hello1 = await host.hello(1).catch((e) => {
      throw new Error(`${e.message}\n${logs.join('')}`);
    });
    expect(hello1.exec.version).toBe('0.1.0');
    host.send({ t: 'resume', acks: {}, racks: {}, bindings: {}, jidKnown: true, syncN: 1 });

    const st1 = await until(async () => {
      const r = await runNodeCli(rel1Entry, ['status', '--state', stateDir, '--config', cfgPath, '--json']);
      if (r.exitCode !== 0) return false;
      const parsed = JSON.parse(r.stdout) as HostSlotsStatus;
      return parsed.state === 'steady' ? parsed : false;
    });
    expect(st1.activeSlot).toBe('a');
    expect(st1.currentSymlink).toBe('a');
    expect(st1.slots.a?.version).toBe('0.1.0');

    // Update to portable tarball v0.2.0 with --sha256 --wait-probation while FakeHost answers hello(2) with resume.
    const updPromise = runNodeCli(rel1Entry, [
      'update',
      b2.tarballPath,
      '--sha256',
      b2.sha256,
      '--state',
      stateDir,
      '--wait-probation',
      '--json',
    ]);
    const hello2 = await host.hello(2);
    expect(hello2.exec.version).toBe('0.2.0');
    host.send({ t: 'resume', acks: {}, racks: {}, bindings: {}, jidKnown: true, syncN: 2 });

    const upd = await updPromise;
    expect(upd.exitCode, upd.stderr + upd.stdout).toBe(0);
    const updJson = JSON.parse(upd.stdout) as { ok: boolean; status: HostSlotsStatus };
    expect(updJson.ok).toBe(true);
    expect(updJson.status.state).toBe('steady');
    expect(updJson.status.activeSlot).toBe('b');
    expect(updJson.status.currentSymlink).toBe('b');
    expect(updJson.status.slots.b?.version).toBe('0.2.0');

    // Rollback to slot `a` (v0.1.0) while FakeHost answers hello(3) with resume.
    const rbPromise = runNodeCli(rel1Entry, [
      'rollback',
      '--state',
      stateDir,
      '--wait-probation',
      '--json',
    ]);
    const hello3 = await host.hello(3);
    expect(hello3.exec.version).toBe('0.1.0');
    host.send({ t: 'resume', acks: {}, racks: {}, bindings: {}, jidKnown: true, syncN: 3 });

    const rb = await rbPromise;
    expect(rb.exitCode, rb.stderr + rb.stdout).toBe(0);
    const rbJson = JSON.parse(rb.stdout) as { ok: boolean; status: HostSlotsStatus };
    expect(rbJson.status.activeSlot).toBe('a');
    expect(rbJson.status.currentSymlink).toBe('a');
    expect(readCurrentSlot(slotsDir)).toBe('a');

    await stopKeepProcess(proc);
  }, 45_000);

  it('refuses dev keep without --seed, steps back & quarantines candidate failing reconnect, and enforces force/retry #TS-6 #TS-8 #EU-2', async () => {
    const base = makeTmpDir('aioek-sb-');

    // Dev checkout without `release.json` and without `--seed` must refuse rather than copying repo!
    const devState = join(base, 'dev-state');
    const devCfg = join(base, 'dev-cfg.json');
    writeFileSync(devCfg, JSON.stringify({ hosts: {}, harnesses: {}, observe: { enabled: false } }));
    const refuseDev = await runNodeCli(BUNDLE_DIST_MAIN, [
      'keep',
      '--state',
      devState,
      '--config',
      devCfg,
    ]);
    expect(refuseDev.exitCode).toBe(2);
    expect(refuseDev.stderr).toContain('--seed');

    const bundleOut = join(base, 'bundles');
    const b1 = await buildExecBundle({ root, outDir: bundleOut, version: '0.1.0' });
    const rel1Dir = join(base, 'rel-0.1.0');
    mkdirSync(rel1Dir, { recursive: true });
    expect(spawnSync('tar', ['-xzf', b1.tarballPath, '-C', rel1Dir]).status).toBe(0);

    // Create a broken candidate v0.3.0 that fails to keep host connected (crashes immediately after serving).
    const rel3Dir = join(base, 'rel-0.3.0');
    cpSync(rel1Dir, rel3Dir, { recursive: true, verbatimSymlinks: true });
    writeFileSync(
      join(rel3Dir, 'release.json'),
      JSON.stringify({ version: '0.3.0', format: 'portable-js', node: '>=24', entry: 'packages/executor/dist/main.js' }) + '\n',
    );
    const main3Path = join(rel3Dir, 'packages', 'executor', 'dist', 'main.js');
    const origMain3 = readFileSync(main3Path, 'utf8');
    // Crash right after `run` starts under keeper (passes `version` and `check`, fails probation).
    const crashSnippet = `if (process.env.AIO_KEEPER_CONTROL === '1' && process.env.AIO_PREWARM !== '1' && process.argv.includes('run')) { setTimeout(() => process.exit(1), 80); }\n`;
    writeFileSync(main3Path, origMain3.replace('#!/usr/bin/env node\n', `#!/usr/bin/env node\n${crashSnippet}`));
    chmodSync(main3Path, 0o755);

    const host = new FakeHost();
    trackedHosts.push(host);
    const url = await host.ready();

    const stateDir = join(base, 'state');
    const work = join(base, 'work');
    mkdirSync(work, { recursive: true });
    ensurePrivateDir(hostDir(stateDir, HOST_ID));
    writePrivateFile(tokenPath(stateDir, HOST_ID), TOKEN);
    const cfgPath = join(base, 'config.json');
    writeFileSync(
      cfgPath,
      JSON.stringify({
        hosts: { [HOST_ID]: { url } },
        harnesses: {
          fake: {
            use: 'bridge',
            command: process.execPath,
            args: [join(root, 'harness', 'jsonl-bridge', 'test', 'fixtures', 'fake_harness.mjs')],
          },
        },
        cwdRoots: [work],
        defaultCwd: work,
        observe: { enabled: false },
      }),
    );

    const rel1Entry = join(rel1Dir, 'packages', 'executor', 'dist', 'main.js');
    const { proc } = startKeepProcess(rel1Entry, [
      'keep',
      '--state',
      stateDir,
      '--config',
      cfgPath,
      '--probation',
      '350ms',
    ]);

    const hello1 = await host.hello(1);
    expect(hello1.exec.version).toBe('0.1.0');
    host.send({ t: 'resume', acks: {}, racks: {}, bindings: {}, jidKnown: true, syncN: 1 });

    await until(async () => {
      const r = await runNodeCli(rel1Entry, ['status', '--state', stateDir, '--json']);
      return r.exitCode === 0 && (JSON.parse(r.stdout) as HostSlotsStatus).state === 'steady';
    });

    // Update to crashing v0.3.0 with --wait-probation -> fails (exit 1), steps back to 0.1.0, quarantines 0.3.0!
    const failUpd = await runNodeCli(rel1Entry, [
      'update',
      rel3Dir,
      '--state',
      stateDir,
      '--wait-probation',
      '--json',
    ]);
    expect(failUpd.exitCode).toBe(1);

    const stAfter = await until(async () => {
      const r = await runNodeCli(rel1Entry, ['status', '--state', stateDir, '--json']);
      if (r.exitCode !== 0) return false;
      const parsed = JSON.parse(r.stdout) as HostSlotsStatus;
      return parsed.state === 'steady' && parsed.activeSlot === 'a' ? parsed : false;
    });
    expect(stAfter.failed.some((f) => f.version === '0.3.0')).toBe(true);

    // Re-attempting quarantined 0.3.0 without --retry refuses with exit 65 (`version_failed`).
    const retryRefused = await runNodeCli(rel1Entry, [
      'update',
      rel3Dir,
      '--state',
      stateDir,
      '--json',
    ]);
    expect(retryRefused.exitCode).toBe(65);
    expect(JSON.parse(retryRefused.stdout)).toMatchObject({ ok: false, code: 'version_failed' });

    // Re-attempting same version 0.1.0 without --force refuses with exit 65 (`same_version`); with --force succeeds.
    const sameRefused = await runNodeCli(rel1Entry, [
      'update',
      rel1Dir,
      '--state',
      stateDir,
      '--json',
    ]);
    expect(sameRefused.exitCode).toBe(65);
    expect(JSON.parse(sameRefused.stdout)).toMatchObject({ ok: false, code: 'same_version' });

    const linksBeforeForce = host.links.length;
    const forcePromise = runNodeCli(rel1Entry, [
      'update',
      rel1Dir,
      '--force',
      '--state',
      stateDir,
      '--wait-probation',
      '--json',
    ]);
    const helloForce = await host.hello(linksBeforeForce + 1);
    expect(helloForce.exec.version).toBe('0.1.0');
    host.send({ t: 'resume', acks: {}, racks: {}, bindings: {}, jidKnown: true, syncN: 4 });
    const forceOk = await forcePromise;
    expect(forceOk.exitCode, forceOk.stderr + forceOk.stdout).toBe(0);

    // Reload onto active version (`aio exec reload`): refuses on invalid config (changing nothing, no quarantine),
    // then hands over onto active slot on valid config with a new PID.
    const stPreReload = JSON.parse((await runNodeCli(rel1Entry, ['status', '--state', stateDir, '--json'])).stdout) as HostSlotsStatus;
    const preReloadSlot = stPreReload.activeSlot!;
    const preReloadPid = stPreReload.slots[preReloadSlot]!.pid!;
    const savedCfg = readFileSync(cfgPath, 'utf8');
    writeFileSync(cfgPath, '{ invalid json\n', { mode: 0o600 });
    const badReload = await runNodeCli(rel1Entry, ['reload', '--state', stateDir, '--config', cfgPath, '--wait', '--json']);
    expect(badReload.exitCode).toBe(1);
    const stAfterBadReload = JSON.parse((await runNodeCli(rel1Entry, ['status', '--state', stateDir, '--json'])).stdout) as HostSlotsStatus;
    expect(stAfterBadReload.slots[preReloadSlot]?.pid).toBe(preReloadPid);
    expect(stAfterBadReload.failed.some((f) => f.version === '0.1.0')).toBe(false);

    writeFileSync(cfgPath, savedCfg, { mode: 0o600 });
    const linksBeforeReload = host.links.length;
    const reloadPromise = runNodeCli(rel1Entry, [
      'reload',
      '--state',
      stateDir,
      '--config',
      cfgPath,
      '--wait-probation',
      '--json',
    ]);
    const helloReload = await host.hello(linksBeforeReload + 1);
    expect(helloReload.exec.version).toBe('0.1.0');
    host.send({ t: 'resume', acks: {}, racks: {}, bindings: {}, jidKnown: true, syncN: 5 });
    const reloadOk = await reloadPromise;
    expect(reloadOk.exitCode, reloadOk.stderr + reloadOk.stdout).toBe(0);
    const stAfterReload = JSON.parse(reloadOk.stdout).status as HostSlotsStatus;
    expect(stAfterReload.state).toBe('steady');
    expect(stAfterReload.activeSlot).toBe(preReloadSlot);
    expect(stAfterReload.slots[preReloadSlot]?.pid).not.toBe(preReloadPid);

    // Also verify `source-loader` can run `main.ts version --json` cleanly.
    const srcVer = await runNodeCli(SOURCE_MAIN, ['version', '--json'], { useSourceLoader: true });
    expect(srcVer.exitCode).toBe(0);
    expect(JSON.parse(srcVer.stdout)).toMatchObject({ version: '0.1.0', keeperProtocol: 1 });

    await stopKeepProcess(proc);
  }, 150_000);

  it('auto-reloads keeper via process.execve + adopt.sock with explicit --slots-dir and supports manual keeper-reload with zero FakeHost gap #TS-6 #TS-8 #EU-2', async () => {
    const base = makeTmpDir('aioek-adopt-');
    const bundleOut = join(base, 'bundles');
    const b1 = await buildExecBundle({ root, outDir: bundleOut, version: '0.1.0' });
    const b2 = await buildExecBundle({ root, outDir: bundleOut, version: '0.2.0' });

    const rel1Dir = join(base, 'rel-0.1.0');
    mkdirSync(rel1Dir, { recursive: true });
    expect(spawnSync('tar', ['-xzf', b1.tarballPath, '-C', rel1Dir]).status).toBe(0);

    // Build rel2Dir from b2 and append a harmless comment to `serve-keeper.js` so
    // EXECUTOR_SLOT_PROFILE.fingerprintCompanions detects a companion change and triggers
    // real post-probation `autoReloadKeeperAfterProbation` (`process.execve` + `adopt.sock`).
    const rel2Dir = join(base, 'rel-0.2.0');
    mkdirSync(rel2Dir, { recursive: true });
    expect(spawnSync('tar', ['-xzf', b2.tarballPath, '-C', rel2Dir]).status).toBe(0);
    const sk2Path = join(rel2Dir, 'packages', 'executor', 'dist', 'serve-keeper.js');
    writeFileSync(sk2Path, readFileSync(sk2Path, 'utf8') + '\n// keeper-companion-bumped-for-e2e\n');

    const host = new FakeHost();
    trackedHosts.push(host);
    const url = await host.ready();

    const stateDir = join(base, 'state');
    const customSlotsDir = join(base, 'custom-slots');
    const work = join(base, 'work');
    mkdirSync(work, { recursive: true });
    ensurePrivateDir(hostDir(stateDir, HOST_ID));
    writePrivateFile(tokenPath(stateDir, HOST_ID), TOKEN);
    const cfgPath = join(base, 'config.json');
    writeFileSync(
      cfgPath,
      JSON.stringify({
        hosts: { [HOST_ID]: { url } },
        harnesses: {
          fake: {
            use: 'bridge',
            command: process.execPath,
            args: [join(root, 'harness', 'jsonl-bridge', 'test', 'fixtures', 'fake_harness.mjs')],
          },
        },
        cwdRoots: [work],
        defaultCwd: work,
        observe: { enabled: false },
      }),
    );

    const rel1Entry = join(rel1Dir, 'packages', 'executor', 'dist', 'main.js');
    const { proc, logs } = startKeepProcess(rel1Entry, [
      'keep',
      '--slots-dir',
      customSlotsDir,
      '--state',
      stateDir,
      '--config',
      cfgPath,
      '--probation',
      '350ms',
    ]);

    const hello1 = await host.hello(1).catch((e) => {
      throw new Error(`${e.message}\n${logs.join('')}`);
    });
    expect(hello1.exec.version).toBe('0.1.0');
    host.send({ t: 'resume', acks: {}, racks: {}, bindings: {}, jidKnown: true, syncN: 1 });

    const st1 = await until(async () => {
      const r = await runNodeCli(rel1Entry, ['status', '--slots-dir', customSlotsDir, '--state', stateDir, '--json']);
      if (r.exitCode !== 0) return false;
      const parsed = JSON.parse(r.stdout) as HostSlotsStatus;
      return parsed.state === 'steady' ? parsed : false;
    });
    expect(st1.keeperVersion).toBe('0.1.0');
    expect(st1.activeSlot).toBe('a');
    expect(existsSync(join(stateDir, 'slots'))).toBe(false);

    // Update without --wait-probation first or with --wait-probation; here we wait for probation
    // to commit AND auto-reload (process.execve + adopt.sock) to complete in-place!
    const updPromise = runNodeCli(rel1Entry, [
      'update',
      rel2Dir,
      '--slots-dir',
      customSlotsDir,
      '--state',
      stateDir,
      '--wait-probation',
      '--json',
    ]);
    const hello2 = await host.hello(2);
    expect(hello2.exec.version).toBe('0.2.0');
    host.send({ t: 'resume', acks: {}, racks: {}, bindings: {}, jidKnown: true, syncN: 2 });

    const upd = await updPromise;
    expect(upd.exitCode, upd.stderr + upd.stdout).toBe(0);

    // Wait for automatic post-probation `process.execve` + `adopt.sock` handover to finish.
    const stAfterAuto = await until(async () => {
      const r = await runNodeCli(rel1Entry, ['status', '--slots-dir', customSlotsDir, '--state', stateDir, '--json']);
      if (r.exitCode !== 0) return false;
      const parsed = JSON.parse(r.stdout) as HostSlotsStatus;
      return parsed.state === 'steady' && parsed.keeperVersion === '0.2.0' && !parsed.keeperRestartNeeded
        ? parsed
        : false;
    });
    const adoptedPid = stAfterAuto.slots.b?.pid;
    expect(typeof adoptedPid).toBe('number');
    expect(stAfterAuto.activeSlot).toBe('b');
    expect(stAfterAuto.keeperVersion).toBe('0.2.0');
    expect(stAfterAuto.keeperRestartNeeded).toBe(false);
    // Zero FakeHost drop across automatic keeper-reload!
    expect(host.links.length).toBe(2);

    // Explicit `aio exec keeper-reload --slots-dir <customSlotsDir> --json` adopts the SAME child PID again!
    const kr = await runNodeCli(rel1Entry, [
      'keeper-reload',
      '--slots-dir',
      customSlotsDir,
      '--state',
      stateDir,
      '--json',
    ]);
    expect(kr.exitCode, kr.stderr + kr.stdout).toBe(0);
    expect(JSON.parse(kr.stdout)).toMatchObject({ ok: true, reloaded: true });

    const stAfterManual = await until(async () => {
      const r = await runNodeCli(rel1Entry, ['status', '--slots-dir', customSlotsDir, '--state', stateDir, '--json']);
      if (r.exitCode !== 0) return false;
      const parsed = JSON.parse(r.stdout) as HostSlotsStatus;
      return parsed.state === 'steady' ? parsed : false;
    });
    expect(stAfterManual.slots.b?.pid).toBe(adoptedPid);
    expect(stAfterManual.keeperVersion).toBe('0.2.0');
    // Still only 2 FakeHost links: the executor stayed connected through two keeper execve reloads!
    expect(host.links.length).toBe(2);

    await stopKeepProcess(proc);
  }, 150_000);

  it('rejects invalid CLI flag and positional combinations before command dispatch #TS-8', async () => {
    const cases: string[][] = [
      ['version', '--seed', '/tmp'],
      ['version', 'extra-arg'],
      ['check', '--force'],
      ['check', 'extra-arg'],
      ['update', 'src', '--seed', '/tmp'],
      ['update', 'src', 'extra-arg'],
      ['rollback', '--sha256', 'deadbeef'],
      ['rollback', '--retry'],
      ['rollback', 'extra-arg'],
      ['keeper-reload', '--wait'],
      ['keeper-reload', 'extra-arg'],
      ['status', '--wait-probation'],
      ['status', '--probation', '1s'],
      ['keep', '--timeout', '1s'],
      ['keep', '--dry-run'],
      ['run', '--slots-dir', '/tmp'],
      ['run', '--link'],
    ];

    for (const args of cases) {
      const res = await runNodeCli(BUNDLE_DIST_MAIN, args);
      expect(res.exitCode, `expected exit 2 for: ${args.join(' ')}\nstderr=${res.stderr}`).toBe(2);
    }
  }, 30_000);
});
