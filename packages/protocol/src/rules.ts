import { Type, type Static } from '@sinclair/typebox';
import { ChannelAccountProfile, ChannelPlace } from './places.js';
import { RequestKind, RequestRiskLevel } from './requests.js';
import { LetterKind } from './wait.js';

export * from './rule-duration.js';

/*
 * Unified IO Rules protocol schemas (docs/design/io-rules/README.md, feature `io.rules`).
 *
 * Replaces `feed.routes`, `policy.requests`, and `policy.appointments` with one declarative
 * event-routing, timed-escalation, and session-delivery rule model.
 */

/** User-authored rule IDs (`rules[]` in config and `rules.add`): no `:` allowed (reserves `default:` / `legacy:`). */
export const USER_RULE_ID_PATTERN = '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$';

/** Stored/returned rule IDs (`IoRule.id` and `rules.remove`): permits system-reserved `default:`, `legacy:`, and `session:` namespaces up to 128 chars. */
export const STORED_RULE_ID_PATTERN =
  '^(?:(?:default|legacy|session):[A-Za-z0-9][A-Za-z0-9._:-]{0,119}|[A-Za-z0-9][A-Za-z0-9._-]{0,63})$';

/**
 * Duration literal: non-negative integer milliseconds OR compact duration string
 * matching `/^([0-9]+)(ms|s|m|h|d)$/` (e.g. `"0s"`, `"30s"`, `"10m"`, `"2h"`, `"24h"`, `"7d"`).
 * Normalized to integer milliseconds at load/add time.
 */
export const RuleDuration = Type.Union([
  Type.Integer({ minimum: 0 }),
  Type.String({ pattern: '^[0-9]+(ms|s|m|h|d)$' }),
]);
export type RuleDuration = Static<typeof RuleDuration>;

export const IoEventKind = Type.Union([
  Type.Literal('request'),   // matches all request kinds (approval + question + elicitation)
  Type.Literal('approval'),  // tool_approval | file_change | permissions
  Type.Literal('question'),  // question | elicitation
  Type.Literal('failed'),    // turn.failed | delivery_uncertain | turn_cut
  Type.Literal('finished'),  // turn.completed (subject to minDurationMs)
  Type.Literal('letter'),    // mailbox / tell letter notices
  Type.Literal('stalled'),   // agent.needs_you stalled notices
  Type.Literal('notice'),    // general owner notices (incl. request lifecycle notices)
  Type.Literal('machine'),   // a machine's state was set (`machine.state.set`: maintenance, ready again)
]);
export type IoEventKind = Static<typeof IoEventKind>;

/** Optional per-step notice burst folding bounds on channel targets. */
export const IoRuleBurst = Type.Object(
  {
    /** Maximum individual notices sent before folding into a "+N more" summary (default 3, bounds 1..100). */
    maxPerWindow: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
    /** Burst window duration (default "5m", bounds 1s..24h). */
    window: Type.Optional(RuleDuration),
  },
  { additionalProperties: false },
);
export type IoRuleBurst = Static<typeof IoRuleBurst>;

/** The state a `machine` event says a machine went into (`when.kinds` filters by it). */
export const MachineStateKind = Type.Union([Type.Literal('maintenance'), Type.Literal('ready')]);
export type MachineStateKind = Static<typeof MachineStateKind>;

/** A kind `when.kinds` names: a request's kind, a letter's, or the state a machine event went into. */
export const IoRuleKind = Type.Union([RequestKind, LetterKind, MachineStateKind]);
export type IoRuleKind = Static<typeof IoRuleKind>;

export const IoRuleCondition = Type.Object(
  {
    /** Exact session keys or `prefix*` wildcards (e.g. `"worker-agent:*"`). */
    sessions: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 1 })),
    /** Agent names. */
    agents: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 1 })),
    /** Binding IDs matched via `router.explain(firstInputId)` (supports static and host bindings). */
    bindings: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 1 })),
    /**
     * Not a condition (decision 68: a session the host started and one it follows are one kind of session). Only
     * so a rule stored or sent by an older version still loads: the host drops it when it validates or loads a rule.
     */
    origin: Type.Optional(Type.Unknown()),
    /** Whether the session has an active wait/watch (`true`) or is unwatched (`false`). */
    watched: Type.Optional(Type.Boolean()),
    /**
     * Whether a live non-owner waiter (another agent session, a non-owner person/client `Wait`,
     * or a live non-owner blocking caller) is waiting on the session. The owner's own waiting does
     * not count as `true`. Set `false` to fire only when nobody else is waiting for the session.
     */
    hasWaiter: Type.Optional(Type.Boolean()),
    /**
     * Kinds of requests, of letters and of machine states. Each event is filtered by the kinds of its own family: a
     * request by the request kinds listed (`on` request/approval/question), a letter by the letter kinds listed
     * (`problem`, `on` letter), a machine event by the states listed (`maintenance`, `ready`, `on` machine); a
     * family none of whose kinds is listed is not filtered by this.
     */
    kinds: Type.Optional(Type.Array(IoRuleKind, { minItems: 1 })),
    /** Inclusive risk bounds evaluated against `classifyRequestRisk(req)` (`RQ-6`). */
    minRisk: Type.Optional(RequestRiskLevel),
    maxRisk: Type.Optional(RequestRiskLevel),
    /** Minimum live turn duration in ms for `finished` events (requires `'finished'` in `on`). */
    minDurationMs: Type.Optional(Type.Integer({ minimum: 0 })),
  },
  { additionalProperties: false },
);
export type IoRuleCondition = Static<typeof IoRuleCondition>;

export const IoRuleTarget = Type.Union([
  /** Owner's durable inbox (`requests.list` / `notices.read` / northbound display surfaces). */
  Type.Object({ kind: Type.Literal('inbox') }, { additionalProperties: false }),
  /**
   * Direct upstream of the event (notice-only, `standing: 'observe'`): resolves to the
   * dispatching/waiting agent session, the owner's inbox (when owner is upstream), or nobody.
   */
  Type.Object({ kind: Type.Literal('upstream') }, { additionalProperties: false }),
  /** Out-of-band channel destination delivered via `FeedDeliverer` + `Outbox`. */
  Type.Object(
    {
      kind: Type.Literal('channel'),
      channel: Type.String({ minLength: 1 }),
      account: Type.Optional(Type.String({ minLength: 1 })),
      conversationId: Type.Optional(Type.String({ minLength: 1 })),
      threadId: Type.Optional(Type.String({ minLength: 1 })),
    },
    { additionalProperties: false },
  ),
  /**
   * Another agent session, delivered via `listen_items` + `WN-3` hosted `system` input. `sessionKey` may be a role
   * address `role:<label>` (feature `session.role.address`): resolved when the event is delivered.
   */
  Type.Object(
    {
      kind: Type.Literal('agent'),
      sessionKey: Type.String({ minLength: 1 }),
    },
    { additionalProperties: false },
  ),
  /**
   * The live session holding the owner's role `role` (feature `session.role.address`, INVARIANTS SI-12), resolved
   * when the event is delivered: the holder most recently active; none holds it: held on `role:<label>` until one does.
   */
  Type.Object(
    {
      kind: Type.Literal('agent'),
      role: Type.String({ minLength: 1, maxLength: 200 }),
    },
    { additionalProperties: false },
  ),
  /**
   * The sessions the event concerns (notice-only, `standing: 'observe'`): for a `machine` event, the sessions
   * running on that machine and the sessions waiting on or asking them. An event that names none reaches nobody.
   */
  Type.Object({ kind: Type.Literal('affected') }, { additionalProperties: false }),
  /** Terminal step: assume validated declared defaults on eligible non-high-risk `question` requests. */
  Type.Object({ kind: Type.Literal('default_answer') }, { additionalProperties: false }),
  /** Terminal step: expire an unanswered request and park its turn (never synthesize `deny`). */
  Type.Object({ kind: Type.Literal('expire') }, { additionalProperties: false }),
]);
export type IoRuleTarget = Static<typeof IoRuleTarget>;

/**
 * The session key an agent target names: its `sessionKey`, or the role address `role:<label>` of a
 * `{ kind: "agent", role }` target (resolved to the role's holder when the event is planned).
 */
export function agentTargetKey(t: { sessionKey: string } | { role: string }): string {
  return 'role' in t ? `role:${t.role}` : t.sessionKey;
}

export const IoRuleStanding = Type.Union([
  Type.Literal('observe'),
  Type.Literal('answer'),
]);
export type IoRuleStanding = Static<typeof IoRuleStanding>;

export const IoRuleStep = Type.Object(
  {
    /** Delay relative to the current phase clock (default 0 ms; MUST be 0 for `agent` `answer` steps). */
    after: Type.Optional(RuleDuration),
    target: IoRuleTarget,
    /**
     * What the target may do with the delivered event:
     * - `inbox`: defaults to `'answer'` on request events, `'observe'` on notices.
     * - `channel`: defaults to `'answer'` on request events, `'observe'` on notices.
     * - `agent`: REQUIRED (explicit over implicit — `'observe'` or `'answer'`).
     * - `default_answer` / `expire`: MUST be omitted.
     */
    standing: Type.Optional(IoRuleStanding),
    /**
     * Time limit for `target.kind === 'agent'` with `standing === 'answer'` only.
     * Bounds: [5s, 15m] (5_000..900_000 ms); default `"2m"` (120_000 ms).
     * Expiry always passes on to subsequent steps — NEVER answers.
     */
    timeout: Type.Optional(RuleDuration),
    /** Optional notice burst-folding policy (`target.kind === 'channel'` only). */
    burst: Type.Optional(IoRuleBurst),
  },
  { additionalProperties: false },
);
export type IoRuleStep = Static<typeof IoRuleStep>;

export const IoRuleSource = Type.Union([
  Type.Literal('runtime'),
  Type.Literal('config'),
  Type.Literal('legacy'),
  Type.Literal('session'),
  Type.Literal('default'),
]);
export type IoRuleSource = Static<typeof IoRuleSource>;

export const IoRuleDraft = Type.Object(
  {
    id: Type.Optional(Type.String({ pattern: USER_RULE_ID_PATTERN })),
    label: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
    enabled: Type.Optional(Type.Boolean()),
    priority: Type.Optional(Type.Integer({ minimum: -1000, maximum: 1000 })),
    on: Type.Array(IoEventKind, { minItems: 1 }),
    when: Type.Optional(IoRuleCondition),
    steps: Type.Array(IoRuleStep, { minItems: 1, maxItems: 16 }),
    ttlMs: Type.Optional(Type.Integer({ minimum: 1_000 })),
    expiresAt: Type.Optional(Type.Number()),
  },
  { additionalProperties: false },
);
export type IoRuleDraft = Static<typeof IoRuleDraft>;

export const IoRule = Type.Object(
  {
    id: Type.String({ pattern: STORED_RULE_ID_PATTERN }),
    label: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
    enabled: Type.Boolean(),
    priority: Type.Integer(),
    on: Type.Array(IoEventKind, { minItems: 1 }),
    when: Type.Optional(IoRuleCondition),
    steps: Type.Array(IoRuleStep, { minItems: 1, maxItems: 16 }),
    source: IoRuleSource,
    createdBy: Type.String({ minLength: 1 }),
    createdAt: Type.Number(),
    expiresAt: Type.Optional(Type.Number()),
    revokedAt: Type.Optional(Type.Number()),
    revokedBy: Type.Optional(Type.String({ minLength: 1 })),
  },
  { additionalProperties: true },
);
export type IoRule = Static<typeof IoRule>;

export const IoNoticeUpstream = Type.Union([
  Type.Object(
    {
      kind: Type.Literal('owner'),
      principal: Type.Optional(Type.String({ minLength: 1 })),
      basis: Type.Optional(
        Type.Union([
          Type.Literal('wait'),
          Type.Literal('dispatch'),
          Type.Literal('starter'),
          Type.Literal('letter'),
          Type.Literal('request'),
          Type.Literal('system'),
        ]),
      ),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      kind: Type.Literal('agent'),
      sessionKey: Type.String({ minLength: 1 }),
      basis: Type.Optional(
        Type.Union([
          Type.Literal('wait'),
          Type.Literal('dispatch'),
          Type.Literal('subagent_parent'),
        ]),
      ),
    },
    { additionalProperties: false },
  ),
  Type.Object(
    {
      kind: Type.Literal('none'),
      reason: Type.Optional(
        Type.Union([
          Type.Literal('no_upstream'),
          Type.Literal('untracked_parent'),
          Type.Literal('non_owner_starter'),
          Type.Literal('orphaned'),
          Type.Literal('caller_waiting'),
        ]),
      ),
    },
    { additionalProperties: false },
  ),
]);
export type IoNoticeUpstream = Static<typeof IoNoticeUpstream>;

export const IoRuleTestSample = Type.Object(
  {
    event: IoEventKind,
    sessionKey: Type.Optional(Type.String({ minLength: 1 })),
    agent: Type.Optional(Type.String({ minLength: 1 })),
    bindingId: Type.Optional(Type.String({ minLength: 1 })),
    /** Not a condition (see `IoRuleCondition.origin`); a sample from an older client may carry it and it is ignored. */
    origin: Type.Optional(Type.Unknown()),
    watched: Type.Optional(Type.Boolean()),
    hasWaiter: Type.Optional(Type.Boolean()),
    callerWaiting: Type.Optional(Type.Boolean()),
    upstream: Type.Optional(IoNoticeUpstream),
    requestKind: Type.Optional(RequestKind),
    /** A `letter` event's kind (`problem`); absent: a plain letter. */
    letterKind: Type.Optional(LetterKind),
    riskLevel: Type.Optional(RequestRiskLevel),
    hasSecretQuestion: Type.Optional(Type.Boolean()),
    /** Still accepted from older clients and ignored: a pane card is answered as any request is (decision 68). */
    isObservedScreenCard: Type.Optional(Type.Boolean()),
    /**
     * The request is answered in its terminal only: the session declares `answers: "none"`, or a pane card has no
     * choices to press. `expire`, `default_answer` and an agent's answer are skipped (`answered_in_terminal`).
     */
    answeredInTerminal: Type.Optional(Type.Boolean()),
    hasDeclaredDefaults: Type.Optional(Type.Boolean()),
    durationMs: Type.Optional(Type.Integer({ minimum: 0 })),
    /** A `machine` event's machine and the state it went into (matched by `when.kinds`). */
    machine: Type.Optional(Type.String({ minLength: 1 })),
    machineState: Type.Optional(MachineStateKind),
    /** The sessions the event concerns (`affected` targets); a dry run of a machine event lists them from the machine. */
    affected: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
    delegationChain: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
    isOwner: Type.Optional(Type.Boolean()),
    principals: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
  },
  { additionalProperties: false },
);
export type IoRuleTestSample = Static<typeof IoRuleTestSample>;

export const IoRuleSkippedStep = Type.Object(
  {
    ruleId: Type.String({ pattern: STORED_RULE_ID_PATTERN }),
    stepIndex: Type.Integer({ minimum: 0 }),
    target: IoRuleTarget,
    standing: Type.Optional(IoRuleStanding),
    code: Type.String({ minLength: 1 }),
    reason: Type.String({ minLength: 1 }),
  },
  { additionalProperties: true },
);
export type IoRuleSkippedStep = Static<typeof IoRuleSkippedStep>;

export const IoRuleTestMatch = Type.Object(
  {
    ruleId: Type.String({ pattern: STORED_RULE_ID_PATTERN }),
    label: Type.Optional(Type.String()),
    source: IoRuleSource,
    priority: Type.Integer(),
    specificity: Type.Integer({ minimum: 0 }),
    skippedSteps: Type.Optional(
      Type.Array(
        Type.Object(
          {
            stepIndex: Type.Integer({ minimum: 0 }),
            targetKind: Type.Union([
              Type.Literal('inbox'),
              Type.Literal('upstream'),
              Type.Literal('channel'),
              Type.Literal('agent'),
              Type.Literal('affected'),
              Type.Literal('default_answer'),
              Type.Literal('expire'),
            ]),
            code: Type.String({ minLength: 1 }),
            reason: Type.String({ minLength: 1 }),
          },
          { additionalProperties: true },
        ),
      ),
    ),
  },
  { additionalProperties: true },
);
export type IoRuleTestMatch = Static<typeof IoRuleTestMatch>;

export const IoRulePlannedStep = Type.Object(
  {
    ruleId: Type.String({ pattern: STORED_RULE_ID_PATTERN }),
    ruleSource: IoRuleSource,
    stepIndex: Type.Integer({ minimum: 0 }),
    stepKey: Type.String({ minLength: 1 }),
    afterMs: Type.Integer({ minimum: 0 }),
    target: IoRuleTarget,
    standing: Type.Optional(IoRuleStanding),
    timeoutMs: Type.Optional(Type.Integer({ minimum: 5_000, maximum: 900_000 })),
    /** Preserved `feed.routes[].id` for legacy-lowered channel steps (`feed_deliveries.rule_id` compat). */
    legacyRouteId: Type.Optional(Type.String({ minLength: 1 })),
    /** Legacy 1-based reminder stage when lowered from `feed.routes` reminders. */
    legacyReminderIndex: Type.Optional(Type.Integer({ minimum: 1 })),
    /** For legacy `feed.routes` with `push: 'on_reminder'`, timed steps preserve `stage: 'reminder'`. */
    legacyForceReminderStage: Type.Optional(Type.Boolean()),
    /** Normalized notice burst-folding policy for channel targets. */
    burst: Type.Optional(
      Type.Object({
        maxPerWindow: Type.Integer({ minimum: 1, maximum: 100 }),
        windowMs: Type.Integer({ minimum: 1_000 }),
      }),
    ),
  },
  { additionalProperties: true },
);
export type IoRulePlannedStep = Static<typeof IoRulePlannedStep>;

export const IoRuleExecutionPlan = Type.Object(
  {
    ownerEligible: Type.Boolean(),
    inbox: Type.Boolean(),
    agentAnswerSteps: Type.Array(IoRulePlannedStep),
    agentObserveSteps: Type.Array(IoRulePlannedStep),
    channelSteps: Type.Array(IoRulePlannedStep),
    defaultAnswer: Type.Optional(IoRulePlannedStep),
    expire: Type.Optional(IoRulePlannedStep),
    steps: Type.Array(IoRulePlannedStep),
    skipped: Type.Array(IoRuleSkippedStep),
    escalationNotice: Type.Optional(
      Type.Object(
        {
          code: Type.Union([Type.Literal('delegation_cycle'), Type.Literal('delegation_depth_exceeded')]),
          detail: Type.String({ minLength: 1 }),
        },
        { additionalProperties: false },
      ),
    ),
    allowsHeadlessUpgrade: Type.Boolean(),
  },
  { additionalProperties: true },
);
export type IoRuleExecutionPlan = Static<typeof IoRuleExecutionPlan>;

export const IoRuleTestResult = Type.Object(
  {
    matched: Type.Array(IoRuleTestMatch),
    plan: IoRuleExecutionPlan,
    notes: Type.Optional(Type.Array(Type.String())),
  },
  { additionalProperties: true },
);
export type IoRuleTestResult = Static<typeof IoRuleTestResult>;

/** Arguments for `rules.list` (owner/host only, feature `io.rules`). */
export const RulesListArgsFields = {
  includeAll: Type.Optional(Type.Boolean()),
};
export const RulesListArgs = Type.Object(RulesListArgsFields, { additionalProperties: false });
export type RulesListArgs = Static<typeof RulesListArgs>;

/** Result payload for `rules.list`. */
export const RulesListResult = Type.Object(
  {
    rules: Type.Array(IoRule),
    /** How the channel places the rules' steps name read (`ChannelPlace`): only those something is known about. */
    places: Type.Optional(Type.Array(ChannelPlace)),
    /** Who the channel accounts these name are on their platforms (`ChannelAccountProfile`), for those that told. */
    accounts: Type.Optional(Type.Array(ChannelAccountProfile)),
  },
  { additionalProperties: true },
);
export type RulesListResult = Static<typeof RulesListResult>;

/** Arguments for `rules.add` (owner/host only, feature `io.rules`). */
export const RulesAddArgsFields = {
  rule: IoRuleDraft,
};
export const RulesAddArgs = Type.Object(RulesAddArgsFields, { additionalProperties: false });
export type RulesAddArgs = Static<typeof RulesAddArgs>;

/** Result payload for `rules.add`. */
export const RulesAddResult = Type.Object(
  {
    rule: IoRule,
  },
  { additionalProperties: true },
);
export type RulesAddResult = Static<typeof RulesAddResult>;

/** Arguments for `rules.remove` (owner/host only, feature `io.rules`). */
export const RulesRemoveArgsFields = {
  ruleId: Type.String({ minLength: 1, maxLength: 128, pattern: STORED_RULE_ID_PATTERN }),
};
export const RulesRemoveArgs = Type.Object(RulesRemoveArgsFields, { additionalProperties: false });
export type RulesRemoveArgs = Static<typeof RulesRemoveArgs>;

/** Result payload for `rules.remove`. */
export const RulesRemoveResult = Type.Object(
  {
    removed: Type.Boolean(),
    rule: Type.Optional(IoRule),
  },
  { additionalProperties: true },
);
export type RulesRemoveResult = Static<typeof RulesRemoveResult>;

/** Arguments for `rules.setEnabled` (owner/host only, feature `io.rules.pause`): pause or resume any rule but an agent's own. */
export const RulesSetEnabledArgsFields = {
  ruleId: Type.String({ minLength: 1, maxLength: 128, pattern: STORED_RULE_ID_PATTERN }),
  enabled: Type.Boolean(),
};
export const RulesSetEnabledArgs = Type.Object(RulesSetEnabledArgsFields, { additionalProperties: false });
export type RulesSetEnabledArgs = Static<typeof RulesSetEnabledArgs>;

/** Result payload for `rules.setEnabled`: the rule as it is now; `changed` false when it already was so. */
export const RulesSetEnabledResult = Type.Object({ rule: IoRule, changed: Type.Boolean() }, { additionalProperties: true });
export type RulesSetEnabledResult = Static<typeof RulesSetEnabledResult>;

/** Arguments for `rules.test` (owner/host only, feature `io.rules`). */
export const RulesTestArgsFields = {
  sample: IoRuleTestSample,
};
export const RulesTestArgs = Type.Object(RulesTestArgsFields, { additionalProperties: false });
export type RulesTestArgs = Static<typeof RulesTestArgs>;

/** Result payload for `rules.test`. */
export const RulesTestResult = IoRuleTestResult;
export type RulesTestResult = IoRuleTestResult;
