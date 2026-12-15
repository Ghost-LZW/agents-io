import { Type, type Static, type TObject, type TSchema } from '@sinclair/typebox';
import { InboundRouting } from './inbound-routing.js';
export * from './inbound-routing.js';
import { AttentionChanged } from './attention.js';
import { ContentBlock, Evidence, OriginEvidence, OutboundStatus, ReplyCheck, ReplyRoute, V } from './common.js';
import { Body } from './events.js';
import { Decision, Resolver } from './requests.js';
import { RunSpec } from './run.js';
import { ConversationKind, InboundEnvelope, InputCause, InputRecord, InputSource, OriginKind, SourceKind, WakeStanding } from './inbound.js';
import { RenderedMessage } from './channel.js';
import { ListenTimer, TimerPauseReason } from './reach.js';
import { ScheduleDraft } from './schedule.js';
import { HostSlotsStatus, SlotsChanged } from './slots.js';
import { WaitEvent, Waiter } from './wait.js';
import { Watch, WatchAgentEventSource, WatchSourceKind } from './watch.js';
import { BLOB_FRAME_MAX_BYTES, ResultFrame } from './wire.js';

/*
 * Host protocol (docs/HOSTS.md r2, docs/design/locus/DECISIONS.md). A host keeps
 * its own state and hands IO and harness wiring to the agents-io daemon. Routing
 * is a deterministic binding table; inputs routed to the host go through a
 * durable queue; identities come from a host-pushed map. A host connection may
 * also send every client frame (client.ts).
 */

// ---- Binding table --------------------------------------------------------

export const BindingAction = Type.Union([
  /** Start or continue a turn of `agent` in the resolved session. */
  Type.Literal('dispatch'),
  /** Record as context for `agent`'s session; no turn. */
  Type.Literal('context'),
  /** Record as context and batch into one turn per period (see `digest`). */
  Type.Literal('digest'),
  /** Put into the durable host inbound queue. */
  Type.Literal('host'),
  /** Ignore (still logged for `aio explain`). */
  Type.Literal('drop'),
]);
export type BindingAction = Static<typeof BindingAction>;

/** Causal hop count predicate for `BindingMatch.hop`. */
export const HopMatch = Type.Object({
  min: Type.Optional(Type.Integer({ minimum: 0 })),
  max: Type.Optional(Type.Integer({ minimum: 0 })),
  eq: Type.Optional(Type.Integer({ minimum: 0 })),
});
export type HopMatch = Static<typeof HopMatch>;

/** Fixed match fields; every field set must hold. No regex, OR or time windows. */
export const BindingMatch = Type.Object({
  channel: Type.Optional(Type.String()),
  account: Type.Optional(Type.String()),
  conversation: Type.Optional(Type.String()),
  conversationKind: Type.Optional(ConversationKind),
  /** Channel user ids of the sender. */
  senders: Type.Optional(Type.Array(Type.String())),
  /** Sender must carry at least one of these identity labels (from the identity map). */
  labels: Type.Optional(Type.Array(Type.String())),
  /** Sender's host principal id (from the identity map). */
  principal: Type.Optional(Type.String()),
  /** true: only senders with a principal; false: only senders without one (not mapped, or not enough evidence). */
  known: Type.Optional(Type.Boolean()),
  /** Message must mention one of these channel user ids; `self` = this deployment's bot account. */
  mentions: Type.Optional(Type.Array(Type.String())),
  /** Case-insensitive substrings; any match passes. */
  keywords: Type.Optional(Type.Array(Type.String())),
  /** Card actions whose id starts with this prefix (e.g. `xwo:`). */
  actionPrefix: Type.Optional(Type.String()),
  /** Include this deployment's own echoes (default false). */
  includeSelf: Type.Optional(Type.Boolean()),
  /** Input's stamped `source.kind` must be in this list; unrecognized values match as `'unknown'`. */
  sourceKind: Type.Optional(Type.Array(SourceKind)),
  /** Matches when input's `source.provider === provider`, or `env.channel === 'provider' && env.account === provider` (also used by runtime watches). */
  provider: Type.Optional(Type.String()),
  /** Matches when input's `source.webhook === webhook`, or `env.channel === 'http-webhook' && (env.account === webhook || env.conversation.id === webhook)` (also used by runtime watches). */
  webhook: Type.Optional(Type.String()),
  /** Matches when `(input.cause?.chain ?? input.source?.chainId) === chainId`. */
  chainId: Type.Optional(Type.String()),
  /** Matches when causal hop `(input.cause?.hop ?? input.source?.hop ?? 0)` satisfies min/max/eq constraints. */
  hop: Type.Optional(HopMatch),
  /** Schedule id selector (runtime watches / timer firings). */
  schedule: Type.Optional(Type.String()),
  /** Agent lifecycle event selector (runtime watches / agent events). */
  agentEvent: Type.Optional(WatchAgentEventSource),
});
export type BindingMatch = Static<typeof BindingMatch>;

/** Filter accepted by `watch.list` frames (client & host connections). */
export const WatchListFilter = Type.Object({
  sessionKey: Type.Optional(Type.String()),
  sourceKind: Type.Optional(WatchSourceKind),
  includeExpired: Type.Optional(Type.Boolean()),
});
export type WatchListFilter = Static<typeof WatchListFilter>;

export const SessionScope = Type.Union([
  Type.Literal('main'),
  Type.Literal('per-conversation'),
  Type.Literal('per-thread'),
  /** The current topic of a flat conversation (decision 6; `topic.ts`). Threaded conversations keep one session per thread. */
  Type.Literal('topic'),
  /** Resolve the front-most session dynamically via the host's `front` callout, with fallback. */
  Type.Literal('front'),
  Type.Object({ key: Type.String() }),
  /**
   * The live session holding the owner's role `role` (feature `session.role.address`, INVARIANTS SI-12), resolved when
   * the input is routed: the holder most recently active. None holds it: the input is held for the role (a `tell` on
   * `role:<label>`) and delivered to the first session the role is given to.
   */
  Type.Object({ role: Type.String({ minLength: 1 }) }),
]);
export type SessionScope = Static<typeof SessionScope>;

export const Binding = Type.Object({
  id: Type.String(),
  match: BindingMatch,
  on: BindingAction,
  /**
   * How the turn's answer reaches the sender's route. `"auto"` (default): the compositor sends the
   * final answer (and cards/progress) on the input's reply route, as for a hosted session. `"manual"`:
   * the turn runs and its answer is recorded, but nothing is auto-sent to the route; the agent sends
   * explicitly with `aio send` / the channel send tool (the route is still in the preface `via`).
   * Only meaningful for `on: "dispatch"`; the router falls back to the deployment default.
   */
  reply: Type.Optional(Type.Union([Type.Literal('auto'), Type.Literal('manual')])),
  /** Target agent (a named run configuration) for dispatch/context/digest. Never a `mode: task` agent. */
  agent: Type.Optional(Type.String()),
  /** Default `per-conversation`. */
  session: Type.Optional(SessionScope),
  /** Fallback session scope when `session: "front"` cannot be resolved by the host (cannot itself be `'front'`). */
  fallbackSession: Type.Optional(SessionScope),
  digest: Type.Optional(Type.Object({ everyMs: Type.Number(), maxItems: Type.Optional(Type.Number()) })),
  /**
   * Opt-in synchronous callout to the host for this rule only (Envoy ext_authz style).
   * The host may replace `on` / `agent` / `session`; on timeout, error or no host, `onFailure` applies.
   */
  callout: Type.Optional(
    Type.Object({
      timeoutMs: Type.Optional(Type.Number()),
      onFailure: Type.Optional(BindingAction),
      /**
       * Skip the callout once the rule's own target session is pinned (has a
       * recorded `launch`): later inputs of that session are routed by the rule
       * alone, so the host is asked once per session key (decision 7). Only for
       * rules whose own `on` targets a session.
       */
      skipWhenPinned: Type.Optional(Type.Boolean()),
    }),
  ),
  /**
   * The backend this rule hands the input to (feature `backends`): the id of a configured
   * backend. Only meaningful on a rule with `on: "host"` or with a `callout`; the item is queued
   * for that backend alone. Absent: the untargeted host queue, as before.
   */
  to: Type.Optional(Type.String()),
  /**
   * An opaque label the admin gives the items this rule queues (feature `binding.tag`): a string of
   * 1 to 128 characters without control characters, on a rule with `on: "host"` or with a `callout`.
   * It is copied to the queue item (`InboundItem.tag`) and shown by `explain`; the daemon never
   * reads it. The router checks it (`invalid`, naming the rule), not this schema: on any other rule
   * a `tag` key is not the daemon's and is ignored whatever it holds, as it was before the feature.
   */
  tag: Type.Optional(Type.Unknown()),
  /** Optional per-binding request waiting policy override (`RQ-7`). */
  requests: Type.Optional(
    Type.Object({
      remindAfterMs: Type.Optional(Type.Array(Type.Integer({ minimum: 1 }))),
      expireAfterMs: Type.Optional(Type.Integer({ minimum: 1_000, maximum: 7 * 86_400_000 })),
      questionDefaultAfterMs: Type.Optional(Type.Integer({ minimum: 1_000 })),
    }),
  ),
  note: Type.Optional(Type.String()),
});
export type Binding = Static<typeof Binding>;

/**
 * How one interactive session's harness is launched (decision 7): its working
 * directory and extra child-process environment, within the bounds the agent's
 * `sessionParams` sets. Fixed with the session once accepted.
 */
export const SessionLaunch = Type.Object({
  /** Absolute; must be under one of the agent's `sessionParams.cwdRoots` (after realpath). */
  cwd: Type.Optional(Type.String()),
  /** Child-process environment only; never logged, never on argv. Keys must be in `sessionParams.envKeys`. */
  env: Type.Optional(Type.Record(Type.String(), Type.String())),
});
export type SessionLaunch = Static<typeof SessionLaunch>;

/** Channel identity → host principal. The host guarantees one member per channel identity (e.g. x-work-os 0010). */
export const IdentityEntry = Type.Object({
  channel: Type.String(),
  channelUserId: Type.String(),
  principal: Type.String(),
  labels: Type.Array(Type.String()),
  /** Evidence an input must carry to be stamped with this principal. Default `platform_signed`, `dkim_pass`. */
  evidence: Type.Optional(Type.Array(Evidence)),
});
export type IdentityEntry = Static<typeof IdentityEntry>;

export const BindingTable = Type.Object({
  version: Type.String(),
  bindings: Type.Array(Binding),
  identities: Type.Array(IdentityEntry),
  /** Unix ms after which the table is suspended. */
  expiresAt: Type.Optional(Type.Number()),
  /** What happens to this table while its host is disconnected. Default `suspend` for host-pushed tables. */
  onHostDown: Type.Optional(Type.Union([Type.Literal('keep'), Type.Literal('suspend')])),
});
export type BindingTable = Static<typeof BindingTable>;

/**
 * An agent-originated input that was stopped from starting a turn at the lane
 * (docs/design/agent-messaging §4.4): `hops` — its hop is over `limit`; `pair` — the
 * same peer started `count` turns in this session within `windowMs` (`limit` = the
 * maximum). It was recorded as context instead.
 */
export const LoopGuardTrip = Type.Object({
  tripped: Type.Union([Type.Literal('hops'), Type.Literal('pair')]),
  limit: Type.Integer(),
  hop: Type.Optional(Type.Integer()),
  peer: Type.Optional(Type.String()),
  count: Type.Optional(Type.Integer()),
  windowMs: Type.Optional(Type.Integer()),
  /** The session it was stopped (or observed) in. */
  sessionKey: Type.Optional(Type.String()),
  /** True in observe mode: the limit would have tripped, but the input was not stopped. */
  wouldLimit: Type.Optional(Type.Boolean()),
});
export type LoopGuardTrip = Static<typeof LoopGuardTrip>;

/** The task run an input started (`run.start`), and the correlation id its host gave. */
export const RunOfInput = Type.Object({ runId: Type.String(), correlation: Type.Optional(Type.String()) });

/** Why an input went where it went (`aio explain`). */
export const RouteExplanation = Type.Object({
  inputId: Type.String(),
  tableVersions: Type.Array(Type.String()),
  matched: Type.Array(
    Type.Object({
      bindingId: Type.String(),
      source: Type.Union([Type.Literal('config'), Type.Literal('host'), Type.Literal('watch')]),
      on: BindingAction,
      agent: Type.Optional(Type.String()),
      /** The backend the rule names (`Binding.to`). */
      to: Type.Optional(Type.String()),
      /** The rule's `tag` (`Binding.tag`), as written. */
      tag: Type.Optional(Type.String()),
      sessionKey: Type.Optional(Type.String()),
      callout: Type.Optional(
        Type.Object({
          outcome: Type.Union([
            Type.Literal('answered'),
            Type.Literal('timeout'),
            Type.Literal('error'),
            Type.Literal('no_host'),
            /** `callout.skipWhenPinned`: the rule's session is pinned, the host was not asked. */
            Type.Literal('skipped_pinned'),
          ]),
          on: BindingAction,
          /** Why an answer counted as an error, e.g. `launch_conflict`. */
          reason: Type.Optional(Type.String()),
        }),
      ),
      /**
       * The callout answer carried a `launch` for this session: its cwd and env
       * keys (never values), and what became of it: `applied` (new session),
       * `same` (already pinned to it), or the refusal code.
       */
      launch: Type.Optional(Type.Object({ cwd: Type.Optional(Type.String()), envKeys: Type.Array(Type.String()), outcome: Type.String() })),
      /**
       * The target session refused the delivery before it reached a lane, with a
       * stable code, e.g. `agent_unavailable`: the agent the session is pinned to is
       * no longer configured (or no longer interactive). `click_sender`: the input is a
       * click on a message a backend sent and this rule is not that backend's (or the rule
       * names a backend and the clicked message is not one it sent), so the rule was skipped (PB-1).
       * `own_echo`: the input is the echo of a message the backend this rule names (`to`) delivered
       * itself, so the rule was skipped, whether or not it asks for self inputs (PB-8). Also set
       * afterwards on a rule that matched, when its queue entry was held back and then dropped
       * (`echoOf.late`).
       */
      /** Extended match criteria that matched on this rule (only present when the rule used them). */
      matchedCriteria: Type.Optional(
        Type.Object({
          sourceKind: Type.Optional(Type.String()),
          provider: Type.Optional(Type.String()),
          webhook: Type.Optional(Type.String()),
          chainId: Type.Optional(Type.String()),
          hop: Type.Optional(Type.Integer({ minimum: 0 })),
        }),
      ),
      /** Front-session resolution outcome when the rule had `session: "front"`. */
      front: Type.Optional(
        Type.Object({
          outcome: Type.Union([
            Type.Literal('resolved'),
            Type.Literal('fallback_no_host'),
            Type.Literal('fallback_timeout'),
            Type.Literal('fallback_error'),
            Type.Literal('fallback_empty'),
          ]),
          sessionKey: Type.String(),
          agent: Type.Optional(Type.String()),
          reason: Type.Optional(Type.String()),
        }),
      ),
      rejected: Type.Optional(Type.Object({ code: Type.String(), message: Type.Optional(Type.String()) })),
    }),
  ),
  principal: Type.Union([Type.String(), Type.Null()]),
  evidence: OriginEvidence,
  /**
   * The evidence the envelope claimed, when the emitting channel may not give it and
   * it was capped to `none` (channel-stamping): `evidence` is what identity saw.
   */
  claimedEvidence: Type.Optional(Evidence),
  /** Unix ms of the routing decision. */
  at: Type.Optional(Type.Number()),
  /** This input is a host-inbound item redispatched by the host (`inbound.redispatch`): the original input and queue cursor. */
  /** The input this one was redispatched from; `note`: why, in the redispatcher's words (the triage module's decision). */
  redispatchOf: Type.Optional(Type.Object({ inputId: Type.String(), cursor: Type.Number(), by: Type.String(), note: Type.Optional(Type.String()) })),
  /** The host redispatched this (queued) input later: where each redispatch went. */
  redispatched: Type.Optional(
    Type.Array(Type.Object({ cursor: Type.Number(), inputId: Type.String(), sessionKey: Type.String(), agent: Type.Optional(Type.String()), by: Type.String(), at: Type.Number() })),
  ),
  /** Why nothing was delivered, when nothing was. */
  dropped: Type.Optional(Type.Union([Type.Literal('adapter'), Type.Literal('no_match'), Type.Literal('drop_rule')])),
  /**
   * The input is a message a backend's `deliver` sent, handed back by a channel (PB-8): which
   * backend (more than one only if a platform id was delivered by several). It was stamped as the
   * deployment's own (`self`, no principal) and routed as such: rules need `includeSelf`, a
   * `dispatch` is `context`, and rules `to` such a backend skipped it (`rejected.code: "own_echo"`).
   * `late`: its delivery was recorded only after the input was routed (the send outlasted the
   * wait): the input was routed as an ordinary message from that account, except that the queue
   * entry for the backend that sent it was held back (`deferred`) and then dropped.
   */
  echoOf: Type.Optional(Type.Object({ backends: Type.Array(Type.String()), late: Type.Optional(Type.Boolean()) })),
  /**
   * The input arrived while these backends had a `deliver` in flight into its conversation, so it
   * could not be told yet whether it is that message handed back (PB-8): the queue entries for
   * them (the matched rules `to` them) are held back until the delivery has settled. Then each is
   * either queued (the backend is taken out of this list) or dropped as its own echo (`echoOf`
   * with `late`). Absent once none is held back.
   */
  deferred: Type.Optional(Type.Object({ backends: Type.Array(Type.String()) })),
  /** An agent-originated input: the chain it is part of (`InputRecord.cause`). */
  cause: Type.Optional(InputCause),
  /** Typed input source and metadata (`InputRecord.source`). */
  source: Type.Optional(InputSource),
  /** The loop guard stopped it from starting a turn (or observed `wouldLimit: true` in observe mode). */
  loopGuard: Type.Optional(LoopGuardTrip),
  /** The input of a task run (`run.start`; `matched` names the `host:run` rule and the run's session): its run id and the host's correlation id. */
  run: Type.Optional(RunOfInput),
  /** Inbound channel id (`env.channel`), recorded additively for `io.items`. */
  channel: Type.Optional(Type.String()),
  /** Inbound channel account (`env.account`), recorded additively for `io.items`. */
  account: Type.Optional(Type.String()),
  /** Inbound conversation id (`env.conversation.id`), recorded additively for `io.items`. */
  conversationId: Type.Optional(Type.String()),
  /** Inbound sender channel user id (`env.sender.channelUserId`), recorded additively for `io.items`. */
  sender: Type.Optional(Type.String()),
  /** Stable correlation label supplied by an event provider. Display only. */
  topic: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
  /** Short redacted summary of the inbound item (`<= 240` chars), recorded additively for `io.items`. */
  summary: Type.Optional(Type.String()),
});
export type RouteExplanation = Static<typeof RouteExplanation>;

/** Summary of where a turn's inputs came from; attached to host write calls (decision 4: tag, never block). */
export const TurnProvenance = Type.Object({
  sessionKey: Type.String(),
  turnId: Type.String(),
  /** Principal ids (Origin.principal.id, or null) of the inputs that triggered the turn. */
  triggeredBy: Type.Array(Type.Union([Type.String(), Type.Null()])),
  /** The turn's context includes watched / digest / context-only inputs. */
  watched: Type.Boolean(),
  /** Some input came from a sender without a principal (stranger, unverified). */
  external: Type.Boolean(),
  /** Some input came from a group conversation. */
  group: Type.Boolean(),
  /**
   * Where the turn sits in a chain of agent messages: the highest hop among its triggering
   * inputs (0 = a human, host or system input started it), that input's chain id and root
   * principal. A tag, never used to grant or block anything.
   */
  cause: Type.Optional(Type.Object({ hop: Type.Integer({ minimum: 0 }), chain: Type.String(), rootPrincipal: Type.Union([Type.String(), Type.Null()]) })),
});
export type TurnProvenance = Static<typeof TurnProvenance>;

// ---- host → daemon --------------------------------------------------------

const Req = <K extends string>(type: K) => ({ v: V, type: Type.Literal(type), id: Type.String() });

/**
 * What an `outbound` callout is about (`outbound.content` / `outbound.scoped` hosts): `reply` the turn's
 * answer on a checked route, `tool` an output tool's message, `question` a native question card, `request`
 * an approval card's title, `title` a topic title; settlements only: `notice` a notice of the daemon's
 * own (a rejection, a stranger asking in), `host` a host's own `deliver`, `live` what a live said
 * (`live_say`: never asked, a live does not open where a scoped host checks).
 */
export const OutboundKind = Type.Union([Type.Literal('reply'), Type.Literal('tool'), Type.Literal('question'), Type.Literal('request'), Type.Literal('title'), Type.Literal('notice'), Type.Literal('host'), Type.Literal('live')]);
export type OutboundKind = Static<typeof OutboundKind>;

/** One conversation of an `outbound.scoped` host's scope: every thread of it is in scope (U20). */
export const OutboundScopeRoute = Type.Object({ channel: Type.String(), account: Type.String(), conversationId: Type.String() });
export type OutboundScopeRoute = Static<typeof OutboundScopeRoute>;

export const HostHello = Type.Object({
  ...Req('host.hello'),
  /**
   * The host token (daemon-generated, read from a 0600 file next to the socket), or a backend
   * key of either level (feature `backends`): the key decides which backend the connection is and
   * what it may do (`BackendAccess`; the answer's `backend.access` says which).
   */
  token: Type.String(),
  name: Type.String(),
  /** Push-consume the inbound queue as this consumer (omit to only pull with `aio tail`). */
  consumer: Type.Optional(Type.String()),
  /**
   * Which synchronous hooks this host answers (`policy` frames): `true` = `["route"]`;
   * a list names them: `route` (rule callouts), `resolve` (who answers a request),
   * `outbound` (may an agent send there), `contact` (may one agent contact another; nothing
   * asks it yet), `external` (may a client of the external MCP endpoint send or queue an
   * input). Unknown names are ignored; the result's
   * `callouts` lists what was granted. Any hook (or `consumer`) makes this connection the host.
   * `outbound.content` (feature `callouts.outbound.content`): `outbound` callouts carry `content`,
   * `turnId`, `kind` and may answer `hold`. `outbound.scoped` (feature `callouts.outbound.scope`):
   * the `outbound` hook only for the routes of `outboundScope`, with content (U20); naming it with
   * `outbound` fails `invalid_frame`. A daemon without these features ignores the names.
   */
  callouts: Type.Optional(Type.Union([Type.Boolean(), Type.Array(Type.String())])),
  /** With `callouts: [..., "outbound.scoped"]`: the conversations the host checks (every thread of each). */
  outboundScope: Type.Optional(Type.Object({ routes: Type.Array(OutboundScopeRoute) })),
  /**
   * What this host asks to see (in the session logs, or as frames), by the name of the result's
   * `features`; only a hello that makes this connection the host counts. `item.tool` (kept while the
   * host is away, cleared by a host hello without it): an MCP tool item keeps `tool { server, name }`
   * (HC-7), and nothing else changes. `attention` (feature `attention`, LN-11): this connection gets
   * an `attention.changed` frame whenever a session's attention changes, while it is the host
   * (nothing is kept for it while it is away: list `sessions` again on reconnect). `slots`
   * `slots` (feature `host.slots`, TS-10): this connection gets a `slots.changed` frame whenever
   * the two-slot keeper status changes, while it is the host. `timers` (feature `timers.wake`):
   * this connection gets a `timers.changed` frame whenever a durable follow-up timer or schedule
   * changes state, while it is the host (nothing is kept while it is away: call `timers.list`
   * again on reconnect). Unknown names are ignored; the result's `optIn` lists what was granted.
   */
  optIn: Type.Optional(Type.Array(Type.String())),
  /**
   * When another connection holds the host role (`consumer` / `callouts`),
   * replace it instead of failing with `host_connected`: the daemon closes the
   * old connection (its unacked pushes are pushed again here) and logs the
   * takeover. For a host reconnecting while its previous connection is
   * half-open. Needs the valid token like any hello; a daemon that lists
   * `host.takeover` in `features` supports it (an older one ignores the flag).
   */
  takeover: Type.Optional(Type.Boolean()),
});
export type HostHello = Static<typeof HostHello>;

export const BindingsPut = Type.Object({ ...Req('bindings.put'), table: BindingTable });
export const BindingsGet = Type.Object({ ...Req('bindings.get') });

/** Run one headless turn of a `mode: task` agent: a fresh session `run:<runId>`, closed when the turn ends. */
export const RunStart = Type.Object({
  ...Req('run.start'),
  runId: Type.String(),
  agent: Type.String(),
  cwd: Type.Optional(Type.String()),
  input: Type.Array(ContentBlock),
  /** Child-process environment only; never logged or put on argv. */
  env: Type.Optional(Type.Record(Type.String(), Type.String())),
  /** Render the run's progress on these routes (observation only). */
  observe: Type.Optional(Type.Object({ routes: Type.Array(ReplyRoute) })),
  timeoutMs: Type.Optional(Type.Number()),
  /**
   * Replace the agent's run defaults for this run only (feature `run.overrides`; an older daemon
   * ignores them). `preset`: a configured preset's harness instance, model and effort; `model` /
   * `effort` go over that (passed through, never interpreted); `profile` must be one the run's
   * instance defines in `profiles`, or built in (`bypass`, `restricted`). A value the daemon cannot
   * apply fails the request with `bad_override`.
   */
  overrides: Type.Optional(
    Type.Object({
      model: Type.Optional(Type.String()),
      effort: Type.Optional(Type.String()),
      profile: Type.Optional(Type.String()),
      preset: Type.Optional(Type.String()),
    }),
  ),
  /**
   * The id of the run's input (feature `run.correlation`; default: one the daemon makes): 1-256
   * letters, digits, `.`, `_`, `:`, `-`, starting with a letter or digit. One another input already
   * has (a routing record) fails `input_id_taken`.
   */
  inputId: Type.Optional(Type.String()),
  /**
   * An opaque id of the host's (feature `run.correlation`), at most 256 characters: kept with the
   * run's input (`InputRecord.correlation`), echoed in `run.ended` and shown by `explain`; never
   * shown to the model.
   */
  correlation: Type.Optional(Type.String()),
  /**
   * Who must hear how the run goes (feature `waits`, docs/design/waited-on; an older daemon ignores
   * it and runs with no waiter, so check the feature first): a wait `wt_run_<runId>` is registered
   * before the run's lane opens, or the run is refused and nothing runs (`unsupported` for a
   * session waiter, which this version does not deliver to; `forbidden`, `limit`). A re-sent
   * `run.start` makes no second wait: the first request's `upstream` holds.
   */
  upstream: Type.Optional(Waiter),
  /** With `upstream`: what the waiter hears (default all; a run yields `finished`, never `turn`). */
  waitFor: Type.Optional(Type.Array(WaitEvent, { minItems: 1 })),
  /** With `upstream`: who may answer the run's questions (default `person`). */
  answerBy: Type.Optional(Type.Union([Type.Literal('person'), Type.Literal('upstream')])),
  /** Session key of the dispatcher starting this run (feature `dispatches`, EX-9). */
  dispatchedBy: Type.Optional(Type.String()),
});
export type RunStart = Static<typeof RunStart>;

export const RunCancel = Type.Object({ ...Req('run.cancel'), runId: Type.String(), reason: Type.Optional(Type.String()) });

/** Deliver to people; idempotent per operationId. Clicks come back through bindings (e.g. `actionPrefix`). */
export const Deliver = Type.Object({
  ...Req('deliver'),
  operationId: Type.String(),
  route: Type.Object({ ...ReplyRoute.properties, replyTo: Type.Optional(Type.String()) }),
  message: RenderedMessage,
  /** Check this quote even without a matching receipt. False cannot disable a receipt's check. */
  ifUnanswered: Type.Optional(Type.Boolean()),
  /** Deliberate follow-up on this quote. Normal route and message grants still apply. */
  manualReply: Type.Optional(Type.Boolean()),
});
export type Deliver = Static<typeof Deliver>;

/**
 * Edit a message the host delivered (feature `deliver.update`): `providerMessageId` as its
 * `deliver` answered. `sequence` grows with each update of that message (a lower or equal one
 * is stale and skipped). `final` settles it (a channel's finalize: a process card's last layout,
 * its thinking bubble closed, an answer too long for the card continued in more messages); a
 * final update is idempotent per operationId, others are not recorded. A channel that cannot
 * edit answers `unsupported`.
 */
export const DeliverUpdate = Type.Object({
  ...Req('deliver.update'),
  operationId: Type.String(),
  route: ReplyRoute,
  providerMessageId: Type.String(),
  message: RenderedMessage,
  sequence: Type.Integer({ minimum: 1 }),
  final: Type.Optional(Type.Boolean()),
});
export type DeliverUpdate = Static<typeof DeliverUpdate>;

/**
 * Schedules (feature `schedules`, docs/design/schedules): the host sets, removes and lists them.
 * A host may point a turn at any session, send to any route (still past the outbound check) or
 * have the item handed back to itself (`action: "host"`, through its inbound queue). The same id
 * again replaces it. Set by `host:<name>`.
 */
export const SchedulePut = Type.Object({ ...Req('schedule.put'), schedule: Type.Object({ ...ScheduleDraft.properties, id: Type.String() }, { additionalProperties: false }) });
export type SchedulePut = Static<typeof SchedulePut>;
export const ScheduleRemove = Type.Object({ ...Req('schedule.remove'), scheduleId: Type.String() });
export const ScheduleList = Type.Object({ ...Req('schedule.list'), sessionKey: Type.Optional(Type.String()) });
/** Pause a schedule (feature `timers.wake`). */
export const SchedulePause = Type.Object({ ...Req('schedule.pause'), scheduleId: Type.String({ minLength: 1 }) });
export type SchedulePause = Static<typeof SchedulePause>;
/** Resume a paused schedule (feature `timers.wake`). */
export const ScheduleResume = Type.Object({ ...Req('schedule.resume'), scheduleId: Type.String({ minLength: 1 }) });
export type ScheduleResume = Static<typeof ScheduleResume>;

/**
 * Unified owner/host listing and controls for follow-up timers and schedules (feature `timers.wake`).
 * Disjoint from client frames; excluded from `BACKEND_FRAMES` and `READ_FRAMES` (PB-1, PB-7).
 */
export const TimersList = Type.Object({
  ...Req('timers.list'),
  sessionKey: Type.Optional(Type.String({ minLength: 1 })),
  includeEnded: Type.Optional(Type.Boolean()),
});
export type TimersList = Static<typeof TimersList>;
export const TimerPause = Type.Object({ ...Req('timer.pause'), timerId: Type.String({ minLength: 1 }) });
export type TimerPause = Static<typeof TimerPause>;
export const TimerResume = Type.Object({ ...Req('timer.resume'), timerId: Type.String({ minLength: 1 }) });
export type TimerResume = Static<typeof TimerResume>;
export const TimerCancel = Type.Object({ ...Req('timer.cancel'), timerId: Type.String({ minLength: 1 }) });
export type TimerCancel = Static<typeof TimerCancel>;

/**
 * Earlier messages of the conversation a channel message is in (feature `history`): the channel's
 * own `history` (CHANNELS §1c) for a host that hands context to an agent of its own. `scope`
 * `thread`: the topic it is in; `chat`: the recent messages of its chat. Answers envelopes of
 * that channel and account sent before it, oldest first (at most `limit`, default 50); [] when
 * the channel cannot. `item` is an inbound item's cursor (the message the host received).
 */
export const HistoryRead = Type.Object({
  ...Req('history.read'),
  cursor: Type.Number(),
  scope: Type.Union([Type.Literal('thread'), Type.Literal('chat')]),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 200 })),
});
export type HistoryRead = Static<typeof HistoryRead>;

/**
 * Mark a channel message with how the host's handling of it stands (feature `message.ack`): the
 * channel's `acknowledge` (Lark: a reaction on it). `working` once taken, then `done` or
 * `failed`, or `none` to take the mark away. Cosmetic: a channel without marks answers
 * `unsupported`, a platform error `channel_error`; nothing is recorded.
 */
export const MessageAck = Type.Object({
  ...Req('message.ack'),
  route: ReplyRoute,
  messageId: Type.String(),
  state: Type.Union([Type.Literal('working'), Type.Literal('done'), Type.Literal('failed'), Type.Literal('none')]),
});
export type MessageAck = Static<typeof MessageAck>;

/**
 * Create a conversation on a channel (feature `conversation.create`), e.g. a Lark group with
 * the bot in it: `members` are channel user ids (the namespace of `sender.channelUserId`),
 * `owner` one of them. At most one conversation per operationId (the channel's own dedup,
 * where it has one, and the daemon's while it runs). A channel that cannot answers `unsupported`.
 */
export const ConversationCreate = Type.Object({
  ...Req('conversation.create'),
  operationId: Type.String(),
  channel: Type.String(),
  account: Type.String(),
  name: Type.String(),
  description: Type.Optional(Type.String()),
  owner: Type.Optional(Type.String()),
  members: Type.Optional(Type.Array(Type.String())),
});
export type ConversationCreate = Static<typeof ConversationCreate>;

/** Platform author and evidence of a channel message, e.g. to verify who confirmed something. */
export const InputVerify = Type.Object({ ...Req('input.verify'), channelRef: Type.String() });

/** Pull-consume the inbound queue (what `aio tail` uses). */
export const InboundRead = Type.Object({
  ...Req('inbound.read'),
  consumer: Type.String(),
  /** Exclusive; omit to continue from the consumer's acked cursor. */
  after: Type.Optional(Type.Number()),
  limit: Type.Optional(Type.Number()),
  /** Long-poll for up to this long when nothing is pending. */
  waitMs: Type.Optional(Type.Number()),
});
export const InboundReceipt = Type.Object({
  ...Req('inbound.receipt'),
  consumer: Type.String({ minLength: 1, maxLength: 256 }),
  cursor: Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
  routing: InboundRouting,
  /** A caller about to ack needs a live queue row, even for an existing operation. */
  requireQueued: Type.Optional(Type.Boolean()),
}, { additionalProperties: false });
export const InboundAck = Type.Object({ ...Req('inbound.ack'), consumer: Type.String(), cursor: Type.Number() });

/**
 * `explain`: `inputId` is an input id (its routing record), or the operationId of a
 * delivery (the turn that made it and that turn's inputs). `chain: true` with an input id:
 * walk the input's cause back to the root of its chain.
 */
export const Explain = Type.Object({ ...Req('explain'), inputId: Type.String(), chain: Type.Optional(Type.Boolean()) });

/**
 * Pin an agent and a launch to a session key before any input opens it (inputs
 * from the host connection, `aio input`, `aio attach`, watches). Records only; the
 * harness opens with the first input. The same values again are a no-op
 * (`created: false`); different ones fail `launch_conflict` / `agent_conflict`.
 */
export const SessionPrepare = Type.Object({ ...Req('session.prepare'), sessionKey: Type.String(), agent: Type.String(), launch: SessionLaunch });
export type SessionPrepare = Static<typeof SessionPrepare>;

/**
 * Deliver a queued host-inbound item (feature `inbound.redispatch`) to a session,
 * with the origin it was stamped with when it arrived (sender, evidence, route).
 * Idempotent per cursor. `agent` / `session` resolve the session as a binding's
 * would (default: the default agent, `per-conversation`); `launch` as in a callout answer.
 */
export const InboundRedispatch = Type.Object({
  ...Req('inbound.redispatch'),
  cursor: Type.Number(),
  agent: Type.Optional(Type.String()),
  session: Type.Optional(SessionScope),
  launch: Type.Optional(SessionLaunch),
  /** `false` (feature `callout.history`): this dispatch hands no channel history (IN-9), whatever the channel's config. */
  history: Type.Optional(Type.Boolean()),
});
export type InboundRedispatch = Static<typeof InboundRedispatch>;

/**
 * Compact a session's harness context now (feature `session.compact`, CT-3): a turn of its own
 * whose one input is the harness's command (Claude Code `/compact`), from the host, with no reply
 * route (nothing reaches a channel) and no context handed (it waits for the next turn). Only a
 * session with an open lane (`not_live`; it never opens a harness just to compact) whose harness
 * can compact (`unsupported`), and only while it is quiet: a turn running or starting, queued
 * inputs, open requests or a live answer `busy` and record nothing. Inputs arriving while it runs
 * queue behind it. `inputId` as `run.start`'s (`bad_input_id`); the same id again answers
 * `duplicate: true` and starts nothing.
 */
export const SessionCompact = Type.Object({ ...Req('session.compact'), sessionKey: Type.String(), inputId: Type.Optional(Type.String()) });
export type SessionCompact = Static<typeof SessionCompact>;

/**
 * Open a session's harness now, without a turn (feature `session.prewarm`): the host expects input
 * soon (a reminder or a routine coming due) and the first turn should not wait for the harness to
 * boot (Claude Code: the CLI process, its MCP servers and plugins). Nothing is admitted, recorded
 * or sent to a model. A session with a harness open already answers `opened: false`. Only a session
 * the daemon has run or registered (its log, a lane, a pinned agent or launch: else `not_found`),
 * never a task run.
 */
export const SessionPrewarm = Type.Object({ ...Req('session.prewarm'), sessionKey: Type.String() });
export type SessionPrewarm = Static<typeof SessionPrewarm>;

/**
 * Test hook (feature `test.hooks`, HOSTS §4.3; off unless the daemon was started with
 * `AIO_TEST_HOOKS=1`, else `test_hooks_off`): hand a channel message this process accepted
 * earlier (by the input id it became) to the gateway again, `times` times (default 1, at most
 * 10), as the platform redelivering it would: the original envelope, stamped against the same
 * running channel. The envelopes are kept in memory only while test hooks are on (bounded, gone
 * on restart): one not kept answers `not_found`. Fault injection only; logged at warn.
 */
export const TestReplay = Type.Object({ ...Req('test.replay'), inputId: Type.String(), times: Type.Optional(Type.Number()) });
export type TestReplay = Static<typeof TestReplay>;

/**
 * Test hook (feature `test.hooks`, same gate as `test.replay`): `drop-response` makes the next
 * `next` sends (1–100) through `channel` (and `account`, `conversation` — the reply route's
 * `conversationId`, e.g. a Lark chat_id — when given) go out to the platform as usual while their
 * response is thrown away: the attempt never answers, so the outbox settles it on its attempt
 * timeout as `unknown` and does not retry (DL-1). Only `send` calls count (`edit`, `finalize`,
 * `previewProgress` neither drop nor use one up), across sessions: `conversation` narrows it to one
 * chat. `clear` removes every
 * injection; `list` changes nothing. Every action answers the injections in effect. In memory
 * only: a restart clears them. Logged at warn.
 */
export const TestFault = Type.Object({
  ...Req('test.fault'),
  action: Type.Union([Type.Literal('drop-response'), Type.Literal('clear'), Type.Literal('list')]),
  channel: Type.Optional(Type.String()),
  account: Type.Optional(Type.String()),
  conversation: Type.Optional(Type.String()),
  next: Type.Optional(Type.Number()),
});
export type TestFault = Static<typeof TestFault>;

/**
 * Replace the connected `outbound.scoped` host's scope as a whole (feature `callouts.outbound.scope`);
 * in effect when answered. `not_scoped`: this connection is not the host that declared `outbound.scoped`.
 */
export const HostOutboundScope = Type.Object({ ...Req('host.outboundScope'), routes: Type.Array(OutboundScopeRoute) });
export type HostOutboundScope = Static<typeof HostOutboundScope>;

/**
 * Backend administration (PB-3): only a connection that said `host.hello` with the host token may
 * send these; a backend key gets `forbidden`. `backends.list`: every configured backend, and every
 * id that is no longer configured but still holds queue items, a cursor or send grants.
 */
export const BackendsList = Type.Object({ ...Req('backends.list') });
export type BackendsList = Static<typeof BackendsList>;

/**
 * What a backend key lets its connection do (PB-7). `readwrite`: the backend itself. It consumes its
 * queue (pull, ack, push). An intakeOnly backend can also record inbound receipts. Other backends
 * can instead deliver, edit, mark messages, read and upload their blobs. `read`: an
 * observer of that backend. It looks at the backend's queue items without consuming them
 * (`inbound.read`), reads the blobs the backend may read (`blob.stat`, `blob.get`) and, where the
 * backend may, `history.read`; everything else answers `forbidden`. A backend holds at most one key
 * of each level.
 */
export const BackendAccess = Type.Union([Type.Literal('read'), Type.Literal('readwrite')]);
export type BackendAccess = Static<typeof BackendAccess>;

/**
 * A backend's key of one level (`access`, default `readwrite`). `issue`: a first key of that level
 * (`key_exists` when it has one). `rotate`: a new key; the old one stops working at once and
 * connections made with it are closed. `revoke`: no key of that level. The other level's key and
 * connections are untouched. `unknown_backend`: the id is not in the config.
 */
export const BackendsKey = Type.Object({
  ...Req('backends.key'),
  backend: Type.String(),
  op: Type.Union([Type.Literal('issue'), Type.Literal('rotate'), Type.Literal('revoke')]),
  /**
   * Which of the backend's keys (feature `backends.access`). Default `readwrite`. A daemon without
   * the feature ignores this field and acts on the read-write key: check the answer's `access`.
   */
  access: Type.Optional(BackendAccess),
});
export type BackendsKey = Static<typeof BackendsKey>;

/**
 * Remove what the daemon keeps for a backend id, configured or not: its queue items, its cursor
 * and its send grants; its connections are closed. Its key stays. An id nothing is kept for
 * answers zeros.
 */
export const BackendsForget = Type.Object({ ...Req('backends.forget'), backend: Type.String() });
export type BackendsForget = Static<typeof BackendsForget>;

export { CLIENT_KEY_SCOPES } from './constants.js';

export const ClientKeyScope = Type.Union([
  Type.Literal('machines:read'),
  Type.Literal('models:read'),
  Type.Literal('sessions:create'),
  Type.Literal('sessions:read'),
  Type.Literal('sessions:control'),
  Type.Literal('sessions:files'),
  Type.Literal('blobs:put'),
  Type.Literal('waits'),
  Type.Literal('tell:owner'),
]);
export type ClientKeyScope = Static<typeof ClientKeyScope>;

/**
 * Optional bounds on `sessions:create` (and `session.config.set`) for a scoped client key,
 * always intersected with the target agent's configured `sessionParams` and tenant policy.
 */
export const ClientKeyBounds = Type.Object(
  {
    /** Allowed configured interactive agent names; omitted allows any configured agent whose sessionParams permit the call. */
    agents: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
    /** Allowed machines (`"*"` or explicit names), intersected with `agent.sessionParams.machines`. */
    machines: Type.Optional(Type.Union([Type.Literal('*'), Type.Array(Type.String({ minLength: 1 }))])),
    /** Allowed working-directory roots, intersected with `agent.sessionParams.cwdRoots` (local) and executor `cwdRoots` (remote). */
    cwdRoots: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
    /** Allowed harness instance names or harness kinds, intersected with `agent.sessionParams.models`. */
    harnesses: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
    /** Allowed model names (`"*"` or explicit names), intersected with `agent.sessionParams.models`. */
    models: Type.Optional(Type.Union([Type.Literal('*'), Type.Array(Type.String({ minLength: 1 }))])),
    /** Allowed permission profiles (`"restricted"`, `"bypass"`, etc.); omitted defaults to `["restricted"]`. */
    permissionModes: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
  },
  { additionalProperties: false },
);
export type ClientKeyBounds = Static<typeof ClientKeyBounds>;

/** Scoped client key administration (CK-1): host token only; backend keys and client keys get `forbidden`. */
export const ClientsList = Type.Object({ ...Req('clients.list') });
export type ClientsList = Static<typeof ClientsList>;

/**
 * Issue, rotate or revoke a scoped client key (`aioc_<id>_<secret>`).
 * `issue`: creates a new key with the explicit `scopes` allowlist (and optional `bounds` / `label`); `key_exists` if already present.
 * `rotate`: replaces the key secret at once, closing live connections; `unknown_client` if absent.
 * `revoke`: deletes the key and closes live connections.
 */
export const ClientsKey = Type.Object({
  ...Req('clients.key'),
  client: Type.String({ minLength: 1, maxLength: 64 }),
  op: Type.Union([Type.Literal('issue'), Type.Literal('rotate'), Type.Literal('revoke')]),
  scopes: Type.Optional(Type.Array(ClientKeyScope)),
  bounds: Type.Optional(ClientKeyBounds),
  label: Type.Optional(Type.String({ maxLength: 200 })),
});
export type ClientsKey = Static<typeof ClientsKey>;

/**
 * Blobs over the host protocol (feature `blobs`; HOSTS §4.13, PB-6). With the host token: the
 * daemon's shared blob store. With a backend's key: only the media of the items routed to it and
 * the bytes it uploaded itself; any other ref answers like one nothing holds.
 * `blob.stat`: `{ size }`, or `null`.
 */
export const HostBlobStat = Type.Object({ ...Req('blob.stat'), ref: Type.String() });
export type HostBlobStat = Static<typeof HostBlobStat>;

/**
 * The bytes of a blob, or a range of them. Without `offset` and `length`: the whole blob when it is
 * at most `BLOB_FRAME_MAX_BYTES`, else `too_large` (read it in ranges). With either: `offset`
 * defaults to 0 and `length` to the rest, at most `BLOB_FRAME_MAX_BYTES`; an offset past the end is
 * `bad_offset`. A ranged read is not hash-checked: the ref is the SHA-256 of all the bytes, for the
 * reader to check. `not_found`: no such blob, or not one this key may read (same answer).
 */
export const HostBlobGet = Type.Object({
  ...Req('blob.get'),
  ref: Type.String(),
  offset: Type.Optional(Type.Integer({ minimum: 0 })),
  length: Type.Optional(Type.Integer({ minimum: 1, maximum: BLOB_FRAME_MAX_BYTES })),
});
export type HostBlobGet = Static<typeof HostBlobGet>;

/**
 * Upload bytes (base64; at most `BLOB_FRAME_MAX_BYTES` decoded per frame, else `too_large`).
 * Without `part`: one blob, answered `{ ref, size }`. With `part`: one piece of the upload the
 * caller names; `offset` must be the bytes received so far (else `bad_offset`, whose message says
 * the offset expected; what was received is kept), `offset: 0` starts or restarts it, `last: true`
 * completes it (`{ ref, size }`); other parts answer `{ upload, received }`. `too_large`: the blob
 * exceeds the daemon's `blobs.maxBytes`. With a backend's key the bytes are staged for that
 * backend alone for 24 h (`quota_exceeded`: too much staged; `busy`: too many unfinished uploads)
 * and `mime` / `name` are not kept (give them on the attachment); with the host token they go to
 * the shared store with `mime` (default `application/octet-stream`) and `name`.
 */
export const HostBlobPut = Type.Object({
  ...Req('blob.put'),
  base64: Type.String(),
  part: Type.Optional(
    Type.Object({
      upload: Type.String({ minLength: 1, maxLength: 64 }),
      offset: Type.Integer({ minimum: 0 }),
      last: Type.Optional(Type.Boolean()),
    }),
  ),
  mime: Type.Optional(Type.String()),
  name: Type.Optional(Type.String()),
});
export type HostBlobPut = Static<typeof HostBlobPut>;

/** List agent inbox scopes configured on this daemon (feature `inbox.scopes`). */
export const ScopesList = Type.Object({ ...Req('scopes.list') });
export type ScopesList = Static<typeof ScopesList>;

/** Query inbound channels routed or watched into one agent scope (feature `inbox.scopes`). */
export const ScopesChannels = Type.Object({
  ...Req('scopes.channels'),
  /** Scope id (`agent:<name>`) or bare agent name. */
  scope: Type.String({ minLength: 1, maxLength: 128 }),
});
export type ScopesChannels = Static<typeof ScopesChannels>;

/** Read-only operational overview for management UIs (agents, bindings, watches, key metadata without secrets; feature `overview.read`). */
export const OverviewRead = Type.Object({ ...Req('overview.read') });
export type OverviewRead = Static<typeof OverviewRead>;

/**
 * Tenants (feature `tenants`, docs/design/tenants §3.1): the tenants a shared host serves, by name.
 * Only on the host's own socket (the default tenant's) with its host token; never a backend key's.
 */
export const TENANT_NAME = '^[a-z0-9][a-z0-9-]{0,31}$';
const TenantName = Type.String({ pattern: TENANT_NAME });
/** `tenant.list`: the default tenant (name `""`) and every tenant directory. */
export const TenantList = Type.Object({ ...Req('tenant.list') });
/** `tenant.apply`: read a tenant's directory again and run it: start it (also a stopped one), restart it when more than its channels changed, else apply its channels live. */
export const TenantApply = Type.Object({ ...Req('tenant.apply'), name: TenantName });
/** `tenant.stop`: stop one tenant's kernel (the others go on); it stays stopped until `tenant.apply`, across restarts too. */
export const TenantStop = Type.Object({ ...Req('tenant.stop'), name: TenantName });
/** `tenant.remove`: stop it, release its platform accounts (TN-6), move its directory to `<tenants dir>/.removed/` (`purge`: delete it). */
export const TenantRemove = Type.Object({ ...Req('tenant.remove'), name: TenantName, purge: Type.Optional(Type.Boolean()) });

/** Query two-slot keeper status (feature `host.slots`, TS-10; read-only, host token / console only). */
export const HostSlotsStatusRequest = Type.Object({ ...Req('host.slots.status') });
export type HostSlotsStatusRequest = Static<typeof HostSlotsStatusRequest>;

export const HostRequestFrame = Type.Union([HostHello, BindingsPut, BindingsGet, RunStart, RunCancel, Deliver, DeliverUpdate, MessageAck, ConversationCreate, SchedulePut, ScheduleRemove, ScheduleList, SchedulePause, ScheduleResume, TimersList, TimerPause, TimerResume, TimerCancel, HistoryRead, InputVerify, InboundRead, InboundReceipt, InboundAck, Explain, SessionPrepare, InboundRedispatch, SessionCompact, SessionPrewarm, TestReplay, TestFault, HostOutboundScope, BackendsList, BackendsKey, BackendsForget, ClientsList, ClientsKey, HostBlobStat, HostBlobGet, HostBlobPut, ScopesList, ScopesChannels, OverviewRead, TenantList, TenantApply, TenantStop, TenantRemove, HostSlotsStatusRequest]);
export type HostRequestFrame = Static<typeof HostRequestFrame>;

// ---- daemon → host --------------------------------------------------------

/** One entry of the durable host inbound queue. */
export const InboundItem = Type.Object({
  cursor: Type.Number(),
  /** `channel:<channel>/<message id>` (x-work-os 0010 form). Message ids are unique per account, so dedup is on (account, channelRef). */
  channelRef: Type.String(),
  account: Type.String(),
  bindingId: Type.String(),
  /** The backend this item was routed to (`Binding.to`); absent for the untargeted host queue. */
  to: Type.Optional(Type.String()),
  /** The `tag` of the rule that queued this item (`Binding.tag`): the admin's label, opaque to the daemon. Absent when the rule has none. */
  tag: Type.Optional(Type.String()),
  input: InputRecord,
  /** The envelope without `raw`. */
  envelope: InboundEnvelope,
  receivedAt: Type.Number(),
});
export type InboundItem = Static<typeof InboundItem>;

/** Push-consume: answer with `result { accepted: true }` once durably taken; then the cursor advances. */
export const InboundFrame = Type.Object({ ...Req('inbound'), item: InboundItem });

/** A `route` callout for a binding with `callout`. Answer `result { on, agent?, session? }`. */
export const RouteCallout = Type.Object({
  ...Req('policy'),
  hook: Type.Literal('route'),
  args: Type.Object({ bindingId: Type.String(), input: InputRecord, envelope: InboundEnvelope }),
});

/** A `front` callout for a binding with `session: "front"` (feature `session.front`). Answer `{ sessionKey?, agent?, reason? }` or `null`. */
export const FrontCallout = Type.Object({
  ...Req('policy'),
  hook: Type.Literal('front'),
  args: Type.Object({
    rule: Type.String(),
    agent: Type.Optional(Type.String()),
    input: InputRecord,
    envelope: InboundEnvelope,
  }),
});
export type FrontCallout = Static<typeof FrontCallout>;

export const RunStatus = Type.Union([
  Type.Literal('completed'),
  /** Cancelled (`run.cancel`, daemon stopping). */
  Type.Literal('interrupted'),
  Type.Literal('failed'),
  /** Outcome unknown (e.g. the daemon stopped mid-run). */
  Type.Literal('ambiguous'),
  /** `timeoutMs` elapsed and the run was interrupted (older daemons said `interrupted` with `error.code: "timeout"`). */
  Type.Literal('timeout'),
]);
export type RunStatus = Static<typeof RunStatus>;

export const RunEnded = Type.Object({
  v: V,
  type: Type.Literal('run.ended'),
  runId: Type.String(),
  sessionKey: Type.String(),
  status: RunStatus,
  /** 0 completed, 1 failed, 3 ambiguous, 124 timeout, 130 interrupted (cancelled). */
  exitCode: Type.Number(),
  error: Type.Optional(Type.Object({ code: Type.String(), message: Type.Optional(Type.String()) })),
  /**
   * Feature `run.ended.usage`: from the run's first log record (its input admitted) to the record
   * of its end (turn completed, input rejected or cancelled; the daemon writes one when the harness
   * left none). Absent when the end is not known in time (a run a previous daemon left unfinished).
   */
  durationMs: Type.Optional(Type.Number()),
  /** Feature `run.ended.usage`: the harness's usage report for the turn, passed through (`turn.completed.usage`); absent when it gave none. */
  usage: Type.Optional(Type.Unknown()),
  /** Feature `run.ended.usage`: the run's turn (absent when none started), as in the session log. */
  turnId: Type.Optional(Type.String()),
  /** Feature `run.ended.usage`: the run's input. */
  inputId: Type.Optional(Type.String()),
  /** Feature `run.correlation`: `run.start.correlation`, as given. */
  correlation: Type.Optional(Type.String()),
});
export type RunEnded = Static<typeof RunEnded>;

/** The `request.opened` event body (what `Policy.resolve` gets as `req`). */
export const RequestOpenedBody = (Body.anyOf as TObject[]).find((b) => (b.properties.t as { const?: unknown }).const === 'request.opened')!;

/** `Policy`'s `TurnContext` on the wire. */
export const TurnContextView = Type.Object({
  sessionKey: Type.String(),
  turnId: Type.String(),
  run: RunSpec,
  inputs: Type.Array(InputRecord),
  replyRoute: Type.Union([ReplyRoute, Type.Null()]),
  owner: Type.Optional(Type.String()),
  deliveries: Type.Array(ReplyRoute),
  provenance: Type.Optional(TurnProvenance),
  live: Type.Optional(Type.Object({ liveId: Type.String(), startedBy: Type.Union([Type.String(), Type.Null()]), controlRoute: Type.Union([ReplyRoute, Type.Null()]) })),
});

/**
 * `Policy.resolve` asked of a host whose hello lists `resolve`: who answers this
 * request. Answer a `Resolver`. On timeout, error, a bad answer or no host the
 * daemon's own policy decides (fail closed to built-in behaviour).
 */
export const ResolveCallout = Type.Object({
  ...Req('policy'),
  hook: Type.Literal('resolve'),
  args: Type.Object({
    request: RequestOpenedBody,
    ctx: TurnContextView,
    /**
     * The harness's own form of the request (feature `resolve.native`), as its `request.opened`
     * event carries it at the full tier: for Claude Code `{ toolName, input, suggestions,
     * decisionReason, blockedPath, mcpServer, … }`. What a host matches its own rules on.
     */
    native: Type.Optional(Type.Unknown()),
  }),
});

/**
 * The `model` resolver's review asked of a host whose hello lists `review` (feature
 * `callouts.review`): the request a `resolve` answer gave `{ kind: "model" }`. The host runs
 * its reviewer and answers a `ReviewCalloutAnswer`. The lane does not wait for it: the request
 * stays pending (shown to nobody) until the answer, and a timeout, an error or a bad answer
 * escalate (the model resolver's `escalate`, else `Policy.escalate`).
 */
export const ReviewCallout = Type.Object({
  ...Req('policy'),
  hook: Type.Literal('review'),
  args: Type.Object({
    request: RequestOpenedBody,
    ctx: TurnContextView,
    model: Type.String(),
    prompt: Type.Optional(Type.String()),
    native: Type.Optional(Type.Unknown()),
  }),
});

/**
 * `Policy.outbound` asked of a host whose hello lists `outbound`: may a turn send
 * to `to` (`from: null` outside a turn). Answer `{ verdict }`; timeout, error or a
 * bad answer deny.
 */
export const OutboundCallout = Type.Object({
  ...Req('policy'),
  hook: Type.Literal('outbound'),
  args: Type.Object({
    from: Type.Union([TurnContextView, Type.Null()]),
    to: ReplyRoute,
    /**
     * Only for an `outbound.scoped` host (U20), whose answer is `OutboundContentCalloutAnswer`
     * (`hold` too): what is sent and what it is. `attachmentText`: the text of text-like attachments
     * (`text/*`, JSON, Markdown, CSV; at most 64 KiB each) by blob ref.
     */
    kind: Type.Optional(OutboundKind),
    content: Type.Optional(RenderedMessage),
    attachmentText: Type.Optional(Type.Record(Type.String(), Type.String())),
    turnId: Type.Optional(Type.String()),
    requestId: Type.Optional(Type.String()),
  }),
});

const AgentAddressView = Type.Object({ agent: Type.String(), sessionKey: Type.String() });

/**
 * `Policy.contact` asked of a host whose hello lists `contact`: may agent session `from`
 * list / send to / run / observe / control `to` (agent-messaging §4.6). Answer `{ verdict }`;
 * timeout, error or a bad answer: the daemon's own policy decides (`policy.agentContacts`,
 * default deny). Nothing asks it yet: the agent-messaging tools will.
 */
export const ContactCallout = Type.Object({
  ...Req('policy'),
  hook: Type.Literal('contact'),
  args: Type.Object({
    from: AgentAddressView,
    to: Type.Union([AgentAddressView, Type.Object({ agent: Type.String() })]),
    op: Type.Union(['list', 'send', 'run', 'observe', 'control'].map((x) => Type.Literal(x))),
    turn: Type.Union([TurnContextView, Type.Null()]),
  }),
});

/**
 * `external` asked of a host whose hello lists it (feature `callouts.external`): may this
 * client of the external MCP endpoint do this write? `op`: `send` (a message to `route`)
 * or `input` (an input queued into `sessionKey`); `content` is what would be sent or
 * queued. `client` is the client's name in `externalMcp.clients`, `principal` the one its
 * actions are stamped with, `declared` whom it says it acts for (clients allowed to
 * declare). Answer `{ verdict }` (`reason` is shown to the client when it denies).
 * Timeout, error, a bad answer — and, once a host declared the hook, that host being away —
 * deny. Reads are not asked: the client's scopes decide them.
 */
export const ExternalCallout = Type.Object({
  ...Req('policy'),
  hook: Type.Literal('external'),
  args: Type.Object({
    client: Type.String(),
    principal: Type.String(),
    declared: Type.Optional(Type.String()),
    op: Type.Union([Type.Literal('send'), Type.Literal('input')]),
    route: Type.Optional(ReplyRoute),
    sessionKey: Type.Optional(Type.String()),
    content: Type.Array(ContentBlock),
    /** The send's operationId (`op: send`) or the input's id (`op: input`), as the daemon will record it. */
    id: Type.String(),
    /**
     * Where the client came in when it is not the external MCP endpoint (absent): the id of the
     * feature module that asks (`ModuleManifest.id`). The built-in north projections are `acp-server`
     * (the ACP server, `aio acp`) and `ag-ui` (the AG-UI endpoint); a module of someone else's (a
     * `modules` entry of the config) names itself the same way, so a host tells its clients from
     * theirs. The kernel lets a module give only its own id (`KernelContext.host.external`).
     * `client` is the client's name at that endpoint.
     */
    endpoint: Type.Optional(Type.String({ pattern: '^[a-z0-9][a-z0-9._-]*$', maxLength: 128 })),
  }),
});

/** The host's answer to an `external` callout. */
export const ExternalCalloutAnswer = Type.Object({ verdict: Type.Union([Type.Literal('allow'), Type.Literal('deny')]), reason: Type.Optional(Type.String({ maxLength: 500 })) });
export type ExternalCalloutAnswer = Static<typeof ExternalCalloutAnswer>;

/**
 * The host's answer to a `review` callout: a decision (settled as `by: { kind: "model", id: model }`),
 * or `escalate` — to `resolver` when given (e.g. a human resolver whose `note` says why), else
 * to the model resolver's `escalate`, else to `Policy.escalate`.
 */
export const ReviewCalloutAnswer = Type.Union([
  Decision,
  Type.Object({
    escalate: Type.Literal(true),
    reason: Type.Optional(Type.String({ maxLength: 500 })),
    resolver: Type.Optional(Resolver),
  }),
]);
export type ReviewCalloutAnswer = Static<typeof ReviewCalloutAnswer>;

/** The host's answer to a `contact` callout. */
export const ContactCalloutAnswer = Type.Object({ verdict: Type.Union([Type.Literal('allow'), Type.Literal('deny')]) });
export type ContactCalloutAnswer = Static<typeof ContactCalloutAnswer>;

/** The host's answer to a `front` callout (or `null` / empty object to trigger fallback). */
export const FrontCalloutAnswer = Type.Union([
  Type.Null(),
  Type.Object({
    sessionKey: Type.Optional(Type.String()),
    agent: Type.Optional(Type.String()),
    reason: Type.Optional(Type.String()),
  }),
]);
export type FrontCalloutAnswer = Static<typeof FrontCalloutAnswer>;

/**
 * A schedule as the daemon keeps it: the draft, who set it, and when it fires next (Unix ms; null:
 * never again; a time already past with `lastFailure` at it: a peer's that could not go out then,
 * kept for the next start, SC-3).
 */
export const ScheduleView = Type.Object({
  ...ScheduleDraft.properties,
  id: Type.String(),
  action: Type.String(),
  createdBy: Type.String(),
  /** A peer's (an external MCP client's): the module it was set through, which alone fires it, as the peer (SC-3). */
  module: Type.Optional(Type.String()),
  createdAt: Type.Number(),
  nextAt: Type.Union([Type.Number(), Type.Null()]),
  lastFiredAt: Type.Optional(Type.Number()),
  /** Its latest firing failed for good and did not go out (SC-1): when it was due, when it failed (Unix ms), why. Gone once a firing is delivered. */
  lastFailure: Type.Optional(Type.Object({ scheduledAt: Type.Number(), at: Type.Number(), reason: Type.String() })),
  /** Feature `timers.wake`: schedule is paused and will not fire until resumed. */
  paused: Type.Optional(Type.Boolean()),
  pausedAt: Type.Optional(Type.Number()),
  pauseReason: Type.Optional(TimerPauseReason),
  wakeStanding: Type.Optional(WakeStanding),
});
export type ScheduleView = Static<typeof ScheduleView>;

const TimerChangeTimer = Type.Object({
  kind: Type.Literal('timer'),
  action: Type.Union([
    Type.Literal('added'),
    Type.Literal('paused'),
    Type.Literal('resumed'),
    Type.Literal('cancelled'),
    Type.Literal('fired'),
    Type.Literal('expired'),
  ]),
  timerId: Type.String({ minLength: 1 }),
  sessionKey: Type.String({ minLength: 1 }),
  timer: Type.Optional(ListenTimer),
  ts: Type.Number(),
});

const TimerChangeSchedule = Type.Object({
  kind: Type.Literal('schedule'),
  action: Type.Union([
    Type.Literal('put'),
    Type.Literal('paused'),
    Type.Literal('resumed'),
    Type.Literal('removed'),
    Type.Literal('fired'),
    Type.Literal('updated'),
  ]),
  scheduleId: Type.String({ minLength: 1 }),
  sessionKey: Type.Optional(Type.String({ minLength: 1 })),
  schedule: Type.Optional(ScheduleView),
  ts: Type.Number(),
});

/**
 * Post-commit follow-up timer or schedule lifecycle notification (`KernelContext.timers.onChange`,
 * `timers.changed` host opt-in event; feature `timers.wake`).
 */
export const TimerChangeEvent = Type.Union([TimerChangeTimer, TimerChangeSchedule]);
export type TimerChangeEvent = Static<typeof TimerChangeEvent>;

/**
 * Daemon → host opt-in event (feature `timers.wake`, `HostHello.optIn: ["timers"]`):
 * emitted to the host-role connection whenever a durable follow-up timer or schedule changes state.
 */
export const TimersChanged = Type.Union([
  Type.Object({ v: V, type: Type.Literal('timers.changed'), ...TimerChangeTimer.properties }),
  Type.Object({ v: V, type: Type.Literal('timers.changed'), ...TimerChangeSchedule.properties }),
]);
export type TimersChanged = Static<typeof TimersChanged>;

/** `attention.changed` (`AttentionChanged`): only to a host whose hello asked `optIn: ["attention"]`; `slots.changed` (`SlotsChanged`): only to a host whose hello asked `optIn: ["slots"]`; `timers.changed` (`TimersChanged`): only to a host whose hello asked `optIn: ["timers"]`. */
export const HostEventFrame = Type.Union([InboundFrame, RouteCallout, FrontCallout, ResolveCallout, ReviewCallout, OutboundCallout, ContactCallout, ExternalCallout, RunEnded, AttentionChanged, SlotsChanged, TimersChanged, ResultFrame]);
export type HostEventFrame = Static<typeof HostEventFrame>;

export const HOST_REQUEST_FRAME_TYPES = ['host.hello', 'bindings.put', 'bindings.get', 'run.start', 'run.cancel', 'deliver', 'deliver.update', 'message.ack', 'conversation.create', 'schedule.put', 'schedule.remove', 'schedule.list', 'schedule.pause', 'schedule.resume', 'timers.list', 'timer.pause', 'timer.resume', 'timer.cancel', 'history.read', 'input.verify', 'inbound.read', 'inbound.receipt', 'inbound.ack', 'explain', 'session.prepare', 'inbound.redispatch', 'session.compact', 'session.prewarm', 'test.replay', 'test.fault', 'host.outboundScope', 'backends.list', 'backends.key', 'backends.forget', 'clients.list', 'clients.key', 'blob.stat', 'blob.get', 'blob.put', 'scopes.list', 'scopes.channels', 'overview.read', 'tenant.list', 'tenant.apply', 'tenant.stop', 'tenant.remove', 'host.slots.status'] as const;
export const HOST_EVENT_FRAME_TYPES = ['inbound', 'policy', 'run.ended', 'attention.changed', 'slots.changed', 'timers.changed', 'result'] as const;

// ---- result values --------------------------------------------------------
// The `value` of the `result` frame that answers each host request, and of the
// host's answers to daemon requests. Receivers ignore unknown fields.

const Suspended = Type.Union([Type.Literal('expired'), Type.Literal('host_down')]);

/** The host table as the router holds it. */
export const HostTableState = Type.Object({
  table: BindingTable,
  /** Unix ms it was installed. */
  putAt: Type.Number(),
  active: Type.Boolean(),
  /** Why it is not active. */
  suspended: Type.Optional(Suspended),
});
export type HostTableState = Static<typeof HostTableState>;

/** `host.hello`. */
export const HostHelloResult = Type.Object({
  name: Type.String(),
  /** The daemon's PROTOCOL_VERSION. */
  protocol: Type.Number(),
  /** This connection is the host (push consumer and/or callout answerer). */
  host: Type.Boolean(),
  /** The host table as the router has it. */
  bindings: Type.Object({ version: Type.Union([Type.String(), Type.Null()]), active: Type.Boolean(), suspended: Type.Optional(Suspended) }),
  /** Push consumption: the consumer's acked cursor and the queue head. */
  inbound: Type.Optional(Type.Object({ consumer: Type.String(), acked: Type.Number(), head: Type.Number() })),
  /** The host connection this hello replaced (`takeover: true`). */
  replaced: Type.Optional(Type.Object({ name: Type.String() })),
  /**
   * Capabilities by name, e.g. `session.launch` (callout answers may carry
   * `launch`; `session.prepare`). A daemon without one ignores what it adds, so
   * a host must not rely on a feature this list lacks.
   */
  features: Type.Optional(Type.Array(Type.String())),
  /** The `policy` hooks this connection answers (from the hello's `callouts`). */
  callouts: Type.Optional(Type.Array(Type.String())),
  /** With `outbound.scoped` granted: the scope's revision and how many conversations it has. */
  outboundScope: Type.Optional(Type.Object({ revision: Type.Number(), routes: Type.Number() })),
  /** The hello's `optIn` this connection was granted (empty unless it is the host). */
  optIn: Type.Optional(Type.Array(Type.String())),
  /**
   * The hello's token was a backend key: the backend this connection is (it is not the host), and
   * the key's level. A daemon that does not send `access` has read-write keys only.
   */
  backend: Type.Optional(Type.Object({ id: Type.String(), access: Type.Optional(BackendAccess) })),
  /** The tenant this daemon socket belongs to on a shared host (docs/design/tenants §4.2); absent for the host's own (the default tenant) and a standalone home. */
  tenant: Type.Optional(Type.String()),
});
export type HostHelloResult = Static<typeof HostHelloResult>;

/** `host.outboundScope`: the new scope's revision. */
export const HostOutboundScopeResult = Type.Object({ revision: Type.Number() });
export type HostOutboundScopeResult = Static<typeof HostOutboundScopeResult>;

/** `bindings.put`. The same version and content again is a no-op (`changed: false`). */
export const BindingsPutResult = Type.Object({
  version: Type.String(),
  previous: Type.Optional(Type.String()),
  changed: Type.Boolean(),
  active: Type.Boolean(),
  suspended: Type.Optional(Suspended),
});
export type BindingsPutResult = Static<typeof BindingsPutResult>;

/** `bindings.get`. */
export const BindingsGetResult = Type.Object({
  /** The local config table. */
  config: Type.Union([BindingTable, Type.Null()]),
  host: Type.Union([HostTableState, Type.Null()]),
  hostConnected: Type.Boolean(),
});
export type BindingsGetResult = Static<typeof BindingsGetResult>;

/** `run.start`. */
export const RunStartResult = Type.Object({
  runId: Type.String(),
  sessionKey: Type.String(),
  /** started: this request started it; running: already running (this connection now gets its run.ended too); ended: it ran before. */
  state: Type.Union([Type.Literal('started'), Type.Literal('running'), Type.Literal('ended')]),
  /** How it ended, for `state: "ended"` (its `run.ended` frame is sent again too). */
  ended: Type.Optional(RunEnded),
  /** The run's input (`started`, `running`; feature `run.correlation`). */
  inputId: Type.Optional(Type.String()),
  /** What the run's turn runs with: the agent's defaults with the overrides applied (`started`, `running`; feature `run.overrides`). */
  run: Type.Optional(RunSpec),
  /** The run's wait (`wt_run_<runId>`), when it has one (`upstream`, feature `waits`). */
  wait: Type.Optional(Type.String()),
});
export type RunStartResult = Static<typeof RunStartResult>;

/** `run.cancel` (errors `unknown_run`, `run_ended`). */
export const RunCancelResult = Type.Object({ runId: Type.String(), cancelled: Type.Boolean() });
export type RunCancelResult = Static<typeof RunCancelResult>;

/** `deliver`: the settled delivery record. */
export const DeliverResult = Type.Object({
  /** As the host sent it. */
  operationId: Type.String(),
  sessionKey: Type.String(),
  route: ReplyRoute,
  status: Type.Exclude(OutboundStatus, Type.Literal('held')),
  replyCheck: Type.Optional(ReplyCheck),
  attempts: Type.Number(),
  providerMessageId: Type.Optional(Type.String()),
  /** The platform thread (topic) the message is in, when the channel reports one (`SendResult.providerThreadId`; Lark `thread_id`). */
  providerThreadId: Type.Optional(Type.String()),
  error: Type.Optional(Type.String()),
  /** An earlier `deliver` with this operationId settled it; nothing was sent now. */
  duplicate: Type.Boolean(),
});
export type DeliverResult = Static<typeof DeliverResult>;

/** `deliver.update`. `duplicate`: a final update with this operationId was applied before. */
export const DeliverUpdateResult = Type.Object({
  operationId: Type.String(),
  providerMessageId: Type.String(),
  status: Type.Union([Type.Literal('delivered'), Type.Literal('rejected'), Type.Literal('unknown')]),
  error: Type.Optional(Type.String()),
  duplicate: Type.Boolean(),
});
export type DeliverUpdateResult = Static<typeof DeliverUpdateResult>;

/** `schedule.put`. */
export const SchedulePutResult = Type.Object({ schedule: ScheduleView });
/** `schedule.remove`. */
export const ScheduleRemoveResult = Type.Object({ scheduleId: Type.String(), removed: Type.Boolean() });
/** `schedule.list`. */
export const ScheduleListResult = Type.Object({ schedules: Type.Array(ScheduleView) });
/** `schedule.pause`. */
export const SchedulePauseResult = Type.Object({ schedule: ScheduleView });
export type SchedulePauseResult = Static<typeof SchedulePauseResult>;
/** `schedule.resume`. */
export const ScheduleResumeResult = Type.Object({ schedule: ScheduleView });
export type ScheduleResumeResult = Static<typeof ScheduleResumeResult>;
/** `timers.list`. */
export const TimersListAnswer = Type.Object({ timers: Type.Array(ListenTimer), schedules: Type.Array(ScheduleView) });
export type TimersListAnswer = Static<typeof TimersListAnswer>;
/** `timer.pause`. */
export const TimerPauseResult = Type.Object({ timer: ListenTimer });
export type TimerPauseResult = Static<typeof TimerPauseResult>;
/** `timer.resume`. */
export const TimerResumeResult = Type.Object({ timer: ListenTimer });
export type TimerResumeResult = Static<typeof TimerResumeResult>;
/** `timer.cancel`. */
export const TimerCancelResult = Type.Object({ timer: ListenTimer });
export type TimerCancelResult = Static<typeof TimerCancelResult>;

/** `history.read`: earlier messages, oldest first. */
export const HistoryReadResult = Type.Object({ messages: Type.Array(InboundEnvelope) });

/** `message.ack`. */
export const MessageAckResult = Type.Object({ messageId: Type.String(), state: Type.String() });
export type MessageAckResult = Static<typeof MessageAckResult>;

/** `conversation.create`: the new conversation's id (a route's `conversationId`). */
export const ConversationCreateResult = Type.Object({
  operationId: Type.String(),
  channel: Type.String(),
  account: Type.String(),
  conversationId: Type.String(),
  duplicate: Type.Boolean(),
});
export type ConversationCreateResult = Static<typeof ConversationCreateResult>;

/** What the daemon recorded about one channel message for one receiving account. Never a guess. */
export const VerifiedInput = Type.Object({
  channelRef: Type.String(),
  channel: Type.String(),
  account: Type.String(),
  conversation: Type.Object({ id: Type.String(), kind: ConversationKind, threadId: Type.Optional(Type.String()) }),
  /** The platform author as the channel adapter reported it. */
  author: Type.Object({ channelUserId: Type.String(), displayName: Type.Optional(Type.String()), isBot: Type.Optional(Type.Boolean()) }),
  /** What the adapter could prove about the author. */
  evidence: Evidence,
  /** The principal the identity map stamped (null: unknown sender, or not enough evidence). */
  principal: Type.Union([Type.String(), Type.Null()]),
  labels: Type.Array(Type.String()),
  /** Origin kind the daemon concluded. */
  kind: OriginKind,
  /** The deployment's own echo. */
  self: Type.Optional(Type.Boolean()),
  /** Input id it became (absent for clicks that were commands). */
  inputId: Type.Optional(Type.String()),
  /** Unix ms the daemon received it. */
  receivedAt: Type.Number(),
  /** Unix ms the platform says it was sent. */
  sentAt: Type.Optional(Type.Number()),
});
export type VerifiedInput = Static<typeof VerifiedInput>;

/** `input.verify`. */
export const InputVerifyResult = Type.Object({
  channelRef: Type.String(),
  /** false: the daemon never received it (or it is older than the retention). */
  found: Type.Boolean(),
  /** One per receiving account. */
  records: Type.Array(VerifiedInput),
});
export type InputVerifyResult = Static<typeof InputVerifyResult>;

/** `inbound.read`. Reads never move the cursor. */
export const InboundReadResult = Type.Object({
  items: Type.Array(InboundItem),
  /** The consumer's acked cursor. */
  acked: Type.Number(),
  head: Type.Number(),
});
export type InboundReadResult = Static<typeof InboundReadResult>;

export const InboundReceiptResult = Type.Object({ recorded: Type.Literal(true), inputId: Type.String({ minLength: 1 }) });
export type InboundReceiptResult = Static<typeof InboundReceiptResult>;

/** `inbound.ack`: the consumer's cursor after the ack (it never moves back). */
export const InboundAckResult = Type.Object({ consumer: Type.String(), acked: Type.Number() });
export type InboundAckResult = Static<typeof InboundAckResult>;

/** Who sent through the external MCP endpoint (`EffectExplanation.external`). */
export const ExternalSender = Type.Object({ client: Type.String(), principal: Type.String(), declared: Type.Optional(Type.String()) });
export type ExternalSender = Static<typeof ExternalSender>;

/**
 * `explain` of a side effect: a delivery's operationId (as its `delivery.settled` names it)
 * → the session and turn that made it → that turn's triggering inputs (`explain` each for
 * its routing record and chain).
 */
export const EffectExplanation = Type.Object({
  operationId: Type.String(),
  sessionKey: Type.String(),
  /** Absent for a delivery no turn made (a host `deliver`, a system reply). */
  turnId: Type.Optional(Type.String()),
  inputIds: Type.Array(Type.String()),
  route: ReplyRoute,
  result: OutboundStatus,
  replyCheck: Type.Optional(ReplyCheck),
  providerMessageId: Type.Optional(Type.String()),
  at: Type.Number(),
  /** A send by a client of the external MCP endpoint: which client, the principal it was stamped with, whom it declared it acts for. */
  external: Type.Optional(ExternalSender),
  /** A backend's `deliver`: which backend (its operationId is `backend:<id>:<operationId>`). */
  backend: Type.Optional(Type.String()),
});
export type EffectExplanation = Static<typeof EffectExplanation>;

/** One input on the way from an agent-originated input back to its root (`explain { chain: true }`). */
export const ChainLink = Type.Object({
  inputId: Type.String(),
  /** 0 = the root (a human, host or system input). Absent where the chain is broken. */
  hop: Type.Optional(Type.Integer({ minimum: 0 })),
  /** The session it was delivered to, and its address `<agent>/<sessionKey>` when the agent is known. */
  sessionKey: Type.Optional(Type.String()),
  address: Type.Optional(Type.String()),
  principal: Type.Union([Type.String(), Type.Null()]),
  /** The turn it triggered in that session, if any. */
  turnId: Type.Optional(Type.String()),
  basis: Type.Optional(InputCause.properties.basis),
  /** It was stopped by the loop guard. */
  loopGuard: Type.Optional(LoopGuardTrip),
  /** The root is a task run's input: the run and the host's correlation id. */
  run: Type.Optional(RunOfInput),
});
export type ChainLink = Static<typeof ChainLink>;

/** `explain { chain: true }`: from the input (first) back to the root (last); `end` says why the walk stopped. */
export const ChainExplanation = Type.Object({
  inputId: Type.String(),
  chain: Type.Optional(Type.String()),
  links: Type.Array(ChainLink),
  /** `root`: reached hop 0; `broken`: a `basis: none` link (the sender's turn is unknown); `unknown`: a record is gone (retention, another machine). */
  end: Type.Union([Type.Literal('root'), Type.Literal('broken'), Type.Literal('unknown')]),
});
export type ChainExplanation = Static<typeof ChainExplanation>;

/** `explain`: a routing record (error `unknown_input` when there is none and no delivery has that id), a side effect, or a chain. */
/**
 * `explain` of an archive the host made by itself (INVARIANTS SR-1), by its item id (`out:retention:<key>:<seq>`, as
 * `items.list` names it) or its event id (`retention:<key>:<seq>`): which session, when, by which rule (`reason`) and why,
 * and whether it is still put away (`archivedNow`).
 */
export const RetentionExplanation = Type.Object({
  kind: Type.Literal('archive'),
  sessionKey: Type.String(),
  seq: Type.Number(),
  at: Type.Number(),
  by: Type.String(),
  reason: Type.Union([Type.Literal('dead_at_start'), Type.Literal('ended')]),
  why: Type.Optional(Type.String()),
  archivedNow: Type.Boolean(),
  itemId: Type.String(),
});
export type RetentionExplanation = Static<typeof RetentionExplanation>;

export const ExplainResult = Type.Union([RouteExplanation, EffectExplanation, ChainExplanation, RetentionExplanation]);
export type ExplainResult = Static<typeof ExplainResult>;

/** The host's answer to an `inbound` push: `accepted: true` once durably taken; anything else is retried. */
export const InboundAnswer = Type.Object({ accepted: Type.Boolean() });
export type InboundAnswer = Static<typeof InboundAnswer>;

/**
 * The host's answer to a `route` callout: replaces the rule's `on` / `agent` / `session`.
 * `launch` (feature `session.launch`) applies to the session the input lands in;
 * only with an `on` that targets a session.
 */
export const RouteCalloutAnswer = Type.Object({
  on: BindingAction,
  agent: Type.Optional(Type.String()),
  session: Type.Optional(SessionScope),
  launch: Type.Optional(SessionLaunch),
  /** `false` (feature `callout.history`): this dispatch hands no channel history (IN-9). */
  history: Type.Optional(Type.Boolean()),
});

/** `session.prepare`: the pinned agent and launch (env keys only, never values). */
export const SessionPrepareResult = Type.Object({
  sessionKey: Type.String(),
  agent: Type.String(),
  launch: Type.Object({ cwd: Type.Optional(Type.String()), envKeys: Type.Array(Type.String()) }),
  /** false: the key was already prepared with these values. */
  created: Type.Boolean(),
});
export type SessionPrepareResult = Static<typeof SessionPrepareResult>;
export type RouteCalloutAnswer = Static<typeof RouteCalloutAnswer>;

/** The host's answer to a `resolve` callout: who answers the request. */
export const ResolveCalloutAnswer = Resolver;
export type ResolveCalloutAnswer = Resolver;

/** The host's answer to an `outbound` callout. */
export const OutboundCalloutAnswer = Type.Object({ verdict: Type.Union([Type.Literal('allow'), Type.Literal('deny')]) });
export type OutboundCalloutAnswer = Static<typeof OutboundCalloutAnswer>;


/**
 * The answer of an `outbound.content` / `outbound.scoped` host: `hold` = not sent, the host takes it
 * (settles `held`, final, never retried). `reason` is shown to the agent: it must not carry content.
 */
export const OutboundContentCalloutAnswer = Type.Object({
  verdict: Type.Union([Type.Literal('allow'), Type.Literal('deny'), Type.Literal('hold')]),
  reason: Type.Optional(Type.String()),
});
export type OutboundContentCalloutAnswer = Static<typeof OutboundContentCalloutAnswer>;

/** `inbound.redispatch`: where the item went. `duplicate`: this cursor was redispatched before (nothing was sent now). */
export const InboundRedispatchResult = Type.Object({
  cursor: Type.Number(),
  /** The original input id (as queued; `explain` it to see the redispatch). */
  of: Type.String(),
  /** The redispatched input's id: `<original>~r<cursor>`. */
  inputId: Type.String(),
  sessionKey: Type.String(),
  agent: Type.Optional(Type.String()),
  /** `on: "dispatch"`, or `context` for the deployment's own echo (never a turn). */
  on: Type.Union([Type.Literal('dispatch'), Type.Literal('context')]),
  launch: Type.Optional(Type.Object({ cwd: Type.Optional(Type.String()), envKeys: Type.Array(Type.String()), outcome: Type.String() })),
  /** The lane's disposition (e.g. `started`, `queued`). */
  disposition: Type.Optional(Type.String()),
  at: Type.Number(),
  by: Type.String(),
  duplicate: Type.Boolean(),
  /**
   * With `duplicate`: the first redispatch of this cursor was cut off (the daemon
   * stopped mid-delivery) before its outcome was recorded. The input may or may
   * not have reached the session; it is never sent again (at most once).
   */
  interrupted: Type.Optional(Type.Boolean()),
});
export type InboundRedispatchResult = Static<typeof InboundRedispatchResult>;

/** `session.compact`: the turn it started (none with `duplicate`: that id was taken before). */
export const SessionCompactResult = Type.Object({
  sessionKey: Type.String(),
  inputId: Type.String(),
  turnId: Type.Optional(Type.String()),
  duplicate: Type.Boolean(),
});
export type SessionCompactResult = Static<typeof SessionCompactResult>;

/** `session.prewarm`: `opened` when this request opened the harness (false: it was open already). */
export const SessionPrewarmResult = Type.Object({ sessionKey: Type.String(), opened: Type.Boolean() });
export type SessionPrewarmResult = Static<typeof SessionPrewarmResult>;

/** `test.replay`: the channel message replayed and what the gateway made of each copy. */
export const TestReplayResult = Type.Object({
  inputId: Type.String(),
  /** `channel:<channel>/<message id>` of the replayed message (what `input.verify` takes). */
  channelRef: Type.String(),
  channel: Type.String(),
  account: Type.String(),
  /** One per copy, in order: `duplicate` = the gateway recognised it (nothing new was admitted). */
  results: Type.Array(
    Type.Object({
      action: Type.Union([Type.Literal('accepted'), Type.Literal('duplicate'), Type.Literal('refused')]),
      inputId: Type.Optional(Type.String()),
      error: Type.Optional(Type.String()),
    }),
  ),
});
export type TestReplayResult = Static<typeof TestReplayResult>;

/** `test.fault`: the injections in effect after the action. */
export const TestFaultResult = Type.Object({
  faults: Type.Array(
    Type.Object({
      kind: Type.Literal('drop-response'),
      channel: Type.String(),
      account: Type.Optional(Type.String()),
      conversation: Type.Optional(Type.String()),
      remaining: Type.Number(),
      at: Type.Number(),
    }),
  ),
});
export type TestFaultResult = Static<typeof TestFaultResult>;

/** One backend in `backends.list`. */
export const BackendInfo = Type.Object({
  id: Type.String(),
  /** In the config now. `false`: removed from it, listed because items, a cursor or grants remain under the id. */
  configured: Type.Boolean(),
  note: Type.Optional(Type.String()),
  /** `backends.<id>.history`: it may use `history.read`. */
  history: Type.Boolean(),
  /** Its read-write key, if it has one: `id` is the first 12 hex digits of the key's SHA-256. Never the key. */
  key: Type.Optional(Type.Object({ id: Type.String(), createdAt: Type.Number() })),
  /** Connections authenticated with its read-write key now. */
  connections: Type.Number(),
  /** Its read key (PB-7), only while it has one: the key's id and age, and the connections made with it now. */
  read: Type.Optional(Type.Object({ key: Type.Object({ id: Type.String(), createdAt: Type.Number() }), connections: Type.Number() })),
  /** One of them is pushed its items. */
  push: Type.Boolean(),
  /** Its queue consumer: `backend:<id>`. */
  consumer: Type.String(),
  acked: Type.Number(),
  /** Its items after `acked`. */
  pending: Type.Number(),
  /** Unix ms. */
  oldestPendingAt: Type.Optional(Type.Number()),
  /** Where it may send: destinations registered in the config, and conversations its items came from. */
  routes: Type.Object({ registered: Type.Number(), granted: Type.Number() }),
});
export type BackendInfo = Static<typeof BackendInfo>;

export const BackendsListResult = Type.Object({ backends: Type.Array(BackendInfo) });
export type BackendsListResult = Static<typeof BackendsListResult>;

/** `backends.key`. `key` is in the answer of `issue` and `rotate` only, this once: the daemon keeps its SHA-256. */
export const BackendsKeyResult = Type.Object({
  backend: Type.String(),
  op: Type.Union([Type.Literal('issue'), Type.Literal('rotate'), Type.Literal('revoke')]),
  key: Type.Optional(Type.String()),
  keyId: Type.Optional(Type.String()),
  createdAt: Type.Optional(Type.Number()),
  /** Connections of this backend that were closed (those made with a key of this level). */
  closed: Type.Number(),
  /** The level of the key this acted on. A daemon that does not send it knows read-write keys only. */
  access: Type.Optional(BackendAccess),
});
export type BackendsKeyResult = Static<typeof BackendsKeyResult>;

/** `backends.forget`: how many queue items and conversation grants were removed, and connections closed. */
export const BackendsForgetResult = Type.Object({ backend: Type.String(), items: Type.Number(), routes: Type.Number(), closed: Type.Number() });
export type BackendsForgetResult = Static<typeof BackendsForgetResult>;

/** One scoped client key as `clients.list` shows it: id, keyId (hash prefix), scopes, bounds, timestamps and live connections; never the secret. */
export const ClientKeyInfo = Type.Object({
  id: Type.String(),
  keyId: Type.String(),
  scopes: Type.Array(ClientKeyScope),
  bounds: Type.Optional(ClientKeyBounds),
  label: Type.Optional(Type.String()),
  createdAt: Type.Number(),
  rotatedAt: Type.Optional(Type.Number()),
  connections: Type.Integer({ minimum: 0 }),
});
export type ClientKeyInfo = Static<typeof ClientKeyInfo>;

export const ClientsListResult = Type.Object({ clients: Type.Array(ClientKeyInfo) });
export type ClientsListResult = Static<typeof ClientsListResult>;

/** `clients.key`: `key` is returned ONLY on `issue` and `rotate`, this once; the daemon stores only its SHA-256. */
export const ClientsKeyResult = Type.Object({
  client: Type.String(),
  op: Type.Union([Type.Literal('issue'), Type.Literal('rotate'), Type.Literal('revoke')]),
  key: Type.Optional(Type.String()),
  keyId: Type.Optional(Type.String()),
  scopes: Type.Optional(Type.Array(ClientKeyScope)),
  bounds: Type.Optional(ClientKeyBounds),
  label: Type.Optional(Type.String()),
  createdAt: Type.Optional(Type.Number()),
  rotatedAt: Type.Optional(Type.Number()),
  revoked: Type.Optional(Type.Boolean()),
  /** Live `/ws` connections of this client key that were closed. */
  closed: Type.Integer({ minimum: 0 }),
});
export type ClientsKeyResult = Static<typeof ClientsKeyResult>;

/** `blob.stat`: the blob's size in bytes, or `null` (not held, or not one this key may read). Never the stored mime or name. */
export const HostBlobStatResult = Type.Union([Type.Object({ size: Type.Integer() }), Type.Null()]);
export type HostBlobStatResult = Static<typeof HostBlobStatResult>;

/** `blob.get`: the bytes from `offset` in base64, and the blob's whole `size`. */
export const HostBlobGetResult = Type.Object({ base64: Type.String(), size: Type.Integer(), offset: Type.Integer() });
export type HostBlobGetResult = Static<typeof HostBlobGetResult>;

/** `blob.put`: the stored blob, or (a part that is not the last) how many bytes of the upload arrived. */
export const HostBlobPutResult = Type.Union([
  Type.Object({ ref: Type.String(), size: Type.Integer() }),
  Type.Object({ upload: Type.String(), received: Type.Integer() }),
]);
export type HostBlobPutResult = Static<typeof HostBlobPutResult>;

/** One agent scope returned by `scopes.list` (`id` never contains `/`). */
export const AgentScope = Type.Object({
  id: Type.String({ minLength: 1, maxLength: 128 }),
  name: Type.String({ minLength: 1, maxLength: 80 }),
  agent: Type.String(),
  session: Type.Optional(Type.Object({ machineId: Type.String(), sessionId: Type.String() })),
});
export type AgentScope = Static<typeof AgentScope>;

/** One inbound channel/source feeding an agent scope (`scopes.channels`). */
export const AgentScopeChannel = Type.Object({
  /** Connector / source id (e.g. `agentsio` or the channel id). */
  source: Type.String(),
  /** Stable conversation/channel id within the source; absent means all items of that source. */
  id: Type.Optional(Type.String()),
  channel: Type.Optional(Type.String()),
  account: Type.Optional(Type.String()),
  conversation: Type.Optional(Type.String()),
  conversationKind: Type.Optional(Type.String()),
  provider: Type.Optional(Type.String()),
  webhook: Type.Optional(Type.String()),
  schedule: Type.Optional(Type.String()),
  from: Type.Union([Type.Literal('binding'), Type.Literal('watch')]),
  ruleId: Type.String(),
});
export type AgentScopeChannel = Static<typeof AgentScopeChannel>;

export const ScopesListResult = Type.Object({ scopes: Type.Array(AgentScope) });
export type ScopesListResult = Static<typeof ScopesListResult>;

export const ScopesChannelsResult = Type.Object({
  scope: Type.String(),
  channels: Type.Array(AgentScopeChannel),
});
export type ScopesChannelsResult = Static<typeof ScopesChannelsResult>;

/** Key metadata row in `overview.read` (id, level and connection count only; never secret material). */
export const OverviewBackendKey = Type.Object({
  id: Type.String(),
  level: BackendAccess,
  connections: Type.Integer({ minimum: 0 }),
  createdAt: Type.Optional(Type.Number()),
});
export type OverviewBackendKey = Static<typeof OverviewBackendKey>;

/** Backend entry in `overview.read`. */
export const OverviewBackend = Type.Object({
  id: Type.String(),
  configured: Type.Boolean(),
  note: Type.Optional(Type.String()),
  pending: Type.Integer({ minimum: 0 }),
  keys: Type.Array(OverviewBackendKey),
});
export type OverviewBackend = Static<typeof OverviewBackend>;

/** External client credential metadata in `overview.read` (id, module/level, connection count; never token value). */
export const OverviewExternalClient = Type.Object({
  module: Type.String(),
  id: Type.String(),
  level: Type.String(),
  connections: Type.Integer({ minimum: 0 }),
});
export type OverviewExternalClient = Static<typeof OverviewExternalClient>;

/** `overview.read` answer: read-only snapshot of agents/channels, bindings, watches, and key metadata. */
export const OverviewReadResult = Type.Object({
  agents: Type.Array(
    Type.Object({
      scope: AgentScope,
      channels: Type.Array(AgentScopeChannel),
    }),
  ),
  bindings: BindingsGetResult,
  watches: Type.Array(Watch),
  backends: Type.Array(OverviewBackend),
  externalClients: Type.Array(OverviewExternalClient),
});
export type OverviewReadResult = Static<typeof OverviewReadResult>;

/** A tenant as `tenant.list` shows it: never a secret, a path or a channel's settings. */
export const TenantView = Type.Object({
  /** `""`: the default tenant (the host's own home). */
  name: Type.String(),
  title: Type.Optional(Type.String()),
  state: Type.Union([Type.Literal('running'), Type.Literal('stopped'), Type.Literal('failed')]),
  /** `failed`: why (a config error, a start that threw). */
  reason: Type.Optional(Type.String()),
  /** In `tenants.local`: trusted like the operator (TN-3 lifted). */
  local: Type.Boolean(),
  /** How many owners its config names. */
  owners: Type.Number(),
  /** Its channels as `<type> (<account>)`; one refused for its platform account says so (TN-6). */
  channels: Type.Array(Type.String()),
});
export type TenantView = Static<typeof TenantView>;
export const TenantListResult = Type.Object({ tenants: Type.Array(TenantView) });
export type TenantListResult = Static<typeof TenantListResult>;
/** `tenant.apply` / `tenant.stop`: the tenant now, and what was done. */
export const TenantApplyResult = Type.Object({
  tenant: TenantView,
  action: Type.Union([Type.Literal('started'), Type.Literal('restarted'), Type.Literal('channels'), Type.Literal('stopped'), Type.Literal('unchanged')]),
});
export type TenantApplyResult = Static<typeof TenantApplyResult>;
export const TenantRemoveResult = Type.Object({ name: Type.String(), removed: Type.Union([Type.Literal('moved'), Type.Literal('purged')]), to: Type.Optional(Type.String()) });
export type TenantRemoveResult = Static<typeof TenantRemoveResult>;

/** Result value schema per host request type. */
export const HOST_RESULT_VALUES = {
  'host.hello': HostHelloResult,
  'bindings.put': BindingsPutResult,
  'bindings.get': BindingsGetResult,
  'run.start': RunStartResult,
  'run.cancel': RunCancelResult,
  deliver: DeliverResult,
  'deliver.update': DeliverUpdateResult,
  'message.ack': MessageAckResult,
  'schedule.put': SchedulePutResult,
  'schedule.remove': ScheduleRemoveResult,
  'schedule.list': ScheduleListResult,
  'schedule.pause': SchedulePauseResult,
  'schedule.resume': ScheduleResumeResult,
  'timers.list': TimersListAnswer,
  'timer.pause': TimerPauseResult,
  'timer.resume': TimerResumeResult,
  'timer.cancel': TimerCancelResult,
  'history.read': HistoryReadResult,
  'conversation.create': ConversationCreateResult,
  'input.verify': InputVerifyResult,
  'inbound.read': InboundReadResult,
  'inbound.receipt': InboundReceiptResult,
  'inbound.ack': InboundAckResult,
  explain: ExplainResult,
  'session.prepare': SessionPrepareResult,
  'inbound.redispatch': InboundRedispatchResult,
  'session.compact': SessionCompactResult,
  'session.prewarm': SessionPrewarmResult,
  'test.replay': TestReplayResult,
  'test.fault': TestFaultResult,
  'host.outboundScope': HostOutboundScopeResult,
  'backends.list': BackendsListResult,
  'backends.key': BackendsKeyResult,
  'backends.forget': BackendsForgetResult,
  'clients.list': ClientsListResult,
  'clients.key': ClientsKeyResult,
  'blob.stat': HostBlobStatResult,
  'blob.get': HostBlobGetResult,
  'blob.put': HostBlobPutResult,
  'scopes.list': ScopesListResult,
  'scopes.channels': ScopesChannelsResult,
  'overview.read': OverviewReadResult,
  'tenant.list': TenantListResult,
  'tenant.apply': TenantApplyResult,
  'tenant.stop': TenantApplyResult,
  'tenant.remove': TenantRemoveResult,
  'host.slots.status': HostSlotsStatus,
} as const satisfies Record<(typeof HOST_REQUEST_FRAME_TYPES)[number], TSchema>;
