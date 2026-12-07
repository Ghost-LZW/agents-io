import { spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import type { BodyOf, SessionEvent } from '@agents-io/protocol';
import { LocalClient } from '@agents-io/kernel';
import { stopOwnHoldDaemon } from '@agents-io/harness-claude-code';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..', '..');
const worker = join(here, 'fixtures', 'restart-claude-worker.ts');
const fakeCli = join(here, 'fixtures', 'fake-claude-cli.mjs');
const loader = ['--experimental-transform-types', '--disable-warning=ExperimentalWarning', '--import', join(root, 'scripts', 'source-loader.mjs')];

interface WorkerProc {
  child: ChildProcess;
  out: () => string;
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

const dirs: string[] = [];
const procs: WorkerProc[] = [];
const holdStateDirs: string[] = [];
const spawnedPids = new Set<number>();
const cleanups: (() => Promise<void> | void)[] = [];

function makeDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  chmodSync(d, 0o700);
  dirs.push(d);
  return d;
}

function killPidQuiet(pid: number, sig: NodeJS.Signals = 'SIGKILL'): void {
  if (!Number.isSafeInteger(pid) || pid <= 1) return;
  try {
    process.kill(pid, sig);
  } catch {
    // already gone
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    try {
      await fn();
    } catch {
      // best-effort cleanup
    }
  }
  for (const p of procs.splice(0)) {
    if (p.child.exitCode === null && p.child.signalCode === null) {
      killPidQuiet(p.child.pid!, 'SIGKILL');
      await p.exited;
    }
  }
  for (const sd of holdStateDirs.splice(0)) {
    let holdPid: number | undefined;
    try {
      const rec = JSON.parse(readFileSync(join(sd, 'hold.json'), 'utf8')) as { pid?: number };
      holdPid = rec.pid;
    } catch {
      // no record
    }
    stopOwnHoldDaemon(sd);
    if (holdPid && pidAlive(holdPid)) {
      const deadline = Date.now() + 500;
      while (Date.now() < deadline && pidAlive(holdPid)) {
        await new Promise((r) => setTimeout(r, 25));
      }
      if (pidAlive(holdPid)) killPidQuiet(holdPid, 'SIGKILL');
    }
  }
  for (const pid of spawnedPids) {
    killPidQuiet(pid, 'SIGKILL');
  }
  spawnedPids.clear();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function waitFor<T>(
  what: string,
  pred: () => T | undefined | false | Promise<T | undefined | false>,
  ms = 20_000,
  diag?: () => Promise<string> | string,
): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await pred();
    if (v) return v;
    if (Date.now() > deadline) {
      const extra = diag ? `\nDIAG:\n${await diag()}` : '';
      throw new Error(`timed out waiting for ${what}${extra}`);
    }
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
    return out.includes('READY ');
  });
  return p;
}

async function connectClient(socketPath: string): Promise<LocalClient> {
  // Plain Unix socket connection without `hello` identifies as the local owner principal (`local:me`).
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

function readSessions(dataDir: string): string[] {
  const dbPath = join(dataDir, 'log.sqlite');
  if (!existsSync(dbPath)) return [];
  const db = new DatabaseSync(dbPath, { open: true });
  try {
    const rows = db.prepare('SELECT DISTINCT session_key FROM events').all() as { session_key: string }[];
    return rows.map((r) => r.session_key);
  } finally {
    db.close();
  }
}

function readJsonl(file: string): Record<string, unknown>[] {
  if (!existsSync(file)) return [];
  const entries = readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  for (const e of entries) {
    if (typeof e.pid === 'number') spawnedPids.add(e.pid);
  }
  return entries;
}

const of = <T extends SessionEvent['body']['t']>(evs: SessionEvent[], t: T): BodyOf<T>[] =>
  evs.map((e) => e.body).filter((b): b is BodyOf<T> => b.t === t);

describe('real child-process SIGKILL restart recovery (Part D: Claude Code Hold & Honest Cut)', () => {
  it('Case D1: hold enabled, daemon SIGKILLed mid-turn with pending can_use_tool -> adopts turn before replay, re-offers pending request once, refreshes MCP via setMcpServers so host tool call succeeds, completes turn once #RS-3 #RQ-1', async () => {
    const dir = makeDir('aio-cc-d1-');
    const stateDir = makeDir('aio-hs-d1-');
    holdStateDirs.push(stateDir);
    const workerLog = join(dir, 'worker.ndjson');
    const cliLog = join(dir, 'cli.ndjson');
    const socketPath = join(dir, 'run', 'aio.sock');

    const baseEnv = {
      WORKER_DIR: dir,
      WORKER_LOG: workerLog,
      WORKER_FAKE_CLI: fakeCli,
      WORKER_HOLD_ENABLED: '1',
      WORKER_HOLD_SPAWN: 'own',
      WORKER_HOLD_STATE_DIR: stateDir,
      FAKE_CLAUDE_LOG: cliLog,
    };

    // 1. Start Daemon 1 and inject an owner DM turn that opens can_use_tool (perm-1) and later calls host MCP.
    const w1 = await spawnWorker({ ...baseEnv, WORKER_INJECT_TEXT: 'APPROVAL_AND_MCP run task' });
    const sessionKey = await waitFor('session created', () => readSessions(dir).find((k) => !k.startsWith('run:')));
    await waitFor('perm-1 opened on disk', () => of(readDbEvents(dir, sessionKey), 'request.opened').some((r) => r.requestId === 'perm-1'));

    const preEvents = readDbEvents(dir, sessionKey);
    const turn1Id = of(preEvents, 'turn.started')[0]!.turnId;
    const cliSpawns1 = readJsonl(cliLog).filter((e) => e.kind === 'spawn');
    expect(cliSpawns1).toHaveLength(1);
    expect(cliSpawns1[0]!.hasResumeInterruptedTurnEnv).toBe(false);
    const cliPid = cliSpawns1[0]!.pid as number;
    const initialMcpUrl = cliSpawns1[0]!.initialMcpUrl as string;
    expect(initialMcpUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);

    // 2. Hard-kill Daemon 1 with SIGKILL while aio-hold and fake Claude CLI stay alive!
    process.kill(w1.child.pid!, 'SIGKILL');
    const exit1 = await w1.exited;
    expect(exit1.signal).toBe('SIGKILL');
    expect(pidAlive(cliPid)).toBe(true);

    // 3. Restart Daemon 2 on the same dataDir & hold stateDir!
    const w2 = await spawnWorker(baseEnv);
    const c2 = await connectClient(socketPath);

    // Verify turn.adopted was emitted, setMcpServers refreshed the new daemon's MCP URL & token, and no second CLI spawned!
    await waitFor('turn.adopted committed', () => of(readDbEvents(dir, sessionKey), 'turn.adopted').length === 1);
    await waitFor('mcp_set_servers received by surviving CLI', () => readJsonl(cliLog).some((e) => e.kind === 'mcp_set_servers'));
    await waitFor(
      'perm-1 live on Daemon 2',
      async () => {
        const list = await c2.requestsList({ sessionKey });
        return list.requests.some((r) => r.requestId === 'perm-1' && r.answerable);
      },
      5000,
      async () =>
        JSON.stringify(
          {
            requests: await c2.requestsList({ sessionKey }),
            cli: readJsonl(cliLog),
            worker: readJsonl(workerLog).slice(-15),
          },
          null,
          2,
        ),
    );

    const mcpRefresh = readJsonl(cliLog).find((e) => e.kind === 'mcp_set_servers')!;
    expect(mcpRefresh.serverNames).toEqual(expect.arrayContaining(['user_ext', 'agents_io']));
    expect(mcpRefresh.agentsIoUrl).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/mcp$/);
    expect(mcpRefresh.agentsIoUrl).not.toBe(initialMcpUrl);
    expect(mcpRefresh.hasBearerHeader).toBe(true);

    // 4. Answer pending can_use_tool request ONCE; a duplicate answer must be rejected.
    const res1 = await c2.request({
      type: 'command',
      command: { type: 'resolve', sessionKey, requestId: 'perm-1', decision: { kind: 'allow_once' } },
    });
    expect(res1.ok).toBe(true);
    const res2 = await c2.request({
      type: 'command',
      command: { type: 'resolve', sessionKey, requestId: 'perm-1', decision: { kind: 'allow_once' } },
    });
    expect(res2.ok).toBe(false);
    expect(res2.error?.code).toMatch(/already_resolved|unknown_request|not_found|refused/i);

    // Wait for Turn 1 to complete!
    await waitFor('Turn 1 completed', () => of(readDbEvents(dir, sessionKey), 'turn.completed').length === 1);

    const postEvents = readDbEvents(dir, sessionKey);
    expect(of(postEvents, 'turn.adopted')).toEqual([expect.objectContaining({ turnId: turn1Id })]);
    expect(of(postEvents, 'turn.completed')).toEqual([expect.objectContaining({ turnId: turn1Id, status: 'completed' })]);

    // Zero duplicate items from ring replay: tu-1 started once & completed once!
    expect(of(postEvents, 'item.started').filter((i) => i.item.itemId === 'tu-1')).toHaveLength(1);
    expect(of(postEvents, 'item.completed').filter((i) => i.item.itemId === 'tu-1')).toHaveLength(1);
    expect(of(postEvents, 'text.snapshot').filter((s) => s.text === 'Working before approval')).toHaveLength(1);

    // Same CLI process ran the entire turn, received exactly 1 permission answer, and host MCP tool succeeded!
    const allCliEntries = readJsonl(cliLog);
    expect(allCliEntries.filter((e) => e.kind === 'spawn')).toHaveLength(1);
    expect(allCliEntries.filter((e) => e.kind === 'perm_answered')).toHaveLength(1);
    const mcpCall = allCliEntries.find((e) => e.kind === 'mcp_call');
    expect(mcpCall).toMatchObject({ ok: true, status: 200, url: mcpRefresh.agentsIoUrl });

    // Host MCP send_message actually delivered its text to the channel!
    const chatSends = readJsonl(workerLog).filter((e) => e.kind === 'chat_send') as { text: string }[];
    expect(chatSends.some((s) => s.text.includes('mcp-from-adopted-turn'))).toBe(true);

    w2.child.kill('SIGTERM');
    await w2.exited;
  }, 30_000);

  it('Case D1b: hold enabled, turn finishes and CLI exits while daemon is SIGKILLed -> alive:false drain-before-exit completes Turn 1 once on restart #RS-3', async () => {
    const dir = makeDir('aio-cc-d1b-');
    const stateDir = makeDir('aio-hs-d1b-');
    holdStateDirs.push(stateDir);
    const workerLog = join(dir, 'worker.ndjson');
    const cliLog = join(dir, 'cli.ndjson');
    const finishFile = join(dir, 'trigger-finish');

    const baseEnv = {
      WORKER_DIR: dir,
      WORKER_LOG: workerLog,
      WORKER_FAKE_CLI: fakeCli,
      WORKER_HOLD_ENABLED: '1',
      WORKER_HOLD_SPAWN: 'own',
      WORKER_HOLD_STATE_DIR: stateDir,
      FAKE_CLAUDE_LOG: cliLog,
      FAKE_CLAUDE_FINISH_FILE: finishFile,
    };

    const w1 = await spawnWorker({ ...baseEnv, WORKER_INJECT_TEXT: 'FINISH_WHILE_DOWN background' });
    const sessionKey = await waitFor('session created', () => readSessions(dir).find((k) => !k.startsWith('run:')));
    await waitFor('initial assistant text committed', () =>
      of(readDbEvents(dir, sessionKey), 'text.snapshot').some((s) => s.text.includes('Started before daemon crash')),
    );
    const turn1Id = of(readDbEvents(dir, sessionKey), 'turn.started')[0]!.turnId;
    const cliPid = readJsonl(cliLog).find((e) => e.kind === 'spawn')!.pid as number;

    // SIGKILL Daemon 1 while CLI is still running.
    process.kill(w1.child.pid!, 'SIGKILL');
    await w1.exited;
    expect(pidAlive(cliPid)).toBe(true);

    // Let the held CLI finish its turn and EXIT 0 while the daemon is completely down!
    writeFileSync(finishFile, 'go');
    await waitFor('held CLI exited while daemon down', () => !pidAlive(cliPid));

    // Restart Daemon 2 -> must reattach (alive: false), drain buffered result before exit, and settle completed once!
    const w2 = await spawnWorker(baseEnv);
    await waitFor('Turn 1 completed from buffered result', () => of(readDbEvents(dir, sessionKey), 'turn.completed').length === 1);

    const evs = readDbEvents(dir, sessionKey);
    expect(of(evs, 'turn.adopted')).toEqual([expect.objectContaining({ turnId: turn1Id })]);
    expect(of(evs, 'turn.completed')).toEqual([expect.objectContaining({ turnId: turn1Id, status: 'completed' })]);
    expect(of(evs, 'text.snapshot').some((s) => s.text.includes('Finished while daemon was down'))).toBe(true);

    w2.child.kill('SIGTERM');
    await w2.exited;
  }, 30_000);

  it('Case D2a: hold enabled, BOTH daemon and aio-hold SIGKILLed -> settles ambiguous (host_restarted), withdraws open request, emits un-suppressed turn_cut owner feed notice, next input runs with --resume <nativeId> #RS-3 #RS-5', async () => {
    const dir = makeDir('aio-cc-d2a-');
    const stateDir = makeDir('aio-hs-d2a-');
    holdStateDirs.push(stateDir);
    const workerLog = join(dir, 'worker.ndjson');
    const cliLog = join(dir, 'cli.ndjson');
    const socketPath = join(dir, 'run', 'aio.sock');

    const baseEnv = {
      WORKER_DIR: dir,
      WORKER_LOG: workerLog,
      WORKER_FAKE_CLI: fakeCli,
      WORKER_HOLD_ENABLED: '1',
      WORKER_HOLD_SPAWN: 'own',
      WORKER_HOLD_STATE_DIR: stateDir,
      FAKE_CLAUDE_LOG: cliLog,
    };

    const w1 = await spawnWorker({ ...baseEnv, WORKER_INJECT_TEXT: 'CUT_WITH_APPROVAL cut me' });
    const sessionKey = await waitFor('session created', () => readSessions(dir).find((k) => !k.startsWith('run:')));
    await waitFor('perm-cut-1 opened', () => of(readDbEvents(dir, sessionKey), 'request.opened').some((r) => r.requestId === 'perm-cut-1'));

    const preEvents = readDbEvents(dir, sessionKey);
    const turn1Id = of(preEvents, 'turn.started')[0]!.turnId;
    const nativeId = of(preEvents, 'session.bound')[0]!.nativeId;
    const cliPid = readJsonl(cliLog).find((e) => e.kind === 'spawn')!.pid as number;
    const holdRec = JSON.parse(readFileSync(join(stateDir, 'hold.json'), 'utf8')) as { pid: number };

    // SIGKILL Daemon 1, aio-hold, AND the fake CLI (simulating pod/node crash)!
    process.kill(w1.child.pid!, 'SIGKILL');
    await w1.exited;
    killPidQuiet(holdRec.pid, 'SIGKILL');
    killPidQuiet(cliPid, 'SIGKILL');
    await waitFor('hold and cli dead', () => !pidAlive(holdRec.pid) && !pidAlive(cliPid));

    // Restart Daemon 2 on the same dataDir.
    const w2 = await spawnWorker(baseEnv);
    const c2 = await connectClient(socketPath);

    await waitFor('Turn 1 settled ambiguous', () => of(readDbEvents(dir, sessionKey), 'turn.completed').length === 1);
    const postEvents = readDbEvents(dir, sessionKey);
    expect(of(postEvents, 'turn.adopted')).toEqual([]);
    expect(of(postEvents, 'turn.completed')[0]).toMatchObject({
      turnId: turn1Id,
      status: 'ambiguous',
      error: { code: 'host_restarted' },
    });

    // Open request withdrawn as runtime_cancelled; requests.list is empty; session is NOT busy!
    expect(of(postEvents, 'request.resolved')).toEqual([
      expect.objectContaining({ requestId: 'perm-cut-1', decision: null, by: 'runtime_cancelled' }),
    ]);
    const reqList = await c2.requestsList({ sessionKey });
    expect(reqList.requests).toEqual([]);
    const sessList = await c2.sessions();
    const sessInfo = sessList.find((s) => s.sessionKey === sessionKey)!;
    expect(sessInfo.state).toBe('idle');

    // Owner feed receives turn_cut notice in BOTH notices.read AND owner DM (NOT suppressed as mirrored)!
    await waitFor('turn_cut notice delivered to owner DM', () =>
      readJsonl(workerLog).some(
        (e) =>
          e.kind === 'chat_send' &&
          (e.route as { conversationId?: string })?.conversationId === 'dm-alice' &&
          typeof e.text === 'string' &&
          e.text.includes('[turn_cut]') &&
          e.text.includes(sessionKey) &&
          e.text.includes('coder'),
      ),
    );
    const notices = await c2.noticesRead({ all: true });
    const cutNotice = notices.notices.find((n) => n.eventId === `turn_cut:${turn1Id}`);
    expect(cutNotice).toBeDefined();
    expect(cutNotice!.block).toMatchObject({ event: 'notice', code: 'turn_cut' });
    expect((cutNotice!.block as { text: string }).text).toContain(sessionKey);
    expect((cutNotice!.block as { text: string }).text).toContain('coder');
    expect((cutNotice!.block as { text: string }).text).toContain(turn1Id);

    // Next input runs on a fresh CLI spawned with --resume <nativeSessionId>!
    await c2.input(sessionKey, 'continue after cut');
    await waitFor('Turn 2 completed', () => of(readDbEvents(dir, sessionKey), 'turn.completed').length === 2);
    const spawns = readJsonl(cliLog).filter((e) => e.kind === 'spawn');
    expect(spawns).toHaveLength(2);
    expect(spawns[1]!.resume).toBe(nativeId);
    expect(of(readDbEvents(dir, sessionKey), 'text.snapshot').some((s) => s.text.includes(`resume=${nativeId}`))).toBe(true);

    w2.child.kill('SIGTERM');
    await w2.exited;
  }, 30_000);

  it('Case D2b: plain stdio (hold disabled) SIGKILLed mid-turn -> settles ambiguous (host_restarted), withdraws open request, emits turn_cut owner feed notice, next input runs with --resume <nativeId> #RS-3 #RS-5', async () => {
    const dir = makeDir('aio-cc-d2b-');
    const workerLog = join(dir, 'worker.ndjson');
    const cliLog = join(dir, 'cli.ndjson');
    const socketPath = join(dir, 'run', 'aio.sock');

    const baseEnv = {
      WORKER_DIR: dir,
      WORKER_LOG: workerLog,
      WORKER_FAKE_CLI: fakeCli,
      WORKER_HOLD_ENABLED: '0',
      FAKE_CLAUDE_LOG: cliLog,
    };

    const w1 = await spawnWorker({ ...baseEnv, WORKER_INJECT_TEXT: 'CUT_WITH_APPROVAL stdio cut' });
    const sessionKey = await waitFor('session created', () => readSessions(dir).find((k) => !k.startsWith('run:')));
    await waitFor('perm-cut-1 opened', () => of(readDbEvents(dir, sessionKey), 'request.opened').some((r) => r.requestId === 'perm-cut-1'));

    const preEvents = readDbEvents(dir, sessionKey);
    const turn1Id = of(preEvents, 'turn.started')[0]!.turnId;
    const nativeId = of(preEvents, 'session.bound')[0]!.nativeId;
    const cliPid = readJsonl(cliLog).find((e) => e.kind === 'spawn')!.pid as number;

    // SIGKILL Daemon 1 (and kill stdio child).
    process.kill(w1.child.pid!, 'SIGKILL');
    await w1.exited;
    killPidQuiet(cliPid, 'SIGKILL');

    // Restart Daemon 2 (plain stdio).
    const w2 = await spawnWorker(baseEnv);
    const c2 = await connectClient(socketPath);

    await waitFor('Turn 1 settled ambiguous', () => of(readDbEvents(dir, sessionKey), 'turn.completed').length === 1);
    const postEvents = readDbEvents(dir, sessionKey);
    expect(of(postEvents, 'turn.completed')[0]).toMatchObject({
      turnId: turn1Id,
      status: 'ambiguous',
      error: { code: 'host_restarted' },
    });
    expect(of(postEvents, 'request.resolved')).toEqual([
      expect.objectContaining({ requestId: 'perm-cut-1', decision: null, by: 'runtime_cancelled' }),
    ]);

    const sessInfo = (await c2.sessions()).find((s) => s.sessionKey === sessionKey)!;
    expect(sessInfo.state).toBe('idle');

    // Owner feed notice delivered (including on owner DM, NOT suppressed as mirrored).
    await waitFor(
      'turn_cut notice delivered to owner DM',
      () =>
        readJsonl(workerLog).some(
          (e) =>
            e.kind === 'chat_send' &&
            (e.route as { conversationId?: string })?.conversationId === 'dm-alice' &&
            typeof e.text === 'string' &&
            e.text.includes('[turn_cut]') &&
            e.text.includes(sessionKey) &&
            e.text.includes('coder'),
        ),
      10_000,
    );
    const notices = await c2.noticesRead({ all: true });
    expect(notices.notices.some((n) => n.eventId === `turn_cut:${turn1Id}`)).toBe(true);

    // Next input spawns fresh CLI with --resume <nativeId>!
    await c2.input(sessionKey, 'next stdio turn');
    await waitFor('Turn 2 completed', () => of(readDbEvents(dir, sessionKey), 'turn.completed').length === 2);
    const spawns = readJsonl(cliLog).filter((e) => e.kind === 'spawn');
    expect(spawns).toHaveLength(2);
    expect(spawns[1]!.resume).toBe(nativeId);

    w2.child.kill('SIGTERM');
    await w2.exited;
  }, 30_000);
});
