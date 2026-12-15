import { mkdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { ModuleRegistry } from '@agents-io/kernel';
import type { ExecExecutorFrame, HarnessPlace, ModuleManifest, PlacementMachine } from '@agents-io/protocol';
import { placementMachines } from '../../../harness/remote/src/feature.js';
import { enrolled, FakeLink, newHost } from '../../../harness/remote/test/helpers.js';
import { HostRuntime, type LinkPort } from '../../executor/src/bindings.js';
import { Journal } from '../../executor/src/journal.js';
import { Observer } from '../../executor/src/observe/observer.js';
import { PaneHerdr } from '../../executor/src/pane/herdr.js';
import { LaunchServer } from '../../executor/src/pane/launch.js';
import { psText, type FakeProc } from '../../executor/test/observe/helpers.js';
import { cleanups, daemon, tmp, until } from './helpers.js';

const time = 1_790_000_000;
const id = (n: number) => `11111111-1111-4111-8111-11111111111${n}`;
const pane = { mux: 'herdr', server: 'work', id: 'w1:p1' };

it('named herdr workers launched after hello reach machines and session placement through an observed update #OV-9 #SI-7 #PL-1', async () => {
  const home = realpathSync(tmp());
  const cwd = join(home, 'project');
  mkdirSync(cwd);
  const { db, host } = newHost();
  cleanups.push(() => db.close());
  const { machineId } = await enrolled(host);
  const remote = new FakeLink(host, machineId);
  const frames: ExecExecutorFrame[] = [];
  const link: LinkPort = { send: (f) => frames.push(f), close: () => { throw new Error('unexpected disconnect'); } };
  const rows: FakeProc[] = [
    { pid: 10, ppid: 1, tty: null, startSec: time - 1, command: '/opt/bin/herdr server' },
    { pid: 20, ppid: 10, startSec: time, command: `agy --conversation ${id(0)}` },
    // The executor itself is under an outer pane. That pane must not claim the new server's children.
    { pid: 4, ppid: 20, tty: null, startSec: time + 1, command: 'node /opt/agents-io/packages/executor/dist/main.js run' },
  ];
  const sessions = [{ name: 'default', default: true }];
  const calls: string[] = [];
  const herdr = (argv: readonly string[]) => {
    calls.push(argv.join(' '));
    const named = argv[0] === '--session';
    if (named) expect(argv[1]).toBe('work');
    const args = named ? argv.slice(2) : argv;
    const agent = named ? 'codex' : 'agy';
    const agents = (named ? [1, 2] : [0]).map((n) => ({
      pane_id: `w1:p${n || 1}`, tab_id: `w1:t${n || 1}`, workspace_id: 'w1', terminal_id: `term-${n}`,
      revision: 1, agent, agent_status: 'working', agent_session: { kind: 'id', agent, value: id(n) },
      foreground_cwd: cwd,
    }));
    switch (args.slice(0, 2).join(' ')) {
      case 'session list': return JSON.stringify({ sessions });
      case 'agent list': return JSON.stringify({ agents });
      case 'pane process-info': return JSON.stringify({ process_info: { shell_pid: named ? (args[3] === 'w1:p1' ? 21 : 22) : 20 } });
      case 'workspace list': return JSON.stringify({ workspaces: [{ workspace_id: 'w1', label: 'Project' }] });
      case 'tab list': return JSON.stringify({ tabs: agents });
      default: throw new Error(`unexpected herdr call: ${argv.join(' ')}`);
    }
  };
  const journal = Journal.open(join(home, 'journal'));
  const observer = new Observer({
    ps: () => psText(rows), openFiles: () => ({ cwd, files: [] }), procStartTicks: () => undefined,
    home, nativeEnv: { HOME: home }, cwdRoots: [cwd], claudeConfigDirs: [], codexHomes: [], agyHomes: [], codexApp: 'off',
    herdrExec: async (_, args) => herdr(args),
    launched: () => [{ id: `agy:${id(0)}`, pid: 20, startSec: time, server: 'default' }, ...runtime.launchedPanes()],
  });
  const runtime: HostRuntime = new HostRuntime({
    hostId: host.hostId, journal, observer, log: () => {},
    config: {
      path: join(home, 'config.json'), hosts: new Map(), instances: new Map(), cwdRoots: [cwd], defaultCwd: cwd,
      observe: { enabled: true, input: 'none' },
      pane: { herdr: 'auto', default: 'headless', kinds: ['codex'], startTimeoutMs: 3000, closeExitedMs: false, closeIdleMs: false, closeWaitMs: 1000, maxOpenTabs: false },
    },
    pane: {
      env: { HOME: home }, launcher: new LaunchServer(join(home, 'unused.sock')),
      herdr: new PaneHerdr({ exec: async (_, args) => ({ ok: true, stdout: herdr(args) }) }),
      proc: () => undefined, alive: () => false, kill: () => { throw new Error('unexpected signal'); },
    },
  });
  cleanups.push(async () => {
    observer.stop();
    runtime.detach(link);
    remote.close(1001, 'done');
    await runtime.stop();
    journal.close();
  });
  await observer.scan();
  const welcome = host.register(remote);
  if (welcome.t !== 'welcome') throw new Error('missing welcome');
  await runtime.welcome(link, welcome);
  const hello = frames.find((f) => f.t === 'hello')!;
  expect(hello.pane?.servers).toEqual(['default']);
  expect(hello.observed?.map((e) => e.nativeId)).toEqual([id(0)]);
  remote.jid = hello.jid;
  remote.instanceId = hello.instanceId;
  const resume = host.sync(remote, hello)!;
  remote.live = true;
  await runtime.resume(resume);
  expect(placementMachines(host)[0]!.observed).toHaveLength(1);

  sessions.push({ name: 'work', default: false });
  rows.push({ pid: 11, ppid: 4, tty: null, startSec: time + 2, command: '/opt/bin/herdr --session work server' });
  const launch = (n: number) => {
    const pid = 20 + n, start = time + 2 + n;
    rows.push({ pid, ppid: 11, startSec: start, command: n === 1 ? 'node /opt/node_modules/@openai/codex/bin/codex.js' : 'codex' });
    const { bid } = host.pin(`worker-${n}`, '@box-a/cx', host.machine('box-a')!);
    const esid = `e_${(n === 1 ? 'a' : 'b').repeat(26)}`;
    const tab = { bid, cid: `open-${n}`, kind: 'codex', server: 'work', pane: `w1:p${n}`, terminal: `term-${n}` };
    journal.append({ k: 'bind', bid, esid, gen: 1, he: 1, harness: 'cx', open: { harness: 'cx', run: { harness: 'cx', model: '', profile: 'default' }, pane: { start: 'turn' } } });
    journal.append({ k: 'tab.done', ...tab, tab: `w1:t${n}` });
    journal.append({ k: 'launch', ...tab, launchId: tab.cid, pid, start });
    return () => {
      journal.append({ k: 'pane.native', bid, cid: tab.cid, uuid: id(n) });
      host.setBinding(bid, { esid, nativeId: id(n) });
    };
  };
  const first = launch(1), second = launch(2);
  rows.push(
    { pid: 31, ppid: 21, startSec: time + 5, command: '/opt/bin/codex' },
    { pid: 32, ppid: 4, startSec: time + 5, command: 'codex' },
    { pid: 33, ppid: 11, startSec: time + 5, command: 'aio' },
    { pid: 34, ppid: 33, startSec: time + 6, command: 'codex' },
  );
  calls.length = 0;
  // Herdr can learn the native id before the launch is bound. Never offer it for adoption in that gap.
  expect((await observer.scan()).map((l) => l.pid)).toEqual([20]);
  expect(calls).toEqual([
    'session list --json', 'agent list', '--session work agent list',
    '--session work pane process-info --pane w1:p1', '--session work pane process-info --pane w1:p2',
    'workspace list', 'tab list', '--session work workspace list', '--session work tab list',
  ]);
  first();
  second();
  calls.length = 0;
  expect((await observer.scan()).map((l) => l.pid)).toEqual([20, 21, 22]);
  expect(observer.discovery.outside).toBe(0);
  expect(observer.discovery.hiddenHostedOwners().has(`pid:21:${time + 3}`)).toBe(true);
  expect(observer.discovery.heldBy('codex', id(1))).toMatchObject([{ pid: 21, agentsIo: true, herdr: { server: 'work', pane: pane.id } }]);
  expect(observer.discovery.binder.bound.size).toBe(0);
  expect(calls.some((c) => c.includes('process-info'))).toBe(false);
  runtime.flushObservedIfNeeded();
  expect(frames.filter((f) => f.t === 'hello')).toHaveLength(1);
  const update = frames.find((f) => f.t === 'observed')!;
  expect(update.rev).toBe(hello.observedRev! + 1);
  host.observed(remote, update);
  const machine = placementMachines(host)[0]!;
  expect(machine.pane?.servers).toEqual(['default']);
  expect(machine.observed?.map((e) => [e.pane?.server, e.pane?.id, e.nativeId, e.sessionKey])).toEqual([
    ['default', 'w1:p1', id(0), undefined],
    ['work', 'w1:p1', id(1), 'worker-1'],
    ['work', 'w1:p2', id(2), 'worker-2'],
  ]);

  const place: HarnessPlace = { machine: 'box-a', machineId, target: 'cx', kind: 'codex' };
  let override: PlacementMachine | undefined;
  const mod: ModuleManifest = {
    id: 'machines', kind: 'feature',
    setup: () => ({ placement: { machines: () => override ? [override] : placementMachines(host) } }),
  };
  const w = await daemon({
    moduleRegistry: new ModuleRegistry([mod]), declares: { placeOf: () => place } as never,
    script: async (t) => {
      t.emit({ t: 'session.bound', nativeId: id(1), observe: { origin: 'pane', input: 'pane', answers: 'screen', interrupt: 'keys', fidelity: 'transcript', where: 'herdr work w1:p1', pane } });
      t.emit({ t: 'text.snapshot', text: 'ok', final: true }, { audience: 'answer' });
    },
  });
  const client = await w.client();
  await client.input('worker-1', 'hi');
  await until(() => w.gw.sessions().some((s) => s.sessionKey === 'worker-1' && s.state === 'idle'));
  expect((await client.machines()).find((m) => m.name === 'box-a')?.observed).toHaveLength(3);
  expect((await client.sessions()).find((s) => s.sessionKey === 'worker-1')?.placement).toMatchObject({
    running: true, machine: 'box-a', conversationId: id(1), pane, tab: { server: 'work', id: 'w1:t1', pane: pane.id },
  });

  const live = machine.observed![1]!;
  const placement = () => w.gw.placement('worker-1');
  for (const mismatch of [
    { pane: { ...pane, server: 'default' } },
    { sessionKey: 'worker-2' },
    { nativeId: id(2), conversationId: id(2) },
    { sessionKey: undefined, kind: 'agy', harnessKind: 'agy' },
    { nativeId: `m_bbbbbbbbbbbbbbbbbbbb/${id(1)}` },
    { sessionKey: undefined, bound: false, nativeId: undefined, conversationId: undefined, state: 'idle' },
  ]) {
    override = { ...machine, observed: [{ ...live, ...mismatch }] };
    expect(placement()).toMatchObject({ running: false });
    expect(placement()).not.toHaveProperty('pane');
    expect(placement()).not.toHaveProperty('tab');
  }
  override = { ...machine, machineId: 'm_bbbbbbbbbbbbbbbbbbbb' };
  expect(placement().running).toBe(false);
  override = undefined;
  host.observed(remote, { ...update, stale: { since: 10, reason: 'ps failed' } });
  expect(host.observedLists()).toHaveLength(3);
  expect(placement()).not.toHaveProperty('running');
  expect(placement()).not.toHaveProperty('pane');
  host.observed(remote, update);
  expect(placement()).toMatchObject({ running: true, pane });
  rows.splice(3);
  sessions.pop();
  await observer.scan();
  runtime.flushObservedIfNeeded();
  const gone = frames.findLast((f) => f.t === 'observed')!;
  expect(gone.list.map((e) => e.nativeId)).toEqual([id(0)]);
  host.observed(remote, gone);
  expect(placement().running).toBe(false);
  expect(placement()).not.toHaveProperty('pane');
});
