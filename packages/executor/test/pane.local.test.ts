import { appendFileSync, chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createConnection } from 'node:net';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Readable, Writable } from 'node:stream';
import { afterEach, describe, expect, it } from 'vitest';
import { classifyRequestRisk, execCid, type ExecEv, type HarnessEvent } from '@agents-io/protocol';
import { type RunningExecutor } from '../src/executor.js';
import { Journal } from '../src/journal.js';
import { lstart, psText } from './observe/helpers.js';
import { Binder, type BindFiles, type BindProc } from '../src/observe/bind.js';
import { allowed, PaneHerdr, shellReady } from '../src/pane/herdr.js';
import { cleanPanes } from '../src/pane/clean.js';
import { endProcess, type CloseDeps } from '../src/pane/close.js';
import { LaunchServer, isLauncherCommand, launchEnv, launchLine, paneLaunch } from '../src/pane/launch.js';
import { sessionTokenPath } from '../src/paths.js';
import { FakeHost, startExecutor, HOST_ID, bid, fakeHarness, input, loader, quietLog, run, setup, tmp } from './helpers.js';
import { MENU_OPTIONS, menuScreen, workingScreen, type MenuName } from './observe/menus.js';
import { fakeHerdr, flag, writeRegistry, writeTurn, type FakeHerdrState, type StubStart } from './pane/helpers.js';
import type { PaneHerdrExec as FakeHerdrExec } from '../src/pane/herdr.js';
import { readMenu } from '../src/observe/screen.js';
import { launchAutoPolicy, PANE_OPTION, PaneHarness, paneWhere, type PaneDeps } from '../src/pane/session.js';
import { codexLaunchDigest, codexLaunchReceipt } from '../src/observe/parse-codex.js';
import { paneDriverFor } from '../src/pane/drivers.js';
import type { Instance } from '../src/config.js';
import { ManualHarness, input as ownerInput, setup as setupLane, until } from '../../session/test/helpers.js';

/*
 * Agents in herdr tabs, step 1a (docs/design/session-placement §5.2, §5.3, §5.5; PL-9): the
 * executor's own pieces against an in-process herdr (never the machine's): the herdr calls it may
 * make, the launcher and its socket, and `open` with `pane` end to end through `aio-exec run` in
 * this process against a stand-in host: the check, the one tab, the shell wait, the launch with
 * the executor's uuid and environment, the bind from the launcher's report, the ready check, a
 * startup screen as `waiting`, the journal's records and the observe exclusion.
 */

const timers = { backoffMinMs: 50, backoffMaxMs: 200, refusedMs: 400 };
let cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const c of cleanup.reverse()) await c();
  cleanup = [];
});

const SECRET = 'sk-test-pane-secret-value-0000';

describe('herdr, as the executor runs it for a pane #PL-9', () => {
  it('asks only what the start needs, on the configured server: never --env, --machine, --remote or --focus; never moves, splits or focuses, closes only one pane by id (§5.7), never starts an agent or reports one', async () => {
    const { exec, state } = fakeHerdr({ servers: [{ name: 'default', default: true }, { name: 'work', default: false }] });
    const h = new PaneHerdr({ exec });
    expect(await h.check()).toEqual({ ok: true, server: { name: 'default', isDefault: true } });
    const work = await h.check('work');
    expect(work).toEqual({ ok: true, server: { name: 'work', isDefault: false } });
    expect(await h.check('nope')).toMatchObject({ ok: false, reason: 'server_unknown' });
    expect(await h.check('nope', 'plan', false)).toMatchObject({ ok: false, reason: 'server_unknown' });
    expect(await h.check('worker-hub', 'plan', true)).toEqual({ ok: true, server: { name: 'worker-hub', isDefault: false } });
    expect(await h.check('--bad', 'plan', true)).toMatchObject({ ok: false, reason: 'server_unknown' });
    const tab = await h.tabCreate({ name: 'work', isDefault: false }, { cwd: '/w', label: 'Fix it' });
    expect(tab).toMatchObject({ ok: true, tab: { pane: 'w1:p2', terminal: expect.any(String) } });
    expect(state.tabs).toEqual([{ server: 'work', cwd: '/w', label: 'Fix it', pane: 'w1:p2' }]);
    expect(h.calls).toEqual([
      ['session', 'list', '--json'],
      ['session', 'list', '--json'],
      ['session', 'list', '--json'],
      ['session', 'list', '--json'],
      ['session', 'list', '--json'],
      ['session', 'list', '--json'],
      ['--session', 'work', 'workspace', 'list'],
      ['--session', 'work', 'tab', 'create', '--cwd', '/w', '--label', 'Fix it', '--no-focus'],
    ]);
    // §5.7: one pane by id, nothing else (never a tab close, never a flag).
    expect(() => allowed(['pane', 'close', 'w1:p1'])).not.toThrow();
    expect(() => allowed(['--session', 'work', 'pane', 'close', 'w1:p1'])).not.toThrow();
    for (const bad of [
      ['tab', 'close', 'w1:t1'],
      ['pane', 'close'],
      ['pane', 'close', 'w1:p1', 'w1:p2'],
      ['pane', 'close', '--all'],
      ['pane', 'move', 'w1:p1'],
      ['pane', 'resize', 'w1:p1'],
      ['pane', 'split', 'w1:p1'],
      ['tab', 'focus', 'w1:t1'],
      ['agent', 'start', 'claude'],
      ['agent', 'prompt', 'w1:p1', 'x'],
      ['pane', 'report-agent-session', 'w1:p1'],
      // Keys: Enter only (a typed input's), no raw keystroke passthrough (OV-10).
      ['pane', 'send-keys', 'w1:p1', 'esc'],
      ['pane', 'send-keys', 'w1:p1', 'enter', 'ctrl+c'],
      ['tab', 'create', '--env', 'A=1'],
      ['tab', 'create', '--focus'],
      ['--machine', 'm', 'session', 'list'],
      ['session', 'list', '--remote', 'x'],
    ]) expect(() => allowed(bad), bad.join(' ')).toThrow();
    // The launch line is one argument: what it says is not a flag of herdr's.
    expect(() => allowed(['pane', 'run', 'w1:p1', ' exec x --focus'])).not.toThrow();
  });

  it('handles a legacy workspace-only answer and ignores a disconnected target #PL-9', async () => {
    const server = { name: 'legacy-qa', isDefault: false };
    const ok = (v: unknown) => ({ ok: true as const, stdout: JSON.stringify(v) });
    let connected = true;
    const h = new PaneHerdr({ exec: async (_, argv) => {
      if (argv[0] === 'session') return ok({ sessions: [{ name: server.name, running: connected }] });
      switch (argv.slice(2, 4).join(' ')) {
        case 'tab create': return { ok: false, missing: false, timedOut: false, noWorkspace: true };
        case 'workspace create': return ok({ workspace_id: 'w2' });
        case 'pane list': return ok({ panes: [
          { workspace_id: 'w1', pane_id: 'old' },
          { workspace_id: 'w2', pane_id: 'new', tab_id: 't2' },
        ] });
        default: return { ok: false, missing: false, timedOut: false };
      }
    } });
    const options = { cwd: '/app', label: 'new' };
    expect(await h.tabCreate(server, options)).toMatchObject({ ok: true, tab: { pane: 'new', tab: 't2' } });
    connected = false;
    expect(await h.tabCreate(server, options)).toMatchObject({ ok: false });
    expect(h.calls.filter(c => c[2] === 'workspace' && c[3] === 'create')).toHaveLength(1);
  });

  it('parallel first opens share one workspace and keep both labels on the selected server #PL-9', async () => {
    const { exec, state } = fakeHerdr({ workspaces: [], servers: [{ name: 'private-qa', default: false }] });
    const h = new PaneHerdr({ exec });
    const server = { name: 'private-qa', isDefault: false };
    const results = await Promise.all(['alpha', 'beta'].map(label => h.tabCreate(server, { cwd: '/app', label })));
    expect(results.every(r => r.ok)).toBe(true);
    expect(state.tabs.map(t => t.label)).toEqual(['alpha', 'beta']);
    expect(new Set(state.tabs.map(t => t.pane)).size).toBe(2);
    expect(state.verbs).toEqual(['workspace list', 'workspace create', 'tab rename', 'workspace list', 'tab create']);
    expect(h.calls.every(args => args[0] === '--session' && args[1] === server.name)).toBe(true);
  });

  it('not installed, not running, or no such server: why, for herdr_unavailable', async () => {
    const off = fakeHerdr({ installed: false });
    expect(await new PaneHerdr({ exec: off.exec }).check()).toMatchObject({ ok: false, reason: 'not_installed' });
    const down = fakeHerdr({ running: false });
    expect(await new PaneHerdr({ exec: down.exec }).check()).toMatchObject({ ok: false, reason: 'not_running' });
    const noDefault = fakeHerdr({ servers: [{ name: 'work', default: false }] });
    expect(await new PaneHerdr({ exec: noDefault.exec }).check()).toMatchObject({ ok: false, reason: 'server_unknown' });
  });

  it('the shell is at its prompt only when it is the foreground group and nothing else runs there', () => {
    expect(shellReady({ shellPid: 10, foregroundGroup: 10, foregroundPids: [] })).toBe(true);
    expect(shellReady({ shellPid: 10, foregroundGroup: 10, foregroundPids: [10] })).toBe(true);
    expect(shellReady({ shellPid: 10, foregroundGroup: 11, foregroundPids: [11] })).toBe(false);
    expect(shellReady({ shellPid: 10, foregroundPids: [12] })).toBe(false);
    expect(shellReady({ foregroundPids: [] })).toBe(false);
    expect(shellReady(undefined)).toBe(false);
  });
});

describe('the launcher and its socket #PL-9', () => {
  async function server() {
    const dir = tmp('aio-pane-sock-');
    const s = new LaunchServer(join(dir, 'pane.sock'));
    await s.start();
    cleanup.push(() => s.stop());
    return s;
  }
  const sink = () => {
    const out: string[] = [];
    return { out, stream: new Writable({ write: (c, _e, cb) => (out.push(String(c)), cb()) }) };
  };

  it('a launch id is good once: the launcher gets the argv and the executor environment, keeps only the terminal, language and herdr variables of its pane, and execs; the line carries only the id and the socket', async () => {
    const s = await server();
    expect(statSync(s.path).mode & 0o777).toBe(0o600);
    const outcomes: unknown[] = [];
    s.expect('l_one', {
      ttlMs: 5000,
      accept: (r) => (r.pane === 'w1:p3' ? { ok: true, plan: { argv: ['/bin/claude', '--session-id', 'u-1'], env: { PATH: '/bin', ANTHROPIC_API_KEY: SECRET, CLAUDE_CODE_SESSION_ID: 'parent' }, unset: ['CLAUDE_CODE_SESSION_ID'], cwd: '/w' } } : { ok: false, reason: 'another pane' }),
      done: (o) => outcomes.push(o),
    });
    const line = launchLine('/home/u/.local/state/aio-exec/aio-launch', 'l_one');
    expect(line).toBe(' exec /home/u/.local/state/aio-exec/aio-launch l_one');
    expect(launchLine("/home/u/my state/aio-launch", 'l_one')).toBe(" exec '/home/u/my state/aio-launch' l_one");
    expect(line).not.toContain(SECRET);
    let got: { file: string; argv: string[]; env: Record<string, string> } | undefined;
    let cwd = '';
    const paneEnv = { HERDR_PANE_ID: 'w1:p3', HERDR_TAB_ID: 'w1:t3', TERM: 'xterm-256color', COLORTERM: 'truecolor', LANG: 'C.UTF-8', LC_CTYPE: 'UTF-8', ANTHROPIC_MODEL: 'rc', CLAUDE_CONFIG_DIR: '/rc', HTTPS_PROXY: 'http://rc' };
    const term = sink();
    const code = await paneLaunch({ socket: s.path, id: 'l_one', env: paneEnv, chdir: (d) => (cwd = d), execve: (file, argv, env) => (got = { file, argv, env }), out: term.stream });
    expect(code).toBe(0);
    // Right before its exec: the tab titled with the harness's name and the screen cleared (the typed line gone), nothing else.
    expect(term.out.join('')).toBe('\x1b]2;claude\x07\x1b[H\x1b[2J\x1b[3J');
    expect(got!.file).toBe('/bin/claude');
    expect(got!.argv).toEqual(['/bin/claude', '--session-id', 'u-1']);
    expect(cwd).toBe('/w');
    expect(got!.env).toEqual({ PATH: '/bin', ANTHROPIC_API_KEY: SECRET, HERDR_PANE_ID: 'w1:p3', HERDR_TAB_ID: 'w1:t3', TERM: 'xterm-256color', COLORTERM: 'truecolor', LANG: 'C.UTF-8', LC_CTYPE: 'UTF-8' });
    await new Promise((r) => setTimeout(r, 50));
    expect(outcomes).toEqual([{ ok: true, report: { pid: process.pid, ppid: process.ppid, pane: 'w1:p3' } }]);

    // The same id again: refused, nothing started; the launcher says so in the tab and waits for Enter.
    const out = sink();
    let again = false;
    expect(await paneLaunch({ socket: s.path, id: 'l_one', env: paneEnv, execve: () => (again = true), out: out.stream, input: Readable.from([]) })).toBe(1);
    expect(again).toBe(false);
    expect(out.out.join('')).toMatch(/unknown, used or expired[\s\S]*Press Enter/);
  });

  it('a report from another pane is refused and the open hears why; a launcher that cannot reach the executor says why and waits for Enter', async () => {
    const s = await server();
    const outcomes: unknown[] = [];
    s.expect('l_two', { ttlMs: 5000, accept: (r) => (r.pane === 'w1:p3' ? { ok: false, reason: 'unexpected' } : { ok: false, reason: `the launcher runs in pane ${r.pane}, not w1:p3` }), done: (o) => outcomes.push(o) });
    const out = sink();
    expect(await paneLaunch({ socket: s.path, id: 'l_two', env: { HERDR_PANE_ID: 'w2:p9' }, execve: () => undefined, out: out.stream, input: Readable.from([]) })).toBe(1);
    expect(outcomes).toEqual([{ ok: false, reason: 'the launcher runs in pane w2:p9, not w1:p3' }]);
    expect(out.out.join('')).toContain('not w1:p3');
    const lost = sink();
    expect(await paneLaunch({ socket: join(tmp('aio-pane-none-'), 'gone.sock'), id: 'l_x', env: {}, execve: () => undefined, out: lost.stream, input: Readable.from(['\n']) })).toBe(1);
    expect(lost.out.join('')).toMatch(/cannot reach the executor[\s\S]*Press Enter/);
  });

  it('a launch called off is refused to a launcher that comes later; a launcher silent after its answer is given up at its time and its connection closed', async () => {
    const s = await server();
    const plan = { ok: true as const, plan: { argv: ['/bin/claude'], env: {}, unset: [], cwd: '/w' } };
    const outcomes: unknown[] = [];
    s.expect('l_c', { ttlMs: 5000, accept: () => plan, done: (o) => outcomes.push(o) });
    s.cancel('l_c', 'the executor stopped following this session');
    s.cancel('l_c', 'twice');
    expect(outcomes).toEqual([{ ok: false, reason: 'the executor stopped following this session' }]);
    const out = sink();
    let ran = false;
    expect(await paneLaunch({ socket: s.path, id: 'l_c', env: {}, execve: () => (ran = true), out: out.stream, input: Readable.from([]) })).toBe(1);
    expect(ran).toBe(false);
    expect(out.out.join('')).toContain('unknown, used or expired');

    const late: unknown[] = [];
    s.expect('l_h', { ttlMs: 1000, accept: () => plan, done: (o) => late.push(o) });
    const sock = createConnection(s.path);
    let closed = false;
    let answer = '';
    sock.on('close', () => (closed = true));
    sock.on('error', () => undefined);
    sock.on('data', (d) => (answer += String(d)));
    await new Promise((r) => sock.on('connect', r));
    sock.write(JSON.stringify({ t: 'hello', id: 'l_h', pid: 5, ppid: 1 }) + '\n');
    await new Promise((r) => setTimeout(r, 1300));
    expect(answer).toContain('"t":"go"');
    expect(late).toEqual([{ ok: false, reason: 'the launcher did not start the agent within 1 s' }]);
    expect(closed).toBe(true);
  });

  it('the launch line runs the state directory script, which execs the launcher in the same process: the pane never shows node, and the pid stays the shell pid', async () => {
    const dir = realpathSync(tmp('aio-pane-script-'));
    // A stand-in launcher: says its pid and its arguments, then execs a "harness" that says its pid too.
    const fake = join(dir, 'fake-launcher.mjs');
    writeFileSync(fake, "process.stdout.write(`launcher ${process.pid} ${process.argv.slice(2).join(' ')}\\n`); process.execve('/bin/sh', ['sh', '-c', 'echo harness $$'], {});\n");
    const s = new LaunchServer(join(dir, 'pane.sock'), undefined, { stateDir: dir, self: [process.execPath, fake] });
    await s.start();
    cleanup.push(() => s.stop());
    expect(s.script).toBe(join(dir, 'aio-launch'));
    expect(statSync(s.script).mode & 0o777).toBe(0o700);
    const line = launchLine(s.script, 'l_abc');
    expect(line).toBe(` exec ${s.script} l_abc`);
    const { spawnSync } = await import('node:child_process');
    const r = spawnSync('/bin/sh', ['-c', `echo shell $$;${line}`], { encoding: 'utf8' });
    const [shell, launcher, harness] = r.stdout.trim().split('\n');
    const pid = shell!.split(' ')[1];
    expect(launcher).toBe(`launcher ${pid} pane-launch --socket ${s.path} l_abc`);
    expect(harness).toBe(`harness ${pid}`);
    // While the script runs (before its exec) the process is the launcher, never a shell a person uses.
    expect(isLauncherCommand(`/bin/sh ${s.script} l_abc`)).toBe(true);
    expect(isLauncherCommand(`${process.execPath} /opt/aio-exec/main.js pane-launch --socket /s l_abc`)).toBe(true);
    expect(isLauncherCommand('-zsh')).toBe(false);
    // A program that is gone: said in the tab, then the tab waits for Enter.
    const other = join(dir, 'other');
    mkdirSync(other);
    const gone = new LaunchServer(join(other, 'pane.sock'), undefined, { stateDir: other, self: [join(dir, 'no-node'), fake] });
    await gone.start();
    cleanup.push(() => gone.stop());
    const g = spawnSync('/bin/sh', ['-c', launchLine(gone.script, 'l_x')], { encoding: 'utf8', input: '\n' });
    expect(g.status).toBe(127);
    expect(g.stdout).toMatch(/could not start the agent in this tab: .*no-node is gone\nPress Enter/);
  });

  it('the harness environment: the executor own and the plan, the pane only for TERM, COLORTERM, LANG, LC_*, HERDR_*; unset last', () => {
    expect(launchEnv({ env: { A: '1', TERM: 'dumb', CLAUDE_CODE_ENTRYPOINT: 'sdk' }, unset: ['CLAUDE_CODE_ENTRYPOINT'] }, { TERM: 'xterm', ANTHROPIC_BASE_URL: 'http://rc', LC_ALL: 'C', HERDR_PANE_ID: 'p' })).toEqual({ A: '1', TERM: 'xterm', LC_ALL: 'C', HERDR_PANE_ID: 'p' });
  });
});

/** `aio-exec run` in this process with a Claude Code instance, its config dir, and the in-process herdr. */
type StartOptions = { observePs?: () => string; herdr?: Partial<FakeHerdrState>; stub?: (s: StubStart, st: FakeHerdrState) => void; alive?: (pid: number) => boolean; config?: Record<string, unknown>; startTimeoutMs?: number; receiptMs?: number; execve?: boolean; paneOnly?: boolean; paneDefault?: 'pane' | 'headless'; claudeEnv?: Record<string, string | null>; proc?: PaneDeps['proc']; held?: PaneDeps['held']; kill?: PaneDeps['kill']; children?: PaneDeps['children']; hostFeatures?: string[] };

/** The pane options a test's `aio-exec run` gets (the same again after a restart). */
const paneRun = (exec: FakeHerdrExec, o: StartOptions) => ({
  exec,
  pace: { pollMs: 20, shellMs: 400, reportMs: 3000, herdrMs: 20, runningMs: 20, idleMs: 40, moveMs: 40 },
  inputPace: { delayMs: [10, 10, 10] as [number, number, number], receiptMs: o.receiptMs ?? 600, secondMs: 300, readyEveryMs: 20, readyRepeatMs: 100, resumeMs: 1500 },
  cardsPace: { readEveryMs: 30, stableMs: 60, quietMs: 300 },
  // Nobody else holds a conversation unless the test says so (never this machine's own processes).
  held: o.held ?? (async () => []),
  ...(o.proc ? { proc: o.proc } : {}),
  ...(o.alive ? { alive: o.alive } : {}),
  ...(o.kill ? { kill: o.kill } : {}),
  ...(o.children ? { children: o.children } : {}),
  ...(o.execve !== undefined ? { execve: o.execve } : {}),
});

async function start(o: StartOptions = {}) {
  const host = new FakeHost();
  if (o.hostFeatures) host.features = o.hostFeatures;
  cleanup.push(() => host.close());
  const url = await host.ready();
  const base = tmp('aio-pane-');
  const claudeDir = join(base, 'claude-config');
  mkdirSync(claudeDir);
  const claude = join(base, 'bin', 'claude');
  mkdirSync(join(base, 'bin'));
  writeFileSync(claude, '#!/bin/sh\necho "2.1.322 (Claude Code)"\n');
  chmodSync(claude, 0o755);
  const s = setup(url, {
    harnesses: { claude: { use: 'claude-code', ...(o.paneOnly ? { mode: 'pane' } : {}), executable: claude, configDir: claudeDir, env: o.claudeEnv ?? { ANTHROPIC_API_KEY: SECRET } }, fake: { use: 'bridge', command: process.execPath, args: [...loader, fakeHarness] } },
    pane: { startTimeoutMs: o.startTimeoutMs ?? 1000, ...(o.paneDefault ? { default: o.paneDefault } : {}) },
    ...(o.observePs ? { observe: { claudeConfigDirs: [claudeDir], harnesses: ['claude-code'] } } : {}),
    ...o.config,
  });
  const app = join(s.work, 'app');
  mkdirSync(app);
  const f = fakeHerdr(o.herdr);
  f.state.stub = (st) => (o.stub ?? defaultStub)(st, f.state);
  const logs: string[] = [];
  const exec: RunningExecutor = await startExecutor({
    stateDir: s.stateDir,
    configPath: s.configPath,
    log: quietLog(logs),
    timers,
    self: ['/usr/bin/node', '/opt/aio-exec/main.js'],
    pane: paneRun(f.exec, o),
    ...(o.observePs ? { observe: { ps: o.observePs, herdrExec: async () => undefined } } : {}),
  });
  cleanup.push(() => exec.stop());
  await host.hello();
  host.send({ t: 'resume', acks: {}, racks: {}, bindings: {}, jidKnown: true, syncN: 1 });
  return { host, exec, logs, herdr: f.state, herdrExec: f.exec, claude, claudeDir, app, o, ...s };
}

/**
 * Stop the test's executor and start it again on the same state, config and herdr (an executor
 * restart, or a daemon's local child restarting with it); the host's `resume` acks what it had.
 */
async function restartExec(t: Awaited<ReturnType<typeof start>>, whileStopped?: () => void): Promise<RunningExecutor> {
  const acked = Math.max(0, ...t.host.evs(B).map((e) => e.x));
  await t.exec.stop();
  whileStopped?.();
  const o = t.o;
  const links = t.host.links.length;
  const again = await startExecutor({ stateDir: t.stateDir, configPath: t.configPath, log: quietLog(t.logs), timers, self: ['/usr/bin/node', '/opt/aio-exec/main.js'], pane: paneRun(t.herdrExec, o) });
  cleanup.push(() => again.stop());
  await t.host.waitFor(() => t.host.links.length === links + 1 && t.host.link.frames.find((f) => f.t === 'hello'));
  t.host.send({ t: 'resume', acks: { [B]: acked }, racks: {}, bindings: { [B]: 'keep' }, jidKnown: true, syncN: 1 });
  return again;
}

/** What Claude Code does with an initial prompt: its registry file, then the turn in its transcript. */
function defaultStub(s: StubStart, st: FakeHerdrState): void {
  const id = flag(s.argv, '--session-id') ?? flag(s.argv, '--resume')!;
  const prompt = s.argv[s.argv.indexOf('--') + 1];
  writeRegistry(s.env.CLAUDE_CONFIG_DIR!, st.shellPid, id, s.cwd);
  // A resumed conversation goes on in the same transcript: its next turn.
  if (s.argv.includes('--')) writeTurn(s.env.CLAUDE_CONFIG_DIR!, s.cwd, id, prompt!, `echo: ${prompt}`, { model: flag(s.argv, '--model') ?? 'claude-test', n: st.starts.length });
}

const B = bid('p');
const paneOpen = (n: number, gen: number, extra: Record<string, unknown> = {}) => ({ cid: execCid.open(B, 1, gen), n, op: 'open' as const, bid: B, gen, he: 1, harness: 'claude', run: { ...run, model: 'claude-fast-1' }, pane: { start: 'turn', label: 'Fix the README' }, ...extra });
const turn = (n: number, turnId: string, text: string) => ({ cid: execCid.startTurn(turnId), n, op: 'startTurn' as const, bid: B, gen: 1, he: 1, turnId, inputs: [input(`in_${n}`, text)] });
const bodies = (host: FakeHost) => host.evs(B).map((e: ExecEv) => e.e.body);

describe('open with pane, through aio-exec run #PL-9', () => {
  it('matches complete launch text including command arguments when Codex changes context wrappers', () => {
    const digest = (message: string) => codexLaunchReceipt({ type: 'event_msg', payload: { type: 'user_message', message } });
    expect(digest('one\r\ntwo')).toBe(codexLaunchDigest('<environment_context>cwd</environment_context>\none\ntwo\n'));
    expect(digest('<in-app-browser-context>tab</in-app-browser-context>hi')).toBe(codexLaunchDigest('hi'));
    expect(digest('/goal task-1')).toBe(codexLaunchDigest('/goal task-1'));
    expect(digest('/goal task-2')).not.toBe(codexLaunchDigest('/goal task-1'));
    expect(digest('<task-notification>result</task-notification>')).toBe(codexLaunchDigest('<task-notification>result</task-notification>'));
  });

  it.each(['path', 'id'] as const)('ignores stale and concurrent Codex receipts at first launch (pane reports %s) #PL-9', async kind => {
    const home = tmp('pane-fresh-');
    const executable = join(home, 'codex');
    writeFileSync(executable, '#!/bin/sh\necho codex-cli 0.174.0\n', { mode: 0o755 });
    const dir = join(home, 'sessions', '2026', '12', '14');
    mkdirSync(dir, { recursive: true });
    const ids = [randomUUID(), randomUUID(), randomUUID()];
    const files = ids.map(id => join(dir, `rollout-2026-12-14T00-00-00-${id}.jsonl`));
    const prompt = 'shared task preamble '.repeat(8) + 'current assignment\n';
    let probes = 0;
    const { host, app } = await start({
      config: { harnesses: { codex: { use: 'codex', executable, home } } },
      herdr: { agents: () => {
        if (!existsSync(files[2]!)) return [];
        const index = Math.min(2, Math.floor(probes++ / 2));
        return [{ pane_id: 'w1:p2', agent: 'codex', agent_status: 'working',
          agent_session: { kind, value: (kind === 'id' ? ids : files)[index]!, agent: 'codex' } }];
      } },
      stub: (launch) => {
        for (const [index, path] of files.entries()) {
          // Yesterday's task was touched today. A second, simultaneous task shares the same directory and long prefix.
          const timestamp = new Date(Date.now() - (index === 0 ? 86_400_000 : 0)).toISOString();
          const text = index === 1 ? 'shared task preamble '.repeat(8) + 'sibling assignment' : launch.argv.at(-1)!.trim();
          const answer = ['stale result', 'sibling result', 'this result'][index];
          writeFileSync(path, [
            { type: 'session_meta', payload: { id: ids[index], timestamp, cwd: launch.cwd, originator: 'codex_cli_rs' } },
            { type: 'event_msg', payload: { type: 'task_started', turn_id: 't', turn_attribution: { turn_trigger: 'user' } } },
            { type: 'event_msg', payload: { type: 'item_completed', turn_id: 't', item: { type: 'UserMessage', id: 'u', content: [{ type: 'text', text }] } } },
            { type: 'event_msg', payload: { type: 'task_complete', turn_id: 't', last_agent_message: answer } },
          ].map(line => JSON.stringify({ timestamp, ...line })).join('\n') + '\n');
        }
      },
    });
    expect((await host.cmd({ ...paneOpen(1, 1), harness: 'codex', run: { ...run, model: '' }, cwd: app })).ok).toBe(true);
    expect((await host.cmd(turn(2, 'turn_1', prompt))).ok).toBe(true);
    await host.waitFor(() => bodies(host).find(b => b.t === 'turn.completed'));
    const events = bodies(host);
    const bound = events.filter(b => b.t === 'session.bound');
    expect(bound).toHaveLength(1);
    expect(bound[0]?.nativeId).toContain(ids[2]);
    expect(events.filter(e => e.t === 'text.snapshot' && e.final)).toMatchObject([{ text: 'this result' }]);
    expect(JSON.stringify(events)).not.toMatch(/stale result|sibling result/);
    expect(events.filter(e => e.t === 'turn.completed')).toHaveLength(1);
  });

  it.each([false, true])('promotes a held owner message through a busy Codex binding and waits for the matching rollout receipt (resume=%s) #IN-11', async resume => {
    const home = tmp('pane-steer-');
    const executable = join(home, 'codex');
    writeFileSync(executable, '#!/bin/sh\necho codex-cli 0.174.0\n', { mode: 0o755 });
    const nativeId = randomUUID();
    const directory = join(home, 'sessions', '2026', '12', '11');
    mkdirSync(directory, { recursive: true });
    const rollout = join(directory, `rollout-2026-12-11T00-00-00-${nativeId}.jsonl`);
    const append = (payload: object, type = 'event_msg') => appendFileSync(rollout, JSON.stringify({ timestamp: new Date().toISOString(), type, payload }) + '\n');
    const receipt = (id: string, text: string) => append({ type: 'item_completed', turn_id: 'active', item: { type: 'UserMessage', id, content: [{ type: 'text', text }] } });
    const { host, app, herdr } = await start({
      config: { harnesses: { codex: { use: 'codex', executable, home } } },
      herdr: { agents: () => existsSync(rollout) ? [{ pane_id: 'w1:p2', agent: 'codex', agent_status: 'working', agent_session: { kind: 'path', value: rollout, agent: 'codex' } }] : [] },
      stub: (launch, state) => {
        state.screen = pane => `• Working (3s • esc to interrupt)\n› ${state.boxes[pane] ?? 'Ask Codex to do anything'}\n  sample-model · ~/workspace`;
        if (!resume) append({ id: nativeId, cwd: launch.cwd, originator: 'codex_cli_rs', cli_version: '0.174.0' }, 'session_meta');
        append({ type: 'task_started', turn_id: 'active', turn_attribution: { turn_trigger: 'user' } });
        receipt('original', launch.argv.at(-1)!);
        append({ type: 'function_call', call_id: 'tool', name: 'exec_command', arguments: JSON.stringify({ cmd: 'echo test' }) }, 'response_item');
      },
    });
    if (resume) {
      append({ id: nativeId, cwd: realpathSync(app), originator: 'codex_cli_rs', cli_version: '0.174.0' }, 'session_meta');
      append({ type: 'task_started', turn_id: 'past' });
      append({ type: 'item_completed', turn_id: 'past', item: { type: 'UserMessage', id: 'past-user', content: [{ type: 'text', text: 'earlier' }] } });
      append({ type: 'task_complete', turn_id: 'past', last_agent_message: 'done' });
    }
    expect(await host.cmd({ ...paneOpen(1, 1), harness: 'codex', run: { ...run, model: '' }, cwd: app, ...(resume ? { resume: nativeId } : {}) })).toMatchObject({ ok: true });
    const harness = new ManualHarness();
    const open = harness.open.bind(harness);
    let sequence = 1;
    harness.open = async args => {
      const session = await open(args);
      session.startTurn = async (turnId, inputs) => {
        expect(await host.cmd({ ...turn(++sequence, turnId, ''), inputs })).toMatchObject({ ok: true });
      };
      return session;
    };
    const { lane, events } = setupLane({ harness, observable: true });
    let cursor = 0;
    const relay = () => {
      for (const frame of host.evs(B).slice(cursor)) {
        harness.session!.q.push(frame.e as HarnessEvent);
        cursor++;
      }
    };
    const sender = { ...ownerInput('owner', { principal: 'local:owner' }).origin, via: 'xm-hub:hub', adapter: 'xm-hub', by: { tenant: 'home', workspace: 'one', user: 'owner', via: 'sso' } };
    const send = (text: string, held = false) => lane.command({ type: 'input', sessionKey: 's1', mode: 'queue', input: { ...ownerInput(text, { id: text }), origin: sender, ...(held ? { waitForTurn: true } : {}) } });
    await send('original');
    const consumed = () => events().filter(event => event.body.t === 'input.consumed').map(event => event.body);
    await until(() => { relay(); return consumed().length === 1; });
    if (resume) expect(herdr.starts[0]!.argv).toContain(nativeId);
    const running = lane.activeTurn()!.turnId;
    if (resume) {
      const notice = ownerInput('update', { id: 'update' });
      notice.origin = { kind: 'system', principal: sender.principal, evidence: 'device_only', via: 'listen', adapter: 'listen' };
      notice.source = { kind: 'inbox_wake', hop: 1 };
      notice.channelContext = { channel: 'listen' };
      expect(await lane.command({ type: 'input', sessionKey: 's1', mode: 'queue', input: notice })).toMatchObject({ disposition: 'steer' });
      await until(() => herdr.keys.length === 1);
      await send('selected', true);
      expect(await lane.steerQueued('selected', async () => true)).toBe('queued');
      expect(sequence).toBe(3);
      receipt('notice', herdr.boxes['w1:p2']!);
      delete herdr.boxes['w1:p2'];
      await until(() => { relay(); return consumed().length === 2 && bodies(host).some(body => body.t === 'turn.completed'); });
      expect(consumed()[1]).toEqual({ t: 'input.consumed', inputIds: ['update'], turnId: running });
      expect(lane.queued()).toEqual(['selected']);
    } else {
      await send('selected', true);
      expect(herdr.keys).toEqual([]);
    }
    expect(await lane.steerQueued('selected', async () => true)).toBe('steered');
    const submitted = resume ? 2 : 1;
    await until(() => herdr.keys.length === submitted);
    expect(herdr.keys).toEqual(Array(submitted).fill({ pane: 'w1:p2', keys: ['enter'] }));
    expect(consumed()).toHaveLength(submitted);
    expect(herdr.boxes['w1:p2']).toBe('selected');
    receipt('followup', herdr.boxes['w1:p2']!);
    await until(() => { relay(); return consumed().length === submitted + 1; });
    expect(consumed().at(-1)).toEqual({ t: 'input.consumed', inputIds: ['selected'], turnId: running });
    expect(lane.activeTurn()?.turnId).toBe(running);
    expect(events().some(event => event.body.t === 'turn.completed')).toBe(false);
    append({ type: 'item_completed', turn_id: 'active', item: { type: 'CommandExecution', id: 'tool', command: 'echo test', status: 'completed', exit_code: 0, aggregated_output: 'test' } });
    await until(() => { relay(); return events().some(event => event.body.t === 'item.completed' && event.body.item.type === 'command'); });
    expect(lane.activeTurn()?.turnId).toBe(running);
  });

  it('opens one new tab in the checked directory, waits for its shell, then the first turn launches Claude Code there on the executor uuid and the model, with the executor environment; it binds and becomes ready; its first turn is the host turn (consumed once); a second input is typed into the pane #OV-4', async () => {
    const t = await start();
    const hello = await t.host.hello();
    expect(hello.exec?.features).toEqual(['query', 'pane', 'pane.startupPolicy', 'pane.label', 'models', 'respond', 'respond.driven', 'steer.driven', 'past', 'pane.close', 'origin', 'pane.tab', 'listen.line', 'past.info', 'item.diff', 'item.diff.outside', 'item.full', 'workspace', 'acp.history', 'session.activity', 'workspace.checkpoint', 'agent.rpc', 'update', 'update.prestage', 'observe.reliable', 'run.aliases', 'run.settings', 'providers', 'providers.candidates', 'harness.manage', 'run.provider', 'skills', 'run.apply', 'resume.carry']);
    const opened = await t.host.cmd({ ...paneOpen(1, 1), cwd: t.app });
    expect(opened).toMatchObject({ ok: true, value: { mode: 'opened', hosting: 'pane', pane: { mux: 'herdr', server: 'default', id: 'w1:p2' }, cwd: realpathSync(t.app), paneStart: { state: 'pending' } } });
    expect(t.herdr.tabs).toEqual([{ server: 'default', cwd: realpathSync(t.app), label: 'Fix the README', pane: 'w1:p2' }]);
    expect(t.herdr.lines).toEqual([]);

    const accepted = await t.host.cmd(turn(2, 'turn_1', 'hi'));
    expect(accepted).toMatchObject({ ok: true, value: { state: 'accepted' } });
    // One launch line: a leading space, exec, this program, the socket and the id; nothing of the settings.
    expect(t.herdr.lines).toHaveLength(1);
    expect(t.herdr.lines[0]!.line).toMatch(/^ exec \S+\/aio-launch l_[a-z2-7]{26}$/);
    expect(t.herdr.lines[0]!.line).not.toMatch(/node|main\.js|socket/);
    expect(t.herdr.lines[0]!.line).not.toContain(SECRET);
    // What runs: the instance's claude, the executor's uuid, the model, the prompt; the environment the executor's.
    const st = t.herdr.starts[0]!;
    const uuid = flag(st.argv, '--session-id')!;
    expect(uuid).toMatch(/^[0-9a-f-]{36}$/);
    expect(st.file).toBe(t.claude);
    const attachDir = join(t.stateDir, 'session-files', 'attachments', 'b_pppppppppppppppppppppppppp');
    expect(st.argv).toEqual([t.claude, '--session-id', uuid, '--model', 'claude-fast-1', '--permission-mode', 'default', '--add-dir', attachDir, '--', 'hi']);
    expect(st.cwd).toBe(realpathSync(t.app));
    expect(st.env.ANTHROPIC_API_KEY).toBe(SECRET);
    expect(st.env.CLAUDE_CONFIG_DIR).toBe(t.claudeDir);
    expect(st.env.TERM).toBe('xterm-test');
    expect(st.env.HERDR_PANE_ID).toBe('w1:p2');
    expect(st.env).not.toHaveProperty('ANTHROPIC_MODEL');
    expect(st.env.HTTPS_PROXY).toBe(process.env.HTTPS_PROXY);

    // Ready on the uuid: session.bound declares the pane, started by agents-io, taking typed input; the first turn is the host's.
    await t.host.waitFor(() => bodies(t.host).find((b) => b.t === 'turn.completed'));
    const evs = bodies(t.host);
    const bound = evs.find((b) => b.t === 'session.bound') as { nativeId: string; observe: Record<string, unknown> };
    expect(bound).toMatchObject({ nativeId: uuid, observe: { input: 'pane', origin: 'pane', pane: { mux: 'herdr', server: 'default', id: 'w1:p2' }, note: 'messages are typed into herdr w1:p2' } });
    // The first message is consumed (so the host never sends it again).
    expect(evs.filter((b) => b.t === 'input.consumed')).toEqual([{ t: 'input.consumed', inputIds: ['in_2'], turnId: 'turn_1' }]);
    expect(bound.observe).not.toHaveProperty('starting');
    expect(evs.filter((b) => 'turnId' in b && (b as { turnId?: string }).turnId !== undefined).every((b) => (b as { turnId: string }).turnId === 'turn_1')).toBe(true);
    expect(evs).toContainEqual(expect.objectContaining({ t: 'text.snapshot', text: 'echo: hi', final: true }));
    expect(evs).toContainEqual(expect.objectContaining({ t: 'turn.completed', turnId: 'turn_1', status: 'completed' }));
    // A model's key is nowhere but the harness's environment: not in a frame, a herdr argv, the journal's records.
    expect(JSON.stringify(t.host.all())).not.toContain(SECRET);
    expect(JSON.stringify(t.herdr.lines)).not.toContain(SECRET);
    const rt = t.exec.runtimes.get(HOST_ID)!;
    expect(rt.journal.panes.get(B)).toMatchObject({ step: 'launch', server: 'default', pane: 'w1:p2', uuid });

    // Typed input from here (step 2): the paste with its bracketed-paste marks, then Enter, after the journaled steps; the receipt is the host's turn.
    t.herdr.onEnter = (_pane, text) => writeTurn(st.env.CLAUDE_CONFIG_DIR!, st.cwd, uuid, text, `echo: ${text}`, { n: 2 });
    expect(await t.host.cmd(turn(3, 'turn_2', 'more'))).toMatchObject({ ok: true, value: { state: 'accepted' } });
    await t.host.waitFor(() => bodies(t.host).find((b) => b.t === 'turn.completed' && b.turnId === 'turn_2'));
    expect(t.herdr.sent).toEqual([{ pane: 'w1:p2', text: '\x1b[200~more\x1b[201~' }]);
    expect(t.herdr.keys).toEqual([{ pane: 'w1:p2', keys: ['enter'] }]);
    const second = t.host.evs(B).map((e) => e.e).filter((e) => e.turnId === 'turn_2').map((e) => e.body);
    expect(second[0]).toMatchObject({ t: 'turn.started', turnId: 'turn_2', initiator: 'host' });
    expect(second).toContainEqual({ t: 'input.consumed', inputIds: ['in_3'], turnId: 'turn_2' });
    expect(second).toContainEqual(expect.objectContaining({ t: 'text.snapshot', text: 'echo: more', final: true }));
    expect(second.at(-1)).toMatchObject({ t: 'turn.completed', turnId: 'turn_2', status: 'completed' });
    // Each step on disk before its bytes; the receipt's result after it.
    const steps = [...rt.journal.bindings.get(B)!.inputs.values()];
    // The first message too (step 1c): journaled as a delivery before the launch line, its receipt the first turn.
    expect(steps).toEqual([
      expect.objectContaining({ turnId: 'turn_1', fp: 'hi', inputIds: ['in_2'], offset: 0, nativeId: uuid, step: 'entered', res: { state: 'accepted', nativeTurn: expect.stringMatching(/^o:p-/) } }),
      expect.objectContaining({ turnId: 'turn_2', fp: 'more', inputIds: ['in_3'], step: 'entered', res: { state: 'accepted', nativeTurn: expect.stringMatching(/^o:p-/) } }),
    ]);
    expect(t.herdr.lines).toHaveLength(1);
    expect(t.herdr.tabs).toHaveLength(1);
  });

  it('typed input waits for the pane: someone typing refuses it (nothing typed) until the box is empty again (session.state idle); text that differs after the paste gets no Enter; a transcript that never shows it ends delivery_unconfirmed #OV-4', async () => {
    const t = await start();
    await t.host.cmd(paneOpen(1, 1));
    await t.host.cmd(turn(2, 'turn_1', 'hi'));
    await t.host.waitFor(() => bodies(t.host).find((b) => b.t === 'turn.completed'));
    const st = t.herdr.starts[0]!;
    const uuid = flag(st.argv, '--session-id')!;
    // Someone is typing in the tab: refused, retryable, nothing typed.
    t.herdr.boxes['w1:p2'] = 'half a sent';
    expect(await t.host.cmd(turn(3, 'turn_2', 'more'))).toMatchObject({ ok: false, error: { code: 'agent_blocked', retryable: true, message: 'herdr w1:p2: someone is typing in the terminal' } });
    expect(t.herdr.sent).toEqual([]);
    await new Promise((r) => setTimeout(r, 120));
    expect(bodies(t.host).filter((b) => b.t === 'session.state')).toEqual([]);
    // They sent it: the box is empty again, the host hears the session is idle.
    t.herdr.boxes['w1:p2'] = '';
    await t.host.waitFor(() => bodies(t.host).find((b) => b.t === 'session.state'));
    expect(bodies(t.host).find((b) => b.t === 'session.state')).toEqual({ t: 'session.state', state: 'idle' });
    // Someone types right after our paste: no Enter, the turn ends agent_blocked (not retried), our text stays in the box.
    t.herdr.afterPaste = (pane) => (t.herdr.boxes[pane] += ' and theirs');
    expect(await t.host.cmd(turn(4, 'turn_3', 'again'))).toMatchObject({ ok: true, value: { state: 'accepted' } });
    await t.host.waitFor(() => bodies(t.host).find((b) => b.t === 'turn.completed' && b.turnId === 'turn_3'));
    expect(bodies(t.host).find((b) => b.t === 'turn.completed' && b.turnId === 'turn_3')).toMatchObject({ status: 'failed', error: { code: 'agent_blocked', retryable: false, message: expect.stringContaining('press Enter there or clear it') } });
    expect(t.herdr.keys).toEqual([]);
    // The box emptied by hand; Enter taken but the transcript never shows it: one Enter, then delivery_unconfirmed.
    t.herdr.afterPaste = undefined;
    t.herdr.boxes['w1:p2'] = '';
    t.herdr.onEnter = () => undefined;
    expect(await t.host.cmd(turn(5, 'turn_4', 'lost'))).toMatchObject({ ok: true, value: { state: 'accepted' } });
    await t.host.waitFor(() => bodies(t.host).find((b) => b.t === 'turn.completed' && b.turnId === 'turn_4'), 5000);
    expect(bodies(t.host).find((b) => b.t === 'turn.completed' && b.turnId === 'turn_4')).toMatchObject({ status: 'ambiguous', error: { code: 'delivery_unconfirmed' } });
    expect(t.herdr.keys).toEqual([{ pane: 'w1:p2', keys: ['enter'] }]);
    // A slash command typed from here: its record in the transcript is the receipt.
    t.herdr.onEnter = (_pane, text) => {
      const dir = join(st.env.CLAUDE_CONFIG_DIR!, 'projects', st.cwd.replace(/[^A-Za-z0-9-]/g, '-'));
      writeFileSync(join(dir, `${uuid}.jsonl`), `${JSON.stringify({ type: 'user', isSidechain: false, message: { role: 'user', content: `<command-name>${text.split(' ')[0]}</command-name>` }, uuid: 'c-1', timestamp: new Date().toISOString() })}\n${JSON.stringify({ type: 'user', isSidechain: false, message: { role: 'user', content: '<local-command-stdout>Set model to opus</local-command-stdout>' }, uuid: 'c-2', timestamp: new Date().toISOString() })}\n`, { flag: 'a' });
    };
    expect(await t.host.cmd(turn(6, 'turn_5', '/model opus'))).toMatchObject({ ok: true, value: { state: 'accepted' } });
    await t.host.waitFor(() => bodies(t.host).find((b) => b.t === 'turn.completed' && b.turnId === 'turn_5'));
    const slash = t.host.evs(B).map((e) => e.e).filter((e) => e.turnId === 'turn_5').map((e) => e.body);
    expect(slash).toEqual([{ t: 'input.consumed', inputIds: ['in_6'], turnId: 'turn_5' }, { t: 'text.snapshot', text: 'Set model to opus', final: true }, { t: 'turn.completed', turnId: 'turn_5', status: 'completed' }]);
    // A dialog in the tab refuses it too.
    t.herdr.dialogs.add('w1:p2');
    expect(await t.host.cmd(turn(7, 'turn_6', 'x'))).toMatchObject({ ok: false, error: { code: 'agent_blocked', message: expect.stringContaining('asking a question') } });
    expect(t.herdr.lines).toHaveLength(1);
  });

  it('the launched process is not offered as a hand-started agent while it holds the launched conversation (by its pid with its argv id --session-id or registry id, at a startup screen); after /clear or /resume it is listed bound to its new conversation (decision 68); a resume typed by hand elsewhere is the person', () => {
    const files: BindFiles = { find: () => '/t/u.jsonl', exists: () => true, candidates: () => [] };
    const launched = [{ id: 'claude-code:u-1', pid: 7 }];
    const hidden = { owner: 'pid:7:100', listed: false, reason: 'agents-io started it in a pane' };
    const proc: BindProc = { owner: 'pid:7:100', kind: 'claude-code', startSec: 100, cwd: '/w', explicitId: 'u-1', argvId: 'u-1' };
    expect(new Binder().round([proc], files, [], launched).get('pid:7:100')).toEqual(hidden);
    // A startup screen: no registry file yet, only the argv names the id.
    const starting: BindProc = { owner: 'pid:7:100', kind: 'claude-code', startSec: 100, argvId: 'u-1', note: 'no registry file' };
    expect(new Binder().round([starting], files, [], launched).get('pid:7:100')).toEqual(hidden);
    // After /clear or /resume: the registry names a new conversation: listed as any terminal is, bound to it (its binding ended; the observer follows it).
    const cleared: BindProc = { ...proc, explicitId: 'u-2' };
    expect(new Binder().round([cleared], files, [], launched).get('pid:7:100')).toMatchObject({ listed: true, bound: true, nativeId: 'u-2' });
    // The same with the launch's start time: its explicit id decides, not the process.
    const byStart = [{ id: 'claude-code:u-1', pid: 7, startSec: 100 }];
    expect(new Binder().round([cleared], files, [], byStart).get('pid:7:100')).toMatchObject({ listed: true, bound: true, nativeId: 'u-2' });
    expect(new Binder().round([proc], files, [], byStart).get('pid:7:100')).toEqual(hidden);
    const { argvId: _argv, ...bare } = starting;
    expect(new Binder().round([bare], files, [], byStart).get('pid:7:100')).toEqual(hidden);
    // The launched id stays excluded: never a candidate for another process.
    const other: BindProc = { owner: 'pid:8:200', kind: 'claude-code', startSec: 200, cwd: '/w', explicitId: 'u-1' };
    expect(new Binder().round([cleared, other], files, [], byStart).get('pid:8:200')).toMatchObject({ listed: false, reason: 'agents-io drives this session' });
    // Without it, the same process would be listed bound (a person's own).
    expect(new Binder().round([proc], files).get('pid:7:100')).toMatchObject({ listed: true, bound: true });
    // `claude --resume u-1` typed by hand in another terminal (another pid) once the pane's agent exited: the person's.
    const byHand: BindProc = { owner: 'pid:9:300', kind: 'claude-code', startSec: 300, cwd: '/w', explicitId: 'u-1', argvId: 'u-1' };
    expect(new Binder().round([byHand], files, [], launched).get('pid:9:300')).toMatchObject({ listed: true, bound: true, nativeId: 'u-1' });
    // The same pid running something else (the pid reused): not hidden.
    const reused: BindProc = { owner: 'pid:7:900', kind: 'claude-code', startSec: 900, cwd: '/w', explicitId: 'u-9' };
    expect(new Binder().round([reused], files, [], launched).get('pid:7:900')).toMatchObject({ listed: true });
  });

  it('a reopen naming the live pane binding esid is rebound (a host restart): no second tab, no second launch, still followed', async () => {
    const t = await start();
    const opened = (await t.host.cmd(paneOpen(1, 1))) as { value: { esid: string } };
    await t.host.cmd(turn(2, 'turn_1', 'hi'));
    await t.host.waitFor(() => bodies(t.host).find((b) => b.t === 'turn.completed'));
    const esid = opened.value.esid;
    expect(await t.host.cmd(paneOpen(3, 2, { esid }))).toMatchObject({ ok: true, value: { esid, mode: 'rebound' } });
    expect(t.herdr.tabs).toHaveLength(1);
    expect(t.herdr.lines).toHaveLength(1);
    // Still followed: input from the rebound binding is typed into the same pane.
    expect(await t.host.cmd({ ...turn(4, 'turn_2', 'more'), gen: 2 })).toMatchObject({ ok: true, value: { state: 'accepted' } });
    await t.host.waitFor(() => t.herdr.sent.length === 1 && t.herdr.sent[0]);
    expect(t.herdr.sent[0]).toEqual({ pane: 'w1:p2', text: '\x1b[200~more\x1b[201~' });
  });

  it('a first message with no text starts nothing and says so; the next text message launches it, and its turn is the host turn', async () => {
    const t = await start();
    await t.host.cmd(paneOpen(1, 1));
    const image = { ...turn(2, 'turn_0', 'x'), inputs: [{ ...input('in_2', 'x'), content: [{ type: 'image', ref: 'blob:b1', mime: 'image/png' }] }] };
    expect(await t.host.cmd(image)).toMatchObject({ ok: false, error: { code: 'input_unavailable', message: expect.stringContaining('text only (this one has an image)') } });
    const mixed = { ...turn(3, 'turn_00', 'x'), inputs: [{ ...input('in_3', 'x'), content: [{ type: 'text', text: 'look' }, { type: 'image', ref: 'blob:b1', mime: 'image/png' }] }] };
    expect(await t.host.cmd(mixed)).toMatchObject({ ok: false, error: { code: 'input_unavailable' } });
    expect(t.herdr.lines).toEqual([]);
    expect(await t.host.cmd(turn(4, 'turn_1', 'hi'))).toMatchObject({ ok: true, value: { state: 'accepted' } });
    await t.host.waitFor(() => bodies(t.host).find((b) => b.t === 'turn.completed'));
    expect(bodies(t.host)).toContainEqual(expect.objectContaining({ t: 'turn.completed', turnId: 'turn_1', status: 'completed' }));
    expect(t.herdr.lines).toHaveLength(1);
  });

  it('after an executor restart it follows the same terminal UI again (step 1c): no second tab create, no second launch line; what the pane did meanwhile is sent once, nothing twice; typed input goes on #PL-9', async () => {
    // The pane's pid runs Claude Code (ps), with the start time the launch journals.
    const t = await start({ proc: () => ({ startSec: 100, command: '/usr/local/bin/claude --session-id x' }) });
    await t.host.cmd(paneOpen(1, 1));
    await t.host.cmd(turn(2, 'turn_1', 'hi'));
    await t.host.waitFor(() => bodies(t.host).find((b) => b.t === 'turn.completed'));
    const st = t.herdr.starts[0]!;
    const uuid = flag(st.argv, '--session-id')!;
    // The launch is journaled with the shell's pid and its start time.
    const rec = t.exec.runtimes.get(HOST_ID)!.journal.panes.get(B)!;
    expect(rec).toMatchObject({ step: 'launch', uuid, pid: process.pid, start: expect.any(Number) });
    const old = t.host.links.length;
    const again = await restartExec(t);
    // While it was down, the person typed a turn in the pane.
    writeTurn(st.env.CLAUDE_CONFIG_DIR!, st.cwd, uuid, 'typed by hand', 'echo: typed by hand', { n: 2 });
    const fresh = () => t.host.links.slice(old).flatMap((l) => l.frames).filter((f) => f.t === 'ev' && f.bid === B).map((f: ExecEv) => f.e.body);
    await t.host.waitFor(() => fresh().find((b) => b.t === 'turn.completed'));
    // Only what came after the cursor: the hand-typed turn, once; nothing of turn_1 again.
    const after = fresh();
    expect(after.filter((b) => b.t === 'turn.started')).toEqual([expect.objectContaining({ t: 'turn.started', turnId: 'o:p-' + uuid.slice(0, 8) + '-2' })]);
    expect(after.filter((b) => 'turnId' in b && b.turnId === 'turn_1')).toEqual([]);
    expect(after.filter((b) => b.t === 'text.snapshot' && b.final)).toEqual([expect.objectContaining({ text: 'echo: typed by hand' })]);
    expect(after.filter((b) => b.t === 'turn.completed')).toHaveLength(1);
    expect(after.find((b) => b.t === 'session.bound')).toMatchObject({ nativeId: uuid, observe: { origin: 'pane', input: 'pane', pane: { id: 'w1:p2' } } });
    // The host's reopen of the binding: rebound, no tab.
    expect(await t.host.cmd(paneOpen(3, 2, { resume: uuid }))).toMatchObject({ ok: true, value: { mode: 'rebound', nativeId: uuid, paneStart: { state: 'started' } } });
    // Typed input goes on into the same pane.
    t.herdr.onEnter = (_pane, text) => writeTurn(st.env.CLAUDE_CONFIG_DIR!, st.cwd, uuid, text, `echo: ${text}`, { n: 3 });
    expect(await t.host.cmd({ ...turn(4, 'turn_2', 'more'), gen: 2 })).toMatchObject({ ok: true, value: { state: 'accepted' } });
    await t.host.waitFor(() => fresh().find((b) => b.t === 'turn.completed' && b.turnId === 'turn_2'));
    expect(t.herdr.sent).toEqual([{ pane: 'w1:p2', text: '\x1b[200~more\x1b[201~' }]);
    expect(t.herdr.tabs).toHaveLength(1);
    expect(t.herdr.lines).toHaveLength(1);
    expect(again.runtimes.get(HOST_ID)!.journal.panes.get(B)).toMatchObject({ step: 'launch', uuid });
  }, 20_000);

  it('a pane session it follows is no harness process of its own: limits.maxConcurrentHarnesses counts only what it runs (seen live: test tabs still running filled the limit at start) #PL-9', async () => {
    const t = await start({ config: { limits: { maxConcurrentHarnesses: 1 } } });
    await t.host.cmd({ ...paneOpen(1, 1), cwd: t.app });
    await t.host.cmd(turn(2, 'turn_1', 'hi'));
    await t.host.waitFor(() => bodies(t.host).find((b) => b.t === 'turn.completed'));
    const headless = (b: string, n: number) => ({ cid: execCid.open(b, 1, 1), n, op: 'open' as const, bid: b, gen: 1, he: 1, harness: 'fake', run });
    const h1 = await t.host.cmd(headless(bid('q'), 3));
    expect(h1, JSON.stringify(h1)).toMatchObject({ ok: true });
    expect(await t.host.cmd(headless(bid('r'), 4))).toMatchObject({ ok: false, error: { code: 'limit_reached' } });
  }, 20_000);

  it('without process.execve the executor does not list pane and a pane open is pane_unsupported; headless sessions run as before', async () => {
    const t = await start({ execve: false });
    const hello = t.host.link.frames.find((f) => f.t === 'hello');
    expect(hello.exec.features).toEqual(['query', 'models', 'respond', 'respond.driven', 'steer.driven', 'past', 'origin', 'past.info', 'item.diff', 'item.diff.outside', 'item.full', 'workspace', 'acp.history', 'session.activity', 'workspace.checkpoint', 'agent.rpc', 'update', 'update.prestage', 'observe.reliable', 'run.aliases', 'run.settings', 'providers', 'providers.candidates', 'harness.manage', 'run.provider', 'skills', 'run.apply', 'resume.carry']);
    expect(await t.host.cmd(paneOpen(1, 1))).toMatchObject({ ok: false, error: { code: 'pane_unsupported', detail: { reason: 'executor_too_old' } } });
    expect(t.logs.join('\n')).toContain('panes are off');
    expect(t.herdr.tabs).toEqual([]);
  });

  it('refuses before any tab: herdr not running, not installed, an unknown server, herdr off; a kind that cannot run in a pane', async () => {
    const down = await start({ herdr: { running: false } });
    expect(await down.host.cmd(paneOpen(1, 1))).toMatchObject({ ok: false, error: { code: 'herdr_unavailable', retryable: false, detail: { reason: 'not_running' } } });
    expect(down.herdr.tabs).toEqual([]);
    const missing = await start({ herdr: { installed: false } });
    expect(await missing.host.cmd(paneOpen(1, 1))).toMatchObject({ ok: false, error: { code: 'herdr_unavailable', detail: { reason: 'not_installed' } } });
    const other = await start();
    expect(await other.host.cmd(paneOpen(1, 1, { pane: { start: 'turn', server: 'nope' } }))).toMatchObject({ ok: false, error: { code: 'herdr_unavailable', detail: { reason: 'server_unknown', server: 'nope' } } });
    expect(await other.host.cmd(paneOpen(2, 2, { harness: 'fake' }))).toMatchObject({ ok: false, error: { code: 'pane_unsupported', detail: { reason: 'kind', kind: 'bridge' } } });
    expect(other.herdr.tabs).toEqual([]);
    const off = await start({ config: { observe: { enabled: false, herdr: 'off' } } });
    expect(await off.host.cmd(paneOpen(1, 1))).toMatchObject({ ok: false, error: { code: 'herdr_unavailable', detail: { reason: 'off' } } });
    expect(off.herdr.tabs).toEqual([]);
  }, 20_000);

  it('a first tab that resumes a conversation (open.resume, another provider\'s session continued here) launches --resume <id> at the first message, and the transcript the other home holds is copied into this home first, never moved #PL-9', async () => {
    const dir = tmp('aio-pane-carry-');
    const other = join(dir, 'other-home');
    const id = 'c0ffee00-aaaa-4bbb-8ccc-0123456789ab';
    const slug = '-srv-work-app';
    mkdirSync(join(other, 'projects', slug, id), { recursive: true });
    writeFileSync(join(other, 'projects', slug, `${id}.jsonl`), `${JSON.stringify({ type: 'user', message: { role: 'user', content: 'earlier' }, uuid: 'u-1', timestamp: new Date().toISOString(), sessionId: id, cwd: '/srv/work/app' })}\n`);
    writeFileSync(join(other, 'projects', slug, id, 'tool-result.txt'), 'kept');
    writeFileSync(join(other, '.credentials.json'), '{"secret":"never copied"}');
    const t = await start({ config: { observe: { enabled: false, claudeConfigDirs: [other] } } });
    expect(await t.host.cmd({ ...paneOpen(1, 1), cwd: t.app, resume: id })).toMatchObject({ ok: true, value: { mode: 'opened', hosting: 'pane', paneStart: { state: 'pending' } } });
    // Copied (transcript and its folder), the original kept, no credential.
    expect(readFileSync(join(t.claudeDir, 'projects', slug, `${id}.jsonl`), 'utf8')).toContain('earlier');
    expect(readFileSync(join(t.claudeDir, 'projects', slug, id, 'tool-result.txt'), 'utf8')).toBe('kept');
    expect(existsSync(join(other, 'projects', slug, `${id}.jsonl`))).toBe(true);
    expect(existsSync(join(t.claudeDir, '.credentials.json'))).toBe(false);
    expect(t.herdr.lines).toEqual([]);
    expect(await t.host.cmd(turn(2, 'turn_1', 'go on'))).toMatchObject({ ok: true, value: { state: 'accepted' } });
    const st = t.herdr.starts[0]!;
    expect(flag(st.argv, '--resume')).toBe(id);
    expect(st.argv).not.toContain('--session-id');
  }, 20_000);

  it('a tab create that times out is pane_start_failed tab and is never asked again: not by a copy of the open, not by a later open of the binding', async () => {
    const t = await start({ herdr: { tabTimeout: true } });
    const first = await t.host.cmd(paneOpen(1, 1));
    expect(first).toMatchObject({ ok: false, error: { code: 'pane_start_failed', detail: { step: 'tab' }, message: expect.stringContaining('a tab may have opened') } });
    expect(t.herdr.tabs).toHaveLength(1);
    expect(await t.host.cmd(paneOpen(1, 1))).toMatchObject({ ok: false, error: { code: 'pane_start_failed', message: expect.stringContaining('asked herdr for a tab before') } });
    expect(await t.host.cmd(paneOpen(2, 2))).toMatchObject({ ok: false, error: { code: 'pane_start_failed', detail: { step: 'tab' } } });
    expect(t.herdr.tabs).toHaveLength(1);
    expect(t.exec.runtimes.get(HOST_ID)!.journal.panes.get(B)).toMatchObject({ step: 'tab' });
  });

  it('a shell that never reaches its prompt is pane_start_failed tab, with the pane; nothing is typed into it', async () => {
    const t = await start({ herdr: { busy: Infinity } });
    expect(await t.host.cmd(paneOpen(1, 1))).toMatchObject({ ok: false, error: { code: 'pane_start_failed', detail: { step: 'tab', pane: 'w1:p2' }, message: expect.stringContaining('never reached its prompt') } });
    expect(t.herdr.lines).toEqual([]);
    const later = await start({ herdr: { busy: 3 } });
    expect(await later.host.cmd(paneOpen(1, 1))).toMatchObject({ ok: true, value: { paneStart: { state: 'pending' } } });
  });

  it('a launcher report from the right pane by another pid is refused; the failed launch ends the session: the binding closes (did not start), a later input says to create a new session, a reopen opens no second tab', async () => {
    const other = process.pid + 100_000;
    const t = await start({ herdr: { shellPid: other } });
    await t.host.cmd(paneOpen(1, 1));
    expect(await t.host.cmd(turn(2, 'turn_1', 'hi'))).toMatchObject({ ok: false, error: { code: 'pane_start_failed', detail: { step: 'launch', pane: 'w1:p2' }, message: expect.stringContaining(`not the shell ${other} of w1:p2`) } });
    expect(t.herdr.starts).toEqual([]);
    const closed = await t.host.waitFor(() => t.host.evs(B).find((e) => e.closed));
    expect(closed.e.body).toMatchObject({ t: 'notice', message: 'the agent in herdr w1:p2 did not start' });
    expect(await t.host.cmd(turn(3, 'turn_2', 'again'))).toMatchObject({ ok: false, error: { code: 'input_unavailable', message: expect.stringContaining('create a new one') } });
    expect(await t.host.cmd(paneOpen(4, 2))).toMatchObject({ ok: false, error: { code: 'pane_start_failed', detail: { step: 'tab' }, message: expect.stringContaining('did not start') } });
    expect(t.herdr.tabs).toHaveLength(1);
    expect(t.herdr.lines).toHaveLength(1);
  });

  it('a launcher report from another pane is refused: pane_start_failed launch, the tab says why', async () => {
    const t = await start({ herdr: { launchAs: 'w9:p9' } });
    await t.host.cmd(paneOpen(1, 1));
    expect(await t.host.cmd(turn(2, 'turn_1', 'hi'))).toMatchObject({ ok: false, error: { code: 'pane_start_failed', detail: { step: 'launch', pane: 'w1:p2' }, message: expect.stringContaining('not w1:p2') } });
    expect(t.herdr.starts).toEqual([]);
    expect(t.herdr.launcherOut.join('')).toContain('Press Enter');
  });

  it('a startup screen (herdr blocked, no registry file) waits: session.bound starting and the choiceless request; once answered, ready on the same uuid with no second launch', async () => {
    let answer: (() => void) | undefined;
    const t = await start({
      herdr: { blocked: new Set(['w1:p2']) },
      stub: (s, st) => {
        answer = () => {
          st.blocked.clear();
          defaultStub(s, st);
        };
      },
    });
    await t.host.cmd(paneOpen(1, 1));
    expect(await t.host.cmd(turn(2, 'turn_1', 'hi'))).toMatchObject({ ok: true, value: { state: 'accepted' } });
    await t.host.waitFor(() => bodies(t.host).find((b) => b.t === 'request.opened'));
    const evs = bodies(t.host);
    expect(evs[0]).toMatchObject({ t: 'session.bound', observe: { origin: 'pane', starting: true, note: 'answer the screen in herdr w1:p2 first' } });
    expect(evs[1]).toMatchObject({ t: 'request.opened', kind: 'question', allowedDecisions: [], questions: [{ id: 'blocked', text: expect.stringContaining('herdr w1:p2') }] });
    expect(await t.host.cmd(turn(3, 'turn_2', 'more'))).toMatchObject({ ok: false, error: { code: 'busy' } });
    answer!();
    await t.host.waitFor(() => bodies(t.host).find((b) => b.t === 'turn.completed'));
    const after = bodies(t.host);
    expect(after).toContainEqual(expect.objectContaining({ t: 'request.resolved' }));
    const bounds = after.filter((b) => b.t === 'session.bound') as { nativeId: string; observe: Record<string, unknown> }[];
    expect(bounds).toHaveLength(2);
    expect(bounds[1]!.nativeId).toBe(bounds[0]!.nativeId);
    expect(bounds[1]!.observe).not.toHaveProperty('starting');
    expect(t.herdr.lines).toHaveLength(1);
  });

  it('the process gone before it was ready: the host turn fails pane_start_failed, the binding closes with the pane named', async () => {
    let gone = false;
    const t = await start({ stub: () => (gone = true), alive: () => !gone });
    await t.host.cmd(paneOpen(1, 1));
    await t.host.cmd(turn(2, 'turn_1', 'hi'));
    const done = await t.host.waitFor(() => t.host.evs(B).find((e) => e.closed));
    expect(done.e.body).toMatchObject({ t: 'notice', message: 'the agent in herdr w1:p2 exited' });
    expect(bodies(t.host)).toContainEqual(expect.objectContaining({ t: 'turn.completed', turnId: 'turn_1', status: 'failed', error: expect.objectContaining({ code: 'pane_start_failed' }) }));
    // Not started again here: the next input is read only, with no second tab.
    expect(await t.host.cmd(turn(3, 'turn_2', 'again'))).toMatchObject({ ok: false, error: { code: 'input_unavailable' } });
    expect(t.herdr.tabs).toHaveLength(1);
  });

  it('start: now launches at the open with no prompt and answers once it is up; a process alive at the start timeout without its registry file answers waiting', async () => {
    const t = await start({ stub: (st, h) => writeRegistry(st.env.CLAUDE_CONFIG_DIR!, h.shellPid, flag(st.argv, '--session-id')!, st.cwd) });
    const up = await t.host.cmd(paneOpen(1, 1, { pane: { start: 'now' } }));
    const uuid = flag(t.herdr.starts[0]!.argv, '--session-id');
    expect(up).toMatchObject({ ok: true, value: { hosting: 'pane', nativeId: uuid, paneStart: { state: 'started' } } });
    expect(t.herdr.starts[0]!.argv).not.toContain('--');
    const slow = await start({ stub: () => undefined, startTimeoutMs: 1000 });
    expect(await slow.host.cmd(paneOpen(1, 1, { pane: { start: 'now' } }))).toMatchObject({ ok: true, value: { paneStart: { state: 'waiting' } } });
    expect(bodies(slow.host)).toContainEqual(expect.objectContaining({ t: 'request.opened', title: expect.stringContaining('startup screen') }));
  });

  it('place.check with pane asks herdr: ready on a server, or herdr_unavailable / pane_unsupported with the reason; nothing opened', async () => {
    const t = await start();
    const ask = async (args: Record<string, unknown>) => {
      const qid = `q_${Math.random().toString(36).slice(2, 8)}`;
      t.host.send({ t: 'q', qid, op: 'place.check', args });
      return t.host.waitFor(() => t.host.link.frames.find((f) => f.t === 'qr' && f.qid === qid));
    };
    expect(await ask({ cwd: t.app, target: 'claude', pane: true })).toMatchObject({ ok: true, value: { target: 'claude', kind: 'claude-code', pane: { state: 'ready', server: 'default' } } });
    // Opening can initialize an empty server. The query itself changes nothing.
    t.herdr.workspaces = [];
    expect(await ask({ cwd: t.app, target: 'claude', pane: true })).toMatchObject({ ok: true, value: { pane: { server: 'default' } } });
    expect(t.herdr.workspaces).toEqual([]);
    t.herdr.workspaces = undefined;
    expect(await ask({ target: 'fake', pane: true })).toMatchObject({ ok: false, error: { code: 'pane_unsupported', detail: { reason: 'kind', kind: 'bridge' } } });
    expect(await ask({ target: 'claude', pane: true, server: 'nope' })).toMatchObject({ ok: false, error: { code: 'herdr_unavailable', detail: { reason: 'server_unknown' } } });
    t.herdr.running = false;
    // The directory passed before the pane did: said with the refusal, home shortened, for a create that runs headless.
    expect(await ask({ cwd: t.app, target: 'claude', pane: true })).toMatchObject({ ok: false, error: { code: 'herdr_unavailable', detail: { reason: 'not_running', cwd: realpathSync(t.app) } } });
    expect(await ask({ cwd: '/etc', target: 'claude', pane: true })).toMatchObject({ ok: false, error: { code: 'cwd_refused' } });
    expect(t.herdr.tabs).toEqual([]);
  });
});

describe('panes, step 1b: what hello says, the default, pane-only instances, moves #PL-9', () => {
  it('hello says whether this machine opens herdr tabs: herdr state and servers, pane.default and the kinds; herdr down or off is said as such', async () => {
    const t = await start();
    expect((await t.host.hello()).pane).toEqual({ state: 'ready', servers: ['default'], default: 'headless', kinds: ['claude-code', 'codex', 'acp'] });
    const set = await start({ paneDefault: 'pane', herdr: { running: false } });
    expect((await set.host.hello()).pane).toEqual({ state: 'not_running', default: 'pane', kinds: ['claude-code', 'codex', 'acp'] });
    const off = await start({ config: { observe: { enabled: false, herdr: 'off' } } });
    expect((await off.host.hello()).pane).toMatchObject({ state: 'off' });
    const missing = await start({ herdr: { installed: false } });
    expect((await missing.host.hello()).pane).toMatchObject({ state: 'not_installed' });
    const noWs = await start({ paneDefault: 'pane', herdr: { workspaces: [] } });
    expect((await noWs.host.hello()).pane).toEqual({ state: 'no_workspace', servers: ['default'], default: 'pane', kinds: ['claude-code', 'codex', 'acp'] });
    const open = { ...paneOpen(1, 1), cwd: noWs.app };
    expect(await noWs.host.cmd(open)).toMatchObject({ ok: true, value: { hosting: 'pane' } });
    expect(await noWs.host.cmd(open)).toMatchObject({ ok: true });
    expect(noWs.herdr.tabs).toHaveLength(1);
    expect(noWs.herdr.verbs).not.toContain('tab create');
  }, 30_000);

  it('aio exec pane default writes pane.default into this machine\'s config (every other key kept) and says it; hello reads it again at the next connection; a bad value is a usage error', async () => {
    const t = await start();
    const { main } = await import('../src/main.js');
    const { readConfigFile, readPaneDefault } = await import('../src/config.js');
    const before = readConfigFile(t.configPath);
    expect(await main(['pane', 'default', '--config', t.configPath])).toBe(0);
    expect(await main(['pane', 'default', 'pane', '--config', t.configPath])).toBe(0);
    const after = readConfigFile(t.configPath);
    expect(after.pane).toEqual({ ...before.pane, default: 'pane' });
    expect(after.harnesses).toEqual(before.harnesses);
    expect(statSync(t.configPath).mode & 0o777).toBe(0o600);
    expect(readPaneDefault(t.configPath)).toBe('pane');
    // The running executor says it at its next hello, without a restart.
    const { paneInfo } = await import('../src/query.js');
    const { PaneHerdr } = await import('../src/pane/herdr.js');
    expect(await paneInfo({ herdr: 'auto', kinds: ['claude-code'], startTimeoutMs: 1000, default: 'headless', closeExitedMs: 10_000, closeWaitMs: 60_000 }, new PaneHerdr({ exec: t.herdrExec }), t.configPath)).toMatchObject({ default: 'pane' });
    expect(await main(['pane', 'default', 'maybe', '--config', t.configPath])).toBe(2);
    expect(await main(['pane', 'other', '--config', t.configPath])).toBe(2);
  }, 15_000);

  it('a pane-only instance (the local executor writes its instances so) is listed with mode pane, answers place.check only with pane, refuses an open without pane, and opens one with pane', async () => {
    const t = await start({ paneOnly: true });
    expect((await t.host.hello()).inventory.find((i) => i.name === 'claude')).toMatchObject({ mode: 'pane', kind: 'claude-code' });
    const ask = async (args: Record<string, unknown>) => {
      const qid = `q_${Math.random().toString(36).slice(2, 8)}`;
      t.host.send({ t: 'q', qid, op: 'place.check', args });
      return t.host.waitFor(() => t.host.link.frames.find((f) => f.t === 'qr' && f.qid === qid));
    };
    expect(await ask({ cwd: t.app, target: 'claude', kind: 'claude-code' })).toMatchObject({ ok: false, error: { code: 'harness_unknown' } });
    expect(await ask({ cwd: t.app, target: 'claude', kind: 'claude-code', pane: true })).toMatchObject({ ok: true, value: { target: 'claude', pane: { state: 'ready' } } });
    const { pane: _pane, ...headless } = paneOpen(1, 1);
    expect(await t.host.cmd({ ...headless, cwd: t.app })).toMatchObject({ ok: false, error: { code: 'pane_unsupported', detail: { reason: 'pane_only' } } });
    expect(t.herdr.tabs).toEqual([]);
    const B2 = bid('q');
    expect(await t.host.cmd({ ...paneOpen(2, 1), bid: B2, cid: execCid.open(B2, 1, 1), cwd: t.app })).toMatchObject({ ok: true, value: { hosting: 'pane', pane: { id: 'w1:p2' } } });
    expect(t.herdr.tabs).toHaveLength(1);
  }, 15_000);

  it('a pane moved to another workspace (a new pane id, the same terminal) is followed by its terminal id: session.bound again with the new pane; herdr is never asked to move anything', async () => {
    const t = await start();
    await t.host.cmd({ ...paneOpen(1, 1), cwd: t.app });
    await t.host.cmd(turn(2, 'turn_1', 'hi'));
    await t.host.waitFor(() => bodies(t.host).find((b) => b.t === 'turn.completed'));
    const terminal = Object.keys(t.herdr.terminals)[0]!;
    t.herdr.terminals[terminal] = 'w2:p9';
    const moved = await t.host.waitFor(() => bodies(t.host).find((b) => b.t === 'session.bound' && (b as { observe?: { pane?: { id: string } } }).observe?.pane?.id === 'w2:p9'));
    expect(moved).toMatchObject({ observe: { origin: 'pane', where: 'herdr w2:p9', pane: { mux: 'herdr', server: 'default', id: 'w2:p9' }, note: 'messages are typed into herdr w2:p9' } });
    // Typed input goes to the pane where it is now.
    expect(await t.host.cmd(turn(3, 'turn_2', 'more'))).toMatchObject({ ok: true, value: { state: 'accepted' } });
    await t.host.waitFor(() => t.herdr.sent[0]);
    expect(t.herdr.sent).toEqual([{ pane: 'w2:p9', text: '\x1b[200~more\x1b[201~' }]);
    // Once: the same id again declares nothing new.
    await new Promise((r) => setTimeout(r, 200));
    expect(bodies(t.host).filter((b) => b.t === 'session.bound' && (b as { observe?: { pane?: { id: string } } }).observe?.pane?.id === 'w2:p9')).toHaveLength(1);
    expect(t.herdr.tabs).toHaveLength(1);
    expect(new Set(t.herdr.verbs)).toEqual(new Set(['session list', 'workspace list', 'tab create', 'pane process-info', 'pane run', 'agent list', 'pane list', 'pane read', 'pane send-text', 'pane send-keys']));
  }, 15_000);
});

describe('cards and stop in a pane-hosted session, step 3 (session-placement §5.6; observe-only §6, §5.7) #PL-9 #OV-5', () => {
  it('declares answers screen and interrupt keys once up; a permission menu of its turn is a card on the host turn, allow_once is pressed; Stop presses Escape for that turn; the turn goes on to its end', async () => {
    // Claude Code takes the initial prompt and stops on a menu: its user line, no end yet.
    let transcript = '';
    const t = await start({
      stub: (st, h) => {
        const id = flag(st.argv, '--session-id')!;
        writeRegistry(st.env.CLAUDE_CONFIG_DIR!, h.shellPid, id, st.cwd);
        const dir = join(st.env.CLAUDE_CONFIG_DIR!, 'projects', st.cwd.replace(/[^A-Za-z0-9-]/g, '-'));
        mkdirSync(dir, { recursive: true });
        transcript = join(dir, `${id}.jsonl`);
        appendFileSync(transcript, JSON.stringify({ type: 'user', message: { role: 'user', content: 'tidy up' }, uuid: 'u-1', promptId: `p-${id.slice(0, 8)}-1`, timestamp: new Date().toISOString(), sessionId: id, cwd: st.cwd, isSidechain: false, entrypoint: 'cli' }) + '\n');
      },
    });
    const sc: { menu?: MenuName; cursor: number; working: boolean } = { cursor: 1, working: false };
    t.herdr.screen = (p) => (p !== 'w1:p2' ? undefined : sc.menu ? menuScreen(sc.menu, sc.cursor) : sc.working ? workingScreen() : undefined);
    t.herdr.onKey = (_p, k) => {
      if (sc.menu && k === 'down') sc.cursor = Math.min(MENU_OPTIONS[sc.menu].length, sc.cursor + 1);
      else if (sc.menu && k === 'enter') (sc.menu = undefined), (sc.working = true), t.herdr.blocked.delete('w1:p2');
      else if (k === 'escape') (sc.menu = undefined), (sc.working = false), t.herdr.blocked.delete('w1:p2');
    };
    await t.host.cmd({ ...paneOpen(1, 1), cwd: t.app });
    expect(await t.host.cmd(turn(2, 'turn_1', 'tidy up'))).toMatchObject({ ok: true, value: { state: 'accepted' } });
    await t.host.waitFor(() => bodies(t.host).find((b) => b.t === 'turn.started' && b.turnId === 'turn_1'));
    const bound = await t.host.waitFor(() => bodies(t.host).find((b) => b.t === 'session.bound' && (b as { observe?: { input?: string } }).observe?.input === 'pane'));
    expect(bound).toMatchObject({ observe: { input: 'pane', answers: 'screen', interrupt: 'keys', origin: 'pane' } });

    sc.menu = 'bash';
    t.herdr.blocked.add('w1:p2');
    const card = await t.host.waitFor(() => t.host.evs(B).find((e) => e.e.body.t === 'request.opened' && (e.e.body as { requestId: string }).requestId.startsWith('m:')));
    expect(card.e.turnId).toBe('turn_1');
    expect(card.e.body).toMatchObject({ kind: 'tool_approval', allowedDecisions: ['allow_once', 'deny'], allowAlways: false });
    const requestId = (card.e.body as { requestId: string }).requestId;
    expect(await t.host.cmd({ cid: execCid.respond(requestId), n: 3, op: 'respond', bid: B, gen: 1, he: 1, requestId, decision: { kind: 'allow_once' } })).toMatchObject({ ok: true, value: { state: 'applied' } });
    expect(t.herdr.keys).toEqual([{ pane: 'w1:p2', keys: ['enter'] }]);

    // Stop: the open turn is the host's turn_1; Escape once, journaled first.
    expect(await t.host.cmd({ cid: execCid.interrupt('turn_1'), n: 4, op: 'interrupt', bid: B, gen: 1, he: 1, turnId: 'turn_1' })).toMatchObject({ ok: true, value: { state: 'interrupting' } });
    expect(t.herdr.keys.slice(1)).toEqual([{ pane: 'w1:p2', keys: ['escape'] }]);
    expect(t.exec.runtimes.get(HOST_ID)!.journal.bindings.get(B)!.keyed).toEqual(new Set([execCid.respond(requestId), execCid.interrupt('turn_1')]));
    // Its end, as Claude Code writes it.
    const ts = new Date().toISOString();
    appendFileSync(transcript, [{ type: 'assistant', message: { id: 'msg_1', role: 'assistant', model: 'claude-test', content: [{ type: 'text', text: 'Tidied.' }], stop_reason: 'end_turn', usage: { input_tokens: 3, output_tokens: 2 } }, uuid: 'a-1', timestamp: ts, isSidechain: false }, { type: 'system', subtype: 'turn_duration', durationMs: 5, uuid: 's-1', timestamp: ts, isSidechain: false }].map((l) => JSON.stringify(l)).join('\n') + '\n');
    await t.host.waitFor(() => bodies(t.host).find((b) => b.t === 'turn.completed' && b.turnId === 'turn_1'));
    expect(t.herdr.keys).toHaveLength(2);
  }, 15_000);
});

describe('exit and restarts of a pane-hosted session, step 1c (session-placement §5.6) #PL-9', () => {
  /** A pane session up on its first turn; `exit()` ends its process (herdr's tab ends with it); `next()` stands for the new process the next start runs on the same pid. */
  async function up(o: StartOptions = {}) {
    const p = { gone: false, start: 100 };
    const asked: string[] = [];
    const t = await start({
      alive: (pid) => (pid === process.pid ? !p.gone : (o.alive?.(pid) ?? false)),
      proc: o.proc ?? (() => ({ startSec: p.start, command: '/usr/local/bin/claude --session-id x' })),
      held: async (id) => (asked.push(id), o.held ? await o.held(id) : []),
      ...(o.herdr ? { herdr: o.herdr } : {}),
      ...(o.config ? { config: o.config } : {}),
      ...(o.receiptMs !== undefined ? { receiptMs: o.receiptMs } : {}),
      ...(o.hostFeatures ? { hostFeatures: o.hostFeatures } : {}),
      ...(o.kill ? { kill: o.kill } : {}),
    });
    await t.host.cmd({ ...paneOpen(1, 1), cwd: t.app });
    await t.host.cmd(turn(2, 'turn_1', 'hi'));
    await t.host.waitFor(() => bodies(t.host).find((b) => b.t === 'turn.completed'));
    const st = t.herdr.starts[0]!;
    const uuid = flag(st.argv, '--session-id')!;
    const exit = async () => {
      p.gone = true;
      const closed = await t.host.waitFor(() => t.host.evs(B).find((e) => e.closed));
      // The next start runs on the same pid in this in-process herdr: a new process to the executor by its start time.
      p.start = 200;
      p.gone = false;
      return closed;
    };
    return { ...t, p, asked, st, uuid, exit };
  }

  it.each([false, true])('ends the mapped Claude turn once on idle after a synthetic 400 without a result (pending question: %s)', async pending => {
    const pane = await up();
    const path = join(pane.claudeDir, 'projects', pane.st.cwd.replace(/[^A-Za-z0-9-]/g, '-'), `${pane.uuid}.jsonl`);
    const append = (line: object) => appendFileSync(path, JSON.stringify({ sessionId: pane.uuid, timestamp: new Date().toISOString(), ...line }) + '\n');
    const failure = {
      type: 'assistant', uuid: 'bad-request', isApiErrorMessage: true, apiErrorStatus: 400,
      message: { id: 'failed', role: 'assistant', model: '<synthetic>', stop_reason: 'stop_sequence', content: [{ type: 'text', text: 'API Error: 400 sensitive-body' }] },
    };
    pane.herdr.onEnter = (_pane, text) => {
      append({ type: 'user', uuid: 'prompt', promptId: 'second', message: { role: 'user', content: text } });
      append(failure);
    };
    expect(await pane.host.cmd(turn(3, 'turn_2', 'try'))).toMatchObject({ ok: true });
    const events = () => pane.host.evs(B).map(event => event.e).filter(event => event.turnId === 'turn_2');
    const ends = () => events().filter(event => event.body.t === 'turn.completed');
    await pane.host.waitFor(() => events().find(event => event.body.t === 'notice'));
    expect(ends()).toEqual([]);
    if (pending) pane.herdr.screen = () => menuScreen('question');
    writeRegistry(pane.claudeDir, pane.st.pid, pane.uuid, pane.st.cwd, 'idle');
    if (pending) {
      await pane.host.waitFor(() => events().find(event => event.body.t === 'request.opened'));
      expect(ends()).toEqual([]);
      return;
    }
    await pane.host.waitFor(() => ends()[0], 2000);
    append(failure);
    append({ type: 'system', subtype: 'turn_duration', uuid: 'late' });
    writeTurn(pane.claudeDir, pane.st.cwd, pane.uuid, 'next', 'done', { n: 3 });
    await pane.host.waitFor(() => bodies(pane.host).some(body => body.t === 'turn.completed' && body.turnId === `o:p-${pane.uuid.slice(0, 8)}-3`));
    expect(bodies(pane.host).filter(body => body.t === 'turn.completed')).toMatchObject([
      { turnId: 'turn_1', status: 'completed' },
      { turnId: 'turn_2', status: 'failed', error: { code: 'api_error', retryable: false } },
      { status: 'completed' },
    ]);
    expect(ends()).toHaveLength(1);
    expect(JSON.stringify(events())).not.toContain('sensitive-body');
  });

  it('the agent exited: one notice; the reopen opens no tab (pending); the next message starts it again with --resume <its id> in exactly one new tab, after the held check; its turn is the host turn; a copy of that message opens nothing', async () => {
    const t = await up();
    const closed = await t.exit();
    expect(closed.e.body).toMatchObject({ t: 'notice', message: 'the agent in herdr w1:p2 exited' });
    // The lane's reopen after the exit: nothing opened yet.
    expect(await t.host.cmd({ ...paneOpen(3, 2, { resume: t.uuid }), cwd: t.app })).toMatchObject({ ok: true, value: { mode: 'rebuilt', nativeId: t.uuid, hosting: 'pane', paneStart: { state: 'pending' } } });
    expect(t.herdr.tabs).toHaveLength(1);
    // Pending holds no harness slot (a daemon's reopen of every exited pane session never fills the limit).
    expect((t.exec.runtimes.get(HOST_ID) as unknown as { live: Map<string, unknown> }).live.has(B)).toBe(false);
    const asked = t.asked.length;
    const again = { ...turn(4, 'turn_2', 'again'), gen: 2 };
    expect(await t.host.cmd(again)).toMatchObject({ ok: true, value: { state: 'accepted' } });
    // The held check ran again right before the one new tab.
    expect(t.asked.slice(asked)).toEqual([t.uuid]);
    expect(t.herdr.tabs).toHaveLength(2);
    expect(t.herdr.tabs[1]).toMatchObject({ pane: 'w1:p3', label: 'Fix the README' });
    expect(t.herdr.lines.map((l) => l.pane)).toEqual(['w1:p2', 'w1:p3']);
    const st2 = t.herdr.starts[1]!;
    const attachDir = join(t.stateDir, 'session-files', 'attachments', 'b_pppppppppppppppppppppppppp');
    expect(st2.argv).toEqual([t.claude, '--resume', t.uuid, '--model', 'claude-fast-1', '--permission-mode', 'default', '--add-dir', attachDir, '--', 'again']);
    const done = await t.host.waitFor(() => bodies(t.host).find((b) => b.t === 'turn.completed' && b.turnId === 'turn_2'));
    expect(done).toMatchObject({ status: 'completed' });
    const second = t.host.evs(B).map((e) => e.e).filter((e) => e.turnId === 'turn_2').map((e) => e.body);
    expect(second[0]).toMatchObject({ t: 'turn.started', turnId: 'turn_2', initiator: 'host' });
    expect(second).toContainEqual(expect.objectContaining({ t: 'text.snapshot', text: 'echo: again', final: true }));
    // Only the new turn: nothing of the earlier conversation is sent again.
    expect(bodies(t.host).filter((b) => b.t === 'turn.started')).toHaveLength(2);
    const bound = bodies(t.host).filter((b) => b.t === 'session.bound').at(-1);
    expect(bound).toMatchObject({ nativeId: t.uuid, observe: { origin: 'pane', pane: { id: 'w1:p3' } } });
    // Journaled under the message's command, with the new process's start.
    expect(t.exec.runtimes.get(HOST_ID)!.journal.panes.get(B)).toMatchObject({ cid: execCid.startTurn('turn_2'), step: 'launch', resume: true, uuid: t.uuid, pane: 'w1:p3', start: 200 });
    // A copy of the message: its stored answer; no second tab.
    expect(await t.host.cmd(again)).toMatchObject({ ok: true, value: { state: 'accepted' } });
    expect(t.herdr.tabs).toHaveLength(2);
    expect(t.herdr.lines).toHaveLength(2);
  }, 20_000);

  it('a /clear or /resume in its tab (decision 68): once its registry names conversation B the session ends as a followed terminal\'s does: what A held is read, its open turn ends interrupted conversation_cleared, a pending typed input ends cleared, the close names B; nothing of B is read; its tab and process are B\'s now: a later close signals and closes nothing; the next message starts A again with --resume in one new tab #PL-9', async () => {
    const kills: unknown[] = [];
    const t = await up({ receiptMs: 10_000, kill: (pid, sig) => void kills.push([pid, sig]) });
    const rt = t.exec.runtimes.get(HOST_ID)!;
    const transcriptA = join(t.st.env.CLAUDE_CONFIG_DIR!, 'projects', t.st.cwd.replace(/[^A-Za-z0-9-]/g, '-'), `${t.uuid}.jsonl`);
    // A turn typed in its terminal, still running.
    appendFileSync(transcriptA, JSON.stringify({ type: 'user', message: { role: 'user', content: 'by hand' }, uuid: 'u-h', promptId: `p-${t.uuid.slice(0, 8)}-h`, timestamp: new Date().toISOString(), sessionId: t.uuid, cwd: t.st.cwd, isSidechain: false, entrypoint: 'cli' }) + '\n');
    await t.host.waitFor(() => bodies(t.host).filter((b) => b.t === 'turn.started').length === 2);
    const open = bodies(t.host).filter((b) => b.t === 'turn.started').at(-1) as { turnId: string };
    // A message typed from here whose receipt has not come yet.
    t.herdr.onEnter = () => undefined;
    expect(await t.host.cmd(turn(3, 'turn_2', 'more'))).toMatchObject({ ok: true, value: { state: 'accepted' } });
    await t.host.waitFor(() => t.herdr.keys.length === 1);
    // /clear: the registry names B, which starts its own transcript.
    const other = randomUUID();
    writeRegistry(t.st.env.CLAUDE_CONFIG_DIR!, process.pid, other, t.st.cwd);
    writeTurn(t.st.env.CLAUDE_CONFIG_DIR!, t.st.cwd, other, 'on B', 'echo: on B');
    const closed = await t.host.waitFor(() => t.host.evs(B).find((e) => e.closed));
    expect(closed.e.body).toEqual({ t: 'notice', code: 'other', message: `switched to conversation ${other}: this session ended and its history is kept` });
    expect(closed.closed).toEqual({ reason: `switched to conversation ${other}: this session ended and its history is kept` });
    const evs = bodies(t.host);
    expect(evs).toContainEqual(expect.objectContaining({ t: 'turn.completed', turnId: open.turnId, status: 'interrupted', error: expect.objectContaining({ code: 'conversation_cleared' }) }));
    expect(evs).toContainEqual(expect.objectContaining({ t: 'turn.completed', turnId: 'turn_2', status: 'ambiguous', error: expect.objectContaining({ code: 'conversation_cleared' }) }));
    expect(evs.filter((b) => b.t === 'turn.completed' && b.turnId === 'turn_2')).toHaveLength(1);
    expect(evs.filter((b) => b.t === 'notice' && /exited/.test((b as { message: string }).message))).toEqual([]);
    expect(JSON.stringify(evs)).not.toContain('echo: on B');
    // Its tab is B's now: forgotten by this binding, never followed again.
    expect([...rt.journal.tabs.values()]).toEqual([]);
    expect(rt.journal.panes.get(B)).toMatchObject({ left: true });
    // A later archive of this session signals nothing and closes no pane.
    const n = t.host.evs(B).length;
    appendFileSync(transcriptA, JSON.stringify({ type: 'user', message: { role: 'user', content: 'late' }, uuid: 'u-late', promptId: 'p-late', timestamp: new Date().toISOString(), sessionId: t.uuid, cwd: t.st.cwd, isSidechain: false, entrypoint: 'cli' }) + '\n');
    expect(await t.host.cmd({ cid: execCid.paneClose('c1'), n: 4, op: 'paneClose' as const, bid: B, gen: 1, he: 1, why: 'archive' as const, by: 'me' })).toMatchObject({ ok: true, value: { state: 'not_running' } });
    expect(kills).toEqual([]);
    expect(t.herdr.closed).toEqual([]);
    await new Promise((r) => setTimeout(r, 100));
    expect(t.host.evs(B).length).toBe(n);
    // The next message starts A again: --resume in exactly one new tab, after the held check.
    writeRegistry(t.st.env.CLAUDE_CONFIG_DIR!, process.pid, t.uuid, t.st.cwd);
    expect(await t.host.cmd({ ...paneOpen(5, 2, { resume: t.uuid }), cwd: t.app })).toMatchObject({ ok: true, value: { mode: 'rebuilt', nativeId: t.uuid, paneStart: { state: 'pending' } } });
    expect(await t.host.cmd({ ...turn(6, 'turn_3', 'again'), gen: 2 })).toMatchObject({ ok: true, value: { state: 'accepted' } });
    expect(t.herdr.tabs).toHaveLength(2);
    expect(t.herdr.starts[1]!.argv.slice(0, 3)).toEqual([t.claude, '--resume', t.uuid]);
    await t.host.waitFor(() => bodies(t.host).find((b) => b.t === 'turn.completed' && b.turnId === 'turn_3'));
  }, 20_000);

  it('launch material in a pane (PL-12): the first launch carries the file after the session, with LAUNCH_MATERIAL_REV; a deferred reopen asks nothing; the start again asks once and carries it; never in a frame, a herdr line or the journal #PL-12', async () => {
    const marker = `pane-house-rule-${randomUUID()}`;
    const dir = tmp('aio-pane-lm-');
    const md = join(dir, 'launch.md');
    writeFileSync(md, `${marker}\n`);
    const t = await up({ config: { launchMaterial: { file: md } }, hostFeatures: ['respond', 'launch.material'] });
    const outcomes = () => bodies(t.host).filter((b) => b.t === 'launch.material') as Array<{ state: string; rev?: string }>;
    // The open asked once; its first launch (the first turn) carries the text and the rev.
    expect(outcomes()).toEqual([{ t: 'launch.material', state: 'applied', source: 'file', rev: expect.stringMatching(/^sha256:[0-9a-f]{16}$/), bytes: marker.length + 1 }]);
    const rev = outcomes()[0]!.rev!;
    const attachDir = join(t.stateDir, 'session-files', 'attachments', 'b_pppppppppppppppppppppppppp');
    expect(t.st.argv).toEqual([t.claude, '--session-id', t.uuid, '--model', 'claude-fast-1', '--permission-mode', 'default', '--add-dir', attachDir, '--append-system-prompt', `${marker}\n`, '--', 'hi']);
    expect(t.st.env.LAUNCH_MATERIAL_REV).toBe(rev);
    await t.exit();
    // The lane's reopen after the exit is deferred (no tab, nothing launched): nothing asked.
    expect(await t.host.cmd({ ...paneOpen(3, 2, { resume: t.uuid }), cwd: t.app })).toMatchObject({ ok: true, value: { mode: 'rebuilt', paneStart: { state: 'pending' } } });
    await new Promise((r) => setTimeout(r, 100));
    expect(outcomes()).toHaveLength(1);
    // The next message starts it again: one more outcome, and the new process carries the text and the rev.
    expect(await t.host.cmd({ ...turn(4, 'turn_2', 'again'), gen: 2 })).toMatchObject({ ok: true, value: { state: 'accepted' } });
    await t.host.waitFor(() => bodies(t.host).find((b) => b.t === 'turn.completed' && b.turnId === 'turn_2'));
    expect(outcomes()).toHaveLength(2);
    const st2 = t.herdr.starts[1]!;
    expect(st2.argv).toEqual([t.claude, '--resume', t.uuid, '--model', 'claude-fast-1', '--permission-mode', 'default', '--add-dir', attachDir, '--append-system-prompt', `${marker}\n`, '--', 'again']);
    expect(st2.env.LAUNCH_MATERIAL_REV).toBe(rev);
    await t.exec.stop();
    expect(JSON.stringify(t.host.all())).not.toContain(marker);
    expect(JSON.stringify(t.herdr.lines)).not.toContain(marker);
    expect(t.logs.join('\n')).not.toContain(marker);
    const state = (d: string): string => readdirSync(d).map((e) => (statSync(join(d, e)).isDirectory() ? state(join(d, e)) : readFileSync(join(d, e), 'utf8'))).join('');
    expect(state(t.stateDir)).not.toContain(marker);
  }, 20_000);

  it('launch material in a pane, onFail refuse: a start again whose file is gone is refused with launch_material_failed and launches nothing #PL-12', async () => {
    const dir = tmp('aio-pane-lm-');
    const md = join(dir, 'launch.md');
    writeFileSync(md, 'Keep the basic configuration unchanged.\n');
    const t = await up({ config: { launchMaterial: { file: md, onFail: 'refuse' } }, hostFeatures: ['respond', 'launch.material'] });
    expect(t.st.argv).toContain('--append-system-prompt');
    await t.exit();
    rmSync(md);
    expect(await t.host.cmd({ ...paneOpen(3, 2, { resume: t.uuid }), cwd: t.app })).toMatchObject({ ok: true, value: { paneStart: { state: 'pending' } } });
    // Past the 10 s an answer is reused for: the next launch reads the file again.
    const rt = t.exec.runtimes.get(HOST_ID) as unknown as { launchSource: { cache: Map<string, unknown> } };
    rt.launchSource.cache.clear();
    expect(await t.host.cmd({ ...turn(4, 'turn_2', 'again'), gen: 2 })).toMatchObject({ ok: false, error: { code: 'launch_material_failed', detail: { reason: 'file' } } });
    expect(t.herdr.starts).toHaveLength(1);
    expect(t.herdr.tabs).toHaveLength(1);
  }, 20_000);

  it('a start again whose tab create times out is refused; no later message of that open asks for another tab (PL-9: at most one per open); a new open may ask once more', async () => {
    const t = await up();
    await t.exit();
    t.herdr.tabTimeout = true;
    const first = { ...turn(3, 'turn_2', 'again') };
    expect(await t.host.cmd(first)).toMatchObject({ ok: false, error: { code: 'pane_start_failed', detail: { step: 'tab' } } });
    expect(t.herdr.tabs).toHaveLength(2);
    expect(await t.host.cmd(first)).toMatchObject({ ok: false, error: { code: 'pane_start_failed' } });
    expect(t.herdr.tabs).toHaveLength(2);
    t.herdr.tabTimeout = false;
    expect(await t.host.cmd(turn(4, 'turn_3', 'again'))).toMatchObject({ ok: false, error: { code: 'pane_start_failed', message: expect.stringContaining('at most once per open') } });
    expect(t.herdr.tabs).toHaveLength(2);
    // The failed start again holds no harness slot.
    expect((t.exec.runtimes.get(HOST_ID) as unknown as { live: Map<string, unknown> }).live.has(B)).toBe(false);
    // The host opens the session again: one more tab, at its next message.
    expect(await t.host.cmd({ ...paneOpen(5, 2), cwd: t.app })).toMatchObject({ ok: true, value: { paneStart: { state: 'pending' } } });
    expect(await t.host.cmd({ ...turn(6, 'turn_4', 'again'), gen: 2 })).toMatchObject({ ok: true, value: { state: 'accepted' } });
    expect(t.herdr.tabs).toHaveLength(3);
    expect(t.herdr.lines).toHaveLength(2);
  }, 20_000);

  it('a live process another hand started on its id in a herdr pane (herdr restoring it, a person resuming it): followed instead of a new tab, with its notice, declared without origin; typed input goes there #PL-7', async () => {
    const hand = process.pid + 7;
    const t = await up({
      alive: (pid) => pid === hand,
      held: async () => [{ pid: hand, startSec: 300, agentsIo: false, where: 'herdr w2:p7', herdr: { server: 'default', pane: 'w2:p7', terminal: 'term-hand' } }],
    });
    await t.exit();
    writeRegistry(t.claudeDir, hand, t.uuid, t.st.cwd);
    t.herdr.terminals['term-hand'] = 'w2:p7';
    // A person's claude in the foreground of that pane's shell.
    t.herdr.paneProc = { 'w2:p7': { shell: hand - 1, fg: hand } };
    expect(await t.host.cmd({ ...paneOpen(3, 2), cwd: t.app })).toMatchObject({ ok: true, value: { mode: 'rebound', nativeId: t.uuid, pane: { id: 'w2:p7' }, paneStart: { state: 'started' } } });
    const note = await t.host.waitFor(() => bodies(t.host).find((b) => b.t === 'notice' && String((b as { message: string }).message).includes("without agents-io's settings")));
    expect(note).toMatchObject({ message: expect.stringContaining('herdr w2:p7') });
    const bound = await t.host.waitFor(() => bodies(t.host).find((b) => b.t === 'session.bound' && (b as { observe?: { pane?: { id: string } } }).observe?.pane?.id === 'w2:p7'));
    expect(bound).toMatchObject({ nativeId: t.uuid, observe: { where: 'herdr w2:p7' } });
    expect((bound as { observe: Record<string, unknown> }).observe).not.toHaveProperty('origin');
    t.herdr.onEnter = (_pane, text) => writeTurn(t.claudeDir, t.st.cwd, t.uuid, text, `echo: ${text}`, { n: 2 });
    expect(await t.host.cmd({ ...turn(4, 'turn_2', 'here'), gen: 2 })).toMatchObject({ ok: true, value: { state: 'accepted' } });
    await t.host.waitFor(() => bodies(t.host).find((b) => b.t === 'turn.completed' && b.turnId === 'turn_2'));
    expect(t.herdr.sent).toEqual([{ pane: 'w2:p7', text: '\x1b[200~here\x1b[201~' }]);
    expect(t.herdr.tabs).toHaveLength(1);
    expect(t.herdr.lines).toHaveLength(1);
  }, 20_000);

  it('a terminal another hand resumed takes its run changes as one agents-io started: it declares the same paneCaps; the run it was followed with is taken as it is, a model chosen after is typed as /model before the message #PL-4 #PL-7', async () => {
    const hand = process.pid + 7;
    const t = await up({
      alive: (pid) => pid === hand,
      held: async () => [{ pid: hand, startSec: 300, agentsIo: false, where: 'herdr w2:p7', herdr: { server: 'default', pane: 'w2:p7', terminal: 'term-hand' } }],
    });
    await t.exit();
    writeRegistry(t.claudeDir, hand, t.uuid, t.st.cwd);
    t.herdr.terminals['term-hand'] = 'w2:p7';
    t.herdr.paneProc = { 'w2:p7': { shell: hand - 1, fg: hand } };
    expect(await t.host.cmd({ ...paneOpen(3, 2), cwd: t.app })).toMatchObject({ ok: true, value: { mode: 'rebound', pane: { id: 'w2:p7' } } });
    const bound = await t.host.waitFor(() => bodies(t.host).find((b) => b.t === 'session.bound' && (b as { observe?: { input?: string; pane?: { id: string } } }).observe?.pane?.id === 'w2:p7' && (b as { observe: { input: string } }).observe.input === 'pane'));
    const observe = (bound as { observe: Record<string, unknown> }).observe;
    expect(observe).not.toHaveProperty('origin');
    expect(observe.paneCaps).toEqual(paneDriverFor('claude-code')!.terminalCaps());
    let n = 1;
    // A message is a turn in its transcript; a slash command only empties the box.
    t.herdr.onEnter = (_pane, text) => (text.startsWith('/') ? undefined : void writeTurn(t.claudeDir, t.st.cwd, t.uuid, text, `echo: ${text}`, { n: ++n }));
    const sent = () => t.herdr.sent.map((x) => x.text.replaceAll('\x1b[200~', '').replaceAll('\x1b[201~', ''));
    // The agent's own model (what the open said): nothing typed for it in a terminal a person resumed.
    expect(await t.host.cmd({ ...turn(4, 'turn_2', 'here'), gen: 2, run: { ...run, model: 'claude-fast-1' } })).toMatchObject({ ok: true, value: { state: 'accepted' } });
    await t.host.waitFor(() => bodies(t.host).find((b) => b.t === 'turn.completed' && b.turnId === 'turn_2'));
    expect(sent()).toEqual(['here']);
    // A model chosen in the chat: typed into that pane before the message.
    expect(await t.host.cmd({ ...turn(5, 'turn_3', 'there'), gen: 2, run: { ...run, model: 'claude-opus-4' } })).toMatchObject({ ok: true, value: { state: 'accepted' } });
    await t.host.waitFor(() => bodies(t.host).find((b) => b.t === 'turn.completed' && b.turnId === 'turn_3'));
    expect(sent()).toEqual(['here', '/model claude-opus-4', 'there']);
    expect(t.herdr.sent.every((x) => x.pane === 'w2:p7')).toBe(true);
  }, 20_000);

  it('a model chosen for a terminal another hand resumed before its first message from here is typed as /model before that message (decision 68) #PL-4 #PL-7', async () => {
    const hand = process.pid + 7;
    const t = await up({
      alive: (pid) => pid === hand,
      held: async () => [{ pid: hand, startSec: 300, agentsIo: false, where: 'herdr w2:p7', herdr: { server: 'default', pane: 'w2:p7', terminal: 'term-hand' } }],
    });
    await t.exit();
    writeRegistry(t.claudeDir, hand, t.uuid, t.st.cwd);
    t.herdr.terminals['term-hand'] = 'w2:p7';
    t.herdr.paneProc = { 'w2:p7': { shell: hand - 1, fg: hand } };
    expect(await t.host.cmd({ ...paneOpen(3, 2), cwd: t.app })).toMatchObject({ ok: true, value: { mode: 'rebound', pane: { id: 'w2:p7' } } });
    const bound = await t.host.waitFor(() => bodies(t.host).find((b) => b.t === 'session.bound' && (b as { observe?: { input?: string; pane?: { id: string } } }).observe?.pane?.id === 'w2:p7' && (b as { observe: { input: string } }).observe.input === 'pane'));
    expect((bound as { observe: Record<string, unknown> }).observe.paneCaps).toEqual(paneDriverFor('claude-code')!.terminalCaps());
    t.herdr.onEnter = (_pane, text) => (text.startsWith('/') ? undefined : void writeTurn(t.claudeDir, t.st.cwd, t.uuid, text, `echo: ${text}`, { n: 2 }));
    const sent = () => t.herdr.sent.map((x) => x.text.replaceAll('\x1b[200~', '').replaceAll('\x1b[201~', ''));
    // Chosen in the chat once the terminal was followed: its first message from here carries it, and it is typed.
    expect(await t.host.cmd({ ...turn(4, 'turn_2', 'here'), gen: 2, run: { ...run, model: 'claude-opus-4', effort: 'high' } })).toMatchObject({ ok: true, value: { state: 'accepted' } });
    await t.host.waitFor(() => bodies(t.host).find((b) => b.t === 'turn.completed' && b.turnId === 'turn_2'));
    expect(sent()).toEqual(['/model claude-opus-4', '/effort high', 'here']);
    expect(t.herdr.sent.every((x) => x.pane === 'w2:p7')).toBe(true);
  }, 20_000);

  it('a live process holding its id outside herdr refuses native_in_use, a check that cannot run held_unknown; nothing opened, nothing launched #PL-7', async () => {
    let held: Awaited<ReturnType<NonNullable<PaneDeps['held']>>> = [{ pid: 4242, startSec: 300, agentsIo: false, where: 'iTerm2' }];
    const t = await up({ held: async () => held });
    await t.exit();
    expect(await t.host.cmd({ ...paneOpen(3, 2), cwd: t.app })).toMatchObject({ ok: false, error: { code: 'native_in_use', retryable: false, detail: { nativeId: t.uuid, pid: 4242, where: 'iTerm2' } } });
    expect(await t.host.cmd({ ...turn(4, 'turn_2', 'x'), gen: 1 })).toMatchObject({ ok: false, error: { code: 'native_in_use' } });
    held = undefined;
    expect(await t.host.cmd({ ...turn(5, 'turn_3', 'x'), gen: 1 })).toMatchObject({ ok: false, error: { code: 'held_unknown' } });
    expect(t.herdr.tabs).toHaveLength(1);
    expect(t.herdr.lines).toHaveLength(1);
  }, 20_000);

  it('herdr restarted and renumbered its panes while the process lives: the pane is found again by the process (pane list, process-info), declared again, and typed input goes there; nothing is opened', async () => {
    const t = await up();
    const terminal = Object.keys(t.herdr.terminals)[0]!;
    delete t.herdr.terminals[terminal];
    t.herdr.terminals['term-new'] = 'w1:p9';
    const moved = await t.host.waitFor(() => bodies(t.host).find((b) => b.t === 'session.bound' && (b as { observe?: { pane?: { id: string } } }).observe?.pane?.id === 'w1:p9'));
    expect(moved).toMatchObject({ observe: { origin: 'pane', where: 'herdr w1:p9' } });
    t.herdr.onEnter = (_pane, text) => writeTurn(t.claudeDir, t.st.cwd, t.uuid, text, `echo: ${text}`, { n: 2 });
    expect(await t.host.cmd(turn(3, 'turn_2', 'more'))).toMatchObject({ ok: true, value: { state: 'accepted' } });
    await t.host.waitFor(() => bodies(t.host).find((b) => b.t === 'turn.completed' && b.turnId === 'turn_2'));
    expect(t.herdr.sent).toEqual([{ pane: 'w1:p9', text: '\x1b[200~more\x1b[201~' }]);
    expect(t.herdr.tabs).toHaveLength(1);
  }, 20_000);

  it('the executor restarts while a typed message waits for its receipt: never typed again; the receipt the restarted executor reads makes the turn the host turn', async () => {
    const t = await up({ receiptMs: 5_000 });
    t.herdr.onEnter = () => undefined;
    expect(await t.host.cmd(turn(3, 'turn_2', 'more'))).toMatchObject({ ok: true, value: { state: 'accepted' } });
    await t.host.waitFor(() => t.herdr.keys.length === 1);
    // Claude Code took it while the executor was down. Persist the receipt before recovery starts.
    await restartExec(t, () => writeTurn(t.claudeDir, t.st.cwd, t.uuid, 'more', 'echo: more', { n: 2 }));
    const done = await t.host.waitFor(() => bodies(t.host).find((b) => b.t === 'turn.completed' && b.turnId === 'turn_2'));
    expect(done).toMatchObject({ status: 'completed' });
    expect(bodies(t.host)).toContainEqual(expect.objectContaining({ t: 'turn.started', turnId: 'turn_2', initiator: 'host' }));
    expect(t.herdr.sent).toHaveLength(1);
    expect(t.herdr.keys).toHaveLength(1);
    expect(t.herdr.tabs).toHaveLength(1);
  }, 20_000);

  it('the process exited while the executor was down: at its start what it wrote is read once, then the session ends as an exit does; the next message starts it again in one new tab', async () => {
    const t = await up();
    const acked = Math.max(...t.host.evs(B).map((e) => e.x));
    await t.exec.stop();
    writeTurn(t.claudeDir, t.st.cwd, t.uuid, 'last words', 'echo: last words', { n: 2 });
    t.p.gone = true;
    const links = t.host.links.length;
    const again = await startExecutor({ stateDir: t.stateDir, configPath: t.configPath, log: quietLog(t.logs), timers, self: ['/usr/bin/node', '/opt/aio-exec/main.js'], pane: paneRun(t.herdrExec, t.o) });
    cleanup.push(() => again.stop());
    await t.host.waitFor(() => t.host.links.length === links + 1 && t.host.link.frames.find((f) => f.t === 'hello'));
    t.host.send({ t: 'resume', acks: { [B]: acked }, racks: {}, bindings: { [B]: 'keep' }, jidKnown: true, syncN: 1 });
    const fresh = () => t.host.links.slice(links).flatMap((l) => l.frames).filter((f) => f.t === 'ev' && f.bid === B);
    const closed = await t.host.waitFor(() => fresh().find((e) => e.closed));
    expect(closed.e.body).toMatchObject({ t: 'notice', message: 'the agent in herdr w1:p2 exited' });
    expect(fresh().map((e) => e.e.body).filter((b) => b.t === 'text.snapshot' && b.final)).toEqual([expect.objectContaining({ text: 'echo: last words' })]);
    t.p.start = 200;
    t.p.gone = false;
    expect(await t.host.cmd({ ...turn(3, 'turn_2', 'back') })).toMatchObject({ ok: true, value: { state: 'accepted' } });
    expect(t.herdr.tabs).toHaveLength(2);
    expect(t.herdr.starts[1]!.argv).toContain('--resume');
  }, 20_000);
  it('herdr restarted and gave the tab\'s terminal id to another pane: that pane does not show the process (process-info), so the session finds its own by the process; typed input goes there, never into the other #PL-9', async () => {
    const t = await up();
    const terminal = Object.keys(t.herdr.terminals)[0]!;
    t.herdr.paneProc = { 'w1:p4': { shell: process.pid + 99 } };
    t.herdr.terminals = { [terminal]: 'w1:p4', 'term-new': 'w1:p9' };
    const moved = await t.host.waitFor(() => bodies(t.host).find((b) => b.t === 'session.bound' && (b as { observe?: { pane?: { id: string } } }).observe?.pane?.id === 'w1:p9'));
    expect(moved).toMatchObject({ observe: { where: 'herdr w1:p9' } });
    expect(bodies(t.host).some((b) => b.t === 'session.bound' && (b as { observe?: { pane?: { id: string } } }).observe?.pane?.id === 'w1:p4')).toBe(false);
    t.herdr.onEnter = (_pane, text) => writeTurn(t.claudeDir, t.st.cwd, t.uuid, text, `echo: ${text}`, { n: 2 });
    expect(await t.host.cmd(turn(3, 'turn_2', 'more'))).toMatchObject({ ok: true, value: { state: 'accepted' } });
    await t.host.waitFor(() => bodies(t.host).find((b) => b.t === 'turn.completed' && b.turnId === 'turn_2'));
    expect(t.herdr.sent).toEqual([{ pane: 'w1:p9', text: '\x1b[200~more\x1b[201~' }]);
    // A host reopen now says where it is (its last session.bound), not the journaled pane.
    expect(await t.host.cmd({ ...paneOpen(4, 2), cwd: t.app })).toMatchObject({ ok: true, value: { mode: 'rebound', pane: { id: 'w1:p9' } } });
  }, 20_000);

  it('a launch journaled before start times (sessions of an earlier executor): the registry file\'s procStart (ps lstart text, UTC) decides, in any time zone; ps silent at start is never an exit: nothing ends, and the host\'s reopen follows it #PL-7', async () => {
    const tz = process.env.TZ;
    process.env.TZ = 'Asia/Shanghai';
    cleanup.push(() => {
      if (tz === undefined) delete process.env.TZ;
      else process.env.TZ = tz;
    });
    const ps = { on: false };
    const START = 1_700_000_000;
    const t = await up({ proc: () => (ps.on ? { startSec: START, command: '/usr/local/bin/claude --session-id x' } : undefined) });
    expect(t.exec.runtimes.get(HOST_ID)!.journal.panes.get(B)).not.toHaveProperty('start');
    // Claude Code's registry file for that pid, with its start as ps lstart text in UTC.
    writeFileSync(join(t.claudeDir, 'sessions', `${process.pid}.json`), JSON.stringify({ pid: process.pid, sessionId: t.uuid, cwd: t.st.cwd, kind: 'interactive', entrypoint: 'cli', status: 'idle', procStart: 'Tue Nov 14 22:13:20 2023' }));
    const links = t.host.links.length;
    await restartExec(t);
    await new Promise((r) => setTimeout(r, 300));
    const fresh = () => t.host.links.slice(links).flatMap((l) => l.frames).filter((f) => f.t === 'ev' && f.bid === B);
    expect(fresh().filter((e) => e.closed)).toEqual([]);
    expect(t.exec.runtimes.get(HOST_ID)!.journal.bindings.get(B)!.ended).toBeFalsy();
    ps.on = true;
    expect(await t.host.cmd({ ...paneOpen(3, 2), cwd: t.app })).toMatchObject({ ok: true, value: { mode: 'rebound', nativeId: t.uuid, paneStart: { state: 'started' } } });
    t.herdr.onEnter = (_pane, text) => writeTurn(t.claudeDir, t.st.cwd, t.uuid, text, `echo: ${text}`, { n: 2 });
    expect(await t.host.cmd({ ...turn(4, 'turn_2', 'still there'), gen: 2 })).toMatchObject({ ok: true, value: { state: 'accepted' } });
    await t.host.waitFor(() => bodies(t.host).find((b) => b.t === 'turn.completed' && b.turnId === 'turn_2'));
    expect(t.herdr.sent).toEqual([{ pane: 'w1:p2', text: '\x1b[200~still there\x1b[201~' }]);
    expect(t.herdr.tabs).toHaveLength(1);
    expect(t.herdr.lines).toHaveLength(1);
    expect(fresh().filter((e) => e.closed)).toEqual([]);
  }, 20_000);

  it('a card open across an executor restart: not sent again, still answered with its menu keys; Stop after the rebind presses Escape for the host turn; nothing pressed twice #OV-5', async () => {
    let transcript = '';
    const t = await start({
      proc: () => ({ startSec: 100, command: '/usr/local/bin/claude --session-id x' }),
      stub: (st, h) => {
        const id = flag(st.argv, '--session-id')!;
        writeRegistry(st.env.CLAUDE_CONFIG_DIR!, h.shellPid, id, st.cwd);
        const dir = join(st.env.CLAUDE_CONFIG_DIR!, 'projects', st.cwd.replace(/[^A-Za-z0-9-]/g, '-'));
        mkdirSync(dir, { recursive: true });
        transcript = join(dir, `${id}.jsonl`);
        appendFileSync(transcript, JSON.stringify({ type: 'user', message: { role: 'user', content: 'tidy up' }, uuid: 'u-1', promptId: `p-${id.slice(0, 8)}-1`, timestamp: new Date().toISOString(), sessionId: id, cwd: st.cwd, isSidechain: false, entrypoint: 'cli' }) + '\n');
      },
    });
    const sc: { menu?: MenuName; cursor: number; working: boolean } = { cursor: 1, working: false };
    t.herdr.screen = (p) => (p !== 'w1:p2' ? undefined : sc.menu ? menuScreen(sc.menu, sc.cursor) : sc.working ? workingScreen() : undefined);
    t.herdr.onKey = (_p, k) => {
      if (sc.menu && k === 'enter') (sc.menu = undefined), (sc.working = true), t.herdr.blocked.delete('w1:p2');
      else if (k === 'escape') (sc.menu = undefined), (sc.working = false), t.herdr.blocked.delete('w1:p2');
    };
    await t.host.cmd({ ...paneOpen(1, 1), cwd: t.app });
    expect(await t.host.cmd(turn(2, 'turn_1', 'tidy up'))).toMatchObject({ ok: true, value: { state: 'accepted' } });
    await t.host.waitFor(() => bodies(t.host).find((b) => b.t === 'session.bound' && (b as { observe?: { answers?: string } }).observe?.answers === 'screen'));
    sc.menu = 'bash';
    t.herdr.blocked.add('w1:p2');
    const card = await t.host.waitFor(() => t.host.evs(B).find((e) => e.e.body.t === 'request.opened' && (e.e.body as { requestId: string }).requestId.startsWith('m:')));
    const requestId = (card.e.body as { requestId: string }).requestId;
    const links = t.host.links.length;
    await restartExec(t);
    const fresh = () => t.host.links.slice(links).flatMap((l) => l.frames).filter((f) => f.t === 'ev' && f.bid === B);
    await t.host.waitFor(() => fresh().find((e) => e.e.body.t === 'session.bound' && (e.e.body as { observe?: { answers?: string } }).observe?.answers === 'screen'));
    expect(await t.host.cmd({ cid: execCid.respond(requestId), n: 3, op: 'respond', bid: B, gen: 1, he: 1, requestId, decision: { kind: 'allow_once' } })).toMatchObject({ ok: true, value: { state: 'applied' } });
    expect(t.herdr.keys).toEqual([{ pane: 'w1:p2', keys: ['enter'] }]);
    expect(await t.host.cmd({ cid: execCid.interrupt('turn_1'), n: 4, op: 'interrupt', bid: B, gen: 1, he: 1, turnId: 'turn_1' })).toMatchObject({ ok: true, value: { state: 'interrupting' } });
    expect(t.herdr.keys.slice(1)).toEqual([{ pane: 'w1:p2', keys: ['escape'] }]);
    // The card was not opened again by the restarted executor.
    expect(fresh().filter((e) => e.e.body.t === 'request.opened' && (e.e.body as { requestId: string }).requestId === requestId)).toEqual([]);
    expect(t.herdr.tabs).toHaveLength(1);
    expect(t.herdr.lines).toHaveLength(1);
  }, 20_000);
});

describe('closing what it opened (session-placement §5.7; PL-9 as amended) #PL-9', () => {
  /**
   * A pane session up on its first turn, idle (its registry says so), on a herdr whose server says
   * its identity. Its "process" is this test's pid in the in-process herdr: `alive` and `kill` stand
   * for it (a signal is recorded, never sent): SIGTERM ends it (herdr then says the pane exited)
   * unless `ignoreTerm`.
   */
  async function up(o: StartOptions & { ignoreTerm?: boolean; registry?: 'idle' | 'busy'; reachToken?: string; procOf?: (pid: number) => { startSec: number; command: string } | undefined; onKill?: (pid: number) => void } = {}) {
    const p = { gone: false, start: 100 };
    const kills: [number, string][] = [];
    let f!: FakeHerdrState;
    const t = await start({
      ...o,
      alive: (pid) => (pid === process.pid ? !p.gone : (o.alive?.(pid) ?? false)),
      proc: (pid) => o.procOf?.(pid) ?? (p.gone ? undefined : { startSec: p.start, command: '/usr/local/bin/claude --session-id x' }),
      kill: (pid, sig) => {
        kills.push([pid, sig]);
        o.onKill?.(pid);
        if (o.ignoreTerm && sig === 'SIGTERM') return;
        p.gone = true;
        // The tab agents-io opened exits with its agent; a person's terminal keeps its shell.
        if (pid === process.pid) for (const pane of Object.values(f.terminals)) f.exited.add(pane);
      },
      config: { pane: { startTimeoutMs: 1000, closeWaitMs: 600, closeExitedMs: 150, ...((o.config?.pane as object) ?? {}) } },
      herdr: { servers: [{ name: 'default', default: true, id: 'srv-1' }], ...o.herdr },
      stub: (st, h) => {
        const id = flag(st.argv, '--session-id') ?? flag(st.argv, '--resume')!;
        const prompt = st.argv[st.argv.indexOf('--') + 1]!;
        writeRegistry(st.env.CLAUDE_CONFIG_DIR!, h.shellPid, id, st.cwd, o.registry ?? 'idle');
        writeTurn(st.env.CLAUDE_CONFIG_DIR!, st.cwd, id, prompt, `echo: ${prompt}`, { n: h.starts.length });
      },
    });
    f = t.herdr;
    await t.host.cmd({ ...paneOpen(1, 1, o.reachToken ? { reachToken: o.reachToken } : {}), cwd: t.app });
    await t.host.cmd(turn(2, 'turn_1', 'hi'));
    await t.host.waitFor(() => bodies(t.host).find((b) => b.t === 'turn.completed'));
    await t.host.waitFor(() => bodies(t.host).find((b) => b.t === 'session.bound' && (b as { observe?: { input?: string } }).observe?.input === 'pane'));
    const st = t.herdr.starts[0]!;
    const uuid = flag(st.argv, '--session-id')!;
    const rt = t.exec.runtimes.get(HOST_ID)!;
    const transcript = join(t.claudeDir, 'projects', st.cwd.replace(/[^A-Za-z0-9-]/g, '-'), `${uuid}.jsonl`);
    return { ...t, p, kills, st, uuid, rt, transcript };
  }
  const close = (n: number, id: string, extra: Record<string, unknown> = {}) => ({ cid: execCid.paneClose(id), n, op: 'paneClose' as const, bid: B, gen: 1, he: 1, why: 'archive' as const, by: 'me', ...extra });
  const herdrWrites = (h: FakeHerdrState) => h.verbs.filter((v) => v === 'pane close' || v === 'tab close');

  it('ends the agent it launched (SIGTERM to its journaled pid, close.sig first) and closes its pane by id after the own check; session.closing first, one notice; the transcript stays; the next message starts it again with --resume in one new tab', async () => {
    const t = await up();
    const r = await t.host.cmd(close(3, 'c1'));
    expect(r).toMatchObject({ ok: true, value: { state: 'closed', pane: 'w1:p2', server: 'default' } });
    expect(t.kills).toEqual([[process.pid, 'SIGTERM']]);
    expect(t.herdr.closed).toEqual(['w1:p2']);
    expect(herdrWrites(t.herdr)).toEqual(['pane close']);
    // The journal: close (before the signal), close.sig, close.done; the tab is no longer one to close.
    const c = t.rt.journal.closes.get(execCid.paneClose('c1'))!;
    expect(c).toMatchObject({ why: 'archive', by: 'me', pid: process.pid, start: 100, sig: 'SIGTERM', done: { result: 'closed' } });
    expect([...t.rt.journal.tabs.values()]).toEqual([]);
    // The hook point, before the end; then the binding's one notice.
    const closed = await t.host.waitFor(() => t.host.evs(B).find((e) => e.closed));
    expect(closed.e.body).toMatchObject({ t: 'notice', message: 'closed herdr w1:p2 (asked by me); nothing is deleted: the next message starts it again in a new tab' });
    const evs = bodies(t.host);
    const hook = evs.findIndex((b) => b.t === 'session.closing');
    expect(evs[hook]).toEqual({ t: 'session.closing', why: 'archive', by: 'me', transcript: { instance: 'claude', nativeId: t.uuid }, pane: { mux: 'herdr', server: 'default', id: 'w1:p2' } });
    expect(hook).toBeLessThan(evs.length - 1);
    // Nothing deleted: the harness's own transcript is there.
    expect(statSync(t.transcript).size).toBeGreaterThan(0);
    // A copy of the command: its stored answer, nothing sent again.
    expect(await t.host.cmd(close(3, 'c1'))).toMatchObject({ ok: true, value: { state: 'closed' } });
    expect(t.kills).toHaveLength(1);
    // The next message: --resume in exactly one new tab (step 1c).
    t.p.gone = false;
    t.p.start = 200;
    expect(await t.host.cmd({ ...paneOpen(4, 2), cwd: t.app })).toMatchObject({ ok: true, value: { paneStart: { state: 'pending' } } });
    expect(await t.host.cmd({ ...turn(5, 'turn_2', 'again'), gen: 2 })).toMatchObject({ ok: true, value: { state: 'accepted' } });
    expect(t.herdr.tabs.map((x) => x.pane)).toEqual(['w1:p2', 'w1:p3']);
    const attachDir = join(t.stateDir, 'session-files', 'attachments', 'b_pppppppppppppppppppppppppp');
    expect(t.herdr.starts[1]!.argv).toEqual([t.claude, '--resume', t.uuid, '--model', 'claude-fast-1', '--permission-mode', 'default', '--add-dir', attachDir, '--', 'again']);
    await t.host.waitFor(() => bodies(t.host).find((b) => b.t === 'turn.completed' && b.turnId === 'turn_2'));
  }, 20_000);

  it('paneClose deletes the persisted session token and subsequent reopen uses the host fresh reachToken (P0-2 / PL-11) #HX-12 #PL-11', async () => {
    const t1 = `aios_${HOST_ID}_${'T'.repeat(43)}`;
    const t2 = `aios_${HOST_ID}_${'U'.repeat(43)}`;
    const t = await up({ reachToken: t1 });
    expect(t.herdr.starts[0]!.env.AIO_SESSION_PASS).toBe(t1);
    const tokFile = sessionTokenPath(t.stateDir, HOST_ID, B);
    expect(readFileSync(tokFile, 'utf8')).toBe(t1);

    expect(await t.host.cmd(close(3, 'c-tok'))).toMatchObject({ ok: true, value: { state: 'closed' } });
    expect(existsSync(tokFile)).toBe(false);
    await t.host.waitFor(() => t.host.evs(B).find((e) => e.closed));

    t.p.gone = false;
    t.p.start = 200;
    const reopened = await t.host.cmd({ ...paneOpen(4, 2, { esid: `e_${'a'.repeat(26)}`, reachToken: t2 }), cwd: t.app });
    expect(reopened, JSON.stringify(reopened)).toMatchObject({ ok: true, value: { paneStart: { state: 'pending' } } });
    expect(readFileSync(tokFile, 'utf8')).toBe(t2);
    expect(await t.host.cmd({ ...turn(5, 'turn_2', 'resumed'), gen: 2 })).toMatchObject({ ok: true, value: { state: 'accepted' } });
    expect(t.herdr.starts[1]!.env.AIO_SESSION_PASS).toBe(t2);
    await t.host.waitFor(() => bodies(t.host).find((b) => b.t === 'turn.completed' && b.turnId === 'turn_2'));
  }, 20_000);

  it('refuses while a turn runs (session_busy) or someone typed in the box or its screen cannot be read (input_pending), sending nothing and writing no close; force closes over typed text', async () => {
    const busy = await up({ registry: 'busy' });
    expect(await busy.host.cmd(close(3, 'b1'))).toMatchObject({ ok: false, error: { code: 'session_busy', detail: { pane: 'w1:p2' } } });
    expect(busy.kills).toEqual([]);
    expect(busy.rt.journal.closes.size).toBe(0);

    const t = await up();
    t.herdr.boxes['w1:p2'] = 'half a thought';
    expect(await t.host.cmd(close(3, 'i1'))).toMatchObject({ ok: false, error: { code: 'input_pending', message: expect.stringContaining('someone may be typing in herdr w1:p2') } });
    expect(t.kills).toEqual([]);
    expect(herdrWrites(t.herdr)).toEqual([]);
    expect(bodies(t.host).some((b) => b.t === 'session.closing')).toBe(false);
    // An unreadable screen counts as typed.
    t.herdr.boxes['w1:p2'] = '';
    t.herdr.screen = () => '';
    expect(await t.host.cmd(close(4, 'i2'))).toMatchObject({ ok: false, error: { code: 'input_pending' } });
    t.herdr.screen = undefined;
    t.herdr.boxes['w1:p2'] = 'half a thought';
    expect(await t.host.cmd(close(5, 'i3', { force: true }))).toMatchObject({ ok: true, value: { state: 'closed' } });
    expect(t.kills).toEqual([[process.pid, 'SIGTERM']]);
  }, 30_000);

  it('force stops a running turn first (Escape after a read, the Stop path), then closes; a process that ignores SIGTERM gets SIGKILL only with force, once its transcript is quiet, under the same check', async () => {
    let transcript = '';
    const sc = { working: false };
    const t = await up({ ignoreTerm: true });
    // A turn typed in the tab runs: its user line, no end yet; the screen shows it working.
    transcript = t.transcript;
    appendFileSync(transcript, JSON.stringify({ type: 'user', message: { role: 'user', content: 'long job' }, uuid: 'u-9', promptId: `p-${t.uuid.slice(0, 8)}-9`, timestamp: new Date().toISOString(), sessionId: t.uuid, cwd: t.st.cwd, isSidechain: false, entrypoint: 'cli' }) + '\n');
    sc.working = true;
    t.herdr.screen = (p) => (p === 'w1:p2' && sc.working ? workingScreen() : undefined);
    t.herdr.onKey = (_p, k) => {
      if (k !== 'escape') return;
      sc.working = false;
      appendFileSync(transcript, JSON.stringify({ type: 'system', subtype: 'turn_duration', durationMs: 5, uuid: 's-9', timestamp: new Date().toISOString(), sessionId: t.uuid, isSidechain: false }) + '\n');
    };
    await new Promise((r) => setTimeout(r, 200));
    expect(await t.host.cmd(close(3, 'f0'))).toMatchObject({ ok: false, error: { code: 'session_busy' } });
    const r = await t.host.cmd(close(4, 'f1', { force: true }));
    expect(t.herdr.keys.filter((k) => k.keys.includes('escape'))).toEqual([{ pane: 'w1:p2', keys: ['escape'] }]);
    // It ignores SIGTERM: with force, SIGKILL once its transcript was quiet for 2 s, under the same check.
    expect(r).toMatchObject({ ok: true, value: { state: 'closed' } });
    expect(t.kills).toEqual([
      [process.pid, 'SIGTERM'],
      [process.pid, 'SIGKILL'],
    ]);
    expect(t.rt.journal.closes.get(execCid.paneClose('f1'))!.sig).toBe('SIGKILL');
  }, 40_000);

  it('without force, an agent that outlives the wait is answered closing; its pane closes once it ended; messages meanwhile are refused', async () => {
    const t = await up({ ignoreTerm: true });
    expect(await t.host.cmd(close(3, 'w1'))).toMatchObject({ ok: true, value: { state: 'closing', pane: 'w1:p2' } });
    expect(t.kills).toEqual([[process.pid, 'SIGTERM']]);
    expect(t.herdr.closed).toEqual([]);
    expect(await t.host.cmd(turn(4, 'turn_2', 'still there?'))).toMatchObject({ ok: false, error: { code: 'input_unavailable', message: expect.stringContaining('is being closed') } });
    expect(t.herdr.sent).toEqual([]);
    // It ends by itself (its SessionEnd hooks done): the pane closes, the binding ends as a close.
    t.p.gone = true;
    t.herdr.exited.add('w1:p2');
    await t.host.waitFor(() => t.herdr.closed.length === 1);
    expect(t.herdr.closed).toEqual(['w1:p2']);
    const closed = await t.host.waitFor(() => t.host.evs(B).find((e) => e.closed));
    expect(closed.e.body).toMatchObject({ message: expect.stringContaining('closed herdr w1:p2') });
  }, 20_000);

  it('following an interactive resume keeps the hand-opened process observable without attributing the old launch to it #RF-18', async () => {
    const hand = process.pid + 7;
    const start = Math.floor(Date.now() / 1000) - 2;
    let resumed = false;
    const t = await up({
      alive: (pid) => resumed && pid === hand,
      procOf: (pid) => (resumed && pid === hand ? { startSec: start, command: '/usr/local/bin/claude' } : undefined),
      held: async () => resumed ? [{ pid: hand, startSec: start, agentsIo: false, where: 'herdr w2:p7', herdr: { server: 'default', pane: 'w2:p7', terminal: 'term-hand' } }] : [],
      observePs: () => psText([
        { pid: 100, ppid: 1, startSec: start - 40, command: 'Terminal' },
        { pid: 200, ppid: 100, startSec: start - 30, command: '-zsh' },
        ...(resumed ? [{ pid: hand, ppid: 200, startSec: start, command: 'claude' }] : []),
      ]),
    });
    const first = t.rt.journal.panes.get(B)!;
    const hostedOwner = `pid:${first.pid}:${first.start}`;
    t.p.gone = true;
    await t.host.waitFor(() => t.host.evs(B).find((e) => e.closed));
    writeFileSync(join(t.claudeDir, 'sessions', `${hand}.json`), JSON.stringify({
      pid: hand, sessionId: t.uuid, cwd: t.st.cwd, procStart: lstart(start), kind: 'interactive', entrypoint: 'cli', status: 'idle',
    }));
    t.herdr.terminals['term-hand'] = 'w2:p7';
    t.herdr.paneProc = { 'w2:p7': { shell: hand - 1, fg: hand } };
    resumed = true;
    const observer = t.exec.observer!;
    const owner = `pid:${hand}:${start}`;
    const read = async () => (await observer.scan()).find((p) => p.owner === owner)?.entry;
    expect(await read()).toMatchObject({ bound: true, nativeId: t.uuid });
    expect(await t.host.cmd({ ...paneOpen(3, 2), cwd: t.app })).toMatchObject({ ok: true, value: { mode: 'rebound', pane: { id: 'w2:p7' } } });
    expect(t.rt.hasLiveBinding(B)).toBe(true);
    expect(await read()).toMatchObject({ bound: true, nativeId: t.uuid });
    expect(observer.discovery.hiddenHostedOwners().has(owner)).toBe(false);
    expect(observer.discovery.hiddenHostedOwners().has(hostedOwner)).toBe(true);
  }, 20_000);

  it('a terminal another hand opened that the session follows is one kind of session (decision 68): its agent ends as in its own tab (SIGTERM to the proven pid, session.closing first, one notice) and the tab stays on a close (tab kept); typed text refuses without force; a pid with another start time is never signalled; a headless binding is pane_unsupported headless #PL-9 #PL-7', async () => {
    const hand = process.pid + 7;
    const h = { gone: false, start: 300 };
    const t = await up({
      alive: (pid) => pid === hand && !h.gone,
      procOf: (pid) => (pid === hand && !h.gone ? { startSec: h.start, command: '/usr/local/bin/claude --resume x' } : undefined),
      onKill: (pid) => {
        if (pid === hand) h.gone = true;
      },
      held: async () => (h.gone ? [] : [{ pid: hand, startSec: 300, agentsIo: false, where: 'herdr w2:p7', herdr: { server: 'default', pane: 'w2:p7', terminal: 'term-hand' } }]),
    });
    t.p.gone = true;
    await t.host.waitFor(() => t.host.evs(B).find((e) => e.closed));
    writeRegistry(t.claudeDir, hand, t.uuid, t.st.cwd, 'idle');
    t.herdr.terminals['term-hand'] = 'w2:p7';
    t.herdr.paneProc = { 'w2:p7': { shell: hand - 1, fg: hand } };
    expect(await t.host.cmd({ ...paneOpen(3, 2), cwd: t.app })).toMatchObject({ ok: true, value: { mode: 'rebound', pane: { id: 'w2:p7' } } });
    // The same refusals as in its own tab: text in the person's input box, without force.
    t.herdr.boxes['w2:p7'] = 'half a thought';
    expect(await t.host.cmd({ ...close(4, 'h0', { why: 'close' }), gen: 2 })).toMatchObject({ ok: false, error: { code: 'input_pending', message: expect.stringContaining('herdr w2:p7') } });
    t.herdr.boxes['w2:p7'] = '';
    // The pid now has another start time: not the agent it followed, never signalled.
    h.start = 900;
    expect(await t.host.cmd({ ...close(5, 'h1', { why: 'close' }), gen: 2 })).toMatchObject({ ok: false, error: { code: 'pane_unsupported', detail: { reason: 'unproven' } } });
    expect(t.kills).toEqual([]);
    expect(bodies(t.host).some((b) => b.t === 'session.closing')).toBe(false);
    h.start = 300;
    // Ended: SIGTERM to the person's agent, close.sig first; no herdr write, so the tab and its shell stay.
    expect(await t.host.cmd({ ...close(6, 'h2', { why: 'close' }), gen: 2 })).toMatchObject({ ok: true, value: { state: 'closed', pane: 'w2:p7', server: 'default', tab: 'kept' } });
    expect(t.kills).toEqual([[hand, 'SIGTERM']]);
    expect(herdrWrites(t.herdr)).toEqual([]);
    expect(t.rt.journal.closes.get(execCid.paneClose('h2'))).toMatchObject({ why: 'close', by: 'me', pid: hand, start: 300, sig: 'SIGTERM', held: { server: 'default', pane: 'w2:p7' }, done: { result: 'ended' } });
    expect(bodies(t.host)).toContainEqual({ t: 'session.closing', why: 'close', by: 'me', transcript: { instance: 'claude', nativeId: t.uuid }, pane: { mux: 'herdr', server: 'default', id: 'w2:p7' } });
    const closed = await t.host.waitFor(() => t.host.evs(B).filter((e) => e.closed).at(1));
    expect(closed.e.body).toMatchObject({ t: 'notice', message: 'ended the agent in herdr w2:p7 (asked by me); the terminal stays, it is yours; nothing is deleted: the next message starts it again in a new tab' });
    // A copy of the command: its stored answer, nothing signalled again.
    expect(await t.host.cmd({ ...close(6, 'h2', { why: 'close' }), gen: 2 })).toMatchObject({ ok: true, value: { state: 'closed', tab: 'kept' } });
    expect(t.kills).toHaveLength(1);
    // The next message starts it again with --resume in one new agents-io tab, as after an exit.
    t.p.gone = false;
    t.p.start = 200;
    expect(await t.host.cmd({ ...paneOpen(7, 3), cwd: t.app })).toMatchObject({ ok: true, value: { paneStart: { state: 'pending' } } });
    expect(await t.host.cmd({ ...turn(8, 'turn_2', 'again'), gen: 3 })).toMatchObject({ ok: true, value: { state: 'accepted' } });
    expect(t.herdr.tabs.map((x) => x.pane)).toEqual(['w1:p2', 'w1:p3']);
    expect(flag(t.herdr.starts[1]!.argv, '--resume')).toBe(t.uuid);
    await t.host.waitFor(() => bodies(t.host).find((b) => b.t === 'turn.completed' && b.turnId === 'turn_2'));
    // A headless binding: no terminal, nothing to end.
    const H = bid('h');
    await t.host.cmd({ cid: execCid.open(H, 1, 1), n: 1, op: 'open', bid: H, gen: 1, he: 1, harness: 'fake', run });
    expect(await t.host.cmd({ cid: execCid.paneClose('h9'), n: 2, op: 'paneClose', bid: H, gen: 1, he: 1, why: 'close' })).toMatchObject({ ok: false, error: { code: 'pane_unsupported', detail: { reason: 'headless' } } });
  }, 30_000);

  it('a retire or an archive of a session in a terminal a person opened ends its agent and closes that tab when nothing else is in it (decision 85): the shell back at its prompt, no other pane in its tab, no job under it #PL-9', async () => {
    const hand = process.pid + 7;
    const shell = hand - 1;
    const h = { gone: false, start: 300 };
    let f!: FakeHerdrState;
    const kidsAsked: number[] = [];
    const t = await up({
      alive: (pid) => pid === hand && !h.gone,
      procOf: (pid) => (pid === hand && !h.gone ? { startSec: h.start, command: '/usr/local/bin/claude --resume x' } : undefined),
      onKill: (pid) => {
        if (pid !== hand) return;
        h.gone = true;
        // The person's shell takes its terminal back.
        f.paneProc = { 'w2:p7': { shell } };
      },
      children: async (pid) => (kidsAsked.push(pid), []),
      held: async () => (h.gone ? [] : [{ pid: hand, startSec: 300, agentsIo: false, where: 'herdr w2:p7', herdr: { server: 'default', pane: 'w2:p7', terminal: 'term-hand' } }]),
    });
    f = t.herdr;
    t.p.gone = true;
    await t.host.waitFor(() => t.host.evs(B).find((e) => e.closed));
    writeRegistry(t.claudeDir, hand, t.uuid, t.st.cwd, 'idle');
    t.herdr.terminals['term-hand'] = 'w2:p7';
    t.herdr.paneTabs = { 'w2:p7': 'w2:t1' };
    t.herdr.paneProc = { 'w2:p7': { shell, fg: hand } };
    expect(await t.host.cmd({ ...paneOpen(3, 2), cwd: t.app })).toMatchObject({ ok: true, value: { mode: 'rebound', pane: { id: 'w2:p7' } } });
    expect(await t.host.cmd({ ...close(4, 'r1'), gen: 2 })).toMatchObject({ ok: true, value: { state: 'closed', pane: 'w2:p7', server: 'default', tab: 'closed' } });
    expect(t.kills).toEqual([[hand, 'SIGTERM']]);
    expect(kidsAsked).toEqual([shell]);
    expect(t.herdr.closed).toEqual(['w2:p7']);
    expect(t.rt.journal.closes.get(execCid.paneClose('r1'))).toMatchObject({ why: 'archive', pid: hand, held: { pane: 'w2:p7' }, done: { result: 'closed' } });
    const closed = await t.host.waitFor(() => t.host.evs(B).filter((e) => e.closed).at(1));
    expect(closed.e.body).toMatchObject({ t: 'notice', message: expect.stringContaining('ended the agent in herdr w2:p7 (asked by me); the terminal closes too when nothing else runs in it') });
    // A copy of the command: its stored answer, nothing closed again.
    expect(await t.host.cmd({ ...close(4, 'r1'), gen: 2 })).toMatchObject({ ok: true, value: { state: 'closed', tab: 'closed' } });
    expect(t.herdr.closed).toHaveLength(1);
    // A message resumes it in a new tab agents-io opens; retired again, that tab is its own to close.
    t.p.gone = false;
    t.p.start = 200;
    expect(await t.host.cmd({ ...paneOpen(5, 3), cwd: t.app })).toMatchObject({ ok: true, value: { paneStart: { state: 'pending' } } });
    expect(await t.host.cmd({ ...turn(6, 'turn_2', 'one more thing'), gen: 3 })).toMatchObject({ ok: true, value: { state: 'accepted' } });
    expect(t.herdr.tabs.map((x) => x.pane)).toEqual(['w1:p2', 'w1:p3']);
    expect(flag(t.herdr.starts[1]!.argv, '--resume')).toBe(t.uuid);
    await t.host.waitFor(() => bodies(t.host).find((b) => b.t === 'turn.completed' && b.turnId === 'turn_2'));
    expect(await t.host.cmd({ ...close(7, 'r2'), gen: 3 })).toMatchObject({ ok: true, value: { state: 'closed', pane: 'w1:p3', tab: 'closed' } });
    expect(t.herdr.closed).toEqual(['w2:p7', 'w1:p3']);
    expect(t.kills.at(-1)).toEqual([process.pid, 'SIGTERM']);
  }, 30_000);

  it('exit by itself: a clean exit closes its pane after the grace (session.closing exited); a crash (its registry left) keeps the tab; a tab whose terminal id now names another process is never closed', async () => {
    const t = await up();
    rmSync(join(t.claudeDir, 'sessions', `${process.pid}.json`));
    t.p.gone = true;
    t.herdr.exited.add('w1:p2');
    await t.host.waitFor(() => t.host.evs(B).find((e) => e.closed));
    expect(bodies(t.host)).toContainEqual({ t: 'session.closing', why: 'exited', transcript: { instance: 'claude', nativeId: t.uuid }, pane: { mux: 'herdr', server: 'default', id: 'w1:p2' } });
    expect(t.herdr.closed).toEqual([]);
    await t.host.waitFor(() => t.herdr.closed.length === 1);
    expect(t.herdr.closed).toEqual(['w1:p2']);
    expect(t.kills).toEqual([]);

    // A crash: the registry file stays; the tab stays (its screen says why).
    const crash = await up();
    crash.p.gone = true;
    crash.herdr.exited.add('w1:p2');
    await crash.host.waitFor(() => crash.host.evs(B).find((e) => e.closed));
    await new Promise((r) => setTimeout(r, 400));
    expect(crash.herdr.closed).toEqual([]);
    expect(bodies(crash.host).some((b) => b.t === 'session.closing')).toBe(false);

    // herdr restarted and gave the tab's terminal id to another pane: a person's shell there is never closed.
    const moved = await up();
    rmSync(join(moved.claudeDir, 'sessions', `${process.pid}.json`));
    const terminal = Object.keys(moved.herdr.terminals)[0]!;
    moved.p.gone = true;
    moved.herdr.terminals = { [terminal]: 'w1:p8' };
    moved.herdr.exited.add('w1:p8');
    moved.herdr.servers = [{ name: 'default', default: true, id: 'srv-2' }];
    moved.herdr.paneProc = { 'w1:p8': { shell: process.pid + 99 } };
    await moved.host.waitFor(() => moved.host.evs(B).find((e) => e.closed));
    await moved.host.waitFor(() => [...moved.rt.journal.closes.values()].find((c) => c.done));
    expect([...moved.rt.journal.closes.values()][0]!.done).toMatchObject({ result: 'kept' });
    expect(moved.herdr.closed).toEqual([]);
    expect(await moved.host.cmd(close(3, 'm1'))).toMatchObject({ ok: false, error: { code: 'pane_unsupported', detail: { reason: 'unproven', pane: 'w1:p8' } } });
    expect(moved.herdr.closed).toEqual([]);
  }, 30_000);

  it('a restart in the middle of a close: before its signal it is given up (nothing ended, a notice); after its signal it is finished once the agent ended (no second signal); a copy of the command gets that answer', async () => {
    const t = await up();
    const tab = [...t.rt.journal.tabs.values()][0]!;
    await t.exec.stop();
    // The previous process stopped right after `close` (fsynced), before its signal.
    const j = Journal.open(join(t.stateDir, 'hosts', HOST_ID, 'journal'));
    j.append({ k: 'close', bid: B, cid: execCid.paneClose('r1'), tab: tab.cid, why: 'archive', by: 'me', pid: process.pid, start: 100 }, true);
    j.close();
    const links = t.host.links.length;
    const again = await startExecutor({ stateDir: t.stateDir, configPath: t.configPath, log: quietLog(t.logs), timers, self: ['/usr/bin/node', '/opt/aio-exec/main.js'], pane: paneRun(t.herdrExec, t.o) });
    cleanup.push(() => again.stop());
    await t.host.waitFor(() => t.host.links.length === links + 1 && t.host.link.frames.find((f) => f.t === 'hello'));
    t.host.send({ t: 'resume', acks: { [B]: Math.max(...t.host.evs(B).map((e) => e.x)) }, racks: {}, bindings: { [B]: 'keep' }, jidKnown: true, syncN: 1 });
    const rt = again.runtimes.get(HOST_ID)!;
    expect(rt.journal.closes.get(execCid.paneClose('r1'))!.done).toMatchObject({ result: 'abandoned' });
    await t.host.waitFor(() => t.host.links.slice(links).flatMap((l) => l.frames).find((f) => f.t === 'ev' && f.e.body.t === 'notice' && String(f.e.body.message).includes('was given up')));
    expect(t.kills).toEqual([]);
    expect(t.herdr.closed).toEqual([]);
    expect(await t.host.cmd(close(3, 'r1'))).toMatchObject({ ok: false, error: { code: 'unknown' } });

    // Stopped after its signal: the agent ended meanwhile; the restarted executor closes its pane once, signals nothing.
    await again.stop();
    const j2 = Journal.open(join(t.stateDir, 'hosts', HOST_ID, 'journal'));
    j2.append({ k: 'close', bid: B, cid: execCid.paneClose('r2'), tab: tab.cid, why: 'archive', by: 'me', pid: process.pid, start: 100 }, true);
    j2.append({ k: 'close.sig', bid: B, cid: execCid.paneClose('r2'), sig: 'SIGTERM' }, true);
    j2.close();
    t.p.gone = true;
    t.herdr.exited.add('w1:p2');
    const links2 = t.host.links.length;
    const third = await startExecutor({ stateDir: t.stateDir, configPath: t.configPath, log: quietLog(t.logs), timers, self: ['/usr/bin/node', '/opt/aio-exec/main.js'], pane: paneRun(t.herdrExec, t.o) });
    cleanup.push(() => third.stop());
    await t.host.waitFor(() => t.host.links.length === links2 + 1 && t.host.link.frames.find((f) => f.t === 'hello'));
    t.host.send({ t: 'resume', acks: { [B]: Math.max(...t.host.evs(B).map((e) => e.x)) }, racks: {}, bindings: { [B]: 'keep' }, jidKnown: true, syncN: 1 });
    await t.host.waitFor(() => t.herdr.closed.length === 1);
    expect(t.herdr.closed).toEqual(['w1:p2']);
    expect(t.kills).toEqual([]);
    const rt3 = third.runtimes.get(HOST_ID)!;
    await t.host.waitFor(() => rt3.journal.closes.get(execCid.paneClose('r2'))!.done);
    expect(await t.host.cmd(close(4, 'r2'))).toMatchObject({ ok: true, value: { state: 'closed' } });
    expect(t.herdr.closed).toHaveLength(1);
  }, 30_000);

  it('aio exec panes clean, with the executor stopped: --dry-run lists only the tabs its journal says it opened and writes nothing; then it closes those whose agent ended, keeps a live one and one not provably its own', async () => {
    const t = await up();
    const ended = await up();
    // A crash in the second: its tab stays (no exit grace), herdr says the pane exited.
    ended.p.gone = true;
    ended.herdr.exited.add('w1:p2');
    await ended.host.waitFor(() => ended.host.evs(B).find((e) => e.closed));
    await ended.exec.stop();
    // A tab of a person's in the same herdr: never listed (no journal record of it).
    ended.herdr.terminals['term-person'] = 'w1:p40';
    const deps = { alive: (pid: number) => pid === process.pid && !ended.p.gone, proc: () => (ended.p.gone ? undefined : { startSec: 100, command: '/usr/local/bin/claude' }) };
    const o = { stateDir: ended.stateDir, hosts: [HOST_ID], herdr: new PaneHerdr({ exec: ended.herdrExec }), claudeConfigDirs: [ended.claudeDir], deps };
    // A torn last record (a crash mid-write): a dry run reads around it and cuts nothing, writes nothing.
    const jdir = join(ended.stateDir, 'hosts', HOST_ID, 'journal');
    const segs = readdirSync(jdir).sort();
    const last = join(jdir, segs.at(-1)!);
    appendFileSync(last, '{"k":"ta');
    const size = statSync(last).size;
    const dry = await cleanPanes({ ...o, dryRun: true });
    expect(dry).toEqual([{ host: HOST_ID, where: 'herdr w1:p2', label: 'Fix the README', state: 'would close' }]);
    expect(ended.herdr.closed).toEqual([]);
    expect(readdirSync(jdir).sort()).toEqual(segs);
    expect(statSync(last).size).toBe(size);
    expect(await cleanPanes({ ...o, dryRun: false })).toEqual([{ host: HOST_ID, where: 'herdr w1:p2', label: 'Fix the README', state: 'closed' }]);
    expect(ended.herdr.closed).toEqual(['w1:p2']);
    expect(await cleanPanes({ ...o, dryRun: true })).toEqual([]);
    // A live agent of agents-io's is never ended by it (its session's close on the host does that).
    await t.exec.stop();
    const live = await cleanPanes({ stateDir: t.stateDir, hosts: [HOST_ID], herdr: new PaneHerdr({ exec: t.herdrExec }), claudeConfigDirs: [t.claudeDir], dryRun: false, deps: { alive: (pid: number) => pid === process.pid, proc: () => ({ startSec: 100, command: '/usr/local/bin/claude' }) } });
    expect(live).toEqual([expect.objectContaining({ where: 'herdr w1:p2', state: 'kept', why: expect.stringContaining('close its session on the host') })]);
    expect(t.herdr.closed).toEqual([]);
    expect(t.kills).toEqual([]);
  }, 20_000);

  it('pane.tabs lists the tabs its journal says it opened with their state now, read only; hello lists pane.close', async () => {
    const t = await up();
    expect((await t.host.hello()).exec?.features).toEqual(['query', 'pane', 'pane.startupPolicy', 'pane.label', 'models', 'respond', 'respond.driven', 'steer.driven', 'past', 'pane.close', 'origin', 'pane.tab', 'listen.line', 'past.info', 'item.diff', 'item.diff.outside', 'item.full', 'workspace', 'acp.history', 'session.activity', 'workspace.checkpoint', 'agent.rpc', 'update', 'update.prestage', 'observe.reliable', 'run.aliases', 'run.settings', 'providers', 'providers.candidates', 'harness.manage', 'run.provider', 'skills', 'run.apply', 'resume.carry']);
    const ask = async (qid: string) => {
      t.host.send({ t: 'q', qid, op: 'pane.tabs', args: {} });
      return (await t.host.waitFor(() => t.host.link.frames.find((f) => f.t === 'qr' && f.qid === qid))).value.tabs;
    };
    expect(await ask('q1')).toEqual([{ bid: B, cid: execCid.open(B, 1, 1), server: 'default', pane: 'w1:p2', label: 'Fix the README', state: 'running', closable: true, current: true, since: expect.any(Number) }]);
    // The clean-up's `tab` never ends a live agent (only its session's close does): refused, nothing signalled or written.
    expect(await t.host.cmd(close(3, 't1', { why: 'clean', tab: execCid.open(B, 1, 1), force: true }))).toMatchObject({ ok: false, error: { code: 'session_busy', message: expect.stringContaining('the clean-up ends none') } });
    expect(t.kills).toEqual([]);
    expect(t.rt.journal.closes.size).toBe(0);
    const verbs = t.herdr.verbs.length;
    t.p.gone = true;
    t.herdr.exited.add('w1:p2');
    await t.host.waitFor(() => t.host.evs(B).find((e) => e.closed));
    expect(await ask('q2')).toEqual([expect.objectContaining({ state: 'exited', closable: true, current: false })]);
    expect(t.herdr.verbs.slice(verbs).filter((v) => v === 'pane close')).toEqual([]);
    // herdr removed the pane by itself: left out and forgotten (journaled `tab.gone`), never asked about again.
    t.herdr.terminals = {};
    expect(await ask('q3')).toEqual([]);
    expect([...t.rt.journal.tabs.values()]).toEqual([]);
    const asked = t.herdr.verbs.length;
    expect(await ask('q4')).toEqual([]);
    expect(t.herdr.verbs.slice(asked)).toEqual([]);
  }, 20_000);

  it('a close that ends nothing is said in the session (a notice after session.closing); a later exit of that agent is an exit, not that close, and gets the exit grace', async () => {
    const t = await up({ ignoreTerm: true });
    expect(await t.host.cmd(close(3, 'g1'))).toMatchObject({ ok: true, value: { state: 'closing' } });
    // It outlives the second wait too: the close gives up (step process), and the session hears so.
    await t.host.waitFor(() => t.rt.journal.closes.get(execCid.paneClose('g1'))!.done);
    expect(t.rt.journal.closes.get(execCid.paneClose('g1'))!.done).toMatchObject({ result: 'failed', step: 'process' });
    await t.host.waitFor(() => bodies(t.host).find((b) => b.t === 'notice' && String((b as { message?: string }).message).includes('gave up')));
    // Later the person ends it cleanly by hand: an exit (its tab closes after the grace), not "closed … (asked by me)".
    rmSync(join(t.claudeDir, 'sessions', `${process.pid}.json`));
    t.p.gone = true;
    t.herdr.exited.add('w1:p2');
    const closed = await t.host.waitFor(() => t.host.evs(B).find((e) => e.closed));
    expect(closed.e.body).toMatchObject({ message: expect.stringContaining('exited') });
    expect(String((closed.e.body as { message?: string }).message)).not.toContain('asked by');
    await t.host.waitFor(() => t.herdr.closed.length === 1);
    expect(t.kills).toEqual([[process.pid, 'SIGTERM']]);
  }, 20_000);

  it('a forced close with no session following the agent still waits for a quiet transcript before SIGKILL, read from the file; a transcript that keeps growing gets none #PL-9', async () => {
    const dir = tmp('aio-close-quiet-');
    const file = join(dir, 't.jsonl');
    writeFileSync(file, '');
    const kills: string[] = [];
    let alive = true;
    const d: CloseDeps = {
      herdr: new PaneHerdr({ exec: async () => ({ ok: true as const, stdout: '' }) }),
      alive: () => alive,
      proc: () => (alive ? { startSec: 100, command: '/usr/local/bin/claude' } : undefined),
      launched: () => true,
      kill: (_pid, sig) => {
        kills.push(sig);
        if (sig === 'SIGKILL') alive = false;
      },
    };
    const tab = { bid: B, cid: 'c', server: 'default', tab: 'w1:t1', pane: 'w1:p2', terminal: 'term-1', pid: 4242, start: 100 };
    const sigs: string[] = [];
    // Growing: no SIGKILL, answered alive.
    const grow = setInterval(() => appendFileSync(file, 'x\n'), 50);
    let last = { size: -1, at: 0 };
    const quiet = (ms: number) => () => {
      const size = statSync(file).size;
      if (size !== last.size) last = { size, at: Date.now() };
      return Date.now() - last.at >= ms;
    };
    try {
      expect(await endProcess(d, tab, { waitMs: 100, pollMs: 20, force: true, quiet: quiet(300), quietMs: 800, sig: (s) => sigs.push(s) })).toBe('alive');
    } finally {
      clearInterval(grow);
    }
    expect(kills).toEqual(['SIGTERM']);
    // Quiet: SIGKILL, journaled first.
    last = { size: -1, at: 0 };
    expect(await endProcess(d, tab, { waitMs: 100, pollMs: 20, force: true, quiet: quiet(300), quietMs: 2000, sig: (s) => sigs.push(s) })).toBe('gone');
    expect(kills).toEqual(['SIGTERM', 'SIGTERM', 'SIGKILL']);
    expect(sigs).toEqual(['SIGTERM', 'SIGTERM', 'SIGKILL']);
  }, 20_000);

  it('at launch (origin: pane): folder-trust auto-answers by default and asks as a request under startupPolicy trust: ask; other startup prompts are surfaced #OV-5 #PL-9', async () => {
    const trustScreen = [
      'Accessing workspace:',
      '/work/project',
      '',
      'Quick safety check: Is this a project you created or one you trust?',
      '',
      '❯ 1. Yes, I trust this folder',
      '  2. No, exit',
      '',
      'Enter to confirm · Esc to cancel',
    ].join('\n');
    let launchedUuid = '';
    let launchedCwd = '';
    let trusted = false;
    // With startupPolicy trust: 'ask', folder-trust opens as an answerable request card.
    const tAsk = await start({
      stub: (st, h) => {
        launchedUuid = flag(st.argv, '--session-id')!;
        launchedCwd = st.cwd;
        h.blocked.add('w1:p2');
        h.screen = () => (trusted ? undefined : trustScreen);
        h.onKey = (_pane, key) => {
          if (key === 'enter' && !trusted) {
            trusted = true;
            h.blocked.delete('w1:p2');
            writeRegistry(st.env.CLAUDE_CONFIG_DIR!, h.shellPid, launchedUuid, launchedCwd);
          }
        };
      },
    });
    const rAsk = await tAsk.host.cmd({ ...paneOpen(1, 1), cwd: tAsk.app, pane: { start: 'now', startupPolicy: { trust: 'ask' } } });
    expect(rAsk).toMatchObject({ ok: true, value: { paneStart: { state: 'waiting' } } });
    expect(trusted).toBe(false);
    expect(tAsk.herdr.keys).toEqual([]);
    const trustCard = bodies(tAsk.host).find((b) => b.t === 'request.opened') as Extract<ExecEv['e']['body'], { t: 'request.opened' }>;
    expect(trustCard).toBeDefined();
    expect(trustCard.allowedDecisions).toEqual(['answer', 'deny']);
    expect(trustCard.title).toContain('Claude Code');
    expect(await tAsk.host.cmd({ cid: execCid.respond(trustCard.requestId), n: 2, op: 'respond', bid: B, gen: 1, he: 1, requestId: trustCard.requestId, decision: { kind: 'answer', answers: { menu: 'Yes, I trust this folder' } } })).toMatchObject({ ok: true });
    await tAsk.host.waitFor(() => bodies(tAsk.host).some((b) => b.t === 'session.bound' && !(b as { observe?: { starting?: boolean } }).observe?.starting));
    expect(trusted).toBe(true);
    expect(tAsk.herdr.keys).toEqual([{ pane: 'w1:p2', keys: ['enter'] }]);

    // By default (no startupPolicy), folder-trust is answered automatically without surfacing a card.
    trusted = false;
    const t = await start({
      stub: (st, h) => {
        launchedUuid = flag(st.argv, '--session-id')!;
        launchedCwd = st.cwd;
        h.blocked.add('w1:p2');
        h.screen = () => (trusted ? undefined : trustScreen);
        h.onKey = (_pane, key) => {
          if (key === 'enter' && !trusted) {
            trusted = true;
            h.blocked.delete('w1:p2');
            writeRegistry(st.env.CLAUDE_CONFIG_DIR!, h.shellPid, launchedUuid, launchedCwd);
          }
        };
      },
    });
    const r = await t.host.cmd({ ...paneOpen(1, 1), cwd: t.app, pane: { start: 'now' } });
    expect(r).toMatchObject({ ok: true, value: { paneStart: { state: 'started' } } });
    expect(trusted).toBe(true);
    expect(t.herdr.keys).toEqual([{ pane: 'w1:p2', keys: ['enter'] }]);
    // No folder-trust request was surfaced to the user.
    expect(bodies(t.host).filter((b) => b.t === 'request.opened')).toEqual([]);

    // Non-trust startup prompt (e.g. a sign-in / unrecognised screen) is NOT auto-answered: surfaced with its screen lines.
    const t2 = await start({
      stub: (_st, h) => {
        h.blocked.add('w1:p2');
        h.screen = () => ['Sign in required', '─'.repeat(50), 'Visit https://example.test/auth to continue'].join('\n');
      },
    });
    const r2 = await t2.host.cmd({ ...paneOpen(1, 1), cwd: t2.app, pane: { start: 'now' } });
    expect(r2).toMatchObject({ ok: true, value: { paneStart: { state: 'waiting' } } });
    expect(t2.herdr.keys).toEqual([]);
    const req = bodies(t2.host).find((b) => b.t === 'request.opened') as { questions?: { text: string }[]; allowedDecisions: string[] } | undefined;
    expect(req).toBeDefined();
    expect(req!.allowedDecisions).toEqual([]);
    expect(req!.questions![0]!.text).toContain('Visit https://example.test/auth to continue');
  }, 20_000);

  it('launchAutoPolicy, scripted Claude startup chain (theme -> api_key -> security_notes -> trust -> bypass -> idle), ambient/unrequested high-risk cards after bound, login terminal card, fresh-read readiness gate, and runtime unrecognized dialog #OV-5 #OV-10 #PL-9 #RQ-6', async () => {
    const rule = '─'.repeat(80);
    const fence = '╌'.repeat(80);
    const themeScreen = ['Welcome', " Let's get started.", ' Choose the text style that looks best with your terminal', '     Auto (match terminal)', ' ❯ ✔ Dark mode', '     Light mode', ` ${fence}`, '  1  function greet() {}', ` ${fence}`, '  Syntax theme: Monokai Extended (ctrl+t to disable)'].join('\n');
    const apiKeyScreen = (cur: 1 | 2) => ['  Detected a custom API key in your environment', '  ANTHROPIC_API_KEY: sk-ant-...0000', '  Do you want to use this API key?', `${cur === 1 ? '  ❯ ' : '    '}Yes`, `${cur === 2 ? '  ❯ ' : '    '}No (recommended)`, '  Enter to confirm · Esc to cancel'].join('\n');
    const secNotesScreen = [' Security notes:', ' 1. Claude can make mistakes.', ' Press Enter to continue…'].join('\n');
    const trustScreen = [' Accessing workspace:', ' /workspace/app', ' Do you trust the files in this folder?', ' ❯ 1. Yes, I trust this folder', '   2. No, exit', ' Enter to confirm · Esc to cancel'].join('\n');
    const bypassScreen = (cur: 1 | 2) => [rule, '  WARNING: Claude Code running in Bypass Permissions mode', '  Proceed with caution.', `${cur === 1 ? '  ❯ ' : '    '}No, exit`, `${cur === 2 ? '  ❯ ' : '    '}Yes, I accept`, '  Enter to confirm · Esc to cancel'].join('\n');
    const loginScreen = [' Claude Code can be used with your Claude subscription.', ' Select login method:', ' ❯ 1. Claude account with subscription', '   2. Anthropic Console account'].join('\n');

    // Pure launchAutoPolicy assertions.
    expect(launchAutoPolicy(readMenu('claude-code', loginScreen)!, { permissionMode: 'bypassPermissions', injectedApiKey: true })).toEqual({ action: 'terminal' });
    expect(launchAutoPolicy(readMenu('claude-code', themeScreen)!, {})).toEqual({ action: 'auto', targetOption: 2 });
    expect(launchAutoPolicy(readMenu('claude-code', secNotesScreen)!, {})).toEqual({ action: 'auto', targetOption: 1 });
    expect(launchAutoPolicy(readMenu('claude-code', trustScreen)!, {})).toEqual({ action: 'auto', targetOption: 1 });
    expect(launchAutoPolicy(readMenu('claude-code', trustScreen)!, { cwd: '/workspace/app', policy: { trust: 'ask' } })).toEqual({ action: 'request' });
    expect(launchAutoPolicy(readMenu('claude-code', trustScreen)!, { cwd: '/workspace/app', policy: { trustRoots: ['/workspace'] } })).toEqual({ action: 'auto', targetOption: 1 });
    expect(launchAutoPolicy(readMenu('claude-code', trustScreen)!, { cwd: '/elsewhere/app', policy: { trustRoots: ['/workspace'] } })).toEqual({ action: 'request' });
    expect(launchAutoPolicy(readMenu('claude-code', trustScreen)!, { cwd: '/elsewhere/app', policy: { trust: 'auto' } })).toEqual({ action: 'auto', targetOption: 1 });
    expect(launchAutoPolicy(readMenu('claude-code', apiKeyScreen(2))!, { injectedApiKey: true })).toEqual({ action: 'auto', targetOption: 1 });
    expect(launchAutoPolicy(readMenu('claude-code', apiKeyScreen(2))!, { injectedApiKey: false })).toEqual({ action: 'request' });
    expect(launchAutoPolicy(readMenu('claude-code', bypassScreen(1))!, { permissionMode: 'bypassPermissions' })).toEqual({ action: 'auto', targetOption: 2 });
    expect(launchAutoPolicy(readMenu('claude-code', bypassScreen(1))!, { permissionMode: 'default' })).toEqual({ action: 'request' });
    expect(launchAutoPolicy(readMenu('claude-code', bypassScreen(1))!, { permissionMode: 'bypassPermissions', isolatedPosture: true })).toEqual({ action: 'request' });

    // 1. Full policy-implied startup chain + fresh-read readiness gate (registry().ours true while dialog still showing!).
    let step: 'theme' | 'api_key' | 'sec_notes' | 'trust' | 'bypass' | 'idle' = 'theme';
    let akCur: 1 | 2 = 2;
    let bpCur: 1 | 2 = 1;
    let launchedUuid = '';
    let launchedCwd = '';
    let launchedDir = '';
    const t1 = await start({
      stub: (st, h) => {
        launchedUuid = flag(st.argv, '--session-id')!;
        launchedCwd = st.cwd;
        launchedDir = st.env.CLAUDE_CONFIG_DIR!;
        // Registry exists BEFORE dialogs finish (tests the fresh-read readiness gate!).
        writeRegistry(launchedDir, h.shellPid, launchedUuid, launchedCwd);
        h.screen = () =>
          step === 'theme'
            ? themeScreen
            : step === 'api_key'
              ? apiKeyScreen(akCur)
              : step === 'sec_notes'
                ? secNotesScreen
                : step === 'trust'
                  ? trustScreen
                  : step === 'bypass'
                    ? bypassScreen(bpCur)
                    : undefined;
        h.onKey = (_p, key) => {
          if (step === 'theme' && key === 'enter') step = 'api_key';
          else if (step === 'api_key') {
            if (key === 'up') akCur = 1;
            else if (key === 'enter' && akCur === 1) step = 'sec_notes';
          } else if (step === 'sec_notes' && key === 'enter') step = 'trust';
          else if (step === 'trust' && key === 'enter') step = 'bypass';
          else if (step === 'bypass') {
            if (key === 'down') bpCur = 2;
            else if (key === 'enter' && bpCur === 2) step = 'idle';
          }
        };
      },
    });
    // Use `bypass` profile -> all 5 prompts auto-advance without surfacing any card; readiness waits until `step === 'idle'`.
    await t1.host.cmd({ ...paneOpen(1, 1, { run: { ...run, profile: 'bypass' } }), cwd: t1.app, pane: { start: 'now' } });
    expect(step).toBe('idle');
    expect(bodies(t1.host).filter((b) => b.t === 'request.opened')).toEqual([]);
    expect(t1.herdr.keys.map((k) => k.keys[0])).toEqual(['enter', 'up', 'enter', 'enter', 'enter', 'down', 'enter']);
    const readyBound = bodies(t1.host).find((b) => b.t === 'session.bound') as { observe: Record<string, unknown> };
    expect(readyBound.observe).toMatchObject({ input: 'pane', answers: 'screen' });
    // Now first typed input lands cleanly on the empty idle box!
    t1.herdr.onEnter = (_p, text) => writeTurn(launchedDir, launchedCwd, launchedUuid, text, `echo: ${text}`, { n: 1 });
    expect(await t1.host.cmd(turn(2, 'turn_1', 'ready now'))).toMatchObject({ ok: true, value: { state: 'accepted' } });
    await t1.host.waitFor(() => bodies(t1.host).find((b) => b.t === 'turn.completed' && b.turnId === 'turn_1'));

    // Runtime unrecognized dialog (checkbox multi-select) WITHOUT herdrBlocked surfaces as choiceless request!
    step = 'idle';
    let runtimeDialog = true;
    t1.herdr.screen = () => (runtimeDialog ? ['Question', rule, '', 'Question 1/1: Select modules', '', '❯ 1. [ ] Core', '  2. [ ] CLI', '', '  ↑/↓ Navigate · space Toggle'].join('\n') : undefined);
    const rtBlocked = await t1.host.waitFor(() => bodies(t1.host).find((b) => b.t === 'request.opened'));
    expect(rtBlocked).toMatchObject({ kind: 'question', allowedDecisions: [] });
    expect((rtBlocked as { questions: { text: string }[] }).questions[0]!.text).toContain('Select modules');
    runtimeDialog = false;
    await t1.host.waitFor(() => bodies(t1.host).find((b) => b.t === 'request.resolved'));

    // 2. Ambient API key (injectedApiKey: false) -> card -> followed by auto-answered trust prompt (proving launchAutoPolicy beats PaneCards even after waiting=true!) -> unrequested bypass_warning (permissionMode: 'default') opens as high-risk card AFTER session.bound (zero 30s wait!).
    let step2: 'api_key' | 'trust' | 'bypass' | 'idle' = 'api_key';
    const t2 = await start({
      claudeEnv: {},
      startTimeoutMs: 30_000,
      stub: (st, h) => {
        const id = flag(st.argv, '--session-id')!;
        const cdir = st.env.CLAUDE_CONFIG_DIR!;
        h.screen = () => (step2 === 'api_key' ? apiKeyScreen(2) : step2 === 'trust' ? trustScreen : step2 === 'bypass' ? bypassScreen(1) : undefined);
        h.onKey = (_p, key) => {
          if (step2 === 'api_key' && (key === 'enter' || key === 'escape')) step2 = 'trust';
          else if (step2 === 'trust' && key === 'enter') step2 = 'bypass';
          else if (step2 === 'bypass' && (key === 'enter' || key === 'escape')) {
            step2 = 'idle';
            writeRegistry(cdir, h.shellPid, id, st.cwd);
          }
        };
      },
    });
    const opened2 = await t2.host.cmd({ ...paneOpen(1, 1), cwd: t2.app, pane: { start: 'now' } });
    expect(opened2).toMatchObject({ ok: true, value: { paneStart: { state: 'waiting' } } });
    const evs2 = bodies(t2.host);
    const boundIdx2 = evs2.findIndex((b) => b.t === 'session.bound');
    const akReqIdx = evs2.findIndex((b) => b.t === 'request.opened');
    expect(boundIdx2).toBeGreaterThanOrEqual(0);
    expect(akReqIdx).toBeGreaterThan(boundIdx2);
    const akCard = evs2[akReqIdx] as Extract<ExecEv['e']['body'], { t: 'request.opened' }>;
    expect(akCard).toMatchObject({ kind: 'question', risk: { elevated: true } });
    expect(classifyRequestRisk(akCard)).toBe('high');
    // Answer ambient API key via card -> folder trust is auto-answered without surfacing a card -> unrequested bypass warning opens as high-risk card next!
    expect(await t2.host.cmd({ cid: execCid.respond(akCard.requestId), n: 2, op: 'respond', bid: B, gen: 1, he: 1, requestId: akCard.requestId, decision: { kind: 'answer', answers: { menu: 'No (recommended)' } } })).toMatchObject({ ok: true });
    const bpCard = (await t2.host.waitFor(() => bodies(t2.host).filter((b) => b.t === 'request.opened')[1])) as Extract<ExecEv['e']['body'], { t: 'request.opened' }>;
    expect(bpCard).toMatchObject({ kind: 'question', risk: { elevated: true } });
    expect(classifyRequestRisk(bpCard)).toBe('high');
    expect(bodies(t2.host).filter((b) => b.t === 'request.opened').every((b) => !(b as { title: string }).title.includes('trust this folder'))).toBe(true);

    // 3. claude-login-method opens immediately as choiceless terminal card (`allowedDecisions: []`) AFTER session.bound!
    const t3 = await start({
      startTimeoutMs: 30_000,
      stub: (_st, h) => {
        h.screen = () => loginScreen;
      },
    });
    const opened3 = await t3.host.cmd({ ...paneOpen(1, 1), cwd: t3.app, pane: { start: 'now' } });
    expect(opened3).toMatchObject({ ok: true, value: { paneStart: { state: 'waiting' } } });
    const evs3 = bodies(t3.host);
    const boundIdx3 = evs3.findIndex((b) => b.t === 'session.bound');
    const loginIdx3 = evs3.findIndex((b) => b.t === 'request.opened');
    expect(boundIdx3).toBeGreaterThanOrEqual(0);
    expect(loginIdx3).toBeGreaterThan(boundIdx3);
    expect(evs3[loginIdx3]).toMatchObject({ kind: 'question', allowedDecisions: [], allowAlways: false, defaultDeny: false, title: expect.stringContaining('needs you at the terminal in herdr w1:p2') });
    expect(t3.herdr.keys).toEqual([]);

    // 3b. Host without `respond` feature (`!takesCards()`) surfaces startup menu as choiceless request immediately (no 30s wait, no per-tick open/close flapping!).
    const t3b = await start({
      startTimeoutMs: 30_000,
      hostFeatures: [],
      stub: (_st, h) => {
        h.screen = () => loginScreen;
      },
    });
    const opened3b = await t3b.host.cmd({ ...paneOpen(1, 1), cwd: t3b.app, pane: { start: 'now' } });
    expect(opened3b).toMatchObject({ ok: true, value: { paneStart: { state: 'waiting' } } });
    await new Promise((r) => setTimeout(r, 250));
    const evs3b = bodies(t3b.host);
    expect(evs3b.filter((b) => b.t === 'request.opened')).toHaveLength(1);
    expect(evs3b.filter((b) => b.t === 'request.resolved')).toHaveLength(0);
    expect(evs3b.find((b) => b.t === 'request.opened')).toMatchObject({ kind: 'question', allowedDecisions: [] });

    // 4. PaneHerdr extracts workspaceLabel & tabLabel in tabCreate/panes (no new verbs) and paneWhere formats them cleanly.
    const srv = { name: 'default', isDefault: true };
    expect(paneWhere(srv, 'w1:p1')).toBe('herdr w1:p1');
    expect(paneWhere(srv, 'w1:p1', { workspaceLabel: 'workspace', tabLabel: 'tab' })).toBe('herdr w1:p1 (workspace › tab)');
    const labelHerdr = new PaneHerdr({
      exec: async (_p, argv) => {
        if (argv[0] === 'tab') return { ok: true, stdout: JSON.stringify({ result: { tab: { tab_id: 't1', label: 'API\x07', workspace_label: 'Backend' }, root_pane: { pane_id: 'w1:p8', terminal_id: 'tm-8' } } }) };
        if (argv[0] === 'pane' && argv[1] === 'list') return { ok: true, stdout: JSON.stringify({ result: { panes: [{ pane_id: 'w1:p8', terminal_id: 'tm-8', workspace_label: 'Backend', tab_label: 'API' }] } }) };
        return { ok: true, stdout: '{}' };
      },
    });
    expect(await labelHerdr.tabCreate(srv, { cwd: '/w', label: 'API' })).toEqual({ ok: true, tab: { tab: 't1', pane: 'w1:p8', terminal: 'tm-8', workspaceLabel: 'Backend', tabLabel: 'API' } });
    expect(await labelHerdr.panes(srv)).toEqual([{ pane: 'w1:p8', terminal: 'tm-8', workspaceLabel: 'Backend', tabLabel: 'API' }]);
  }, 30_000);

  it('pane binding respond with esid never dispatches to terminal key-presser when proxy request is gone or evicted #CP-1 #HX-11', async () => {
    const t = await start();
    const opened = (await t.host.cmd(paneOpen(1, 1))) as { value: { esid: string } };
    const esid = opened.value.esid;
    await t.host.cmd(turn(2, 'turn_1', 'hi'));
    await t.host.waitFor(() => bodies(t.host).find((b) => b.t === 'turn.completed'));

    // Rebind on live pane without proxy requests -> returns `openRequests: []`.
    expect(await t.host.cmd(paneOpen(3, 2, { esid }))).toMatchObject({ ok: true, value: { esid, mode: 'rebound', hosting: 'pane', openRequests: [] } });

    // Simulate a queued proxy respond (`c.esid !== undefined`) arriving when credProxy is absent or no longer owns the request.
    const rt = t.exec.runtimes.get(HOST_ID)!;
    const live = (rt as unknown as { live: Map<string, { answeredRequests: Set<string> }> }).live.get(B)!;
    live.answeredRequests.add('cred:req_answered:1234');

    const keysBefore = t.herdr.keys.length;
    const noticesBefore = bodies(t.host).filter((b) => b.t === 'notice').length;

    expect(
      await t.host.cmd({
        cid: execCid.respond('cred:req_answered:1234', 'turn_1'),
        n: 4,
        op: 'respond',
        bid: B,
        gen: 2,
        esid,
        he: 1,
        requestId: 'cred:req_answered:1234',
        decision: { kind: 'allow_once' },
      }),
    ).toMatchObject({ ok: true, value: { state: 'already_resolved' } });

    expect(
      await t.host.cmd({
        cid: execCid.respond('cred:req_missing:5678', 'turn_1'),
        n: 5,
        op: 'respond',
        bid: B,
        gen: 2,
        esid,
        he: 1,
        requestId: 'cred:req_missing:5678',
        decision: { kind: 'allow_once' },
      }),
    ).toMatchObject({ ok: false, error: { code: 'unknown_request' } });

    expect(t.herdr.keys).toHaveLength(keysBefore);
    expect(bodies(t.host).filter((b) => b.t === 'notice')).toHaveLength(noticesBefore);
  }, 20_000);
});

describe('a conversation switch in a Codex tab (decision 68) #PL-9', () => {
  it.each([false, true])('herdr reports another rollout for its pane (/new, /resume): Codex type-ahead with input=%s leaves the original turn open until conversation_cleared #IN-11', async (writable) => {
    const home = tmp('aio-pane-codex-');
    const dir = join(home, 'sessions', '2026', '12', '11');
    mkdirSync(dir, { recursive: true });
    const rollout = (id: string) => {
      const path = join(dir, `rollout-2026-12-11T00-00-00-${id}.jsonl`);
      writeFileSync(path, JSON.stringify({ timestamp: new Date().toISOString(), type: 'session_meta', payload: { id, cwd: home, originator: 'codex_cli_rs', cli_version: '0.174.0' } }) + '\n');
      return path;
    };
    const a = randomUUID();
    const b = randomUUID();
    const pathA = rollout(a);
    let current = pathA;
    const f = fakeHerdr({ agents: () => [{ pane_id: 'w1:p2', agent: 'codex', agent_status: 'working', agent_session: { kind: 'path', value: current, agent: 'codex' } }] });
    const ended: unknown[] = [];
    const harness = new PaneHarness('pane:codex', {
      settings: { herdr: 'auto', kinds: ['codex'], startTimeoutMs: 1000, default: 'headless', codexHomes: [home], closeExitedMs: false, closeWaitMs: 1000, closeIdleMs: false, maxOpenTabs: false },
      herdr: new PaneHerdr({ exec: f.exec }),
      launcher: {} as LaunchServer,
      env: {},
      alive: () => true,
      held: async () => [],
      pace: { pollMs: 20, shellMs: 400, reportMs: 3000, herdrMs: 20, runningMs: 20, idleMs: 40, moveMs: 40 },
    });
    cleanup.push(() => harness.dispose());
    const instance = { name: 'codex', kind: 'codex', env: {}, profiles: {}, options: {}, run: {}, launch: { codexHome: home }, module: {} as never, adapter: () => harness } as unknown as Instance;
    const s = await harness.open({
      sessionKey: 'b_codexswitch',
      generation: 1,
      cwd: home,
      run: { harness: 'codex', model: '', profile: 'default' },
      options: { [PANE_OPTION]: { ...(writable ? { input: { step: () => undefined } } : {}), pane: { start: 'turn' }, instance, hooks: { tab: () => undefined, tabDone: () => undefined, launch: () => undefined, ended: (how: string, info: unknown) => void ended.push([how, info]) }, follow: { nativeId: a, pid: process.pid, startSec: 100, server: 'default', pane: 'w1:p2' } } },
    });
    const got: HarnessEvent['body'][] = [];
    const reading = (async () => {
      for await (const e of s.events) got.push(e.body);
    })();
    const until = async (ok: () => unknown, ms = 5000) => {
      const end = Date.now() + ms;
      while (!ok()) {
        if (Date.now() > end) throw new Error(`timed out: ${JSON.stringify(got)}`);
        await new Promise((r) => setTimeout(r, 10));
      }
    };
    await until(() => got.find((x) => x.t === 'session.bound'));
    // A turn starts in A and is still running.
    const ts = new Date().toISOString();
    appendFileSync(pathA, [{ timestamp: ts, type: 'event_msg', payload: { type: 'task_started', turn_id: 'cx_1', turn_attribution: { turn_trigger: 'user' } } }, { timestamp: ts, type: 'event_msg', payload: { type: 'item_completed', turn_id: 'cx_1', item: { type: 'UserMessage', id: 'u_1', content: [{ type: 'text', text: 'by hand' }] } } }].map((l) => JSON.stringify(l)).join('\n') + '\n');
    await until(() => got.find((x) => x.t === 'turn.started'));
    const bound = got.findLast(event => event.t === 'session.bound');
    expect(bound?.observe?.typeAhead).toBe(writable ? true : undefined);
    if (writable) {
      f.state.screen = pane => `• Working (3s • esc to interrupt)\n› ${f.state.boxes[pane] ?? 'Ask Codex to do anything'}\n  sample-model · ~/workspace`;
      f.state.onKey = pane => appendFileSync(pathA, JSON.stringify({ type: 'event_msg', payload: { type: 'item_completed', turn_id: 'cx_1', item: { type: 'UserMessage', id: 'u_2', content: [{ type: 'text', text: f.state.boxes[pane] }] } } }) + '\n');
      await s.startTurn('ahead', [input('in_2', 'Also check this')]);
      await until(() => got.some(event => event.t === 'turn.completed'));
      expect(got.filter(event => event.t === 'input.consumed')).toEqual([{ t: 'input.consumed', inputIds: ['in_2'], turnId: 'ahead' }]);
      expect(got.filter(event => event.t === 'turn.completed')).toEqual([{ t: 'turn.completed', turnId: 'ahead', status: 'completed' }]);
      expect(got.filter(event => event.t === 'item.completed' && event.item.type === 'user_message')).toHaveLength(1);
      expect(f.state.keys).toEqual([{ pane: 'w1:p2', keys: ['enter'] }]);
    }
    // /new: herdr reports the pane's new rollout B, which holds its own turn.
    const pathB = rollout(b);
    appendFileSync(pathB, JSON.stringify({ timestamp: ts, type: 'event_msg', payload: { type: 'item_completed', turn_id: 'cx_9', item: { type: 'AgentMessage', id: 'a_9', phase: 'final_answer', content: [{ type: 'text', text: 'on B' }] } } }) + '\n');
    current = pathB;
    await reading;
    expect(got).toContainEqual(expect.objectContaining({ t: 'turn.completed', status: 'interrupted', error: expect.objectContaining({ code: 'conversation_cleared' }) }));
    expect(got.at(-1)).toEqual({ t: 'notice', code: 'other', message: `switched to conversation ${b}: this session ended and its history is kept` });
    expect(ended).toEqual([['switched', { newNativeId: b }]]);
    expect(JSON.stringify(got)).not.toContain('on B');
  });
});

describe('owned pane title', () => {
  it('opens neutral, reports a late genuine harness title, mirrors once through the link and keeps manual precedence across executor restart', async () => {
    let path = '';
    let native = '';
    const t = await start({
      alive: pid => pid === process.pid,
      proc: () => ({ startSec: 123, command: '/opt/bin/claude' }),
      herdr: { paneTabs: { 'w1:p2': 'w1:t3' }, servers: [{ name: 'work', default: false, id: 'server-1' }] },
      stub: (launch, state) => {
        native = flag(launch.argv, '--session-id')!;
        const dir = launch.env.CLAUDE_CONFIG_DIR!;
        writeRegistry(dir, state.shellPid, native, launch.cwd);
        path = writeTurn(dir, launch.cwd, native, launch.argv.at(-1)!, 'body never used as a name');
      },
    });
    const cmd = { ...paneOpen(1, 1), cwd: t.app, pane: { start: 'turn', server: 'work' } };
    expect(await t.host.cmd(cmd)).toMatchObject({ ok: true });
    expect(t.herdr.tabs[0]).toMatchObject({ label: 'Untitled', server: 'work' });
    expect(await t.host.cmd(turn(2, 'turn_1', 'Fix slow navigation'))).toMatchObject({ ok: true });
    await t.host.waitFor(() => bodies(t.host).some(e => e.t === 'turn.completed'));
    const tab = [...t.exec.runtimes.get(HOST_ID)!.journal.tabs.values()][0]!;
    expect(tab.labelId).toBeTruthy();
    const labelId = tab.labelId!;
    expect(bodies(t.host)).toContainEqual(expect.objectContaining({ t: 'session.bound', nativeId: native, observe: expect.objectContaining({ labelId }) }));
    const change = { t: 'pane.label' as const, bid: B, labelId, server: 'work', pane: 'w1:p2', seq: 1, label: 'Fix slow navigation' };
    t.host.send({ ...change, labelId: 'old-tab', seq: 99 });
    t.host.send({ ...change, server: 'default', seq: 99 });
    t.host.send({ ...change, pane: 'w1:p9', seq: 99 });
    t.host.send(change);
    await t.host.waitFor(() => tab.labelSeq === 1);
    expect(t.herdr.tabs[0]?.label).toBe(change.label);
    appendFileSync(path, [
      { type: 'summary', summary: 'private context', sessionId: native },
      { type: 'custom-title', customTitle: 'another conversation', sessionId: 'unrelated' },
      { type: 'ai-title', aiTitle: '⠇ Working…', sessionId: native },
      { type: 'ai-title', aiTitle: 'Navigation work', sessionId: native },
      { type: 'custom-title', customTitle: 'Navigation latency', sessionId: native },
    ].map(row => JSON.stringify(row)).join('\n') + '\n');
    const report = await t.host.waitFor(() => bodies(t.host).find(e => e.t === 'session.ready' && e.nativeTitle));
    expect(report).toMatchObject({ nativeId: native, nativeTitle: { labelId, title: 'Navigation latency' } });
    t.host.send({ ...change, seq: 2, label: 'Navigation latency' });
    await t.host.waitFor(() => tab.labelSeq === 2);
    const again = await restartExec(t);
    const currentTab = [...again.runtimes.get(HOST_ID)!.journal.tabs.values()][0]!;
    expect(currentTab).toMatchObject({ labelSeq: 2, labelId, label: 'Navigation latency' });
    await t.host.waitFor(() => t.host.link.frames.some(f => f.t === 'ev' && f.e?.body?.t === 'session.bound'));
    t.host.send(change);
    t.host.send({ ...change, seq: 2, label: 'Duplicate' });
    t.host.send({ ...change, seq: 3, label: 'My name' });
    await t.host.waitFor(() => currentTab.labelSeq === 3);
    expect(t.herdr.tabs[0]?.label).toBe('My name');
    expect(t.herdr.verbs.filter(v => v === 'tab rename')).toHaveLength(3);
    t.herdr.tabs[0]!.label = 'External name';
    t.host.send({ ...change, seq: 4, label: 'Do not replace' });
    await t.host.waitFor(() => currentTab.labelId === undefined);
    expect(t.herdr.tabs[0]?.label).toBe('External name');
    expect(t.herdr.verbs.filter(v => v === 'tab rename')).toHaveLength(3);
  }, 25_000);
});
