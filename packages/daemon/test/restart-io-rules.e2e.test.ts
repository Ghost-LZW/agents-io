import { spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { ChannelCaps, SessionEvent } from '@agents-io/protocol';
import { FakeChannel, defaultChannelCaps } from '@agents-io/testkit';
import { LocalClient } from '@agents-io/kernel';
import { Gateway, resolveConfig } from '../src/index.js';
import { FakeAppServer } from '../../../harness/codex/test/fake-app-server.js';

/*
 * Real child-process SIGKILL (kill -9) and two-slot handover E2E tests for IO Rules Part B:
 * - Scenario B1 (#RQ-2 #RQ-7 #RS-7 #FD-5): SIGKILL after Step 1 (`0.3s`, stage: 'initial') ->
 *   restart -> Step 1 is NOT re-sent (`executed_steps_json` durable), Step 2 (`stage: 'reminder'`)
 *   fires once, Step 3 (`expire`) parks cleanly (never denies) and closes all open receipts.
 * - Scenario B2 (#RQ-7 #RS-7 #FD-5): Answer after Step 1 before Step 2 -> SIGKILL -> restart ->
 *   pending Step 2 never fires (`0` additional channel sends).
 * - Scenario B3 (#TS-2 #TS-7 #RQ-7 #FD-5): Two-slot handover (`Gateway.stop({ handover: true })`
 *   -> new `Gateway.start()`) preserves `executed_steps_json` so Step 1 is never re-sent and
 *   Step 2 fires once in the replacement slot.
 */

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..', '..');
const loader = ['--experimental-transform-types', '--disable-warning=ExperimentalWarning', '--import', join(root, 'scripts', 'source-loader.mjs')];

const WORKER_SOURCE = `
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ChannelCaps } from '@agents-io/protocol';
import { FakeChannel, defaultChannelCaps } from '@agents-io/testkit';
import { Gateway, resolveConfig } from '@agents-io/daemon';

const dir = process.env.WORKER_DIR!;
const logFile = process.env.WORKER_LOG!;
const sockPath = process.env.WORKER_HARNESS_SOCK!;
const stateDir = process.env.WORKER_HARNESS_STATE!;
const step1Ms = Number(process.env.WORKER_STEP1_MS ?? '300');
const step2Ms = Number(process.env.WORKER_STEP2_MS ?? '2400');
const expireMs = Number(process.env.WORKER_EXPIRE_MS ?? '3800');

function record(entry: Record<string, unknown>): void {
  appendFileSync(logFile, JSON.stringify({ ...entry, ts: Date.now() }) + '\\n');
}

const CARD_CAPS: ChannelCaps = {
  ...defaultChannelCaps,
  edit: true,
  buttons: true,
  approvals: 'buttons',
  defaultTier: 'card',
};

const chatChannel = new FakeChannel('chat-channel', CARD_CAPS);
const origSend = chatChannel.send.bind(chatChannel);
chatChannel.send = async (route, msg, opts) => {
  const res = await origSend(route, msg, opts);
  record({
    kind: 'channel_send',
    channel: chatChannel.id,
    providerMessageId: res.providerMessageId,
    conversationId: route.conversationId,
    text: msg.text,
  });
  return res;
};
chatChannel.edit = async (route, messageId, msg) => {
  record({
    kind: 'channel_edit',
    channel: chatChannel.id,
    messageId,
    conversationId: route.conversationId,
    text: msg.text,
  });
};

const raw = {
  dataDir: dir,
  policy: {
    owners: ['chat-channel:alice', 'local:me'],
  },
  local: { principal: 'me' },
  cwd: dir,
  rules: [
    {
      id: 'owner-requests',
      label: 'chat-channel',
      on: ['request'],
      steps: [
        { after: '0s', target: { kind: 'inbox' }, standing: 'answer' },
        {
          after: step1Ms,
          target: { kind: 'channel', channel: 'chat-channel', account: 'default', conversationId: 'dm-owner' },
          standing: 'answer',
        },
        {
          after: step2Ms,
          target: { kind: 'channel', channel: 'chat-channel', account: 'default', conversationId: 'dm-owner' },
          standing: 'answer',
        },
        { after: expireMs, target: { kind: 'expire' } },
      ],
    },
  ],
  harnesses: {
    adopt: {
      use: 'codex',
      transport: { kind: 'unix', spawn: 'none', path: sockPath, stateDir },
    },
  },
  defaultHarness: 'adopt',
};

const config = { ...resolveConfig(raw, { env: {}, baseDir: dir, cwd: dir }), socketPath: join(dir, 'run', 'aio.sock') };
const gw = await Gateway.start({
  config,
  policy: {
    owners: ['chat-channel:alice', 'local:me'],
    resolve: () => ({ kind: 'human', principals: ['chat-channel:alice', 'local:me'], routes: [] }),
  },
  channels: [{ adapter: chatChannel }],
  logger: () => {},
});

process.on('SIGTERM', () => {
  void gw.stop().finally(() => process.exit(0));
});

process.stdout.write('READY\\n');
`;

interface WorkerProc {
  child: ChildProcess;
  out: () => string;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

interface DeliveryRow {
  id: string;
  item_key: string;
  kind: string;
  channel: string;
  request_id: string | null;
  status: string;
  closed_where: string | null;
  meta_json: string | null;
}

interface WaitStateRow {
  session_key: string;
  turn_key: string;
  request_id: string;
  state: string;
  reminder_stage: number;
  executed_steps_json: string | null;
  settled_reason: string | null;
}

const dirs: string[] = [];
const procs: WorkerProc[] = [];
const cleanups: (() => Promise<void> | void)[] = [];

process.once('exit', () => {
  for (const p of procs) {
    if (p.child.pid && p.child.exitCode === null && p.child.signalCode === null) {
      try {
        process.kill(p.child.pid, 'SIGKILL');
      } catch {
        // already exited
      }
    }
  }
});

function makeDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  chmodSync(d, 0o700);
  dirs.push(d);
  return d;
}

function writeWorkerScript(dir: string): string {
  const p = join(dir, 'restart-io-rules-worker.ts');
  writeFileSync(p, WORKER_SOURCE, 'utf8');
  return p;
}

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
  for (const p of procs.splice(0)) {
    if (p.child.exitCode === null && p.child.signalCode === null) {
      try {
        p.child.kill('SIGKILL');
      } catch {
        // already exited
      }
      await p.exited;
    }
  }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function waitFor<T>(what: string, pred: () => T | undefined | false | Promise<T | undefined | false>, ms = 20_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await pred();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

function readWorkerLog(logFile: string): Record<string, unknown>[] {
  if (!existsSync(logFile)) return [];
  return readFileSync(logFile, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

async function spawnWorker(workerPath: string, env: Record<string, string>): Promise<WorkerProc> {
  let out = '';
  const child = spawn(process.execPath, [...loader, workerPath], {
    cwd: root,
    stdio: ['pipe', 'pipe', 'pipe'],
    env: { ...process.env, AIO_CONFIG: '', AIO_SOCKET: '', ...env },
  });
  child.stdout!.on('data', (d) => (out += String(d)));
  child.stderr!.on('data', (d) => (out += String(d)));
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
  const proc: WorkerProc = { child, out: () => out, exited };
  procs.push(proc);
  await waitFor('worker READY', () => {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`worker exited early (${child.exitCode}/${child.signalCode}):\n${out}`);
    }
    return out.includes('READY\n');
  });
  return proc;
}

function readDeliveries(dataDir: string, requestId?: string): DeliveryRow[] {
  const dbPath = join(dataDir, 'log.sqlite');
  if (!existsSync(dbPath)) return [];
  const db = new DatabaseSync(dbPath, { open: true });
  try {
    const sql = requestId
      ? 'SELECT id, item_key, kind, channel, request_id, status, closed_where, meta_json FROM feed_deliveries WHERE request_id = ? ORDER BY sent_at ASC'
      : 'SELECT id, item_key, kind, channel, request_id, status, closed_where, meta_json FROM feed_deliveries ORDER BY sent_at ASC';
    return (requestId ? db.prepare(sql).all(requestId) : db.prepare(sql).all()) as unknown as DeliveryRow[];
  } finally {
    db.close();
  }
}

function readWaitStates(dataDir: string, sessionKey: string): WaitStateRow[] {
  const dbPath = join(dataDir, 'log.sqlite');
  if (!existsSync(dbPath)) return [];
  const db = new DatabaseSync(dbPath, { open: true });
  try {
    return db
      .prepare(
        `SELECT session_key, turn_key, request_id, state, reminder_stage, executed_steps_json, settled_reason
         FROM request_wait_state
         WHERE session_key = ?
         ORDER BY opened_at ASC, turn_key ASC`,
      )
      .all(sessionKey) as unknown as WaitStateRow[];
  } finally {
    db.close();
  }
}

function fakeInternals(fake: FakeAppServer): {
  serverRequests: Map<number, { msg: { id?: number | string; params?: { turnId?: string } }; resolve: (m: unknown) => void }>;
} {
  return fake as unknown as {
    serverRequests: Map<number, { msg: { id?: number | string; params?: { turnId?: string } }; resolve: (m: unknown) => void }>;
  };
}

function clearFakePendingRequestsForTurn(fake: FakeAppServer, turnId: string): void {
  const internals = fakeInternals(fake);
  for (const [id, entry] of [...internals.serverRequests.entries()]) {
    if (entry.msg.params?.turnId === turnId) internals.serverRequests.delete(id);
  }
}

describe('IO Rules Part B: real SIGKILL crash recovery and two-slot handover continuity', () => {
  it('Scenario B1: SIGKILL after Step 1 (0.3s) preserves executed_steps_json so Step 1 is NOT re-sent, Step 2 fires once, and Step 3 expires & parks cleanly #IR-2 #RQ-2 #RQ-7 #RS-7 #FD-5', async () => {
    const dir = makeDir('aio-iorules-b1-');
    const sd = makeDir('aio-iorules-b1-sd-');
    const sock = join(sd, 's.sock');
    const logFile = join(dir, 'worker.ndjson');
    const socketPath = join(dir, 'run', 'aio.sock');
    const workerPath = writeWorkerScript(dir);
    const sessionKey = 's:iorules-b1';

    const fake = new FakeAppServer();
    await fake.listen(sock);
    chmodSync(sock, 0o600);
    cleanups.push(() => fake.stopListening());

    const defaultInterrupt = fake.handlers['turn/interrupt']!;
    fake.handlers['turn/interrupt'] = (p, f) => {
      clearFakePendingRequestsForTurn(fake, p.turnId);
      return defaultInterrupt(p, f);
    };

    let harnessThreadId = '';
    let harnessTurnId = '';
    fake.onTurnStart = (p, t) => {
      fake.echoUser(p.threadId, t, p.clientUserMessageId);
      harnessThreadId = p.threadId;
      harnessTurnId = t;
    };

    const env = {
      WORKER_DIR: dir,
      WORKER_LOG: logFile,
      WORKER_HARNESS_SOCK: sock,
      WORKER_HARNESS_STATE: sd,
      WORKER_STEP1_MS: '300',
      WORKER_STEP2_MS: '4500',
      WORKER_EXPIRE_MS: '10000',
    };

    // 1. Boot worker 1 and open a high-risk approval request
    const w1 = await spawnWorker(workerPath, env);
    const c1 = await LocalClient.connect(socketPath);
    cleanups.push(() => c1.close());
    await c1.command({
      type: 'input',
      sessionKey,
      input: { content: [{ type: 'text', text: 'deploy release' }] },
      mode: 'queue',
    });
    const threadId = await waitFor('harness thread started', () => (harnessTurnId ? harnessThreadId : undefined));

    const harnessDecision = fake.request('item/commandExecution/requestApproval', {
      threadId,
      turnId: harnessTurnId,
      itemId: 'cmd-b1',
      command: 'rm -rf /tmp/release-cache',
      cwd: dir,
      reason: 'clear cache',
    });
    let harnessSettled = false;
    void harnessDecision.then(() => {
      harnessSettled = true;
    });

    // Wait for Step 1 (0.3s) to fire ONCE as stage: 'initial'
    await waitFor('step 1 delivered on chat-channel', () => {
      const sends = readWorkerLog(logFile).filter((e) => e.kind === 'channel_send');
      const rows = readDeliveries(dir);
      return sends.length === 1 && rows.length === 1 && rows[0]!.status === 'sent';
    });
    const rowsBeforeKill = readDeliveries(dir);
    expect(rowsBeforeKill[0]!.item_key).toMatch(/:step:owner-requests:1$/);
    const meta1 = JSON.parse(rowsBeforeKill[0]!.meta_json ?? '{}') as { stage?: string };
    expect(meta1.stage).toBe('initial');
    const waitBeforeKill = readWaitStates(dir, sessionKey)[0]!;
    expect(JSON.parse(waitBeforeKill.executed_steps_json ?? '[]')).toHaveLength(1);

    // 2. Hard-kill worker 1 with SIGKILL BEFORE Step 2!
    c1.close();
    w1.child.kill('SIGKILL');
    const exit1 = await w1.exited;
    expect(exit1.signal).toBe('SIGKILL');

    // 3. Boot worker 2 on the same dataDir
    const w2 = await spawnWorker(workerPath, env);
    const c2 = await LocalClient.connect(socketPath);
    cleanups.push(() => c2.close());

    // Step 1 MUST NOT be re-sent; Step 2 (stage: 'reminder') fires ONCE!
    await waitFor('step 2 delivered once in worker 2', () => {
      const sends = readWorkerLog(logFile).filter((e) => e.kind === 'channel_send');
      const rows = readDeliveries(dir).filter((r) => r.kind === 'request');
      return sends.length >= 2 && rows.length === 2 && rows[1]!.status === 'sent';
    });
    const reqRows2 = readDeliveries(dir).filter((r) => r.kind === 'request');
    expect(reqRows2).toHaveLength(2);
    expect(reqRows2[0]!.item_key).toMatch(/:step:owner-requests:1$/);
    expect(reqRows2[1]!.item_key).toMatch(/:step:owner-requests:2$/);
    const meta2 = JSON.parse(reqRows2[1]!.meta_json ?? '{}') as { stage?: string; reminderIndex?: number };
    expect(meta2.stage).toBe('reminder');
    expect(meta2.reminderIndex).toBe(1);

    // Step 3 (expire) parks cleanly without denying, closes both cards, and posts 1 parked notice
    await waitFor('request expired_parked and both receipts closed', () => {
      const ws = readWaitStates(dir, sessionKey)[0];
      const reqRows = readDeliveries(dir).filter((r) => r.kind === 'request');
      return ws?.state === 'expired_parked' && reqRows.length === 2 && reqRows.every((r) => r.status === 'closed');
    });
    await waitFor('both channel cards edited closed', () => {
      const edits = readWorkerLog(logFile).filter((e) => e.kind === 'channel_edit');
      return edits.length === 2;
    });

    // Harness NEVER received a fake deny (`RQ-2`, `RQ-7`)
    expect(harnessSettled).toBe(false);
    // Step 1 was never duplicated: total request deliveries === 2
    expect(readDeliveries(dir).filter((r) => r.kind === 'request')).toHaveLength(2);

    c2.close();
    w2.child.kill('SIGTERM');
    await w2.exited;
  }, 45_000);

  it('Scenario B2: answering after Step 1 before SIGKILL cancels pending Step 2 across restart #IR-2 #RQ-7 #RS-7 #FD-5', async () => {
    const dir = makeDir('aio-iorules-b2-');
    const sd = makeDir('aio-iorules-b2-sd-');
    const sock = join(sd, 's.sock');
    const logFile = join(dir, 'worker.ndjson');
    const socketPath = join(dir, 'run', 'aio.sock');
    const workerPath = writeWorkerScript(dir);
    const sessionKey = 's:iorules-b2';

    const fake = new FakeAppServer();
    await fake.listen(sock);
    chmodSync(sock, 0o600);
    cleanups.push(() => fake.stopListening());

    let harnessThreadId = '';
    let harnessTurnId = '';
    fake.onTurnStart = (p, t) => {
      fake.echoUser(p.threadId, t, p.clientUserMessageId);
      harnessThreadId = p.threadId;
      harnessTurnId = t;
    };

    const env = {
      WORKER_DIR: dir,
      WORKER_LOG: logFile,
      WORKER_HARNESS_SOCK: sock,
      WORKER_HARNESS_STATE: sd,
      WORKER_STEP1_MS: '250',
      WORKER_STEP2_MS: '2000',
      WORKER_EXPIRE_MS: '8000',
    };

    const w1 = await spawnWorker(workerPath, env);
    const c1 = await LocalClient.connect(socketPath);
    cleanups.push(() => c1.close());
    await c1.command({
      type: 'input',
      sessionKey,
      input: { content: [{ type: 'text', text: 'run check' }] },
      mode: 'queue',
    });
    const threadId = await waitFor('harness thread started', () => (harnessTurnId ? harnessThreadId : undefined));

    const reqPromise = fake.request('item/commandExecution/requestApproval', {
      threadId,
      turnId: harnessTurnId,
      itemId: 'cmd-b2',
      command: 'echo ok',
      cwd: dir,
      reason: 'check',
    });
    void reqPromise.then(() => {
      fake.completeTurn(threadId, harnessTurnId, 'completed');
    });

    // Wait for Step 1 (0.25s), then answer BEFORE Step 2 (2.0s)
    await waitFor('step 1 delivered', () => readDeliveries(dir).filter((r) => r.kind === 'request' && r.status === 'sent').length === 1);
    const step2WindowEnd = Date.now() + 2100;
    const reqId = readDeliveries(dir)[0]!.request_id!;
    await c1.command({
      type: 'resolve',
      sessionKey,
      requestId: reqId,
      decision: { kind: 'allow_once' },
    });
    await waitFor('request answered and receipt closed', () => {
      const ws = readWaitStates(dir, sessionKey)[0];
      const rows = readDeliveries(dir).filter((r) => r.kind === 'request');
      return ws?.state === 'answered' && rows.length === 1 && rows[0]!.status === 'closed';
    });

    // SIGKILL and restart child 2
    c1.close();
    w1.child.kill('SIGKILL');
    await w1.exited;

    const w2 = await spawnWorker(workerPath, env);
    // Wait past Step 2's 2.0s mark and confirm ZERO additional channel sends!
    await new Promise((r) => setTimeout(r, Math.max(500, step2WindowEnd - Date.now())));
    const sends = readWorkerLog(logFile).filter((e) => e.kind === 'channel_send');
    expect(sends).toHaveLength(1);
    expect(readDeliveries(dir).filter((r) => r.kind === 'request')).toHaveLength(1);

    w2.child.kill('SIGTERM');
    await w2.exited;
  }, 30_000);

  it('Scenario B3: two-slot handover (Gateway.stop({ handover: true }) -> new Gateway.start()) preserves executed_steps_json so Step 1 is never re-sent and Step 2 fires once in the new slot #IR-2 #TS-2 #TS-7 #RQ-7 #FD-5', async () => {
    const dir = makeDir('aio-iorules-b3-');
    const sd = makeDir('aio-iorules-b3-sd-');
    const sock = join(sd, 's.sock');
    const sessionKey = 's:iorules-b3';

    const fake = new FakeAppServer();
    await fake.listen(sock);
    chmodSync(sock, 0o600);
    cleanups.push(() => fake.stopListening());

    let harnessThreadId = '';
    let harnessTurnId = '';
    fake.onTurnStart = (p, t) => {
      fake.echoUser(p.threadId, t, p.clientUserMessageId);
      harnessThreadId = p.threadId;
      harnessTurnId = t;
    };

    const CARD_CAPS: ChannelCaps = {
      ...defaultChannelCaps,
      edit: true,
      buttons: true,
      approvals: 'buttons',
      defaultTier: 'card',
    };

    const raw = {
      dataDir: dir,
      policy: { owners: ['chat-channel:alice', 'local:me'] },
      local: { principal: 'me' },
      cwd: dir,
      rules: [
        {
          id: 'handover-rule',
          label: 'chat-channel',
          on: ['request'],
          steps: [
            { after: '0s', target: { kind: 'inbox' }, standing: 'answer' },
            {
              after: '300ms',
              target: { kind: 'channel', channel: 'chat-channel', account: 'default', conversationId: 'dm-owner' },
              standing: 'answer',
            },
            {
              after: '2500ms',
              target: { kind: 'channel', channel: 'chat-channel', account: 'default', conversationId: 'dm-owner' },
              standing: 'answer',
            },
            { after: '12000ms', target: { kind: 'expire' } },
          ],
        },
      ],
      harnesses: {
        adopt: {
          use: 'codex',
          transport: { kind: 'unix', spawn: 'none', path: sock, stateDir: sd },
        },
      },
      defaultHarness: 'adopt',
    };

    const startSlot = async (sockName: string) => {
      const ch = new FakeChannel('chat-channel', CARD_CAPS);
      const cfg = {
        ...resolveConfig(raw, { env: {}, baseDir: dir, cwd: dir }),
        socketPath: join(dir, 'run', sockName),
      };
      const gw = await Gateway.start({
        config: cfg,
        policy: {
          owners: ['chat-channel:alice', 'local:me'],
          resolve: () => ({ kind: 'human', principals: ['chat-channel:alice', 'local:me'], routes: [] }),
        },
        channels: [{ adapter: ch }],
        logger: () => {},
      });
      return { gw, ch, socketPath: cfg.socketPath };
    };

    // Slot 1: open request and wait for Step 1 (0.3s) to fire once
    const slot1 = await startSlot('slot-a.sock');
    cleanups.push(() => slot1.gw.stop().then(() => undefined).catch(() => undefined));
    const c1 = await LocalClient.connect(slot1.socketPath);
    cleanups.push(() => c1.close());

    await c1.command({
      type: 'input',
      sessionKey,
      input: { content: [{ type: 'text', text: 'handover task' }] },
      mode: 'queue',
    });
    const threadId = await waitFor('harness thread started', () => (harnessTurnId ? harnessThreadId : undefined));
    const reqPromise = fake.request('item/commandExecution/requestApproval', {
      threadId,
      turnId: harnessTurnId,
      itemId: 'cmd-b3',
      command: 'echo handover',
      cwd: dir,
      reason: 'handover test',
    });
    void reqPromise.then(() => {
      fake.completeTurn(threadId, harnessTurnId, 'completed');
    });

    await waitFor('slot 1 delivered step 1', () => slot1.ch.sent.length === 1 && readDeliveries(dir).filter((r) => r.kind === 'request' && r.status === 'sent').length === 1);
    const reqId = readDeliveries(dir)[0]!.request_id!;
    expect(slot1.ch.sent[0]!.msg.text).not.toContain('Reminder');

    // Handover stop on Slot 1 BEFORE Step 2 (2.5s)
    c1.close();
    const stopRes = await slot1.gw.stop({ handover: true });
    expect(stopRes.clean).toBe(true);

    // Slot 2 starts on the same dataDir and adopts the running turn + pending request
    const slot2 = await startSlot('slot-b.sock');
    cleanups.push(() => slot2.gw.stop().then(() => undefined).catch(() => undefined));
    const c2 = await LocalClient.connect(slot2.socketPath);
    cleanups.push(() => c2.close());

    // Step 1 MUST NOT be re-sent in Slot 2; Step 2 (2.5s, stage: 'reminder') fires ONCE in Slot 2!
    await waitFor('slot 2 delivered step 2 once', () => slot2.ch.sent.length === 1 && readDeliveries(dir, reqId).length === 2);
    expect(slot2.ch.sent).toHaveLength(1);
    expect(slot2.ch.sent[0]!.msg.text).toContain('Reminder');

    const rows = readDeliveries(dir, reqId);
    expect(rows).toHaveLength(2);
    expect(rows[0]!.item_key).toMatch(/:step:handover-rule:1$/);
    expect(rows[1]!.item_key).toMatch(/:step:handover-rule:2$/);

    // Answer in Slot 2 and verify both Slot 1 and Slot 2 receipts close cleanly
    await c2.command({
      type: 'resolve',
      sessionKey,
      requestId: reqId,
      decision: { kind: 'allow_once' },
    });
    await waitFor('all receipts closed in slot 2', () => {
      const ds = readDeliveries(dir, reqId);
      return ds.length === 2 && ds.every((r) => r.status === 'closed');
    });
    const evs = slot2.gw.hub.log.read(sessionKey, 0) as SessionEvent[];
    expect(evs.some((e) => e.body.t === 'request.resolved' && e.body.requestId === reqId && e.body.decision?.kind === 'allow_once')).toBe(true);
    c2.close();
  }, 30_000);
});
