import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { SessionEvent, SessionInfo } from '@agents-io/protocol';
import { privateHomesEnv } from '@agents-io/testkit';
import { ask } from '../../../harness/remote/src/feature.js';
import { freePort } from './fault-proxy.js';
import { calls, fakeHarness, loader, root, tmp } from './helpers.js';

/*
 * Creating a session on another machine (feature `session.create.place`, docs/design/session-placement
 * §2; INVARIANTS PL-3, PL-5), with the daemon (`aio serve` with the `executors` module) and
 * `aio-exec` as two processes from source, each with its own directory, over loopback. As a person
 * would: `aio executor invite --approved`, `aio-exec join <link>`, then `aio new --on box-a --cwd
 * <dir> --model instance:fake "…"`: the executor checks the directory first (`place.check`), the
 * first message runs there in that directory, and the placement says so. Then each refusal code
 * `aio new` can meet against a real executor, and the away machine.
 */

const CLI = join(root, 'packages', 'daemon', 'src', 'cli.ts');
const EXEC = join(root, 'packages', 'executor', 'src', 'main.ts');

interface Proc {
  child: ChildProcess;
  out: () => string;
  err: () => string;
  exited: Promise<void>;
}

const procs: Proc[] = [];

function start(args: string[], o: { cwd: string }): Proc {
  let out = '';
  let err = '';
  const child = spawn(process.execPath, [...loader, ...args], { cwd: o.cwd, stdio: ['ignore', 'pipe', 'pipe'], env: { ...privateHomesEnv(), AIO_CONFIG: '', AIO_SOCKET: '' } });
  child.stdout!.on('data', (d) => (out += String(d)));
  child.stderr!.on('data', (d) => (err += String(d)));
  const exited = new Promise<void>((r) => child.once('exit', () => r()));
  const p = { child, out: () => out, err: () => err, exited };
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

/** One CLI command to completion: its exit code, stdout and stderr. */
async function cli(args: string[]): Promise<{ code: number | null; out: string; err: string }> {
  const p = start([CLI, ...args, '--socket', socket], { cwd: dir });
  await p.exited;
  return { code: p.child.exitCode, out: p.out(), err: p.err() };
}

let dir: string;
let socket: string;
let daemon: Proc;
let db: DatabaseSync;
let execBase: string;
let work: string;
let record: string;
let exec: Proc | undefined;

const events = (sessionKey: string): SessionEvent[] =>
  (db.prepare('SELECT json FROM events WHERE session_key = ? ORDER BY seq').all(sessionKey) as { json: string }[]).map((r) => JSON.parse(r.json) as SessionEvent);
const live = async () => {
  const r = await ask(socket, { op: 'list' });
  return r.ok ? (r.value as { name: string; live: boolean }[]).find((m) => m.name === 'box-a') : undefined;
};
const logs = () => `--- daemon ---\n${daemon.out().slice(-3000)}${daemon.err().slice(-3000)}\n--- aio-exec ---\n${exec?.out().slice(-3000) ?? ''}${exec?.err().slice(-3000) ?? ''}`;

beforeAll(async () => {
  dir = tmp('aio-new-');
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
    harnesses: { box: { use: 'remote', machine: 'box-a', target: 'fake' } },
    executors: { listen: { host: '127.0.0.1', port }, publicUrl: `http://127.0.0.1:${port}` },
  };
  writeFileSync(join(dir, 'aio.config.json'), JSON.stringify(config));
  daemon = start([CLI, 'serve', '--config', join(dir, 'aio.config.json')], { cwd: dir });
  const said = () => daemon.out() + daemon.err();
  await waitFor('the daemon to serve', () => said().includes('serving on') && said().includes('executors: listening'), 60_000, logs);
  db = new DatabaseSync(join(dir, 'log.sqlite'), { readOnly: true });

  // The executor's machine: its own state and config, the bridge's fake harness as `fake`, one root.
  execBase = tmp('aio-new-exec-');
  work = join(execBase, 'work');
  mkdirSync(join(work, 'app'), { recursive: true });
  record = join(execBase, 'record.jsonl');
  const configPath = join(execBase, 'config.json');
  writeFileSync(configPath, JSON.stringify({ hosts: {}, harnesses: { fake: { use: 'bridge', command: process.execPath, args: [...loader, fakeHarness], env: { RECORD: record } } }, cwdRoots: [work], defaultCwd: work, observe: { enabled: false } }));

  const invite = await cli(['executor', 'invite', 'box-a', '--approved']);
  expect(invite.code, invite.out + invite.err).toBe(0);
  const link = invite.out.split('\n')[0]!;
  exec = start([EXEC, 'join', link, '--state', join(execBase, 'state'), '--config', configPath], { cwd: execBase });
  await waitFor('the executor to connect', async () => (await live())?.live === true, 60_000, logs);
}, 120_000);

afterAll(async () => {
  for (const p of procs) if (p.child.exitCode === null && p.child.signalCode === null) p.child.kill('SIGKILL');
  await Promise.all(procs.map((p) => p.exited));
  db?.close();
});

describe('aio new on another machine (session-placement §2)', () => {
  it('creates on box-a in a directory with a config model name: checked there, the first message runs there in that directory, placement says so #PL-3 #PL-5', async () => {
    const app = join(work, 'app');
    const r = await cli(['new', '--on', 'box-a', '--cwd', app, '--model', 'instance:fake', '--title', 'Fix the README', '--timeout', '60s', 'hello', 'box']);
    expect(r.code, r.out + r.err + logs()).toBe(0);
    const [first, ...rest] = r.out.trim().split('\n');
    const key = first!.split(/\s+/)[0]!;
    expect(key).toMatch(/^s:default:[a-z2-7]{12}$/);
    expect(first).toContain(`box-a:${realpathSync(app)}`);
    expect(rest).toContain('echo: hello box');
    // It ran on the executor, in that directory, on the target the name chose.
    const open = calls(record).find((c) => c.call === 'open' && c.cwd === realpathSync(app));
    expect(open, JSON.stringify(calls(record))).toBeDefined();
    expect(calls(record).filter((c) => c.call === 'startTurn').some((c) => c.inputs?.[0]?.text === 'hello box')).toBe(true);
    // The session's placement: that machine, the directory as the executor checked it, the per-session adapter.
    const list = JSON.parse((await cli(['sessions', '--json'])).out) as SessionInfo[];
    const info = list.find((s) => s.sessionKey === key)!;
    expect(info.placement).toMatchObject({ machine: 'box-a', self: false, cwd: realpathSync(app), harness: { kind: 'bridge', instance: '@box-a/fake', target: 'fake' }, model: 'instance:fake', modelSource: 'instance' });
    const placed = events(key).filter((e) => e.body.t === 'session.placed');
    expect(placed.map((e) => e.body)).toEqual([expect.objectContaining({ machine: 'box-a', instance: '@box-a/fake', title: 'Fix the README' })]);
    expect(events(key).find((e) => e.body.t === 'turn.started')!.harness).toBe('@box-a/fake');
  }, 120_000);

  it('each refused value exits 65 with its code first, nothing created: machine_unknown, cwd_refused (checked on box-a), harness_unavailable, model_unknown #PL-5', async () => {
    const before = (JSON.parse((await cli(['sessions', '--json'])).out) as SessionInfo[]).length;
    const cases: [string[], RegExp][] = [
      [['--on', 'box-z'], /^machine_unknown: /],
      [['--on', 'box-a', '--cwd', '/etc'], /^cwd_refused: box-a: .*outside this machine's cwdRoots/],
      [['--on', 'box-a', '--cwd', join(work, 'missing')], /^cwd_refused: box-a: .*does not exist/],
      [['--on', 'box-a', '--harness', 'nope'], /^harness_unavailable: /],
      [['--on', 'box-a', '--model', 'nope'], /^model_unknown: /],
    ];
    for (const [args, err] of cases) {
      const r = await cli(['new', ...args, 'x']);
      expect(r.code, `${args.join(' ')}: ${r.out}${r.err}`).toBe(65);
      expect(r.err).toMatch(err);
    }
    expect((JSON.parse((await cli(['sessions', '--json'])).out) as SessionInfo[]).length).toBe(before);
    const models = await cli(['models', '--on', 'box-a']);
    expect(models.code).toBe(0);
    expect(models.out).toMatch(/instance:fake\s+instance\s+bridge\s+ready/);
  }, 120_000);

  it('a machine away: aio new exits 75 machine_away #PL-5', async () => {
    exec!.child.kill('SIGKILL');
    await exec!.exited;
    await waitFor('the host to see the machine away', async () => (await live())?.live === false, 30_000, logs);
    const r = await cli(['new', '--on', 'box-a', 'x']);
    expect(r.code, r.out + r.err).toBe(75);
    expect(r.err).toMatch(/^machine_away: box-a is offline/);
  }, 60_000);
});
