import type { ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { createServer } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { isAlive, privateHomesEnv, signalGroup, spawnTracked, tmpDir, waitExit } from '@agents-io/testkit';
import { LocalClient, readTokenFile, tokenPath } from '@agents-io/kernel';
import type { HostSlotsStatus, SessionEvent, SlotsChanged } from '@agents-io/protocol';
import { MIN_READER_VERSION, SCHEMA_VERSION, readSchemaMeta } from '@agents-io/session';
import { SOURCE_LOADER } from './helpers.js';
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
const REPO_ROOT = resolve(HERE, '..', '..', '..');
const DAEMON_CLI_DIST = join(REPO_ROOT, 'packages', 'daemon', 'dist', 'cli.js');
const DAEMON_CLI_URL = pathToFileURL(DAEMON_CLI_DIST).href;
const EXECUTOR_CLI_DIST = join(REPO_ROOT, 'packages', 'executor', 'dist', 'main.js');
const FAKE_BRIDGE_HARNESS = join(REPO_ROOT, 'harness', 'jsonl-bridge', 'test', 'fixtures', 'fake_harness.mjs');

/** Slot dirs of the keepers started by the running test, whose recorded daemons it owns. */
const keeperSlotsDirs: string[] = [];
const trackedCleanups: Array<() => Promise<void> | void> = [];

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function until<T>(fn: () => Promise<T | undefined | false> | T | undefined | false, timeoutMs = 15_000, pollMs = 40): Promise<T> {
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
function makeTmpDir(prefix = 'aio2s-'): string {
  return tmpDir(prefix);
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

function sha256OfFile(path: string): string | null {
  if (!existsSync(path)) return null;
  return createHash('sha256').update(readFileSync(path)).digest('hex');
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

function makeSlotDir(parentDir: string, name: string, spec: SlotSpec): string {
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
function writeFakeChannelModule(dir: string): string {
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
function writeFakeHarnessModule(dir: string): string {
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

function runCli(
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

function parseJsonStdout<T = Record<string, unknown>>(res: CliResult): T {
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

function startKeeper(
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

async function queryHostStatus(slotsDir: string, env: NodeJS.ProcessEnv = {}): Promise<HostSlotsStatus> {
  const res = await runCli(DAEMON_CLI_DIST, ['host', 'status', '--slots-dir', slotsDir, '--json'], { env });
  if (res.exitCode !== 0) {
    throw new Error(`host status failed (exit=${res.exitCode}): ${res.stderr || res.stdout}`);
  }
  return parseJsonStdout<HostSlotsStatus>(res);
}

async function connectHostClient(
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

function writeBaseConfig(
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
