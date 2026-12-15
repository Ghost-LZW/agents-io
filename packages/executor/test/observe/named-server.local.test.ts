import { mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { Discovery } from '../../src/observe/discover.js';
import { closePane, type CloseDeps } from '../../src/pane/close.js';
import { PaneHerdr } from '../../src/pane/herdr.js';
import { psText, tmp } from './helpers.js';

const start = 1_790_000_000;
const native = '11111111-1111-4111-8111-111111111111';
const other = '22222222-2222-4222-8222-222222222222';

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
