import { describe, expect, it } from 'vitest';
import type { BodyOf, Decision, HarnessAdapter, HarnessEvent, HarnessOpenArgs, InputRecord, RunSpec } from '@agents-io/protocol';
import { Hub, Lane, SqliteSessionLog, type LaneOptions } from '../src/index.js';
import { ManualHarness, ManualSession, bodies, input, policy, until } from './helpers.js';

/*
 * The lane's generic seams for an adapter that dispatches by recording (docs/design/host-executor
 * §6.2, §6.3, §12.2): `dispatch: 'durable'` + `prepareTurn` commit with the lane's own
 * `turn.started`; once that committed, a failed start ends the turn; an event carrying `src`
 * commits all its rows or none, with `src` in its own row. Without either, nothing changes.
 */

/** A durable-dispatch session: `prepareTurn` writes an outbox row in the log's own database. */
class DurableSession extends ManualSession {
  readonly prepared: { turnId: string; inTx: boolean }[] = [];
  readonly preparedResponds: { requestId: string; decision: Decision; inTx: boolean }[] = [];
  readonly ackedDropped: string[] = [];
  failPrepare = false;
  failPrepareRespond = false;
  failStart = 0;
  preSend = false;
  constructor(
    args: HarnessOpenArgs,
    private readonly log: SqliteSessionLog,
  ) {
    super(args);
  }
  prepareTurn(turnId: string, _inputs: InputRecord[], _run?: RunSpec): void {
    this.prepared.push({ turnId, inTx: this.log.db.isTransaction });
    this.log.db.prepare('INSERT INTO outbox (turn_id) VALUES (?)').run(turnId);
    if (this.failPrepare) throw new Error('outbox full');
  }
  prepareRespond(requestId: string, decision: Decision): void {
    this.preparedResponds.push({ requestId, decision, inTx: this.log.db.isTransaction });
    this.log.db.prepare('INSERT INTO respond_outbox (request_id, decision_json) VALUES (?, ?)').run(requestId, JSON.stringify(decision));
    if (this.failPrepareRespond) throw new Error('respond outbox full');
  }
  override async startTurn(turnId: string, inputs: InputRecord[], run?: RunSpec): Promise<void> {
    this.starts.push({ turnId, inputs, ...(run ? { run } : {}) });
    if (this.failStart > 0) {
      this.failStart--;
      throw this.preSend ? Object.assign(new Error('sender gone'), { preSend: true }) : new Error('sender gone');
    }
    // Durable: the harness's own `turn.started` never reaches the lane (the proxy drops it).
  }
  ackDropped(src: string): void {
    this.ackedDropped.push(src);
  }
}

class DurableHarness extends ManualHarness {
  readonly dispatch = 'durable' as const;
  declare session: DurableSession | undefined;
  constructor(private readonly log: SqliteSessionLog) {
    super();
  }
  override async open(args: HarnessOpenArgs) {
    this.session = new DurableSession(args, this.log);
    return this.session;
  }
}

function rig(o: Partial<Omit<LaneOptions, 'harness'>> & { harness?: (log: SqliteSessionLog) => HarnessAdapter } = {}) {
  const log = new SqliteSessionLog();
  log.db.exec('CREATE TABLE outbox (turn_id TEXT PRIMARY KEY); CREATE TABLE respond_outbox (request_id TEXT PRIMARY KEY, decision_json TEXT NOT NULL)');
  const hub = new Hub(log);
  const { harness, ...rest } = o;
  const h = harness ? harness(log) : new DurableHarness(log);
  const lane = new Lane({ sessionKey: 's1', harness: h, hub, policy: policy(), thinkingHeadline: null, ...rest });
  const events = () => log.read('s1', 0);
  const outbox = () => (log.db.prepare('SELECT turn_id FROM outbox').all() as { turn_id: string }[]).map((r) => r.turn_id);
  const respondOutbox = () =>
    (log.db.prepare('SELECT request_id, decision_json FROM respond_outbox').all() as { request_id: string; decision_json: string }[]).map((r) => ({
      requestId: r.request_id,
      decision: JSON.parse(r.decision_json) as Decision,
    }));
  const send = (i: InputRecord) => lane.command({ type: 'input', sessionKey: 's1', input: i, mode: 'queue' });
  return { log, hub, lane, harness: h, events, outbox, respondOutbox, send };
}

const ev = (body: HarnessEvent['body'], extra: Partial<HarnessEvent> = {}): HarnessEvent => ({ ts: Date.now(), level: 'primary', audience: 'status', durability: 'durable', ...extra, body });

describe('Lane: durable dispatch (dispatch: "durable" + prepareTurn)', () => {
  it('writes turn.started and the dispatch in one transaction, then runs the turn to its end #IN-1 #HX-8', async () => {
    const r = rig();
    const h = r.harness as DurableHarness;
    const i = input('hello');
    await r.send(i);
    await until(() => h.session?.starts.length === 1);
    const s = h.session!;
    const turnId = s.starts[0]!.turnId;
    expect(s.prepared).toEqual([{ turnId, inTx: true }]);
    expect(r.outbox()).toEqual([turnId]);
    const started = bodies(r.events(), 'turn.started') as BodyOf<'turn.started'>[];
    expect(started).toHaveLength(1);
    expect(started[0]).toMatchObject({ turnId, inputIds: [i.inputId], initiator: 'host', owner: 'fake:alice', run: { harness: 'fake' } });
    expect(r.events().at(-1)!.body).toEqual({ t: 'session.state', state: 'running' });

    s.complete(turnId, [i.inputId]);
    await r.lane.whenIdle();
    expect(bodies(r.events()).map((b) => b.t)).toEqual(['input.admitted', 'turn.started', 'session.state', 'input.consumed', 'turn.completed', 'session.state']);
  });

  it('a throw in prepareTurn rolls back turn.started and the row: the inputs are rejected as before #IN-1 #HX-8', async () => {
    const r = rig();
    const h = r.harness as DurableHarness;
    const orig = h.open.bind(h);
    h.open = async (args) => {
      const s = await orig(args);
      s.failPrepare = true;
      return s;
    };
    const i = input('hello');
    await r.send(i);
    await r.lane.whenIdle();
    expect(r.outbox()).toEqual([]);
    expect(bodies(r.events(), 'turn.started')).toEqual([]);
    expect(h.session!.starts).toEqual([]);
    const rej = bodies(r.events(), 'input.rejected') as BodyOf<'input.rejected'>[];
    expect(rej).toHaveLength(1);
    expect(rej[0]!.inputIds).toEqual([i.inputId]);
    expect(rej[0]!.reason).toMatch(/^start_failed: outbox full/);
  });

  it('a start that fails after turn.started committed ends the turn failed{start_failed, retryable}; requeued once, then rejected #IN-1 #IN-2 #HX-8', async () => {
    const r = rig();
    const h = r.harness as DurableHarness;
    const orig = h.open.bind(h);
    h.open = async (args) => {
      const s = await orig(args);
      s.failStart = 2;
      s.preSend = true;
      return s;
    };
    const i = input('hello');
    await r.send(i);
    await r.lane.whenIdle();
    const evs = r.events();
    const started = bodies(evs, 'turn.started') as BodyOf<'turn.started'>[];
    const done = bodies(evs, 'turn.completed') as BodyOf<'turn.completed'>[];
    expect(started).toHaveLength(2);
    expect(done.map((d) => [d.turnId, d.status, d.error?.code, d.error?.retryable])).toEqual([
      [started[0]!.turnId, 'failed', 'start_failed', true],
      [started[1]!.turnId, 'failed', 'start_failed', true],
    ]);
    // The first end requeues the input once (IN-2); the second rejects it: one terminal state (IN-1).
    const admitted = bodies(evs, 'input.admitted') as BodyOf<'input.admitted'>[];
    expect(admitted.map((b) => b.disposition)).toEqual(['new_turn', 'queued']);
    // Requeue admission persists full InputRecord for crash-safe restart recovery.
    expect(admitted[1]!.input).toMatchObject({ inputId: i.inputId });
    const rej = bodies(evs, 'input.rejected') as BodyOf<'input.rejected'>[];
    expect(rej.map((b) => [b.inputIds, b.reason])).toEqual([[[i.inputId], 'not_consumed']]);
    expect(evs.at(-1)!.body).toEqual({ t: 'session.state', state: 'idle' });
  });

  it('a start that throws without preSend after turn.started committed settles ambiguous (non-retryable) without requeuing #IN-1 #HX-8', async () => {
    const r = rig();
    const h = r.harness as DurableHarness;
    const orig = h.open.bind(h);
    h.open = async (args) => {
      const s = await orig(args);
      s.failStart = 1;
      s.preSend = false;
      return s;
    };
    const i = input('hello');
    await r.send(i);
    await r.lane.whenIdle();
    const evs = r.events();
    const started = bodies(evs, 'turn.started') as BodyOf<'turn.started'>[];
    const done = bodies(evs, 'turn.completed') as BodyOf<'turn.completed'>[];
    expect(started).toHaveLength(1);
    expect(h.session!.starts).toHaveLength(1);
    expect(done.map((d) => [d.turnId, d.status, d.error?.code, d.error?.retryable])).toEqual([
      [started[0]!.turnId, 'ambiguous', 'start_failed', false],
    ]);
    expect(bodies(evs, 'input.rejected')).toEqual([{ t: 'input.rejected', inputIds: [i.inputId], reason: 'ambiguous' }]);
  });

  it('a non-durable adapter never calls prepareTurn, commits turn.started before startTurn, and drops duplicate harness turn.started #IN-1', async () => {
    // The same session class, under an adapter that does not declare `dispatch: 'durable'`.
    class Plain extends ManualHarness {
      session2: DurableSession | undefined;
      constructor(private readonly log: SqliteSessionLog) {
        super();
      }
      override async open(args: HarnessOpenArgs) {
        const s = new DurableSession(args, this.log);
        s.failStart = 1;
        // As a dispatching harness does: its own turn.started once it accepted the turn.
        const start = s.startTurn.bind(s);
        s.startTurn = async (turnId, inputs, run) => {
          await start(turnId, inputs, run);
          s.push({ t: 'turn.started', turnId, inputIds: inputs.map((x) => x.inputId), replyRoute: inputs[0]?.replyRoute ?? null, run: run ?? args.run }, { turnId });
        };
        this.session2 = s;
        return s;
      }
    }
    const r = rig({ harness: (log) => new Plain(log) });
    const p = r.harness as Plain;
    const a = input('first', { id: 'a' });
    await r.send(a);
    await r.lane.whenIdle();
    expect(p.session2!.prepared).toEqual([]);
    expect(bodies(r.events()).map((b) => b.t)).toEqual(['input.admitted', 'turn.started', 'session.state', 'turn.completed', 'input.rejected', 'session.state']);
    expect(bodies(r.events(), 'turn.completed')[0]).toMatchObject({ status: 'ambiguous', error: { code: 'start_failed', retryable: false } });
    expect((bodies(r.events(), 'input.rejected')[0] as BodyOf<'input.rejected'>).reason).toBe('ambiguous');

    const b = input('second', { id: 'b' });
    await r.send(b);
    await until(() => bodies(r.events(), 'turn.started').length === 2);
    const turnId = p.session2!.starts[1]!.turnId;
    p.session2!.complete(turnId, ['b']);
    await r.lane.whenIdle();
    expect(p.session2!.prepared).toEqual([]);
    expect(r.outbox()).toEqual([]);
    // Duplicate harness turn.started for `b` was dropped: only two turn.started events total.
    expect(bodies(r.events(), 'turn.started')).toHaveLength(2);
    expect(bodies(r.events()).map((x) => x.t)).toEqual([
      'input.admitted',
      'turn.started',
      'session.state',
      'turn.completed',
      'input.rejected',
      'session.state',
      'input.admitted',
      'turn.started',
      'session.state',
      'input.consumed',
      'turn.completed',
      'session.state',
    ]);
  });
});

describe('Lane: one transaction per event that carries src', () => {
  async function running(o: Partial<Omit<LaneOptions, 'harness'>> = {}) {
    const r = rig(o);
    const h = r.harness as DurableHarness;
    const i = input('hello');
    await r.send(i);
    await until(() => h.session?.starts.length === 1);
    return { ...r, s: h.session!, turnId: h.session!.starts[0]!.turnId, i };
  }

  it('keeps the dispatched turn active across older turn replay #HX-7', async () => {
    const { lane, log, hub, s: session, turnId, i: record, events } = await running();
    const snapshot = () => hub.snapshot('s1');
    const start = log.laneContext('s1').turnStart;
    let idle = false;
    const waiter = lane.whenIdle().then(() => {
      idle = true;
    });
    const replay = { turnId: 'o:a', ts: 1, src: 'j1:b1:1' };
    session.push({ t: 'turn.started', turnId: replay.turnId, inputIds: [], replyRoute: null, initiator: 'foreign' }, replay);
    await until(() => bodies(events(), 'turn.started').length === 2);
    expect(lane.activeTurn()?.turnId).toBe(turnId);
    expect.soft(snapshot().turn?.turnId).toBe(turnId);
    session.push({ t: 'text.snapshot', text: 'old', final: true }, { ...replay, audience: 'answer', ts: 2, src: 'j1:b1:2' });
    session.push({ t: 'turn.completed', turnId: replay.turnId, status: 'completed' }, { ...replay, ts: 3, src: 'j1:b1:3' });
    session.push({ t: 'input.consumed', turnId, inputIds: [record.inputId] }, { turnId, src: 'j1:b1:4' });
    session.push({ t: 'text.delta', stream: 'answer', delta: 'new' }, { turnId, audience: 'answer', src: 'j1:b1:5' });
    session.push({ t: 'item.started', item: { itemId: 'tool', type: 'command', title: 'tool', status: 'running' } }, { turnId, src: 'j1:b1:6' });
    await until(() => bodies(events(), 'item.started').length === 1);
    expect(events().filter((event) => event.turnId === replay.turnId).map((event) => event.ts)).toEqual([1, 2, 3]);
    expect(log.turnStatus('s1', replay.turnId)?.status).toBe('completed');
    expect.soft(log.laneContext('s1').turnStart).toEqual(start);
    expect.soft(snapshot()).toMatchObject({ state: 'running', turn: { turnId }, attention: { state: 'working', turnId }, partialText: 'new', activeItems: [{ itemId: 'tool' }] });
    expect(idle).toBe(false);
    session.push({ t: 'turn.completed', turnId, status: 'failed' }, { src: 'j1:b1:7' });
    await waiter;
    expect(log.laneContext('s1').turnStart).toBeNull();
    expect(snapshot()).toMatchObject({ state: 'idle', turn: null, attention: { state: 'failed' }, activeItems: [] });
    expect(lane.activeTurn()).toBeUndefined();
  });

  it('writes src into the event row, the lane-rebuilt turn.completed included #HX-7', async () => {
    const r = await running();
    r.s.q.push(ev({ t: 'item.completed', item: { itemId: 'm1', type: 'agent_message', status: 'completed', title: 'answer' } }, { turnId: r.turnId, src: 'j1:b1:1' }));
    r.s.q.push(ev({ t: 'input.consumed', turnId: r.turnId, inputIds: [r.i.inputId] }, { turnId: r.turnId, src: 'j1:b1:2' }));
    r.s.q.push(ev({ t: 'turn.completed', turnId: r.turnId, status: 'completed' }, { turnId: r.turnId, src: 'j1:b1:3' }));
    await until(() => bodies(r.events(), 'turn.completed').length === 1);
    await r.lane.whenIdle();
    const srcs = r.events().filter((e) => e.src !== undefined).map((e) => [e.body.t, e.src]);
    expect(srcs).toEqual([
      ['item.completed', 'j1:b1:1'],
      ['input.consumed', 'j1:b1:2'],
      ['turn.completed', 'j1:b1:3'],
    ]);
  });

  it('a failure while handling a src event rolls back all its rows; without src the rows written so far stay (as before) #HX-7', async () => {
    let fail = true;
    const onTurnCompleted = () => {
      if (fail) {
        fail = false;
        throw new Error('hook failed');
      }
    };
    // With src: the turn.completed row (written before the hook) is rolled back with the rest.
    const a = await running({ onTurnCompleted });
    a.s.q.push(ev({ t: 'input.consumed', turnId: a.turnId, inputIds: [a.i.inputId] }, { turnId: a.turnId }));
    a.s.q.push(ev({ t: 'turn.completed', turnId: a.turnId, status: 'completed' }, { turnId: a.turnId, src: 'j1:b1:1' }));
    await until(() => bodies(a.events(), 'notice').length === 1);
    expect(bodies(a.events(), 'turn.completed')).toEqual([]);
    expect((bodies(a.events(), 'notice')[0] as BodyOf<'notice'>).message).toMatch(/handling harness event turn.completed failed: hook failed/);
    // The cursor did not move: the adapter replays it, and this time it applies once.
    a.s.q.push(ev({ t: 'turn.completed', turnId: a.turnId, status: 'completed' }, { turnId: a.turnId, src: 'j1:b1:1' }));
    await until(() => bodies(a.events(), 'turn.completed').length === 1);
    await a.lane.whenIdle();
    expect(a.events().filter((e) => e.src === 'j1:b1:1').map((e) => e.body.t)).toEqual(['turn.completed']);
    expect(bodies(a.events(), 'input.rejected')).toEqual([]);

    // Without src: today's behaviour, the row before the throw stays.
    fail = true;
    const b = await running({ onTurnCompleted });
    b.s.q.push(ev({ t: 'input.consumed', turnId: b.turnId, inputIds: [b.i.inputId] }, { turnId: b.turnId }));
    b.s.q.push(ev({ t: 'turn.completed', turnId: b.turnId, status: 'completed' }, { turnId: b.turnId }));
    await until(() => bodies(b.events(), 'notice').length === 1);
    expect(bodies(b.events(), 'turn.completed')).toHaveLength(1);
  });

  it('writes request.resolved and prepareRespond in one transaction (including secret question answer and allowSessionAs translation) #HX-11 #RQ-1', async () => {
    const r = rig({
      policy: policy({
        resolve: async () => ({ kind: 'human', principals: ['owner'], routes: [], allowSessionAs: 'allow_once' }),
      }),
    });
    const h = r.harness as DurableHarness;
    const i = input('ask');
    await r.send(i);
    await until(() => h.session?.starts.length === 1);
    const s = h.session!;
    const turnId = s.starts[0]!.turnId;

    // 1. Approval with allowSessionAs: 'allow_once': log keeps allow_session, prepareRespond receives allow_once atomically in the same transaction.
    s.q.push(
      ev(
        {
          t: 'request.opened',
          requestId: 'req_a',
          kind: 'tool_approval',
          title: 'Run tool',
          allowedDecisions: ['allow_once', 'allow_session', 'deny'],
          allowAlways: true,
        },
        { turnId, audience: 'approval' },
      ),
    );
    await until(() => bodies(r.events(), 'request.opened').length === 1);
    const resA = await r.lane.command({
      type: 'resolve',
      sessionKey: 's1',
      requestId: 'req_a',
      decision: { kind: 'allow_session' },
      origin: { kind: 'human', principal: { id: 'owner', labels: ['owner'] }, adapter: 'cli' },
    });
    expect(resA).toEqual({ ok: true });
    expect(s.preparedResponds[0]).toEqual({ requestId: 'req_a', decision: { kind: 'allow_once' }, inTx: true });
    expect(bodies(r.events(), 'request.resolved')[0]).toMatchObject({ requestId: 'req_a', decision: { kind: 'allow_session' } });
    expect(r.respondOutbox()[0]).toEqual({ requestId: 'req_a', decision: { kind: 'allow_once' } });

    // 2. Secret question: log redacts decision to null, while prepareRespond atomically receives the full answer for the harness.
    s.q.push(
      ev(
        {
          t: 'request.opened',
          requestId: 'req_s',
          kind: 'question',
          title: 'Secret token',
          questions: [{ id: 'tok', text: 'Token?', secret: true }],
          allowedDecisions: ['answer', 'deny'],
          allowAlways: false,
        },
        { turnId, audience: 'approval' },
      ),
    );
    await until(() => bodies(r.events(), 'request.opened').length === 2);
    const resS = await r.lane.command({
      type: 'resolve',
      sessionKey: 's1',
      requestId: 'req_s',
      decision: { kind: 'answer', answers: { tok: 'super-secret' } },
      origin: { kind: 'human', principal: { id: 'owner', labels: ['owner'] }, adapter: 'cli' },
    });
    expect(resS).toEqual({ ok: true });
    expect(s.preparedResponds[1]).toEqual({ requestId: 'req_s', decision: { kind: 'answer', answers: { tok: 'super-secret' } }, inTx: true });
    expect(bodies(r.events(), 'request.resolved')[1]).toMatchObject({ requestId: 'req_s', decision: null });
    expect(r.respondOutbox()[1]).toEqual({ requestId: 'req_s', decision: { kind: 'answer', answers: { tok: 'super-secret' } } });

    // 3. If prepareRespond throws, Hub.batch rolls back both request.resolved and the outbox row.
    s.q.push(
      ev(
        {
          t: 'request.opened',
          requestId: 'req_fail',
          kind: 'tool_approval',
          title: 'Will fail tx',
          allowedDecisions: ['allow_once', 'deny'],
          allowAlways: false,
        },
        { turnId, audience: 'approval' },
      ),
    );
    await until(() => bodies(r.events(), 'request.opened').length === 3);
    s.failPrepareRespond = true;
    await expect(
      r.lane.command({
        type: 'resolve',
        sessionKey: 's1',
        requestId: 'req_fail',
        decision: { kind: 'allow_once' },
        origin: { kind: 'human', principal: { id: 'owner', labels: ['owner'] }, adapter: 'cli' },
      }),
    ).rejects.toThrow(/respond outbox full/);
    expect(bodies(r.events(), 'request.resolved').some((b) => (b as BodyOf<'request.resolved'>).requestId === 'req_fail')).toBe(false);
    expect(r.respondOutbox().some((x) => x.requestId === 'req_fail')).toBe(false);
    // In-memory state stayed intact after rollback, so retrying resolve succeeds.
    s.failPrepareRespond = false;
    const retried = await r.lane.command({
      type: 'resolve',
      sessionKey: 's1',
      requestId: 'req_fail',
      decision: { kind: 'allow_once' },
      origin: { kind: 'human', principal: { id: 'owner', labels: ['owner'] }, adapter: 'cli' },
    });
    expect(retried).toEqual({ ok: true });
    expect(bodies(r.events(), 'request.resolved').some((b) => (b as BodyOf<'request.resolved'>).requestId === 'req_fail')).toBe(true);
    expect(r.respondOutbox().some((x) => x.requestId === 'req_fail')).toBe(true);
  });

  it('calls ackDropped(src) for cleanly absorbed non-logged events (session.state idle, duplicate turn.started), but never when a log write throws #HX-7', async () => {
    const r = rig();
    const h = r.harness as DurableHarness;
    const i = input('hello');
    await r.send(i);
    await until(() => h.session?.starts.length === 1);
    const s = h.session!;
    const turnId = s.starts[0]!.turnId;

    // Duplicate turn.started for an already-logged turn and non-logged session.state: idle both call ackDropped.
    s.q.push(ev({ t: 'turn.started', turnId, inputIds: [i.inputId], replyRoute: null }, { turnId, src: 'exec:j:b:1' }));
    s.q.push(ev({ t: 'session.state', state: 'idle' }, { src: 'exec:j:b:2' }));
    // Normal logged event does NOT call ackDropped.
    s.q.push(ev({ t: 'notice', code: 'other', message: 'logged' }, { src: 'exec:j:b:3' }));
    await until(() => r.events().some((e) => e.src === 'exec:j:b:3'));
    expect(s.ackedDropped).toEqual(['exec:j:b:1', 'exec:j:b:2']);

    // Failed log write throws out of handleEvent: must NOT call ackDropped.
    const origAppend = r.hub.append.bind(r.hub);
    let failOnce = true;
    r.hub.append = ((key, draft) => {
      if (failOnce && draft.src === 'exec:j:b:4') {
        failOnce = false;
        throw new Error('disk full');
      }
      return origAppend(key, draft);
    }) as typeof r.hub.append;
    s.q.push(ev({ t: 'notice', code: 'other', message: 'will-fail' }, { src: 'exec:j:b:4' }));
    await until(() => r.events().some((e) => e.body.t === 'notice' && e.body.message.includes('disk full')));
    expect(s.ackedDropped).toEqual(['exec:j:b:1', 'exec:j:b:2']);

    s.complete(turnId, [i.inputId]);
    await r.lane.whenIdle();
  });
});
