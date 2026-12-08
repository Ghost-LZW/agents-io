import { spawn, type ChildProcess } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { LocalClient, readTokenFile, tokenPath } from '@agents-io/kernel';
import { EXEC_CLOSE, EXEC_SUBPROTOCOL, parseExecInviteLink, type HostSlotsStatus, type TenantListResult } from '@agents-io/protocol';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..', '..', '..');
const DAEMON_CLI_DIST = join(REPO_ROOT, 'packages', 'daemon', 'dist', 'cli.js');
const DAEMON_CLI_URL = pathToFileURL(DAEMON_CLI_DIST).href;
const TYPEBOX_URL = pathToFileURL(createRequire(import.meta.url).resolve('@sinclair/typebox')).href;

interface TrackedProcess {
  proc: ChildProcess;
  slotsDir?: string;
}

const trackedProcs: TrackedProcess[] = [];
const trackedDirs: string[] = [];
const trackedCleanups: Array<() => Promise<void> | void> = [];

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function killGroupSafe(pid: number, signal: NodeJS.Signals): void {
  if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) return;
  try {
    process.kill(-pid, signal);
  } catch {
    try {
      process.kill(pid, signal);
    } catch {
      // already gone
    }
  }
}

async function waitPidExit(pid: number, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return;
    await sleep(25);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function until<T>(
  fn: () => Promise<T | undefined | false> | T | undefined | false,
  timeoutMs = 20_000,
  pollMs = 40,
): Promise<T> {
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

function makeTmpDir(prefix = 'aio2st-'): string {
  const dir = mkdtempSync(join('/tmp', prefix));
  trackedDirs.push(dir);
  return dir;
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

function readJsonl<T = Record<string, unknown>>(path: string): T[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l) => JSON.parse(l) as T);
}

afterEach(async () => {
  for (const fn of trackedCleanups.splice(0).reverse()) {
    try {
      await fn();
    } catch {
      // ignore
    }
  }
  for (const item of trackedProcs.splice(0).reverse()) {
    const pid = item.proc.pid;
    if (pid && item.proc.exitCode === null && item.proc.signalCode === null) {
      try {
        item.proc.kill('SIGTERM');
      } catch {
        // ignore
      }
      await waitPidExit(pid, 2_500);
      if (isPidAlive(pid)) {
        killGroupSafe(pid, 'SIGKILL');
        await waitPidExit(pid, 1_000);
      }
    }
    if (item.slotsDir) {
      const stateFile = join(item.slotsDir, 'keeper.json');
      if (existsSync(stateFile)) {
        try {
          const parsed = JSON.parse(readFileSync(stateFile, 'utf8')) as {
            activePid?: number;
            pending?: { pid?: number };
          };
          for (const orphanPid of [parsed.activePid, parsed.pending?.pid]) {
            if (orphanPid && isPidAlive(orphanPid)) {
              killGroupSafe(orphanPid, 'SIGKILL');
              await waitPidExit(orphanPid, 1_000);
            }
          }
        } catch {
          // ignore
        }
      }
    }
  }
  for (const dir of trackedDirs.splice(0).reverse()) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
});

function makeSlotDir(parentDir: string, name: string, spec: { version: string; stopMuxPortAfterServing?: number }): string {
  const dir = join(parentDir, name);
  const binDir = join(dir, 'bin');
  mkdirSync(binDir, { recursive: true, mode: 0o700 });
  const stopMuxHook =
    spec.stopMuxPortAfterServing !== undefined
      ? `
if (process.argv[2] === 'serve') {
  const http = await import('node:http');
  const origListen = http.Server.prototype.listen;
  const targetPort = ${spec.stopMuxPortAfterServing};
  let targetServer = null;
  http.Server.prototype.listen = function (portOrOpts, ...rest) {
    const p = typeof portOrOpts === 'object' && portOrOpts ? portOrOpts.port : portOrOpts;
    if (Number(p) === targetPort) targetServer = this;
    return origListen.call(this, portOrOpts, ...rest);
  };
  if (typeof process.send === 'function') {
    const origSend = process.send.bind(process);
    process.send = function (msg, ...rest) {
      if (msg && typeof msg === 'object' && msg.t === 'serving' && targetServer) {
        const s = targetServer;
        setTimeout(() => { try { s.closeAllConnections?.(); s.close(); } catch {} }, 120);
      }
      return origSend(msg, ...rest);
    };
  }
}
`
      : '';
  const script = `#!/usr/bin/env node
(async () => {
  process.env.AIO_TEST_HOOKS = '1';
  process.env.AIO_TEST_SLOT_VERSION = ${JSON.stringify(spec.version)};
${stopMuxHook}  const { run } = await import(${JSON.stringify(DAEMON_CLI_URL)});
  run(process.argv.slice(2));
})().catch((err) => { console.error(err); process.exit(1); });
`;
  const entry = join(binDir, 'aio');
  writeFileSync(entry, script, { encoding: 'utf8', mode: 0o755 });
  chmodSync(entry, 0o755);
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ type: 'module', bin: { aio: './bin/aio' } }) + '\n', 'utf8');
  return dir;
}

function writeTenantModuleChannel(dir: string): string {
  const modPath = join(dir, 'tenant-chan.mjs');
  const code = `
import { appendFileSync } from 'node:fs';
import { Type } from ${JSON.stringify(TYPEBOX_URL)};

function log(file, entry) {
  if (!file) return;
  appendFileSync(file, JSON.stringify({ ...entry, pid: process.pid, slot: process.env.AIO_SLOT ?? null, version: process.env.AIO_SLOT_VERSION ?? null, at: Date.now() }) + '\\n');
}

export const createChannel = {
  type: 'tenantchat',
  platformAccount: (e) => 'tenantchat:' + (e.account ?? 'default'),
  entry: {
    ledgerPath: Type.String(),
    closeDelayMs: Type.Optional(Type.Number()),
    failStartVersions: Type.Optional(Type.Array(Type.String())),
    failAccount: Type.Optional(Type.String()),
  },
  resolve(c) {
    return {
      account: c.account ?? 'default',
      ledgerPath: c.ledgerPath,
      closeDelayMs: c.closeDelayMs ?? 0,
      failStartVersions: c.failStartVersions ?? [],
      ...(c.failAccount ? { failAccount: c.failAccount } : {}),
    };
  },
  create(entry, init) {
    const ledger = entry.ledgerPath;
    const account = entry.account ?? 'default';
    const onState = init.onState;
    let closed = false;
    const adapter = {
      id: 'tenantchat',
      caps() {
        return {
          text: { maxChars: 4000, markdown: 'basic' },
          edit: false,
          buttons: true,
          media: { in: [], out: [] },
          voiceOut: 'none',
          threads: false,
          approvals: 'buttons',
          defaultTier: 'card',
          evidence: ['platform_signed'],
          declaresSender: true,
        };
      },
      async start(ctx) {
        const version = process.env.AIO_SLOT_VERSION ?? '';
        if (
          Array.isArray(entry.failStartVersions) &&
          entry.failStartVersions.includes(version) &&
          (!entry.failAccount || entry.failAccount === account)
        ) {
          log(ledger, { t: 'start_failed', account });
          throw new Error('simulated tenant channel start failure on ' + version);
        }
        onState({ connected: true });
        log(ledger, { t: 'connected', account });
        await new Promise((resolve) => {
          if (ctx.signal.aborted) return resolve();
          ctx.signal.addEventListener('abort', () => resolve(), { once: true });
        });
      },
      async send(_route, _msg, op) {
        return { providerMessageId: 'pm_' + (op?.operationId ?? Date.now()) };
      },
    };
    return {
      adapter,
      async close() {
        if (closed) return;
        closed = true;
        if (entry.closeDelayMs > 0) {
          await new Promise((r) => setTimeout(r, entry.closeDelayMs));
        }
        onState({ connected: false });
        log(ledger, { t: 'disconnected', account });
      },
    };
  },
};
`;
  writeFileSync(modPath, code, 'utf8');
  return modPath;
}

function writeFakeHarnessModule(dir: string): string {
  const modPath = join(dir, 'fake-harness.mjs');
  const code = `
export function createHarness() {
  return {
    kind: 'fake',
    id: 'fake-h',
    adopts: false,
    probe: async () => ({ ok: true, version: '1.0.0', caps: { steer: 'none', interrupt: true, approvals: true, questions: true, tokenDeltas: false, cancelQueued: false, injectWithoutTurn: false, resume: false, switchModelMidSession: false, switchProfileMidSession: false } }),
    open: async () => ({
      sessionId: 's1',
      events: (async function* () {})(),
      send: async () => {},
      interrupt: async () => {},
      respond: async () => {},
      close: async () => {},
    }),
  };
}
`;
  writeFileSync(modPath, code, 'utf8');
  return modPath;
}

interface CliResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

function runCli(cliBin: string, args: string[], opts: { env?: NodeJS.ProcessEnv; timeoutMs?: number } = {}): Promise<CliResult> {
  return new Promise<CliResult>((resolveRes, reject) => {
    const isJs = /\.(?:m?js|cjs)$/.test(cliBin);
    const child = spawn(isJs ? process.execPath : cliBin, isJs ? [cliBin, ...args] : args, {
      cwd: REPO_ROOT,
      env: { ...process.env, ...opts.env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout?.on('data', (c: Buffer) => (stdout += c.toString('utf8')));
    child.stderr?.on('data', (c: Buffer) => (stderr += c.toString('utf8')));
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      child.kill('SIGKILL');
      resolveRes({ exitCode: 124, stdout, stderr: stderr + '\n[timeout]' });
    }, opts.timeoutMs ?? 25_000);
    child.once('error', (err) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      reject(err);
    });
    child.once('exit', (code) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      resolveRes({ exitCode: code ?? 1, stdout, stderr });
    });
  });
}

function parseJsonStdout<T = Record<string, unknown>>(res: CliResult): T {
  try {
    return JSON.parse(res.stdout.trim()) as T;
  } catch (err) {
    throw new Error(`failed to parse JSON stdout (exit=${res.exitCode}): ${(err as Error).message}\nstdout: ${res.stdout}\nstderr: ${res.stderr}`);
  }
}

const FAST_KEEPER_ENV: NodeJS.ProcessEnv = {
  AIO_TEST_HOOKS: '1',
  AIO_KEEPER_PROBATION_MS: '1000',
  AIO_KEEPER_HEALTH_INTERVAL_MS: '180',
  AIO_KEEPER_STEADY_HEALTH_INTERVAL_MS: '220',
  AIO_KEEPER_CHANNEL_GRACE_MS: '650',
  AIO_KEEPER_STEPBACK_BACKOFF_MS: '100,150,200',
  AIO_KEEPER_STEADY_RESTART_DELAY_MS: '80',
  AIO_KEEPER_ORPHAN_SELF_DRAIN_MS: '1500',
  AIO_KEEPER_ORPHAN_SIGTERM_MS: '700',
  AIO_KEEPER_ORPHAN_SIGKILL_MS: '700',
};

function startKeeper(entryBin: string, args: string[], slotsDir: string, extraEnv: NodeJS.ProcessEnv = {}) {
  const isJs = /\.(?:m?js|cjs)$/.test(entryBin);
  const proc = spawn(isJs ? process.execPath : entryBin, isJs ? [entryBin, 'host', 'keep', ...args] : ['host', 'keep', ...args], {
    cwd: REPO_ROOT,
    env: { ...process.env, ...FAST_KEEPER_ENV, ...extraEnv },
    detached: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let errBuf = '';
  proc.stderr?.on('data', (c: Buffer) => (errBuf += c.toString('utf8')));
  proc.stdout?.on('data', (c: Buffer) => (errBuf += c.toString('utf8')));
  trackedProcs.push({ proc, slotsDir });
  return {
    proc,
    stderr: () => errBuf,
  };
}

async function queryHostStatus(slotsDir: string): Promise<HostSlotsStatus> {
  const res = await runCli(DAEMON_CLI_DIST, ['host', 'status', '--slots-dir', slotsDir, '--json']);
  if (res.exitCode !== 0) throw new Error(`host status failed: ${res.stderr || res.stdout}`);
  return parseJsonStdout<HostSlotsStatus>(res);
}

async function setupMultiTenantFixture(prefix: string, extraChanCfg: Record<string, unknown> = {}) {
  const root = makeTmpDir(prefix);
  const dataDir = join(root, 'data');
  const slotsDir = join(root, 'slots');
  const tenantsDir = join(root, 'tenants');
  const chanLedger = join(root, 'chan-ledger.jsonl');
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  mkdirSync(tenantsDir, { recursive: true, mode: 0o700 });

  const execPort = await freePort();
  const consolePort = await freePort();
  const tenantConsolePort = await freePort();
  const mbPort = await freePort();

  const chanMod = writeTenantModuleChannel(root);
  const harnessMod = writeFakeHarnessModule(root);
  const cfgPath = join(root, 'aio.config.json');

  writeFileSync(
    cfgPath,
    JSON.stringify(
      {
        dataDir,
        cwd: root,
        local: { principal: 'me' },
        policy: { owners: ['local:me'] },
        console: { enabled: true, host: '127.0.0.1', port: consolePort },
        executors: { listen: { host: '127.0.0.1', port: execPort }, publicUrl: `http://127.0.0.1:${execPort}` },
        harnesses: { main: { use: 'module', module: harnessMod, config: {} } },
        defaultHarness: 'main',
        channels: [{ type: 'mailbox', listen: { host: '127.0.0.1', port: mbPort } }],
        tenants: {
          dir: tenantsDir,
          console: { enabled: true, host: '127.0.0.1', port: tenantConsolePort },
          channelModules: [{ module: chanMod, tenantSafe: true, defaultEvidence: 'caps' }],
        },
      },
      null,
      2,
    ) + '\n',
    { mode: 0o600 },
  );
  writeFileSync(join(root, '.env.live'), '', { mode: 0o600 });

  for (const [name, account, closeDelayMs] of [
    ['alpha', 'acc-alpha', 0],
    ['beta', 'acc-beta', 220],
  ] as const) {
    const tDir = join(tenantsDir, name);
    mkdirSync(tDir, { recursive: true, mode: 0o700 });
    writeFileSync(
      join(tDir, 'aio.config.json'),
      JSON.stringify(
        {
          dataDir: '.',
          harnesses: { main: { use: 'remote', machine: 'laptop', target: 'claude-code' } },
          executors: {},
          policy: { owners: [`tenantchat:${name}`] },
          channels: [
            {
              type: 'tenantchat',
              account,
              ledgerPath: chanLedger,
              closeDelayMs,
              ...extraChanCfg,
            },
          ],
        },
        null,
        2,
      ) + '\n',
      { mode: 0o600 },
    );
    writeFileSync(join(tDir, '.env.live'), '', { mode: 0o600 });
  }

  return { root, dataDir, slotsDir, tenantsDir, chanLedger, cfgPath, execPort, tenantConsolePort, mbPort };
}

describe('Multi-tenant two-slot keeper E2E (#TN-8 #TS-2 #TS-6 #TS-7)', () => {
  it('multi-process two-slot handover keeps shared HttpMux listeners open across tenant Phase A, namespaces keeper channelKey, enforces max 1 consumer per account, validates channelModules, probes mux/tenant health, and backs up all tenant DBs #TN-8 #TS-2 #TS-6 #TS-7', async () => {
    const fx = await setupMultiTenantFixture('aio2st-ok-');
    const slotASrc = makeSlotDir(fx.root, 'src-a', { version: '0.1.0' });
    const slotBSrc = makeSlotDir(fx.root, 'src-b', { version: '0.2.0' });

    const keeper = startKeeper(
      join(slotASrc, 'bin', 'aio'),
      ['--slots-dir', fx.slotsDir, '--config', fx.cfgPath, '--seed', slotASrc, '--probation', '1s'],
      fx.slotsDir,
    );

    await until(async () => {
      if (keeper.proc.exitCode !== null) {
        throw new Error(`keeper exited early (code=${keeper.proc.exitCode}):\n${keeper.stderr()}`);
      }
      const s = await queryHostStatus(fx.slotsDir);
      return s.state === 'steady' && s.activeSlot === 'a' ? s : false;
    }).catch((err) => {
      throw new Error(`${(err as Error).message}\n--- keeper stderr ---\n${keeper.stderr()}`);
    });

    const hostSock = join(fx.dataDir, 'run', 'aio.sock');
    const cHost = await LocalClient.connect(hostSock);
    await cHost.hello({ token: readTokenFile(tokenPath(hostSock)), name: 'e2e-host' });
    trackedCleanups.push(() => cHost.close());

    const tListA = (await cHost.request({ type: 'tenant.list' })) as { ok: boolean; value: TenantListResult };
    expect(tListA.ok).toBe(true);
    expect(tListA.value.tenants.map((t) => `${t.name}:${t.state}`)).toEqual([':running', 'alpha:running', 'beta:running']);

    // Shared HttpMux listeners are up for both alpha and beta (console + mailbox + executors).
    const redirA = await fetch(`http://127.0.0.1:${fx.tenantConsolePort}/t/alpha`, { redirect: 'manual' });
    expect(redirA.status).toBe(308);
    const pageA = await fetch(`http://127.0.0.1:${fx.tenantConsolePort}/t/alpha/`);
    expect(pageA.status).toBe(200);
    const pageB = await fetch(`http://127.0.0.1:${fx.tenantConsolePort}/t/beta/`);
    expect(pageB.status).toBe(200);

    // Connect an authenticated pre-hello executor WS to /t/alpha/executor while Slot A serves -> expects 1012 handover close during drain!
    const alphaSock = join(fx.tenantsDir, 'alpha', 'run', 'aio.sock');
    const modExec = async <T = unknown>(hello: Record<string, unknown>): Promise<T> => {
      const c = await LocalClient.connect(alphaSock);
      try {
        const r = await c.exchange({ type: 'module.connect', module: 'executors', hello });
        if (!r.ok) throw new Error(r.error?.message ?? r.error?.code ?? 'module error');
        return r.value as T;
      } finally {
        await c.close();
      }
    };
    const inv = await modExec<{ link: string; machineId: string }>({ op: 'invite', name: 'box1' });
    const parsedInv = parseExecInviteLink(inv.link)!;
    expect(parsedInv).toBeDefined();
    const joinPromise = fetch(parsedInv.joinUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        joinNonce: 'join_box1_aaaaaaaaaaaa'.slice(0, 22),
        hostname: 'box1.local',
        os: 'darwin',
        exec: { version: '0.1.0' },
        harnesses: ['claude-code'],
      }),
    });
    await until(async () => {
      const list = await modExec<Array<{ name: string; hostname?: string }>>({ op: 'list' });
      return list.some((m) => m.name === 'box1' && Boolean(m.hostname));
    });
    await modExec({ op: 'approve', name: 'box1' });
    const joinResp = await joinPromise;
    const execCreds = (await joinResp.json()) as { wsUrl: string; token: string };
    const alphaWs = new WebSocket(execCreds.wsUrl, [EXEC_SUBPROTOCOL], {
      headers: { authorization: `Bearer ${execCreds.token}` },
    });
    const alphaCloseCode = new Promise<number>((res) => alphaWs.once('close', (code) => res(code)));
    await new Promise<void>((res, rej) => {
      alphaWs.once('open', () => res());
      alphaWs.once('error', rej);
    });
    cHost.close();

    // Update Slot A -> Slot B while Slot A holds shared mux ports:
    // - prewarm validates tenants.channelModules and both tenants read-only with 0 bound ports
    // - backupAll backs up host + alpha + beta SQLite DBs (0600)
    // - drain closes shared mux only after stopAll + gw.stop, taking max(channelsClosedAt)
    // - both alpha and beta run implicit mailbox:me without colliding in keeper channelKey
    const updB = await runCli(DAEMON_CLI_DIST, [
      'host',
      'update',
      slotBSrc,
      '--slots-dir',
      fx.slotsDir,
      '--wait',
      '--wait-probation',
      '--probation',
      '900ms',
      '--allow-irreversible-migration',
      '--json',
    ]);
    expect(updB.exitCode, `stdout=${updB.stdout}\nstderr=${updB.stderr}`).toBe(0);
    const updBJson = parseJsonStdout<{ ok: boolean; status: HostSlotsStatus }>(updB);
    expect(updBJson.ok).toBe(true);
    expect(updBJson.status.state).toBe('steady');
    expect(updBJson.status.activeSlot).toBe('b');
    expect(readlinkSync(join(fx.slotsDir, 'current'))).toBe('b');
    expect(await alphaCloseCode).toBe(EXEC_CLOSE.handover);

    // Verify max concurrent consumers === 1 per platform account across handover.
    const cEvents = readJsonl<{ t: string; account: string; pid: number; version: string; at: number }>(fx.chanLedger);
    for (const acc of ['acc-alpha', 'acc-beta']) {
      const accEvents = cEvents.filter((e) => e.account === acc);
      const aConn = accEvents.find((e) => e.t === 'connected' && e.version === '0.1.0');
      const aDisc = accEvents.find((e) => e.t === 'disconnected' && e.version === '0.1.0');
      const bConn = accEvents.find((e) => e.t === 'connected' && e.version === '0.2.0');
      expect(aConn).toBeDefined();
      expect(aDisc).toBeDefined();
      expect(bConn).toBeDefined();
      expect(aDisc!.at).toBeLessThanOrEqual(bConn!.at);

      const active = new Set<number>();
      let maxConcurrent = 0;
      for (const ev of accEvents) {
        if (ev.t === 'connected') {
          active.add(ev.pid);
          maxConcurrent = Math.max(maxConcurrent, active.size);
        } else if (ev.t === 'disconnected') {
          active.delete(ev.pid);
        }
      }
      expect(maxConcurrent).toBe(1);
    }

    // Verify handover telemetry & slowest-tenant channelsClosedAt gating:
    // beta had closeDelayMs: 220 so Slot B did not start/connect until beta disconnected (max channelsClosedAt).
    const betaDisc = cEvents.find((e) => e.account === 'acc-beta' && e.t === 'disconnected' && e.version === '0.1.0')!;
    const alphaDisc = cEvents.find((e) => e.account === 'acc-alpha' && e.t === 'disconnected' && e.version === '0.1.0')!;
    expect(betaDisc.at).toBeGreaterThanOrEqual(alphaDisc.at);
    const bAlphaConn = cEvents.find((e) => e.account === 'acc-alpha' && e.t === 'connected' && e.version === '0.2.0')!;
    expect(bAlphaConn.at).toBeGreaterThanOrEqual(betaDisc.at);
    expect(updBJson.status.lastHandover?.outcome).toBe('confirmed');
    expect(updBJson.status.lastHandover?.consumerGapMs).toBeGreaterThanOrEqual(0);

    // Verify backupAll backed up host + alpha + beta DBs with 0600 permissions.
    const backupsRoot = join(fx.dataDir, 'backups');
    expect(existsSync(backupsRoot)).toBe(true);
    const bDirs = readdirSync(backupsRoot).filter((n) => n.startsWith('pre-0.2.0-'));
    expect(bDirs.length).toBeGreaterThanOrEqual(1);
    const backupDir = join(backupsRoot, bDirs[0]!);
    for (const dbPath of [
      join(backupDir, 'log.sqlite'),
      join(backupDir, 'tenants', 'alpha', 'log.sqlite'),
      join(backupDir, 'tenants', 'beta', 'log.sqlite'),
    ]) {
      expect(existsSync(dbPath), `expected backup ${dbPath}`).toBe(true);
      expect(statSync(dbPath).mode & 0o777).toBe(0o600);
    }

    // Verify Slot B shared console & tenants are serving cleanly.
    const pageB2 = await fetch(`http://127.0.0.1:${fx.tenantConsolePort}/t/beta/`);
    expect(pageB2.status).toBe(200);
    const cHostB = await LocalClient.connect(hostSock);
    await cHostB.hello({ token: readTokenFile(tokenPath(hostSock)), name: 'e2e-host-b' });
    trackedCleanups.push(() => cHostB.close());
    const tListB = (await cHostB.request({ type: 'tenant.list' })) as { ok: boolean; value: TenantListResult };
    expect(tListB.value.tenants.map((t) => `${t.name}:${t.state}`)).toEqual([':running', 'alpha:running', 'beta:running']);
  }, 60_000);

  it('two-slot handover steps back when an enabled tenant fails health probe during probation #TN-8 #TS-6', async () => {
    const fx = await setupMultiTenantFixture('aio2st-rb-', {
      failStartVersions: ['0.2.0'],
      failAccount: 'acc-beta',
    });
    const slotASrc = makeSlotDir(fx.root, 'src-a', { version: '0.1.0' });
    const slotBSrc = makeSlotDir(fx.root, 'src-b', { version: '0.2.0' });

    const keeper = startKeeper(
      join(slotASrc, 'bin', 'aio'),
      ['--slots-dir', fx.slotsDir, '--config', fx.cfgPath, '--seed', slotASrc, '--probation', '1s'],
      fx.slotsDir,
    );

    await until(async () => {
      if (keeper.proc.exitCode !== null) {
        throw new Error(`keeper exited early (code=${keeper.proc.exitCode}):\n${keeper.stderr()}`);
      }
      const s = await queryHostStatus(fx.slotsDir);
      return s.state === 'steady' && s.activeSlot === 'a' ? s : false;
    }).catch((err) => {
      throw new Error(`${(err as Error).message}\n--- keeper stderr ---\n${keeper.stderr()}`);
    });

    // Slot B (0.2.0) passes prewarm config validation, then beta's channel throws at attach() ->
    // Tenants.healthProbe reports tenantsFailed: 1 -> probation fails and keeper steps back to Slot A (0.1.0)!
    const updB = await runCli(DAEMON_CLI_DIST, [
      'host',
      'update',
      slotBSrc,
      '--slots-dir',
      fx.slotsDir,
      '--wait',
      '--wait-probation',
      '--probation',
      '900ms',
      '--json',
    ]);
    expect(updB.exitCode).not.toBe(0);

    const stAfter = await until(async () => {
      const s = await queryHostStatus(fx.slotsDir);
      return s.state === 'steady' && s.activeSlot === 'a' ? s : false;
    }, 20_000);
    expect(stAfter.lastHandover?.outcome).toBe('stepped_back');
    expect(stAfter.failed.some((f) => f.version === '0.2.0')).toBe(true);
    expect(readlinkSync(join(fx.slotsDir, 'current'))).toBe('a');

    // Slot A is back serving all tenants and shared mux!
    const pageA = await fetch(`http://127.0.0.1:${fx.tenantConsolePort}/t/alpha/`);
    expect(pageA.status).toBe(200);
    const pageB = await fetch(`http://127.0.0.1:${fx.tenantConsolePort}/t/beta/`);
    expect(pageB.status).toBe(200);
  }, 60_000);

  it('two-slot handover steps back when a started shared HttpMux stops listening during probation #TN-8 #TS-6', async () => {
    const fx = await setupMultiTenantFixture('aio2st-muxrb-');
    const slotASrc = makeSlotDir(fx.root, 'src-a', { version: '0.1.0' });
    const slotBSrc = makeSlotDir(fx.root, 'src-b', {
      version: '0.2.0',
      stopMuxPortAfterServing: fx.tenantConsolePort,
    });

    const keeper = startKeeper(
      join(slotASrc, 'bin', 'aio'),
      ['--slots-dir', fx.slotsDir, '--config', fx.cfgPath, '--seed', slotASrc, '--probation', '1s'],
      fx.slotsDir,
    );

    await until(async () => {
      if (keeper.proc.exitCode !== null) {
        throw new Error(`keeper exited early (code=${keeper.proc.exitCode}):\n${keeper.stderr()}`);
      }
      const s = await queryHostStatus(fx.slotsDir);
      return s.state === 'steady' && s.activeSlot === 'a' ? s : false;
    }).catch((err) => {
      throw new Error(`${(err as Error).message}\n--- keeper stderr ---\n${keeper.stderr()}`);
    });

    const updB = await runCli(DAEMON_CLI_DIST, [
      'host',
      'update',
      slotBSrc,
      '--slots-dir',
      fx.slotsDir,
      '--wait',
      '--wait-probation',
      '--probation',
      '900ms',
      '--json',
    ]);
    expect(updB.exitCode).not.toBe(0);

    const stAfter = await until(async () => {
      const s = await queryHostStatus(fx.slotsDir);
      return s.state === 'steady' && s.activeSlot === 'a' ? s : false;
    }, 20_000);
    expect(stAfter.lastHandover?.outcome).toBe('stepped_back');
    expect(stAfter.failed.some((f) => f.version === '0.2.0' && f.reason.includes('shared mux stopped listening'))).toBe(true);
    expect(readlinkSync(join(fx.slotsDir, 'current'))).toBe('a');

    // Slot A re-binds the shared console mux cleanly and serves both tenants.
    const pageA = await fetch(`http://127.0.0.1:${fx.tenantConsolePort}/t/alpha/`);
    expect(pageA.status).toBe(200);
  }, 60_000);
});
