import { spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { BodyOf, SessionEvent } from '@agents-io/protocol';
import { CommandError, LocalClient } from '@agents-io/kernel';
import { FakeAppServer } from '../../../harness/codex/test/fake-app-server.js';

/*
 * Mandatory real child-process SIGKILL (kill -9) E2E test suite for Part A (Waiting Requests,
 * Reminders, Parking, High-Risk Floor, Declared Defaults):
 *
 * - Scenario A1 (#RQ-2 #RQ-6 #RQ-7 #RS-7 #FD-5): SIGKILL between Reminder 1 and Reminder 2 on an
 *   adoptable harness with `push: 'on_reminder'` (0 messages at t=0, 1 at Rem 1). Restart ->
 *   Reminder 1 is NOT re-sent, Reminder 2 fires once, expiry parks the turn (never denies), all
 *   open cards close cleanly, late answers (channel click / quoted DM / client resolve) return
 *   `request_expired` + `resumeHint`, and next user input resumes the session.
 * - Scenario A2 (#RQ-2 #RQ-7 #RS-7): SIGKILL mid-expiry (after `request.resolved (expired_parked)`
 *   commits, before `turn.completed`) on an adoptable harness. Restart -> harness re-offer calls
 *   `interrupt` and NEVER replays `{ kind: 'deny' }` via `replayableResolved`.
 * - Scenario A3 (#RQ-2 #RQ-6 #RQ-7 #RS-7 #FD-5): SIGKILL on a non-adopting harness restarting past
 *   `defaultAt` and `remindAfterMs[0]` for a question with a valid declared default. Restart ->
 *   request withdraws with `host_restarted` before `turn.completed` — never assumes default or
 *   sends a reminder for a dead harness.
 * - Scenario A4 (#RQ-1 #RQ-7 #RS-7 #FD-5): SIGKILL + reused `requestId = "1"` across turns. Turn 1
 *   expires & parks `requestId = "1"`; after SIGKILL Turn 2 reuses `"1"` and settles answered ->
 *   Turn 2 starts fresh at stage 0, and a duplicate click / resolve on Turn 2 returns
 *   `already_resolved` (never Turn 1's `request_expired`).
 */

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..', '..');
const loader = ['--experimental-transform-types', '--disable-warning=ExperimentalWarning', '--import', join(root, 'scripts', 'source-loader.mjs')];

const WORKER_SOURCE = `
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { ChannelCaps } from '@agents-io/protocol';
import { FakeChannel, FakeHarness, defaultChannelCaps } from '@agents-io/testkit';
import { Gateway, InstanceHarness, resolveConfig } from '@agents-io/daemon';

const dir = process.env.WORKER_DIR!;
const mode = process.env.WORKER_MODE ?? 'adopting'; // 'adopting' | 'plain_question'
const logFile = process.env.WORKER_LOG!;
const sockPath = process.env.WORKER_CODEX_SOCK ?? '';
const stateDir = process.env.WORKER_CODEX_STATE ?? '';
const cardPush = (process.env.WORKER_CARD_PUSH ?? 'on_reminder') as 'immediate' | 'on_reminder';
const textPush = (process.env.WORKER_TEXT_PUSH ?? 'on_reminder') as 'immediate' | 'on_reminder';
const remindAfterMs: number[] = JSON.parse(process.env.WORKER_REMIND_MS ?? '[600, 3500]');
const expireAfterMs = Number(process.env.WORKER_EXPIRE_MS ?? '5200');
const questionDefaultAfterMs = process.env.WORKER_DEFAULT_MS ? Number(process.env.WORKER_DEFAULT_MS) : undefined;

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

const TEXT_CAPS: ChannelCaps = {
  ...defaultChannelCaps,
  edit: false,
  buttons: false,
  approvals: 'none',
  defaultTier: 'final',
};

const cardBot = new FakeChannel('card-bot', CARD_CAPS);
const textBot = new FakeChannel('text-bot', TEXT_CAPS);

for (const ch of [cardBot, textBot]) {
  const origSend = ch.send.bind(ch);
  ch.send = async (route, msg, opts) => {
    const res = await origSend(route, msg, opts);
    record({
      kind: 'channel_send',
      channel: ch.id,
      providerMessageId: res.providerMessageId,
      conversationId: route.conversationId,
      text: msg.text,
      actions: msg.actions,
      sections: msg.sections,
    });
    return res;
  };
  ch.edit = async (route, messageId, msg) => {
    record({
      kind: 'channel_edit',
      channel: ch.id,
      messageId,
      conversationId: route.conversationId,
      text: msg.text,
      actions: msg.actions,
      sections: msg.sections,
    });
  };
}

const feed = {
  routes: [
    { id: 'r-card', when: ['request'], push: cardPush, to: { channel: 'card-bot', account: 'default', conversationId: 'dm-card' } },
    { id: 'r-text', when: ['request'], push: textPush, to: { channel: 'text-bot', account: 'default', conversationId: 'dm-text' } },
  ],
};

const policyRequests = {
  remindAfterMs,
  expireAfterMs,
  ...(questionDefaultAfterMs !== undefined ? { questionDefaultAfterMs } : {}),
};

let gw: Gateway;

if (mode === 'adopting') {
  const raw = {
    dataDir: dir,
    policy: {
      owners: ['card-bot:alice', 'text-bot:alice', 'local:me'],
      requests: policyRequests,
    },
    local: { principal: 'me' },
    cwd: dir,
    feed,
    harnesses: {
      cx: {
        use: 'codex',
        transport: { kind: 'unix', spawn: 'none', path: sockPath, stateDir },
      },
    },
    defaultHarness: 'cx',
  };
  const config = { ...resolveConfig(raw, { env: {}, baseDir: dir, cwd: dir }), socketPath: join(dir, 'run', 'aio.sock') };
  gw = await Gateway.start({
    config,
    policy: {
      owners: ['card-bot:alice', 'text-bot:alice', 'local:me'],
      resolve: () => ({ kind: 'human', principals: ['card-bot:alice', 'text-bot:alice', 'local:me'], routes: [] }),
    },
    channels: [{ adapter: cardBot }, { adapter: textBot }],
    logger: () => {},
  });
} else {
  const harness = new FakeHarness(async (t) => {
    const reqId = \`req_q_\${t.turnId}\`;
    t.emit({
      t: 'request.opened',
      requestId: reqId,
      kind: 'question',
      title: 'Choose deploy region',
      risk: {},
      allowedDecisions: ['answer', 'deny'],
      allowAlways: false,
      defaultDeny: false,
      questions: [
        {
          id: 'region',
          header: 'Region',
          text: 'Which region should we deploy to?',
          options: [
            { label: 'us-east', description: 'US East' },
            { label: 'eu-west', description: 'EU West' },
          ],
          defaultAnswer: 'us-east',
        },
      ],
    });
    const d = await t.waitDecision(reqId);
    t.emit({ t: 'text.snapshot', text: \`decided: \${d.kind}\`, final: true }, { audience: 'answer' });
  });
  const raw = {
    dataDir: dir,
    policy: {
      owners: ['card-bot:alice', 'text-bot:alice', 'local:me'],
      requests: policyRequests,
    },
    local: { principal: 'me' },
    cwd: dir,
    feed,
  };
  const config = { ...resolveConfig(raw, { env: {}, baseDir: dir, cwd: dir }), socketPath: join(dir, 'run', 'aio.sock') };
  gw = await Gateway.start({
    config,
    policy: {
      owners: ['card-bot:alice', 'text-bot:alice', 'local:me'],
      resolve: () => ({ kind: 'human', principals: ['card-bot:alice', 'text-bot:alice', 'local:me'], routes: [] }),
    },
    buildHarness: (i) => new InstanceHarness(i, harness),
    channels: [{ adapter: cardBot }, { adapter: textBot }],
    logger: () => {},
  });
}

const rl = createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let cmd: Record<string, unknown>;
  try {
    cmd = JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    return;
  }
  const cmdId = String(cmd.id ?? '');
  void (async () => {
    try {
      if (cmd.t === 'click') {
        const ch = cmd.channel === 'text-bot' ? textBot : cardBot;
        const res = await ch.inject({
          id: \`click_\${cmdId}\`,
          sender: { channelUserId: String(cmd.userId ?? 'alice'), evidence: 'platform_signed' },
          conversation: { kind: 'dm', id: String(cmd.conversationId ?? 'dm-card') },
          content: [{ type: 'event', name: 'action', data: { actionId: String(cmd.actionId), ...(cmd.actionData as Record<string, unknown> | undefined) } }],
        });
        record({ kind: 'cmd_result', id: cmdId, res });
      } else if (cmd.t === 'text') {
        const ch = cmd.channel === 'card-bot' ? cardBot : textBot;
        const res = await ch.inject({
          id: \`text_\${cmdId}\`,
          sender: { channelUserId: String(cmd.userId ?? 'alice'), evidence: 'platform_signed' },
          conversation: { kind: 'dm', id: String(cmd.conversationId ?? 'dm-text') },
          ...(typeof cmd.parentMessageId === 'string' ? { parentMessageId: cmd.parentMessageId } : {}),
          text: String(cmd.text ?? ''),
        });
        record({ kind: 'cmd_result', id: cmdId, res });
      }
    } catch (err) {
      record({ kind: 'cmd_result', id: cmdId, error: err instanceof Error ? err.message : String(err) });
    }
  })();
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
  sendCmd: (cmd: Record<string, unknown>) => Promise<Record<string, unknown>>;
}

interface DeliveryRow {
  id: string;
  item_key: string;
  kind: string;
  channel: string;
  request_id: string | null;
  status: string;
  closed_where: string | null;
  provider_message_id: string | null;
  meta_json: string | null;
}

interface WaitStateRow {
  session_key: string;
  turn_key: string;
  request_id: string;
  state: string;
  opened_at: number;
  waiting_since: number;
  risk_level: string;
  next_action: string | null;
  next_action_at: number | null;
  reminder_stage: number;
  default_at: number | null;
  expires_at: number | null;
  parked_resume_hint: string | null;
  settled_at: number | null;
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
  const p = join(dir, 'restart-waiting-worker.ts');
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

let cmdSeq = 0;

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
  const logFile = env.WORKER_LOG!;
  const p: WorkerProc = {
    child,
    out: () => out,
    exited,
    sendCmd: async (cmd) => {
      const id = `cmd_${++cmdSeq}`;
      child.stdin!.write(`${JSON.stringify({ ...cmd, id })}\n`);
      return waitFor(`cmd ${id}`, () => readWorkerLog(logFile).find((e) => e.kind === 'cmd_result' && e.id === id));
    },
  };
  procs.push(p);
  await waitFor(`worker READY (${out})`, () => {
    if (child.exitCode !== null || child.signalCode !== null) throw new Error(`worker exited early:\n${out}`);
    return out.includes('READY');
  });
  return p;
}

async function connectClient(socketPath: string): Promise<LocalClient> {
  const c = await LocalClient.connect(socketPath);
  cleanups.push(() => c.close());
  return c;
}

function readDbEvents(dataDir: string, sessionKey: string): SessionEvent[] {
  const dbPath = join(dataDir, 'log.sqlite');
  if (!existsSync(dbPath)) return [];
  const db = new DatabaseSync(dbPath, { open: true });
  try {
    const rows = db.prepare('SELECT json FROM events WHERE session_key = ? ORDER BY seq ASC').all(sessionKey) as { json: string }[];
    return rows.map((r) => JSON.parse(r.json) as SessionEvent);
  } finally {
    db.close();
  }
}

function readDeliveries(dataDir: string, requestId?: string): DeliveryRow[] {
  const dbPath = join(dataDir, 'log.sqlite');
  if (!existsSync(dbPath)) return [];
  const db = new DatabaseSync(dbPath, { open: true });
  try {
    const sql = requestId
      ? 'SELECT id, item_key, kind, channel, request_id, status, closed_where, provider_message_id, meta_json FROM feed_deliveries WHERE request_id = ? ORDER BY sent_at ASC'
      : 'SELECT id, item_key, kind, channel, request_id, status, closed_where, provider_message_id, meta_json FROM feed_deliveries ORDER BY sent_at ASC';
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
        `SELECT session_key, turn_key, request_id, state, opened_at, waiting_since, risk_level,
                next_action, next_action_at, reminder_stage, default_at, expires_at,
                parked_resume_hint, settled_at, settled_reason
         FROM request_wait_state
         WHERE session_key = ?
         ORDER BY opened_at ASC, turn_key ASC`,
      )
      .all(sessionKey) as unknown as WaitStateRow[];
  } finally {
    db.close();
  }
}

const of = <T extends SessionEvent['body']['t']>(evs: SessionEvent[], t: T): BodyOf<T>[] =>
  evs.map((e) => e.body).filter((b): b is BodyOf<T> => b.t === t);

/** Access FakeAppServer's pending request map & counter to emulate real Codex dropping interrupted requests / reusing request IDs. */
function fakeInternals(fake: FakeAppServer): {
  nextServerId: number;
  serverRequests: Map<number, { msg: { id?: number | string; params?: { turnId?: string } }; resolve: (m: unknown) => void }>;
} {
  return fake as unknown as {
    nextServerId: number;
    serverRequests: Map<number, { msg: { id?: number | string; params?: { turnId?: string } }; resolve: (m: unknown) => void }>;
  };
}

function clearFakePendingRequestsForTurn(fake: FakeAppServer, codexTurnId: string): void {
  const internals = fakeInternals(fake);
  for (const [id, entry] of [...internals.serverRequests.entries()]) {
    if (entry.msg.params?.turnId === codexTurnId) internals.serverRequests.delete(id);
  }
}

describe('real child-process SIGKILL restart recovery (Part A: Waiting Requests)', () => {
  it('Scenario A1: SIGKILL between Reminder 1 and Reminder 2 on adoptable harness (push: on_reminder) avoids resending Rem 1, fires Rem 2 once, parks on expiry, closes cards, refuses late answers with request_expired + resumeHint, and resumes on next input #RQ-2 #RQ-6 #RQ-7 #RS-7 #FD-5', async () => {
    const dir = makeDir('aio-sigkill-a1-');
    const sd = makeDir('aio-sigkill-a1-sd-');
    const sock = join(sd, 's.sock');
    const logFile = join(dir, 'worker.ndjson');
    const socketPath = join(dir, 'run', 'aio.sock');
    const workerPath = writeWorkerScript(dir);
    const sessionKey = 's:wait-a1';

    const fake = new FakeAppServer();
    await fake.listen(sock);
    chmodSync(sock, 0o600);
    cleanups.push(() => fake.stopListening());

    // Mirror real Codex: interrupting a turn drops its pending server requests before completing it.
    const defaultInterrupt = fake.handlers['turn/interrupt']!;
    fake.handlers['turn/interrupt'] = (p, f) => {
      clearFakePendingRequestsForTurn(fake, p.turnId);
      return defaultInterrupt(p, f);
    };

    let turnCount = 0;
    let codexTurn1 = '';
    let codexTurn2 = '';
    fake.onTurnStart = (p, t) => {
      turnCount++;
      fake.echoUser(p.threadId, t, p.clientUserMessageId);
      if (turnCount === 1) {
        codexTurn1 = t;
      } else {
        codexTurn2 = t;
        const msgItem = { type: 'agentMessage', id: `am-${t}`, text: 'Resumed cleanly after park' };
        fake.notify('item/started', { item: msgItem, threadId: p.threadId, turnId: t, startedAtMs: Date.now() });
        fake.notify('item/completed', { item: msgItem, threadId: p.threadId, turnId: t, completedAtMs: Date.now() });
        fake.completeTurn(p.threadId, t, 'completed');
      }
    };

    const workerEnv = {
      WORKER_DIR: dir,
      WORKER_MODE: 'adopting',
      WORKER_CODEX_SOCK: sock,
      WORKER_CODEX_STATE: sd,
      WORKER_LOG: logFile,
      WORKER_CARD_PUSH: 'on_reminder',
      WORKER_TEXT_PUSH: 'on_reminder',
      WORKER_REMIND_MS: JSON.stringify([500, 12_000]),
      WORKER_EXPIRE_MS: '16000',
    };

    // 1. Start Worker 1 and open a high-risk tool_approval with `push: 'on_reminder'`.
    const w1 = await spawnWorker(workerPath, workerEnv);
    const c1 = await connectClient(socketPath);
    await c1.input(sessionKey, 'deploy production');
    await waitFor('turn 1 started', () => codexTurn1 && of(readDbEvents(dir, sessionKey), 'turn.started').length === 1);

    void fake.request('item/commandExecution/requestApproval', {
      threadId: 'thr-1',
      turnId: codexTurn1,
      itemId: 'cmd-a1',
      command: 'rm -rf ./dist && ./deploy.sh',
      cwd: dir,
    });

    await waitFor('request opened on disk', () => of(readDbEvents(dir, sessionKey), 'request.opened').length === 1);
    const reqId = of(readDbEvents(dir, sessionKey), 'request.opened')[0]!.requestId;

    // Quiet at t=0: 0 messages sent at open (`push: 'on_reminder'`), visible in requests.list.
    expect(readDeliveries(dir, reqId)).toEqual([]);
    expect(readWorkerLog(logFile).filter((e) => e.kind === 'channel_send')).toEqual([]);
    const listAtOpen = await c1.requestsList({ sessionKey });
    expect(listAtOpen.requests).toHaveLength(1);
    expect(listAtOpen.requests[0]).toMatchObject({
      requestId: reqId,
      riskLevel: 'high',
      waitState: 'open',
      reminderStage: 0,
      nextAction: 'remind',
      nextReminderIndex: 1,
      answerable: true,
    });

    // 2. Wait for Reminder 1 (t=500ms): 1 message per channel (`:rem:1`), reminder_stage === 1.
    await waitFor(
      'Reminder 1 delivered on both channels',
      () =>
        readDeliveries(dir, reqId).filter((d) => d.item_key.endsWith(':rem:1') && d.status === 'sent').length === 2 &&
        readWaitStates(dir, sessionKey)[0]?.reminder_stage === 1,
    );
    expect(readWorkerLog(logFile).filter((e) => e.kind === 'channel_send' && e.channel === 'card-bot')).toHaveLength(1);
    expect(readWorkerLog(logFile).filter((e) => e.kind === 'channel_send' && e.channel === 'text-bot')).toHaveLength(1);

    // 3. SIGKILL Worker 1 strictly between Reminder 1 and Reminder 2.
    c1.close();
    process.kill(w1.child.pid!, 'SIGKILL');
    const exit1 = await w1.exited;
    expect(exit1.signal).toBe('SIGKILL');

    const logCountBeforeRestart = readWorkerLog(logFile).length;

    // 4. Restart Worker 2 on the exact same dataDir & Unix socket.
    const w2 = await spawnWorker(workerPath, workerEnv);
    const c2 = await connectClient(socketPath);
    await waitFor('turn adopted after SIGKILL', () => of(readDbEvents(dir, sessionKey), 'turn.adopted').length === 1);

    // Reminder 1 must NOT be re-sent; zero duplicate `request.opened`.
    expect(of(readDbEvents(dir, sessionKey), 'request.opened')).toHaveLength(1);
    expect(readDeliveries(dir, reqId).filter((d) => d.item_key.endsWith(':rem:1'))).toHaveLength(2);
    expect(readWorkerLog(logFile).slice(logCountBeforeRestart).filter((e) => e.kind === 'channel_send')).toEqual([]);

    // 5. Wait for Reminder 2 (t=12000ms) to fire once per channel.
    await waitFor(
      'Reminder 2 delivered once on both channels',
      () =>
        readDeliveries(dir, reqId).filter((d) => d.item_key.endsWith(':rem:2') && d.status === 'sent').length === 2 &&
        readWaitStates(dir, sessionKey)[0]?.reminder_stage === 2,
    );
    expect(readDeliveries(dir, reqId).filter((d) => d.item_key.endsWith(':rem:1'))).toHaveLength(2);
    expect(readDeliveries(dir, reqId).filter((d) => d.item_key.endsWith(':rem:2'))).toHaveLength(2);
    const rem2TextDelivery = readDeliveries(dir, reqId).find((d) => d.channel === 'text-bot' && d.item_key.endsWith(':rem:2'))!;
    expect(rem2TextDelivery.provider_message_id).toBeTruthy();

    // 6. Wait for expiry (t=16000ms) -> parks turn cleanly (NEVER denies), closes all open cards.
    await waitFor(
      'turn 1 parked and all deliveries closed',
      () =>
        of(readDbEvents(dir, sessionKey), 'turn.completed').length === 1 &&
        readDeliveries(dir, reqId).length === 4 &&
        readDeliveries(dir, reqId).every((d) => d.status === 'closed') &&
        readDeliveries(dir).some((d) => d.kind === 'notice' && d.item_key.includes('request_parked:') && d.status === 'sent'),
    );

    const evsAfterPark = readDbEvents(dir, sessionKey);
    const resolved = of(evsAfterPark, 'request.resolved');
    expect(resolved).toEqual([
      {
        t: 'request.resolved',
        requestId: reqId,
        decision: null,
        by: 'timeout',
        reason: 'expired_parked',
      },
    ]);
    // Harness was interrupted cleanly and NEVER received a fake deny response.
    expect(fake.sent('turn/interrupt')).toHaveLength(1);
    expect(fake.received.filter((m) => m.method === undefined && m.id !== undefined)).toEqual([]);

    const turn1Done = of(evsAfterPark, 'turn.completed')[0]!;
    expect(turn1Done.status).toBe('interrupted');
    expect(turn1Done.error?.code).toBe('request_expired_parked');
    expect(of(evsAfterPark, 'notice').some((n) => n.code === 'request_expired_parked')).toBe(true);

    const waitRow = readWaitStates(dir, sessionKey)[0]!;
    expect(waitRow.state).toBe('expired_parked');
    expect(waitRow.settled_reason).toBe('expired_parked');
    expect(waitRow.parked_resume_hint).toBeTruthy();
    const resumeHint = waitRow.parked_resume_hint!;

    // All 4 request deliveries (:rem:1 + :rem:2 on card-bot & text-bot) closed cleanly.
    const reqDeliveries = readDeliveries(dir, reqId);
    expect(reqDeliveries).toHaveLength(4);
    expect(reqDeliveries.every((d) => d.status === 'closed' && d.closed_where === 'expired_parked')).toBe(true);

    const cardEdits = readWorkerLog(logFile)
      .slice(logCountBeforeRestart)
      .filter((e) => e.kind === 'channel_edit' && e.channel === 'card-bot');
    // Both :rem:1 and :rem:2 cards edited closed with no buttons and expired-parked header.
    expect(cardEdits).toHaveLength(2);
    for (const edit of cardEdits) {
      expect(String(edit.text)).toContain('[Expired — turn parked]');
      expect(edit.actions ?? []).toEqual([]);
    }

    // requests.list({ includeParked: true }) lists 0 open requests and 1 parked request with resumeHint.
    const listParked = await c2.requestsList({ sessionKey, includeParked: true });
    expect(listParked.requests).toEqual([]);
    expect(listParked.parked).toEqual([
      expect.objectContaining({
        sessionKey,
        requestId: reqId,
        resumeHint,
      }),
    ]);

    // 7. Late answers across ALL 3 surfaces return `request_expired` + `resumeHint` and never start a turn.
    // (a) Channel button click
    const lateClick = await w2.sendCmd({
      t: 'click',
      channel: 'card-bot',
      actionId: `req:${reqId}:allow_once`,
      userId: 'alice',
      conversationId: 'dm-card',
    });
    expect(lateClick.error).toBeUndefined();
    expect(lateClick.res).toMatchObject({
      accepted: true,
      actionResult: { ok: false, reason: 'request_expired', message: resumeHint },
    });

    // (b) Quoted DM reply on buttonless channel
    const logBeforeDm = readWorkerLog(logFile).length;
    const lateDm = await w2.sendCmd({
      t: 'text',
      channel: 'text-bot',
      text: '1',
      parentMessageId: rem2TextDelivery.provider_message_id!,
      userId: 'alice',
      conversationId: 'dm-text',
    });
    expect(lateDm.error).toBeUndefined();
    expect(lateDm.res).toMatchObject({
      accepted: true,
      actionResult: { ok: false, reason: 'request_expired', message: resumeHint },
    });
    const dmHintReply = readWorkerLog(logFile)
      .slice(logBeforeDm)
      .find((e) => e.kind === 'channel_send' && e.channel === 'text-bot');
    expect(String(dmHintReply?.text)).toContain(resumeHint);

    // (c) Client resolve command
    let clientErr: unknown;
    try {
      await c2.command({ type: 'resolve', sessionKey, requestId: reqId, decision: { kind: 'allow_once' } });
    } catch (e) {
      clientErr = e;
    }
    expect(clientErr).toBeInstanceOf(CommandError);
    expect((clientErr as CommandError).code).toBe('request_expired');
    expect((clientErr as CommandError).message).toContain(resumeHint);

    // Late answers never double-settled or auto-started a turn.
    expect(of(readDbEvents(dir, sessionKey), 'request.resolved')).toHaveLength(1);
    expect(of(readDbEvents(dir, sessionKey), 'turn.started')).toHaveLength(1);

    // 8. Next user input resumes the session cleanly on the same Codex thread.
    await c2.input(sessionKey, 'please continue now');
    await waitFor('resumed turn 2 completed', () => codexTurn2 && of(readDbEvents(dir, sessionKey), 'turn.completed').length === 2);

    const finalEvs = readDbEvents(dir, sessionKey);
    expect(of(finalEvs, 'turn.completed')[1]!.status).toBe('completed');
    expect(of(finalEvs, 'text.snapshot').some((s) => s.text.includes('Resumed cleanly after park'))).toBe(true);
    expect(fake.sent('turn/start').map((m) => m.params?.threadId)).toEqual(['thr-1', 'thr-1']);
  }, 45_000);

  it('Scenario A2: SIGKILL mid-expiry (after request.resolved expired_parked commits, before turn.completed) on adoptable harness calls interrupt on re-offer and NEVER replays deny via replayableResolved #RQ-2 #RQ-7 #RS-7', async () => {
    const dir = makeDir('aio-sigkill-a2-');
    const sd = makeDir('aio-sigkill-a2-sd-');
    const sock = join(sd, 's.sock');
    const logFile = join(dir, 'worker.ndjson');
    const socketPath = join(dir, 'run', 'aio.sock');
    const workerPath = writeWorkerScript(dir);
    const sessionKey = 's:wait-a2';

    const fake = new FakeAppServer();
    await fake.listen(sock);
    chmodSync(sock, 0o600);
    cleanups.push(() => fake.stopListening());

    let codexTurn = '';
    fake.onTurnStart = (p, t) => {
      codexTurn = t;
      fake.echoUser(p.threadId, t, p.clientUserMessageId);
    };

    // Intercept the FIRST turn/interrupt (Worker 1): hold without emitting turn/completed so we
    // can deterministically SIGKILL after `request.resolved (expired_parked)` commits and before
    // `turn.completed` ever arrives. On Worker 2's re-offer interrupt, complete the turn normally.
    const defaultInterrupt = fake.handlers['turn/interrupt']!;
    let holdFirstInterrupt = true;
    let firstInterruptSeen = false;
    fake.handlers['turn/interrupt'] = (p, f) => {
      if (holdFirstInterrupt) {
        firstInterruptSeen = true;
        return {};
      }
      clearFakePendingRequestsForTurn(fake, p.turnId);
      return defaultInterrupt(p, f);
    };

    const workerEnv = {
      WORKER_DIR: dir,
      WORKER_MODE: 'adopting',
      WORKER_CODEX_SOCK: sock,
      WORKER_CODEX_STATE: sd,
      WORKER_LOG: logFile,
      WORKER_CARD_PUSH: 'immediate',
      WORKER_TEXT_PUSH: 'on_reminder',
      WORKER_REMIND_MS: JSON.stringify([]),
      WORKER_EXPIRE_MS: '1000',
    };

    // 1. Start Worker 1, open approval, and let expiry commit `request.resolved (expired_parked)`.
    const w1 = await spawnWorker(workerPath, workerEnv);
    const c1 = await connectClient(socketPath);
    await c1.input(sessionKey, 'run migration');
    await waitFor('turn started', () => codexTurn && of(readDbEvents(dir, sessionKey), 'turn.started').length === 1);

    void fake.request('item/commandExecution/requestApproval', {
      threadId: 'thr-1',
      turnId: codexTurn,
      itemId: 'cmd-a2',
      command: 'pnpm db:migrate',
      cwd: dir,
    });
    await waitFor('approval opened', () => of(readDbEvents(dir, sessionKey), 'request.opened').length === 1);
    const reqId = of(readDbEvents(dir, sessionKey), 'request.opened')[0]!.requestId;

    await waitFor(
      'request.resolved (expired_parked) committed and first interrupt held',
      () => firstInterruptSeen && of(readDbEvents(dir, sessionKey), 'request.resolved').length === 1,
    );

    // 2. SIGKILL Worker 1 mid-expiry: `request.resolved (expired_parked)` is on disk, `turn.completed` is NOT.
    c1.close();
    process.kill(w1.child.pid!, 'SIGKILL');
    const exit1 = await w1.exited;
    expect(exit1.signal).toBe('SIGKILL');

    const evsMidCrash = readDbEvents(dir, sessionKey);
    expect(of(evsMidCrash, 'request.resolved')).toEqual([
      { t: 'request.resolved', requestId: reqId, decision: null, by: 'timeout', reason: 'expired_parked' },
    ]);
    expect(of(evsMidCrash, 'turn.completed')).toEqual([]);
    expect(fake.received.filter((m) => m.method === undefined && m.id !== undefined)).toEqual([]);

    // 3. Release turn/interrupt for Worker 2 and restart on the same dataDir & Unix socket.
    // The pending serverRequest is still in FakeAppServer so `thread/resume` genuinely re-offers it.
    holdFirstInterrupt = false;
    const logCountBeforeRestart = readWorkerLog(logFile).length;
    await spawnWorker(workerPath, workerEnv);
    const c2 = await connectClient(socketPath);

    await waitFor('adopted turn interrupted cleanly on re-offer', () => of(readDbEvents(dir, sessionKey), 'turn.completed').length === 1);
    await new Promise((r) => setTimeout(r, 150));

    // Re-offer called `turn/interrupt` (now 2 total) and NEVER sent a `{ kind: 'deny' }` response!
    expect(fake.sent('turn/interrupt')).toHaveLength(2);
    expect(fake.received.filter((m) => m.method === undefined && m.id !== undefined)).toEqual([]);

    const finalEvs = readDbEvents(dir, sessionKey);
    expect(of(finalEvs, 'request.opened')).toHaveLength(1);
    expect(of(finalEvs, 'request.resolved')).toEqual([
      { t: 'request.resolved', requestId: reqId, decision: null, by: 'timeout', reason: 'expired_parked' },
    ]);
    expect(of(finalEvs, 'turn.completed')[0]).toMatchObject({
      status: 'interrupted',
      error: expect.objectContaining({ code: 'request_expired_parked' }),
    });

    // Zero re-opened request cards sent on card-bot after restart; late resolve still returns request_expired.
    expect(
      readWorkerLog(logFile)
        .slice(logCountBeforeRestart)
        .filter((e) => e.kind === 'channel_send' && e.channel === 'card-bot' && Array.isArray(e.actions) && e.actions.length > 0),
    ).toEqual([]);
    const list = await c2.requestsList({ sessionKey, includeParked: true });
    expect(list.requests).toEqual([]);
    expect(list.parked?.some((p) => p.requestId === reqId)).toBe(true);
    await expect(c2.command({ type: 'resolve', sessionKey, requestId: reqId, decision: { kind: 'allow_once' } })).rejects.toThrow(/request_expired/);
  }, 45_000);

  it('Scenario A3: SIGKILL on non-adopting harness restarting past defaultAt and remindAfterMs[0] withdraws with host_restarted before turn.completed and never assumes default or sends a reminder #RQ-2 #RQ-6 #RQ-7 #RS-7 #FD-5', async () => {
    const dir = makeDir('aio-sigkill-a3-');
    const logFile = join(dir, 'worker.ndjson');
    const socketPath = join(dir, 'run', 'aio.sock');
    const workerPath = writeWorkerScript(dir);
    const sessionKey = 's:wait-a3';

    const workerEnv = {
      WORKER_DIR: dir,
      WORKER_MODE: 'plain_question',
      WORKER_LOG: logFile,
      WORKER_CARD_PUSH: 'immediate',
      WORKER_TEXT_PUSH: 'on_reminder',
      WORKER_REMIND_MS: JSON.stringify([600]),
      WORKER_DEFAULT_MS: '1000',
      WORKER_EXPIRE_MS: '3000',
    };

    // 1. Start Worker 1 and open a non-high-risk question with valid declared defaultAnswer.
    const w1 = await spawnWorker(workerPath, workerEnv);
    const c1 = await connectClient(socketPath);
    await c1.input(sessionKey, 'start region deploy');
    await waitFor(
      'question opened with defaultAt scheduled and initial card sent',
      () =>
        of(readDbEvents(dir, sessionKey), 'request.opened').length === 1 &&
        readWaitStates(dir, sessionKey)[0]?.default_at !== null &&
        readDeliveries(dir).some((d) => d.channel === 'card-bot' && d.status === 'sent'),
    );

    const reqId = of(readDbEvents(dir, sessionKey), 'request.opened')[0]!.requestId;
    const turnId = of(readDbEvents(dir, sessionKey), 'turn.started')[0]!.turnId;
    const waitBeforeKill = readWaitStates(dir, sessionKey)[0]!;
    expect(waitBeforeKill.default_at).toBeTypeOf('number');
    expect(waitBeforeKill.reminder_stage).toBe(0);
    // Confirm we are killing strictly before remindAfterMs[0] and defaultAt.
    expect(readDeliveries(dir, reqId).some((d) => d.item_key.includes(':rem:'))).toBe(false);

    // 2. SIGKILL Worker 1, then sleep PAST both remindAfterMs[0] (600ms) and defaultAt (1000ms).
    c1.close();
    process.kill(w1.child.pid!, 'SIGKILL');
    const exit1 = await w1.exited;
    expect(exit1.signal).toBe('SIGKILL');
    const waitPastMs = Math.max(250, waitBeforeKill.default_at! - Date.now() + 250);
    await new Promise((r) => setTimeout(r, waitPastMs));
    expect(Date.now()).toBeGreaterThan(waitBeforeKill.default_at!);

    // 3. Restart Worker 2 past defaultAt and remindAfterMs[0].
    const logCountBeforeRestart = readWorkerLog(logFile).length;
    await spawnWorker(workerPath, workerEnv);
    const c2 = await connectClient(socketPath);

    await waitFor('non-adopting turn settled after SIGKILL', () => of(readDbEvents(dir, sessionKey), 'turn.completed').length === 1);
    await waitFor('initial card closed as withdrawn', () => readDeliveries(dir, reqId).every((d) => d.status === 'closed'));
    await new Promise((r) => setTimeout(r, 150));

    const evs = readDbEvents(dir, sessionKey);
    const idxRes = evs.findIndex((e) => e.body.t === 'request.resolved' && e.body.requestId === reqId);
    const idxDone = evs.findIndex((e) => e.body.t === 'turn.completed' && e.body.turnId === turnId);
    expect(idxRes).toBeGreaterThan(-1);
    expect(idxDone).toBeGreaterThan(idxRes);

    // Explicitly withdrawn with host_restarted — NEVER assumed default or timed out!
    expect(evs[idxRes]!.body).toEqual({
      t: 'request.resolved',
      requestId: reqId,
      decision: null,
      by: 'runtime_cancelled',
      reason: 'host_restarted',
    });
    expect(of(evs, 'notice').some((n) => n.code === 'request_default_assumed')).toBe(false);
    expect((await c2.requestsList({ sessionKey })).requests).toEqual([]);

    // Zero reminders sent and zero default_assumed owner notices delivered for the dead harness.
    const allDeliveries = readDeliveries(dir);
    expect(allDeliveries.filter((d) => d.item_key.includes(':rem:'))).toEqual([]);
    expect(allDeliveries.filter((d) => d.item_key.includes('default_assumed:'))).toEqual([]);
    const waitAfterRestart = readWaitStates(dir, sessionKey)[0]!;
    expect(waitAfterRestart.state).toBe('withdrawn');
    expect(waitAfterRestart.next_action).toBeNull();
    expect(waitAfterRestart.next_action_at).toBeNull();
    expect(waitAfterRestart.settled_reason).toBe('host_restarted');
    expect(waitAfterRestart.reminder_stage).toBe(0);

    const closedDeliveries = (await c2.deliveriesList({ sessionKey, requestId: reqId })).deliveries;
    expect(closedDeliveries.length).toBeGreaterThan(0);
    expect(closedDeliveries.every((d) => d.status === 'closed' && d.waitState === 'withdrawn' && d.nextAction === undefined)).toBe(true);

    const afterRestart = readWorkerLog(logFile).slice(logCountBeforeRestart);
    expect(afterRestart.filter((e) => e.kind === 'channel_send')).toEqual([]);
    const cardEdit = afterRestart.find((e) => e.kind === 'channel_edit' && e.channel === 'card-bot');
    expect(String(cardEdit?.text)).toContain('[Withdrawn]');
    expect(String(cardEdit?.text)).toContain('Withdrawn (host restarted)');
    expect(String(cardEdit?.text)).not.toMatch(/Assumed default|Reminder|Answered|Timed out/);
  }, 45_000);

  it('Scenario A4: SIGKILL + reused requestId="1" across turns starts Turn 2 fresh at stage 0 and duplicate click on Turn 2 returns already_resolved (never Turn 1 request_expired) #RQ-1 #RQ-7 #RS-7 #FD-5', async () => {
    const dir = makeDir('aio-sigkill-a4-');
    const sd = makeDir('aio-sigkill-a4-sd-');
    const sock = join(sd, 's.sock');
    const logFile = join(dir, 'worker.ndjson');
    const socketPath = join(dir, 'run', 'aio.sock');
    const workerPath = writeWorkerScript(dir);
    const sessionKey = 's:wait-a4';

    const fake = new FakeAppServer();
    await fake.listen(sock);
    chmodSync(sock, 0o600);
    cleanups.push(() => fake.stopListening());

    const defaultInterrupt = fake.handlers['turn/interrupt']!;
    fake.handlers['turn/interrupt'] = (p, f) => {
      clearFakePendingRequestsForTurn(fake, p.turnId);
      return defaultInterrupt(p, f);
    };

    const codexTurns: string[] = [];
    fake.onTurnStart = (p, t) => {
      codexTurns.push(t);
      fake.echoUser(p.threadId, t, p.clientUserMessageId);
    };

    const workerEnv = {
      WORKER_DIR: dir,
      WORKER_MODE: 'adopting',
      WORKER_CODEX_SOCK: sock,
      WORKER_CODEX_STATE: sd,
      WORKER_LOG: logFile,
      WORKER_CARD_PUSH: 'immediate',
      WORKER_TEXT_PUSH: 'on_reminder',
      WORKER_REMIND_MS: JSON.stringify([600]),
      WORKER_EXPIRE_MS: '1500',
    };

    // 1. Worker 1 — Turn 1 opens requestId = "1", fires Reminder 1, then expires & parks.
    const w1 = await spawnWorker(workerPath, workerEnv);
    const c1 = await connectClient(socketPath);
    await c1.input(sessionKey, 'turn 1 deploy');
    await waitFor('turn 1 started', () => codexTurns.length === 1 && of(readDbEvents(dir, sessionKey), 'turn.started').length === 1);
    const turn1Id = of(readDbEvents(dir, sessionKey), 'turn.started')[0]!.turnId;

    fakeInternals(fake).nextServerId = 1;
    void fake.request('item/commandExecution/requestApproval', {
      threadId: 'thr-1',
      turnId: codexTurns[0]!,
      itemId: 'cmd-turn1',
      command: 'echo turn1',
      cwd: dir,
    });

    await waitFor('turn 1 requestId="1" opened', () => of(readDbEvents(dir, sessionKey), 'request.opened').some((r) => r.requestId === '1'));
    await waitFor(
      'turn 1 Reminder 1 fired then expired & parked',
      () =>
        of(readDbEvents(dir, sessionKey), 'turn.completed').length === 1 &&
        readWaitStates(dir, sessionKey).some((w) => w.turn_key === turn1Id && w.request_id === '1' && w.state === 'expired_parked'),
    );

    const turn1Wait = readWaitStates(dir, sessionKey).find((w) => w.turn_key === turn1Id && w.request_id === '1')!;
    expect(turn1Wait.state).toBe('expired_parked');
    expect(turn1Wait.reminder_stage).toBe(1);

    // 2. SIGKILL Worker 1 after Turn 1 parked; restart Worker 2.
    c1.close();
    process.kill(w1.child.pid!, 'SIGKILL');
    const exit1 = await w1.exited;
    expect(exit1.signal).toBe('SIGKILL');

    const w2 = await spawnWorker(workerPath, workerEnv);
    const c2 = await connectClient(socketPath);

    // Confirm Turn 1's expiry survived SIGKILL before Turn 2 opens.
    await expect(c2.command({ type: 'resolve', sessionKey, requestId: '1', decision: { kind: 'allow_once' } })).rejects.toThrow(/request_expired/);

    // 3. Turn 2 reuses the exact same requestId = "1".
    await c2.input(sessionKey, 'turn 2 retry');
    await waitFor('turn 2 started', () => codexTurns.length === 2 && of(readDbEvents(dir, sessionKey), 'turn.started').length === 2);
    const turn2Id = of(readDbEvents(dir, sessionKey), 'turn.started')[1]!.turnId;
    expect(turn2Id).not.toBe(turn1Id);

    fakeInternals(fake).nextServerId = 1;
    const turn2Answer = fake.request('item/commandExecution/requestApproval', {
      threadId: 'thr-1',
      turnId: codexTurns[1]!,
      itemId: 'cmd-turn2',
      command: 'echo turn2',
      cwd: dir,
    });

    await waitFor('turn 2 requestId="1" opened on disk', () => of(readDbEvents(dir, sessionKey), 'request.opened').length === 2);

    // Turn 2 starts fresh at stage 0 (isolated from Turn 1's stage=1 / expired_parked state).
    const listTurn2 = await c2.requestsList({ sessionKey });
    expect(listTurn2.requests).toHaveLength(1);
    expect(listTurn2.requests[0]).toMatchObject({
      requestId: '1',
      turnId: turn2Id,
      waitState: 'open',
      reminderStage: 0,
      nextAction: 'remind',
      nextReminderIndex: 1,
      answerable: true,
    });
    const waitRowsDuringTurn2 = readWaitStates(dir, sessionKey);
    expect(waitRowsDuringTurn2).toHaveLength(2);
    expect(waitRowsDuringTurn2.find((w) => w.turn_key === turn1Id)?.state).toBe('expired_parked');
    expect(waitRowsDuringTurn2.find((w) => w.turn_key === turn2Id)).toMatchObject({
      request_id: '1',
      state: 'open',
      reminder_stage: 0,
    });

    // 4. Answer Turn 2's requestId = "1" via channel button click -> settles answered.
    const clickAllow = await w2.sendCmd({
      t: 'click',
      channel: 'card-bot',
      actionId: 'req:1:allow_once',
      userId: 'alice',
      conversationId: 'dm-card',
    });
    expect(clickAllow.error).toBeUndefined();
    expect(clickAllow.res).toMatchObject({ accepted: true, actionResult: { ok: true } });
    expect((await turn2Answer).result).toMatchObject({ decision: 'accept' });

    fake.completeTurn('thr-1', codexTurns[1]!, 'completed');
    await waitFor('turn 2 completed', () => of(readDbEvents(dir, sessionKey), 'turn.completed').length === 2);
    await waitFor('turn 2 deliveries closed', () => readDeliveries(dir, '1').every((d) => d.status === 'closed'));

    expect(readWaitStates(dir, sessionKey).find((w) => w.turn_key === turn2Id)?.state).toBe('answered');

    // 5. Duplicate click and client resolve on Turn 2 return `already_resolved` — NEVER Turn 1's `request_expired`!
    const dupClick = await w2.sendCmd({
      t: 'click',
      channel: 'card-bot',
      actionId: 'req:1:deny',
      userId: 'alice',
      conversationId: 'dm-card',
    });
    expect(dupClick.error).toBeUndefined();
    expect(dupClick.res).toMatchObject({
      accepted: true,
      actionResult: { ok: false, reason: 'already_resolved' },
    });

    let dupClientErr: unknown;
    try {
      await c2.command({ type: 'resolve', sessionKey, requestId: '1', decision: { kind: 'deny' } });
    } catch (e) {
      dupClientErr = e;
    }
    expect(dupClientErr).toBeInstanceOf(CommandError);
    expect((dupClientErr as CommandError).code).toBe('already_resolved');

    // Also verify after a second SIGKILL that Turn 2's answered state still shadows Turn 1's expired_parked.
    c2.close();
    process.kill(w2.child.pid!, 'SIGKILL');
    const exit2 = await w2.exited;
    expect(exit2.signal).toBe('SIGKILL');

    const w3 = await spawnWorker(workerPath, workerEnv);
    const c3 = await connectClient(socketPath);

    let afterKillErr: unknown;
    try {
      await c3.command({ type: 'resolve', sessionKey, requestId: '1', decision: { kind: 'deny' } });
    } catch (e) {
      afterKillErr = e;
    }
    expect(afterKillErr).toBeInstanceOf(CommandError);
    expect((afterKillErr as CommandError).code).toBe('already_resolved');

    const dupClickAfterKill = await w3.sendCmd({
      t: 'click',
      channel: 'card-bot',
      actionId: 'req:1:deny',
      userId: 'alice',
      conversationId: 'dm-card',
    });
    expect(dupClickAfterKill.error).toBeUndefined();
    expect((dupClickAfterKill.res as { actionResult?: { reason?: string } })?.actionResult?.reason).not.toBe('request_expired');
  }, 45_000);
});
