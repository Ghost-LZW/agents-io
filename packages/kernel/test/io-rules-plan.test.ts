import { describe, expect, it } from 'vitest';
import {
  IoRule,
  STORED_RULE_ID_PATTERN,
  errors,
  type IoRuleDraft,
} from '@agents-io/protocol';
import {
  MAX_SESSION_RULE_STEPS,
  MIN_SESSION_CHANNEL_AFTER_MS,
  buildDefaultRules,
  channelDestinationKey,
  collectOwnerChannelDestinations,
  lowerLegacyRules,
  normalizeBindingRuleId,
  planIoEvent,
  sessionRuleIdPrefix,
  sortRules,
  validateRuleDraft,
  validateSessionRuleDraft,
  type LegacyLoweredIoRule,
} from '../src/io-rules-plan.js';
import { appointmentsList, validateHostAgentResolver } from '../src/io-rules-compat.js';
import type { IoRuleStore } from '../src/io-rules.js';

const STORED_RE = new RegExp(STORED_RULE_ID_PATTERN);

describe('io-rules-plan', () => {
  it('normalizeBindingRuleId always produces deterministic IDs matching STORED_RULE_ID_PATTERN #PR-1', () => {
    const cases = [
      'support-dm',
      'simple_1.2',
      'with spaces and / slashes',
      'colon:separated:id:value',
      '🎉 unicode 🚀 binding',
      '',
      '---leading-dashes---',
      'a'.repeat(300),
    ];

    const seen = new Set<string>();
    for (const raw of cases) {
      const bId = normalizeBindingRuleId('binding', raw);
      const hId = normalizeBindingRuleId('host-binding', raw);
      expect(STORED_RE.test(bId)).toBe(true);
      expect(STORED_RE.test(hId)).toBe(true);
      expect(bId).toBe(normalizeBindingRuleId('binding', raw));
      expect(hId).toBe(normalizeBindingRuleId('host-binding', raw));
      expect(seen.has(bId)).toBe(false);
      expect(seen.has(hId)).toBe(false);
      seen.add(bId);
      seen.add(hId);
    }
    expect(normalizeBindingRuleId('binding', 'support-dm')).toBe('legacy:binding:support-dm:requests');
    expect(normalizeBindingRuleId('host-binding', 'support-dm')).toBe('legacy:host-binding:support-dm:requests');
  });

  it('validateRuleDraft enforces all §1.1 ID, channel, agent, condition, and time-bound rules #IR-1 #RQ-6 #RQ-7 #FD-1', () => {
    // Valid operator rule with duration strings
    const valid: IoRuleDraft = {
      id: 'owner-requests',
      label: 'Inbox then chat channel',
      on: ['request'],
      steps: [
        { after: '0s', target: { kind: 'inbox' }, standing: 'answer' },
        { after: '30s', target: { kind: 'channel', channel: 'chat-channel', account: 'bot1' }, standing: 'answer' },
        { after: '10m', target: { kind: 'default_answer' } },
        { after: '24h', target: { kind: 'expire' } },
      ],
    };
    const okRes = validateRuleDraft(valid, {
      resolveEnv: (v) => (v === 'bot1' ? 'resolved-bot1' : v),
    });
    expect(okRes.ok).toBe(true);
    if (okRes.ok) {
      expect(okRes.value.steps[1]!.after).toBe(30_000);
      expect(okRes.value.steps[1]!.target).toEqual({ kind: 'channel', channel: 'chat-channel', account: 'resolved-bot1' });
      expect(okRes.value.steps[2]!.after).toBe(600_000);
      expect(okRes.value.steps[3]!.after).toBe(86_400_000);
    }

    // User ID pattern rejects reserved prefixes and conflicts
    expect(validateRuleDraft({ ...valid, id: 'default:custom' }).ok).toBe(false);
    expect(validateRuleDraft({ ...valid, id: 'legacy:custom' }).ok).toBe(false);
    expect(validateRuleDraft({ ...valid, id: 'has:colon' }).ok).toBe(false);
    const conflict = validateRuleDraft(valid, { existingIds: new Set(['owner-requests']) });
    expect(conflict).toMatchObject({ ok: false, code: 'conflict' });

    // Channel validation rejects whitespace and core reserved channels (`local`)
    expect(
      validateRuleDraft({
        id: 'bad-ch-space',
        on: ['request'],
        steps: [{ target: { kind: 'channel', channel: 'chat channel' } }],
      }).ok,
    ).toBe(false);
    expect(
      validateRuleDraft({
        id: 'bad-ch-core',
        on: ['request'],
        steps: [{ target: { kind: 'channel', channel: 'local' } }],
      }).ok,
    ).toBe(false);

    // Agent target: standing is required
    expect(
      validateRuleDraft({
        id: 'agent-no-standing',
        on: ['request'],
        when: { agents: ['worker'] },
        steps: [{ target: { kind: 'agent', sessionKey: 'helper:main' } }],
      }).ok,
    ).toBe(false);

    // Agent answer: requires after === 0, non-empty scope, no permissions, maxRisk <= medium (default low), timeout in [5s, 15m]
    const baseAgentAnswer: IoRuleDraft = {
      id: 'helper-low',
      on: ['request'],
      when: { agents: ['worker'] },
      steps: [{ after: '0s', target: { kind: 'agent', sessionKey: 'helper:main' }, standing: 'answer' }],
    };
    const okAgent = validateRuleDraft(baseAgentAnswer);
    expect(okAgent.ok).toBe(true);
    if (okAgent.ok) {
      expect(okAgent.value.when?.maxRisk).toBe('low');
      expect(okAgent.value.steps[0]!.timeout).toBe(120_000);
    }

    expect(
      validateRuleDraft({
        ...baseAgentAnswer,
        steps: [{ after: '10s', target: { kind: 'agent', sessionKey: 'helper:main' }, standing: 'answer' }],
      }).ok,
    ).toBe(false);
    expect(
      validateRuleDraft({
        ...baseAgentAnswer,
        when: undefined,
      }).ok,
    ).toBe(false);
    expect(
      validateRuleDraft({
        ...baseAgentAnswer,
        when: { agents: ['worker'], kinds: ['permissions'] },
      }).ok,
    ).toBe(false);
    const highRiskRes = validateRuleDraft({
      ...baseAgentAnswer,
      when: { agents: ['worker'], maxRisk: 'high' },
    });
    expect(highRiskRes).toMatchObject({ ok: false, code: 'high_risk_human_only' });
    expect(
      validateRuleDraft({
        ...baseAgentAnswer,
        steps: [{ target: { kind: 'agent', sessionKey: 'helper:main' }, standing: 'answer', timeout: '4s' }],
      }).ok,
    ).toBe(false);
    expect(
      validateRuleDraft({
        ...baseAgentAnswer,
        steps: [{ target: { kind: 'agent', sessionKey: 'helper:main' }, standing: 'answer', timeout: '16m' }],
      }).ok,
    ).toBe(false);
    expect(
      validateRuleDraft({
        ...baseAgentAnswer,
        steps: [{ target: { kind: 'agent', sessionKey: 'run:123' }, standing: 'answer' }],
      }).ok,
    ).toBe(false);
    expect(
      validateRuleDraft(baseAgentAnswer, {
        validateDelegateSession: () => 'observed terminal session cannot be delegated',
      }).ok,
    ).toBe(false);

    // minDurationMs requires 'finished' in `on`
    expect(
      validateRuleDraft({
        id: 'bad-dur',
        on: ['failed'],
        when: { minDurationMs: 60_000 },
        steps: [{ target: { kind: 'inbox' }, standing: 'observe' }],
      }).ok,
    ).toBe(false);
    expect(
      validateRuleDraft({
        id: 'ok-dur',
        on: ['failed', 'finished'],
        when: { minDurationMs: 60_000 },
        steps: [{ target: { kind: 'inbox' }, standing: 'observe' }],
      }).ok,
    ).toBe(true);

    // Notice-only rules disallow after > 0, standing: 'answer', expire, default_answer
    expect(
      validateRuleDraft({
        id: 'notice-delay',
        on: ['failed'],
        steps: [{ after: '5s', target: { kind: 'channel', channel: 'chat-channel' }, standing: 'observe' }],
      }).ok,
    ).toBe(false);
    expect(
      validateRuleDraft({
        id: 'notice-answer',
        on: ['failed'],
        steps: [{ target: { kind: 'channel', channel: 'chat-channel' }, standing: 'answer' }],
      }).ok,
    ).toBe(false);
    expect(
      validateRuleDraft({
        id: 'notice-expire',
        on: ['failed'],
        steps: [{ after: '10m', target: { kind: 'expire' } }],
      }).ok,
    ).toBe(false);
    expect(
      validateRuleDraft({
        id: 'notice-default',
        on: ['failed'],
        steps: [{ after: '10m', target: { kind: 'default_answer' } }],
      }).ok,
    ).toBe(false);

    // Time bounds: expire [1s, 7d], default_answer [1s, 7d-1] and < expire, channel/inbox < 7d
    expect(
      validateRuleDraft({
        id: 'expire-too-short',
        on: ['request'],
        steps: [{ after: '500ms', target: { kind: 'expire' } }],
      }).ok,
    ).toBe(false);
    expect(
      validateRuleDraft({
        id: 'expire-too-long',
        on: ['request'],
        steps: [{ after: '8d', target: { kind: 'expire' } }],
      }).ok,
    ).toBe(false);
    expect(
      validateRuleDraft({
        id: 'default-gte-expire',
        on: ['request'],
        steps: [
          { after: '10m', target: { kind: 'default_answer' } },
          { after: '10m', target: { kind: 'expire' } },
        ],
      }).ok,
    ).toBe(false);
    expect(
      validateRuleDraft({
        id: 'channel-at-7d',
        on: ['request'],
        steps: [{ after: '7d', target: { kind: 'channel', channel: 'chat-channel' } }],
      }).ok,
    ).toBe(false);
  });

  it('buildDefaultRules creates schema-valid default rules that never trigger headless upgrade #IR-1 #RQ-7', () => {
    const defaults0 = buildDefaultRules({ turnNoticeAfterMs: 0 });
    expect(defaults0.map((r) => r.id)).toEqual(['default:request-lifecycle', 'default:notice-upstream', 'default:machine-maintenance']);
    for (const r of defaults0) expect(errors(IoRule, r)).toEqual([]);
    expect(defaults0[1]!.on).not.toContain('finished');

    const defaults5m = buildDefaultRules({ turnNoticeAfterMs: 300_000 });
    for (const r of defaults5m) expect(errors(IoRule, r)).toEqual([]);
    expect(defaults5m[1]!.on).toContain('finished');
    expect(defaults5m[1]!.when?.minDurationMs).toBe(300_000);

    // Empty config (only built-in defaults): headless upgrade MUST stay false!
    const reqPlan = planIoEvent(defaults0, {
      event: 'request',
      sessionKey: 'worker:1',
      agent: 'worker',
      requestKind: 'question',
      riskLevel: 'low',
      hasDeclaredDefaults: true,
      isOwner: true,
    });
    expect(reqPlan.plan.inbox).toBe(true);
    expect(reqPlan.plan.defaultAnswer?.afterMs).toBe(600_000);
    expect(reqPlan.plan.expire?.afterMs).toBe(86_400_000);
    expect(reqPlan.plan.channelSteps).toEqual([]);
    expect(reqPlan.plan.allowsHeadlessUpgrade).toBe(false);

    // `minDurationMs` on `default:notice-upstream` gates `finished` without blocking `failed`
    const failedPlan = planIoEvent(defaults5m, { event: 'failed', sessionKey: 'worker:1', isOwner: true });
    expect(failedPlan.plan.inbox).toBe(true);
    const shortFinished = planIoEvent(defaults5m, { event: 'finished', sessionKey: 'worker:1', durationMs: 10_000, isOwner: true });
    expect(shortFinished.plan.inbox).toBe(false);
    const longFinished = planIoEvent(defaults5m, { event: 'finished', sessionKey: 'worker:1', durationMs: 300_000, isOwner: true });
    expect(longFinished.plan.inbox).toBe(true);
  });

  it('lowerLegacyRules preserves exact policy -> agent -> binding -> host-binding inheritance, feed.routes, and appointments #IR-1 #IR-5 #RQ-7 #FD-1', () => {
    const legacy = lowerLegacyRules(
      {
        policy: {
          requests: {
            remindAfterMs: [60_000, 300_000],
            questionDefaultAfterMs: 120_000,
            expireAfterMs: 3_600_000,
          },
          appointments: [
            {
              id: 'triage-1',
              appointedBy: 'owner:alice',
              delegate: { sessionKey: 'helper:main' },
              scope: { agents: ['worker'], kinds: ['tool_approval', 'question'], maxRisk: 'low' },
              timeoutMs: 90_000,
              enabled: true,
            },
          ],
        },
        agents: {
          worker: { requests: { remindAfterMs: [] } }, // disables reminders, inherits default + expire
        },
        table: {
          bindings: [
            { id: 'vip / room:1', requests: { expireAfterMs: 7_200_000 } }, // overrides only expire
          ],
        },
        feed: {
          routes: [
            {
              id: 'r0',
              when: ['request', 'failed'],
              to: { channel: 'chat-channel', conversationId: 'conv-1' },
              push: 'on_reminder',
              enabled: true,
            },
          ],
        },
      },
      [
        // Live host binding with a separate ID overriding remindAfterMs back on
        { id: 'host:urgent', requests: { remindAfterMs: [45_000], expireAfterMs: 1_800_000 } },
      ],
    );

    // Every lowered rule strictly passes `IoRule` JSON Schema
    for (const r of legacy) expect(errors(IoRule, r)).toEqual([]);

    const allRules = [...legacy, ...buildDefaultRules()];

    // Case 1: worker + static binding 'vip / room:1' -> inherits default(120s) from policy, remind([]) from agent, expire(2h) from binding!
    const p1 = planIoEvent(allRules, {
      event: 'request',
      sessionKey: 'worker:1',
      agent: 'worker',
      bindingId: 'vip / room:1',
      requestKind: 'question',
      riskLevel: 'low',
      hasDeclaredDefaults: true,
      isOwner: true,
    });
    expect(p1.plan.defaultAnswer?.afterMs).toBe(120_000);
    expect(p1.plan.expire?.afterMs).toBe(7_200_000);
    // `push: 'on_reminder'` + agent `remindAfterMs: []` -> zero channel pushes!
    expect(p1.plan.channelSteps).toEqual([]);
    // Eligible appointment `triage-1` runs for low-risk worker request
    expect(p1.plan.agentAnswerSteps).toHaveLength(1);
    expect(p1.plan.agentAnswerSteps[0]!.ruleId).toBe('legacy:appoint:triage-1');
    expect(p1.plan.agentAnswerSteps[0]!.timeoutMs).toBe(90_000);
    expect(p1.plan.allowsHeadlessUpgrade).toBe(true); // due to eligible agent answer

    // Case 2: high-risk worker request with `push: 'on_reminder'` + `remindAfterMs: []` -> black-hole guard keeps allowsHeadlessUpgrade false!
    const p2 = planIoEvent(allRules, {
      event: 'request',
      sessionKey: 'worker:1',
      agent: 'worker',
      bindingId: 'vip / room:1',
      requestKind: 'tool_approval',
      riskLevel: 'high',
      isOwner: true,
    });
    expect(p2.plan.agentAnswerSteps).toEqual([]);
    expect(p2.plan.channelSteps).toEqual([]);
    expect(p2.plan.allowsHeadlessUpgrade).toBe(false);

    // Case 3: host binding 'host:urgent' re-enables reminder at 45s and shortens expire to 30m
    const p3 = planIoEvent(allRules, {
      event: 'request',
      sessionKey: 'worker:1',
      agent: 'worker',
      bindingId: 'host:urgent',
      requestKind: 'tool_approval',
      riskLevel: 'high',
      isOwner: true,
    });
    expect(p3.plan.expire?.afterMs).toBe(1_800_000);
    expect(p3.plan.channelSteps).toHaveLength(1);
    expect(p3.plan.channelSteps[0]).toMatchObject({
      afterMs: 45_000,
      stepKey: 'rem:1',
      legacyRouteId: 'r0',
      legacyReminderIndex: 1,
      legacyForceReminderStage: true,
    });
    expect(p3.plan.allowsHeadlessUpgrade).toBe(true);

    // Case 4: notice event on `push: 'on_reminder'` feed route still delivers immediately at 0s as `observe`
    const p4 = planIoEvent(allRules, {
      event: 'failed',
      sessionKey: 'worker:1',
      agent: 'worker',
      isOwner: true,
    });
    expect(p4.plan.channelSteps).toHaveLength(1);
    expect(p4.plan.channelSteps[0]).toMatchObject({
      afterMs: 0,
      standing: 'observe',
      legacyRouteId: 'r0',
    });
  });

  it('an appointment is lowered to ordinary rules: a scope naming sessions and agents becomes two, each matched as any rule (decision 86) #IR-1 #IR-5 #RQ-8', () => {
    const lowered = lowerLegacyRules({
      policy: {
        appointments: [
          {
            id: 'both',
            appointedBy: 'owner:alice',
            delegate: { sessionKey: 'helper:main' },
            scope: { sessions: ['worker:1'], agents: ['worker'], kinds: ['question'], maxRisk: 'low' },
            timeoutMs: 60_000,
            enabled: true,
          },
        ],
      },
    });
    expect(lowered.map((r) => [r.id, r.when])).toEqual([
      ['legacy:appoint:both', { sessions: ['worker:1'], kinds: ['question'], maxRisk: 'low' }],
      ['legacy:appoint:both:agents', { agents: ['worker'], kinds: ['question'], maxRisk: 'low' }],
    ]);
    for (const r of lowered) expect(errors(IoRule, r)).toEqual([]);
    const rules = [...lowered, ...buildDefaultRules()];
    const answerers = (sessionKey: string, agent: string) =>
      planIoEvent(rules, { event: 'request', sessionKey, agent, requestKind: 'question', riskLevel: 'low', isOwner: true })
        .plan.agentAnswerSteps.map((st) => st.ruleId);
    expect(answerers('worker:1', 'other')).toEqual(['legacy:appoint:both']);
    expect(answerers('other:2', 'worker')).toEqual(['legacy:appoint:both:agents']);
    expect(answerers('other:2', 'other')).toEqual([]);

    // The alias lists each rule as its own appointment, and a host resolver naming the appointment is checked against
    // both rules: a request in scope of either is the delegate's.
    const store = { getPlanningRules: () => lowered, validateDelegateSession: () => undefined } as unknown as IoRuleStore;
    expect(appointmentsList(store).map((a) => a.id)).toEqual(['both', 'both.agents']);
    const req = {
      requestId: 'r1',
      kind: 'question' as const,
      title: 'Which?',
      risk: {},
      questions: [{ id: 'q', text: 'Which?' }],
      allowedDecisions: ['answer' as const],
      allowAlways: false,
      defaultDeny: false,
    };
    const resolver = {
      kind: 'agent' as const,
      sessionKey: 'helper:main',
      appointedBy: 'owner:alice',
      appointmentId: 'both',
      timeoutMs: 60_000,
      kinds: ['question' as const],
      maxRisk: 'low' as const,
    };
    const deps = { agentOfSession: (k: string) => (k === 'other:2' ? 'worker' : 'other'), hasPendingAgentPath: () => false };
    const host = (sessionKey: string) =>
      validateHostAgentResolver(store, deps, resolver, req as never, { sessionKey } as never);
    expect(host('worker:1')).toMatchObject({ ok: true, resolver: { ruleId: 'legacy:appoint:both' } });
    expect(host('other:2')).toMatchObject({ ok: true, resolver: { ruleId: 'legacy:appoint:both:agents' } });
    expect(host('other:3')).toEqual({ ok: false, reason: 'out_of_appointment_scope' });
  });

  it('planIoEvent enforces §1.3 ordering, channel dedup, owner gate, agent skips, cycles, and escalation notices #IR-1 #RQ-6 #ID-10 #FD-1', () => {
    const mkRule = (partial: Partial<LegacyLoweredIoRule> & Pick<LegacyLoweredIoRule, 'id' | 'on' | 'steps'>): LegacyLoweredIoRule => ({
      enabled: true,
      priority: 0,
      source: 'config',
      createdBy: 'owner:alice',
      createdAt: 0,
      ...partial,
    });

    const rules: LegacyLoweredIoRule[] = [
      mkRule({
        id: 'wildcard-rule',
        on: ['request'],
        source: 'config',
        steps: [
          { after: 30_000, target: { kind: 'channel', channel: 'chat-channel', conversationId: 'c1' }, standing: 'answer' },
          { after: 7_200_000, target: { kind: 'channel', channel: 'chat-channel', conversationId: 'c1' }, standing: 'answer' },
          { after: 86_400_000, target: { kind: 'expire' } },
        ],
      }),
      mkRule({
        id: 'exact-session-rule',
        on: ['request'],
        source: 'runtime',
        when: { sessions: ['worker:1'] },
        steps: [
          // Same destination & time as wildcard-rule -> exact-session-rule wins dedup
          { after: 30_000, target: { kind: 'channel', channel: 'chat-channel', conversationId: 'c1' }, standing: 'answer' },
          { after: 3_600_000, target: { kind: 'expire' } }, // shortens expire to 1h -> 2h reminder is skipped!
        ],
      }),
      mkRule({
        id: 'agent-top-self',
        on: ['request'],
        priority: 10,
        when: { sessions: ['worker:1'], maxRisk: 'low' },
        steps: [{ after: 0, target: { kind: 'agent', sessionKey: 'worker:1' }, standing: 'answer', timeout: 60_000 }],
      }),
      mkRule({
        id: 'agent-fallback',
        on: ['request'],
        priority: 5,
        when: { agents: ['worker'], maxRisk: 'low' },
        steps: [
          { after: 0, target: { kind: 'agent', sessionKey: 'helper-a:main' }, standing: 'answer', timeout: 60_000 },
          { after: 0, target: { kind: 'agent', sessionKey: 'helper-b:main' }, standing: 'answer', timeout: 90_000 },
        ],
      }),
    ];

    // Verify deterministic sortRules ordering
    const sorted = sortRules(rules);
    expect(sorted.map((r) => r.id)).toEqual(['agent-top-self', 'agent-fallback', 'exact-session-rule', 'wildcard-rule']);

    // Owner gate: non-owner gets empty plan
    const nonOwner = planIoEvent(rules, {
      event: 'request',
      sessionKey: 'worker:1',
      agent: 'worker',
      requestKind: 'tool_approval',
      riskLevel: 'low',
      isOwner: false,
    });
    expect(nonOwner.plan.ownerEligible).toBe(false);
    expect(nonOwner.matched).toEqual([]);
    expect(nonOwner.plan.steps).toEqual([]);

    // Owner request: self-target skipped -> falls back to `agent-fallback` (with both sequential steps);
    // channel 30s deduped keeping `exact-session-rule`; 2h channel skipped due to 1h expire.
    const res = planIoEvent(rules, {
      event: 'request',
      sessionKey: 'worker:1',
      agent: 'worker',
      requestKind: 'tool_approval',
      riskLevel: 'low',
      isOwner: true,
    });
    expect(res.plan.agentAnswerSteps.map((s) => ({ ruleId: s.ruleId, sk: s.target.kind === 'agent' ? s.target.sessionKey : '' }))).toEqual([
      { ruleId: 'agent-fallback', sk: 'helper-a:main' },
      { ruleId: 'agent-fallback', sk: 'helper-b:main' },
    ]);
    expect(res.plan.skipped.some((s) => s.ruleId === 'agent-top-self' && s.code === 'self_target')).toBe(true);
    expect(res.plan.expire?.ruleId).toBe('exact-session-rule');
    expect(res.plan.expire?.afterMs).toBe(3_600_000);
    expect(res.plan.channelSteps).toHaveLength(1);
    expect(res.plan.channelSteps[0]!.ruleId).toBe('exact-session-rule');
    expect(res.plan.skipped.some((s) => s.ruleId === 'wildcard-rule' && s.code === 'duplicate_channel_step')).toBe(true);
    expect(res.plan.skipped.some((s) => s.ruleId === 'wildcard-rule' && s.code === 'after_expire')).toBe(true);

    // Cycle refusal across all agent candidates emits `escalationNotice`
    const cycleRes = planIoEvent(rules, {
      event: 'request',
      sessionKey: 'worker:1',
      agent: 'worker',
      requestKind: 'tool_approval',
      riskLevel: 'low',
      delegationChain: ['helper-a:main', 'helper-b:main'],
      isOwner: true,
    });
    expect(cycleRes.plan.agentAnswerSteps).toEqual([]);
    expect(cycleRes.plan.escalationNotice?.code).toBe('delegation_cycle');

    // Depth limit refusal emits `delegation_depth_exceeded`
    const depthRes = planIoEvent(
      rules,
      {
        event: 'request',
        sessionKey: 'worker:1',
        agent: 'worker',
        requestKind: 'tool_approval',
        riskLevel: 'low',
        delegationChain: ['a:1', 'b:1'],
        isOwner: true,
      },
      { maxDelegationDepth: 3 },
    );
    expect(depthRes.plan.agentAnswerSteps).toEqual([]);
    expect(depthRes.plan.escalationNotice?.code).toBe('delegation_depth_exceeded');

    // A pane card plans as any request does (decision 68): its agent answer steps, `expire` and `default_answer`
    // are those of the same request elsewhere (the old `isObservedScreenCard` is accepted and ignored). Only a
    // request answered in its terminal only (`answeredInTerminal`) skips all three.
    const screenSample = {
      event: 'request' as const,
      sessionKey: 'worker:1',
      agent: 'worker',
      requestKind: 'question' as const,
      riskLevel: 'low' as const,
      hasDeclaredDefaults: true,
      isOwner: true,
    };
    const screenRes = planIoEvent([...rules, ...buildDefaultRules()], { ...screenSample, isObservedScreenCard: true });
    const plainRes = planIoEvent([...rules, ...buildDefaultRules()], screenSample);
    expect(plainRes.plan.agentAnswerSteps.length).toBeGreaterThan(0);
    expect(plainRes.plan.expire).toBeDefined();
    expect(plainRes.plan.defaultAnswer).toBeDefined();
    expect(screenRes.plan.agentAnswerSteps).toEqual(plainRes.plan.agentAnswerSteps);
    expect(screenRes.plan.expire).toEqual(plainRes.plan.expire);
    expect(screenRes.plan.defaultAnswer).toEqual(plainRes.plan.defaultAnswer);
    expect(screenRes.plan.skipped.some((s) => s.code === 'observed_screen_card' || s.code === 'answered_in_terminal')).toBe(false);
    const inTerminalRes = planIoEvent([...rules, ...buildDefaultRules()], { ...screenSample, answeredInTerminal: true });
    expect(inTerminalRes.plan.agentAnswerSteps).toEqual([]);
    expect(inTerminalRes.plan.expire).toBeUndefined();
    expect(inTerminalRes.plan.defaultAnswer).toBeUndefined();
    expect(inTerminalRes.plan.skipped.filter((s) => s.code === 'answered_in_terminal').length).toBeGreaterThanOrEqual(3);

    // Critical recovery notice matches `on: ['notice']` rules
    const noticeRule = mkRule({
      id: 'notice-channel',
      on: ['notice'],
      steps: [{ after: 0, target: { kind: 'channel', channel: 'chat-channel' }, standing: 'observe' }],
    });
    const critRes = planIoEvent(
      [noticeRule],
      { event: 'failed', sessionKey: 'worker:1', isOwner: true },
      { noticeCode: 'delivery_uncertain' },
    );
    expect(critRes.plan.channelSteps).toHaveLength(1);
    expect(critRes.plan.channelSteps[0]!.ruleId).toBe('notice-channel');
  });

  it('lowerLegacyRules feed.routes immediate vs on_reminder exact timings, secret/permissions refusals, and explicit inbox headless upgrade #RQ-6 #RQ-7 #FD-1', () => {
    const legacyImm = lowerLegacyRules({
      feed: {
        routes: [
          {
            id: 'imm-0',
            when: ['request'],
            to: { channel: 'chat-channel', conversationId: 'conv-1' },
            push: 'immediate',
            enabled: true,
          },
          {
            id: 'rem-0',
            when: ['request'],
            to: { channel: 'bot-channel', conversationId: 'conv-2' },
            push: 'on_reminder',
            enabled: true,
          },
        ],
      },
    });
    const plan = planIoEvent([...legacyImm, ...buildDefaultRules()], {
      event: 'request',
      sessionKey: 'worker:1',
      agent: 'worker',
      requestKind: 'tool_approval',
      riskLevel: 'low',
      isOwner: true,
    });
    // `imm-0` pushes at 0s (`initial`), 10m (`rem:1`), 2h (`rem:2`)
    const immSteps = plan.plan.channelSteps.filter((s) => s.legacyRouteId === 'imm-0');
    expect(immSteps.map((s) => [s.afterMs, s.stepKey, s.legacyForceReminderStage])).toEqual([
      [0, 'initial', undefined],
      [600_000, 'rem:1', true],
      [7_200_000, 'rem:2', true],
    ]);
    // `rem-0` is quiet at 0s and pushes at 10m (`rem:1`) and 2h (`rem:2`)
    const remSteps = plan.plan.channelSteps.filter((s) => s.legacyRouteId === 'rem-0');
    expect(remSteps.map((s) => [s.afterMs, s.stepKey, s.legacyForceReminderStage])).toEqual([
      [600_000, 'rem:1', true],
      [7_200_000, 'rem:2', true],
    ]);

    // `secret: true` and `permissions` force high-risk human-only (blocking agent answer & default_answer)
    const agentRule: LegacyLoweredIoRule = {
      id: 'triage-med',
      enabled: true,
      priority: 0,
      on: ['request'],
      when: { agents: ['worker'], maxRisk: 'medium' },
      steps: [{ after: 0, target: { kind: 'agent', sessionKey: 'helper:main' }, standing: 'answer', timeout: 60_000 }],
      source: 'config',
      createdBy: 'owner:alice',
      createdAt: 0,
    };
    const secretPlan = planIoEvent([agentRule, ...buildDefaultRules()], {
      event: 'request',
      sessionKey: 'worker:1',
      agent: 'worker',
      requestKind: 'question',
      riskLevel: 'low',
      hasSecretQuestion: true,
      hasDeclaredDefaults: true,
      isOwner: true,
    });
    expect(secretPlan.plan.agentAnswerSteps).toEqual([]);
    expect(secretPlan.plan.defaultAnswer).toBeUndefined();
    expect(secretPlan.plan.skipped.some((s) => s.code === 'high_risk_human_only')).toBe(true);

    const permPlan = planIoEvent([agentRule, ...buildDefaultRules()], {
      event: 'request',
      sessionKey: 'worker:1',
      agent: 'worker',
      requestKind: 'permissions',
      riskLevel: 'low',
      isOwner: true,
    });
    expect(permPlan.plan.agentAnswerSteps).toEqual([]);
    expect(permPlan.plan.skipped.some((s) => s.code === 'high_risk_human_only')).toBe(true);

    // Explicit operator-authored (`config`) inbox answer rule DOES trigger allowsHeadlessUpgrade,
    // unlike built-in `default:request-lifecycle`.
    const explicitInbox: LegacyLoweredIoRule = {
      id: 'explicit-inbox',
      enabled: true,
      priority: 0,
      on: ['request'],
      steps: [{ after: 0, target: { kind: 'inbox' }, standing: 'answer' }],
      source: 'config',
      createdBy: 'owner:alice',
      createdAt: 0,
    };
    const explicitPlan = planIoEvent([explicitInbox, ...buildDefaultRules()], {
      event: 'request',
      sessionKey: 'worker:1',
      requestKind: 'tool_approval',
      riskLevel: 'high',
      isOwner: true,
    });
    expect(explicitPlan.plan.allowsHeadlessUpgrade).toBe(true);

    // Ephemeral live hostBindings passed via runtimeChecks work without mutating stored rules
    const liveHostPlan = planIoEvent(
      buildDefaultRules(),
      {
        event: 'request',
        sessionKey: 'worker:1',
        bindingId: 'dyn/host:room',
        requestKind: 'question',
        riskLevel: 'low',
        hasDeclaredDefaults: true,
        isOwner: true,
      },
      { hostBindings: [{ id: 'dyn/host:room', requests: { expireAfterMs: 90_000, questionDefaultAfterMs: 30_000 } }] },
    );
    expect(liveHostPlan.plan.expire?.afterMs).toBe(90_000);
    expect(liveHostPlan.plan.defaultAnswer?.afterMs).toBe(30_000);
  });

  it('rejects bare "*" wildcard in when.sessions, duplicate lifecycle steps, and preserves channel target on on_reminder with empty reminders #RQ-6 #RQ-7 #FD-1', () => {
    // P0: bare "*" in when.sessions MUST be rejected on agent answer rules AND general rules
    expect(
      validateRuleDraft({
        id: 'agent-wildcard',
        on: ['request'],
        when: { sessions: ['*'] },
        steps: [{ after: 0, target: { kind: 'agent', sessionKey: 'helper:main' }, standing: 'answer' }],
      }).ok,
    ).toBe(false);
    expect(
      validateRuleDraft({
        id: 'agent-wildcard-spaces',
        on: ['request'],
        when: { sessions: [' * '] },
        steps: [{ after: 0, target: { kind: 'agent', sessionKey: 'helper:main' }, standing: 'answer' }],
      }).ok,
    ).toBe(false);
    expect(
      validateRuleDraft({
        id: 'channel-wildcard',
        on: ['request'],
        when: { sessions: ['*'] },
        steps: [{ after: 0, target: { kind: 'inbox' } }],
      }).ok,
    ).toBe(false);
    // Valid prefix* wildcard with non-empty prefix IS accepted
    expect(
      validateRuleDraft({
        id: 'agent-prefix-ok',
        on: ['request'],
        when: { sessions: ['worker:*'] },
        steps: [{ after: 0, target: { kind: 'agent', sessionKey: 'helper:main' }, standing: 'answer' }],
      }).ok,
    ).toBe(true);

    // Defense-in-depth: even a raw rule object with `sessions: ['*']` never matches in planIoEvent
    const rawWildcardRule: LegacyLoweredIoRule = {
      id: 'raw-wildcard',
      enabled: true,
      priority: 100,
      on: ['request'],
      when: { sessions: ['*'], maxRisk: 'low' },
      steps: [{ after: 0, target: { kind: 'agent', sessionKey: 'helper:main' }, standing: 'answer', timeout: 60_000 }],
      source: 'runtime',
      createdBy: 'owner:alice',
      createdAt: 0,
    };
    const rawWildcardPlan = planIoEvent([rawWildcardRule], {
      event: 'request',
      sessionKey: 'worker:1',
      requestKind: 'tool_approval',
      riskLevel: 'low',
      isOwner: true,
    });
    expect(rawWildcardPlan.matched).toEqual([]);
    expect(rawWildcardPlan.plan.agentAnswerSteps).toEqual([]);

    // P2: multiple expire or default_answer steps in a single rule are rejected in validateRuleDraft
    expect(
      validateRuleDraft({
        id: 'dup-expire',
        on: ['request'],
        steps: [
          { after: '1h', target: { kind: 'expire' } },
          { after: '2h', target: { kind: 'expire' } },
        ],
      }).ok,
    ).toBe(false);
    expect(
      validateRuleDraft({
        id: 'dup-default',
        on: ['request'],
        steps: [
          { after: '5m', target: { kind: 'default_answer' } },
          { after: '10m', target: { kind: 'default_answer' } },
        ],
      }).ok,
    ).toBe(false);

    // Defense-in-depth: planIoEvent records `duplicate_lifecycle_step` if a raw rule has duplicate lifecycle steps
    const dupRawRule: LegacyLoweredIoRule = {
      id: 'raw-dup-lifecycle',
      enabled: true,
      priority: 10,
      on: ['request'],
      steps: [
        { after: 60_000, target: { kind: 'default_answer' } },
        { after: 120_000, target: { kind: 'default_answer' } },
        { after: 300_000, target: { kind: 'expire' } },
        { after: 600_000, target: { kind: 'expire' } },
      ],
      source: 'config',
      createdBy: 'owner:alice',
      createdAt: 0,
    };
    const dupPlan = planIoEvent([dupRawRule], {
      event: 'request',
      sessionKey: 'worker:1',
      requestKind: 'question',
      riskLevel: 'low',
      hasDeclaredDefaults: true,
      isOwner: true,
    });
    expect(dupPlan.plan.defaultAnswer?.afterMs).toBe(60_000);
    expect(dupPlan.plan.expire?.afterMs).toBe(300_000);
    expect(dupPlan.plan.skipped.filter((s) => s.code === 'duplicate_lifecycle_step')).toHaveLength(2);

    // P2: lowered `feed.routes` with `push: 'on_reminder'` and `remindAfterMs: []` preserves channel target (not inbox)
    const loweredNoRem = lowerLegacyRules({
      policy: { requests: { remindAfterMs: [] } },
      feed: {
        routes: [
          {
            id: 'quiet-rem',
            when: ['request'],
            to: { channel: 'chat-channel', conversationId: 'conv-quiet' },
            push: 'on_reminder',
            enabled: true,
          },
        ],
      },
    });
    const feedRule = loweredNoRem.find((r) => r.id === 'legacy:feed:quiet-rem');
    expect(feedRule).toBeDefined();
    expect(errors(IoRule, feedRule)).toEqual([]);
    expect(feedRule!.steps[0]!.target).toEqual({
      kind: 'channel',
      channel: 'chat-channel',
      conversationId: 'conv-quiet',
    });
    expect(feedRule!.steps[0]!.standing).toBe('observe');
    // And on request dispatch, `push: 'on_reminder'` + `remindAfterMs: []` still emits zero channel steps!
    const quietPlan = planIoEvent([...loweredNoRem, ...buildDefaultRules()], {
      event: 'request',
      sessionKey: 'worker:1',
      requestKind: 'tool_approval',
      riskLevel: 'low',
      isOwner: true,
    });
    expect(quietPlan.plan.channelSteps).toEqual([]);
    expect(quietPlan.plan.allowsHeadlessUpgrade).toBe(false);
  });

  it('when.kinds names letter kinds too: each event is filtered by the kinds of its own family #IR-1', () => {
    expect(validateRuleDraft({ id: 'p', on: ['request'], when: { kinds: ['problem'] }, steps: [{ target: { kind: 'inbox' } }] }).ok).toBe(false);
    expect(validateRuleDraft({ id: 'p', on: ['letter'], when: { kinds: ['nonsense' as 'problem'] }, steps: [{ target: { kind: 'inbox' } }] }).ok).toBe(false);
    const mk = (draft: IoRuleDraft): LegacyLoweredIoRule => {
      const v = validateRuleDraft(draft);
      if (!v.ok) throw new Error(v.message);
      return { ...v.value, source: 'config', createdBy: 'owner:alice', createdAt: 0 };
    };
    const problems = mk({ id: 'problems', on: ['letter'], when: { kinds: ['problem'] }, steps: [{ target: { kind: 'channel', channel: 'c', conversationId: 'p' } }] });
    const letters = mk({ id: 'letters', on: ['letter'], steps: [{ target: { kind: 'channel', channel: 'c', conversationId: 'l' } }] });
    // A rule naming request kinds and a letter kind: requests by their kinds, letters by theirs.
    const both = mk({ id: 'both', on: ['request', 'letter'], when: { kinds: ['question', 'problem'] }, steps: [{ target: { kind: 'channel', channel: 'c', conversationId: 'b' } }] });
    const ids = (sample: Parameters<typeof planIoEvent>[1]) => planIoEvent([problems, letters, both], sample).matched.map((m) => m.ruleId).sort();
    expect(ids({ event: 'letter', sessionKey: 'w:1', isOwner: true })).toEqual(['letters']);
    expect(ids({ event: 'letter', sessionKey: 'w:1', letterKind: 'problem', isOwner: true })).toEqual(['both', 'letters', 'problems']);
    expect(ids({ event: 'question', sessionKey: 'w:1', requestKind: 'question', isOwner: true })).toEqual(['both']);
    expect(ids({ event: 'approval', sessionKey: 'w:1', requestKind: 'tool_approval', isOwner: true })).toEqual([]);
  });

  it('handles mixed request+notice rules cleanly on both request and notice dispatch #RQ-7 #FD-1', () => {
    const validated = validateRuleDraft({
      id: 'mixed-req-fail',
      on: ['request', 'failed'],
      steps: [
        { after: '0s', target: { kind: 'inbox' } },
        { after: '0s', target: { kind: 'channel', channel: 'chat-channel', conversationId: 'c-imm' }, standing: 'answer' },
        { after: '30s', target: { kind: 'channel', channel: 'chat-channel', conversationId: 'c-delay' } },
        { after: '15s', target: { kind: 'agent', sessionKey: 'observer:main' }, standing: 'observe' },
      ],
    });
    expect(validated.ok).toBe(true);
    if (!validated.ok) return;
    // Omitted standing on mixed rules must NOT be permanently baked as `'answer'`
    expect(validated.value.steps[0]!.standing).toBeUndefined();
    expect(validated.value.steps[2]!.standing).toBeUndefined();

    const rule: LegacyLoweredIoRule = {
      ...validated.value,
      source: 'config',
      createdBy: 'owner:alice',
      createdAt: 0,
    };

    // On request event: omitted standing resolves to 'answer' and delayed steps are kept
    const reqPlan = planIoEvent([rule], {
      event: 'request',
      sessionKey: 'worker:1',
      requestKind: 'tool_approval',
      riskLevel: 'low',
      isOwner: true,
    });
    expect(reqPlan.plan.channelSteps.map((s) => [s.afterMs, s.standing])).toEqual([
      [0, 'answer'],
      [30_000, 'answer'],
    ]);
    expect(reqPlan.plan.agentObserveSteps.map((s) => [s.afterMs, s.standing])).toEqual([[15_000, 'observe']]);

    // On notice event (`failed`): standing is forced to 'observe' and delayed steps (afterMs > 0) are skipped
    const noticePlan = planIoEvent([rule], {
      event: 'failed',
      sessionKey: 'worker:1',
      isOwner: true,
    });
    expect(noticePlan.plan.inbox).toBe(true);
    expect(noticePlan.plan.steps.every((s) => s.standing === 'observe' && s.afterMs === 0)).toBe(true);
    expect(noticePlan.plan.channelSteps).toHaveLength(1);
    expect(noticePlan.plan.channelSteps[0]).toMatchObject({
      afterMs: 0,
      standing: 'observe',
      target: { kind: 'channel', channel: 'chat-channel', conversationId: 'c-imm' },
    });
    expect(noticePlan.plan.agentObserveSteps).toEqual([]);
    expect(noticePlan.plan.skipped.filter((s) => s.code === 'delayed_step_on_notice')).toHaveLength(2);
  });

  it('suppresses shadowed static binding rules when a live host binding shares the same Binding.id #RQ-7 #FD-1', () => {
    const baseConfig = {
      policy: {
        requests: {
          remindAfterMs: [60_000],
          questionDefaultAfterMs: 120_000,
          expireAfterMs: 3_600_000,
        },
      },
      agents: {
        worker: {
          requests: {
            questionDefaultAfterMs: 180_000,
          },
        },
      },
      table: {
        bindings: [
          {
            id: 'shared-room',
            requests: {
              remindAfterMs: [90_000],
              questionDefaultAfterMs: 240_000,
              expireAfterMs: 7_200_000,
            },
          },
        ],
      },
      feed: {
        routes: [
          {
            id: 'r-shared',
            when: ['request'] as const,
            to: { channel: 'chat-channel', conversationId: 'c1' },
            push: 'on_reminder' as const,
            enabled: true,
          },
        ],
      },
    };

    const sample = {
      event: 'request' as const,
      sessionKey: 'worker:1',
      agent: 'worker',
      bindingId: 'shared-room',
      requestKind: 'question' as const,
      riskLevel: 'low' as const,
      hasDeclaredDefaults: true,
      isOwner: true,
    };

    // Case 1: Live host binding overrides only `expireAfterMs` via `runtimeChecks.hostBindings`.
    // Unset `questionDefaultAfterMs` and `remindAfterMs` MUST inherit from `agent -> policy`, NOT shadowed static binding!
    const staticLowered = [...lowerLegacyRules(baseConfig), ...buildDefaultRules()];
    const partialHostPlan = planIoEvent(staticLowered, sample, {
      hostBindings: [{ id: 'shared-room', requests: { expireAfterMs: 1_800_000 } }],
    });
    expect(partialHostPlan.plan.expire?.afterMs).toBe(1_800_000);
    expect(partialHostPlan.plan.defaultAnswer?.afterMs).toBe(180_000); // from worker, NOT 240_000
    expect(partialHostPlan.plan.channelSteps.map((s) => s.afterMs)).toEqual([60_000]); // from policy, NOT 90_000

    // Case 2: Same check when `hostBindings` is passed directly to `lowerLegacyRules`.
    const directLowered = [
      ...lowerLegacyRules(baseConfig, [{ id: 'shared-room', requests: { expireAfterMs: 1_800_000 } }]),
      ...buildDefaultRules(),
    ];
    const directHostPlan = planIoEvent(directLowered, sample);
    expect(directHostPlan.plan.expire?.afterMs).toBe(1_800_000);
    expect(directHostPlan.plan.defaultAnswer?.afterMs).toBe(180_000);
    expect(directHostPlan.plan.channelSteps.map((s) => s.afterMs)).toEqual([60_000]);

    // Case 3: Live host binding with NO `requests` override still shadows static binding completely.
    const emptyHostPlan = planIoEvent(staticLowered, sample, {
      hostBindings: [{ id: 'shared-room' }],
    });
    expect(emptyHostPlan.plan.expire?.afterMs).toBe(3_600_000); // from policy, NOT 7_200_000
    expect(emptyHostPlan.plan.defaultAnswer?.afterMs).toBe(180_000); // from worker, NOT 240_000
    expect(emptyHostPlan.plan.channelSteps.map((s) => s.afterMs)).toEqual([60_000]); // from policy, NOT 90_000
  });

  it('handles generic event="request" without requestKind consistently without matching kind-filtered rules or arming default_answer #RQ-7', () => {
    const toolApprovalRule: LegacyLoweredIoRule = {
      id: 'approval-only-kind',
      enabled: true,
      priority: 10,
      on: ['request'],
      when: { kinds: ['tool_approval'] },
      steps: [{ after: 0, target: { kind: 'channel', channel: 'chat-channel', conversationId: 'c-appr' }, standing: 'answer' }],
      source: 'config',
      createdBy: 'owner:alice',
      createdAt: 0,
    };
    const onApprovalRule: LegacyLoweredIoRule = {
      id: 'on-approval',
      enabled: true,
      priority: 5,
      on: ['approval'],
      steps: [{ after: 0, target: { kind: 'channel', channel: 'chat-channel', conversationId: 'c-on-appr' }, standing: 'answer' }],
      source: 'config',
      createdBy: 'owner:alice',
      createdAt: 0,
    };

    const rules = [toolApprovalRule, onApprovalRule, ...buildDefaultRules()];

    // Generic `event: 'request'` with omitted `requestKind`: does NOT match `when.kinds: ['tool_approval']`
    // or `on: ['approval']`, and does NOT arm `default_answer`
    const genericPlan = planIoEvent(rules, {
      event: 'request',
      sessionKey: 'worker:1',
      riskLevel: 'low',
      hasDeclaredDefaults: true,
      isOwner: true,
    });
    expect(genericPlan.matched.map((m) => m.ruleId)).toEqual(['default:request-lifecycle']);
    expect(genericPlan.plan.defaultAnswer).toBeUndefined();
    expect(genericPlan.plan.skipped.some((s) => s.code === 'not_question_request')).toBe(true);
    expect(genericPlan.notes?.some((n) => n.includes('requestKind omitted'))).toBe(true);

    // Explicit `event: 'question'` (without `requestKind`): arms `default_answer`, does NOT match approval rules
    const questionPlan = planIoEvent(rules, {
      event: 'question',
      sessionKey: 'worker:1',
      riskLevel: 'low',
      hasDeclaredDefaults: true,
      isOwner: true,
    });
    expect(questionPlan.matched.map((m) => m.ruleId)).toEqual(['default:request-lifecycle']);
    expect(questionPlan.plan.defaultAnswer?.afterMs).toBe(600_000);

    // Explicit `event: 'approval'` (without `requestKind`): matches approval rules, skips `default_answer`
    const approvalPlan = planIoEvent(rules, {
      event: 'approval',
      sessionKey: 'worker:1',
      riskLevel: 'low',
      hasDeclaredDefaults: true,
      isOwner: true,
    });
    expect(approvalPlan.matched.map((m) => m.ruleId)).toEqual(['approval-only-kind', 'on-approval', 'default:request-lifecycle']);
    expect(approvalPlan.plan.defaultAnswer).toBeUndefined();
  });

  it('normalizes omitted account to "default" in channelDestinationKey and deduplicates same-time channel steps #RQ-7 #FD-1', () => {
    const rOmitted: LegacyLoweredIoRule = {
      id: 'rule-omitted',
      enabled: true,
      priority: 10,
      on: ['request'],
      steps: [{ after: '30s', target: { kind: 'channel', channel: 'chat-channel', conversationId: 'c1' }, standing: 'answer' }],
      source: 'config',
      createdBy: 'owner:alice',
      createdAt: 0,
    };
    const rDefault: LegacyLoweredIoRule = {
      id: 'rule-default',
      enabled: true,
      priority: 5,
      on: ['request'],
      steps: [{ after: '30s', target: { kind: 'channel', channel: 'chat-channel', account: 'default', conversationId: 'c1' }, standing: 'answer' }],
      source: 'config',
      createdBy: 'owner:alice',
      createdAt: 0,
    };
    const planned = planIoEvent([rOmitted, rDefault, ...buildDefaultRules()], {
      event: 'request',
      sessionKey: 'worker:1',
      requestKind: 'tool_approval',
      riskLevel: 'low',
      isOwner: true,
    });
    expect(planned.plan.channelSteps).toHaveLength(1);
    expect(planned.plan.channelSteps[0]!.ruleId).toBe('rule-omitted');
    expect(planned.plan.skipped.some((s) => s.ruleId === 'rule-default' && s.code === 'duplicate_channel_step')).toBe(true);
  });

  it('validates and plans when.watched, observed failures like hosted ones, and channel step.burst #IR-1 #IR-2 #FD-1', () => {
    // 1. Validation of when.watched and step.burst (`when.origin` is accepted and dropped)
    const valid = validateRuleDraft({
      id: 'hosted-failures',
      on: ['failed'],
      when: { origin: ['hosted'], watched: true },
      steps: [
        { after: '0s', target: { kind: 'inbox' }, standing: 'observe' },
        {
          after: '0s',
          target: { kind: 'channel', channel: 'chat-channel', conversationId: 'c-fail' },
          standing: 'observe',
          burst: { maxPerWindow: 2, window: '10s' },
        },
      ],
    });
    expect(valid.ok).toBe(true);
    if (valid.ok) expect(valid.value.when).toEqual({ watched: true });

    // Whatever an old rule carried in `when.origin` is dropped, never rejected.
    for (const origin of [['invalid' as unknown as 'hosted'], [] as Array<'hosted'>]) {
      const dropped = validateRuleDraft({ id: 'old-origin', on: ['failed'], when: { origin }, steps: [{ target: { kind: 'inbox' } }] });
      expect(dropped.ok).toBe(true);
      if (dropped.ok) expect(dropped.value.when).toBeUndefined();
    }
    expect(
      validateRuleDraft({
        id: 'bad-watched',
        on: ['failed'],
        when: { watched: 'yes' as unknown as boolean },
        steps: [{ target: { kind: 'inbox' } }],
      }).ok,
    ).toBe(false);
    expect(
      validateRuleDraft({
        id: 'burst-on-inbox',
        on: ['failed'],
        steps: [{ target: { kind: 'inbox' }, burst: { maxPerWindow: 2, window: '10s' } }],
      }).ok,
    ).toBe(false);
    expect(
      validateRuleDraft({
        id: 'burst-max-oob',
        on: ['failed'],
        steps: [{ target: { kind: 'channel', channel: 'chat-channel' }, burst: { maxPerWindow: 0, window: '10s' } }],
      }).ok,
    ).toBe(false);
    expect(
      validateRuleDraft({
        id: 'burst-win-oob',
        on: ['failed'],
        steps: [{ target: { kind: 'channel', channel: 'chat-channel' }, burst: { maxPerWindow: 2, window: '500ms' } }],
      }).ok,
    ).toBe(false);
    expect(
      validateRuleDraft({
        id: 'burst-array',
        on: ['failed'],
        steps: [{ target: { kind: 'channel', channel: 'chat-channel' }, burst: [] as unknown as { maxPerWindow: number } }],
      }).ok,
    ).toBe(false);

    // A followed terminal session (an `observe:*` key) takes `agent` `answer` steps as a hosted one does (decision 68)
    const agentAnswerRule: LegacyLoweredIoRule = {
      id: 'agent-triage',
      enabled: true,
      priority: 10,
      on: ['request'],
      when: { agents: ['worker'], kinds: ['tool_approval'], maxRisk: 'low' },
      steps: [{ after: '0s', target: { kind: 'agent', sessionKey: 'helper:main' }, standing: 'answer', timeout: '2m' }],
      source: 'config',
      createdBy: 'owner:alice',
      createdAt: 0,
    };
    const obsAgentPlan = planIoEvent([agentAnswerRule], {
      event: 'approval',
      agent: 'worker',
      requestKind: 'tool_approval',
      riskLevel: 'low',
      isOwner: true,
    });
    expect(obsAgentPlan.plan.agentAnswerSteps).toHaveLength(1);
    expect(obsAgentPlan.plan.skipped.some((s) => s.code === 'answered_in_terminal')).toBe(false);

    // 2. Failures of hosted and followed (observed) sessions route the same way (decision 68)
    const wildcardFail: LegacyLoweredIoRule = {
      id: 'all-failures',
      enabled: true,
      priority: 10,
      on: ['failed'],
      steps: [
        { after: '0s', target: { kind: 'inbox' }, standing: 'observe' },
        {
          after: '0s',
          target: { kind: 'channel', channel: 'chat-channel', conversationId: 'c-fail' },
          standing: 'observe',
          burst: { maxPerWindow: 2, window: '15s' },
        },
      ],
      source: 'config',
      createdBy: 'owner:alice',
      createdAt: 0,
    };
    const legacyFeed = lowerLegacyRules({
      feed: {
        routes: [
          {
            id: 'legacy-fail',
            when: ['failed'],
            to: { channel: 'chat-channel', conversationId: 'c-legacy' },
            push: 'immediate',
            enabled: true,
          },
        ],
      },
    });
    const rules = [wildcardFail, ...legacyFeed, ...buildDefaultRules()];

    // Hosted session failure pushes to both channel destinations with normalized burst config
    const hostedFail = planIoEvent(rules, {
      event: 'failed',
      sessionKey: 'worker:1',
      isOwner: true,
    });
    expect(hostedFail.plan.inbox).toBe(true);
    expect(hostedFail.plan.channelSteps).toHaveLength(2);
    expect(hostedFail.plan.channelSteps[0]!.burst).toEqual({ maxPerWindow: 2, windowMs: 15_000 });

    // A followed terminal session (an `observe:*` key) is notified exactly like a
    // hosted one (decision 68): with no wait or dispatch, its starter (the owner at the terminal) is upstream.
    for (const event of ['failed', 'stalled', 'notice'] as const) {
      const obsDefaultOnly = planIoEvent(buildDefaultRules(), {
        event,
        sessionKey: 'observe:terminal-1',
        isOwner: true,
      });
      expect(obsDefaultOnly.plan.inbox).toBe(true);
      expect(obsDefaultOnly.plan.skipped.some((s) => s.code === 'no_upstream')).toBe(false);

      // The followed terminal's plan is the hosted session's.
      const hostedSame = planIoEvent(buildDefaultRules(), { event, sessionKey: 'worker:1', isOwner: true });
      expect(obsDefaultOnly.plan).toEqual(hostedSame.plan);
    }

    // - With an explicit operator inbox+channel rule (`wildcardFail`), the observed failure gets the same channel steps.
    const obsFail = planIoEvent(rules, {
      event: 'failed',
      sessionKey: 'observe:terminal-1',
      isOwner: true,
    });
    expect(obsFail.plan.inbox).toBe(true);
    expect(obsFail.plan.channelSteps).toEqual(hostedFail.plan.channelSteps);
    expect(obsFail.plan.skipped).toEqual(hostedFail.plan.skipped);

    // Critical recovery notice (`delivery_uncertain`) on observed session pushes as before
    const obsCritical = planIoEvent(
      rules,
      { event: 'failed', sessionKey: 'observe:terminal-1', isOwner: true },
      { noticeCode: 'delivery_uncertain' },
    );
    expect(obsCritical.plan.channelSteps).toHaveLength(2);

    // 3. `when.watched` filtering
    const watchedOnly: LegacyLoweredIoRule = {
      id: 'watched-hosted',
      enabled: true,
      priority: 15,
      on: ['failed'],
      when: { watched: true },
      steps: [{ after: '0s', target: { kind: 'channel', channel: 'chat-channel', conversationId: 'c-watch' }, standing: 'observe' }],
      source: 'config',
      createdBy: 'owner:alice',
      createdAt: 0,
    };
    expect(
      planIoEvent([watchedOnly], { event: 'failed', sessionKey: 'worker:1', watched: true, isOwner: true }).plan
        .channelSteps,
    ).toHaveLength(1);
    expect(
      planIoEvent([watchedOnly], { event: 'failed', sessionKey: 'worker:1', watched: false, isOwner: true }).plan
        .channelSteps,
    ).toHaveLength(0);
    expect(
      planIoEvent([watchedOnly], { event: 'failed', sessionKey: 'worker:1', isOwner: true }).plan.channelSteps,
    ).toHaveLength(0);
    expect(
      planIoEvent([watchedOnly], { event: 'failed', sessionKey: 'observe:1', watched: true, isOwner: true }).plan
        .channelSteps,
    ).toHaveLength(1);
  });

  it('routes a turn failure of a followed (observed) session to channels exactly like a hosted one #IR-1', () => {
    const failChan: LegacyLoweredIoRule = {
      id: 'fail-chan',
      enabled: true,
      priority: 10,
      on: ['failed'],
      steps: [{ after: '0s', target: { kind: 'channel', channel: 'chat-channel', conversationId: 'c-fail' }, standing: 'observe' }],
      source: 'config',
      createdBy: 'owner:alice',
      createdAt: 0,
    };
    const upstream = { kind: 'owner', basis: 'starter' } as const;
    const observed = planIoEvent([failChan], { event: 'failed', sessionKey: 'observe:x', upstream, isOwner: true });
    const hosted = planIoEvent([failChan], { event: 'failed', sessionKey: 'chat:x', upstream, isOwner: true });
    expect(observed.plan.channelSteps.map((s) => s.ruleId)).toEqual(['fail-chan']);
    expect(observed.plan.skipped).toEqual([]);
    expect(observed.plan).toEqual(hosted.plan);
    // An older client's sample may still carry `origin`; it changes nothing.
    const withOldOrigin = planIoEvent([failChan], { event: 'failed', sessionKey: 'observe:x', upstream, isOwner: true, origin: 'observed' });
    expect(withOldOrigin.plan).toEqual(observed.plan);

    const old = validateRuleDraft({
      id: 'hosted-only',
      on: ['failed'],
      steps: [{ after: '0s', target: { kind: 'channel', channel: 'chat-channel' }, standing: 'observe' }],
    });
    expect(old.ok).toBe(true);
    if (old.ok) expect(old.value.when?.origin).toBeUndefined();
  });

  it('direct-upstream target { kind: "upstream" } validates, routes to owner/agent/nobody, blocks self-target, and respects legacy/non-owner gates #IR-1 #ID-10', () => {
    // 1. Validation: allowed on notice rules, rejected on request-only / after > 0 / standing: answer
    expect(
      validateRuleDraft({
        id: 'ok-upstream',
        on: ['failed', 'stalled', 'notice'],
        steps: [{ after: '0s', target: { kind: 'upstream' }, standing: 'observe' }],
      }).ok,
    ).toBe(true);
    expect(
      validateRuleDraft({
        id: 'bad-req-upstream',
        on: ['request'],
        steps: [{ after: '0s', target: { kind: 'upstream' } }],
      }).ok,
    ).toBe(false);
    expect(
      validateRuleDraft({
        id: 'bad-delayed-upstream',
        on: ['failed'],
        steps: [{ after: '10s', target: { kind: 'upstream' } }],
      }).ok,
    ).toBe(false);
    expect(
      validateRuleDraft({
        id: 'bad-answer-upstream',
        on: ['failed'],
        steps: [{ after: '0s', target: { kind: 'upstream' }, standing: 'answer' }],
      }).ok,
    ).toBe(false);

    const defaults = buildDefaultRules();

    // 2. Owner upstream -> inbox
    const ownerPlan = planIoEvent(defaults, {
      event: 'failed',
      sessionKey: 'worker:1',
      upstream: { kind: 'owner', basis: 'starter' },
      isOwner: true,
    });
    expect(ownerPlan.plan.inbox).toBe(true);
    expect(ownerPlan.plan.agentObserveSteps).toHaveLength(0);

    // 3. Agent upstream -> agent observe step, NO owner inbox
    const agentPlan = planIoEvent(defaults, {
      event: 'failed',
      sessionKey: 'worker:child',
      upstream: { kind: 'agent', sessionKey: 'parent:main', basis: 'subagent_parent' },
      isOwner: true,
    });
    expect(agentPlan.plan.inbox).toBe(false);
    expect(agentPlan.plan.agentObserveSteps.map((s) => (s.target.kind === 'agent' ? s.target.sessionKey : undefined))).toEqual(['parent:main']);

    // 4. Self-target upstream -> skipped with self_target, NEVER falls back to owner inbox
    const selfPlan = planIoEvent(defaults, {
      event: 'failed',
      sessionKey: 'parent:main',
      upstream: { kind: 'agent', sessionKey: 'parent:main', basis: 'dispatch' },
      isOwner: true,
    });
    expect(selfPlan.plan.inbox).toBe(false);
    expect(selfPlan.plan.agentObserveSteps).toHaveLength(0);
    expect(selfPlan.matched[0]!.skippedSteps).toEqual([
      expect.objectContaining({ targetKind: 'upstream', code: 'self_target' }),
    ]);

    // 5. Explicit no upstream (orphaned / untracked_parent) -> skipped with no_upstream, goes to nobody
    const nonePlan = planIoEvent(defaults, {
      event: 'failed',
      sessionKey: 'observe:term-1',
      upstream: { kind: 'none', reason: 'no_upstream' },
      isOwner: true,
    });
    expect(nonePlan.plan.inbox).toBe(false);
    expect(nonePlan.plan.agentObserveSteps).toHaveLength(0);
    expect(nonePlan.matched[0]!.skippedSteps).toEqual([
      expect.objectContaining({ targetKind: 'upstream', code: 'no_upstream' }),
    ]);

    // 6. Letter event defaults to owner inbox even when sessionKey is observed
    const letterPlan = planIoEvent(defaults, {
      event: 'letter',
      sessionKey: 'observe:term-1',
      isOwner: true,
    });
    expect(letterPlan.plan.inbox).toBe(true);

    // 7. Non-owner session (`isOwner: false`): owner-authored rules skipped, default:notice-upstream still routes to agent upstream (never inbox)
    const ownerInboxRule: LegacyLoweredIoRule = {
      id: 'owner-custom-inbox',
      enabled: true,
      priority: 50,
      on: ['failed'],
      steps: [{ after: '0s', target: { kind: 'inbox' }, standing: 'observe' }],
      source: 'config',
      createdBy: 'owner:alice',
      createdAt: 0,
    };
    const nonOwnerAgent = planIoEvent([ownerInboxRule, ...defaults], {
      event: 'failed',
      sessionKey: 'shared:child',
      upstream: { kind: 'agent', sessionKey: 'shared:parent', basis: 'dispatch' },
      isOwner: false,
    });
    expect(nonOwnerAgent.plan.inbox).toBe(false);
    expect(nonOwnerAgent.plan.agentObserveSteps.map((s) => (s.target.kind === 'agent' ? s.target.sessionKey : undefined))).toEqual(['shared:parent']);

    // 8. Legacy feed.routes skipped with `not_owner_upstream` when notice upstream is not owner
    const legacy = lowerLegacyRules({
      feed: {
        routes: [
          {
            id: 'legacy-dm',
            when: ['failed'],
            to: { channel: 'chat-channel', account: 'default', conversationId: 'dm-1' },
            push: 'immediate',
            enabled: true,
          },
        ],
      },
    });
    const legacySub = planIoEvent([...legacy, ...defaults], {
      event: 'failed',
      sessionKey: 'worker:sub',
      upstream: { kind: 'agent', sessionKey: 'parent:main', basis: 'subagent_parent' },
      isOwner: true,
    });
    expect(legacySub.plan.channelSteps).toHaveLength(0);
    expect(legacySub.matched.find((m) => m.source === 'legacy')?.skippedSteps).toEqual([
      expect.objectContaining({ code: 'not_owner_upstream' }),
    ]);
  });

  it('suppresses owner inbox and channel rules with code caller_waiting while a live caller is waiting #IR-2 #FD-1', () => {
    const ownerRequests: LegacyLoweredIoRule = {
      id: 'owner-requests',
      enabled: true,
      priority: 50,
      on: ['request'],
      steps: [
        { after: '0s', target: { kind: 'inbox' }, standing: 'answer' },
        { after: '30s', target: { kind: 'channel', channel: 'chat-channel', account: 'default', conversationId: 'dm-owner' }, standing: 'answer' },
      ],
      source: 'config',
      createdBy: 'owner:alice',
      createdAt: 0,
    };
    const ownerHostedFailed: LegacyLoweredIoRule = {
      id: 'owner-hosted-failed',
      enabled: true,
      priority: 50,
      on: ['failed'],
      steps: [
        { after: '0s', target: { kind: 'channel', channel: 'chat-channel', account: 'default', conversationId: 'dm-owner' }, standing: 'observe' },
      ],
      source: 'config',
      createdBy: 'owner:alice',
      createdAt: 0,
    };
    const rules = [ownerRequests, ownerHostedFailed, ...buildDefaultRules()];

    // Request with live waiting caller: matched rules reported, all steps skipped with `caller_waiting`.
    const reqWaiting = planIoEvent(rules, {
      event: 'request',
      sessionKey: 'worker:live-1',
      callerWaiting: true,
      requestKind: 'tool_approval',
      riskLevel: 'medium',
      isOwner: true,
    });
    expect(reqWaiting.matched.map((m) => m.ruleId)).toContain('owner-requests');
    expect(reqWaiting.plan.inbox).toBe(false);
    expect(reqWaiting.plan.steps).toEqual([]);
    expect(reqWaiting.plan.channelSteps).toEqual([]);
    expect(reqWaiting.plan.agentAnswerSteps).toEqual([]);
    expect(reqWaiting.plan.agentObserveSteps).toEqual([]);
    expect(reqWaiting.plan.defaultAnswer).toBeUndefined();
    expect(reqWaiting.plan.expire).toBeUndefined();
    expect(reqWaiting.plan.allowsHeadlessUpgrade).toBe(false);
    expect(reqWaiting.plan.skipped.length).toBeGreaterThan(0);
    expect(reqWaiting.plan.skipped.every((s) => s.code === 'caller_waiting')).toBe(true);
    expect(reqWaiting.notes?.some((n) => n.includes('live waiting caller'))).toBe(true);

    // Failed notice with live waiting caller: neither inbox nor channel fires.
    const failWaiting = planIoEvent(rules, {
      event: 'failed',
      sessionKey: 'worker:live-1',
      callerWaiting: true,
      isOwner: true,
    });
    expect(failWaiting.matched.map((m) => m.ruleId)).toContain('owner-hosted-failed');
    expect(failWaiting.matched.map((m) => m.ruleId)).toContain('default:notice-upstream');
    expect(failWaiting.plan.inbox).toBe(false);
    expect(failWaiting.plan.steps).toEqual([]);
    expect(failWaiting.plan.channelSteps).toEqual([]);
    expect(failWaiting.plan.skipped.every((s) => s.code === 'caller_waiting')).toBe(true);
    expect(failWaiting.notes?.some((n) => n.includes('live waiting caller'))).toBe(true);

    // Same events without a waiting caller: normal delivery applies.
    const reqNormal = planIoEvent(rules, {
      event: 'request',
      sessionKey: 'worker:live-1',
      requestKind: 'tool_approval',
      riskLevel: 'medium',
      isOwner: true,
    });
    expect(reqNormal.plan.inbox).toBe(true);
    expect(reqNormal.plan.channelSteps).toHaveLength(1);

    const failNormal = planIoEvent(rules, {
      event: 'failed',
      sessionKey: 'worker:live-1',
      upstream: { kind: 'owner', principal: 'owner:alice', basis: 'starter' },
      isOwner: true,
    });
    expect(failNormal.plan.inbox).toBe(true);
    expect(failNormal.plan.channelSteps).toHaveLength(1);

    // Explicit `letter` (`aio tell owner`) is NOT suppressed by `callerWaiting`.
    const letterWaiting = planIoEvent(rules, {
      event: 'letter',
      sessionKey: 'worker:live-1',
      callerWaiting: true,
      isOwner: true,
    });
    expect(letterWaiting.plan.inbox).toBe(true);
    expect(letterWaiting.plan.skipped.some((s) => s.code === 'caller_waiting')).toBe(false);
  });

  it('validateSessionRuleDraft enforces forced self-scope, owner-named channel destinations, forbidden targets/burst, and step/delay bounds #IR-6', () => {
    const ownerRules: LegacyLoweredIoRule[] = [
      {
        id: 'owner-chat',
        enabled: true,
        priority: 0,
        on: ['request'],
        steps: [
          { after: 0, target: { kind: 'inbox' }, standing: 'answer' },
          {
            after: 30_000,
            target: {
              kind: 'channel',
              channel: 'chat-a',
              account: 'acct1',
              conversationId: 'conv1',
              threadId: 'thr1',
            },
            standing: 'answer',
            burst: { maxPerWindow: 3, window: '5m' },
          },
        ],
        source: 'config',
        createdBy: 'config',
        createdAt: 1,
      },
      {
        id: 'owner-revoked',
        enabled: false,
        revokedAt: 100,
        priority: 0,
        on: ['request'],
        steps: [{ after: 0, target: { kind: 'channel', channel: 'chat-revoked' }, standing: 'answer' }],
        source: 'runtime',
        createdBy: 'owner:alice',
        createdAt: 2,
      },
    ];
    const allowed = collectOwnerChannelDestinations(ownerRules);
    expect(
      allowed.has(
        channelDestinationKey({
          kind: 'channel',
          channel: 'chat-a',
          account: 'acct1',
          conversationId: 'conv1',
          threadId: 'thr1',
        }),
      ),
    ).toBe(true);
    // Revoked owner rule does NOT authorize its channel destination
    expect(allowed.has(channelDestinationKey({ kind: 'channel', channel: 'chat-revoked' }))).toBe(false);

    // Valid session rule: scope omitted -> forced to callerSession; exact owner channel + 10s after
    const okRule = validateSessionRuleDraft(
      {
        id: 'q-fast',
        on: ['question'],
        steps: [
          {
            after: '10s',
            target: {
              kind: 'channel',
              channel: 'chat-a',
              account: 'acct1',
              conversationId: 'conv1',
              threadId: 'thr1',
            },
          },
        ],
      },
      {
        callerSession: 'worker:1',
        allowedChannelDestinations: allowed,
        generatedSuffix: 'r_gen1',
      },
    );
    expect(okRule.ok).toBe(true);
    if (okRule.ok) {
      expect(okRule.value.id).toBe(`${sessionRuleIdPrefix('worker:1')}q-fast`);
      expect(STORED_RE.test(okRule.value.id)).toBe(true);
      expect(okRule.value.when?.sessions).toEqual(['worker:1']);
      expect(okRule.value.steps[0]!.after).toBe(MIN_SESSION_CHANNEL_AFTER_MS);
    }

    // Scope refusals: other session, wildcard/prefix, agents, bindings
    expect(
      validateSessionRuleDraft(
        { on: ['question'], when: { sessions: ['worker:2'] }, steps: [{ target: { kind: 'inbox' } }] },
        { callerSession: 'worker:1', allowedChannelDestinations: allowed, generatedSuffix: 'r_a' },
      ),
    ).toMatchObject({ ok: false, code: 'forbidden' });
    expect(
      validateSessionRuleDraft(
        { on: ['question'], when: { sessions: ['worker:*'] }, steps: [{ target: { kind: 'inbox' } }] },
        { callerSession: 'worker:1', allowedChannelDestinations: allowed, generatedSuffix: 'r_b' },
      ),
    ).toMatchObject({ ok: false, code: 'forbidden' });
    expect(
      validateSessionRuleDraft(
        { on: ['question'], when: { agents: ['worker'] }, steps: [{ target: { kind: 'inbox' } }] },
        { callerSession: 'worker:1', allowedChannelDestinations: allowed, generatedSuffix: 'r_c' },
      ),
    ).toMatchObject({ ok: false, code: 'forbidden' });
    expect(
      validateSessionRuleDraft(
        { on: ['question'], when: { bindings: ['b1'] }, steps: [{ target: { kind: 'inbox' } }] },
        { callerSession: 'worker:1', allowedChannelDestinations: allowed, generatedSuffix: 'r_d' },
      ),
    ).toMatchObject({ ok: false, code: 'forbidden' });

    // Target refusals: agent, upstream, default_answer, expire, custom burst, mismatched channel fields
    expect(
      validateSessionRuleDraft(
        { on: ['question'], steps: [{ target: { kind: 'agent', sessionKey: 'helper:1' }, standing: 'answer' }] },
        { callerSession: 'worker:1', allowedChannelDestinations: allowed, generatedSuffix: 'r_e' },
      ),
    ).toMatchObject({ ok: false, code: 'forbidden' });
    expect(
      validateSessionRuleDraft(
        { on: ['question'], steps: [{ target: { kind: 'agent', sessionKey: 'helper:1' }, standing: 'observe' }] },
        { callerSession: 'worker:1', allowedChannelDestinations: allowed, generatedSuffix: 'r_f' },
      ),
    ).toMatchObject({ ok: false, code: 'forbidden' });
    expect(
      validateSessionRuleDraft(
        { on: ['question'], steps: [{ after: '10s', target: { kind: 'default_answer' } }] },
        { callerSession: 'worker:1', allowedChannelDestinations: allowed, generatedSuffix: 'r_g' },
      ),
    ).toMatchObject({ ok: false, code: 'forbidden' });
    expect(
      validateSessionRuleDraft(
        { on: ['question'], steps: [{ after: '10s', target: { kind: 'expire' } }] },
        { callerSession: 'worker:1', allowedChannelDestinations: allowed, generatedSuffix: 'r_h' },
      ),
    ).toMatchObject({ ok: false, code: 'forbidden' });
    expect(
      validateSessionRuleDraft(
        { on: ['failed'], steps: [{ target: { kind: 'upstream' } }] },
        { callerSession: 'worker:1', allowedChannelDestinations: allowed, generatedSuffix: 'r_i' },
      ),
    ).toMatchObject({ ok: false, code: 'forbidden' });
    expect(
      validateSessionRuleDraft(
        {
          on: ['failed'],
          steps: [
            {
              target: { kind: 'channel', channel: 'chat-a', account: 'acct1', conversationId: 'conv1', threadId: 'thr1' },
              burst: { maxPerWindow: 99, window: '1s' },
            },
          ],
        },
        { callerSession: 'worker:1', allowedChannelDestinations: allowed, generatedSuffix: 'r_j' },
      ),
    ).toMatchObject({ ok: false, code: 'forbidden' });
    // Mismatched threadId / conversationId / account / unknown channel all refused
    for (const badTarget of [
      { kind: 'channel' as const, channel: 'chat-a', account: 'acct1', conversationId: 'conv1' },
      { kind: 'channel' as const, channel: 'chat-a', account: 'acct1', conversationId: 'conv2', threadId: 'thr1' },
      { kind: 'channel' as const, channel: 'chat-a', account: 'acct2', conversationId: 'conv1', threadId: 'thr1' },
      { kind: 'channel' as const, channel: 'chat-other' },
    ]) {
      expect(
        validateSessionRuleDraft(
          { on: ['question'], steps: [{ after: '10s', target: badTarget }] },
          { callerSession: 'worker:1', allowedChannelDestinations: allowed, generatedSuffix: 'r_k' },
        ),
      ).toMatchObject({ ok: false, code: 'forbidden' });
    }

    // Min channel delay on request rules (< 10s refused); max steps (> MAX_SESSION_RULE_STEPS refused)
    expect(
      validateSessionRuleDraft(
        {
          on: ['question'],
          steps: [
            {
              after: '9s',
              target: { kind: 'channel', channel: 'chat-a', account: 'acct1', conversationId: 'conv1', threadId: 'thr1' },
            },
          ],
        },
        { callerSession: 'worker:1', allowedChannelDestinations: allowed, generatedSuffix: 'r_l' },
      ),
    ).toMatchObject({ ok: false, code: 'bad_request' });

    expect(
      validateSessionRuleDraft(
        {
          on: ['question'],
          steps: Array.from({ length: MAX_SESSION_RULE_STEPS + 1 }, () => ({ target: { kind: 'inbox' as const } })),
        },
        { callerSession: 'worker:1', allowedChannelDestinations: allowed, generatedSuffix: 'r_m' },
      ),
    ).toMatchObject({ ok: false, code: 'bad_request' });
  });

  it('planIoEvent keeps session rules strictly additive after owner rules, preserves owner standing/burst/expire, never flips allowsHeadlessUpgrade, and dynamically re-checks owner channels #IR-6', () => {
    const ownerRule: LegacyLoweredIoRule = {
      id: 'owner-global',
      enabled: true,
      priority: 0, // intentionally lower numeric priority than sessionRule (1000) and wildcard specificity (0)
      on: ['request', 'failed'],
      steps: [
        { after: 0, target: { kind: 'inbox' }, standing: 'answer' },
        {
          after: 30_000,
          target: { kind: 'channel', channel: 'chat-a' },
          standing: 'answer',
          burst: { maxPerWindow: 2, window: '10m' },
        },
        { after: 7_200_000, target: { kind: 'channel', channel: 'chat-a' }, standing: 'answer' },
      ],
      source: 'config',
      createdBy: 'config',
      createdAt: 10,
    };
    const sessionRule: LegacyLoweredIoRule = {
      id: `${sessionRuleIdPrefix('worker:1')}fast-q`,
      enabled: true,
      priority: 1000, // intentionally max numeric priority + exact session specificity (10000)
      on: ['question'],
      when: { sessions: ['worker:1'] },
      steps: [
        { after: 0, target: { kind: 'inbox' }, standing: 'observe' },
        { after: 10_000, target: { kind: 'channel', channel: 'chat-a' }, standing: 'answer' },
        { after: 30_000, target: { kind: 'channel', channel: 'chat-a' }, standing: 'observe' },
      ],
      source: 'session',
      createdBy: 'session:worker:1',
      createdAt: 20,
    };

    // Non-session rules sort strictly ahead of session rules regardless of priority/specificity
    const sorted = sortRules([sessionRule, ownerRule, ...buildDefaultRules()]);
    expect(sorted[sorted.length - 1]!.source).toBe('session');

    // Question event: owner's 0s inbox(answer), 30s chat-a(answer, burst 2/10m), and 2h chat-a all stay intact;
    // session rule adds 10s chat-a without overriding 0s inbox standing or 30s channel standing/burst!
    const res = planIoEvent([sessionRule, ownerRule, ...buildDefaultRules()], {
      event: 'question',
      sessionKey: 'worker:1',
      requestKind: 'question',
      riskLevel: 'low',
      isOwner: true,
    });
    expect(res.plan.steps.find((s) => s.target.kind === 'inbox' && s.afterMs === 0)).toMatchObject({
      ruleId: 'owner-global',
      standing: 'answer',
    });
    const chAt10 = res.plan.channelSteps.find((s) => s.afterMs === 10_000);
    const chAt30 = res.plan.channelSteps.find((s) => s.afterMs === 30_000);
    const chAt2h = res.plan.channelSteps.find((s) => s.afterMs === 7_200_000);
    expect(chAt10).toMatchObject({ ruleId: sessionRule.id, ruleSource: 'session', afterMs: 10_000 });
    expect(chAt30).toMatchObject({
      ruleId: 'owner-global',
      ruleSource: 'config',
      standing: 'answer',
      burst: { maxPerWindow: 2, windowMs: 600_000 },
    });
    expect(chAt2h).toMatchObject({ ruleId: 'owner-global', ruleSource: 'config', afterMs: 7_200_000 });
    expect(res.plan.skipped.some((sk) => sk.ruleId === sessionRule.id && sk.code === 'duplicate_channel_step')).toBe(true);

    // If the backing owner rule is removed, the session rule's channel step is dynamically skipped
    // and the session rule alone NEVER flips allowsHeadlessUpgrade to true on an empty-config host!
    const noOwnerRes = planIoEvent([sessionRule, ...buildDefaultRules()], {
      event: 'question',
      sessionKey: 'worker:1',
      requestKind: 'question',
      riskLevel: 'low',
      isOwner: true,
    });
    expect(noOwnerRes.plan.channelSteps).toEqual([]);
    expect(noOwnerRes.plan.skipped.some((sk) => sk.ruleId === sessionRule.id && sk.code === 'channel_not_owner_allowed')).toBe(true);
    expect(noOwnerRes.plan.allowsHeadlessUpgrade).toBe(false);
  });

  it('when.hasWaiter filters on live non-owner waiter presence while built-in default rules and rules omitting hasWaiter behave identically #IR-1', () => {
    // Validation accepts boolean hasWaiter and rejects non-boolean values.
    const validFalse = validateRuleDraft(
      {
        id: 'owner-hosted-failed',
        on: ['failed'],
        when: { origin: ['hosted'], hasWaiter: false },
        steps: [
          { after: '0s', target: { kind: 'inbox' }, standing: 'observe' },
          { after: '0s', target: { kind: 'channel', channel: 'chat-a' }, standing: 'observe' },
        ],
      },
      { requireId: true },
    );
    expect(validFalse.ok).toBe(true);
    if (validFalse.ok) expect(validFalse.value.when).toEqual({ hasWaiter: false });

    const validTrue = validateRuleDraft(
      {
        id: 'waited-only',
        on: ['failed'],
        when: { hasWaiter: true },
        steps: [{ after: '0s', target: { kind: 'inbox' }, standing: 'observe' }],
      },
      { requireId: true },
    );
    expect(validTrue.ok).toBe(true);
    if (validTrue.ok) expect(validTrue.value.when).toEqual({ hasWaiter: true });

    const invalid = validateRuleDraft(
      {
        id: 'bad-waiter',
        on: ['failed'],
        when: { hasWaiter: 'no' as unknown as boolean },
        steps: [{ after: '0s', target: { kind: 'inbox' }, standing: 'observe' }],
      },
      { requireId: true },
    );
    expect(invalid).toMatchObject({ ok: false, code: 'bad_request' });

    const ruleNoWaiter: LegacyLoweredIoRule = {
      id: 'owner-hosted-failed',
      enabled: true,
      priority: 0,
      on: ['failed'],
      when: { hasWaiter: false },
      steps: [
        { after: 0, target: { kind: 'inbox' }, standing: 'observe' },
        { after: 0, target: { kind: 'channel', channel: 'chat-a' }, standing: 'observe' },
      ],
      source: 'config',
      createdBy: 'config',
      createdAt: 1,
    };
    const ruleAnyWaiter: LegacyLoweredIoRule = {
      id: 'existing-failed-rule',
      enabled: true,
      priority: 0,
      on: ['failed'],
      steps: [{ after: 0, target: { kind: 'channel', channel: 'chat-b' }, standing: 'observe' }],
      source: 'config',
      createdBy: 'config',
      createdAt: 2,
    };
    const rules = [ruleNoWaiter, ruleAnyWaiter, ...buildDefaultRules()];

    // Without a non-owner waiter (`hasWaiter` omitted or false): both rules match.
    for (const hasWaiter of [undefined, false] as const) {
      const res = planIoEvent(rules, {
        event: 'failed',
        ...(hasWaiter !== undefined ? { hasWaiter } : {}),
        upstream: { kind: 'owner', basis: 'starter' },
        isOwner: true,
      });
      expect(res.matched.map((m) => m.ruleId)).toContain('owner-hosted-failed');
      expect(res.matched.map((m) => m.ruleId)).toContain('existing-failed-rule');
      expect(res.plan.inbox).toBe(true);
      expect(res.plan.channelSteps.map((s) => s.ruleId)).toEqual(['owner-hosted-failed', 'existing-failed-rule']);
    }

    // With a live non-owner waiter (`hasWaiter: true`): `hasWaiter: false` rule does NOT match;
    // existing rule omitting `hasWaiter` still matches identically.
    const withWaiter = planIoEvent(rules, {
      event: 'failed',
      hasWaiter: true,
      upstream: { kind: 'agent', sessionKey: 'coord:1', basis: 'wait' },
      isOwner: true,
    });
    expect(withWaiter.matched.map((m) => m.ruleId)).not.toContain('owner-hosted-failed');
    expect(withWaiter.matched.map((m) => m.ruleId)).toContain('existing-failed-rule');
    expect(withWaiter.plan.inbox).toBe(false);
    expect(withWaiter.plan.channelSteps.map((s) => s.ruleId)).toEqual(['existing-failed-rule']);

    // Default table parity: every built-in default rule (`default:request-lifecycle` and
    // `default:notice-upstream`) produces identical matched rules and plan whether `hasWaiter`
    // is omitted, false, or true across every event kind.
    const defaults = buildDefaultRules({ turnNoticeAfterMs: 60_000 });
    const samples: IoRuleTestSample[] = [
      { event: 'request', requestKind: 'tool_approval', riskLevel: 'medium', isOwner: true },
      { event: 'approval', requestKind: 'file_change', riskLevel: 'low', isOwner: true },
      { event: 'question', requestKind: 'question', riskLevel: 'low', hasDeclaredDefaults: true, isOwner: true },
      { event: 'failed', upstream: { kind: 'owner', basis: 'starter' }, isOwner: true },
      { event: 'failed', upstream: { kind: 'none', reason: 'no_upstream' }, isOwner: true },
      { event: 'finished', durationMs: 120_000, upstream: { kind: 'owner', basis: 'starter' }, isOwner: true },
      { event: 'letter', upstream: { kind: 'owner', basis: 'letter' }, isOwner: true },
      { event: 'stalled', upstream: { kind: 'owner', basis: 'starter' }, isOwner: true },
      { event: 'notice', upstream: { kind: 'owner', basis: 'system' }, isOwner: true },
    ];
    for (const base of samples) {
      const rOmitted = planIoEvent(defaults, base);
      const rFalse = planIoEvent(defaults, { ...base, hasWaiter: false });
      const rTrue = planIoEvent(defaults, { ...base, hasWaiter: true });
      expect(rFalse).toEqual(rOmitted);
      expect(rTrue).toEqual(rOmitted);
    }
  });

  it("a dispatched session's request goes first to the agent above it; the person's inbox keeps it, and risk stays human #IR-1 #RQ-8", () => {
    const defaults = buildDefaultRules();
    const lifecycle = defaults.find((r) => r.id === 'default:request-lifecycle')!;
    expect(errors(IoRule, lifecycle)).toEqual([]);
    expect(lifecycle.steps[0]).toEqual({ after: 0, target: { kind: 'upstream' }, standing: 'answer' });
    const worker = { event: 'question' as const, requestKind: 'question', riskLevel: 'low' as const, isOwner: true, sessionKey: 's:worker', hasDeclaredDefaults: false };
    const up = planIoEvent(defaults, { ...worker, upstream: { kind: 'agent', sessionKey: 's:lead', basis: 'dispatch' } });
    expect(up.plan.agentAnswerSteps).toEqual([
      expect.objectContaining({ ruleId: 'default:request-lifecycle', target: { kind: 'agent', sessionKey: 's:lead' }, standing: 'answer', timeoutMs: 120_000 }),
    ]);
    // The person's inbox has it too (held while the agent above may answer), and nothing default upgrades a headless turn.
    expect(up.plan.inbox).toBe(true);
    expect(up.plan.allowsHeadlessUpgrade).toBe(false);

    // The owner above it, or nobody: the inbox alone, as before, and no skipped step said for the default rule.
    for (const upstream of [{ kind: 'owner', basis: 'starter' }, { kind: 'none', reason: 'no_upstream' }] as const) {
      const r = planIoEvent(defaults, { ...worker, upstream });
      expect(r.plan.agentAnswerSteps).toEqual([]);
      expect(r.plan.inbox).toBe(true);
      expect(r.matched.find((m) => m.ruleId === 'default:request-lifecycle')?.skippedSteps?.filter((x) => x.targetKind === 'upstream') ?? []).toEqual([]);
    }
    expect(planIoEvent(defaults, worker).plan.agentAnswerSteps).toEqual([]);

    // What only a person answers stays the person's: high risk, permissions, a secret, one answered in its terminal only.
    const lead = { upstream: { kind: 'agent', sessionKey: 's:lead', basis: 'dispatch' } } as const;
    for (const extra of [{ riskLevel: 'high' as const }, { event: 'approval' as const, requestKind: 'permissions' }, { hasSecretQuestion: true }, { answeredInTerminal: true }]) {
      const r = planIoEvent(defaults, { ...worker, ...lead, ...extra });
      expect(r.plan.agentAnswerSteps).toEqual([]);
      expect(r.plan.inbox).toBe(true);
    }
    // Never itself.
    expect(planIoEvent(defaults, { ...worker, upstream: { kind: 'agent', sessionKey: 's:worker', basis: 'dispatch' } }).plan.agentAnswerSteps).toEqual([]);

    // An owner's rule may say so too; on a notice-only rule an upstream answer step is refused.
    const ok = validateRuleDraft({ id: 'lead-first', on: ['question'], steps: [{ target: { kind: 'upstream' }, standing: 'answer', timeout: '5m' }, { target: { kind: 'inbox' } }] });
    expect(ok.ok).toBe(true);
    const bad = validateRuleDraft({ id: 'bad-lead', on: ['failed'], steps: [{ target: { kind: 'upstream' }, standing: 'answer' }] });
    expect(bad.ok).toBe(false);
    // What only a person answers is never put to the agent above.
    expect(validateRuleDraft({ id: 'perm-lead', on: ['request'], when: { kinds: ['permissions'] }, steps: [{ target: { kind: 'upstream' }, standing: 'answer' }] }).ok).toBe(false);
    expect(validateRuleDraft({ id: 'high-lead', on: ['request'], when: { maxRisk: 'high' }, steps: [{ target: { kind: 'upstream' }, standing: 'answer' }] }).ok).toBe(false);
    // An owner's agent-answer rule that wins leaves no word of the built-in upstream step in a dry run.
    const owners = validateRuleDraft({ id: 'appoint-x', on: ['question'], when: { agents: ['worker'] }, steps: [{ target: { kind: 'agent', sessionKey: 's:other' }, standing: 'answer' }] });
    expect(owners.ok).toBe(true);
    if (owners.ok) {
      const r = planIoEvent([{ ...owners.value, enabled: true, priority: 0, source: 'runtime', createdBy: 'fake:alice', createdAt: 0 } as IoRule, ...defaults], { ...worker, agent: 'worker', upstream: { kind: 'agent', sessionKey: 's:lead', basis: 'dispatch' } });
      expect(r.plan.agentAnswerSteps.map((x) => x.target)).toEqual([{ kind: 'agent', sessionKey: 's:other' }]);
      expect(r.matched.find((m) => m.ruleId === 'default:request-lifecycle')?.skippedSteps?.filter((x) => x.stepIndex === 0) ?? []).toEqual([]);
    }
  });

  it('routes a machine going into maintenance by the default rule to the sessions it concerns and the owner only #IR-1', () => {
    const defaults = buildDefaultRules();
    const rule = defaults.find((r) => r.id === 'default:machine-maintenance')!;
    expect(errors(IoRule, rule)).toEqual([]);
    expect(rule).toMatchObject({ on: ['machine'], when: { kinds: ['maintenance'] }, source: 'default' });

    const down = planIoEvent(defaults, {
      event: 'machine',
      machine: 'box-a',
      machineState: 'maintenance',
      affected: ['s:on-box', 's:waiting-on-it'],
      upstream: { kind: 'owner', basis: 'system' },
      isOwner: true,
    });
    expect(down.matched.map((m) => m.ruleId)).toEqual(['default:machine-maintenance']);
    expect(down.plan.inbox).toBe(true);
    expect(down.plan.agentObserveSteps.map((s) => s.target)).toEqual([
      { kind: 'agent', sessionKey: 's:on-box' },
      { kind: 'agent', sessionKey: 's:waiting-on-it' },
    ]);
    expect(down.plan.channelSteps).toEqual([]);

    // The end of a maintenance, and any other notice, is not this rule's.
    const ready = planIoEvent(defaults, { event: 'machine', machine: 'box-a', machineState: 'ready', affected: ['s:on-box'], upstream: { kind: 'owner', basis: 'system' }, isOwner: true });
    expect(ready.matched).toEqual([]);
    expect(ready.plan.agentObserveSteps).toEqual([]);
    const notice = planIoEvent(defaults, { event: 'notice', sessionKey: 's:on-box', affected: ['s:other'], upstream: { kind: 'owner', basis: 'system' }, isOwner: true });
    expect(notice.matched.map((m) => m.ruleId)).not.toContain('default:machine-maintenance');
    expect(notice.plan.agentObserveSteps).toEqual([]);

    // Paused, it routes nothing.
    const paused = planIoEvent([{ ...rule, enabled: false }], { event: 'machine', machineState: 'maintenance', affected: ['s:on-box'], isOwner: true });
    expect(paused.matched).toEqual([]);
    expect(paused.plan.inbox).toBe(false);

    // No session concerned: the owner alone.
    const none = planIoEvent(defaults, { event: 'machine', machineState: 'maintenance', affected: [], upstream: { kind: 'owner', basis: 'system' }, isOwner: true });
    expect(none.plan.inbox).toBe(true);
    expect(none.plan.agentObserveSteps).toEqual([]);
    expect(none.plan.skipped.map((s) => s.code)).toContain('no_affected');
  });

  it('validates machine rules: the affected target, machine states in when.kinds only with on machine #IR-1', () => {
    const ok = validateRuleDraft({
      id: 'machines-back',
      on: ['machine'],
      when: { kinds: ['ready'] },
      steps: [{ target: { kind: 'affected' } }, { target: { kind: 'inbox' } }],
    });
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.value.steps[0]).toEqual({ after: 0, target: { kind: 'affected' }, standing: 'observe' });
    expect(validateRuleDraft({ id: 'm1', on: ['notice'], when: { kinds: ['maintenance'] }, steps: [{ target: { kind: 'inbox' } }] }).ok).toBe(false);
    expect(validateRuleDraft({ id: 'm1', on: ['request'], steps: [{ target: { kind: 'affected' } }] }).ok).toBe(false);
    expect(validateRuleDraft({ id: 'm1', on: ['machine'], steps: [{ after: '10s', target: { kind: 'affected' } }] }).ok).toBe(false);
    expect(validateSessionRuleDraft({ on: ['failed'], steps: [{ target: { kind: 'affected' } }] }, { callerSession: 's:a', allowedChannelDestinations: new Set(), generatedSuffix: 'x1' }).ok).toBe(false);
  });
});
