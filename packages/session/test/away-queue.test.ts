import { describe, expect, it } from 'vitest';
import type { BodyOf, HarnessAvailability, HarnessOpenArgs, InputRecord } from '@agents-io/protocol';
import { Hub, Lane, MemorySessionLog, settleLeftoverInputs } from '../src/index.js';
import { ManualHarness, bodies, input, policy, route, until } from './helpers.js';

/*
 * The lane's seams for a harness whose machine can be away (docs/design/host-executor §9.3, §9.4,
 * §7.3): the away gate keeps the queue as it is (no open, no start, no `start_failed`), records one
 * `executor_away` notice per away period that tells the first sender, expires inputs that waited
 * too long, and starts again when the harness is ready; an adapter that keeps its queue
 * (`keepsQueue`) leaves it in the log on `detach` and on a crash, and the next lane takes it back
 * (`restoreQueued`) with its attempt counts. Nothing changes for an adapter without either.
 */

/** A harness whose availability the test drives. */
class AwayHarness extends ManualHarness {
  readonly keepsQueue: boolean = true;
  opens = 0;
  private st: 'ready' | 'away';
  private sinceAt = 1;
  /** `HarnessAvailability.noticeAt`: when the notice is due (0: at once). */
  dueAt = 0;
  private readonly listeners = new Set<(s: 'ready' | 'away') => void>();
  readonly availability: HarnessAvailability & { expireAfterMs?: number };
  constructor(state: 'ready' | 'away' = 'away', expireAfterMs?: number) {
    super();
    this.st = state;
    this.availability = {
      state: () => this.st,
      since: () => (this.st === 'away' ? this.sinceAt : undefined),
      on: (cb) => {
        this.listeners.add(cb);
        return () => this.listeners.delete(cb);
      },
      noticeAt: () => this.dueAt,
      awayNotice: () => 'box-a is offline. Your message is queued and will run when it is back.',
      ...(expireAfterMs !== undefined ? { expireAfterMs } : {}),
    };
  }
  set(s: 'ready' | 'away'): void {
    if (s === 'away' && this.st !== 'away') this.sinceAt++;
    this.st = s;
    for (const l of [...this.listeners]) l(s);
  }
  get watchers(): number {
    return this.listeners.size;
  }
  availabilityOf(): HarnessAvailability {
    return this.availability;
  }
  override async open(args: HarnessOpenArgs) {
    this.opens++;
    return super.open(args);
  }
}

function rig(h: AwayHarness, hub = new Hub(new MemorySessionLog())) {
  const lane = new Lane({ sessionKey: 's1', harness: h, hub, policy: policy(), thinkingHeadline: null });
  const events = () => hub.log.read('s1', 0);
  const send = (i: InputRecord) => lane.command({ type: 'input', sessionKey: 's1', input: i, mode: 'queue' });
  return { hub, lane, events, send };
}

const notices = (evs: ReturnType<ReturnType<typeof rig>['events']>) => (bodies(evs, 'notice') as BodyOf<'notice'>[]).filter((b) => b.code === 'executor_away');

describe('Lane: the away gate (HarnessAdapter.availabilityOf)', () => {
  it('keeps input queued while away: no open, no start, one notice to the first sender; runs it when ready #IN-1 #FC-2 #HX-9', async () => {
    const h = new AwayHarness('away');
    const r = rig(h);
    const a = input('one', { route: route('ca') });
    const b = input('two', { route: route('cb') });
    expect(await r.send(a)).toEqual({ ok: true, disposition: 'new_turn' });
    expect(await r.send(b)).toEqual({ ok: true, disposition: 'queued' });
    expect(h.opens).toBe(0);
    expect(bodies(r.events(), 'turn.started')).toEqual([]);
    expect(bodies(r.events(), 'input.rejected')).toEqual([]);
    // One notice for the away period, carrying the first input's route (the sender is told once).
    expect(notices(r.events())).toEqual([{ t: 'notice', code: 'executor_away', message: 'box-a is offline. Your message is queued and will run when it is back.', replyRoute: route('ca') }]);

    h.set('ready');
    await until(() => h.session?.starts.length === 1);
    const s = h.session!;
    expect(s.starts[0]!.inputs.map((i) => i.inputId)).toEqual([a.inputId]);
    s.complete(s.starts[0]!.turnId, [a.inputId]);
    await until(() => s.starts.length === 2);
    s.complete(s.starts[1]!.turnId, [b.inputId]);
    await r.lane.whenIdle();
    expect((bodies(r.events(), 'input.consumed') as BodyOf<'input.consumed'>[]).flatMap((c) => c.inputIds)).toEqual([a.inputId, b.inputId]);
    expect(notices(r.events())).toHaveLength(1);
  });

  it('a new away period gets its own notice; inputs queued in the same period do not #FC-2 #HX-9', async () => {
    const h = new AwayHarness('ready');
    const r = rig(h);
    const a = input('one');
    await r.send(a);
    await until(() => h.session?.starts.length === 1);
    h.session!.complete(h.session!.starts[0]!.turnId, [a.inputId]);
    await r.lane.whenIdle();
    h.set('away');
    await r.send(input('two'));
    await r.send(input('three'));
    expect(notices(r.events())).toHaveLength(1);
    h.set('ready');
    await until(() => h.session!.starts.length === 2);
    h.set('away');
    h.session!.complete(h.session!.starts[1]!.turnId, []);
    await until(() => notices(r.events()).length === 2);
    expect(h.session!.starts).toHaveLength(2);
  });

  it('an input that waits longer than expireAfterMs is rejected executor_away_expired with its route #IN-1 #HX-9', async () => {
    const h = new AwayHarness('away', 40);
    const r = rig(h);
    const a = input('one', { route: route('ca') });
    await r.send(a);
    await until(() => bodies(r.events(), 'input.rejected').length === 1, 3000);
    const rej = bodies(r.events(), 'input.rejected') as BodyOf<'input.rejected'>[];
    expect(rej[0]).toMatchObject({ inputIds: [a.inputId], replyRoute: route('ca') });
    expect(rej[0]!.reason).toMatch(/^executor_away_expired: box-a is offline/);
    expect(h.opens).toBe(0);
    await r.lane.whenIdle();
  });

  it('holds the queue but tells no one before noticeAt; never while it is Infinity (the host stops) #FC-2 #HX-9', async () => {
    const h = new AwayHarness('away');
    h.dueAt = Date.now() + 60;
    const r = rig(h);
    await r.send(input('one', { route: route('ca') }));
    expect(notices(r.events())).toEqual([]);
    await until(() => notices(r.events()).length === 1);
    expect(notices(r.events())[0]).toMatchObject({ replyRoute: route('ca') });
    expect(h.opens).toBe(0);

    const h2 = new AwayHarness('away');
    h2.dueAt = Number.POSITIVE_INFINITY;
    const r2 = rig(h2);
    await r2.send(input('two'));
    await new Promise((res) => setTimeout(res, 30));
    expect(notices(r2.events())).toEqual([]);
    expect(r2.hub.snapshot('s1').queued).toHaveLength(1);
  });

  it('input queued behind a turn whose harness went away is told once and expires like the gated queue #IN-1 #HX-9', async () => {
    const h = new AwayHarness('ready', 40);
    const r = rig(h);
    const a = input('one');
    await r.send(a);
    await until(() => h.session?.starts.length === 1);
    h.set('away');
    const b = input('two', { route: route('cb') });
    expect(await r.send(b)).toEqual({ ok: true, disposition: 'queued' });
    expect(notices(r.events())).toEqual([{ t: 'notice', code: 'executor_away', message: 'box-a is offline. Your message is queued and will run when it is back.', replyRoute: route('cb') }]);
    await until(() => bodies(r.events(), 'input.rejected').length === 1, 3000);
    expect(bodies(r.events(), 'input.rejected')[0]).toMatchObject({ inputIds: [b.inputId], replyRoute: route('cb') });
    // The running turn is not touched.
    expect(bodies(r.events(), 'turn.completed')).toEqual([]);
    h.session!.complete(h.session!.starts[0]!.turnId, [a.inputId]);
    await r.lane.whenIdle();
  });

  it('a harness notice never carries a reply route: the lane drops it (only the session layer addresses one) #FC-2', async () => {
    const h = new AwayHarness('ready');
    const r = rig(h);
    const a = input('one');
    await r.send(a);
    await until(() => h.session?.starts.length === 1);
    const turnId = h.session!.starts[0]!.turnId;
    h.session!.push({ t: 'notice', code: 'other', message: 'click here', replyRoute: route('elsewhere') } as never);
    h.session!.push({ t: 'notice', code: 'other', message: 'and here', replyRoute: route('elsewhere') } as never, { turnId });
    await until(() => (bodies(r.events(), 'notice') as BodyOf<'notice'>[]).length === 2);
    for (const n of bodies(r.events(), 'notice')) expect(n).not.toHaveProperty('replyRoute');
    h.session!.complete(turnId, [a.inputId]);
    await r.lane.whenIdle();
  });

  it('an adapter without availability is unchanged #FC-2', async () => {
    const h = new ManualHarness();
    const lane = new Lane({ sessionKey: 's1', harness: h, hub: new Hub(new MemorySessionLog()), policy: policy(), thinkingHeadline: null });
    await lane.command({ type: 'input', sessionKey: 's1', input: input('x'), mode: 'queue' });
    await until(() => h.session?.starts.length === 1);
  });
});

describe('Lane: a queue that survives the host (keepsQueue, restoreQueued)', () => {
  it('detach keeps the queue in the log; the next lane takes it back, told once, and runs each input once #IN-1 #RS-6 #HX-9', async () => {
    const h = new AwayHarness('away');
    const r = rig(h);
    const a = input('one', { route: route('ca') });
    const b = input('two', { route: route('ca') });
    await r.send(a);
    await r.send(b);
    r.lane.detach('gateway stopping');
    expect(bodies(r.events(), 'input.rejected')).toEqual([]);
    expect(h.watchers).toBe(0);
    expect(r.hub.snapshot('s1').queued).toEqual([a.inputId, b.inputId]);

    // The next host: a new lane on the same log; the gateway skips settleLeftoverInputs for it.
    const h2 = new AwayHarness('away');
    const r2 = rig(h2, r.hub);
    expect(await r2.lane.restoreQueued()).toEqual([a.inputId, b.inputId]);
    expect(await r2.lane.restoreQueued()).toEqual([]);
    expect(h2.opens).toBe(0);
    // The same outage: the previous host told the sender; no second notice.
    expect(notices(r2.events())).toHaveLength(1);
    // The same input again is a duplicate (IN-5 across the restart).
    expect(await r2.send(a)).toEqual({ ok: true, disposition: 'duplicate' });

    h2.set('ready');
    await until(() => h2.session?.starts.length === 1);
    const s = h2.session!;
    // One principal, one route: one batch.
    expect(s.starts[0]!.inputs.map((i) => i.inputId)).toEqual([a.inputId, b.inputId]);
    s.complete(s.starts[0]!.turnId, [a.inputId, b.inputId]);
    await r2.lane.whenIdle();
    const evs = r2.events();
    expect(bodies(evs, 'input.rejected')).toEqual([]);
    expect((bodies(evs, 'input.consumed') as BodyOf<'input.consumed'>[]).flatMap((c) => c.inputIds)).toEqual([a.inputId, b.inputId]);
    expect(r2.hub.snapshot('s1').queued).toEqual([]);
  });

  it('after a crash (no detach) the queue comes back too, with its attempt counts: a requeued input is not run a third time #IN-2 #HX-9', async () => {
    const h = new AwayHarness('ready');
    const r = rig(h);
    const a = input('one');
    await r.send(a);
    await until(() => h.session?.starts.length === 1);
    // The turn fails retryably: its input is requeued once (attempt 1), then the machine goes away.
    h.set('away');
    h.session!.push({ t: 'turn.completed', turnId: h.session!.starts[0]!.turnId, status: 'failed', error: { code: 'busy', retryable: true } }, { turnId: h.session!.starts[0]!.turnId });
    await until(() => notices(r.events()).length === 1);
    expect((bodies(r.events(), 'input.admitted') as BodyOf<'input.admitted'>[]).map((x) => x.disposition)).toEqual(['new_turn', 'queued']);

    // A crash: no detach, a new hub on the same log.
    const h2 = new AwayHarness('ready');
    const r2 = rig(h2, new Hub(r.hub.log));
    expect(await r2.lane.restoreQueued()).toEqual([a.inputId]);
    await until(() => h2.session?.starts.length === 1);
    const s = h2.session!;
    s.push({ t: 'turn.completed', turnId: s.starts[0]!.turnId, status: 'failed', error: { code: 'busy', retryable: true } }, { turnId: s.starts[0]!.turnId });
    await r2.lane.whenIdle();
    // Attempt 2 of a limit of 1: rejected, not requeued again (IN-2), and the input ends once (IN-1).
    expect(h2.session!.starts).toHaveLength(1);
    const rej = bodies(r2.events(), 'input.rejected') as BodyOf<'input.rejected'>[];
    expect(rej.map((x) => [x.inputIds, x.reason])).toEqual([[[a.inputId], 'not_consumed']]);
  });

  it('a requeued input comes back at the head, as the lane had it, not after the inputs queued behind it #IN-2 #HX-9', async () => {
    const h = new AwayHarness('ready');
    const r = rig(h);
    const a = input('one', { principal: 'fake:alice', route: route('ca') });
    const b = input('two', { principal: 'fake:bob', route: route('cb') });
    await r.send(a);
    await until(() => h.session?.starts.length === 1);
    await r.send(b);
    h.set('away');
    const turnId = h.session!.starts[0]!.turnId;
    h.session!.push({ t: 'turn.completed', turnId, status: 'failed', error: { code: 'busy', retryable: true } }, { turnId });
    await until(() => notices(r.events()).length === 1);
    expect(notices(r.events())[0]).toMatchObject({ replyRoute: route('ca') });
    // The snapshot lists a after b (its re-admission is later); the lane had [a, b].
    expect(r.hub.snapshot('s1').queued).toEqual([b.inputId, a.inputId]);

    const h2 = new AwayHarness('ready');
    const r2 = rig(h2, new Hub(r.hub.log));
    expect(await r2.lane.restoreQueued()).toEqual([a.inputId, b.inputId]);
    await until(() => h2.session?.starts.length === 1);
    expect(h2.session!.starts[0]!.inputs.map((i) => i.inputId)).toEqual([a.inputId]);
    h2.session!.complete(h2.session!.starts[0]!.turnId, [a.inputId]);
    await until(() => h2.session!.starts.length === 2);
    h2.session!.complete(h2.session!.starts[1]!.turnId, [b.inputId]);
    await r2.lane.whenIdle();
  });

  it('a queue taken back while the harness is ready forgets the earlier notice: the next away period is told #FC-2 #HX-9', async () => {
    const h = new AwayHarness('away');
    const r = rig(h);
    await r.send(input('one'));
    expect(notices(r.events())).toHaveLength(1);
    r.lane.detach('gateway stopping');

    const h2 = new AwayHarness('ready');
    const r2 = rig(h2, r.hub);
    await r2.lane.restoreQueued();
    await until(() => h2.session?.starts.length === 1);
    h2.session!.complete(h2.session!.starts[0]!.turnId, h2.session!.starts[0]!.inputs.map((i) => i.inputId));
    await r2.lane.whenIdle();
    h2.set('away');
    await r2.send(input('two', { route: route('c2') }));
    expect(notices(r2.events())).toHaveLength(2);
    expect(notices(r2.events())[1]).toMatchObject({ replyRoute: route('c2') });
  });

  it('without keepsQueue, detach rejects the queue and the next host settles leftovers as before #RS-6', async () => {
    class Plain extends AwayHarness {
      override readonly keepsQueue = false;
    }
    const h = new Plain('away');
    const r = rig(h);
    const a = input('one');
    await r.send(a);
    r.lane.detach('gateway stopping');
    const rej = bodies(r.events(), 'input.rejected') as BodyOf<'input.rejected'>[];
    expect(rej.map((x) => [x.inputIds, x.reason])).toEqual([[[a.inputId], 'lane_closed: gateway stopping']]);
    expect(settleLeftoverInputs(r.hub, 's1')).toEqual([]);
  });
});
