import { Type, type Static } from '@sinclair/typebox';

/** An answer to a harness request (tool approval, question). */
export const Decision = Type.Union([
  Type.Object({ kind: Type.Literal('allow_once') }),
  Type.Object({ kind: Type.Literal('allow_session'), updatedPermissions: Type.Optional(Type.Unknown()) }),
  Type.Object({
    kind: Type.Literal('deny'),
    message: Type.Optional(Type.String()),
    interruptTurn: Type.Optional(Type.Boolean()),
  }),
  Type.Object({
    kind: Type.Literal('answer'),
    answers: Type.Record(Type.String(), Type.Union([Type.String(), Type.Array(Type.String())])),
  }),
  /** Harness-specific decision passed through verbatim. */
  Type.Object({ kind: Type.Literal('native'), payload: Type.Unknown() }),
]);
export type Decision = Static<typeof Decision>;
export type DecisionKind = Decision['kind'];

/** Kind of a harness request (`request.opened.kind`). */
export const RequestKind = Type.Union([
  Type.Literal('tool_approval'),
  Type.Literal('file_change'),
  Type.Literal('permissions'),
  Type.Literal('question'),
  Type.Literal('elicitation'),
]);
export type RequestKind = Static<typeof RequestKind>;

export const HumanResolver = Type.Object({
  kind: Type.Literal('human'),
  principals: Type.Array(Type.String()),
  routes: Type.Array(Type.String()),
  /**
   * Deny the request unanswered after this long (instead of the session's default; a request
   * whose harness set `expiresAt` keeps that). E.g. shorter for a turn nobody is present for.
   */
  timeoutMs: Type.Optional(Type.Integer({ minimum: 1000 })),
  /** One line shown with the request wherever it renders (why it is asked, what "always" would keep). */
  note: Type.Optional(Type.String({ maxLength: 500 })),
  /**
   * What the request's line starts with, before its title, wherever it renders: the host knows
   * its people's language, agents-io does not (default `Approval needed: ` / `Answer needed: `;
   * e.g. `需要批准：`).
   */
  heading: Type.Optional(Type.String({ minLength: 1, maxLength: 40 })),
  /**
   * `allow_once`: a person's `allow_session` reaches the harness as `allow_once` (the host keeps
   * the "always" itself, revocably, rather than the harness's own permission rules); the recorded
   * decision stays `allow_session`.
   */
  allowSessionAs: Type.Optional(Type.Literal('allow_once')),
});
export type HumanResolver = Static<typeof HumanResolver>;

/** Bounded delegation to an owner-appointed interactive agent session (`RQ-8`, feature `requests.appointed`). */
export const AgentResolver = Type.Object({
  kind: Type.Literal('agent'),
  sessionKey: Type.String({ minLength: 1 }),
  appointedBy: Type.String({ minLength: 1 }),
  appointmentId: Type.String({ minLength: 1 }),
  /** Originating IO rule id when delegated by `io.rules`. */
  ruleId: Type.Optional(Type.String({ minLength: 1 })),
  /** Zero-based step index inside the originating IO rule. */
  stepIndex: Type.Optional(Type.Integer({ minimum: 0 })),
  timeoutMs: Type.Integer({ minimum: 5_000, maximum: 900_000 }),
  kinds: Type.Array(RequestKind, { minItems: 1 }),
  maxRisk: Type.Union([Type.Literal('low'), Type.Literal('medium')]),
  chain: Type.Optional(Type.Array(Type.String())),
  escalate: Type.Optional(HumanResolver),
});
export type AgentResolver = Static<typeof AgentResolver>;

/**
 * Who answers a request. Chosen by the host's `Policy.resolve`. Only `human`
 * requests are ever pushed to people; the default is `auto`.
 */
export const Resolver = Type.Union([
  Type.Object({ kind: Type.Literal('auto'), decision: Decision }),
  Type.Object({
    kind: Type.Literal('model'),
    model: Type.String(),
    prompt: Type.Optional(Type.String()),
    /**
     * Who answers when the review escalates or cannot decide (no reviewer, an error, a timeout);
     * without it `Policy.escalate` decides.
     */
    escalate: Type.Optional(Type.Union([Type.Object({ kind: Type.Literal('auto'), decision: Decision }), HumanResolver])),
  }),
  AgentResolver,
  HumanResolver,
  /** The host answers asynchronously via a `resolve` command. */
  Type.Object({ kind: Type.Literal('host') }),
]);
export type Resolver = Static<typeof Resolver>;

export const ResolvedBy = Type.Union([
  Type.Object({
    kind: Type.Union([
      Type.Literal('auto'),
      Type.Literal('model'),
      Type.Literal('human'),
      Type.Literal('host'),
      Type.Literal('harness'),
      Type.Literal('default'),
      Type.Literal('agent'),
    ]),
    /** The principal the answer counts as. */
    id: Type.Optional(Type.String()),
    /** Relayed by this host connection on `id`'s behalf (`resolve { onBehalfOf }`), e.g. `host:<name>`. */
    via: Type.Optional(Type.String()),
    /** Surface/adapter where the request was answered (e.g. `terminal`, `local`, `console`, `host`, channel/module adapter name). */
    where: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
    /** Owner principal who appointed the delegate agent (`kind: 'agent'` only, `RQ-8`). */
    appointedBy: Type.Optional(Type.String({ minLength: 1 })),
    /** Appointment id authorizing the delegate agent (`kind: 'agent'` only, `RQ-8`). */
    appointmentId: Type.Optional(Type.String({ minLength: 1 })),
    /** IO rule id authorizing the delegate agent (`kind: 'agent'` only, `io.rules`). */
    ruleId: Type.Optional(Type.String({ minLength: 1 })),
    /** The session that answered (`kind: 'agent'` only; decision 86, which `where: "appointed:<session>"` carried before). */
    session: Type.Optional(Type.String({ minLength: 1 })),
  }),
  Type.Literal('timeout'),
  Type.Literal('runtime_cancelled'),
]);
// A harness-native reviewer is `{ kind: 'harness', id: 'auto_review' }`.

/** Structured question carried by a `question` / `elicitation` request. */
export const RequestQuestion = Type.Object({
  id: Type.String(),
  text: Type.String(),
  header: Type.Optional(Type.String()),
  options: Type.Optional(Type.Array(Type.Object({ label: Type.String(), description: Type.Optional(Type.String()) }))),
  multiSelect: Type.Optional(Type.Boolean()),
  /** Answer must not be echoed to other ends. */
  secret: Type.Optional(Type.Boolean()),
  /** Explicit default answer declared by the asker (non-secret `question` requests only). */
  defaultAnswer: Type.Optional(Type.Union([Type.String(), Type.Array(Type.String())])),
});
export type RequestQuestion = Static<typeof RequestQuestion>;
export type ResolvedBy = Static<typeof ResolvedBy>;

/** Fail-closed risk level of a request (`RQ-6`). */
export const RequestRiskLevel = Type.Union([
  Type.Literal('low'),
  Type.Literal('medium'),
  Type.Literal('high'),
]);
export type RequestRiskLevel = Static<typeof RequestRiskLevel>;

/** Numeric rank for comparing risk levels (`low < medium < high`). */
export function riskRank(level: RequestRiskLevel): number {
  return level === 'low' ? 0 : level === 'medium' ? 1 : 2;
}

/** Persistent observable waiting-lifecycle state of a request (`RQ-7`). */
export const RequestWaitState = Type.Union([
  Type.Literal('open'),
  Type.Literal('pending_agent'),
  Type.Literal('reminded'),
  Type.Literal('expired_parked'),
  Type.Literal('default_assumed'),
  Type.Literal('answered'),
  Type.Literal('withdrawn'),
]);
export type RequestWaitState = Static<typeof RequestWaitState>;

/** Next scheduled waiting-lifecycle action for an active request. */
export const RequestNextAction = Type.Union([
  Type.Literal('agent_timeout'),
  Type.Literal('default_assume'),
  Type.Literal('remind'),
  Type.Literal('expire_park'),
]);
export type RequestNextAction = Static<typeof RequestNextAction>;

/** Findings recorded when an appointed reviewer passes a request up to a person. */
export const RequestPassUp = Type.Object(
  {
    by: Type.String({ minLength: 1 }),
    at: Type.Number(),
    reason: Type.String({ minLength: 1 }),
    note: Type.Optional(Type.String({ maxLength: 1000 })),
  },
  { additionalProperties: true },
);
export type RequestPassUp = Static<typeof RequestPassUp>;

/** Owner-only responsibility changes for one request. Times are epoch milliseconds.
 * Actors name sessions or kinds, never principals, grants, or credentials. */
export const RequestHistoryEntry = Type.Object(
  {
    at: Type.Integer({ minimum: 0, maximum: 253_402_300_799_999 }),
    kind: Type.Union([
      Type.Literal('opened'),
      Type.Literal('assigned'),
      Type.Literal('transferred'),
      Type.Literal('passed_up'),
      Type.Literal('answered'),
      Type.Literal('cancelled'),
      Type.Literal('expired'),
    ]),
    by: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
    to: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
    reason: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
    note: Type.Optional(Type.String({ maxLength: 1000 })),
  },
  { additionalProperties: false },
);
export type RequestHistoryEntry = Static<typeof RequestHistoryEntry>;
export const REQUEST_HISTORY_LIMIT = 16;
export const RequestHistory = Type.Array(RequestHistoryEntry, { maxItems: REQUEST_HISTORY_LIMIT });
export type RequestHistory = Static<typeof RequestHistory>;

/** In-process lookup for a disconnected owner's card. A provider may have
 * hashed the identifiers into its key, even when the card had no action. */
export interface RequestHistoryLookup {
  openedAt: number;
  matches(identity: { sessionKey: string; requestId: string; turnId?: string }): boolean;
}

/** Minimal request fields needed by `classifyRequestRisk`. */
export interface ClassifiableRequest {
  kind: RequestKind;
  risk?: { writes?: boolean; network?: boolean; elevated?: boolean };
  defaultDeny?: boolean;
  questions?: ReadonlyArray<{ secret?: boolean }>;
}

/**
 * Pure, fail-closed risk floor classification for a harness request (`RQ-6`).
 * Unclassified `defaultDeny` tool/file approvals and arbitrary mutating tool approvals
 * fail closed to `'high'`. Policy rules may promote risk to `'high'` but never demote it.
 */
export function classifyRequestRisk(req: ClassifiableRequest): RequestRiskLevel {
  const risk = req.risk ?? {};
  const writes = risk.writes === true;
  const network = risk.network === true;
  const elevated = risk.elevated === true;
  const defaultDeny = req.defaultDeny === true;
  const hasSecretQuestion = req.questions?.some((q) => q.secret === true) === true;

  if (
    elevated ||
    req.kind === 'permissions' ||
    (req.kind === 'tool_approval' && writes) ||
    (writes && network) ||
    hasSecretQuestion ||
    (defaultDeny && network) ||
    (defaultDeny && !writes && !network && !elevated && (req.kind === 'tool_approval' || req.kind === 'file_change'))
  ) {
    return 'high';
  }
  if (
    (req.kind === 'file_change' && writes) ||
    network ||
    (req.kind === 'elicitation' && defaultDeny)
  ) {
    return 'medium';
  }
  return 'low';
}

/** One open pending request across any session (`requests.list`, feature `requests.list`). */
export const OpenRequest = Type.Object(
  {
    sessionKey: Type.String({ minLength: 1 }),
    requestId: Type.String({ minLength: 1 }),
    kind: RequestKind,
    title: Type.String(),
    turnId: Type.Optional(Type.String()),
    /** When `request.opened` was logged (epoch ms). */
    openedAt: Type.Number(),
    expiresAt: Type.Optional(Type.Number()),
    risk: Type.Object({
      writes: Type.Optional(Type.Boolean()),
      network: Type.Optional(Type.Boolean()),
      elevated: Type.Optional(Type.Boolean()),
    }),
    /** Full-tier request details (command line, path/diff preview, plan); omitted at card tier. */
    inputPreview: Type.Optional(Type.String()),
    heldOptions: Type.Optional(
      Type.Array(
        Type.Object({
          label: Type.String(),
          why: Type.Union([Type.Literal('kept_beyond_session'), Type.Literal('free_text'), Type.Literal('permission_mode')]),
        }),
      ),
    ),
    questions: Type.Optional(Type.Array(RequestQuestion)),
    allowedDecisions: Type.Array(Type.String()),
    allowAlways: Type.Boolean(),
    defaultDeny: Type.Boolean(),
    resolverKind: Type.Optional(
      Type.Union([Type.Literal('human'), Type.Literal('host'), Type.Literal('auto'), Type.Literal('model'), Type.Literal('agent')]),
    ),
    /** True when the asking caller may resolve this request (`command { type: "resolve" }`). */
    answerable: Type.Boolean(),
    agent: Type.Optional(Type.String()),
    harness: Type.Optional(
      Type.Object({
        kind: Type.String(),
        instance: Type.Optional(Type.String()),
        model: Type.Optional(Type.String()),
      }),
    ),
    machine: Type.Optional(Type.String()),
    cwd: Type.Optional(Type.String()),
    /** Fail-closed risk level (`RQ-6`). */
    riskLevel: Type.Optional(RequestRiskLevel),
    /** Current persistent waiting-lifecycle state (`RQ-7`). */
    waitState: Type.Optional(RequestWaitState),
    /** Number of reminder pushes delivered so far (`0` = none yet). */
    reminderStage: Type.Optional(Type.Integer({ minimum: 0 })),
    /** Next scheduled waiting-lifecycle action, if any. */
    nextAction: Type.Optional(RequestNextAction),
    /** Epoch ms when `nextAction` is scheduled to run. */
    nextActionAt: Type.Optional(Type.Number()),
    /** 1-based reminder stage index when `nextAction === 'remind'`. */
    nextReminderIndex: Type.Optional(Type.Integer({ minimum: 1 })),
    /** Epoch ms when the request entered human/host waiting (reset on escalation). */
    waitingSince: Type.Optional(Type.Number()),
    /** Epoch ms when declared defaults will be assumed automatically, if eligible. */
    defaultAt: Type.Optional(Type.Number()),
    /** Validated declared defaults that will be assumed at `defaultAt`, keyed by question id. */
    declaredDefaults: Type.Optional(Type.Record(Type.String(), Type.Union([Type.String(), Type.Array(Type.String())]))),
    /** Findings carried when an appointed reviewer passed the request up to a person. */
    passUp: Type.Optional(RequestPassUp),
    /** Opening, routing and findings for this original request, in order. */
    history: Type.Optional(RequestHistory),
    /** Active appointed-agent review metadata when `waitState === 'pending_agent'` (`RQ-8`). */
    appointed: Type.Optional(
      Type.Object(
        {
          sessionKey: Type.String({ minLength: 1 }),
          agent: Type.Optional(Type.String()),
          appointmentId: Type.String({ minLength: 1 }),
          appointedBy: Type.String({ minLength: 1 }),
          deadlineAt: Type.Number(),
        },
        { additionalProperties: true },
      ),
    ),
    /** Active IO rule step handling this request (`io.rules`). */
    activeRule: Type.Optional(
      Type.Object(
        {
          ruleId: Type.String({ minLength: 1 }),
          stepIndex: Type.Integer({ minimum: 0 }),
          label: Type.Optional(Type.String()),
        },
        { additionalProperties: true },
      ),
    ),
  },
  { additionalProperties: true },
);
export type OpenRequest = Static<typeof OpenRequest>;

/** A recently expired request whose turn was parked (`requests.list` with `includeParked: true`). */
export const ParkedRequest = Type.Object(
  {
    sessionKey: Type.String({ minLength: 1 }),
    turnId: Type.Optional(Type.String()),
    requestId: Type.String({ minLength: 1 }),
    kind: RequestKind,
    title: Type.String(),
    openedAt: Type.Number(),
    expiredAt: Type.Number(),
    resumeHint: Type.String(),
    agent: Type.Optional(Type.String()),
    machine: Type.Optional(Type.String()),
  },
  { additionalProperties: true },
);
export type ParkedRequest = Static<typeof ParkedRequest>;

/** Answer to `requests.list` (feature `requests.list`). */
export const RequestsListAnswer = Type.Object(
  {
    requests: Type.Array(OpenRequest),
    parked: Type.Optional(Type.Array(ParkedRequest)),
  },
  { additionalProperties: true },
);
export type RequestsListAnswer = Static<typeof RequestsListAnswer>;

/**
 * Live request lifecycle notification for modules (`KernelContext.requests.onChange`).
 * Remains a 2-variant union (`opened` | `resolved`) for backwards compatibility; wait-state
 * updates emit `{ type: 'opened', updated: true, ... }` preserving the original `opened` `seq`.
 */
export type RequestChangeEvent =
  | { type: 'opened'; updated?: boolean; sessionKey: string; seq: number; ts: number; turnId?: string; request: OpenRequest }
  | { type: 'resolved'; sessionKey: string; seq: number; ts: number; turnId?: string; requestId: string; decision: Decision | null; by: ResolvedBy; reason?: string; resumeHint?: string; history?: RequestHistory };

/** Regex pattern for valid appointment identifiers (`RQ-8`). */
export const APPOINTMENT_ID_PATTERN = '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$';

/** Maximum risk an appointed agent may ever handle (`high` is strictly human-only, `RQ-6`). */
export const AppointmentMaxRisk = Type.Union([Type.Literal('low'), Type.Literal('medium')]);
export type AppointmentMaxRisk = Static<typeof AppointmentMaxRisk>;

/** Request kinds eligible for appointed-agent delegation (`permissions` is always `high`-risk and forbidden). */
export const AppointmentRequestKind = Type.Union([
  Type.Literal('tool_approval'),
  Type.Literal('file_change'),
  Type.Literal('question'),
  Type.Literal('elicitation'),
]);
export type AppointmentRequestKind = Static<typeof AppointmentRequestKind>;

/** Scope of requests an appointment covers (`RQ-8`). At least one of `sessions` or `agents` must be non-empty. */
export const AppointmentScope = Type.Object(
  {
    sessions: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 1 })),
    agents: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 1 })),
    kinds: Type.Array(AppointmentRequestKind, { minItems: 1 }),
    maxRisk: AppointmentMaxRisk,
  },
  { additionalProperties: true },
);
export type AppointmentScope = Static<typeof AppointmentScope>;

/** A configured or runtime owner appointment delegating bounded requests to an agent session (`RQ-8`). */
export const Appointment = Type.Object(
  {
    id: Type.String({ minLength: 1, maxLength: 64, pattern: APPOINTMENT_ID_PATTERN }),
    source: Type.Union([Type.Literal('config'), Type.Literal('runtime')]),
    appointedBy: Type.String({ minLength: 1 }),
    delegate: Type.Object({ sessionKey: Type.String({ minLength: 1 }) }),
    scope: AppointmentScope,
    timeoutMs: Type.Integer({ minimum: 5_000, maximum: 900_000 }),
    enabled: Type.Boolean(),
    createdAt: Type.Number(),
    expiresAt: Type.Optional(Type.Number()),
    revokedAt: Type.Optional(Type.Number()),
    revokedBy: Type.Optional(Type.String({ minLength: 1 })),
  },
  { additionalProperties: true },
);
export type Appointment = Static<typeof Appointment>;

/** Draft payload for creating a runtime appointment (`appointments.add`, owner/host only). */
export const AppointmentDraft = Type.Object(
  {
    id: Type.Optional(Type.String({ minLength: 1, maxLength: 64, pattern: APPOINTMENT_ID_PATTERN })),
    delegate: Type.Object({ sessionKey: Type.String({ minLength: 1 }) }),
    scope: Type.Object({
      sessions: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 1 })),
      agents: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 1 })),
      kinds: Type.Array(AppointmentRequestKind, { minItems: 1 }),
      maxRisk: Type.Optional(AppointmentMaxRisk),
    }),
    timeoutMs: Type.Optional(Type.Integer({ minimum: 5_000, maximum: 900_000 })),
    ttlMs: Type.Optional(Type.Integer({ minimum: 1_000 })),
    expiresAt: Type.Optional(Type.Number()),
    enabled: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);
export type AppointmentDraft = Static<typeof AppointmentDraft>;

/** Answer to `appointments.list` (feature `requests.appointed`). */
export const AppointmentsListAnswer = Type.Object(
  {
    appointments: Type.Array(Appointment),
  },
  { additionalProperties: true },
);
export type AppointmentsListAnswer = Static<typeof AppointmentsListAnswer>;

/** Honest per-kind outcome when an owner overturns an appointed-agent decision (`RQ-8`). */
export const OverturnStatus = Type.Union([
  Type.Literal('overturned'),
  Type.Literal('overturned_interrupted'),
  Type.Literal('post_hoc_correction_only'),
]);
export type OverturnStatus = Static<typeof OverturnStatus>;

/** Durable audit row for a request answered by an appointed agent (`requests.appointed.list`). */
export const AppointedDecision = Type.Object(
  {
    id: Type.String({ minLength: 1 }),
    sessionKey: Type.String({ minLength: 1 }),
    turnKey: Type.String({ minLength: 1 }),
    turnId: Type.Optional(Type.String()),
    requestId: Type.String({ minLength: 1 }),
    requestKind: RequestKind,
    requestTitle: Type.String(),
    riskLevel: RequestRiskLevel,
    appointmentId: Type.String({ minLength: 1 }),
    /** IO rule id that authorized the delegate agent (mirrors `appointmentId` for rule-backed answers). */
    ruleId: Type.Optional(Type.String({ minLength: 1 })),
    appointedBy: Type.String({ minLength: 1 }),
    delegateSessionKey: Type.String({ minLength: 1 }),
    delegateAgent: Type.Optional(Type.String()),
    decision: Decision,
    note: Type.Optional(Type.String({ maxLength: 1000 })),
    decidedAt: Type.Number(),
    overturnStatus: Type.Optional(OverturnStatus),
    overturnedAt: Type.Optional(Type.Number()),
    overturnedBy: Type.Optional(Type.String()),
    overturnNote: Type.Optional(Type.String({ maxLength: 2000 })),
    overturnInputId: Type.Optional(Type.String()),
  },
  { additionalProperties: true },
);
export type AppointedDecision = Static<typeof AppointedDecision>;

/** Query fields for `requests.appointed.list`. */
export const AppointedDecisionsListQueryFields = {
  sessionKey: Type.Optional(Type.String()),
  appointmentId: Type.Optional(Type.String({ minLength: 1 })),
  delegateSessionKey: Type.Optional(Type.String()),
  since: Type.Optional(Type.Number()),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 500 })),
};
export const AppointedDecisionsListQuery = Type.Object(AppointedDecisionsListQueryFields, { additionalProperties: false });
export type AppointedDecisionsListQuery = Static<typeof AppointedDecisionsListQuery>;

/** Answer to `requests.appointed.list`. */
export const AppointedDecisionsListAnswer = Type.Object(
  {
    decisions: Type.Array(AppointedDecision),
  },
  { additionalProperties: true },
);
export type AppointedDecisionsListAnswer = Static<typeof AppointedDecisionsListAnswer>;

/** Arguments for `requests.overturn` (owner/host only). */
export const RequestOverturnArgsFields = {
  sessionKey: Type.String({ minLength: 1 }),
  requestId: Type.String({ minLength: 1 }),
  turnKey: Type.Optional(Type.String({ minLength: 1 })),
  decision: Type.Optional(Decision),
  note: Type.Optional(Type.String({ maxLength: 2000 })),
  interrupt: Type.Optional(Type.Boolean()),
  revokeAppointment: Type.Optional(Type.Boolean()),
  revokeRule: Type.Optional(Type.Boolean()),
};
export const RequestOverturnArgs = Type.Object(RequestOverturnArgsFields, { additionalProperties: false });
export type RequestOverturnArgs = Static<typeof RequestOverturnArgs>;

/** Result of `requests.overturn`. */
export const RequestOverturnResult = Type.Object(
  {
    sessionKey: Type.String({ minLength: 1 }),
    requestId: Type.String({ minLength: 1 }),
    turnKey: Type.String({ minLength: 1 }),
    overturnStatus: OverturnStatus,
    interrupted: Type.Optional(Type.Boolean()),
    inputId: Type.Optional(Type.String()),
    appointmentRevoked: Type.Optional(Type.Boolean()),
    warning: Type.Optional(Type.String()),
    diffSessionKey: Type.Optional(Type.String()),
    diffTurnId: Type.Optional(Type.String()),
    decision: AppointedDecision,
  },
  { additionalProperties: true },
);
export type RequestOverturnResult = Static<typeof RequestOverturnResult>;

