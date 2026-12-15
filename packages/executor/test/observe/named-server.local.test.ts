import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { ancestry, Discovery, type PsRow } from '../../src/observe/discover.js';
import { closePane, type CloseDeps } from '../../src/pane/close.js';
import { PaneHerdr } from '../../src/pane/herdr.js';
import { claudeDir, psText, tmp } from './helpers.js';

const start = 1_790_000_000;
const native = '11111111-1111-4111-8111-111111111111';
const other = '22222222-2222-4222-8222-222222222222';

it('a hand resume can prove only the driven conversation in its own Claude profile and server #RS-10 #OV-2', async ({ onTestFinished }) => {
  const home = tmp(), c = claudeDir(home);
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  const transcript = c.transcript(home, native, [{ type: 'user', message: { content: 'hi' } }]);
  c.transcript(home, other, [{ type: 'user', message: { content: 'other' } }]);
  c.registry(31, { sessionId: native, cwd: home, procStartSec: start });
  c.registry(32, { sessionId: other, cwd: home, procStartSec: start });
  const homes = new Map([[native, { home: c.dir, server: 'work' }]]);
  let startSec = start, secondHint = other;
  const discovery = new Discovery({
    home, cwdRoots: [home], claudeConfigDirs: [], codexHomes: [], agyHomes: [], codexApp: 'off',
    claudePaneHomes: () => homes,
    ps: () => psText([
      { pid: 10, ppid: 1, tty: null, startSec: start - 5, command: 'herdr --session work server' },
      { pid: 31, ppid: 10, startSec, command: `claude --resume ${native}` },
      { pid: 32, ppid: 10, startSec: start, command: `claude --resume ${secondHint}` },
    ]),
    herdrExec: async (_, args) => {
      switch (args.join(' ')) {
        case 'session list --json': return JSON.stringify({ sessions: [{ name: 'work' }] });
        case '--session work agent list': return JSON.stringify({ agents: [{ pane_id: 'w1:p9' }, { pane_id: 'w1:p2' }] });
        case '--session work pane process-info --pane w1:p9': return JSON.stringify({ shell_pid: 31 });
        case '--session work pane process-info --pane w1:p2': return JSON.stringify({ shell_pid: 32 });
      }
    },
  });
  expect(await discovery.scan()).toMatchObject([
    { pid: 31, path: transcript, entry: { nativeId: native, bound: true, where: { server: 'work', pane: 'w1:p9' } } },
    { pid: 32, entry: { bound: false } },
  ]);
  expect(discovery.heldBy('claude-code', native)).toMatchObject([{ pid: 31, agentsIo: false }]);
  homes.get(native)!.server = 'other';
  expect((await discovery.scan()).some((row) => row.entry.bound)).toBe(false);
  homes.get(native)!.server = 'work';
  startSec += 60; // Reused pid. The second process's argv now also claims the id, but its registry disagrees.
  secondHint = native;
  expect((await discovery.scan()).some((row) => row.entry.bound)).toBe(false);
});

it('named herdr lists the launched agy and a hand resume, never the Codex clients spawned by agy #OV-2 #EX-9 #RF-18', async ({ onTestFinished }) => {
  const home = tmp(), project = join(home, 'project'), codex = join(home, 'codex');
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(project);
  const day = join(codex, 'sessions', '2026', '12', '01');
  mkdirSync(day, { recursive: true });
  const rollout = (id: string) => {
    const path = join(day, `rollout-${id}.jsonl`);
    writeFileSync(path, [
      { type: 'session_meta', payload: { id, cwd: project, originator: 'codex_cli_rs' } },
      { type: 'event_msg', payload: { type: 'task_started' } },
    ].map((line) => JSON.stringify(line)).join('\n') + '\n');
    return path;
  };
  const resumed = '33333333-3333-4333-8333-333333333333';
  const nestedFile = rollout(other), resumedFile = rollout(resumed);
  const lookups: number[] = [];
  const discovery = new Discovery({
    home, nativeEnv: { HOME: home }, cwdRoots: [project], claudeConfigDirs: [], codexHomes: [codex], agyHomes: [], codexApp: 'off',
    procStartTicks: () => undefined, input: 'pane',
    ps: () => psText([
      { pid: 4, ppid: 1, tty: null, startSec: start - 2, command: 'node /opt/packages/executor/dist/main.js run' },
      { pid: 10, ppid: 4, tty: null, startSec: start - 1, command: '/opt/bin/herdr --session work server' },
      { pid: 20, ppid: 10, startSec: start, command: `agy --conversation ${native}` },
      // One shares the pane and holds its own rollout. Another gets a new tty and names a session.
      { pid: 21, ppid: 20, startSec: start + 1, command: 'codex' },
      { pid: 22, ppid: 20, startSec: start + 1, command: '/bin/sh -c run-job' },
      { pid: 23, ppid: 22, tty: 'ttys002', startSec: start + 2, command: 'codex resume nested-resume' },
      // A person resumed a former launch in a sibling pane. Its npm wrapper needs the native child's FD.
      { pid: 30, ppid: 10, tty: 'ttys003', startSec: start, command: '-zsh' },
      { pid: 31, ppid: 30, tty: 'ttys003', startSec: start + 3, command: `node /opt/@openai/codex/bin/codex.js resume ${resumed}` },
      { pid: 32, ppid: 31, tty: null, startSec: start + 3, command: '/opt/bin/codex' },
      { pid: 33, ppid: 32, tty: 'ttys004', startSec: start + 4, command: 'claude --resume child-session' },
      // This Codex is below a different harness. Its FD must not reach the wrapper either.
      { pid: 34, ppid: 33, tty: null, startSec: start + 5, command: 'codex' },
    ]),
    launched: () => [
      { server: 'work', id: `agy:${native}`, pid: 20, startSec: start },
      { server: 'work', id: `codex:${resumed}`, pid: 90, startSec: start - 60 },
    ],
    openFiles: (pid) => {
      lookups.push(pid);
      return { cwd: project, files: pid === 21 || pid === 34 ? [nestedFile] : pid === 32 ? [resumedFile] : [] };
    },
    herdrExec: async (_, args) => {
      switch (args.join(' ')) {
        case 'session list --json': return JSON.stringify({ sessions: [{ name: 'work' }] });
        case '--session work agent list': return JSON.stringify({ agents: [
          { pane_id: 'w1:p1', agent: 'agy', agent_status: 'working', agent_session: { kind: 'id', agent: 'agy', value: native }, cwd: project },
          { pane_id: 'w1:p2', agent: 'codex', cwd: project },
        ] });
        case '--session work pane process-info --pane w1:p1': return JSON.stringify({ shell_pid: 20 });
        case '--session work pane process-info --pane w1:p2': return JSON.stringify({ shell_pid: 30 });
        case '--session work workspace list': return JSON.stringify({ workspaces: [] });
        case '--session work tab list': return JSON.stringify({ tabs: [] });
        default: throw new Error(`unexpected herdr call: ${args.join(' ')}`);
      }
    },
  });
  expect(await discovery.scan()).toMatchObject([
    { pid: 20, entry: { kind: 'agy', nativeId: native, bound: true, live: true, state: 'running', where: { server: 'work', pane: 'w1:p1' } } },
    { pid: 31, path: resumedFile, entry: { kind: 'codex', nativeId: resumed, bound: true, live: true, where: { server: 'work', pane: 'w1:p2' } } },
  ]);
  expect(lookups).toEqual([31, 32]);
  expect([...discovery.binder.bound.keys()]).toEqual([`pid:31:${start + 3}`]);
  expect(discovery.heldBy('codex', resumed)).toMatchObject([{ pid: 31, agentsIo: false }]);
  expect(discovery.heldBy('codex', 'nested-resume')).toMatchObject([{ pid: 23, agentsIo: true }]);
  expect(discovery.heldBy('claude-code', 'child-session')).toMatchObject([{ pid: 33, agentsIo: true }]);
  expect(discovery.hiddenHostedOwners().has(`pid:21:${start + 1}`)).toBe(true);
});

function lineage(commands: string[], path?: string) {
  const rows: PsRow[] = commands.map((command, i) => ({ pid: i + 2, ppid: i + 1, tty: i === commands.length - 1 ? 'ttys001' : null, startSec: start + i, command }));
  return ancestry(rows.at(-1)!, new Map(rows.map((row) => [row.pid, row])), path);
}

it('named herdr keeps service descendants under the executor across shells and inner servers #OV-2 #EX-9', () => {
  const server = 'herdr --session work server';
  for (const service of ['node /opt/bin/agy.js', 'codex app-server --managed-daemon', 'agy serve', 'opencode serve', 'aio-hold', 'node /opt/job.js', 'herdr --session inner server']) {
    const chain = [server, 'bash', service, '/bin/sh -c job', 'claude'];
    expect(lineage(['aio-exec', ...chain]).agentsIo, service).toBe(true);
    expect(lineage(['launchd', ...chain]).agentsIo, service).toBe(false);
  }
  expect(lineage(['aio-exec', 'agy', server, 'codex']).agentsIo).toBe(true);
  expect(lineage(['aio-exec', server, 'aio tui', 'codex']).agentsIo).toBe(true);
  expect(lineage(['aio-exec', 'codex']).agentsIo).toBe(true);
});

it('only the executable and server invocation used by the executor exempt a top-level client #OV-9', () => {
  const client = (server: string, path?: string) => lineage(['aio-exec', server, '-zsh', 'env', 'codex'], path);
  const args = '--session home server';
  expect(client(`/opt/bin/herdr ${args}`)).toEqual({ agentsIo: false, parentSame: false, where: { mux: 'herdr' } });
  const path = '/opt/tools with spaces/custom-mux';
  expect(client(`${path} ${args}`, path)).toMatchObject({ agentsIo: false, where: { mux: 'herdr' } });
  expect(client(`/other/custom-mux ${args}`, path).agentsIo).toBe(true);
  for (const command of ['herdr server', 'herdr --session default server', 'herdr --session work agent list', `herdr ${args} extra`, `other ${args}`, `sh -c herdr ${args}`, `/Apps/herdr.app/Contents/helper ${args}`]) {
    expect(client(command).agentsIo, command).toBe(true);
  }
  expect(lineage(['aio tui', `herdr ${args}`, 'codex']).agentsIo).toBe(true);
  expect(lineage(['aio exec run', `herdr ${args}`, 'codex']).agentsIo).toBe(false);
  expect(lineage(['launchd', 'herdr server', 'zsh', 'codex']).agentsIo).toBe(false);
});

it('named herdr checks a cached shell against the current terminal and process, and forgets a complete miss #OV-2 #OV-9', async ({ onTestFinished }) => {
  const home = tmp(), project = join(home, 'project');
  mkdirSync(project);
  onTestFinished(() => rmSync(home, { recursive: true, force: true }));
  let shell: number | undefined, terminal = 'term-1', startSec = start;
  let session = native, server = 'work', cwd = project;
  let missing = false, timeout = false, present = true;
  const calls: string[] = [];
  const discovery = new Discovery({
    home, nativeEnv: { HOME: home }, claudeConfigDirs: [], codexHomes: [], agyHomes: [], codexApp: 'off',
    cwdRoots: [project], openFiles: () => ({ cwd: project, files: [] }), procStartTicks: () => undefined,
    ps: () => psText([
      { pid: 4, ppid: 1, tty: null, startSec: start - 2, command: 'aio-exec' },
      { pid: 10, ppid: 4, tty: null, startSec: start - 1, command: 'herdr --session work server' },
      { pid: 50, ppid: 10, startSec: startSec - 1, command: 'zsh' },
      ...(present ? [{ pid: 51, ppid: 50, startSec, command: 'codex' }] : []),
    ]),
    launched: () => [{ server, id: `codex:${native}`, pid: 51, startSec: start }],
    herdrExec: async (_, argv) => {
      calls.push(argv.join(' '));
      if (timeout) return undefined;
      const p = { pane_id: 'w1:p1', revision: 1, terminal_id: terminal, agent: 'codex', agent_session: { kind: 'id', value: session }, cwd };
      switch (argv.join(' ')) {
        case 'session list --json': return JSON.stringify({ sessions: [{ name: 'work' }] });
        case '--session work agent list': return JSON.stringify({ agents: missing ? [] : [p] });
        case '--session work pane list': return JSON.stringify({ panes: [] });
        case '--session work pane process-info --pane w1:p1': return JSON.stringify({ shell_pid: shell });
        case '--session work workspace list': return JSON.stringify({ workspaces: [] });
        case '--session work tab list': return JSON.stringify({ tabs: [] });
        default: throw new Error(`unexpected herdr call: ${argv.join(' ')}`);
      }
    },
  });
  const scan = async () => {
    calls.length = 0;
    return (await discovery.scan()).map((l) => l.entry);
  };
  const queries = () => calls.filter((c) => c.includes('process-info')).length;
  // A newly created pane can answer before it has a shell, then acquire one at the same revision.
  expect(await scan()).toEqual([]);
  shell = 50;
  expect(await scan()).toMatchObject([{ nativeId: native, bound: true, where: { server: 'work', pane: 'w1:p1' } }]);
  expect(queries()).toBe(1);
  server = 'default';
  expect(await scan()).toEqual([]);
  expect(queries()).toBe(0);
  server = 'work';
  cwd = home;
  expect(await scan()).toEqual([]);
  expect(discovery.outside).toBe(1);
  cwd = project;
  session = other;
  expect((await scan()).some((e) => e.bound && e.nativeId === native)).toBe(false);
  session = native;
  terminal = 'term-2';
  shell = 99;
  expect(await scan()).toEqual([]);
  expect(queries()).toBe(1);
  terminal = 'term-3';
  shell = 50;
  expect(await scan()).toHaveLength(1);
  missing = true;
  expect(await scan()).toEqual([]);
  timeout = true;
  expect(await scan()).toEqual([]);
  timeout = missing = false;
  // Process numbers were recycled with the same terminal, pane number, revision and native id.
  startSec += 60;
  expect(await scan()).toEqual([]);
  expect(queries()).toBe(1);
  present = false;
  expect(await scan()).toEqual([]);
  expect(calls).toEqual([]);
});

it('named herdr cleanup takes fresh ownership evidence and only removes the confirmed exited terminal #PL-9', async () => {
  const target = {
    bid: 'b1', cid: 'c1', server: 'work', serverId: 'work-1', pane: 'w1:p1', tab: 'w1:t1',
    terminal: 'term-1', pid: 51, start, uuid: native,
  };
  let command = 'zsh', startSec = start, shell = 51, instance = 'work-1', exited = false;
  const closed: string[] = [];
  const herdr = new PaneHerdr({ exec: async (_, args) => {
    const ok = (result: unknown) => ({ ok: true as const, stdout: JSON.stringify({ result }) });
    switch (args.join(' ')) {
      case 'session list --json': return ok({ sessions: [{ name: 'default', default: true }, { name: 'work', id: instance }] });
      case '--session work pane list': return ok({ panes: closed.length ? [] : [{ pane_id: 'w1:p1', terminal_id: 'term-1', exited }] });
      case '--session work pane process-info --pane w1:p1': return ok({ shell_pid: shell });
      case '--session work pane close w1:p1': closed.push(args.join(' ')); return ok({});
      default: throw new Error(`unexpected herdr call: ${args.join(' ')}`);
    }
  } });
  const deps: CloseDeps = {
    herdr, alive: () => !exited, proc: () => ({ startSec, command }),
    launched: (_, __, cmd) => cmd === 'codex', kill: () => { throw new Error('unexpected signal'); },
  };
  expect(await closePane(deps, target)).toMatchObject({ result: 'kept' });
  command = 'codex';
  startSec += 60;
  expect(await closePane(deps, target)).toMatchObject({ result: 'kept' });
  startSec = start;
  shell = 99;
  expect(await closePane(deps, target)).toMatchObject({ result: 'kept' });
  shell = 51;
  expect(await closePane(deps, target)).toMatchObject({ result: 'kept' });
  exited = true;
  instance = 'work-2';
  expect(await closePane(deps, target)).toMatchObject({ result: 'kept' });
  expect(closed).toEqual([]);
  instance = 'work-1';
  expect(await closePane(deps, target)).toEqual({ result: 'closed', pane: 'w1:p1' });
  expect(closed).toEqual(['--session work pane close w1:p1']);
});
