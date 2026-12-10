import { spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { SessionInfo } from '@agents-io/protocol';
import { privateHomesEnv } from '@agents-io/testkit';
import { ask } from '../../../harness/remote/src/feature.js';
import { freePort } from './fault-proxy.js';
import { loader, root, tmp } from './helpers.js';

/*
 * An agent in a new herdr tab on the host's own machine, step 1b (docs/design/session-placement
 * §5.3 "Pane-only instances", §5.6; INVARIANTS PL-9): `aio serve` with `executors.local` starts
 * its own `aio-exec` (from source here, `AIO_EXEC_LOCAL_ARGV`), approved without a join, whose
 * pane-only instance has the name of the host's Claude Code instance. `aio new --pane "hi"` with no
 * machine opens one tab through it (a fake `herdr` on PATH, test/fixtures/pane/herdr.mjs; never the
 * machine's own) running the stand-in `claude` on the executor's session id and the instance's
 * model; the turn shows in the host's log; `aio sessions` shows the pane; a create without
 * `--pane` still runs in the daemon's process.
 */

const CLI = join(root, 'packages', 'daemon', 'src', 'cli.ts');
const EXEC = join(root, 'packages', 'executor', 'src', 'main.ts');
const FIX = join(root, 'packages', 'executor', 'test', 'fixtures', 'pane');

interface Proc {
  child: ChildProcess;
  out: () => string;
  err: () => string;
  exited: Promise<void>;
}

const procs: Proc[] = [];
let env: Record<string, string> = {};

function start(args: string[], o: { cwd: string; env?: Record<string, string> }): Proc {
  let out = '';
  let err = '';
  const child = spawn(process.execPath, [...loader, ...args], { cwd: o.cwd, stdio: ['ignore', 'pipe', 'pipe'], env: { ...privateHomesEnv(), AIO_CONFIG: '', AIO_SOCKET: '', ...o.env } });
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

function shim(path: string, script: string): string {
  writeFileSync(path, `#!/bin/sh\nexec '${process.execPath}' '${script}' "$@"\n`);
  chmodSync(path, 0o755);
  return path;
}

let dir: string;
let socket: string;
let configFile: string;
/** The pane session the first test created (the restart test follows it). */
let paneKey: string | undefined;
let daemon: Proc;
let record: string;
let herdrState: string;

const cli = async (args: string[]) => {
  const p = start([CLI, ...args, '--socket', socket], { cwd: dir, env });
  await p.exited;
  return { code: p.child.exitCode, out: p.out(), err: p.err() };
};
const herdr = () => JSON.parse(readFileSync(herdrState, 'utf8')) as { panes?: { pane: string; cwd: string; label: string; shellPid: number }[]; lines?: { pane: string; line: string }[] };
const starts = () => (existsSync(record) ? readFileSync(record, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []) as { argv: string[]; pid: number; cwd: string }[];
const logs = () => `--- daemon ---\n${daemon.out().slice(-4000)}${daemon.err().slice(-4000)}\n--- panes ---\n${existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.log')).map((f) => readFileSync(join(dir, f), 'utf8')).join('\n') : ''}`;

beforeAll(async () => {
  dir = tmp('aio-pane-local-');
  const work = join(dir, 'work');
  mkdirSync(work);
  socket = join(dir, 'run', 'aio.sock');
  record = join(dir, 'stub.jsonl');
  const claudeDir = join(dir, 'claude-config');
  mkdirSync(claudeDir);
  herdrState = join(dir, 'herdr.json');
  writeFileSync(herdrState, JSON.stringify({ running: true }));
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  shim(join(bin, 'herdr'), join(FIX, 'herdr.mjs'));
  const claudeBin = shim(join(bin, 'claude'), join(FIX, 'claude-stub.mjs'));
  const port = await freePort();
  const config = {
    dataDir: dir,
    socketPath: socket,
    cwd: work,
    console: { enabled: false },
    policy: { owners: ['local:owner'] },
    local: { principal: 'local:owner' },
    harnesses: { claude: { use: 'claude-code', executable: claudeBin, configDir: claudeDir, run: { model: 'claude-local-model' }, env: { STUB_RECORD: record } } },
    // This machine's own executor: its herdr tabs; not its terminal agents (the machine running the tests is not observed).
    executors: { listen: { host: '127.0.0.1', port }, publicUrl: `http://127.0.0.1:${port}`, local: { observe: false, pane: { startTimeoutMs: 10_000 } } },
  };
  configFile = join(dir, 'aio.config.json');
  writeFileSync(configFile, JSON.stringify(config));
  // The fake herdr first on PATH (the local executor runs `herdr` from it); the executor from source.
  env = { PATH: `${bin}:${process.env.PATH ?? ''}`, FAKE_HERDR_STATE: herdrState, AIO_EXEC_LOCAL_ARGV: JSON.stringify([process.execPath, ...loader, EXEC]) };
  daemon = start([CLI, 'serve', '--config', join(dir, 'aio.config.json')], { cwd: dir, env });
  await waitFor('the daemon to serve', () => daemon.out().includes('serving on') || daemon.err().includes('serving on'), 60_000, logs);
  await waitFor('the local executor to connect', async () => {
    const r = await ask(socket, { op: 'list' });
    return r.ok && (r.value as { name: string; live: boolean; pane?: unknown }[]).some((m) => m.name === 'local' && m.live && m.pane);
  }, 60_000, logs);
}, 150_000);

afterAll(async () => {
  if (record) writeFileSync(`${record}.quit`, '');
  for (const p of existsSync(herdrState ?? '') ? (herdr().panes ?? []) : []) {
    try {
      process.kill(p.shellPid, 'SIGKILL');
    } catch {}
  }
  // The daemon stops its local executor.
  for (const p of procs) if (p.child.exitCode === null && p.child.signalCode === null) p.child.kill('SIGTERM');
  await Promise.race([Promise.all(procs.map((p) => p.exited)), new Promise((r) => setTimeout(r, 10_000))]);
  for (const p of procs) if (p.child.exitCode === null && p.child.signalCode === null) p.child.kill('SIGKILL');
});

describe('aio new --pane on this machine (session-placement §5.3, step 1b)', () => {
  it('the local executor opens one new tab here running Claude Code on its session id and the instance model; the turn shows in the host log; aio sessions shows the pane; a create without --pane stays in the daemon #PL-9', async () => {
    const machines = JSON.parse((await cli(['executor', 'list', '--json'])).out) as { machines: { name: string; pane?: { state: string } }[] };
    expect(machines.machines[0]).toMatchObject({ name: 'local', pane: { state: 'ready' } });
    const r = await cli(['new', '--title', 'Here', '--pane', '--timeout', '90s', 'hi']);
    expect(r.code, r.out + r.err + logs()).toBe(0);
    const [first, ...rest] = r.out.trim().split('\n');
    const key = first!.split(/\s+/)[0]!;
    paneKey = key;
    expect(first).toMatch(/ {2}in herdr w1:p2 \(new tab\)$/);
    expect(rest).toContain('echo: hi');
    const h = herdr();
    expect(h.panes).toEqual([expect.objectContaining({ pane: 'w1:p2', cwd: realpathSync(join(dir, 'work')), label: 'Here' })]);
    expect(h.lines).toHaveLength(1);
    const st = starts();
    expect(st).toHaveLength(1);
    expect(st[0]!.pid).toBe(h.panes![0]!.shellPid);
    const uuid = st[0]!.argv[st[0]!.argv.indexOf('--session-id') + 1]!;
    const addDirAt = st[0]!.argv.indexOf('--add-dir');
    expect(addDirAt).toBeGreaterThan(-1);
    const attachDir = st[0]!.argv[addDirAt + 1]!;
    expect(attachDir).toContain('/session-files/attachments/');
    expect(st[0]!.argv).toEqual(['--session-id', uuid, '--model', 'claude-local-model', '--permission-mode', 'bypassPermissions', '--add-dir', attachDir, '--', 'hi']);

    const list = JSON.parse((await cli(['sessions', '--json'])).out) as SessionInfo[];
    const info = list.find((x) => x.sessionKey === key)!;
    expect(info.placement).toMatchObject({ machine: 'local', self: true, hosting: 'pane', pane: { mux: 'herdr', server: 'default', id: 'w1:p2' }, nativeId: uuid, harness: { instance: '@local/claude', target: 'claude' } });
    expect(info.caps).toMatchObject({ readOnly: false, input: 'limited' });
    const text = (await cli(['sessions'])).out.split('\n').find((l) => l.startsWith(key))!;
    expect(text).toContain('· pane herdr w1:p2');

    // Without --pane: the daemon's own process, as before (no second tab).
    const plain = await cli(['new', '--detach']);
    expect(plain.code, plain.out + plain.err).toBe(0);
    const plainKey = plain.out.split(/\s+/)[0]!;
    const again = (JSON.parse((await cli(['sessions', '--json'])).out) as SessionInfo[]).find((x) => x.sessionKey === plainKey)!;
    expect(again.placement).toMatchObject({ machine: 'local', hosting: 'headless', harness: { instance: 'claude' } });
    expect(herdr().panes).toHaveLength(1);
  }, 150_000);

  it('the daemon restarts (its local executor with it): the agent still running in its tab is followed again, no tab and no launch, its session shows the pane, and a message is typed into it (step 1c) #PL-9', async () => {
    expect(paneKey).toBeDefined();
    const key = paneKey!;
    const stopped = daemon.exited;
    daemon.child.kill('SIGTERM');
    await stopped;
    // The terminal UI is herdr's child: it outlives the daemon and the executor.
    const agentPid = starts()[0]!.pid;
    expect(() => process.kill(agentPid, 0)).not.toThrow();
    daemon = start([CLI, 'serve', '--config', configFile], { cwd: dir, env });
    await waitFor('the daemon to serve again', () => daemon.out().includes('serving on') || daemon.err().includes('serving on'), 60_000, logs);
    // Its lane reopens at start; the restarted local executor follows the same process: the session shows its pane again.
    const placed = await waitFor('the session to show its pane again', async () => {
      const r = await cli(['sessions', '--json']);
      const info = r.code === 0 ? (JSON.parse(r.out) as SessionInfo[]).find((x) => x.sessionKey === key) : undefined;
      return info?.placement?.pane ? info : undefined;
    }, 60_000, logs);
    expect(placed.placement).toMatchObject({ hosting: 'pane', pane: { mux: 'herdr', server: 'default', id: 'w1:p2' } });
    const r = await cli(['input', '--config', configFile, '--session', key, '--wait', '--timeout', '60s', 'after the restart']);
    expect(r.code, r.out + r.err + logs()).toBe(0);
    expect(r.out).toContain('echo: after the restart');
    const h = herdr() as { panes?: unknown[]; lines?: unknown[]; sent?: { pane: string; text: string }[] };
    expect(h.panes).toHaveLength(1);
    expect(h.lines).toHaveLength(1);
    expect(h.sent).toEqual([{ pane: 'w1:p2', text: '\x1b[200~after the restart\x1b[201~' }]);
    expect(starts()).toHaveLength(1);
  }, 150_000);
});
