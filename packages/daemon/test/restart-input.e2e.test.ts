import { spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { BodyOf, SessionEvent } from '@agents-io/protocol';
import { LocalClient, readTokenFile, tokenPath } from '@agents-io/kernel';
import { FakeAppServer } from '../../../harness/codex/test/fake-app-server.js';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..', '..');
const worker = join(here, 'fixtures', 'restart-input-worker.ts');
const loader = ['--experimental-transform-types', '--disable-warning=ExperimentalWarning', '--import', join(root, 'scripts', 'source-loader.mjs')];

interface WorkerProc {
  child: ChildProcess;
  out: () => string;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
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

async function spawnWorker(env: Record<string, string>): Promise<WorkerProc> {
  let out = '';
  const child = spawn(process.execPath, [...loader, worker], {
    cwd: root,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, AIO_CONFIG: '', AIO_SOCKET: '', ...env },
  });
  child.stdout!.on('data', (d) => (out += String(d)));
  child.stderr!.on('data', (d) => (out += String(d)));
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
  const p: WorkerProc = { child, out: () => out, exited };
  procs.push(p);
  await waitFor(`worker READY (${out})`, () => {
    if (child.exitCode !== null || child.signalCode !== null) throw new Error(`worker exited early:\n${out}`);
    return out.includes('READY');
  });
  return p;
}

async function connectClient(socketPath: string): Promise<LocalClient> {
  const c = await LocalClient.connect(socketPath);
  const tok = readTokenFile(tokenPath(socketPath));
  await c.hello({ token: tok, name: 'sigkill-test' });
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

function readListenItemState(dataDir: string, itemId: string): string | undefined {
  const db = new DatabaseSync(join(dataDir, 'log.sqlite'), { open: true });
  try {
    const row = db.prepare('SELECT state FROM listen_items WHERE id = ?').get(itemId) as { state: string } | undefined;
    return row?.state;
  } finally {
    db.close();
  }
}

function readWorkerLog(logFile: string): Record<string, unknown>[] {
  if (!existsSync(logFile)) return [];
  return readFileSync(logFile, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

const of = <T extends SessionEvent['body']['t']>(evs: SessionEvent[], t: T): BodyOf<T>[] =>
  evs.map((e) => e.body).filter((b): b is BodyOf<T> => b.t === t);

describe('real child-process SIGKILL restart recovery (Part A: Input & Wake)', () => {
  it('SIGKILL mid-turn with queued user input B and queued durable listen wake W: settles Turn 1 ambiguous, runs B and W once in order, zero rejection notices or duplicate wakes #RS-6 #IN-1 #WN-3', async () => {
    const dir = makeDir('aio-sigkill-a-');
    const logFile = join(dir, 'worker.ndjson');
    const socketPath = join(dir, 'run', 'aio.sock');
    const sessionKey = 's:main';

    // 1. Start Worker 1 with Turn 1 blocking on "block-turn-1".
    const w1 = await spawnWorker({ WORKER_DIR: dir, WORKER_MODE: 'plain', WORKER_BLOCK_TEXT: 'block-turn-1', WORKER_LOG: logFile });
    const c1 = await connectClient(socketPath);

    // Seed session and attach hosted `input` listener for durable wakes.
    await c1.input(sessionKey, 'init');
    await waitFor('init turn complete', () => of(readDbEvents(dir, sessionKey), 'turn.completed').length === 1);
    const listener = await c1.listenAdd({ target: sessionKey, channel: { via: 'input' }, kinds: ['tell', 'timer'] });
    expect(listener.state).toBe('active');

    // Start blocking Turn 1.
    const r1 = await c1.input(sessionKey, 'block-turn-1');
    expect(r1).toMatchObject({ disposition: 'new_turn' });
    await waitFor('Turn 1 started on disk', () => of(readDbEvents(dir, sessionKey), 'turn.started').length === 2);
    const turn1Id = of(readDbEvents(dir, sessionKey), 'turn.started')[1]!.turnId;

    // Enqueue User Input B behind Turn 1.
    const rB = await c1.input(sessionKey, 'user input B');
    expect(rB).toMatchObject({ disposition: 'queued' });
    await waitFor('Input B admitted on disk', () => of(readDbEvents(dir, sessionKey), 'input.admitted').length === 3);
    const inputBId = of(readDbEvents(dir, sessionKey), 'input.admitted')[2]!.inputId;

    // Enqueue durable listen wake W behind Turn 1.
    const tellRes = await c1.tell({ target: sessionKey, line: 'wake W payload', from: 's:ci' });
    expect(tellRes).toMatchObject({ delivery: 'delivered', channel: 'input' });
    const wakeItemId = tellRes.itemId!;
    const wakeInputId = `wake:${wakeItemId}`;

    // Verify BEFORE SIGKILL: input.admitted committed for B and W, and listen_items.state === 'delivered' atomically on disk!
    await waitFor('Wake W admitted on disk', () => of(readDbEvents(dir, sessionKey), 'input.admitted').some((b) => b.inputId === wakeInputId));
    expect(readListenItemState(dir, wakeItemId)).toBe('delivered');

    // 2. SIGKILL Worker 1 mid-turn (hard crash, no clean stop!).
    c1.close();
    process.kill(w1.child.pid!, 'SIGKILL');
    const exit1 = await w1.exited;
    expect(exit1.signal).toBe('SIGKILL');

    // 3. Restart Worker 2 on the exact same dataDir (no blocking text).
    const w2 = await spawnWorker({ WORKER_DIR: dir, WORKER_MODE: 'plain', WORKER_BLOCK_TEXT: '', WORKER_LOG: logFile });

    // Wait for Turn 1 ambiguous settlement + Input B turn + Wake W turn (4 total turn.completed including init).
    await waitFor('B and W completed after restart', () => of(readDbEvents(dir, sessionKey), 'turn.completed').length === 4);
    await new Promise((r) => setTimeout(r, 150));

    const evs = readDbEvents(dir, sessionKey);
    const completed = of(evs, 'turn.completed');
    expect(completed[1]).toMatchObject({ turnId: turn1Id, status: 'ambiguous', error: { code: 'host_restarted' } });
    expect(completed[2]).toMatchObject({ status: 'completed' });
    expect(completed[3]).toMatchObject({ status: 'completed' });

    // Verify B and W each executed exactly once, in admission order!
    const runs = readWorkerLog(logFile).filter((x) => x.kind === 'turn_run') as { inputIds: string[]; texts: string[] }[];
    // runs[0] = init, runs[1] = block-turn-1, runs[2] = Input B, runs[3] = Wake W.
    expect(runs).toHaveLength(4);
    expect(runs[2]!.inputIds).toEqual([inputBId]);
    expect(runs[2]!.texts).toEqual(['user input B']);
    expect(runs[3]!.inputIds).toEqual([wakeInputId]);
    expect(runs[3]!.texts[0]).toContain('wake W payload');

    // Zero lane_closed or host_restarted rejections for B or W; each consumed exactly once.
    const rejectedIds = of(evs, 'input.rejected').flatMap((r) => r.inputIds);
    expect(rejectedIds).not.toContain(inputBId);
    expect(rejectedIds).not.toContain(wakeInputId);
    expect(of(evs, 'input.rejected').some((r) => r.reason.startsWith('lane_closed'))).toBe(false);
    expect(of(evs, 'input.consumed').flatMap((c) => c.inputIds).filter((id) => id === inputBId)).toEqual([inputBId]);
    expect(of(evs, 'input.consumed').flatMap((c) => c.inputIds).filter((id) => id === wakeInputId)).toEqual([wakeInputId]);

    // Zero duplicate wake admissions; listen_items stayed delivered.
    expect(of(evs, 'input.admitted').filter((a) => a.inputId.startsWith('wake:'))).toHaveLength(1);
    expect(readListenItemState(dir, wakeItemId)).toBe('delivered');

    // Zero rejection notices sent to any channel.
    const chatSends = readWorkerLog(logFile).filter((x) => x.kind === 'chat_send') as { text: string }[];
    expect(chatSends.some((s) => /stopped|restarted|not processed/i.test(s.text))).toBe(false);

    w2.child.kill('SIGTERM');
    await w2.exited;
  }, 30_000);

  it('SIGKILL mid-turn on an adopting harness with input B queued: adoptionBarrier adopts and completes Turn 1 first before running B once #RS-6 #RS-2 #IN-1', async () => {
    const dir = makeDir('aio-sigkill-b-');
    const sd = makeDir('aio-cx-');
    const sock = join(sd, 's.sock');
    const logFile = join(dir, 'worker.ndjson');
    const socketPath = join(dir, 'run', 'aio.sock');
    const sessionKey = 's:adopt';

    // Persistent fake app-server in parent process (outlives daemon SIGKILL).
    const fake = new FakeAppServer();
    await fake.listen(sock);
    chmodSync(sock, 0o600);
    cleanups.push(() => fake.stopListening());
    const startedTurns: { threadId: string; codexTurn: string; text: string }[] = [];
    fake.onTurnStart = (p, t) => {
      const text = (p.input ?? []).map((x) => x.text ?? '').join(' ');
      startedTurns.push({ threadId: p.threadId, codexTurn: t, text });
      fake.echoUser(p.threadId, t, p.clientUserMessageId);
    };

    // 1. Start Worker 1 connected to persistent Unix-socket app-server.
    const w1 = await spawnWorker({
      WORKER_DIR: dir,
      WORKER_MODE: 'adopting',
      WORKER_CODEX_SOCK: sock,
      WORKER_CODEX_STATE: sd,
      WORKER_LOG: logFile,
    });
    const c1 = await connectClient(socketPath);

    // Start Turn 1 and wait until Codex accepted & consumed its input (state file persisted).
    await c1.input(sessionKey, 'turn-1-live');
    await waitFor('Turn 1 started & consumed', () => startedTurns.length === 1 && of(readDbEvents(dir, sessionKey), 'input.consumed').length === 1);
    const turn1Id = of(readDbEvents(dir, sessionKey), 'turn.started')[0]!.turnId;

    // Enqueue User Input B behind live Turn 1.
    const rB = await c1.input(sessionKey, 'queued-after-adopt');
    expect(rB).toMatchObject({ disposition: 'queued' });
    await waitFor('Input B admitted on disk', () => of(readDbEvents(dir, sessionKey), 'input.admitted').length === 2);
    const inputBId = of(readDbEvents(dir, sessionKey), 'input.admitted')[1]!.inputId;

    // 2. SIGKILL Worker 1 while Turn 1 is still running on FakeAppServer!
    c1.close();
    process.kill(w1.child.pid!, 'SIGKILL');
    const exit1 = await w1.exited;
    expect(exit1.signal).toBe('SIGKILL');
    expect(fake.activeTurn.get('thr-1')).toBe(startedTurns[0]!.codexTurn);

    // 3. Restart Worker 2 on the same dataDir & app-server socket.
    const w2 = await spawnWorker({
      WORKER_DIR: dir,
      WORKER_MODE: 'adopting',
      WORKER_CODEX_SOCK: sock,
      WORKER_CODEX_STATE: sd,
      WORKER_LOG: logFile,
    });

    // adoptionBarrier ensured Turn 1 was adopted BEFORE restoreQueued() ran: Turn 1 is NOT settled ambiguous,
    // and Input B has NOT started yet!
    await waitFor('turn.adopted committed', () => of(readDbEvents(dir, sessionKey), 'turn.adopted').length === 1);
    await new Promise((r) => setTimeout(r, 150));
    expect(of(readDbEvents(dir, sessionKey), 'turn.adopted')[0]).toMatchObject({ turnId: turn1Id });
    expect(of(readDbEvents(dir, sessionKey), 'turn.completed')).toEqual([]);
    expect(startedTurns).toHaveLength(1);

    // 4. Complete Turn 1 on the surviving app-server -> Input B automatically starts as Turn 2!
    fake.completeTurn('thr-1', startedTurns[0]!.codexTurn, 'completed');
    await waitFor('Turn 2 started for Input B', () => startedTurns.length === 2);
    expect(startedTurns[1]!.text).toContain('queued-after-adopt');

    // Complete Turn 2.
    fake.completeTurn('thr-1', startedTurns[1]!.codexTurn, 'completed');
    await waitFor('Both turns completed', () => of(readDbEvents(dir, sessionKey), 'turn.completed').length === 2);

    const evs = readDbEvents(dir, sessionKey);
    expect(of(evs, 'turn.completed')).toEqual([
      expect.objectContaining({ turnId: turn1Id, status: 'completed' }),
      expect.objectContaining({ status: 'completed' }),
    ]);
    expect(of(evs, 'input.rejected')).toEqual([]);
    expect(of(evs, 'input.consumed').flatMap((c) => c.inputIds).filter((id) => id === inputBId)).toEqual([inputBId]);

    w2.child.kill('SIGTERM');
    await w2.exited;
  }, 30_000);
});
