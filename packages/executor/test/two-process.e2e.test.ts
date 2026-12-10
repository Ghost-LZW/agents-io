import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import { EXEC_SUBPROTOCOL, execMachineToken, parseExecSrc, type SessionEvent } from '@agents-io/protocol';
import { privateHomesEnv } from '@agents-io/testkit';
import { ask } from '../../../harness/remote/src/feature.js';
import { FaultProxy, freePort } from './fault-proxy.js';
import { calls, fakeHarness, loader, root, tmp } from './helpers.js';

/*
 * The proof of the first increment (docs/design/host-executor §12.3): the daemon (`aio serve`, with
 * the `executors` module and a `remote` harness instance) and `aio-exec` as two processes from
 * source, each with its own directory, linked over loopback through a fault proxy. As a person
 * would: `aio executor invite`, `aio-exec join <link>` (it waits), `aio executor approve`, and the
 * executor's first connection with its token. Then the §13 cases this increment covers: 1 (executor
 * SIGKILL mid-turn), 3 (SIGKILL before the command reached its journal), 6 (link cut mid-turn), 8
 * (data frames duplicated both ways), a host `open` with a refused field, and a wrong token.
 * Every case also checks IN-1 (each input ends once) and HC-1 (each turn ends once) on the log.
 */

const CLI = join(root, 'packages', 'daemon', 'src', 'cli.ts');
const EXEC = join(root, 'packages', 'executor', 'src', 'main.ts');

interface Proc {
  child: ChildProcess;
  out: () => string;
  exited: Promise<void>;
}

const procs: Proc[] = [];

function start(args: string[], o: { cwd: string; env?: Record<string, string> }): Proc {
  let out = '';
  const child = spawn(process.execPath, [...loader, ...args], { cwd: o.cwd, stdio: ['ignore', 'pipe', 'pipe'], env: { ...privateHomesEnv(), AIO_CONFIG: '', AIO_SOCKET: '', ...o.env } });
  child.stdout!.on('data', (d) => (out += String(d)));
  child.stderr!.on('data', (d) => (out += String(d)));
  const exited = new Promise<void>((r) => child.once('exit', () => r()));
  const p = { child, out: () => out, exited };
  procs.push(p);
  return p;
}

async function waitFor<T>(what: string, pred: () => T | undefined | false | Promise<T | undefined | false>, ms = 30_000, also?: () => string): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await pred();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}${also ? `\n${also()}` : ''}`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

/** One CLI command to completion: its exit code and output. */
async function cli(args: string[], cwd: string): Promise<{ code: number | null; out: string }> {
  const p = start(args, { cwd });
  await p.exited;
  return { code: p.child.exitCode, out: p.out() };
}

let dir: string;
let socket: string;
let daemon: Proc;
let db: DatabaseSync;
let proxy: FaultProxy;
let listenPort: number;
let execBase: string;
let stateDir: string;
let configPath: string;
let record: string;
let exec: Proc | undefined;
let machineId: string;

const events = (sessionKey: string): SessionEvent[] =>
  (db.prepare('SELECT json FROM events WHERE session_key = ? ORDER BY seq').all(sessionKey) as { json: string }[]).map((r) => JSON.parse(r.json) as SessionEvent);
const bodiesOf = (sessionKey: string, t: string) => events(sessionKey).filter((e) => e.body.t === t).map((e) => e.body as any);
const live = async () => {
  const r = await ask(socket, { op: 'list' });
  return r.ok ? (r.value as { name: string; state: string; live: boolean; machineId: string }[]).find((m) => m.name === 'box-a') : undefined;
};
const logs = () => `--- daemon ---\n${daemon.out().slice(-4000)}\n--- aio-exec ---\n${exec?.out().slice(-4000) ?? ''}`;

async function send(sessionKey: string, text: string): Promise<void> {
  // The owner's local client, as `aio send` does: an input to the session, answered once admitted.
  const { LocalClient, readTokenFile, tokenPath } = await import('../../kernel/src/index.js');
  const c = await LocalClient.connect(socket);
  try {
    await c.hello({ token: readTokenFile(tokenPath(socket)), name: 'two-process' });
    await c.input(sessionKey, text);
  } finally {
    await c.close();
  }
}

/** The session's one turn so far, ended: its id, end and the inputs' terminal events. */
async function turnEnded(sessionKey: string, n = 1) {
  const done = await waitFor(`turn ${n} of ${sessionKey} to end`, () => bodiesOf(sessionKey, 'turn.completed').length >= n && bodiesOf(sessionKey, 'turn.completed'), 60_000, logs);
  return done[n - 1];
}

/** IN-1 and HC-1 on a session's log: every admitted input ends once; every started turn ends once; src rows unique and gapless per journal. */
function checkLog(sessionKey: string): void {
  const evs = events(sessionKey);
  const admitted = new Set(evs.filter((e) => e.body.t === 'input.admitted' && (e.body as any).disposition !== 'queued').map((e) => (e.body as any).inputId));
  const ended = new Map<string, number>();
  for (const e of evs) {
    const b = e.body as any;
    if (b.t === 'input.consumed' || b.t === 'input.rejected') for (const id of b.inputIds) ended.set(id, (ended.get(id) ?? 0) + 1);
  }
  // A requeued input (IN-2) is admitted again as `queued`: one terminal event in the end.
  for (const id of admitted) expect(ended.get(id), `input ${id} ends once`).toBe(1);
  const started = evs.filter((e) => e.body.t === 'turn.started').map((e) => (e.body as any).turnId);
  const completed = evs.filter((e) => e.body.t === 'turn.completed').map((e) => (e.body as any).turnId);
  expect(new Set(started).size).toBe(started.length);
  expect([...completed].sort()).toEqual([...started].sort());
  const src = evs.filter((e) => e.src).map((e) => e.src!);
  expect(new Set(src).size, 'no duplicate rows').toBe(src.length);
  const byJid = new Map<string, number[]>();
  for (const s of src) {
    const p = parseExecSrc(s)!;
    byJid.set(`${p.jid}:${p.bid}`, [...(byJid.get(`${p.jid}:${p.bid}`) ?? []), p.x]);
  }
  for (const xs of byJid.values()) for (let i = 1; i < xs.length; i++) expect(xs[i]!, 'x rises').toBeGreaterThan(xs[i - 1]!);
}

const startTurns = (turnId: string) => calls(record).filter((c) => c.call === 'startTurn' && c.turnId === turnId);

function runExec(): Proc {
  exec = start([EXEC, 'run', '--state', stateDir, '--config', configPath], { cwd: execBase });
  return exec;
}

async function killExec(): Promise<void> {
  const p = exec!;
  p.child.kill('SIGKILL');
  await p.exited;
  await waitFor('the host to see the machine away', async () => (await live())?.live === false, 15_000, logs);
}

beforeAll(async () => {
  dir = tmp('aio-2p-');
  mkdirSync(join(dir, 'work'));
  socket = join(dir, 'run', 'aio.sock');
  listenPort = await freePort();
  proxy = new FaultProxy({ host: '127.0.0.1', port: listenPort });
  const proxyPort = await proxy.listen();
  const config = {
    dataDir: dir,
    socketPath: socket,
    cwd: join(dir, 'work'),
    console: { enabled: false },
    policy: { owners: ['local:owner'] },
    local: { principal: 'local:owner' },
    harnesses: { box: { use: 'remote', machine: 'box-a', target: 'fake' } },
    executors: { listen: { host: '127.0.0.1', port: listenPort }, publicUrl: `http://127.0.0.1:${proxyPort}` },
  };
  writeFileSync(join(dir, 'aio.config.json'), JSON.stringify(config));
  daemon = start([CLI, 'serve', '--config', join(dir, 'aio.config.json')], { cwd: dir });
  await waitFor('the daemon to serve', () => daemon.out().includes('serving on') && daemon.out().includes('executors: listening'), 60_000, () => daemon.out());
  db = new DatabaseSync(join(dir, 'log.sqlite'), { readOnly: true });

  // The executor's machine: its own state and config; the bridge's fake harness as `fake`.
  execBase = tmp('aio-2p-exec-');
  stateDir = join(execBase, 'state');
  const work = join(execBase, 'work');
  mkdirSync(work);
  record = join(execBase, 'record.jsonl');
  configPath = join(execBase, 'config.json');
  writeFileSync(configPath, JSON.stringify({ hosts: {}, harnesses: { fake: { use: 'bridge', command: process.execPath, args: [...loader, fakeHarness], env: { RECORD: record } } }, cwdRoots: [work], defaultCwd: work, observe: { enabled: false } }));
}, 90_000);

afterAll(async () => {
  for (const p of procs) if (p.child.exitCode === null && p.child.signalCode === null) p.child.kill('SIGKILL');
  await Promise.all(procs.map((p) => p.exited));
  db?.close();
  await proxy?.close();
});

describe('the daemon and aio-exec as two processes (host-executor §12.3)', () => {
  it('invite, join, approve: the executor connects with its token and runs a turn #HX-1 #HX-8', async () => {
    const invite = await cli([CLI, 'executor', 'invite', 'box-a', '--socket', socket], dir);
    expect(invite.code, invite.out).toBe(0);
    const link = invite.out.split('\n')[0]!;
    expect(link).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/executor\/join\/aioi_[a-z2-7]{26}$/);

    // One command on the machine: it waits for the owner's tap, then runs.
    exec = start([EXEC, 'join', link, '--state', stateDir, '--config', configPath], { cwd: execBase });
    await waitFor('the join to wait for approval', async () => (await live())?.state === 'pending', 30_000, logs);
    const approve = await cli([CLI, 'executor', 'approve', 'box-a', '--socket', socket], dir);
    expect(approve.code, approve.out).toBe(0);
    const m = await waitFor('the first connection', async () => {
      const x = await live();
      return x?.live && x;
    }, 30_000, logs);
    machineId = m.machineId;
    expect(proxy.links).toBe(1);
    expect(db.prepare('SELECT used_at IS NOT NULL AS used FROM module_executors_invites').get()).toEqual({ used: 1 });

    await send('s1', 'hello');
    const end = await turnEnded('s1');
    expect(end).toMatchObject({ status: 'completed' });
    const started = bodiesOf('s1', 'turn.started');
    // Durable dispatch: the lane wrote turn.started (with the outbox row); the executor's copy was dropped.
    expect(started).toHaveLength(1);
    expect(started[0]).toMatchObject({ initiator: 'host' });
    expect(events('s1').find((e) => e.body.t === 'turn.started')!.src).toBeUndefined();
    expect(startTurns(started[0].turnId)).toHaveLength(1);
    expect(bodiesOf('s1', 'text.snapshot').some((b) => b.text === 'echo: hello')).toBe(true);
    checkLog('s1');
  }, 120_000);

  it('a wrong token is refused at the upgrade with 401, and the machine stays connected #HX-1', async () => {
    const status = await new Promise<number | 'open'>((resolve) => {
      const ws = new WebSocket(`ws://127.0.0.1:${listenPort}/executor`, [EXEC_SUBPROTOCOL], { headers: { authorization: `Bearer ${execMachineToken(machineId, 'W'.repeat(43))}` }, perMessageDeflate: false });
      ws.on('unexpected-response', (_req, res) => {
        resolve(res.statusCode ?? 0);
        ws.terminate();
      });
      ws.on('open', () => {
        resolve('open');
        ws.terminate();
      });
      ws.on('error', () => undefined);
    });
    expect(status).toBe(401);
    expect((await live())?.live).toBe(true);
  }, 30_000);

  it('a host open carrying a refused field (env) is answered field_refused, naming it; the input is rejected #IN-1 #HX-2', async () => {
    proxy.openExtra = { env: { HOST_ONLY: '1' } };
    try {
      await send('s-field', 'hello');
      const rej = await waitFor('the input to be rejected', () => bodiesOf('s-field', 'input.rejected')[0], 30_000, logs);
      expect(rej.reason).toMatch(/^start_failed: .*env/);
      const res = proxy.seen('up', 'res').find((f) => f.json.ok === false && f.json.error?.code === 'field_refused');
      expect(res?.json.error.message).toMatch(/env/);
      expect(bodiesOf('s-field', 'turn.started')).toEqual([]);
      expect(calls(record).some((c) => c.call === 'open' && c.env?.HOST_ONLY)).toBe(false);
    } finally {
      proxy.openExtra = undefined;
    }
    checkLog('s-field');
  }, 60_000);

  it('§13 case 8: every data frame duplicated both ways: commands answered replayed, no duplicate rows, one startTurn #HX-5', async () => {
    const before = proxy.frames.length;
    proxy.duplicate = true;
    try {
      await send('s8', 'tick 3 50');
      const end = await turnEnded('s8');
      expect(end).toMatchObject({ status: 'completed' });
    } finally {
      proxy.duplicate = false;
    }
    const turnId = bodiesOf('s8', 'turn.started')[0].turnId;
    expect(startTurns(turnId)).toHaveLength(1);
    const ups = proxy.frames.slice(before).filter((f) => f.dir === 'up' && f.json.t === 'res');
    expect(ups.some((f) => f.json.replayed === true)).toBe(true);
    expect(bodiesOf('s8', 'item.completed').map((b) => b.item.itemId)).toEqual(['tick-1', 'tick-2', 'tick-3']);
    checkLog('s8');
  }, 90_000);

  it('§13 case 6: the link cut mid-turn: the executor reconnects, replays, the turn completes; x gapless #HX-6', async () => {
    const linksBefore = proxy.links;
    await send('s6', 'tick 8 150');
    await waitFor('two items before the cut', () => bodiesOf('s6', 'item.completed').length >= 2, 30_000, logs);
    proxy.cut();
    const end = await turnEnded('s6');
    expect(end).toMatchObject({ status: 'completed' });
    expect(proxy.links).toBeGreaterThan(linksBefore);
    expect(bodiesOf('s6', 'item.completed').map((b) => b.item.itemId)).toEqual(Array.from({ length: 8 }, (_, i) => `tick-${i + 1}`));
    const turnId = bodiesOf('s6', 'turn.started')[0].turnId;
    expect(startTurns(turnId)).toHaveLength(1);
    // One journal, one binding: x without a hole across the cut.
    const xs = events('s6').filter((e) => e.src).map((e) => parseExecSrc(e.src!)!.x);
    expect(xs.length).toBeGreaterThan(8);
    checkLog('s6');
    const all = proxy.frames.filter((f) => f.dir === 'up' && f.json.t === 'ev' && f.json.bid === parseExecSrc(events('s6').find((e) => e.src)!.src!)!.bid);
    const seenX = [...new Set(all.map((f) => f.json.x as number))].sort((a, b) => a - b);
    expect(seenX).toEqual(seenX.map((_, i) => seenX[0]! + i));
  }, 90_000);

  it('§13 case 3: SIGKILL before the command reached the executor: the same cid is resent, the turn runs once #IN-1 #HX-5', async () => {
    await send('s3', 'first');
    await turnEnded('s3', 1);
    // The next startTurn leaves the host (state `sent`) but never arrives; then the executor dies.
    proxy.blackholeFrom = (j) => j.t === 'cmd' && j.op === 'startTurn';
    await send('s3', 'second');
    const lost = await waitFor('the host to send the startTurn', () => proxy.seen('down', 'cmd').find((f) => f.dropped && f.json.op === 'startTurn'), 30_000, logs);
    proxy.blackholeFrom = undefined;
    await killExec();
    runExec();
    const end = await turnEnded('s3', 2);
    expect(end).toMatchObject({ status: 'completed' });
    const turnId = bodiesOf('s3', 'turn.started')[1].turnId;
    expect(lost.json.turnId).toBe(turnId);
    const sends = proxy.seen('down', 'cmd').filter((f) => f.json.op === 'startTurn' && f.json.turnId === turnId);
    expect(sends.length).toBeGreaterThanOrEqual(2);
    expect(new Set(sends.map((f) => f.json.cid)).size).toBe(1);
    expect(startTurns(turnId)).toHaveLength(1);
    expect(bodiesOf('s3', 'text.snapshot').some((b) => b.text === 'echo: second')).toBe(true);
    checkLog('s3');
  }, 120_000);

  it('§13 case 1: SIGKILL mid-turn: the turn ends ambiguous executor_restarted, its input rejected, never started again #IN-1 #HX-5 #HX-8', async () => {
    await send('s1k', 'long work');
    const turnId = await waitFor('the turn to run on the machine', () => {
      const t = bodiesOf('s1k', 'turn.started')[0];
      return t && startTurns(t.turnId).length === 1 && t.turnId;
    }, 30_000, logs);
    // Its first events are in the log (the executor's journal had them before it sent them).
    await waitFor('the session bound', () => bodiesOf('s1k', 'session.bound').length > 0, 30_000, logs);
    await killExec();
    runExec();
    const end = await turnEnded('s1k');
    expect(end).toMatchObject({ turnId, status: 'ambiguous', error: { code: 'executor_restarted', retryable: false } });
    const rejected = bodiesOf('s1k', 'input.rejected');
    expect(rejected).toHaveLength(1);
    expect(rejected[0].reason).toBe('ambiguous');
    expect(startTurns(turnId)).toHaveLength(1);
    checkLog('s1k');

    // The session goes on: the next turn runs on a rebuilt harness that resumes the native session.
    await send('s1k', 'again');
    const next = await turnEnded('s1k', 2);
    expect(next).toMatchObject({ status: 'completed' });
    expect(calls(record).filter((c) => c.call === 'open' && c.resume !== undefined).length).toBeGreaterThan(0);
    // Never rerun: still the one startTurn for the first turn, over both executor processes.
    expect(startTurns(turnId)).toHaveLength(1);
    checkLog('s1k');
  }, 120_000);
});
