import { describe, expect, it, vi } from 'vitest';
import { SessionInfo, SessionsPastAnswer, errors, type HarnessAdapter, type HarnessPlace, type KernelContext, type ModuleManifest, type ObserveDeclaration, type PlacementMachine, type PlacementObserved } from '@agents-io/protocol';
import { FakeHarness } from '@agents-io/testkit';
import { FEATURES, ModuleRegistry, placementColumn } from '@agents-io/kernel';
import { builtinModules } from '../src/bundle.js';
import { cli } from './cli-helpers.js';
import { daemon, until } from './helpers.js';

/*
 * Machine and hosting on every list entry, and whether a harness process holds a session now
 * (features `sessions.where` and `session.running`, INVARIANTS SI-1 and SI-7; docs/HOSTS.md §4.29;
 * docs/design/session-info §1, increments 1a and 1b): every `sessions` and `sessions.past` entry
 * says where it ran and what ran it, so a display groups by computer and badges rows without a
 * second request; `running` is read only from what this host already holds, and is left out where it
 * cannot be told. The other machine here is a module that provides it (as the executors module
 * does) and answers as its executor would.
 */

const raw = () => ({
  harnesses: { cc: { use: 'claude-code', run: { model: 'sonnet' } } },
  agents: { coder: { harness: 'cc' } },
  defaultAgent: 'coder',
  topicTitles: { enabled: false },
});

const settled = (w: { gw: { sessions(): SessionInfo[] } }, key: string) => until(() => w.gw.sessions().find((s) => s.sessionKey === key)?.state === 'idle');
const info = (w: { gw: { sessions(): SessionInfo[] } }, key: string) => w.gw.sessions().find((s) => s.sessionKey === key)!;

/**
 * `box-a`, as the executors module presents another machine: an adapter whose `placeOf` puts a
 * session there, the `observed` entries its executor last pushed (`observed: undefined`: it sends no
 * list at all), and a counted `query` so a test can prove a listing asks it nothing. `adopt`: it also
 * provides a module agent, so a session of it can be an adopted terminal agent (`observed: true`).
 * `adoptOn`: it provides none and opens that session as a placed session on its observe instance,
 * under the agent `agents.placed` names, as the executors module adopts a terminal.
 */
function boxA(o: { state?: 'ready' | 'away'; observed?: PlacementObserved[]; adopt?: boolean; adoptOn?: string } = {}) {
  const queries: string[] = [];
  let kernel: KernelContext | undefined;
  const observeDecl: ObserveDeclaration = { input: 'none', answers: 'screen', interrupt: 'none', fidelity: 'transcript', where: 'herdr w1:p1', pane: { mux: 'herdr', server: 'default', id: 'w1:p1' } };
  // An adopted agent's binding carries its `observe` with no `origin` (a pane-hosted one says `pane`).
  const fake = new FakeHarness(async (t) => {
    if (o.adopt || o.adoptOn !== undefined) t.emit({ t: 'session.bound', nativeId: 'native-on-box-a', observe: observeDecl });
    t.emit({ t: 'text.snapshot', text: 'echo', final: true }, { audience: 'answer' });
  });
  const machine: PlacementMachine = {
    name: 'box-a',
    self: false,
    hostname: 'box-a.example',
    state: o.state ?? 'ready',
    kinds: ['claude-code'],
    defaultCwd: '~',
    features: ['query'],
    instances: [{ target: 'claude', kind: 'claude-code' }],
    ...(o.observed !== undefined ? { observed: o.observed } : {}),
  };
  const adapter = (m: string, target: string, x: { cwdOf(key: string): string | undefined }): HarnessAdapter => ({
    id: `@${m}/${target}`,
    probe: () => fake.probe(),
    open: (args) => fake.open(args),
    placeOf: (key: string): HarnessPlace => ({ machine: m, machineId: 'm_aaaaaaaaaaaaaaaaaaaa', hostname: 'box-a.example', target, kind: 'claude-code', ...(x.cwdOf(key) !== undefined ? { cwd: x.cwdOf(key)! } : {}) }),
    // As the executors module's adapter does: the machine's own state is the session's (`placement.state`, `caps.available`).
    availabilityOf: () => ({ state: () => machine.state, since: () => undefined, on: () => () => undefined, awayNotice: () => 'box-a is offline' }),
  });
  const module: ModuleManifest = {
    id: 'box',
    kind: 'feature',
    setup: (k) => {
      kernel = k;
      return {
        // A module agent is provided once the kernel is up (it cannot be during setup), as the executors module adopts terminals.
        start: async () => {
          if (o.adopt) k.agents.provide('watched', adapter('box-a', 'observe-claude', { cwdOf: () => '~/src/app' }));
          // As the executors module adopts a terminal: placed on its observe instance, resuming the conversation it found.
          if (o.adoptOn !== undefined) await k.lanes.open(o.adoptOn, k.agents.placed!('@box-a/observe-claude', 'claude-code'), { place: { instance: '@box-a/observe-claude' }, resume: 'native-on-box-a' });
        },
        placement: {
          machines: () => [machine],
          adapterFor: adapter,
          query: async (_m: string, op: string) => {
            queries.push(op);
            return { cwd: '~/src/app', target: 'claude', kind: 'claude-code' };
          },
        },
      };
    },
  };
  return { module, machine, queries, fake, kernel: () => kernel! };
}

const withBox = async (box: { module: ModuleManifest }, dir?: string) =>
  daemon({ raw: raw(), moduleRegistry: new ModuleRegistry([...builtinModules.modules, box.module]), ...(dir !== undefined ? { dir } : {}) });

describe('machine and hosting on every list entry (sessions.where)', () => {
  it('both features are listed; every entry carries placement with a machine and a hosting kind, its times, and the harness version the probe said; sessions.past says the same machine #SI-1', async () => {
    const w = await daemon();
    const c = await w.client();
    const features = await c.features();
    expect(features).toContain('sessions.where');
    expect(features).toContain('session.running');
    expect(FEATURES).toContain('sessions.where');
    expect(FEATURES).toContain('session.running');
    await c.input('s', 'hi');
    await settled(w, 's');
    const s = info(w, 's');
    expect(errors(SessionInfo, s)).toEqual([]);
    // Every listed session has one: machine a name, hosting from the closed union (SI-1).
    for (const e of w.gw.sessions()) {
      expect(e.placement).toBeDefined();
      expect(typeof e.placement!.machine).toBe('string');
      expect(['headless', 'pane', 'terminal']).toContain(e.placement!.hosting);
    }
    expect(s.placement).toMatchObject({ machine: 'local', self: true, hosting: 'headless' });
    // The version is the instance's, from the probe its lane already ran (nothing probes on a listing).
    expect(s.placement!.harness).toMatchObject({ version: '0.0.0' });
    // The index's own times, the same values its earlier-sessions entry has.
    expect(s.createdAt).toEqual(expect.any(Number));
    expect(s.lastAt).toEqual(expect.any(Number));
    const past = await c.sessionsPast();
    expect(errors(SessionsPastAnswer, past)).toEqual([]);
    const entry = past.sessions.find((x) => x.hosted?.sessionKey === 's')!;
    expect(entry.machine).toBe(s.placement!.machine);
    expect(entry.hosting).toBe(s.placement!.hosting);
    expect(entry.createdAt).toBe(s.createdAt);
    expect(entry.lastAt).toBe(s.lastAt);
    expect(entry.version).toBe('0.0.0');
  });

  it('a session that ran on another machine keeps that machine when its module is gone: from its own records, never local; self is false and no state is said; its earlier-sessions entry agrees #SI-1', async () => {
    const box = boxA();
    const w = await withBox(box);
    const c = await w.client();
    const a = await c.createSession({ machine: 'box-a', cwd: '~/src/app', input: { content: [{ type: 'text', text: 'hi' }] } });
    await until(() => w.gw.hub.log.read(a.sessionKey, 0).some((e) => e.body.t === 'turn.completed'));
    expect(info(w, a.sessionKey).placement).toMatchObject({ machine: 'box-a', self: false, state: 'ready' });
    await w.stop();
    // The daemon comes back without the module that provides box-a (as a stopped executors module leaves it):
    // no adapter answers for the session, so the machine comes from its records (SI-1), not from `local`.
    const again = await daemon({ raw: raw(), dir: w.dir });
    const p = info(again, a.sessionKey).placement!;
    expect(p.machine).toBe('box-a');
    expect(p.self).toBe(false);
    expect(p).not.toHaveProperty('state');
    // Nothing of that machine can be read now, so whether a process holds it cannot be told (SI-7).
    expect(p).not.toHaveProperty('running');
    const past = await (await again.client()).sessionsPast();
    expect(past.sessions.find((x) => x.hosted?.sessionKey === a.sessionKey)!.machine).toBe('box-a');
  });

  it('a session whose agent is no longer configured is still listed with its machine and hosting #SI-1', async () => {
    const w = await daemon({ raw: raw() });
    const c = await w.client();
    await c.input('s', 'hi');
    await settled(w, 's');
    await w.stop();
    // Its agent is gone from the config: `sessionRun` cannot plan it any more.
    const again = await daemon({ raw: { ...raw(), agents: { other: { harness: 'cc' } }, defaultAgent: 'other' }, dir: w.dir });
    const p = info(again, 's').placement!;
    expect(p.machine).toBe('local');
    expect(p.hosting).toBe('headless');
  });
});

describe('whether a harness process holds the session (session.running)', () => {
  it('true while its lane holds the harness, false once that lane is closed; a listing asks no machine for it #SI-7', async () => {
    const box = boxA();
    const w = await withBox(box);
    const c = await w.client();
    await c.input('s', 'hi');
    await settled(w, 's');
    expect(info(w, 's').placement!.running).toBe(true);
    expect(placementColumn(info(w, 's').placement!)).not.toContain('not running');
    const gw = w.gw as unknown as { lanes: Map<string, { harnessOpen(): boolean }>; closeLane(key: string, lane: unknown, reason: string): Promise<void> };
    await gw.closeLane('s', gw.lanes.get('s'), 'test');
    const p = info(w, 's').placement!;
    expect(p.running).toBe(false);
    // The text says it too, for whoever reads the CLI rather than --json.
    expect(placementColumn(p)).toContain('(not running)');
    // SI-1: listing reads no whole log and asks no executor.
    const read = vi.spyOn(w.gw.hub.log, 'read');
    const before = box.queries.length;
    w.gw.sessions();
    await (await w.client()).sessionsPast();
    expect(read).not.toHaveBeenCalled();
    expect(box.queries.length).toBe(before);
    read.mockRestore();
  });

  it('left out, never a string, while the machine is away #SI-7', async () => {
    const box = boxA();
    const w = await withBox(box);
    const c = await w.client();
    const a = await c.createSession({ machine: 'box-a', cwd: '~/src/app', input: { content: [{ type: 'text', text: 'hi' }] } });
    await until(() => w.gw.hub.log.read(a.sessionKey, 0).some((e) => e.body.t === 'turn.completed'));
    expect(info(w, a.sessionKey).placement!.running).toBe(true);
    box.machine.state = 'away';
    const p = info(w, a.sessionKey).placement!;
    expect(p.state).toBe('away');
    expect(p).not.toHaveProperty('running');
    expect(placementColumn(p)).not.toContain('not running');
  });

  it('an adopted terminal agent runs while its machine still lists it, whatever its state; gone from the list it does not; a machine that sends no list cannot say #SI-7', async () => {
    const entry = (state: string): PlacementObserved => ({ ref: 'd_aaaaaaaaaa', kind: 'claude-code', startedAt: 1, where: { mux: 'herdr' }, pane: { mux: 'herdr', server: 'default', id: 'w1:p1' }, nativeId: 'native-on-box-a', state, bound: true, sessionKey: 'watched:one' });
    const box = boxA({ adopt: true, observed: [entry('idle')] });
    const w = await withBox(box);
    const c = await w.client();
    await c.input('watched:one', 'hi');
    await settled(w, 'watched:one');
    const p = info(w, 'watched:one').placement!;
    expect(p).toMatchObject({ machine: 'box-a', hosting: 'pane', startedBy: 'person' });
    expect(p).not.toHaveProperty('observed');
    // Its `state` is what the agent is doing, not whether its process lives: an idle terminal runs.
    expect(p.running).toBe(true);
    box.machine.observed = [entry('running')];
    expect(info(w, 'watched:one').placement!.running).toBe(true);
    // Gone from the latest list: nothing holds it any more.
    box.machine.observed = [];
    expect(info(w, 'watched:one').placement!.running).toBe(false);
    // A machine that sends no list at all cannot say either way.
    box.machine.observed = undefined;
    expect(info(w, 'watched:one').placement!).not.toHaveProperty('running');
  });

  it('an adopted terminal placed on its machine\'s observe instance runs on that placed adapter under a configured agent: observed, in a terminal, its harness that instance, its agent the default one (no agent runs claude-code on box-a), placed and listed so after a restart (decisions 56, 68) #PL-1', async () => {
    const box = boxA({ adoptOn: 'adopted:one' });
    const w = await withBox(box);
    const c = await w.client();
    await c.input('adopted:one', 'hi');
    await settled(w, 'adopted:one');
    expect(info(w, 'adopted:one').placement).toMatchObject({ machine: 'box-a', hosting: 'pane', startedBy: 'person', harness: { instance: '@box-a/observe-claude', target: 'observe-claude' } });
    expect(w.gw.adminSessions().sessions.find((s) => s.sessionKey === 'adopted:one')).toMatchObject({ agent: 'coder' });
    // Its turn ran there, never on the agent's own harness.
    expect(w.gw.hub.log.read('adopted:one', 0).find((e) => e.body.t === 'turn.started')?.body).toMatchObject({ run: { harness: '@box-a/observe-claude' } });
    await w.stop();
    // Restarted, with no lane open: still placed on that machine's observe instance under its agent; a terminal holds it
    // again once its module follows it again (as for any session a person resumed by hand, decision 68).
    const again = await withBox(boxA(), w.dir);
    expect(info(again, 'adopted:one').placement).toMatchObject({ machine: 'box-a', harness: { instance: '@box-a/observe-claude' } });
    expect(again.gw.adminSessions().sessions.find((s) => s.sessionKey === 'adopted:one')).toMatchObject({ agent: 'coder' });
    await again.stop();
  });

  it('a native entry nothing hosted is never badged headless: terminal while a process holds it, else unknown #SI-1 #SI-7', async () => {
    const w = await daemon();
    const c = await w.client();
    await c.input('s', 'hi');
    await settled(w, 's');
    const past = await c.sessionsPast();
    for (const e of past.sessions) {
      if (e.hosted) expect(e.hosting).not.toBe('unknown');
      else expect(e.hosting).not.toBe('headless');
    }
  });

  it('aio sessions --json carries the new fields as the frame answered them #SI-1', async () => {
    const w = await daemon();
    const c = await w.client();
    await c.input('s', 'hi');
    await settled(w, 's');
    const json = JSON.parse((await cli(['sessions', '--json', '--socket', w.config.socketPath])).out) as SessionInfo[];
    expect(json.find((s) => s.sessionKey === 's')).toEqual(info(w, 's'));
  });

  it('an adopted terminal agent never gets the default agent model on placement, listing, session.config, or turn.started; once reported it keeps the reported model #PL-1', async () => {
    const entry: PlacementObserved = { ref: 'd_bbbbbbbbbb', kind: 'codex', startedAt: 1, where: { mux: 'herdr' }, pane: { mux: 'herdr', server: 'default', id: 'w1:p2' }, nativeId: 'native-cx', state: 'idle', bound: true, sessionKey: 'watched:cx' };
    const observeDecl: ObserveDeclaration = { input: 'pane', answers: 'none', interrupt: 'none', fidelity: 'transcript', where: 'herdr w1:p2', pane: { mux: 'herdr', server: 'default', id: 'w1:p2' } };
    let emitReady = false;
    const fake = new FakeHarness(async (t) => {
      t.emit({ t: 'session.bound', nativeId: 'native-cx', observe: observeDecl });
      if (emitReady) t.emit({ t: 'session.ready', nativeId: 'native-cx', model: 'codex-reported-1' });
      t.emit({ t: 'text.snapshot', text: 'ok', final: true }, { audience: 'answer' });
    });
    const machine: PlacementMachine = { name: 'box-a', self: false, hostname: 'box-a.example', state: 'ready', kinds: ['codex'], defaultCwd: '~', features: ['query'], instances: [], observed: [entry] };
    const adapter: HarnessAdapter = {
      id: '@box-a/observe-codex',
      probe: () => fake.probe(),
      open: (args) => fake.open(args),
      placeOf: (): HarnessPlace => ({ machine: 'box-a', machineId: 'm_aaaaaaaaaaaaaaaaaaaa', hostname: 'box-a.example', target: 'observe-codex', kind: 'codex', cwd: '~/src/app' }),
      availabilityOf: () => ({ state: () => 'ready', since: () => undefined, on: () => () => undefined, awayNotice: () => 'away' }),
    };
    const mod: ModuleManifest = {
      id: 'box-cx',
      kind: 'feature',
      setup: (k) => ({
        start: async () => k.agents.provide('watched', adapter),
        placement: { machines: () => [machine], adapterFor: () => adapter },
      }),
    };
    const w = await withBox({ module: mod });
    const c = await w.client();
    // Turn 1: no session.ready yet — placement, listing, session.config, and turn.started must never carry the default agent's `sonnet`.
    await c.input('watched:cx', 'first');
    await settled(w, 'watched:cx');
    const p1 = info(w, 'watched:cx').placement!;
    expect(p1.startedBy).toBe('person');
    expect(p1.modelId).toBeUndefined();
    const past1 = (await c.sessionsPast()).sessions.find((s) => s.hosted?.sessionKey === 'watched:cx')!;
    expect(past1.model).toBeUndefined();
    expect(w.gw.sessionConfig('watched:cx')).toMatchObject({ model: null, modelId: null });
    const started1 = w.gw.hub.log.read('watched:cx', 0).find((e) => e.body.t === 'turn.started')!.body as { run?: { model?: string } };
    expect(started1.run?.model ?? '').toBe('');

    // Turn 2: harness reports `codex-reported-1` — placement and listing show it, and a subsequent turn does not overwrite it.
    emitReady = true;
    await c.input('watched:cx', 'second');
    await settled(w, 'watched:cx');
    expect(info(w, 'watched:cx').placement!.modelId).toBe('codex-reported-1');
    const past2 = (await c.sessionsPast()).sessions.find((s) => s.hosted?.sessionKey === 'watched:cx')!;
    expect(past2.model).toBe('codex-reported-1');

    emitReady = false;
    await c.input('watched:cx', 'third');
    await settled(w, 'watched:cx');
    expect(info(w, 'watched:cx').placement!.modelId).toBe('codex-reported-1');
  });

  it('an exited observed session reports placement.running=false, state=ended, endedAt, and live=false across claude-code, codex, and agy while staying in sessions.past #SI-7', async () => {
    const kinds = ['claude-code', 'codex', 'agy'] as const;
    const entries: PlacementObserved[] = kinds.map((kind, i) => ({
      ref: `d_exit00000${i}`,
      kind,
      startedAt: 1,
      where: { mux: 'herdr' },
      pane: { mux: 'herdr', server: 'default', id: `w1:p${i + 1}` },
      nativeId: `native-exit-${kind}`,
      state: 'idle',
      bound: true,
      sessionKey: `watched:exit-${kind}`,
    }));
    const triggers = new Map<string, () => void>();
    const machine: PlacementMachine = { name: 'box-a', self: false, hostname: 'box-a.example', state: 'ready', kinds: [...kinds], defaultCwd: '~', features: ['query'], instances: [], observed: [...entries] };
    const adapter: HarnessAdapter = {
      id: '@box-a/observe',
      probe: async () => ({
        version: 'observe-1',
        caps: { steer: 'none', interrupt: false, approvals: false, questions: false, tokenDeltas: false, cancelQueued: false, injectWithoutTurn: false, resume: false, switchModelMidSession: false, switchProfileMidSession: false, switchEffortMidSession: false },
      }),
      open: async (args) => {
        const kind = kinds.find((k) => args.sessionKey.endsWith(k))!;
        const nativeId = `native-exit-${kind}`;
        const queue: import('@agents-io/protocol').HarnessEvent[] = [
          { ts: Date.now(), level: 'primary', audience: 'status', durability: 'durable', body: { t: 'session.bound', nativeId, observe: { input: 'none', answers: 'none', interrupt: 'none', fidelity: 'transcript', where: 'herdr' } } },
        ];
        let done = false;
        let wake: (() => void) | undefined;
        triggers.set(args.sessionKey, () => {
          queue.push({ ts: Date.now(), level: 'primary', audience: 'status', durability: 'durable', body: { t: 'notice', code: 'session_ended', message: 'the terminal agent exited' } });
          done = true;
          wake?.();
          wake = undefined;
        });
        return {
          nativeId: () => nativeId,
          startTurn: async () => {},
          steer: async () => ({ applied: false as const }),
          interrupt: async () => {},
          respond: async () => {},
          close: async () => {
            done = true;
            wake?.();
          },
          events: {
            async *[Symbol.asyncIterator]() {
              for (;;) {
                const ev = queue.shift();
                if (ev) {
                  yield ev;
                  continue;
                }
                if (done) return;
                await new Promise<void>((r) => (wake = r));
              }
            },
          },
        };
      },
      placeOf: (key): HarnessPlace => {
        const kind = kinds.find((k) => key.endsWith(k))!;
        return { machine: 'box-a', machineId: 'm_aaaaaaaaaaaaaaaaaaaa', hostname: 'box-a.example', target: `observe-${kind}`, kind, cwd: '~/src/app' };
      },
      availabilityOf: () => ({ state: () => 'ready', since: () => undefined, on: () => () => undefined, awayNotice: () => 'away' }),
    };
    const mod: ModuleManifest = {
      id: 'box-exit',
      kind: 'feature',
      setup: (k) => ({
        start: async () => {
          k.agents.provide('watched', adapter);
          for (const kind of kinds) await k.lanes.open(`watched:exit-${kind}`, 'watched', { eager: true });
        },
        placement: { machines: () => [machine], adapterFor: () => adapter },
      }),
    };
    const w = await withBox({ module: mod });
    const c = await w.client();
    for (const kind of kinds) {
      const key = `watched:exit-${kind}`;
      await until(() => info(w, key)?.placement?.startedBy === 'person');
      expect(info(w, key)).toMatchObject({ state: 'idle', live: true, placement: { running: true, startedBy: 'person' } });
      expect(info(w, key).endedAt).toBeUndefined();
    }

    // Trigger process exit for all three harnesses.
    machine.observed = [];
    for (const kind of kinds) triggers.get(`watched:exit-${kind}`)!();

    for (const kind of kinds) {
      const key = `watched:exit-${kind}`;
      await until(() => info(w, key)?.live === false && info(w, key)?.endedAt !== undefined);
      const s = info(w, key);
      expect(errors(SessionInfo, s)).toEqual([]);
      expect(s.state).toBe('ended');
      expect(typeof s.endedAt).toBe('number');
      expect(s.live).toBe(false);
      expect(s.placement?.running).toBe(false);
    }

    // All three remain in sessions.past with hosted.state === 'ended'.
    const past = await c.sessionsPast();
    for (const kind of kinds) {
      const key = `watched:exit-${kind}`;
      const entry = past.sessions.find((x) => x.hosted?.sessionKey === key);
      expect(entry).toBeDefined();
      expect(entry!.hosted?.state).toBe('ended');
      expect(entry!.running).toBe(false);
    }

    // Restarting on the persisted database preserves endedAt and state=ended (and backfills ended_seq cleanly).
    await w.stop();
    const again = await withBox({ module: { ...mod, setup: () => ({ placement: { machines: () => [machine], adapterFor: () => adapter } }) } }, w.dir);
    for (const kind of kinds) {
      const s = info(again, `watched:exit-${kind}`);
      expect(s.state).toBe('ended');
      expect(typeof s.endedAt).toBe('number');
      expect(s.placement?.running).toBe(false);
    }
    await again.stop();
  });
});
