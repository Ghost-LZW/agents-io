import { EventEmitter } from 'node:events';
import { mkdirSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it, vi } from 'vitest';
import { ModuleRegistry } from '@agents-io/kernel';
import { EXEC_OBSERVED_LIMITS, type ExecExecutorFrame, type ExecHostFrame, type HarnessPlace, type ModuleManifest, type Placement, type PlacementMachine } from '@agents-io/protocol';
import { placementMachines } from '../../../harness/remote/src/feature.js';
import { HostLink } from '../../../harness/remote/src/link.js';
import { enrolled, FakeLink, newHost } from '../../../harness/remote/test/helpers.js';
import { HostRuntime, type LinkPort } from '../../executor/src/bindings.js';
import { Journal } from '../../executor/src/journal.js';
import type { ObservedLocal } from '../../executor/src/observe/discover.js';
import { Observer } from '../../executor/src/observe/observer.js';
import { PaneHerdr } from '../../executor/src/pane/herdr.js';
import { LaunchServer } from '../../executor/src/pane/launch.js';
import { psText, type FakeProc } from '../../executor/test/observe/helpers.js';
import { cleanups, daemon, tmp, until } from './helpers.js';

const time = 1_790_000_000;
const id = (n: number) => `11111111-1111-4111-8111-11111111111${n}`;
const pane = { mux: 'herdr', server: 'work', id: 'w1:p1' };

function expectUnknown(placement: Placement) {
  expect(placement).toMatchObject({ hosting: 'pane' });
  expect(placement).not.toHaveProperty('running');
  expect(placement).not.toHaveProperty('pane');
  expect(placement).not.toHaveProperty('tab');
}

it('a live startup screen can precede its transcript but cannot override a conflicting occupant #SI-7 #PL-1', async () => {
  const machineId = 'm_aaaaaaaaaaaaaaaaaaaa';
  const startup = { ...pane, server: 'muster' };
  const elsewhere = {
    ref: 'd_elsewhere', bound: true, kind: 'codex', startedAt: 1, state: 'idle',
    where: { mux: 'herdr', pane: pane.id }, pane: { mux: 'herdr', id: pane.id },
    nativeId: id(3), sessionKey: 'other',
  };
  const machine: PlacementMachine = {
    name: 'box-a', machineId, self: false, state: 'ready', kinds: ['codex'],
    features: ['observe.panes'], observed: [elsewhere],
  };
  const mod: ModuleManifest = {
    id: 'machines', kind: 'feature', setup: () => ({ placement: { machines: () => [machine] } }),
  };
  const w = await daemon({
    moduleRegistry: new ModuleRegistry([mod]),
    declares: { placeOf: () => ({ machine: machine.name, machineId, kind: 'codex' }) } as never,
    script: async (t) => {
      t.emit({ t: 'session.bound', nativeId: 'pending:launch', observe: {
        origin: 'pane', starting: true, pane: startup, input: 'none', answers: 'screen', interrupt: 'keys', fidelity: 'transcript',
      } });
    },
  });
  const client = await w.client();
  await client.input('waiting', 'hi');
  await until(() => w.gw.sessions().some((s) => s.sessionKey === 'waiting' && s.state === 'idle'));
  const placement = () => w.gw.placement('waiting');
  expect(placement()).toMatchObject({ running: true, pane: startup });
  expect(placement()).not.toHaveProperty('conversationId');
  machine.observed = [{ ...elsewhere, pane: startup, where: { ...elsewhere.where, server: startup.server } }];
  expectUnknown(placement());
  machine.observed = [];
  expect(placement()).toMatchObject({ running: true, pane: startup });
});

it('delivers pane freshness changes at the same rev, once per transition, including across reconnect #OV-9', async () => {
  const home = tmp();
  const { db, host } = newHost();
  cleanups.push(() => db.close());
  const { machineId } = await enrolled(host);
  const observer = new Observer({ home });
  let stalePane: number | undefined;
  observer.discovery.scan = async () => [1, 2].map((n): ObservedLocal => ({
    pid: n, startSec: time, owner: `pid:${n}:${time}`,
    entry: {
      ref: `d_${n}`, harness: 'observe-codex', kind: 'codex', nativeId: id(n), bound: true,
      live: true, startedAt: time * 1000, state: 'idle', input: 'pane',
      where: { mux: 'herdr', server: 'work', pane: `w1:p${n}` },
      ...(n === stalePane ? { herdrStale: true } : {}),
    },
  }));
  const journal = Journal.open(join(home, 'journal'));
  const runtime = new HostRuntime({
    hostId: host.hostId, journal, observer, log: () => {},
    config: { path: join(home, 'config.json'), hosts: {}, instances: new Map(), cwdRoots: [home], defaultCwd: home },
  });
  cleanups.push(async () => { observer.stop(); await runtime.stop(); journal.close(); });

  // An in-memory socket lets HostLink parse and validate the actual executor frames.
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
  cleanups.push(() => { vi.useRealTimers(); });
  const received = vi.spyOn(host, 'observed');
  const connect = async () => {
    const replies: ExecHostFrame[] = [];
    const ws = Object.assign(new EventEmitter(), {
      OPEN: 1, readyState: 1, send: (raw: string) => replies.push(JSON.parse(raw)),
    });
    const remote = new HostLink(ws as never, machineId, host, 'test');
    const link: LinkPort = { send: (f) => ws.emit('message', JSON.stringify(f), false), close: () => ws.emit('close') };
    await runtime.welcome(link, replies.find((f) => f.t === 'welcome')!);
    expect(remote.live).toBe(true);
    await runtime.resume(replies.find((f) => f.t === 'resume')!);
    return () => { runtime.detach(link); ws.emit('close'); };
  };
  await observer.scan();
  const rev = observer.rev;
  let disconnect = await connect();
  cleanups.push(() => disconnect());
  const check = (count: number) => {
    expect(received).toHaveBeenCalledTimes(count);
    expect(observer.rev).toBe(rev);
    expect(host.observedLists().map((e) => [e.rev, e.herdrStale])).toEqual(
      [1, 2].map((n) => [rev, n === stalePane ? true : undefined]),
    );
    expect(placementMachines(host)[0]!.observed?.map((e) => e.pane?.id)).toEqual(
      [1, 2].map((n) => n === stalePane ? undefined : `w1:p${n}`),
    );
  };
  check(0);
  for (const [stale, count] of [[1, 1], [1, 1], [undefined, 2], [undefined, 2]] as const) {
    stalePane = stale;
    await observer.scan();
    vi.advanceTimersByTime(EXEC_OBSERVED_LIMITS.minMs);
    check(count);
  }

  disconnect();
  stalePane = 1;
  await observer.scan();
  disconnect = await connect();
  check(2); // The new hello already included the retained pane.
  expect(runtime.flushObservedIfNeeded(rev)).toBe(false);
  stalePane = 2; // Same stale count, different pane.
  await observer.scan();
  expect(received).toHaveBeenCalledTimes(2);
  expect(runtime.flushObservedIfNeeded(rev)).toBe(true);
  expect(runtime.flushObservedIfNeeded(rev)).toBe(false);
  vi.advanceTimersByTime(EXEC_OBSERVED_LIMITS.minMs);
  check(3);
});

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
  const otherId = 'm_bbbbbbbbbbbbbbbbbbbb';
  // The same conversation and pane number on a different executor say nothing about box-a.
  const other = { ...machine, name: 'box-b', machineId: otherId, observed: [{ ...machine.observed![1]!, sessionKey: 'other' }] };
  let listings = 0;
  const mod: ModuleManifest = {
    id: 'machines', kind: 'feature',
    setup: () => ({ placement: { machines: () => {
      listings++;
      return [other, ...(override ? [override] : placementMachines(host))];
    } } }),
  };
  let worker = 0;
  const w = await daemon({
    moduleRegistry: new ModuleRegistry([mod]), declares: { placeOf: () => place } as never,
    script: async (t) => {
      const current = { ...pane, id: `w1:p${++worker}` };
      t.emit({ t: 'session.bound', nativeId: id(worker), observe: { origin: 'pane', input: 'pane', answers: 'screen', interrupt: 'keys', fidelity: 'transcript', where: `herdr work ${current.id}`, pane: current } });
      t.emit({ t: 'text.snapshot', text: 'ok', final: true }, { audience: 'answer' });
    },
  });
  const client = await w.client();
  for (const key of ['worker-1', 'worker-2']) {
    await client.input(key, 'hi');
    await until(() => w.gw.sessions().some((s) => s.sessionKey === key && s.state === 'idle'));
  }
  expect((await client.machines()).find((m) => m.name === 'box-a')?.observed).toHaveLength(3);
  expect((await client.sessions()).find((s) => s.sessionKey === 'worker-1')?.placement).toMatchObject({
    running: true, machine: 'box-a', conversationId: id(1), pane, tab: { server: 'work', id: 'w1:t1', pane: pane.id },
  });

  const live = machine.observed![1]!;
  const placement = () => w.gw.placement('worker-1');
  const onServer = (server: string) => ({
    ...live, pane: { ...pane, server }, where: { ...live.where, server }, tab: { ...live.tab!, server },
  });
  for (const mismatch of [
    onServer('default'),
    onServer('muster'),
    { pane: undefined },
    { where: { ...live.where, server: 'default' } },
    { tab: { ...live.tab!, server: 'default' } },
    { tab: { ...live.tab!, pane: 'w1:p2' } },
    { sessionKey: 'worker-2' },
    { nativeId: id(2), conversationId: id(2) },
    { conversationId: id(2) },
    { harnessKind: 'agy' },
    { sessionKey: undefined, kind: 'agy', harnessKind: 'agy' },
    { nativeId: `${otherId}/${id(1)}` },
    { conversationId: `${otherId}/${id(1)}` },
    { sessionKey: undefined, bound: false, nativeId: undefined, conversationId: undefined, state: 'idle' },
  ]) {
    override = { ...machine, observed: [{ ...live, ...mismatch }] };
    expectUnknown(placement());
  }
  override = { ...machine, machineId: otherId };
  expectUnknown(placement());
  // Re-enrollment under the old name changes both the adapter and the machine list.
  place.machineId = otherId;
  expectUnknown(placement());
  place.machineId = machineId;

  const reused = {
    ...live, ref: 'd_replacement', sessionKey: 'replacement', nativeId: id(3), conversationId: id(3),
    where: { ...live.where, terminal: 'replacement' },
  };
  override = { ...machine, observed: [reused] };
  expectUnknown(placement());
  expectUnknown((await client.sessions()).find((s) => s.sessionKey === 'worker-1')!.placement!);
  const moved = {
    ...live, pane: { ...pane, id: 'w2:p9' }, where: { ...live.where, pane: 'w2:p9', tabId: 'w2:t9' },
    tab: { ...live.tab!, id: 'w2:t9', pane: 'w2:p9' },
  };
  // The exact holder can move while its old pane number is reused on that same server.
  override = { ...machine, observed: [reused, moved] };
  expect(placement()).toMatchObject({ running: true, pane: moved.pane, tab: moved.tab });
  override = { ...machine, observed: [{ ...moved, sessionKey: undefined, nativeId: `${machineId}/${id(1)}`, tab: undefined }] };
  expect(placement()).toMatchObject({ running: true, pane: moved.pane });
  expect(placement()).not.toHaveProperty('tab');
  // Two active claimants are ambiguous, including when both would match by conversation alone.
  const competing = { ...moved, ref: 'd_competing', where: { ...moved.where, terminal: 'other' } };
  for (const observed of [
    [live, competing], [competing, live], [live, reused], [live, { ...competing, sessionKey: 'different' }],
    [live, { ...machine.observed![2]!, ref: live.ref }],
    [live, competing].map((e) => ({ ...e, sessionKey: undefined })),
  ]) {
    override = { ...machine, observed };
    expectUnknown(placement());
  }
  // A conflict also wins over the legacy fallback to the open lane.
  override = { ...machine, features: [], observed: [onServer('default')] };
  expectUnknown(placement());
  override = { ...machine, observed: [] };
  expect(placement().running).toBe(false);
  override = undefined;

  for (const patch of [
    { herdrStale: true },
    { harnessKind: 'agy' },
    { conversationId: id(2) },
    { conversationId: `${otherId}/${id(1)}` },
  ]) {
    host.observed(remote, { ...update, list: update.list.map((e) => e.nativeId === id(1) ? { ...e, ...patch } : e) });
    listings = 0;
    const listed = w.gw.sessions();
    expect(listings).toBe(1);
    expectUnknown(listed.find((s) => s.sessionKey === 'worker-1')!.placement!);
    expect(listed.find((s) => s.sessionKey === 'worker-2')!.placement).toMatchObject({
      running: true, conversationId: id(2), pane: { ...pane, id: 'w1:p2' }, tab: { server: 'work', id: 'w1:t2' },
    });
  }
  host.observed(remote, { ...update, stale: { since: 10, reason: 'ps failed' } });
  expect(host.observedLists()).toHaveLength(3);
  expectUnknown(placement());
  host.observed(remote, { ...update, list: [], stale: { since: 10, reason: 'ps failed' } });
  expectUnknown(placement());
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
  expect(placement()).not.toHaveProperty('tab');
});
