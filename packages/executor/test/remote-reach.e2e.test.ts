import { spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { privateHomesEnv } from '@agents-io/testkit';
import { ask } from '../../../harness/remote/src/feature.js';
import { FaultProxy, freePort } from './fault-proxy.js';
import { calls, fakeHarness, loader, root, tmp } from './helpers.js';

/*
 * Real two-process end-to-end verification for remote agent reach (docs/design/remote-reach;
 * INVARIANTS HX-12, HX-3, SC-3, RF-16, PL-11):
 * - Host daemon (`aio serve`) in temp dir A + executor (`aio-exec run`) in temp dir B across TCP FaultProxy.
 * - Proves A1 (all agent CLI ops + host-matched refusals + shared/isolated block), A2 (link down
 *   host_unreachable, host restart survival across rebinds, executor restart mid-call + same reach.sock
 *   rebind, --id idempotency, child-scoped wait), A3 (untokened call refused unauthorized 77), and
 *   A4 (untokened local owner CLI unchanged + local session.hello parity).
 */

const CLI = join(root, 'packages', 'daemon', 'src', 'cli.ts');
const EXEC = join(root, 'packages', 'executor', 'src', 'main.ts');
const EXEC_DIST = join(root, 'packages', 'executor', 'dist', 'main.js');

interface Proc {
  child: ChildProcess;
  out: () => string;
  err: () => string;
  exited: Promise<void>;
}

const procs: Proc[] = [];

function startProc(
  cmd: string,
  args: string[],
  o: { cwd: string; env?: Record<string, string | undefined>; argv0?: string },
): Proc {
  let out = '';
  let err = '';
  const child = spawn(cmd, args, {
    cwd: o.cwd,
    ...(o.argv0 ? { argv0: o.argv0 } : {}),
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...privateHomesEnv(), AIO_CONFIG: '', AIO_SOCKET: '', ...o.env },
  });
  // Pipe chunks can split a UTF-8 sequence, even though the wire decoded the message correctly.
  child.stdout!.setEncoding('utf8').on('data', (d) => (out += d));
  child.stderr!.setEncoding('utf8').on('data', (d) => (err += d));
  const exited = new Promise<void>((r) => child.once('close', () => r()));
  const p = { child, out: () => out, err: () => err, exited };
  procs.push(p);
  return p;
}

function startTs(scriptArgs: string[], o: { cwd: string; env?: Record<string, string | undefined> }): Proc {
  return startProc(process.execPath, [...loader, ...scriptArgs], o);
}

async function runCli(
  bin: 'daemon' | 'exec-aio',
  args: string[],
  o: { cwd: string; env?: Record<string, string | undefined>; aioSymlink?: string },
): Promise<{ code: number | null; out: string; err: string }> {
  const p =
    bin === 'exec-aio'
      ? startProc(o.aioSymlink!, args, { cwd: o.cwd, env: o.env })
      : startTs([CLI, ...args], { cwd: o.cwd, env: o.env });
  await p.exited;
  return { code: p.child.exitCode, out: p.out(), err: p.err() };
}

async function waitFor<T>(what: string, pred: () => T | undefined | false | Promise<T | undefined | false>, ms = 30_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await pred();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}\n${logs()}`);
    await new Promise((r) => setTimeout(r, 40));
  }
}

let dir: string;
let socket: string;
let configFile: string;
let daemon: Proc;
let db: DatabaseSync;
let proxy: FaultProxy;
let execBase: string;
let stateDir: string;
let configPath: string;
let record: string;
let exec: Proc | undefined;
let aioLink: string;
let machineId: string;

const logs = () =>
  `--- daemon ---\n${daemon?.out().slice(-3000)}\n${daemon?.err().slice(-1500)}\n--- aio-exec ---\n${exec?.out().slice(-3000) ?? ''}\n${exec?.err().slice(-1500) ?? ''}`;

const machine = async () => {
  const r = await ask(socket, { op: 'list' });
  return r.ok ? (r.value as { name: string; live: boolean; machineId: string; features?: string[] }[]).find((m) => m.name === 'box-a') : undefined;
};

async function startDaemon(): Promise<void> {
  daemon = startTs([CLI, 'serve', '--config', configFile], { cwd: dir });
  await waitFor(
    'the daemon to serve',
    () => {
      if (daemon.child.exitCode !== null) throw new Error(`daemon exited early (${daemon.child.exitCode}):\n${logs()}`);
      const all = daemon.out() + daemon.err();
      return all.includes('serving on') && all.includes('executors: listening');
    },
    25_000,
  );
}

async function stopDaemon(how: 'SIGTERM' | 'SIGKILL' = 'SIGTERM'): Promise<void> {
  daemon.child.kill(how);
  await daemon.exited;
}

function runExec(): Proc {
  exec = startTs([EXEC, 'run', '--state', stateDir, '--config', configPath], { cwd: execBase });
  return exec;
}

async function withOwnerClient<T>(
  fn: (c: InstanceType<(typeof import('../../kernel/src/index.js'))['LocalClient']>) => Promise<T>,
): Promise<T> {
  const { LocalClient } = await import('../../kernel/src/index.js');
  const c = await LocalClient.connect(socket, { token: undefined });
  try {
    return await fn(c);
  } finally {
    await c.close();
  }
}

beforeAll(async () => {
  dir = tmp('aio-reach-host-');
  mkdirSync(join(dir, 'work'));
  socket = join(dir, 'run', 'aio.sock');

  const listenPort = await freePort();
  proxy = new FaultProxy({ host: '127.0.0.1', port: listenPort });
  const proxyPort = await proxy.listen();

  configFile = join(dir, 'aio.config.json');
  const config = {
    dataDir: dir,
    socketPath: socket,
    cwd: join(dir, 'work'),
    console: { enabled: false },
    local: { principal: 'local:owner' },
    executors: {
      listen: { host: '127.0.0.1', port: listenPort },
      publicUrl: `http://127.0.0.1:${proxyPort}`,
    },
    harnesses: {
      localMock: { use: 'bridge', command: process.execPath, args: [...loader, fakeHarness] },
      remAlpha: { use: 'remote', machine: 'box-a', target: 'fake' },
      remBeta: { use: 'remote', machine: 'box-a', target: 'fake' },
      remGamma: { use: 'remote', machine: 'box-a', target: 'fake' },
    },
    agents: {
      main: { harness: 'localMock', cwd: join(dir, 'work'), tools: true },
      taskRunner: { harness: 'localMock', mode: 'task' },
      alpha: { harness: 'remAlpha', tools: true },
      beta: { harness: 'remBeta', tools: true },
      gamma: { harness: 'remGamma', tools: true },
    },
    policy: {
      owners: ['local:owner'],
      scheduleMinMinutes: 1,
      agentContacts: [{ from: '*', to: '*' }],
    },
  };
  writeFileSync(configFile, JSON.stringify(config));

  execBase = tmp('aio-reach-exec-');
  stateDir = join(execBase, 'state');
  const execWork = join(execBase, 'work');
  mkdirSync(execWork);
  record = join(execBase, 'record.jsonl');
  configPath = join(execBase, 'config.json');
  writeFileSync(
    configPath,
    JSON.stringify({
      hosts: {},
      cwdRoots: [execWork],
      defaultCwd: execWork,
      observe: { enabled: false },
      harnesses: {
        fake: { use: 'bridge', command: process.execPath, args: [...loader, fakeHarness], env: { RECORD: record } },
      },
    }),
  );

  // Executable symlink named `aio` pointing at compiled `@agents-io/executor` dist/main.js (P1-4).
  chmodSync(EXEC_DIST, 0o755);
  aioLink = join(execBase, 'aio');
  symlinkSync(EXEC_DIST, aioLink);

  await startDaemon();
  db = new DatabaseSync(join(dir, 'log.sqlite'), { readOnly: true });

  const inv = await runCli('daemon', ['executor', 'invite', 'box-a', '--socket', socket], { cwd: dir });
  expect(inv.code, inv.err).toBe(0);
  const link = inv.out.split('\n')[0]!;
  const joining = startTs([EXEC, 'join', link, '--no-run', '--state', stateDir, '--config', configPath], { cwd: execBase });
  const pending = await waitFor(
    'join request',
    async () => {
      const m = await machine();
      return m?.state === 'pending' ? m : undefined;
    },
    15_000,
  );
  expect(pending.state).toBe('pending');
  expect((await runCli('daemon', ['executor', 'approve', 'box-a', '--socket', socket], { cwd: dir })).code).toBe(0);
  await joining.exited;
  expect(joining.child.exitCode, joining.err()).toBe(0);

  runExec();
  const ready = await waitFor(
    'executor online',
    async () => {
      if (exec?.child.exitCode !== null) throw new Error(`executor exited early (${exec?.child.exitCode}):\n${logs()}`);
      const m = await machine();
      return m?.live ? m : undefined;
    },
    20_000,
  );
  machineId = ready.machineId;
  expect(proxy.seen('up', 'hello')[0]?.json?.exec?.features).toContain('agent.rpc');
}, 90_000);

afterAll(async () => {
  for (const p of procs) {
    if (p.child.exitCode === null) p.child.kill('SIGKILL');
  }
  await proxy?.close();
  try {
    db?.close();
  } catch {}
  rmSync(dir, { recursive: true, force: true });
  rmSync(execBase, { recursive: true, force: true });
});

describe('remote agent reach over executor link (A1-A4)', () => {
  let reachSocket = '';
  let alphaPass = '';
  let betaPass = '';
  let gammaPass = '';

  it('A1 + A4: injects AIO_SOCKET & AIO_SESSION_PASS on remote sessions, serves full CLI matrix and host-matched refusals, and preserves local owner CLI #HX-12 #HX-3 #SC-3 #RF-16', async () => {
    // Open 3 remote sessions (alpha, beta, gamma) and 1 local session (localMain).
    await withOwnerClient(async (c) => {
      await c.createSession({ sessionKey: 's:alpha', agent: 'alpha', input: { content: [{ type: 'text', text: 'boot alpha' }] } });
      await c.createSession({ sessionKey: 's:beta', agent: 'beta', input: { content: [{ type: 'text', text: 'boot beta' }] } });
      await c.createSession({ sessionKey: 's:gamma', agent: 'gamma', input: { content: [{ type: 'text', text: 'boot gamma' }] } });
      await c.createSession({ sessionKey: 's:local', agent: 'main', input: { content: [{ type: 'text', text: 'boot local' }] } });
    });

    await waitFor('three remote sessions bound with env', () => {
      const opens = calls(record).filter((c) => c.call === 'open' && c.env?.AIO_SOCKET && c.env?.AIO_SESSION_PASS);
      return opens.length >= 3 ? opens : undefined;
    });

    const opens = calls(record).filter((c) => c.call === 'open' && c.env?.AIO_SOCKET && c.env?.AIO_SESSION_PASS);
    const findBid = (sessionKey: string): string => {
      const row = db.prepare('SELECT bid FROM module_executors_sessions WHERE session_key = ?').get(sessionKey) as { bid?: string } | undefined;
      return row?.bid ?? '';
    };
    const alphaBid = findBid('s:alpha');
    const betaBid = findBid('s:beta');
    const gammaBid = findBid('s:gamma');
    expect(alphaBid).toMatch(/^b_/);
    expect(betaBid).toMatch(/^b_/);
    expect(gammaBid).toMatch(/^b_/);

    const alphaOpen = opens.find((o) => o.sessionKey === alphaBid)!;
    const betaOpen = opens.find((o) => o.sessionKey === betaBid)!;
    const gammaOpen = opens.find((o) => o.sessionKey === gammaBid)!;
    reachSocket = alphaOpen.env.AIO_SOCKET;
    alphaPass = alphaOpen.env.AIO_SESSION_PASS;
    betaPass = betaOpen.env.AIO_SESSION_PASS;
    gammaPass = gammaOpen.env.AIO_SESSION_PASS;
    expect(existsSync(reachSocket)).toBe(true);

    const alphaEnv = { AIO_SOCKET: reachSocket, AIO_SESSION_PASS: alphaPass };
    const betaEnv = { AIO_SOCKET: reachSocket, AIO_SESSION_PASS: betaPass };

    // A4: Local untokened owner CLI works identically.
    const ownerWho = await runCli('daemon', ['whoami', '--socket', socket, '--json'], { cwd: dir });
    expect(ownerWho.code).toBe(0);
    expect(JSON.parse(ownerWho.out)).toMatchObject({ session: null, agent: null, machine: 'local', scope: 'owner', isolated: false });

    // Create owner schedule targeting s:alpha to test creator-only schedule.remove later.
    const ownerSched = await runCli(
      'daemon',
      ['schedule', 'add', '--socket', socket, '--id', 'owner-sched', '--every', '10', '--session', 's:alpha', '--text', 'owner check'],
      { cwd: dir },
    );
    expect(ownerSched.code, ownerSched.err).toBe(0);

    // 1. Standalone executor `aio` AND daemon `aio`: whoami.
    for (const bin of ['exec-aio', 'daemon'] as const) {
      const who = await runCli(bin, ['whoami', '--json'], { cwd: execBase, env: alphaEnv, aioSymlink: aioLink });
      expect(who.code, who.err).toBe(0);
      expect(JSON.parse(who.out)).toMatchObject({
        session: 's:alpha',
        agent: 'alpha',
        machine: 'box-a',
        scope: 'session',
        isolated: false,
        // The limits that bind this session, through the executor's reach socket too (RF-16).
        limits: {
          perMinute: { max: 6, windowMs: 60_000, used: expect.any(Number) },
          perHour: { max: 60, windowMs: 3_600_000, used: expect.any(Number) },
          perPair: { max: 10, windowMs: 900_000, pairs: expect.any(Array) },
          maxHops: 8,
          lineMaxChars: 240,
          bodyMaxChars: 4096,
          selfWakes: { count: expect.any(Number), max: expect.any(Number) },
          listeners: expect.any(Array),
        },
      });
    }

    // 2. listen add/status/timer/next/wait/stop + tell/ask round-trip using standalone `aio` link.
    const lAdd = await runCli('exec-aio', ['listen', 'add', '--id', 'k-alpha', '--json'], { cwd: execBase, env: alphaEnv, aioSymlink: aioLink });
    expect(lAdd.code, lAdd.err).toBe(0);
    const listener = JSON.parse(lAdd.out);
    expect(listener.target).toBe('s:alpha');

    const lStatus = await runCli('exec-aio', ['listen', 'status', '--json'], { cwd: execBase, env: alphaEnv, aioSymlink: aioLink });
    expect(lStatus.code).toBe(0);
    expect(JSON.parse(lStatus.out).listeners.some((l: { id: string }) => l.id === listener.id)).toBe(true);

    // Tell from beta -> alpha, and ask from alpha -> beta (with alpha listening + waiter).
    const tBetaToAlpha = await runCli('exec-aio', ['tell', 's:alpha', 'hello from beta', '--json'], { cwd: execBase, env: betaEnv, aioSymlink: aioLink });
    expect(tBetaToAlpha.code, tBetaToAlpha.err).toBe(0);
    expect(JSON.parse(tBetaToAlpha.out).delivery).toMatch(/^(queued|delivered)$/);

    const lNext = await runCli('exec-aio', ['listen', 'next', '--once', '--for', 'tell', '--json'], { cwd: execBase, env: alphaEnv, aioSymlink: aioLink });
    expect(lNext.code).toBe(0);
    expect(JSON.parse(lNext.out).items[0]).toMatchObject({ kind: 'tell', from: 's:beta', summary: 'hello from beta' });

    const tOwner = await runCli('exec-aio', ['tell', 'owner', 'status update', '--json'], { cwd: execBase, env: alphaEnv, aioSymlink: aioLink });
    expect(tOwner.code, tOwner.err).toBe(0);
    expect(JSON.parse(tOwner.out).delivery).toMatch(/^(queued|delivered)$/);

    const fullQuestion = '跨页\n'.repeat(16_500) + '结尾🔎';
    const askRes = await runCli('exec-aio', ['ask', 's:beta', 'please review', '--body', fullQuestion, '--waiter', 'me', '--json'], { cwd: execBase, env: alphaEnv, aioSymlink: aioLink });
    expect(askRes.code, askRes.err).toBe(0);
    expect(JSON.parse(askRes.out)).toMatchObject({ delivery: expect.stringMatching(/^(queued|delivered)$/), requestId: expect.any(String) });

    // The installed executor must send the stable ask id, not accidentally list everything.
    const askId = JSON.parse(askRes.out).requestId;
    const query = async (argv: string[]) => {
      const result = await runCli('exec-aio', ['items', ...argv, '--json'], { cwd: execBase, env: alphaEnv, aioSymlink: aioLink });
      expect(result.code, result.err).toBe(0);
      return JSON.parse(result.out).items as Array<{ id: string; requestId?: string; kind: string; summary?: string }>;
    };
    const thread = await query(['--request', askId]);
    expect(thread.every((r) => r.requestId === askId)).toBe(true);
    const question = thread.find((r) => r.kind === 'ask');
    expect(question).toMatchObject({ summary: 'please review' });
    expect(question).not.toHaveProperty('body');
    expect(await query(['--original', question!.id])).toMatchObject([{ id: question!.id, requestId: askId, body: fullQuestion }]);
    expect(await query(['--request', 'ask_' + '0'.repeat(32)])).toEqual([]);

    // Agent timer below default policy.timerMinSeconds (60s) is refused with exit 65 bad_request.
    const tTooShort = await runCli('exec-aio', ['timer', 'set', '30s', 'too-soon', '--json'], {
      cwd: execBase,
      env: alphaEnv,
      aioSymlink: aioLink,
    });
    expect(tTooShort.code).toBe(65);
    expect(JSON.parse(tTooShort.out)).toMatchObject({ ok: false, error: { code: 'bad_request' } });

    // Owner timer (bypasses minDelayMs) wakes remote hosted s:alpha directly as a system input.
    const hasPingTimer = (c: Record<string, any>) =>
      c.call === 'startTurn' &&
      Array.isArray(c.inputs) &&
      c.inputs.some((i: { text?: string }) => typeof i.text === 'string' && i.text.includes('ping-timer'));
    const turnsBefore = calls(record).filter(hasPingTimer).length;
    const ownerTimer = await withOwnerClient((c) => c.listenTimerAdd({ target: 's:alpha', delayMs: 120, note: 'ping-timer', clientId: 'tm-1' }));
    expect(ownerTimer.state).toBe('armed');
    await waitFor('remote timer wake delivered as system turn', () => calls(record).filter(hasPingTimer).length > turnsBefore);

    // Long-poll `listen wait` still captures incoming tell items over agent.rpc.
    const waitTellPromise = runCli('exec-aio', ['listen', 'wait', '--for', 'tell', '--timeout', '5s', '--json'], {
      cwd: execBase,
      env: alphaEnv,
      aioSymlink: aioLink,
    });
    const tBeta2 = await runCli('exec-aio', ['tell', 's:alpha', 'wake-waiter', '--json'], {
      cwd: execBase,
      env: betaEnv,
      aioSymlink: aioLink,
    });
    expect(tBeta2.code, tBeta2.err).toBe(0);
    const lWait = await waitTellPromise;
    expect(lWait.code, lWait.err).toBe(0);
    expect(JSON.parse(lWait.out).items[0]).toMatchObject({ kind: 'tell', summary: 'wake-waiter' });

    // List armed timer, pause, resume, & cancel via both `aio listen timer` alias and `aio timer`, then stop listener.
    const tCancelable = JSON.parse(
      (await runCli('exec-aio', ['listen', 'timer', 'add', 's:alpha', '60s', 'later', '--json'], { cwd: execBase, env: alphaEnv, aioSymlink: aioLink })).out,
    );
    const tList = await runCli('exec-aio', ['listen', 'timer', 'list', '--json'], { cwd: execBase, env: alphaEnv, aioSymlink: aioLink });
    expect(tList.code).toBe(0);
    expect(JSON.parse(tList.out).some((t: { id: string }) => t.id === tCancelable.id)).toBe(true);
    const tPaused = await runCli('exec-aio', ['timer', 'pause', tCancelable.id, '--json'], { cwd: execBase, env: alphaEnv, aioSymlink: aioLink });
    expect(tPaused.code, tPaused.err).toBe(0);
    expect(JSON.parse(tPaused.out)).toMatchObject({ id: tCancelable.id, state: 'paused' });
    const tResumed = await runCli('exec-aio', ['timer', 'resume', tCancelable.id, '--json'], { cwd: execBase, env: alphaEnv, aioSymlink: aioLink });
    expect(tResumed.code, tResumed.err).toBe(0);
    expect(JSON.parse(tResumed.out)).toMatchObject({ id: tCancelable.id, state: 'armed' });
    const tCancelled = await runCli('exec-aio', ['listen', 'timer', 'cancel', tCancelable.id, '--json'], {
      cwd: execBase,
      env: alphaEnv,
      aioSymlink: aioLink,
    });
    expect(tCancelled.code).toBe(0);
    expect(JSON.parse(tCancelled.out).state).toBe('cancelled');

    // Keep the explicit queue listener until both children are collected. Without it a detached
    // completion can wake an idle alpha before the wait on beta has even registered.
    // 3. aio wait child-filtering (P0-5): waiting on s:beta does NOT consume s:gamma's item!
    const waitChildPromise = runCli('exec-aio', ['wait', 's:beta', '--timeout', '15s', '--json'], {
      cwd: execBase,
      env: alphaEnv,
      aioSymlink: aioLink,
    });
    // Register a gamma wait too so gamma emits a session item on s:alpha BEFORE beta completes.
    const wGamma = await runCli('exec-aio', ['wait', 's:gamma', '--detach', '--json'], { cwd: execBase, env: alphaEnv, aioSymlink: aioLink });
    expect(wGamma.code, wGamma.err).toBe(0);
    await withOwnerClient(async (c) => {
      await c.input('s:gamma', 'gamma first');
      await new Promise((r) => setTimeout(r, 150));
      await c.input('s:beta', 'beta second');
    });
    const waitBetaRes = await waitChildPromise;
    expect(waitBetaRes.code, waitBetaRes.err).toBe(0);
    expect(JSON.parse(waitBetaRes.out)).toMatchObject({ kind: 'session', child: 's:beta' });
    expect(JSON.parse(waitBetaRes.out).requestId).not.toBe(JSON.parse(askRes.out).requestId);

    // Verify gamma's session item stayed untouched in queue!
    const gammaPull = await runCli('exec-aio', ['listen', 'next', '--once', '--for', 'session', '--child', 's:gamma', '--json'], {
      cwd: execBase,
      env: alphaEnv,
      aioSymlink: aioLink,
    });
    expect(gammaPull.code).toBe(0);
    expect(JSON.parse(gammaPull.out).items[0]).toMatchObject({ kind: 'session', child: 's:gamma' });

    const lStopped = await runCli('exec-aio', ['listen', 'stop', listener.id, '--json'], { cwd: execBase, env: alphaEnv, aioSymlink: aioLink });
    expect(lStopped.code).toBe(0);
    expect(JSON.parse(lStopped.out).state).toBe('stopped');

    // P1-2 review fix: `aio wait <bareRunId>` resolves run:<id> server-side, receives `finished` (doesn't hang),
    // and immediately returns 0 when already `done` (no 30s stall).
    const startTask = await runCli(
      'daemon',
      ['run', '--socket', socket, '--agent', 'taskRunner', '--run-id', 'bare_run_1', '--detach', '--', 'do', 'task'],
      { cwd: dir },
    );
    expect(startTask.code, startTask.err).toBe(0);
    const waitBareRun = await runCli('exec-aio', ['wait', 'bare_run_1', '--id', 'w-bare-1', '--timeout', '10s', '--json'], {
      cwd: execBase,
      env: alphaEnv,
      aioSymlink: aioLink,
    });
    expect(waitBareRun.code, waitBareRun.err).toBe(0);
    expect(JSON.parse(waitBareRun.out)).toMatchObject({ kind: 'session', child: 'run:bare_run_1', event: 'finished' });
    const doneStart = Date.now();
    const waitDoneFast = await runCli('exec-aio', ['wait', 'bare_run_1', '--id', 'w-bare-1', '--timeout', '10s', '--json'], {
      cwd: execBase,
      env: alphaEnv,
      aioSymlink: aioLink,
    });
    expect(waitDoneFast.code, waitDoneFast.err).toBe(0);
    expect(Date.now() - doneStart).toBeLessThan(3_000);
    expect(JSON.parse(waitDoneFast.out)).toMatchObject({ child: 'run:bare_run_1', state: 'done' });

    // P2-2: malformed --route JSON returns usage exit 2 (not uncaught SyntaxError).
    const badRoute = await runCli(
      'exec-aio',
      ['schedule', 'add', '--id', 'bad-route', '--every', '5', '--route', '{bad', '--text', 'x', '--json'],
      { cwd: execBase, env: alphaEnv, aioSymlink: aioLink },
    );
    expect(badRoute.code).toBe(2);

    // 4. schedule add / list / remove (SC-3):
    const sAdd = await runCli('exec-aio', ['schedule', 'add', '--id', 'agent-sched', '--every', '5', '--text', 'self ping', '--json'], {
      cwd: execBase,
      env: alphaEnv,
      aioSymlink: aioLink,
    });
    expect(sAdd.code, sAdd.err).toBe(0);
    expect(JSON.parse(sAdd.out)).toMatchObject({ id: 'agent-sched', target: { sessionKey: 's:alpha' }, createdBy: 'session:s:alpha' });

    const sList = await runCli('exec-aio', ['schedule', 'list', '--json'], { cwd: execBase, env: alphaEnv, aioSymlink: aioLink });
    expect(sList.code).toBe(0);
    expect(JSON.parse(sList.out).schedules.map((x: { id: string }) => x.id)).not.toContain('beta-only');

    const sRem = await runCli('exec-aio', ['schedule', 'remove', 'agent-sched', '--json'], { cwd: execBase, env: alphaEnv, aioSymlink: aioLink });
    expect(sRem.code).toBe(0);

    // 5. Refusal matrix (daemon CLI & executor standalone CLI both return exit 77 & retryable: false):
    for (const [label, args] of [
      ['notify', ['notify', '--json']],
      ['requests', ['requests', '--json']],
      ['answer', ['answer', 's:beta', 'req_1', '--allow', '--json']],
      ['foreign listen add', ['listen', 'add', 's:beta', '--json']],
      ['foreign listen next', ['listen', 'next', 's:beta', '--once', '--json']],
      ['schedule --to-host', ['schedule', 'add', '--id', 'bad1', '--every', '5', '--to-host', '--text', 'x', '--json']],
      ['schedule foreign session', ['schedule', 'add', '--id', 'bad2', '--every', '5', '--session', 's:beta', '--text', 'x', '--json']],
      ['schedule remove owner', ['schedule', 'remove', 'owner-sched', '--json']],
    ] as const) {
      const r1 = await runCli('exec-aio', [...args], { cwd: execBase, env: alphaEnv, aioSymlink: aioLink });
      const r2 = await runCli('daemon', [...args], { cwd: execBase, env: alphaEnv });
      for (const r of [r1, r2]) {
        expect(r.code, `${label} exit code`).toBe(77);
        expect(JSON.parse(r.out), `${label} json error`).toMatchObject({
          ok: false,
          error: { code: 'forbidden', retryable: false },
        });
      }
    }

    // Wrong/malformed token -> exit 77, unauthorized, retryable: false.
    const badTok = await runCli(
      'exec-aio',
      ['whoami', '--json'],
      {
        cwd: execBase,
        env: { AIO_SOCKET: reachSocket, AIO_SESSION_PASS: 'aios_h_wrongwrongwrongw_invalidinvalidinvalidinvalidinvalidinvalidin' },
        aioSymlink: aioLink,
      },
    );
    expect(badTok.code).toBe(77);
    expect(JSON.parse(badTok.out)).toMatchObject({ ok: false, error: { code: 'unauthorized', retryable: false } });
    void machineId;
    void gammaPass;
    void gammaOpen;
  }, 120_000);

  it('A2 + A3: handles link down, host restart across rebinds, executor restart mid-call, --id dedup, and untokened calls #HX-12 #PL-11', async () => {
    const alphaEnv = { AIO_SOCKET: reachSocket, AIO_SESSION_PASS: alphaPass };

    // A3: untokened call on reach.sock with observe disabled -> exit 69 unsupported;
    // unauthenticated frame without session.hello or session.prove (explicit daemon socket override) -> exit 77 unauthorized.
    const untokened = await runCli('exec-aio', ['whoami', '--json'], { cwd: execBase, env: { AIO_SOCKET: reachSocket }, aioSymlink: aioLink });
    expect(untokened.code).toBe(69);
    expect(JSON.parse(untokened.out)).toMatchObject({ ok: false, error: { code: 'unsupported', retryable: false } });
    const unauthDirect = await runCli('daemon', ['whoami', '--json'], { cwd: execBase, env: { AIO_SOCKET: reachSocket } });
    expect(unauthDirect.code).toBe(77);
    expect(JSON.parse(unauthDirect.out)).toMatchObject({ ok: false, error: { code: 'unauthorized', retryable: false } });

    // A2 Idempotent retry (--id / clientId) on listen.add & listen.timer.add:
    const la1 = JSON.parse((await runCli('exec-aio', ['listen', 'add', '--id', 'idem-l', '--json'], { cwd: execBase, env: alphaEnv, aioSymlink: aioLink })).out);
    const la2 = JSON.parse((await runCli('exec-aio', ['listen', 'add', '--id', 'idem-l', '--json'], { cwd: execBase, env: alphaEnv, aioSymlink: aioLink })).out);
    expect(la2.id).toBe(la1.id);

    const lt1 = JSON.parse(
      (await runCli('exec-aio', ['listen', 'timer', 'add', 's:alpha', '60s', 'survive-both', '--id', 'idem-t', '--json'], { cwd: execBase, env: alphaEnv, aioSymlink: aioLink })).out,
    );
    const lt2 = JSON.parse(
      (await runCli('exec-aio', ['listen', 'timer', 'add', 's:alpha', '60s', 'survive-both', '--id', 'idem-t', '--json'], { cwd: execBase, env: alphaEnv, aioSymlink: aioLink })).out,
    );
    expect(lt2.id).toBe(lt1.id);

    // Primary `aio timer` command over reach.sock WITHOUT a session key:
    const rtSet = await runCli('exec-aio', ['timer', 'set', '2m', 'remote check', '--json'], { cwd: execBase, env: alphaEnv, aioSymlink: aioLink });
    expect(rtSet.code, rtSet.err).toBe(0);
    const rtTimer = JSON.parse(rtSet.out) as { id: string; target: string; state: string; note: string };
    expect(rtTimer).toMatchObject({ target: 's:alpha', state: 'armed', note: 'remote check' });

    const rtList = await runCli('exec-aio', ['timer', 'list', '--json'], { cwd: execBase, env: alphaEnv, aioSymlink: aioLink });
    expect(rtList.code, rtList.err).toBe(0);
    const listedTimers = JSON.parse(rtList.out) as Array<{ id: string }>;
    expect(listedTimers.some((t) => t.id === rtTimer.id)).toBe(true);

    const rtCancel = await runCli('exec-aio', ['timer', 'cancel', rtTimer.id, '--json'], { cwd: execBase, env: alphaEnv, aioSymlink: aioLink });
    expect(rtCancel.code, rtCancel.err).toBe(0);
    expect(JSON.parse(rtCancel.out)).toMatchObject({ id: rtTimer.id, state: 'cancelled' });

    // A2 Host link down: fails fast (< 2s) over reach.sock with host_unreachable, retryable: true, exit 75.
    proxy.blackhole = true;
    proxy.cut();
    await waitFor('executor to notice link down', async () => (await machine())?.live === false);
    const { LocalClient } = await import('../../kernel/src/index.js');
    const t0 = Date.now();
    const rpcErr = await LocalClient.connect(reachSocket, { token: alphaPass, retryTimeoutMs: 0 })
      .then((c) => {
        c.close();
        return undefined;
      })
      .catch((e: unknown) => e);
    expect(Date.now() - t0).toBeLessThan(2_000);
    expect(rpcErr).toMatchObject({ code: 'host_unreachable' });
    const downRes = await runCli('exec-aio', ['whoami', '--json'], { cwd: execBase, env: alphaEnv, aioSymlink: aioLink });
    expect(downRes.code).toBe(75);
    expect(JSON.parse(downRes.out)).toMatchObject({ ok: false, error: { code: 'host_unreachable', retryable: true } });

    // Bring link back; host restarts cleanly on same data dir -> existing alphaPass still works & timer survives!
    proxy.blackhole = false;
    await waitFor('executor back online before host restart', async () => (await machine())?.live === true);

    await stopDaemon('SIGTERM');
    await startDaemon();
    await waitFor('executor reconnects to restarted host', async () => (await machine())?.live === true);

    const afterHostRestart = await runCli('exec-aio', ['whoami', '--json'], { cwd: execBase, env: alphaEnv, aioSymlink: aioLink });
    expect(afterHostRestart.code, afterHostRestart.err).toBe(0);
    expect(JSON.parse(afterHostRestart.out)).toMatchObject({ session: 's:alpha', scope: 'session' });

    const timersAfterHostRestart = JSON.parse(
      (await runCli('exec-aio', ['listen', 'timer', 'list', '--json'], { cwd: execBase, env: alphaEnv, aioSymlink: aioLink })).out,
    );
    expect(timersAfterHostRestart.filter((t: { id: string }) => t.id === lt1.id)).toHaveLength(1);

    // A2 Executor restart mid-call: drain queue, start `aio listen wait`, SIGKILL executor once listen.next is in flight,
    // verify fail-fast 75 executor_disconnected, restart executor -> same reachSocket rebound -> calls succeed & timer survives!
    for (;;) {
      const d = await runCli('exec-aio', ['listen', 'next', '--once', '--json'], { cwd: execBase, env: alphaEnv, aioSymlink: aioLink });
      expect(d.code).toBe(0);
      if (JSON.parse(d.out).items.length === 0) break;
    }
    const listenNextBefore = proxy.seen('up', 'rpc').filter((f) => f.json.op === 'listen.next').length;
    const midPoll = startProc(aioLink, ['listen', 'wait', '--timeout', '20s', '--json'], {
      cwd: execBase,
      env: alphaEnv,
    });
    await waitFor(
      'new listen.wait in flight on host',
      () => proxy.seen('up', 'rpc').filter((f) => f.json.op === 'listen.next').length > listenNextBefore,
    );
    exec!.child.kill('SIGKILL');
    await exec!.exited;
    await midPoll.exited;
    expect(midPoll.child.exitCode, midPoll.out() + midPoll.err()).toBe(75);
    expect(JSON.parse(midPoll.out())).toMatchObject({ ok: false, error: { code: 'executor_disconnected', retryable: true } });

    runExec();
    await waitFor('restarted executor online + reach.sock rebound', async () => (await machine())?.live === true && existsSync(reachSocket));

    const afterExecRestart = await runCli('exec-aio', ['listen', 'timer', 'list', '--json'], { cwd: execBase, env: alphaEnv, aioSymlink: aioLink });
    expect(afterExecRestart.code, afterExecRestart.err).toBe(0);
    expect(JSON.parse(afterExecRestart.out).filter((t: { id: string }) => t.id === lt1.id)).toHaveLength(1);

    // Trigger rebuild via new input after executor restart and verify session token env still injected from persisted file!
    await withOwnerClient((c) => c.input('s:alpha', 'post executor restart turn'));
    await waitFor('headless rebuild open after executor restart', () => {
      const rebuildOpens = calls(record).filter((c) => c.call === 'open' && c.resume !== undefined);
      return rebuildOpens.find((c) => c.env?.AIO_SESSION_PASS === alphaPass);
    });
  }, 120_000);
});
