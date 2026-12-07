import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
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
 * Mandatory real child-process SIGKILL (kill -9) E2E test suite for Part B (Appointed Agent
 * Delegation — Scenario B5, docs/design/waiting-requests/README.md §7.6):
 *
 * - Scenario B5 (queued review input restored by RS-6): Start a real child daemon with an
 *   adoptable fake Codex harness, two real interactive sessions (`worker` and `delegate`), and an
 *   appointment routing `worker`'s low-risk `question` to `delegate`. While `delegate` is busy on
 *   an active turn, open the question on `worker`, wait until `worker` enters `pending_agent`
 *   (`review_token_hash` persisted in `request_wait_state`, `dispatch_id` recorded active) and
 *   `delegate` receives the queued review input (`input.admitted`, `disposition: 'queued'`). `SIGKILL` the daemon and
 *   restart on the same `dataDir`:
 *     1. `worker`'s adopted request deterministically passes up to `human` (`reason: 'host_restarted'`,
 *        `waitState: 'open'`, `passUp.reason === 'host_restarted'`, original `openedAt` preserved),
 *        `review_token_hash` is cleared, `dispatch_id` is marked `cancelled`, and the escalated
 *        human card is delivered with the pass-up note (`FD-5`).
 *     2. When `delegate`'s earlier turn finishes and `RS-6` restores & runs the queued review
 *        input carrying the old `reviewToken`, `delegate` calling `request.appointed.reply` with
 *        that old `reviewToken` cleanly receives `review_expired` (zero double-answers, zero hangs).
 *     3. The owner answers `worker`'s escalated request once and `worker` completes cleanly.
 *
 * - Scenario B5b (in-flight review turn across SIGKILL + reused requestId="1" on Turn 2):
 *   `SIGKILL` while `delegate`'s review turn is actively in-flight; after restart `worker` passes
 *   up to `human` (`host_restarted`), `delegate`'s adopted review turn gets `review_expired`,
 *   owner settles Turn 1 cleanly, and Turn 2 reusing `requestId = "1"` (`RQ-1`) starts a fresh
 *   `pending_agent` review with a new token that `delegate` answers cleanly while Turn 1's old
 *   token remains `review_expired`.
 */

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..', '..');
const loader = ['--experimental-transform-types', '--disable-warning=ExperimentalWarning', '--import', join(root, 'scripts', 'source-loader.mjs')];
const TEST_HOST_ID = 'h_abcdefgh23456723';

const WORKER_SOURCE = `
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import type { ChannelCaps } from '@agents-io/protocol';
import { FakeChannel, defaultChannelCaps } from '@agents-io/testkit';
import { Gateway, resolveConfig } from '@agents-io/daemon';

const dir = process.env.WORKER_DIR!;
const logFile = process.env.WORKER_LOG!;
const sockPath = process.env.WORKER_CODEX_SOCK!;
const stateDir = process.env.WORKER_CODEX_STATE!;
const hostId = process.env.WORKER_HOST_ID ?? 'h_abcdefgh23456723';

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

const cardBot = new FakeChannel('card-bot', CARD_CAPS);
const origSend = cardBot.send.bind(cardBot);
cardBot.send = async (route, msg, opts) => {
  const res = await origSend(route, msg, opts);
  record({
    kind: 'channel_send',
    channel: cardBot.id,
    providerMessageId: res.providerMessageId,
    conversationId: route.conversationId,
    text: msg.text,
    actions: msg.actions,
    sections: msg.sections,
  });
  return res;
};
cardBot.edit = async (route, messageId, msg) => {
  record({
    kind: 'channel_edit',
    channel: cardBot.id,
    messageId,
    conversationId: route.conversationId,
    text: msg.text,
    actions: msg.actions,
    sections: msg.sections,
  });
};

const raw = {
  dataDir: dir,
  policy: {
    owners: ['card-bot:alice', 'local:me'],
    requests: {
      remindAfterMs: [60_000],
      expireAfterMs: 120_000,
    },
  },
  local: { principal: 'me' },
  cwd: dir,
  feed: {
    routes: [
      { id: 'r-card', when: ['request'], push: 'immediate', to: { channel: 'card-bot', account: 'default', conversationId: 'dm-card' } },
    ],
  },
  harnesses: {
    cx: {
      use: 'codex',
      transport: { kind: 'unix', spawn: 'none', path: sockPath, stateDir },
    },
  },
  defaultHarness: 'cx',
};

const config = { ...resolveConfig(raw, { env: {}, baseDir: dir, cwd: dir }), socketPath: join(dir, 'run', 'aio.sock') };
const gw = await Gateway.start({
  config,
  policy: {
    owners: ['card-bot:alice', 'local:me'],
    resolve: () => ({ kind: 'human', principals: ['card-bot:alice', 'local:me'], routes: [] }),
  },
  channels: [{ adapter: cardBot }],
  logger: () => {},
});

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
      if (cmd.t === 'mint_session_token') {
        const minted = gw.sessionTokens.mint({
          hostId,
          sessionKey: String(cmd.sessionKey),
          agent: typeof cmd.agent === 'string' ? cmd.agent : 'default',
          machineId: null,
          bid: null,
        });
        record({ kind: 'cmd_result', id: cmdId, token: minted.token });
      } else if (cmd.t === 'click') {
        const res = await cardBot.inject({
          id: \`click_\${cmdId}\`,
          sender: { channelUserId: String(cmd.userId ?? 'alice'), evidence: 'platform_signed' },
          conversation: { kind: 'dm', id: String(cmd.conversationId ?? 'dm-card') },
          content: [{ type: 'event', name: 'action', data: { actionId: String(cmd.actionId), ...(cmd.actionData as Record<string, unknown> | undefined) } }],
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
  agent_session_key: string | null;
  appointment_id: string | null;
  appointed_by: string | null;
  agent_deadline_at: number | null;
  review_token_hash: string | null;
  review_input_id: string | null;
  dispatch_id: string | null;
  pass_up_note: string | null;
  pass_up_reason: string | null;
  settled_at: number | null;
  settled_reason: string | null;
}

interface DispatchRow {
  id: string;
  kind: string;
  by_session: string | null;
  target_session: string;
  state: string;
  outcome_json: string | null;
  ended_at: number | null;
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
  const p = join(dir, 'restart-appointed-worker.ts');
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
    env: { ...process.env, AIO_CONFIG: '', AIO_SOCKET: '', AIO_SESSION_TOKEN: '', ...env },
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
  const c = await LocalClient.connect(socketPath, { token: undefined });
  cleanups.push(() => c.close());
  return c;
}

async function connectSessionClient(socketPath: string, token: string): Promise<LocalClient> {
  const c = await LocalClient.connect(socketPath, { token });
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
                next_action, next_action_at, reminder_stage,
                agent_session_key, appointment_id, appointed_by, agent_deadline_at,
                review_token_hash, review_input_id, dispatch_id,
                pass_up_note, pass_up_reason, settled_at, settled_reason
         FROM request_wait_state
         WHERE session_key = ?
         ORDER BY opened_at ASC, turn_key ASC`,
      )
      .all(sessionKey) as unknown as WaitStateRow[];
  } finally {
    db.close();
  }
}

function readDispatch(dataDir: string, dispatchId: string): DispatchRow | undefined {
  const dbPath = join(dataDir, 'log.sqlite');
  if (!existsSync(dbPath)) return undefined;
  const db = new DatabaseSync(dbPath, { open: true });
  try {
    return db
      .prepare('SELECT id, kind, by_session, target_session, state, outcome_json, ended_at FROM dispatches WHERE id = ?')
      .get(dispatchId) as DispatchRow | undefined;
  } finally {
    db.close();
  }
}

const of = <T extends SessionEvent['body']['t']>(evs: SessionEvent[], t: T): BodyOf<T>[] =>
  evs.map((e) => e.body).filter((b): b is BodyOf<T> => b.t === t);

function sha256Hex(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function extractPromptText(params: { input?: Array<{ text?: string }> }): string {
  return (params.input ?? []).map((i) => i.text ?? '').join('\n');
}

function extractReviewToken(text: string): string | undefined {
  const m = text.match(/\brv_[0-9a-f]{48}\b/);
  return m?.[0];
}

function fakeInternals(fake: FakeAppServer): {
  nextServerId: number;
  serverRequests: Map<number, { msg: { id?: number | string; params?: { turnId?: string } }; resolve: (m: unknown) => void }>;
} {
  return fake as unknown as {
    nextServerId: number;
    serverRequests: Map<number, { msg: { id?: number | string; params?: { turnId?: string } }; resolve: (m: unknown) => void }>;
  };
}

describe('real child-process SIGKILL restart recovery (Part B: Appointed Agent Delegation)', () => {
  it('Scenario B5: SIGKILL mid-delegation passes adopted worker question up to human (host_restarted), clears review_token_hash, cancels dispatch, rejects RS-6 restored delegate reply with review_expired, and lets owner answer once cleanly #RQ-8 #RS-7 #RQ-1 #FD-5', async () => {
    const dir = makeDir('aio-sigkill-b5-');
    const sd = makeDir('aio-sigkill-b5-sd-');
    const sock = join(sd, 's.sock');
    const logFile = join(dir, 'worker.ndjson');
    const socketPath = join(dir, 'run', 'aio.sock');
    const workerPath = writeWorkerScript(dir);
    const workerKey = 's:worker-b5';
    const delegateKey = 's:delegate-b5';

    const fake = new FakeAppServer();
    await fake.listen(sock);
    chmodSync(sock, 0o600);
    cleanups.push(() => fake.stopListening());

    let workerThreadId = '';
    let workerCodexTurn1 = '';
    let delegateThreadId = '';
    let delegateCodexTurn1 = '';
    let delegateCodexTurn2 = '';
    let restoredDelegatePrompt = '';

    fake.onTurnStart = (p, t) => {
      const text = extractPromptText(p);
      fake.echoUser(p.threadId, t, p.clientUserMessageId);
      if (text.includes('prepare staging deployment')) {
        workerThreadId = p.threadId;
        workerCodexTurn1 = t;
      } else if (text.includes('hold delegate busy')) {
        delegateThreadId = p.threadId;
        delegateCodexTurn1 = t;
      } else if (text.includes('Appointed Agent Review')) {
        delegateCodexTurn2 = t;
        restoredDelegatePrompt = text;
      }
    };

    const workerEnv = {
      WORKER_DIR: dir,
      WORKER_CODEX_SOCK: sock,
      WORKER_CODEX_STATE: sd,
      WORKER_LOG: logFile,
      WORKER_HOST_ID: TEST_HOST_ID,
    };

    // 1. Start Worker 1 and bring up both real interactive sessions (`worker` and `delegate`).
    const w1 = await spawnWorker(workerPath, workerEnv);
    const c1 = await connectClient(socketPath);

    await c1.input(workerKey, 'prepare staging deployment');
    await waitFor('worker turn 1 started', () => workerCodexTurn1 && of(readDbEvents(dir, workerKey), 'turn.started').length === 1);

    // Keep `delegate` busy on its own active turn so the appointed review input queues durably (RS-6).
    await c1.input(delegateKey, 'hold delegate busy before review');
    await waitFor('delegate turn 1 started', () => delegateCodexTurn1 && of(readDbEvents(dir, delegateKey), 'turn.started').length === 1);
    expect(delegateThreadId).not.toBe(workerThreadId);

    // Mint a real local session token for `delegate` (persisted in SQLite `session_tokens` across SIGKILL).
    const minted = await w1.sendCmd({ t: 'mint_session_token', sessionKey: delegateKey });
    expect(minted.error).toBeUndefined();
    const delegateToken = String(minted.token ?? '');
    expect(delegateToken.startsWith(`aios_${TEST_HOST_ID}_`)).toBe(true);

    // 2. Register an appointment routing `worker`'s low-risk questions to `delegate`.
    const apt = await c1.appointmentsAdd({
      id: 'apt-b5-question',
      delegate: { sessionKey: delegateKey },
      scope: {
        sessions: [workerKey],
        kinds: ['question'],
        maxRisk: 'low',
      },
      timeoutMs: 30_000,
    });
    expect(apt.id).toBe('apt-b5-question');

    // 3. Open a low-risk question on `worker`.
    const questionResponsePromise = fake.request('item/tool/requestUserInput', {
      threadId: workerThreadId,
      turnId: workerCodexTurn1,
      itemId: 'q-b5-env',
      isBlocking: true,
      questions: [
        {
          id: 'env',
          header: 'Environment',
          question: 'Which environment should we deploy to?',
          isOther: false,
          isSecret: false,
          options: [
            { label: 'staging', description: 'Staging cluster' },
            { label: 'canary', description: 'Canary cluster' },
          ],
        },
      ],
    });

    // Wait until `worker` enters `pending_agent` (`review_token_hash` + `dispatch_id` persisted)
    // and `delegate` durably receives the queued review input (`input.admitted` with `disposition: 'queued'`).
    const waitBeforeKill = await waitFor('worker pending_agent with persisted review_token_hash & dispatch_id', () => {
      const row = readWaitStates(dir, workerKey)[0];
      if (!row) return undefined;
      if (row.state !== 'pending_agent' || !row.review_token_hash || !row.dispatch_id || !row.review_input_id) return undefined;
      return row;
    });
    const reqId = waitBeforeKill.request_id;
    const reviewInputId = waitBeforeKill.review_input_id!;
    const dispatchId = waitBeforeKill.dispatch_id!;

    const reviewInputEvent = await waitFor('delegate received queued review input', () =>
      of(readDbEvents(dir, delegateKey), 'input.admitted').find((r) => r.inputId === reviewInputId),
    );
    expect(reviewInputEvent.disposition).toBe('queued');
    const reviewInputText = (reviewInputEvent.input?.content ?? [])
      .filter((c): c is { type: 'text'; text: string } => c.type === 'text')
      .map((c) => c.text)
      .join('\n');
    const oldReviewToken = extractReviewToken(reviewInputText);
    expect(oldReviewToken).toBeTruthy();

    // Verify raw reviewToken is NEVER stored in `request_wait_state` or `worker`'s events — only SHA-256 hash.
    expect(waitBeforeKill.review_token_hash).toBe(sha256Hex(oldReviewToken!));
    expect(waitBeforeKill.review_token_hash).not.toBe(oldReviewToken);
    expect(JSON.stringify(readDbEvents(dir, workerKey))).not.toContain(oldReviewToken!);

    // Verify `dispatch_id` is recorded active and `worker` is `pending_agent` with 0 human cards pushed.
    const dispatchBeforeKill = readDispatch(dir, dispatchId);
    expect(dispatchBeforeKill).toMatchObject({
      id: dispatchId,
      kind: 'request',
      by_session: workerKey,
      target_session: delegateKey,
      state: 'active',
    });
    const listBeforeKill = await c1.requestsList({ sessionKey: workerKey });
    expect(listBeforeKill.requests).toHaveLength(1);
    expect(listBeforeKill.requests[0]).toMatchObject({
      requestId: reqId,
      resolverKind: 'agent',
      waitState: 'pending_agent',
      appointed: expect.objectContaining({
        sessionKey: delegateKey,
        appointmentId: 'apt-b5-question',
      }),
    });
    expect(readDeliveries(dir, reqId)).toEqual([]);
    expect(of(readDbEvents(dir, delegateKey), 'turn.started')).toHaveLength(1);

    // 4. SIGKILL Worker 1 mid-delegation!
    c1.close();
    process.kill(w1.child.pid!, 'SIGKILL');
    const exit1 = await w1.exited;
    expect(exit1.signal).toBe('SIGKILL');

    // 5. Restart Worker 2 on the exact same `dataDir` & Unix socket.
    const logCountBeforeRestart = readWorkerLog(logFile).length;
    await spawnWorker(workerPath, workerEnv);
    const c2 = await connectClient(socketPath);

    // Wait for `worker`'s adopted request to pass up deterministically to `human` (`host_restarted`)
    // and deliver the escalated human card on `card-bot`.
    await waitFor(
      'worker adopted request passed up to human (host_restarted) and card delivered',
      () =>
        of(readDbEvents(dir, workerKey), 'turn.adopted').length === 1 &&
        readWaitStates(dir, workerKey)[0]?.state === 'open' &&
        readWaitStates(dir, workerKey)[0]?.pass_up_reason === 'host_restarted' &&
        readDeliveries(dir, reqId).some((d) => d.channel === 'card-bot' && d.status === 'sent'),
    );

    // Assert durable DB state: `state === 'open'`, `pass_up_reason === 'host_restarted'`,
    // `review_token_hash === null`, `opened_at` preserved, and `dispatch_id` marked `cancelled`.
    const waitAfterRestart = readWaitStates(dir, workerKey)[0]!;
    expect(waitAfterRestart).toMatchObject({
      session_key: workerKey,
      request_id: reqId,
      state: 'open',
      opened_at: waitBeforeKill.opened_at,
      pass_up_reason: 'host_restarted',
      review_token_hash: null,
      agent_deadline_at: null,
      dispatch_id: dispatchId,
    });
    expect(waitAfterRestart.pass_up_note).toContain('Host restarted');
    expect(waitAfterRestart.waiting_since).toBeGreaterThanOrEqual(waitBeforeKill.opened_at);

    const dispatchAfterRestart = readDispatch(dir, dispatchId);
    expect(dispatchAfterRestart).toMatchObject({
      id: dispatchId,
      state: 'cancelled',
    });
    expect(dispatchAfterRestart?.ended_at).toBeTypeOf('number');
    expect(JSON.parse(dispatchAfterRestart?.outcome_json ?? '{}')).toMatchObject({
      status: 'interrupted',
      error: 'host_restarted',
    });

    // Assert `requests.list` shows escalated human request with `waitState: 'open'` & `passUp.reason === 'host_restarted'`.
    const listAfterRestart = await c2.requestsList({ sessionKey: workerKey });
    expect(listAfterRestart.requests).toHaveLength(1);
    expect(listAfterRestart.requests[0]).toMatchObject({
      requestId: reqId,
      resolverKind: 'human',
      waitState: 'open',
      answerable: true,
      passUp: expect.objectContaining({
        by: delegateKey,
        reason: 'host_restarted',
      }),
    });
    expect(listAfterRestart.requests[0]!.appointed).toBeUndefined();

    // Assert `worker`'s log recorded the escalation notice and human `request.opened` (zero resolutions yet).
    const workerEvsAfterRestart = readDbEvents(dir, workerKey);
    expect(of(workerEvsAfterRestart, 'notice').some((n) => n.code === 'request_appointed_escalated')).toBe(true);
    const openedBodies = of(workerEvsAfterRestart, 'request.opened').filter((r) => r.requestId === reqId);
    expect(openedBodies.at(-1)?.resolver?.kind).toBe('human');
    expect(of(workerEvsAfterRestart, 'request.resolved')).toEqual([]);

    // Assert `card-bot` pushed the escalated request card with pass-up context (`FD-5`).
    const escalatedCardSend = readWorkerLog(logFile)
      .slice(logCountBeforeRestart)
      .find((e) => e.kind === 'channel_send' && e.channel === 'card-bot');
    expect(escalatedCardSend).toBeDefined();
    expect(String(escalatedCardSend?.text)).toContain('host_restarted');

    // 6. Complete `delegate`'s adopted Turn 1 so `RS-6` runs the restored queued review input!
    await waitFor('delegate turn 1 adopted after SIGKILL', () => of(readDbEvents(dir, delegateKey), 'turn.adopted').length === 1);
    fake.completeTurn(delegateThreadId, delegateCodexTurn1, 'completed');

    await waitFor(
      'RS-6 restored queued review input started on delegate',
      () =>
        delegateCodexTurn2 &&
        of(readDbEvents(dir, delegateKey), 'turn.started').some((ts) => ts.inputIds.includes(reviewInputId)),
    );
    expect(extractReviewToken(restoredDelegatePrompt)).toBe(oldReviewToken);

    // 7. `delegate` (using its session-token connection) attempts `request.appointed.reply` with the old `reviewToken`.
    // Both `answer` and `pass_up` must cleanly fail with `review_expired` (zero double-answers, zero hangs).
    const delegateClient = await connectSessionClient(socketPath, delegateToken);

    let lateAnswerErr: unknown;
    try {
      await delegateClient.requestAppointedReply({
        reviewToken: oldReviewToken!,
        action: 'answer',
        decision: { kind: 'answer', answers: { env: 'canary' } },
        note: 'Attempted late answer after restart',
      });
    } catch (e) {
      lateAnswerErr = e;
    }
    expect(lateAnswerErr).toBeInstanceOf(CommandError);
    expect((lateAnswerErr as CommandError).code).toBe('review_expired');

    let latePassUpErr: unknown;
    try {
      await delegateClient.requestAppointedReply({
        reviewToken: oldReviewToken!,
        action: 'pass_up',
        note: 'Attempted late pass_up after restart',
      });
    } catch (e) {
      latePassUpErr = e;
    }
    expect(latePassUpErr).toBeInstanceOf(CommandError);
    expect((latePassUpErr as CommandError).code).toBe('review_expired');

    // Complete `delegate`'s restored review turn cleanly — zero hangs, zero effect on `worker`.
    fake.completeTurn(delegateThreadId, delegateCodexTurn2, 'completed');
    await waitFor('delegate restored turn 2 completed', () => of(readDbEvents(dir, delegateKey), 'turn.completed').length === 2);
    expect(of(readDbEvents(dir, delegateKey), 'turn.completed')[1]!.status).toBe('completed');

    // Zero answers were forwarded to `FakeAppServer`; `worker`'s request is still open for the owner.
    expect(fake.received.filter((m) => m.method === undefined && m.id !== undefined)).toEqual([]);
    expect(of(readDbEvents(dir, workerKey), 'request.resolved')).toEqual([]);
    expect((await c2.requestsList({ sessionKey: workerKey })).requests).toHaveLength(1);

    // 8. Owner answers `worker`'s escalated request once -> `worker` completes cleanly.
    await c2.command({
      type: 'resolve',
      sessionKey: workerKey,
      requestId: reqId,
      decision: { kind: 'answer', answers: { env: 'staging' } },
    });

    const codexAnswer = await questionResponsePromise;
    expect(codexAnswer.result).toEqual({ answers: { env: { answers: ['staging'] } } });
    expect(fake.received.filter((m) => m.method === undefined && m.id !== undefined)).toHaveLength(1);

    const msgItem = { type: 'agentMessage', id: 'am-worker-b5', text: 'Deployed cleanly to staging' };
    fake.notify('item/started', { item: msgItem, threadId: workerThreadId, turnId: workerCodexTurn1, startedAtMs: Date.now() });
    fake.notify('item/completed', { item: msgItem, threadId: workerThreadId, turnId: workerCodexTurn1, completedAtMs: Date.now() });
    fake.completeTurn(workerThreadId, workerCodexTurn1, 'completed');

    await waitFor(
      'worker turn completed and escalated card closed',
      () =>
        of(readDbEvents(dir, workerKey), 'turn.completed').length === 1 &&
        readDeliveries(dir, reqId).length === 1 &&
        readDeliveries(dir, reqId).every((d) => d.status === 'closed'),
    );

    const finalWorkerEvs = readDbEvents(dir, workerKey);
    expect(of(finalWorkerEvs, 'turn.completed')[0]!.status).toBe('completed');
    expect(of(finalWorkerEvs, 'text.snapshot').some((s) => s.text.includes('Deployed cleanly to staging'))).toBe(true);
    expect(of(finalWorkerEvs, 'request.resolved')).toEqual([
      expect.objectContaining({
        t: 'request.resolved',
        requestId: reqId,
        decision: { kind: 'answer', answers: { env: 'staging' } },
        by: expect.objectContaining({ kind: 'human' }),
      }),
    ]);

    const finalWait = readWaitStates(dir, workerKey)[0]!;
    expect(finalWait.state).toBe('answered');
    expect(finalWait.review_token_hash).toBeNull();
    expect((await c2.requestsAppointedList({ sessionKey: workerKey })).decisions).toEqual([]);

    const cardEdits = readWorkerLog(logFile)
      .slice(logCountBeforeRestart)
      .filter((e) => e.kind === 'channel_edit' && e.channel === 'card-bot');
    expect(cardEdits).toHaveLength(1);
    expect(cardEdits[0]!.actions ?? []).toEqual([]);

    // Duplicate owner resolve cleanly fails with `already_resolved` (RQ-1).
    let dupErr: unknown;
    try {
      await c2.command({
        type: 'resolve',
        sessionKey: workerKey,
        requestId: reqId,
        decision: { kind: 'answer', answers: { env: 'canary' } },
      });
    } catch (e) {
      dupErr = e;
    }
    expect(dupErr).toBeInstanceOf(CommandError);
    expect((dupErr as CommandError).code).toBe('already_resolved');
  }, 45_000);

  it('Scenario B5b: SIGKILL mid in-flight delegate review turn escalates Turn 1 to human (host_restarted), rejects old token with review_expired, and isolates reused requestId="1" on Turn 2 for fresh appointed delegation #RQ-8 #RS-7 #RQ-1 #FD-5', async () => {
    const dir = makeDir('aio-sigkill-b5b-');
    const sd = makeDir('aio-sigkill-b5b-sd-');
    const sock = join(sd, 's.sock');
    const logFile = join(dir, 'worker.ndjson');
    const socketPath = join(dir, 'run', 'aio.sock');
    const workerPath = writeWorkerScript(dir);
    const workerKey = 's:worker-b5b';
    const delegateKey = 's:delegate-b5b';

    const fake = new FakeAppServer();
    await fake.listen(sock);
    chmodSync(sock, 0o600);
    cleanups.push(() => fake.stopListening());

    let workerThreadId = '';
    const workerCodexTurns: string[] = [];
    let delegateThreadId = '';
    const delegateReviewTurns: Array<{ turnId: string; token: string }> = [];

    fake.onTurnStart = (p, t) => {
      const text = extractPromptText(p);
      fake.echoUser(p.threadId, t, p.clientUserMessageId);
      if (text.includes('warm up delegate')) {
        delegateThreadId = p.threadId;
        fake.completeTurn(p.threadId, t, 'completed');
      } else if (text.includes('worker release turn')) {
        workerThreadId = p.threadId;
        workerCodexTurns.push(t);
      } else if (text.includes('Appointed Agent Review')) {
        delegateReviewTurns.push({ turnId: t, token: extractReviewToken(text) ?? '' });
      }
    };

    const workerEnv = {
      WORKER_DIR: dir,
      WORKER_CODEX_SOCK: sock,
      WORKER_CODEX_STATE: sd,
      WORKER_LOG: logFile,
      WORKER_HOST_ID: TEST_HOST_ID,
    };

    // 1. Start Worker 1, warm up `delegate` so it is idle, and start `worker` Turn 1.
    const w1 = await spawnWorker(workerPath, workerEnv);
    const c1 = await connectClient(socketPath);

    await c1.input(delegateKey, 'warm up delegate session');
    await waitFor('delegate warm-up turn completed', () => delegateThreadId && of(readDbEvents(dir, delegateKey), 'turn.completed').length === 1);

    const minted = await w1.sendCmd({ t: 'mint_session_token', sessionKey: delegateKey });
    expect(minted.error).toBeUndefined();
    const delegateToken = String(minted.token ?? '');

    await c1.appointmentsAdd({
      id: 'apt-b5b-question',
      delegate: { sessionKey: delegateKey },
      scope: {
        sessions: [workerKey],
        kinds: ['question'],
        maxRisk: 'low',
      },
      timeoutMs: 30_000,
    });

    await c1.input(workerKey, 'worker release turn 1');
    await waitFor('worker turn 1 started', () => workerCodexTurns.length === 1 && of(readDbEvents(dir, workerKey), 'turn.started').length === 1);
    const turn1Id = of(readDbEvents(dir, workerKey), 'turn.started')[0]!.turnId;

    // 2. Open `requestId = "1"` on Turn 1; idle `delegate` immediately starts an in-flight review turn.
    fakeInternals(fake).nextServerId = 1;
    const turn1AnswerPromise = fake.request('item/tool/requestUserInput', {
      threadId: workerThreadId,
      turnId: workerCodexTurns[0]!,
      itemId: 'q-b5b-turn1',
      isBlocking: true,
      questions: [
        {
          id: 'env',
          header: 'Environment',
          question: 'Pick target cluster for turn 1',
          isOther: false,
          isSecret: false,
          options: [
            { label: 'staging', description: 'Staging' },
            { label: 'canary', description: 'Canary' },
          ],
        },
      ],
    });

    await waitFor(
      'delegate review turn 1 in flight and worker pending_agent persisted',
      () =>
        delegateReviewTurns.length === 1 &&
        readWaitStates(dir, workerKey)[0]?.state === 'pending_agent' &&
        readWaitStates(dir, workerKey)[0]?.review_token_hash !== null &&
        readWaitStates(dir, workerKey)[0]?.dispatch_id !== null,
    );

    const turn1Review = delegateReviewTurns[0]!;
    expect(turn1Review.token).toMatch(/^rv_[0-9a-f]{48}$/);
    const turn1WaitBeforeKill = readWaitStates(dir, workerKey)[0]!;
    expect(turn1WaitBeforeKill.request_id).toBe('1');
    expect(turn1WaitBeforeKill.review_token_hash).toBe(sha256Hex(turn1Review.token));
    const turn1DispatchId = turn1WaitBeforeKill.dispatch_id!;

    // 3. SIGKILL Worker 1 while `delegate`'s review turn is actively running!
    c1.close();
    process.kill(w1.child.pid!, 'SIGKILL');
    const exit1 = await w1.exited;
    expect(exit1.signal).toBe('SIGKILL');

    // 4. Restart Worker 2 on the same `dataDir` & Unix socket.
    await spawnWorker(workerPath, workerEnv);
    const c2 = await connectClient(socketPath);

    await waitFor(
      'turn 1 passed up to human (host_restarted) after SIGKILL',
      () =>
        of(readDbEvents(dir, workerKey), 'turn.adopted').length === 1 &&
        readWaitStates(dir, workerKey)[0]?.state === 'open' &&
        readWaitStates(dir, workerKey)[0]?.pass_up_reason === 'host_restarted',
    );
    expect(readWaitStates(dir, workerKey)[0]!.review_token_hash).toBeNull();
    expect(readDispatch(dir, turn1DispatchId)?.state).toBe('cancelled');

    // `delegate`'s adopted in-flight review turn receives `review_expired` for Turn 1's old token.
    const delegateClient = await connectSessionClient(socketPath, delegateToken);
    let errTurn1Token: unknown;
    try {
      await delegateClient.requestAppointedReply({
        reviewToken: turn1Review.token,
        action: 'answer',
        decision: { kind: 'answer', answers: { env: 'canary' } },
      });
    } catch (e) {
      errTurn1Token = e;
    }
    expect(errTurn1Token).toBeInstanceOf(CommandError);
    expect((errTurn1Token as CommandError).code).toBe('review_expired');

    fake.completeTurn(delegateThreadId, turn1Review.turnId, 'completed');
    await waitFor('delegate adopted review turn finished', () => of(readDbEvents(dir, delegateKey), 'turn.completed').length === 2);

    // Owner answers Turn 1's escalated `requestId = "1"` and completes Turn 1 cleanly.
    await c2.command({
      type: 'resolve',
      sessionKey: workerKey,
      requestId: '1',
      decision: { kind: 'answer', answers: { env: 'staging' } },
    });
    expect((await turn1AnswerPromise).result).toEqual({ answers: { env: { answers: ['staging'] } } });
    fake.completeTurn(workerThreadId, workerCodexTurns[0]!, 'completed');
    await waitFor('worker turn 1 completed', () => of(readDbEvents(dir, workerKey), 'turn.completed').length === 1);

    // 5. Turn 2 reuses the exact same `requestId = "1"` (`RQ-1`) -> fresh `pending_agent` review!
    await c2.input(workerKey, 'worker release turn 2');
    await waitFor('worker turn 2 started', () => workerCodexTurns.length === 2 && of(readDbEvents(dir, workerKey), 'turn.started').length === 2);
    const turn2Id = of(readDbEvents(dir, workerKey), 'turn.started')[1]!.turnId;
    expect(turn2Id).not.toBe(turn1Id);

    fakeInternals(fake).nextServerId = 1;
    const turn2AnswerPromise = fake.request('item/tool/requestUserInput', {
      threadId: workerThreadId,
      turnId: workerCodexTurns[1]!,
      itemId: 'q-b5b-turn2',
      isBlocking: true,
      questions: [
        {
          id: 'env',
          header: 'Environment',
          question: 'Pick target cluster for turn 2',
          isOther: false,
          isSecret: false,
          options: [
            { label: 'staging', description: 'Staging' },
            { label: 'canary', description: 'Canary' },
          ],
        },
      ],
    });

    await waitFor(
      'turn 2 reused requestId="1" dispatched fresh review to delegate',
      () =>
        delegateReviewTurns.length === 2 &&
        readWaitStates(dir, workerKey).some((w) => w.turn_key === turn2Id && w.request_id === '1' && w.state === 'pending_agent' && w.review_token_hash !== null),
    );

    const turn2Review = delegateReviewTurns[1]!;
    expect(turn2Review.token).toMatch(/^rv_[0-9a-f]{48}$/);
    expect(turn2Review.token).not.toBe(turn1Review.token);
    const turn2Wait = readWaitStates(dir, workerKey).find((w) => w.turn_key === turn2Id)!;
    expect(turn2Wait.dispatch_id).not.toBe(turn1DispatchId);

    // Turn 1's old reviewToken STILL fails with `review_expired` while Turn 2 is active.
    let staleAgainErr: unknown;
    try {
      await delegateClient.requestAppointedReply({
        reviewToken: turn1Review.token,
        action: 'answer',
        decision: { kind: 'answer', answers: { env: 'staging' } },
      });
    } catch (e) {
      staleAgainErr = e;
    }
    expect(staleAgainErr).toBeInstanceOf(CommandError);
    expect((staleAgainErr as CommandError).code).toBe('review_expired');

    // Turn 2's fresh reviewToken cleanly answers Turn 2 as the appointed agent!
    const reply2 = await delegateClient.requestAppointedReply({
      reviewToken: turn2Review.token,
      action: 'answer',
      decision: { kind: 'answer', answers: { env: 'canary' } },
      note: 'Canary selected for turn 2 rollout.',
    });
    expect(reply2).toMatchObject({
      ok: true,
      action: 'answer',
      sessionKey: workerKey,
      requestId: '1',
      settled: true,
    });
    expect((await turn2AnswerPromise).result).toEqual({ answers: { env: { answers: ['canary'] } } });

    fake.completeTurn(delegateThreadId, turn2Review.turnId, 'completed');
    fake.completeTurn(workerThreadId, workerCodexTurns[1]!, 'completed');
    await waitFor(
      'worker turn 2 and delegate turn 3 completed',
      () => of(readDbEvents(dir, workerKey), 'turn.completed').length === 2 && of(readDbEvents(dir, delegateKey), 'turn.completed').length === 3,
    );

    // Verify strict Turn 1 vs Turn 2 isolation (`RQ-1`) and appointed audit trail (`RQ-8`).
    const allWaits = readWaitStates(dir, workerKey);
    expect(allWaits).toHaveLength(2);
    expect(allWaits.find((w) => w.turn_key === turn1Id)).toMatchObject({
      request_id: '1',
      state: 'answered',
      pass_up_reason: 'host_restarted',
      review_token_hash: null,
    });
    expect(allWaits.find((w) => w.turn_key === turn2Id)).toMatchObject({
      request_id: '1',
      state: 'answered',
      pass_up_reason: null,
      review_token_hash: null,
    });

    const appointedDecisions = await c2.requestsAppointedList({ sessionKey: workerKey });
    expect(appointedDecisions.decisions).toHaveLength(1);
    expect(appointedDecisions.decisions[0]).toMatchObject({
      sessionKey: workerKey,
      turnId: turn2Id,
      requestId: '1',
      appointmentId: 'apt-b5b-question',
      delegateSessionKey: delegateKey,
      decision: { kind: 'answer', answers: { env: 'canary' } },
      note: 'Canary selected for turn 2 rollout.',
    });
  }, 45_000);
});
