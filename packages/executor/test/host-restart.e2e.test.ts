import { spawn, type ChildProcess } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseExecSrc, type SessionEvent } from '@agents-io/protocol';
import { privateHomesEnv } from '@agents-io/testkit';
import { ask } from '../../../harness/remote/src/feature.js';
import { FaultProxy, freePort } from './fault-proxy.js';
import { calls, fakeHarness, loader, root, tmp } from './helpers.js';
import { claudeDir, fixture, psText } from './observe/helpers.js';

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
  const child = spawn(process.execPath, [...loader, ...args], { cwd: o.cwd, stdio: ['ignore', 'pipe', 'pipe'], env: { ...privateHomesEnv(), AIO_CONFIG: '', AIO_SOCKET: '' } });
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
  await waitFor('the queue taken back', () => daemon.out().includes(`${key}: 1 queued input(s) restored from log`));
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

  it('survives two rapid host SIGKILL restarts while replaying observed backlog and keeps streaming post-replay events #HX-5 #HX-6 #HX-7', async () => {
    const d2 = tmp('aio-hr2-');
    mkdirSync(join(d2, 'work'));
    const sock2 = join(d2, 'run', 'aio.sock');
    const port2 = await freePort();
    const cfg2 = join(d2, 'aio.config.json');
    writeFileSync(
      cfg2,
      JSON.stringify({
        dataDir: d2,
        socketPath: sock2,
        cwd: join(d2, 'work'),
        console: { enabled: false },
        policy: { owners: ['local:owner'] },
        local: { principal: 'local:owner' },
        harnesses: { box: { use: 'remote', machine: 'box-r', target: 'fake' } },
        executors: { listen: { host: '127.0.0.1', port: port2 }, publicUrl: `http://127.0.0.1:${port2}` },
      }),
    );

    const execBase2 = tmp('aio-hr2-exec-');
    const state2 = join(execBase2, 'state');
    const work2 = join(execBase2, 'src', 'app');
    mkdirSync(work2, { recursive: true });
    const rec2 = join(execBase2, 'record.jsonl');
    const sessionUuid = '5b1e0c2a-1111-4c2d-9e3f-0a1b2c3d4e5f';
    const tSec = Math.floor(Date.now() / 1000) - 60;
    const cdir = claudeDir(execBase2);
    const agent = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    const lines = readFileSync(fixture('typed-turn.jsonl'), 'utf8').split('\n').filter(Boolean);
    const cut = lines.findIndex((l) => l.includes('toolu_todo1')) + 1;
    cdir.registry(agent.pid!, { sessionId: sessionUuid, cwd: work2, procStartSec: tSec, status: 'busy' });
    const transcript = cdir.transcript(work2, sessionUuid, []);
    appendFileSync(transcript, lines.slice(0, cut).join('\n') + '\n');
    const psFile = join(execBase2, 'ps.txt');
    writeFileSync(
      psFile,
      psText([
        { pid: 91001, ppid: 1, startSec: tSec - 100, command: '/Applications/iTerm.app/Contents/MacOS/iTerm2' },
        { pid: 91002, ppid: 91001, startSec: tSec - 50, command: '-zsh' },
        { pid: agent.pid!, ppid: 91002, startSec: tSec, command: 'claude' },
      ]),
    );
    const execCfg2 = join(execBase2, 'config.json');
    writeFileSync(
      execCfg2,
      JSON.stringify({
        hosts: {},
        harnesses: { fake: { use: 'bridge', command: process.execPath, args: [...loader, fakeHarness], env: { RECORD: rec2 } } },
        cwdRoots: [execBase2],
        defaultCwd: work2,
        observe: { claudeConfigDirs: [cdir.dir], harnesses: ['claude-code'], herdr: 'off' },
      }),
    );

    const localProcs: Proc[] = [];
    const spawnLocal = (args: string[], o: { cwd: string; env?: Record<string, string> }): Proc => {
      let out = '';
      const child = spawn(process.execPath, [...loader, ...args], {
        cwd: o.cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...privateHomesEnv(), AIO_CONFIG: '', AIO_SOCKET: '', ...o.env },
      });
      child.stdout!.on('data', (d) => (out += String(d)));
      child.stderr!.on('data', (d) => (out += String(d)));
      const exited = new Promise<void>((r) => child.once('exit', () => r()));
      const p = { child, out: () => out, exited };
      localProcs.push(p);
      return p;
    };

    let dProc!: Proc;
    let eProc!: Proc;
    let db2: DatabaseSync | undefined;

    const startD2 = async () => {
      dProc = spawnLocal([CLI, 'serve', '--config', cfg2], { cwd: d2 });
      await waitFor2('double-restart daemon to serve', () => dProc.out().includes('serving on') && dProc.out().includes('executors: listening'), 60_000);
    };
    const killD2 = async () => {
      dProc.child.kill('SIGKILL');
      await dProc.exited;
    };
    const logs2 = () => `--- daemon2 ---\n${dProc?.out().slice(-4000) ?? ''}\n--- aio-exec2 ---\n${eProc?.out().slice(-4000) ?? ''}`;
    const waitFor2 = async <T>(what: string, pred: () => T | undefined | false | Promise<T | undefined | false>, ms = 30_000): Promise<T> => {
      const deadline = Date.now() + ms;
      for (;;) {
        const v = await pred();
        if (v) return v;
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}\n${logs2()}`);
        await new Promise((r) => setTimeout(r, 50));
      }
    };
    const machine2 = async () => {
      const r = await ask(sock2, { op: 'list' });
      return r.ok ? (r.value as { name: string; live: boolean; machineId: string }[]).find((m) => m.name === 'box-r') : undefined;
    };
    const events2 = (sk: string): SessionEvent[] =>
      (db2!.prepare('SELECT json FROM events WHERE session_key = ? ORDER BY seq').all(sk) as { json: string }[]).map((r) => JSON.parse(r.json) as SessionEvent);
    const bodies2 = (sk: string, t: string) => events2(sk).filter((e) => e.body.t === t).map((e) => e.body as any);

    const turnLines = (idx: number, text: string) => {
      const uId = `u-r-${idx}`;
      const aId = `a-r-${idx}`;
      const sId = `s-r-${idx}`;
      const pId = `p-r-${idx}`;
      const ts = new Date(Date.now() + idx * 10).toISOString();
      return [
        JSON.stringify({
          parentUuid: null,
          isSidechain: false,
          promptId: pId,
          promptSource: 'typed',
          origin: { kind: 'human' },
          turnPromptId: pId,
          turnPosition: { promptIndex: idx, turnIndex: 0 },
          type: 'user',
          message: { role: 'user', content: `prompt-${idx}` },
          uuid: uId,
          timestamp: ts,
          permissionMode: 'default',
          userType: 'external',
          entrypoint: 'cli',
          cwd: work2,
          sessionId: sessionUuid,
          version: '2.1.322',
        }),
        JSON.stringify({
          parentUuid: uId,
          isSidechain: false,
          message: { model: 'claude-test-1', id: `msg_r_${idx}`, type: 'message', role: 'assistant', content: [{ type: 'text', text }], stop_reason: 'end_turn', usage: { input_tokens: 5, output_tokens: 5 } },
          requestId: `req_r_${idx}`,
          apiBlockIndex: 0,
          type: 'assistant',
          uuid: aId,
          timestamp: ts,
          userType: 'external',
          entrypoint: 'cli',
          cwd: work2,
          sessionId: sessionUuid,
          version: '2.1.322',
        }),
        JSON.stringify({
          parentUuid: aId,
          isSidechain: false,
          type: 'system',
          subtype: 'turn_duration',
          durationMs: 100,
          messageCount: 2,
          isMeta: false,
          uuid: sId,
          timestamp: ts,
          userType: 'external',
          entrypoint: 'cli',
          cwd: work2,
          sessionId: sessionUuid,
          version: '2.1.322',
        }),
      ].join('\n');
    };

    try {
      await startD2();
      db2 = new DatabaseSync(join(d2, 'log.sqlite'), { readOnly: true });

      const inv = spawnLocal([CLI, 'executor', 'invite', 'box-r', '--approved', '--socket', sock2], { cwd: d2 });
      await inv.exited;
      const inviteLink = inv.out().split('\n')[0]!;
      eProc = spawnLocal([EXEC, 'join', inviteLink, '--state', state2, '--config', execCfg2], {
        cwd: execBase2,
        env: { AIO_EXEC_OBSERVE_PS: psFile, AIO_EXEC_OBSERVE_SCAN_MS: '200' },
      });
      const m = await waitFor2('box-r connected', async () => {
        const cur = await machine2();
        return cur?.live ? cur : undefined;
      }, 60_000);

      // Wait for observed agent to appear, then adopt it.
      await waitFor2('observed entry listed', async () => {
        const listProc = spawnLocal([CLI, 'observe', '--socket', sock2], { cwd: d2 });
        await listProc.exited;
        return listProc.out().includes('claude') ? true : undefined;
      }, 30_000);
      const adoptProc = spawnLocal([CLI, 'observe', 'adopt', sessionUuid, '--socket', sock2], { cwd: d2 });
      await adoptProc.exited;
      expect(adoptProc.child.exitCode).toBe(0);

      // The host session that follows it: a placed session of a configured agent (#305), recorded with its conversation.
      const obsKey = await waitFor2('the followed session', () =>
        (db2!.prepare('SELECT session_key FROM module_executors_observe WHERE machine_id = ? AND native_ids LIKE ?').get(m.machineId, `%${sessionUuid}%`) as { session_key: string } | undefined)?.session_key,
      30_000);
      await waitFor2('initial observed bound & tool item', () => bodies2(obsKey, 'session.bound').length >= 1 && bodies2(obsKey, 'item.completed').length >= 1, 30_000);

      // Also start a concurrent driven turn so multiple bindings replay together.
      const drvKey = 'drv-double';
      const { LocalClient, readTokenFile, tokenPath } = await import('../../kernel/src/index.js');
      const send2 = async (sk: string, text: string) => {
        const c = await LocalClient.connect(sock2);
        try {
          await c.hello({ token: readTokenFile(tokenPath(sock2)), name: 'double-restart' });
          await c.input(sk, text);
        } finally {
          await c.close();
        }
      };
      await send2(drvKey, 'tick 10 300');
      await waitFor2('driven turn running', () => bodies2(drvKey, 'item.completed').length >= 1, 30_000);

      // Restart #1: SIGKILL daemon while finishing p-0001 and appending a 15-turn backlog to the observed transcript.
      await killD2();
      const backlog = lines.slice(cut).join('\n') + '\n' + Array.from({ length: 15 }, (_, i) => turnLines(i + 1, `backlog-msg-${i + 1}`)).join('\n') + '\n';
      appendFileSync(transcript, backlog);
      await new Promise((r) => setTimeout(r, 600));

      // Bring daemon #2 up and immediately SIGKILL it within ~1s while executor reconnects/replays.
      await startD2();
      await new Promise((r) => setTimeout(r, 400));
      await killD2();

      // Bring daemon #3 up and let replay settle.
      await startD2();
      await waitFor2('box-r reconnected on daemon #3', async () => ((await machine2())?.live ? true : undefined), 60_000);
      await waitFor2(
        'replayed observed backlog applied',
        () => bodies2(obsKey, 'text.snapshot').some((b) => b.text === 'backlog-msg-15'),
        60_000,
      );
      await waitFor2('driven turn completed after double restart', () => bodies2(drvKey, 'turn.completed')[0], 60_000);

      // Append a post-replay observed turn and verify the followed session still streams it without losing its stream.
      appendFileSync(transcript, turnLines(99, 'post-replay-sentinel') + '\n');
      await waitFor2(
        'post-replay observed event streamed',
        () => bodies2(obsKey, 'text.snapshot').some((b) => b.text === 'post-replay-sentinel'),
        30_000,
      );

      expect(bodies2(obsKey, 'notice').filter((b) => b.code === 'session_ended')).toEqual([]);
      const obsRow = db2.prepare('SELECT ended_at, forgotten_at FROM module_executors_observe WHERE session_key = ?').get(obsKey) as { ended_at: number | null; forgotten_at: number | null };
      expect(obsRow).toEqual({ ended_at: null, forgotten_at: null });

      const obsSrc = events2(obsKey).filter((e) => e.src).map((e) => e.src!);
      expect(new Set(obsSrc).size).toBe(obsSrc.length);
      const obsXs = obsSrc.map((s) => parseExecSrc(s)!.x);
      expect(obsXs).toEqual([...obsXs].sort((a, b) => a - b));

      // Driven session also passes IN-1 / HC-1 and can run a fresh turn post-replay.
      await send2(drvKey, 'after double restart');
      await waitFor2(
        'post-replay driven turn completed',
        () => bodies2(drvKey, 'text.snapshot').some((b) => b.text === 'echo: after double restart'),
        30_000,
      );
    } finally {
      for (const p of localProcs) if (p.child.exitCode === null && p.child.signalCode === null) p.child.kill('SIGKILL');
      if (agent.exitCode === null) agent.kill('SIGKILL');
      await Promise.all(localProcs.map((p) => p.exited));
      db2?.close();
    }
  }, 180_000);
});
