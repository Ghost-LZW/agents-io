import { spawn, type ChildProcess } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseExecSrc, type SessionEvent } from '@agents-io/protocol';
import { privateHomesEnv } from '@agents-io/testkit';
import { ask } from '../../../harness/remote/src/feature.js';
import { freePort } from './fault-proxy.js';
import { loader, root, tmp } from './helpers.js';
import { claudeDir, fixture, psText } from './observe/helpers.js';

/*
 * The proof of observe-only increment 1b (docs/design/observe-only §11, §12 "End to end"): the daemon
 * (`aio serve` with the `executors` module) and `aio-exec` as two processes from source. On the
 * executor's machine a fake terminal agent: a live child process (so `kill(pid, 0)` holds) whose
 * Claude registry file and hand-written transcript lie in a temp Claude config dir, found through an
 * injected process list (`AIO_EXEC_OBSERVE_PS`, test only). The owner lists it with `aio observe` and
 * adopts it with `aio observe adopt 1`; its turns, tools and answers show in the host's session log; a
 * typed input is refused read only; an executor SIGKILL mid-turn leaves no duplicate rows; its exit
 * drains the transcript, ends the open turn ambiguous, and the session stays, startable again (decision 68).
 */

const CLI = join(root, 'packages', 'daemon', 'src', 'cli.ts');
const EXEC = join(root, 'packages', 'executor', 'src', 'main.ts');
const SESSION = '5b1e0c2a-1111-4c2d-9e3f-0a1b2c3d4e5f';
const T = Math.floor(Date.now() / 1000) - 60;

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

async function cli(args: string[], cwd: string): Promise<{ code: number | null; out: string }> {
  const p = start(args, { cwd });
  await p.exited;
  return { code: p.child.exitCode, out: p.out() };
}

let dir: string;
let socket: string;
let daemon: Proc;
let db: DatabaseSync;
let execBase: string;
let stateDir: string;
let configPath: string;
let psFile: string;
let transcript: string;
let agent: ChildProcess;
let exec: Proc | undefined;
let key: string;

const lines = readFileSync(fixture('typed-turn.jsonl'), 'utf8').split('\n').filter(Boolean);
const cut = lines.findIndex((l) => l.includes('toolu_todo1')) + 1;
const events = (sessionKey: string): SessionEvent[] =>
  (db.prepare('SELECT json FROM events WHERE session_key = ? ORDER BY seq').all(sessionKey) as { json: string }[]).map((r) => JSON.parse(r.json) as SessionEvent);
const bodiesOf = (sessionKey: string, t: string) => events(sessionKey).filter((e) => e.body.t === t).map((e) => e.body as any);
const logs = () => `--- daemon ---\n${daemon.out().slice(-4000)}\n--- aio-exec ---\n${exec?.out().slice(-4000) ?? ''}`;
/** The host session that follows a conversation on a machine (`module_executors_observe`), once there is one. */
const followedKey = (machineId: string, nativeId: string): string | undefined =>
  (db.prepare('SELECT session_key FROM module_executors_observe WHERE machine_id = ? AND native_ids LIKE ?').get(machineId, `%${nativeId}%`) as { session_key: string } | undefined)?.session_key;
const machine = async () => {
  const r = await ask(socket, { op: 'list' });
  return r.ok ? (r.value as { name: string; state: string; live: boolean; machineId: string }[]).find((m) => m.name === 'box-o') : undefined;
};

function runExec(): Proc {
  exec = start([EXEC, 'run', '--state', stateDir, '--config', configPath], { cwd: execBase, env: { AIO_EXEC_OBSERVE_PS: psFile, AIO_EXEC_OBSERVE_SCAN_MS: '300' } });
  return exec;
}

/** No row twice, every turn started once and ended once, `x` rising per journal (HC-1, HX-6). */
function checkLog(sessionKey: string): void {
  const evs = events(sessionKey);
  const src = evs.filter((e) => e.src).map((e) => e.src!);
  expect(new Set(src).size, 'no duplicate rows').toBe(src.length);
  const started = evs.filter((e) => e.body.t === 'turn.started').map((e) => (e.body as any).turnId);
  expect(new Set(started).size, 'each turn started once').toBe(started.length);
  const completed = evs.filter((e) => e.body.t === 'turn.completed').map((e) => (e.body as any).turnId);
  expect(new Set(completed).size, 'each turn ended once').toBe(completed.length);
  const items = evs.filter((e) => e.body.t === 'item.completed').map((e) => (e.body as any).item.itemId);
  expect(new Set(items).size, 'each item once').toBe(items.length);
  const byJid = new Map<string, number[]>();
  for (const s of src) {
    const p = parseExecSrc(s)!;
    byJid.set(`${p.jid}:${p.bid}`, [...(byJid.get(`${p.jid}:${p.bid}`) ?? []), p.x]);
  }
  for (const xs of byJid.values()) for (let i = 1; i < xs.length; i++) expect(xs[i]!, 'x rises').toBeGreaterThan(xs[i - 1]!);
}

beforeAll(async () => {
  dir = tmp('aio-obs-');
  mkdirSync(join(dir, 'work'));
  socket = join(dir, 'run', 'aio.sock');
  const port = await freePort();
  const config = {
    dataDir: dir,
    socketPath: socket,
    cwd: join(dir, 'work'),
    console: { enabled: false },
    policy: { owners: ['local:owner'] },
    local: { principal: 'local:owner' },
    harnesses: { box: { use: 'remote', machine: 'box-o', target: 'fake' } },
    executors: { listen: { host: '127.0.0.1', port }, publicUrl: `http://127.0.0.1:${port}` },
  };
  writeFileSync(join(dir, 'aio.config.json'), JSON.stringify(config));
  daemon = start([CLI, 'serve', '--config', join(dir, 'aio.config.json')], { cwd: dir });
  await waitFor('the daemon to serve', () => daemon.out().includes('serving on') && daemon.out().includes('executors: listening'), 60_000, () => daemon.out());
  db = new DatabaseSync(join(dir, 'log.sqlite'), { readOnly: true });

  // The executor's machine: a Claude config dir with a terminal agent someone started by hand.
  execBase = tmp('aio-obs-exec-');
  stateDir = join(execBase, 'state');
  const work = join(execBase, 'src', 'app');
  mkdirSync(work, { recursive: true });
  const c = claudeDir(execBase);
  agent = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  c.registry(agent.pid!, { sessionId: SESSION, cwd: work, procStartSec: T, status: 'busy' });
  transcript = c.transcript(work, SESSION, []);
  appendFileSync(transcript, lines.slice(0, cut).join('\n') + '\n');
  psFile = join(execBase, 'ps.txt');
  writeFileSync(
    psFile,
    psText([
      { pid: 90001, ppid: 1, startSec: T - 100, command: '/Applications/iTerm.app/Contents/MacOS/iTerm2' },
      { pid: 90002, ppid: 90001, startSec: T - 50, command: '-zsh' },
      { pid: agent.pid!, ppid: 90002, startSec: T, command: 'claude' },
    ]),
  );
  configPath = join(execBase, 'config.json');
  writeFileSync(configPath, JSON.stringify({ hosts: {}, harnesses: {}, cwdRoots: [execBase], defaultCwd: work, pane: { kinds: [] }, observe: { claudeConfigDirs: [c.dir], harnesses: ['claude-code'], herdr: 'off' } }));
}, 90_000);

afterAll(async () => {
  for (const p of procs) if (p.child.exitCode === null && p.child.signalCode === null) p.child.kill('SIGKILL');
  if (agent && agent.exitCode === null) agent.kill('SIGKILL');
  await Promise.all(procs.map((p) => p.exited));
  db?.close();
});

describe('a terminal agent followed by the host (observe-only 1b, decision 68)', () => {
  it('aio observe lists it; the host follows it at once, its turn, tools and answer in the host session; aio observe adopt 1 is idempotent; typed input is refused read only #OV-8', async () => {
    const before = await cli([CLI, 'observe', '--socket', socket], dir);
    expect(before.code, before.out).toBe(0);
    expect(before.out).toMatch(/no terminal agents seen/);

    const invite = await cli([CLI, 'executor', 'invite', 'box-o', '--approved', '--socket', socket], dir);
    expect(invite.code, invite.out).toBe(0);
    const link = invite.out.split('\n')[0]!;
    exec = start([EXEC, 'join', link, '--state', stateDir, '--config', configPath], { cwd: execBase, env: { AIO_EXEC_OBSERVE_PS: psFile, AIO_EXEC_OBSERVE_SCAN_MS: '300' } });
    const m = await waitFor('the executor to connect', async () => {
      const x = await machine();
      return x?.live && x;
    }, 60_000, logs);
    // The session it is followed as: a placed session of a configured agent (#305), recorded with its conversation.
    key = await waitFor('the followed session', () => followedKey(m.machineId, SESSION), 30_000, logs);

    const listed = await waitFor('the terminal agent in aio observe', async () => {
      const r = await cli([CLI, 'observe', '--socket', socket], dir);
      return /\b1\s+box-o\s+d_/.test(r.out) && r;
    }, 30_000, logs);
    expect(listed.out).toMatch(/claude/);
    // The list itself is metadata only: no title, nothing of the conversation (OV-8).
    expect(listed.out).not.toMatch(/Run the tests|generated title/);

    // Followed as soon as it is listed, with nobody adopting it (decision 68): its turn is in the host log.
    await waitFor('the plan item in the host log', () => bodiesOf(key, 'item.started').some((b) => b.item.itemId === 'toolu_todo1'), 30_000, logs);

    // `aio observe adopt 1` stays idempotent: the same key, no second session.
    const adopt = await cli([CLI, 'observe', 'adopt', '1', '--socket', socket], dir);
    expect(adopt.code, adopt.out + logs()).toBe(0);
    expect(adopt.out).toContain(key);
    expect(bodiesOf(key, 'session.bound')[0]).toMatchObject({ nativeId: `${m.machineId}/${SESSION}`, observe: { input: 'none', where: 'iTerm2' } });
    expect(bodiesOf(key, 'turn.started')).toEqual([expect.objectContaining({ turnId: 'o:p-0001', initiator: 'foreign' })]);
    expect(bodiesOf(key, 'item.completed').some((b) => b.item.type === 'user_message')).toBe(true);
    // The executor's transcript cursor never reaches the host.
    expect(JSON.stringify(events(key))).not.toMatch(/"obs"|turnStart/);

    const sessions = await ask(socket, { op: 'observed' });
    expect(sessions.ok && (sessions.value as any[])[0]).toMatchObject({ session: key, machine: 'box-o' });

    // Typed input: refused with the read-only reason, to the sender.
    const { LocalClient, readTokenFile, tokenPath } = await import('../../kernel/src/index.js');
    const c = await LocalClient.connect(socket);
    try {
      await c.hello({ token: readTokenFile(tokenPath(socket)), name: 'observe-e2e' });
      await c.input(key, 'please fix it');
    } catch {
      // the refusal may come back as the command's error
    } finally {
      await c.close();
    }
    const rej = await waitFor('the input refused', () => bodiesOf(key, 'input.rejected')[0], 30_000, logs);
    expect(rej.reason).toMatch(/^read_only: /);
    expect(bodiesOf(key, 'turn.started')).toHaveLength(1);
    const sessionList = await (async () => {
      const cl = await LocalClient.connect(socket);
      try {
        await cl.hello({ token: readTokenFile(tokenPath(socket)), name: 'observe-e2e' });
        return (await cl.sessions()) as any[];
      } finally {
        await cl.close();
      }
    })();
    expect(sessionList.find((s) => s.sessionKey === key)).toMatchObject({ observed: { machine: m.machineId, input: 'none', where: 'iTerm2' } });
    checkLog(key);
  }, 180_000);

  it('executor SIGKILL mid-turn: it reopens the binding by itself and the turn completes with no duplicate rows #OV-6 #HX-6', async () => {
    appendFileSync(transcript, lines.slice(cut, cut + 2).join('\n') + '\n');
    await waitFor('the plan result in the host log', () => bodiesOf(key, 'item.completed').some((b) => b.item.itemId === 'toolu_todo1'), 30_000, logs);
    exec!.child.kill('SIGKILL');
    await exec!.exited;
    await waitFor('the host to see the machine away', async () => (await machine())?.live === false, 30_000, logs);
    appendFileSync(transcript, lines.slice(cut + 2).join('\n') + '\n');
    runExec();
    const done = await waitFor('the turn to complete', () => bodiesOf(key, 'turn.completed')[0], 60_000, logs);
    expect(done).toMatchObject({ turnId: 'o:p-0001', status: 'completed' });
    expect(bodiesOf(key, 'text.snapshot').filter((b) => b.final)).toEqual([expect.objectContaining({ text: 'One test fails: parses dates.\n\nIt is off by one day.' })]);
    checkLog(key);
  }, 120_000);

  it('the terminal agent exits: its last lines are drained, the open turn ends ambiguous, and the session stays, startable again (its conversation is kept)', async () => {
    const next = JSON.parse(lines.find((l) => l.includes('"promptId":"p-0001"') && l.includes('"type":"user"'))!);
    const typed = { ...next, uuid: 'u-0101', promptId: 'p-0002', turnPromptId: 'p-0002', message: { role: 'user', content: 'and now the other test' } };
    appendFileSync(transcript, JSON.stringify(typed) + '\n');
    await waitFor('the second turn', () => bodiesOf(key, 'turn.started').length === 2, 30_000, logs);
    agent.kill('SIGKILL');
    await new Promise((r) => agent.once('exit', r));
    writeFileSync(psFile, psText([{ pid: 90001, ppid: 1, startSec: T - 100, command: '/Applications/iTerm.app/Contents/MacOS/iTerm2' }]));
    const end = await waitFor('the second turn to end', () => bodiesOf(key, 'turn.completed').find((b) => b.turnId === 'o:p-0002'), 30_000, logs);
    expect(end).toMatchObject({ status: 'ambiguous', error: { code: 'process_exited' } });
    // Its conversation is still there, so it is not ended (#277, decision 68): it stays startable again as a pane session
    // whose terminal UI exited, and this executor, with no claude-code harness that runs in a tab, says why it cannot start
    // it again yet and what to do.
    const said = await waitFor('the exit said', () => bodiesOf(key, 'notice').find((b) => b.code === 'other' && /^the terminal agent exited; /.test(b.message)), 30_000, logs);
    expect(said.message).toMatch(/it cannot start again here yet: no claude-code harness in .* runs in a herdr tab .*: add one, then send again$/);
    expect(bodiesOf(key, 'notice').filter((b) => b.code === 'session_ended')).toEqual([]);
    expect(bodiesOf(key, 'notice').filter((b) => b.code === 'other' && b.message === 'the terminal agent exited')).toHaveLength(0);
    checkLog(key);
  }, 120_000);
});
