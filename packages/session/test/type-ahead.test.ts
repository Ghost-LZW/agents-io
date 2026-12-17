import { describe, expect, it, vi } from 'vitest';
import type { BodyOf, HarnessAvailability, HarnessOpenArgs, InputRecord, RunSpec, SessionEvent } from '@agents-io/protocol';
import { Hub, Lane, MemorySessionLog } from '../src/index.js';
import { ManualHarness, ManualSession, bodies, draft, input, origin, policy, setup, until } from './helpers.js';

/*
 * IN-11: a terminal that takes a message typed while the agent works (`ObserveDeclaration.typeAhead`,
 * Claude Code) gets it at once, into the turn running there, instead of the queue holding it until
 * that turn ends (IN-10). The executor types nothing while its pane shows a menu, a permission
 * prompt or a question: then the message waits in the queue as before, and goes when the terminal
 * is back at its input. A terminal without the declaration holds the queue as before.
 */

/** Like a remote executor: a turn's events come from the terminal, never from `startTurn` itself. */
class PaneSession extends ManualSession {
  override async startTurn(turnId: string, inputs: InputRecord[], run?: RunSpec) {
    this.starts.push({ turnId, inputs, ...(run ? { run } : {}) });
  }
}
class PaneHarness extends ManualHarness {
  override async open(args: HarnessOpenArgs) {
    this.session = new PaneSession(args);
    return this.session;
  }
}

const decl = (typeAhead: boolean) => ({
  input: 'pane',
  answers: 'screen',
  interrupt: 'keys',
  fidelity: 'transcript',
  where: 'herdr w1:p9',
  note: 'messages are typed into herdr w1:p9 as you',
  ...(typeAhead ? { typeAhead: true } : {}),
});
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const refusal = { code: 'agent_blocked', retryable: true, message: 'herdr w1:p9: it is asking a question in its terminal' };

/** An observed Claude Code (or not) whose first message, typed from here, runs as a long turn. */
async function busy(typeAhead: boolean) {
  const harness = new PaneHarness();
  const env = setup({ harness, observable: true });
  env.hub.append('s1', draft({ t: 'session.bound', nativeId: 'm_x/u1', observe: decl(typeAhead) }));
  await env.lane.command({ type: 'input', sessionKey: 's1', input: input('first'), mode: 'queue' });
  await until(() => harness.session !== undefined && harness.session.starts.length === 1);
  const s = harness.session!;
  const running = s.starts[0]!.turnId;
  s.push({ t: 'turn.started', turnId: running, inputIds: [], replyRoute: null, initiator: 'host' }, { turnId: running });
  s.push({ t: 'input.consumed', inputIds: [s.starts[0]!.inputs[0]!.inputId], turnId: running }, { turnId: running });
  await until(() => bodies(env.events(), 'input.consumed').length === 1);
  return { ...env, s, running };
}

describe('a terminal that takes input while it works gets a message at once (IN-11)', () => {
  it.each(['queue', 'steer'] as const)('a slash command in plain text waits as its own prompt in %s mode #IN-11', async (mode) => {
    const { lane, s, events, running } = await busy(true);
    const i = input('  /compact');
    const j = input('and the changelog');
    for (const record of [i, j]) {
      expect(await lane.command({ type: 'input', sessionKey: 's1', input: record, mode })).toEqual({ ok: true, disposition: 'queued' });
    }
    expect(bodies(events(), 'input.admitted').find(b => b.inputId === i.inputId)).toMatchObject({ queuedWhy: 'command' });
    expect(s.starts).toHaveLength(1);
    s.push({ t: 'turn.completed', turnId: running, status: 'completed' }, { turnId: running });
    await until(() => s.starts.length === 2);
    expect(s.starts[1]!.inputs.map(x => x.inputId)).toEqual([i.inputId]);
    expect(lane.queued()).toEqual([j.inputId]);
  });

  it('a busy Claude Code pane: the message is typed at once into the running turn, and delivered there; that turn goes on #IN-11', async () => {
    const { lane, s, events, running } = await busy(true);
    const i = input('also check the docs');
    expect(await lane.command({ type: 'input', sessionKey: 's1', input: i, mode: 'queue' })).toEqual({ ok: true, disposition: 'steer' });
    await until(() => s.starts.length === 2);
    const ahead = s.starts[1]!.turnId;
    expect(ahead).not.toBe(running);
    expect(s.starts[1]!.inputs.map((x) => x.inputId)).toEqual([i.inputId]);
    expect(events().find((e) => e.body.t === 'input.admitted' && e.body.inputId === i.inputId)).toMatchObject({ turnId: running, body: { disposition: 'steer' } });
    expect(lane.queued()).toEqual([]);
    // The terminal queued it, the executor says so under the message's own id: recorded as the running turn's.
    s.push({ t: 'input.consumed', inputIds: [i.inputId], turnId: ahead }, { turnId: ahead });
    const receipt = { t: 'notice', code: 'other', terminalHandoff: 'queued', message: 'queued in the terminal while it worked: the agent takes it at its next step; its answer is there' } as const;
    s.push(receipt, { turnId: ahead });
    s.push({ t: 'turn.completed', turnId: ahead, status: 'completed' }, { turnId: ahead });
    await until(() => bodies(events(), 'notice').length >= 1);
    await sleep(30);
    expect(events().find((e) => e.body.t === 'input.consumed' && e.body.inputIds.includes(i.inputId))).toMatchObject({ turnId: running, body: { turnId: running } });
    expect(events().find((e) => e.body.t === 'notice')).toMatchObject({ turnId: running, body: receipt });
    expect(bodies(events(), 'turn.completed')).toEqual([]);
    expect(bodies(events(), 'session.state').at(-1)).toMatchObject({ state: 'running' });
    // The next message goes in at once too; the running turn ends as it would.
    const j = input('and the changelog');
    expect(await lane.command({ type: 'input', sessionKey: 's1', input: j, mode: 'queue' })).toEqual({ ok: true, disposition: 'steer' });
    await until(() => s.starts.length === 3);
    s.push({ t: 'turn.completed', turnId: running, status: 'completed' }, { turnId: running });
    await until(() => bodies(events(), 'turn.completed').length === 1);
    expect(bodies(events(), 'turn.completed')[0]).toMatchObject({ turnId: running, status: 'completed' });
  });

  it('a turn typed in its terminal (not the lane\'s) takes a message at once too; one its terminal runs as the next prompt is the lane\'s turn #IN-11', async () => {
    const { lane, s, events, running } = await busy(true);
    s.push({ t: 'turn.completed', turnId: running, status: 'completed' }, { turnId: running });
    s.push({ t: 'turn.started', turnId: 'o:p-2', inputIds: [], replyRoute: null, initiator: 'foreign' }, { turnId: 'o:p-2' });
    await until(() => bodies(events(), 'turn.started').length === 2);
    const i = input('one more thing');
    expect(await lane.command({ type: 'input', sessionKey: 's1', input: i, mode: 'queue' })).toEqual({ ok: true, disposition: 'steer' });
    await until(() => s.starts.length === 2);
    const ahead = s.starts[1]!.turnId;
    // Its turn ended before the agent took it: its terminal ran it as a prompt of its own, under the message's id.
    s.push({ t: 'turn.completed', turnId: 'o:p-2', status: 'completed' }, { turnId: 'o:p-2' });
    s.push({ t: 'turn.started', turnId: ahead, inputIds: [], replyRoute: null, initiator: 'host', nativeTurnId: 'p-3' }, { turnId: ahead });
    s.push({ t: 'input.consumed', inputIds: [i.inputId], turnId: ahead }, { turnId: ahead });
    s.push({ t: 'turn.completed', turnId: ahead, status: 'completed' }, { turnId: ahead });
    await until(() => bodies(events(), 'turn.completed').length === 3);
    expect(bodies(events(), 'turn.started').at(-1)).toMatchObject({ turnId: ahead, initiator: 'host' });
    expect(bodies(events(), 'turn.completed').at(-1)).toMatchObject({ turnId: ahead, status: 'completed' });
    expect(bodies(events(), 'input.rejected')).toEqual([]);
    expect(lane.queued()).toEqual([]);
  });

  it('a message typed into the running turn is one of its inputs as policy sees them (an inbox wake\'s hop holds for what the turn sends next); refused before typing, it is not #IN-11 #RF-24', async () => {
    const { lane, s, running } = await busy(true);
    const wake: InputRecord = { ...input('[NOTICE (tell)] from=s:other: ping'), source: { kind: 'inbox_wake', hop: 3 } } as InputRecord;
    expect(await lane.command({ type: 'input', sessionKey: 's1', input: wake, mode: 'queue' })).toEqual({ ok: true, disposition: 'steer' });
    await until(() => s.starts.length === 2);
    expect(lane.currentTurn()!.turnId).toBe(running);
    expect(lane.currentTurn()!.inputs.map((i) => i.inputId)).toContain(wake.inputId);
    expect(lane.currentTurn()!.inputs.find((i) => i.inputId === wake.inputId)!.source).toEqual({ kind: 'inbox_wake', hop: 3 });
    // Delivered there: still the running turn's.
    const ahead = s.starts[1]!.turnId;
    s.push({ t: 'input.consumed', inputIds: [wake.inputId], turnId: ahead }, { turnId: ahead });
    s.push({ t: 'turn.completed', turnId: ahead, status: 'completed' }, { turnId: ahead });
    await sleep(30);
    expect(lane.currentTurn()!.inputs.map((i) => i.inputId)).toContain(wake.inputId);
    // One refused before anything was typed (a prompt showed) waits in the queue: not the running turn's.
    const held = input('held at a prompt');
    await lane.command({ type: 'input', sessionKey: 's1', input: held, mode: 'queue' });
    await until(() => s.starts.length === 3);
    expect(lane.currentTurn()!.inputs.map((i) => i.inputId)).toContain(held.inputId);
    s.push({ t: 'turn.completed', turnId: s.starts[2]!.turnId, status: 'failed', error: refusal }, { turnId: s.starts[2]!.turnId });
    await until(() => lane.queued().length === 1);
    expect(lane.currentTurn()!.inputs.map((i) => i.inputId)).not.toContain(held.inputId);
    expect(lane.currentTurn()!.inputs.map((i) => i.inputId)).toContain(wake.inputId);
  });

  it('a busy pane at a prompt holds: refused before typing, the message waits in the queue (nothing more is typed in), and goes once the prompt is answered #IN-11 #IN-10', async () => {
    const { lane, s, events, running } = await busy(true);
    const i = input('also this');
    await lane.command({ type: 'input', sessionKey: 's1', input: i, mode: 'queue' });
    await until(() => s.starts.length === 2);
    const ahead = s.starts[1]!.turnId;
    s.push({ t: 'turn.completed', turnId: ahead, status: 'failed', error: refusal }, { turnId: ahead });
    await until(() => lane.queued().length === 1);
    expect(lane.queued()).toEqual([i.inputId]);
    expect(bodies(events(), 'input.admitted').filter((b) => b.t === 'input.admitted' && b.inputId === i.inputId).map((b) => b.t === 'input.admitted' && b.disposition)).toEqual(['steer', 'queued']);
    expect(bodies(events(), 'turn.completed')).toEqual([]);
    // Held: another message waits behind it, nothing is typed while the prompt shows.
    const j = input('and this');
    expect(await lane.command({ type: 'input', sessionKey: 's1', input: j, mode: 'queue' })).toEqual({ ok: true, disposition: 'queued' });
    await sleep(40);
    expect(s.starts).toHaveLength(2);
    // The prompt is answered (its request resolved): back at its input, the held messages go in.
    s.push({ t: 'request.opened', requestId: 'm:1', kind: 'tool_approval', title: 'Bash', allowedDecisions: ['allow_once', 'deny'] } as never, { turnId: running });
    s.push({ t: 'request.resolved', requestId: 'm:1', decision: { kind: 'allow_once' }, by: { kind: 'human', where: 'terminal' } } as never, { turnId: running });
    await until(() => s.starts.length === 3);
    expect(s.starts[2]!.inputs.map((x) => x.inputId)).toEqual([i.inputId, j.inputId]);
    expect(lane.queued()).toEqual([]);
  });

  it('a refusal while the turn ends: the held message starts the next turn as before #IN-11 #IN-10', async () => {
    const { lane, s, running } = await busy(true);
    const i = input('later then');
    await lane.command({ type: 'input', sessionKey: 's1', input: i, mode: 'queue' });
    await until(() => s.starts.length === 2);
    const ahead = s.starts[1]!.turnId;
    s.push({ t: 'turn.completed', turnId: ahead, status: 'failed', error: refusal }, { turnId: ahead });
    await until(() => lane.queued().length === 1);
    s.push({ t: 'turn.completed', turnId: running, status: 'completed' }, { turnId: running });
    await until(() => s.starts.length === 3);
    expect(s.starts[2]!.inputs.map((x) => x.inputId)).toEqual([i.inputId]);
  });

  it('a harness without the declaration holds: the message is queued, nothing is typed until the turn ends #IN-11 #IN-10', async () => {
    const { lane, s, running } = await busy(false);
    const i = input('while it works');
    expect(await lane.command({ type: 'input', sessionKey: 's1', input: i, mode: 'queue' })).toEqual({ ok: true, disposition: 'queued' });
    await sleep(40);
    expect(s.starts).toHaveLength(1);
    expect(lane.queued()).toEqual([i.inputId]);
    s.push({ t: 'input.consumed', inputIds: [], turnId: running }, { turnId: running });
    s.push({ t: 'turn.completed', turnId: running, status: 'completed' }, { turnId: running });
    await until(() => s.starts.length === 2);
    expect(s.starts[1]!.inputs.map((x) => x.inputId)).toEqual([i.inputId]);
  });
});

/** A pane harness whose machine the test takes away and brings back (`HarnessAdapter.availabilityOf`). */
class AwayPaneHarness extends PaneHarness {
  st: 'ready' | 'away' = 'ready';
  private sinceAt = 1;
  private readonly listeners = new Set<(s: 'ready' | 'away') => void>();
  readonly availability: HarnessAvailability = {
    state: () => this.st,
    since: () => (this.st === 'away' ? this.sinceAt : undefined),
    on: (cb) => {
      this.listeners.add(cb);
      return () => this.listeners.delete(cb);
    },
    noticeAt: () => Date.now() + 60_000,
    awayNotice: () => 'bob is offline',
  };
  /** `quiet`: the state changes without telling anyone (only the next `session.bound` says it is back). */
  set(s: 'ready' | 'away', quiet = false): void {
    if (s === 'away' && this.st !== 'away') this.sinceAt++;
    this.st = s;
    if (!quiet) for (const l of [...this.listeners]) l(s);
  }
  availabilityOf(): HarnessAvailability {
    return this.availability;
  }
}

async function workingCodex() {
  const harness = new AwayPaneHarness();
  const plan = vi.fn(async (): Promise<RunSpec> => ({ harness: 'codex', model: 'test' }));
  const env = setup({ harness, observable: true, policy: policy({ plan }) });
  const { lane, hub } = env;
  const observe = { ...decl(true), origin: 'pane', pane: { mux: 'herdr', id: 'w1:p9' } };
  hub.append('s1', draft({ t: 'session.bound', nativeId: 'm_x/codex', observe }));
  const send = (record: InputRecord, mode: 'queue' | 'steer' = 'queue', expectedTurnId?: string) =>
    lane.command({ type: 'input', sessionKey: 's1', input: record, mode, expectedTurnId });
  await send(input('work', { id: 'first' }));
  const session = harness.session!;
  const running = session.starts[0]!.turnId;
  session.push({ t: 'input.consumed', inputIds: ['first'], turnId: running }, { turnId: running });
  await until(() => bodies(env.events(), 'input.consumed').length === 1);
  const held = (id: string): InputRecord => ({ ...input(id, { id }), waitForTurn: true });
  const selected = held('selected');
  selected.content.push({ type: 'image', mime: 'image/png', ref: 'blob:original' });
  await send(held('before'));
  await send(selected);
  await send(held('after'));
  const promote = (id = 'selected') => lane.steerQueued(id, async () => true);
  const withdraw = (id = 'selected') => lane.take(record => record.inputId === id, 'withdrawn');
  const restore = async () => {
    const replay = new Hub(new MemorySessionLog());
    for (const event of env.events()) replay.append('s1', event);
    return new Lane({ sessionKey: 's1', harness: new PaneHarness(), hub: replay, policy: policy(), observable: true }).restoreQueued();
  };
  return { ...env, harness, session, running, plan, send, held, selected, promote, withdraw, restore };
}

/** A host can reattach in the middle of a turn started by a wake. Its queued inputs survive. */
async function resumedPane(starter: 'wake' | 'other' | 'command' | 'workspace' = 'wake') {
  const harness = new PaneHarness();
  const ownerPrincipals = () => ['local:owner'];
  const env = setup({ harness, ownerPrincipals, observable: true });
  const observe = { ...decl(true), origin: 'pane', pane: { mux: 'herdr', id: 'w1:p9' } };
  env.hub.append('s1', draft({ t: 'session.bound', nativeId: 'm_x/codex', observe }));
  const wake = { ...input('wake', { id: 'wake', route: null }), origin: origin('system:timer', ['system'], 'system') };
  const owner = { ...origin('local:owner'), via: 'xm-hub:hub', adapter: 'xm-hub',
    by: { tenant: 'home', user: 'owner', workspace: 'one', via: 'sso' } };
  const local = (id: string): InputRecord => ({
    ...input(id, { id }), origin: owner, replyRoute: { channel: 'local', account: 'local', conversationId: 's1' },
  });
  const send = (lane: Lane, record: InputRecord, mode: 'queue' | 'steer' = 'queue', expectedTurnId?: string) =>
    lane.command({ type: 'input', sessionKey: 's1', input: record, mode, expectedTurnId });
  const first = starter === 'workspace' ? { ...local('wake'), origin: { ...owner, by: { ...owner.by, workspace: 'different' } } }
    : starter === 'command' ? { ...local('wake'), content: input('/compact').content }
    : starter === 'other' ? input('other', { id: 'wake', principal: 'someone-else' }) : wake;
  await send(env.lane, first);
  const running = harness.session!.starts[0]!.turnId;
  await send(env.lane, { ...wake, inputId: 'notice', waitForTurn: true });
  await send(env.lane, { ...local('first'), waitForTurn: true });
  await send(env.lane, { ...local('second'), waitForTurn: true });
  env.lane.detach('host handover', { preserveQueue: true });
  await harness.session!.close();
  const next = new PaneHarness();
  const lane = new Lane({ sessionKey: 's1', harness: next, hub: env.hub, observable: true, ownerPrincipals, policy: policy() });
  await lane.open();
  const session = next.session!;
  session.push({ t: 'turn.adopted', turnId: running, nativeTurnId: 'native', inputIds: ['wake'] }, { turnId: running });
  await until(() => lane.activeTurn()?.turnId === running);
  await lane.restoreQueued();
  const promote = (id: string) => lane.steerQueued(id, async () => true);
  return { ...env, lane, session, running, local, promote, send };
}

describe('Pinned owner input to a terminal-origin turn #IN-11 #ID-10', () => {
  async function terminal(initiator: 'foreign' | 'harness', typeAhead = true, onPlan?: () => void) {
    const harness = new PaneHarness();
    const rules = policy();
    const env = setup({ harness, observable: true, ownerPrincipals: () => ['local:owner'],
      policy: { ...rules, plan: async args => { onPlan?.(); return rules.plan!(args); } },
    });
    const { lane, hub } = env;
    const observe = { ...decl(typeAhead), pane: { mux: 'herdr', id: 'w1:p9' } };
    hub.append('s1', draft({ t: 'session.bound', nativeId: 'm_x/agy', observe }));
    await lane.open();
    const session = harness.session!;
    const turnId = 'manual';
    // Exercise both the protocol's empty list and an older terminal's omitted list.
    const start = { t: 'turn.started', turnId, initiator, replyRoute: null } as const;
    session.push(initiator === 'foreign' ? start as BodyOf<'turn.started'> : { ...start, inputIds: [] }, { turnId });
    await until(() => lane.activeTurn()?.turnId === turnId);
    const sender = { ...origin('local:owner'), by: { tenant: 'destination', user: 'person', workspace: 'one' } };
    const message = (id: string): InputRecord => ({
      ...input(id, { id }), origin: sender, channelContext: { hubLinkOwner: true },
      replyRoute: { channel: 'local', account: 'local', conversationId: 's1' },
    });
    const send = (id: string, ownerSteer?: () => boolean, expectedTurnId = turnId) =>
      lane.command({ sessionKey: 's1', type: 'input', mode: 'steer', input: message(id), expectedTurnId }, { ownerSteer });
    return { ...env, session, turnId, sender, send, message };
  }

  it.each(['foreign', 'harness'] as const)('rechecks a previously refused message and a fresh one on a %s turn', async initiator => {
    const { lane, session, turnId, sender, send, events, hub } = await terminal(initiator);
    const yes = () => true;
    const promote = () => lane.steerQueued('saved', async () => true, turnId, yes);
    // A recorded flag and a missing login are not a live authority.
    await send('saved');
    expect(bodies(events(), 'input.admitted')[0]).toMatchObject({ inputId: 'saved', queuedWhy: 'not_owner' });
    expect(await lane.steerStatus(turnId, sender, yes)).toEqual({ now: false, inputIds: [] });
    expect(await lane.steerStatus(turnId, sender, yes, yes)).toEqual({ now: true, inputIds: ['saved'] });
    expect(await lane.steerQueued('saved', async () => true, 'earlier', yes)).toBe('queued');
    expect(await lane.steerQueued('saved', async () => true, turnId, () => false)).toBe('queued');
    expect(session.starts).toHaveLength(0);
    expect(await Promise.all([promote(), promote()])).toEqual(['steered', 'not_queued']);
    expect(hub.snapshot('s1').queued).toEqual([]);
    session.complete(session.starts[0]!.turnId, ['saved']);
    await until(() => bodies(events(), 'input.consumed').length === 1);
    expect(await promote()).toBe('not_queued');
    expect(await send('fresh', yes)).toMatchObject({ disposition: 'steer' });
    expect(await send('fresh', yes)).toMatchObject({ disposition: 'duplicate' });
    session.complete(session.starts[1]!.turnId, ['fresh']);
    await until(() => bodies(events(), 'input.consumed').length === 2);
    expect(session.starts.map(s => s.inputs.map(i => i.inputId))).toEqual([['saved'], ['fresh']]);
    expect(bodies(events(), 'input.consumed')).toMatchObject([{ turnId, inputIds: ['saved'] }, { turnId, inputIds: ['fresh'] }]);
    expect(lane.activeTurn()).toMatchObject({ owner: null, turnId });
    expect(session.interrupts).toEqual([]);
  });

  it('holds stale, unverified and consumed ids even across another terminal ready event', async () => {
    const { lane, session, turnId, sender, send, events } = await terminal('foreign');
    await send('stale', () => true, 'older');
    await send('guest', () => false);
    const admit = bodies(events(), 'input.admitted');
    expect(admit).toMatchObject([{ queuedWhy: 'turn_changed', input: { waitForTurn: true } }, { queuedWhy: 'not_owner', input: { waitForTurn: true } }]);
    const yes = () => true;
    for (const origin of [
      { ...sender, by: { ...sender.by, via: 'link:name' } },
      { ...sender, by: { ...sender.by, user: 'link:spoof' } },
      { ...sender, principal: { id: 'guest', labels: ['owner'] } },
      { ...sender, by: undefined },
    ]) expect(await lane.steerStatus(turnId, origin, yes, yes)).toEqual({ now: false, inputIds: [] });
    session.push({ t: 'session.bound', nativeId: 'm_x/agy', observe: { ...decl(true), pane: { mux: 'herdr', id: 'w1:p9' } } });
    session.push({ t: 'input.consumed', turnId, inputIds: ['stale'] }, { turnId });
    await until(() => bodies(events(), 'input.consumed').length > 0);
    expect(await lane.steerQueued('stale', async () => true, turnId, yes)).toBe('not_queued');
    expect(lane.queued()).toEqual(['guest']);
    expect(session.starts).toEqual([]);
  });

  it('rechecks authority after the policy await for fresh and queued input', async () => {
    let allowed = true;
    const { lane, session, turnId, send } = await terminal('foreign', true, () => { allowed = false; });
    const check = () => allowed;
    allowed = true;
    expect(await send('one', check)).toMatchObject({ disposition: 'queued' });
    expect(allowed).toBe(false);
    allowed = true;
    expect(await lane.steerQueued('one', async () => true, turnId, check)).toBe('queued');
    expect(allowed).toBe(false);
    expect(session.starts).toEqual([]);
    expect(lane.queued()).toEqual(['one']);
  });

  it.each([{ owner: 'guest' }, { inputIds: ['unknown'] }])('keeps conflicting terminal provenance closed %j', async extra => {
    const { lane, session, sender, send } = await terminal('foreign');
    const turnId = 'next';
    session.push({ t: 'turn.started', turnId, initiator: 'foreign', inputIds: [], replyRoute: null, ...extra }, { turnId });
    await until(() => lane.activeTurn()?.turnId === turnId);
    const yes = () => true;
    expect(await send('hold', yes, turnId)).toMatchObject({ disposition: 'queued' });
    expect(await lane.steerStatus(turnId, sender, yes, yes)).toEqual({ now: false, inputIds: [] });
    expect(await lane.steerQueued('hold', async () => true, turnId, yes)).toBe('queued');
    expect(session.starts).toEqual([]);
  });

  it('does not treat a pane without type-ahead as a native harness', async () => {
    const { lane, session, turnId, sender, send } = await terminal('foreign', false);
    expect(await send('held', () => true)).toMatchObject({ disposition: 'queued' });
    expect(await lane.steerStatus(turnId, sender, () => true, () => true)).toEqual({ now: false, inputIds: [] });
    expect(await lane.steerQueued('held', async () => true, turnId, () => true)).toBe('queued');
    expect(session.starts).toEqual([]);
  });
});

describe('Owner input into a running terminal after a handover #IN-11', () => {
  it('types only the selected message once, even behind a wake, and keeps the active turn and its owner', async () => {
    const { lane, session, promote, events, hub, running } = await resumedPane();
    expect(lane.queued()).toEqual(['notice', 'first', 'second']);
    expect(await lane.steerQueued('second', async () => false)).toBe('not_queued');
    expect(await Promise.all([promote('second'), promote('second')])).toEqual(['steered', 'not_queued']);
    expect(session.starts.map(s => s.inputs.map(i => i.inputId))).toEqual([['second']]);
    expect(hub.snapshot('s1').queued).toEqual(['notice', 'first']);
    expect(session.starts[0]!.run?.profile).toBe('restricted');
    expect(await promote('first')).toBe('queued');
    session.complete(session.starts[0]!.turnId, ['second']);
    await until(() => bodies(events()).some(b => b.t === 'input.consumed' && b.inputIds.includes('second')));
    expect(bodies(events(), 'input.consumed').at(-1)).toMatchObject({ turnId: running, inputIds: ['second'] });
    expect(lane.activeTurn()).toMatchObject({ turnId: running, owner: 'system:timer' });
    expect(session.interrupts).toEqual([]);
    expect(lane.queued()).toEqual(['notice', 'first']);
    expect(await promote('first')).toBe('steered');
    expect(session.starts[1]!.inputs.map(i => i.inputId)).toEqual(['first']);
    expect(lane.queued()).toEqual(['notice']);
  });

  it('can type while a terminal is running a prompt entered by hand', async () => {
    const harness = new PaneHarness();
    const { lane, hub } = setup({ harness, observable: true, ownerPrincipals: () => ['local:owner'] });
    const observe = { ...decl(true), pane: { mux: 'herdr', id: 'w1:p9' } };
    hub.append('s1', draft({ t: 'session.bound', nativeId: 'm_x/codex', observe }));
    await lane.open();
    const turnId = 'manual';
    harness.session!.push({ t: 'turn.started', initiator: 'foreign', turnId, inputIds: [], replyRoute: null }, { turnId });
    await until(() => lane.activeTurn()?.turnId === turnId);
    const message = { ...input('change of plan', { id: 'manual-now' }), waitForTurn: true as const,
      origin: { ...origin('local:owner'), by: { user: 'owner', via: 'sso' } },
      replyRoute: { channel: 'local', account: 'local', conversationId: 's1' } };
    await lane.command({ type: 'input', sessionKey: 's1', input: message, mode: 'queue' });
    expect(await lane.steerQueued('manual-now', async () => true)).toBe('steered');
    expect(harness.session!.starts.map(s => s.inputs)).toEqual([[message]]);
    expect(lane.activeTurn()).toMatchObject({ owner: null, turnId });
  });

  it('a fresh steer can pass a pending notification without promoting it', async () => {
    const { lane, session, running, send, local } = await resumedPane();
    await send(lane, local('ordinary'));
    expect(await send(lane, local('stale'), 'steer', 'previous')).toMatchObject({ disposition: 'queued' });
    expect(await send(lane, local('now'), 'steer', running)).toMatchObject({ disposition: 'steer' });
    expect(session.starts.map(s => s.inputs.map(i => i.inputId))).toEqual([['now']]);
    expect(lane.queued()).toEqual(['notice', 'first', 'second', 'ordinary', 'stale']);
  });

  it('lets the local owner retry a definitive refusal but never repeats an unconfirmed paste', async () => {
    const { lane, session, promote, events } = await resumedPane();
    expect(await promote('first')).toBe('steered');
    const id = session.starts[0]!.turnId;
    session.push({ t: 'turn.completed', turnId: id, status: 'failed', error: refusal }, { turnId: id });
    await until(() => lane.queued().length === 3);
    expect(lane.queued()).toEqual(['notice', 'first', 'second']);
    expect(session.starts).toHaveLength(1);
    expect(await promote('first')).toBe('steered');
    const retry = session.starts[1]!.turnId;
    session.push({ t: 'turn.completed', turnId: retry, status: 'ambiguous', error: { code: 'delivery_unconfirmed', retryable: false } }, { turnId: retry });
    await until(() => bodies(events(), 'input.rejected').length === 1);
    expect(await promote('first')).toBe('not_queued');
    expect(session.starts).toHaveLength(2);
    expect(lane.queued()).toEqual(['notice', 'second']);
  });

  it.each(['other', 'workspace', 'command'] as const)('retains the original %s boundary across adoption', async starter => {
    const { lane, session, promote } = await resumedPane(starter);
    expect(await promote('second')).toBe('queued');
    expect(session.starts).toHaveLength(0);
    expect(lane.queued()).toEqual(['notice', 'first', 'second']);
  });

  it('keeps other senders, forwarded input, and commands out of the terminal', async () => {
    const { lane, session, promote, local, send } = await resumedPane();
    const user = local('user').origin;
    const variants = [
      { ...user, principal: { id: 'not-owner', labels: ['owner'] } },
      { ...user, kind: 'agent' as const },
      { ...user, by: { ...user.by, via: 'link:remote' } },
      { ...user, by: undefined },
    ];
    for (const [i, sender] of variants.entries()) {
      const name = 'other' + i;
      await send(lane, { ...local(name), origin: sender, waitForTurn: true });
      expect(await promote(name)).toBe('queued');
    }
    await send(lane, { ...local('/compact'), waitForTurn: true });
    expect(await promote('/compact')).toBe('queued');
    expect(await promote('notice')).toBe('queued');
    expect(session.starts).toHaveLength(0);
  });
});

describe('Send now into a working Codex pane #IN-11', () => {
  it.each(['direct timer', 'pane timer', 'local continuation', 'other workspace', 'same sender'])('distinguishes %s from a missing receipt after a system notice', async shape => {
    const harness = new AwayPaneHarness();
    const { lane, hub, events } = setup({ harness, observable: true });
    const observe = { ...decl(true), origin: 'pane', pane: { mux: 'herdr', id: 'w1:p9' } };
    hub.append('s1', draft({ t: 'session.bound', nativeId: 'm_x/resumed', observe }));
    const web = { ...origin('local:owner'), via: 'xm-hub:hub', adapter: 'xm-hub', by: { tenant: 'home', user: 'owner', workspace: 'one', via: 'sso' } };
    const local = { ...origin('local:owner'), via: 'local:local:s1', adapter: 'local' };
    const first = shape === 'direct timer' ? { ...origin('system:timer', ['system'], 'system'), via: 'timer:sample', adapter: 'timer' }
      : shape === 'other workspace' ? { ...web, by: { ...web.by, workspace: 'two' } } : shape === 'same sender' ? web : local;
    const send = (record: InputRecord, mode: 'steer' | 'queue') => lane.command({ type: 'input', sessionKey: 's1', input: record, mode });
    await send({ ...input('start', { id: 'first' }), origin: first, ...(shape.endsWith('timer') ? { source: { kind: 'timer' as const } } : {}) }, 'queue');
    const session = harness.session!;
    const turnId = session.starts[0]!.turnId;
    const message = { ...input('follow up', { id: 'web' }), origin: web };
    if (shape === 'same sender') {
      await send(message, 'steer');
      expect(admitted(events(), 'web')).toMatchObject({ queuedWhy: 'starting' });
      expect(await lane.steerQueued('web', async () => true)).toBe('queued');
    }
    session.push({ t: 'input.consumed', turnId, inputIds: ['first'] }, { turnId });
    session.push({ t: 'notice', code: 'other', message: 'Background update' }, { turnId });
    await until(() => bodies(events(), 'notice').length > 0);
    if (shape !== 'same sender') await send(message, 'steer');
    expect(await lane.steerQueued('web', async () => true)).toBe(shape === 'same sender' ? 'steered' : 'queued');
    if (shape !== 'same sender') {
      expect(session.starts).toHaveLength(1);
      expect(lane.queued()).toEqual(['web']);
      expect(admitted(events(), 'web')).toMatchObject({ queuedWhy: 'not_owner' });
    }
  });

  it('dispatches just the selection once, removes it before receipt and accepts a late receipt', async () => {
    const { lane, hub, session, promote, withdraw, restore, events, running, selected } = await workingCodex();
    expect(await Promise.all([promote(), promote(), withdraw()])).toEqual(['steered', 'not_queued', []]);
    expect(session.starts).toHaveLength(2);
    expect(session.starts[1]!.inputs).toEqual([selected]);
    expect(session.interrupts).toEqual([]);
    expect(admitted(events(), 'selected')).toMatchObject({ disposition: 'steer', promoted: true, input: selected });
    expect(lane.queued()).toEqual(['before', 'after']);
    expect(hub.snapshot('s1').attention?.reasons).toContainEqual(expect.objectContaining({ kind: 'queued', inputIds: ['before', 'after'] }));
    expect(await restore()).toEqual(['before', 'after']);
    expect(await promote('after')).toBe('queued');
    expect(bodies(events(), 'input.consumed')).toHaveLength(1);
    session.complete(running, []);
    session.complete(session.starts[1]!.turnId, ['selected']);
    await until(() => session.starts.length === 3);
    expect(bodies(events(), 'input.consumed').at(-1)).toMatchObject({ inputIds: ['selected'], turnId: running });
    expect(session.starts[2]!.inputs.map(record => record.inputId)).toEqual(['before', 'after']);
  });

  it('lets a new steer pass only explicit holds, never an automatic predecessor', async () => {
    const { lane, send, session, events } = await workingCodex();
    expect(await send(input('now', { id: 'now' }), 'steer')).toMatchObject({ disposition: 'steer' });
    session.complete(session.starts[1]!.turnId, ['now']);
    await until(() => bodies(events(), 'input.consumed').length === 2);
    await send(input('ordinary', { id: 'ordinary' }));
    await send(input('last', { id: 'last' }), 'steer');
    expect(lane.queued()).toEqual(['before', 'selected', 'after', 'ordinary', 'last']);
    expect(session.starts).toHaveLength(2);
  });

  it('restores the exact held entry between surviving neighbors after a pretyping refusal', async () => {
    const { lane, hub, promote, session, restore, selected, events, withdraw } = await workingCodex();
    expect(await promote()).toBe('steered');
    const turnId = session.starts[1]!.turnId;
    session.push({ t: 'turn.completed', turnId, status: 'failed', error: refusal }, { turnId });
    await until(() => lane.queued().length === 3);
    expect(lane.queued()).toEqual(['before', 'selected', 'after']);
    expect(hub.snapshot('s1').queued).toEqual(lane.queued());
    expect(hub.snapshot('s1').attention?.reasons).toContainEqual(expect.objectContaining({ kind: 'queued', inputIds: lane.queued() }));
    expect(await restore()).toEqual(lane.queued());
    expect(admitted(events(), 'selected')).toMatchObject({ disposition: 'queued', input: selected });
    expect(await promote()).toBe('queued');
    expect(await Promise.all([withdraw(), promote()])).toEqual([[selected], 'not_queued']);
    expect(session.starts).toHaveLength(2);
  });

  it('never resends at a turn boundary even if the new prompt lacks consumption', async () => {
    const { lane, promote, session, running, events } = await workingCodex();
    expect(await promote()).toBe('steered');
    const turnId = session.starts[1]!.turnId;
    session.complete(running, []);
    session.push({ t: 'turn.started', turnId, inputIds: [], replyRoute: null, initiator: 'host', nativeTurnId: 'next' }, { turnId });
    session.complete(turnId, []);
    await until(() => session.starts.length === 3);
    expect(bodies(events(), 'input.rejected')).toMatchObject([{ inputIds: ['selected'] }]);
    expect(session.starts[2]!.inputs.map(record => record.inputId)).toEqual(['before', 'after']);
    expect(lane.queued()).toEqual([]);
  });

  it('does not resurrect a refused promotion after Stop clears the queue', async () => {
    const { lane, promote, session, events } = await workingCodex();
    expect(await promote()).toBe('steered');
    await lane.command({ type: 'interrupt', sessionKey: 's1', origin: origin('fake:alice'), cancelQueue: true });
    const turnId = session.starts[1]!.turnId;
    session.push({ t: 'turn.completed', turnId, status: 'failed', error: refusal }, { turnId });
    await until(() => bodies(events(), 'input.cancelled').length === 2);
    expect(lane.queued()).toEqual([]);
    expect(session.starts).toHaveLength(2);
  });

  it('refuses both operations at a pending approval', async () => {
    const { hub, promote, send, session, running } = await workingCodex();
    session.push({ t: 'request.opened', requestId: 'approval', kind: 'tool_approval', title: 'Test', allowedDecisions: ['allow_once', 'deny'] } as never, { turnId: running });
    await until(() => hub.snapshot('s1').pendingRequests.length === 1);
    expect(await promote()).toBe('queued');
    expect(await send(input('wait'), 'steer')).toMatchObject({ disposition: 'queued' });
    expect(session.starts).toHaveLength(1);
  });

  it('does not fall through to automatic typing when the last hold disappears before a stale steer', async () => {
    const { lane, session, send } = await workingCodex();
    await lane.take(() => true, 'withdrawn');
    expect(await send(input('stale'), 'steer', 'old')).toMatchObject({ disposition: 'queued' });
    expect(session.starts).toHaveLength(1);
  });

  it('does not retry a lost dispatch response or invent consumption', async () => {
    const { lane, promote, session, restore, events } = await workingCodex();
    vi.spyOn(session, 'startTurn').mockRejectedValueOnce(new Error('lost response'));
    expect(await promote()).toBe('not_queued');
    expect(lane.queued()).toEqual(['before', 'after']);
    expect(await restore()).toEqual(lane.queued());
    expect(bodies(events(), 'input.consumed')).toHaveLength(1);
    expect(bodies(events(), 'input.rejected')).toMatchObject([{ inputIds: ['selected'] }]);
  });

  it('ignores another id and rejects an ambiguous delivery without replaying it', async () => {
    const { lane, promote, session, restore, events } = await workingCodex();
    expect(await promote()).toBe('steered');
    const turnId = session.starts[1]!.turnId;
    session.push({ t: 'input.consumed', turnId, inputIds: ['before'] }, { turnId });
    session.push({ t: 'turn.completed', turnId, status: 'ambiguous', error: { code: 'delivery_unconfirmed', retryable: false } }, { turnId });
    await until(() => bodies(events(), 'input.rejected').length === 1);
    expect(bodies(events(), 'input.consumed')).toHaveLength(1);
    expect(await restore()).toEqual(['before', 'after']);
    expect(lane.queued()).toEqual(['before', 'after']);
    expect(session.starts).toHaveLength(2);
  });

  it('keeps position when a predecessor is withdrawn and a new message arrives during dispatch', async () => {
    const { lane, hub, promote, session, withdraw, send, held } = await workingCodex();
    expect(await promote()).toBe('steered');
    await withdraw('before');
    await send(held('tail'));
    const turnId = session.starts[1]!.turnId;
    session.push({ t: 'turn.completed', turnId, status: 'failed', error: refusal }, { turnId });
    await until(() => lane.queued().length === 3);
    expect(lane.queued()).toEqual(['selected', 'after', 'tail']);
    expect(hub.snapshot('s1').queued).toEqual(lane.queued());
  });

  it('checks authorization, owner, commands, availability, profile, stale turn and Stop', async () => {
    const { lane, session, harness, send, promote, held, plan, running } = await workingCodex();
    expect(await lane.steerQueued('selected', async () => false)).toBe('not_queued');
    harness.set('away', true);
    expect(await promote()).toBe('queued');
    harness.set('ready', true);
    plan.mockResolvedValueOnce({ harness: 'codex', model: 'test', profile: 'different' });
    expect(await promote()).toBe('queued');
    expect(await send(input('stale'), 'steer', 'old')).toMatchObject({ disposition: 'queued' });
    await send({ ...held('command'), channelContext: { nativeCommand: true } });
    await send(held('/compact'));
    await send({ ...held('other'), origin: origin('fake:bob') });
    await send({ ...held('different'), origin: { ...origin('fake:alice'), via: 'other' } });
    for (const id of ['other', 'command', '/compact', 'different']) expect(await promote(id)).toBe('queued');
    await lane.command({ type: 'interrupt', sessionKey: 's1', origin: origin('fake:alice') });
    expect(await promote()).toBe('queued');
    expect(session.interrupts).toEqual([running]);
    expect(session.starts).toHaveLength(1);
  });
});

it('explicit waits survive mixed ready batches, duplicate submissions and reopen #IN-11', async () => {
  const harness = new AwayPaneHarness();
  const { hub, lane, events } = setup({ harness, observable: true });
  hub.append('s1', draft({ t: 'session.bound', nativeId: 'pane', observe: decl(true) }));
  const send = (record: InputRecord) => lane.command({ type: 'input', sessionKey: 's1', input: record, mode: 'queue' });
  await send(input('start'));
  const session = harness.session!;
  const turnId = session.starts[0]!.turnId;
  session.push({ t: 'turn.started', turnId, inputIds: [], replyRoute: null, initiator: 'host' }, { turnId });
  await until(() => !!hub.snapshot('s1').turn);
  harness.set('away');
  await send(input('ordinary', { id: 'legacy' }));
  await send({ ...input('later', { id: 'held' }), waitForTurn: true });
  await send(input('last', { id: 'tail' }));
  harness.set('ready');
  await until(() => session.starts.length === 2);
  expect(session.starts[1]!.inputs.map((record) => record.inputId)).toEqual(['legacy']);
  session.complete(session.starts[1]!.turnId, ['legacy']);
  await until(() => bodies(events(), 'input.consumed').length > 0);
  expect(await send(input('retry', { id: 'held' }))).toMatchObject({ disposition: 'duplicate' });
  expect(admitted(events(), 'held')).toMatchObject({ queuedWhy: 'asked' });
  expect(await lane.steerQueued('held', async () => true)).toBe('queued');
  expect(lane.queued()).toEqual(['held', 'tail']);
  const next = new PaneHarness();
  const reopened = new Lane({ sessionKey: 's1', harness: next, hub, policy: policy(), observable: true });
  expect(await reopened.restoreQueued()).toEqual(['held', 'tail']);
  await reopened.open();
  next.session!.push({ t: 'session.bound', nativeId: 'pane', observe: decl(true) } as never);
  await sleep(20);
  expect(next.session!.starts).toEqual([]);
  expect(reopened.queued()).toEqual(['held', 'tail']);
});

/** The admission of `id` written last, as the log has it. */
const admitted = (evs: SessionEvent[], id: string) =>
  (bodies(evs, 'input.admitted') as BodyOf<'input.admitted'>[]).filter((b) => b.inputId === id).at(-1);

describe('a message held while the terminal could not take it goes in once it can, not at the turn\'s end (IN-11)', () => {
  it('its machine away while a turn runs (2026-12-12: the host restarted mid-turn): queued `away`, typed in the moment it is back #IN-11', async () => {
    const harness = new AwayPaneHarness();
    const env = setup({ harness, observable: true });
    env.hub.append('s1', draft({ t: 'session.bound', nativeId: 'm_x/u1', observe: decl(true) }));
    await env.lane.command({ type: 'input', sessionKey: 's1', input: input('first'), mode: 'queue' });
    await until(() => harness.session !== undefined && harness.session.starts.length === 1);
    const s = harness.session!;
    const running = s.starts[0]!.turnId;
    s.push({ t: 'turn.started', turnId: running, inputIds: [], replyRoute: null, initiator: 'host' }, { turnId: running });
    await until(() => bodies(env.events(), 'turn.started').length === 1);
    harness.set('away');
    const i = input('Leader skill 放 muster 里面吗？');
    expect(await env.lane.command({ type: 'input', sessionKey: 's1', input: i, mode: 'steer' })).toEqual({ ok: true, disposition: 'queued' });
    expect(admitted(env.events(), i.inputId)).toMatchObject({ disposition: 'queued', queuedWhy: 'away' });
    await sleep(30);
    expect(s.starts).toHaveLength(1);
    // Back, the turn still running: typed in now.
    harness.set('ready');
    await until(() => s.starts.length === 2);
    expect(s.starts[1]!.inputs.map((x) => x.inputId)).toEqual([i.inputId]);
    expect(admitted(env.events(), i.inputId)).toMatchObject({ disposition: 'steer' });
    expect(bodies(env.events(), 'turn.completed')).toEqual([]);
    expect(env.lane.queued()).toEqual([]);
  });

  it('bound again while a turn runs (its executor restarted): what waited is typed in at the new `session.bound` #IN-11', async () => {
    const harness = new AwayPaneHarness();
    const env = setup({ harness, observable: true });
    env.hub.append('s1', draft({ t: 'session.bound', nativeId: 'm_x/u1', observe: decl(true) }));
    await env.lane.command({ type: 'input', sessionKey: 's1', input: input('first'), mode: 'queue' });
    await until(() => harness.session !== undefined && harness.session.starts.length === 1);
    const s = harness.session!;
    const running = s.starts[0]!.turnId;
    s.push({ t: 'turn.started', turnId: running, inputIds: [], replyRoute: null, initiator: 'host' }, { turnId: running });
    await until(() => bodies(env.events(), 'turn.started').length === 1);
    harness.set('away');
    const i = input('while it rebinds');
    await env.lane.command({ type: 'input', sessionKey: 's1', input: i, mode: 'queue' });
    harness.set('ready', true);
    await sleep(20);
    expect(s.starts).toHaveLength(1);
    s.push({ t: 'session.bound', nativeId: 'm_x/u1', observe: decl(true) } as never);
    await until(() => s.starts.length === 2);
    expect(s.starts[1]!.inputs.map((x) => x.inputId)).toEqual([i.inputId]);
  });

  it('the host restarted mid-turn: a message before the terminal is bound again waits (`away`), and goes in at the bound, into the turn the agent runs by itself #IN-11', async () => {
    // The log the previous host left: a terminal that types ahead, running a turn the agent began by itself.
    const hub = new Hub(new MemorySessionLog());
    hub.append('s1', draft({ t: 'session.bound', nativeId: 'm_x/u1', observe: decl(true) }));
    hub.append('s1', draft({ t: 'turn.started', turnId: 'o:bg', inputIds: [], replyRoute: null, initiator: 'harness' }, { turnId: 'o:bg' }));
    const harness = new PaneHarness();
    const lane = new Lane({ sessionKey: 's1', harness, hub, policy: policy(), thinkingHeadline: null, observable: true });
    const events = () => hub.log.read('s1', 0);
    const i = input('sent at 07:10');
    expect(await lane.command({ type: 'input', sessionKey: 's1', input: i, mode: 'steer' })).toEqual({ ok: true, disposition: 'queued' });
    expect(admitted(events(), i.inputId)).toMatchObject({ disposition: 'queued', queuedWhy: 'away' });
    await lane.open();
    const s = harness.session!;
    expect(s.starts).toHaveLength(0);
    s.push({ t: 'session.bound', nativeId: 'm_x/u1', observe: decl(true) } as never);
    await until(() => s.starts.length === 1);
    expect(s.starts[0]!.inputs.map((x) => x.inputId)).toEqual([i.inputId]);
    expect(events().find((e) => e.body.t === 'input.admitted' && e.body.inputId === i.inputId && e.body.disposition === 'steer')).toMatchObject({ turnId: 'o:bg' });
    await lane.close();
  });
});

describe('why a message waits is said in `input.admitted.queuedWhy`', () => {
  it('a dialog in the terminal: re-admitted `blocked`, and what comes meanwhile too #IN-11', async () => {
    const { lane, s, events } = await busy(true);
    const i = input('also this');
    await lane.command({ type: 'input', sessionKey: 's1', input: i, mode: 'queue' });
    await until(() => s.starts.length === 2);
    s.push({ t: 'turn.completed', turnId: s.starts[1]!.turnId, status: 'failed', error: refusal }, { turnId: s.starts[1]!.turnId });
    await until(() => lane.queued().length === 1);
    expect(admitted(events(), i.inputId)).toMatchObject({ disposition: 'queued', queuedWhy: 'blocked' });
    const j = input('and this');
    await lane.command({ type: 'input', sessionKey: 's1', input: j, mode: 'steer' });
    expect(admitted(events(), j.inputId)).toMatchObject({ disposition: 'queued', queuedWhy: 'blocked' });
  });

  it('a terminal without type-ahead waits for the harness #IN-10', async () => {
    const { lane, events } = await busy(false);
    const i = input('while it works');
    await lane.command({ type: 'input', sessionKey: 's1', input: i, mode: 'steer' });
    expect(admitted(events(), i.inputId)).toMatchObject({ disposition: 'queued', queuedWhy: 'harness' });
  });

  it('a command waits for the turn\'s end: `command`; one behind it: `behind` #IN-11', async () => {
    const { lane, events } = await busy(true);
    const c = input('/compact');
    c.channelContext = { ...c.channelContext, nativeCommand: true };
    await lane.command({ type: 'input', sessionKey: 's1', input: c, mode: 'queue' });
    expect(admitted(events(), c.inputId)).toMatchObject({ disposition: 'queued', queuedWhy: 'command' });
    const j = input('after the compact');
    await lane.command({ type: 'input', sessionKey: 's1', input: j, mode: 'queue' });
    expect(admitted(events(), j.inputId)).toMatchObject({ disposition: 'queued', queuedWhy: 'behind' });
  });

  it('a harness that steers: queued on request is `asked`; a steer it could not take says why, as its notice does #IN-11', async () => {
    const harness = new ManualHarness({ ...(await new ManualHarness().probe()).caps, steer: 'native' });
    const { lane, events } = setup({ harness });
    await lane.command({ type: 'input', sessionKey: 's1', input: input('first', { principal: 'fake:alice' }), mode: 'queue' });
    await until(() => harness.session !== undefined && harness.session.starts.length === 1);
    const q = input('later');
    await lane.command({ type: 'input', sessionKey: 's1', input: q, mode: 'queue' });
    expect(admitted(events(), q.inputId)).toMatchObject({ disposition: 'queued', queuedWhy: 'asked' });
    const behind = input('after that one');
    await lane.command({ type: 'input', sessionKey: 's1', input: behind, mode: 'steer' });
    expect(admitted(events(), behind.inputId)).toMatchObject({ disposition: 'queued', queuedWhy: 'behind' });
    harness.session!.complete(harness.session!.starts[0]!.turnId, []);
    await until(() => harness.session!.starts.length === 2);
    // Another principal's turn: not theirs to steer.
    const other = input('from bob', { principal: 'fake:bob' });
    harness.session!.complete(harness.session!.starts[1]!.turnId, []);
    await until(() => harness.session!.starts.length === 3);
    await lane.command({ type: 'input', sessionKey: 's1', input: other, mode: 'steer' });
    expect(admitted(events(), other.inputId)).toMatchObject({ disposition: 'queued', queuedWhy: 'not_owner' });
    expect((bodies(events(), 'notice') as BodyOf<'notice'>[]).some((n) => n.message === 'steer degraded to queue: not_turn_owner')).toBe(true);
  });

  it('a new turn says nothing #IN-11', async () => {
    const harness = new PaneHarness();
    const { lane, events, hub } = setup({ harness, observable: true });
    hub.append('s1', draft({ t: 'session.bound', nativeId: 'm_x/u1', observe: decl(true) }));
    const i = input('hello');
    await lane.command({ type: 'input', sessionKey: 's1', input: i, mode: 'steer' });
    expect(admitted(events(), i.inputId)).toMatchObject({ disposition: 'new_turn' });
    expect(admitted(events(), i.inputId)!.queuedWhy).toBeUndefined();
  });
});
