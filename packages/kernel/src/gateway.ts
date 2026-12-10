import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync } from 'node:fs';
import { homedir, hostname as osHostname } from 'node:os';
import { dirname, join, resolve as resolvePath } from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import {
  EXEC_FEATURES,
  defaultLayers,
  hasRunSettings,
  mergeLayers,
  type RunEnv,
  setDefault,
  SettingsDefaults as SettingsDefaultsSchema,
  type SettingsDefaults,
  type SettingsDefaultsSetArgs,
  type SettingsLayer,
  isRoleModelId,
  runAliasEnv,
  RUN_ALIAS_KEY,
  takesRunAliases,
  AppointedReplyArgs,
  AGENTS_LIST_LIMIT,
  ClientCommand as ClientCommandSchema,
  InboundEnvelope,
  DISPATCH_LIMIT_DEFAULT,
  DISPATCH_LIMIT_MAX,
  EXEC_RPC_LIMITS,
  PROTOCOL_VERSION,
  ListenAddRequest,
  ListenConsentRequest,
  ListenListRequest,
  ListenNextRequest,
  ListenStopRequest,
  ListenTimerAddRequest,
  ListenTimerCancelRequest,
  ListenTimerListRequest,
  ListenTimerPauseRequest,
  ListenTimerResumeRequest,
  RulesAddArgs,
  RulesListArgs as RulesListArgsSchema,
  RulesRemoveArgs,
  RulesTestArgs,
  ScheduleDraft,
  SessionAskRequest,
  SessionTellRequest,
  WaitAddRequest,
  watchSourceKind,
  authoritativeConversationId,
  canonicalHarnessKind,
  check,
  classifyRequestRisk,
  errors,
  type CallerWhoamiAnswer,
  type AgentReachCapability,
  type AgentReachEntry,
  type AgentsListAnswer,
  type ListenKind,
  filterLaunchFlags,
  formatAddress,
  parseModelContextWindow,
  recordRestoreError,
  redactLine,
  restoreDetached,
  restoreEach,
  restoreEachAsync,
  routeKey,
  sanitizeDiffFileAnswer,
  sanitizeFsFindAnswer,
  sanitizeFsListAnswer,
  sanitizeFsReadAnswer,
  sanitizeGitDiffAnswer,
  sanitizeGitStatusAnswer,
  sanitizeItemDiffAnswer,
  workspaceFsFind,
  workspaceFsList,
  workspaceFsRead,
  workspaceGitDiff,
  workspaceGitStatus,
  type AdminQueue,
  type CapturedItemDiff,
  type ContextUsage,
  type RestoreFailure,
  type SessionDiffFileQuery,
  type SessionFsFindQuery,
  type SessionFsListQuery,
  type SessionFsReadQuery,
  type SessionGitDiffQuery,
  type SessionGitStatusQuery,
  type SessionItemDiffQuery,
  type Attention,
  type ConfigFollowStatus,
  type ReplayProgress,
  type BackendAccess,
  type ClientKeyBounds,
  type ClientKeyInfo,
  type ClientKeyScope,
  type ClientsKeyResult,
  type ClientsListResult,
  type HostBlobPut,
  type DispatchRecord,
  type DispatchState,
  type DispatchWaiter,
  type DeliveriesListQuery,
  type DispatchedAnswer,
  type FeedDeliveryCategory,
  type IoItemDestination,
  type IoItemRecord,
  type IoNoticeUpstream,
  type LetterKind,
  type IoRuleDraft,
  type IoRuleStanding,
  type IoRuleTestSample,
  ItemsListQuery,
  type RulesListArgs,
  type RulesRemoveResult,
  type DispatchedQuery,
  type FeedDelivery,
  type ExecObservedChild,
  type NoticesReadResult,
  type OwnerGroupNotice,
  type OwnerGroupsNoticesReadResult,
  type OpenRequest,
  type ParkedRequest,
  type AppointedDecisionsListQuery,
  type AppointedReplyResult,
  type AppointmentDraft,
  type RequestChangeEvent,
  type RequestOverturnArgs,
  type RequestsListAnswer,
  type Resolver,
  type WaitNotice,
  type Waiter,
  type BackendsForgetResult,
  type BackendsKeyResult,
  type BackendsListResult,
  type ObserveDeclaration,
  type OverviewReadResult,
  type SessionCaps,
  type SessionAdoptAnswer,
  type SessionAdoptArgs,
  type SessionHistoryAnswer,
  type SessionHistoryPage,
  type Placement,
  type PlacementMachine,
  type PlacementObserved,
  type AdminSession,
  type AdminSessions,
  type AdminChannelsApplied,
  type AdminContext,
  type AdminStatus,
  type BlobAccess,
  type BodyOf,
  type BuiltChannel as CreatedChannel,
  type ChainExplanation,
  type ChainLink,
  type ChannelAdapter,
  type ContactArgs,
  type ContentBlock,
  type EffectExplanation,
  type Evidence,
  type HarnessAdapter,
  type HarnessPlace,
  type HarnessAvailability,
  type HarnessCaps,
  type HarnessEvent,
  type HarnessOpenArgs,
  type HarnessSession,
  type KernelHttp,
  type KernelReleaseInfo,
  type KernelSubscription,
  type ModuleConnection,
  type HostRequestFrame,
  type HostSlotsStatus,
  type IdentityEntry,
  type InfoBasis,
  type InputRecord,
  type InputSource,
  type KernelTimers,
  type ListenItem,
  type ListenTimer,
  type LiveEndpoint,
  type LiveSpeaker,
  type LiveStartArgs,
  type LoopGuardTrip,
  type HarnessDeclarations,
  type HarnessFactoryInit,
  type HarnessKernel,
  type HarnessRequestFingerprint,
  type HarnessTurnView,
  type HarnessTakeover,
  type HarnessTakeoverArgs,
  type Origin,
  type Policy,
  type NativeClient,
  type RenderedMessage,
  type ReplyRoute,
  type SessionEvent,
  type ExternalSender,
  type KernelLaneHarness,
  type KernelPreset,
  type KernelRunOverrides,
  type KernelNamedModel,
  type ModelsAnswer,
  type ModelsQuery,
  type ModulePlacement,
  type ObservePane,
  type PastCursor,
  type PastSession,
  type SessionsPastAnswer,
  type SessionArchiveAnswer,
  type SessionArchiveClose,
  type SessionRenameAnswer,
  type SessionTitleSource,
  type LaunchRecord,
  type SessionInfoAnswer,
  type SessionInfoNow,
  type SessionInfoQuery,
  type NativePast,
  type SessionCloseAnswer,
  type ArchivedFilter,
  type SessionsPastQuery,
  SessionReadQuery,
  type SessionReadAnswer,
  type RefTarget,
  READ_PAGE_LIMIT_DEFAULT,
  REF_HANDLE,
  type RunConfigApplies,
  type SessionConfig,
  type SessionConfigSet,
  type SessionCreateAnswer,
  type SessionCreateArgs,
  type KernelSendResult,
  type KernelSessionRun,
  type KernelSlots,
  type RunSpec,
  type ScheduleView,
  type TimerChangeEvent,
  type SessionLaunch,
  type SessionPrepare,
  type SessionPrepareResult,
  type SessionEnvSupport,
  type SessionCompact,
  type SessionCompactResult,
  type SessionPrewarm,
  type SessionPrewarmResult,
  type InboundRedispatch,
  type InboundRedispatchResult,
  type TestFault,
  type TestReplay,
  type TestReplayResult,
  type Tier,
  type TopicSwitchFrame,
  type TurnContext,
  type TurnEnd,
  type TurnProvenance,
  type WakeStanding,
  type WakeStandingKind,
  type Watch,
  cleanOneLine,
  type WatchAgentEventType,
  type WatchDraft,
  type WatchListFilter,
  type RunEnded,
  parseWaitActionId,
  CommandModelSource,
  LaunchMaterialSource,
  type LaunchMaterialSupport,
  launchMaterialEvents,
  prepareLaunch,
  sessionWithEvents,
  acpInstanceFlavor,
  formatDrivenHarnesses,
  harnessMatchesInstance,
  hasProcessSettings,
  sameModelProcess,
  processSessionFilesDir,
  sessionFilesDir,
  sweepProcessSessionFiles,
  type CatalogEntry,
  type ModelProcessSettings,
  type ModelResolution,
  type ModelSourceResult,
  CredentialProxy,
  SecretStore,
  resolveSecretsDir,
  wrapSessionWithCredProxy,
} from '@agents-io/protocol';
import {
  Compositor,
  DEFAULT_MAX_DELEGATION_DEPTH,
  DEFAULT_REQUEST_WAIT_POLICY,
  FsBlobStore,
  HostQueue,
  Hub,
  Ingress,
  Lane,
  LaneUnavailableError,
  LiveTransportError,
  type LiveSpeakerOrigin,
  Outbox,
  buildResumeHint,
  requestTurnKey,
  sanitizeOutboxPreview,
  validateDeclaredDefaults,
  type RequestMilestoneEvent,
  type RequestWaitPolicy,
  type RequestWaitStateUpdate,
  type RuleListenItemMeta,
  Router,
  SqliteSessionLog,
  MIN_READER_VERSION,
  SOURCE_MISMATCH,
  TOPIC_ALREADY_HERE,
  TOPIC_HANDED_ALREADY,
  TopicError,
  TopicRegistry,
  FinalFiringError,
  ScheduleDispatcher,
  ScheduleError,
  ScheduleRegistry,
  SelfWakeLimitError,
  creatorOf,
  isPersonHere,
  shortestMinutes,
  type Schedule,
  type TimerDeliveryOutcome,
  WatchDispatcher,
  WatchRegistry,
  defaultPolicy,
  trustedWakeStanding,
  OWNER_LABEL,
  ownerFeedGroups,
  ownerPrincipalsOf,
  type OwnerFeedGroup,
  parseQuestionActionId,
  questionTextAnswer,
  type AddWatchResult,
  type CommandHooks,
  type CommandResult,
  type Delivery,
  type DeliveryRecord,
  type ExitVerdict,
  type EmitSource,
  type LaneOptions,
  type LoopGuardStats,
  type ModelReviewer,
  type ProducingTurn,
  type FullPolicy,
  type IngressResult,
  type RemoveWatchResult,
  addressesSelf,
  channelRefOf,
  mayBeEcho,
  type SessionLog,
  type TopicChange,
  type TopicRecord,
  topicContext,
  topicView,
  handoverRefusal,
  HOST_RESTARTED,
  settleLeftoverInputs,
  withdrawLeftoverRequestsFromLog,
  withholding,
  isSnapshotEvent,
  type Subscription,
  type NewTopicFlags,
  LogTurns,
  reduceBrief,
  reducePage,
  reduceTurn,
  renderRead,
  turnsFromTranscript,
  type BriefHeader,
  type BriefTurn,
  type Reduced,
  isExternalInput,
  isGroupInput,
} from '@agents-io/session';
import { HostMcpServer, HostTools, ToolError, agentIdentity, agentOrigin, scheduleRouteRefusal, toolCatalog, type AnswerRequestResult, type TopicHandover } from '@agents-io/host-mcp';
import { NO_REGISTRIES } from './core.js';
import { badChannelAdapter, declaredInner, loadHarnessModule } from './module-loader.js';
import { descriptorAdmin } from './module-channel.js';
import { BUILTIN_PROFILES, ConfigError, EMBEDDED_HARNESS, UNGRANTED_EVIDENCE, agentSpec, isImplicitChannel, configTable, consoleSettings, resolveModules, tenantEnv, type AgentConfig, type Config, type ConsoleConfig, type HarnessInstance, type ModuleLaunch, type ResolvedChannel } from './config.js';
import { canonical, type ConsoleConfigStore, type ConsoleFactory, type ConsoleListener, type ContributedRoute } from './console-host.js';
import { ConfigFileWatcher } from './config-watcher.js';
import { AdminClaims, adminContributions } from './admin-contributions.js';
import { BACKEND_ID, BackendKeyError, BackendKeys } from './backends.js';
import { checkClientKeyCreateBounds, DEFAULT_CLIENT_KEY_PERMISSION_MODES, localPathUnderRoots, normalizeRemotePath, remotePathUnderRoots } from './client-key-gate.js';
import {
  ClientBlobs,
  ClientKeyError,
  ClientKeyLimiter,
  ClientKeys,
  clientKeyIdOfOrigin,
  type ClientKeyLimitsOverride,
  type VerifiedClientKey,
} from './client-keys.js';
import { tenantChannelModuleMeta, type ChannelRegistry, type DefaultEvidence } from './channel-registry.js';
import type { HarnessRegistry } from './harness-registry.js';
import type { ImportConfigModules } from './config-modules.js';
import { NamedRuns, type NamedRun } from './run-defaults.js';
import { parseClientFrame, type ClientCommand, type SessionInfo } from './frames.js';
import { answerMethod, type MethodAnswer } from './client-methods.js';
import { methodEntry } from '@agents-io/protocol';
import { ClientOps, type Op, type OpFrame, type OpOutcome } from './client-ops.js';
import { HostService, isHostOrigin, type CalloutHook, type TenantFrames } from './host.js';
import { BLOB_REF_RE, blobRefsOfInputs, BlobRetention, type BlobRetentionLimits } from './blob-retention.js';
import { HostBlobs, MAX_ATTACHMENTS, type HostBlobsLimits } from './host-blobs.js';
import { HostLock } from './host-lock.js';
import { historyExternal, historyPage } from './external-view.js';
import { LocalServer, type Peer } from './local-server.js';
import { privateDb, privateDir } from './private.js';
import { DaemonRecords, type CauseRecord, type OutboundRecord } from './records.js';
import { checkLaunch, launchView, sameLaunch, type LaunchCheck } from './launch.js';
import { RUN_RULE, Runs, type RunOverrides } from './runs.js';
import { DispatchStore, dispatchStateOfRun, toDispatchWaiter } from './dispatches.js';
import { RequestWaitStore, parseGrantScope } from './request-wait.js';
import { IoRuleEngine, IoRuleStore, type ExecutionInspection, type SessionResolveCmd } from './io-rules.js';
import { IoItemStore } from './io-items.js';
import { describePlaces, itemPlaces, rulePlaces, type PlaceSources } from './places.js';
import {
  appointmentsAdd as compatAppointmentsAdd,
  appointmentsList as compatAppointmentsList,
  appointmentsRemove as compatAppointmentsRemove,
  requestAppointedReply as compatRequestAppointedReply,
  validateHostAgentResolver as compatValidateHostAgentResolver,
} from './io-rules-compat.js';
import { lowerLegacyRules } from './io-rules-plan.js';
import { isInternalStreamKey } from './stream-keys.js';
import { DEFAULT_WAITS, KernelWaits, agentSessionOf } from './waits.js';
import { FeedDeliverer } from './feed-deliverer.js';
import { KernelListen, type KernelListenDeps, type TargetInfo, type TimerResumeCheck } from './listen.js';
import { SessionTokenStore } from './session-tokens.js';
import { runCommand, type CommandHost, type CommandReply, type CommandTable } from './commands.js';
import { capsLine, deriveSessionCaps } from './session-caps.js';
import { LOCAL_MACHINE, formatContextUsage, readGitBranchSync, resolveSessionState, resumeCommandFor, shortenHome, whereLine } from './placement.js';
import { SessionIndex, archiveChange, foldEventsToSessionFiles, type IndexPosition, type IndexRow, type IndexedStart } from './session-index.js';
import { resolveSessionDiffFile, resolveSessionItemDiff } from './item-diff.js';
import { RefHandles } from './refs.js';
import { PAST_LIMIT_DEFAULT, PAST_LIMIT_MAX, PAST_REMOTE_BUDGET, decodePastCursor, encodePastCursor, expandHome, hostedPastId, inPastDir, mergePast, nativeBefore, nativePastId, pastAfter, type PastItem, type PastPos, type PastSource } from './sessions-past.js';
import {
  catalogEntries,
  checkLocalCwd,
  configBare,
  createdBy,
  createdInputId,
  createdSessionKey,
  mayBeCatalog,
  modelEntries,
  parsePlace,
  parsePlacedInstance,
  placeFlag,
  placedInstance,
  refusal,
  resolveName,
  type CatalogView,
  type ConfigName,
  type CreateRefusal,
  type PlaceRecord,
  type ResolvedName,
} from './session-create.js';
import { ModuleHost, ModuleRegistry, kernelContext, type KernelBackend, type ResolvedModule } from './modules.js';
import { ephemeralTurn } from './ephemeral-turn.js';
import { MAX_REPLAY_TIMES, TEST_HOOKS_ENV, TestHooks } from './test-hooks.js';
import { consoleUrlPath, loadOrCreateTokenFile, removeTokenFile, TokenError, tokenPath, writeTokenFile } from './token.js';

export type LogFn = (level: 'debug' | 'info' | 'warn' | 'error' | 'fatal', msg: string, data?: unknown) => void;

/**
 * A hub subscription as a module reads it (`KernelContext.subscribe`): the hub's snapshot (a `native`
 * event `agents-io.snapshot`, kept so for the local socket's clients) is a `session.snapshot` event.
 */
function moduleSubscription(sub: Subscription): KernelSubscription {
  return {
    get dropped() {
      return sub.dropped;
    },
    close: () => sub.close(),
    async *[Symbol.asyncIterator]() {
      for await (const e of sub) {
        if (!isSnapshotEvent(e)) yield e;
        else {
          const { native, ...rest } = e;
          yield { ...rest, body: { t: 'session.snapshot', snapshot: native } };
        }
      }
    },
  };
}

/** The log without `GatewayOptions.logger`: stderr. */
const defaultLog: LogFn = (level, msg) => console.error(`[aio] ${level}: ${msg}`);

/** An in-process channel handed to the gateway (an embedder's adapter, tests and e2e scripted ends). */
export interface ExtraChannel {
  adapter: ChannelAdapter;
  account?: string;
  tier?: Tier;
}

export interface GatewayOptions {
  config: Config;
  /**
   * Use this harness for every instance instead of building them from the config (tests; the
   * embedder's adapter of a kernel with no harness kind, `coreRegistries`: the config's one instance
   * `EMBEDDED_HARNESS` stands for it).
   */
  harness?: HarnessAdapter;
  /** Build instance adapters with this instead of `buildHarness` (tests). */
  buildHarness?: (instance: HarnessInstance) => HarnessAdapter;
  /** The harness kinds instances are built from (default none; `@agents-io/daemon`'s: the built-in ones): the registry the config was resolved with. */
  harnessRegistry?: HarnessRegistry;
  /** Optional fallback for per-harness CLI resume commands when a kind is observe-only (not registered in `harnessRegistry`). */
  resumeCommand?: (kind: string, nativeId: string) => string | undefined;
  /**
   * The channel types configured channels are built from (`ChannelModule.create`; default none;
   * `@agents-io/daemon`'s: the built-in ones): the registry the config was resolved with. It also says who owns
   * an entry's channel id and the evidence an entry gives without a grant.
   */
  channelRegistry?: ChannelRegistry;
  /**
   * The feature modules (`ModuleManifest`; default none; `@agents-io/daemon`'s: the built-in ones):
   * the registry the config was resolved with (`Config.modules` names exactly its modules).
   */
  moduleRegistry?: ModuleRegistry;
  /**
   * How the config's module files were imported (`ConfigModules.importModules`: what
   * `loadConfigModules` answers with the registries, so `...registries` passes it): the console
   * then reads a document it shows, validates, writes or applies live as the next start would, its
   * module files imported (`ConfigStoreOptions.importModules`). Without it the console reads every
   * document with the registries above, and a `modules` entry they lack is an error there.
   */
  importModules?: ImportConfigModules;
  /** In-process channels besides the configured ones (with `coreRegistries`, the only ones: no channel type is registered). */
  channels?: ExtraChannel[];
  /** Build a configured channel's adapter with this instead of its type's `create` when it returns one (embedding, tests). */
  channelAdapter?: (ch: ResolvedChannel) => ChannelAdapter | undefined;
  /**
   * Hooks that replace defaultPolicy's. A `Policy.admit` here is legacy: it then
   * routes instead of the default binding table (watches still apply).
   */
  policy?: Partial<Policy>;
  /** Use this log instead of SQLite at `config.logPath` (tests). */
  log?: SessionLog;
  /** Use this watch registry (default: tables in the SQLite log's database, else in memory). */
  watches?: WatchRegistry;
  /** Serve the local client socket (default true). */
  listen?: boolean;
  /** Optional overrides/hooks for `KernelListen` (limits, clock, pane echo/typing test doubles). */
  reachListen?: Partial<Pick<KernelListenDeps, 'limits' | 'now' | 'checkPaneEcho' | 'deliverPaneLine' | 'deliverExit' | 'isSharedSession' | 'targetInfo' | 'isMachineLive' | 'canResumeForTimer'>>;
  /** Every host output-tool call (debugging; e2e checks what harnesses send in `_meta`). */
  onToolCall?: (e: { sessionKey: string; tool: string; meta: Record<string, unknown> | undefined; ok: boolean; error?: string; provenance?: TurnProvenance }) => void;
  /** Tee of raw harness events per session (conformance checks). */
  onHarnessEvent?: (sessionKey: string, e: HarnessEvent) => void;
  logger?: LogFn;
  /** Host token (default: from `tokenFile`, else a fresh random one; written next to the socket when listening). */
  token?: string;
  /**
   * Operator-set host token file (`aio serve --token-file`; default `config.host.tokenFile`):
   * read if present, else generated and written (0600). Ignored when `token` is given.
   */
  tokenFile?: string;
  /** Inbound push: how long a pushed item waits for the host's result, and the retry delay (tests). */
  hostPush?: { timeoutMs?: number; retryMs?: number };
  /** Blobs over the host protocol (PB-6): the clock and the limits of backends' staged uploads (tests). */
  hostBlobs?: HostBlobsLimits;
  /** Retention of the shared blob store: the sweep interval, the put-away delay, the clock (tests). */
  blobRetention?: BlobRetentionLimits;
  /** Scoped client keys (CK-4): override connection, frame-rate, and blob byte limits (tests). */
  clientKeys?: ClientKeyLimitsOverride;
  /** Serve the console API per `config.console` (default false; `aio serve` turns it on unless `console.enabled` is false); it needs `consoleFactory`. */
  console?: boolean;
  /**
   * What serves the console API and edits the config file (`@agents-io/console`'s `consoleFactory`;
   * `@agents-io/daemon` gives it): the composition root's. Without it there is no console:
   * `console: true` fails the start (`ConfigError`), and there is no `configStore`.
   */
  consoleFactory?: ConsoleFactory;
  /**
   * Environment of provisioning children and admin contributions (`AdminContext.env`; default
   * process.env, but for a tenant not in `tenants.local` its own env file only, TN-3; tests).
   */
  consoleEnv?: NodeJS.ProcessEnv;
  /**
   * TN-6 (docs/design/tenants §2.4): the supervisor's account registry. Asked before the
   * configured channels start (at boot and on every live apply) with each channel's platform
   * account (`ChannelModule.platformAccount`; undefined: not claimed), in config order; answers,
   * per channel, undefined (this kernel holds it now) or why not ("account held by another
   * tenant"): that channel is not started, the others are. This kernel's claims missing from the
   * list are released. Absent: nothing is claimed (a host without tenants).
   */
  claimAccounts?: (accounts: ReadonlyArray<{ type: string; account: string } | undefined>) => ReadonlyArray<string | undefined>;
  /** `tenant.*` host frames (the supervisor of a shared host, on the host's own kernel only). */
  tenantFrames?: TenantFrames;
  /**
   * `console.liveChannels`: how long a channel started live may take to fail its
   * `start` before it is reported `started` (default 1000). Bridges report their first
   * connect at once and are not waited for.
   */
  channelStartGraceMs?: number;
  /**
   * `console.liveChannels`: debounce window in ms for following on-disk config/env file changes
   * (default 200; tests).
   */
  configWatchDebounceMs?: number;
  /**
   * Test hooks (`test.replay`, `test.fault`; HOSTS §4.3, SE-6): `aio serve` turns them on only
   * with AIO_TEST_HOOKS=1 in its environment. Default off: the frames answer `test_hooks_off`.
   */
  testHooks?: boolean;
  /** One outbox attempt's upper bound (default 60 s; tests). */
  outboxAttemptTimeoutMs?: number;
  /**
   * PB-8: how long one backend deliver in flight can make the inbound messages of its conversation
   * wait for it to settle, so that an echo arriving before its send returned is still known by its
   * message id (default 2 s, counted from the first inbound that waits for it; 0: no wait). Past it
   * a message goes on as an ordinary one for everybody but the backend that is still sending, whose
   * queue entry waits for the delivery to settle.
   */
  backendEchoWaitMs?: number;
  /**
   * The CLI a terminal UI's helpers run as, a script for `node` (`TakeoverServices.cli`: the
   * commands a harness kind adds, `HarnessModule.cli`, such as Claude Code's `tui-bridge`): the
   * composition root's (`@agents-io/daemon` gives its `aio`). Without it a takeover is refused.
   */
  cli?: string;
  /**
   * Two-slot keeper status (TS-10): provided only when this daemon runs under `aio host keep`.
   * Presence advertises feature `host.slots`, serves `host.slots.status` and `AdminStatus.slots`,
   * and enables host-role `optIn: ['slots']` (`slots.changed`).
   */
  slotsStatus?: () => HostSlotsStatus | undefined;
  /** Override `SCHEMA_VERSION` for SQLite log metadata (testing only; defaults to `SCHEMA_VERSION`). */
  schemaVersion?: number;
  /** Override `MIN_READER_VERSION` for SQLite log metadata (testing only; defaults to `MIN_READER_VERSION`). */
  minReaderVersion?: number;
  /**
   * Restore-only preflight mode (`aio host preflight` / `aio host update` live-state preflight):
   * runs module construction (`modules.setup`), SQLite open/migrations/schema checks, store
   * construction, harness factory validation, and every RS-10 startup restore loop against a
   * snapshot copy while suppressing ALL external side effects: no `HostLock`, no live token file
   * I/O, no channel creation/connection, no `modules.start()` (no executors/MCP/ACP/plugin starts),
   * no outbox replay, no feed deliveries, no harness probes/opens/turns, no timers/schedules firing,
   * and no local/console/MCP socket listeners. Enforced in one place so plugin modules/channels need
   * zero changes to stay safe.
   */
  restoreOnly?: boolean;
  /** Shared host HTTP/WS mux seam (`KernelContext.http`, present on shared-host tenants; undefined standalone, TN-5). */
  http?: KernelHttp;
  /** Host-provided `tenants.console` config for mounted tenant consoles (TN-3). */
  tenantConsole?: ConsoleConfig;
  /** Read-only host release metadata (`KernelContext.release`) and local machine version. */
  release?: KernelReleaseInfo;
}

/** Options for {@link Gateway.stop}. */
export interface GatewayStopOptions {
  /** Planned two-slot handover stop: runs Phase A (quiesce & drain while listeners stay open) then Phase B (cutover close). */
  handover?: boolean;
  /** Override outbox drain budget in ms (defaults to `2000` on handover, `5000` on normal stop). */
  outboxDrainMs?: number;
}

/** Outcome returned by {@link Gateway.stop}. */
export interface GatewayStopResult {
  /** True when every bounded stop/drain wait settled within its deadline. */
  clean: boolean;
  /** Labels of any phases, channels, or modules that exceeded their stop deadline. */
  timedOut: string[];
  /** Wall-clock timestamp (ms) recorded right after all channels aborted and closed. */
  channelsClosedAt?: number;
}

/** Live per-channel health snapshot returned by {@link Gateway.healthProbe}. */
export interface GatewayChannelHealth {
  id: string;
  account: string;
  state: 'starting' | 'running' | 'failed' | 'stopped';
  connected: boolean;
  disconnectedSince?: number;
  error?: string;
}

/** Liveness and readiness snapshot returned by {@link Gateway.healthProbe}. */
export interface GatewayHealthProbe {
  ok: boolean;
  reason?: string;
  eventLoopLagMs: number;
  maxEventLoopDelayMs?: number;
  replay?: ReplayProgress;
  sqliteOk: boolean;
  channelsFailed: number;
  channelsDisconnected: number;
  channelsTotal: number;
  channels: GatewayChannelHealth[];
  configFollow?: ConfigFollowStatus;
}

/** Outcome of a local command, mapped 1:1 onto a `result` frame. */
/** A frame's answer; a refusal may say what the refused value was and what there is instead (`detail`, the client wire only). */
export type Outcome = { ok: true; value: unknown } | { ok: false; code: string; message: string; retryable?: boolean; detail?: Record<string, unknown> };

/**
 * What is set for one session's future turns (`KernelContext.runConfig.set`: the owner-commands
 * module's `/preset`, `/model`, `/effort`, `/plan`, `/bypass`), kept in the records (flag
 * `run:<sessionKey>`) and applied over the agent's policy's plan (`withRunOverride`).
 */
interface RunOverride {
  preset?: string;
  model?: string;
  effort?: string;
  mode?: 'default' | 'plan';
  profile?: string;
  /** The model name as chosen (feature `session.create.place`, `KernelRunOverrides.named`); `instance` names the instance (or another machine's target) the session runs on. */
  named?: KernelNamedModel;
  /** Feature `session.create.aliases`: the models the harness uses for its own roles (`RunSpec.aliases`), set at the create. */
  aliases?: Record<string, string>;
  /** Feature `session.create.settings`: the harness's own settings and variables (`RunSpec.settings`, `.env`), the saved defaults and the create's, merged. */
  settings?: Record<string, unknown>;
  env?: RunEnv;
}

/** What a create decided, every value checked (`Gateway.placePlan`), before it is written (`applyPlace`). */
interface PlacePlan {
  ok: true;
  agent: AgentConfig;
  place: PlaceRecord;
  /** This machine's directory, by realpath (the session's launch). */
  localCwd?: string;
  /** The directory as shown (home shortened). */
  cwdShown?: string;
  run: RunOverride;
  /** False: the machine's executor is too old to check the directory first. */
  checked: boolean;
  /**
   * Feature `session.pane`, when the create said `pane` or took its machine's `pane.default`
   * (`defaulted`): `pane` it runs in a new herdr tab; `skipped` it runs headless, and why.
   */
  hosting?: ({ pane: true } | { pane: false; skipped?: { reason: string; message: string } }) & { defaulted?: true };
}

/**
 * A place whose harness runs in this daemon's process: `local` on one of its own instances. A
 * session created on `local` in a herdr tab runs on the local executor child's pane-only instance
 * (`@local/<target>`, feature `session.pane`), as on any other machine.
 */
const inProcess = (p: PlaceRecord): boolean => p.machine === LOCAL_MACHINE && parsePlacedInstance(p.instance) === undefined;

/** The instance (or another machine's target) an `instance:` name chose (`RunOverride.named`). */
/** A create's refusals that may pass later (the machine away or late, the executors module down, herdr not running there): not kept against its `opId` (PL-5). */
const CREATE_UNDECIDED: ReadonlySet<string> = new Set(['machine_away', 'timeout', 'aborted', 'unavailable', 'place_check_failed', 'herdr_unavailable']);

/** How long a pane-hosted create waits for its start (the machine's start timeout, 30 s by default, plus the tab and the shell). */
const PANE_CREATE_WAIT_MS = 60_000;

/** How many events `sessionHolder` reads back at a time looking at a session's turns. */
const HOLDER_SCAN = 256;

const namedInstance = (o: RunOverride): string | undefined => (o.named?.source === 'instance' ? o.named.name.replace(/^instance:/, '') : undefined);

/**
 * A session's run override as placement says it (feature `session.placement`): the model chosen
 * (`id`: a model id as given; `preset`: a preset's name, also its `profile`), effort and mode. A
 * preset no longer given (`stalePreset`: the agent's own model runs) is not said.
 */
function runPlacement(o: RunOverride, presetGiven: boolean, presetProfile?: string): { modelName?: string; modelSource?: string; profile?: string; effort?: string; mode?: string } {
  const preset = presetGiven ? o.preset : undefined;
  // The name as chosen (`named`, feature `session.create.place`), unless it is a preset no longer given.
  const named = o.named && !(o.named.source === 'preset' && preset === undefined) ? o.named : undefined;
  return {
    ...(named ? { modelName: named.name, modelSource: named.source } : o.model !== undefined ? { modelName: o.model, modelSource: 'id' } : preset !== undefined ? { modelName: preset, modelSource: 'preset' } : {}),
    ...(named?.settingsName !== undefined ? { profile: named.settingsName } : preset !== undefined ? { profile: presetProfile ?? preset } : {}),
    ...(o.effort !== undefined ? { effort: o.effort } : {}),
    ...(o.mode !== undefined ? { mode: o.mode } : {}),
  };
}

/** What is set for a session after a change (`KernelRunOverrides`: a value sets, `null` clears, absent stays); the chosen name goes with what it chose. */
function mergeRunOverride(cur: RunOverride, o: KernelRunOverrides): RunOverride {
  const next = { ...cur };
  // A preset or model set without a name clears the name.
  if (o.named !== undefined) o.named === null ? delete next.named : (next.named = o.named);
  else if (o.preset !== undefined || o.model !== undefined) delete next.named;
  if (o.preset !== undefined) o.preset === null ? delete next.preset : (next.preset = o.preset);
  if (o.model !== undefined) o.model === null ? delete next.model : (next.model = o.model);
  if (o.effort !== undefined) o.effort === null ? delete next.effort : (next.effort = o.effort);
  if (o.mode !== undefined) next.mode = o.mode;
  if (o.profile !== undefined) o.profile === null ? delete next.profile : (next.profile = o.profile);
  return next;
}

/** The same overrides (every key, the chosen name too): a change that changes nothing. */
function sameOverride(a: RunOverride, b: RunOverride): boolean {
  const canon = (o: RunOverride): string => JSON.stringify(Object.keys(o).sort().map((k) => [k, (o as Record<string, unknown>)[k]]));
  return canon(a) === canon(b);
}

interface RunningChannel {
  adapter: ChannelAdapter;
  account: string;
  tier?: Tier;
  ac: AbortController;
  running: Promise<void>;
  close?: () => Promise<void>;
  state: 'running' | 'stopped' | 'failed';
  error?: string;
  /** The config entry it was built from (configured channels only). */
  source?: ResolvedChannel;
  /** `start` returned or rejected: the channel no longer runs and is not retried. */
  ended?: boolean;
  /** It reported its connection state (`ChannelInit.onState`: a bridge has connected or failed a first connect). */
  reported?: boolean;
  /** The channel module wired `ChannelInit.onState` during `create()`, so it stays disconnected until `onState({ connected: true })` fires. */
  reportsState?: boolean;
  /** Wall-clock timestamp when this channel entry started (initial `disconnectedSince` before first connect). */
  startedAt: number;
  /** Latest connection state reported via `onState` (initialized false until `onState({ connected: true })`). */
  connected: boolean;
  /** Wall-clock timestamp since this channel has been disconnected (undefined while connected). */
  disconnectedSince?: number;
  /** Which adapter its channel id belongs to (channel-stamping F4, {@link ChannelOwner}). */
  owner: ChannelOwner;
  /** What it gives without an `evidence` grant on its entry (E3): its type's registration, `caps` for an embedder's adapter. */
  defaultEvidence: DefaultEvidence;
  /** Envelopes refused for claiming another (channel, account) or reply route. */
  rejected: number;
  /** Envelopes whose evidence was capped to `none`. */
  evidenceCapped: number;
  /** Last warn per reason (rate limit: one a minute). */
  warnedAt?: Map<string, number>;
}

/**
 * Who a channel id belongs to: for a configured channel, its type's say
 * (`ChannelRegistry.owner`: the type, e.g. `lark-bot`; one bridge program, `bridge:` command
 * and args; one module, `module:` file and export), or, for an adapter the embedder passes
 * (`GatewayOptions.channels`), its class (several bots of one adapter class are several
 * objects). Channels sharing an id must share an owner; only their accounts differ.
 */
type ChannelOwner = string | Function;

const ownerName = (o: ChannelOwner) => (typeof o === 'string' ? o : `embedded adapter ${o.name || '(anonymous class)'}`);

/** A connection state a channel reports (`ChannelInit.onState`). */
type ChannelState = { connected: boolean; error?: string };

const DAEMON_VERSION: string = (() => {
  try {
    return (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }).version;
  } catch {
    return '0.0.0';
  }
})();

/** Local ends post to this route; no adapter renders it, they read the stream instead. */
/** `Gateway.accept`'s refusal while starting or stopping: "not now", never `permanent` (IN-7). */
const GATEWAY_STARTING = 'gateway starting';
const GATEWAY_STOPPING = 'gateway stopping';

/**
 * PB-8: `GatewayOptions.backendEchoWaitMs` when not given. A send is usually one platform request, well
 * under this; and it is under the time a channel adapter can keep a message before it has to confirm
 * it to its platform (seconds), so a waiting inbound is still unconfirmed if the daemon stops (IN-7).
 */
const BACKEND_ECHO_WAIT_MS = 2000;

/** PB-8: one backend deliver handed to the outbox and not settled yet. */
interface BackendSend {
  backend: string;
  channel: string;
  conversationId: string;
  /** Resolves once it has settled: its message id, if it got one, is then on record. */
  settled: Promise<void>;
  /** What inbound messages of its conversation wait on (`Gateway.holdOf`), once one does. */
  hold?: Promise<void>;
  /** Ends `hold` now (settled, window run out, stopping). */
  release?: () => void;
  /** No inbound waits for it (any more): its window ran out, or it has settled. */
  expired: boolean;
}
/** U20: why a scoped send was held when the host could not answer. */
const HOST_UNAVAILABLE = 'host_unavailable';
/** `Schedule.createdBy` of a schedule a session's agent set: `session:<key>` (`agentIdentity`). */
const AGENT_CREATOR = agentIdentity('');
/** U20: the largest text-like attachment whose text the exit check gets. */
const MAX_ATTACHMENT_TEXT = 64 * 1024;
/** U20: attachments whose text the exit check gets (`text/*`, JSON, Markdown, CSV). */
const isTextLike = (mime: string, name?: string) =>
  /^text\//i.test(mime) || /^application\/(json|[\w.+-]*\+json|x-ndjson|csv|markdown)\b/i.test(mime) || /\.(md|markdown|csv|json|txt)$/i.test(name ?? '');

/** U20: what the agent is told of a held send: `what` and why (the host away: a fixed line), never the content. */
export const heldText = (reason: string | undefined, what: string): string =>
  `${what}。${reason === HOST_UNAVAILABLE ? '宿主不在，没有发出。' : reason !== undefined ? `原因：${reason}` : ''}`;

export const localRoute = (sessionKey: string): ReplyRoute => ({ channel: 'local', account: 'local', conversationId: sessionKey });

/** A topic's conversation (`routeKey` of channel, account and conversation id) as a route. */
const conversationRoute = (conversation: string): ReplyRoute | undefined => {
  const [channel, account, ...id] = conversation.split(':');
  return channel && account && id.length ? { channel, account, conversationId: id.join(':') } : undefined;
};

/** Wait for `p`, at most `ms`; the timer holds the event loop and is cleared when `p` wins. */
async function within(p: Promise<unknown> | undefined, ms: number): Promise<void> {
  if (!p) return;
  let t: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([p, new Promise((r) => (t = setTimeout(r, ms)))]);
  clearTimeout(t);
}

/** Wait for `p`, at most `ms`; returns `true` when `p` settles before `ms`, `false` on timeout. */
async function withinTracked(p: Promise<unknown> | undefined, ms: number): Promise<boolean> {
  if (!p) return true;
  let t: ReturnType<typeof setTimeout> | undefined;
  let settled = false;
  const wrapped = p.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  await Promise.race([wrapped, new Promise<void>((r) => (t = setTimeout(r, ms)))]);
  clearTimeout(t);
  return settled;
}

/** A name `agents.provide` takes: as an agent name in the config. */
const INSTANCE_NAME_RE = /^[A-Za-z0-9._-]{1,64}$/;

/**
 * Everything in one process: channels → Ingress → one Lane per session (created on
 * demand, harness opened on the first turn) → Hub, and per (session, channel) a
 * Compositor + Outbox that render turns back to the route they came from. Local
 * clients reach the same lanes and hub through a Unix socket.
 */
export class Gateway {
  readonly hub: Hub;
  readonly policy: FullPolicy;
  /**
   * A `model` resolver's review: the connected host's `review` hook. Without one (or when it
   * fails, times out or answers something else) the lane escalates the request.
   */
  private readonly modelReviewer: ModelReviewer = async (a) => {
    if (!this.host.answers('review')) throw new Error('no host answers review');
    return this.host.reviewCallout(a);
  };
  /** The binding tables: the owners config as the default table, plus watches as runtime rules. */
  readonly router: Router;
  readonly ingress: Ingress;
  readonly outbox: Outbox;
  /** Watches: sessions subscribed to inputs not addressed to them. */
  readonly watches: WatchDispatcher;
  readonly schedules: ScheduleDispatcher;
  /** Inbound media (channels put, harnesses read). */
  readonly blobs: FsBlobStore;
  /** The blob store as harness adapters get it (`HarnessFactoryInit.blobs`, the built-in ones too): read-only, bound. */
  readonly harnessBlobs: BlobAccess;
  /** The session files root (`<dataDir>/session-files`, with a persistent log only) and this process's directory in it, which adapters get (`HarnessFactoryInit.sessionFiles`). */
  private readonly sessionFilesRoot: string | undefined;
  private readonly sessionFiles: string | undefined;
  /** The harness kinds (`GatewayOptions.harnessRegistry`): how instances are built, and what each kind declares. */
  readonly harnessRegistry: HarnessRegistry;
  /** The channel types (`GatewayOptions.channelRegistry`): how configured channels are built, who owns their ids, their default evidence. */
  readonly channelRegistry: ChannelRegistry;
  /** The feature modules (`GatewayOptions.moduleRegistry`). */
  readonly moduleRegistry: ModuleRegistry;
  /** The modules of this run: set up before the gateway is built, started after its channels and sockets, stopped first. */
  readonly modules: ModuleHost;
  /**
   * The presets: the named run defaults the module providing them gives (`ModuleManifest.runDefaults`,
   * `ModuleHost.runDefaults`; none without one that is on). A turn's plan, a task run's
   * `overrides.preset` and `KernelContext.runConfig` ask them.
   */
  readonly namedRuns: NamedRuns;
  /**
   * Feature `models` (docs/design/session-placement §2.3; INVARIANTS PL-2, PL-8): this machine's
   * model resolver (the config's `models` section; none: not configured), for the sessions this
   * daemon runs in its own process. The executor's implementation (`CommandModelSource`).
   */
  readonly modelSource: CommandModelSource;
  /**
   * Launch material (docs/design/launch-material, PL-12): the config's `launchMaterial` section, for
   * the Claude Code and Codex sessions this daemon runs in its own process; absent without it (their
   * opens as before, byte for byte).
   */
  private readonly launchMaterial: Omit<InProcessLaunch, 'support'> | undefined;
  /** Each other machine's last catalog answer (`models.list`), in memory only: an away machine's listing is that one, `stale`. */
  private readonly catalogSeen = new Map<string, Exclude<CatalogView, { state: 'too_old' }> & { at: number }>();
  /** Each other machine's last successful catalog answer (kept across transient failures for stale-while-revalidate context-window lookups). */
  private readonly remoteCatalogLastGood = new Map<string, { at: number; entries: CatalogEntry[] }>();
  /** Last best-effort catalog warm-up timestamp per machine (for `session.info` context limit resolution, avoiding repeated probes on failing/none resolvers). */
  private readonly catalogWarmAt = new Map<string, number>();
  /** In-flight catalog warm-up promises per machine so `session.info` can await an already-started startup/background warm-up without spawning a duplicate resolver process. */
  private readonly catalogWarmInFlight = new Map<string, Promise<void>>();
  /** Per session: the catalog name its turns run as the latest plan made it (a placed session's `namedModel`). */
  /** Per session: the catalog model name planned by the latest `withRunOverride().plan()` in this process (`undefined` when explicitly planned without one; absent before any plan runs, so `placedNamedOf` reads persisted session state). */
  private readonly plannedNamed = new Map<string, string | undefined>();
  /** Per session on this machine: its catalog name's resolution (SECRET settings: memory only, never logged, PL-2), re-run at a plan for another name and at a set. */
  private readonly localModels = new Map<string, ModelResolution>();
  /** Per placed session: the catalog name a set-time `place.check` said needs another harness process there: its next turn reopens (`resume`). */
  private readonly remoteReopen = new Map<string, string>();
  /** Single-flight deduplication for automatic `pane.default` placement on event-started sessions. */
  private readonly pendingAutoPlace = new Map<string, Promise<void>>();
  /** Start-time pane fallback reasons recorded per session when an optional pane failed to open and ran headless instead. */
  private readonly paneFallbackSkipped = new Map<string, { reason: string; message: string }>();
  /** The chat commands: the kernel's, then the active modules'. */
  private readonly commandTable: CommandTable;
  /** Extra identity map entries by who set them (each module's: the stranger approval's guests), merged into the router's. */
  private readonly extraIdentities = new Map<string, IdentityEntry[]>();
  /** Host output tools, when some agent has `tools` on; mounted over MCP into those agents' harness bindings only. */
  readonly tools: HostTools | undefined;
  private readonly mcp: HostMcpServer | undefined;
  /** The names of the tools the endpoint offers, in order (`agentTools` for `tools: true`), once asked. */
  private catalogNames: string[] | undefined;
  /** Observe-mode loop guard counters across all lanes of this gateway process. */
  private readonly loopGuardObserved = { total: 0, hops: 0, pair: 0 };
  /**
   * Sends for clients outside the daemon in flight (the external MCP module's, `KernelContext.send`
   * `external`): who, taken into the in-flight mark (`sendTime`) for the outbound record.
   */
  private readonly externalSends = new Map<string, ExternalSender>();
  /** Deliveries made with a backend's key while in flight (PB-2): which backend, taken into the in-flight mark like `externalSends`. */
  private readonly backendSends = new Map<string, string>();
  /**
   * PB-8: the backend delivers handed to the outbox and not settled yet (`BackendSend`). A channel may
   * hand the echo of such a message in before its send returns: `settling` makes that inbound wait a
   * bounded time, and `echoPending` keeps it from the sending backend until the delivery has settled.
   */
  private readonly delivering = new Set<BackendSend>();
  /**
   * PB-8: per `(channel, conversation id)` with an inbound waiting in `settling`, the promise the
   * next inbound of that conversation goes behind: arrival order is kept through the wait.
   */
  private readonly inboundTail = new Map<string, Promise<void>>();
  /**
   * An agent's scheduled messages while they are sent (`sendScheduled`): the firing as the turn they
   * come from, for the exit check only (`exitCheck`), as the agent's send_message's turn is for its.
   */
  private readonly firings = new Map<string, TurnContext>();
  /** The durable host inbound queue (`on: "host"` rules), in the log's database. */
  readonly hostQueue: HostQueue;
  /** Sessions a harness's own terminal UI holds (`HarnessAdapter.takeover`, decision 15): the instance it stands in for. */
  private readonly takeovers = new Map<string, { instance: string; takeover: HarnessTakeover }>();
  /** Who sent each channel message (`input.verify`), settled deliveries, session → agent, client op receipts. */
  readonly records: DaemonRecords;
  /** Client frames with an op id (feature `client.opId`, INVARIANTS PR-3): their receipts are in `records`. */
  private readonly clientOps: ClientOps;
  /** The host protocol on the local socket. */
  readonly host: HostService;
  /** Test hooks (`GatewayOptions.testHooks`), when on. */
  readonly testHooks: TestHooks | undefined;
  /** Task runs (`run.start`). */
  readonly runs: Runs;
  /** Waits (docs/design/waited-on): who is told how a session goes; a person's feed. */
  readonly waits: KernelWaits;
  /** Durable request waiting lifecycle state (`RQ-7`, feature `requests.waiting`). */
  readonly requestWait: RequestWaitStore;
  /** Unified IO rules store & runtime engine (feature `io.rules`). */
  readonly ioRules: IoRuleStore;
  readonly ioRuleEngine: IoRuleEngine;
  /** Unified IO item record (feature `io.items`). */
  readonly ioItems: IoItemStore;
  private readonly feedDeliverer: FeedDeliverer;
  private readonly pendingTurnNoticeDuration = new Map<string, number>();
  private readonly pendingNoticeUpstream = new Map<string, IoNoticeUpstream>();
  /** Original `request.opened` seq per `(sessionKey, turnId, requestId)` so wait-state update events preserve `seq`. */
  private readonly openRequestSeq = new Map<string, number>();
  /** Subscribers for `KernelContext.requests.onChange` receiving `{ type: 'opened', updated: true, ... }` updates. */
  private readonly requestUpdateSubs = new Set<{
    origin: Origin;
    full: boolean;
    principal: string | undefined;
    fn: (ev: RequestChangeEvent) => void;
  }>();
  /** Wake, listen, timers, tell/ask, and echo-proved pane consent (docs/design/agent-reach §13–§14). */
  readonly listen: KernelListen;
  /** Host-minted, machine-bound session bearer tokens (`HX-3`, `HX-12`). */
  readonly sessionTokens: SessionTokenStore;
  /** Topics of flat conversations (decision 6), in the log's database. */
  readonly topics: TopicRegistry;
  /** Secret a host presents in `host.hello` (written 0600 next to the socket). */
  readonly token: string;
  /** PB-3: the backends' keys (digests only), in the log's database. */
  readonly backends: BackendKeys;
  /** Blobs over the host protocol (`blob.*`): the shared store for the host token, a backend's own view for its key (PB-6). */
  readonly hostBlobs: HostBlobs;
  /** What of the shared blob store stays: a put-away session's media go, unused media age out (`blob-retention.ts`). */
  readonly blobRetention: BlobRetention;
  /** CK-1: scoped client keys (`aioc_<id>_<secret>`, digests only) in the log's database. */
  readonly clientKeys: ClientKeys;
  /** CK-4: per-key and total connection and frame-rate limits for scoped client keys. */
  readonly clientKeyLimiter: ClientKeyLimiter;
  /** CK-4: per-key and total bounded blob staging for scoped client keys. */
  readonly clientBlobs: ClientBlobs;
  /** Built instance adapters, by instance name (lazily, on first use). */
  private readonly instances = new Map<string, HarnessAdapter>();
  /** What the factories of `use: "module"` instances returned, by instance name (loaded at start). */
  private readonly moduleAdapters = new Map<string, HarnessAdapter>();
  /** What the embedder's `GatewayOptions.buildHarness` returned (`runDeclarations`). */
  private readonly embedderBuilt = new WeakSet<HarnessAdapter>();
  /** Adapters of configured agents (their cwd and instructions over the instance's). */
  private readonly agentAdapters = new Map<string, HarnessAdapter>();
  /** Agents modules provide (`agents.provide`), by name: not in the config, on the module's adapter. */
  private readonly moduleAgents = new Map<string, { agent: AgentConfig; adapter: HarnessAdapter }>();
  /** `lanes.open`'s `resume`, per session: the native session a lane's first open resumes when its log names none. */
  readonly moduleResume = new Map<string, string>();
  private readonly lanes = new Map<string, Lane>();
  /** The last turns' provenance of lanes closed recently (bounded): deliveries that start or settle after the close still index it. */
  private readonly closedProvenance = new Map<string, TurnProvenance>();
  /** Lanes being closed (parked topics idling out): a new lane for the key waits for the close (LN-2). */
  private readonly closingLanes = new Map<string, Promise<void>>();
  /** Running lives (decision 11), by session: the channel's media peer of each. */
  /** Sessions with a live_join still opening its endpoint (the claim that keeps it to one live). */
  private readonly joining = new Set<string>();
  /** `conversation.create` in flight or done, by channel, account and operationId (one conversation each). */
  private readonly creating = new Map<string, Promise<{ conversationId: string }>>();
  private readonly lives = new Map<string, { liveId: string; endpoint: LiveEndpoint; channel: RunningChannel }>();
  /** Agent and working directory of each live lane. */
  private readonly laneInfo = new Map<string, { agent: AgentConfig; cwd?: string }>();
  /** Per-session startup restore failures (cleared when a lane for that session opens cleanly). */
  private readonly restoreFailures = new Map<string, RestoreFailure>();
  /** Complete deduplicated list of all startup RS-10 restore failures (session and non-session). */
  private readonly allRestoreFailures: RestoreFailure[] = [];
  private readonly allRestoreFailureKeys = new Set<string>();
  /** Feature `session.placement`: one row per session, derived from its log and the tables (PL-6). */
  private readonly index: SessionIndex;
  /** Handles of reads of other sessions (docs/design/session-references §3.4, RF-9): one per reader and target, in the host's database. */
  private readonly refs: RefHandles;
  /** Feature `dispatches` (EX-9): durable dispatch records in the daemon's shared SQLite database. */
  readonly dispatches: DispatchStore;
  /** Lanes opened for a session not placed yet: `session.placed` is written once one records an event (PL-6). */
  private readonly unplaced = new Map<string, AgentConfig>();
  /** Feature `session.archive`: per session, the seq of the admitted input whose put-back `session.archived` is still to be written (`unarchivedByInput`). */
  private readonly unarchiveAfter = new Map<string, number>();
  /** U20 (SI-2): `(conversation\0title)` pairs allowed for an explicit rename title in a checked conversation (in-memory only; cleared on restart). */
  private readonly allowedRenameTitles = new Set<string>();
  /** U20 (SI-2): deduplicated per-process check promises per `(conversation\0title)` so the scoped host is asked once per title. */
  private readonly renameTitleChecks = new Map<string, Promise<boolean>>();
  /** Per-session adapters of launched sessions (decision 7), closed with their lane. */
  private readonly launched = new Map<string, LaunchAdapters>();
  private readonly compositors: Compositor[] = [];
  private readonly sessionCompositors = new Map<string, Compositor[]>();
  /** The channel adapter each compositor renders to (to stop them with a channel removed live). */
  private readonly compositorAdapter = new WeakMap<Compositor, ChannelAdapter>();
  /** Live channel applies run one at a time. */
  private applying: Promise<unknown> = Promise.resolve();
  private readonly channels: RunningChannel[] = [];
  /** Every (channel id, account) configured or injected and not removed from the config: stays when its instance failed or stopped. */
  private readonly configured = new Map<string, { id: string; account: string }>();
  /** TN-6: configured channels not started because another tenant holds their platform account, by `<type>\0<account>`: why. */
  private readonly accountRefused = new Map<string, string>();
  private server: LocalServer | undefined;
  private tokenFile: string | undefined;
  /** The console API server (`GatewayOptions.console`, made by `GatewayOptions.consoleFactory`). */
  console: ConsoleListener | undefined;
  private consoleFile: string | undefined;
  /** The config file as the console edits it (when the config came from a file and there is a `consoleFactory`). */
  readonly configStore: ConsoleConfigStore | undefined;
  /**
   * What the channel types' and harness kinds' admin contributions mounted with the console
   * (`ChannelModule.admin`, `HarnessModule.admin`), ended with it; `who` names the owner in the log.
   */
  private readonly adminMounts: { who: string; close?(): void }[] = [];
  readonly startedAt = Date.now();
  private readonly log: LogFn;
  private stopped = false;
  private storesClosed = false;
  private hostLock: HostLock | undefined;
  private latestSlotsStatus: HostSlotsStatus | undefined;
  private configFollow: ConfigFollowStatus | undefined;
  private configWatcher: ConfigFileWatcher | undefined;
  private readonly timerChangeSubs = new Set<(ev: TimerChangeEvent) => void>();
  private readonly slotChangeSubs = new Set<(status: HostSlotsStatus) => void>();
  private readonly configFollowSubs = new Set<(status: ConfigFollowStatus) => void>();
  /** Feature `feed.turns`: start timestamp (ms) of live turns seen since daemon startup (`sessionKey\0turnId -> ts`). */
  /** Live active turns observed in this daemon process (`sessionKey` -> turn tracking for feature `feed.turns`). */
  private readonly liveTurns = new Map<
    string,
    { turnId: string; startedAt: number; wallAt: number; inputIds: string[]; consumedInputIds: Set<string>; lastAnswer?: string }
  >();
  /** Recent turn start failure error per `(sessionKey, inputId)` to enrich the immediately following `input.rejected`. */
  private readonly recentWakeTurnFailures = new Map<string, { code?: string; message?: string; at: number }>();
  /** Latest failed/ambiguous turn error per session (fallback when `turn.started` predated this daemon process). */
  private readonly recentSessionTurnErrors = new Map<string, { code?: string; message?: string; at: number }>();
  /** Parked topic sessions whose lane closes when this fires (`topics.parkedIdleMs`). */
  private readonly parkedTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /** Event-loop delay histogram sampled across health probes (TS-6). */
  private readonly eld: ReturnType<typeof monitorEventLoopDelay> = monitorEventLoopDelay({ resolution: 10 });

  protected constructor(
    private readonly o: GatewayOptions,
    modules: ModuleHost,
    hostLock?: HostLock,
  ) {
    this.eld.enable();
    this.hostLock = hostLock;
    const c = o.config;
    // Launch material (PL-12): before any instance is built (each takes it at its build).
    const lm = c.launchMaterial;
    this.launchMaterial = lm ? { source: new LaunchMaterialSource(() => lm), noticed: new Map(), log: (level, msg) => this.log(level, msg) } : undefined;
    // The default harness is built below and captures its media resolvers now.
    this.blobs = new FsBlobStore(c.blobs);
    this.harnessBlobs = readOnlyBlobs(this.blobs);
    this.harnessRegistry = o.harnessRegistry ?? NO_REGISTRIES.harnessRegistry;
    this.channelRegistry = o.channelRegistry ?? NO_REGISTRIES.channelRegistry;
    this.moduleRegistry = o.moduleRegistry ?? NO_REGISTRIES.moduleRegistry;
    this.modules = modules;
    this.commandTable = modules.commandTable();
    // What each preset gives names a configured instance (the config checked it; a value written since, or a config built by hand, is checked here).
    this.namedRuns = new NamedRuns(modules.runDefaults(), (n) => Object.hasOwn(c.harnesses, n));
    this.namedRuns.check();
    this.modelSource = new CommandModelSource(() => c.models, (level, msg) => this.log(level, msg), process.env, { configure: 'the models section of the config' });
    // Session files (a resolved model's settings overlays, PL-2) only where this daemon owns its data directory (a persistent log): emptied below.
    // Under this process's pid: a daemon has no lock of its data directory, so it never sweeps a live one's (`sweepSessionFiles`).
    this.sessionFilesRoot = !o.log && c.logPath !== ':memory:' ? sessionFilesDir(c.dataDir) : undefined;
    this.sessionFiles = this.sessionFilesRoot !== undefined ? processSessionFilesDir(this.sessionFilesRoot) : undefined;
    // The default instance must be usable (e.g. its env refs set); others fail when a turn names them.
    // A module default is checked in `start`, once its module is loaded.
    if (o.harness || o.buildHarness || c.harnesses[c.defaultHarness]?.kind !== 'module') this.harness();
    this.log = o.logger ?? defaultLog;
    for (const w of c.warnings ?? []) this.log('warn', `config: ${w}`);
    // Before anything opens: a bad token file fails the start without leaving handles behind.
    this.token = o.token ?? (o.restoreOnly ? randomBytes(24).toString('hex') : this.hostToken(o.tokenFile ?? c.host?.tokenFile));
    if (!o.log && c.logPath !== ':memory:') {
      // Transcripts and tool output: 0600 before SQLite opens it (its -wal/-shm files take the database's mode).
      const warn = (msg: string) => this.log('warn', msg);
      privateDir(dirname(c.logPath), warn);
      privateDb(c.logPath, warn);
    }

    const log =
      o.log ??
      new SqliteSessionLog({
        path: c.logPath,
        log: (level, msg) => this.log(level, msg),
        onRestoreFailure: (f) => this.recordRestoreFailure(f),
        ...(o.schemaVersion !== undefined ? { schemaVersion: o.schemaVersion } : {}),
        ...(o.minReaderVersion !== undefined ? { minReaderVersion: o.minReaderVersion } : {}),
      });
    const db = log instanceof SqliteSessionLog ? { db: log.db } : {};
    // RS-9: the host queue, outbox, launch records and host table share the log's database.
    if (!(log instanceof SqliteSessionLog) || (!o.log && c.logPath === ':memory:')) {
      this.log('warn', 'session log is not persistent (not a SQLite file): the session log, host inbound queue, outbox, launch records and host binding table are kept in memory and lost at stop; a restart may resend or lose deliveries');
    }
    this.hub = new Hub(log);
    this.records = new DaemonRecords({ ...db, log: (level, msg) => this.log(level, msg) });
    // PR-3: a receipt commits with the event that decided it (records share the log's connection).
    this.clientOps = new ClientOps({ store: this.records, hub: this.hub, log: (msg) => this.log('warn', msg) });
    this.hostQueue = new HostQueue({ ...db, log: (level, msg) => this.log(level, msg) });
    // PB-1: each configured backend walks its own items as `backend:<id>`, known from the start so
    // its items are kept for it. Without `backends` no consumer has a target.
    const backends = Object.keys(c.backends ?? {});
    for (const id of backends) this.hostQueue.register(`backend:${id}`, id);
    // PB-3: only configured backends have keys. One removed from the config loses its key here; its
    // items, cursor and grants stay under the id (PB-2) until `backends.forget`.
    this.backends = new BackendKeys(this.records, () => Object.keys(this.o.config.backends ?? {}));
    this.hostBlobs = new HostBlobs({
      store: this.blobs,
      uploadsDir: join(c.blobs.dir, 'uploads'),
      granted: (backend, ref) => this.hostQueue.grantedBlob(backend, ref),
      log: (level, msg, data) => this.log(level, msg, data),
      ...o.hostBlobs,
    });
    this.clientKeys = new ClientKeys(this.records, o.clientKeys?.now);
    this.clientKeyLimiter = new ClientKeyLimiter(o.clientKeys);
    this.clientBlobs = new ClientBlobs({
      store: this.blobs,
      uploadsDir: join(c.blobs.dir, 'client-uploads'),
      limits: this.clientKeyLimiter.limits,
      log: (level, msg, data) => this.log(level, msg, data),
      ...(o.clientKeys?.now ? { now: o.clientKeys.now } : {}),
    });
    // Uploads that expired while the daemon was down go now; the rest on the hourly sweep.
    if (!o.restoreOnly) {
      void this.hostBlobs.sweep();
      void this.clientBlobs.sweep();
    }
    for (const id of this.backends.pruneUnconfigured()) this.log('warn', `backend ${id} is no longer in the config: its keys are revoked (its queue items, cursor and send grants are kept; aio backend forget ${id} removes them)`);
    // Every topic change is recorded (topic.changed) in the session left and the one now current.
    this.topics = new TopicRegistry({ ...db, hub: this.hub, titleOf: (key) => this.topicEventTitleOf(key), onChange: (ch) => this.topicChanged(ch), log: (level, msg) => this.log(level, msg), onRestoreFailure: (f) => this.recordRestoreFailure(f) });
    // Feature `session.placement` (PL-6): the session index, from the logs and the pin, launch and run tables, then each append.
    this.index = new SessionIndex(this.records.db, {
      heads: () => (log instanceof SqliteSessionLog && log.db === this.records.db ? log.heads() : new Map(log.sessions().map((k) => [k, log.head(k)]))),
      read: (key, fromSeq) => log.read(key, fromSeq),
      tableSessions: () => this.records.launchedSessions(),
      tables: (key) => this.indexTables(key),
      warn: (key, message) => this.log('warn', `session index: ${key}: ${message} (built again at the next start)`),
      onRestoreFailure: (f) => this.recordRestoreFailure(f),
    });
    this.refs = new RefHandles(this.records.db);
    this.blobRetention = new BlobRetention({
      store: this.blobs,
      liveRefs: () => this.blobRefsHeld(),
      inputRefs: async (key) => blobRefsOfInputs(this.hub.log.read(key, 0)),
      log: (level, msg, data) => this.log(level, msg, data),
      ...(c.blobs.keepDays !== undefined ? { keepDays: c.blobs.keepDays } : {}),
      ...(c.blobs.keepBytes !== undefined ? { keepBytes: c.blobs.keepBytes } : {}),
      ...(o.restoreOnly ? { sweepEveryMs: 0 } : {}),
      ...o.blobRetention,
    });
    this.dispatches = new DispatchStore(this.records.db);
    this.requestWait = new RequestWaitStore({ db: this.records.db });
    this.requestWait.prune(Date.now() - 30 * 86_400_000);
    this.hub.onAppend((e) => {
      // Feature `session.archive`: an input it admitted puts an archived session back (the fold below does, by the same rule); its `session.archived` follows this append.
      const b = e.body;
      const back = archiveChange(e) === false && b.t === 'input.admitted' && this.index.archivedAt(e.sessionKey) !== undefined;
      try {
        this.index.fold(e);
        this.recordLearnedFromUsage(e);
      } catch (err) {
        this.log('warn', `session index: ${e.sessionKey}: ${(err as Error).message} (the row is built again from its log at the next start)`);
      }
      // A lane's first recorded event places its session (after this append, never inside it); topic bookkeeping and session metadata do not.
      const agent = e.body.t !== 'session.placed' && e.body.t !== 'topic.changed' && e.body.t !== 'config.changed' && e.body.t !== 'session.archived' && e.body.t !== 'session.titled' && e.body.t !== 'session.started' ? this.unplaced.get(e.sessionKey) : undefined;
      if (agent) {
        this.unplaced.delete(e.sessionKey);
        queueMicrotask(() => this.placeOnFirstOpen(e.sessionKey, agent));
      }
      if (back && b.t === 'input.admitted') {
        this.unarchiveAfter.set(e.sessionKey, e.seq);
        const by = b.principalId ?? b.input?.origin?.principal?.id ?? 'input';
        // A microtask, not `hub.afterCommit`: outside a batch that runs at once, inside this append. `Hub.batch` is
        // synchronous, so by the microtask any batch has ended; one that rolled back left the row archived, which
        // `unarchivedByInput` reads again before it writes.
        queueMicrotask(() => this.unarchivedByInput(e.sessionKey, e.seq, b.inputId, by));
      }
    });
    // Agents: the configured ones, or `default` on the default instance with sessions keyed by bare route keys as before.
    const legacyAdmit = o.policy?.admit;
    const table = configTable(c);
    this.router = new Router({
      agents: Object.values(c.agents).map((a) => agentSpec(a, c)),
      ...(c.defaultAgent !== undefined ? { defaultAgent: c.defaultAgent } : {}),
      ...(c.policy.defaultReply !== undefined ? { defaultReply: c.policy.defaultReply } : {}),
      ...(legacyAdmit ? { legacyAdmit: legacyAdmit.bind(o.policy) } : table ? { config: table } : {}),
      backends,
      watches: { list: () => this.watches.list() },
      selfAccounts: c.policy.selfAccounts,
      agentAccounts: c.policy.agentAccounts,
      // An agent account's message declaring one of our sessions (SendOp.as) is our own echo.
      isSelfDeclared: (declared) => declared.startsWith('session:') && this.isOurSession(declared.slice('session:'.length)),
      routeCallout: (bindingId, input, envelope) => this.host.routeCallout(bindingId, input, envelope),
      resolveFront: (req) => this.host.frontCallout(req),
      frontAvailable: () => this.host.answers('front'),
      frontTimeoutMs: c.hostCallouts.frontTimeoutMs,
      ...(c.policy.defaultFrontSession !== undefined ? { defaultFrontSession: c.policy.defaultFrontSession } : {}),
      topics: this.topics,
      // Decision 7: callout answers may launch the session they land in; pinned sessions may skip the callout.
      launches: {
        check: (a) => this.launchCheck(a.sessionKey, a.agent, a.launch),
        pinned: (key) => this.records.launchOf(key) !== undefined,
      },
      ...db,
      onRecord: (e) => this.ioItems?.emitFromExplanation(e),
      log: (level, msg) => this.log(level, `router: ${msg}`),
    });
    const router = this.router;
    const base = defaultPolicy({
      owners: c.policy.owners,
      selfAccounts: c.policy.selfAccounts,
      agentAccounts: c.policy.agentAccounts,
      routes: c.policy.routes,
      watchAllowlist: c.policy.watchAllowlist,
      watchLimit: c.policy.watchLimit,
      agentContacts: c.policy.agentContacts,
      agentOwner: c.policy.agentOwner,
      ownerPrincipals: () => this.ownerPrincipals(),
      hasOwnerReach: (req, ctx) => this.ioRuleEngine.allowsHeadlessUpgrade(req, ctx),
      run: c.harnesses[c.defaultHarness]!.run,
    });
    const local = {
      ...base,
      // The router's identity maps (the owners config; a host's map once one is pushed).
      identify: async (a) => router.identify(a),
      // The modules' resolvers first (the stranger approval: a guest's turn asks the owner, in their chat, decision 15).
      resolve: async (req, ctx, extra) => {
        const modRes = modules.resolver(ctx, req, extra?.native);
        if (modRes !== undefined) {
          if (req.requireHuman === true) {
            const ownerIds = new Set(this.ownerPrincipals());
            for (const i of ctx.inputs) {
              if (i.origin.kind === 'human' && (i.origin.principal?.labels ?? []).includes(OWNER_LABEL) && i.origin.principal?.id) {
                ownerIds.add(i.origin.principal.id);
              }
            }
            const allowedHuman = modRes.kind === 'human' && modRes.principals.every((p) => ownerIds.has(p));
            const allowedDeny = modRes.kind === 'auto' && modRes.decision.kind === 'deny';
            if (allowedHuman || allowedDeny) return modRes;
          } else {
            return modRes;
          }
        }
        return base.resolve(req, ctx, extra);
      },
      // The host (authenticated with the token) may interrupt and cancel what it started and manage watches.
      // Scoped client keys (CK-3) may only control sessions they created, and never manage watches.
      control: async (a) => {
        if (isHostOrigin(a.origin)) return 'allow';
        const cid = clientKeyIdOfOrigin(a.origin);
        if (cid !== undefined) return this.ownsClientSession(cid, a.sessionKey) ? 'allow' : 'deny';
        return base.control(a);
      },
      watch: async (a) => {
        if (isHostOrigin(a.by)) return 'allow';
        if (clientKeyIdOfOrigin(a.by) !== undefined) return 'deny';
        return base.watch(a);
      },
      ...o.policy,
    } as FullPolicy;
    this.policy = {
      ...local,
      // A connected host whose hello lists `resolve` decides who answers a request; when it
      // cannot (timeout, error, bad answer) the local policy does. This falls back (fails open to
      // the built-in resolvers), it does not deny: a host restricting who may answer is not
      // enforced while it is slow or down. (outbound below denies instead.)
      // Then the waits step (docs/design/waited-on §8.1, WN-6): a waited child's question nobody
      // was found for is asked of its person waiters; nothing else the chain answered changes.
      resolve: async (req, ctx, extra) => {
        let hostDenied = false;
        let hostForcedHuman = false;
        const chain = async (): Promise<Resolver> => {
          if (!this.host.answers('resolve')) return local.resolve(req, ctx, extra);
          try {
            const r = await this.host.resolveCallout(req, ctx, extra?.native);
            if (r.kind === 'auto' && r.decision.kind === 'deny') hostDenied = true;
            if (r.kind === 'human') hostForcedHuman = true;
            if (r.kind === 'agent') {
              const checked = compatValidateHostAgentResolver(
                this.ioRules,
                {
                  isObservedSession: (key) => this.hasObservedTerminal(key),
                  agentOfSession: (key) => this.agentOfSession(key),
                  bindingOfSession: (key, c) => this.bindingOfSessionForRules(key, c),
                  hasPendingAgentPath: (delegateKey, askingKey) =>
                    this.requestWait.hasPendingAgentPath(delegateKey, askingKey),
                  maxDelegationDepth: () => this.o.config.policy.maxDelegationDepth ?? DEFAULT_MAX_DELEGATION_DEPTH,
                },
                r,
                req,
                ctx,
              );
              if (checked.ok) {
                if (checked.resolver.escalate) {
                  return this.feedDeliverer.expandOwnerResolver(checked.resolver);
                }
                const fallback = this.feedDeliverer.expandOwnerResolver(await local.escalate(req, ctx));
                return fallback.kind === 'human' ? { ...checked.resolver, escalate: fallback } : checked.resolver;
              }
              hostForcedHuman = true;
              this.log('warn', `${ctx.sessionKey}: host resolve callout returned invalid agent resolver (${checked.reason}); falling back to human`);
              return this.feedDeliverer.expandOwnerResolver(await local.escalate(req, ctx));
            }
            return r;
          } catch (e) {
            this.log('warn', `${ctx.sessionKey}: host resolve callout for ${req.requestId} failed (${(e as Error).message}); the local policy decides`);
            return local.resolve(req, ctx, extra);
          }
        };
        const waited = this.waits.resolveStep(req, ctx, await chain());
        let fed = this.feedDeliverer.resolveStep(req, ctx, waited, { hostDenied });
        if (req.requireHuman === true && fed.kind === 'human' && fed.principals.length === 0 && !hostDenied) {
          const owners = this.ownerPrincipals();
          if (owners.length > 0) {
            fed = { ...fed, principals: owners };
          } else {
            return {
              kind: 'auto',
              decision: { kind: 'deny', message: 'Explicit owner approval required, but no owner principal is configured.' },
            };
          }
        }
        if (!hostDenied && !hostForcedHuman && req.requireHuman !== true) {
          const owners = this.ownerPrincipals();
          const ownersSet = new Set(owners);
          const isOwnerInput = (origin: Origin | undefined): boolean => {
            if (!origin || origin.kind === 'peer') return false;
            const id = origin.principal?.id;
            if ((origin.principal?.labels ?? []).includes(OWNER_LABEL)) return origin.kind === 'human';
            return origin.kind === 'human' && id !== undefined && ownersSet.has(id);
          };
          const isRuleReviewTurn =
            ctx.inputs.length > 0 &&
            ctx.inputs.every(
              (i) =>
                i.origin.kind === 'system' &&
                ((i.origin.adapter === 'rule' && i.origin.principal?.id === 'system:rule') ||
                  (i.origin.adapter === 'appointed' && i.origin.principal?.id === 'system:appointed')),
            );
          if (fed.kind === 'human') {
            const targetsOwner = fed.principals.some((p) => ownersSet.has(p));
            const ruleTargetsOwner =
              isRuleReviewTurn &&
              fed.principals.length > 0 &&
              fed.principals.every((p) => p === 'system:rule' || p === 'system:appointed' || ownersSet.has(p));
            if (targetsOwner || ruleTargetsOwner) {
              const fallback =
                targetsOwner || owners.length === 0
                  ? fed
                  : this.feedDeliverer.expandOwnerResolver({ ...fed, principals: owners });
              const matched = this.ioRuleEngine.matchAgentAnswer(
                req,
                ctx,
                fallback.kind === 'human' ? fallback : fed,
              );
              if (matched) return matched;
              if (ruleTargetsOwner && !targetsOwner && owners.length > 0) {
                return fallback;
              }
            }
          } else if (
            fed.kind === 'auto' &&
            fed.decision.kind === 'deny' &&
            !o.policy?.resolve
          ) {
            const ownerTurn =
              isRuleReviewTurn ||
              (ctx.inputs.length > 0
                ? ctx.inputs.every((i) => isOwnerInput(i.origin))
                : ctx.owner !== undefined && ownersSet.has(ctx.owner));
            if (ownerTurn) {
              const safeReplyRoute =
                ctx.replyRoute && !this.isSharedListenSession(ctx.sessionKey) ? ctx.replyRoute : null;
              const fallbackHuman: Resolver = this.feedDeliverer.expandOwnerResolver({
                kind: 'human',
                principals: owners.length > 0 ? owners : ctx.owner ? [ctx.owner] : [],
                routes: safeReplyRoute ? [routeKey(safeReplyRoute)] : [],
              });
              const matched = this.ioRuleEngine.matchAgentAnswer(
                req,
                ctx,
                fallbackHuman.kind === 'human' ? fallbackHuman : undefined,
              );
              if (matched) return matched;
              if (isRuleReviewTurn && owners.length > 0) {
                return fallbackHuman;
              }
            }
          }
        }
        return fed;
      },
      escalate: async (req, ctx) => this.feedDeliverer.expandOwnerResolver(await local.escalate(req, ctx)),
      // A connected host whose hello lists `contact` decides which agent may contact which; when it
      // cannot answer, the local policy does (`policy.agentContacts`, default deny), as for resolve.
      contact: async (a: ContactArgs) => {
        if (!this.host.answers('contact')) return local.contact(a);
        try {
          return await this.host.contactCallout(a);
        } catch (e) {
          this.log('warn', `host contact callout ${formatAddress(a.from)} → ${a.to.agent} (${a.op}) failed (${(e as Error).message}); the local policy decides`);
          return local.contact(a);
        }
      },
      // A connected host whose hello lists `outbound` decides where agents may send; no answer denies.
      // While that host is away (also after a restart, until it or a host without the hook
      // connects) only the turn's own routes stay open: the local policy's wider allowances
      // (preregistered routes) are what the host may have tightened, so they fail closed.
      outbound: async (a) => {
        // U20: with an `outbound.scoped` host's scope declared, this check is the local policy only; what the
        // host decides for its routes is asked with the content, as the send goes out (`exitCheck`).
        if (this.host.outboundScope() !== undefined) return local.outbound(a);
        const held = this.host.outboundHeldBy();
        if (held !== undefined) {
          const k = routeKey(a.to);
          const own = a.from ? [a.from.replyRoute, ...a.from.inputs.map((i) => i.replyRoute)] : [];
          if (own.some((r) => r && routeKey(r) === k)) return 'allow';
          this.log('warn', `host ${held} decides outbound and is not connected: ${k} denied`);
          return 'deny';
        }
        if (!this.host.answers('outbound')) return local.outbound(a);
        try {
          return await this.host.outboundCallout(a.from, a.to);
        } catch (e) {
          this.log('warn', `host outbound callout to ${routeKey(a.to)} failed (${(e as Error).message}); denied`);
          return 'deny';
        }
      },
    };
    this.outbox = new Outbox({
      hub: this.hub,
      policy: this.policy,
      store: this.records,
      // DL-1: the outcome, the outbound index and delivery.settled commit together (records share the log's connection).
      atomic: log instanceof SqliteSessionLog && this.records.db === log.db,
      // Which turn sent which platform message (the outbound index), and explain of a side effect by operationId.
      atSend: (d) => this.sendTime(d),
      onSettled: (d, rec, atSend) => {
        // The index first: part of the settlement's transaction (DL-1), its error fails the settlement before anything else changed.
        this.indexOutbound(d, rec, atSend as SendTime | undefined);
        // U20: taken by the exit check, held or denied (never sent): the same for the agent.
        const taken = rec.status === 'held' || rec.denied === true;
        // U20: a held answer is told to the agent before its next turn.
        if (taken && d.kind === 'reply') this.heldNotice(d.sessionKey, rec.operationId, rec.reason);
        // U20: a held card settles its request as cancelled: the turn does not wait for an answer nobody can give.
        if (taken && (d.kind === 'question' || d.kind === 'request') && d.requestId !== undefined) {
          this.lanes.get(d.sessionKey)?.cancelRequest(d.requestId, heldText(rec.reason, '宿主拿走了这张卡，没有发出'));
        }
      },
      // Agent-authored sends carry their hop out-of-band where the channel can (mail X-Agents-IO-Hop).
      causeOf: (d) => this.sendCause(d.sessionKey, d.turnId),
      ...(o.outboxAttemptTimeoutMs !== undefined ? { attemptTimeoutMs: o.outboxAttemptTimeoutMs } : {}),
      // U20: what an `outbound.scoped` host checks, and settlements that say what they were.
      exit: (d) => this.exitCheck(d),
      detailed: () => this.settlementsDetailed(),
    });
    this.testHooks = o.testHooks ? new TestHooks({ log: (level, msg) => this.log(level, msg) }) : undefined;
    if (this.testHooks) this.log('warn', `test hooks are on (${TEST_HOOKS_ENV}=1): test.replay and test.fault answer the host token; never in production`);
    this.runs = new Runs({
      hub: this.hub,
      agents: () => c.agents,
      onRestoreFailure: (f) => this.recordRestoreFailure(f),
      agentCwd: (a) => a.cwd ?? c.harnesses[a.harness]?.cwd ?? c.cwd,
      runSpec: (a, o) => this.runSpec(a, o),
      openRunLane: (r) => this.openRunLane(r),
      explained: (id) => this.router.explain(id),
      recordRunInput: (r) => this.recordRunInput(r),
      hostPeer: () => this.host.hostPeer(),
      onRunEnded: (frame, info) => this.onRunEnded(frame, info),
      // WN-1: run.start.upstream becomes the run's wait before its lane opens.
      registerWait: (o) => this.waits.registerRun(o),
      waitOf: (runId) => this.waits.waitOf(runId),
      dropWait: (id) => this.waits.drop(id),
      recordDispatch: (d) => this.recordRunDispatch(d),
      settleDispatch: (frame) => this.settleRunDispatch(frame),
      log: (level, msg, data) => this.log(level, msg, data),
    });
    this.host = new HostService({
      token: this.token,
      router,
      onHostTableChanged: () => {
        const folded = this.waits.foldOwners();
        if (folded.folded > 0 || folded.rehomed > 0) {
          this.log('info', `folded owner notices after host bindings update: ${folded.folded} duplicate row(s) removed, ${folded.rehomed} row(s) rehomed`);
        }
      },
      queue: this.hostQueue,
      records: this.records,
      runs: this.runs,
      deliver: (name, f, backend) => this.deliver(name, f, backend),
      deliverUpdate: (name, f, backend) => this.deliverUpdate(name, f, backend),
      ackMessage: (f, backend) => this.ackMessage(f, backend),
      schedule: (name, f) => this.hostSchedule(name, f),
      timers: {
        list: (f) => ({
          ok: true,
          value: this.listAllTimersAndSchedules({
            ...(f.sessionKey !== undefined ? { sessionKey: f.sessionKey } : {}),
            ...(f.includeEnded !== undefined ? { includeEnded: f.includeEnded } : {}),
          }),
        }),
        pauseTimer: (hostName, f) => this.hostTimerOp(hostName, 'pause', f.timerId),
        resumeTimer: (hostName, f) => this.hostTimerOp(hostName, 'resume', f.timerId),
        cancelTimer: (hostName, f) => this.hostTimerOp(hostName, 'cancel', f.timerId),
        pauseSchedule: (hostName, f) => this.hostSchedulePauseResume(hostName, 'pause', f.scheduleId),
        resumeSchedule: (hostName, f) => this.hostSchedulePauseResume(hostName, 'resume', f.scheduleId),
      },
      history: (f, backend) => this.hostHistory(f, backend),
      createConversation: (f) => this.createConversation(f),
      prepareSession: (f) => this.prepareSession(f),
      redispatch: (name, f) => this.redispatch(name, f),
      compactSession: (f, origin) => this.compactSession(f, origin),
      prewarmSession: (f) => this.prewarmSession(f),
      calloutTimeouts: { resolve: c.hostCallouts.resolveTimeoutMs, review: c.hostCallouts.reviewTimeoutMs, outbound: c.hostCallouts.outboundTimeoutMs, external: c.hostCallouts.externalTimeoutMs, front: c.hostCallouts.frontTimeoutMs },
      moduleFeatures: () => this.modules.features(),
      explain: (id, chain) => this.explain(id, chain),
      testHooks: () => this.testHooks !== undefined,
      testReplay: (name, f) => this.testReplay(name, f),
      testFault: (name, f) => this.testFault(name, f),
      backends: {
        ids: () => Object.keys(this.o.config.backends ?? {}),
        verify: (token) => this.backends.verify(token),
        current: (id, keyId, access) => this.backends.current(id, keyId, access),
        history: (id) => this.o.config.backends?.[id]?.history === true,
        scopes: (id) => this.o.config.backends?.[id]?.scopes === true,
        overview: (id) => this.o.config.backends?.[id]?.overview === true,
      },
      scopes: {
        list: () => ({ ok: true, value: { scopes: this.listAgentScopes() } }),
        channels: (scope) => {
          const channels = this.agentInboundChannels(scope);
          if (!channels) return { ok: false, code: 'not_found', message: `unknown scope ${JSON.stringify(scope)}` };
          return { ok: true, value: { scope, channels } };
        },
      },
      overview: () => ({ ok: true, value: this.overviewRead() }),
      blobs: {
        stat: (ref, backend) => this.hostBlobs.stat(ref, backend),
        get: (f, backend) => this.hostBlobs.get(f, backend),
        put: (f, backend) => this.hostBlobs.put(f, backend),
      },
      backendsAdmin: { list: () => ({ ok: true, value: this.backendsList() }), key: (id, op, access) => this.backendKey(id, op, access), forget: (id) => this.backendForget(id) },
      clientsAdmin: { list: () => ({ ok: true, value: this.clientsList() }), key: (id, op, opts) => this.clientKey(id, op, opts) },
      answerOnBehalf: c.policy.answerOnBehalf,
      log: (level, msg, data) => this.log(level, msg, data),
      onScope: () => this.leaveScopedLives(),
      ...(c.tenant ? { tenant: c.tenant.name } : {}),
      ...(o.tenantFrames ? { tenants: o.tenantFrames } : {}),
      ...(o.slotsStatus ? { slotsStatus: () => this.currentSlotsStatus() } : {}),
      ...(o.hostPush?.timeoutMs !== undefined ? { pushTimeoutMs: o.hostPush.timeoutMs } : {}),
      ...(o.hostPush?.retryMs !== undefined ? { pushRetryMs: o.hostPush.retryMs } : {}),
    });
    // LN-11: each change of a session's attention, once committed, to a host that asked for it and any agentEvent watches.
    this.hub.onAttention((key, attention) => {
      this.host.attentionChanged(key, attention);
      const agent = this.agentOfSession(key);
      const data = { state: attention.state, reasons: attention.reasons, seq: attention.seq, ...(attention.turnId !== undefined ? { turnId: attention.turnId } : {}) };
      this.emitAgentEvent({ event: 'attention.changed', sessionKey: key, ...(agent !== undefined ? { agent } : {}), data, id: `att:${key}:${attention.seq}` });
      if (attention.state === 'needs_you') {
        this.emitAgentEvent({ event: 'agent.needs_you', sessionKey: key, ...(agent !== undefined ? { agent } : {}), data, id: `needs_you:${key}:${attention.seq}` });
      }
    });
    // Emit local turn.completed events into agentEvent watches.
    this.hub.onEvent((e) => {
      // A turn that never began (`not_started`, IN-10) is no turn to tell of.
      if (e.body.t !== 'turn.completed' || e.body.status === 'not_started') return;
      const agent = this.agentOfSession(e.sessionKey);
      this.emitAgentEvent({
        event: 'turn.completed',
        sessionKey: e.sessionKey,
        ...(agent !== undefined ? { agent } : {}),
        data: { turnId: e.body.turnId, status: e.body.status, ...(e.body.error ? { error: e.body.error } : {}) },
        id: `turn:${e.sessionKey}:${e.body.turnId}:${e.seq}`,
      });
    });
    // Watches live next to the log (same SQLite file), so they and their digest buffers survive a restart.
    const registry = o.watches ?? new WatchRegistry({ ...(log instanceof SqliteSessionLog ? { db: log.db } : {}), log: (level, msg) => this.log(level, msg), onRestoreFailure: (f) => this.recordRestoreFailure(f) });
    this.watches = new WatchDispatcher({
      registry,
      policy: this.policy,
      watchLimit: c.policy.watchLimit,
      lanes: (key) => this.laneAfterClose(key),
      replyRoute: (w) => this.homeRoute(w.target.sessionKey),
      onError: (err, id) => this.log('warn', `watch ${id}: ${(err as Error).message}`),
    });
    // Waits live next to the log too: their cursors, claims and the person feed survive a restart (WN-2).
    this.waits = new KernelWaits({
      hub: this.hub,
      ...(log instanceof SqliteSessionLog ? { db: log.db } : {}),
      agentOf: (key) => this.agentOfSession(key),
      sessionExists: (key) => this.isOurSession(key) && this.sessionExists(key),
      knownSessionWaiter: (sessionKey, self) =>
        this.knownListenTarget(sessionKey) || (self === sessionKey && this.providedOf(sessionKey) !== undefined),
      isSharedSession: (key) => this.isSharedListenSession(key),
      runSettled: (runId) => this.runs.settled(runId),
      // Told on a channel (docs/design/waited-on §6.1): the owner's DM by default, the child's turn
      // mirrored there, one end line through the outbox.
      ownerRoute: () => this.ownerRoute(),
      owners: () => this.ownerPrincipals(),
      ownerGroups: () => this.ownerFeedGroups(),
      mirrorable: (child, turnId, route) => this.mirrorableForWait(child, turnId, route),
      mirror: (child, turnId, route) => this.mirrorForWait(child, turnId, route),
      send: (route, l) => this.sendWaitLine(route, l),
      mayOperate: async (child, origin) => (await this.policy.control({ sessionKey: child, op: 'interrupt', origin })) === 'allow',
      onWaitStopped: (waitId, deleted) => {
        try {
          if (deleted) this.dispatches.markWaitDeleted(waitId);
          else this.dispatches.markWaitStopped(waitId);
        } catch (err) {
          this.log('warn', `dispatches: markWaitStopped(${waitId}) failed: ${(err as Error).message}`);
        }
      },
      onWaitAdded: (wait) => {
        try {
          this.dispatches.attachWaitToOrphaned(
            wait.child.sessionKey,
            wait.id,
            toDispatchWaiter(wait.waiter),
            (id) => this.isWaitAlive(id),
            (key) => this.isSessionEnded(key),
          );
        } catch (err) {
          this.log('warn', `dispatches: attachWaitToOrphaned(${wait.child.sessionKey}) failed: ${(err as Error).message}`);
        }
      },
      onWaitResumed: (wait) => {
        try {
          this.dispatches.resumeWait(wait.id, toDispatchWaiter(wait.waiter));
        } catch (err) {
          this.log('warn', `dispatches: resumeWait(${wait.id}) failed: ${(err as Error).message}`);
        }
      },
      onWaitDone: (wait, delivery) => {
        try {
          const status = delivery.block.status ?? 'completed';
          const state = status === 'failed' ? 'failed' : status === 'cancelled' || status === 'interrupted' ? 'cancelled' : status === 'timeout' ? 'timeout' : 'completed';
          this.dispatches.settleWaitRequest(wait.id, state, { status });
        } catch (err) {
          this.log('warn', `dispatches: settleWaitRequest(${wait.id}) failed: ${(err as Error).message}`);
        }
      },
      settings: c.waits ?? DEFAULT_WAITS,
      log: (level, msg, data) => this.log(level, msg, data),
      onRestoreFailure: (f) => this.recordRestoreFailure(f),
    });
    // Wake/listen/tell/ask/timers live next to waits in the same SQLite DB so state survives restarts.
    const rl = o.reachListen;
    this.listen = new KernelListen({
      ...(log instanceof SqliteSessionLog ? { db: log.db } : {}),
      onRestoreFailure: (f) => this.recordRestoreFailure(f),
      hub: this.hub,
      waits: this.waits,
      knownTarget: (target) => this.knownListenTarget(target),
      isSharedSession: (target) => (rl?.isSharedSession ? rl.isSharedSession(target) : this.isSharedListenSession(target)),
      targetInfo: (target) => (rl?.targetInfo ? rl.targetInfo(target) : this.listenTargetInfo(target)),
      isHostedTarget: (target) => {
        if (rl?.targetInfo) {
          const info = rl.targetInfo(target);
          if (info?.observed) return false;
        }
        return this.isHostedTarget(target);
      },
      isObservedTarget: (target) => {
        if (rl?.targetInfo) {
          const info = rl.targetInfo(target);
          if (info?.observed) return true;
        }
        return this.isObservedSession(target);
      },
      canTellOwner: (sessionKey) => this.checkSessionCanTellOwner(sessionKey),
      canResumeForTimer: (target) => (rl?.canResumeForTimer ? rl.canResumeForTimer(target) : this.canResumeForTimer(target)),
      resolveTimerStanding: (target, origin) => this.resolveTimerStanding(target, origin),
      checkTimerDeliveryProfile: (target, timer) => this.checkTimerDeliveryProfile(target, timer),
      isMachineLive: (machine) => (rl?.isMachineLive ? rl.isMachineLive(machine) : this.isMachineLive(machine)),
      deliverSystemInput: (target, text, items, markDelivered) => this.deliverListenSystemInput(target, text, items, markDelivered),
      deliverTimerInput: (target, text, item, timer, channelContext, markDelivered) =>
        this.deliverListenTimerInput(target, text, item, timer, channelContext, markDelivered),
      deliverRuleItem: (target, item, meta, markDelivered) =>
        this.deliverRuleSystemInput(target, item, meta, markDelivered),
      deliverPaneLine: (target, line, items, markDelivered) =>
        rl?.deliverPaneLine ? rl.deliverPaneLine(target, line, items, markDelivered) : this.deliverListenPaneLine(target, line, items, markDelivered),
      checkPaneEcho: (target, code) => (rl?.checkPaneEcho ? rl.checkPaneEcho(target, code) : this.checkListenPaneEcho(target, code)),
      mayOperate: async (target, origin) => (await this.policy.control({ sessionKey: target, op: 'interrupt', origin })) === 'allow',
      onSelfWakeLimit: (target) => this.schedules.pauseAgentTurnSchedulesForSession(target, 'self_wake_limit').length,
      onTimerChange: (ev) =>
        this.emitTimerChange({
          kind: 'timer',
          action: ev.action,
          timerId: ev.timerId,
          sessionKey: ev.sessionKey,
          ...(ev.timer !== undefined ? { timer: structuredClone(ev.timer) } : {}),
          ts: ev.ts,
        }),
      onAskDispatched: (info) => {
        this.dispatches.record({
          kind: 'request',
          by: {
            ...(info.bySession !== undefined ? { sessionKey: info.bySession } : {}),
            ...(info.byPrincipal !== undefined ? { principal: info.byPrincipal } : {}),
          },
          target: {
            sessionKey: info.target,
            label: info.line,
          },
          ...(info.waitId !== undefined ? { waitId: info.waitId } : {}),
          waiter: info.waiter !== undefined ? toDispatchWaiter(info.waiter) : null,
        });
      },
      onAnswerListenerGone: (sessionKey) => {
        try {
          this.dispatches.markAnswerListenerGone(sessionKey);
        } catch (err) {
          this.log('warn', `dispatches: markAnswerListenerGone(${sessionKey}) failed: ${(err as Error).message}`);
        }
      },
      onSessionWaitDelivered: (w, del, summary, outcome, reason) => {
        if (!('session' in w.waiter)) return;
        this.ioItems?.recordOutcome({
          id: `out:${del.eventId}`,
          kind: 'notice',
          at: Date.now(),
          code: del.event,
          sessionKey: w.child.sessionKey,
          eventId: del.eventId,
          summary,
          from: { sessionKey: w.child.sessionKey },
          rules: [`wait:${w.id}`],
          destinations: [
            {
              kind: 'agent',
              sessionKey: w.waiter.session,
              mode: 'wait',
              outcome,
              ...(reason !== undefined ? { reason } : {}),
            },
          ],
          upstream: { kind: 'agent', sessionKey: w.waiter.session, basis: 'wait' },
          ...(reason !== undefined ? { nobodyReason: reason } : {}),
        });
      },
      limits: {
        maxTimersPerTarget: c.policy.timerLimit,
        minTimerDelayMs: Math.round(c.policy.timerMinSeconds * 1000),
        maxConsecutiveSelfWakes: c.policy.maxConsecutiveSelfWakes,
        ...c.policy.reach,
        ...rl?.limits,
      },
      ...(rl?.now ? { now: rl.now } : {}),
      log: (level, msg, data) => this.log(level, msg, data),
    });
    this.sessionTokens = new SessionTokenStore({
      ...(log instanceof SqliteSessionLog ? { db: log.db } : {}),
      isMachineApproved: (machineId) => this.isExecutorMachineApproved(machineId),
      currentEsidOfBid: (bid) => this.executorBindingEsid(bid),
    });
    // Feed channel delivery (INVARIANTS FD-1..FD-5): fan out owner requests and feed notices to configured feed.routes.
    this.feedDeliverer = new FeedDeliverer({
      db: this.records.db,
      rules: c.feed?.routes ?? [],
      owners: () => this.ownerPrincipals(),
      ownerRoute: () => this.ownerRoute(),
      hub: this.hub,
      hasPendingRequest: (sessionKey, requestId) => this.lanes.get(sessionKey)?.hasPendingRequest(requestId) === true,
      resolveRequest: async (sessionKey, requestId, decision, origin) => {
        const lane = this.lanes.get(sessionKey) ?? (await this.laneAfterClose(sessionKey));
        return lane.command({ type: 'resolve', sessionKey, requestId, decision, origin });
      },
      isOwnerObservedSession: (sessionKey) => (this.hasObservedTerminal(sessionKey) || sessionKey.startsWith('observe:')) && !this.isSharedListenSession(sessionKey),
      isOwnerScreenSession: (sessionKey) => (this.hasObservedTerminal(sessionKey) || sessionKey.startsWith('observe:') || this.isPaneSession(sessionKey)) && !this.isSharedListenSession(sessionKey) && this.moduleSessionIsolated.get(sessionKey) !== true,
      agentOf: (sessionKey) => this.agentOfSession(sessionKey),
      channelFor: (route) => this.channelFor(route),
      configuredAccounts: (channel) => this.configuredAccounts(channel),
      outbox: this.outbox,
      waits: this.waits,
      turnNoticeAfterMs: () => this.turnNoticeThresholdMs(),
      log: (level, msg, data) => this.log(level, msg, data),
      requestWait: this.requestWait,
      hasReminders: (sessionKey, req, ctx) => this.hasConfiguredReminders(sessionKey, req, ctx),
      onReminderCommitted: (ev) => this.emitRequestWaitUpdated(ev.sessionKey, ev.requestId, ev.openedAt, ev.turnId),
      allowsHeadlessUpgrade: (req, ctx) => this.ioRuleEngine.allowsHeadlessUpgrade(req, ctx),
      planNoticeSteps: (args) => this.ioRuleEngine.planNoticeSteps(args),
      onRuleStepsCommitted: (info) => {
        if (info.isTimedStep) {
          this.emitRequestWaitUpdated(info.sessionKey, info.requestId, info.openedAt, info.turnId);
        }
      },
    });
    this.ioRules = new IoRuleStore({
      db: this.records.db,
      configRules: () => this.o.config.rules ?? [],
      legacyRules: () => this.o.config.legacyRules ?? lowerLegacyRules(this.o.config),
      turnNoticeAfterMs: () => this.turnNoticeThresholdMs(),
      maxDelegationDepth: () => this.o.config.policy.maxDelegationDepth ?? DEFAULT_MAX_DELEGATION_DEPTH,
      hostBindings: () => this.router.hostTable()?.table.bindings ?? [],
      validateDelegateSession: (key, standing) => this.validateRuleDelegateSession(key, standing),
      checkDelegateSessionForPlan: (key, standing) => this.validateRuleDelegateSession(key, standing, { checkEnded: true }),
      hasPendingAgentPath: (delegateKey, askingKey) => this.requestWait.hasPendingAgentPath(delegateKey, askingKey),
      isChannelReachable: (target) => {
        const ch = this.channelFor({ channel: target.channel, account: target.account ?? 'default' });
        if (!ch) return false;
        if (target.conversationId !== undefined) return true;
        const own = this.ownerRoute();
        return own !== null && own.channel === target.channel && own.account === ch.account;
      },
      agentOfSession: (key) => this.agentOfSession(key),
      bindingOfSession: (key) => this.latestBindingOfSession(key),
      isObservedSession: (key) => this.hasObservedTerminal(key) || key.startsWith('observe:'),
      isSessionWatched: (key) => this.waits.dispatcher.registry.list({ child: key, state: 'active' }).length > 0,
      hasNonOwnerWaiter: (key) => this.hasNonOwnerWaiter(key),
      isCallerWaiting: (key) => this.isCallerWaiting(key),
      isOwnerPrincipals: (principals) => {
        const owners = new Set(this.ownerPrincipals());
        return principals.some((p) => owners.has(p));
      },
      isSessionOwnerEligible: (key) => {
        if (this.moduleSessionIsolated.get(key) === true) return false;
        if (this.isSharedListenSession(key)) return false;
        if (!this.sessionExists(key)) return undefined;
        if (this.isObservedSession(key)) return true;
        const owners = this.ownerPrincipals();
        const creator = this.placeRecord(key)?.creator;
        if (creator !== undefined) return owners.includes(creator);
        const holder = this.sessionHolder(key, owners);
        if (holder !== undefined) return owners.includes(holder);
        return undefined;
      },
      resolveSessionUpstream: (key, opts) => this.resolveSessionUpstream(key, opts),
      isSessionClosedOrArchived: (key) => this.isSessionEnded(key) || this.index.archivedAt(key) !== undefined,
    });
    this.ioRuleEngine = new IoRuleEngine({
      store: this.ioRules,
      requestWait: this.requestWait,
      feedDeliverer: this.feedDeliverer,
      hub: this.hub,
      dispatches: this.dispatches,
      owners: () => this.ownerPrincipals(),
      isOwnerObservedSession: (key) => (this.hasObservedTerminal(key) || key.startsWith('observe:')) && !this.isSharedListenSession(key),
      isOwnerScreenSession: (key) => (this.hasObservedTerminal(key) || key.startsWith('observe:') || this.isPaneSession(key)) && !this.isSharedListenSession(key) && this.moduleSessionIsolated.get(key) !== true,
      isObservedSession: (key) => this.hasObservedTerminal(key) || key.startsWith('observe:'),
      isSessionWatched: (key) => this.waits.dispatcher.registry.list({ child: key, state: 'active' }).length > 0,
      hasNonOwnerWaiter: (key) => this.hasNonOwnerWaiter(key),
      isCallerWaiting: (key) => this.isCallerWaiting(key),
      resolveSessionUpstream: (key) => this.resolveSessionUpstream(key),
      isSessionOwnerEligible: (key) => {
        if (this.moduleSessionIsolated.get(key) === true) return false;
        if (this.isSharedListenSession(key)) return false;
        if (!this.sessionExists(key)) return undefined;
        if (this.isObservedSession(key)) return true;
        const owners = this.ownerPrincipals();
        const creator = this.placeRecord(key)?.creator;
        if (creator !== undefined) return owners.includes(creator);
        const holder = this.sessionHolder(key, owners);
        if (holder !== undefined) return owners.includes(holder);
        return undefined;
      },
      agentOfSession: (key) => this.agentOfSession(key),
      bindingOfSession: (key, ctx) => this.bindingOfSessionForRules(key, ctx),
      isChannelReachable: (target) => {
        const ch = this.channelFor({ channel: target.channel, account: target.account ?? 'default' });
        if (!ch) return false;
        if (target.conversationId !== undefined) return true;
        const own = this.ownerRoute();
        return own !== null && own.channel === target.channel && own.account === ch.account;
      },
      turnNoticeAfterMs: () => this.turnNoticeThresholdMs(),
      hostBindings: () => this.router.hostTable()?.table.bindings ?? [],
      maxDelegationDepth: () => this.o.config.policy.maxDelegationDepth ?? DEFAULT_MAX_DELEGATION_DEPTH,
      checkDelegateSession: (key, standing) => this.validateRuleDelegateSession(key, standing, { checkEnded: true }),
      hasPendingAgentPath: (delegateKey, askingKey) => this.requestWait.hasPendingAgentPath(delegateKey, askingKey),
      enqueueRuleItem: (input) => this.listen.enqueueRuleItem(input),
      dropPendingListenItem: (itemId) => this.listen.dropPendingItem(itemId),
      withdrawQueuedInput: (targetSessionKey, inputId) => this.withdrawRuleQueuedInput(targetSessionKey, inputId),
      reopenRequest: async (sessionKey, requestId, resolver, opts) => {
        const lane = this.lanes.get(sessionKey);
        if (!lane) return false;
        return lane.reopenRequest(requestId, resolver, opts);
      },
      resolveRequestAsAgent: async (sessionKey, requestId, decision, by, origin, opts) => {
        const lane = this.lanes.get(sessionKey);
        if (!lane) return { ok: false, reason: 'unknown_request' };
        return lane.resolveRequest(requestId, decision, origin, {
          byOverride: by,
          reason: 'appointed_agent',
          ...(opts?.expectedTurnKey !== undefined ? { expectedTurnKey: opts.expectedTurnKey } : {}),
        });
      },
      turnHopOfSession: (sessionKey) => this.turnHopOfSession(sessionKey),
      getPendingRequest: (sessionKey, requestId) => this.lanes.get(sessionKey)?.pendingRequest(requestId),
      listPendingAgentRequests: () => {
        const out: Array<{ sessionKey: string; req: ReturnType<Lane['pendingRequests']>[number] }> = [];
        for (const [sessionKey, lane] of this.lanes) {
          for (const req of lane.pendingRequests()) {
            if (req.resolver.kind === 'agent') out.push({ sessionKey, req });
          }
        }
        return out;
      },
      canDeliverToAgent: (targetKey) => {
        const check = this.canResumeForTimer(targetKey);
        return check.resumable ? { ok: true } : { ok: false, reason: check.reason };
      },
      agentTools: (sessionKey) => {
        const agent = this.agentOfSession(sessionKey);
        return agent && this.o.config.agents[agent]?.tools ? this.agentTools(agent) : undefined;
      },
      sessionPlacement: (sessionKey) => {
        const p = this.isOurSession(sessionKey) ? this.placement(sessionKey) : undefined;
        return p ? { ...(p.machine !== undefined ? { machine: p.machine } : {}), ...(p.cwd !== undefined ? { cwd: p.cwd } : {}) } : undefined;
      },
      fallbackHumanResolver: async (_sessionKey, _req, _turnId) => {
        const owners = this.ownerPrincipals();
        const expanded = this.feedDeliverer.expandOwnerResolver({
          kind: 'human',
          principals: [...owners],
          routes: [],
        });
        return expanded.kind === 'human' ? expanded : { kind: 'human', principals: [...owners], routes: [] };
      },
      addOwnerNotice: (eventId, body, sessionKey) => {
        this.waits.addOwnerNotice(eventId, body, sessionKey);
      },
      appendNotice: (sessionKey, code, message, turnId) => {
        this.hub.append(sessionKey, {
          ts: Date.now(),
          ...(turnId !== undefined ? { turnId } : {}),
          level: 'detail',
          audience: 'status',
          durability: 'durable',
          visibility: 'participants',
          body: { t: 'notice', code, message },
        });
      },
      inspectExecutionState: (sessionKey, turnId, decidedAt) =>
        this.inspectExecutionStateForOverturn(sessionKey, turnId, decidedAt),
      interruptSession: async (sessionKey, origin) => {
        const res = await this.command({ type: 'interrupt', sessionKey }, origin);
        return res.ok;
      },
      injectOwnerInput: async (sessionKey, text, origin) => {
        const res = await this.command(
          {
            type: 'input',
            sessionKey,
            mode: 'queue',
            input: { content: [{ type: 'text', text }] },
          },
          origin,
        );
        if (!res.ok) return { ok: false, code: res.code, message: res.message };
        const val = res.value as { inputId?: string } | undefined;
        return { ok: true, inputId: val?.inputId ?? '' };
      },
      log: (level, msg, data) => this.log(level, msg, data),
    });
    this.ioItems = new IoItemStore({
      recordsDb: this.records.db,
      routerDb: this.router.explanationDb,
      waitsDb: this.waits.dispatcher.registry.db,
      listenDb: this.listen.manager.db,
      ...(log instanceof SqliteSessionLog ? { logDb: log.db } : {}),
      authorize: (origin) => this.authorizeOwnerOrHost(origin, 'items.list'),
    });
    this.feedDeliverer.onChange(this.localOrigin(''), (d) => this.ioItems.emitFromFeedDelivery(d));
    this.waits.onNotice((person, notice) => {
      const owners = new Set(this.ownerPrincipals());
      const isTell = notice.block.event === 'notice' && notice.block.code === 'tell';
      const sessionKey = notice.child || (notice.block.event === 'notice' ? notice.block.target : undefined) || undefined;
      const summary =
        notice.block.event === 'notice'
          ? notice.block.text
          : notice.block.event === 'turn.completed'
            ? notice.block.lastText ?? notice.block.error?.message ?? `Turn ${notice.block.status}`
            : notice.block.event === 'agent.needs_you'
              ? notice.block.lastText ?? notice.block.state
              : notice.block.event === 'agent.finished'
                ? notice.block.lastText ?? `Session finished (${notice.block.status ?? 'completed'})`
                : undefined;
      const isOwnerPerson = owners.has(person);
      const letterKind = notice.block.event === 'notice' ? notice.block.letterKind : undefined;
      this.ioItems.recordOutcome({
        id: `out:${notice.eventId}`,
        kind: isTell ? 'tell' : 'notice',
        at: notice.at,
        code: notice.block.event === 'notice' ? notice.block.code : notice.block.event,
        ...(letterKind !== undefined ? { letterKind } : {}),
        ...(sessionKey ? { sessionKey } : {}),
        eventId: notice.eventId,
        ...(summary ? { summary } : {}),
        from: { ...(sessionKey ? { sessionKey } : {}) },
        rules: notice.wait !== null ? [`wait:${notice.wait}`] : [],
        destinations: [{ kind: 'inbox', principal: person, outcome: 'delivered', seq: notice.seq }],
        ...(notice.wait !== null && isOwnerPerson
          ? { upstream: { kind: 'owner' as const, principal: person, basis: 'wait' as const } }
          : isTell && isOwnerPerson
            ? { upstream: { kind: 'owner' as const, principal: person, basis: 'letter' as const } }
            : {}),
      });
    });
    this.hub.onEvent((e) => {
      if (e.visibility === 'internal' || !this.isOurSession(e.sessionKey)) return;
      if (e.body.t === 'request.opened') {
        const seqKey = `${e.sessionKey}\0${e.turnId ?? ''}\0${e.body.requestId}`;
        if (!this.openRequestSeq.has(seqKey)) this.openRequestSeq.set(seqKey, e.seq);
        // Initial (`after: 0s`) and timed (`after > 0`) channel steps are delivered atomically via
        // `Lane.arm()` -> `IoRuleEngine.fireSteps()` -> `FeedDeliverer.deliverRuleRequestSteps()`;
        // do not call `feedDeliverer.onRequestOpened()` here to avoid double-delivery.
        this.feedDeliverer.clearResolvedOutcome(e.sessionKey, e.body.requestId, e.turnId);
        const snapMeta = this.hub.snapshot(e.sessionKey).pendingMeta?.[e.body.requestId];
        this.ioRuleEngine.onRequestOpened(e.sessionKey, e.body, {
          openedAt: snapMeta?.openedAt ?? e.ts,
          ...(e.turnId !== undefined ? { turnId: e.turnId } : {}),
        });
      } else if (e.body.t === 'request.resolved') {
        this.openRequestSeq.delete(`${e.sessionKey}\0${e.turnId ?? ''}\0${e.body.requestId}`);
        this.ioRuleEngine.onRequestResolved(e.sessionKey, e.body, e.ts, e.turnId);
        if (typeof e.body.by === 'object' && e.body.by.kind === 'agent' && e.body.decision !== null) {
          this.ioRuleEngine.recordAgentDecision({
            sessionKey: e.sessionKey,
            ...(e.turnId !== undefined ? { turnId: e.turnId } : {}),
            requestId: e.body.requestId,
            decision: e.body.decision,
            by: e.body.by,
            decidedAt: e.ts,
          });
        } else {
          this.ioRuleEngine.clearReplyNote(e.sessionKey, e.body.requestId, e.turnId);
        }
        this.reconcileResolvedWaitState(e.sessionKey, e.body, e.ts, e.turnId);
        if (typeof e.body.by === 'object' && e.body.by.kind === 'human' && e.body.by.id !== undefined && e.body.decision !== null) {
          this.waits.ackRequestNotice(e.body.by.id, e.sessionKey, e.body.requestId, e.turnId);
        }
        this.feedDeliverer.onRequestResolved(e.sessionKey, e.body.requestId, e.body.decision, e.body.by, e.body.reason, e.turnId);
      }
    });
    const recentInternalNotice = new Set<string>();
    this.waits.onNotice((person, notice) => {
      if (!this.ownerFeedGroups().some((g) => g.canonical === person)) return;
      const dedupeKey = `${notice.wait ?? 'notice'}|${notice.eventId}`;
      if (recentInternalNotice.has(dedupeKey)) return;
      recentInternalNotice.add(dedupeKey);
      if (recentInternalNotice.size > 512) {
        const first = recentInternalNotice.values().next().value;
        if (first !== undefined) recentInternalNotice.delete(first);
      }
      const durationMs = this.pendingTurnNoticeDuration.get(notice.eventId);
      if (durationMs !== undefined) this.pendingTurnNoticeDuration.delete(notice.eventId);
      const upstream = this.pendingNoticeUpstream.get(notice.eventId);
      if (upstream !== undefined) this.pendingNoticeUpstream.delete(notice.eventId);
      this.feedDeliverer.onOwnerNotice(notice, durationMs !== undefined ? { durationMs } : undefined);
      this.dispatchRuleNoticeAgentObserve(notice, durationMs, upstream);
    });
    // Retry deferred wake deliveries when a session finishes a turn or goes idle; mark listeners dead when a session ends.
    this.hub.onEvent((e) => {
      const b = e.body;
      if (b.t === 'input.admitted' && b.disposition !== 'observe_only' && b.input && this.shouldResetSelfWakeStreak(b.input)) {
        this.listen.resetStreak(e.sessionKey);
      }
      if (b.t === 'notice' && b.code === 'session_ended') {
        this.listen.markTargetDead(e.sessionKey);
        this.revokeSessionRules(e.sessionKey, 'session:ended');
        this.liveTurns.delete(e.sessionKey);
        this.recentSessionTurnErrors.delete(e.sessionKey);
        // Resolve upstream BEFORE markSessionEnded settles orphaned dispatches to 'completed'.
        let endedUpstream: IoNoticeUpstream | undefined;
        if (!e.sessionKey.startsWith('run:') && e.ts >= this.startedAt && this.isOurSession(e.sessionKey)) {
          endedUpstream = this.resolveSessionUpstream(e.sessionKey);
        }
        try {
          this.dispatches.markSessionEnded(e.sessionKey, e.ts, (id) => this.isWaitAlive(id));
        } catch (err) {
          this.log('warn', `dispatches: markSessionEnded(${e.sessionKey}) failed: ${(err as Error).message}`);
        }
        if (endedUpstream?.kind === 'agent' && !this.hasActiveWaitCovering(e.sessionKey, e.seq, 'finished')) {
          this.dispatchSessionNotice({
            eventId: `ended:${e.sessionKey}:${e.seq}`,
            category: 'notice',
            code: 'session.ended',
            sessionKey: e.sessionKey,
            text: Gateway.truncateHeadUtf16(b.message ? `Child session ${e.sessionKey} ended: ${b.message}` : `Child session ${e.sessionKey} ended.`, 2000),
            ts: e.ts,
            upstream: endedUpstream,
          });
        }
      } else if (
        b.t === 'session.state' &&
        b.state === 'stalled' &&
        e.ts >= this.startedAt &&
        this.isOurSession(e.sessionKey) &&
        (this.isObservedSession(e.sessionKey) || e.sessionKey.startsWith('observe:')) &&
        !this.hasActiveWaitCovering(e.sessionKey, e.seq, 'needs_you')
      ) {
        this.dispatchSessionNotice({
          eventId: `stalled:${e.sessionKey}:${e.seq}`,
          category: 'stalled',
          code: 'session.stalled',
          sessionKey: e.sessionKey,
          text: `Session ${e.sessionKey} appears stalled.`,
          ts: e.ts,
        });
      } else if ((b.t === 'turn.completed' || (b.t === 'session.state' && b.state === 'idle')) && this.listen.manager.pendingCount(e.sessionKey) > 0) {
        this.listen.manager.triggerDelivery(e.sessionKey);
      }
      if (b.t === 'turn.started') {
        this.recentSessionTurnErrors.delete(e.sessionKey);
        for (const id of b.inputIds) this.recentWakeTurnFailures.delete(`${e.sessionKey}\0${id}`);
        if (e.ts >= this.startedAt && this.isOurSession(e.sessionKey)) {
          this.liveTurns.set(e.sessionKey, {
            turnId: b.turnId,
            startedAt: e.ts,
            wallAt: Date.now(),
            inputIds: [...b.inputIds],
            consumedInputIds: new Set(),
          });
        } else {
          this.liveTurns.delete(e.sessionKey);
        }
      } else if (b.t === 'input.consumed') {
        for (const id of b.inputIds) this.recentWakeTurnFailures.delete(`${e.sessionKey}\0${id}`);
        const live = this.liveTurns.get(e.sessionKey);
        if (live && live.turnId === b.turnId) {
          for (const id of b.inputIds) {
            live.consumedInputIds.add(id);
            if (!live.inputIds.includes(id)) live.inputIds.push(id);
          }
        }
      } else if (b.t === 'text.snapshot') {
        const live = this.liveTurns.get(e.sessionKey);
        if (
          live &&
          live.turnId === e.turnId &&
          e.visibility === 'participants' &&
          e.audience === 'answer' &&
          b.final &&
          typeof b.text === 'string' &&
          b.text.trim()
        ) {
          live.lastAnswer = b.text.trim();
        }
      } else if (b.t === 'input.rejected') {
        this.handleWakeInputRejected(e.sessionKey, b, e.ts);
      }
      if (b.t === 'turn.completed') {
        this.dispatches.settleDoneRequests((id) => this.waits.dispatcher.registry.get(id)?.state === 'done', e.ts);
        if ((b.status === 'failed' || b.status === 'ambiguous') && b.error) {
          this.recentSessionTurnErrors.set(e.sessionKey, {
            ...(b.error.code !== undefined ? { code: b.error.code } : {}),
            ...(b.error.message !== undefined ? { message: b.error.message } : {}),
            at: e.ts,
          });
          if (this.recentSessionTurnErrors.size > 256) {
            const oldest = this.recentSessionTurnErrors.keys().next().value;
            if (oldest !== undefined) this.recentSessionTurnErrors.delete(oldest);
          }
        } else {
          this.recentSessionTurnErrors.delete(e.sessionKey);
        }
        const live = this.liveTurns.get(e.sessionKey);
        if (live && live.turnId === b.turnId) {
          this.liveTurns.delete(e.sessionKey);
          if ((b.status === 'failed' || b.status === 'ambiguous') && b.error) {
            for (const id of live.inputIds) {
              if (!live.consumedInputIds.has(id) && (id.startsWith('wake:timer:') || id.startsWith('schedule:'))) {
                this.rememberWakeTurnFailure(e.sessionKey, id, b.error, e.ts);
              }
            }
          }
          this.maybeWriteTurnFeedNotice(e, b, live);
        } else {
          this.liveTurns.delete(e.sessionKey);
        }
        if (
          b.status === 'ambiguous' &&
          b.error?.code === 'executor_restarted' &&
          e.visibility === 'participants' &&
          this.isOurSession(e.sessionKey) &&
          !e.sessionKey.startsWith('run:')
        ) {
          this.emitTurnCutNotice(e.sessionKey, b.turnId, 'executor_restarted');
        }
      }
    });
    // Schedules live next to the log too: their next times and in-flight firings survive a restart (SC-1).
    this.schedules = new ScheduleDispatcher({
      registry: new ScheduleRegistry({
        ...(log instanceof SqliteSessionLog ? { db: log.db } : {}),
        timeZone: c.timeZone,
        log: (level, msg) => this.log(level, msg),
        onScheduleChange: (ev) =>
          this.emitTimerChange({
            kind: 'schedule',
            action: ev.action,
            scheduleId: ev.scheduleId,
            ...(ev.sessionKey ? { sessionKey: ev.sessionKey } : {}),
            ...(ev.schedule !== undefined ? { schedule: toScheduleView(ev.schedule) } : {}),
            ts: ev.ts,
          }),
      }),
      lanes: (key) => this.laneAfterClose(key),
      replyRoute: (key) => this.homeRoute(key),
      send: (s, operationId) => this.sendScheduled(s, operationId),
      toHost: (s, input) => this.scheduledToHost(s, input),
      beforeTurnFire: (s) => {
        const key = s.target?.sessionKey;
        if (!key || s.action !== 'turn') return { action: 'allow' };
        const standing = this.scheduleWakeStanding(key, s);
        if (standing.kind === 'other') {
          const openInfo = this.sessionOpenProfile(key);
          const wanted = standing.profile ?? 'restricted';
          if (openInfo.open && openInfo.profile !== undefined && openInfo.fixedProfile && wanted !== openInfo.profile) {
            throw new FinalFiringError(
              `profile_mismatch: session ${key} is open under "${openInfo.profile}" on a fixed-profile harness and cannot run a non-owner schedule under "${wanted}"`,
            );
          }
        }
        if (s.createdBy !== `session:${key}`) {
          return { action: 'allow', wakeStanding: { ...standing, scheduleId: s.id } };
        }
        const max = this.listen.manager.limits.maxConsecutiveSelfWakes;
        if (max <= 0) return { action: 'allow', wakeStanding: { ...standing, scheduleId: s.id } };
        const streak = this.listen.manager.getStreak(key);
        if (streak.count >= max) {
          const trip = this.listen.manager.tripSelfWakeLimit(key);
          // Even if the limit was already tripped earlier (`newlyTripped === false`), unconditionally
          // pause agent self-turn schedules (and delete `schedule_firing`) so `ScheduleDispatcher`
          // never spins in a 0ms loop or leaks a firing marker.
          if (!trip.newlyTripped) {
            this.schedules.pauseAgentTurnSchedulesForSession(key, 'self_wake_limit');
          }
          return { action: 'skip' };
        }
        const nextCount = streak.count + 1;
        const footer =
          nextCount === max
            ? `[self-wake ${nextCount}/${max}: further self-wakes are blocked until a person or outside event arrives]`
            : undefined;
        return {
          action: 'allow',
          wakeStanding: { ...standing, scheduleId: s.id },
          ...(footer ? { footer } : {}),
          decided: (res) => {
            if (res.ok) this.listen.manager.incrementSelfWakeStreakInTx(key);
          },
        };
      },
      onTurnSelfWakeLimit: (s) => {
        const key = s.target?.sessionKey;
        if (!key) return;
        const trip = this.listen.manager.tripSelfWakeLimit(key);
        if (!trip.newlyTripped) {
          this.schedules.pauseAgentTurnSchedulesForSession(key, 'self_wake_limit');
        }
      },
      onFired: (s, input, scheduledAt) => this.onScheduleFired(s, input, scheduledAt),
      onError: (err, id, retryInMs) => this.log('warn', `schedule ${id}: ${(err as Error).message}${retryInMs !== undefined ? `; tried again in ${Math.round(retryInMs / 1000)} s` : ''}`),
      onFailed: (s, scheduledAt, err, kept) => this.scheduleFailed(s, scheduledAt, err, kept),
    });
    // Built when some agent has tools (agents.<name>.tools, default `outputTools`, off); only those agents' harnesses mount them.
    if (Object.values(c.agents).some((a) => a.tools)) {
      const moduleTools = modules.tools();
      this.tools = new HostTools({
        hub: this.hub,
        outbox: this.outbox,
        // U20: an `outbound` + `outbound.content` host is asked once, with the content, as the message
        // goes out (`exit`); here only while it is away (DL-5). Everything else as `policy`.
        policy: { ...this.policy, outbound: (a) => this.toolsOutbound(a) },
        // Only lanes that exist: a tool call always comes from a running harness session.
        turn: (key) => this.lanes.get(key)?.currentTurn(),
        adapter: (r) => this.channelFor(r)?.adapter,
        as: (key) => agentIdentity(key),
        blobs: this.blobs,
        // U20: an output tool's message to a route an outbound.scoped host checks is asked with its content first.
        exit: (d) => this.exitCheck(d),
        cwd: (key) => this.laneInfo.get(key)?.cwd ?? this.instanceOf(this.lanes.get(key)?.harnessId)?.cwd ?? c.cwd,
        tier: (r) => this.channelFor(r)?.tier,
        routes: () => c.policy.routes,
        // get_channel_context's abilities: the tools the session's agent has, the watches and schedules it keeps.
        toolNames: (key) => {
          const agent = this.agentOfSession(key);
          return c.agents[agent ?? '']?.tools ? this.agentTools(agent) : undefined;
        },
        kept: (key) => this.kept(key),
        // Decision 4: every write carries where the turn's inputs came from.
        provenance: (key, turnId) => this.lanes.get(key)?.provenance(turnId),
        // People seen in the session's conversations: the agent can @ them, not only this turn's senders.
        participants: (key) => this.lanes.get(key)?.participants() ?? [],
        // The active modules' tools, after the kernel's (core-slimming G6): the watch, schedule, live and
        // topic tools are the built-in modules' (`tool-modules.ts`), over the kernel's watches, schedules,
        // live and topic handover.
        ...(moduleTools.length ? { modules: moduleTools } : {}),
        answerRequest: async (sessionKey, args) => {
          const cmd: SessionResolveCmd =
            args.action === 'pass_on'
              ? {
                  type: 'resolve',
                  sessionKey: args.sessionKey,
                  requestId: args.requestId,
                  passOn: true,
                  ...(args.note !== undefined ? { note: args.note } : {}),
                }
              : {
                  type: 'resolve',
                  sessionKey: args.sessionKey,
                  requestId: args.requestId,
                  decision: args.decision!,
                  ...(args.note !== undefined ? { note: args.note } : {}),
                };
          const r = await this.ioRuleEngine.resolveFromSessionCaller(sessionKey, cmd);
          if (!r.ok) throw new ToolError(r.message === r.code ? r.code : `${r.code}: ${r.message}`);
          return r.value as AnswerRequestResult;
        },
        replyAppointedRequest: async (sessionKey, args) => {
          const r = await compatRequestAppointedReply(this.ioRuleEngine, this.requestWait, sessionKey, args);
          if (!r.ok) throw new ToolError(r.message === r.code ? r.code : `${r.code}: ${r.message}`);
          return r.value as AppointedReplyResult;
        },
      });
      const tools = this.tools;
      this.mcp = new HostMcpServer({
        tools,
        ...(o.onToolCall
          ? { onCall: (e) => o.onToolCall!({ sessionKey: e.binding.sessionKey, tool: e.tool, meta: e.meta, ok: e.ok, ...(e.error ? { error: e.error } : {}), ...(e.provenance ? { provenance: e.provenance } : {}) }) }
          : {}),
      });
    }
    const tools = this.tools;
    this.ingress = new Ingress({
      policy: this.policy,
      router: this.router,
      lanes: (key, agent, launch) => this.laneAfterClose(key, agent, launch),
      hub: this.hub,
      lookupExpiredRequest: (q) => this.requestWait.lookupExpired(q),
      watches: this.watches,
      onWatchError: (err) => this.log('warn', `watch fan-out failed: ${(err as Error).message}`),
      log: (level, msg) => this.log(level, msg),
      onRestoreFailure: (f) => this.recordRestoreFailure(f),
      // `on: "host"` inputs wait in the durable queue until the host acks them.
      hostQueue: this.hostQueue,
      // PB-1: a click on a message a backend delivered is that backend's, whatever the config says now.
      clickOwner: (env) => this.clickOwner(env),
      // PB-8: a message a backend delivered, handed back by its channel, is that backend's own echo.
      deliveredBy: (channel, id) => this.deliveredBy(channel, id),
      // And one whose delivery is still in flight is kept from that backend until it has settled.
      echoPending: (env) => this.echoPending(env),
      onEchoSettled: (a) => {
        if (a.outcome === 'queued') this.log('debug', `input ${a.inputId} (${a.channel}/${logText(a.messageId)}) was not backend ${a.to}'s own message: queued for it now that its delivery has settled`);
        else this.log('warn', `input ${a.inputId} (${a.channel}/${logText(a.messageId)}) is the echo of a message backend ${a.to} delivered, on record only after the input was routed (the send outlasted the wait): dropped for ${a.to}; other rules took it as an ordinary message (PB-8)`);
      },
      onEchoError: (err) => this.log('warn', `a queue entry held back for a backend deliver in flight was not settled (it is at the next start): ${(err as Error).message}`),
      replyCaps: (ch, account) => this.replyCaps(ch, account),
      // Clicks on ask_choice buttons (and numbered replies) go back to the session that asked.
      ...(tools ? { rewrite: (a) => tools.rewriteInbound(a) } : {}),
      // `/new`, `/topics`, `/switch` answer with one short message on the route they came from.
      systemReply: (a) => this.systemReply(a),
      // `/new --on --cwd --harness --model --effort`: the new topic's session placed so (feature `session.create.place`).
      placeTopic: (a) => this.placeTopic(a),
      // Inputs of a current topic say how to move between topics: the modules' hint (the topic tools', to agents offered them).
      topicHint: (agent: string | undefined) => this.modules.inputHint(agent),
      // `/topics` and `/switch` show the session's title (`titleOf`, under U20 for checked conversations).
      titleOf: (sessionKey, conversation) => this.checkedTitleOf(sessionKey, conversation),
      onReplyError: (err) => this.log('warn', `topic command reply failed: ${(err as Error).message}`),
      // A session whose agent is gone refuses the input: its log says so, and the route
      // too when the message was addressed to it (observe-only messages stay silent).
      onUnavailable: (a) => this.refuseUnavailable(a.sessionKey, a.code, a.message, a.input.inputId, a.on === 'dispatch' ? a.input.replyRoute : null),
      // Our own messages back through a channel (any bot account): found by platform message id, marked self.
      recover: (channel, id) => this.recoverSend(channel, id),
      // A thread's (or a new session's chat's) earlier messages, from the channel that emitted the @ (CHANNELS §1c).
      history: async (env, scope) => (await this.channelFor(env)?.adapter.history?.(env, scope)) ?? [],
      onHistoryError: (err, a) => this.log('warn', `history (${a.scope}) for ${a.inputId} in ${a.sessionKey} not handed: ${(err as Error).message}`),
      // `/help`, `/status`, `/stop`, `/model`… from the owner, answered on the route they came from.
      onCommand: (a) => this.command$(a),
      // The waits' buttons (`wait:<id>:stop|resume`, kernel-owned like `req:`), then the modules'
      // clicks (the stranger cards' buttons) when a module hooks them; inputs nothing dispatched (a
      // stranger's message) only when a module hooks them.
      onTextReply: (a) => this.feedDeliverer.matchTextReply(a),
      onAction: async (a: { actionId: string; env: InboundEnvelope; origin: Origin }) => {
        const wait = parseWaitActionId(a.actionId);
        if (wait) return this.waitAction(a, wait);
        if (!modules.hooked('onAction')) return undefined;
        const result = await modules.action(a);
        return result && { accepted: true, action: 'command' as const, origin: a.origin, result };
      },
      ...(modules.hooked('onUndispatched')
        ? {
            // Addressed: a DM or an @ of us, unless the adapter says it is not (`observe`: a reaction, RT-2).
            onUndispatched: (a: { env: InboundEnvelope; origin: Origin; input: InputRecord }) => modules.undispatched({ ...a, addressed: addressesSelf(a.env, new Set(c.policy.selfAccounts)) }),
          }
        : {}),
    });
    if (c.source && o.consoleFactory) {
      // TN-3: a tenant not trusted like the operator has its own env file only and never imports a module file.
      const untrusted = c.tenant !== undefined && !c.tenant.local;
      this.configStore = o.consoleFactory.configStore({
        path: c.source.path,
        ...(c.source.envFile ? { envFile: c.source.envFile } : {}),
        ...(c.source.slotDir ? { slotDir: c.source.slotDir } : {}),
        ...(o.consoleEnv ? { env: o.consoleEnv } : {}),
        ...(c.tenant ? { tenant: c.tenant } : {}),
        // The console validates and redacts the file against the kinds and types this daemon runs,
        // with the module files a document names imported as the next start would (`importModules`).
        harnessRegistry: this.harnessRegistry,
        channelRegistry: this.channelRegistry,
        moduleRegistry: this.moduleRegistry,
        ...(o.importModules && !untrusted ? { importModules: o.importModules } : {}),
      });
    }
  }

  /** One owner's extra identity map entries (`module:<id>`: a module's, such as the stranger approval's guests), replacing its earlier ones. */
  private setExtraIdentities(owner: string, entries: IdentityEntry[]): void {
    const owners = new Set(this.ownerPrincipals());
    for (const e of entries) {
      if (e.labels.includes(OWNER_LABEL)) {
        throw new Error(`${owner}: extra identities never carry the ${OWNER_LABEL} label`);
      }
      if (owners.has(e.principal)) {
        throw new Error(`${owner}: extra identities cannot map to owner principal ${e.principal}`);
      }
    }
    this.extraIdentities.set(owner, entries);
    this.router.setExtraIdentities([...this.extraIdentities.values()].flat());
  }

  /**
   * What each module's `KernelContext` reaches of the gateway (`kernelContext` namespaces it):
   * existing capabilities, late-bound through `ref` (set once the gateway is built, after setup).
   */
  private static kernelBackend(ref: { gw?: Gateway }, log: LogFn, http?: KernelHttp, release?: KernelReleaseInfo): KernelBackend {
    const gw = (): Gateway => ref.gw!;
    return {
      ready: () => ref.gw !== undefined,
      log,
      reportRestoreFailure: (f) => gw().recordRestoreFailure(f),
      events: (key, fromSeq) => gw().hub.log.read(key, fromSeq),
      head: (key) => gw().hub.log.head(key),
      hasChecked: (key) => gw().hub.log.hasChecked?.(key) ?? true,
      readBefore: (key, beforeSeq, limit) => {
        const log = gw().hub.log;
        if (log.readBefore) return log.readBefore(key, beforeSeq, limit);
        const all = log.read(key, 0).filter((e) => e.seq < beforeSeq);
        if (all.length <= limit) return { events: all, more: false };
        return { events: all.slice(all.length - limit), more: true };
      },
      subscribe: (key, fromSeq) => moduleSubscription(gw().hub.subscribe({ sessionKey: key, tier: 'full', ...(fromSeq !== undefined ? { fromSeq } : {}) })),
      historyExternal: (key, o) => gw().sessionHistoryExternal(key, o),
      putBlob: (bytes, meta) => gw().blobs.put(bytes, meta),
      statBlob: async (ref) => {
        const s = await gw().blobs.stat(ref);
        return s ? { size: s.size, mime: s.mime, ...(s.name ? { name: s.name } : {}) } : undefined;
      },
      readBlobChunk: (ref, offset, length) => gw().blobs.readChunk(ref, offset, length),
      appendNative: (key, e) => {
        gw().hub.append(key, { ts: Date.now(), level: e.level, audience: e.audience, durability: 'durable', visibility: e.visibility, body: { t: 'native', name: e.name }, native: e.native });
      },
      dispatchedList: (q, origin) => {
        const r = gw().dispatchedList(q, origin);
        if (!r.ok) throw Object.assign(new Error(r.message), { code: r.code });
        return r.value as DispatchedAnswer;
      },
      sessions: (includeChildren?: boolean) => gw().adminSessions(includeChildren).sessions,
      knownSession: (key) => gw().isOurSession(key),
      agentOf: (key) => gw().agentOfSession(key),
      placementOf: (key) => (gw().isOurSession(key) ? gw().placement(key) : undefined),
      machines: () => gw().machines(),
      features: () => gw().clientFeatures(),
      call: (name, params, origin, signal) => gw().callMethod(name, params, origin, signal),
      createSession: (args, origin) => gw().createSession(args, origin) as ReturnType<KernelBackend['createSession']>,
      sessionsPast: (q, origin) => gw().sessionsPast(q, origin) as ReturnType<KernelBackend['sessionsPast']>,
      archiveSession: async (key, archived, origin, opts) => {
        const { seq: _seq, ...r } = gw().archiveSession(key, archived, origin);
        return (await gw().withArchiveClose(r, key, archived, origin, opts ?? {})) as Awaited<ReturnType<KernelBackend['archiveSession']>>;
      },
      renameSession: (key, title, origin, opts) =>
        gw().sessionRename({ sessionKey: key, title, ...(opts?.opId !== undefined ? { opId: opts.opId } : {}) }, origin) as ReturnType<KernelBackend['renameSession']>,
      sessionInfoQuery: (q, origin) => gw().sessionInfoQuery(q, origin) as ReturnType<KernelBackend['sessionInfoQuery']>,
      sessionFiles: async (key, origin, opts) => gw().sessionFilesQuery(key, origin, opts) as Awaited<ReturnType<KernelBackend['sessionFiles']>>,
      sessionItemDiff: (q, origin) => gw().sessionItemDiffQuery(q, origin) as ReturnType<KernelBackend['sessionItemDiff']>,
      sessionDiffFile: (q, origin) => gw().sessionDiffFileQuery(q, origin) as ReturnType<KernelBackend['sessionDiffFile']>,
      sessionGitStatus: (q, origin) => gw().sessionGitStatusQuery(q, origin) as ReturnType<KernelBackend['sessionGitStatus']>,
      sessionGitDiff: (q, origin) => gw().sessionGitDiffQuery(q, origin) as ReturnType<KernelBackend['sessionGitDiff']>,
      sessionFsList: (q, origin) => gw().sessionFsListQuery(q, origin) as ReturnType<KernelBackend['sessionFsList']>,
      sessionFsRead: (q, origin) => gw().sessionFsReadQuery(q, origin) as ReturnType<KernelBackend['sessionFsRead']>,
      sessionFsFind: (q, origin) => gw().sessionFsFindQuery(q, origin) as ReturnType<KernelBackend['sessionFsFind']>,
      closeSession: (key, opts, origin) => gw().closeSession(key, opts, origin) as ReturnType<KernelBackend['closeSession']>,
      adoptSession: (args, origin) => gw().adoptSession(args, origin) as ReturnType<KernelBackend['adoptSession']>,
      requestsList: async (origin, opts) => gw().requestsList(origin, opts) as Awaited<ReturnType<KernelBackend['requestsList']>>,
      requestsAppointedList: async (origin, query) =>
        gw().requestsAppointedList(origin, query) as Awaited<ReturnType<NonNullable<KernelBackend['requestsAppointedList']>>>,
      requestsOverturn: async (origin, args) =>
        (await gw().requestsOverturn(origin, args)) as Awaited<ReturnType<NonNullable<KernelBackend['requestsOverturn']>>>,
      appointmentsList: async (origin, opts) =>
        gw().appointmentsList(origin, opts) as Awaited<ReturnType<NonNullable<KernelBackend['appointmentsList']>>>,
      appointmentsAdd: async (origin, draft) =>
        gw().appointmentsAdd(origin, draft) as Awaited<ReturnType<NonNullable<KernelBackend['appointmentsAdd']>>>,
      appointmentsRemove: async (origin, appointmentId) =>
        (await gw().appointmentsRemove(origin, appointmentId)) as Awaited<ReturnType<NonNullable<KernelBackend['appointmentsRemove']>>>,
      rulesList: async (origin, opts) =>
        gw().rulesList(origin, opts) as Awaited<ReturnType<NonNullable<KernelBackend['rulesList']>>>,
      rulesAdd: async (origin, draft) =>
        gw().rulesAdd(origin, draft) as Awaited<ReturnType<NonNullable<KernelBackend['rulesAdd']>>>,
      rulesRemove: async (origin, ruleId) =>
        (await gw().rulesRemove(origin, ruleId)) as Awaited<ReturnType<NonNullable<KernelBackend['rulesRemove']>>>,
      rulesTest: async (origin, sample) =>
        gw().rulesTest(origin, sample) as Awaited<ReturnType<NonNullable<KernelBackend['rulesTest']>>>,
      onRequestChange: (origin, fn) => gw().onRequestChange(origin, fn),
      onAttentionChange: (origin, fn) => gw().onAttentionChange(origin, fn),
      noticesRead: async (origin, opts) => gw().noticesReadOwner(origin, opts) as Awaited<ReturnType<KernelBackend['noticesRead']>>,
      noticesReadGroups: async (origin, opts) =>
        gw().noticesReadOwnerGroups(origin, opts) as Awaited<ReturnType<NonNullable<KernelBackend['noticesReadGroups']>>>,
      noticesAck: async (origin, opts) => gw().noticesAckOwner(origin, opts) as Awaited<ReturnType<KernelBackend['noticesAck']>>,
      onNoticeChange: (origin, fn) => gw().onOwnerNotice(origin, fn),
      onNoticeGroupChange: (origin, fn) => gw().onOwnerGroupNotice(origin, fn),
      deliveriesList: async (origin, opts) => gw().deliveriesList(opts ?? {}, origin) as Awaited<ReturnType<KernelBackend['deliveriesList']>>,
      onDeliveryChange: (origin, fn) => gw().onDeliveryChange(origin, fn),
      itemsList: async (origin, opts) => gw().itemsList(opts ?? {}, origin) as Awaited<ReturnType<NonNullable<KernelBackend['itemsList']>>>,
      onItemChange: (origin, fn) => gw().onItemChange(origin, fn),
      agentsList: async (origin) => gw().agentsListForModule(origin) as Awaited<ReturnType<NonNullable<KernelBackend['agentsList']>>>,
      turnNoticeAfterMs: () => gw().turnNoticeThresholdMs(),
      waitsAdd: async (origin, req) => {
        const key = req.child.sessionKey;
        if (!gw().isOurSession(key) || !gw().sessionExists(key)) {
          return refusal('not_found', `no session ${key}`, { sessionKey: key }) as Awaited<ReturnType<KernelBackend['waitsAdd']>>;
        }
        return gw().waits.add(origin, req) as Promise<Awaited<ReturnType<KernelBackend['waitsAdd']>>>;
      },
      waitsRemove: async (origin, id) => gw().waits.remove(origin, id) as Awaited<ReturnType<KernelBackend['waitsRemove']>>,
      waitsList: async (origin, filter) => gw().waits.list(origin, filter ?? {}) as Awaited<ReturnType<KernelBackend['waitsList']>>,
      models: async (q) => {
        const r = await gw().modelsAnswer(q);
        if (!r.ok) throw Object.assign(new Error(r.message), { code: r.code });
        return r.value as ModelsAnswer;
      },
      status: () => gw().adminStatus(),
      stopping: () => gw().stopped,
      policy: () => gw().policy,
      flag: (name) => gw().records.flag(name),
      setFlag: (name, value) => gw().records.setFlag(name, value),
      db: () => gw().records.db,
      topic: (key) => {
        const t = gw().topics.bySession(key);
        return t ? gw().topicViewOf(t) : undefined;
      },
      siblings: (key) => (gw().topics.bySession(key) ? gw().topics.siblings(key).map((t) => gw().topicViewOf(t)) : []),
      titleSource: (topicId) => {
        const t = gw().topics.get(topicId);
        if (!t) return undefined;
        if (gw().index.get(t.sessionKey)?.renamedTitle !== undefined) return 'explicit';
        return gw().topics.titleSource(topicId);
      },
      setAutoTitle: (topicId, expected, title, turnId) => gw().setAutoTitle(topicId, expected, title, turnId),
      // Agents add watches as themselves (kind agent); Policy.watch decides, the target is pinned to their session.
      addWatch: (key, draft) => gw().addWatch(agentOrigin(key, gw().agentOfSession(key)), { ...draft, target: { sessionKey: key } }),
      removeWatch: (key, id) => gw().removeWatch(agentOrigin(key, gw().agentOfSession(key)), id),
      listWatches: (key) => gw().listWatches(key),
      // Agents keep schedules for their own session, within the owner's limits (SC-3); a route only from a turn that may send there.
      addSchedule: (key, draft, turnId) => gw().agentSchedule(key, draft, turnId),
      removeSchedule: (key, id) => gw().removeSchedule(agentOrigin(key, gw().agentOfSession(key)), id),
      listSchedules: (key) => gw().listSchedules(key),
      // A peer's (an external MCP client's): messages and wakes for the host, its own only, fired only through its module (SC-3).
      addScheduleAs: (origin, draft, module) => gw().putSchedule(origin, draft, module),
      removeScheduleAs: (origin, id) => gw().removeSchedule(origin, id),
      listSchedulesAs: (origin) => {
        const who = creatorOf(origin);
        return gw().listSchedules().filter((s) => s.createdBy === who);
      },
      // Durable follow-up timers and unified owner-scoped timer/schedule controls (`KernelContext.timers`, feature `timers.wake`).
      timers: {
        add: async (sessionKey, draft) => {
          const origin = agentOrigin(sessionKey, gw().agentOfSession(sessionKey));
          const r = await gw().listen.addTimer(origin, {
            target: sessionKey,
            ...(draft.delayMs !== undefined ? { delayMs: draft.delayMs } : {}),
            ...(draft.fireAt !== undefined ? { fireAt: draft.fireAt } : {}),
            note: draft.note,
            ...(draft.clientId !== undefined ? { clientId: draft.clientId } : {}),
          });
          if (!r.ok) throw Object.assign(new Error(r.message), { code: r.code, ...(r.detail ? { detail: r.detail } : {}) });
          return r.value as ListenTimer;
        },
        list: (sessionKey, opts) => {
          const origin = agentOrigin(sessionKey, gw().agentOfSession(sessionKey));
          const r = gw().listen.listTimers(origin, {
            target: sessionKey,
            ...(opts?.includeEnded !== undefined ? { includeEnded: opts.includeEnded } : {}),
          });
          if (!r.ok) throw Object.assign(new Error(r.message), { code: r.code, ...(r.detail ? { detail: r.detail } : {}) });
          const streak = gw().listen.manager.getStreak(sessionKey);
          return {
            timers: r.value as ListenTimer[],
            streak: { count: streak.count, max: gw().listen.manager.limits.maxConsecutiveSelfWakes },
          };
        },
        cancel: async (sessionKey, timerId) => {
          const origin = agentOrigin(sessionKey, gw().agentOfSession(sessionKey));
          const r = await gw().listen.cancelTimer(origin, { timerId });
          if (!r.ok) throw Object.assign(new Error(r.message), { code: r.code, ...(r.detail ? { detail: r.detail } : {}) });
          return r.value as ListenTimer;
        },
        listAll: (_origin, filter) => gw().listAllTimersAndSchedules(filter),
        pause: async (origin, id, kind) => {
          const resolved = gw().resolveTimerOrScheduleKind(id, kind);
          if (resolved === 'timer') {
            const r = await gw().listen.pauseTimer(origin, { timerId: id });
            if (!r.ok) throw Object.assign(new Error(r.message), { code: r.code, ...(r.detail ? { detail: r.detail } : {}) });
            return { kind: 'timer', timer: r.value as ListenTimer };
          }
          const r = await gw().pauseSchedule(origin, id);
          if (!r.ok) throw Object.assign(new Error(r.message), { code: r.code });
          return { kind: 'schedule', schedule: r.schedule };
        },
        resume: async (origin, id, kind) => {
          const resolved = gw().resolveTimerOrScheduleKind(id, kind);
          if (resolved === 'timer') {
            const r = await gw().listen.resumeTimer(origin, { timerId: id });
            if (!r.ok) throw Object.assign(new Error(r.message), { code: r.code, ...(r.detail ? { detail: r.detail } : {}) });
            return { kind: 'timer', timer: r.value as ListenTimer };
          }
          const r = await gw().resumeSchedule(origin, id);
          if (!r.ok) throw Object.assign(new Error(r.message), { code: r.code });
          return { kind: 'schedule', schedule: r.schedule };
        },
        cancelAs: async (origin, id, kind) => {
          const resolved = gw().resolveTimerOrScheduleKind(id, kind);
          if (resolved === 'timer') {
            const r = await gw().listen.cancelTimer(origin, { timerId: id });
            if (!r.ok) throw Object.assign(new Error(r.message), { code: r.code, ...(r.detail ? { detail: r.detail } : {}) });
            return { kind: 'timer', timer: r.value as ListenTimer };
          }
          const r = await gw().removeSchedule(origin, id);
          if (!r.ok) throw Object.assign(new Error(r.message), { code: r.code });
          return { kind: 'schedule', scheduleId: id, removed: r.removed };
        },
        onChange: (origin, fn) => gw().onTimerChange(origin, fn),
      } satisfies KernelTimers,
      // Read-only two-slot keeper status and change notifications (`KernelContext.slots`, feature `host.slots`, TS-10).
      slots: {
        status: () => {
          const s = gw().currentSlotsStatus();
          return s ? structuredClone(s) : undefined;
        },
        onChange: (fn) => gw().onSlotsChange(fn),
      } satisfies KernelSlots,
      // Decision 6: the agent decides when a conversation moves to another topic (the handover is the kernel's, TP-1).
      rotateTopic: (key, turnId, a) => gw().handOverTurn(key, turnId, a.operationId, (turn) => gw().rotateTopic(key, turn, a)),
      switchTopic: (key, turnId, a) => gw().handOverTurn(key, turnId, a.operationId, (turn) => gw().switchTopicFor(key, turn, a.topicId)),
      // Decision 9: realtime voice on the session's harness, the media peer from a channel.
      joinLive: (key, turnId, a) => gw().joinLive(key, gw().runningTurn(key, turnId), a),
      sayLive: (key, text, a) => gw().sayLive(key, text, a),
      leaveLive: (key) => gw().leaveLive(key, 'left by the agent'),
      liveChannels: () => gw().liveChannels(),
      liveSessions: () => [...gw().lives.keys()],
      agentTools: (agent) => gw().agentTools(agent),
      agentNames: () => gw().chatAgents(),
      identify: (a) => gw().router.identify(a),
      setExtraIdentities: (owner, entries) => gw().setExtraIdentities(owner, entries),
      newTopic: (agent, conversation, title) => gw().router.newTopic(agent, conversation, title !== undefined ? { title } : {}, 'user').topic.id,
      conversationAgent: (conversation) => gw().router.conversationAgent(conversation),
      // The router refuses an unknown agent and a task agent: what `agents.names()` leaves out.
      setConversationAgent: (conversation, agent) => gw().router.setConversationAgent(conversation, agent),
      record: (e) => gw().router.record(e),
      hasLane: (key) => gw().lanes.has(key),
      provideAgent: (name, adapter) => gw().provideAgent(name, adapter),
      openLane: async (key, agent, opts) => {
        if (opts?.resume !== undefined) gw().moduleResume.set(key, opts.resume);
        if (opts?.cwd) gw().pinSessionCwd(key, opts.cwd);
        if (opts?.env) gw().setSessionEnv(key, opts.env);
        if (opts?.disallowedTools !== undefined) gw().setSessionDisallowedTools(key, opts.disallowedTools);
        if (opts?.allowedMcpTools !== undefined) gw().setSessionMcpTools(key, opts.allowedMcpTools);
        if (opts?.isolatedPosture !== undefined) gw().setSessionIsolatedPosture(key, opts.isolatedPosture);
        if (opts?.loopGuardExemptPrincipals !== undefined) gw().setSessionLoopGuardExempt(key, opts.loopGuardExemptPrincipals);
        if (opts?.reset && gw().placeRecord(key)?.pane) {
          const ownerOrigin: Origin = {
            kind: 'human',
            principal: { id: 'local', labels: [OWNER_LABEL] },
            evidence: 'device_only',
            via: 'kernel',
            adapter: 'kernel',
          };
          let timer: ReturnType<typeof setTimeout> | undefined;
          try {
            const closeP = gw()
              .closeSession(key, { why: 'close', skipTokenRevoke: true }, ownerOrigin)
              .catch((e) => {
                gw().log('warn', `${key}: closing pane tab on reset failed: ${(e as Error).message}`);
                return undefined;
              });
            await Promise.race([
              closeP,
              new Promise<void>((resolve) => {
                timer = setTimeout(resolve, 5_000);
                timer.unref?.();
              }),
            ]);
          } finally {
            if (timer !== undefined) clearTimeout(timer);
          }
          // Revoke old tokens synchronously before reopening so a timed-out close never revokes a newly minted token.
          gw().sessionTokens.revokeSession(key);
        }
        const existing = gw().lanes.get(key);
        if (existing) {
          if (opts?.reset) {
            await gw().closeLane(key, existing, 'reset');
          } else {
            const nextFp = gw().moduleLaneFingerprint(key);
            if (gw().laneModuleFingerprint.get(key) !== nextFp) {
              const snap = gw().hub.snapshot(key);
              if (!snap.turn && snap.pendingRequests.length === 0 && snap.queued.length === 0) {
                await gw().closeLane(key, existing, 'module options updated');
              }
            }
          }
        }
        const lane = await gw().laneAfterClose(key, agent);
        if (opts?.eager) {
          const workerPid = await lane.openHarness();
          return workerPid !== undefined ? { workerPid } : {};
        }
        const workerPid = lane.workerPid();
        return workerPid !== undefined ? { workerPid } : {};
      },
      laneWorkerPid: (key) => gw().lanes.get(key)?.workerPid(),
      closeLane: async (key, reason) => {
        const existing = gw().lanes.get(key);
        if (existing) await gw().closeLane(key, existing, reason ?? 'closed');
      },
      setSessionInstructions: async (key, instructions) => gw().setSessionInstructions(key, instructions),
      command: (cmd, origin) => gw().command(cmd, origin),
      laneInput: async (key, input, mode) => {
        const lane = gw().lanes.get(key) ?? (await gw().laneAfterClose(key));
        return lane.command({ type: 'input', sessionKey: key, input, mode });
      },
      laneWithdraw: async (key, inputIds, principal, kind = 'peer') => {
        // No lane open: nothing is queued.
        const lane = gw().lanes.get(key);
        if (!lane) return [];
        const ids = new Set(inputIds);
        const taken = await lane.take((i) => ids.has(i.inputId) && i.origin.kind === kind && i.origin.principal?.id === principal, 'withdrawn');
        return taken.map((i) => i.inputId);
      },
      laneHarness: (key, module) => gw().laneHarness(key, module),
      sessionRun: (key) => gw().sessionRun(key),
      setSessionRun: (key, o, by) => gw().setRunOverride(key, o, by),
      sessionConfig: (key) => gw().sessionConfig(key),
      changeSessionConfig: (key, set, origin) => gw().runConfigChange(key, set, origin, { lenient: set.lenient === true }) as ReturnType<KernelBackend['changeSessionConfig']>,
      presets: () => gw().presetViews(),
      offering: (cap) => gw().offering(cap),
      channelFor: (route) => gw().channelFor(route)?.adapter,
      resolveRoute: (route) => {
        const ch = gw().channelFor(route);
        return ch ? { ok: true, route: { ...route, account: ch.account } } : { ok: false, message: gw().noChannelMessage(route) };
      },
      send: async (route, msg, a) => {
        const ch = gw().channelFor(route);
        if (!ch) return undefined;
        // Who it is sent for, while it runs: the outbox takes it into the in-flight mark (EX-8).
        if (a.external) gw().externalSends.set(a.operationId, a.external);
        // U20: what it is. A client's message (`tool`): an outbound.scoped host checks it where its scope is.
        // Any other module send is the daemon's own notice (no agent wrote it): never an exit check.
        const kind = a.external ? { kind: 'tool' as const } : { kind: 'notice' as const, exitChecked: true };
        let rec: DeliveryRecord;
        try {
          rec = await gw().outbox.send(ch.adapter, { operationId: a.operationId, sessionKey: a.sessionKey, route, msg, ...(a.turnId !== undefined ? { turnId: a.turnId } : {}), ...kind });
        } finally {
          if (a.external) gw().externalSends.delete(a.operationId);
        }
        return sendResult(rec);
      },
      settled: (operationId) => {
        const rec = gw().outbox.get(operationId);
        return rec ? { ...sendResult(rec), route: rec.route } : undefined;
      },
      outbound: (from, to, content) => gw().externalOutbound(from, to, content),
      hold: (route, a) => {
        // Who it was for, as for a send (EX-8): the settlement's outbound record names them.
        if (a.external) gw().externalSends.set(a.operationId, a.external);
        try {
          return sendResult(gw().outbox.hold({ operationId: a.operationId, sessionKey: a.sessionKey, route, ...(a.external ? { kind: 'tool' as const } : { kind: 'notice' as const }) }, a.reason));
        } finally {
          if (a.external) gw().externalSends.delete(a.operationId);
        }
      },
      owner: () => {
        const p = gw().config.policy;
        return { principals: gw().configuredOwnerPrincipals(), ...(p.ownerSessionKey !== undefined ? { sessionKey: p.ownerSessionKey } : {}) };
      },
      allOwners: () => gw().ownerPrincipals(),
      ownerRoute: () => gw().ownerRoute(),
      redispatch: async (item, o) => {
        const r = await gw().ingress.redispatch(item, { by: o.by, ...(o.session !== undefined ? { session: o.session } : {}), ...(o.agent !== undefined ? { agent: o.agent } : {}), ...(o.on !== undefined ? { on: o.on } : {}) });
        if (!r.ok) return { ok: false, code: r.code, message: r.message };
        if (r.outcome.result?.ok === false) return { ok: false, code: 'refused', message: r.outcome.result.reason };
        return { ok: true, sessionKey: r.delivery.sessionKey, inputId: r.inputId };
      },
      causeOf: (key, turnId) => gw().turnCause(key, turnId),
      explain: (id, chain) => gw().explain(id, chain),
      hostConnected: () => gw().router.hostConnected,
      hostAnswers: (hook) => gw().host.answers(hook as CalloutHook),
      hostHeldBy: (hook) => (hook === 'outbound' ? gw().host.outboundHeldBy() : gw().host.externalHeldBy()),
      hostExternal: (args) => gw().host.externalCallout(args),
      // SE-5: a backend's key is a credential of the daemon too, never an external client's token.
      isHostToken: (token) => token === gw().token || gw().backends.has(token),
      agentRpc: (req) =>
        gw().handleSessionRpc(
          {
            ...(req.token !== undefined ? { token: req.token } : {}),
            ...(req.as !== undefined ? { as: req.as } : {}),
          },
          req.op,
          req.body,
          {
            machineId: req.machineId,
            ...(req.signal ? { signal: req.signal } : {}),
          },
        ),
      mintSessionToken: (args) =>
        gw().sessionTokens.mint({
          hostId: args.hostId,
          sessionKey: args.sessionKey,
          agent: args.agent ?? gw().agentOfSession(args.sessionKey) ?? '',
          machineId: args.machineId,
          bid: args.bid,
          ...(args.esid !== undefined ? { esid: args.esid } : {}),
        }),
      bindSessionTokenEsid: (tokenHash, esid) => gw().sessionTokens.bindEsid(tokenHash, esid),
      hasActiveSessionToken: (sessionKey, bid) => gw().sessionTokens.hasActiveForBinding(sessionKey, bid),
      revokeMachineTokens: (machineId) => {
        gw().sessionTokens.revokeMachine(machineId);
      },
      revokeBindingTokens: (bid) => {
        gw().sessionTokens.revokeBinding(bid);
      },
      retryDeferredListen: () => gw().listen.manager.retryDeferred(),
      reopenDrivenPane: (sessionKey) => gw().reopenDrivenPane(sessionKey),
      ...(http ? { http } : {}),
      ...(release ? { release } : {}),
    };
  }

  /** The operator's token file (read, or created), else a fresh token for this start only. */
  private hostToken(file: string | undefined): string {
    if (file === undefined) return randomBytes(32).toString('hex');
    // `<socket>.token` is the daemon's copy, rewritten at listen and removed at stop: never the operator's file.
    if (resolvePath(file) === resolvePath(tokenPath(this.o.config.socketPath))) throw new TokenError(`token file ${file} is the daemon's own copy next to the socket (${tokenPath(this.o.config.socketPath)}); choose another path`);
    const r = loadOrCreateTokenFile(file);
    this.log('info', r.created ? `host token generated and written to ${file}` : `host token read from ${file}`);
    return r.token;
  }

  static async start(o: GatewayOptions): Promise<Gateway> {
    // Before anything runs: the kernel has no console of its own (the composition root gives `@agents-io/console`'s).
    if (o.console && !o.consoleFactory) throw new ConfigError('console: the console API needs a console implementation (GatewayOptions.consoleFactory: @agents-io/console\'s consoleFactory); this gateway has none');
    // Module lifecycle step 2 (step 1 ran in loadConfig): set up before the gateway builds its
    // ingress, so their tools and commands are assembled with the kernel's. Their kernel context is
    // late-bound: it works once the gateway exists.
    const registry = o.moduleRegistry ?? NO_REGISTRIES.moduleRegistry;
    // A `modules` entry's module runs only when it was imported before the config was resolved, into the registry given here.
    for (const [i, e] of (o.config.moduleEntries ?? []).entries()) {
      if (!registry.fromEntry(e))
        throw new ConfigError(`modules[${i}] (module ${e.module}) is not loaded: import the config's modules before resolving it (loadConfigModules, as aio serve does) and give loadConfig and Gateway.start the registries it returns`);
    }
    const defaults = o.config.modules === undefined ? builtinDefaults(registry) : undefined;
    const modules = new ModuleHost({
      registry,
      resolved: o.config.modules,
      config: o.config,
      ...(defaults ? { defaults } : {}),
      // An old on/off field written since the config resolved (`Config.policy.strangers`): the module as that value in a file makes it.
      switched: (id, file) => resolveModules(file, new ModuleRegistry([registry.get(id)!]), {}, (p) => resolvePath(p))[0]!,
      log: o.logger ?? defaultLog,
    });
    const ref: { gw?: Gateway } = {};
    const backend = Gateway.kernelBackend(ref, o.logger ?? defaultLog, o.http, o.release);
    // TS-1: acquire the kernel-reclaimed data-dir lock before modules.setup() and new Gateway()
    // open SQLite RW; release on any setup or construction failure. Skipped in `restoreOnly`
    // preflight (runs against an isolated private snapshot copy and never locks live state).
    const hostLock = !o.restoreOnly && !o.log && o.config.logPath !== ':memory:' ? await HostLock.acquire(o.config.logPath) : undefined;
    let gw: Gateway;
    try {
      await modules.setup((id, ownerBy, builtin) => kernelContext(id, backend, ownerBy, builtin));
      gw = new Gateway(o, modules, hostLock);
    } catch (e) {
      await hostLock?.release().catch(() => undefined);
      throw e;
    }
    ref.gw = gw;
    try {
      // The modules' identities (the stranger approval's guests) before any input is identified.
      modules.identities((id, entries) => gw.setExtraIdentities(`module:${id}`, entries));
      if (!o.restoreOnly) gw.sweepSessionFiles('start');
      await gw.loadHarnessModules();
      if (!o.restoreOnly) await gw.probeHarnesses();
      gw.harness();
      if (!o.restoreOnly && gw.mcp) {
        const url = await gw.mcp.listen();
        gw.log('info', `host MCP output tools on ${url}`);
      }
      // Step 1: gate inbound traffic until recovery completes (retryable per IN-7).
      gw.refusingInboundReason = GATEWAY_STARTING;
      gw.refusingInbound = true;
      // Step 2: settle dangling runs/dispatches, bring waits/watches/config schedules online.
      if (o.restoreOnly) gw.watches.stop();
      else gw.watches.start();
      gw.runs.settleAllDangling();
      // Settle any pre-turn.started dangling run dispatches left active by a crashed daemon.
      gw.dispatches.settleDanglingRuns();
      // Fold existing duplicate owner feed rows before waits/deliverer start (silent, no re-notification).
      const folded = gw.waits.foldOwners();
      if (folded.folded > 0 || folded.rehomed > 0) {
        gw.log('info', `folded owner notices at start: ${folded.folded} duplicate row(s) removed, ${folded.rehomed} row(s) rehomed`);
      }
      // After the dangling runs are settled: every active wait is told what its child did meanwhile (WN-2).
      if (!o.restoreOnly) gw.waits.start();
      gw.repairDrivenAgentPins();
      gw.healObservedAgents();
      // Synthetic uncaught-restore-step fault hook (AIO_TEST_HOOKS=1 only) for testing preflight refusal.
      if (o.testHooks && process.env.AIO_TEST_FATAL_RESTORE_STEP) {
        throw new Error(process.env.AIO_TEST_FATAL_RESTORE_STEP);
      }
      await gw.loadConfigWatches();
      gw.loadConfigSchedules();
      if (!o.restoreOnly) {
        // Step 3: channels initialize for outbound use while inbound remains gated (IN-7).
        await gw.startChannels();
        // Step 4: sends an earlier process left in flight: replay once when safe (`outboundDedup` / `edit`),
        // else settle `unknown` and emit a `delivery_uncertain` owner notice (DL-1, DL-2).
        await gw.recoverOutbox();
        // Step 5 (PB-8): queue entries a previous process held back for a backend deliver in flight: that deliver is settled now, one way or the other.
        const left = gw.ingress.resolveDeferred();
        if (left.dropped + left.queued) gw.log('info', `${left.dropped + left.queued} queue entr${left.dropped + left.queued === 1 ? 'y' : 'ies'} held back for a backend deliver when the previous daemon stopped: ${left.queued} queued, ${left.dropped} dropped as the backend's own echo`);
        // Step 6: seed Hub.where from durable snapshots, adopt or settle running turns and open
        // requests (gated by adoptionBarrier), then restore queued inputs (RS-6, RS-7).
        // Reconcile any prior in-flight `'sending'` feed receipts right after outbox recovery so
        // confirmed hydrated requests can commit overdue IO rule steps atomically during adoption.
        gw.feedDeliverer.markChannelsReady();
      }
      gw.ioRuleEngine.cleanupAfterRestart();
      gw.hub.rebuildIndex({ log: (level, msg) => gw.log(level, msg), onFailure: (f) => gw.recordRestoreFailure(f) });
      await gw.adoptRunningTurns();
      if (!o.restoreOnly) {
        await gw.ioRuleEngine.passOnAllPendingAgent('host_restarted');
        // Step 7: reconcile feed deliveries.
        gw.feedDeliverer.start();
      }
      for (const dep of gw.o.config.legacyRuleDeprecations ?? []) {
        gw.log('warn', `config: ${dep}`);
      }
      if (gw.o.config.policy.agentOwner && !gw.hasOwnerReach()) {
        gw.log(
          'warn',
          'policy.agentOwner is true, but no active owner reach path (rules[] channel/agent/inbox step or legacy feed/appointments) is reachable; non-owner requests will be denied',
        );
      }
      if (o.restoreOnly) {
        gw.settleObservedLeftoverInputs();
        gw.reopenPaneSessions();
        return gw;
      }
      // Step 8: recovery complete; release inbound traffic.
      gw.refusingInbound = false;
      // Step 9: local socket, console, modules, observed leftover cleanup, catalog & panes.
      if (o.listen !== false) {
        gw.server = new LocalServer(gw, o.config.socketPath);
        await gw.server.listen();
        // This daemon holds the socket: the data directory is its own, every other process's session files are stale.
        gw.sweepSessionFiles('listening');
        // The socket directory is private (0700) by now; the token file is 0600 in it.
        gw.tokenFile = tokenPath(o.config.socketPath);
        writeTokenFile(gw.tokenFile, gw.token);
      }
      if (o.console) await gw.startConsole(o.consoleFactory!);
      // Step 3: after the channels, the local socket and the console (the external MCP endpoint last).
      await gw.modules.start();
      gw.settleObservedLeftoverInputs();
      // Feature `session.context.limit` (SI-8): warm the local model catalog non-blocking on startup so `sessions` carries catalog windows before any `session.info` call.
      void gw.warmCatalog(LOCAL_MACHINE);
      // Feature `session.pane` (session-placement §5.6 step 1c): pane sessions follow their terminal UIs again (after the modules: their executors').
      gw.reopenPaneSessions();
      // Step 10: timers, wakes, and schedules fire only once queues, channels, and modules are ready.
      gw.listen.start();
      // Schedules fire once what they send through runs: the channels, and the modules that send a
      // client's schedule as that client (SC-1: a firing that found none would be over, failed).
      gw.schedules.start();
      // Follow on-disk config & env file changes when `console.liveChannels` is on (CF-2).
      // Tenants are excluded because `Tenants` forces `liveChannels: true` internally for `tenant.apply`.
      if (gw.configStore && gw.o.config.console.liveChannels && !gw.o.config.tenant) {
        gw.configWatcher = new ConfigFileWatcher({
          configPath: gw.configStore.path,
          ...(gw.o.config.source?.envFile ? { envFile: gw.o.config.source.envFile } : {}),
          ...(gw.o.config.tenant ? { pinnedEnv: true } : {}),
          ...(o.configWatchDebounceMs !== undefined ? { debounceMs: o.configWatchDebounceMs } : {}),
          onChange: () => {
            if (!gw.stopped) void gw.applyChannels();
          },
          log: (level, msg) => gw.log(level, msg),
        });
        gw.configWatcher.start();
      }
    } catch (e) {
      await gw.stop().catch(() => undefined);
      throw e;
    }
    return gw;
  }

  get config(): Config {
    return this.o.config;
  }

  /** Authoritative `min_reader_version` from `aio_schema_meta` (TS-7). */
  get dbMinReaderVersion(): number {
    return this.hub.log instanceof SqliteSessionLog ? this.hub.log.getSchemaMeta().minReaderVersion : MIN_READER_VERSION;
  }

  /** All RS-10 restore failures observed during startup (both session and non-session items). */
  get startupRestoreFailures(): readonly RestoreFailure[] {
    return this.allRestoreFailures;
  }

  /** SQLite schema version and migration telemetry captured when the session log opened. */
  get startupSchemaInfo():
    | {
        before: { schemaVersion: number; minReaderVersion: number };
        after: { schemaVersion: number; minReaderVersion: number };
        migrated: boolean;
        migrationMs: number;
      }
    | undefined {
    if (!(this.hub.log instanceof SqliteSessionLog)) return undefined;
    const after = this.hub.log.getSchemaMeta();
    return {
      before: this.hub.log.schemaBefore,
      after: { schemaVersion: after.schemaVersion, minReaderVersion: after.minReaderVersion },
      migrated: this.hub.log.schemaMigrated,
      migrationMs: this.hub.log.schemaMigrationMs,
    };
  }

  private emitTimerChange(ev: TimerChangeEvent): void {
    if (this.stopped) return;
    this.host.timersChanged(ev);
    if (this.timerChangeSubs.size === 0) return;
    for (const fn of [...this.timerChangeSubs]) {
      try {
        fn(structuredClone(ev));
      } catch {
        // subscriber failure must not break timer/schedule state progression or other listeners
      }
    }
  }

  /** Subscribe to post-commit timer and schedule lifecycle changes (`KernelContext.timers.onChange`). */
  onTimerChange(origin: Origin, fn: (ev: TimerChangeEvent) => void): () => void {
    if (
      isBackendOrigin(origin) ||
      (origin as { kind?: string }).kind === 'backend' ||
      origin.kind === 'agent' ||
      origin.kind === 'peer' ||
      !this.ownerOrHost(origin, this.ownerPrincipals())
    ) {
      return () => undefined;
    }
    this.timerChangeSubs.add(fn);
    return () => {
      this.timerChangeSubs.delete(fn);
    };
  }

  private currentSlotsStatus(): HostSlotsStatus | undefined {
    return this.latestSlotsStatus ?? this.o.slotsStatus?.();
  }

  /** Subscribe to keeper slot status transitions (`KernelContext.slots.onChange`, TS-10). */
  onSlotsChange(fn: (status: HostSlotsStatus) => void): () => void {
    this.slotChangeSubs.add(fn);
    return () => {
      this.slotChangeSubs.delete(fn);
    };
  }

  /** Latest config-file follow / live-apply status (when `console.liveChannels` is on). */
  get configFollowStatus(): ConfigFollowStatus | undefined {
    return this.configFollow ? structuredClone(this.configFollow) : undefined;
  }

  /** Subscribe to config-file follow / live-apply status updates (e.g. keeper IPC notifications). */
  onConfigFollowChange(fn: (status: ConfigFollowStatus) => void): () => void {
    this.configFollowSubs.add(fn);
    return () => {
      this.configFollowSubs.delete(fn);
    };
  }

  private setConfigFollow(status: ConfigFollowStatus): void {
    const copy = structuredClone(status);
    this.configFollow = copy;
    if (this.configFollowSubs.size === 0) return;
    for (const fn of [...this.configFollowSubs]) {
      try {
        fn(structuredClone(copy));
      } catch {
        // subscriber failure must not break config reload
      }
    }
  }

  /** Push a fresh keeper slot status snapshot (TS-10) to `AdminStatus.slots`, `host.slots.status`, `KernelContext.slots.onChange`, and opted-in host connections. */
  updateSlotsStatus(status: HostSlotsStatus): void {
    const copy = structuredClone(status);
    this.latestSlotsStatus = copy;
    this.host.slotsChanged(copy);
    if (this.slotChangeSubs.size === 0) return;
    for (const fn of [...this.slotChangeSubs]) {
      try {
        fn(structuredClone(copy));
      } catch {
        // subscriber failure must not break slot status updates or other listeners
      }
    }
  }

  /**
   * Liveness and readiness probe for two-slot probation and steady-state monitoring (TS-6).
   * Measures event-loop lag, checks SQLite readability, verifies core listener state, and reports
   * per-channel live connectivity and module replay progress.
   */
  async healthProbe(opts?: { skipDelaySample?: boolean }): Promise<GatewayHealthProbe> {
    let eventLoopLagMs = 0;
    if (!opts?.skipDelaySample) {
      const t0 = performance.now();
      await new Promise<void>((r) => setTimeout(r, 0));
      eventLoopLagMs = Math.max(0, Math.round(performance.now() - t0));
    }
    const eldMaxMs = Math.max(0, Math.round(this.eld.max / 1e6));
    const maxEventLoopDelayMs = Math.max(eventLoopLagMs, Number.isFinite(eldMaxMs) ? eldMaxMs : 0);
    this.eld.reset();

    let sqliteOk = true;
    let sqliteErr: string | undefined;
    if (this.hub.log instanceof SqliteSessionLog) {
      try {
        this.hub.log.db.prepare('SELECT 1').get();
      } catch (err) {
        sqliteOk = false;
        sqliteErr = (err as Error).message;
      }
    }

    const channels: GatewayChannelHealth[] = this.channels.map((ch) => {
      const tracksState = ch.reported === true || ch.reportsState === true;
      const connected = tracksState ? ch.connected && !ch.ended : ch.state === 'running' && !ch.ended;
      const disconnectedSince = connected ? undefined : (ch.disconnectedSince ?? ch.startedAt);
      return {
        id: ch.adapter.id,
        account: ch.account,
        state: ch.state,
        connected,
        ...(disconnectedSince !== undefined ? { disconnectedSince } : {}),
        ...(ch.error !== undefined ? { error: ch.error } : {}),
      };
    });

    const channelsFailed = this.channels.filter((ch) => ch.state === 'failed' && ch.ended === true).length;
    const channelsDisconnected = channels.filter((ch) => ch.state !== 'stopped' && !ch.connected).length;
    const channelsTotal = channels.length;

    let ok = true;
    let reason: string | undefined;
    if (this.stopped) {
      ok = false;
      reason = 'gateway stopped';
    } else if (!sqliteOk) {
      ok = false;
      reason = `sqlite probe failed: ${sqliteErr ?? 'unknown error'}`;
    } else if (this.o.listen !== false && this.server && !this.server.listening) {
      ok = false;
      reason = 'local server is not listening';
    } else if (channelsFailed > 0) {
      ok = false;
      reason = `${channelsFailed} channel(s) failed`;
    }

    const replay = this.modules.replayProgress();

    return {
      ok,
      ...(reason !== undefined ? { reason } : {}),
      eventLoopLagMs,
      maxEventLoopDelayMs,
      ...(replay !== undefined ? { replay } : {}),
      sqliteOk,
      channelsFailed,
      channelsDisconnected,
      channelsTotal,
      channels,
      ...(this.configFollow !== undefined ? { configFollow: structuredClone(this.configFollow) } : {}),
    };
  }

  /**
   * Run online `VACUUM INTO` backups (`0700` directory, `0600` files) of `log.sqlite` and any
   * present per-channel SQLite databases (`webhooks.sqlite`, `persona-webhooks.sqlite`,
   * `provider.db` under `<dataDir>/channels/`) into `destDir` (TS-7).
   */
  backupTo(destDir: string): string[] {
    if (typeof destDir !== 'string' || destDir.trim().length === 0) {
      throw new RangeError('backup destination directory must be a non-empty string');
    }
    if (destDir.includes('\0')) {
      throw new RangeError('backup destination directory must not contain NUL bytes');
    }
    const root = resolvePath(destDir);
    mkdirSync(root, { recursive: true, mode: 0o700 });
    try {
      chmodSync(root, 0o700);
    } catch {
      // ignore chmod failure on non-owned root
    }
    const files: string[] = [];
    if (this.hub.log instanceof SqliteSessionLog) {
      const logDest = join(root, 'log.sqlite');
      this.hub.log.backupTo(logDest);
      files.push(logDest);
    }
    const channelsDir = join(this.o.config.dataDir, 'channels');
    if (existsSync(channelsDir)) {
      const channelDbNames = ['webhooks.sqlite', 'persona-webhooks.sqlite', 'provider.db'] as const;
      for (const entry of readdirSync(channelsDir, { withFileTypes: true })) {
        if (!entry.isDirectory()) continue;
        for (const dbName of channelDbNames) {
          const srcPath = join(channelsDir, entry.name, dbName);
          if (!existsSync(srcPath)) continue;
          const target = join(root, 'channels', entry.name, dbName);
          backupStandaloneSqlite(srcPath, target);
          files.push(target);
        }
      }
    }
    return files;
  }

  /**
   * The console API. A port that is taken is logged, not fatal: the daemon's
   * channels and sockets keep working without it.
   */
  private async startConsole(factory: ConsoleFactory): Promise<void> {
    const c = this.o.config;
    const tc = this.o.tenantConsole;
    // Non-local tenants on a shared host never bind a standalone console listener (TN-3).
    if (this.o.http?.nonLocal && !tc) return;
    const consoleConfig: ConsoleConfig = tc ? { ...tc, liveChannels: c.console.liveChannels } : c.console;
    const routes = this.mountAdmin();
    const server = factory.server({
      config: consoleConfig,
      host: {
        local: this,
        token: this.token,
        backendOf: (token) => {
          const b = this.backends.verify(token);
          return b ? { id: b.id, access: b.access } : undefined;
        },
        clientOf: (token) => this.clientKeys.verify(token),
        reserveClientConnection: (id) => this.clientKeyLimiter.reserveConnection(id),
        attachClientPeer: (peer, info) => this.clientKeyLimiter.attachPeer(peer, info),
        status: () => this.adminStatus(),
        queue: () => this.adminQueue(),
        backends: { list: () => this.backendsList(), key: (id, op, access) => this.backendKey(id, op, access), forget: (id) => this.backendForget(id) },
        clients: { list: () => this.clientsList(), key: (id, op, opts) => this.clientKey(id, op, opts) },
        sessions: () => this.adminSessions(),
        explain: (id) => this.router.explain(id),
        scopes: {
          list: () => ({ scopes: this.listAgentScopes() }),
          channels: (scope) => {
            const channels = this.agentInboundChannels(scope);
            return channels ? { scope, channels } : undefined;
          },
        },
        consoleOrigin: (key) => this.consoleOrigin(key),
        ...(this.configStore ? { configStore: this.configStore } : {}),
        routes,
        ...(this.configStore && consoleConfig.liveChannels ? { applyChannels: () => this.applyChannels() } : {}),
      },
      log: (level, msg) => this.log(level, msg),
      ...(this.o.http && (tc || this.o.http.nonLocal) ? { http: this.o.http } : {}),
    });
    // A file left by a daemon that died must not point `aio console-link` at whoever holds that port now.
    const urlFile = consoleUrlPath(c.socketPath);
    if (this.tokenFile) rmSync(urlFile, { force: true });
    try {
      await server.listen();
    } catch (e) {
      this.log('error', `console API not started: cannot listen on ${consoleConfig.host}:${consoleConfig.port}: ${(e as Error).message}`);
      this.closeAdmin();
      return;
    }
    this.console = server;
    this.log('info', `console API on ${server.url}`);
    if (this.tokenFile) {
      // Next to the token file (same private directory), so `aio console-link` finds the port.
      this.consoleFile = urlFile;
      writeTokenFile(this.consoleFile, server.url);
    }
  }

  /**
   * Mount what the channel types and harness kinds add to the console (`ChannelModule.admin`,
   * `HarnessModule.admin`, in the order `adminContributions` lists them: the channel types', then
   * the harness kinds', each in registration order): each contribution gets a context of its own
   * (its console settings, the private work directory `<dataDir>/provision`, the config file when
   * the daemon has one) for its `mount` and every call of its routes. A `mount` that throws fails the start.
   */
  private mountAdmin(): ContributedRoute[] {
    const c = this.o.config;
    const contributions = adminContributions(this.harnessRegistry, this.channelRegistry);
    const dir = join(c.dataDir, 'provision');
    if (contributions.some(({ admin }) => admin.mount)) privateDir(dir, (msg) => this.log('warn', msg));
    const routes: ContributedRoute[] = [];
    for (const contribution of contributions) {
      const { admin } = contribution;
      const ctx: AdminContext = {
        console: consoleSettings(c.console, admin.console),
        dir,
        log: (level, msg, data) => this.log(level, msg, data),
        env: this.adminEnv(),
        ...(this.configStore ? { config: this.configStore } : {}),
        ...(this.configStore && c.console.liveChannels ? { applyChannels: () => this.applyChannels() } : {}),
      };
      const mounted = admin.mount?.(ctx);
      if (mounted) this.adminMounts.push({ who: `${contribution.owner} ${contribution.name}`, ...(mounted.close ? { close: () => mounted.close!() } : {}) });
      for (const route of admin.routes ?? []) routes.push({ route, ctx });
    }
    // The feature modules that are on (`ModuleManifest.admin`: routes only), claimed against the
    // others; each handler gets the module's own kernel context, so it acts on the running module.
    const features = this.modules.adminContributions();
    if (features.length) {
      const claims = new AdminClaims();
      for (const c of contributions) claims.claim(c, c.admin);
      for (const f of features) {
        claims.claim({ owner: 'feature module', name: f.id }, f.admin);
        const ctx: AdminContext = { console: {}, dir, log: (level, msg, data) => this.log(level, msg, data), env: this.adminEnv(), kernel: f.kernel };
        for (const route of f.admin.routes ?? []) routes.push({ route, ctx });
      }
    }
    return routes;
  }

  /**
   * What admin contributions and provisioning children get as the deployment's environment:
   * `consoleEnv`, else the process's; for a tenant not in `tenants.local` never the process's
   * (it holds the operator's secrets, TN-3), only the tenant's own env file.
   */
  private adminEnv(): NodeJS.ProcessEnv {
    if (this.o.consoleEnv) return this.o.consoleEnv;
    const c = this.o.config;
    if (c.tenant === undefined || c.tenant.local) return process.env;
    return tenantEnv(c.source?.envFile);
  }

  /** End what `mountAdmin` mounted (the console is gone). */
  private closeAdmin(): void {
    for (const m of this.adminMounts.splice(0)) {
      try {
        m.close?.();
      } catch (e) {
        this.log('warn', `${m.who}: closing its console part failed: ${(e as Error).message}`);
      }
    }
  }

  /**
   * The outbound check of an external client's send (DL-6; the external MCP module asks it as
   * `KernelContext.outbound`): a host that declared `outbound` decides, and while it is away
   * nothing goes (an external send is never a turn's own reply route); an embedder's own
   * `Policy.outbound` decides; otherwise the client's send scope, checked before, is the local
   * allowance (what preregistered routes are for a turn).
   */
  private async externalOutbound(from: TurnContext, to: ReplyRoute, content?: RenderedMessage): Promise<'allow' | 'deny' | { hold: true; reason?: string }> {
    const held = this.host.outboundHeldBy();
    if (held !== undefined) {
      this.log('warn', `host ${held} decides outbound and is not connected: external send to ${routeKey(to)} denied`);
      return 'deny';
    }
    // U20: an `outbound` + `outbound.content` host sees what the client sends (`kind: tool`) and may hold it.
    if (this.host.answersContent() && content !== undefined) {
      try {
        const v = await this.host.outboundContentCallout({ from, to, kind: 'tool', content });
        return v.verdict === 'hold' ? { hold: true, ...(v.reason !== undefined ? { reason: v.reason } : {}) } : v.verdict;
      } catch (e) {
        this.log('warn', `host outbound callout to ${routeKey(to)} failed (${(e as Error).message}); denied`);
        return 'deny';
      }
    }
    if (this.host.answers('outbound')) {
      try {
        return await this.host.outboundCallout(from, to);
      } catch (e) {
        this.log('warn', `host outbound callout to ${routeKey(to)} failed (${(e as Error).message}); denied`);
        return 'deny';
      }
    }
    if (this.o.policy?.outbound) return this.o.policy.outbound({ from, to });
    return 'allow';
  }

  /** Origin of a console connection's client frames: the local principal, via the console. */
  consoleOrigin(sessionKey: string): Origin {
    return { ...this.localOrigin(sessionKey), via: 'console', adapter: 'console' };
  }

  /** `GET /api/status`. */
  adminStatus(): AdminStatus {
    const c = this.o.config;
    const h = this.host.info();
    const st = this.router.hostTable();
    const sessions = this.sessions();
    // The modules' entries, and the external MCP endpoint's block where it always was (`ModuleFields.status`).
    const modules = this.modules.report();
    const slots = this.currentSlotsStatus();
    return {
      version: DAEMON_VERSION,
      protocol: PROTOCOL_VERSION,
      pid: process.pid,
      startedAt: this.startedAt,
      now: Date.now(),
      dataDir: c.dataDir,
      socket: c.socketPath,
      ...(c.source ? { configPath: c.source.path } : {}),
      host: {
        connected: this.router.hostConnected,
        ...(h ? { name: h.name, callouts: h.callouts, ...(h.consumer !== undefined ? { consumer: h.consumer } : {}) } : {}),
        ...(st ? { table: { version: st.table.version, active: st.active, ...(st.suspended ? { suspended: st.suspended } : {}) } } : {}),
      },
      channels: this.channels.map((ch) => ({ id: ch.adapter.id, account: ch.account, state: ch.state, ...(ch.error ? { error: ch.error } : {}), ...(ch.rejected ? { rejected: ch.rejected } : {}), ...(ch.evidenceCapped ? { evidenceCapped: ch.evidenceCapped } : {}) })),
      agents: Object.values(c.agents).map((a) => ({
        name: a.name,
        harness: a.harness,
        mode: a.mode,
        ...(a.preset !== undefined ? { preset: a.preset } : {}),
        ...(a.model !== undefined ? { model: a.model } : {}),
        ...(a.effort !== undefined ? { effort: a.effort } : {}),
        ...(a.profile !== undefined ? { profile: a.profile } : {}),
        ...(a.cwd !== undefined ? { cwd: a.cwd } : {}),
        ...(a.name === c.defaultAgent ? { default: true } : {}),
      })),
      sessions: { total: sessions.length, live: sessions.filter((s) => s.live).length, running: sessions.filter((s) => s.turnId !== undefined).length },
      runs: { running: this.runs.running() },
      queue: { head: this.hostQueue.head() },
      loopGuard: this.loopGuardStats(),
      ...(modules.fields as Partial<AdminStatus>),
      modules: modules.modules,
      ...(slots !== undefined ? { slots } : {}),
      ...(this.configFollow !== undefined ? { configFollow: structuredClone(this.configFollow) } : {}),
    };
  }

  /** Loop guard mode and observe-mode counters for this gateway. */
  loopGuardStats(): LoopGuardStats {
    return {
      mode: this.o.config.policy.loopGuard.mode ?? 'enforce',
      observed: { ...this.loopGuardObserved },
    };
  }

  /** `GET /api/queue`: per consumer, without registering anyone. */
  adminQueue(): AdminQueue {
    const h = this.host.info();
    return {
      head: this.hostQueue.head(),
      consumers: this.hostQueue.consumers().map((x) => {
        // A backend's consumer counts its own items; the others count the items routed to no backend.
        const p = this.hostQueue.pending(x.acked, x.target);
        return { consumer: x.name, ...(x.target !== undefined ? { backend: x.target } : {}), acked: x.acked, pending: p.count, push: h?.consumer === x.name || (x.target !== undefined && this.host.backendPushing(x.target)), ...(p.oldestAt !== undefined ? { oldestPendingAt: p.oldestAt } : {}) };
      }),
    };
  }

  /**
   * `backends.list` / `GET /api/backends`: the configured backends, then the ids that left the config
   * but still have a consumer (items, a cursor, grants kept under the id, PB-2). Registers nobody.
   */
  /** Read-only operational overview for management UIs (`overview.read`): never includes secret values. */
  overviewRead(): OverviewReadResult {
    const scopes = this.listAgentScopes();
    const agents = scopes.map((scope) => ({
      scope,
      channels: this.agentInboundChannels(scope.id) ?? [],
    }));
    const rawBackends = this.backendsList().backends;
    const backends = rawBackends.map((b) => {
      const keys: Array<{ id: string; level: 'readwrite' | 'read'; connections: number; createdAt?: number }> = [];
      if (b.key) {
        keys.push({
          id: b.key.id,
          level: 'readwrite',
          connections: b.connections,
          createdAt: b.key.createdAt,
        });
      }
      if (b.read?.key) {
        keys.push({
          id: b.read.key.id,
          level: 'read',
          connections: b.read.connections,
          createdAt: b.read.key.createdAt,
        });
      }
      return {
        id: b.id,
        configured: b.configured,
        ...(b.note !== undefined ? { note: b.note } : {}),
        pending: b.pending,
        keys,
      };
    });

    const externalClients: Array<{ module: string; id: string; level: string; connections: number }> = [];
    for (const m of this.modules.status()) {
      const st = m.status as { clients?: unknown; connections?: unknown } | undefined;
      if (!st || !Array.isArray(st.clients)) continue;
      const conns = typeof st.connections === 'number' && Number.isFinite(st.connections) ? Math.max(0, Math.floor(st.connections)) : 0;
      for (const name of st.clients) {
        if (typeof name !== 'string' || !name) continue;
        externalClients.push({
          module: m.id,
          id: name,
          level: m.id,
          connections: conns,
        });
      }
    }

    return {
      agents,
      bindings: {
        config: this.router.configTable() ?? null,
        host: this.router.hostTable() ?? null,
        hostConnected: this.router.hostConnected,
      },
      watches: this.listWatches(),
      backends,
      externalClients,
    };
  }

  backendsList(): BackendsListResult {
    const configured = this.o.config.backends ?? {};
    const consumers = new Map(this.hostQueue.consumers().flatMap((x) => (x.target !== undefined && x.name === `backend:${x.target}` ? [[x.target, x] as const] : [])));
    // `key`, `connections` and `push` are the read-write level's; `read` (PB-7) is there only while a read key is.
    const all = this.backends.list();
    const keys = new Map(all.filter((k) => k.access === 'readwrite').map((k) => [k.backend, k]));
    const readKeys = new Map(all.filter((k) => k.access === 'read').map((k) => [k.backend, k]));
    const ids = [...Object.keys(configured), ...[...consumers.keys()].filter((id) => !(id in configured)).sort()];
    return {
      backends: ids.map((id) => {
        const b = configured[id];
        const acked = consumers.get(id)?.acked ?? 0;
        const p = this.hostQueue.pending(acked, id);
        const k = b ? keys.get(id) : undefined;
        const rk = b ? readKeys.get(id) : undefined;
        return {
          id,
          configured: b !== undefined,
          ...(b?.note !== undefined ? { note: b.note } : {}),
          history: b?.history ?? false,
          ...(k ? { key: { id: k.keyId, createdAt: k.createdAt } } : {}),
          ...this.host.backendConnections(id),
          ...(rk ? { read: { key: { id: rk.keyId, createdAt: rk.createdAt }, connections: this.host.backendReadConnections(id) } } : {}),
          consumer: `backend:${id}`,
          acked,
          pending: p.count,
          ...(p.oldestAt !== undefined ? { oldestPendingAt: p.oldestAt } : {}),
          routes: { registered: b?.routes.length ?? 0, granted: this.hostQueue.grantCount(id) },
        };
      }),
    };
  }

  /**
   * `backends.key` (PB-3, PB-7): issue, rotate or revoke a configured backend's key of one level
   * (`access`, default the read-write key). The key is in the answer of `issue` / `rotate` and
   * nowhere else: the log names it by its id. Connections made with the key it replaces or removes
   * are closed; the other level's key and connections are untouched.
   */
  backendKey(id: string, op: 'issue' | 'rotate' | 'revoke', access: BackendAccess = 'readwrite'): Outcome {
    // The read-write key is "key" as it always was in the log; the read key says so.
    const what = access === 'read' ? 'read key' : 'key';
    try {
      if (op === 'revoke') {
        const had = this.backends.revoke(id, access);
        const closed = this.host.dropBackend(id, `its ${what} was revoked`, access);
        // PB-6: unfinished uploads are the read-write connections'; a read key going away leaves them.
        if (access === 'readwrite') this.hostBlobs.dropParts(id);
        this.log('info', `backend ${id}: ${had ? `${what} revoked` : `revoke: it had no ${what}`}${closed ? `; ${closed} connection(s) closed` : ''}`);
        return { ok: true, value: { backend: id, op, access, closed } satisfies BackendsKeyResult };
      }
      const k = op === 'issue' ? this.backends.issue(id, access) : this.backends.rotate(id, access);
      const closed = this.host.dropBackend(id, `its ${what} was replaced`, access);
      // PB-6: an upload the old key left unfinished is not the new key's to continue.
      if (access === 'readwrite') this.hostBlobs.dropParts(id);
      this.log('info', `backend ${id}: ${what} ${op === 'issue' ? 'issued' : 'rotated'} (key id ${k.keyId})${closed ? `; ${closed} connection(s) closed` : ''}`);
      return { ok: true, value: { backend: id, op, access, key: k.key, keyId: k.keyId, createdAt: k.createdAt, closed } satisfies BackendsKeyResult };
    } catch (e) {
      if (e instanceof BackendKeyError) return fail(e.code, e.message);
      throw e;
    }
  }

  /**
   * `backends.forget` (PB-2): remove the queue items, cursor and send grants kept under a backend id,
   * configured or not, with its media grants and staged uploads (PB-6), and close its connections. Its key, its settled operation ids (DL-2) and the
   * record of what it sent stay. A configured backend starts again with an empty view.
   */
  backendForget(id: string): Outcome {
    if (!BACKEND_ID.test(id)) return fail('invalid_frame', `backend id must match ${BACKEND_ID.source}`);
    const closed = this.host.dropBackend(id, 'the backend was forgotten');
    const r = this.hostQueue.forgetTarget(id, { consumer: `backend:${id}` });
    this.hostBlobs.forget(id);
    if (id in (this.o.config.backends ?? {})) this.hostQueue.register(`backend:${id}`, id);
    if (r.items || r.routes || closed) this.log('info', `backend ${id} forgotten: ${r.items} queue item(s) and ${r.routes} conversation grant(s) removed${closed ? `, ${closed} connection(s) closed` : ''}`);
    return { ok: true, value: { backend: id, items: r.items, routes: r.routes, closed } satisfies BackendsForgetResult };
  }

  // ---- Scoped client keys (CK-1..CK-4) -----------------------------------

  /** `clients.list` (CK-1): every scoped client key's metadata (never secrets or full digests). */
  clientsList(): ClientsListResult {
    const clients: ClientKeyInfo[] = this.clientKeys.list().map((k) => ({
      id: k.id,
      keyId: k.keyId,
      scopes: [...k.scopes],
      ...(k.bounds !== undefined ? { bounds: k.bounds } : {}),
      ...(k.label !== undefined ? { label: k.label } : {}),
      createdAt: k.createdAt,
      ...(k.rotatedAt !== undefined ? { rotatedAt: k.rotatedAt } : {}),
      connections: this.clientKeyLimiter.connectionsOf(k.id),
    }));
    return { clients };
  }

  /**
   * `clients.key` (CK-1): issue, rotate, or revoke a scoped client key (`aioc_<id>_<secret>`).
   * The secret is returned ONLY in the response of `issue` / `rotate`, never logged or persisted.
   * Rotating or revoking closes every live `/ws` connection of that key at once.
   */
  clientKey(
    id: string,
    op: 'issue' | 'rotate' | 'revoke',
    opts: { scopes?: readonly ClientKeyScope[]; bounds?: ClientKeyBounds; label?: string } = {},
  ): Outcome {
    try {
      if (op === 'revoke') {
        const had = this.clientKeys.revoke(id);
        const closed = this.clientKeyLimiter.dropKey(id, 'client key revoked');
        this.clientBlobs.forget(id);
        this.waits.revokeClient(id);
        this.records.delClientOps(`client:${id}`);
        this.log('info', `client key ${id}: ${had ? 'revoked' : 'revoke (not found)'}${closed ? `; ${closed} connection(s) closed` : ''}`);
        return { ok: true, value: { client: id, op, revoked: had, closed } satisfies ClientsKeyResult };
      }
      if (op === 'rotate') {
        const k = this.clientKeys.rotate(id);
        const closed = this.clientKeyLimiter.dropKey(id, 'client key rotated');
        this.clientBlobs.dropParts(id);
        this.log('info', `client key ${id}: rotated (key id ${k.keyId})${closed ? `; ${closed} connection(s) closed` : ''}`);
        return {
          ok: true,
          value: {
            client: id,
            op,
            key: k.key,
            keyId: k.keyId,
            scopes: k.scopes,
            ...(k.bounds !== undefined ? { bounds: k.bounds } : {}),
            ...(k.label !== undefined ? { label: k.label } : {}),
            createdAt: k.createdAt,
            ...(k.rotatedAt !== undefined ? { rotatedAt: k.rotatedAt } : {}),
            closed,
          } satisfies ClientsKeyResult,
        };
      }
      const k = this.clientKeys.issue(id, {
        scopes: opts.scopes ?? [],
        ...(opts.bounds !== undefined ? { bounds: opts.bounds } : {}),
        ...(opts.label !== undefined ? { label: opts.label } : {}),
      });
      this.log('info', `client key ${id}: issued (key id ${k.keyId}, ${k.scopes.length} scope(s))`);
      return {
        ok: true,
        value: {
          client: id,
          op,
          key: k.key,
          keyId: k.keyId,
          scopes: k.scopes,
          ...(k.bounds !== undefined ? { bounds: k.bounds } : {}),
          ...(k.label !== undefined ? { label: k.label } : {}),
          createdAt: k.createdAt,
          closed: 0,
        } satisfies ClientsKeyResult,
      };
    } catch (e) {
      if (e instanceof ClientKeyError) return fail(e.code, e.message);
      throw e;
    }
  }

  /** LocalHost hook: verify a live `/ws` client key is still current (CK-1). */
  clientKeyCurrent(id: string, keyId: string): VerifiedClientKey | undefined {
    return this.clientKeys.current(id, keyId);
  }

  /** LocalHost hook: enforce per-key and total frame rate limits (CK-4). */
  checkClientKeyFrameRate(id: string): { ok: true } | { ok: false; scope: 'per_key' | 'total'; message: string } {
    return this.clientKeyLimiter.checkFrameRate(id);
  }

  /** LocalHost hook: true iff `sessionKey` was created by the current generation of scoped client key `clientId` and remains exclusively held by it (CK-3, CK-4). */
  ownsClientSession(clientId: string, sessionKey: string): boolean {
    const rec = this.placeRecord(sessionKey);
    const principal = `client:${clientId}`;
    if (rec?.creator !== principal) return false;
    const gen = this.clientKeys.generationOf(clientId);
    if (gen === undefined || rec.creatorGen !== gen) return false;
    return this.sessionHolder(sessionKey, this.ownerPrincipals()) === principal;
  }

  /** LocalHost hook: stage a blob uploaded by scoped client key `clientId` (CK-4). */
  clientBlobPut(clientId: string, f: HostBlobPut): Promise<Outcome> {
    return this.clientBlobs.put(clientId, f);
  }

  /** LocalHost hook: detach a closed `/ws` client key connection and free its slot (CK-4). */
  detachClientPeer(peer: Peer): void {
    this.clientKeyLimiter.detachPeer(peer);
  }

  /** `GET /api/sessions`: `SessionInfo` plus agent, conversation (the latest reply route), topic, run id, last event time — all from the index and in-memory tables (SI-1: no whole-log read). */
  adminSessions(includeChildren = false): AdminSessions {
    const c = this.o.config;
    return {
      sessions: this.sessions('include', includeChildren).map((info): AdminSession => {
        const row = this.index.get(info.sessionKey);
        const topic = this.topics.bySession(info.sessionKey);
        const agent =
          info.sessionKind === 'subagent'
            ? (info.parent !== undefined ? this.records.agentOf(info.parent) : undefined)
            : (this.laneInfo.get(info.sessionKey)?.agent.name ??
              (this.isObservedSession(info.sessionKey, row)
                ? this.providedOf(info.sessionKey)?.agent.name
                : this.records.agentOf(info.sessionKey) ?? (info.sessionKey.startsWith('run:') ? undefined : c.defaultAgent)));
        return {
          ...info,
          ...(agent !== undefined ? { agent } : {}),
          ...(row?.lastRoute !== undefined ? { conversation: row.lastRoute } : {}),
          ...(topic ? { topic: this.topicViewOf(topic) } : {}),
          ...(info.sessionKey.startsWith('run:') ? { runId: info.sessionKey.slice(4) } : {}),
          ...(row?.lastAt !== undefined ? { lastEventAt: row.lastAt } : {}),
        };
      }),
    };
  }

  /** Topic frames on the local socket (LocalHost). */
  get topicFrames(): Pick<Gateway, 'topicList' | 'topicSwitch'> {
    return this;
  }

  /** `wait.*` and `notices.*` frames on the local socket (LocalHost; feature `waits`). */
  get waitFrames(): KernelWaits {
    return this.waits;
  }

  /** `session.tell`, `session.ask`, and `listen.*` frames on the local socket (LocalHost). */
  get listenFrames(): KernelListen {
    return this.listen;
  }

  /** Host frames on the local socket (LocalHost). */
  get hostFrames(): HostService {
    return this.host;
  }

  /** `client.features` on the local socket and the console's `/ws` (LocalHost): what `host.hello` would list. */
  clientFeatures(): string[] {
    return this.host.features();
  }

  /**
   * `KernelContext.call`: one method of the catalog (`METHODS`) as `origin`, answered by
   * what answers it on the client wire (`answerMethod`): the frame's schema first (`invalid_frame`),
   * then the method's handler, which decides by `origin`. The module's origin is checked before
   * (`kernelContext`). No connection holds it: `session.create`'s `callerWaits` is the wire's alone.
   */
  async callMethod(name: string, params: Record<string, unknown>, origin: Origin, signal?: AbortSignal): Promise<MethodAnswer> {
    if (!methodEntry(name)) return fail('unknown_method', `${name} is not a method of this daemon`);
    const p = parseClientFrame({ ...params, v: PROTOCOL_VERSION, type: name, id: 'call' });
    if (!p.ok) return fail('invalid_frame', p.error);
    try {
      return await answerMethod(this, p.frame, () => origin, signal ?? new AbortController().signal);
    } catch (e) {
      return fail('internal', (e as Error).message);
    }
  }

  /**
   * Accept one envelope from a channel: route it (Ingress) and remember who sent
   * it as stamped, so `input.verify` can answer later. Channels started by the
   * gateway pass their `source` (channel-stamping); without one the caller is trusted.
   */
  async accept(env: InboundEnvelope, source?: EmitSource): Promise<IngressResult> {
    if (this.refusingInbound) return { accepted: false, action: 'invalid', error: this.refusingInboundReason };
    // PB-8: it may be the echo of a backend deliver whose send has not returned yet. Nothing in flight
    // and nothing of its conversation waiting: no wait, no tick.
    const settling = this.delivering.size || this.inboundTail.size ? this.settling(env, source) : undefined;
    if (settling) {
      await settling;
      // Not taken now: the channel does not confirm it, and the next process gets it (IN-7).
      if (this.refusingInbound) return { accepted: false, action: 'invalid', error: this.refusingInboundReason };
    }
    const r = await this.ingress.accept(env, source);
    // The owner's own chat with the deployment (where strangers and approvals are asked), when no fixed session names it.
    if (r.accepted && env.conversation.kind === 'dm' && env.replyRoute && (r.origin?.principal?.labels ?? []).includes('owner')) {
      const { replyToMessageId: _r, ...route } = env.replyRoute;
      const json = JSON.stringify(route);
      if (this.records.flag(OWNER_DM_FLAG) !== json) this.records.setFlag(OWNER_DM_FLAG, json);
    }
    if (r.accepted && r.origin && r.action !== 'duplicate') {
      try {
        // As stamped (evidence capped), not as claimed: hosts verify authors with it.
        this.records.recordInput(r.envelope ?? env, r.origin, r.inputId);
      } catch (e) {
        this.log('warn', `recording input ${r.inputId ?? env.id} failed: ${(e as Error).message}`);
      }
    }
    return r;
  }

  /**
   * The adapter of a harness instance (`RunSpec.harness`), built on first use.
   * Its id is the instance name, so session events and resume ids stay per instance.
   */
  harness(name: string = this.o.config.defaultHarness): HarnessAdapter {
    if (this.o.harness) {
      if (!this.o.restoreOnly) return this.o.harness;
      let a = this.instances.get('__embedded__');
      if (!a) {
        a = inertHarnessAdapter(this.o.harness);
        this.instances.set('__embedded__', a);
      }
      return a;
    }
    let a = this.instances.get(name);
    if (a) return a;
    // Feature `session.create.place`: a session placed on another machine runs on `@<machine>/<target>`.
    const placed = parsePlacedInstance(name);
    if (placed) {
      a = this.placedHarness(name, placed.machine, placed.target);
      if (this.o.restoreOnly) a = inertHarnessAdapter(a);
      this.instances.set(name, a);
      return a;
    }
    const inst = this.o.config.harnesses[name];
    if (!inst) throw new Error(`unknown harness instance ${JSON.stringify(name)} (configured: ${Object.keys(this.o.config.harnesses).join(', ')})`);
    a = this.build(inst);
    this.instances.set(name, a);
    return a;
  }

  /**
   * The adapter of sessions placed on `target` of `machine` (feature `session.create.place`): the
   * placement provider's (the executors module's `adapterFor`), one per name, as an instance of
   * that name, so a session's instructions reach it as they reach a configured one's (`withAgent`)
   * and its native id is found again after a restart. Each session's directory is the one it was
   * created in (`place:<key>`).
   */
  private placedHarness(name: string, machine: string, target: string): HarnessAdapter {
    const p = this.modules.placementProvider();
    if (!p?.adapterFor) throw new Error(`harness ${name}: no module runs sessions on other machines here (an executors section in the config)`);
    const inner = p.adapterFor(machine, target, {
      cwdOf: (key) => this.placeRecord(key)?.cwd,
      // Feature `session.pane`: its first open asks that machine's executor for a new herdr tab, carrying any per-agent startup prompt policy.
      paneOf: (key) => {
        const pane = this.placeRecord(key)?.pane;
        if (!pane) return undefined;
        const agentName = this.agentOfSession(key);
        const startupPolicy = agentName !== undefined ? this.o.config.agents[agentName]?.startupPolicy : undefined;
        return startupPolicy ? { ...pane, startupPolicy } : pane;
      },
      // Feature `models`: the catalog name the turn runs (its plan's, or persisted state before the first plan at restart), resolved there (`namedModel`: a name, never settings).
      namedOf: (key) => this.placedNamedOf(key, name),
    });
    const inst: HarnessInstance = { name, kind: 'remote', run: { harness: name, model: '' }, profiles: {}, options: {}, env: {}, launch: { machine, target } };
    return new InstanceHarness(inst, inner);
  }

  /** Whether this session is hosted in a herdr pane (`origin: "pane"` or `place:<key>.pane`). */
  private isPaneSession(sessionKey: string): boolean {
    return this.index.get(sessionKey)?.observe?.origin === 'pane' || this.placeRecord(sessionKey)?.pane !== undefined;
  }

  /** Where a created session was placed (`place:<key>`); undefined for one not made by `session.create`. */
  private placeRecord(sessionKey: string): PlaceRecord | undefined {
    return parsePlace(this.records.flag(placeFlag(sessionKey)));
  }

  /**
   * Catalog model name for a placed session (`@<machine>/<target>`).
   * Once `policy.plan()` has run for this lane in this process (`plannedNamed.has(key)`),
   * returns the planned value (including `undefined` when a turn switched away from a catalog
   * model). Before the first plan (e.g. startup adoption, pane reopen, or prewarm), derives it
   * from persisted session state so restart rebinds carry the active binding's model name
   * instead of omitting it (`HX-9`, `HX-11`, `RS-7`, `PL-4`).
   */
  private placedNamedOf(sessionKey: string, instanceName: string): string | undefined {
    if (this.plannedNamed.has(sessionKey)) return this.plannedNamed.get(sessionKey);
    return this.persistedCatalogModel(sessionKey, instanceName);
  }

  /**
   * Persisted catalog model name for `(sessionKey, instanceName)`:
   * - When adopting an open turn (`snap.turn`) and `config.changed` occurred after that turn's
   *   `turn.started`, reads what was active when the turn started (latest `config.changed` or
   *   `session.started` before `turn.started`), so a mid-turn `session.config.set` (PL-4: next
   *   turn only) never overrides the live turn's rebind model.
   * - Otherwise reads `run:<key>` when its catalog entry still targets `instanceName`.
   */
  private persistedCatalogModel(sessionKey: string, instanceName: string): string | undefined {
    const snap = this.hub.snapshot(sessionKey);
    if (snap.turn) {
      const turnStart = this.hub.log.laneContext?.(sessionKey)?.turnStart;
      if (turnStart && turnStart.turnId === snap.turn.turnId && this.hub.log.readBefore) {
        const tail = this.hub.log.read(sessionKey, Math.max(0, turnStart.seq - 1));
        let changedAfter = false;
        for (const e of tail) {
          if (e.seq > turnStart.seq && e.body.t === 'config.changed') {
            changedAfter = true;
            break;
          }
        }
        if (changedAfter) {
          let cursor = turnStart.seq;
          let hasSessionStarted = false;
          let fallbackModel: string | undefined;
          while (cursor > 0) {
            const page = this.hub.log.readBefore(sessionKey, cursor, 128);
            if (!page.events.length) break;
            for (let i = page.events.length - 1; i >= 0; i--) {
              const b = page.events[i]!.body;
              if (b.t === 'config.changed') {
                return b.modelSource === 'catalog' && typeof b.model === 'string' ? b.model : undefined;
              }
              if (!hasSessionStarted && b.t === 'session.started' && b.instance === instanceName) {
                hasSessionStarted = true;
                fallbackModel = b.modelSource === 'catalog' && typeof b.modelName === 'string' ? b.modelName : undefined;
              }
            }
            if (!page.more) break;
            cursor = page.events[0]!.seq;
          }
          return hasSessionStarted ? fallbackModel : undefined;
        }
      } else {
        const evs = this.hub.log.read(sessionKey, 0);
        let turnStartIdx = -1;
        for (let i = evs.length - 1; i >= 0; i--) {
          const b = evs[i]!.body;
          if (b.t === 'turn.started' && b.turnId === snap.turn.turnId) {
            turnStartIdx = i;
            break;
          }
        }
        if (turnStartIdx >= 0) {
          let changedAfter = false;
          for (let i = turnStartIdx + 1; i < evs.length; i++) {
            if (evs[i]!.body.t === 'config.changed') {
              changedAfter = true;
              break;
            }
          }
          if (changedAfter) {
            for (let i = turnStartIdx - 1; i >= 0; i--) {
              const b = evs[i]!.body;
              if (b.t === 'config.changed') {
                return b.modelSource === 'catalog' && typeof b.model === 'string' ? b.model : undefined;
              }
            }
            for (let i = turnStartIdx - 1; i >= 0; i--) {
              const b = evs[i]!.body;
              if (b.t === 'session.started' && b.instance === instanceName) {
                return b.modelSource === 'catalog' && typeof b.modelName === 'string' ? b.modelName : undefined;
              }
            }
            return undefined;
          }
        }
      }
    }
    const o = this.runOverride(sessionKey);
    if (o.named?.source !== 'catalog') return undefined;
    const parsed = parsePlacedInstance(instanceName);
    if (parsed) {
      const targets = this.targetsOf(parsed.machine);
      const place = this.placeRecord(sessionKey);
      // During startup `adoptRunningTurns()` (before `modules.start()`), `targetsOf(machine)` is
      // empty, so `chosenRun()` cannot map a cross-kind catalog model to its target and falls back
      // to `place.instance`. Skip `chosenRun` in that window and rely on `targetKind` instead.
      if (targets.length > 0 || o.named.kind === undefined || o.named.kind === place?.kind) {
        const chosen = this.chosenRun(sessionKey, o, this.overridePreset(o));
        if (chosen && chosen.run.harness !== instanceName) return undefined;
      }
      if (o.named.kind !== undefined) {
        const targetKind =
          targets.find((t) => t.target === parsed.target)?.kind ??
          (place?.instance === instanceName ? place.kind : undefined);
        if (targetKind !== undefined && targetKind !== o.named.kind) return undefined;
      }
    } else {
      const chosen = this.chosenRun(sessionKey, o, this.overridePreset(o));
      if (chosen && chosen.run.harness !== instanceName) return undefined;
    }
    return o.named.name;
  }

  /**
   * Hydrate `localModels` from persisted session state before reopening a local adopting session at
   * restart (`adoptRunningTurns`), where `Lane.open()` uses `lastRun` and skips `policy.plan()`.
   * Failures are logged and never block adoption.
   */
  private async hydrateLocalCatalogModel(sessionKey: string, instanceName: string): Promise<void> {
    if (!this.modelSource.configured || this.localModels.has(sessionKey) || parsePlacedInstance(instanceName)) return;
    const catalog = this.persistedCatalogModel(sessionKey, instanceName);
    if (catalog === undefined) return;
    try {
      const x = await this.localResolve(catalog, instanceName);
      if (x.ok) this.localModels.set(sessionKey, x.value);
      else this.log('warn', `${sessionKey}: could not resolve persisted catalog model ${catalog} at restart: ${x.error.message}`);
    } catch (e) {
      this.log('warn', `${sessionKey}: could not resolve persisted catalog model ${catalog} at restart: ${(e as Error).message}`);
    }
  }

  /**
   * The session files a previous process left (it stopped without closing its sessions, or crashed)
   * are removed (PL-2): at `'start'`, before any session opens, a dead process's (a live pid's may be
   * a daemon starting at the same time); once `'listening'` on the socket, every other process's.
   */
  private sweepSessionFiles(when: 'start' | 'listening'): void {
    if (this.sessionFilesRoot === undefined) return;
    const n = sweepProcessSessionFiles(this.sessionFilesRoot, when);
    if (n) this.log('info', `removed ${n} session file director${n === 1 ? 'y' : 'ies'} a previous daemon left`);
  }

  /** An instance's adapter, built now: a registered kind's by its module, a module instance wraps what its factory returned at start. */
  private build(inst: HarnessInstance): HarnessAdapter {
    const maybeInert = (a: HarnessAdapter): HarnessAdapter => (this.o.restoreOnly ? inertHarnessAdapter(a) : a);
    const own = this.o.buildHarness?.(inst);
    if (own) {
      this.embedderBuilt.add(own);
      return maybeInert(own);
    }
    if (inst.kind === EMBEDDED_HARNESS && !this.harnessRegistry.get(inst.kind)) throw new ConfigError(`harness instance ${inst.name} stands for the embedder's adapter (no harness kind is registered): pass it to Gateway.start (GatewayOptions.harness or buildHarness)`);
    if (inst.kind !== 'module') {
      const built = buildHarness(inst, this.harnessBlobs, {
        registry: this.harnessRegistry,
        log: this.instanceLog(inst.name),
        harness: (name) => this.otherInstance(name),
        kernel: this.harnessKernel(),
        ...(this.sessionFiles !== undefined ? { sessionFiles: this.sessionFiles } : {}),
        dataDir: this.o.config.dataDir,
      });
      // Launch material (PL-12): only with the section, only for a kind whose module says how it takes it; an embedder's own adapter (`buildHarness` option) never.
      const support = this.harnessRegistry.get(inst.kind)?.launchMaterial;
      return maybeInert(this.launchMaterial && support ? built.withLaunch({ ...this.launchMaterial, support }) : built);
    }
    const a = this.moduleAdapters.get(inst.name);
    if (!a) throw new Error(inst.unavailable ? `harness instance ${inst.name} is unavailable: ${inst.unavailable}` : `harness instance ${inst.name}: its module was not loaded`);
    return maybeInert(new InstanceHarness(inst, a, undefined, undefined, undefined, undefined, this.o.config.dataDir));
  }

  /**
   * What a kind that keeps records with the log gets (`HarnessModule.needsKernel`): the log's
   * database and a read of a session's log, late-bound (an instance may be built while the gateway
   * is being constructed, before its records are).
   */
  private harnessKernel(): HarnessKernel {
    const gw = this;
    return {
      get db() {
        return gw.records.db;
      },
      events: (key, fromSeq) => gw.hub.log.read(key, fromSeq ?? 0),
      head: (key) => gw.hub.log.head(key),
      get turnView() {
        const log = gw.hub?.log;
        if (!log?.turnStatus || !log.hasNativeTurn || !log.lookupRequest || !log.openSessionRequests) return undefined;
        return (key: string) => gw.makeHarnessTurnView(key);
      },
      moduleOn: (id) => gw.modules.isOn(id),
    };
  }

  private makeHarnessTurnView(sessionKey: string): HarnessTurnView {
    const log = this.hub.log;
    return {
      opened: (turnId) => (log.turnStatus!(sessionKey, turnId)?.openedSeq ?? 0) > 0,
      settled: (turnId) => log.turnStatus!(sessionKey, turnId)?.status ?? undefined,
      nativeTurn: (nativeTurnId) => log.hasNativeTurn!(sessionKey, nativeTurnId),
      activeTurn: () => this.hub.snapshot(sessionKey).turn?.turnId,
      openTurn: () => {
        const t = this.hub.snapshot(sessionKey).turn;
        return t ? { turnId: t.turnId, inputIds: [...t.inputIds] } : undefined;
      },
      resolvedRequest: (requestId, turnId) => {
        const rec = log.lookupRequest!({ sessionKey, turnKey: turnId ?? '', requestId });
        if (!rec || rec.resolvedSeq === null) return undefined;
        const decision =
          rec.decision?.kind === 'allow_session' && rec.allowSessionAs === 'allow_once'
            ? ({ kind: 'allow_once' } as const)
            : rec.decision;
        return {
          decision,
          ...(rec.fingerprintJson !== null ? { fingerprint: JSON.parse(rec.fingerprintJson) as HarnessRequestFingerprint } : {}),
        };
      },
      openRequests: () => log.openSessionRequests!(sessionKey),
    };
  }

  /** The daemon log as an instance's adapter gets it (`HarnessFactoryInit.log`). */
  private instanceLog(name: string): HarnessFactoryInit['log'] {
    return (level, msg, data) => this.log(level, `harness ${name}: ${msg}`, data);
  }

  /** Another configured instance's adapter as an adapter gets it (`HarnessFactoryInit.harness`): built when first used. */
  private otherInstance(name: string): HarnessAdapter {
    const c = this.o.config;
    if (!c.harnesses[name]) throw new Error(`unknown harness instance ${JSON.stringify(name)} (configured: ${Object.keys(c.harnesses).join(', ')})`);
    return { id: name, probe: () => this.harness(name).probe(), open: (args) => this.harness(name).open(args) };
  }

  /**
   * Import the `use: "module"` instances' modules and run their factories, in config order.
   * A failure fails the start (a config error naming the instance). `init.harness(name)`
   * hands out another instance by name; it is built when first used, so the order of the
   * entries does not matter.
   */
  private async loadHarnessModules(): Promise<void> {
    if (this.o.harness || this.o.buildHarness) return;
    const c = this.o.config;
    // The commands the modules' descriptors add to the CLI (`HarnessModule.cli`): each name one's, none a registered kind's.
    const commands = new Map<string, { instance: string; run: unknown }>();
    for (const inst of Object.values(c.harnesses)) {
      if (inst.kind !== 'module' || inst.unavailable) continue;
      const launch = inst.launch as ModuleLaunch;
      const adapter = await loadHarnessModule({
        name: inst.name,
        module: launch,
        log: this.instanceLog(inst.name),
        harness: (name) => this.otherInstance(name),
        blobs: this.harnessBlobs,
        ...(this.sessionFiles !== undefined ? { sessionFiles: this.sessionFiles } : {}),
        env: inst.env,
        profiles: inst.profiles,
        commands: (cli) => {
          for (const [name, run] of Object.entries(cli)) {
            const where = `harnesses.${inst.name} (module ${launch.file}): cli ${JSON.stringify(name)}`;
            if (this.harnessRegistry.cliCommand(name)) throw new Error(`${where}: a registered harness kind adds it too`);
            const feature = this.moduleRegistry.cliCommand(name);
            if (feature) throw new Error(`${where}: feature module ${feature.module} adds it too`);
            const other = commands.get(name);
            if (other && other.run !== run) throw new Error(`${where}: harnesses.${other.instance} adds it too`);
            commands.set(name, { instance: inst.name, run });
          }
        },
      }).catch((e: Error) => {
        throw new ConfigError(e.message);
      });
      this.moduleAdapters.set(inst.name, adapter);
      // Kept from now on (wrapping starts nothing): stop gives every module instance its lifecycle calls, used or not.
      this.harness(inst.name);
    }
  }

  /**
   * Probe the instances of kinds whose adapters learn what they declare from their harness
   * (`HarnessModule.probeAtStart`: the bridge, whose program says it in its hello), in config order,
   * before anything reads a declaration (`adopts` below, commands, launches). A failure fails the
   * start, a config error naming the instance (CF-4), as a `use: "module"` factory's does. Kept from
   * now on: stop gives each its lifecycle calls (its program is shut down).
   */
  private async probeHarnesses(): Promise<void> {
    if (this.o.harness || this.o.buildHarness) return;
    for (const inst of Object.values(this.o.config.harnesses)) {
      if (inst.unavailable || inst.kind === 'module' || this.harnessRegistry.get(inst.kind)?.probeAtStart !== true) continue;
      const probed = await this.harness(inst.name)
        .probe()
        .catch((e: Error) => {
          throw new ConfigError(`harnesses.${inst.name} (${inst.kind}): ${e.message}`);
        });
      // Its probe does not depend on a session: what a session of it can do before its own lane probed (`sessionCaps`).
      this.instanceCaps.set(inst.name, probed.caps);
      // Feature `sessions.where`: what it said it is, for `placement.harness.version`.
      if (probed.version) this.instanceVersion.set(inst.name, probed.version);
    }
  }

  private instanceOf(harnessId: string | undefined): HarnessInstance | undefined {
    return this.o.harness || harnessId === undefined ? undefined : this.o.config.harnesses[harnessId];
  }

  /**
   * An instance's adapter, for what it declares statically (`HarnessAdapter.adopts`, `compact`,
   * `modes`, …): built without starting anything. An instance that cannot be built (unknown,
   * unavailable) declares nothing.
   */
  private declared(harnessId: string | undefined): HarnessAdapter | undefined {
    if (harnessId === undefined || (!this.o.harness && !this.o.config.harnesses[harnessId] && !parsePlacedInstance(harnessId))) return undefined;
    try {
      return this.harness(harnessId);
    } catch {
      return undefined;
    }
  }

  /**
   * Whether a session left mid-turn on this instance is reopened at start so that its harness adopts
   * the turn (`HarnessAdapter.adopts`), also while it is unavailable for now (`declaredUnavailable`):
   * the reopen then fails and the turn stays open in the log, for a later start to adopt (RS-2).
   */
  private adopts(harnessId: string | undefined): boolean {
    const a = this.declared(harnessId) ?? (harnessId === undefined ? undefined : this.declaredUnavailable(harnessId));
    return a?.adopts === true;
  }

  /** Whether this instance dispatches commands durably (outbox-backed remote binding whose reconnect is async). */
  private isDurableDispatch(harnessId: string | undefined): boolean {
    const a = this.declared(harnessId) ?? (harnessId === undefined ? undefined : this.declaredUnavailable(harnessId));
    return a?.dispatch === 'durable';
  }

  /**
   * What an instance declares for the run-config commands, `/status` and `session.compact`
   * (`displayName`, `compact`, `modes`, `ownerProfileSwitch`): its adapter's, also while it is
   * unavailable for now (`declaredUnavailable`). An adapter the embedder passed
   * (`GatewayOptions.harness`, or one `buildHarness` returned) that declares none of the four gets
   * its instance kind's (`HarnessModule.declares`), as these were decided by the instance's kind
   * before core-slimming G3: deprecated, kept for one release (packages/daemon/README.md).
   */
  private runDeclarations(name: string): RunDeclarations | undefined {
    const a = this.declared(name) ?? this.declaredUnavailable(name);
    if (a === undefined) return undefined;
    const embedder = a === this.o.harness || this.embedderBuilt.has(a);
    // What the embedder's own object declares (the gateway's wrappers read through, `ownerProfileSwitch` as a boolean).
    const own = innerAdapter(a);
    if (!embedder || RUN_DECLARATIONS.some((k) => own[k] !== undefined)) return a;
    const kind = this.o.config.harnesses[name]?.kind;
    return (kind === undefined ? undefined : this.harnessRegistry.get(kind)?.declares) ?? a;
  }

  /**
   * Why a launched session's env cannot reach the instance `name`, if it cannot: what its adapter
   * declares (`HarnessAdapter.sessionEnv`; built when asked, nothing started), also while it is
   * unavailable for now (`declaredUnavailable`). One whose adapter cannot say even so (a module
   * whose factory never ran, a bridge whose program was never asked) takes no session env: pinned,
   * the launch might never run there. The answer then is why the instance cannot run (which names
   * variables, never values).
   */
  private sessionEnvRefusal(name: string): string | undefined {
    try {
      return sessionEnvRefused(name, this.harness(name).sessionEnv);
    } catch (e) {
      const a = this.declaredUnavailable(name);
      return a ? sessionEnvRefused(name, a.sessionEnv) : (e as Error).message;
    }
  }

  /**
   * The adapter of an instance that is unavailable for now (an `env:` reference is not set), for
   * what it declares as it will once it is available: its kind's adapter built from the config as
   * it stands, only to read the declarations or take a session over (never opened, not kept).
   * Nothing for one that is available, or whose adapter cannot say even so: a module whose factory
   * never ran, a kind whose adapters learn it from their harness, which was never asked
   * (`HarnessModule.probeAtStart`: the bridge).
   */
  private declaredUnavailable(name: string): HarnessAdapter | undefined {
    const inst = this.instanceOf(name);
    if (inst?.unavailable === undefined || this.harnessRegistry.get(inst.kind)?.probeAtStart === true) return undefined;
    try {
      return this.build({ ...inst, unavailable: undefined });
    } catch {
      return undefined;
    }
  }

  /** A module instance's adapter (its factory's, wrapped): every session of the instance shares it. */
  private sharedAdapter(a: HarnessAdapter): boolean {
    return a instanceof InstanceHarness && this.moduleAdapters.get(a.instance.name) === a.inner;
  }

  /** A harness lifecycle call (`detach` / `dispose`) when the adapter has it; a failure is logged, never thrown. */
  private harnessCall(a: HarnessAdapter, call: 'detach' | 'dispose'): Promise<void> | undefined {
    const f = a[call];
    if (typeof f !== 'function') return undefined;
    return (async () => f.call(a))().catch((e: unknown) => this.log('warn', `harness ${a.id}: ${call} failed: ${e instanceof Error ? e.message : String(e)}`));
  }

  /**
   * The lane of a session, created on first use with the session's agent (the
   * one recorded for it, else `agent`, else the agent whose prefix the key has,
   * else the default agent). Its harness session opens with the first turn.
   * `launch` (decision 7) is pinned with a new session and must match an existing
   * one's; a session pinned to a launch always opens with it.
   */
  /** Whether `sessionKey` has already recorded any non-bookkeeping lifecycle/run event in its log. */
  private hasRanBefore(sessionKey: string): boolean {
    if (this.hub.log.floor(sessionKey) > 0) return true;
    if (Object.keys(this.index.get(sessionKey)?.natives ?? {}).length > 0) return true;
    if (this.hub.log.head(sessionKey) === 0) return false;
    return this.hub.log.read(sessionKey, 0).some((e) => e.body.t !== 'topic.changed' && e.body.t !== 'config.changed' && e.body.t !== 'session.titled');
  }

  /** `lane`, after a close of the key's previous lane finishes: one writer lane per key (LN-2). */
  async laneAfterClose(sessionKey: string, agentName?: string, launch?: SessionLaunch): Promise<Lane> {
    for (let c = this.closingLanes.get(sessionKey); c; c = this.closingLanes.get(sessionKey)) await c;
    if (
      !this.stopped &&
      !sessionKey.startsWith('run:') &&
      !this.lanes.has(sessionKey) &&
      !this.isObservedSession(sessionKey) &&
      this.placeRecord(sessionKey) === undefined &&
      !this.hasRanBefore(sessionKey)
    ) {
      await this.ensureDefaultPanePlacement(sessionKey, agentName, launch);
    }
    return this.lane(sessionKey, agentName, launch);
  }

  /**
   * For a brand-new hosted session opened by an event (inbound message, timer, rule, tell),
   * check whether its target machine defaults to `'pane'` and record `place:<sessionKey>`
   * before `lane()` builds the adapter (single-flight per `sessionKey`, bounded 2.5 s check).
   */
  private async ensureDefaultPanePlacement(sessionKey: string, wanted: string | undefined, launch?: SessionLaunch): Promise<void> {
    const inflight = this.pendingAutoPlace.get(sessionKey);
    if (inflight) return inflight;
    const p = this.runDefaultPanePlacement(sessionKey, wanted, launch).finally(() => {
      if (this.pendingAutoPlace.get(sessionKey) === p) this.pendingAutoPlace.delete(sessionKey);
    });
    this.pendingAutoPlace.set(sessionKey, p);
    return p;
  }

  private async runDefaultPanePlacement(sessionKey: string, wanted: string | undefined, launch?: SessionLaunch): Promise<void> {
    if (
      this.stopped ||
      sessionKey.startsWith('run:') ||
      this.lanes.has(sessionKey) ||
      this.isObservedSession(sessionKey) ||
      this.placeRecord(sessionKey) !== undefined ||
      this.hasRanBefore(sessionKey) ||
      (launch?.env && Object.keys(launch.env).length > 0) ||
      this.moduleSessionEnv.has(sessionKey)
    ) {
      return;
    }
    let agent: AgentConfig;
    try {
      agent = this.pickAgent(sessionKey, wanted);
    } catch {
      return;
    }
    if (!agent.configured || this.moduleAgents.has(agent.name)) return;
    const pinnedLaunch = this.records.launchOf(sessionKey);
    if (pinnedLaunch?.env && Object.keys(pinnedLaunch.env).length > 0) return;
    if (launch !== undefined && !this.launchCheck(sessionKey, wanted, launch).ok) return;

    const c = this.o.config;
    const agentInst = c.harnesses[agent.harness];
    const remote = remoteLaunchOf(agentInst);
    if (!remote && this.runsElsewhere(agent.harness)) return;
    const machine = remote ? remote.machine : LOCAL_MACHINE;
    const target = remote ? remote.target : agent.harness;
    const pinnedCwd = pinnedLaunch?.cwd ?? this.records.flag(`cwd:${sessionKey}`);
    const cwd = launch?.cwd ?? pinnedCwd ?? (remote ? remote.remoteCwd : (agent.cwd ?? agentInst?.cwd ?? c.cwd));

    const pm = this.modules.placementMachines().find((x) => x.name === machine);
    if (!pm || pm.state !== 'ready' || pm.pane?.default !== 'pane' || pm.pane.state !== 'ready' || !(pm.features ?? []).includes('pane')) {
      return;
    }
    const kind = remote ? pm.instances?.find((h) => h.target === target)?.kind : agentInst?.kind;
    if (!kind || !(pm.pane.kinds ?? []).includes(kind)) return;
    const provider = this.modules.placementProvider();
    if (!provider?.query) return;

    let timer: ReturnType<typeof setTimeout> | undefined;
    let v: Record<string, unknown>;
    try {
      v = await Promise.race([
        provider.query(machine, 'place.check', { ...(cwd !== undefined ? { cwd } : {}), target, kind, pane: true }),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('place.check timed out')), 2500);
          timer.unref?.();
        }),
      ]);
    } catch (e) {
      this.log('debug', `${sessionKey}: default pane placement skipped on ${machine}: ${(e as Error).message}`);
      return;
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }

    if (this.stopped || this.lanes.has(sessionKey) || this.placeRecord(sessionKey) !== undefined || this.hasRanBefore(sessionKey)) {
      return;
    }
    const shown = remote ? (typeof v.cwd === 'string' ? v.cwd : (cwd ?? pm.defaultCwd)) : cwd !== undefined ? shortenHome(cwd) : undefined;
    const place: PlaceRecord = {
      machine,
      instance: placedInstance(machine, target),
      kind,
      target,
      ...(cwd !== undefined ? { cwd } : {}),
      ...(shown ? { shown } : {}),
      pane: { label: agent.name.slice(0, 40) },
    };
    this.records.setFlag(placeFlag(sessionKey), JSON.stringify(place));
  }

  lane(sessionKey: string, agentName?: string, launch?: SessionLaunch): Lane {
    // Before the live-lane shortcut: a conflicting launch must not pass silently.
    let fresh: SessionLaunch | undefined;
    if (launch !== undefined) {
      const c = this.launchCheck(sessionKey, agentName, launch);
      if (!c.ok) throw new LaneUnavailableError(c.code, c.message);
      if (c.outcome === 'applied') fresh = c.launch;
    }
    let lane = this.lanes.get(sessionKey);
    if (lane) {
      const had = this.laneInfo.get(sessionKey)?.agent.name;
      if (agentName !== undefined && had !== undefined && had !== agentName) this.log('warn', `${sessionKey} belongs to agent ${had}; a rule for agent ${agentName} delivered to it`);
      return lane;
    }
    if (sessionKey.startsWith('run:')) throw new Error(`${sessionKey} is a task run session; it only exists while its run.start runs`);
    const agent = this.agentFor(sessionKey, agentName, fresh);
    const c = this.o.config;
    const pinned = agent.configured ? this.records.launchOf(sessionKey) : undefined;
    const launched = pinned ? this.launchAdapters(agent, pinned) : undefined;
    const pinnedCwd = this.records.flag(`cwd:${sessionKey}`);
    const sessionEnv = this.moduleSessionEnv.get(sessionKey);
    const sessionDisallowed = this.moduleSessionDisallowed.get(sessionKey);
    const sessionMcpTools = this.moduleSessionMcpTools.get(sessionKey);
    const isolatedPosture = this.moduleSessionIsolated.get(sessionKey) === true;
    const extraInstr = this.records.flag(`instr:${sessionKey}`);
    const cwd = pinned?.cwd ?? pinnedCwd ?? (agent.configured ? (agent.cwd ?? c.harnesses[agent.harness]?.cwd ?? c.cwd) : c.cwd);
    const adapterCache = new Map<string, HarnessAdapter>();
    const moduleOwned: HarnessAdapter[] = [];
    const provided = this.moduleAgents.get(agent.name);
    const wrapAdapter = (name: string): HarnessAdapter => {
      // A module's agent runs on its own adapter, whatever a turn's run names.
      if (provided && provided.agent === agent) return provided.adapter;
      const cached = adapterCache.get(name);
      if (cached) return cached;
      let base = launched ? launched.adapter(name) : this.agentHarness(agent, name);
      let perOpenEnv = sessionEnv;
      if (!launched && (sessionEnv || isolatedPosture)) {
        if (sessionEnv) {
          const refused = sessionEnvRefused(name, base.sessionEnv);
          if (refused) throw new Error(`launch_unsupported: ${refused}; this session's env cannot apply there`);
        }
        if (base.sessionEnv === 'own-process' && typeof base.ownProcess === 'function') {
          base = base.ownProcess({ env: sessionEnv ?? {}, ...(cwd !== undefined ? { cwd } : {}) });
          if (!this.sharedAdapter(base)) moduleOwned.push(base);
          perOpenEnv = undefined;
        }
      }
      let wrapped = !launched && (pinnedCwd || perOpenEnv) ? withLaunch(base, pinnedCwd, perOpenEnv) : base;
      if (extraInstr) wrapped = withExtraInstructions(wrapped, extraInstr);
      if (sessionDisallowed && sessionDisallowed.length > 0) wrapped = withDisallowedTools(wrapped, sessionDisallowed);
      if (isolatedPosture) wrapped = withIsolatedPosture(wrapped);
      adapterCache.set(name, wrapped);
      return wrapped;
    };
    // Feature `models` (docs/design/session-placement §2.3; PL-2, PL-4): a catalog name resolved here runs on an adapter
    // object of its own per process settings (the same id): `'open'` gives them to each open (the session's own CLI
    // child), `'own-process'` to a harness process of this session's own (it ends with the lane). A turn whose name
    // needs other settings gets another object, so the lane closes the binding and opens it again on the same native
    // session (`resume`). The settings are never logged or written (PL-2).
    const modelAdapters = new Map<string, { settings: ModelProcessSettings; adapter: HarnessAdapter }>();
    const modelAdapter = (name: string, m: ModelProcessSettings): HarnessAdapter => {
      const cur = modelAdapters.get(name);
      if (cur && sameModelProcess(cur.settings, m)) return cur.adapter;
      const how = innerAdapter(this.harness(name)).modelLaunch;
      const raw = this.agentHarness(agent, name);
      // The session's launch env under the resolved one: the resolver's variables win (as on an executor, PL-8), so a
      // launch's endpoint never receives the resolver's key. Applied innermost, after every env layer of the session.
      const launchEnv = { ...(pinned?.env ?? {}), ...(sessionEnv ?? {}) };
      const env = { ...launchEnv, ...m.env };
      let base: HarnessAdapter;
      if (how === 'open') {
        if (Object.keys(launchEnv).length) {
          const refused = sessionEnvRefused(name, raw.sessionEnv);
          if (refused) throw new Error(`launch_unsupported: ${refused}; this session's env cannot apply there`);
        }
        base = new ModelLaunchHarness(raw, { ...m, env });
      } else {
        if (how !== 'own-process' || typeof raw.ownProcess !== 'function') throw new Error(`model_unavailable: ${name} on this machine cannot take a resolved model's settings`);
        base = raw.ownProcess({ env, ...(cwd !== undefined ? { cwd } : {}), unsetEnv: [...m.unset], launchArgs: [...m.launchArgs] });
        if (!this.sharedAdapter(base)) moduleOwned.push(base);
      }
      if (pinned?.cwd !== undefined || pinnedCwd) base = withLaunch(base, pinned?.cwd ?? pinnedCwd, undefined);
      if (extraInstr) base = withExtraInstructions(base, extraInstr);
      if (sessionDisallowed && sessionDisallowed.length > 0) base = withDisallowedTools(base, sessionDisallowed);
      if (isolatedPosture) base = withIsolatedPosture(base);
      const wrapped = base;
      modelAdapters.set(name, { settings: m, adapter: wrapped });
      return wrapped;
    };
    // Feature `models`: a placed session (`@<machine>/<target>`) whose set-time check there said its new name needs
    // another harness process (`place.check` `process: "differs"`) runs the next turn on another object (the same id),
    // so the lane closes the binding and opens it again with `resume` (the open carries the name). Otherwise the
    // binding takes the turn's name, and an executor that answers `reopen_needed` is reopened by the remote module.
    const placedOpened = new Map<string, { named: string | undefined; adapter: HarnessAdapter }>();
    const placedAdapter = (name: string): HarnessAdapter => {
      const base = wrapAdapter(name);
      const named = this.placedNamedOf(sessionKey, name);
      const cur = placedOpened.get(name);
      if (!cur) {
        placedOpened.set(name, { named, adapter: base });
        return base;
      }
      if (cur.named === named) return cur.adapter;
      if (named !== undefined && this.remoteReopen.get(sessionKey) === named) {
        this.remoteReopen.delete(sessionKey);
        const next = sameAdapter(base);
        placedOpened.set(name, { named, adapter: next });
        return next;
      }
      cur.named = named;
      return cur.adapter;
    };
    // Feature `session.config` (PL-4): a harness that cannot switch its model in-process but resumes
    // runs each model and effort on an adapter object of its own (the same id), so a turn planning
    // another one makes the lane close the binding and open it again on the same native session.
    const opened = new Map<string, { model: string | null; effort: string | null; adapter: HarnessAdapter }>();
    const reopenAdapter = (name: string, run: RunSpec): HarnessAdapter => {
      const base = wrapAdapter(name);
      const model = run.model ?? null;
      const effort = run.effort ?? null;
      const cur = opened.get(name);
      if (!cur) {
        opened.set(name, { model, effort, adapter: base });
        return base;
      }
      if (cur.model === model && cur.effort === effort) return cur.adapter;
      const caps = this.capsKnown(sessionKey, name);
      // In-process switching (or no resume, or not probed yet): the same binding takes it. An effort
      // alone reopens only where the harness does not say it switches (or has) one (`effortSwitch` `reopen`).
      if (!caps || caps.switchModelMidSession || !caps.resume || (cur.model === model && caps.switchEffortMidSession !== undefined)) {
        Object.assign(cur, { model, effort });
        return cur.adapter;
      }
      const next = sameAdapter(base);
      opened.set(name, { model, effort, adapter: next });
      return next;
    };
    const effectiveMcpTools = (() => {
      if (!sessionMcpTools) return agent.toolNames;
      if (!agent.toolNames) return [...sessionMcpTools];
      const allow = new Set(sessionMcpTools);
      return agent.toolNames.filter((t) => allow.has(t));
    })();
    lane = new Lane({
      sessionKey,
      // A request asked of the owner (a guest's turn, decision 15) gets its card in the owner's chat.
      // And one asked of a person who waits on this session gets it on their route (WN-6, WN-7).
      routeOf: (key) => this.knownRoute(sessionKey, key),
      // A launched session's adapters go through both: the lane uses `harnessFor` whenever it is set.
      // A created session's turns run where it was placed (`place:<key>`, feature `session.create.place`).
      harness: wrapAdapter(provided ? agent.harness : (this.placeRecord(sessionKey)?.instance ?? agent.harness)),
      // While a harness's own terminal UI holds the session, its instance is that terminal (decision 15).
      harnessFor: (name: string, run?: RunSpec) => {
        if (this.takeovers.get(sessionKey)?.instance === name) return this.takeovers.get(sessionKey)!.takeover.harness;
        if (provided) return wrapAdapter(name);
        // Feature `models`: a catalog name resolved here with process settings; a placed session's name on its machine.
        const m = this.localModels.get(sessionKey);
        if (m && m.instance === name && hasProcessSettings(m.settings)) return modelAdapter(name, m.settings);
        if (parsePlacedInstance(name)) return placedAdapter(name);
        return !run || !this.reopensLocally(name) ? wrapAdapter(name) : reopenAdapter(name, run);
      },
      // For observed sessions, an explicit `lanes.open(..., { resume })` from `adoptObservedSession` / `reopenAdopted`
      // is authoritative over any stale `session.bound` recorded during a prior ended life of that session.
      resumeFor: (id) =>
        id === 'observe'
          ? this.moduleResume.get(sessionKey) ?? this.nativeIdOf(sessionKey, id)
          : this.nativeIdOf(sessionKey, id) ?? this.moduleResume.get(sessionKey),
      // Feature `session.caps`: kept per session, so a session whose lane closed still says what it can do.
      onCaps: (caps, harnessId, assumed, version) => this.keepCaps(sessionKey, caps, harnessId, assumed, version),
      // Feature `session.info` (SI-3): record `session.started` when this open differs from the last.
      onOpened: (info) => {
        this.restoreFailures.delete(sessionKey);
        this.recordSessionStarted(sessionKey, info);
      },
      onOpenFallback: (err, run) => this.paneOpenFallback(sessionKey, agent, err, run),
      onItemDiff: (key, diff: CapturedItemDiff) => this.index.putItemDiff(key, diff),
      hub: this.hub,
      policy: this.withRunOverride(this.agentPolicy(agent), sessionKey),
      modelReviewer: this.modelReviewer,
      cwd,
      ...(this.mcp && agent.tools ? { mcp: (a: { sessionKey: string; generation: number; harnessId: string }) => this.mcp!.mcpFor(a, effectiveMcpTools) } : {}),
      onLiveEnded: (liveId, reason) => this.liveEnded(sessionKey, liveId, reason),
      liveSpeaker: (a) => this.liveSpeaker(sessionKey, a.liveId, a.atMs),
      ...this.causeHooks(sessionKey),
      ...this.requestWaitHooks(sessionKey),
      onHarnessEvent: (e) => {
        // A topic remembers its harness session id (switching back resumes it; the lane resumes from the log).
        if (e.body.t === 'session.bound' && !e.body.nativeId.startsWith('pending:')) {
          this.topics.setNativeId(sessionKey, e.body.nativeId);
          if (this.isObservedSession(sessionKey) && this.moduleResume.has(sessionKey)) {
            this.moduleResume.set(sessionKey, e.body.nativeId);
          }
        }
        this.o.onHarnessEvent?.(sessionKey, e);
      },
      onHarnessClosed: () => {
        if (this.stopped || !this.isObservedSession(sessionKey)) return;
        if (this.index.get(sessionKey)?.endedAt === undefined) return;
        const cur = this.lanes.get(sessionKey);
        if (!cur || cur !== lane) return;
        void this.closeLane(sessionKey, cur, 'observed session ended').catch((e) => this.log('warn', `${sessionKey}: closing ended observed lane failed: ${(e as Error).message}`));
      },
      // The modules' hook (topic titles); a checked turn's once its checked answers settled (U20: what a
      // module reads of it then is past the host's exit check, or held).
      onTurnCompleted: (turnId, status, checked) => this.turnCompleted(sessionKey, turnId, status, checked),
      ...(isolatedPosture ? { requireEagerOpen: true } : {}),
      // A pane-hosted session declares itself read only (`session.bound.observe`), read from the log again after a restart.
      ...(provided || this.placeRecord(sessionKey)?.pane ? { observable: true } : {}),
      hosted: !this.isObservedSession(sessionKey),
      ...this.checkHooks(sessionKey),
    });
    this.lanes.set(sessionKey, lane);
    this.laneModuleFingerprint.set(sessionKey, this.moduleLaneFingerprint(sessionKey));
    this.laneInfo.set(sessionKey, { agent, ...(agent.configured ? { cwd } : {}) });
    if (launched) this.launched.set(sessionKey, launched);
    this.moduleOwnedAdapters.set(sessionKey, moduleOwned);
    // Feature `session.placement` (PL-6): what this first open chose goes in the log with its first event
    // (a lane opened for a stray command on an unknown key records none, and leaves no session behind).
    if (!this.index.get(sessionKey)?.placed) this.unplaced.set(sessionKey, agent);
    for (const ch of this.channels) this.compose(sessionKey, ch);
    // A parked topic's lane opened again (an answer to a question it asked): it idles out like any parked one.
    if (this.topics.bySession(sessionKey)?.state === 'parked') this.idleOut(sessionKey);
    return lane;
  }

  /**
   * The agent of an interactive session. A session keeps the agent first recorded
   * for it; if that agent is no longer configured (or no longer interactive), the
   * session refuses with `agent_unavailable` instead of running the conversation
   * under another agent's cwd, profile and tools.
   */
  private agentFor(sessionKey: string, wanted: string | undefined, launch?: SessionLaunch): AgentConfig {
    const agent = this.pickAgent(sessionKey, wanted);
    // The agent and a launch are pinned together (one transaction), or the agent alone.
    // An observed (hand-opened) session never gets pinned to a configured agent.
    if (agent.configured && !this.isObservedSession(sessionKey) && this.records.agentOf(sessionKey) === undefined) {
      if (launch) this.records.pin(sessionKey, agent.name, launch);
      else this.records.setAgent(sessionKey, agent.name);
    }
    return agent;
  }

  /** `agentFor` without recording anything. */
  private pickAgent(sessionKey: string, wanted: string | undefined): AgentConfig {
    const c = this.o.config;
    const usable = (n: string | undefined) => (n !== undefined && c.agents[n]?.mode === 'interactive' ? c.agents[n] : undefined);
    const provided = (wanted !== undefined ? this.moduleAgents.get(wanted) : undefined) ?? [...this.moduleAgents.values()].find((m) => sessionKey.startsWith(`${m.agent.name}:`));
    // An observed (hand-opened) terminal session runs only on its module-provided agent, never falling through
    // to a configured or default harness (even if a previous daemon left a stale pin or modules have not started yet).
    if (this.isObservedSession(sessionKey)) {
      if (provided) return provided.agent;
      throw new LaneUnavailableError('agent_unavailable', `session ${sessionKey} is an observed terminal session; its observe agent is not available`);
    }
    const pinned = this.records.agentOf(sessionKey);
    // A module's agent (`agents.provide`): named, or its sessions' key prefix; never pinned (it is not in the config).
    if (pinned === undefined && provided) return provided.agent;
    if (pinned !== undefined) {
      const recorded = usable(pinned);
      if (recorded) return recorded;
      const why = c.agents[pinned] ? 'is a task agent now' : 'is not configured any more';
      throw new LaneUnavailableError('agent_unavailable', `session ${sessionKey} belongs to agent ${JSON.stringify(pinned)}, which ${why}; configure it again to continue this session`);
    }
    const byPrefix = Object.values(c.agents).find((a) => a.name !== c.defaultAgent && a.mode === 'interactive' && sessionKey.startsWith(`${a.name}:`));
    const agent = usable(wanted) ?? byPrefix ?? usable(c.defaultAgent);
    // FC-3: refused like a session whose agent is gone (recorded, explained), never a plain throw out of accept.
    if (!agent) throw new LaneUnavailableError('agent_unavailable', `no interactive agent for session ${sessionKey} (configure one, or a defaultAgent)`);
    return agent;
  }

  // ---- session launch (decision 7) -----------------------------------------

  /**
   * Whether `launch` may apply to a session (records nothing): within its agent's
   * `sessionParams`, and either the same as the launch the session is pinned to
   * (`same`) or for a session that does not exist yet (`applied`). Anything else is
   * `launch_conflict`: a session keeps the launch it started with (its harness
   * resumes in that cwd and config dir); another launch needs another session key.
   */
  private launchCheck(sessionKey: string, agentName: string | undefined, launch: SessionLaunch): ({ ok: true; outcome: 'applied' | 'same'; launch: SessionLaunch }) | Extract<LaunchCheck, { ok: false }> {
    if (sessionKey.startsWith('run:')) return { ok: false, code: 'launch_not_allowed', message: `${sessionKey} is a task run session; runs take their cwd and env from run.start` };
    let agent: AgentConfig;
    try {
      agent = this.pickAgent(sessionKey, agentName);
    } catch (e) {
      return { ok: false, code: e instanceof LaneUnavailableError ? e.code : 'no_agent', message: (e as Error).message };
    }
    // Whether the agent's instance can take a session env at all is what its adapter declares, also while it is unavailable.
    const checked = checkLaunch(agent, launch, () => this.sessionEnvRefusal(agent.harness));
    if (!checked.ok) return checked;
    const pinned = this.records.launchOf(sessionKey);
    if (pinned) {
      if (sameLaunch(pinned, checked.launch)) return { ok: true, outcome: 'same', launch: pinned };
      return { ok: false, code: 'launch_conflict', message: `session ${sessionKey} was launched otherwise; a session keeps its launch (use another session key)` };
    }
    if (this.sessionExists(sessionKey)) return { ok: false, code: 'launch_conflict', message: `session ${sessionKey} already exists without a launch (use another session key)` };
    return { ok: true, outcome: 'applied', launch: checked.launch };
  }

  /**
   * A session exists once it has an agent or launch row, a lane, or anything in its
   * log but topic bookkeeping (a new topic's key gets `topic.changed` before its lane
   * opens) and run-config changes (a chat's `/model` before its first message: `config.changed`).
   * The log counts for sessions of the unconfigured default agent, which never get an agent row.
   */
  private sessionExists(sessionKey: string): boolean {
    if (
      this.records.agentOf(sessionKey) !== undefined ||
      this.records.launchOf(sessionKey) ||
      this.lanes.has(sessionKey) ||
      this.restoreFailures.has(sessionKey)
    ) {
      return true;
    }
    try {
      for (const e of this.hub.log.read(sessionKey, 0)) if (e.body.t !== 'topic.changed' && e.body.t !== 'config.changed' && e.body.t !== 'session.titled') return true;
      return false;
    } catch {
      return this.index.get(sessionKey) !== undefined || this.hub.log.sessions().includes(sessionKey);
    }
  }

  /** `session.prepare`: pin an agent and a launch to a key no input has opened yet (or the same ones again). */
  prepareSession(f: SessionPrepare): Outcome {
    if (this.stopped) return fail('stopped', 'daemon is stopping');
    if (!f.sessionKey) return fail('invalid_frame', 'sessionKey is empty');
    if (f.sessionKey.startsWith('run:')) return fail('invalid_frame', `${f.sessionKey} is a task run session key (task runs use run.start)`);
    const agent = this.o.config.agents[f.agent];
    if (!agent) return fail('unknown_agent', `unknown agent ${JSON.stringify(f.agent)} (agents: ${Object.keys(this.o.config.agents).join(', ')})`);
    if (agent.mode !== 'interactive') return fail('not_interactive_agent', `agent ${f.agent} is a task agent (run.start runs it)`);
    const had = this.records.agentOf(f.sessionKey);
    if (had !== undefined && had !== f.agent) return fail('agent_conflict', `session ${f.sessionKey} belongs to agent ${had}`);
    const c = this.launchCheck(f.sessionKey, f.agent, f.launch);
    if (!c.ok) return fail(c.code, c.message);
    if (c.outcome === 'applied') {
      this.records.pin(f.sessionKey, f.agent, c.launch);
      const v = launchView(c.launch);
      this.log('info', `${f.sessionKey}: prepared for agent ${f.agent}${v.cwd ? ` in ${v.cwd}` : ''}${v.envKeys.length ? ` (env: ${v.envKeys.join(', ')})` : ''}`);
    }
    return { ok: true, value: { sessionKey: f.sessionKey, agent: f.agent, launch: launchView(c.launch), created: c.outcome === 'applied' } satisfies SessionPrepareResult };
  }

  /**
   * `session.compact` (CT-3): the harness compacts a quiet live session's context as a turn of its
   * own, from the host (`origin`), with no reply route and no context handed. Never opens a lane or
   * a harness to do it; only harnesses that declare a compaction command (`HarnessAdapter.compact`: Claude Code `/compact`).
   */
  async compactSession(f: SessionCompact, origin: Origin): Promise<Outcome> {
    if (this.stopped) return fail('stopped', 'daemon is stopping');
    if (!f.sessionKey) return fail('invalid_frame', 'sessionKey is empty');
    if (f.sessionKey.startsWith('run:')) return fail('invalid_frame', `${f.sessionKey} is a task run session (it ends with its one turn)`);
    if (f.inputId !== undefined && !HOST_INPUT_ID.test(f.inputId))
      return fail('bad_input_id', 'inputId must be 1-256 letters, digits, ".", "_", ":" or "-", starting with a letter or digit (and not ctxo_…)');
    const lane = this.lanes.get(f.sessionKey);
    if (!lane) return fail('not_live', `${f.sessionKey} has no open lane (session.compact never opens a harness to compact)`);
    // What its next turn runs on (the agent's instance, or one a preset set here moved it to).
    const run = this.sessionRun(f.sessionKey);
    if (run.compact === undefined) return fail('unsupported', `${run.harness} (${run.kind}) has no compaction command`);
    const inputId = f.inputId ?? `cmp_${randomUUID()}`;
    const input: InputRecord = {
      inputId,
      origin,
      content: [{ type: 'text', text: run.compact }],
      replyRoute: null,
      channelContext: { channel: 'host', nativeCommand: true },
    };
    const r = await lane.compact(input);
    if (!r.ok) return fail(r.reason, r.reason === 'busy' ? `${f.sessionKey} is not quiet (a turn, queued inputs, open requests or a live)` : `${f.sessionKey}: ${r.reason}`);
    if (r.disposition === 'duplicate') return { ok: true, value: { sessionKey: f.sessionKey, inputId, duplicate: true } satisfies SessionCompactResult };
    this.log('info', `${f.sessionKey}: compacting (${inputId}, turn ${r.turnId})`);
    return { ok: true, value: { sessionKey: f.sessionKey, inputId, ...(r.turnId ? { turnId: r.turnId } : {}), duplicate: false } satisfies SessionCompactResult };
  }

  /**
   * `session.prewarm`: open a known session's harness without a turn, so the input the host expects
   * soon (a reminder, a routine) does not wait for the harness to boot. Opens the lane of a session
   * the daemon has run or registered (`isOurSession`); never a task run, never an unknown key (`not_found`).
   */
  async prewarmSession(f: SessionPrewarm): Promise<Outcome> {
    if (this.stopped) return fail('stopped', 'daemon is stopping');
    if (!f.sessionKey) return fail('invalid_frame', 'sessionKey is empty');
    if (f.sessionKey.startsWith('run:')) return fail('invalid_frame', `${f.sessionKey} is a task run session (it ends with its one turn)`);
    if (!this.isOurSession(f.sessionKey))
      return fail('not_found', `${f.sessionKey} is not a session this daemon knows`);
    let lane: Lane;
    try {
      lane = await this.laneAfterClose(f.sessionKey);
    } catch (e) {
      return fail(e instanceof LaneUnavailableError ? e.code : 'unavailable', (e as Error).message);
    }
    const opened = await lane.prewarm();
    if (opened) this.log('info', `${f.sessionKey}: harness opened ahead of input (prewarm)`);
    return { ok: true, value: { sessionKey: f.sessionKey, opened } satisfies SessionPrewarmResult };
  }

  /**
   * `test.replay` (test hooks, SE-6): hand a channel message this process accepted to the
   * gateway again, as its channel redelivering it would (the envelope as emitted, stamped
   * against the running channel instance of its (channel, account)). Nothing else changes.
   */
  async testReplay(hostName: string, f: TestReplay): Promise<Outcome> {
    if (!this.testHooks) return fail('test_hooks_off', `test hooks are off (start the daemon with ${TEST_HOOKS_ENV}=1)`);
    const times = f.times ?? 1;
    if (!Number.isInteger(times) || times < 1 || times > MAX_REPLAY_TIMES) return fail('invalid_frame', `times must be an integer from 1 to ${MAX_REPLAY_TIMES}`);
    const kept = this.testHooks.find(f.inputId);
    if (!kept) return fail('not_found', `no channel message kept for ${f.inputId} (only ones this process accepted with test hooks on, for 2 h)`);
    const env = kept.env;
    const entry = this.channels.find((c) => c.adapter.id === env.channel && c.account === env.account && c.state === 'running');
    if (!entry) return fail('channel_not_running', `channel ${env.channel} (${env.account}) is not running`);
    const channelRef = channelRefOf(env);
    this.log('warn', `test hook: ${hostName} replays ${f.inputId} (${channelRef}) ${times} time(s)`);
    const results: TestReplayResult['results'] = [];
    for (let i = 0; i < times; i++) {
      const r = await this.accept(env, this.emitSource(entry));
      this.stamped(entry, env, r);
      results.push({
        action: !r.accepted ? 'refused' : r.action === 'duplicate' ? 'duplicate' : 'accepted',
        ...(r.inputId !== undefined ? { inputId: r.inputId } : {}),
        ...(!r.accepted && r.error !== undefined ? { error: r.error } : {}),
      });
    }
    return { ok: true, value: { inputId: f.inputId, channelRef, channel: env.channel, account: env.account, results } satisfies TestReplayResult };
  }

  /** `test.fault` (test hooks, SE-6): drop the responses of the next sends of a channel; clear; list. */
  testFault(hostName: string, f: TestFault): Outcome {
    if (!this.testHooks) return fail('test_hooks_off', `test hooks are off (start the daemon with ${TEST_HOOKS_ENV}=1)`);
    if (f.action === 'drop-response' && f.channel && !this.channels.some((c) => c.adapter.id === f.channel && (f.account === undefined || c.account === f.account))) {
      return fail('unknown_channel', `no channel ${f.channel}${f.account ? ` (${f.account})` : ''}`);
    }
    const r = this.testHooks.fault(f);
    if (!r.ok) return fail('invalid_frame', r.message);
    if (f.action !== 'list') this.log('warn', `test hook: ${hostName} asked test.fault ${f.action}`);
    return { ok: true, value: r.value };
  }

  /** `inbound.redispatch` in flight, per cursor (a second request waits for the first). */
  private readonly redispatching = new Map<number, Promise<Outcome>>();

  /**
   * `inbound.redispatch`: deliver a queued host-inbound item to a session as the
   * input it was (original origin), at most once per cursor. A pending record is
   * written before the delivery and completed after it: a delivery cut off by a
   * stop is reported (`duplicate`, `interrupted`), never repeated. A delivery that
   * fails is not recorded, so the host may try another session.
   */
  redispatch(hostName: string, f: InboundRedispatch): Promise<Outcome> {
    const running = this.redispatching.get(f.cursor);
    if (running) return running.then((r) => (r.ok ? { ok: true, value: { ...(r.value as InboundRedispatchResult), duplicate: true } } : this.redispatch(hostName, f)));
    const p = this.redispatchOnce(hostName, f).finally(() => this.redispatching.delete(f.cursor));
    this.redispatching.set(f.cursor, p);
    return p;
  }

  private async redispatchOnce(hostName: string, f: InboundRedispatch): Promise<Outcome> {
    if (this.stopped) return fail('stopped', 'daemon is stopping');
    const prior = this.hostQueue.redispatched<InboundRedispatchResult & { pending?: true }>(f.cursor);
    if (prior) {
      // Not in flight here (the map would have it): a pending record is an attempt an earlier run cut off.
      const { pending, ...v } = prior;
      return { ok: true, value: { ...v, duplicate: true, ...(pending ? { interrupted: true } : {}) } satisfies InboundRedispatchResult };
    }
    const item = this.hostQueue.get(f.cursor);
    if (!item) return fail('unknown_cursor', `no host inbound item at cursor ${f.cursor} (never queued, or pruned after every consumer acked it)`);
    const by = `host:${hostName}`;
    let recorded = false;
    let agent: string | undefined;
    try {
      const r = await this.ingress.redispatch(item, {
        by,
        ...(f.agent !== undefined ? { agent: f.agent } : {}),
        ...(f.session !== undefined ? { session: f.session } : {}),
        ...(f.launch !== undefined ? { launch: f.launch } : {}),
        ...(f.history === false ? { history: false } : {}),
        beforeDeliver: (d, inputId, launch) => {
          // The session's own agent: a named agent must match it (as session.prepare checks).
          const had = this.laneInfo.get(d.sessionKey)?.agent.name ?? this.records.agentOf(d.sessionKey);
          if (f.agent !== undefined && had !== undefined && had !== f.agent) return { ok: false, code: 'agent_conflict', message: `session ${d.sessionKey} belongs to agent ${had}` };
          agent = had ?? d.agent;
          const pending = {
            cursor: item.cursor,
            of: item.input.inputId,
            inputId,
            sessionKey: d.sessionKey,
            ...(agent ? { agent } : {}),
            on: d.on === 'dispatch' ? 'dispatch' : 'context',
            ...(launch ? { launch } : {}),
            at: Date.now(),
            by,
            duplicate: false,
            pending: true,
          };
          // A concurrent request on another connection for this cursor waits on the map, so this is the first.
          recorded = this.hostQueue.recordRedispatch(item.cursor, pending);
          return recorded ? { ok: true } : { ok: false, code: 'conflict', message: `cursor ${item.cursor} is being redispatched` };
        },
      });
      if (!r.ok) {
        if (recorded) this.hostQueue.dropRedispatch(item.cursor);
        return fail(r.code === 'task_agent' ? 'not_interactive_agent' : r.code, r.message);
      }
      const res = r.outcome.result;
      const refused = r.outcome.unavailable ? fail(r.outcome.unavailable.code, r.outcome.unavailable.message) : res && !res.ok ? fail(res.reason, `session ${r.delivery.sessionKey} refused the input: ${res.reason}`) : undefined;
      if (refused) {
        this.hostQueue.dropRedispatch(item.cursor);
        return refused;
      }
      const value: InboundRedispatchResult = {
        cursor: item.cursor,
        of: item.input.inputId,
        inputId: r.inputId,
        sessionKey: r.delivery.sessionKey,
        ...(agent ? { agent } : {}),
        on: r.delivery.on === 'dispatch' ? 'dispatch' : 'context',
        ...(r.launch ? { launch: r.launch } : {}),
        ...(res?.ok && res.disposition !== undefined ? { disposition: res.disposition } : {}),
        at: Date.now(),
        by,
        duplicate: false,
      };
      this.hostQueue.finishRedispatch(item.cursor, value);
      this.log('info', `host ${hostName} redispatched inbound ${item.cursor} (${item.input.inputId}) to ${value.sessionKey}`);
      return { ok: true, value };
    } catch (e) {
      if (recorded) this.hostQueue.dropRedispatch(item.cursor);
      throw e;
    }
  }

  /**
   * The adapters one launched session opens, built lazily per instance and kept
   * (the lane compares adapters by identity: a new object each time would restart
   * the harness every turn). The env reaches each as its adapter declares
   * (`HarnessAdapter.sessionEnv`): through the open args (Claude Code), or on a process
   * of the session's own (`ownProcess`: a Codex app-server over stdio), disposed with
   * the lane; an instance that can do neither refuses the session (`launch_unsupported`).
   */
  private launchAdapters(agent: AgentConfig, launch: SessionLaunch): LaunchAdapters {
    const c = this.o.config;
    const env = launch.env ?? {};
    const hasEnv = Object.keys(env).length > 0;
    const cwd = launch.cwd ?? agent.cwd;
    const cache = new Map<string, HarnessAdapter>();
    const owned: HarnessAdapter[] = [];
    const adapter = (name: string): HarnessAdapter => {
      const key = this.o.harness ? '' : name;
      let a = cache.get(key);
      if (a) return a;
      // A configured instance, or a placed one (`@<machine>/<target>`, feature session.create.place) that `harness()` builds.
      if (!this.o.harness && !c.harnesses[name] && !parsePlacedInstance(name)) throw new Error(`unknown harness instance ${JSON.stringify(name)}`);
      let base = this.harness(name);
      let perOpen: Record<string, string> | undefined = hasEnv ? env : undefined;
      if (hasEnv) {
        const refused = sessionEnvRefused(name, base.sessionEnv);
        if (refused) throw new Error(`launch_unsupported: ${refused}; this session's env cannot apply there`);
        if (base.sessionEnv === 'own-process' && typeof base.ownProcess === 'function') {
          // The env reaches only this session's own process, which ends with the lane.
          base = base.ownProcess({ env, ...(cwd !== undefined ? { cwd } : {}) });
          if (!this.sharedAdapter(base)) owned.push(base);
          perOpen = undefined;
        }
      }
      // Any instance (a session's preset may name another than the agent's) runs as the agent.
      a = withLaunch(withAgent(base, agent, agent.cwd), cwd, perOpen);
      cache.set(key, a);
      return a;
    };
    return {
      adapter,
      owns: () => owned.length > 0,
      dispose: async () => {
        await Promise.all(owned.map((a) => within(this.harnessCall(a, 'dispose'), 3000)));
      },
    };
  }

  /**
   * The adapter an agent's sessions open on an instance (default: its own; a session's preset may
   * name another), with the agent's cwd and instructions.
   */
  private agentHarness(agent: AgentConfig, name: string = agent.harness): HarnessAdapter {
    if (this.o.harness || !agent.configured) return this.harness(name);
    const key = `${agent.name}\u0000${name}`;
    let a = this.agentAdapters.get(key);
    if (!a) {
      a = withAgent(this.harness(name), agent, agent.cwd);
      this.agentAdapters.set(key, a);
    }
    return a;
  }

  /**
   * A module's agent (`KernelContext.agents.provide`): its sessions run on `adapter` with the
   * deployment's policy, no profile, instructions or tools; not a chat agent. Refused when the config
   * has an agent of that name.
   */
  provideAgent(name: string, adapter: HarnessAdapter): void {
    if (!INSTANCE_NAME_RE.test(name)) throw new Error(`agents.provide: ${JSON.stringify(name)} is not an agent name`);
    if (this.o.config.agents[name]) throw new Error(`agents.provide: the config has an agent named ${name}; a module cannot provide one with that name`);
    this.moduleAgents.set(name, { agent: { name, harness: adapter.id, mode: 'interactive', tools: false, configured: false }, adapter });
  }

  /** Configured agents plan their own harness, model, effort and (when set) profile; the policy's profile otherwise. */
  private agentPolicy(agent: AgentConfig): FullPolicy {
    if (this.o.policy?.plan) return this.policy;
    const provided = this.moduleAgents.get(agent.name);
    if (provided && provided.agent === agent) {
      // A module's agent (`agents.provide`, e.g. `observe`) runs on its own adapter, never the
      // daemon's default harness or model: keep only the policy's profile so its turns do not
      // claim a planned model they cannot impose.
      const policy = this.policy;
      return {
        ...policy,
        plan: async (draft) => {
          const p = await policy.plan(draft);
          return { harness: agent.harness, model: '', profile: p.profile };
        },
      };
    }
    if (!agent.configured) return this.policy;
    const policy = this.policy;
    const inst = this.o.config.harnesses[agent.harness]!;
    return {
      ...policy,
      plan: async (draft) => {
        const p = await policy.plan(draft);
        // Preserve the captured open profile on a self-wake so `agent.profile` neither escalates a
        // downgraded session nor breaks an owner-upgraded session on a fixed-profile harness (`ID-6`, `WN-3`),
        // and never let `agent.profile` upgrade a non-owner turn under `policy.agentOwner` (`TN-7`).
        const isSelfWake = draft.inputs.length > 0 && draft.inputs.every((i) => trustedWakeStanding(i)?.kind === 'self');
        // CK-3 defense-in-depth: never let `agent.profile` escalate a client-key turn beyond the key's allowed permissionModes.
        const clientInputs = draft.inputs.map((i) => clientKeyIdOfOrigin(i.origin)).filter((x): x is string => x !== undefined);
        let clientDisallowsAgentProfile = false;
        if (clientInputs.length > 0 && agent.profile !== undefined) {
          for (const cid of clientInputs) {
            const ck = this.clientKeys.getById(cid);
            const allowed = ck?.bounds?.permissionModes ?? DEFAULT_CLIENT_KEY_PERMISSION_MODES;
            if (!allowed.includes(agent.profile)) {
              clientDisallowsAgentProfile = true;
              break;
            }
          }
        }
        const forcePolicyProfile =
          isSelfWake ||
          clientDisallowsAgentProfile ||
          (this.o.config.policy.agentOwner && p.profile === 'restricted');
        return { ...agentRun(agent, inst), profile: forcePolicyProfile ? p.profile : (agent.profile ?? p.profile) };
      },
    };
  }

  /**
   * A task run's RunSpec (feature `run.overrides`): the agent's instance, model and effort, or
   * those `overrides.preset` gives (`namedRuns`); `overrides.model` / `effort` over them (passed
   * through); the profile `overrides.profile`, else the agent's, else `restricted`. `bad_override`
   * when no preset of that name is given (none configured, or no module provides presets), a value
   * is not a plain token, or (with a `profile` or `preset` override) the profile is neither one the
   * run's instance defines nor built in: never a silent fallback.
   */
  private runSpec(agent: AgentConfig, o: RunOverrides | undefined): { ok: true; spec: RunSpec } | { ok: false; code: string; message: string } {
    const c = this.o.config;
    const bad = (message: string) => ({ ok: false as const, code: 'bad_override', message });
    for (const k of ['model', 'effort', 'profile', 'preset'] as const) {
      const v = o?.[k];
      if (v !== undefined && !OVERRIDE_VALUE.test(v)) return bad(`overrides.${k} must be 1-256 characters without whitespace`);
    }
    let inst = c.harnesses[agent.harness];
    if (!inst) return { ok: false, code: 'harness_unavailable', message: `agent ${agent.name}: unknown harness instance ${agent.harness}` };
    let preset: NamedRun | undefined;
    if (o?.preset !== undefined) {
      // What the module providing the presets gives for the name (none: `unknown preset …`, saying why).
      preset = this.namedRuns.get(o.preset);
      if (!preset) return bad(this.namedRuns.unknown(o.preset));
      inst = c.harnesses[preset.harness]!;
    }
    const profileName = o?.profile ?? preset?.profile ?? agent.profile ?? (preset ? undefined : agent.presetProfile) ?? 'restricted';
    if ((o?.profile !== undefined || preset?.profile !== undefined || agent.presetProfile !== undefined || inst.name !== agent.harness) && !Object.hasOwn(inst.profiles, profileName) && !(BUILTIN_PROFILES as readonly string[]).includes(profileName)) {
      const own = Object.keys(inst.profiles);
      return bad(`profile ${JSON.stringify(profileName)} is not defined on harness instance ${inst.name} (${own.length ? `its profiles: ${own.join(', ')}; ` : ''}built in: ${BUILTIN_PROFILES.join(', ')})`);
    }
    const rp = remoteLaunchOf(inst)?.profiles?.[profileName];
    const model = o?.model ?? preset?.model ?? (preset ? undefined : agent.model) ?? rp?.model ?? inst.run.model;
    const effort = o?.effort ?? preset?.effort ?? (preset ? undefined : agent.effort) ?? rp?.effort ?? inst.run.effort;
    const mode = rp?.mode;
    const profile = rp?.profile ?? profileName;
    return {
      ok: true,
      spec: {
        harness: inst.name,
        model,
        ...(effort !== undefined ? { effort } : {}),
        ...(mode !== undefined ? { mode } : {}),
        profile,
      },
    };
  }

  /** A task run's input gets a routing record like a channel input's (EX-7): `explain` names its run and the host's correlation id. */
  private recordRunInput(r: { input: InputRecord; runId: string; agent: string; sessionKey: string; rejected?: { code: string; message?: string } }): void {
    const o = r.input.origin;
    this.router.record({
      inputId: r.input.inputId,
      tableVersions: [],
      matched: [{ bindingId: RUN_RULE, source: 'host', on: 'dispatch', agent: r.agent, sessionKey: r.sessionKey, ...(r.rejected ? { rejected: r.rejected } : {}) }],
      principal: o.principal?.id ?? null,
      evidence: o.evidence,
      ...(r.input.source ? { source: r.input.source } : {}),
      at: Date.now(),
      run: { runId: r.runId, ...(r.input.correlation !== undefined ? { correlation: r.input.correlation } : {}) },
    });
  }

  /**
   * The lane of one task run: its own harness adapter, built for this run with the
   * request env over the instance's (the child's environment only), the run's cwd,
   * its RunSpec (the agent's with the request's overrides), and no retry of an
   * unconsumed input.
   */
  private openRunLane(r: { runId: string; sessionKey: string; agent: AgentConfig; spec: RunSpec; cwd: string; env: Record<string, string>; turnId: string }): { lane: Lane; dispose(): Promise<void> } {
    const c = this.o.config;
    // The spec's instance: the agent's, or the one an `overrides.preset` names (the run still runs as the agent).
    const inst = c.harnesses[r.spec.harness];
    if (!inst) throw new Error(`agent ${r.agent.name}: unknown harness instance ${r.spec.harness}`);
    // AGENTS_IO_RUN_ID lets a host command run in the workspace tie itself to this run. There is no
    // per-run provenance variable: it was a constant the host that started the run already knows (decision 13).
    const env = { ...r.env, AGENTS_IO_RUN_ID: r.runId };
    let adapter: HarnessAdapter;
    let own: HarnessAdapter | undefined;
    if (this.o.harness) adapter = this.o.harness;
    else {
      // The instance's adapter built for this run: the env joins the instance's (under its configured config dir, which
      // a run cannot replace) and reaches only this run's child. An adapter that shares one process between sessions
      // sets up one of the run's own (`ownProcess`: a Codex app-server over stdio), which ends with it.
      const fresh = this.build({ ...inst, cwd: r.cwd, env: { ...inst.env, ...env } } as HarnessInstance);
      const built = typeof fresh.ownProcess === 'function' ? fresh.ownProcess({ env: {}, cwd: r.cwd }) : fresh;
      // Disposed when the run ends, unless it is a module instance's adapter, which every session of the instance shares.
      if (!this.sharedAdapter(built)) own = built;
      adapter = withAgent(built, r.agent, r.cwd);
    }
    const spec = r.spec;
    let firstTurn = true;
    const lane = new Lane({
      sessionKey: r.sessionKey,
      harness: adapter,
      hub: this.hub,
      policy: { ...this.policy, plan: async () => spec },
      modelReviewer: this.modelReviewer,
      cwd: r.cwd,
      requeueLimit: 0,
      // A question asked of the run's person waiter gets its card on their route (WN-6).
      routeOf: (key) => this.knownRoute(r.sessionKey, key),
      ...this.checkHooks(r.sessionKey),
      newId: (p) => {
        if (p === 'turn' && firstTurn) {
          firstTurn = false;
          return r.turnId;
        }
        return `${p}_${randomUUID()}`;
      },
      ...(this.mcp && r.agent.tools ? { mcp: (a: { sessionKey: string; generation: number; harnessId: string }) => this.mcp!.mcpFor(a, r.agent.toolNames) } : {}),
      ...this.causeHooks(r.sessionKey),
      ...this.requestWaitHooks(r.sessionKey),
      onHarnessEvent: (e) => this.o.onHarnessEvent?.(r.sessionKey, e),
      onItemDiff: (key, diff: CapturedItemDiff) => this.index.putItemDiff(key, diff),
      onCaps: (caps, harnessId, assumed, version) => this.keepCaps(r.sessionKey, caps, harnessId, assumed, version),
    });
    this.lanes.set(r.sessionKey, lane);
    this.laneInfo.set(r.sessionKey, { agent: r.agent, cwd: r.cwd });
    for (const ch of this.channels) this.compose(r.sessionKey, ch);
    return {
      lane,
      dispose: async () => {
        await within(lane.close('run ended').catch(() => undefined), 8000);
        await within(lane.whenIdle(), 3000);
        const comps = this.sessionCompositors.get(r.sessionKey) ?? [];
        await within(Promise.all(comps.map((x) => x.stop())), 5000);
        this.sessionCompositors.delete(r.sessionKey);
        for (const x of comps) this.compositors.splice(this.compositors.indexOf(x), 1);
        this.lanes.delete(r.sessionKey);
        this.laneInfo.delete(r.sessionKey);
        if (own) await within(this.harnessCall(own, 'dispose'), 3000);
      },
    };
  }

  // ---- agent messaging: cause chains, the outbound index, explain (docs/design/agent-messaging) ----

  /** Lane options every session gets: the loop guard (`policy.loopGuard`) and the cause index. */
  private causeHooks(sessionKey?: string): Pick<LaneOptions, 'loopGuard' | 'onLoopGuard' | 'onCause'> {
    const base = this.o.config.policy.loopGuard;
    const baseExempt = typeof base.exemptPrincipals === 'function' ? undefined : base.exemptPrincipals;
    const baseGetter = typeof base.exemptPrincipals === 'function' ? base.exemptPrincipals : undefined;
    const loopGuard = sessionKey
      ? {
          ...base,
          exemptPrincipals: () => {
            const dyn = this.moduleSessionExempt.get(sessionKey);
            const fromBase = baseGetter ? baseGetter() : baseExempt;
            if (!dyn?.length) return fromBase;
            if (!fromBase?.length) return dyn;
            return [...new Set([...fromBase, ...dyn])];
          },
        }
      : base;
    return {
      loopGuard,
      onCause: ({ sessionKey: sk, input }) => this.records.putCause(causeRecord(sk, input)),
      onLoopGuard: (a) => this.loopGuarded(a.sessionKey, a.input, a.trip),
    };
  }

  /**
   * An input tripped (or in observe mode, would have tripped) the loop guard in `sessionKey`:
   * its cause record and routing explanation say so, and the session whose turn produced it
   * (when this daemon knows it) gets a notice too. Nothing is sent to any channel: a breaker
   * that talks may feed the agent on the other side.
   */
  private loopGuarded(sessionKey: string, input: InputRecord, trip: LoopGuardTrip): void {
    if (trip.wouldLimit) {
      this.loopGuardObserved.total++;
      this.loopGuardObserved[trip.tripped]++;
    }
    if (input.cause) this.records.putCause({ ...causeRecord(sessionKey, input), loopGuard: trip });
    const e = this.router.explain(input.inputId);
    if (e) this.router.record({ ...e, loopGuard: trip });
    const what = trip.tripped === 'hops' ? `hop ${trip.hop} over the limit of ${trip.limit}` : `${trip.peer} started ${trip.count} turns there (limit ${trip.limit})`;
    if (trip.wouldLimit) {
      const details =
        trip.tripped === 'hops'
          ? `tripped=hops hop=${trip.hop} limit=${trip.limit}`
          : `tripped=pair peer=${trip.peer} count=${trip.count} limit=${trip.limit}`;
      this.log('warn', `loop guard would_limit (observe): inputId=${input.inputId} session=${sessionKey} ${details}; turn NOT stopped`);
    } else {
      this.log('warn', `loop guard: input ${input.inputId} in ${sessionKey} did not start a turn (${what}); recorded as context`);
    }
    const from = input.cause?.from;
    if (!from || from.sessionKey === sessionKey || !this.isOurSession(from.sessionKey)) return;
    const message = trip.wouldLimit
      ? `loop guard (observe / would_limit): what turn ${from.turnId} sent reached ${sessionKey} as input ${input.inputId} (${what}); observed only, turn NOT stopped`
      : `loop guard: what turn ${from.turnId} sent reached ${sessionKey} as input ${input.inputId} and did not start a turn there (${what}); recorded as context`;
    this.hub.append(from.sessionKey, {
      ts: Date.now(),
      level: 'primary',
      audience: 'status',
      durability: 'durable',
      visibility: 'operators',
      body: { t: 'notice', code: 'loop_guard', message },
    });
  }

  /** The agent a session runs (its lane's, else the one recorded for it). */
  private agentOfSession(sessionKey: string): string | undefined {
    return this.laneInfo.get(sessionKey)?.agent.name ?? this.records.agentOf(sessionKey);
  }

  /**
   * Outbox `atSend`: the sending turn's provenance when the delivery starts, or the external client
   * that sends it. Taken at send time, not at settle, and kept in the in-flight mark: the lane may be
   * closed by then (a parked topic, a stop) and a recovered echo must still carry the turn's flags
   * (EX-5, never laundered); a send settled after a restart still names its client (EX-8).
   */
  private sendTime(d: { operationId: string; sessionKey: string; turnId?: string }): SendTime | undefined {
    const provenance = this.provenanceAtSend(d);
    const external = this.externalSends.get(d.operationId);
    const backend = this.backendSends.get(d.operationId);
    return provenance || external || backend !== undefined ? { ...(provenance ? { provenance } : {}), ...(external ? { external } : {}), ...(backend !== undefined ? { backend } : {}) } : undefined;
  }

  /** The sending turn's provenance (chain and flags), while its lane is open or just closed. */
  private provenanceAtSend(d: { sessionKey: string; turnId?: string }): OutboundRecord['provenance'] {
    if (d.turnId === undefined) return undefined;
    // A closed lane's turns: what its renderers flush while it closes is still that turn's.
    const p = this.lanes.get(d.sessionKey)?.provenance(d.turnId) ?? this.closedProvenance.get(`${d.sessionKey}\u0000${d.turnId}`);
    return p ? { external: p.external, watched: p.watched, group: p.group, ...(p.cause ? { cause: p.cause } : {}) } : undefined;
  }

  /**
   * Outbox `onSettled`: every settled delivery, with the turn and the turn's chain (as at send time) when a turn made it,
   * or the inputs it answers (a system reply). Part of the settlement's transaction (DL-1): an error here fails it.
   */
  private indexOutbound(d: { sessionKey: string; turnId?: string; inputIds?: string[] }, rec: DeliveryRecord, atSend?: SendTime): void {
    const p = atSend?.provenance ?? this.provenanceAtSend(d);
    const external = atSend?.external ?? this.externalSends.get(rec.operationId);
    const backend = atSend?.backend ?? this.backendSends.get(rec.operationId);
    const agent = this.agentOfSession(d.sessionKey);
    this.records.putOutbound({
      operationId: rec.operationId,
      channel: rec.route.channel,
      ...(rec.providerMessageId !== undefined ? { providerMessageId: rec.providerMessageId } : {}),
      ...(rec.providerMessageIds?.length ? { providerMessageIds: rec.providerMessageIds } : {}),
      sessionKey: d.sessionKey,
      ...(d.turnId !== undefined ? { turnId: d.turnId } : {}),
      ...(agent !== undefined ? { agent } : {}),
      route: rec.route,
      result: rec.status,
      ...(d.turnId === undefined && d.inputIds?.length ? { inputIds: [...d.inputIds] } : {}),
      ...(p ? { provenance: p } : {}),
      ...(external ? { external } : {}),
      ...(backend !== undefined ? { backend } : {}),
      at: Date.now(),
    });
  }

  /** The outbound index: the turn of ours that sent `(channel, message id)`. */
  private recoverSend(channel: string, id: string): ProducingTurn | undefined {
    const r = this.records.outboundByMessage(channel, id);
    if (!r?.turnId) return undefined;
    const agent = r.agent ?? this.o.config.defaultAgent ?? 'default';
    return { from: { agent, sessionKey: r.sessionKey }, turnId: r.turnId, ...(r.provenance ? { provenance: r.provenance } : {}) };
  }

  /**
   * `KernelContext.causeOf`: the cause `sendCause` gives a send of the turn, only for a turn the
   * session's open lane knows (a module never gets a cause made up for an unknown turn id).
   */
  turnCause(sessionKey: string, turnId: string): { hop: number; chain: string } | undefined {
    return this.lanes.get(sessionKey)?.provenance(turnId) ? this.sendCause(sessionKey, turnId) : undefined;
  }

  /** `SendOp.cause` of an agent-authored send: the hop a recipient sees, and the chain as an opaque id. */
  private sendCause(sessionKey: string, turnId: string | undefined): { hop: number; chain: string } | undefined {
    if (turnId === undefined) return undefined;
    const c = this.lanes.get(sessionKey)?.provenance(turnId)?.cause;
    return { hop: (c?.hop ?? 0) + 1, chain: opaqueChain(c?.chain ?? turnId) };
  }

  /**
   * `explain`: an input's routing record; else, given a delivery's operationId, the turn that
   * made it and that turn's inputs (EX-2); with `chain`, an agent input back to its root.
   */
  explain(id: string, chain = false): Outcome {
    if (chain) {
      const c = this.explainChain(id);
      return c ? { ok: true, value: c } : fail('unknown_input', `no record of input ${id} (unknown, or older than the retention)`);
    }
    const e = this.router.explain(id);
    // A loop-guard trip is recorded by the lane, possibly before the routing record is (re)written: the cause index keeps it.
    const trip = e && !e.loopGuard ? this.records.causesOf(id).find((r) => r.loopGuard)?.loopGuard : undefined;
    if (e) return { ok: true, value: trip ? { ...e, loopGuard: trip } : e };
    const fx = this.explainEffect(id);
    if (fx) return { ok: true, value: fx };
    const c = this.explainChain(id);
    return c ? { ok: true, value: c } : fail('unknown_input', `no routing record or delivery for ${id} (unknown, or older than the retention)`);
  }

  /** A side effect by its operationId (as `delivery.settled` names it): session, turn, and the turn's triggering inputs. */
  explainEffect(operationId: string): EffectExplanation | undefined {
    const r = this.records.outboundByOperation(operationId);
    if (!r) return undefined;
    return {
      operationId,
      sessionKey: r.sessionKey,
      ...(r.turnId !== undefined ? { turnId: r.turnId } : {}),
      inputIds: r.turnId !== undefined ? this.turnInputs(r.sessionKey, r.turnId) : (r.inputIds ?? []),
      route: r.route,
      result: r.result,
      ...(r.providerMessageId !== undefined ? { providerMessageId: r.providerMessageId } : {}),
      at: r.at,
      ...(r.external ? { external: r.external } : {}),
      ...(r.backend !== undefined ? { backend: r.backend } : {}),
    };
  }

  /** The inputs that triggered a turn (started with, or steered in), without the context handed ahead of them. */
  private turnInputs(sessionKey: string, turnId: string): string[] {
    const events = this.hub.log.read(sessionKey, 0);
    const context = new Set<string>();
    const ids: string[] = [];
    for (const e of events) {
      const b = e.body;
      if (b.t === 'input.admitted' && b.disposition === 'observe_only') context.add(b.inputId);
      else if ((b.t === 'turn.started' || b.t === 'turn.adopted') && b.turnId === turnId) ids.push(...b.inputIds);
      else if (b.t === 'input.admitted' && b.disposition === 'steer' && e.turnId === turnId) ids.push(b.inputId);
    }
    return [...new Set(ids)].filter((id) => !context.has(id) && !id.startsWith('ctxo_') && !isHandedContext(id, context));
  }

  /** The turn an input triggered in a session, if one did. */
  private turnOfInput(sessionKey: string, inputId: string): string | undefined {
    for (const e of this.hub.log.read(sessionKey, 0)) {
      const b = e.body;
      if ((b.t === 'turn.started' || b.t === 'turn.adopted') && b.inputIds.includes(inputId)) return b.turnId;
      if (b.t === 'input.admitted' && b.disposition === 'steer' && b.inputId === inputId && e.turnId) return e.turnId;
    }
    return undefined;
  }

  /**
   * `explain --chain`: from an input along `cause.from` (the turn that produced it, that
   * turn's highest-hop triggering input, …) back to the root at hop 0. Stops where the chain
   * is broken (`basis: none`, or `declared` by another deployment) or a record is gone.
   */
  explainChain(inputId: string): ChainExplanation | undefined {
    const links: ChainLink[] = [];
    let cur = inputId;
    let session: string | undefined;
    let end: ChainExplanation['end'] = 'unknown';
    for (let n = 0; n < 64; n++) {
      const ex = this.router.explain(cur);
      const rec: Omit<CauseRecord, 'at'> | undefined =
        this.causeIn(cur, session) ??
        (ex?.cause ? { inputId: cur, sessionKey: session ?? ex.matched[0]?.sessionKey ?? '', principal: ex.principal, cause: ex.cause, ...(ex.loopGuard ? { loopGuard: ex.loopGuard } : {}) } : undefined);
      const sessionKey = rec?.sessionKey || session || ex?.matched.find((m) => m.sessionKey)?.sessionKey;
      if (!rec) {
        // No cause: a human, host or system input — the root — when we know of it at all.
        if (!ex && links.length === 0) return undefined;
        const turnId = sessionKey ? this.turnOfInput(sessionKey, cur) : undefined;
        links.push({ inputId: cur, hop: 0, ...this.where(sessionKey), principal: ex?.principal ?? null, ...(turnId ? { turnId } : {}), ...(ex?.run ? { run: ex.run } : {}) });
        end = 'root';
        break;
      }
      const turnId = sessionKey ? this.turnOfInput(sessionKey, cur) : undefined;
      const c = rec.cause;
      links.push({
        inputId: cur,
        ...(c.hop !== undefined ? { hop: c.hop } : {}),
        ...this.where(sessionKey),
        principal: rec.principal,
        ...(turnId ? { turnId } : {}),
        basis: c.basis,
        ...(rec.loopGuard ? { loopGuard: rec.loopGuard } : {}),
      });
      if (c.basis === 'none' || c.basis === 'declared' || !c.from) {
        end = 'broken';
        break;
      }
      const inputs = this.turnInputs(c.from.sessionKey, c.from.turnId);
      if (!inputs.length) break; // the producing turn's log is gone
      // The producing turn's chain is its highest-hop triggering input.
      let next = inputs[0]!;
      let best = -1;
      for (const id of inputs) {
        const h = this.records.causeOf(id, c.from.sessionKey)?.cause.hop ?? this.router.explain(id)?.cause?.hop ?? 0;
        if (h > best) {
          best = h;
          next = id;
        }
      }
      cur = next;
      session = c.from.sessionKey;
    }
    const first = this.records.causeOf(inputId)?.cause ?? this.router.explain(inputId)?.cause;
    return { inputId, ...(first?.chain !== undefined ? { chain: first.chain } : links.length === 1 && end === 'root' ? { chain: inputId } : {}), links, end };
  }

  /**
   * The cause record of `inputId` on a chain walk: in `session` (the producing turn's session)
   * when known; at the start, of the session where it started a turn, else the first recorded
   * (one envelope may reach several sessions: a dispatch and a watch).
   */
  private causeIn(inputId: string, session: string | undefined): CauseRecord | undefined {
    if (session !== undefined) return this.records.causeOf(inputId, session);
    const all = this.records.causesOf(inputId);
    return all.find((r) => this.turnOfInput(r.sessionKey, inputId) !== undefined) ?? all[0];
  }

  /** A chain link's session and, when its agent is known, its address. */
  private where(sessionKey: string | undefined): Pick<ChainLink, 'sessionKey' | 'address'> {
    if (!sessionKey) return {};
    const agent = this.agentOfSession(sessionKey);
    return { sessionKey, ...(agent !== undefined ? { address: formatAddress({ agent, sessionKey }) } : {}) };
  }

  /**
   * PB-2: why backend `id` may not use `route` (its account already the channel's), or undefined
   * when it may. The conversation must be one an input routed to it came from (any thread) or one
   * the admin registered (`backends.<id>.routes`); a reply target and `o.messageId` must each be a
   * message of that conversation the backend received or sent; `o.own` one it sent itself.
   */
  private backendMay(id: string, route: ReplyRoute, o: { messageId?: string; own?: string } = {}): string | undefined {
    const at = { channel: route.channel, account: route.account, conversationId: route.conversationId };
    const registered = (this.o.config.backends?.[id]?.routes ?? []).some((r) => r.channel === at.channel && r.account === at.account && r.conversationId === at.conversationId);
    if (!registered && !this.hostQueue.granted(id, at)) return 'the conversation is neither one it received input from nor registered for it';
    const sent = (m: string) => this.records.backendSent(at.channel, m).some((x) => x.backend === id && x.route.account === at.account && x.route.conversationId === at.conversationId);
    const known = (m: string) => this.hostQueue.grantedMessage(id, { ...at, messageId: m }) || sent(m);
    if (route.replyToMessageId !== undefined && !known(route.replyToMessageId)) return 'replyToMessageId is not a message of that conversation it received or sent';
    if (o.messageId !== undefined && !known(o.messageId)) return 'messageId is not a message of that conversation it received or sent';
    if (o.own !== undefined && !sent(o.own)) return 'providerMessageId is not a message it delivered in that conversation';
    return undefined;
  }

  /**
   * PB-2: the answer to a backend's frame outside its scope, or undefined when it is inside. One
   * code and one text whatever was wrong (no channel, another account, another conversation,
   * someone else's message): the answer tells a backend nothing about what exists here.
   */
  private backendRefusal(id: string, what: string, route: ReplyRoute, ch: RunningChannel | undefined, o: { messageId?: string; own?: string } = {}): Outcome | undefined {
    const why = ch ? this.backendMay(id, { ...route, account: ch.account }, o) : 'no running channel sends to it';
    if (why === undefined) return undefined;
    this.log('warn', `backend ${id}: ${what} to ${logText(routeKey(route))} refused (${why})`);
    return fail('route_not_allowed', 'this backend may not send to that route or message');
  }

  /**
   * PB-6: the attachments of a backend's message. Each ref must be an upload of its own or the media
   * of an item routed to it; its uploads are copied to the shared store (where adapters read). One
   * code and one text for any ref that is not its own, whether or not such a blob exists.
   */
  private async backendAttachments(id: string, what: string, route: ReplyRoute, msg: RenderedMessage): Promise<{ msg: RenderedMessage } | { refused: Outcome }> {
    if (!msg.attachments?.length) return { msg };
    const r = await this.hostBlobs.attachments(id, msg);
    if (r.ok) return { msg: r.msg };
    if (r.code === 'too_many') {
      this.log('warn', `backend ${id}: ${what} to ${logText(routeKey(route))} refused (${msg.attachments.length} attachments, at most ${MAX_ATTACHMENTS})`);
      return { refused: fail('too_many_attachments', `a message carries at most ${MAX_ATTACHMENTS} attachments`) };
    }
    // The ref is the backend's text: it goes into the log bounded and escaped (`logText`).
    this.log('warn', `backend ${id}: ${what} to ${logText(routeKey(route))} refused (attachment ${logText(r.ref)}: ${r.code === 'unknown_blob' ? 'neither its upload nor the media of an item routed to it' : 'its staged bytes do not match the ref'})`);
    return { refused: r.code === 'unknown_blob' ? fail('unknown_blob', 'an attachment is not a blob this backend uploaded or was given') : fail('blob_error', 'an attachment could not be read') };
  }

  /**
   * `deliver`: send a host's message through the outbox, idempotent per operationId (across restarts too).
   * `backend`: made with that backend's key, within its scope only (PB-2) and in its own operationId namespace.
   */
  async deliver(hostName: string, f: Extract<HostRequestFrame, { type: 'deliver' }>, backend?: string): Promise<Outcome> {
    if (this.stopped) return fail('stopped', 'daemon is stopping');
    if (!f.operationId) return fail('invalid_frame', 'operationId is empty');
    // Host operation ids get their own namespace, apart from the compositor's and the output tools';
    // each backend's are apart from the host's and from each other's (a backend id has no colon).
    const operationId = backend !== undefined ? `backend:${backend}:${f.operationId}` : `host:${f.operationId}`;
    const settled = this.outbox.get(operationId);
    if (settled) return { ok: true, value: { ...settled, operationId: f.operationId, duplicate: true } };
    const ch = this.channelFor(f.route);
    if (backend !== undefined) {
      const refused = this.backendRefusal(backend, 'deliver', f.route, ch);
      if (refused) return refused;
    }
    if (!ch) return fail('unknown_channel', this.noChannelMessage(f.route));
    let msg = f.message;
    if (backend !== undefined) {
      // PB-6: after the route check (a refused route says nothing about blobs), before anything is sent or recorded.
      const a = await this.backendAttachments(backend, 'deliver', f.route, msg);
      if ('refused' in a) return a.refused;
      msg = a.msg;
      if (this.stopped) return fail('stopped', 'daemon is stopping');
    }
    // A single-entry fallback sends as that entry's account (the adapter refuses routes of other accounts).
    // Not agent-authored (the host speaks): no `as`.
    // The host's own message: it checked it itself; the settlement says what it is (U20).
    if (backend === undefined) {
      const rec = await this.outbox.send(ch.adapter, { operationId, sessionKey: `host:${hostName}`, route: { ...f.route, account: ch.account }, msg, kind: 'host', exitChecked: true });
      return { ok: true, value: { ...rec, operationId: f.operationId, duplicate: false } };
    }
    this.backendSends.set(operationId, backend);
    // PB-8: from here until it has settled, an inbound message of this conversation waits (`settling`):
    // the channel may hand the echo in before the send returns and its message id is on record.
    let done!: () => void;
    const sending: BackendSend = { backend, channel: ch.adapter.id, conversationId: f.route.conversationId, settled: new Promise<void>((r) => (done = r)), expired: false };
    this.delivering.add(sending);
    try {
      const rec = await this.outbox.send(ch.adapter, { operationId, sessionKey: `host:${hostName}`, route: { ...f.route, account: ch.account }, msg, kind: 'host', exitChecked: true });
      return { ok: true, value: { ...rec, operationId: f.operationId, duplicate: false } };
    } finally {
      this.backendSends.delete(operationId);
      this.delivering.delete(sending);
      // Its message id, if it got one, is on record now: whoever waited goes on (`settling`, `echoPending`).
      sending.release?.();
      done();
    }
  }

  /** PB-8: the backends whose `deliver` (or final `deliver.update`) sent platform message `id` on `channel`, each once. */
  private deliveredBy(channel: string, id: string): string[] {
    return [...new Set(this.records.backendSent(channel, id).map((x) => x.backend))];
  }

  /**
   * PB-8, the echo that arrives before its delivery is recorded: when a backend deliver into the
   * conversation `env` is of is in flight, a promise that resolves once those delivers have settled
   * (their message ids are then on record), or their windows have run out (`holdOf`), or stopping
   * begins to refuse inbound. An inbound waits only where waiting can tell anything: not a click, not
   * a message this daemon is already known to have delivered, not an envelope whose evidence (as the
   * source caps it) would not let its id name our message (`mayBeEcho`), not one `Ingress` refuses
   * anyway, and not for a deliver whose window has run out. Past the window the message goes on as an
   * ordinary one: somebody's message is never swallowed because a send is slow (the backend still
   * sending is the exception, `echoPending`).
   *
   * Arrival order: while an inbound of a conversation waits, every later inbound of that conversation
   * goes behind it, also one that would not wait itself (a click). Undefined: nothing to wait for.
   */
  private settling(env: InboundEnvelope, source?: EmitSource): Promise<void> | undefined {
    // Not validated yet: an envelope without these is refused by `Ingress`.
    const loose = env as { channel?: unknown; conversation?: { id?: unknown } } | undefined;
    const channel = source?.channel ?? loose?.channel;
    const conversationId = loose?.conversation?.id;
    if (typeof channel !== 'string' || typeof conversationId !== 'string') return undefined;
    const key = `${channel}\0${conversationId}`;
    const tail = this.inboundTail.get(key);
    const waits = this.echoWaitMs > 0 ? [...this.delivering].filter((d) => !d.expired && d.channel === channel && d.conversationId === conversationId) : [];
    const own = waits.length && this.couldBeEcho(env, channel, source) ? Promise.all(waits.map((d) => this.holdOf(d))) : undefined;
    if (!tail && !own) return undefined;
    const p = Promise.all([tail, own]).then(() => undefined);
    this.inboundTail.set(key, p);
    // First of what follows `p`: the entry is gone before the inbound goes on, unless a later one took its place.
    void p.then(() => {
      if (this.inboundTail.get(key) === p) this.inboundTail.delete(key);
    });
    return p;
  }

  private get echoWaitMs(): number {
    return this.o.backendEchoWaitMs ?? BACKEND_ECHO_WAIT_MS;
  }

  /** PB-8: whether waiting for a deliver in flight can tell anything about `env` (`settling`). */
  private couldBeEcho(env: InboundEnvelope, channel: string, source?: EmitSource): boolean {
    if (errors(InboundEnvelope, env).length || !mayBeEcho(env, source)) return false;
    const known = (id: string | undefined) => id !== undefined && this.records.sentByUs(channel, id);
    return !known(env.id) && !known(env.revisionOf);
  }

  /**
   * PB-8: the promise an inbound waits on for one backend deliver in flight: resolved when it has
   * settled, when its window has run out (`backendEchoWaitMs`, counted from the first inbound that
   * waits for it; no inbound waits for it after that), or when stopping begins. One timer per
   * delivery, however many inbound messages wait.
   */
  private holdOf(d: BackendSend): Promise<void> {
    if (d.hold) return d.hold;
    const ms = this.echoWaitMs;
    let t: ReturnType<typeof setTimeout> | undefined;
    d.hold = new Promise<void>((resolve) => {
      d.release = () => {
        clearTimeout(t);
        d.expired = true;
        resolve();
      };
      t = setTimeout(() => {
        // Seen by an admin: from here an echo of this delivery is an ordinary message to everybody but the sender.
        if (this.delivering.has(d)) this.log('warn', `backend ${d.backend}'s deliver into ${d.channel} ${logText(d.conversationId)} has not settled after ${ms} ms: inbound messages of that conversation no longer wait for it; until it settles they are kept from ${d.backend} only (PB-8)`);
        d.release?.();
      }, ms);
    });
    return d.hold;
  }

  /**
   * PB-8: the backends with a deliver in flight into the conversation `env` is of, each with the
   * promise of those delivers having settled (`IngressOptions.echoPending`): `env`'s queue entry for
   * such a backend waits for it. None for a message this daemon is already known to have delivered.
   */
  private echoPending(env: InboundEnvelope): { backend: string; settled: Promise<void> }[] {
    if (!this.delivering.size) return [];
    const by = new Map<string, Promise<void>[]>();
    for (const d of this.delivering) {
      if (d.channel !== env.channel || d.conversationId !== env.conversation.id) continue;
      by.set(d.backend, [...(by.get(d.backend) ?? []), d.settled]);
    }
    if (!by.size || this.records.sentByUs(env.channel, env.id) || (env.revisionOf !== undefined && this.records.sentByUs(env.channel, env.revisionOf))) return [];
    return [...by].map(([backend, all]) => ({ backend, settled: Promise.all(all).then(() => undefined) }));
  }

  /** PB-1: the backend that delivered the message a click is on (the click's `messageId`, on the account it came in by), if one did. */
  private clickOwner(env: InboundEnvelope): string | undefined {
    for (const c of env.content) {
      if (c.type !== 'event' || c.name !== 'action' || typeof c.data.messageId !== 'string') continue;
      const by = this.records.backendSent(env.channel, c.data.messageId).find((x) => x.route.account === env.account);
      if (by) return by.backend;
    }
    return undefined;
  }

  /**
   * `deliver.update`: edit a message a host `deliver` sent, through the channel's own edit (and
   * finalize, with `final`). A final update goes through the outbox (once per operationId);
   * the others are cosmetic and not recorded.
   */
  async deliverUpdate(hostName: string, f: Extract<HostRequestFrame, { type: 'deliver.update' }>, backend?: string): Promise<Outcome> {
    if (this.stopped) return fail('stopped', 'daemon is stopping');
    if (!f.operationId) return fail('invalid_frame', 'operationId is empty');
    if (!f.providerMessageId) return fail('invalid_frame', 'providerMessageId is empty');
    const ch = this.channelFor(f.route);
    if (backend !== undefined) {
      // PB-2: only a message this backend delivered itself, in a conversation it may send to.
      const refused = this.backendRefusal(backend, 'deliver.update', f.route, ch, { own: f.providerMessageId });
      if (refused) return refused;
    }
    if (!ch) return fail('unknown_channel', this.noChannelMessage(f.route));
    const ns = backend !== undefined ? `backend:${backend}:` : 'host:';
    const adapter = ch.adapter;
    if (!adapter.edit) return fail('unsupported', `channel ${adapter.id} cannot edit a sent message`);
    let message = f.message;
    // PB-6: the attachments, after the scope check and after "the channel cannot edit": an update that
    // cannot be made copies nothing to the shared store. A final update already settled is answered as
    // the first time below: its upload may have expired since.
    if (backend !== undefined && !(f.final && this.outbox.get(`${ns}${f.operationId}`))) {
      const a = await this.backendAttachments(backend, 'deliver.update', f.route, message);
      if ('refused' in a) return a.refused;
      message = a.msg;
    }
    const route = { ...f.route, account: ch.account };
    const id = f.providerMessageId;
    const answer = (rec: { status: string; error?: string }, duplicate: boolean) =>
      ({ ok: true as const, value: { operationId: f.operationId, providerMessageId: id, status: rec.status, ...(rec.error !== undefined ? { error: rec.error } : {}), duplicate } });
    if (f.final) {
      const operationId = `${ns}${f.operationId}`;
      const settled = this.outbox.get(operationId);
      if (settled) return answer(settled, true);
      if (backend !== undefined) this.backendSends.set(operationId, backend);
      try {
        const preview = sanitizeOutboxPreview(message.text);
        const rec = await this.outbox.deliver(
          {
            operationId,
            sessionKey: `host:${hostName}`,
            route,
            kind: 'host',
            exitChecked: true,
            msg: message,
            edit: { providerMessageId: id, kind: adapter.finalize ? 'finalize' : 'edit' },
            ...(preview !== undefined ? { preview } : {}),
          },
          async () => {
            if (adapter.finalize) await adapter.finalize(route, id, message);
            else await adapter.edit!(route, id, message, { operationId, sequence: f.sequence });
            return { providerMessageId: id };
          },
        );
        return answer(rec, false);
      } finally {
        if (backend !== undefined) this.backendSends.delete(operationId);
      }
    }
    try {
      await adapter.edit(route, id, message, { operationId: `${ns}${f.operationId}`, sequence: f.sequence });
      return answer({ status: 'delivered' }, false);
    } catch (e) {
      return answer({ status: 'rejected', error: (e as Error).message }, false);
    }
  }

  /** `message.ack`: the channel's mark on a message (a reaction), for the host's own handling. */
  async ackMessage(f: Extract<HostRequestFrame, { type: 'message.ack' }>, backend?: string): Promise<Outcome> {
    if (this.stopped) return fail('stopped', 'daemon is stopping');
    if (!f.messageId) return fail('invalid_frame', 'messageId is empty');
    const ch = this.channelFor(f.route);
    if (backend !== undefined) {
      // PB-2: only a message it received or sent, in a conversation it may send to.
      const refused = this.backendRefusal(backend, 'message.ack', f.route, ch, { messageId: f.messageId });
      if (refused) return refused;
    }
    if (!ch) return fail('unknown_channel', this.noChannelMessage(f.route));
    if (!ch.adapter.acknowledge) return fail('unsupported', `channel ${ch.adapter.id} cannot mark a message`);
    try {
      await ch.adapter.acknowledge({ ...f.route, account: ch.account }, f.messageId, f.state);
    } catch (e) {
      return fail('channel_error', (e as Error).message);
    }
    return { ok: true, value: { messageId: f.messageId, state: f.state } };
  }

  /** `conversation.create`: a conversation made by the channel (a Lark group), once per operationId. */
  async createConversation(f: Extract<HostRequestFrame, { type: 'conversation.create' }>): Promise<Outcome> {
    if (this.stopped) return fail('stopped', 'daemon is stopping');
    if (!f.operationId) return fail('invalid_frame', 'operationId is empty');
    if (!f.name.trim()) return fail('invalid_frame', 'name is empty');
    const ch = this.channelFor(f);
    if (!ch) return fail('unknown_channel', this.noChannelMessage(f));
    if (!ch.adapter.createConversation) return fail('unsupported', `channel ${ch.adapter.id} cannot create a conversation`);
    const key = `${ch.adapter.id}\u0000${ch.account}\u0000${f.operationId}`;
    const prior = this.creating.get(key);
    const duplicate = prior !== undefined;
    const run = prior ?? ch.adapter.createConversation(ch.account, {
      operationId: f.operationId,
      name: f.name,
      ...(f.description !== undefined ? { description: f.description } : {}),
      ...(f.owner !== undefined ? { owner: f.owner } : {}),
      members: f.members ?? [],
    });
    if (!prior) {
      this.creating.set(key, run);
      if (this.creating.size > 256) this.creating.delete(this.creating.keys().next().value!);
      run.catch(() => this.creating.delete(key));
    }
    try {
      const { conversationId } = await run;
      return { ok: true, value: { operationId: f.operationId, channel: ch.adapter.id, account: ch.account, conversationId, duplicate } };
    } catch (e) {
      return fail('channel_error', (e as Error).message);
    }
  }

  // ---- topics (decision 6) -------------------------------------------------

  /**
   * A session refused an input because its agent is gone (`agent_unavailable`): a
   * notice and `input.rejected` in its log, a warning, and — given a route (a
   * dispatched channel message) — one short message there (local ends read their stream).
   * `decided`: a client's op id (PR-3) keeps its answer with the `input.rejected`, in one transaction.
   */
  private async refuseUnavailable(sessionKey: string, code: string, message: string, inputId: string, route: ReplyRoute | null, decided?: (e: SessionEvent) => void): Promise<void> {
    this.log('warn', `${code}: ${message}`);
    const ev = { ts: Date.now(), level: 'primary' as const, audience: 'status' as const, durability: 'durable' as const, visibility: 'participants' as const };
    this.hub.append(sessionKey, { ...ev, body: { t: 'notice', code: 'other', message: `${code}: ${message}` } });
    const rejected = { ...ev, body: { t: 'input.rejected' as const, inputIds: [inputId], reason: code } };
    if (decided) this.hub.batch(() => decided(this.hub.append(sessionKey, rejected)));
    else this.hub.append(sessionKey, rejected);
    if (route && route.channel !== 'local') {
      const text =
        code === 'agent_unavailable'
          ? 'This conversation\'s agent is not available any more, so the message was not delivered. Ask the operator to restore it.'
          : `This conversation could not be started (${code}), so the message was not delivered. Ask the operator.`;
      await this.systemReply({ route, text, operationId: `${code}:${inputId}`, sessionKey, inputId });
    }
  }

  /** A topic command's answer: one plain message on the route, through the outbox (recorded in the topic's session). */
  private async systemReply(a: { route: ReplyRoute; text: string; actions?: { id: string; label: string }[]; operationId: string; sessionKey: string; inputId?: string }): Promise<void> {
    const ch = this.channelFor(a.route);
    if (!ch) {
      // Local ends read their stream; a channel route with no instance is never sent as another account (decision 8).
      if (a.route.channel !== 'local') this.log('warn', `system reply not sent: ${this.noChannelMessage(a.route)}`);
      return;
    }
    const { replyToMessageId: _r, ...route } = { ...a.route, account: ch.account };
    // No turn wrote it: explain of its operationId names the input it answers (EX-2), indexed with its settlement.
    // A notice of the daemon's own (no agent wrote it): says what it is, not an exit check (U20).
    await this.outbox.send(ch.adapter, { operationId: a.operationId, sessionKey: a.sessionKey, ...(a.inputId !== undefined ? { inputIds: [a.inputId] } : {}), route, msg: { text: a.text, ...(a.actions?.length ? { actions: a.actions } : {}) }, kind: 'notice', exitChecked: true });
  }

  /**
   * Hand a turn's triggering inputs to the topic now current (session_rotate /
   * session_switch): the same records under new ids, queued there; `context`
   * first, as a context item. Then the conversation's messages still queued behind
   * that turn follow it (they were sent to the topic that is no longer current).
   * The turn that handed them over ends on its own. If the handover fails, the
   * conversation goes back to `from` and the turn is told to answer there.
   */
  private async handOver(from: TopicRecord, to: TopicRecord, turn: TurnContext, context?: InputRecord): Promise<string[]> {
    let lane!: Lane;
    const send = async (i: InputRecord) => {
      const { topic: _topic, topicTitle: _title, topicTools: _tools, ...ctx } = i.channelContext;
      // Handed over on purpose: this topic answers it (the session_* tools refuse to move it again).
      const input: InputRecord = { ...i, inputId: `${i.inputId}>${to.id}`, channelContext: { ...ctx, ...topicContext(to, HANDED_HINT), handedFrom: turn.sessionKey } };
      const r = await lane.command({ type: 'input', sessionKey: to.sessionKey, input, mode: 'queue' });
      if (!r.ok) throw new Error(r.reason);
      return input.inputId;
    };
    const handed: string[] = [];
    try {
      // Inside the try: a target topic whose agent is gone (`agent_unavailable`) also sends the conversation back.
      lane = await this.laneAfterClose(to.sessionKey, to.agent);
      if (context) {
        const r = await lane.observe(context);
        if (!r.ok) throw new Error(r.reason);
      }
      for (const i of turn.inputs) if (i.channelContext.context !== true) handed.push(await send(i));
    } catch (e) {
      // Nothing was handed: the conversation stays where the message is (reason system; the turn's card answers as usual).
      if (this.topics.current(from.conversation, from.agent)?.id !== from.id) this.topics.switchTo(from.id, 'system', { turn: turnRef(turn) });
      throw new ToolError(`handing the message to topic ${to.id} failed (${(e as Error).message}); the conversation stays in this topic: answer the message here`);
    }
    // Messages of this topic still queued here (not context, not answers to a question this topic asked).
    const old = this.lanes.get(turn.sessionKey);
    const queued = old ? await old.take((i) => i.channelContext.topic === from.id && i.channelContext.context !== true && !i.content.some((c) => c.type === 'event'), 'moved_to_topic') : [];
    for (const i of queued) {
      try {
        handed.push(await send(i));
      } catch (e) {
        this.log('warn', `${turn.sessionKey}: moving queued input ${i.inputId} to topic ${to.id} failed: ${(e as Error).message}`);
      }
    }
    return handed;
  }

  private topicOfSession(sessionKey: string): TopicRecord {
    const t = this.topics.bySession(sessionKey);
    if (!t) throw new ToolError('this session is not a topic of a conversation');
    return t;
  }

  /** The running turn `turnId` of a session, for what a module does for it (a topic handover, a live). */
  private runningTurn(sessionKey: string, turnId: string): TurnContext {
    const turn = this.lanes.get(sessionKey)?.currentTurn();
    if (!turn || turn.turnId !== turnId) throw new ToolError(`no turn ${turnId} is running in session ${sessionKey}`);
    return turn;
  }

  /**
   * Session + turn → the handover of that turn (`handOverTurn`), claimed before its first await:
   * TP-1's once per turn, whoever asks. A failed one is forgotten (the conversation stays in the
   * topic, which may try again). The latest 1000.
   */
  private readonly handovers = new Map<string, { operationId: string; done: Promise<TopicHandover> }>();

  /**
   * The kernel's handover of the running turn `turnId` of a topic session (`KernelContext.topics.rotate` /
   * `switch`, by `to`), under TP-1 for every caller: once per turn (the same `operationId` again
   * answers what that one did, in flight or done; another is refused), and not at all when
   * `handoverRefusal` says so (the topic is no longer current, the turn has no message of its own,
   * or all of them were just handed here: no ping-pong).
   */
  private async handOverTurn(sessionKey: string, turnId: string, operationId: string, to: (turn: TurnContext) => Promise<TopicHandover>): Promise<TopicHandover> {
    const key = `${sessionKey}\u0000${turnId}`;
    const prior = this.handovers.get(key);
    if (prior?.operationId === operationId) return prior.done;
    if (prior) throw new ToolError(TOPIC_HANDED_ALREADY);
    const turn = this.runningTurn(sessionKey, turnId);
    const refusal = handoverRefusal(this.topicOfSession(sessionKey), turn.inputs);
    if (refusal) throw new ToolError(refusal);
    // No await before the claim: a second call for this turn, even a concurrent one, finds it.
    const done = to(turn);
    this.handovers.set(key, { operationId, done });
    for (const k of this.handovers.keys()) {
      if (this.handovers.size <= 1000) break;
      this.handovers.delete(k);
    }
    done.catch(() => {
      if (this.handovers.get(key)?.done === done) this.handovers.delete(key);
    });
    return done;
  }

  /**
   * The model tools an agent's sessions are offered now (`KernelContext.agents.tools`): its tools
   * list, or the endpoint's whole catalog for `tools: true`, but those a module withholds at the
   * moment (`HostTools.withheld`: the live tools while no running channel can open a live, but
   * `live_say` / `live_leave` while a live runs); none without tools.
   */
  private agentTools(agent: string | undefined): string[] {
    const c = this.o.config;
    const a = c.agents[agent ?? c.defaultAgent ?? ''];
    if (!a?.tools) return [];
    const names = a.toolNames ?? (this.catalogNames ??= this.tools ? toolCatalog(this.tools).map((t) => t.name) : []);
    const withheld = this.tools?.withheld();
    return names.filter((n) => !withheld?.has(n));
  }

  // ---- live (decision 11) ----------------------------------------------------

  /** live_say: said once per operationId (DL-2), explainable by it either way (EX-2). */
  private async sayLive(sessionKey: string, text: string, a: { operationId: string; turnId: string }): Promise<void> {
    const lane = this.lanes.get(sessionKey);
    if (!lane?.liveInfo()) throw new ToolError('no live is running in this session; live_join first');
    // Same operationId = the same call retried: said once (DL-2), and explainable either way (EX-2).
    if (this.records.outboundByOperation(a.operationId)) return;
    let result: 'delivered' | 'unknown' = 'unknown';
    const route = lane.liveInfo()!.route;
    // U20: what a live says cannot be checked before it is heard: never where an outbound.scoped host checks.
    if (this.host.outboundScope() !== undefined && this.host.inScope(route)) {
      void this.leaveLive(sessionKey, 'the route is checked by the host (outbound.scoped)');
      throw new ToolError(`live_say: ${routeKey(route)} is checked by the host before anything is said there; a live cannot be, so it was left`);
    }
    try {
      // U20: while settlements say what they were, what a live said says so too (never asked).
      result = (await lane.liveSay(text, { ...a, ...(this.settlementsDetailed() ? { kind: 'live' as const } : {}) })).result;
    } finally {
      this.indexOutbound({ sessionKey, turnId: a.turnId }, { operationId: a.operationId, sessionKey, route, status: result, attempts: 1 });
    }
  }

  private async joinLive(sessionKey: string, turn: TurnContext, a: { target: string; channel?: string; instructions?: string; voice?: string }) {
    const lane = this.lanes.get(sessionKey);
    if (!lane) throw new ToolError(`no session ${sessionKey}`);
    const cur = this.lives.get(sessionKey);
    if (cur) throw new ToolError(`already in a live (${cur.endpoint.title}); live_leave first`);
    // Decision 11: one live per session. Claimed before the first await, so a concurrent join is refused
    // without touching the running one and without opening an endpoint of its own.
    if (this.joining.has(sessionKey)) throw new ToolError('another live_join is in progress for this session; at most one live per session');
    this.joining.add(sessionKey);
    let endpoint: LiveEndpoint;
    let ch: RunningChannel;
    const liveId = `live_${randomUUID().slice(0, 8)}`;
    try {
      ch = this.liveChannel(turn, a.channel);
      // DL-5: where a live happens is an outbound destination like any other (the bot speaks
      // there). Asked before opening when the channel can name the route; otherwise of the
      // opened endpoint, which is closed again when denied.
      const at = ch.adapter.liveRoute?.(ch.account, a.target);
      if (at) await this.liveAllowed(turn, at);
      endpoint = await ch.adapter.openLive!(ch.account, a.target);
      if (!at || routeKey(at) !== routeKey(endpoint.route)) {
        const opened = endpoint;
        await this.liveAllowed(turn, opened.route).catch(async (e: unknown) => {
          await opened.close('not an allowed destination').catch(() => undefined);
          throw e;
        });
      }
      // stop() already left the lives it knew of: a join that lands after that is closed here.
      if (this.stopped) {
        await endpoint.close('gateway stopping').catch(() => undefined);
        throw new ToolError('the gateway is stopping');
      }
      this.lives.set(sessionKey, { liveId, endpoint, channel: ch });
    } finally {
      this.joining.delete(sessionKey);
    }
    try {
      const offer = endpoint.offer;
      let transport: LiveStartArgs['transport'];
      if (offer.type === 'webrtc') transport = offer;
      else {
        if (!endpoint.media) throw new ToolError(`channel ${ch.adapter.id} opened a frames endpoint without media`);
        transport = { ...offer, media: endpoint.media };
      }
      // The lane refuses a transport the harness's live does not list, before `start`.
      const { answerSdp } = await lane
        .startLive(
          // The live's starter: approvals of delegated turns whose speaker is not the owner are asked of them (decision 11 amendment).
          { liveId, title: endpoint.title, route: endpoint.route, controlRoute: turn.replyRoute, startedBy: turn.owner ?? null },
          { transport, instructions: a.instructions ?? DEFAULT_LIVE_INSTRUCTIONS, ...(a.voice ? { voice: a.voice } : {}) },
        )
        .catch((e: Error) => {
          throw e instanceof LiveTransportError ? new ToolError(`${e.message}; ${endpoint.title} is a ${offer.type} endpoint`) : e;
        });
      if (offer.type === 'webrtc') {
        if (answerSdp === undefined) throw new Error(`harness ${lane.harnessId} gave no SDP answer`);
        if (!endpoint.answer) throw new Error(`channel ${ch.adapter.id} opened a webrtc endpoint that cannot take an answer`);
        await endpoint.answer(answerSdp);
      }
    } catch (e) {
      if (this.lives.get(sessionKey)?.liveId === liveId) this.lives.delete(sessionKey);
      await lane.stopLive().catch(() => undefined);
      await endpoint.close(`join failed: ${(e as Error).message}`).catch(() => undefined);
      throw e;
    }
    if (this.stopped) {
      await this.leaveLive(sessionKey, 'gateway stopping');
      throw new ToolError('the gateway is stopping');
    }
    this.log('info', `${sessionKey}: live ${liveId} joined ${endpoint.title}`);
    // The far side ended it (left, removed, meeting over): stop the voice; its live.ended closes the rest.
    void endpoint.ended.then((reason) => {
      if (this.lives.get(sessionKey)?.liveId !== liveId) return;
      this.log('info', `${sessionKey}: live ${liveId} ended by the channel (${reason})`);
      void lane.stopLive().catch(() => undefined);
    });
    return { liveId, title: endpoint.title, route: routeKey(endpoint.route) };
  }

  /** `Policy.outbound` for a live destination; a deny or a failing check refuses (fail closed). */
  private async liveAllowed(turn: TurnContext, to: ReplyRoute): Promise<void> {
    // U20: a route an outbound.scoped host checks gets nothing unchecked: a live (voice, said as it is made) never opens there.
    if (this.host.outboundScope() !== undefined && this.host.inScope(to)) {
      throw new ToolError(`live_join: ${routeKey(to)} is checked by the host before anything is said there (outbound.scoped); a live cannot be checked, so it does not open there`);
    }
    const v = await this.policy.outbound({ from: turn, to }).catch(() => 'deny' as const);
    if (v !== 'allow') throw new ToolError(`live_join: ${routeKey(to)} is not an allowed destination (Policy.outbound; preregister it in policy.routes)`);
  }

  /**
   * The running channels that can open a live (`KernelContext.live.channels`; `live_join` is
   * offered only while there is one, `live_say` / `live_leave` also while a live runs, `lives`):
   * `id:account`, in the order they started. One counts until its `start` ends or it is removed,
   * also while it reconnects; a live it opened is not ended with it.
   */
  private liveChannels(): string[] {
    return this.channels.filter((c) => !c.ended && typeof c.adapter.openLive === 'function').map((c) => `${c.adapter.id}:${c.account}`);
  }

  /** The channel a live opens on: `spec` (id or id:account), else the turn's reply channel. */
  private liveChannel(turn: TurnContext, spec: string | undefined): RunningChannel {
    const able = this.channels.filter((c) => typeof c.adapter.openLive === 'function');
    const names = able.map((c) => `${c.adapter.id}:${c.account}`).join(', ') || 'none';
    let ch: RunningChannel | undefined;
    if (spec) {
      const [id, account] = spec.split(':');
      const same = this.channels.filter((c) => c.adapter.id === id && (account === undefined || c.account === account));
      ch = same.length === 1 ? same[0] : undefined;
      if (!ch) throw new ToolError(`no single running channel ${spec} (channels that can open a live: ${names})`);
    } else {
      if (!turn.replyRoute) throw new ToolError(`this turn has no reply channel; name one with \`channel\` (channels that can open a live: ${names})`);
      ch = this.channelFor(turn.replyRoute);
      if (!ch) throw new ToolError(`no running channel for ${routeKey(turn.replyRoute)}`);
    }
    if (typeof ch.adapter.openLive !== 'function') throw new ToolError(`channel ${ch.adapter.id} cannot open a live session (channels that can: ${names})`);
    return ch;
  }

  private async leaveLive(sessionKey: string, reason: string): Promise<boolean> {
    const cur = this.lives.get(sessionKey);
    if (!cur) return false;
    this.lives.delete(sessionKey);
    await this.lanes.get(sessionKey)?.stopLive().catch(() => undefined);
    await cur.endpoint.close(reason).catch((e: Error) => this.log('warn', `${sessionKey}: closing live ${cur.liveId}: ${e.message}`));
    return true;
  }

  /**
   * Who spoke a live's delegation (decision 11 amendment): the channel's active speaker
   * (`LiveEndpoint.speaker`), stamped through the normal identity path: evidence capped by the
   * channel entry like an inbound envelope's (grant ∩ caps, else `none`), then `Policy.identify`.
   * No speaker (or the channel cannot tell): undefined, the lane records an unknown sender.
   */
  private async liveSpeaker(sessionKey: string, liveId: string, atMs: number): Promise<LiveSpeakerOrigin | undefined> {
    const cur = this.lives.get(sessionKey);
    if (!cur || cur.liveId !== liveId || typeof cur.endpoint.speaker !== 'function') return undefined;
    let sp: LiveSpeaker | undefined;
    try {
      sp = cur.endpoint.speaker(atMs);
    } catch (e) {
      this.log('warn', `${sessionKey}: live ${liveId} speaker lookup failed: ${(e as Error).message}`);
      return undefined;
    }
    if (!sp || typeof sp.channelUserId !== 'string' || !sp.channelUserId) return undefined;
    const route = cur.endpoint.route;
    const allowed = this.emitSource(cur.channel).evidence;
    const evidence = allowed.includes(sp.evidence) ? sp.evidence : 'none';
    const id = await this.policy.identify({
      channel: route.channel,
      account: route.account,
      channelUserId: sp.channelUserId,
      evidence,
      ...(sp.isBot !== undefined ? { isBot: sp.isBot } : {}),
    });
    // Our own voice (or another of this deployment's accounts) attributed as the speaker: unknown.
    if (id.self) return undefined;
    return { kind: id.kind, principal: id.principal, evidence, ...(sp.displayName ? { displayName: sp.displayName } : {}) };
  }

  /** The harness ended the live (voice closed, harness gone): leave the channel side too. */
  private liveEnded(sessionKey: string, liveId: string, reason: string): void {
    const cur = this.lives.get(sessionKey);
    if (!cur || cur.liveId !== liveId) return;
    this.lives.delete(sessionKey);
    this.log('info', `${sessionKey}: live ${liveId} ended (${reason})`);
    void cur.endpoint.close(reason).catch((e: Error) => this.log('warn', `${sessionKey}: closing live ${liveId}: ${e.message}`));
  }

  /** session_rotate: a new topic, current from now on, gets the turn's inputs with the summary ahead of them. */
  private async rotateTopic(sessionKey: string, turn: TurnContext, a: { title: string; summary: string }): Promise<TopicHandover> {
    const from = this.topicOfSession(sessionKey);
    // U20: the agent's title and summary, where an outbound.scoped host checks, are asked first (one
    // ask, kind title: the title, the summary as a details section); not allowed: neither is kept, the
    // new topic starts untitled (named later from what passed the check) and `topic.changed` says
    // `check: "held"` (external readers keep the rotate's tool item and the handed summary withheld).
    const checked = this.titleChecked(from.conversation, this.hub.log.read(sessionKey, 0));
    const allowed = !checked || (await this.titleAllowed(sessionKey, from.conversation, a.title, turn.turnId, a.summary));
    // The summary describes the topic being left: it is saved on it (and handed to the new one as context).
    const r = this.router.newTopic(from.agent, from.conversation, allowed ? { title: a.title } : {}, 'agent', {
      turn: turnRef(turn),
      ...(allowed ? { summaryOfPrevious: a.summary } : {}),
      ...(checked ? { check: allowed ? ('allowed' as const) : ('held' as const) } : {}),
    });
    const summary: InputRecord = {
      inputId: `sum_${turn.turnId}`,
      origin: { kind: 'system', principal: null, evidence: 'none', via: `topic:${from.id}`, adapter: 'session' },
      content: [{ type: 'text', text: `[Summary of the previous topic${from.title ? ` "${from.title}"` : ''} (${from.id}), written when this topic was started]
${a.summary}` }],
      replyRoute: turn.replyRoute,
      channelContext: { topicSummary: true, fromTopic: from.id },
    };
    const handed = await this.handOver(from, r.topic, turn, summary);
    this.log('info', `${sessionKey}: rotated to topic ${r.topic.id} (${r.topic.sessionKey}), ${handed.length} input(s) handed over`);
    return { topic: this.topicViewOf(r.topic), previous: this.topicViewOf(from), handed };
  }

  /** session_switch: a parked topic becomes current again and gets the turn's inputs (its lane resumes the harness session). */
  private async switchTopicFor(sessionKey: string, turn: TurnContext, topicId: string): Promise<TopicHandover> {
    const from = this.topicOfSession(sessionKey);
    const target = this.topics.get(topicId);
    if (!target || target.conversation !== from.conversation || target.agent !== from.agent) throw new ToolError(`no topic ${topicId} in this conversation`);
    if (target.id === from.id) throw new ToolError(TOPIC_ALREADY_HERE);
    const r = this.topics.switchTo(topicId, 'agent', { turn: turnRef(turn) });
    const handed = await this.handOver(from, r.topic, turn);
    this.log('info', `${sessionKey}: switched back to topic ${r.topic.id} (${r.topic.sessionKey}), ${handed.length} input(s) handed over`);
    return { topic: this.topicViewOf(r.topic), ...(r.previous ? { previous: this.topicViewOf(r.previous) } : {}), handed };
  }

  /** A topic was parked: its lane idles out; the one now current keeps its lane. */
  private topicChanged(c: TopicChange): void {
    // A new topic of a launched conversation keeps its launch. Synchronous on purpose:
    // TopicRegistry.create calls this after its write and before it returns, so the
    // launch is pinned before the caller (handOver, `/new`) opens the new topic's lane;
    // inside a batch (a topic.switch with an op id) the pin commits or rolls back with it.
    if (c.created && c.from) {
      const launch = this.records.launchOf(c.from.sessionKey);
      if (launch && this.records.agentOf(c.to.sessionKey) === undefined && !this.records.launchOf(c.to.sessionKey)) {
        try {
          this.records.pin(c.to.sessionKey, c.to.agent, launch);
        } catch (e) {
          this.log('warn', `${c.to.sessionKey}: keeping the launch of ${c.from.sessionKey} failed: ${(e as Error).message}`);
        }
      }
    }
    // The lanes follow the change once it has committed: a topic.switch with an op id whose answer
    // cannot be kept rolls the change back (its batch), and the topic current before keeps its lane.
    this.hub.afterCommit(() => {
      const t = this.parkedTimers.get(c.to.sessionKey);
      if (t) clearTimeout(t);
      this.parkedTimers.delete(c.to.sessionKey);
      if (c.from && c.from.sessionKey !== c.to.sessionKey && this.lanes.has(c.from.sessionKey)) this.idleOut(c.from.sessionKey);
    });
  }

  /**
   * A generated topic title (`KernelContext.topics.setAutoTitle`): set while the topic's title is
   * still auto and still `expected`, then the latest card of its session refreshed on each channel.
   * U20: a topic the scoped host checks (its conversation in scope, or a checked turn in its session)
   * gets it only once the host allowed it (`kind: title`, the title as content), whoever made it.
   */
  private async setAutoTitle(topicId: string, expected: string | undefined, title: string, turnId?: string): Promise<boolean> {
    const topic = this.topics.get(topicId);
    if (!topic) return false;
    // Feature `session.rename` (SI-2): skip auto-titling while a person's explicit title is set.
    if (this.index.get(topic.sessionKey)?.renamedTitle !== undefined) return false;
    // The title is said in its conversation (`/topics`, `/status`, the card) and read outside (`topic.changed`).
    if (this.titleChecked(topic.conversation, this.hub.log.read(topic.sessionKey, 0)) && !(await this.titleAllowed(topic.sessionKey, topic.conversation, title, turnId ?? `auto_${randomUUID()}`))) return false;
    if (this.stopped || !this.topics.setAutoTitle(topicId, expected, title)) return false;
    const sessionKey = this.topics.get(topicId)!.sessionKey;
    for (const c of this.sessionCompositors.get(sessionKey) ?? []) void c.refreshLatestTitle({ skipExitCheck: true }).catch((e) => this.log('warn', `${sessionKey}: title card refresh failed: ${(e as Error).message}`));
    return true;
  }

  /**
   * A session's turn ended (`Lane.onTurnCompleted`): the modules hear it (`onTurnCompleted`). A checked
   * turn's (U20) once every compositor of the session settled its checked answer (at most the hook's
   * timeout and the send later), so a module reading the turn then reads it past the exit check or held.
   */
  private turnCompleted(sessionKey: string, turnId: string, status: Parameters<ModuleHost['turnCompleted']>[0]['status'], checked: boolean): void {
    if (!checked) return this.modules.turnCompleted({ sessionKey, turnId, status });
    void this.checkedSettled(sessionKey, turnId)
      .catch((e) => this.log('warn', `${sessionKey}: waiting for the checked answer of ${turnId} failed: ${(e as Error).message}`))
      .then(() => {
        if (!this.stopped) this.modules.turnCompleted({ sessionKey, turnId, status });
      });
  }

  /** How many watches, schedules, and timers a session's agent keeps (created as `agentIdentity`): get_channel_context's `abilities`. */
  private kept(sessionKey: string): { watches: number; schedules: number; timers: number } {
    const me = agentIdentity(sessionKey);
    return {
      watches: this.listWatches(sessionKey).filter((w) => w.createdBy === me).length,
      schedules: this.listSchedules(sessionKey).filter((s) => s.createdBy === me).length,
      timers: this.listen.manager.countActiveTimers(sessionKey, me),
    };
  }

  /**
   * What a module may run beside a configured agent's open lane (`KernelContext.lanes.harness`): an
   * ephemeral turn on the adapter the session's turns open on the instance a turn ran on (the
   * session's launch's, else the agent's), never that adapter itself; not a task run's lane.
   */
  private laneHarness(sessionKey: string, module: string): KernelLaneHarness | undefined {
    const info = this.laneInfo.get(sessionKey);
    if (!info?.agent.configured || sessionKey.startsWith('run:')) return undefined;
    const agent = info.agent;
    // The turn's own instance (a session's preset may have moved it off the agent's), the run it ran with, and the adapter.
    const turn = (turnId: string) => {
      const started = this.hub.log.read(sessionKey, 0).find((e) => e.body.t === 'turn.started' && e.body.turnId === turnId);
      if (started?.body.t !== 'turn.started') return undefined;
      const name = started.body.run?.harness ?? agent.harness;
      // The log shows a session's own variables without their values (`shownRun`): an ephemeral turn runs without them.
      const { env: _env, ...run } = started.body.run ?? ({} as NonNullable<typeof started.body.run>);
      return { name, run: started.body.run ? run : undefined, adapter: this.launched.get(sessionKey)?.adapter(name) ?? this.agentHarness(agent, name) };
    };
    return {
      ephemeral: (turnId) => turn(turnId)?.adapter.ephemeralOpen === true,
      ephemeralTurn: async ({ turnId, prompt, instructions }) => {
        const t = turn(turnId);
        if (t?.adapter.ephemeralOpen !== true) throw new Error(`${sessionKey}: turn ${turnId} ran on no harness that runs ephemeral turns (ephemeralOpen)`);
        const inst = this.o.config.harnesses[t.name];
        if (!t.run && !inst) throw new Error(`unknown harness instance ${JSON.stringify(t.name)} (configured: ${Object.keys(this.o.config.harnesses).join(', ')})`);
        const run = t.run ?? { ...agentRun(agent, inst!), profile: 'restricted' };
        return ephemeralTurn(t.adapter, { module, cwd: info.cwd ?? this.o.config.cwd, run, prompt, instructions });
      },
    };
  }

  /** Close a parked topic's lane after `topics.parkedIdleMs` (later while it still has work); switching back reopens and resumes it. */
  private idleOut(sessionKey: string): void {
    const ms = this.o.config.topics?.parkedIdleMs ?? 0;
    if (ms <= 0 || this.stopped) return;
    const prior = this.parkedTimers.get(sessionKey);
    if (prior) clearTimeout(prior);
    const timer = setTimeout(() => {
      this.parkedTimers.delete(sessionKey);
      const lane = this.lanes.get(sessionKey);
      if (this.stopped || !lane || this.topics.bySession(sessionKey)?.state !== 'parked') return;
      if (lane.activeTurn() || lane.queued().length) return this.idleOut(sessionKey);
      void this.closeLane(sessionKey, lane, 'topic parked').catch((e) => this.log('warn', `${sessionKey}: closing parked topic failed: ${(e as Error).message}`));
    }, ms);
    timer.unref?.();
    this.parkedTimers.set(sessionKey, timer);
  }

  /** Drop a lane and its renderers, then close its harness session (its log stays: the next lane resumes from it). */
  private async closeLane(sessionKey: string, lane: Lane, reason: string): Promise<void> {
    // Inputs arriving meanwhile wait for the close (`laneAfterClose`): no second lane on the same native session.
    const done = this.doCloseLane(sessionKey, lane, reason);
    const settled: Promise<void> = done.then(
      () => undefined,
      () => undefined,
    );
    this.closingLanes.set(sessionKey, settled);
    void settled.then(() => {
      if (this.closingLanes.get(sessionKey) === settled) this.closingLanes.delete(sessionKey);
    });
    return done;
  }

  private async doCloseLane(sessionKey: string, lane: Lane, reason: string): Promise<void> {
    for (const p of lane.recentProvenance()) {
      this.closedProvenance.set(`${sessionKey}\u0000${p.turnId}`, p);
      for (const k of this.closedProvenance.keys()) {
        if (this.closedProvenance.size <= 256) break;
        this.closedProvenance.delete(k);
      }
    }
    this.lanes.delete(sessionKey);
    this.laneModuleFingerprint.delete(sessionKey);
    this.laneInfo.delete(sessionKey);
    this.unplaced.delete(sessionKey);
    // Feature `models`: a local resolution (its settings) lives as long as the lane: the next lane's first plan resolves
    // the name again (a rotated key is taken); a placed session's name and pending reopen are the next plan's and set's.
    this.localModels.delete(sessionKey);
    this.plannedNamed.delete(sessionKey);
    this.remoteReopen.delete(sessionKey);
    const launched = this.launched.get(sessionKey);
    this.launched.delete(sessionKey);
    const ownedAdapters = this.moduleOwnedAdapters.get(sessionKey);
    this.moduleOwnedAdapters.delete(sessionKey);
    const comps = this.sessionCompositors.get(sessionKey) ?? [];
    this.sessionCompositors.delete(sessionKey);
    await within(lane.close(reason).catch(() => undefined), 8000);
    await within(lane.whenIdle(), 3000);
    await within(Promise.all(comps.map((x) => x.stop())), 5000);
    for (const x of comps) this.compositors.splice(this.compositors.indexOf(x), 1);
    await launched?.dispose();
    if (ownedAdapters?.length) {
      await Promise.all(ownedAdapters.map((a) => within(this.harnessCall(a, 'dispose'), 3000)));
    }
    this.log('info', `${sessionKey}: lane closed (${reason})`);
  }

  /** `topic.list`: newest activity first, only those of `conversation` / `sessionKey` when given. */
  topicList(f: { conversation?: string; sessionKey?: string }) {
    return this.topics.list({ ...(f.conversation !== undefined ? { conversation: f.conversation } : {}), ...(f.sessionKey !== undefined ? { sessionKey: f.sessionKey } : {}) }).map((t) => this.topicViewOf(t));
  }

  /**
   * `topic.switch` from a client or the host, checked by `Policy.control` as a `reset` of the conversation's current topic session.
   * `op` (an op id, PR-3): the change and its kept answer commit together, `seq` the `topic.changed` in the now-current topic's session.
   */
  async topicSwitch(f: TopicSwitchFrame, origin: Origin, op?: Op): Promise<Outcome> {
    if (this.stopped) return fail('stopped', 'daemon is stopping');
    const hasId = 'topicId' in f && f.topicId !== undefined;
    const hasNew = 'new' in f && f.new !== undefined;
    if (hasId === hasNew) return fail('invalid_frame', 'topic.switch takes exactly one of topicId and new');
    const all = this.topics.list({ conversation: f.conversation });
    if (!all.length) return fail('unknown_conversation', `no topics in conversation ${f.conversation}`);
    const target = hasId ? all.find((t) => t.id === (f as { topicId: string }).topicId) : undefined;
    if (hasId && !target) return fail('unknown_topic', `no topic ${(f as { topicId: string }).topicId} in conversation ${f.conversation}`);
    const agent = target?.agent ?? all.find((t) => t.state === 'current')?.agent ?? all[0]!.agent;
    const cur = this.topics.current(f.conversation, agent);
    const verdict = await this.policy.control({ sessionKey: cur?.sessionKey ?? all[0]!.sessionKey, op: 'reset', origin });
    if (verdict !== 'allow') return fail('forbidden', 'not allowed to change the topics of this conversation');
    const reason = isHostOrigin(origin) ? 'system' : 'user';
    // Switching to the current topic changes nothing and writes no event.
    const changes = target?.state !== 'current';
    const change = () => (target ? this.topics.switchTo(target.id, reason) : this.router.newTopic(agent, f.conversation, (f as { new: { title?: string } }).new, reason));
    const answer = (r: ReturnType<typeof change>): Outcome => ({ ok: true, value: { topic: this.topicViewOf(r.topic), ...(r.previous ? { previous: this.topicViewOf(r.previous) } : {}), created: r.created } });
    try {
      const r = op ? op.commit(change, (r) => ({ outcome: answer(r), ...(changes ? { seq: this.hub.log.head(r.topic.sessionKey) } : {}) })) : change();
      return answer(r);
    } catch (e) {
      if (e instanceof TopicError) return fail(e.code, e.message);
      throw e;
    }
  }

  /** The instance's own session/thread id last bound to this session, so a restart resumes it. */
  private nativeIdOf(sessionKey: string, harnessId: string): string | undefined {
    let id: string | undefined;
    for (const e of this.hub.log.read(sessionKey, 0)) {
      if (e.body.t === 'session.bound' && e.harness === harnessId && !e.body.nativeId.startsWith('pending:')) id = e.body.nativeId;
    }
    return id;
  }

  // ---- U20: the exit check of an `outbound.scoped` host (docs/HOSTS.md §4.1) ----

  /**
   * A lane's checked turns: only while a scope is declared. HC-7: an MCP tool item keeps its
   * `tool { server, name }` while an `outbound.scoped` or `outbound.content` host is declared, or the
   * host asked for it alone (`host.hello.optIn: ["item.tool"]`, which changes nothing else).
   */
  private checkHooks(sessionKey: string): Pick<LaneOptions, 'replyCheck' | 'settleGate' | 'itemTool'> {
    return {
      replyCheck: (route) => (this.host.outboundScope() === undefined ? undefined : !!route && this.host.inScope(route)),
      settleGate: (turnId) => this.checkedSettled(sessionKey, turnId),
      itemTool: () => this.settlementsDetailed() || this.host.itemToolDeclared(),
    };
  }

  /** Every compositor of the session has settled the checked answer of `turnId` (at most a hook timeout and the send later). */
  private async checkedSettled(sessionKey: string, turnId: string): Promise<void> {
    const comps = this.sessionCompositors.get(sessionKey) ?? [];
    const bound = this.o.config.hostCallouts.outboundTimeoutMs + 5000;
    let t: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([Promise.all(comps.map((c) => c.checkedSettled(turnId))), new Promise<void>((r) => (t = setTimeout(r, bound)))]);
    clearTimeout(t);
  }

  /**
   * `Outbox.exit`: with a scope declared, a checked turn's answer (`kind: reply`, checked as the turn
   * started) and anything else sent to a route in scope now are asked of the scoped host with their
   * content. The host away, slow, failing or answering badly: held (`host_unavailable`), the turn's own
   * reply route too. No scope: only an agent's send (`from`) to an `outbound` + `outbound.content` host.
   * An agent's scheduled message as it fires (`firings`) is an agent's send, from the firing.
   */
  private exitCheck(sent: Delivery): Promise<ExitVerdict | undefined> | undefined {
    // An agent's scheduled message as it fires: checked as its send_message would be now, the firing as its turn.
    const firing = sent.from === undefined ? this.firings.get(sent.operationId) : undefined;
    const d = firing ? { ...sent, from: firing } : sent;
    if (d.kind === undefined) return undefined;
    // A send of a turn checked as it started, on a route it is checked on: checked whatever the scope is
    // now. A scope cleared meanwhile does not let it out unchecked (fail closed: no scoped host, held).
    if (d.checked === true) return this.askExit(d, d.kind);
    // U20 item 1 without a scope: an agent's send to wherever (`from` set: what the `outbound` hook
    // decides) is asked of an `outbound` + `outbound.content` host with its content. Nothing else changes.
    if (this.host.outboundScope() === undefined) return d.from !== undefined && this.host.outboundContentDeclared() ? this.askContent(d, d.from) : undefined;
    // An answer is checked by its turn (above), never by where its route is now.
    return d.kind !== 'reply' && this.host.inScope(d.route) ? this.askExit(d, d.kind) : undefined;
  }

  /**
   * U20: a topic's title is said in its conversation (`/topics`, `/status`, the card) and read outside
   * (`topic.changed`, `sessions_list`): checked where the scoped host checks the conversation, or where the
   * session has had a checked turn (a scope cleared meanwhile: still checked, fail closed).
   */
  private titleChecked(conversation: string, events: readonly SessionEvent[], route?: ReplyRoute): boolean {
    const r = route ?? conversationRoute(conversation);
    if (this.host.outboundScope() !== undefined && r && this.host.inScope(r)) return true;
    return events.some((e) => (e.body.t === 'turn.started' || e.body.t === 'turn.adopted' || e.body.t === 'turn.delivery_added') && e.body.checked === true);
  }

  /**
   * U20: a topic title asked of the scoped host before it is kept (`kind: title`, the title as content;
   * session_rotate's summary of the topic left as a `details` section); only `allow` keeps it.
   */
  private async titleAllowed(sessionKey: string, conversation: string, title: string, turnId: string, summary?: string, route?: ReplyRoute): Promise<boolean> {
    const r = route ?? conversationRoute(conversation) ?? localRoute(sessionKey);
    const content = { text: title, ...(summary !== undefined ? { sections: [{ kind: 'details' as const, text: summary }] } : {}) };
    const v = await this.askExit({ operationId: `title:${sessionKey}:${turnId}`, sessionKey, turnId, route: r, kind: 'title', content, checked: true }, 'title');
    if (v.verdict === 'allow') return true;
    this.log('info', `${sessionKey}: topic title not kept: the outbound check answered ${v.verdict}${v.reason !== undefined ? ` (${v.reason})` : ''}`);
    return false;
  }

  /** U20: settlements say what they were (`kind`, `turnId`): an `outbound.scoped` or `outbound.content` host was declared. */
  private settlementsDetailed(): boolean {
    return this.host.outboundScope() !== undefined || this.host.outboundContentDeclared();
  }

  private async askExit(d: Delivery, kind: NonNullable<Delivery["kind"]>): Promise<ExitVerdict> {
    if (!this.host.answers('outbound.scoped')) {
      this.log('warn', `${d.sessionKey}: the outbound.scoped host is not connected: ${kind} to ${routeKey(d.route)} held`);
      return { verdict: 'hold', reason: HOST_UNAVAILABLE };
    }
    try {
      const attachmentText = await this.attachmentText(d.content);
      return await this.host.outboundContentCallout({
        from: d.from ?? (d.turnId !== undefined && this.lanes.get(d.sessionKey)?.currentTurn()?.turnId === d.turnId ? this.lanes.get(d.sessionKey)!.currentTurn()! : null),
        to: d.route,
        kind,
        ...(d.content !== undefined ? { content: d.content } : {}),
        ...(attachmentText ? { attachmentText } : {}),
        ...(d.turnId !== undefined ? { turnId: d.turnId } : {}),
        ...(d.requestId !== undefined ? { requestId: d.requestId } : {}),
      });
    } catch (e) {
      this.log('warn', `${d.sessionKey}: outbound check of ${kind} to ${routeKey(d.route)} failed (${(e as Error).message}); held`);
      return { verdict: 'hold', reason: HOST_UNAVAILABLE };
    }
  }

  /**
   * The `outbound` check of an `outbound` + `outbound.content` host with the content (DL-5 as before:
   * no answer denies; the host away, only the turn's own routes stay open).
   */
  private async askContent(d: Delivery, from: TurnContext | null): Promise<ExitVerdict> {
    if (!this.host.answersContent()) return { verdict: await this.policy.outbound({ from, to: d.route }).catch(() => 'deny' as const) };
    try {
      const attachmentText = await this.attachmentText(d.content);
      return await this.host.outboundContentCallout({
        from,
        to: d.route,
        kind: d.kind!,
        ...(d.content !== undefined ? { content: d.content } : {}),
        ...(attachmentText ? { attachmentText } : {}),
        ...(d.turnId !== undefined ? { turnId: d.turnId } : {}),
        ...(d.requestId !== undefined ? { requestId: d.requestId } : {}),
      });
    } catch (e) {
      this.log('warn', `host outbound callout to ${routeKey(d.route)} failed (${(e as Error).message}); denied`);
      return { verdict: 'deny' };
    }
  }

  /** U20: a scope came or changed: a live where the scoped host now checks is left (nothing unchecked is said there). */
  private leaveScopedLives(): void {
    for (const [key, live] of this.lives) {
      if (this.host.inScope(live.endpoint.route)) void this.leaveLive(key, 'the route is checked by the host (outbound.scoped)').catch(() => undefined);
    }
  }

  /** The text of a message's text-like attachments (at most 64 KiB each), by ref: the host cannot read blobs. */
  private async attachmentText(msg: Delivery['content']): Promise<Record<string, string> | undefined> {
    const out: Record<string, string> = {};
    for (const a of msg?.attachments ?? []) {
      if (!isTextLike(a.mime, a.name)) continue;
      try {
        const st = await this.blobs.stat(a.ref);
        if (!st || st.size > MAX_ATTACHMENT_TEXT) continue;
        out[a.ref] = new TextDecoder().decode((await this.blobs.get(a.ref)).bytes);
      } catch {
        // unreadable: the host sees the reference only
      }
    }
    return Object.keys(out).length ? out : undefined;
  }

  /**
   * U20: a checked answer was held. The agent is told before its next turn's inputs (context of the
   * session, from the system): that it was not sent and why, never the answer itself.
   */
  private heldNotice(sessionKey: string, operationId: string, reason: string | undefined): void {
    const lane = this.lanes.get(sessionKey);
    if (!lane) return;
    lane.heldNotice({
      inputId: `held:${operationId}`,
      origin: { kind: 'system', principal: null, evidence: 'device_only', via: 'agents-io', adapter: 'agents-io' },
      content: [{ type: 'text', text: heldText(reason, '上一条回答没有发出') }],
      replyRoute: null,
      channelContext: { held: true },
    });
  }

  private compose(sessionKey: string, ch: RunningChannel): void {
    const { adapter, tier, account } = ch;
    // The channel says how its replies are paced (ChannelCaps.pacing); the entry overrides the delays.
    const pacing = adapter.caps(account).pacing;
    // What the process preview carries (the Stop control, the working state before answer text) only
    // where the adapter has one: a JSONL bridge's peer can declare Lark's pacing, but no preview crosses it.
    const preview = typeof adapter.previewProgress === 'function';
    const openDelayMs = ch.source?.openDelayMs ?? pacing?.openDelayMs;
    const previewDelayMs = ch.source?.previewDelayMs ?? pacing?.previewDelayMs;
    const ack = ch.source?.ack;
    const c = new Compositor({
      hub: this.hub,
      sessionKey,
      adapter,
      // Each bot renders its own routes only: two Lark bots must not race for one reply.
      account,
      outbox: this.outbox,
      inScope: (route) => this.host.outboundScope() !== undefined && this.host.inScope(route),
      // Every message the session's agent produces says who wrote it (POSITIONING §2 identity declaration).
      as: agentIdentity(sessionKey),
      ...(tier ? { tier } : {}),
      ...(openDelayMs !== undefined ? { openDelayMs } : {}),
      ...(previewDelayMs !== undefined ? { previewDelayMs } : {}),
      ...(pacing?.holdAnswerUntilOpen ? { holdAnswerUntilOpen: true } : {}),
      ...(pacing?.requireAnswerToOpen && preview && (openDelayMs ?? 0) > 0 ? { requireAnswerToOpen: true } : {}),
      // The first message opens at the first tool call (or once the delay passed with something to show) and
      // lists the steps until the answer streams in: where the channel declares it (`pacing.openOnProcess`), or
      // the entry says so (`openOnProcess`: a module channel that edits its message into the answer).
      ...((ch.source?.openOnProcess ?? pacing?.openOnProcess) && (openDelayMs ?? 0) > 0 ? { openOnProcess: true } : {}),
      ...(ack ? { ack: { doneAfterMs: (typeof ack === 'object' ? ack.doneAfterMs : undefined) ?? 60_000 } } : {}),
      interruptButton: preview ? (pacing?.interruptButton ?? true) : true,
      // Cards carry the session's title (`titleOf`, under U20 for checked conversations; Lark: the card header).
      title: (route) => this.cardTitleOf(sessionKey, route),
      onError: (err) => this.log('warn', `render to ${adapter.id} failed: ${(err as Error).message}`),
    });
    c.start();
    this.compositorAdapter.set(c, adapter);
    this.compositors.push(c);
    const list = this.sessionCompositors.get(sessionKey);
    if (list) list.push(c);
    else this.sessionCompositors.set(sessionKey, [c]);
  }

  private async startChannels(): Promise<void> {
    const all: BuiltChannel[] = [];
    const closeAll = () => Promise.all(all.map((c) => c.close?.().catch(() => undefined)));
    try {
      const refused = this.claimAccounts(this.o.config.channels, this.channelRegistry);
      let i = 0;
      for (const ch of this.o.config.channels) {
        const index = i++;
        const why = refused[index];
        if (why !== undefined) {
          // TN-6: the holder keeps it; this channel only is not started.
          const id = this.channelRegistry.idOf(ch) ?? ch.type;
          this.configured.set(`${id}\0${ch.account}`, { id, account: ch.account });
          this.accountRefused.set(`${ch.type}\0${ch.account}`, why);
          this.log('error', `channel ${ch.type} (${ch.account}) not started: ${why}`);
          continue;
        }
        this.assertTenantChannelClaimable(ch, index, this.channelRegistry);
        all.push(await this.buildConfigChannel(ch, index));
      }
      // The embedder's own adapters: as trusted as the daemon's code, so their caps are their evidence (ID-3 boundary 2).
      for (const x of this.o.channels ?? []) all.push({ adapter: x.adapter, account: x.account ?? 'default', owner: x.adapter.constructor, defaultEvidence: 'caps', ...(x.tier ? { tier: x.tier } : {}) });
      // Only now is a module channel's id known: one channel id belongs to one adapter, one (channel, account)
      // is one route target. A bridge without `id` that has not connected yet is checked at its hello.
      const known: BuiltChannel[] = [];
      for (const c of all) {
        if (!idKnown(c)) continue;
        const why = this.idConflict(c.adapter.id, c, known);
        if (why) throw new ConfigError(why);
        known.push(c);
      }
    } catch (e) {
      await closeAll();
      throw e;
    }
    for (const b of all) this.launchChannel(b);
  }

  /**
   * Build one configured channel (not started yet), through its type's `create` (or the
   * embedder's `channelAdapter`). A bridge whose first `hello` fails does not stop the
   * daemon: once launched it is listed `failed` with the reason and keeps being retried
   * with the bridge's restart backoff; it turns `running` once a peer answers
   * (`ChannelInit.onState`). An entry the gateway cannot build (its type is not in the
   * gateway's registry, or `create` returned no channel: `badBuiltChannel` checks the shape) is a
   * `ConfigError` naming the entry and the type; a `create` that throws fails the start with its
   * own error. Only the shape is checked: what the adapter does once started is not (a `start`
   * that returns no promise, a `caps` that throws fail as their own error, e.g. a `TypeError`).
   */
  private async buildConfigChannel(cfg: ResolvedChannel, index: number, registry: ChannelRegistry = this.channelRegistry): Promise<BuiltChannel> {
    let entry: RunningChannel | undefined;
    let early: ChannelState | undefined;
    let readsOnState = false;
    const onState = (st: ChannelState) => {
      if (!entry) return void (early = st);
      this.channelState(entry, st);
    };
    const owner = registry.owner(cfg);
    const defaultEvidence = registry.defaultEvidence(cfg.type);
    // Each hello's id is checked against the running channels (a bridge without `id` learns its id there).
    const acceptId = (id: string) => this.idConflict(id, { owner, account: cfg.account, source: cfg }, this.channels.filter((e) => e !== entry));
    // An implicit entry (CF-4) is the composition root's: built by its type, never by the embedder's channelAdapter.
    const own = isImplicitChannel(cfg) ? undefined : this.o.channelAdapter?.(cfg);
    let built: CreatedChannel;
    if (own) built = { adapter: own };
    else {
      const m = registry.get(cfg.type);
      if (!m) throw new ConfigError(`channels[${index}]: channel type ${JSON.stringify(cfg.type)} is not registered with the gateway; give Gateway.start the channel registry the config was resolved with`);
      const config = (cfg as { config?: unknown }).config;
      // A copy: what `create` (or its adapter later) does to the entry never reaches the host's keys read from `source` (`evidence`, `ack`, …).
      built = await m.create(hostKeysCopied(cfg), {
        index,
        account: cfg.account,
        config,
        log: (l, msg, d) => this.log(l, msg, d),
        // Its own directory under the data directory, e.g. a Lark bot's open thinking bubbles (closed after a restart).
        stateDir: join(this.o.config.dataDir, 'channels', `${cfg.type}.${encodeURIComponent(cfg.account)}`),
        acceptId,
        get onState() {
          readsOnState = true;
          return onState;
        },
      });
      // A third party's module is untyped code: the shape of what it built is checked here (not what its adapter does once started).
      const bad = badBuiltChannel(built);
      if (bad) {
        const close = (built as { close?: unknown } | null)?.close;
        if (typeof close === 'function') await (async () => close.call(built))().catch(() => undefined);
        throw new ConfigError(`channels[${index}]: channel type ${JSON.stringify(cfg.type)}: create did not return a channel (bad ${bad})`);
      }
    }
    const { adapter, config, close, idKnown: settled } = built;
    return {
      adapter,
      account: cfg.account,
      ...(cfg.tier ? { tier: cfg.tier } : {}),
      ...(config !== undefined ? { config } : {}),
      ...(close ? { close: () => close.call(built) } : {}),
      ...(settled ? { idKnown: () => settled.call(built) } : {}),
      owner,
      defaultEvidence,
      source: cfg,
      bind: (e) => {
        entry = e;
        if (readsOnState) e.reportsState = true;
        if (early) this.channelState(e, early);
      },
    };
  }

  private launchChannel(b: BuiltChannel): RunningChannel {
    const e = this.startChannel(b);
    if (b.source) e.source = b.source;
    b.bind?.(e);
    // One that reported its state while built (a bridge: its caps are its peer's) is checked once it connects (channelState).
    if (idKnown(b) && !e.reported) this.checkGrant(e);
    return e;
  }

  /**
   * The source a channel's envelopes are stamped against: its id and account, and
   * the evidence it may give — the entry's `evidence` grant (default: what its type was
   * registered with, `ChannelRegistry.defaultEvidence`: caps for lark-bot and mail,
   * `device_only` for bridges and modules; caps for embedded adapters) ∩ the adapter's
   * current `caps.evidence` (a bridge's change with each hello), plus `none`; and whether every
   * sender on it is another party's agent (`caps.agentSenders`, applied after identify: ID-7).
   */
  private emitSource(e: RunningChannel): EmitSource {
    const caps = e.adapter.caps(e.account);
    const grant = e.source?.evidence ?? (e.defaultEvidence === 'caps' ? caps.evidence : UNGRANTED_EVIDENCE);
    const evidence: Evidence[] = [...caps.evidence.filter((x) => grant.includes(x)), 'none'];
    return { channel: e.adapter.id, account: e.account, evidence, declaresSender: caps.declaresSender, ...(caps.agentSenders === true ? { agentSenders: true } : {}) };
  }

  /** Warn about an `evidence` grant the adapter cannot give (it is only intersected with caps). */
  private checkGrant(e: RunningChannel): void {
    const caps = e.adapter.caps(e.account).evidence;
    const extra = (e.source?.evidence ?? []).filter((x) => x !== 'none' && !caps.includes(x));
    if (extra.length) this.log('warn', `channel ${e.adapter.id} (${e.account}): evidence ${extra.join(', ')} granted in the config, but the adapter cannot give it (caps.evidence: ${caps.join(', ') || 'none'}); ignored`);
  }

  /** Count and log (one per reason a minute) what stamping did to an envelope from `e`. */
  private stamped(e: RunningChannel, env: InboundEnvelope, r: IngressResult): void {
    const warn = (reason: string, msg: string) => {
      const now = Date.now();
      const at = (e.warnedAt ??= new Map()).get(reason);
      if (at !== undefined && now - at < 60_000) return;
      e.warnedAt.set(reason, now);
      this.log('warn', `channel ${e.adapter.id} (${e.account}): ${msg} (status counts every one)`);
    };
    if (!r.accepted && r.error?.startsWith(SOURCE_MISMATCH)) {
      e.rejected++;
      warn('source', `refused envelope ${env.id}: ${r.error.slice(SOURCE_MISMATCH.length).trim()}`);
    } else if (r.claimedEvidence !== undefined && r.action !== 'duplicate') {
      e.evidenceCapped++;
      warn('evidence', `envelope ${env.id} claims evidence ${r.claimedEvidence}, beyond this channel's cap (grant it with "evidence" on the channel entry); taken as none`);
    }
  }

  /** Build and start one configured channel next to the running ones (live apply), through `registry` (the one the file resolved with). */
  private async startConfigChannel(cfg: ResolvedChannel, index: number, registry: ChannelRegistry): Promise<RunningChannel> {
    const b = await this.buildConfigChannel(cfg, index, registry);
    // stop() may have run while it was built: close it rather than start it into closed stores.
    if (this.stopped) {
      await b.close?.().catch(() => undefined);
      throw new Error('gateway stopping');
    }
    const why = idKnown(b) ? this.idConflict(b.adapter.id, b, this.channels) : undefined;
    if (why) {
      await b.close?.().catch(() => undefined);
      throw new ConfigError(why);
    }
    return this.launchChannel(b);
  }

  /**
   * Why a channel (`id`; its owner, account and entry) cannot run next to `others`, if it
   * cannot: one channel id belongs to one adapter, only accounts differ (channel-stamping
   * F4), and a configured channel takes a reserved id only when its type declares it
   * (`ChannelRegistry.mayUse`: bridges and modules never take a built-in id).
   */
  private idConflict(id: string, ch: { owner: ChannelOwner; account: string; source?: ResolvedChannel }, others: Iterable<{ adapter: ChannelAdapter; owner: ChannelOwner; account: string }>): string | undefined {
    const { owner, account } = ch;
    if (ch.source && !this.channelRegistry.mayUse(ch.source.type, id)) return `channel id ${JSON.stringify(id)} is a built-in channel id; ${ownerName(owner)} cannot use it`;
    for (const o of others) {
      if (o.adapter.id !== id) continue;
      if (o.owner !== owner) return `channel id ${JSON.stringify(id)} belongs to ${ownerName(o.owner)}; ${ownerName(owner)} cannot use it too (one channel id is one adapter, only accounts differ)`;
      if (o.account === account) return `two channels have the same (channel, account) = (${id}, ${account}); give one another account`;
    }
    return undefined;
  }

  /** A channel reported its connection state (`ChannelInit.onState`, a bridge's peer): `running` once connected, else `failed` and retrying. */
  private channelState(entry: RunningChannel, st: ChannelState): void {
    if (entry.ac.signal.aborted || entry.state === 'stopped') return;
    entry.reported = true;
    entry.reportsState = true;
    const was = entry.state;
    if (st.connected) {
      entry.connected = true;
      delete entry.disconnectedSince;
      entry.state = 'running';
      delete entry.error;
      if (was === 'failed') this.log('info', `channel ${entry.adapter.id} (${entry.account}) connected`);
      this.checkGrant(entry);
    } else {
      if (entry.connected || entry.disconnectedSince === undefined) entry.disconnectedSince = Date.now();
      entry.connected = false;
      entry.state = 'failed';
      entry.error = `${st.error ?? 'not connected'}; retrying`;
      if (was !== 'failed') this.log('warn', `channel ${entry.adapter.id} (${entry.account}): ${entry.error}`);
    }
  }

  /**
   * `console.liveChannels`: make the running configured channels match the config file's
   * `channels` (after `PUT /api/config` or a provisioned bot). Entries are compared as
   * resolved (env references substituted, so a changed secret counts as a change):
   * removed and changed ones stop, new and changed ones start (stops first, so an app
   * moved to another entry never runs twice), unchanged ones keep running (one whose
   * `start` already ended is started again).
   *
   * `started` lists channels launched that had not failed when the answer was made: a
   * bridge whose first connect failed (it keeps retrying), or a channel whose `start`
   * rejects within `channelStartGraceMs`, is listed in `failed` instead, and so is an
   * unchanged one still failing; the file then does not count as applied. A failure
   * an adapter only logs (it retries internally, as lark-bot does with bad credentials)
   * or one after the grace shows in `GET /api/status` only. The file is resolved, and new
   * channels built, as the next start would (its module files imported, `ConfigStore.resolveImported`);
   * one whose module file's descriptor adds admin routes the console did not mount at the start
   * is `failed` (it runs from the next start). Returns undefined when it is off, there is no
   * config file, or the file does not resolve.
   */
  applyChannels(): Promise<{ applied: 'live' | 'restart'; channels: AdminChannelsApplied; restartSections?: string[] } | undefined> {
    const p = this.applying.then(() => this.applyChannelsNow());
    this.applying = p.catch(() => undefined);
    return p;
  }

  private async applyChannelsNow(): Promise<{ applied: 'live' | 'restart'; channels: AdminChannelsApplied; restartSections?: string[] } | undefined> {
    const store = this.configStore;
    if (this.stopped || !store || !this.o.config.console.liveChannels) return undefined;
    this.configWatcher?.syncFingerprint();
    let cur: { raw: unknown; revision: string; parseError?: string };
    try {
      cur = store.read();
    } catch (e) {
      const error = (e as Error).message;
      this.log('warn', `config not applied (running config unchanged): ${error}`);
      this.setConfigFollow({ state: 'invalid', at: Date.now(), error, message: 'invalid config file; running config unchanged' });
      return undefined;
    }
    if (cur.revision === 'none') {
      const error = `config file ${store.path} is missing`;
      this.log('warn', `config not applied (running config unchanged): ${error}`);
      this.setConfigFollow({ state: 'invalid', at: Date.now(), error, message: 'invalid config file; running config unchanged' });
      return undefined;
    }
    if (cur.parseError) {
      const error = `the config file is not valid JSON: ${cur.parseError}`;
      this.log('warn', `config not applied (running config unchanged): ${error}`);
      this.setConfigFollow({ state: 'invalid', at: Date.now(), revision: cur.revision, error, message: 'invalid config file; running config unchanged' });
      return undefined;
    }
    let next: ResolvedChannel[];
    let registry: ChannelRegistry;
    try {
      ({
        config: { channels: next },
        channelRegistry: registry,
      } = await store.resolveImported(cur.raw));
    } catch (e) {
      const error = (e as Error).message;
      this.log('warn', `config not applied (running config unchanged): ${error}`);
      this.setConfigFollow({ state: 'invalid', at: Date.now(), revision: cur.revision, error, message: 'invalid config file; running config unchanged' });
      return undefined;
    }
    const ref = (c: ResolvedChannel) => ({ type: c.type, account: c.account });
    // TN-6: the accounts of the file's channels, claimed before any starts; a refused one is not started.
    const refused = this.claimAccounts(next, registry);
    this.accountRefused.clear();
    const want = next.map((c, index) => ({ c, index, key: canonical(c), kept: false, refused: refused[index] }));
    const stop: RunningChannel[] = [];
    for (const e of this.channels) {
      if (!e.source) continue;
      if (e.ended) {
        stop.push(e);
        continue;
      }
      const key = canonical(e.source);
      const same = want.find((w) => !w.kept && w.key === key);
      if (same) same.kept = true;
      else stop.push(e);
    }
    const out: AdminChannelsApplied = { started: [], stopped: [] };
    for (const e of stop) {
      await this.stopChannel(e);
      out.stopped.push(ref(e.source!));
    }
    const failed: NonNullable<AdminChannelsApplied['failed']> = [];
    const launched: RunningChannel[] = [];
    // The admin routes the console serves: the ones it mounted at the start.
    const mounted = new Set(this.channelRegistry.adminContributions.map((c) => c.admin));
    for (const w of want) {
      if (w.kept) continue;
      if (this.stopped) break;
      try {
        if (w.refused !== undefined) {
          this.accountRefused.set(`${w.c.type}\0${w.c.account}`, w.refused);
          throw new ConfigError(w.refused);
        }
        this.assertTenantChannelClaimable(w.c, w.index, registry);
        const admin = descriptorAdmin(registry, w.c);
        if (admin && !mounted.has(admin))
          throw new ConfigError(`channels[${w.index}]: its module file's descriptor adds admin routes, which the console mounts when the daemon starts: restart the daemon to run it`);
        const e = await this.startConfigChannel(w.c, w.index, registry);
        // Sessions already open render to it too, as if it had been there at their start.
        for (const key of this.lanes.keys()) this.compose(key, e);
        launched.push(e);
      } catch (err) {
        failed.push({ ...ref(w.c), error: (err as Error).message });
        // Under its channel id when known before it is built (`ChannelModule.idOf`: lark-bot, mail, a bridge's `id`); a module's only once loaded.
        const id = registry.idOf(w.c) ?? w.c.type;
        this.configured.set(`${id}\0${w.c.account}`, { id, account: w.c.account });
        this.log('error', `channel ${w.c.type} (${w.c.account}) not started: ${(err as Error).message}`);
      }
    }
    // A start that fails at once (bad config, unreachable service) is not reported as started.
    const grace = this.o.channelStartGraceMs ?? 1000;
    const pending = launched.filter((e) => !e.reported && !e.ended);
    if (pending.length && grace > 0) await within(Promise.all(pending.map((e) => e.running)), grace);
    for (const e of launched) {
      if (e.ended) {
        // Its start rejected: forget it, so the next apply starts it again.
        failed.push({ ...ref(e.source!), error: e.error ?? 'the channel stopped' });
        if (!this.stopped) await this.stopChannel(e, false);
      } else if (e.state === 'failed') failed.push({ ...ref(e.source!), error: e.error ?? 'not connected' });
      else out.started.push(ref(e.source!));
    }
    // An unchanged channel that is still failing keeps the file from counting as applied.
    for (const e of this.channels) if (e.source && !launched.includes(e) && e.state === 'failed') failed.push({ ...ref(e.source), error: e.error ?? 'failed' });
    if (failed.length) out.failed = failed;
    else store.channelsApplied(cur.raw);
    (this.o.config as { channels: ResolvedChannel[] }).channels = this.channels.flatMap((e) => (e.source ? [e.source] : []));
    if (out.started.length || out.stopped.length || failed.length) {
      const list = (xs: { type: string; account: string }[]) => xs.map((x) => `${x.type} (${x.account})`).join(', ') || 'none';
      this.log('info', `channels applied live: started ${list(out.started)}; stopped ${list(out.stopped)}${failed.length ? `; failed ${list(failed)}` : ''}`);
    }
    const applied = store.appliedOf(cur.raw);
    const restartSections = store.pendingRestartSections?.(cur.raw) ?? [];
    const message = restartSections.length > 0 ? `takes effect at the next start: ${restartSections.join(', ')}` : undefined;
    if (restartSections.length > 0) {
      this.log('info', `config changes outside channels (${restartSections.join(', ')}) — takes effect at the next start`);
    }
    this.setConfigFollow({
      state: 'ok',
      at: Date.now(),
      revision: cur.revision,
      applied,
      ...(restartSections.length > 0 ? { restartSections, message } : {}),
      channels: out,
    });
    return { applied, channels: out, ...(restartSections.length > 0 ? { restartSections } : {}) };
  }

  private assertTenantChannelClaimable(ch: ResolvedChannel, index: number, registry: ChannelRegistry): void {
    const tenant = this.o.config.tenant;
    if (!tenant || tenant.local) return;
    const meta = tenantChannelModuleMeta(registry.get(ch.type));
    if (meta && !meta.allowUnclaimed && !registry.platformAccount(ch)) {
      throw new ConfigError(`channels[${index}]: deployment-installed module channel ${JSON.stringify(ch.type)} has no platformAccount (TN-6: configure platformAccount/accountFields or set allowUnclaimed: true)`);
    }
  }

  /**
   * TN-6: claim the platform accounts of `channels` (`GatewayOptions.claimAccounts`); per channel,
   * why it may not start (undefined: it may). A kept channel whose account was claimed before is
   * claimed again, unchanged.
   */
  private claimAccounts(channels: readonly ResolvedChannel[], registry: ChannelRegistry): (string | undefined)[] {
    const claim = this.o.claimAccounts;
    if (!claim) return channels.map(() => undefined);
    const accounts = channels.map((ch) => registry.platformAccount(ch));
    const answers = claim(accounts);
    return channels.map((_, i) => answers[i]);
  }

  /** The channels not started because another tenant holds their platform account (TN-6), as `<type> (<account>)` → why. */
  refusedAccounts(): ReadonlyMap<string, string> {
    return new Map([...this.accountRefused].map(([k, why]) => [k.replace('\0', ' (') + ')', why]));
  }

  /** Stop one running channel and the compositors rendering to it, and forget it. */
  private async stopChannel(e: RunningChannel, forget = true): Promise<void> {
    e.ac.abort();
    // Removed from the config: no longer configured. A start that failed stays configured (it is just not running).
    if (forget) this.configured.delete(`${e.adapter.id}\0${e.account}`);
    await within(e.running, 3000);
    const comps = this.compositors.filter((c) => this.compositorAdapter.get(c) === e.adapter);
    await within(Promise.all(comps.map((c) => c.stop())), 5000);
    for (const c of comps) this.compositors.splice(this.compositors.indexOf(c), 1);
    for (const [key, list] of this.sessionCompositors) {
      const rest = list.filter((c) => !comps.includes(c));
      if (rest.length !== list.length) this.sessionCompositors.set(key, rest);
    }
    await within(e.close?.().catch(() => undefined), 3000);
    const i = this.channels.indexOf(e);
    if (i >= 0) this.channels.splice(i, 1);
    e.state = 'stopped';
    delete e.error;
    this.log('info', `channel ${e.adapter.id} (${e.account}) stopped`);
  }

  private startChannel(ch: { adapter: ChannelAdapter; account: string; owner: ChannelOwner; defaultEvidence: DefaultEvidence; tier?: Tier; config?: unknown; close?: () => Promise<void> }): RunningChannel {
    const ac = new AbortController();
    const now = Date.now();
    // Built before start(): an adapter may emit synchronously, before its first await.
    const entry: RunningChannel = {
      adapter: ch.adapter,
      account: ch.account,
      ...(ch.tier ? { tier: ch.tier } : {}),
      ac,
      running: Promise.resolve(),
      state: 'running',
      startedAt: now,
      connected: false,
      disconnectedSince: now,
      owner: ch.owner,
      defaultEvidence: ch.defaultEvidence,
      rejected: 0,
      evidenceCapped: 0,
      ...(ch.close ? { close: ch.close } : {}),
    };
    // Test hooks on: `test.fault drop-response` applies to this adapter's sends (no change without an injection).
    this.testHooks?.wrap(ch.adapter);
    entry.running = ch.adapter
      .start({
        account: ch.account,
        config: ch.config,
        signal: ac.signal,
        blobs: this.blobs,
        // Stamped against this instance: an envelope claiming another (channel, account) is refused.
        emit: async (env) => {
          const r = await this.accept(env, this.emitSource(entry));
          this.stamped(entry, env, r);
          // Test hooks on: keep the message as emitted for `test.replay` (memory only, bounded).
          if (this.testHooks && r.accepted && r.action !== 'duplicate' && r.inputId !== undefined) this.testHooks.keep(r.inputId, env);
          if (r.accepted) return {
            accepted: true,
            ...(r.inputId !== undefined ? { inputId: r.inputId } : {}),
            ...(r.action === 'resolve' && r.result
              ? {
                  actionResult: {
                    ok: r.result.ok,
                    ...(!r.result.ok && r.result.reason ? { reason: r.result.reason } : {}),
                    ...(!r.result.ok && r.result.message ? { message: r.result.message } : {}),
                  },
                }
              : {}),
          };
          // Starting or stopping is "not now" (retryable per IN-7); an invalid envelope is never taken.
          const retryableRefusal = r.error === GATEWAY_STOPPING || r.error === GATEWAY_STARTING;
          return { accepted: false, ...(r.error !== undefined ? { error: r.error } : {}), ...(!retryableRefusal ? { permanent: true } : {}) };
        },
        log: (level, msg) => this.log(level, `${ch.adapter.id}: ${msg}`),
      })
      .then(
        () => {
          entry.ended = true;
          entry.state = 'stopped';
          entry.connected = false;
          entry.disconnectedSince ??= Date.now();
          delete entry.error;
        },
        (err: Error) => {
          entry.ended = true;
          entry.state = 'failed';
          entry.connected = false;
          entry.disconnectedSince ??= Date.now();
          entry.error = err.message;
          this.log('error', `channel ${ch.adapter.id} stopped: ${err.message}`);
        },
      );
    this.channels.push(entry);
    this.configured.set(`${ch.adapter.id}\0${ch.account}`, { id: ch.adapter.id, account: ch.account });
    this.log('info', `channel ${ch.adapter.id} (${ch.account}) started`);
    return entry;
  }

  /**
   * The channel that sends to a route: the entry of its (id, account), else — only
   * when that id has a single entry — that one (a host naming the one bot's account
   * otherwise). With several accounts of an id (several Lark bots) there is no guess:
   * a message never goes out as another bot (decision 8).
   */
  private channelFor(r: { channel: string; account: string }): RunningChannel | undefined {
    const same = this.channels.filter((x) => x.adapter.id === r.channel && !x.ended);
    const own = same.find((x) => x.account === r.account);
    if (own) return own;
    // The fallback counts configured entries, not running ones: a stopped or failed bot b must not turn a into the one bot.
    return same.length === 1 && this.configuredAccounts(r.channel).length <= 1 ? same[0] : undefined;
  }

  /** Accounts of the entries configured (or injected) for a channel id, running or not. */
  private configuredAccounts(channel: string): string[] {
    return [...this.configured.values()].filter((x) => x.id === channel).map((x) => x.account);
  }

  /** Why no instance sends to this route: configured but not running, or not configured; and what is available. */
  private noChannelMessage(r: { channel: string; account: string }): string {
    const avail = this.channels.filter((x) => !x.ended).map((x) => `${x.adapter.id} (${x.account})`).join(', ') || 'none';
    const configured = this.configured.has(`${r.channel}\0${r.account}`);
    const why = configured ? `channel ${r.channel} with account ${r.account} is configured but not running` : `no channel ${r.channel} with account ${r.account} is configured`;
    return `${why}; never sent as another account (available: ${avail})`;
  }

  /** Caps and tier of the running channel that renders replies to (channel, account), for the input's `reply` summary. */
  private replyCaps(channel: string, account: string) {
    const ch = this.channelFor({ channel, account });
    if (!ch) return undefined;
    const caps = ch.adapter.caps(account);
    return { caps, tier: ch.tier ?? caps.defaultTier };
  }

  private async recoverOutbox(): Promise<void> {
    const recovered = await this.outbox.recoverAsync({
      // DL-4: exact (channel, account) match only; never replay an offline or removed account through another account.
      resolveChannel: (route) => {
        const ch = this.channels.find((x) => x.adapter.id === route.channel && x.account === route.account && !x.ended);
        return ch?.adapter;
      },
      onUncertain: (rec) => {
        const dest = `${rec.route.channel}/${rec.route.account} (${rec.route.conversationId})`;
        const ref = rec.turnId ? `session ${rec.sessionKey}, turn ${rec.turnId}` : `session ${rec.sessionKey}`;
        const preview = sanitizeOutboxPreview(rec.preview);
        const raw = `A message to ${dest} (${ref}) was in flight during a restart and may not have arrived.${preview ? ` Preview: ${preview}` : ''}`;
        const text = Gateway.truncateHeadUtf16(raw, 2000);
        const target = Gateway.truncateHeadUtf16(rec.sessionKey, 512);
        this.waits.addOwnerNotice(
          `delivery_uncertain:${rec.operationId}`,
          {
            code: 'delivery_uncertain',
            text,
            target,
          },
          rec.sessionKey,
        );
      },
      log: (level, msg) => this.log(level, msg),
      onRestoreFailure: (f) => this.recordRestoreFailure(f),
    });
    for (const r of recovered) {
      if (r.status === 'delivered') {
        this.log('info', `delivery ${r.operationId} was in flight when the previous daemon stopped; replayed once and settled delivered`);
      } else if (r.status === 'rejected') {
        this.log('warn', `delivery ${r.operationId} was in flight when the previous daemon stopped; replay rejected (${r.error ?? 'rejected'})`);
      } else {
        this.log('warn', `delivery ${r.operationId} was in flight when the previous daemon stopped; settled unknown (${r.error ?? 'not resent'})`);
      }
    }
  }

  /** Record a startup restore failure for preflight telemetry and (when session-scoped) `SessionInfo`. */
  private recordRestoreFailure(failure: RestoreFailure): void {
    const dedupKey = `${failure.kind}\0${failure.key}`;
    if (!this.allRestoreFailureKeys.has(dedupKey)) {
      this.allRestoreFailureKeys.add(dedupKey);
      this.allRestoreFailures.push(failure);
    }
    const key = failure.sessionKey;
    if (!key) return;
    if (!this.restoreFailures.has(key)) {
      this.restoreFailures.set(key, failure);
    }
  }

  /** Startup restore failure for `sessionKey` while its lane has no open harness. */
  private activeRestoreFailure(sessionKey: string): RestoreFailure | undefined {
    if (this.lanes.get(sessionKey)?.harnessOpen() === true) return undefined;
    return this.restoreFailures.get(sessionKey);
  }

  /**
   * Observed (hand-opened) sessions are skipped during pre-module recovery so their module's
   * observe adapter can rebind them in `modules.start()`. Any leftover `snapshot.queued` entries
   * not restored into a live lane's queue are settled explicitly so no ghost IDs remain (RS-6).
   */
  private settleObservedLeftoverInputs(): void {
    const keys = this.hub.log.activeSessions ? this.hub.log.activeSessions().map((a) => a.sessionKey) : this.hub.log.sessions();
    restoreEach(
      keys,
      (key) => {
        if (key.startsWith('run:') || !this.isObservedSession(key)) return;
        const snap = this.hub.snapshot(key);
        const inLane = new Set(this.lanes.get(key)?.queued() ?? []);
        const ids = snap.queued.filter((id) => !snap.turn?.inputIds.includes(id) && !inLane.has(id));
        if (!ids.length) return;
        const reason = this.index.get(key)?.endedAt !== undefined ? 'session_ended' : HOST_RESTARTED;
        this.hub.append(key, {
          ts: Date.now(),
          level: 'primary',
          audience: 'status',
          durability: 'durable',
          body: { t: 'input.rejected', inputIds: ids, reason },
        });
        this.log('warn', `${key}: ${ids.length} observed session leftover input(s) settled (${reason})`);
      },
      {
        kind: 'observed_session',
        keyOf: (k) => k,
        sessionKeyOf: (k) => k,
        log: (level, msg) => this.log(level, msg),
        onFailure: (f) => this.recordRestoreFailure(f),
      },
    );
  }

  /**
   * Idempotent startup repair for host-driven sessions whose `daemon_session_agents` pin was lost
   * (for example, deleted by an earlier release whose `healObservedAgents` misclassified a driven
   * pane session following a hand-resumed terminal). Restores the pin from durable placement
   * history (`session_index.agent` or `session.placed` in the event log) and never guesses when
   * no placement agent is recorded.
   */
  private repairDrivenAgentPins(): void {
    const seen = new Set<string>();
    const candidates = this.index.drivenCandidateKeys();
    restoreEach(
      candidates,
      (key) => {
        if (seen.has(key) || key.startsWith('run:')) return;
        seen.add(key);
        const row = this.index.get(key);
        if (this.isObservedSession(key, row)) return;
        if (!this.isHostDrivenSession(key, row)) return;
        if (this.records.agentOf(key) !== undefined) return;
        let recovered = row?.agent;
        if (recovered === undefined) {
          for (const e of this.hub.log.read(key, 0)) {
            if (e.body.t === 'session.placed' && typeof e.body.agent === 'string' && e.body.agent.length > 0) {
              recovered = e.body.agent;
            }
          }
        }
        if (recovered !== undefined) {
          this.records.setAgent(key, recovered);
          this.log('info', `${key}: restored missing agent pin ${JSON.stringify(recovered)} from session placement history`);
          return;
        }
        if (
          Object.values(this.o.config.agents).some((a) => a.configured) &&
          (this.placeRecord(key)?.pane !== undefined || row?.pane !== undefined || row?.observe !== undefined)
        ) {
          this.log(
            'warn',
            `${key}: driven session is missing its agent pin and no placement agent is recorded in index or log; leaving unpinned (falls back to key prefix or defaultAgent, or fails closed if none)`,
          );
        }
      },
      {
        kind: 'session_pin_repair',
        keyOf: (k) => k,
        sessionKeyOf: (k) => k,
        log: (level, msg) => this.log(level, msg),
        onFailure: (f) => this.recordRestoreFailure(f),
      },
    );
  }

  /**
   * Clear any stale configured-agent pin left on a pure hand-opened observed session by an earlier
   * daemon before `adoptRunningTurns` and `modules.start()` run, so the session heals and rebinds
   * to its observe agent automatically. Never deletes pins of host-driven sessions (even when
   * temporarily following a hand-resumed terminal).
   */
  private healObservedAgents(): void {
    restoreEach(
      this.index.observedKeys(),
      (key) => {
        if (key.startsWith('run:')) return;
        const row = this.index.get(key);
        if (!this.isObservedSession(key, row)) return;
        if (!row?.observe || row.observe.origin === 'pane') return;
        const pinned = this.records.agentOf(key);
        if (pinned !== undefined && this.records.launchOf(key) === undefined) {
          this.records.deleteAgent(key);
          this.log('warn', `${key}: cleared stale configured-agent pin ${JSON.stringify(pinned)} on observed session`);
        }
      },
      {
        kind: 'observed_session_heal',
        keyOf: (k) => k,
        sessionKeyOf: (k) => k,
        log: (level, msg) => this.log(level, msg),
        onFailure: (f) => this.recordRestoreFailure(f),
      },
    );
  }

  /**
   * Recover sessions left by a previous process: adopt or settle dangling turns (strictly gated
   * by `adoptionBarrier`), then restore leftover queued inputs for every interactive non-ended
   * session (RS-6). Explicitly settle leftovers on ended sessions (`session_ended`) and sessions
   * whose configured agent was removed (`agent_unavailable`, FC-1).
   */
  private async adoptRunningTurns(): Promise<void> {
    const keys = this.hub.log.activeSessions ? this.hub.log.activeSessions().map((a) => a.sessionKey) : this.hub.log.sessions();
    await restoreEachAsync(
      keys,
      async (key) => {
        if (key.startsWith('run:')) return; // runs are settled at start (Runs.settleAllDangling)
        // Observed (hand-opened) sessions are owned by their terminal and reopened by their module's
        // observe adapter once modules start; leftover queued inputs are settled after `modules.start()`.
        if (this.isObservedSession(key)) return;
        const snap = this.hub.snapshot(key);
        if (this.index.get(key)?.endedAt !== undefined) {
          const withdrawn = withdrawLeftoverRequestsFromLog(this.hub, key, 'session_ended');
          if (withdrawn.length) this.log('warn', `${key}: ${withdrawn.length} open request(s) on ended session withdrawn (session_ended)`);
          const settled = settleLeftoverInputs(this.hub, key, 'session_ended');
          if (settled.length) this.log('warn', `${key}: ${settled.length} queued input(s) on ended session settled (session_ended)`);
          return;
        }
        const hasQueued = snap.queued.some((id) => !snap.turn?.inputIds.includes(id));
        const hasPending = snap.pendingRequests.length > 0;
        const reopen = this.adopts(snap.harness);
        const durable = this.isDurableDispatch(snap.harness);
        const unavail = snap.harness ? this.o.config.harnesses[snap.harness]?.unavailable !== undefined : false;
        if (!snap.turn) {
          if (hasPending) {
            try {
              if (reopen) {
                if (!this.o.restoreOnly && snap.harness !== undefined && !parsePlacedInstance(snap.harness)) await this.hydrateLocalCatalogModel(key, snap.harness);
                const lane = this.lane(key);
                lane.hydratePendingRequests();
                if (!this.o.restoreOnly) {
                  await lane.open();
                  this.log('info', `${key}: reopened to reconcile ${snap.pendingRequests.length} pending request(s)`);
                }
              } else {
                const ids = await this.lane(key).withdrawLeftoverRequests(HOST_RESTARTED);
                if (ids.length) this.log('warn', `${key}: withdrew ${ids.length} leftover open request(s) (host_restarted)`);
              }
            } catch (e) {
              if (e instanceof LaneUnavailableError && e.code === 'agent_unavailable') {
                recordRestoreError('session', key, e, {
                  sessionKey: key,
                  log: (level, msg) => this.log(level, msg),
                  onFailure: (f) => this.recordRestoreFailure(f),
                  formatMessage: (f) => `${f.key}: could not reconcile pending requests: ${f.reason}`,
                });
                withdrawLeftoverRequestsFromLog(this.hub, key, 'agent_unavailable');
                if (hasQueued) {
                  const settled = settleLeftoverInputs(this.hub, key, 'agent_unavailable');
                  if (settled.length) this.log('warn', `${key}: ${settled.length} queued input(s) settled (agent_unavailable)`);
                }
                return;
              }
              recordRestoreError('session', key, e, {
                sessionKey: key,
                log: (level, msg) => this.log(level, msg),
                onFailure: (f) => this.recordRestoreFailure(f),
                formatMessage: (f) => `${f.key}: could not reopen for pending requests: ${f.reason}`,
              });
              const lane = this.lanes.get(key);
              if (lane) {
                if (unavail) lane.dropUnconfirmedRequests();
                else if (reopen && !durable) await lane.withdrawLeftoverRequests('harness_closed').catch(() => undefined);
              }
            }
          }
          if (hasQueued) await this.restoreQueued(key);
          return;
        }
        const prevTurn = snap.turn;
        try {
          if (reopen) {
            if (!this.o.restoreOnly && snap.harness !== undefined && !parsePlacedInstance(snap.harness)) await this.hydrateLocalCatalogModel(key, snap.harness);
            const lane = this.lane(key);
            if (hasPending) lane.hydratePendingRequests();
            if (!this.o.restoreOnly) {
              await lane.open(undefined, { settleNow: true });
              if (!this.hub.snapshot(key).turn && this.wasTurnCutOnRestart(key, prevTurn.turnId)) {
                this.emitTurnCutNotice(key, prevTurn.turnId);
                this.log('warn', `${key}: turn ${prevTurn.turnId} was running when the previous daemon stopped and could not be adopted; settled ambiguous (host_restarted)`);
              } else {
                this.log('info', `${key}: reopened to adopt turn ${prevTurn.turnId}`);
              }
            }
          } else {
            const lane = this.lane(key);
            await lane.settleLeftover();
            if (this.hub.snapshot(key).pendingRequests.length > 0) {
              await lane.withdrawLeftoverRequests(HOST_RESTARTED);
            }
            if (this.wasTurnCutOnRestart(key, prevTurn.turnId)) {
              this.emitTurnCutNotice(key, prevTurn.turnId);
            }
            this.log('warn', `${key}: turn ${prevTurn.turnId} was running when the previous daemon stopped and its harness cannot resume it; settled ambiguous (host_restarted)`);
          }
        } catch (e) {
          if (e instanceof LaneUnavailableError && e.code === 'agent_unavailable') {
            recordRestoreError('session', key, e, {
              sessionKey: key,
              log: (level, msg) => this.log(level, msg),
              onFailure: (f) => this.recordRestoreFailure(f),
              formatMessage: (f) => `${f.key}: could not ${reopen ? 'reopen' : 'settle the turn it left'}: ${f.reason}`,
            });
            withdrawLeftoverRequestsFromLog(this.hub, key, 'agent_unavailable');
            if (hasQueued) {
              const settled = settleLeftoverInputs(this.hub, key, 'agent_unavailable');
              if (settled.length) this.log('warn', `${key}: ${settled.length} queued input(s) settled (agent_unavailable)`);
            }
            return;
          }
          recordRestoreError('session', key, e, {
            sessionKey: key,
            log: (level, msg) => this.log(level, msg),
            onFailure: (f) => this.recordRestoreFailure(f),
            formatMessage: (f) => `${f.key}: could not ${reopen ? 'reopen' : 'settle the turn it left'}: ${f.reason}`,
          });
          const lane = this.lanes.get(key);
          if (lane && hasPending) {
            if (unavail) lane.dropUnconfirmedRequests();
            else if (reopen && !durable) await lane.withdrawLeftoverRequests('harness_closed').catch(() => undefined);
          }
        }
        // Always restore queued inputs onto an existing lane (even if `open()` failed transiently):
        // `restoreQueued()` skips `pump()` while `this.dangling` is still set, preserving RS-2 while
        // guaranteeing no permanent ghost IDs once the harness recovers (IN-1, RS-6).
        if (hasQueued && this.lanes.has(key)) await this.restoreQueued(key);
      },
      {
        kind: 'session',
        keyOf: (k) => k,
        sessionKeyOf: (k) => k,
        log: (level, msg) => this.log(level, msg),
        onFailure: (f) => this.recordRestoreFailure(f),
      },
    );
  }

  /**
   * Feature `session.pane` (docs/design/session-placement §5.6 step 1c): a pane-hosted session's
   * terminal UI outlives the daemon, and its machine's executor follows it again (the local one
   * restarts with the daemon); each such session's lane is opened at start, so what happens in its
   * tab reaches the session (and every client's view of it) without waiting for a new input. One
   * whose terminal UI exited opens with no tab: its next input starts it again (`--resume`, a new tab).
   * Only sessions created in a tab on a machine's executor that ran there (a native id), not archived.
   */
  /**
   * Re-follow a single non-live, non-archived pane-placed host-driven session whose conversation is
   * currently held by a live hand-opened terminal on its executor (RS-10). Never opens a tab or
   * spawns a headless process; never touches archived or headless sessions.
   */
  private async reopenDrivenPane(key: string): Promise<boolean> {
    if (this.stopped || this.o.restoreOnly || key.startsWith('run:') || key.startsWith('observe:')) return false;
    const place = this.placeRecord(key);
    if (!place?.pane || !parsePlacedInstance(place.instance) || this.index.archivedAt(key) !== undefined) return false;
    if (this.nativeIdOf(key, place.instance) === undefined) return false;
    const existing = this.lanes.get(key);
    if (existing?.harnessOpen()) return false;
    const lane = existing ?? this.lane(key);
    const live = await lane.reopenPendingHarness();
    if (live) {
      this.restoreFailures.delete(key);
      this.log('info', `${key}: re-followed its agent in a herdr terminal`);
    }
    return live;
  }

  private reopenPaneSessions(): void {
    restoreEach(
      this.index.paneKeys(),
      (key) => {
        if (key.startsWith('run:')) return;
        const place = this.placeRecord(key);
        if (!place?.pane || !parsePlacedInstance(place.instance) || this.index.archivedAt(key) !== undefined) return;
        if (this.nativeIdOf(key, place.instance) === undefined) return;
        if (this.o.restoreOnly) {
          // Validate lane/agent resolution synchronously in preflight without opening the harness or dialing executors.
          this.lane(key);
          return;
        }
        restoreDetached(
          'pane_session',
          key,
          async () => {
            const lane = this.lane(key);
            await lane.open();
            this.restoreFailures.delete(key);
            this.log('info', `${key}: reopened to follow its agent in a herdr tab`);
          },
          {
            sessionKey: key,
            log: (level, msg) => this.log(level, msg),
            onFailure: (f) => this.recordRestoreFailure(f),
            formatMessage: (f) => `${f.key}: could not reopen its pane session: ${f.reason}`,
          },
        );
      },
      {
        kind: 'pane_session',
        keyOf: (k) => k,
        sessionKeyOf: (k) => k,
        log: (level, msg) => this.log(level, msg),
        onFailure: (f) => this.recordRestoreFailure(f),
      },
    );
  }

  private wasTurnCutOnRestart(sessionKey: string, turnId: string): boolean {
    const evs = this.hub.log.readBefore
      ? this.hub.log.readBefore(sessionKey, this.hub.log.head(sessionKey) + 1, 32).events
      : this.hub.log.read(sessionKey, 0);
    for (let i = evs.length - 1; i >= 0; i--) {
      const b = evs[i]!.body;
      if (b.t === 'turn.completed' && b.turnId === turnId) {
        return b.status === 'ambiguous' && b.error?.code === 'host_restarted';
      }
    }
    return false;
  }

  /**
   * Harness-agnostic notice emitted once per cut turn (`eventId = 'turn_cut:' + turnId`)
   * when a running turn from a prior daemon settles `ambiguous (host_restarted)` without adoption,
   * routed to the session's direct upstream (or matching rules).
   */
  private emitTurnCutNotice(sessionKey: string, turnId: string, reason: 'host_restarted' | 'executor_restarted' = 'host_restarted'): void {
    if (sessionKey.startsWith('run:')) return;
    const agentName = this.laneInfo.get(sessionKey)?.agent.name ?? this.records.agentOf(sessionKey) ?? this.o.config.defaultAgent;
    const what = reason === 'executor_restarted' ? 'an executor restart' : 'a daemon restart';
    const raw = `Turn ${turnId} on session ${sessionKey} (agent ${agentName}) was interrupted by ${what} and could not be resumed. Send a follow-up message to continue the session.`;
    const text = Gateway.truncateHeadUtf16(raw, 2000);
    this.dispatchSessionNotice({
      eventId: `turn_cut:${turnId}`,
      category: 'failed',
      code: 'turn_cut',
      sessionKey,
      text,
      critical: true,
    });
  }

  private async restoreQueued(key: string): Promise<void> {
    try {
      const lane = this.lane(key);
      if (this.o.restoreOnly) return;
      const ids = await lane.restoreQueued();
      if (ids.length) this.log('info', `${key}: ${ids.length} queued input(s) restored from log`);
    } catch (e) {
      if (e instanceof LaneUnavailableError && e.code === 'agent_unavailable') {
        recordRestoreError('session', key, e, {
          sessionKey: key,
          log: (level, msg) => this.log(level, msg),
          onFailure: (f) => this.recordRestoreFailure(f),
          formatMessage: (f) => `${f.key}: could not restore queued inputs: ${f.reason}`,
        });
        const settled = settleLeftoverInputs(this.hub, key, 'agent_unavailable');
        if (settled.length) this.log('warn', `${key}: ${settled.length} queued input(s) settled (agent_unavailable)`);
        return;
      }
      recordRestoreError('session', key, e, {
        sessionKey: key,
        log: (level, msg) => this.log(level, msg),
        onFailure: (f) => this.recordRestoreFailure(f),
        formatMessage: (f) => `${f.key}: could not restore queued inputs: ${f.reason}`,
      });
    }
  }

  /** Config watches are the owner's: created as the local principal. A bad entry is logged, not fatal. */
  private async loadConfigWatches(): Promise<void> {
    const by: Origin = { ...this.localOrigin(this.o.config.local.session), via: 'config', adapter: 'config' };
    await restoreEachAsync(
      this.o.config.watches,
      async (w) => {
        const r = await this.watches.add(by, w);
        if (r.ok) this.log('info', `watch ${w.id} → ${w.target.sessionKey} (${w.mode})`);
        else this.log('warn', `config watch ${w.id}: ${r.message}`);
      },
      { kind: 'config_watch', keyOf: (w) => w.id, log: (level, msg) => this.log(level, msg), onFailure: (f) => this.recordRestoreFailure(f) },
    );
  }

  /** Config schedules, as the owner (`config`); a bad one is logged and skipped. */
  private loadConfigSchedules(): void {
    restoreEach(
      this.o.config.schedules,
      (d) => {
        const wakeStanding: WakeStanding | undefined = (d.action ?? 'turn') === 'turn' ? { kind: 'owner' } : undefined;
        const s = this.schedules.registry.put(d, 'config', undefined, undefined, wakeStanding);
        this.log('info', `schedule ${s.id}: ${s.action}${s.target ? ` → ${s.target.sessionKey}` : ''}, next ${s.nextAt === null ? 'never' : new Date(s.nextAt).toISOString()}`);
      },
      {
        kind: 'config_schedule',
        keyOf: (d) => d.id,
        log: (level, msg) => this.log(level, msg),
        onFailure: (f) => this.recordRestoreFailure(f),
        formatMessage: (f) => `config schedule ${f.key}: ${f.reason}`,
      },
    );
  }

  /**
   * A `message` schedule: one message through the outbox (once per firing, DL-2). A peer's (set through
   * a module: an external MCP client's) goes out only through that module, as the peer, through its
   * send_message's checks (DL-6); the module off, or not acting for the peer now, ends the firing and
   * nothing is sent (SC-3: never as the daemon's). An agent's (`createdBy` a `session:` key) is the
   * agent's message (`kind: tool`, as the agent, DL-4b):
   * its route passed the outbound check when it was set (SC-3), and as it goes out the exit check sees
   * it as it would the agent's send_message then (DL-7), the firing as its turn (`firingTurn`). Anyone
   * else's (the owner's config, a host's `schedule.put`, the local principal's) is theirs, not checked
   * again: `kind: host` for a host's, otherwise the daemon's own `notice`.
   */
  private async sendScheduled(s: Schedule, operationId: string): Promise<void> {
    const route = s.route!;
    const peer = this.modules.peerModule(s);
    if (peer !== undefined) return this.modules.peerSchedule({ schedule: s, operationId }, peer);
    if (await this.modules.scheduledMessage({ schedule: s, operationId })) return;
    const ch = this.channelFor(route);
    // What cannot go out by trying again ends the firing (SC-1): no channel, held, denied, rejected.
    if (!ch) throw new FinalFiringError(this.noChannelMessage(route));
    const d = { operationId, sessionKey: `schedule:${s.id}`, route: { ...route, account: ch.account }, msg: { text: s.text } };
    const agentSession = s.createdBy.startsWith(AGENT_CREATOR) ? s.createdBy.slice(AGENT_CREATOR.length) : undefined;
    let rec: DeliveryRecord;
    if (agentSession === undefined) {
      rec = await this.outbox.send(ch.adapter, { ...d, kind: s.createdBy.startsWith('host:') ? 'host' : 'notice', exitChecked: true });
    } else {
      this.firings.set(operationId, this.firingTurn(s, agentSession, operationId));
      try {
        rec = await this.outbox.send(ch.adapter, { ...d, kind: 'tool', as: agentIdentity(agentSession) });
      } finally {
        this.firings.delete(operationId);
      }
    }
    if (rec.status === 'held') throw new FinalFiringError(`held by the host${rec.reason !== undefined ? ` (${rec.reason})` : ''}; not sent`);
    if (rec.status === 'rejected') throw new FinalFiringError(rec.denied ? `denied by the host${rec.reason !== undefined ? ` (${rec.reason})` : ''}; not sent` : `not sent: ${rec.error ?? 'rejected'}`);
  }

  /**
   * A firing that failed for good (SC-1): over, not tried again (`kept`: until the next start, SC-3).
   * Logged, and recorded in the schedule's log (`schedule:<id>`, where its sends settle) as a notice (best effort).
   */
  private scheduleFailed(s: Schedule, scheduledAt: number, err: unknown, kept = false): void {
    const rawReason = (err as Error)?.message ?? String(err);
    const message = `schedule ${s.id}: the firing due ${new Date(scheduledAt).toISOString()} was not delivered, not tried again${kept ? ' until the next start' : ''}: ${rawReason}`;
    this.log('warn', message);
    try {
      this.hub.append(`schedule:${s.id}`, { ts: Date.now(), level: 'detail', audience: 'status', durability: 'durable', visibility: 'operators', body: { t: 'notice', code: 'other', message } });
    } catch (e) {
      this.log('warn', `schedule ${s.id}: could not record the failed firing: ${(e as Error).message}`);
    }
    if (s.action === 'turn' && s.target?.sessionKey) {
      const safeReason = cleanOneLine(redactLine(rawReason), 300) || 'delivery_failed';
      this.waits.addOwnerNotice(
        `schedule_undeliverable:${s.id}:${scheduledAt}`,
        {
          code: 'schedule.undeliverable',
          text: `Scheduled wake ${s.id} for ${s.target.sessionKey} could not start (${safeReason}): "${cleanOneLine(s.text, 160)}"`,
          target: s.target.sessionKey,
        },
        s.target.sessionKey,
      );
    }
    this.ioItems.recordOutcome({
      id: `sched:${s.id}:${scheduledAt}`,
      kind: 'timer',
      at: Date.now(),
      code: 'schedule.failed',
      ...(s.target?.sessionKey ? { sessionKey: s.target.sessionKey } : {}),
      summary: cleanOneLine(redactLine(rawReason), 240) || `Schedule ${s.id} failed`,
      from: {
        scheduleId: s.id,
        ...(s.createdBy ? { principal: s.createdBy } : {}),
        sourceKind: 'timer',
      },
      rules: [`schedule:${s.id}`],
      destinations: s.target?.sessionKey
        ? [{ kind: 'agent', sessionKey: s.target.sessionKey, mode: 'wake', outcome: 'dropped', reason: cleanOneLine(redactLine(rawReason), 120) }]
        : [{ kind: 'nobody', reason: cleanOneLine(redactLine(rawReason), 120) || 'schedule_failed' }],
      nobodyReason: 'schedule_failed',
    });
  }

  /**
   * The turn an agent's scheduled message comes from as it fires (the exit check's `from`): the agent's
   * session, the firing as the turn (`turnId` the operationId) with one system input (the schedule's,
   * as a firing that starts a turn has), and no reply route of its own: nobody is being answered, so
   * while the host that decides is away it is not let out as a turn's own reply would be (DL-5).
   */
  private firingTurn(s: Schedule, sessionKey: string, operationId: string): TurnContext {
    const input: InputRecord = {
      inputId: operationId,
      origin: { kind: 'system', principal: null, evidence: 'none', via: `schedule:${s.id}`, adapter: 'schedule' },
      content: [{ type: 'text', text: s.text }],
      replyRoute: null,
      source: { kind: 'timer' },
      channelContext: { schedule: s.id, createdBy: s.createdBy },
    };
    return { sessionKey, turnId: operationId, run: { harness: 'schedule', model: 'schedule', profile: 'restricted' }, inputs: [input], replyRoute: null, deliveries: [] };
  }

  /**
   * A `host` schedule: one item into the host inbound queue (the host decides what to do). A peer's (a
   * wake an external MCP client set) only while the module it was set through still acts for the peer
   * (SC-3); otherwise the firing is over and nothing goes to the host.
   */
  private async scheduledToHost(s: Schedule, input: InputRecord): Promise<void> {
    const peer = this.modules.peerModule(s);
    if (peer !== undefined) await this.modules.peerSchedule({ schedule: s, operationId: input.inputId }, peer);
    const route = input.replyRoute;
    const at = Date.parse(String(input.channelContext.firedAt)) || Date.now();
    // The queue keeps it until the host reads it (HQ-1); the firing's input id is its reference, so a redo is one item (HQ-2).
    this.hostQueue.append({
      channelRef: `schedule:${input.inputId}`,
      account: route?.account ?? 'schedule',
      bindingId: `schedule:${s.id}`,
      input,
      envelope: {
        v: PROTOCOL_VERSION,
        id: input.inputId,
        channel: 'schedule',
        account: route?.account ?? 'schedule',
        conversation: { id: route?.conversationId ?? s.id, kind: 'other' },
        sender: { channelUserId: `schedule:${s.id}`, displayName: `schedule ${s.id}`, evidence: 'none' },
        content: input.content,
        replyRoute: route,
        context: input.channelContext,
        sentAt: at,
      },
      receivedAt: at,
    });
  }

  /**
   * `tui.attach` (decision 15): open the session's harness and say how to start the harness's own
   * terminal UI on it. As its adapter declares (`HarnessAdapter.attach`): the TUI joins as another
   * client of the same native session (`nativeClient`; Codex: `--remote` on the thread; a thread
   * that never ran a turn gets a context note first, or it has no rollout to resume), or it takes
   * the session over (`takeover`; Claude Code).
   */
  async tuiAttach(sessionKey?: string): Promise<Outcome> {
    const key = sessionKey ?? this.ownerCurrentSession() ?? this.o.config.local.session;
    let lane: Lane;
    try {
      lane = await this.laneAfterClose(key);
    } catch (e) {
      return { ok: false, code: e instanceof LaneUnavailableError ? e.code : 'internal', message: (e as Error).message };
    }
    // The instance is the session's (a preset set here may name another than the agent's).
    const run = this.sessionRun(key);
    const taking = this.takeoverAdapter(key, run.harness);
    if (taking) return this.takeOver(key, lane, run.harness, taking, run.model);
    const { harnessId, nativeId } = await lane.attachPoint();
    if (!nativeId) return { ok: false, code: 'unsupported', message: `${key}: harness ${harnessId} reported no session id to attach to` };
    const adapter = this.launched.get(key)?.adapter(harnessId) ?? this.harness(harnessId);
    const client = adapter.nativeClient?.(nativeId);
    if (!client) return { ok: false, code: 'unsupported', message: `harness ${harnessId} has no terminal UI that can attach to a running session (Codex needs transport unix)` };
    if (!this.hub.log.read(key, 0).some((e) => e.body.t === 'turn.started')) {
      await lane.injectContext([
        {
          inputId: `tui_${randomUUID()}`,
          origin: { kind: 'system', principal: null, evidence: 'none', via: 'tui', adapter: 'daemon' },
          content: [{ type: 'text', text: '[agents-io] A terminal UI attached to this conversation; messages from other channels may arrive here too.' }],
          replyRoute: null,
          channelContext: {},
        },
      ]);
    }
    const cwd = this.laneInfo.get(key)?.cwd ?? this.o.config.cwd;
    this.log('info', `${key}: terminal UI attaching to ${harnessId} ${nativeId}`);
    return { ok: true, value: { sessionKey: key, harness: harnessId, nativeId, cwd, ...client } };
  }

  /**
   * The adapter of the session's instance `name` when its terminal UI takes sessions over
   * (`attach: 'takeover'` with `takeover`): the launched session's when the session is one. One
   * unavailable for now declares as it will once it is available (`declaredUnavailable`): Claude
   * Code's terminal takes the session over without its headless adapter, as it always has.
   * Nothing for one that joins, or that cannot be built (the join path answers for it).
   */
  private takeoverAdapter(key: string, name: string): TakingOver | undefined {
    let a: HarnessAdapter | undefined;
    try {
      a = this.launched.get(key)?.adapter(name) ?? this.declared(name);
    } catch {
      // An unavailable instance's adapter cannot be built, launched or not: what it declares is read below.
    }
    a ??= this.declaredUnavailable(name);
    return a?.attach === 'takeover' && typeof a.takeover === 'function' ? (a as TakingOver) : undefined;
  }

  /**
   * The harness's own terminal UI takes the session (`HarnessAdapter.takeover`; Claude Code, S2):
   * one already connected is a conflict; the headless binding is released once idle (a turn still
   * running is `busy`); the terminal runs on the session's native id on the instance (resumed), or
   * on a new one; the lane opens the session on the takeover's harness, which stands in for the
   * instance (`harnessFor`) until the terminal leaves, and the lane's turns go to it meanwhile.
   */
  private async takeOver(key: string, lane: Lane, instance: string, adapter: TakingOver, model: string | undefined): Promise<Outcome> {
    const cli = this.o.cli;
    if (cli === undefined) return { ok: false, code: 'unsupported', message: `${key}: harness ${instance}'s terminal UI takes the session over, and this daemon has no CLI for its helpers (GatewayOptions.cli)` };
    const held = this.takeovers.get(key);
    if (held?.takeover.connected) return { ok: false, code: 'conflict', message: `${key}: a terminal UI is already attached` };
    if (held) this.endTakeover(held, 'replaced by a new attach');
    await lane.whenIdle();
    const released = await lane.release('a terminal UI takes the session');
    if (!released.ok) return { ok: false, code: 'busy', message: `${key}: a turn is running; try again when it ends` };
    const prior = this.nativeIdOf(key, instance);
    const nativeId = prior ?? randomUUID();
    let hold: { instance: string; takeover: HarnessTakeover } | undefined;
    let endedEarly: string | undefined;
    const takeover = await adapter.takeover({
      sessionKey: key,
      instance,
      nativeId,
      resume: prior !== undefined,
      ...(model ? { model } : {}),
      services: {
        dir: join(this.o.config.dataDir, 'tui'),
        // A helper the terminal starts runs as the composition root's CLI (`aio <command>`, a kind's `HarnessModule.cli`).
        cli,
        // Where the CLI finds a `use: "module"` instance's commands (its descriptor's `cli`).
        ...(this.o.config.source?.path ? { config: this.o.config.source.path } : {}),
        fileOf: (ref) => this.blobs.stat(ref),
        onEnd: (reason) => {
          if (!hold) endedEarly = reason;
          else if (this.takeovers.get(key) === hold) this.takeovers.delete(key);
          this.log('info', `${key}: terminal UI left (${reason}); the session goes on headless`);
        },
      },
    });
    // A takeover over before it was handed back holds nothing.
    if (endedEarly !== undefined) return { ok: false, code: 'internal', message: `${key}: the terminal UI's takeover ended at once (${endedEarly})` };
    hold = { instance, takeover };
    this.takeovers.set(key, hold);
    try {
      await lane.attachPoint();
    } catch (e) {
      this.endTakeover(hold, 'attach failed');
      throw e;
    }
    const launch = takeover.launch();
    const cwd = this.laneInfo.get(key)?.cwd ?? this.o.config.cwd;
    this.log('info', `${key}: ${adapter.displayName ?? instance} TUI attaching to ${instance} ${nativeId}`);
    return { ok: true, value: { sessionKey: key, harness: instance, nativeId, cwd, ...launch } };
  }

  /** A takeover's `end` (`HarnessTakeover.end`): a failure (a throw, a rejected promise) is logged, never thrown (RS-8). */
  private endTakeover(hold: { instance: string; takeover: HarnessTakeover }, reason: string): void {
    void (async () => hold.takeover.end(reason))().catch((e: unknown) => this.log('warn', `harness ${hold.instance}: takeover end failed: ${e instanceof Error ? e.message : String(e)}`));
  }

  /** Where the owner's own chat goes now: its current topic (of the agent it talks to), without a fixed session. */
  private ownerCurrentSession(): string | undefined {
    const route = this.ownerRoute();
    if (!route || this.o.config.policy.ownerSessionKey) return this.o.config.policy.ownerSessionKey;
    const conversation = routeKey({ channel: route.channel, account: route.account, conversationId: route.conversationId });
    const agent = this.router.conversationAgent(conversation) ?? this.o.config.defaultAgent ?? 'default';
    return this.topics.current(conversation, agent)?.sessionKey;
  }

  /** Chat command overrides of one session's future turns. */
  private runOverride(sessionKey: string): RunOverride {
    const v = this.records.flag(`run:${sessionKey}`);
    if (!v) return {};
    const o = JSON.parse(v) as RunOverride;
    // Kept before the settings name had its own field (`named.profile`): read as `settingsName`, never as a permission profile.
    const legacy = o.named as (KernelNamedModel & { profile?: string }) | undefined;
    if (legacy?.profile !== undefined) {
      const { profile, ...rest } = legacy;
      o.named = { ...rest, ...(rest.settingsName === undefined ? { settingsName: profile } : {}) };
    }
    return o;
  }

  /** The preset a session override names, as its provider gives it, with its instance (one no longer given is ignored). */
  private overridePreset(o: RunOverride): { preset: NamedRun; inst: HarnessInstance } | undefined {
    const preset = o.preset !== undefined ? this.namedRuns.get(o.preset) : undefined;
    return preset && { preset, inst: this.o.config.harnesses[preset.harness]! };
  }

  private sessionAgent(sessionKey: string): AgentConfig | undefined {
    try {
      return this.laneInfo.get(sessionKey)?.agent ?? this.pickAgent(sessionKey, undefined);
    } catch {
      return undefined;
    }
  }

  /** Configured `remote` harness instance whose `profiles` apply to this session's current run, if any. */
  private remoteInstanceForSession(
    sessionKey: string,
    o: RunOverride,
    set: ReturnType<Gateway['overridePreset']>,
    chosenHarness?: string,
    agent = this.sessionAgent(sessionKey),
  ): HarnessInstance | undefined {
    if (set) return remoteLaunchOf(set.inst) ? set.inst : undefined;
    if (namedInstance(o) !== undefined || o.named?.source === 'catalog') return undefined;
    if (!agent) return undefined;
    const inst = this.o.config.harnesses[agent.harness];
    const launch = remoteLaunchOf(inst);
    if (!launch) return undefined;
    if (chosenHarness !== undefined && chosenHarness !== inst!.name && chosenHarness !== placedInstance(launch.machine, launch.target)) {
      return undefined;
    }
    return inst;
  }

  /**
   * Apply owner chat overrides after the agent's policy: a preset replaces the harness, model and
   * effort (what its provider gives for it at this turn, `namedRuns`), `/model` and `/effort` go
   * over that; guests retain their policy profile.
   */
  private withRunOverride(p: FullPolicy, sessionKey: string): FullPolicy {
    return {
      ...p,
      plan: async (d) => {
        let run = await p.plan(d);
        const o = this.runOverride(sessionKey);
        const set = this.overridePreset(o);
        // What was chosen for the session (a preset, an `instance:` name, where it was created) replaces the agent's instance, model and effort.
        const chosen = this.chosenRun(sessionKey, o, set);
        if (chosen) {
          const { effort: _effort, ...rest } = run;
          run = { ...rest, ...chosen.run };
        } else if (set) {
          const { effort: _effort, ...rest } = run;
          run = { ...rest, ...agentRun(set.preset, set.inst) };
        }
        // Feature `models`: a catalog name. On another machine its executor resolves it (`namedModel` on the open and
        // each start); here this daemon's resolver does, once per name and instance (again at a set), and the
        // turn runs its model and effort (the session's own effort wins). The settings stay in this process (PL-2).
        const catalog = o.named?.source === 'catalog' ? o.named.name : undefined;
        if (parsePlacedInstance(run.harness)) this.plannedNamed.set(sessionKey, catalog);
        else this.plannedNamed.delete(sessionKey);
        if (catalog === undefined || parsePlacedInstance(run.harness)) this.localModels.delete(sessionKey);
        else {
          let r = this.localModels.get(sessionKey);
          if (!r || r.name !== catalog || r.instance !== run.harness) {
            const x = await this.localResolve(catalog, run.harness);
            if (!x.ok) throw Object.assign(new Error(`${x.error.code}: ${x.error.message}`), { code: x.error.code, detail: x.error.detail });
            r = x.value;
            this.localModels.set(sessionKey, r);
            if (r.warn.length) this.hub.append(sessionKey, { ts: Date.now(), level: 'detail', audience: 'status', durability: 'durable', body: { t: 'notice', code: 'model_warn', message: `${r.name}: ${r.warn.join('; ')}`.slice(0, 2000) } });
          }
          const own = this.o.config.harnesses[run.harness];
          const inst = own ? agentRun({}, own) : undefined;
          const model = r.model ?? (inst?.model || undefined);
          const effort = r.effort ?? inst?.effort;
          run = { ...run, ...(model !== undefined ? { model } : {}), ...(effort !== undefined ? { effort } : {}) };
        }
        const allOwner =
          d.inputs.length > 0 &&
          d.inputs.every((i) => i.origin.principal?.labels.includes(OWNER_LABEL) || trustedWakeStanding(i)?.kind === 'owner');
        const allSelfWake = d.inputs.length > 0 && d.inputs.every((i) => trustedWakeStanding(i)?.kind === 'self');
        const forcedIsolated = this.moduleSessionIsolated.get(sessionKey) === true;
        const agent = this.sessionAgent(sessionKey);
        const useAgentDefaults = !set && namedInstance(o) === undefined && o.named?.source !== 'catalog';
        const remoteInst = this.remoteInstanceForSession(sessionKey, o, set, run.harness, agent);
        const sameAsAgent = useAgentDefaults && (!chosen || (agent !== undefined && remoteInst?.name === agent.harness) || (agent !== undefined && chosen.kind === this.agentKind(agent)));
        const agentDefaultProfile = agent?.profile ?? agent?.presetProfile;
        const hostProfile = forcedIsolated
          ? 'restricted'
          : ((allOwner ? (o.profile ?? (set ? set.preset.profile : useAgentDefaults ? agentDefaultProfile : undefined)) : undefined) ?? run.profile);
        const remoteProfiles = remoteInst ? remoteLaunchOf(remoteInst)?.profiles : undefined;
        let rp = remoteProfiles && Object.hasOwn(remoteProfiles, hostProfile) ? remoteProfiles[hostProfile] : undefined;
        if (!rp && allSelfWake && remoteProfiles && hostProfile !== 'restricted') {
          rp = Object.values(remoteProfiles).find((entry) => entry?.profile === hostProfile);
        }
        const model = (o.model || undefined) ?? set?.preset.model ?? (sameAsAgent ? agent?.model : undefined) ?? rp?.model ?? run.model;
        const effort = o.effort ?? set?.preset.effort ?? (sameAsAgent ? agent?.effort : undefined) ?? rp?.effort ?? run.effort;
        const mode = o.mode ?? rp?.mode ?? run.mode;
        const profile = rp?.profile ?? hostProfile;
        return {
          ...run,
          model,
          ...(effort !== undefined ? { effort } : {}),
          ...(mode !== undefined ? { mode } : {}),
          profile,
          ...(forcedIsolated ? { mode: 'default', profile: 'restricted' } : {}),
          // Feature `session.create.aliases`: the models the harness uses for its own roles, as the create set them.
          ...(o.aliases !== undefined && Object.keys(o.aliases).length ? { aliases: o.aliases } : {}),
          // Feature `session.create.settings`: the harness's own settings and variables, as the create merged them.
          ...(o.settings !== undefined && Object.keys(o.settings).length ? { settings: o.settings } : {}),
          ...(o.env !== undefined && Object.keys(o.env).length ? { env: o.env } : {}),
        };
      },
    };
  }

  /**
   * The instance, model and effort a session's turns run on when something was chosen for it that
   * the agent's plan does not say (feature `session.create.place`): where it was created
   * (`place:<key>`), an `instance:` name, or a preset on a session placed on another machine.
   * There, config names give kind, model and effort only: the instance is that machine's target of
   * that kind (the session's own when the kind is the same), so a later preset or name never moves
   * the session to another machine (PL-3). Undefined: the agent's plan (with a preset over it) as before.
   */
  private chosenRun(
    sessionKey: string,
    o: RunOverride,
    set: ReturnType<Gateway['overridePreset']>,
    prePlace?: { value: PlaceRecord | undefined },
  ): { run: Omit<RunSpec, 'profile'>; kind: string } | undefined {
    const c = this.o.config;
    const place = prePlace ? prePlace.value : this.placeRecord(sessionKey);
    const named = namedInstance(o);
    // Feature `models`: a catalog name runs on an instance (another machine: a target) of the kind its resolver listed it for.
    const catalog = o.named?.source === 'catalog' ? o.named : undefined;
    if (!place && named === undefined && catalog === undefined) return undefined;
    let agent: AgentConfig | undefined;
    try {
      agent = this.laneInfo.get(sessionKey)?.agent ?? this.pickAgent(sessionKey, undefined);
    } catch {
      agent = undefined;
    }
    // The agent's model and effort go only to a harness of the agent's own kind: another kind's runs its own default.
    const agentKind = agent ? this.agentKind(agent) : undefined;
    const own = { ...(agent?.model !== undefined ? { model: agent.model } : {}), ...(agent?.effort !== undefined ? { effort: agent.effort } : {}) };
    const ownFor = (kind: string | undefined) => (kind !== undefined && kind === agentKind ? own : {});
    if (!place || inProcess(place)) {
      if (catalog) {
        // The model and effort are the resolution's, made at the plan (`withRunOverride`), else that instance's own: not known before (PL-1).
        const kind = catalog.kind ?? place?.kind ?? agentKind;
        const inst = kind !== undefined ? this.localInstanceOf(kind, place?.instance, agent?.harness) : undefined;
        if (inst) return { run: { harness: inst.name, model: '' }, kind: inst.kind };
      }
      if (set) return { run: agentRun(set.preset, set.inst), kind: set.inst.kind };
      // Created where the agent runs anyway: its own plan, as before.
      if (named === undefined && (!place || place.instance === agent?.harness)) return undefined;
      const inst = c.harnesses[named ?? place?.instance ?? ''];
      if (!inst) return undefined;
      // An `instance:` name runs that instance with its own model; the place chosen at create with the agent's (of its kind).
      return { run: agentRun(named !== undefined ? {} : ownFor(inst.kind), inst), kind: inst.kind };
    }
    let kind = place.kind;
    let target = place.target;
    let model = ownFor(place.kind).model;
    let effort = ownFor(place.kind).effort;
    if (named !== undefined) {
      // That machine's own instance, with its own model and effort.
      target = named;
      kind = this.targetsOf(place.machine).find((t) => t.target === named)?.kind ?? kind;
      model = undefined;
      effort = undefined;
    } else if (catalog) {
      // The model and effort are that machine's resolution's (the executor's), unless the session sets them.
      model = undefined;
      effort = undefined;
      const k = catalog.kind ?? kind;
      const allTargets = this.targetsOf(place.machine);
      const curTarget = target !== undefined ? allTargets.find((t) => t.target === target) : undefined;
      const curMatches = curTarget !== undefined ? (k !== undefined && harnessMatchesInstance(k, curTarget)) : k === place.kind;
      if (k !== undefined && !curMatches) {
        const mapped = allTargets.find((t) => t.kind === k) ?? allTargets.find((t) => acpInstanceFlavor(t) === k);
        if (mapped) {
          target = mapped.target;
          kind = mapped.kind;
        }
      }
    } else if (set) {
      const launch = remoteLaunchOf(set.inst);
      const r = agentRun(set.preset, set.inst);
      model = r.model || undefined;
      effort = r.effort;
      if (launch) {
        target = launch.target;
        kind = this.targetsOf(place.machine).find((t) => t.target === launch.target)?.kind ?? place.kind;
      } else if (set.inst.kind !== place.kind) {
        const mapped = this.targetsOf(place.machine).find((t) => t.kind === set.inst.kind);
        if (mapped) {
          target = mapped.target;
          kind = mapped.kind;
        }
      }
    }
    return { run: { harness: target !== undefined ? placedInstance(place.machine, target) : place.instance, model: model ?? '', ...(effort !== undefined ? { effort } : {}) }, kind: kind ?? 'remote' };
  }

  /** The harness kind an agent runs on: its instance's (a `remote` instance's, the kind that machine runs it on). */
  private agentKind(agent: AgentConfig): string | undefined {
    const place = this.placeFor(`s:${agent.name}:`, agent.harness);
    if (place) return place.kind;
    const inst = this.o.config.harnesses[agent.harness];
    const launch = remoteLaunchOf(inst);
    if (launch) return this.targetsOf(launch.machine).find((t) => t.target === launch.target)?.kind ?? inst?.kind;
    return inst?.kind;
  }

  /** An instance whose sessions run on another machine (a `remote` one, or an adapter that places its sessions). */
  private runsElsewhere(instance: string): boolean {
    const inst = this.o.config.harnesses[instance];
    if (!inst) return false;
    if (inst.kind === 'remote') return true;
    const a = this.declared(inst.name);
    return a !== undefined && typeof innerAdapter(a).placeOf === 'function';
  }

  /** The driven instances of a machine (`local`: this daemon's), as `machines` lists them. */
  private targetsOf(machine: string): { target: string; kind: string; flavor?: string }[] {
    return this.machines().find((m) => m.name === machine)?.instances ?? [];
  }

  private command$(a: Parameters<typeof runCommand>[1]): Promise<CommandReply | undefined> {
    return runCommand(this.commandHost, a, this.commandTable).then(async (r) => {
      const route = a.env.replyRoute;
      const ch = route && this.channelFor(route);
      // Only channels configured to mark the inbound message can skip the text receipt.
      // The compositor turns that mark from working to DONE when the steered turn ends.
      const markedSteer = a.name === 'steer' && r?.ok && !!route?.replyToMessageId && !!ch?.source?.ack && !!ch.adapter.acknowledge;
      if (r && !markedSteer && route) {
        await this.systemReply({ route, text: r.reply, ...(r.actions?.length ? { actions: r.actions } : {}), operationId: `cmd:${a.input.inputId}`, sessionKey: a.delivery.sessionKey, inputId: a.input.inputId }).catch((e: Error) =>
          this.log('warn', `command reply failed: ${e.message}`),
        );
      }
      return r;
    });
  }

  private get commandHost(): CommandHost {
    const c = this.o.config;
    const agentOf = (key: string) => this.laneInfo.get(key)?.agent ?? this.pickAgent(key, undefined);
    return {
      allowed: async (sessionKey, origin) => (await this.policy.control({ sessionKey, op: 'reset', origin })) === 'allow',
      status: async (key, d, replyRoute) => {
        const info = this.listedSession(key) ? this.sessionInfo(key) : undefined;
        // The chat line names /compact and /plan only where the chat has them (the owner commands' module on).
        const caps = info?.caps && this.chatCaps(info.caps);
        const run = this.sessionRun(key);
        const topic = this.topics.bySession(key);
        const route = replyRoute ?? undefined;
        const conv = route ? `${route.channel}:${route.account}:${route.conversationId}` : (d.topic?.conversation ?? this.index.get(key)?.lastRoute);
        const title = conv ? await this.checkedTitleOf(key, conv, route) : this.titleOf(key)?.title;
        const native = this.nativeIdOf(key, run.harness);
        return [
          `session ${key}${topic ? ` · topic ${title ?? topic.id}` : title ? ` · ${title}` : ''}`,
          `agent ${d.agent ?? agentOf(key).name}${run.preset ? ` · preset ${run.preset}` : ''} · ${run.harness} (${run.kind}) · model ${run.model ?? 'default'}${run.effort ? ` · effort ${run.effort}` : ''}${run.overridden ? ' (set here)' : ''}`,
          // The modules' lines (the owner commands': Plan mode and bypass), after what the session runs.
          ...this.modules.statusLines(key),
          // Feature `session.placement`: where it runs, in one line (the machine, directory, harness, what it reported running); the directory alone without it.
          ...((where) => {
            const lines = where ? [whereLine(where)] : [`cwd ${this.laneInfo.get(key)?.cwd ?? agentOf(key).cwd ?? c.cwd}`];
            const row = this.index.get(key);
            if (row?.origin) lines.push(formatStartedLine(row, where));
            const resolvedCtx = this.resolveContextUsage(key, row, where);
            if (resolvedCtx) lines.push(`Context: ${formatContextUsage(resolvedCtx)}`);
            return lines;
          })(info ? info.placement : this.placement(key)),
          `state ${info?.state ?? 'not open'}${info?.turnId ? ` · turn ${info.turnId}` : ''}${info?.queued ? ` · ${info.queued} queued` : ''}${info?.pendingRequests.length ? ` · waiting on ${info.pendingRequests.length} approval(s)` : ''}`,
          // Feature `session.caps`: what the session can do, in the words `aio attach` uses; none while unknown.
          ...(caps ? [capsLine(caps, info?.observed?.note)] : []),
          ...(native ? [`native session ${native}`] : []),
          ...(this.takeovers.get(key)?.takeover.connected ? ['a terminal UI holds this session'] : []),
        ].join('\n');
      },
      interrupt: async (sessionKey, origin, clear) => {
        // CL-1: a turn its harness cannot stop goes on after `--clear` (the lane clears the queue only).
        const goesOn = this.lanes.get(sessionKey)?.stoppable() === false;
        const r = await this.command({ type: 'interrupt', sessionKey, ...(clear ? { cancelQueue: true } : {}) }, origin);
        return r.ok ? { ok: true, ...(goesOn ? { turnGoesOn: true } : {}) } : { ok: false, reason: r.code };
      },
      running: (conversation) =>
        this.topics
          .list({ conversation })
          .map((t) => t.sessionKey)
          .filter((k) => !!this.lanes.get(k)?.activeTurn()),
      input: async (d, input, mode) => {
        const lane = await this.laneAfterClose(d.sessionKey, d.agent, d.launch);
        return lane.command({ type: 'input', sessionKey: d.sessionKey, input, mode });
      },
      answer: async (code, text, origin) => {
        const ref = parseQuestionActionId(code);
        if (!ref) return { ok: false, reason: 'invalid_question_code' };
        const req = this.hub.snapshot(ref.sessionKey).pendingRequests.find((r) => r.requestId === ref.requestId && r.kind === 'question');
        if (!req) {
          const expired = this.requestWait.lookupExpired({ sessionKey: ref.sessionKey, requestId: ref.requestId });
          if (expired) return { ok: false, reason: 'request_expired', message: expired.resumeHint };
          return { ok: false, reason: 'already_resolved_or_unknown_request' };
        }
        const decision = questionTextAnswer(req, text);
        if (typeof decision === 'string') return { ok: false, reason: `bad_answer: ${decision}` };
        const lane = await this.laneAfterClose(ref.sessionKey);
        return lane.command({ type: 'resolve', sessionKey: ref.sessionKey, requestId: ref.requestId, decision, origin });
      },
      compactCommand: (key) => this.sessionRun(key).compact,
      agents: () => this.chatAgents(),
      conversationAgent: (conversation) => this.router.conversationAgent(conversation),
      setConversationAgent: (conversation, agent) => this.router.setConversationAgent(conversation, agent),
      newTopic: (agent, conversation, title, place) => {
        const t = this.router.newTopic(agent, conversation, title !== undefined ? { title } : {}, 'user').topic;
        place?.(t.sessionKey);
        return t.id;
      },
      placeTopic: (agent, origin, flags) => this.placeTopic({ agent, origin, flags }),
      tuiHint: (key) => `On your computer: aio tui --session ${key}  (with AIO_CONFIG set to this deployment's config)`,
      runTask: (agent, text, origin, route) => this.chatRun(agent, text, origin, route),
      waits: (origin, args) => {
        const r = this.waits.chatWaits(origin, args);
        return { ok: r.ok, reply: r.text, ...(r.actions ? { actions: r.actions } : {}) };
      },
    };
  }

  /**
   * `/run <agent> <text>` (docs/design/waited-on §6.3, D7): a task run as the person who typed it,
   * rendered in this chat (its first observe route), with a person wait for them on this chat's
   * route (WN-1: registered before the run's lane opens). Its `run.ended` goes to no host: the chat
   * hears the end from the wait (one line, WN-7). agents-io starts it now, on the owner's word; it
   * never schedules one.
   */
  private async chatRun(agent: string | undefined, text: string, origin: Origin, route: ReplyRoute | null): Promise<{ ok: boolean; reply: string }> {
    const tasks = Object.values(this.o.config.agents).filter((a) => a.mode === 'task').map((a) => a.name);
    if (!tasks.length) return { ok: false, reply: 'No task agents here: add one to the config, e.g. "agents": { "dev": { "harness": "claude-code", "mode": "task", "cwd": "/path/to/repo" } }, then /run dev <what to do>.' };
    if (agent === undefined) return { ok: true, reply: `Usage: /run <agent> <what to do>. Task agents: ${tasks.join(', ')}` };
    if (!tasks.includes(agent)) return { ok: false, reply: `No task agent ${agent}. Task agents: ${tasks.join(', ')}` };
    if (!text) return { ok: false, reply: `Usage: /run ${agent} <what to do>` };
    const person = origin.principal?.id;
    if (person === undefined) return { ok: false, reply: 'Not started: you are not identified here.' };
    const runId = `r_${randomUUID().replace(/-/g, '').slice(0, 10)}`;
    const plain = route ? (({ replyToMessageId: _r, ...rest }) => rest)(route) : undefined;
    // Its run.ended has nowhere to go but here, and the wait tells this chat already.
    const quiet: Peer = { id: `chat-run:${runId}`, send: () => true, request: async () => ({ v: PROTOCOL_VERSION, type: 'result', id: '', ok: false, error: { code: 'unsupported', message: 'chat run' } }), signal: new AbortController().signal };
    const r = await this.runs.start(
      quiet,
      { v: PROTOCOL_VERSION, type: 'run.start', id: runId, runId, agent, input: [{ type: 'text', text }], ...(route ? { observe: { routes: [route] } } : {}), upstream: { person, route: plain ?? 'none' } },
      origin,
    );
    if (!r.ok) return { ok: false, reply: `Not started: ${r.message}` };
    this.log('info', `run ${runId}: started from a chat by ${person}`);
    return { ok: true, reply: `Started ${agent} as run ${runId}; its card follows here, and one line when it ends (/waits lists it).` };
  }

  /**
   * What a session's next turn runs (`KernelContext.runConfig.get`; `/status`, `session.compact`,
   * `tui.attach`): the agent's instance, or the one of the preset set for the session, what its
   * adapter declares (`HarnessAdapter.compact` / `modes` / `ownerProfileSwitch`: `runDeclarations`,
   * also while it is unavailable for now), and the run with what is set for the session over the agent's. `preset` is the one set here,
   * else the agent's; `stalePreset` one set here that is no longer given (not configured, or no module provides presets now).
   */
  private sessionRun(
    key: string,
    o: RunOverride = this.runOverride(key),
    pre?: { boundHarness?: string; row?: IndexRow | undefined; hasRow?: boolean; place?: { value: PlaceRecord | undefined } },
  ): KernelSessionRun {
    const c = this.o.config;
    const agent = this.laneInfo.get(key)?.agent ?? this.pickAgent(key, undefined);
    const provided = this.moduleAgents.get(agent.name);
    if (provided && provided.agent === agent) {
      const a = this.runDeclarations(agent.harness);
      const place = this.placeFor(key, agent.harness, provided);
      return {
        harness: agent.harness,
        kind: place?.kind ?? agent.harness,
        ...(a?.compact ? { compact: a.compact.command } : {}),
        plan: a?.modes?.includes('plan') === true,
        ownerProfileSwitch: a?.ownerProfileSwitch === true,
        overridden: false,
      };
    }
    const set = this.overridePreset(o);
    const inst = set?.inst ?? c.harnesses[agent.harness] ?? c.harnesses[c.defaultHarness]!;
    // Feature `session.create.place`: where it was created, an `instance:` name.
    const chosen = this.chosenRun(key, o, set, pre?.place);
    const base = chosen?.run ?? agentRun(set?.preset ?? agent, inst);
    const harness = chosen?.run.harness ?? inst.name;
    const useAgentDefaults = !set && namedInstance(o) === undefined && o.named?.source !== 'catalog';
    const remoteInst = this.remoteInstanceForSession(key, o, set, harness, agent);
    const sameAsAgent = useAgentDefaults && (!chosen || remoteInst?.name === agent.harness || chosen.kind === this.agentKind(agent));
    const profileKey = o.profile ?? (set ? set.preset.profile : useAgentDefaults ? (agent.profile ?? agent.presetProfile) : undefined);
    const remoteProfiles = remoteInst ? remoteLaunchOf(remoteInst)?.profiles : undefined;
    const rp = remoteProfiles && profileKey !== undefined && Object.hasOwn(remoteProfiles, profileKey) ? remoteProfiles[profileKey] : undefined;
    const model = (o.model || undefined) ?? set?.preset.model ?? (sameAsAgent ? agent.model : undefined) ?? rp?.model ?? (base.model || undefined);
    const effort = o.effort ?? set?.preset.effort ?? (sameAsAgent ? agent.effort : undefined) ?? rp?.effort ?? base.effort;
    const mode = o.mode ?? rp?.mode;
    const defaultProfile = o.profile ?? (set ? set.preset.profile : useAgentDefaults ? (agent.profile !== undefined ? (remoteInst ? agent.profile : undefined) : agent.presetProfile) : undefined);
    const profile = rp?.profile ?? defaultProfile;
    const preset = set?.preset.name ?? agent.preset;
    const launch = chosen?.kind === undefined ? remoteLaunchOf(inst) : undefined;
    const kind = chosen?.kind ?? (launch ? (this.machines().find((m) => m.name === launch.machine)?.instances?.find((t) => t.target === launch.target)?.kind ?? inst.kind) : inst.kind);
    const a = this.runDeclarations(harness);
    const bound = (pre?.boundHarness !== undefined ? pre.boundHarness : this.hub.snapshot(key).harness) || undefined;
    const obs = !bound || bound === harness ? (pre?.hasRow ? pre.row : this.index.get(key))?.observe : undefined;
    const paneCaps = obs?.origin === 'pane' ? obs.paneCaps : undefined;
    const compact = paneCaps?.compact ?? a?.compact?.command;
    const plan = paneCaps?.plan !== undefined ? paneCaps.plan : a?.modes?.includes('plan') === true;
    return {
      harness,
      kind,
      ...(compact !== undefined ? { compact } : {}),
      plan,
      ownerProfileSwitch: a?.ownerProfileSwitch === true,
      ...(preset ? { preset } : {}),
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
      ...(mode ? { mode } : {}),
      ...(profile ? { profile } : {}),
      ...(o.preset !== undefined && !set ? { stalePreset: o.preset } : {}),
      overridden: !!(set || o.model || o.effort || o.mode || o.profile || o.named),
    };
  }

  /** In-memory per-session env snapshots supplied by trusted feature modules (never persisted or logged). */
  private readonly moduleSessionEnv = new Map<string, Record<string, string>>();
  private readonly moduleSessionDisallowed = new Map<string, readonly string[]>();
  private readonly moduleSessionMcpTools = new Map<string, readonly string[]>();
  private readonly moduleSessionIsolated = new Map<string, boolean>();
  private readonly moduleSessionExempt = new Map<string, readonly string[]>();
  /** `isSharedListenSession`'s read of each session's log: up to which seq, under which owners, and what it found. */
  private readonly sharedRead = new Map<string, { owners: string; cursor: number; shared: boolean }>();
  private readonly moduleOwnedAdapters = new Map<string, HarnessAdapter[]>();
  private readonly laneModuleFingerprint = new Map<string, string>();

  /** Stable snapshot of per-session module lane options used to detect when an existing idle lane must be rebuilt. */
  private moduleLaneFingerprint(key: string): string {
    const cwd = this.records.flag(`cwd:${key}`) ?? '';
    const env = this.moduleSessionEnv.get(key);
    const envEntries = env ? Object.keys(env).sort().map((k) => [k, env[k]]) : [];
    const disallowed = this.moduleSessionDisallowed.get(key) ?? [];
    const mcpTools = this.moduleSessionMcpTools.get(key) ?? null;
    const isolated = this.moduleSessionIsolated.get(key) === true;
    return JSON.stringify({ cwd, env: envEntries, disallowed, mcpTools, isolated });
  }

  /** Narrow the host MCP tools exposed on this session's lane to an explicit allowlist. */
  private setSessionMcpTools(key: string, tools: readonly string[]): void {
    const clean = tools.filter((t) => typeof t === 'string' && t.length > 0);
    this.moduleSessionMcpTools.set(key, clean);
  }

  /** Force strict isolated permission posture (restricted profile, no settings/profile allow bypass) on this lane. */
  private setSessionIsolatedPosture(key: string, isolated: boolean): void {
    if (isolated) this.moduleSessionIsolated.set(key, true);
    else this.moduleSessionIsolated.delete(key);
  }

  /** Store per-session native disallowed tool rules (e.g. Claude Code `--disallowedTools`) in memory. */
  private setSessionDisallowedTools(key: string, rules: readonly string[]): void {
    const clean = rules.filter((r) => typeof r === 'string' && r.length > 0);
    if (clean.length > 0) this.moduleSessionDisallowed.set(key, clean);
    else this.moduleSessionDisallowed.delete(key);
  }

  /** Store peer principal IDs exempt from the same-pair loop guard on this session key. */
  private setSessionLoopGuardExempt(key: string, principals: readonly string[]): void {
    const clean = principals.filter((p) => typeof p === 'string' && p.length > 0);
    if (clean.length > 0) this.moduleSessionExempt.set(key, clean);
    else this.moduleSessionExempt.delete(key);
  }

  /** Pin a per-session working directory for a feature module lane if none is pinned yet. */
  private pinSessionCwd(key: string, cwd: string): void {
    if (!this.records.flag(`cwd:${key}`)) {
      this.records.setFlag(`cwd:${key}`, cwd);
    }
  }

  /** Store an in-memory per-session env snapshot for a feature module lane (never persisted to disk or logged). */
  private setSessionEnv(key: string, env: Record<string, string>): void {
    const clean: Record<string, string> = {};
    for (const [k, v] of Object.entries(env)) {
      if (typeof v === 'string') clean[k] = v;
    }
    if (Object.keys(clean).length > 0) this.moduleSessionEnv.set(key, clean);
    else this.moduleSessionEnv.delete(key);
  }

  /**
   * Set or clear authoritative per-session instructions (`HarnessOpenArgs.instructions`) on an
   * idle session. Refuses with `code: 'busy'` when a turn, queued input, or pending request is active;
   * closes any open idle lane so the next turn re-opens the harness with the updated instructions.
   */
  private async setSessionInstructions(key: string, instructions: string | null): Promise<void> {
    const next = instructions && instructions.length > 0 ? instructions : undefined;
    const prev = this.records.flag(`instr:${key}`);
    if (prev === next) return;
    const snap = this.hub.snapshot(key);
    if (snap.turn || snap.pendingRequests.length > 0 || snap.queued.length > 0) {
      throw Object.assign(new Error(`session ${key} is busy`), { code: 'busy' });
    }
    this.records.setFlag(`instr:${key}`, next);
    const lane = this.lanes.get(key);
    if (lane) {
      await this.closeLane(key, lane, 'instructions updated');
    }
  }

  /**
   * Set (a value) or clear (`null`) what is set for a session's next turns (`KernelContext.runConfig.set`;
   * the chat's `/preset`, `/plan`, `/bypass`): `changeRun`, as `by`. A refusal throws with its `code`.
   */
  private setRunOverride(key: string, o: KernelRunOverrides, by = 'kernel'): void {
    this.changeRun(key, o, { by, ...(o.newContext !== undefined ? { newContext: o.newContext } : {}) });
  }

  /**
   * The one function every run-config change goes through (feature `session.config`; INVARIANTS
   * PL-3, PL-4): `session.config.set`, `control` `set_model` / `set_effort` and the chat's `/model`
   * and `/effort` (through `runConfigChange`, which turns a name into what it sets), and
   * `KernelContext.runConfig.set` (the chat's `/preset`, `/plan`, `/bypass`). It checks the preset,
   * that the session stays where it was placed (`checkStaysPlaced`), what the session's caps say
   * (`unsupported` for a model, effort or mode change where they say `none`; `effort_unknown` outside
   * the declared levels; the caps of the instance the next turn runs on) and a change of harness
   * kind, or of instance to one without a native session of it, on a session that has a native
   * session already (`model_other_harness` unless `newContext`; absent: taken, as `runConfig.set`
   * always took it). A change that changes nothing writes nothing. Then it writes what is set and
   * `config.changed` in one transaction (`within` runs in it: a frame's kept answer, PR-3). Nothing
   * applies inside a turn: the next turn's plan reads it (PL-4).
   */
  private changeRun(key: string, o: KernelRunOverrides, a: { by: string; newContext?: boolean; reopen?: boolean; within?: (applies: RunConfigApplies, seq: number) => void }): { applies: RunConfigApplies; seq: number } {
    const no = (code: string, message: string, detail?: Record<string, unknown>): never => {
      throw Object.assign(new Error(message), { code, ...(detail ? { detail } : {}) });
    };
    if (typeof o.preset === 'string' && !this.namedRuns.get(o.preset)) no('model_unknown', `no preset ${o.preset} (${this.namedRuns.missing() ?? `configured: ${this.namedRuns.names().join(', ') || 'none'}`})`, { model: `preset:${o.preset}` });
    this.checkStaysPlaced(key, o);
    const cur = this.runOverride(key);
    const next = mergeRunOverride(cur, o);
    // A session whose run cannot be said (its agent is gone): stored as before, nothing more to check.
    const runOf = (x: RunOverride): KernelSessionRun | undefined => {
      try {
        return this.sessionRun(key, x);
      } catch {
        return undefined;
      }
    };
    const before = runOf(cur);
    const after = runOf(next);
    // Nothing changes (`/plan on` while on, a module setting what is set each message): nothing written, no `config.changed` (PL-4: once per change).
    if (sameOverride(cur, next)) return { applies: 'next_turn', seq: this.hub.log.head(key) };
    if (after === undefined) return this.writeRun(key, next, 'next_turn', a);
    const own = this.sessionCaps(key);
    // The caps of the instance the next turn runs on: the session's own, else (a preset or `instance:`
    // set since, until the next turn binds it) derived from what is known of that instance.
    const caps = (own !== undefined && before?.harness === after.harness ? own : undefined) ?? this.runCapsOf(key, after.harness);
    const sameInstance = before === undefined || before.harness === after.harness;
    const modelChanged = before === undefined || before.model !== after.model || !sameInstance;
    const effortChanged = before === undefined || before.effort !== after.effort;
    const obs = this.index.get(key)?.observe;
    const isObserved = this.isObservedSession(key);
    const isPaneOrigin = obs?.origin === 'pane';
    const harnessLive = this.lanes.get(key)?.harnessOpen() === true;
    const paneLive = isPaneOrigin && harnessLive;
    const handHeld = !isObserved && obs !== undefined && !isPaneOrigin && harnessLive;
    const handObserved = isObserved || handHeld;
    // A closed/exited/startup-failed pane tab (or exited hand-resumed terminal) will launch fresh on the next turn (`--resume`), so it is not frozen by stale tab state.
    const frozen = handObserved || (own?.readOnly === true && !(isPaneOrigin && !paneLive)) || this.takeovers.has(key);
    const why = frozen
      ? isObserved
        ? 'an observed terminal agent: change it in its terminal'
        : handHeld
          ? 'its conversation is held by a hand-opened terminal: change it there, or close that terminal first'
          : this.takeovers.has(key)
            ? "its harness's own terminal UI holds it: change it there"
            : 'it is read only'
      : undefined;
    const requestedChange =
      modelChanged ||
      effortChanged ||
      (o.mode !== undefined && o.mode !== (before?.mode ?? 'default')) ||
      (this.providedOf(key) !== undefined && (o.preset !== undefined || o.model !== undefined || o.named !== undefined || o.effort !== undefined));
    if (frozen && requestedChange)
      no('unsupported', `session ${key} takes no run-config change: ${why}`, { sessionKey: key });
    if (paneLive && a.reopen === true)
      no('model_unavailable', 'that model needs different process settings than the terminal tab was started with; close and resume or start a new session for it', { reason: 'pane' });
    if (modelChanged && sameInstance && caps?.modelSwitch === 'none' && !(isPaneOrigin && !paneLive) && (o.preset !== undefined || o.model !== undefined || o.named !== undefined))
      no('unsupported', `${after.harness} cannot change its model on this session (it neither switches in-process nor reopens on the same native session)`, { harness: after.harness });
    if (effortChanged && caps?.effortSwitch === 'none' && !(isPaneOrigin && !paneLive) && typeof o.effort === 'string')
      no('unsupported', `${after.harness} (${after.kind}) has no effort setting that applies`, { harness: after.harness });
    // The levels of the harness the next turn runs on.
    const efforts = caps?.efforts;
    if (typeof o.effort === 'string' && efforts !== undefined && !efforts.includes(o.effort))
      no('effort_unknown', `${after.harness} takes effort ${efforts.join(', ')}, not ${o.effort}`, { effort: o.effort, efforts });
    // A native session already: what the change does to it.
    const natives = this.index.get(key)?.natives ?? {};
    const hasContext = Object.keys(natives).length > 0;
    const kindChanged = before !== undefined && before.kind !== after.kind;
    // Another instance (of this kind or another) resumes its own native session when it has one (`resumeFor`), else starts one: the conversation so far is not in it.
    const losesContext = hasContext && !sameInstance && natives[after.harness] === undefined;
    if (a.newContext === false && hasContext && (kindChanged || losesContext))
      no(
        'model_other_harness',
        kindChanged
          ? `that runs on ${after.kind}; session ${key} runs ${before!.kind}, whose conversation ${after.kind} cannot continue (ask for a new context: newContext, aio model --new-context)`
          : `that runs on the instance ${after.harness}, which has no native session of ${key}: its conversation would start anew (ask for a new context: newContext, aio model --new-context)`,
        { kind: after.kind, sessionKind: before!.kind, harness: after.harness },
      );
    let applies: RunConfigApplies = 'next_turn';
    if (hasContext && (kindChanged || !sameInstance)) applies = natives[after.harness] !== undefined ? 'next_turn_reopen' : 'next_turn_new_context';
    else if (hasContext && ((modelChanged && caps?.modelSwitch === 'reopen') || (effortChanged && caps?.effortSwitch === 'reopen'))) applies = 'next_turn_reopen';
    // Feature `models`: a catalog name whose process settings differ from what the binding runs reopens it (`resume`).
    else if (hasContext && a.reopen) applies = 'next_turn_reopen';
    return this.writeRun(key, next, applies, a);
  }

  /** The run-config caps (`SessionCaps`) the session would have on `instance`, from what is known of it; undefined while not probed. */
  private runCapsOf(key: string, instance: string): SessionCaps | undefined {
    const probed = this.capsKnown(key, instance);
    if (probed === undefined) return undefined;
    return deriveSessionCaps({ probed, reopen: this.providedOf(key) === undefined && this.reopensLocally(instance), ...(this.takeovers.has(key) ? { takeover: true } : {}) });
  }

  /** What `changeRun` decided, written with its `config.changed` in one transaction. */
  private writeRun(key: string, next: RunOverride, applies: RunConfigApplies, a: { by: string; within?: (applies: RunConfigApplies, seq: number) => void }): { applies: RunConfigApplies; seq: number } {
    return this.hub.batch(() => {
      this.records.setFlag(`run:${key}`, Object.keys(next).length ? JSON.stringify(next) : undefined);
      let v: Pick<SessionConfig, 'model' | 'modelSource' | 'profile' | 'modelId' | 'effort' | 'mode' | 'preset'>;
      try {
        v = this.sessionConfig(key);
      } catch {
        const set = this.overridePreset(next);
        const c = runPlacement(next, set !== undefined, set?.preset.profile);
        v = { model: c.modelName ?? null, ...(c.modelSource ? { modelSource: c.modelSource } : {}), ...(c.profile ? { profile: c.profile } : {}), modelId: next.model ?? null, effort: next.effort ?? null, mode: next.mode ?? 'default', preset: next.preset ?? null };
      }
      const e = this.hub.append(key, {
        ts: Date.now(),
        level: 'detail',
        audience: 'status',
        durability: 'durable',
        body: {
          t: 'config.changed',
          model: v.model,
          ...(v.modelSource !== undefined ? { modelSource: v.modelSource } : {}),
          ...(v.profile !== undefined ? { profile: v.profile } : {}),
          modelId: v.modelId,
          effort: v.effort,
          mode: v.mode,
          preset: v.preset,
          applies,
          by: a.by,
        },
      });
      a.within?.(applies, e.seq);
      return { applies, seq: e.seq };
    });
  }

  /** The caps known for a session on `instance` (its lane's probe of it, else the instance's, else another lane's latest probe of it); undefined while not probed. */
  private capsKnown(key: string, instance: string): HarnessCaps | undefined {
    const kept = this.probedCaps.get(key);
    return kept?.harnessId === instance ? kept.caps : (this.instanceCaps.get(instance) ?? this.lastProbe.get(instance));
  }

  /**
   * `session.config` (feature `session.config`; `KernelContext.runConfig.config`): what the session's
   * next turn runs (`sessionRun`), the name chosen for it (`runPlacement`), the presets, the
   * run-config caps and its machine.
   */
  sessionConfig(key: string): SessionConfig {
    const run = this.sessionRun(key);
    const o = this.runOverride(key);
    const set = this.overridePreset(o);
    const chosen = runPlacement(o, set !== undefined, set?.preset.profile);
    const caps = this.sessionCaps(key) ?? this.runCapsOf(key, run.harness);
    return {
      model: chosen.modelName ?? run.model ?? null,
      ...(chosen.modelSource !== undefined ? { modelSource: chosen.modelSource } : {}),
      ...(chosen.profile !== undefined ? { profile: chosen.profile } : {}),
      modelId: run.model ?? null,
      effort: run.effort ?? null,
      mode: run.mode ?? 'default',
      preset: run.preset ?? null,
      overridden: run.overridden,
      presets: this.presetViews(),
      harness: { instance: run.harness, kind: run.kind, plan: run.plan, compact: run.compact !== undefined },
      caps: {
        ...(caps?.modelSwitch !== undefined ? { modelSwitch: caps.modelSwitch } : {}),
        ...(caps?.effortSwitch !== undefined ? { effortSwitch: caps.effortSwitch } : {}),
        ...(caps?.efforts !== undefined ? { efforts: caps.efforts } : {}),
        ...(caps?.attachments !== undefined ? { attachments: caps.attachments } : {}),
      },
      machine: this.placement(key)?.machine ?? LOCAL_MACHINE,
    };
  }

  /** The `session.config` frame (LocalHost): a known session's `sessionConfig`, else `not_found`. */
  sessionConfigAnswer(key: string): Outcome {
    if (!this.isOurSession(key)) return fail('not_found', `no session ${key}`);
    try {
      return { ok: true, value: this.sessionConfig(key) };
    } catch (e) {
      return fail('no_agent', (e as Error).message);
    }
  }

  /** The `session.config.set` frame (LocalHost): once per principal and `opId` (PR-3), on a known session; `runConfigChange`. */
  setSessionConfig(args: SessionConfigSet & { sessionKey: string; opId: string }, origin: Origin): Promise<Outcome & { seq?: number; replayed?: true }> {
    if (this.stopped) return Promise.resolve(fail('stopped', 'daemon is stopping'));
    const principal = origin.principal?.id ?? 'local';
    const { sessionKey, opId, ...set } = args;
    return this.clientOps.run({ principal, opId, frameType: 'session.config.set', sessionKey }, async (op) => {
      if (!this.isOurSession(sessionKey)) return fail('not_found', `no session ${sessionKey}`);
      return this.runConfigChange(sessionKey, set, origin, { within: (answer, seq) => op.settle(answer, seq) });
    });
  }

  /**
   * A change of a session's run config as a client asks it (feature `session.config`): the
   * `session.config.set` frame, `control` `set_model` / `set_effort`, `KernelContext.runConfig.change`
   * (the chat's `/model`, `/effort`). Who may: `Policy.control` (`set_model` for a model or mode,
   * `set_effort` for an effort), and a caller that is not the owner only what the agent's
   * `sessionParams.models` grants, as for `session.create` (absent: no model or effort; a list: those
   * names; `"*"`: every listed name, no free `id:`); clearing back to the agent's own needs no grant.
   * The model name is resolved on the session's machine (`resolveName`: `preset:`, `instance:`,
   * `id:`, bare); `lenient` takes a bare name that is not listed as a model id. Then `changeRun`.
   */
  async runConfigChange(key: string, set: SessionConfigSet, origin: Origin, opts: { lenient?: boolean; within?: (answer: Outcome, seq: number) => void } = {}): Promise<Outcome & { takenAsId?: boolean }> {
    if (this.stopped) return fail('stopped', 'daemon is stopping');
    if (key.startsWith('run:')) return refusal('unsupported', `${key} is a task run's session; its run is set by run.start`, { sessionKey: key });
    const ops: ('set_model' | 'set_effort')[] = [];
    if (set.model !== undefined || set.mode !== undefined || set.newContext !== undefined) ops.push('set_model');
    if (set.effort !== undefined) ops.push('set_effort');
    // Who holds the session, for a non-owner's call only (the owner needs none; the scan reads the log).
    const owners = this.ownerPrincipals();
    const ownerCall = (origin.principal?.labels ?? []).includes(OWNER_LABEL) || (!!origin.principal && owners.includes(origin.principal.id));
    const holder = ops.length && !ownerCall ? this.sessionHolder(key, owners) : undefined;
    for (const op of ops) if ((await this.policy.control({ sessionKey: key, op, origin, ...(holder ? { holder } : {}) })) !== 'allow') return refusal('forbidden', `${op} on ${key} is not allowed for ${origin.principal?.id ?? 'this caller'}`, { op });
    let agent: AgentConfig;
    try {
      agent = this.laneInfo.get(key)?.agent ?? this.pickAgent(key, undefined);
    } catch (e) {
      return fail('no_agent', (e as Error).message);
    }
    const owner = (origin.principal?.labels ?? []).includes(OWNER_LABEL);
    if (!owner) {
      const grant = agent.configured ? agent.sessionParams?.models : undefined;
      const chosen = (['model', 'effort'] as const).filter((k) => typeof set[k] === 'string');
      if (chosen.length && grant === undefined) return refusal('launch_not_allowed', `only the owner chooses ${chosen.join(', ')} for agent ${agent.name}'s sessions (its sessionParams.models is not set)`, { fields: chosen });
      if (typeof set.model === 'string' && (grant === '*' ? set.model.startsWith('id:') : !grant!.includes(set.model)))
        return refusal('launch_not_allowed', `agent ${agent.name}'s sessionParams.models does not grant the model ${set.model}`, { fields: ['model'], model: set.model });
      const clientId = clientKeyIdOfOrigin(origin);
      if (clientId !== undefined) {
        const ck = this.clientKeys.getById(clientId);
        const bm = ck?.bounds?.models;
        if (bm !== undefined && typeof set.model === 'string') {
          const okModel = bm === '*' ? !set.model.startsWith('id:') : bm.includes(set.model);
          if (!okModel) {
            return refusal('launch_not_allowed', `client key ${clientId} is not allowed to use model ${set.model}`, { fields: ['model'], model: set.model });
          }
        }
      }
    }
    const o: KernelRunOverrides = {};
    let takenAsId = false;
    /** Feature `models`: the session's machine said the name needs another harness process for this session (`process: "differs"`). */
    let reopen = false;
    /** Local catalog resolution to commit to `localModels` ONLY after `changeRun` succeeds. */
    let pendingLocalModel: ModelResolution | undefined;
    let pendingRemoteReopen: string | undefined;
    if (set.model === null) Object.assign(o, { model: null, preset: null, named: null });
    else if (set.model !== undefined) {
      const machine = this.placement(key)?.machine ?? LOCAL_MACHINE;
      const names = this.configNames(machine);
      const prefixed = /^(preset|instance|id|catalog):/.test(set.model);
      // Agents-io's own names first, then the machine's catalog (feature `models`).
      let r = await this.resolveModel(set.model, machine, names);
      // A free model id only for the owner (a grant never gives one: `"*"` is every listed name); never for a resolver that failed.
      if (!r.ok && r.code === 'model_unknown' && opts.lenient && owner && !prefixed) {
        r = resolveName(`id:${set.model}`, machine, names);
        takenAsId = true;
      }
      if (!r.ok) return r;
      if (!r.ready) return refusal('model_unavailable', `${set.model} is not ready on ${machine}: ${r.why ?? 'unknown'}`, { model: set.model, machine, why: r.why ?? 'unknown' });
      if (r.catalog !== undefined) {
        // Resolved now where it will run (on the session's binding there), so a wrong name is refused now, not at the next turn.
        const c = await this.catalogCheck(key, r, set.model);
        if (!c.ok) return c;
        reopen = c.reopen;
        pendingLocalModel = c.localResolution;
        pendingRemoteReopen = c.remoteReopenName;
        Object.assign(o, { named: c.named, preset: null, model: null, effort: null });
      } else if (r.preset !== undefined) Object.assign(o, { preset: r.preset, named: r.named, model: null, effort: null });
      else if (r.instance !== undefined) Object.assign(o, { named: r.named, preset: null, model: null, effort: null });
      else Object.assign(o, { model: r.model ?? null });
    }
    if (set.effort !== undefined) o.effort = set.effort;
    if (set.mode !== undefined) o.mode = set.mode;
    const cfgClientId = clientKeyIdOfOrigin(origin);
    if (cfgClientId !== undefined) {
      const ckBounds = this.clientKeys.getById(cfgClientId)?.bounds;
      const merged = mergeRunOverride(this.runOverride(key), o);
      let nextRun: ReturnType<Gateway['sessionRun']> | undefined;
      try {
        nextRun = this.sessionRun(key, merged);
      } catch {
        nextRun = undefined;
      }
      if (nextRun) {
        if (ckBounds?.harnesses !== undefined) {
          const parsedInst = parsePlacedInstance(nextRun.harness);
          const targetName = parsedInst?.target ?? nextRun.harness;
          const allowed = ckBounds.harnesses.includes(targetName) || ckBounds.harnesses.includes(nextRun.harness) || ckBounds.harnesses.includes(nextRun.kind);
          if (!allowed) {
            return refusal('launch_not_allowed', `client key ${cfgClientId} is not allowed to use harness ${targetName}`, {
              fields: ['harness'],
              harness: targetName,
            });
          }
        }
        const allowedModes = ckBounds?.permissionModes ?? DEFAULT_CLIENT_KEY_PERMISSION_MODES;
        // The permission profile the next turn runs with: never a model's settings name (`named.settingsName`, e.g. `agy/neon`).
        const effectiveProfile =
          nextRun.profile ??
          (nextRun.preset !== undefined ? this.namedRuns.get(nextRun.preset)?.profile : undefined) ??
          agent.profile ??
          agent.presetProfile ??
          'restricted';
        if (!allowedModes.includes(effectiveProfile)) {
          return refusal('launch_not_allowed', `client key ${cfgClientId} is not allowed to use permission mode ${effectiveProfile}`, {
            fields: ['permissionMode'],
            permissionMode: effectiveProfile,
          });
        }
      }
    }
    // Plan mode only where the next turn's harness has it (`runConfig.set` stores it anyway, as it always did; the harness ignores it).
    if (set.mode === 'plan') {
      let plan = false;
      try {
        plan = this.sessionRun(key, mergeRunOverride(this.runOverride(key), o)).plan;
      } catch {
        plan = false;
      }
      if (!plan) return refusal('unsupported', `Plan mode is not available on the harness ${key}'s next turn runs on`, { mode: 'plan' });
    }
    try {
      const { applies } = this.changeRun(key, o, {
        by: origin.principal?.id ?? 'local',
        newContext: set.newContext === true,
        ...(reopen ? { reopen } : {}),
        ...(opts.within ? { within: (applies, seq) => opts.within!({ ok: true, value: { ...this.sessionConfig(key), applies } }, seq) } : {}),
      });
      if (pendingLocalModel !== undefined) this.localModels.set(key, pendingLocalModel);
      else if (set.model !== undefined) this.localModels.delete(key);
      if (pendingRemoteReopen !== undefined) this.remoteReopen.set(key, pendingRemoteReopen);
      else if (set.model !== undefined) this.remoteReopen.delete(key);
      return { ok: true, value: { ...this.sessionConfig(key), applies }, ...(takenAsId ? { takenAsId } : {}) };
    } catch (e) {
      const err = e as Error & { code?: string; detail?: Record<string, unknown> };
      if (err.code === undefined) throw e;
      return refusal(err.code, err.message, err.detail);
    }
  }

  /**
   * A catalog name set for a session (feature `models`, §3.2): resolved now on the session's machine.
   * Another machine: `place.check` with the name, on the target of its kind there, and the session's
   * binding there (`process`: whether it needs a new harness process; `differs` makes the next turn
   * reopen it with `resume`); its refusals as it says them, `machine_away` when it is away. This
   * machine: this daemon's resolver, for the instance of its kind the session runs on (the result is
   * kept for the next turn's plan; settings in memory only, PL-2).
   */
  private async catalogCheck(
    key: string,
    r: Extract<ResolvedName, { ok: true }>,
    raw: string,
  ): Promise<{ ok: true; named: KernelNamedModel; reopen: boolean; remoteReopenName?: string; localResolution?: ModelResolution } | CreateRefusal> {
    const name = r.catalog!;
    const kind = r.kind!;
    const place = this.placeRecord(key);
    // A session on another machine through a configured instance (no `session.create` place): its binding carries no
    // name there, and this machine's catalog is not where it runs, so a catalog name is refused, never run here instead.
    const away = this.configuredElsewhere(key);
    if (away !== undefined)
      return refusal('model_unavailable', `${raw} is a name of ${away}'s model catalog; session ${key} runs there on a configured instance, which takes agents-io's own model names only (a session created there with session.create takes catalog names)`, { model: raw, machine: away, reason: 'configured_instance' });
    if (place && !inProcess(place)) {
      const machine = place.machine;
      const allTargets = this.targetsOf(machine);
      const curTarget = place.target !== undefined ? allTargets.find((t) => t.target === place.target) : undefined;
      const matched =
        curTarget && harnessMatchesInstance(kind, curTarget)
          ? curTarget
          : (allTargets.find((t) => t.kind === kind) ?? allTargets.find((t) => acpInstanceFlavor(t) === kind));
      if (matched === undefined) {
        const { kinds, flavors, summary } = formatDrivenHarnesses(allTargets, 'nothing');
        return refusal('harness_unavailable', `${raw} runs on ${kind}, which ${machine} does not drive (it drives ${summary}); session ${key} runs there and stays there`, { model: raw, machine, kind, kinds, ...(flavors.length ? { flavors } : {}) });
      }
      const target = matched.target;
      const provider = this.modules.placementProvider();
      if (!provider?.query) return refusal('unavailable', `no module asks ${machine} about model names here`, { machine });
      try {
        const v = await provider.query(machine, 'place.check', { namedModel: name, kind: matched.kind, target, sessionKey: key, instance: placedInstance(machine, target) });
        const resolved = v.model as { profile?: unknown; contextWindow?: unknown } | undefined;
        const settingsName = resolved?.profile;
        const contextWindow = typeof resolved?.contextWindow === 'number' && Number.isInteger(resolved.contextWindow) && resolved.contextWindow >= 1 ? resolved.contextWindow : undefined;
        // Another target is another binding anyway (the lane switches); on the same one, a name of other settings reopens it.
        const differs = v.process === 'differs' && target === place.target;
        return {
          ok: true,
          named: {
            ...r.named,
            ...(typeof settingsName === 'string' ? { settingsName } : {}),
            ...(contextWindow !== undefined ? { contextWindow } : {}),
          },
          reopen: differs,
          ...(differs ? { remoteReopenName: name } : {}),
        };
      } catch (e) {
        const err = e as { code?: string; message: string; detail?: Record<string, unknown> };
        if (err.code === 'machine_away') return refusal('machine_away', `${machine} is offline; a model name is checked there (set it when it is back)`, { machine });
        if (err.code === 'harness_unknown') return refusal('harness_unavailable', `${machine}: ${err.message}`, { ...err.detail, machine });
        if (err.code === 'unsupported') return refusal('model_unavailable', `${machine}'s executor is too old to resolve model names; update it`, { model: raw, machine, reason: 'executor_too_old' });
        if (err.code !== undefined && MODEL_REFUSALS.has(err.code)) return refusal(err.code, `${machine}: ${err.message}`, { ...err.detail, model: raw, machine });
        return refusal(err.code ?? 'place_check_failed', `${machine}: ${err.message}`, { machine });
      }
    }
    let run: KernelSessionRun | undefined;
    try {
      run = this.sessionRun(key);
    } catch {
      run = undefined;
    }
    let agentHarness: string | undefined;
    try {
      agentHarness = (this.laneInfo.get(key)?.agent ?? this.pickAgent(key, undefined)).harness;
    } catch {
      agentHarness = undefined;
    }
    const inst = this.localInstanceOf(kind, place?.instance, run?.harness, agentHarness);
    if (!inst) {
      const local = Object.values(this.o.config.harnesses).filter((i) => !i.unavailable && !this.runsElsewhere(i.name));
      const { kinds, flavors, summary } = formatDrivenHarnesses(local, 'nothing');
      return refusal('harness_unavailable', `${raw} runs on ${kind}, and no ${kind} instance runs on this machine (it drives ${summary})`, { model: raw, machine: LOCAL_MACHINE, kind, kinds, ...(flavors.length ? { flavors } : {}) });
    }
    const x = await this.localResolve(name, inst.name);
    if (!x.ok) return refusal(x.error.code, x.error.message, { ...x.error.detail, model: raw, machine: LOCAL_MACHINE });
    const cur = this.localModels.get(key);
    const reopen = run?.harness === inst.name && !sameModelProcess(cur?.instance === inst.name ? cur.settings : undefined, x.value.settings);
    return {
      ok: true,
      named: {
        ...r.named,
        ...(x.value.settingsName !== undefined ? { settingsName: x.value.settingsName } : {}),
        ...(x.value.contextWindow !== undefined ? { contextWindow: x.value.contextWindow } : {}),
      },
      reopen,
      localResolution: x.value,
    };
  }

  /**
   * The machine a session runs on through a configured instance of this daemon's config (a `remote`
   * one, or an adapter that places its sessions) rather than a `session.create` place there: a catalog
   * name is not taken for it (feature `models`); undefined for a session here or placed by a create.
   */
  private configuredElsewhere(key: string): string | undefined {
    const place = this.placeRecord(key);
    if (place && !inProcess(place)) return undefined;
    const machine = this.placement(key)?.machine;
    return machine !== undefined && machine !== LOCAL_MACHINE ? machine : undefined;
  }

  /**
   * Who holds a session (`ControlArgs.holder`, for `set_model` / `set_effort`): the one principal
   * every turn in its log was started for (`turn.started.owner`), that created it
   * (`PlaceRecord.creator`) or has had a turn there. Nobody when any turn was another's, had no
   * owner, or was adopted without its start in the log, when the holder would be an owner, or when
   * the log was trimmed (earlier turns are unknown). Read back from the head, stopping at the
   * first turn that rules it out (the owner's chat: its latest owner turn).
   */
  private sessionHolder(key: string, owners: readonly string[]): string | undefined {
    const log = this.hub.log;
    if (log.floor(key) > 0) return undefined;
    let holder = this.placeRecord(key)?.creator;
    const adopted = new Set<string>();
    for (let to = log.head(key); to > 0; to -= HOLDER_SCAN) {
      const from = Math.max(0, to - HOLDER_SCAN);
      const events = log.read(key, from, to - from).filter((e) => e.seq <= to);
      for (let i = events.length - 1; i >= 0; i--) {
        const b = events[i]!.body;
        if (b.t === 'turn.adopted') adopted.add(b.turnId);
        else if (b.t === 'turn.started') {
          adopted.delete(b.turnId);
          if (b.owner === undefined || (holder !== undefined && b.owner !== holder)) return undefined;
          holder = b.owner;
        }
      }
    }
    return adopted.size === 0 && holder !== undefined && !owners.includes(holder) ? holder : undefined;
  }

  /** An owner's call (the owner label, or a principal `ownerPrincipals` lists) or a host's: every session's (`sessionsPast`, `archiveSession`). */
  private ownerOrHost(origin: Origin, owners: string[]): boolean {
    const principal = origin.principal?.id;
    return isHostOrigin(origin) || (origin.principal?.labels ?? []).includes(OWNER_LABEL) || (principal !== undefined && owners.includes(principal));
  }

  /**
   * Feature `session.archive` (PL-11): put a session away (`archived: true`) or back (`false`), as
   * `origin`. Who may: an owner's or a host's call any session; any other principal only a session
   * it holds (`sessionHolder`, the rule `ControlArgs.holder` gives run config: every turn there its
   * own, and it created it or had a turn there), else `forbidden`, decided here: a deployment's
   * `Policy.control` is not asked (it decides run config only); `not_found` for a session this
   * daemon does not know, `unsupported` for a task run's. A change writes `session.archived` (its
   * `ts` is `archivedAt`; the index folds it), with `within` in the same transaction (an op's
   * receipt); the same state again writes nothing and answers what it is. Never a deletion.
   */
  archiveSession(key: string, archived: boolean, origin: Origin, opts: { within?: (answer: Outcome, seq: number) => void } = {}): Outcome & { seq?: number } {
    if (this.stopped) return fail('stopped', 'daemon is stopping');
    if (typeof key !== 'string' || !key) return refusal('invalid_frame', 'sessionKey is empty');
    if (key.startsWith('run:')) return refusal('unsupported', `${key} is a task run's session; a run is listed by aio runs and ends by itself`, { sessionKey: key });
    // A key with only topic bookkeeping (a topic whose session never opened) is no session yet.
    if (!this.isOurSession(key) || !this.sessionExists(key)) return refusal('not_found', `no session ${key}`, { sessionKey: key });
    const owners = this.ownerPrincipals();
    const principal = origin.principal?.id;
    const full = this.ownerOrHost(origin, owners);
    if (!full && (principal === undefined || this.sessionHolder(key, owners) !== principal))
      return refusal('forbidden', `${archived ? 'archiving' : 'unarchiving'} ${key} is not allowed for ${principal ?? 'this caller'}: only the owner, a host, or the one principal that holds the session`, { sessionKey: key });
    const answer = (): Outcome => {
      const at = this.index.archivedAt(key);
      return { ok: true, value: { sessionKey: key, archived: at !== undefined, ...(at !== undefined ? { archivedAt: at } : {}) } satisfies SessionArchiveAnswer };
    };
    // Already so: nothing is written (a second archive is one event, not two).
    if ((this.index.archivedAt(key) !== undefined) === archived) return answer();
    // An earlier input's own put-back not yet written is moot now: this change is the latest.
    this.unarchiveAfter.delete(key);
    return this.hub.batch(() => {
      const e = this.hub.append(key, { ts: Date.now(), level: 'detail', audience: 'status', durability: 'durable', body: { t: 'session.archived', archived, by: principal ?? 'local' } });
      if (archived) {
        this.revokeSessionRules(key, 'session:archived');
        this.blobRetention.putAway(key);
      }
      const out = answer();
      opts.within?.(out, e.seq);
      return { ...out, seq: e.seq };
    });
  }

  /**
   * Every `sha256:` ref something still holds: what the blob store's retention never removes (MD-2). That is the log
   * of every session that is not archived (read a session at a time, yielding between them; a session put back
   * meanwhile is read too), and what waits outside any log: the host inbound queue's items, deferred and redispatch
   * items and unexpired blob grants (`HostQueue.heldBlobText`), and the outbox's deliveries in flight. Never answers
   * in part: once the daemon is stopping it throws, so whatever asked removes nothing.
   */
  private async blobRefsHeld(): Promise<Set<string>> {
    const out = new Set<string>();
    const add = (text: string) => {
      if (text.includes('sha256:')) for (const m of text.matchAll(BLOB_REF_RE)) out.add(m[0]);
    };
    const going = () => {
      if (this.stopped) throw new Error('the daemon is stopping');
    };
    for (const text of this.hostQueue.heldBlobText()) add(text);
    for (const d of this.records.allInFlight()) add(JSON.stringify(d));
    const read = new Set<string>();
    for (;;) {
      const keys = this.index.unarchivedKeys().filter((k) => !read.has(k));
      if (keys.length === 0) break;
      for (const key of keys) {
        going();
        read.add(key);
        for (const e of this.hub.log.read(key, 0)) add(JSON.stringify(e.body));
        await new Promise((r) => setImmediate(r));
      }
    }
    going();
    return out;
  }

  /**
   * The `session.archive` frame (LocalHost): once per principal and `opId` when it has one (PR-3);
   * `archiveSession`. Then (feature `session.close`) the session's herdr tab is closed unless
   * `close: false` (`withArchiveClose`). Not part of the receipt and never run on a replay: the
   * replay answers the receipt only (no `close`), since by then a message may have put the session
   * back and started it again in a new tab, which an old request must not end (`aio close` closes
   * it on purpose).
   */
  async sessionArchive(args: { sessionKey: string; archived?: boolean; opId?: string; close?: boolean; force?: boolean }, origin: Origin): Promise<Outcome & { seq?: number; replayed?: true }> {
    if (this.stopped) return fail('stopped', 'daemon is stopping');
    const archived = args.archived ?? true;
    const opts = { ...(args.close !== undefined ? { close: args.close } : {}), ...(args.force ? { force: true } : {}) };
    if (args.opId === undefined) return this.withArchiveClose(this.archiveSession(args.sessionKey, archived, origin), args.sessionKey, archived, origin, opts);
    const r = await this.clientOps.run({ principal: origin.principal?.id ?? 'local', opId: args.opId, frameType: 'session.archive', sessionKey: args.sessionKey }, async (op) =>
      this.archiveSession(args.sessionKey, archived, origin, { within: (answer, seq) => op.settle(answer, seq) }),
    );
    if (r.replayed) return r;
    return this.withArchiveClose(r, args.sessionKey, archived, origin, opts);
  }

  /**
   * The one title function (feature `session.rename`, SI-2): explicit person title (`renamed_title`),
   * else topic title, else create title (`session.placed.title`), else first line of first input.
   */
  titleOf(key: string, row: IndexRow | undefined = this.index.get(key), opts: { skipExplicit?: boolean } = {}): { title: string; titleSource: SessionTitleSource } | undefined {
    if (!opts.skipExplicit && row?.renamedTitle !== undefined) return { title: row.renamedTitle, titleSource: 'explicit' };
    const topicTitle = this.topics.bySession(key)?.title;
    if (topicTitle !== undefined) return { title: topicTitle, titleSource: 'topic' };
    if (row?.title !== undefined) return { title: row.title, titleSource: 'session' };
    if (row?.firstLine !== undefined) return { title: row.firstLine, titleSource: 'first_message' };
    return undefined;
  }

  /** Protocol `Topic` view with its title resolved through `titleOf` (an explicit rename wins without touching the topic table). */
  private topicViewOf(t: TopicRecord) {
    const view = topicView(t);
    const title = this.index.get(t.sessionKey)?.renamedTitle;
    return title !== undefined ? { ...view, title } : view;
  }

  /** U20-safe title for `topic.changed` events (never leaks an unapproved explicit title into a scoped conversation). */
  private topicEventTitleOf(sessionKey: string): string | undefined {
    const renamed = this.index?.get(sessionKey)?.renamedTitle;
    if (renamed === undefined) return undefined;
    const conv = this.topics?.bySession(sessionKey)?.conversation;
    if (conv && this.titleChecked(conv, this.hub.log.read(sessionKey, 0))) {
      return this.allowedRenameTitles.has(`${conv}\u0000${renamed}`) ? renamed : undefined;
    }
    return renamed;
  }

  /** U20 (SI-2): check an explicit rename title once per `(conversation, title)` per process lifetime. */
  private ensureRenameTitleAllowed(sessionKey: string, conversation: string, title: string, seq: number | undefined, route?: ReplyRoute): Promise<boolean> {
    const baseConv = route ? `${route.channel}:${route.account}:${route.conversationId}` : conversation;
    const cacheKey = `${baseConv}\u0000${title}`;
    if (this.allowedRenameTitles.has(cacheKey)) return Promise.resolve(true);
    const existing = this.renameTitleChecks.get(cacheKey);
    if (existing) return existing;
    const turnId = `rename:${seq ?? 0}`;
    const p = this.titleAllowed(sessionKey, baseConv, title, turnId, undefined, route).then(
      (ok) => {
        if (ok) this.allowedRenameTitles.add(cacheKey);
        return ok;
      },
      () => false,
    );
    this.renameTitleChecks.set(cacheKey, p);
    return p;
  }

  /** Effective title of `sessionKey` when shown in `conversation` (`/status`, `/topics`, `/switch`), honouring U20. */
  private async checkedTitleOf(sessionKey: string, conversation: string, route?: ReplyRoute): Promise<string | undefined> {
    const row = this.index.get(sessionKey);
    if (row?.renamedTitle !== undefined) {
      const target = row.renamedTitle;
      if (this.titleChecked(conversation, this.hub.log.read(sessionKey, 0), route)) {
        const ok = await this.ensureRenameTitleAllowed(sessionKey, conversation, target, row.renamedSeq, route);
        // Re-read after awaiting U20 so a cleared or superseded title is never published.
        const now = this.index.get(sessionKey);
        if (now?.renamedTitle !== target) {
          return this.titleOf(sessionKey, now, { skipExplicit: now?.renamedTitle !== undefined })?.title;
        }
        if (!ok) return this.titleOf(sessionKey, now, { skipExplicit: true })?.title;
      }
      return target;
    }
    return this.titleOf(sessionKey, row)?.title;
  }

  /** Synchronous title for a card render on `route` (honours U20: falls back until `allow`, triggers one-time check). */
  private cardTitleOf(sessionKey: string, route?: ReplyRoute): string | undefined {
    const row = this.index.get(sessionKey);
    if (row?.renamedTitle !== undefined) {
      const conv = route ? `${route.channel}:${route.account}:${route.conversationId}` : this.topics.bySession(sessionKey)?.conversation;
      if (conv && this.titleChecked(conv, this.hub.log.read(sessionKey, 0), route)) {
        const cacheKey = `${conv}\u0000${row.renamedTitle}`;
        if (this.allowedRenameTitles.has(cacheKey)) return row.renamedTitle;
        void this.ensureRenameTitleAllowed(sessionKey, conv, row.renamedTitle, row.renamedSeq, route).then((ok) => {
          if (ok && !this.stopped) {
            for (const c of this.sessionCompositors.get(sessionKey) ?? []) {
              void c.refreshLatestTitle({ skipExitCheck: true }).catch((e) => this.log('warn', `${sessionKey}: title card refresh failed: ${(e as Error).message}`));
            }
          }
        });
        return this.titleOf(sessionKey, row, { skipExplicit: true })?.title;
      }
      return row.renamedTitle;
    }
    return this.titleOf(sessionKey, row)?.title;
  }

  /** After a rename (or clear), check U20 where needed and refresh the session's cards. */
  private async refreshRenamedCards(sessionKey: string, cleaned: string | null, seq: number): Promise<void> {
    if (this.stopped) return;
    const comps = this.sessionCompositors.get(sessionKey) ?? [];
    if (!comps.length) return;
    if (cleaned !== null) {
      const events = this.hub.log.read(sessionKey, 0);
      const targets = new Map<string, ReplyRoute | undefined>();
      const topicConv = this.topics.bySession(sessionKey)?.conversation;
      if (topicConv) targets.set(topicConv, undefined);
      for (let i = events.length - 1; i >= 0; i--) {
        const b = events[i]!.body;
        if (b.t === 'turn.started' && b.replyRoute) {
          const base = `${b.replyRoute.channel}:${b.replyRoute.account}:${b.replyRoute.conversationId}`;
          if (!targets.has(base)) targets.set(base, b.replyRoute);
          break;
        }
      }
      if (!targets.size) {
        const lastRoute = this.index.get(sessionKey)?.lastRoute;
        if (lastRoute) targets.set(lastRoute, undefined);
      }
      for (const [conv, route] of targets) {
        if (this.titleChecked(conv, events, route)) {
          await this.ensureRenameTitleAllowed(sessionKey, conv, cleaned, seq, route);
        }
      }
    }
    if (this.stopped) return;
    for (const c of comps) {
      await c.refreshLatestTitle({ skipExitCheck: true, ...(cleaned === null ? { allowEmpty: true } : {}) }).catch((e) => this.log('warn', `${sessionKey}: title card refresh failed: ${(e as Error).message}`));
    }
  }

  /**
   * Feature `session.rename` (SI-2): set or clear the person's title on a session, as `origin`.
   * Who may: as `archiveSession` (owner, host, or the one principal that holds the session).
   * Writes `session.titled` once per change; moves no time (`lastAt`), never writes the topic table,
   * never unarchives or places the session.
   */
  renameSession(key: string, title: string | null, origin: Origin, opts: { within?: (answer: Outcome, seq: number) => void } = {}): Outcome & { seq?: number; written?: { title: string | null; seq: number } } {
    if (this.stopped) return fail('stopped', 'daemon is stopping');
    if (typeof key !== 'string' || !key) return refusal('invalid_frame', 'sessionKey is empty');
    if (key.startsWith('run:')) return refusal('unsupported', `${key} is a task run's session; a run cannot be renamed`, { sessionKey: key });
    let cleaned: string | null;
    if (title === null) cleaned = null;
    else {
      const c = cleanRenameTitle(title);
      if (!c.ok) return refusal('invalid_frame', c.message, c.detail);
      cleaned = c.title;
    }
    if (!this.isOurSession(key) || !this.sessionExists(key)) return refusal('not_found', `no session ${key}`, { sessionKey: key });
    const owners = this.ownerPrincipals();
    const principal = origin.principal?.id;
    const full = this.ownerOrHost(origin, owners);
    if (!full && (principal === undefined || this.sessionHolder(key, owners) !== principal))
      return refusal('forbidden', `renaming ${key} is not allowed for ${principal ?? 'this caller'}: only the owner, a host, or the one principal that holds the session`, { sessionKey: key, reason: 'not_holder' });
    const answer = (): Outcome => {
      const t = this.titleOf(key);
      return { ok: true, value: { sessionKey: key, ...(t ? { title: t.title, titleSource: t.titleSource } : {}) } satisfies SessionRenameAnswer };
    };
    const sameConv = origin.kind === 'human' && origin.via ? origin.via : undefined;
    const current = this.index.get(key)?.renamedTitle ?? null;
    if (current === cleaned) {
      // A `/rename` typed in that conversation still marks `(conversation, title)` allowed for U20.
      if (cleaned !== null && sameConv) this.allowedRenameTitles.add(`${sameConv}\u0000${cleaned}`);
      return answer();
    }
    const fallback = cleaned === null ? this.titleOf(key, undefined, { skipExplicit: true }) : undefined;
    const titleSource = cleaned !== null ? 'explicit' : fallback?.titleSource;
    const res = this.hub.batch(() => {
      const e = this.hub.append(key, {
        ts: Date.now(),
        level: 'detail',
        audience: 'status',
        durability: 'durable',
        body: { t: 'session.titled', title: cleaned, ...(titleSource !== undefined ? { titleSource } : {}), by: principal ?? 'local' },
      });
      const out = answer();
      opts.within?.(out, e.seq);
      return { ...out, seq: e.seq, written: { title: cleaned, seq: e.seq } };
    });
    if (res.ok && cleaned !== null) {
      // Clear any stale denial for this exact `(conversation, title)` when freshly renamed.
      for (const conv of [this.topics.bySession(key)?.conversation, this.index.get(key)?.lastRoute]) {
        if (conv) this.renameTitleChecks.delete(`${conv}\u0000${cleaned}`);
      }
      // U20 (SI-2): `/rename` typed by a person in that conversation is allowed there without asking the scoped host.
      if (sameConv) this.allowedRenameTitles.add(`${sameConv}\u0000${cleaned}`);
    }
    return res;
  }

  /** The `session.rename` frame (LocalHost) and `KernelContext.sessions.rename`: once per principal and `opId` when it has one (PR-3). */
  async sessionRename(args: { sessionKey: string; title: string | null; opId?: string }, origin: Origin): Promise<Outcome & { seq?: number; replayed?: true }> {
    if (this.stopped) return fail('stopped', 'daemon is stopping');
    if (args.opId === undefined) {
      const { written, ...r } = this.renameSession(args.sessionKey, args.title, origin);
      if (written) void this.refreshRenamedCards(args.sessionKey, written.title, written.seq);
      return r;
    }
    let written: { title: string | null; seq: number } | undefined;
    const r = await this.clientOps.run({ principal: origin.principal?.id ?? 'local', opId: args.opId, frameType: 'session.rename', sessionKey: args.sessionKey }, async (op) => {
      const out = this.renameSession(args.sessionKey, args.title, origin, { within: (answer, seq) => op.settle(answer, seq) });
      written = out.written;
      const { written: _w, ...plain } = out;
      return plain;
    });
    if (!r.replayed && written) void this.refreshRenamedCards(args.sessionKey, written.title, written.seq);
    return r;
  }

  /**
   * Feature `session.info` (SI-3): record `session.started` after a harness open whenever the
   * start differs from the session's last recorded `start_json` (ignoring `restart` and
   * `nativeStartedAt`, so idle lane eviction+reopen writes nothing). Never moves `lastAt`.
   */
  private recordSessionStarted(sessionKey: string, info: { session: HarnessSession; adapter: HarnessAdapter; run: { harness: string; model: string; effort?: string; mode?: string; profile: string }; by?: string }): void {
    if (this.stopped || sessionKey.startsWith('run:')) return;
    const row = this.index.get(sessionKey);
    let placement: Placement | undefined;
    try {
      placement = this.placement(sessionKey);
    } catch {
      placement = undefined;
    }
    const observed = placement?.observed === true || this.isObservedSession(sessionKey, row);
    const machine = placement?.machine ?? row?.machine ?? LOCAL_MACHINE;
    const place = this.placeRecord(sessionKey);
    const parsedPlaced = parsePlacedInstance(info.adapter.id);
    const kind = placement?.harness?.kind ?? row?.kind ?? this.instanceOf(info.adapter.id)?.kind;
    const target = placement?.harness?.target ?? parsedPlaced?.target;
    const started = info.session.started;
    const obsMatch = observed
      ? this.machines()
          .find((m) => m.name === machine)
          ?.observed?.find((o) => o.sessionKey === sessionKey || (row?.observeNative !== undefined && o.nativeId === row.observeNative))
      : undefined;
    const probeVersion = this.instanceVersion.get(info.adapter.id);
    const hadPriorRun = row !== undefined && ((row.counts?.turns ?? 0) > 0 || Object.keys(row.natives).length > 0);
    const isFirst = row?.origin === undefined && row?.start === undefined && !hadPriorRun;

    let version: string | undefined;
    let versionFrom: 'reported' | 'probe' | 'transcript' | undefined;
    if (started?.version) {
      version = started.version;
      versionFrom = observed ? 'transcript' : 'reported';
    } else if (isFirst && started?.createdBy) {
      version = started.createdBy;
      versionFrom = 'reported';
    } else if (obsMatch?.version) {
      version = obsMatch.version;
      versionFrom = 'transcript';
    } else if (probeVersion) {
      version = probeVersion;
      versionFrom = 'probe';
    }

    const client = started?.client ?? obsMatch?.client;
    const hosting: 'headless' | 'pane' | 'terminal' = observed ? 'terminal' : placement?.hosting === 'pane' || place?.pane !== undefined ? 'pane' : 'headless';
    const adopted = observed;
    const srcTab = started?.tab ?? obsMatch?.tab;
    const tab = srcTab
      ? {
          mux: 'herdr' as const,
          server: srcTab.server,
          id: srcTab.id,
          ...(srcTab.pane ? { pane: srcTab.pane } : {}),
          ...(srcTab.workspaceId ? { workspaceId: srcTab.workspaceId } : {}),
          ...(srcTab.workspaceLabel ? { workspaceLabel: srcTab.workspaceLabel } : {}),
          ...(srcTab.label ? { label: srcTab.label } : {}),
        }
      : undefined;
    const cwd = placement?.cwd ?? (row?.cwd ? shortenHome(row.cwd) : undefined);

    let model: string | undefined;
    let modelFrom: 'reported' | 'asked' | undefined;
    if (started?.model) {
      model = started.model;
      modelFrom = 'reported';
    } else if (!observed && info.run.model) {
      model = info.run.model;
      modelFrom = 'asked';
    }

    let effort: string | undefined;
    let effortFrom: 'reported' | 'asked' | undefined;
    if (started?.effort) {
      effort = started.effort;
      effortFrom = 'reported';
    } else if (!observed && info.run.effort) {
      effort = info.run.effort;
      effortFrom = 'asked';
    }

    const launch = this.records.launchOf(sessionKey);
    const localModel = this.localModels.get(sessionKey);
    const envKeySet = new Set<string>([
      ...Object.keys(launch?.env ?? {}),
      ...(localModel?.settings?.env ? Object.keys(localModel.settings.env) : []),
    ]);
    const envKeys = observed ? undefined : [...envKeySet].sort();
    const flags = observed ? undefined : filterLaunchFlags(started?.flags);
    const launchMaterial = row?.launch?.state === 'applied' && row.launch.rev !== undefined ? { v: 1, rev: row.launch.rev } : undefined;
    const nativeStartedAt = started?.startedAt ?? obsMatch?.startedAt;
    const agent = this.agentOfSession(sessionKey) ?? row?.agent;
    const permissionMode = started?.permissionMode ?? (observed ? undefined : info.run.profile);
    const machineId = this.placeFor(sessionKey, info.adapter.id)?.machineId ?? row?.origin?.machineId;

    const body: Omit<BodyOf<'session.started'>, 't'> = {
      machine,
      ...(machineId !== undefined ? { machineId } : {}),
      ...(kind !== undefined ? { kind } : {}),
      instance: info.adapter.id,
      ...(version !== undefined ? { version, versionFrom } : {}),
      ...(client !== undefined ? { client } : {}),
      hosting,
      adopted,
      ...(tab !== undefined ? { tab } : {}),
      ...(cwd !== undefined ? { cwd } : {}),
      ...(placement?.model !== undefined ? { modelName: placement.model } : {}),
      ...(model !== undefined ? { model, modelFrom } : {}),
      ...(effort !== undefined ? { effort, effortFrom } : {}),
      ...(nativeStartedAt !== undefined ? { nativeStartedAt } : {}),
      ...(info.by !== undefined ? { by: info.by } : {}),
      ...(agent !== undefined ? { agent } : {}),
      ...(target !== undefined ? { target } : {}),
      ...(placement?.modelSource !== undefined ? { modelSource: placement.modelSource } : {}),
      ...(placement?.profile !== undefined ? { profile: placement.profile } : info.run.profile ? { profile: info.run.profile } : {}),
      ...(info.run.mode !== undefined ? { mode: info.run.mode } : { mode: 'default' }),
      ...(permissionMode !== undefined ? { permissionMode } : {}),
      ...(flags !== undefined ? { flags } : {}),
      ...(envKeys !== undefined ? { envKeys } : {}),
      ...(launchMaterial !== undefined ? { launchMaterial } : {}),
      ...(!isFirst ? { restart: true } : {}),
    };

    if (row?.start && !startedBodyDiffers(row.start, body)) return;
    this.hub.append(sessionKey, {
      ts: Date.now(),
      level: 'detail',
      audience: 'status',
      durability: 'durable',
      harness: info.adapter.id,
      body: { t: 'session.started', ...body },
    });
  }

  /**
   * Feature `session.info` (SI-3, SI-6, PL-10, OV-8): what a hosted or native session was started
   * with (`launch`), what differs now (`now`), counts, git branch, running state, and placement.
   * Never stores native file reads; never injects into agent context.
   */
  async sessionInfoQuery(q: SessionInfoQuery, origin: Origin): Promise<Outcome> {
    if (this.stopped) return fail('stopped', 'daemon is stopping');
    if (origin.principal?.id.startsWith('backend:') || (origin as { kind?: string }).kind === 'backend') {
      return refusal('forbidden', 'backend keys cannot call session.info', { reason: 'backend_key' });
    }
    const owners = this.ownerPrincipals();
    const full = origin.kind !== 'peer' && this.ownerOrHost(origin, owners);
    const principal = origin.principal?.id;

    if ('sessionKey' in q) {
      const key = q.sessionKey;
      if (key.startsWith('run:')) return refusal('unsupported', `${key} is a task run's session; session.info covers interactive sessions`, { sessionKey: key });
      if (!this.isOurSession(key) || !this.sessionExists(key)) return refusal('not_found', `no session ${key}`, { sessionKey: key });
      if (!full && (principal === undefined || this.sessionHolder(key, owners) !== principal)) {
        return refusal('forbidden', `reading ${key} is not allowed for ${principal ?? 'this caller'}`, { sessionKey: key, reason: 'not_holder' });
      }
      const row = this.index.get(key);
      let placement: Placement | undefined;
      let snap: ReturnType<Hub['snapshot']>;
      let snapshotFailure: RestoreFailure | undefined;
      try {
        snap = this.hub.snapshot(key);
      } catch (e) {
        snapshotFailure = this.restoreFailures.get(key) ?? {
          kind: 'session',
          key,
          sessionKey: key,
          code: 'corrupt_log',
          reason: e instanceof Error ? e.message : String(e),
          at: Date.now(),
        };
        this.recordRestoreFailure(snapshotFailure);
        snap = {
          sessionKey: key,
          seq: 0,
          harness: '',
          generation: 0,
          state: 'error',
          turn: null,
          partialText: '',
          queued: [],
          activeItems: [],
          plan: null,
          headline: null,
          pendingRequests: [],
          attention: { state: 'idle', reasons: [], since: 0, seq: 0 },
        };
      }
      try {
        placement = this.placementOf(key, snap.harness, row);
      } catch {
        placement = undefined;
      }
      const machine = placement?.machine ?? row?.machine ?? LOCAL_MACHINE;
      const kind = placement?.harness?.kind ?? row?.kind;
      const nativeId = placement?.nativeId ?? row?.observeNative ?? (placement?.harness?.instance ? row?.natives[placement.harness.instance] : undefined) ?? Object.values(row?.natives ?? {})[0];
      const strippedNativeId = nativeId !== undefined && nativeId.includes('/') ? nativeId.slice(nativeId.indexOf('/') + 1) : nativeId;

      // On-demand read of bound native file for gitBranch & any unknown launch fields (never stored; owners/hosts only per SI-3/PL-10).
      let nativeMeta: NativePast | undefined;
      let pastInfoNotYet = false;
      if (full && kind && strippedNativeId) {
        const read = await this.readPastInfo(machine, kind, strippedNativeId);
        if (read.ok) nativeMeta = read.value;
        else if (read.notYet) pastInfoNotYet = true;
      }

      const place = this.placeRecord(key);
      const launchRecord = buildHostedLaunchRecord({
        row,
        placement,
        place,
        launchEnvKeys: Object.keys(this.records.launchOf(key)?.env ?? {}).sort(),
        nativeMeta,
        pastInfoNotYet,
        owners,
        cwdFallback: this.laneInfo.get(key)?.cwd,
      });

      const now: SessionInfoNow = {};
      const curVersion = placement?.harness?.version ?? row?.start?.version;
      if (curVersion && curVersion !== launchRecord.harness.version) {
        now.harness = { version: curVersion };
      }
      if (placement?.model && placement.model !== launchRecord.model) now.model = placement.model;
      const curModelId = placement?.modelId ?? row?.modelId;
      if (curModelId && curModelId !== launchRecord.modelId) now.modelId = curModelId;
      if (placement?.effort && placement.effort !== launchRecord.effort) now.effort = placement.effort;
      const curRun = (() => {
        try {
          return this.sessionRun(key);
        } catch {
          return undefined;
        }
      })();
      if (curRun?.mode && launchRecord.mode !== 'unknown' && curRun.mode !== launchRecord.mode) now.mode = curRun.mode;
      const curPerm = row?.permissionMode;
      if (curPerm && curPerm !== launchRecord.permissionMode) now.permissionMode = curPerm;

      const localCwd = full && machine === LOCAL_MACHINE ? (this.laneInfo.get(key)?.cwd ?? placement?.cwd ?? row?.cwd) : undefined;
      const gitBranch = nativeMeta?.gitBranch ?? (localCwd ? readGitBranchSync(localCwd) : undefined) ?? 'unknown';
      const resumeCommand = resumeCommandFor(
        launchRecord.harness.kind,
        strippedNativeId,
        (k, id) => this.o.harnessRegistry?.get(k)?.resumeCommand?.(id) ?? this.o.resumeCommand?.(k, id),
      );
      const transcriptPath = nativeMeta?.transcriptPath ? shortenHome(nativeMeta.transcriptPath) : undefined;
      const restoreFailure = this.activeRestoreFailure(key) ?? snapshotFailure;
      const curState = restoreFailure ? 'error' : placement?.observed && row?.endedAt !== undefined && placement.running !== true ? 'ended' : snap.state;
      const resolvedState = resolveSessionState({
        state: curState,
        placement,
        pendingRequests: snap.pendingRequests.length,
        attention: snap.attention,
        endedAt: row?.endedAt,
        lastAt: row?.lastAt,
        ...(restoreFailure ? { restoreFailure } : {}),
      });

      const learnedHit = (() => {
        const k = placement?.harness?.kind ?? row?.kind;
        const mId = placement?.modelId ?? row?.modelId;
        if (!row?.context || !k || !mId) return false;
        const l = this.index.learnedContextWindow(machine, k, mId);
        return l !== undefined && row.context.used <= l.window;
      })();
      if (
        row?.context &&
        row.context.limit === undefined &&
        parseModelContextWindow(placement?.modelId ?? row?.modelId) === undefined &&
        parseModelContextWindow(placement?.model) === undefined &&
        !learnedHit &&
        (this.isCatalogStale(machine) || this.catalogWarmInFlight.has(machine))
      ) {
        // Await any in-flight startup/background warm-up, or warm/refresh the session's machine catalog with a cooldown.
        await this.warmCatalog(machine);
      }
      const context = this.resolveContextUsage(key, row, placement);

      const value: SessionInfoAnswer = {
        sessionKey: key,
        ...(strippedNativeId !== undefined ? { nativeId: strippedNativeId } : {}),
        machine,
        createdAt: row?.createdAt ?? 'unknown',
        lastAt: row?.lastAt ?? 'unknown',
        launch: launchRecord,
        ...(Object.keys(now).length ? { now } : {}),
        counts: row?.counts ?? { messages: 0, turns: 0, steps: 0, requests: 0, subagents: 0 },
        gitBranch,
        ...(placement?.running !== undefined ? { running: placement.running } : {}),
        ...(placement ? { placement } : {}),
        ...(context ? { context } : {}),
        resolvedState,
        ...(resumeCommand ? { resumeCommand } : {}),
        ...(transcriptPath ? { transcriptPath } : {}),
      };
      return { ok: true, value };
    }

    // Native earlier session: owner and host connections only (PL-10), never query any executor for unauthorized callers.
    if (!full) return refusal('not_allowed', 'native session info is only for the owner or a host connection', { reason: 'not_allowed' });
    const machine = q.machine;
    const machines = this.machines();
    const m = machines.find((x) => x.name === machine);
    if (machine !== LOCAL_MACHINE && !m) return refusal('machine_unknown', `no machine ${machine}`, { machine, machines: machines.map((x) => x.name) });
    if (machine !== LOCAL_MACHINE && m?.state === 'away') return refusal('away', `${machine} is offline`, { machine });

    const read = await this.readPastInfo(machine, q.kind, q.nativeId);
    if (!read.ok) {
      if (read.notYet) return refusal('not_yet', `${machine}'s executor is older: it has no past.info`, { machine, reason: 'not_yet' });
      return refusal(read.code, read.message, { machine, kind: q.kind, nativeId: q.nativeId });
    }
    const meta = read.value;
    const obsList = m?.observed;
    const obsHit = obsList?.find((o) => o.kind === q.kind && o.nativeId === q.nativeId);
    const running = obsHit ? true : obsList !== undefined ? false : undefined;
    const launchRecord = buildNativeLaunchRecord(machine, meta, obsHit !== undefined, obsHit?.tab);
    const resumeCommand = resumeCommandFor(
      meta.kind,
      meta.nativeId,
      (k, id) => this.o.harnessRegistry?.get(k)?.resumeCommand?.(id) ?? this.o.resumeCommand?.(k, id),
    );
    const transcriptPath = meta.transcriptPath ? shortenHome(meta.transcriptPath) : undefined;
    const nativeResolvedState =
      obsHit !== undefined
        ? resolveSessionState({
            state: obsHit.state === 'running' ? 'running' : obsHit.state === 'requires_action' ? 'requires_action' : 'idle',
            placement: { machine, self: machine === LOCAL_MACHINE, hosting: 'terminal', observed: true, running: true },
            pendingRequests: obsHit.state === 'requires_action' ? 1 : 0,
            lastAt: meta.lastAt,
          })
        : running === false
          ? { phase: 'ended' as const, reason: 'not_running', confirmedAt: meta.lastAt }
          : { phase: 'unknown' as const, reason: 'unconfirmed', confirmedAt: meta.lastAt };
    const value: SessionInfoAnswer = {
      nativeId: meta.nativeId,
      machine,
      createdAt: meta.createdAt ?? 'unknown',
      lastAt: meta.lastAt,
      launch: launchRecord,
      counts: 'unknown',
      gitBranch: meta.gitBranch ?? (machine === LOCAL_MACHINE && meta.cwd ? readGitBranchSync(meta.cwd) : undefined) ?? 'unknown',
      ...(running !== undefined ? { running } : {}),
      resolvedState: nativeResolvedState,
      ...(resumeCommand ? { resumeCommand } : {}),
      ...(transcriptPath ? { transcriptPath } : {}),
    };
    return { ok: true, value };
  }

  /**
   * Read one native session's metadata (PL-10, OV-8: 64 KiB head/tail bounds, never stored), on
   * `local` via `HarnessAdapter.pastInfo` or on a remote machine via `past.info.get`.
   */
  private async readPastInfo(machine: string, kind: string, nativeId: string): Promise<{ ok: true; value: NativePast } | { ok: false; code: string; message: string; notYet?: boolean }> {
    if (machine === LOCAL_MACHINE) {
      const seenAdapters = new Set<HarnessAdapter>();
      const tryAdapter = async (a: HarnessAdapter | undefined): Promise<NativePast | undefined> => {
        if (!a || seenAdapters.has(a) || typeof a.pastInfo !== 'function') return undefined;
        seenAdapters.add(a);
        return a.pastInfo(nativeId).catch(() => undefined);
      };
      if (this.o.harness) {
        const hit = await tryAdapter(this.o.harness);
        if (hit && hit.kind === kind) return { ok: true, value: hit };
      }
      for (const inst of Object.values(this.o.config.harnesses)) {
        if (inst.unavailable || (inst.kind !== 'module' && inst.kind !== kind) || this.runsElsewhere(inst.name)) continue;
        const a = this.declared(inst.name);
        const inner = a ? innerAdapter(a) : undefined;
        const hit = await tryAdapter(inner);
        if (hit && hit.kind === kind) return { ok: true, value: hit };
      }
      return { ok: false, code: 'not_found', message: `no ${kind} session ${nativeId} on ${machine}` };
    }
    const provider = this.modules.placementProvider();
    if (!provider?.query) return { ok: false, code: 'not_yet', message: `${machine} cannot be queried`, notYet: true };
    const m = this.machines().find((x) => x.name === machine);
    if (!m) return { ok: false, code: 'machine_unknown', message: `no machine ${machine}` };
    if (m.state === 'away') return { ok: false, code: 'machine_away', message: `${machine} is offline` };
    if (!(m.features ?? []).includes('past.info')) return { ok: false, code: 'not_yet', message: `${machine}'s executor has no past.info`, notYet: true };
    try {
      const v = (await provider.query(machine, 'past.info.get', { kind, nativeId })) as Record<string, unknown>;
      if (!v || typeof v.nativeId !== 'string' || typeof v.lastAt !== 'number') return { ok: false, code: 'not_found', message: `no ${kind} session ${nativeId} on ${machine}` };
      return { ok: true, value: v as unknown as NativePast };
    } catch (e) {
      const code = (e as { code?: string }).code ?? 'not_found';
      return { ok: false, code: code === 'unsupported' ? 'not_yet' : code, message: (e as Error).message, ...(code === 'unsupported' ? { notYet: true } : {}) };
    }
  }

  /**
   * Feature `session.close` (PL-11 with PL-9, docs/HOSTS.md §4.26): an archive done, the session's
   * herdr tab is closed (`close`, default true with `archived: true`), and the answer says how in
   * `close`; the archive never fails because of it: a session never created in a tab has no
   * `close`, one agents-io did not start (adopted, another hand's: `not_ours`) is `skipped`, a
   * refusal (busy, typed, herdr down, away, an older executor, a tab agents-io opened that it cannot
   * prove its own now: `unproven`) `refused` with its code and message. Only while the session is
   * archived now (a message may have put it back meanwhile).
   */
  async withArchiveClose<R extends Outcome>(r: R, key: string, archived: boolean, origin: Origin, o: { close?: boolean; force?: boolean }): Promise<R> {
    if (!r.ok || !archived || o.close === false || this.index.archivedAt(key) === undefined) return r;
    const place = this.placeRecord(key);
    // A session never started in a herdr tab: nothing to say (the answer is as before).
    if (!place?.pane || !parsePlacedInstance(place.instance)) return r;
    let close: SessionArchiveClose;
    {
      const c = await this.closeSession(key, { why: 'archive', ...(o.force ? { force: true } : {}) }, origin);
      if (c.ok) {
        const v = c.value as SessionCloseAnswer;
        close = { state: v.state, ...(v.pane ? { pane: v.pane } : {}) };
      } else {
        const reason = (c as { detail?: { reason?: unknown } }).detail?.reason;
        close = { state: c.code === 'unsupported' && (reason === 'headless' || reason === 'not_ours') ? 'skipped' : 'refused', code: c.code, message: c.message };
      }
    }
    return { ...r, value: { ...(r.value as object), close } };
  }

  /**
   * Feature `session.close` (docs/HOSTS.md §4.26, docs/design/session-placement §5.7; PL-9): end the
   * agent agents-io started in a herdr tab for `key` and close that tab, through the machine's
   * executor (`ModulePlacement.paneClose`), which proves the tab its own and refuses what it must.
   * Who may: as `archiveSession`. Never deletes anything: the session stays (and in `sessions.past`),
   * its next message starts the agent again with `--resume` in a new tab. Refusals: `not_found`,
   * `forbidden`, `unsupported` (`detail.reason`: `headless` | `not_ours` | `unproven` | `executor_too_old`),
   * `unreachable` (its machine is away: never queued), and the executor's (`session_busy`,
   * `input_pending`, `herdr_unavailable`, `close_failed`).
   */
  async closeSession(key: string, o: { force?: boolean; why?: 'close' | 'archive'; skipTokenRevoke?: boolean }, origin: Origin): Promise<Outcome> {
    if (this.stopped) return fail('stopped', 'daemon is stopping');
    if (typeof key !== 'string' || !key) return refusal('invalid_frame', 'sessionKey is empty');
    if (key.startsWith('run:')) return refusal('unsupported', `${key} is a task run's session; it runs in no herdr tab`, { sessionKey: key, reason: 'headless' });
    if (!this.isOurSession(key) || !this.sessionExists(key)) return refusal('not_found', `no session ${key}`, { sessionKey: key });
    const owners = this.ownerPrincipals();
    const principal = origin.principal?.id;
    if (!this.ownerOrHost(origin, owners) && (principal === undefined || this.sessionHolder(key, owners) !== principal))
      return refusal('forbidden', `closing ${key} is not allowed for ${principal ?? 'this caller'}: only the owner, a host, or the one principal that holds the session`, { sessionKey: key });
    const place = this.placeRecord(key);
    const placed = place?.pane ? parsePlacedInstance(place.instance) : undefined;
    if (!place || !placed) return refusal('unsupported', `${key} does not run in a herdr tab agents-io opened (it runs headless); nothing was closed`, { sessionKey: key, reason: 'headless' });
    const provider = this.modules.placementProvider();
    if (!provider?.paneClose) return refusal('unsupported', 'this daemon runs no executors; nothing was closed', { sessionKey: key, reason: 'executor_too_old' });
    try {
      const v = await provider.paneClose(placed.machine, key, place.instance, { why: o.why ?? 'close', by: principal ?? 'local', ...(o.force ? { force: true } : {}) });
      if (!o.skipTokenRevoke) {
        this.sessionTokens.revokeSession(key);
        this.revokeSessionRules(key, 'session:closed');
      }
      const state = v.state === 'closed' || v.state === 'not_running' || v.state === 'closing' ? v.state : 'pending';
      const pane = typeof v.pane === 'string' ? { mux: 'herdr', ...(typeof v.server === 'string' ? { server: v.server } : {}), id: v.pane } : undefined;
      return { ok: true, value: { sessionKey: key, state, ...(pane ? { pane } : {}) } satisfies SessionCloseAnswer };
    } catch (e) {
      const err = e as { code?: string; message?: string; detail?: Record<string, unknown> };
      const code = err.code === 'pane_unsupported' ? 'unsupported' : err.code === 'machine_away' || err.code === 'machine_unknown' ? 'unreachable' : (err.code ?? 'close_failed');
      return refusal(code, `${placed.machine}: ${err.message ?? 'refused'}`, { ...(err.detail ?? {}), sessionKey: key, machine: placed.machine });
    }
  }

  /** The `session.close` frame (LocalHost). */
  sessionClose(args: { sessionKey: string; force?: boolean }, origin: Origin): Promise<Outcome> {
    return this.closeSession(args.sessionKey, { why: 'close', ...(args.force ? { force: true } : {}) }, origin);
  }

  /**
   * Feature `session.adopt` (observe-only §15.2): adopt a hand-opened terminal agent on demand so
   * its transcript is projected (history first page, then live). Content crosses the executor link
   * only because someone asked (OV-8). Allowed for the owner or a host.
   */
  async adoptSession(args: SessionAdoptArgs, origin: Origin): Promise<Outcome> {
    if (this.stopped) return fail('stopped', 'daemon is stopping');
    if (!this.ownerOrHost(origin, this.ownerPrincipals())) {
      return refusal('forbidden', 'adopting a terminal agent is allowed only for the owner or a host');
    }
    const provider = this.modules.placementProvider();
    if (!provider?.adopt) {
      return refusal('unsupported', 'this daemon has no executor module that can adopt terminal agents');
    }
    // Defense-in-depth (EX-9): never adopt a harness-spawned subagent as a standalone observed session.
    const wantRef = typeof args.ref === 'string' && args.ref.length > 0 ? args.ref : undefined;
    const wantNative = typeof args.nativeId === 'string' && args.nativeId.length > 0 ? args.nativeId : undefined;
    if (wantRef || wantNative) {
      for (const m of this.machines()) {
        if (args.machine !== undefined && m.name !== args.machine) continue;
        for (const obs of m.observed ?? []) {
          for (const child of obs.children ?? []) {
            if ((wantNative && child.id === wantNative) || (wantRef && child.id === wantRef)) {
              return refusal('refused', `${child.id} is a subagent of ${child.parent}, not a standalone terminal agent`, { reason: 'subagent', parent: child.parent });
            }
          }
        }
      }
    }
    const by = origin.principal?.id ? `owner (${origin.principal.id})` : 'owner';
    return provider.adopt({ ...args, by });
  }

  /** The `session.adopt` frame (LocalHost). */
  sessionAdopt(args: SessionAdoptArgs, origin: Origin): Promise<Outcome> {
    return this.adoptSession(args, origin);
  }

  /**
   * The `session.history` frame (LocalHost, feature `session.history`, docs/HOSTS.md §4.31):
   * one backward page of durable events for a known session (`seq < before`, ascending, at most
   * `limit`, filtered by `tier`). Local clients / host connections only (same standing as `subscribe`).
   */
  sessionHistory(args: { sessionKey: string; before?: number; limit?: number; tier?: Tier }): Outcome {
    if (!this.isOurSession(args.sessionKey)) return refusal('not_found', `no such session: ${args.sessionKey}`);
    const page = historyPage(this.hub.log, args.sessionKey, {
      ...(args.before !== undefined ? { before: args.before } : {}),
      ...(args.limit !== undefined ? { limit: args.limit } : {}),
      ...(args.tier !== undefined ? { tier: args.tier } : {}),
      external: false,
    });
    const value: SessionHistoryAnswer = { sessionKey: args.sessionKey, events: page.events, ...(page.from !== undefined ? { from: page.from } : {}), more: page.more };
    return { ok: true, value };
  }

  /**
   * Feature `session.files` (SI-4, PL-6): folded file changes and reads for a hosted session
   * (or a single turn when `opts.turnId` is given, feature `session.item.diff`, SI-9).
   * Readers gated like `full` tier: owner, host, console, or the session's sole holder plugin;
   * backend keys receive `forbidden`.
   */
  sessionFilesQuery(sessionKey: string, origin: Origin, opts?: { turnId?: string }): Outcome {
    if (this.stopped) return fail('stopped', 'daemon is stopping');
    if (origin.principal?.id.startsWith('backend:') || (origin as { kind?: string }).kind === 'backend') {
      return refusal('forbidden', 'backend keys cannot call session.files', { reason: 'backend_key' });
    }
    if (!this.isOurSession(sessionKey) || !this.sessionExists(sessionKey)) {
      return refusal('not_found', `no session ${sessionKey}`, { sessionKey });
    }
    const owners = this.ownerPrincipals();
    const full = origin.kind !== 'peer' && this.ownerOrHost(origin, owners);
    const principal = origin.principal?.id;
    if (!full && (principal === undefined || this.sessionHolder(sessionKey, owners) !== principal)) {
      return refusal('forbidden', `reading ${sessionKey} is not allowed for ${principal ?? 'this caller'}`, { sessionKey, reason: 'not_holder' });
    }
    const extraDirs = this.sessionExtraDirs(sessionKey);
    const placement = this.placement(sessionKey);
    const row = this.index.get(sessionKey);
    const cwd = this.sessionCwd(sessionKey, placement, row);
    const turnId = opts?.turnId;
    const needsFold = turnId !== undefined || (!full && Boolean(this.hub.log.hasChecked?.(sessionKey)));
    if (needsFold) {
      const all = this.hub.log.read(sessionKey, 0);
      const w = !full && this.hub.log.hasChecked?.(sessionKey) ? withholding(all) : undefined;
      if (turnId !== undefined || (w && !w.none)) {
        return {
          ok: true,
          value: foldEventsToSessionFiles(all, {
            initialCwd: (all.length > 0 && all[0]!.seq > 1 ? cwd : undefined) ?? this.indexTables(sessionKey).cwd,
            allowOutside: full,
            extraDirs,
            ...(turnId !== undefined ? { turnId } : {}),
            ...(w && !w.none ? { allow: (e) => w.of(e) === undefined } : {}),
          }),
        };
      }
    }
    return { ok: true, value: this.index.files(sessionKey, { allowOutside: full, extraDirs, cwd }) };
  }

  /** Extra directories declared for a session's harness instance/profile (never arbitrary cwdRoots). */
  protected sessionExtraDirs(sessionKey: string): string[] {
    const placement = this.placement(sessionKey);
    const instName = placement?.harness?.instance ?? this.placeRecord(sessionKey)?.instance ?? this.laneInfo.get(sessionKey)?.agent.harness;
    const inst = instName ? this.o.config.harnesses[instName] : undefined;
    const out = new Set<string>();
    const addFrom = (obj: unknown) => {
      if (!obj || typeof obj !== 'object') return;
      const dirs = (obj as { additionalDirectories?: unknown }).additionalDirectories;
      if (!Array.isArray(dirs)) return;
      for (const d of dirs) if (typeof d === 'string' && d.trim()) out.add(d.trim());
    };
    if (inst) {
      addFrom(inst.launch);
      const profiles = (inst.launch as { profiles?: Record<string, unknown> } | undefined)?.profiles;
      const row = this.index.get(sessionKey);
      const agentName = this.laneInfo.get(sessionKey)?.agent.name ?? row?.agent;
      const profileName =
        this.laneInfo.get(sessionKey)?.agent.profile ??
        (agentName ? this.o.config.agents[agentName]?.profile : undefined);
      if (profiles && profileName && profiles[profileName]) addFrom(profiles[profileName]);
    }
    return [...out];
  }

  /**
   * Resolve a session's working directory on the machine where it runs, for file/git/diff queries.
   * For a session placed on another machine or an observed terminal session, `laneInfo` holds only
   * the host-side lane default, never the session's directory on its machine — prefer the placement
   * record's explicit `cwd` (preserving unshortened remote paths), then `placement.cwd`, then `row.cwd`.
   */
  protected sessionCwd(
    sessionKey: string,
    placement: Placement | undefined,
    row: IndexRow | undefined,
  ): string | undefined {
    const place = this.placeRecord(sessionKey);
    const machine = placement?.machine ?? place?.machine ?? row?.machine ?? LOCAL_MACHINE;
    if (machine !== LOCAL_MACHINE || placement?.observed === true) {
      return (place && place.machine === machine ? place.cwd : undefined) ?? placement?.cwd ?? row?.cwd;
    }
    return this.laneInfo.get(sessionKey)?.cwd ?? place?.cwd ?? placement?.cwd ?? row?.cwd ?? this.indexTables(sessionKey).cwd;
  }

  /** Common `full`-tier authorization and session placement lookup for diff / git / fs queries. */
  protected authorizeFullSession(
    sessionKey: string,
    origin: Origin,
    opName: string,
  ):
    | { ok: false; outcome: Outcome }
    | {
        ok: true;
        full: boolean;
        machine: string;
        kind?: string;
        instance?: string;
        nativeId?: string;
        cwd?: string;
        extraDirs: string[];
      } {
    if (this.stopped) return { ok: false, outcome: fail('stopped', 'daemon is stopping') };
    if (origin.principal?.id.startsWith('backend:') || (origin as { kind?: string }).kind === 'backend') {
      return { ok: false, outcome: refusal('forbidden', `backend keys cannot call ${opName}`, { reason: 'backend_key' }) };
    }
    if (!this.isOurSession(sessionKey) || !this.sessionExists(sessionKey)) {
      return { ok: false, outcome: refusal('not_found', `no session ${sessionKey}`, { sessionKey }) };
    }
    const owners = this.ownerPrincipals();
    const full = origin.kind !== 'peer' && this.ownerOrHost(origin, owners);
    const principal = origin.principal?.id;
    if (!full && (principal === undefined || this.sessionHolder(sessionKey, owners) !== principal)) {
      return { ok: false, outcome: refusal('forbidden', `reading ${sessionKey} is not allowed for ${principal ?? 'this caller'}`, { sessionKey, reason: 'not_holder' }) };
    }
    const row = this.index.get(sessionKey);
    const placement = this.placement(sessionKey);
    const machine = placement?.machine ?? row?.machine ?? LOCAL_MACHINE;
    const kind = placement?.harness?.kind ?? row?.kind;
    const instance = placement?.harness?.instance ?? this.placeRecord(sessionKey)?.instance;
    const rawNative =
      placement?.nativeId ??
      row?.observeNative ??
      (instance ? row?.natives[instance] : undefined) ??
      Object.values(row?.natives ?? {})[0];
    const nativeId = rawNative !== undefined && rawNative.includes('/') ? rawNative.slice(rawNative.indexOf('/') + 1) : rawNative;
    const cwd = this.sessionCwd(sessionKey, placement, row);
    const extraDirs = this.sessionExtraDirs(sessionKey);
    return { ok: true, full, machine, kind, instance, nativeId, cwd, extraDirs };
  }

  /**
   * Feature `session.item.diff` (SI-9): structured hunks of one completed `file_change` item,
   * read on demand (never pushed in the event stream).
   */
  async sessionItemDiffQuery(q: SessionItemDiffQuery, origin: Origin): Promise<Outcome> {
    const auth = this.authorizeFullSession(q.sessionKey, origin, 'session.item.diff');
    if (!auth.ok) return auth.outcome;
    const all = this.hub.log.read(q.sessionKey, 0);
    const w = !auth.full && this.hub.log.hasChecked?.(q.sessionKey) ? withholding(all) : undefined;
    const allowSecrets = auth.full && auth.machine === LOCAL_MACHINE;
    const allowOutside = auth.full;
    const stored = this.index.getItemDiff(q.sessionKey, q.itemId);

    const answer = await resolveSessionItemDiff({
      sessionKey: q.sessionKey,
      itemId: q.itemId,
      filterPath: q.path,
      cursor: q.cursor,
      maxLines: q.maxLines,
      maxBytes: q.maxBytes,
      cwd: auth.cwd,
      extraDirs: auth.extraDirs,
      allowSecrets,
      allowOutside,
      stored,
      evicted: this.index.hasEvictedItemDiffs(q.sessionKey),
      logFloor: this.hub.log.floor?.(q.sessionKey) ?? 0,
      logEvents: all,
      ...(w && !w.none ? { allowEvent: (e: SessionEvent) => w.of(e) === undefined } : {}),
      readRemoteOrNative: async () => {
        const provider = this.modules.placementProvider();
        const tryExecutor = async (): Promise<
          | { ok: true; direct: ReturnType<typeof sanitizeItemDiffAnswer> }
          | { ok: false; reason: 'machine_away' | 'unsupported' | 'not_found' }
          | undefined
        > => {
          if (!provider?.query) return undefined;
          const m = this.machines().find((x) => x.name === auth.machine);
          if (!m) return auth.machine === LOCAL_MACHINE ? undefined : { ok: false, reason: 'not_found' };
          if (m.state === 'away') return { ok: false, reason: 'machine_away' };
          try {
            const raw = await provider.query(auth.machine, 'session.item.diff', {
              sessionKey: q.sessionKey,
              ...(auth.instance ? { instance: auth.instance } : {}),
              ...(auth.kind ? { kind: auth.kind } : {}),
              ...(auth.nativeId ? { nativeId: auth.nativeId } : {}),
              ...(auth.cwd ? { cwd: auth.cwd } : {}),
              ...(auth.extraDirs.length ? { extraDirs: auth.extraDirs } : {}),
              ...(allowOutside ? { allowOutside: true } : {}),
              itemId: q.itemId,
              ...(q.path ? { path: q.path } : {}),
              ...(q.cursor ? { cursor: q.cursor } : {}),
              ...(q.maxLines !== undefined ? { maxLines: q.maxLines } : {}),
              ...(q.maxBytes !== undefined ? { maxBytes: q.maxBytes } : {}),
            });
            return {
              ok: true,
              direct: sanitizeItemDiffAnswer(raw, {
                sessionKey: q.sessionKey,
                itemId: q.itemId,
                cwd: auth.cwd,
                extraDirs: auth.extraDirs,
                filterPath: q.path,
                allowSecrets: false,
                allowOutside,
                maxLines: q.maxLines,
                maxBytes: q.maxBytes,
              }),
            };
          } catch (err) {
            const code = (err as { code?: string }).code;
            if (code === 'machine_away' || code === 'unreachable') return { ok: false, reason: 'machine_away' };
            if (code === 'unsupported') return { ok: false, reason: 'unsupported' };
            if (code === 'machine_unknown' && auth.machine === LOCAL_MACHINE) return undefined;
            return { ok: false, reason: 'not_found' };
          }
        };

        if (auth.machine === LOCAL_MACHINE && auth.kind && auth.nativeId) {
          const hit = await this.readLocalAdapterItemDiff(auth.kind, auth.nativeId, { itemId: q.itemId, path: q.path, cwd: auth.cwd });
          if (hit && hit.found) return { ok: true, source: 'transcript', result: hit };
        }
        const execHit = await tryExecutor();
        if (execHit) return execHit;
        return { ok: false, reason: 'not_found' };
      },
    });
    return { ok: true, value: answer };
  }

  /**
   * Feature `session.item.diff` (SI-9): recorded session changes to one file across the whole
   * session or a single turn (from session record, not live disk).
   */
  async sessionDiffFileQuery(q: SessionDiffFileQuery, origin: Origin): Promise<Outcome> {
    const auth = this.authorizeFullSession(q.sessionKey, origin, 'session.diff.file');
    if (!auth.ok) return auth.outcome;
    const all = this.hub.log.read(q.sessionKey, 0);
    const w = !auth.full && this.hub.log.hasChecked?.(q.sessionKey) ? withholding(all) : undefined;
    const allowSecrets = auth.full && auth.machine === LOCAL_MACHINE;
    const allowOutside = auth.full;
    const storedList = this.index.listItemDiffs(q.sessionKey, q.turnId);

    const res = await resolveSessionDiffFile({
      sessionKey: q.sessionKey,
      path: q.path,
      turnId: q.turnId,
      cursor: q.cursor,
      maxLines: q.maxLines,
      maxBytes: q.maxBytes,
      cwd: auth.cwd,
      extraDirs: auth.extraDirs,
      allowSecrets,
      allowOutside,
      storedList,
      evicted: this.index.hasEvictedItemDiffs(q.sessionKey),
      logEvents: all,
      ...(w && !w.none ? { allowEvent: (e: SessionEvent) => w.of(e) === undefined } : {}),
      readRemoteOrNative: async () => {
        if (auth.machine === LOCAL_MACHINE && auth.kind && auth.nativeId) {
          const hit = await this.readLocalAdapterItemDiff(auth.kind, auth.nativeId, { path: q.path, cwd: auth.cwd });
          if (hit && hit.found) return { ok: true, result: hit };
        }
        const provider = this.modules.placementProvider();
        if (!provider?.query) return { ok: false, reason: 'not_found' };
        const m = this.machines().find((x) => x.name === auth.machine);
        if (!m) return { ok: false, reason: 'not_found' };
        if (m.state === 'away') return { ok: false, reason: 'machine_away' };
        try {
          const raw = await provider.query(auth.machine, 'session.diff.file', {
            sessionKey: q.sessionKey,
            ...(auth.instance ? { instance: auth.instance } : {}),
            ...(auth.kind ? { kind: auth.kind } : {}),
            ...(auth.nativeId ? { nativeId: auth.nativeId } : {}),
            ...(auth.cwd ? { cwd: auth.cwd } : {}),
            ...(auth.extraDirs.length ? { extraDirs: auth.extraDirs } : {}),
            ...(allowOutside ? { allowOutside: true } : {}),
            path: q.path,
            ...(q.turnId ? { turnId: q.turnId } : {}),
            ...(q.cursor ? { cursor: q.cursor } : {}),
            ...(q.maxLines !== undefined ? { maxLines: q.maxLines } : {}),
            ...(q.maxBytes !== undefined ? { maxBytes: q.maxBytes } : {}),
          });
          return {
            ok: true,
            direct: sanitizeDiffFileAnswer(raw, {
              sessionKey: q.sessionKey,
              path: q.path,
              turnId: q.turnId,
              cwd: auth.cwd,
              extraDirs: auth.extraDirs,
              allowSecrets: false,
              allowOutside,
              maxLines: q.maxLines,
              maxBytes: q.maxBytes,
            }),
          };
        } catch (err) {
          const code = (err as { code?: string }).code;
          if (code === 'machine_away' || code === 'unreachable') return { ok: false, reason: 'machine_away' };
          if (code === 'unsupported') return { ok: false, reason: 'unsupported' };
          return { ok: false, reason: 'not_found' };
        }
      },
    });
    if ('outsideScope' in res) {
      return refusal('outside_scope', `path ${q.path} is outside the session working directory and extra directories`, {
        sessionKey: q.sessionKey,
        path: q.path,
      });
    }
    if ('remoteError' in res) {
      return res.remoteError === 'machine_away'
        ? refusal('away', `${auth.machine} is offline`, { sessionKey: q.sessionKey, machine: auth.machine })
        : refusal('unsupported', `${auth.machine}'s executor does not support session.diff.file`, { sessionKey: q.sessionKey, machine: auth.machine });
    }
    return { ok: true, value: res };
  }

  private async readLocalAdapterItemDiff(
    kind: string,
    nativeId: string,
    q: { itemId?: string; path?: string; cwd?: string },
  ) {
    const seen = new Set<HarnessAdapter>();
    const tryAdapter = async (a: HarnessAdapter | undefined) => {
      if (!a || seen.has(a) || typeof a.readItemDiff !== 'function') return undefined;
      seen.add(a);
      return a.readItemDiff(nativeId, q).catch(() => undefined);
    };
    if (this.o.harness) {
      const hit = await tryAdapter(this.o.harness);
      if (hit && hit.found) return hit;
    }
    for (const inst of Object.values(this.o.config.harnesses)) {
      if (inst.unavailable || (inst.kind !== 'module' && inst.kind !== kind) || this.runsElsewhere(inst.name)) continue;
      const a = this.declared(inst.name);
      const inner = a ? innerAdapter(a) : undefined;
      const hit = await tryAdapter(inner);
      if (hit && hit.found) return hit;
    }
    return undefined;
  }

  private turnNoticeThresholdMs(): number {
    return this.o.config.waits?.turnNoticeAfterMs ?? DEFAULT_WAITS.turnNoticeAfterMs ?? 0;
  }

  /** Resolve whether `sessionKey` is a subagent/side-chain and, if known, its direct parent sessionKey (harness-agnostic). */
  private resolveSubagentParentSession(sessionKey: string): { found: boolean; parentSessionKey?: string } {
    const row = this.index.get(sessionKey);
    const placement = this.placement(sessionKey);
    const subagentParents = this.dispatches.subagentParents();
    let rawParent: string | undefined = subagentParents.get(sessionKey) ?? row?.observe?.parent;
    let isSub = rawParent !== undefined || sessionKey.startsWith('subagent:') || row?.observe?.sessionKind === 'subagent';
    let machineParentKey: string | undefined;

    if (!rawParent) {
      const ids = new Set<string>([sessionKey]);
      const addNative = (v: string | undefined) => {
        if (!v) return;
        ids.add(v);
        const slash = v.indexOf('/');
        if (slash >= 0 && slash + 1 < v.length) ids.add(v.slice(slash + 1));
      };
      addNative(placement?.nativeId);
      addNative(row?.observeNative);
      for (const v of Object.values(row?.natives ?? {})) addNative(v);
      for (const m of this.machines()) {
        for (const obs of m.observed ?? []) {
          for (const child of obs.children ?? []) {
            if (ids.has(child.id)) {
              isSub = true;
              rawParent = child.parent;
              if (obs.sessionKey && obs.sessionKey !== sessionKey) {
                machineParentKey = obs.sessionKey;
              }
              break;
            }
          }
          if (rawParent !== undefined) break;
        }
        if (rawParent !== undefined) break;
      }
    }

    if (!isSub) return { found: false };
    if (machineParentKey) return { found: true, parentSessionKey: machineParentKey };
    if (!rawParent) return { found: true };

    if (
      rawParent !== sessionKey &&
      (this.sessionExists(rawParent) || this.knownListenTarget(rawParent) || this.providedOf(rawParent) !== undefined)
    ) {
      return { found: true, parentSessionKey: rawParent };
    }

    // Resolve parent native ID to a tracked sessionKey on observed machines or in SessionIndex.
    // Match both exact `<machineId>/<nativeId>` and bare `<nativeId>`, preferring the child's machine.
    const bareOf = (v: string): string => {
      const slash = v.indexOf('/');
      return slash >= 0 && slash + 1 < v.length ? v.slice(slash + 1) : v;
    };
    const rawParentBare = bareOf(rawParent);
    const nativeMatches = (v: string | undefined): boolean =>
      v !== undefined && (v === rawParent || bareOf(v) === rawParentBare);
    const childMachine = placement?.machine;

    let fallbackObservedKey: string | undefined;
    for (const m of this.machines()) {
      for (const obs of m.observed ?? []) {
        if (nativeMatches(obs.nativeId) && obs.sessionKey && obs.sessionKey !== sessionKey) {
          if (!childMachine || m.name === childMachine) {
            return { found: true, parentSessionKey: obs.sessionKey };
          }
          fallbackObservedKey ??= obs.sessionKey;
        }
      }
    }
    if (fallbackObservedKey) return { found: true, parentSessionKey: fallbackObservedKey };

    let fallbackIndexKey: string | undefined;
    for (const candidateKey of this.hub.log.sessions()) {
      if (candidateKey === sessionKey) continue;
      const candidate = this.index.get(candidateKey);
      if (!candidate) continue;
      if (nativeMatches(candidate.observeNative) || Object.values(candidate.natives).some((v) => nativeMatches(v))) {
        const candMachine = this.placement(candidateKey)?.machine;
        if (!childMachine || candMachine === childMachine) {
          return { found: true, parentSessionKey: candidate.sessionKey };
        }
        fallbackIndexKey ??= candidate.sessionKey;
      }
    }
    if (fallbackIndexKey) return { found: true, parentSessionKey: fallbackIndexKey };
    return { found: true };
  }

  /** Connection-scoped live blocking callers currently waiting on a session (e.g. `aio new`, `aio input --wait`). */
  private readonly callerWaiters = new Map<string, Map<symbol, { isOwner: boolean }>>();

  private isOwnerPersonOrigin(origin: Origin | undefined, owners: readonly string[]): boolean {
    if (!origin || origin.kind !== 'human' || !origin.principal) return false;
    return owners.includes(origin.principal.id) || origin.principal.labels.includes('owner');
  }

  canCallerWait(sessionKey: string, origin: Origin): boolean {
    if (origin.kind === 'peer') return false;
    if (origin.principal?.id.startsWith('backend:')) return false;
    const owners = this.ownerPrincipals();
    if (this.ownerOrHost(origin, owners)) return true;
    const caller = origin.principal?.id;
    if (caller === undefined) return false;
    const holder = this.sessionHolder(sessionKey, owners);
    if (holder !== undefined) return holder === caller;
    const creator = this.placeRecord(sessionKey)?.creator;
    return creator !== undefined && creator === caller;
  }

  isCallerWaiting(sessionKey: string): boolean {
    const map = this.callerWaiters.get(sessionKey);
    return map !== undefined && map.size > 0;
  }

  /**
   * Whether a live non-owner waiter is waiting on `sessionKey`:
   * - a live non-owner blocking caller (`callerWaits: true` from a non-owner principal or system/client/host caller), or
   * - an active durable `Wait` whose waiter is another session (`{ session }` != `sessionKey`) or a non-owner person/client.
   * The owner's own waiting (whether a durable owner `Wait` or a blocking owner CLI/console call) does not count.
   */
  hasNonOwnerWaiter(sessionKey: string): boolean {
    const liveCallers = this.callerWaiters.get(sessionKey);
    if (liveCallers) {
      for (const entry of liveCallers.values()) {
        if (!entry.isOwner) return true;
      }
    }
    const owners = new Set(this.ownerPrincipals());
    const activeWaits = this.waits.dispatcher.registry.list({ child: sessionKey, state: 'active' });
    for (const w of activeWaits) {
      if ('session' in w.waiter) {
        if (w.waiter.session !== sessionKey) return true;
      } else if (!owners.has(w.waiter.person)) {
        return true;
      }
    }
    return false;
  }

  addCallerWaiter(sessionKey: string, token: symbol, origin?: Origin): void {
    let map = this.callerWaiters.get(sessionKey);
    const wasEmpty = !map || map.size === 0;
    if (!map) {
      map = new Map();
      this.callerWaiters.set(sessionKey, map);
    }
    const isOwner = this.isOwnerPersonOrigin(origin, this.ownerPrincipals());
    map.set(token, { isOwner });
    if (wasEmpty) {
      void this.lanes.get(sessionKey)?.rearmPendingRequests().catch(() => undefined);
    }
  }

  removeCallerWaiter(sessionKey: string, token: symbol): void {
    const map = this.callerWaiters.get(sessionKey);
    if (!map || !map.delete(token)) return;
    if (map.size === 0) {
      this.callerWaiters.delete(sessionKey);
      void this.lanes.get(sessionKey)?.rearmPendingRequests().catch(() => undefined);
    }
  }

  /**
   * Resolve the direct upstream addressee of a session notice (docs/design/notice-addressee/README.md §3.1):
   * 1) Active Wait on `sessionKey` (session waiter -> agent; owner person waiter -> owner)
   * 1b) Live waiting caller connected to `sessionKey` -> `none` (`reason: 'caller_waiting'`)
   * 2) Harness-spawned subagent / side-chain parent (never falls through to owner)
   * 3) Durable DispatchStore records (respects orphaned state; never resurrects stopped owner waits)
   * 4) Hosted session starter (merely-followed observed sessions have no upstream -> `none`)
   */
  resolveSessionUpstream(sessionKey: string, opts?: { ignoreCallerWaiting?: boolean }): IoNoticeUpstream {
    const owners = new Set(this.ownerPrincipals());

    // 1. Active waits
    const activeWaits = this.waits.dispatcher.registry.list({ child: sessionKey, state: 'active' });
    for (const w of activeWaits) {
      if ('session' in w.waiter && w.waiter.session !== sessionKey) {
        return { kind: 'agent', sessionKey: w.waiter.session, basis: 'wait' };
      }
    }
    for (const w of activeWaits) {
      if ('person' in w.waiter && owners.has(w.waiter.person)) {
        return { kind: 'owner', principal: w.waiter.person, basis: 'wait' };
      }
    }

    // 1b. Live blocking CLI caller attached to this session: notices go to that caller only.
    if (opts?.ignoreCallerWaiting !== true && this.isCallerWaiting(sessionKey)) {
      return { kind: 'none', reason: 'caller_waiting' };
    }

    // 2. Subagent / side-chain parent (generic signal; never falls through to owner)
    const sub = this.resolveSubagentParentSession(sessionKey);
    if (sub.found) {
      if (sub.parentSessionKey) {
        return { kind: 'agent', sessionKey: sub.parentSessionKey, basis: 'subagent_parent' };
      }
      return { kind: 'none', reason: 'untracked_parent' };
    }

    // 3. Durable dispatch records (excluding `kind === 'request'`, which is an ask/review turn)
    const isWaitAlive = (waitId: string) => {
      const w = this.waits.dispatcher.registry.get(waitId);
      return w !== undefined && w.state === 'active';
    };
    const isSessionEnded = (key: string) =>
      this.index.get(key)?.endedAt !== undefined || (key.startsWith('run:') && !this.lanes.has(key));
    const dispatches = this.dispatches.list(
      { of: sessionKey, limit: 20 },
      isWaitAlive,
      isSessionEnded,
      (d) => d.kind !== 'request',
    );
    const chosen = dispatches.find((d) => d.state === 'active' || d.state === 'orphaned') ?? dispatches[0];
    if (chosen) {
      if (chosen.orphaned || chosen.state === 'orphaned') {
        return { kind: 'none', reason: 'orphaned' };
      }
      if (chosen.by.sessionKey && chosen.by.sessionKey !== sessionKey) {
        return { kind: 'agent', sessionKey: chosen.by.sessionKey, basis: 'dispatch' };
      }
      if (chosen.waiter && 'session' in chosen.waiter && chosen.waiter.session !== sessionKey) {
        return { kind: 'agent', sessionKey: chosen.waiter.session, basis: 'dispatch' };
      }
      if (chosen.waiter && 'person' in chosen.waiter) {
        return owners.has(chosen.waiter.person)
          ? { kind: 'owner', principal: chosen.waiter.person, basis: 'dispatch' }
          : { kind: 'none', reason: 'non_owner_starter' };
      }
      if (chosen.by.principal) {
        return owners.has(chosen.by.principal)
          ? { kind: 'owner', principal: chosen.by.principal, basis: 'dispatch' }
          : { kind: 'none', reason: 'non_owner_starter' };
      }
    }

    // 4. Hosted starter vs merely-followed observed session (`observe.origin !== 'pane'`)
    if (this.isObservedSession(sessionKey) || sessionKey.startsWith('observe:')) {
      return { kind: 'none', reason: 'no_upstream' };
    }
    if (sessionKey.startsWith('run:')) {
      return { kind: 'none', reason: 'no_upstream' };
    }
    const creator = this.placeRecord(sessionKey)?.creator;
    if (creator !== undefined) {
      return owners.has(creator)
        ? { kind: 'owner', principal: creator, basis: 'starter' }
        : { kind: 'none', reason: 'non_owner_starter' };
    }
    if (this.moduleSessionIsolated.get(sessionKey) === true || this.isSharedListenSession(sessionKey)) {
      return { kind: 'none', reason: 'non_owner_starter' };
    }
    const holder = this.sessionHolder(sessionKey, [...owners]);
    if (holder !== undefined && !owners.has(holder)) {
      return { kind: 'none', reason: 'non_owner_starter' };
    }
    return { kind: 'owner', basis: 'starter' };
  }

  private hasActiveWaitCovering(sessionKey: string, seq: number, event: 'needs_you' | 'finished'): boolean {
    const owners = new Set(this.ownerPrincipals());
    const activeWaits = this.waits.dispatcher.registry.list({ child: sessionKey, state: 'active' });
    for (const w of activeWaits) {
      if (w.cursor >= seq) continue;
      // WaitDispatcher delivers `session_ended` (`final: true`) to EVERY active wait regardless of `w.events`.
      if (event !== 'finished' && !w.events.includes(event)) continue;
      if ('session' in w.waiter) {
        if (
          w.waiter.session !== sessionKey &&
          ((this.isOurSession(w.waiter.session) && this.sessionExists(w.waiter.session)) ||
            this.knownListenTarget(w.waiter.session) ||
            this.providedOf(w.waiter.session) !== undefined)
        ) {
          return true;
        }
      } else if (owners.has(w.waiter.person)) {
        return true;
      }
    }
    return false;
  }

  /**
   * Plan and dispatch a session notice through IO Rules once:
   * - Owner inbox (`wait_notices`) ONLY when `plan.inbox` is true (direct owner upstream or explicit inbox rule)
   * - Channel steps via `FeedDeliverer` (with `syntheticNoInbox` when `!plan.inbox`)
   * - Agent observe / upstream steps via `ListenManager` (`enqueueRuleItem`)
   */
  private dispatchSessionNotice(args: {
    eventId: string;
    category: FeedDeliveryCategory;
    code: string;
    sessionKey: string;
    text: string;
    ts?: number;
    durationMs?: number;
    critical?: boolean;
    upstream?: IoNoticeUpstream;
    /** A turn's notice: why it ended (`turn.completed.end`, feature `turn.end`), carried on the feed row's block. */
    end?: TurnEnd;
  }): void {
    if (this.stopped) return;
    const planned = this.ioRuleEngine.planNotice({
      category: args.category,
      sessionKey: args.sessionKey,
      noticeCode: args.code,
      ...(args.critical !== undefined ? { critical: args.critical } : {}),
      ...(args.durationMs !== undefined ? { durationMs: args.durationMs } : {}),
      ...(args.upstream !== undefined ? { upstream: args.upstream } : {}),
    });

    const owners = this.ownerPrincipals();
    const target = Gateway.truncateHeadUtf16(args.sessionKey, 512);
    const ts = args.ts ?? Date.now();
    const shouldWriteInbox = planned.plan.inbox && owners.length > 0;
    const ruleIds = planned.matched.map((m) => m.ruleId);
    const destinations: IoItemDestination[] = [];
    const nobodyReason = planned.upstream.kind === 'none' ? planned.upstream.reason : 'no_addressee';

    if (shouldWriteInbox) {
      if (args.durationMs !== undefined) {
        this.pendingTurnNoticeDuration.set(args.eventId, args.durationMs);
      }
      this.pendingNoticeUpstream.set(args.eventId, planned.upstream);
      try {
        // `waits.onNotice` records exact `(person, seq)` inbox outcomes synchronously for every owner.
        this.waits.addOwnerNotice(
          args.eventId,
          {
            code: args.code,
            text: args.text,
            target,
            ...(args.end ? { end: args.end } : {}),
          },
          args.sessionKey,
        );
      } finally {
        this.pendingTurnNoticeDuration.delete(args.eventId);
        this.pendingNoticeUpstream.delete(args.eventId);
      }
      // Merge deciding rule IDs and upstream metadata (real channel receipts are live-enriched from `feed_deliveries`).
      this.ioItems.recordOutcome({
        id: `out:${args.eventId}`,
        kind: 'notice',
        at: ts,
        code: args.code,
        sessionKey: args.sessionKey,
        eventId: args.eventId,
        summary: args.text,
        from: { sessionKey: args.sessionKey },
        rules: ruleIds,
        destinations: [],
        upstream: planned.upstream,
        nobodyReason,
      });
      return;
    }

    if (planned.channelSteps.length > 0) {
      const synthetic: WaitNotice = {
        seq: 0,
        at: ts,
        wait: null,
        source: 'notice',
        eventId: args.eventId,
        event: 'notice',
        child: args.sessionKey,
        final: false,
        read: false,
        block: {
          event: 'notice',
          code: args.code,
          text: args.text,
          target,
        },
      };
      this.feedDeliverer.onOwnerNotice(synthetic, {
        ...(args.durationMs !== undefined ? { durationMs: args.durationMs } : {}),
        syntheticNoInbox: true,
      });
    }

    if (planned.plan.agentObserveSteps.length > 0) {
      const agentOutcomes = this.ioRuleEngine.dispatchAgentObserveForNotice({
        eventId: args.eventId,
        category: args.category,
        sessionKey: args.sessionKey,
        noticeCode: args.code,
        text: args.text,
        ...(args.durationMs !== undefined ? { durationMs: args.durationMs } : {}),
        upstream: planned.upstream,
        plannedSteps: planned.plan.agentObserveSteps,
      });
      for (const ao of agentOutcomes) {
        destinations.push({
          kind: 'agent',
          sessionKey: ao.sessionKey,
          mode: 'observe',
          outcome: ao.outcome,
          ...(ao.reason !== undefined ? { reason: ao.reason } : {}),
        });
      }
    }

    this.ioItems.recordOutcome({
      id: `out:${args.eventId}`,
      kind: 'notice',
      at: ts,
      code: args.code,
      sessionKey: args.sessionKey,
      eventId: args.eventId,
      summary: args.text,
      from: { sessionKey: args.sessionKey },
      rules: ruleIds,
      destinations,
      upstream: planned.upstream,
      nobodyReason,
    });
  }

  /** True when `sessionKey` is a task run, durable subagent child, or matches a harness-spawned subagent signal. */
  private isSubagentSession(sessionKey: string): boolean {
    if (sessionKey.startsWith('run:') || sessionKey.startsWith('subagent:')) return true;
    return this.resolveSubagentParentSession(sessionKey).found;
  }

  /** Replace lone UTF-16 surrogates with U+FFFD (target-agnostic equivalent of String.prototype.toWellFormed). */
  private static toWellFormedUtf16(raw: string): string {
    let out = '';
    for (let i = 0; i < raw.length; i++) {
      const cu = raw.charCodeAt(i);
      if (cu >= 0xd800 && cu <= 0xdbff) {
        const next = i + 1 < raw.length ? raw.charCodeAt(i + 1) : 0;
        if (next >= 0xdc00 && next <= 0xdfff) {
          out += raw[i]! + raw[i + 1]!;
          i += 1;
        } else {
          out += '\uFFFD';
        }
      } else if (cu >= 0xdc00 && cu <= 0xdfff) {
        out += '\uFFFD';
      } else {
        out += raw[i]!;
      }
    }
    return out;
  }

  /** Surrogate-safe UTF-16 tail truncation (reserving 1 code unit for the leading ellipsis). */
  private static truncateTailUtf16(raw: string, maxUnits: number): string {
    const s = Gateway.toWellFormedUtf16(raw);
    if (s.length <= maxUnits) return s;
    let start = s.length - (maxUnits - 1);
    if (start < s.length) {
      const cu = s.charCodeAt(start);
      if (cu >= 0xdc00 && cu <= 0xdfff) start += 1;
    }
    return `…${s.slice(start)}`;
  }

  /** Surrogate-safe UTF-16 head truncation (reserving 1 code unit for the trailing ellipsis). */
  private static truncateHeadUtf16(raw: string, maxUnits: number): string {
    const s = Gateway.toWellFormedUtf16(raw);
    if (s.length <= maxUnits) return s;
    let end = maxUnits - 1;
    if (end > 0) {
      const cu = s.charCodeAt(end - 1);
      if (cu >= 0xd800 && cu <= 0xdbff) end -= 1;
    }
    return `${s.slice(0, end)}…`;
  }

  /**
   * Feature `feed.turns` (docs/HOSTS.md §4.40): write a wait-free owner feed notice (WN-9) for a
   * live non-subagent turn (`turn.started` observed in this process) when no active owner or
   * upstream-session wait will already deliver that turn:
   * - `status: "failed"` always notifies immediately.
   * - `status: "completed"` is silent by default (`waits.turnNoticeAfterMs: 0`); it notifies only
   *   when explicitly opted in (`waits.turnNoticeAfterMs > 0`) and elapsed >= threshold.
   */
  private maybeWriteTurnFeedNotice(
    e: SessionEvent,
    b: BodyOf<'turn.completed'>,
    live: { turnId: string; startedAt: number; wallAt: number; inputIds: string[]; consumedInputIds: Set<string>; lastAnswer?: string },
  ): void {
    if (this.stopped) return;
    if (e.visibility !== 'participants') return;
    if (b.status !== 'completed' && b.status !== 'failed') return;
    if (!this.isOurSession(e.sessionKey)) return;
    // Task runs (`run:*`) report lifecycle via `WaitDispatcher` (`agent.finished`) and `run.ended`, never wait-free turn notices.
    if (e.sessionKey.startsWith('run:')) return;

    const failed = b.status === 'failed';
    if (
      failed &&
      live.consumedInputIds.size === 0 &&
      live.inputIds.some((id) => id.startsWith('wake:timer:') || id.startsWith('schedule:'))
    ) {
      // Unconsumed wake turn failures (even when passive context records were handed alongside the
      // single unbatched wake input) are reported once by `handleWakeInputRejected` with the
      // timer/schedule id and reason (never duplicated with a generic `turn.failed` notice).
      return;
    }

    if (!failed && !this.ioRules.getPlanningRules({ includeAll: false }).some((r) => r.on.includes('finished'))) {
      // Fast path: no active rule listens to `finished` turns, so skip upstream resolution.
      return;
    }

    const upstream = this.resolveSessionUpstream(e.sessionKey);
    let finishedElapsed: number | undefined;
    if (!failed) {
      const eventElapsed = Math.max(0, e.ts - live.startedAt);
      const wallElapsed = Math.max(0, Date.now() - live.wallAt);
      finishedElapsed = Math.min(eventElapsed, wallElapsed);
      const finishedPlan = this.ioRuleEngine.planFinishedTurn({
        sessionKey: e.sessionKey,
        durationMs: finishedElapsed,
        upstream,
      });
      // Silent completed turns (no matching `finished` rule) are not notices.
      if (!finishedPlan.writeInbox && !finishedPlan.hasChannelDelivery && !finishedPlan.hasAgentObserve) return;
    }

    const owners = new Set(this.ownerPrincipals());
    // Match WaitDispatcher coverage and delivery rules: suppress only when an active wait will deliver THIS turn.
    const activeWaits = this.waits.dispatcher.registry.list({ child: e.sessionKey, state: 'active' });
    for (const w of activeWaits) {
      if (w.cursor >= e.seq) continue;
      const inputId = typeof w.until === 'object' ? w.until.inputId : undefined;
      const covers =
        w.until === 'end' ||
        w.until === 'turn' ||
        (inputId !== undefined && live.inputIds.includes(inputId));
      if (!covers) continue;
      const willDeliver = w.until !== 'end' || w.events.includes('turn');
      if (!willDeliver) continue;
      if ('session' in w.waiter) {
        if (
          w.waiter.session !== e.sessionKey &&
          ((this.isOurSession(w.waiter.session) && this.sessionExists(w.waiter.session)) ||
            this.knownListenTarget(w.waiter.session) ||
            this.providedOf(w.waiter.session) !== undefined)
        ) {
          return;
        }
      } else if (owners.has(w.waiter.person)) {
        return;
      }
    }

    const safeAnswer = live.lastAnswer
      ? Gateway.truncateTailUtf16(redactLine(live.lastAnswer).trim(), 1000)
      : '';
    // Map failure codes to a fixed safe summary; never copy raw error.message into the feed.
    const errCode = b.error?.code && /^[a-z0-9._-]{1,64}$/i.test(b.error.code) ? b.error.code : undefined;
    const failSummary = failed ? (errCode ? `Turn failed (${errCode}).` : 'Turn failed.') : '';
    const parts = [failSummary, safeAnswer].filter(Boolean);
    const text = Gateway.truncateHeadUtf16(parts.join('\n\n') || (failed ? 'Turn failed.' : 'Turn completed.'), 2000);
    const eventId = `turn-notice:${e.sessionKey}:${b.turnId}`;

    this.dispatchSessionNotice({
      eventId,
      category: failed ? 'failed' : 'finished',
      code: failed ? 'turn.failed' : 'turn.completed',
      sessionKey: e.sessionKey,
      text,
      ts: e.ts || Date.now(),
      ...(finishedElapsed !== undefined ? { durationMs: finishedElapsed } : {}),
      upstream,
      ...(b.end ? { end: b.end } : {}),
    });
  }

  /**
   * Feature `requests.list` (docs/HOSTS.md §4.38): list open pending requests across sessions
   * (or one session) from in-memory session snapshots (zero log reads). Readers gated like `full`
   * tier: owner, host, console see all sessions; holder plugins see only sessions they hold;
   * backend keys receive `forbidden`. When `includeParked` is true, also returns recently expired
   * requests whose turns were parked (`RQ-7`, feature `requests.waiting`).
   */
  requestsList(origin: Origin, opts?: { sessionKey?: string; includeParked?: boolean }): Outcome {
    if (this.stopped) return fail('stopped', 'daemon is stopping');
    if (origin.principal?.id.startsWith('backend:') || (origin as { kind?: string }).kind === 'backend') {
      return refusal('forbidden', 'backend keys cannot call requests.list', { reason: 'backend_key' });
    }
    const owners = this.ownerPrincipals();
    const full = origin.kind !== 'peer' && this.ownerOrHost(origin, owners);
    const principal = origin.principal?.id;
    const reqClientId = clientKeyIdOfOrigin(origin);
    const mayReadSession = (k: string): boolean =>
      reqClientId !== undefined ? this.ownsClientSession(reqClientId, k) : full || (principal !== undefined && this.sessionHolder(k, owners) === principal);
    let keys: string[];
    if (opts?.sessionKey !== undefined) {
      const k = opts.sessionKey;
      if (!this.isOurSession(k) || !this.sessionExists(k)) {
        return refusal('not_found', `no session ${k}`, { sessionKey: k });
      }
      if (!mayReadSession(k)) {
        return refusal('forbidden', `reading requests of ${k} is not allowed for ${principal ?? 'this caller'}`, { sessionKey: k, reason: 'not_holder' });
      }
      keys = [k];
    } else {
      keys = this.sessions('include', true)
        .map((s) => s.sessionKey)
        .filter((k) => mayReadSession(k));
    }
    const requests: OpenRequest[] = [];
    for (const k of keys) {
      const snap = this.hub.snapshot(k);
      if (!snap.pendingRequests.length) continue;
      for (const req of snap.pendingRequests) {
        const meta = snap.pendingMeta?.[req.requestId];
        requests.push(this.buildOpenRequest(k, req, meta, origin, owners));
      }
    }
    requests.sort((a, b) => a.openedAt - b.openedAt || (a.sessionKey < b.sessionKey ? -1 : a.sessionKey > b.sessionKey ? 1 : a.requestId < b.requestId ? -1 : 1));
    let parked: ParkedRequest[] | undefined;
    if (opts?.includeParked) {
      parked = this.requestWait
        .listParked(opts.sessionKey)
        .filter((p) => this.isOurSession(p.sessionKey) && mayReadSession(p.sessionKey))
        .map((p) => {
          const agent = this.agentOfSession(p.sessionKey);
          const machine = this.placement(p.sessionKey)?.machine;
          return {
            ...p,
            ...(agent !== undefined ? { agent } : {}),
            ...(machine !== undefined ? { machine } : {}),
          };
        });
    }
    const value: RequestsListAnswer = { requests, ...(parked !== undefined ? { parked } : {}) };
    return { ok: true, value };
  }

  private buildOpenRequest(
    sessionKey: string,
    req: BodyOf<'request.opened'>,
    meta: { openedAt: number; turnId?: string } | undefined,
    origin: Origin,
    owners: string[],
  ): OpenRequest {
    const row = this.index.get(sessionKey);
    const placement = this.isOurSession(sessionKey) ? this.placement(sessionKey) : undefined;
    const agent = this.agentOfSession(sessionKey);
    const principal = origin.principal?.id;
    const isOwner = origin.kind !== 'peer' && ((origin.principal?.labels ?? []).includes(OWNER_LABEL) || (principal !== undefined && owners.includes(principal)));
    const lane = this.lanes.get(sessionKey);
    const liveInLane = lane?.isRequestAnswerable(req.requestId) === true;
    let answerable = false;
    if (liveInLane) {
      if (req.resolver?.kind === 'human') {
        if (req.resolver.principals.length === 0) {
          // Screen-card requests have empty principals and allow owner resolution via Policy.control.
          answerable = isOwner && req.allowedDecisions.length > 0;
        } else if (req.resolver.principals.some((p) => owners.includes(p))) {
          answerable = isOwner && req.allowedDecisions.length > 0;
        } else if (principal !== undefined && req.resolver.principals.includes(principal)) {
          answerable = req.allowedDecisions.length > 0;
        }
      } else if (req.resolver?.kind === 'host') {
        answerable = origin.kind === 'system';
      } else if (req.resolver?.kind === 'agent') {
        // Owners may directly preempt a `pending_agent` request (`RQ-8`).
        answerable = isOwner && req.allowedDecisions.length > 0;
      }
    }
    const harnessKind = placement?.harness?.kind ?? row?.start?.kind ?? row?.origin?.kind;
    const harnessInstance = placement?.harness?.instance ?? row?.start?.instance ?? row?.origin?.instance;
    const harnessModel = placement?.model ?? row?.start?.model ?? row?.origin?.model;
    const openedAt = meta?.openedAt ?? row?.createdAt ?? 0;
    const turnKey = requestTurnKey(meta?.turnId, openedAt);
    const waitRec = this.requestWait.get(sessionKey, turnKey, req.requestId) ?? this.requestWait.getActive(sessionKey, req.requestId);
    const riskLevel = waitRec?.riskLevel ?? classifyRequestRisk(req);
    const isWaitingResolver = req.resolver?.kind === 'human' || req.resolver?.kind === 'host';
    const isAgentResolver = req.resolver?.kind === 'agent';
    const waitState = waitRec?.state ?? (isAgentResolver ? 'pending_agent' : isWaitingResolver ? 'open' : undefined);
    const reminderStage = waitRec?.reminderStage ?? (isWaitingResolver ? 0 : undefined);
    const waitingSince = waitRec?.waitingSince ?? (isWaitingResolver ? openedAt : undefined);
    const defaultAt = waitRec?.defaultAt;
    const declaredDefaults = defaultAt !== undefined ? validateDeclaredDefaults(req) : undefined;
    const appointedSessionKey = req.resolver?.kind === 'agent' ? req.resolver.sessionKey : waitRec?.agentSessionKey;
    const grantScope = parseGrantScope(waitRec?.grantScopeJson);
    const activeRuleId =
      req.resolver?.kind === 'agent'
        ? (req.resolver.ruleId ?? req.resolver.appointmentId)
        : (grantScope?.ruleId ?? waitRec?.appointmentId);
    const activeStepIndex =
      req.resolver?.kind === 'agent'
        ? (req.resolver.stepIndex ?? waitRec?.ruleStepIndex ?? 0)
        : (grantScope?.stepIndex ?? waitRec?.ruleStepIndex ?? 0);
    const isAgentPhase = waitState === 'pending_agent' || isAgentResolver;
    const appointed =
      isAgentPhase && appointedSessionKey
        ? {
            sessionKey: appointedSessionKey,
            ...(this.agentOfSession(appointedSessionKey) !== undefined ? { agent: this.agentOfSession(appointedSessionKey) } : {}),
            appointmentId: req.resolver?.kind === 'agent' ? req.resolver.appointmentId : (waitRec?.appointmentId ?? activeRuleId ?? ''),
            appointedBy: req.resolver?.kind === 'agent' ? req.resolver.appointedBy : (waitRec?.appointedBy ?? ''),
            deadlineAt: waitRec?.agentDeadlineAt ?? (req.resolver?.kind === 'agent' ? openedAt + req.resolver.timeoutMs : openedAt),
          }
        : undefined;
    const activeRuleMeta = isAgentPhase && activeRuleId ? this.ioRules.findRule(activeRuleId, { includeAll: true }) : undefined;
    const activeRule =
      isAgentPhase && activeRuleId
        ? {
            ruleId: activeRuleId,
            stepIndex: activeStepIndex,
            ...(activeRuleMeta?.label !== undefined ? { label: activeRuleMeta.label } : {}),
          }
        : undefined;
    return {
      sessionKey,
      requestId: req.requestId,
      kind: req.kind,
      title: req.title,
      ...(meta?.turnId !== undefined ? { turnId: meta.turnId } : {}),
      openedAt,
      ...(req.expiresAt !== undefined ? { expiresAt: req.expiresAt } : {}),
      risk: req.risk,
      ...(req.inputPreview !== undefined ? { inputPreview: req.inputPreview } : {}),
      ...(req.heldOptions !== undefined ? { heldOptions: req.heldOptions } : {}),
      ...(req.questions !== undefined ? { questions: req.questions } : {}),
      allowedDecisions: req.allowedDecisions,
      allowAlways: req.allowAlways,
      defaultDeny: req.defaultDeny,
      ...(req.resolver !== undefined ? { resolverKind: req.resolver.kind } : {}),
      answerable,
      ...(agent !== undefined ? { agent } : {}),
      ...(harnessKind !== undefined
        ? {
            harness: {
              kind: harnessKind,
              ...(harnessInstance !== undefined ? { instance: harnessInstance } : {}),
              ...(harnessModel !== undefined ? { model: harnessModel } : {}),
            },
          }
        : {}),
      ...(placement?.machine !== undefined ? { machine: placement.machine } : {}),
      ...(placement?.cwd !== undefined ? { cwd: placement.cwd } : {}),
      riskLevel,
      ...(waitState !== undefined ? { waitState } : {}),
      ...(reminderStage !== undefined ? { reminderStage } : {}),
      ...(waitRec?.nextAction !== undefined ? { nextAction: waitRec.nextAction } : {}),
      ...(waitRec?.nextActionAt !== undefined ? { nextActionAt: waitRec.nextActionAt } : {}),
      ...(waitRec?.nextReminderIndex !== undefined ? { nextReminderIndex: waitRec.nextReminderIndex } : {}),
      ...(waitingSince !== undefined ? { waitingSince } : {}),
      ...(defaultAt !== undefined ? { defaultAt } : {}),
      ...(declaredDefaults !== undefined ? { declaredDefaults } : {}),
      ...(waitRec?.passUp !== undefined ? { passUp: waitRec.passUp } : {}),
      ...(appointed !== undefined ? { appointed } : {}),
      ...(activeRule !== undefined ? { activeRule } : {}),
    };
  }

  private requireOwnerOrHost(origin: Origin, op: string): Outcome | undefined {
    if (this.stopped) return fail('stopped', 'daemon is stopping');
    if (
      origin.kind === 'agent' ||
      origin.kind === 'peer' ||
      origin.principal?.id.startsWith('backend:') ||
      (origin as { kind?: string }).kind === 'backend'
    ) {
      return refusal('forbidden', `${op} is only allowed for owners or the host`, { reason: 'owner_only' });
    }
    if (!this.ownerOrHost(origin, this.ownerPrincipals())) {
      return refusal('forbidden', `${op} is only allowed for owners or the host`, { reason: 'owner_only' });
    }
    return undefined;
  }

  /** Feature `requests.appointed` (RQ-8, deprecated v1 alias over `io.rules`): list owner appointments (owner/host only). */
  appointmentsList(origin: Origin, opts?: { includeAll?: boolean }): Outcome {
    const denied = this.requireOwnerOrHost(origin, 'appointments.list');
    if (denied) return denied;
    return { ok: true, value: { appointments: compatAppointmentsList(this.ioRules, opts) } };
  }

  /** Feature `requests.appointed` (RQ-8, deprecated v1 alias over `io.rules`): add a runtime owner appointment (owner/host only). */
  appointmentsAdd(origin: Origin, draft: AppointmentDraft): Outcome {
    const denied = this.requireOwnerOrHost(origin, 'appointments.add');
    if (denied) return denied;
    const appointedBy = origin.principal?.id ?? this.ownerPrincipals()[0] ?? 'local:owner';
    return compatAppointmentsAdd(this.ioRules, draft, appointedBy);
  }

  /** Feature `requests.appointed` (RQ-8, deprecated v1 alias over `io.rules`): revoke an appointment (owner/host only). */
  async appointmentsRemove(origin: Origin, appointmentId: string): Promise<Outcome> {
    const denied = this.requireOwnerOrHost(origin, 'appointments.remove');
    if (denied) return denied;
    const revokedBy = origin.principal?.id ?? this.ownerPrincipals()[0] ?? 'local:owner';
    return { ok: true, value: await compatAppointmentsRemove(this.ioRules, this.ioRuleEngine, appointmentId, revokedBy) };
  }

  /** Feature `requests.appointed` (RQ-8): list requests answered by delegate agents (owner/host only). */
  requestsAppointedList(origin: Origin, query?: AppointedDecisionsListQuery): Outcome {
    const denied = this.requireOwnerOrHost(origin, 'requests.appointed.list');
    if (denied) return denied;
    return { ok: true, value: this.ioRuleEngine.listAgentAnswers(query) };
  }

  /** Feature `requests.appointed` (RQ-8): honestly overturn or record a post-hoc correction for a delegate-agent decision (owner/host only). */
  async requestsOverturn(origin: Origin, args: RequestOverturnArgs): Promise<Outcome> {
    const denied = this.requireOwnerOrHost(origin, 'requests.overturn');
    if (denied) return denied;
    return this.ioRuleEngine.overturn(args, origin);
  }

  private validateRuleDelegateSession(
    sessionKey: string,
    standing: IoRuleStanding,
    opts?: { checkEnded?: boolean },
  ): { code: string; reason: string } | undefined {
    const key = sessionKey.trim();
    if (!key) return { code: 'delegate_ineligible', reason: 'target.sessionKey must be non-empty' };
    if (standing === 'answer') {
      if (key.startsWith('run:')) {
        return { code: 'delegate_ineligible', reason: 'task run sessions ("run:*") cannot be granted answer standing' };
      }
      if (this.hasObservedTerminal(key)) {
        return { code: 'delegate_ineligible', reason: `observed terminal session ${key} cannot be granted answer standing` };
      }
      if (this.isSharedListenSession(key)) {
        return { code: 'delegate_ineligible', reason: `shared or group conversation ${key} cannot be granted answer standing` };
      }
      if (this.moduleSessionIsolated.get(key) === true) {
        return { code: 'delegate_ineligible', reason: `isolated module session ${key} cannot be granted answer standing` };
      }
    } else {
      if (this.isSharedListenSession(key)) {
        return { code: 'delegate_ineligible', reason: `shared or group conversation ${key} cannot be targeted by agent observe rule (RF-16)` };
      }
      if (this.moduleSessionIsolated.get(key) === true) {
        return { code: 'delegate_ineligible', reason: `isolated module session ${key} cannot be targeted by agent observe rule (RF-16)` };
      }
    }
    if (opts?.checkEnded) {
      if (this.index.get(key)?.endedAt !== undefined || (key.startsWith('run:') && !this.lanes.has(key))) {
        return { code: 'delegate_unavailable', reason: `delegate session ${key} has ended` };
      }
      if (this.index.archivedAt(key) !== undefined) {
        return { code: 'delegate_unavailable', reason: `delegate session ${key} is archived` };
      }
      if (standing === 'answer') {
        const resume = this.canResumeForTimer(key);
        if (!resume.resumable) {
          return { code: 'delegate_unavailable', reason: `delegate session ${key} is unavailable (${resume.reason})` };
        }
      }
    }
    return undefined;
  }

  /** Maximum hop across the current turn's admitted inputs for `sessionKey` (0 if none). */
  private turnHopOfSession(sessionKey: string): number {
    const snap = this.hub.snapshot(sessionKey);
    const turnId = snap.turn?.turnId;
    if (!turnId) return 0;
    const head = this.hub.log.head(sessionKey);
    if (head <= 0) return 0;
    const events = this.hub.log.read(sessionKey, Math.max(0, head - 50));
    let turnInputIds: Set<string> | undefined;
    for (let i = events.length - 1; i >= 0; i--) {
      const ev = events[i]!;
      if (ev.turnId === turnId && ev.body.t === 'turn.started') {
        turnInputIds = new Set(ev.body.inputIds);
        break;
      }
    }
    if (!turnInputIds || turnInputIds.size === 0) return 0;
    let maxHop = 0;
    for (const ev of events) {
      if (ev.body.t === 'input.admitted' && turnInputIds.has(ev.body.inputId)) {
        const hop = ev.body.input?.source?.hop ?? 0;
        if (hop > maxHop) maxHop = hop;
      }
    }
    return maxHop;
  }

  private latestBindingOfSession(sessionKey: string): string | undefined {
    const head = this.hub.log.head(sessionKey);
    if (head <= 0) return undefined;
    const from = Math.max(0, head - 50);
    const events = this.hub.log.read(sessionKey, from);
    for (let i = events.length - 1; i >= 0; i--) {
      const b = events[i]!.body;
      if (b.t === 'input.admitted') {
        const ex = this.router.explain(b.inputId);
        const matched = ex?.matched.find((m) => m.sessionKey === sessionKey) ?? ex?.matched[0];
        if (matched) return matched.bindingId;
      }
    }
    return undefined;
  }

  /** Revoke all active session-authored IO rules owned by `sessionKey` (IR-6). */
  private revokeSessionRules(sessionKey: string, revokedBy: string): void {
    const revokedIds = this.ioRules.revokeSessionRulesForSession(sessionKey, revokedBy);
    for (const ruleId of revokedIds) {
      void this.ioRuleEngine.onRuleRemoved(ruleId);
    }
  }

  /**
   * Scan durable `hub.log` for any admitted untrusted input (non-owner human / guest / stranger,
   * external `peer`, external `watch`, or carried external cause). Survives `closeLane`, restarts,
   * `agent.profile` overrides, and subsequent owner turns (IR-6, IR-7).
   */
  private sessionUntrustedLogReason(sessionKey: string, owners: ReadonlySet<string>): string | undefined {
    const log = this.hub.log;
    const head = log.head(sessionKey);
    const floor = log.floor(sessionKey);
    for (let to = head; to > floor; to -= HOLDER_SCAN) {
      const from = Math.max(floor, to - HOLDER_SCAN);
      const events = log.read(sessionKey, from, to - from).filter((e) => e.seq <= to);
      for (let i = events.length - 1; i >= 0; i--) {
        const b = events[i]!.body;
        if (b.t !== 'input.admitted' || !b.input) continue;
        const inp = b.input;
        const origin = inp.origin;
        if (origin.kind === 'peer') {
          return `session ${sessionKey} admitted input from an external peer`;
        }
        if (origin.kind === 'human') {
          const id = origin.principal?.id;
          const isOwnerOrigin =
            origin.principal?.labels.includes(OWNER_LABEL) === true || (id !== undefined && owners.has(id));
          if (!isOwnerOrigin) {
            return `session ${sessionKey} admitted input from a guest or stranger`;
          }
        }
        if (origin.principal === null && (origin.kind !== 'system' || origin.adapter === 'watch')) {
          return `session ${sessionKey} admitted external input`;
        }
        if (inp.cause?.carried?.external === true) {
          return `session ${sessionKey} carries external/stranger input`;
        }
      }
    }
    return undefined;
  }

  /**
   * Check whether agent session `sessionKey` currently holds owner standing (neither a `run:*` task
   * run, isolated/shared, archived, non-owner-created/held, external/stranger, guest, peer-tainted,
   * nor running/last-run as restricted). Shared gate for session-scoped rules (`IR-6`) and letters
   * to the owner (`IR-7`).
   */
  private checkSessionOwnerStanding(sessionKey: string): { ok: true } | { ok: false; code: string; message: string } {
    if (this.o.config.policy.agentOwner) {
      return { ok: false, code: 'forbidden', message: `session ${sessionKey} is in an agent-owner tenant (TN-7); only the human owner holds rule standing` };
    }
    if (sessionKey.startsWith('run:')) {
      return { ok: false, code: 'forbidden', message: `task run session ${sessionKey} cannot manage session rules or send owner letters` };
    }
    if (this.moduleSessionIsolated.get(sessionKey) === true || this.isSharedListenSession(sessionKey)) {
      return { ok: false, code: 'forbidden', message: `session ${sessionKey} is isolated or shared` };
    }
    if (this.index.archivedAt(sessionKey) !== undefined) {
      return { ok: false, code: 'forbidden', message: `session ${sessionKey} is archived` };
    }
    const owners = new Set(this.ownerPrincipals());
    const observed = this.isObservedSession(sessionKey);

    if (!observed) {
      const creator = this.placeRecord(sessionKey)?.creator;
      if (creator !== undefined && !owners.has(creator)) {
        return { ok: false, code: 'forbidden', message: `session ${sessionKey} was not started by the owner` };
      }
      const holder = this.sessionHolder(sessionKey, [...owners]);
      if (holder !== undefined && !owners.has(holder)) {
        return { ok: false, code: 'forbidden', message: `session ${sessionKey} is held by a non-owner (${holder})` };
      }
    }

    const lane = this.lanes.get(sessionKey);
    const turn = lane?.currentTurn();
    if (turn) {
      if (turn.run.profile === 'restricted') {
        return { ok: false, code: 'forbidden', message: `session ${sessionKey} is running a restricted turn` };
      }
      if (turn.provenance?.external === true) {
        return { ok: false, code: 'forbidden', message: `session ${sessionKey} is running a turn with external/stranger input` };
      }
      if (turn.owner !== undefined && !owners.has(turn.owner)) {
        return { ok: false, code: 'forbidden', message: `session ${sessionKey} turn owner (${turn.owner}) is not the deployment owner` };
      }
      for (const inp of turn.inputs) {
        if (inp.origin.kind === 'peer') {
          return { ok: false, code: 'forbidden', message: `session ${sessionKey} turn was triggered by an external peer` };
        }
        if (inp.origin.kind === 'human' && !inp.origin.principal?.labels.includes(OWNER_LABEL)) {
          return { ok: false, code: 'forbidden', message: `session ${sessionKey} turn was triggered by a guest or stranger` };
        }
        if (inp.origin.principal === null && (inp.origin.kind !== 'system' || inp.origin.adapter === 'watch')) {
          return { ok: false, code: 'forbidden', message: `session ${sessionKey} turn carries external input` };
        }
        if (inp.cause?.carried?.external === true) {
          return { ok: false, code: 'forbidden', message: `session ${sessionKey} turn carries external/stranger input` };
        }
      }
    } else {
      const lastProf = lane?.lastProfile() ?? this.sessionLastLoggedProfile(sessionKey);
      if (lastProf === 'restricted') {
        return { ok: false, code: 'forbidden', message: `session ${sessionKey} last ran a restricted turn` };
      }
    }

    const provs: TurnProvenance[] = [...(lane?.recentProvenance() ?? [])];
    for (const p of this.closedProvenance.values()) {
      if (p.sessionKey === sessionKey) provs.push(p);
    }
    for (const p of provs) {
      if (p.external === true) {
        return { ok: false, code: 'forbidden', message: `session ${sessionKey} carries external/stranger provenance` };
      }
      if (p.triggeredBy.some((id: string | null) => id !== null && !owners.has(id))) {
        return { ok: false, code: 'forbidden', message: `session ${sessionKey} was triggered by a non-owner principal` };
      }
    }

    const untrustedReason = this.sessionUntrustedLogReason(sessionKey, owners);
    if (untrustedReason !== undefined) {
      return { ok: false, code: 'forbidden', message: untrustedReason };
    }

    return { ok: true };
  }

  /**
   * Check whether agent session `sessionKey` may send a letter to the owner (`aio tell owner`, IR-7):
   * requires owner standing AND that the session's upstream is the owner (or the owner's own
   * hand-opened observed terminal). Refuses guests, strangers, restricted turns, subagents /
   * agent-dispatched sessions, orphaned sessions, and `run:*` task runs.
   */
  private checkSessionCanTellOwner(sessionKey: string): { ok: true } | { ok: false; code: string; message: string } {
    const standing = this.checkSessionOwnerStanding(sessionKey);
    if (!standing.ok) return standing;

    const upstream = this.resolveSessionUpstream(sessionKey, { ignoreCallerWaiting: true });
    if (upstream.kind === 'owner') return { ok: true };
    if (upstream.kind === 'agent') {
      return {
        ok: false,
        code: 'forbidden',
        message: `session ${sessionKey} upstream is agent ${upstream.sessionKey}, not the owner; use aio tell ${upstream.sessionKey}`,
      };
    }
    if (this.isObservedSession(sessionKey) && upstream.reason === 'no_upstream') {
      return { ok: true };
    }
    return {
      ok: false,
      code: 'forbidden',
      message: `session ${sessionKey} upstream is not the owner (${upstream.reason ?? 'no_upstream'})`,
    };
  }

  /**
   * Feature `harness.settings`: a harness kind's settings, all of them, as its module offers them
   * (`HarnessModule.settings`, generated from what the harness publishes). An ACP instance is asked by
   * its flavor (`agy`); a kind that offers none answers `none` with why: a session still sets any key
   * of it by name. Anyone who may list models may read it (nothing in it is the owner's).
   */
  harnessSettings(_origin: Origin, kind: string): Outcome {
    const schema = this.harnessRegistry.get(kind)?.settings;
    if (schema) return { ok: true, value: { kind, schema } };
    const known = this.harnessRegistry.get(kind) !== undefined || kind === 'agy' || kind === 'gemini';
    return {
      ok: true,
      value: { kind, none: known ? `${kind} publishes no schema of its settings; a session sets any of its keys by name` : `no harness kind ${kind} here` },
    };
  }

  /** The flag the saved defaults are kept in (`records` flags: this daemon's durable state, beside its sessions). */
  private static readonly SETTINGS_DEFAULTS_FLAG = 'settings.defaults';

  /** Feature `settings.defaults`: what is saved, `{}` when nothing is (a kept value that no longer reads is said in the log and read as nothing). */
  private savedDefaults(): SettingsDefaults {
    const raw = this.records.flag(Gateway.SETTINGS_DEFAULTS_FLAG);
    if (raw === undefined) return {};
    try {
      const v = JSON.parse(raw) as unknown;
      if (check(SettingsDefaultsSchema, v)) return v;
    } catch {
      // said below
    }
    this.log('warn', 'the saved settings defaults do not read; they are not applied until saved again (aio settings defaults)');
    return {};
  }

  /** Feature `settings.defaults`: the defaults saved for sessions' settings (owner/host only). */
  settingsDefaults(origin: Origin): Outcome {
    const denied = this.requireOwnerOrHost(origin, 'settings.defaults');
    if (denied) return denied;
    return { ok: true, value: { defaults: this.savedDefaults() } };
  }

  /** Feature `settings.defaults`: save one default at one scope, or remove it so the layer above applies (owner/host only). */
  settingsDefaultsSet(origin: Origin, args: SettingsDefaultsSetArgs): Outcome {
    const denied = this.requireOwnerOrHost(origin, 'settings.defaults.set');
    if (denied) return denied;
    if (args.scope.machine !== undefined && !this.machines().some((m) => m.name === args.scope.machine))
      return refusal('machine_unknown', `no machine ${args.scope.machine} here (aio executor list)`, { machine: args.scope.machine });
    const r = setDefault(this.savedDefaults(), args);
    if (!r.ok) return refusal('invalid_frame', r.message, { fields: [args.in === 'effort' ? 'value' : 'key'] });
    this.records.setFlag(Gateway.SETTINGS_DEFAULTS_FLAG, Object.keys(r.defaults).length ? JSON.stringify(r.defaults) : undefined);
    return { ok: true, value: { defaults: r.defaults } };
  }

  /** Feature `io.rules`: list IO rules (owner/host only). */
  rulesList(origin: Origin, opts?: RulesListArgs): Outcome {
    const denied = this.requireOwnerOrHost(origin, 'rules.list');
    if (denied) return denied;
    const rules = this.ioRules.list(opts);
    return { ok: true, value: { rules, places: describePlaces(rulePlaces(rules), this.placeSources) } };
  }

  /** What `ChannelPlace`s are read from (`places.ts`): the inputs received, the conversations deliveries learned, the identity maps. */
  private get placeSources(): PlaceSources {
    return {
      canonical: (channel, account, conversationId) => this.feedDeliverer.canonicalConversation(channel, account, conversationId),
      person: (channel, account, conversationId) => this.feedDeliverer.conversationPerson(channel, account, conversationId),
      inputs: (channel, account, conversationId) => this.records.conversationInputs(channel, account, conversationId),
      inputTitle: (inputId) => this.router.explain(inputId)?.source?.channel?.name,
      identify: (channel, account, channelUserId) => this.router.identify({ channel, account, channelUserId, evidence: 'platform_signed' }).principal ?? undefined,
    };
  }

  /** Feature `io.rules`: add a runtime IO rule (owner/host only). */
  rulesAdd(origin: Origin, draft: IoRuleDraft): Outcome {
    const denied = this.requireOwnerOrHost(origin, 'rules.add');
    if (denied) return denied;
    const createdBy = origin.principal?.id ?? this.ownerPrincipals()[0] ?? 'local:owner';
    return this.ioRules.add(draft, createdBy);
  }

  /** Feature `io.rules`: revoke/remove an IO rule (owner/host only) and immediately escalate any active grants. */
  async rulesRemove(origin: Origin, ruleId: string): Promise<Outcome> {
    const denied = this.requireOwnerOrHost(origin, 'rules.remove');
    if (denied) return denied;
    const revokedBy = origin.principal?.id ?? this.ownerPrincipals()[0] ?? 'local:owner';
    const res = this.ioRules.remove(ruleId, revokedBy);
    if (res.ok && (res.value as RulesRemoveResult).removed === true) {
      await this.ioRuleEngine.onRuleRemoved(ruleId);
    }
    return res;
  }

  /** Feature `io.rules`: read-only dry-run simulation against active IO rules (owner/host only). */
  rulesTest(origin: Origin, sample: IoRuleTestSample): Outcome {
    const denied = this.requireOwnerOrHost(origin, 'rules.test');
    if (denied) return denied;
    return { ok: true, value: this.ioRules.test(sample) };
  }

  private async withdrawRuleQueuedInput(targetSessionKey: string, inputId: string): Promise<void> {
    const lane = this.lanes.get(targetSessionKey);
    if (!lane) return;
    await lane.take((i) => i.inputId === inputId, 'withdrawn');
  }

  private dispatchRuleNoticeAgentObserve(notice: WaitNotice, durationMs?: number, upstream?: IoNoticeUpstream): void {
    const b = notice.block;
    let category: 'failed' | 'finished' | 'letter' | 'stalled' | 'notice' | undefined;
    let noticeCode: string | undefined;
    let letterKind: LetterKind | undefined;
    let text = '';
    let sessionKey = notice.child;
    if (b.event === 'notice') {
      noticeCode = b.code;
      letterKind = b.letterKind;
      text = b.text;
      if (!sessionKey && b.target) sessionKey = b.target;
      if (b.code === 'tell' || b.code === 'mail') category = 'letter';
      else if (b.code === 'session.stalled') category = 'stalled';
      else if (b.code === 'turn.failed' || b.code === 'delivery_uncertain' || b.code === 'turn_cut') category = 'failed';
      else if (b.code === 'turn.completed') category = 'finished';
      else category = 'notice';
    } else if (b.event === 'agent.needs_you') {
      if (b.request !== null && b.request !== undefined) return;
      category = 'stalled';
      text = b.lastText ?? b.state ?? 'Agent needs attention.';
    } else if (b.event === 'turn.completed') {
      category = b.status === 'failed' ? 'failed' : 'finished';
      text = b.lastText ?? b.error?.message ?? `Turn ${b.status ?? 'completed'}.`;
    } else {
      return;
    }
    const agentOutcomes = this.ioRuleEngine.dispatchAgentObserveForNotice({
      eventId: notice.eventId,
      category,
      sessionKey,
      ...(noticeCode !== undefined ? { noticeCode } : {}),
      ...(letterKind !== undefined ? { letterKind } : {}),
      text,
      ...(durationMs !== undefined ? { durationMs } : {}),
      ...(notice.wait !== null ? { fromWait: true } : {}),
      ...(upstream !== undefined ? { upstream } : {}),
    });
    if (agentOutcomes.length > 0) {
      this.ioItems.recordOutcome({
        id: `out:${notice.eventId}`,
        kind: category === 'letter' ? 'tell' : 'notice',
        at: notice.at,
        code: noticeCode ?? category,
        ...(letterKind !== undefined ? { letterKind } : {}),
        ...(sessionKey ? { sessionKey } : {}),
        eventId: notice.eventId,
        summary: text,
        from: { ...(sessionKey ? { sessionKey } : {}) },
        rules: [...new Set(agentOutcomes.map((ao) => ao.ruleId))],
        destinations: agentOutcomes.map((ao) => ({
          kind: 'agent' as const,
          sessionKey: ao.sessionKey,
          mode: 'observe' as const,
          outcome: ao.outcome,
          ...(ao.reason !== undefined ? { reason: ao.reason } : {}),
        })),
        ...(upstream !== undefined ? { upstream } : {}),
      });
    }
  }

  private inspectExecutionStateForOverturn(
    sessionKey: string,
    turnId: string | undefined,
    decidedAt: number,
  ): ExecutionInspection {
    const snap = this.hub.snapshot(sessionKey);
    const turnActive = turnId !== undefined && snap.turn != null && snap.turn.turnId === turnId;
    const hasActiveItems = turnActive && snap.activeItems.length > 0;
    const place = this.isOurSession(sessionKey) ? this.placement(sessionKey) : undefined;
    const isOfflineRemote =
      place?.machine !== undefined && place.machine !== LOCAL_MACHINE && !this.isMachineLive(place.machine);
    let hadSideEffectingToolsAfter = false;
    let hasFileDiff = false;
    try {
      const head = this.hub.log.head(sessionKey);
      const fromSeq = Math.max(0, head - 300);
      for (const e of this.hub.log.read(sessionKey, fromSeq, 300)) {
        if (turnId !== undefined && e.turnId !== turnId) continue;
        if (e.body.t === 'item.started' || e.body.t === 'item.completed') {
          const itemType = e.body.item.type;
          if (itemType === 'file_change') hasFileDiff = true;
          if (
            e.ts >= decidedAt &&
            (itemType === 'command' || itemType === 'file_change' || itemType === 'tool' || itemType === 'mcp_tool')
          ) {
            hadSideEffectingToolsAfter = true;
          }
        }
      }
    } catch {
      // ignore log read issues
    }
    return {
      turnActive,
      hasActiveItems,
      isOfflineRemote,
      hadSideEffectingToolsAfter,
      hasFileDiff,
    };
  }

  /** Subscribe to committed `request.opened` / `request.resolved` events visible to `origin` (`KernelContext.requests.onChange`). */
  onRequestChange(origin: Origin, fn: (ev: RequestChangeEvent) => void): () => void {
    if (origin.principal?.id.startsWith('backend:') || (origin as { kind?: string }).kind === 'backend') {
      return () => undefined;
    }
    const owners = this.ownerPrincipals();
    const full = origin.kind !== 'peer' && this.ownerOrHost(origin, owners);
    const principal = origin.principal?.id;
    const updateSub = { origin, full, principal, fn };
    this.requestUpdateSubs.add(updateSub);
    const unsubHub = this.hub.onEvent((e) => {
      const b = e.body;
      if (b.t !== 'request.opened' && b.t !== 'request.resolved') return;
      if (e.visibility === 'internal') return;
      if (!this.isOurSession(e.sessionKey)) return;
      if (!full && (principal === undefined || this.sessionHolder(e.sessionKey, owners) !== principal)) return;
      if (b.t === 'request.opened') {
        const snapMeta = this.hub.snapshot(e.sessionKey).pendingMeta?.[b.requestId];
        const openedAt = snapMeta?.openedAt ?? e.ts;
        const request = this.buildOpenRequest(e.sessionKey, b, { openedAt, ...(e.turnId !== undefined ? { turnId: e.turnId } : {}) }, origin, owners);
        fn({ type: 'opened', sessionKey: e.sessionKey, seq: e.seq, ts: e.ts, ...(e.turnId !== undefined ? { turnId: e.turnId } : {}), request });
      } else {
        const isExpired = b.reason === 'expired_parked' || b.reason === 'expired_unparkable';
        const resumeHint = isExpired
          ? full
            ? (this.requestWait.lookupExpired({
                sessionKey: e.sessionKey,
                requestId: b.requestId,
                ...(e.turnId !== undefined ? { turnId: e.turnId } : {}),
              })?.resumeHint ?? buildResumeHint(e.sessionKey, undefined, b.reason === 'expired_unparkable'))
            : buildResumeHint(e.sessionKey, undefined, b.reason === 'expired_unparkable')
          : undefined;
        fn({
          type: 'resolved',
          sessionKey: e.sessionKey,
          seq: e.seq,
          ts: e.ts,
          ...(e.turnId !== undefined ? { turnId: e.turnId } : {}),
          requestId: b.requestId,
          decision: b.decision,
          by: b.by,
          ...(b.reason !== undefined ? { reason: b.reason } : {}),
          ...(resumeHint !== undefined ? { resumeHint } : {}),
        });
      }
    });
    return () => {
      this.requestUpdateSubs.delete(updateSub);
      unsubHub();
    };
  }

  /** Lane hooks for request waiting policy, IO rule scheduling, and expiry/parking (`RQ-7`, `io.rules`). */
  private requestWaitHooks(sessionKey: string): Pick<
    LaneOptions,
    | 'requestWaitPolicy'
    | 'initialWaitState'
    | 'onRequestWaitState'
    | 'onRequestMilestone'
    | 'requestScheduler'
    | 'lookupExpiredRequest'
    | 'maxDelegationDepth'
    | 'ownerPrincipals'
    | 'agentOwner'
  > {
    return {
      requestWaitPolicy: (req, ctx) => this.resolveRequestWaitPolicy(sessionKey, req, ctx),
      initialWaitState: (args) => this.requestWait.initialWaitState(args),
      onRequestWaitState: (update) => this.handleRequestWaitState(update),
      onRequestMilestone: (event) => this.handleRequestMilestone(event),
      requestScheduler: this.ioRuleEngine,
      lookupExpiredRequest: (q) => this.requestWait.lookupExpired(q),
      maxDelegationDepth: this.o.config.policy.maxDelegationDepth ?? DEFAULT_MAX_DELEGATION_DEPTH,
      ownerPrincipals: () => this.ownerPrincipals(),
      agentOwner: this.o.config.policy.agentOwner,
    };
  }

  private bindingOfSessionForRules(sessionKey: string, ctx?: TurnContext): string | undefined {
    const firstInputId = ctx?.inputs[0]?.inputId;
    if (firstInputId) {
      const ex = this.router.explain(firstInputId);
      const matched = ex?.matched.find((m) => m.sessionKey === sessionKey) ?? ex?.matched[0];
      if (matched?.bindingId) return matched.bindingId;
    }
    return this.latestBindingOfSession(sessionKey);
  }

  /**
   * Resolve waiting policy in precedence order:
   * binding (`bindings[].requests`) -> agent (`agents.<name>.requests`) -> deployment (`policy.requests`) -> defaults.
   */
  private resolveRequestWaitPolicy(sessionKey: string, _req?: BodyOf<'request.opened'>, ctx?: TurnContext): RequestWaitPolicy {
    const policyReq = this.o.config.policy.requests;
    const agentName = this.agentOfSession(sessionKey);
    const agentReq = agentName !== undefined ? this.o.config.agents[agentName]?.requests : undefined;
    let bindingReq: RequestWaitPolicy | undefined;
    const firstInputId = ctx?.inputs[0]?.inputId;
    if (firstInputId) {
      const ex = this.router.explain(firstInputId);
      const matched = ex?.matched.find((m) => m.sessionKey === sessionKey) ?? ex?.matched[0];
      if (matched) {
        if (matched.source === 'host') {
          bindingReq = this.router.hostTable()?.table.bindings.find((b) => b.id === matched.bindingId)?.requests;
        } else if (matched.source === 'config') {
          bindingReq = this.o.config.table?.bindings.find((b) => b.id === matched.bindingId)?.requests;
        }
      }
    }
    const merged: RequestWaitPolicy = {};
    for (const layer of [policyReq, agentReq, bindingReq]) {
      if (!layer) continue;
      if (layer.remindAfterMs !== undefined) merged.remindAfterMs = layer.remindAfterMs;
      if (layer.expireAfterMs !== undefined) merged.expireAfterMs = layer.expireAfterMs;
      if (layer.questionDefaultAfterMs !== undefined) merged.questionDefaultAfterMs = layer.questionDefaultAfterMs;
    }
    return merged;
  }

  private hasConfiguredReminders(sessionKey: string, req?: BodyOf<'request.opened'>, ctx?: TurnContext): boolean {
    if (!sessionKey) {
      const policyReq = this.o.config.policy.requests;
      const remind = policyReq?.remindAfterMs ?? DEFAULT_REQUEST_WAIT_POLICY.remindAfterMs;
      const expireAfterMs = policyReq?.expireAfterMs ?? DEFAULT_REQUEST_WAIT_POLICY.expireAfterMs;
      return remind.some((ms) => Number.isFinite(ms) && ms > 0 && ms < expireAfterMs);
    }
    const p = this.resolveRequestWaitPolicy(sessionKey, req, ctx);
    const remind = p.remindAfterMs ?? DEFAULT_REQUEST_WAIT_POLICY.remindAfterMs;
    let effectiveExpireMs = p.expireAfterMs ?? DEFAULT_REQUEST_WAIT_POLICY.expireAfterMs;
    if (req?.expiresAt !== undefined && Number.isFinite(req.expiresAt)) {
      effectiveExpireMs = Math.min(effectiveExpireMs, Math.max(0, req.expiresAt - Date.now()));
    }
    return remind.some((ms) => Number.isFinite(ms) && ms > 0 && ms < effectiveExpireMs);
  }

  private handleRequestMilestone(event: RequestMilestoneEvent): boolean {
    if (this.stopped) return false;
    if (event.type === 'remind') {
      return this.feedDeliverer.deliverReminder(event);
    }
    return true;
  }

  /**
   * Ensure `request_wait_state` transitions out of active states whenever `request.resolved`
   * lands in the durable log — including non-adopting restart withdrawals (`withdrawLeftoverRequestsFromLog`),
   * unhydrated `withdrawPending`, and harness-emitted resolutions — before `FeedDeliverer` closes receipts.
   */
  private reconcileResolvedWaitState(sessionKey: string, body: BodyOf<'request.resolved'>, ts: number, turnId?: string): void {
    const rec =
      turnId !== undefined
        ? this.requestWait.get(sessionKey, turnId, body.requestId)
        : this.requestWait.getActive(sessionKey, body.requestId);
    if (!rec || (rec.state !== 'open' && rec.state !== 'pending_agent' && rec.state !== 'reminded')) return;
    if (body.reason === 'expired_parked' || body.reason === 'expired_unparkable') {
      this.requestWait.markExpiredParked({
        sessionKey,
        turnKey: rec.turnKey,
        requestId: body.requestId,
        resumeHint: buildResumeHint(sessionKey, rec.title, body.reason === 'expired_unparkable'),
        settledAt: ts,
        settledReason: body.reason,
      });
      return;
    }
    const settledState: 'answered' | 'default_assumed' | 'withdrawn' =
      typeof body.by === 'object' && body.by.kind === 'default'
        ? 'default_assumed'
        : body.by === 'runtime_cancelled'
          ? 'withdrawn'
          : 'answered';
    this.requestWait.markSettled({
      sessionKey,
      turnKey: rec.turnKey,
      requestId: body.requestId,
      state: settledState,
      settledAt: ts,
      ...(body.reason !== undefined ? { settledReason: body.reason } : {}),
    });
  }

  private emitRequestWaitUpdated(sessionKey: string, requestId: string, openedAt: number, turnId?: string): void {
    if (this.stopped || this.requestUpdateSubs.size === 0 || !this.isOurSession(sessionKey)) return;
    const snap = this.hub.snapshot(sessionKey);
    const req = snap.pendingRequests.find((r) => r.requestId === requestId);
    if (!req) return;
    const seqKey = `${sessionKey}\0${turnId ?? ''}\0${requestId}`;
    const seq = this.openRequestSeq.get(seqKey) ?? this.hub.log.head(sessionKey);
    const ts = Date.now();
    const owners = this.ownerPrincipals();
    for (const sub of [...this.requestUpdateSubs]) {
      if (!sub.full && (sub.principal === undefined || this.sessionHolder(sessionKey, owners) !== sub.principal)) continue;
      try {
        const request = this.buildOpenRequest(
          sessionKey,
          req,
          { openedAt, ...(turnId !== undefined ? { turnId } : {}) },
          sub.origin,
          owners,
        );
        sub.fn({
          type: 'opened',
          updated: true,
          sessionKey,
          seq,
          ts,
          ...(turnId !== undefined ? { turnId } : {}),
          request,
        });
      } catch {
        // subscriber failure must not break state progression
      }
    }
  }

  private handleRequestWaitState(update: RequestWaitStateUpdate): void {
    // Reminder stage advances are committed atomically by `FeedDeliverer.deliverReminder`
    // (which also triggers `emitRequestWaitUpdated` via `onReminderCommitted`).
    if (update.reminderCommitted) return;
    this.requestWait.applyUpdate(update);
    if (this.stopped) return;
    if (update.state === 'expired_parked') {
      const agentLabel = this.agentOfSession(update.sessionKey) ?? update.sessionKey;
      const resumeHint =
        update.parkedResumeHint ??
        buildResumeHint(update.sessionKey, update.title, update.settledReason === 'expired_unparkable');
      this.hub.afterCommit(() => {
        if (this.stopped || this.isCallerWaiting(update.sessionKey)) return;
        this.waits.addOwnerNotice(
          `request_parked:${update.sessionKey}:${update.turnKey}:${update.requestId}`,
          {
            code: 'request.expired_parked',
            text: `[${agentLabel}] ${resumeHint}`,
            target: update.sessionKey,
            requestKind: update.kind,
          },
          update.sessionKey,
        );
      });
      return;
    }
    if (update.state === 'default_assumed') {
      const agentLabel = this.agentOfSession(update.sessionKey) ?? update.sessionKey;
      const vals = update.declaredDefaults
        ? Object.values(update.declaredDefaults)
            .map((v) => (Array.isArray(v) ? v.join(', ') : v))
            .filter((s) => s.length > 0)
            .join('; ')
        : '';
      const safeVals = vals ? redactLine(vals).trim().slice(0, 200) : '';
      const text = safeVals
        ? `[${agentLabel}] Assumed declared default for "${update.title}": ${safeVals}. Send a message to correct if needed.`
        : `[${agentLabel}] Assumed declared default for "${update.title}". Send a message to correct if needed.`;
      this.hub.afterCommit(() => {
        if (this.stopped || this.isCallerWaiting(update.sessionKey)) return;
        this.waits.addOwnerNotice(
          `default_assumed:${update.sessionKey}:${update.turnKey}:${update.requestId}`,
          {
            code: 'request.default_assumed',
            text,
            target: update.sessionKey,
            requestKind: 'question',
          },
          update.sessionKey,
        );
      });
      return;
    }
    if (update.updated && (update.state === 'open' || update.state === 'reminded' || update.state === 'pending_agent')) {
      this.emitRequestWaitUpdated(update.sessionKey, update.requestId, update.openedAt, update.turnId);
    }
  }

  /** Subscribe to committed `Attention` updates visible to `origin` (`KernelContext.attention.onChange`, LN-11). */
  onAttentionChange(origin: Origin, fn: (sessionKey: string, attention: Attention) => void): () => void {
    if (origin.principal?.id.startsWith('backend:') || (origin as { kind?: string }).kind === 'backend') {
      return () => undefined;
    }
    const owners = this.ownerPrincipals();
    const full = origin.kind !== 'peer' && this.ownerOrHost(origin, owners);
    const principal = origin.principal?.id;
    return this.hub.onAttention((sessionKey, attention) => {
      if (!this.isOurSession(sessionKey)) return;
      if (!full && (principal === undefined || this.sessionHolder(sessionKey, owners) !== principal)) return;
      fn(sessionKey, attention);
    });
  }

  /** Canonical owner person whose durable feed an owner-origin module reads/acks/subscribes to. */
  private ownerFeedPerson(origin: Origin): string | undefined {
    const groups = this.ownerFeedGroups();
    const id = origin.principal?.id;
    const hasOwnerLabel = (origin.principal?.labels ?? []).includes(OWNER_LABEL);
    if (id !== undefined) {
      const matched = groups.find((g) => g.principals.includes(id));
      if (matched) return matched.canonical;
    }
    if (hasOwnerLabel && groups.length === 1) return groups[0]!.canonical;
    if (groups.length === 0 && hasOwnerLabel) return id;
    return undefined;
  }

  /** Read the caller's owner person's durable feed (`KernelContext.notices.read`). */
  noticesReadOwner(origin: Origin, opts?: { all?: boolean; after?: number; limit?: number }): Outcome {
    if (this.stopped) return fail('stopped', 'daemon is stopping');
    const person = this.ownerFeedPerson(origin);
    if (person === undefined) return fail('bad_request', 'no owner feed configured');
    const value: NoticesReadResult = this.waits.readFor(person, opts ?? {});
    return { ok: true, value };
  }

  /** Read notices across all owner feed groups (`KernelContext.notices.readGroups`), ordered by `seq` ascending with group attribution. */
  noticesReadOwnerGroups(origin: Origin, opts?: { all?: boolean; after?: number; limit?: number }): Outcome {
    if (this.stopped) return fail('stopped', 'daemon is stopping');
    if (this.ownerFeedPerson(origin) === undefined) return fail('bad_request', 'no owner feed configured');
    const groups = this.ownerFeedGroups().map((g) => g.canonical);
    const value: OwnerGroupsNoticesReadResult = this.waits.readForGroups(groups, opts ?? {});
    return { ok: true, value };
  }

  /** Ack rows in the caller's owner person's (or specified owner group's) durable feed (`KernelContext.notices.ack`). */
  noticesAckOwner(origin: Origin, opts: { upTo?: number; seq?: number; person?: string }): Outcome {
    if (this.stopped) return fail('stopped', 'daemon is stopping');
    const caller = this.ownerFeedPerson(origin);
    if (caller === undefined) return fail('bad_request', 'no owner feed configured');
    let person = caller;
    if (opts.person !== undefined) {
      const matched = this.ownerFeedGroups().find((g) => g.canonical === opts.person || g.principals.includes(opts.person!));
      if (!matched) return fail('bad_request', `unknown owner feed group ${JSON.stringify(opts.person)}`);
      person = matched.canonical;
    }
    const upTo = opts.upTo ?? opts.seq;
    const { acked, unread } = this.waits.ackFor(person, { ...(upTo !== undefined ? { upTo } : {}) });
    return { ok: true, value: { acked, unread } };
  }

  /** Subscribe to new rows and read transitions in the caller's owner person's durable feed (`KernelContext.notices.onChange`). */
  onOwnerNotice(origin: Origin, fn: (notice: WaitNotice) => void): () => void {
    const dispatch = (person: string, notice: WaitNotice) => {
      const target = this.ownerFeedPerson(origin);
      if (target !== undefined && person === target) fn(notice);
    };
    const offAdd = this.waits.onNotice(dispatch);
    const offRead = this.waits.onNoticeRead(dispatch);
    return () => {
      offAdd();
      offRead();
    };
  }

  /** Subscribe to new rows and read transitions across all owner feed groups (`KernelContext.notices.onGroupChange`). */
  onOwnerGroupNotice(origin: Origin, fn: (entry: OwnerGroupNotice) => void): () => void {
    const dispatch = (person: string, notice: WaitNotice) => {
      if (this.ownerFeedPerson(origin) === undefined) return;
      if (!this.ownerFeedGroups().some((g) => g.canonical === person)) return;
      fn({ person, notice });
    };
    const offAdd = this.waits.onNotice(dispatch);
    const offRead = this.waits.onNoticeRead(dispatch);
    return () => {
      offAdd();
      offRead();
    };
  }

  /** Set of relative paths changed in this session (respecting U20 withholding for non-owner callers). */
  private sessionChangedPaths(sessionKey: string, full: boolean, cwd?: string): Set<string> {
    const out = new Set<string>();
    const filesAns =
      !full && this.hub.log.hasChecked?.(sessionKey)
        ? (() => {
            const all = this.hub.log.read(sessionKey, 0);
            const w = withholding(all);
            return w.none
              ? this.index.files(sessionKey, { ...(cwd !== undefined ? { cwd } : {}) })
              : foldEventsToSessionFiles(all, {
                  initialCwd: (all.length > 0 && all[0]!.seq > 1 ? cwd : undefined) ?? this.indexTables(sessionKey).cwd,
                  allow: (e) => w.of(e) === undefined,
                });
          })()
        : this.index.files(sessionKey, { ...(cwd !== undefined ? { cwd } : {}) });
    for (const f of filesAns.files) {
      if (f.changed) out.add(f.path);
    }
    return out;
  }

  private async queryRemoteWorkspace(
    machine: string,
    op: 'workspace.git.status' | 'workspace.git.diff' | 'workspace.fs.list' | 'workspace.fs.read' | 'workspace.fs.find',
    args: Record<string, unknown>,
  ): Promise<{ ok: true; raw: Record<string, unknown> } | { ok: false; outcome: Outcome }> {
    const provider = this.modules.placementProvider();
    if (!provider?.query) return { ok: false, outcome: refusal('unsupported', `${machine} has no executor query support`, { machine }) };
    const m = this.machines().find((x) => x.name === machine);
    if (!m) return { ok: false, outcome: refusal('machine_unknown', `no machine ${machine}`, { machine }) };
    if (m.state === 'away') return { ok: false, outcome: refusal('away', `${machine} is offline`, { machine }) };
    try {
      const raw = await provider.query(machine, op, args);
      return { ok: true, raw };
    } catch (err) {
      const e = err as { code?: string; message?: string; detail?: Record<string, unknown> };
      const code = e.code ?? 'failed';
      if (code === 'machine_away' || code === 'unreachable') return { ok: false, outcome: refusal('away', `${machine} is offline`, { machine }) };
      if (code === 'unsupported') return { ok: false, outcome: refusal('unsupported', e.message ?? `${machine}'s executor does not support ${op}`, { machine, reason: 'executor_too_old' }) };
      if (code === 'cwd_refused') return { ok: false, outcome: refusal('outside_scope', e.message ?? 'path is outside allowed roots', e.detail) };
      return { ok: false, outcome: refusal(code, e.message ?? `${op} failed`, e.detail) };
    }
  }

  /** Feature `session.git` (SI-10): live working-tree git status on the session's machine. */
  async sessionGitStatusQuery(q: SessionGitStatusQuery, origin: Origin): Promise<Outcome> {
    const auth = this.authorizeFullSession(q.sessionKey, origin, 'session.git.status');
    if (!auth.ok) return auth.outcome;
    if (!auth.cwd) return refusal('not_found', `session ${q.sessionKey} has no known working directory`, { sessionKey: q.sessionKey });
    const changedPaths = this.sessionChangedPaths(q.sessionKey, auth.full, auth.cwd);

    if (auth.machine === LOCAL_MACHINE) {
      const r = await workspaceGitStatus({ cwd: auth.cwd, limit: q.limit, cursor: q.cursor, changedPaths });
      return r.ok ? { ok: true, value: r.value } : refusal(r.code, r.message, { sessionKey: q.sessionKey });
    }
    const rem = await this.queryRemoteWorkspace(auth.machine, 'workspace.git.status', {
      cwd: auth.cwd,
      ...(q.limit !== undefined ? { limit: q.limit } : {}),
      ...(q.cursor !== undefined ? { cursor: q.cursor } : {}),
      changedPaths: [...changedPaths],
    });
    if (!rem.ok) return rem.outcome;
    return { ok: true, value: sanitizeGitStatusAnswer(rem.raw, { cwd: auth.cwd, limit: q.limit, changedPaths }) };
  }

  /** Feature `session.git` (SI-10): live uncommitted git diff for one file against HEAD. */
  async sessionGitDiffQuery(q: SessionGitDiffQuery, origin: Origin): Promise<Outcome> {
    const auth = this.authorizeFullSession(q.sessionKey, origin, 'session.git.diff');
    if (!auth.ok) return auth.outcome;
    if (!auth.cwd) return refusal('not_found', `session ${q.sessionKey} has no known working directory`, { sessionKey: q.sessionKey });
    const scope = q.scope ?? 'head';

    if (auth.machine === LOCAL_MACHINE) {
      const r = await workspaceGitDiff({
        cwd: auth.cwd,
        path: q.path,
        scope,
        cursor: q.cursor,
        maxLines: q.maxLines,
        maxBytes: q.maxBytes,
        allowSecrets: auth.full,
      });
      return r.ok ? { ok: true, value: r.value } : refusal(r.code, r.message, { sessionKey: q.sessionKey, path: q.path });
    }
    const rem = await this.queryRemoteWorkspace(auth.machine, 'workspace.git.diff', {
      cwd: auth.cwd,
      path: q.path,
      scope,
      ...(q.cursor !== undefined ? { cursor: q.cursor } : {}),
      ...(q.maxLines !== undefined ? { maxLines: q.maxLines } : {}),
      ...(q.maxBytes !== undefined ? { maxBytes: q.maxBytes } : {}),
    });
    if (!rem.ok) return rem.outcome;
    return {
      ok: true,
      value: sanitizeGitDiffAnswer(rem.raw, {
        path: q.path,
        scope,
        cwd: auth.cwd,
        allowSecrets: false,
        maxLines: q.maxLines,
        maxBytes: q.maxBytes,
      }),
    };
  }

  /** Feature `session.fs` (SI-10): read-only single-directory listing inside session scope. */
  async sessionFsListQuery(q: SessionFsListQuery, origin: Origin): Promise<Outcome> {
    const auth = this.authorizeFullSession(q.sessionKey, origin, 'session.fs.list');
    if (!auth.ok) return auth.outcome;
    if (!auth.cwd) return refusal('not_found', `session ${q.sessionKey} has no known working directory`, { sessionKey: q.sessionKey });
    const changedPaths = this.sessionChangedPaths(q.sessionKey, auth.full, auth.cwd);

    if (auth.machine === LOCAL_MACHINE) {
      const r = await workspaceFsList({
        cwd: auth.cwd,
        extraDirs: auth.extraDirs,
        path: q.path,
        includeIgnored: q.includeIgnored,
        limit: q.limit,
        cursor: q.cursor,
        changedPaths,
      });
      return r.ok ? { ok: true, value: r.value } : refusal(r.code, r.message, { sessionKey: q.sessionKey, ...(q.path ? { path: q.path } : {}) });
    }
    const rem = await this.queryRemoteWorkspace(auth.machine, 'workspace.fs.list', {
      cwd: auth.cwd,
      ...(auth.extraDirs.length ? { extraDirs: auth.extraDirs } : {}),
      ...(q.path !== undefined ? { path: q.path } : {}),
      ...(q.includeIgnored !== undefined ? { includeIgnored: q.includeIgnored } : {}),
      ...(q.limit !== undefined ? { limit: q.limit } : {}),
      ...(q.cursor !== undefined ? { cursor: q.cursor } : {}),
      changedPaths: [...changedPaths],
    });
    if (!rem.ok) return rem.outcome;
    return {
      ok: true,
      value: sanitizeFsListAnswer(rem.raw, {
        path: q.path ?? '.',
        cwd: auth.cwd,
        extraDirs: auth.extraDirs,
        limit: q.limit,
        changedPaths,
      }),
    };
  }

  /** Feature `session.fs` (SI-10): bounded text file read inside session scope. */
  async sessionFsReadQuery(q: SessionFsReadQuery, origin: Origin): Promise<Outcome> {
    const auth = this.authorizeFullSession(q.sessionKey, origin, 'session.fs.read');
    if (!auth.ok) return auth.outcome;
    if (!auth.cwd) return refusal('not_found', `session ${q.sessionKey} has no known working directory`, { sessionKey: q.sessionKey });

    if (auth.machine === LOCAL_MACHINE) {
      const r = await workspaceFsRead({
        cwd: auth.cwd,
        extraDirs: auth.extraDirs,
        path: q.path,
        startLine: q.startLine,
        maxLines: q.maxLines,
        maxBytes: q.maxBytes,
        allowSecrets: auth.full,
      });
      return r.ok ? { ok: true, value: r.value } : refusal(r.code, r.message, { sessionKey: q.sessionKey, path: q.path });
    }
    const rem = await this.queryRemoteWorkspace(auth.machine, 'workspace.fs.read', {
      cwd: auth.cwd,
      ...(auth.extraDirs.length ? { extraDirs: auth.extraDirs } : {}),
      path: q.path,
      ...(q.startLine !== undefined ? { startLine: q.startLine } : {}),
      ...(q.maxLines !== undefined ? { maxLines: q.maxLines } : {}),
      ...(q.maxBytes !== undefined ? { maxBytes: q.maxBytes } : {}),
    });
    if (!rem.ok) return rem.outcome;
    return {
      ok: true,
      value: sanitizeFsReadAnswer(rem.raw, {
        path: q.path,
        cwd: auth.cwd,
        extraDirs: auth.extraDirs,
        allowSecrets: false,
        maxLines: q.maxLines,
        maxBytes: q.maxBytes,
      }),
    };
  }

  /** Feature `session.fs` (SI-10): bounded read-only file search inside session scope. */
  async sessionFsFindQuery(q: SessionFsFindQuery, origin: Origin): Promise<Outcome> {
    const auth = this.authorizeFullSession(q.sessionKey, origin, 'session.fs.find');
    if (!auth.ok) return auth.outcome;
    if (!auth.cwd) return refusal('not_found', `session ${q.sessionKey} has no known working directory`, { sessionKey: q.sessionKey });
    const changedPaths = this.sessionChangedPaths(q.sessionKey, auth.full, auth.cwd);

    if (auth.machine === LOCAL_MACHINE) {
      const r = await workspaceFsFind({
        cwd: auth.cwd,
        extraDirs: auth.extraDirs,
        query: q.query,
        glob: q.glob,
        path: q.path,
        maxDepth: q.maxDepth,
        includeIgnored: q.includeIgnored,
        limit: q.limit,
        cursor: q.cursor,
        changedPaths,
      });
      return r.ok ? { ok: true, value: r.value } : refusal(r.code, r.message, { sessionKey: q.sessionKey, ...(q.path ? { path: q.path } : {}) });
    }
    const rem = await this.queryRemoteWorkspace(auth.machine, 'workspace.fs.find', {
      cwd: auth.cwd,
      ...(auth.extraDirs.length ? { extraDirs: auth.extraDirs } : {}),
      ...(q.query !== undefined ? { query: q.query } : {}),
      ...(q.glob !== undefined ? { glob: q.glob } : {}),
      ...(q.path !== undefined ? { path: q.path } : {}),
      ...(q.maxDepth !== undefined ? { maxDepth: q.maxDepth } : {}),
      ...(q.includeIgnored !== undefined ? { includeIgnored: q.includeIgnored } : {}),
      ...(q.limit !== undefined ? { limit: q.limit } : {}),
      ...(q.cursor !== undefined ? { cursor: q.cursor } : {}),
      changedPaths: [...changedPaths],
    });
    if (!rem.ok) return rem.outcome;
    return {
      ok: true,
      value: sanitizeFsFindAnswer(rem.raw, {
        path: q.path ?? '.',
        cwd: auth.cwd,
        extraDirs: auth.extraDirs,
        limit: q.limit,
        changedPaths,
      }),
    };
  }

  /** Backward durable event paging for external readers (`KernelContext.historyExternal`, U20 / DL-7). */
  sessionHistoryExternal(sessionKey: string, o?: { before?: number; limit?: number }): SessionHistoryPage {
    return historyExternal(this.hub.log, sessionKey, o);
  }

  /**
   * An input a session admitted found it archived (feature `session.archive`): it is back already
   * (the index folds `input.admitted` so), and `session.archived { archived: false }` says so in its
   * log, after that append (never inside it) and only while nothing else changed it since.
   */
  private unarchivedByInput(key: string, seq: number, inputId: string, by: string): void {
    if (this.unarchiveAfter.get(key) !== seq) return;
    this.unarchiveAfter.delete(key);
    // Rolled back with its batch (the row is archived again), or the daemon is stopping: nothing to say.
    if (this.stopped || this.index.archivedAt(key) !== undefined) return;
    try {
      this.hub.append(key, { ts: Date.now(), level: 'detail', audience: 'status', durability: 'durable', body: { t: 'session.archived', archived: false, by, inputId } });
    } catch (err) {
      this.log('warn', `session.archive: ${key}: could not record that input ${inputId} put it back: ${(err as Error).message} (the index has it from the input)`);
    }
  }

  /**
   * A session placed where it was created stays there (PL-3, feature `session.create.place`): a
   * preset or an `instance:` name of an instance on another machine is refused `machine_mismatch`;
   * on another machine, a preset's kind must be one that machine drives (`harness_unavailable`).
   * An `instance:` name must name an instance there (`model_unknown`).
   */
  private checkStaysPlaced(key: string, o: KernelRunOverrides): void {
    const place = this.placeRecord(key);
    const named = o.named?.source === 'instance' ? o.named.name.replace(/^instance:/, '') : undefined;
    const no = (code: string, message: string): never => {
      throw Object.assign(new Error(message), { code });
    };
    const elsewhere = (instance: string): string | undefined => (this.runsElsewhere(instance) ? (this.placeFor(key, instance)?.machine ?? 'another machine') : undefined);
    if (named !== undefined) {
      if (place && !inProcess(place)) {
        if (!this.targetsOf(place.machine).some((t) => t.target === named))
          no(this.o.config.harnesses[named] ? 'machine_mismatch' : 'model_unknown', `instance:${named} is not an instance on ${place.machine}; session ${key} runs there and stays there`);
      } else if (!this.o.config.harnesses[named]) no('model_unknown', `no instance ${named} here`);
      else if (place && elsewhere(named) !== undefined) no('machine_mismatch', `instance:${named} runs on ${elsewhere(named)}; session ${key} runs on ${place.machine} and stays there`);
    }
    if (typeof o.preset === 'string' && place) {
      const p = this.namedRuns.get(o.preset)!;
      const inst = this.o.config.harnesses[p.harness];
      const launch = remoteLaunchOf(inst);
      if (inProcess(place)) {
        if (launch !== undefined || elsewhere(p.harness) !== undefined) no('machine_mismatch', `preset ${o.preset} runs on ${launch?.machine ?? elsewhere(p.harness)}; session ${key} runs here and stays here`);
      } else if (launch) {
        if (launch.machine !== place.machine) no('machine_mismatch', `preset ${o.preset} runs on ${launch.machine}; session ${key} runs on ${place.machine} and stays there`);
        if (!this.targetsOf(place.machine).some((t) => t.target === launch.target)) no('harness_unavailable', `preset ${o.preset} names target ${launch.target}, which ${place.machine} does not drive; session ${key} runs there and stays there`);
      } else if (this.runsElsewhere(p.harness)) no('machine_mismatch', `preset ${o.preset} names a harness on another machine; session ${key} runs on ${place.machine} and stays there`);
      else if (inst && inst.kind !== place.kind && !this.targetsOf(place.machine).some((t) => t.kind === inst.kind))
        no('harness_unavailable', `preset ${o.preset} runs on ${inst.kind}, which ${place.machine} does not drive; session ${key} runs there and stays there`);
    }
  }

  /** The presets their provider gives, in its order, with the model and effort their instance gives when they set none (`KernelContext.runConfig.presets`). */
  private presetViews(): KernelPreset[] {
    const c = this.o.config;
    const machines = this.machines();
    return this.namedRuns.names().flatMap((name) => {
      const p = this.namedRuns.get(name);
      if (!p) return [];
      const inst = c.harnesses[p.harness]!;
      const launch = remoteLaunchOf(inst);
      const rp = p.profile && launch?.profiles ? launch.profiles[p.profile] : undefined;
      const run = agentRun({ model: p.model ?? rp?.model, effort: p.effort ?? rp?.effort }, inst);
      const kind = launch
        ? (machines.find((m) => m.name === launch.machine)?.instances?.find((t) => t.target === launch.target)?.kind ?? inst.kind)
        : inst.kind;
      return [{ name: p.name, harness: inst.name, kind, ...(run.model ? { model: run.model } : {}), ...(run.effort ? { effort: run.effort } : {}), ...(p.profile ? { profile: p.profile } : {}), ...(p.description ? { description: p.description } : {}) }];
    });
  }

  /** The configured harnesses that declare Plan mode, or the owner's profile switch, by display name (each once); with none, the registered kinds that do. */
  private offering(cap: 'plan' | 'ownerProfileSwitch'): string[] {
    const has = (d: RunDeclarations | undefined) => d !== undefined && (cap === 'plan' ? d.modes?.includes('plan') === true : d.ownerProfileSwitch === true);
    const configured = Object.keys(this.o.config.harnesses).map((name) => {
      const a = this.runDeclarations(name);
      return has(a) ? (a!.displayName ?? name) : undefined;
    });
    const names = configured.filter((n) => n !== undefined);
    // None configured has it: the registered kinds that declare it (only Claude Code configured still hears "only on Codex").
    if (!names.length) for (const m of this.harnessRegistry.modules) if (has(m.declares)) names.push(m.declares!.displayName ?? m.kind);
    return [...new Set(names)];
  }

  /** The agents a chat may talk to (`/agent`, `/new @agent`): the configured ones but task agents; the default agent's name when none is. */
  private chatAgents(): string[] {
    const c = this.o.config;
    const names = Object.values(c.agents).filter((a) => a.mode !== 'task').map((a) => a.name);
    return names.length ? names : [c.defaultAgent ?? 'default'];
  }

  /** A click on a wait's button: done as the clicker (an owner or the person waiter), answered with one line where it was clicked. */
  private async waitAction(a: { env: InboundEnvelope; origin: Origin }, w: { waitId: string; op: 'stop' | 'resume' }): Promise<IngressResult> {
    const r = this.waits.action(a.origin, w.waitId, w.op);
    const route = a.env.replyRoute;
    if (route) {
      await this.systemReply({ route, text: r.text, operationId: `waitact:${a.env.channel}:${a.env.account}:${a.env.id}`, sessionKey: `wait:${w.waitId}` }).catch((e: Error) => this.log('warn', `wait button reply failed: ${e.message}`));
    }
    return { accepted: true, action: 'command', origin: a.origin, result: r.ok ? { ok: true } : { ok: false, reason: r.text } };
  }

  /** A request card's route by its key: the owner's DM, or the route of a person who waits on the session. */
  private knownRoute(sessionKey: string, key: string): ReplyRoute | undefined {
    const to = this.ownerRoute();
    if (to && routeKey(to) === key) return to;
    return this.waits.routesOf(sessionKey).find((r) => routeKey(r) === key);
  }

  /** Effective configured and active-host identity layers (excluding `local.principal` and module extras). */
  private ownerIdentityLayers(): readonly (readonly IdentityEntry[])[] {
    if (this.o.policy?.admit) {
      const base = configTable(this.o.config)?.identities ?? [];
      const host = this.router.hostTable();
      return [base, host?.active ? host.table.identities : []];
    }
    return this.router.identityLayers();
  }

  /** Effective configured and active-host owner principal ids (excluding `local.principal`). */
  private configuredOwnerPrincipals(): string[] {
    return ownerPrincipalsOf(this.ownerIdentityLayers());
  }

  /** Distinct owner people and their principals for durable notice feeds (one feed per person). */
  private ownerFeedGroups(): OwnerFeedGroup[] {
    return ownerFeedGroups(this.ownerIdentityLayers(), this.o.config.local.principal);
  }

  /** Principal ids that are owners: effective owner identities (config + active host table) and the local person when labelled owner. */
  private ownerPrincipals(): string[] {
    const local = this.o.config.local.principal;
    return [...new Set([...this.configuredOwnerPrincipals(), ...(local.labels.includes(OWNER_LABEL) ? [local.id] : [])])];
  }

  /** Coarse startup check whether any active non-default reach path exists for `policy.agentOwner` warning (`TN-7`). */
  private hasOwnerReach(): boolean {
    const active = this.ioRules.getPlanningRules({ includeAll: false });
    for (const rule of active) {
      if (rule.source === 'default' || rule.source === 'session') continue;
      if (!rule.on.some((ev) => ev === 'request' || ev === 'approval' || ev === 'question')) continue;
      for (const step of rule.steps) {
        if (step.target.kind === 'inbox' && (step.standing ?? 'answer') === 'answer') return true;
        if (step.target.kind === 'agent' && step.standing === 'answer') {
          if (!this.validateRuleDelegateSession(step.target.sessionKey, 'answer', { checkEnded: true })) return true;
        }
        if (step.target.kind === 'channel' && (step.standing ?? 'answer') === 'answer') {
          const ch = this.channelFor({ channel: step.target.channel, account: step.target.account ?? 'default' });
          const own = this.ownerRoute();
          if (
            ch &&
            (step.target.conversationId !== undefined ||
              (own !== null && own.channel === step.target.channel && own.account === ch.account))
          ) {
            return true;
          }
        }
      }
    }
    return false;
  }

  /**
   * A waited child's covered turn on a person's route (`Lane.mirror`, WN-7): only while that turn
   * runs, and not when it reaches the route already (its reply route, a mirror, a request's card).
   */
  private mirrorableForWait(child: string, turnId: string, route: ReplyRoute): boolean {
    const turn = this.hub.snapshot(child).turn;
    if (!this.lanes.get(child) || !turn || turn.turnId !== turnId || !this.channelFor(route)) return false;
    const k = routeKey(route);
    return !((turn.replyRoute && routeKey(turn.replyRoute) === k) || turn.deliveries.some((d) => routeKey(d) === k));
  }

  private mirrorForWait(child: string, turnId: string, route: ReplyRoute): boolean {
    if (!this.mirrorableForWait(child, turnId, route)) return false;
    this.lanes.get(child)!.mirror(turnId, route);
    return true;
  }

  /** One plain line of a wait (its end, a digest line) through the outbox: once per operationId, whatever it settles (WN-2). */
  private async sendWaitLine(route: ReplyRoute, l: { operationId: string; sessionKey: string; text: string; actions?: { id: string; label: string }[] }): Promise<void> {
    const ch = this.channelFor(route);
    if (!ch) {
      this.log('warn', `wait line ${l.operationId}: no channel for ${routeKey(route)}; it stays in the feed only`);
      return;
    }
    await this.outbox.send(ch.adapter, {
      operationId: l.operationId,
      sessionKey: l.sessionKey,
      route: { ...route, account: ch.account },
      msg: { text: l.text, ...(l.actions?.length ? { actions: l.actions } : {}) },
      kind: 'notice',
      exitChecked: true,
    });
  }

  /**
   * Closed operation set for witnessed hand-opened terminal sessions (`RF-19`).
   * Anything outside this set (e.g., `wait.*`, `schedule.*`, `request.appointed.reply`, `command`)
   * is refused with `forbidden` and `detail: { reason: 'terminal_session' }`.
   */
  private static readonly OBSERVED_OPS = new Set([
    'caller.whoami',
    'listen.add',
    'listen.next',
    'listen.list',
    'listen.stop',
    'listen.consent',
    'listen.timer.add',
    'listen.timer.list',
    'listen.timer.cancel',
    'listen.timer.pause',
    'listen.timer.resume',
    'session.tell',
    'session.ask',
    'agents.list',
    'session.read',
    'items.list',
    'rules.list',
    'rules.add',
    'rules.remove',
    'rules.test',
  ]);

  /**
   * Single shared auth & scope enforcer for both local `session.hello` connections (`machineId: null`)
   * and remote executor `ExecRpc` calls (`machineId: 'm_...'`, bearer token or witnessed `as`).
   * Enforces `HX-3`, `HX-12`, `SC-3`, `RF-16`, and `RF-19`.
   */
  async handleSessionRpc(
    auth: string | { token?: string; as?: { session: string; harness?: string } },
    op: string,
    body: unknown,
    ctx: { machineId: string | null; signal?: AbortSignal },
  ): Promise<Outcome> {
    if (this.stopped) return { ok: false, code: 'host_unreachable', message: 'daemon is stopping', retryable: true };
    const who = this.callerOf(auth, ctx);
    if (!who.ok) return who;
    const caller = who.caller;
    if (caller.observed && !Gateway.OBSERVED_OPS.has(op)) {
      return {
        ok: false,
        code: 'forbidden',
        message: `operation ${op} is not allowed for terminal sessions`,
        retryable: false,
        detail: { reason: 'terminal_session' },
      };
    }
    return this.serveSessionRpc(caller, op, body, ctx);
  }

  private callerOf(
    auth: string | { token?: string; as?: { session: string; harness?: string } },
    ctx: { machineId: string | null },
  ):
    | {
        ok: true;
        caller: {
          session: string;
          agent: string | undefined;
          observed: boolean;
          isolated: boolean;
          machineId: string | null;
          via: 'token' | 'process';
          harness?: string;
        };
      }
    | { ok: false; code: string; message: string; retryable: boolean; detail?: Record<string, unknown> } {
    const req = typeof auth === 'string' ? { token: auth } : auth;
    const hasToken = req.token !== undefined;
    const hasAs = req.as !== undefined;
    if (hasToken === hasAs) {
      return {
        ok: false,
        code: 'bad_request',
        message: 'session RPC requires exactly one of token or as',
        retryable: false,
      };
    }

    if (req.token !== undefined) {
      const row = this.sessionTokens.verify(req.token, ctx.machineId);
      if (!row) {
        return { ok: false, code: 'unauthorized', message: 'invalid, revoked, or wrong-machine session token', retryable: false };
      }
      const S = row.session_key;
      if (!this.isOurSession(S) || !this.sessionExists(S) || this.isSessionEnded(S)) {
        return { ok: false, code: 'unauthorized', message: `session ${S} does not exist or is closed`, retryable: false };
      }
      const isolated = this.moduleSessionIsolated.get(S) === true || this.isSharedListenSession(S);
      const agent = this.agentOfSession(S) ?? (row.agent || undefined);
      return {
        ok: true,
        caller: { session: S, agent, observed: false, isolated, machineId: ctx.machineId, via: 'token' },
      };
    }

    const as = req.as!;
    const S = as.session;
    if (!S) {
      return { ok: false, code: 'bad_request', message: 'witnessed session RPC requires a non-empty session', retryable: false };
    }
    const provided = this.providedOf(S);
    if (!provided) {
      return {
        ok: false,
        code: 'forbidden',
        message: `session ${S} is not a module-provided observed session`,
        retryable: false,
      };
    }
    if (!ctx.machineId) {
      return { ok: false, code: 'unauthorized', message: 'witnessed session RPC requires an approved machineId', retryable: false };
    }
    if (!this.isExecutorMachineApproved(ctx.machineId)) {
      return { ok: false, code: 'unauthorized', message: `machine ${ctx.machineId} is not approved`, retryable: false };
    }
    const place = this.placeFor(S, provided.adapter.id, provided);
    if (place?.machineId !== undefined) {
      if (place.machineId !== ctx.machineId) {
        return { ok: false, code: 'unauthorized', message: `session ${S} does not belong to machine ${ctx.machineId}`, retryable: false };
      }
    } else {
      const prefix = `${provided.agent.name}:${ctx.machineId}/`;
      if (!S.startsWith(prefix) || S.length === prefix.length) {
        return { ok: false, code: 'unauthorized', message: `session ${S} does not belong to machine ${ctx.machineId}`, retryable: false };
      }
    }
    if (this.isSessionEnded(S)) {
      return { ok: false, code: 'unauthorized', message: `session ${S} does not exist or is closed`, retryable: false };
    }
    const isolated = this.moduleSessionIsolated.get(S) === true || this.isSharedListenSession(S);
    return {
      ok: true,
      caller: {
        session: S,
        agent: provided.agent.name,
        observed: true,
        isolated,
        machineId: ctx.machineId,
        via: 'process',
        ...(as.harness !== undefined && as.harness !== '' ? { harness: as.harness } : {}),
      },
    };
  }

  private async serveSessionRpc(
    caller: {
      session: string;
      agent: string | undefined;
      observed: boolean;
      isolated: boolean;
      machineId: string | null;
      via: 'token' | 'process';
      harness?: string;
    },
    op: string,
    body: unknown,
    ctx: { machineId: string | null; signal?: AbortSignal },
  ): Promise<Outcome> {
    const S = caller.session;
    if (op === 'caller.whoami') {
      const machine =
        caller.machineId !== null
          ? (this.executorMachineName(caller.machineId) ?? this.placement(S)?.machine ?? caller.machineId)
          : LOCAL_MACHINE;
      const value: CallerWhoamiAnswer = {
        session: S,
        agent: caller.agent ?? null,
        machine,
        scope: 'session',
        isolated: caller.isolated,
        via: caller.via,
        ...(caller.harness !== undefined ? { harness: caller.harness } : {}),
        limits: this.listen.callerLimits(S),
      };
      return { ok: true, value };
    }
    if (caller.isolated) {
      return {
        ok: false,
        code: 'forbidden',
        message: `session ${S} is isolated or shared; only caller.whoami is allowed`,
        retryable: false,
      };
    }

    const origin = agentOrigin(S, caller.agent);
    const raw = isPlainObject(body) ? body : undefined;
    if (!raw) {
      return { ok: false, code: 'bad_request', message: `${op} requires an object payload`, retryable: false };
    }
    const nonRetryable = (o: Outcome): Outcome => (o.ok || o.retryable !== undefined ? o : { ...o, retryable: false });
    const badSchema = (schema: Parameters<typeof check>[0], value: unknown): Outcome => ({
      ok: false,
      code: 'bad_request',
      message: errors(schema, value).slice(0, 3).join('; ') || `invalid ${op} payload`,
      retryable: false,
    });

    switch (op) {
      case 'listen.add': {
        const payload = { ...raw, target: raw.target ?? S };
        if (!check(ListenAddRequest, payload)) return badSchema(ListenAddRequest, payload);
        if (payload.target !== S) return { ok: false, code: 'forbidden', message: `session ${S} may only operate ${S}`, retryable: false };
        return nonRetryable(await this.listen.add(origin, payload));
      }
      case 'listen.next': {
        const payload = { ...raw, target: raw.target ?? S };
        if (!check(ListenNextRequest, payload)) return badSchema(ListenNextRequest, payload);
        if (payload.target !== S) return { ok: false, code: 'forbidden', message: `session ${S} may only operate ${S}`, retryable: false };
        const clampedPayload =
          payload.waitMs !== undefined
            ? { ...payload, waitMs: Math.min(payload.waitMs, EXEC_RPC_LIMITS.maxPollWaitMs) }
            : payload;
        return nonRetryable(await this.listen.next(origin, clampedPayload, ctx.signal));
      }
      case 'listen.list': {
        const payload = { ...raw, target: raw.target ?? S };
        if (!check(ListenListRequest, payload)) return badSchema(ListenListRequest, payload);
        if (payload.target !== S) return { ok: false, code: 'forbidden', message: `session ${S} may only operate ${S}`, retryable: false };
        return nonRetryable(this.listen.list(origin, payload));
      }
      case 'listen.stop': {
        if (!check(ListenStopRequest, raw)) return badSchema(ListenStopRequest, raw);
        return nonRetryable(await this.listen.stopListener(origin, raw));
      }
      case 'listen.consent': {
        const payload = { ...raw, target: raw.target ?? S };
        if (!check(ListenConsentRequest, payload)) return badSchema(ListenConsentRequest, payload);
        if (payload.target !== S) return { ok: false, code: 'forbidden', message: `session ${S} may only operate ${S}`, retryable: false };
        return nonRetryable(await this.listen.consent(origin, payload));
      }
      case 'listen.timer.add': {
        const payload = { ...raw, target: raw.target ?? S };
        if (!check(ListenTimerAddRequest, payload)) return badSchema(ListenTimerAddRequest, payload);
        if (payload.target !== S) return { ok: false, code: 'forbidden', message: `session ${S} may only operate ${S}`, retryable: false };
        return nonRetryable(await this.listen.addTimer(origin, payload));
      }
      case 'listen.timer.list': {
        const payload = { ...raw, target: raw.target ?? S };
        if (!check(ListenTimerListRequest, payload)) return badSchema(ListenTimerListRequest, payload);
        if (payload.target !== S) return { ok: false, code: 'forbidden', message: `session ${S} may only operate ${S}`, retryable: false };
        return nonRetryable(this.listen.listTimers(origin, payload));
      }
      case 'listen.timer.cancel': {
        if (!check(ListenTimerCancelRequest, raw)) return badSchema(ListenTimerCancelRequest, raw);
        return nonRetryable(await this.listen.cancelTimer(origin, raw));
      }
      case 'listen.timer.pause': {
        if (!check(ListenTimerPauseRequest, raw)) return badSchema(ListenTimerPauseRequest, raw);
        return nonRetryable(await this.listen.pauseTimer(origin, raw));
      }
      case 'listen.timer.resume': {
        if (!check(ListenTimerResumeRequest, raw)) return badSchema(ListenTimerResumeRequest, raw);
        return nonRetryable(await this.listen.resumeTimer(origin, raw));
      }
      case 'session.tell': {
        if (!check(SessionTellRequest, raw)) return badSchema(SessionTellRequest, raw);
        return nonRetryable(await this.listen.tell(origin, raw));
      }
      case 'session.ask': {
        if (!check(SessionAskRequest, raw)) return badSchema(SessionAskRequest, raw);
        return nonRetryable(await this.listen.ask(origin, raw));
      }
      case 'agents.list': {
        return { ok: true, value: this.agentsList(caller) };
      }
      case 'session.read': {
        if (!check(SessionReadQuery, raw)) return badSchema(SessionReadQuery, raw);
        return nonRetryable(await this.sessionReadAsAgent(caller, raw));
      }
      case 'items.list': {
        if (!check(ItemsListQuery, raw)) return badSchema(ItemsListQuery, raw);
        if (raw.sessionKey !== undefined && raw.sessionKey !== S) {
          return { ok: false, code: 'forbidden', message: `session ${S} may only list its own items (RF-23)`, retryable: false };
        }
        const quota = this.listen.manager.takeReadQuota(S);
        if (!quota.ok) return { ok: false, code: 'rate_limited', message: quota.message, retryable: true, detail: { reason: 'rate_limited', retryAt: quota.retryAt } };
        return nonRetryable(this.ioItems.listOfSession(S, raw));
      }
      case 'rules.list': {
        if (!check(RulesListArgsSchema, raw)) return badSchema(RulesListArgsSchema, raw);
        const standing = this.checkSessionOwnerStanding(S);
        if (!standing.ok) return { ok: false, code: standing.code, message: standing.message, retryable: false };
        const rules = this.ioRules.listForSession(S, raw.includeAll === true ? { includeAll: true } : undefined);
        return { ok: true, value: { rules, places: describePlaces(rulePlaces(rules), this.placeSources) } };
      }
      case 'rules.add': {
        if (!check(RulesAddArgs, raw)) return badSchema(RulesAddArgs, raw);
        const standing = this.checkSessionOwnerStanding(S);
        if (!standing.ok) return { ok: false, code: standing.code, message: standing.message, retryable: false };
        return nonRetryable(this.ioRules.addForSession(S, raw.rule));
      }
      case 'rules.remove': {
        if (!check(RulesRemoveArgs, raw)) return badSchema(RulesRemoveArgs, raw);
        const standing = this.checkSessionOwnerStanding(S);
        if (!standing.ok) return { ok: false, code: standing.code, message: standing.message, retryable: false };
        const res = this.ioRules.removeForSession(S, raw.ruleId);
        if (res.ok && (res.value as RulesRemoveResult).removed === true) {
          await this.ioRuleEngine.onRuleRemoved(raw.ruleId);
        }
        return nonRetryable(res);
      }
      case 'rules.test': {
        if (!check(RulesTestArgs, raw)) return badSchema(RulesTestArgs, raw);
        const standing = this.checkSessionOwnerStanding(S);
        if (!standing.ok) return { ok: false, code: standing.code, message: standing.message, retryable: false };
        return nonRetryable(this.ioRules.testForSession(S, raw.sample));
      }
      case 'wait.add': {
        const payload = { ...raw, waiter: raw.waiter ?? { session: S } };
        if (!check(WaitAddRequest, payload)) return badSchema(WaitAddRequest, payload);
        if (!payload.waiter || !('session' in payload.waiter) || payload.waiter.session !== S) {
          return { ok: false, code: 'forbidden', message: `session ${S} may only name { session: ${S} } as waiter`, retryable: false };
        }
        return nonRetryable(await this.waits.add(origin, payload));
      }
      case 'wait.list': {
        if (raw.waiter !== undefined && raw.waiter !== S) {
          return { ok: false, code: 'forbidden', message: `session ${S} may only list waits for ${S}`, retryable: false };
        }
        if (raw.child !== undefined && (typeof raw.child !== 'string' || !raw.child)) {
          return { ok: false, code: 'bad_request', message: 'wait.list child must be a non-empty string', retryable: false };
        }
        return nonRetryable(
          this.waits.list(origin, {
            ...(typeof raw.child === 'string' ? { child: raw.child } : {}),
            waiter: S,
          }),
        );
      }
      case 'wait.remove': {
        if (typeof raw.waitId !== 'string' || !raw.waitId) {
          return { ok: false, code: 'bad_request', message: 'wait.remove requires waitId', retryable: false };
        }
        return nonRetryable(this.waits.remove(origin, raw.waitId));
      }
      case 'wait.resume': {
        if (typeof raw.waitId !== 'string' || !raw.waitId) {
          return { ok: false, code: 'bad_request', message: 'wait.resume requires waitId', retryable: false };
        }
        return nonRetryable(this.waits.resume(origin, raw.waitId));
      }
      case 'schedule.put': {
        if (!isPlainObject(raw.schedule)) {
          return { ok: false, code: 'bad_request', message: 'schedule.put requires a schedule object', retryable: false };
        }
        const draftRaw = raw.schedule;
        // P0-1 (SC-3): unconditionally forbid message/host actions and any route on session-token schedule calls.
        if (draftRaw.action === 'message' || draftRaw.action === 'host') {
          return { ok: false, code: 'forbidden', message: `session ${S} cannot set ${draftRaw.action} schedules`, retryable: false };
        }
        if (draftRaw.action !== undefined && draftRaw.action !== 'turn') {
          return { ok: false, code: 'bad_request', message: 'invalid schedule action', retryable: false };
        }
        if (draftRaw.route !== undefined) {
          return { ok: false, code: 'forbidden', message: 'a route cannot be set on a session-scoped schedule (SC-3)', retryable: false };
        }
        if (draftRaw.target !== undefined) {
          if (!isPlainObject(draftRaw.target) || draftRaw.target.sessionKey !== S) {
            return { ok: false, code: 'forbidden', message: `a schedule of yours starts turns in your own session (${S}) only`, retryable: false };
          }
        }
        const normalized = { ...draftRaw, action: 'turn' as const, target: { sessionKey: S } };
        if (!check(ScheduleDraft, normalized)) return badSchema(ScheduleDraft, normalized);
        const r = await this.agentSchedule(S, normalized, undefined);
        return r.ok
          ? { ok: true, value: { schedule: r.schedule } }
          : { ok: false, code: r.code === 'invalid' ? 'bad_request' : r.code, message: r.message, retryable: false };
      }
      case 'schedule.list': {
        if (raw.sessionKey !== undefined) {
          if (typeof raw.sessionKey !== 'string' || !raw.sessionKey) {
            return { ok: false, code: 'bad_request', message: 'schedule.list sessionKey must be a non-empty string', retryable: false };
          }
          if (raw.sessionKey !== S) {
            return { ok: false, code: 'forbidden', message: `session ${S} may only list its own schedules`, retryable: false };
          }
        }
        const schedules = this.listSchedules(S).filter((s) => s.target?.sessionKey === S || s.createdBy === `session:${S}`);
        return { ok: true, value: { schedules } };
      }
      case 'schedule.remove': {
        if (typeof raw.scheduleId !== 'string' || !raw.scheduleId) {
          return { ok: false, code: 'bad_request', message: 'schedule.remove requires scheduleId', retryable: false };
        }
        const r = await this.removeSchedule(origin, raw.scheduleId);
        return r.ok
          ? { ok: true, value: { scheduleId: raw.scheduleId, removed: r.removed } }
          : { ok: false, code: r.code, message: r.message, retryable: false };
      }
      case 'command': {
        if (!isPlainObject(raw.command) || raw.command.type !== 'resolve') {
          return {
            ok: false,
            code: 'forbidden',
            message: 'session tokens may only send resolve commands',
            retryable: false,
          };
        }
        const cmd = raw.command;
        if (cmd.onBehalfOf !== undefined) {
          return {
            ok: false,
            code: 'forbidden',
            message: 'onBehalfOf is forbidden for session callers',
            retryable: false,
          };
        }
        if (!check(ClientCommandSchema, cmd)) return badSchema(ClientCommandSchema, cmd);
        if ('passOn' in cmd && cmd.passOn === true) {
          if ('decision' in cmd && cmd.decision !== undefined) {
            return { ok: false, code: 'bad_request', message: 'cannot combine passOn and decision', retryable: false };
          }
        } else if (!('decision' in cmd) || cmd.decision === undefined) {
          return { ok: false, code: 'bad_request', message: 'resolve requires decision or passOn: true', retryable: false };
        }
        return nonRetryable(await this.ioRuleEngine.resolveFromSessionCaller(S, cmd as SessionResolveCmd));
      }
      case 'request.appointed.reply': {
        if (!check(AppointedReplyArgs, raw)) return badSchema(AppointedReplyArgs, raw);
        return nonRetryable(await compatRequestAppointedReply(this.ioRuleEngine, this.requestWait, S, raw));
      }
      default:
        return { ok: false, code: 'forbidden', message: `operation ${op} is not allowed for session tokens`, retryable: false };
    }
  }

  private isExecutorMachineApproved(machineId: string): boolean {
    try {
      const hasTable = this.records.db
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'module_executors_machines'")
        .get();
      if (!hasTable) return true;
      const row = this.records.db
        .prepare("SELECT state FROM module_executors_machines WHERE tenant = '' AND machine_id = ?")
        .get(machineId) as { state: string } | undefined;
      return row?.state === 'approved';
    } catch {
      return false;
    }
  }

  private executorBindingEsid(bid: string): string | undefined {
    try {
      const hasTable = this.records.db
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'module_executors_sessions'")
        .get();
      if (!hasTable) return undefined;
      const row = this.records.db
        .prepare('SELECT esid FROM module_executors_sessions WHERE bid = ?')
        .get(bid) as { esid: string | null } | undefined;
      return row?.esid ?? undefined;
    } catch {
      return undefined;
    }
  }

  private executorMachineName(machineId: string): string | undefined {
    try {
      const hasTable = this.records.db
        .prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'module_executors_machines'")
        .get();
      if (!hasTable) return undefined;
      const row = this.records.db
        .prepare("SELECT name FROM module_executors_machines WHERE tenant = '' AND machine_id = ?")
        .get(machineId) as { name: string } | undefined;
      return row?.name;
    } catch {
      return undefined;
    }
  }

  /** Whether `target` names a known session (or has an active listener / consent record). */
  private knownListenTarget(target: string): boolean {
    if (this.listedSession(target) || this.index.get(target) !== undefined) return true;
    if (this.listen.manager.activeListeners(target).length > 0) return true;
    return this.listen.manager.getConsent(target).state !== 'none';
  }

  /** Whether `target` is a hosted session (local/remote headless or hosted pane `origin: 'pane'`) eligible for direct self-wake timers. */
  private isHostedTarget(target: string): boolean {
    if (this.isObservedSession(target) || target.startsWith('observe:')) return false;
    if (this.knownListenTarget(target)) return true;
    if (target.startsWith('run:') || this.index.archivedAt(target) !== undefined) return false;
    try {
      const a = this.pickAgent(target, undefined);
      return a.configured && !this.moduleAgents.has(a.name);
    } catch {
      return false;
    }
  }

  /** Whether `machine` currently has a live connection (`local` / `undefined` is always live). */
  private isMachineLive(machine: string | undefined): boolean {
    if (!machine || machine === LOCAL_MACHINE) return true;
    const m = this.machines().find((x) => x.name === machine);
    return m?.state === 'ready';
  }

  /**
   * Classify whether a hosted session can be resumed for a due follow-up timer (aligned with
   * `adoptRunningTurns` on `endedAt`). Approved offline remote machines are resumable so the
   * wake enters `Lane`'s away gate; revoked/missing machines settle cleanly as `machine_revoked`.
   */
  private canResumeForTimer(target: string): TimerResumeCheck {
    const row = this.index.get(target);
    if (row?.endedAt !== undefined) return { resumable: false, reason: 'session_ended' };
    if (target.startsWith('run:') && !this.lanes.has(target)) return { resumable: false, reason: 'session_ended' };
    if (this.index.archivedAt(target) !== undefined) return { resumable: false, reason: 'session_archived' };
    if (this.isSharedListenSession(target)) return { resumable: false, reason: 'shared_session' };
    try {
      this.pickAgent(target, undefined);
    } catch (e) {
      if (e instanceof LaneUnavailableError && e.code === 'agent_unavailable') {
        return { resumable: false, reason: 'agent_unavailable' };
      }
    }
    const snap = this.hub.snapshot(target);
    const placement = this.placementOf(target, snap.harness, row);
    if (placement.machine && placement.machine !== LOCAL_MACHINE) {
      const m = this.machines().find((x) => x.name === placement.machine);
      if (!m) return { resumable: false, reason: 'machine_revoked' };
    }
    return { resumable: true };
  }

  /**
   * Whether an admitted input resets the target session's consecutive self-wake streak (§3.3):
   * - Identified human input (`isPersonHere`) NOT from `deliverListenPaneLine` and NOT `origin.self`,
   * - External webhook / channel / provider watch trigger (never agent-to-agent `tell`/`ask`/`a2a`,
   *   and never internal `agentEvent` / `schedule` watches including `origin.adapter === 'watch'` digests),
   * - Owner- or host-created timer or schedule (`madeBy`/`createdBy` not starting with `'session:'`).
   */
  private shouldResetSelfWakeStreak(input: InputRecord): boolean {
    if (input.origin.self === true) return false;
    if (input.channelContext?.listenPaneLine === true) return false;
    if (input.origin.adapter === 'agent-event') return false;
    if (isPersonHere(input)) return true;
    if (input.origin.kind === 'agent' || input.origin.kind === 'peer') return false;
    const src = input.source?.kind;
    if (src === 'inbox_wake' || src === 'a2a' || src === 'agent_send' || src === 'conversation_relay' || src === 'task_handoff') return false;
    if (src === 'webhook' || src === 'pr_event' || src === 'extension_event' || src === 'channel') return true;
    if (src === 'timer') {
      const madeBy = typeof input.channelContext?.madeBy === 'string' ? input.channelContext.madeBy : undefined;
      if (madeBy !== undefined) return !madeBy.startsWith('session:');
      const createdBy = typeof input.channelContext?.createdBy === 'string' ? input.channelContext.createdBy : undefined;
      if (createdBy !== undefined) return !createdBy.startsWith('session:');
      return false;
    }
    if (typeof input.channelContext?.watch === 'string') {
      if (input.origin.adapter === 'agent-event' || input.origin.adapter === 'schedule') return false;
      const watchId = input.channelContext.watch;
      const w = this.watches.registry.get(watchId) ?? this.watches.registry.bindingDigest(watchId);
      if (w) {
        const kind = watchSourceKind(w.source);
        return kind === 'channel' || kind === 'provider' || kind === 'webhook';
      }
      if (input.origin.adapter === 'watch') {
        const ws = typeof input.channelContext.watchSource === 'string' ? input.channelContext.watchSource : '';
        if (!ws || ws.startsWith('agentEvent:') || ws.startsWith('agent-event:') || ws.startsWith('schedule:')) return false;
      }
      return true;
    }
    return false;
  }

  /**
   * RF-16: true when `target` is a shared conversation (group/channel or non-owner human participants).
   * Agent tells, asks, and automatic push delivery are refused for shared conversations.
   */
  private isSharedListenSession(target: string): boolean {
    if (target.includes(':group:') || target.includes(':channel:')) return true;
    const ownerList = this.ownerPrincipals();
    const owners = new Set(ownerList);
    const lane = this.lanes.get(target);
    if (lane) {
      const participants = lane.participants();
      if (participants.some((p) => !p.isBot && (p.principal === undefined || !owners.has(p.principal)))) return true;
    }
    // The log is read once: what was read is kept per session, and a later call reads on from there. Seqs only grow
    // (a compaction raises the floor, nothing is rewritten), so the kept answer holds until the owners change.
    const ownersKey = [...owners].sort().join('\n');
    const log = this.hub.log;
    const head = log.head(target);
    let read = this.sharedRead.get(target);
    if (!read || read.owners !== ownersKey || head < read.cursor) read = { owners: ownersKey, cursor: log.floor(target), shared: false };
    while (!read.shared && read.cursor < head) {
      const batch = log.read(target, read.cursor, 500);
      if (!batch.length) break;
      for (const e of batch) {
        if (e.body.t !== 'input.admitted') continue;
        const o = e.body.input?.origin;
        if (o?.kind === 'human' && (o.principal === null || o.principal === undefined || !owners.has(o.principal.id))) {
          read.shared = true;
          break;
        }
      }
      read.cursor = batch[batch.length - 1]!.seq;
    }
    this.sharedRead.set(target, read);
    return read.shared;
  }

  /** Metadata about `target` for `KernelListen` (observed pane vs hosted, pane identity, harness kind). */
  private listenTargetInfo(target: string): TargetInfo | undefined {
    const row = this.index.get(target);
    const observed = this.isObservedSession(target, row);
    const bound = this.observeBound(target, row);
    const snap = this.hub.snapshot(target);
    const placement = this.placementOf(target, snap.harness, row);
    const pane = bound?.observe.pane ?? placement.pane;
    const machine = placement.machine;
    const harnessKind = placement.harness?.kind;
    if (!observed && !pane && !harnessKind && !this.listedSession(target)) return undefined;
    // Derive exit-wake capability from the registered HarnessModule declaration (no vendor names in kernel).
    const mod = harnessKind ? this.harnessRegistry.get(harnessKind) : undefined;
    const supportsExit = observed && !harnessKind ? false : mod?.listenExit !== false;
    const projected = !observed || this.lanes.has(target);
    return {
      observed,
      projected,
      supportsExit,
      ended: row?.endedAt !== undefined,
      ...(pane ? { pane } : {}),
      ...(machine ? { machine } : {}),
      ...(harnessKind ? { harnessKind } : {}),
    };
  }

  /**
   * Deliver a batched wake as ONE queued `system` input to a hosted session (WN-3) with
   * `inbox_wake` source, hop propagation, deterministic `inputId`, and atomic SQLite commit
   * of `input.admitted` + `listen_items.state = 'delivered'` inside `Hub.batch`.
   */
  private async deliverListenSystemInput(
    target: string,
    text: string,
    items: ListenItem[],
    markDelivered?: () => void,
  ): Promise<'delivered' | 'deferred' | 'dead'> {
    if (this.index.get(target)?.endedAt !== undefined) return 'dead';
    if (target.startsWith('run:') && !this.lanes.has(target)) return 'dead';
    let lane: Lane;
    try {
      lane = this.lanes.get(target) ?? (await this.laneAfterClose(target));
    } catch (e) {
      if (
        e instanceof LaneUnavailableError &&
        (e.code === 'agent_unavailable' || e.code === 'launch_conflict' || e.code === 'not_found')
      ) {
        return 'dead';
      }
      return 'deferred';
    }
    const maxHop = items.reduce((m, i) => Math.max(m, i.hop ?? 0), 0);
    const sortedIds = items.map((i) => i.id).sort();
    const inputId =
      sortedIds.length === 1
        ? `wake:${sortedIds[0]}`
        : `wake:${createHash('sha256').update(`${target}:${sortedIds.join(',')}`).digest('hex').slice(0, 24)}`;
    const input: InputRecord = {
      inputId,
      origin: {
        kind: 'system',
        principal: { id: 'system:listen', labels: ['system'] },
        evidence: 'device_only',
        via: 'listen',
        adapter: 'listen',
      },
      content: [{ type: 'text', text }],
      replyRoute: this.homeRoute(target) ?? localRoute(target),
      source: { kind: 'inbox_wake', hop: maxHop + 1 },
      channelContext: { channel: 'listen' },
    };
    const r = await lane.command(
      { type: 'input', sessionKey: target, input, mode: 'queue' },
      markDelivered
        ? {
            decided: (res) => {
              if (res.ok) markDelivered();
            },
          }
        : undefined,
    );
    if (r.ok) return 'delivered';
    if (r.reason === 'not_found' || r.reason === 'session_ended' || r.reason === 'observe_gone') return 'dead';
    return 'deferred';
  }

  /**
   * Deliver ONE IO rule `kind === 'request'` item directly as a queued hosted `system` input
   * (`WN-3` atomic `Hub.batch` committing `input.admitted` + `listen_items.state = 'delivered'`,
   * carrying causal `delegationChain`, deterministic `inputId`, and `origin.adapter = 'rule'`).
   */
  private async deliverRuleSystemInput(
    target: string,
    item: ListenItem,
    meta: RuleListenItemMeta,
    markDelivered: () => void,
  ): Promise<'delivered' | 'deferred' | 'dead'> {
    if (this.stopped) return 'deferred';
    const failAnswer = (reason: string): 'dead' => {
      if (meta.standing === 'answer') {
        this.ioRuleEngine.onRuleItemDeliveryFailed(meta.inputId, reason);
      }
      return 'dead';
    };
    if (this.index.get(target)?.endedAt !== undefined) return failAnswer('session_ended');
    if (target.startsWith('run:') && !this.lanes.has(target)) return failAnswer('session_ended');
    if (this.index.archivedAt(target) !== undefined) return failAnswer('session_archived');
    if (this.isSharedListenSession(target) || this.moduleSessionIsolated.get(target) === true) {
      return failAnswer('delegate_ineligible');
    }
    if (this.hasObservedTerminal(target)) {
      // Observed / hand-resumed terminals NEVER take `standing: 'answer'`, and `standing: 'observe'`
      // stays pending for `listen.next` pull or echo-consented `line` delivery (`RF-17`).
      return meta.standing === 'answer' ? failAnswer('delegate_ineligible') : 'deferred';
    }
    let lane: Lane;
    try {
      lane = this.lanes.get(target) ?? (await this.laneAfterClose(target));
    } catch (e) {
      const reason = e instanceof LaneUnavailableError ? e.code : 'unavailable';
      if (
        e instanceof LaneUnavailableError &&
        (e.code === 'agent_unavailable' || e.code === 'launch_conflict' || e.code === 'not_found')
      ) {
        return failAnswer(reason);
      }
      return meta.standing === 'answer' ? failAnswer(reason) : 'deferred';
    }
    if (meta.standing === 'answer' && !this.ioRuleEngine.isGrantInputActive(meta.inputId)) {
      return 'dead';
    }
    const input: InputRecord = {
      inputId: meta.inputId,
      origin: {
        kind: 'system',
        principal: { id: 'system:rule', labels: ['system'] },
        evidence: 'device_only',
        via: `rule:${meta.ruleId}`,
        adapter: 'rule',
      },
      content: [{ type: 'text', text: item.body ?? item.summary }],
      replyRoute: localRoute(target),
      source: { kind: 'inbox_wake', hop: (item.hop ?? 0) + 1 },
      channelContext: { channel: 'local' },
      ...(meta.delegationChain && meta.delegationChain.length > 0
        ? { delegationChain: [...meta.delegationChain] }
        : {}),
    };
    const r = await lane.command(
      { type: 'input', sessionKey: target, input, mode: 'queue' },
      {
        decided: (res) => {
          if (res.ok) markDelivered();
        },
      },
    );
    if (r.ok) return 'delivered';
    if (
      r.reason === 'not_found' ||
      r.reason === 'session_ended' ||
      r.reason === 'observe_gone' ||
      r.reason === 'read_only' ||
      r.reason === 'terminal_owner_only'
    ) {
      return failAnswer(r.reason);
    }
    return meta.standing === 'answer' ? failAnswer(r.reason) : 'deferred';
  }

  /** Whether `origin` carries owner standing for timers/schedules (owner principal, host connection, or system config). */
  private isOwnerStanding(origin: Origin): boolean {
    if (origin.kind === 'peer') return false;
    if (isHostOrigin(origin) || (origin.kind === 'system' && origin.adapter === 'config')) return true;
    const owners = this.ownerPrincipals();
    return this.ownerOrHost(origin, owners);
  }

  /**
   * Latest verified logged `turn.started.run.profile` for `target`, scanning backwards from the log head.
   * Ignores any `turn.started` whose `turn.completed` ended in `start_failed` or failed/ambiguous with
   * zero consumed inputs so an unstarted turn can never escalate or corrupt wake standing.
   */
  private sessionLastLoggedProfile(target: string): string | undefined {
    const log = this.hub.log;
    const head = log.head(target);
    const floor = log.floor(target);
    const consumedTurns = new Set<string>();
    const startFailedTurns = new Set<string>();
    const failedOrAmbiguousTurns = new Set<string>();
    for (let to = head; to > floor; to -= HOLDER_SCAN) {
      const from = Math.max(floor, to - HOLDER_SCAN);
      const events = log.read(target, from, to - from).filter((e) => e.seq <= to);
      for (let i = events.length - 1; i >= 0; i--) {
        const b = events[i]!.body;
        if (b.t === 'input.consumed') {
          consumedTurns.add(b.turnId);
        } else if (b.t === 'turn.completed') {
          if (b.error?.code === 'start_failed') startFailedTurns.add(b.turnId);
          else if (b.status === 'failed' || b.status === 'ambiguous') failedOrAmbiguousTurns.add(b.turnId);
        } else if (b.t === 'turn.started' && b.run?.profile) {
          const unstarted = startFailedTurns.has(b.turnId) || (failedOrAmbiguousTurns.has(b.turnId) && !consumedTurns.has(b.turnId));
          if (!unstarted) return b.run.profile;
        }
      }
    }
    return undefined;
  }

  /** Current open/last verified profile of `target` and whether its harness fixes profile at launch. */
  private sessionOpenProfile(target: string): { open: boolean; profile?: string; fixedProfile: boolean } {
    const forcedIsolated = this.moduleSessionIsolated.get(target) === true;
    const lane = this.lanes.get(target);
    const openProf = lane?.openProfile();
    const lastProf = openProf ?? lane?.lastProfile() ?? this.sessionLastLoggedProfile(target);
    const canSwitch = lane?.canSwitchProfileMidSession();
    let fixedProfile = false;
    if (canSwitch !== undefined) {
      fixedProfile = !canSwitch;
    } else if (openProf !== undefined) {
      // Fail closed while a session is open and harness caps are unprobed/assumed (e.g. remote before hello.inventory).
      fixedProfile = true;
    } else {
      const info = this.listenTargetInfo(target);
      if (info?.observed) fixedProfile = true;
    }
    return {
      open: openProf !== undefined,
      ...(forcedIsolated ? { profile: 'restricted' } : lastProf !== undefined ? { profile: lastProf } : {}),
      fixedProfile,
    };
  }

  /** Side-effect-free profile resolution for `origin` targeting `target` (mirrors `agentPolicy` + `withRunOverride`). */
  private async planProfileForOrigin(target: string, origin: Origin): Promise<string> {
    if (this.moduleSessionIsolated.get(target) === true) return 'restricted';
    try {
      const agent = this.laneInfo.get(target)?.agent ?? this.pickAgent(target, undefined);
      const basePolicy = this.agentPolicy(agent);
      const probe: InputRecord = {
        inputId: 'wake_probe',
        origin,
        content: [{ type: 'text', text: '' }],
        replyRoute: null,
        channelContext: {},
      };
      const run = await basePolicy.plan({ sessionKey: target, inputs: [probe] });
      const o = this.runOverride(target);
      const set = this.overridePreset(o);
      const chosen = this.chosenRun(target, o, set);
      const allOwner = origin.kind !== 'peer' && origin.principal?.labels.includes(OWNER_LABEL) === true;
      const useAgentDefaults = !set && namedInstance(o) === undefined && o.named?.source !== 'catalog';
      const remoteInst = this.remoteInstanceForSession(target, o, set, chosen?.run.harness ?? run.harness, agent);
      const agentDefaultProfile = agent?.profile ?? agent?.presetProfile;
      const hostProfile =
        (allOwner ? (o.profile ?? (set ? set.preset.profile : useAgentDefaults ? agentDefaultProfile : undefined)) : undefined) ??
        run.profile;
      const remoteProfiles = remoteInst ? remoteLaunchOf(remoteInst)?.profiles : undefined;
      const rp = remoteProfiles && Object.hasOwn(remoteProfiles, hostProfile) ? remoteProfiles[hostProfile] : undefined;
      return rp?.profile ?? hostProfile;
    } catch {
      return 'restricted';
    }
  }

  /**
   * Resolve the standing a timer or turn-schedule will carry when it wakes `target` (`WN-3`, `ID-6`, `SC-3`):
   * - Owner / host / config -> `{ kind: 'owner' }` (wakes as owner).
   * - Target session itself -> `{ kind: 'self', profile }` where `profile` is the session's open/last profile
   *   (adds no power: the session already runs there and the note is its own text).
   * - Anyone else -> `{ kind: 'other', profile: wanted }` (never stronger than that party's standing); if the
   *   target session is currently open on a fixed-profile harness under a different profile, refuse at arm time
   *   with an actionable error saying why and what to do.
   */
  private async resolveWakeStanding(
    target: string,
    origin: Origin,
    kindLabel: 'timer' | 'schedule',
  ): Promise<{ ok: true; standing: WakeStanding } | { ok: false; code: string; message: string }> {
    if (this.isOwnerStanding(origin)) {
      return { ok: true, standing: { kind: 'owner' } };
    }
    const self = agentSessionOf(origin);
    if (self !== undefined && self === target) {
      const info = this.sessionOpenProfile(target);
      return { ok: true, standing: { kind: 'self', profile: info.profile ?? 'restricted' } };
    }
    const wanted = await this.planProfileForOrigin(target, origin);
    const info = this.sessionOpenProfile(target);
    if (info.open && info.profile !== undefined && info.fixedProfile && wanted !== info.profile) {
      return {
        ok: false,
        code: 'profile_mismatch',
        message: `cannot set ${kindLabel} for ${target}: session is open under profile "${info.profile}" on a harness that fixes permissions at launch, while your standing only allows "${wanted}"; ask the owner to set the ${kindLabel}, reopen the session under "${wanted}", or send a notice without starting a turn`,
      };
    }
    return { ok: true, standing: { kind: 'other', profile: wanted } };
  }

  private async resolveTimerStanding(
    target: string,
    origin: Origin,
  ): Promise<{ ok: true; wakeStanding: WakeStandingKind; wakeProfile?: string } | { ok: false; code: string; message: string }> {
    const r = await this.resolveWakeStanding(target, origin, 'timer');
    if (!r.ok) return r;
    return {
      ok: true,
      wakeStanding: r.standing.kind,
      ...(r.standing.profile !== undefined ? { wakeProfile: r.standing.profile } : {}),
    };
  }

  /** Reconstruct wake standing for a timer (including legacy DB rows written before `wake_standing` existed). */
  private timerWakeStanding(target: string, timer: ListenTimer): WakeStanding {
    if (timer.wakeStanding !== undefined) {
      return {
        kind: timer.wakeStanding,
        ...(timer.wakeProfile !== undefined ? { profile: timer.wakeProfile } : {}),
      };
    }
    if (timer.madeBy === `session:${target}`) {
      const info = this.sessionOpenProfile(target);
      return { kind: 'self', profile: info.profile ?? 'restricted' };
    }
    const owners = new Set(this.ownerPrincipals());
    if (
      timer.madeBy === 'config' ||
      timer.madeBy === 'cli' ||
      timer.madeBy.startsWith('host:') ||
      owners.has(timer.madeBy)
    ) {
      return { kind: 'owner' };
    }
    return { kind: 'other', profile: 'restricted' };
  }

  /** Reconstruct wake standing for a turn schedule (including legacy rows without `wakeStanding`). */
  private scheduleWakeStanding(target: string, s: Schedule): WakeStanding {
    if (s.wakeStanding !== undefined) return s.wakeStanding;
    if (s.createdBy === `session:${target}`) {
      const info = this.sessionOpenProfile(target);
      return { kind: 'self', profile: info.profile ?? 'restricted' };
    }
    const owners = new Set(this.ownerPrincipals());
    if (s.createdBy === 'config' || s.createdBy.startsWith('host:') || owners.has(s.createdBy)) {
      return { kind: 'owner' };
    }
    return { kind: 'other', profile: 'restricted' };
  }

  /** Defense-in-depth delivery check: never start a non-owner wake turn under a stronger fixed open profile. */
  private async checkTimerDeliveryProfile(target: string, timer: ListenTimer): Promise<{ ok: true } | { ok: false; reason: string }> {
    const standing = this.timerWakeStanding(target, timer);
    if (standing.kind !== 'other') return { ok: true };
    const info = this.sessionOpenProfile(target);
    const wanted = standing.profile ?? 'restricted';
    if (info.open && info.profile !== undefined && info.fixedProfile && wanted !== info.profile) {
      return {
        ok: false,
        reason: `profile_mismatch: session is open under "${info.profile}" on a fixed-profile harness and cannot run a non-owner wake under "${wanted}"`,
      };
    }
    return { ok: true };
  }

  private rememberWakeTurnFailure(
    sessionKey: string,
    inputId: string,
    error: { code?: string; message?: string },
    at: number,
  ): void {
    const key = `${sessionKey}\0${inputId}`;
    this.recentWakeTurnFailures.set(key, {
      ...(error.code !== undefined ? { code: error.code } : {}),
      ...(error.message !== undefined ? { message: error.message } : {}),
      at,
    });
    if (this.recentWakeTurnFailures.size > 256) {
      const oldest = this.recentWakeTurnFailures.keys().next().value;
      if (oldest !== undefined) this.recentWakeTurnFailures.delete(oldest);
    }
  }

  private consumeWakeTurnFailure(
    sessionKey: string,
    inputId: string,
    reason: string,
    ts: number,
  ): { code?: string; message?: string } | undefined {
    const key = `${sessionKey}\0${inputId}`;
    const exact = this.recentWakeTurnFailures.get(key);
    if (exact) {
      this.recentWakeTurnFailures.delete(key);
      return exact;
    }
    if (reason === 'not_consumed' || reason === 'ambiguous') {
      const fallback = this.recentSessionTurnErrors.get(sessionKey);
      if (fallback && Math.abs(ts - fallback.at) <= 5000) {
        this.recentSessionTurnErrors.delete(sessionKey);
        return fallback;
      }
    }
    return undefined;
  }

  private handleWakeInputRejected(sessionKey: string, body: BodyOf<'input.rejected'>, ts: number): void {
    if (this.stopped) return;
    for (const inputId of body.inputIds) {
      if (!inputId.startsWith('wake:timer:') && !inputId.startsWith('schedule:')) continue;
      const failErr = this.consumeWakeTurnFailure(sessionKey, inputId, body.reason, ts);
      const rawReason =
        failErr && (body.reason === 'not_consumed' || body.reason === 'ambiguous')
          ? failErr.code && failErr.message
            ? `${failErr.code}: ${failErr.message}`
            : (failErr.message ?? failErr.code ?? body.reason)
          : body.reason;
      const safeReason = cleanOneLine(redactLine(rawReason), 300) || body.reason;
      if (inputId.startsWith('wake:timer:')) {
        const timerId = inputId.slice('wake:timer:'.length);
        if (timerId) this.listen.recordWakeStartFailure(timerId, safeReason);
      } else if (inputId.startsWith('schedule:')) {
        const m = /^schedule:(.+):(\d+)$/.exec(inputId);
        if (m) {
          this.recordScheduleWakeFailure(m[1]!, Number(m[2]!), sessionKey, ts, safeReason);
        }
      }
    }
  }

  private recordScheduleWakeFailure(
    scheduleId: string,
    scheduledAt: number,
    sessionKey: string,
    ts: number,
    reason: string,
  ): void {
    this.schedules.registry.recordWakeFailure(scheduleId, scheduledAt, ts, reason);
    const message = `schedule ${scheduleId}: wake for ${sessionKey} could not start: ${reason}`;
    this.log('warn', message);
    try {
      this.hub.append(`schedule:${scheduleId}`, {
        ts,
        level: 'detail',
        audience: 'status',
        durability: 'durable',
        visibility: 'operators',
        body: { t: 'notice', code: 'other', message },
      });
    } catch {
      // best effort
    }
    this.waits.addOwnerNotice(
      `schedule_undeliverable:${scheduleId}:${scheduledAt}`,
      {
        code: 'schedule.undeliverable',
        text: `Scheduled wake ${scheduleId} for ${sessionKey} could not start (${reason})`,
        target: sessionKey,
      },
      sessionKey,
    );
  }

  /**
   * Deliver ONE direct follow-up timer wake as a queued `system` input (`wake:timer:<timerId>`)
   * with atomic SQLite commit of `input.admitted` + `listen_items.state = 'delivered'` +
   * `listen_timers.delivered_at` + self-wake streak increment inside `Hub.batch` (WN-3 + RS-6).
   */
  private async deliverListenTimerInput(
    target: string,
    text: string,
    item: ListenItem,
    timer: ListenTimer,
    channelContext: Record<string, string | number | boolean>,
    markDelivered?: () => void,
  ): Promise<TimerDeliveryOutcome> {
    if (this.index.get(target)?.endedAt !== undefined) return { settled: 'dropped', reason: 'session_ended' };
    if (target.startsWith('run:') && !this.lanes.has(target)) return { settled: 'dropped', reason: 'session_ended' };
    let lane: Lane;
    try {
      lane = this.lanes.get(target) ?? (await this.laneAfterClose(target));
    } catch (e) {
      if (
        e instanceof LaneUnavailableError &&
        (e.code === 'agent_unavailable' || e.code === 'launch_conflict' || e.code === 'not_found')
      ) {
        return { settled: 'dropped', reason: e.code };
      }
      return 'deferred';
    }
    const inputId = `wake:timer:${item.timerId ?? timer.id}`;
    const wakeStanding: WakeStanding = { ...this.timerWakeStanding(target, timer), timerId: timer.id };
    const input: InputRecord = {
      inputId,
      origin: {
        kind: 'system',
        principal: { id: 'system:timer', labels: ['system'] },
        evidence: 'device_only',
        via: `timer:${timer.id}`,
        adapter: 'timer',
      },
      content: [{ type: 'text', text }],
      replyRoute: this.homeRoute(target) ?? localRoute(target),
      source: { kind: 'timer' },
      wakeStanding,
      channelContext,
    };
    try {
      const r = await lane.command(
        { type: 'input', sessionKey: target, input, mode: 'queue' },
        markDelivered
          ? {
              decided: (res) => {
                if (res.ok) markDelivered();
              },
            }
          : undefined,
      );
      if (r.ok) return 'delivered';
      if (r.reason === 'not_found' || r.reason === 'session_ended' || r.reason === 'observe_gone') {
        return { settled: 'dropped', reason: r.reason };
      }
      return 'deferred';
    } catch (e) {
      if (e instanceof SelfWakeLimitError) return { paused: 'self_wake_limit' };
      throw e;
    }
  }

  /**
   * Deliver ONE framed single line (≤ 200 chars) to an echo-consented observed pane through the
   * checked OV-4 pane input path (never raw keystrokes, never queued behind a running turn:
   * if busy/offline/blocked, returns `'deferred'` so items stay queued until the pane is idle).
   * Uses a deterministic `inputId`, atomic `CommandHooks.decided`, and `listenPaneLine: true`
   * so consented pane wakes neither double-type across a crash nor reset the self-wake streak.
   */
  private async deliverListenPaneLine(
    target: string,
    line: string,
    items: ListenItem[] = [],
    markDelivered?: () => void,
  ): Promise<'delivered' | 'deferred' | 'dead'> {
    if (this.index.get(target)?.endedAt !== undefined) return 'dead';
    const info = this.listenTargetInfo(target);
    if (!this.isMachineLive(info?.machine)) return 'deferred';
    const snap = this.hub.snapshot(target);
    // OV-4 / RF-17: never queue a pane wake line behind an active turn or queued inputs; retry once idle.
    if (this.lanes.get(target)?.currentTurn() || snap.turn || snap.queued.length > 0) return 'deferred';
    let lane: Lane;
    try {
      lane = this.lanes.get(target) ?? (await this.laneAfterClose(target));
    } catch (e) {
      if (
        e instanceof LaneUnavailableError &&
        (e.code === 'agent_unavailable' || e.code === 'launch_conflict' || e.code === 'not_found')
      ) {
        return 'dead';
      }
      return 'deferred';
    }
    // Re-check idle state synchronously right after awaiting `laneAfterClose` so we never queue behind a concurrent turn.
    const snapAfter = this.hub.snapshot(target);
    if (lane.currentTurn() || snapAfter.turn || snapAfter.queued.length > 0) return 'deferred';
    const sortedIds = items.map((i) => i.id).sort();
    const singleTimerId = items.length === 1 && items[0]!.kind === 'timer' && items[0]!.timerId ? items[0]!.timerId : undefined;
    const inputId = singleTimerId
      ? `wake:timer:${singleTimerId}`
      : sortedIds.length === 1
        ? `wake:pane:${sortedIds[0]}`
        : sortedIds.length > 1
          ? `wake:pane:${createHash('sha256').update(`${target}:${sortedIds.join(',')}`).digest('hex').slice(0, 24)}`
          : `wake:pane:${randomUUID()}`;
    const input: InputRecord = {
      inputId,
      origin: this.localOrigin(target),
      content: [{ type: 'text', text: line }],
      replyRoute: this.homeRoute(target) ?? localRoute(target),
      source: singleTimerId ? { kind: 'timer' } : { kind: 'inbox_wake' },
      channelContext: { channel: 'listen', listenPaneLine: true },
    };
    const r = await lane.command(
      { type: 'input', sessionKey: target, input, mode: 'queue' },
      markDelivered
        ? {
            decided: (res) => {
              if (res.ok) markDelivered();
            },
          }
        : undefined,
    );
    if (!r.ok) {
      if (r.reason === 'not_found' || r.reason === 'session_ended' || r.reason === 'observe_gone') return 'dead';
      return 'deferred';
    }
    // Whenever `r.ok` is true, `input.admitted` and `decided` (`markDelivered`) committed: always
    // return `'delivered'` so `handlePushDeliver` records `observe.typed` and consumes `linePerHour`.
    return 'delivered';
  }

  /** Read-only screen echo check for `listen.consent verify` via executor query op `pane.screen.check` (OV-4, RF-17). */
  private async checkListenPaneEcho(target: string, code: string): Promise<boolean> {
    const info = this.listenTargetInfo(target);
    if (!info?.pane || !info.machine) return false;
    const provider = this.modules.placementProvider();
    if (!provider?.query) return false;
    try {
      const v = (await provider.query(info.machine, 'pane.screen.check', {
        server: info.pane.server,
        pane: info.pane.id,
        token: code,
      })) as { matched?: unknown };
      return v?.matched === true;
    } catch {
      return false;
    }
  }

  /** The owner's own chat with the deployment (the latest routed turn of `ownerSessionKey`), without a reply target. */
  private ownerRoute(): ReplyRoute | null {
    const key = this.o.config.policy.ownerSessionKey;
    const flag = this.records.flag(OWNER_DM_FLAG);
    const r = key ? this.homeRoute(key) : flag ? (JSON.parse(flag) as ReplyRoute) : null;
    if (!r) return null;
    const { replyToMessageId: _r, ...route } = r;
    return route;
  }

  /**
   * Where turns a watch starts reply: the route of the target session's latest
   * turn that had one (e.g. the owner's DM), else nowhere but the session stream.
   */
  homeRoute(sessionKey: string): ReplyRoute | null {
    let route: ReplyRoute | null = null;
    for (const e of this.hub.log.read(sessionKey, 0)) if (e.body.t === 'turn.started' && e.body.replyRoute) route = e.body.replyRoute;
    return route;
  }

  /**
   * The outbound check of an output tool's message before it is recorded (`HostToolsOptions.policy`),
   * and of a schedule's route an agent gives (`agentSchedule`): the policy, except that an `outbound`
   * + `outbound.content` host without a scope is asked once, with the content, as the message goes out
   * (`exit`, U20); here then only while it is away (DL-5).
   */
  private toolsOutbound(a: { from: TurnContext | null; to: ReplyRoute }): Promise<'allow' | 'deny'> {
    return this.host.outboundScope() === undefined && this.host.answersContent() ? Promise.resolve('allow' as const) : this.policy.outbound(a);
  }

  /**
   * A schedule set by a session's agent (`KernelContext.schedules.add`, the schedule tools): as the
   * session's agent, under `putSchedule`'s rules (SC-3). One with a route only from the session's
   * running turn `turnId`, and only where that turn may send its text now (`scheduleOutbound`), whoever asks.
   */
  async agentSchedule(sessionKey: string, draft: ScheduleDraft, turnId?: string): Promise<{ ok: true; schedule: Schedule } | { ok: false; code: string; message: string }> {
    if (draft.route) {
      const turn = this.lanes.get(sessionKey)?.currentTurn();
      if (!turn || turnId === undefined || turn.turnId !== turnId) return { ok: false, code: 'forbidden', message: 'a route can only be given while you are answering a message ("current" is that conversation)' };
      const v = await this.scheduleOutbound(turn, draft.route, draft.text);
      if (v.verdict === 'hold') return { ok: false, code: 'forbidden', message: `the host took this message; the schedule was not set${v.reason ? ` (${v.reason})` : ''}. Do not set it again` };
      if (v.verdict !== 'allow') return { ok: false, code: 'forbidden', message: `${scheduleRouteRefusal(draft.route)}${v.reason ? ` (${v.reason})` : ''}` };
    }
    return this.putSchedule(agentOrigin(sessionKey, this.agentOfSession(sessionKey)), draft);
  }

  /**
   * SC-3: the route of a message schedule an agent sets, checked as its send_message there would be
   * now (`toolsOutbound`), except that an `outbound` + `outbound.content` host without a scope, which
   * send_message asks with the content as the message goes out, is asked here with the text (`kind:
   * tool`, DL-5, DL-7): there is no message going out yet. Its firing is checked again (`exitCheck`).
   */
  private async scheduleOutbound(turn: TurnContext, route: ReplyRoute, text: string): Promise<ExitVerdict> {
    if (this.host.outboundScope() === undefined && this.host.outboundContentDeclared()) {
      return this.askContent({ operationId: `schedule_add:${turn.turnId}`, sessionKey: turn.sessionKey, turnId: turn.turnId, route, kind: 'tool', content: { text } }, turn);
    }
    return { verdict: await this.toolsOutbound({ from: turn, to: route }) };
  }

  /**
   * A schedule from someone (Policy for schedules, SC-3): the owner, the local principal and the host
   * may set any; an agent only for its own session (a turn there, or a message it may send anyway),
   * at most `policy.scheduleLimit` of them, none firing more often than `policy.scheduleMinMinutes`;
   * a peer (an agent outside this daemon) only through the `module` it is a peer of, which alone
   * fires it, as the peer (`Schedule.module`).
   */
  async putSchedule(by: Origin, d: ScheduleDraft, module?: string): Promise<{ ok: true; schedule: Schedule } | { ok: false; code: string; message: string }> {
    const reg = this.schedules.registry;
    const who = creatorOf(by);
    if (by.kind === 'peer') {
      if (module === undefined) return { ok: false, code: 'forbidden', message: "a peer's schedule is set through the module it is a peer of (KernelContext.schedules.addAs), which fires it" };
      // Messages it may send anyway, or wakes handed to the host that runs it (never a turn here).
      if (d.action !== 'message' && !(d.action === 'host' && d.meta?.wake)) return { ok: false, code: 'forbidden', message: 'an external client sets message or wake schedules only' };
      const existing = d.id !== undefined ? reg.get(d.id) : undefined;
      if (existing && existing.createdBy !== who) return { ok: false, code: 'forbidden', message: `schedule ${d.id} was set by ${existing.createdBy}` };
    }
    if (by.kind === 'agent') {
      const own = by.declared?.startsWith('session:') ? by.declared.slice('session:'.length) : undefined;
      if (!own) return { ok: false, code: 'forbidden', message: 'only a session agent may set schedules' };
      if (d.action === 'host') return { ok: false, code: 'forbidden', message: 'an agent cannot hand schedules to the host' };
      if ((d.action ?? 'turn') === 'turn' && d.target?.sessionKey !== own) return { ok: false, code: 'forbidden', message: 'a schedule of yours starts turns in your own session only' };
      const existing = d.id !== undefined ? reg.get(d.id) : undefined;
      if (existing && existing.createdBy !== who) return { ok: false, code: 'forbidden', message: `schedule ${d.id} was set by ${existing.createdBy}; pick another id` };
      const mine = reg.list().filter((s) => s.createdBy === who && s.id !== d.id).length;
      const p = this.o.config.policy;
      if (mine >= p.scheduleLimit) return { ok: false, code: 'forbidden', message: `you already keep ${mine} schedules (the owner's limit is ${p.scheduleLimit}); remove one first` };
      // Anti-bypass (§3.2): enforce `policy.timerMinSeconds` on agent one-shot `{ at }` self-turn schedules.
      if ((d.action ?? 'turn') === 'turn' && 'at' in d.when) {
        const atMs = typeof d.when.at === 'number' ? d.when.at : Date.parse(d.when.at);
        const minDelayMs = this.listen.manager.limits.minTimerDelayMs;
        if (Number.isFinite(atMs) && minDelayMs > 0) {
          const delayMs = atMs - Date.now();
          if (delayMs < minDelayMs) {
            const minSec = Math.round(minDelayMs / 1000);
            const gotSec = Math.max(0, Math.round(delayMs / 1000));
            return {
              ok: false,
              code: 'invalid',
              message: `timer delay must be at least ${minSec}s (got ${gotSec}s); wait longer before checking again`,
            };
          }
        }
      }
      // Anti-bypass (§3.3): refuse agent self-turn schedules once `maxConsecutiveSelfWakes` is reached.
      if ((d.action ?? 'turn') === 'turn' && this.listen.manager.limits.maxConsecutiveSelfWakes > 0) {
        const streak = this.listen.manager.getStreak(own);
        if (streak.count >= this.listen.manager.limits.maxConsecutiveSelfWakes) {
          return {
            ok: false,
            code: 'self_wake_limit',
            message: `${own} reached ${streak.count}/${this.listen.manager.limits.maxConsecutiveSelfWakes} consecutive self-wakes without human or external-channel input; stop re-arming schedules and wait for a person or outside event`,
          };
        }
      }
      try {
        const gap = shortestMinutes(d.when, reg.timeZone, Date.now());
        if (gap < p.scheduleMinMinutes) return { ok: false, code: 'forbidden', message: `it would fire every ${gap} minutes; the owner's minimum is ${p.scheduleMinMinutes}` };
      } catch (e) {
        return { ok: false, code: 'invalid', message: (e as Error).message };
      }
    }
    let wakeStanding: WakeStanding | undefined;
    if ((d.action ?? 'turn') === 'turn' && d.target?.sessionKey) {
      const standingRes = await this.resolveWakeStanding(d.target.sessionKey, by, 'schedule');
      if (!standingRes.ok) return { ok: false, code: standingRes.code, message: standingRes.message };
      wakeStanding = standingRes.standing;
    }
    try {
      const s = reg.put(d, who, undefined, by.kind === 'peer' ? module : undefined, wakeStanding);
      this.schedules.changed();
      return { ok: true, schedule: s };
    } catch (e) {
      return { ok: false, code: e instanceof ScheduleError ? e.code : 'invalid', message: (e as Error).message };
    }
  }

  /** `history.read`: what the channel can tell of the conversation before a queued item (never throws for platform errors). */
  private async hostHistory(f: Extract<HostRequestFrame, { type: 'history.read' }>, backend?: string): Promise<Outcome> {
    const item = this.hostQueue.get(f.cursor);
    // PB-1: a backend's key reads around its own items only; another's cursor answers as one that does not exist.
    if (!item || (backend !== undefined && item.to !== backend)) return fail('unknown_cursor', `no queued item ${f.cursor}`);
    const env = item.envelope;
    const ch = this.channelFor(env);
    if (!ch?.adapter.history) return { ok: true, value: { messages: [] } };
    let got: InboundEnvelope[] = [];
    try {
      got = await ch.adapter.history(env, f.scope);
    } catch (e) {
      this.log('warn', `history for host (${env.channel}): ${(e as Error).message}`);
    }
    // Only this channel instance's own, earlier messages, oldest first (as the gateway's own history, IN-9),
    // and none this deployment sent itself (the outbound index, ID-8: kept across restarts): the host's
    // agents wrote those, they are not the conversation it is asking about.
    const before = got.filter(
      (h) =>
        h.id !== env.id &&
        h.channel === env.channel &&
        h.account === env.account &&
        (env.sentAt === undefined || h.sentAt === undefined || h.sentAt <= env.sentAt) &&
        !this.records.sentByUs(h.channel, h.id),
    );
    return { ok: true, value: { messages: before.slice(-(f.limit ?? 50)) } };
  }

  /** The host's schedule requests: set as `host:<name>`, any session or route, or back to itself. */
  private async hostSchedule(hostName: string, f: Extract<HostRequestFrame, { type: 'schedule.put' | 'schedule.remove' | 'schedule.list' }>): Promise<Outcome> {
    const by: Origin = { kind: 'system', principal: { id: `host:${hostName}`, labels: ['host'] }, evidence: 'device_only', via: `host:${hostName}`, adapter: 'host' };
    if (f.type === 'schedule.list') return { ok: true, value: { schedules: this.listSchedules(f.sessionKey) } };
    if (f.type === 'schedule.remove') {
      const r = await this.removeSchedule(by, f.scheduleId);
      return r.ok ? { ok: true, value: { scheduleId: f.scheduleId, removed: r.removed } } : fail(r.code, r.message);
    }
    const r = await this.putSchedule(by, f.schedule);
    return r.ok ? { ok: true, value: { schedule: r.schedule } } : fail(r.code === 'invalid' ? 'invalid_frame' : r.code, r.message);
  }

  /** Removed by whoever set it; the owner, the local principal and the host may remove any. */
  async removeSchedule(by: Origin, id: string): Promise<{ ok: true; removed: boolean } | { ok: false; code: string; message: string }> {
    const s = this.schedules.registry.get(id);
    if (!s) return { ok: true, removed: false };
    if ((by.kind === 'agent' || by.kind === 'peer') && s.createdBy !== creatorOf(by)) return { ok: false, code: 'forbidden', message: `schedule ${id} was set by ${s.createdBy}; you may only remove your own` };
    const removed = this.schedules.registry.remove(id);
    this.schedules.changed();
    return { ok: true, removed };
  }

  /** Schedules of a session (turns into it), or all. */
  listSchedules(sessionKey?: string): Schedule[] {
    const all = this.schedules.registry.list();
    return sessionKey === undefined ? all : all.filter((s) => s.target?.sessionKey === sessionKey || s.createdBy === `session:${sessionKey}`);
  }

  /** Pause a schedule (owner/host may pause any; agent/peer only their own). */
  async pauseSchedule(by: Origin, id: string): Promise<{ ok: true; schedule: Schedule } | { ok: false; code: string; message: string }> {
    const s = this.schedules.registry.get(id);
    if (!s) return { ok: false, code: 'not_found', message: `no schedule ${id}` };
    if ((by.kind === 'agent' || by.kind === 'peer') && s.createdBy !== creatorOf(by)) {
      return { ok: false, code: 'forbidden', message: `schedule ${id} was set by ${s.createdBy}; you may only pause your own` };
    }
    try {
      return { ok: true, schedule: this.schedules.pause(id, 'owner') };
    } catch (e) {
      return { ok: false, code: e instanceof ScheduleError ? e.code : 'invalid', message: (e as Error).message };
    }
  }

  /** Resume a paused schedule; owner/host resume also resets the target session's self-wake streak. */
  async resumeSchedule(by: Origin, id: string): Promise<{ ok: true; schedule: Schedule } | { ok: false; code: string; message: string }> {
    const s = this.schedules.registry.get(id);
    if (!s) return { ok: false, code: 'not_found', message: `no schedule ${id}` };
    const ownerOrHost = isHostOrigin(by) || (by.principal?.labels ?? []).includes(OWNER_LABEL);
    if (!ownerOrHost && s.pauseReason === 'self_wake_limit') {
      return { ok: false, code: 'forbidden', message: `schedule ${id} was paused by the self-wake limit; only the owner or host may resume it` };
    }
    if (by.kind === 'agent' || by.kind === 'peer') {
      if (s.createdBy !== creatorOf(by)) {
        return { ok: false, code: 'forbidden', message: `schedule ${id} was set by ${s.createdBy}; you may only resume your own` };
      }
      if (by.kind === 'agent' && s.action === 'turn' && s.target?.sessionKey && s.createdBy === `session:${s.target.sessionKey}`) {
        const max = this.listen.manager.limits.maxConsecutiveSelfWakes;
        if (max > 0) {
          const streak = this.listen.manager.getStreak(s.target.sessionKey);
          if (streak.count >= max) {
            return {
              ok: false,
              code: 'self_wake_limit',
              message: `${s.target.sessionKey} reached ${streak.count}/${max} consecutive self-wakes without human or external-channel input; only the owner or host may resume schedules now`,
            };
          }
        }
      }
    }
    try {
      const updated = this.schedules.resume(id);
      if (updated.target?.sessionKey && ownerOrHost) {
        this.listen.resetStreak(updated.target.sessionKey);
      }
      return { ok: true, schedule: updated };
    } catch (e) {
      return { ok: false, code: e instanceof ScheduleError ? e.code : 'invalid', message: (e as Error).message };
    }
  }

  /** Unified owner/host view of follow-up timers and schedules (`timers.list`, `KernelContext.timers.listAll`). */
  listAllTimersAndSchedules(filter?: { sessionKey?: string; includeEnded?: boolean }): { timers: ListenTimer[]; schedules: ScheduleView[] } {
    const timers = this.listen.manager.listTimers({
      ...(filter?.sessionKey !== undefined ? { target: filter.sessionKey } : {}),
      ...(filter?.includeEnded !== undefined ? { includeEnded: filter.includeEnded } : {}),
    });
    const schedules = this.listSchedules(filter?.sessionKey);
    return { timers, schedules };
  }

  private resolveTimerOrScheduleKind(id: string, kind?: 'timer' | 'schedule'): 'timer' | 'schedule' {
    if (kind === 'timer' || kind === 'schedule') return kind;
    const hasTimer = this.listen.manager.getTimer(id) !== undefined;
    const hasSchedule = this.schedules.registry.get(id) !== undefined;
    if (hasTimer && hasSchedule) {
      throw Object.assign(new Error(`id ${id} matches both a timer and a schedule; specify kind "timer" or "schedule"`), { code: 'ambiguous' });
    }
    if (hasTimer) return 'timer';
    if (hasSchedule) return 'schedule';
    throw Object.assign(new Error(`no timer or schedule ${id}`), { code: 'not_found' });
  }

  private async hostTimerOp(hostName: string, op: 'pause' | 'resume' | 'cancel', timerId: string): Promise<Outcome> {
    const by: Origin = { kind: 'system', principal: { id: `host:${hostName}`, labels: ['host'] }, evidence: 'device_only', via: `host:${hostName}`, adapter: 'host' };
    const r =
      op === 'pause'
        ? await this.listen.pauseTimer(by, { timerId })
        : op === 'resume'
          ? await this.listen.resumeTimer(by, { timerId })
          : await this.listen.cancelTimer(by, { timerId });
    return r.ok ? { ok: true, value: { timer: r.value as ListenTimer } } : r;
  }

  private async hostSchedulePauseResume(hostName: string, op: 'pause' | 'resume', scheduleId: string): Promise<Outcome> {
    const by: Origin = { kind: 'system', principal: { id: `host:${hostName}`, labels: ['host'] }, evidence: 'device_only', via: `host:${hostName}`, adapter: 'host' };
    const r = op === 'pause' ? await this.pauseSchedule(by, scheduleId) : await this.resumeSchedule(by, scheduleId);
    return r.ok ? { ok: true, value: { schedule: r.schedule } } : fail(r.code, r.message);
  }

  /** Create or replace a watch as `by` (checked by `Policy.watch`). Host MCP tools call this for agents. */
  addWatch(by: Origin, watch: WatchDraft): Promise<AddWatchResult> {
    return this.watches.add(by, watch);
  }

  /** A client's `watch.add` with an op id (PR-3): the stored watch and its kept answer commit together. */
  private async addWatchOp(by: Origin, draft: WatchDraft, op: Op): Promise<Outcome> {
    const r = await this.watches.add(by, draft, (put, watch) => op.commit(put, () => ({ outcome: { ok: true, value: watch } })));
    return r.ok ? { ok: true, value: r.watch } : fail(r.code, r.message);
  }

  /** `module.connect` (`LocalHost.moduleConnect`): the running module of that id takes the connection, or says why not. */
  async moduleConnect(module: string, hello: unknown, conn: ModuleConnection): Promise<Outcome> {
    if (this.stopped) return fail('stopped', 'gateway is stopping');
    return this.modules.connect(module, hello, conn);
  }

  /**
   * A client frame with an op id (feature `client.opId`, INVARIANTS PR-3): it acts once per
   * (principal, opId); a retry, also after a restart, gets the first answer back (`replayed`).
   */
  clientOp(f: OpFrame, origin: Origin): Promise<OpOutcome> {
    const principal = origin.principal?.id ?? `${origin.kind}:${origin.adapter}`;
    if (f.type === 'command') return this.clientOps.run({ principal, opId: f.opId, frameType: f.command.type, sessionKey: f.command.sessionKey }, (op) => this.command(f.command, origin, op));
    if (f.type === 'watch.add') return this.clientOps.run({ principal, opId: f.opId, frameType: 'watch.add', sessionKey: f.watch.target.sessionKey }, (op) => this.addWatchOp(origin, f.watch, op));
    return this.clientOps.run({ principal, opId: f.opId, frameType: 'topic.switch', sessionKey: f.conversation }, (op) => this.topicSwitch(f, origin, op));
  }

  removeWatch(by: Origin, id: string): Promise<RemoveWatchResult> {
    return this.watches.remove(by, id);
  }

  listWatches(filter?: string | WatchListFilter): Watch[] {
    if (typeof filter === 'string') return this.watches.list({ target: filter });
    if (!filter) return this.watches.list({});
    return this.watches.list({
      ...(filter.sessionKey !== undefined ? { target: filter.sessionKey } : {}),
      ...(filter.sourceKind !== undefined ? { sourceKind: filter.sourceKind } : {}),
      ...(filter.includeExpired !== undefined ? { includeExpired: filter.includeExpired } : {}),
    });
  }

  /** List configured interactive agent scopes (ids never contain `/`). */
  listAgentScopes(): ReturnType<Router['listAgentScopes']> {
    return this.router.listAgentScopes();
  }

  /** Inbound channels routed or watched into one agent scope (`agent:<name>` or `<name>`). */
  agentInboundChannels(scopeOrAgent: string, connectorSource = 'agentsio'): ReturnType<Router['agentInboundChannels']> {
    const agentName = scopeOrAgent.startsWith('agent:') ? scopeOrAgent.slice('agent:'.length) : scopeOrAgent;
    const watches = this.watches.list({});
    const sessionKeys = new Set<string>();
    for (const w of watches) {
      if (this.agentOfSession(w.target.sessionKey) === agentName) sessionKeys.add(w.target.sessionKey);
    }
    return this.router.agentInboundChannels(scopeOrAgent, { watches, sessionKeys, connectorSource });
  }

  /**
   * Permanently end a session: close its live lane (if open) and automatically clean up
   * any watches targeting or created by this session. Idle lane eviction for persistent
   * interactive sessions does NOT call this.
   */
  async endSession(sessionKey: string, reason = 'ended'): Promise<{ closedLane: boolean; removedWatches: Watch[] }> {
    const lane = this.lanes.get(sessionKey);
    let closedLane = false;
    if (lane) {
      await this.closeLane(sessionKey, lane, reason);
      closedLane = true;
    }
    const removedWatches = this.cleanupSessionWatches(sessionKey, reason);
    return { closedLane, removedWatches };
  }

  private cleanupSessionWatches(sessionKey: string, reason: string): Watch[] {
    const removed = this.watches.removeByTarget(sessionKey);
    if (removed.length) {
      this.log('info', `${sessionKey}: removed ${removed.length} watch(es) on session end (${reason}): ${removed.map((w) => w.id).join(', ')}`);
    }
    return removed;
  }

  private recordRunDispatch(d: { runId: string; sessionKey: string; dispatchedBy?: string; upstream?: Waiter; waitId?: string; origin: Origin }): void {
    const explicitBy = typeof d.dispatchedBy === 'string' && d.dispatchedBy.trim() ? d.dispatchedBy.trim() : undefined;
    const upstreamSession = d.upstream && 'session' in d.upstream ? d.upstream.session : undefined;
    const bySession = explicitBy ?? upstreamSession;
    const byPrincipal = d.origin.principal?.id;
    const waiter: DispatchWaiter | null = d.upstream ? toDispatchWaiter(d.upstream) : bySession !== undefined ? { session: bySession } : null;
    this.dispatches.record({
      kind: 'run',
      by: {
        ...(bySession !== undefined ? { sessionKey: bySession } : {}),
        ...(byPrincipal !== undefined ? { principal: byPrincipal } : {}),
      },
      target: {
        sessionKey: d.sessionKey,
        runId: d.runId,
      },
      ...(d.waitId !== undefined ? { waitId: d.waitId } : {}),
      waiter,
    });
  }

  private settleRunDispatch(frame: RunEnded): void {
    const error = frame.error ? (frame.error.message ?? frame.error.code) : undefined;
    this.dispatches.settleByTarget(frame.sessionKey, dispatchStateOfRun(frame.status), {
      status: frame.status,
      exitCode: frame.exitCode,
      ...(error !== undefined ? { error } : {}),
    });
    this.dispatches.orphanForEndedSession(frame.sessionKey, (id) => this.isWaitAlive(id));
  }

  private isWaitAlive(waitId: string): boolean {
    const w = this.waits.dispatcher.registry.get(waitId);
    return w !== undefined && w.state === 'active';
  }

  private isSessionEnded(sessionKey: string): boolean {
    if (sessionKey.startsWith('run:')) return this.runs.settled(sessionKey.slice(4)) !== undefined;
    return this.index.get(sessionKey)?.endedAt !== undefined;
  }

  /**
   * Feature `dispatches` (EX-9; docs/HOSTS.md §4.37): list durable dispatch records merged with
   * live harness-spawned subagent records (from observed parents' `children` and open `subagent`
   * items on parent sessions), visible to `origin`.
   * Owner and host see all; non-owner sees only dispatches involving sessions they hold, dispatched,
   * or wait on; backend keys receive `forbidden`.
   */
  /** Durable feed channel delivery receipts (feature `feed.deliveries`, FD-2). */
  deliveriesList(q: DeliveriesListQuery, origin: Origin): Outcome {
    return this.feedDeliverer.list(origin, q);
  }

  /** Subscribe to live feed channel delivery receipt updates (FD-2). */
  onDeliveryChange(origin: Origin, fn: (receipt: FeedDelivery) => void): () => void {
    return this.feedDeliverer.onChange(origin, fn);
  }

  private authorizeOwnerOrHost(
    origin: Origin,
    op: string,
  ): { ok: true } | { ok: false; code: string; message: string; detail?: Record<string, unknown> } {
    if (origin.principal?.id.startsWith('backend:') || (origin as { kind?: string }).kind === 'backend') {
      return { ok: false, code: 'forbidden', message: `backend keys cannot call ${op}`, detail: { reason: 'backend_key' } };
    }
    const owners = new Set(this.ownerPrincipals());
    const isOwner =
      origin.kind === 'human' &&
      origin.principal !== null &&
      (owners.has(origin.principal.id) || (origin.principal.labels ?? []).includes('owner'));
    if (!isHostOrigin(origin) && !isOwner) {
      return { ok: false, code: 'forbidden', message: `${op} is restricted to owners and the host`, detail: { reason: 'not_owner' } };
    }
    return { ok: true };
  }

  /** Unified IO item record (feature `io.items`) for owners and hosts; a session caller lists its own session's items through `serveSessionRpc` (RF-23). */
  itemsList(q: ItemsListQuery, origin: Origin): Outcome {
    const r = this.ioItems.list(origin, q);
    if (!r.ok) return r;
    return { ok: true, value: { ...r.value, places: describePlaces(itemPlaces(r.value.items), this.placeSources) } };
  }

  /** Subscribe to live IO item record updates (owner/host only, feature `io.items`). */
  onItemChange(origin: Origin, fn: (item: IoItemRecord) => void): () => void {
    return this.ioItems.onChange(origin, fn);
  }

  /** Owner/host-only reachable agent sessions for external modules (feature `agents.list`). */
  agentsListForModule(origin: Origin): Outcome {
    const denied = this.requireOwnerOrHost(origin, 'agents.list');
    if (denied) return denied;
    return { ok: true, value: this.agentsList() };
  }

  dispatchedList(q: DispatchedQuery, origin: Origin): Outcome {
    if (isBackendOrigin(origin)) return fail('forbidden', 'a backend key cannot list dispatches');
    if (q.limit !== undefined && (!Number.isInteger(q.limit) || q.limit < 1 || q.limit > DISPATCH_LIMIT_MAX)) {
      return refusal('invalid_frame', `limit is 1 to ${DISPATCH_LIMIT_MAX}`, { limit: q.limit });
    }
    const owners = this.ownerPrincipals();
    const full = origin.kind !== 'peer' && this.ownerOrHost(origin, owners);
    const principal = origin.principal?.id;
    const visible = full
      ? undefined
      : (d: DispatchRecord): boolean => {
          if (principal === undefined) return false;
          if (d.by.principal === principal) return true;
          if (d.waiter !== null && 'person' in d.waiter && d.waiter.person === principal) return true;
          if (d.waiter !== null && 'session' in d.waiter && this.sessionHolder(d.waiter.session, owners) === principal) return true;
          if (this.sessionHolder(d.target.sessionKey, owners) === principal) return true;
          if (d.by.sessionKey !== undefined && this.sessionHolder(d.by.sessionKey, owners) === principal) return true;
          if (d.parent !== undefined && this.sessionHolder(d.parent, owners) === principal) return true;
          return false;
        };
    const limit = Math.max(1, Math.min(q.limit ?? DISPATCH_LIMIT_DEFAULT, DISPATCH_LIMIT_MAX));
    this.dispatches.settleDoneRequests((id) => this.waits.dispatcher.registry.get(id)?.state === 'done');
    const durable = this.dispatches.list(
      { ...q, limit: DISPATCH_LIMIT_MAX },
      (id) => this.isWaitAlive(id),
      (key) => this.isSessionEnded(key),
      visible,
    );
    const durableKeys = new Set(durable.map((d) => `${d.by.sessionKey ?? d.parent ?? ''}\n${d.target.sessionKey}`));
    const liveSubagents = this.liveSubagentDispatches(q, full, principal, owners, durableKeys);
    // Stable sort preserves durable SQLite `rowid DESC` order when timestamps tie.
    const merged = [...durable, ...liveSubagents]
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, limit);
    return { ok: true, value: { dispatches: merged } satisfies DispatchedAnswer };
  }

  /**
   * Collect live harness-spawned subagent records (`kind: 'subagent'`) from live observed parent
   * entries' `children` and open `subagent` items on parent sessions so `dispatched.list` answers
   * both explicit dispatches and harness-spawned subagents in one query (EX-9).
   */
  private liveSubagentDispatches(
    q: DispatchedQuery,
    full: boolean,
    principal: string | undefined,
    owners: string[],
    seenKeys: Set<string>,
  ): DispatchRecord[] {
    const out: DispatchRecord[] = [];
    const accept = (rec: DispatchRecord, parentAliases: readonly string[], hostedParentKey?: string): void => {
      const dedupKey = `${rec.by.sessionKey ?? rec.parent ?? ''}\n${rec.target.sessionKey}`;
      if (seenKeys.has(dedupKey)) return;
      if (q.by !== undefined && !parentAliases.includes(q.by) && rec.by.sessionKey !== q.by && rec.parent !== q.by && rec.by.principal !== q.by) return;
      if (q.of !== undefined && rec.target.sessionKey !== q.of) return;
      const isActive = rec.state === 'active' || rec.state === 'orphaned';
      if (q.active === true && !isActive) return;
      if (q.active === false && isActive) return;
      if (q.orphaned !== undefined && rec.orphaned !== q.orphaned) return;
      if (!full) {
        if (principal === undefined || hostedParentKey === undefined) return;
        if (this.sessionHolder(hostedParentKey, owners) !== principal) return;
      }
      seenKeys.add(dedupKey);
      out.push(rec);
    };

    // 1. Live observed parent entries' `children` across ready machines.
    for (const m of this.machines()) {
      if (m.state === 'away') continue;
      for (const obs of m.observed ?? []) {
        if (!obs.children?.length) continue;
        const parentKey = obs.sessionKey ?? obs.nativeId ?? obs.ref;
        const aliases = [parentKey, ...(obs.nativeId ? [obs.nativeId] : []), obs.ref];
        const parentEnded = obs.sessionKey !== undefined && this.isSessionEnded(obs.sessionKey);
        for (const child of obs.children) {
          const isRunning = child.state === 'running';
          const orphaned = isRunning && parentEnded;
          const state: DispatchState = orphaned ? 'orphaned' : isRunning ? 'active' : child.state === 'failed' ? 'failed' : 'completed';
          const rec: DispatchRecord = {
            id: `sub_${child.id}`,
            kind: 'subagent',
            parent: parentKey,
            by: { sessionKey: parentKey },
            target: {
              sessionKey: child.id,
              ...(child.role ? { label: child.role } : {}),
            },
            waiter: isRunning && !orphaned ? { session: parentKey } : null,
            state,
            orphaned,
            ...(!isRunning ? { outcome: { status: child.state } } : {}),
            createdAt: child.startedAt ?? obs.startedAt,
          };
          accept(rec, aliases, obs.sessionKey);
        }
      }
    }

    // 2. Open `subagent` items on hosted/driven sessions (deduplicated per child id by `seenKeys`).
    const sessionKeys = new Set([...this.lanes.keys(), ...this.hub.log.sessions()]);
    for (const sessionKey of sessionKeys) {
      const snap = this.hub.snapshot(sessionKey);
      const subItems = snap.activeItems.filter((i) => i.type === 'subagent');
      if (!subItems.length) continue;
      const parentEnded = this.isSessionEnded(sessionKey);
      const rowAt = this.index.get(sessionKey)?.lastAt ?? Date.now();
      for (const item of subItems) {
        const isRunning = item.status === 'running';
        const orphaned = isRunning && parentEnded;
        const state: DispatchState = orphaned ? 'orphaned' : isRunning ? 'active' : item.status === 'failed' ? 'failed' : 'completed';
        const label = item.title.replace(/[\r\n\t]+/g, ' ').trim().slice(0, 200);
        const rec: DispatchRecord = {
          id: `sub_${item.itemId}`,
          kind: 'subagent',
          parent: sessionKey,
          by: { sessionKey },
          target: {
            sessionKey: item.itemId,
            ...(label ? { label } : {}),
          },
          waiter: isRunning && !orphaned ? { session: sessionKey } : null,
          state,
          orphaned,
          ...(!isRunning ? { outcome: { status: item.status } } : {}),
          createdAt: rowAt,
        };
        accept(rec, [sessionKey], sessionKey);
      }
    }

    return out;
  }

  private onRunEnded(frame: RunEnded, info: { agent: string }): void {
    // Before any cleanup: the run's waits hear `finished` (a person's row is in the feed before run.ended goes out).
    const endedEventId = this.waits.runEnded(frame.sessionKey, `run ${frame.runId} ${frame.status} (exit ${frame.exitCode})`);
    this.cleanupSessionWatches(frame.sessionKey, `run ${frame.runId} ${frame.status}`);
    // Wait deliveries already recorded their exact per-waiter outcomes under `out:${endedEventId}`;
    // merge `host` (if connected) or record `nobody` under the exact same outcome ID.
    const eventId = endedEventId ?? `run_ended:${frame.runId}`;
    const destinations: IoItemDestination[] =
      this.host.hostName() !== undefined ? [{ kind: 'host', outcome: 'queued' }] : [];
    this.ioItems.recordOutcome({
      id: `out:${eventId}`,
      kind: 'notice',
      at: Date.now(),
      code: 'run.ended',
      sessionKey: frame.sessionKey,
      eventId,
      summary: `run ${frame.runId} ${frame.status} (exit ${frame.exitCode})`,
      from: { sessionKey: frame.sessionKey },
      rules: [],
      destinations,
      nobodyReason: 'no_upstream',
    });
    this.emitAgentEvent({
      event: 'agent.finished',
      sessionKey: frame.sessionKey,
      agent: info.agent,
      data: {
        runId: frame.runId,
        status: frame.status,
        exitCode: frame.exitCode,
        ...(frame.turnId !== undefined ? { turnId: frame.turnId } : {}),
        ...(frame.correlation !== undefined ? { correlation: frame.correlation } : {}),
        ...(frame.error ? { error: frame.error } : {}),
      },
      id: `run_ended:${frame.runId}`,
    });
  }

  /** Emit a local agent lifecycle event internally into matching `agentEvent` watches. */
  private emitAgentEvent(a: { event: WatchAgentEventType; sessionKey: string; agent?: string; machineId?: string; data: Record<string, unknown>; id: string }): void {
    if (this.stopped) return;
    if (!this.watches.registry.list({ sourceKind: 'agentEvent' }).length) return;
    const now = Date.now();
    const env: InboundEnvelope = {
      v: PROTOCOL_VERSION,
      id: a.id,
      channel: 'agent-event',
      account: 'local',
      conversation: { id: a.sessionKey, kind: 'other' },
      sender: {
        channelUserId: a.agent ?? a.sessionKey,
        ...(a.agent ? { displayName: a.agent } : {}),
        isBot: true,
        evidence: 'platform_signed',
      },
      content: [
        {
          type: 'event',
          name: a.event,
          data: {
            event: a.event,
            sessionKey: a.sessionKey,
            ...(a.agent !== undefined ? { agent: a.agent } : {}),
            ...(a.machineId !== undefined ? { machineId: a.machineId } : {}),
            ...a.data,
          },
        },
      ],
      context: {
        agentEvent: a.event,
        sessionKey: a.sessionKey,
        ...(a.agent !== undefined ? { agent: a.agent } : {}),
        ...(a.machineId !== undefined ? { machineId: a.machineId } : {}),
      },
      source: {
        kind: 'extension_event',
        conversationId: a.sessionKey,
        ...(a.machineId !== undefined ? { machineId: a.machineId } : {}),
      },
      replyRoute: null,
      sentAt: now,
    };
    const origin: Origin = {
      kind: 'system',
      principal: null,
      evidence: 'daemon',
      ...(a.agent !== undefined ? { declared: `agent:${a.agent}` } : {}),
      via: `agent-event:${a.event}:${a.sessionKey}`,
      adapter: 'agent-event',
    };
    void this.watches.fanout(env, origin, a.sessionKey, env.context ?? {}).catch((err) => {
      this.log('warn', `agentEvent watch fan-out failed (${a.event} for ${a.sessionKey}): ${(err as Error).message}`);
    });
  }

  /** Forward schedule firings to any matching `schedule` watches (excluding the schedule's own target session). */
  private onScheduleFired(s: Schedule, input: InputRecord, scheduledAt?: number): void {
    if (this.stopped) return;
    const at = Date.parse(String(input.channelContext.firedAt)) || Date.now();
    const idAt = scheduledAt ?? at;
    const schedDests: IoItemDestination[] = [];
    if (s.action === 'turn' && s.target?.sessionKey) {
      schedDests.push({ kind: 'agent', sessionKey: s.target.sessionKey, mode: 'wake', outcome: 'delivered' });
    } else if (s.action === 'message' && s.route) {
      schedDests.push({
        kind: 'channel',
        channel: s.route.channel,
        account: s.route.account,
        conversationId: s.route.conversationId,
        outcome: 'delivered',
      });
    } else if (s.action === 'host') {
      schedDests.push({ kind: 'host', outcome: 'queued' });
    }
    this.ioItems.recordOutcome({
      id: `sched:${s.id}:${idAt}`,
      kind: 'timer',
      at,
      code: 'schedule.fired',
      ...(s.target?.sessionKey ? { sessionKey: s.target.sessionKey } : {}),
      summary: cleanOneLine(s.text, 240),
      from: {
        scheduleId: s.id,
        ...(s.createdBy ? { principal: s.createdBy } : {}),
        sourceKind: 'timer',
      },
      rules: [`schedule:${s.id}`],
      destinations: schedDests,
      nobodyReason: 'no_target',
    });
    if (!this.watches.registry.list({ sourceKind: 'schedule' }).length) return;
    const env: InboundEnvelope = {
      v: PROTOCOL_VERSION,
      id: input.inputId,
      channel: 'schedule',
      account: s.route?.account ?? 'schedule',
      conversation: { id: s.id, kind: 'other' },
      sender: { channelUserId: `schedule:${s.id}`, displayName: `schedule ${s.id}`, evidence: 'none' },
      content: input.content,
      replyRoute: null,
      context: input.channelContext,
      source: { kind: 'timer' },
      sentAt: at,
    };
    void this.watches.fanout(env, input.origin, s.target?.sessionKey, input.channelContext).catch((err) => {
      this.log('warn', `schedule watch fan-out failed (${s.id}): ${(err as Error).message}`);
    });
  }

  /** Origin stamped on everything a local client sends. Clients cannot choose it. */
  localOrigin(sessionKey: string): Origin {
    return {
      kind: 'human',
      principal: this.o.config.local.principal,
      evidence: 'device_only',
      via: routeKey(localRoute(sessionKey)),
      adapter: 'local',
    };
  }

  /**
   * Apply a command from a local client (subscriptions are the server's business). `op` (an input or
   * interrupt with an op id, PR-3): its answer is kept with the event that decides it.
   */
  async command(cmd: ClientCommand, origin: Origin, op?: Op): Promise<Outcome> {
    if (this.stopped) return fail('stopped', 'gateway is stopping');
    // CK-3 defense-in-depth: a scoped client key may only issue commands against sessions it created and still holds.
    const cmdClientId = clientKeyIdOfOrigin(origin);
    if (cmdClientId !== undefined && cmd.type !== 'unsubscribe' && !this.ownsClientSession(cmdClientId, cmd.sessionKey)) {
      return fail('forbidden', `client key "${cmdClientId}" may only control sessions it created (${cmd.sessionKey})`);
    }
    // Feature `session.config`: `set_model` / `set_effort` are a run-config change (the function `session.config.set` goes through); no lane is opened for them.
    if (cmd.type === 'control' && (cmd.op === 'set_model' || cmd.op === 'set_effort')) {
      if (!this.isOurSession(cmd.sessionKey)) return fail('not_found', `no session ${cmd.sessionKey}`);
      const value = cmd.arg === undefined || cmd.arg === '' ? null : cmd.arg;
      const { takenAsId: _t, ...r } = await this.runConfigChange(cmd.sessionKey, cmd.op === 'set_model' ? { model: value } : { effort: value }, origin);
      return r;
    }
    // An input's id is fixed before the lane: a refused input is recorded under it.
    const inputId = cmd.type === 'input' ? (cmd.input.inputId ?? `in_${randomUUID()}`) : undefined;
    let lane: Lane;
    try {
      const live = this.lanes.get(cmd.sessionKey);
      if (!live && cmd.type === 'resolve') {
        const expired = this.requestWait.lookupExpired({ sessionKey: cmd.sessionKey, requestId: cmd.requestId });
        if (expired) return fail('request_expired', expired.resumeHint);
      }
      if (!live && cmd.sessionKey.startsWith('run:')) return fail('no_run', `${cmd.sessionKey} is not running (task run sessions only take commands while their run runs)`);
      lane = live ?? (await this.laneAfterClose(cmd.sessionKey));
    } catch (e) {
      if (e instanceof LaneUnavailableError) {
        // Only a refused input is written to the session log; other commands just fail.
        if (inputId !== undefined) await this.refuseUnavailable(cmd.sessionKey, e.code, e.message, inputId, null, op && ((ev) => op.settle(fail(e.code, e.message), ev.seq)));
        return fail(e.code, e.message);
      }
      return fail('no_agent', (e as Error).message);
    }
    switch (cmd.type) {
      case 'input': {
        let content: ContentBlock[] = cmd.input.content;
        const clientId = clientKeyIdOfOrigin(origin);
        if (clientId !== undefined) {
          const promoted = await this.clientBlobs.promoteContent(clientId, content);
          if (!promoted.ok) return fail(promoted.code, promoted.message);
        }
        if (this.tools && content.some((c) => c.type === 'event' && c.name === 'choice')) {
          // `/choose <id> <n>` from attach: the answer to an ask_choice, checked and filled in.
          try {
            content = this.tools.normalizeLocal(content);
          } catch (e) {
            return fail('bad_choice', e instanceof ToolError ? e.message : (e as Error).message);
          }
        }
        const source: InputSource =
          isHostOrigin(origin) || clientId !== undefined
            ? { kind: 'agents_api' }
            : origin.kind === 'peer'
              ? { kind: 'a2a' }
              : { kind: 'owner_device' };
        const input: InputRecord = {
          inputId: inputId!,
          origin,
          content,
          replyRoute: localRoute(cmd.sessionKey),
          source,
          // Field by field: a client never sets origin, cause, source or channelRef; `loopGuard` is the lane's label.
          channelContext: { channel: 'local', ...withoutKey(withoutKey(cmd.input.channelContext, 'loopGuard'), 'nativeCommand') },
        };
        const answer = (r: CommandResult): Outcome => (r.ok ? { ok: true, value: { inputId: input.inputId, disposition: r.disposition } } : fail(r.reason, r.message));
        // PR-3: the answer is kept with the admission (or rejection) that decides it.
        const hooks = op && { decided: (r: CommandResult, e: SessionEvent) => op.settle(answer(r), e.seq) };
        const r =
          cmd.mode === 'observe'
            ? await lane.observe(input, hooks)
            : await lane.command({ type: 'input', sessionKey: cmd.sessionKey, input, mode: cmd.mode, ...(cmd.expectedTurnId ? { expectedTurnId: cmd.expectedTurnId } : {}) }, hooks);
        return answer(r);
      }
      case 'resolve': {
        if ('passOn' in cmd && cmd.passOn !== undefined) return fail('bad_request', 'passOn is only allowed for session callers');
        if (!('decision' in cmd)) return fail('bad_request', 'decision is required for resolve');
        // Answering on someone's behalf is the host's (its connection is authenticated with the token).
        if (cmd.onBehalfOf !== undefined && !isHostOrigin(origin)) return fail('not_eligible', 'onBehalfOf is for host connections');
        // And only where the deployment turned it on (decision 13: one explicit switch, default off).
        if (cmd.onBehalfOf !== undefined && !this.o.config.policy.answerOnBehalf) return fail('on_behalf_not_allowed', 'answering on behalf is off: set policy.answerOnBehalf: true');
        const answer = (r: CommandResult): Outcome => (r.ok ? { ok: true, value: {} } : fail(r.reason, r.message));
        const r = await lane.command({ ...cmd, origin });
        return answer(r);
      }
      case 'interrupt':
      case 'control': {
        const answer = (r: CommandResult): Outcome => (r.ok ? { ok: true, value: {} } : fail(r.reason, r.message));
        const r = await lane.command({ ...cmd, origin }, cmd.type === 'interrupt' && op ? interruptHooks(op, answer) : undefined);
        return answer(r);
      }
      case 'subscribe':
      case 'unsubscribe':
        return fail('use_subscribe', 'subscriptions belong to a connection');
    }
  }

  /** A session this daemon has run or registered: its log, a lane, or a pinned agent or launch. */
  private isOurSession(key: string): boolean {
    if (
      this.lanes.has(key) ||
      this.records.agentOf(key) !== undefined ||
      this.records.launchOf(key) !== undefined ||
      this.restoreFailures.has(key)
    ) {
      return true;
    }
    try {
      return this.hub.log.head(key) > 0;
    } catch {
      return this.index.get(key) !== undefined || this.hub.log.sessions().includes(key);
    }
  }

  /**
   * Every session this daemon has (`archived`, feature `session.archive`: `include` by default here;
   * the `sessions` frame's default is `exclude`, LocalServer). `includeChildren` (feature `dispatches`,
   * EX-9): default `false` omits harness-spawned subagents; parents carry `runningChildren` when > 0.
   */
  sessions(archived: ArchivedFilter = 'include', includeChildren = false): SessionInfo[] {
    // One listing reads what every session asks of it once: the machines (each session's placement and running state
    // asks them), each session's index row and where its adapter places it (several of its fields ask again). It
    // writes nothing, so what it read at its start is what it answers.
    if (this.listing) return this.listSessions(archived, includeChildren);
    this.listing = { machines: this.machines(), places: new Map() };
    try {
      return this.index.within(() => this.listSessions(archived, includeChildren));
    } finally {
      this.listing = undefined;
    }
  }

  /** What one listing (`sessions`) has read already; undefined outside one. */
  private listing: { machines: PlacementMachine[]; places: Map<string, HarnessPlace | undefined> } | undefined;

  private listSessions(archived: ArchivedFilter, includeChildren: boolean): SessionInfo[] {
    const ctx = this.childrenContext();
    // Prepared sessions (session.prepare) are listed before their first input; internal executor audit logs (`executors:*`) stay out of user listings.
    const keys = new Set(
      [...this.hub.log.sessions(), ...this.lanes.keys(), ...this.records.launchedSessions()].filter((key) => !key.startsWith('executors:')),
    );
    const all = [...keys].sort().map((sessionKey) => this.sessionInfo(sessionKey, ctx));
    const filtered = archived === 'include' ? all : all.filter((s) => (s.archivedAt !== undefined) === (archived === 'only'));
    if (!includeChildren) {
      return filtered.filter((s) => s.sessionKind !== 'subagent' && s.parent === undefined);
    }
    if (archived === 'only') return filtered;
    const present = new Set(filtered.map((s) => s.sessionKey));
    const out: SessionInfo[] = [...filtered];
    for (const parent of filtered) {
      if (parent.sessionKind === 'subagent') continue;
      const obs = this.observedForSession(parent.sessionKey, parent.placement, ctx);
      if (obs?.children?.length) {
        for (const child of obs.children) {
          if (present.has(child.id)) continue;
          present.add(child.id);
          out.push(this.subagentSessionInfo(parent, child));
        }
      }
      const snap = this.hub.snapshot(parent.sessionKey);
      for (const item of snap.activeItems) {
        if (item.type !== 'subagent' || present.has(item.itemId)) continue;
        present.add(item.itemId);
        out.push({
          sessionKey: item.itemId,
          harness: parent.harness,
          state: item.status === 'running' ? 'running' : item.status === 'failed' ? 'failed' : 'completed',
          head: 0,
          queued: 0,
          pendingRequests: [],
          live: item.status === 'running',
          parent: parent.sessionKey,
          sessionKind: 'subagent',
          ...(item.title ? { title: item.title.slice(0, 200) } : {}),
        });
      }
    }
    return out;
  }

  /** Precomputed maps shared across `sessions()` / `sessionsPast()` for O(1) child metadata lookup. */
  private childrenContext(): {
    subagentParents: Map<string, string>;
    activeCounts: Map<string, { explicit: number; subagent: number }>;
    obsBySession: Map<string, PlacementObserved>;
    obsByMachineNative: Map<string, PlacementObserved>;
  } {
    this.dispatches.settleDoneRequests((id) => this.waits.dispatcher.registry.get(id)?.state === 'done');
    const obsBySession = new Map<string, PlacementObserved>();
    const obsByMachineNative = new Map<string, PlacementObserved>();
    for (const m of this.machines()) {
      if (m.state === 'away') continue;
      for (const obs of m.observed ?? []) {
        if (obs.sessionKey) obsBySession.set(obs.sessionKey, obs);
        if (obs.nativeId) obsByMachineNative.set(`${m.name}\n${obs.nativeId}`, obs);
      }
    }
    return {
      subagentParents: this.dispatches.subagentParents(),
      activeCounts: this.dispatches.activeCountsByParent(),
      obsBySession,
      obsByMachineNative,
    };
  }

  private observedForSession(
    sessionKey: string,
    placement: Placement | undefined,
    ctx: ReturnType<Gateway['childrenContext']>,
  ): PlacementObserved | undefined {
    const direct = ctx.obsBySession.get(sessionKey);
    if (direct) return direct;
    if (placement?.nativeId) return ctx.obsByMachineNative.get(`${placement.machine}\n${placement.nativeId}`);
    return undefined;
  }

  private runningChildrenCount(
    sessionKey: string,
    placement: Placement | undefined,
    activeItems: readonly { type: string; status: string }[],
    ctx: ReturnType<Gateway['childrenContext']>,
  ): number {
    const counts = ctx.activeCounts.get(sessionKey);
    const explicit = counts?.explicit ?? 0;
    const durableSub = counts?.subagent ?? 0;
    const obs = this.observedForSession(sessionKey, placement, ctx);
    const obsRunning = obs?.runningChildren ?? (obs?.children ? obs.children.filter((c) => c.state === 'running').length : 0);
    const itemRunning = activeItems.filter((i) => i.type === 'subagent' && i.status === 'running').length;
    return explicit + Math.max(obsRunning, itemRunning, durableSub);
  }

  private subagentSessionInfo(parent: SessionInfo, child: ExecObservedChild): SessionInfo {
    return {
      sessionKey: child.id,
      harness: parent.harness,
      state: child.state,
      head: 0,
      queued: 0,
      pendingRequests: [],
      live: child.state === 'running',
      parent: parent.sessionKey,
      sessionKind: 'subagent',
      ...(child.startedAt !== undefined ? { createdAt: child.startedAt } : {}),
      ...(child.role ? { title: child.role } : {}),
    };
  }

  /** `sessions()` lists the session (the keys it reads). */
  private listedSession(key: string): boolean {
    if (key.startsWith('executors:')) return false;
    return this.lanes.has(key) || this.hub.log.sessions().includes(key) || this.records.launchedSessions().includes(key);
  }

  /** One `SessionInfo` of `sessions()`: from the snapshot, the tables and the index, never a read of the whole log. */
  private sessionInfo(sessionKey: string, ctx: ReturnType<Gateway['childrenContext']> = this.childrenContext()): SessionInfo {
    let s: ReturnType<Hub['snapshot']>;
    let snapshotFailure: RestoreFailure | undefined;
    try {
      s = this.hub.snapshot(sessionKey);
    } catch (e) {
      snapshotFailure = this.restoreFailures.get(sessionKey) ?? {
        kind: 'session',
        key: sessionKey,
        sessionKey,
        code: 'corrupt_log',
        reason: e instanceof Error ? e.message : String(e),
        at: Date.now(),
      };
      this.recordRestoreFailure(snapshotFailure);
      s = {
        sessionKey,
        seq: 0,
        harness: '',
        generation: 0,
        state: 'error',
        turn: null,
        partialText: '',
        queued: [],
        activeItems: [],
        plan: null,
        headline: null,
        pendingRequests: [],
        attention: { state: 'idle', reasons: [], since: 0, seq: 0 },
      };
    }
    const launch = this.records.launchOf(sessionKey);
    const row = this.index.get(sessionKey);
    const bound = this.observeBound(sessionKey, row);
    const caps = this.capsOf(sessionKey, bound?.observe, s.harness);
    const placement = this.placementOf(sessionKey, s.harness, row);
    const titled = this.titleOf(sessionKey, row);
    const restoreFailure = this.activeRestoreFailure(sessionKey) ?? snapshotFailure;
    // A pane-hosted session (including one temporarily following a hand-resumed terminal) is not an adopted observed terminal agent.
    const observed = this.isObservedSession(sessionKey, row) ? bound : undefined;
    const state = restoreFailure ? 'error' : placement.observed && row?.endedAt !== undefined && placement.running !== true ? 'ended' : s.state;
    const resolvedState = resolveSessionState({
      state,
      placement,
      pendingRequests: s.pendingRequests.length,
      attention: s.attention,
      endedAt: row?.endedAt,
      lastAt: row?.lastAt,
      ...(restoreFailure ? { restoreFailure } : {}),
    });
    const parent = ctx.subagentParents.get(sessionKey);
    const runningChildren = parent === undefined ? this.runningChildrenCount(sessionKey, placement, s.activeItems, ctx) : 0;
    const lane = this.lanes.get(sessionKey);
    const live = lane !== undefined && (restoreFailure === undefined || lane.harnessOpen());
    return {
      sessionKey,
      harness: s.harness,
      state,
      head: s.seq,
      ...(s.turn ? { turnId: s.turn.turnId } : {}),
      queued: s.queued.length,
      pendingRequests: s.pendingRequests.map((r) => r.requestId),
      live,
      ...(launch ? { launch: launchView(launch) } : {}),
      ...(s.attention ? { attention: s.attention } : {}),
      ...this.observedInfo(observed),
      ...(caps ? { caps } : {}),
      // SI-1: every listed session has one (its machine and hosting always said).
      placement,
      ...(row?.archivedAt !== undefined ? { archivedAt: row.archivedAt } : {}),
      ...(row?.endedAt !== undefined ? { endedAt: row.endedAt } : {}),
      // Feature `sessions.where`: the index's own times, the same values its `sessions.past` entry has.
      ...(row?.createdAt !== undefined ? { createdAt: row.createdAt } : {}),
      ...(row?.lastAt !== undefined ? { lastAt: row.lastAt } : {}),
      // Feature `session.rename` (SI-2): the session's title and where it came from.
      ...(titled ? { title: titled.title, titleSource: titled.titleSource } : {}),
      ...(row?.firstLine !== undefined ? { firstLine: row.firstLine } : {}),
      ...((ctx) => (ctx ? { context: ctx } : {}))(this.resolveContextUsage(sessionKey, row, placement)),
      resolvedState,
      ...(parent !== undefined ? { parent, sessionKind: 'subagent' as const } : {}),
      ...(runningChildren > 0 ? { runningChildren } : {}),
    };
  }

  /**
   * The latest `session.bound` that carries `observe` of a module agent's session (an adopted
   * terminal agent, observe-only §2.5), or of any session whose binding declares it started in a
   * pane (`origin: "pane"`, a pane-hosted session, session-placement §5.3), from the session index
   * (no log is read).
   */
  private observeBound(sessionKey: string, row: IndexRow | undefined = this.index.get(sessionKey)): { nativeId: string; observe: ObserveDeclaration } | undefined {
    if (!row?.observe) return undefined;
    if (row.observe.origin === 'pane') return { nativeId: row.observeNative ?? '', observe: row.observe };
    if (this.isHostDrivenSession(sessionKey, row)) {
      // Driven session temporarily following a hand-resumed terminal: expose its observe declaration only while live.
      if (this.lanes.get(sessionKey)?.harnessOpen() === true) return { nativeId: row.observeNative ?? '', observe: row.observe };
      return undefined;
    }
    if (row.observeNative === undefined || ![...this.moduleAgents.keys()].some((n) => sessionKey.startsWith(`${n}:`))) return undefined;
    return { nativeId: row.observeNative, observe: row.observe };
  }

  /** The module agent a session runs on (`agents.provide`): its lane's agent, or its key's prefix. */
  private providedOf(sessionKey: string): { agent: AgentConfig; adapter: HarnessAdapter } | undefined {
    const byLane = this.moduleAgents.get(this.laneInfo.get(sessionKey)?.agent.name ?? '');
    return byLane ?? [...this.moduleAgents.entries()].find(([n]) => sessionKey.startsWith(`${n}:`))?.[1];
  }

  /**
   * Whether `sessionKey` is owned and driven by the host (never an `observe:` or module-provided
   * observed session), proven by durable host-ownership records (`place:<key>`, launch/agent pins,
   * `session.placed.agent`, or a host-started pane `origin: 'pane'`).
   */
  private isHostDrivenSession(sessionKey: string, row: IndexRow | undefined = this.index.get(sessionKey)): boolean {
    if (sessionKey.startsWith('observe:') || this.providedOf(sessionKey) !== undefined) return false;
    if (this.placeRecord(sessionKey) !== undefined) return true;
    if (this.records.launchOf(sessionKey) !== undefined) return true;
    if (this.records.agentOf(sessionKey) !== undefined) return true;
    if (row?.agent !== undefined) return true;
    if (row?.observe?.origin === 'pane') return true;
    return false;
  }

  /**
   * Whether `sessionKey` is a hand-opened observed terminal session (owned by a module-provided
   * observe agent) rather than one agents-io hosts itself. A host-driven session stays host-driven
   * even when its executor temporarily follows a hand-resumed terminal (`observe` without `origin: 'pane'`).
   * Works before `modules.start()` (when `moduleAgents` is still empty) via `observe:` prefix and
   * durable host-ownership records.
   */
  private isObservedSession(sessionKey: string, row: IndexRow | undefined = this.index.get(sessionKey)): boolean {
    if (this.providedOf(sessionKey) !== undefined) return true;
    if (row?.observe === undefined || row.observe.origin === 'pane') return false;
    if (this.isHostDrivenSession(sessionKey, row)) return false;
    return true;
  }

  /**
   * Whether `sessionKey` is currently backed by a hand-opened or hand-resumed terminal (either a
   * pure observed session or a host-driven session temporarily following an unowned terminal
   * without `origin: 'pane'`). Used by RQ-6/RQ-8 delegation safety gates so neither pure observed
   * sessions nor hand-resumed terminals can act as autonomous `standing: 'answer'` delegates or
   * have their observed screen prompts delegated away from the owner.
   */
  private hasObservedTerminal(sessionKey: string, row: IndexRow | undefined = this.index.get(sessionKey)): boolean {
    return this.isObservedSession(sessionKey, row) || (row?.observe !== undefined && row.observe.origin !== 'pane');
  }

  /**
   * Whether the session's machine is there (`caps.available` and `placement.state`, one function):
   * the open binding's adapter (a launched session's, a terminal's that holds it) wins; else the
   * adapter of the instance its next turn runs on. Undefined: not known (a module agent's without a lane).
   */
  private availableOf(sessionKey: string, run: KernelSessionRun | undefined, provided: boolean): 'ready' | 'away' | undefined {
    let available: 'ready' | 'away' | undefined;
    if (run !== undefined && !provided) {
      const a = this.adapterOf(sessionKey, run.harness);
      if (a) available = a.availability?.state() ?? 'ready';
    }
    const lane = this.lanes.get(sessionKey);
    if (lane) available = lane.available();
    return available;
  }

  /** The adapter a session's turns on `instance` run on (its launch's, else the instance's); undefined when there is none now. */
  private adapterOf(sessionKey: string, instance: string): HarnessAdapter | undefined {
    try {
      return this.launched.get(sessionKey)?.adapter(instance) ?? this.declared(instance);
    } catch {
      return undefined;
    }
  }

  /** `subscribe`'s answer (LocalHost): a known session's `placement`, the same object as its `SessionInfo.placement`. */
  sessionPlacement(sessionKey: string): Placement | undefined {
    return this.isOurSession(sessionKey) ? this.placement(sessionKey) : undefined;
  }

  /**
   * Feature `session.placement` (PL-1): where the session runs (`SessionInfo.placement`, the chat
   * `/status`). Since feature `sessions.where` (SI-1) every session this daemon knows has one: its
   * machine and hosting kind are always said, and only `harness` is left out when no instance names
   * it. Callers that take `undefined` for "unknown" now read the fields instead.
   */
  placement(sessionKey: string): Placement {
    return this.placementOf(sessionKey, this.hub.snapshot(sessionKey).harness, this.index.get(sessionKey));
  }

  /**
   * `placement` from what is known, never guessed (PL-1): a session whose adapter runs it elsewhere
   * (`HarnessAdapter.placeOf`: `remote`, the executors' observe adapter) is on that machine; any
   * other on the daemon's own (`local`). A local one's directory is its open lane's, else where a
   * lane would open now (the launch, a `cwd:` pin, the agent's), else (no agent any more) what its
   * first open chose (`session.placed`); the model fields from what is set for the session
   * (`run:<key>`; a preset no longer given is not said), what the harness reported from the index.
   */
  private placementOf(sessionKey: string, boundHarness: string, row: IndexRow | undefined): Placement {
    // A task run's session: what it was bound to (its agent and overrides are the run's, not what `sessionRun` would pick).
    const taskRun = sessionKey.startsWith('run:');
    const placeBox = { value: this.placeRecord(sessionKey) };
    const runOverride = taskRun ? undefined : this.runOverride(sessionKey);
    let run: KernelSessionRun | undefined;
    try {
      run = taskRun ? undefined : this.sessionRun(sessionKey, runOverride, { boundHarness, row, hasRow: true, place: placeBox });
    } catch {
      run = undefined;
    }
    const provided = this.providedOf(sessionKey);
    // SI-1: a session whose instance nothing names any more (its agent was removed, its log bound none)
    // still has a machine and a hosting kind; only `harness` is left out (it is already optional).
    const instance = provided ? provided.adapter.id : (run?.harness ?? (boundHarness || undefined));
    const place = instance !== undefined ? this.placeFor(sessionKey, instance, provided) : undefined;
    // A host-driven session stays non-observed even when temporarily following a hand-resumed terminal.
    const observed = this.isObservedSession(sessionKey, row);
    // SI-1: the machine, in order. `place` is what the session's own adapter says; after it, what the
    // session's records name, so a session that ran elsewhere is never listed as this machine's
    // because the executors module is down or its machine was un-enrolled. `local` only when nothing
    // names another: for a session agents-io's own lanes run that is a fact (PL-1), and for a module
    // agent's whose module is gone and that left no record it is PL-1's one known limit.
    const named = place?.machine ?? placeBox.value?.machine ?? (instance !== undefined ? parsePlacedInstance(instance)?.machine : undefined) ?? row?.machine;
    const machine = named ?? LOCAL_MACHINE;
    // A fallback names it, so nothing of that machine can be read now: it is not this host's, and its state is unknown.
    const fallback = place === undefined && named !== undefined && named !== LOCAL_MACHINE;
    const self = place ? place.self === true : !fallback;
    const hostname = self ? (place?.hostname ?? osHostname()) : place?.hostname;
    let cwd: string | undefined;
    // A session created on another machine: the directory as that machine checked it (home shortened), else as sent.
    if (place) {
      const rec = placeBox.value;
      cwd = (rec && !inProcess(rec) ? rec.shown : undefined) ?? place.cwd ?? row?.cwd;
    }
    else if (fallback) {
      const rec = placeBox.value;
      cwd = (rec && !inProcess(rec) ? (rec.shown ?? rec.cwd) : undefined) ?? row?.cwd;
    }
    else {
      const open = this.laneInfo.get(sessionKey)?.cwd;
      cwd = open !== undefined ? shortenHome(open) : ((taskRun ? undefined : this.chosenCwd(sessionKey)) ?? row?.cwd);
    }
    const kind = place ? place.kind : provided ? undefined : (run?.kind ?? (instance !== undefined ? this.o.config.harnesses[instance]?.kind : undefined));
    const state = fallback ? undefined : this.availableOf(sessionKey, run, !!provided);
    const o = observed || taskRun ? undefined : runOverride;
    const set = o ? this.overridePreset(o) : undefined;
    const chosen = o ? runPlacement(o, set !== undefined, set?.preset.profile) : {};
    let nativeId = (observed ? row?.observeNative : undefined) ?? (instance !== undefined ? row?.natives[instance] : undefined);
    if (nativeId !== undefined && place?.machineId !== undefined && nativeId.startsWith(`${place.machineId}/`)) nativeId = nativeId.slice(place.machineId.length + 1);
    const effort = observed ? undefined : (run?.effort ?? chosen.effort);
    // Feature `session.pane`: what runs the harness. A pane-hosted session is one created in a tab (`place:` with `pane`), or one whose binding says agents-io started it there;
    // a session whose terminal UI `aio tui` holds, or whose conversation is currently held by a hand-opened terminal, runs in `'terminal'` while live.
    const handFollowed = !observed && row?.observe !== undefined && row.observe.origin !== 'pane' && this.lanes.get(sessionKey)?.harnessOpen() === true;
    const panePlaced = !observed && (row?.observe?.origin === 'pane' || (!taskRun && placeBox.value?.pane !== undefined));
    const hosting: Placement['hosting'] = observed || handFollowed || this.takeovers.get(sessionKey)?.takeover.connected ? 'terminal' : panePlaced ? 'pane' : 'headless';
    const version = row?.start?.version ?? (instance !== undefined ? this.instanceVersion.get(instance) : undefined);
    const machinesList = observed && !fallback && state !== 'away' && row?.endedAt === undefined ? this.machines() : undefined;
    const running = this.runningOf(sessionKey, { observed, state, fallback, machine, observeNative: row?.observeNative, endedAt: row?.endedAt, machines: machinesList });
    const liveMachine =
      observed && running === true
        ? (machinesList ?? this.machines()).find((x) => x.name === machine && x.observeTrusted !== false)
        : undefined;
    const bareObserveNative = authoritativeConversationId(row?.observeNative, liveMachine?.machineId ?? place?.machineId);
    const liveObsEntry = liveMachine?.observed?.find((e) => {
      if (e.sessionKey === sessionKey) return true;
      if (bareObserveNative === undefined) return false;
      const obsId =
        authoritativeConversationId(e.conversationId, liveMachine.machineId) ??
        authoritativeConversationId(e.nativeId, liveMachine.machineId);
      return obsId === bareObserveNative;
    });
    // PL-1: the pane agents-io started is said only while its binding is live (open on this host); one that exited or never
    // started is not shown (herdr may have given its id to another tab since). For a live observed session, prefer the live
    // observed pane so pane moves are reflected immediately.
    const paneShown =
      (liveObsEntry?.pane ? liveObsEntry.pane : undefined) ??
      (row?.pane && (!panePlaced || this.lanes.get(sessionKey)?.harnessOpen() === true) ? row.pane : undefined);
    let tabShown: Placement['tab'];
    if (running === true) {
      if (observed) {
        // Live observation is authoritative (including when it has no tab: never resurrect a stale recorded tab).
        if (liveObsEntry) {
          if (liveObsEntry.tab) tabShown = { ...liveObsEntry.tab };
        } else if (row?.start?.tab && (paneShown === undefined || row.start.tab.pane === undefined || row.start.tab.pane === paneShown.id)) {
          tabShown = { ...row.start.tab };
        }
      } else if (hosting === 'pane' && row?.start?.tab && (paneShown === undefined || row.start.tab.pane === undefined || row.start.tab.pane === paneShown.id)) {
        tabShown = { ...row.start.tab };
      }
    }
    const harnessKind =
      canonicalHarnessKind(liveObsEntry?.harnessKind) ??
      canonicalHarnessKind(kind) ??
      canonicalHarnessKind(liveObsEntry?.kind);
    const conversationId =
      authoritativeConversationId(liveObsEntry?.conversationId, liveMachine?.machineId ?? place?.machineId) ??
      authoritativeConversationId(liveObsEntry?.nativeId, liveMachine?.machineId ?? place?.machineId) ??
      authoritativeConversationId(nativeId, place?.machineId);
    return {
      machine,
      self,
      ...(hostname ? { hostname } : {}),
      ...(state !== undefined ? { state } : {}),
      ...(cwd !== undefined ? { cwd } : {}),
      ...(paneShown ? { pane: paneShown } : {}),
      ...(tabShown ? { tab: tabShown } : {}),
      hosting,
      // Feature `session.running` (SI-7): derived here, beside `state` and `caps.available`; left out when it cannot be told.
      ...(running === undefined ? {} : { running }),
      ...(instance !== undefined ? { harness: { ...(kind ? { kind } : {}), instance, ...(place?.target ? { target: place.target } : {}), ...(version !== undefined ? { version } : {}) } } : {}),
      ...(harnessKind !== undefined ? { harnessKind } : {}),
      ...(chosen.modelName !== undefined ? { model: chosen.modelName } : {}),
      ...(chosen.modelSource !== undefined ? { modelSource: chosen.modelSource } : {}),
      ...(chosen.profile !== undefined ? { profile: chosen.profile } : {}),
      // What the harness reported, of the instance it runs on now (a switched session's earlier one is not said).
      ...(row?.modelId !== undefined && (row.modelHarness === undefined || row.modelHarness === instance || observed) ? { modelId: row.modelId } : {}),
      ...(effort !== undefined ? { effort } : {}),
      ...(chosen.mode !== undefined ? { mode: chosen.mode } : {}),
      ...(nativeId !== undefined ? { nativeId } : {}),
      ...(conversationId !== undefined ? { conversationId } : {}),
      observed,
      chat: { status: 'adopted' as const },
      // Launch material (PL-12): what its latest launch got, as its log says (the index); never the text.
      ...(row?.launch ? { launchMaterial: { ...row.launch, ...(row.launch.ignored ? { ignored: [...row.launch.ignored] } : {}) } } : {}),
    };
  }

  /**
   * Feature `session.running` (SI-7): whether a process of the session's harness holds it now, from
   * what this host already holds. Synchronous and local: a listing never queries a machine for it.
   * Undefined means "cannot be told", and is left out of `placement` rather than guessed:
   *  - its machine is away (this host's binding state is stale), or only a fallback names the machine
   *    (§1.2: nothing of that machine can be read now);
   *  - an adopted terminal agent whose machine sends no `observed` list at all (no observe there).
   */
  private runningOf(sessionKey: string, o: { observed: boolean; state: 'ready' | 'away' | undefined; fallback: boolean; machine: string; observeNative: string | undefined; endedAt?: number; machines?: PlacementMachine[] }): boolean | undefined {
    // Once an observed session has recorded `session_ended` (and not been re-bound since), it is known not running even if its machine is now away.
    if (o.observed && o.endedAt !== undefined) return false;
    if (o.fallback || o.state === 'away') return undefined;
    // `aio tui` holds the session in a person's terminal: that terminal is the process running it.
    if (this.takeovers.get(sessionKey)?.takeover.connected) return true;
    if (o.observed) {
      // An adopted agent runs while its machine's latest `observed` list still has it, whatever its
      // `state` (an idle adopted terminal runs); the executor lists only live ones. Matched by the key
      // it was adopted under, else by the native id its binding carries.
      const m = (o.machines ?? this.machines()).find((x) => x.name === o.machine);
      if (m === undefined || m.state === 'away' || m.observed === undefined) return undefined;
      const bareObserveNative = authoritativeConversationId(o.observeNative, m.machineId);
      if (
        m.observed.some((e) => {
          if (e.sessionKey === sessionKey) return true;
          if (bareObserveNative === undefined) return false;
          const obsId =
            authoritativeConversationId(e.conversationId, m.machineId) ??
            authoritativeConversationId(e.nativeId, m.machineId);
          return obsId === bareObserveNative;
        })
      ) return true;
      return m.observeTrusted === false ? undefined : false;
    }
    // Headless, and a tab agents-io opened: the lane that drives it, here (a remote session's lane is
    // this host's too: its adapter holds the binding). A lane closed by its idle timeout is false.
    return this.lanes.get(sessionKey)?.harnessOpen() === true;
  }

  /** Where the session's adapter on `instance` says it runs (`HarnessAdapter.placeOf`); undefined: on this machine. */
  private placeFor(sessionKey: string, instance: string, provided = this.providedOf(sessionKey)): HarnessPlace | undefined {
    const places = this.listing?.places;
    if (!places) return this.adapterPlace(sessionKey, instance, provided);
    const k = `${provided ? 'provided' : 'instance'}\n${instance}\n${sessionKey}`;
    if (places.has(k)) return places.get(k);
    const place = this.adapterPlace(sessionKey, instance, provided);
    places.set(k, place);
    return place;
  }

  private adapterPlace(sessionKey: string, instance: string, provided: { agent: AgentConfig; adapter: HarnessAdapter } | undefined): HarnessPlace | undefined {
    const adapter = provided ? provided.adapter : this.adapterOf(sessionKey, instance);
    try {
      return adapter ? innerAdapter(adapter).placeOf?.(sessionKey) : undefined;
    } catch {
      return undefined;
    }
  }

  /**
   * A session's first open (PL-6): `session.placed` says what it chose (agent, machine, directory,
   * harness), so the index is rebuilt from the log. Once per session: a session the index has as
   * placed (written before, or one from before the event) gets none. Never fails the open.
   */
  private placeOnFirstOpen(sessionKey: string, agent: AgentConfig): void {
    const row = this.index.get(sessionKey);
    if (row?.placed) return;
    try {
      const p = this.placementOf(sessionKey, this.hub.snapshot(sessionKey).harness, row);
      // PL-6: a session whose instance nothing names is not placed (as before SI-1, when it had no placement at all).
      if (!p.harness) return;
      const place = p.self && p.machine === LOCAL_MACHINE && !p.observed ? undefined : this.placeFor(sessionKey, p.harness?.instance ?? '');
      this.hub.append(sessionKey, {
        ts: Date.now(),
        level: 'detail',
        audience: 'status',
        durability: 'durable',
        body: {
          t: 'session.placed',
          ...(agent.configured ? { agent: agent.name } : {}),
          machine: p.machine,
          ...(place?.machineId !== undefined ? { machineId: place.machineId } : {}),
          ...(p.cwd !== undefined ? { cwd: p.cwd } : {}),
          ...(p.harness?.kind !== undefined ? { kind: p.harness.kind } : {}),
          ...(p.harness ? { instance: p.harness.instance } : {}),
        },
      });
    } catch (e) {
      this.log('warn', `${sessionKey}: session.placed not written: ${(e as Error).message}`);
    }
  }

  /** The working directory a lane of the session would open in (as `lane()` chooses it), home shortened; undefined without an agent. */
  private chosenCwd(sessionKey: string): string | undefined {
    const c = this.o.config;
    let agent: AgentConfig;
    try {
      agent = this.laneInfo.get(sessionKey)?.agent ?? this.pickAgent(sessionKey, undefined);
    } catch {
      return undefined;
    }
    const pinned = agent.configured ? this.records.launchOf(sessionKey)?.cwd : undefined;
    const cwd = pinned ?? this.records.flag(`cwd:${sessionKey}`) ?? (agent.configured ? (agent.cwd ?? c.harnesses[agent.harness]?.cwd ?? c.cwd) : c.cwd);
    return cwd !== undefined ? shortenHome(cwd) : undefined;
  }

  /** What the launch and pin tables say of a session's directory (the index's build, PL-6). */
  private indexTables(sessionKey: string): { cwd?: string } {
    const cwd = this.records.launchOf(sessionKey)?.cwd ?? this.records.flag(`cwd:${sessionKey}`);
    return cwd !== undefined ? { cwd: shortenHome(cwd) } : {};
  }

  /**
   * Feature `session.placement`: the machines a session can run on (the `machines` frame,
   * `KernelContext.placement.machines`): `local` first, with the kinds of the instances that run
   * here, then those of the module that provides other machines (the executors'), whose `local`
   * (the local observe child) is merged into this one instead of listed twice.
   */
  machines(): PlacementMachine[] {
    if (this.listing) return this.listing.machines;
    const c = this.o.config;
    const instances: { target: string; kind: string; flavor?: string }[] = [];
    for (const inst of Object.values(c.harnesses)) {
      // A `remote` instance is never this machine's, also when its adapter cannot be built now.
      if (inst.unavailable || inst.kind === 'remote') continue;
      const a = this.declared(inst.name);
      // An instance whose adapter runs its sessions elsewhere is that machine's, not this one's.
      if (a && typeof innerAdapter(a).placeOf === 'function') continue;
      const flavor = acpInstanceFlavor(inst);
      instances.push({ target: inst.name, kind: inst.kind, ...(flavor !== undefined ? { flavor } : {}) });
    }
    const others = this.modules.placementMachines();
    // The provider's `local` (the local observe child, or an executor enrolled under that name): its agents, kinds and targets join this one's.
    const own = others.find((m) => m.name === LOCAL_MACHINE);
    const all = [...instances, ...(own?.instances ?? [])];
    const defaultCwd = c.cwd !== undefined ? shortenHome(c.cwd) : own?.defaultCwd;
    const hostVersion = this.o.release?.version;
    const local: PlacementMachine = {
      name: LOCAL_MACHINE,
      ...(own?.machineId ? { machineId: own.machineId } : {}),
      self: true,
      hostname: osHostname(),
      state: 'ready',
      ...(hostVersion ? { version: hostVersion, versionRelation: 'current' as const } : {}),
      kinds: [...new Set([...all.map((i) => i.kind), ...(own?.kinds ?? [])])],
      ...(defaultCwd !== undefined ? { defaultCwd } : {}),
      instances: all,
      // Feature `session.pane`: this machine opens herdr tabs through its local executor child (its pane-only instances).
      ...(own?.pane && own.state === 'ready' ? { pane: own.pane } : {}),
      ...(own?.observed ? { observed: own.observed } : {}),
      // What the local executor child keeps for the agents here (the aio skill per target, `aio`).
      ...(own?.agentTools ? { agentTools: own.agentTools } : {}),
    };
    return [local, ...others.filter((m) => m.name !== LOCAL_MACHINE)];
  }

  /**
   * Reachable sessions (`agents.list`, feature `agents.list`, INVARIANTS RF-21):
   * - Session-scope caller: hosted sessions (not shared, isolated, ended, or `run:`), observed
   *   sessions only while they have an active listener, and always the caller itself (`you: true`).
   * - Owner/host (no `caller`): every session `sessions('exclude', false)` shows, plus any unadopted
   *   observed session with an active listener.
   * Never includes titles or conversation content (OV-8), never writes to `hub.log`, and caps at
   * `AGENTS_LIST_LIMIT` rows while preserving the caller's `you: true` row.
   */
  agentsList(
    caller?: { session: string; machineId: string | null; harness?: string; observed?: boolean },
    opts: { only?: string } = {},
  ): AgentsListAnswer {
    // `only`: the one row this listing would give that session (`readableBy`, RF-22), nothing else computed.
    const only = opts.only;
    const activeListeningByTarget = new Map<string, Set<ListenKind>>();
    for (const l of this.listen.manager.listListeners({}).listeners) {
      if (l.state !== 'active') continue;
      let set = activeListeningByTarget.get(l.target);
      if (!set) {
        set = new Set<ListenKind>();
        activeListeningByTarget.set(l.target, set);
      }
      for (const k of l.kinds) set.add(k);
    }
    const listeningOf = (target: string): ListenKind[] => {
      const set = activeListeningByTarget.get(target);
      return set ? ([...set].sort() as ListenKind[]) : [];
    };

    const machines = this.machines();
    const machineById = new Map<string, PlacementMachine>();
    const obsByMachineNativeId = new Map<string, { machine: string; obs: PlacementObserved }>();
    const obsBySessionKey = new Map<string, { machine: string; obs: PlacementObserved }>();
    for (const m of machines) {
      if (m.machineId) machineById.set(m.machineId, m);
      for (const obs of m.observed ?? []) {
        if (obs.sessionKey) obsBySessionKey.set(obs.sessionKey, { machine: m.name, obs });
        if (m.machineId && obs.nativeId) {
          obsByMachineNativeId.set(`${m.machineId}\n${obs.nativeId}`, { machine: m.name, obs });
        }
      }
    }

    const parseObserveTarget = (target: string): { machineId: string; nativeId: string } | undefined => {
      if (!target.startsWith('observe:')) return undefined;
      const rest = target.slice('observe:'.length);
      const slash = rest.indexOf('/');
      if (slash <= 0 || slash >= rest.length - 1) return undefined;
      return { machineId: rest.slice(0, slash), nativeId: rest.slice(slash + 1) };
    };

    const canFor = (session: string, reachable: boolean): AgentReachCapability[] => {
      if (caller && session === caller.session) return [];
      if (!reachable) return [];
      const info = this.listenTargetInfo(session);
      return info?.projected === true ? ['tell', 'ask'] : ['tell'];
    };

    const entries: AgentReachEntry[] = [];
    const seen = new Set<string>();
    const sessions = this.sessions('exclude', false);

    for (const s of sessions) {
      const key = s.sessionKey;
      if (only !== undefined && key !== only) continue;
      const isRun = key.startsWith('run:');
      if (isInternalStreamKey(key) && !isRun) continue;
      const isSelf = caller !== undefined && key === caller.session;
      const row = this.index.get(key);
      const isEnded = s.state === 'ended' || s.endedAt !== undefined || row?.endedAt !== undefined || this.isSessionEnded(key);
      const isIsolated = this.moduleSessionIsolated.get(key) === true;
      // Whether people other than the owners write in matters only to a session that can still be reached.
      const isShared = !isRun && !isIsolated && !isEnded && this.isSharedListenSession(key);
      const isObserved = s.placement?.observed === true || this.isObservedSession(key, row);
      const listening = listeningOf(key);

      if (caller && !isSelf) {
        if (isRun || isShared || isIsolated || isEnded) continue;
        if (isObserved && listening.length === 0) continue;
      }

      seen.add(key);
      const parsedObs = parseObserveTarget(key);
      const obsMatch =
        obsBySessionKey.get(key) ??
        (parsedObs ? obsByMachineNativeId.get(`${parsedObs.machineId}\n${parsedObs.nativeId}`) : undefined);
      const machine =
        s.placement?.machine ??
        obsMatch?.machine ??
        (parsedObs ? (machineById.get(parsedObs.machineId)?.name ?? this.executorMachineName(parsedObs.machineId) ?? parsedObs.machineId) : LOCAL_MACHINE);
      const harness =
        s.placement?.harness?.kind ??
        obsMatch?.obs.kind ??
        (isSelf && caller?.harness ? caller.harness : undefined) ??
        (s.harness ? s.harness : undefined);
      const rawCwd = s.placement?.cwd ?? obsMatch?.obs.cwd;
      const cwd = rawCwd ? shortenHome(rawCwd) : undefined;
      const state = isEnded
        ? 'ended'
        : s.placement?.state === 'away'
          ? 'away'
          : isObserved && obsMatch?.obs.state
            ? obsMatch.obs.state
            : s.state;
      const reachable = !isShared && !isIsolated && !isEnded && !isRun && (!isObserved || listening.length > 0 || row !== undefined || this.listedSession(key));

      entries.push({
        session: key,
        machine,
        ...(harness ? { harness } : {}),
        ...(cwd ? { cwd } : {}),
        state,
        listening,
        can: canFor(key, reachable),
        ...(isSelf ? { you: true as const } : {}),
      });
    }

    const extraObservedTargets = new Set<string>();
    for (const target of activeListeningByTarget.keys()) {
      if (!seen.has(target) && (target.startsWith('observe:') || this.isObservedSession(target))) {
        extraObservedTargets.add(target);
      }
    }
    if (caller && !seen.has(caller.session)) {
      extraObservedTargets.add(caller.session);
    }

    for (const target of extraObservedTargets) {
      if (only !== undefined && target !== only) continue;
      const isSelf = caller !== undefined && target === caller.session;
      const row = this.index.get(target);
      if (!isSelf) {
        if (target.startsWith('run:') || this.isSubagentSession(target)) continue;
        if (row?.archivedAt !== undefined) continue;
        if (this.isSessionEnded(target)) continue;
        if (this.isSharedListenSession(target)) continue;
        if (this.moduleSessionIsolated.get(target) === true) continue;
      }
      const isEnded = row?.endedAt !== undefined || this.isSessionEnded(target);
      const isShared = this.isSharedListenSession(target);
      const isIsolated = this.moduleSessionIsolated.get(target) === true;
      const listening = listeningOf(target);
      if (caller && !isSelf && listening.length === 0) continue;

      seen.add(target);
      const parsedObs = parseObserveTarget(target);
      const obsMatch =
        obsBySessionKey.get(target) ??
        (parsedObs ? obsByMachineNativeId.get(`${parsedObs.machineId}\n${parsedObs.nativeId}`) : undefined);
      const info = this.listenTargetInfo(target);
      const machineEntry = parsedObs
        ? machineById.get(parsedObs.machineId)
        : caller && isSelf && caller.machineId
          ? machineById.get(caller.machineId)
          : undefined;
      const machineFromId =
        parsedObs
          ? (machineEntry?.name ?? this.executorMachineName(parsedObs.machineId) ?? parsedObs.machineId)
          : caller && isSelf && caller.machineId
            ? (machineEntry?.name ?? this.executorMachineName(caller.machineId) ?? caller.machineId)
            : (info?.machine ?? LOCAL_MACHINE);
      const machine = obsMatch?.machine ?? machineFromId;
      const harness = obsMatch?.obs.kind ?? (isSelf ? caller?.harness : undefined) ?? info?.harnessKind;
      const rawCwd = obsMatch?.obs.cwd;
      const cwd = rawCwd ? shortenHome(rawCwd) : undefined;
      const machineAway =
        machineEntry?.state === 'away' ||
        (obsMatch !== undefined && machines.some((m) => m.name === obsMatch.machine && m.state === 'away'));
      const state = isEnded ? 'ended' : machineAway ? 'away' : (obsMatch?.obs.state ?? 'idle');
      const reachable = !isShared && !isIsolated && !isEnded && !target.startsWith('run:');

      entries.push({
        session: target,
        machine,
        ...(harness ? { harness } : {}),
        ...(cwd ? { cwd } : {}),
        state,
        listening,
        can: canFor(target, reachable),
        ...(isSelf ? { you: true as const } : {}),
      });
    }

    entries.sort((a, b) => (a.session < b.session ? -1 : a.session > b.session ? 1 : 0));

    let truncated = false;
    let out = entries;
    if (entries.length > AGENTS_LIST_LIMIT) {
      truncated = true;
      const youIdx = entries.findIndex((e) => e.you === true);
      out = entries.slice(0, AGENTS_LIST_LIMIT);
      if (youIdx >= AGENTS_LIST_LIMIT) {
        out = [...entries.slice(0, AGENTS_LIST_LIMIT - 1), entries[youIdx]!];
      }
    }

    this.log('debug', 'agents.list', {
      caller: caller?.session ?? 'owner',
      count: out.length,
      truncated,
    });

    return truncated ? { agents: out, truncated: true } : { agents: out };
  }

  // ---- session.create and models (features `session.create.place`, `models`; PL-3, PL-5) ----

  /**
   * `session.create` (the client frame, `KernelContext.sessions.create`): once per principal and
   * `opId` (PR-3, PL-5): every value is checked before anything is written, then the agent, the
   * launch, the place, the chosen name and `session.placed` are written together, then the first
   * message goes through the normal input path. The key is minted from the principal and `opId`,
   * so a retry after a crash finds the session the first attempt made, without checking its values
   * again. A refusal that may pass later (the machine away, its answer late) is not kept: a retry
   * with the same `opId` checks again.
   */
  createSession(
    args: SessionCreateArgs & { opId: string },
    origin: Origin,
    opts?: { onSessionReady?: (sessionKey: string) => void },
  ): Promise<Outcome> {
    if (this.stopped) return Promise.resolve(fail('stopped', 'daemon is stopping'));
    const principal = origin.principal?.id ?? 'local';
    return this.clientOps.run({ principal, opId: args.opId, frameType: 'session.create', sessionKey: '' }, () => this.createOnce(args, origin, principal, opts), CREATE_UNDECIDED);
  }

  private async createOnce(
    args: SessionCreateArgs & { opId: string },
    origin: Origin,
    principal: string,
    opts?: { onSessionReady?: (sessionKey: string) => void },
  ): Promise<Outcome> {
    // A key the caller names: any key `session.prepare`, an input or `lanes.open` may open, so every caller that may create may name it; never a task run's.
    const named = args.sessionKey;
    if (named !== undefined && (typeof named !== 'string' || !named || named.startsWith('run:'))) return refusal('invalid_frame', `${JSON.stringify(named)} is not a key a session is created under (run:… keys are task runs', run.start makes them)`, { sessionKey: named });
    const agent = this.createAgent(args.agent);
    if (!agent.ok) return agent;
    // CK-3: scoped client keys may not pre-claim reserved or cross-prefix session keys (e.g. local:main, observe:*, channel routes).
    const createClientId = clientKeyIdOfOrigin(origin);
    if (createClientId !== undefined && named !== undefined) {
      const prefix = `s:${agent.agent.name}:`;
      const suffix = named.startsWith(prefix) ? named.slice(prefix.length) : '';
      if (named === this.o.config.local.session || !named.startsWith(prefix) || !/^[A-Za-z0-9._-]{1,64}$/.test(suffix)) {
        return refusal(
          'forbidden',
          `client key "${createClientId}" may only name sessionKey as ${prefix}<id> (alphanumeric, ".", "_", "-"; or omit sessionKey)`,
          { sessionKey: named },
        );
      }
    }
    const sessionKey = named ?? createdSessionKey(agent.agent.name, principal, args.opId);
    // An agent not in the config gets no agent row, so a named key must lead back to it (not by a module's or another agent's prefix).
    if (named !== undefined && !agent.agent.configured) {
      let runs: string | undefined;
      try {
        runs = this.pickAgent(named, undefined).name;
      } catch {
        runs = undefined;
      }
      if (runs !== agent.agent.name) return refusal('invalid_frame', `${named} would run agent ${runs ?? '(none)'}, not ${agent.agent.name}; name a key without another agent's prefix`, { sessionKey: named, agent: runs ?? null });
    }
    const by = named !== undefined ? createdBy(principal, args.opId) : undefined;
    // A retry after a crash (the receipt is kept once the first message is in): the session the first attempt made, as it was placed;
    // under a named key only one this principal made with this opId.
    const kept = this.sessionExists(sessionKey) ? this.placeRecord(sessionKey) : undefined;
    const prior = kept && kept.by === by ? kept : undefined;
    let plan: PlacePlan | undefined;
    if (!prior) {
      const r = await this.placePlan(args, origin, agent.agent);
      if (!r.ok) return r;
      plan = r;
      // Someone else's (a named key, or the key this create mints opened by another caller): never placed over, never sent into.
      if (this.isOurSession(sessionKey)) return refusal('session_exists', `${sessionKey} is already a session; ${named !== undefined ? 'name another key, or leave sessionKey out for a new one' : 'use another opId'}`, { sessionKey });
    }
    // Authorize `dispatchedBy` before creating or placing any session (EX-9: prevent spoofing another session).
    const explicitBy = typeof args.dispatchedBy === 'string' && args.dispatchedBy.trim() ? args.dispatchedBy.trim() : undefined;
    const agentBy = origin.kind === 'agent' ? agentSessionKeyOf(origin) : undefined;
    if (explicitBy !== undefined) {
      if (origin.kind === 'agent') {
        if (agentBy !== undefined && explicitBy !== agentBy) {
          return fail('forbidden', `agent session ${agentBy} cannot attribute session.create to ${explicitBy}`);
        }
      } else {
        const owners = this.ownerPrincipals();
        if (!this.ownerOrHost(origin, owners)) {
          const caller = origin.principal?.id;
          if (caller === undefined || this.sessionHolder(explicitBy, owners) !== caller) {
            return fail('forbidden', `cannot attribute session.create to ${explicitBy}: caller does not hold that session`);
          }
        }
      }
    }
    const clientId = createClientId;
    if (clientId !== undefined && args.input) {
      const promoted = await this.clientBlobs.promoteContent(clientId, args.input.content);
      if (!promoted.ok) return refusal(promoted.code, promoted.message);
    }
    // Re-check synchronously after async placePlan / promoteContent to close TOCTOU races that could otherwise inject args.input into a foreign session.
    if (!prior) {
      if (this.isOurSession(sessionKey) || this.sessionExists(sessionKey)) {
        return refusal('session_exists', `${sessionKey} is already a session; ${named !== undefined ? 'name another key, or leave sessionKey out for a new one' : 'use another opId'}`, { sessionKey });
      }
    } else if (clientId !== undefined && !this.ownsClientSession(clientId, sessionKey)) {
      return refusal('forbidden', `client key "${clientId}" may only access sessions it created (${sessionKey})`, { sessionKey });
    }
    const created = plan !== undefined && !this.sessionExists(sessionKey);
    // Who created it is kept with its place (`PlaceRecord.creator`): it holds the session (`ControlArgs.holder`) while every turn there is its own.
    const creator = origin.principal?.id;
    const creatorGen = clientId !== undefined ? this.clientKeys.generationOf(clientId) : undefined;
    if (created) {
      this.applyPlace(
        sessionKey,
        {
          ...plan!,
          place: {
            ...plan!.place,
            ...(by !== undefined ? { by } : {}),
            ...(creator !== undefined ? { creator } : {}),
            ...(creatorGen !== undefined ? { creatorGen } : {}),
          },
        },
        args.title,
        principal,
      );
      const bySession = explicitBy ?? agentBy;
      if (bySession !== undefined || origin.kind === 'agent') {
        const byPrincipal = origin.principal?.id;
        const waiter: DispatchWaiter | null = bySession !== undefined ? { session: bySession } : null;
        this.dispatches.record({
          kind: 'session',
          by: {
            ...(bySession !== undefined ? { sessionKey: bySession } : {}),
            ...(byPrincipal !== undefined ? { principal: byPrincipal } : {}),
          },
          target: {
            sessionKey,
            ...(args.title !== undefined ? { label: args.title } : {}),
          },
          waiter,
        });
      }
    }
    const checked = plan ? plan.checked : prior?.unchecked !== true;
    opts?.onSessionReady?.(sessionKey);
    let input: SessionCreateAnswer['input'];
    if (args.input) {
      const inputId = createdInputId(sessionKey);
      const r = await this.command({ type: 'input', sessionKey, input: { inputId, content: args.input.content }, mode: 'queue' }, origin);
      input = r.ok ? (r.value as { inputId: string; disposition: string }) : { inputId, disposition: 'rejected', error: { code: r.code, message: r.message } };
    }
    // Feature `session.pane`: said only to a create that declared `session.pane` or passed `pane`.
    // A pane start is answered once the terminal UI is up, waits at a startup screen, fell back to headless, or failed (bounded); without a first message it starts with the first one.
    let pane: Pick<SessionCreateAnswer, 'hosting' | 'paneStart' | 'paneSkipped'> = {};
    const saysPane = (args.pane !== undefined || (args.declares ?? []).includes('session.pane')) && (plan ? plan.hosting !== undefined : args.pane !== undefined || args.machine !== undefined || prior?.pane !== undefined || this.paneFallbackSkipped.has(sessionKey));
    if (saysPane) {
      const inPane = plan ? plan.hosting?.pane === true : prior?.pane !== undefined;
      const skipped = (plan?.hosting && !plan.hosting.pane ? plan.hosting.skipped : undefined) ?? this.paneFallbackSkipped.get(sessionKey);
      if (!inPane) pane = { hosting: 'headless', ...(skipped ? { paneSkipped: skipped } : {}) };
      else if (input && input.disposition !== 'rejected') {
        const started = await this.paneStarted(sessionKey, input.inputId, PANE_CREATE_WAIT_MS);
        pane = 'fallback' in started ? { hosting: 'headless', paneSkipped: started.skipped } : { hosting: 'pane', paneStart: started };
      } else {
        pane = { hosting: 'pane', paneStart: { state: 'pending' } };
      }
    }
    const placement = this.placement(sessionKey);
    if (created && plan) this.log('info', `${sessionKey}: created for agent ${plan.agent.name} on ${plan.place.machine}${plan.cwdShown ? ` in ${plan.cwdShown}` : ''} (${plan.place.kind ?? plan.place.instance})${args.model ? `, model ${args.model}` : ''}${pane.hosting === 'pane' || (pane.hosting === undefined && this.placeRecord(sessionKey)?.pane) ? ', in a new herdr tab' : ''}${plan.checked ? '' : ' (not checked: the executor is older)'}`);
    return { ok: true, value: { sessionKey, created, checked, ...(placement ? { placement } : {}), ...(input ? { input } : {}), ...pane } satisfies SessionCreateAnswer };
  }

  /** Whether this session has ever started a pane-hosted binding (never switch a previously-running pane session to headless). */
  private hasPaneEverStarted(sessionKey: string): boolean {
    const row = this.index.get(sessionKey);
    if (row && (Object.keys(row.natives).length > 0 || row.observe?.origin === 'pane' || row.pane !== undefined)) return true;
    return this.hub.log.read(sessionKey, 0).some((e) => e.body.t === 'session.bound' && e.body.observe?.origin === 'pane');
  }

  /**
   * Start-time fallback from optional pane hosting (`pane: true`, machine default `pane.default: "pane"`,
   * or event-started placement) to headless when tab creation fails on first open.
   * Never runs for `--pane-required` (`place.pane.required === true`) or non-pane errors.
   */
  private async paneOpenFallback(
    sessionKey: string,
    agent: AgentConfig,
    err: unknown,
    run: RunSpec,
  ): Promise<{ run: RunSpec; onSucceeded: () => void; onFailed: () => void } | undefined> {
    const place = this.placeRecord(sessionKey);
    if (!place?.pane || place.pane.required === true) return undefined;
    if (this.hasPaneEverStarted(sessionKey)) return undefined;
    const code = err && typeof err === 'object' && typeof (err as { code?: unknown }).code === 'string' ? (err as { code: string }).code : undefined;
    if (code !== 'pane_start_failed' && code !== 'herdr_unavailable' && code !== 'pane_unsupported') return undefined;
    const rawDetail = err && typeof err === 'object' ? (err as { detail?: unknown }).detail : undefined;
    const detail = rawDetail && typeof rawDetail === 'object' && !Array.isArray(rawDetail) ? (rawDetail as Record<string, unknown>) : undefined;
    const reason = typeof detail?.reason === 'string' && detail.reason ? detail.reason : code;
    const rawMsg = err instanceof Error ? err.message : String(err);
    const cleanMsg = rawMsg.replace(/; started headless$/, '');
    const skipped = { reason, message: `${cleanMsg}; started headless` };

    const isLocal = place.machine === LOCAL_MACHINE;
    const headlessInstance = isLocal ? (place.target ?? agent.harness) : place.instance;
    const { pane: _dropPane, ...rest } = place;
    const headlessPlace: PlaceRecord = isLocal
      ? {
          machine: LOCAL_MACHINE,
          instance: headlessInstance,
          ...(place.kind !== undefined ? { kind: place.kind } : {}),
          ...(place.by !== undefined ? { by: place.by } : {}),
          ...(place.creator !== undefined ? { creator: place.creator } : {}),
        }
      : { ...rest };

    let nextRun: RunSpec = { ...run, harness: headlessInstance };
    const override = this.runOverride(sessionKey);
    const prevLocalModel = this.localModels.get(sessionKey);
    const hadPlannedNamed = this.plannedNamed.has(sessionKey);
    const prevPlannedNamed = this.plannedNamed.get(sessionKey);
    if (isLocal) {
      const own = this.o.config.harnesses[headlessInstance];
      const inst = own ? agentRun({}, own) : undefined;
      if (override.named?.source === 'catalog') {
        const resolved = await this.localResolve(override.named.name, headlessInstance);
        if (!resolved.ok) return undefined;
        this.localModels.set(sessionKey, resolved.value);
        // Never copy ModelResolution.profile into RunSpec.profile (policy/permission profile).
        const model = resolved.value.model ?? (inst?.model || undefined) ?? run.model;
        const effort = override.effort ?? resolved.value.effort ?? inst?.effort ?? run.effort;
        nextRun = { ...nextRun, model, ...(effort !== undefined ? { effort } : {}) };
      } else {
        const set = this.overridePreset(override);
        const useAgentDefaults = !set && namedInstance(override) === undefined;
        const sameAsAgent = useAgentDefaults && (own?.name === agent.harness || (place.kind !== undefined && place.kind === this.agentKind(agent)));
        const model = (override.model || undefined) ?? set?.preset.model ?? (sameAsAgent ? agent.model : undefined) ?? (inst?.model || undefined) ?? run.model;
        const effort = override.effort ?? set?.preset.effort ?? (sameAsAgent ? agent.effort : undefined) ?? inst?.effort ?? run.effort;
        nextRun = { ...nextRun, model, ...(effort !== undefined ? { effort } : {}) };
      }
    }

    const prevPlaceJson = this.records.flag(placeFlag(sessionKey));
    this.records.setFlag(placeFlag(sessionKey), JSON.stringify(headlessPlace));
    if (isLocal) this.plannedNamed.delete(sessionKey);

    return {
      run: nextRun,
      onSucceeded: () => {
        this.paneFallbackSkipped.set(sessionKey, skipped);
        if (this.paneFallbackSkipped.size > 512) {
          const oldest = this.paneFallbackSkipped.keys().next().value;
          if (oldest !== undefined) this.paneFallbackSkipped.delete(oldest);
        }
        this.log('warn', `${sessionKey}: pane start failed (${reason}); started headless: ${cleanMsg}`);
        this.hub.append(sessionKey, {
          ts: Date.now(),
          level: 'detail',
          audience: 'status',
          durability: 'durable',
          visibility: 'participants',
          body: { t: 'notice', code: 'other', message: skipped.message },
        });
        if (isLocal) {
          this.hub.append(sessionKey, {
            ts: Date.now(),
            level: 'detail',
            audience: 'status',
            durability: 'durable',
            body: {
              t: 'session.placed',
              ...(agent.configured ? { agent: agent.name } : {}),
              machine: headlessPlace.machine,
              ...(place.shown !== undefined ? { cwd: place.shown } : {}),
              ...(headlessPlace.kind !== undefined ? { kind: headlessPlace.kind } : {}),
              instance: headlessPlace.instance,
            },
          });
        }
      },
      onFailed: () => {
        if (prevPlaceJson !== undefined) this.records.setFlag(placeFlag(sessionKey), prevPlaceJson);
        if (isLocal) {
          if (prevLocalModel !== undefined) this.localModels.set(sessionKey, prevLocalModel);
          else this.localModels.delete(sessionKey);
          if (hadPlannedNamed) this.plannedNamed.set(sessionKey, prevPlannedNamed);
        }
      },
    };
  }

  /**
   * How a pane-hosted session's start went (feature `session.pane`, §5.2 steps 6-7), from its log:
   * `session.bound` of its pane (`started`, or `waiting` at a startup screen), a start-time fallback
   * to headless (`fallback` with `paneSkipped`), the first message rejected or its turn failing
   * before that (`failed`, the error as `pane_start_failed`); past `ms`, `pending` (still starting).
   */
  private async paneStarted(
    sessionKey: string,
    inputId: string,
    ms: number,
  ): Promise<NonNullable<SessionCreateAnswer['paneStart']> | { fallback: true; skipped: { reason: string; message: string } }> {
    const deadline = Date.now() + ms;
    let seq = 0;
    let turnId: string | undefined;
    const failed = (message: string, code?: string, detail?: Record<string, unknown>): NonNullable<SessionCreateAnswer['paneStart']> => ({
      state: 'failed',
      error: { code: code === 'pane_start_failed' || code === 'herdr_unavailable' || code === 'pane_unsupported' ? code : 'pane_start_failed', message, ...(detail ? { detail } : {}) },
    });
    for (;;) {
      const fb = this.paneFallbackSkipped.get(sessionKey);
      if (fb) return { fallback: true, skipped: fb };
      for (const e of this.hub.log.read(sessionKey, seq)) {
        seq = Math.max(seq, e.seq);
        const b = e.body;
        if (b.t === 'session.bound' && b.observe?.origin === 'pane') return { state: b.observe.starting ? 'waiting' : 'started', ...(b.observe.pane ? { pane: b.observe.pane } : {}) };
        if (b.t === 'turn.started' && b.inputIds.includes(inputId)) turnId = b.turnId;
        if (b.t === 'input.rejected' && b.inputIds.includes(inputId)) {
          const fbNow = this.paneFallbackSkipped.get(sessionKey);
          if (fbNow) return { fallback: true, skipped: fbNow };
          return failed(b.reason);
        }
        // Refused before it was typed (`not_started`, IN-10): the message waits for the agent; not a failed start.
        if (b.t === 'turn.completed' && b.status === 'not_started' && b.turnId === turnId) turnId = undefined;
        if (b.t === 'turn.completed' && turnId !== undefined && b.turnId === turnId) {
          const fbNow = this.paneFallbackSkipped.get(sessionKey);
          if (fbNow) return { fallback: true, skipped: fbNow };
          return failed(b.error?.message ?? `the first turn ended ${b.status}`, b.error?.code);
        }
      }
      if (Date.now() >= deadline || this.stopped) return { state: 'pending' };
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  /** The agent a create names (else the default): an interactive one, or `no_agent`. */
  private createAgent(name: string | undefined): { ok: true; agent: AgentConfig } | CreateRefusal {
    const c = this.o.config;
    const agentName = name ?? c.defaultAgent;
    const agent = agentName !== undefined ? c.agents[agentName] : undefined;
    if (!agent || agent.mode !== 'interactive') return refusal('no_agent', `no interactive agent ${name ?? '(default)'}: ${this.chatAgents().join(', ')}`, { agent: name ?? null, agents: this.chatAgents() });
    return { ok: true, agent };
  }

  /**
   * What a create (or a placed `/new`) would write, every value checked first, in this order:
   * agent (`no_agent`), machine (`machine_unknown`, `machine_away`), directory (`cwd_refused`; on
   * another machine by its executor, `place.check`, unchecked when it is too old to answer), the
   * harness there (`harness_unavailable`: of the model's kind, else the agent's), the model name
   * (`model_unknown`, `model_unavailable`). Writes nothing. A caller that is not the owner (a host
   * connection, a module's own principal) has what the agent's `sessionParams` grants: the machines
   * of `machines` (absent: this machine only, in a directory within `cwdRoots`; another machine's
   * directory its executor checks), the names of `models` (`"*"`: every name the source lists, not
   * a free `id:`; every `instance:`) and with `models` also `effort` and `harness` (with a list:
   * the instance the create runs without naming one, or a granted `instance:<harness>`); else
   * `launch_not_allowed` (`detail.fields`, `.machine`).
   */
  private async placePlan(args: SessionCreateArgs, origin: Origin, agent: AgentConfig): Promise<PlacePlan | CreateRefusal> {
    const c = this.o.config;
    const owner = (origin.principal?.labels ?? []).includes(OWNER_LABEL);
    const agentInst = c.harnesses[agent.harness];
    const agentLaunch = remoteLaunchOf(agentInst);
    // Where the agent is configured to run: its instance's machine (a `remote` instance's), else here.
    const agentPlace = this.placeFor(`s:${agent.name}:`, agent.harness);
    const agentKind = agentPlace ? agentPlace.kind : agentLaunch ? (this.targetsOf(agentLaunch.machine).find((t) => t.target === agentLaunch.target)?.kind ?? agentInst?.kind) : agentInst?.kind;
    const presetName =
      args.model === undefined
        ? undefined
        : args.model.startsWith('preset:')
          ? args.model.slice(7)
          : /^(instance|id|catalog):/.test(args.model)
            ? undefined
            : args.model;
    const modelPreset = presetName !== undefined ? this.namedRuns.get(presetName) : undefined;
    const modelPresetInst = modelPreset ? c.harnesses[modelPreset.harness] : undefined;
    const modelPresetLaunch = remoteLaunchOf(modelPresetInst);
    const machine = args.machine ?? modelPresetLaunch?.machine ?? agentPlace?.machine ?? agentLaunch?.machine ?? LOCAL_MACHINE;
    // CK-3: check client-key agent/machine/model bounds early before querying any remote executor.
    const clientId = clientKeyIdOfOrigin(origin);
    const clientKeyBounds = clientId !== undefined ? this.clientKeys.getById(clientId)?.bounds : undefined;
    if (clientId !== undefined) {
      if (!agent.configured) {
        return refusal('launch_not_allowed', `client key ${clientId} may only create sessions for configured agents`, { fields: ['agent'], agent: agent.name });
      }
      if (clientKeyBounds?.agents !== undefined && !clientKeyBounds.agents.includes(agent.name)) {
        return refusal('launch_not_allowed', `client key ${clientId} is not allowed to create sessions for agent ${agent.name}`, {
          fields: ['agent'],
          agent: agent.name,
          allowed: clientKeyBounds.agents,
        });
      }
      if (clientKeyBounds?.machines !== undefined && clientKeyBounds.machines !== '*' && !clientKeyBounds.machines.includes(machine)) {
        return refusal('launch_not_allowed', `client key ${clientId} is not allowed to place sessions on machine ${machine}`, {
          fields: ['machine'],
          machine,
          allowed: clientKeyBounds.machines,
        });
      }
      if (clientKeyBounds?.models !== undefined && args.model !== undefined) {
        const okModel = clientKeyBounds.models === '*' ? !args.model.startsWith('id:') : clientKeyBounds.models.includes(args.model);
        if (!okModel) {
          return refusal('launch_not_allowed', `client key ${clientId} is not allowed to use model ${args.model}`, {
            fields: ['model'],
            model: args.model,
          });
        }
      }
      // A role's model is a free model id: as an `id:` name would be.
      const freeAlias = Object.values(args.aliases ?? {}).find((id) => clientKeyBounds?.models !== undefined && (clientKeyBounds.models === '*' || !clientKeyBounds.models.includes(`id:${id}`)));
      if (freeAlias !== undefined) return refusal('launch_not_allowed', `client key ${clientId} is not allowed to use model id:${freeAlias}`, { fields: ['aliases'], model: `id:${freeAlias}` });
    }
    // What a caller that is not the owner may choose: the agent's `sessionParams` grant (session-launch §5.2), fail closed.
    const grant = agent.configured ? agent.sessionParams : undefined;
    const granted = (list: string[] | '*' | undefined, x: string) => list === '*' || (list?.includes(x) ?? false);
    if (!owner && machine !== LOCAL_MACHINE && !granted(grant?.machines, machine))
      return refusal('launch_not_allowed', `only the owner places a session of agent ${agent.name} on ${machine} (its sessionParams.machines ${Array.isArray(grant?.machines) ? `are ${grant.machines.join(', ') || 'none'}` : 'is not set'})`, { machine, fields: ['machine'] });
    // Without `models` it chooses where, never what runs (another instance's options, env and credentials; any model id).
    const chosen = (['harness', 'model', 'effort'] as const).filter((k) => args[k] !== undefined);
    if (!owner && chosen.length && grant?.models === undefined) return refusal('launch_not_allowed', `only the owner chooses ${chosen.join(', ')} for a new session (agent ${agent.name}'s sessionParams.models is not set: it runs its own)`, { fields: chosen });
    // `"*"`: the names the model source lists; a free `id:` only when named in the list.
    if (!owner && args.model !== undefined && (grant!.models === '*' ? args.model.startsWith('id:') : !grant!.models!.includes(args.model)))
      return refusal('launch_not_allowed', `agent ${agent.name}'s sessionParams.models does not grant the model ${args.model}${grant!.models === '*' ? ' (only names the model source lists)' : ` (it grants ${grant!.models!.join(', ') || 'none'})`}`, { fields: ['model'], model: args.model });
    // Feature `session.create.aliases`: each role's model is a free model id, granted only as `id:<model id>` would be.
    const aliasIds = Object.values(args.aliases ?? {});
    if (!owner && aliasIds.length && grant?.models === undefined) return refusal('launch_not_allowed', `only the owner chooses aliases for a new session (agent ${agent.name}'s sessionParams.models is not set: it runs its own)`, { fields: ['aliases'] });
    const ungranted = owner ? undefined : aliasIds.find((id) => grant!.models === '*' || !grant!.models!.includes(`id:${id}`));
    if (ungranted !== undefined)
      return refusal('launch_not_allowed', `agent ${agent.name}'s sessionParams.models does not grant the model id:${ungranted}${grant!.models === '*' ? ' (only names the model source lists)' : ''}`, { fields: ['aliases'], model: `id:${ungranted}` });
    // Feature `session.create.settings`: a session's own settings and variables are the owner's alone (any key, its config
    // directory, hooks and permissions too); a client key or a guest keeps what it may choose above (no key reaches another endpoint).
    const ownSet = (['settings', 'env'] as const).filter((k) => args[k] !== undefined && Object.keys(args[k]!).length > 0);
    if (ownSet.length && (!owner || clientId !== undefined))
      return refusal('launch_not_allowed', `only the owner sets a new session's ${ownSet.join(' and ')} (the saved defaults apply to every session)`, { fields: ownSet });
    const machines = this.machines();
    const m = machines.find((x) => x.name === machine);
    if (!m) return refusal('machine_unknown', `no machine ${machine} here (machines: ${machines.map((x) => x.name).join(', ')}; aio executor list)`, { machine, machines: machines.map((x) => x.name) });
    if (args.machine !== undefined && modelPresetLaunch !== undefined && args.machine !== modelPresetLaunch.machine)
      return refusal('machine_mismatch', `preset ${modelPreset!.name} runs on ${modelPresetLaunch.machine}, not ${args.machine}`, { machine: args.machine, expectedMachine: modelPresetLaunch.machine, model: args.model });
    if (m.state === 'away') return refusal('machine_away', `${machine} is offline${m.lastSeen !== undefined ? ` since ${new Date(m.lastSeen).toISOString()}` : ''}; start the session when it is back`, { machine, ...(m.lastSeen !== undefined ? { lastSeen: m.lastSeen } : {}) });
    const local = machine === LOCAL_MACHINE;
    // Agents-io's own names first; a name none of them has is asked of that machine's resolver (feature `models`).
    const model = args.model !== undefined ? await this.resolveModel(args.model, machine) : undefined;
    const catalogName = model?.ok ? model.catalog : undefined;
    const modelKind = model?.ok ? model.kind : undefined;
    // The harness there, decided now, refused after the directory (the order a person reads them in).
    // This machine's are its config's instances (what `harness()` builds), never the local executor's targets.
    const targets = (m.instances ?? []).filter((x) => !local || c.harnesses[x.target] !== undefined);
    const { kinds, flavors, summary } = formatDrivenHarnesses(targets, 'nothing');
    const noHarness = (why: string, extra: Record<string, unknown> = {}) =>
      refusal('harness_unavailable', `${why} on ${machine} (it drives ${summary})`, { machine, kinds, ...(flavors.length ? { flavors } : {}), ...extra });
    const findTargetOf = (want: string) => targets.find((x) => x.kind === want) ?? targets.find((x) => acpInstanceFlavor(x) === want);
    // Without a named harness: the model's instance, the preset's, else the agent's own (of the wanted kind or ACP flavor).
    const usual = (): { target: string; kind: string; flavor?: string } | CreateRefusal => {
      if (model?.ok && model.instance !== undefined) return targets.find((x) => x.target === model.instance) ?? noHarness(`no instance ${model.instance}`, { harness: model.instance });
      if (model?.ok && model.preset !== undefined) {
        const inst = c.harnesses[this.namedRuns.get(model.preset)?.harness ?? ''];
        const launch = remoteLaunchOf(inst);
        if (launch) {
          if (local || launch.machine !== machine) return noHarness(`preset ${model.preset} runs on ${launch.machine}`, { harness: launch.target });
          return targets.find((x) => x.target === launch.target) ?? noHarness(`no instance ${launch.target}`, { harness: launch.target });
        }
        if (local) {
          return inst && targets.some((x) => x.target === inst.name) ? { target: inst.name, kind: inst.kind, ...(acpInstanceFlavor(inst) ? { flavor: acpInstanceFlavor(inst)! } : {}) } : ((modelKind !== undefined ? findTargetOf(modelKind) : undefined) ?? noHarness(`no ${modelKind} instance`));
        }
      }
      const want = modelKind ?? agentKind;
      const own = local ? (agentPlace || agentLaunch ? undefined : agentInst?.name) : agentPlace?.machine === machine ? agentPlace.target : agentLaunch?.machine === machine ? agentLaunch.target : undefined;
      const mine = own !== undefined ? targets.find((x) => x.target === own) : undefined;
      // The agent's own instance, never silently another one when it is not there now (PL-3); another of the wanted kind only for a kind it does not run.
      if (own !== undefined && !mine) return noHarness(`agent ${agent.name}'s instance ${own} is not available`, { harness: own });
      if (mine && (want === undefined || harnessMatchesInstance(want, mine))) return mine;
      return (want === undefined ? targets[0] : findTargetOf(want)) ?? noHarness(`no ${want ?? ''} instance`.replace('  ', ' '));
    };
    let harness: { target: string; kind: string; flavor?: string } | CreateRefusal;
    if (args.harness !== undefined) {
      const t = targets.find((x) => x.target === args.harness);
      harness = !t
        ? noHarness(`no instance ${args.harness}`, { harness: args.harness })
        : modelPresetLaunch !== undefined && args.harness !== modelPresetLaunch.target
          ? noHarness(`preset ${modelPreset!.name} runs on ${modelPresetLaunch.target}, not ${args.harness}`, { harness: args.harness })
          : modelKind !== undefined && !harnessMatchesInstance(modelKind, t)
            ? noHarness(`${args.harness} is ${t.flavor ? `${t.kind} (flavor: ${t.flavor})` : t.kind}, the model ${args.model} runs on ${modelKind}`, { harness: args.harness })
            : t;
    } else harness = usual();
    // A granted list of names: a named harness only when it is the one this create runs without it (the agent's own, the granted
    // model's), or a granted `instance:<harness>`; never another instance's options, env and credentials. `"*"` lists every instance.
    if (!owner && args.harness !== undefined && Array.isArray(grant?.models) && 'target' in harness && !grant.models.includes(`instance:${args.harness}`)) {
      const u = usual();
      if (!('target' in u) || u.target !== args.harness)
        return refusal('launch_not_allowed', `agent ${agent.name}'s sessionParams.models does not grant the instance ${args.harness}${'target' in u ? ` (this create runs on ${u.target} without it)` : ''}; name instance:${args.harness} there`, { fields: ['harness'], harness: args.harness });
    }
    // CK-3: enforce client-key harness bounds BEFORE any local disk probe or remote executor query.
    if (clientId !== undefined && clientKeyBounds?.harnesses !== undefined) {
      if (args.harness !== undefined) {
        const chosenKind = 'target' in harness ? harness.kind : undefined;
        const chosenFlavor = 'target' in harness ? harness.flavor : undefined;
        const okHarness =
          clientKeyBounds.harnesses.includes(args.harness) ||
          (chosenKind !== undefined && clientKeyBounds.harnesses.includes(chosenKind)) ||
          (chosenFlavor !== undefined && clientKeyBounds.harnesses.includes(chosenFlavor));
        if (!okHarness) {
          return refusal('launch_not_allowed', `client key ${clientId} is not allowed to use harness ${args.harness}`, {
            fields: ['harness'],
            harness: args.harness,
            allowed: clientKeyBounds.harnesses,
          });
        }
      } else if ('target' in harness) {
        const okHarness =
          clientKeyBounds.harnesses.includes(harness.target) ||
          clientKeyBounds.harnesses.includes(harness.kind) ||
          (harness.flavor !== undefined && clientKeyBounds.harnesses.includes(harness.flavor));
        if (!okHarness) {
          return refusal('launch_not_allowed', `client key ${clientId} is not allowed to use harness ${harness.target}`, {
            fields: ['harness'],
            harness: harness.target,
            kind: harness.kind,
            allowed: clientKeyBounds.harnesses,
          });
        }
      }
    }
    // On this machine a tab is opened by the local executor child's pane-only instance (never in this process).
    const child = local ? this.modules.placementMachines().find((x) => x.name === LOCAL_MACHINE) : undefined;
    // Feature `session.pane`: what the create asked (`pane`), else the target machine's `pane.default`
    // (`headless` unless its owner set it; a default never fails a create).
    let wantPane = args.pane;
    let defaulted = false;
    const targetPane = local ? child?.pane : m.pane;
    if (wantPane === undefined) {
      if (targetPane?.default === 'pane') {
        wantPane = true;
        defaulted = true;
      } else if (args.machine !== undefined && (args.declares ?? []).includes('session.pane')) {
        wantPane = false;
        defaulted = true;
      }
    }
    // A caller that is not the owner only with the agent's `sessionParams.panes`, except when following the machine owner's own default.
    const mayPane = owner || grant?.panes === true || defaulted;
    // The directory, on the machine that will run the harness.
    let checked = true;
    let paneRefused: { code: string; message: string; detail: Record<string, unknown> } | undefined;
    let localCwd: string | undefined;
    let remoteCwd: string | undefined;
    let cwdShown: string | undefined;
    /** On this machine in a tab: the directory a lane would open in, which the local child checks and opens the tab in. */
    let paneCwd: string | undefined;
    /** Feature `models`: the catalog name refused where it would run (said after the harness), and the settings name it resolved to there (shown only: not a permission profile). */
    let modelRefused: CreateRefusal | undefined;
    let modelSettingsName: string | undefined;
    let modelContextWindow: number | undefined;
    const provider = this.modules.placementProvider();
    if (local) {
      // CK-3: check client-key cwdRoots BEFORE checkLaunch so disallowed paths cannot be probed via error differences.
      if (clientId !== undefined && clientKeyBounds?.cwdRoots !== undefined) {
        const rawLocal = args.cwd ?? (agent.configured ? (agent.cwd ?? agentInst?.cwd ?? c.cwd) : c.cwd);
        if (!rawLocal || !localPathUnderRoots(rawLocal, clientKeyBounds.cwdRoots)) {
          return refusal('cwd_refused', `cwd ${rawLocal ?? '(unset)'} is outside client key ${clientId}'s allowed cwdRoots`, {
            fields: ['cwd'],
            ...(rawLocal !== undefined ? { path: rawLocal } : {}),
            machine,
          });
        }
      }
      if (args.cwd !== undefined) {
        if (owner) {
          const r = checkLocalCwd(args.cwd);
          if (!r.ok) return r;
          localCwd = r.path;
        } else {
          const r = checkLaunch(agent, { cwd: args.cwd }, () => undefined);
          if (!r.ok) return refusal(r.code === 'bad_cwd' ? 'cwd_refused' : r.code, r.message, { path: args.cwd, machine });
          localCwd = r.launch.cwd;
        }
        cwdShown = shortenHome(localCwd!);
      } else if (!owner && grant?.cwdRoots !== undefined) {
        // Ensure omitting `cwd` on a non-owner create cannot escape `agent.sessionParams.cwdRoots` via `c.cwd`.
        const defaultLocal = agent.configured ? (agent.cwd ?? agentInst?.cwd ?? c.cwd) : c.cwd;
        if (!defaultLocal) {
          return refusal('cwd_refused', `agent ${agent.name} requires a cwd within its sessionParams.cwdRoots`, { fields: ['cwd'], machine });
        }
        const r = checkLaunch(agent, { cwd: defaultLocal }, () => undefined);
        if (!r.ok) return refusal(r.code === 'bad_cwd' ? 'cwd_refused' : r.code, r.message, { path: defaultLocal, machine });
        localCwd = r.launch.cwd;
        cwdShown = shortenHome(localCwd!);
      }
      if (wantPane !== undefined && wantPane !== false && mayPane && 'target' in harness && child?.state === 'ready' && (child.features ?? []).includes('pane') && provider?.query) {
        const cwd = localCwd ?? (agent.configured ? (agent.cwd ?? agentInst?.cwd ?? c.cwd) : c.cwd);
        try {
          await provider.query(LOCAL_MACHINE, 'place.check', { cwd, target: harness.target, kind: harness.kind, pane: true });
          paneCwd = cwd;
        } catch (e) {
          const err = e as { code?: string; message: string; detail?: Record<string, unknown> };
          const { cwd: _shown, ...detail } = err.detail ?? {};
          // Only the tab cannot be had here: the session runs in this process as before (a refusal only for `"required"`).
          paneRefused =
            err.code === 'herdr_unavailable' || err.code === 'pane_unsupported'
              ? { code: err.code, message: err.message, detail: { ...detail, machine } }
              : { code: 'pane_unsupported', message: `this machine's local executor cannot open a tab for ${harness.target}: ${err.message}`, detail: { reason: 'local', machine } };
        }
      }
    } else {
      // No directory given on the agent's own machine: the preset's remoteCwd (if remote), else the agent instance's remoteCwd, else the machine's default.
      remoteCwd = args.cwd ?? (modelPresetLaunch?.machine === machine ? modelPresetLaunch.remoteCwd : undefined) ?? (agentPlace?.machine === machine ? agentPlace.cwd : undefined) ?? (agentLaunch?.machine === machine ? agentLaunch.remoteCwd : undefined);
      // CK-3: normalize remoteCwd (blocking `~/..` escapes) and enforce client-key cwdRoots BEFORE querying the remote executor.
      if (clientId !== undefined) {
        if (remoteCwd !== undefined) {
          const normalized = normalizeRemotePath(remoteCwd);
          if (!normalized) {
            return refusal('cwd_refused', `cwd ${remoteCwd} is invalid or escapes its root`, { fields: ['cwd'], path: remoteCwd, machine });
          }
          remoteCwd = normalized;
        }
        if (clientKeyBounds?.cwdRoots !== undefined) {
          const candidate = remoteCwd ?? m.defaultCwd;
          if (!candidate || !remotePathUnderRoots(candidate, clientKeyBounds.cwdRoots)) {
            return refusal('cwd_refused', `cwd ${candidate ?? '(unset)'} is outside client key ${clientId}'s allowed cwdRoots`, {
              fields: ['cwd'],
              ...(candidate !== undefined ? { path: candidate } : {}),
              machine,
            });
          }
        }
      }
      // Feature `session.pane`: the same question asks that machine's executor whether its herdr can open a tab for that kind there.
      const askPane = wantPane !== undefined && wantPane !== false && mayPane && (m.features ?? []).includes('pane') && 'target' in harness;
      if ((m.features ?? []).includes('query') && provider?.query) {
        try {
          // Feature `models`: a catalog name is resolved there, in the environment that instance's harness gets (PL-2: its display fields and env keys come back, never settings).
          const v = await provider.query(machine, 'place.check', {
            ...(remoteCwd !== undefined ? { cwd: remoteCwd } : {}),
            ...('target' in harness ? { target: harness.target, kind: harness.kind } : {}),
            ...(askPane ? { pane: true } : {}),
            ...(catalogName !== undefined ? { namedModel: catalogName } : {}),
          });
          if (typeof v.cwd === 'string') cwdShown = v.cwd;
          const resolved = v.model as { profile?: unknown; contextWindow?: unknown } | undefined;
          if (typeof resolved?.profile === 'string') modelSettingsName = resolved.profile;
          if (typeof resolved?.contextWindow === 'number' && Number.isInteger(resolved.contextWindow) && resolved.contextWindow >= 1) modelContextWindow = resolved.contextWindow;
        } catch (e) {
          const err = e as { code?: string; message: string; detail?: Record<string, unknown> };
          if (err.code === 'cwd_refused') return refusal('cwd_refused', `${machine}: ${err.message}`, { ...err.detail, path: remoteCwd ?? err.detail?.path, machine });
          // The directory and the instance passed (they are checked first there): only the pane cannot be had; said after the harness and the model.
          if (err.code === 'herdr_unavailable' || err.code === 'pane_unsupported') {
            // The directory was checked before the pane there (`detail.cwd`): kept for a create that runs headless.
            const { cwd: shown, ...detail } = err.detail ?? {};
            if (typeof shown === 'string') cwdShown = shown;
            paneRefused = { code: err.code, message: `${machine}: ${err.message}`, detail: { ...detail, machine } };
          }
          else if (err.code === 'harness_unknown') harness = refusal('harness_unavailable', `${machine}: ${err.message}`, { ...err.detail, machine });
          else if (err.code !== undefined && MODEL_REFUSALS.has(err.code)) modelRefused = refusal(err.code, `${machine}: ${err.message}`, { ...err.detail, model: args.model, machine });
          else if (err.code === 'machine_away') return refusal('machine_away', `${machine} went offline; start the session when it is back`, { machine });
          else if (err.code === 'unsupported') checked = false;
          else return refusal(err.code ?? 'place_check_failed', `${machine}: ${err.message}`, { machine });
        }
      } else checked = false;
      if (cwdShown === undefined) cwdShown = remoteCwd ?? m.defaultCwd;
    }
    if (!('target' in harness)) return harness;
    if (model && !model.ok) return model;
    if (model?.ok && !model.ready) return refusal('model_unavailable', `${args.model} is not ready on ${machine}: ${model.why ?? 'unknown'}`, { model: args.model, machine, why: model.why ?? 'unknown' });
    if (modelRefused) return modelRefused;
    // Feature `models`: on this machine, this daemon's own resolver resolves it now for the instance it runs on (nothing kept: the first turn resolves it again).
    if (local && catalogName !== undefined) {
      const r = await this.localResolve(catalogName, harness.target);
      if (!r.ok) return refusal(r.error.code, r.error.message, { ...r.error.detail, model: args.model, machine });
      if (r.value.settingsName !== undefined) modelSettingsName = r.value.settingsName;
      if (r.value.contextWindow !== undefined) modelContextWindow = r.value.contextWindow;
    }
    // Feature `session.pane` (docs/design/session-placement §5.3): last, once everything else passed.
    // `"required"` refuses what cannot host a pane; `true` and a default run headless and say why (`paneSkipped`).
    let hosting: PlacePlan['hosting'];
    if (wantPane === false) hosting = { pane: false, ...(defaulted ? { defaulted: true as const } : {}) };
    else if (wantPane !== undefined) {
      const required = wantPane === 'required';
      let no: { code: string; message: string; detail: Record<string, unknown> } | undefined;
      if (!mayPane) no = { code: 'launch_not_allowed', message: `only the owner opens a session of agent ${agent.name} in a herdr tab (its sessionParams.panes is not set)`, detail: { fields: ['pane'], reason: 'not_allowed' } };
      else if (local) {
        if (!child) no = { code: 'pane_unsupported', message: "this machine opens no herdr tabs: its local executor does not run (executors.local: true in the config makes aio serve start it; aio executor list shows it)", detail: { reason: 'local', machine } };
        else if (child.state !== 'ready') no = { code: 'pane_unsupported', message: "this machine's local executor is not connected", detail: { reason: 'local', machine } };
        else if (!(child.features ?? []).includes('pane')) no = { code: 'pane_unsupported', message: "this machine's aio-exec cannot open panes; update it", detail: { reason: 'executor_too_old', machine } };
        else if (paneRefused) no = paneRefused;
        else if (paneCwd === undefined) no = { code: 'pane_unsupported', message: "this machine's local executor could not be asked whether herdr runs here", detail: { reason: 'local', machine } };
      } else if (!(m.features ?? []).includes('pane')) no = { code: 'pane_unsupported', message: `${machine}'s aio-exec cannot open panes; update it`, detail: { reason: 'executor_too_old', machine } };
      else if (paneRefused) no = paneRefused;
      else if (!checked) no = { code: 'pane_unsupported', message: `${machine}'s executor could not be asked whether herdr runs there`, detail: { reason: 'executor_too_old', machine } };
      if (no && required) return refusal(no.code, no.message, no.detail);
      hosting = { ...(no ? { pane: false as const, skipped: { reason: String(no.detail.reason ?? no.code), message: `${no.message}; started headless` } } : { pane: true as const }), ...(defaulted ? { defaulted: true as const } : {}) };
    }
    const paneLabel = (args.title ?? agent.name).slice(0, 40);
    const paneSpec: PlaceRecord['pane'] = hosting?.pane ? { label: paneLabel, ...(wantPane === 'required' ? { required: true as const } : {}) } : undefined;
    const place: PlaceRecord =
      local && !(hosting?.pane && paneCwd !== undefined)
        ? { machine, instance: harness.target, kind: harness.kind }
        : local
          ? // On this machine in a tab: the local child's pane-only instance of the same name, as on any other machine.
            { machine, instance: placedInstance(machine, harness.target), kind: harness.kind, target: harness.target, cwd: paneCwd!, shown: shortenHome(paneCwd!), ...(paneSpec ? { pane: paneSpec } : {}) }
          : { machine, instance: placedInstance(machine, harness.target), kind: harness.kind, target: harness.target, ...(remoteCwd !== undefined ? { cwd: remoteCwd } : {}), ...(cwdShown !== undefined ? { shown: cwdShown } : {}), ...(checked ? {} : { unchecked: true as const }), ...(paneSpec ? { pane: paneSpec } : {}) };
    const run: RunOverride = {};
    if (model?.ok) {
      run.named =
        model.named.source === 'catalog' && (modelSettingsName !== undefined || modelContextWindow !== undefined)
          ? { ...model.named, ...(modelSettingsName !== undefined ? { settingsName: modelSettingsName } : {}), ...(modelContextWindow !== undefined ? { contextWindow: modelContextWindow } : {}) }
          : model.named;
      if (model.preset !== undefined) run.preset = model.preset;
      if (model.model !== undefined) run.model = model.model;
    }
    if (args.effort !== undefined) run.effort = args.effort;
    // Feature `session.create.aliases`: only a harness that has such roles, and on another machine only an executor that takes them.
    if (args.aliases !== undefined && Object.keys(args.aliases).length) {
      const roles = Object.entries(args.aliases as Record<string, unknown>);
      const role = new RegExp(RUN_ALIAS_KEY);
      if (roles.length > 8 || roles.some(([k, v]) => !role.test(k) || !isRoleModelId(v))) return refusal('invalid_frame', 'aliases are at most 8 roles (a-z, 0-9), each a model id of 1 to 256 characters', { fields: ['aliases'] });
      if (!takesRunAliases(harness.kind)) return refusal('unsupported', `${harness.kind} has no roles of its own to choose models for (aliases); leave them out`, { fields: ['aliases'], kind: harness.kind });
      if (!local && !(m.features ?? []).includes(EXEC_FEATURES.aliases)) return refusal('unsupported', `${machine}'s aio-exec is older: it takes no aliases (update it there)`, { fields: ['aliases'], reason: 'executor_too_old', machine });
      if (local && place.instance !== harness.target && !(child?.features ?? []).includes(EXEC_FEATURES.aliases)) return refusal('unsupported', "this machine's local executor is older: it takes no aliases (update it)", { fields: ['aliases'], reason: 'executor_too_old', machine });
      run.aliases = { ...args.aliases };
    }
    // Feature `session.create.settings` / `settings.defaults`: the saved defaults (all machines, this machine, its provider here)
    // under the session's own; a key set nowhere is not written, so the harness's own default applies.
    {
      const kindKey = harness.flavor ?? harness.kind;
      const provider = model?.ok && model.provider !== undefined ? model.provider : `home:${harness.target}`;
      const merged = mergeLayers([...defaultLayers(this.savedDefaults(), kindKey, machine, provider), { ...(args.settings ? { settings: args.settings } : {}), ...(args.env ? { env: args.env } : {}) }]);
      if (args.effort === undefined && merged.effort !== undefined) run.effort = merged.effort;
      // The session's own roles' models (`aliases`) win over a role's variable saved as a default.
      if (merged.env && run.aliases) {
        for (const k of Object.keys(runAliasEnv(harness.kind, run.aliases))) if (!Object.hasOwn(args.env ?? {}, k)) delete merged.env[k];
        if (!Object.keys(merged.env).length) delete merged.env;
      }
      if (hasRunSettings(merged)) {
        if (!['claude-code', 'codex', 'acp'].includes(harness.kind)) return refusal('unsupported', `${harness.kind} takes no settings or variables of a session; leave them out`, { fields: ['settings', 'env'], kind: harness.kind });
        const runsOnExecutor = !local || place.instance !== harness.target;
        const execFeatures = local ? (child?.features ?? []) : (m.features ?? []);
        if (runsOnExecutor && !execFeatures.includes(EXEC_FEATURES.settings))
          return refusal('unsupported', `${local ? "this machine's local executor" : `${machine}'s aio-exec`} is older: it takes no settings or variables of a session (update it there)`, { fields: ['settings', 'env'], reason: 'executor_too_old', machine });
        if (merged.settings) run.settings = merged.settings;
        if (merged.env) run.env = merged.env;
      }
    }
    if (clientId !== undefined) {
      const effectiveCwd = local
        ? (localCwd ?? (agent.configured ? (agent.cwd ?? agentInst?.cwd ?? c.cwd) : c.cwd))
        : (remoteCwd ?? m.defaultCwd);
      const presetProf = model?.ok && model.preset !== undefined ? this.namedRuns.get(model.preset)?.profile : undefined;
      // The permission profile its turns run with (the preset's, else the agent's): a catalog model's settings name is not one.
      const effectiveProfile = presetProf ?? agent.profile ?? agent.presetProfile ?? 'restricted';
      const refused = checkClientKeyCreateBounds({
        clientId,
        ...(clientKeyBounds !== undefined ? { bounds: clientKeyBounds } : {}),
        agent: agent.name,
        agentConfigured: agent.configured,
        machine,
        local,
        ...(effectiveCwd !== undefined ? { effectiveCwd } : {}),
        harnessTarget: harness.target,
        harnessKind: harness.kind,
        ...(args.model !== undefined ? { requestedModel: args.model } : {}),
        effectiveProfile,
      });
      if (refused) return refused;
    }
    return { ok: true, agent, place, ...(localCwd !== undefined ? { localCwd } : {}), ...(cwdShown !== undefined || paneCwd !== undefined ? { cwdShown: cwdShown ?? shortenHome(paneCwd!) } : {}), run, checked, ...(hosting ? { hosting } : {}) };
  }

  /** Write what `placePlan` decided for a new session, in one transaction (PL-5): agent and launch, place, chosen name, `session.placed`. */
  private applyPlace(sessionKey: string, plan: PlacePlan, title: string | undefined, by: string): void {
    const { agent, place, localCwd, run } = plan;
    this.hub.batch(() => {
      if (agent.configured) {
        if (localCwd !== undefined) this.records.pin(sessionKey, agent.name, { cwd: localCwd });
        else this.records.setAgent(sessionKey, agent.name);
      } else if (localCwd !== undefined) this.records.setFlag(`cwd:${sessionKey}`, localCwd);
      this.records.setFlag(placeFlag(sessionKey), JSON.stringify(place));
      if (Object.keys(run).length) this.records.setFlag(`run:${sessionKey}`, JSON.stringify(run));
      const p = this.placement(sessionKey);
      const where = inProcess(place) ? undefined : this.placeFor(sessionKey, place.instance);
      this.hub.append(sessionKey, {
        ts: Date.now(),
        level: 'detail',
        audience: 'status',
        durability: 'durable',
        body: {
          t: 'session.placed',
          ...(agent.configured ? { agent: agent.name } : {}),
          machine: place.machine,
          ...(where?.machineId !== undefined ? { machineId: where.machineId } : {}),
          ...((p?.cwd ?? plan.cwdShown) !== undefined ? { cwd: p?.cwd ?? plan.cwdShown } : {}),
          ...(place.kind !== undefined ? { kind: place.kind } : {}),
          instance: place.instance,
          ...(title !== undefined ? { title } : {}),
        },
      });
      // What was chosen for its turns (a model name, an effort): `config.changed`, as every path that sets it writes (feature `session.config`).
      let v: SessionConfig | undefined;
      try {
        v = Object.keys(run).length ? this.sessionConfig(sessionKey) : undefined;
      } catch {
        v = undefined; // what placement says of it is enough; never a reason to refuse the create
      }
      if (v) {
        this.hub.append(sessionKey, {
          ts: Date.now(),
          level: 'detail',
          audience: 'status',
          durability: 'durable',
          body: { t: 'config.changed', model: v.model, ...(v.modelSource !== undefined ? { modelSource: v.modelSource } : {}), ...(v.profile !== undefined ? { profile: v.profile } : {}), modelId: v.modelId, effort: v.effort, mode: v.mode, preset: v.preset, applies: 'next_turn', by },
        });
      }
    });
  }

  /**
   * Feature `session.context.limit` (SI-8): learn `(machine, kind, exact confirmed modelId) -> window`
   * from a genuine `"harness"` report even when `session.placed` has not been written yet (e.g.
   * in-process default sessions), or to capture the live probed harness version.
   */
  private recordLearnedFromUsage(e: SessionEvent): void {
    if (e.durability === 'ephemeral' || e.body.t !== 'usage') return;
    const ctx = e.body.context;
    if (!ctx || typeof ctx.used !== 'number' || !Number.isInteger(ctx.used) || ctx.used < 0) return;
    if (typeof ctx.limit !== 'number' || !Number.isInteger(ctx.limit) || ctx.limit < 1) return;
    if (ctx.limitSource !== undefined && ctx.limitSource !== 'harness') return;
    const modelId = this.index.confirmedModelId(e.sessionKey);
    if (!modelId) return;
    const row = this.index.get(e.sessionKey);
    const place = this.placeRecord(e.sessionKey);
    // Prefer the event/row's own recorded `(machine, kind)` and explicit instance/place metadata —
    // never fall back to `defaultAgent` or guess `LOCAL_MACHINE` for an unplaced session (SI-8).
    const instCfg =
      typeof e.harness === 'string' && Object.hasOwn(this.o.config.harnesses, e.harness)
        ? this.o.config.harnesses[e.harness]
        : undefined;
    const machine = row?.start?.machine ?? row?.origin?.machine ?? row?.machine ?? place?.machine ?? (instCfg && instCfg.kind !== 'remote' ? LOCAL_MACHINE : undefined);
    const kind = row?.start?.kind ?? row?.origin?.kind ?? row?.kind ?? place?.kind ?? (instCfg && instCfg.kind !== 'remote' ? instCfg.kind : undefined);
    if (!machine || !kind) return;
    const reportedAt =
      typeof ctx.updatedAt === 'number' && Number.isFinite(ctx.updatedAt)
        ? Math.floor(ctx.updatedAt)
        : typeof e.ts === 'number' && Number.isFinite(e.ts)
          ? Math.floor(e.ts)
          : Date.now();
    const placement = this.placement(e.sessionKey);
    const pickVer = (v: unknown): string | undefined =>
      typeof v === 'string' && v.trim() && v.trim() !== 'observe' && v.trim() !== 'unknown' ? v.trim() : undefined;
    const harnessVersion =
      pickVer(row?.start?.version) ??
      pickVer(row?.origin?.version) ??
      (placement?.machine === machine && placement?.harness?.kind === kind ? pickVer(placement.harness.version) : undefined);
    this.index.recordLearnedContextWindow({
      machine,
      kind,
      modelId,
      window: ctx.limit,
      reportedAt,
      ...(harnessVersion !== undefined ? { harnessVersion } : {}),
    });
  }

  /**
   * Feature `session.context.limit` (SI-8): resolve `context.limit` and `context.limitSource` in
   * strict provenance order without ever guessing from `used` or a compiled model-name table:
   * 1. `"harness"`: explicitly reported by this session's harness / SDK / transcript on `usage.context`.
   * 2. `"model"` (marker): explicit bracketed window suffix on `modelId`/`model` (`[1m]`, `[200k]`).
   * 3. `"learned"`: durably learned from an earlier `"harness"` report for the exact
   *    `(machine, harness kind, modelId)` on this machine (skipped if `used > learned.window`).
   * 4. `"model"` (resolver): `contextWindow` from the session's machine's model resolver (`models.resolve` / `models.list`).
   * 5. `"config"`: explicit operator config (`contextWindows` by `<kind>:<modelId>` or `<modelId>`,
   *    or `harnesses.<instance>.contextWindow` for non-observed sessions on that instance).
   * 6. Omitted when no entitled source knows the window.
   */
  private resolveContextUsage(
    sessionKey: string,
    row: IndexRow | undefined,
    placement: Placement | undefined,
  ): ContextUsage | undefined {
    const raw = row?.context;
    if (!raw) return undefined;
    const base: ContextUsage = {
      used: raw.used,
      ...(raw.updatedAt !== undefined ? { updatedAt: raw.updatedAt } : {}),
    };
    if (raw.limit !== undefined && Number.isInteger(raw.limit) && raw.limit >= 1) {
      return { ...base, limit: raw.limit, limitSource: raw.limitSource ?? 'harness' };
    }

    const machine = placement?.machine ?? row?.machine ?? LOCAL_MACHINE;
    const kind = placement?.harness?.kind ?? row?.kind;
    const modelId = placement?.modelId ?? row?.modelId;
    const modelName = placement?.model;
    const modelSource = placement?.modelSource;

    // 2a. Explicit bracketed window marker on the model id (e.g. `[1m]`, `[200k]`).
    const fromMarker = parseModelContextWindow(modelId) ?? parseModelContextWindow(modelName);
    if (fromMarker !== undefined) {
      return { ...base, limit: fromMarker, limitSource: 'model' };
    }

    // 2b. Durably learned harness report for this exact `(machine, kind, modelId)` (never across machines/kinds/variants, never when `used > window`).
    if (machine && kind && modelId) {
      const learned = this.index.learnedContextWindow(machine, kind, modelId);
      if (learned !== undefined && raw.used <= learned.window) {
        return { ...base, limit: learned.window, limitSource: 'learned' };
      }
    }

    // 2c. Model resolver metadata (`models.resolve` for this session's active catalog model, or cached `models.list` on its machine).
    if (modelSource === 'catalog' && modelName !== undefined) {
      const localRes = this.localModels.get(sessionKey);
      const named = this.runOverride(sessionKey)?.named;
      const resolvedWin =
        (localRes?.name === modelName ? localRes.contextWindow : undefined) ??
        (named?.source === 'catalog' && named.name === modelName ? named.contextWindow : undefined);
      if (resolvedWin !== undefined && Number.isInteger(resolvedWin) && resolvedWin >= 1) {
        return { ...base, limit: resolvedWin, limitSource: 'model' };
      }
    }
    const catalog = this.cachedCatalogOf(machine);
    if (catalog === undefined || this.isCatalogStale(machine)) {
      void this.warmCatalog(machine);
    }
    if (catalog && catalog.length > 0) {
      const fromCatalog = lookupCatalogContextWindow(catalog, {
        ...(kind !== undefined ? { kind } : {}),
        ...(modelId !== undefined ? { modelId } : {}),
        ...(modelSource === 'catalog' && modelName !== undefined ? { catalogName: modelName } : {}),
      });
      if (fromCatalog !== undefined) {
        return { ...base, limit: fromCatalog, limitSource: 'model' };
      }
    }

    // 3. Explicit operator config (`contextWindows`, then `harnesses.<instance>.contextWindow` for hosted sessions).
    const cwMap = this.o.config.contextWindows;
    if (cwMap && modelId) {
      const kindKey = kind ? `${kind}:${modelId}` : undefined;
      const byKind = kindKey !== undefined && Object.hasOwn(cwMap, kindKey) ? cwMap[kindKey] : undefined;
      const byId = Object.hasOwn(cwMap, modelId) ? cwMap[modelId] : undefined;
      const fromMap = byKind ?? byId;
      if (fromMap !== undefined && Number.isInteger(fromMap) && fromMap >= 1) {
        return { ...base, limit: fromMap, limitSource: 'config' };
      }
    }
    if (!placement?.observed && !this.isObservedSession(sessionKey, row) && placement?.harness?.instance && Object.hasOwn(this.o.config.harnesses, placement.harness.instance)) {
      const inst = this.o.config.harnesses[placement.harness.instance];
      if (inst?.contextWindow !== undefined && Number.isInteger(inst.contextWindow) && inst.contextWindow >= 1) {
        return { ...base, limit: inst.contextWindow, limitSource: 'config' };
      }
    }

    return base;
  }

  private cachedCatalogOf(machine: string): readonly CatalogEntry[] | undefined {
    if (machine === LOCAL_MACHINE) return this.modelSource.cachedList();
    return this.remoteCatalogLastGood.get(machine)?.entries;
  }

  /** True when `machine`'s catalog has never been fetched or is older than 60 s (stale-while-revalidate). */
  private isCatalogStale(machine: string): boolean {
    if (machine === LOCAL_MACHINE) {
      if (!this.modelSource.configured) return false;
      const age = this.modelSource.cachedListAgeMs();
      return age === undefined || age >= 60_000;
    }
    const good = this.remoteCatalogLastGood.get(machine);
    return good === undefined || Date.now() - good.at >= 60_000;
  }

  /**
   * Warm or refresh `machine`'s model catalog (30 s cooldown per machine, deduplicated in flight).
   * Callers in sync paths (`sessions()`, `Gateway.start()`) invoke without awaiting; `session.info` awaits it.
   */
  private warmCatalog(machine: string): Promise<void> {
    if (this.stopped) return Promise.resolve();
    const running = this.catalogWarmInFlight.get(machine);
    if (running) return running;
    const nowMs = Date.now();
    if (nowMs - (this.catalogWarmAt.get(machine) ?? 0) < 30_000) return Promise.resolve();
    if (machine === LOCAL_MACHINE && !this.modelSource.configured) return Promise.resolve();
    this.catalogWarmAt.set(machine, nowMs);
    const p = (machine === LOCAL_MACHINE ? this.modelSource.list() : this.catalogOf(machine))
      .then(
        () => undefined,
        () => undefined,
      )
      .finally(() => {
        if (this.catalogWarmInFlight.get(machine) === p) this.catalogWarmInFlight.delete(machine);
      });
    this.catalogWarmInFlight.set(machine, p);
    return p;
  }

  /**
   * A machine's model resolver as asked now (feature `models`, docs/HOSTS.md §4.24): this machine's
   * own (`models` section; undefined when none is configured), or that machine's executor's
   * `models.list` (undefined for a machine provided by no module that asks, or whose executor has no
   * resolver configured, `state: "none"`: as without one; `too_old` when its executor does not list
   * `models`). An away machine answers its last answer (`stale`), kept in
   * memory only; never asked before: undefined.
   */
  private async catalogOf(machine: string): Promise<CatalogView | undefined> {
    if (machine === LOCAL_MACHINE) {
      if (!this.modelSource.configured) return undefined;
      const l = await this.modelSource.listNow();
      return l.ok ? { state: 'ok', entries: l.value, at: Date.now() } : { state: 'failed', error: l.error, at: Date.now() };
    }
    const provider = this.modules.placementProvider();
    const m = this.machines().find((x) => x.name === machine);
    if (!m || !provider?.query) return undefined;
    if (!(m.features ?? []).includes('models')) return { state: 'too_old' };
    const last = this.catalogSeen.get(machine);
    if (m.state === 'away') return last ? { ...last, stale: true } : undefined;
    let view: Exclude<CatalogView, { state: 'too_old' }> & { at: number };
    try {
      const v = (await provider.query(machine, 'models.list', {})) as { source?: { state?: string; message?: string; stderr?: string }; models?: unknown };
      const state = v.source?.state;
      // No resolver configured there: as a machine without one (only `config` is listed or asked).
      if (state === 'none') {
        this.catalogSeen.delete(machine);
        this.remoteCatalogLastGood.delete(machine);
        return undefined;
      }
      if (state === 'failed') view = { state: 'failed', error: { code: 'model_source_failed', message: v.source?.message ?? 'the model resolver failed', detail: { source: 'catalog', ...(v.source?.stderr !== undefined ? { stderr: v.source.stderr } : {}) } }, at: Date.now() };
      else {
        const checked = checkCatalogShape(v.models);
        view = checked ? { state: 'ok', entries: checked, at: Date.now() } : { state: 'failed', error: { code: 'model_source_invalid', message: `${machine} answered models.list with a list of another shape`, detail: { source: 'catalog' } }, at: Date.now() };
      }
    } catch (e) {
      const err = e as { code?: string; message: string };
      if (err.code === 'machine_away' && last) return { ...last, stale: true };
      if (err.code === 'unsupported') return { state: 'too_old' };
      return { state: 'failed', error: { code: 'model_source_failed', message: `${machine} did not list its model names: ${err.message}`, detail: { source: 'catalog', reason: err.code ?? 'query' } }, at: Date.now() };
    }
    this.catalogSeen.set(machine, view);
    if (view.state === 'ok') this.remoteCatalogLastGood.set(machine, { at: view.at, entries: view.entries });
    return view;
  }

  /**
   * A model name on a machine (`resolveName`): agents-io's own config first; the machine's resolver
   * is asked only for a name no config source has (bare) or a `catalog:` one, so a config name never
   * waits on a command (and works as before with or without a resolver).
   */
  private async resolveModel(raw: string, machine: string, names: readonly ConfigName[] = this.configNames(machine)): Promise<ResolvedName> {
    const r = resolveName(raw, machine, names);
    if (r.ok || !mayBeCatalog(raw)) return r;
    return resolveName(raw, machine, names, await this.catalogOf(machine));
  }

  /**
   * The instance of this daemon a catalog name of `kind` runs on (feature `models`): `prefer` (the
   * session's, the agent's, a named `harness`) when it matches `kind` (by kind or explicit ACP
   * flavor), else the first configured instance matching `kind` that runs here (exact kind first,
   * then explicit ACP flavor, in config order).
   */
  private localInstanceOf(kind: string, ...prefer: (string | undefined)[]): HarnessInstance | undefined {
    const c = this.o.config;
    for (const p of prefer) {
      const inst = p !== undefined ? c.harnesses[p] : undefined;
      if (inst && harnessMatchesInstance(kind, inst) && !this.runsElsewhere(inst.name)) return inst;
    }
    const local = Object.values(c.harnesses).filter((i) => !i.unavailable && !this.runsElsewhere(i.name));
    return local.find((i) => i.kind === kind) ?? local.find((i) => acpInstanceFlavor(i) === kind);
  }

  /**
   * A catalog name resolved by this machine's resolver for instance `instance` (feature `models`;
   * PL-2, PL-8): in the instance's environment, through its adapter's `modelLaunch` and argument
   * allowlist (the adapter is probed first: a bridge says them in its hello). The settings stay in
   * this process.
   */
  private async localResolve(name: string, instance: string): Promise<ModelSourceResult<ModelResolution>> {
    const inst = this.o.config.harnesses[instance];
    if (!inst) return { ok: false, error: { code: 'model_unavailable', message: `no instance ${instance} on this machine`, detail: { model: name } } };
    let declares: { modelLaunch?: 'open' | 'own-process'; modelArgs?: HarnessAdapter['modelArgs'] };
    try {
      const a = this.harness(instance);
      await a.probe();
      const inner = innerAdapter(a);
      declares = { ...(inner.modelLaunch ? { modelLaunch: inner.modelLaunch } : {}), ...(inner.modelArgs ? { modelArgs: inner.modelArgs } : {}) };
    } catch (e) {
      return { ok: false, error: { code: 'model_unavailable', message: `${instance} cannot start on this machine: ${e instanceof Error ? e.message : String(e)}`, detail: { model: name } } };
    }
    const r = await this.modelSource.resolve(name, inst, declares);
    if (!r.ok) return r;
    // What the adapter could not do with these settings is refused here, at the create's check, not at the first message.
    let why: string | undefined;
    try {
      why = innerAdapter(this.harness(instance)).modelLaunchRefused?.({ launchArgs: r.value.settings.launchArgs, unsetEnv: r.value.settings.unset, options: inst.options });
    } catch (e) {
      why = e instanceof Error ? e.message : String(e);
    }
    if (why !== undefined) return { ok: false, error: { code: 'model_unavailable', message: `${name} cannot run on ${instance} here: ${why}`, detail: { model: name, reason: 'settings_overlay' } } };
    return r;
  }

  /**
   * The model names a machine knows from agents-io's own config (feature `models`): its driven
   * instances (`instance:<name>`; on another machine its executor's, `instance:<target>`), then the
   * presets (`preset:<name>`), each ready or not there (an instance that cannot be built, a kind the
   * machine does not drive, a preset whose harness runs on another machine).
   */
  private configNames(machine: string): ConfigName[] {
    const c = this.o.config;
    const local = machine === LOCAL_MACHINE;
    const m = this.machines().find((x) => x.name === machine);
    const out: ConfigName[] = [];
    if (local) {
      for (const inst of Object.values(c.harnesses)) {
        if (inst.kind === 'remote') continue;
        const listed = m?.instances?.some((t) => t.target === inst.name) === true;
        if (!listed && !inst.unavailable) continue;
        const r = agentRun({}, inst);
        out.push({ name: `instance:${inst.name}`, source: 'instance', bare: inst.name, kind: inst.kind, ...(r.model ? { model: r.model } : {}), ...(r.effort ? { effort: r.effort } : {}), ...(inst.contextWindow !== undefined ? { contextWindow: inst.contextWindow } : {}), ready: !inst.unavailable, ...(inst.unavailable ? { why: inst.unavailable } : {}) });
      }
    } else for (const t of m?.instances ?? []) out.push({ name: `instance:${t.target}`, source: 'instance', bare: t.target, kind: t.kind, ready: true });
    for (const p of this.presetViews()) {
      const inst = c.harnesses[p.harness];
      const launch = remoteLaunchOf(inst);
      let kind = p.kind;
      let why: string | undefined;
      if (inst?.unavailable) why = inst.unavailable;
      else if (launch) {
        if (local || machine !== launch.machine) why = `its harness "${p.harness}" runs on ${launch.machine}`;
        else if (!m) why = `machine "${launch.machine}" is not enrolled`;
        else if (m.state !== 'ready') why = `machine "${launch.machine}" is ${m.state}`;
        else {
          const targetInst = (m.instances ?? []).find((t) => t.target === launch.target);
          if (!targetInst) why = `target harness "${launch.target}" is not available on ${launch.machine}`;
          else kind = targetInst.kind;
        }
      } else {
        const elsewhere = this.runsElsewhere(p.harness);
        if (local && elsewhere) why = `its harness ${p.harness} runs on another machine`;
        else if (!local && elsewhere) why = `its harness ${p.harness} runs on another machine`;
        else if (!local && !(m?.kinds ?? []).includes(p.kind)) why = `no ${p.kind} on ${machine}`;
      }
      out.push({ name: `preset:${p.name}`, source: 'preset', bare: p.name, kind, ...(p.model ? { model: p.model } : {}), ...(p.effort ? { effort: p.effort } : {}), ...(p.profile ? { profile: p.profile } : {}), ...(p.description ? { description: p.description } : {}), ready: why === undefined, ...(why !== undefined ? { why } : {}) });
    }
    return out;
  }

  /**
   * `/new` with flags (feature `session.create.place`): the owner's only. `--on` alone lists the
   * machines; otherwise the flags are checked as `session.create` checks them, before the topic is
   * made, and the new topic's session is pinned there (`apply`, once the router made it).
   */
  private async placeTopic(a: { agent: string; origin: Origin; flags: NewTopicFlags; title?: string }): Promise<{ reply: string; listed?: boolean } | { apply(sessionKey: string): string }> {
    if (!(a.origin.principal?.labels ?? []).includes(OWNER_LABEL)) return { reply: 'Only the owner places a new topic (/new --on, --cwd, --harness, --model, --effort, --pane).' };
    const f = a.flags;
    if (f.on === '') {
      // Feature `session.pane`: "pane: herdr" where a new herdr tab can open (its executor said so at its last hello).
      const pane = (m: PlacementMachine) => (m.pane ? ` · pane: herdr${m.pane.state && m.pane.state !== 'ready' ? ` (${m.pane.state.replaceAll('_', ' ')})` : ''}${m.pane.default === 'pane' ? ' by default' : ''}` : '');
      const lines = this.machines().map((m) => `- ${m.name}${m.self ? ' (this machine)' : ''}: ${m.state}${m.kinds.length ? ` · ${m.kinds.join(', ')}` : ''}${m.defaultCwd !== undefined ? ` · in ${m.defaultCwd}` : ''}${pane(m)}`);
      return { reply: ['Machines:', ...lines, '/new --on <machine> [--cwd <dir>] [--model <name>] [--pane | --headless] [title] starts a topic there.'].join('\n'), listed: true };
    }
    const agent = this.createAgent(a.agent);
    if (!agent.ok) return { reply: `Not started: ${agent.code}: ${agent.message}` };
    // The chat path reads the pane's answer (it says it in its reply): a machine's `pane.default` applies to `--on` without a pane flag.
    const plan = await this.placePlan(
      { agent: a.agent, ...(f.on !== undefined ? { machine: f.on } : {}), ...(f.cwd !== undefined ? { cwd: f.cwd } : {}), ...(f.harness !== undefined ? { harness: f.harness } : {}), ...(f.model !== undefined ? { model: f.model } : {}), ...(f.effort !== undefined ? { effort: f.effort } : {}), ...(f.pane !== undefined ? { pane: f.pane } : {}), ...(a.title !== undefined ? { title: a.title } : {}), declares: ['session.pane'] },
      a.origin,
      agent.agent,
    );
    if (!plan.ok) return { reply: `Not started: ${plan.code}: ${plan.message}` };
    return {
      apply: (sessionKey) => {
        this.applyPlace(sessionKey, plan, undefined, a.origin.principal?.id ?? 'local');
        const p = this.placement(sessionKey);
        const h = plan.hosting;
        // Feature `session.pane`: the tab opens with the topic's first message (its initial prompt), or why it runs headless.
        const pane = h?.pane ? ` · in a new herdr tab on ${p?.machine ?? 'its machine'} with your next message (read only from here: type in that tab)` : h && 'skipped' in h && h.skipped ? ` · headless (${h.skipped.message.replace(/; started headless$/, '')})` : '';
        return p ? `It runs on ${p.machine}${p.cwd ? ` in ${p.cwd}` : ''} · ${p.harness?.kind ?? p.harness?.instance ?? ''}${p.model ? ` · ${p.model}` : ''}${pane}${plan.checked ? '' : ' (not checked: that machine\'s executor is older)'}` : '';
      },
    };
  }

  /**
   * `models` (the client frame, `KernelContext.models.list`): one machine's names (`local`, or the
   * session's machine): agents-io's own config's (instances, presets), then its model resolver's
   * (`source: "catalog"`, feature `models`: this daemon's `models` section for `local`, that
   * machine's executor's `models.list` for another; a name a config name has too is listed as
   * `catalog:<name>`). `sources` says how each answered (a failed resolver: `failed` with its
   * message, the config names still listed); without a resolver there, only `config`, as before.
   */
  async modelsAnswer(q: ModelsQuery): Promise<Outcome> {
    let machine = q.machine;
    let sessionKind: string | undefined;
    let sessionTarget: string | undefined;
    /** A session on a configured instance elsewhere takes no catalog name (`catalogCheck`): none is listed for it. */
    let noCatalog = false;
    if (q.sessionKey !== undefined) {
      const p = this.isOurSession(q.sessionKey) ? this.placement(q.sessionKey) : undefined;
      if (!p) return fail('not_found', `no session ${q.sessionKey}`);
      machine ??= p.machine;
      sessionKind = p.harness?.kind;
      sessionTarget = p.harness?.target ?? p.harness?.instance;
      noCatalog = this.configuredElsewhere(q.sessionKey) !== undefined;
    }
    machine ??= LOCAL_MACHINE;
    const m = this.machines().find((x) => x.name === machine);
    if (!m) return { ok: false, code: 'machine_unknown', message: `no machine ${machine} here`, detail: { machine } };
    const sessionFlavor =
      sessionTarget !== undefined ? (m.instances ?? []).find((t) => t.target === sessionTarget)?.flavor : undefined;
    const names = this.configNames(machine);
    const kinds = {
      ...(q.kind !== undefined ? { kind: q.kind } : {}),
      ...(sessionKind !== undefined ? { sessionKind } : {}),
      ...(sessionFlavor !== undefined ? { sessionFlavor } : {}),
    };
    const models = modelEntries(names, kinds);
    const sources: ModelsAnswer['sources'] = [{ source: 'config', state: 'ok' }];
    const cat = noCatalog ? undefined : await this.catalogOf(machine);
    if (cat && cat.state !== 'too_old' && cat.state !== 'none') {
      if (cat.state === 'ok') models.push(...catalogEntries(cat.entries, kinds, configBare(names)));
      sources.push({ source: 'catalog', state: cat.state, ...(cat.state === 'failed' ? { message: cat.error.message } : {}) });
    }
    return { ok: true, value: { machine, at: Date.now(), stale: m.state === 'away', sources, models } satisfies ModelsAnswer };
  }

  /**
   * Feature `sessions.past` (the client frame, `KernelContext.sessions.past`; docs/design/session-placement
   * §4.2, step 1): the sessions this daemon hosted (the session index: title, times, agent, place)
   * and the harnesses' own sessions on this machine it never hosted (each in-process instance's
   * `pastSessions`), merged newest first; a native session a hosted one was bound to is listed once,
   * as hosted. Another machine's native sessions (step 2) come from its executor (`past.list`, the
   * executor feature `past`), asked only for a caller allowed them: an executor without the feature
   * is `partial` `not_yet`, one not connected `away`. `native.live`: a terminal process that machine
   * observes holds it (its `observed` entry). Titles are conversation content: an owner's or a
   * host's call gets everything; any other principal only the hosted sessions it holds
   * (`sessionHolder`), the native part `not_allowed` on every machine, and no executor is asked
   * (OV-8). Nothing of a native entry is written to the log or the index. Task runs (`run:…`) are
   * not listed (`aio runs` has them).
   */
  async sessionsPast(q: SessionsPastQuery, origin: Origin): Promise<Outcome> {
    const c = this.o.config;
    const limit = q.limit ?? PAST_LIMIT_DEFAULT;
    if (!Number.isInteger(limit) || limit < 1 || limit > PAST_LIMIT_MAX) return refusal('invalid_frame', `limit is 1 to ${PAST_LIMIT_MAX}`, { limit });
    const before = q.before !== undefined ? decodePastCursor(q.before) : undefined;
    if (q.before !== undefined && !before) return refusal('invalid_frame', 'before is not a cursor this daemon gave (the next of an earlier page)', { before: q.before });
    if (q.cwd !== undefined && !expandHome(q.cwd).startsWith('/')) return refusal('invalid_frame', `cwd ${q.cwd} is not absolute (or ~/…)`, { cwd: q.cwd });
    const owners = this.ownerPrincipals();
    const principal = origin.principal?.id;
    const pastClientId = clientKeyIdOfOrigin(origin);
    const full = this.ownerOrHost(origin, owners);
    if (!full && principal === undefined) return refusal('forbidden', 'earlier sessions are listed for a known caller only');
    const machines = this.machines();
    const canListMachines = pastClientId === undefined || this.clientKeys.getById(pastClientId)?.scopes.has('machines:read') === true;
    if (q.machine !== undefined && !machines.some((m) => m.name === q.machine)) {
      if (!canListMachines) {
        return refusal('machine_unknown', `no machine ${q.machine} here`, { machine: q.machine });
      }
      return refusal('machine_unknown', `no machine ${q.machine} here (machines: ${machines.map((m) => m.name).join(', ')}; aio executor list)`, { machine: q.machine, machines: machines.map((m) => m.name) });
    }
    let agent: AgentConfig | undefined;
    if (q.agent !== undefined) {
      const a = this.createAgent(q.agent);
      if (!a.ok) return a;
      agent = a.agent;
    }
    // Where the agent runs: its instance's machine (a `remote` one's), else here.
    const agentPlace = agent ? this.placeFor(`s:${agent.name}:`, agent.harness) : undefined;
    const agentMachine = agent ? (agentPlace?.machine ?? LOCAL_MACHINE) : undefined;
    const partial: { machine: string; reason: string; message?: string }[] = [];
    const say = (machine: string, reason: string, message: string) => {
      if (!partial.some((p) => p.machine === machine && p.reason === reason && p.message === message)) partial.push({ machine, reason, message });
    };
    // The native part: each machine's own sessions, for an owner or a host only (OV-8: no executor is asked for anyone else).
    const nativeMachine = agentMachine ?? q.machine;
    // Only archived sessions (feature `session.archive`): only hosted ones are, so no native part is asked.
    const onlyArchived = q.archived === 'only';
    const nativeHere = !onlyArchived && (nativeMachine === undefined || nativeMachine === LOCAL_MACHINE) && (q.machine === undefined || q.machine === LOCAL_MACHINE);
    if (nativeHere && !full && pastClientId === undefined) say(LOCAL_MACHINE, 'not_allowed', 'the harnesses\' own sessions are listed for an owner or a host only');
    const elsewhere = onlyArchived ? [] : machines.filter((m) => m.name !== LOCAL_MACHINE && (nativeMachine === undefined || m.name === nativeMachine) && (q.machine === undefined || m.name === q.machine));

    const includeChildren = q.includeChildren === true;
    const childCtx = this.childrenContext();
    const sources: PastSource[] = [
      this.pastHostedSource(q, before, full ? undefined : { principal: principal!, owners, ...(pastClientId !== undefined ? { clientId: pastClientId } : {}) }, childCtx),
    ];
    // What each native source is, for a failure's `partial`: this machine's instance, or another machine.
    const names: ({ local: string } | { machine: string })[] = [];
    // A native session a hosted one was bound to (on any machine) is listed as hosted only.
    const hosted = this.hostedNatives();
    if (nativeHere && full) {
      const kindOk = (inst: HarnessInstance) => q.kind === undefined || inst.kind === 'module' || inst.kind === q.kind;
      const insts = agent ? [c.harnesses[agent.harness]].filter((i): i is HarnessInstance => i !== undefined) : Object.values(c.harnesses);
      const cwd = q.cwd !== undefined ? expandHome(q.cwd) : agent ? (agent.cwd ?? c.harnesses[agent.harness]?.cwd ?? c.cwd ?? process.cwd()) : undefined;
      const seen = new Set<string>();
      for (const inst of insts) {
        if (!kindOk(inst) || this.runsElsewhere(inst.name)) continue;
        const a = this.declared(inst.name);
        const inner = a ? innerAdapter(a) : undefined;
        if (!inner || typeof inner.pastSessions !== 'function') continue;
        names.push({ local: inst.name });
        sources.push(this.pastNativeSource(inner, { ...(cwd !== undefined ? { cwd } : {}), under: q.under === true, includeChildren, before, kind: q.kind, ...(inst.kind !== 'module' ? { kindHint: inst.kind } : {}), hosted, seen }));
      }
    }
    // Another machine's own sessions (step 2): its executor's `past.list`, for an owner or a host; else said, never guessed.
    const provider = this.modules.placementProvider();
    // A slow or broken executor fails its source past this (each ask waits at most the query deadline).
    const until = Date.now() + PAST_REMOTE_BUDGET.ms;
    for (const m of elsewhere) {
      if (!full) {
        if (pastClientId === undefined) say(m.name, 'not_allowed', `${m.name}'s own sessions are listed for an owner or a host only`);
        continue;
      }
      if (m.state === 'away') {
        say(m.name, 'away', `${m.name} is away: its own sessions are not listed (only the sessions this host ran there)`);
        continue;
      }
      if (!provider?.query || !(m.features ?? []).includes('past')) {
        say(m.name, 'not_yet', `${m.name}'s own sessions are not listed: its aio-exec is older (update it there); only the sessions this host ran there are`);
        continue;
      }
      // The directory as that machine says it (`~` its home): the caller's, else the agent's there, else that machine's default.
      const cwd = q.cwd ?? (agent && m.name === agentMachine ? (agentPlace?.cwd ?? m.defaultCwd) : undefined);
      // An agent's sessions there are those in its directory: with none known, that machine is not listed (never all of it).
      if (agent && cwd === undefined) {
        say(m.name, 'failed', `${m.name}: @${agent.name}'s directory there is not known (give a directory)`);
        continue;
      }
      const kind = q.kind ?? (agent && m.name === agentMachine ? agentPlace?.kind : undefined);
      names.push({ machine: m.name });
      sources.push(this.pastRemoteSource(provider, m.name, { ...(cwd !== undefined ? { cwd } : {}), under: q.under === true, includeChildren, before, ...(kind !== undefined ? { kind } : {}), hosted, until, failed: (msg) => say(m.name, 'failed', msg) }));
    }
    const { items, more } = await mergePast(sources, limit, (i, e) => {
      if (i === 0) return this.log('warn', `sessions.past: the session index could not be read: ${e.message}`);
      const n = names[i - 1]!;
      // An error names files: this machine's home shown as `~` (a listing goes to displays and chats).
      if ('local' in n) return say(LOCAL_MACHINE, 'failed', `${n.local}: ${homeShortened(e.message)}`);
      const code = (e as { code?: string }).code;
      if (code === 'machine_away') say(n.machine, 'away', `${n.machine} went away: its own sessions are not listed`);
      else if (code === 'unsupported') say(n.machine, 'not_yet', `${n.machine}'s own sessions are not listed: its aio-exec is older (update it there)`);
      else say(n.machine, 'failed', `${n.machine} did not list its own sessions: ${e.message}`);
    });
    const last = items.at(-1);
    const live = this.pastLive(machines);
    return {
      ok: true,
      value: {
        sessions: items.map((x) => live(x.entry)),
        ...(more && last ? { next: encodePastCursor(last.pos) } : {}),
        ...(partial.length ? { partial } : {}),
      } satisfies SessionsPastAnswer,
    };
  }

  /**
   * The bare native ids hosted sessions were bound to, each one they ever were (an executor's
   * `<machine id>/` prefix taken off), on any machine: a native id names one harness session (a
   * Claude Code or Codex id is a UUID), so it is hosted wherever it is listed. Not filed by machine:
   * a session that moved, or whose machine is not known any more, still has its old ids here.
   */
  private hostedNatives(): Set<string> {
    const out = new Set<string>();
    for (const r of this.index.natives()) {
      for (const id of r.nativeIds) {
        const slash = id.indexOf('/');
        out.add(slash < 0 ? id : id.slice(slash + 1));
      }
    }
    return out;
  }

  /**
   * `session.read` (docs/HOSTS.md §4.28; docs/design/session-references §3, §5.1; INVARIANTS RF-1,
   * RF-9): another session's brief, a page of its older turns or one turn, reduced by the pure
   * reduction of `@agents-io/session` (`brief.ts`). The reader: an owner, the local person or a host
   * connection (they may read every session, §6.2); anyone else `not_allowed`, nothing read or
   * minted (agents come with the directory). Its turns: a hosted session's from the host's log (a
   * native id a hosted session is bound to is that session); a harness session on this machine
   * agents-io does not host from its in-process instance's `readTurns` (its transcript, read now,
   * never stored); another machine's `not_yet` (its executor cannot read it yet). The reader's
   * handle (`person:<principal>`, one per target) is minted only once the turns were read and the
   * part asked for exists, so a refused read mints nothing. Nothing of what is read is logged.
   */
  async sessionRead(q: SessionReadQuery, origin: Origin): Promise<Outcome> {
    const owners = this.ownerPrincipals();
    const clientId = clientKeyIdOfOrigin(origin);
    if (clientId !== undefined) {
      const shape = readShapeRefusal(q);
      if (shape) return shape;
      let target: RefTarget;
      if (q.ref !== undefined) {
        const row = REF_HANDLE.test(q.ref) ? this.refs.get(q.ref) : undefined;
        if (!row || row.holder !== `client:${clientId}` || !('session' in row.target) || !this.ownsClientSession(clientId, row.target.session)) {
          return refusal('forbidden', `client key "${clientId}" may only read sessions it created`, { reason: 'not_creator' });
        }
        target = row.target;
      } else {
        target = q.target!;
        if (!('session' in target) || !this.ownsClientSession(clientId, target.session)) {
          return refusal('forbidden', `client key "${clientId}" may only read sessions it created`, { reason: 'not_creator' });
        }
      }
      return this.readTarget(q, target, `client:${clientId}`, owners);
    }
    if (!this.ownerOrHost(origin, owners)) return refusal('not_allowed', 'reading another session is for an owner or a host connection, or a session\'s agent over its own pass (RF-22)', { reason: 'not_allowed' });
    const shape = readShapeRefusal(q);
    if (shape) return shape;
    let target: RefTarget;
    if (q.ref !== undefined) {
      const row = REF_HANDLE.test(q.ref) ? this.refs.get(q.ref) : undefined;
      // Not told apart: never given, dropped (unused too long, or past the count), or malformed.
      if (!row) return refusal('not_allowed', `no handle ${q.ref} here: read its session again for a new one`, { reason: 'not_allowed' });
      target = row.target;
    } else target = q.target!;
    return this.readTarget(q, target, `person:${origin.principal?.id ?? 'host'}`, owners);
  }

  /**
   * `session.read` from a session's agent (RF-22; docs/design/agent-reach/session-read.md): the same
   * brief, page or turn the owner reads, of a session the reader could tell, held under the
   * reader's own handle (`session:<key>`). Refused, before anything is read or minted: a reader that
   * does not work for the owner alone (`worksForOwnerOnly`); a target that is not a row `aio agents`
   * lists this reader with `can: tell` (itself included, and a session that does not exist: the two
   * are not told apart); a target named other than by its session key; a handle another reader holds.
   * Rate limited per reader like a tell (`takeReadQuota`). Each read is kept in the item record as
   * kind `read` (who read which session, which part, never what), for the owner's `aio items`.
   */
  private async sessionReadAsAgent(
    caller: { session: string; agent: string | undefined; machineId: string | null; observed: boolean; harness?: string },
    q: SessionReadQuery,
  ): Promise<Outcome> {
    const S = caller.session;
    const shape = readShapeRefusal(q);
    if (shape) return shape;
    if (q.target !== undefined && !('session' in q.target)) {
      return refusal('unsupported', 'name the session by its key (a row of aio agents)', { reason: 'unsupported' });
    }
    // Every read past its shape counts, refused or not: probing costs what reading does.
    const quota = this.listen.manager.takeReadQuota(S);
    if (!quota.ok) return { ok: false, code: 'rate_limited', message: quota.message, retryable: true, detail: { reason: 'rate_limited', retryAt: quota.retryAt } };
    if (!this.worksForOwnerOnly(S)) {
      return refusal('not_allowed', `session ${S} has taken input from someone other than its owner (a guest, a stranger, a group, an outside agent, or an agent relaying one): it may not read other sessions`, { reason: 'not_allowed', reader: 'not_for_owner' });
    }
    let key: string;
    if (q.ref !== undefined) {
      const row = REF_HANDLE.test(q.ref) ? this.refs.get(q.ref) : undefined;
      // Never given, dropped, malformed, or another reader's: not told apart.
      if (!row || row.holder !== `session:${S}` || !('session' in row.target)) {
        return refusal('not_allowed', `no handle ${q.ref} here for ${S}: read its session again for a new one`, { reason: 'not_allowed' });
      }
      key = row.target.session;
    } else {
      key = (q.target as { session: string }).session;
    }
    if (!this.readableBy(caller, key)) {
      return refusal('not_allowed', `${key} is not a session ${S} may read: only a row aio agents lists with can=tell`, { reason: 'not_allowed' });
    }
    // What a session holds that is not its owner's would enter the reader with the read: not read (never laundered).
    if (!this.worksForOwnerOnly(key)) {
      return refusal('not_allowed', `${key} has taken input from someone other than its owner (directly or through another session): another session's agent may not read it`, { reason: 'not_allowed', target: 'not_for_owner' });
    }
    const r = await this.readTarget(q, { session: key }, `session:${S}`, this.ownerPrincipals(), { external: true });
    if (r.ok) {
      const a = r.value as SessionReadAnswer;
      const part = a.mode === 'turn' ? `turn ${a.turns.first ?? '?'}` : a.turns.first !== undefined ? `turns ${a.turns.first}-${a.turns.last}` : 'no turns';
      this.ioItems.recordOutcome({
        id: `read:${randomUUID()}`,
        kind: 'read',
        at: Date.now(),
        code: a.mode,
        sessionKey: key,
        summary: `${S} read ${key}: ${a.mode}, ${part} of ${a.turns.total} (${a.ref})`,
        from: { sessionKey: S, sourceKind: caller.observed ? 'terminal' : 'session' },
        rules: [],
        destinations: [{ kind: 'agent', sessionKey: S, ...(caller.agent !== undefined ? { agent: caller.agent } : {}), outcome: 'delivered' }],
      });
    }
    return r;
  }

  /**
   * Whether a session's agent may read `target` (RF-22): exactly when `aio agents` lists it to this
   * caller with `can` holding `tell` (never itself, nor a shared, isolated, ended, archived or `run:`
   * session, nor an observed one without a listener). One rule with the listing, computed by it.
   */
  private readableBy(caller: { session: string; machineId: string | null; harness?: string; observed?: boolean }, target: string): boolean {
    if (target === caller.session) return false;
    return this.agentsList(caller, { only: target }).agents.some((a) => a.session === target && a.can.includes('tell'));
  }

  /**
   * Whether session `S` works for its owner alone (RF-22): it may read other sessions, and other
   * sessions' agents may read it. It is not isolated or shared (RF-16: no non-owner person, not a
   * group), nothing in its log came from outside the owner (an outside agent, `peer`; a sender
   * without a principal; a group or watched group; a relay of a turn that had any of these,
   * `cause.carried`), and everything another session handed it came from a session that works for
   * its owner alone, transitively (never laundered in any number of hops): an input relayed from a
   * turn of another session (`cause.from`), and every tell, ask, answer or wait notice addressed to
   * it in the listen store (`ListenManager.sendersTo`), delivered as an input, typed, pulled with
   * `aio listen next`, or still pending. A listen item from neither a session nor the owner's side
   * (an owner, the local person, a host connection, the owner's own IO rules) is someone else's.
   * A relay from a session not known here cannot be checked: refused. One walk per question; a
   * session already on the walk adds nothing.
   */
  private worksForOwnerOnly(S: string, seen = new Set<string>()): boolean {
    if (seen.has(S)) return true;
    seen.add(S);
    if (this.moduleSessionIsolated.get(S) === true || this.isSharedListenSession(S)) return false;
    if (this.lanes.get(S)?.recentProvenance().some((p) => p.external || p.group)) return false;
    const handedBy = new Set<string>();
    const log = this.hub.log;
    const head = log.head(S);
    let cursor = log.floor(S);
    while (cursor < head) {
      const batch = log.read(S, cursor, 500);
      if (!batch.length) break;
      for (const e of batch) {
        if (e.body.t !== 'input.admitted' || !e.body.input) continue;
        const i = e.body.input;
        if (i.origin.kind === 'peer' || isExternalInput(i) || isGroupInput(i)) return false;
        const from = i.cause?.from?.sessionKey;
        if (from !== undefined && from !== S) {
          if (!this.sessionKnownHere(from)) return false;
          handedBy.add(from);
        }
      }
      cursor = batch[batch.length - 1]!.seq;
    }
    // The owner's side: an owner, the person at this machine's socket (HOSTS §4.35), a host connection, the owner's IO rules.
    const owners = new Set([...this.ownerPrincipals(), this.o.config.local.principal.id]);
    for (const raw of this.listen.manager.sendersTo(S)) {
      const from = raw.startsWith('session:') ? raw.slice('session:'.length) : raw;
      if (from === S) continue;
      if (owners.has(from) || from === 'cli' || from.startsWith('host:') || from.startsWith('rule:')) continue;
      if (!this.sessionKnownHere(from)) return false;
      handedBy.add(from);
    }
    for (const from of handedBy) if (!this.worksForOwnerOnly(from, seen)) return false;
    return true;
  }

  /** A session this host knows: it has a log, an index row, or is a listen target here (a hand-opened one). */
  private sessionKnownHere(key: string): boolean {
    return this.hub.log.head(key) > 0 || this.knownListenTarget(key);
  }

  /** The read itself, once the reader may: the target's turns, reduced, and the holder's handle minted only when something was read. */
  private async readTarget(q: SessionReadQuery, target: RefTarget, holder: string, owners: string[], o: { external?: boolean } = {}): Promise<Outcome> {
    const got = await this.readTurnsOf(target, owners, o);
    if (!got.ok) return got;
    const home = homedir();
    let red: Reduced | undefined;
    if (q.turn !== undefined) {
      red = reduceTurn(got.turns, q.turn, { home });
      if (!red) return refusal('bad_request', `no turn ${q.turn}: ${reduceTurn(got.turns, 1, { home })?.total ?? 0} turns have ended`, { turn: q.turn });
    } else if (q.before !== undefined || q.limit !== undefined) {
      red = reducePage(got.turns, { home, limit: q.limit ?? READ_PAGE_LIMIT_DEFAULT, ...(q.before !== undefined ? { before: q.before } : {}) });
    }
    // Read: the reader's handle of the target now exists (one per reader and target, RF-9).
    const ref = q.ref ?? this.refs.mint(holder, got.target);
    if (q.ref !== undefined) this.refs.touch(q.ref);
    red ??= reduceBrief(got.turns, { home, ref });
    const mode = q.turn !== undefined ? ('turn' as const) : q.before !== undefined || q.limit !== undefined ? ('page' as const) : ('brief' as const);
    const header: BriefHeader = { ...got.header, ref, source: got.source, mode };
    return {
      ok: true,
      value: {
        ref,
        text: renderRead(header, red, { home }),
        mode,
        turns: { total: red.total, ...(red.first !== undefined ? { first: red.first, last: red.last } : {}), ...(red.asOf !== undefined ? { asOf: red.asOf } : {}) },
        ...(red.more ? { more: true } : {}),
        target: got.target,
        source: got.source,
        ...(red.working ? { working: true as const } : {}),
      } satisfies SessionReadAnswer,
    };
  }

  /** A target's turns for `sessionRead`: the hosted session's log, or this machine's harness transcript; a refusal with its `RefReason` as the code. */
  private async readTurnsOf(target: RefTarget, owners: string[], o: { external?: boolean } = {}): Promise<TurnsRead> {
    const no = (reason: string, message: string) => refusal(reason, message, { reason });
    if ('pane' in target || 'observed' in target) return no('unsupported', 'a pane or an observed entry is not read yet: give its session key, or machine/kind/nativeId');
    if ('session' in target) return this.readHostedTurns(target.session, o);
    // A native id a hosted session is (or was) bound to: that session, from the log (a native id is one harness session wherever it is).
    for (const r of this.index.natives()) {
      if (r.nativeIds.some((id) => (id.includes('/') ? id.slice(id.indexOf('/') + 1) : id) === target.nativeId)) return this.readHostedTurns(r.sessionKey, o);
    }
    if (target.machine !== LOCAL_MACHINE) {
      if (!this.machines().some((m) => m.name === target.machine)) return no('not_found', `no machine ${target.machine} here`);
      return no('not_yet', `${target.machine}: its own sessions are not read from here yet (only the sessions this host runs there)`);
    }
    const c = this.o.config;
    let readers = 0;
    for (const inst of Object.values(c.harnesses)) {
      if ((inst.kind !== target.kind && inst.kind !== 'module') || this.runsElsewhere(inst.name)) continue;
      const a = this.declared(inst.name);
      const inner = a ? innerAdapter(a) : undefined;
      if (!inner || typeof inner.readTurns !== 'function') continue;
      readers++;
      let read;
      try {
        read = await inner.readTurns({ nativeId: target.nativeId });
      } catch (e) {
        return no('failed', `${inst.name}: ${homeShortened((e as Error).message)}`);
      }
      if (!read) continue;
      // A turn the transcript left open is still running only while a terminal process of its kind here holds the session (this machine's observed list); else it was cut off.
      const here = this.machines().find((m) => m.name === LOCAL_MACHINE);
      const live = here?.state !== 'away' && (here?.observed ?? []).some((o) => o.kind === target.kind && o.nativeId === target.nativeId);
      return {
        ok: true,
        turns: turnsFromTranscript(read.turns, owners, { live }),
        target: { machine: LOCAL_MACHINE, kind: target.kind, nativeId: target.nativeId },
        source: 'transcript',
        header: { kind: target.kind, machine: LOCAL_MACHINE, ...(read.cwd !== undefined ? { cwd: shortenHome(read.cwd) } : {}), ...(read.title !== undefined ? { title: read.title } : {}) },
      };
    }
    return readers ? no('not_found', `no ${target.kind} session ${target.nativeId} on this machine`) : no('not_yet', `no harness instance here reads ${target.kind} sessions yet`);
  }

  /**
   * A hosted session's turns from the host's log, and what its header says. `external` (a session's
   * agent reading, RF-22): through the exit check's withholding (U20, DL-7), as every reader for a
   * client other than the host or an owner: a checked turn's answer, reasoning, cards and rotate
   * titles not past the check are read as empty, and a checked session's header shows its first
   * line, not a title an agent's rotate may have set.
   */
  private readHostedTurns(key: string, o: { external?: boolean } = {}): TurnsRead {
    const log = this.hub.log;
    const row = this.index.get(key);
    if (log.head(key) === 0 && !row) return refusal('not_found', `no session ${key} here`, { reason: 'not_found' });
    const turns = new LogTurns();
    let checked = false;
    if (o.external === true && log.hasChecked?.(key) !== false) {
      const all = log.read(key, 0);
      const w = withholding(all);
      checked = !w.none;
      for (const e of all) turns.add(checked ? w.apply(e, e) : e);
    } else {
      const BATCH = 1000;
      for (let from = 0; ; ) {
        const batch = log.read(key, from, BATCH);
        for (const e of batch) turns.add(e);
        if (batch.length < BATCH) break;
        from = batch.at(-1)!.seq;
      }
    }
    const machine = row?.machine ?? LOCAL_MACHINE;
    const m = machine !== LOCAL_MACHINE ? this.machines().find((x) => x.name === machine) : undefined;
    const snap = this.hub.snapshot(key);
    const state = row?.archivedAt !== undefined ? 'archived' : snap.state === 'running' ? 'working' : snap.state === 'requires_action' ? 'needs_you' : snap.state;
    const title = checked ? row?.firstLine : (row?.title ?? row?.firstLine);
    return {
      ok: true,
      turns: turns.turns(),
      target: { session: key },
      source: 'log',
      header: {
        ...(row?.kind !== undefined ? { kind: row.kind } : {}),
        machine,
        ...(row?.cwd !== undefined ? { cwd: shortenHome(row.cwd) } : {}),
        ...(title !== undefined ? { title } : {}),
        hosted: { sessionKey: key, state },
        ...(m?.state === 'away' && row?.lastAt !== undefined ? { away: row.lastAt } : {}),
      },
    };
  }

  /**
   * `native.live` (feature `sessions.past`, step 2): a native entry whose native id a terminal
   * process of its kind on its machine holds now, from that machine's `observed` list (the local
   * observe child's under `local`): its `ref`, and its pane when it runs in one.
   */
  private pastLive(machines: PlacementMachine[]): (e: PastSession) => PastSession {
    const held = new Map<string, { ref: string; pane?: ObservePane; adopted: boolean; runningChildren?: number }>();
    // Features `sessions.where` and `session.running` (SI-1, SI-7): only a machine that sent an
    // `observed` list can say that nothing holds a native session there. One that sent none (no
    // observe, or away) leaves `running` out rather than guessing `false`.
    const readable = new Set<string>();
    for (const m of machines) {
      if (m.state === 'away') continue;
      if (m.observed !== undefined && m.observeTrusted !== false) readable.add(m.name);
      for (const o of m.observed ?? []) {
        if (o.nativeId !== undefined) {
          const rc = o.runningChildren ?? (o.children ? o.children.filter((c) => c.state === 'running').length : undefined);
          held.set(`${m.name}\n${o.kind}\n${o.nativeId}`, {
            ref: o.ref,
            ...(o.pane ? { pane: o.pane } : {}),
            adopted: o.sessionKey !== undefined,
            ...(rc !== undefined && rc > 0 ? { runningChildren: rc } : {}),
          });
        }
      }
    }
    return (e) => {
      if (!e.native) return e;
      const hit = e.nativeId !== undefined ? held.get(`${e.machine}\n${e.kind ?? ''}\n${e.nativeId}`) : undefined;
      // A native entry is never badged `headless`: nothing read what started it (that is `session.info`'s).
      if (hit) {
        const { adopted, runningChildren, ...live } = hit;
        return {
          ...e,
          native: { ...e.native, live },
          hosting: 'terminal',
          running: true,
          chat: { status: adopted ? 'adopted' : 'adoptable' },
          ...(runningChildren !== undefined ? { runningChildren } : {}),
        };
      }
      const chat = { status: 'not_readable' as const, reason: 'not_running', message: 'earlier native session (not running; resume to open)' };
      return readable.has(e.machine) ? { ...e, hosting: 'unknown', running: false, chat } : { ...e, hosting: 'unknown', chat };
    };
  }

  /**
   * Another machine's own sessions for `sessions.past` (step 2): its executor's `past.list`, asked
   * page by page from the listing's cursor (a hosted cursor's time: all of that time's native ones
   * after it, `""`), less those a hosted session there was bound to. What it answers is checked
   * field by field and passed on, never stored (OV-8); an executor that gives a `next` not after
   * where it was asked from is taken as done.
   */
  private pastRemoteSource(
    provider: ModulePlacement,
    machine: string,
    o: { cwd?: string; under: boolean; includeChildren: boolean; before: PastPos | undefined; kind?: string; hosted: Set<string>; until: number; failed: (message: string) => void },
  ): PastSource {
    let cursor: PastCursor | undefined;
    let started = false;
    let asks = 0;
    const str = (v: unknown, max: number) => (typeof v === 'string' && v.length <= max ? v : undefined);
    const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
    return {
      fill: async (want) => {
        if (++asks > PAST_REMOTE_BUDGET.asks) throw new Error(`asked ${PAST_REMOTE_BUDGET.asks} times for one page`);
        if (Date.now() > o.until) throw new Error(`no page within ${PAST_REMOTE_BUDGET.ms / 1000} s`);
        const before = started ? cursor : o.before ? { lastAt: o.before.lastAt, id: o.before.id.startsWith('n:') ? o.before.id.slice(2) : '' } : undefined;
        const v = await provider.query!(machine, 'past.list', {
          ...(o.cwd !== undefined ? { cwd: o.cwd } : {}),
          under: o.under,
          ...(o.includeChildren ? { includeChildren: true } : {}),
          ...(o.kind !== undefined ? { kind: o.kind } : {}),
          ...(before ? { before } : {}),
          limit: Math.min(Math.max(1, want), PAST_LIMIT_MAX),
        });
        started = true;
        for (const f of Array.isArray(v.failed) ? v.failed : []) {
          const h = str((f as { harness?: unknown })?.harness, 256);
          const m = str((f as { message?: unknown })?.message, 4096);
          if (h !== undefined && m !== undefined) o.failed(`${h}: ${m}`);
        }
        const items: PastItem[] = [];
        for (const raw of Array.isArray(v.sessions) ? (v.sessions as Record<string, unknown>[]) : []) {
          if (!raw || typeof raw !== 'object') continue;
          const nativeId = str(raw.nativeId, 256);
          const kind = str(raw.kind, 64);
          const lastAt = num(raw.lastAt);
          if (!nativeId || !kind || lastAt === undefined) continue;
          const parent = str(raw.parent, 256);
          const sessionKind = raw.sessionKind === 'subagent' ? ('subagent' as const) : undefined;
          if (!o.includeChildren && (sessionKind === 'subagent' || parent !== undefined)) continue;
          const pos = { lastAt, id: nativePastId(kind, nativeId) };
          if (o.before && !pastAfter(pos, o.before)) continue;
          if (o.kind !== undefined && kind !== o.kind) continue;
          if (o.hosted.has(nativeId)) continue;
          const cwd = str(raw.cwd, 4096);
          const title = str(raw.title, 1024);
          const titleSource = raw.titleSource === 'native' || raw.titleSource === 'first_message' ? raw.titleSource : undefined;
          const createdAt = num(raw.createdAt);
          const bytes = num(raw.bytes);
          const version = str(raw.version, 64);
          const model = str(raw.model, 128);
          const effort = str(raw.effort, 64);
          const runningChildren = typeof raw.runningChildren === 'number' && Number.isInteger(raw.runningChildren) && raw.runningChildren > 0 ? raw.runningChildren : undefined;
          items.push({
            pos,
            entry: {
              native: {},
              machine,
              ...(cwd !== undefined ? { cwd } : {}),
              kind,
              nativeId,
              ...(title !== undefined ? { title, ...(titleSource ? { titleSource } : {}) } : {}),
              ...(createdAt !== undefined ? { createdAt } : {}),
              lastAt,
              ...(bytes !== undefined ? { bytes } : {}),
              ...(version !== undefined ? { version } : {}),
              ...(model !== undefined ? { model } : {}),
              ...(effort !== undefined ? { effort } : {}),
              ...(parent !== undefined ? { parent } : {}),
              ...(sessionKind !== undefined ? { sessionKind } : {}),
              ...(runningChildren !== undefined ? { runningChildren } : {}),
            },
          });
        }
        const n = v.next as { lastAt?: unknown; id?: unknown } | undefined;
        const next = n && typeof n === 'object' && num(n.lastAt) !== undefined && typeof n.id === 'string' ? { lastAt: n.lastAt as number, id: n.id } : undefined;
        if (!next || (before && !pastAfter(next, before))) return { items, done: true };
        cursor = next;
        return { items, done: false };
      },
    };
  }

  /** The hosted part of `sessions.past`: the index newest first, filtered; for a caller that is not the owner, only the sessions it holds. */
  private pastHostedSource(
    q: SessionsPastQuery,
    before: PastPos | undefined,
    holder: { principal: string; owners: string[]; clientId?: string } | undefined,
    childCtx: ReturnType<Gateway['childrenContext']>,
  ): PastSource {
    // At the cursor's time, a hosted cursor's key and the keys after it; a native cursor's time has no hosted one after it (`h:` < `n:`).
    let at: IndexPosition | undefined = before ? (before.id.startsWith('h:') ? { lastAt: before.lastAt, sessionKey: before.id.slice(2) } : { lastAt: before.lastAt - 1, sessionKey: '' }) : undefined;
    let ended = false;
    const includeChildren = q.includeChildren === true;
    const wanted = (m: string, cwd: string) => (m === LOCAL_MACHINE ? shortenHome(expandHome(cwd)) : cwd);
    return {
      fill: async (want) => {
        if (ended) return { items: [], done: true };
        const batch = Math.max(want, 32);
        const keys = this.index.page(at, batch);
        const from = at;
        const items: PastItem[] = [];
        for (const key of keys) {
          const row = this.index.get(key);
          if (row?.lastAt !== undefined) at = { lastAt: row.lastAt, sessionKey: key };
          // A task run's, an internal executor audit log, and a key with only topic bookkeeping (a topic whose session never opened), are not earlier sessions.
          if (key.startsWith('run:') || key.startsWith('executors:') || !row || row.lastAt === undefined || !row.placed) continue;
          const e = this.pastHosted(key, row, q.declares?.includes('session.rename') === true, childCtx);
          if (!includeChildren && (e.sessionKind === 'subagent' || e.parent !== undefined)) continue;
          if (q.machine !== undefined && e.machine !== q.machine) continue;
          // Its kind and directory as listed (where it would open now) or as `session.placed` said
          // (where it ran): its native session is left out as hosted, so it must be found by either.
          if (q.kind !== undefined && e.kind !== q.kind && row.kind !== q.kind) continue;
          if (q.agent !== undefined && e.hosted?.agent !== q.agent) continue;
          if (q.cwd !== undefined && ![e.cwd, row.cwd].some((d) => d !== undefined && inPastDir(wanted(e.machine, d), wanted(e.machine, q.cwd!), q.under === true))) continue;
          // Feature `session.archive`: put away or not, as asked (absent: both, an archived one marked).
          if (q.archived === 'exclude' && row.archivedAt !== undefined) continue;
          if (q.archived === 'only' && row.archivedAt === undefined) continue;
          if (holder) {
            if (holder.clientId !== undefined) {
              if (!this.ownsClientSession(holder.clientId, key)) continue;
            } else if (this.sessionHolder(key, holder.owners) !== holder.principal) {
              continue;
            }
          }
          items.push({ pos: { lastAt: row.lastAt, id: hostedPastId(key) }, entry: e });
        }
        // A batch it could not move past (a row gone meanwhile) ends it rather than asking again.
        if (keys.length < batch || at === from) ended = true;
        return { items, done: ended };
      },
    };
  }

  /** One hosted session as `sessions.past` lists it: its place as `SessionInfo.placement` says it (SI-1: the same function, so an entry and a live one never disagree), else as `session.placed` said. */
  private pastHosted(key: string, row: IndexRow, explicitOk = false, childCtx: ReturnType<Gateway['childrenContext']> = this.childrenContext()): PastSession {
    let p: Placement | undefined;
    try {
      p = this.placement(key);
    } catch {
      p = undefined;
    }
    let agent = this.agentOfSession(key) ?? row.agent;
    if (agent === undefined) {
      try {
        agent = this.pickAgent(key, undefined).name;
      } catch {
        agent = undefined;
      }
    }
    const titled = this.titleOf(key, row);
    const title = titled ? { title: titled.title, titleSource: (titled.titleSource === 'explicit' && !explicitOk ? 'session' : titled.titleSource) as PastSession['titleSource'] } : {};
    const cwd = p?.cwd ?? row.cwd;
    const kind = p?.harness?.kind ?? row.kind;
    const snap = this.hub.snapshot(key);
    const state = p?.observed === true && row.endedAt !== undefined && p.running !== true ? 'ended' : snap.state;
    const parent = childCtx.subagentParents.get(key);
    const runningChildren = parent === undefined ? this.runningChildrenCount(key, p, snap.activeItems, childCtx) : 0;
    return {
      hosted: { sessionKey: key, ...(agent !== undefined ? { agent } : {}), state },
      machine: p?.machine ?? row.machine ?? LOCAL_MACHINE,
      ...(cwd !== undefined ? { cwd } : {}),
      ...(kind !== undefined ? { kind } : {}),
      ...(p?.nativeId !== undefined ? { nativeId: p.nativeId } : {}),
      ...title,
      ...(row.createdAt !== undefined ? { createdAt: row.createdAt } : {}),
      lastAt: row.lastAt!,
      ...(row.archivedAt !== undefined ? { archived: true as const } : {}),
      // Features `sessions.where` and `session.running` (SI-1, SI-7): badged without a second request.
      ...(p?.hosting !== undefined ? { hosting: p.hosting } : {}),
      ...(p?.running !== undefined ? { running: p.running } : {}),
      chat: { status: 'adopted' as const },
      // The cheap launch fields a listing already holds; `session.info` gives what it was started with.
      ...(p?.harness?.version !== undefined ? { version: p.harness.version } : {}),
      ...(p?.modelId !== undefined ? { model: p.modelId } : {}),
      ...(p?.effort !== undefined ? { effort: p.effort } : {}),
      ...(parent !== undefined ? { parent, sessionKind: 'subagent' as const } : {}),
      ...(runningChildren > 0 ? { runningChildren } : {}),
    };
  }

  /** The native part of `sessions.past` from one harness adapter on this machine: its own sessions, less those a hosted session was bound to and those another instance listed. */
  private pastNativeSource(
    a: HarnessAdapter,
    o: { cwd?: string; under: boolean; includeChildren: boolean; before: PastPos | undefined; kind: string | undefined; kindHint?: string; hosted: Set<string>; seen: Set<string> },
  ): PastSource {
    let cursor: PastCursor | undefined;
    let started = false;
    return {
      fill: async (want) => {
        // The adapter's own position for the listing's cursor (a module's kind is not known before it answers: every one at that time, sorted out below).
        const before = started ? cursor : o.kindHint !== undefined ? nativeBefore(o.kindHint, o.before) : o.before ? { lastAt: o.before.lastAt, id: '' } : undefined;
        const r = await a.pastSessions!({
          ...(o.cwd !== undefined ? { cwd: o.cwd } : {}),
          under: o.under,
          ...(o.includeChildren ? { includeChildren: true } : {}),
          ...(before ? { before } : {}),
          limit: want,
        });
        started = true;
        const items: PastItem[] = [];
        for (const n of r.sessions) {
          cursor = { lastAt: n.lastAt, id: n.nativeId };
          if (!o.includeChildren && (n.sessionKind === 'subagent' || n.parent !== undefined)) continue;
          const pos = { lastAt: n.lastAt, id: nativePastId(n.kind, n.nativeId) };
          // At the cursor's own time, only what comes after it.
          if (o.before && !pastAfter(pos, o.before)) continue;
          if (o.kind !== undefined && n.kind !== o.kind) continue;
          if (o.hosted.has(n.nativeId) || o.seen.has(`${n.kind}:${n.nativeId}`)) continue;
          o.seen.add(`${n.kind}:${n.nativeId}`);
          const cwd = n.cwd !== undefined ? shortenHome(n.cwd) : undefined;
          items.push({
            pos,
            entry: {
              native: {},
              machine: LOCAL_MACHINE,
              ...(cwd !== undefined ? { cwd } : {}),
              kind: n.kind,
              nativeId: n.nativeId,
              ...(n.title !== undefined ? { title: n.title, ...(n.titleSource ? { titleSource: n.titleSource } : {}) } : {}),
              ...(n.createdAt !== undefined ? { createdAt: n.createdAt } : {}),
              lastAt: n.lastAt,
              ...(n.bytes !== undefined ? { bytes: n.bytes } : {}),
              ...(n.version !== undefined ? { version: n.version } : {}),
              ...(n.model !== undefined ? { model: n.model } : {}),
              ...(n.effort !== undefined ? { effort: n.effort } : {}),
              ...(n.parent !== undefined ? { parent: n.parent } : {}),
              ...(n.sessionKind !== undefined ? { sessionKind: n.sessionKind } : {}),
              ...(n.runningChildren !== undefined && n.runningChildren > 0 ? { runningChildren: n.runningChildren } : {}),
            },
          });
        }
        if (r.next) cursor = r.next;
        return { items, done: !r.next };
      },
    };
  }

  /**
   * Caps of each session as its lane last probed them (`LaneOptions.onCaps`), with the instance
   * probed; kept after the lane closes, until the daemon stops. A stand-in (`assumed`) is not kept.
   */
  private readonly probedCaps = new Map<string, { harnessId: string; caps: HarnessCaps }>();
  /** Each instance's latest probe by any lane (`capsKnown` only: what a run-config change checks before a session's next turn binds the instance). */
  private readonly lastProbe = new Map<string, HarnessCaps>();

  private keepCaps(sessionKey: string, caps: HarnessCaps, harnessId: string, assumed: boolean, version?: string): void {
    // Feature `sessions.where`: the harness's version comes with the same probe, also an assumed-caps one; it is the instance's, not the session's.
    if (version) this.instanceVersion.set(harnessId, version);
    if (assumed) this.probedCaps.delete(sessionKey);
    else {
      this.probedCaps.set(sessionKey, { harnessId, caps });
      this.lastProbe.set(harnessId, caps);
    }
  }

  /** `caps` as the chat `/status` says them: `/compact` and `/plan` only where the chat has the command. */
  private chatCaps(caps: SessionCaps): SessionCaps {
    const { compact, plan, ...rest } = caps;
    return {
      ...rest,
      ...(compact !== undefined && this.commandTable.has('compact') ? { compact } : {}),
      ...(plan !== undefined && this.commandTable.has('plan') ? { plan } : {}),
    };
  }
  /** Caps of the instances probed at start (`HarnessModule.probeAtStart`: their probe does not depend on a session). */
  private readonly instanceCaps = new Map<string, HarnessCaps>();

  /**
   * Feature `sessions.where` (SI-1): what each instance's harness said it is the last time anything
   * probed it (`HarnessAdapter.probe`'s `version`), for `placement.harness.version`. Per instance,
   * not per session: it is the binary's. Nothing probes on a listing, so an instance no lane has
   * opened and that is not probed at start has none, and `version` is then left out.
   */
  private readonly instanceVersion = new Map<string, string>();

  /** Feature `session.caps` (CL-1): what the session can do (`SessionInfo.caps`, `subscribe`'s answer); undefined while unknown. */
  sessionCaps(sessionKey: string): SessionCaps | undefined {
    return this.capsOf(sessionKey, this.observeBound(sessionKey)?.observe, this.hub.snapshot(sessionKey).harness);
  }

  /**
   * `sessionCaps` from what is declared, never guessed: the caps the session's lane probed; for a
   * session never probed since start, its instance's only when that probe does not depend on the
   * session (probed at start; never a remote or observed one); otherwise none. The rest from what
   * the daemon honours for it: `/compact` and `/plan` as `sessionRun` says, the terminal UI as
   * `tui.attach` decides it (`join` is left out: whether a harness can join depends on its
   * transport and on a running session), availability from the binding's adapter.
   */
  private capsOf(sessionKey: string, observe: ObserveDeclaration | undefined, boundHarness: string | undefined): SessionCaps | undefined {
    let run: KernelSessionRun | undefined;
    try {
      run = this.sessionRun(sessionKey);
    } catch {
      run = undefined;
    }
    // Every field is about one instance: the one the session is bound to and its next turn runs on. A
    // preset set since (until the next turn binds it), or a run whose instance is not the agent's, says none.
    const bound = boundHarness || undefined; // '' while nothing was bound
    const instance = run?.harness ?? bound;
    if (instance === undefined || (bound !== undefined && bound !== instance)) return undefined;
    const kept = this.probedCaps.get(sessionKey);
    const probed = kept ? (kept.harnessId === instance ? kept.caps : undefined) : observe === undefined ? this.instanceCaps.get(instance) : undefined;
    if (!probed) return undefined;
    const provided = this.providedOf(sessionKey) !== undefined;
    let tui: SessionCaps['tui'];
    if (run !== undefined && !provided) {
      const a = this.adapterOf(sessionKey, run.harness);
      if (this.takeoverAdapter(sessionKey, run.harness)) tui = this.o.cli !== undefined ? 'takeover' : 'none';
      else if (a && typeof innerAdapter(a).nativeClient !== 'function') tui = 'none';
    }
    // One function for `caps.available` and `placement.state`.
    const available = this.availableOf(sessionKey, run, provided);
    return deriveSessionCaps({
      probed,
      ...(observe ? { observe } : {}),
      ...(run !== undefined && !provided ? { compact: run.compact !== undefined, plan: run.plan } : {}),
      ...(tui !== undefined ? { tui } : {}),
      ...(available !== undefined ? { available } : {}),
      // Feature `session.config`: a local instance reopens on the same native session for a new model (`reopenAdapter`).
      reopen: !provided && this.reopensLocally(instance),
      ...(this.takeovers.has(sessionKey) ? { takeover: true } : {}),
    });
  }

  /**
   * An instance of this daemon (not another machine's, not a module's agent) whose resumed open
   * applies the run (`HarnessAdapter.resumeAppliesRun`; not Persona's): its lane can reopen it on
   * the same native session for a new model (`reopenAdapter`).
   */
  private reopensLocally(instance: string): boolean {
    if (this.o.config.harnesses[instance] === undefined || this.runsElsewhere(instance) || parsePlacedInstance(instance) !== undefined) return false;
    const a = this.declared(instance);
    return a === undefined || innerAdapter(a).resumeAppliesRun !== false;
  }

  /** `SessionInfo.observed` from the session's latest `session.bound.observe` (`observeBound`). */
  private observedInfo(found: { nativeId: string; observe: ObserveDeclaration } | undefined): Pick<SessionInfo, 'observed'> {
    if (!found) return {};
    const o = found.observe;
    const slash = found.nativeId.indexOf('/');
    return {
      observed: {
        machine: slash > 0 ? found.nativeId.slice(0, slash) : '',
        input: o.input,
        ...(o.where !== undefined ? { where: o.where } : {}),
        ...(o.pane !== undefined ? { pane: o.pane } : {}),
        ...(o.note !== undefined ? { note: o.note } : {}),
      },
    };
  }

  /**
   * Shut down. Lanes on an adapter that declares `detach` (Codex) are detached, not
   * closed, and the adapter detaches itself: its running turns stay open, for the next
   * gateway to adopt (`adopts`: Codex over a Unix socket) or settle. Other lanes are
   * closed (their running turn is interrupted and recorded), then their adapter is
   * disposed.
   */
  /** Set while starting (recovery) or stopping: no new inbound while state is in transition (IN-7). */
  private refusingInbound = false;
  private refusingInboundReason: string = GATEWAY_STOPPING;

  async stop(o?: GatewayStopOptions): Promise<GatewayStopResult> {
    if (this.stopped) return { clean: true, timedOut: [] };
    this.stopped = true;
    const handover = o?.handover === true;
    const timedOut: string[] = [];
    const track = async (p: Promise<unknown> | undefined, ms: number, label: string): Promise<boolean> => {
      if (!p) return true;
      const settled = await withinTracked(p, ms);
      if (!settled) timedOut.push(label);
      return settled;
    };
    const runSafe = (label: string, fn: () => void): void => {
      try {
        fn();
      } catch (err) {
        this.log('warn', `${label} failed during stop: ${(err as Error)?.message ?? String(err)}`);
      }
    };
    const closeChannelsConcurrently = async (): Promise<number> => {
      for (const ch of this.channels) ch.ac.abort();
      await Promise.all(
        this.channels.map((c) => track(c.running, 3000, `channel.run:${c.adapter.id}:${c.account}`)),
      );
      await Promise.allSettled(
        this.channels.map((c) =>
          c.close
            ? track(
                Promise.resolve()
                  .then(() => c.close!())
                  .catch((err: unknown) =>
                    this.log('warn', `channel ${c.adapter.id} (${c.account}) close failed: ${(err as Error)?.message ?? String(err)}`),
                  ),
                3000,
                `channel.close:${c.adapter.id}:${c.account}`,
              )
            : Promise.resolve(true),
        ),
      );
      return Date.now();
    };
    const closeConsole = async (reason: string, opts?: { handover?: boolean }): Promise<void> => {
      if (!this.console) return;
      const p = Promise.resolve()
        .then(() => this.console!.close(reason, opts))
        .catch((err: unknown) => this.log('warn', `console close failed: ${(err as Error)?.message ?? String(err)}`));
      await track(p, 2000, 'console.close');
    };

    const stopReason = handover ? 'host handover' : 'gateway stopping';

    try {
      runSafe('configWatcher.close', () => {
        this.configWatcher?.close();
        this.configWatcher = undefined;
      });
      for (const t of this.parkedTimers.values()) clearTimeout(t);
      this.parkedTimers.clear();
      // No firing from here (SC-1): one due now waits for the next start; one running ends before modules/stores stop.
      this.schedules.stop();
      await track(this.schedules.idle(), 3000, 'schedules.idle');
      if (this.catalogWarmInFlight.size > 0) await within(Promise.allSettled([...this.catalogWarmInFlight.values()]), 1000);

      if (handover) {
        // Phase A (Quiesce & Drain — listeners still open; TS-2, TS-4):
        // Wait for any in-flight live channel apply before refusing inbound and draining lanes/outbox.
        await track(this.applying, 5000, 'channels.applying');
        this.refusingInboundReason = GATEWAY_STOPPING;
        this.refusingInbound = true;
        for (const d of this.delivering) d.release?.();
        for (const hold of [...this.takeovers.values()]) this.endTakeover(hold, stopReason);
        await track(Promise.all([...this.lives.keys()].map((k) => this.leaveLive(k, stopReason))), 5000, 'lives.leave');
        // Run task runs teardown and module Phase A handover (e.g. stopping `executors.local`) in parallel
        // while LocalServer and ConsoleServer remain open so callers receive `run.ended`.
        const [, prep] = await Promise.all([
          track(this.runs.stop(), 10_000, 'runs.stop'),
          this.modules.prepareHandover(),
        ]);
        for (const id of prep.timedOut) timedOut.push(`module.prepareHandover:${id}`);
        // TS-7 / RQ-8: pass on open `pending_agent` requests to `human` before handover so the
        // replacement slot adopts clean human-waiting requests with durable `executed_steps_json`.
        await track(
          this.ioRuleEngine.passOnAllPendingAgent('host_handover').catch(() => []),
          3000,
          'ioRules.handover',
        );
        runSafe('ioRules.stop', () => this.ioRuleEngine.stop());
        await this.drainLanesAndHarnesses(stopReason, track);
        await track(Promise.all(this.compositors.map((c) => c.stop())), 5000, 'compositors.stop');
        await track(this.feedDeliverer.stop(), 1500, 'feedDeliverer.stop');
        await this.outbox.drain(o?.outboxDrainMs ?? 2000).catch((err: unknown) =>
          this.log('warn', `outbox.drain failed during handover stop: ${(err as Error)?.message ?? String(err)}`),
        );

        // Phase B (Cutover Boundary — channels, modules, listeners, SQLite checkpoint/close, host.lock release):
        const channelsClosedAt = await closeChannelsConcurrently();

        const modStop = await this.modules.stop({ handover: true });
        for (const id of modStop.timedOut) timedOut.push(`module.stop:${id}`);

        runSafe('host.close', () => this.host.close());
        runSafe('hostBlobs.close', () => this.hostBlobs.close());
        runSafe('blobRetention.close', () => this.blobRetention.close());
        runSafe('clientKeyLimiter.close', () => this.clientKeyLimiter.close());
        runSafe('clientBlobs.close', () => this.clientBlobs.close());
        runSafe('server.close', () => this.server?.close(stopReason));
        await closeConsole(stopReason, { handover: true });
        runSafe('closeAdmin', () => this.closeAdmin());
        if (this.tokenFile) runSafe('removeTokenFile', () => removeTokenFile(this.tokenFile!, this.token));
        if (this.consoleFile && this.console) runSafe('removeConsoleTokenFile', () => removeTokenFile(this.consoleFile!, this.console!.url));
        runSafe('watches.stop', () => this.watches.stop());
        runSafe('waits.stop', () => this.waits.stop());
        runSafe('listen.stop', () => this.listen.stop());
        await track(this.watches.idle(), 3000, 'watches.idle');
        await track(this.listen.idle(), 3000, 'listen.idle');
        await track(
          this.mcp ? Promise.resolve().then(() => this.mcp!.close()).catch(() => undefined) : undefined,
          2000,
          'mcp.close',
        );
        return { clean: timedOut.length === 0, timedOut, channelsClosedAt };
      }

      // Standard non-handover stop: preserve existing shutdown order while also tracking timeouts,
      // closing channels concurrently, checkpointing WAL, and releasing host.lock at the end.
      runSafe('host.close', () => this.host.close());
      runSafe('hostBlobs.close', () => this.hostBlobs.close());
      runSafe('blobRetention.close', () => this.blobRetention.close());
      runSafe('clientKeyLimiter.close', () => this.clientKeyLimiter.close());
      runSafe('clientBlobs.close', () => this.clientBlobs.close());
      const modStop = await this.modules.stop();
      for (const id of modStop.timedOut) timedOut.push(`module.stop:${id}`);
      for (const hold of [...this.takeovers.values()]) this.endTakeover(hold, 'daemon stopping');
      await track(Promise.all([...this.lives.keys()].map((k) => this.leaveLive(k, stopReason))), 5000, 'lives.leave');
      await track(this.runs.stop(), 10_000, 'runs.stop');
      runSafe('server.close', () => this.server?.close(stopReason));
      await closeConsole(stopReason);
      runSafe('closeAdmin', () => this.closeAdmin());
      if (this.tokenFile) runSafe('removeTokenFile', () => removeTokenFile(this.tokenFile!, this.token));
      if (this.consoleFile && this.console) runSafe('removeConsoleTokenFile', () => removeTokenFile(this.consoleFile!, this.console!.url));
      runSafe('watches.stop', () => this.watches.stop());
      runSafe('waits.stop', () => this.waits.stop());
      runSafe('listen.stop', () => this.listen.stop());
      runSafe('ioRules.stop', () => this.ioRuleEngine.stop());
      await track(this.applying, 5000, 'channels.applying');
      this.refusingInboundReason = GATEWAY_STOPPING;
      this.refusingInbound = true;
      for (const d of this.delivering) d.release?.();
      await this.drainLanesAndHarnesses(stopReason, track);
      await track(Promise.all(this.compositors.map((c) => c.stop())), 5000, 'compositors.stop');
      await track(this.feedDeliverer.stop(), 3000, 'feedDeliverer.stop');
      await this.outbox.drain(o?.outboxDrainMs ?? 5000).catch((err: unknown) =>
        this.log('warn', `outbox.drain failed during stop: ${(err as Error)?.message ?? String(err)}`),
      );
      const channelsClosedAt = await closeChannelsConcurrently();
      await track(this.watches.idle(), 3000, 'watches.idle');
      await track(this.listen.idle(), 3000, 'listen.idle');
      await track(
        this.mcp ? Promise.resolve().then(() => this.mcp!.close()).catch(() => undefined) : undefined,
        2000,
        'mcp.close',
      );
      await within(new Promise(() => {}), 50);
      return { clean: timedOut.length === 0, timedOut, channelsClosedAt };
    } finally {
      try {
        this.eld.disable();
      } catch {
        // ignore
      }
      this.closeStoresAndCheckpoint();
      await this.hostLock?.release().catch((err: unknown) =>
        this.log('warn', `host.lock release failed: ${(err as Error)?.message ?? String(err)}`),
      );
    }
  }

  private async drainLanesAndHarnesses(
    reason: string,
    track: (p: Promise<unknown> | undefined, ms: number, label: string) => Promise<boolean>,
  ): Promise<void> {
    // A launched session's own app-server (stdio) ends with it: its lane is closed, not detached.
    const own = new Set([...this.launched].filter(([, x]) => x.owns()).map(([k]) => k));
    const detaches = (a: HarnessAdapter | undefined) => typeof a?.detach === 'function';
    const detaching = (l: Lane) => !own.has(l.sessionKey) && detaches(this.moduleAgents.get(l.harnessId)?.adapter ?? this.o.harness ?? this.instances.get(l.harnessId));
    const detached = [...this.lanes.values()].filter(detaching);
    const closed = [...this.lanes.values()].filter((l) => !detaching(l));
    for (const l of detached) l.detach(reason, { preserveQueue: !l.sessionKey.startsWith('run:') });
    // Every built instance (every module instance from start), each adapter once: two module instances may share one (under two descriptors' declarations too).
    const adapters = [
      ...new Map(
        [...(this.o.harness ? [this.o.harness] : [...this.instances.values()]), ...[...this.moduleAgents.values()].map((m) => m.adapter)].map((a) => [innerAdapter(a), a]),
      ).values(),
    ];
    // Bounded by a timer that holds the event loop: harness close() may wait on unref'd timers only.
    await track(
      Promise.all([
        ...adapters.map((a) => this.harnessCall(a, 'detach')),
        ...closed.map((l) => l.close(reason, { preserveQueue: !l.sessionKey.startsWith('run:'), withdrawReason: HOST_RESTARTED }).catch(() => undefined)),
      ]),
      8000,
      'lanes.close',
    );
    // Let the last events (interrupted turn, consumed inputs) reach the log before it closes.
    await track(Promise.all(closed.map((l) => l.whenIdle())), 3000, 'lanes.idle');
    // Then the processes of launched sessions, and of adapters that do not detach, end.
    await track(
      Promise.all([...[...this.launched.values()].map((x) => x.dispose()), ...adapters.filter((a) => !detaches(a)).map((a) => this.harnessCall(a, 'dispose'))]),
      3000,
      'harnesses.dispose',
    );
  }

  private closeStoresAndCheckpoint(): void {
    if (this.storesClosed) return;
    this.storesClosed = true;
    const closeSafe = (name: string, fn: () => void) => {
      try {
        fn();
      } catch (err) {
        this.log('warn', `${name} close failed: ${(err as Error)?.message ?? String(err)}`);
      }
    };
    closeSafe('watches.registry', () => this.watches.registry.close());
    closeSafe('listen', () => this.listen.close());
    closeSafe('sessionTokens', () => this.sessionTokens.close());
    closeSafe('waits', () => this.waits.close());
    closeSafe('hostQueue', () => this.hostQueue.close());
    // Anything still sending keeps its in-flight mark; the next start settles it as unknown.
    closeSafe('outbox', () => this.outbox.close());
    closeSafe('records', () => this.records.close());
    closeSafe('router', () => this.router.close());
    closeSafe('topics', () => this.topics.close());
    const log = this.hub.log;
    if (log instanceof SqliteSessionLog) {
      closeSafe('wal_checkpoint(PASSIVE)', () => log.checkpoint('PASSIVE'));
    }
    closeSafe('hub.log', () => log.close?.());
  }
}

const INERT_HARNESS_CAPS: HarnessCaps = {
  steer: 'none',
  interrupt: false,
  approvals: false,
  questions: false,
  tokenDeltas: false,
  cancelQueued: false,
  injectWithoutTurn: false,
  resume: false,
  switchModelMidSession: false,
  switchProfileMidSession: false,
};

/**
 * Defense-in-depth wrapper applied in `Gateway.build()` / `Gateway.harness()` when
 * `GatewayOptions.restoreOnly` is set: preserves static declarations (`id`, `adopts`,
 * `durableDispatch`, `keepsQueue`, `sessionEnv`, …) while making `probe`, `open`, `detach`,
 * `dispose`, `ownProcess`, `takeover`, `models`, and `nativeClient` inert so no harness can spawn
 * a process, dial an executor, detach live handles, or open a terminal during preflight.
 */
function inertHarnessAdapter(inner: HarnessAdapter): HarnessAdapter {
  const proxy: HarnessAdapter = new Proxy(inner, {
    get(target, prop) {
      if (prop === 'probe') {
        return () => Promise.resolve({ version: 'preflight', caps: INERT_HARNESS_CAPS });
      }
      if (prop === 'open') {
        return () => Promise.reject(new Error('harness open disabled in restore-only preflight'));
      }
      if (prop === 'detach') {
        return target.detach ? () => Promise.resolve() : undefined;
      }
      if (prop === 'dispose') {
        return target.dispose ? () => Promise.resolve() : undefined;
      }
      if (prop === 'ownProcess') {
        return target.ownProcess ? () => proxy : undefined;
      }
      if (prop === 'takeover') {
        return target.takeover
          ? () => Promise.reject(new Error('harness takeover disabled in restore-only preflight'))
          : undefined;
      }
      if (prop === 'models') {
        return undefined;
      }
      if (prop === 'nativeClient') {
        return target.nativeClient ? () => undefined : undefined;
      }
      const value = Reflect.get(target, prop, target);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return proxy;
}

function backupStandaloneSqlite(srcPath: string, destPath: string): void {
  const target = resolvePath(destPath);
  const parentDir = dirname(target);
  mkdirSync(parentDir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(parentDir, 0o700);
  } catch {
    // ignore chmod failure on non-owned parent
  }
  const tmpTarget = join(parentDir, `.aio-backup-${process.pid}-${Date.now()}-${randomBytes(4).toString('hex')}.tmp`);
  const escaped = tmpTarget.replaceAll("'", "''");
  const db = new DatabaseSync(srcPath);
  try {
    db.exec('PRAGMA busy_timeout = 5000;');
    db.exec(`VACUUM INTO '${escaped}';`);
    chmodSync(tmpTarget, 0o600);
    renameSync(tmpTarget, target);
  } catch (err) {
    try {
      rmSync(tmpTarget, { force: true });
    } catch {
      // ignore cleanup failure
    }
    throw err;
  } finally {
    try {
      db.close();
    } catch {
      // ignore close failure
    }
  }
}

/**
 * PR-3: an interrupt with an op id. Without `turnId` it acts on the turn it resolves the first time
 * (kept `pending` before it acts), a retry on that one (or on none) only; an `input.cancelled` it
 * writes commits with its kept answer.
 */
function interruptHooks(op: Op, answer: (r: CommandResult) => Outcome): CommandHooks {
  return {
    ...(op.pinned !== undefined ? { pinned: op.pinned } : { resolved: (turnId: string | null) => op.pin(turnId) }),
    decided: (r, e) => op.settle(answer(r), e.seq),
  };
}

/** `topicTools` of an input handed to a topic by session_rotate / session_switch. */
const HANDED_HINT = 'this message was handed to this topic by a topic switch: answer it here; do not call session_rotate or session_switch for it';

const turnRef = (t: TurnContext) => ({ sessionKey: t.sessionKey, turnId: t.turnId });

function withoutKey<T extends Record<string, unknown>>(o: T | undefined, k: string): Partial<T> {
  if (!o || !(k in o)) return o ?? {};
  const { [k]: _drop, ...rest } = o;
  return rest as Partial<T>;
}

/** What the cause index keeps of an admitted agent input. */
function causeRecord(sessionKey: string, input: InputRecord): CauseRecord {
  return { inputId: input.inputId, sessionKey, principal: input.origin.principal?.id ?? null, cause: input.cause!, at: Date.now() };
}

/** A chain id as other deployments see it (mail X-Agents-IO-Hop): stable, opaque, not an input id of ours. */
function opaqueChain(chain: string): string {
  return createHash('sha256').update(`agents-io:chain:${chain}`).digest('hex').slice(0, 16);
}

/** A context record handed again under `<id>@<seq>` (a revision of context an earlier turn saw). */
function isHandedContext(id: string, context: Set<string>): boolean {
  const at = id.lastIndexOf('@');
  return at > 0 && context.has(id.slice(0, at));
}

/** The longest text of someone else's that a log line carries whole (`logText`). */
const LOG_TEXT_MAX = 200;

/**
 * A string a backend chose (a route, an attachment ref), for a log line: as it is when it is short
 * printable text; otherwise cut to `LOG_TEXT_MAX` and escaped as a JSON string, with every control,
 * format and line-separator character as `\u…`. It cannot end the line, start another or drive a terminal.
 */
function logText(s: string): string {
  if (s.length <= LOG_TEXT_MAX && !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}]/u.test(s)) return s;
  const cut = s.length > LOG_TEXT_MAX ? `${s.slice(0, LOG_TEXT_MAX)}… (${s.length} characters)` : s;
  return JSON.stringify(cut).replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, (c) => `\\u{${c.codePointAt(0)!.toString(16)}}`);
}

function fail(code: string, message = code): Outcome {
  return { ok: false, code, message };
}

/** How an outbox send ended, as a module's `KernelContext.send` answers it. */
function sendResult(rec: DeliveryRecord): KernelSendResult {
  return {
    status: rec.status,
    ...(rec.providerMessageId !== undefined ? { providerMessageId: rec.providerMessageId } : {}),
    ...(rec.error !== undefined ? { error: rec.error } : {}),
    ...(rec.reason !== undefined ? { reason: rec.reason } : {}),
  };
}

/** Remote profile defaults declared on a `remote` harness instance (`harnesses.<name>.profiles`). */
interface RemoteProfileSpec {
  profile?: string;
  model?: string;
  effort?: string;
  mode?: 'default' | 'plan';
  description?: string;
}

/** Remote target and profile metadata read from a `remote` harness instance (`HarnessInstance`). */
interface RemoteLaunchInfo {
  machine: string;
  target: string;
  remoteCwd?: string;
  profiles?: Record<string, RemoteProfileSpec>;
}

function remoteLaunchOf(inst: HarnessInstance | undefined): RemoteLaunchInfo | undefined {
  if (!inst || inst.kind !== 'remote') return undefined;
  const l = inst.launch as { machine?: unknown; target?: unknown; remoteCwd?: unknown; profiles?: unknown } | undefined;
  if (!l || typeof l.machine !== 'string' || typeof l.target !== 'string') return undefined;
  const rawProfiles = (l.profiles && typeof l.profiles === 'object' ? l.profiles : inst.profiles) as Record<string, RemoteProfileSpec> | undefined;
  const profiles = rawProfiles && Object.keys(rawProfiles).length > 0 ? rawProfiles : undefined;
  return {
    machine: l.machine,
    target: l.target,
    ...(typeof l.remoteCwd === 'string' ? { remoteCwd: l.remoteCwd } : {}),
    ...(profiles ? { profiles } : {}),
  };
}

/** A `run.start.overrides` value: one plain token (models and efforts are passed through, never interpreted). */
const OVERRIDE_VALUE = /^[^\s\u0000-\u001f]{1,256}$/;
/** A host-chosen input id (`session.compact`), as `run.start`'s: a plain token, not the lane's own `ctxo_…`. */
const HOST_INPUT_ID = /^(?!ctxo_)[A-Za-z0-9][A-Za-z0-9._:-]{0,255}$/;

/**
 * For a config without `modules` (built by hand, as before modules): the registry's built-in
 * modules as a file without their sections makes them (`ModuleHostOptions.defaults`).
 */
function builtinDefaults(registry: ModuleRegistry): ResolvedModule[] | undefined {
  const builtin = registry.modules.filter((m) => m.origin === 'builtin');
  return builtin.length ? resolveModules({}, new ModuleRegistry(builtin), {}, (p) => resolvePath(p)) : undefined;
}

/** An agent's (or a preset's) RunSpec over its instance's defaults (without the profile). */
function agentRun(agent: Pick<AgentConfig, 'model' | 'effort'>, inst: HarnessInstance): Omit<RunSpec, 'profile'> {
  const effort = agent.effort ?? inst.run.effort;
  return { harness: inst.name, model: agent.model ?? inst.run.model, ...(effort !== undefined ? { effort } : {}) };
}

/** `daemon_flags` key of the owner's own chat with the deployment (its latest DM route). */
const OWNER_DM_FLAG = 'owner-dm-route';

/**
 * An instance adapter as one agent opens it: the agent's working directory and
 * instructions (`HarnessOpenArgs.instructions`, each adapter applies them its own way)
 * over the instance's. Other adapters (tests) are used as they are.
 */
export function withAgent(a: HarnessAdapter, agent: AgentConfig, cwd: string | undefined): HarnessAdapter {
  if (!(a instanceof InstanceHarness)) return a;
  return new InstanceHarness({ ...a.instance, ...(cwd !== undefined ? { cwd } : {}) }, a.inner, a.env, agent.instructions ?? a.instructions, a.profilesInOpen, a.launch, a.dataDir);
}

/** What the outbox takes when a delivery starts (`OutboxOptions.atSend`), kept in its in-flight mark (JSON data). */
interface SendTime {
  /** The sending turn's provenance (`OutboundRecord.provenance`). */
  provenance?: OutboundRecord['provenance'];
  /** The external MCP client that sends it (`OutboundRecord.external`). */
  external?: ExternalSender;
  /** The backend whose key made the delivery (`OutboundRecord.backend`). */
  backend?: string;
}

/** Per-session adapters of a launched session (`Gateway.launchAdapters`). */
interface LaunchAdapters {
  adapter(name: string): HarnessAdapter;
  /** Some adapter runs on a process of its own with the session's env (`HarnessAdapter.ownProcess`). */
  owns(): boolean;
  dispose(): Promise<void>;
}

/**
 * An adapter as one launched session opens it: in `cwd` (when given) with `env`
 * over the child's environment (`HarnessOpenArgs.env`). Other adapters (tests)
 * get the env through their open args; their cwd is the lane's.
 */
export function withLaunch(a: HarnessAdapter, cwd: string | undefined, env: Record<string, string> | undefined): HarnessAdapter {
  if (a instanceof InstanceHarness) return new InstanceHarness({ ...a.instance, ...(cwd !== undefined ? { cwd } : {}) }, a.inner, env, a.instructions, a.profilesInOpen, a.launch, a.dataDir);
  return env ? new LaunchEnvHarness(a, env) : a;
}

/**
 * An adapter with authoritative per-session instructions appended to the agent's own instructions
 * (`HarnessOpenArgs.instructions`), isolated to this session and never mutating shared config.
 */
function withExtraInstructions(a: HarnessAdapter, extra: string): HarnessAdapter {
  if (a instanceof InstanceHarness) {
    const combined = a.instructions ? `${a.instructions}\n\n${extra}` : extra;
    return new InstanceHarness(a.instance, a.inner, a.env, combined, a.profilesInOpen, a.launch, a.dataDir);
  }
  return new ExtraInstructionsHarness(a, extra);
}

function withDisallowedTools(a: HarnessAdapter, disallowed: readonly string[]): HarnessAdapter {
  return new DisallowedToolsHarness(a, disallowed);
}

function withIsolatedPosture(a: HarnessAdapter): HarnessAdapter {
  return new IsolatedPostureHarness(a);
}

/** Why a launched session's env cannot reach the instance `name`'s adapter (`HarnessAdapter.sessionEnv`), if it cannot. */
function sessionEnvRefused(name: string, how: SessionEnvSupport | undefined): string | undefined {
  return typeof how === 'object' ? `harness instance ${name} is ${how.refused}` : undefined;
}

/** An adapter whose terminal UI takes sessions over (`attach: 'takeover'`), with its `takeover`. */
type TakingOver = HarnessAdapter & Required<Pick<HarnessAdapter, 'takeover'>>;

/** The static declarations the run-config commands, `/status` and `session.compact` read (`Gateway.runDeclarations`). */
const RUN_DECLARATIONS = ['displayName', 'compact', 'modes', 'ownerProfileSwitch'] as const;
type RunDeclarations = Pick<HarnessDeclarations, (typeof RUN_DECLARATIONS)[number]>;

/**
 * The same adapter under another object identity (feature `session.config`, PL-4): every member reads
 * through to `a` (methods bound to it), so the id, caps and declarations are `a`'s; a lane holding the
 * other object closes its binding and opens this one (`LaneOptions.harnessFor`), resuming the same
 * native session (`resumeFor` keys on the id).
 */
function sameAdapter(a: HarnessAdapter): HarnessAdapter {
  return new Proxy(a, {
    get(target, prop) {
      const v = Reflect.get(target, prop, target) as unknown;
      return typeof v === 'function' ? (v as (...args: unknown[]) => unknown).bind(target) : v;
    },
  });
}

/** A gateway wrapper over the kind's adapter (`inner`): what that adapter declares statically reads through. */
abstract class WrappedHarness {
  abstract readonly inner: HarnessAdapter;

  get adopts(): boolean {
    return this.inner.adopts === true;
  }

  get displayName(): string | undefined {
    return this.inner.displayName;
  }

  get compact(): { readonly command: string } | undefined {
    return this.inner.compact;
  }

  get modes(): readonly 'plan'[] | undefined {
    return this.inner.modes;
  }

  get ownerProfileSwitch(): boolean {
    return this.inner.ownerProfileSwitch === true;
  }

  get ephemeralOpen(): boolean {
    return this.inner.ephemeralOpen === true;
  }

  get sessionEnv(): SessionEnvSupport | undefined {
    return this.inner.sessionEnv;
  }

  get attach(): 'join' | 'takeover' | undefined {
    return this.inner.attach;
  }

  /** A wrapper dispatches as what it wraps (`HarnessAdapter.dispatch`): the lane reads it to write `turn.started` with the dispatch. */
  get dispatch(): 'durable' | undefined {
    return this.inner.dispatch;
  }

  /** The away gate reads through (`HarnessAdapter.availability`). */
  get availability(): HarnessAvailability | undefined {
    return this.inner.availability;
  }

  get keepsQueue(): boolean {
    return this.inner.keepsQueue === true;
  }
}

class LaunchEnvHarness extends WrappedHarness implements HarnessAdapter {
  readonly id: string;
  /** The kind's takeover (`HarnessAdapter.takeover`), present only when its adapter has one. */
  readonly takeover?: (a: HarnessTakeoverArgs) => Promise<HarnessTakeover>;
  constructor(
    readonly inner: HarnessAdapter,
    private readonly env: Record<string, string>,
  ) {
    super();
    this.id = inner.id;
    if (typeof inner.takeover === 'function') this.takeover = (a) => inner.takeover!(a);
  }

  probe(): Promise<{ version: string; caps: HarnessCaps }> {
    return this.inner.probe();
  }

  nativeClient(nativeId: string): NativeClient | undefined {
    return this.inner.nativeClient?.(nativeId);
  }

  open(args: HarnessOpenArgs): Promise<HarnessSession> {
    return this.inner.open({ ...args, env: { ...args.env, ...this.env } });
  }
}

/**
 * A catalog name's process settings for a harness that takes them per open (`modelLaunch: 'open'`,
 * feature `models`; PL-2): each open gets the resolved `env` (over the instance's and the session's
 * launch env: it is the innermost wrapper, so no outer layer overrides a resolved variable, PL-8),
 * the variables to remove after every layer (`unsetEnv`) and the allowlisted arguments
 * (`launchArgs`). Never logged.
 */
class ModelLaunchHarness extends WrappedHarness implements HarnessAdapter {
  readonly id: string;
  constructor(
    readonly inner: HarnessAdapter,
    private readonly settings: ModelProcessSettings,
  ) {
    super();
    this.id = inner.id;
  }

  probe(): Promise<{ version: string; caps: HarnessCaps }> {
    return this.inner.probe();
  }

  nativeClient(nativeId: string): NativeClient | undefined {
    return this.inner.nativeClient?.(nativeId);
  }

  open(args: HarnessOpenArgs): Promise<HarnessSession> {
    const s = this.settings;
    return this.inner.open({
      ...args,
      ...(Object.keys(s.env).length ? { env: { ...args.env, ...s.env } } : {}),
      ...(s.unset.length ? { unsetEnv: [...(args.unsetEnv ?? []), ...s.unset] } : {}),
      ...(s.launchArgs.length ? { launchArgs: [...(args.launchArgs ?? []), ...s.launchArgs] } : {}),
    });
  }
}

/**
 * The kind's adapter under the gateway's wrappers (an instance's, a launched session's env) and a
 * module descriptor's declarations (`declaredInner`): the object a factory or `create` returned.
 */
class ExtraInstructionsHarness extends WrappedHarness implements HarnessAdapter {
  readonly id: string;
  readonly takeover?: (a: HarnessTakeoverArgs) => Promise<HarnessTakeover>;
  constructor(
    readonly inner: HarnessAdapter,
    private readonly extra: string,
  ) {
    super();
    this.id = inner.id;
    if (typeof inner.takeover === 'function') this.takeover = (a) => inner.takeover!(a);
  }

  probe(): Promise<{ version: string; caps: HarnessCaps }> {
    return this.inner.probe();
  }

  nativeClient(nativeId: string): NativeClient | undefined {
    return this.inner.nativeClient?.(nativeId);
  }

  open(args: HarnessOpenArgs): Promise<HarnessSession> {
    const instructions = args.instructions ? `${args.instructions}\n\n${this.extra}` : this.extra;
    return this.inner.open({ ...args, instructions });
  }
}

class DisallowedToolsHarness extends WrappedHarness implements HarnessAdapter {
  readonly id: string;
  readonly takeover?: (a: HarnessTakeoverArgs) => Promise<HarnessTakeover>;
  constructor(
    readonly inner: HarnessAdapter,
    private readonly disallowed: readonly string[],
  ) {
    super();
    this.id = inner.id;
    if (typeof inner.takeover === 'function') this.takeover = (a) => inner.takeover!(a);
  }

  probe(): Promise<{ version: string; caps: HarnessCaps }> {
    return this.inner.probe();
  }

  nativeClient(nativeId: string): NativeClient | undefined {
    return this.inner.nativeClient?.(nativeId);
  }

  open(args: HarnessOpenArgs): Promise<HarnessSession> {
    const merged = [...new Set([...(args.disallowedTools ?? []), ...this.disallowed])];
    return this.inner.open({ ...args, disallowedTools: merged });
  }
}

class IsolatedPostureHarness extends WrappedHarness implements HarnessAdapter {
  readonly id: string;
  readonly takeover?: (a: HarnessTakeoverArgs) => Promise<HarnessTakeover>;
  constructor(readonly inner: HarnessAdapter) {
    super();
    this.id = inner.id;
    if (typeof inner.takeover === 'function') this.takeover = (a) => inner.takeover!(a);
  }

  probe(): Promise<{ version: string; caps: HarnessCaps }> {
    return this.inner.probe();
  }

  nativeClient(nativeId: string): NativeClient | undefined {
    return this.inner.nativeClient?.(nativeId);
  }

  open(args: HarnessOpenArgs): Promise<HarnessSession> {
    return this.inner.open({ ...args, isolatedPosture: true });
  }
}

/** The refusals of a model name where it would run (feature `models`): said as they come, with their detail. */
const MODEL_REFUSALS = new Set(['model_unknown', 'model_unavailable', 'model_source_failed', 'model_source_invalid']);

/**
 * Per-harness model-id normalization for catalog context-window matching (SI-8):
 * - `agy`: strips ONE trailing reasoning-effort suffix (`-low`, `-medium`, `-high`, `-xhigh`, `-max`)
 *   defined by `agy` itself (`agy --help` `--effort`), which does not alter the model's context window.
 * - `claude-code`, `codex`, and other harnesses: exact match only (never strips `[1m]`/`[200k]` markers,
 *   which change the context window itself and are parsed directly by `parseModelContextWindow`).
 */
const AGY_EFFORT_SUFFIX = /-(?:low|medium|high|xhigh|max)$/i;

function normalizeHarnessModelId(kind: string, id: string): string | undefined {
  if (kind === 'agy') {
    const stripped = id.replace(AGY_EFFORT_SUFFIX, '');
    return stripped.length > 0 ? stripped : undefined;
  }
  return undefined;
}

/**
 * Match a session's model against a machine's catalog entries to recover an unambiguous `contextWindow`.
 * Includes `ready: false` entries (`ready` is about launching, not model window metadata).
 * Matches exact id first, then per-harness documented suffix normalization (`agy` effort level only),
 * and never guesses when two matching entries disagree on window size (SI-8).
 */
function lookupCatalogContextWindow(
  entries: readonly CatalogEntry[],
  q: { kind?: string; modelId?: string; catalogName?: string },
): number | undefined {
  const valid = (n: unknown): number | undefined =>
    typeof n === 'number' && Number.isInteger(n) && n >= 1 ? n : undefined;
  const unique = (matches: readonly CatalogEntry[]): number | undefined => {
    const wins = new Set(matches.map((e) => valid(e.contextWindow)).filter((w): w is number => w !== undefined));
    return wins.size === 1 ? [...wins][0] : undefined;
  };
  if (q.catalogName !== undefined) {
    const exact = entries.filter((e) => e.name === q.catalogName && (q.kind === undefined || e.harness === q.kind));
    if (exact.length > 0) return unique(exact);
  }
  if (q.modelId !== undefined) {
    const matchesModel = (e: CatalogEntry) => e.model === q.modelId || e.name === q.modelId;
    if (q.kind !== undefined) {
      const sameKindExact = entries.filter((e) => e.harness === q.kind && matchesModel(e));
      if (sameKindExact.length > 0) return unique(sameKindExact);
      const wantNorm = normalizeHarnessModelId(q.kind, q.modelId);
      if (wantNorm !== undefined) {
        const sameKindNorm = entries.filter((e) => {
          if (e.harness !== q.kind) return false;
          const entryId = e.model || e.name;
          return normalizeHarnessModelId(q.kind!, entryId) === wantNorm;
        });
        if (sameKindNorm.length > 0) return unique(sameKindNorm);
      }
    }
    const anyKind = entries.filter(matchesModel);
    return unique(anyKind);
  }
  return undefined;
}

/** A `models.list` answer's entries, when they have the shape of a catalog list (names, kinds): an executor checked them already. */
function checkCatalogShape(raw: unknown): CatalogEntry[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  return raw.every((e) => {
    if (!e || typeof e !== 'object') return false;
    const rec = e as { name?: unknown; harness?: unknown; contextWindow?: unknown };
    if (typeof rec.name !== 'string' || typeof rec.harness !== 'string') return false;
    if (rec.contextWindow !== undefined && (typeof rec.contextWindow !== 'number' || !Number.isInteger(rec.contextWindow) || rec.contextWindow < 1)) return false;
    return true;
  })
    ? (raw as CatalogEntry[])
    : undefined;
}

/** What `Gateway.sessionRead` read of a target: its turns, the target as resolved, the source and the header's facts; or a refusal (`RefReason` as the code). */
type TurnsRead =
  | { ok: true; turns: BriefTurn[]; target: RefTarget; source: 'log' | 'transcript'; header: Omit<BriefHeader, 'ref' | 'source' | 'mode'> }
  | { ok: false; code: string; message: string; detail?: Record<string, unknown> };

function innerAdapter(a: HarnessAdapter): HarnessAdapter {
  return a instanceof InstanceHarness ||
    a instanceof LaunchEnvHarness ||
    a instanceof ModelLaunchHarness ||
    a instanceof ExtraInstructionsHarness ||
    a instanceof DisallowedToolsHarness ||
    a instanceof IsolatedPostureHarness
    ? innerAdapter(a.inner)
    : declaredInner(a);
}

/**
 * Feature `session.create.settings`: a secret of a session's `run.env`, read from the secret store of
 * this machine (`<dataDir>/secrets`, as `aio secret set` writes it); undefined when it has none of that name.
 */
function secretReader(dataDir: string | undefined): (name: string) => string | undefined {
  return (name) => {
    try {
      return new SecretStore(resolveSecretsDir({ fallbackDir: dataDir ? join(dataDir, 'secrets') : undefined })).get(name);
    } catch {
      return undefined;
    }
  };
}

/**
 * One deployment harness instance: the kind's adapter launched with the
 * instance's environment and config dirs, under the instance name, opening its
 * sessions in the instance's cwd with its options.
 */
export class InstanceHarness extends WrappedHarness implements HarnessAdapter {
  readonly id: string;
  /**
   * Every open's `options.profiles` is the instance's `profiles` (`HarnessModule.profilesInOpen`):
   * a module instance's, and a registered kind's that takes them there (Claude Code). Default: a
   * module instance's only (`@agents-io/daemon`'s: also what the built-in registry says of its kind).
   */
  readonly profilesInOpen: boolean;
  constructor(
    readonly instance: HarnessInstance,
    readonly inner: HarnessAdapter,
    /** A launched session's env (decision 7), over the child's environment at open. */
    readonly env?: Record<string, string>,
    /** The agent's instructions (`HarnessOpenArgs.instructions`), unless an open gives its own. */
    readonly instructions?: string,
    profilesInOpen?: boolean,
    /** Launch material (PL-12), applied innermost: after every instruction layer, on the arguments the kind's adapter gets. */
    readonly launch?: InProcessLaunch,
    /** Data directory used to default `<dataDir>/secrets` for `credentials.storeDir`. */
    readonly dataDir?: string,
  ) {
    super();
    this.id = instance.name;
    this.profilesInOpen = profilesInOpen ?? instance.kind === 'module';
  }

  /** The same instance with launch material (the gateway's, when its config has the section). */
  withLaunch(launch: InProcessLaunch): InstanceHarness {
    return new InstanceHarness(this.instance, this.inner, this.env, this.instructions, this.profilesInOpen, launch, this.dataDir);
  }

  // Read through when asked: an adapter that learns them from its harness (`HarnessModule.probeAtStart`, a bridge) has them only after its first probe.

  /** The kind's lifecycle calls, present only when its adapter has them (the gateway reads their presence). */
  get detach(): (() => Promise<void>) | undefined {
    const inner = this.inner;
    return typeof inner.detach === 'function' ? () => inner.detach!() : undefined;
  }

  get dispose(): (() => Promise<void>) | undefined {
    const inner = this.inner;
    return typeof inner.dispose === 'function' ? () => inner.dispose!() : undefined;
  }

  /** The same instance on the kind's adapter's own process (`HarnessAdapter.ownProcess`), present only when it has one. */
  get ownProcess(): ((o: { env: Record<string, string>; cwd?: string }) => InstanceHarness) | undefined {
    const inner = this.inner;
    return typeof inner.ownProcess === 'function' ? (o) => new InstanceHarness(this.instance, inner.ownProcess!(o), undefined, this.instructions, this.profilesInOpen, this.launch, this.dataDir) : undefined;
  }

  /** The kind's takeover by its terminal UI (`HarnessAdapter.takeover`), present only when its adapter has one. */
  get takeover(): ((a: HarnessTakeoverArgs) => Promise<HarnessTakeover>) | undefined {
    const inner = this.inner;
    return typeof inner.takeover === 'function' ? (a) => inner.takeover!(a) : undefined;
  }

  probe(): Promise<{ version: string; caps: HarnessCaps }> {
    return this.inner.probe();
  }

  nativeClient(nativeId: string): NativeClient | undefined {
    return this.inner.nativeClient?.(nativeId);
  }

  async open(args: HarnessOpenArgs): Promise<HarnessSession> {
    const i = this.instance;
    const options = this.profilesInOpen ? { ...i.options, profiles: i.profiles } : i.options;
    // A module harness runs in the daemon's process: the instance's env reaches it through the open args.
    const instEnv = i.kind === 'module' ? definedEnv(i.env) : undefined;
    const env = instEnv || this.env ? { ...instEnv, ...args.env, ...this.env } : undefined;
    const instructions = args.instructions ?? this.instructions;
    // Transitional: a module harness also gets them as `options.developerInstructions`, as before `instructions` existed.
    const legacy = i.kind === 'module' && instructions !== undefined ? { developerInstructions: instructions } : {};
    const opened: HarnessOpenArgs = {
      ...args,
      ...(i.cwd ? { cwd: i.cwd } : {}),
      options: { ...options, ...legacy, ...args.options },
      ...(env ? { env } : {}),
      ...(instructions !== undefined ? { instructions } : {}),
      // Feature `session.create.settings`: a `{secret}` variable is read from this machine's secret store (`aio secret set`).
      ...(args.run.env && Object.values(args.run.env).some((v) => typeof v !== 'string') ? { secret: secretReader(this.dataDir) } : {}),
    };
    if (!i.credentials) {
      return this.launch ? this.openWithLaunch(opened, this.launch) : this.inner.open(opened);
    }

    const refused = sessionEnvRefused(i.name, this.inner.sessionEnv);
    if (refused) {
      throw Object.assign(new Error(`launch_unsupported: ${refused}; cannot enable credential proxy`), { code: 'launch_unsupported' });
    }

    let launchArgs = opened;
    let launchEvents: readonly HarnessEvent[] | undefined;
    if (this.launch) {
      const prepared = await this.prepareWithLaunch(opened, this.launch);
      launchArgs = prepared.args;
      launchEvents = prepared.prepend;
    }

    const storeDir = resolveSecretsDir({
      dir: i.credentials.storeDir,
      fallbackDir: this.dataDir ? join(this.dataDir, 'secrets') : undefined,
    });
    const proxy = new CredentialProxy({
      config: { ...i.credentials, storeDir },
      store: new SecretStore(storeDir),
    });
    await proxy.start();

    let ownAdapter: HarnessAdapter | undefined;
    try {
      const proxyEnv = proxy.env();
      const proxyKeys = new Set(Object.keys(proxyEnv));
      const filteredUnset = launchArgs.unsetEnv?.filter((k) => !proxyKeys.has(k));
      let preparedArgs: HarnessOpenArgs = {
        ...launchArgs,
        env: { ...(launchArgs.env ?? {}), ...proxyEnv },
      };
      if (filteredUnset?.length) preparedArgs.unsetEnv = filteredUnset;
      else delete preparedArgs.unsetEnv;

      let targetAdapter: HarnessAdapter = this.inner;
      if (this.inner.sessionEnv === 'own-process') {
        if (typeof this.inner.ownProcess !== 'function') {
          throw Object.assign(new Error(`harness instance ${i.name} declares sessionEnv: 'own-process' without ownProcess()`), {
            code: 'launch_unsupported',
          });
        }
        ownAdapter = this.inner.ownProcess({
          env: preparedArgs.env ?? {},
          ...(preparedArgs.cwd ? { cwd: preparedArgs.cwd } : {}),
          ...(preparedArgs.unsetEnv?.length ? { unsetEnv: preparedArgs.unsetEnv } : {}),
          ...(preparedArgs.launchArgs?.length ? { launchArgs: preparedArgs.launchArgs } : {}),
        });
        targetAdapter = ownAdapter;
        const { env: _dropEnv, unsetEnv: _dropUnset, launchArgs: _dropLaunchArgs, ...strippedArgs } = preparedArgs;
        preparedArgs = strippedArgs;
      }

      const rawSession = await targetAdapter.open(preparedArgs);
      const session = launchEvents ? sessionWithEvents(rawSession, launchEvents) : rawSession;
      return wrapSessionWithCredProxy(session, proxy, {
        ...(ownAdapter ? { ownAdapter } : {}),
        ...(args.run?.profile !== undefined ? { defaultProfile: args.run.profile } : {}),
      });
    } catch (err) {
      await ownAdapter?.dispose?.().catch(() => undefined);
      await proxy.close().catch(() => undefined);
      throw err;
    }
  }

  /**
   * An open with this machine's launch material (PL-12): asked, applied after every instruction layer
   * (`prepareLaunch`: not for the isolated posture or an ephemeral turn), the outcome written first in
   * the session's stream (through the lane, like the harness's own events), with one notice per
   * reason when skipped; `onFail: "refuse"` throws `launch_material_failed` and opens nothing.
   */
  private async prepareWithLaunch(args: HarnessOpenArgs, launch: InProcessLaunch): Promise<{ args: HarnessOpenArgs; prepend?: readonly HarnessEvent[] }> {
    const r = await prepareLaunch(launch.source, args, { kind: this.instance.kind, support: launch.support, hosting: 'headless', ephemeral: args.options?.ephemeral === true });
    if (!r.ok) {
      launch.log('warn', `${args.sessionKey}: launch material refused the open of ${this.instance.name}: ${r.error.detail.reason}`);
      throw Object.assign(new Error(r.error.message), { code: r.error.code, detail: r.error.detail });
    }
    const o = r.outcome;
    if (!o) return { args: r.args };
    let notice = false;
    if (o.state === 'applied') launch.noticed.delete(args.sessionKey);
    else if (launch.noticed.get(args.sessionKey) !== o.reason) {
      launch.noticed.set(args.sessionKey, o.reason ?? 'invalid');
      // Kept across a session's rebuilds (that is what makes it once per reason), so never cleared at its end: bounded instead.
      if (launch.noticed.size > LAUNCH_NOTICED_MAX) launch.noticed.delete(launch.noticed.keys().next().value!);
      launch.log('warn', `${args.sessionKey}: launch material skipped (${o.reason})`);
      notice = true;
    }
    return { args: r.args, prepend: launchMaterialEvents(o, notice) };
  }

  private async openWithLaunch(args: HarnessOpenArgs, launch: InProcessLaunch): Promise<HarnessSession> {
    const prepared = await this.prepareWithLaunch(args, launch);
    const s = await this.inner.open(prepared.args);
    return prepared.prepend ? sessionWithEvents(s, prepared.prepend) : s;
  }
}

/** At most this many sessions remembered for launch material's one notice per reason (the oldest forgotten first: at worst one more notice). */
const LAUNCH_NOTICED_MAX = 1024;

/** The daemon's launch material for its in-process sessions (PL-12), shared by an instance's adapters. */
export interface InProcessLaunch {
  source: LaunchMaterialSource;
  /** How the instance's kind takes it (its module's `launchMaterial`). */
  support: LaunchMaterialSupport;
  /** Per session: the reason of its last notice (one per reason until it applies again; at most `LAUNCH_NOTICED_MAX`, oldest dropped). */
  noticed: Map<string, string>;
  log: (level: 'debug' | 'info' | 'warn' | 'error' | 'fatal', msg: string) => void;
}

/**
 * The adapter for one instance of a registered kind, built by the kind's module (`HarnessModule.create`;
 * default registry: none; `@agents-io/daemon`'s: the built-in kinds). Environment values go to the child process only, never
 * logged. `blobs` is the store media inputs point at: the adapter resolves them itself. `log` and
 * `harness` are what the adapter gets as `HarnessFactoryInit` (outside a gateway: no log, no other instances).
 */
export function buildHarness(
  i: HarnessInstance,
  blobs?: BlobAccess,
  o: { registry?: HarnessRegistry; log?: HarnessFactoryInit['log']; harness?: HarnessFactoryInit['harness']; kernel?: HarnessKernel; sessionFiles?: string; dataDir?: string } = {},
): InstanceHarness {
  if (i.unavailable) throw new Error(`harness instance ${i.name} is unavailable: ${i.unavailable}`);
  if (i.kind === 'module') throw new Error(`harness instance ${i.name} is a module harness; the gateway loads it at start`);
  const registry = o.registry ?? NO_REGISTRIES.harnessRegistry;
  const kind = registry.get(i.kind);
  if (!kind) throw new Error(`harness instance ${i.name}: harness kind ${JSON.stringify(i.kind)} is not registered (registered: ${registry.kinds.join(', ')})`);
  const adapter = kind.create({
    name: i.name,
    config: undefined,
    log: o.log ?? (() => {}),
    harness:
      o.harness ??
      ((name) => {
        throw new Error(`harness instance ${i.name}: no instance ${JSON.stringify(name)} outside a gateway`);
      }),
    ...(blobs ? { blobs } : {}),
    ...(o.sessionFiles !== undefined ? { sessionFiles: o.sessionFiles } : {}),
    launch: i.launch,
    env: i.env,
    profiles: i.profiles,
    // Only a kind that declares it gets the host's records (`HarnessModule.needsKernel`).
    ...(kind.needsKernel === true && o.kernel ? { kernel: o.kernel } : {}),
  });
  return new InstanceHarness(i, adapter, undefined, undefined, kind.profilesInOpen === true, undefined, o.dataDir);
}

/** The variables an env map sets (`undefined` removes one from a child's env; in-process there is nothing to remove). */
function definedEnv(env: Record<string, string | undefined>): Record<string, string> | undefined {
  const out = Object.fromEntries(Object.entries(env).filter((e): e is [string, string] => e[1] !== undefined));
  return Object.keys(out).length ? out : undefined;
}

/** `store` as `BlobAccess` and nothing more: no writes, and each method works detached from the object. */
function readOnlyBlobs(store: BlobAccess): BlobAccess {
  return Object.freeze({ stat: (ref: string) => store.stat(ref), get: (ref: string) => store.get(ref) });
}

/** What a live's voice is told when the agent gives no instructions (decision 11). */
const DEFAULT_LIVE_INSTRUCTIONS =
  'You take part by voice in a live session (a meeting or a call) as this deployment\'s assistant. Speak briefly and naturally, in the language people use. Stay quiet unless someone addresses you. For anything that needs facts, files, tools or actions, delegate it, then report the result accurately, without adding details.';

/** A channel built but not started yet. */
type BuiltChannel = {
  adapter: ChannelAdapter;
  account: string;
  owner: ChannelOwner;
  defaultEvidence: DefaultEvidence;
  tier?: Tier;
  config?: unknown;
  close?: () => Promise<void>;
  /** `ChannelModule.create`'s `idKnown`: absent, it is. */
  idKnown?: () => boolean;
  source?: ResolvedChannel;
  bind?: (e: RunningChannel) => void;
};

/** Its channel id is settled: anything but a bridge without `id` whose peer has not said hello yet (`BuiltChannel.idKnown`). */
const idKnown = (b: { idKnown?: () => boolean }): boolean => b.idKnown?.() ?? true;

/** A resolved channel entry for its type's `create`: a copy whose host keys (`evidence`, `ack`, …) are its own, so the module cannot change the entry's. */
function hostKeysCopied(cfg: ResolvedChannel): ResolvedChannel {
  return {
    ...cfg,
    ...(Array.isArray(cfg.evidence) ? { evidence: [...cfg.evidence] } : {}),
    ...(cfg.ack !== null && typeof cfg.ack === 'object' ? { ack: { ...cfg.ack } } : {}),
  };
}

/** What is wrong with a value `ChannelModule.create` returned, described: not a `BuiltChannel` with a `ChannelAdapter`; none when it is one. */
function badBuiltChannel(v: unknown): string | undefined {
  if (typeof v !== 'object' || v === null) return 'value (an object with an adapter)';
  const b = v as Partial<Record<string, unknown>>;
  const adapter = badChannelAdapter(b.adapter);
  if (adapter) return `adapter.${adapter}`;
  const method = (['close', 'idKnown'] as const).find((k) => b[k] !== undefined && typeof b[k] !== 'function');
  return method ? `${method} (a function when present)` : undefined;
}

/** A message with this machine's home shown as `~` wherever it names a path in it. */
function homeShortened(message: string, home: string = homedir()): string {
  const h = home.endsWith('/') ? home.slice(0, -1) : home;
  if (!h) return message;
  return message.replace(new RegExp(`${h.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?=/|$|[\\s'"\`:,)])`, 'g'), '~');
}

const MAX_RENAME_TITLE = 200;

/**
 * Clean a `session.rename` title (SI-2): collapse newlines/tabs to a single space, strip C0/DEL/C1
 * control characters and Unicode bidi controls/overrides, trim ends, and require 1..200 UTF-16 code
 * units. Returns an error detail (`reason: 'empty' | 'too_long'`) when rejected.
 */
function cleanRenameTitle(raw: string): { ok: true; title: string } | { ok: false; message: string; detail: Record<string, unknown> } {
  const cleaned = raw
    .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '\uFFFD')
    .replace(/[\r\n\t\u2028\u2029]+/g, ' ')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001F\u007F-\u009F\u061C\u200E\u200F\u202A-\u202E\u2066-\u2069]/g, '')
    .trim();
  if (!cleaned.length) return { ok: false, message: 'title is empty after removing control characters', detail: { reason: 'empty', max: MAX_RENAME_TITLE } };
  if (cleaned.length > MAX_RENAME_TITLE) return { ok: false, message: `title is too long (${cleaned.length} > ${MAX_RENAME_TITLE})`, detail: { reason: 'too_long', max: MAX_RENAME_TITLE } };
  return { ok: true, title: cleaned };
}

/** Compare two `session.started` payloads ignoring `restart`, `nativeStartedAt`, `at`, `by`, and `synthesized`. */
function startedBodyDiffers(prev: IndexedStart, next: Omit<BodyOf<'session.started'>, 't'>): boolean {
  const skipVersion = prev.versionFrom === 'reported' && next.versionFrom === 'probe';
  const norm = (x: Record<string, unknown>) => {
    const out: Record<string, unknown> = {};
    for (const k of Object.keys(x).sort()) {
      if (k === 'restart' || k === 'nativeStartedAt' || k === 'at' || k === 'by' || k === 'synthesized') continue;
      if (skipVersion && (k === 'version' || k === 'versionFrom')) continue;
      if (x[k] !== undefined) out[k] = x[k];
    }
    return JSON.stringify(out);
  };
  return norm(prev as Record<string, unknown>) !== norm(next as Record<string, unknown>);
}

/** Reduce a recorded principal string to its `LaunchRecord.by` kind (`owner`, `host`, `agent`, `external`, `person`, `unknown`). */
function principalKind(by: string | undefined, owners: readonly string[], observed: boolean): string {
  if (observed) return 'person';
  if (!by) return 'unknown';
  if (by === 'me' || by === 'local' || owners.includes(by)) return 'owner';
  if (by.startsWith('host:')) return 'host';
  if (by.startsWith('agent:')) return 'agent';
  if (by.startsWith('external:')) return 'external';
  return 'holder';
}

/** Infer `hosting` for a never-hosted native session from its live flag and `client` (`entrypoint`/`source`). */
function inferNativeHosting(live: boolean, _kind: string, client: string | undefined): { hosting: 'headless' | 'pane' | 'terminal' | 'unknown'; basis: InfoBasis } {
  if (live) return { hosting: 'terminal', basis: 'recorded' };
  if (client) {
    if (client === 'cli' || client.endsWith('/cli')) return { hosting: 'terminal', basis: 'inferred' };
    if (client.startsWith('sdk-') || client === 'exec' || client.endsWith('/exec') || client === 'app-server') {
      return { hosting: 'headless', basis: 'inferred' };
    }
  }
  return { hosting: 'unknown', basis: 'unknown' };
}

/** Build a `LaunchRecord` for a hosted session from its index origin, placement, and optional on-demand native metadata. */
function buildHostedLaunchRecord(args: {
  row: IndexRow | undefined;
  placement: Placement | undefined;
  place: { pane?: { label?: string } } | undefined;
  launchEnvKeys: string[];
  nativeMeta: NativePast | undefined;
  pastInfoNotYet: boolean;
  owners: readonly string[];
  cwdFallback: string | undefined;
}): LaunchRecord {
  const { row, placement, place, launchEnvKeys, nativeMeta, pastInfoNotYet, owners, cwdFallback } = args;
  const o = row?.origin;
  const synthesized = !o || o.synthesized === true;
  const observed = o?.adopted === true || placement?.observed === true || (placement === undefined && row?.observe !== undefined && row.observe.origin !== 'pane' && row.agent === undefined && place === undefined);
  const basis: Record<string, InfoBasis> = {};
  const notYetOrUnknown: InfoBasis = pastInfoNotYet ? 'not_yet' : 'unknown';

  const at: number | 'unknown' = o?.at ?? row?.createdAt ?? 'unknown';
  basis.at = o?.at !== undefined ? 'recorded' : row?.createdAt !== undefined ? 'recorded' : 'unknown';

  const by = principalKind(o?.by, owners, observed);
  basis.by = observed ? 'recorded' : o?.by ? 'recorded' : 'unknown';

  const machine = o?.machine ?? placement?.machine ?? row?.machine ?? LOCAL_MACHINE;
  basis.machine = 'recorded';

  const rawCwd = o?.cwd ?? placement?.cwd ?? row?.cwd ?? cwdFallback ?? nativeMeta?.cwd;
  const cwd = rawCwd ? shortenHome(rawCwd) : 'unknown';
  basis.cwd = o?.cwd || placement?.cwd || row?.cwd || cwdFallback ? 'recorded' : nativeMeta?.cwd ? 'transcript' : 'unknown';

  const kind = o?.kind ?? placement?.harness?.kind ?? row?.kind ?? nativeMeta?.kind ?? 'unknown';
  basis['harness.kind'] = o?.kind || placement?.harness?.kind || row?.kind ? 'recorded' : nativeMeta?.kind ? 'transcript' : 'unknown';

  let version = o?.version;
  let versionBasis: InfoBasis | undefined = o?.versionFrom ?? (o?.version ? 'recorded' : undefined);
  if (!version && nativeMeta?.version) {
    version = nativeMeta.version;
    versionBasis = 'transcript';
  }
  basis['harness.version'] = version ? (versionBasis ?? 'recorded') : notYetOrUnknown;

  const client = o?.client ?? nativeMeta?.client ?? 'unknown';
  basis['harness.client'] = o?.client ? 'recorded' : nativeMeta?.client ? 'transcript' : notYetOrUnknown;

  let hosting: 'headless' | 'pane' | 'terminal' | 'unknown' = o?.hosting ?? (place?.pane ? 'pane' : placement?.hosting ?? 'unknown');
  if (synthesized && place?.pane && hosting === 'headless') hosting = 'pane';
  basis.hosting = hosting !== 'unknown' ? 'recorded' : 'unknown';

  const adopted: boolean | 'unknown' = o?.adopted !== undefined ? o.adopted : hosting !== 'unknown' ? observed : 'unknown';
  basis.adopted = adopted !== 'unknown' ? 'recorded' : 'unknown';

  const liveTab = o?.tab ?? (observed && placement?.tab ? placement.tab : undefined);
  const tab: LaunchRecord['tab'] = liveTab ? liveTab : hosting !== 'pane' ? 'none' : 'unknown';
  basis.tab = liveTab ? 'recorded' : hosting !== 'pane' ? 'recorded' : notYetOrUnknown;

  let modelId = o?.model;
  let modelBasis: InfoBasis | undefined = o?.modelFrom ?? (o?.model ? 'recorded' : undefined);
  if (!modelId && nativeMeta?.model) {
    modelId = nativeMeta.model;
    modelBasis = 'transcript';
  }
  basis.modelId = modelId ? (modelBasis ?? 'recorded') : notYetOrUnknown;

  let effort = o?.effort;
  let effortBasis: InfoBasis | undefined = o?.effortFrom ?? (o?.effort ? 'asked' : undefined);
  if (!effort && nativeMeta?.effort) {
    effort = nativeMeta.effort;
    effortBasis = 'transcript';
  }
  basis.effort = effort ? (effortBasis ?? 'asked') : 'unknown';

  const mode = o?.mode ?? (observed ? 'unknown' : 'default');
  basis.mode = o?.mode ? 'asked' : observed ? 'unknown' : 'asked';

  const permissionMode = o?.permissionMode ?? 'unknown';
  basis.permissionMode = o?.permissionMode ? (synthesized ? 'reported' : 'asked') : 'unknown';

  const flags: LaunchRecord['flags'] = observed ? 'unknown' : o?.flags !== undefined ? o.flags : synthesized ? 'unknown' : [];
  basis.flags = observed || (o?.flags === undefined && synthesized) ? 'unknown' : 'recorded';

  const envKeys: LaunchRecord['envKeys'] = observed ? 'unknown' : o?.envKeys !== undefined ? o.envKeys : synthesized ? 'unknown' : launchEnvKeys;
  basis.envKeys = observed || (o?.envKeys === undefined && synthesized) ? 'unknown' : 'recorded';

  const catalog: LaunchRecord['catalog'] = o?.catalog ? o.catalog : o && !synthesized ? 'none' : 'unknown';
  basis.catalog = catalog === 'unknown' ? 'unknown' : 'recorded';

  const lm = o?.launchMaterial ?? (row?.launch?.state === 'applied' && row.launch.rev ? { v: 1, rev: row.launch.rev } : undefined);
  const launchMaterial: LaunchRecord['launchMaterial'] = lm ? lm : observed ? 'none' : o && !synthesized ? 'none' : 'unknown';
  basis.launchMaterial = launchMaterial === 'unknown' ? 'unknown' : 'recorded';

  const startedAt: number | 'unknown' = o?.nativeStartedAt ?? nativeMeta?.createdAt ?? o?.at ?? row?.createdAt ?? 'unknown';
  basis.startedAt = o?.nativeStartedAt !== undefined ? 'reported' : nativeMeta?.createdAt !== undefined ? 'transcript' : startedAt !== 'unknown' ? 'recorded' : 'unknown';

  const lastActiveAt: number | 'unknown' = row?.lastAt ?? nativeMeta?.lastAt ?? 'unknown';
  basis.lastActiveAt = row?.lastAt !== undefined ? 'recorded' : nativeMeta?.lastAt !== undefined ? 'transcript' : 'unknown';

  const instance = o?.instance ?? placement?.harness?.instance;
  const target = o?.target ?? placement?.harness?.target;
  const agent = o?.agent ?? row?.agent;
  const model = o?.modelName ?? placement?.model;
  const modelSource = o?.modelSource ?? placement?.modelSource;
  const profile = o?.profile ?? placement?.profile;

  return {
    at,
    by,
    ...(agent !== undefined ? { agent } : {}),
    machine,
    cwd,
    harness: {
      kind,
      ...(instance !== undefined ? { instance } : {}),
      ...(target !== undefined ? { target } : {}),
      version: version ?? 'unknown',
      client,
    },
    hosting,
    adopted,
    tab,
    ...(model !== undefined ? { model } : {}),
    ...(modelSource !== undefined ? { modelSource } : {}),
    ...(profile !== undefined ? { profile } : {}),
    modelId: modelId ?? 'unknown',
    effort: effort ?? 'unknown',
    mode,
    permissionMode,
    flags,
    envKeys,
    catalog,
    launchMaterial,
    startedAt,
    lastActiveAt,
    basis,
  };
}

/** Build a `LaunchRecord` for a never-hosted native session from `NativePast` (PL-10, OV-8). */
function buildNativeLaunchRecord(machine: string, n: NativePast, live: boolean, liveTab?: Placement['tab']): LaunchRecord {
  const { hosting, basis: hostingBasis } = inferNativeHosting(live, n.kind, n.client);
  const cwd = n.cwd ? shortenHome(n.cwd) : 'unknown';
  const basis: Record<string, InfoBasis> = {
    at: n.createdAt !== undefined ? 'transcript' : 'unknown',
    by: 'unknown',
    machine: 'recorded',
    cwd: n.cwd ? 'transcript' : 'unknown',
    'harness.kind': 'transcript',
    'harness.version': n.version ? 'transcript' : 'unknown',
    'harness.client': n.client ? 'transcript' : 'unknown',
    hosting: hostingBasis,
    adopted: 'recorded',
    tab: liveTab ? 'recorded' : 'recorded',
    modelId: n.model ? 'transcript' : 'unknown',
    effort: n.effort ? 'transcript' : 'unknown',
    mode: 'unknown',
    permissionMode: 'unknown',
    flags: 'unknown',
    envKeys: 'unknown',
    catalog: 'recorded',
    launchMaterial: 'recorded',
    startedAt: n.createdAt !== undefined ? 'transcript' : 'unknown',
    lastActiveAt: 'transcript',
  };
  return {
    at: n.createdAt ?? 'unknown',
    by: 'unknown',
    machine,
    cwd,
    harness: {
      kind: n.kind,
      version: n.version ?? 'unknown',
      client: n.client ?? 'unknown',
    },
    hosting,
    adopted: false,
    tab: liveTab ? { ...liveTab } : 'none',
    modelId: n.model ?? 'unknown',
    effort: n.effort ?? 'unknown',
    mode: 'unknown',
    permissionMode: 'unknown',
    flags: 'unknown',
    envKeys: 'unknown',
    catalog: 'none',
    launchMaterial: 'none',
    startedAt: n.createdAt ?? 'unknown',
    lastActiveAt: n.lastAt,
    basis,
  };
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'] as const;
const pad2 = (n: number) => String(n).padStart(2, '0');

function fmtShortDateTime(ms: number): string {
  const d = new Date(ms);
  return `${d.getDate()} ${MONTHS[d.getMonth()]!} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function fmtShortTime(ms: number): string {
  const d = new Date(ms);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/** `/status` `"Started: …"` line (SI-3, §3.7): never injected into agent context (SI-6). */
function formatStartedLine(row: IndexRow, placement: Placement | undefined): string {
  const o = row.origin!;
  const parts: string[] = [];
  const kind = o.kind ?? placement?.harness?.kind ?? 'unknown';
  const ver = o.version ?? 'unknown';
  parts.push(`${kind} ${ver}`);
  parts.push(`model ${o.model ?? 'unknown'}`);
  parts.push(`effort ${o.effort ?? 'unknown'}${o.effort && o.effortFrom ? ` (${o.effortFrom})` : ''}`);
  if (o.hosting === 'pane') {
    const place = o.tab ? [o.tab.workspaceLabel, o.tab.label].filter(Boolean).join(' › ') : '';
    parts.push(o.tab ? `in a tab (herdr ${o.tab.server}, ${o.tab.id}${place ? `, ${place}` : ''})` : 'in a tab');
  } else if (o.hosting === 'terminal') {
    const place = o.tab ? [o.tab.workspaceLabel, o.tab.label].filter(Boolean).join(' › ') : '';
    parts.push(place ? `in a terminal (${place})` : 'in a terminal');
  } else parts.push('headless');
  const startAt = o.nativeStartedAt ?? o.at ?? row.createdAt;
  if (startAt !== undefined) parts.push(fmtShortDateTime(startAt));
  if (row.lastAt !== undefined) parts.push(`active ${fmtShortTime(row.lastAt)}`);
  const lm = o.launchMaterial ?? (row.launch?.state === 'applied' && row.launch.rev ? { v: 1, rev: row.launch.rev } : undefined);
  if (lm) parts.push(`launch material ${lm.rev}`);
  return `Started: ${parts.join(' · ')}`;
}

function isBackendOrigin(origin: Origin): boolean {
  if ((origin.principal?.labels ?? []).includes('backend')) return true;
  if (typeof origin.principal?.id === 'string' && origin.principal.id.startsWith('backend:')) return true;
  if (typeof origin.via === 'string' && origin.via.startsWith('backend:')) return true;
  return false;
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function agentSessionKeyOf(origin: Origin): string | undefined {
  const pid = origin.principal?.id;
  if (typeof pid === 'string' && pid.startsWith('session:') && pid.length > 'session:'.length) {
    return pid.slice('session:'.length);
  }
  if (typeof origin.via === 'string' && origin.via.startsWith('session:') && origin.via.length > 'session:'.length) {
    return origin.via.slice('session:'.length);
  }
  return undefined;
}

/** Map an internal `Schedule` to a defensively cloned protocol `ScheduleView`. */
function toScheduleView(s: Schedule): ScheduleView {
  return structuredClone({
    id: s.id,
    when: s.when,
    action: s.action,
    ...(s.target !== undefined ? { target: s.target } : {}),
    ...(s.route !== undefined ? { route: s.route } : {}),
    text: s.text,
    ...(s.missed !== undefined ? { missed: s.missed } : {}),
    ...(s.until !== undefined ? { until: s.until } : {}),
    ...(s.note !== undefined ? { note: s.note } : {}),
    ...(s.meta !== undefined ? { meta: s.meta } : {}),
    createdBy: s.createdBy,
    ...(s.module !== undefined ? { module: s.module } : {}),
    createdAt: s.createdAt,
    nextAt: s.nextAt,
    ...(s.lastFiredAt !== undefined ? { lastFiredAt: s.lastFiredAt } : {}),
    ...(s.lastFailure !== undefined ? { lastFailure: s.lastFailure } : {}),
    ...(s.paused !== undefined ? { paused: s.paused } : {}),
    ...(s.pausedAt !== undefined ? { pausedAt: s.pausedAt } : {}),
    ...(s.pauseReason !== undefined ? { pauseReason: s.pauseReason } : {}),
    ...(s.wakeStanding !== undefined ? { wakeStanding: s.wakeStanding } : {}),
  });
}

/** What every `session.read` is refused for its shape alone, whoever reads: a handle and a target, or neither; a turn with a page. */
function readShapeRefusal(q: SessionReadQuery): Outcome | undefined {
  if ((q.ref === undefined) === (q.target === undefined)) return refusal('bad_request', 'give a handle (ref) or a target, one of them');
  if (q.turn !== undefined && (q.before !== undefined || q.limit !== undefined)) return refusal('bad_request', 'turn goes alone: before and limit are for a page');
  return undefined;
}
