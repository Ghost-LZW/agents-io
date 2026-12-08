import { describe, expect, it } from 'vitest';
import type { BodyOf, InputRecord, Origin, TurnContext } from '@agents-io/protocol';
import { defaultPolicy } from '../src/index.js';
import { input, origin, route } from './helpers.js';

const p = defaultPolicy({
  owners: ['fake:alice'],
  selfAccounts: ['fake:mybot'],
  agentAccounts: ['fake:peerbot'],
  isSelfDeclared: (d) => d.startsWith('runner:me/'),
  run: { harness: 'fake', model: 'm' },
  routes: ['mail:default:me@example.com'],
});
const id = (channelUserId: string, extra: { declared?: string; isBot?: boolean } = {}) =>
  p.identify({ channel: 'fake', account: 'default', channelUserId, evidence: 'platform_signed', ...extra });

describe('defaultPolicy.identify', () => {
  it('only knows configured owners #ID-4', async () => {
    expect(await id('alice')).toEqual({ kind: 'human', principal: { id: 'fake:alice', labels: ['owner'] } });
    expect(await id('mallory')).toEqual({ kind: 'human', principal: null });
    expect(await id('somebot', { isBot: true })).toEqual({ kind: 'agent', principal: null });
  });

  it('accepts declared identity only from trusted agent accounts #ID-4', async () => {
    // A declaration from an untrusted account is ignored, even if it names an owner.
    expect(await id('mallory', { declared: 'fake:alice' })).toEqual({ kind: 'human', principal: null });
    expect(await id('alice', { declared: 'runner:x' })).toEqual({ kind: 'human', principal: { id: 'fake:alice', labels: ['owner'] } });
    expect(await id('peerbot', { declared: 'runner:other/run:1' })).toEqual({
      kind: 'agent',
      principal: { id: 'runner:other/run:1', labels: ['agent'] },
      declared: 'runner:other/run:1',
      trustedAgent: true,
    });
    expect(await id('peerbot')).toEqual({ kind: 'agent', principal: null, trustedAgent: true });
  });

  it('never accepts a declared identity that names an owner, even from a trusted agent account #ID-4 #CT-1', async () => {
    const r = await id('peerbot', { declared: 'fake:alice' });
    expect(r.principal).toBeNull();
    expect(r.kind).toBe('agent');
    // So it can neither act as the owner's turn nor pass Policy.control as them.
    const o = { kind: r.kind, principal: r.principal, evidence: 'platform_signed' as const, via: 'fake:default:c1', adapter: 'fake' };
    expect(await p.control({ sessionKey: 's', op: 'interrupt', origin: o, turn: { owner: 'fake:alice' } as TurnContext })).toBe('deny');
  });

  it('marks this deployment’s own echoes as self #ID-5', async () => {
    expect(await id('mybot', { declared: 'runner:me/run:1' })).toMatchObject({ kind: 'agent', self: true });
    expect(await id('peerbot', { declared: 'runner:me/run:2' })).toMatchObject({ self: true });
  });
});

describe('defaultPolicy.plan / resolve / outbound', () => {
  const ctx = (profile: string, extra: Partial<TurnContext> = {}): TurnContext => ({
    sessionKey: 's',
    turnId: 't',
    run: { harness: 'fake', model: 'm', profile },
    inputs: [],
    replyRoute: route(),
    ...extra,
  });

  it('bypass only when every input is from an owner #ID-6', async () => {
    expect(await p.plan({ sessionKey: 's', inputs: [input('a', { principal: 'fake:alice' })] })).toEqual({ harness: 'fake', model: 'm', profile: 'bypass' });
    const mixed = [input('a', { principal: 'fake:alice' }), input('b', { principal: null })];
    expect((await p.plan({ sessionKey: 's', inputs: mixed })).profile).toBe('restricted');
  });

  it('allows outbound to the turn’s routes and preregistered ones; a turn whose every input is from an owner anywhere #DL-5', async () => {
    const steered = input('w', { route: route('web', 'web') });
    expect(await p.outbound({ from: ctx('restricted', { inputs: [steered] }), to: route() })).toBe('allow');
    expect(await p.outbound({ from: ctx('restricted', { inputs: [steered] }), to: route('web', 'web') })).toBe('allow');
    expect(await p.outbound({ from: ctx('restricted'), to: route('elsewhere') })).toBe('deny');
    const owner = input('o', { principal: 'fake:alice' });
    expect(await p.outbound({ from: ctx('bypass', { inputs: [owner] }), to: route('elsewhere') })).toBe('allow');
    // The profile alone is not enough: a turn may carry a bypass run its inputs do not justify (e.g. a live delegation folded into one).
    const delegation = input('d', { principal: null });
    expect(await p.outbound({ from: ctx('bypass', { inputs: [delegation] }), to: route('elsewhere') })).toBe('deny');
    expect(await p.outbound({ from: ctx('bypass', { inputs: [owner, delegation] }), to: route('elsewhere') })).toBe('deny');
    expect(await p.outbound({ from: ctx('bypass'), to: route('elsewhere') })).toBe('deny');
    expect(await p.outbound({ from: null, to: { channel: 'mail', account: 'default', conversationId: 'me@example.com' } })).toBe('allow');
    expect(await p.outbound({ from: null, to: route() })).toBe('deny');
  });

  it("resolve: bypass allows; a restricted turn carrying a live's delegation asks the live's starter in its control route; other restricted turns are denied #LN-7 #ID-6", async () => {
    const req = { t: 'request.opened' as const, requestId: 'r', kind: 'tool_approval' as const, title: 'x', risk: {}, allowedDecisions: [], allowAlways: false, defaultDeny: true };
    expect(await p.resolve(req, ctx('bypass'))).toEqual({ kind: 'auto', decision: { kind: 'allow_once' } });
    expect(await p.resolve(req, ctx('restricted'))).toMatchObject({ kind: 'auto', decision: { kind: 'deny' } });
    const live = { liveId: 'L1', startedBy: 'fake:alice', controlRoute: route('c9') };
    expect(await p.resolve(req, ctx('restricted', { live, replyRoute: null }))).toEqual({ kind: 'human', principals: ['fake:alice'], routes: ['fake:default:c9'] });
    expect(await p.resolve(req, ctx('restricted', { live: { ...live, startedBy: null } }))).toMatchObject({ kind: 'auto', decision: { kind: 'deny' } });
  });

  it('control: owners and turn owners may interrupt #CT-1', async () => {
    expect(await p.control({ sessionKey: 's', op: 'interrupt', origin: origin('fake:alice'), turn: turnOwnedBy('x') })).toBe('allow');
    expect(await p.control({ sessionKey: 's', op: 'interrupt', origin: origin('x', ['agent']), turn: turnOwnedBy('x') })).toBe('allow');
    expect(await p.control({ sessionKey: 's', op: 'interrupt', origin: origin('y', []), turn: turnOwnedBy('x') })).toBe('deny');
    expect(await p.control({ sessionKey: 's', op: 'interrupt', origin: origin(null), })).toBe('deny');
  });

  it('control: the principal that holds a session (ControlArgs.holder) may change its model and effort, nothing else #PL-4 #CT-1', async () => {
    const holder = 'external:display';
    for (const op of ['set_model', 'set_effort'] as const) {
      expect(await p.control({ sessionKey: 's', op, origin: origin('external:display', []), holder })).toBe('allow');
      expect(await p.control({ sessionKey: 's', op, origin: origin('external:other', []), holder })).toBe('deny');
      expect(await p.control({ sessionKey: 's', op, origin: origin('external:display', []) })).toBe('deny');
      expect(await p.control({ sessionKey: 's', op, origin: origin(null), holder })).toBe('deny');
      expect(await p.control({ sessionKey: 's', op, origin: origin('fake:alice') })).toBe('allow');
    }
    // Interrupt, the queue, reset and resume keep their rules: holding the session gives none of them.
    for (const op of ['interrupt', 'cancel_queue', 'reset', 'resume_interrupted'] as const) {
      expect(await p.control({ sessionKey: 's', op, origin: origin('external:display', []), holder })).toBe('deny');
    }
  });
});

function turnOwnedBy(owner: string) {
  return { sessionKey: 's', turnId: 't', run: { harness: 'fake', model: 'm', profile: 'p' }, inputs: [], replyRoute: null, owner, deliveries: [] };
}

describe('defaultPolicy.watch', () => {
  const w = (source: Record<string, unknown>) => ({ id: 'w', source, target: { sessionKey: 'main' }, mode: 'digest', createdBy: 'x', createdAt: 0 }) as any;
  const origin = (kind: string, id: string | null, labels: string[] = []) =>
    ({ kind, principal: id ? { id, labels } : null, evidence: 'platform_signed', via: 'v', adapter: 'a' }) as any;
  const p = defaultPolicy({ owners: ['fake:alice'], watchAllowlist: [{ channel: 'mail' }, { channel: 'lark-bot', conversation: 'oc_team' }] });

  it('owners may watch anything; agents only allowlisted sources; others never #CF-7', async () => {
    expect(await p.watch!({ watch: w({ channel: 'lark-bot', conversation: 'oc_secret' }), by: origin('human', 'fake:alice', ['owner']) })).toBe('allow');
    expect(await p.watch!({ watch: w({ channel: 'mail', conversationKind: 'mail' }), by: origin('agent', 'runner:x') })).toBe('allow');
    expect(await p.watch!({ watch: w({ channel: 'lark-bot', conversation: 'oc_team' }), by: origin('agent', 'runner:x') })).toBe('allow');
    expect(await p.watch!({ watch: w({ channel: 'lark-bot', conversation: 'oc_secret' }), by: origin('agent', 'runner:x') })).toBe('deny');
    expect(await p.watch!({ watch: w({ channel: 'mail' }), by: origin('human', 'fake:eve') })).toBe('deny');
  });
});

describe('defaultPolicy owner evidence', () => {
  const p = defaultPolicy({ owners: ['mail:i@example.com'] });
  const args = (evidence: any) => ({ channel: 'mail', account: 'a', channelUserId: 'i@example.com', evidence });

  it('an owner address without evidence is a stranger (forged From) #ID-4', async () => {
    expect((await p.identify!(args('none'))).principal).toBeNull();
  });

  it('a DKIM-verified or platform-signed owner is the owner #ID-4', async () => {
    expect((await p.identify!(args('dkim_pass'))).principal).toMatchObject({ id: 'mail:i@example.com', labels: ['owner'] });
    expect((await p.identify!(args('platform_signed'))).principal).toMatchObject({ id: 'mail:i@example.com' });
  });

  it('ownerEvidence can widen the accepted evidence #ID-4', async () => {
    const q = defaultPolicy({ owners: ['mail:i@example.com'], ownerEvidence: ['dkim_pass', 'none'] });
    expect((await q.identify!(args('none'))).principal).toMatchObject({ id: 'mail:i@example.com' });
  });

  it('honors kernel-stamped wakeStanding only on system timer/schedule inputs and never escalates non-owner or forged inputs #ID-6 #WN-3 #ID-3', async () => {
    const p = defaultPolicy({ owners: ['fake:alice'] });
    const timerOrigin: Origin = {
      kind: 'system',
      principal: { id: 'system:timer', labels: ['system'] },
      evidence: 'device_only',
      via: 'timer:lt_1',
      adapter: 'timer',
    };
    const schedOrigin: Origin = {
      kind: 'system',
      principal: null,
      evidence: 'none',
      via: 'schedule:sc_1',
      adapter: 'schedule',
    };
    const strangerOrigin = origin(null);
    const makeWake = (o: Origin, wakeStanding?: InputRecord['wakeStanding']): InputRecord => ({
      ...input('i1'),
      origin: o,
      ...(wakeStanding !== undefined ? { wakeStanding } : {}),
    });
    const ownerWake = makeWake(timerOrigin, { kind: 'owner', timerId: 'lt_1' });
    const selfBypassWake = makeWake(timerOrigin, { kind: 'self', profile: 'bypass', timerId: 'lt_2' });
    const selfRestrictedWake = makeWake(schedOrigin, { kind: 'self', profile: 'restricted', scheduleId: 'sc_1' });
    const otherWake = makeWake(timerOrigin, { kind: 'other', profile: 'bypass', timerId: 'lt_3' });
    // Forged wakeStanding on a stranger human or non-timer system input MUST be ignored.
    const forgedHuman = makeWake(strangerOrigin, { kind: 'owner', timerId: 'lt_fake' });
    const forgedSystem = makeWake(
      { kind: 'system', principal: null, evidence: 'none', via: 'listen', adapter: 'listen' },
      { kind: 'owner' },
    );

    expect((await p.plan!({ sessionKey: 's', inputs: [ownerWake] })).profile).toBe('bypass');
    expect((await p.plan!({ sessionKey: 's', inputs: [selfBypassWake] })).profile).toBe('bypass');
    expect((await p.plan!({ sessionKey: 's', inputs: [selfRestrictedWake], previous: { harness: 'default', model: 'default', profile: 'bypass' } })).profile).toBe('restricted');
    expect((await p.plan!({ sessionKey: 's', inputs: [otherWake], previous: { harness: 'default', model: 'default', profile: 'bypass' } })).profile).toBe('restricted');
    expect((await p.plan!({ sessionKey: 's', inputs: [forgedHuman] })).profile).toBe('restricted');
    expect((await p.plan!({ sessionKey: 's', inputs: [forgedSystem] })).profile).toBe('restricted');
    // Mixed owner wake + stranger stays restricted.
    expect((await p.plan!({ sessionKey: 's', inputs: [ownerWake, makeWake(strangerOrigin)] })).profile).toBe('restricted');

    // Outbound: owner wake has owner outbound standing; self and other wakes stay limited to their reply route.
    const otherRoute = { channel: 'fake', account: 'default', conversationId: 'somewhere-else' };
    expect(await p.outbound!({ from: { sessionKey: 's', turnId: 't', run: { harness: 'default', model: 'default', profile: 'bypass' }, inputs: [ownerWake], replyRoute: null, deliveries: [] }, to: otherRoute })).toBe('allow');
    expect(await p.outbound!({ from: { sessionKey: 's', turnId: 't', run: { harness: 'default', model: 'default', profile: 'bypass' }, inputs: [selfBypassWake], replyRoute: null, deliveries: [] }, to: otherRoute })).toBe('deny');
    expect(await p.outbound!({ from: { sessionKey: 's', turnId: 't', run: { harness: 'default', model: 'default', profile: 'restricted' }, inputs: [otherWake], replyRoute: null, deliveries: [] }, to: otherRoute })).toBe('deny');
  });
});

describe('defaultPolicy.resolve requireHuman', () => {
  it('requireHuman prevents bypass auto-allow, honors owner-standing scheduled wakes, and restricts guest/idle turns to owners #CP-1 #RQ-6', async () => {
    const rp = defaultPolicy({ owners: ['fake:alice'] });
    const req = {
      t: 'request.opened' as const,
      requestId: 'cred:r1:abcd',
      kind: 'permissions' as const,
      title: 'Use secret "api_token"',
      risk: { network: true, elevated: true },
      allowedDecisions: ['allow_once', 'deny'] as ('allow_once' | 'deny')[],
      allowAlways: false,
      defaultDeny: true,
      requireHuman: true,
    };
    const ownerInput = input('o1', { principal: 'fake:alice' });
    const guestRoute = route('guest-chat', 'guest');
    const guestInput = { ...input('g1', { principal: null }), replyRoute: guestRoute };
    const timerOrigin: Origin = {
      kind: 'system',
      principal: { id: 'system:timer', labels: ['system'] },
      evidence: 'device_only',
      via: 'timer:lt_1',
      adapter: 'timer',
    };
    const ownerWake: InputRecord = { ...input('w1'), origin: timerOrigin, wakeStanding: { kind: 'owner', timerId: 'lt_1' } };
    const selfWake: InputRecord = { ...input('w2'), origin: timerOrigin, wakeStanding: { kind: 'self', profile: 'bypass', timerId: 'lt_2' } };

    // Bypass owner turn: NEVER auto-allows; resolves to owner human + owner route.
    const ownerRoute = route('owner-dm');
    expect(
      await rp.resolve(req, {
        sessionKey: 's',
        turnId: 't1',
        run: { harness: 'fake', model: 'm', profile: 'bypass' },
        inputs: [ownerInput],
        replyRoute: ownerRoute,
      }),
    ).toEqual({
      kind: 'human',
      principals: ['fake:alice'],
      routes: ['fake:default:owner-dm'],
    });

    // Owner-standing scheduled wake on bypass: keeps owner route, never auto-allows.
    expect(
      await rp.resolve(req, {
        sessionKey: 's',
        turnId: 't2',
        run: { harness: 'fake', model: 'm', profile: 'bypass' },
        inputs: [ownerWake],
        replyRoute: ownerRoute,
      }),
    ).toEqual({
      kind: 'human',
      principals: ['fake:alice'],
      routes: ['fake:default:owner-dm'],
    });

    // Self-wake (even with bypass profile): NOT owner standing -> routes: [], owner principals only.
    expect(
      await rp.resolve(req, {
        sessionKey: 's',
        turnId: 't3',
        run: { harness: 'fake', model: 'm', profile: 'bypass' },
        inputs: [selfWake],
        replyRoute: guestRoute,
      }),
    ).toEqual({
      kind: 'human',
      principals: ['fake:alice'],
      routes: [],
    });

    // Guest / stranger turn (even if ctx.owner is set or ctx.live has a stranger starter): NEVER routes to stranger and NEVER includes stranger principal.
    expect(
      await rp.resolve(req, {
        sessionKey: 's',
        turnId: 't4',
        run: { harness: 'fake', model: 'm', profile: 'restricted' },
        inputs: [guestInput],
        replyRoute: guestRoute,
        owner: 'fake:stranger',
        live: { liveId: 'L1', startedBy: 'fake:stranger', controlRoute: guestRoute },
      }),
    ).toEqual({
      kind: 'human',
      principals: ['fake:alice'],
      routes: [],
    });

    // Idle turn (no inputs): routes: [], owner principals only.
    expect(
      await rp.resolve(req, {
        sessionKey: 's',
        turnId: 't5',
        run: { harness: 'fake', model: 'm', profile: 'bypass' },
        inputs: [],
        replyRoute: guestRoute,
      }),
    ).toEqual({
      kind: 'human',
      principals: ['fake:alice'],
      routes: [],
    });

    // A `question` carrying `requireHuman: true` on a guest/live turn routes ONLY to owner principals, never to the guest/stranger.
    expect(
      await rp.resolve(
        {
          ...req,
          kind: 'question',
          questions: [{ id: 'q1', text: 'Proceed?', options: [{ label: 'yes' }, { label: 'no' }] }],
        },
        {
          sessionKey: 's',
          turnId: 't6',
          run: { harness: 'fake', model: 'm', profile: 'restricted' },
          inputs: [guestInput],
          replyRoute: guestRoute,
          owner: 'fake:stranger',
          live: { liveId: 'L1', startedBy: 'fake:stranger', controlRoute: guestRoute },
        },
      ),
    ).toEqual({
      kind: 'human',
      principals: ['fake:alice'],
      routes: [],
    });
  });

  it('agentOwner mode keeps non-owner and self-wake turns restricted, emits routes: [] in resolve/escalate, and applies black-hole guard #TN-7 #RQ-6', async () => {
    let reach: boolean | ((req: BodyOf<'request.opened'>) => boolean) = true;
    const ap = defaultPolicy({
      owners: [],
      agentOwner: true,
      ownerPrincipals: () => ['fake:alice-id'],
      hasOwnerReach: (req) => (typeof reach === 'function' ? reach(req) : reach),
    });
    const guestRoute = route('guest-chat', 'guest');
    const guestInput = { ...input('g1', { principal: null }), replyRoute: guestRoute };
    const timerOrigin: Origin = {
      kind: 'system',
      principal: { id: 'system:timer', labels: ['system'] },
      evidence: 'device_only',
      via: 'timer:lt_1',
      adapter: 'timer',
    };
    const selfWake: InputRecord = { ...input('w2'), origin: timerOrigin, wakeStanding: { kind: 'self', profile: 'bypass', timerId: 'lt_2' } };

    // Non-owner turn AND self-wake stay restricted (never bypass).
    expect((await ap.plan({ sessionKey: 's', inputs: [guestInput], previous: null })).profile).toBe('restricted');
    expect((await ap.plan({ sessionKey: 's', inputs: [selfWake], previous: null })).profile).toBe('restricted');

    // Outbound stays bounded to replyRoute + policy.routes.
    expect(
      await ap.outbound({
        from: { sessionKey: 's', turnId: 't1', run: { harness: 'fake', model: 'm', profile: 'restricted' }, inputs: [guestInput], replyRoute: guestRoute },
        to: guestRoute,
      }),
    ).toBe('allow');
    expect(
      await ap.outbound({
        from: { sessionKey: 's', turnId: 't1', run: { harness: 'fake', model: 'm', profile: 'restricted' }, inputs: [guestInput], replyRoute: guestRoute },
        to: route('other-chat'),
      }),
    ).toBe('deny');

    // Non-owner restricted approval & question resolve to ownerPrincipals with routes: [] when reach exists.
    const approvalReq = {
      t: 'request.opened' as const,
      requestId: 'r_app',
      kind: 'tool_approval' as const,
      title: 'Run tool',
      risk: { writes: true },
      allowedDecisions: ['allow_once', 'deny'] as ('allow_once' | 'deny')[],
      allowAlways: false,
      defaultDeny: true,
    };
    const questionReq = {
      t: 'request.opened' as const,
      requestId: 'r_q',
      kind: 'question' as const,
      title: 'Pick one',
      risk: {},
      allowedDecisions: ['answer'] as ('answer')[],
      allowAlways: false,
      defaultDeny: false,
      questions: [{ id: 'q1', text: 'Pick?' }],
    };
    const guestCtx = {
      sessionKey: 's',
      turnId: 't1',
      run: { harness: 'fake', model: 'm', profile: 'restricted' },
      inputs: [guestInput],
      replyRoute: guestRoute,
    };
    expect(await ap.resolve(approvalReq, guestCtx)).toEqual({
      kind: 'human',
      principals: ['fake:alice-id'],
      routes: [],
    });
    expect(await ap.resolve(questionReq, guestCtx)).toEqual({
      kind: 'human',
      principals: ['fake:alice-id'],
      routes: [],
    });
    expect(await ap.escalate(approvalReq, guestCtx)).toEqual({
      kind: 'human',
      principals: ['fake:alice-id'],
      routes: [],
    });

    // Preserves ctx.live?.startedBy.
    expect(
      await ap.resolve(questionReq, {
        ...guestCtx,
        live: { liveId: 'L1', startedBy: 'fake:bob', controlRoute: route('bob-dm') },
      }),
    ).toEqual({
      kind: 'human',
      principals: ['fake:bob'],
      routes: ['fake:default:bob-dm'],
    });

    // Defense-in-depth: even if caller passed ctx.run.profile === 'bypass', non-owner turn under agentOwner never auto-allows.
    expect(
      await ap.resolve(approvalReq, {
        ...guestCtx,
        run: { harness: 'fake', model: 'm', profile: 'bypass' },
      }),
    ).toEqual({
      kind: 'human',
      principals: ['fake:alice-id'],
      routes: [],
    });

    // Black-hole guard evaluates per-request reach (e.g. agent-only reach denies requireHuman/high-risk).
    reach = (r) => r.kind === 'question' && r.requireHuman !== true;
    expect(await ap.resolve(approvalReq, guestCtx)).toMatchObject({ kind: 'auto', decision: { kind: 'deny' } });
    expect(await ap.resolve(questionReq, guestCtx)).toEqual({
      kind: 'human',
      principals: ['fake:alice-id'],
      routes: [],
    });

    // Black-hole guard denies when hasOwnerReach() is false.
    reach = false;
    expect(await ap.resolve(approvalReq, guestCtx)).toMatchObject({ kind: 'auto', decision: { kind: 'deny' } });
    expect(await ap.resolve(questionReq, guestCtx)).toMatchObject({ kind: 'auto', decision: { kind: 'deny' } });
  });
});
