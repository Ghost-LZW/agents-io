import { describe, expect, it } from 'vitest';
import { FakeHarness } from '@agents-io/testkit';
import type { BodyOf, InputCause, InputRecord, LoopGuardTrip, Origin, SessionEvent } from '@agents-io/protocol';
import {
  Hub,
  Lane,
  LoopGuard,
  SqliteSessionLog,
  agentInput,
  defaultPolicy,
  loopGuardMessage,
  type ProducingTurn,
  type SessionPolicy,
} from '../src/index.js';
import { RUN, input, setup, until } from './helpers.js';

const ALICE: Origin = {
  kind: 'human',
  principal: { id: 'fake:alice', labels: ['owner'] },
  evidence: 'platform_signed',
  via: 'fake:default:c1',
  adapter: 'fake',
};

const A_TURN: ProducingTurn = {
  from: { agent: 'writer', sessionKey: 'writer:main' },
  turnId: 'turn_a',
  provenance: {
    external: false,
    watched: false,
    group: false,
    cause: { hop: 2, chain: 'in_root', rootPrincipal: 'fake:alice' },
  },
};

function agentIn(hop: number | undefined, o: { id?: string; peer?: string; basis?: InputCause['basis'] } = {}): InputRecord {
  const base = agentInput({
    inputId: o.id ?? `ag_${Math.random().toString(36).slice(2)}`,
    turn: A_TURN,
    content: [{ type: 'text', text: 'ping' }],
    replyRoute: { channel: 'fake', account: 'default', conversationId: 'c1' },
  });
  const cause: InputCause = { ...base.cause!, ...(o.peer ? { peer: o.peer } : {}), ...(o.basis ? { basis: o.basis } : {}) };
  if (hop === undefined) delete cause.hop;
  else cause.hop = hop;
  return { ...base, cause };
}

const notices = (evs: SessionEvent[]) => evs.filter((e) => e.body.t === 'notice' && e.body.code === 'loop_guard');
const admitted = (evs: SessionEvent[]) => evs.filter((e) => e.body.t === 'input.admitted').map((e) => e.body as BodyOf<'input.admitted'>);

describe('LoopGuard observe mode', () => {
  it('defaults to enforce mode and preserves existing blocking behavior', () => {
    const g = new LoopGuard({ maxHops: 2, pair: { maxTurns: 1, windowMs: 60_000 } });
    expect(g.mode).toBe('enforce');
    expect(g.stats()).toEqual({ mode: 'enforce', observed: { total: 0, hops: 0, pair: 0 } });

    const hopTrip = g.check(agentIn(3));
    expect(hopTrip).toEqual({ tripped: 'hops', hop: 3, limit: 2 });
    expect(hopTrip?.wouldLimit).toBeUndefined();

    expect(g.check(agentIn(1))).toBeUndefined();
    const pairTrip = g.check(agentIn(1));
    expect(pairTrip).toMatchObject({ tripped: 'pair', count: 1, limit: 1 });
    expect(pairTrip?.wouldLimit).toBeUndefined();
    expect(g.stats().observed).toEqual({ total: 0, hops: 0, pair: 0 });
  });

  it('observe mode emits wouldLimit: true on hop exceedance and tracks counters and window accurately', () => {
    let now = 1_000;
    const g = new LoopGuard({ mode: 'observe', maxHops: 2, pair: { maxTurns: 2, windowMs: 10_000 } }, () => now);
    expect(g.mode).toBe('observe');

    // Over-hop input: observed as hops, AND counted in pair window because turn proceeds.
    const t1 = g.check(agentIn(3));
    expect(t1).toEqual({ tripped: 'hops', hop: 3, limit: 2, wouldLimit: true });
    expect(g.stats()).toEqual({ mode: 'observe', observed: { total: 1, hops: 1, pair: 0 } });

    // Second input (within hop limit): 1 turn already in window (< 2), allowed cleanly.
    now += 1_000;
    expect(g.check(agentIn(1))).toBeUndefined();

    // Third input (within hop limit): 2 turns already in window (>= 2), observed as pair with wouldLimit: true.
    now += 1_000;
    const t3 = g.check(agentIn(1));
    expect(t3).toEqual({ tripped: 'pair', peer: 'agent:writer', count: 2, limit: 2, windowMs: 10_000, hop: 1, wouldLimit: true });
    expect(g.stats()).toEqual({ mode: 'observe', observed: { total: 2, hops: 1, pair: 1 } });

    // Fourth input: still recorded in e.times, so count advances to 3.
    now += 1_000;
    const t4 = g.check(agentIn(1));
    expect(t4).toMatchObject({ tripped: 'pair', peer: 'agent:writer', count: 3, limit: 2, wouldLimit: true });
    expect(g.stats()).toEqual({ mode: 'observe', observed: { total: 3, hops: 1, pair: 2 } });

    // Advance past window: older timestamps age out and count resets cleanly.
    now += 15_000;
    expect(g.check(agentIn(1))).toBeUndefined();
    expect(g.check(agentIn(1))).toBeUndefined();
    expect(g.check(agentIn(1))).toMatchObject({ tripped: 'pair', count: 2, limit: 2, wouldLimit: true });

    // Identified human message clears pair counts in observe mode too.
    expect(g.check(input('h1', ALICE, 'hello'))).toBeUndefined();
    expect(g.check(agentIn(1))).toBeUndefined();
  });

  it('loopGuardMessage clearly distinguishes observe would_limit from enforce stop', () => {
    const obsHops = loopGuardMessage({ tripped: 'hops', hop: 9, limit: 8, wouldLimit: true }, 'in_1');
    expect(obsHops).toContain('would_limit');
    expect(obsHops).toContain('NOT stopped');
    expect(obsHops).toContain('in_1');

    const obsPair = loopGuardMessage({ tripped: 'pair', peer: 'agent:a', count: 10, limit: 10, windowMs: 900_000, wouldLimit: true }, 'in_2');
    expect(obsPair).toContain('would_limit');
    expect(obsPair).toContain('NOT stopped');
    expect(obsPair).toContain('agent:a');

    const enfHops = loopGuardMessage({ tripped: 'hops', hop: 9, limit: 8 }, 'in_3');
    expect(enfHops).toContain('no turn started');
    expect(enfHops).not.toContain('would_limit');
  });

  it('Lane in observe mode does not block over-hop or over-pair turns, runs onLoopGuard after onCause, and emits notice', async () => {
    const seen: InputRecord[][] = [];
    const callOrder: string[] = [];
    const trips: LoopGuardTrip[] = [];
    const { lane, events } = setup({
      harness: new FakeHarness(async (t) => void seen.push(t.inputs)),
      loopGuard: { mode: 'observe', maxHops: 2, pair: { maxTurns: 1, windowMs: 60_000 } },
      onCause: ({ input: i }) => callOrder.push(`cause:${i.inputId}`),
      onLoopGuard: ({ input: i, trip }) => {
        callOrder.push(`guard:${i.inputId}`);
        trips.push(trip);
      },
    });

    // 1) Over-hop input still starts a turn in observe mode.
    const r1 = await lane.command({ type: 'input', sessionKey: 's1', input: agentIn(4, { id: 'ag_hop' }), mode: 'queue' });
    await lane.whenIdle();
    expect(r1).toEqual({ ok: true, disposition: 'new_turn' });
    expect(seen).toHaveLength(1);
    expect(seen[0]![0]!.inputId).toBe('ag_hop');
    expect(seen[0]![0]!.channelContext.loopGuard).toBeUndefined();
    expect(callOrder).toEqual(['cause:ag_hop', 'guard:ag_hop']);
    expect(trips[0]).toEqual({ tripped: 'hops', hop: 4, limit: 2, sessionKey: 's1', wouldLimit: true });

    // 2) Second input from same peer exceeds pair maxTurns=1, still starts a turn.
    const r2 = await lane.command({ type: 'input', sessionKey: 's1', input: agentIn(1, { id: 'ag_pair' }), mode: 'queue' });
    await lane.whenIdle();
    expect(r2).toEqual({ ok: true, disposition: 'new_turn' });
    expect(seen).toHaveLength(2);
    expect(seen[1]![0]!.inputId).toBe('ag_pair');
    expect(callOrder).toEqual(['cause:ag_hop', 'guard:ag_hop', 'cause:ag_pair', 'guard:ag_pair']);
    expect(trips[1]).toMatchObject({ tripped: 'pair', peer: 'agent:writer', count: 1, limit: 1, sessionKey: 's1', wouldLimit: true });

    // Notices clearly mention would_limit and NOT stopped; inputs were NOT observe_only.
    const lgNotices = notices(events());
    expect(lgNotices).toHaveLength(2);
    expect((lgNotices[0]!.body as { message: string }).message).toContain('would_limit');
    expect((lgNotices[0]!.body as { message: string }).message).toContain('NOT stopped');
    expect((lgNotices[1]!.body as { message: string }).message).toContain('would_limit');
    expect(admitted(events()).every((a) => a.disposition !== 'observe_only')).toBe(true);

    // Lane exposes loopGuardStats().
    expect(lane.loopGuardStats()).toEqual({ mode: 'observe', observed: { total: 2, hops: 1, pair: 1 } });
  });

  it('Lane in observe mode does not interrupt live delegations when pair limit is exceeded', async () => {
    const log = new SqliteSessionLog();
    const hub = new Hub(log);
    const policy: SessionPolicy = defaultPolicy({ owners: ['fake:alice'], run: RUN });
    const interrupted: string[] = [];
    const trips: LoopGuardTrip[] = [];
    let emitEvent!: (e: { t: 'live.handoff'; liveId: string; inputId: string; text: string } | { t: 'turn.started'; turnId: string; inputIds: string[]; replyRoute: null; initiator: 'harness' } | { t: 'turn.completed'; turnId: string; status: 'completed' }) => void;

    const harness = new FakeHarness(async () => {});
    const origOpen = harness.open.bind(harness);
    harness.open = async (args) => {
      const s = await origOpen(args);
      const q: SessionEvent[] = [];
      let wake: (() => void) | undefined;
      const origIter = s.events[Symbol.asyncIterator]();
      const merged = {
        async next() {
          if (q.length) return { value: q.shift()!, done: false as const };
          return new Promise<IteratorResult<SessionEvent>>((resolve) => {
            wake = () => {
              wake = undefined;
              resolve({ value: q.shift()!, done: false as const });
            };
            void origIter.next().then((r) => {
              if (!wake) return;
              wake = undefined;
              resolve(r as IteratorResult<SessionEvent>);
            });
          });
        },
        [Symbol.asyncIterator]() {
          return this;
        },
      };
      emitEvent = (body) => {
        q.push({ ts: Date.now(), level: 'primary', audience: 'status', durability: 'durable', body } as SessionEvent);
        wake?.();
      };
      const origInterrupt = s.interrupt.bind(s);
      s.interrupt = async (turnId) => {
        interrupted.push(turnId);
        return origInterrupt(turnId);
      };
      Object.defineProperty(s, 'events', { value: merged, configurable: true });
      return s;
    };

    const lane = new Lane({
      sessionKey: 'live-obs',
      harness,
      hub,
      policy,
      thinkingHeadline: null,
      loopGuard: { mode: 'observe', pair: { maxTurns: 1, windowMs: 60_000 } },
      onLoopGuard: (a) => trips.push(a.trip),
    });
    await lane.open();

    // First delegation: admitted normally.
    emitEvent({ t: 'live.handoff', liveId: 'lv1', inputId: 'd1', text: 'first' });
    emitEvent({ t: 'turn.started', turnId: 't1', inputIds: ['d1'], replyRoute: null, initiator: 'harness' });
    emitEvent({ t: 'turn.completed', turnId: 't1', status: 'completed' });
    await until(() => log.read('live-obs', 0).some((e) => e.body.t === 'turn.completed' && e.body.turnId === 't1'));

    // Second delegation: exceeds pair maxTurns=1, observed with wouldLimit: true, NOT interrupted.
    emitEvent({ t: 'live.handoff', liveId: 'lv1', inputId: 'd2', text: 'second' });
    emitEvent({ t: 'turn.started', turnId: 't2', inputIds: ['d2'], replyRoute: null, initiator: 'harness' });
    emitEvent({ t: 'turn.completed', turnId: 't2', status: 'completed' });
    await until(() => log.read('live-obs', 0).some((e) => e.body.t === 'turn.completed' && e.body.turnId === 't2'));

    expect(interrupted).toEqual([]);
    expect(trips).toHaveLength(1);
    expect(trips[0]).toMatchObject({ tripped: 'pair', count: 1, limit: 1, wouldLimit: true, sessionKey: 'live-obs' });
    expect(lane.loopGuardStats()).toEqual({ mode: 'observe', observed: { total: 1, hops: 0, pair: 1 } });

    await lane.close();
    log.close();
  });
});
