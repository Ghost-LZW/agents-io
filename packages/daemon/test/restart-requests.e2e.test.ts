import { spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { BodyOf, SessionEvent } from '@agents-io/protocol';
import { LocalClient } from '@agents-io/kernel';
import { SqliteSessionLog } from '@agents-io/session';
import { FakeAppServer } from '../../../harness/codex/test/fake-app-server.js';

/*
 * Real child-process SIGKILL (kill -9) e2e tests for Part B (Open Requests):
 * 1. Adoptable harness (Unix socket): open tool_approval + question, deliver channel cards
 *    (feed_deliveries status='sent'), SIGKILL, restart -> requests stay in requests.list with
 *    answerable=true, cards stay sent, zero duplicate request.opened, answering via channel button
 *    and DM plain-text reply settles once (RQ-1), closes cards (FD-5), and second clicks return
 *    already_resolved.
 * 2. Adoptable harness crash-after-request.resolved-before-socket-write: re-offer forwards the
 *    logged decision once without re-opening to humans.
 * 3. Non-adopting harness (including restarting PAST request expiry): open tool_approval, deliver
 *    channel card, SIGKILL, wait past expiresAt, restart -> request.resolved { decision: null,
 *    by: 'runtime_cancelled', reason: 'host_restarted' } written BEFORE turn.completed (NEVER
 *    Denied/timeout), requests.list empty, channel cards close with [Withdrawn] + reason.
 * 4. Idle request on non-adopting harness: open request while idle, deliver channel card, SIGKILL,
 *    restart -> withdrawn with reason 'host_restarted', cards close with [Withdrawn] + reason.
 */

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..', '..');
const worker = join(here, 'fixtures', 'restart-requests-worker.ts');
const loader = ['--experimental-transform-types', '--disable-warning=ExperimentalWarning', '--import', join(root, 'scripts', 'source-loader.mjs')];

interface WorkerProc {
  child: ChildProcess;
  out: () => string;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  sendCmd: (cmd: Record<string, unknown>) => Promise<Record<string, unknown>>;
}

const dirs: string[] = [];
const procs: WorkerProc[] = [];
const cleanups: (() => Promise<void> | void)[] = [];

function makeDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  chmodSync(d, 0o700);
  dirs.push(d);
  return d;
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

async function spawnWorker(env: Record<string, string>): Promise<WorkerProc> {
  let out = '';
  const child = spawn(process.execPath, [...loader, worker], {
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

function readDeliveries(dataDir: string, requestId?: string): Array<{ id: string; channel: string; request_id: string | null; status: string; closed_where: string | null }> {
  const dbPath = join(dataDir, 'log.sqlite');
  if (!existsSync(dbPath)) return [];
  const db = new DatabaseSync(dbPath, { open: true });
  try {
    const sql = requestId
      ? 'SELECT id, channel, request_id, status, closed_where FROM feed_deliveries WHERE request_id = ? ORDER BY sent_at ASC'
      : 'SELECT id, channel, request_id, status, closed_where FROM feed_deliveries ORDER BY sent_at ASC';
    return (requestId ? db.prepare(sql).all(requestId) : db.prepare(sql).all()) as Array<{
      id: string;
      channel: string;
      request_id: string | null;
      status: string;
      closed_where: string | null;
    }>;
  } finally {
    db.close();
  }
}

const of = <T extends SessionEvent['body']['t']>(evs: SessionEvent[], t: T): BodyOf<T>[] =>
  evs.map((e) => e.body).filter((b): b is BodyOf<T> => b.t === t);

describe('real child-process SIGKILL restart recovery (Part B: Open Requests)', () => {
  it('adoptable harness: SIGKILL with open tool_approval and question keeps cards open and answerable once on restart across button click, DM reply, and client resolve #RS-7 #RQ-1 #FD-5', async () => {
    const dir = makeDir('aio-sigkill-b-ad-');
    const sd = makeDir('aio-sigkill-b-sd-');
    const sock = join(sd, 's.sock');
    const logFile = join(dir, 'worker.ndjson');
    const socketPath = join(dir, 'run', 'aio.sock');
    const sessionKey = 's:adopt-req';

    const fake = new FakeAppServer();
    await fake.listen(sock);
    chmodSync(sock, 0o600);
    cleanups.push(() => fake.stopListening());

    let codexTurn = '';
    fake.onTurnStart = (p, t) => {
      codexTurn = t;
      fake.echoUser(p.threadId, t, p.clientUserMessageId);
    };

    // 1. Start Worker 1 and open both tool_approval and question requests.
    const w1 = await spawnWorker({
      WORKER_DIR: dir,
      WORKER_MODE: 'adopting',
      WORKER_CODEX_SOCK: sock,
      WORKER_CODEX_STATE: sd,
      WORKER_LOG: logFile,
    });
    const c1 = await connectClient(socketPath);
    await c1.input(sessionKey, 'deploy release');
    await waitFor('codex turn started', () => codexTurn && of(readDbEvents(dir, sessionKey), 'turn.started').length === 1);

    const approvalAnswer = fake.request('item/commandExecution/requestApproval', {
      threadId: 'thr-1',
      turnId: codexTurn,
      itemId: 'cmd-1',
      command: 'echo deploy',
      cwd: dir,
    });
    const questionAnswer = fake.request('item/tool/requestUserInput', {
      threadId: 'thr-1',
      turnId: codexTurn,
      itemId: 'ask-1',
      questions: [
        {
          id: 'env',
          header: 'Target',
          question: 'Which environment?',
          options: [
            { label: 'staging', description: 'Staging cluster' },
            { label: 'prod', description: 'Production cluster' },
          ],
        },
      ],
    });

    await waitFor('both requests opened on disk', () => of(readDbEvents(dir, sessionKey), 'request.opened').length === 2);
    const opened = of(readDbEvents(dir, sessionKey), 'request.opened');
    const approvalId = opened.find((r) => r.kind === 'tool_approval')!.requestId;
    const questionId = opened.find((r) => r.kind === 'question')!.requestId;

    // Wait for feed_deliveries cards to be 'sent' on both channels for both requests.
    await waitFor(
      'feed deliveries sent before SIGKILL',
      () =>
        readDeliveries(dir, approvalId).filter((d) => d.status === 'sent').length === 2 &&
        readDeliveries(dir, questionId).filter((d) => d.status === 'sent').length === 2,
    );

    // 2. SIGKILL Worker 1 while both requests are open.
    c1.close();
    process.kill(w1.child.pid!, 'SIGKILL');
    const exit1 = await w1.exited;
    expect(exit1.signal).toBe('SIGKILL');

    const logCountBeforeRestart = readWorkerLog(logFile).length;

    // 3. Restart Worker 2 on the exact same dataDir & Unix socket.
    const w2 = await spawnWorker({
      WORKER_DIR: dir,
      WORKER_MODE: 'adopting',
      WORKER_CODEX_SOCK: sock,
      WORKER_CODEX_STATE: sd,
      WORKER_LOG: logFile,
    });
    const c2 = await connectClient(socketPath);

    await waitFor('turn adopted after SIGKILL', () => of(readDbEvents(dir, sessionKey), 'turn.adopted').length === 1);
    await new Promise((r) => setTimeout(r, 150));

    // Both requests are in requests.list with answerable: true, zero duplicate request.opened, cards stayed 'sent'.
    const list = await c2.requestsList({ sessionKey });
    expect(list.requests.map((r) => ({ id: r.requestId, kind: r.kind, answerable: r.answerable }))).toEqual([
      { id: approvalId, kind: 'tool_approval', answerable: true },
      { id: questionId, kind: 'question', answerable: true },
    ]);
    expect(of(readDbEvents(dir, sessionKey), 'request.opened')).toHaveLength(2);
    expect(readDeliveries(dir, approvalId).every((d) => d.status === 'sent')).toBe(true);
    expect(readDeliveries(dir, questionId).every((d) => d.status === 'sent')).toBe(true);
    expect(readWorkerLog(logFile).slice(logCountBeforeRestart).filter((e) => e.kind === 'channel_edit')).toEqual([]);

    // 4. Answer tool_approval via channel button click (req:<id>:allow_once) -> settles once & edits card closed.
    const click1 = await w2.sendCmd({ t: 'click', channel: 'card-bot', actionId: `req:${approvalId}:allow_once`, userId: 'alice', conversationId: 'dm-card' });
    expect(click1.error).toBeUndefined();
    expect(click1.res).toMatchObject({ accepted: true });
    expect((await approvalAnswer).result).toMatchObject({ decision: 'accept' });

    await waitFor('approval feed deliveries closed', () => readDeliveries(dir, approvalId).every((d) => d.status === 'closed'));
    expect(of(readDbEvents(dir, sessionKey), 'request.resolved').filter((r) => r.requestId === approvalId)).toEqual([
      expect.objectContaining({
        requestId: approvalId,
        decision: { kind: 'allow_once' },
        by: expect.objectContaining({ kind: 'human', id: 'card-bot:alice', where: 'card-bot' }),
      }),
    ]);
    const approvalEdits = readWorkerLog(logFile)
      .slice(logCountBeforeRestart)
      .filter((e) => e.kind === 'channel_edit' && e.channel === 'card-bot');
    expect(approvalEdits.length).toBeGreaterThanOrEqual(1);
    expect(String(approvalEdits[0]!.text)).toContain('Allowed once');

    // Second click AND client resolve both do not double-settle; client resolve returns already_resolved (RQ-1).
    const click2 = await w2.sendCmd({ t: 'click', channel: 'card-bot', actionId: `req:${approvalId}:deny`, userId: 'alice', conversationId: 'dm-card' });
    expect(click2.res).toMatchObject({ accepted: true });
    await expect(c2.command({ type: 'resolve', sessionKey, requestId: approvalId, decision: { kind: 'deny' } })).rejects.toThrow(/already_resolved/);
    expect(of(readDbEvents(dir, sessionKey), 'request.resolved').filter((r) => r.requestId === approvalId)).toHaveLength(1);

    // 5. Answer remaining question via DM plain-text numbered reply ('1' -> staging) -> settles once & closes cards.
    const textReply = await w2.sendCmd({ t: 'text', channel: 'text-bot', text: '1', userId: 'alice', conversationId: 'dm-text' });
    expect(textReply.res).toMatchObject({ accepted: true });
    expect((await questionAnswer).result).toEqual({ answers: { env: { answers: ['staging'] } } });
    await waitFor('question feed deliveries closed', () => readDeliveries(dir, questionId).every((d) => d.status === 'closed'));
    expect(of(readDbEvents(dir, sessionKey), 'request.resolved').filter((r) => r.requestId === questionId)).toEqual([
      expect.objectContaining({
        requestId: questionId,
        decision: { kind: 'answer', answers: { env: 'staging' } },
        by: expect.objectContaining({ kind: 'human', id: 'text-bot:alice', where: 'text-bot' }),
      }),
    ]);
    await expect(c2.command({ type: 'resolve', sessionKey, requestId: questionId, decision: { kind: 'deny' } })).rejects.toThrow(/already_resolved/);

    // Complete adopted turn cleanly.
    fake.completeTurn('thr-1', codexTurn, 'completed');
    await waitFor('adopted turn completed', () => of(readDbEvents(dir, sessionKey), 'turn.completed').length === 1);
    expect(of(readDbEvents(dir, sessionKey), 'request.resolved')).toHaveLength(2);
    expect((await c2.requestsList({ sessionKey })).requests).toEqual([]);
  }, 45_000);

  it('adoptable harness crash-after-request.resolved-before-socket-write forwards logged decision once on re-offer without re-opening #RS-7 #RQ-1', async () => {
    const dir = makeDir('aio-sigkill-b-fw-');
    const sd = makeDir('aio-sigkill-b-fsd-');
    const sock = join(sd, 's.sock');
    const logFile = join(dir, 'worker.ndjson');
    const socketPath = join(dir, 'run', 'aio.sock');
    const sessionKey = 's:crash-after-log';

    const fake = new FakeAppServer();
    await fake.listen(sock);
    chmodSync(sock, 0o600);
    cleanups.push(() => fake.stopListening());

    let codexTurn = '';
    fake.onTurnStart = (p, t) => {
      codexTurn = t;
      fake.echoUser(p.threadId, t, p.clientUserMessageId);
    };

    const w1 = await spawnWorker({
      WORKER_DIR: dir,
      WORKER_MODE: 'adopting',
      WORKER_CODEX_SOCK: sock,
      WORKER_CODEX_STATE: sd,
      WORKER_LOG: logFile,
    });
    const c1 = await connectClient(socketPath);
    await c1.input(sessionKey, 'need approval');
    await waitFor('codex turn started', () => codexTurn && of(readDbEvents(dir, sessionKey), 'turn.started').length === 1);

    const approvalAnswer = fake.request('item/commandExecution/requestApproval', {
      threadId: 'thr-1',
      turnId: codexTurn,
      itemId: 'cmd-fw',
      command: 'echo forward',
      cwd: dir,
    });
    await waitFor('approval opened on disk', () => of(readDbEvents(dir, sessionKey), 'request.opened').length === 1);
    const reqId = of(readDbEvents(dir, sessionKey), 'request.opened')[0]!.requestId;
    const turnId = of(readDbEvents(dir, sessionKey), 'turn.started')[0]!.turnId;

    // SIGKILL before socket response is written.
    c1.close();
    process.kill(w1.child.pid!, 'SIGKILL');
    await w1.exited;

    // Simulate crash right after committing request.resolved to SQLite and BEFORE writing respond to Unix socket.
    const log = new SqliteSessionLog({ path: join(dir, 'log.sqlite') });
    log.append(sessionKey, {
      ts: Date.now(),
      turnId,
      level: 'primary',
      audience: 'approval',
      durability: 'durable',
      body: { t: 'request.resolved', requestId: reqId, decision: { kind: 'allow_once' }, by: { kind: 'human', id: 'local:me' } },
    });
    log.close();

    const logCountBefore = readWorkerLog(logFile).length;
    await spawnWorker({
      WORKER_DIR: dir,
      WORKER_MODE: 'adopting',
      WORKER_CODEX_SOCK: sock,
      WORKER_CODEX_STATE: sd,
      WORKER_LOG: logFile,
    });
    const c2 = await connectClient(socketPath);

    // Server receives forwarded decision once; zero duplicate request.opened; zero new channel cards; requests.list empty.
    expect((await approvalAnswer).result).toMatchObject({ decision: 'accept' });
    await new Promise((r) => setTimeout(r, 150));
    expect(of(readDbEvents(dir, sessionKey), 'request.opened')).toHaveLength(1);
    expect(of(readDbEvents(dir, sessionKey), 'request.resolved')).toHaveLength(1);
    expect((await c2.requestsList({ sessionKey })).requests).toEqual([]);
    expect(readWorkerLog(logFile).slice(logCountBefore).filter((e) => e.kind === 'channel_send' && e.channel === 'card-bot')).toEqual([]);
    await expect(c2.command({ type: 'resolve', sessionKey, requestId: reqId, decision: { kind: 'deny' } })).rejects.toThrow(/already_resolved/);
  }, 45_000);

  it('non-adopting harness: SIGKILL with open approval and restarting PAST expiresAt withdraws with host_restarted before turn.completed (never timeout) and closes cards [Withdrawn] #RS-7 #RQ-2 #FD-5', async () => {
    const dir = makeDir('aio-sigkill-b-na-');
    const logFile = join(dir, 'worker.ndjson');
    const socketPath = join(dir, 'run', 'aio.sock');
    const sessionKey = 's:non-adopting';

    // Open tool_approval with short expiresAt (250ms).
    const w1 = await spawnWorker({
      WORKER_DIR: dir,
      WORKER_MODE: 'plain',
      WORKER_EXPIRES_IN_MS: '250',
      WORKER_LOG: logFile,
    });
    const c1 = await connectClient(socketPath);
    await c1.input(sessionKey, 'run cmd');
    await waitFor('approval opened on disk', () => of(readDbEvents(dir, sessionKey), 'request.opened').length === 1);
    const reqId = of(readDbEvents(dir, sessionKey), 'request.opened')[0]!.requestId;
    const turnId = of(readDbEvents(dir, sessionKey), 'turn.started')[0]!.turnId;
    await waitFor('feed cards delivered before SIGKILL', () => readDeliveries(dir, reqId).filter((d) => d.status === 'sent').length === 2);

    // SIGKILL immediately, then wait PAST expiresAt (350ms > 250ms) before restarting!
    c1.close();
    process.kill(w1.child.pid!, 'SIGKILL');
    const exit1 = await w1.exited;
    expect(exit1.signal).toBe('SIGKILL');
    await new Promise((r) => setTimeout(r, 350));

    const logCountBefore = readWorkerLog(logFile).length;
    await spawnWorker({
      WORKER_DIR: dir,
      WORKER_MODE: 'plain',
      WORKER_LOG: logFile,
    });
    const c2 = await connectClient(socketPath);

    await waitFor('turn settled after SIGKILL', () => of(readDbEvents(dir, sessionKey), 'turn.completed').length === 1);
    await waitFor('feed deliveries closed as withdrawn', () => readDeliveries(dir, reqId).every((d) => d.status === 'closed'));

    const evs = readDbEvents(dir, sessionKey);
    const idxRes = evs.findIndex((e) => e.body.t === 'request.resolved' && e.body.requestId === reqId);
    const idxDone = evs.findIndex((e) => e.body.t === 'turn.completed' && e.body.turnId === turnId);
    expect(idxRes).toBeGreaterThan(-1);
    expect(idxDone).toBeGreaterThan(idxRes);
    // Explicitly withdrawn with host_restarted — NEVER Denied (timeout)!
    expect(evs[idxRes]!.body).toEqual({
      t: 'request.resolved',
      requestId: reqId,
      decision: null,
      by: 'runtime_cancelled',
      reason: 'host_restarted',
    });
    expect((await c2.requestsList({ sessionKey })).requests).toEqual([]);

    // Channel card & follow-up close with [Withdrawn] + reason, never Answered/Denied/Resolved.
    const afterRestart = readWorkerLog(logFile).slice(logCountBefore);
    const cardEdit = afterRestart.find((e) => e.kind === 'channel_edit' && e.channel === 'card-bot');
    const textFollowUp = afterRestart.find((e) => e.kind === 'channel_send' && e.channel === 'text-bot');
    expect(String(cardEdit?.text)).toContain('[Withdrawn]');
    expect(String(cardEdit?.text)).toContain('Withdrawn (host restarted)');
    expect(String(cardEdit?.text)).not.toMatch(/Resolved|Answered|Denied|Timed out/);
    expect(String(textFollowUp?.text)).toContain('Withdrawn:');
    expect(String(textFollowUp?.text)).toContain('Withdrawn (host restarted)');
    expect(String(textFollowUp?.text)).not.toMatch(/Resolved|Answered|Denied|Timed out/);
  }, 45_000);

  it('idle request on non-adopting harness: SIGKILL while idle withdraws with host_restarted and closes channel cards [Withdrawn] #RS-7 #RQ-2 #FD-5', async () => {
    const dir = makeDir('aio-sigkill-b-idle-');
    const logFile = join(dir, 'worker.ndjson');
    const socketPath = join(dir, 'run', 'aio.sock');
    const sessionKey = 's:idle-req';

    const w1 = await spawnWorker({
      WORKER_DIR: dir,
      WORKER_MODE: 'idle',
      WORKER_LOG: logFile,
    });
    const c1 = await connectClient(socketPath);
    await c1.input(sessionKey, 'boot session');
    await waitFor('boot turn completed', () => of(readDbEvents(dir, sessionKey), 'turn.completed').length === 1);

    // Open an idle request (no running turn).
    await w1.sendCmd({ t: 'open_idle_req', sessionKey, requestId: 'req_idle_kill' });
    await waitFor('idle request opened on disk', () => of(readDbEvents(dir, sessionKey), 'request.opened').some((r) => r.requestId === 'req_idle_kill'));
    await waitFor('idle feed cards sent', () => readDeliveries(dir, 'req_idle_kill').filter((d) => d.status === 'sent').length === 2);

    // SIGKILL while idle.
    c1.close();
    process.kill(w1.child.pid!, 'SIGKILL');
    await w1.exited;

    const logCountBefore = readWorkerLog(logFile).length;
    await spawnWorker({
      WORKER_DIR: dir,
      WORKER_MODE: 'idle',
      WORKER_LOG: logFile,
    });
    const c2 = await connectClient(socketPath);

    await waitFor('idle request withdrawn', () => of(readDbEvents(dir, sessionKey), 'request.resolved').some((r) => r.requestId === 'req_idle_kill'));
    await waitFor('idle feed cards closed', () => readDeliveries(dir, 'req_idle_kill').every((d) => d.status === 'closed'));

    expect(of(readDbEvents(dir, sessionKey), 'request.resolved')).toEqual([
      { t: 'request.resolved', requestId: 'req_idle_kill', decision: null, by: 'runtime_cancelled', reason: 'host_restarted' },
    ]);
    expect((await c2.requestsList({ sessionKey })).requests).toEqual([]);
    const afterRestart = readWorkerLog(logFile).slice(logCountBefore);
    const cardEdit = afterRestart.find((e) => e.kind === 'channel_edit' && e.channel === 'card-bot');
    expect(String(cardEdit?.text)).toContain('[Withdrawn]');
    expect(String(cardEdit?.text)).toContain('Withdrawn (host restarted)');
  }, 45_000);
});
