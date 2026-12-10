import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type BodyOf, type Decision, type SessionEvent } from '@agents-io/protocol';
import { privateHomesEnv } from '@agents-io/testkit';
import { ask } from '../../../harness/remote/src/feature.js';
import { FaultProxy, freePort } from './fault-proxy.js';
import { calls, fakeHarness, loader, root, tmp } from './helpers.js';

/*
 * Headless remote `respond` end-to-end (docs/design/host-executor §5.3, §6.7, §9.3; INVARIANTS
 * HX-11, HX-4, RQ-1): two real processes (`aio serve` and `aio-exec`), driving the bridge fake
 * harness across a TCP fault proxy. Covers approvals and questions answered from the host,
 * durability and at-most-once delivery across a dropped link, a host SIGKILL (both before and
 * after the decision is logged), an executor SIGKILL, and requests the harness cancels or loses
 * on exit resolving as withdrawn (`decision: null, by: 'runtime_cancelled'`), never as answered.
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
  const child = spawn(process.execPath, [...loader, ...args], {
    cwd: o.cwd,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...privateHomesEnv(), AIO_CONFIG: '', AIO_SOCKET: '' },
  });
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
const bodiesOf = <T extends SessionEvent['body']['t']>(sessionKey: string, t: T): BodyOf<T>[] =>
  events(sessionKey)
    .filter((e) => e.body.t === t)
    .map((e) => e.body as BodyOf<T>);
const machine = async () => {
  const r = await ask(socket, { op: 'list' });
  return r.ok ? (r.value as { name: string; live: boolean; features?: string[] }[]).find((m) => m.name === 'box-a') : undefined;
};
const logs = () => `--- daemon ---\n${daemon?.out().slice(-4000)}\n--- aio-exec ---\n${exec?.out().slice(-4000) ?? ''}`;
const respondCalls = (requestId: string) => calls(record).filter((c) => c.call === 'respond' && c.requestId === requestId);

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

async function withClient<T>(fn: (c: InstanceType<(typeof import('../../kernel/src/index.js'))['LocalClient']>) => Promise<T>): Promise<T> {
  const { LocalClient, readTokenFile, tokenPath } = await import('../../kernel/src/index.js');
  const c = await LocalClient.connect(socket);
  try {
    await c.hello({ token: readTokenFile(tokenPath(socket)), name: 'respond-e2e' });
    return await fn(c);
  } finally {
    await c.close();
  }
}

const send = (sessionKey: string, text: string) => withClient((c) => c.input(sessionKey, text).then(() => undefined));
const resolveReq = (sessionKey: string, requestId: string, decision: Decision) =>
  withClient((c) => c.command({ type: 'resolve', sessionKey, requestId, decision, onBehalfOf: 'local:owner' }));

/** IN-1, HC-1, RQ-1 (each request resolves once), and no duplicate executor rows. */
function checkLog(sessionKey: string): void {
  const evs = events(sessionKey);
  const admitted = new Set(evs.filter((e) => e.body.t === 'input.admitted' && e.body.disposition !== 'queued').map((e) => e.body.t === 'input.admitted' ? e.body.inputId : ''));
  const ended = new Map<string, number>();
  for (const e of evs) {
    if (e.body.t === 'input.consumed' || e.body.t === 'input.rejected') {
      for (const id of e.body.inputIds) ended.set(id, (ended.get(id) ?? 0) + 1);
    }
  }
  for (const id of admitted) expect(ended.get(id), `input ${id} ends once`).toBe(1);
  const started = evs.filter((e) => e.body.t === 'turn.started').map((e) => (e.body as BodyOf<'turn.started'>).turnId);
  const completed = evs.filter((e) => e.body.t === 'turn.completed').map((e) => (e.body as BodyOf<'turn.completed'>).turnId);
  expect(new Set(started).size).toBe(started.length);
  expect([...completed].sort()).toEqual([...started].sort());
  const resolvedIds = evs.filter((e) => e.body.t === 'request.resolved').map((e) => (e.body as BodyOf<'request.resolved'>).requestId);
  expect(new Set(resolvedIds).size, 'each request resolves at most once (RQ-1)').toBe(resolvedIds.length);
  const src = evs.filter((e) => e.src).map((e) => e.src!);
  expect(new Set(src).size, 'no duplicate executor rows').toBe(src.length);
}

beforeAll(async () => {
  dir = tmp('aio-resp-');
  mkdirSync(join(dir, 'work'));
  socket = join(dir, 'run', 'aio.sock');
  const listenPort = await freePort();
  proxy = new FaultProxy({ host: '127.0.0.1', port: listenPort });
  const proxyPort = await proxy.listen();

  // Tiny policy module that asks `local:owner` for every request (approvals and questions alike),
  // reloaded automatically across daemon restarts.
  const askModule = join(dir, 'ask-owner.mjs');
  writeFileSync(
    askModule,
    `export default {
      id: 'test-ask-owner',
      kind: 'feature',
      needs: [],
      setup: () => ({
        hooks: {
          resolver: () => ({ kind: 'human', principals: ['local:owner'], routes: [] }),
        },
      }),
    };\n`,
  );

  configFile = join(dir, 'aio.config.json');
  writeFileSync(
    configFile,
    JSON.stringify({
      dataDir: dir,
      socketPath: socket,
      cwd: join(dir, 'work'),
      console: { enabled: false },
      policy: { owners: ['local:owner'], answerOnBehalf: true },
      local: { principal: 'local:owner' },
      harnesses: { box: { use: 'remote', machine: 'box-a', target: 'fake' } },
      executors: { listen: { host: '127.0.0.1', port: listenPort }, publicUrl: `http://127.0.0.1:${proxyPort}` },
      modules: [{ use: 'module', module: askModule }],
    }),
  );
  await startDaemon();
  db = new DatabaseSync(join(dir, 'log.sqlite'), { readOnly: true });

  execBase = tmp('aio-resp-exec-');
  stateDir = join(execBase, 'state');
  const work = join(execBase, 'work');
  mkdirSync(work);
  record = join(execBase, 'record.jsonl');
  configPath = join(execBase, 'config.json');
  writeFileSync(
    configPath,
    JSON.stringify({
      hosts: {},
      harnesses: { fake: { use: 'bridge', command: process.execPath, args: [...loader, fakeHarness], env: { RECORD: record } } },
      cwdRoots: [work],
      defaultCwd: work,
      observe: { enabled: false },
    }),
  );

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

describe('headless remote respond (host-executor §5.3, §6.7, §9.3; HX-11)', () => {
  it('declares remote.respond and respond.driven, and delivers approvals and questions from the host to the driven harness once #HX-11 #RQ-1', async () => {
    const feats = await withClient(async (c) => (await c.features()));
    expect(feats).toContain('remote.respond');
    const m = await machine();
    expect(m?.live).toBe(true);

    // 1. Tool approval answered allow_once.
    const key = 'resp-basic';
    await send(key, 'approve req_a1');
    await waitFor('approval request opened', () => bodiesOf(key, 'request.opened').find((b) => b.requestId === 'req_a1'));
    await resolveReq(key, 'req_a1', { kind: 'allow_once' });
    await waitFor('approval turn completed', () => bodiesOf(key, 'turn.completed')[0]);
    expect(bodiesOf(key, 'text.snapshot').some((b) => b.text === 'approved:req_a1:allow_once')).toBe(true);
    expect(bodiesOf(key, 'request.resolved').filter((b) => b.requestId === 'req_a1')).toEqual([
      expect.objectContaining({ requestId: 'req_a1', decision: { kind: 'allow_once' }, by: expect.objectContaining({ kind: 'human', id: 'local:owner' }) }),
    ]);
    expect(respondCalls('req_a1')).toHaveLength(1);

    // 2. Structured question answered with `{ kind: 'answer', answers }`.
    await send(key, 'question req_q1');
    await waitFor('question request opened', () => bodiesOf(key, 'request.opened').find((b) => b.requestId === 'req_q1'));
    await resolveReq(key, 'req_q1', { kind: 'answer', answers: { q1: 'staging' } });
    await waitFor('question turn completed', () => bodiesOf(key, 'turn.completed')[1]);
    expect(bodiesOf(key, 'text.snapshot').some((b) => b.text === 'answered:req_q1:{"q1":"staging"}')).toBe(true);
    expect(respondCalls('req_q1')).toHaveLength(1);
    checkLog(key);
  }, 90_000);

  it('delivers a decision logged while the link is dropped once on reconnect (and deduplicates duplicated frames) #HX-11 #RQ-1', async () => {
    const key = 'resp-drop';
    await waitFor('machine live', async () => (await machine())?.live === true);
    await send(key, 'approve req_drop');
    await waitFor('req_drop opened', () => bodiesOf(key, 'request.opened').find((b) => b.requestId === 'req_drop'));

    // Cut the link and hold new connections while answering on the host.
    proxy.blackhole = true;
    try {
      proxy.cut();
      await waitFor('machine away', async () => (await machine())?.live === false, 15_000);

      await resolveReq(key, 'req_drop', { kind: 'allow_once' });
      // Durable in log and outbox immediately while away.
      expect(bodiesOf(key, 'request.resolved').find((b) => b.requestId === 'req_drop')).toMatchObject({ decision: { kind: 'allow_once' } });
      const turnId = bodiesOf(key, 'turn.started')[0]!.turnId;
      const expectedCid = `r:${turnId}:req_drop`;
      const outboxRow = db.prepare('SELECT cid, state FROM module_executors_outbox WHERE cid = ?').get(expectedCid) as { cid: string; state: string } | undefined;
      expect(outboxRow).toEqual({ cid: expectedCid, state: 'queued' });

      // Reconnect with every data frame duplicated both ways: the decision reaches the harness once and finishes the turn.
      proxy.duplicate = true;
      proxy.blackhole = false;
      await waitFor('req_drop turn completed', () => bodiesOf(key, 'turn.completed')[0], 60_000);
      expect(bodiesOf(key, 'text.snapshot').some((b) => b.text === 'approved:req_drop:allow_once')).toBe(true);
      expect(respondCalls('req_drop')).toHaveLength(1);
      // Settled `respond` outbox row has its `decision` scrubbed from `body_json`.
      const settledRow = db.prepare('SELECT state, body_json FROM module_executors_outbox WHERE cid = ?').get(expectedCid) as { state: string; body_json: string } | undefined;
      expect(settledRow?.state).toBe('done');
      expect(JSON.parse(settledRow!.body_json)).not.toHaveProperty('decision');
      checkLog(key);
    } finally {
      proxy.blackhole = false;
      proxy.duplicate = false;
    }
  }, 120_000);

  it('§13 case 7: host SIGKILL while a request is open keeps it answerable on restart without duplicate request.opened and answers it once #HX-11 #HX-9 #RQ-1 #RS-7', async () => {
    const key = 'resp-host-kill-open';
    await waitFor('machine live', async () => (await machine())?.live === true);
    await send(key, 'approve req_hr_open');
    await waitFor('req_hr_open opened', () => bodiesOf(key, 'request.opened').find((b) => b.requestId === 'req_hr_open'));

    await stopDaemon('SIGKILL');
    await startDaemon();
    // Request is hydrated into the restarted host's lane and immediately visible/answerable in requests.list,
    // without appending a duplicate `request.opened` when the executor reconnects & rebinds.
    const openList = await (async () => {
      const { LocalClient } = await import('../../kernel/src/index.js');
      const c = await LocalClient.connect(socket);
      try {
        return await c.requestsList({ sessionKey: key });
      } finally {
        await c.close();
      }
    })();
    expect(openList.requests).toEqual([
      expect.objectContaining({ sessionKey: key, requestId: 'req_hr_open', answerable: true }),
    ]);
    await waitFor('machine live after restart', async () => (await machine())?.live === true, 60_000);
    await new Promise((r) => setTimeout(r, 150));
    expect(bodiesOf(key, 'request.opened').filter((b) => b.requestId === 'req_hr_open')).toHaveLength(1);

    await resolveReq(key, 'req_hr_open', { kind: 'allow_once' });
    await waitFor('req_hr_open turn completed', () => bodiesOf(key, 'turn.completed')[0], 60_000);
    expect(bodiesOf(key, 'text.snapshot').some((b) => b.text === 'approved:req_hr_open:allow_once')).toBe(true);
    expect(respondCalls('req_hr_open')).toHaveLength(1);
    checkLog(key);
  }, 120_000);

  it('§13 case 23: host SIGKILL after decision is logged while link is down delivers the logged decision once on restart #HX-11 #RQ-1', async () => {
    const key = 'resp-host-kill-logged';
    await waitFor('machine live', async () => (await machine())?.live === true);
    await send(key, 'approve req_hr_dur');
    await waitFor('req_hr_dur opened', () => bodiesOf(key, 'request.opened').find((b) => b.requestId === 'req_hr_dur'));

    proxy.blackhole = true;
    proxy.cut();
    await waitFor('machine away', async () => (await machine())?.live === false, 15_000);

    await resolveReq(key, 'req_hr_dur', { kind: 'deny', message: 'not now' });
    // Kill host before the link ever comes back: the decision is already durable in SQLite.
    await stopDaemon('SIGKILL');
    proxy.blackhole = false;
    await startDaemon();

    await waitFor('req_hr_dur turn completed', () => bodiesOf(key, 'turn.completed')[0], 60_000);
    expect(bodiesOf(key, 'text.snapshot').some((b) => b.text === 'approved:req_hr_dur:deny')).toBe(true);
    expect(respondCalls('req_hr_dur')).toHaveLength(1);
    expect(bodiesOf(key, 'request.resolved').filter((b) => b.requestId === 'req_hr_dur')).toHaveLength(1);
    checkLog(key);
  }, 120_000);

  it('a request the harness no longer holds (executor SIGKILL, harness cancel, or harness exit) resolves as withdrawn, never as answered #HX-11 #HX-4', async () => {
    // 1. Harness cancels its own request.
    const keyCancel = 'resp-cancel';
    await waitFor('machine live', async () => (await machine())?.live === true);
    await send(keyCancel, 'cancel-req req_gone 80');
    await waitFor('cancel turn completed', () => bodiesOf(keyCancel, 'turn.completed')[0], 30_000);
    expect(bodiesOf(keyCancel, 'request.resolved').find((b) => b.requestId === 'req_gone')).toEqual({
      t: 'request.resolved',
      requestId: 'req_gone',
      decision: null,
      by: 'runtime_cancelled',
    });
    checkLog(keyCancel);

    // 2. Harness exits while holding a request -> executor onClosed withdraws it.
    const keyDie = 'resp-harness-exit';
    await send(keyDie, 'approve-die req_die 80');
    await waitFor('die turn completed', () => bodiesOf(keyDie, 'turn.completed')[0], 30_000);
    expect(bodiesOf(keyDie, 'request.resolved').find((b) => b.requestId === 'req_die')).toEqual({
      t: 'request.resolved',
      requestId: 'req_die',
      decision: null,
      by: 'runtime_cancelled',
    });
    expect(respondCalls('req_die')).toHaveLength(0);
    checkLog(keyDie);

    // 3. Executor SIGKILL while a request is open -> settleOrphans withdraws it as runtime_cancelled, never answered.
    const keyExecKill = 'resp-exec-kill';
    await send(keyExecKill, 'approve req_exec_kill');
    await waitFor('req_exec_kill opened', () => bodiesOf(keyExecKill, 'request.opened').find((b) => b.requestId === 'req_exec_kill'));
    await killExec();
    runExec();
    await waitFor('req_exec_kill resolved after executor restart', () => bodiesOf(keyExecKill, 'request.resolved').find((b) => b.requestId === 'req_exec_kill'), 60_000);
    expect(bodiesOf(keyExecKill, 'request.resolved').find((b) => b.requestId === 'req_exec_kill')).toEqual({
      t: 'request.resolved',
      requestId: 'req_exec_kill',
      decision: null,
      by: 'runtime_cancelled',
    });
    await waitFor('req_exec_kill turn settled ambiguous', () => bodiesOf(keyExecKill, 'turn.completed')[0], 30_000);
    expect(respondCalls('req_exec_kill')).toHaveLength(0);
    checkLog(keyExecKill);
  }, 120_000);
});
