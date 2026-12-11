import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { PastSession, SessionsPastAnswer } from '@agents-io/protocol';
import { privateHomesEnv } from '@agents-io/testkit';
import { ask } from '../../../harness/remote/src/feature.js';
import { freePort } from './fault-proxy.js';
import { loader, root, tmp } from './helpers.js';
import { claudeDir, fixture, psText } from './observe/helpers.js';

/*
 * Another machine's own earlier sessions (docs/design/session-placement §4.5 step 2; INVARIANTS
 * PL-10, OV-8): the daemon (`aio serve` with `executors`) and `aio-exec` as two processes from
 * source. On the executor's machine, fake native sessions in a temporary Claude config dir and
 * Codex home (its instances' `configDir` / `home`; their executables do not exist, so nothing is
 * started), and two terminal agents found through an injected process list. `aio sessions --past
 * --on box-p` lists that machine's sessions with titles, paged, filtered by directory; the one a
 * terminal process holds is `live` (its observed ref); once one is adopted (hosted) its native id is
 * listed once, as hosted; nothing of a title that is not hosted is in the host's data or output,
 * nor in the executor's journal.
 */

const CLI = join(root, 'packages', 'daemon', 'src', 'cli.ts');
const EXEC = join(root, 'packages', 'executor', 'src', 'main.ts');
const ADOPTED = '5b1e0c2a-1111-4c2d-9e3f-0a1b2c3d4e5f';
const LIVE = '6c2f1d3b-2222-4d3e-8f40-1b2c3d4e5f60';
const T = Math.floor(Date.now() / 1000) - 60;
const line = (v: unknown) => `${JSON.stringify(v)}\n`;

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

let dir: string;
let socket: string;
let daemon: Proc;
let exec: Proc | undefined;
let execBase: string;
let work: string;
let other: string;
const agents: ChildProcess[] = [];

const readSafe = (p: string) => {
  try {
    return readFileSync(p, 'latin1');
  } catch {
    return '';
  }
};
const filesUnder = (d: string): string => readdirSync(d).map((e) => (statSync(join(d, e)).isDirectory() ? filesUnder(join(d, e)) : readSafe(join(d, e)))).join('\n');
const logs = () => `--- daemon ---\n${daemon.out().slice(-4000)}\n--- aio-exec ---\n${exec?.out().slice(-4000) ?? ''}`;

async function cli(args: string[]): Promise<{ code: number | null; out: string }> {
  const p = start([CLI, ...args, '--socket', socket], { cwd: dir });
  await p.exited;
  return { code: p.child.exitCode, out: p.out() };
}

async function past(...args: string[]): Promise<SessionsPastAnswer> {
  const r = await cli(['sessions', '--past', '--on', 'box-p', '--json', ...args]);
  expect(r.code, r.out + logs()).toBe(0);
  return JSON.parse(r.out) as SessionsPastAnswer;
}

const ids = (a: { sessions: PastSession[] }) => a.sessions.map((s) => (s.hosted ? `hosted:${s.nativeId}` : `${s.kind}:${s.nativeId}`));

/** Titles of native sessions that are never hosted here: none of them may be stored on the host. */
// Of sessions the host does not hold: both terminal agents are followed as soon as they are listed (decision 68, #296), so theirs are the host's.
const NATIVE_TITLES = ['Refactor the parser', 'Add retries to the client', 'Elsewhere entirely'];

beforeAll(async () => {
  dir = tmp('aio-past-');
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
    harnesses: { box: { use: 'remote', machine: 'box-p', target: 'claude' } },
    executors: { listen: { host: '127.0.0.1', port }, publicUrl: `http://127.0.0.1:${port}` },
  };
  writeFileSync(join(dir, 'aio.config.json'), JSON.stringify(config));
  daemon = start([CLI, 'serve', '--config', join(dir, 'aio.config.json')], { cwd: dir });
  await waitFor('the daemon to serve', () => daemon.out().includes('serving on') && daemon.out().includes('executors: listening'), 60_000, () => daemon.out());

  // The executor's machine: Claude Code and Codex sessions in two directories, two terminal agents.
  execBase = tmp('aio-past-exec-');
  work = join(execBase, 'src', 'app');
  other = join(execBase, 'src', 'other');
  mkdirSync(work, { recursive: true });
  mkdirSync(other, { recursive: true });
  const c = claudeDir(execBase);
  const said = (cwd: string, text: string) => [
    { type: 'user', cwd, timestamp: new Date((T - 3600) * 1000).toISOString(), message: { role: 'user', content: text } },
    { type: 'assistant', cwd, message: { role: 'assistant', content: [{ type: 'text', text: 'ok' }] } },
  ];
  c.transcript(work, 'aaaa0001-0000-4000-8000-000000000001', said(work, 'Fix the README'), { mtimeSec: T - 400 });
  c.transcript(work, 'aaaa0002-0000-4000-8000-000000000002', said(work, 'Refactor the parser'), { mtimeSec: T - 300 });
  c.transcript(other, 'aaaa0003-0000-4000-8000-000000000003', said(other, 'Elsewhere entirely'), { mtimeSec: T - 100 });
  // A Codex session in the work directory.
  const codexHome = join(execBase, 'codex');
  const day = join(codexHome, 'sessions', '2026', '12', '01');
  mkdirSync(day, { recursive: true });
  const cxId = 'bbbb0001-0000-4000-8000-000000000001';
  const rollout = join(day, `rollout-2026-12-01T10-00-00-${cxId}.jsonl`);
  writeFileSync(rollout, line({ type: 'session_meta', payload: { id: cxId, cwd: work, timestamp: '2026-12-01T10:00:00.000Z', originator: 'codex_cli_rs', source: 'cli' } }));
  utimesSync(rollout, T - 200, T - 200);
  writeFileSync(join(codexHome, 'session_index.jsonl'), line({ id: cxId, thread_name: 'Add retries to the client' }));
  // Two terminal agents: one to adopt (then hosted), one left live.
  const adopted = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  const live = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
  agents.push(adopted, live);
  c.registry(adopted.pid!, { sessionId: ADOPTED, cwd: work, procStartSec: T, status: 'idle' });
  c.registry(live.pid!, { sessionId: LIVE, cwd: work, procStartSec: T, status: 'idle' });
  const turn = readFileSync(fixture('typed-turn.jsonl'), 'utf8').split('/home/dev/src/app').join(work);
  const a = c.transcript(work, ADOPTED, []);
  writeFileSync(a, turn);
  utimesSync(a, T - 50, T - 50);
  const l = c.transcript(work, LIVE, said(work, 'Live work in progress'));
  utimesSync(l, T - 20, T - 20);
  const psFile = join(execBase, 'ps.txt');
  writeFileSync(
    psFile,
    psText([
      { pid: 90001, ppid: 1, startSec: T - 100, command: '/Applications/iTerm.app/Contents/MacOS/iTerm2' },
      { pid: 90002, ppid: 90001, startSec: T - 50, command: '-zsh' },
      { pid: adopted.pid!, ppid: 90002, startSec: T, command: 'claude' },
      { pid: 90003, ppid: 90001, startSec: T - 50, command: '-zsh' },
      { pid: live.pid!, ppid: 90003, startSec: T, command: 'claude' },
    ]),
  );
  const configPath = join(execBase, 'config.json');
  writeFileSync(
    configPath,
    JSON.stringify({
      hosts: {},
      harnesses: {
        claude: { use: 'claude-code', configDir: c.dir, executable: join(execBase, 'no-claude') },
        codex: { use: 'codex', home: codexHome, executable: join(execBase, 'no-codex') },
      },
      cwdRoots: [execBase],
      defaultCwd: work,
      observe: { claudeConfigDirs: [c.dir], harnesses: ['claude-code'], herdr: 'off' },
    }),
  );
  const invite = await cli(['executor', 'invite', 'box-p', '--approved']);
  expect(invite.code, invite.out).toBe(0);
  exec = start([EXEC, 'join', invite.out.split('\n')[0]!, '--state', join(execBase, 'state'), '--config', configPath], {
    cwd: execBase,
    env: { AIO_EXEC_OBSERVE_PS: psFile, AIO_EXEC_OBSERVE_SCAN_MS: '300' },
  });
  await waitFor('the executor to connect', async () => {
    const r = await ask(socket, { op: 'list' });
    return r.ok && (r.value as { name: string; live: boolean }[]).some((m) => m.name === 'box-p' && m.live);
  }, 60_000, logs);
  await waitFor('both terminal agents in the observed list', async () => {
    const r = await ask(socket, { op: 'observed', machine: 'box-p' });
    return r.ok && (r.value as { nativeId?: string; bound: boolean }[]).filter((e) => e.bound && (e.nativeId === ADOPTED || e.nativeId === LIVE)).length === 2;
  }, 30_000, logs);
}, 120_000);

afterAll(async () => {
  for (const p of procs) if (p.child.exitCode === null && p.child.signalCode === null) p.child.kill('SIGKILL');
  for (const a of agents) if (a.exitCode === null) a.kill('SIGKILL');
  await Promise.all(procs.map((p) => p.exited));
});

describe('another machine\'s own sessions over the executor link (session-placement §4.5 step 2)', () => {
  it('aio sessions --past --on box-p lists its Claude Code and Codex sessions with titles, newest first, paged; the directory filter; the one a terminal process holds is live #PL-10 #OV-8', async () => {
    // Both terminal agents are followed as soon as they are listed (decision 68, #296): hosted, newest first by what the host holds.
    const all = await waitFor('both terminal agents followed', async () => {
      const a = await past();
      return a.sessions.filter((s) => s.hosted).length === 2 && a;
    }, 30_000, logs);
    expect(all.partial).toBeUndefined();
    expect(ids(all).slice(0, 2).sort()).toEqual([`hosted:${ADOPTED}`, `hosted:${LIVE}`]);
    expect(ids(all).slice(2)).toEqual([
      'claude-code:aaaa0003-0000-4000-8000-000000000003',
      'codex:bbbb0001-0000-4000-8000-000000000001',
      'claude-code:aaaa0002-0000-4000-8000-000000000002',
      'claude-code:aaaa0001-0000-4000-8000-000000000001',
    ]);
    const byId = (id: string) => all.sessions.find((s) => s.nativeId === id)!;
    expect(byId('aaaa0002-0000-4000-8000-000000000002')).toEqual({ native: {}, machine: 'box-p', cwd: work, kind: 'claude-code', nativeId: 'aaaa0002-0000-4000-8000-000000000002', title: 'Refactor the parser', titleSource: 'first_message', createdAt: expect.any(Number), lastAt: (T - 300) * 1000, bytes: expect.any(Number), hosting: 'unknown', running: false, chat: { status: 'not_readable', reason: 'not_running', message: 'earlier native session (not running; resume to open)' } });
    expect(byId('bbbb0001-0000-4000-8000-000000000001')).toMatchObject({ kind: 'codex', cwd: work, title: 'Add retries to the client', titleSource: 'native' });
    // Held by a terminal process box-p observes, and followed: the host's session.
    expect(byId(LIVE).hosted).toMatchObject({ sessionKey: expect.any(String) });
    expect(byId('aaaa0001-0000-4000-8000-000000000001').native).toEqual({});

    // Page after page equals one big page.
    const paged: string[] = [];
    let before: string | undefined;
    for (let i = 0; i < 10; i++) {
      const page = await past('--limit', '2', ...(before ? ['--before', before] : []));
      expect(page.sessions.length).toBeLessThanOrEqual(2);
      paged.push(...ids(page));
      if (!page.next) break;
      before = page.next;
    }
    expect([...paged.slice(0, 2)].sort()).toEqual(ids(all).slice(0, 2).sort());
    expect(paged.slice(2)).toEqual(ids(all).slice(2));

    // The directory filter, passed to the executor as given.
    expect(ids(await past('--cwd', other))).toEqual(['claude-code:aaaa0003-0000-4000-8000-000000000003']);
    expect(ids(await past('--cwd', work, '--kind', 'codex'))).toEqual(['codex:bbbb0001-0000-4000-8000-000000000001']);

    // The text listing says it.
    const text = await cli(['sessions', '--past', '--on', 'box-p']);
    expect(text.code, text.out).toBe(0);
    expect(text.out).not.toMatch(/not hosted, live/);
  }, 120_000);

  it('adopting a followed terminal is idempotent: its native id is listed once, as hosted; nothing of a native title that is not hosted is in the host\'s data, either process\'s output or the executor\'s journal #PL-10 #OV-8', async () => {
    const adopt = await ask(socket, { op: 'adopt', ref: ADOPTED, machine: 'box-p' });
    expect(adopt.ok, JSON.stringify(adopt) + logs()).toBe(true);
    const key = (adopt as { value: { sessionKey: string } }).value.sessionKey;
    const listed = await waitFor('the adopted session listed as hosted', async () => {
      const a = await past();
      return a.sessions.some((s) => s.hosted?.sessionKey === key) && a;
    }, 30_000, logs);
    expect(listed.sessions.filter((s) => s.nativeId === ADOPTED)).toEqual([expect.objectContaining({ hosted: expect.objectContaining({ sessionKey: key }), machine: 'box-p' })]);
    expect(ids(listed)).not.toContain(`claude-code:${ADOPTED}`);
    expect(ids(listed)).toContain(`hosted:${LIVE}`);

    // OV-8: titles crossed only in the answers; the host stored none of them, nor did the executor.
    for (const [what, text] of [
      ['daemon data', filesUnder(dir)],
      ['executor state', filesUnder(join(execBase, 'state'))],
      ['daemon output', daemon.out()],
      ['executor output', exec!.out()],
    ] as const)
      for (const t of NATIVE_TITLES) expect(text.includes(t), `${what}: ${t}`).toBe(false);
  }, 120_000);
});
