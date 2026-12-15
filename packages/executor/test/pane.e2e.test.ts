import type { ChildProcess } from 'node:child_process';
import { appendFileSync, chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { SessionEvent, SessionInfo } from '@agents-io/protocol';
import { stopOwnHoldDaemon } from '@agents-io/harness-claude-code';
import { privateHomesEnv, spawnTracked, stopTracked, trackPid } from '@agents-io/testkit';
import { ask } from '../../../harness/remote/src/feature.js';
import { freePort } from './fault-proxy.js';
import { loader, root, tmp } from './helpers.js';

/*
 * An agent in a new herdr tab on another machine, step 1a (docs/design/session-placement §5.6;
 * INVARIANTS PL-9, PL-2), with the daemon (`aio serve` with the `executors` module) and `aio-exec`
 * as two processes from source, over loopback, and a fake `herdr` (test/fixtures/pane/herdr.mjs:
 * its tabs run a fake shell; never the machine's own herdr) and a stand-in `claude`
 * (claude-stub.mjs) that writes a transcript the observe parser reads. As a person would:
 * `aio new --on box-a --cwd <dir> --model instance:claude --pane "hi"` opens one tab there, whose
 * shell becomes the launcher and then the stub, started with the executor's session id and the
 * instance's model, in the executor's environment; the turn shows in the host's log, placement
 * reports the pane. Typed input from the host (step 2) goes into the pane (bracketed paste, Enter
 * after the exact-box check) and its turn answers there. Then each refusal code, the headless
 * fallback, a failed start.
 */

const CLI = join(root, 'packages', 'daemon', 'src', 'cli.ts');
const EXEC = join(root, 'packages', 'executor', 'src', 'main.ts');
const FIX = join(root, 'packages', 'executor', 'test', 'fixtures', 'pane');
const SECRET = 'sk-e2e-pane-secret-0000';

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
  const child = spawnTracked(process.execPath, [...loader, ...args], { cwd: o.cwd, stdio: ['ignore', 'pipe', 'pipe'], env: { ...privateHomesEnv(), AIO_CONFIG: '', AIO_SOCKET: '', ...o.env } });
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

/** A tiny executable that runs a fixture with this Node (the executor runs `herdr` and `claude` by path). */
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

const events = (sessionKey: string): SessionEvent[] =>
  (db.prepare('SELECT json FROM events WHERE session_key = ? ORDER BY seq').all(sessionKey) as { json: string }[]).map((r) => JSON.parse(r.json) as SessionEvent);
const live = async () => {
  const r = await ask(socket, { op: 'list' });
  return r.ok ? (r.value as { name: string; live: boolean }[]).find((m) => m.name === 'box-a') : undefined;
};
const herdr = () =>
  JSON.parse(readFileSync(herdrState, 'utf8')) as {
    running: boolean;
    tabFail?: boolean;
    panes?: { pane: string; cwd: string; label: string; shellPid: number; box?: string }[];
    lines?: { pane: string; line: string }[];
    sent?: { pane: string; text: string }[];
    keys?: { pane: string; keys: string[] }[];
    calls?: string[][];
  };
/** Changes the fake herdr's state under the lock its processes take (the executor polls herdr meanwhile: a write of theirs must not undo this one). */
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
const starts = () => (existsSync(record) ? readFileSync(record, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []) as { argv: string[]; env: Record<string, string | null>; pid: number; cwd: string }[];
const logs = () => `--- daemon ---\n${daemon.out().slice(-3000)}${daemon.err().slice(-3000)}\n--- aio-exec ---\n${exec?.out().slice(-3000) ?? ''}${exec?.err().slice(-3000) ?? ''}\n--- panes ---\n${existsSync(execBase) ? readdirSync(execBase).filter((f) => f.endsWith('.log')).map((f) => readFileSync(join(execBase, f), 'utf8')).join('\n') : ''}`;

beforeAll(async () => {
  dir = tmp('aio-pane-');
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

  // The executor's machine: its own state and config, a Claude Code instance that is the stub, a fake herdr.
  execBase = tmp('aio-pane-exec-');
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
  const configPath = join(execBase, 'config.json');
  writeFileSync(
    configPath,
    JSON.stringify({
      hosts: {},
      harnesses: {
        claude: { use: 'claude-code', executable: claudeBin, configDir: claudeDir, run: { model: 'claude-e2e-model' }, env: { STUB_RECORD: record, E2E_SECRET: SECRET } },
        fake: { use: 'bridge', command: process.execPath, args: [...loader, join(root, 'harness', 'jsonl-bridge', 'test', 'fixtures', 'fake_harness.mjs')] },
      },
      cwdRoots: [work],
      defaultCwd: work,
      // Terminal agents of the machine running the tests are not observed; herdr is the fake.
      observe: { enabled: false, herdrPath: herdrBin },
      pane: { startTimeoutMs: 10_000 },
    }),
  );

  const invite = await cli(['executor', 'invite', 'box-a', '--approved']);
  expect(invite.code, invite.out + invite.err).toBe(0);
  const link = invite.out.split('\n')[0]!;
  exec = start([EXEC, 'join', link, '--state', join(execBase, 'state'), '--config', configPath], { cwd: execBase, env: { FAKE_HERDR_STATE: herdrState } });
  await waitFor('the executor to connect', async () => (await live())?.live === true, 60_000, logs);
}, 120_000);

afterAll(async () => {
  if (record) writeFileSync(`${record}.quit`, '');
  // The panes' processes are the fake herdr's children, detached: each by the pid herdr recorded for it.
  for (const p of existsSync(herdrState ?? '') ? (herdr().panes ?? []) : []) {
    try {
      process.kill(p.shellPid, 'SIGKILL');
    } catch {}
  }
  // The executor first, through its own shutdown path; then the hold daemon its claude-code harness
  // started (detached, outliving it by design). Anything left stops with the file (testkit).
  if (exec) await stopTracked(exec.child, { graceMs: 10_000 });
  if (execBase) {
    const holdState = join(execBase, 'state', 'claude-hold');
    try {
      trackPid((JSON.parse(readFileSync(join(holdState, 'hold.json'), 'utf8')) as { pid?: number }).pid);
    } catch {
      // no record: no hold daemon was started
    }
    stopOwnHoldDaemon(holdState);
  }
  await Promise.all(procs.map((p) => stopTracked(p.child)));
  db?.close();
  // Bounded above the executor's own 10 s grace plus the daemon's: the default 10 s hook timeout is less than the grace it gives.
}, 60_000);

describe('aio new --pane on another machine (session-placement §5, step 1a)', () => {
  it('opens one new tab there running Claude Code on the executor session id and the model, in the executor environment; the turn shows in the host log, placement reports the pane; input from here is typed into it #PL-9 #OV-4', async () => {
    const app = join(work, 'app');
    const r = await cli(['new', '--on', 'box-a', '--cwd', app, '--model', 'instance:claude', '--title', 'Fix the README', '--pane', '--timeout', '90s', 'hi']);
    expect(r.code, r.out + r.err + logs()).toBe(0);
    const [first, ...rest] = r.out.trim().split('\n');
    const key = first!.split(/\s+/)[0]!;
    expect(key).toMatch(/^s:default:[a-z2-7]{12}$/);
    expect(first).toMatch(/ {2}in herdr w1:p2 \(new tab\)$/);
    expect(rest).toContain('echo: hi');

    // One tab, in that directory, labelled; one launch line into it, carrying only the launcher and its id.
    const h = herdr();
    expect(h.panes).toEqual([expect.objectContaining({ pane: 'w1:p2', cwd: realpathSync(app), label: 'Fix the README' })]);
    expect(h.lines).toHaveLength(1);
    expect(h.lines![0]!.line).toMatch(/^ exec \S+\/aio-launch l_[a-z2-7]{26}$/);
    expect(h.calls!.map((c) => c.filter((a) => !a.startsWith(' exec')).slice(0, 2).join(' '))).toEqual(expect.arrayContaining(['session list', 'tab create', 'pane process-info', 'pane run']));
    for (const c of h.calls!) {
      // Besides herdr's own integration in the harness homes at start (`integration status` / `install`, no tab or pane).
      expect(c.slice(0, 2).join(' ')).toMatch(/^(session list|workspace list|tab create|pane process-info|pane run|agent list|pane list|pane read|pane send-text|pane send-keys|integration status|integration install)$/);
      for (const f of ['--env', '--machine', '--remote', '--focus']) expect(c.filter((a) => !a.startsWith(' exec'))).not.toContain(f);
    }

    // The stub: the pane's shell pid (it exec'd into the launcher, then into the harness), the executor's uuid, the model, the prompt.
    const s = starts();
    expect(s).toHaveLength(1);
    const st = s[0]!;
    expect(st.pid).toBe(h.panes![0]!.shellPid);
    expect(st.cwd).toBe(realpathSync(app));
    const uuid = st.argv[st.argv.indexOf('--session-id') + 1]!;
    expect(uuid).toMatch(/^[0-9a-f-]{36}$/);
    // The permission mode the headless adapter would run the agent's profile in (the default agent's is `bypass`).
    const addDirAt = st.argv.indexOf('--add-dir');
    expect(addDirAt).toBeGreaterThan(-1);
    expect(st.argv[addDirAt + 1]).toContain(join(execBase, 'state', 'session-files', 'attachments'));
    expect(st.argv).toEqual([
      '--session-id',
      uuid,
      '--model',
      'claude-e2e-model',
      '--permission-mode',
      'bypassPermissions',
      '--add-dir',
      st.argv[addDirAt + 1]!,
      '--',
      'hi',
    ]);
    // Its environment is the executor's: the instance's key there; what the pane's rc set is not; the terminal's is.
    expect(st.env).toMatchObject({ E2E_SECRET: SECRET, ANTHROPIC_MODEL: null, CLAUDE_CONFIG_DIR: claudeDir, TERM: 'xterm-e2e', HERDR_PANE_ID: 'w1:p2' });

    // The host: the turn in its log, under the host's turn; placement says the pane; the native id is the executor's.
    const evs = events(key);
    const started = evs.find((e) => e.body.t === 'turn.started')!;
    expect(evs).toContainEqual(expect.objectContaining({ turnId: started.turnId, body: expect.objectContaining({ t: 'turn.completed', status: 'completed' }) }));
    expect(evs.find((e) => e.body.t === 'session.bound')!.body).toMatchObject({ observe: { origin: 'pane', input: 'pane', pane: { mux: 'herdr', server: 'default', id: 'w1:p2' } } });
    // The first message was consumed: it is not sent again.
    expect(evs.filter((e) => e.body.t === 'input.consumed')).toHaveLength(1);
    const list = JSON.parse((await cli(['sessions', '--json'])).out) as SessionInfo[];
    const info = list.find((x) => x.sessionKey === key)!;
    expect(info.placement).toMatchObject({ machine: 'box-a', pane: { mux: 'herdr', server: 'default', id: 'w1:p2' }, nativeId: uuid, hosting: 'pane', startedBy: 'host', model: 'instance:claude', modelId: 'claude-e2e-model' });
    expect(info.caps).toMatchObject({ readOnly: false, input: 'limited' });

    // A model's key reached the harness's environment only: not the host's log, the executor's journal, herdr's argv.
    const journal = join(execBase, 'state', 'hosts');
    const files = (d: string): string[] => readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? files(join(d, e.name)) : [join(d, e.name)]));
    for (const f of files(journal)) expect(readFileSync(f, 'utf8'), f).not.toContain(SECRET);
    expect(JSON.stringify(h)).not.toContain(SECRET);
    expect(JSON.stringify(evs)).not.toContain(SECRET);
    expect(daemon.out() + daemon.err() + exec!.out() + exec!.err()).not.toContain(SECRET);

    // Typed input from here goes into the tab (the paste, then Enter) and its answer comes back here.
    const more = await cli(['input', '--config', join(dir, 'aio.config.json'), '--session', key, '--wait', '--timeout', '60s', 'more']);
    expect(more.code, more.out + more.err + logs()).toBe(0);
    expect(more.out).toContain('echo: more');
    expect(herdr().sent).toEqual([{ pane: 'w1:p2', text: '\x1b[200~more\x1b[201~' }]);
    expect(herdr().keys).toEqual([{ pane: 'w1:p2', keys: ['enter'] }]);
    const done = events(key).filter((e) => e.body.t === 'turn.completed');
    expect(done.at(-1)!.body).toMatchObject({ status: 'completed' });
    expect(events(key).filter((e) => e.body.t === 'input.consumed')).toHaveLength(2);
    // Someone typing in the tab: the message waits, nothing typed over it.
    const p = herdr().panes!.map((x) => (x.pane === 'w1:p2' ? { ...x, box: 'their own words' } : x));
    await setHerdr({ panes: p });
    const blocked = await cli(['input', '--config', join(dir, 'aio.config.json'), '--session', key, 'later']);
    expect(blocked.code, blocked.out + blocked.err).toBe(0);
    await waitFor('the refusal', () => events(key).some((e) => e.body.t === 'turn.completed' && (e.body as { error?: { code?: string } }).error?.code === 'agent_blocked'), 30_000, logs);
    expect(herdr().sent).toHaveLength(1);
    expect(herdr().lines).toHaveLength(1);
    expect(herdr().panes).toHaveLength(1);
  }, 150_000);

  it('each refusal of --pane-required exits 65 with its code first, nothing created; --pane runs headless and says why; a tab that fails to open exits 70 after the key #PL-9', async () => {
    const before = (JSON.parse((await cli(['sessions', '--json'])).out) as SessionInfo[]).length;
    const kind = await cli(['new', '--on', 'box-a', '--harness', 'fake', '--pane-required', 'x']);
    expect(kind.code, kind.out + kind.err).toBe(65);
    expect(kind.err).toMatch(/^pane_unsupported: box-a: bridge cannot run in a pane on this machine/);
    await setHerdr({ running: false });
    const down = await cli(['new', '--on', 'box-a', '--model', 'instance:claude', '--pane-required', 'x']);
    expect(down.code, down.out + down.err).toBe(65);
    expect(down.err).toMatch(/^herdr_unavailable: box-a: herdr is not running on this machine/);
    expect((JSON.parse((await cli(['sessions', '--json'])).out) as SessionInfo[]).length).toBe(before);
    // --pane: headless, and why (no message: nothing runs yet).
    const soft = await cli(['new', '--on', 'box-a', '--model', 'instance:claude', '--pane']);
    expect(soft.code, soft.out + soft.err).toBe(0);
    expect(soft.out.split('\n')[0]).toMatch(/ {2}headless \(box-a: herdr is not running on this machine\)$/);
    expect(herdr().panes).toHaveLength(1);

    await setHerdr({ running: true, workspaces: [] });
    // No input yet. Both modes accept an empty server and defer creation until first open.
    for (const mode of ['--pane-required', '--pane']) {
      const pending = await cli(['new', '--on', 'box-a', '--model', 'instance:claude', mode, '--json']);
      expect(pending.code, pending.out + pending.err).toBe(0);
      expect(JSON.parse(pending.out).hosting).toBe('pane');
    }
    expect(herdr().panes).toHaveLength(1);

    await setHerdr({ running: true, workspaces: [{ workspace_id: 'w1', label: 'default' }], tabFail: true });
    const failed = await cli(['new', '--on', 'box-a', '--model', 'instance:claude', '--pane-required', 'x']);
    expect(failed.code, failed.out + failed.err + logs()).toBe(70);
    expect(failed.out).toMatch(/^s:default:[a-z2-7]{12} /);
    expect(failed.err).toMatch(/^pane_start_failed: .*a tab may have opened/);
    expect(herdr().calls!.filter((c) => c[0] === 'tab' && c[1] === 'create')).toHaveLength(2);
    expect(starts()).toHaveLength(1);

    // Non-required `--pane` falls back to headless when `tab create` is refused at start time and starts its turn headless.
    const fallback = await cli(['new', '--on', 'box-a', '--model', 'instance:claude', '--pane', '--detach', 'x']);
    expect(fallback.code, fallback.out + fallback.err + logs()).toBe(0);
    const fbFirst = fallback.out.split('\n')[0]!;
    expect(fbFirst).toMatch(/ {2}headless \(.*herdr refused tab create/);
    const fbKey = fbFirst.split(/\s+/)[0]!;
    await waitFor('fallback headless turn started', () => events(fbKey).some((e) => e.body.t === 'turn.started'), 30_000, logs);
    expect(events(fbKey).some((e) => e.body.t === 'notice' && String((e.body as { message?: string }).message ?? '').includes('started headless'))).toBe(true);
    const fbInfo = (JSON.parse((await cli(['sessions', '--json'])).out) as SessionInfo[]).find((x) => x.sessionKey === fbKey)!;
    expect(fbInfo.placement).toMatchObject({ machine: 'box-a', hosting: 'headless' });
  }, 150_000);

  it('opens the initial workspace shell through the remote adapter on the named server #PL-9', async () => {
    await setHerdr({ running: true, named: 'private-qa', workspaces: [], tabFail: false });
    const before = herdr().panes?.length ?? 0;
    const r = await cli(['new', '--on', 'box-a', '--model', 'instance:claude', '--pane-required', '--pane-server', 'private-qa', '--title', 'First task', 'hello']);
    expect(r.code, r.err + logs()).toBe(0);
    const h = herdr();
    expect(h.panes).toHaveLength(before + 1);
    expect(h.panes!.at(-1)).toMatchObject({ server: 'private-qa', label: 'First task' });
    const calls = h.calls!.filter(c => c[0] === '--session' && c[1] === 'private-qa').map(c => c.slice(2, 4).join(' '));
    expect(calls).toEqual(expect.arrayContaining(['workspace create', 'tab rename', 'pane run']));
    expect(calls).not.toContain('tab create');
  }, 90_000);
});

it('carries a standalone title from the host through the executor and respects an external tab rename #PL-9 #SI-2', async () => {
  await setHerdr({ running: true, workspaces: [{ workspace_id: 'w1' }], tabFail: false });
  const input = 'Fix download timeouts';
  const first = await cli(['new', '--on', 'box-a', '--cwd', join(work, 'app'), '--model', 'instance:claude', '--pane-required', '--timeout', '60s', input]);
  expect(first.code, first.err + logs()).toBe(0);
  const key = first.out.trim().split(/\s+/)[0]!;
  const pane = herdr().panes!.at(-1)!.pane;
  const tab = pane.replace(':p', ':t');
  const label = () => herdr().panes!.find(p => p.pane === pane)!.label;
  const calls = () => herdr().calls!.filter(c => c[0] === 'tab' && c[1] === 'rename' && c[2] === tab);
  const info = async () => (JSON.parse((await cli(['sessions', '--json'])).out) as SessionInfo[]).find(s => s.sessionKey === key)!;
  expect(herdr().calls!.filter(c => c[0] === 'tab' && c[1] === 'create').at(-1)).toContain('Untitled');
  await waitFor('the first question on its own tab', () => label() === input, 10_000, logs);
  const hosted = await info();
  expect(hosted).toMatchObject({ title: input, titleSource: 'first_message' });
  const sessionId = hosted.placement!.nativeId!;
  const folder = starts().at(-1)!.cwd.replace(/[^A-Za-z0-9-]/g, '-');
  const transcript = join(claudeDir, 'projects', folder, sessionId + '.jsonl');
  const native = 'Download reliability';
  appendFileSync(transcript, JSON.stringify({ type: 'ai-title', sessionId, aiTitle: native }) + '\n');
  await waitFor('the late native title on the tab', () => label() === native, 10_000, logs);
  expect(await info()).toMatchObject({ title: native, titleSource: 'native' });
  expect((await cli(['rename', key, 'Personal label'])).code).toBe(0);
  await waitFor('the personal name', () => label() === 'Personal label', 10_000, logs);
  const reads = () => herdr().calls!.filter(c => c[0] === 'tab' && c[1] === 'list').length;
  const before = reads();
  await setHerdr({ panes: herdr().panes!.map(p => p.pane === pane ? { ...p, label: 'Custom in herdr' } : p) });
  expect((await cli(['rename', key, 'Final name'])).code).toBe(0);
  await waitFor('a fresh ownership check', () => reads() > before, 10_000, logs);
  expect(await info()).toMatchObject({ title: 'Final name', titleSource: 'explicit' });
  expect(label()).toBe('Custom in herdr');
  expect(calls().map(c => c[3])).toEqual([input, native, 'Personal label']);
}, 90_000);
