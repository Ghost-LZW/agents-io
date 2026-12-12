import { describe, expect, it } from 'vitest';
import { fakeEnvelope } from '@agents-io/testkit';
import type {
  Binding,
  BindingMatch,
  BindingTable,
  InboundEnvelope,
  InputRecord,
  Origin,
} from '@agents-io/protocol';
import {
  Router,
  RouterError,
  matches,
  type AgentSpec,
  type FrontRequest,
  type RouterOptions,
} from '../src/index.js';

const AGENTS: AgentSpec[] = [
  { name: 'assistant' },
  { name: 'ops', sessionPrefix: 'ops/', mainSession: 'ops-home' },
  { name: 'executor', mode: 'task' },
];
const OWNER: Origin = {
  kind: 'human',
  principal: { id: 'fake:alice', labels: ['owner'] },
  evidence: 'platform_signed',
  via: 'fake:default:c1',
  adapter: 'fake',
};

const table = (bindings: Binding[], extra: Partial<BindingTable> = {}): BindingTable => ({
  version: 'v1',
  bindings,
  identities: [],
  ...extra,
});
const makeRouter = (o: Partial<RouterOptions> = {}) =>
  new Router({ agents: AGENTS, defaultAgent: 'assistant', ...o });

const makeInput = (
  env: InboundEnvelope,
  origin: Origin = OWNER,
  overrides: Partial<InputRecord> = {},
): InputRecord => ({
  inputId: overrides.inputId ?? 'in1',
  origin,
  content: env.content,
  replyRoute: env.replyRoute,
  channelContext: {},
  ...overrides,
});

describe('BindingMatch extended predicates', () => {
  it('matches by sourceKind (including unknown normalization and empty unset list)', () => {
    const env = fakeEnvelope({ text: 'hello' });
    const webhookInput = makeInput(env, OWNER, { source: { kind: 'webhook', webhook: 'deploy' } });
    const timerInput = makeInput(env, OWNER, { source: { kind: 'timer' } });
    const noSourceInput = makeInput(env, OWNER);
    const bogusSourceInput = makeInput(env, OWNER, {
      source: { kind: 'unrecognized_kind' as never },
    });

    expect(matches({ sourceKind: ['webhook', 'pr_event'] }, env, OWNER, new Set(), webhookInput)).toBe(true);
    expect(matches({ sourceKind: ['webhook', 'pr_event'] }, env, OWNER, new Set(), timerInput)).toBe(false);
    expect(matches({ sourceKind: ['unknown'] }, env, OWNER, new Set(), noSourceInput)).toBe(true);
    expect(matches({ sourceKind: ['unknown'] }, env, OWNER, new Set(), bogusSourceInput)).toBe(true);
    expect(matches({ sourceKind: ['channel'] }, env, OWNER, new Set(), bogusSourceInput)).toBe(false);
    // Empty array counts as unset.
    expect(matches({ sourceKind: [] }, env, OWNER, new Set(), timerInput)).toBe(true);
  });

  it('matches by provider via source.provider or provider channel account', () => {
    const regularEnv = fakeEnvelope({ channel: 'fake', account: 'bot1', text: 'hi' });
    const withSource = makeInput(regularEnv, OWNER, {
      source: { kind: 'extension_event', provider: 'github' },
    });
    const withoutSource = makeInput(regularEnv, OWNER);
    const providerEnv = fakeEnvelope({ channel: 'provider', account: 'linear', text: 'issue' });
    const providerInput = makeInput(providerEnv, OWNER, {
      source: { kind: 'extension_event' },
    });

    expect(matches({ provider: 'github' }, regularEnv, OWNER, new Set(), withSource)).toBe(true);
    expect(matches({ provider: 'gitlab' }, regularEnv, OWNER, new Set(), withSource)).toBe(false);
    expect(matches({ provider: 'bot1' }, regularEnv, OWNER, new Set(), withoutSource)).toBe(false);
    expect(matches({ provider: 'linear' }, providerEnv, OWNER, new Set(), providerInput)).toBe(true);
    expect(matches({ provider: 'other' }, providerEnv, OWNER, new Set(), providerInput)).toBe(false);
  });

  it('matches by webhook via source.webhook or http-webhook account / conversation.id', () => {
    const regularEnv = fakeEnvelope({ channel: 'fake', account: 'hook1', conversation: { id: 'hook2', kind: 'dm' }, text: 'hi' });
    const withSource = makeInput(regularEnv, OWNER, {
      source: { kind: 'webhook', webhook: 'ci-build' },
    });
    const webhookEnv = fakeEnvelope({
      channel: 'http-webhook',
      account: 'acct-hook',
      conversation: { id: 'conv-hook', kind: 'dm' },
      text: 'payload',
    });
    const webhookInput = makeInput(webhookEnv, OWNER, { source: { kind: 'webhook' } });

    expect(matches({ webhook: 'ci-build' }, regularEnv, OWNER, new Set(), withSource)).toBe(true);
    expect(matches({ webhook: 'hook1' }, regularEnv, OWNER, new Set(), withSource)).toBe(false);
    expect(matches({ webhook: 'acct-hook' }, webhookEnv, OWNER, new Set(), webhookInput)).toBe(true);
    expect(matches({ webhook: 'conv-hook' }, webhookEnv, OWNER, new Set(), webhookInput)).toBe(true);
    expect(matches({ webhook: 'other-hook' }, webhookEnv, OWNER, new Set(), webhookInput)).toBe(false);
  });

  it('matches by chainId from cause.chain with fallback to source.chainId', () => {
    const env = fakeEnvelope({ text: 'relay' });
    const fromCause = makeInput(env, OWNER, {
      cause: { peer: 'a/s1', basis: 'internal', hop: 2, chain: 'chain-cause' },
      source: { kind: 'agent_send', chainId: 'chain-source', hop: 2 },
    });
    const fromSourceOnly = makeInput(env, OWNER, {
      source: { kind: 'conversation_relay', chainId: 'chain-src' },
    });
    const none = makeInput(env, OWNER);

    expect(matches({ chainId: 'chain-cause' }, env, OWNER, new Set(), fromCause)).toBe(true);
    // cause.chain takes precedence over source.chainId
    expect(matches({ chainId: 'chain-source' }, env, OWNER, new Set(), fromCause)).toBe(false);
    expect(matches({ chainId: 'chain-src' }, env, OWNER, new Set(), fromSourceOnly)).toBe(true);
    expect(matches({ chainId: 'chain-src' }, env, OWNER, new Set(), none)).toBe(false);
  });

  it('matches by hop constraints (eq, min, max, range, default 0)', () => {
    const env = fakeEnvelope({ text: 'msg' });
    const hop0 = makeInput(env, OWNER);
    const hop2Source = makeInput(env, OWNER, { source: { kind: 'agent_send', hop: 2 } });
    const hop4Cause = makeInput(env, OWNER, {
      cause: { peer: 'a/s1', basis: 'internal', hop: 4, chain: 'c1' },
      source: { kind: 'agent_send', hop: 1 },
    });

    expect(matches({ hop: { eq: 0 } }, env, OWNER, new Set(), hop0)).toBe(true);
    expect(matches({ hop: { min: 1 } }, env, OWNER, new Set(), hop0)).toBe(false);
    expect(matches({ hop: { max: 0 } }, env, OWNER, new Set(), hop0)).toBe(true);

    expect(matches({ hop: { eq: 2 } }, env, OWNER, new Set(), hop2Source)).toBe(true);
    expect(matches({ hop: { min: 1, max: 3 } }, env, OWNER, new Set(), hop2Source)).toBe(true);
    expect(matches({ hop: { min: 3 } }, env, OWNER, new Set(), hop2Source)).toBe(false);

    // cause.hop wins over source.hop
    expect(matches({ hop: { eq: 4 } }, env, OWNER, new Set(), hop4Cause)).toBe(true);
    expect(matches({ hop: { max: 3 } }, env, OWNER, new Set(), hop4Cause)).toBe(false);
    expect(matches({ hop: { min: 4, max: 4 } }, env, OWNER, new Set(), hop4Cause)).toBe(true);
  });

  it('combines existing and extended predicates and records matchedCriteria only when used', async () => {
    const r = makeRouter({
      config: table([
        {
          id: 'plain',
          match: { channel: 'http-webhook', keywords: ['deploy'] },
          on: 'context',
          session: { key: 'plain-sess' },
        },
        {
          id: 'extended',
          match: {
            sourceKind: ['webhook', 'pr_event'],
            webhook: 'deploy-prod',
            provider: 'ci-runner',
            chainId: 'ch-42',
            hop: { min: 1, max: 3 },
            labels: ['owner'],
          },
          on: 'dispatch',
          session: { key: 'ext-sess' },
        },
      ]),
    });
    const env = fakeEnvelope({
      channel: 'http-webhook',
      account: 'deploy-prod',
      text: 'please deploy now',
    });
    const input = makeInput(env, OWNER, {
      inputId: 'in-comb',
      cause: { peer: 'a/s', basis: 'internal', hop: 2, chain: 'ch-42' },
      source: { kind: 'webhook', webhook: 'deploy-prod', provider: 'ci-runner', chainId: 'ch-42', hop: 2 },
    });

    const d = await r.route(env, OWNER, input);
    expect(d.deliveries.map((x) => [x.bindingId, x.sessionKey])).toEqual([
      ['plain', 'plain-sess'],
      ['extended', 'ext-sess'],
    ]);
    const plainEntry = d.explanation.matched.find((m) => m.bindingId === 'plain')!;
    const extEntry = d.explanation.matched.find((m) => m.bindingId === 'extended')!;
    expect(plainEntry.matchedCriteria).toBeUndefined();
    expect(extEntry.matchedCriteria).toEqual({
      sourceKind: 'webhook',
      provider: 'ci-runner',
      webhook: 'deploy-prod',
      chainId: 'ch-42',
      hop: 2,
    });
    r.close();
  });
});

describe('Router validate / validateTable for routing extensions', () => {
  it('rejects invalid sourceKind, malformed hop, and fallbackSession: "front"', () => {
    const r = makeRouter();
    const checkBad = (bindings: Binding[], pattern: RegExp) => {
      expect(() => r.validateTable(table(bindings))).toThrow(RouterError);
      expect(() => r.validateTable(table(bindings))).toThrow(pattern);
    };

    checkBad(
      [{ id: 'bad-kind', match: { sourceKind: ['super_admin' as never] }, on: 'dispatch' }],
      /invalid config table|unknown sourceKind/,
    );
    checkBad(
      [{ id: 'neg-min', match: { hop: { min: -1 } }, on: 'dispatch' }],
      /invalid config table|hop/,
    );
    checkBad(
      [{ id: 'neg-max', match: { hop: { max: -2 } }, on: 'dispatch' }],
      /invalid config table|hop/,
    );
    checkBad(
      [{ id: 'neg-eq', match: { hop: { eq: -1 } }, on: 'dispatch' }],
      /invalid config table|hop/,
    );
    checkBad(
      [{ id: 'float-min', match: { hop: { min: 1.5 } }, on: 'dispatch' }],
      /invalid config table|hop/,
    );
    checkBad(
      [{ id: 'inverted', match: { hop: { min: 4, max: 2 } }, on: 'dispatch' }],
      /match\.hop\.min \(4\) must be <= match\.hop\.max \(2\)/,
    );
    checkBad(
      [{ id: 'empty-hop', match: { hop: {} }, on: 'dispatch' }],
      /match\.hop must specify at least one of min, max, or eq/,
    );
    checkBad(
      [{ id: 'front-fallback', match: {}, on: 'dispatch', session: 'front', fallbackSession: 'front' }],
      /fallbackSession cannot be "front"/,
    );
    checkBad(
      [{ id: 'empty-fallback-key', match: {}, on: 'dispatch', session: 'front', fallbackSession: { key: '' } }],
      /fallbackSession\.key is empty/,
    );
    checkBad([{ id: 'blank-key', match: {}, on: 'dispatch', session: { key: ' \t' } }], /session\.key is empty/);
    checkBad([{ id: 'blank-fallback', match: {}, on: 'dispatch', session: 'front', fallbackSession: { key: '  ' } }], /fallbackSession\.key is empty/);

    // Valid table passes
    expect(() =>
      r.validateTable(
        table([
          {
            id: 'ok-ext',
            match: { sourceKind: ['webhook', 'unknown'], provider: 'p1', webhook: 'w1', chainId: 'c1', hop: { min: 0, max: 5 } },
            on: 'dispatch',
            session: 'front',
            fallbackSession: 'per-conversation',
          },
        ]),
      ),
    ).not.toThrow();

    // inbound.redispatch does not accept session: 'front'
    const env = fakeEnvelope({ text: 'hi' });
    expect(() =>
      r.redirect(env, OWNER, {
        inputId: 'in1~r1',
        session: 'front',
        redispatchOf: { inputId: 'in1', cursor: 1, by: 'host:h' },
      }),
    ).toThrow(/does not support session: "front"/);
    r.close();
  });
});

describe('Router session: "front" resolution and fallbacks', () => {
  const env = fakeEnvelope({
    conversation: { id: 'c1', kind: 'dm' },
    sender: { channelUserId: 'alice', evidence: 'platform_signed' },
    text: 'ping',
  });

  it('routes to host-resolved sessionKey and optional valid agent, recording front outcome', async () => {
    const requests: FrontRequest[] = [];
    const r = makeRouter({
      hostConnected: true,
      config: table([
        { id: 'front-rule', match: { sourceKind: ['owner_device'] }, on: 'dispatch', session: 'front', fallbackSession: { key: 'fb-rule' } },
      ]),
      resolveFront: async (req) => {
        requests.push(req);
        return { sessionKey: 'active:window-7', agent: 'ops', reason: 'focused workspace' };
      },
    });
    const input = makeInput(env, OWNER, { inputId: 'in-front-ok', source: { kind: 'owner_device' } });
    const d = await r.route(env, OWNER, input);

    expect(requests).toHaveLength(1);
    expect(requests[0]).toMatchObject({ rule: 'front-rule', agent: 'assistant', input });
    expect((requests[0]!.envelope as Record<string, unknown>).raw).toBeUndefined();
    expect(d.deliveries).toEqual([
      expect.objectContaining({ bindingId: 'front-rule', on: 'dispatch', agent: 'ops', sessionKey: 'active:window-7' }),
    ]);
    expect(d.explanation.matched[0]).toMatchObject({
      bindingId: 'front-rule',
      agent: 'ops',
      sessionKey: 'active:window-7',
      matchedCriteria: { sourceKind: 'owner_device' },
      front: {
        outcome: 'resolved',
        sessionKey: 'active:window-7',
        agent: 'ops',
        reason: 'focused workspace',
      },
    });
    r.close();
  });

  it('falls back cleanly on host offline, missing hook, timeout, error, invalid answer, and empty answer', async () => {
    const rule: Binding = {
      id: 'front-r',
      match: {},
      on: 'dispatch',
      session: 'front',
      fallbackSession: { key: 'rule-fb' },
    };

    // 1. Host offline -> fallback_no_host
    {
      const r = makeRouter({
        hostConnected: false,
        config: table([rule]),
        resolveFront: async () => ({ sessionKey: 'should-not-be-called' }),
      });
      const d = await r.route(env, OWNER, makeInput(env));
      expect(d.deliveries[0]).toMatchObject({ sessionKey: 'rule-fb', agent: 'assistant' });
      expect(d.explanation.matched[0]!.front).toMatchObject({ outcome: 'fallback_no_host', sessionKey: 'rule-fb', agent: 'assistant' });
      r.close();
    }

    // 2. Host connected without 'front' hook -> fallback_no_host
    {
      let called = 0;
      const r = makeRouter({
        hostConnected: true,
        frontAvailable: () => false,
        config: table([rule]),
        resolveFront: async () => {
          called++;
          return { sessionKey: 'never' };
        },
      });
      const d = await r.route(env, OWNER, makeInput(env));
      expect(called).toBe(0);
      expect(d.deliveries[0]!.sessionKey).toBe('rule-fb');
      expect(d.explanation.matched[0]!.front).toMatchObject({ outcome: 'fallback_no_host', sessionKey: 'rule-fb' });
      r.close();
    }

    // 3. Timeout -> fallback_timeout
    {
      const r = makeRouter({
        hostConnected: true,
        frontTimeoutMs: 30,
        config: table([rule]),
        resolveFront: () => new Promise((res) => setTimeout(() => res({ sessionKey: 'late' }), 300)),
      });
      const d = await r.route(env, OWNER, makeInput(env));
      expect(d.deliveries[0]!.sessionKey).toBe('rule-fb');
      expect(d.explanation.matched[0]!.front).toMatchObject({ outcome: 'fallback_timeout', sessionKey: 'rule-fb' });
      r.close();
    }

    // 4. Error thrown -> fallback_error
    {
      const r = makeRouter({
        hostConnected: true,
        config: table([rule]),
        resolveFront: async () => {
          throw new Error('host crashed');
        },
      });
      const d = await r.route(env, OWNER, makeInput(env));
      expect(d.deliveries[0]!.sessionKey).toBe('rule-fb');
      expect(d.explanation.matched[0]!.front).toMatchObject({
        outcome: 'fallback_error',
        sessionKey: 'rule-fb',
        reason: 'host crashed',
      });
      r.close();
    }

    // 5. Invalid agent (unknown or task agent) or task run sessionKey -> fallback_error
    for (const badAnswer of [
      { sessionKey: 's1', agent: 'nonexistent' },
      { sessionKey: 's1', agent: 'executor' },
      { sessionKey: 'run:r1' },
      'not-an-object' as never,
    ]) {
      const r = makeRouter({
        hostConnected: true,
        config: table([rule]),
        resolveFront: async () => badAnswer,
      });
      const d = await r.route(env, OWNER, makeInput(env));
      expect(d.deliveries[0]!.sessionKey).toBe('rule-fb');
      expect(d.explanation.matched[0]!.front).toMatchObject({ outcome: 'fallback_error', sessionKey: 'rule-fb' });
      r.close();
    }

    // 6. Empty answer (null, undefined, {}, { sessionKey: '' }, { reason: 'no window' }) -> fallback_empty
    for (const emptyAnswer of [null, undefined, {}, { sessionKey: '  ' }, { reason: 'no window open' }]) {
      const r = makeRouter({
        hostConnected: true,
        config: table([rule]),
        resolveFront: async () => emptyAnswer,
      });
      const d = await r.route(env, OWNER, makeInput(env));
      expect(d.deliveries[0]!.sessionKey).toBe('rule-fb');
      expect(d.explanation.matched[0]!.front).toMatchObject({
        outcome: 'fallback_empty',
        sessionKey: 'rule-fb',
        ...(emptyAnswer && typeof emptyAnswer === 'object' && 'reason' in emptyAnswer ? { reason: 'no window open' } : {}),
      });
      r.close();
    }
  });

  it('applies fallback precedence: rule.fallbackSession -> defaultFrontSession -> agent main', async () => {
    // 1. rule.fallbackSession wins over defaultFrontSession
    {
      const r = makeRouter({
        hostConnected: false,
        defaultFrontSession: 'global:front-default',
        config: table([
          { id: 'f1', match: {}, on: 'dispatch', agent: 'ops', session: 'front', fallbackSession: 'per-conversation' },
        ]),
      });
      const d = await r.route(env, OWNER, makeInput(env));
      expect(d.deliveries[0]!.sessionKey).toBe('ops/fake:default:c1');
      expect(d.explanation.matched[0]!.front).toMatchObject({
        outcome: 'fallback_no_host',
        sessionKey: 'ops/fake:default:c1',
        agent: 'ops',
      });
      r.close();
    }

    // 2. defaultFrontSession wins over agent main when rule has no fallbackSession
    {
      const r = makeRouter({
        hostConnected: false,
        defaultFrontSession: 'global:front-default',
        config: table([
          { id: 'f2', match: {}, on: 'dispatch', agent: 'ops', session: 'front' },
        ]),
      });
      const d = await r.route(env, OWNER, makeInput(env));
      expect(d.deliveries[0]!.sessionKey).toBe('global:front-default');
      expect(d.explanation.matched[0]!.front).toMatchObject({
        outcome: 'fallback_no_host',
        sessionKey: 'global:front-default',
        agent: 'ops',
      });
      r.close();
    }

    // 3. Agent main session when neither rule.fallbackSession nor defaultFrontSession is set
    {
      const r = makeRouter({
        hostConnected: false,
        config: table([
          { id: 'f3', match: {}, on: 'dispatch', agent: 'ops', session: 'front' },
        ]),
      });
      const d = await r.route(env, OWNER, makeInput(env));
      expect(d.deliveries[0]!.sessionKey).toBe('ops-home');
      expect(d.explanation.matched[0]!.front).toMatchObject({
        outcome: 'fallback_no_host',
        sessionKey: 'ops-home',
        agent: 'ops',
      });
      r.close();
    }
  });
});
