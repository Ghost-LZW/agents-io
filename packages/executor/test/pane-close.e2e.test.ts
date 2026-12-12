import { spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { SessionEvent } from '@agents-io/protocol';
import { privateHomesEnv } from '@agents-io/testkit';
import { ask } from '../../../harness/remote/src/feature.js';
import { freePort } from './fault-proxy.js';
import { loader, root, tmp } from './helpers.js';

/*
 * Closing what agents-io opened (docs/design/session-placement §5.7; INVARIANTS PL-9 as amended),
 * with the daemon (`aio serve` with the `executors` module) and `aio-exec` as two processes from
 * source, a fake `herdr` (test/fixtures/pane/herdr.mjs: it keeps a pane whose process ended until
 * it is closed, and says so; never the machine's own herdr) and the stand-in `claude`
 * (claude-stub.mjs: SIGTERM ends it as /exit would). As a person would: `aio archive` ends the
 * agent agents-io started in a tab and closes that tab (the transcript stays), the next message
 * starts it again with `--resume` in a new tab, `aio close` closes that one, and `aio panes clean
 * --dry-run` lists only agents-io's own leftover tabs (a crashed agent's), then closes them; a
 * person's tab in the same herdr is never listed or closed. Only processes this test started are
 * signalled.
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
let daemon: Proc;
let db: DatabaseSync;
let execBase: string;
let work: string;
let record: string;
let herdrState: string;
let claudeDir: string;
let exec: Proc | undefined;
let person: ChildProcess | undefined;

type Pane = { pane: string; cwd: string; label: string; shellPid: number; terminal: string };
const events = (sessionKey: string): SessionEvent[] => (db.prepare('SELECT json FROM events WHERE session_key = ? ORDER BY seq').all(sessionKey) as { json: string }[]).map((r) => JSON.parse(r.json) as SessionEvent);
const herdr = () => JSON.parse(readFileSync(herdrState, 'utf8')) as { running: boolean; panes?: Pane[]; closed?: string[]; calls?: string[][] };
const setHerdr = async (patch: Record<string, unknown>) => {
  const lock = `${herdrState}.lock`;
  const until = Date.now() + 10_000;
  for (;;) {
    try {
      mkdirSync(lock);
      break;
    } catch {
      if (Date.now() > until) throw new Error('the fake herdr state stayed locked');
      await new Promise((r) => setTimeout(r, 5));
    }
  }
  try {
    writeFileSync(herdrState, JSON.stringify({ ...herdr(), ...patch }));
  } finally {
    rmdirSync(lock);
  }
};
const starts = () => (existsSync(record) ? readFileSync(record, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []) as { argv: string[]; pid: number; cwd: string }[];
const ended = () => (existsSync(`${record}.ended`) ? readFileSync(`${record}.ended`, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []) as { ended: string; pid: number }[];
const closeCalls = () => (herdr().calls ?? []).filter((c) => c.includes('close'));
const logs = () => `--- daemon ---\n${daemon.out().slice(-3000)}${daemon.err().slice(-3000)}\n--- aio-exec ---\n${exec?.out().slice(-4000) ?? ''}${exec?.err().slice(-4000) ?? ''}`;

async function cli(args: string[]): Promise<{ code: number | null; out: string; err: string }> {
  const p = start([CLI, ...args, '--socket', socket], { cwd: dir });
  await p.exited;
  return { code: p.child.exitCode, out: p.out(), err: p.err() };
}

beforeAll(async () => {
  dir = tmp('aio-pane-close-');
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
    harnesses: { box: { use: 'remote', machine: 'box-a', target: 'claude' } },
    executors: { listen: { host: '127.0.0.1', port }, publicUrl: `http://127.0.0.1:${port}` },
  };
  writeFileSync(join(dir, 'aio.config.json'), JSON.stringify(config));
  daemon = start([CLI, 'serve', '--config', join(dir, 'aio.config.json')], { cwd: dir });
  const said = () => daemon.out() + daemon.err();
  await waitFor('the daemon to serve', () => said().includes('serving on') && said().includes('executors: listening'), 60_000, logs);
  db = new DatabaseSync(join(dir, 'log.sqlite'), { readOnly: true });

  execBase = tmp('aio-pane-close-exec-');
  work = join(execBase, 'work');
  mkdirSync(join(work, 'app'), { recursive: true });
  record = join(execBase, 'stub.jsonl');
  claudeDir = join(execBase, 'claude-config');
  mkdirSync(claudeDir);
  herdrState = join(execBase, 'herdr.json');
  writeFileSync(herdrState, JSON.stringify({ running: true }));
  const bin = join(execBase, 'bin');
  mkdirSync(bin);
  const herdrBin = shim(join(bin, 'herdr'), join(FIX, 'herdr.mjs'));
  const claudeBin = shim(join(bin, 'claude'), join(FIX, 'claude-stub.mjs'));
  const resolver = join(bin, 'resolver.mjs');
  writeFileSync(resolver, `console.log(JSON.stringify(process.argv[2] === 'list'
    ? [{ name: 'alternate', harness: 'claude-code', model: 'alternate-model' }]
    : { harness: 'claude-code', env: { GW_BASE: 'alternate' }, args: ['--model', 'alternate-model'] }));`);
  const configPath = join(execBase, 'config.json');
  writeFileSync(
    configPath,
    JSON.stringify({
      hosts: {},
      models: { list: [process.execPath, resolver, 'list'], resolve: [process.execPath, resolver, 'resolve', '{name}'] },
      harnesses: { claude: { use: 'claude-code', executable: claudeBin, configDir: claudeDir, run: { model: 'claude-e2e-model' }, env: { STUB_RECORD: record } } },
      cwdRoots: [work],
      defaultCwd: work,
      observe: { enabled: false, herdrPath: herdrBin },
      pane: { startTimeoutMs: 10_000, closeWaitMs: 5000, closeExitedMs: 500 },
    }),
  );
  const invite = await cli(['executor', 'invite', 'box-a', '--approved']);
  expect(invite.code, invite.out + invite.err).toBe(0);
  const link = invite.out.split('\n')[0]!;
  exec = start([EXEC, 'join', link, '--state', join(execBase, 'state'), '--config', configPath], { cwd: execBase, env: { FAKE_HERDR_STATE: herdrState } });
  await waitFor('the executor to connect', async () => {
    const r = await ask(socket, { op: 'list' });
    return r.ok && (r.value as { name: string; live: boolean }[]).find((m) => m.name === 'box-a')?.live === true;
  }, 60_000, logs);
}, 120_000);

afterAll(async () => {
  if (record) writeFileSync(`${record}.quit`, '');
  person?.kill('SIGKILL');
  for (const p of existsSync(herdrState ?? '') ? (herdr().panes ?? []) : []) {
    if (p.shellPid === person?.pid) continue;
    try {
      process.kill(p.shellPid, 'SIGKILL');
    } catch {}
  }
  for (const p of procs) if (p.child.exitCode === null && p.child.signalCode === null) p.child.kill('SIGKILL');
  await Promise.all(procs.map((p) => p.exited));
  db?.close();
});

describe('closing what agents-io opened in herdr (session-placement §5.7)', () => {
  it('aio archive ends the agent it started (SIGTERM, as /exit) and closes its tab by id; the transcript stays; the next message starts it again with --resume in a new tab; aio close closes that one #PL-9 #PL-11', async () => {
    const app = join(work, 'app');
    const r = await cli(['new', '--on', 'box-a', '--cwd', app, '--model', 'instance:claude', '--title', 'Close me', '--pane', '--timeout', '90s', 'hi']);
    expect(r.code, r.out + r.err + logs()).toBe(0);
    const key = r.out.trim().split('\n')[0]!.split(/\s+/)[0]!;
    const st = starts()[0]!;
    const uuid = st.argv[st.argv.indexOf('--session-id') + 1]!;
    const transcript = join(claudeDir, 'projects', st.cwd.replace(/[^A-Za-z0-9-]/g, '-'), `${uuid}.jsonl`);
    expect(existsSync(transcript)).toBe(true);

    const arch = await cli(['archive', key]);
    expect(arch.code, arch.out + arch.err + logs()).toBe(0);
    expect(arch.out.trim()).toBe(`archived ${key} (aio unarchive ${key} puts it back; a message to it does too); closed herdr w1:p2`);
    // Its own process got SIGTERM (and ended as /exit does); its pane was closed by id, nothing else.
    expect(ended()).toEqual([{ ended: 'SIGTERM', pid: st.pid }]);
    expect(closeCalls()).toEqual([['pane', 'close', 'w1:p2']]);
    expect(herdr().panes ?? []).toEqual([]);
    // The hook point in the host's log, names only; the binding's notice.
    const evs = await waitFor('the closing notice', () => {
      const e = events(key);
      return e.some((x) => x.body.t === 'notice' && String((x.body as { message?: string }).message).startsWith('closed herdr w1:p2')) && e;
    }, 30_000, logs);
    expect(evs.find((e) => e.body.t === 'session.closing')!.body).toEqual({ t: 'session.closing', why: 'archive', by: 'local:owner', transcript: { machine: 'box-a', instance: 'claude', nativeId: uuid }, pane: { mux: 'herdr', server: 'default', id: 'w1:p2' } });
    // Nothing deleted: the harness's own transcript is there.
    expect(readFileSync(transcript, 'utf8')).toContain('echo: hi');

    // Back, and a message: --resume in one new tab.
    expect((await cli(['unarchive', key])).code).toBe(0);
    const again = await cli(['input', '--config', join(dir, 'aio.config.json'), '--session', key, '--wait', '--timeout', '60s', 'again']);
    expect(again.code, again.out + again.err + logs()).toBe(0);
    expect(again.out).toContain('echo: again');
    const resumeArgv = starts()[1]!.argv;
    const addDirAt = resumeArgv.indexOf('--add-dir');
    expect(addDirAt).toBeGreaterThan(-1);
    expect(resumeArgv[addDirAt + 1]).toContain('/session-files/attachments/');
    expect(resumeArgv).toEqual(['--resume', uuid, '--model', 'claude-e2e-model', '--permission-mode', 'bypassPermissions', '--add-dir', resumeArgv[addDirAt + 1]!, '--', 'again']);
    expect(herdr().panes!.map((p) => p.pane)).toEqual(['w1:p3']);

    const closed = await cli(['close', key]);
    expect(closed.code, closed.out + closed.err + logs()).toBe(0);
    expect(closed.out.trim()).toBe(`closed herdr w1:p3 (${key}); nothing is deleted: its next message starts it again in a new tab`);
    expect(ended().map((e) => e.pid)).toEqual([st.pid, starts()[1]!.pid]);
    expect(closeCalls()).toEqual([
      ['pane', 'close', 'w1:p2'],
      ['pane', 'close', 'w1:p3'],
    ]);
    // Nothing left to close: said, exit 0.
    expect((await cli(['close', key])).out).toContain('its agent runs in no terminal now');
  }, 180_000);

  it('aio panes clean --dry-run lists only the tabs agents-io opened that are left (a crashed agent’s), closing nothing; then it closes them; a person’s tab in the same herdr is never listed or closed #PL-9', async () => {
    const r = await cli(['new', '--on', 'box-a', '--cwd', join(work, 'app'), '--model', 'instance:claude', '--title', 'Crash me', '--pane', '--timeout', '90s', 'hi']);
    expect(r.code, r.out + r.err + logs()).toBe(0);
    const key = r.out.trim().split('\n')[0]!.split(/\s+/)[0]!;
    const pane = herdr().panes!.at(-1)!;
    // It crashes: its registry file stays, so its tab is kept (its screen says why).
    writeFileSync(`${record}.crash-${pane.shellPid}`, '');
    await waitFor('the crash', () => events(key).some((e) => e.body.t === 'notice' && String((e.body as { message?: string }).message).includes('exited')), 30_000, logs);
    await new Promise((res) => setTimeout(res, 1000));
    expect(herdr().panes!.map((p) => p.pane)).toEqual([pane.pane]);
    // A person's own tab in the same herdr (a process this test started).
    person = spawn('sleep', ['120'], { stdio: 'ignore' });
    await setHerdr({ panes: [...herdr().panes!, { pane: 'w1:p90', server: 'default', cwd: work, label: 'mine', shellPid: person.pid!, terminal: 'term-90' }] });

    const calls = closeCalls().length;
    const dry = await cli(['panes', 'clean', '--dry-run']);
    expect(dry.code, dry.out + dry.err + logs()).toBe(0);
    expect(dry.out.trim().split('\n')).toEqual([`box-a  herdr ${pane.pane}  "Crash me"  ${key}  exited  close`]);
    expect(closeCalls()).toHaveLength(calls);

    const clean = await cli(['panes', 'clean']);
    expect(clean.code, clean.out + clean.err + logs()).toBe(0);
    expect(clean.out.trim().split('\n')).toEqual([`box-a  herdr ${pane.pane}  "Crash me"  ${key}  exited  closed`]);
    expect(closeCalls().slice(calls)).toEqual([['pane', 'close', pane.pane]]);
    expect(herdr().panes!.map((p) => p.pane)).toEqual(['w1:p90']);
    expect(person.exitCode).toBeNull();
    expect((await cli(['panes', 'clean', '--dry-run'])).out.trim()).toBe('no herdr tabs agents-io opened are left');
  }, 180_000);

  it('a catalog process change closes and resumes the pane before the next input #PL-4 #PL-9', async () => {
    const r = await cli(['new', '--on', 'box-a', '--cwd', join(work, 'app'), '--model', 'instance:claude', '--pane', '--timeout', '60s', 'before']);
    expect(r.code, r.out + r.err + logs()).toBe(0);
    const key = r.out.trim().split('\n')[0]!.split(/\s+/)[0]!;
    const first = starts().at(-1)!;
    const uuid = first.argv[first.argv.indexOf('--session-id') + 1]!;
    const change = await cli(['model', 'alternate', '--session', key]);
    expect(change.code, change.err + logs()).toBe(0);
    const next = await cli(['input', '--config', join(dir, 'aio.config.json'), '--session', key, '--wait', '--timeout', '45s', 'after']);
    expect(next.code, next.out + next.err + logs()).toBe(0);
    expect(next.out).toContain('echo: after');
    expect(ended().some(e => e.pid === first.pid)).toBe(true);
    const resumed = starts().at(-1)!;
    expect(resumed.argv.slice(0, 4)).toEqual(['--resume', uuid, '--model', 'alternate-model']);
    expect(events(key).filter(e => e.body.t === 'turn.completed')).toHaveLength(2);
    await cli(['close', key]);
  }, 150_000);
});
