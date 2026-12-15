import { Type, type Static } from '@sinclair/typebox';
import { SessionTaskCounts } from './task-runs.js';
import { SESSION_HISTORY_LIMIT_MAX } from './constants.js';
import { Attention } from './attention.js';
import { ExecAgentTools } from './agent-tools.js';
import { SessionDiffFileAnswer, SessionItemDiffAnswer, WORKSPACE_LIMITS } from './workspace-files.js';
import { ITEM_FULL_LIMITS, ItemFullPart, SessionItemFullAnswer } from './item-full.js';
import { ITEM_CHILDREN_LIMITS, SessionItemChildrenAnswer } from './item-children.js';
import {
  GitDiffScope,
  SessionFsFindAnswer,
  SessionFsListAnswer,
  SessionFsReadAnswer,
  SessionGitDiffAnswer,
  SessionGitStatusAnswer,
} from './workspace-fs.js';
import { ContentBlock, V } from './common.js';
import { InputMode } from './commands.js';
import { CatalogProvider, RunAliases } from './run.js';
import { HarnessSettingsQueryFields, SettingsDefaultsSetFields } from './harness-settings.js';
import { PresetsRemoveFields, PresetsSaveFields } from './presets.js';
import { RunEnv, RunSettings } from './run.js';
import { ContextUsage, Level, ObservePane, SessionEvent, Tier } from './events.js';
import {
  AppointedDecisionsListQueryFields,
  AppointmentDraft,
  Decision,
  RequestOverturnArgsFields,
} from './requests.js';
import {
  RulesAddArgsFields,
  RulesListArgsFields,
  RulesRemoveArgsFields,
  RulesSetEnabledArgsFields,
  RulesTestArgsFields,
} from './rules.js';
import { SessionReadFields } from './refs.js';
import { CONNECTION_FRAME_TYPES, METHODS, MethodEntry, type MethodName } from './methods.js';
import {
  CallerLimits,
  ListenAddFields,
  ListenConsentFields,
  ListenHoldFields,
  ListenListFields,
  ListenNextFields,
  ListenSummaryFields,
  ListenStopFields,
  ListenTimerAddFields,
  ListenTimerCancelFields,
  ListenTimerListFields,
  ListenTimerPauseFields,
  ListenTimerResumeFields,
  SessionAskFields,
  SessionTellFields,
  SessionRetireFields,
  SessionRoleHandoverFields,
  DeliveryStatus,
} from './reach.js';
import { ResultFrame } from './wire.js';
import { DispatchedQueryFields } from './dispatch.js';
import { DeliveriesListQueryFields } from './deliveries.js';
import { ItemsListQueryFields } from './items.js';
import {
  HarnessOptions,
  ExecObservedChild,
  ExecUpdateProgress,
  ExecutorUpdatePolicy,
  ExecutorUpdateState,
  ExecutorVersionRelation,
} from './exec-wire.js';
export { ExecutorUpdatePolicy, ExecutorUpdateState, ExecutorVersionRelation };
import { StartupProgress } from './slots.js';
import { WaitAddFields } from './wait.js';
import { WatchFilter, WatchMode, WatchSource, WatchSourceKind } from './watch.js';

/*
 * Local client protocol: JSONL over a Unix socket, one frame per line (the same
 * codec as the adapter bridges: `encodeFrame` / `FrameDecoder`). It makes a
 * terminal, a web backend or a script a first-class end of a session.
 *
 * `ClientCommand` is the protocol
 * `Command` with every `origin` left out: the server stamps the connection's
 * principal, and any `origin` a client sends is ignored. So a full `Command`
 * is also a valid `ClientCommand`.
 */

/** What a client may say as input; the server fills origin, replyRoute and a fresh inputId if absent. */
export const ClientInput = Type.Object({
  inputId: Type.Optional(Type.String()),
  content: Type.Array(ContentBlock),
  channelContext: Type.Optional(Type.Record(Type.String(), Type.Union([Type.String(), Type.Number(), Type.Boolean()]))),
});
export type ClientInput = Static<typeof ClientInput>;

export const ClientCommand = Type.Union([
  Type.Object({
    type: Type.Literal('input'),
    sessionKey: Type.String(),
    input: ClientInput,
    mode: InputMode,
    expectedTurnId: Type.Optional(Type.String()),
  }),
  Type.Object({ type: Type.Literal('interrupt'), sessionKey: Type.String(), turnId: Type.Optional(Type.String()), cancelQueue: Type.Optional(Type.Boolean()) }),
  // Variant 1: Answer a request (`decision` REQUIRED — keeps `ClientCommand` open so full `Command`
  // with `origin` stays valid; `passOn` is disallowed on Variant 1 and rejected in `Gateway.command`).
  Type.Object({
    type: Type.Literal('resolve'),
    sessionKey: Type.String({ minLength: 1 }),
    requestId: Type.String({ minLength: 1 }),
    /** Bind a reply to the turn that asked, when the caller has its id. */
    expectedTurnId: Type.Optional(Type.String({ minLength: 1 })),
    decision: Decision,
    note: Type.Optional(Type.String({ maxLength: 1000 })),
    /** Host connections only: answer as this principal (checked against a `human` resolver's principals; recorded with `via`). */
    onBehalfOf: Type.Optional(Type.String()),
  }),
  // Variant 2: Pass on a rule-delegated request (session callers ONLY; `decision` & `onBehalfOf` disallowed).
  Type.Object(
    {
      type: Type.Literal('resolve'),
      sessionKey: Type.String({ minLength: 1 }),
      requestId: Type.String({ minLength: 1 }),
      expectedTurnId: Type.Optional(Type.String({ minLength: 1 })),
      passOn: Type.Literal(true),
      note: Type.Optional(Type.String({ maxLength: 1000 })),
    },
    { additionalProperties: false },
  ),
  Type.Object({
    type: Type.Literal('control'),
    sessionKey: Type.String(),
    op: Type.Union([Type.Literal('set_model'), Type.Literal('set_effort'), Type.Literal('reset'), Type.Literal('resume_interrupted')]),
    arg: Type.Optional(Type.String()),
  }),
  /**
   * Live events follow as `event` frames; `fromSeq` replays `seq > fromSeq` first. Omitted,
   * behind what the log retains, or ahead of its head (the log was rebuilt): a snapshot first.
   */
  Type.Object({
    type: Type.Literal('subscribe'),
    sessionKey: Type.String(),
    fromSeq: Type.Optional(Type.Number()),
    tier: Tier,
    filter: Type.Optional(Type.Object({ minLevel: Type.Optional(Level), optOut: Type.Optional(Type.Array(Type.String())) })),
    /** True when the calling process is actively blocking on this session's turn (suppresses owner inbox/channel rules while connected). */
    callerWaits: Type.Optional(Type.Boolean()),
  }),
  Type.Object({ type: Type.Literal('unsubscribe'), sessionKey: Type.String() }),
]);
export type ClientCommand = Static<typeof ClientCommand>;

/**
 * A watch as a client (or config file) asks for it: a `Watch` without `createdBy`
 * and `createdAt`, which the server stamps from the connection's principal. An
 * absent `id` gets a fresh one; an existing `id` replaces that watch.
 */
export const WatchDraft = Type.Object({
  id: Type.Optional(Type.String()),
  source: WatchSource,
  filter: Type.Optional(WatchFilter),
  target: Type.Object({ sessionKey: Type.String() }),
  mode: WatchMode,
  digest: Type.Optional(Type.Object({ everyMs: Type.Number(), maxItems: Type.Optional(Type.Number()) })),
  /** Automatically remove atomically after the first successful delivery. */
  once: Type.Optional(Type.Boolean()),
  /** Relative lifetime in ms; converted to canonical `expiresAt = now + ttlMs` when stored. */
  ttlMs: Type.Optional(Type.Number()),
  expiresAt: Type.Optional(Type.Number()),
  note: Type.Optional(Type.String()),
});
export type WatchDraft = Static<typeof WatchDraft>;

/**
 * The client's id for one command (feature `client.opId`, INVARIANTS PR-3), unique per principal
 * (a UUID): on an `input` or `interrupt` command frame, `topic.switch` and `watch.add`. The daemon
 * keeps what the frame answered, in the same transaction as the event that decided it, and
 * answers the same `opId` again (also after a restart) with that answer and `replayed: true`,
 * without acting again; a rejection is kept too. The same `opId` on another frame type or another
 * session (a `topic.switch`'s conversation, a watch's target) is refused `op_id_conflict`. An
 * interrupt without `turnId` acts on the turn it resolved the first time, never on a later one.
 * On any other frame or command it is an unknown field (none of those act twice).
 */
export const OpId = Type.String({ minLength: 1, maxLength: 256 });

const TopicSwitchBase = {
  v: V,
  type: Type.Literal('topic.switch'),
  id: Type.String(),
  /** Route key of the conversation. */
  conversation: Type.String(),
  opId: Type.Optional(OpId),
};

/**
 * Make a topic current: an existing one (`topicId`, parked or current) or a new
 * one (`new`); a frame naming both is refused (`invalid_frame`). Checked by
 * `Policy.control` like `reset`. Host connections may send it too. Value:
 * `TopicSwitchResult`; errors `unknown_topic`, `unknown_conversation`.
 */
export const TopicSwitchFrame = Type.Union([
  Type.Object({ ...TopicSwitchBase, topicId: Type.String() }),
  Type.Object({ ...TopicSwitchBase, new: Type.Object({ title: Type.Optional(Type.String()) }) }),
]);
export type TopicSwitchFrame = Static<typeof TopicSwitchFrame>;

export { SESSION_HISTORY_LIMIT_DEFAULT, SESSION_HISTORY_LIMIT_MAX } from './constants.js';

/**
 * Page backwards through a session's durable event log (feature `session.history`, docs/HOSTS.md
 * §4.31): durable events with `seq < before` (default: from the head), oldest first, at most
 * `limit` (default 200, max 500), filtered by `tier` (default `full`, never `internal`).
 * Value: `SessionHistoryAnswer`.
 */
export const SessionHistoryFrame = Type.Object({
  v: V,
  type: Type.Literal('session.history'),
  id: Type.String(),
  sessionKey: Type.String(),
  before: Type.Optional(Type.Integer({ minimum: 0 })),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: SESSION_HISTORY_LIMIT_MAX })),
  tier: Type.Optional(Tier),
  /** Only an explicit `full` client request can ask for `verifiedReadyBefore`. */
  verifyReadiness: Type.Optional(Type.Boolean()),
});
export type SessionHistoryFrame = Static<typeof SessionHistoryFrame>;
export type SessionHistoryQuery = Omit<SessionHistoryFrame, 'v' | 'type' | 'id'>;

/** One backward page of durable events (without sessionKey; used by `KernelContext.historyExternal`). */
export const SessionHistoryPage = Type.Object(
  {
    events: Type.Array(SessionEvent),
    /** Highest eligible `seq` not sent (next page: `before = from + 1`); absent when `more` is false. */
    from: Type.Optional(Type.Integer({ minimum: 1 })),
    more: Type.Boolean(),
  },
  { additionalProperties: true },
);
export type SessionHistoryPage = Static<typeof SessionHistoryPage>;

/** `session.history`'s answer (feature `session.history`, docs/HOSTS.md §4.31). */
export const SessionHistoryAnswer = Type.Object(
  {
    sessionKey: Type.String(),
    ...SessionHistoryPage.properties,
    /** Visible input.consumed seqs on this page immediately after a verified internal ready for the preceding pane binding. */
    verifiedReadyBefore: Type.Optional(Type.Array(Type.Integer({ minimum: 3 }), { minItems: 1, maxItems: SESSION_HISTORY_LIMIT_MAX, uniqueItems: true })),
  },
  { additionalProperties: true },
);
export type SessionHistoryAnswer = Static<typeof SessionHistoryAnswer>;

/**
 * What `session.create` takes besides its envelope (`SessionCreateArgs`; the same as
 * `KernelContext.sessions.create`). A model name is `preset:<name>`, `instance:<name>` (on another
 * machine `instance:<target>`, that machine's own instance), `id:<model id>` (passed to the harness
 * as is), or a bare name (a preset, else an instance).
 */
const SessionCreateFields = {
  /** A configured interactive agent; absent: the default agent. */
  agent: Type.Optional(Type.String({ minLength: 1 })),
  /** `local` (this machine) or an approved executor machine's name; absent: the agent's configured place. */
  machine: Type.Optional(Type.String({ minLength: 1 })),
  /** The working directory there (`~` is that machine's home); absent: the agent's, else the machine's default. */
  cwd: Type.Optional(Type.String({ minLength: 1 })),
  /** The instance to drive there (on another machine: its executor's instance, a `target`); absent: of the model's kind, else the agent's. */
  harness: Type.Optional(Type.String({ minLength: 1 })),
  /** A model name (see above). */
  model: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
  effort: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
  /**
   * Feature `session.create.aliases`: the models the harness uses inside the session for its own
   * roles, by role (`RunAliases`): Claude Code's `subagent` (`CLAUDE_CODE_SUBAGENT_MODEL`) and what
   * its aliases `opus`, `sonnet`, `haiku`, … resolve to (`ANTHROPIC_DEFAULT_<ALIAS>_MODEL`), over
   * what the model's catalog entry and the instance set. A model id each, passed as is; a harness
   * that has no such roles (`runAliasEnv`) refuses them, and a caller that is not the owner names
   * only what it could name as `id:<model id>`.
   */
  aliases: Type.Optional(RunAliases),
  /**
   * Feature `session.create.settings`: the harness's own settings for this session, by the dotted keys
   * of its settings file (`harness.settings` lists them), over the defaults saved for it
   * (`settings.defaults`: all machines, the machine, the provider on the machine). Only the owner
   * sets them; any key, the config directory, hooks and permissions too.
   */
  settings: Type.Optional(RunSettings),
  /** The same for environment variables: a value, or `{secret}`: a name in the secret store of the machine that runs it. */
  env: Type.Optional(RunEnv),
  /**
   * Feature `session.create.provider` (decision 84): the provider the harness starts with, by the id its
   * machine reports (`providers`): exactly that config home and its settings file, Codex profile or model
   * provider. The owner's alone; its saved defaults are the provider's (`settings.defaults` scope).
   */
  provider: Type.Optional(Type.String({ minLength: 1, maxLength: 1024 })),
  /**
   * Feature `session.create.preset`: a saved preset (`presets`) by its name, for the create's machine
   * (that machine's first, else the all-machines one): it fills each of `model`, `harness`, `provider`,
   * `effort`, `aliases` the create does not give, and its `settings` and `env` lie under the create's
   * own, key by key. The owner's alone; an unknown name is refused (`preset_unknown`). Absent, from
   * the owner (no client key) with no `harness`, `provider` or `model` either: the default preset
   * (feature `session.create.preset.default`; that machine's default, else the all-machines one), when
   * one is saved.
   */
  preset: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
  /** Shown with the session (`session.placed.title`). */
  title: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
  /**
   * The new session's key (any key but a task run's `run:…`, the same keys `session.prepare` and an
   * input may open); absent: minted, `s:<agent>:<12 base32>`. A key that is already a session is
   * refused `session_exists` (`detail.sessionKey`), unless the same `opId` comes again.
   */
  sessionKey: Type.Optional(Type.String({ minLength: 1 })),
  /** The first message, sent through the normal input path once the session is created. */
  input: Type.Optional(Type.Object({ content: Type.Array(ContentBlock, { minItems: 1 }) })),
  /**
   * Feature `session.pane` (docs/design/session-placement §5.3): `true` run the harness's own
   * terminal UI in a new herdr tab on that machine when it can host one, else headless with
   * `paneSkipped`; `"required"` in a new tab or refused (`herdr_unavailable`, `pane_unsupported`);
   * `false`: headless; absent: the machine's `pane.default` for a client that `declares`
   * `session.pane`, else headless. The first message is the terminal UI's initial prompt.
   */
  pane: Type.Optional(Type.Union([Type.Boolean(), Type.Literal('required')])),
  /** Select a herdr session on the executor when hosting in a pane. Does not request a pane. */
  paneServer: Type.Optional(Type.String({ minLength: 1, maxLength: 128, pattern: '^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$' })),
  /**
   * What this client reads in the answer (feature `session.pane`, step 1b): `session.pane` (it reads
   * `hosting`, `paneStart`, `paneSkipped` and a read-only session's reason) makes a create that names
   * a `machine` and says no `pane` take that machine's `pane.default` (`pane` acts as `true`,
   * `headless` as `false`; the built-in default is `headless`). A client that does not say it, a
   * create without `machine`, and a `KernelContext` call without `pane` run headless and get none
   * of the new fields. A default never fails a create.
   */
  declares: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 64 }), { maxItems: 16 })),
  /** Session key of the dispatcher creating this session (feature `dispatches`, EX-9). */
  dispatchedBy: Type.Optional(Type.String()),
  /**
   * Feature `session.create.dispatcher` (decision 86): who dispatched this session, as the caller knows it,
   * for a caller that does not know the agents-io key (a scheduler that recorded the session that asked
   * it): an agents-io `session` key, or the harness's own session id (`nativeId`, e.g. a Claude Code
   * session id) and/or the terminal pane it runs in (`pane`, with `machine`). agents-io resolves it to one
   * session it knows and records it as this session's dispatcher, so its upstream is
   * `{ kind: "agent", sessionKey, basis: "dispatch" }`. Unknown, ambiguous or not the caller's to name
   * (EX-9): nothing is recorded and the create goes on as without it; `SessionCreateAnswer.dispatcher`
   * says which. Only a session the create makes is attributed, never one that already was.
   */
  dispatcher: Type.Optional(
    Type.Object(
      {
        session: Type.Optional(Type.String({ minLength: 1, maxLength: 512 })),
        nativeId: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
        pane: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
        machine: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
      },
      { additionalProperties: false },
    ),
  ),
  /** True when the calling process is actively waiting on the created turn on this connection (suppresses owner inbox/channel rules while connected). */
  callerWaits: Type.Optional(Type.Boolean()),
};

/** Module sessions.fork: begin a separate conversation before a prompt or after an answer. */
export interface SessionForkArgs {
  sessionKey: string;
  opId: string;
  seq: number;
  mode: 'edit' | 'after';
  text: string;
  attachments?: boolean;
  harness?: string;
  provider?: string;
  model?: string;
  effort?: string;
  pane?: boolean;
  title?: string;
}
export type SessionForkAnswer = SessionCreateAnswer & {
  from: string; seq: number; mode: 'edit' | 'after'; turns: number; shortened: boolean; attachments: number;
};

/** `session.continue`'s arguments (`KernelContext.sessions.continue`, feature `session.continue`). */
export const SessionContinueArgs = Type.Object({
  sessionKey: Type.String({ minLength: 1 }),
  opId: Type.String({ minLength: 1, maxLength: 256 }),
  harness: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
  provider: Type.Optional(Type.String({ minLength: 1, maxLength: 512 })),
  model: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
  effort: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
  pane: Type.Optional(Type.Boolean()),
  /** Only true ends and archives the original, including when a role moves. */
  retire: Type.Optional(Type.Boolean()),
  /** `false`: never resume the old conversation (a new one with the brief, as for another harness kind). */
  resume: Type.Optional(Type.Boolean()),
  title: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
});
export type SessionContinueArgs = Static<typeof SessionContinueArgs>;

/** `session.continue`'s answer: `session.create`'s for the new session, and what was done with the old one. */
export interface SessionContinueAnswer {
  sessionKey: string;
  from: string;
  machine: string;
  cwd?: string;
  /** The brief given as the first message: how many of the old session's turns it covers; `read: false` when it could not be read. */
  brief: { turns: number; read: boolean };
  /**
   * `true`: the new session resumes the old session's own conversation under the other provider of the same
   * harness kind (no brief was sent; its transcript is copied into the other provider's home on the machine
   * when it opens). `false` with `notResumed`: why it did not (a new conversation with the brief).
   */
  resumed: boolean;
  notResumed?: { code: string; message: string };
  role?: string;
  handedOver?: boolean;
  retired: boolean;
  [k: string]: unknown;
}

/** `session.create`'s arguments (`KernelContext.sessions.create`). */
export const SessionCreateArgs = Type.Object(SessionCreateFields);
export type SessionCreateArgs = Static<typeof SessionCreateArgs>;

/** What `models` asks (all optional): one machine's names, of one harness kind, for one session. */
const ModelsQueryFields = {
  machine: Type.Optional(Type.String({ minLength: 1 })),
  kind: Type.Optional(Type.String({ minLength: 1 })),
  sessionKey: Type.Optional(Type.String()),
};
export const ModelsQuery = Type.Object(ModelsQueryFields);
export type ModelsQuery = Static<typeof ModelsQuery>;

/**
 * What `session.config.set` changes (feature `session.config`): a value sets it, `null` goes back to
 * the agent's own, a key not given stays. `model` is a model name as `session.create` takes it
 * (`preset:`, `instance:`, `id:`, bare), resolved on the session's machine now: a wrong one is
 * refused now, not at the next turn. `newContext`: a name of another harness kind is taken, on a new
 * native session of that kind (else `model_other_harness`).
 */
const SessionConfigSetFields = {
  /** This session's Claude Code gateway window. Null restores the inherited value. */
  contextWindow: Type.Optional(Type.Union([Type.Integer({ minimum: 1, maximum: 100_000_000 }), Type.Null()])),
  model: Type.Optional(Type.Union([Type.String({ minLength: 1, maxLength: 256 }), Type.Null()])),
  effort: Type.Optional(Type.Union([Type.String({ minLength: 1, maxLength: 64 }), Type.Null()])),
  mode: Type.Optional(Type.Union([Type.Literal('default'), Type.Literal('plan')])),
  newContext: Type.Optional(Type.Boolean()),
};
export const SessionConfigSet = Type.Object(SessionConfigSetFields);
export type SessionConfigSet = Static<typeof SessionConfigSet>;

/**
 * What `sessions.past` asks (feature `sessions.past`, docs/HOSTS.md §4.23), all optional filters:
 * `machine` (a name; absent: every machine), `cwd` (a directory there, `~` for the home; `under`:
 * its subdirectories too), `agent` (its hosted sessions, and the native sessions of its harness
 * kind in its directory on its machine), `kind` (a harness kind), `limit` (1-100, default 30) and
 * `before` (the `next` of the page before).
 */
/**
 * Which sessions a listing gives by whether they are archived (feature `session.archive`,
 * docs/HOSTS.md §4.25): `exclude` (not the archived ones), `only` (only them), `include` (all, each
 * archived one marked). The `sessions` frame's default is `exclude`; `sessions.past`'s `include`.
 */
export const ArchivedFilter = Type.Union([Type.Literal('exclude'), Type.Literal('only'), Type.Literal('include')]);
export type ArchivedFilter = Static<typeof ArchivedFilter>;

const SessionsPastFields = {
  machine: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
  cwd: Type.Optional(Type.String({ minLength: 1, maxLength: 4096 })),
  under: Type.Optional(Type.Boolean()),
  agent: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
  kind: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
  before: Type.Optional(Type.String({ minLength: 1, maxLength: 2048 })),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: 100 })),
  /**
   * Feature `session.archive`: the hosted sessions put away (`ArchivedFilter`); absent: `include`,
   * each archived one marked `archived: true` (history is history). `only` lists no native session
   * (only a hosted one is archived).
   */
  archived: Type.Optional(ArchivedFilter),
  /**
   * What this client reads in the answer (feature `session.rename`, INVARIANTS SI-2): naming
   * `session.rename` lets `PastSession.titleSource` report `"explicit"` for a session renamed via
   * `session.rename`; without it, an explicit rename carries its `title` with `titleSource: "session"`.
   */
  declares: Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 64 }), { maxItems: 16 })),
  /** Feature `dispatches` (EX-9): include harness-spawned subagent children (default false — omitted). */
  includeChildren: Type.Optional(Type.Boolean()),
};
export const SessionsPastQuery = Type.Object(SessionsPastFields);
export type SessionsPastQuery = Static<typeof SessionsPastQuery>;

/**
 * A machine set into maintenance (`machine.state.set`): why, until when it is expected back (epoch ms, optional), who
 * set it (`owner`, or the session key of the agent that did) and when. Kept across restarts until `aio machine up`,
 * or until the machine is connected again after `until`.
 */
export const MachineMaintenance = Type.Object(
  {
    why: Type.String({ minLength: 1, maxLength: 500 }),
    until: Type.Optional(Type.Number()),
    by: Type.String({ minLength: 1 }),
    at: Type.Number(),
  },
  { additionalProperties: true },
);
export type MachineMaintenance = Static<typeof MachineMaintenance>;

/** `machine.state.set`'s fields. */
export const MachineStateSetFields = {
  machine: Type.String({ minLength: 1, maxLength: 128 }),
  state: Type.Union([Type.Literal('maintenance'), Type.Literal('ready')]),
  why: Type.Optional(Type.String({ minLength: 1, maxLength: 500 })),
  until: Type.Optional(Type.Number()),
};
export const MachineStateSetRequest = Type.Object(MachineStateSetFields, { additionalProperties: false });
export type MachineStateSetRequest = Static<typeof MachineStateSetRequest>;

/** `machine.state.set`'s answer: the machine's state now; `changed` false when it already was so. */
export const MachineStateSetAnswer = Type.Object(
  {
    machine: Type.String(),
    state: Type.Union([Type.Literal('ready'), Type.Literal('away'), Type.Literal('maintenance')]),
    maintenance: Type.Optional(MachineMaintenance),
    changed: Type.Boolean(),
  },
  { additionalProperties: true },
);
export type MachineStateSetAnswer = Static<typeof MachineStateSetAnswer>;

/** Client → server. Every request carries `id`; the server answers with a `result` frame of the same id. */
export const ClientFrame = Type.Union([
  /** `opId`: honoured on `input` and `interrupt` commands (`OpId`). */
  Type.Object({ v: V, type: Type.Literal('command'), id: Type.String(), command: ClientCommand, opId: Type.Optional(OpId) }),
  /**
   * Value: `SessionInfo[]`. `archived` (feature `session.archive`, `ArchivedFilter`): absent or
   * `exclude` leaves out the sessions put away (`session.archive`), `only` lists only them,
   * `include` all; an archived one has `archivedAt`. A daemon without the feature ignores it and lists all.
   * `includeChildren` (feature `dispatches`, EX-9): absent or `false` leaves out harness-spawned subagents.
   */
  Type.Object({ v: V, type: Type.Literal('sessions'), id: Type.String(), archived: Type.Optional(ArchivedFilter), includeChildren: Type.Optional(Type.Boolean()) }),
  /**
   * What this daemon speaks (docs/HOSTS.md §4.18). Value: `ClientFeatures`, the kernel's features
   * and the running modules' as `host.hello` lists them; a client checks a feature here before using
   * it. An older daemon answers `invalid_frame`: the client takes that as none of them.
   */
  Type.Object({ v: V, type: Type.Literal('client.features'), id: Type.String() }),
  /**
   * The machines a session can run on (feature `session.placement`, docs/HOSTS.md §4.19). Value:
   * `MachinesAnswer`: `local` first, then each approved executor machine with its kinds, default
   * directory and the terminal agents it sees. Owner and host connections; a backend key `forbidden`.
   */
  Type.Object({ v: V, type: Type.Literal('machines'), id: Type.String() }),
  /**
   * How the host keeps itself (feature `host.status`, INVARIANTS SR-1). Value: `HostStatusAnswer`: what it archives by
   * itself (`sessionRetention`) and what its last sweep did. Owner and host connections; a backend key `forbidden`.
   */
  Type.Object({ v: V, type: Type.Literal('status'), id: Type.String() }),
  /**
   * Put a machine into maintenance or take it out (feature `machine.state`): `state: "maintenance"` with `why`
   * (and `until`, epoch ms, when it is expected back), `state: "ready"` to end it. Value: `MachineStateSetAnswer`.
   * The owner (never through a link) and the owner's agent sessions (`aio machine down|up`); a change is a `machine`
   * event routed by the IO rules (default `default:machine-maintenance`).
   */
  Type.Object({ v: V, type: Type.Literal('machine.state.set'), id: Type.String(), ...MachineStateSetFields }, { additionalProperties: false }),
  /**
   * Create a session on a machine, in a directory, with a model name and its first message
   * (feature `session.create.place`, docs/HOSTS.md §4.20; INVARIANTS PL-3, PL-5). Every field but
   * `opId` is optional: the default agent, its configured place, its directory, its model. Each
   * value is checked, in this order, before anything is written: `no_agent`, `machine_unknown`,
   * `machine_away`, `cwd_refused`, `harness_unavailable`, `model_unknown`, `model_unavailable`,
   * then `session_exists` for a given `sessionKey`, and with `pane: "required"` `pane_unsupported`,
   * `herdr_unavailable` (feature `session.pane`, §4.21) (the error's `detail` names the value and what
   * there is instead). `opId` (`OpId`, required): the same `opId` again answers the kept answer,
   * so a retried create never makes two sessions. Value: `SessionCreateAnswer`. Owner connections
   * place anywhere; a host connection as the agent's `sessionParams` grants: `machines` (absent:
   * this machine only, in `cwdRoots`), `models` (absent: no `model`, `effort` or `harness`), else
   * `launch_not_allowed` (`detail.fields`, `detail.machine`); a backend key `forbidden`.
   */
  Type.Object({ v: V, type: Type.Literal('session.create'), id: Type.String(), opId: OpId, ...SessionCreateFields }),
  /**
   * The model names a machine knows (feature `models`, docs/HOSTS.md §4.20, §4.24): from agents-io's
   * own config (presets, harness instances; `id:<model id>` is free and not listed), then from that
   * machine's model resolver when it has one (`source: "catalog"`: this daemon's `models` section for
   * `local`, the executor's for another machine). `machine` absent: `local`, or the session's
   * machine with `sessionKey`. Value: `ModelsAnswer`.
   */
  Type.Object({ v: V, type: Type.Literal('models'), id: Type.String(), ...ModelsQueryFields }),
  /**
   * A harness kind's settings, all of them (feature `harness.settings`): generated from what the
   * harness publishes, each module offering its own (`HarnessSettingsSchema`). Value: `HarnessSettingsAnswer`.
   */
  Type.Object({ v: V, type: Type.Literal('harness.settings'), id: Type.String(), ...HarnessSettingsQueryFields }, { additionalProperties: false }),
  /** Owner-only install, update and account operations. No command or credential in inventory. */
  Type.Object({ v: V, type: Type.Literal('harness.manage'), id: Type.String(), machine: Type.Optional(Type.String({ minLength: 1 })), action: Type.String({ minLength: 1, maxLength: 64 }), params: Type.Optional(Type.Record(Type.String(), Type.Unknown())) }, { additionalProperties: false }),
  /**
   * A machine's providers (feature `providers`, decision 84), as that machine reports them: each config
   * home with its settings file (contents with secrets as `set`), base URL, gateway or subscription, the
   * models its endpoint lists and a subscription's plan and usage, asked on the machine. `refresh`: ask
   * again now. Value: `ProvidersAnswer`.
   */
  Type.Object({ v: V, type: Type.Literal('providers'), id: Type.String(), machine: Type.Optional(Type.String({ minLength: 1 })), refresh: Type.Optional(Type.Boolean()), provider: Type.Optional(Type.String({ minLength: 1, maxLength: 1024 })) }, { additionalProperties: false }),
  /** Add a provider by path: a settings file or a config home on that machine (feature `providers`). Owner. Value: `{providers}`. */
  Type.Object({ v: V, type: Type.Literal('providers.add'), id: Type.String(), machine: Type.Optional(Type.String({ minLength: 1 })), path: Type.String({ minLength: 1, maxLength: 4096 }), kind: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })) }, { additionalProperties: false }),
  /** Remove a provider the owner added (feature `providers`). Owner. Value: `{removed}`. */
  Type.Object({ v: V, type: Type.Literal('providers.remove'), id: Type.String(), machine: Type.Optional(Type.String({ minLength: 1 })), provider: Type.String({ minLength: 1, maxLength: 1024 }) }, { additionalProperties: false }),
  /**
   * Files and homes on that machine that are not providers yet but could be added by path with
   * `providers.add`, each described as it would be as a provider (feature `providers.candidates`). Owner.
   * Value: `ProviderCandidatesAnswer`.
   */
  Type.Object({ v: V, type: Type.Literal('providers.candidates'), id: Type.String(), machine: Type.Optional(Type.String({ minLength: 1 })), kind: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })) }, { additionalProperties: false }),
  /**
   * How often the owner sets each key of a harness kind (feature `settings.usage`, decision 84): the
   * config homes on every machine whose files set it, the saved defaults, the sessions' own. Value:
   * `SettingsUsageAnswer`.
   */
  Type.Object({ v: V, type: Type.Literal('settings.usage'), id: Type.String(), kind: Type.String({ minLength: 1, maxLength: 64 }) }, { additionalProperties: false }),
  /** The defaults the owner saved for sessions' settings (feature `settings.defaults`). Owner and host. Value: `SettingsDefaultsAnswer`. */
  Type.Object({ v: V, type: Type.Literal('settings.defaults'), id: Type.String() }, { additionalProperties: false }),
  /** Save one default, or remove it so the layer above applies (feature `settings.defaults`). Owner and host. Value: `SettingsDefaultsAnswer`. */
  Type.Object({ v: V, type: Type.Literal('settings.defaults.set'), id: Type.String(), ...SettingsDefaultsSetFields }, { additionalProperties: false }),
  /** The presets the owner saved (feature `presets`). Owner and host. Value: `PresetsAnswer`. */
  Type.Object({ v: V, type: Type.Literal('presets'), id: Type.String() }, { additionalProperties: false }),
  /**
   * Save one preset (feature `presets`): the same name in the same scope is replaced; `from` names the
   * one it replaces (a rename or a move); `default: true` makes it its scope's only default. Owner and
   * host. Value: `PresetsAnswer`.
   */
  Type.Object({ v: V, type: Type.Literal('presets.save'), id: Type.String(), ...PresetsSaveFields }, { additionalProperties: false }),
  /** Remove one preset by its name and scope (feature `presets`). Owner and host. Value: `PresetsAnswer`. */
  Type.Object({ v: V, type: Type.Literal('presets.remove'), id: Type.String(), ...PresetsRemoveFields }, { additionalProperties: false }),
  /**
   * What a session's next turn runs and what can be changed (feature `session.config`, docs/HOSTS.md
   * §4.22; INVARIANTS PL-4). Value: `SessionConfig`. Owner and host connections; a backend key
   * `forbidden`; an unknown session `not_found`.
   */
  Type.Object({ v: V, type: Type.Literal('session.config'), id: Type.String(), sessionKey: Type.String() }),
  /**
   * Change a session's model, effort or mode from its next turn, never inside one (feature
   * `session.config`, PL-4; `SessionConfigSet`). The same function answers `control` `set_model` /
   * `set_effort`, `KernelContext.runConfig.set` and the chat's `/model`, `/effort`, `/preset`, `/plan`;
   * each change writes `config.changed`. Value: `SessionConfig` with `applies`. Errors: `unsupported`
   * (the session's caps say `none`), `model_unknown`, `model_unavailable`, `model_other_harness`
   * (`detail.kind`, `detail.sessionKind`), `machine_mismatch`, `harness_unavailable`, `effort_unknown`
   * (`detail.efforts`), `forbidden` (`Policy.control`), `launch_not_allowed` (a caller that is not the
   * owner: the agent's `sessionParams.models`), `not_found`. `opId` (required): the same `opId` again
   * answers the kept answer.
   */
  Type.Object({ v: V, type: Type.Literal('session.config.set'), id: Type.String(), opId: OpId, sessionKey: Type.String({ minLength: 1 }), ...SessionConfigSetFields }),
  /**
   * Earlier sessions (feature `sessions.past`, docs/HOSTS.md §4.23; docs/design/session-placement
   * §4.2): the sessions this daemon hosted (with their key, agent and state) and the harnesses' own
   * sessions on this machine it never hosted (listed from their session files: titles and times,
   * never a transcript), merged newest first, a native session a hosted one is bound to listed once
   * (as hosted). Value: `SessionsPastAnswer`; `next` pages on (`before`). Another machine's native
   * sessions are not listed yet (`partial`, `reason: "not_yet"`). Titles are conversation content:
   * owner and host connections; another caller only the sessions it holds; a backend key
   * `forbidden`. Errors: `machine_unknown` (`detail.machines`), `no_agent` (`detail.agents`),
   * `invalid_frame` (`detail.before`: a cursor this daemon did not give; `detail.cwd`: not absolute).
   */
  Type.Object({ v: V, type: Type.Literal('sessions.past'), id: Type.String(), ...SessionsPastFields }),
  /**
   * Put a session away, or back (feature `session.archive`, docs/HOSTS.md §4.25; INVARIANTS PL-11):
   * `archived` (default `true`) takes it out of the `sessions` listing (and `KernelContext.sessions.list`
   * marks it) everywhere at once; `false` puts it back without sending it anything. Never a deletion:
   * its log, its index row and its harness's own files stay. An input the session admits puts it back
   * by itself. Each change writes `session.archived` in its log; asking for what it is already
   * writes nothing. Value: `SessionArchiveAnswer`. Owner and host connections, any session; another
   * principal only a session it holds (`ControlArgs.holder`'s rule); a backend key `forbidden`.
   * Errors: `not_found` (no such session), `forbidden`, `unsupported` (a task run's `run:` key).
   * `opId` (optional, `OpId`): the same `opId` again answers the kept answer.
   */
  Type.Object({
    v: V,
    type: Type.Literal('session.archive'),
    id: Type.String(),
    sessionKey: Type.String(),
    archived: Type.Optional(Type.Boolean()),
    opId: Type.Optional(OpId),
    /**
     * Feature `session.close` (docs/HOSTS.md §4.26; INVARIANTS PL-9): with `archived: true`, also end
     * this session's agent in the terminal it runs in and close that tab when agents-io opened it
     * (default `true`; `false` is an explicit maintenance operation). Confirm the end before
     * putting the conversation away. A refusal, an unconfirmed close or new activity leaves it
     * visible. The result includes the terminal outcome. Ignored when putting a session back.
     */
    close: Type.Optional(Type.Boolean()),
    /** With `close`: stop a running turn first and close over text left in the tab's input box. */
    force: Type.Optional(Type.Boolean()),
  }),
  /**
   * Set or clear a person's title on a session (feature `session.rename`, docs/HOSTS.md §4.30;
   * INVARIANTS SI-2): `title` is 1–200 characters after trimming, collapsing newlines to spaces and
   * stripping control and bidi-override characters, or `null` to clear (falling back to topic,
   * create title, or first line). Writes `session.titled` once per change; moves no time (`lastAt`),
   * does not unarchive or place the session. Who may: as `session.archive` (owner, host, or the
   * session's holder; backend key `forbidden`). Value: `SessionRenameAnswer`. Errors:
   * `invalid_frame` (empty or > 200 after cleaning), `not_found`, `forbidden`, `unsupported` (`run:`
   * keys). `opId` (optional, `OpId`): a retry answers the kept answer.
   */
  Type.Object({
    v: V,
    type: Type.Literal('session.rename'),
    id: Type.String(),
    sessionKey: Type.String({ minLength: 1 }),
    title: Type.Union([Type.String(), Type.Null()]),
    opId: Type.Optional(OpId),
  }),
  /**
   * Set or clear the owner's role on a session (feature `session.role`, docs/HOSTS.md §4.32a;
   * INVARIANTS SI-11): `role` is a free label of 1–40 characters after trimming and collapsing
   * whitespace (no control characters), or `null` to clear. Several sessions may share a role; none
   * is built in. Writes `session.role` once per change; moves no time (`lastAt`), does not unarchive
   * or place the session. Who may: the owner or a host only (a session's own agent, a backend key or
   * any other principal: `forbidden`). Value: `SessionRoleAnswer`. Errors: `invalid_frame`, `not_found`,
   * `forbidden`, `unsupported` (`run:` keys). `opId` (optional, `OpId`): a retry answers the kept answer.
   */
  Type.Object({
    v: V,
    type: Type.Literal('session.role.set'),
    id: Type.String(),
    sessionKey: Type.String({ minLength: 1 }),
    role: Type.Union([Type.String(), Type.Null()]),
    /**
     * The role's card (feature `session.role.card`, SI-12), kept on the host per role, not per session: `scope`, one
     * line saying what the role leads (at most 200 characters); `handoff`, a pointer to its handoff file. Absent: kept
     * as it is; `null`: cleared. Changing them does not move the role. Ignored when `role` is null.
     */
    scope: Type.Optional(Type.Union([Type.String({ maxLength: 400 }), Type.Null()])),
    handoff: Type.Optional(Type.Union([Type.String({ maxLength: 512 }), Type.Null()])),
    opId: Type.Optional(OpId),
  }),
  /**
   * Hand the owner's role `role` from the session holding it to `to` in one step (feature `session.role.handover`,
   * docs/HOSTS.md §4.32b; INVARIANTS SI-12): the role moves to `to`; the old holder's live waits, listeners, queued
   * items and the upstream of the sessions it dispatched follow to `to`; `to` gets one notice saying it holds the role
   * and where the handoff is (`handoff`). Manual owner sessions stay open, other holders retire. Who may: the owner, a
   * host, or the session holding the role, for its own role. Value: `SessionRoleHandoverAnswer`.
   */
  Type.Object({ v: V, type: Type.Literal('session.role.handover'), id: Type.String(), ...SessionRoleHandoverFields, opId: Type.Optional(OpId) }),
  /**
   * What a session was started with and how it stands now (feature `session.info`, docs/HOSTS.md
   * §4.33; INVARIANTS SI-3, SI-6). Targets either a hosted session (`sessionKey`) or a native
   * earlier session (`machine`, `kind`, `nativeId`). Value: `SessionInfoAnswer`. Readers: for a
   * hosted session as `sessions` (owner, host, or holder); for a native session owner and host
   * only (PL-10; else `not_allowed` without querying any executor); backend key `forbidden`.
   */
  Type.Union([
    Type.Object({ v: V, type: Type.Literal('session.info'), id: Type.String(), sessionKey: Type.String() }, { additionalProperties: false }),
    Type.Object(
      {
        v: V,
        type: Type.Literal('session.info'),
        id: Type.String(),
        machine: Type.String({ minLength: 1, maxLength: 128 }),
        kind: Type.String({ minLength: 1, maxLength: 64 }),
        nativeId: Type.String({ minLength: 1, maxLength: 256 }),
      },
      { additionalProperties: false },
    ),
  ]),
  /**
   * Folded file activity (changes and reads) for a session (feature `session.files`, docs/HOSTS.md
   * §4.35; INVARIANTS SI-4, PL-6). Paths relative to session cwd, else `~/…`; anything else is only
   * counted in `outside`. At most 500 entries, newest first. Value: `SessionFilesAnswer`. Readers
   * gated as `full` tier (owner, host, console, holder plugin; backend key `forbidden`).
   */
  Type.Object(
    {
      v: V,
      type: Type.Literal('session.files'),
      id: Type.String(),
      sessionKey: Type.String(),
      /** Optional turn id filter (feature `session.item.diff`, SI-9): fold files for that turn only. */
      turnId: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
    },
    { additionalProperties: false },
  ),
  /**
   * Read structured hunks of one completed `file_change` item (feature `session.item.diff`,
   * docs/HOSTS.md §4.37; INVARIANTS SI-9). Never pushed in the event stream; bounded with
   * `truncated` and `nextCursor`; `full`-tier gated. Value: `SessionItemDiffAnswer`.
   */
  Type.Object(
    {
      v: V,
      type: Type.Literal('session.item.diff'),
      id: Type.String(),
      sessionKey: Type.String(),
      itemId: Type.String({ minLength: 1, maxLength: 256 }),
      path: Type.Optional(Type.String({ minLength: 1, maxLength: WORKSPACE_LIMITS.maxPathChars })),
      cursor: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
      maxLines: Type.Optional(Type.Integer({ minimum: 1, maximum: WORKSPACE_LIMITS.maxDiffLines })),
      maxBytes: Type.Optional(Type.Integer({ minimum: 1024, maximum: WORKSPACE_LIMITS.maxDiffBytes })),
    },
    { additionalProperties: false },
  ),
  /**
   * Read the whole of one item's text, page by page (feature `session.item.full`, docs/HOSTS.md
   * §4.53): a tool's output, its input, a thinking block, whose preview in the event stream was cut
   * (`ItemSummary.full`). Read from the session's source on its machine, never pushed or stored
   * again. Value: `SessionItemFullAnswer`.
   */
  Type.Object(
    {
      v: V,
      type: Type.Literal('session.item.full'),
      id: Type.String(),
      sessionKey: Type.String(),
      itemId: Type.String({ minLength: 1, maxLength: 256 }),
      part: Type.Optional(ItemFullPart),
      offset: Type.Optional(Type.Integer({ minimum: 0 })),
      maxChars: Type.Optional(Type.Integer({ minimum: 1, maximum: ITEM_FULL_LIMITS.maxChars })),
    },
    { additionalProperties: false },
  ),
  /**
   * Read the items an item's run produced, page by page (feature `session.item.children`,
   * docs/HOSTS.md §4.54): a subagent's own conversation, a workflow's agents. Value:
   * `SessionItemChildrenAnswer`.
   */
  Type.Object(
    {
      v: V,
      type: Type.Literal('session.item.children'),
      id: Type.String(),
      sessionKey: Type.String(),
      itemId: Type.String({ minLength: 1, maxLength: 256 }),
      offset: Type.Optional(Type.Integer({ minimum: 0 })),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: ITEM_CHILDREN_LIMITS.maxLimit })),
      includeMessages: Type.Optional(Type.Boolean()),
    },
    { additionalProperties: false },
  ),
  /**
   * Read a session's recorded changes to one file, across the whole session or a single turn
   * (feature `session.item.diff`, docs/HOSTS.md §4.37; INVARIANTS SI-9). Source is the session
   * record, not the live working tree (use `session.git.diff` for uncommitted disk diffs).
   * Value: `SessionDiffFileAnswer`.
   */
  Type.Object(
    {
      v: V,
      type: Type.Literal('session.diff.file'),
      id: Type.String(),
      sessionKey: Type.String(),
      path: Type.String({ minLength: 1, maxLength: WORKSPACE_LIMITS.maxPathChars }),
      turnId: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
      cursor: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
      maxLines: Type.Optional(Type.Integer({ minimum: 1, maximum: WORKSPACE_LIMITS.maxDiffLines })),
      maxBytes: Type.Optional(Type.Integer({ minimum: 1024, maximum: WORKSPACE_LIMITS.maxDiffBytes })),
    },
    { additionalProperties: false },
  ),
  /**
   * Open pending requests across sessions (feature `requests.list`, docs/HOSTS.md §4.38).
   * Zero-log-read from in-memory session snapshots. Readers gated as `full` tier (owner, host,
   * console see all sessions; holder plugin sees only sessions it holds; backend key `forbidden`).
   * Value: `RequestsListAnswer`.
   */
  Type.Object(
    {
      v: V,
      type: Type.Literal('requests.list'),
      id: Type.String(),
      sessionKey: Type.Optional(Type.String()),
      includeParked: Type.Optional(Type.Boolean()),
    },
    { additionalProperties: false },
  ),
  /** List configured and runtime request appointments (feature `requests.appointed`, owner/host only). Value: `AppointmentsListAnswer`. */
  Type.Object(
    {
      v: V,
      type: Type.Literal('appointments.list'),
      id: Type.String(),
      includeAll: Type.Optional(Type.Boolean()),
    },
    { additionalProperties: false },
  ),
  /** Create a runtime appointment delegating bounded requests to an agent session (feature `requests.appointed`, owner/host only). Value: `Appointment`. */
  Type.Object(
    {
      v: V,
      type: Type.Literal('appointments.add'),
      id: Type.String(),
      appointment: AppointmentDraft,
    },
    { additionalProperties: false },
  ),
  /** Revoke/remove a runtime appointment (feature `requests.appointed`, owner/host only). Value: `{ removed: boolean; appointment?: Appointment }`. */
  Type.Object(
    {
      v: V,
      type: Type.Literal('appointments.remove'),
      id: Type.String(),
      appointmentId: Type.String({ minLength: 1, maxLength: 64 }),
    },
    { additionalProperties: false },
  ),
  /** List requests answered by appointed agents (feature `requests.appointed`, owner/host only). Value: `AppointedDecisionsListAnswer`. */
  Type.Object(
    {
      v: V,
      type: Type.Literal('requests.appointed.list'),
      id: Type.String(),
      ...AppointedDecisionsListQueryFields,
    },
    { additionalProperties: false },
  ),
  /** Overturn or record a post-hoc correction for an appointed-agent decision (feature `requests.appointed`, owner/host only). Value: `RequestOverturnResult`. */
  Type.Object(
    {
      v: V,
      type: Type.Literal('requests.overturn'),
      id: Type.String(),
      ...RequestOverturnArgsFields,
    },
    { additionalProperties: false },
  ),
  /** List active (or all) IO rules (feature `io.rules`, owner/host only). Value: `RulesListResult`. */
  Type.Object(
    {
      v: V,
      type: Type.Literal('rules.list'),
      id: Type.String(),
      ...RulesListArgsFields,
    },
    { additionalProperties: false },
  ),
  /** Create a runtime IO rule (feature `io.rules`, owner/host only). Value: `RulesAddResult`. */
  Type.Object(
    {
      v: V,
      type: Type.Literal('rules.add'),
      id: Type.String(),
      ...RulesAddArgsFields,
    },
    { additionalProperties: false },
  ),
  /** Revoke/remove an IO rule (feature `io.rules`, owner/host only). Value: `RulesRemoveResult`. */
  Type.Object(
    {
      v: V,
      type: Type.Literal('rules.remove'),
      id: Type.String(),
      ...RulesRemoveArgsFields,
    },
    { additionalProperties: false },
  ),
  /** Pause or resume an IO rule, built-in ones too (feature `io.rules.pause`, owner/host only). Value: `RulesSetEnabledResult`. */
  Type.Object(
    {
      v: V,
      type: Type.Literal('rules.setEnabled'),
      id: Type.String(),
      ...RulesSetEnabledArgsFields,
    },
    { additionalProperties: false },
  ),
  /** Dry-run simulate IO rules against a synthetic or live event sample (feature `io.rules`, owner/host only). Value: `RulesTestResult`. */
  Type.Object(
    {
      v: V,
      type: Type.Literal('rules.test'),
      id: Type.String(),
      ...RulesTestArgsFields,
    },
    { additionalProperties: false },
  ),
  /**
   * Read live working-tree git status inside session `cwd` (feature `session.git`, docs/HOSTS.md
   * §4.39; INVARIANTS SI-10). Non-git directories return `{ isGit: false }`. Value: `SessionGitStatusAnswer`.
   */
  Type.Object(
    {
      v: V,
      type: Type.Literal('session.git.status'),
      id: Type.String(),
      sessionKey: Type.String(),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: WORKSPACE_LIMITS.maxGitStatusLimit })),
      cursor: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
    },
    { additionalProperties: false },
  ),
  /**
   * Read the live uncommitted git diff of one file against HEAD (or staged/unstaged) inside
   * session `cwd` (feature `session.git`, docs/HOSTS.md §4.38; INVARIANTS SI-10). Value: `SessionGitDiffAnswer`.
   */
  Type.Object(
    {
      v: V,
      type: Type.Literal('session.git.diff'),
      id: Type.String(),
      sessionKey: Type.String(),
      path: Type.String({ minLength: 1, maxLength: WORKSPACE_LIMITS.maxPathChars }),
      scope: Type.Optional(GitDiffScope),
      cursor: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
      maxLines: Type.Optional(Type.Integer({ minimum: 1, maximum: WORKSPACE_LIMITS.maxDiffLines })),
      maxBytes: Type.Optional(Type.Integer({ minimum: 1024, maximum: WORKSPACE_LIMITS.maxDiffBytes })),
    },
    { additionalProperties: false },
  ),
  /**
   * List one directory in the session's working directory or declared extra directories
   * (feature `session.fs`, docs/HOSTS.md §4.38; INVARIANTS SI-10). Read-only. Value: `SessionFsListAnswer`.
   */
  Type.Object(
    {
      v: V,
      type: Type.Literal('session.fs.list'),
      id: Type.String(),
      sessionKey: Type.String(),
      path: Type.Optional(Type.String({ minLength: 1, maxLength: WORKSPACE_LIMITS.maxPathChars })),
      includeIgnored: Type.Optional(Type.Boolean()),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: WORKSPACE_LIMITS.maxListLimit })),
      cursor: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
    },
    { additionalProperties: false },
  ),
  /**
   * Read one file in bounded ranges (feature `session.fs`, docs/HOSTS.md §4.39; SI-10).
   * `outside: true` (feature `session.fs.outside`) requests an owner read of this path only. By default binary/oversized/blocked secret files return
   * metadata only; `as: 'bytes'` reads a bounded base64 chunk (`offset`, `maxBytes` <= 1 MiB) of any
   * in-scope file up to 32 MiB. Value: `SessionFsReadAnswer`.
   */
  Type.Object(
    {
      v: V,
      type: Type.Literal('session.fs.read'),
      outside: Type.Optional(Type.Literal(true)),
      assetOf: Type.Optional(Type.String({ minLength: 1, maxLength: WORKSPACE_LIMITS.maxPathChars })),
      id: Type.String(),
      sessionKey: Type.String(),
      path: Type.String({ minLength: 1, maxLength: WORKSPACE_LIMITS.maxPathChars }),
      startLine: Type.Optional(Type.Integer({ minimum: 1 })),
      maxLines: Type.Optional(Type.Integer({ minimum: 1, maximum: WORKSPACE_LIMITS.maxReadLines })),
      maxBytes: Type.Optional(Type.Integer({ minimum: 1, maximum: WORKSPACE_LIMITS.maxReadChunkBytes })),
      as: Type.Optional(Type.Literal('bytes')),
      offset: Type.Optional(Type.Integer({ minimum: 0 })),
    },
    { additionalProperties: false },
  ),
  /**
   * Find files by name/glob inside session scope (feature `session.fs`, docs/HOSTS.md §4.38;
   * INVARIANTS SI-10). Read-only, bounded depth and entries, never follows symlinks. Value: `SessionFsFindAnswer`.
   */
  Type.Object(
    {
      v: V,
      type: Type.Literal('session.fs.find'),
      id: Type.String(),
      sessionKey: Type.String(),
      query: Type.Optional(Type.String({ minLength: 1, maxLength: WORKSPACE_LIMITS.maxQueryChars })),
      glob: Type.Optional(Type.String({ minLength: 1, maxLength: WORKSPACE_LIMITS.maxQueryChars })),
      path: Type.Optional(Type.String({ minLength: 1, maxLength: WORKSPACE_LIMITS.maxPathChars })),
      maxDepth: Type.Optional(Type.Integer({ minimum: 1, maximum: WORKSPACE_LIMITS.maxFindDepth })),
      includeIgnored: Type.Optional(Type.Boolean()),
      limit: Type.Optional(Type.Integer({ minimum: 1, maximum: WORKSPACE_LIMITS.maxFindLimit })),
      cursor: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
    },
    { additionalProperties: false },
  ),
  /**
   * End this session's agent in the terminal it runs in, without archiving (feature `session.close`,
   * docs/HOSTS.md §4.26; INVARIANTS PL-9), in two steps, each decided by a fact about what it acts
   * on, never by where the session came from (decision 68: one kind of session). The agent: in a
   * herdr tab agents-io opened, in one a person opened that the session follows, or in a terminal it
   * adopted, the same way, only once its machine's executor proved the process the session's
   * harness (alive, the same start time, running that harness). The tab: closed only when that
   * executor's journal proves it opened it; any other stays, with the person's shell in it
   * (`SessionCloseAnswer.tab`: `closed` | `kept`). Nothing is deleted: the session stays (and in
   * `sessions.past`), and its next message starts the agent again with `--resume` in a new tab.
   * Refused while a turn runs (`session_busy`) or the input box holds text (`input_pending`) unless
   * `force` (a running turn is stopped first). Value: `SessionCloseAnswer`. Who may: as
   * `session.archive`. Errors: `not_found`, `forbidden`, `unsupported` (`detail.reason`: `headless`
   * its agent runs in no terminal | `unproven` | `executor_too_old`), `session_busy`,
   * `input_pending`, `herdr_unavailable`, `close_failed` (`detail.step`: `process` | `tab`),
   * `unreachable` (its machine is away: refused, never queued).
   */
  Type.Object({ v: V, type: Type.Literal('session.close'), id: Type.String(), sessionKey: Type.String(), force: Type.Optional(Type.Boolean()) }),
  /**
   * Open a hand-opened terminal agent's host session now (feature `session.adopt`, docs/design/
   * observe-only §15.2), idempotently: the host already follows every bound terminal as soon as it is
   * listed (decision 68, OV-8), so this re-opens a conversation a person forgot (`aio observe forget`),
   * binds a person's choice among an unbound terminal's `chat.candidates` (`ref` or `pane` with one
   * `nativeId`, OV-2), or answers the key of one already followed. It does not decide whether content
   * crosses the executor link. Targets by `ref`, `(machine, pane)`, or `(machine?, nativeId)`. Value:
   * `SessionAdoptAnswer`.
   */
  Type.Object({
    v: V,
    type: Type.Literal('session.adopt'),
    id: Type.String(),
    ref: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
    machine: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
    pane: Type.Optional(Type.Object({ mux: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })), server: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })), id: Type.String({ minLength: 1, maxLength: 128 }) })),
    nativeId: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
  }),
  /** Page backwards through a session's durable event log (feature `session.history`, docs/HOSTS.md §4.31). Value: `SessionHistoryAnswer`. */
  SessionHistoryFrame,
  /**
   * Read another session (docs/HOSTS.md §4.28; docs/design/session-references §3, §5.1; INVARIANTS
   * RF-1, RF-9): its brief, literal search (`search`), a page of older turns (`before`, `limit`) or one turn (`turn`), reduced
   * (prompts labelled by speaker class and final answers only; never a tool call, a result or
   * reasoning). `ref` (a handle `rf_…`) or `target`: a hosted session (from the host's log), or
   * `{ machine: "local", kind, nativeId }` (a harness session on this machine agents-io does not host,
   * from its transcript; a native id a hosted session is bound to is read from the log). The reader's
   * handle is minted (one per reader and target) only when something is read. Value:
   * `SessionReadAnswer`. Not advertised in `client.features` yet (it comes with `agents.directory`):
   * an owner or host connection only; anyone else `not_allowed`. Errors (the `RefReason` as `code`):
   * `not_allowed`, `not_found`, `not_yet` (another machine's not-hosted session, or a harness that
   * cannot read its transcript), `failed`, `unsupported` (a pane or observed target), `bad_request`.
   */
  Type.Object({ v: V, type: Type.Literal('session.read'), id: Type.String(), ...SessionReadFields }),
  /**
   * Send a fire-and-forget notice (`expect: "none"`) to another session (feature `reach.tell`,
   * docs/design/agent-reach §13–§14; INVARIANTS RF-16). Never requires a waiter. Value:
   * `SessionTellResult` (`delivered | queued | unknown_recipient`).
   */
  Type.Object({ v: V, type: Type.Literal('session.tell'), id: Type.String(), ...SessionTellFields }),
  /**
   * Retire a session whose work is done, wrapped up or handed off (feature `session.retire`,
   * docs/design/retire; INVARIANTS PL-13): settle the handoff (the direct upstream, or `to`), then
   * archive the session and close its agents-io-opened tab. Value: `SessionRetireAnswer`.
   */
  Type.Object({ v: V, type: Type.Literal('session.retire'), id: Type.String(), ...SessionRetireFields }),
  /**
   * Send a request (`expect: "reply"`) to another session (feature `reach.tell`, RF-16). Requires
   * a waiter (`no_waiter` otherwise). Value: `SessionAskResult`.
   */
  Type.Object({ v: V, type: Type.Literal('session.ask'), id: Type.String(), ...SessionAskFields }),
  /** Attach or replace a listener for a session (feature `reach.listen`, RF-16, RF-17). Value: `Listener`. */
  Type.Object({ v: V, type: Type.Literal('listen.add'), id: Type.String(), ...ListenAddFields }),
  /** Inspect active listeners and pending counts (feature `reach.listen`). Value: `ListenListResult`. */
  Type.Object({ v: V, type: Type.Literal('listen.list'), id: Type.String(), ...ListenListFields }),
  /** Stop a listener and its backing session waits (feature `reach.listen`). Value: `Listener`. */
  Type.Object({ v: V, type: Type.Literal('listen.stop'), id: Type.String(), ...ListenStopFields }),
  /** Read or set whether a session holds what is addressed to it for a pull instead of being woken (feature `reach.wake`, RF-24). Value: `ListenHoldResult`. */
  Type.Object({ v: V, type: Type.Literal('listen.hold'), id: Type.String(), ...ListenHoldFields }),
  /** Inspect unread tells without claiming anything (feature `reach.quiet`). Value: `ListenSummaryResult`. */
  Type.Object({ v: V, type: Type.Literal('listen.summary'), id: Type.String(), ...ListenSummaryFields }),
  /** Claim (or long-poll for) the next batch of pending items (feature `reach.listen`). Value: `ListenNextResult`. */
  Type.Object({ v: V, type: Type.Literal('listen.next'), id: Type.String(), ...ListenNextFields }),
  /** Request, echo-verify, revoke, or check pane-typing consent (feature `reach.listen.line`, RF-17, OV-4). Value: `ListenConsent`. */
  Type.Object({ v: V, type: Type.Literal('listen.consent'), id: Type.String(), ...ListenConsentFields }),
  /** Arm a durable follow-up timer (feature `reach.listen`). Value: `ListenTimer`. */
  Type.Object({ v: V, type: Type.Literal('listen.timer.add'), id: Type.String(), ...ListenTimerAddFields }),
  /** List follow-up timers (feature `reach.listen`). Value: `ListenTimer[]`. */
  Type.Object({ v: V, type: Type.Literal('listen.timer.list'), id: Type.String(), ...ListenTimerListFields }),
  /** Cancel an armed or paused follow-up timer (feature `reach.listen`). Value: `ListenTimer`. */
  Type.Object({ v: V, type: Type.Literal('listen.timer.cancel'), id: Type.String(), ...ListenTimerCancelFields }),
  /** Pause an armed follow-up timer (feature `timers.wake`). Value: `ListenTimer`. */
  Type.Object({ v: V, type: Type.Literal('listen.timer.pause'), id: Type.String(), ...ListenTimerPauseFields }),
  /** Resume a paused follow-up timer (feature `timers.wake`). Value: `ListenTimer`. */
  Type.Object({ v: V, type: Type.Literal('listen.timer.resume'), id: Type.String(), ...ListenTimerResumeFields }),
  /** Create (or replace) a watch; checked by `Policy.watch` against the connection's origin. Value: the stored `Watch`. */
  Type.Object({ v: V, type: Type.Literal('watch.add'), id: Type.String(), watch: WatchDraft, opId: Type.Optional(OpId) }),
  /** Value: `{ removed: boolean }`. */
  Type.Object({ v: V, type: Type.Literal('watch.remove'), id: Type.String(), watchId: Type.String() }),
  /** Value: `Watch[]` (filtered by `sessionKey`, `sourceKind`, and `includeExpired` when given). */
  Type.Object({
    v: V,
    type: Type.Literal('watch.list'),
    id: Type.String(),
    sessionKey: Type.Optional(Type.String()),
    sourceKind: Type.Optional(WatchSourceKind),
    includeExpired: Type.Optional(Type.Boolean()),
  }),
  /**
   * Waits (feature `waits`, docs/design/waited-on): someone is told when a session (the child) ends
   * the turn it covers or ends. Value: the stored `Wait`. Errors: `unsupported` (a session waiter;
   * not in this version), `forbidden` (a waiter the connection may not name), `not_found` (a `run:`
   * child that never ran), `limit` (100 active waits per waiter), `bad_request`.
   */
  Type.Object({ v: V, type: Type.Literal('wait.add'), id: Type.String(), ...WaitAddFields }),
  /** Stop a wait (`state: "stopped"`; it can be resumed). Value: the `Wait`. Errors `not_found`, `forbidden`. */
  Type.Object({ v: V, type: Type.Literal('wait.remove'), id: Type.String(), waitId: Type.String() }),
  /** Resume a stopped wait from its cursor. Value: the `Wait`. Errors `not_found`, `forbidden`, `bad_state` (a done wait). */
  Type.Object({ v: V, type: Type.Literal('wait.resume'), id: Type.String(), waitId: Type.String() }),
  /** Value: `Wait[]` (done ones too, for 7 days), oldest first; `waiter`: a person id or a session key. */
  Type.Object({ v: V, type: Type.Literal('wait.list'), id: Type.String(), child: Type.Optional(Type.String()), waiter: Type.Optional(Type.String()) }),
  /**
   * Durable dispatch records (feature `dispatches`, docs/HOSTS.md §4.35, INVARIANTS EX-9):
   * query who dispatched whom, who waits, and the outcome, newest first. Value: `DispatchedAnswer`.
   * Owner and host see all; other callers see only dispatches involving sessions they may see;
   * a backend key gets `forbidden`.
   */
  Type.Object({ v: V, type: Type.Literal('dispatched.list'), id: Type.String(), ...DispatchedQueryFields }),
  /**
   * Durable feed channel delivery receipts (feature `feed.deliveries`, docs/HOSTS.md §4.41, INVARIANTS FD-2).
   * Owner or host connections only; non-owners and backend keys receive `forbidden`. Value: `DeliveriesListAnswer`.
   */
  Type.Object({ v: V, type: Type.Literal('deliveries.list'), id: Type.String(), ...DeliveriesListQueryFields }, { additionalProperties: false }),
  /**
   * Unified owner/host-only IO item record (feature `io.items`, docs/design/notice-addressee/README.md).
   * Owner or host connections only; non-owners, agents, and backend keys receive `forbidden`. Value: `ItemsListAnswer`.
   */
  Type.Object({ v: V, type: Type.Literal('items.list'), id: Type.String(), ...ItemsListQueryFields }, { additionalProperties: false }),
  /**
   * The connection's person's feed of notices. Value: `NoticesReadResult`: unread rows (every row
   * with `all`) with `seq > after`, oldest first, at most `limit` (default 100); only those of
   * `wait` when given. `waitMs` (at most 60000): when there is none yet, wait that long for one.
   * Reading marks nothing; `notices.ack` does.
   */
  Type.Object({
    v: V,
    type: Type.Literal('notices.read'),
    id: Type.String(),
    after: Type.Optional(Type.Number()),
    all: Type.Optional(Type.Boolean()),
    wait: Type.Optional(Type.String()),
    limit: Type.Optional(Type.Integer({ minimum: 0, maximum: 1000 })),
    waitMs: Type.Optional(Type.Integer({ minimum: 0, maximum: 60_000 })),
  }),
  /** Mark the person's rows read: `seq <= upTo` (every row without it), only `wait`'s when given. Value: `{ acked }` (rows marked now). */
  Type.Object({ v: V, type: Type.Literal('notices.ack'), id: Type.String(), upTo: Type.Optional(Type.Number()), wait: Type.Optional(Type.String()) }),
  /**
   * Topics of flat conversations (decision 6). Value: `Topic[]`, newest
   * `lastActiveAt` first; only those of `conversation` (a route key) and/or
   * `sessionKey` when given.
   */
  Type.Object({ v: V, type: Type.Literal('topic.list'), id: Type.String(), conversation: Type.Optional(Type.String()), sessionKey: Type.Optional(Type.String()) }),
  TopicSwitchFrame,
  /**
   * The harness's own terminal UI on a session (decision 15; local owner only): the daemon
   * opens the session's harness and answers how to start the TUI on it. Value: `TuiAttach`.
   * Default session: the local one.
   */
  Type.Object({ v: V, type: Type.Literal('tui.attach'), id: Type.String(), sessionKey: Type.Optional(Type.String()) }),
  /**
   * Hand this connection to a feature module that speaks its own protocol on it
   * (`ModuleInstance.connect`; a daemon without it answers `invalid_frame`): `module` is its id, `hello` what it reads to decide
   * (its client's name and token: the ACP server's `aio acp`). Accepted (`ok: true`, the module's
   * `value`), the connection is the module's from the next line on: JSON values both ways, no more
   * frames. Refused, it stays a client connection (`unsupported`: no running module of that id takes
   * connections; `forbidden`: the connection said `host.hello`, or subscribed; else the module's code).
   */
  Type.Object({ v: V, type: Type.Literal('session.hello'), id: Type.String(), token: Type.String({ minLength: 1 }) }),
  Type.Object({ v: V, type: Type.Literal('caller.whoami'), id: Type.String() }),
  /**
   * Reachable sessions for `aio agents` (feature `agents.list`, INVARIANTS RF-21): owner/host
   * connections see every listed session plus active unadopted observed listeners; session-scope
   * callers see reachable non-shared, non-isolated, non-ended, non-`run:` sessions plus their own
   * `you: true` row, never titles or conversation content (OV-8).
   */
  Type.Object({ v: V, type: Type.Literal('agents.list'), id: Type.String() }),
  Type.Object({ v: V, type: Type.Literal('module.connect'), id: Type.String(), module: Type.String(), hello: Type.Optional(Type.Unknown()) }),
]);
export type ClientFrame = Static<typeof ClientFrame>;

/** How to start a harness's terminal UI attached to a session (`tui.attach`). */
export const TuiAttach = Type.Object({
  sessionKey: Type.String(),
  /** The harness instance. */
  harness: Type.String(),
  /** Native session or thread id the TUI attaches to. */
  nativeId: Type.String(),
  cwd: Type.String(),
  command: Type.String(),
  args: Type.Array(Type.String()),
  /** Over the client's environment. */
  env: Type.Optional(Type.Record(Type.String(), Type.String())),
  /** Removed from the client's environment first (e.g. markers of a Claude session the client runs inside). */
  unsetEnv: Type.Optional(Type.Array(Type.String())),
});
export type TuiAttach = Static<typeof TuiAttach>;

/** What media an input may carry (`SessionCaps.attachments`, `SessionConfig.caps.attachments`). */
const AttachmentCaps = Type.Object({
  supported: Type.Boolean(),
  kinds: Type.Optional(Type.Array(Type.Union([Type.Literal('image'), Type.Literal('file'), Type.Literal('audio')]))),
  reason: Type.Optional(Type.Literal('read_only')),
});

/** How a run-config change applies (`SessionCaps.modelSwitch`, `.effortSwitch`). */
const SwitchCap = Type.Union([Type.Literal('turn'), Type.Literal('reopen'), Type.Literal('none')]);

/**
 * What a session can do (feature `session.caps`, INVARIANTS CL-1): derived by the daemon from what
 * the harness, its executor and an observed session's declaration say, never from the harness's
 * name. A field the daemon cannot tell is left out (a client then behaves as without it); the
 * whole object is absent until the session's harness was probed (or its instance's probe does not
 * depend on the session). It says what the session can do, not what the caller may do (that stays
 * `forbidden` at the action). Fields are added only once the daemon honours them.
 */
export const SessionCaps = Type.Object({
  /** `full`; `limited`: typed into its terminal pane (admitted as for any session); `none`: read only. */
  input: Type.Optional(Type.Union([Type.Literal('full'), Type.Literal('limited'), Type.Literal('none')])),
  /** `input` is `none`. */
  readOnly: Type.Optional(Type.Boolean()),
  /** `native`: into the running turn; `tool_boundary`: between its tool calls; `none`: a steer is queued instead. */
  steer: Type.Optional(Type.Union([Type.Literal('native'), Type.Literal('tool_boundary'), Type.Literal('none')])),
  /**
   * True when the current terminal binding accepts input while the agent works (IN-11).
   * Available in Claude Code, Antigravity and eligible Codex panes, even with steer set to none.
   * Menus, decisions and explicit queue holds can defer delivery. False means wait for idle.
   * Omitted outside pane input.
   */
  typeAhead: Type.Optional(Type.Boolean()),
  /** The running turn can be stopped from here; false: an interrupt is answered `unsupported`. */
  interrupt: Type.Optional(Type.Boolean()),
  /** Inputs waiting in the session's queue can be cancelled (the daemon's queue: unless read only). */
  cancelQueued: Type.Optional(Type.Boolean()),
  /** The harness asks for approvals / asks questions that a client can answer. */
  approvals: Type.Optional(Type.Boolean()),
  questions: Type.Optional(Type.Boolean()),
  /** The harness session can be resumed after its binding closed. */
  resume: Type.Optional(Type.Boolean()),
  /** `/compact` (`session.compact`) is honoured. */
  compact: Type.Optional(Type.Boolean()),
  /** Plan mode (`/plan`) is honoured. */
  plan: Type.Optional(Type.Boolean()),
  /** The harness's own terminal UI on the session (`tui.attach`): `takeover`, `join`, or `none`. */
  tui: Type.Optional(Type.Union([Type.Literal('join'), Type.Literal('takeover'), Type.Literal('none')])),
  /** `away`: its machine is not connected; inputs wait in the queue. */
  available: Type.Optional(Type.Union([Type.Literal('ready'), Type.Literal('away')])),
  /**
   * Feature `session.config` (INVARIANTS PL-4): how a change to a model of the same harness kind
   * applies. `turn`: from the next turn in the same harness process; `reopen`: the next turn reopens
   * the harness on the same native session first (`resume`); `none`: a change is refused `unsupported`.
   */
  modelSwitch: Type.Optional(SwitchCap),
  /** The same for the effort (`turn`, `none`; `reopen` where the harness does not say and its model change reopens; absent: the harness does not say). */
  effortSwitch: Type.Optional(SwitchCap),
  /** The effort levels the harness takes, when it declares them (another is `effort_unknown`). */
  efforts: Type.Optional(Type.Array(Type.String())),
  /**
   * Media an input may carry, as the session's executor declares it (an observed or pane-hosted
   * session: staged and typed as a path). `supported` false: none (`reason` `read_only` where the
   * session takes no input). Absent: not declared (a session no executor speaks for, or an older one).
   */
  attachments: Type.Optional(AttachmentCaps),
});
export type SessionCaps = Static<typeof SessionCaps>;

/**
 * Whether a chat view is available for an agent (feature `session.adopt`, docs/design/observe-only
 * §15.5): `adopted` (a host session projects it now), `adoptable` (bound and readable but not
 * followed: a person forgot it (`aio observe forget`), or it is being opened now; `session.adopt`
 * opens it), or `not_readable` (`reason` + `message` say why). A bound terminal is followed as soon
 * as it is listed (decision 68), so `adoptable` is brief or chosen; the literal stays so older
 * clients parse.
 */
export const ChatAvailability = Type.Object(
  {
    status: Type.Union([Type.Literal('adopted'), Type.Literal('adoptable'), Type.Literal('not_readable')]),
    reason: Type.Optional(Type.String()),
    message: Type.Optional(Type.String()),
    /**
     * `not_readable` because several conversations could be this terminal's (OV-2): those a person
     * can choose from, the last written first (`nativeId`, `lastAt` epoch ms to the minute; no
     * titles, OV-8). `session.adopt` with its `ref` (or `pane`) and one `nativeId` binds it and opens it.
     */
    candidates: Type.Optional(Type.Array(Type.Object({ nativeId: Type.String({ minLength: 1, maxLength: 256 }), lastAt: Type.Integer({ minimum: 0 }) }, { additionalProperties: true }), { maxItems: 8 })),
  },
  { additionalProperties: true },
);
export type ChatAvailability = Static<typeof ChatAvailability>;

/**
 * `session.adopt`'s arguments (feature `session.adopt`, docs/design/observe-only §15.2).
 */
export const SessionAdoptArgs = Type.Object(
  {
    ref: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
    machine: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
    pane: Type.Optional(Type.Object({ mux: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })), server: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })), id: Type.String({ minLength: 1, maxLength: 128 }) })),
    nativeId: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
  },
  { additionalProperties: false },
);
export type SessionAdoptArgs = Static<typeof SessionAdoptArgs>;

/**
 * Multiplexer tab place (`Placement.tab`, `PlacementObserved.tab`, `LaunchRecord.tab`, SI-1/OV-8):
 * identifies the herdr tab (and optional workspace/tab labels from local `herdr workspace list` /
 * `herdr tab list`, never pane screen content or `terminal_title*`).
 */
export const PlacementTab = Type.Object(
  {
    mux: Type.Literal('herdr'),
    server: Type.String(),
    id: Type.String(),
    pane: Type.Optional(Type.String()),
    workspaceId: Type.Optional(Type.String()),
    workspaceLabel: Type.Optional(Type.String()),
    label: Type.Optional(Type.String()),
  },
  { additionalProperties: true },
);
export type PlacementTab = Static<typeof PlacementTab>;

/**
 * Canonical harness kind name shared by `Placement.harnessKind`, `PlacementObserved.harnessKind`,
 * and `ExecObserved.harnessKind` so clients never normalize harness aliases. Core normalization is
 * vendor-neutral (trim, lowercase, `_` → `-`, bounded 1..64); harness-aware callers pass an explicit
 * `aliases` table to map legacy CLI names onto canonical adapter kinds.
 */
export function canonicalHarnessKind(
  raw: string | undefined,
  aliases?: Readonly<Record<string, string>>,
): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const s = raw.trim().toLowerCase().replaceAll('_', '-');
  if (!s || s.length > 64) return undefined;
  const aliased = aliases && Object.hasOwn(aliases, s) ? aliases[s] : s;
  if (typeof aliased !== 'string') return undefined;
  const mapped = aliased.trim().toLowerCase().replaceAll('_', '-');
  if (!mapped || mapped.length > 64) return undefined;
  return mapped;
}

/**
 * Strip a leading `<machineId>/` prefix from a harness native/conversation id and drop placeholder
 * `pending:*` ids so join fields always carry the bare authoritative conversation id.
 */
export function authoritativeConversationId(raw: string | undefined, machineId?: string): string | undefined {
  if (typeof raw !== 'string') return undefined;
  let id = raw.trim();
  if (!id) return undefined;
  if (machineId && id.startsWith(`${machineId}/`)) {
    id = id.slice(machineId.length + 1).trim();
  } else {
    const m = /^m_[a-z2-7]{20}\/(.*)$/.exec(id);
    if (m) id = m[1]!.trim();
  }
  if (!id || id.startsWith('pending:') || id.length > 256) return undefined;
  return id;
}

/**
 * Where a session runs, on which harness and model (feature `session.placement`, INVARIANTS PL-1;
 * docs/HOSTS.md §4.19): one object for a driven local session, a session on another machine
 * (`remote`) and an observed terminal agent. Derived by the daemon from what it knows; a field it
 * cannot derive is left out, never guessed. `machine` is always a name (`local`: the daemon's own
 * machine); `cwd` has the home shortened to `~` where the daemon knows that home. `pane` is in the
 * `ObservePane` shape everywhere: a display joins a conversation and a pane's live terminal by
 * `(machine, pane.server, pane.id)`. `model`, `modelSource` and `profile` are what the session's next
 * turn runs as it was chosen for the session (absent: the agent's own, also when a preset set is no
 * longer given); `modelId` what the harness last reported running, or the model a turn planned when
 * it differs from the turn before's (a `/model` the harness did not report again), until the next
 * report. `state` is the same as `caps.available` (one function derives both).
 */
export const Placement = Type.Object(
  {
    /** The machine's name on this host; `local` for the daemon's own. */
    machine: Type.String(),
    /** The daemon's own machine (an in-process harness, or its local observe child). */
    self: Type.Boolean(),
    /** What the machine said it is called (its join; `os.hostname()` for the daemon's own). */
    hostname: Type.Optional(Type.String()),
    /** `ready`, or `away`: its machine is not connected (inputs wait). */
    state: Type.Optional(Type.Union([Type.Literal('ready'), Type.Literal('away')])),
    /** The working directory, the home shortened to `~`; absent: not known yet. */
    cwd: Type.Optional(Type.String()),
    /** The terminal pane it runs in, when it runs in one. */
    pane: Type.Optional(ObservePane),
    /**
     * What runs the harness (feature `session.pane`, decision 68), the physical fact only, whoever
     * started it: `headless` (agents-io's adapter, no terminal UI); `pane` (the harness's terminal UI
     * in a multiplexer pane the executor reports: one agents-io opened in a herdr tab, one a person
     * opened by hand, one resumed by hand in a tab agents-io opened; `pane` is said only while it runs
     * there); `terminal` (its terminal UI with no pane anything here can reach: `aio tui` holds it now,
     * or a terminal outside a multiplexer). A hand resume does not change it. Who started it is
     * `startedBy`. An older daemon said `terminal` for every hand-started one and set `observed`.
     */
    hosting: Type.Optional(Type.Union([Type.Literal('headless'), Type.Literal('pane'), Type.Literal('terminal')])),
    /** A desktop session uses the existing external-UI placement (terminal without a pane).
     * This client identifies the UI for display. Input and Stop come only from the session caps. */
    client: Type.Optional(Type.Literal('codex-app')),
    /**
     * Feature `session.running` (INVARIANTS SI-7): a process of its harness holds the session now, so
     * a message is answered without starting one. Derived from what this host already holds, never
     * stored and never queried from a listing (no executor call), one rule per physical kind:
     *  - a terminal UI (`pane`, `terminal`), whoever started it: its machine's latest `observed` list
     *    (the executor's pane scan, which lists the terminals agents-io started too) still has it,
     *    matched by session key or conversation id, whatever its `state` (an idle terminal runs); one
     *    `aio tui` holds now runs;
     *  - `headless`: its lane is open and its harness is open (a lane closed by its idle timeout is `false`).
     *
     * **Absent when it cannot be told** (never a string, never a guess): the machine is away, so this
     * host's binding state is stale; the machine is named by a fallback only (§1.2) so nothing of it
     * can be read; or a terminal UI whose machine sends no `observed` list.
     */
    running: Type.Optional(Type.Boolean()),
    /**
     * Feature `sessions.where`: the herdr tab holding a session in a herdr pane, only
     * while `running` (herdr may give its ids to another tab after), with optional workspace and tab
     * labels (`workspaceId`, `workspaceLabel`, `label`) from local `herdr workspace list` / `tab list`.
     */
    tab: Type.Optional(PlacementTab),
    /** `kind`: the harness kind (`claude-code`, `codex`, …); `instance`: the host's instance (or module agent) it runs on; `target`: the executor's instance on that machine; `version` (feature `sessions.where`): what the harness said it is when it was last probed, absent while nothing probed it. */
    harness: Type.Optional(Type.Object({ kind: Type.Optional(Type.String()), instance: Type.String(), target: Type.Optional(Type.String()), version: Type.Optional(Type.String()), flavor: Type.Optional(Type.String()) })),
    /** Canonical harness kind (`claude-code`, `codex`, `agy`, …), normalized by the host so clients never guess aliases. */
    harnessKind: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
    /** The model chosen for the session (a model id, or a preset's name); absent: the agent's own. */
    model: Type.Optional(Type.String()),
    /** Where `model` came from: `id` (a model id as given), `preset`, `instance` (a harness instance's own model; on another machine its executor's instance); later `catalog`. */
    modelSource: Type.Optional(Type.String()),
    /** The named settings `model` came from (a preset's name); not `RunSpec.profile`. */
    profile: Type.Optional(Type.String()),
    /** The model the harness last reported running (`session.ready`, `model.fallback`, `permission.mode`; else the turn's planned model). */
    modelId: Type.Optional(Type.String()),
    effort: Type.Optional(Type.String()),
    /** `default` | `plan`, when set for the session. */
    mode: Type.Optional(Type.String()),
    /** The harness's own session id, without a machine prefix. */
    nativeId: Type.Optional(Type.String()),
    /** Authoritative top-level conversation id for joining this session to its terminal pane (never prefixed with `machineId/`, never `pending:*`, never a subagent id). */
    conversationId: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
    /**
     * Who started it (decision 68), for display only (`aio info`, a client's badge): `host` (agents-io
     * started it, headless or in a tab it opened) or `person` (a terminal agent a person started by
     * hand, followed through its executor). Derived from the session's place and launch records; no
     * behaviour depends on it. Absent from an older daemon (which said `observed: true` for `person`).
     */
    startedBy: Type.Optional(Type.Union([Type.Literal('host'), Type.Literal('person')])),
    /** Feature `session.adopt` (observe-only §15.5): whether chat is available (`adopted`, `adoptable`, `not_readable`). */
    chat: Type.Optional(ChatAvailability),
    /**
     * Launch material (docs/design/launch-material, PL-12): what the session's latest launch got from
     * the owner's command or file on the machine that runs it (its `launch.material` event). `rev`
     * is the material's opaque revision, `ignored` the names of fields its answer offered that this
     * version does not take, `reason` why it was skipped; `at` the event's time. Never the text.
     * Absent: no launch of the session asked any (none configured there, or before this version).
     */
    launchMaterial: Type.Optional(
      Type.Object({
        state: Type.Union([Type.Literal('applied'), Type.Literal('skipped')]),
        rev: Type.Optional(Type.String()),
        ignored: Type.Optional(Type.Array(Type.String())),
        reason: Type.Optional(Type.String()),
        at: Type.Number(),
      }),
    ),
  },
  { additionalProperties: true },
);
export type Placement = Static<typeof Placement>;

/**
 * A terminal agent a machine sees (the executor's `observed` entry, metadata only, OV-8), as the
 * `machines` answer lists it: `pane` in the `ObservePane` shape (the join key with `placement.pane`),
 * `where` (the multiplexer, server, pane and terminal the executor sent; nothing else of it), `nativeId` when it is bound to a conversation, `modelId` when the
 * executor read one, `sessionKey` once adopted.
 */
export const PlacementObserved = Type.Object(
  {
    ref: Type.String(),
    kind: Type.String(),
    /** Canonical harness kind (`claude-code`, `codex`, `agy`, …), normalized by the executor/host. */
    harnessKind: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
    cwd: Type.Optional(Type.String()),
    startedAt: Type.Number(),
    where: Type.Record(Type.String(), Type.Unknown()),
    pane: Type.Optional(ObservePane),
    /** Herdr tab and workspace/tab labels for a hand-opened herdr session (OV-8 metadata only). */
    tab: Type.Optional(PlacementTab),
    /** Its terminal UI in a multiplexer pane (`pane`), else `terminal` (as `Placement.hosting`, decision 68). */
    hosting: Type.Optional(Type.Union([Type.Literal('pane'), Type.Literal('terminal')])),
    /** Whether a chat view is available (`adopted` / `adoptable` / `not_readable` and why). */
    chat: Type.Optional(ChatAvailability),
    nativeId: Type.Optional(Type.String()),
    /** Authoritative top-level conversation id resolved by the executor/host (argv, registry, subagent parent); emitted only when `bound` is true, never on unbound/duplicate/untrusted entries. */
    conversationId: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
    modelId: Type.Optional(Type.String()),
    state: Type.String(),
    input: Type.Optional(Type.String()),
    bound: Type.Boolean(),
    sessionKey: Type.Optional(Type.String()),
    /** Its session (`sessionKey`) is put away (archived) since then, epoch ms, yet its agent still runs (decision 85). */
    archivedAt: Type.Optional(Type.Number()),
    /** Put away by a retire (`session.retire`, PL-13): its work done or handed off. Only with `archivedAt`. */
    retired: Type.Optional(Type.Literal(true)),
    note: Type.Optional(Type.String()),
    /** Feature `session.info` (SI-3, OV-8): registry metadata only, never titles or content. */
    version: Type.Optional(Type.String()),
    client: Type.Optional(Type.String()),
    /** Feature `dispatches` (EX-9, OV-8): count of currently running harness-spawned subagent children. */
    runningChildren: Type.Optional(Type.Integer({ minimum: 0 })),
    /** Feature `dispatches` (EX-9, OV-8): harness-spawned subagent children (metadata only, never content/prompts). */
    children: Type.Optional(Type.Array(ExecObservedChild)),
  },
  { additionalProperties: true },
);
export type PlacementObserved = Static<typeof PlacementObserved>;

/** `session.adopt`'s answer (feature `session.adopt`, docs/design/observe-only §15.2). */
export const SessionAdoptAnswer = Type.Object(
  {
    sessionKey: Type.String(),
    machine: Type.String(),
    nativeId: Type.String(),
    alreadyAdopted: Type.Boolean(),
    placement: Type.Optional(Placement),
  },
  { additionalProperties: true },
);
export type SessionAdoptAnswer = Static<typeof SessionAdoptAnswer>;

/**
 * Whether a machine can host an agent in a new herdr tab (feature `session.pane`, the `machines`
 * answer's `pane`; absent: its executor does not open panes). `state` as its executor last said it
 * (`ready`, `no_workspace`, `not_running`, `not_installed`, `server_unknown`, `off`; a create asks again), `servers` the herdr
 * servers running then, `default` its `pane.default` (`pane` | `headless`: what a create that names
 * it and says no `pane` gets, for a client that declares `session.pane`), `kinds` the harness kinds
 * that may run in a pane there.
 */
export const PlacementPane = Type.Object(
  {
    mux: Type.String(),
    state: Type.Optional(Type.String()),
    servers: Type.Optional(Type.Array(Type.String())),
    default: Type.Union([Type.Literal('pane'), Type.Literal('headless')]),
    kinds: Type.Array(Type.String()),
  },
  { additionalProperties: true },
);
export type PlacementPane = Static<typeof PlacementPane>;

export const PlacementMachineUpdate = Type.Object(
  {
    policy: ExecutorUpdatePolicy,
    state: ExecutorUpdateState,
    managed: Type.Boolean(),
    targetVersion: Type.Optional(Type.String()),
    activeSlot: Type.Optional(Type.Union([Type.Literal('a'), Type.Literal('b')])),
    keeperRestartNeeded: Type.Optional(Type.Boolean()),
    quarantinedVersion: Type.Optional(Type.String()),
    progress: Type.Optional(ExecUpdateProgress),
    errorCode: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
    error: Type.Optional(Type.String()),
    updatedAt: Type.Optional(Type.Number()),
  },
  { additionalProperties: true },
);
export type PlacementMachineUpdate = Static<typeof PlacementMachineUpdate>;

/**
 * Configured concurrency limits reported by an executor (`PlacementMachine.limits`; absent when
 * the executor does not report limits or configures none).
 */
export const PlacementMachineLimits = Type.Object(
  {
    /** Configured cap on concurrent headless harness sessions (`limits.maxConcurrentHarnesses`; absent when unlimited). */
    maxConcurrentHarnesses: Type.Optional(Type.Integer({ minimum: 1 })),
    /** Configured cap on live non-observe bindings per host (`limits.maxBindings`; absent when unlimited). */
    maxBindings: Type.Optional(Type.Integer({ minimum: 1 })),
  },
  { additionalProperties: true },
);
export type PlacementMachineLimits = Static<typeof PlacementMachineLimits>;

/**
 * One machine a session can run on (the `machines` answer): `local` (the daemon's own, always
 * first) and each approved executor machine. `kinds`: the harness kinds it can drive; `instances`:
 * its driven instances (`target`: the name a create names); `lastSeen` while it is away;
 * `observed`: the terminal agents it sees (the local observe child's under `local`).
 */
export const PlacementMachine = Type.Object(
  {
    name: Type.String(),
    machineId: Type.Optional(Type.String()),
    self: Type.Boolean(),
    hostname: Type.Optional(Type.String()),
    /** The network address its executor last joined from (feature `session.create.dispatcher`: a `machine` hint may name a session's executor by this, as by `hostname`). */
    address: Type.Optional(Type.String()),
    /** `maintenance` while `maintenance` is set (whether or not it is connected: `connectionState` says that). */
    state: Type.Union([Type.Literal('ready'), Type.Literal('away'), Type.Literal('maintenance')]),
    maintenance: Type.Optional(MachineMaintenance),
    connectionState: Type.Optional(Type.Union([Type.Literal('connected'), Type.Literal('starting'), Type.Literal('away')])),
    startup: Type.Optional(StartupProgress),
    lastSeen: Type.Optional(Type.Number()),
    kinds: Type.Array(Type.String()),
    defaultCwd: Type.Optional(Type.String()),
    features: Type.Optional(Type.Array(Type.String())),
    instances: Type.Optional(Type.Array(Type.Object({ target: Type.String(), kind: Type.String(), flavor: Type.Optional(Type.String()), native: Type.Optional(HarnessOptions) }, { additionalProperties: true }))),
    /** Feature `session.pane`: it can start an agent in a new herdr tab (absent: it cannot). */
    pane: Type.Optional(PlacementPane),
    observed: Type.Optional(Type.Array(PlacementObserved)),
    /** Executor release SemVer (or host release SemVer on `local` / `self: true`). */
    version: Type.Optional(Type.String()),
    /** Executor version relative to the host's own release version. */
    versionRelation: Type.Optional(ExecutorVersionRelation),
    /** Executor update policy, live status, active slot, quarantine, and error summary. */
    update: Type.Optional(PlacementMachineUpdate),
    /** WebSocket endpoint executors dial for this host (`ws://...` or `wss://...`), derived from `publicUrl` or the listener's own setting. */
    wsUrl: Type.Optional(Type.String()),
    /** Whether this machine's observed terminal list is trusted (`false` when behind without `observe.reliable`; omitted when trusted). */
    observeTrusted: Type.Optional(Type.Boolean()),
    /** Honest warning when `observeTrusted` is `false` (omitted when trusted). */
    observeWarning: Type.Optional(Type.String()),
    /** Configured concurrency limits reported by this executor (absent when unconfigured or not reported). */
    limits: Type.Optional(PlacementMachineLimits),
    /** Number of active headless harnesses currently running on this executor (absent when not reported or while away). */
    activeHarnesses: Type.Optional(Type.Integer({ minimum: 0 })),
    /** What its executor keeps for the agents there, as its last `hello` said: the aio skill per target (and why one was refused), and `aio`. */
    agentTools: Type.Optional(ExecAgentTools),
    /** When its executor's link said hello (epoch ms; while away, its last one's): a new run or a reconnect changes it. */
    helloAt: Type.Optional(Type.Number()),
  },
  { additionalProperties: true },
);
export type PlacementMachine = Static<typeof PlacementMachine>;

/** `machines`'s answer (feature `session.placement`). */
export const MachinesAnswer = Type.Object({ machines: Type.Array(PlacementMachine) });
export type MachinesAnswer = Static<typeof MachinesAnswer>;

/**
 * What the host archives by itself (`sessionRetention`, INVARIANTS SR-1): each rule's window in ms (absent: that rule
 * is off), the sessions it never archives besides the built-in exceptions (`keep`), and its sweeps since the daemon
 * started (`lastSweepAt`, how many it archived by each rule).
 */
export const SessionRetentionStatus = Type.Object(
  {
    enabled: Type.Boolean(),
    /** Direct owner conversations stay open until an explicit owner or host action. */
    manualOwnerSessions: Type.Optional(Type.Boolean()),
    deadAfterMs: Type.Optional(Type.Number()),
    endedAfterMs: Type.Optional(Type.Number()),
    keep: Type.Array(Type.String()),
    sweepEveryMs: Type.Number(),
    lastSweepAt: Type.Optional(Type.Number()),
    archived: Type.Object({ deadAtStart: Type.Number(), ended: Type.Number() }),
  },
  { additionalProperties: true },
);
export type SessionRetentionStatus = Static<typeof SessionRetentionStatus>;

/** `status`'s answer (feature `host.status`). */
export const HostStatusAnswer = Type.Object({ sessionRetention: SessionRetentionStatus }, { additionalProperties: true });
export type HostStatusAnswer = Static<typeof HostStatusAnswer>;


/**
 * `session.create`'s answer: the new session's key (`s:<agent>:<12 base32>`, the same for the same
 * principal and `opId`), `created` (false: it existed, a retry after the answer was lost),
 * `checked` (false: the machine's executor is too old to check the directory before the first
 * open; a refusal then ends the first turn `start_failed` with the same code), its `placement`
 * before the harness opened, and the first input's admission when one was sent.
 */
export const SessionCreateAnswer = Type.Object({
  sessionKey: Type.String(),
  created: Type.Boolean(),
  checked: Type.Boolean(),
  placement: Type.Optional(Placement),
  /** The first message's admission (`disposition` as an `input` answers it), or `rejected` with why (the session stays created). */
  input: Type.Optional(Type.Object({ inputId: Type.String(), disposition: Type.String(), error: Type.Optional(Type.Object({ code: Type.String(), message: Type.String() })) })),
  /** Feature `session.pane`, only when the create said `pane` or took the machine's `pane.default`: what runs the harness (`pane`: its terminal UI in a herdr tab). */
  hosting: Type.Optional(Type.Union([Type.Literal('headless'), Type.Literal('pane')])),
  /**
   * Feature `session.pane`, when a pane was asked for and is being used: `started` (the terminal UI is
   * up), `waiting` (at a startup screen the person answers in the tab), `pending` (it starts with
   * the first message), `failed` with `error` (`pane_start_failed`; the session is kept). The pane
   * itself is `placement.pane` once it is bound.
   */
  paneStart: Type.Optional(
    Type.Object({
      state: Type.Union([Type.Literal('started'), Type.Literal('waiting'), Type.Literal('pending'), Type.Literal('failed')]),
      pane: Type.Optional(ObservePane),
    /** Herdr tab and workspace/tab labels for a hand-opened herdr session (OV-8 metadata only). */
    tab: Type.Optional(PlacementTab),
      error: Type.Optional(Type.Object({ code: Type.String(), message: Type.String(), detail: Type.Optional(Type.Record(Type.String(), Type.Unknown())) })),
    }),
  ),
  /** Feature `session.pane`: `pane: true` ran headless, and why (`reason` as `herdr_unavailable` / `pane_unsupported` say it). */
  paneSkipped: Type.Optional(Type.Object({ reason: Type.String(), message: Type.String() })),
  /**
   * Feature `session.create.preset`: the saved preset a new session was filled from, by its name and
   * scope (`machine` absent: all machines); `default` when the create named none and it is the
   * default preset (feature `session.create.preset.default`).
   */
  preset: Type.Optional(Type.Object({ name: Type.String(), machine: Type.Optional(Type.String()), default: Type.Optional(Type.Literal(true)) })),
  /**
   * Feature `session.create.dispatcher`, when the create named a `dispatcher` and made the session:
   * `recorded` (its upstream is that session, `sessionKey`), `unknown` (no one session it knows
   * matches), or `not_allowed` (the caller may not name that session; no `sessionKey`, so a refusal does not tell what exists).
   */
  dispatcher: Type.Optional(
    Type.Object({
      state: Type.Union([Type.Literal('recorded'), Type.Literal('unknown'), Type.Literal('not_allowed')]),
      sessionKey: Type.Optional(Type.String()),
    }),
  ),
});
export type SessionCreateAnswer = Static<typeof SessionCreateAnswer>;

/**
 * One model name a machine knows (`models`): `name` as `session.create` takes it, `source`
 * (`preset` | `instance` | `catalog`: the machine's model resolver lists it, docs/HOSTS.md §4.24; a
 * catalog name a config name has too is `catalog:<name>`), `harness` the kind it runs on, the model
 * id and effort it gives when the config (or the catalog) says, `ready` (false with `why`: for
 * example the instance cannot be built, the machine has no instance of that kind, or the catalog
 * says "not signed in"), `otherHarness` (with `sessionKey`: another kind than the session's).
 */
export const ModelEntry = Type.Object(
  {
    flavor: Type.Optional(Type.String()),
    native: Type.Optional(HarnessOptions),
    name: Type.String(),
    source: Type.String(),
    harness: Type.String(),
    model: Type.Optional(Type.String()),
    effort: Type.Optional(Type.String()),
    profile: Type.Optional(Type.String()),
    description: Type.Optional(Type.String()),
    /** Feature `session.context.limit` (SI-8): model context window size in tokens when declared by the catalog or config. */
    contextWindow: Type.Optional(Type.Integer({ minimum: 1 })),
    ready: Type.Boolean(),
    why: Type.Optional(Type.String()),
    otherHarness: Type.Optional(Type.Boolean()),
    /** A catalog name's provider as its resolver says it (`CatalogProvider`): an endpoint by its name, or the machine's sign-in. */
    provider: Type.Optional(CatalogProvider),
    /** A catalog name's own roles (`RunAliases`), as its resolver says them: what a session on it runs them with unless `session.create.aliases` says otherwise. */
    aliases: Type.Optional(RunAliases),
  },
  { additionalProperties: true },
);
export type ModelEntry = Static<typeof ModelEntry>;

/**
 * `models`'s answer: the machine asked, when the list was made (`at`), `stale` (an away machine's,
 * from what it said last), the sources asked and how they answered (`config` always; `catalog` when
 * the machine has a resolver: `ok`, or `failed` with `message`; a machine whose executor answers
 * `none` has none), and the names.
 */
export const ModelsAnswer = Type.Object({
  machine: Type.String(),
  at: Type.Number(),
  stale: Type.Boolean(),
  sources: Type.Array(Type.Object({ source: Type.String(), state: Type.String(), message: Type.Optional(Type.String()) })),
  models: Type.Array(ModelEntry),
  /** Feature `providers` (decision 84): the machine's providers as it reported them last (`ProvidersAnswer.providers`), each with its models; their details (contents, values, home, usedBy, account) for the owner alone (`providerForOthers`). */
  providers: Type.Optional(Type.Array(Type.Record(Type.String(), Type.Unknown()))),
});
export type ModelsAnswer = Static<typeof ModelsAnswer>;

/**
 * One earlier session (`SessionsPastAnswer.sessions`): `hosted` (a session of this daemon: its key,
 * agent and state) or `native` (a harness's own session on that machine this daemon never hosted),
 * where it ran (`machine`, `cwd` with the home as `~`, `kind`, its `nativeId` without the machine
 * prefix), its `title` and where that came from (`topic`: the topic's; `session`: the title it was
 * created with; `native`: the harness's own; `first_message`: the first line of its first
 * message, 80 characters), when it began (`createdAt`, when known) and last changed (`lastAt`, the
 * listing's order), and a native transcript's size (`bytes`).
 */
export const PastSession = Type.Object(
  {
    hosted: Type.Optional(Type.Object({ sessionKey: Type.String(), agent: Type.Optional(Type.String()), state: Type.String() }, { additionalProperties: true })),
    /**
     * A native session agents-io does not host. `live` (§4.5 step 2): a terminal process on that
     * machine holds it now (its `observed` entry's `ref`, and its pane in the `ObservePane` shape when
     * it runs in one), so a display can offer Follow rather than Resume.
     */
    native: Type.Optional(
      Type.Object({ live: Type.Optional(Type.Object({ ref: Type.String(), pane: Type.Optional(ObservePane) }, { additionalProperties: true })) }, { additionalProperties: true }),
    ),
    machine: Type.String(),
    cwd: Type.Optional(Type.String()),
    kind: Type.Optional(Type.String()),
    nativeId: Type.Optional(Type.String()),
    title: Type.Optional(Type.String()),
    titleSource: Type.Optional(Type.Union([Type.Literal('explicit'), Type.Literal('topic'), Type.Literal('session'), Type.Literal('native'), Type.Literal('first_message')])),
    createdAt: Type.Optional(Type.Number()),
    lastAt: Type.Number(),
    bytes: Type.Optional(Type.Number()),
    /**
     * Feature `sessions.where` (INVARIANTS SI-1): what ran the session, so a row is badged without a
     * second request. hosted: its `placement.hosting`. native: while `native.live`, `pane` when it runs in one, else `terminal` (decision 68); else
     * `unknown` (what its own file says comes with `session.info`). A display badges a native entry
     * "earlier, not running" or "live terminal", never "headless": nothing read it.
     */
    hosting: Type.Optional(Type.Union([Type.Literal('headless'), Type.Literal('pane'), Type.Literal('terminal'), Type.Literal('unknown')])),
    /** Feature `session.running` (SI-7): hosted: its `placement.running`. native: true while `native.live`, else false where the machine's `observed` list was read. Absent when it cannot be told. */
    running: Type.Optional(Type.Boolean()),
    /** Feature `session.adopt` (observe-only §15.5): whether chat is available (`adopted`, `adoptable`, `not_readable`). */
    chat: Type.Optional(ChatAvailability),
    /**
     * The cheap launch fields (feature `sessions.where`), each absent when nothing here knows it:
     * `version` what the harness said it is when it was last probed; `model` the model id it ran
     * (hosted: the latest its harness reported); `effort` the effort set for it. What the session was
     * *started* with, with a basis per field, is `session.info`'s (a later increment); these are what
     * a listing already holds.
     */
    version: Type.Optional(Type.String()),
    model: Type.Optional(Type.String()),
    effort: Type.Optional(Type.String()),
    /** Feature `session.archive`: a hosted session put away (`session.archive`); absent otherwise. */
    archived: Type.Optional(Type.Literal(true)),
    /** Feature `dispatches` (EX-9): parent session/native id for a harness-spawned subagent. */
    parent: Type.Optional(Type.String()),
    /** Feature `dispatches` (EX-9): `"subagent"` for a harness-spawned child session. */
    sessionKind: Type.Optional(Type.Literal('subagent')),
    /** Feature `dispatches` (EX-9): count of currently running child dispatches/subagents on a parent session. */
    runningChildren: Type.Optional(Type.Integer({ minimum: 0 })),
  },
  { additionalProperties: true },
);
export type PastSession = Static<typeof PastSession>;

/**
 * `sessions.past`'s answer: one page, newest first; `next` (absent: no more) is the `before` of the
 * next page; `partial` names each machine whose native sessions are left out of it and why
 * (`not_yet`: its executor does not list them, an older `aio-exec` without the feature `past`;
 * `away`: its executor is not connected now; `failed`: its harness's files could not be read, or
 * its executor did not answer, `message` says why; `not_allowed`: the caller may not read them),
 * never guessed.
 */
export const SessionsPastAnswer = Type.Object({
  sessions: Type.Array(PastSession),
  next: Type.Optional(Type.String()),
  partial: Type.Optional(Type.Array(Type.Object({ machine: Type.String(), reason: Type.String(), message: Type.Optional(Type.String()) }, { additionalProperties: true }))),
});
export type SessionsPastAnswer = Static<typeof SessionsPastAnswer>;

/**
 * `session.archive`'s answer (feature `session.archive`): the session, whether it is archived now,
 * and since when (epoch ms of its `session.archived`; absent when it is not).
 */
/**
 * `session.close`'s answer (feature `session.close`, docs/HOSTS.md §4.26): `closed` the agent ended
 * and its tab is closed; `not_running` nothing of agents-io's was left to close; `closing` the agent
 * was asked to end and has not yet (its tab closes when it ends); `pending` the machine did not
 * answer in time (the link dropped, or its executor did not answer: it may still close there):
 * `aio panes clean` shows what is left. `pane`: the tab's pane.
 */
/** What a close did to the tab its agent ran in (`SessionCloseAnswer.tab`, `ExecPaneCloseValue.tab`). */
export const SessionCloseTab = Type.Union([Type.Literal('closed'), Type.Literal('kept')]);
export type SessionCloseTab = Static<typeof SessionCloseTab>;

export const SessionCloseAnswer = Type.Object(
  {
    sessionKey: Type.String(),
    state: Type.Union([Type.Literal('closed'), Type.Literal('not_running'), Type.Literal('closing'), Type.Literal('pending')]),
    pane: Type.Optional(Type.Object({ mux: Type.String(), server: Type.Optional(Type.String()), id: Type.String() }, { additionalProperties: true })),
    /**
     * What became of the tab the agent ran in: `closed` (agents-io opened it, its journal proves it),
     * `kept` (a terminal agents-io did not open: a person's, which their shell holds again). Absent
     * from an older executor's answer, and when nothing ran.
     */
    tab: Type.Optional(SessionCloseTab),
  },
  { additionalProperties: true },
);
export type SessionCloseAnswer = Static<typeof SessionCloseAnswer>;

/**
 * A parked session (feature `session.retire.park`, INVARIANTS PL-14): it retired with work left that waits on the
 * owner or on an event, so it was not put away. Its agent was ended to free the machine; it stays listed, and the
 * next input (the owner's reply, the awaited event) clears this and resumes its conversation (`--resume <native id>`).
 * `line`: its retire line; `what`: what it waits for; `handoff`: the pointer; `because`: `asked` (`--park`),
 * `handoff_open` (its handoff file says work is left), `handoff_unread` (a pointer the CLI could not read, without
 * `--done`), or `owner` (the owner parked it). `at`: when.
 */
export const SessionParked = Type.Object(
  {
    at: Type.Number(),
    line: Type.String(),
    waitsOn: Type.Union([Type.Literal('owner'), Type.Literal('event')]),
    what: Type.Optional(Type.String()),
    handoff: Type.Optional(Type.String()),
    because: Type.Union([Type.Literal('asked'), Type.Literal('handoff_open'), Type.Literal('handoff_unread'), Type.Literal('owner')]),
    /** The owner's inbox letter that says so (only when it waits on the owner). */
    letterId: Type.Optional(Type.String()),
  },
  { additionalProperties: true },
);
export type SessionParked = Static<typeof SessionParked>;

/**
 * Terminal outcome on a confirmed archive. Replaying the operation returns its original receipt
 * without targeting the current terminal. A worker retirement or park can additionally report a
 * deferred, skipped or refused close while its original handoff remains in effect.
 */
export const SessionArchiveClose = Type.Object(
  {
    state: Type.Union([Type.Literal('closed'), Type.Literal('not_running'), Type.Literal('closing'), Type.Literal('pending'), Type.Literal('skipped'), Type.Literal('refused')]),
    pane: Type.Optional(Type.Object({ mux: Type.String(), server: Type.Optional(Type.String()), id: Type.String() }, { additionalProperties: true })),
    tab: Type.Optional(SessionCloseTab),
    code: Type.Optional(Type.String()),
    message: Type.Optional(Type.String()),
  },
  { additionalProperties: true },
);
export type SessionArchiveClose = Static<typeof SessionArchiveClose>;

export const SessionArchiveAnswer = Type.Object(
  {
    sessionKey: Type.String(),
    archived: Type.Boolean(),
    archivedAt: Type.Optional(Type.Number()),
    /** Terminal outcome when applicable. Restores and headless sessions have none. */
    close: Type.Optional(SessionArchiveClose),
  },
  { additionalProperties: true },
);
export type SessionArchiveAnswer = Static<typeof SessionArchiveAnswer>;

/**
 * `session.retire`'s answer (feature `session.retire`, INVARIANTS PL-13). `state`: `retired` (the
 * handoff is settled and the session is put away) or `handing_off` (a session was given the
 * handoff and has not taken it yet: the session retires when it does, within `timeoutMs`; if it
 * does not, the handoff is taken back and goes to the owner's inbox, and the session stays open).
 * `handoff.delivery`: `inbox` (a letter in the owner's inbox), `delivered` (the session took it),
 * `queued` (not taken yet), `none` (the owner retired it and is its upstream: nothing to send).
 * `close`: what happened to its herdr tab (`pending` with a message: it closes when the running
 * turn ends).
 */
export const SessionRetireAnswer = Type.Object(
  {
    sessionKey: Type.String(),
    /** `parked` (PL-14): its work waits on the owner or an event; it is not put away (`parked` says why and on what). */
    state: Type.Union([Type.Literal('retired'), Type.Literal('handing_off'), Type.Literal('parked')]),
    handoff: Type.Object(
      {
        to: Type.String(),
        basis: Type.Union([Type.Literal('to'), Type.Literal('upstream'), Type.Literal('no_upstream')]),
        delivery: Type.Union([Type.Literal('inbox'), Type.Literal('delivered'), Type.Literal('queued'), Type.Literal('none')]),
        itemId: Type.Optional(Type.String()),
        pointer: Type.Optional(Type.String()),
      },
      { additionalProperties: true },
    ),
    timeoutMs: Type.Optional(Type.Integer({ minimum: 0 })),
    archivedAt: Type.Optional(Type.Number()),
    close: Type.Optional(SessionArchiveClose),
    /** With `state: "parked"`: what it waits for and why it was parked rather than put away. */
    parked: Type.Optional(SessionParked),
  },
  { additionalProperties: true },
);
export type SessionRetireAnswer = Static<typeof SessionRetireAnswer>;

/** Where a hosted session's title came from (`SessionInfo.titleSource`, `SessionRenameAnswer.titleSource`, feature `session.rename`). */
export const SessionTitleSource = Type.Union([Type.Literal('explicit'), Type.Literal('topic'), Type.Literal('session'), Type.Literal('native'), Type.Literal('first_message')]);
export type SessionTitleSource = Static<typeof SessionTitleSource>;

/**
 * `session.rename`'s answer (feature `session.rename`, INVARIANTS SI-2): the session and the title
 * it has now (`title`, `titleSource`), or neither after a clear when no fallback title exists.
 */
export const SessionRenameAnswer = Type.Object(
  {
    sessionKey: Type.String(),
    title: Type.Optional(Type.String()),
    titleSource: Type.Optional(SessionTitleSource),
  },
  { additionalProperties: true },
);
export type SessionRenameAnswer = Static<typeof SessionRenameAnswer>;

/** The longest role (`session.role.set`, feature `session.role`), in characters after cleaning. */
export const SESSION_ROLE_MAX = 40;

/**
 * Clean a `session.role.set` role (SI-11): strip control and bidi characters, collapse whitespace
 * runs to one space, trim, and require 1..`SESSION_ROLE_MAX` characters.
 */
export function cleanRole(raw: string): { ok: true; role: string } | { ok: false; message: string; detail: Record<string, unknown> } {
  const cleaned = raw
    .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '\uFFFD')
    .replace(/[\r\n\t\u2028\u2029]+/g, ' ')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001F\u007F-\u009F\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned.length) return { ok: false, message: 'role is empty: give a label such as "coordinator", or clear the role (null / aio role clear)', detail: { reason: 'empty', max: SESSION_ROLE_MAX } };
  const n = [...cleaned].length;
  if (n > SESSION_ROLE_MAX) return { ok: false, message: `role is too long (${n} > ${SESSION_ROLE_MAX} characters): a role is a short label such as "coordinator"`, detail: { reason: 'too_long', max: SESSION_ROLE_MAX } };
  return { ok: true, role: cleaned };
}

/**
 * A role's card (feature `session.role.card`, INVARIANTS SI-12), kept on the host per role label: what the role leads
 * (`scope`, one line) and where its handoff is (`handoff`, a pointer such as `handoffs:app.md@e594b28`). Every session
 * given the role is sent it once.
 */
export const RoleCard = Type.Object(
  {
    scope: Type.Optional(Type.String()),
    handoff: Type.Optional(Type.String()),
  },
  { additionalProperties: true },
);
export type RoleCard = Static<typeof RoleCard>;

/** `session.role.set`'s answer (feature `session.role`, INVARIANTS SI-11): the session and the role it has now (absent after a clear), with the role's card (`session.role.card`) when it has one. */
export const SessionRoleAnswer = Type.Object(
  {
    sessionKey: Type.String(),
    role: Type.Optional(Type.String()),
    card: Type.Optional(RoleCard),
  },
  { additionalProperties: true },
);
export type SessionRoleAnswer = Static<typeof SessionRoleAnswer>;

/**
 * `session.role.handover`'s answer (feature `session.role.handover`, INVARIANTS SI-12): the role, who held it
 * (`from`; absent when nobody did and the role was only given), who holds it now (`to`), what followed to `to`
 * (`moved`: waits the old holder was waiting with, listeners on it, items queued for it or held for the role,
 * sessions whose upstream it was), the notice `to` was given (`notice.itemId`, `notice.delivery`), and the old
 * holder's retire (`retired`: when it was put away, what happened to its tab).
 */
export const SessionRoleHandoverAnswer = Type.Object(
  {
    role: Type.String(),
    from: Type.Optional(Type.String()),
    to: Type.String(),
    handoff: Type.Optional(Type.String()),
    moved: Type.Object(
      {
        waits: Type.Integer({ minimum: 0 }),
        listeners: Type.Integer({ minimum: 0 }),
        items: Type.Integer({ minimum: 0 }),
        children: Type.Array(Type.String()),
      },
      { additionalProperties: true },
    ),
    card: Type.Optional(RoleCard),
    notice: Type.Object({ itemId: Type.Optional(Type.String()), delivery: DeliveryStatus }, { additionalProperties: true }),
    retired: Type.Optional(
      Type.Object(
        {
          sessionKey: Type.String(),
          archivedAt: Type.Optional(Type.Number()),
          close: Type.Optional(SessionArchiveClose),
        },
        { additionalProperties: true },
      ),
    ),
  },
  { additionalProperties: true },
);
export type SessionRoleHandoverAnswer = Static<typeof SessionRoleHandoverAnswer>;

const UnknownValue = Type.Literal('unknown');

/** How a `LaunchRecord` field is known (`recorded`, `reported`, `transcript`, `asked`, `probe`, `inferred`, `not_yet`, `unknown`). */
export const InfoBasis = Type.Union([
  Type.Literal('recorded'),
  Type.Literal('reported'),
  Type.Literal('transcript'),
  Type.Literal('asked'),
  Type.Literal('probe'),
  Type.Literal('inferred'),
  Type.Literal('not_yet'),
  Type.Literal('unknown'),
]);
export type InfoBasis = Static<typeof InfoBasis>;

/** Allowlisted CLI/launch flag names that may be recorded in `session.started.flags` / `LaunchRecord.flags` (never arbitrary argv or values). */
export const ALLOWED_LAUNCH_FLAGS: ReadonlySet<string> = new Set([
  '--permission-mode',
  '--setting-sources',
  '--dangerously-skip-permissions',
  '--allow-dangerously-skip-permissions',
  '--sandbox',
  '--ask-for-approval',
  '--full-auto',
  '--model',
  '--effort',
  '--resume',
  '--continue',
  '--cwd',
  '--add-dir',
  '--strict-mcp-config',
  '--mcp-config',
  '--verbose',
  '--output-format',
  '--input-format',
  '--include-partial-messages',
  '--max-turns',
  '--plan',
  '--bypass',
]);

/** Filter harness-reported flags through `ALLOWED_LAUNCH_FLAGS` (deduplicated, bounded to 32 items). */
export function filterLaunchFlags(flags: readonly string[] | undefined): string[] {
  if (!flags?.length) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const f of flags) {
    if (typeof f !== 'string' || !ALLOWED_LAUNCH_FLAGS.has(f) || seen.has(f)) continue;
    seen.add(f);
    out.push(f);
    if (out.length >= 32) break;
  }
  return out;
}

/**
 * What a session was started with (feature `session.info`, INVARIANTS SI-3, SI-6). Every field is
 * present unless explicitly omitted (`agent`, `harness.instance`, `harness.target`, `model`,
 * `modelSource`, `profile`); any unknown value is the literal `"unknown"` with its `basis` entry.
 */
export const LaunchRecord = Type.Object(
  {
    at: Type.Union([Type.Number(), UnknownValue]),
    by: Type.String(),
    agent: Type.Optional(Type.String()),
    machine: Type.String(),
    cwd: Type.String(),
    harness: Type.Object({
      kind: Type.String(),
      instance: Type.Optional(Type.String()),
      target: Type.Optional(Type.String()),
      version: Type.String(),
      client: Type.Union([Type.String(), UnknownValue]),
    }),
    hosting: Type.Union([Type.Literal('headless'), Type.Literal('pane'), Type.Literal('terminal'), UnknownValue]),
    /** Who started it (`Placement.startedBy`), display only; an older daemon's `adopted: true` reads as `person`. */
    startedBy: Type.Union([Type.Literal('host'), Type.Literal('person'), UnknownValue]),
    tab: Type.Union([PlacementTab, Type.Literal('none'), UnknownValue]),
    model: Type.Optional(Type.String()),
    modelSource: Type.Optional(Type.String()),
    profile: Type.Optional(Type.String()),
    modelId: Type.String(),
    effort: Type.String(),
    mode: Type.String(),
    permissionMode: Type.String(),
    flags: Type.Union([Type.Array(Type.String({ maxLength: 64 }), { maxItems: 32 }), UnknownValue]),
    envKeys: Type.Union([Type.Array(Type.String({ maxLength: 128 }), { maxItems: 64 }), UnknownValue]),
    catalog: Type.Union([
      Type.Object({ model: Type.String(), rev: Type.Optional(Type.String()), profile: Type.Optional(Type.String()), profileRev: Type.Optional(Type.String()) }),
      Type.Literal('none'),
      UnknownValue,
    ]),
    launchMaterial: Type.Union([Type.Object({ v: Type.Number(), rev: Type.String() }), Type.Literal('none'), UnknownValue]),
    startedAt: Type.Union([Type.Number(), UnknownValue]),
    lastActiveAt: Type.Union([Type.Number(), UnknownValue]),
    basis: Type.Record(Type.String(), InfoBasis),
  },
  { additionalProperties: true },
);
export type LaunchRecord = Static<typeof LaunchRecord>;

export const SessionCounts = Type.Object({
  messages: Type.Number(),
  turns: Type.Number(),
  steps: Type.Number(),
  requests: Type.Number(),
  subagents: Type.Number(),
  compactions: Type.Optional(Type.Number()),
  outputTokens: Type.Optional(Type.Number()),
});
export type SessionCounts = Static<typeof SessionCounts>;

export const SessionInfoNow = Type.Object(
  {
    harness: Type.Optional(Type.Object({ version: Type.Optional(Type.String()) })),
    model: Type.Optional(Type.String()),
    modelId: Type.Optional(Type.String()),
    effort: Type.Optional(Type.String()),
    mode: Type.Optional(Type.String()),
    permissionMode: Type.Optional(Type.String()),
  },
  { additionalProperties: true },
);
export type SessionInfoNow = Static<typeof SessionInfoNow>;

export type SessionInfoQuery =
  | { sessionKey: string }
  | { machine: string; kind: string; nativeId: string };

/** Feature `session.state`: one authoritative session phase resolved by the daemon so displays never infer it ad hoc. */
export const SessionPhase = Type.Union([
  Type.Literal('running'),
  Type.Literal('waiting'),
  Type.Literal('idle'),
  Type.Literal('ended'),
  Type.Literal('failed'),
  Type.Literal('away'),
  Type.Literal('unknown'),
]);
export type SessionPhase = Static<typeof SessionPhase>;

export const SessionResolvedState = Type.Object({
  phase: SessionPhase,
  reason: Type.String(),
  confirmedAt: Type.Optional(Type.Number()),
  /** Human-readable explanation when `phase` is `'failed'` (e.g. a startup restore failure). */
  detail: Type.Optional(Type.String()),
});
export type SessionResolvedState = Static<typeof SessionResolvedState>;

/** Answer to `session.info` (feature `session.info`, SI-3). */
export const SessionInfoAnswer = Type.Object(
  {
    sessionKey: Type.Optional(Type.String()),
    /** For a hosted session, the same effective name as on SessionInfo. */
    title: Type.Optional(Type.String()),
    titleSource: Type.Optional(SessionTitleSource),
    nativeId: Type.Optional(Type.String()),
    machine: Type.String(),
    createdAt: Type.Union([Type.Number(), UnknownValue]),
    lastAt: Type.Union([Type.Number(), UnknownValue]),
    launch: LaunchRecord,
    now: Type.Optional(SessionInfoNow),
    counts: Type.Union([SessionCounts, UnknownValue]),
    gitBranch: Type.String(),
    running: Type.Optional(Type.Boolean()),
    placement: Type.Optional(Placement),
    /** Feature `session.context`: latest single-message context window occupancy; omitted when unavailable. */
    context: Type.Optional(ContextUsage),
    /** Feature `session.state`: authoritative resolved state with reason and last confirmation timestamp. */
    resolvedState: Type.Optional(SessionResolvedState),
    /** Per-harness CLI command to resume this session when `kind` and `nativeId` are known. */
    resumeCommand: Type.Optional(Type.String()),
    /** Home-shortened path to the harness transcript file when known. */
    transcriptPath: Type.Optional(Type.String()),
  },
  { additionalProperties: true },
);
export type SessionInfoAnswer = Static<typeof SessionInfoAnswer>;

/** One folded file entry in `SessionFilesAnswer` (feature `session.files`, docs/design/session-info §4.5). */
export const SessionFileEntry = Type.Object(
  {
    path: Type.String(),
    changed: Type.Optional(Type.Object({ added: Type.Integer({ minimum: 0 }), removed: Type.Integer({ minimum: 0 }) })),
    read: Type.Optional(Type.Literal(true)),
    /** Present on owner `full`-tier views when the recorded file is outside session `cwd` and declared `extraDirs` (feature `session.diff.outside`, SI-4). */
    outside: Type.Optional(Type.Literal(true)),
    lastAt: Type.Number(),
    lastItemId: Type.Optional(Type.String()),
  },
  { additionalProperties: true },
);
export type SessionFileEntry = Static<typeof SessionFileEntry>;

/** Answer to `session.files` (feature `session.files`, SI-4, PL-6). */
export const SessionFilesAnswer = Type.Object(
  {
    files: Type.Array(SessionFileEntry, { maxItems: 500 }),
    outside: Type.Integer({ minimum: 0 }),
    truncated: Type.Boolean(),
  },
  { additionalProperties: true },
);
export type SessionFilesAnswer = Static<typeof SessionFilesAnswer>;

/** When a run-config change applies: from the next turn; after reopening the harness on the same native session; on a new native session of another kind. */
export const RunConfigApplies = Type.Union([Type.Literal('next_turn'), Type.Literal('next_turn_reopen'), Type.Literal('next_turn_new_context')]);
export type RunConfigApplies = Static<typeof RunConfigApplies>;

/**
 * `session.config`'s answer (and `session.config.set`'s, with `applies`): what the session's next
 * turn runs. `model`: the name chosen for the session (`modelSource`: `preset`, `instance`, `id`;
 * `profile` the preset it came from), else the model id the agent's own run gives (no `modelSource`),
 * null: the harness's default; `modelId`: the model id the next turn passes to the harness; `effort`
 * and `mode` as the next turn runs them; `preset` the one set here, else the agent's; `overridden`:
 * something is set for the session; `presets` the presets there are; `harness` the instance the next
 * turn runs on and what it honours; `caps` the run-config part of `SessionCaps` (left out while not
 * known); `machine` where it runs (it never moves, PL-3).
 */
export const SessionConfig = Type.Object(
  {
    /** Model/provider limit and independent per-session budget. A running terminal reads its environment at launch. */
    window: Type.Optional(Type.Object({
      override: Type.Optional(Type.Integer({ minimum: 1 })),
      inherited: Type.Optional(Type.Integer({ minimum: 1 })),
      provider: Type.Optional(Type.Integer({ minimum: 1 })),
      applies: Type.Union([Type.Literal('launch'), Type.Literal('resume')]),
    })),
    model: Type.Union([Type.String(), Type.Null()]),
    modelSource: Type.Optional(Type.String()),
    profile: Type.Optional(Type.String()),
    modelId: Type.Union([Type.String(), Type.Null()]),
    effort: Type.Union([Type.String(), Type.Null()]),
    mode: Type.Union([Type.Literal('default'), Type.Literal('plan')]),
    preset: Type.Union([Type.String(), Type.Null()]),
    overridden: Type.Boolean(),
    presets: Type.Array(
      Type.Object(
        { name: Type.String(), harness: Type.Optional(Type.String()), kind: Type.Optional(Type.String()), model: Type.Optional(Type.String()), effort: Type.Optional(Type.String()), profile: Type.Optional(Type.String()), description: Type.Optional(Type.String()) },
        { additionalProperties: true },
      ),
    ),
    harness: Type.Object({ instance: Type.String(), kind: Type.String(), plan: Type.Boolean(), compact: Type.Boolean() }, { additionalProperties: true }),
    caps: Type.Object({
      modelSwitch: Type.Optional(SwitchCap),
      /** Continuing this conversation keeps the source open unless the owner explicitly selects retirement. */
      manualClose: Type.Optional(Type.Boolean()),
      effortSwitch: Type.Optional(SwitchCap),
      efforts: Type.Optional(Type.Array(Type.String())),
      attachments: Type.Optional(AttachmentCaps),
      /**
       * Why the model cannot be changed from here, with `modelSwitch: "none"`: `read_only` (its terminal takes no input
       * from here), `older_executor` (its machine's executor declares no terminal controls), `takeover` (the harness's
       * own terminal UI holds it), `harness` (its harness neither switches in-process nor reopens on this session).
       */
      modelSwitchWhy: Type.Optional(Type.Object({ code: Type.String(), message: Type.String() })),
    }),
    /** The provider the session runs with (feature `session.create.provider`), as the machine's `providers` name it; when set. */
    provider: Type.Optional(Type.String()),
    machine: Type.String(),
    applies: Type.Optional(RunConfigApplies),
  },
  { additionalProperties: true },
);
export type SessionConfig = Static<typeof SessionConfig>;


/** `SessionInfo.upstream` (feature `session.upstream`): `IoNoticeUpstream` without a principal id. */
export const SessionUpstream = Type.Union([
  Type.Object({ kind: Type.Literal('owner'), basis: Type.Optional(Type.String()) }),
  Type.Object({ kind: Type.Literal('agent'), sessionKey: Type.String({ minLength: 1 }), basis: Type.Optional(Type.String()) }),
  Type.Object({ kind: Type.Literal('none'), reason: Type.Optional(Type.String()) }),
]);
export type SessionUpstream = Static<typeof SessionUpstream>;

export const SessionInfo = Type.Object({
  sessionKey: Type.String(),
  harness: Type.String(),
  state: Type.String(),
  /** Last durable seq. */
  head: Type.Number(),
  turnId: Type.Optional(Type.String()),
  queued: Type.Number(),
  pendingRequests: Type.Array(Type.String()),
  /** A lane (harness binding) exists in this process. */
  live: Type.Boolean(),
  /** The session's pinned launch (decision 7): its cwd and env keys, never values. */
  launch: Type.Optional(Type.Object({ cwd: Type.Optional(Type.String()), envKeys: Type.Array(Type.String()) })),
  /** Feature `attention`: what is pending in the session now (`Attention`, INVARIANTS LN-11); a daemon without it leaves it out. */
  attention: Type.Optional(Attention),
  /**
   * A terminal agent a person started by hand, adopted through an executor (docs/design/observe-only
   * §2.5): the machine (the part of its native id before `/`), what input it takes, where it runs,
   * and the pane, for a display's join; from its latest `session.bound.observe`.
   */
  observed: Type.Optional(
    Type.Object({ machine: Type.String(), input: Type.String(), where: Type.Optional(Type.String()), pane: Type.Optional(ObservePane), note: Type.Optional(Type.String()) }),
  ),
  /** Feature `session.caps`: what the session can do (`SessionCaps`); absent while unknown, and from a daemon without the feature. */
  caps: Type.Optional(SessionCaps),
  /** Feature `session.placement`: where it runs, on which harness and model (`Placement`); absent from a daemon without the feature. */
  placement: Type.Optional(Placement),
  /** Feature `session.archive`: when it was put away (epoch ms of its `session.archived`); absent when it is not archived. */
  archivedAt: Type.Optional(Type.Number()),
  /** Feature `session.retire.park` (PL-14): it retired with work left that waits on the owner or an event; cleared by its next input. */
  parked: Type.Optional(SessionParked),
  /** When the session ended (epoch ms of its `notice { code: 'session_ended' }`, e.g. an exited or forgotten observed terminal agent); absent while not ended. */
  endedAt: Type.Optional(Type.Number()),
  /**
   * Feature `sessions.where`: its first and latest durable event (epoch ms), from the session index,
   * the same values its `sessions.past` entry has; absent for a session the index has no row for yet
   * (a prepared one before its first event).
   */
  createdAt: Type.Optional(Type.Number()),
  lastAt: Type.Optional(Type.Number()),
  /** Feature `session.rename` (SI-2): the session's title (`explicit` > `topic` > `session` > `native` > `first_message`); absent when none is known. */
  title: Type.Optional(Type.String()),
  /** Feature `session.rename` (SI-2): where `title` came from; always present when `title` is. */
  titleSource: Type.Optional(SessionTitleSource),
  /** First non-empty line of the first user prompt (admitted input or observed `user_message`), from the session index. */
  firstLine: Type.Optional(Type.String()),
  /** Feature `session.context`: latest single-message context window occupancy; omitted when unavailable. */
  context: Type.Optional(ContextUsage),
  /** Feature `session.state`: authoritative resolved state with reason and last confirmation timestamp. */
  resolvedState: Type.Optional(SessionResolvedState),
  /** Feature `dispatches` (EX-9): parent session/native id for a harness-spawned subagent. */
  parent: Type.Optional(Type.String()),
  /** Feature `dispatches` (EX-9): `"subagent"` for a harness-spawned child session. */
  sessionKind: Type.Optional(Type.Literal('subagent')),
  /** Feature `dispatches` (EX-9): count of currently running child dispatches/subagents on a parent session. */
  runningChildren: Type.Optional(Type.Integer({ minimum: 0 })),
  /** Native task runs. A revision changes even when one task replaces another with equal counts. */
  tasks: Type.Optional(SessionTaskCounts),
  /** Feature `session.role` (SI-11): the role the owner gave the session (`session.role.set`); absent when none. */
  role: Type.Optional(Type.String()),
  /** Feature `session.role.card` (SI-12): its role's card (scope, handoff pointer); absent when it has no role or the role no card. */
  roleCard: Type.Optional(RoleCard),
  /**
   * Feature `session.upstream`: the session's direct upstream as notices resolve it (who waits on it,
   * its subagent parent, who dispatched it, else who started it), never a live CLI caller and never a
   * principal id. Absent on a subagent row (`parent` says it). The tree of who leads whom is these
   * links followed upward, to any depth.
   */
  upstream: Type.Optional(SessionUpstream),
});
export type SessionInfo = Static<typeof SessionInfo>;

/**
 * `client.features`'s answer: the features this daemon speaks (as `host.hello` lists them) and its
 * methods (`METHODS`, the catalog: what each is and who may be answered). An older daemon has no
 * `methods`: a client then knows its methods only by its features.
 */
export const ClientFeatures = Type.Object({ features: Type.Array(Type.String()), methods: Type.Optional(Type.Array(MethodEntry)) });
export type ClientFeatures = Static<typeof ClientFeatures>;

/**
 * Answer to a client request: a `ResultFrame`. To a frame whose `opId` the daemon honoured
 * (feature `client.opId`) it adds `opId`; `seq`: the event the command wrote with its kept answer
 * (an input's `input.admitted` / `input.rejected`, an interrupt's `input.cancelled` in the frame's
 * session; a `topic.switch`'s `topic.changed` in the session of `value.topic`), absent when it
 * wrote none: a subscription that has passed it shows the command's effect; `replayed: true`: the
 * answer kept from the first time, nothing was done again.
 */
export const ClientResultFrame = Type.Object({
  ...ResultFrame.properties,
  /**
   * The shared `ResultFrame` error, on the client wire with an optional `detail` (feature
   * `session.create.place`): what the refused value was and what there is instead (`state`,
   * `lastSeen`, `reason`, `path`, `kinds`, `harness`, `sources`, `why`). Hosts, bridges and the
   * host wire neither carry nor read it.
   */
  error: Type.Optional(Type.Object({ code: Type.String(), message: Type.String(), retryable: Type.Optional(Type.Boolean()), detail: Type.Optional(Type.Record(Type.String(), Type.Unknown())) })),
  opId: Type.Optional(OpId),
  seq: Type.Optional(Type.Number()),
  replayed: Type.Optional(Type.Literal(true)),
});
export type ClientResultFrame = Static<typeof ClientResultFrame>;

/** Server → client. */
export const ServerFrame = Type.Union([
  /**
   * Answer to a request (`ClientResultFrame`). Values: input → `{ inputId, disposition }`; subscribe →
   * `{ head, caps?, placement? }` (`caps`: the session's `SessionCaps`, feature `session.caps`, when known;
   * `placement`: its `Placement`, feature `session.placement`); sessions → `SessionInfo[]`; client.features →
   * `ClientFeatures`; machines → `MachinesAnswer`; session.create → `SessionCreateAnswer`; models → `ModelsAnswer`; session.config, session.config.set → `SessionConfig`; sessions.past → `SessionsPastAnswer`; session.archive → `SessionArchiveAnswer`; session.rename → `SessionRenameAnswer`; session.role.set → `SessionRoleAnswer`; session.close → `SessionCloseAnswer`; session.read → `SessionReadAnswer`; topic.list → `Topic[]`; topic.switch →
   * `TopicSwitchResult`; tui.attach → `TuiAttach`; module.connect → the module's value; wait.add, wait.remove, wait.resume →
   * `Wait`; wait.list → `Wait[]`; dispatched.list → `DispatchedAnswer`; deliveries.list → `DeliveriesListAnswer`; notices.read → `NoticesReadResult`; notices.ack → `{ acked }`; others → `{}`. Errors carry the lane's
   * reason as `code` (`forbidden`, `not_eligible`, `no_active_turn`, …; `op_id_conflict`).
   */
  ClientResultFrame,
  /** One event of a subscription; `event.sessionKey` says which. */
  Type.Object({ v: V, type: Type.Literal('event'), event: SessionEvent }),
  /** A subscription ended without the client asking (server shutting down). */
  Type.Object({ v: V, type: Type.Literal('closed'), sessionKey: Type.String(), reason: Type.String() }),
]);
export type ServerFrame = Static<typeof ServerFrame>;

export const CallerWhoamiAnswer = Type.Object({
  session: Type.Union([Type.String(), Type.Null()]),
  agent: Type.Union([Type.String(), Type.Null()]),
  machine: Type.String(),
  scope: Type.Union([Type.Literal('session'), Type.Literal('owner')]),
  isolated: Type.Boolean(),
  via: Type.Optional(Type.Union([Type.Literal('token'), Type.Literal('process'), Type.Literal('local')])),
  harness: Type.Optional(Type.String({ minLength: 1 })),
  /** For a session caller: the limits that bind it and where it stands (`CallerLimits`). */
  limits: Type.Optional(CallerLimits),
});
export type CallerWhoamiAnswer = Static<typeof CallerWhoamiAnswer>;

export const SessionHelloAnswer = Type.Object({
  session: Type.String(),
  agent: Type.Union([Type.String(), Type.Null()]),
  machine: Type.String(),
  scope: Type.Literal('session'),
  isolated: Type.Boolean(),
});
export type SessionHelloAnswer = Static<typeof SessionHelloAnswer>;

export { SessionDiffFileAnswer, SessionFsFindAnswer, SessionFsListAnswer, SessionFsReadAnswer, SessionGitDiffAnswer, SessionGitStatusAnswer, SessionItemDiffAnswer, SessionItemFullAnswer, SessionItemChildrenAnswer };
/** Every client frame type: the methods of the catalog (methods.ts) and the connection frames. */
export const CLIENT_FRAME_TYPES: readonly (MethodName | (typeof CONNECTION_FRAME_TYPES)[number])[] = [...CONNECTION_FRAME_TYPES, ...METHODS.map((m) => m.name)];
export const SERVER_FRAME_TYPES = ['result', 'event', 'closed'] as const;
export { SESSION_BLOB_CHUNK_MAX } from './constants.js';
