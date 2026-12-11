import { describe, expect, it } from 'vitest';
import type {
  BodyOf,
  Decision,
  HarnessAdapter,
  HarnessAvailability,
  HarnessEvent,
  HarnessOpenArgs,
  HarnessPlace,
  HarnessSession,
  InputRecord,
  KernelContext,
  ModuleManifest,
  ObserveDeclaration,
  RunSpec,
  SessionEvent,
  SteerResult,
} from '@agents-io/protocol';
import { AsyncQueue } from '@agents-io/testkit';
import { ModuleRegistry } from '@agents-io/kernel';
import { builtinModules } from '../src/bundle.js';
import type { HarnessDeclares } from './declares.js';
import { daemon, tmp, until } from './helpers.js';

const of = (evs: SessionEvent[], t: string) => evs.map((e) => e.body).filter((b) => b.t === t);

/**
 * A controllable observe-like adapter that supports detach (like RemoteHarness) and pushes events on demand:
 * one adapter for every machine, each session's machine its own (`machineOf`), and whether that machine is
 * there (`availabilityOf`), as the executors module's observe adapter.
 */
function controllableObserve(id = 'observe', o: { machineOf?: (key: string) => string; machines?: ReturnType<typeof fakeMachines> } = {}) {
  const opens: HarnessOpenArgs[] = [];
  const starts: { sessionKey: string; machine: string; turnId: string; inputIds: string[] }[] = [];
  let detached = 0;
  let closed = 0;
  let interrupted = 0;
  let current: { queue: AsyncQueue<HarnessEvent>; nativeId?: string } | undefined;

  const machineOf = o.machineOf ?? (() => 'local');
  const adapter: HarnessAdapter = {
    id,
    adopts: true,
    keepsQueue: true,
    ...(o.machines ? { availabilityOf: (key: string) => o.machines!.availability(machineOf(key)) } : {}),
    async probe() {
      return {
        version: 'observe',
        caps: {
          steer: 'none',
          interrupt: true,
          approvals: true,
          questions: true,
          tokenDeltas: false,
          cancelQueued: false,
          injectWithoutTurn: false,
          resume: false,
          switchModelMidSession: false,
          switchProfileMidSession: false,
          switchEffortMidSession: false,
        },
      };
    },
    placeOf(): HarnessPlace {
      return { machine: 'local', self: true, target: 'observe-claude', kind: 'claude-code', cwd: '~/work' };
    },
    async detach() {
      detached += 1;
      current?.queue.close();
      current = undefined;
    },
    async open(args: HarnessOpenArgs): Promise<HarnessSession> {
      opens.push(args);
      const queue = new AsyncQueue<HarnessEvent>();
      const state = { queue, nativeId: args.resume };
      current = state;
      return {
        events: queue,
        nativeId: () => state.nativeId,
        async startTurn(turnId: string, inputs: InputRecord[], _run?: RunSpec) {
          starts.push({ sessionKey: args.sessionKey, machine: machineOf(args.sessionKey), turnId, inputIds: inputs.map((i) => i.inputId) });
        },
        async steer(_inputs: InputRecord[], _expectedTurnId: string): Promise<SteerResult> {
          return 'not_steerable';
        },
        async interrupt() {
          interrupted += 1;
        },
        async respond(_requestId: string, _decision: Decision) {},
        async close() {
          closed += 1;
          queue.close();
        },
      };
    },
  };

  const push = (e: Omit<HarnessEvent, 'ts' | 'level' | 'audience' | 'durability'> & Partial<HarnessEvent>) => {
    if (!current) throw new Error('observe session not open');
    if (e.body.t === 'session.bound') current.nativeId = e.body.nativeId;
    current.queue.push({
      ts: Date.now(),
      level: 'primary',
      audience: e.body.t === 'text.snapshot' ? 'answer' : 'status',
      durability: 'durable',
      ...e,
    } as HarnessEvent);
  };

  return {
    adapter,
    opens,
    starts,
    push,
    stats: () => ({ detached, closed, interrupted }),
  };
}

/** A feature module that provides `observe` in `start()` and reopens adopted sessions, like `executors`. */
function observeModule(obs: ReturnType<typeof controllableObserve>, reopenKeys: string[]) {
  let kernel: KernelContext | undefined;
  const manifest: ModuleManifest = {
    id: 'test-observe',
    kind: 'feature',
    setup: (k) => {
      kernel = k;
      return {
        start: async () => {
          k.agents.provide?.('observe', obs.adapter);
          for (const key of reopenKeys) {
            await k.lanes.open(key, 'observe', { eager: true });
          }
        },
      };
    },
  };
  return { manifest, kernel: () => kernel! };
}

/** Machines that come and go, each with one availability (as `RemoteHarness` keeps one per machine). */
function fakeMachines() {
  const all = new Map<string, { live: boolean; since: number; listeners: Set<(s: 'ready' | 'away') => void>; av?: HarnessAvailability }>();
  const of = (name: string) => {
    let m = all.get(name);
    if (!m) all.set(name, (m = { live: false, since: Date.now(), listeners: new Set() }));
    return m;
  };
  return {
    availability(name: string): HarnessAvailability {
      const m = of(name);
      return (m.av ??= {
        state: () => (m.live ? 'ready' : 'away'),
        since: () => (m.live ? undefined : m.since),
        on: (cb) => {
          m.listeners.add(cb);
          return () => m.listeners.delete(cb);
        },
        awayNotice: () => `${name} is offline. Your message is queued and will run when it is back.`,
        expireAfterMs: 7 * 24 * 60 * 60 * 1000,
      });
    },
    setLive(name: string, live: boolean): void {
      const m = of(name);
      if (m.live === live) return;
      m.live = live;
      if (!live) m.since = Date.now();
      for (const l of [...m.listeners]) l(live ? 'ready' : 'away');
    },
  };
}

const baseRaw = () => ({
  harnesses: { cc: { use: 'claude-code', run: { model: 'default-model' } } },
  agents: { coder: { harness: 'cc' } },
  defaultHarness: 'cc',
  defaultAgent: 'coder',
  topicTitles: { enabled: false },
});

describe('observed sessions across daemon restarts', () => {
  for (const kind of ['claude-code', 'codex', 'agy'] as const) {
    it(`observed ${kind} session mid-turn at restart is never bound to default harness, detaches cleanly, and finishes when transcript says so #OV-6 #RS-5`, async () => {
      const dir = tmp();
      const key = `observe:m_machine001/native-${kind}-1`;
      const nativeId = `m_machine001/native-${kind}-1`;
      const decl: ObserveDeclaration =
        kind === 'claude-code'
          ? { input: 'pane', answers: 'screen', interrupt: 'keys', fidelity: 'transcript', where: 'herdr default w1:p1', pane: { mux: 'herdr', server: 'default', id: 'w1:p1' } }
          : { input: 'none', answers: 'none', interrupt: 'none', fidelity: 'transcript', where: 'herdr default w1:p2', pane: { mux: 'herdr', server: 'default', id: 'w1:p2' } };

      const obs1 = controllableObserve('observe');
      const mod1 = observeModule(obs1, []);
      const w1 = await daemon({
        dir,
        raw: baseRaw(),
        moduleRegistry: new ModuleRegistry([...builtinModules.modules, mod1.manifest]),
      });

      await mod1.kernel().lanes.open(key, 'observe', { eager: true, resume: nativeId });
      obs1.push({ body: { t: 'session.bound', nativeId, observe: decl } });
      obs1.push({ turnId: 'o:turn-1', body: { t: 'turn.started', turnId: 'o:turn-1', inputIds: [], replyRoute: null, initiator: 'foreign' } });
      obs1.push({
        turnId: 'o:turn-1',
        itemId: 'tool-1',
        level: 'detail',
        audience: 'commentary',
        body: { t: 'item.started', item: { itemId: 'tool-1', type: 'command', title: 'Bash: ls', status: 'running' } },
      });
      await until(() => w1.gw.hub.snapshot(key).turn?.turnId === 'o:turn-1');
      expect(w1.harness.sessions).toHaveLength(0);

      // Stop daemon mid-turn: observe lane must detach, not close or interrupt.
      await w1.stop();
      expect(obs1.stats().detached).toBeGreaterThanOrEqual(1);
      expect(obs1.stats().closed).toBe(0);
      expect(obs1.stats().interrupted).toBe(0);

      // Restart daemon while turn o:turn-1 is still open in the log.
      const obs2 = controllableObserve('observe');
      const mod2 = observeModule(obs2, [key]);
      const w2 = await daemon({
        dir,
        raw: baseRaw(),
        moduleRegistry: new ModuleRegistry([...builtinModules.modules, mod2.manifest]),
      });

      // Default harness must NEVER be opened; no host_restarted ambiguous completion; no configured agent pinned.
      expect(w2.harness.sessions).toHaveLength(0);
      expect(w2.gw.records.agentOf(key)).toBeUndefined();
      const eventsAfterStart = w2.gw.hub.log.read(key, 0);
      expect(of(eventsAfterStart, 'turn.completed')).toEqual([]);
      expect(eventsAfterStart.every((e) => e.harness === 'observe')).toBe(true);
      expect(obs2.opens).toHaveLength(1);
      expect(obs2.opens[0]!.resume).toBe(nativeId);

      // Wait a tick to ensure no deferred settleLeftover fires.
      await new Promise((r) => setTimeout(r, 40));
      expect(of(w2.gw.hub.log.read(key, 0), 'turn.completed')).toEqual([]);

      // Observe resumes streaming the running turn and completes it normally.
      obs2.push({
        turnId: 'o:turn-1',
        itemId: 'tool-1',
        level: 'detail',
        audience: 'commentary',
        body: { t: 'item.completed', item: { itemId: 'tool-1', type: 'command', title: 'Bash: ls', status: 'completed', result: { preview: 'ok', truncated: false, isError: false } } },
      });
      obs2.push({ turnId: 'o:turn-1', body: { t: 'text.snapshot', text: 'Done.', final: true } });
      obs2.push({ turnId: 'o:turn-1', body: { t: 'turn.completed', turnId: 'o:turn-1', status: 'completed' } });
      await until(() => w2.gw.hub.snapshot(key).turn === null);

      const completed = of(w2.gw.hub.log.read(key, 0), 'turn.completed');
      expect(completed).toEqual([expect.objectContaining({ turnId: 'o:turn-1', status: 'completed' })]);
      expect(w2.harness.sessions).toHaveLength(0);
    });
  }

  it('an observed session keeps what was queued for its away machine across a restart and runs it there when it is back, as a hosted session does #HX-9 #RS-6', async () => {
    const dir = tmp();
    const machines = fakeMachines();
    const obsKey = 'observe:m_machine001/native-away-1';
    const obsNative = 'm_machine001/native-away-1';
    const hostedKey = 'coder:hosted-away-1';
    const decl: ObserveDeclaration = { input: 'pane', answers: 'screen', interrupt: 'keys', fidelity: 'transcript', where: 'herdr default w1:p1', pane: { mux: 'herdr', server: 'default', id: 'w1:p1' } };
    // Both sessions run on box-a: the observed one through the observe adapter, the hosted one on the configured instance.
    const machineOf = () => 'box-a';
    const hostedDeclares = { adopts: true, keepsQueue: true, detach: async () => {}, availabilityOf: () => machines.availability('box-a') } as unknown as HarnessDeclares;
    const route = (conversationId: string) => ({ channel: 'fake', account: 'default', conversationId });
    const input = (inputId: string, conversationId: string): InputRecord => ({
      inputId,
      origin: { kind: 'human', principal: { id: 'fake:alice', labels: ['owner'] }, evidence: 'platform_signed', via: 'fake:default:c1', adapter: 'fake' },
      content: [{ type: 'text', text: `hello ${inputId}` }],
      replyRoute: route(conversationId),
      channelContext: {},
    });
    const awayNotices = (evs: SessionEvent[]) => (of(evs, 'notice') as BodyOf<'notice'>[]).filter((b) => b.code === 'executor_away');

    const obs1 = controllableObserve('observe', { machineOf, machines });
    const mod1 = observeModule(obs1, []);
    const w1 = await daemon({ dir, raw: baseRaw(), declares: hostedDeclares, moduleRegistry: new ModuleRegistry([...builtinModules.modules, mod1.manifest]) });
    await mod1.kernel().lanes.open(obsKey, 'observe', { eager: true, resume: obsNative });
    obs1.push({ body: { t: 'session.bound', nativeId: obsNative, observe: decl } });
    await until(() => w1.gw.hub.log.read(obsKey, 0).some((e) => e.body.t === 'session.bound'));

    // box-a is away: each input is admitted, held by the away gate, and its sender told once.
    const obsLane = w1.gw.lane(obsKey);
    const hostedLane = w1.gw.lane(hostedKey);
    expect(await obsLane.command({ type: 'input', sessionKey: obsKey, input: input('in_obs', 'c-obs'), mode: 'queue' })).toMatchObject({ ok: true });
    expect(await hostedLane.command({ type: 'input', sessionKey: hostedKey, input: input('in_hosted', 'c-hosted'), mode: 'queue' })).toMatchObject({ ok: true });
    for (const [lane, key, conv] of [[obsLane, obsKey, 'c-obs'], [hostedLane, hostedKey, 'c-hosted']] as const) {
      expect(lane.available()).toBe('away');
      await until(() => awayNotices(w1.gw.hub.log.read(key, 0)).length === 1);
      expect(awayNotices(w1.gw.hub.log.read(key, 0))).toEqual([
        { t: 'notice', code: 'executor_away', message: 'box-a is offline. Your message is queued and will run when it is back.', replyRoute: route(conv) },
      ]);
      expect(of(w1.gw.hub.log.read(key, 0), 'turn.started')).toEqual([]);
    }
    expect(obs1.starts).toEqual([]);
    await w1.stop();

    // The host restarts while box-a is still away: nothing queued is lost, nothing runs, no second notice.
    const obs2 = controllableObserve('observe', { machineOf, machines });
    const mod2 = observeModule(obs2, [obsKey]);
    const w2 = await daemon({ dir, raw: baseRaw(), declares: hostedDeclares, moduleRegistry: new ModuleRegistry([...builtinModules.modules, mod2.manifest]) });
    await new Promise((r) => setTimeout(r, 40));
    for (const key of [obsKey, hostedKey]) {
      const evs = w2.gw.hub.log.read(key, 0);
      expect(of(evs, 'input.rejected')).toEqual([]);
      expect(of(evs, 'turn.started')).toEqual([]);
      expect(awayNotices(evs)).toHaveLength(1);
      expect(w2.gw.lane(key).available()).toBe('away');
      expect(w2.gw.lane(key).queued()).toEqual([key === obsKey ? 'in_obs' : 'in_hosted']);
    }
    expect(obs2.starts).toEqual([]);

    // box-a is back: each queued input runs there, once.
    machines.setLive('box-a', true);
    await until(() => obs2.starts.length === 1);
    expect(obs2.starts).toEqual([{ sessionKey: obsKey, machine: 'box-a', turnId: expect.any(String), inputIds: ['in_obs'] }]);
    await until(() => (of(w2.gw.hub.log.read(hostedKey, 0), 'turn.started') as BodyOf<'turn.started'>[]).some((b) => b.inputIds.includes('in_hosted')));
    for (const key of [obsKey, hostedKey]) {
      expect(of(w2.gw.hub.log.read(key, 0), 'input.rejected')).toEqual([]);
      expect(awayNotices(w2.gw.hub.log.read(key, 0))).toHaveLength(1);
    }
    await new Promise((r) => setTimeout(r, 40));
    expect(obs2.starts).toHaveLength(1);
  });

  it('heals an already-damaged observed session (stale agent pin + stray default-harness events) on next start #OV-6 #RS-5', async () => {
    const dir = tmp();
    const key = 'observe:m_machine001/native-damaged-1';
    const observeNativeId = 'm_machine001/native-damaged-1';
    const decl: ObserveDeclaration = { input: 'pane', answers: 'screen', interrupt: 'keys', fidelity: 'transcript', where: 'herdr default w1:p1', pane: { mux: 'herdr', server: 'default', id: 'w1:p1' } };

    // First daemon run: seed the observed session, then simulate prior restart damage.
    const obs1 = controllableObserve('observe');
    const mod1 = observeModule(obs1, []);
    const w1 = await daemon({
      dir,
      raw: baseRaw(),
      moduleRegistry: new ModuleRegistry([...builtinModules.modules, mod1.manifest]),
    });
    await mod1.kernel().lanes.open(key, 'observe', { eager: true, resume: observeNativeId });
    obs1.push({ body: { t: 'session.bound', nativeId: observeNativeId, observe: decl } });
    obs1.push({ turnId: 'o:t1', body: { t: 'turn.started', turnId: 'o:t1', inputIds: [], replyRoute: null, initiator: 'foreign' } });
    await until(() => w1.gw.hub.snapshot(key).turn?.turnId === 'o:t1');

    // Simulate the old bug's damage in the log and daemon_session_agents table.
    w1.gw.records.setAgent(key, 'coder');
    w1.gw.hub.append(key, {
      ts: Date.now(),
      harness: 'cc',
      generation: 1,
      level: 'primary',
      audience: 'status',
      durability: 'durable',
      turnId: 'o:t1',
      body: { t: 'turn.completed', turnId: 'o:t1', status: 'ambiguous', error: { code: 'host_restarted', retryable: false, message: 'turn was running when the previous host stopped' } },
    });
    w1.gw.hub.append(key, {
      ts: Date.now(),
      harness: 'cc',
      generation: 2,
      level: 'primary',
      audience: 'status',
      durability: 'durable',
      body: { t: 'session.bound', nativeId: 'stray-default-session-id' },
    });
    w1.gw.hub.append(key, {
      ts: Date.now(),
      harness: 'cc',
      generation: 2,
      level: 'primary',
      audience: 'status',
      durability: 'durable',
      body: { t: 'notice', code: 'other', message: 'claude process ended: No conversation found with session ID: stray-default-session-id' },
    });
    await w1.stop();

    // Next start must heal automatically: clear stale pin, never open cc, reopen observe with observeNativeId.
    const obs2 = controllableObserve('observe');
    const mod2 = observeModule(obs2, [key]);
    const w2 = await daemon({
      dir,
      raw: baseRaw(),
      moduleRegistry: new ModuleRegistry([...builtinModules.modules, mod2.manifest]),
    });

    expect(w2.harness.sessions).toHaveLength(0);
    expect(w2.gw.records.agentOf(key)).toBeUndefined();
    expect(obs2.opens).toHaveLength(1);
    expect(obs2.opens[0]!.resume).toBe(observeNativeId);

    // Observe emits session.bound and a subsequent turn: the stray error rows are no longer last.
    obs2.push({ body: { t: 'session.bound', nativeId: observeNativeId, observe: decl } });
    obs2.push({ turnId: 'o:t2', body: { t: 'turn.started', turnId: 'o:t2', inputIds: [], replyRoute: null, initiator: 'foreign' } });
    obs2.push({ turnId: 'o:t2', body: { t: 'text.snapshot', text: 'Back online.', final: true } });
    obs2.push({ turnId: 'o:t2', body: { t: 'turn.completed', turnId: 'o:t2', status: 'completed' } });
    await until(() => w2.gw.hub.log.read(key, 0).some((e) => e.body.t === 'turn.completed' && e.body.turnId === 'o:t2'));

    // The log ends on observe's turn; the lane ran it as a turn the agent runs by itself (IN-10), so the
    // session's own state (session.state idle) may follow it.
    const all = w2.gw.hub.log.read(key, 0);
    expect(all.at(-1)).toMatchObject({ harness: 'observe' });
    expect(all.findLast((e) => e.body.t !== 'session.state')).toMatchObject({ harness: 'observe', body: { t: 'turn.completed', turnId: 'o:t2', status: 'completed' } });
    expect(w2.gw.hub.snapshot(key).harness).toBe('observe');
    expect(w2.harness.sessions).toHaveLength(0);
  });

  it('observed session idle at restart reopens on observe; headless session mid-turn still settles ambiguous host_restarted #OV-6 #RS-4 #RS-5', async () => {
    const dir = tmp();
    const obsKey = 'observe:m_machine001/native-idle-1';
    const obsNative = 'm_machine001/native-idle-1';
    const decl: ObserveDeclaration = { input: 'none', answers: 'none', interrupt: 'none', fidelity: 'transcript', where: 'herdr default w1:p3', pane: { mux: 'herdr', server: 'default', id: 'w1:p3' } };

    const headlessKey = 'coder:headless-1';

    const obs1 = controllableObserve('observe');
    const mod1 = observeModule(obs1, []);
    const w1 = await daemon({
      dir,
      raw: baseRaw(),
      moduleRegistry: new ModuleRegistry([...builtinModules.modules, mod1.manifest]),
    });

    // Idle observed session.
    await mod1.kernel().lanes.open(obsKey, 'observe', { eager: true, resume: obsNative });
    obs1.push({ body: { t: 'session.bound', nativeId: obsNative, observe: decl } });
    obs1.push({ turnId: 'o:idle-1', body: { t: 'turn.started', turnId: 'o:idle-1', inputIds: [], replyRoute: null, initiator: 'foreign' } });
    obs1.push({ turnId: 'o:idle-1', body: { t: 'turn.completed', turnId: 'o:idle-1', status: 'completed' } });
    await until(() => w1.gw.hub.log.read(obsKey, 0).some((e) => e.body.t === 'turn.completed'));

    // Headless session left mid-turn (simulating a previous daemon crash/stop with a non-adopting harness).
    w1.gw.hub.append(headlessKey, {
      ts: Date.now(),
      harness: 'cc',
      generation: 1,
      level: 'primary',
      audience: 'status',
      durability: 'durable',
      turnId: 'turn_headless_1',
      body: { t: 'turn.started', turnId: 'turn_headless_1', inputIds: [], replyRoute: null },
    });
    await w1.stop();

    const obs2 = controllableObserve('observe');
    const mod2 = observeModule(obs2, [obsKey]);
    const w2 = await daemon({
      dir,
      raw: baseRaw(),
      moduleRegistry: new ModuleRegistry([...builtinModules.modules, mod2.manifest]),
    });

    expect(w2.harness.sessions).toHaveLength(0);
    expect(obs2.opens).toHaveLength(1);
    expect(obs2.opens[0]!.resume).toBe(obsNative);
    // Headless session mid-turn was settled ambiguous (host_restarted), as before.
    expect(of(w2.gw.hub.log.read(headlessKey, 0), 'turn.completed')).toEqual([
      expect.objectContaining({ turnId: 'turn_headless_1', status: 'ambiguous', error: expect.objectContaining({ code: 'host_restarted' }) }),
    ]);
    // Observed session was untouched by adoptRunningTurns and stays idle until a new turn arrives.
    expect(w2.gw.hub.snapshot(obsKey).state).toBe('idle');
    expect(w2.gw.records.agentOf(obsKey)).toBeUndefined();
  });

  for (const ended of [false, true]) {
    it(
      ended
        ? 'input queued behind a busy observed session whose terminal ended before the restart settles session_ended, as a hosted session does #RS-6 #IN-1'
        : 'input queued behind a busy observed session survives a restart and runs when the terminal turn ends, as a hosted session does #RS-6 #IN-1',
      async () => {
        const dir = tmp();
        const key = `observe:m_machine001/native-busy-${ended ? 'ended' : 'live'}`;
        const nativeId = `m_machine001/native-busy-${ended ? 'ended' : 'live'}`;
        const decl: ObserveDeclaration = { input: 'pane', answers: 'screen', interrupt: 'keys', fidelity: 'transcript', where: 'herdr default w1:p4', pane: { mux: 'herdr', server: 'default', id: 'w1:p4' } };
        const queued: InputRecord = {
          inputId: 'in_behind',
          origin: { kind: 'human', principal: { id: 'fake:alice', labels: ['owner'] }, evidence: 'platform_signed', via: 'fake:default:c1', adapter: 'fake' },
          content: [{ type: 'text', text: 'after this turn' }],
          replyRoute: { channel: 'fake', account: 'default', conversationId: 'c-busy' },
          channelContext: {},
        };

        const obs1 = controllableObserve('observe');
        const mod1 = observeModule(obs1, []);
        const w1 = await daemon({ dir, raw: baseRaw(), moduleRegistry: new ModuleRegistry([...builtinModules.modules, mod1.manifest]) });
        await mod1.kernel().lanes.open(key, 'observe', { eager: true, resume: nativeId });
        obs1.push({ body: { t: 'session.bound', nativeId, observe: decl } });
        obs1.push({ turnId: 'o:busy-1', body: { t: 'turn.started', turnId: 'o:busy-1', inputIds: [], replyRoute: null, initiator: 'foreign' } });
        await until(() => w1.gw.hub.snapshot(key).turn?.turnId === 'o:busy-1');

        // The terminal is busy: the input waits in the lane.
        expect(await w1.gw.lane(key).command({ type: 'input', sessionKey: key, input: queued, mode: 'queue' })).toMatchObject({ ok: true });
        await until(() => w1.gw.hub.snapshot(key).queued.includes('in_behind'));
        expect(obs1.starts).toEqual([]);
        if (ended) {
          w1.gw.hub.append(key, { ts: Date.now(), harness: 'observe', level: 'primary', audience: 'status', durability: 'durable', body: { t: 'notice', code: 'session_ended', message: 'the terminal exited' } });
        }
        await w1.stop();
        expect(w1.gw.hub.snapshot(key).queued).toContain('in_behind');

        // The host restarts while the terminal's turn is still going.
        const obs2 = controllableObserve('observe');
        const mod2 = observeModule(obs2, ended ? [] : [key]);
        const w2 = await daemon({ dir, raw: baseRaw(), moduleRegistry: new ModuleRegistry([...builtinModules.modules, mod2.manifest]) });
        const rejected = () => of(w2.gw.hub.log.read(key, 0), 'input.rejected') as BodyOf<'input.rejected'>[];

        if (ended) {
          await until(() => rejected().length > 0);
          expect(rejected()).toEqual([expect.objectContaining({ inputIds: ['in_behind'], reason: 'session_ended' })]);
          expect(obs2.starts).toEqual([]);
          return;
        }

        await new Promise((r) => setTimeout(r, 40));
        expect(rejected()).toEqual([]);
        expect(w2.gw.lane(key).queued()).toEqual(['in_behind']);
        expect(obs2.starts).toEqual([]);

        // The terminal's turn ends: the queued input runs there next.
        obs2.push({ turnId: 'o:busy-1', body: { t: 'turn.completed', turnId: 'o:busy-1', status: 'completed' } });
        await until(() => obs2.starts.length === 1);
        expect(obs2.starts).toEqual([{ sessionKey: key, machine: 'local', turnId: expect.any(String), inputIds: ['in_behind'] }]);
        await until(() => (of(w2.gw.hub.log.read(key, 0), 'turn.started') as BodyOf<'turn.started'>[]).some((b) => b.inputIds.includes('in_behind')));
        expect(rejected()).toEqual([]);
      },
    );
  }

  it('pane-hosted session (origin: "pane") mid-turn at restart is not treated as an observed session #RS-4 #RS-5', async () => {
    const dir = tmp();
    const paneKey = 'coder:pane-1';
    const paneDecl: ObserveDeclaration = { input: 'pane', answers: 'screen', interrupt: 'keys', fidelity: 'transcript', origin: 'pane', where: 'herdr default w1:p9', pane: { mux: 'herdr', server: 'default', id: 'w1:p9' } };

    const w1 = await daemon({ dir, raw: baseRaw() });
    w1.gw.hub.append(paneKey, {
      ts: Date.now(),
      harness: 'cc',
      generation: 1,
      level: 'primary',
      audience: 'status',
      durability: 'durable',
      body: { t: 'session.bound', nativeId: 'pane-native-1', observe: paneDecl },
    });
    w1.gw.hub.append(paneKey, {
      ts: Date.now(),
      harness: 'cc',
      generation: 1,
      level: 'primary',
      audience: 'status',
      durability: 'durable',
      turnId: 'turn_pane_1',
      body: { t: 'turn.started', turnId: 'turn_pane_1', inputIds: [], replyRoute: null },
    });
    await w1.stop();

    const w2 = await daemon({ dir, raw: baseRaw() });
    // origin: "pane" is agents-io's own session, not skipped by adoptRunningTurns:
    // on a non-adopting harness it settles as before (on a remote placed adapter it reopens via adopts).
    expect(of(w2.gw.hub.log.read(paneKey, 0), 'turn.completed')).toEqual([
      expect.objectContaining({ turnId: 'turn_pane_1', status: 'ambiguous', error: expect.objectContaining({ code: 'host_restarted' }) }),
    ]);
  });

  it('SessionInfo exposes firstLine and title from the session index for hand-opened sessions #SI-1 #PL-6', async () => {
    const dir = tmp();
    const key = 'observe:m_machine001/native-firstline-1';
    const nativeId = 'm_machine001/native-firstline-1';
    const decl: ObserveDeclaration = { input: 'pane', answers: 'screen', interrupt: 'keys', fidelity: 'transcript', where: 'herdr default w1:p1', pane: { mux: 'herdr', server: 'default', id: 'w1:p1' } };
    const obs = controllableObserve('observe');
    const mod = observeModule(obs, []);
    const w = await daemon({
      dir,
      raw: baseRaw(),
      moduleRegistry: new ModuleRegistry([...builtinModules.modules, mod.manifest]),
    });
    await mod.kernel().lanes.open(key, 'observe', { eager: true, resume: nativeId });
    obs.push({ body: { t: 'session.bound', nativeId, observe: decl } });
    obs.push({ turnId: 'o:t1', body: { t: 'turn.started', turnId: 'o:t1', inputIds: [], replyRoute: null, initiator: 'foreign' } });
    obs.push({
      turnId: 'o:t1',
      itemId: 'user:1',
      level: 'detail',
      audience: 'commentary',
      body: { t: 'item.completed', item: { itemId: 'user:1', type: 'user_message', title: 'Investigate startup prompt', status: 'completed' } },
    });
    await until(() => w.gw.sessions().find((s) => s.sessionKey === key)?.firstLine === 'Investigate startup prompt');
    expect(w.gw.sessions().find((s) => s.sessionKey === key)).toMatchObject({ sessionKey: key, firstLine: 'Investigate startup prompt' });
  });

  it('reviving an ended observed session honors the explicit resume id over a stale session.bound in its prior log #OV-6', async () => {
    const dir = tmp();
    const key = 'observe:m_machine001/conv-current';
    const staleId = 'm_machine001/conv-stale-prior';
    const currentId = 'm_machine001/conv-current';
    const decl: ObserveDeclaration = {
      input: 'pane',
      answers: 'screen',
      interrupt: 'keys',
      fidelity: 'transcript',
      where: 'herdr default w1:p1',
      pane: { mux: 'herdr', server: 'default', id: 'w1:p1' },
    };

    const obs = controllableObserve('observe');
    const mod = observeModule(obs, []);
    const w = await daemon({
      dir,
      raw: baseRaw(),
      moduleRegistry: new ModuleRegistry([...builtinModules.modules, mod.manifest]),
    });

    // Seed an ended observed session whose last durable session.bound recorded a stale id
    // (as happens when a pane's earlier life collided with a sibling conversation id).
    w.gw.hub.append(key, {
      ts: Date.now(),
      harness: 'observe',
      generation: 1,
      level: 'primary',
      audience: 'status',
      durability: 'durable',
      body: { t: 'session.bound', nativeId: staleId, observe: decl },
    });
    w.gw.hub.append(key, {
      ts: Date.now(),
      harness: 'observe',
      generation: 1,
      level: 'primary',
      audience: 'status',
      durability: 'durable',
      body: { t: 'session.ended', reason: 'exited' },
    });

    // Re-adopting with the current id must send currentId, never the stale session.bound id.
    await mod.kernel().lanes.open(key, 'observe', { eager: true, resume: currentId });
    expect(obs.opens).toHaveLength(1);
    expect(obs.opens[0]!.resume).toBe(currentId);

    obs.push({ body: { t: 'session.bound', nativeId: currentId, observe: decl } });
    obs.push({ turnId: 'o:revive-1', body: { t: 'turn.started', turnId: 'o:revive-1', inputIds: [], replyRoute: null, initiator: 'foreign' } });
    obs.push({ turnId: 'o:revive-1', body: { t: 'turn.completed', turnId: 'o:revive-1', status: 'completed' } });
    await until(() => w.gw.hub.log.read(key, 0).some((e) => e.body.t === 'turn.completed' && e.body.turnId === 'o:revive-1'));
    expect(w.gw.hub.snapshot(key).harness).toBe('observe');
    expect(w.harness.sessions).toHaveLength(0);
  });
});
