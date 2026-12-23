import type { Static, TSchema } from '@sinclair/typebox';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import type { AdminSession, AdminStatus } from './admin.js';
import type { AdminContribution } from './admin-module.js';
import type { Attention } from './attention.js';
import type { ChannelAdapter, RenderedMessage } from './channel.js';
import type { ActivityControl, ActivityReply } from './activity-control.js';
import type { SessionCheckpointArgs, SessionCheckpointAnswer } from './workspace-checkpoint.js';
import type { ClientCommand, ModelsAnswer, ModelsQuery, Placement, PlacementMachine, RunConfigApplies, SessionAdoptAnswer, SessionAdoptArgs, SessionConfig, SessionContinueAnswer, SessionContinueArgs, SessionForkArgs, SessionForkAnswer, SessionConfigSet, SessionCreateAnswer, SessionCreateArgs, SessionArchiveAnswer, SessionCloseAnswer, SessionFilesAnswer, SessionHistoryPage, SessionInfoAnswer, SessionInfoQuery, SessionRenameAnswer, SessionRoleAnswer, SessionsPastAnswer, SessionsPastQuery, WatchDraft } from './client.js';
import type { OutboundStatus, ReplyCheck, ReplyRoute } from './common.js';
import type { DispatchedAnswer, DispatchedQuery } from './dispatch.js';
import type { ExecPaneLabel, PaneStartupPolicy } from './exec-wire.js';
import type { DeliveriesListAnswer, DeliveriesListQuery, FeedDelivery } from './deliveries.js';
import type { IoItemRecord, ItemsListAnswer, ItemsListQuery } from './items.js';
import type { Audience, BodyOf, Level, SessionEvent } from './events.js';
import type { RestoreFailure } from './restore.js';
import type { MethodEntry } from './methods.js';
import type { HarnessAdapter } from './harness.js';
import type { ExternalCallout, ExternalCalloutAnswer, ExternalSender, IdentityEntry, InboundItem, RouteExplanation, ScheduleView, SessionScope, TimerChangeEvent } from './host.js';
import type { InboundEnvelope, InputRecord, Origin } from './inbound.js';
import type { IdentifyArgs, Identity, Policy, TurnContext, TurnDraft } from './policy.js';
import type {
  AppointedDecisionsListAnswer,
  AppointedDecisionsListQuery,
  Appointment,
  AppointmentDraft,
  AppointmentsListAnswer,
  RequestChangeEvent,
  RequestHistory,
  RequestHistoryLookup,
  RequestOverturnArgs,
  RequestOverturnResult,
  RequestsListAnswer,
  Resolver,
} from './requests.js';
import type {
  IoRuleDraft,
  IoRuleTestSample,
  RulesAddResult,
  RulesListArgs,
  RulesListResult,
  RulesRemoveResult,
  RulesSetEnabledResult,
  RulesTestResult,
} from './rules.js';
import type { AgentsListAnswer, ListenTimer } from './reach.js';
import type { RunSpec } from './run.js';
import type { ScheduleDraft } from './schedule.js';
import type { HostSlotsStatus, ReplayProgress } from './slots.js';
import type { Topic } from './topic.js';
import type { SessionDiffFileAnswer, SessionDiffFileQuery, SessionItemDiffAnswer, SessionItemDiffQuery } from './workspace-files.js';
import type { NoticesReadResult, OwnerGroupNotice, OwnerGroupsNoticesReadResult, Wait, WaitAddRequest, WaitNotice } from './wait.js';
import type {
  SessionFsFindAnswer,
  SessionFsFindQuery,
  SessionFsListAnswer,
  SessionFsListQuery,
  SessionFsReadAnswer,
  SessionFsReadQuery,
  SessionGitDiffAnswer,
  SessionGitDiffQuery,
  SessionGitStatusAnswer,
  SessionGitStatusQuery,
} from './workspace-fs.js';
import type { Watch } from './watch.js';

/*
 * A feature of the host as a module (core-slimming G6): what it adds to the deployment (a config
 * section, `host.hello` features, model tools, chat commands) and what it runs, registered by the
 * host's composition root (the daemon's `bundle.ts`). The host assembles its chat command table,
 * its model tool catalog and its `host.hello` features from its own entries and the active
 * modules' entries; a module that is off is not there at all (no tools, no commands, no
 * features). Built-in modules and a third party's are the same shape; `ModuleOrigin` tells them
 * apart in the host's status. A third party's comes from an embedder's registry or from the
 * deployment's config file (the daemon's `modules` entries, imported when the daemon starts).
 * Channel types and harness kinds keep their own contracts (`ChannelModule`, `HarnessModule`).
 *
 * In progress: the daemon reads the manifest (`id`, `kind`, `needs`, `config`, `features`,
 * `mcpTools`, `commands`, `runDefaults`, `cli`, `setup`) and, of the instance, `tools`, `offeredTools`, `commands`,
 * `features`, `status`, `connect`, `start`, `stop` and the hooks `onTurnCompleted`, `inputProfile`, `inputHint`, `onUndispatched`,
 * `onAction`, `resolver`, `identities`, `statusLines`, `scheduledMessage` and `scheduledWake`, and
 * `admin`'s routes and schemas (the executors' approve buttons). The other `hooks`, `admin`'s
 * console keys and `mount`, and `localFrames` were sketched for the Claude Code terminal (G6 step
 * 6), which became a harness capability instead (`HarnessAdapter.takeover`); they are served when a
 * module needs them. Until the daemon serves one, a module that sets it fails to register (`admin`)
 * or to set up (`hooks.<name>`, `localFrames`), naming it, rather than being silently ignored. The built-in
 * modules are the topic titles (step 2), the watch, live and topic tools (step 3), the stranger
 * approval (step 4), the presets (named run defaults: `runDefaults`), the owner's run-config
 * commands (step 5), the north projections (G9: the ACP server with its `aio acp`, and the AG-UI
 * endpoint) and the external MCP endpoint (step 1).
 */

/**
 * Where a registered module comes from: shipped with the host (`builtin`), or someone else's
 * (`module`): an embedder's, or one the deployment's config file names (the daemon's `modules`
 * entries). Both get the same `KernelContext`.
 */
export type ModuleOrigin = 'builtin' | 'module';

/** What a module is. Only `feature` for now; channel types and harness kinds register as `ChannelModule` / `HarnessModule`. */
export type ModuleKind = 'feature';

/** What `ModuleConfig.resolve` gets besides the value. */
export interface ModuleResolveContext {
  /** Where the value is, for messages: the section's key, or the alias path it was read from (`policy.strangers`). */
  where: string;
  /** The alias path the value was read from, when it came from one (the section is absent). */
  alias?: string;
  /** The deployment's environment (the process's over `.env.live`), read-only. SECRET: never put a value in a message. */
  env: Readonly<Record<string, string | undefined>>;
  /**
   * `v` with every string `"env:NAME"` in it replaced by the variable's value. A variable that is
   * not set fails the config: `<where>…: environment variable NAME is not set`.
   */
  substitute(v: unknown, where: string): unknown;
  /** A path from the config: `~` is the home directory, a relative one is relative to the config file. */
  path(p: string): string;
  /**
   * A value elsewhere in the config file, at a dotted path, as written (a copy; undefined when it
   * is not set): for a rule across sections (an external MCP client's principal is none of
   * `policy.owners`). The file schema has checked it. Never put a value in a message.
   */
  valueAt(dotted: string): unknown;
  /**
   * The configured harness instances, by name (`RunSpec.harness`), in config order: for settings
   * that name one (a preset's `harness`). Empty where no config is being resolved (a module
   * resolved alone, from a file with nothing but its own value).
   */
  readonly harnesses: readonly string[];
  /** Fail the config with this message. Messages name keys and variables, never values. */
  fail(msg: string): never;
  /**
   * The tenant whose config this is (docs/design/tenants §2.5); absent for a host's own config.
   * For a tenant not trusted like the operator (`local: false`) `env` holds that tenant's own env
   * file only, `path` fails the config, and a key the host sets for tenants (a listener's address)
   * is the module's to refuse (TN-3).
   */
  readonly tenant?: { readonly name: string; readonly local: boolean };
}

/**
 * A module's section of the host's config file: a top-level key (`section`) holding an object of
 * the module's own keys (`schema`) and `enabled`, which the host adds and owns; the host closes the
 * object (an unknown key is a config error). Present, the module is on unless `enabled` is
 * `false`; absent, the first alias path that is set decides instead (on or off: see `aliases`);
 * with neither, the module is on when `defaultEnabled`. A section may instead be a map of names the
 * deployment chooses (`entries`: the presets' `presets: { <name>: { … } }`). A config change to a
 * section or an alias takes effect at the next start (the console answers `applied: "restart"`).
 */
export interface ModuleConfig<C = unknown> {
  /** The top-level key: ASCII letters, digits and `_`, starting with a letter; never one of the host's own keys. */
  readonly section: string;
  /** The section's own keys, in the order the schema lists them (not `enabled`: the host's). Empty (`{}`) with `entries`. */
  readonly schema: Readonly<Record<string, TSchema>>;
  /**
   * The section is a map from names the deployment chooses to entries of this schema (the presets:
   * `presets: { <name>: { harness, … } }`) instead of an object of the module's own keys: `schema`
   * is then empty, and the section has no `enabled` (any name is an entry's), so present it is on;
   * absent, its aliases and `defaultEnabled` decide as for any section. `resolve` gets the map as
   * written (`{}` when absent) and checks the names. A `modules` entry's `config` is such a map too.
   */
  readonly entries?: TSchema;
  /**
   * Where the settings were before they were the module's, as dotted paths of the config file
   * (`policy.strangers`): read when the section is absent, as valued there (the file schema checks
   * them where they are). The first that is set decides whether the module is on: `aliasEnabled`
   * says, when the module has it; without it, an object with `enabled: false` is off, as a section
   * is, and any other value is on. A path is no other module's section or alias. (A module whose
   * settings keep their old top-level key takes it as its `section`: the external MCP endpoint's
   * `externalMcp`.)
   */
  readonly aliases?: readonly string[];
  /**
   * Whether the value set at an alias path (`alias`) turns the module on: for an old setting whose
   * off value is not `enabled: false` (`policy.strangers: "drop"`). Returns a boolean (anything
   * else fails the config); only for a module with `aliases`.
   */
  aliasEnabled?(value: unknown, alias: string): boolean;
  /** Whether the module is on when neither its section nor an alias is in the file. */
  readonly defaultEnabled: boolean;
  /**
   * The section's value (valid against `schema`, without `enabled`; for `entries`, the map as
   * written; `{}` when absent) or an alias's value as it is there (an object keeps its `enabled`),
   * as the module's settings; called only when the module is on. Throwing (`ctx.fail`) fails the
   * config.
   */
  resolve(raw: unknown, ctx: ModuleResolveContext): C;
}

/**
 * What one name of a module's named run defaults gives (`ModuleRunDefaults.resolve`; a preset): a
 * harness instance with a model and effort over that instance's own. A run that takes it runs on
 * that instance as its agent still (the agent's cwd, instructions and tools).
 */
export interface NamedRunDefaults {
  /** The harness instance: one the host configured (`ModuleResolveContext.harnesses`). */
  harness: string;
  /** Over the instance's model (`RunSpec.model`). */
  model?: string;
  /** Over the instance's effort (`RunSpec.effort`). */
  effort?: string;
  /** Named profile on the harness instance (`harnesses.<name>.profiles` or built-in). */
  profile?: string;
  /** One line a listing shows next to the name (`/preset`). */
  description?: string;
}

/**
 * Named run defaults a module provides (the presets): what the host's config and requests name by
 * name (the daemon: an agent's `preset`, `run.start` `overrides.preset`, a session's preset set
 * through `KernelContext.runConfig.set`, the listing `runConfig.presets()`). The host asks them
 * without running the module, from what its config section resolved to (`config`; undefined
 * without a section): while the config resolves (an agent naming one, right after the module's
 * section resolved) and while it runs (a turn's plan, a task run's overrides). At most one
 * registered module provides them; with none, or with that module off, every name is unknown (a
 * config naming one fails, saying so). Synchronous, quick and pure: the same `config` and name give
 * the same answer.
 */
export interface ModuleRunDefaults<C = unknown> {
  /** The names it gives, in the order they are listed (the config's). */
  names(config: C): readonly string[];
  /** What `name` gives; undefined for a name it does not give. The host checks the answer (a configured instance, strings). */
  resolve(config: C, name: string): NamedRunDefaults | undefined;
}

/**
 * A model tool a module adds to the host's MCP endpoint, next to the host's own (`send_message`, …),
 * under the same per-agent switch (`agents.<name>.tools`: `true`, or a list naming it; `defaultOn`
 * also offers it to an agent whose `tools` is unset).
 */
export interface ModuleToolDef {
  /** The tool's name: lower-case ASCII letters, digits and `_`, starting with a letter; never one of the host's own tools. */
  readonly name: string;
  /** What the model reads: written so that a model uses the tool correctly with no extra prompt. */
  readonly description: string;
  /** The tool's arguments, as a JSON Schema object (`Type.Object({ … })`). */
  readonly input: TSchema;
  /** Only reads (MCP `readOnlyHint`; default false). */
  readonly readOnly?: boolean;
  /** Works only while a turn runs in the caller's session (default true; the host refuses the call otherwise, as for its own tools). */
  readonly needsTurn?: boolean;
  /**
   * Offered by default (default false): while its module is on, to every agent whose
   * `agents.<name>.tools` is unset, also when the top-level `outputTools` is false (then the
   * default-on tools are the only ones that agent gets). An explicit `tools: false` turns it off;
   * a list offers it only when it names it; `tools: true` (or `outputTools: true`) offers every
   * tool anyway. For a tool safe in any turn, whoever started it (the agent mailbox's: the module
   * itself scopes what a turn may do with it).
   */
  readonly defaultOn?: boolean;
}

/** A call of a module's tool, as its handler gets it. */
export interface ModuleToolCall {
  /** The session of the harness binding that called. */
  sessionKey: string;
  /** The running turn, when one runs in the session; always set for a tool that needs one (`ModuleToolDef.needsTurn`). */
  turn?: TurnContext;
  /** The arguments, valid against the tool's `input`. */
  args: Record<string, unknown>;
  /** The side effect's id while a turn runs (`tool:<sessionKey>:<the harness's call id>`): the same for a retried call. */
  operationId?: string;
}

/**
 * Runs a module's tool; the result goes to the model as JSON (`null` for undefined). An error the
 * model should fix is thrown with `name` `ToolError` (the model reads its message); anything else
 * is answered `internal error: <message>`.
 */
export type ModuleToolHandler = (call: ModuleToolCall) => unknown | Promise<unknown>;

/** A chat command a module adds (`/<name> args` from a chat with the deployment), next to the host's own. */
export interface ModuleCommandDef {
  /** The name after `/`: lower-case ASCII letters, digits, `_` and `-`, starting with a letter; never one of the host's own commands. */
  readonly name: string;
  /**
   * Other names that run the same command, with the same handler (`ModuleCommandCall.name` is the
   * one typed): names as `name` is, one module's each. Its one `/help` line covers them
   * (`/model [name], /effort [level] — …`).
   */
  readonly aliases?: readonly string[];
  /** Its line in `/help` (`/name [args] — what it does`), after the host's own lines (unless `helpBefore`). */
  readonly help: string;
  /**
   * One of the host's own commands (`tui`) whose `/help` line its line comes right before, instead
   * of after all of the host's own lines; the lines placed before the same command keep the
   * modules' registration order.
   */
  readonly helpBefore?: string;
  /** Only who may operate the session (`Policy.control`, the owner) runs it; anyone else's `/name` is an ordinary message (default true). */
  readonly ownerOnly?: boolean;
}

/** A chat command of a module, as its handler gets it. */
export interface ModuleCommandCall {
  name: string;
  /** What follows the name, trimmed. */
  args: string;
  /** The session the message is addressed to. */
  sessionKey: string;
  /** The agent of that session's delivery, when the route names one. */
  agent?: string;
  /** The flat conversation the session is a topic of, when it is one. */
  conversation?: string;
  origin: Origin;
  env: InboundEnvelope;
  input: InputRecord;
  /**
   * Queue the compaction command of the harness the session's next turn runs on
   * (`KernelSessionRun.compact`, `HarnessAdapter.compact`: Claude Code `/compact`) as this
   * command's message (its id, origin and reply route), behind anything running: the one text
   * the kernel hands a harness as it is (`channelContext.nativeCommand`, which only the kernel
   * sets), a turn of its own (CT-2). The lane's answer; `unsupported` when that harness declares
   * none, `forbidden` when the sender may not operate the session (for a command anyone may run).
   */
  compact(): Promise<KernelInputResult>;
}

/**
 * Answers a module's command: the reply goes back on the route the command came from, and nothing
 * reaches the session (no turn). Undefined: not a command after all; the message goes on as usual.
 */
export type ModuleCommandHandler = (call: ModuleCommandCall) => Promise<{ ok: boolean; reply: string } | undefined>;

/** What a module's click handler answers (`ModuleHooks.onAction`). */
export type ModuleActionResult = { ok: true } | { ok: false; reason: string };

/** A topic change, as a module's hook gets it. */
export interface ModuleTopicChange {
  conversation: string;
  from?: Topic;
  to: Topic;
  /** `to` was just created. */
  created: boolean;
}

/** What a handover of a turn to another topic did (`KernelContext.topics.rotate` / `switch`). */
export interface ModuleTopicHandover {
  /** The topic now current, which got the turn's messages. */
  topic: Topic;
  /** The topic left. */
  previous?: Topic;
  /** The input ids as handed to `topic`. */
  handed: string[];
}

/** How a watch the kernel was asked to create ended (`KernelContext.watches.add`). */
export type KernelWatchResult = { ok: true; watch: Watch } | { ok: false; code: string; message: string };

/** How a watch the kernel was asked to remove ended (`KernelContext.watches.remove`). */
export type KernelUnwatchResult = { ok: true; removed: boolean } | { ok: false; code: string; message: string };

/** Result of a session-scoped agent RPC dispatched through `KernelContext.agentRpc`. */
export type KernelAgentRpcResult =
  | { ok: true; value: unknown }
  | { ok: false; code: string; message: string; retryable?: boolean; detail?: Record<string, unknown> };

/** Witnessed observed session identity forwarded alongside `op`/`body` when `token` is absent (`agent.rpc.as`). */
export type KernelAgentRpcAs = {
  session: string;
  harness?: string;
};

/** Request passed to `KernelContext.agentRpc` (exactly one of `token` or `as` required). */
export type KernelAgentRpcRequest = {
  token?: string;
  as?: KernelAgentRpcAs;
  op: string;
  body: unknown;
  machineId: string;
  signal?: AbortSignal;
};

/** How a schedule the kernel was asked to set ended (`KernelContext.schedules.add` / `addAs`). */
export type KernelScheduleResult = { ok: true; schedule: ScheduleView } | { ok: false; code: string; message: string };

/** How a schedule the kernel was asked to remove ended (`KernelContext.schedules.remove` / `removeAs`). */
export type KernelUnscheduleResult = { ok: true; removed: boolean } | { ok: false; code: string; message: string };

/** How a turn ended (`turn.completed.status`; never `not_started`: a turn that never began is not reported, IN-10). */
export type ModuleTurnStatus = Exclude<Extract<SessionEvent['body'], { t: 'turn.completed' }>['status'], 'not_started'>;

/**
 * What a module hooks into. The daemon serves `onTurnCompleted`, `inputProfile`, `inputHint`, `onUndispatched`,
 * `onAction`, `resolver`, `identities`, `statusLines`, `scheduledMessage` and `scheduledWake`; a module that sets any
 * other fails to set up, naming it (see the file comment). Each says which feature it is for.
 */
export interface ModuleHooks {
  /**
   * An input no rule dispatched and no host took (dropped, or only recorded as context), after it
   * was routed: for every module in registration order, each awaited, from when the daemon runs
   * (inputs come in once its channels run, before the modules' `start`) to the end (its stop too,
   * until it refuses inbound). `addressed`: the input addresses the deployment (a DM, an @ of one
   * of its accounts, a click: what a binding's `mentions: ["self"]` matches), unless the adapter
   * says it does not (`admission: "observe"`, a reaction). A throw or a rejected promise is logged
   * (`module <id>: onUndispatched failed: …`); the next module still hears it. The stranger
   * approval: a stranger's message to ask the owner about.
   */
  onUndispatched?(a: { env: InboundEnvelope; origin: Origin; input: InputRecord; addressed: boolean }): void | Promise<void>;
  /**
   * Clicks on buttons whose action id starts with `prefix` (a non-empty string no other module's
   * prefix starts, or is the start of: the stranger cards' `aio:stranger:`), before the click is
   * routed and after the kernel's own buttons (approvals, questions, stop) are told apart, for
   * clicks that are not the deployment's own echo or dropped by the adapter. A result means it was
   * handled: nothing is routed, and the click's result is it (a `reason` that is not a string is
   * `refused`). Undefined routes the click as usual (a binding's `actionPrefix`). A throw is the
   * click's error, as the ingress's own would be. Served from when the daemon runs to the end. The
   * stranger approval: the owner's answer on a card.
   */
  onAction?: { prefix: string; handle(a: { actionId: string; env: InboundEnvelope; origin: Origin }): ModuleActionResult | undefined | Promise<ModuleActionResult | undefined> };
  /**
   * A turn of a session ended, whatever its status (not a task run's turn, nor one that never began:
   * `not_started`, IN-10): called right after its
   * `turn.completed` is in the session's log, from when the daemon runs until it stops its modules,
   * for every module in registration order; a turn an `outbound.scoped` host checks (U20, its
   * `turn.started.checked`) once its checked answers settled (past the host's exit check, or held),
   * at most the host's outbound timeout and 5 s later. Return at once (start the work, don't await
   * it): a throw or a rejected promise is logged, nothing else. Topic titles.
   */
  onTurnCompleted?(a: { sessionKey: string; turnId: string; status: ModuleTurnStatus }): void;
  inputProfile?(sessionKey: string, input: InputRecord): 'restricted' | 'bypass' | undefined;
  /** A conversation's current topic changed. */
  onTopicChanged?(c: ModuleTopicChange): void;
  /**
   * Who answers a request of a turn (`ctx`), before the local policy's resolver: the first module,
   * in registration order, that gives one decides; with none, the local policy's (`Policy.resolve`
   * of the built-in policy) does. A connected host whose hello lists `resolve` is asked before
   * both, and they decide when it cannot answer; an embedder's own `Policy.resolve` replaces both.
   * Synchronous and quick; a throw is the policy's error (the lane denies the request). Served
   * from when the daemon runs to the end. The stranger approval: a guest's turn asks the owner.
   */
  resolver?(ctx: TurnContext, req?: BodyOf<'request.opened'>, native?: unknown): Resolver | undefined;
  /**
   * The run of a session's next turn, over what the agent's policy planned. (What the owner set
   * for a session, a preset too, is the kernel's to apply: `KernelContext.runConfig`.)
   */
  planRun?(a: { sessionKey: string; run: RunSpec; draft: TurnDraft }): RunSpec;
  /** The adapter a session's instance runs on instead of its own (a native terminal holding the session). */
  harnessFor?(a: { sessionKey: string; instance: string }): HarnessAdapter | undefined;
  /**
   * A line the inputs routed to a conversation's current topic carry for the model
   * (`channelContext.topicTools`: how to move between topics), for the agent the input goes to
   * (undefined: the deployment's default agent); undefined for none. Asked for every such input,
   * from when the daemon runs (its stop too), of every module in registration order: the lines
   * given are joined with a newline. Synchronous and quick; a throw is logged and gives no line.
   * The topic tools.
   */
  inputHint?(agent: string | undefined): string | undefined;
  /**
   * Lines `/status` shows for a session, right after the line of what it runs (agent, harness,
   * model) and before its working directory: of every module in registration order, from when
   * the daemon runs to the end. Synchronous and quick; a throw is logged and gives no line, and so
   * is anything but an array (entries that are not strings are left out). The owner's run-config
   * commands: its Plan mode and the owner's profile switch.
   */
  statusLines?(sessionKey: string): string[];
  /**
   * A `message` schedule fires (`KernelContext.schedules`; SC-1: once per firing): `true` when the
   * module sent it itself, as one of its own principals (the external MCP endpoint: a client's
   * schedule, `schedule.createdBy` its principal, goes out as that client's `send_message`, through
   * its checks); `false` for a schedule that is not its own. A peer's schedule (set through
   * `schedules.addAs`, `schedule.module` the module's id) is asked of that module only: `false`, no
   * hook, or the module being off ends the firing (recorded as failed, SC-1; the schedule is kept, a
   * one-shot at that time for the next start), and it is never sent as the daemon's (SC-3). Anyone
   * else's (the owner's, a host's, an agent's) is asked of every module in registration order until
   * one answers `true`; when none does, the kernel sends it. A throw or a rejected promise is the
   * firing's failure. An error with `final: true` (trying again
   * cannot deliver it: held, denied, out of the client's scope, no channel) ends the firing, recorded
   * as failed, and the schedule moves to its next time; any other is tried again with the same
   * operationId after a growing wait, and at the next start (SC-1). The daemon fires schedules from
   * after the modules' `start` until before their `stop`; called outside that, it throws (the firing
   * is redone at the next start), never sending a module's schedule as the daemon's.
   */
  scheduledMessage?(a: { schedule: ScheduleView; operationId: string }): Promise<boolean> | boolean;
  /**
   * A peer's wake fires (`action: "host"`, set through `schedules.addAs`, `schedule.module` the
   * module's id; SC-3): `true` when the module still acts for it (the external MCP endpoint: the
   * client is configured and its `schedule:` scope still has the route), and the kernel hands it to
   * the host as usual (an item in the host inbound queue); `false`, no hook, or the module being off
   * ends the firing (recorded as failed, SC-1; the schedule is kept as for `scheduledMessage`):
   * nothing goes to the host. A throw is the firing's failure as for `scheduledMessage` (`final:
   * true` ends it, anything else is tried again later).
   * Asked only of the module the schedule was set through, from after the modules' `start` until
   * before their `stop`.
   */
  scheduledWake?(a: { schedule: ScheduleView; operationId: string }): Promise<boolean> | boolean;
  /**
   * The module's identity map entries when the daemon starts (`KernelContext.router.setExtraIdentities`
   * replaces them later): asked once, when the kernel is ready and before any input is identified
   * (before the channels run). They rank below the configured identities and a host's map, which
   * win for the same channel identity. A throw, or anything but an array, fails the start. The
   * stranger approval: its guests.
   */
  identities?(): IdentityEntry[];
}

/**
 * A local socket connection a module took (`ModuleInstance.connect`): from the frame's answer on,
 * it carries the module's own protocol as JSON values both ways (one per line on the Unix socket,
 * one per message on the console's `/ws`), until either end closes it or the daemon stops.
 */
export interface ModuleConnection {
  /** Write one JSON value. False when the connection is gone, or its buffer is full (then wait for `drained`). */
  send(value: unknown): boolean;
  /** Resolves when writing may go on, or once the connection is gone. */
  drained(): Promise<void>;
  /**
   * Hear the values the far end writes, in order (one listener; values that came before it was set
   * are kept for it). A line that is not JSON is dropped.
   */
  onValue(fn: (value: unknown) => void): void;
  /** Aborted when the connection is gone: either end closed it, or the daemon stops. */
  readonly signal: AbortSignal;
  /** Close it after what was written is flushed. */
  close(): void;
}

/**
 * A command a feature module adds to the host's CLI (`ModuleManifest.cli`): `aio <name> [options]
 * [positionals]`. The CLI parses the options (its common `--config`, `--env-file`, `--socket` and
 * the command's own `options`; anything else is a usage error, exit 2) and calls `run`, whose answer
 * is the exit code.
 */
export interface ModuleCliCommand {
  /** What follows `aio <name>` in the CLI's help: its options, and in a few words what it does. */
  readonly usage: string;
  /** Its own options (long names: lower-case letters, digits and `-`), a string value or a flag. */
  readonly options?: Readonly<Record<string, 'string' | 'boolean'>>;
  run(a: ModuleCliArgs): Promise<number>;
}

/** What a module's CLI command gets (`ModuleCliCommand.run`). */
export interface ModuleCliArgs {
  /** The options given (the common ones too), by long name. */
  readonly options: Readonly<Record<string, string | boolean | undefined>>;
  /** What follows the options. */
  readonly positionals: readonly string[];
  /** The process's environment. */
  readonly env: Readonly<Record<string, string | undefined>>;
  /**
   * The daemon's local socket: `--socket`, else `$AIO_SOCKET`, else the config's `socketPath`
   * (reading the config: `--config`, `$AIO_CONFIG`, `./aio.config.json`; a config that does not
   * load throws, which the CLI reports as a usage error).
   */
  socket(): string;
}

/** A local socket frame a module answers (`tui.attach`); not served yet. */
export type ModuleFrameHandler = (frame: Record<string, unknown>, from: { origin: Origin; host: boolean }) => Promise<KernelOutcome>;

/** Options passed to `ModuleInstance.stop` during shutdown or planned two-slot handover. */
export interface ModuleStopOptions {
  /** True during a planned two-slot host handover (flush graceful close frames before tearing down listeners). */
  handover?: boolean;
}

/** What a module's `setup` returns: the handlers of what its manifest declares, and what it runs. */
export interface ModuleInstance {
  /** A handler for each of the manifest's `mcpTools`, by name (exactly those). */
  tools?: Readonly<Record<string, ModuleToolHandler>>;
  /**
   * Which of the manifest's `mcpTools` the host's endpoint offers now (default: all of them): for a
   * tool the model cannot use without something that comes and goes (the live tools: a running
   * channel that can open a live, or for `live_say` / `live_leave` a live that runs). Asked at
   * every request a harness sends the endpoint, so a tool appears on the harness's next
   * `tools/list` once it can be used, and is gone from the next one after; one not offered at a
   * request is not callable in it either. Names that are not the manifest's are ignored; a throw
   * offers none of its tools (logged).
   */
  offeredTools?(): readonly string[];
  /** A handler for each of the manifest's `commands`, by name (exactly those; its `aliases` run the same handler). */
  commands?: Readonly<Record<string, ModuleCommandHandler>>;
  hooks?: ModuleHooks;
  localFrames?: Readonly<Record<string, ModuleFrameHandler>>;
  /**
   * Which of the manifest's `features` it advertises now (default: all of them while it runs): for
   * a module that runs without what a feature promises (an endpoint that could not listen: logged,
   * not fatal). Names that are not the manifest's are ignored.
   */
  features?(): readonly string[];
  /** What the host's status (`GET /api/status` `modules[]`) shows of it; plain JSON (undefined: nothing). */
  status?(): unknown;
  /** Optional replay progress snapshot folded into the host's health probe. */
  replayProgress?(): ReplayProgress;
  /**
   * The machines other than the host's own (feature `session.placement`; docs/HOSTS.md §4.19): at
   * most one running module provides them (the executors module). Asked at every `machines` frame
   * and `KernelContext.placement.machines()`, from what it keeps (no network): quick, never throws
   * for a machine that is away.
   */
  placement?: ModulePlacement;
  /**
   * A local socket connection asks to be the module's (the client frame `module.connect` naming its
   * id; `hello` as the far end sent it, unchecked JSON): answer `{ ok: true, value }` to take it
   * (the frame's result carries `value`, and from then on the connection is `conn`), or
   * `{ ok: false, code, message }` to leave it a client connection (`conn` unused). A throw is
   * answered `internal`. Who may take a connection is the module's to check: anyone who can open
   * the socket may ask (the local user, SE-2), so a module stamps nothing on its word alone. Asked
   * from the modules' `start` until their `stop`; a connection that said `host.hello` or subscribed
   * is refused before (`forbidden`). The daemon closes the module's connections when it stops.
   */
  connect?(hello: unknown, conn: ModuleConnection): Promise<KernelOutcome> | KernelOutcome;
  /** After the host's channels and local socket run; throwing fails the start. */
  start?(): Promise<void>;
  /**
   * Optional Phase A handover hook called before channels and listeners close so slow local
   * helpers (e.g. local executor subprocesses) can stop while sockets remain open.
   */
  prepareHandover?(): Promise<void>;
  /** When the host stops, in reverse registration order, before its channels and lanes; bounded by the host. */
  stop?(o?: ModuleStopOptions): Promise<void>;
}

/**
 * What a module that runs sessions on other machines says of them (`ModuleInstance.placement`). A
 * machine named `local` is the host's own (its local observe child): the kernel merges its
 * `observed` into its own `local` entry instead of listing a second one.
 */
export interface ModulePlacement {
  machines(): PlacementMachine[];
  /** Mirror a committed title to a currently bound tab on its existing link, if supported. */
  paneLabel?(machine: string, sessionKey: string, instance: string, change: Omit<ExecPaneLabel, 't' | 'bid'>): void;
  /**
   * Feature `session.create.place`: the adapter that runs sessions on `target` (an instance of that
   * machine's executor config) of `machine`, one per `(machine, target)`: its id is
   * `@<machine>/<target>`, so a session's native id is found again after a restart. `cwdOf` is the
   * directory a session was created in (as written; absent: the machine's default). `paneOf`
   * (feature `session.pane`): the session runs in a new herdr tab there (its label), so its first
   * open carries `pane`; undefined: headless. `namedOf` (feature `models`): the catalog name the
   * session's next turn runs, so its `open` and each `startTurn` carry it as `namedModel` (a name,
   * never settings, PL-2); undefined: none.
   */
  adapterFor?(machine: string, target: string, o: { cwdOf(sessionKey: string): string | undefined; paneOf?(sessionKey: string): { server?: string; managed?: boolean; label?: string; startupPolicy?: PaneStartupPolicy } | undefined; namedOf?(sessionKey: string): string | undefined }): HarnessAdapter;
  /**
   * Ask a machine (feature `session.create.place`; the executor query `q`, docs/HOSTS.md §4.14):
   * `place.check` `{ cwd?, target?, kind? }` answers `{ cwd, target?, kind? }` (home shortened) or
   * rejects with `{ code, message, detail? }` (`cwd_refused`, `harness_unavailable`); with `pane:
   * true` (only to a machine that lists `pane`) also `pane: { state, server }` or
   * `herdr_unavailable` / `pane_unsupported`. Only for a machine whose executor lists the feature
   * `query`; a machine away rejects `machine_away`.
   *
   * Feature `models` (docs/HOSTS.md §4.24, only to a machine whose executor lists `models`):
   * `models.list` `{}` answers `{ source: { state, message?, stderr? }, models: [...] }`;
   * `place.check` with `namedModel` also resolves that name there (`model`, the display fields and
   * env keys only, PL-2; or `model_unknown`, `model_unavailable`, `model_source_failed`,
   * `model_source_invalid`), and with `sessionKey` and `instance` (host-side names, never sent) the
   * module puts that session's binding id there as `bid`, so the answer's `process` says whether
   * the name needs a new harness process for it.
   *
   * Feature `past` (docs/HOSTS.md §4.23, only to a machine whose executor lists `past`):
   * `past.list` `{ cwd?, under?, kind?, before?, limit }` answers that machine's own earlier harness
   * sessions, titles included (`{ sessions, next?, failed? }`, `exec-wire.ts` `ExecQueryResult`);
   * asked only for a reader allowed them (an owner or a host, OV-8), never stored.
   */
  query?(machine: string, op: 'place.check' | 'models.list' | 'past.list' | 'past.info.get' | 'pane.tabs' | 'pane.screen.check' | 'session.item.diff' | 'session.diff.file' | 'session.item.full' | 'session.item.children' | 'workspace.checkpoint' | 'workspace.git.status' | 'workspace.git.diff' | 'workspace.fs.list' | 'workspace.fs.read' | 'workspace.fs.find' | 'providers.list' | 'providers.add' | 'providers.remove' | 'providers.candidates' | 'harness.manage', args: Record<string, unknown>, signal?: AbortSignal): Promise<Record<string, unknown>>;
  /**
   * Feature `session.close` (docs/HOSTS.md §4.26, docs/design/session-placement §5.7; only to a
   * machine whose executor lists `pane.close`): ask the machine running `sessionKey` on `instance`
   * (the adapter id its binding there runs on: a created session's, or an adopted one's observe
   * instance) to end the session's agent in the terminal it runs in, and close that tab only when
   * its executor opened it (the executor command `paneClose`, on that binding's command order;
   * decision 68: the same for a tab agents-io opened, one a person opened, one it adopted).
   * Resolves the executor's answer (`{ state, pane?, server?, tab? }`, `state: "pending"` when it did
   * not answer in time) or rejects with `{ code, message, detail? }`: `unreachable` (away),
   * `unsupported` (`detail.reason`: `executor_too_old` | `headless` | `unproven`), or the executor's refusal.
   */
  paneClose?(machine: string, sessionKey: string, instance: string, o: { why: 'archive' | 'close' | 'clean'; by?: string; force?: boolean }): Promise<Record<string, unknown>>;
  /**
   * Executor feature `run.apply`: type a model, effort or mode chosen from here into the terminal the
   * session runs in now (the executor command `applyRun`, on that binding's command order), where it is
   * idle; `{ state: "deferred" }` while a turn is open or the terminal takes no typing now (it is typed
   * before the next message, as without this). Rejects with `{ code, message }` (`unreachable`,
   * `unsupported` with `detail.reason: "executor_too_old"`, or the executor's refusal). Never queued.
   */
  applyRun?(machine: string, sessionKey: string, instance: string, run: { model?: string; effort?: string; mode?: 'default' | 'plan' }): Promise<{ state: 'applied' | 'deferred' }>;
  /**
   * Feature `session.adopt` (docs/design/observe-only §15.2): open a hand-opened terminal agent's
   * host session now, by `ref`, `(machine, pane)` or `(machine?, nativeId)`, idempotently (a bound
   * terminal is already followed once listed, decision 68: this re-opens a forgotten one or binds a
   * person's choice among candidates). Waits briefly for
   * `session.bound` and the initial history burst so the caller can subscribe and read at once.
   */
  adopt?(args: SessionAdoptArgs & { by?: string }): Promise<{ ok: true; value: SessionAdoptAnswer } | { ok: false; code: string; message: string; detail?: Record<string, unknown> }>;
}

/**
 * A module: the manifest the host reads without running anything, and `setup`, which builds the
 * instance. `C` is what its config section resolves to.
 */
export interface ModuleManifest<C = unknown> {
  /** Unique among the host's modules: lower-case ASCII letters, digits, `.`, `_` and `-`, starting with a letter or digit (`tools.watch`). */
  readonly id: string;
  readonly kind: ModuleKind;
  /**
   * It may be on in a tenant of a shared host (docs/design/tenants §2.5, TN-3; default false): it
   * spawns no process, binds no listener (or only the one the host gives tenants), reads no host
   * path and drives nothing of the host's own (its native sessions, its sign-ins). Without it a
   * tenant's config may not turn it on (unless the tenant is in `tenants.local`).
   */
  readonly tenantSafe?: boolean;
  /**
   * What it needs: `module:<id>` (another registered module, on whenever this one is: a config
   * error otherwise) or `kernel:<capability>` (one of `KernelContext`'s members, e.g.
   * `kernel:topics`). Anything else fails the registration.
   */
  readonly needs?: readonly string[];
  /** Its config section; without one the module is on whenever it is registered. */
  readonly config?: ModuleConfig<C>;
  /** The named run defaults it provides (the presets), read from what its section resolved to; at most one registered module's. */
  readonly runDefaults?: ModuleRunDefaults<C>;
  /** `host.hello` features it adds while it runs (after the host's own); never one of the host's own. */
  readonly features?: readonly string[];
  readonly mcpTools?: readonly ModuleToolDef[];
  readonly commands?: readonly ModuleCommandDef[];
  /**
   * Admin routes (G5's `AdminContribution`), served by the console while the module is on, after the
   * core's and the channel types' and harness kinds'; each handler gets the module's kernel context
   * (`AdminContext.kernel`). Routes and schemas only: console keys and `mount` are not served for
   * feature modules yet (setting them fails the registration).
   */
  readonly admin?: AdminContribution;
  /**
   * Commands it adds to the host's CLI, by name (lower-case letters, digits and `-`, starting with a
   * letter): `aio <name> …` runs it in its own process (no instance, no kernel: it reaches the daemon
   * through its socket). A registered module's whether or not it is on (a command that needs it
   * running says so when the daemon answers); the CLI's own commands and the registered harness
   * kinds' keep their names, two modules adding the same name fail the registration, and a
   * `use: "module"` harness adding a feature module's name fails the daemon's start (and the CLI
   * refuses the command, exit 2) instead of one shadowing the other. The ACP server: `acp`.
   */
  readonly cli?: Readonly<Record<string, ModuleCliCommand>>;
  /**
   * Build the instance, before the host builds its ingress (the host assembles the handlers
   * first); `config` is what `config.resolve` returned (undefined without a section). The kernel
   * context is late-bound: only `id` and `log` work during `setup`, the rest from `start` on.
   * Acquire nothing here that `stop` would have to release: `start` runs it. Throwing fails the
   * start.
   */
  setup(kernel: KernelContext, config: C): ModuleInstance | Promise<ModuleInstance>;
}

/** The result of a kernel request (the local socket's `result` frame). */
export type KernelOutcome = { ok: true; value: unknown } | { ok: false; code: string; message: string };

/** How a send through the kernel's outbox ended. */
export interface KernelSendResult {
  /** `held`: the host's check took it (U20); never sent, final. */
  status: OutboundStatus;
  replyCheck?: ReplyCheck;
  /** The platform's message id, when delivered. */
  providerMessageId?: string;
  error?: string;
  /** `held` (and a send the host's exit check denied): why, as the host said (never content). */
  reason?: string;
}

/** The outbound check's answer that the host took the send (`KernelContext.outbound` with `content`, U20): settle it with `KernelContext.hold`. */
export interface KernelHold {
  hold: true;
  reason?: string;
}

/** A send through the kernel's outbox that has settled: how it ended, and the route it went to. */
export interface KernelSettledSend extends KernelSendResult {
  route: ReplyRoute;
}

/** What a lane answered an input a module gave it (`KernelContext.lanes.input`). */
export type KernelInputResult =
  | { ok: true; disposition?: 'new_turn' | 'steer' | 'queued' | 'observe_only' | 'duplicate' }
  | { ok: false; reason: string };

/**
 * What a module may run beside the open lane of a configured agent's session
 * (`KernelContext.lanes.harness`): an ephemeral turn on the harness a turn of the session ran on.
 * Never the adapter itself: what that turn may do (its session, profile, options, tools) is the
 * kernel's to set, so a module cannot open a session with a profile or options of its own.
 */
export interface KernelLaneHarness {
  /**
   * Whether `ephemeralTurn` runs for this turn of the session: the turn is in the session's log
   * and the harness instance it ran on (its `run.harness`, which a preset may have moved off the
   * agent's; else the agent's) declares `ephemeralOpen` (Codex). Throws for an instance that is
   * not configured.
   */
  ephemeral(turnId: string): boolean;
  /**
   * One ephemeral turn beside the session, on the instance that ran `turnId`, and the text of its
   * answer: undefined when that turn did not complete or no answer came within 30 s. The module
   * gives only text. The kernel sets the rest: a throwaway session (`options.ephemeral`, kept out
   * of the harness's history; no preface) in the session's working directory, with none of the
   * host's tools (no MCP); the run that turn ran with (what the policy planned for it; the agent's
   * when the log has none) at low effort in the default mode, under a profile named after the
   * module that is read-only and never asks (`approvalPolicy: "never"`, `sandbox: "read-only"`);
   * `instructions` in place of the agent's; one input of the kernel's (`origin.kind: "system"`,
   * `via` the module's id) holding `prompt`. The session is closed afterwards. Throws when
   * `ephemeral(turnId)` is false.
   */
  ephemeralTurn(a: { turnId: string; prompt: string; instructions: string }): Promise<string | undefined>;
}

/**
 * What a session's next turn runs (`KernelContext.runConfig.get`): the harness instance, what its
 * adapter declares, and the run over the agent's own with what is set for the session
 * (`KernelRunOverrides`) applied.
 */
export interface KernelSessionRun {
  /** The harness instance: the agent's, or the one of the preset set for the session. */
  harness: string;
  /** Its kind (`claude-code`). */
  kind: string;
  /** The command that compacts its context (`HarnessAdapter.compact`); absent: none. */
  compact?: string;
  /** It has Plan mode (`HarnessAdapter.modes`). */
  plan: boolean;
  /** It lets the owner switch the profile of their turns (`HarnessAdapter.ownerProfileSwitch`). */
  ownerProfileSwitch: boolean;
  /** The preset: the one set for the session, else the agent's. */
  preset?: string;
  /** A preset set for the session that is no longer given (not configured, or no module provides presets now): the agent's own runs. */
  stalePreset?: string;
  model?: string;
  effort?: string;
  mode?: 'default' | 'plan';
  /** The profile of the owner's turns set for the session (other turns keep the policy's). */
  profile?: string;
  /** Something is set for the session (a preset, a model, an effort, a mode or a profile). */
  overridden: boolean;
}

/**
 * What `KernelContext.runConfig.set` changes of a session's next turns: a value sets it, `null`
 * clears it, a key not given stays as it is. A preset replaces the instance, model and effort of
 * the agent's run; `model` and `effort` go over that; `mode` too; `profile` applies only to turns
 * whose inputs are all the owner's.
 */
export interface KernelRunOverrides {
  /** A Claude Code gateway's explicit window for this session. */
  contextWindow?: number | null;
  /** A preset the module providing named run defaults gives (`ModuleManifest.runDefaults`; another throws). */
  preset?: string | null;
  model?: string | null;
  effort?: string | null;
  mode?: 'default' | 'plan';
  profile?: 'bypass' | 'restricted' | null;
  /**
   * The model name as it was chosen (feature `session.create.place`), kept beside `model` (the id
   * handed to the harness): what placement says (`model`, `modelSource`, `profile`). `source`
   * `instance`: the session runs on that instance (`instance:<name>`; on a session placed on
   * another machine, that machine's executor instance `<target>`, and a name of another machine
   * throws `machine_mismatch`); `preset`: as `preset`; `id`: as `model`. Setting `preset` or
   * `model` without it clears it.
   */
  named?: KernelNamedModel | null;
  /**
   * Feature `session.config` (PL-4): a change to another harness kind (or to another instance of
   * the same kind that has no native session of it) on a session that has a native session
   * already. `true`: taken, on a new native session of that kind (the host session and its
   * log go on); `false`: refused `model_other_harness`; absent: taken, as before this flag.
   */
  newContext?: boolean;
}

/** What `KernelContext.runConfig.change` answers: the session's `session.config` after the change, with when it applies. */
export type KernelRunConfigChange =
  | { ok: true; value: SessionConfig & { applies: RunConfigApplies }; takenAsId?: boolean }
  | { ok: false; code: string; message: string; detail?: Record<string, unknown> };

/** A model name as chosen for a session (`KernelRunOverrides.named`). */
export interface KernelNamedModel {
  /** As the source names it (a catalog name bare, as its resolver lists it and `namedModel` carries it). */
  name: string;
  source: 'catalog' | 'preset' | 'instance' | 'id';
  /**
   * The named settings it came from, as placement shows it (`profile` on the wire): a preset's
   * profile or name; a catalog name's settings name as its resolver said (e.g. `agy/neon`). Never
   * a permission profile: what a turn runs with is `KernelRunOverrides.profile`, else the agent's.
   */
  settingsName?: string;
  /** `catalog`: the harness kind the machine's resolver listed it for (feature `models`); the session runs on an instance of that kind. */
  kind?: string;
  /** Feature `session.context.limit` (SI-8): context window size in tokens declared by the catalog or config. */
  contextWindow?: number;
  /** `catalog`: the provider its requests go through, as saved settings defaults name it (`endpoint:<name>`, `login`, `catalog`; feature `settings.defaults`). */
  provider?: string;
}

/**
 * A preset (a name of the named run defaults, `ModuleManifest.runDefaults`: the bundled presets
 * module's `presets`), with the model and effort its instance gives when it sets none.
 */
export interface KernelPreset {
  name: string;
  /** Its harness instance and that instance's kind. */
  harness: string;
  kind: string;
  model?: string;
  effort?: string;
  profile?: string;
  description?: string;
}

/** What the host's `external` hook is asked (`ExternalCallout.args`). */
export type ExternalCalloutArgs = Static<typeof ExternalCallout>['args'];

/** A prepared SQL statement (node:sqlite's `StatementSync` is one). */
export interface KernelStatement {
  run(...params: unknown[]): unknown;
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
}

/** A SQL database (node:sqlite's `DatabaseSync` is one). */
export interface KernelDatabase {
  exec(sql: string): void;
  prepare(sql: string): KernelStatement;
}

/** A module's subscription to a session's events (`KernelContext.subscribe`). */
export interface KernelSubscription extends AsyncIterable<SessionEvent> {
  /** Live ephemeral events lost because the module read too slowly (durable ones are re-read, never lost). */
  readonly dropped: number;
  /** End it: the iteration ends. */
  close(): void;
}

/** A module's subscription to a session's events for a reader outside the daemon (`KernelContext.subscribeExternal`). */
export interface KernelExternalSubscription extends KernelSubscription {
  /** The seq of the session's last logged event when the subscription was opened. */
  readonly head: number;
  /** With `fromSeq`: the durable events after it that the reader may read now, in seq order (none withheld, held or `internal`). */
  readonly replayed: readonly SessionEvent[];
  /** Present and `true` only when `tail` capped `replayed` (eligible durable events exist in `(fromSeq, head]` before `replayed[0]`). */
  readonly truncated?: boolean;
}

/** Durable dispatch records view (`KernelContext.dispatches`, feature `dispatches`, EX-9). */
export interface KernelDispatches {
  list(query: DispatchedQuery, origin: Origin): DispatchedAnswer;
}

/**
 * Durable follow-up timers and owner-scoped timer/schedule controls (`KernelContext.timers`,
 * feature `timers.wake`). Agent-scoped methods target the session itself; owner-scoped methods
 * enforce ID-10 `moduleOriginRefusal` and `origin.kind === 'human'`.
 */
export interface KernelTimers {
  // Agent-scoped (used by built-in tool modules such as tools.timers):
  add(sessionKey: string, draft: { delayMs?: number; fireAt?: number; note: string; clientId?: string }): Promise<ListenTimer>;
  list(sessionKey: string, opts?: { includeEnded?: boolean }): { timers: ListenTimer[]; streak: { count: number; max: number } };
  cancel(sessionKey: string, timerId: string): Promise<ListenTimer>;

  // Owner-scoped (strictly gated by ID-10 `moduleOriginRefusal` + `origin.kind === 'human'`):
  // When `kind` is omitted and `id` matches both a timer and a schedule, rejects with `code: 'ambiguous'`.
  listAll(origin: Origin, filter?: { sessionKey?: string; includeEnded?: boolean }): { timers: ListenTimer[]; schedules: ScheduleView[] };
  pause(origin: Origin, id: string, kind?: 'timer' | 'schedule'): Promise<{ kind: 'timer'; timer: ListenTimer } | { kind: 'schedule'; schedule: ScheduleView }>;
  resume(origin: Origin, id: string, kind?: 'timer' | 'schedule'): Promise<{ kind: 'timer'; timer: ListenTimer } | { kind: 'schedule'; schedule: ScheduleView }>;
  cancelAs(origin: Origin, id: string, kind?: 'timer' | 'schedule'): Promise<{ kind: 'timer'; timer: ListenTimer } | { kind: 'schedule'; scheduleId: string; removed: boolean }>;
  /** Subscribe to post-commit timer and schedule lifecycle changes (owner-only, enforces ID-10 + `origin.kind === 'human'`). */
  onChange?(origin: Origin, fn: (ev: TimerChangeEvent) => void): () => void;
}

/**
 * Read-only view of two-slot keeper status (`KernelContext.slots`, feature `host.slots`, TS-10).
 * Always exposed on `KernelContext` so modules can subscribe before the first `slots.sync` arrives;
 * `status()` returns `undefined` outside a keeper or before the first sync.
 */
export interface KernelSlots {
  status(): HostSlotsStatus | undefined;
  onChange(fn: (status: HostSlotsStatus) => void): () => void;
}

/** Shared-mux HTTP surface name (`KernelContext.http.mount`). */
export type HttpSurface = 'executors' | 'console' | 'mailbox';

/** Bounded per-address rate-limit context passed to mounted `HttpMux` handlers. */
export interface MuxRateCtx {
  limited(): boolean;
  noteFailure(): void;
  /** Release an in-flight WebSocket upgrade slot once the handshake finishes or is refused. */
  releaseUpgrade?(): void;
}

/** Handler mounted onto a shared host `HttpMux` for one tenant and `subPath`. */
export interface HttpMountHandler {
  /**
   * Handle an HTTP request. `subPath` is the sanitized pathname relative to the tenant prefix
   * (without `/t/<name>` and without query string).
   */
  request(req: IncomingMessage, res: ServerResponse, subPath: string, rate: MuxRateCtx): void | Promise<void>;
  /**
   * Handle a WebSocket upgrade. `subPath` is the sanitized pathname relative to the tenant prefix
   * (without `/t/<name>` and without query string).
   */
  upgrade?(req: IncomingMessage, socket: Duplex, head: Buffer, subPath: string, rate: MuxRateCtx): void;
}

/** Handle returned by `KernelHttp.mount` for computing URLs and detaching that tenant's mount. */
export interface HttpMountHandle {
  /** Bound loopback URL + `/t/<name>` (empty suffix for the default tenant). */
  readonly localUrl: string;
  /** Public URL + `/t/<name>` (empty suffix for the default tenant). */
  readonly baseUrl: string;
  /** Tenant URL prefix (`"/t/<name>"`, or `""` for the default tenant). */
  readonly pathPrefix: string;
  /** Detaches this mount only; never closes the shared `http.Server`. */
  unmount(): Promise<void>;
}

/**
 * Shared-host HTTP/WS mux seam (`KernelContext.http`, docs/design/tenants §15.2).
 * Present on every shared-host tenant (even when a surface is off); undefined standalone (TN-5).
 */
export interface KernelHttp {
  /** `false` for the default tenant and `tenants.local`; `true` for non-local tenants. */
  readonly nonLocal: boolean;
  mount(surface: HttpSurface, subPath: string, handler: HttpMountHandler): HttpMountHandle | undefined;
}

/**
 * Owner-managed IO rules (`KernelContext.rules`, feature `io.rules`).
 * Strictly owner-only (`ID-10`); agents, peers, and backend keys are refused.
 */
export interface KernelRules {
  list(
    origin: Origin,
    opts?: RulesListArgs,
  ): Promise<{ ok: true; value: RulesListResult } | { ok: false; code: string; message: string; detail?: Record<string, unknown> }>;
  add(
    origin: Origin,
    draft: IoRuleDraft,
  ): Promise<{ ok: true; value: RulesAddResult } | { ok: false; code: string; message: string; detail?: Record<string, unknown> }>;
  remove(
    origin: Origin,
    ruleId: string,
  ): Promise<{ ok: true; value: RulesRemoveResult } | { ok: false; code: string; message: string; detail?: Record<string, unknown> }>;
  test(
    origin: Origin,
    sample: IoRuleTestSample,
  ): Promise<{ ok: true; value: RulesTestResult } | { ok: false; code: string; message: string; detail?: Record<string, unknown> }>;
  /** Pause or resume a rule, built-in ones too (feature `io.rules.pause`); never an agent's own-session rule. */
  setEnabled?(
    origin: Origin,
    ruleId: string,
    enabled: boolean,
  ): Promise<{ ok: true; value: RulesSetEnabledResult } | { ok: false; code: string; message: string; detail?: Record<string, unknown> }>;
}

/**
 * `KernelContext.call`'s answer: the client wire's result (`ClientResultFrame` without its frame):
 * `opId`, `seq` and `replayed` when the call's `opId` was honoured (client.opId).
 */
export type KernelMethodOutcome =
  | { ok: true; value: unknown; opId?: string; seq?: number; replayed?: true }
  | { ok: false; code: string; message: string; retryable?: boolean; detail?: Record<string, unknown>; opId?: string; replayed?: true };

/**
 * Reach across deployments (feature `reach.far`, INVARIANTS RF-25, docs/HOSTS.md §4.57): a tell, an ask, or the answer
 * to an ask, between two sessions on deployments connected by a module over an owner-trusted link.
 * `target` is a session key or a `role:<label>` address as the side it goes to names it, without
 * the link's name; `from` is the sending session's key as its own side names it: the receiving side shows it as
 * `<from>@<link>`, `<link>` being what the receiving side calls the link back. `hop` carries the loop guard across.
 * Relay a tell's `topic` and `urgent` verbatim, including false. The receiver applies its own listener and hold.
 * An ask carries its original timeout. Return its requestId on each answer, including explicit replies.
 * Relay quietAnswer unchanged or reject it. An optional flag on answer could be ignored by an older peer.
 */
export type FarCall =
  | { kind: 'tell'; target: string; from: string; line: string; body?: string; hop?: number; clientId?: string; urgent?: boolean; topic?: string }
  | { kind: 'ask'; topic?: string; target: string; from: string; line: string; body?: string; hop?: number; clientId?: string; requestId: string; timeoutMs?: number }
  | (FarAnswer & { kind: 'answer'; event: 'needs_you' | 'turn' | 'finished' | 'failed'; requestId?: string })
  | (FarAnswer & { kind: 'quietAnswer'; event: 'turn'; requestId: string });

type FarAnswer = { target: string; from: string; topic?: string; line: string; body?: string; clientId: string };

/** What the far side answered a `FarCall`: the `session.tell` / `session.ask` result there, or why not. */
export type FarOutcome =
  | { ok: true; value: Record<string, unknown> }
  | { ok: false; code: string; message: string; retryable?: boolean; detail?: Record<string, unknown> };

/** A module's way to another deployment: it carries a `FarCall` over the link named `link` and gives the far side's answer. */
export interface FarRelay {
  send(link: string, call: FarCall): Promise<FarOutcome>;
}

/**
 * `KernelContext.far` (feature `reach.far`): the module that links deployments relays `<target>@<link>` addresses
 * out (`relay`), and hands in what a session of a linked deployment sent here (`receive`). The kernel trusts the
 * module to call `receive` only for what came over a link the owner trusts as the owner (`by.link.owner`) from an
 * agent of that deployment, never for a person's or another tenant's request: what it receives goes in with the
 * owner's standing, from `<from>@<link>`, never as the owner.
 */
export interface KernelFar {
  /** Set the relay (one at a time: a later one replaces it). The returned function takes it away again. */
  relay(r: FarRelay): () => void;
  /** Deliver a call that came from deployment `link` (what this side calls the link back to it). */
  receive(link: string, call: FarCall): Promise<FarOutcome>;
}

/** Read-only host release metadata exposed on `KernelContext.release`. */
export interface KernelReleaseInfo {
  readonly version: string;
  readonly root?: string;
  readonly dataDir?: string;
}

/**
 * What a module gets of the kernel: views of the host's core objects, each an existing capability
 * of the host (nothing a built-in feature could not already do). A module is in-process code the
 * composition root, the embedder or the deployment's config file (the daemon's `modules` entries)
 * registered, as trusted as the daemon's own (INVARIANTS ID-3 boundary 2), and gets this whatever
 * its origin: the views keep its untyped code to the kernel's rules (what it may stamp, say or
 * set: only a peer's origin, never an evidence grant or the policy), they are no sandbox. `db` is
 * the whole records database. Late-bound: only `id` and `log` work during `setup`; every other
 * member throws until `setup` returned.
 */
export type QueueAction =
  | { action: 'list' }
  | { action: 'begin'; inputId: string }
  | { action: 'renew' | 'release'; inputId: string; lease: string }
  | { action: 'save'; inputId: string; lease: string; text: string }
  | { action: 'order'; inputIds: string[]; previous: string[] }
  | { action: 'pause' | 'resume'; inputIds: string[] };
export type QueueResult = {
  status: 'ok' | 'gone' | 'conflict' | 'locked' | 'invalid';
  lease?: string;
  until?: number;
  text?: string;
  items?: { inputId: string; paused?: true; editingUntil?: number }[];
};
export type ManageQueue = (sessionKey: string, request: QueueAction, origin: Origin, authorize: (record: InputRecord, changed: boolean) => Promise<boolean>) => Promise<QueueResult>;

export interface KernelContext {
  /** The module's id. */
  readonly id: string;
  /** The host's log; messages get the prefix `module <id>: `. Messages never carry secrets. */
  log(level: 'debug' | 'info' | 'warn' | 'error' | 'fatal', msg: string, data?: unknown): void;
  /** Report a per-session or per-binding startup restore failure so the session's state surfaces why it is not live. */
  reportRestoreFailure?(failure: RestoreFailure): void;
  /** A session's log from `fromSeq` (default 0), in seq order (the hub). */
  events(sessionKey: string, fromSeq?: number): SessionEvent[];
  /** The seq of a session's last logged event (0: none yet). */
  head(sessionKey: string): number;
  /**
   * O(1) lookup of whether `inputId` was already recorded on `sessionKey` (`'admitted'` for any
   * dispatched/rejected/cancelled input, `'observe_only'` for loop-guard context-only admission,
   * `undefined` if not seen). Avoids reading the whole event log on every `session.input`.
   */
  inputStatus?(sessionKey: string, inputId: string): 'admitted' | 'observe_only' | undefined;
  /**
   * A session's events as they come (the hub, tier `full`, default visibility: never `internal`):
   * without `fromSeq`, a `session.snapshot` event first (`snapshot`: the folded `SessionSnapshot`,
   * its seq the last one folded in) and everything after it; with it, the durable events after `fromSeq` from the log, then live ones (a `fromSeq`
   * behind the log's floor or ahead of its head: a snapshot first, LN-10). Live ephemeral events
   * (text deltas, progress) come too, and a module that reads too slowly loses only those
   * (`dropped`); durable ones are re-read from the log, never lost. What it reads is everything
   * the log has: a module that shows it to someone outside the daemon reads it through
   * `subscribeExternal` instead, which applies what they may see (U20, DL-7). Close it when done.
   */
  subscribe(sessionKey: string, o?: { fromSeq?: number }): KernelSubscription;
  /**
   * A session's events as someone outside the daemon may read them (U20, INVARIANTS DL-7): for a
   * module that shows a session to a reader on another machine (a north projection, a frontend's
   * provider). As `subscribe` (tier `full`, never `internal`), through the kernel's gate: nothing of
   * a turn an `outbound.scoped` host checks comes before its answer is past the host's exit check
   * (an event that waits holds back everything after it: the order stays the log's); one the host
   * held for good never comes; a checked turn's text deltas are dropped (its final text says it all).
   * `replayed` holds the durable events after `fromSeq` (default 0: the whole log) the reader may
   * read now, and the iteration gives the ones still waiting once released, then what is logged
   * after `head`, with nothing lost or given twice in between. When `tail` (a positive integer) is
   * set, `replayed` is capped to at most the last `tail` eligible events in `(fromSeq, head]` (using
   * bounded backward reads on unchecked sessions instead of scanning from seq 0) and `truncated: true`
   * is set when earlier eligible events were omitted. The gate decides when an event may
   * leave, never what of it: which audiences and which fields a reader gets is still the module's
   * to decide, and a `session.snapshot` the iteration may give (LN-10: the reader fell behind) is
   * the kernel's fold of the whole log, not gated, so never a reader's to see. Close it when done.
   */
  subscribeExternal(sessionKey: string, o?: { fromSeq?: number; tail?: number }): KernelExternalSubscription;
  /**
   * Page backwards through a session's durable event log as someone outside the daemon may read it
   * (feature `session.history`, U20, INVARIANTS DL-7): durable events with `seq < before` (default:
   * from the head), ascending, at most `limit` (default 200, max 500), never `internal` and gated by
   * the same exit-check withholding as `subscribeExternal`. `from` is the highest eligible `seq` not
   * sent (next page: `before = from + 1`); absent when `more` is false.
   */
  historyExternal(sessionKey: string, o?: { before?: number; limit?: number }): SessionHistoryPage;
  /**
   * The host's blob store, to put media a module's client sends (an image in a prompt) where
   * inputs point at it (`ContentBlock.ref`): content-addressed, at most the store's limit (a larger
   * one rejects, nothing written). Write only: a module reads no blob through here.
   */
  readonly blobs: {
    put(bytes: Uint8Array, meta: { mime: string; name?: string }): Promise<string>;
  };
  /**
   * Builtin-only bounded range-read access to the host's blob store (populated only when
   * `origin === 'builtin'`). Undefined for non-builtin modules; `blobs` stays write-only.
   */
  readonly internalBlobs?: {
    stat(ref: string): Promise<{ size: number; mime: string; name?: string } | undefined>;
    readChunk(ref: string, offset: number, length: number): Promise<{ bytes: Uint8Array; totalSize: number; mime: string; name?: string } | undefined>;
  };
  /**
   * Bounded range reads of the blobs one session's log names (feature `session.blob.read`, SE-8): a
   * ref that session saw by the SE-7 rule (an `image`/`file`/`audio` block of an input its log
   * recorded, or a file it sent), else undefined, as for a ref the store does not hold. `name` is the
   * one the session saw it under. Any module, as `blobs`; who of the module's own clients may
   * read which session is the module's to decide (docs/HOSTS.md: owner-tier readers). At most
   * `SESSION_BLOB_CHUNK_MAX` bytes a read. Absent in a kernel whose store cannot be read.
   */
  readonly sessionBlobs?: {
    stat(sessionKey: string, ref: string): Promise<{ size: number; mime: string; name?: string } | undefined>;
    readChunk(sessionKey: string, ref: string, offset: number, length: number): Promise<{ bytes: Uint8Array; totalSize: number; mime: string; name?: string } | undefined>;
  };
  /**
   * Append a durable native event (`body: { t: "native", name }`, `native` its payload) to a log of
   * the module's own: what it did that no session's log records (the external MCP endpoint's
   * sends, in `external:<client>`). Only native events: every other kind is the kernel's to write.
   */
  appendNative(logKey: string, e: { name: string; native: unknown; level: Level; audience: Audience; visibility: SessionEvent['visibility'] }): void;
  /** Durable dispatch records (feature `dispatches`, EX-9): who dispatched whom, who waits, and outcome. */
  readonly dispatches: KernelDispatches;
  /** The daemon's sessions. */
  readonly sessions: {
    /**
     * Interactive sessions (omits subagents by default; pass `{ includeChildren: true }` to include them,
     * and `{ archived: 'exclude' | 'only' | 'include' }` to filter before building per-session snapshots).
     * Never returns internal daemon streams (`run:`, `host:`, `external:`, `executors:`; feature `sessions.filtered`).
     */
    list(opts?: { includeChildren?: boolean; archived?: 'exclude' | 'only' | 'include' }): AdminSession[];
    /** Bounded participant task metadata from the same fold as the listing. */
    tasks?(sessionKey: string): import('./task-runs.js').SessionTaskSnapshot | undefined;
    /** One interactive session this daemon has run or registered (excludes internal streams `run:`, `host:`, `external:`, `executors:`). */
    known(sessionKey: string): boolean;
    /** The agent a session runs: its lane's, else the one recorded for it. */
    agentOf(sessionKey: string): string | undefined;
    roleHolder(label: string): string | undefined;
    roles(): { label: string; machine: string }[];
    /**
     * `session.create` (feature `session.create.place`), with the same arguments, answers and codes
     * as the frame, as `origin` (an owner's: any machine, cwd and model; another's, e.g. a display's
     * plugin acting as its own `external:<name>` principal: what the agent's `sessionParams` grants,
     * `machines` and `models`, else this machine within `cwdRoots` and the agent's own model).
     * `sessionKey` puts the session under a key of the caller's own (a plugin's key prefix, as
     * `lanes.open` takes); one already a session is `session_exists`. `opId` makes a retry answer
     * the first create.
     */
    create(args: SessionCreateArgs & { opId: string }, origin: Origin): Promise<{ ok: true; value: SessionCreateAnswer } | { ok: false; code: string; message: string; detail?: Record<string, unknown> }>;
    /**
     * `sessions.past` (feature `sessions.past`), with the same query, answer and codes as the frame,
     * as `origin`: an owner's or a host's lists every session this daemon hosted and the harnesses'
     * own sessions on this machine (with their titles); any other principal (a display's plugin as
     * its own `external:<name>`) only the hosted sessions it holds (`ControlArgs.holder`: it created
     * the session, or every turn there was its own), with `partial` saying the native ones are
     * `not_allowed`.
     */
    past(q: SessionsPastQuery, origin: Origin): Promise<{ ok: true; value: SessionsPastAnswer } | { ok: false; code: string; message: string; detail?: Record<string, unknown> }>;
    /**
     * `session.archive` (feature `session.archive`), with the same answer and codes as the frame, as
     * `origin`: `archived: true` puts the session away (out of the `sessions` frame's default listing;
     * `list()` gives it with `archivedAt`, a plugin filters), `false` puts it back without sending it
     * anything. Never a deletion. An owner's or a host's call any session; any other principal (a
     * display's plugin as its own `external:<name>`) only a session it holds (`ControlArgs.holder`'s
     * rule: every turn there was its own, and it created it or had a turn there), else `forbidden`;
     * `not_found`, `unsupported` (`run:` keys). Decided by the kernel: a deployment's `Policy.control`
     * is not asked. The same state again writes nothing.
     */
    archive(sessionKey: string, archived: boolean, origin: Origin, opts?: { close?: boolean; force?: boolean }): Promise<{ ok: true; value: SessionArchiveAnswer } | { ok: false; code: string; message: string; detail?: Record<string, unknown> }>;
    /**
     * `session.rename` (feature `session.rename`, docs/HOSTS.md §4.32; INVARIANTS SI-2), with the
     * same answer and codes as the frame, as `origin`: `title` sets the person's title (1–200 chars
     * after trimming, collapsing newlines and stripping controls/bidi), `null` clears it (falling
     * back to topic, create title or first line). Writes `session.titled` once per change; moves no
     * time (`lastAt`), does not unarchive or place the session. Who may: as `archive`.
     */
    rename(sessionKey: string, title: string | null, origin: Origin, opts?: { opId?: string }): Promise<{ ok: true; value: SessionRenameAnswer; seq?: number; replayed?: true } | { ok: false; code: string; message: string; detail?: Record<string, unknown>; replayed?: true }>;
    /**
     * `session.role.set` (feature `session.role`, docs/HOSTS.md §4.32a; INVARIANTS SI-11), with the
     * same answer and codes as the frame, as `origin`: `role` sets the owner's label on the session
     * (1–40 characters after trimming and collapsing whitespace), `null` clears it. Writes
     * `session.role` once per change; moves no time. Who may: the owner or a host only.
     */
    setRole?(sessionKey: string, role: string | null, origin: Origin, opts?: { opId?: string }): Promise<{ ok: true; value: SessionRoleAnswer; seq?: number; replayed?: true } | { ok: false; code: string; message: string; detail?: Record<string, unknown>; replayed?: true }>;
    setUpstream?(sessionKey: string, role: string | null, origin: Origin): Promise<KernelOutcome>;
    /**
     * `session.info` (feature `session.info`, docs/HOSTS.md §4.33; INVARIANTS SI-3, SI-6): what a
     * hosted or native session was started with (`launch`), what differs now (`now`), counts, git
     * branch, running state, and placement. Never injected into an agent's context.
     */
    info(q: SessionInfoQuery, origin: Origin): Promise<{ ok: true; value: SessionInfoAnswer } | { ok: false; code: string; message: string; detail?: Record<string, unknown> }>;
    /**
     * `session.files` (feature `session.files`, docs/HOSTS.md §4.35; INVARIANTS SI-4, PL-6): folded
     * file changes and reads for a hosted session (at most 500 entries, newest first, paths relative
     * to cwd else `~/…`, outside count only). Readers gated as `full` tier (owner, host, or holder).
     */
    files(sessionKey: string, origin: Origin, opts?: { turnId?: string }): Promise<{ ok: true; value: SessionFilesAnswer } | { ok: false; code: string; message: string; detail?: Record<string, unknown> }>;
    /**
     * `session.item.diff` (feature `session.item.diff`, docs/HOSTS.md §4.37; INVARIANTS SI-9):
     * structured hunks for one completed `file_change` item, on demand and bounded.
     */
    itemDiff?(q: SessionItemDiffQuery, origin: Origin): Promise<{ ok: true; value: SessionItemDiffAnswer } | { ok: false; code: string; message: string; detail?: Record<string, unknown> }>;
    /**
     * `session.diff.file` (feature `session.item.diff`, docs/HOSTS.md §4.37; INVARIANTS SI-9):
     * recorded changes to one file across the session or a single turn, on demand and bounded.
     */
    diffFile?(q: SessionDiffFileQuery, origin: Origin): Promise<{ ok: true; value: SessionDiffFileAnswer } | { ok: false; code: string; message: string; detail?: Record<string, unknown> }>;
    /** `session.git.status` (feature `session.git`, SI-10): live working-tree git status. */
    gitStatus?(q: SessionGitStatusQuery, origin: Origin): Promise<{ ok: true; value: SessionGitStatusAnswer } | { ok: false; code: string; message: string; detail?: Record<string, unknown> }>;
    /** `session.git.diff` (feature `session.git`, SI-10): live uncommitted git diff for one file. */
    gitDiff?(q: SessionGitDiffQuery, origin: Origin): Promise<{ ok: true; value: SessionGitDiffAnswer } | { ok: false; code: string; message: string; detail?: Record<string, unknown> }>;
    /** `session.fs.list` (feature `session.fs`, SI-10): read-only single-directory listing. */
    fsList?(q: SessionFsListQuery, origin: Origin): Promise<{ ok: true; value: SessionFsListAnswer } | { ok: false; code: string; message: string; detail?: Record<string, unknown> }>;
    /** `session.fs.read` (feature `session.fs`, SI-10): bounded text file read (binary/oversized/secret metadata only). */
    fsRead?(q: SessionFsReadQuery, origin: Origin): Promise<{ ok: true; value: SessionFsReadAnswer } | { ok: false; code: string; message: string; detail?: Record<string, unknown> }>;
    /** `session.fs.find` (feature `session.fs`, SI-10): bounded read-only file search by name/glob. */
    fsFind?(q: SessionFsFindQuery, origin: Origin): Promise<{ ok: true; value: SessionFsFindAnswer } | { ok: false; code: string; message: string; detail?: Record<string, unknown> }>;
    /**
     * `session.close` (feature `session.close`, docs/HOSTS.md §4.26; INVARIANTS PL-9), with the same
     * answer and codes as the frame, as `origin`: end the session's agent in the terminal it runs in,
     * without archiving, and close that tab only when agents-io opened it (decision 68). Who
     * may: as `archive` (a display's plugin may close the sessions it holds). `opts.close` on
     * `archive` (default true) ends the agent before the archive commits. An unconfirmed close,
     * a refusal or new activity leaves the archive state unchanged. Restore never starts a turn.
     */
    close(sessionKey: string, opts: { force?: boolean }, origin: Origin): Promise<{ ok: true; value: SessionCloseAnswer } | { ok: false; code: string; message: string; detail?: Record<string, unknown> }>;
    /**
     * `session.adopt` (feature `session.adopt`, docs/design/observe-only §15.2): adopt an observed
     * terminal agent on demand by `ref`, `(machine, pane)` or `(machine?, nativeId)`, as `origin`.
     * Idempotent; returns the host `sessionKey` and `placement` once `session.bound` has arrived.
     */
    adopt?(args: SessionAdoptArgs, origin: Origin): Promise<{ ok: true; value: SessionAdoptAnswer } | { ok: false; code: string; message: string; detail?: Record<string, unknown> }>;
    /** Branch from a durable prompt or reply without moving roles, descendants, or the native session. */
    activity?(args: ActivityControl & { sessionKey: string }, origin: Origin): Promise<{ ok: true; value: ActivityReply } | { ok: false; code: string; message: string }>;
    checkpoint?(args: SessionCheckpointArgs, origin: Origin): Promise<{ ok: true; value: SessionCheckpointAnswer } | { ok: false; code: string; message: string; detail?: Record<string, unknown> }>;
    fork?(args: SessionForkArgs, origin: Origin): Promise<{ ok: true; value: SessionForkAnswer } | { ok: false; code: string; message: string; detail?: Record<string, unknown> }>;
    /**
     * `session.continue` (feature `session.continue`): the owner's or a host's. Continue `sessionKey`'s work on a new
     * session on the same machine and in the same directory, on the `harness`, `provider`, `model` and `effort` named
     * (as `create` takes them): its brief is the new session's first message; the new one answers to the old one's
     * upstream and the sessions the old one dispatched answer to the new one; a role the old one holds is handed over
     * (the old one then retires), else `retire: true` retires it. `opId` makes a retry find the same new session.
     */
    continue?(args: SessionContinueArgs, origin: Origin): Promise<{ ok: true; value: SessionContinueAnswer } | { ok: false; code: string; message: string; detail?: Record<string, unknown> }>;
  };
  /** The model names a machine knows (feature `models`): the `models` frame's answer. */
  readonly models: {
    /**
     * `origin`: who the module asks for. A machine's `providers` carry their details (each file's
     * contents and values, its config home, what starts it, a subscription's usage) only for the
     * owner's origin (checked as every module origin is); without one, or for anyone else, without them.
     */
    list(q?: ModelsQuery, origin?: Origin): Promise<ModelsAnswer>;
  };
  /**
   * Where sessions run (feature `session.placement`): `of` is a session's `SessionInfo.placement`
   * (undefined for a session the daemon does not know), `machines` the `machines` frame's answer.
   */
  readonly placement: {
    of(sessionKey: string): Placement | undefined;
    machines(): PlacementMachine[];
  };
  /**
   * Open requests across sessions and live request lifecycle updates (feature `requests.list`,
   * docs/HOSTS.md §4.38). Enforces ID-10 origin checks for external modules: owners matching
   * `ownerBy` see all sessions; peers see only sessions they hold.
   */
  readonly requests?: {
    list(origin: Origin, opts?: { sessionKey?: string; includeParked?: boolean }): Promise<{ ok: true; value: RequestsListAnswer } | { ok: false; code: string; message: string; detail?: Record<string, unknown> }>;
    onChange(origin: Origin, fn: (ev: RequestChangeEvent) => void): () => void;
    /** Owner-only metadata for a known request, e.g. a card that settled while disconnected. */
    history?(origin: Origin, lookup: RequestHistoryLookup): RequestHistory | undefined;
    /** Feature `requests.appointed` (RQ-8): list requests answered by appointed agents (owner-only). */
    appointedList?(origin: Origin, query?: AppointedDecisionsListQuery): Promise<{ ok: true; value: AppointedDecisionsListAnswer } | { ok: false; code: string; message: string; detail?: Record<string, unknown> }>;
    /** Feature `requests.appointed` (RQ-8): overturn or record a post-hoc correction for an appointed-agent decision (owner-only). */
    overturn?(origin: Origin, args: RequestOverturnArgs): Promise<{ ok: true; value: RequestOverturnResult } | { ok: false; code: string; message: string; detail?: Record<string, unknown> }>;
  };
  /**
   * Owner-managed appointed-agent delegations (feature `requests.appointed`, RQ-8).
   * Strictly owner-only; agents, peers, and backend keys are refused.
   */
  readonly appointments?: {
    list(origin: Origin, opts?: { includeAll?: boolean }): Promise<{ ok: true; value: AppointmentsListAnswer } | { ok: false; code: string; message: string; detail?: Record<string, unknown> }>;
    add(origin: Origin, draft: AppointmentDraft): Promise<{ ok: true; value: Appointment } | { ok: false; code: string; message: string; detail?: Record<string, unknown> }>;
    remove(origin: Origin, appointmentId: string): Promise<{ ok: true; value: { removed: boolean; appointment?: Appointment } } | { ok: false; code: string; message: string; detail?: Record<string, unknown> }>;
  };
  /**
   * Owner-managed IO rules (feature `io.rules`, `ID-10`).
   * Strictly owner-only; agents, peers, and backend keys are refused.
   */
  readonly rules?: KernelRules;
  /**
   * Live attention state transitions across sessions visible to `origin` (LN-11, feature
   * `attention`): fires once per committed change to a visible session's folded `Attention`
   * (`needs_you` | `working` | `failed` | `idle`). Enforces ID-10 origin checks for external modules.
   */
  readonly attention?: {
    onChange(origin: Origin, fn: (sessionKey: string, attention: Attention) => void): () => void;
  };
  /**
   * Owner's durable feed (`WaitNotice[]`, feature `waits`): read, ack, or subscribe to new feed
   * notices. Enforces ID-10 origin checks for external modules (requires owner standing via `ownerBy`).
   */
  readonly notices?: {
    deliverLetter?(eventId: string, text: string): void;
    read(origin: Origin, opts?: { all?: boolean; after?: number; limit?: number }): Promise<{ ok: true; value: NoticesReadResult } | { ok: false; code: string; message: string; detail?: Record<string, unknown> }>;
    /** Read notices across all owner feed groups (`ownerFeedGroups()`), ordered by `seq` ascending, each tagged with its group (`person`). */
    readGroups?(origin: Origin, opts?: { all?: boolean; after?: number; limit?: number }): Promise<{ ok: true; value: OwnerGroupsNoticesReadResult } | { ok: false; code: string; message: string; detail?: Record<string, unknown> }>;
    ack(origin: Origin, opts: { upTo?: number; seq?: number; person?: string }): Promise<{ ok: true; value: { acked: number; unread: number } } | { ok: false; code: string; message: string; detail?: Record<string, unknown> }>;
    onChange(origin: Origin, fn: (notice: WaitNotice) => void): () => void;
    /** Subscribe to notice additions and read-state transitions across all owner feed groups, each tagged with its group (`person`). */
    onGroupChange?(origin: Origin, fn: (entry: OwnerGroupNotice) => void): () => void;
  };
  /**
   * Durable feed channel delivery receipts (feature `feed.deliveries`, INVARIANTS FD-2).
   * Enforces ID-10 origin checks and strict owner-only standing (`origin.kind === 'human'` and owner principal).
   */
  readonly deliveries?: {
    list(origin: Origin, opts?: DeliveriesListQuery): Promise<{ ok: true; value: DeliveriesListAnswer } | { ok: false; code: string; message: string; detail?: Record<string, unknown> }>;
    onChange(origin: Origin, fn: (receipt: FeedDelivery) => void): () => void;
  };
  /**
   * Unified IO item record (feature `io.items`): every item received from outside or produced
   * by the host, with where it came from, which rules decided, and each destination + outcome.
   * Enforces ID-10 origin checks and strict owner-only standing (`origin.kind === 'human'` and owner principal).
   */
  readonly items?: {
    list(origin: Origin, opts?: ItemsListQuery): Promise<{ ok: true; value: ItemsListAnswer } | { ok: false; code: string; message: string; detail?: Record<string, unknown> }>;
    onChange(origin: Origin, fn: (item: IoItemRecord) => void): () => void;
  };
  /**
   * Durable waits (feature `waits`): register, stop, or list waits for a session.
   * Enforces ID-10 origin checks for external modules (requires owner standing via `ownerBy`).
   */
  readonly waits?: {
    /** Configured `waits.turnNoticeAfterMs` threshold (`0` by default: automatic completed-turn notices off). */
    readonly turnNoticeAfterMs?: number;
    add(origin: Origin, req: WaitAddRequest): Promise<{ ok: true; value: Wait } | { ok: false; code: string; message: string; detail?: Record<string, unknown> }>;
    remove(origin: Origin, id: string): Promise<{ ok: true; value: Wait } | { ok: false; code: string; message: string; detail?: Record<string, unknown> }>;
    list(origin: Origin, filter?: { child?: string; waiter?: string }): Promise<{ ok: true; value: Wait[] } | { ok: false; code: string; message: string; detail?: Record<string, unknown> }>;
  };
  /**
   * The features this daemon speaks now, as `host.hello` and `client.features` list them (the
   * kernel's, then the running modules'): a plugin that relays a feature to its own clients says it
   * only when it is here. Absent from a daemon before it (a plugin then treats it as none).
   */
  features(): string[];
  /**
   * The kernel's methods (`METHODS`), as `client.features` lists them: each request a
   * client may send, `read` or `write`, for the `owner` only or for any `client` (the kernel limits
   * the answer by the caller's origin). A plugin that relays the kernel to its own clients publishes
   * these and relays them with `call`, instead of a handler per method. Absent from a daemon before it.
   */
  methods?(): MethodEntry[];
  /**
   * Answer one method of the catalog (`methods()`) as `origin`, through what answers the client
   * wire: the frame's schema (`invalid_frame`), then the method's own decision by origin. `params` are
   * the frame's fields (without `v`, `type`, `id`). The origin is checked as for every other view
   * (a peer's, or an owner's matching the module's `ownerBy`; `forbidden` otherwise), and an `owner`
   * method needs an owner's. A name that is no method answers `unknown_method`. Never throws for a
   * refusal: the answer says it. `signal` ends a long wait (`listen.next`, `notices.read`).
   * Absent from a daemon before it.
   */
  call?(name: string, params: Record<string, unknown>, origin: Origin, opts?: { signal?: AbortSignal }): Promise<KernelMethodOutcome>;
  /** The daemon's status, as `GET /api/status` shows it. */
  status(): AdminStatus;
  /** The daemon is stopping: start no new work (the module's `stop` comes next). */
  stopping(): boolean;
  /**
   * The deployment's policy as lanes see it (a connected host's hooks over the local ones), frozen:
   * a module asks it, it never sets it (assigning a hook throws, and changes nothing the lanes use).
   */
  readonly policy: Policy;
  /** Small values of the module's own, kept across restarts (the host's records, under `module:<id>:`). */
  readonly records: {
    get(name: string): string | undefined;
    /** Undefined removes it. */
    set(name: string, value: string | undefined): void;
  };
  /**
   * The session log's database (the daemon's SQLite file), shared with the host: name tables
   * `module_<id>_…` (dots and dashes as `_`). In memory, lost at stop, when the log is not a SQLite file.
   * Not a narrowed view: nothing checks the table names, and the host's own tables are there too
   * (the outbox, the routing records, launched sessions' env values, which are secret: never read,
   * log or change another's tables). The built-in `strangers` module keeps its older names
   * (`daemon_stranger_asks`, `daemon_guests`).
   */
  readonly db: KernelDatabase;
  /** Topics of flat conversations. */
  readonly topics: {
    /** The topic a session is, if it is one. */
    bySession(sessionKey: string): Topic | undefined;
    /** The topics of the conversation a session is a topic of (newest activity first); empty when it is not one. */
    siblings(sessionKey: string): Topic[];
    /**
     * Where a topic's title comes from: `auto` (made from its first message, or by a module's
     * `setAutoTitle`) or `explicit` (given: `/new <title>`, `topic.switch` with a title, the
     * model's `session_rotate`); undefined for no such topic.
     */
    titleSource(topicId: string): 'auto' | 'explicit' | undefined;
    /**
     * Give a topic a generated title, which stays `auto`: only while its title is still `auto` and
     * still `expected` (what the module read before it made one: a title given or made meanwhile
     * wins), so a result that comes back late never overwrites a name. Then the latest card of the
     * topic's session is edited on each channel to carry it (a card header: Lark). False when
     * nothing changed (also for the same title). U20: where an `outbound.scoped` host checks the
     * topic (its conversation is in scope, or its session had a checked turn), the title is asked of
     * that host first (`kind: title`, for `turnId`, the turn it was made after), and kept only when
     * it answers `allow`; the host away is a hold.
     */
    setAutoTitle(topicId: string, expected: string | undefined, title: string, turnId?: string): Promise<boolean>;
    /**
     * Hand the running turn `turnId` of a topic session to a new topic of its conversation
     * (`title`; current from now on), `summary` (what the new topic should know) saved on the topic
     * left and handed ahead of the turn's messages: the kernel's handover, which then moves the
     * conversation's messages still queued behind the turn. The kernel holds TP-1 whoever asks: a
     * turn is handed over once (by `rotate` or `switch`; the same `operationId` again, a retry,
     * answers what that one did, also while it is in flight; another is refused), only while its
     * topic is the conversation's current one, only with a message of its own (not only context
     * items), and never when all its messages were just handed here (no ping-pong). Throws an error
     * named `ToolError`, the reason for the model, when one of these refuses, the session is no
     * topic or the handover fails (the conversation then stays where it was, and the turn may try
     * again); and when `turnId` is not the turn running there.
     */
    rotate(sessionKey: string, turnId: string, a: { title: string; summary: string; operationId: string }): Promise<ModuleTopicHandover>;
    /**
     * Hand the running turn `turnId` of a topic session to another topic of the same conversation and
     * agent (`topicId`), current again; its harness session resumes. Throws as `rotate` (TP-1 the
     * same), also for a topic of another conversation or agent and for the topic the turn runs in.
     */
    switch(sessionKey: string, turnId: string, a: { topicId: string; operationId: string }): Promise<ModuleTopicHandover>;
  };
  /**
   * Watches as a session's agent (the watch tools): the agent of `sessionKey` acts (kind `agent`,
   * evidence `daemon`, declared `session:<sessionKey>`; never an owner), and `Policy.watch` decides
   * as for any agent (the default policy: only `policy.watchAllowlist` sources).
   */
  readonly watches: {
    /** Create or replace a watch delivering into the session (its `target` is set to the session, whatever the draft says). */
    add(sessionKey: string, draft: WatchDraft): Promise<KernelWatchResult>;
    /** Remove a watch as the session's agent (one it may remove: its own). */
    remove(sessionKey: string, id: string): Promise<KernelUnwatchResult>;
    /** The watches delivering into the session. */
    list(sessionKey: string): Watch[];
  };
  /**
   * Schedules (docs/design/schedules; SC-1..SC-3): the kernel keeps and fires them (a turn in a
   * session, a message through the outbox, an item for the host); a module sets them as a session's
   * agent (the schedule tools) or as a peer (an external MCP client), never as the owner or a host.
   */
  readonly schedules: {
    /**
     * Set or replace a schedule as the session's agent (kind `agent`, `session:<sessionKey>`): a turn
     * only into the session itself, never one for the host, at most `policy.scheduleLimit` of them,
     * none firing more often than `policy.scheduleMinMinutes`, only its own replaced (SC-3). One with a
     * `route` (a message's destination, or where the turn's answer goes) only while the session's
     * turn `turnId` runs and may send there (`Policy.outbound`, as for an output tool's message);
     * otherwise `forbidden`.
     */
    add(sessionKey: string, draft: ScheduleDraft, turnId?: string): Promise<KernelScheduleResult>;
    /** Remove a schedule as the session's agent: only one it set (`forbidden` otherwise). */
    remove(sessionKey: string, id: string): Promise<KernelUnscheduleResult>;
    /** The schedules of a session: turns into it, and the ones its agent set. */
    list(sessionKey: string): ScheduleView[];
    /**
     * Set or replace a schedule as a peer (`origin.kind: "peer"`, an agent outside this daemon: an
     * external MCP client): messages, and wakes handed to the host (`action: "host"` with
     * `meta.wake`), never a turn here; only its own replaced. Any other origin, a principal with the
     * `owner` label and one of the owners throw. The schedule is the module's peer's (`module` is the
     * module's id): it fires only through this module, as the peer, a message through
     * `ModuleHooks.scheduledMessage`, a wake through `ModuleHooks.scheduledWake`; while the module is
     * off, or does not act for the peer, its firings fail and nothing goes out, and the schedule is
     * kept (a one-shot at that time, fired at the next start as a missed one) (SC-3).
     */
    addAs(origin: Origin, draft: ScheduleDraft): Promise<KernelScheduleResult>;
    /** Remove a schedule as a peer: only one it set. Throws for the origins `addAs` refuses. */
    removeAs(origin: Origin, id: string): Promise<KernelUnscheduleResult>;
    /** The schedules `origin`'s principal set. */
    listAs(origin: Origin): ScheduleView[];
  };
  /**
   * Durable follow-up timers and unified owner-scoped timer/schedule controls (feature `timers.wake`).
   * Exposed to modules declaring `needs: ['kernel:timers']`.
   */
  readonly timers?: KernelTimers;
  /** Reach across deployments (feature `reach.far`): see `KernelFar`. Absent from a daemon before it. */
  readonly far?: KernelFar;
  /**
   * Read-only two-slot keeper status and change notifications (feature `host.slots`, TS-10).
   * Always exposed on `KernelContext` so modules can subscribe before the first `slots.sync` arrives.
   */
  readonly slots?: KernelSlots;
  /**
   * The live (realtime voice) mechanism of a session's harness (decision 11): its protocol, events
   * and LN invariants are the kernel's; the module only asks. Errors the model should read are named
   * `ToolError`.
   */
  readonly live: {
    /**
     * Join a live for the running turn `turnId` of the session: on `channel` (a channel id or
     * `channel:account`; default the turn's reply channel), `target` in the channel's terms, the
     * voice told `instructions` (default the kernel's), speaking with `voice`. At most one per
     * session; the destination goes through the outbound check (DL-5). Throws when `turnId` is not
     * the turn running there.
     */
    join(sessionKey: string, turnId: string, a: { target: string; channel?: string; instructions?: string; voice?: string }): Promise<{ liveId: string; title: string; route: string }>;
    /** Say `text` in the session's live, once per `operationId` (also when retried; `explain` traces it to `turnId`, EX-2). */
    say(sessionKey: string, text: string, a: { operationId: string; turnId: string }): Promise<void>;
    /** Leave the session's live; false when none runs. */
    leave(sessionKey: string): Promise<boolean>;
    /**
     * The running channels that can open a live now (`ChannelAdapter.openLive`), as `id:account`,
     * in the order they started: a channel counts from its start until its `start` ends or it is
     * removed (also while it reconnects).
     */
    channels(): string[];
    /**
     * The sessions with a live running now, by key, in the order they joined. A live may outlive
     * the channel it opened on (the channel removed, its `start` ended): it runs, and is spoken in
     * and left, until one of its ends ends it (LN-4).
     */
    running(): string[];
  };
  /** The deployment's agents. */
  readonly agents: {
    /**
     * The agents a chat may talk to (`/agent`, `/new @agent`): the configured ones but task
     * agents, in config order; the default agent's name alone when there are none.
     */
    names(): string[];
    /**
     * The model tools an agent's sessions are offered now: its `agents.<name>.tools` list, or for
     * `tools: true` every tool the host's endpoint offers (the kernel's, then the active modules',
     * in that order), without those a module does not offer at the moment (`ModuleInstance.offeredTools`);
     * empty when it has none or no such agent runs. `undefined`: the default agent.
     */
    tools(agent: string | undefined): string[];
    /**
     * Provide an agent that is not in the config: sessions opened with its name, and those whose key
     * starts with `<name>:`, run on `adapter` whatever a turn's run names, with the deployment's
     * policy, no profile, no instructions and no tools. Refused (a throw) when the config has an agent
     * of that name. It is not offered to chats (`names()`). It says nothing of who started a session's
     * process: a session follows a terminal a person opened by its binding's `observe` declaration
     * alone (decision 68). A placed instance needs none: `lanes.open(key, '@<machine>/<target>')` runs
     * the session on it the same way.
     */
    provide?(name: string, adapter: HarnessAdapter): void;
    /**
     * The agent of a session placed on `instance` (`@<machine>/<target>`, feature
     * `session.create.place`) whose harness is of `kind`: the configured interactive agent that runs
     * that kind on that machine (the default agent first, then in config order), else the default
     * agent. What a module that places a session itself (`lanes.open` with `place`) opens it with.
     */
    placed?(instance: string, kind: string | undefined): string | undefined;
    /**
     * Reachable agent sessions (`agents.list`, feature `agents.list`, INVARIANTS RF-21):
     * strictly owner-only (`ID-10`, `origin.kind === 'human'` and owner principal).
     */
    list?(origin: Origin): Promise<{ ok: true; value: AgentsListAnswer } | { ok: false; code: string; message: string; detail?: Record<string, unknown> }>;
  };
  /** The binding tables' router. */
  readonly router: {
    /** Who a channel identity is (the identity maps: the config's, a host's, the modules' extra entries). */
    identify(a: IdentifyArgs): Promise<Identity>;
    /** This module's extra identity map entries (replacing its earlier ones, those of its `identities` hook too), below the configured and the host's. */
    setExtraIdentities(entries: IdentityEntry[]): void;
    /** A new topic of a flat conversation with an agent (current from now on); its id. */
    newTopic(agent: string, conversation: string, title?: string): string;
    /** The agent a flat conversation was switched to (`/agent`), if any. */
    conversationAgent(conversation: string): string | undefined;
    /** Switch a flat conversation to an agent (one of `agents.names()`; another throws): its inputs go to that agent's current topic from now on. */
    setConversationAgent(conversation: string, agent: string): void;
    /** Record how an input the module gives a lane itself (`lanes.input`) was placed: its routing record, what `explain <inputId>` shows. */
    record(e: RouteExplanation & { at: number }): void;
  };
  /** Sessions' lanes. */
  readonly lanes: {
    /** A lane is open for the session. */
    has(sessionKey: string): boolean;
    /**
     * Open the session's lane (with this agent, and optional workspace cwd, in-memory env,
     * native disallowed tool rules, loop-guard principal exemptions, reset, or eager harness open).
     * `agent` may name a placed instance, `@<machine>/<target>` (the placement provider's adapter):
     * the session then runs on that instance with no profile, instructions or tools, as on a
     * provided agent.
     */
    open(
      sessionKey: string,
      agent?: string,
      opts?: {
        cwd?: string;
        env?: Record<string, string>;
        disallowedTools?: readonly string[];
        allowedMcpTools?: readonly string[];
        isolatedPosture?: boolean;
        loopGuardExemptPrincipals?: readonly string[];
        eager?: boolean;
        reset?: boolean;
        /**
         * The native session the lane's harness opens resume, over what its log names (an adoption: a
         * terminal agent's `<machineId>/<nativeId>`, observe-only §2.3); a later bind replaces it.
         */
        resume?: string;
        /**
         * Where the session runs, kept as a created session's place (`place:<key>`, feature
         * `session.create.place`) when it has none: a placed instance `@<machine>/<target>`. With a
         * configured `agent` (`agents.placed`), the session is then any placed session of that agent:
         * recorded, listed, routed and run the same way (an adopted terminal agent on its machine's
         * observe instance, observe-only §2.3; decision 68).
         */
        place?: { instance: string };
      },
    ): Promise<{ workerPid?: number } | void>;
    /** OS PID of the live harness child process backing this session's lane, when available. */
    workerPid?(sessionKey: string): number | undefined;
    /** Close an open lane (and its harness child process), if any. */
    close?(sessionKey: string, reason?: string): Promise<void>;
    /**
     * Set or clear authoritative per-session instructions (`HarnessOpenArgs.instructions`) on an
     * idle session; throws an error with `code: 'busy'` when a turn or pending request is active.
     */
    setInstructions?(sessionKey: string, instructions: string | null): Promise<void>;
    /**
     * A client command (input, interrupt, resolve, …) to a session, as from `origin`: a peer's, as
     * for `input` (any other origin rejects); the policy decides as for any client.
     */
    command(cmd: ClientCommand, origin: Origin): Promise<KernelOutcome>;
    /**
     * Give a session's lane an input the module stamped itself (opening the lane when it is not
     * open): a peer's (`origin.kind: "peer"`, an agent outside this daemon), with its own cause.
     * Any other kind, a principal carrying the `owner` label and one of the owners
     * (`policy.owners`) reject: a person's, a host's or the kernel's origin is the kernel's to give.
     * `channelContext.nativeCommand` and `loopGuard` are dropped (only the kernel sets them). The
     * lane decides as for any input (its loop guard may keep it as context: `observe_only`).
     * Throws an error with a `code` when the session cannot open (its agent is gone).
     */
    input(sessionKey: string, input: InputRecord, mode?: 'queue' | 'steer' | 'interrupt', expectedTurnId?: string): Promise<KernelInputResult>;
    /** The fourth argument of input is enforced inside the lane, including interrupt-and-send. */
    readonly inputTurn?: true;
    /**
     * Take inputs a peer queued in a session back out of its queue before a turn takes them (a
     * prompt its client cancelled): recorded as `input.cancelled` with reason `withdrawn`, never
     * read by the agent. Only those of `inputIds` still queued whose origin is a peer's with
     * `origin`'s principal (CT-1: a caller cancels only what it queued itself); `origin` as for
     * `input` (any other kind, an owner-labelled principal and one of the owners reject). The ids
     * taken out: none when no lane is open, or a turn took them already.
     */
    withdraw(sessionKey: string, inputIds: string[], origin: Origin): Promise<string[]>;
    /** All mutations, including author checks and replacement content checks, run on the session lane. */
    manageQueue?: ManageQueue;
    steerQueued?(sessionKey: string, inputId: string, origin: Origin, authorize: (record: InputRecord) => Promise<boolean>): Promise<'steered' | 'queued' | 'not_queued'>;
    /**
     * What the module may run beside the open lane of a configured agent's session: an ephemeral
     * turn on the harness one of its turns ran on (topic titles). Undefined when no lane is open
     * for the session, for a task run's session, and when its agent is not a configured one (the
     * default agent of a deployment without `agents`).
     */
    harness(sessionKey: string): KernelLaneHarness | undefined;
  };
  /**
   * What a session's next turn runs, and what is set for the session over the agent's run (the
   * owner's run-config commands: `/preset`, `/model`, `/effort`, `/plan`, `/bypass`). The kernel
   * keeps what is set (its records, across restarts) and applies it over what the agent's policy
   * plans (`Policy.plan`), so it holds also while no module sets it. A preset is what the module
   * providing named run defaults gives for its name (`ModuleManifest.runDefaults`), asked when it applies.
   */
  readonly runConfig: {
    get(sessionKey: string): KernelSessionRun;
    /**
     * From the session's next turn (PL-4), through the function `session.config.set` goes through:
     * the session's caps (`unsupported`), the effort levels (`effort_unknown`), its place (PL-3:
     * `machine_mismatch`, `harness_unavailable`, `model_unknown`) and `newContext` are checked, a
     * refusal throws an error with that `code`; each change writes `config.changed`, `by` the
     * principal of `origin` when given, else `module:<id>` (the same values again: nothing written).
     */
    set(sessionKey: string, o: KernelRunOverrides, origin?: Origin): void;
    /** Feature `session.config`: the `session.config` frame's answer for a session. */
    config(sessionKey: string): SessionConfig;
    /**
     * Feature `session.config`: the `session.config.set` frame, as `origin` (`Policy.control`; one that
     * is not the owner: the agent's `sessionParams.models`), with its answers and codes. `lenient` (the
     * chat's `/model`; the owner only): a bare name that is not listed is taken as a model id (`takenAsId`).
     */
    change(sessionKey: string, set: SessionConfigSet & { lenient?: boolean }, origin: Origin): Promise<KernelRunConfigChange>;
    /** The presets the module providing named run defaults gives, in its order (none without one that is on). */
    presets(): KernelPreset[];
    /**
     * The configured harness instances that declare Plan mode (`plan`) or the owner's profile
     * switch, by display name (else instance name; each once); with none, the registered kinds
     * that declare it (`HarnessModule.declares`).
     */
    offering(cap: 'plan' | 'ownerProfileSwitch'): string[];
  };
  /** The running adapter that sends to a route (its channel and account), if any. */
  channelFor(route: { channel: string; account: string }): ChannelAdapter | undefined;
  /**
   * Where a send to `route` goes out: the route with the account of the running channel that sends
   * it (a channel id with a single entry takes a route naming another account, as a host's
   * `deliver` does), or why no running channel sends it (`message`: what is configured and what runs).
   */
  resolveRoute(route: ReplyRoute): { ok: true; route: ReplyRoute } | { ok: false; message: string };
  /**
   * Send a message on a route through the outbox: once per `operationId` (also across restarts),
   * settled in `sessionKey`'s log. Undefined when no running channel sends to the route.
   * `external`: the client outside the daemon it sends for; the outbound record and `explain`
   * name it, also when the send settles after a restart (EX-8). U20: the kernel says what the send is
   * (`delivery.settled.kind`): a client's message is `tool` (an `outbound.scoped` host checks it with
   * its content where its scope is: `held` or `rejected` then, never sent), any other the module's own
   * `notice` (the daemon's, not an agent's: no exit check).
   */
  send(route: ReplyRoute, msg: RenderedMessage, a: { operationId: string; sessionKey: string; turnId?: string; external?: ExternalSender }): Promise<KernelSendResult | undefined>;
  /** A send through the outbox by `operationId`, once it has settled (also before a restart). */
  settled(operationId: string): KernelSettledSend | undefined;
  /**
   * The outbound check of a send that is no turn's own reply (DL-6; `from`: who asks, as a
   * one-input turn of the module's own log): a host that declared `outbound` decides, and while it
   * is away nothing goes; else the embedder's `Policy.outbound`; else it is allowed (the module's
   * own bounds, checked before, are the local allowance). U20: with `content`, a host that also
   * declared `outbound.content` gets it (`kind: tool`) and may take it: `{ hold: true }`, which the
   * module settles with `hold` (never sent). Without `content` the answer is never a hold.
   */
  outbound(from: TurnContext, to: ReplyRoute, content?: RenderedMessage): Promise<'allow' | 'deny' | KernelHold>;
  /**
   * Settle a send the outbound check held (U20, `outbound`'s `{ hold: true }`) as `held` without
   * sending it: once per `operationId` (an earlier outcome is answered as it was), in `sessionKey`'s
   * log (`delivery.settled`, `result: "held"`, `kind: tool` when `external` names the client).
   */
  hold(route: ReplyRoute, a: { operationId: string; sessionKey: string; external?: ExternalSender; reason?: string }): KernelSendResult;
  /**
   * The deployment's owner: the configured and active-host owner principals (from `policy.owners`,
   * `AGENTS_IO_OWNERS`, `identities`, and any active host binding table carrying the `owner` label),
   * and the one session every owner DM goes to (`policy.ownerSessionKey`), when the deployment fixes one.
   */
  owner(): { principals: string[]; sessionKey?: string };
  /** The owner's own chat with the deployment (no reply target), while known. */
  ownerRoute(): ReplyRoute | null;
  /**
   * Deliver a held input to the session the binding table places it in (or `session` scope, or
   * `agent`), with its original origin, as the host's `inbound.redispatch` does; `by` is recorded.
   * `on` (default `dispatch`): `context` records it as context of that session instead of a turn's
   * input (IN-6: handed to its next turn, once, also across a restart). The input id is
   * `<input>~r<item.cursor>`, so the same item placed again is the lane's duplicate (IN-5).
   * Refused when it cannot be placed, or by the session's lane (`code: "refused"`, its reason).
   */
  redispatch(item: InboundItem, o: { by: string; session?: SessionScope; agent?: string; on?: 'dispatch' | 'context'; note?: string }): Promise<{ ok: true; sessionKey: string; inputId: string } | { ok: false; code: string; message: string }>;
  /**
   * The cause an agent-authored send of the turn `turnId` of a session carries (`SendOp.cause`):
   * the turn's hop + 1 and its chain as an opaque id, the same value the outbox gives that turn's
   * own sends (EX-5). For a module that carries such a message by itself (the agent mailbox: a
   * reply it sends at the end of a turn, a draft that waits for the owner's tap). Read only;
   * undefined when the session's lane does not know the turn (none open, or an unknown turn id).
   */
  causeOf(sessionKey: string, turnId: string): { hop: number; chain: string } | undefined;
  /**
   * The outbound index (agent-messaging §4.3.3): the session whose turn delivered platform message
   * `providerMessageId` on `channel` (any account of it). Only a turn's own sends answer; a host
   * `deliver` or a system reply is nobody's. Undefined when no turn here sent it, or its record was
   * pruned with the outbox. Read only (the triage module: a reply to a session's message is that
   * session's, TR-4).
   */
  sentBy?(channel: string, providerMessageId: string): { sessionKey: string; turnId: string } | undefined;
  /** `aio explain`: a routing record, a side effect by operationId, or (`chain`) an agent input's chain. */
  explain(inputId: string, chain?: boolean): KernelOutcome;
  /** The connected host (the local socket's host role). */
  readonly host: {
    connected(): boolean;
    /** It answers this policy callout (`route`, `resolve`, `review`, `outbound`, `contact`, `external`). */
    answers(hook: string): boolean;
    /** The host that last connected declaring `hook`, while it is not answering it: what that hook decides is denied until it is back. */
    heldBy(hook: 'outbound' | 'external'): string | undefined;
    /**
     * Ask the host's `external` hook (while it `answers('external')`); throws when no valid answer
     * comes in time. `args.endpoint` says where the client came in: the module's own id (another
     * throws), which a module that is not the external MCP endpoint always gives.
     */
    external(args: ExternalCalloutArgs): Promise<ExternalCalloutAnswer>;
    /** Whether `token` is the host token (a module never gets the token itself). */
    isToken(token: string): boolean;
  };
  /** Execute an agent-scoped RPC on behalf of a bearer session token or an observed witness (`Gateway.handleSessionRpc`). */
  agentRpc?(req: KernelAgentRpcRequest): Promise<KernelAgentRpcResult>;
  /** Mint a host-bound, machine-bound bearer session token (returns plaintext token + SHA-256 hash). */
  mintSessionToken?(args: { hostId: string; sessionKey: string; agent?: string; machineId: string; bid: string; esid?: string }): { token: string; tokenHash: string };
  /** Associate a minted session token hash with the compute binding `esid` once opened. */
  bindSessionTokenEsid?(tokenHash: string, esid: string): void;
  /** Whether `(sessionKey, bid)` already holds an active (unrevoked) session token. */
  hasActiveSessionToken?(sessionKey: string, bid: string): boolean;
  /** Revoke every session token bound to `machineId`. */
  revokeMachineTokens?(machineId: string): void;
  /** Revoke every session token bound to `bid`. */
  revokeBindingTokens?(bid: string): void;
  /** Retry deferred wake deliveries after a machine comes live. */
  retryDeferredListen?(): void;
  /**
   * Reopen a non-live, non-archived pane-placed host-driven session so its executor can follow a
   * live hand-opened terminal holding its conversation without opening a tab or typing input (RS-10).
   */
  reopenDrivenPane?(sessionKey: string): Promise<boolean>;
  /** Shared host HTTP/WS mux seam; present on shared-host tenants, undefined standalone (TN-5). */
  readonly http?: KernelHttp;
  /** Read-only host release metadata (version, release root, dataDir) when known by the host. */
  readonly release?: KernelReleaseInfo;
}
