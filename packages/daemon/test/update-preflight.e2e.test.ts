import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { LocalClient, readTokenFile, tokenPath } from '@agents-io/kernel';
import {
  errors,
  HostPreflightResult as HostPreflightResultSchema,
  type HostPreflightResult,
  type HostSlotsStatus,
} from '@agents-io/protocol';
import { readSchemaMeta } from '@agents-io/session';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..', '..', '..');
const DAEMON_CLI_DIST = join(REPO_ROOT, 'packages', 'daemon', 'dist', 'cli.js');
const DAEMON_CLI_URL = pathToFileURL(DAEMON_CLI_DIST).href;
const TYPEBOX_URL = pathToFileURL(createRequire(import.meta.url).resolve('@sinclair/typebox')).href;

const trackedProcs: Array<{ proc: ChildProcess; slotsDir?: string }> = [];
const trackedDirs: string[] = [];

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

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

async function waitPidExit(pid: number, timeoutMs = 2_500): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return;
    await sleep(25);
  }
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

function makeTmpDir(prefix = 'aiopf-'): string {
  const dir = mkdtempSync(join('/tmp', prefix));
  trackedDirs.push(dir);
  return dir;
}

function sha256OfFile(path: string): string {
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

interface SlotSpec {
  version: string;
  schemaVersion?: number;
  minReaderVersion?: number;
  fatalRestoreStep?: string;
  failServe?: string;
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
  if (spec.fatalRestoreStep !== undefined) {
    envLines.push(`process.env.AIO_TEST_FATAL_RESTORE_STEP = ${JSON.stringify(spec.fatalRestoreStep)};`);
  }

  const hooks: string[] = [];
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

function writeFakeChannelModule(dir: string): string {
  const modPath = join(dir, 'fake-channel.mjs');
  const code = `
import { appendFileSync } from 'node:fs';
import { Type } from ${JSON.stringify(TYPEBOX_URL)};

function log(file, entry) {
  if (!file) return;
  appendFileSync(file, JSON.stringify({ ...entry, pid: process.pid, at: Date.now() }) + '\\n');
}

export const createChannel = {
  type: 'fakechat',
  entry: {
    id: Type.Optional(Type.String()),
    ledgerPath: Type.String(),
  },
  resolve(config) {
    return { id: config.id ?? 'fakechat', ledgerPath: config.ledgerPath };
  },
  create(entry, init) {
    const ledger = entry.ledgerPath;
    const id = entry.id ?? 'fakechat';
    log(ledger, { t: 'factory', id });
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
        init.onState({ connected: true });
        log(ledger, { t: 'connected', id });
        await new Promise((r) => {
          if (ctx.signal.aborted) return r();
          ctx.signal.addEventListener('abort', () => r(), { once: true });
        });
      },
      async send(route, msg, op) {
        log(ledger, { t: 'sent', id, operationId: op?.operationId ?? null, text: msg?.text ?? '' });
        return { providerMessageId: 'pm_' + (op?.operationId ?? Date.now()) };
      },
    };
    return {
      adapter,
      async close() {
        init.onState({ connected: false });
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
 * Fake harness module that logs every `probe` / `open` / `startTurn` to `ledgerPath`.
 * When an input starts with `HOLD:<releaseFile>`, it streams deltas while polling until
 * `<releaseFile>` exists, allowing tests to run preflight/update CONCURRENTLY with an active turn.
 */
function writeFakeHarnessModule(dir: string): string {
  const modPath = join(dir, 'fake-harness.mjs');
  const code = `
import { appendFileSync, existsSync } from 'node:fs';

function log(file, entry) {
  if (!file) return;
  appendFileSync(file, JSON.stringify({ ...entry, pid: process.pid, at: Date.now() }) + '\\n');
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
        return new Promise((r) => this.waiters.push(r));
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
  const ledger = init.config?.ledgerPath;
  return {
    id: 'fake-exec',
    adopts: true,
    async probe() {
      log(ledger, { t: 'probe' });
      return { version: '1.0.0', caps: CAPS };
    },
    async open(args) {
      log(ledger, { t: 'open', sessionKey: args.sessionKey });
      const q = new Queue();
      const nativeId = 'nat_' + args.sessionKey.replace(/[^a-zA-Z0-9]/g, '_');
      let closed = false;
      const emit = (body, extra = {}) => {
        q.push({
          v: 1,
          sessionKey: args.sessionKey,
          generation: args.generation,
          ts: Date.now(),
          durability: extra.durability ?? 'durable',
          level: extra.level ?? 'primary',
          audience: extra.audience ?? 'status',
          body,
          ...(extra.turnId ? { turnId: extra.turnId } : {}),
        });
      };
      return {
        events: q,
        nativeId() { return nativeId; },
        async startTurn(turnId, inputs, run) {
          const text = inputs.flatMap((i) => i.content ?? []).map((b) => (b.type === 'text' ? b.text : '')).join(' ');
          const inputIds = inputs.map((i) => i.inputId);
          log(ledger, { t: 'startTurn', sessionKey: args.sessionKey, turnId, text });
          emit({ t: 'session.bound', nativeId }, { turnId });
          emit({ t: 'turn.started', turnId, inputIds, replyRoute: inputs[0]?.replyRoute ?? null, run: run ?? args.run }, { turnId });
          if (text.startsWith('HOLD:')) {
            const releaseFile = text.slice('HOLD:'.length).trim();
            let tick = 0;
            const timer = setInterval(() => {
              if (closed) { clearInterval(timer); return; }
              tick++;
              emit({ t: 'text.delta', delta: 'tick-' + tick + ' ' }, { turnId, durability: 'ephemeral', audience: 'answer' });
              if (existsSync(releaseFile)) {
                clearInterval(timer);
                emit({ t: 'text.snapshot', text: 'held-completed:' + tick, final: true }, { turnId, audience: 'answer' });
                emit({ t: 'input.consumed', inputIds, turnId }, { turnId });
                emit({ t: 'turn.completed', turnId, status: 'completed' }, { turnId });
              }
            }, 60);
            timer.unref?.();
            return;
          }
          emit({ t: 'text.snapshot', text: 'echo:' + text, final: true }, { turnId, audience: 'answer' });
          emit({ t: 'input.consumed', inputIds, turnId }, { turnId });
          emit({ t: 'turn.completed', turnId, status: 'completed' }, { turnId });
        },
        async steer() { return 'unsupported'; },
        async respond() {},
        async interrupt() {},
        async close() { closed = true; q.close(); },
      };
    },
    async detach() {},
    async dispose() {},
  };
}
`;
  writeFileSync(modPath, code, 'utf8');
  return modPath;
}

function writeConfig(
  root: string,
  opts: {
    dataDir: string;
    channelMod: string;
    channelLedger: string;
    harnessMod: string;
    harnessLedger: string;
    extraAgents?: Record<string, { harness: string }>;
  },
): string {
  const workDir = join(root, 'work');
  mkdirSync(workDir, { recursive: true, mode: 0o700 });
  const cfgPath = join(root, 'aio.config.json');
  const cfg = {
    dataDir: opts.dataDir,
    cwd: workDir,
    local: { principal: 'me' },
    defaultHarness: 'fake',
    harnesses: {
      fake: {
        use: 'module',
        module: opts.harnessMod,
        export: 'createHarness',
        config: { ledgerPath: opts.harnessLedger },
      },
    },
    ...(opts.extraAgents ? { agents: opts.extraAgents } : {}),
    channels: [
      {
        type: 'module',
        module: opts.channelMod,
        export: 'createChannel',
        account: 'main',
        evidence: ['platform_signed'],
        config: { id: 'fakechat', ledgerPath: opts.channelLedger },
      },
    ],
    policy: {
      owners: ['fakechat:alice', 'local:me'],
    },
    console: { enabled: false },
  };
  writeFileSync(cfgPath, JSON.stringify(cfg, null, 2) + '\n', 'utf8');
  return cfgPath;
}

async function runCli(
  entry: string,
  args: string[],
  envExtra: Record<string, string> = {},
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const isJs = entry.endsWith('.js') || entry.endsWith('.mjs');
  const cmd = isJs ? process.execPath : entry;
  const fullArgs = isJs ? [entry, ...args] : args;
  return new Promise((resolvePromise, rejectPromise) => {
    const child = spawn(cmd, fullArgs, {
      env: { ...process.env, AIO_TEST_HOOKS: '1', ...envExtra },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (c: Buffer) => { stdout += c.toString('utf8'); });
    child.stderr.on('data', (c: Buffer) => { stderr += c.toString('utf8'); });
    child.on('error', rejectPromise);
    child.on('exit', (code) => resolvePromise({ exitCode: code ?? 1, stdout, stderr }));
  });
}

function startKeeper(
  slotBin: string,
  args: string[],
  slotsDir: string,
  envExtra: Record<string, string> = {},
): { proc: ChildProcess; stop: () => Promise<void> } {
  const proc = spawn(slotBin, ['host', 'keep', ...args], {
    detached: true,
    env: {
      ...process.env,
      AIO_TEST_HOOKS: '1',
      AIO_KEEPER_HEALTH_INTERVAL_MS: '150',
      AIO_KEEPER_CHANNEL_GRACE_MS: '1500',
      AIO_KEEPER_DRAIN_TIMEOUT_MS: '4000',
      AIO_KEEPER_STEPBACK_BACKOFF_MS: '50,50',
      ...envExtra,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  trackedProcs.push({ proc, slotsDir });
  return {
    proc,
    async stop() {
      if (proc.exitCode !== null || proc.signalCode !== null) return;
      try { proc.kill('SIGTERM'); } catch { /* ignore */ }
      if (proc.pid) await waitPidExit(proc.pid, 4_000);
      if (proc.pid && isPidAlive(proc.pid)) {
        killGroupSafe(proc.pid, 'SIGKILL');
        await waitPidExit(proc.pid, 1_000);
      }
    },
  };
}

async function queryHostStatus(slotsDir: string): Promise<HostSlotsStatus> {
  const res = await runCli(DAEMON_CLI_DIST, ['host', 'status', '--slots-dir', slotsDir, '--json']);
  if (res.exitCode !== 0) {
    throw new Error(`host status failed (exit ${res.exitCode}): ${res.stderr || res.stdout}`);
  }
  return JSON.parse(res.stdout) as HostSlotsStatus;
}

async function connectHostClient(sockPath: string): Promise<{ client: LocalClient }> {
  const tok = readTokenFile(tokenPath(sockPath));
  const client = await LocalClient.connect(sockPath);
  await client.hello({ token: tok, name: 'preflight-e2e' });
  return { client };
}

describe('update preflight on live-state snapshot E2E #TS-5 #RS-10', () => {
  it('1. refuses fatal releases (synthetic uncaught restore step + newer DB schema) before handover with zero consumer gap and unchanged keeper state', async () => {
    const root = makeTmpDir('aiopf-outage-');
    const dataDir = join(root, 'data');
    const slotsDir = join(root, 'slots');
    const chanLedger = join(root, 'chan.jsonl');
    const harnessLedger = join(root, 'harness.jsonl');

    const chanMod = writeFakeChannelModule(root);
    const harnessMod = writeFakeHarnessModule(root);
    const cfgPath = writeConfig(root, { dataDir, channelMod: chanMod, channelLedger: chanLedger, harnessMod, harnessLedger });

    const slotASrc = makeSlotDir(root, 'src-a', { version: '0.1.0' });
    const slotBFatalRestore = makeSlotDir(root, 'src-b-restore', {
      version: '0.1.1',
      fatalRestoreStep: 'synthetic uncaught restore step outside restoreEach',
    });
    const slotBNormal = makeSlotDir(root, 'src-b-normal', { version: '0.1.2' });

    const keeper = startKeeper(
      join(slotASrc, 'bin', 'aio'),
      ['--slots-dir', slotsDir, '--config', cfgPath, '--seed', slotASrc, '--probation', '400ms'],
      slotsDir,
    );
    const steadyBefore = await until(async () => {
      const s = await queryHostStatus(slotsDir);
      return s.state === 'steady' && s.activeSlot === 'a' ? s : false;
    }, 15_000);
    const activePidBefore = steadyBefore.slots.a?.pid;
    expect(activePidBefore).toBeGreaterThan(1);

    const sockPath = join(dataDir, 'run', 'aio.sock');
    const { client } = await connectHostClient(sockPath);

    // Start an active turn on Slot A that stays running across the entire failed `aio host update` attempt.
    const releaseFile = join(root, 'release-turn.flag');
    await client.input('local:inflight', `HOLD:${releaseFile}`, 'queue', 'in_hold_1');
    await until(async () => {
      const h = await client.sessionHistory('local:inflight');
      return h.events.some((e) => e.body.t === 'turn.started');
    }, 10_000);

    const keeperJsonBefore = readFileSync(join(slotsDir, 'keeper.json'), 'utf8');

    // Case A: synthetic uncaught restore step outside `restoreEach`.
    const updA = await runCli(DAEMON_CLI_DIST, [
      'host',
      'update',
      slotBFatalRestore,
      '--slots-dir',
      slotsDir,
      '--wait',
      '--json',
    ]);
    expect(updA.exitCode).toBe(1);
    const parsedA = JSON.parse(updA.stdout) as {
      ok: boolean;
      code: string;
      error: string;
      hint: string;
      preflight: HostPreflightResult;
    };
    expect(parsedA.ok).toBe(false);
    expect(parsedA.code).toBe('preflight_fatal');
    expect(parsedA.error).toContain('synthetic uncaught restore step outside restoreEach');
    expect(parsedA.error).toContain('snapshot kept:');
    expect(parsedA.error).toContain('preflight log:');
    expect(parsedA.hint).toContain('run preflight alone:');
    expect(errors(HostPreflightResultSchema, parsedA.preflight)).toEqual([]);
    expect(parsedA.preflight.outcome).toBe('fatal');
    expect(parsedA.preflight.snapshotDir && existsSync(parsedA.preflight.snapshotDir)).toBe(true);
    expect(parsedA.preflight.logPath && existsSync(parsedA.preflight.logPath)).toBe(true);
    expect(readFileSync(parsedA.preflight.logPath!, 'utf8')).toContain(
      'synthetic uncaught restore step outside restoreEach',
    );

    // Release the in-flight turn: it MUST complete uninterrupted on the same Slot A PID (consumer gap = 0).
    writeFileSync(releaseFile, 'go\n');
    await until(async () => {
      const h = await client.sessionHistory('local:inflight');
      return h.events.some((e) => e.body.t === 'turn.completed');
    }, 10_000);

    const statusAfterA = await queryHostStatus(slotsDir);
    expect(statusAfterA.state).toBe('steady');
    expect(statusAfterA.activeSlot).toBe('a');
    expect(statusAfterA.slots.a?.pid).toBe(activePidBefore);
    expect(statusAfterA.failed).toEqual([]);
    expect(readFileSync(join(slotsDir, 'keeper.json'), 'utf8')).toBe(keeperJsonBefore);

    // Case B: fatal-on-purpose from PR #192 — DB schema newer than code (`min_reader_version = 99`).
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
    const db = new DatabaseSync(join(dataDir, 'log.sqlite'));
    try {
      db.prepare('UPDATE aio_schema_meta SET schema_version = 99, min_reader_version = 99 WHERE id = 1').run();
    } finally {
      db.close();
    }

    const updB = await runCli(DAEMON_CLI_DIST, [
      'host',
      'update',
      slotBNormal,
      '--slots-dir',
      slotsDir,
      '--wait',
    ]);
    expect(updB.exitCode).toBe(1);
    expect(updB.stderr).toContain('99');
    expect(updB.stderr).toContain('snapshot kept:');
    expect(updB.stderr).toContain('preflight log:');
    expect(updB.stderr).toContain('run preflight alone:');

    // Slot A is STILL serving on the exact same PID; another turn succeeds cleanly.
    const statusAfterB = await queryHostStatus(slotsDir);
    expect(statusAfterB.state).toBe('steady');
    expect(statusAfterB.activeSlot).toBe('a');
    expect(statusAfterB.slots.a?.pid).toBe(activePidBefore);
    expect(readFileSync(join(slotsDir, 'keeper.json'), 'utf8')).toBe(keeperJsonBefore);

    await client.input('local:post-refusal', 'still alive', 'queue', 'in_post_1');
    await until(async () => {
      const h = await client.sessionHistory('local:post-refusal');
      return h.events.some((e) => e.body.t === 'turn.completed');
    }, 10_000);

    client.close();
    await keeper.stop();
  }, 60_000);

  it('2. has zero side effects (no channel/executor/timer/schedule/outbox activity), leaves live DB bytes & mtime unchanged, and has zero lock contention during a concurrent turn', async () => {
    const root = makeTmpDir('aiopf-noside-');
    const dataDir = join(root, 'data');
    const slotsDir = join(root, 'slots');
    const chanLedger = join(root, 'chan.jsonl');
    const harnessLedger = join(root, 'harness.jsonl');

    const chanMod = writeFakeChannelModule(root);
    const harnessMod = writeFakeHarnessModule(root);
    const cfgPath = writeConfig(root, { dataDir, channelMod: chanMod, channelLedger: chanLedger, harnessMod, harnessLedger });

    const slotASrc = makeSlotDir(root, 'src-a', { version: '0.1.0' });
    const slotBSrc = makeSlotDir(root, 'src-b', { version: '0.1.1' });

    const keeper = startKeeper(
      join(slotASrc, 'bin', 'aio'),
      ['--slots-dir', slotsDir, '--config', cfgPath, '--seed', slotASrc, '--probation', '400ms'],
      slotsDir,
    );
    const steady = await until(async () => {
      const s = await queryHostStatus(slotsDir);
      return s.state === 'steady' && s.activeSlot === 'a' ? s : false;
    }, 15_000);
    const livePid = steady.slots.a!.pid!;

    const sockPath = join(dataDir, 'run', 'aio.sock');
    const { client } = await connectHostClient(sockPath);

    // Complete one turn so `log.sqlite` and all tables are populated, then plant an armed due timer,
    // a due schedule, and an in-flight outbox row into live `log.sqlite`.
    await client.input('local:seed', 'seed turn', 'queue', 'in_seed_1');
    await until(async () => {
      const h = await client.sessionHistory('local:seed');
      return h.events.some((e) => e.body.t === 'turn.completed');
    }, 10_000);

    const dbPath = join(dataDir, 'log.sqlite');
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
    const db = new DatabaseSync(dbPath);
    const past = Date.now() - 60_000;
    try {
      db.prepare(
        `INSERT OR REPLACE INTO listen_timers (
          id, target, fire_at, note, state, created_at, made_by
        ) VALUES ('tmr_preflight_1', 'local:seed', ?, 'must not fire', 'armed', ?, 'local')`,
      ).run(past, past);
      db.prepare(
        `INSERT OR REPLACE INTO schedules (
          id, def, next_at, last_fired_at
        ) VALUES ('sch_preflight_1', ?, ?, NULL)`,
      ).run(
        JSON.stringify({
          id: 'sch_preflight_1',
          source: 'runtime',
          createdBy: 'local',
          enabled: true,
          action: 'turn',
          target: { sessionKey: 'local:seed' },
          spec: { kind: 'once', at: past },
          createdAt: past,
        }),
        past,
      );
      db.prepare(
        `INSERT OR REPLACE INTO daemon_outbox_inflight (
          operation_id, at, json
        ) VALUES ('op_preflight_1', ?, ?)`,
      ).run(
        past,
        JSON.stringify({
          operationId: 'op_preflight_1',
          route: { channel: 'fakechat', account: 'main', conversationId: 'c1' },
          msg: { text: 'must not send' },
        }),
      );
    } finally {
      db.close();
    }

    // 2a. Quiet check: live `log.sqlite` bytes (SHA-256) and `mtimeMs` MUST be untouched by preflight.
    const statBefore = statSync(dbPath);
    const shaBefore = sha256OfFile(dbPath);
    const chanEntriesBefore = readJsonl(chanLedger).length;
    const harnessEntriesBefore = readJsonl(harnessLedger).length;

    const pfQuiet = await runCli(DAEMON_CLI_DIST, [
      'host',
      'preflight',
      slotBSrc,
      '--config',
      cfgPath,
      '--slots-dir',
      slotsDir,
      '--json',
    ]);
    expect(pfQuiet.exitCode, pfQuiet.stderr + pfQuiet.stdout).toBe(0);
    const quietJson = JSON.parse(pfQuiet.stdout) as HostPreflightResult;
    expect(errors(HostPreflightResultSchema, quietJson)).toEqual([]);
    expect(quietJson.outcome).toBe('ok');
    expect(quietJson.schema?.liveStateMigrated).toBe(false);

    const statAfter = statSync(dbPath);
    const shaAfter = sha256OfFile(dbPath);
    expect(statAfter.mtimeMs).toBe(statBefore.mtimeMs);
    expect(statAfter.size).toBe(statBefore.size);
    expect(shaAfter).toBe(shaBefore);

    // Zero new channel or harness ledger entries from preflight.
    expect(readJsonl(chanLedger).length).toBe(chanEntriesBefore);
    expect(readJsonl(harnessLedger).length).toBe(harnessEntriesBefore);

    // 2b. Concurrent check: run preflight WHILE live daemon is actively in a turn and writing to `log.sqlite`.
    const releaseFile = join(root, 'release-conc.flag');
    await client.input('local:concurrent', `HOLD:${releaseFile}`, 'queue', 'in_conc_1');
    await until(async () => {
      const h = await client.sessionHistory('local:concurrent');
      return h.events.some((e) => e.body.t === 'turn.started');
    }, 10_000);

    // Run preflight concurrently while deltas are actively streaming & writing!
    const pfConc = await runCli(DAEMON_CLI_DIST, [
      'host',
      'preflight',
      slotBSrc,
      '--config',
      cfgPath,
      '--slots-dir',
      slotsDir,
      '--json',
    ]);
    expect(pfConc.exitCode, pfConc.stderr + pfConc.stdout).toBe(0);
    const concJson = JSON.parse(pfConc.stdout) as HostPreflightResult;
    expect(errors(HostPreflightResultSchema, concJson)).toEqual([]);
    expect(concJson.outcome).toBe('ok');

    // Finish the live turn cleanly (proving zero lock contention).
    writeFileSync(releaseFile, 'go\n');
    await until(async () => {
      const h = await client.sessionHistory('local:concurrent');
      return h.events.some((e) => e.body.t === 'turn.completed');
    }, 10_000);

    // Every channel & harness ledger entry must belong ONLY to `livePid` (never any preflight PID),
    // and ZERO outbox sends (`t === 'sent'`) ever occurred!
    const allChan = readJsonl<{ t: string; pid: number }>(chanLedger);
    expect(allChan.every((e) => e.pid === livePid)).toBe(true);
    expect(allChan.some((e) => e.t === 'sent')).toBe(false);

    const allHarness = readJsonl<{ t: string; pid: number }>(harnessLedger);
    expect(allHarness.every((e) => e.pid === livePid)).toBe(true);

    // Armed timer, due schedule, and in-flight outbox row are still untouched in live DB.
    const dbCheck = new DatabaseSync(dbPath, { readOnly: true });
    try {
      const tmr = dbCheck.prepare(`SELECT state FROM listen_timers WHERE id = 'tmr_preflight_1'`).get() as { state: string };
      expect(tmr.state).toBe('armed');
      const sch = dbCheck.prepare(`SELECT last_fired_at FROM schedules WHERE id = 'sch_preflight_1'`).get() as { last_fired_at: number | null };
      expect(sch.last_fired_at).toBeNull();
      const ob = dbCheck.prepare(`SELECT operation_id FROM daemon_outbox_inflight WHERE operation_id = 'op_preflight_1'`).get() as { operation_id: string } | undefined;
      expect(ob?.operation_id).toBe('op_preflight_1');
    } finally {
      dbCheck.close();
    }

    client.close();
    await keeper.stop();
  }, 60_000);

  it('3. lists RS-10 unrestorable items on ok, validates --json/tarball/slot, enforces size cap, reports migration + rollback incompatibility, honors --skip-preflight, auto-skips on degraded, and documents limits in --help', async () => {
    const root = makeTmpDir('aiopf-full-');
    const dataDir = join(root, 'data');
    const slotsDir = join(root, 'slots');
    const chanLedger = join(root, 'chan.jsonl');
    const harnessLedger = join(root, 'harness.jsonl');

    const chanMod = writeFakeChannelModule(root);
    const harnessMod = writeFakeHarnessModule(root);
    const cfgPath = writeConfig(root, {
      dataDir,
      channelMod: chanMod,
      channelLedger: chanLedger,
      harnessMod,
      harnessLedger,
      extraAgents: { worker: { harness: 'fake' } },
    });

    // Check `aio host update --help` two-line scope statement.
    const helpRes = await runCli(DAEMON_CLI_DIST, ['host', 'update', '--help']);
    expect(helpRes.exitCode).toBe(0);
    expect(helpRes.stdout).toContain('snapshot');
    expect(helpRes.stdout).toContain('Does not prove live channel connections, remote executors');

    const slotASrc = makeSlotDir(root, 'src-a', { version: '0.1.0' });
    const slotBSrc = makeSlotDir(root, 'src-b', { version: '0.1.1' });
    const slotCMig = makeSlotDir(root, 'src-c-mig', {
      version: '0.2.0',
      schemaVersion: 5,
      minReaderVersion: 5,
    });

    // Pack Slot B into a real `.tar.gz` archive to test `aio host preflight <tarball>`.
    const tarballB = join(root, 'release-b.tar.gz');
    execFileSync('tar', ['-czf', tarballB, '-C', root, 'src-b']);

    const keeper = startKeeper(
      join(slotASrc, 'bin', 'aio'),
      ['--slots-dir', slotsDir, '--config', cfgPath, '--seed', slotASrc, '--probation', '400ms'],
      slotsDir,
    );
    await until(async () => {
      const s = await queryHostStatus(slotsDir);
      return s.state === 'steady' && s.activeSlot === 'a' ? s : false;
    }, 15_000);

    const sockPath = join(dataDir, 'run', 'aio.sock');
    const { client } = await connectHostClient(sockPath);
    await client.input('worker:healthy', 'hello', 'queue', 'in_h_1');
    await until(async () => {
      const h = await client.sessionHistory('worker:healthy');
      return h.events.some((e) => e.body.t === 'turn.completed');
    }, 10_000);
    client.close();

    // Plant RS-10 unrestorable items: an active-turn session pinned to a removed agent + a corrupt watch row!
    const dbPath = join(dataDir, 'log.sqlite');
    const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');
    const db = new DatabaseSync(dbPath);
    try {
      const ts = Date.now();
      const snap = {
        sessionKey: 'removed-agent:chat-1',
        seq: 1,
        harness: 'fake',
        queued: ['in_removed_1'],
        pendingRequests: [],
        turn: { turnId: 'turn_removed_1', startedAt: ts, inputIds: ['in_removed_1'] },
      };
      const turnEv = JSON.stringify({
        v: 1,
        sessionKey: 'removed-agent:chat-1',
        seq: 1,
        ts,
        harness: 'fake',
        generation: 1,
        level: 'primary',
        audience: 'status',
        durability: 'durable',
        turnId: 'turn_removed_1',
        body: { t: 'turn.started', turnId: 'turn_removed_1', inputIds: ['in_removed_1'], replyRoute: null },
      });
      db.prepare('INSERT INTO events (session_key, seq, json) VALUES (?, 1, ?)').run('removed-agent:chat-1', turnEv);
      db.prepare(
        `INSERT OR REPLACE INTO session_heads (
          session_key, head_seq, snapshot_seq, snapshot_json,
          has_active_turn, has_pending_requests, has_queued_inputs,
          has_checked, checked_seq, lane_ctx_seq, lane_ctx_json, updated_at
        ) VALUES (?, 1, 1, ?, 1, 0, 1, 0, 0, 1, '{}', ?)`,
      ).run('removed-agent:chat-1', JSON.stringify(snap), ts);
      db.prepare('INSERT OR REPLACE INTO daemon_session_agents (session_key, agent) VALUES (?, ?)').run(
        'removed-agent:chat-1',
        'deleted-agent',
      );
      db.prepare('INSERT OR REPLACE INTO watches (id, json) VALUES (?, ?)').run('w_corrupt_pf', '{not-json');
    } finally {
      db.close();
    }

    // 3a. Standalone `aio host preflight <tarball> --json` succeeds (`ok`) and lists the RS-10 RestoreFailure.
    const pfTar = await runCli(DAEMON_CLI_DIST, [
      'host',
      'preflight',
      tarballB,
      '--config',
      cfgPath,
      '--slots-dir',
      slotsDir,
      '--json',
    ]);
    expect(pfTar.exitCode, pfTar.stderr + pfTar.stdout).toBe(0);
    const tarJson = JSON.parse(pfTar.stdout) as HostPreflightResult;
    expect(errors(HostPreflightResultSchema, tarJson)).toEqual([]);
    expect(tarJson.outcome).toBe('ok');
    expect(tarJson.restoreFailures.some((f) => f.key === 'removed-agent:chat-1' && f.code === 'agent_unavailable')).toBe(true);

    // 3b. Standalone `aio host preflight a` (slot name form).
    const pfSlot = await runCli(DAEMON_CLI_DIST, [
      'host',
      'preflight',
      'a',
      '--config',
      cfgPath,
      '--slots-dir',
      slotsDir,
      '--json',
    ]);
    expect(pfSlot.exitCode, pfSlot.stderr + pfSlot.stdout).toBe(0);
    expect((JSON.parse(pfSlot.stdout) as HostPreflightResult).outcome).toBe('ok');

    // 3c. Size bound refusal (`--max-snapshot-bytes 1`): NEVER silent skip!
    const pfBig = await runCli(DAEMON_CLI_DIST, [
      'host',
      'preflight',
      slotBSrc,
      '--config',
      cfgPath,
      '--max-snapshot-bytes',
      '1',
      '--json',
    ]);
    expect(pfBig.exitCode).toBe(65);
    const bigJson = JSON.parse(pfBig.stdout) as HostPreflightResult;
    expect(bigJson.ok).toBe(false);
    expect(bigJson.code).toBe('preflight_state_too_large');

    // 3d. Schema migration on copy: reports migrationMs, liveStateMigrated=false, rollbackCompatible=false,
    //     and leaves live DB schema_version completely untouched!
    const metaLiveBefore = readSchemaMeta(dbPath);
    const pfMig = await runCli(DAEMON_CLI_DIST, [
      'host',
      'preflight',
      slotCMig,
      '--config',
      cfgPath,
      '--against-schema',
      '4',
      '--json',
    ]);
    expect(pfMig.exitCode, pfMig.stderr + pfMig.stdout).toBe(0);
    const migJson = JSON.parse(pfMig.stdout) as HostPreflightResult;
    expect(errors(HostPreflightResultSchema, migJson)).toEqual([]);
    expect(migJson.schema?.migrated).toBe(true);
    expect(migJson.schema?.liveStateMigrated).toBe(false);
    expect(migJson.schema?.after.schemaVersion).toBe(5);
    expect(migJson.schema?.after.minReaderVersion).toBe(5);
    expect(migJson.schema?.rollbackCompatible).toBe(false);
    expect(migJson.schema?.rollbackWarning).toContain('impossible');
    expect(readSchemaMeta(dbPath)?.schemaVersion).toBe(metaLiveBefore?.schemaVersion);

    // 3e. `aio host update <tarball>` shows RS-10 unrestorable items before handover and proceeds cleanly (not refused).
    const updOk = await runCli(DAEMON_CLI_DIST, [
      'host',
      'update',
      tarballB,
      '--slots-dir',
      slotsDir,
      '--wait-probation',
      '--probation',
      '400ms',
    ]);
    expect(updOk.exitCode, updOk.stderr + updOk.stdout).toBe(0);
    expect(updOk.stderr).toContain('unrestorable item');
    expect(updOk.stderr).toContain('removed-agent:chat-1');
    expect((await queryHostStatus(slotsDir)).activeSlot).toBe('b');

    // 3f. `--skip-preflight` skips live-state preflight cleanly and reports `skipReason: 'flag'`.
    const slotDSkip = makeSlotDir(root, 'src-d', { version: '0.1.3' });
    const updSkip = await runCli(DAEMON_CLI_DIST, [
      'host',
      'update',
      slotDSkip,
      '--slots-dir',
      slotsDir,
      '--skip-preflight',
      '--wait-probation',
      '--probation',
      '400ms',
      '--json',
    ]);
    expect(updSkip.exitCode, updSkip.stderr + updSkip.stdout).toBe(0);
    const skipParsed = JSON.parse(updSkip.stdout) as { ok: boolean; preflight: HostPreflightResult };
    expect(skipParsed.preflight.outcome).toBe('skipped');
    expect(skipParsed.preflight.skipReason).toBe('flag');

    await keeper.stop();

    // 3g. `degraded` state auto-skips preflight and reports `skipReason: 'degraded'`.
    const rootDeg = makeTmpDir('aiopf-deg-');
    const dataDeg = join(rootDeg, 'data');
    const slotsDeg = join(rootDeg, 'slots');
    const cfgDeg = writeConfig(rootDeg, {
      dataDir: dataDeg,
      channelMod: writeFakeChannelModule(rootDeg),
      channelLedger: join(rootDeg, 'c.jsonl'),
      harnessMod: writeFakeHarnessModule(rootDeg),
      harnessLedger: join(rootDeg, 'h.jsonl'),
    });
    const brokenSlot = makeSlotDir(rootDeg, 'src-broken', { version: '0.1.0', failServe: 'simulated boot crash' });
    const goodSlot = makeSlotDir(rootDeg, 'src-good', { version: '0.1.1' });
    const keeperDeg = startKeeper(
      join(brokenSlot, 'bin', 'aio'),
      ['--slots-dir', slotsDeg, '--config', cfgDeg, '--seed', brokenSlot, '--probation', '400ms'],
      slotsDeg,
    );
    await until(async () => {
      const s = await queryHostStatus(slotsDeg);
      return s.state === 'degraded' ? s : false;
    }, 15_000);

    const updDeg = await runCli(DAEMON_CLI_DIST, [
      'host',
      'update',
      goodSlot,
      '--slots-dir',
      slotsDeg,
      '--wait-probation',
      '--probation',
      '400ms',
      '--json',
    ]);
    expect(updDeg.exitCode, updDeg.stderr + updDeg.stdout).toBe(0);
    const degParsed = JSON.parse(updDeg.stdout) as { ok: boolean; preflight: HostPreflightResult; status: HostSlotsStatus };
    expect(degParsed.preflight.outcome).toBe('skipped');
    expect(degParsed.preflight.skipReason).toBe('degraded');
    expect(degParsed.status.state).toBe('steady');
    expect(degParsed.status.activeSlot).toBe('b');

    await keeperDeg.stop();
  }, 180_000);
});
