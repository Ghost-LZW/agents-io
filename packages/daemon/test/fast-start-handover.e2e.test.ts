import { spawn, type ChildProcess } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readlinkSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { DaemonRecords, LocalClient, readTokenFile, tokenPath } from '@agents-io/kernel';
import { PROTOCOL_VERSION, type HostSlotsStatus, type SessionEvent } from '@agents-io/protocol';
import { readSchemaMeta, SqliteSessionLog, WaitRegistry } from '@agents-io/session';

/*
 * A2 Multi-process E2E verification for fast two-slot handover (`aio host keep` + `aio host update`)
 * on a large synthetic log (50k+ events, 117 Zipf sessions, 0 snapshots, populated daemon_* & wait_notices).
 */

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

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitPidExit(pid: number, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return;
    await sleep(25);
  }
}

async function until<T>(fn: () => Promise<T | undefined | false> | T | undefined | false, timeoutMs = 20_000, pollMs = 40): Promise<T> {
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

function makeTmpDir(prefix = 'aiofs-'): string {
  const dir = mkdtempSync(join('/tmp', prefix));
  trackedDirs.push(dir);
  return dir;
}

afterEach(async () => {
  for (const fn of trackedCleanups.splice(0).reverse()) {
    try {
      await fn();
    } catch {
      // best effort
    }
  }
  for (const { proc, slotsDir } of trackedProcs.splice(0).reverse()) {
    if (proc.pid && isPidAlive(proc.pid)) {
      try {
        proc.kill('SIGTERM');
      } catch {
        // ignore
      }
      await waitPidExit(proc.pid, 2_000);
      if (isPidAlive(proc.pid)) {
        killGroupSafe(proc.pid, 'SIGKILL');
        await waitPidExit(proc.pid, 1_000);
      }
    }
    if (slotsDir) {
      const stateFile = join(slotsDir, 'state.json');
      if (existsSync(stateFile)) {
        try {
          const parsed = JSON.parse(readFileSync(stateFile, 'utf8')) as { activePid?: number; pending?: { pid?: number } };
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

function makeSlotDir(parentDir: string, name: string, version: string): string {
  const dir = join(parentDir, name);
  const binDir = join(dir, 'bin');
  mkdirSync(binDir, { recursive: true, mode: 0o700 });
  const script = `#!/usr/bin/env node
(async () => {
process.env.AIO_TEST_HOOKS = '1';
process.env.AIO_TEST_SLOT_VERSION = ${JSON.stringify(version)};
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
  appendFileSync(file, JSON.stringify({ ...entry, pid: process.pid, slot: process.env.AIO_SLOT ?? null, version: process.env.AIO_SLOT_VERSION ?? null, at: Date.now() }) + '\\n');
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
        onState({ connected: true });
        log(ledger, { t: 'connected', id });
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

function writeFakeHarnessModule(dir: string): string {
  const modPath = join(dir, 'fake-harness.mjs');
  const code = `
import { appendFileSync } from 'node:fs';
function log(file, entry) {
  if (!file) return;
  appendFileSync(file, JSON.stringify({ ...entry, pid: process.pid, version: process.env.AIO_SLOT_VERSION ?? null, at: Date.now() }) + '\\n');
}
const CAPS = {
  steer: 'none', interrupt: true, approvals: true, questions: true, tokenDeltas: true,
  cancelQueued: false, injectWithoutTurn: false, resume: true, switchModelMidSession: true, switchProfileMidSession: true,
};
export function createHarness(init) {
  const ledger = init.config?.ledgerPath;
  return {
    id: 'fake-fast',
    async probe() {
      log(ledger, { t: 'probe' });
      return { version: 'fake-1.0.0', caps: CAPS };
    },
    async open() {
      const items = [];
      let wake;
      let done = false;
      const push = (e) => { items.push(e); wake?.(); wake = undefined; };
      return {
        events: {
          [Symbol.asyncIterator]: () => ({
            next: () => items.length ? Promise.resolve({ value: items.shift(), done: false }) : done ? Promise.resolve({ value: undefined, done: true }) : new Promise((r) => { wake = () => r(items.length ? { value: items.shift(), done: false } : { value: undefined, done: true }); }),
          }),
        },
        async startTurn(turnId, inputs) {
          push({ ts: Date.now(), turnId, level: 'primary', audience: 'status', durability: 'durable', body: { t: 'turn.started', turnId, inputIds: inputs.map((i) => i.inputId), replyRoute: inputs[0]?.replyRoute ?? null } });
          push({ ts: Date.now(), turnId, level: 'primary', audience: 'answer', durability: 'durable', body: { t: 'text.snapshot', text: 'ok', final: true } });
          push({ ts: Date.now(), turnId, level: 'primary', audience: 'status', durability: 'durable', body: { t: 'input.consumed', turnId, inputIds: inputs.map((i) => i.inputId) } });
          push({ ts: Date.now(), turnId, level: 'primary', audience: 'status', durability: 'durable', body: { t: 'turn.completed', turnId, status: 'completed' } });
        },
        async steer() { return 'not_steerable'; },
        async interrupt() {},
        async respond() {},
        async close() { done = true; wake?.(); },
      };
    },
  };
}
`;
  writeFileSync(modPath, code, 'utf8');
  return modPath;
}

function readJsonl<T>(path: string): T[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((l) => l.trim().length > 0)
    .map((l) => JSON.parse(l) as T);
}

interface CliResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

function runCli(cliBin: string, args: string[], opts: { env?: NodeJS.ProcessEnv; timeoutMs?: number } = {}): Promise<CliResult> {
  return new Promise<CliResult>((resolveRes, reject) => {
    const isJs = /\.(?:m?js|cjs)$/.test(cliBin);
    const cmd = isJs ? process.execPath : cliBin;
    const cmdArgs = isJs ? [cliBin, ...args] : args;
    const child = spawn(cmd, cmdArgs, {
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
    }, opts.timeoutMs ?? 30_000);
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

function seedLargeV3Db(dataDir: string, totalEvents = 55_000, numSessions = 117): { dbPath: string; totalSeeded: number } {
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });
  const dbPath = join(dataDir, 'log.sqlite');
  const v3 = new SqliteSessionLog({ path: dbPath, schemaVersion: 3, minReaderVersion: 1, writtenBy: 'v3-seed' });
  const db = v3.db;

  const weights: number[] = [];
  let sumW = 0;
  for (let i = 0; i < numSessions; i++) {
    const w = 1 / Math.pow(i + 1, 1.15);
    weights.push(w);
    sumW += w;
  }
  const counts = weights.map((w) => Math.max(8, Math.round((w / sumW) * totalEvents)));
  const insertEv = db.prepare('INSERT INTO events (session_key, seq, json) VALUES (?, ?, ?)');
  const baseTs = Date.now() - 3_600_000;
  let totalSeeded = 0;

  db.exec('BEGIN IMMEDIATE');
  try {
    for (let s = 0; s < numSessions; s++) {
      const isRun = s >= numSessions - 7;
      const key = isRun ? `run:r${String(s).padStart(3, '0')}` : `s:main:${String(s).padStart(3, '0')}`;
      const target = counts[s]!;
      let seq = 0;
      const push = (body: SessionEvent['body'], extra: Partial<SessionEvent> = {}) => {
        seq++;
        totalSeeded++;
        const ev: SessionEvent = {
          v: PROTOCOL_VERSION,
          sessionKey: key,
          seq,
          harness: 'main',
          generation: 1,
          visibility: 'participants',
          ts: baseTs + seq * 10,
          level: 'primary',
          audience: 'status',
          durability: 'durable',
          ...extra,
          body,
        };
        insertEv.run(key, seq, JSON.stringify(ev));
      };
      push({ t: 'session.placed', machine: 'local', kind: 'main', cwd: dataDir });
      push({ t: 'session.bound', nativeId: `nat_${s}` });
      let turnIdx = 0;
      while (seq < target - 4) {
        turnIdx++;
        const tid = `t_${s}_${turnIdx}`;
        const iid = `in_${s}_${turnIdx}`;
        push({
          t: 'input.admitted',
          inputId: iid,
          disposition: 'new_turn',
          input: {
            inputId: iid,
            origin: { kind: 'human', principal: { id: 'fakechat:alice', labels: ['owner'] }, evidence: 'platform_signed', via: `fakechat:main:c_${s}`, adapter: 'fakechat' },
            content: [{ type: 'text', text: `msg ${s}/${turnIdx}` }],
            replyRoute: { channel: 'fakechat', account: 'main', conversationId: `c_${s}` },
            channelContext: { senderId: 'alice', senderName: 'Alice', conversationId: `c_${s}` },
          },
        });
        push({ t: 'turn.started', turnId: tid, inputIds: [iid], replyRoute: { channel: 'fakechat', account: 'main', conversationId: `c_${s}` } }, { turnId: tid });
        push({ t: 'text.snapshot', text: `reply ${s}/${turnIdx}`.repeat(6), final: true }, { turnId: tid, audience: 'answer' });
        push({ t: 'input.consumed', turnId: tid, inputIds: [iid] }, { turnId: tid });
        push({ t: 'turn.completed', turnId: tid, status: 'completed' }, { turnId: tid });
      }
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  new DaemonRecords({ db });
  new WaitRegistry({ db });
  const insOut = db.prepare('INSERT OR IGNORE INTO daemon_outbox (operation_id, at, json) VALUES (?, ?, ?)');
  const insNotice = db.prepare(
    "INSERT OR IGNORE INTO wait_notices (principal, at, wait_id, source, event_id, child, event, final, block) VALUES (?, ?, NULL, 'notice', ?, ?, 'notice', 0, ?)",
  );
  const oldAt = Date.now() - 86_400_000 * 60;
  db.exec('BEGIN IMMEDIATE');
  try {
    for (let i = 0; i < 4_000; i++) {
      insOut.run(`tomb_${i}`, 0, '{"status":"delivered"}');
      insNotice.run('fakechat:alice', oldAt, `other:${i}`, 's:main:000', '{"event":"notice","code":"other","text":"old"}');
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }

  v3.checkpoint('TRUNCATE');
  v3.close();
  return { dbPath, totalSeeded };
}

const FAST_KEEPER_ENV: NodeJS.ProcessEnv = {
  AIO_TEST_HOOKS: '1',
  AIO_KEEPER_PROBATION_MS: '1000',
  AIO_KEEPER_HEALTH_INTERVAL_MS: '180',
  AIO_KEEPER_STEADY_HEALTH_INTERVAL_MS: '220',
  AIO_KEEPER_CHANNEL_GRACE_MS: '650',
  AIO_KEEPER_STEPBACK_BACKOFF_MS: '100,150,200',
  AIO_KEEPER_STEADY_RESTART_DELAY_MS: '80',
  AIO_KEEPER_RESCUE_CRASH_COUNT: '5',
  AIO_KEEPER_RESCUE_CRASH_WINDOW_MS: '20000',
};

describe('A2: Fast two-slot handover on a large synthetic log (55k+ events, 117 sessions, 0 snapshots)', () => {
  it('upgrades v3->v4 on Slot A boot and completes Slot A -> Slot B handover with bounded consumer gap and zero overlap #TS-1 #TS-2 #TS-3 #TS-7', async () => {
    const root = makeTmpDir('aiofs-a2-');
    const dataDir = join(root, 'data');
    const slotsDir = join(root, 'slots');
    const workDir = join(root, 'work');
    mkdirSync(workDir, { recursive: true, mode: 0o700 });
    const chanLedger = join(root, 'chan-ledger.jsonl');
    const harnessLedger = join(root, 'harness-ledger.jsonl');

    const { dbPath, totalSeeded } = seedLargeV3Db(dataDir, 55_000, 117);
    expect(totalSeeded).toBeGreaterThanOrEqual(50_000);
    expect(readSchemaMeta(dbPath)).toMatchObject({ schemaVersion: 3, minReaderVersion: 1 });

    const chanMod = writeFakeChannelModule(root);
    const harnessMod = writeFakeHarnessModule(root);
    const cfgPath = join(root, 'aio.config.json');
    writeFileSync(
      cfgPath,
      JSON.stringify(
        {
          dataDir,
          cwd: workDir,
          local: { principal: 'me' },
          policy: { owners: ['fakechat:alice', 'local:me'] },
          console: { enabled: false },
          harnesses: {
            main: { use: 'module', module: harnessMod, config: { ledgerPath: harnessLedger } },
          },
          defaultHarness: 'main',
          channels: [
            {
              type: 'module',
              module: chanMod,
              account: 'main',
              evidence: ['platform_signed'],
              config: { id: 'fakechat', ledgerPath: chanLedger },
            },
          ],
        },
        null,
        2,
      ) + '\n',
      'utf8',
    );

    const slotASrc = makeSlotDir(root, 'src-a', '0.1.0');
    const slotBSrc = makeSlotDir(root, 'src-b', '0.2.0');

    const proc = spawn(
      join(slotASrc, 'bin', 'aio'),
      ['host', 'keep', '--slots-dir', slotsDir, '--config', cfgPath, '--seed', slotASrc, '--probation', '1s'],
      {
        cwd: REPO_ROOT,
        env: { ...process.env, ...FAST_KEEPER_ENV },
        detached: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    let errBuf = '';
    proc.stderr?.on('data', (c: Buffer) => (errBuf += c.toString('utf8')));
    proc.stdout?.on('data', (c: Buffer) => (errBuf += c.toString('utf8')));
    trackedProcs.push({ proc, slotsDir });

    // Wait for Slot A steady (runs one-time v3->v4 backfill on 55k+ events).
    const stA = await until(async () => {
      if (proc.exitCode !== null) throw new Error(`keeper exited early (${proc.exitCode}):\n${errBuf}`);
      const res = await runCli(DAEMON_CLI_DIST, ['host', 'status', '--slots-dir', slotsDir, '--json']);
      if (res.exitCode !== 0) return false;
      const s = JSON.parse(res.stdout.trim()) as HostSlotsStatus;
      return s.state === 'steady' && s.activeSlot === 'a' ? s : false;
    }, 30_000).catch((err) => {
      throw new Error(`${(err as Error).message}\n--- keeper output ---\n${errBuf}`);
    });
    expect(stA.slots.a?.pid).toBeGreaterThan(0);
    expect(readSchemaMeta(dbPath)).toMatchObject({ schemaVersion: 4, minReaderVersion: 1 });

    // Run prewarmed two-slot handover Slot A -> Slot B on the 55k+ event v4 database.
    const tUpdateStart = performance.now();
    const updB = await runCli(
      DAEMON_CLI_DIST,
      ['host', 'update', slotBSrc, '--slots-dir', slotsDir, '--wait', '--wait-probation', '--probation', '900ms', '--json'],
      { timeoutMs: 30_000 },
    );
    const updateTotalMs = Math.round(performance.now() - tUpdateStart);
    expect(updB.exitCode, `stdout=${updB.stdout}\nstderr=${updB.stderr}\nkeeper=${errBuf}`).toBe(0);
    const updBJson = JSON.parse(updB.stdout.trim()) as { ok: boolean; status: HostSlotsStatus };
    expect(updBJson.ok).toBe(true);
    expect(updBJson.status.state).toBe('steady');
    expect(updBJson.status.activeSlot).toBe('b');
    expect(readlinkSync(join(slotsDir, 'current'))).toBe('b');

    // Measure exact consumerGapMs and handoverMs from the channel ledger & keeper telemetry.
    const cEvents = readJsonl<{ t: string; pid: number; version: string; at: number }>(chanLedger);
    const aDisc = cEvents.find((e) => e.t === 'disconnected' && e.version === '0.1.0');
    const bConn = cEvents.find((e) => e.t === 'connected' && e.version === '0.2.0');
    expect(aDisc).toBeDefined();
    expect(bConn).toBeDefined();
    expect(aDisc!.at).toBeLessThanOrEqual(bConn!.at);

    const ledgerConsumerGapMs = bConn!.at - aDisc!.at;
    const lastHandover = updBJson.status.lastHandover;
    const handoverMs = lastHandover?.handoverMs ?? ledgerConsumerGapMs;
    const consumerGapMs = lastHandover?.consumerGapMs ?? ledgerConsumerGapMs;

    console.info(
      `[fast-start A2] 55k-event two-slot handover (events=${totalSeeded}, sessions=117, 0 snapshots): ` +
        `handoverMs=${handoverMs} ms | consumerGapMs=${consumerGapMs} ms (ledger=${ledgerConsumerGapMs} ms) | updateWaitTotalMs=${updateTotalMs} ms`,
    );

    // Zero harness probes during Slot B prewarm.
    const hEvents = readJsonl<{ t: string; version: string; at: number }>(harnessLedger);
    const prewarmProbes = hEvents.filter((e) => e.t === 'probe' && e.version === '0.2.0' && e.at < aDisc!.at);
    expect(prewarmProbes).toEqual([]);

    // Consumer gap is bounded by keeper handoff, NOT log size.
    expect(ledgerConsumerGapMs).toBeLessThan(2_000);
    expect(handoverMs).toBeLessThan(2_000);

    // Verify Slot B serves queries cleanly over aio.sock.
    const sockPath = join(dataDir, 'run', 'aio.sock');
    const token = readTokenFile(tokenPath(sockPath));
    const client = await LocalClient.connect(sockPath);
    trackedCleanups.push(() => client.close());
    await client.hello({ token, name: 'a2-verify' });
    const list = await client.sessions();
    expect(list.length).toBeGreaterThanOrEqual(110);
  }, 60_000);
});
