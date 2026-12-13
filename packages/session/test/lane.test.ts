import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FakeHarness, assertConformingStream, fakeHarnessCaps } from '@agents-io/testkit';
import type { BodyOf, Decision, HarnessAdapter, HarnessOpenArgs, InputRecord, ResolvedBy, Resolver, RunSpec } from '@agents-io/protocol';
import { Hub, Lane, SqliteSessionLog, settleLeftoverInputs, type CommandResult, type LaneOptions, type ModelReviewer } from '../src/index.js';
import { STALL_REQUEUE_CODE } from '../src/lane.js';
import { ManualHarness, ManualSession, RUN, SteerableHarness, SteerableSession, bodies, gate, input, origin, policy, route, setup, until } from './helpers.js';

const turnsOf = (evs: ReturnType<ReturnType<typeof setup>['events']>) =>
  bodies(evs, 'turn.started').map((b) => (b as BodyOf<'turn.started'>).inputIds);

/** The terminal events (consumed / rejected / cancelled) that name an input. */
const terminalOf = (evs: ReturnType<ReturnType<typeof setup>['events']>, inputId: string) =>
  bodies(evs).filter((b) => (b.t === 'input.consumed' || b.t === 'input.rejected' || b.t === 'input.cancelled') && (b as { inputIds: string[] }).inputIds.includes(inputId));

const req = (id: string, extra: Partial<BodyOf<'request.opened'>> = {}): BodyOf<'request.opened'> => ({
  t: 'request.opened',
  requestId: id,
  kind: 'tool_approval',
  title: 'rm -rf build',
  risk: { writes: true },
  allowedDecisions: ['allow_once', 'deny'],
  allowAlways: false,
  defaultDeny: true,
  ...extra,
});

describe('Lane: turns and queue', () => {
  it('a review revoked while planning never starts and the remaining queue still runs #IN-1 #IR-3 #RQ-8', async () => {
    let granted = true;
    const planning = gate();
    const resume = gate();
    const { lane, events } = setup({
      policy: policy({ plan: async () => { planning.open(); await resume.promise; return RUN; } }),
      requestScheduler: {
        isGrantInputActive: () => granted,
        nextMilestone: () => undefined,
        fireSteps: async () => { throw new Error('no request milestone'); },
      },
    });
    const review: InputRecord = {
      ...input('review', { id: 'review-1' }),
      origin: { kind: 'system', adapter: 'rule', via: 'rule:example', evidence: 'device_only',
        principal: { id: 'system:rule', labels: ['system'] } },
      delegationChain: ['s:worker'],
    };
    const send = (i: InputRecord) => lane.command({ type: 'input', sessionKey: 's1', mode: 'queue', input: i });
    const admitted = send(review);
    await planning.promise;
    granted = false;
    const queued = send(input('continue', { id: 'ordinary' }));
    resume.open();
    await Promise.all([admitted, queued]);
    await lane.whenIdle();
    expect(turnsOf(events())).toEqual([['ordinary']]);
    expect(terminalOf(events(), review.inputId)).toMatchObject([{ t: 'input.cancelled', reason: 'withdrawn' }]);
    expect(await send({ ...review, inputId: 'stale' })).toMatchObject({ ok: false, reason: 'grant_expired' });
    await lane.close();
  });

  it('runs a turn and wraps harness events into a gapless, conforming session stream #LN-1', async () => {
    const { lane, raw, events } = setup();
    const i = input('hello');
    expect(await lane.command({ type: 'input', sessionKey: 's1', input: i, mode: 'queue' })).toEqual({ ok: true, disposition: 'new_turn' });
    await until(() => bodies(events(), 'turn.completed').length === 1);
    await lane.whenIdle();

    assertConformingStream(raw, { turnInputs: (t) => (t ? [i.inputId] : undefined) });
    const evs = events();
    assertConformingStream(evs);
    expect(evs.map((e) => e.seq)).toEqual(evs.map((_, k) => k + 1));
    expect(evs.every((e) => e.v === 1 && e.sessionKey === 's1' && e.harness === 'fake')).toBe(true);
    // Admission happens before the harness is bound: generation 0 means "no binding yet".
    expect(evs.map((e) => e.generation)).toEqual([0, 1, 1, 1, 1, 1, 1]);
    expect(bodies(evs).map((b) => b.t)).toEqual([
      'input.admitted',
      'turn.started',
      'session.state',
      'text.snapshot',
      'input.consumed',
      'turn.completed',
      'session.state',
    ]);
    const started = evs[1]!.body as BodyOf<'turn.started'>;
    expect(started).toMatchObject({ owner: 'fake:alice', run: { harness: 'fake', profile: 'bypass' } });
  });

  it('never merges inputs from two principals or two routes into one turn #IN-3 #LN-2', async () => {
    const g = gate();
    let first = true;
    const { lane, events } = setup({
      harness: new FakeHarness(async () => {
        if (first) {
          first = false;
          await g.promise;
        }
      }),
    });
    const send = (i: ReturnType<typeof input>) => lane.command({ type: 'input', sessionKey: 's1', input: i, mode: 'queue' });
    await send(input('busy', { id: 'a0' }));
    expect((await send(input('b1', { id: 'b1', principal: 'fake:bob' }))).ok).toBe(true);
    await send(input('a1', { id: 'a1' }));
    await send(input('a2', { id: 'a2' }));
    await send(input('a3', { id: 'a3', route: route('other') }));
    await send(input('u1', { id: 'u1', principal: null }));
    await send(input('u2', { id: 'u2', principal: null }));
    expect(lane.queued()).toEqual(['b1', 'a1', 'a2', 'a3', 'u1', 'u2']);
    g.open();
    await until(() => bodies(events(), 'turn.completed').length === 6);
    expect(turnsOf(events())).toEqual([['a0'], ['b1'], ['a1', 'a2'], ['a3'], ['u1'], ['u2']]);
    const profiles = bodies(events(), 'turn.started').map((b) => (b as BodyOf<'turn.started'>).run.profile);
    expect(profiles).toEqual(['bypass', 'bypass', 'bypass', 'bypass', 'restricted', 'restricted']);
    assertConformingStream(events());
  });

  it('re-queues admitted-but-unconsumed inputs once, then rejects them #IN-1 #IN-2', async () => {
    const h = new ManualHarness();
    const { lane, events } = setup({ harness: h });
    await lane.command({ type: 'input', sessionKey: 's1', input: input('x', { id: 'x' }), mode: 'queue' });
    await until(() => h.session?.starts.length === 1);
    h.session!.complete(h.session!.starts[0]!.turnId, []);
    await until(() => h.session!.starts.length === 2);
    expect(h.session!.starts[1]!.inputs.map((i) => i.inputId)).toEqual(['x']);
    h.session!.complete(h.session!.starts[1]!.turnId, []);
    await until(() => bodies(events(), 'input.rejected').length === 1);
    expect(bodies(events(), 'input.rejected')[0]).toEqual({ t: 'input.rejected', inputIds: ['x'], reason: 'not_consumed' });
    expect(bodies(events(), 'input.admitted').map((b) => (b as BodyOf<'input.admitted'>).disposition)).toEqual(['new_turn', 'queued']);
    await lane.whenIdle();
  });

  it('a turn the idle deadline ended (failed, idle_timeout) re-queues what it did not consume: the follow-up runs next #HC-8', async () => {
    const h = new ManualHarness();
    const { lane, events } = setup({ harness: h });
    await lane.command({ type: 'input', sessionKey: 's1', input: input('x', { id: 'x' }), mode: 'queue' });
    await until(() => h.session?.starts.length === 1);
    // The harness withdrew `x` (a follow-up the CLI never started) and left it unconsumed.
    const turnId = h.session!.starts[0]!.turnId;
    h.session!.push(
      { t: 'turn.completed', turnId, status: 'failed', error: { code: STALL_REQUEUE_CODE, retryable: false } },
      { turnId },
    );
    await until(() => h.session!.starts.length === 2);
    expect(h.session!.starts[1]!.inputs.map((i) => i.inputId)).toEqual(['x']);
    expect(bodies(events(), 'input.rejected')).toEqual([]);
    h.session!.complete(h.session!.starts[1]!.turnId, ['x']);
    await lane.whenIdle();
  });

  it('marks a turn ambiguous when the harness consumed inputs it was not given #IN-4', async () => {
    const h = new ManualHarness();
    const { lane, events } = setup({ harness: h });
    await lane.command({ type: 'input', sessionKey: 's1', input: input('x', { id: 'x' }), mode: 'queue' });
    await until(() => h.session?.starts.length === 1);
    h.session!.complete(h.session!.starts[0]!.turnId, ['x', 'ghost']);
    await until(() => bodies(events(), 'turn.completed').length === 1);
    expect(bodies(events(), 'turn.completed')[0]).toMatchObject({ status: 'ambiguous' });
  });

  it('closes the turn as ambiguous when the harness stream ends mid-turn #IN-1', async () => {
    const h = new ManualHarness();
    const { lane, events } = setup({ harness: h });
    await lane.command({ type: 'input', sessionKey: 's1', input: input('x', { id: 'x' }), mode: 'queue' });
    await until(() => h.session?.starts.length === 1);
    await h.session!.close();
    await until(() => bodies(events(), 'turn.completed').length === 1);
    expect(bodies(events(), 'turn.completed')[0]).toMatchObject({ status: 'ambiguous', error: { code: 'harness_closed' } });
    expect(bodies(events(), 'input.rejected')[0]).toMatchObject({ inputIds: ['x'], reason: 'ambiguous' });
  });

  it('ignores a duplicate inputId #IN-5', async () => {
    const { lane } = setup();
    const i = input('x');
    await lane.command({ type: 'input', sessionKey: 's1', input: i, mode: 'queue' });
    expect(await lane.command({ type: 'input', sessionKey: 's1', input: i, mode: 'queue' })).toEqual({ ok: true, disposition: 'duplicate' });
  });
});

describe('Lane: harness commands and compaction', () => {
  const command = (id: string): InputRecord => ({ ...input('/compact', { id }), channelContext: { nativeCommand: true } });

  it('a harness command is a turn of its own: never batched with the same sender\'s inputs around it, handed no context #CT-2 #CT-3', async () => {
    const g = gate();
    let first = true;
    const seen: InputRecord[][] = [];
    const { lane, events } = setup({
      harness: new FakeHarness(async (t) => {
        seen.push(t.inputs);
        if (first) {
          first = false;
          await g.promise;
        }
      }),
    });
    const send = (i: InputRecord) => lane.command({ type: 'input', sessionKey: 's1', input: i, mode: 'queue' });
    await send(input('busy', { id: 'a0' }));
    await lane.observe({ ...input('said in passing', { id: 'ctx1', principal: 'fake:eve' }), channelContext: { senderName: 'Eve' } });
    await send(input('a1', { id: 'a1' }));
    await send(command('cmd'));
    await send(input('a2', { id: 'a2' }));
    await send(input('a3', { id: 'a3' }));
    g.open();
    await until(() => bodies(events(), 'turn.completed').length === 4);
    expect(turnsOf(events())).toEqual([['a0'], ['ctx1', 'a1'], ['cmd'], ['a2', 'a3']]);
    expect(seen[2]!.map((i) => i.inputId)).toEqual(['cmd']);
  });

  it('compact: starts the command as a turn when the session is quiet; busy (nothing recorded) while a turn runs or inputs are queued #CT-3', async () => {
    const g = gate();
    const seen: InputRecord[][] = [];
    const { lane, events } = setup({
      harness: new FakeHarness(async (t) => {
        seen.push(t.inputs);
        if (t.inputs.some((i) => i.inputId === 'slow')) await g.promise;
      }),
    });
    await lane.observe({ ...input('note', { id: 'ctx1', principal: 'fake:eve' }) });
    const r = await lane.compact(command('c1'));
    expect(r).toMatchObject({ ok: true, disposition: 'new_turn' });
    await until(() => bodies(events(), 'turn.completed').length === 1);
    const started = bodies(events(), 'turn.started')[0] as BodyOf<'turn.started'>;
    expect(started.turnId).toBe((r as { turnId?: string }).turnId);
    expect(started.inputIds).toEqual(['c1']);
    expect(await lane.compact(command('c1'))).toEqual({ ok: true, disposition: 'duplicate' });
    expect(await lane.compact(input('not a command', { id: 'x' }))).toEqual({ ok: false, reason: 'not_a_command' });

    await lane.command({ type: 'input', sessionKey: 's1', input: input('slow', { id: 'slow' }), mode: 'queue' });
    expect(await lane.compact(command('c2'))).toEqual({ ok: false, reason: 'busy' });
    await lane.command({ type: 'input', sessionKey: 's1', input: input('later', { id: 'later', principal: 'fake:bob' }), mode: 'queue' });
    g.open();
    await until(() => bodies(events(), 'turn.completed').length === 3);
    // The context waited for the first turn that was not a command; c2 left nothing behind.
    expect(seen.map((ins) => ins.map((i) => i.inputId))).toEqual([['c1'], ['ctx1', 'slow'], ['later']]);
    expect(bodies(events(), 'input.admitted').some((b) => (b as BodyOf<'input.admitted'>).inputId === 'c2')).toBe(false);
    // Quiet again: it may run, and a later input waits behind it.
    const g2 = gate();
    let held = false;
    const h2 = setup({
      harness: new FakeHarness(async (t) => {
        if (!held && t.inputs.some((i) => i.inputId === 'c3')) {
          held = true;
          await g2.promise;
        }
      }),
    });
    await h2.lane.compact(command('c3'));
    expect((await h2.lane.command({ type: 'input', sessionKey: 's1', input: input('meanwhile', { id: 'm1' }), mode: 'steer' })).ok).toBe(true);
    expect(h2.lane.queued()).toEqual(['m1']);
    g2.open();
    await until(() => bodies(h2.events(), 'turn.completed').length === 2);
    expect(turnsOf(h2.events())).toEqual([['c3'], ['m1']]);
  });
});

describe('Lane: steer', () => {
  it('degrades to queue when the harness cannot steer #IN-1', async () => {
    const g = gate();
    const { lane, events } = setup({ harness: new FakeHarness(() => g.promise) });
    await lane.command({ type: 'input', sessionKey: 's1', input: input('a', { id: 'a' }), mode: 'queue' });
    await until(() => bodies(events(), 'turn.started').length === 1);
    expect(await lane.command({ type: 'input', sessionKey: 's1', input: input('b', { id: 'b' }), mode: 'steer' })).toEqual({ ok: true, disposition: 'queued' });
    expect(bodies(events(), 'notice').at(-1)).toMatchObject({ message: expect.stringContaining('unsupported') });
    g.open();
    await until(() => bodies(events(), 'turn.completed').length === 2);
    expect(turnsOf(events())).toEqual([['a'], ['b']]);
  });

  it('steers only the turn owner; others are queued; another route becomes an extra delivery #DL-3 #IN-3', async () => {
    const g = gate();
    const h = new SteerableHarness(async (t) => {
      await g.promise;
      t.emit({ t: 'text.snapshot', text: 'done', final: true }, { audience: 'answer' });
    });
    const { lane, events, raw } = setup({ harness: h });
    await lane.command({ type: 'input', sessionKey: 's1', input: input('a', { id: 'a' }), mode: 'queue' });
    await until(() => bodies(events(), 'turn.started').length === 1);
    const turnId = lane.activeTurn()!.turnId;

    expect(await lane.command({ type: 'input', sessionKey: 's1', input: input('same', { id: 's' }), mode: 'steer', expectedTurnId: turnId })).toEqual({ ok: true, disposition: 'steer' });
    expect(await lane.command({ type: 'input', sessionKey: 's1', input: input('bob', { id: 'b', principal: 'fake:bob' }), mode: 'steer' })).toEqual({ ok: true, disposition: 'queued' });
    expect(await lane.command({ type: 'input', sessionKey: 's1', input: input('stale', { id: 'st' }), mode: 'steer', expectedTurnId: 'old' })).toEqual({ ok: true, disposition: 'queued' });
    expect(await lane.command({ type: 'input', sessionKey: 's1', input: input('web', { id: 'w', route: route('web', 'web') }), mode: 'steer' })).toEqual({ ok: true, disposition: 'steer' });
    expect(bodies(events(), 'turn.delivery_added')).toEqual([{ t: 'turn.delivery_added', turnId, route: route('web', 'web'), reason: 'steer' }]);

    g.open();
    await until(() => bodies(events(), 'turn.completed').length === 3);
    expect(bodies(events(), 'input.consumed')[0]).toMatchObject({ inputIds: ['a', 's', 'w'] });
    expect(turnsOf(events())).toEqual([['a'], ['b'], ['st']]);
    assertConformingStream(raw);
  });

  it('degrades a steer the harness refuses (stale / not_steerable / no_active_turn) #IN-1', async () => {
    const g = gate();
    const h = new SteerableHarness(() => g.promise);
    const { lane, events } = setup({ harness: h });
    await lane.command({ type: 'input', sessionKey: 's1', input: input('a', { id: 'a' }), mode: 'queue' });
    await until(() => bodies(events(), 'turn.started').length === 1);
    (h.sessions[0] as unknown as { steerResult: string }).steerResult = 'not_steerable';
    expect(await lane.command({ type: 'input', sessionKey: 's1', input: input('b', { id: 'b' }), mode: 'steer' })).toEqual({ ok: true, disposition: 'queued' });
    expect(bodies(events(), 'notice').at(-1)).toMatchObject({ message: expect.stringContaining('not_steerable') });
    g.open();
    await lane.whenIdle();
  });
  it('a steer that would change the turn\'s profile is queued instead (the profile comes from the turn\'s own inputs) #ID-6', async () => {
    const g = gate();
    const { lane, events } = setup({ harness: new SteerableHarness(() => g.promise) });
    await lane.command({ type: 'input', sessionKey: 's1', input: input('a', { id: 'a' }), mode: 'queue' });
    await until(() => bodies(events(), 'turn.started').length === 1);
    // Same principal as the turn owner, but not identified as an owner this time: restricted on its own.
    expect(await lane.command({ type: 'input', sessionKey: 's1', input: input('n', { id: 'n', labels: [] }), mode: 'steer' })).toEqual({ ok: true, disposition: 'queued' });
    expect(bodies(events(), 'notice').at(-1)).toMatchObject({ message: expect.stringContaining('profile_change') });
    g.open();
    await until(() => bodies(events(), 'turn.completed').length === 2);
    expect(turnsOf(events())).toEqual([['a'], ['n']]);
    expect(bodies(events(), 'turn.started').map((b) => (b as BodyOf<'turn.started'>).run.profile)).toEqual(['bypass', 'restricted']);
  });
});

describe('Lane: interrupt', () => {
  const blocking = () =>
    new FakeHarness(
      (t) =>
        new Promise((_, reject) => {
          t.signal.addEventListener('abort', () => reject(new Error('aborted')));
        }),
    );

  it('interrupts the active turn and optionally clears the queue #IN-1 #CT-1', async () => {
    const { lane, events, raw } = setup({ harness: blocking() });
    await lane.command({ type: 'input', sessionKey: 's1', input: input('a', { id: 'a' }), mode: 'queue' });
    await lane.command({ type: 'input', sessionKey: 's1', input: input('b', { id: 'b' }), mode: 'queue' });
    await until(() => bodies(events(), 'turn.started').length === 1);
    expect(await lane.command({ type: 'interrupt', sessionKey: 's1', origin: origin('fake:alice'), cancelQueue: true })).toEqual({ ok: true });
    await until(() => bodies(events(), 'turn.completed').length === 1);
    expect(bodies(events(), 'turn.completed')[0]).toMatchObject({ status: 'interrupted' });
    expect(bodies(events(), 'input.cancelled')).toEqual([{ t: 'input.cancelled', inputIds: ['b'], reason: 'interrupt' }]);
    await lane.whenIdle();
    expect(bodies(events(), 'turn.started')).toHaveLength(1);
    assertConformingStream(raw);
  });

  it('refuses interrupts from someone who is neither turn owner nor owner #CT-1', async () => {
    const { lane, events } = setup({ harness: blocking() });
    await lane.command({ type: 'input', sessionKey: 's1', input: input('a'), mode: 'queue' });
    await until(() => bodies(events(), 'turn.started').length === 1);
    expect(await lane.command({ type: 'interrupt', sessionKey: 's1', origin: origin(null) })).toEqual({ ok: false, reason: 'forbidden' });
    expect(await lane.command({ type: 'interrupt', sessionKey: 's1', origin: origin('x', ['guest']) })).toEqual({ ok: false, reason: 'forbidden' });
    expect(await lane.command({ type: 'interrupt', sessionKey: 's1', turnId: 'nope', origin: origin('fake:alice') })).toEqual({ ok: false, reason: 'stale_turn' });
    await lane.close();
  });

  it('interrupt-mode input stops the turn and runs next #IN-1', async () => {
    const { lane, events } = setup({ harness: blocking() });
    await lane.command({ type: 'input', sessionKey: 's1', input: input('a', { id: 'a' }), mode: 'queue' });
    await lane.command({ type: 'input', sessionKey: 's1', input: input('q', { id: 'q' }), mode: 'queue' });
    await until(() => bodies(events(), 'turn.started').length === 1);
    await lane.command({ type: 'input', sessionKey: 's1', input: input('stop', { id: 'i' }), mode: 'interrupt' });
    await until(() => bodies(events(), 'turn.started').length === 2);
    expect(turnsOf(events())).toEqual([['a'], ['i', 'q']]);
    await lane.close();
  });
});

describe('Lane: requests', () => {
  const asking = (decisions: Decision[]) =>
    new FakeHarness(async (t) => {
      t.emit(req('r1'));
      decisions.push(await t.waitDecision('r1'));
      t.emit({ t: 'request.resolved', requestId: 'r1', decision: decisions[0]!, by: { kind: 'harness' } });
    });

  it('auto: answers immediately per policy (bypass → allow) #ID-6 #RQ-1', async () => {
    const got: Decision[] = [];
    const { lane, events, raw } = setup({ harness: asking(got) });
    await lane.command({ type: 'input', sessionKey: 's1', input: input('go'), mode: 'queue' });
    await until(() => bodies(events(), 'turn.completed').length === 1);
    expect(got).toEqual([{ kind: 'allow_once' }]);
    const opened = bodies(events(), 'request.opened')[0] as BodyOf<'request.opened'>;
    expect(opened.resolver).toEqual({ kind: 'auto', decision: { kind: 'allow_once' } });
    // The harness echo of the resolution is dropped: one resolution per request.
    expect(bodies(events(), 'request.resolved')).toEqual([{ t: 'request.resolved', requestId: 'r1', decision: { kind: 'allow_once' }, by: { kind: 'auto' } }]);
    assertConformingStream(raw);
    assertConformingStream(events());
  });

  it('auto deny for a restricted turn #ID-6', async () => {
    const got: Decision[] = [];
    const { lane, events } = setup({ harness: asking(got) });
    await lane.command({ type: 'input', sessionKey: 's1', input: input('go', { principal: null }), mode: 'queue' });
    await until(() => bodies(events(), 'turn.completed').length === 1);
    expect(got[0]).toMatchObject({ kind: 'deny' });
  });

  it('human: re-checks eligibility server side; first resolve wins #RQ-1', async () => {
    const got: Decision[] = [];
    const { lane, events } = setup({
      harness: asking(got),
      policy: policy({ resolve: async () => ({ kind: 'human', principals: ['fake:alice'], routes: [] }) }),
    });
    await lane.command({ type: 'input', sessionKey: 's1', input: input('go'), mode: 'queue' });
    await until(() => bodies(events(), 'request.opened').length === 1);
    const opened = events().find((e) => e.body.t === 'request.opened')!;
    expect(opened.audience).toBe('approval');
    await until(() => bodies(events(), 'session.state').some((b) => (b as BodyOf<'session.state'>).state === 'requires_action'));

    const resolve = (who: string | null, d: Decision) => lane.command({ type: 'resolve', sessionKey: 's1', requestId: 'r1', decision: d, origin: origin(who) });
    expect(await resolve('fake:bob', { kind: 'allow_once' })).toEqual({ ok: false, reason: 'not_eligible' });
    expect(await resolve('fake:alice', { kind: 'allow_session' })).toEqual({ ok: false, reason: 'decision_not_allowed' });
    const [a, b] = await Promise.all([resolve('fake:alice', { kind: 'deny', message: 'no' }), resolve('fake:alice', { kind: 'allow_once' })]);
    expect(a).toEqual({ ok: true });
    expect(b).toEqual({ ok: false, reason: 'already_resolved' });
    await until(() => bodies(events(), 'turn.completed').length === 1);
    expect(got).toEqual([{ kind: 'deny', message: 'no' }]);
    expect(bodies(events(), 'request.resolved')).toEqual([{ t: 'request.resolved', requestId: 'r1', decision: { kind: 'deny', message: 'no' }, by: { kind: 'human', id: 'fake:alice', where: 'fake' } }]);
    expect(events().find((e) => e.body.t === 'request.resolved')!.audience).toBe('approval');
  });

  it('human: expires and parks turn without denying #RQ-2', async () => {
    const got: Decision[] = [];
    const { lane, events } = setup({
      harness: asking(got),
      requestTimeoutMs: 20,
      policy: policy({ resolve: async () => ({ kind: 'human', principals: ['fake:alice'], routes: [] }) }),
    });
    await lane.command({ type: 'input', sessionKey: 's1', input: input('go'), mode: 'queue' });
    await until(() => bodies(events(), 'turn.completed').length === 1);
    expect(got).toEqual([]);
    expect(bodies(events(), 'request.resolved')[0]).toMatchObject({
      decision: null,
      by: 'timeout',
      reason: 'expired_parked',
    });
    expect(bodies(events(), 'turn.completed')[0]).toMatchObject({
      status: 'interrupted',
      error: { code: 'request_expired_parked', retryable: false },
    });
    expect(bodies(events(), 'notice').some((n) => n.code === 'request_expired_parked')).toBe(true);
    // Late answer is refused with request_expired and a concrete resume hint.
    const late = await lane.command({
      type: 'resolve',
      sessionKey: 's1',
      requestId: 'r1',
      decision: { kind: 'allow_once' },
      origin: origin('fake:alice'),
    });
    expect(late).toMatchObject({ ok: false, reason: 'request_expired' });
    expect(!late.ok && late.message).toBeTruthy();
  });

  it('host: only a system origin may resolve #RQ-1', async () => {
    const got: Decision[] = [];
    const { lane, events } = setup({ harness: asking(got), policy: policy({ resolve: async () => ({ kind: 'host' }) }) });
    await lane.command({ type: 'input', sessionKey: 's1', input: input('go'), mode: 'queue' });
    await until(() => bodies(events(), 'request.opened').length === 1);
    const cmd = (o: ReturnType<typeof origin>) => lane.command({ type: 'resolve', sessionKey: 's1', requestId: 'r1', decision: { kind: 'allow_once' }, origin: o });
    expect(await cmd(origin('fake:alice'))).toEqual({ ok: false, reason: 'not_eligible' });
    expect(await cmd(origin('host', [], 'system'))).toEqual({ ok: true });
    await until(() => got.length === 1);
  });

  it('onBehalfOf: only a host connection (system origin through the host adapter) may relay #RQ-3', async () => {
    const got: Decision[] = [];
    const { lane, events } = setup({ harness: asking(got), policy: policy({ resolve: async () => ({ kind: 'human', principals: ['fake:alice'], routes: [] }) }) });
    await lane.command({ type: 'input', sessionKey: 's1', input: input('go'), mode: 'queue' });
    await until(() => bodies(events(), 'request.opened').length === 1);
    const cmd = (o: ReturnType<typeof origin>) => lane.command({ type: 'resolve', sessionKey: 's1', requestId: 'r1', decision: { kind: 'allow_once' }, origin: o, onBehalfOf: 'fake:alice' });
    // Another internal system origin (a watch, a run…) may not answer on a principal's behalf.
    expect(await cmd(origin('watch', [], 'system'))).toEqual({ ok: false, reason: 'not_eligible' });
    expect(await cmd({ ...origin('host:xwo', [], 'system'), adapter: 'host', via: 'host:xwo' })).toEqual({ ok: true });
    await until(() => got.length === 1);
    expect(bodies(events(), 'request.resolved')[0]).toMatchObject({ by: { kind: 'human', id: 'fake:alice', via: 'host:xwo' } });
  });

  it('model: uses the reviewer; escalation re-opens for a human; no reviewer falls back to human #RQ-1', async () => {
    const run = async (reviewer: ModelReviewer | undefined) => {
      const got: Decision[] = [];
      const ctx = setup({
        harness: asking(got),
        policy: policy({ resolve: async () => ({ kind: 'model', model: 'judge' }) }),
        ...(reviewer ? { modelReviewer: reviewer } : {}),
      });
      await ctx.lane.command({ type: 'input', sessionKey: 's1', input: input('go'), mode: 'queue' });
      return { ...ctx, got };
    };

    const a = await run(async ({ model, request }) => {
      expect(model).toBe('judge');
      expect(request.requestId).toBe('r1');
      return { kind: 'allow_once' };
    });
    await until(() => a.got.length === 1);
    expect(bodies(a.events(), 'request.resolved')[0]).toMatchObject({ by: { kind: 'model', id: 'judge' } });

    const b = await run(async () => ({ escalate: true }));
    await until(() => bodies(b.events(), 'request.opened').length === 2);
    const reopened = bodies(b.events(), 'request.opened')[1] as BodyOf<'request.opened'>;
    expect(reopened.resolver).toEqual({ kind: 'human', principals: ['fake:alice'], routes: ['fake:default:c1'] });
    expect(await b.lane.command({ type: 'resolve', sessionKey: 's1', requestId: 'r1', decision: { kind: 'allow_once' }, origin: origin('fake:alice') })).toEqual({ ok: true });
    await until(() => b.got.length === 1);

    const c = await run(undefined);
    await until(() => bodies(c.events(), 'request.opened').length === 1);
    expect((bodies(c.events(), 'request.opened')[0] as BodyOf<'request.opened'>).resolver).toMatchObject({ kind: 'human' });
    await c.lane.close();
  });

  it('the harness\'s native request reaches policy.resolve and the reviewer #RQ-1', async () => {
    const native = { toolName: 'Bash', input: { command: 'git status' } };
    const seen: unknown[] = [];
    const got: Decision[] = [];
    const { lane } = setup({
      harness: new FakeHarness(async (t) => {
        t.emit(req('r1'), { native });
        got.push(await t.waitDecision('r1'));
      }),
      policy: policy({
        resolve: async (_r, _c, extra) => {
          seen.push(extra?.native);
          return { kind: 'model', model: 'judge' };
        },
      }),
      modelReviewer: async (a) => {
        seen.push(a.native);
        return { kind: 'allow_once' };
      },
    });
    await lane.command({ type: 'input', sessionKey: 's1', input: input('go'), mode: 'queue' });
    await until(() => got.length === 1);
    expect(seen).toEqual([native, native]);
    await lane.close();
  });

  it('model: the resolver\'s escalate answers an escalation, a reviewer error and no reviewer; the reviewer\'s own resolver wins #RQ-1', async () => {
    const fallback = { kind: 'human' as const, principals: ['fake:bob'], routes: [], note: 'asked because' };
    const run = async (reviewer: ModelReviewer | undefined) => {
      const got: Decision[] = [];
      const ctx = setup({
        harness: asking(got),
        policy: policy({ resolve: async () => ({ kind: 'model', model: 'judge', escalate: fallback }) }),
        ...(reviewer ? { modelReviewer: reviewer } : {}),
      });
      await ctx.lane.command({ type: 'input', sessionKey: 's1', input: input('go'), mode: 'queue' });
      return { ...ctx, got };
    };
    const last = (evs: ReturnType<ReturnType<typeof setup>['events']>) =>
      (bodies(evs, 'request.opened').at(-1) as BodyOf<'request.opened'>).resolver;

    const a = await run(async () => ({ escalate: true }));
    await until(() => bodies(a.events(), 'request.opened').length === 2);
    expect(last(a.events())).toEqual(fallback);
    expect(await a.lane.command({ type: 'resolve', sessionKey: 's1', requestId: 'r1', decision: { kind: 'allow_once' }, origin: origin('fake:bob') })).toEqual({ ok: true });
    await until(() => a.got.length === 1);

    const b = await run(async () => {
      throw new Error('gateway down');
    });
    await until(() => bodies(b.events(), 'request.opened').length === 2);
    expect(last(b.events())).toEqual(fallback);

    const c = await run(undefined);
    await until(() => bodies(c.events(), 'request.opened').length === 1);
    expect(last(c.events())).toEqual(fallback);

    const mine = { kind: 'human' as const, principals: ['fake:carol'], routes: [], note: 'the reviewer says why' };
    const d = await run(async () => ({ escalate: true, reason: 'unsure', resolver: mine }));
    await until(() => bodies(d.events(), 'request.opened').length === 2);
    expect(last(d.events())).toEqual(mine);

    // A reviewer naming a model resolver again is not taken: no review loop.
    const e = await run(async () => ({ escalate: true, resolver: { kind: 'model', model: 'again' } }));
    await until(() => bodies(e.events(), 'request.opened').length === 2);
    expect(last(e.events())).toEqual(fallback);
    for (const x of [a, b, c, d, e]) await x.lane.close();
  });

  it('a human resolver\'s timeoutMs expires and parks the request unanswered after that long #RQ-2', async () => {
    const got: Decision[] = [];
    const { lane, events } = setup({
      harness: asking(got),
      policy: policy({ resolve: async () => ({ kind: 'human', principals: ['fake:alice'], routes: [], timeoutMs: 1000 }) }),
      requestTimeoutMs: 60_000,
    });
    const t0 = Date.now();
    await lane.command({ type: 'input', sessionKey: 's1', input: input('go'), mode: 'queue' });
    await until(() => bodies(events(), 'turn.completed').length === 1, 5000);
    expect(Date.now() - t0).toBeLessThan(10_000);
    expect(got).toEqual([]);
    expect(bodies(events(), 'request.resolved')[0]).toMatchObject({
      decision: null,
      by: 'timeout',
      reason: 'expired_parked',
    });
    expect(bodies(events(), 'turn.completed')[0]).toMatchObject({
      status: 'interrupted',
      error: { code: 'request_expired_parked', retryable: false },
    });
    await lane.close();
  });

  it('allowSessionAs: a person\'s allow_session reaches the harness as allow_once; the log keeps allow_session #RQ-1', async () => {
    const got: Decision[] = [];
    const { lane, events } = setup({
      harness: new FakeHarness(async (t) => {
        t.emit(req('r1', { allowAlways: true, allowedDecisions: ['allow_once', 'allow_session', 'deny'] }));
        got.push(await t.waitDecision('r1'));
      }),
      policy: policy({ resolve: async () => ({ kind: 'human', principals: ['fake:alice'], routes: [], allowSessionAs: 'allow_once' }) }),
    });
    await lane.command({ type: 'input', sessionKey: 's1', input: input('go'), mode: 'queue' });
    await until(() => bodies(events(), 'request.opened').length === 1);
    expect(await lane.command({ type: 'resolve', sessionKey: 's1', requestId: 'r1', decision: { kind: 'allow_session' }, origin: origin('fake:alice') })).toEqual({ ok: true });
    await until(() => got.length === 1);
    expect(got[0]).toEqual({ kind: 'allow_once' });
    expect(bodies(events(), 'request.resolved')[0]).toMatchObject({ decision: { kind: 'allow_session' }, by: { kind: 'human', id: 'fake:alice' } });
    await lane.close();
  });

  it('cancels open requests when the turn ends without answering them #RQ-2', async () => {
    const h = new ManualHarness({ ...fakeHarnessCaps });
    const { lane, events } = setup({ harness: h, policy: policy({ resolve: async () => ({ kind: 'human', principals: ['fake:alice'], routes: [] }) }) });
    await lane.command({ type: 'input', sessionKey: 's1', input: input('x', { id: 'x' }), mode: 'queue' });
    await until(() => h.session?.starts.length === 1);
    const turnId = h.session!.starts[0]!.turnId;
    h.session!.push(req('r9'), { turnId });
    await until(() => bodies(events(), 'request.opened').length === 1);
    h.session!.complete(turnId, ['x'], 'interrupted');
    await until(() => bodies(events(), 'turn.completed').length === 1);
    const kinds = bodies(events()).map((b) => b.t);
    expect(kinds.indexOf('request.resolved')).toBeLessThan(kinds.indexOf('turn.completed'));
    expect(bodies(events(), 'request.resolved')[0]).toMatchObject({ by: 'runtime_cancelled', decision: null });
    assertConformingStream(events());
  });
});

describe('Lane: host restart', () => {
  /** First host: start a turn, then detach mid-turn. Returns the shared hub and the open turn. */
  async function firstHost() {
    const h1 = new ManualHarness();
    const a = setup({ harness: h1 });
    await a.lane.command({ type: 'input', sessionKey: 's1', input: input('long job', { id: 'x' }), mode: 'queue' });
    await until(() => h1.session?.starts.length === 1);
    const turnId = h1.session!.starts[0]!.turnId;
    await until(() => bodies(a.events(), 'turn.started').length === 1);
    a.lane.detach();
    await h1.session!.close(); // the adapter's own detach ends the stream
    await new Promise((r) => setTimeout(r, 10));
    return { ...a, turnId };
  }

  const nextLane = (hub: ReturnType<typeof setup>['hub'], harness: ManualHarness) =>
    new Lane({ sessionKey: 's1', harness, hub, policy: policy(), thinkingHeadline: null });

  it('detach leaves the running turn open in the log #RS-2', async () => {
    const a = await firstHost();
    expect(bodies(a.events(), 'turn.completed')).toEqual([]);
    expect(a.hub.snapshot('s1').turn?.turnId).toBe(a.turnId);
  });

  it('a new lane adopts the turn (turn.adopted), keeps it as the active turn and queues behind it #RS-2', async () => {
    const a = await firstHost();
    const h2 = new ManualHarness();
    const lane2 = nextLane(a.hub, h2);
    await lane2.open();
    expect(h2.session!.args.generation).toBe(2);
    h2.session!.push({ t: 'turn.adopted', turnId: a.turnId, nativeTurnId: 'n1', inputIds: ['x'] }, { turnId: a.turnId });
    await until(() => lane2.activeTurn()?.turnId === a.turnId);
    expect(lane2.activeTurn()).toMatchObject({ owner: 'fake:alice' });

    expect(await lane2.command({ type: 'input', sessionKey: 's1', input: input('next', { id: 'y' }), mode: 'queue' })).toEqual({ ok: true, disposition: 'queued' });
    expect(h2.session!.starts).toHaveLength(0);
    h2.session!.complete(a.turnId, ['x']);
    await until(() => h2.session!.starts.length === 1);
    expect(bodies(a.events(), 'turn.completed')).toEqual([{ t: 'turn.completed', turnId: a.turnId, status: 'completed' }]);
    expect(bodies(a.events(), 'input.rejected')).toEqual([]);
    assertConformingStream(a.events(), { allowTrailing: true });
  });

  it('settles a turn nobody adopted as ambiguous before the next turn starts, rejecting its unconsumed inputs #IN-1 #RS-5', async () => {
    const a = await firstHost();
    const h2 = new ManualHarness();
    const lane2 = nextLane(a.hub, h2);
    await lane2.command({ type: 'input', sessionKey: 's1', input: input('next', { id: 'y' }), mode: 'queue' });
    await until(() => h2.session?.starts.length === 1);
    expect(bodies(a.events(), 'turn.completed')[0]).toMatchObject({ turnId: a.turnId, status: 'ambiguous', error: { code: 'host_restarted' } });
    // No reply route: the turn's card, finalized as ambiguous, already tells the sender.
    expect(bodies(a.events(), 'input.rejected')).toEqual([{ t: 'input.rejected', inputIds: ['x'], reason: 'host_restarted' }]);
    expect(a.hub.snapshot('s1').turn?.turnId).toBe(h2.session!.starts[0]!.turnId);
  });

  it('detach rejects the inputs queued behind the running turn (lane_closed, with their route), never the turn\'s own; the next lane still adopts it #IN-1 #RS-6', async () => {
    const h1 = new ManualHarness();
    const a = setup({ harness: h1 });
    const send = (i: ReturnType<typeof input>) => a.lane.command({ type: 'input', sessionKey: 's1', input: i, mode: 'queue' });
    await send(input('long job', { id: 'x' }));
    await until(() => bodies(a.events(), 'turn.started').length === 1);
    const turnId = h1.session!.starts[0]!.turnId;
    await send(input('next', { id: 'y' }));
    await send(input('other chat', { id: 'z', route: route('c2') }));
    a.lane.detach('gateway stopping');
    await h1.session!.close();
    await new Promise((r) => setTimeout(r, 10));
    expect(bodies(a.events(), 'input.rejected')).toEqual([
      { t: 'input.rejected', inputIds: ['y'], reason: 'lane_closed: gateway stopping', replyRoute: route() },
      { t: 'input.rejected', inputIds: ['z'], reason: 'lane_closed: gateway stopping', replyRoute: route('c2') },
    ]);
    expect(a.hub.snapshot('s1')).toMatchObject({ queued: [], turn: { turnId, inputIds: ['x'] } });
    expect(settleLeftoverInputs(a.hub, 's1')).toEqual([]);

    const h2 = new ManualHarness();
    const lane2 = nextLane(a.hub, h2);
    await lane2.open();
    h2.session!.push({ t: 'turn.adopted', turnId, nativeTurnId: 'n1', inputIds: ['x'] }, { turnId });
    await until(() => lane2.activeTurn()?.turnId === turnId);
    h2.session!.complete(turnId, ['x']);
    await until(() => bodies(a.events(), 'turn.completed').length === 1);
    expect(bodies(a.events(), 'turn.completed')).toEqual([{ t: 'turn.completed', turnId, status: 'completed' }]);
    expect(bodies(a.events(), 'input.rejected').flatMap((b) => (b as BodyOf<'input.rejected'>).inputIds)).toEqual(['y', 'z']);
  });

  it('crash leftovers: inputs a previous process admitted and never settled are rejected (host_restarted) at startup; the open turn is left to adoption #IN-1 #RS-6', async () => {
    const h1 = new ManualHarness();
    const a = setup({ harness: h1 });
    await a.lane.command({ type: 'input', sessionKey: 's1', input: input('long job', { id: 'x' }), mode: 'queue' });
    await until(() => bodies(a.events(), 'turn.started').length === 1);
    await a.lane.command({ type: 'input', sessionKey: 's1', input: input('next', { id: 'y' }), mode: 'queue' });
    // The process dies here: no close, no detach.
    expect(a.hub.snapshot('s1').queued).toEqual(['y']);

    expect(settleLeftoverInputs(a.hub, 's1')).toEqual(['y']);
    expect(bodies(a.events(), 'input.rejected')).toEqual([{ t: 'input.rejected', inputIds: ['y'], reason: 'host_restarted' }]);
    expect(a.hub.snapshot('s1').queued).toEqual([]);
    expect(a.hub.snapshot('s1').turn?.inputIds).toEqual(['x']);
    expect(settleLeftoverInputs(a.hub, 's1')).toEqual([]); // idempotent
  });
  it('an adopted turn that ends without reporting its inputs consumed settles them #IN-1 #RS-2', async () => {
    const a = await firstHost();
    const h2 = new ManualHarness();
    const lane2 = nextLane(a.hub, h2);
    await lane2.open();
    h2.session!.push({ t: 'turn.adopted', turnId: a.turnId, nativeTurnId: 'n1', inputIds: ['x'] }, { turnId: a.turnId });
    await until(() => lane2.activeTurn()?.turnId === a.turnId);
    h2.session!.complete(a.turnId, []);
    await until(() => bodies(a.events(), 'turn.completed').length === 1);
    await lane2.whenIdle();
    expect(terminalOf(a.events(), 'x')).not.toEqual([]);
  });

  it('detach while a turn is still starting: the turn is recorded open, so the next host adopts or settles it, never rejecting its inputs as leftovers #IN-1 #RS-2', async () => {
    const g = gate();
    class SlowStart extends ManualSession {
      override async startTurn(turnId: string, inputs: InputRecord[], run?: RunSpec) {
        this.starts.push({ turnId, inputs, ...(run ? { run } : {}) });
        await g.promise; // handed to the harness; its turn.started has not come back yet
      }
    }
    class SlowHarness extends ManualHarness {
      override async open(args: HarnessOpenArgs) {
        this.session = new SlowStart(args);
        return this.session;
      }
    }
    const h1 = new SlowHarness();
    const a = setup({ harness: h1 });
    void a.lane.command({ type: 'input', sessionKey: 's1', input: input('long job', { id: 'x' }), mode: 'queue' });
    await until(() => h1.session?.starts.length === 1);
    const turnId = h1.session!.starts[0]!.turnId;
    a.lane.detach('gateway stopping');
    g.open();
    await h1.session!.close();
    await new Promise((r) => setTimeout(r, 10));
    expect(a.hub.snapshot('s1').turn).toMatchObject({ turnId, inputIds: ['x'] });
    expect(settleLeftoverInputs(a.hub, 's1')).toEqual([]);

    const h2 = new ManualHarness();
    const lane2 = nextLane(a.hub, h2);
    await lane2.open();
    h2.session!.push({ t: 'turn.adopted', turnId, nativeTurnId: 'n1', inputIds: ['x'] }, { turnId });
    await until(() => lane2.activeTurn()?.turnId === turnId);
    h2.session!.complete(turnId, ['x']);
    await until(() => bodies(a.events(), 'turn.completed').length === 1);
    await lane2.whenIdle();
    expect(terminalOf(a.events(), 'x').map((b) => b.t)).toEqual(['input.consumed']);
  });

  it('a leftover turn nobody adopts is settled ambiguous once the lane opens, without waiting for a new input #RS-5', async () => {
    const a = await firstHost();
    const lane2 = nextLane(a.hub, new ManualHarness());
    await lane2.open();
    await new Promise((r) => setTimeout(r, 50));
    await lane2.whenIdle();
    expect(bodies(a.events(), 'turn.completed')).toMatchObject([{ turnId: a.turnId, status: 'ambiguous', error: { code: 'host_restarted' } }]);
    expect(a.hub.snapshot('s1').turn).toBeNull();
  });
});

describe('Lane: close', () => {
  it('close rejects queued inputs (lane_closed) and the interrupted turn\'s; nothing stays queued #IN-1 #RS-6', async () => {
    const h = new ManualHarness();
    const { lane, events, hub } = setup({ harness: h });
    const send = (i: ReturnType<typeof input>) => lane.command({ type: 'input', sessionKey: 's1', input: i, mode: 'queue' });
    await send(input('long job', { id: 'x' }));
    await until(() => bodies(events(), 'turn.started').length === 1);
    const turnId = h.session!.starts[0]!.turnId;
    await send(input('q1', { id: 'q1' }));
    await send(input('q2', { id: 'q2' }));
    h.session!.complete(turnId, [], 'interrupted'); // what the harness reports as it closes (handled after close begins)
    await lane.close('gateway stopping');
    await lane.whenIdle();
    expect(bodies(events(), 'input.rejected')).toEqual([
      { t: 'input.rejected', inputIds: ['q1', 'q2'], reason: 'lane_closed: gateway stopping', replyRoute: route() },
      { t: 'input.rejected', inputIds: ['x'], reason: 'interrupted' },
    ]);
    expect(hub.snapshot('s1').queued).toEqual([]);
    expect(await send(input('late', { id: 'late' }))).toEqual({ ok: false, reason: 'closed' });
  });

  it('an input requeued as the turn ends during close is rejected, not stranded #IN-1', async () => {
    const h = new ManualHarness();
    const { lane, events, hub } = setup({ harness: h });
    await lane.command({ type: 'input', sessionKey: 's1', input: input('x', { id: 'x' }), mode: 'queue' });
    await until(() => bodies(events(), 'turn.started').length === 1);
    const turnId = h.session!.starts[0]!.turnId;
    h.session!.complete(turnId, []); // completed without consuming x (normally re-queued once), handled after close begins
    await lane.close('gateway stopping');
    await lane.whenIdle();
    expect(bodies(events(), 'input.rejected')).toEqual([{ t: 'input.rejected', inputIds: ['x'], reason: 'lane_closed: gateway stopping', replyRoute: route() }]);
    expect(hub.snapshot('s1').queued).toEqual([]);
    expect(h.session!.starts).toHaveLength(1);
  });

  it('an input whose admission was awaiting a policy hook when the lane closed is rejected #IN-1', async () => {
    const h = new ManualHarness();
    const g = gate();
    const { lane, events, hub } = setup({
      harness: h,
      policy: policy({
        control: async () => {
          await g.promise;
          return 'deny';
        },
      }),
    });
    await lane.command({ type: 'input', sessionKey: 's1', input: input('x', { id: 'x' }), mode: 'queue' });
    await until(() => bodies(events(), 'turn.started').length === 1);
    const pending = lane.command({ type: 'input', sessionKey: 's1', input: input('stop!', { id: 'i' }), mode: 'interrupt' });
    await new Promise((r) => setTimeout(r, 5));
    lane.detach('gateway stopping');
    g.open();
    expect(await pending).toEqual({ ok: true, disposition: 'queued' });
    expect(bodies(events(), 'input.rejected')).toEqual([{ t: 'input.rejected', inputIds: ['i'], reason: 'lane_closed: gateway stopping', replyRoute: route() }]);
    expect(hub.snapshot('s1').queued).toEqual([]);
  });

  it('close with preserveQueue clears memory without input.rejected, resolves whenIdle, and requeues persist full InputRecord #IN-1 #RS-6', async () => {
    const h = new ManualHarness();
    const { lane, events, hub } = setup({ harness: h });
    const send = (i: ReturnType<typeof input>) => lane.command({ type: 'input', sessionKey: 's1', input: i, mode: 'queue' });
    await send(input('first', { id: 'x', principal: 'fake:alice', route: route('c1') }));
    await until(() => bodies(events(), 'turn.started').length === 1);
    const turnId = h.session!.starts[0]!.turnId;
    await send(input('second', { id: 'q1', principal: 'fake:bob', route: route('c2') }));
    await send(input('third', { id: 'q2', principal: 'fake:bob', route: route('c2') }));

    // Turn 1 completes without consuming x (normally requeued once) during a queue-preserving close.
    h.session!.complete(turnId, []);
    await lane.close('gateway stopping', { preserveQueue: true });
    await lane.whenIdle();

    expect(lane.queued()).toEqual([]);
    expect(bodies(events(), 'input.rejected')).toEqual([]);
    const requeuedAdmit = (bodies(events(), 'input.admitted') as BodyOf<'input.admitted'>[]).filter((b) => b.inputId === 'x');
    expect(requeuedAdmit).toHaveLength(2);
    expect(requeuedAdmit[1]!.input).toMatchObject({ inputId: 'x' });
    expect(hub.snapshot('s1').queued).toEqual(['q1', 'q2', 'x']);

    // Next host restores in first-admission seq order with preserved retry count (attempts = 1 for x).
    const h2 = new ManualHarness();
    const lane2 = new Lane({ sessionKey: 's1', harness: h2, hub, policy: policy(), thinkingHeadline: null });
    expect(await lane2.restoreQueued()).toEqual(['x', 'q1', 'q2']);
    await until(() => h2.session?.starts.length === 1);
    expect(h2.session!.starts[0]!.inputs.map((i) => i.inputId)).toEqual(['x']);
    // Failing to consume x a second time rejects it (IN-2 preserved across restart), then runs [q1, q2].
    h2.session!.complete(h2.session!.starts[0]!.turnId, []);
    await until(() => h2.session!.starts.length === 2);
    expect(h2.session!.starts[1]!.inputs.map((i) => i.inputId)).toEqual(['q1', 'q2']);
    h2.session!.complete(h2.session!.starts[1]!.turnId, ['q1', 'q2']);
    await lane2.whenIdle();
    expect(bodies(events(), 'input.rejected')).toEqual([{ t: 'input.rejected', inputIds: ['x'], reason: 'not_consumed' }]);
    expect(hub.snapshot('s1').queued).toEqual([]);
  });

  it('detach with preserveQueue + open adoptionBarrier lets turn.adopted drain before restoreQueued runs #RS-6 #RS-2', async () => {
    const h1 = new ManualHarness();
    const a = setup({ harness: h1 });
    await a.lane.command({ type: 'input', sessionKey: 's1', input: input('long job', { id: 'x' }), mode: 'queue' });
    await until(() => bodies(a.events(), 'turn.started').length === 1);
    const turnId = h1.session!.starts[0]!.turnId;
    await a.lane.command({ type: 'input', sessionKey: 's1', input: input('queued behind', { id: 'y' }), mode: 'queue' });

    a.lane.detach('gateway stopping', { preserveQueue: true });
    await h1.session!.close();
    expect(bodies(a.events(), 'input.rejected')).toEqual([]);
    expect(a.hub.snapshot('s1')).toMatchObject({ queued: ['y'], turn: { turnId, inputIds: ['x'] } });

    class AdoptingOnOpen extends ManualHarness {
      override async open(args: HarnessOpenArgs) {
        const s = await super.open(args);
        s.push({ t: 'session.bound', nativeId: 'n1' });
        s.push({ t: 'turn.adopted', turnId, nativeTurnId: 'nt1', inputIds: ['x'] }, { turnId });
        return s;
      }
    }
    const h2 = new AdoptingOnOpen();
    const lane2 = new Lane({ sessionKey: 's1', harness: h2, hub: a.hub, policy: policy(), thinkingHeadline: null });
    await lane2.open();
    // Immediately after open(), adoptionBarrier has drained session.bound + turn.adopted.
    expect(lane2.activeTurn()?.turnId).toBe(turnId);
    expect(await lane2.restoreQueued()).toEqual(['y']);
    expect(bodies(a.events(), 'turn.completed')).toEqual([]);
    expect(h2.session!.starts).toHaveLength(0);
    expect(lane2.queued()).toEqual(['y']);

    // Once adopted turn completes, restored input y runs once.
    h2.session!.complete(turnId, ['x']);
    await until(() => h2.session!.starts.length === 1);
    expect(h2.session!.starts[0]!.inputs.map((i) => i.inputId)).toEqual(['y']);
    h2.session!.complete(h2.session!.starts[0]!.turnId, ['y']);
    await lane2.whenIdle();
    expect(bodies(a.events(), 'turn.completed')).toHaveLength(2);
    expect(bodies(a.events(), 'input.rejected')).toEqual([]);
  });

  it('restoreQueued skips pump while dangling is pending adoption, then settleLeftover settles dangling and pumps restored queue #RS-6 #RS-5', async () => {
    const h1 = new ManualHarness();
    const a = setup({ harness: h1 });
    await a.lane.command({ type: 'input', sessionKey: 's1', input: input('long job', { id: 'x' }), mode: 'queue' });
    await until(() => bodies(a.events(), 'turn.started').length === 1);
    const turnId = h1.session!.starts[0]!.turnId;
    await a.lane.command({ type: 'input', sessionKey: 's1', input: input('queued behind', { id: 'y' }), mode: 'queue' });
    a.lane.detach('gateway stopping', { preserveQueue: true });
    await h1.session!.close();

    // Non-adopting open: harness emits no turn.adopted; restoreQueued must not prematurely destroy dangling before settleLeftover.
    const h2 = new ManualHarness();
    const lane2 = new Lane({ sessionKey: 's1', harness: h2, hub: a.hub, policy: policy(), thinkingHeadline: null });
    await lane2.open();
    expect(await lane2.restoreQueued()).toEqual(['y']);
    await until(() => h2.session!.starts.length === 1);
    expect(bodies(a.events(), 'turn.completed')[0]).toMatchObject({ turnId, status: 'ambiguous', error: { code: 'host_restarted' } });
    expect(h2.session!.starts[0]!.inputs.map((i) => i.inputId)).toEqual(['y']);
    h2.session!.complete(h2.session!.starts[0]!.turnId, ['y']);
    await lane2.whenIdle();
    expect(bodies(a.events(), 'input.rejected')).toEqual([{ t: 'input.rejected', inputIds: ['x'], reason: 'host_restarted' }]);
  });

  it('commits turn.started with handed context IDs before calling startTurn and drops duplicate harness turn.started #IN-1 #IN-6', async () => {
    let loggedBeforeStartTurn: BodyOf<'turn.started'>[] = [];
    class InspectStartHarness extends ManualHarness {
      override async open(args: HarnessOpenArgs) {
        const s = await super.open(args);
        const origStart = s.startTurn.bind(s);
        s.startTurn = async (turnId, inputs, run) => {
          loggedBeforeStartTurn = bodies(events(), 'turn.started') as BodyOf<'turn.started'>[];
          await origStart(turnId, inputs, run);
          // Emit duplicate turn.started as harnesses do; lane must drop it.
          s.push({ t: 'turn.started', turnId, inputIds: inputs.map((x) => x.inputId), replyRoute: inputs[0]?.replyRoute ?? null, run: run ?? args.run }, { turnId });
        };
        return s;
      }
    }
    const h = new InspectStartHarness();
    const { lane, events } = setup({ harness: h });
    await lane.observe(input('ctx line', { id: 'c1' }));
    await lane.command({ type: 'input', sessionKey: 's1', input: input('prompt', { id: 'q1' }), mode: 'queue' });
    await until(() => h.session?.starts.length === 1);
    expect(loggedBeforeStartTurn).toHaveLength(1);
    expect(loggedBeforeStartTurn[0]).toMatchObject({ initiator: 'host', inputIds: ['c1', 'q1'] });
    h.session!.complete(h.session!.starts[0]!.turnId, ['q1']);
    await lane.whenIdle();
    expect(bodies(events(), 'turn.started')).toHaveLength(1);
    expect(bodies(events(), 'input.rejected')).toEqual([]);
  });

  it('detach while startTurn is in flight and rejects keeps the turn open without calling endTurn or interrupt #IN-1 #RS-2', async () => {
    // Subcase A: startTurn rejects after detach (transport disconnected by adapter.detach()).
    const g1 = gate();
    let interrupts1 = 0;
    class RejectingStartSession extends ManualSession {
      override async startTurn(turnId: string, inputs: InputRecord[], run?: RunSpec) {
        this.starts.push({ turnId, inputs, ...(run ? { run } : {}) });
        await g1.promise;
        throw new Error('socket closed on detach');
      }
      override async interrupt() {
        interrupts1++;
      }
    }
    class RejectingStartHarness extends ManualHarness {
      override async open(args: HarnessOpenArgs) {
        this.session = new RejectingStartSession(args);
        return this.session;
      }
    }
    const h1 = new RejectingStartHarness();
    const a = setup({ harness: h1 });
    const cmd1 = a.lane.command({ type: 'input', sessionKey: 's1', input: input('in flight', { id: 'x1' }), mode: 'queue' });
    await until(() => h1.session?.starts.length === 1);
    const turn1 = h1.session!.starts[0]!.turnId;
    a.lane.detach('gateway stopping', { preserveQueue: true });
    g1.open();
    await cmd1;
    expect(bodies(a.events(), 'turn.completed')).toEqual([]);
    expect(bodies(a.events(), 'input.rejected')).toEqual([]);
    expect(a.hub.snapshot('s1').turn).toMatchObject({ turnId: turn1, inputIds: ['x1'] });
    expect(interrupts1).toBe(0);

    // Subcase B: startTurn resolves after detach with interruptRequested already set — must NOT call s.interrupt().
    const g2 = gate();
    let interrupts2 = 0;
    class SlowResolveSession extends ManualSession {
      override async startTurn(turnId: string, inputs: InputRecord[], run?: RunSpec) {
        this.starts.push({ turnId, inputs, ...(run ? { run } : {}) });
        await g2.promise;
      }
      override async interrupt() {
        interrupts2++;
      }
    }
    class SlowResolveHarness extends ManualHarness {
      override async open(args: HarnessOpenArgs) {
        this.session = new SlowResolveSession(args);
        return this.session;
      }
    }
    const h2 = new SlowResolveHarness();
    const b = setup({ harness: h2 });
    const cmd2 = b.lane.command({ type: 'input', sessionKey: 's1', input: input('in flight 2', { id: 'x2' }), mode: 'queue' });
    await until(() => h2.session?.starts.length === 1);
    // Mark interruptRequested before detach.
    const activeTurnObj = (b.lane as unknown as { turn?: { interruptRequested: boolean } }).turn!;
    activeTurnObj.interruptRequested = true;
    b.lane.detach('gateway stopping', { preserveQueue: true });
    g2.open();
    await cmd2;
    expect(interrupts2).toBe(0);
    expect(bodies(b.events(), 'turn.completed')).toEqual([]);
  });

  it('close with preserveQueue while ensureSession rejects preserves the unstarted input in snapshot.queued #IN-1 #RS-6', async () => {
    const g = gate();
    class SlowFailOpenHarness extends ManualHarness {
      override async open(_args: HarnessOpenArgs): Promise<ManualSession> {
        await g.promise;
        throw new Error('adapter disposed during stop');
      }
    }
    const h = new SlowFailOpenHarness();
    const { lane, events, hub } = setup({ harness: h });
    const cmd = lane.command({ type: 'input', sessionKey: 's1', input: input('wait open', { id: 'p1' }), mode: 'queue' });
    await new Promise((r) => setTimeout(r, 10));
    const closing = lane.close('gateway stopping', { preserveQueue: true });
    g.open();
    await cmd;
    await closing;
    await lane.whenIdle();
    expect(bodies(events(), 'turn.started')).toEqual([]);
    expect(bodies(events(), 'input.rejected')).toEqual([]);
    expect(hub.snapshot('s1').queued).toEqual(['p1']);
  });

  it('open({ settleNow: true }) awaits settleLeftover before returning when the harness does not adopt #RS-5 #RS-6', async () => {
    const h1 = new ManualHarness();
    const a = setup({ harness: h1 });
    await a.lane.command({ type: 'input', sessionKey: 's1', input: input('long job', { id: 'x' }), mode: 'queue' });
    await until(() => bodies(a.events(), 'turn.started').length === 1);
    const turnId = h1.session!.starts[0]!.turnId;
    a.lane.detach('gateway stopping', { preserveQueue: true });
    await h1.session!.close();

    const h2 = new ManualHarness();
    const lane2 = new Lane({ sessionKey: 's1', harness: h2, hub: a.hub, policy: policy(), thinkingHeadline: null });
    await lane2.open(undefined, { settleNow: true });
    // Immediately upon open() resolving (no setTimeout needed), unadopted turn is settled.
    expect(bodies(a.events(), 'turn.completed')).toEqual([expect.objectContaining({ turnId, status: 'ambiguous', error: expect.objectContaining({ code: 'host_restarted', retryable: false }) })]);
    expect(a.hub.snapshot('s1').turn).toBeNull();
  });

  it('settleDangling does not emit spurious input.rejected for revised context hand-IDs (${id}@${seq}) #IN-1 #IN-6', async () => {
    const h1 = new ManualHarness();
    const a = setup({ harness: h1 });
    // Observe c1, hand it in Turn 1, then revise c1 so Turn 2 receives hand-ID `c1@<seq>`.
    await a.lane.observe(input('v1', { id: 'c1' }));
    await a.lane.command({ type: 'input', sessionKey: 's1', input: input('q1', { id: 'q1' }), mode: 'queue' });
    await until(() => h1.session?.starts.length === 1);
    h1.session!.complete(h1.session!.starts[0]!.turnId, ['q1']);
    await a.lane.whenIdle();

    await a.lane.observe(input('v2', { id: 'c1' }));
    await a.lane.command({ type: 'input', sessionKey: 's1', input: input('q2', { id: 'q2' }), mode: 'queue' });
    await until(() => h1.session!.starts.length === 2);
    const turn2Start = bodies(a.events(), 'turn.started')[1] as BodyOf<'turn.started'>;
    expect(turn2Start.inputIds.some((id) => /^c1@\d+$/.test(id))).toBe(true);
    a.lane.detach('crash', { preserveQueue: true });
    await h1.session!.close();

    const lane2 = new Lane({ sessionKey: 's1', harness: new ManualHarness(), hub: a.hub, policy: policy(), thinkingHeadline: null });
    await lane2.settleLeftover();
    expect(bodies(a.events(), 'input.rejected')).toEqual([{ t: 'input.rejected', inputIds: ['q2'], reason: 'host_restarted' }]);
  });
});

describe('Lane: named harness instances', () => {
  it('opens the adapter the turn names, attributes events to it, and switches generations when the plan changes it #FC-2', async () => {
    const a = new FakeHarness(undefined, 'inst-a');
    const b = new FakeHarness(undefined, 'inst-b');
    let use = 'inst-a';
    const resumed: string[] = [];
    const pick = (name: string) => {
      if (name === 'inst-a') return a;
      if (name === 'inst-b') return b;
      throw new Error(`no harness ${name}`);
    };
    const { lane, events } = setup({
      harness: a,
      harnessFor: pick,
      resumeFor: (id) => (resumed.push(id), id === 'inst-b' ? 'native-b-old' : undefined),
      policy: policy({ plan: async () => ({ harness: use, model: 'm', profile: 'bypass' }) }),
    });
    const send = async (text: string) => {
      await lane.command({ type: 'input', sessionKey: 's1', input: input(text), mode: 'queue' });
      await lane.whenIdle();
    };
    await send('one');
    await send('two');
    expect(a.sessions).toHaveLength(1);
    use = 'inst-b';
    await send('three');
    expect(b.sessions).toHaveLength(1);
    expect(b.sessions[0]!.args).toMatchObject({ run: { harness: 'inst-b' }, resume: 'native-b-old', generation: 2 });
    expect(resumed).toEqual(['inst-a', 'inst-b']);
    const evs = events();
    const turns = evs.filter((e) => e.body.t === 'turn.completed');
    expect(turns.map((e) => [e.harness, e.generation])).toEqual([
      ['inst-a', 1],
      ['inst-a', 1],
      ['inst-b', 2],
    ]);
    expect(bodies(evs, 'notice')).toContainEqual(expect.objectContaining({ code: 'runtime_restart', message: 'switching harness inst-a → inst-b' }));
    // Nothing from the closed inst-a binding is recorded after the switch.
    const switchAt = evs.findIndex((e) => e.body.t === 'notice');
    expect(evs.slice(switchAt + 1).filter((e) => e.harness === 'inst-a')).toEqual([]);

    // An unknown instance rejects the turn's inputs instead of wedging the lane.
    use = 'nope';
    await send('four');
    expect(bodies(events(), 'input.rejected').at(-1)).toMatchObject({ reason: 'start_failed: no harness nope' });
  });
});

describe('Lane: robustness', () => {
  const blocking = () =>
    new FakeHarness(
      (t) =>
        new Promise((_, reject) => {
          t.signal.addEventListener('abort', () => reject(new Error('aborted')));
        }),
    );
  const guest = (text: string, id: string, who: string) => input(text, { id, principal: who, labels: ['guest'] });

  it('an input that arrives before the harness reports its adoption waits for it instead of settling the turn as ambiguous #RS-2', async () => {
    const h1 = new ManualHarness();
    const a = setup({ harness: h1 });
    await a.lane.command({ type: 'input', sessionKey: 's1', input: input('long job', { id: 'x' }), mode: 'queue' });
    await until(() => bodies(a.events(), 'turn.started').length === 1);
    const turnId = h1.session!.starts[0]!.turnId;
    a.lane.detach();
    await h1.session!.close();

    // Like Codex over a socket: the session reports the still-running turn as soon as it opens.
    class Adopting extends ManualHarness {
      override async open(args: Parameters<ManualHarness['open']>[0]) {
        const s = await super.open(args);
        s.push({ t: 'turn.adopted', turnId, nativeTurnId: 'n1', inputIds: ['x'] }, { turnId });
        return s;
      }
    }
    const h2 = new Adopting();
    const lane2 = new Lane({ sessionKey: 's1', harness: h2, hub: a.hub, policy: policy(), thinkingHeadline: null });
    expect(await lane2.command({ type: 'input', sessionKey: 's1', input: input('next', { id: 'y' }), mode: 'queue' })).toMatchObject({ ok: true });
    await until(() => lane2.activeTurn()?.turnId === turnId);
    expect(lane2.activeTurn()).toMatchObject({ owner: 'fake:alice' });
    expect(bodies(a.events(), 'turn.completed')).toEqual([]);
    expect(h2.session!.starts).toHaveLength(0);
    expect(lane2.queued()).toEqual(['y']);
    h2.session!.complete(turnId, ['x']);
    await until(() => h2.session!.starts.length === 1);
    expect(bodies(a.events(), 'turn.completed')).toEqual([{ t: 'turn.completed', turnId, status: 'completed' }]);
    expect(bodies(a.events(), 'input.rejected')).toEqual([]);
  });

  it('a throwing policy.escalate after a model escalation denies the request with a notice #RQ-2', async () => {
    const got: Decision[] = [];
    const { lane, events } = setup({
      harness: new FakeHarness(async (t) => {
        t.emit(req('r1'));
        got.push(await t.waitDecision('r1'));
      }),
      policy: policy({
        resolve: async () => ({ kind: 'model', model: 'judge' }),
        escalate: async () => {
          throw new Error('escalate boom');
        },
      }),
      modelReviewer: async () => ({ escalate: true }),
    });
    await lane.command({ type: 'input', sessionKey: 's1', input: input('go'), mode: 'queue' });
    await until(() => bodies(events(), 'turn.completed').length === 1);
    expect(got[0]).toMatchObject({ kind: 'deny' });
    expect(bodies(events(), 'request.resolved')[0]).toMatchObject({ requestId: 'r1', decision: { kind: 'deny' } });
    expect(bodies(events(), 'notice')).toContainEqual(expect.objectContaining({ message: expect.stringContaining('escalate boom') }));
  });

  it('a throwing policy.escalate without a reviewer denies the request and keeps the harness session #RQ-2', async () => {
    const got: Decision[] = [];
    const h = new FakeHarness(async (t) => {
      t.emit(req('r1'));
      got.push(await t.waitDecision('r1'));
    });
    const { lane, events } = setup({
      harness: h,
      policy: policy({
        resolve: async () => ({ kind: 'model', model: 'judge' }),
        escalate: async () => {
          throw new Error('escalate boom');
        },
      }),
    });
    await lane.command({ type: 'input', sessionKey: 's1', input: input('go'), mode: 'queue' });
    await until(() => bodies(events(), 'turn.completed').length === 1);
    expect(got[0]).toMatchObject({ kind: 'deny' });
    expect(bodies(events(), 'turn.completed')[0]).toMatchObject({ status: 'completed' });
    await lane.command({ type: 'input', sessionKey: 's1', input: input('again'), mode: 'queue' });
    await until(() => bodies(events(), 'turn.completed').length === 2);
    expect(h.sessions).toHaveLength(1);
  });

  it('an exception while handling one harness event is logged and consumption continues #IN-1', async () => {
    const h = new FakeHarness(async (t) => {
      t.emit({ t: 'plan.updated', steps: [{ text: 'a', status: 'pending' }] });
      t.emit({ t: 'text.snapshot', text: 'done', final: true }, { audience: 'answer' });
    });
    const { lane, hub, events } = setup({ harness: h });
    const append = hub.append.bind(hub);
    let thrown = false;
    hub.append = (k, d) => {
      if (d.body.t === 'plan.updated' && !thrown) {
        thrown = true;
        throw new Error('disk full');
      }
      return append(k, d);
    };
    await lane.command({ type: 'input', sessionKey: 's1', input: input('go'), mode: 'queue' });
    await until(() => bodies(events(), 'turn.completed').length === 1);
    expect(bodies(events(), 'turn.completed')[0]).toMatchObject({ status: 'completed' });
    expect(bodies(events(), 'text.snapshot')).toHaveLength(1);
    expect(bodies(events(), 'notice')).toContainEqual(expect.objectContaining({ message: expect.stringContaining('disk full') }));
    await lane.command({ type: 'input', sessionKey: 's1', input: input('again'), mode: 'queue' });
    await until(() => bodies(events(), 'turn.completed').length === 2);
    expect(h.sessions).toHaveLength(1);
  });

  it('a request opened while idle is not cancelled by the next turn ending #RQ-2', async () => {
    const h = new ManualHarness();
    const { lane, events } = setup({ harness: h, policy: policy({ resolve: async () => ({ kind: 'human', principals: ['fake:alice'], routes: [] }) }) });
    await lane.command({ type: 'input', sessionKey: 's1', input: input('one', { id: 'a' }), mode: 'queue' });
    await until(() => h.session?.starts.length === 1);
    h.session!.complete(h.session!.starts[0]!.turnId, ['a']);
    await until(() => bodies(events(), 'turn.completed').length === 1);
    h.session!.push(req('idle1', { kind: 'elicitation' }));
    await until(() => bodies(events(), 'request.opened').length === 1);
    await lane.command({ type: 'input', sessionKey: 's1', input: input('two', { id: 'b' }), mode: 'queue' });
    await until(() => h.session!.starts.length === 2);
    h.session!.complete(h.session!.starts[1]!.turnId, ['b']);
    await until(() => bodies(events(), 'turn.completed').length === 2);
    expect(bodies(events(), 'request.resolved')).toEqual([]);
    expect(await lane.command({ type: 'resolve', sessionKey: 's1', requestId: 'idle1', decision: { kind: 'allow_once' }, origin: origin('fake:alice') })).toEqual({ ok: true });
    expect(h.session!.responses).toEqual([{ requestId: 'idle1', decision: { kind: 'allow_once' } }]);
  });

  it('interrupt with cancelQueue is authorised as cancel_queue: a turn owner who is not an owner cancels only their own queued inputs #CT-1', async () => {
    const ops: string[] = [];
    const base = policy();
    const { lane, events } = setup({
      harness: blocking(),
      policy: { ...base, control: async (a) => (ops.push(a.op), base.control!(a)) },
    });
    await lane.command({ type: 'input', sessionKey: 's1', input: guest('busy', 'c1', 'fake:carol'), mode: 'queue' });
    await until(() => bodies(events(), 'turn.started').length === 1);
    await lane.command({ type: 'input', sessionKey: 's1', input: guest('dave', 'd1', 'fake:dave'), mode: 'queue' });
    await lane.command({ type: 'input', sessionKey: 's1', input: guest('mine', 'c2', 'fake:carol'), mode: 'queue' });
    expect(await lane.command({ type: 'interrupt', sessionKey: 's1', origin: origin('fake:carol', ['guest']), cancelQueue: true })).toEqual({ ok: true });
    expect(ops).toEqual(['interrupt', 'cancel_queue']);
    expect(bodies(events(), 'input.cancelled')).toEqual([{ t: 'input.cancelled', inputIds: ['c2'], reason: 'interrupt' }]);
    await until(() => bodies(events(), 'turn.started').length === 2);
    expect(turnsOf(events()).at(-1)).toEqual(['d1']);
    await lane.close();
  });
  it('a throwing policy.control on an interrupt-mode input still settles it (input.rejected); a retry with the same id is not a duplicate #IN-1', async () => {
    const { lane, events } = setup({
      harness: blocking(),
      policy: policy({
        control: async () => {
          throw new Error('control boom');
        },
      }),
    });
    try {
      await lane.command({ type: 'input', sessionKey: 's1', input: input('a', { id: 'a' }), mode: 'queue' });
      await until(() => bodies(events(), 'turn.started').length === 1);
      const stop = input('stop', { id: 'i' });
      await lane.command({ type: 'input', sessionKey: 's1', input: stop, mode: 'interrupt' }).catch(() => undefined);
      expect(terminalOf(events(), 'i').map((b) => b.t)).toEqual(['input.rejected']);
      expect(await lane.command({ type: 'input', sessionKey: 's1', input: stop, mode: 'queue' }).catch(() => undefined)).not.toEqual({ ok: true, disposition: 'duplicate' });
    } finally {
      await lane.close();
    }
  });

  it('a throwing policy.plan on a steer still settles the input (input.rejected); a retry with the same id is not a duplicate #IN-1', async () => {
    const g = gate();
    let plans = 0;
    const { lane, events } = setup({
      harness: new SteerableHarness(() => g.promise),
      policy: policy({
        plan: async () => {
          if (++plans > 1) throw new Error('plan boom');
          return { ...RUN, profile: 'bypass' };
        },
      }),
    });
    await lane.command({ type: 'input', sessionKey: 's1', input: input('a', { id: 'a' }), mode: 'queue' });
    await until(() => bodies(events(), 'turn.started').length === 1);
    const more = input('more', { id: 's' });
    await lane.command({ type: 'input', sessionKey: 's1', input: more, mode: 'steer' }).catch(() => undefined);
    g.open();
    await until(() => bodies(events(), 'turn.completed').length === 1);
    await lane.whenIdle();
    expect(terminalOf(events(), 's').map((b) => b.t)).toEqual(['input.rejected']);
    expect(await lane.command({ type: 'input', sessionKey: 's1', input: more, mode: 'queue' }).catch(() => undefined)).not.toEqual({ ok: true, disposition: 'duplicate' });
  });
});

describe('Lane: command hooks (op ids)', () => {
  /** A lane over a log with transactions (a `decided` throw rolls its event back), and a `decided` that fails its first call. */
  function hooked(o: Partial<LaneOptions> & { harness?: HarnessAdapter } = {}) {
    const log = new SqliteSessionLog();
    const hub = new Hub(log);
    const w = setup({ hub, ...o });
    const calls: CommandResult[] = [];
    let failing = true;
    const decided = (r: CommandResult) => {
      calls.push(r);
      if (failing) {
        failing = false;
        throw new Error('disk I/O error');
      }
    };
    return { ...w, events: () => log.read('s1', 0), calls, hooks: { decided } };
  }
  const admittedOf = (evs: ReturnType<ReturnType<typeof setup>['events']>, inputId: string) =>
    bodies(evs, 'input.admitted').filter((b) => (b as BodyOf<'input.admitted'>).inputId === inputId).map((b) => (b as BodyOf<'input.admitted'>).disposition);

  it('a steer whose answer cannot be kept is admitted all the same (the harness has it) and settled once by its turn, never rejected; the command fails #PR-3 #IN-1', async () => {
    const g = gate();
    const h = new SteerableHarness(() => g.promise);
    const { lane, events, calls, hooks } = hooked({ harness: h });
    await lane.command({ type: 'input', sessionKey: 's1', input: input('a', { id: 'a' }), mode: 'queue' });
    await until(() => bodies(events(), 'turn.started').length === 1);
    const s = input('s', { id: 's', route: route('web', 'web') });
    await expect(lane.command({ type: 'input', sessionKey: 's1', input: s, mode: 'steer' }, hooks)).rejects.toThrow('disk I/O error');
    // Not a policy error: `decided` heard the steer once, and nothing answered policy_error.
    expect(calls).toEqual([{ ok: true, disposition: 'steer' }]);
    expect((h.sessions[0] as SteerableSession).current!.inputs.map((i) => i.inputId)).toEqual(['a', 's']);
    expect(admittedOf(events(), 's')).toEqual(['steer']);
    expect(bodies(events(), 'turn.delivery_added')).toMatchObject([{ route: route('web', 'web'), reason: 'steer' }]);
    g.open();
    await until(() => bodies(events(), 'turn.completed').length === 1);
    await lane.whenIdle();
    expect(terminalOf(events(), 's').map((b) => b.t)).toEqual(['input.consumed']);
    // Admitted: the same input again is a duplicate, never steered twice.
    expect(await lane.command({ type: 'input', sessionKey: 's1', input: s, mode: 'steer' }, hooks)).toEqual({ ok: true, disposition: 'duplicate' });
    expect(bodies(events(), 'turn.started')).toHaveLength(1);
  });

  it('a steer whose policy hook throws is rejected (policy_error) with that answer kept; when even that cannot be kept the rejection rolls back too #PR-3 #IN-1', async () => {
    const g = gate();
    let plans = 0;
    const { lane, events, calls, hooks } = hooked({
      harness: new SteerableHarness(() => g.promise),
      policy: policy({
        plan: async () => {
          if (++plans > 1) throw new Error('plan boom');
          return { ...RUN, profile: 'bypass' };
        },
      }),
    });
    await lane.command({ type: 'input', sessionKey: 's1', input: input('a', { id: 'a' }), mode: 'queue' });
    await until(() => bodies(events(), 'turn.started').length === 1);
    const s = input('s', { id: 's' });
    await expect(lane.command({ type: 'input', sessionKey: 's1', input: s, mode: 'steer' }, hooks)).rejects.toThrow('disk I/O error');
    expect(terminalOf(events(), 's')).toEqual([]);
    expect(await lane.command({ type: 'input', sessionKey: 's1', input: s, mode: 'steer' }, hooks)).toEqual({ ok: false, reason: 'policy_error' });
    expect(calls).toEqual([{ ok: false, reason: 'policy_error' }, { ok: false, reason: 'policy_error' }]);
    expect(terminalOf(events(), 's')).toMatchObject([{ t: 'input.rejected', reason: 'policy_error: plan boom' }]);
    expect(admittedOf(events(), 's')).toEqual([]);
    g.open();
    await until(() => bodies(events(), 'turn.completed').length === 1);
    await lane.whenIdle();
    expect(terminalOf(events(), 's').map((b) => b.t)).toEqual(['input.rejected']);
  });

  it('an observed input whose answer cannot be kept is not recorded either: the same message again is recorded once, not a duplicate #PR-3', async () => {
    const { lane, events, calls, hooks } = hooked();
    const o = input('fyi', { id: 'o' });
    await expect(lane.observe(o, hooks)).rejects.toThrow('disk I/O error');
    expect(admittedOf(events(), 'o')).toEqual([]);
    expect(lane.pendingContext()).toEqual([]);
    expect(await lane.observe(o, hooks)).toEqual({ ok: true, disposition: 'observe_only' });
    expect(calls).toEqual([{ ok: true, disposition: 'observe_only' }, { ok: true, disposition: 'observe_only' }]);
    expect(admittedOf(events(), 'o')).toEqual(['observe_only']);
    expect(lane.pendingContext().map((i) => i.inputId)).toEqual(['o']);
  });

  it('an input the loop guard stops whose answer cannot be kept leaves neither its record nor its notice; again, it is recorded once with its notice #PR-3', async () => {
    const { lane, events, calls, hooks } = hooked({ loopGuard: { maxHops: 3 } });
    const agent = (id: string): InputRecord => ({
      ...input('ping', { id }),
      origin: { ...origin('agent:writer', ['agent'], 'agent'), evidence: 'daemon', via: 'agent:writer:writer:main', adapter: 'agent' },
      cause: { peer: 'writer/writer:main', basis: 'internal', hop: 9, chain: 'in_root' },
    });
    await expect(lane.command({ type: 'input', sessionKey: 's1', input: agent('g1'), mode: 'queue' }, hooks)).rejects.toThrow('disk I/O error');
    expect(bodies(events())).toEqual([]);
    expect(await lane.command({ type: 'input', sessionKey: 's1', input: agent('g2'), mode: 'queue' }, hooks)).toEqual({ ok: true, disposition: 'observe_only' });
    expect(calls).toEqual([{ ok: true, disposition: 'observe_only' }, { ok: true, disposition: 'observe_only' }]);
    expect(bodies(events()).map((b) => b.t)).toEqual(['input.admitted', 'notice']);
    expect(admittedOf(events(), 'g2')).toEqual(['observe_only']);
    expect(bodies(events(), 'notice')).toMatchObject([{ code: 'loop_guard' }]);
    expect(bodies(events(), 'turn.started')).toEqual([]);
  });

  it('a queued input whose answer cannot be kept is neither admitted nor remembered: the same input again is admitted once and runs once, never answered duplicate #PR-3 #IN-1', async () => {
    const { lane, events, calls, hooks } = hooked();
    const q = input('hi', { id: 'q' });
    await expect(lane.command({ type: 'input', sessionKey: 's1', input: q, mode: 'queue' }, hooks)).rejects.toThrow('disk I/O error');
    expect(bodies(events())).toEqual([]);
    expect(lane.queued()).toEqual([]);
    expect(lane.dispatched()).toBe(false);
    expect(await lane.command({ type: 'input', sessionKey: 's1', input: q, mode: 'queue' }, hooks)).toEqual({ ok: true, disposition: 'new_turn' });
    expect(calls).toEqual([{ ok: true, disposition: 'new_turn' }, { ok: true, disposition: 'new_turn' }]);
    await until(() => bodies(events(), 'turn.completed').length === 1);
    await lane.whenIdle();
    expect(admittedOf(events(), 'q')).toEqual(['new_turn']);
    expect(turnsOf(events())).toEqual([['q']]);
    expect(terminalOf(events(), 'q').map((b) => b.t)).toEqual(['input.consumed']);
    // Admitted now: the same input again is a duplicate.
    expect(await lane.command({ type: 'input', sessionKey: 's1', input: q, mode: 'queue' }, hooks)).toEqual({ ok: true, disposition: 'duplicate' });
    expect(turnsOf(events())).toEqual([['q']]);
  });

  it('an interrupt-mode input whose answer cannot be kept stops nothing and is not remembered: the same input again stops the turn once and runs next #PR-3 #IN-1', async () => {
    let first = true;
    const { lane, events, calls, hooks } = hooked({
      harness: new FakeHarness(async (t) => {
        if (!first) return;
        first = false;
        await new Promise((_, reject) => t.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true }));
      }),
    });
    await lane.command({ type: 'input', sessionKey: 's1', input: input('a', { id: 'a' }), mode: 'queue' });
    await until(() => bodies(events(), 'turn.started').length === 1);
    const stop = input('stop', { id: 'i' });
    await expect(lane.command({ type: 'input', sessionKey: 's1', input: stop, mode: 'interrupt' }, hooks)).rejects.toThrow('disk I/O error');
    expect(admittedOf(events(), 'i')).toEqual([]);
    expect(lane.queued()).toEqual([]);
    expect(bodies(events(), 'turn.completed')).toEqual([]);
    expect(await lane.command({ type: 'input', sessionKey: 's1', input: stop, mode: 'interrupt' }, hooks)).toEqual({ ok: true, disposition: 'queued' });
    expect(calls).toEqual([{ ok: true, disposition: 'queued' }, { ok: true, disposition: 'queued' }]);
    await until(() => bodies(events(), 'turn.completed').length === 2);
    await lane.whenIdle();
    expect(turnsOf(events())).toEqual([['a'], ['i']]);
    expect(bodies(events(), 'turn.completed').map((b) => (b as BodyOf<'turn.completed'>).status)).toEqual(['interrupted', 'completed']);
    expect(admittedOf(events(), 'i')).toEqual(['queued']);
    expect(terminalOf(events(), 'i').map((b) => b.t)).toEqual(['input.consumed']);
  });

  it('an input the loop guard stops whose answer cannot be kept is not remembered either: the same input again is recorded once with its notice, never answered duplicate #PR-3', async () => {
    const { lane, events, calls, hooks } = hooked({ loopGuard: { maxHops: 3 } });
    const g: InputRecord = {
      ...input('ping', { id: 'g1' }),
      origin: { ...origin('agent:writer', ['agent'], 'agent'), evidence: 'daemon', via: 'agent:writer:writer:main', adapter: 'agent' },
      cause: { peer: 'writer/writer:main', basis: 'internal', hop: 9, chain: 'in_root' },
    };
    await expect(lane.command({ type: 'input', sessionKey: 's1', input: g, mode: 'queue' }, hooks)).rejects.toThrow('disk I/O error');
    expect(bodies(events())).toEqual([]);
    expect(await lane.command({ type: 'input', sessionKey: 's1', input: g, mode: 'queue' }, hooks)).toEqual({ ok: true, disposition: 'observe_only' });
    expect(calls).toEqual([{ ok: true, disposition: 'observe_only' }, { ok: true, disposition: 'observe_only' }]);
    expect(admittedOf(events(), 'g1')).toEqual(['observe_only']);
    expect(bodies(events(), 'notice')).toMatchObject([{ code: 'loop_guard' }]);
    expect(lane.pendingContext().map((i) => i.inputId)).toEqual(['g1']);
    expect(await lane.command({ type: 'input', sessionKey: 's1', input: g, mode: 'queue' }, hooks)).toEqual({ ok: true, disposition: 'duplicate' });
    expect(bodies(events(), 'notice')).toHaveLength(1);
    expect(bodies(events(), 'turn.started')).toEqual([]);
  });
});

describe('lane caps (CL-1)', () => {
  it('caps a harness only stands in with (probe `assumed`) are told as such and asked again on the next turn, until it can say #CL-1', async () => {
    const told: { steer: string; assumed: boolean }[] = [];
    const h = new ManualHarness();
    let assumed = true;
    h.probe = async () => ({ version: 'unknown', caps: { ...fakeHarnessCaps, steer: assumed ? 'none' : 'native' }, ...(assumed ? { assumed: true } : {}) });
    const { lane } = setup({ harness: h, onCaps: (caps, _id, a) => told.push({ steer: caps.steer, assumed: a }) });
    void lane.command({ type: 'input', sessionKey: 's1', input: input('one', { id: 'a' }), mode: 'queue' });
    await until(() => h.session?.starts.length === 1);
    h.session!.complete(h.session!.starts[0]!.turnId, ['a']);
    await lane.whenIdle();
    assumed = false;
    void lane.command({ type: 'input', sessionKey: 's1', input: input('two', { id: 'b' }), mode: 'queue' });
    await until(() => h.session?.starts.length === 2);
    expect(told).toEqual([
      { steer: 'none', assumed: true },
      { steer: 'native', assumed: false },
    ]);
    // Declared now: not asked again.
    h.session!.complete(h.session!.starts[1]!.turnId, ['b']);
    await lane.whenIdle();
    void lane.command({ type: 'input', sessionKey: 's1', input: input('three', { id: 'c' }), mode: 'queue' });
    await until(() => h.session?.starts.length === 3);
    expect(told).toHaveLength(2);
  });
});

describe('Lane: durable open requests & withdrawal across restarts (RS-7, RQ-1, RQ-2)', () => {
  it('rebuilds resolved map from log so late resolve returns already_resolved and re-offered requests forward decision once without reopening #RQ-1 #RS-7', async () => {
    const log = new SqliteSessionLog();
    const hub = new Hub(log);
    const h1 = new ManualHarness();
    const humanPolicy = policy({
      resolve: async () => ({ kind: 'human', principals: ['fake:alice'], routes: [], allowSessionAs: 'allow_once' }),
    });
    const lane1 = new Lane({ sessionKey: 's1', harness: h1, hub, policy: humanPolicy });
    await lane1.command({ type: 'input', sessionKey: 's1', input: input('go', { id: 'i1' }), mode: 'queue' });
    await until(() => h1.session?.starts.length === 1);
    const turnId = h1.session!.starts[0]!.turnId;
    h1.session!.push(req('r_allow', { allowAlways: true, allowedDecisions: ['allow_once', 'allow_session', 'deny'] }), { turnId });
    h1.session!.push(
      req('r_secret', {
        kind: 'question',
        allowedDecisions: ['answer', 'deny'],
        questions: [{ id: 'q1', text: 'API token?', secret: true }],
      }),
      { turnId },
    );
    await until(() => bodies(log.read('s1', 0), 'request.opened').length === 2);

    // Resolve both, then simulate crash (detach) before the harness ever received respond.
    expect(await lane1.command({ type: 'resolve', sessionKey: 's1', requestId: 'r_allow', decision: { kind: 'allow_session' }, origin: origin('fake:alice') })).toEqual({ ok: true });
    expect(await lane1.command({ type: 'resolve', sessionKey: 's1', requestId: 'r_secret', decision: { kind: 'answer', answers: { q1: 'super-secret' } }, origin: origin('fake:alice') })).toEqual({ ok: true });
    lane1.detach('crash');
    await h1.session!.close();

    // New Lane on same durable log: late resolve returns already_resolved immediately (RQ-1).
    const h2 = new ManualHarness();
    (h2 as unknown as { adopts: boolean }).adopts = true;
    const lane2 = new Lane({ sessionKey: 's1', harness: h2, hub, policy: humanPolicy });
    expect(await lane2.command({ type: 'resolve', sessionKey: 's1', requestId: 'r_allow', decision: { kind: 'deny' }, origin: origin('fake:alice') })).toEqual({ ok: false, reason: 'already_resolved' });
    expect(await lane2.command({ type: 'resolve', sessionKey: 's1', requestId: 'r_secret', decision: { kind: 'deny' }, origin: origin('fake:alice') })).toEqual({ ok: false, reason: 'already_resolved' });

    // Adopting harness re-offers both requestIds after restart: neither re-opens to humans,
    // and logged decisions are forwarded once (allowSessionAs applied; secret null -> deny).
    const openedBefore = bodies(log.read('s1', 0), 'request.opened').length;
    const origOpen = h2.open.bind(h2);
    h2.open = async (args) => {
      const s = await origOpen(args);
      s.push({ t: 'turn.adopted', turnId, inputIds: ['i1'] }, { turnId });
      return s;
    };
    await lane2.open(undefined, { settleNow: true });
    h2.session!.push(req('r_allow', { allowAlways: true, allowedDecisions: ['allow_once', 'allow_session', 'deny'] }), { turnId });
    h2.session!.push(req('r_allow', { allowAlways: true, allowedDecisions: ['allow_once', 'allow_session', 'deny'] }), { turnId }); // duplicate re-offer ignored
    h2.session!.push(req('r_secret', { kind: 'question', allowedDecisions: ['answer', 'deny'], questions: [{ id: 'q1', text: 'API token?', secret: true }] }), { turnId });
    await until(() => h2.session!.responses.length === 2);

    expect(bodies(log.read('s1', 0), 'request.opened')).toHaveLength(openedBefore);
    expect(lane2.hasPendingRequest('r_allow')).toBe(false);
    expect(lane2.hasPendingRequest('r_secret')).toBe(false);
    expect(h2.session!.responses).toEqual([
      { requestId: 'r_allow', decision: { kind: 'allow_once' } },
      { requestId: 'r_secret', decision: { kind: 'deny', message: 'request already cancelled or secret answer unavailable after restart' } },
    ]);
    await lane2.close();
  });

  it('hydrates adoptable pendingRequests with deferred timer, confirms without duplicate request.opened, and withdraws unconfirmed after grace #RS-7 #RQ-2', async () => {
    const log = new SqliteSessionLog();
    const hub = new Hub(log);
    const humanPolicy = policy({
      resolve: async () => ({ kind: 'human', principals: ['fake:alice'], routes: [] }),
    });
    const h1 = new ManualHarness();
    const lane1 = new Lane({ sessionKey: 's1', harness: h1, hub, policy: humanPolicy, requestTimeoutMs: 60_000 });
    await lane1.command({ type: 'input', sessionKey: 's1', input: input('go', { id: 'i1' }), mode: 'queue' });
    await until(() => h1.session?.starts.length === 1);
    const turnId = h1.session!.starts[0]!.turnId;
    h1.session!.push(req('r_live'), { turnId });
    h1.session!.push(req('r_gone'), { turnId });
    await until(() => bodies(log.read('s1', 0), 'request.opened').length === 2);
    lane1.detach('crash');
    await h1.session!.close();

    // Reopen on an adopting harness with short confirmGraceMs (80ms):
    // r_live is re-offered & confirmed (no duplicate request.opened, remains answerable),
    // while r_gone is never confirmed and withdraws with host_restarted (never Denied/timeout!).
    const h2 = new ManualHarness();
    (h2 as unknown as { adopts: boolean }).adopts = true;
    const origOpen = h2.open.bind(h2);
    h2.open = async (args) => {
      const s = await origOpen(args);
      s.push({ t: 'turn.adopted', turnId, inputIds: ['i1'] }, { turnId });
      s.push(req('r_live'), { turnId });
      return s;
    };
    const lane2 = new Lane({ sessionKey: 's1', harness: h2, hub, policy: humanPolicy, requestTimeoutMs: 5_000, requestConfirmGraceMs: 80 });
    expect(lane2.hydratePendingRequests().sort()).toEqual(['r_gone', 'r_live']);
    expect(lane2.hasPendingRequest('r_live')).toBe(true);
    expect(lane2.hasPendingRequest('r_gone')).toBe(true);

    await lane2.open(undefined, { settleNow: true, confirmGraceMs: 80 });
    // Still only 2 request.opened events (no duplicate for r_live).
    expect(bodies(log.read('s1', 0), 'request.opened')).toHaveLength(2);

    // Wait for confirmGraceMs to withdraw r_gone.
    await until(() => bodies(log.read('s1', 0), 'request.resolved').some((b) => b.requestId === 'r_gone'));
    expect(bodies(log.read('s1', 0), 'request.resolved')).toEqual([
      { t: 'request.resolved', requestId: 'r_gone', decision: null, by: 'runtime_cancelled', reason: 'host_restarted' },
    ]);
    expect(lane2.hasPendingRequest('r_gone')).toBe(false);
    expect(lane2.hasPendingRequest('r_live')).toBe(true);

    // Answer r_live once; second resolve returns already_resolved.
    expect(await lane2.command({ type: 'resolve', sessionKey: 's1', requestId: 'r_live', decision: { kind: 'allow_once' }, origin: origin('fake:alice') })).toEqual({ ok: true });
    expect(await lane2.command({ type: 'resolve', sessionKey: 's1', requestId: 'r_live', decision: { kind: 'deny' }, origin: origin('fake:alice') })).toEqual({ ok: false, reason: 'already_resolved' });
    expect(h2.session!.responses).toEqual([{ requestId: 'r_live', decision: { kind: 'allow_once' } }]);
    await lane2.close();
  });

  it('settleDangling withdraws open requests with host_restarted BEFORE turn.completed, withdrawLeftoverRequests cleans idle requests, and non-detach close withdraws idle requests with reason #RS-7 #RQ-2', async () => {
    const log = new SqliteSessionLog();
    const hub = new Hub(log);
    const humanPolicy = policy({ resolve: async () => ({ kind: 'human', principals: ['fake:alice'], routes: [] }) });

    // 1. Non-adopting dangling turn with open request (even with tiny requestTimeoutMs):
    //    settleLeftover() emits explicit request.resolved (host_restarted) BEFORE turn.completed, never timeout.
    const h1 = new ManualHarness();
    const lane1 = new Lane({ sessionKey: 's1', harness: h1, hub, policy: humanPolicy, requestTimeoutMs: 10 });
    await lane1.command({ type: 'input', sessionKey: 's1', input: input('go', { id: 'i1' }), mode: 'queue' });
    await until(() => h1.session?.starts.length === 1);
    const turnId = h1.session!.starts[0]!.turnId;
    h1.session!.push(req('r_dang'), { turnId });
    await until(() => bodies(log.read('s1', 0), 'request.opened').length === 1);
    lane1.detach('crash');
    await h1.session!.close();
    // Wait past requestTimeoutMs before restart.
    await new Promise((r) => setTimeout(r, 30));

    const lane2 = new Lane({ sessionKey: 's1', harness: new ManualHarness(), hub, policy: humanPolicy, requestTimeoutMs: 10 });
    await lane2.settleLeftover();
    const evs1 = log.read('s1', 0);
    const idxRes = evs1.findIndex((e) => e.body.t === 'request.resolved' && e.body.requestId === 'r_dang');
    const idxDone = evs1.findIndex((e) => e.body.t === 'turn.completed' && e.body.turnId === turnId);
    expect(idxRes).toBeGreaterThan(-1);
    expect(idxDone).toBeGreaterThan(idxRes);
    expect(evs1[idxRes]!.body).toEqual({ t: 'request.resolved', requestId: 'r_dang', decision: null, by: 'runtime_cancelled', reason: 'host_restarted' });
    expect(hub.snapshot('s1').pendingRequests).toEqual([]);

    // 2. Idle leftover request on non-adopting harness -> withdrawLeftoverRequests('host_restarted').
    const hIdle = new ManualHarness();
    const laneIdle1 = new Lane({ sessionKey: 's_idle', harness: hIdle, hub, policy: humanPolicy });
    await laneIdle1.open();
    hIdle.session!.push(req('r_idle', { kind: 'elicitation' }));
    await until(() => bodies(log.read('s_idle', 0), 'request.opened').length === 1);
    laneIdle1.detach('crash');
    await hIdle.session!.close();

    const laneIdle2 = new Lane({ sessionKey: 's_idle', harness: new ManualHarness(), hub, policy: humanPolicy });
    expect(await laneIdle2.withdrawLeftoverRequests('host_restarted')).toEqual(['r_idle']);
    expect(bodies(log.read('s_idle', 0), 'request.resolved')).toEqual([
      { t: 'request.resolved', requestId: 'r_idle', decision: null, by: 'runtime_cancelled', reason: 'host_restarted' },
    ]);

    // 3. Clean non-detach Lane.close(): gateway stop -> host_restarted; permanent close -> lane_closed.
    const hStop = new ManualHarness();
    const laneStop = new Lane({ sessionKey: 's_stop', harness: hStop, hub, policy: humanPolicy });
    await laneStop.open();
    hStop.session!.push(req('r_stop', { kind: 'elicitation' }));
    await until(() => bodies(log.read('s_stop', 0), 'request.opened').length === 1);
    await laneStop.close('gateway stopping', { preserveQueue: true, withdrawReason: 'host_restarted' });
    expect(bodies(log.read('s_stop', 0), 'request.resolved')).toEqual([
      { t: 'request.resolved', requestId: 'r_stop', decision: null, by: 'runtime_cancelled', reason: 'host_restarted' },
    ]);

    const hPerm = new ManualHarness();
    const lanePerm = new Lane({ sessionKey: 's_perm', harness: hPerm, hub, policy: humanPolicy });
    await lanePerm.open();
    hPerm.session!.push(req('r_perm', { kind: 'elicitation' }));
    await until(() => bodies(log.read('s_perm', 0), 'request.opened').length === 1);
    await lanePerm.close('session closed');
    expect(bodies(log.read('s_perm', 0), 'request.resolved')).toEqual([
      { t: 'request.resolved', requestId: 'r_perm', decision: null, by: 'runtime_cancelled', reason: 'lane_closed' },
    ]);
  });

  it('refuses unconfirmed local hydrated requests as request_reattaching during grace while keeping durable bindings answerable #RS-7 #RQ-1', async () => {
    const log = new SqliteSessionLog();
    const hub = new Hub(log);
    const humanPolicy = policy({ resolve: async () => ({ kind: 'human', principals: ['fake:alice'], routes: [] }) });

    // Crash a turn with one dead approval (r_gone) and one live secret question (r_sec).
    const h1 = new ManualHarness();
    const lane1 = new Lane({ sessionKey: 's1', harness: h1, hub, policy: humanPolicy, requestTimeoutMs: 60_000 });
    await lane1.command({ type: 'input', sessionKey: 's1', input: input('go', { id: 'i1' }), mode: 'queue' });
    await until(() => h1.session?.starts.length === 1);
    const turnId = h1.session!.starts[0]!.turnId;
    const secretReq = req('r_sec', {
      kind: 'question',
      title: 'API key?',
      allowedDecisions: ['answer', 'deny'],
      questions: [{ id: 'k', header: 'Key', prompt: 'Enter key', secret: true }],
    });
    h1.session!.push(req('r_gone'), { turnId });
    h1.session!.push(secretReq, { turnId });
    await until(() => bodies(log.read('s1', 0), 'request.opened').length === 2);
    lane1.detach('crash');
    await h1.session!.close();

    // Local adopting harness adopts the turn on open, but does not re-offer r_sec until later (and never re-offers r_gone).
    const h2 = new ManualHarness();
    (h2 as unknown as { adopts: boolean }).adopts = true;
    const origOpen = h2.open.bind(h2);
    h2.open = async (args) => {
      const s = await origOpen(args);
      s.push({ t: 'turn.adopted', turnId, inputIds: ['i1'] }, { turnId });
      return s;
    };
    const lane2 = new Lane({ sessionKey: 's1', harness: h2, hub, policy: humanPolicy, requestTimeoutMs: 60_000, requestConfirmGraceMs: 120 });
    expect(lane2.hydratePendingRequests().sort()).toEqual(['r_gone', 'r_sec']);
    await lane2.open(undefined, { settleNow: true, confirmGraceMs: 120 });

    // During grace while unconfirmed: hasPendingRequest is true (cards stay open), isRequestAnswerable is false.
    expect(lane2.hasPendingRequest('r_gone')).toBe(true);
    expect(lane2.isRequestAnswerable('r_gone')).toBe(false);
    expect(lane2.hasPendingRequest('r_sec')).toBe(true);
    expect(lane2.isRequestAnswerable('r_sec')).toBe(false);

    // Early clicks/answers return retryable request_reattaching and write zero request.resolved rows.
    expect(await lane2.command({ type: 'resolve', sessionKey: 's1', requestId: 'r_gone', decision: { kind: 'allow_once' }, origin: origin('fake:alice') })).toEqual({
      ok: false,
      reason: 'request_reattaching',
    });
    expect(await lane2.command({ type: 'resolve', sessionKey: 's1', requestId: 'r_sec', decision: { kind: 'answer', answers: { k: 'top-secret' } }, origin: origin('fake:alice') })).toEqual({
      ok: false,
      reason: 'request_reattaching',
    });
    expect(bodies(log.read('s1', 0), 'request.resolved')).toEqual([]);
    expect(h2.session!.responses).toEqual([]);

    // Once harness re-offers r_sec, it becomes answerable and forwards the real secret answer cleanly.
    h2.session!.push(secretReq, { turnId });
    await until(() => lane2.isRequestAnswerable('r_sec'));
    expect(await lane2.command({ type: 'resolve', sessionKey: 's1', requestId: 'r_sec', decision: { kind: 'answer', answers: { k: 'top-secret' } }, origin: origin('fake:alice') })).toEqual({ ok: true });
    expect(h2.session!.responses).toEqual([{ requestId: 'r_sec', decision: { kind: 'answer', answers: { k: 'top-secret' } } }]);

    // After grace expires, unconfirmed r_gone withdraws with host_restarted (never answered).
    await until(() => bodies(log.read('s1', 0), 'request.resolved').some((b) => b.requestId === 'r_gone'));
    const resolved = bodies(log.read('s1', 0), 'request.resolved') as BodyOf<'request.resolved'>[];
    expect(resolved.find((b) => b.requestId === 'r_sec')).toMatchObject({ decision: null, by: { kind: 'human', id: 'fake:alice' } });
    expect(resolved.find((b) => b.requestId === 'r_gone')).toEqual({
      t: 'request.resolved',
      requestId: 'r_gone',
      decision: null,
      by: 'runtime_cancelled',
      reason: 'host_restarted',
    });
    await lane2.close();

    // Durable binding (dispatch: 'durable'): hydrated unconfirmed request IS immediately answerable.
    const hd = new ManualHarness();
    (hd as unknown as { adopts: boolean; dispatch: 'durable' }).adopts = true;
    (hd as unknown as { dispatch: 'durable' }).dispatch = 'durable';
    log.append('s_dur', {
      ts: 1,
      level: 'primary',
      audience: 'approval',
      durability: 'durable',
      turnId: 't_dur',
      body: { ...req('r_dur'), resolver: { kind: 'human', principals: ['fake:alice'], routes: [] } },
    });
    const laneDur = new Lane({ sessionKey: 's_dur', harness: hd, hub, policy: humanPolicy });
    expect(laneDur.hydratePendingRequests()).toEqual(['r_dur']);
    expect(laneDur.hasPendingRequest('r_dur')).toBe(true);
    expect(laneDur.isRequestAnswerable('r_dur')).toBe(true);
    expect(await laneDur.command({ type: 'resolve', sessionKey: 's_dur', requestId: 'r_dur', decision: { kind: 'allow_once' }, origin: origin('fake:alice') })).toEqual({ ok: true });
    await laneDur.close();
  });

  it('settles re-offered auto pendingRequests and withdraws unconfirmed auto and resolver-less legacy entries after grace #RS-7', async () => {
    const log = new SqliteSessionLog();
    const hub = new Hub(log);
    const humanPolicy = policy({ resolve: async () => ({ kind: 'human', principals: ['fake:alice'], routes: [] }) });

    // Simulate crash right after logging auto request.opened (before settle) and a legacy resolver-less entry.
    log.append('s_auto', {
      ts: 1,
      level: 'primary',
      audience: 'status',
      durability: 'durable',
      turnId: 't1',
      body: { t: 'turn.started', turnId: 't1', inputIds: ['i1'], replyRoute: null, run: RUN },
    });
    log.append('s_auto', {
      ts: 2,
      level: 'primary',
      audience: 'status',
      durability: 'durable',
      turnId: 't1',
      body: { ...req('r_auto_live'), resolver: { kind: 'auto', decision: { kind: 'allow_once' } } },
    });
    log.append('s_auto', {
      ts: 3,
      level: 'primary',
      audience: 'status',
      durability: 'durable',
      turnId: 't1',
      body: { ...req('r_auto_gone'), resolver: { kind: 'auto', decision: { kind: 'allow_once' } } },
    });
    log.append('s_auto', {
      ts: 4,
      level: 'primary',
      audience: 'approval',
      durability: 'durable',
      turnId: 't1',
      body: req('r_legacy'),
    });

    const h = new ManualHarness();
    (h as unknown as { adopts: boolean }).adopts = true;
    const origOpen = h.open.bind(h);
    h.open = async (args) => {
      const s = await origOpen(args);
      s.push({ t: 'turn.adopted', turnId: 't1', inputIds: ['i1'] }, { turnId: 't1' });
      s.push(req('r_auto_live'), { turnId: 't1' });
      return s;
    };
    const lane = new Lane({ sessionKey: 's_auto', harness: h, hub, policy: humanPolicy, requestConfirmGraceMs: 60 });
    await lane.open(undefined, { settleNow: true, confirmGraceMs: 60 });

    // r_auto_live settled on re-offer without duplicating request.opened.
    expect(bodies(log.read('s_auto', 0), 'request.opened')).toHaveLength(3);
    expect(h.session!.responses).toEqual([{ requestId: 'r_auto_live', decision: { kind: 'allow_once' } }]);
    expect(bodies(log.read('s_auto', 0), 'request.resolved')).toContainEqual({
      t: 'request.resolved',
      requestId: 'r_auto_live',
      decision: { kind: 'allow_once' },
      by: { kind: 'auto' },
    });

    // After grace, both r_auto_gone and resolver-less r_legacy withdraw cleanly (zero ghosts).
    await until(() => bodies(log.read('s_auto', 0), 'request.resolved').length === 3);
    const resolved = bodies(log.read('s_auto', 0), 'request.resolved') as BodyOf<'request.resolved'>[];
    expect(resolved.find((b) => b.requestId === 'r_auto_gone')).toEqual({
      t: 'request.resolved',
      requestId: 'r_auto_gone',
      decision: null,
      by: 'runtime_cancelled',
      reason: 'host_restarted',
    });
    expect(resolved.find((b) => b.requestId === 'r_legacy')).toEqual({
      t: 'request.resolved',
      requestId: 'r_legacy',
      decision: null,
      by: 'runtime_cancelled',
      reason: 'host_restarted',
    });
    expect(hub.snapshot('s_auto').pendingRequests).toEqual([]);
    await lane.close();
  });

  it('populates withdrawReason when a harness emits runtime_cancelled without reason during clean non-detach close #RS-7', async () => {
    const log = new SqliteSessionLog();
    const hub = new Hub(log);
    const humanPolicy = policy({ resolve: async () => ({ kind: 'human', principals: ['fake:alice'], routes: [] }) });

    const runCase = async (sessionKey: string, closeArgs: Parameters<Lane['close']>, expectedReason: string) => {
      const h = new ManualHarness();
      const origOpen = h.open.bind(h);
      h.open = async (args) => {
        const s = await origOpen(args);
        const origClose = s.close.bind(s);
        s.close = async (why) => {
          const turnId = s.starts[0]?.turnId;
          // Harness cancels active-turn request with runtime_cancelled and no reason before closing.
          s.push({ t: 'request.resolved', requestId: `r_${sessionKey}`, decision: null, by: 'runtime_cancelled' }, { turnId });
          await new Promise((r) => setTimeout(r, 10));
          await origClose(why);
        };
        return s;
      };
      const lane = new Lane({ sessionKey, harness: h, hub, policy: humanPolicy });
      await lane.command({ type: 'input', sessionKey, input: input('go', { id: `i_${sessionKey}` }), mode: 'queue' });
      await until(() => h.session?.starts.length === 1);
      h.session!.push(req(`r_${sessionKey}`), { turnId: h.session!.starts[0]!.turnId });
      await until(() => bodies(log.read(sessionKey, 0), 'request.opened').length === 1);
      await lane.close(...closeArgs);
      await until(() => bodies(log.read(sessionKey, 0), 'request.resolved').length === 1);
      expect(bodies(log.read(sessionKey, 0), 'request.resolved')).toEqual([
        { t: 'request.resolved', requestId: `r_${sessionKey}`, decision: null, by: 'runtime_cancelled', reason: expectedReason },
      ]);
    };

    await runCase('stop_gw', ['gateway stopping', { preserveQueue: true, withdrawReason: 'host_restarted' }], 'host_restarted');
    await runCase('stop_perm', ['session closed'], 'lane_closed');
  });

  it('reused requestId in a later turn (without restart, after host restart, and after harness process restart) is always opened, asked, and answered only by its own decision #RQ-1 #RQ-2 #RS-7', async () => {
    const humanPolicy = policy({
      resolve: async () => ({ kind: 'human', principals: ['fake:alice'], routes: [] }),
    });

    // (a) Same host, same harness session: turn 1 resolves requestId "1" with allow_once;
    //     turn 2 opens a different request with requestId "1" -> must open, ask, and deliver only deny.
    {
      const log = new SqliteSessionLog();
      const hub = new Hub(log);
      const h = new ManualHarness();
      const lane = new Lane({ sessionKey: 's_same', harness: h, hub, policy: humanPolicy });

      await lane.command({ type: 'input', sessionKey: 's_same', input: input('turn 1', { id: 'i1' }), mode: 'queue' });
      await until(() => h.session?.starts.length === 1);
      const t1 = h.session!.starts[0]!.turnId;
      h.session!.push(req('1', { title: 'Run ls' }), { turnId: t1 });
      await until(() => bodies(log.read('s_same', 0), 'request.opened').length === 1);
      expect(await lane.command({ type: 'resolve', sessionKey: 's_same', requestId: '1', decision: { kind: 'allow_once' }, origin: origin('fake:alice') })).toEqual({ ok: true });
      // A reconnect re-offers the same question after respond succeeded.
      h.session!.push(req('1', { title: 'Run ls' }), { turnId: t1 });
      h.session!.push({ t: 'turn.completed', turnId: t1, status: 'completed' }, { turnId: t1 });
      await until(() => bodies(log.read('s_same', 0), 'turn.completed').length === 1);
      expect(bodies(log.read('s_same', 0), 'request.opened')).toHaveLength(1);
      expect(bodies(log.read('s_same', 0), 'request.resolved')).toHaveLength(1);

      await lane.command({ type: 'input', sessionKey: 's_same', input: input('turn 2', { id: 'i2' }), mode: 'queue' });
      await until(() => h.session!.starts.length === 2);
      const t2 = h.session!.starts[1]!.turnId;
      h.session!.push(req('1', { title: 'Run rm -rf /tmp/x' }), { turnId: t2 });
      await until(() => bodies(log.read('s_same', 0), 'request.opened').length === 2);
      expect(lane.hasPendingRequest('1')).toBe(true);
      expect(await lane.command({ type: 'resolve', sessionKey: 's_same', requestId: '1', expectedTurnId: t1,
        decision: { kind: 'allow_once' }, origin: origin('fake:alice') })).toEqual({ ok: false, reason: 'already_resolved' });
      // Turn 1's allow_once must NOT have been replayed to turn 2.
      expect(h.session!.responses).toEqual([{ requestId: '1', decision: { kind: 'allow_once' } }]);

      expect(await lane.command({ type: 'resolve', sessionKey: 's_same', requestId: '1', decision: { kind: 'deny', message: 'nope' }, origin: origin('fake:alice') })).toEqual({ ok: true });
      expect(h.session!.responses).toEqual([
        { requestId: '1', decision: { kind: 'allow_once' } },
        { requestId: '1', decision: { kind: 'deny', message: 'nope' } },
      ]);
      await lane.close();
    }

    // (b) Host restart in between (new Lane over the same durable SQLite log):
    //     turn 1 resolves requestId "1" with allow_once; host restarts; turn 2 opens "1" -> must open and ask.
    {
      const log = new SqliteSessionLog();
      const hub = new Hub(log);
      const h1 = new ManualHarness();
      (h1 as unknown as { adopts: boolean }).adopts = true;
      const lane1 = new Lane({ sessionKey: 's_host_restart', harness: h1, hub, policy: humanPolicy });

      await lane1.command({ type: 'input', sessionKey: 's_host_restart', input: input('turn 1', { id: 'i1' }), mode: 'queue' });
      await until(() => h1.session?.starts.length === 1);
      const t1 = h1.session!.starts[0]!.turnId;
      h1.session!.push(req('1', { title: 'Run ls' }), { turnId: t1 });
      await until(() => bodies(log.read('s_host_restart', 0), 'request.opened').length === 1);
      expect(await lane1.command({ type: 'resolve', sessionKey: 's_host_restart', requestId: '1', decision: { kind: 'allow_once' }, origin: origin('fake:alice') })).toEqual({ ok: true });
      h1.session!.push({ t: 'turn.completed', turnId: t1, status: 'completed' }, { turnId: t1 });
      await until(() => bodies(log.read('s_host_restart', 0), 'turn.completed').length === 1);
      lane1.detach('restart');
      await h1.session!.close();

      const h2 = new ManualHarness();
      (h2 as unknown as { adopts: boolean }).adopts = true;
      const lane2 = new Lane({ sessionKey: 's_host_restart', harness: h2, hub, policy: humanPolicy });
      await lane2.command({ type: 'input', sessionKey: 's_host_restart', input: input('turn 2', { id: 'i2' }), mode: 'queue' });
      await until(() => h2.session?.starts.length === 1);
      const t2 = h2.session!.starts[0]!.turnId;
      h2.session!.push(req('1', { title: 'Run deploy' }), { turnId: t2 });
      await until(() => bodies(log.read('s_host_restart', 0), 'request.opened').length === 2);
      expect(lane2.hasPendingRequest('1')).toBe(true);
      expect(h2.session!.responses).toEqual([]);

      expect(await lane2.command({ type: 'resolve', sessionKey: 's_host_restart', requestId: '1', decision: { kind: 'deny', message: 'stop' }, origin: origin('fake:alice') })).toEqual({ ok: true });
      expect(h2.session!.responses).toEqual([{ requestId: '1', decision: { kind: 'deny', message: 'stop' } }]);
      await lane2.close();
    }

    // (c) Harness process restart in between (mid-turn crash / non-adopted restart):
    //     turn 1 resolves "1" before crash; harness process restarts (does NOT adopt turn 1);
    //     turn 2 opens "1" -> must open, ask, and deliver only turn 2's decision.
    {
      const log = new SqliteSessionLog();
      const hub = new Hub(log);
      const h1 = new ManualHarness();
      (h1 as unknown as { adopts: boolean }).adopts = true;
      const lane1 = new Lane({ sessionKey: 's_proc_restart', harness: h1, hub, policy: humanPolicy });

      await lane1.command({ type: 'input', sessionKey: 's_proc_restart', input: input('turn 1', { id: 'i1' }), mode: 'queue' });
      await until(() => h1.session?.starts.length === 1);
      const t1 = h1.session!.starts[0]!.turnId;
      h1.session!.push(req('1', { title: 'Run ls' }), { turnId: t1 });
      await until(() => bodies(log.read('s_proc_restart', 0), 'request.opened').length === 1);
      expect(await lane1.command({ type: 'resolve', sessionKey: 's_proc_restart', requestId: '1', decision: { kind: 'allow_once' }, origin: origin('fake:alice') })).toEqual({ ok: true });
      // Crash BEFORE turn 1 completes, AND the harness process itself dies/restarts (does not adopt t1).
      lane1.detach('crash');
      await h1.session!.close();

      const h2 = new ManualHarness();
      (h2 as unknown as { adopts: boolean }).adopts = true;
      const lane2 = new Lane({ sessionKey: 's_proc_restart', harness: h2, hub, policy: humanPolicy });
      await lane2.open(undefined, { settleNow: true });
      await lane2.command({ type: 'input', sessionKey: 's_proc_restart', input: input('turn 2', { id: 'i2' }), mode: 'queue' });
      await until(() => h2.session?.starts.length === 1);
      const t2 = h2.session!.starts[0]!.turnId;
      h2.session!.push(req('1', { title: 'Run dangerous' }), { turnId: t2 });
      await until(() => bodies(log.read('s_proc_restart', 0), 'request.opened').length === 2);
      expect(lane2.hasPendingRequest('1')).toBe(true);
      expect(h2.session!.responses).toEqual([]);

      expect(await lane2.command({ type: 'resolve', sessionKey: 's_proc_restart', requestId: '1', decision: { kind: 'deny', message: 'blocked' }, origin: origin('fake:alice') })).toEqual({ ok: true });
      expect(h2.session!.responses).toEqual([{ requestId: '1', decision: { kind: 'deny', message: 'blocked' } }]);
      await lane2.close();
    }

    // (d) Same-process harness crash & reopen (onHarnessClosed -> new harness process gen 2):
    //     turn 1 resolves "1", harness dies mid-turn, new harness process opens for turn 2 and reuses "1".
    {
      const log = new SqliteSessionLog();
      const hub = new Hub(log);
      const h = new ManualHarness();
      (h as unknown as { adopts: boolean }).adopts = true;
      const lane = new Lane({ sessionKey: 's_inproc_proc_restart', harness: h, hub, policy: humanPolicy });

      await lane.command({ type: 'input', sessionKey: 's_inproc_proc_restart', input: input('turn 1', { id: 'i1' }), mode: 'queue' });
      await until(() => h.session?.starts.length === 1);
      const s1 = h.session!;
      const t1 = s1.starts[0]!.turnId;
      s1.push(req('1', { title: 'Run ls' }), { turnId: t1 });
      await until(() => bodies(log.read('s_inproc_proc_restart', 0), 'request.opened').length === 1);
      expect(await lane.command({ type: 'resolve', sessionKey: 's_inproc_proc_restart', requestId: '1', decision: { kind: 'allow_once' }, origin: origin('fake:alice') })).toEqual({ ok: true });
      // Harness process dies abruptly mid-turn.
      await s1.close();
      await until(() => bodies(log.read('s_inproc_proc_restart', 0), 'turn.completed').length === 1);

      await lane.command({ type: 'input', sessionKey: 's_inproc_proc_restart', input: input('turn 2', { id: 'i2' }), mode: 'queue' });
      await until(() => h.session !== undefined && h.session !== s1 && h.session.starts.length === 1);
      const s2 = h.session!;
      const t2 = s2.starts[0]!.turnId;
      s2.push(req('1', { title: 'Run drop db' }), { turnId: t2 });
      await until(() => bodies(log.read('s_inproc_proc_restart', 0), 'request.opened').length === 2);
      expect(lane.hasPendingRequest('1')).toBe(true);
      expect(s2.responses).toEqual([]);

      expect(await lane.command({ type: 'resolve', sessionKey: 's_inproc_proc_restart', requestId: '1', decision: { kind: 'deny' }, origin: origin('fake:alice') })).toEqual({ ok: true });
      expect(s2.responses).toEqual([{ requestId: '1', decision: { kind: 'deny' } }]);
      await lane.close();
    }

    // (e) Hydrated file_change request with itemId confirms cleanly across restart even if
    //     in-memory file-path inputPreview is omitted on re-offer (no false withdrawal/duplicate).
    {
      const log = new SqliteSessionLog();
      const hub = new Hub(log);
      const h1 = new ManualHarness();
      (h1 as unknown as { adopts: boolean }).adopts = true;
      const lane1 = new Lane({ sessionKey: 's_fc', harness: h1, hub, policy: humanPolicy });
      await lane1.command({ type: 'input', sessionKey: 's_fc', input: input('edit', { id: 'i1' }), mode: 'queue' });
      await until(() => h1.session?.starts.length === 1);
      const t1 = h1.session!.starts[0]!.turnId;
      h1.session!.push(req('fc1', { kind: 'file_change', title: 'Apply file changes', inputPreview: 'src/a.ts, src/b.ts' }), { turnId: t1, itemId: 'item_fc1' });
      await until(() => bodies(log.read('s_fc', 0), 'request.opened').length === 1);
      expect(hub.snapshot('s_fc').pendingMeta?.fc1?.itemId).toBe('item_fc1');
      lane1.detach('crash');
      await h1.session!.close();

      const h2 = new ManualHarness();
      (h2 as unknown as { adopts: boolean }).adopts = true;
      const origOpen = h2.open.bind(h2);
      h2.open = async (args) => {
        const s = await origOpen(args);
        s.push({ t: 'turn.adopted', turnId: t1, inputIds: ['i1'] }, { turnId: t1 });
        // Re-offer after restart without cached file-path inputPreview, carrying the same itemId.
        s.push(req('fc1', { kind: 'file_change', title: 'Apply file changes', inputPreview: undefined }), { turnId: t1, itemId: 'item_fc1' });
        return s;
      };
      const lane2 = new Lane({ sessionKey: 's_fc', harness: h2, hub, policy: humanPolicy });
      await lane2.open(undefined, { settleNow: true, confirmGraceMs: 50 });
      expect(bodies(log.read('s_fc', 0), 'request.opened')).toHaveLength(1);
      expect(bodies(log.read('s_fc', 0), 'request.resolved')).toHaveLength(0);
      expect(lane2.isRequestAnswerable('fc1')).toBe(true);
      expect(await lane2.command({ type: 'resolve', sessionKey: 's_fc', requestId: 'fc1', decision: { kind: 'allow_once' }, origin: origin('fake:alice') })).toEqual({ ok: true });
      expect(h2.session!.responses).toEqual([{ requestId: 'fc1', decision: { kind: 'allow_once' } }]);
      await lane2.close();
    }
  });
});

describe('Lane: waiting lifecycle, reminders, parking, risk floor, and declared defaults (Part A)', () => {
  it('milestone progression open -> rem 1 -> rem 2 -> expired_parked without denial, late refusal, and reused requestId Turn 2 non-collision #RQ-1 #RQ-2 #RQ-7', async () => {
    const h = new ManualHarness();
    const milestones: Array<{ stage: number; totalStages: number; nextAction?: string; nextReminderIndex?: number }> = [];
    const waitUpdates: Array<{ requestId: string; state: string; reminderStage: number; nextAction?: string; parkedResumeHint?: string; settledReason?: string }> = [];
    const humanPolicy = policy({
      resolve: async () => ({ kind: 'human', principals: ['fake:alice'], routes: [] }),
    });
    const log = new SqliteSessionLog();
    const hub = new Hub(log);
    const lane = new Lane({
      sessionKey: 's_wait_prog',
      harness: h,
      hub,
      policy: humanPolicy,
      requestWaitPolicy: () => ({ remindAfterMs: [35, 80], expireAfterMs: 145 }),
      onRequestMilestone: (ev) => {
        milestones.push({
          stage: ev.stage,
          totalStages: ev.totalStages,
          nextAction: ev.nextAction,
          nextReminderIndex: ev.nextReminderIndex,
        });
      },
      onRequestWaitState: (u) => {
        waitUpdates.push({
          requestId: u.requestId,
          state: u.state,
          reminderStage: u.reminderStage,
          nextAction: u.nextAction,
          parkedResumeHint: u.parkedResumeHint,
          settledReason: u.settledReason,
        });
      },
    });

    await lane.command({ type: 'input', sessionKey: 's_wait_prog', input: input('turn 1', { id: 'i1' }), mode: 'queue' });
    await until(() => h.session?.starts.length === 1);
    const t1 = h.session!.starts[0]!.turnId;
    const origInterrupt = h.session!.interrupt.bind(h.session!);
    h.session!.interrupt = async (turnId) => {
      await origInterrupt(turnId);
      h.session!.push({ t: 'turn.completed', turnId, status: 'interrupted' }, { turnId });
    };
    h.session!.push(req('1', { title: 'Run deploy script', risk: { writes: true, elevated: true } }), { turnId: t1 });

    await until(() => bodies(log.read('s_wait_prog', 0), 'turn.completed').length === 1, 5000);

    // Zero denials sent to harness; interrupt was called to park the turn cleanly.
    expect(h.session!.responses).toEqual([]);
    expect(h.session!.interrupts).toEqual([t1]);

    // Exactly 2 reminders, once each, advancing nextAction accurately.
    expect(milestones).toEqual([
      { stage: 1, totalStages: 2, nextAction: 'remind', nextReminderIndex: 2 },
      { stage: 2, totalStages: 2, nextAction: 'expire_park', nextReminderIndex: undefined },
    ]);

    // Wait state progressed open -> reminded(1) -> reminded(2) -> expired_parked.
    const states = waitUpdates.filter((u) => u.requestId === '1');
    expect(states.map((s) => `${s.state}:${s.reminderStage}`)).toEqual([
      'open:0',
      'reminded:1',
      'reminded:2',
      'expired_parked:2',
    ]);
    const parked = states.at(-1)!;
    expect(parked.parkedResumeHint).toBeTruthy();
    expect(parked.settledReason).toBe('expired_parked');

    // Session log carries request.resolved(expired_parked), notice(request_expired_parked), and turn.completed.error.code.
    const evs = log.read('s_wait_prog', 0);
    expect(bodies(evs, 'request.resolved')[0]).toMatchObject({
      requestId: '1',
      decision: null,
      by: 'timeout',
      reason: 'expired_parked',
    });
    expect(bodies(evs, 'notice').some((n) => (n as BodyOf<'notice'>).code === 'request_expired_parked')).toBe(true);
    expect(bodies(evs, 'turn.completed')[0]).toMatchObject({
      turnId: t1,
      status: 'interrupted',
      error: { code: 'request_expired_parked', retryable: false, message: parked.parkedResumeHint },
    });

    // Gate 1: late resolveCommand returns request_expired with resumeHint.
    const late = await lane.command({
      type: 'resolve',
      sessionKey: 's_wait_prog',
      requestId: '1',
      decision: { kind: 'allow_once' },
      origin: origin('fake:alice'),
    });
    expect(late).toEqual({ ok: false, reason: 'request_expired', message: parked.parkedResumeHint });

    // RQ-1 non-collision: Turn 2 reuses requestId "1", answers it, and a duplicate click returns already_resolved (never Turn 1's request_expired).
    await lane.command({ type: 'input', sessionKey: 's_wait_prog', input: input('turn 2', { id: 'i2' }), mode: 'queue' });
    await until(() => h.session!.starts.length === 2);
    const t2 = h.session!.starts[1]!.turnId;
    h.session!.push(req('1', { title: 'Run tests' }), { turnId: t2 });
    await until(() => bodies(log.read('s_wait_prog', 0), 'request.opened').length === 2);
    expect(
      await lane.command({
        type: 'resolve',
        sessionKey: 's_wait_prog',
        requestId: '1',
        decision: { kind: 'allow_once' },
        origin: origin('fake:alice'),
      }),
    ).toEqual({ ok: true });
    const dup = await lane.command({
      type: 'resolve',
      sessionKey: 's_wait_prog',
      requestId: '1',
      decision: { kind: 'allow_once' },
      origin: origin('fake:alice'),
    });
    expect(dup).toEqual({ ok: false, reason: 'already_resolved' });
    h.session!.complete(t2, ['i2']);
    await lane.close();
  });

  it('RQ-6: timeout and declared defaults can never allow a high-risk or secret request; a pane card expires and parks as any request, and only what nobody here can answer has no deadline (decision 68) #RQ-6 #RQ-7 #OV-3 #OV-5', async () => {
    const humanPolicy = policy({
      resolve: async () => ({ kind: 'human', principals: ['fake:alice'], routes: [] }),
    });

    // (a) Secret question with declared defaultAnswer is classified high-risk -> default is ignored, parks at expiry without answering.
    {
      const h = new ManualHarness();
      const log = new SqliteSessionLog();
      const hub = new Hub(log);
      const lane = new Lane({
        sessionKey: 's_rq6_secret',
        harness: h,
        hub,
        policy: humanPolicy,
        requestWaitPolicy: () => ({ remindAfterMs: [], expireAfterMs: 90, questionDefaultAfterMs: 30 }),
      });
      await lane.command({ type: 'input', sessionKey: 's_rq6_secret', input: input('go', { id: 'i1' }), mode: 'queue' });
      await until(() => h.session?.starts.length === 1);
      const t1 = h.session!.starts[0]!.turnId;
      const origInterrupt = h.session!.interrupt.bind(h.session!);
      h.session!.interrupt = async (turnId) => {
        await origInterrupt(turnId);
        h.session!.push({ t: 'turn.completed', turnId, status: 'interrupted' }, { turnId });
      };
      h.session!.push(
        req('q_sec', {
          kind: 'question',
          title: 'API key?',
          risk: {},
          defaultDeny: false,
          allowedDecisions: ['answer', 'deny'],
          questions: [{ id: '0', text: 'Token', secret: true, defaultAnswer: 'leaked-default' }],
        }),
        { turnId: t1 },
      );
      await until(() => bodies(log.read('s_rq6_secret', 0), 'turn.completed').length === 1, 5000);
      expect(h.session!.responses).toEqual([]);
      expect(bodies(log.read('s_rq6_secret', 0), 'request.resolved')[0]).toMatchObject({
        requestId: 'q_sec',
        decision: null,
        by: 'timeout',
        reason: 'expired_parked',
      });
      await lane.close();
    }

    // (b) A pane card (`observe.answers = 'screen'`) waits as any request does (decision 68): its reminder carries
    // `screen: true` and the deadline, and at the deadline it expires and its turn is parked through the pane's
    // interrupt (keys), never answered with a fake denial.
    {
      const h = new ManualHarness();
      const log = new SqliteSessionLog();
      const hub = new Hub(log);
      const reminders: Array<{ stage: number; screen?: boolean; expiresAt?: number }> = [];
      const lane = new Lane({
        sessionKey: 's_screen',
        harness: h,
        hub,
        policy: humanPolicy,
        observable: true,
        requestWaitPolicy: () => ({ remindAfterMs: [30], expireAfterMs: 70 }),
        onRequestMilestone: (ev) => void reminders.push({ stage: ev.stage, screen: ev.screen, expiresAt: ev.expiresAt }),
      });

      await lane.command({ type: 'input', sessionKey: 's_screen', input: input('attach', { id: 'i1' }), mode: 'queue' });
      await until(() => h.session?.starts.length === 1);
      const t1 = h.session!.starts[0]!.turnId;
      const origInterrupt = h.session!.interrupt.bind(h.session!);
      h.session!.interrupt = async (turnId) => {
        await origInterrupt(turnId);
        h.session!.push({ t: 'turn.completed', turnId, status: 'interrupted' }, { turnId });
      };
      h.session!.push({
        t: 'session.bound',
        nativeId: 'term-1',
        observe: { input: 'pane', answers: 'screen', interrupt: 'keys', fidelity: 'transcript', note: 'or answer it in its terminal' },
      });
      h.session!.push(req('scr1', { title: 'Confirm in terminal', risk: { writes: true } }), { turnId: t1 });

      await until(() => bodies(log.read('s_screen', 0), 'request.resolved').length === 1, 2000);
      expect(reminders).toHaveLength(1);
      expect(reminders[0]).toMatchObject({ stage: 1, screen: true });
      expect(reminders[0]!.expiresAt).toBeGreaterThan(0);
      expect(bodies(log.read('s_screen', 0), 'request.resolved')[0]).toMatchObject({
        requestId: 'scr1',
        decision: null,
        by: 'timeout',
        reason: 'expired_parked',
      });
      expect(h.session!.interrupts).toEqual([t1]);
      expect(h.session!.responses).toEqual([]);
      expect(lane.hasPendingRequest('scr1')).toBe(false);
      await lane.close();
    }

    // (c) What nobody here can answer (decision 68's one physical limit): a pane card without choices, and any
    // request of a terminal that takes no answers from here (`answers: 'none'`), never expire, take no default
    // and are not interrupted; the reminder still fires.
    for (const [answers, allowedDecisions] of [
      ['screen', []],
      ['none', ['allow_once', 'deny']],
    ] as const) {
      const h = new ManualHarness();
      const log = new SqliteSessionLog();
      const hub = new Hub(log);
      const sk = `s_term_only_${answers}`;
      const reminders: Array<{ stage: number; expiresAt?: number }> = [];
      const lane = new Lane({
        sessionKey: sk,
        harness: h,
        hub,
        policy: humanPolicy,
        observable: true,
        requestWaitPolicy: () => ({ remindAfterMs: [30], expireAfterMs: 70 }),
        onRequestMilestone: (ev) => void reminders.push({ stage: ev.stage, expiresAt: ev.expiresAt }),
      });
      await lane.command({ type: 'input', sessionKey: sk, input: input('attach', { id: 'i1' }), mode: 'queue' });
      await until(() => h.session?.starts.length === 1);
      h.session!.push({ t: 'session.bound', nativeId: 'term-2', observe: { input: 'pane', answers, interrupt: 'keys', fidelity: 'transcript' } });
      h.session!.push(req('only1', { title: 'Waiting in its terminal', risk: {}, allowedDecisions: [...allowedDecisions] }), {
        turnId: h.session!.starts[0]!.turnId,
      });
      await until(() => lane.hasPendingRequest('only1'), 2000);
      await new Promise((r) => setTimeout(r, 120));
      expect(reminders.every((r) => r.expiresAt === undefined)).toBe(true);
      expect(h.session!.interrupts).toEqual([]);
      expect(bodies(log.read(sk, 0), 'request.resolved')).toEqual([]);
      expect(lane.hasPendingRequest('only1')).toBe(true);
      await lane.close();
    }
  });

  it('a pane card is answered as any request is: an automatic answer of the policy, a declared default and the host are pressed as keys; cancelled is not (decision 68) #OV-5 #RQ-7', async () => {
    const PANE = { input: 'pane', answers: 'screen', interrupt: 'keys', fidelity: 'transcript' } as const;
    const open = async (sk: string, resolve: () => Promise<Resolver>, body: BodyOf<'request.opened'>, opts?: { defaultAfterMs?: number }) => {
      const h = new ManualHarness();
      const log = new SqliteSessionLog();
      const hub = new Hub(log);
      const lane = new Lane({
        sessionKey: sk,
        harness: h,
        hub,
        policy: policy({ resolve }),
        observable: true,
        ...(opts?.defaultAfterMs !== undefined
          ? { requestWaitPolicy: () => ({ remindAfterMs: [], expireAfterMs: 60_000, questionDefaultAfterMs: opts.defaultAfterMs! }) }
          : {}),
      });
      await lane.command({ type: 'input', sessionKey: sk, input: input('go', { id: 'i1' }), mode: 'queue' });
      await until(() => h.session?.starts.length === 1);
      h.session!.push({ t: 'session.bound', nativeId: `nat-${sk}`, observe: PANE });
      h.session!.push(body, { turnId: h.session!.starts[0]!.turnId });
      return { h, log, lane };
    };

    // The policy's automatic answer is taken, not replaced by a wait for a person, and pressed in the pane.
    {
      const { h, log, lane } = await open('s_pane_auto', async () => ({ kind: 'auto', decision: { kind: 'allow_once' } }), req('pa1', { risk: { writes: true } }));
      await until(() => h.session!.responses.length === 1, 2000);
      expect(h.session!.responses).toEqual([{ requestId: 'pa1', decision: { kind: 'allow_once' } }]);
      expect(bodies(log.read('s_pane_auto', 0), 'request.resolved')[0]).toMatchObject({ requestId: 'pa1', by: { kind: 'auto' } });
      await lane.close();
    }

    // A question's declared default is assumed at its time and pressed.
    {
      const q = req('pq1', {
        kind: 'question',
        title: 'Pick env',
        risk: {},
        defaultDeny: false,
        allowedDecisions: ['answer', 'deny'],
        questions: [{ id: '0', text: 'Env?', options: [{ label: 'dev' }, { label: 'prod' }], defaultAnswer: 'dev' }],
      });
      const { h, log, lane } = await open('s_pane_default', async () => ({ kind: 'human', principals: ['fake:alice'], routes: [] }), q, { defaultAfterMs: 40 });
      await until(() => h.session!.responses.length === 1, 3000);
      expect(h.session!.responses).toEqual([{ requestId: 'pq1', decision: { kind: 'answer', answers: { '0': 'dev' } } }]);
      expect(bodies(log.read('s_pane_default', 0), 'request.resolved')[0]).toMatchObject({ requestId: 'pq1', by: { kind: 'default' } });
      await lane.close();
    }

    // The host answers a `host` resolver's card itself (no `onBehalfOf` needed), and it is pressed.
    {
      const { h, log, lane } = await open('s_pane_host', async () => ({ kind: 'host' }), req('ph1', { risk: { writes: true } }));
      await until(() => lane.hasPendingRequest('ph1'), 2000);
      expect(await lane.command({ type: 'resolve', sessionKey: 's_pane_host', requestId: 'ph1', decision: { kind: 'deny' }, origin: origin('host', [], 'system') })).toEqual({ ok: true });
      await until(() => h.session!.responses.length === 1, 2000);
      expect(h.session!.responses).toEqual([{ requestId: 'ph1', decision: { kind: 'deny' } }]);
      expect(bodies(log.read('s_pane_host', 0), 'request.resolved')[0]).toMatchObject({ requestId: 'ph1', by: { kind: 'host' } });
      await lane.close();
    }

    // A cancelled card presses nothing in the pane.
    {
      const { h, log, lane } = await open('s_pane_cancel', async () => ({ kind: 'human', principals: ['fake:alice'], routes: [] }), req('pc1', { risk: { writes: true } }));
      await until(() => lane.hasPendingRequest('pc1'), 2000);
      lane.cancelRequest('pc1', 'held');
      await until(() => bodies(log.read('s_pane_cancel', 0), 'request.resolved').length === 1, 2000);
      expect(bodies(log.read('s_pane_cancel', 0), 'request.resolved')[0]).toMatchObject({ requestId: 'pc1', by: 'runtime_cancelled' });
      expect(h.session!.responses).toEqual([]);
      await lane.close();
    }
  });

  it('overdue catch-up precedence on restart confirmation: past expiry -> 0 reminders + park; past defaultAt -> 0 reminders + assume default; past both reminders -> single Rem 2 #RQ-7 #RS-7', async () => {
    const humanPolicy = policy({
      resolve: async () => ({ kind: 'human', principals: ['fake:alice'], routes: [] }),
    });
    const now = Date.now();

    // Case 1: Past expireAfterMs -> 0 reminders, expires & parks immediately upon confirmation.
    {
      const log = new SqliteSessionLog();
      const hub = new Hub(log);
      const openedAt = now - 5000;
      log.append('s_ov_exp', {
        ts: openedAt,
        level: 'primary',
        audience: 'status',
        durability: 'durable',
        turnId: 't1',
        body: { t: 'turn.started', turnId: 't1', inputIds: ['i1'], replyRoute: null, run: RUN },
      });
      log.append('s_ov_exp', {
        ts: openedAt,
        level: 'primary',
        audience: 'approval',
        durability: 'durable',
        turnId: 't1',
        body: { ...req('r1'), resolver: { kind: 'human', principals: ['fake:alice'], routes: [] } },
      });
      const h = new ManualHarness();
      (h as unknown as { adopts: boolean }).adopts = true;
      const origOpen = h.open.bind(h);
      h.open = async (args) => {
        const s = await origOpen(args);
        const origInt = s.interrupt.bind(s);
        s.interrupt = async (turnId) => {
          await origInt(turnId);
          s.push({ t: 'turn.completed', turnId, status: 'interrupted' }, { turnId });
        };
        s.push({ t: 'turn.adopted', turnId: 't1', inputIds: ['i1'] }, { turnId: 't1' });
        s.push(req('r1'), { turnId: 't1' });
        return s;
      };
      const reminders: number[] = [];
      const lane = new Lane({
        sessionKey: 's_ov_exp',
        harness: h,
        hub,
        policy: humanPolicy,
        requestWaitPolicy: () => ({ remindAfterMs: [1000, 2000], expireAfterMs: 3000 }),
        initialWaitState: () => ({ state: 'open', openedAt, waitingSince: openedAt, reminderStage: 0, expiresAt: openedAt + 3000 }),
        onRequestMilestone: (ev) => void reminders.push(ev.stage),
      });
      await lane.open(undefined, { settleNow: true, confirmGraceMs: 100 });
      await until(() => bodies(log.read('s_ov_exp', 0), 'turn.completed').length === 1, 2000);
      expect(reminders).toEqual([]);
      expect(h.session!.responses).toEqual([]);
      expect(bodies(log.read('s_ov_exp', 0), 'request.resolved')[0]).toMatchObject({
        requestId: 'r1',
        decision: null,
        by: 'timeout',
        reason: 'expired_parked',
      });
      await lane.close();
    }

    // Case 2: Past defaultAt (before expireAfterMs) -> 0 reminders, assumes default immediately upon confirmation.
    {
      const log = new SqliteSessionLog();
      const hub = new Hub(log);
      const openedAt = now - 2000;
      const qBody = req('q1', {
        kind: 'question',
        title: 'Pick env',
        risk: {},
        defaultDeny: false,
        allowedDecisions: ['answer', 'deny'],
        questions: [{ id: '0', text: 'Env?', options: [{ label: 'dev' }, { label: 'prod' }], defaultAnswer: 'dev' }],
      });
      log.append('s_ov_def', {
        ts: openedAt,
        level: 'primary',
        audience: 'status',
        durability: 'durable',
        turnId: 't1',
        body: { t: 'turn.started', turnId: 't1', inputIds: ['i1'], replyRoute: null, run: RUN },
      });
      log.append('s_ov_def', {
        ts: openedAt,
        level: 'primary',
        audience: 'approval',
        durability: 'durable',
        turnId: 't1',
        body: { ...qBody, resolver: { kind: 'human', principals: ['fake:alice'], routes: [] } },
      });
      const h = new ManualHarness();
      (h as unknown as { adopts: boolean }).adopts = true;
      const origOpen = h.open.bind(h);
      h.open = async (args) => {
        const s = await origOpen(args);
        s.push({ t: 'turn.adopted', turnId: 't1', inputIds: ['i1'] }, { turnId: 't1' });
        s.push(qBody, { turnId: 't1' });
        return s;
      };
      const reminders: number[] = [];
      const lane = new Lane({
        sessionKey: 's_ov_def',
        harness: h,
        hub,
        policy: humanPolicy,
        requestWaitPolicy: () => ({ remindAfterMs: [500, 1000], expireAfterMs: 60_000, questionDefaultAfterMs: 1200 }),
        initialWaitState: () => ({
          state: 'open',
          openedAt,
          waitingSince: openedAt,
          reminderStage: 0,
          defaultAt: openedAt + 1200,
          expiresAt: openedAt + 60_000,
        }),
        onRequestMilestone: (ev) => void reminders.push(ev.stage),
      });
      await lane.open(undefined, { settleNow: true, confirmGraceMs: 100 });
      await until(() => bodies(log.read('s_ov_def', 0), 'request.resolved').length === 1, 2000);
      expect(reminders).toEqual([]);
      expect(h.session!.responses).toEqual([{ requestId: 'q1', decision: { kind: 'answer', answers: { '0': 'dev' } } }]);
      expect(bodies(log.read('s_ov_def', 0), 'request.resolved')[0]).toMatchObject({
        requestId: 'q1',
        by: { kind: 'default', where: 'timeout' },
        reason: 'default_assumed',
      });
      await lane.close();
    }

    // Case 3: Past both Reminder 1 and Reminder 2 (before expireAfterMs) -> single Reminder 2 (no Rem 1 burst), then parks.
    {
      const log = new SqliteSessionLog();
      const hub = new Hub(log);
      const openedAt = now - 3000;
      log.append('s_ov_rem', {
        ts: openedAt,
        level: 'primary',
        audience: 'status',
        durability: 'durable',
        turnId: 't1',
        body: { t: 'turn.started', turnId: 't1', inputIds: ['i1'], replyRoute: null, run: RUN },
      });
      log.append('s_ov_rem', {
        ts: openedAt,
        level: 'primary',
        audience: 'approval',
        durability: 'durable',
        turnId: 't1',
        body: { ...req('r1'), resolver: { kind: 'human', principals: ['fake:alice'], routes: [] } },
      });
      const h = new ManualHarness();
      (h as unknown as { adopts: boolean }).adopts = true;
      const origOpen = h.open.bind(h);
      h.open = async (args) => {
        const s = await origOpen(args);
        s.push({ t: 'turn.adopted', turnId: 't1', inputIds: ['i1'] }, { turnId: 't1' });
        s.push(req('r1'), { turnId: 't1' });
        return s;
      };
      const reminders: number[] = [];
      const lane = new Lane({
        sessionKey: 's_ov_rem',
        harness: h,
        hub,
        policy: humanPolicy,
        requestWaitPolicy: () => ({ remindAfterMs: [500, 1500], expireAfterMs: 60_000 }),
        initialWaitState: () => ({
          state: 'open',
          openedAt,
          waitingSince: openedAt,
          reminderStage: 0,
          expiresAt: openedAt + 60_000,
        }),
        onRequestMilestone: (ev) => void reminders.push(ev.stage),
      });
      await lane.open(undefined, { settleNow: true, confirmGraceMs: 100 });
      await until(() => reminders.length === 1, 2000);
      await new Promise((r) => setTimeout(r, 60));
      expect(reminders).toEqual([2]);
      await lane.close();
    }
  });

  it('mid-expiry SIGKILL safety: replayableResolved with reason expired_parked interrupts re-offered request instead of replaying deny #RQ-2 #RQ-7 #RS-7', async () => {
    const log = new SqliteSessionLog();
    const hub = new Hub(log);
    const humanPolicy = policy({
      resolve: async () => ({ kind: 'human', principals: ['fake:alice'], routes: [] }),
    });

    // Simulate crash AFTER request.resolved(expired_parked) committed and BEFORE turn.completed.
    log.append('s_mid_exp', {
      ts: 1,
      level: 'primary',
      audience: 'status',
      durability: 'durable',
      turnId: 't1',
      body: { t: 'turn.started', turnId: 't1', inputIds: ['i1'], replyRoute: null, run: RUN },
    });
    log.append('s_mid_exp', {
      ts: 2,
      level: 'primary',
      audience: 'approval',
      durability: 'durable',
      turnId: 't1',
      body: { ...req('r1'), resolver: { kind: 'human', principals: ['fake:alice'], routes: [] } },
    });
    log.append('s_mid_exp', {
      ts: 3,
      level: 'primary',
      audience: 'approval',
      durability: 'durable',
      turnId: 't1',
      body: { t: 'request.resolved', requestId: 'r1', decision: null, by: 'timeout', reason: 'expired_parked' },
    });

    const h = new ManualHarness();
    (h as unknown as { adopts: boolean }).adopts = true;
    const origOpen = h.open.bind(h);
    h.open = async (args) => {
      const s = await origOpen(args);
      const origInt = s.interrupt.bind(s);
      s.interrupt = async (turnId) => {
        await origInt(turnId);
        s.push({ t: 'turn.completed', turnId, status: 'interrupted' }, { turnId });
      };
      s.push({ t: 'turn.adopted', turnId: 't1', inputIds: ['i1'] }, { turnId: 't1' });
      // Adopting harness re-offers r1 because daemon crashed before interrupt reached it.
      s.push(req('r1'), { turnId: 't1' });
      return s;
    };

    const lane = new Lane({ sessionKey: 's_mid_exp', harness: h, hub, policy: humanPolicy });
    await lane.open(undefined, { settleNow: true, confirmGraceMs: 100 });
    await until(() => bodies(log.read('s_mid_exp', 0), 'turn.completed').length === 1, 2000);

    // Must NEVER replay a fake deny; must interrupt & park the turn cleanly.
    expect(h.session!.responses).toEqual([]);
    expect(h.session!.interrupts).toEqual(['t1']);
    expect(bodies(log.read('s_mid_exp', 0), 'turn.completed')[0]).toMatchObject({
      turnId: 't1',
      status: 'interrupted',
      error: { code: 'request_expired_parked', retryable: false },
    });
    await lane.close();
  });

  it('request fingerprint distinguishes requireHuman on adoption re-offer #CP-1 #RQ-1', async () => {
    const log = new SqliteSessionLog();
    const hub = new Hub(log);
    const humanPolicy = policy({
      resolve: async () => ({ kind: 'human', principals: ['fake:alice'], routes: [] }),
    });

    log.append('s_fp_rh', {
      ts: 1,
      level: 'primary',
      audience: 'status',
      durability: 'durable',
      turnId: 't1',
      body: { t: 'turn.started', turnId: 't1', inputIds: ['i1'], replyRoute: null, run: RUN },
    });
    log.append('s_fp_rh', {
      ts: 2,
      level: 'primary',
      audience: 'approval',
      durability: 'durable',
      turnId: 't1',
      body: { ...req('r_fp'), requireHuman: true, resolver: { kind: 'human', principals: ['fake:alice'], routes: [] } },
    });
    log.append('s_fp_rh', {
      ts: 3,
      level: 'primary',
      audience: 'approval',
      durability: 'durable',
      turnId: 't1',
      body: { t: 'request.resolved', requestId: 'r_fp', decision: { kind: 'allow_once' }, by: { kind: 'human', id: 'fake:alice' } },
    });

    const h = new ManualHarness();
    (h as unknown as { adopts: boolean }).adopts = true;
    const origOpen = h.open.bind(h);
    h.open = async (args) => {
      const s = await origOpen(args);
      s.push({ t: 'turn.adopted', turnId: 't1', inputIds: ['i1'] }, { turnId: 't1' });
      // Re-offer same requestId without `requireHuman: true` -> fingerprint mismatch must NOT replay the old resolution.
      s.push(req('r_fp'), { turnId: 't1' });
      return s;
    };

    const lane = new Lane({ sessionKey: 's_fp_rh', harness: h, hub, policy: humanPolicy });
    await lane.open();
    await until(() => h.session?.responses.length === 1 || bodies(log.read('s_fp_rh', 0), 'request.opened').length === 2, 2000);
    // Old resolution was NOT replayed; a fresh request.opened was logged instead.
    expect(h.session!.responses).toEqual([]);
    expect(bodies(log.read('s_fp_rh', 0), 'request.opened')).toHaveLength(2);
    await lane.close();
  });

  it('declared defaults on question requests: valid single & multiSelect assume at defaultAt with log notice; invalid, partial, short expiresAt, and elicitation rejected #RQ-6 #RQ-7', async () => {
    const humanPolicy = policy({
      resolve: async () => ({ kind: 'human', principals: ['fake:alice'], routes: [] }),
    });

    // (a) Valid single-select + multiSelect question assumes declared defaults at defaultAt.
    {
      const h = new ManualHarness();
      const log = new SqliteSessionLog();
      const hub = new Hub(log);
      const updates: Array<{ state: string; declaredDefaults?: Record<string, string | string[]> }> = [];
      const lane = new Lane({
        sessionKey: 's_def_ok',
        harness: h,
        hub,
        policy: humanPolicy,
        requestWaitPolicy: () => ({ remindAfterMs: [], expireAfterMs: 5000, questionDefaultAfterMs: 40 }),
        onRequestWaitState: (u) => void updates.push({ state: u.state, declaredDefaults: u.declaredDefaults }),
      });
      await lane.command({ type: 'input', sessionKey: 's_def_ok', input: input('ask', { id: 'i1' }), mode: 'queue' });
      await until(() => h.session?.starts.length === 1);
      const t1 = h.session!.starts[0]!.turnId;
      h.session!.push(
        req('q_ok', {
          kind: 'question',
          title: 'Choose deploy options',
          risk: {},
          defaultDeny: false,
          allowedDecisions: ['answer', 'deny'],
          questions: [
            { id: 'env', text: 'Env?', options: [{ label: 'staging' }, { label: 'prod' }], defaultAnswer: 'staging' },
            { id: 'flags', text: 'Flags?', multiSelect: true, options: [{ label: 'lint' }, { label: 'test' }], defaultAnswer: ['lint', 'test'] },
          ],
        }),
        { turnId: t1 },
      );
      await until(() => bodies(log.read('s_def_ok', 0), 'request.resolved').length === 1, 2000);
      expect(h.session!.responses).toEqual([
        { requestId: 'q_ok', decision: { kind: 'answer', answers: { env: 'staging', flags: ['lint', 'test'] } } },
      ]);
      expect(bodies(log.read('s_def_ok', 0), 'request.resolved')[0]).toMatchObject({
        requestId: 'q_ok',
        by: { kind: 'default', where: 'timeout' },
        reason: 'default_assumed',
      });
      const notices = bodies(log.read('s_def_ok', 0), 'notice') as BodyOf<'notice'>[];
      expect(notices.some((n) => n.code === 'request_default_assumed' && n.message.includes('staging'))).toBe(true);
      expect(updates.at(-1)?.state).toBe('default_assumed');
      h.session!.complete(t1, ['i1']);
      await lane.close();
    }

    // (b) Invalid defaults (partial, empty multiSelect, bad option, short harness expiresAt, and elicitation) must NOT assume default — they expire & park instead.
    const invalidCases: Array<{ name: string; body: BodyOf<'request.opened'> }> = [
      {
        name: 'partial',
        body: req('q_partial', {
          kind: 'question',
          risk: {},
          defaultDeny: false,
          allowedDecisions: ['answer', 'deny'],
          questions: [
            { id: 'a', text: 'A?', defaultAnswer: 'yes' },
            { id: 'b', text: 'B?' },
          ],
        }),
      },
      {
        name: 'empty_multiselect',
        body: req('q_empty_ms', {
          kind: 'question',
          risk: {},
          defaultDeny: false,
          allowedDecisions: ['answer', 'deny'],
          questions: [{ id: 'a', text: 'A?', multiSelect: true, options: [{ label: 'x' }], defaultAnswer: [] }],
        }),
      },
      {
        name: 'invalid_option',
        body: req('q_bad_opt', {
          kind: 'question',
          risk: {},
          defaultDeny: false,
          allowedDecisions: ['answer', 'deny'],
          questions: [{ id: 'a', text: 'A?', options: [{ label: 'x' }], defaultAnswer: 'not-in-options' }],
        }),
      },
      {
        name: 'short_expires_at',
        body: req('q_short_exp', {
          kind: 'question',
          risk: {},
          defaultDeny: false,
          allowedDecisions: ['answer', 'deny'],
          expiresAt: Date.now() + 55,
          defaultAfterMs: 1000,
          questions: [{ id: 'a', text: 'A?', defaultAnswer: 'yes' }],
        }),
      },
      {
        name: 'elicitation_excluded',
        body: req('q_elicit', {
          kind: 'elicitation',
          risk: {},
          defaultDeny: true,
          allowedDecisions: ['answer', 'deny'],
          questions: [{ id: 'a', text: 'A?', defaultAnswer: 'yes' }],
        }),
      },
    ];

    for (const tc of invalidCases) {
      const h = new ManualHarness();
      const log = new SqliteSessionLog();
      const hub = new Hub(log);
      const lane = new Lane({
        sessionKey: `s_inv_${tc.name}`,
        harness: h,
        hub,
        policy: humanPolicy,
        requestWaitPolicy: () => ({ remindAfterMs: [], expireAfterMs: 75, questionDefaultAfterMs: 25 }),
      });
      await lane.command({ type: 'input', sessionKey: `s_inv_${tc.name}`, input: input('go', { id: 'i1' }), mode: 'queue' });
      await until(() => h.session?.starts.length === 1);
      const t1 = h.session!.starts[0]!.turnId;
      const origInt = h.session!.interrupt.bind(h.session!);
      h.session!.interrupt = async (turnId) => {
        await origInt(turnId);
        h.session!.push({ t: 'turn.completed', turnId, status: 'interrupted' }, { turnId });
      };
      h.session!.push(tc.body, { turnId: t1 });
      await until(() => bodies(log.read(`s_inv_${tc.name}`, 0), 'turn.completed').length === 1, 2000);
      expect(h.session!.responses, `case ${tc.name} must never auto-answer`).toEqual([]);
      expect(bodies(log.read(`s_inv_${tc.name}`, 0), 'request.resolved')[0]).toMatchObject({
        decision: null,
        by: 'timeout',
        reason: 'expired_parked',
      });
      await lane.close();
    }
  });

  it('parking matrix: durable remote skips local close fallback; local harness closes after parkInterruptGraceMs; non-interruptible marks expired_unparkable; run:* gives non-resumable hint #RQ-7', async () => {
    const humanPolicy = policy({
      resolve: async () => ({ kind: 'human', principals: ['fake:alice'], routes: [] }),
    });

    // (a) Durable remote binding: interrupt enqueued, NO local session.close() even well past parkInterruptGraceMs.
    {
      const h = new ManualHarness();
      (h as unknown as { dispatch: 'durable' }).dispatch = 'durable';
      let closed = false;
      const origOpen = h.open.bind(h);
      h.open = async (args) => {
        const s = await origOpen(args);
        const origClose = s.close.bind(s);
        s.close = async (why) => {
          closed = true;
          return origClose(why);
        };
        return s;
      };
      const log = new SqliteSessionLog();
      const hub = new Hub(log);
      const lane = new Lane({
        sessionKey: 's_remote_dur',
        harness: h,
        hub,
        policy: humanPolicy,
        requestWaitPolicy: () => ({ remindAfterMs: [], expireAfterMs: 40 }),
        parkInterruptGraceMs: 40,
      });
      await lane.command({ type: 'input', sessionKey: 's_remote_dur', input: input('go', { id: 'i1' }), mode: 'queue' });
      await until(() => h.session?.starts.length === 1);
      const t1 = h.session!.starts[0]!.turnId;
      h.session!.push(req('rem1'), { turnId: t1 });
      await until(() => bodies(log.read('s_remote_dur', 0), 'request.resolved').length === 1, 2000);
      await new Promise((r) => setTimeout(r, 90));
      expect(h.session!.interrupts).toEqual([t1]);
      expect(h.session!.responses).toEqual([]);
      expect(closed).toBe(false);
      // No synthetic local turn.completed before executor reports back.
      expect(bodies(log.read('s_remote_dur', 0), 'turn.completed')).toEqual([]);
      await lane.close();
    }

    // (b) Local harness that ignores interrupt() closes after parkInterruptGraceMs (never calls respond(deny)).
    {
      const h = new ManualHarness();
      const closeReasons: Array<string | undefined> = [];
      const origOpen = h.open.bind(h);
      h.open = async (args) => {
        const s = await origOpen(args);
        const origClose = s.close.bind(s);
        s.close = async (why) => {
          closeReasons.push(why);
          return origClose(why);
        };
        return s;
      };
      const log = new SqliteSessionLog();
      const hub = new Hub(log);
      const lane = new Lane({
        sessionKey: 's_local_grace',
        harness: h,
        hub,
        policy: humanPolicy,
        requestWaitPolicy: () => ({ remindAfterMs: [], expireAfterMs: 35 }),
        parkInterruptGraceMs: 40,
      });
      await lane.command({ type: 'input', sessionKey: 's_local_grace', input: input('go', { id: 'i1' }), mode: 'queue' });
      await until(() => h.session?.starts.length === 1);
      h.session!.push(req('loc1'), { turnId: h.session!.starts[0]!.turnId });
      await until(() => closeReasons.includes('request_expired_parked'), 2000);
      expect(h.session!.responses).toEqual([]);
      await lane.close();
    }

    // (c) Non-interruptible harness (`caps.interrupt === false`): marks expired_unparkable and closes harness session.
    {
      const h = new ManualHarness({ ...fakeHarnessCaps, interrupt: false });
      const closeReasons: Array<string | undefined> = [];
      const origOpen = h.open.bind(h);
      h.open = async (args) => {
        const s = await origOpen(args);
        const origClose = s.close.bind(s);
        s.close = async (why) => {
          closeReasons.push(why);
          return origClose(why);
        };
        return s;
      };
      const log = new SqliteSessionLog();
      const hub = new Hub(log);
      const lane = new Lane({
        sessionKey: 's_non_int',
        harness: h,
        hub,
        policy: humanPolicy,
        requestWaitPolicy: () => ({ remindAfterMs: [], expireAfterMs: 35 }),
      });
      await lane.command({ type: 'input', sessionKey: 's_non_int', input: input('go', { id: 'i1' }), mode: 'queue' });
      await until(() => h.session?.starts.length === 1);
      h.session!.push(req('ni1'), { turnId: h.session!.starts[0]!.turnId });
      await until(() => bodies(log.read('s_non_int', 0), 'request.resolved').length === 1, 2000);
      expect(bodies(log.read('s_non_int', 0), 'request.resolved')[0]).toMatchObject({
        requestId: 'ni1',
        decision: null,
        by: 'timeout',
        reason: 'expired_unparkable',
      });
      await until(() => closeReasons.length > 0, 2000);
      expect(h.session!.responses).toEqual([]);
      await lane.close();
    }

    // (d) `run:*` task run emits non-resumable resumeHint on expiry.
    {
      const h = new ManualHarness();
      const log = new SqliteSessionLog();
      const hub = new Hub(log);
      const lane = new Lane({
        sessionKey: 'run:job-1',
        harness: h,
        hub,
        policy: humanPolicy,
        requestWaitPolicy: () => ({ remindAfterMs: [], expireAfterMs: 35 }),
      });
      await lane.command({ type: 'input', sessionKey: 'run:job-1', input: input('go', { id: 'i1' }), mode: 'queue' });
      await until(() => h.session?.starts.length === 1);
      const t1 = h.session!.starts[0]!.turnId;
      const origInt = h.session!.interrupt.bind(h.session!);
      h.session!.interrupt = async (turnId) => {
        await origInt(turnId);
        h.session!.push({ t: 'turn.completed', turnId, status: 'interrupted' }, { turnId });
      };
      h.session!.push(req('rr1'), { turnId: t1 });
      await until(() => bodies(log.read('run:job-1', 0), 'turn.completed').length === 1, 2000);
      const late = await lane.command({
        type: 'resolve',
        sessionKey: 'run:job-1',
        requestId: 'rr1',
        decision: { kind: 'allow_once' },
        origin: origin('fake:alice'),
      });
      expect(late.ok).toBe(false);
      if (!late.ok) {
        expect(late.reason).toBe('request_expired');
        expect(late.message).toMatch(/new task run|cannot be resumed/i);
      }
      await lane.close();
    }
  });

  it('foldSnapshot preserves original pendingMeta.openedAt across escalated request.opened upsert #RQ-7 #RS-7', async () => {
    const log = new SqliteSessionLog();
    const hub = new Hub(log);
    const t0 = 1_700_000_000_000;
    const t1 = t0 + 15_000;
    log.append('s_meta', {
      ts: t0,
      level: 'primary',
      audience: 'status',
      durability: 'durable',
      body: { ...req('idle-1'), resolver: { kind: 'model', model: 'haiku' } },
    });
    log.append('s_meta', {
      ts: t1,
      level: 'primary',
      audience: 'approval',
      durability: 'durable',
      body: { ...req('idle-1'), resolver: { kind: 'human', principals: ['fake:alice'], routes: [] } },
    });
    const snap = hub.snapshot('s_meta');
    expect(snap.pendingMeta?.['idle-1']?.openedAt).toBe(t0);
    expect(snap.pendingMeta?.['idle-1']?.escalatedAt).toBe(t1);
  });

  it('unhydrated withdrawLeftoverRequests emits withdrawn wait state; failed/deferred milestone does not emit reminded; initial wait state precedes request.opened; post-restart arm emits updated:true; pre-adopt re-offer preserves parkReason #RQ-7 #RS-7', async () => {
    const humanPolicy = policy({
      resolve: async () => ({ kind: 'human', principals: ['fake:alice'], routes: [] }),
    });

    // 1. Unhydrated withdrawLeftoverRequests (second loop over snap.pendingRequests) emits state:'withdrawn'.
    {
      const log = new SqliteSessionLog();
      const hub = new Hub(log);
      log.append('s_unhyd', {
        ts: 10_000,
        turnId: 't_old',
        level: 'primary',
        audience: 'approval',
        durability: 'durable',
        body: { ...req('r_old', { title: 'Old approval' }), resolver: { kind: 'human', principals: ['fake:alice'], routes: [] } },
      });
      const updates: Array<{ requestId: string; state: string; settledReason?: string; turnKey: string }> = [];
      const lane = new Lane({
        sessionKey: 's_unhyd',
        harness: new ManualHarness(),
        hub,
        policy: humanPolicy,
        onRequestWaitState: (u) => void updates.push({ requestId: u.requestId, state: u.state, settledReason: u.settledReason, turnKey: u.turnKey }),
      });
      const withdrawn = await lane.withdrawLeftoverRequests('host_restarted');
      expect(withdrawn).toEqual(['r_old']);
      expect(updates).toEqual([{ requestId: 'r_old', state: 'withdrawn', settledReason: 'host_restarted', turnKey: 't_old' }]);
      await lane.close();
    }

    // 2. When onRequestMilestone returns false (buffered) or throws, Lane.arm does NOT emit onRequestWaitState(reminded).
    {
      const h = new ManualHarness();
      const log = new SqliteSessionLog();
      const hub = new Hub(log);
      const updates: Array<{ state: string; reminderStage: number; updated?: boolean }> = [];
      const seenAtOpen: Array<{ state: string; nextAction?: string; defaultAt?: number }> = [];
      hub.onEvent((e) => {
        if (e.body.t === 'request.opened') {
          const last = updates.at(-1);
          if (last) seenAtOpen.push({ state: last.state, nextAction: undefined });
        }
      });
      let calls = 0;
      const lane = new Lane({
        sessionKey: 's_rem_guard',
        harness: h,
        hub,
        policy: humanPolicy,
        requestWaitPolicy: () => ({ remindAfterMs: [25, 60], expireAfterMs: 250 }),
        onRequestMilestone: () => {
          calls++;
          if (calls === 1) return false; // buffered before start()
          throw new Error('simulated sqlite rollback');
        },
        onRequestWaitState: (u) => {
          updates.push({ state: u.state, reminderStage: u.reminderStage, updated: u.updated });
        },
      });
      await lane.command({ type: 'input', sessionKey: 's_rem_guard', input: input('go', { id: 'i1' }), mode: 'queue' });
      await until(() => h.session?.starts.length === 1);
      h.session!.push(req('rg1'), { turnId: h.session!.starts[0]!.turnId });
      // Initial wait state was emitted BEFORE request.opened landed on hub!
      await until(() => seenAtOpen.length === 1, 2000);
      expect(seenAtOpen[0]!.state).toBe('open');
      await until(() => calls === 2, 2000);
      await new Promise((r) => setTimeout(r, 30));
      // Neither the buffered (false) nor the throwing milestone advanced durable wait state via onRequestWaitState.
      expect(updates.filter((u) => u.state === 'reminded')).toEqual([]);
      expect(updates.filter((u) => u.state === 'open')).toHaveLength(1);
      expect(updates[0]!.updated).toBe(false);
      await lane.close();
    }

    // 3. Post-restart confirmation (arm without initial:true) emits onRequestWaitState with updated:true.
    {
      const log = new SqliteSessionLog();
      const hub = new Hub(log);
      const t0 = Date.now() - 50;
      log.append('s_rearm', {
        ts: t0,
        turnId: 't_adopt',
        level: 'primary',
        audience: 'status',
        durability: 'durable',
        body: { t: 'turn.started', turnId: 't_adopt', inputIds: ['i1'] },
      });
      log.append('s_rearm', {
        ts: t0,
        turnId: 't_adopt',
        level: 'primary',
        audience: 'approval',
        durability: 'durable',
        body: { ...req('ra1'), resolver: { kind: 'human', principals: ['fake:alice'], routes: [] } },
      });
      const h = new ManualHarness();
      (h as { adopts?: boolean }).adopts = true;
      const updates: Array<{ state: string; updated?: boolean; nextAction?: string }> = [];
      const lane = new Lane({
        sessionKey: 's_rearm',
        harness: h,
        hub,
        policy: humanPolicy,
        requestWaitPolicy: () => ({ remindAfterMs: [5000], expireAfterMs: 30_000 }),
        onRequestWaitState: (u) => void updates.push({ state: u.state, updated: u.updated, nextAction: u.nextAction }),
      });
      lane.hydratePendingRequests();
      await lane.open();
      h.session!.push({ t: 'turn.adopted', turnId: 't_adopt', inputIds: ['i1'] }, { turnId: 't_adopt' });
      h.session!.push(req('ra1'), { turnId: 't_adopt' });
      await until(() => updates.length === 1, 2000);
      expect(updates[0]).toEqual({ state: 'open', updated: true, nextAction: 'remind' });
      await lane.close();
    }

    // 4. Mid-expiry recovery: harness re-offers request.opened BEFORE turn.adopted -> parkReason survives onto turn.completed.
    {
      const log = new SqliteSessionLog();
      const hub = new Hub(log);
      const t0 = Date.now() - 1000;
      log.append('s_pre_adopt', {
        ts: t0,
        turnId: 't_exp',
        level: 'primary',
        audience: 'status',
        durability: 'durable',
        body: { t: 'turn.started', turnId: 't_exp', inputIds: ['i1'] },
      });
      log.append('s_pre_adopt', {
        ts: t0,
        turnId: 't_exp',
        level: 'primary',
        audience: 'approval',
        durability: 'durable',
        body: { ...req('re1', { title: 'Run migration' }), resolver: { kind: 'human', principals: ['fake:alice'], routes: [] } },
      });
      log.append('s_pre_adopt', {
        ts: t0 + 500,
        turnId: 't_exp',
        level: 'primary',
        audience: 'approval',
        durability: 'durable',
        body: { t: 'request.resolved', requestId: 're1', decision: null, by: 'timeout', reason: 'expired_parked' },
      });
      const h = new ManualHarness();
      (h as { adopts?: boolean }).adopts = true;
      const origOpen = h.open.bind(h);
      h.open = async (args) => {
        const s = await origOpen(args);
        // Re-offer request.opened BEFORE turn.adopted!
        s.push(req('re1', { title: 'Run migration' }), { turnId: 't_exp' });
        s.push({ t: 'turn.adopted', turnId: 't_exp', inputIds: ['i1'] }, { turnId: 't_exp' });
        return s;
      };
      const lane = new Lane({
        sessionKey: 's_pre_adopt',
        harness: h,
        hub,
        policy: humanPolicy,
      });
      await lane.open(undefined, { settleNow: true });
      await until(() => h.session!.interrupts.includes('t_exp'), 2000);
      expect(h.session!.responses).toEqual([]);
      h.session!.push({ t: 'turn.completed', turnId: 't_exp', status: 'interrupted' }, { turnId: 't_exp' });
      await until(() => bodies(log.read('s_pre_adopt', 0), 'turn.completed').length === 1, 2000);
      expect(bodies(log.read('s_pre_adopt', 0), 'turn.completed')[0]).toMatchObject({
        turnId: 't_exp',
        status: 'interrupted',
        error: expect.objectContaining({ code: 'request_expired_parked', retryable: false }),
      });
      await lane.close();
    }
  });

  it('passive agent resolver: byOverride settlement, reopenRequest preserving openedAt, owner preemption, settle hard guards, screen cards & restart pass-up #RQ-6 #RQ-8 #TS-7', async () => {
    const aliceOrigin = origin('fake:alice');
    const ruleAgentOrigin: Origin = {
      kind: 'agent',
      principal: { id: 'session:s:delegate', labels: ['agent'] },
      evidence: 'device_only',
      via: 'rule:r-1',
      adapter: 'rule',
    };
    const makeAgentResolver = (overrides: Partial<Extract<Resolver, { kind: 'agent' }>> = {}): Extract<Resolver, { kind: 'agent' }> => ({
      kind: 'agent',
      sessionKey: 's:delegate',
      appointedBy: 'fake:alice',
      appointmentId: 'app-1',
      ruleId: 'r-1',
      stepIndex: 0,
      timeoutMs: 5_000,
      kinds: ['question', 'file_change', 'tool_approval'],
      maxRisk: 'medium',
      escalate: { kind: 'human', principals: ['fake:alice'], routes: [] },
      ...overrides,
    });

    // 1. Scoped answer via resolveRequest(..., { byOverride, reason }) settles with by.kind = 'agent', ruleId, appointedBy, appointmentId.
    {
      const h = new ManualHarness();
      const log = new SqliteSessionLog();
      const hub = new Hub(log);
      const lane = new Lane({
        sessionKey: 's_app_ans',
        harness: h,
        hub,
        policy: policy({ resolve: async () => makeAgentResolver() }),
      });
      const inp = { ...input('deploy?', { id: 'i1' }), delegationChain: ['s:root'] };
      await lane.command({ type: 'input', sessionKey: 's_app_ans', input: inp, mode: 'queue' });
      await until(() => h.session?.starts.length === 1);
      const t1 = h.session!.starts[0]!.turnId;
      h.session!.push(
        req('qa1', { kind: 'question', risk: {}, defaultDeny: false, allowedDecisions: ['answer', 'deny'], questions: [{ id: 'q0', text: 'Env?' }] }),
        { turnId: t1 },
      );
      await until(() => bodies(log.read('s_app_ans', 0), 'request.opened').length === 1, 2000);
      expect(lane.pendingRequest('qa1')?.resolver.kind).toBe('agent');

      const res = await lane.resolveRequest(
        'qa1',
        { kind: 'answer', answers: { q0: 'staging' } },
        ruleAgentOrigin,
        {
          byOverride: {
            kind: 'agent',
            id: 'agent:reviewer',
            where: 'rule:r-1',
            ruleId: 'r-1',
            appointedBy: 'fake:alice',
            appointmentId: 'app-1',
          },
          reason: 'appointed_agent',
        },
      );
      expect(res).toEqual({ ok: true });
      await until(() => bodies(log.read('s_app_ans', 0), 'request.resolved').length === 1, 2000);
      expect(bodies(log.read('s_app_ans', 0), 'request.resolved')[0]).toMatchObject({
        requestId: 'qa1',
        decision: { kind: 'answer', answers: { q0: 'staging' } },
        by: { kind: 'agent', id: 'agent:reviewer', where: 'rule:r-1', ruleId: 'r-1', appointedBy: 'fake:alice', appointmentId: 'app-1' },
        reason: 'appointed_agent',
      });
      await lane.close();
    }

    // 2. Lane.reopenRequest escalates passive pending_agent to human, preserves original openedAt, updates waitingSince, carries passUp & HumanResolver.note.
    {
      const h = new ManualHarness();
      const log = new SqliteSessionLog();
      const hub = new Hub(log);
      const waitUpdates: Array<{ state: string; openedAt: number; waitingSince: number; passUp?: { reason: string; note?: string } }> = [];
      const lane = new Lane({
        sessionKey: 's_app_passup',
        harness: h,
        hub,
        policy: policy({ resolve: async () => makeAgentResolver() }),
        onRequestWaitState: (u) => {
          waitUpdates.push({ state: u.state, openedAt: u.openedAt, waitingSince: u.waitingSince, ...(u.passUp ? { passUp: u.passUp } : {}) });
        },
      });
      await lane.command({ type: 'input', sessionKey: 's_app_passup', input: input('go', { id: 'i1' }), mode: 'queue' });
      await until(() => h.session?.starts.length === 1);
      const t1 = h.session!.starts[0]!.turnId;
      h.session!.push(
        req('pu1', { kind: 'question', risk: {}, defaultDeny: false, allowedDecisions: ['answer', 'deny'], questions: [{ id: 'q0', text: 'Name?' }] }),
        { turnId: t1 },
      );
      await until(() => bodies(log.read('s_app_passup', 0), 'request.opened').length === 1, 2000);
      await new Promise((r) => setTimeout(r, 15));
      const now = Date.now();
      const reopened = await lane.reopenRequest(
        'pu1',
        { kind: 'human', principals: ['fake:alice'], routes: [] },
        {
          passUp: { by: 's:delegate', at: now, reason: 'agent_pass_up', note: 'Needs human judgment on naming.' },
          waitingSince: now,
          notice: { code: 'request_appointed_escalated', message: 'Escalated to owner' },
        },
      );
      expect(reopened).toBe(true);
      await until(() => bodies(log.read('s_app_passup', 0), 'request.opened').length === 2, 2000);
      const opened = bodies(log.read('s_app_passup', 0), 'request.opened') as BodyOf<'request.opened'>[];
      expect(opened[0]!.resolver?.kind).toBe('agent');
      expect(opened[1]!.resolver?.kind).toBe('human');
      if (opened[1]!.resolver?.kind === 'human') {
        expect(opened[1]!.resolver.note).toContain('Needs human judgment on naming.');
      }
      expect(waitUpdates[0]!.state).toBe('pending_agent');
      const escUpdate = waitUpdates.find((u) => u.state === 'open' && u.passUp);
      expect(escUpdate).toBeDefined();
      expect(escUpdate!.openedAt).toBe(waitUpdates[0]!.openedAt);
      expect(escUpdate!.waitingSince).toBeGreaterThanOrEqual(waitUpdates[0]!.waitingSince);
      expect(escUpdate!.passUp?.note).toBe('Needs human judgment on naming.');
      // log.ts preserved original openedAt in pendingMeta.
      const snap = hub.snapshot('s_app_passup');
      expect(snap.pendingMeta?.pu1?.openedAt).toBe(waitUpdates[0]!.openedAt);
      expect(snap.pendingMeta?.pu1?.escalatedAt).toBeGreaterThanOrEqual(waitUpdates[0]!.openedAt);
      await lane.close();
    }

    // 3. Lane.settle defense-in-depth refuses allow_session, native, and non-deny high-risk decisions for by.kind === 'agent'.
    {
      const h = new ManualHarness();
      const log = new SqliteSessionLog();
      const hub = new Hub(log);
      const lane = new Lane({
        sessionKey: 's_app_settle_guard',
        harness: h,
        hub,
        policy: policy({ resolve: async () => ({ kind: 'human', principals: ['fake:alice'], routes: [] }) }),
      });
      await lane.command({ type: 'input', sessionKey: 's_app_settle_guard', input: input('go', { id: 'i1' }), mode: 'queue' });
      await until(() => h.session?.starts.length === 1);
      const t1 = h.session!.starts[0]!.turnId;
      h.session!.push(
        req('sg_high', { kind: 'tool_approval', risk: { writes: true, elevated: true }, defaultDeny: true, allowedDecisions: ['allow_once', 'allow_session', 'deny', 'native'] }),
        { turnId: t1 },
      );
      h.session!.push(
        req('sg_med', { kind: 'file_change', risk: { writes: true }, allowAlways: true, defaultDeny: false, allowedDecisions: ['allow_once', 'allow_session', 'deny', 'native'] }),
        { turnId: t1 },
      );
      await until(() => bodies(log.read('s_app_settle_guard', 0), 'request.opened').length === 2, 2000);

      const agentBy: ResolvedBy = { kind: 'agent', id: 'agent:reviewer', where: 'rule:r-1', ruleId: 'r-1', appointedBy: 'fake:alice', appointmentId: 'app-1' };
      const settleFn = (lane as unknown as { settle(id: string, decision: Decision, by: ResolvedBy, reason?: string): Promise<boolean> }).settle.bind(lane);

      expect(await settleFn('sg_high', { kind: 'allow_once' }, agentBy, 'appointed_agent')).toBe(false);
      expect(await settleFn('sg_med', { kind: 'allow_session' }, agentBy, 'appointed_agent')).toBe(false);
      expect(await settleFn('sg_med', { kind: 'native', payload: {} }, agentBy, 'appointed_agent')).toBe(false);
      // Also via resolveRequest(..., { byOverride })
      const rBad = await lane.resolveRequest('sg_med', { kind: 'allow_session' }, ruleAgentOrigin, { byOverride: agentBy });
      expect(rBad.ok).toBe(false);
      expect(h.session!.responses).toEqual([]);
      const notices = bodies(log.read('s_app_settle_guard', 0), 'notice') as BodyOf<'notice'>[];
      expect(notices.some((n) => n.message.includes('high_risk_human_only'))).toBe(true);
      expect(notices.filter((n) => n.message.includes('decision_not_allowed')).length).toBeGreaterThanOrEqual(2);
      await lane.close();
    }

    // 4. Owner preemption settles passive pending_agent immediately as human; non-owner gets not_eligible.
    {
      const h = new ManualHarness();
      const log = new SqliteSessionLog();
      const hub = new Hub(log);
      const lane = new Lane({
        sessionKey: 's_app_preempt',
        harness: h,
        hub,
        policy: policy({ resolve: async () => makeAgentResolver({ timeoutMs: 60_000 }) }),
        ownerPrincipals: () => ['fake:alice'],
      });
      await lane.command({ type: 'input', sessionKey: 's_app_preempt', input: input('go', { id: 'i1' }), mode: 'queue' });
      await until(() => h.session?.starts.length === 1);
      h.session!.push(req('pr1', { kind: 'file_change', risk: { writes: true }, defaultDeny: false }), { turnId: h.session!.starts[0]!.turnId });
      await until(() => bodies(log.read('s_app_preempt', 0), 'request.opened').length === 1, 2000);
      // Non-owner cannot preempt.
      const denied = await lane.command({ type: 'resolve', sessionKey: 's_app_preempt', requestId: 'pr1', decision: { kind: 'allow_once' }, origin: origin('fake:bob') });
      expect(denied).toEqual({ ok: false, reason: 'not_eligible' });
      // Owner preempts cleanly.
      const ok = await lane.command({ type: 'resolve', sessionKey: 's_app_preempt', requestId: 'pr1', decision: { kind: 'allow_once' }, origin: aliceOrigin });
      expect(ok).toEqual({ ok: true });
      expect(bodies(log.read('s_app_preempt', 0), 'request.resolved')[0]).toMatchObject({
        requestId: 'pr1',
        decision: { kind: 'allow_once' },
        by: { kind: 'human', id: 'fake:alice' },
      });
      await lane.close();
    }

    // 5. A screen card keeps resolver.kind === 'agent' like any request (decision 68), and the agent's answer is pressed in the pane.
    {
      const h = new ManualHarness();
      const log = new SqliteSessionLog();
      const hub = new Hub(log);
      const lane = new Lane({
        sessionKey: 's_app_screen',
        harness: h,
        hub,
        policy: policy({ resolve: async () => makeAgentResolver() }),
      });
      await lane.open();
      h.session!.push({
        t: 'session.bound',
        nativeId: 'nat-1',
        observe: { input: 'pane', answers: 'screen', interrupt: 'keys', fidelity: 'transcript' },
      });
      h.session!.push(req('sc1', { kind: 'file_change', risk: { writes: true }, defaultDeny: false }));
      await until(() => bodies(log.read('s_app_screen', 0), 'request.opened').length === 1, 2000);
      expect((bodies(log.read('s_app_screen', 0), 'request.opened')[0] as BodyOf<'request.opened'>).resolver?.kind).toBe('agent');
      const screenBy: ResolvedBy = { kind: 'agent', id: 'agent:reviewer', where: 'rule:r-1', ruleId: 'r-1', appointedBy: 'fake:alice', appointmentId: 'app-1' };
      expect(await lane.resolveRequest('sc1', { kind: 'allow_once' }, ruleAgentOrigin, { byOverride: screenBy })).toEqual({ ok: true });
      await until(() => h.session!.responses.length === 1, 2000);
      expect(h.session!.responses).toEqual([{ requestId: 'sc1', decision: { kind: 'allow_once' } }]);
      await lane.close();
    }

    // 6. Restart confirmation of hydrated pending_agent passes up with reason = 'host_restarted'.
    {
      const log = new SqliteSessionLog();
      const hub = new Hub(log);
      const t0 = Date.now() - 100;
      log.append('s_app_restart', {
        ts: t0,
        turnId: 't_r1',
        level: 'primary',
        audience: 'status',
        durability: 'durable',
        body: { t: 'turn.started', turnId: 't_r1', inputIds: ['i1'], replyRoute: null },
      });
      log.append('s_app_restart', {
        ts: t0,
        turnId: 't_r1',
        level: 'primary',
        audience: 'status',
        durability: 'durable',
        body: { ...req('ra_agent', { kind: 'file_change', risk: { writes: true }, defaultDeny: false }), resolver: makeAgentResolver() },
      });
      const h = new ManualHarness();
      (h as { adopts?: boolean }).adopts = true;
      const lane = new Lane({
        sessionKey: 's_app_restart',
        harness: h,
        hub,
        policy: policy({ resolve: async () => makeAgentResolver() }),
      });
      lane.hydratePendingRequests();
      await lane.open();
      h.session!.push({ t: 'turn.adopted', turnId: 't_r1', inputIds: ['i1'] }, { turnId: 't_r1' });
      h.session!.push(req('ra_agent', { kind: 'file_change', risk: { writes: true }, defaultDeny: false }), { turnId: 't_r1' });
      await until(() => bodies(log.read('s_app_restart', 0), 'request.opened').length === 2, 2000);
      const second = bodies(log.read('s_app_restart', 0), 'request.opened')[1] as BodyOf<'request.opened'>;
      expect(second.resolver?.kind).toBe('human');
      if (second.resolver?.kind === 'human') {
        expect(second.resolver.note).toContain('host_restarted');
      }
      await lane.close();
    }
  });

  it('hydrates choiceless observed requests as screen (no expiresAt/defaultAt) and avoids redundant wait-state updates after final non-expiring step #RQ-7 #RS-7', async () => {
    // 1. Hydrating a choiceless observed request (`answers: 'none'` or `answers: 'screen'` with `allowedDecisions: []`)
    //    must mark `screen: true` immediately so no transient `expiresAt`/`defaultAt` is computed.
    for (const answersMode of ['none', 'screen'] as const) {
      const log = new SqliteSessionLog();
      const hub = new Hub(log);
      const t0 = Date.now() - 100;
      const sk = `s_obs_hyd_${answersMode}`;
      log.append(sk, {
        ts: t0,
        level: 'primary',
        audience: 'status',
        durability: 'durable',
        body: {
          t: 'session.bound',
          nativeId: `nat_${answersMode}`,
          observe: { input: 'pane', answers: answersMode, interrupt: 'keys', fidelity: 'transcript' },
        },
      });
      log.append(sk, {
        ts: t0,
        turnId: 't_obs',
        level: 'primary',
        audience: 'status',
        durability: 'durable',
        body: { t: 'turn.started', turnId: 't_obs', inputIds: ['i1'], replyRoute: null },
      });
      log.append(sk, {
        ts: t0,
        turnId: 't_obs',
        level: 'primary',
        audience: 'status',
        durability: 'durable',
        body: {
          ...req('r_obs_choiceless', {
            kind: 'question',
            allowedDecisions: [],
            questions: [{ id: '0', text: 'Pick?', defaultAnswer: 'a', options: [{ label: 'a' }] }],
          }),
          resolver: { kind: 'human', principals: [], routes: [], note: 'answer in its terminal' },
        },
      });
      const h = new ManualHarness();
      (h as { adopts?: boolean }).adopts = true;
      const lane = new Lane({
        sessionKey: sk,
        harness: h,
        hub,
        observable: true,
        policy: policy({ resolve: async () => ({ kind: 'human', principals: [], routes: [] }) }),
      });
      expect(lane.hydratePendingRequests()).toEqual(['r_obs_choiceless']);
      const hydratedEntry = (
        lane as unknown as { requests: Map<string, { screen?: boolean; expiresAt?: number; defaultAt?: number }> }
      ).requests.get('r_obs_choiceless');
      expect(hydratedEntry?.screen).toBe(true);
      expect(hydratedEntry?.expiresAt).toBeUndefined();
      expect(hydratedEntry?.defaultAt).toBeUndefined();
      await lane.close();
    }

    // 2. When `requestScheduler.fireSteps()` finishes the last step of a non-expiring request
    //    (`nextAction === undefined`), `Lane.arm()` clears `p.nextAction`/`p.nextActionAt` before
    //    re-checking `nextMilestone()` so no redundant `onRequestWaitState({ updated: true })` fires.
    const log = new SqliteSessionLog();
    const hub = new Hub(log);
    const h = new ManualHarness();
    const waitUpdates: Array<{ updated?: boolean; nextAction?: string; state: string }> = [];
    let fired = false;
    const lane = new Lane({
      sessionKey: 's_sched_no_dup',
      harness: h,
      hub,
      policy: policy({ resolve: async () => ({ kind: 'human', principals: ['local:me'], routes: [] }) }),
      onRequestWaitState: (u) => {
        waitUpdates.push({ updated: u.updated, nextAction: u.nextAction, state: u.state });
      },
      requestScheduler: {
        nextMilestone: (q) => {
          if (fired) return undefined;
          const fireAt = q.waitingSince + 40;
          if (q.now < fireAt) {
            return {
              action: 'deliver_steps',
              at: fireAt,
              meta: { nextAction: 'remind', nextActionAt: fireAt },
            };
          }
          return {
            action: 'deliver_steps',
            at: fireAt,
            token: 'step-only',
            meta: {},
          };
        },
        fireSteps: async () => {
          fired = true;
          return { delivered: true, state: 'reminded', reminderStage: 1, remindedAt: [Date.now()] };
        },
      },
    });
    await lane.command({ type: 'input', sessionKey: 's_sched_no_dup', input: input('go', { id: 'i1' }), mode: 'queue' });
    await until(() => h.session?.starts.length === 1);
    h.session!.push(req('r_only_step', { kind: 'tool_approval', risk: { writes: true } }), { turnId: h.session!.starts[0]!.turnId });
    await until(() => fired, 2000);
    await new Promise((r) => setTimeout(r, 50));
    expect(waitUpdates.filter((u) => u.updated === true)).toHaveLength(0);
    const activeEntry = (
      lane as unknown as { requests: Map<string, { nextAction?: string; nextActionAt?: number }> }
    ).requests.get('r_only_step');
    expect(activeEntry?.nextAction).toBeUndefined();
    expect(activeEntry?.nextActionAt).toBeUndefined();
    await lane.close();
  });

  it('yields macrotasks on time budget during a 20,000-event replay burst while preserving exact order #LN-1', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aio-lane-yield-'));
    try {
      const log = new SqliteSessionLog(join(dir, 'events.sqlite'));
      const hub = new Hub(log);
      const h = new ManualHarness();
      const lane = new Lane({
        sessionKey: 's_burst',
        harness: h,
        hub,
        policy: policy(),
        thinkingHeadline: null,
      });

      await lane.command({ type: 'input', sessionKey: 's_burst', input: input('go', { id: 'i1' }), mode: 'queue' });
      await until(() => h.session?.starts.length === 1);
      const sess = h.session!;
      const turnId = sess.starts[0]!.turnId;

      const TOTAL = 20_000;
      for (let k = 0; k < TOTAL; k++) {
        sess.push(
          { t: 'notice', code: 'other', message: `m-${k}` },
          { turnId, durability: 'durable', src: { bid: 'b1', x: k + 1 } },
        );
      }

      // Sample event-loop `setTimeout(0)` probe latencies concurrently while Lane.consume() drains.
      const probeDelays: number[] = [];
      let sampling = true;
      const sampler = (async () => {
        while (sampling) {
          const t0 = performance.now();
          await new Promise<void>((r) => setTimeout(r, 0));
          probeDelays.push(performance.now() - t0);
        }
      })();

      await until(() => log.head('s_burst') >= TOTAL + 2, 15_000);
      sampling = false;
      await sampler;

      const messages = log
        .read('s_burst', 0, TOTAL + 10)
        .filter((e) => e.body.t === 'notice' && e.body.message.startsWith('m-'))
        .map((e) => (e.body as { message: string }).message);
      expect(messages).toHaveLength(TOTAL);
      for (let k = 0; k < TOTAL; k++) {
        if (messages[k] !== `m-${k}`) {
          throw new Error(`out of order at index ${k}: got ${messages[k]}`);
        }
      }
      probeDelays.sort((a, b) => a - b);
      const p95DelayMs = probeDelays[Math.floor(probeDelays.length * 0.95)] ?? 0;
      const maxProbeDelayMs = probeDelays.at(-1) ?? 0;
      expect(probeDelays.length).toBeGreaterThanOrEqual(10);
      expect(p95DelayMs).toBeLessThan(250);
      expect(maxProbeDelayMs).toBeLessThan(1_000);

      sess.complete(turnId, ['i1']);
      await lane.whenIdle();
      await lane.close();

      // Concurrent multi-lane burst with >=1.5ms sync work per event must still yield repeatedly (no cross-lane starvation).
      const busySync = (ms: number) => {
        const end = performance.now() + ms;
        while (performance.now() < end) {
          // simulate slow synchronous persistence/hook work
        }
      };
      const hA = new ManualHarness();
      const hB = new ManualHarness();
      const laneA = new Lane({
        sessionKey: 's_multi_a',
        harness: hA,
        hub,
        policy: policy(),
        thinkingHeadline: null,
        onHarnessEvent: () => busySync(1.5),
      });
      const laneB = new Lane({
        sessionKey: 's_multi_b',
        harness: hB,
        hub,
        policy: policy(),
        thinkingHeadline: null,
        onHarnessEvent: () => busySync(1.5),
      });
      await laneA.command({ type: 'input', sessionKey: 's_multi_a', input: input('go-a', { id: 'ia' }), mode: 'queue' });
      await laneB.command({ type: 'input', sessionKey: 's_multi_b', input: input('go-b', { id: 'ib' }), mode: 'queue' });
      await until(() => hA.session?.starts.length === 1 && hB.session?.starts.length === 1);
      const tA = hA.session!.starts[0]!.turnId;
      const tB = hB.session!.starts[0]!.turnId;
      for (let k = 0; k < 80; k++) {
        hA.session!.push({ t: 'notice', code: 'other', message: `a-${k}` }, { turnId: tA, durability: 'durable' });
        hB.session!.push({ t: 'notice', code: 'other', message: `b-${k}` }, { turnId: tB, durability: 'durable' });
      }
      const multiDelays: number[] = [];
      let multiSampling = true;
      const multiSampler = (async () => {
        while (multiSampling) {
          const t0 = performance.now();
          await new Promise<void>((r) => setTimeout(r, 0));
          multiDelays.push(performance.now() - t0);
        }
      })();
      await until(() => log.head('s_multi_a') >= 82 && log.head('s_multi_b') >= 82, 10_000);
      multiSampling = false;
      await multiSampler;
      expect(multiDelays.length).toBeGreaterThanOrEqual(5);
      expect(Math.max(...multiDelays)).toBeLessThan(200);
      hA.session!.complete(tA, ['ia']);
      hB.session!.complete(tB, ['ib']);
      await Promise.all([laneA.whenIdle(), laneB.whenIdle()]);
      await Promise.all([laneA.close(), laneB.close()]);
      log.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 20_000);
});
