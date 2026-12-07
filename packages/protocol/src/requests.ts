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

const HumanResolver = Type.Object({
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
    ]),
    /** The principal the answer counts as. */
    id: Type.Optional(Type.String()),
    /** Relayed by this host connection on `id`'s behalf (`resolve { onBehalfOf }`), e.g. `host:<name>`. */
    via: Type.Optional(Type.String()),
    /** Surface/adapter where the request was answered (e.g. `terminal`, `local`, `console`, `host`, channel/module adapter name). */
    where: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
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

/** Kind of a harness request (`request.opened.kind`). */
export const RequestKind = Type.Union([
  Type.Literal('tool_approval'),
  Type.Literal('file_change'),
  Type.Literal('permissions'),
  Type.Literal('question'),
  Type.Literal('elicitation'),
]);
export type RequestKind = Static<typeof RequestKind>;

/** Fail-closed risk level of a request (`RQ-6`). */
export const RequestRiskLevel = Type.Union([
  Type.Literal('low'),
  Type.Literal('medium'),
  Type.Literal('high'),
]);
export type RequestRiskLevel = Static<typeof RequestRiskLevel>;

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
    resolverKind: Type.Optional(Type.Union([Type.Literal('human'), Type.Literal('host'), Type.Literal('auto'), Type.Literal('model')])),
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
  | { type: 'resolved'; sessionKey: string; seq: number; ts: number; turnId?: string; requestId: string; decision: Decision | null; by: ResolvedBy; reason?: string };
