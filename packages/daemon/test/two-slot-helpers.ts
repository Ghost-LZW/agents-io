import type { ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach } from 'vitest';
import { isAlive, signalGroup, spawnTracked, tmpDir, waitExit } from '@agents-io/testkit';
import { LocalClient, readTokenFile, tokenPath } from '@agents-io/kernel';
import type { HostSlotsStatus } from '@agents-io/protocol';
import { ownKeeperDaemons } from './keeper-helpers.js';

/*
 * Multi-process E2E verification suite for two-slot host updates (docs/design/two-slot/README.md §6.4;
 * INVARIANTS TS-1..TS-10).
 *
 * Every scenario spawns REAL `aio host keep` + REAL `aio serve` child processes using the compiled
 * `@agents-io/daemon` CLI entrypoint (`packages/daemon/dist/cli.js`), with fast `AIO_KEEPER_*`
 * timing overrides for deterministic execution and strict orphan cleanup in `afterEach`.
 */

const HERE = dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = resolve(HERE, '..', '..', '..');
export const DAEMON_CLI_DIST = join(REPO_ROOT, 'packages', 'daemon', 'dist', 'cli.js');
export const DAEMON_CLI_URL = pathToFileURL(DAEMON_CLI_DIST).href;
export const EXECUTOR_CLI_DIST = join(REPO_ROOT, 'packages', 'executor', 'dist', 'main.js');
export const FAKE_BRIDGE_HARNESS = join(REPO_ROOT, 'harness', 'jsonl-bridge', 'test', 'fixtures', 'fake_harness.mjs');

/** Slot dirs of the keepers started by the running test, whose recorded daemons it owns. */
const keeperSlotsDirs: string[] = [];
export const trackedCleanups: Array<() => Promise<void> | void> = [];

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export async function until<T>(fn: () => Promise<T | undefined | false> | T | undefined | false, timeoutMs = 15_000, pollMs = 40): Promise<T> {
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

/** Under the run's hermetic TMPDIR, removed after the test (testkit). */
export function makeTmpDir(prefix = 'aio2s-'): string {
  return tmpDir(prefix);
}

export async function freePort(): Promise<number> {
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

export function sha256OfFile(path: string): string | null {
  if (!existsSync(path)) return null;
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

export function readJsonl<T = Record<string, unknown>>(path: string): T[] {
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
      // ignore cleanup errors
    }
  }

  // The keepers, their daemons and the executors stop with the test (testkit `spawnTracked`); the
  // daemons a keeper recorded are owned too, in case the process table cannot be read.
  for (const slotsDir of keeperSlotsDirs.splice(0)) ownKeeperDaemons(slotsDir);
});

// ---- Test fixture generators (slot dirs, fake channel, fake harness) -------

interface SlotSpec {
  version: string;
  schemaVersion?: number;
  minReaderVersion?: number;
  /** If true, `host check` fails with exit 1 (simulating a broken release module/config). */
  failCheck?: string;
  /** File path: when present while serving, process exits non-zero to simulate crash/probation failure. */
  crashTriggerFile?: string;
  /** Delay before crashing once trigger file appears (ms). */
  crashDelayMs?: number;
  /** If true, ignore IPC `disconnect` and `SIGTERM` so keeper `settle()` must reap via SIGKILL. */
  wedgeOnDisconnect?: boolean;
  /** If true, fail immediately on every boot (used to test degraded fallback). */
  failServe?: string;
  /** Optional synthetic keeper code fingerprint override (honored under AIO_TEST_HOOKS=1). */
  keeperFingerprint?: string;
}

export function makeSlotDir(parentDir: string, name: string, spec: SlotSpec): string {
  const dir = join(parentDir, name);
  const binDir = join(dir, 'bin');
  mkdirSync(binDir, { recursive: true, mode: 0o700 });

  const envLines: string[] = [
    `process.env.AIO_TEST_HOOKS = '1';`,
    `process.env.AIO_TEST_SLOT_VERSION = ${JSON.stringify(spec.version)};`,
  ];
  if (spec.schemaVersion !== undefined) {
    envLines.push(`process.env.AIO_TEST_SCHEMA_VERSION = ${JSON.stringify(String(spec.schemaVersion))};`);
  }
  if (spec.minReaderVersion !== undefined) {
    envLines.push(`process.env.AIO_TEST_MIN_READER_VERSION = ${JSON.stringify(String(spec.minReaderVersion))};`);
  }
  if (spec.keeperFingerprint !== undefined) {
    envLines.push(`process.env.AIO_TEST_KEEPER_FINGERPRINT = ${JSON.stringify(spec.keeperFingerprint)};`);
  }

  const hooks: string[] = [];
  if (spec.failCheck) {
    hooks.push(`
if (process.argv[2] === 'host' && process.argv[3] === 'check') {
  const payload = { ok: false, code: 'check_failed', reason: ${JSON.stringify(spec.failCheck)}, version: ${JSON.stringify(spec.version)}, schemaVersion: ${spec.schemaVersion ?? 1}, minReaderVersion: ${spec.minReaderVersion ?? 1} };
  if (process.argv.includes('--json')) console.log(JSON.stringify(payload));
  else console.error(payload.reason);
  process.exit(1);
}`);
  }
  if (spec.failServe) {
    hooks.push(`
if (process.argv[2] === 'serve') {
  if (typeof process.send === 'function') {
    process.send({ t: 'fatal', gen: Number(process.env.AIO_KEEPER_GEN) || 1, stage: 'activate', message: ${JSON.stringify(spec.failServe)} }, undefined, undefined, () => process.exit(1));
    setTimeout(() => process.exit(1), 2000);
    return;
  }
  console.error(${JSON.stringify(spec.failServe)});
  process.exit(1);
}`);
  }
  if (spec.wedgeOnDisconnect) {
    hooks.push(`
if (process.argv[2] === 'serve') {
  const origOn = process.on.bind(process);
  process.on = function(ev, fn) {
    if (ev === 'disconnect' || ev === 'SIGTERM' || ev === 'SIGINT') return process;
    return origOn(ev, fn);
  };
  origOn('SIGTERM', () => {});
  origOn('disconnect', () => {});
}`);
  }
  if (spec.crashTriggerFile) {
    hooks.push(`
if (process.argv[2] === 'serve') {
  const { existsSync } = await import('node:fs');
  const trigger = ${JSON.stringify(spec.crashTriggerFile)};
  const delayMs = ${spec.crashDelayMs ?? 120};
  let servingSent = false;
  if (typeof process.send === 'function') {
    const origSend = process.send.bind(process);
    process.send = function(msg, ...rest) {
      if (msg && typeof msg === 'object' && msg.t === 'serving') servingSent = true;
      return origSend(msg, ...rest);
    };
  }
  const poll = setInterval(() => {
    if (!servingSent) return;
    if (existsSync(trigger)) {
      clearInterval(poll);
      setTimeout(() => process.exit(1), delayMs);
    }
  }, 50);
  poll.unref();
}`);
  }

  const script = `#!/usr/bin/env node
(async () => {
${envLines.join('\n')}
${hooks.join('\n')}
const { run } = await import(${JSON.stringify(DAEMON_CLI_URL)});
run(process.argv.slice(2));
})().catch((err) => { console.error(err); process.exit(1); });
`;

  const entry = join(binDir, 'aio');
  writeFileSync(entry, script, { encoding: 'utf8', mode: 0o755 });
  chmodSync(entry, 0o755);
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ type: 'module', bin: { aio: './bin/aio' } }) + '\n', 'utf8');
  return dir;
}

const TYPEBOX_URL = pathToFileURL(createRequire(import.meta.url).resolve('@sinclair/typebox')).href;

/**
 * Write a fake ESM `type: "module"` ChannelModule descriptor that wires `init.onState`,
 * implements `close()`, and records `factory`, `connected`, `sent`, and `disconnected` events
 * with exact wall-clock timestamps into a shared JSONL ledger.
 */
export function writeFakeChannelModule(dir: string): string {
  const modPath = join(dir, 'fake-channel.mjs');
  const code = `
import { appendFileSync } from 'node:fs';
import { Type } from ${JSON.stringify(TYPEBOX_URL)};

function log(file, entry) {
  if (!file) return;
  appendFileSync(file, JSON.stringify({ ...entry, pid: process.pid, slot: process.env.AIO_SLOT ?? null, version: process.env.AIO_SLOT_VERSION ?? null, prewarm: process.env.AIO_PREWARM ?? null, at: Date.now() }) + '\\n');
}

export const createChannel = {
  type: 'fakechat',
  entry: {
    id: Type.Optional(Type.String()),
    ledgerPath: Type.String(),
    stayDisconnectedVersions: Type.Optional(Type.Array(Type.String())),
    hangCloseVersions: Type.Optional(Type.Array(Type.String())),
  },
  resolve(config) {
    return {
      id: config.id ?? 'fakechat',
      ledgerPath: config.ledgerPath,
      stayDisconnectedVersions: config.stayDisconnectedVersions ?? [],
      hangCloseVersions: config.hangCloseVersions ?? [],
    };
  },
  create(entry, init) {
    const ledger = entry.ledgerPath;
    const id = entry.id ?? 'fakechat';
    const onState = init.onState;
    log(ledger, { t: 'factory', id });

    let closed = false;
    const adapter = {
      id,
      caps() {
        return {
          text: { maxChars: 4000, markdown: 'basic' },
          edit: false,
          buttons: true,
          media: { in: ['image', 'file'], out: ['image', 'file'] },
          voiceOut: 'none',
          threads: true,
          approvals: 'buttons',
          defaultTier: 'card',
          evidence: ['platform_signed'],
          declaresSender: true,
          outboundDedup: { windowMs: 60_000 },
        };
      },
      async start(ctx) {
        const version = process.env.AIO_SLOT_VERSION ?? '';
        const stayDown = Array.isArray(entry.stayDisconnectedVersions) && entry.stayDisconnectedVersions.includes(version);
        if (stayDown) {
          // Leave connected=false (reportsState=true via init.onState access) so probation catches
          // it remaining disconnected past channelGraceMs, matching a retrying lark-bot/mail client.
          log(ledger, { t: 'disconnected_start', id });
        } else {
          onState({ connected: true });
          log(ledger, { t: 'connected', id });
        }
        await new Promise((resolve) => {
          if (ctx.signal.aborted) return resolve();
          ctx.signal.addEventListener('abort', () => resolve(), { once: true });
        });
      },
      async send(route, msg, op) {
        log(ledger, {
          t: 'sent',
          id,
          operationId: op?.operationId ?? null,
          conversationId: route?.conversationId ?? null,
          text: msg?.text ?? '',
        });
        return { providerMessageId: 'pm_' + (op?.operationId ?? Date.now()) };
      },
    };

    return {
      adapter,
      async close() {
        if (closed) return;
        closed = true;
        const version = process.env.AIO_SLOT_VERSION ?? '';
        const shouldHang = Array.isArray(entry.hangCloseVersions) && entry.hangCloseVersions.includes(version);
        if (shouldHang) {
          log(ledger, { t: 'close_hung', id });
          await new Promise(() => {});
        }
        onState({ connected: false });
        log(ledger, { t: 'disconnected', id });
      },
    };
  },
};
`;
  writeFileSync(modPath, code, 'utf8');
  return modPath;
}

/**
 * Write a fake ESM `use: "module"` adopting harness that:
 * - logs `probe` calls to a ledger (proving zero `probe()` calls happen during `prewarm`)
 * - completes normal inputs immediately (`echo:<text>`)
 * - supports `HOLD_APPROVAL`: opens a live approval request (`req_e2e_1`), persists its detached
 *   state to disk, survives handover via `adopts: true` + `detach()`, re-offers `req_e2e_1` on
 *   Slot B, records exact resolution count, and completes once resolved!
 */
export function writeFakeHarnessModule(dir: string): string {
  const modPath = join(dir, 'fake-harness.mjs');
  const code = `
import { spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';

function log(file, entry) {
  if (!file) return;
  appendFileSync(file, JSON.stringify({ ...entry, pid: process.pid, slot: process.env.AIO_SLOT ?? null, version: process.env.AIO_SLOT_VERSION ?? null, prewarm: process.env.AIO_PREWARM ?? null, at: Date.now() }) + '\\n');
}

class Queue {
  constructor() { this.items = []; this.waiters = []; this.closed = false; }
  push(item) {
    if (this.closed) return;
    const w = this.waiters.shift();
    if (w) w({ value: item, done: false });
    else this.items.push(item);
  }
  close() {
    this.closed = true;
    for (const w of this.waiters.splice(0)) w({ value: undefined, done: true });
  }
  [Symbol.asyncIterator]() {
    return {
      next: () => {
        if (this.items.length > 0) return Promise.resolve({ value: this.items.shift(), done: false });
        if (this.closed) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve) => this.waiters.push(resolve));
      },
    };
  }
}

const CAPS = {
  steer: 'none',
  interrupt: true,
  approvals: true,
  questions: true,
  tokenDeltas: true,
  cancelQueued: false,
  injectWithoutTurn: false,
  resume: true,
  switchModelMidSession: true,
  switchProfileMidSession: true,
};

export function createHarness(init) {
  const cfg = init.config ?? {};
  const ledger = cfg.ledgerPath;
  const stateFile = cfg.stateFile;

  const readState = () => {
    if (!stateFile || !existsSync(stateFile)) return null;
    try { return JSON.parse(readFileSync(stateFile, 'utf8')); } catch { return null; }
  };
  const writeState = (s) => {
    if (!stateFile) return;
    if (s === null) { try { unlinkSync(stateFile); } catch {} return; }
    writeFileSync(stateFile, JSON.stringify(s), 'utf8');
  };

  return {
    id: 'fake-adopting',
    adopts: true,
    async probe() {
      log(ledger, { t: 'probe' });
      return { version: 'fake-1.0.0', caps: CAPS };
    },
    async open(args) {
      const queue = new Queue();
      const emit = (body, extra = {}) => {
        queue.push({
          ts: Date.now(),
          level: 'primary',
          audience: 'status',
          durability: 'durable',
          ...extra,
          body,
        });
      };

      let pendingTurn = null;
      const nativeId = args.resume || ('nat_' + args.sessionKey.replace(/[^a-zA-Z0-9_-]/g, '_'));

      // If resuming a detached turn holding an approval request, queue turn.adopted + request.opened!
      const saved = readState();
      if (args.resume && saved && saved.nativeId === args.resume && saved.openRequest) {
        pendingTurn = saved;
        emit({ t: 'session.bound', nativeId });
        emit({ t: 'turn.adopted', turnId: saved.turnId, inputIds: saved.inputIds ?? [] }, { turnId: saved.turnId });
        emit({
          t: 'request.opened',
          requestId: saved.openRequest.requestId,
          kind: 'question',
          title: 'Proceed after handover?',
          risk: {},
          questions: [{ id: 'q1', header: 'Handover', question: 'Proceed after handover?', options: [{ label: 'Yes', description: 'Continue' }, { label: 'No', description: 'Stop' }] }],
          allowedDecisions: ['answer', 'deny'],
          allowAlways: false,
          defaultDeny: true,
        }, { turnId: saved.turnId });
        log(ledger, { t: 'request_reoffered', requestId: saved.openRequest.requestId, turnId: saved.turnId });
      }

      return {
        events: queue,
        nativeId() { return nativeId; },
        async startTurn(turnId, inputs, run) {
          const text = inputs.flatMap((i) => i.content ?? []).map((b) => (b.type === 'text' ? b.text : '')).join(' ');
          const inputIds = inputs.map((i) => i.inputId);
          log(ledger, { t: 'turn_start', sessionKey: args.sessionKey, turnId, text });
          emit({ t: 'session.bound', nativeId }, { turnId });
          emit({ t: 'turn.started', turnId, inputIds, replyRoute: inputs[0]?.replyRoute ?? null, run: run ?? args.run }, { turnId });

          if (text.includes('HOLD_APPROVAL')) {
            const reqId = 'req_e2e_1';
            pendingTurn = { nativeId, turnId, inputIds, text, openRequest: { requestId: reqId } };
            writeState(pendingTurn);
            emit({
              t: 'request.opened',
              requestId: reqId,
              kind: 'question',
              title: 'Proceed after handover?',
              risk: {},
              questions: [{ id: 'q1', header: 'Handover', question: 'Proceed after handover?', options: [{ label: 'Yes', description: 'Continue' }, { label: 'No', description: 'Stop' }] }],
              allowedDecisions: ['answer', 'deny'],
              allowAlways: false,
              defaultDeny: true,
            }, { turnId });
            log(ledger, { t: 'request_opened', requestId: reqId, turnId });
            return;
          }

          if (text.includes('KEEPER_ENV_CHECK')) {
            // What an agent in this session does when it runs \`aio exec run\` (executor main.ts): keeper control without an IPC channel ends it.
            const check = "if (process.env.AIO_KEEPER_CONTROL === '1' && typeof process.send !== 'function') { console.error('AIO_KEEPER_CONTROL=1 requires a Node IPC channel'); process.exit(1); } "
              + "console.log(JSON.stringify(Object.fromEntries(['AIO_KEEPER_CONTROL', 'AIO_PREWARM', 'AIO_KEEPER_GEN', 'AIO_SLOTS_DIR', 'AIO_SLOT', 'AIO_SLOT_DIR'].map((k) => [k, process.env[k] ?? null]))));";
            const r = spawnSync(process.execPath, ['-e', check], { encoding: 'utf8' });
            log(ledger, { t: 'env_check', status: r.status, stdout: r.stdout, stderr: r.stderr });
          }
          emit({ t: 'text.snapshot', text: 'echo:' + text, final: true }, { turnId, audience: 'answer' });
          emit({ t: 'input.consumed', inputIds, turnId }, { turnId });
          emit({ t: 'turn.completed', turnId, status: 'completed' }, { turnId });
          log(ledger, { t: 'turn_done', sessionKey: args.sessionKey, turnId, text });
        },
        async steer() { return 'unsupported'; },
        async respond(requestId, decision) {
          log(ledger, { t: 'request_resolved', requestId, decision: decision?.kind ?? null });
          if (pendingTurn && pendingTurn.openRequest?.requestId === requestId) {
            const turnId = pendingTurn.turnId;
            const inputIds = pendingTurn.inputIds ?? [];
            pendingTurn = null;
            writeState(null);
            emit({ t: 'text.snapshot', text: 'approved:' + requestId, final: true }, { turnId, audience: 'answer' });
            emit({ t: 'input.consumed', inputIds, turnId }, { turnId });
            emit({ t: 'turn.completed', turnId, status: 'completed' }, { turnId });
            log(ledger, { t: 'turn_done', sessionKey: args.sessionKey, turnId, text: 'HOLD_APPROVAL' });
          }
        },
        async interrupt(turnId) {
          if (pendingTurn && pendingTurn.turnId === turnId) {
            pendingTurn = null;
            writeState(null);
            emit({ t: 'turn.completed', turnId, status: 'interrupted' }, { turnId });
          }
        },
        async close() {
          queue.close();
        },
      };
    },
    async detach() {
      log(ledger, { t: 'harness_detached' });
    },
    async dispose() {
      log(ledger, { t: 'harness_disposed' });
    },
  };
}
`;
  writeFileSync(modPath, code, 'utf8');
  return modPath;
}

// ---- CLI runner & keeper launcher -----------------------------------------

interface CliResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export function runCli(
  cliBin: string,
  args: string[],
  opts: { env?: NodeJS.ProcessEnv; cwd?: string; timeoutMs?: number } = {},
): Promise<CliResult> {
  return new Promise<CliResult>((resolveRes, reject) => {
    const isJs = /\.(?:m?js|cjs)$/.test(cliBin);
    const cmd = isJs ? process.execPath : cliBin;
    const cmdArgs = isJs ? [cliBin, ...args] : args;
    const child = spawnTracked(cmd, cmdArgs, {
      cwd: opts.cwd ?? REPO_ROOT,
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
      resolveRes({ exitCode: 124, stdout, stderr: stderr + '\n[test runner timeout]' });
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

export function parseJsonStdout<T = Record<string, unknown>>(res: CliResult): T {
  try {
    return JSON.parse(res.stdout.trim()) as T;
  } catch (err) {
    throw new Error(
      `failed to parse JSON stdout (exit=${res.exitCode}): ${(err as Error).message}\nstdout: ${res.stdout}\nstderr: ${res.stderr}`,
    );
  }
}

const FAST_KEEPER_ENV: NodeJS.ProcessEnv = {
  AIO_TEST_HOOKS: '1',
  AIO_KEEPER_PROBATION_MS: '1200',
  AIO_KEEPER_HEALTH_INTERVAL_MS: '180',
  AIO_KEEPER_STEADY_HEALTH_INTERVAL_MS: '220',
  AIO_KEEPER_CHANNEL_GRACE_MS: '650',
  AIO_KEEPER_STEPBACK_BACKOFF_MS: '100,150,200',
  AIO_KEEPER_STEADY_RESTART_DELAY_MS: '80',
  AIO_KEEPER_RESCUE_CRASH_COUNT: '5',
  AIO_KEEPER_RESCUE_CRASH_WINDOW_MS: '20000',
  AIO_KEEPER_ORPHAN_SELF_DRAIN_MS: '1500',
  AIO_KEEPER_ORPHAN_SIGTERM_MS: '700',
  AIO_KEEPER_ORPHAN_SIGKILL_MS: '700',
};

interface KeeperHandle {
  proc: ChildProcess;
  slotsDir: string;
  stderr: () => string;
  stop: () => Promise<void>;
  sigkill: () => Promise<void>;
}

export function startKeeper(
  entryBin: string,
  args: string[],
  slotsDir: string,
  extraEnv: NodeJS.ProcessEnv = {},
): KeeperHandle {
  const isJs = /\.(?:m?js|cjs)$/.test(entryBin);
  const cmd = isJs ? process.execPath : entryBin;
  const cmdArgs = isJs ? [entryBin, 'host', 'keep', ...args] : ['host', 'keep', ...args];
  const proc = spawnTracked(cmd, cmdArgs, {
    cwd: REPO_ROOT,
    env: { ...process.env, ...FAST_KEEPER_ENV, ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let errBuf = '';
  proc.stderr?.on('data', (c: Buffer) => (errBuf += c.toString('utf8')));
  proc.stdout?.on('data', (c: Buffer) => (errBuf += c.toString('utf8')));
  keeperSlotsDirs.push(slotsDir);

  return {
    proc,
    slotsDir,
    stderr: () => errBuf,
    async stop() {
      if (proc.exitCode !== null || proc.signalCode !== null) return;
      proc.kill('SIGTERM');
      if (proc.pid) await waitExit(proc.pid, 5_000);
      if (proc.pid && isAlive(proc.pid)) {
        signalGroup(proc.pid, 'SIGKILL');
        await waitExit(proc.pid, 1_500);
      }
    },
    async sigkill() {
      if (proc.pid && isAlive(proc.pid)) {
        // Kill ONLY the keeper PID (not the daemon child's separate process group) to test TS-8!
        process.kill(proc.pid, 'SIGKILL');
        await waitExit(proc.pid, 2_000);
      }
    },
  };
}

export async function queryHostStatus(slotsDir: string, env: NodeJS.ProcessEnv = {}): Promise<HostSlotsStatus> {
  const res = await runCli(DAEMON_CLI_DIST, ['host', 'status', '--slots-dir', slotsDir, '--json'], { env });
  if (res.exitCode !== 0) {
    throw new Error(`host status failed (exit=${res.exitCode}): ${res.stderr || res.stdout}`);
  }
  return parseJsonStdout<HostSlotsStatus>(res);
}

export async function connectHostClient(
  socketPath: string,
  opts: { name?: string; consumer?: string; optIn?: string[] } = {},
): Promise<{ client: LocalClient; hello: Awaited<ReturnType<LocalClient['hello']>> }> {
  const token = readTokenFile(tokenPath(socketPath));
  const client = await LocalClient.connect(socketPath);
  trackedCleanups.push(() => client.close());
  const hello = await client.hello({
    token,
    name: opts.name ?? 'e2e-host',
    ...(opts.consumer ? { consumer: opts.consumer } : {}),
    ...(opts.optIn ? { optIn: opts.optIn } : {}),
  });
  return { client, hello };
}

export function writeBaseConfig(
  dir: string,
  opts: {
    dataDir: string;
    channelMod?: string;
    channelConfig?: Record<string, unknown>;
    harnessMod: string;
    harnessConfig?: Record<string, unknown>;
    extraHarnesses?: Record<string, unknown>;
    defaultHarness?: string;
    consolePort?: number;
    executorsPort?: number;
    feed?: Record<string, unknown>;
  },
): string {
  const workDir = join(dir, 'work');
  mkdirSync(workDir, { recursive: true, mode: 0o700 });
  const cfgPath = join(dir, 'aio.config.json');
  const raw: Record<string, unknown> = {
    dataDir: opts.dataDir,
    cwd: workDir,
    local: { principal: 'me' },
    policy: { owners: ['fakechat:alice', 'local:me'] },
    console: { enabled: opts.consolePort !== undefined, ...(opts.consolePort !== undefined ? { host: '127.0.0.1', port: opts.consolePort } : {}) },
    harnesses: {
      main: {
        use: 'module',
        module: opts.harnessMod,
        config: opts.harnessConfig ?? {},
      },
      ...(opts.extraHarnesses ?? {}),
    },
    defaultHarness: opts.defaultHarness ?? 'main',
    channels: opts.channelMod
      ? [
          {
            type: 'module',
            module: opts.channelMod,
            account: 'main',
            evidence: ['platform_signed'],
            config: { id: 'fakechat', ...(opts.channelConfig ?? {}) },
          },
        ]
      : [],
    ...(opts.feed ? { feed: opts.feed } : {}),
    ...(opts.executorsPort !== undefined
      ? {
          executors: {
            listen: { host: '127.0.0.1', port: opts.executorsPort },
            publicUrl: `http://127.0.0.1:${opts.executorsPort}`,
          },
        }
      : {}),
  };
  writeFileSync(cfgPath, JSON.stringify(raw, null, 2) + '\n', 'utf8');
  return cfgPath;
}

// ---- Multi-process E2E Suite (§6.4 Scenarios 1–7) --------------------------
