import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseExecSrc, type SessionEvent } from '@agents-io/protocol';
import { ask } from '../../../harness/remote/src/feature.js';
import { FaultProxy, freePort } from './fault-proxy.js';
import { calls, fakeHarness, loader, root, tmp } from './helpers.js';

/*
 * The host's queue and turns across a host restart (docs/design/host-executor §9.3, §9.4, §7.3):
 * the daemon and `aio-exec` as two processes from source. An input sent while the machine is away
 * waits in the host's queue (the sender told once); the host restarts, gracefully or by SIGKILL;
 * the machine comes back; the input runs exactly once. And §13 case 4: the host killed while a turn
 * runs on the machine adopts it after the restart, and the turn completes there, never rerun.
 * Every case checks IN-1 (each input ends once) and HC-1 (each turn ends once) on the log.
 */

const CLI = join(root, 'packages', 'daemon', 'src', 'cli.ts');
const EXEC = join(root, 'packages', 'executor', 'src', 'main.ts');

interface Proc {
  child: ChildProcess;
  out: () => string;
  exited: Promise<void>;
}

const procs: Proc[] = [];

function start(args: string[], o: { cwd: string }): Proc {
  let out = '';
  const child = spawn(process.execPath, [...loader, ...args], { cwd: o.cwd, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, AIO_CONFIG: '', AIO_SOCKET: '' } });
  child.stdout!.on('data', (d) => (out += String(d)));
  child.stderr!.on('data', (d) => (out += String(d)));
  const exited = new Promise<void>((r) => child.once('exit', () => r()));
  const p = { child, out: () => out, exited };
  procs.push(p);
  return p;
}

async function waitFor<T>(what: string, pred: () => T | undefined | false | Promise<T | undefined | false>, ms = 30_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await pred();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}\n${logs()}`);
    await new Promise((r) => setTimeout(r, 50));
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

const events = (sessionKey: string): SessionEvent[] =>
  (db.prepare('SELECT json FROM events WHERE session_key = ? ORDER BY seq').all(sessionKey) as { json: string }[]).map((r) => JSON.parse(r.json) as SessionEvent);
const bodiesOf = (sessionKey: string, t: string) => events(sessionKey).filter((e) => e.body.t === t).map((e) => e.body as any);
const machine = async () => {
  const r = await ask(socket, { op: 'list' });
  return r.ok ? (r.value as { name: string; live: boolean }[]).find((m) => m.name === 'box-a') : undefined;
};
const logs = () => `--- daemon ---\n${daemon?.out().slice(-4000)}\n--- aio-exec ---\n${exec?.out().slice(-4000) ?? ''}`;
const startTurns = (turnId: string) => calls(record).filter((c) => c.call === 'startTurn' && c.turnId === turnId);

async function startDaemon(): Promise<void> {
  daemon = start([CLI, 'serve', '--config', configFile], { cwd: dir });
  await waitFor('the daemon to serve', () => daemon.out().includes('serving on') && daemon.out().includes('executors: listening'), 60_000);
}

async function stopDaemon(how: 'SIGTERM' | 'SIGKILL'): Promise<void> {
  daemon.child.kill(how);
  await daemon.exited;
}

function runExec(): Proc {
  exec = start([EXEC, 'run', '--state', stateDir, '--config', configPath], { cwd: execBase });
  return exec;
}

async function killExec(): Promise<void> {
  const p = exec!;
  p.child.kill('SIGKILL');
  await p.exited;
  await waitFor('the host to see the machine away', async () => (await machine())?.live === false, 15_000);
}

async function send(sessionKey: string, text: string): Promise<void> {
  const { LocalClient, readTokenFile, tokenPath } = await import('../../kernel/src/index.js');
  const c = await LocalClient.connect(socket);
  try {
    await c.hello({ token: readTokenFile(tokenPath(socket)), name: 'host-restart' });
    await c.input(sessionKey, text);
  } finally {
    await c.close();
  }
}

/** IN-1 and HC-1 on a session's log, and no duplicate executor rows. */
function checkLog(sessionKey: string): void {
  const evs = events(sessionKey);
  const admitted = new Set(evs.filter((e) => e.body.t === 'input.admitted' && (e.body as any).disposition !== 'queued').map((e) => (e.body as any).inputId));
  const ended = new Map<string, number>();
  for (const e of evs) {
    const b = e.body as any;
    if (b.t === 'input.consumed' || b.t === 'input.rejected') for (const id of b.inputIds) ended.set(id, (ended.get(id) ?? 0) + 1);
  }
  for (const id of admitted) expect(ended.get(id), `input ${id} ends once`).toBe(1);
  const started = evs.filter((e) => e.body.t === 'turn.started').map((e) => (e.body as any).turnId);
  const completed = evs.filter((e) => e.body.t === 'turn.completed').map((e) => (e.body as any).turnId);
  expect(new Set(started).size).toBe(started.length);
  expect([...completed].sort()).toEqual([...started].sort());
  const src = evs.filter((e) => e.src).map((e) => e.src!);
  expect(new Set(src).size, 'no duplicate rows').toBe(src.length);
}

beforeAll(async () => {
  dir = tmp('aio-hr-');
  mkdirSync(join(dir, 'work'));
  socket = join(dir, 'run', 'aio.sock');
  const listenPort = await freePort();
  proxy = new FaultProxy({ host: '127.0.0.1', port: listenPort });
  const proxyPort = await proxy.listen();
  configFile = join(dir, 'aio.config.json');
  writeFileSync(
    configFile,
    JSON.stringify({
      dataDir: dir,
      socketPath: socket,
      cwd: join(dir, 'work'),
      console: { enabled: false },
      policy: { owners: ['local:owner'] },
      local: { principal: 'local:owner' },
      harnesses: { box: { use: 'remote', machine: 'box-a', target: 'fake' } },
      executors: { listen: { host: '127.0.0.1', port: listenPort }, publicUrl: `http://127.0.0.1:${proxyPort}` },
    }),
  );
  await startDaemon();
  db = new DatabaseSync(join(dir, 'log.sqlite'), { readOnly: true });

  execBase = tmp('aio-hr-exec-');
  stateDir = join(execBase, 'state');
  const work = join(execBase, 'work');
  mkdirSync(work);
  record = join(execBase, 'record.jsonl');
  configPath = join(execBase, 'config.json');
  writeFileSync(configPath, JSON.stringify({ hosts: {}, harnesses: { fake: { use: 'bridge', command: process.execPath, args: [...loader, fakeHarness], env: { RECORD: record } } }, cwdRoots: [work], defaultCwd: work, observe: { enabled: false } }));

  // Set up directly (`--approved`): the first join gets its token and runs.
  const invite = start([CLI, 'executor', 'invite', 'box-a', '--approved', '--socket', socket], { cwd: dir });
  await invite.exited;
  const link = invite.out().split('\n')[0]!;
  exec = start([EXEC, 'join', link, '--state', stateDir, '--config', configPath], { cwd: execBase });
  await waitFor('the first connection', async () => (await machine())?.live === true, 60_000);
}, 120_000);

afterAll(async () => {
  for (const p of procs) if (p.child.exitCode === null && p.child.signalCode === null) p.child.kill('SIGKILL');
  await Promise.all(procs.map((p) => p.exited));
  db?.close();
  await proxy?.close();
});

/** An input sent while the machine is away, across a host restart (`how`), then the machine back. */
async function queuedAcrossRestart(how: 'SIGTERM' | 'SIGKILL'): Promise<void> {
  const key = `q-${how}`;
  await killExec();
  await send(key, `while away ${how}`);
  const notice = await waitFor('the away notice', () => bodiesOf(key, 'notice').find((b) => b.code === 'executor_away'));
  expect(notice.message).toBe('box-a is offline. Your message is queued and will run when it is back.');
  expect(bodiesOf(key, 'turn.started')).toEqual([]);

  await stopDaemon(how);
  expect(bodiesOf(key, 'input.rejected')).toEqual([]);
  await startDaemon();
  await waitFor('the queue taken back', () => daemon.out().includes(`${key}: 1 input(s) a previous process left queued wait again`));
  // Still waiting: nothing started, nothing rejected, and the sender is not told a second time.
  expect(bodiesOf(key, 'turn.started')).toEqual([]);
  expect(bodiesOf(key, 'input.rejected')).toEqual([]);
  expect(bodiesOf(key, 'notice').filter((b) => b.code === 'executor_away')).toHaveLength(1);

  runExec();
  const done = await waitFor('the turn to end', () => bodiesOf(key, 'turn.completed')[0], 60_000);
  expect(done).toMatchObject({ status: 'completed' });
  const turnId = bodiesOf(key, 'turn.started')[0].turnId;
  expect(startTurns(turnId)).toHaveLength(1);
  expect(bodiesOf(key, 'text.snapshot').some((b) => b.text === `echo: while away ${how}`)).toBe(true);
  expect(calls(record).filter((c) => c.call === 'startTurn' && c.inputs?.some((i: any) => i.text === `while away ${how}`))).toHaveLength(1);
  checkLog(key);
}

describe('the host queue across a host restart (host-executor §9.3, §9.4, §7.3)', () => {
  it('an input sent while the machine is away waits, survives a host graceful stop, and runs exactly once when the machine is back #IN-1 #RS-6 #HX-5 #HX-9', () => queuedAcrossRestart('SIGTERM'), 180_000);

  it('an input sent while the machine is away waits, survives a host crash, and runs exactly once when the machine is back #IN-1 #RS-6 #HX-5 #HX-9', () => queuedAcrossRestart('SIGKILL'), 180_000);

  it('§13 case 4: the host killed while a turn runs on the machine adopts it after the restart; it completes there, never rerun #HX-5 #HX-8 #HX-9 #IN-1', async () => {
    const key = 'adopt';
    await waitFor('the machine', async () => (await machine())?.live === true, 60_000);
    await send(key, 'tick 8 400');
    await waitFor('the turn to run on the machine', () => bodiesOf(key, 'item.completed').length >= 1, 30_000);
    const turnId = bodiesOf(key, 'turn.started')[0].turnId;
    await stopDaemon('SIGKILL');
    await startDaemon();
    const done = await waitFor('the turn to end', () => bodiesOf(key, 'turn.completed')[0], 90_000);
    expect(done).toMatchObject({ turnId, status: 'completed' });
    expect(bodiesOf(key, 'turn.adopted').map((b) => b.turnId)).toEqual([turnId]);
    expect(bodiesOf(key, 'item.completed').map((b) => b.item.itemId)).toEqual(Array.from({ length: 8 }, (_, i) => `tick-${i + 1}`));
    expect(startTurns(turnId)).toHaveLength(1);
    // One journal, one binding: the executor's rows rise without a duplicate.
    const xs = events(key).filter((e) => e.src).map((e) => parseExecSrc(e.src!)!.x);
    expect(xs).toEqual([...xs].sort((a, b) => a - b));
    checkLog(key);
  }, 180_000);
});
