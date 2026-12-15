import { Type, type Static } from '@sinclair/typebox';
import { SessionTaskCounts } from './task-runs.js';
import { ObservePane } from './events.js';
import { WakeStandingKind } from './inbound.js';
import { ANSWER_DUE_MAX, SUMMARY_CURSOR, LISTEN_LIMITS, LISTEN_SUMMARY_MAX, TELL_TOPIC_MAX, TELL_TOPIC_PATTERN } from './reach-local.js';
import { LetterKind, Waiter } from './wait.js';

export * from './reach-local.js';

/*
 * Agent wake, listen, timers, tell & ask (docs/design/agent-reach §13–§14; INVARIANTS RF-16, RF-17,
 * WN-9, OV-4). Any session can choose to be woken by events (`listen.*`) via a delivery channel
 * (`queue`, `wait`, `exit`, `input`, or echo-consented `line`), receive notices (`session.tell`,
 * `expect: "none"`) or requests (`session.ask`, `expect: "reply"`, requiring a waiter), and arm
 * durable follow-up timers (`listen.timer.*`).
 */

/** Event kinds a listener can subscribe to. */
export const ListenKind = Type.Union([
  Type.Literal('tell'),
  Type.Literal('session'),
  Type.Literal('timer'),
  Type.Literal('ask'),
  Type.Literal('answer'),
  Type.Literal('mail'),
  Type.Literal('ref.read'),
  Type.Literal('request'),
]);
export type ListenKind = Static<typeof ListenKind>;

/** How pending items are delivered to a listening session. */
export const ListenChannelVia = Type.Union([
  Type.Literal('queue'),
  Type.Literal('wait'),
  Type.Literal('exit'),
  Type.Literal('input'),
  Type.Literal('line'),
]);
export type ListenChannelVia = Static<typeof ListenChannelVia>;

export const ListenChannel = Type.Object({ via: ListenChannelVia });
export type ListenChannel = Static<typeof ListenChannel>;

export const ListenState = Type.Union([
  Type.Literal('active'),
  Type.Literal('stale'),
  Type.Literal('dead'),
  Type.Literal('expired'),
  Type.Literal('stopped'),
]);
export type ListenState = Static<typeof ListenState>;

/** Expect semantics: a notice (`none`) needs no waiter; a request (`reply`) requires a waiter. */
export const ListenExpect = Type.Union([Type.Literal('none'), Type.Literal('reply')]);
export type ListenExpect = Static<typeof ListenExpect>;

/** Delivery report returned by `session.tell` and `session.ask`. */
export const DeliveryStatus = Type.Union([
  Type.Literal('delivered'),
  Type.Literal('queued'),
  Type.Literal('unknown_recipient'),
]);
export type DeliveryStatus = Static<typeof DeliveryStatus>;


export const CONSENT_CODE_PATTERN = /^aio-consent-[a-z0-9]{8,32}$/;

/** One rate window as it stands for the caller: at most `max` in `windowMs`; `used` so far; `resetsAt` (ms) when the window ends, absent when none is used. */
export const ReachRateUsage = Type.Object({
  max: Type.Integer({ minimum: 0 }),
  windowMs: Type.Integer({ minimum: 1 }),
  used: Type.Integer({ minimum: 0 }),
  resetsAt: Type.Optional(Type.Number()),
});
export type ReachRateUsage = Static<typeof ReachRateUsage>;

/**
 * The limits that bind a session caller, with where it stands (`caller.whoami` → `limits`; RF-16).
 * `aio tell` and `aio ask` share the rates, the per-pair cap, the hop cap and the line and body caps;
 * a refusal by a rate carries `detail.retryAt` and says when to retry. `selfWakes` counts timer and
 * schedule wakes since a person or an outside event last reached the session; at `max` its own timers
 * pause until one does. `listeners`: the session's active listeners and when each expires (ms).
 */
export const CallerLimits = Type.Object({
  perMinute: ReachRateUsage,
  perHour: ReachRateUsage,
  perPair: Type.Object({
    max: Type.Integer({ minimum: 0 }),
    windowMs: Type.Integer({ minimum: 1 }),
    pairs: Type.Array(Type.Object({ target: Type.String(), used: Type.Integer({ minimum: 0 }), resetsAt: Type.Number() })),
  }),
  maxHops: Type.Integer({ minimum: 0 }),
  lineMaxChars: Type.Integer({ minimum: 1 }),
  bodyMaxChars: Type.Integer({ minimum: 0 }),
  selfWakes: Type.Object({ count: Type.Integer({ minimum: 0 }), max: Type.Integer({ minimum: 0 }) }),
  listeners: Type.Array(
    Type.Object({ id: Type.String(), via: ListenChannelVia, kinds: Type.Array(ListenKind), expiresAt: Type.Number() }),
  ),
});
export type CallerLimits = Static<typeof CallerLimits>;

/** One registered listener for a session or pane target. */
export const Listener = Type.Object({
  id: Type.String({ minLength: 1 }),
  target: Type.String({ minLength: 1, maxLength: 512 }),
  channel: ListenChannel,
  kinds: Type.Array(ListenKind, { minItems: 1 }),
  children: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 512 }))),
  waitIds: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
  state: ListenState,
  createdAt: Type.Number(),
  expiresAt: Type.Number(),
  lastPolledAt: Type.Optional(Type.Number()),
  stoppedAt: Type.Optional(Type.Number()),
  madeBy: Type.String(),
  note: Type.Optional(Type.String({ maxLength: 200 })),
  clientId: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
});
export type Listener = Static<typeof Listener>;

const TellTopic = Type.String({ minLength: 1, maxLength: TELL_TOPIC_MAX, pattern: TELL_TOPIC_PATTERN.source });
const TellMetadata = {
  /** Sender's stable task or flow id. */
  topic: Type.Optional(TellTopic),
  /** Only an explicit true requests a wake for a one-way agent notice. */
  urgent: Type.Optional(Type.Boolean()),
};

/** One queued or delivered item for a target session. */
export const ListenItem = Type.Object({
  id: Type.String({ minLength: 1 }),
  seq: Type.Number(),
  target: Type.String({ minLength: 1, maxLength: 512 }),
  kind: ListenKind,
  expect: ListenExpect,
  from: Type.String({ minLength: 1, maxLength: 512 }),
  summary: Type.String({ maxLength: LISTEN_LIMITS.lineMaxChars }),
  ...TellMetadata,
  replyMode: Type.Optional(Type.Literal('quiet')),
  body: Type.Optional(Type.String({ maxLength: LISTEN_LIMITS.ruleBodyMaxChars })),
  /** Long reach bodies stay in the ledger. Use items.list with this exact originalId. */
  bodyRef: Type.Optional(Type.String({ minLength: 4, maxLength: 128 })),
  child: Type.Optional(Type.String({ maxLength: 512 })),
  event: Type.Optional(Type.String({ maxLength: 64 })),
  requestId: Type.Optional(Type.String({ maxLength: 300 })),
  /** A pulled question's exact session.tell target for an explicit answer. */
  replyTo: Type.Optional(Type.String()),
  timerId: Type.Optional(Type.String({ maxLength: 128 })),
  clientId: Type.Optional(Type.String({ maxLength: 256 })),
  hop: Type.Integer({ minimum: 0 }),
  createdAt: Type.Number(),
  deliveredAt: Type.Optional(Type.Number()),
  state: Type.Union([Type.Literal('pending'), Type.Literal('delivered'), Type.Literal('dropped')]),
});
export type ListenItem = Static<typeof ListenItem>;

/** Lifecycle state of a durable follow-up timer. */
export const ListenTimerState = Type.Union([
  Type.Literal('armed'),
  Type.Literal('paused'),
  Type.Literal('fired'),
  Type.Literal('cancelled'),
]);
export type ListenTimerState = Static<typeof ListenTimerState>;

/** Why a timer or schedule was paused (`owner` manually paused it, or `self_wake_limit` circuit-breaker tripped). */
export const TimerPauseReason = Type.Union([
  Type.Literal('owner'),
  Type.Literal('self_wake_limit'),
]);
export type TimerPauseReason = Static<typeof TimerPauseReason>;

/** One durable follow-up timer for a target session. */
export const ListenTimer = Type.Object({
  id: Type.String({ minLength: 1 }),
  target: Type.String({ minLength: 1, maxLength: 512 }),
  fireAt: Type.Number(),
  note: Type.String({ minLength: 1, maxLength: LISTEN_LIMITS.timerNoteMaxChars }),
  state: ListenTimerState,
  createdAt: Type.Number(),
  firedAt: Type.Optional(Type.Number()),
  cancelledAt: Type.Optional(Type.Number()),
  pausedAt: Type.Optional(Type.Number()),
  pauseReason: Type.Optional(TimerPauseReason),
  deliveredAt: Type.Optional(Type.Number()),
  deliveryError: Type.Optional(Type.String()),
  wakeStanding: Type.Optional(WakeStandingKind),
  wakeProfile: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
  madeBy: Type.String(),
  clientId: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
});
export type ListenTimer = Static<typeof ListenTimer>;

/** Echo-proved pane typing consent record for an observed/adopted pane target (OV-4, RF-17). */
export const ListenConsent = Type.Object({
  target: Type.String({ minLength: 1, maxLength: 512 }),
  pane: Type.Optional(ObservePane),
  state: Type.Union([Type.Literal('none'), Type.Literal('pending'), Type.Literal('granted'), Type.Literal('revoked')]),
  code: Type.Optional(Type.String()),
  expiresAt: Type.Optional(Type.Number()),
  grantedAt: Type.Optional(Type.Number()),
  revokedAt: Type.Optional(Type.Number()),
  evidence: Type.Optional(Type.Literal('echo')),
});
export type ListenConsent = Static<typeof ListenConsent>;

// ---- Request & response shapes --------------------------------------------

/** `session.tell`: send a fire-and-forget notice (`expect: "none"`). Never requires a waiter. */
export const SessionTellFields = {
  ...TellMetadata,
  target: Type.String({ minLength: 1, maxLength: 512 }),
  line: Type.String({ minLength: 1, maxLength: LISTEN_LIMITS.lineMaxChars }),
  body: Type.Optional(Type.String()),
  from: Type.Optional(Type.String({ minLength: 1, maxLength: 512 })),
  clientId: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
  hop: Type.Optional(Type.Integer({ minimum: 0, maximum: 64 })),
  /** quiet is only legal for an explicit reply. Older peers reject this literal. */
  expect: Type.Optional(Type.Union([Type.Literal('none'), Type.Literal('quiet')])),
  /** A letter to the owner (`target: "owner"`) only: its kind (`problem`). Refused on a tell to a session. */
  kind: Type.Optional(LetterKind),
};
export const SessionTellRequest = Type.Object(SessionTellFields);
export type SessionTellRequest = Static<typeof SessionTellRequest>;

export const SessionTellResult = Type.Object({
  delivery: DeliveryStatus,
  itemId: Type.Optional(Type.String()),
  listenerId: Type.Optional(Type.String()),
  channel: Type.Optional(ListenChannelVia),
  queued: Type.Optional(Type.Integer({ minimum: 0 })),
  reason: Type.Optional(Type.String()),
  /** A `role:<label>` target (feature `session.role.address`): the role, cleaned. */
  role: Type.Optional(Type.String()),
  /** A `role:<label>` target: the session holding the role it went to; absent when none held it (then held, `queued`). */
  to: Type.Optional(Type.String()),
});
export type SessionTellResult = Static<typeof SessionTellResult>;

/**
 * `session.retire` (feature `session.retire`, docs/design/retire; INVARIANTS PL-13): a session whose
 * work is done, wrapped up or handed off retires: its handoff is settled first, then it is put away
 * (`session.archive`) and the herdr tab agents-io opened for it is closed. Nothing is deleted.
 * `line`: one line, what was done and what is left. `to`: who takes it (a session key, or `owner`);
 * absent: the session's direct upstream. `handoff`: a pointer to where the handoff is written
 * (a workstream handoff file, `repo:path@commit`); required when the session has no upstream.
 * `timeoutMs`: how long a session taking the handoff has to take it (default 2 min).
 * `sessionKey`: which session (the owner or a host); a session retires only itself.
 */
/**
 * What a retiring session's handoff file says (feature `session.retire.park`, INVARIANTS PL-14), read by the `aio`
 * CLI where the session runs (the daemon may run where the file is not): `open` (front matter `status` other than
 * `closed`/`done`, or a non-empty `Left` or `Waiting on the owner` section), `closed`, or `unread` (`why`). `left` and
 * `waiting`: the first items of those sections, one line each.
 */
export const RetireHandoffState = Type.Object(
  {
    state: Type.Union([Type.Literal('open'), Type.Literal('closed'), Type.Literal('unread')]),
    status: Type.Optional(Type.String({ maxLength: 80 })),
    left: Type.Optional(Type.Array(Type.String({ maxLength: 200 }), { maxItems: 5 })),
    waiting: Type.Optional(Type.Array(Type.String({ maxLength: 200 }), { maxItems: 5 })),
    why: Type.Optional(Type.String({ maxLength: 200 })),
  },
  { additionalProperties: true },
);
export type RetireHandoffState = Static<typeof RetireHandoffState>;

/** What a parked session waits for (feature `session.retire.park`): the owner (a reply, a decision) or an event (a timer, a tell, a session it waits on). */
export const ParkWaitsOn = Type.Union([Type.Literal('owner'), Type.Literal('event')]);
export type ParkWaitsOn = Static<typeof ParkWaitsOn>;

/**
 * `session.retire` (PL-13, PL-14). `done`: nothing is left (archive and reclaim). `park`: what the work still waits
 * for, one line: the session is parked instead (its agent ended, it stays in the owner's view, and the owner's reply
 * or the awaited event resumes its conversation); `waitsOn` says on whom (default `owner`). `handoffState`: what the
 * handoff file says (the CLI reads it); an open one parks a session handing off to the owner even with `done`.
 */
export const SessionRetireFields = {
  sessionKey: Type.Optional(Type.String({ minLength: 1, maxLength: 512 })),
  line: Type.String({ minLength: 1, maxLength: LISTEN_LIMITS.letterLineMaxChars }),
  to: Type.Optional(Type.String({ minLength: 1, maxLength: 512 })),
  handoff: Type.Optional(Type.String({ minLength: 1, maxLength: 512 })),
  timeoutMs: Type.Optional(Type.Integer({ minimum: 5_000, maximum: 900_000 })),
  done: Type.Optional(Type.Boolean()),
  park: Type.Optional(Type.String({ minLength: 1, maxLength: LISTEN_LIMITS.letterLineMaxChars })),
  waitsOn: Type.Optional(ParkWaitsOn),
  handoffState: Type.Optional(RetireHandoffState),
};
/**
 * `session.role.handover` (feature `session.role.handover`, INVARIANTS SI-12): hand the owner's role `role` to the
 * session `to`. `from`: which holder hands it over (needed only when several sessions hold the role; a session
 * handing over its own role is `from`). `handoff`: a pointer to where the handoff is written (`repo:path@commit`),
 * told to `to` and kept with the old holder's retire. `line`: one line for `to` (default: that it now holds the role).
 */
export const SessionRoleHandoverFields = {
  role: Type.String({ minLength: 1, maxLength: 200 }),
  to: Type.String({ minLength: 1, maxLength: 512 }),
  from: Type.Optional(Type.String({ minLength: 1, maxLength: 512 })),
  handoff: Type.Optional(Type.String({ minLength: 1, maxLength: 512 })),
  line: Type.Optional(Type.String({ minLength: 1, maxLength: LISTEN_LIMITS.letterLineMaxChars })),
};
export const SessionRoleHandoverRequest = Type.Object(SessionRoleHandoverFields);
export type SessionRoleHandoverRequest = Static<typeof SessionRoleHandoverRequest>;

export const SessionRetireRequest = Type.Object(SessionRetireFields);
export type SessionRetireRequest = Static<typeof SessionRetireRequest>;

/** `session.ask`: send a request (`expect: "reply"`) expecting a reply. Requires a waiter (`no_waiter` otherwise). */
export const SessionAskFields = {
  topic: Type.Optional(TellTopic),
  target: Type.String({ minLength: 1, maxLength: 512 }),
  line: Type.String({ minLength: 1, maxLength: LISTEN_LIMITS.lineMaxChars }),
  body: Type.Optional(Type.String()),
  from: Type.Optional(Type.String({ minLength: 1, maxLength: 512 })),
  clientId: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
  hop: Type.Optional(Type.Integer({ minimum: 0, maximum: 64 })),
  waiter: Type.Optional(Waiter),
  timeoutMs: Type.Optional(Type.Integer({ minimum: 1000, maximum: 3_600_000 })),
  expect: Type.Optional(Type.Literal('reply')),
};
export const SessionAskRequest = Type.Object(SessionAskFields);
export type SessionAskRequest = Static<typeof SessionAskRequest>;

export const SessionAskResult = Type.Object({
  delivery: DeliveryStatus,
  requestId: Type.String(),
  itemId: Type.Optional(Type.String()),
  listenerId: Type.Optional(Type.String()),
  waitId: Type.Optional(Type.String()),
  channel: Type.Optional(ListenChannelVia),
  queued: Type.Optional(Type.Integer({ minimum: 0 })),
  reason: Type.Optional(Type.String()),
  /** A `role:<label>` target (feature `session.role.address`): the role, cleaned. */
  role: Type.Optional(Type.String()),
  /** A `role:<label>` target: the session holding the role it went to; absent when none held it (then held, `queued`). */
  to: Type.Optional(Type.String()),
});
export type SessionAskResult = Static<typeof SessionAskResult>;

/** `listen.add`: attach or replace a listener on a target session for a delivery channel. */
export const ListenAddFields = {
  target: Type.String({ minLength: 1, maxLength: 512 }),
  channel: Type.Optional(ListenChannel),
  kinds: Type.Optional(Type.Array(ListenKind, { minItems: 1 })),
  children: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 512 }), { maxItems: 64 })),
  ttlMinutes: Type.Optional(Type.Integer({ minimum: 1, maximum: LISTEN_LIMITS.maxMinutes })),
  note: Type.Optional(Type.String({ maxLength: 200 })),
  clientId: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
};
export const ListenAddRequest = Type.Object(ListenAddFields);
export type ListenAddRequest = Static<typeof ListenAddRequest>;

/** `listen.list`: inspect listeners (and pending counts). */
export const ListenListFields = {
  target: Type.Optional(Type.String({ maxLength: 512 })),
  includeEnded: Type.Optional(Type.Boolean()),
};
export const ListenListRequest = Type.Object(ListenListFields);
export type ListenListRequest = Static<typeof ListenListRequest>;

export const ListenListResult = Type.Object({
  listeners: Type.Array(Listener),
  pendingByTarget: Type.Record(Type.String(), Type.Integer({ minimum: 0 })),
});
export type ListenListResult = Static<typeof ListenListResult>;

/**
 * `listen.hold` (feature `reach.wake`, RF-24) keeps interactive items for a pull, including urgent tells.
 * A hold never changes the default for quiet history. Omit `hold` to read the setting.
 */
export const ListenHoldFields = {
  target: Type.String({ minLength: 1, maxLength: 512 }),
  hold: Type.Optional(Type.Boolean()),
};
export const ListenHoldRequest = Type.Object(ListenHoldFields);
export type ListenHoldRequest = Static<typeof ListenHoldRequest>;

export const ListenHoldResult = Type.Object({
  target: Type.String(),
  /** True: hold interactive items for a pull. Ordinary agent tells always default to quiet. */
  hold: Type.Boolean(),
  since: Type.Optional(Type.Integer()),
  madeBy: Type.Optional(Type.String()),
  /** Items pending for it now. */
  pending: Type.Integer({ minimum: 0 }),
});
export type ListenHoldResult = Static<typeof ListenHoldResult>;

/** `listen.stop`: stop a listener and its backing session waits. */
export const ListenStopFields = {
  listenerId: Type.String({ minLength: 1 }),
};
export const ListenStopRequest = Type.Object(ListenStopFields);
export type ListenStopRequest = Static<typeof ListenStopRequest>;

/** A non-consuming page of unread tells and pending quiet replies, plus received questions awaiting answers. No pull grace or listener required. */
export const ListenSummaryFields = {
  target: Type.String({ minLength: 1, maxLength: 512 }),
  latest: Type.Optional(Type.Literal(true)),
  cursor: Type.Optional(Type.String({ pattern: SUMMARY_CURSOR.source })),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: LISTEN_SUMMARY_MAX })),
  topic: Type.Optional(TellTopic),
};
export const ListenSummaryRequest = Type.Object(ListenSummaryFields);
export type ListenSummaryRequest = Static<typeof ListenSummaryRequest>;

export const ListenSummaryResult = Type.Object({
  /** Already received. Independent of unread counts and quiet pagination. */
  answerDue: Type.Optional(Type.Object({
    items: Type.Array(Type.Object({
      requestId: Type.String({ maxLength: 300 }),
      id: Type.String(),
      replyTo: Type.String(),
      summary: Type.String({ maxLength: 120 }),
      topic: Type.Optional(TellTopic),
      createdAt: Type.Number(),
    }), { minItems: 1, maxItems: ANSWER_DUE_MAX }),
    nextCursor: Type.Optional(Type.String()),
  })),
  subjects: Type.Optional(Type.Array(Type.Object({
    requestId: Type.Optional(Type.String({ maxLength: 300 })),
    id: Type.String(),
    from: Type.String(),
    summary: Type.String({ maxLength: LISTEN_LIMITS.lineMaxChars }),
    createdAt: Type.Number(),
    topic: Type.Optional(TellTopic),
    urgent: Type.Optional(Type.Boolean()),
  }), { maxItems: LISTEN_SUMMARY_MAX })),
  target: Type.String(),
  count: Type.Integer({ minimum: 0 }),
  groups: Type.Array(Type.Object({
    /** Quiet replies group by request. Tells group by topic or sender. */
    requestId: Type.Optional(Type.String({ maxLength: 300 })),
    topic: Type.Optional(TellTopic),
    from: Type.Optional(Type.String()),
    count: Type.Integer({ minimum: 1 }),
    ids: Type.Array(Type.String(), { maxItems: LISTEN_SUMMARY_MAX }),
    sample: Type.Object({
      id: Type.String(),
      from: Type.String(),
      summary: Type.String({ maxLength: LISTEN_LIMITS.lineMaxChars }),
      createdAt: Type.Number(),
      urgent: Type.Optional(Type.Boolean()),
    }),
  }), { maxItems: LISTEN_SUMMARY_MAX }),
  hasMore: Type.Boolean(),
  /** Forward sequence or b-prefixed exclusive upper bound. Forward only, also usable to check for new arrivals after the last page. */
  nextCursor: Type.Optional(Type.String()),
});
export type ListenSummaryResult = Static<typeof ListenSummaryResult>;

/**
 * `listen.next`: pull (or long-poll) the next batch for a target session: the items typed into its
 * pane that it has not read yet (a pane line carries no body), then pending items, or one item by id.
 * A tells-only pull merges unread pane and pending notices in original sequence order.
 */
export const ListenNextFields = {
  target: Type.String({ minLength: 1, maxLength: 512 }),
  /** Limit a tell or session batch to items bearing this exact task or flow id. */
  topic: Type.Optional(TellTopic),
  waitMs: Type.Optional(Type.Integer({ minimum: 0, maximum: LISTEN_LIMITS.maxWaitMs })),
  once: Type.Optional(Type.Boolean()),
  maxBatch: Type.Optional(Type.Integer({ minimum: 1, maximum: LISTEN_LIMITS.maxBatch })),
  kinds: Type.Optional(Type.Array(ListenKind, { minItems: 1 })),
  child: Type.Optional(Type.String({ minLength: 1, maxLength: 512 })),
  /** Restrict a session-event pull for a child to one wait and leave its other answers pending. */
  waitId: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
  /**
   * One item sent to `target`, by listen id or the corresponding `li:` id from items.list:
   * returned with its body and marked read, claimed if still pending; `not_found` otherwise.
   */
  item: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
};
export const ListenNextRequest = Type.Object(ListenNextFields);
export type ListenNextRequest = Static<typeof ListenNextRequest>;

export const ListenNextResult = Type.Object({
  target: Type.String(),
  items: Type.Array(ListenItem),
  remaining: Type.Integer({ minimum: 0 }),
  timedOut: Type.Optional(Type.Boolean()),
});
export type ListenNextResult = Static<typeof ListenNextResult>;

/** `listen.consent`: request, verify (by screen echo), revoke, or inspect pane-typing consent. */
export const ListenConsentFields = {
  target: Type.String({ minLength: 1, maxLength: 512 }),
  op: Type.Union([Type.Literal('request'), Type.Literal('verify'), Type.Literal('revoke'), Type.Literal('status')]),
  code: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
};
export const ListenConsentRequest = Type.Object(ListenConsentFields);
export type ListenConsentRequest = Static<typeof ListenConsentRequest>;

/** `listen.timer.add`: arm a durable follow-up timer for a target session. */
export const ListenTimerAddFields = {
  target: Type.Optional(Type.String({ minLength: 1, maxLength: 512 })),
  delayMs: Type.Optional(Type.Integer({ minimum: 0, maximum: LISTEN_LIMITS.maxTimerDelayMs })),
  fireAt: Type.Optional(Type.Number()),
  note: Type.String({ minLength: 1, maxLength: LISTEN_LIMITS.timerNoteMaxChars }),
  clientId: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
};
export const ListenTimerAddRequest = Type.Object(ListenTimerAddFields);
export type ListenTimerAddRequest = Static<typeof ListenTimerAddRequest>;

/** `listen.timer.list`: list follow-up timers. */
export const ListenTimerListFields = {
  target: Type.Optional(Type.String({ maxLength: 512 })),
  includeEnded: Type.Optional(Type.Boolean()),
};
export const ListenTimerListRequest = Type.Object(ListenTimerListFields);
export type ListenTimerListRequest = Static<typeof ListenTimerListRequest>;

/** `listen.timer.cancel`: cancel an armed or paused follow-up timer. */
export const ListenTimerCancelFields = {
  timerId: Type.String({ minLength: 1 }),
};
export const ListenTimerCancelRequest = Type.Object(ListenTimerCancelFields);
export type ListenTimerCancelRequest = Static<typeof ListenTimerCancelRequest>;

/** `listen.timer.pause`: pause an armed follow-up timer. */
export const ListenTimerPauseFields = {
  timerId: Type.String({ minLength: 1 }),
};
export const ListenTimerPauseRequest = Type.Object(ListenTimerPauseFields);
export type ListenTimerPauseRequest = Static<typeof ListenTimerPauseRequest>;

/** `listen.timer.resume`: resume a paused follow-up timer. */
export const ListenTimerResumeFields = {
  timerId: Type.String({ minLength: 1 }),
};
export const ListenTimerResumeRequest = Type.Object(ListenTimerResumeFields);
export type ListenTimerResumeRequest = Static<typeof ListenTimerResumeRequest>;

// ---- `agents.list` / `aio agents` (RF-21) ----------------------------------


export const AgentReachCapability = Type.Union([Type.Literal('tell'), Type.Literal('ask')]);
export type AgentReachCapability = Static<typeof AgentReachCapability>;

export const AgentReachEntry = Type.Object({
  session: Type.String(),
  machine: Type.String(),
  harness: Type.Optional(Type.String()),
  cwd: Type.Optional(Type.String()),
  state: Type.String(),
  listening: Type.Array(ListenKind),
  can: Type.Array(AgentReachCapability),
  /** Owner/host view only. Absence of a report says nothing about liveness. */
  activity: Type.Optional(Type.Object({
    running: Type.Optional(Type.Boolean()),
    tasks: Type.Optional(SessionTaskCounts),
    runningChildren: Type.Optional(Type.Integer({ minimum: 0 })),
    queued: Type.Integer({ minimum: 0 }),
    steerPath: Type.Optional(Type.Union([
      Type.Literal('native'), Type.Literal('tool_boundary'), Type.Literal('terminal'),
      Type.Literal('queue'), Type.Literal('read_only'), Type.Literal('away'),
    ])),
    interrupt: Type.Optional(Type.Boolean()),
    hosting: Type.Optional(Type.Union([Type.Literal('headless'), Type.Literal('terminal'), Type.Literal('pane')])),
    pane: Type.Optional(ObservePane),
  })),
  you: Type.Optional(Type.Literal(true)),
  /**
   * What the session says it is for: the title it set for itself (`aio rename me`, SI-2). Only that
   * one: a person's title, a topic's and a first line never appear here (OV-8, RF-21).
   */
  title: Type.Optional(Type.String()),
  /**
   * The role the owner gave the session (feature `session.role`, SI-11: `aio role set`), a free label
   * such as "coordinator"; several sessions may share one. Absent when it has none.
   */
  role: Type.Optional(Type.String()),
  /** Its role's card (feature `session.role.card`, SI-12): what the role leads and where its handoff is. */
  roleCard: Type.Optional(Type.Object({ scope: Type.Optional(Type.String()), handoff: Type.Optional(Type.String()) }, { additionalProperties: true })),
});
export type AgentReachEntry = Static<typeof AgentReachEntry>;

export const AgentsListAnswer = Type.Object({
  agents: Type.Array(AgentReachEntry),
  truncated: Type.Optional(Type.Boolean()),
});
export type AgentsListAnswer = Static<typeof AgentsListAnswer>;



/** Reach-socket-only handshake request `session.challenge` (not part of `ClientFrame`). */
export const SessionChallengeRequest = Type.Object({});
export type SessionChallengeRequest = Static<typeof SessionChallengeRequest>;

/** Reach-socket-only handshake response `session.challenge`. */
export const SessionChallengeResult = Type.Object({
  nonce: Type.String({ pattern: '^aioc_[0-9a-f]{32}$' }),
  ttlMs: Type.Integer({ minimum: 1 }),
});
export type SessionChallengeResult = Static<typeof SessionChallengeResult>;

/** Reach-socket-only handshake request `session.prove` (not part of `ClientFrame`). */
export const SessionProveRequest = Type.Object({
  nonce: Type.String({ pattern: '^aioc_[0-9a-f]{32}$' }),
  pid: Type.Integer({ minimum: 1 }),
});
export type SessionProveRequest = Static<typeof SessionProveRequest>;
