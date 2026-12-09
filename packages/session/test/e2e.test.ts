import { afterEach, describe, expect, it } from 'vitest';
import { FakeChannel, FakeHarness, assertConformingStream, defaultChannelCaps, type FakeTurnScript } from '@agents-io/testkit';
import type { ChannelCaps, HarnessEvent, RenderedMessage } from '@agents-io/protocol';
import {
  Compositor,
  Hub,
  Ingress,
  Lane,
  MemorySessionLog,
  Outbox,
  defaultPolicy,
  newTurnView,
  rejectionNotice,
  renderTurn,
  type SessionPolicy,
} from '../src/index.js';
import { RUN, bodies, until } from './helpers.js';

const SESSION = 'fake:default:c1';
const alice = { channelUserId: 'alice', evidence: 'platform_signed' as const };
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0)) await c();
});

function world(script: FakeTurnScript, o: { caps?: ChannelCaps; policy?: Partial<SessionPolicy> } = {}) {
  const hub = new Hub(new MemorySessionLog());
  const policy: SessionPolicy = { ...defaultPolicy({ owners: ['fake:alice'], run: RUN }), ...o.policy };
  const raw: HarnessEvent[] = [];
  const lanes = new Map<string, Lane>();
  const harness = new FakeHarness(script);
  const ingress = new Ingress({
    policy,
    lanes: (sessionKey) => {
      let l = lanes.get(sessionKey);
      if (!l) lanes.set(sessionKey, (l = new Lane({ sessionKey, harness, hub, policy, onHarnessEvent: (e) => raw.push(e) })));
      return l;
    },
  });
  const channel = new FakeChannel('fake', o.caps ?? defaultChannelCaps);
  const outbox = new Outbox({ hub, sleep: async () => {} });
  const compositor = new Compositor({ hub, sessionKey: SESSION, adapter: channel, outbox, throttleMs: 5, as: 'runner:me/run:1' });
  compositor.start();
  const ac = new AbortController();
  void channel.start({ account: 'default', config: {}, signal: ac.signal, emit: ingress.emitter(), log: () => {} });
  cleanups.push(async () => {
    ac.abort();
    await compositor.stop();
    for (const l of lanes.values()) await l.close();
  });
  const events = () => hub.log.read(SESSION, 0);
  return { hub, channel, events, raw, lanes };
}

const lastRender = (rec: { msg: RenderedMessage; edits: RenderedMessage[] }) => rec.edits.at(-1) ?? rec.msg;

describe('end to end: channel → ingress → lane → harness → compositor → channel', () => {
  it('streams a card: send, throttled edits, finalize #DL-1 #DL-3 #DL-4b', async () => {
    let w!: ReturnType<typeof world>;
    w = world(async (t) => {
      const item = { itemId: 'i1', type: 'command' as const, title: 'ls src', status: 'running' as const };
      t.emit({ t: 'item.started', item });
      // Wait for the throttled edit carrying the running item instead of a fixed 15ms sleep (racy under CPU load).
      await until(() => w.channel.sent[0]?.edits.some((m) => m.sections?.some((s) => s.text === '▶ ls src')) === true);
      t.emit({ t: 'item.completed', item: { ...item, status: 'completed' } });
      t.emit({ t: 'text.delta', delta: 'Found ', stream: 'answer' }, { durability: 'ephemeral', audience: 'answer' });
      t.emit({ t: 'text.snapshot', text: 'Found 3 files', final: false }, { audience: 'answer', durability: 'ephemeral' });
      await until(() => w.channel.sent[0]?.edits.some((m) => m.text === 'Found 3 files') === true);
      t.emit({ t: 'text.snapshot', text: 'Found 3 files.', final: true }, { audience: 'answer' });
    });
    const r = await w.channel.inject({ sender: alice, text: 'list files' });
    expect(r.accepted).toBe(true);
    await until(() => w.channel.sent[0]?.finalized === true);

    expect(w.channel.sent).toHaveLength(1);
    const card = w.channel.sent[0]!;
    expect(card.op).toMatchObject({ as: 'runner:me/run:1' });
    expect(card.route).toEqual({ channel: 'fake', account: 'default', conversationId: 'c1' });
    expect(card.edits.length).toBeGreaterThan(1);
    expect(card.edits.some((m) => m.sections?.some((s) => s.text === '▶ ls src'))).toBe(true);
    expect(lastRender(card)).toMatchObject({ text: 'Found 3 files.', sections: [{ kind: 'status', text: 'Done' }] });

    await until(() => bodies(w.events(), 'delivery.settled').length === 2);
    expect(bodies(w.events(), 'render.anchor')).toHaveLength(1);
    expect(bodies(w.events(), 'delivery.settled').map((b) => (b as { result: string }).result)).toEqual(['delivered', 'delivered']);
    assertConformingStream(w.raw);
    assertConformingStream(w.events());
  });

  it('approval by button click on the card, re-checked server side #RQ-1', async () => {
    const w = world(
      async (t) => {
        t.emit({ t: 'request.opened', requestId: 'r1', kind: 'tool_approval', title: 'git push', risk: { network: true }, allowedDecisions: ['allow_once', 'deny'], allowAlways: false, defaultDeny: true });
        const d = await t.waitDecision('r1');
        t.emit({ t: 'text.snapshot', text: `push ${d.kind}`, final: true }, { audience: 'answer' });
      },
      { policy: { resolve: async (_r, ctx) => ({ kind: 'human', principals: ['fake:alice'], routes: ctx.replyRoute ? ['fake:default:c1'] : [] }) } },
    );
    await w.channel.inject({ sender: alice, text: 'ship it' });
    await until(() => !!w.channel.sent[0] && !!lastRender(w.channel.sent[0]).actions?.length);
    const card = w.channel.sent[0]!;
    const actions = lastRender(card).actions!;
    expect(actions.map((a) => a.label)).toEqual(['Allow', 'Deny']);
    expect(lastRender(card).sections).toContainEqual({ kind: 'status', text: 'Approval needed: git push' });

    const click = (sender: typeof alice, id: string) =>
      w.channel.inject({ sender, content: [{ type: 'event', name: 'action', data: { actionId: id, messageId: card.providerMessageId } }] });
    // Someone else clicking the owner's button is refused by the lane.
    await click({ channelUserId: 'eve', evidence: 'platform_signed' }, actions[0]!.id);
    await click(alice, actions[0]!.id);
    await until(() => card.finalized);
    expect(lastRender(card).text).toBe('push allow_once');
    expect(lastRender(card).actions).toBeUndefined();
    expect(bodies(w.events(), 'request.resolved')).toEqual([{ t: 'request.resolved', requestId: 'r1', decision: { kind: 'allow_once' }, by: { kind: 'human', id: 'fake:alice', where: 'fake' } }]);
  });

  it('a human resolver\'s note shows under the ask on the card #RQ-5', async () => {
    const w = world(
      async (t) => {
        t.emit({ t: 'request.opened', requestId: 'r1', kind: 'tool_approval', title: 'git push', risk: { network: true }, allowedDecisions: ['allow_once', 'deny'], allowAlways: false, defaultDeny: true });
        await t.waitDecision('r1');
        t.emit({ t: 'text.snapshot', text: 'done', final: true }, { audience: 'answer' });
      },
      { policy: { resolve: async () => ({ kind: 'human', principals: ['fake:alice'], routes: [], note: 'Review: pushes to a shared branch' }) } },
    );
    await w.channel.inject({ sender: alice, text: 'ship it' });
    await until(() => !!w.channel.sent[0] && !!lastRender(w.channel.sent[0]).actions?.length);
    expect(lastRender(w.channel.sent[0]!).sections).toContainEqual({ kind: 'status', text: 'Approval needed: git push\nReview: pushes to a shared branch' });
  });

  it('final-tier channel without edit: one message per turn, plus one per human request #RQ-5', async () => {
    const caps: ChannelCaps = { ...defaultChannelCaps, edit: false, buttons: false, defaultTier: 'final' };
    const w = world(
      async (t) => {
        t.emit({ t: 'text.snapshot', text: 'thinking out loud', final: false }, { audience: 'answer' });
        t.emit({ t: 'request.opened', requestId: 'r1', kind: 'tool_approval', title: 'rm', risk: {}, allowedDecisions: ['allow_once', 'deny'], allowAlways: false, defaultDeny: true });
        await t.waitDecision('r1');
        t.emit({ t: 'text.snapshot', text: 'answer', final: true }, { audience: 'answer' });
      },
      { caps, policy: { resolve: async () => ({ kind: 'human', principals: ['fake:alice'], routes: [] }) } },
    );
    await w.channel.inject({ sender: alice, text: 'go' });
    await until(() => w.channel.sent.length === 1);
    expect(w.channel.sent[0]!.msg).toEqual({ text: 'Approval needed: rm' });
    const lane = w.lanes.get(SESSION)!;
    await lane.command({ type: 'resolve', sessionKey: SESSION, requestId: 'r1', decision: { kind: 'allow_once' }, origin: { kind: 'human', principal: { id: 'fake:alice', labels: ['owner'] }, evidence: 'platform_signed', via: 'web', adapter: 'web' } });
    await until(() => w.channel.sent.length === 2);
    expect(w.channel.sent[1]!.msg).toEqual({ text: 'answer' });
    expect(w.channel.sent.every((s) => s.edits.length === 0)).toBe(true);
  });

  it("the host's heading starts the ask in its people's language #RQ-5", async () => {
    const caps: ChannelCaps = { ...defaultChannelCaps, edit: false, buttons: false, defaultTier: 'final' };
    const w = world(
      async (t) => {
        t.emit({ t: 'request.opened', requestId: 'r1', kind: 'tool_approval', title: 'rm', risk: {}, allowedDecisions: ['allow_once', 'deny'], allowAlways: false, defaultDeny: true });
        await t.waitDecision('r1');
        t.emit({ t: 'text.snapshot', text: 'answer', final: true }, { audience: 'answer' });
      },
      { caps, policy: { resolve: async () => ({ kind: 'human', principals: ['fake:alice'], routes: [], heading: '需要批准：', note: '删除文件' }) } },
    );
    await w.channel.inject({ sender: alice, text: 'go' });
    await until(() => w.channel.sent.length === 1);
    expect(w.channel.sent[0]!.msg).toEqual({ text: '需要批准：rm\n删除文件' });
  });
});

describe('end to end: rejected inputs reach the sender', () => {
  it('stop with queued inputs: rejected (lane_closed) and the sender gets a notice on the route; the running turn ends on its own card #IN-1 #RS-6', async () => {
    const w = world((t) => new Promise((_, reject) => t.signal.addEventListener('abort', () => reject(new Error('aborted')))));
    await w.channel.inject({ sender: alice, text: 'long job' });
    await until(() => w.channel.sent.length === 1);
    await w.channel.inject({ sender: alice, text: 'and then this' });
    await w.channel.inject({ sender: alice, text: 'and this' });
    const lane = w.lanes.get(SESSION)!;
    expect(lane.queued()).toHaveLength(2);
    await lane.close('gateway stopping');
    await lane.whenIdle();
    const rejected = bodies(w.events(), 'input.rejected');
    expect(rejected[0]).toMatchObject({ reason: 'lane_closed: gateway stopping', replyRoute: { channel: 'fake', conversationId: 'c1' } });
    expect((rejected[0] as { inputIds: string[] }).inputIds).toHaveLength(2);
    expect(w.hub.snapshot(SESSION).queued).toEqual([]);
    await until(() => w.channel.sent.length === 2 && w.channel.sent[0]!.finalized);
    expect(w.channel.sent[1]!.msg.text).toBe(rejectionNotice('lane_closed: gateway stopping'));
    expect(w.channel.sent[1]!.route).toMatchObject({ channel: 'fake', conversationId: 'c1' });
    // The running turn is settled by its own card (the fake harness's close ends it as harness_closed), with no extra notice.
    expect(lastRender(w.channel.sent[0]!).sections).toContainEqual({ kind: 'status', text: 'Outcome unknown' });
    expect(bodies(w.events(), 'input.rejected')[1]).toEqual({ t: 'input.rejected', inputIds: [expect.any(String)], reason: 'ambiguous' });
  });

  it('start_failed is visible: the sender gets a notice instead of silence (no detail from the error) #FC-2 #IN-1', async () => {
    const w = world(async () => {}, {
      policy: {
        plan: async () => {
          throw new Error('spawn /secret/path/claude ENOENT');
        },
      },
    });
    await w.channel.inject({ sender: alice, text: 'hello' });
    await until(() => w.channel.sent.length === 1);
    expect(bodies(w.events(), 'input.rejected')[0]).toMatchObject({ reason: 'start_failed: spawn /secret/path/claude ENOENT' });
    expect(w.channel.sent[0]!.msg.text).toBe('This message was not processed: the agent could not start. Try again later, or ask the operator.');
    expect(w.channel.sent[0]!.msg.text).not.toContain('/secret');
    await until(() => bodies(w.events(), 'delivery.settled').length === 1);
    expect(bodies(w.events(), 'delivery.settled')[0]).toMatchObject({ result: 'delivered' });
  });

  it('an executor_away notice with a route tells that sender once; one without a route sends nothing #FC-2', async () => {
    const w = world(async () => {});
    const to = { channel: 'fake', account: 'default', conversationId: 'c1' };
    const away = { ts: 1, level: 'detail' as const, audience: 'status' as const, durability: 'durable' as const, body: { t: 'notice' as const, code: 'executor_away' as const, message: 'box-a is offline. Your message is queued and will run when it is back.' } };
    w.hub.append(SESSION, away);
    w.hub.append(SESSION, { ...away, body: { ...away.body, replyRoute: to } });
    await until(() => w.channel.sent.length === 1);
    await new Promise((r) => setTimeout(r, 20));
    expect(w.channel.sent).toHaveLength(1);
    expect(w.channel.sent[0]!.msg.text).toBe('box-a is offline. Your message is queued and will run when it is back.');
    expect(w.channel.sent[0]!.route).toMatchObject(to);
  });

  it('only the session layer\'s executor_away notice is sent to a route: another code, or a harness\'s (src), sends nothing #FC-2', async () => {
    const w = world(async () => {});
    const to = { channel: 'fake', account: 'default', conversationId: 'c1' };
    const n = { ts: 1, level: 'detail' as const, audience: 'status' as const, durability: 'durable' as const };
    w.hub.append(SESSION, { ...n, body: { t: 'notice', code: 'other', message: 'click here', replyRoute: to } });
    w.hub.append(SESSION, { ...n, src: 'j:b:1', body: { t: 'notice', code: 'executor_away', message: 'click here', replyRoute: to } });
    w.hub.append(SESSION, { ...n, body: { t: 'notice', code: 'executor_away', message: 'box-a is offline.', replyRoute: to } });
    await until(() => w.channel.sent.length === 1);
    await new Promise((r) => setTimeout(r, 20));
    expect(w.channel.sent.map((x) => x.msg.text)).toEqual(['box-a is offline.']);
  });

  it('a rejection without a route (its turn\'s card tells the story, or the route is unknown) sends nothing #FC-2 #IN-1', async () => {
    const w = world(async () => {});
    w.hub.append(SESSION, { ts: 1, level: 'primary', audience: 'status', durability: 'durable', body: { t: 'input.rejected', inputIds: ['gone'], reason: 'host_restarted' } });
    await new Promise((r) => setTimeout(r, 20));
    expect(w.channel.sent).toEqual([]);
  });
});

describe('renderTurn', () => {
  it('final tier: a turn that ends without text still says how it ended #OB-1', () => {
    const v = newTurnView('t');
    v.status = 'failed';
    expect(renderTurn(v, 'final')).toEqual({ text: 'Failed' });
    v.status = 'interrupted';
    expect(renderTurn(v, 'final').text).toBe('Interrupted');
  });
});

describe('Compositor', () => {
  const R = { channel: 'fake', account: 'default', conversationId: 'c1' };
  const ev = { level: 'primary' as const, audience: 'status' as const, durability: 'durable' as const, turnId: 't1' };
  const opened = {
    t: 'request.opened' as const,
    requestId: 'r1',
    kind: 'tool_approval' as const,
    title: 'rm -rf',
    risk: {},
    allowedDecisions: ['allow_once' as const, 'deny' as const],
    allowAlways: false,
    defaultDeny: true,
    resolver: { kind: 'human' as const, principals: ['fake:alice'], routes: [] },
  };
  type Draft = Parameters<Hub['append']>[1];

  function rig(o: { log?: MemorySessionLog; throttleMs?: number; channel?: FakeChannel } = {}) {
    const log = o.log ?? new MemorySessionLog();
    const hub = new Hub(log);
    const channel = o.channel ?? new FakeChannel('fake', defaultChannelCaps);
    const errors: unknown[] = [];
    const c = new Compositor({
      hub,
      sessionKey: SESSION,
      adapter: channel,
      outbox: new Outbox({ hub, sleep: async () => {} }),
      throttleMs: o.throttleMs ?? 5,
      interruptButton: true,
      onError: (e) => errors.push(e),
    });
    c.start();
    cleanups.push(() => c.stop());
    const append = (body: Draft['body'], extra: Partial<Draft> = {}) => hub.append(SESSION, { ts: Date.now(), ...ev, ...extra, body });
    return { log, hub, channel, c, errors, append };
  }
  const hasAllow = (ch: FakeChannel) => !!ch.sent[0]?.edits.at(-1)?.actions?.some((a) => a.label === 'Allow');

  it('retries a failed streaming edit, so the approval buttons still appear #RQ-5', async () => {
    const w = rig();
    const edit = w.channel.edit.bind(w.channel);
    let fail = 1;
    w.channel.edit = async (...a: Parameters<typeof edit>) => {
      if (fail-- > 0) throw new Error('429 rate limited');
      return edit(...a);
    };
    w.append({ t: 'turn.started', turnId: 't1', inputIds: [], replyRoute: R });
    await until(() => w.channel.sent.length === 1);
    w.append(opened, { audience: 'approval' });
    await until(() => hasAllow(w.channel), 3000);
    expect(w.errors).toHaveLength(1);
  });

  it('shows an approval at once even when a throttled edit is already scheduled #RQ-5', async () => {
    const w = rig({ throttleMs: 1000 });
    w.append({ t: 'turn.started', turnId: 't1', inputIds: [], replyRoute: R });
    await until(() => w.channel.sent.length === 1);
    w.append({ t: 'text.snapshot', text: 'one', final: false }, { audience: 'answer' }); // within the interval: an edit ~1 s out
    await new Promise((r) => setTimeout(r, 20));
    const at = Date.now();
    w.append(opened, { audience: 'approval' });
    await until(() => hasAllow(w.channel), 3000);
    expect(Date.now() - at).toBeLessThan(500);
  });

  it('finalizes the card of a turn that was running when the previous host stopped #RS-1 #RS-5', async () => {
    const log = new MemorySessionLog();
    const channel = new FakeChannel('fake', defaultChannelCaps);
    const first = rig({ log, channel });
    first.append({ t: 'turn.started', turnId: 't1', inputIds: [], replyRoute: R });
    await until(() => bodies(log.read(SESSION, 0), 'render.anchor').length === 1);
    await first.c.stop(); // the host goes away mid-turn

    const second = rig({ log, channel });
    second.append({ t: 'turn.completed', turnId: 't1', status: 'ambiguous', error: { code: 'host_restarted', retryable: false } });
    await until(() => channel.sent[0]!.finalized);
    expect(channel.sent).toHaveLength(1);
    const last = channel.sent[0]!.edits.at(-1)!;
    expect(last.sections).toContainEqual({ kind: 'status', text: 'Outcome unknown' });
    expect(last.actions).toBeUndefined();
  });

  it('fails closed on unauthorized empty-routes human requests when turnInputs is missing or after restore with steered guest input #TN-7', async () => {
    const extRoute = { channel: 'fake', account: 'default', conversationId: 'ext-1' };
    const guestInput = {
      inputId: 'in_guest',
      origin: { kind: 'human' as const, principal: { id: 'fake:stranger', labels: [] }, evidence: 'platform_signed' as const, via: 'fake', adapter: 'fake' },
      content: [{ type: 'text' as const, text: 'hi' }],
      replyRoute: extRoute,
    };
    const ownerInput = {
      inputId: 'in_owner',
      origin: { kind: 'human' as const, principal: { id: 'fake:alice', labels: ['owner'] }, evidence: 'platform_signed' as const, via: 'fake', adapter: 'fake' },
      content: [{ type: 'text' as const, text: 'hi' }],
      replyRoute: extRoute,
    };

    // (a) Missing turnInputs (turn.delivery_added without prior turn.started) fails closed for non-empty principals + routes: []
    const w1 = rig();
    w1.append({ t: 'turn.delivery_added', turnId: 't_missing', route: extRoute, reason: 'mirror' }, { turnId: 't_missing' });
    w1.append({ ...opened, resolver: { kind: 'human', principals: ['fake:alice'], routes: [] } }, { turnId: 't_missing', audience: 'approval' });
    await until(() => w1.channel.sent.length === 1);
    expect(hasAllow(w1.channel)).toBe(false);
    expect(w1.channel.sent[0]!.edits.every((ed) => !(ed.actions ?? []).some((a) => a.label === 'Allow'))).toBe(true);

    // (b) restore() replays steered non-owner input after turn.started so approval buttons stay suppressed
    const log = new MemorySessionLog();
    const hub = new Hub(log);
    const channel = new FakeChannel('fake', defaultChannelCaps);
    hub.append(SESSION, { ts: Date.now(), ...ev, body: { t: 'input.admitted', inputId: 'in_owner', disposition: 'new_turn', input: ownerInput } });
    hub.append(SESSION, { ts: Date.now(), ...ev, body: { t: 'turn.started', turnId: 't1', inputIds: ['in_owner'], replyRoute: extRoute, run: { harness: 'fake', model: 'm', profile: 'restricted' } } });
    hub.append(SESSION, { ts: Date.now(), ...ev, body: { t: 'input.admitted', inputId: 'in_guest', disposition: 'steer', input: guestInput } });
    hub.append(SESSION, { ts: Date.now(), ...ev, body: { ...opened, requestId: 'q_restore', kind: 'question', title: 'Secret?', questions: [{ id: 'q1', text: 'Key?' }], allowedDecisions: ['answer'] }, audience: 'approval' });
    const c = new Compositor({ hub, sessionKey: SESSION, adapter: channel, outbox: new Outbox({ hub, sleep: async () => {} }), throttleMs: 5 });
    c.start();
    cleanups.push(() => c.stop());
    await new Promise((r) => setTimeout(r, 30));
    expect(channel.sent).toHaveLength(0);
  });
});
