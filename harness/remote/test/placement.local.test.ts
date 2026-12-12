import { EventEmitter } from 'node:events';
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { EXEC_FEATURES, takeKeeperControl, type ExecInventoryEntry, type ExecObserved, type HarnessCaps, type KernelContext, type KernelOutcome } from '@agents-io/protocol';
import { executorsInstance, executorsModule, placedAdapter, placementMachines } from '../src/feature.js';
import { LocalChild } from '../src/local.js';
import { ExecutorHost } from '../src/host.js';
import { adoptObservedSession } from '../src/observe.js';
import { RemoteHarness } from '../src/session.js';
import { enrolled, FakeLink, FakeLog, hello, newHost, observeSessionKey } from './helpers.js';
import { adoptedSessionKey } from '../src/ids.js';

/*
 * Where a session runs, on the host's side of its executors (feature `session.placement`,
 * docs/design/session-placement §1.2.1, §1.2.3): `placeOf` of a `remote` instance and of an
 * adopted terminal's (its machine's observe instance), from what the host keeps (no network); the machines the executors module lists
 * for the `machines` frame; the name `local` kept for the host's own machine.
 */

let cleanup: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  for (const c of cleanup.reverse()) await c();
  cleanup = [];
});

const CAPS: HarnessCaps = { steer: 'none', interrupt: true, approvals: true, questions: true, tokenDeltas: false, cancelQueued: false, injectWithoutTurn: false, resume: true, switchModelMidSession: true, switchProfileMidSession: true };
const inv = (name: string, kind: string, mode = 'drive'): ExecInventoryEntry => ({ name, kind, version: '1.0.0', mode, caps: CAPS, declares: {}, methods: [] });
const NATIVE = '5b1e0c2a-1111-4c2d-9e3f-0a1b2c3d4e5f';

describe('session placement on the executors side', () => {
  it('a remote session is on its machine: its name, id and hostname; the directory the instance names, else the machine\'s default; the kind behind the target from its inventory; an unknown machine only by name #PL-1', async () => {
    const h = newHost();
    const { machineId } = await enrolled(h.host);
    new FakeLink(h.host, machineId).connect(hello({ inventory: [inv('claude', 'claude-code'), inv('observe-claude', 'claude-code', 'observe')], defaults: { cwd: '~/work' } }));
    const kernel = { db: h.db, events: h.log.events };
    const r = new RemoteHarness({ name: 'box', launch: { machine: 'box-a', target: 'claude' }, kernel, log: () => {} });
    expect(r.placeOf('s')).toEqual({ machine: 'box-a', machineId, hostname: 'box-a.lan', cwd: '~/work', target: 'claude', kind: 'claude-code' });
    const at = new RemoteHarness({ name: 'box-app', launch: { machine: 'box-a', target: 'claude', remoteCwd: '~/src/app' }, kernel, log: () => {} });
    expect(at.placeOf('s')).toMatchObject({ machine: 'box-a', cwd: '~/src/app' });
    // A machine the host does not know (yet): its name and target, nothing guessed.
    const none = new RemoteHarness({ name: 'z', launch: { machine: 'box-z', target: 'claude' }, kernel, log: () => {} });
    expect(none.placeOf('s')).toEqual({ machine: 'box-z', target: 'claude' });
  });

  it('an observed session is on the machine of its adoption, with the directory of its entry in that machine\'s last list; a machine named local is the host\'s own #PL-1', async () => {
    const h = newHost();
    const { machineId } = await enrolled(h.host, 'local');
    const entry: ExecObserved = { ref: 'd_aaaaaaaaaa', harness: 'observe-claude', kind: 'claude-code', nativeId: NATIVE, bound: true, live: true, startedAt: 1, cwd: '~/src/app', where: { mux: 'herdr', server: 'default', pane: 'w1:p1' }, state: 'idle', input: 'none' };
    new FakeLink(h.host, machineId).connect(hello({ inventory: [inv('observe-claude', 'claude-code', 'observe')], observed: [entry], observedRev: 1 }));
    const key = observeSessionKey(machineId, NATIVE);
    h.host.adoptObserved({ sessionKey: key, machineId, harness: 'observe-claude', nativeId: NATIVE, by: 'test' });
    const k = { db: h.db, events: h.log.events, log: () => {} } as unknown as KernelContext;
    const a = placedAdapter(k, 'local', 'observe-claude', () => undefined);
    expect(a.placeOf(key)).toEqual({ machine: 'local', machineId, hostname: 'box-a.lan', cwd: '~/src/app', target: 'observe-claude', kind: 'claude-code', self: true });
    // Never adopted: any session there, without a terminal's directory.
    expect(a.placeOf('observe:m_x/none')).toEqual({ machine: 'local', machineId, hostname: 'box-a.lan', target: 'observe-claude', kind: 'claude-code', self: true });
  });

  /** A kernel the executors module runs in, recording what it provides and the lanes it opens. */
  const adoptKernel = () => {
    const db = new DatabaseSync(':memory:');
    const log = new FakeLog();
    const provided: string[] = [];
    const opened: { key: string; agent: string; opts: unknown }[] = [];
    const k = {
      id: 'executors',
      log: () => {},
      db,
      events: (key: string, from?: number) => log.events(key, from ?? 0),
      head: () => 0,
      appendNative: () => {},
      stopping: () => false,
      agents: { provide: (name: string) => void provided.push(name), placed: (instance: string) => (instance === '@m1/observe-claude' ? 'coder' : 'main') },
      lanes: { has: (key: string) => opened.some((o) => o.key === key), open: async (key: string, agent: string, opts: unknown) => void opened.push({ key, agent, opts }) },
    } as unknown as KernelContext;
    return { k, db, provided, opened };
  };

  it('an adopted terminal is a placed session on its machine\'s observe instance under the agent that runs that harness there: no agent observe is provided; its name, version and place are any placed session\'s (decisions 56, 68) #PL-1', async () => {
    const { k, db, provided, opened } = adoptKernel();
    const inst = executorsInstance(k, { listen: { host: '127.0.0.1', port: 0 } }, { pollMs: 50 });
    await inst.start();
    cleanup.push(() => inst.stop());
    const host = ExecutorHost.of(db);
    const { machineId } = await enrolled(host, 'm1');
    const entry: ExecObserved = { ref: 'd_aaaaaaaaaa', harness: 'observe-claude', kind: 'claude-code', nativeId: NATIVE, bound: true, live: true, startedAt: 1, cwd: '~/src/app', where: { mux: 'herdr', server: 'default', pane: 'w1:p1' }, state: 'idle', input: 'pane' };
    new FakeLink(host, machineId).connect(
      hello({ inventory: [{ ...inv('observe-claude', 'claude-code', 'observe'), version: 'observe-1' }], defaults: { cwd: '~' }, exec: { impl: 'aio-exec', version: '0.1.0', features: [EXEC_FEATURES.observeReliable] }, observed: [entry], observedRev: 1 }),
    );
    const r = await adoptObservedSession(k, host, { machine: 'm1', ref: 'd_aaaaaaaaaa', waitForBound: false });
    const key = adoptedSessionKey('coder', machineId, NATIVE);
    expect(r).toMatchObject({ ok: true, value: { sessionKey: key } });
    // (a) The lane opens under its agent, placed on `@m1/observe-claude` as a session created on that target would be; nothing is provided.
    expect(opened).toEqual([{ key, agent: 'coder', opts: { eager: true, resume: `${machineId}/${NATIVE}`, place: { instance: '@m1/observe-claude' } } }]);
    expect(provided).toEqual([]);
    // The kernel resolves that name through the module's placement provider, as for a created session.
    const a = inst.placement.adapterFor('m1', 'observe-claude', { cwdOf: () => undefined });
    expect(a.id).toBe('@m1/observe-claude');
    // (b) Its name is its target on its machine.
    expect(a.displayName).toBe('observe-claude on m1');
    // (c) Its version and caps are the executor's word for that instance.
    const probed = await a.probe();
    expect(probed).toMatchObject({ version: 'observe-1', caps: { resume: true, interrupt: true } });
    expect(probed).not.toHaveProperty('assumed');
    // (d) It is on m1, in its terminal's directory.
    expect(a.placeOf?.(key)).toEqual({ machine: 'm1', machineId, hostname: 'box-a.lan', cwd: '~/src/app', target: 'observe-claude', kind: 'claude-code' });
    // The machine going away is the same for it as for any session there.
    expect(a.availabilityOf(key)?.state()).toBe('ready');
  });

  it('restart: a binding of an adopted terminal on the former agent observe moves to its machine\'s placed adapter with its esid and native id, and the session reopens there under its own key #RS-2', async () => {
    const { k, db, provided, opened } = adoptKernel();
    const host = ExecutorHost.of(db);
    host.publicUrl = 'http://127.0.0.1:7443';
    const { machineId } = await enrolled(host, 'm1');
    const key = observeSessionKey(machineId, NATIVE);
    const ESID = `e_${'e'.repeat(26)}`;
    host.adoptObserved({ sessionKey: key, machineId, harness: 'observe-claude', nativeId: NATIVE, by: 'owner' });
    const old = host.pin(key, 'observe', host.machine('m1')!);
    host.setBinding(old.bid, { esid: ESID, nativeId: NATIVE });

    const inst = executorsInstance(k, { listen: { host: '127.0.0.1', port: 0 } }, { pollMs: 50 });
    await inst.start();
    cleanup.push(() => inst.stop());

    expect(host.bindingOf(key, 'observe')).toBeUndefined();
    expect(host.bindingOf(key, '@m1/observe-claude')).toMatchObject({ bid: old.bid, esid: ESID, native_id: NATIVE });
    // It keeps its key and reopens as a placed session of the agent that runs that harness there.
    await vi.waitFor(() => expect(opened).toEqual([{ key, agent: 'coder', opts: { eager: true, resume: `${machineId}/${NATIVE}`, place: { instance: '@m1/observe-claude' } } }]));
    expect(provided).toEqual([]);
    // The adoption record stays what it was.
    expect(host.observeRow(key)).toMatchObject({ machine_id: machineId, harness: 'observe-claude', ended_at: null, forgotten_at: null });
  });

  it('machines: each approved machine, ready or away since it was last seen; the kinds and driven instances, default directory and features of its last hello; its terminal agents with pane, native id, model id and adopting session, nothing else of an entry #PL-1', async () => {
    const h = newHost();
    const a = await enrolled(h.host, 'box-a');
    const b = await enrolled(h.host, 'box-b', 'm'.repeat(22));
    h.host.enroll.invite('box-c');
    const entry = { ref: 'd_aaaaaaaaaa', harness: 'observe-claude', kind: 'claude-code', nativeId: NATIVE, bound: true, live: true, startedAt: 7, cwd: '~/src/app', where: { mux: 'herdr', server: 'default', pane: 'w1:p1', extra: 'never listed' }, state: 'idle', input: 'pane', modelId: 'model-x', title: 'never listed' } as ExecObserved;
    new FakeLink(h.host, a.machineId).connect(
      hello({ inventory: [inv('claude', 'claude-code'), inv('cx', 'codex'), inv('observe-claude', 'claude-code', 'observe')], defaults: { cwd: '~' }, exec: { impl: 'aio-exec', version: '0.1.0', features: ['observe'] }, observed: [entry], observedRev: 1 }),
    );
    const key = observeSessionKey(a.machineId, NATIVE);
    h.host.adoptObserved({ sessionKey: key, machineId: a.machineId, harness: 'observe-claude', nativeId: NATIVE, by: 'test' });
    const lb = new FakeLink(h.host, b.machineId);
    lb.connect(hello({ inventory: [inv('claude', 'claude-code')] }));
    lb.close(1000, 'gone');

    const list = placementMachines(h.host);
    expect(list.map((m) => m.name)).toEqual(['box-a', 'box-b']);
    expect(list[0]).toEqual({
      name: 'box-a',
      machineId: a.machineId,
      self: false,
      hostname: 'box-a.lan',
      address: '10.0.0.2',
      state: 'ready',
      connectionState: 'connected',
      kinds: ['claude-code', 'codex'],
      defaultCwd: '~',
      features: ['observe'],
      helloAt: expect.any(Number),
      version: '0.1.0',
      versionRelation: 'unknown',
      update: {
        policy: 'offered',
        state: 'unsupported',
        managed: false,
      },
      wsUrl: 'ws://host.example:7443/executor',
      instances: [{ target: 'claude', kind: 'claude-code' }, { target: 'cx', kind: 'codex' }],
      observed: [
        {
          ref: 'd_aaaaaaaaaa',
          kind: 'claude-code',
          harnessKind: 'claude-code',
          cwd: '~/src/app',
          startedAt: 7,
          where: { mux: 'herdr', server: 'default', pane: 'w1:p1' },
          pane: { mux: 'herdr', server: 'default', id: 'w1:p1' },
          nativeId: NATIVE,
          conversationId: NATIVE,
          modelId: 'model-x',
          state: 'idle',
          input: 'pane',
          // Decision 68: in a pane, whoever started it.
          hosting: 'pane',
          bound: true,
          sessionKey: key,
          chat: { status: 'adopted' },
        },
      ],
    });
    expect(list[1]).toMatchObject({ name: 'box-b', state: 'away', connectionState: 'away', lastSeen: expect.any(Number), kinds: ['claude-code'], observed: [] });
    expect(JSON.stringify(list)).not.toContain('never listed');
  });

  it('observed join fields: host normalizes harnessKind from legacy executors, emits conversationId only when bound and trusted, and withholds it on unbound duplicates or untrusted machines #PL-1', async () => {
    const h = newHost();
    h.host.configureUpdate({ version: '0.2.0' });
    const a = await enrolled(h.host, 'box-a');
    const b = await enrolled(h.host, 'box-b', 'n'.repeat(22));
    const boundEntry = {
      ref: 'd_bound11111',
      harness: 'observe-agy',
      kind: 'antigravity',
      nativeId: NATIVE,
      bound: true,
      live: true,
      startedAt: 10,
      cwd: '~/src/app',
      where: { mux: 'herdr', server: 'default', pane: 'w1:p1' },
      state: 'idle',
      input: 'pane',
    } as ExecObserved;
    const dupEntry = {
      ref: 'd_dup2222222',
      harness: 'observe-agy',
      kind: 'agy',
      nativeId: NATIVE,
      bound: false,
      live: true,
      startedAt: 20,
      cwd: '~/src/app',
      where: { mux: 'herdr', server: 'default', pane: 'w1:p2' },
      state: 'idle',
      input: 'pane',
      note: 'the same conversation is open in another terminal',
    } as ExecObserved;
    // Current executor (trusted, advertises observe.reliable) with legacy kind alias on bound entry + unbound duplicate.
    new FakeLink(h.host, a.machineId).connect(
      hello({
        inventory: [inv('observe-agy', 'agy', 'observe')],
        exec: { impl: 'aio-exec', version: '0.2.0', features: ['observe', 'observe.reliable'] },
        observed: [boundEntry, dupEntry],
        observedRev: 1,
      }),
    );
    // Behind executor without observe.reliable -> untrusted, must withhold conversationId and emit observeTrusted: false.
    new FakeLink(h.host, b.machineId).connect(
      hello({
        inventory: [inv('observe-claude', 'claude-code', 'observe')],
        exec: { impl: 'aio-exec', version: '0.1.0', features: ['observe'] },
        observed: [{ ...boundEntry, ref: 'd_old3333333', kind: 'claude' }],
        observedRev: 1,
      }),
    );

    const list = placementMachines(h.host);
    const ma = list.find((m) => m.name === 'box-a')!;
    const mb = list.find((m) => m.name === 'box-b')!;
    expect(ma.observeTrusted).toBeUndefined();
    expect(ma.observed).toHaveLength(2);
    expect(ma.observed![0]).toMatchObject({ ref: 'd_bound11111', harnessKind: 'agy', nativeId: NATIVE, conversationId: NATIVE, bound: true });
    expect(ma.observed![1]).toMatchObject({ ref: 'd_dup2222222', harnessKind: 'agy', bound: false });
    expect(ma.observed![1]!.conversationId).toBeUndefined();
    expect(ma.observed![1]!.nativeId).toBeUndefined();

    expect(mb.observeTrusted).toBe(false);
    expect(mb.observeWarning).toBeTruthy();
    expect(mb.observed![0]).toMatchObject({ ref: 'd_old3333333', harnessKind: 'claude-code', bound: false });
    expect(mb.observed![0]!.conversationId).toBeUndefined();
    expect(mb.observed![0]!.nativeId).toBeUndefined();
  });

  it('machines: projects executor limits and activeHarnesses from hello and live capacity updates, omits them when unreported, and drops activeHarnesses when away #PL-1', async () => {
    const h = newHost();
    const capped = await enrolled(h.host, 'box-capped', 'c'.repeat(22));
    const uncapped = await enrolled(h.host, 'box-uncapped', 'u'.repeat(22));
    const legacy = await enrolled(h.host, 'box-legacy', 'l'.repeat(22));

    const cappedLink = new FakeLink(h.host, capped.machineId);
    cappedLink.connect(
      hello({
        inventory: [inv('claude', 'claude-code')],
        limits: { maxConcurrentHarnesses: 4, maxBindings: 16 },
        activeHarnesses: 2,
      }),
    );
    new FakeLink(h.host, uncapped.machineId).connect(
      hello({
        inventory: [inv('codex', 'codex')],
        activeHarnesses: 1,
      }),
    );
    // Older executor whose hello omits both `limits` and `activeHarnesses`.
    new FakeLink(h.host, legacy.machineId).connect(
      hello({
        inventory: [inv('claude', 'claude-code')],
      }),
    );

    const before = placementMachines(h.host);
    const mCapped = before.find((m) => m.name === 'box-capped')!;
    const mUncapped = before.find((m) => m.name === 'box-uncapped')!;
    const mLegacy = before.find((m) => m.name === 'box-legacy')!;

    expect(mCapped.limits).toEqual({ maxConcurrentHarnesses: 4, maxBindings: 16 });
    expect(mCapped.activeHarnesses).toBe(2);

    expect(mUncapped).not.toHaveProperty('limits');
    expect(mUncapped.activeHarnesses).toBe(1);

    expect(mLegacy).not.toHaveProperty('limits');
    expect(mLegacy).not.toHaveProperty('activeHarnesses');

    // Live capacity frame updates activeHarnesses without a reconnect.
    h.host.capacity(cappedLink, { t: 'capacity', activeHarnesses: 3 });
    expect(placementMachines(h.host).find((m) => m.name === 'box-capped')!.activeHarnesses).toBe(3);

    // When the executor disconnects (`away`), activeHarnesses is omitted while configured limits remain from last hello.
    h.host.unregister(cappedLink);
    const awayCapped = placementMachines(h.host).find((m) => m.name === 'box-capped')!;
    expect(awayCapped.state).toBe('away');
    expect(awayCapped.limits).toEqual({ maxConcurrentHarnesses: 4, maxBindings: 16 });
    expect(awayCapped).not.toHaveProperty('activeHarnesses');
  });

  it('the module provides them while it runs; aio executor invite local is refused: it is this host\'s own machine', async () => {
    const db = new DatabaseSync(':memory:');
    const log = new FakeLog();
    const k = { id: 'executors', log: () => {}, db, events: (key: string, from?: number) => log.events(key, from ?? 0), appendNative: () => {}, stopping: () => false } as unknown as KernelContext;
    const inst = executorsInstance(k, { listen: { host: '127.0.0.1', port: 0 } }, { pollMs: 50 });
    expect(inst.placement.machines()).toEqual([]);
    await inst.start();
    cleanup.push(() => inst.stop());
    const r = inst.connect({ op: 'invite', name: 'local' }) as KernelOutcome;
    expect(r).toMatchObject({ ok: false, code: 'reserved' });
    expect(inst.connect({ op: 'invite', name: 'box-a' })).toMatchObject({ ok: true });
    // Invited, not approved: no machine a session can run on yet.
    expect(inst.placement.machines()).toEqual([]);
  });
});

describe('panes on the executors side (session-placement §5.3, step 1b) #PL-9', () => {
  it('machines: a machine whose executor opens herdr tabs lists pane from its last hello (state, servers, its pane.default, kinds); aio executor list says it; one without the feature lists none', async () => {
    const h = newHost();
    const a = await enrolled(h.host, 'box-a');
    const b = await enrolled(h.host, 'box-b', 'm'.repeat(22));
    const pane = { state: 'ready', servers: ['default'], default: 'pane' as const, kinds: ['claude-code'] };
    new FakeLink(h.host, a.machineId).connect(hello({ inventory: [inv('claude', 'claude-code')], exec: { impl: 'aio-exec', version: '0.1.0', features: ['query', 'pane'] }, pane }));
    // A pane said without the feature is not taken.
    new FakeLink(h.host, b.machineId).connect(hello({ inventory: [inv('claude', 'claude-code')], exec: { impl: 'aio-exec', version: '0.1.0', features: ['query'] }, pane }));
    const list = placementMachines(h.host);
    expect(list[0]!.pane).toEqual({ mux: 'herdr', ...pane });
    expect(list[1]).not.toHaveProperty('pane');
  });

  it('executors.local: the host\'s own machine is approved without a join, its token and config written 0600 for the child: one pane-only instance per Claude Code instance of the same name, its pane section; the child runs aio-exec run with them, and is stopped with the module; a revoked local stays off', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aio-local-exec-'));
    const resolved = executorsModule.config!.resolve(
      { local: { pane: { default: 'pane' } } },
      {
        where: 'executors',
        env: {},
        substitute: (v: unknown) => v,
        path: (p: string) => (p.startsWith('/') ? p : join('/cfg', p)),
        valueAt: (d: string) => (d === 'dataDir' ? dir : d === 'harnesses' ? { cc: { use: 'claude-code', executable: 'bin/claude', configDir: '/c', env: { K: 'env:KEY' }, run: { model: 'm1', other: 1 } }, cx: { use: 'codex' }, box: { use: 'remote', machine: 'b', target: 't' } } : undefined),
        harnesses: ['cc', 'cx', 'box'],
        fail: (m: string) => {
          throw new Error(m);
        },
      },
    );
    expect(resolved.local).toEqual({
      dir: join(dir, 'local-exec'),
      instances: {
        cc: { use: 'claude-code', mode: 'pane', executable: '/cfg/bin/claude', configDir: '/c', env: { K: 'env:KEY' }, run: { model: 'm1' } },
        cx: { use: 'codex', mode: 'pane' },
      },
      pane: { default: 'pane' },
    });
    // Launch material (PL-12): the daemon's section is the child's too, its file's path as the config resolves it; without one, nothing (above).
    const withLaunch = executorsModule.config!.resolve(
      { local: {} },
      {
        where: 'executors',
        env: {},
        substitute: (v: unknown) => v,
        path: (p: string) => (p.startsWith('/') ? p : join('/home/someone', p.replace(/^~\//, ''))),
        valueAt: (d: string) => (d === 'dataDir' ? dir : d === 'harnesses' ? { cc: { use: 'claude-code' } } : d === 'launchMaterial' ? { file: '~/launch.md', onFail: 'refuse', extra: 1 } : undefined),
        harnesses: ['cc'],
        fail: (m: string) => {
          throw new Error(m);
        },
      },
    );
    expect(withLaunch.local!.launchMaterial).toEqual({ file: '/home/someone/launch.md', onFail: 'refuse' });

    const db = new DatabaseSync(':memory:');
    const log = new FakeLog();
    const lines: string[] = [];
    const k = { id: 'executors', log: (_l: string, m: string) => lines.push(m), db, events: (key: string, from?: number) => log.events(key, from ?? 0), appendNative: () => {}, stopping: () => false } as unknown as KernelContext;
    const spawned: { command: string; args: string[] }[] = [];
    const killed: string[] = [];
    const fakeSpawn = ((command: string, args: string[]) => {
      spawned.push({ command, args });
      const child = Object.assign(new EventEmitter(), { pid: 4242, exitCode: null as number | null, signalCode: null as string | null, stderr: null, kill: (sig: string) => (killed.push(sig), setTimeout(() => child.emit('exit', null, sig), 5), true) });
      return child;
    }) as never;
    const inst = executorsInstance(k, { ...resolved, listen: { host: '0.0.0.0', port: 0 } }, { pollMs: 50 }, { program: () => ({ command: '/usr/bin/node', args: ['/opt/aio-exec/main.js'] }), spawn: fakeSpawn });
    await inst.start();
    expect(spawned).toHaveLength(1);
    const [cmd] = spawned;
    expect(cmd!.command).toBe('/usr/bin/node');
    const stateDir = join(dir, 'local-exec', 'state');
    const configPath = join(dir, 'local-exec', 'config.json');
    expect(cmd!.args).toEqual(['/opt/aio-exec/main.js', 'run', '--state', stateDir, '--config', configPath]);
    const config = JSON.parse(readFileSync(configPath, 'utf8'));
    const hostId = Object.keys(config.hosts)[0]!;
    expect(config).toMatchObject({ hosts: { [hostId]: { url: expect.stringMatching(/^ws:\/\/127\.0\.0\.1:\d+\/executor$/) } }, harnesses: resolved.local!.instances, cwdRoots: ['/'], defaultCwd: '~', pane: { default: 'pane' } });
    expect(statSync(configPath).mode & 0o777).toBe(0o600);
    const token = join(stateDir, 'hosts', hostId, 'token');
    expect(statSync(token).mode & 0o777).toBe(0o600);
    // The token the child holds is the one the host checks; local is approved, never invited.
    expect(inst.connect({ op: 'list' })).toMatchObject({ ok: true, value: [expect.objectContaining({ name: 'local', state: 'approved' })] });
    const { ExecutorHost } = await import('../src/host.js');
    const host = ExecutorHost.of(db as never, { events: () => [] });
    expect(host.enroll.authenticate(`Bearer ${readFileSync(token, 'utf8')}`)).toMatchObject({ ok: true, machine: { name: 'local' } });
    await inst.stop();
    expect(killed).toEqual(['SIGTERM']);

    // Revoked by the owner: it stays off at the next start.
    host.enroll.revoke('local');
    const again = executorsInstance(k, { ...resolved, listen: { host: '127.0.0.1', port: 0 } }, { pollMs: 50 }, { program: () => ({ command: 'x', args: [] }), spawn: fakeSpawn });
    await again.start();
    cleanup.push(() => again.stop());
    expect(spawned).toHaveLength(1);
    expect(lines.some((l) => l.includes('revoked') && l.includes('aio executor approve local'))).toBe(true);
    // aio executor approve local lets it in again and starts it now, with a fresh token.
    expect(again.connect({ op: 'approve', name: 'local' })).toMatchObject({ ok: true, value: { local: 'started' } });
    expect(spawned).toHaveLength(2);
    expect(host.enroll.authenticate(`Bearer ${readFileSync(token, 'utf8')}`)).toMatchObject({ ok: true, machine: { name: 'local', state: 'approved' } });
    // Revoking it stops the running child at once.
    expect(again.connect({ op: 'revoke', name: 'local' })).toMatchObject({ ok: true });
    await new Promise((r) => setTimeout(r, 20));
    expect(killed).toEqual(['SIGTERM', 'SIGTERM']);
    // Without a program (aio-exec not installed): one line, nothing started.
    const none = executorsInstance(k, { ...resolved, local: { ...resolved.local!, dir: join(dir, 'other') }, listen: { host: '127.0.0.1', port: 0 } }, { pollMs: 50 }, { program: () => undefined, spawn: fakeSpawn });
    await none.start();
    cleanup.push(() => none.stop());
    expect(lines.some((l) => l.includes('not installed'))).toBe(true);
  });

  it('executors.local takes what the headless session of the same name gets: settings, plugins, directories and env (a null kept to unset there, env:NAME kept as a reference, a variable only the env file has given to the child\'s environment); the older harness block and no block give claude-code #PL-9', () => {
    const resolve = (o: { harnesses?: unknown; harness?: unknown; names: string[]; env: Record<string, string> }) =>
      executorsModule.config!.resolve(
        { local: true },
        {
          where: 'executors',
          env: o.env,
          substitute: (v: unknown) => v,
          path: (p: string) => (p.startsWith('/') ? p : join('/cfg', p)),
          valueAt: (d: string) => (d === 'dataDir' ? '/data' : d === 'harnesses' ? o.harnesses : d === 'harness' ? o.harness : undefined),
          harnesses: o.names,
          fail: (m: string) => {
            throw new Error(m);
          },
        },
      ).local!;
    const named = resolve({
      harnesses: { cc: { use: 'claude-code', executable: 'claude', settings: { env: { TOKEN: 'env:AIO_T_TOKEN' } }, settingSources: ['user'], plugins: ['p'], additionalDirectories: ['/d'], extraArgs: { x: null }, env: { GONE: null, K: 'env:AIO_T_FILE', L: 'lit', P: 'env:PATH' } } },
      names: ['cc'],
      env: { AIO_T_FILE: 'from-file', AIO_T_TOKEN: 'tok', ...(process.env.PATH ? { PATH: process.env.PATH } : {}) },
    });
    expect(named.instances).toEqual({
      cc: { use: 'claude-code', mode: 'pane', executable: 'claude', settings: { env: { TOKEN: 'env:AIO_T_TOKEN' } }, settingSources: ['user'], plugins: ['/cfg/p'], additionalDirectories: ['/d'], extraArgs: { x: null }, env: { GONE: null, K: 'env:AIO_T_FILE', L: 'lit', P: 'env:PATH' } },
    });
    // Only what the daemon's own environment lacks; no value is written to the config.
    expect(named.childEnv).toEqual({ AIO_T_FILE: 'from-file', AIO_T_TOKEN: 'tok' });
    // The older block: its claude-code section, with the env-file keys its headless session gets.
    const legacy = resolve({ harness: { 'claude-code': { claudePath: 'bin/claude', run: { model: 'm2' } } }, names: ['claude-code'], env: { ANTHROPIC_BASE_URL_AIO_T: 'https://gw', OTHER_AIO_T: 'x' } });
    expect(legacy.instances).toEqual({ 'claude-code': { use: 'claude-code', mode: 'pane', executable: '/cfg/bin/claude', run: { model: 'm2' } } });
    expect(legacy.childEnv).toEqual({ ANTHROPIC_BASE_URL_AIO_T: 'https://gw' });
    // No block at all: Claude Code is the default kind.
    expect(resolve({ names: ['claude-code'], env: {} }).instances).toEqual({ 'claude-code': { use: 'claude-code', mode: 'pane' } });
    // Legacy codex block emits pane-only codex instance and forwards OPENAI_/CODEX_ env-file vars.
    const legacyCodex = resolve({ harness: { use: 'codex', codex: { bin: 'bin/codex', run: { model: 'm-cx', effort: 'high' } } }, names: ['codex'], env: { OPENAI_API_KEY_AIO_T: 'sk-test', CODEX_HOME_AIO_T: '/tmp/cx', OTHER_AIO_T: 'x' } });
    expect(legacyCodex.instances).toEqual({ codex: { use: 'codex', mode: 'pane', executable: '/cfg/bin/codex', run: { model: 'm-cx', effort: 'high' } } });
    expect(legacyCodex.childEnv).toEqual({ OPENAI_API_KEY_AIO_T: 'sk-test', CODEX_HOME_AIO_T: '/tmp/cx' });
  });

  it('executors.local emits mode: pane for claude-code, codex, and acp with their respective fields and resolves closeIdleMs / maxOpenTabs', () => {
    const dir = mkdtempSync(join(tmpdir(), 'aio-local-kinds-'));
    const resolved = executorsModule.config!.resolve(
      { local: { pane: { default: 'pane', closeIdleMs: 120_000, maxOpenTabs: 8 } } },
      {
        where: 'executors',
        env: { CODEX_ENV_KEY: 'cx-secret', ACP_ENV_KEY: 'acp-secret', ...(process.env.PATH ? { PATH: process.env.PATH } : {}) },
        substitute: (v: unknown) => v,
        path: (p: string) => (p.startsWith('/') ? p : join('/cfg', p)),
        valueAt: (d: string) =>
          d === 'dataDir'
            ? dir
            : d === 'harnesses'
              ? {
                  cc: { use: 'claude-code', executable: 'claude' },
                  cx: {
                    use: 'codex',
                    executable: 'bin/codex',
                    home: 'cx-home',
                    config: { model_provider: 'custom', key: 'env:CODEX_ENV_KEY' },
                    enable: ['web_search'],
                    disable: ['shell'],
                    env: { CX_E: '1', K: null },
                    credentials: { storeDir: 'creds/cx' },
                    run: { model: 'gpt-5', effort: 'high' },
                    profiles: { fast: { model: 'gpt-5-mini' } },
                  },
                  ag: {
                    use: 'acp',
                    command: 'bin/agy',
                    args: ['--stdio'],
                    flavor: 'agy',
                    displayName: 'Agy',
                    planMode: 'plan',
                    compact: '/compact',
                    env: { AGY_TOKEN: 'env:ACP_ENV_KEY', K: null },
                    credentials: {},
                    run: { model: 'gemini-a' },
                    profiles: { p1: { mode: 'plan' } },
                  },
                  br: { use: 'jsonl-bridge' },
                }
              : undefined,
        harnesses: ['cc', 'cx', 'ag', 'br'],
        fail: (m: string) => {
          throw new Error(m);
        },
      },
    );
    expect(resolved.local!.pane).toEqual({ default: 'pane', closeIdleMs: 120_000, maxOpenTabs: 8 });
    expect(resolved.local!.instances).toEqual({
      cc: { use: 'claude-code', mode: 'pane', executable: 'claude' },
      cx: {
        use: 'codex',
        mode: 'pane',
        executable: '/cfg/bin/codex',
        home: '/cfg/cx-home',
        config: { model_provider: 'custom', key: 'env:CODEX_ENV_KEY' },
        enable: ['web_search'],
        disable: ['shell'],
        env: { CX_E: '1', K: null },
        credentials: { storeDir: '/cfg/creds/cx' },
        run: { model: 'gpt-5', effort: 'high' },
        profiles: { fast: { model: 'gpt-5-mini' } },
      },
      ag: {
        use: 'acp',
        mode: 'pane',
        command: '/cfg/bin/agy',
        args: ['--stdio'],
        flavor: 'agy',
        displayName: 'Agy',
        planMode: 'plan',
        compact: '/compact',
        env: { AGY_TOKEN: 'env:ACP_ENV_KEY', K: null },
        credentials: { storeDir: join(dir, 'secrets') },
        run: { model: 'gemini-a' },
        profiles: { p1: { mode: 'plan' } },
      },
    });
    expect(resolved.local!.childEnv).toEqual({ CODEX_ENV_KEY: 'cx-secret', ACP_ENV_KEY: 'acp-secret' });
  });

  it('the local child: started with its env-file variables and a stdin pipe it stops with; quick exits double the delay, a run that lasted starts it over; another aio-exec holding its state is not raced #PL-9', async () => {
    vi.useFakeTimers();
    cleanup.push(() => vi.useRealTimers());
    const dir = mkdtempSync(join(tmpdir(), 'aio-local-child-'));
    const lines: string[] = [];
    const children: (EventEmitter & { stderr: EventEmitter })[] = [];
    const opts: { stdio?: unknown; env?: Record<string, string> }[] = [];
    const fakeSpawn = ((_c: string, _a: string[], o: { stdio?: unknown; env?: Record<string, string> }) => {
      opts.push(o);
      const stderr = Object.assign(new EventEmitter(), { setEncoding: () => {} });
      const child = Object.assign(new EventEmitter(), { pid: 1, exitCode: null, signalCode: null, stdin: null, stderr, kill: () => true });
      children.push(child);
      return child;
    }) as never;
    const host = { hostId: 'h_aaaaaaaaaaaaaaaa', enroll: { localMachine: () => ({ machineId: 'm_x', token: 'aiom_x' }) } } as never;
    const c = new LocalChild({ dir, instances: {}, childEnv: { AIO_T_FILE: 'v' } }, { program: () => ({ command: 'node', args: [] }), spawn: fakeSpawn, restartMs: 1000, stableMs: 60_000 }, (_l, m) => lines.push(m));
    expect(c.start(host, { host: '127.0.0.1', port: 1 })).toBe(true);
    expect(opts[0]).toMatchObject({ stdio: ['pipe', 'ignore', 'pipe'], env: { AIO_T_FILE: 'v', AIO_EXEC_WITH_PARENT: 'stdin' } });
    const delays = () => lines.filter((l) => l.includes('starting it again')).map((l) => /in (\d+) s/.exec(l)![1]);
    children[0]!.emit('exit', 1, null);
    vi.advanceTimersByTime(1000);
    children[1]!.emit('exit', 1, null);
    vi.advanceTimersByTime(2000);
    expect(children).toHaveLength(3);
    vi.advanceTimersByTime(61_000);
    children[2]!.emit('exit', 1, null);
    expect(delays()).toEqual(['1', '2', '1']);
    vi.advanceTimersByTime(1000);
    // Its state directory is another aio-exec's: said once, not started again.
    children[3]!.stderr.emit('data', 'aio exec (local): another executor (pid 77) uses /x/state\n');
    children[3]!.emit('exit', 1, null);
    vi.advanceTimersByTime(120_000);
    expect(children).toHaveLength(4);
    expect(lines.some((l) => l.includes('another aio-exec (pid 77) already runs'))).toBe(true);
    await c.stop();
  });

  it('the local child of a daemon kept by `aio host keep` runs: it never inherits the keeper control its parent has (no IPC channel to it)', async () => {
    // The daemon's own environment under `aio host keep` (keeper supervisor.ts spawnSlotChild).
    const keeperEnv = { AIO_KEEPER_CONTROL: '1', AIO_PREWARM: '0', AIO_KEEPER_GEN: '3', AIO_SLOT: 'b', AIO_SLOTS_DIR: '/k/slots', AIO_SLOT_VERSION: '9.9.9', AIO_SLOT_DIR: '/k/slots/b' };
    for (const [k, v] of Object.entries(keeperEnv)) vi.stubEnv(k, v);
    cleanup.push(() => vi.unstubAllEnvs());
    // What `serveUnderKeeper` does first: the control is the daemon's alone.
    expect(takeKeeperControl()).toEqual({ AIO_KEEPER_CONTROL: '1', AIO_PREWARM: '0', AIO_KEEPER_GEN: '3', AIO_SLOTS_DIR: '/k/slots' });
    const dir = mkdtempSync(join(tmpdir(), 'aio-local-child-kept-'));
    // As `aio-exec run` decides (executor main.ts): keeper control without an IPC channel ends it at once.
    const program = join(dir, 'fake-exec.mjs');
    writeFileSync(program, [
      "if (process.env.AIO_KEEPER_CONTROL === '1') { if (typeof process.send !== 'function') { process.stderr.write('aio exec (local): AIO_KEEPER_CONTROL=1 requires a Node IPC channel\\n'); process.exit(1); } }",
      "process.stderr.write('running ' + JSON.stringify({ gen: process.env.AIO_KEEPER_GEN ?? null, slotsDir: process.env.AIO_SLOTS_DIR ?? null, slotDir: process.env.AIO_SLOT_DIR ?? null }) + '\\n');",
      "process.stdin.resume(); process.stdin.on('end', () => process.exit(0));",
    ].join('\n'));
    const lines: string[] = [];
    const host = { hostId: 'h_aaaaaaaaaaaaaaaa', enroll: { localMachine: () => ({ machineId: 'm_x', token: 'aiom_x' }) } } as never;
    const c = new LocalChild({ dir, instances: {} }, { program: () => ({ command: process.execPath, args: [program] }), restartMs: 60_000 }, (_l, m) => lines.push(m));
    cleanup.push(() => c.stop());
    expect(c.start(host, { host: '127.0.0.1', port: 1 })).toBe(true);
    await vi.waitFor(() => expect(lines.some((l) => l.includes('local executor: running') || l.includes('ended'))).toBe(true), { timeout: 10_000 });
    expect(lines.filter((l) => l.includes('ended') || l.includes('IPC channel'))).toEqual([]);
    // The keeper's control is gone; the release it comes from (the daemon's slot) stays.
    expect(lines.find((l) => l.includes('local executor: running'))).toContain(JSON.stringify({ gen: null, slotsDir: null, slotDir: '/k/slots/b' }));
    await c.stop();
  });
});
