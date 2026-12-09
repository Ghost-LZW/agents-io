import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { readTokenFile, tokenPath } from '@agents-io/kernel';
import type { AdminStatus, HostSlotsStatus } from '@agents-io/protocol';
import { SOURCE_LOADER } from './helpers.js';

/*
 * Multi-process CLI E2E test for:
 * 1. `console.liveChannels` config-follow reporting on `aio host status --json` and Console `GET /api/status`
 *    (invalid file keeps daemon running & healthy; non-channel edits report "takes effect at the next start").
 * 2. `aio host reload [--wait]` (refuses broken config without changing PID or quarantining; applies valid config via handover).
 * 3. `aio host update <same-source> --force` agreeing with the keeper's `same_version` hint.
 */

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..', '..', '..');
const DAEMON_CLI_DIST = join(REPO_ROOT, 'packages', 'daemon', 'dist', 'cli.js');
const FAKE_BRIDGE_HARNESS = join(REPO_ROOT, 'harness', 'jsonl-bridge', 'test', 'fixtures', 'fake_harness.mjs');

const trackedProcs: ChildProcess[] = [];
const trackedDirs: string[] = [];

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function until<T>(fn: () => Promise<T | undefined | false> | T | undefined | false, timeoutMs = 20_000, pollMs = 50): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  let lastErr: unknown;
  while (Date.now() < deadline) {
    try {
      const val = await fn();
      if (val !== undefined && val !== false) return val;
    } catch (err) {
      lastErr = err;
    }
    await sleep(pollMs);
  }
  throw new Error(`timed out after ${timeoutMs}ms${lastErr ? `: ${(lastErr as Error).message}` : ''}`);
}

async function freePort(): Promise<number> {
  return new Promise<number>((resolvePort, reject) => {
    const srv = createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address();
      const port = typeof addr === 'object' && addr ? addr.port : 0;
      srv.close(() => resolvePort(port));
    });
  });
}

function runCli(
  args: string[],
  env: NodeJS.ProcessEnv = process.env,
  timeoutMs = 30_000,
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  return new Promise((resolveRun) => {
    const child = spawn(process.execPath, [DAEMON_CLI_DIST, ...args], {
      cwd: REPO_ROOT,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => (stdout += String(d)));
    child.stderr.on('data', (d) => (stderr += String(d)));
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
      resolveRun({ exitCode: 124, stdout, stderr });
    }, timeoutMs);
    child.once('exit', (code) => {
      clearTimeout(timer);
      resolveRun({ exitCode: code ?? 1, stdout, stderr });
    });
  });
}

afterEach(async () => {
  for (const proc of trackedProcs.splice(0).reverse()) {
    if (proc.pid && proc.exitCode === null) {
      try {
        process.kill(-proc.pid, 'SIGTERM');
      } catch {
        try {
          proc.kill('SIGTERM');
        } catch {
          // ignore
        }
      }
      await new Promise<void>((r) => {
        const t = setTimeout(() => {
          if (proc.pid) {
            try {
              process.kill(-proc.pid, 'SIGKILL');
            } catch {
              // ignore
            }
          }
          r();
        }, 5_000);
        proc.once('exit', () => {
          clearTimeout(t);
          r();
        });
      });
    }
  }
  for (const d of trackedDirs.splice(0).reverse()) {
    rmSync(d, { recursive: true, force: true });
  }
}, 20_000);

describe('aio host config-follow, reload, and --force CLI e2e', () => {
  it('reports invalid & non-channel config edits on aio host status --json and console status, reloads via aio host reload, and accepts aio host update --force #CF-2 #TS-5 #TS-10', async () => {
    const base = mkdtempSync(join('/tmp', 'aiocf-'));
    trackedDirs.push(base);
    const dataDir = join(base, 'data');
    const slotsDir = join(base, 'slots');
    const cfgPath = join(base, 'aio.config.json');
    const consolePort = await freePort();
    mkdirSync(dataDir, { recursive: true });

    const makeCfg = (extra: Record<string, unknown> = {}) => ({
      dataDir,
      harnesses: {
        fake: {
          use: 'bridge',
          command: process.execPath,
          args: [...SOURCE_LOADER, FAKE_BRIDGE_HARNESS],
        },
      },
      defaultHarness: 'fake',
      console: { enabled: true, host: '127.0.0.1', port: consolePort, liveChannels: true },
      ...extra,
    });
    writeFileSync(cfgPath, JSON.stringify(makeCfg(), null, 2) + '\n', { mode: 0o600 });

    const keeperEnv: NodeJS.ProcessEnv = {
      ...process.env,
      AIO_KEEPER_PROBATION_MS: '600',
      AIO_KEEPER_HEALTH_INTERVAL_MS: '150',
      AIO_KEEPER_STEADY_HEALTH_INTERVAL_MS: '2000',
    };

    const keepProc = spawn(
      process.execPath,
      [
        DAEMON_CLI_DIST,
        'host',
        'keep',
        '--slots-dir',
        slotsDir,
        '--config',
        cfgPath,
        '--seed',
        REPO_ROOT,
        '--link',
        '--probation',
        '600ms',
      ],
      {
        cwd: REPO_ROOT,
        env: keeperEnv,
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    trackedProcs.push(keepProc);
    let keepOut = '';
    keepProc.stdout.on('data', (d) => (keepOut += String(d)));
    keepProc.stderr.on('data', (d) => (keepOut += String(d)));
    let lastStatusOut = '';

    const getStatus = async (): Promise<HostSlotsStatus | false> => {
      const r = await runCli(['host', 'status', '--slots-dir', slotsDir, '--json'], keeperEnv, 5_000);
      lastStatusOut = `exit=${r.exitCode} out=${r.stdout.trim()} err=${r.stderr.trim()}`;
      if (r.exitCode !== 0) return false;
      return JSON.parse(r.stdout) as HostSlotsStatus;
    };

    const initial = await until(async () => {
      if (keepProc.exitCode !== null) {
        throw new Error(`keep exited early (${keepProc.exitCode}):\n${keepOut}`);
      }
      const s = await getStatus();
      return s && s.state === 'steady' && s.activeSlot === 'a' && s.slots.a?.pid ? s : false;
    }, 25_000).catch((err) => {
      throw new Error(`${(err as Error).message}\nlastStatus=${lastStatusOut}\nkeepOut:\n${keepOut}`);
    });
    const pid1 = initial.slots.a!.pid!;
    const hostToken = readTokenFile(tokenPath(join(dataDir, 'run', 'aio.sock')));

    // 1) Write invalid config on disk: `aio host status --json` and Console `GET /api/status`
    //    report configFollow.state === 'invalid' while daemon stays healthy & running on pid1.
    writeFileSync(cfgPath, '{ invalid json', { mode: 0o600 });
    const invalidStatus = await until(async () => {
      const s = await getStatus();
      return s && s.configFollow?.state === 'invalid' ? s : false;
    }, 10_000);
    expect(invalidStatus.state).toBe('steady');
    expect(invalidStatus.slots.a?.pid).toBe(pid1);
    expect(invalidStatus.configFollow?.error).toContain('not valid JSON');

    const consoleResp = await fetch(`http://127.0.0.1:${consolePort}/api/status`, {
      headers: { Authorization: `Bearer ${hostToken}` },
    });
    expect(consoleResp.status).toBe(200);
    const adminSt = (await consoleResp.json()) as AdminStatus;
    expect(adminSt.configFollow).toMatchObject({ state: 'invalid' });
    expect(adminSt.slots?.configFollow).toMatchObject({ state: 'invalid' });

    // 2) `aio host reload --wait` refuses broken config BEFORE handover: pid1 stays, failed[] stays empty!
    const badReload = await runCli(['host', 'reload', '--slots-dir', slotsDir, '--wait', '--json'], keeperEnv);
    expect(badReload.exitCode).toBe(1);
    const badReloadBody = JSON.parse(badReload.stdout);
    expect(badReloadBody.ok).toBe(false);
    expect(badReloadBody.status.slots.a.pid).toBe(pid1);
    expect(badReloadBody.status.failed).toEqual([]);

    // 3) Write valid config with a non-channel change (`outputTools: false`):
    //    configFollow recovers to state: 'ok', applied: 'restart', restartSections: ['outputTools'].
    writeFileSync(cfgPath, JSON.stringify(makeCfg({ outputTools: false }), null, 2) + '\n', { mode: 0o600 });
    const restartStatus = await until(async () => {
      const s = await getStatus();
      return s && s.configFollow?.state === 'ok' && s.configFollow.applied === 'restart' ? s : false;
    }, 10_000);
    expect(restartStatus.configFollow?.restartSections).toEqual(['outputTools']);
    expect(restartStatus.configFollow?.message).toContain('takes effect at the next start');

    // 4) `aio host reload --wait-probation` applies the non-channel change via preflight + handover
    //    onto the active slot (new PID, steady state, configFollow cleared).
    const okReload = await runCli(
      ['host', 'reload', '--slots-dir', slotsDir, '--wait-probation', '--probation', '600ms', '--json'],
      keeperEnv,
      45_000,
    );
    expect(okReload.exitCode, okReload.stderr + okReload.stdout + keepOut).toBe(0);
    const reloadBody = JSON.parse(okReload.stdout) as { ok: boolean; status: HostSlotsStatus };
    expect(reloadBody.ok).toBe(true);
    expect(reloadBody.status.state).toBe('steady');
    expect(reloadBody.status.activeSlot).toBe('a');
    expect(reloadBody.status.slots.a?.pid).not.toBe(pid1);
    expect(reloadBody.status.configFollow).toBeUndefined();
    const pid2 = reloadBody.status.slots.a!.pid!;

    // 5) `aio host update <same-source>` without --force refuses with exit 65 (`same_version`)
    //    whose hint mentions `--force` and `reload`; with `--force` it succeeds!
    const sameRefused = await runCli(
      ['host', 'update', REPO_ROOT, '--link', '--slots-dir', slotsDir, '--wait', '--json'],
      keeperEnv,
      30_000,
    );
    expect(sameRefused.exitCode).toBe(65);
    const sameBody = JSON.parse(sameRefused.stdout);
    expect(sameBody.code).toBe('same_version');
    expect(sameBody.hint).toContain('--force');
    expect(sameBody.hint).toContain('reload');

    const forceUpdate = await runCli(
      ['host', 'update', REPO_ROOT, '--link', '--force', '--slots-dir', slotsDir, '--wait-probation', '--probation', '600ms', '--json'],
      keeperEnv,
      45_000,
    );
    expect(forceUpdate.exitCode, forceUpdate.stderr + forceUpdate.stdout + keepOut).toBe(0);
    const forceBody = JSON.parse(forceUpdate.stdout) as { ok: boolean; status: HostSlotsStatus };
    expect(forceBody.ok).toBe(true);
    expect(forceBody.status.state).toBe('steady');
    expect(forceBody.status.slots[forceBody.status.activeSlot!]?.pid).not.toBe(pid2);
    expect(existsSync(join(dataDir, 'log.sqlite'))).toBe(true);
    expect(readFileSync(cfgPath, 'utf8')).toContain('"outputTools": false');
  }, 150_000);
});
