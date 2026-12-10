import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { SessionEvent } from '@agents-io/protocol';
import { privateHomesEnv } from '@agents-io/testkit';
import { ask } from '../../../harness/remote/src/feature.js';
import { freePort } from './fault-proxy.js';
import { calls, fakeHarness, loader, root, tmp } from './helpers.js';

/*
 * A catalog name end to end (docs/design/session-placement §2.3, §2.6 step 2; docs/HOSTS.md §4.24;
 * INVARIANTS PL-2, PL-3, PL-4): the daemon (`aio serve` with `executors`) and `aio-exec` as two
 * processes from source, the executor with a model resolver the owner configured (a stub script in
 * a temporary directory). `aio models --on box-a` lists its names (`catalog`); `aio new --on box-a
 * --model fast` checks the name there, the turn runs, and the resolved key reaches only the
 * harness's environment. A name whose settings changed while the executor was down is reopened
 * once on the same native session (`reopen_needed`); a set-time change to other settings reopens
 * at the next turn.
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

async function cli(args: string[]): Promise<{ code: number | null; out: string; err: string }> {
  const p = start([CLI, ...args, '--socket', socket], { cwd: dir });
  await p.exited;
  return { code: p.child.exitCode, out: p.out(), err: p.err() };
}

const readSafe = (p: string) => {
  try {
    return readFileSync(p, 'latin1');
  } catch {
    return '';
  }
};
const filesUnder = (d: string): string => readdirSync(d).map((e) => (statSync(join(d, e)).isDirectory() ? filesUnder(join(d, e)) : readSafe(join(d, e)))).join('\n');

/** A key-looking value per run (no literal key in the sources). */
const secret = (n: number) => `gw-secret-${n}-${randomUUID()}`;
const S1 = secret(1);
const S2 = secret(2);
const S3 = secret(3);

let dir: string;
let socket: string;
let daemon: Proc;
let db: DatabaseSync;
let execBase: string;
let record: string;
let catalogFile: string;
let exec: Proc | undefined;
let execArgs: string[];

const catalog = (fast2: string) => ({
  list: [
    { name: 'fast', harness: 'bridge', profile: 'gw/fast' },
    { name: 'fast-2', harness: 'bridge' },
    { name: 'other', harness: 'bridge' },
    { name: 'slow', harness: 'bridge', ready: false, why: 'not signed in' },
  ],
  resolve: {
    fast: { harness: 'bridge', env: { GW_KEY: S1 }, args: ['--model', 'gw-model-1'] },
    'fast-2': { harness: 'bridge', env: { GW_KEY: fast2 }, args: ['--model', 'gw-model-2'] },
    other: { harness: 'bridge', env: { GW_KEY: S3 }, args: ['--model', 'gw-model-3'] },
  },
});

const events = (sessionKey: string): SessionEvent[] =>
  (db.prepare('SELECT json FROM events WHERE session_key = ? ORDER BY seq').all(sessionKey) as { json: string }[]).map((r) => JSON.parse(r.json) as SessionEvent);
const live = async () => {
  const r = await ask(socket, { op: 'list' });
  return r.ok ? (r.value as { name: string; live: boolean }[]).find((m) => m.name === 'box-a') : undefined;
};
const logs = () => `--- daemon ---\n${daemon.out().slice(-3000)}${daemon.err().slice(-3000)}\n--- aio-exec ---\n${exec?.out().slice(-3000) ?? ''}${exec?.err().slice(-3000) ?? ''}`;
const opens = () => calls(record).filter((c) => c.call === 'open') as unknown as { env?: Record<string, string>; resume?: string; run?: { model?: string } }[];

beforeAll(async () => {
  dir = tmp('aio-models-');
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

  // The executor's machine: the bridge's fake harness (declaring it takes a resolved model per open), the stub resolver.
  execBase = tmp('aio-models-exec-');
  const work = join(execBase, 'work');
  mkdirSync(work);
  record = join(execBase, 'record.jsonl');
  const stubDir = tmp('aio-models-stub-');
  catalogFile = join(stubDir, 'catalog.json');
  writeFileSync(catalogFile, JSON.stringify(catalog(S1)));
  writeFileSync(
    join(stubDir, 'stub.mjs'),
    `import { readFileSync } from 'node:fs';
const [cmd, name] = process.argv.slice(2);
const cat = JSON.parse(readFileSync(${JSON.stringify(catalogFile)}, 'utf8'));
process.stdout.write(JSON.stringify(cmd === 'list' ? cat.list : cat.resolve[name]));
`,
  );
  const declares = { modelLaunch: 'open', modelArgs: [{ flag: '--model', to: 'model' }] };
  const configPath = join(execBase, 'config.json');
  writeFileSync(
    configPath,
    JSON.stringify({
      hosts: {},
      harnesses: { fake: { use: 'bridge', command: process.execPath, args: [...loader, fakeHarness], env: { RECORD: record, DECLARES: JSON.stringify(declares), CAPS: JSON.stringify({ resume: true }) } } },
      cwdRoots: [work],
      defaultCwd: work,
      observe: { enabled: false },
      models: { list: [process.execPath, join(stubDir, 'stub.mjs'), 'list'], resolve: [process.execPath, join(stubDir, 'stub.mjs'), 'resolve', '{name}'] },
    }),
  );
  const invite = await cli(['executor', 'invite', 'box-a', '--approved']);
  expect(invite.code, invite.out + invite.err).toBe(0);
  execArgs = [EXEC, 'join', invite.out.split('\n')[0]!, '--state', join(execBase, 'state'), '--config', configPath];
  exec = start(execArgs, { cwd: execBase });
  await waitFor('the executor to connect', async () => (await live())?.live === true, 60_000, logs);
  // Joined: later starts run with the state the join wrote.
  execArgs = [EXEC, 'run', '--state', join(execBase, 'state'), '--config', configPath];
}, 120_000);

afterAll(async () => {
  for (const p of procs) if (p.child.exitCode === null && p.child.signalCode === null) p.child.kill('SIGKILL');
  await Promise.all(procs.map((p) => p.exited));
  db?.close();
});

describe('a catalog name on another machine, two processes (session-placement §2.6 step 2)', () => {
  let key: string;

  it('aio models lists box-a\'s catalog; aio new --model fast checks it there and runs the turn; the key is in the harness\'s environment only, nowhere in either process\'s output, the daemon\'s log or the executor\'s state #PL-2 #PL-3', async () => {
    const listed = await cli(['models', '--on', 'box-a']);
    expect(listed.code, listed.out + listed.err).toBe(0);
    expect(listed.out).toMatch(/^\s*fast\s+catalog\s+bridge\s+ready$/m);
    expect(listed.out).toMatch(/^\s*slow\s+catalog\s+bridge\s+not ready: not signed in$/m);
    expect(listed.out).toMatch(/^\s*instance:fake\s+instance\s+bridge\s+ready$/m);
    const refused = await cli(['new', '--on', 'box-a', '--model', 'slow', 'x']);
    expect(refused.code).toBe(65);
    expect(refused.err).toMatch(/^model_unavailable: /);
    const unknown = await cli(['new', '--on', 'box-a', '--model', 'nope', 'x']);
    expect(unknown.code).toBe(65);
    expect(unknown.err).toMatch(/^model_unknown: /);

    const r = await cli(['new', '--on', 'box-a', '--model', 'fast', '--timeout', '60s', 'hello', 'box']);
    expect(r.code, r.out + r.err + logs()).toBe(0);
    key = r.out.trim().split('\n')[0]!.split(/\s+/)[0]!;
    expect(r.out).toContain('echo: hello box');
    const o = opens();
    expect(o).toHaveLength(1);
    expect(o[0]!.env).toEqual({
      GW_KEY: S1,
      AIO_SOCKET: join(execBase, 'state', 'reach.sock'),
      AIO_SESSION_PASS: expect.stringMatching(/^aios_/),
    });
    expect(o[0]!.run).toMatchObject({ model: 'gw-model-1' });
    const started = events(key).find((e) => e.body.t === 'turn.started')!;
    expect(started.harness).toBe('@box-a/fake');
    const sessions = JSON.parse((await cli(['sessions', '--json'])).out) as { sessionKey: string; placement?: Record<string, unknown> }[];
    expect(sessions.find((s) => s.sessionKey === key)!.placement).toMatchObject({ machine: 'box-a', model: 'fast', modelSource: 'catalog', profile: 'gw/fast' });
    // PL-2: only names crossed; the key is nowhere but the harness's open.
    for (const [what, text] of [
      ['daemon output', daemon.out() + daemon.err()],
      ['executor output', exec!.out() + exec!.err()],
      ['daemon data', filesUnder(dir)],
      ['executor state', filesUnder(join(execBase, 'state'))],
      ['harness argv', JSON.stringify(calls(record).filter((c) => c.call === 'start').map((c) => c.argv))],
    ] as const)
      expect(text.includes(S1), what).toBe(false);
  }, 120_000);

  it('a name whose settings changed while box-a was down: its executor answers reopen_needed, the host closes and reopens the same native session once with resume, and the turn runs #PL-4', async () => {
    const set = await cli(['model', 'fast-2', '--session', key]);
    expect(set.code, set.out + set.err).toBe(0);
    expect(set.out).toMatch(/from the next turn/);
    // The catalog changes while the executor is down: fast-2 now needs other settings than the binding runs.
    exec!.child.kill('SIGKILL');
    await exec!.exited;
    await waitFor('the host to see box-a away', async () => (await live())?.live === false, 30_000, logs);
    writeFileSync(catalogFile, JSON.stringify(catalog(S2)));
    exec = start(execArgs, { cwd: execBase });
    await waitFor('the executor to connect again', async () => (await live())?.live === true, 60_000, logs);
    const before = opens().length;
    const r = await cli(['input', '--config', join(dir, 'aio.config.json'), '--session', key, '--wait', '--timeout', '60s', 'two']);
    expect(r.code, r.out + r.err + logs()).toBe(0);
    expect(r.out).toContain('echo: two');
    const o = opens().slice(before);
    // The rebuild on the journal's name, then the one reopen with the turn's name on the same native session.
    expect(o.at(-1)).toMatchObject({ env: { GW_KEY: S2 }, resume: expect.any(String) });
    const restarts = events(key).filter((e) => e.body.t === 'notice' && (e.body as { code?: string }).code === 'runtime_restart');
    expect(restarts).toHaveLength(1);
    expect((restarts[0]!.body as { message: string }).message).toMatch(/fast-2 needs another harness process there/);
    expect(events(key).filter((e) => e.body.t === 'turn.completed').at(-1)!.body).toMatchObject({ status: 'completed' });
    expect(filesUnder(dir).includes(S2)).toBe(false);
  }, 180_000);

  it('a set-time change to a name of other settings: place.check on the binding says so, the next turn reopens the same native session with resume #PL-4', async () => {
    const set = await cli(['model', 'other', '--session', key]);
    expect(set.code, set.out + set.err).toBe(0);
    expect(set.out).toMatch(/from the next turn/);
    const before = opens().length;
    const r = await cli(['input', '--config', join(dir, 'aio.config.json'), '--session', key, '--wait', '--timeout', '60s', 'three']);
    expect(r.code, r.out + r.err + logs()).toBe(0);
    const o = opens().slice(before);
    expect(o).toHaveLength(1);
    expect(o[0]).toMatchObject({ env: { GW_KEY: S3 }, resume: expect.any(String), run: { model: 'gw-model-3' } });
    expect(filesUnder(dir).includes(S3)).toBe(false);
  }, 120_000);
});
