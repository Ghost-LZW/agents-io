import { closeSync, existsSync, openSync, readSync, realpathSync, rmSync, statSync } from 'node:fs';
import { join, sep } from 'node:path';
import { SetupError } from './acp-tools.js';
import { isLauncherCommand } from './pane/launch.js';
import { HarnessServer, type HarnessServerRequest } from '@agents-io/harness-jsonl-bridge';
import {
  CredentialProxy,
  EXEC_EPH_LIMITS,
  EXEC_ERRORS,
  EXEC_FEATURES,
  activityControl,
  type ActivityReply,
  WorkspaceCheckpoints,
  type CheckpointAction,
  EXEC_HOST_FEATURES,
  EXEC_LIMITS,
  EXEC_OBSERVED_LEGACY_MAX_ENTRIES,
  EXEC_OBSERVED_LIMITS,
  KeyfileError,
  SecretStore,
  acpInstanceFlavor,
  applyScopeAndSecretsToPatches,
  badPaneStartupPolicy,
  ensurePrivateDir,
  execError,
  filterLaunchFlags,
  normalizeScopedRecordPath,
  paginateDiffEntries,
  paginateDiffFiles,
  parseSessionTokenHostId,
  readPrivateFile,
  resolveSecretsDir,
  type CapturedItemDiff,
  type DiffFilePatch,
  type ExecAck,
  type ExecBye,
  type ExecCmd,
  type ExecEph,
  type ExecError,
  type ExecEv,
  type ExecExecutorFrame,
  type ExecHello,
  type ExecHelloBinding,
  type ExecInventoryEntry,
  type ExecLimitsInfo,
  type ExecObservedFrame,
  type ExecOpenCmd,
  type ExecPaneCloseCmd,
  type ExecPaneLabel,
  type ExecApplyRunCmd,
  type ExecPaneTab,
  type ExecQuery,
  type ExecQueryError,
  type ExecQueryResult,
  type ExecRack,
  type ExecRes,
  type ExecRespondCmd,
  type ExecResume,
  type ExecStartTurnCmd,
  type ExecSteerCmd,
  STEER_RESULTS,
  type SteerResult,
  type ExecUpdateReport,
  type ExecAgentTools,
  type ExecSkillSetReport,
  type ExecWelcome,
  type HarnessDeclares,
  type HarnessEvent,
  type HarnessOpenArgs,
  type ItemDiffSource,
  type ItemDiffUnavailableReason,
  type NativeItemDiffResult,
  type NativeItemFull,
  type SessionItemFullAnswer,
  type SessionItemChildrenAnswer,
  pageItemChildren,
  itemFullPart,
  pageItemFull,
  type SessionDiffFileAnswer,
  type SessionDiffFileEntry,
  type SessionItemDiffAnswer,
  launchMaterialBody,
  launchMaterialNotice,
  LaunchMaterialSource,
  type LaunchMaterialOutcome,
  type ModelSourceError,
  prepareLaunch,
  type ModelSourceResult,
  type ProbeResult,
  type RunSpec,
  sameModelProcess,
  writePrivateFile,
} from '@agents-io/protocol';
import type { ExecutorBlobClient } from './blobs.js';
import type { ExecutorConfig, Instance } from './config.js';
import { randomId } from './ids.js';
import { eventBytes, isOpen, Journal, tabKey, type BindingState, type CloseRecord, type EvRecord, type EventClass, type HandPaneRecord, type JournalRecord, type ObsRecordCursor, type PaneRecord, type TabRecord } from './journal.js';
import { instanceOf, resolveCwd, openBodyOf, planOpen, refusedField, runFor, withProvider, type OpenBody } from './open-args.js';
import { readExecutorVersion, sessionTokenPath, sessionTokensDir } from './paths.js';
import { answerQuery, paneInfo, shortenHome, type QueryModels } from './query.js';
import { conformExecEv } from './wire-conform.js';
import { agyWake, type AgyEvent, TaskReceipts } from './task-receipts.js';
import { pastInfoGet, pastList, shortenMessage } from './past.js';
import { findProviders, providerContextOf, providerLaunch, providerServiceFor, type ProviderService } from './providers.js';
import { withClaudeWindow } from './model-window.js';
import { hasProcessSettings, ModelSource, type Resolution } from './models.js';
import { cleanMuxLabel } from './observe/herdr.js';
import type { Observer } from './observe/observer.js';
import type { InputRes, InputState } from './observe/input.js';
import { INPUT_OPTION, isObsCursor, OBSERVE_CURSOR_OPTION, OBSERVE_REOPEN_OPTION, type InputOption, type ObsCursor } from './observe/session.js';
import { findClaudeTranscriptInDirs, harnessOf, isDesktopOwner, launchPathKey, procChildren, procStat, procState, type ClaudeOrigin } from './observe/discover.js';
import type { LaunchedPane, ObservedKind } from './observe/bind.js';
import { claudeLaunchHome, paneDriverFor, type PaneDriver } from './pane/drivers.js';
import { transcriptLocator, type TranscriptLocator } from './transcripts.js';
import { carryTranscript, targetHomeOf } from './transcript-copy.js';
import { alive as pidAlive, PANE_OPTION, PaneHarness, type PaneDeps, type PaneEndHow, type PaneFollow, type PaneHolder, type PaneOpenOption, type PaneSession } from './pane/session.js';
import { isConversationEndNotice } from './observe/conversation.js';
import { TabLabels } from './pane/label.js';
import { aliveNotZombie, closeHeldPane, closePane, endProcess, launcherRuns, liveOurs, ownCheck, type CloseDeps, type CloseTarget, type Own } from './pane/close.js';
import { readScreen } from './observe/screen.js';
import { ExecutorItemDiffStore } from './item-diff-store.js';
import { readObservedItemDiff } from './observe/item-diff.js';
import { nativeKind } from './observe/native-kind.js';
import { readObservedItemFull } from './observe/item-full.js';
import { readItemChildren } from './observe/subagents.js';

/*
 * One host's bindings on this executor (docs/design/host-executor §5, §6, §7.2): the host's
 * commands applied at most once through the journal, the harness sessions behind them on
 * `HarnessServer` (one per harness instance, the session key is the opaque `bid`), and their
 * durable events numbered gaplessly per binding, journaled, then sent within the host's window.
 * It knows no sockets: a link attaches, gets frames through `send`, and detaches when it drops; a
 * drop never touches a session (§7.2).
 *
 * Observe instances (docs/design/observe-only §2.2, §4.6) run behind the same path: their inventory
 * entries say `mode: "observe"`; `hello.observed` and the `observed` frame carry the executor's list
 * of terminal agents (at most one frame per 2 s); an `open` of one gets the last transcript cursor
 * this journal has for its native id; each event's cursor (`native.obs`) goes into its `ev` record
 * and never on the wire; every observe binding is reopened at start and on a host's `resume`, from
 * its last cursor, since a read-only session gets no `startTurn` that would rebuild it.
 *
 * Pane-hosted bindings (docs/design/session-placement §5.2, step 1a; feature `pane`): an `open`
 * with `pane` runs on the instance's `PaneHarness` (served as `pane:<instance>`, never in the
 * inventory): a new herdr tab, the terminal UI launched there, the binding bound from the
 * launcher's report. Its steps are journaled under the open's `cid` (`tab`, `tab.done`, `launch`);
 * an open whose `tab` is journaled is never asked for a second tab; one that names the esid of a
 * pane binding this process follows is rebound like any live binding (a host restart).
 *
 * Exit and restarts (§5.6 step 1c): a pane binding's terminal UI is herdr's child, not this
 * process's. At start, and on a host's `resume`, every pane binding that has not ended is followed
 * again (`PaneOpenOption.follow`) when its launched process is alive with the journaled start time,
 * from its last transcript cursor, its journaled deliveries looked for again (never typed again);
 * one whose process is gone has what it wrote read, then ends as an exit does. An `open` with `pane`
 * (or a `startTurn`) of a pane binding this process does not follow does the same, or, once its
 * terminal UI exited, runs the held check on its native id and then follows a live process another
 * hand started on it in a herdr pane (with a notice), refuses (`native_in_use`, `held_unknown`), or
 * opens the binding to start it again with `--resume` in one new tab at its next `startTurn` (the
 * held check runs again right before that tab).
 *
 * Typed input into a pane (docs/design/observe-only §5.3, §5.4 increment 4; session-placement §5.6
 * step 2): an observe or pane binding's session gets a journal port (`paneInput`, executor-internal):
 * its steps `intent`, `pasted`, `entered` are journaled (fsync) before their bytes, and a receipt's
 * result (`native.input` on the event it came with) right after that event. At start the open turns
 * of an observe binding with such a delivery are left to its reopen (the receipt in the transcript
 * says how they ended, never typed again), and so are a pane binding's that is followed again
 * (step 1c; its first message is journaled as such a delivery).
 *
 * Cards and stop in a pane (observe-only §6, §5.7 increment 5; session-placement §5.6 step 3; feature
 * `respond`): the same port journals each key (`key`, fsync) under its command's `cid` before it is
 * pressed (`r:<requestId>` a card's answer, `i:<turnId>` a stop). A `respond` or `interrupt` whose
 * cid has a journaled key and no result (a crash while it pressed) is never run again: `respond`
 * answers `unknown` (and a card the cursor kept for it is not kept: the menu still there gets a fresh
 * card), `interrupt` `interrupting`. Sessions declare cards and stop only while the host's `welcome`
 * lists the host feature `respond` (`EXEC_HOST_FEATURES`). An `interrupt` of an observe or pane binding goes
 * to its session also for a turn the host did not dispatch (a turn typed in the terminal): the
 * session presses Escape only for the turn its transcript has open (PR-3).
 *
 * Closing what it opened (session-placement §5.7, PL-9 as amended; feature `pane.close`): the
 * command `paneClose` runs on the binding's command order (never beside its input, cards or Stop):
 * the own check (`pane/close.ts`: the journal's tab and launch records against a fresh `pane list`
 * and `ps`), the refusals (a running turn, someone typing, a startup screen; `force` stops the turn
 * first), then `close` (fsync) and the event `session.closing`, `close.sig` (fsync) before SIGTERM to
 * the launched pid, a wait while it lives (`pane.closeWaitMs`; longer is answered `closing` and
 * finished when it ends), the own check again and `pane close` of an exited pane, `close.done`. An
 * agent that exited cleanly by itself after it was up gets a `close` with `why: "exited"` and its
 * pane closes after `pane.closeExitedMs`. At start a close an earlier process left is given up when
 * it had no signal yet (`abandoned`, a notice), finished when it had one, and an exit's grace is
 * armed again. A message for a binding whose close is pending is refused; after it, the next
 * message starts the agent again with `--resume` in a new tab (step 1c). `pane.tabs` lists the
 * journal's tabs with their state now, read only.
 */

export type ExecLog = (level: 'debug' | 'info' | 'warn' | 'error' | 'fatal', msg: string, data?: unknown) => void;

/** What a link gives the host runtime. */
export interface LinkPort {
  send(frame: ExecExecutorFrame): void;
  /** Bytes the socket holds not yet sent (passing events are dropped past `EXEC_EPH_LIMITS.backpressureBytes`); absent: none. */
  buffered?(): number;
  /** End the link (a protocol error, a stale host). */
  close(code: number, reason: string): void;
}

/** Bodies that are control (class A, §6.1); other durable bodies are content (class B). */
const CLASS_A = new Set(['session.bound', 'turn.started', 'turn.adopted', 'turn.completed', 'turn.delivery_added', 'input.consumed', 'request.opened', 'request.resolved', 'usage', 'notice', 'session.closing']);

const classOf = (e: HarnessEvent): EventClass => (CLASS_A.has(e.body.t) ? 'A' : 'B');

class Timeout extends Error {}

function bounded<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([p, new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Timeout(`no answer in ${ms} ms`)), ms)))]).finally(() => clearTimeout(timer));
}

/** An adapter's error as a command error: its own code when it is one of ours, else `fallback`. */
function adapterError(err: unknown, fallback: keyof typeof EXEC_ERRORS): ExecError {
  const code = (err as { code?: unknown } | null)?.code;
  const detail = (err as { detail?: unknown } | null)?.detail;
  const message = err instanceof Error ? err.message : String(err);
  const d = detail && typeof detail === 'object' && !Array.isArray(detail) ? (detail as Record<string, unknown>) : undefined;
  return typeof code === 'string' && code in EXEC_ERRORS ? execError(code as keyof typeof EXEC_ERRORS, message, d) : execError(fallback, message);
}

interface Served {
  instance: string;
  launch: Instance;
  server: HarnessServer;
  probe: Promise<ProbeResult>;
}

interface Live {
  instance: string;
  /** Turns asked to stop whose `turn.completed` has not come yet. */
  interrupting: Set<string>;
  /** Driven headless requests currently held by this live compute binding (for `open` rebind re-offer and `respond` validation, HX-11). */
  openRequests: Map<string, HarnessEvent>;
  /** Driven headless requests already answered (non-null decision) on this live compute binding, so duplicate `respond` answers `already_resolved`. */
  answeredRequests: Set<string>;
  /** Per-binding loopback HTTP credential proxy when `credentials` is configured on this instance. */
  credProxy?: CredentialProxy;
  /** Closing notice of a session whose terminal left its conversation (switch or unbind, `observe/conversation.ts`): `onClosed` emits it with `closed: true` instead of claiming the agent exited. */
  closeMessage?: string;
}

export interface HostRuntimeOptions {
  hostId: string;
  journal: Journal;
  config: ExecutorConfig;
  log: ExecLog;
  /** This process (`hello.instanceId`). */
  instanceId?: string;
  /** Tests: shorter adapter deadlines. */
  adapterDeadlineMs?: { open: number; other: number };
  busyHoldMs?: number;
  /** Report current keeper-managed/update state in `hello.update`. */
  getUpdateReport?: () => Promise<ExecUpdateReport> | ExecUpdateReport;
  /** What the executor keeps for the agents on its machine (`keepAgentTools`), sent in `hello.agentTools`. */
  getAgentTools?: () => Promise<ExecAgentTools>;
  /** Feature `skills`: the host's skill set as this machine has it (`ExecutorSkillSets.reportFor`), sent in `hello.skills`; absent: the feature is not listed. */
  getSkillSet?: () => ExecSkillSetReport | undefined;
  /** The executor's terminal agents (observe-only), when observing is on. */
  observer?: Observer;
  /** Feature `pane`: what a pane open needs (herdr, the launcher's socket, this program); the settings are the config's. */
  pane?: Omit<PaneDeps, 'settings'>;
  /** Feature `models`: this machine's resolver (default: the config's `models` section). */
  models?: ModelSource;
  /** Launch material (docs/design/launch-material, PL-12): this machine's (default: the config's `launchMaterial` section, when it has one). */
  launchMaterial?: LaunchMaterialSource;
  /** Executor state dir for per-binding session token files (`session-tokens/<bid>`). */
  stateDir?: string;
  /** The executor's environment, where its providers' homes are found (default: this process's). */
  env?: NodeJS.ProcessEnv;
  /** Deterministic AF_UNIX path to inject as `AIO_SOCKET` for hosted sessions. */
  reachSocket?: string;
  /** Pull-based blob client wired into headless adapters and pane sessions. */
  blobs?: ExecutorBlobClient;
  /** Total open non-closing pane tabs across all host runtimes (for `pane.maxOpenTabs`). */
  totalOpenTabs?: () => number;
  /** Evict the oldest eligible idle tab across all host runtimes; returns whether one was closed. */
  evictOldestIdleTab?: () => Promise<boolean>;
  /** Optional barrier awaited before `reopenObserved()` runs when initial observer scan runs off the blocking start path. */
  waitObserverReady?: () => Promise<void>;
}

export class HostRuntime {
  readonly hostId: string;
  readonly journal: Journal;
  readonly instanceId: string;
  private readonly cfg: ExecutorConfig;
  private readonly log: ExecLog;
  private readonly deadlines: { open: number; other: number };
  private readonly busyHoldMs: number;
  private readonly servers = new Map<string, Served>();
  /** Bindings whose harness session is open in this process. */
  private readonly live = new Map<string, Live>();
  private readonly taskReceipts = new WeakMap<BindingState, TaskReceipts>();
  /** Per binding: its commands run one after another, in the order they came (the host sends them in `n` order). */
  private readonly chains = new Map<string, Promise<void>>();
  private readonly turnWaiters = new Map<string, Array<() => void>>();
  /** Events of a binding whose open has not been answered yet: emitted once its `bind` record is written. */
  private readonly opening = new Map<string, HarnessEvent[]>();
  /** Bindings whose open/rebuild has reserved a live `maxBindings` slot while async launch work runs. */
  private readonly pendingLive = new Set<string>();
  /** A session that ended by itself before its open was answered (a followed pane whose process was gone, step 1c): closed once its binding is live. */
  private readonly endedWhileOpening = new Map<string, string>();
  private inventoryCache: ExecInventoryEntry[] | undefined;

  // The attached link and what it has been sent.
  private link: LinkPort | undefined;
  private synced = false;
  private maxFrame: number = EXEC_LIMITS.maxFrame;
  private window: { events: number; bytes: number } = { ...EXEC_LIMITS.window };
  private pumpCursor = 0;
  /** Per binding: the highest `x` sent on this link. */
  private readonly sentX = new Map<string, number>();
  /** Per binding: the highest `x` known to be on disk. */
  private readonly durableX = new Map<string, number>();
  /** Per binding: the `lastX` `hello` reported; its resent commands wait until the replay reached it (§5.2). */
  private readonly replayTo = new Map<string, number>();
  private replayWaiters: Array<{ bid: string; done: () => void }> = [];
  private readonly outQ: ExecExecutorFrame[] = [];
  private flushScheduled = false;
  /** Passing events waiting for their next send (§5.4 `eph`), by binding and item (`ephKey`): the latest of each, deltas joined. */
  private readonly ephQ = new Map<string, ExecEph>();
  private ephTimer: NodeJS.Timeout | undefined;
  /** Bindings that lost passing events since their last one went out: the next is sent `lossy`. */
  private readonly ephLost = new Set<string>();
  private draining = false;
  private stopped = false;
  /**
   * The last host's `welcome.features` (kept while the link is down): pane sessions declare cards and
   * stop only while it lists `respond` (an older host's lane would decide a card by policy).
   */
  private hostFeatures: ReadonlySet<string> = new Set();
  private readonly observer: Observer | undefined;
  /** A conversation's transcript on this machine, whether or not observing is on (`transcripts.ts`). */
  private readonly transcripts: TranscriptLocator;
  /** The `observed` rev this link has; a newer one goes out at most every `EXEC_OBSERVED_LIMITS.minMs`. */
  private sentRev = -1;
  /** `stale.since` of the last `observed` this link had (undefined: not stale). */
  private sentStale: number | undefined;
  private sentHerdrStaleRefs = '';
  private observedTimer: NodeJS.Timeout | undefined;
  private lastObservedAt = 0;
  private unwatch: (() => void) | undefined;
  private unwatchRegistry?: () => void;
  private inventoryRevision = 0;
  private retained = new Map<string, Served>();
  private readonly paneDeps: PaneDeps | undefined;
  /** `pane:<instance>` → the instance's pane harness, made on first use (not in the config's instances, not in the inventory). */
  private readonly paneInstances = new Map<string, Instance>();
  /** Pane starts this process made, by binding: whether its terminal UI was `exec`ed (the closing notice says `exited` or `did not start`). */
  private readonly paneHere = new Map<string, boolean>();
  /** Pane bindings opened to start again (step 1c): the held check runs again right before their new tab. */
  private readonly paneAgainOf = new Set<string>();
  /** Pane bindings following a terminal UI another hand started (step 1c): its pane, for the closing notice. */
  private readonly paneShown = new Map<string, string>();
  /** Pane bindings whose start again asked herdr for a tab since their last open (PL-9: at most one per open; step 1c). */
  private readonly paneTabbed = new Set<string>();
  /**
   * Observed bindings whose terminal agent exited and which could not become startable again then
   * (decision 68; `observedAgain`): why, said once; tried again at their next `startTurn` or `open`.
   */
  private readonly observeExited = new Map<string, string>();
  /** Bindings whose last `session.bound` declared `observe.input: "pane"`: a turn is typed into a terminal pane (hosted or observed). */
  private readonly paneTyped = new Set<string>();
  /** Bindings whose last `session.bound` declared `observe.typeAhead`: a turn may be typed while another runs (IN-11). */
  private readonly typedAhead = new Set<string>();
  /** A followed pane binding's pane as its last `session.bound` declared it (a move, a renumber): what a `rebound` answer says. */
  private readonly panePlaced = new Map<string, { server?: string; id: string }>();
  /** `pane:<instance>` → its pane harness once made: a close (§5.7) asks a binding's live session. */
  private readonly paneAdapters = new Map<string, PaneHarness>();
  private readonly tabLabels = new TabLabels();
  /** How a pane binding's session ended by itself (§5.7): `exited` after it was up, for the exit's grace close. */
  private readonly paneEnded = new Map<string, { how: PaneEndHow; transcriptPath?: string; hadOpenTurn?: boolean }>();
  /** Armed exit graces and pending closes' watches (§5.7), by close cid. */
  private readonly closeTimers = new Map<string, NodeJS.Timeout>();
  private readonly idleSweepTimer: NodeJS.Timeout | undefined;
  private readonly blobs: ExecutorBlobClient | undefined;
  private readonly totalOpenTabsCb: (() => number) | undefined;
  private readonly evictOldestIdleTabCb: (() => Promise<boolean>) | undefined;
  /** Feature `models` (session-placement §2.3): this machine's resolver. */
  readonly models: ModelSource;
  /** Launch material (PL-12): absent without the config's section (every launch as before). */
  private readonly launchSource: LaunchMaterialSource | undefined;
  /** Per binding: the reason of the last launch material notice (one per reason until it applies again). */
  private readonly launchNoticed = new Map<string, string>();
  /** Feature `item.diff` (SI-9): bounded per-binding non-streamed item diffs from hosted harnesses. */
  private readonly itemDiffs = new ExecutorItemDiffStore();
  /** Per binding: the resolution its open used (in memory only, PL-2; re-run at an open, a rebuild and a `place.check` with its `bid`). */
  private readonly resolved = new Map<string, Resolution>();
  /**
   * Per binding: what the last `place.check` with that `bid` resolved, for the `startTurn` that
   * follows a change (no command at turn time). One per binding, dropped with the binding (PL-2).
   */
  private readonly checkedModels = new Map<string, Resolution>();
  /** A binding's harness on a process of its own for its resolved model (`modelLaunch: 'own-process'`), by its served name. */
  private readonly modelInstances = new Map<string, Instance>();
  private readonly stateDir: string | undefined;
  private readonly checkpoints?: WorkspaceCheckpoints;
  private readonly env: NodeJS.ProcessEnv | undefined;
  private readonly reachSocket: string | undefined;
  /** In-memory cache of session tokens per binding (`session-tokens/<bid>`). */
  private readonly sessionTokens = new Map<string, string>();
  private readonly reachRefusedWarned = new Set<string>();
  private readonly getUpdateReport: (() => Promise<ExecUpdateReport> | ExecUpdateReport) | undefined;
  private readonly getAgentTools: (() => Promise<ExecAgentTools>) | undefined;
  private readonly getSkillSet: (() => ExecSkillSetReport | undefined) | undefined;
  private readonly waitObserverReady: (() => Promise<void>) | undefined;
  private reopenInFlight: Promise<void> | undefined;
  private reopenAgain = false;
  private observeReopenPending = false;
  private lastSentActiveHarnesses: number | undefined;

  constructor(o: HostRuntimeOptions) {
    this.hostId = o.hostId;
    this.journal = o.journal;
    this.cfg = o.config;
    this.unwatchRegistry = o.config.registry?.watch(name => {
      const old = this.servers.get(name);
      if (old && (this.cfg.registry?.snapshot(name) || !this.cfg.instances.has(name))) {
        this.servers.delete(name);
        // Keep existing bindings on their original process. New bindings see the new package.
        if (this.usesServer(old)) this.servers.set(name + '#previous#' + (++this.ownSeq), old);
        else void old.server.stop().catch(() => {});
      }
      this.inventoryCache = undefined;
      const revision = ++this.inventoryRevision;
      if (this.synced && this.hostFeatures.has(EXEC_HOST_FEATURES.inventory)) {
        void this.inventory().then(inventory => {
          if (this.synced && revision === this.inventoryRevision && this.hostFeatures.has(EXEC_HOST_FEATURES.inventory))
            this.link?.send({ t: 'inventory', inventory });
        }).catch(() => {}); // reconnect hello repeats the current inventory
      }
    });
    this.log = o.log;
    this.instanceId = o.instanceId ?? randomId('i');
    this.deadlines = o.adapterDeadlineMs ?? EXEC_LIMITS.adapterDeadlineMs;
    this.busyHoldMs = o.busyHoldMs ?? EXEC_LIMITS.busyHoldMs;
    for (const b of this.journal.bindings.values()) this.durableX.set(b.bid, b.lastX);
    this.observer = o.observer;
    this.transcripts = transcriptLocator(o.config.pane ?? {}, o.pane?.env ?? process.env, () => this.cfg.instances.values());
    this.unwatch = this.observer?.onChange(() => {
      this.sendObserved();
      if (this.observeReopenPending || this.returningDesktop()) {
        void this.reopenObserved().catch((e: unknown) => this.log('error', `reopening observed sessions: ${e instanceof Error ? e.message : String(e)}`));
      }
    });
    this.blobs = o.blobs;
    this.totalOpenTabsCb = o.totalOpenTabs;
    this.evictOldestIdleTabCb = o.evictOldestIdleTab;
    // Its pane sessions' settings overlays are named by this host too: every host's runtime shares the session files directory, and a binding id is the host's.
    this.paneDeps = o.pane && o.config.pane ? { ...o.pane, ...(o.blobs ? { blobs: o.blobs } : {}), settings: o.config.pane, sessionFilesHost: o.hostId } : undefined;
    if (this.paneDeps && this.paneDeps.settings.closeIdleMs !== false) {
      const interval = Math.min(30_000, Math.max(100, Math.floor(this.paneDeps.settings.closeIdleMs / 4)));
      this.idleSweepTimer = setInterval(() => {
        void this.sweepIdleTabs().catch((e: unknown) => this.log('warn', `idle tab sweep: ${e instanceof Error ? e.message : String(e)}`));
      }, interval);
      this.idleSweepTimer.unref();
    }
    this.models = o.models ?? new ModelSource(o.config, o.log);
    const lm = o.config.launchMaterial;
    this.launchSource = o.launchMaterial ?? (lm ? new LaunchMaterialSource(() => lm) : undefined);
    this.stateDir = o.stateDir;
    if (this.stateDir) this.checkpoints = new WorkspaceCheckpoints(this.stateDir, this.hostId);
    this.env = o.env;
    this.reachSocket = o.reachSocket;
    this.getUpdateReport = o.getUpdateReport;
    this.getAgentTools = o.getAgentTools;
    this.getSkillSet = o.getSkillSet;
    this.waitObserverReady = o.waitObserverReady;
  }

  // ---- remote agent reach tokens & env injection (P0-6, P0-7) -------------

  /** Persist a raw session token (0600 inside 0700 dir) and cache it in memory. */
  private saveSessionToken(bid: string, token: string): void {
    this.sessionTokens.set(bid, token);
    if (!this.stateDir) return;
    try {
      ensurePrivateDir(sessionTokensDir(this.stateDir, this.hostId), 'session tokens directory');
      writePrivateFile(sessionTokenPath(this.stateDir, this.hostId, bid), token);
    } catch (e) {
      this.log('warn', `binding ${bid}: cannot persist session token: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** Load a binding's persisted session token if present and valid for this host. */
  private loadSessionToken(bid: string): string | undefined {
    const cached = this.sessionTokens.get(bid);
    if (cached !== undefined) return cached;
    if (!this.stateDir) return undefined;
    try {
      const raw = readPrivateFile(sessionTokenPath(this.stateDir, this.hostId, bid)).trim();
      if (parseSessionTokenHostId(raw) !== this.hostId) return undefined;
      this.sessionTokens.set(bid, raw);
      return raw;
    } catch (e) {
      if (e instanceof KeyfileError && e.problem === 'missing') return undefined;
      this.log('warn', `binding ${bid}: cannot read persisted session token: ${e instanceof Error ? e.message : String(e)}`);
      return undefined;
    }
  }

  /** Delete a binding's persisted session token file (on close, forget, or revocation). */
  private deleteSessionToken(bid: string): void {
    this.sessionTokens.delete(bid);
    if (!this.stateDir) return;
    try {
      rmSync(sessionTokenPath(this.stateDir, this.hostId, bid), { force: true });
    } catch {}
  }

  /** Delete all persisted session tokens for this host (when machine token is revoked, 4403). */
  revokeAllTokens(): void {
    this.sessionTokens.clear();
    if (!this.stateDir) return;
    try {
      rmSync(sessionTokensDir(this.stateDir, this.hostId), { recursive: true, force: true });
    } catch {}
  }

  /**
   * Inject `{ AIO_SOCKET, AIO_SESSION_PASS }` and per-session credential proxy env (`HTTP_PROXY`,
   * `http_proxy`, `AIO_CRED_PROXY`) after `withModel` and `withLaunchMaterial`:
   * - `pane` or `declares.sessionEnv === 'open'` (or undefined): merge into `args.env` (filtering from `unsetEnv`).
   * - `!pane && declares.sessionEnv === 'own-process'` with `ownProcess`: run per-binding `ownProcess` with merged env.
   * - `!pane && typeof declares.sessionEnv === 'object'`: fail closed if `credentials` is enabled;
   *   otherwise skip `args.env` and warn once for reach env.
   */
  private async withSessionEnv(
    bid: string,
    baseInst: Instance,
    inst: Instance,
    args: Omit<HarnessOpenArgs, 'sessionKey' | 'generation'>,
    pane: boolean,
    resolution: Resolution | undefined,
    token: string | undefined,
    o: { skipCredProxy?: boolean } = {},
  ): Promise<
    | { ok: true; instance: Instance; args: Omit<HarnessOpenArgs, 'sessionKey' | 'generation'>; credProxy?: CredentialProxy }
    | { ok: false; error: ExecError }
  > {
    if (baseInst.mode === 'observe') return { ok: true, instance: inst, args };
    // Feature `run.settings`: a `{secret}` variable of the session's run is read from this machine's secret store (`aio exec secret set`).
    if (args.run.env && Object.values(args.run.env).some((v) => typeof v !== 'string')) {
      const dir = resolveSecretsDir({ fallbackDir: this.stateDir ? join(this.stateDir, 'secrets') : undefined });
      args = {
        ...args,
        secret: (name) => {
          try {
            return new SecretStore(dir).get(name);
          } catch {
            return undefined;
          }
        },
      };
    }
    const creds = !o.skipCredProxy ? baseInst.credentials : undefined;
    const hasReach = Boolean(token && this.reachSocket);
    if (!creds && !hasReach) return { ok: true, instance: inst, args };

    const declares = !pane ? await this.declaresOf(baseInst) : undefined;
    if (declares && typeof declares.sessionEnv === 'object' && 'refused' in declares.sessionEnv) {
      if (creds) {
        return {
          ok: false,
          error: execError('start_failed', `cannot enable credential proxy on ${baseInst.name}: ${declares.sessionEnv.refused}`),
        };
      }
      const warnKey = `${baseInst.name}:${bid}`;
      if (!this.reachRefusedWarned.has(warnKey)) {
        this.reachRefusedWarned.add(warnKey);
        this.log('warn', `binding ${bid}: ${baseInst.name} (${declares.sessionEnv.refused}) does not support per-session env; AIO_SESSION_PASS not injected`);
      }
      return { ok: true, instance: inst, args };
    }

    let credProxy: CredentialProxy | undefined;
    if (creds) {
      const storeDir = resolveSecretsDir({
        dir: creds.storeDir,
        fallbackDir: this.stateDir ? join(this.stateDir, 'secrets') : undefined,
      });
      credProxy = new CredentialProxy({
        config: { ...creds, storeDir },
        store: new SecretStore(storeDir),
        onEvent: (ev) => {
          const currentInstance = this.live.get(bid)?.instance;
          if (!currentInstance) return;
          this.onEvent(currentInstance, bid, ev, true);
        },
        onDebugLog: (msg) => this.log('debug', `binding ${bid}: ${msg}`),
      });
      try {
        await credProxy.start();
      } catch (err) {
        await credProxy.close().catch(() => undefined);
        return {
          ok: false,
          error: execError('start_failed', `failed to start credential proxy: ${err instanceof Error ? err.message : String(err)}`),
        };
      }
    }

    try {
      const envVars: Record<string, string> = {
        ...(hasReach ? { AIO_SOCKET: this.reachSocket!, AIO_SESSION_PASS: token! } : {}),
        ...(credProxy ? credProxy.env() : {}),
      };
      const envKeys = new Set(Object.keys(envVars));
      const filteredUnset = args.unsetEnv?.filter((k) => !envKeys.has(k));
      const baseArgs: Omit<HarnessOpenArgs, 'sessionKey' | 'generation'> = {
        ...args,
        ...(args.unsetEnv !== undefined ? (filteredUnset?.length ? { unsetEnv: filteredUnset } : {}) : {}),
      };
      if (args.unsetEnv !== undefined && !filteredUnset?.length) delete baseArgs.unsetEnv;

      if (pane || declares?.sessionEnv === undefined || declares.sessionEnv === 'open') {
        return {
          ok: true,
          instance: inst,
          args: { ...baseArgs, env: { ...(baseArgs.env ?? {}), ...envVars } },
          ...(credProxy ? { credProxy } : {}),
        };
      }

      if (declares.sessionEnv === 'own-process') {
        const base = baseInst.adapter(this.log, this.blobs);
        if (typeof base.ownProcess === 'function') {
          if (inst !== baseInst) await this.dropModelInstance(inst.name);
          const s = resolution?.settings;
          const ownUnset = (s?.unset ?? []).filter((k) => !envKeys.has(k));
          const env: Record<string, string> = { ...(s?.env ?? {}), ...envVars };
          const launchArgs = s?.launchArgs ?? [];
          const name = `${baseInst.name}#${bid}#${++this.ownSeq}`;
          let adapter: ReturnType<Instance['adapter']> | undefined;
          const own: Instance = {
            ...baseInst,
            name,
            adapter: () =>
              (adapter ??= base.ownProcess!({
                env,
                cwd: baseArgs.cwd,
                ...(ownUnset.length ? { unsetEnv: ownUnset } : {}),
                ...(launchArgs.length ? { launchArgs: [...launchArgs] } : {}),
              })),
          };
          this.modelInstances.set(name, own);
          this.ownServed.set(bid, name);
          const { env: _dropEnv, unsetEnv: _dropUnset, ...restArgs } = baseArgs;
          return { ok: true, instance: own, args: restArgs, ...(credProxy ? { credProxy } : {}) };
        }
        if (credProxy) {
          await credProxy.close().catch(() => undefined);
          return {
            ok: false,
            error: execError('start_failed', `cannot enable credential proxy on ${baseInst.name}: adapter declares sessionEnv: 'own-process' without ownProcess()`),
          };
        }
      }

      if (credProxy) {
        await credProxy.close().catch(() => undefined);
        return {
          ok: false,
          error: execError('start_failed', `cannot enable credential proxy on ${baseInst.name}: unsupported sessionEnv`),
        };
      }
      return { ok: true, instance: inst, args: baseArgs };
    } catch (err) {
      await credProxy?.close().catch(() => undefined);
      throw err;
    }
  }

  // ---- launch material (docs/design/launch-material, PL-12) ----------------

  /**
   * The open's arguments with this machine's launch material, for a launch about to happen here (a
   * headless open or rebuild, a pane's first launch or a start again that is not deferred; never a
   * rebound, a follow or an observed agent). Without the section: the arguments as they are.
   */
  private async withLaunchMaterial(
    inst: Instance,
    args: Omit<HarnessOpenArgs, 'sessionKey' | 'generation'>,
    hosting: 'headless' | 'pane',
  ): Promise<{ ok: true; args: Omit<HarnessOpenArgs, 'sessionKey' | 'generation'>; outcome?: LaunchMaterialOutcome } | { ok: false; error: ExecError }> {
    if (!this.launchSource || inst.mode === 'observe') return { ok: true, args };
    const r = await prepareLaunch(this.launchSource, args, { kind: inst.kind, support: inst.module.launchMaterial, hosting });
    if (!r.ok) {
      this.log('warn', `launch material refused an open of ${inst.name}: ${r.error.detail.reason}`);
      return { ok: false, error: execError('launch_material_failed', r.error.message, { ...r.error.detail }) };
    }
    return r;
  }

  /**
   * A launch's outcome on its binding, once it is journaled: the event `launch.material`, and when
   * skipped one notice per reason (`launch_material`). Names, a rev and a redacted line only: never
   * the text. Journaled as they are; what a host that does not list the feature gets is decided when
   * each is sent (`evFrame`), so one journaled before a host was rolled back never closes its link.
   * The log line says the reason only (the notice's line may quote the command's stderr).
   */
  private launchOutcome(b: BindingState, o: LaunchMaterialOutcome | undefined): void {
    if (!o) return;
    this.emit(b, { ts: Date.now(), level: 'detail', audience: 'status', durability: 'durable', body: launchMaterialBody(o) });
    if (o.state === 'applied') {
      this.launchNoticed.delete(b.bid);
      return;
    }
    const why = o.reason ?? 'invalid';
    if (this.launchNoticed.get(b.bid) === why) return;
    this.launchNoticed.set(b.bid, why);
    this.log('warn', `binding ${b.bid}: launch material skipped (${why}); the agent started without it`);
    this.emit(b, { ts: Date.now(), level: 'primary', audience: 'status', durability: 'durable', body: { t: 'notice', code: 'launch_material', message: launchMaterialNotice(o) } });
  }

  // ---- model names (docs/design/session-placement §2.3, feature `models`) -------------

  /** What an instance's adapter declares (its `modelLaunch` and allowlist), from its probe. */
  private async declaresOf(inst: Instance): Promise<HarnessDeclares> {
    return (await this.served(inst).probe).declares ?? {};
  }

  private async resolveFor(name: string, inst: Instance): Promise<ModelSourceResult<Resolution>> {
    let declares: HarnessDeclares;
    try {
      declares = await this.declaresOf(inst);
    } catch (err) {
      return { ok: false, error: { code: 'model_unavailable', message: `${inst.name} cannot start on this machine: ${err instanceof Error ? err.message : String(err)}`, detail: { model: name } } };
    }
    const r = await this.models.resolve(name, inst, declares);
    if (!r.ok) return r;
    // What its harness could not do with these settings is refused here, at the create's check, not at the first message.
    let why: string | undefined;
    try {
      why = inst.adapter(this.log, this.blobs).modelLaunchRefused?.({ launchArgs: r.value.settings.launchArgs, unsetEnv: r.value.settings.unset, options: inst.options });
    } catch (err) {
      why = `${inst.name} cannot start on this machine: ${err instanceof Error ? err.message : String(err)}`;
    }
    if (why !== undefined) return { ok: false, error: { code: 'model_unavailable', message: `${name} cannot run on ${inst.name} here: ${why}`, detail: { model: name, reason: 'settings_overlay' } } };
    return r;
  }

  /** What the queries ask of the resolver (`models.list`, `place.check` with `namedModel` / `bid`). */
  private queryModels(): QueryModels {
    return {
      list: async () => {
        if (!this.models.configured) return { source: { state: 'none' }, models: [] };
        const l = await this.models.listNow();
        if (!l.ok) return { source: { state: 'failed', message: l.error.message, ...(l.error.detail.stderr !== undefined ? { stderr: l.error.detail.stderr } : {}) }, models: [] };
        return {
          source: { state: 'ok' },
          models: l.value.map((e) => ({
            name: e.name,
            harness: e.harness,
            ready: e.ready !== false,
            ...(e.why !== undefined ? { why: e.why } : {}),
            ...(e.description !== undefined ? { description: e.description } : {}),
            ...(e.profile !== undefined ? { profile: e.profile } : {}),
            ...(e.model !== undefined ? { model: e.model } : {}),
            ...(e.effort !== undefined ? { effort: e.effort } : {}),
            ...(e.contextWindow !== undefined ? { contextWindow: e.contextWindow } : {}),
          })),
        };
      },
      entry: (name) => this.models.entry(name),
      check: async (name, inst, bid) => {
        const r = await this.resolveFor(name, inst);
        if (!r.ok) return r;
        if (bid === undefined) return { ok: true, value: { model: r.value.view } };
        // Kept for the `startTurn` of that binding that names it next (no command at turn time); only while it is open.
        if (this.journal.bindings.has(bid)) this.checkedModels.set(bid, r.value);
        const cur = this.resolved.get(bid);
        const same = (cur?.instance ?? this.journal.bindings.get(bid)?.harness) === inst.name && sameModelProcess(cur?.settings, r.value.settings);
        return { ok: true, value: { model: r.value.view, process: same ? 'same' : 'differs' } };
      },
    };
  }

  /** Per binding: the served name of its harness on a process of its own (`modelLaunch: 'own-process'`), while it has one. */
  private readonly ownServed = new Map<string, string>();
  private ownSeq = 0;

  /**
   * The open's arguments with a resolved model (§2.3): `model` from the resolution (over the host's
   * and the instance's), `effort` the host's run first (the session's choice), then the
   * resolution's; the process settings through the adapter's `modelLaunch`: per open (`'open'`, and
   * a pane's launcher), or a process of the binding's own (`'own-process'`, served as
   * `<instance>#<bid>`, ended with the binding).
   */
  private async withModel(
    bid: string,
    inst: Instance,
    args: Omit<HarnessOpenArgs, 'sessionKey' | 'generation'>,
    sent: RunSpec,
    r: Resolution,
    pane: boolean,
  ): Promise<{ ok: true; instance: Instance; args: Omit<HarnessOpenArgs, 'sessionKey' | 'generation'> } | { ok: false; error: ExecError }> {
    const effort = sent.effort ?? r.effort ?? args.run.effort;
    const run: RunSpec = { ...args.run, ...(r.model !== undefined ? { model: r.model } : {}), ...(effort !== undefined ? { effort } : {}) };
    const s = r.settings;
    const perOpen = {
      ...args,
      run,
      ...(Object.keys(s.env).length ? { env: { ...s.env } } : {}),
      ...(s.unset.length ? { unsetEnv: [...s.unset] } : {}),
      ...(s.launchArgs.length ? { launchArgs: [...s.launchArgs] } : {}),
    };
    const declares = await this.declaresOf(inst);
    if (pane || declares.modelLaunch === 'open' || !hasProcessSettings(s)) return { ok: true, instance: inst, args: perOpen };
    const base = inst.adapter(this.log, this.blobs);
    // Its settings would reach no process: refused rather than run on the instance's own endpoint.
    if (declares.modelLaunch !== 'own-process' || typeof base.ownProcess !== 'function')
      return { ok: false, error: execError('model_unavailable', `${inst.kind} on this machine (${inst.name}) cannot take a resolved model's settings`, { model: r.name, kind: inst.kind, reason: 'model_launch' }) };
    // A new name per open: the binding's previous process is closed by `openSession` (another instance), never reused.
    const name = `${inst.name}#${bid}#${++this.ownSeq}`;
    let adapter: ReturnType<Instance['adapter']> | undefined;
    const own: Instance = { ...inst, name, adapter: () => (adapter ??= base.ownProcess!({ env: { ...s.env }, cwd: args.cwd, unsetEnv: [...s.unset], launchArgs: [...s.launchArgs] })) };
    this.modelInstances.set(name, own);
    this.ownServed.set(bid, name);
    return { ok: true, instance: own, args: { ...args, run } };
  }

  /** Stop a binding's own-process harness (its binding closed, or it is replaced). */
  private async dropModelInstance(name: string): Promise<void> {
    if (!this.modelInstances.delete(name)) return;
    const s = this.servers.get(name);
    this.servers.delete(name);
    await s?.server.stop().catch(() => undefined);
  }

  /** A resolution's `warn` lines as one notice of the binding (`model_warn`), at the open that resolved it. */
  private warnModel(b: BindingState, r: Resolution): void {
    if (!r.warn.length) return;
    this.emit(b, { ts: Date.now(), level: 'detail', audience: 'status', durability: 'durable', body: { t: 'notice', code: 'model_warn', message: `${r.name}: ${r.warn.join('; ')}`.slice(0, 2000) } });
  }

  // ---- panes (docs/design/session-placement §5.2) -------------------------

  /** The pane harness of a driven instance (`pane:<name>`). */
  private paneInstance(inst: Instance): Instance {
    const name = `pane:${inst.name}`;
    let p = this.paneInstances.get(name);
    if (p) return p;
    const deps = this.paneDeps!;
    let adapter: PaneHarness | undefined;
    p = {
      ...inst,
      name,
      adapter: (log) => {
        adapter ??= new PaneHarness(name, { ...deps, log: (level, msg) => log(level, `${name}: ${msg}`) });
        this.paneAdapters.set(name, adapter);
        return adapter;
      },
    };
    this.paneInstances.set(name, p);
    return p;
  }

  /** An instance by the name a live binding runs on: the config's, or a pane harness. */
  private instanceNamed(name: string): Instance | undefined {
    return this.cfg.instances.get(name) ?? this.paneInstances.get(name) ?? this.modelInstances.get(name);
  }

  /** Whether `bid` is currently following a hand-opened terminal rather than an agents-io tab. */
  isHandPane(bid: string): boolean {
    return this.paneShown.has(bid) || this.journal.panes.get(bid)?.hand !== undefined;
  }

  /** Launches to keep out of ordinary adoption (§5.2 step 4). A process that left its
   * conversation is observed like any other terminal (decision 68). */
  *launchedPanes(): Iterable<LaunchedPane> {
    for (const p of this.journal.panes.values()) {
      const b = this.journal.bindings.get(p.bid);
      const active = this.hasLiveBinding(p.bid) || (b !== undefined && !b.ended && p.step === 'launch' && !p.again);
      if (!active || p.left || (p.uuid === undefined && p.pid === undefined)) continue;
      const inst = b && this.cfg.instances.get(b.harness);
      // A former launch still identifies its own pid. Once we follow a different, hand-opened
      // process, its conversation id alone must no longer exclude that process from observation.
      const screenKind = this.isHandPane(p.bid) ? undefined : this.driverForTab(p, inst)?.screenKind(inst);
      yield {
        id: p.uuid !== undefined && screenKind ? `${screenKind}:${p.uuid}` : '',
        ...(p.server !== undefined ? { server: p.server } : {}),
        ...(p.pid !== undefined ? { pid: p.pid } : {}),
        ...(p.start !== undefined ? { startSec: p.start } : {}),
      };
    }
  }

  /** `herdr w1:p3` of a pane binding: the pane it follows now when that is not its journaled tab's (a hand-started one, step 1c), else its journaled start. */
  private paneWhere(bid: string): string {
    const shown = this.paneShown.get(bid);
    if (shown !== undefined) return shown;
    const p = this.journal.panes.get(bid);
    if (p?.hand) return `herdr ${p.hand.server !== 'default' ? `${p.hand.server} ` : ''}${p.hand.pane}`;
    return p?.pane ? `herdr ${p.server && p.server !== 'default' ? `${p.server} ` : ''}${p.pane}` : 'its herdr tab';
  }

  /** A pane start's journal hooks for a binding: each step under the command's cid (the open's, or a start again's `startTurn`). */
  private paneHooks(bid: string, openCid: string, kind?: string): PaneOpenOption['hooks'] {
    return {
      tab: (cid = openCid) => this.journal.append({ k: 'tab', bid, cid, ...(kind !== undefined ? { kind } : {}) }, true),
      tabDone: (t, cid = openCid) => this.journal.append({ k: 'tab.done', bid, cid, ...t }, true),
      labelId: (server, pane, terminal) => {
        const p = this.journal.panes.get(bid);
        if (!p || this.isHandPane(bid) || !terminal || p.ended || p.left) return undefined;
        const tab = this.journal.tabs.get(tabKey(bid, p.cid));
        return tab?.server === server && tab.pane === pane && tab.terminal === terminal ? tab.labelId : undefined;
      },
      launch: (l, cid = openCid) => this.journal.append({ k: 'launch', bid, cid, ...l, ...(kind !== undefined ? { kind } : {}) }, true),
      nativeId: (uuid) => {
        const p = this.journal.panes.get(bid);
        if (p !== undefined && p.uuid !== uuid) this.journal.append({ k: 'pane.native', bid, cid: p.cid, uuid }, true);
        const b = this.journal.bindings.get(bid);
        if (b && !this.opening.has(bid) && b.nativeId !== uuid) this.journal.append({ k: 'native', bid, nativeId: uuid });
      },
      humanTyped: () => {
        const cid = this.journal.panes.get(bid)?.cid;
        if (cid !== undefined) this.journal.append({ k: 'tab.human', bid, cid }, true);
      },
      started: () => this.paneHere.set(bid, true),
      moved: (pane, terminal) => {
        const cid = this.journal.panes.get(bid)?.cid;
        if (cid !== undefined && this.journal.tabs.has(tabKey(bid, cid))) this.journal.append({ k: 'tab.moved', bid, cid, pane, ...(terminal !== undefined ? { terminal } : {}) }, true);
      },
      ended: (how, info) => this.paneEnded.set(bid, { how, ...(info?.transcriptPath ? { transcriptPath: info.transcriptPath } : {}), ...(info?.hadOpenTurn !== undefined ? { hadOpenTurn: info.hadOpenTurn } : {}) }),
    };
  }

  private paneDriver(inst: Instance): PaneDriver {
    return paneDriverFor(inst.kind) ?? paneDriverFor('claude-code')!;
  }

  private driverForTab(t: Pick<TabRecord, 'bid' | 'kind'>, inst?: Instance): PaneDriver | undefined {
    const b = this.journal.bindings.get(t.bid);
    const resolved = inst ?? (b ? this.cfg.instances.get(b.harness) : undefined);
    return paneDriverFor(t.kind ?? resolved?.kind ?? 'claude-code');
  }

  /** Where a pane instance's harness keeps its registry files / transcripts. */
  private paneDirs(inst: Instance | undefined, driver: PaneDriver): string[] {
    return driver.dataDirs(inst, this.paneDeps!.env, this.paneDeps!.settings);
  }

  /**
   * What a pane binding's journaled launch runs now (step 1c): `alive` the same terminal UI (its pid
   * alive with the journaled start time, or, journaled before start times were, via the driver's
   * `legacyStartSec` check; and running the harness, not the shell or a launcher that failed before its `exec`);
   * `gone` otherwise; `unknown` when that cannot be told (`ps` did not answer, or a launch journaled
   * before start times with no legacy start time to compare); `never` when no launch is journaled.
   */
  private async paneProcess(p: PaneRecord, inst: Instance): Promise<{ state: 'alive'; pid: number; startSec: number } | { state: 'gone' } | { state: 'unknown' } | { state: 'never' }> {
    if (p.step !== 'launch' || p.pid === undefined) return { state: 'never' };
    // Its process left this conversation (decision 68): another conversation's now, gone for this binding.
    if (p.left) return { state: 'gone' };
    const driver = this.paneDriver(inst);
    if (driver.preassignsId && p.uuid === undefined) return { state: 'never' };
    const d = this.paneDeps!;
    if (!(d.alive ?? pidAlive)(p.pid)) return { state: 'gone' };
    const stat = await (d.proc ?? procStat)(p.pid);
    if (!stat) return { state: 'unknown' };
    const dirs = this.paneDirs(inst, driver);
    const matched = driver.matchesLaunched(stat.command, p.pid, stat.startSec, dirs, inst);
    if (p.start !== undefined) {
      if (Math.abs(stat.startSec - p.start) > 1) return { state: 'gone' };
    } else {
      const legacy = driver.legacyStartSec?.(p.pid, dirs);
      if (legacy === undefined) return { state: 'unknown' };
      if (Math.abs(legacy - stat.startSec) > 1) return { state: 'gone' };
    }
    return matched ? { state: 'alive', pid: p.pid, startSec: stat.startSec } : { state: 'gone' };
  }

  /**
   * How a pane binding this process does not follow opens (step 1c): `follow` the same terminal UI
   * (alive), or one another hand started in a herdr pane on its native id (`hand`); `again` it
   * exited (the next `startTurn` starts it with `--resume` in one new tab). `atStart`: the executor's
   * own reopen, which follows a gone process too (what it wrote is read, then it ends as an exit
   * does), starts nothing, and leaves one it cannot tell about (`held_unknown`) to a later reopen.
   * `maxAgeMs`: how old a holder scan the held check may take (an open's: a few seconds, so a burst of
   * reopens shares one; right before a tab: none). Refusals: never launched or never wrote a
   * transcript (`pane_start_failed`), a holder this executor cannot follow (`native_in_use`), a check
   * that could not run (`held_unknown`).
   */
  private async paneHow(bid: string, b: BindingState | undefined, inst: Instance, cwd: string, o: { atStart?: boolean; maxAgeMs?: number } = {}): Promise<{ ok: true; follow?: PaneFollow; again?: { nativeId: string }; ended?: true } | { ok: false; error: ExecError }> {
    const p = this.journal.panes.get(bid)!;
    const where = this.paneWhere(bid);
    const driver = this.paneDriver(inst);
    const native = b?.nativeId ?? p.uuid;
    const detail = { step: 'tab', ...(p.pane ? { pane: p.pane } : {}) };
    const cursor = b?.obs && isObsCursor(b.obs) ? { cursor: b.obs } : {};
    const never = `the agent of this session did not start in ${where}${p.step !== 'launch' ? ' (a tab may have opened there: close it if it is empty)' : ''}; this session cannot start again: create a new one`;
    const unknown = (what: string) => execError('held_unknown', `whether ${what} could not be checked; nothing was started: try again`, native !== undefined ? { nativeId: native } : {});

    const followHandHolder = (h: PaneHolder): { ok: true; follow: PaneFollow } | { ok: false; error: ExecError } => {
      const liveObserve = [...this.journal.bindings.values()].find(
        (ob) => ob.bid !== bid && !ob.ended && this.isObserve(ob.harness) && this.live.has(ob.bid) && ob.nativeId === native,
      );
      if (liveObserve) {
        return {
          ok: false,
          error: execError(
            'native_in_use',
            `conversation ${native} is already followed by an observed terminal binding (${liveObserve.bid}); forget or close that observed session first`,
            { nativeId: native, pid: h.pid, where: `herdr ${h.herdr!.pane}` },
          ),
        };
      }
      return {
        ok: true,
        follow: {
          ...(native !== undefined ? { nativeId: native } : {}),
          pid: h.pid,
          startSec: h.startSec,
          server: h.herdr!.server,
          pane: h.herdr!.pane,
          ...(h.herdr!.terminal ? { terminal: h.herdr!.terminal } : {}),
          hand: true,
          ...cursor,
        },
      };
    };

    // A binding following a hand-opened terminal (RS-10) checks that terminal first and never falls back to an earlier closed tab.
    if (p.hand !== undefined) {
      const hand = p.hand;
      const handGone = (): PaneFollow => ({
        ...(native !== undefined ? { nativeId: native } : {}),
        pid: hand.pid,
        ...(hand.start !== undefined ? { startSec: hand.start } : {}),
        server: hand.server,
        pane: hand.pane,
        ...(hand.terminal ? { terminal: hand.terminal } : {}),
        hand: true,
        gone: true,
        ...cursor,
      });
      if (native !== undefined && this.paneDeps!.held) {
        const held = await this.paneDeps!.held(native, { ...(o.maxAgeMs !== undefined ? { maxAgeMs: o.maxAgeMs } : {}), kind: inst.kind });
        if (held === undefined) return { ok: false, error: unknown(`a process on this machine holds conversation ${native}`) };
        const sameHand = held.find(
          (h) => h.herdr && !h.agentsIo && h.pid === hand.pid && (hand.start === undefined || Math.abs(h.startSec - hand.start) <= 1),
        );
        if (sameHand) return followHandHolder(sameHand);
        if (held.length === 1 && held[0]!.herdr && !held[0]!.agentsIo) return followHandHolder(held[0]!);
        if (held.length) {
          if (o.atStart) return { ok: true, follow: handGone() };
          const h = held[0]!;
          return {
            ok: false,
            error: execError(
              'native_in_use',
              `conversation ${native} is open in ${h.herdr ? `herdr ${h.herdr.pane}` : h.where} on this machine (pid ${h.pid})${h.agentsIo ? ', run by agents-io for another session' : ''}; nothing was started: close it there, or follow it with aio observe`,
              { nativeId: native, pid: h.pid, where: h.herdr ? `herdr ${h.herdr.pane}` : h.where },
            ),
          };
        }
        if (o.atStart) return { ok: true, follow: handGone() };
        const resumable = driver.findTranscript(this.paneDirs(inst, driver), native, cwd) !== undefined;
        if (!resumable) return { ok: false, error: execError('pane_start_failed', never, detail) };
        return { ok: true, again: { nativeId: native } };
      }
      const handProc = await this.paneProcess({ ...p, step: 'launch', pid: hand.pid, ...(hand.start !== undefined ? { start: hand.start } : {}) }, inst);
      if (handProc.state === 'alive') {
        return {
          ok: true,
          follow: {
            ...(native !== undefined ? { nativeId: native } : {}),
            pid: handProc.pid,
            startSec: handProc.startSec,
            server: hand.server,
            pane: hand.pane,
            ...(hand.terminal ? { terminal: hand.terminal } : {}),
            hand: true,
            ...cursor,
          },
        };
      }
      if (o.atStart && handProc.state === 'unknown') return { ok: false, error: unknown(`the agent in ${where} still runs`) };
      if (o.atStart) return { ok: true, follow: handGone() };
      if (native === undefined) return { ok: false, error: execError('pane_start_failed', never, detail) };
      const resumable = driver.findTranscript(this.paneDirs(inst, driver), native, cwd) !== undefined;
      if (!resumable) return { ok: false, error: execError('pane_start_failed', never, detail) };
      return { ok: true, again: { nativeId: native } };
    }

    const proc = await this.paneProcess(p, inst);
    if ((proc.state === 'never' && (o.atStart || native === undefined)) || (driver.preassignsId && native === undefined)) {
      return { ok: false, error: execError('pane_start_failed', never, detail) };
    }
    const tabRec = this.journal.tabs.get(tabKey(bid, p.cid));
    const humanTyped = Boolean(b?.open && (p.humanTyped || tabRec?.humanTyped));
    const same = (pid: number, startSec?: number): PaneFollow => ({
      ...(native !== undefined ? { nativeId: native } : {}),
      pid,
      ...(startSec !== undefined ? { startSec } : {}),
      server: p.server ?? 'default',
      pane: p.pane!,
      ...(p.terminal ? { terminal: p.terminal } : {}),
      ...(humanTyped ? { humanTyped: true } : {}),
      ...cursor,
    });
    if (proc.state === 'alive') return { ok: true, follow: same(proc.pid, proc.startSec) };
    // Not known whether its process still runs (never an exit): left to the host's reopen, where the held check decides.
    if (o.atStart && proc.state === 'unknown') return { ok: false, error: unknown(`the agent in ${where} still runs`) };
    // The executor's own reopen of one gone meanwhile (or whose pid now runs something else):
    // check whether a hand-opened terminal now holds the conversation (RS-10 / legacy journal recovery),
    // and never re-emit a stale `session.bound` / close notice for a tab that already ended.
    if (o.atStart) {
      if (native !== undefined && this.paneDeps!.held) {
        const held = await this.paneDeps!.held(native, { ...(o.maxAgeMs !== undefined ? { maxAgeMs: o.maxAgeMs } : {}), kind: inst.kind });
        if (held && held.length === 1 && held[0]!.herdr && !held[0]!.agentsIo) {
          return followHandHolder(held[0]!);
        }
      }
  /** Closed/exited/rebound tabs whose process ended: never re-emit their `session.bound` or close notice. */
      const ownerChanged = p.pid !== undefined && b?.obs?.owner !== undefined && !b.obs.owner.startsWith(`pid:${p.pid}:`);
      if (p.ended === true || ownerChanged) {
        return { ok: true, ended: true };
      }
      return { ok: true, follow: { ...same(p.pid!, p.start), gone: true } };
    }
    if (native === undefined) return { ok: false, error: execError('pane_start_failed', never, detail) };
    // Gone (or a start again interrupted before its launch): it can start again only on a conversation the harness wrote.
    const resumable = driver.findTranscript(this.paneDirs(inst, driver), native, cwd) !== undefined;
    if (!resumable && proc.state !== 'unknown') return { ok: false, error: execError('pane_start_failed', never, detail) };
    // The held check (PL-7, PL-9): never a second process on a native id a live process holds.
    const held = await this.paneDeps!.held?.(native, { ...(o.maxAgeMs !== undefined ? { maxAgeMs: o.maxAgeMs } : {}), kind: inst.kind });
    if (held === undefined) return { ok: false, error: unknown(`a process on this machine holds conversation ${native}`) };
    // The launched process itself (its start time could not be confirmed above): followed, never a second one; by pid and, when journaled, start.
    const ours = p.step === 'launch' && p.pane ? held.find((h) => h.pid === p.pid && (p.start === undefined || Math.abs(h.startSec - p.start) <= 1)) : undefined;
    if (ours) return { ok: true, follow: same(ours.pid, ours.startSec) };
    if (proc.state === 'unknown' && !resumable) return { ok: false, error: unknown(`the agent in ${where} still runs`) };
    if (held.length === 1 && held[0]!.herdr && !held[0]!.agentsIo) {
      return followHandHolder(held[0]!);
    }
    if (held.length) {
      const h = held[0]!;
      return { ok: false, error: execError('native_in_use', `conversation ${native} is open in ${h.herdr ? `herdr ${h.herdr.pane}` : h.where} on this machine (pid ${h.pid})${h.agentsIo ? ', run by agents-io for another session' : ''}; nothing was started: close it there, or follow it with aio observe`, { nativeId: native, pid: h.pid, where: h.herdr ? `herdr ${h.herdr.pane}` : h.where }) };
    }
    return { ok: true, again: { nativeId: native } };
  }

  /**
   * Open a pane binding this process does not follow (step 1c; `paneHow` says how), on the
   * instance's pane harness: journaled as the binding (`bind`, its esid kept when it follows the same
   * process), its deliveries looked for again when it follows one. `defer` (a host's `open`): one to
   * start again is journaled (`paneAgain`) and answered with no session, so it holds no harness slot
   * until its `startTurn`. `noTab` (PL-9: a start again asks for at most one tab per open): one to
   * start again is refused instead.
   */
  private async reopenPane(
    bid: string,
    gen: number,
    he: number,
    body: OpenBody,
    b: BindingState | undefined,
    o: { inst?: Instance; args?: Omit<HarnessOpenArgs, 'sessionKey' | 'generation'>; resolution?: Resolution; atStart?: boolean; defer?: boolean; noTab?: boolean; reachToken?: string } = {},
  ): Promise<{ ok: true; how: 'follow' | 'again' | 'ended'; pane?: { server: string; pane: string }; hand?: true } | { ok: false; error: ExecError }> {
    let inst = o.inst;
    let args = o.args;
    let resolution = o.resolution;
    if (!inst || !args) {
      const { resume: _r, ...rest } = body;
      const plan = this.planOpen(rest);
      if (!plan.ok) return plan;
      inst = plan.value.instance;
      args = plan.value.args;
      if (body.namedModel !== undefined) {
        const r = await this.resolveFor(body.namedModel, inst);
        if (!r.ok) return { ok: false, error: modelError(r.error) };
        resolution = r.value;
        const w = await this.withModel(bid, inst, args, body.run, r.value, true);
        if (!w.ok) return w;
        ({ instance: inst, args } = w);
      }
    }
    const driver = this.paneDriver(inst);
    const pin = isObsCursor(b?.obs) ? b.obs.claudePin : undefined;
    if (pin && b?.nativeId && !this.matchesClaudePin(pin, inst, body, b.nativeId)) {
      return { ok: false, error: execError('input_unavailable', `cannot verify the original Claude launch; run claude --resume ${b.nativeId} manually with the original profile; nothing was typed`) };
    }
    const how = await this.paneHow(bid, b, inst, args.cwd, { ...(o.atStart ? { atStart: true } : {}), ...(o.noTab ? {} : { maxAgeMs: o.defer || o.atStart ? 3000 : 0 }) });
    if (!how.ok) return how;
    if (how.ended) return { ok: true, how: 'ended' };
    if (pin && how.follow?.hand && !how.follow.gone && b?.nativeId) {
      const origin = this.observer?.claudeOrigin(`pid:${how.follow.pid}:${how.follow.startSec}`, b.nativeId);
      if (origin?.home !== pin.home || origin.settings !== pin.settings)
        return { ok: false, error: execError('input_unavailable', `cannot verify the terminal holding this conversation; run claude --resume ${b.nativeId} manually with the original profile; nothing was typed`) };
    }
    const p = this.journal.panes.get(bid)!;
    if (how.again && o.noTab) {
      const where = this.paneWhere(bid);
      return { ok: false, error: execError('pane_start_failed', `this session asked herdr for a new tab once since it was opened (${where}: close it if it is empty), and asks at most once per open; nothing was started: run ${driver.resumeHint(how.again.nativeId)} in that tab (it is followed), or open the session again`, { step: 'tab', ...(p.pane ? { pane: p.pane } : {}) }) };
    }
    const nativeId = how.follow?.nativeId ?? how.again?.nativeId;
    if (how.again && o.defer) {
      if (o.reachToken) this.saveSessionToken(bid, o.reachToken);
      // No session until its `startTurn` (no harness slot held by one that is not running).
      await this.closeLive(bid, 'opened to start again');
      if (resolution) this.resolved.set(bid, resolution);
      this.paneShown.delete(bid);
      this.panePlaced.delete(bid);
      this.journal.append({ k: 'bind', bid, esid: randomId('e'), gen, he: Math.max(b?.he ?? 0, he), harness: inst.name, open: body, ...(nativeId !== undefined ? { nativeId } : {}), paneAgain: true });
      const nb = this.journal.bindings.get(bid)!;
      if (!this.durableX.has(bid)) this.durableX.set(bid, nb.lastX);
      if (this.synced && !this.sentX.has(bid)) this.sentX.set(bid, nb.ackX);
      return { ok: true, how: 'again' };
    }
    // A start again launches: with this machine's launch material (a follow launches nothing, and gets none).
    let launch: LaunchMaterialOutcome | undefined;
    if (how.again) {
      await this.evictIdleTabsIfNeeded();
      const lm = await this.withLaunchMaterial(inst, args, 'pane');
      if (!lm.ok) return lm;
      args = lm.args;
      launch = lm.outcome;
    }
    const pending = how.follow && b ? this.openInputs(b) : [];
    const hooks = this.paneHooks(bid, p.cid, inst.kind);
    const opt: PaneOpenOption = {
      pane: body.pane ?? { start: 'turn' },
      ...(pin ? { claudeHome: pin.home } : {}),
      instance: inst,
      // A start again's tab counts against its open (PL-9).
      hooks: how.again ? { ...hooks, tab: (cid) => (this.paneTabbed.add(bid), hooks.tab(cid)) } : hooks,
      input: this.inputPort(bid, pending),
      ...(how.follow ? { follow: how.follow } : {}),
      ...(how.again ? { again: how.again } : {}),
    };
    if (how.again && o.reachToken) {
      this.saveSessionToken(bid, o.reachToken);
    } else if (how.follow && o.reachToken && !this.loadSessionToken(bid)) {
      this.saveSessionToken(bid, o.reachToken);
    }
    const tok = this.loadSessionToken(bid);
    const withEnv = await this.withSessionEnv(bid, inst, inst, args, true, resolution, tok, { skipCredProxy: how.follow !== undefined });
    if (!withEnv.ok) return withEnv;
    const opened = await this.openSession(bid, gen, this.paneInstance(withEnv.instance), { ...withEnv.args, options: { ...withEnv.args.options, [PANE_OPTION]: opt } }, undefined, withEnv.credProxy);
    if (!opened.ok) return opened;
    if (resolution) this.resolved.set(bid, resolution);
    // The closing notice says `exited` (it ran) when it ends; a start again says so once it is `exec`ed.
    this.paneHere.set(bid, how.follow !== undefined);
    if (how.again) this.paneAgainOf.add(bid);
    else this.paneAgainOf.delete(bid);
    if (how.follow?.hand) this.paneShown.set(bid, `herdr ${how.follow.server !== 'default' ? `${how.follow.server} ` : ''}${how.follow.pane}`);
    else this.paneShown.delete(bid);
    this.panePlaced.delete(bid);
    // Its esid is kept only when following the very same live process (or fulfilling a pending `paneAgain` open).
    // Transitioning from an ended/closed tab to a hand-opened terminal mints a fresh esid so stale events from
    // the prior compute binding are strictly distinct on the wire (RS-10).
    const matchesLegacyHandOwner =
      how.follow?.hand === true &&
      p.hand === undefined &&
      b?.obs?.owner !== undefined &&
      b.obs.owner.startsWith(`pid:${how.follow.pid}:`);
    const sameProcess =
      how.follow !== undefined &&
      b !== undefined &&
      !b.ended &&
      (how.follow.hand
        ? (p.hand !== undefined &&
            p.hand.pid === how.follow.pid &&
            (p.hand.start === undefined || how.follow.startSec === undefined || Math.abs(p.hand.start - how.follow.startSec) <= 1)) ||
          matchesLegacyHandOwner
        : p.hand === undefined &&
          p.pid === how.follow.pid &&
          (p.start === undefined || how.follow.startSec === undefined || Math.abs(p.start - how.follow.startSec) <= 1));
    const esid = (sameProcess || p.again === true) && b ? b.esid : randomId('e');
    const handRec: HandPaneRecord | undefined = how.follow?.hand
      ? {
          server: how.follow.server,
          pane: how.follow.pane,
          ...(how.follow.terminal ? { terminal: how.follow.terminal } : {}),
          pid: how.follow.pid,
          ...(how.follow.startSec !== undefined ? { start: how.follow.startSec } : {}),
        }
      : undefined;
    const finalNative = nativeId ?? (opened.nativeId && !opened.nativeId.startsWith('pending:') ? opened.nativeId : undefined);
    this.journal.append({
      k: 'bind',
      bid,
      esid,
      gen,
      he: Math.max(b?.he ?? 0, he),
      harness: inst.name,
      open: body,
      ...(finalNative !== undefined ? { nativeId: finalNative } : {}),
      ...(handRec ? { hand: handRec } : {}),
    });
    const nb = this.journal.bindings.get(bid)!;
    if (!this.durableX.has(bid)) this.durableX.set(bid, nb.lastX);
    if (this.synced && !this.sentX.has(bid)) this.sentX.set(bid, nb.ackX);
    this.opened(nb);
    const live = this.live.get(bid);
    if (sameProcess && live) {
      if (o.defer) this.reofferQuestions(nb, live);
      else this.resumeQuestions(nb);
    }
    this.launchOutcome(nb, launch);
    if (how.follow?.hand && finalNative !== undefined) this.log('info', `pane binding ${bid}: following conversation ${finalNative} in herdr ${how.follow.pane}, started there by another hand`);
    return {
      ok: true,
      how: how.follow ? 'follow' : 'again',
      ...(how.follow ? { pane: { server: how.follow.server, pane: how.follow.pane } } : {}),
      ...(how.follow?.hand ? { hand: true as const } : {}),
    };
  }

  /** True when `bid` currently holds a live or opening harness session in this executor process. */
  hasLiveBinding(bid: string): boolean {
    return this.live.has(bid) || this.opening.has(bid);
  }

  /**
   * At start and on a host's `resume` (step 1c): every pane binding that has not ended and that this
   * process does not follow is followed again from its cursor; one whose terminal UI exited
   * meanwhile has what it wrote read, then ends as an exit does (its deliveries end by their
   * receipts). Nothing is launched or typed here. One opened to start again (`paneAgain`) waits for
   * its `startTurn`; one that cannot be told about now (`ps` silent) or finds no harness slot is left
   * as it is, for the host's reopen or the next `resume`.
   */
  async reopenPanes(): Promise<void> {
    if (!this.paneDeps) return;
    for (const first of [...this.journal.bindings.values()]) {
      const p0 = this.journal.panes.get(first.bid);
      if (!first.open.pane || first.ended || this.live.has(first.bid) || p0?.again || (p0?.step !== 'launch' && !p0?.hand)) continue;
      // On the binding's command chain: never beside a host command that opens it too.
      const r = await this.onChain(first.bid, async () => {
        const b = this.journal.bindings.get(first.bid);
        const pCur = this.journal.panes.get(first.bid);
        if (!b || b.ended || this.live.has(b.bid) || this.opening.has(b.bid) || pCur?.again || (pCur?.step !== 'launch' && !pCur?.hand)) return undefined;
        const pending = this.openInputs(b);
        return { b, pending, r: await this.reopenPane(b.bid, b.gen, b.he, b.open, b, { atStart: true }) };
      });
      if (!r) continue;
      const { b, pending } = r;
      if (r.r.ok) {
        if (r.r.how === 'ended') {
          for (const x of pending)
            this.emit(b, { ts: Date.now(), turnId: x.turnId, level: 'primary', audience: 'status', durability: 'durable', body: { t: 'turn.completed', turnId: x.turnId, status: 'ambiguous', error: { code: 'delivery_unconfirmed', retryable: false, message: 'the executor restarted while this message was typed into the terminal, and the terminal agent is gone; it is not typed again' } } });
          this.emit(b, { ts: Date.now(), level: 'primary', audience: 'status', durability: 'durable', body: { t: 'notice', code: 'other', message: 'the terminal agent exited' } }, { reason: 'the terminal agent exited' });
        }
        continue;
      }
      if (r.r.error.code === 'held_unknown' || r.r.error.code === 'limit_reached') {
        this.log('warn', `pane session ${b.bid} is not followed again yet: ${r.r.error.message}`);
        continue;
      }
      this.log('warn', `pane session ${b.bid} could not be followed again: ${r.r.error.message}`);
      for (const x of pending)
        this.emit(b, { ts: Date.now(), turnId: x.turnId, level: 'primary', audience: 'status', durability: 'durable', body: { t: 'turn.completed', turnId: x.turnId, status: 'ambiguous', error: { code: 'delivery_unconfirmed', retryable: false, message: `the executor restarted while this message went to ${this.paneWhere(b.bid)}, which it cannot follow again; it is not typed again` } } });
      const reason = `the agent in ${this.paneWhere(b.bid)} is not followed any more`;
      this.emit(b, { ts: Date.now(), level: 'primary', audience: 'status', durability: 'durable', body: { t: 'notice', code: 'other', message: reason } }, { reason });
    }
    this.flushNow();
  }

  // ---- closing what it opened (docs/design/session-placement §5.7) -------

  /** The own check's dependencies: herdr, `ps`, the signals (tests replace `alive`, `proc`, `kill`). */
  private closeDeps(): CloseDeps {
    const d = this.paneDeps!;
    return {
      herdr: d.herdr,
      alive: d.alive ?? aliveNotZombie(pidAlive, procState),
      proc: d.proc ?? procStat,
      launched: (t, pid, command, startSec) => this.launchedIn(t, pid, command, startSec),
      kill: d.kill ?? ((pid, sig) => process.kill(pid, sig)),
      children: d.children ?? procChildren,
      log: (level, msg) => this.log(level, msg),
    };
  }

  /**
   * Whether a live process of a close target's pid runs the session's harness (§5.7): in a tab
   * agents-io opened, its launcher (`pane-launch`) too; the harness by its command line or the
   * instance's executable, or the registry file of that pid with the same start; a process a person
   * started (`held`), else by what the driver proves it holds (`proveProcess`). Never a shell.
   */
  private async launchedIn(t: CloseTarget, pid: number, command: string, startSec: number): Promise<boolean> {
    if (!t.held && isLauncherCommand(command)) return true;
    const b = this.journal.bindings.get(t.bid);
    const inst = b ? this.cfg.instances.get(b.harness) : undefined;
    const driver = this.driverForTab(t, inst);
    if (!driver) return harnessOf(command) !== undefined;
    const dirs = driver.dataDirs(inst, this.paneDeps!.env, this.paneDeps!.settings);
    if (driver.matchesLaunched(command, pid, startSec, dirs, inst)) return true;
    if (!t.held || !inst) return false;
    const server = t.pane ? await this.paneDeps!.herdr.check(t.server).catch(() => undefined) : undefined;
    const proof = await driver
      .proveProcess({ pid, startSec, dirs, inst, herdr: this.paneDeps!.herdr, ...(server?.ok ? { server: server.server, paneId: t.pane } : {}) })
      .catch(() => undefined);
    return proof?.nativeId !== undefined;
  }

  /**
   * `applyRun` (feature `run.apply`): a model, effort or mode chosen from the host, typed into the binding's
   * idle terminal now (observed or pane-hosted: one kind of session, decision 68). `deferred` while a turn is
   * open or the terminal takes no typing right now: it is typed before the next message, as without this.
   */
  private async applyRunNow(c: ExecApplyRunCmd, b: BindingState | undefined): Promise<ExecRes> {
    const live = b ? this.live.get(b.bid) : undefined;
    if (!b || !live) return { t: 'res', cid: c.cid, ok: false, error: execError('input_unavailable', `binding ${c.bid} has no live terminal on this machine; nothing was typed`) };
    const session = (this.paneSessionOf(b.bid) ?? (this.retained.get(b.bid) ?? this.servers.get(live.instance))?.server.sessionOf(b.bid)) as { applyRunNow?: (run: ExecApplyRunCmd['run']) => Promise<'applied' | 'deferred'> } | undefined;
    if (!session?.applyRunNow) return this.result(b, c, { ok: false, error: execError('input_unavailable', `${b.harness} runs in no terminal this executor types into; nothing was typed`) });
    try {
      return this.result(b, c, { ok: true, value: { state: await session.applyRunNow(c.run) } });
    } catch (err) {
      const code = (err as { code?: string }).code;
      const detail = (err as { detail?: Record<string, unknown> }).detail;
      return this.result(b, c, { ok: false, error: execError(code === 'input_unavailable' ? 'input_unavailable' : 'agent_blocked', err instanceof Error ? err.message : String(err), detail) });
    }
  }

  /** A host that already rebound the old process sends only resume to its replacement.
   * Join that keep verdict with startup follow in either order, once per live session.
   * A newer host epoch instead confirms through open, after its generation handoff. */
  private readonly keptQuestions = new WeakSet<BindingState>();
  private readonly offeredQuestions = new WeakSet<Live>();

  private resumeQuestions(b: BindingState): void {
    const live = this.live.get(b.bid);
    if (!this.synced || !live || this.opening.has(b.bid) || b.ended || b.he !== this.journal.seenEpoch ||
        !this.keptQuestions.has(b) || this.offeredQuestions.has(live) ||
        !(this.isObserve(b.harness) || this.paneInstances.has(live.instance))) return;
    this.reofferQuestions(b, live);
  }

  private reofferQuestions(b: BindingState, live: Live): void {
    this.offeredQuestions.add(live);
    const turns = new Map<string, string>();
    for (const q of b.obs?.questions ?? []) {
      const req = b.openRequests.get(q.requestId);
      if (q.state === 'pending' && req?.turnId && !req.proxy) turns.set(q.requestId, req.turnId);
    }
    const session = (this.paneSessionOf(b.bid) ?? (this.retained.get(b.bid) ?? this.servers.get(live.instance))?.server.sessionOf(b.bid)) as { reofferQuestions?: (turns: ReadonlyMap<string, string>) => void } | undefined;
    session?.reofferQuestions?.(turns);
  }

  /** A label hint carries no target tab id. Only this host's current journal and live session
   * can supply it. Recheck those identities after every asynchronous ownership probe. */
  paneLabel(change: ExecPaneLabel, port: LinkPort): void {
    const { bid, labelId, server, pane } = change;
    const b = this.journal.bindings.get(bid);
    const p = this.journal.panes.get(bid);
    const session = this.paneSessionOf(bid);
    if (!this.paneDeps || !b?.open.pane || b.open.pane.label !== undefined || p?.step !== 'launch' || !session) return;
    const tab = this.journal.tabs.get(tabKey(bid, p.cid));
    if (!tab?.uuid || tab.labelId !== labelId) return;
    const native = tab.uuid;
    const current = () => this.link === port && this.synced && !this.stopped && !this.draining &&
      !b.ended && !p.ended && !p.left && !p.again && !this.isHandPane(bid) &&
      this.journal.bindings.get(bid) === b && this.journal.panes.get(bid) === p &&
      this.journal.tabs.get(tabKey(bid, p.cid)) === tab && this.paneSessionOf(bid) === session &&
      !this.pendingClose(bid) && p.pane === pane && p.server === server && p.uuid === native &&
      session.startState() === 'started' && session.nativeId() === native &&
      session.pane()?.id === pane && session.pane()?.server === server;
    void this.tabLabels.mirror(this.closeDeps(), this.journal, tab, change, current,
      () => session.confirmsLabel(labelId, native)).catch(() => {
        this.log('debug', 'Skipped a tab label change: ownership or write could not be confirmed');
      });
  }

  /** The live pane session of a binding, if this process follows one. */
  private paneSessionOf(bid: string): PaneSession | undefined {
    const live = this.live.get(bid);
    return live ? this.paneAdapters.get(live.instance)?.sessionFor(bid) : undefined;
  }

  /** A requested close of a binding's tab (any start's, or `tab` only) that has not ended (an exit's grace is no requested close). */
  private pendingClose(bid: string, tab?: string): CloseRecord | undefined {
    for (const c of this.journal.closes.values()) if (c.bid === bid && !c.done && c.why !== 'exited' && (tab === undefined || c.tab === tab)) return c;
    return undefined;
  }

  /**
   * The requested close of a binding's current tab that ended (or is ending) its agent: its
   * session's end is a close, not an exit. One that ended nothing (`abandoned`, or `step:
   * "process"`: the agent outlived it, or was not ours by then) is not: a later exit is an exit.
   * Never matches while following a hand-opened terminal or after the launched tab already ended.
   */
  private closeOf(bid: string): CloseRecord | undefined {
    const p = this.journal.panes.get(bid);
    if (!p || p.hand || p.ended || this.paneShown.has(bid)) return undefined;
    const cid = p.cid;
    let last: CloseRecord | undefined;
    for (const c of this.journal.closes.values()) if (c.bid === bid && c.tab === cid && c.why !== 'exited' && c.done?.result !== 'abandoned' && c.done?.step !== 'process') last = c;
    return last;
  }

  /** A notice in a binding's session about one of its closes (§5.7): what `session.closing` announced did not happen, or not all of it. */
  private closeNotice(bid: string, message: string): void {
    const b = this.journal.bindings.get(bid);
    if (!b) return;
    this.emit(b, { ts: Date.now(), level: 'primary', audience: 'status', durability: 'durable', body: { t: 'notice', code: 'other', message } });
    this.flushNow();
  }

  /**
   * Whether a tab's transcript has not grown for 2 s (a forced close's SIGKILL waits for that, PL-9):
   * the followed session's own reading, else the file itself (its journaled uuid, this binding's
   * Claude Code directories), so a close with no session (an earlier start's, after a restart) waits too.
   */
  private quietOf(t: TabRecord, session: PaneSession | undefined): () => boolean {
    if (session) return () => session.transcriptQuiet();
    const b = this.journal.bindings.get(t.bid);
    const inst = b ? this.cfg.instances.get(b.harness) : undefined;
    const driver = this.driverForTab(t, inst);
    const dirs = driver ? driver.dataDirs(inst, this.paneDeps!.env, this.paneDeps!.settings) : [];
    let last = { size: -1, at: 0 };
    return () => {
      const native = t.uuid ?? b?.nativeId;
      const path = native !== undefined && driver ? driver.findTranscript(dirs, native, b?.open.cwd) : undefined;
      let size = 0;
      try {
        size = path !== undefined ? statSync(path).size : 0;
      } catch {}
      if (size !== last.size) last = { size, at: Date.now() };
      return Date.now() - last.at >= 2000;
    };
  }

  /** `herdr w1:p3` of a tab, its server named when not the default; a held terminal outside herdr: `its terminal`. */
  private static tabWhere(t: { server: string; pane: string }, pane = t.pane): string {
    return pane ? `herdr ${t.server !== 'default' ? `${t.server} ` : ''}${pane}` : 'its terminal';
  }

  /** The hook point (§5.7): `session.closing`, class A, before any signal; names only (PL-1). */
  private emitClosing(b: BindingState, t: TabRecord, pane: string, why: 'archive' | 'close' | 'clean' | 'exited' | 'idle', by?: string): void {
    const nativeId = t.uuid ?? b.nativeId;
    this.emit(b, {
      ts: Date.now(),
      level: 'detail',
      audience: 'status',
      durability: 'durable',
      body: { t: 'session.closing', why, ...(by !== undefined ? { by } : {}), transcript: { instance: b.harness, ...(nativeId !== undefined ? { nativeId } : {}) }, ...(pane ? { pane: { mux: 'herdr', server: t.server, id: pane } } : {}) },
    } as HarnessEvent);
    this.flushNow();
  }

  /** A close's answer from how it ended (a copy of the command after a restart gets it too). */
  private closeOutcome(c: CloseRecord, t?: { server: string; pane: string }): { ok: true; value: unknown } | { ok: false; error: ExecError } {
    const at = t ?? c.held ?? this.journal.tabs.get(tabKey(c.bid, c.tab));
    const where = at ? HostRuntime.tabWhere(at) : 'its herdr tab';
    const pane = at?.pane ? { pane: at.pane, server: at.server } : {};
    // The tab step (decision 68): a terminal agents-io did not open is kept (a retire's or archive's closes when nothing else is in it, decision 85); its own is closed once the agent ended.
    const tab = c.held ? { tab: 'kept' as const } : {};
    const d = c.done;
    if (!d) return { ok: true, value: { state: 'closing', ...pane, ...tab } };
    switch (d.result) {
      case 'closed':
      case 'gone':
      case 'ended':
        return { ok: true, value: { state: 'closed', ...pane, tab: c.held && d.result === 'ended' ? 'kept' : 'closed' } };
      case 'abandoned':
        return { ok: false, error: execError('unknown', `the executor restarted before this close ended the agent in ${where}; nothing was ended: close it again`) };
      case 'kept':
        return { ok: false, error: execError('close_failed', `the agent ended; ${where} stayed open: ${d.why ?? 'it is not agents-io’s to close now'}; close it there`, { step: 'tab', ...pane }) };
      default:
        return d.step === 'process'
          ? { ok: false, error: execError('close_failed', `the agent in ${where} did not end; nothing else was done: close it there`, { step: 'process', ...pane }) }
          : { ok: false, error: execError('close_failed', `the agent ended; ${where} stayed open (${d.why ?? 'herdr did not close it'}): close it there, or aio panes clean`, { step: 'tab', ...pane }) };
    }
  }

  /**
   * `paneClose` (§5.7), in two steps each decided by a fact about what it acts on (decision 68):
   * the agent, wherever it runs in a terminal (a tab this executor opened, a person's it follows, one
   * it adopted: `heldTerminal`), under the same proof of its process, the same refusals, `close`
   * (fsync) and `session.closing`, the same clean end; then the pane close, only of a tab this
   * executor's journal proves it opened (the own check). Never a tab it did not open, never a
   * process it did not prove the session's; never the harness's transcript.
   */
  private async paneClose(c: ExecPaneCloseCmd, b: BindingState | undefined): Promise<ExecRes> {
    const refuse = (error: ExecError): ExecRes => (b ? this.result(b, c, { ok: false, error }) : { t: 'res', cid: c.cid, ok: false, error });
    const headless = 'its agent runs in no terminal on this machine (it runs headless); nothing was closed';
    if (!b) return refuse(execError('pane_unsupported', `no binding ${c.bid} on this machine; nothing was closed`, { reason: 'headless' }));
    const d = this.paneDeps;
    if (!d) return refuse(execError('pane_unsupported', `${headless} (this executor runs no herdr panes)`, { reason: 'headless' }));
    // A copy of a close an earlier process journaled: how it ended, never run again.
    const prior = this.journal.closes.get(c.cid);
    if (prior) return this.result(b, c, this.closeOutcome(prior));
    // The agent runs in a terminal agents-io did not open: ended there, its tab kept. (A `tab` names one of agents-io's own starts.)
    if (c.tab === undefined) {
      const held = this.heldTerminal(b);
      if (held === 'unknown') return refuse(execError('pane_unsupported', `the agent in ${this.paneWhere(b.bid)} runs in a terminal agents-io did not open, and which process it is was never journaled; nothing was ended: end it there`, { reason: 'unproven' }));
      if (held) return this.closeHeld(c, b, held);
    }
    if (!b.open.pane) return refuse(execError('pane_unsupported', headless, { reason: 'headless' }));
    const p = this.journal.panes.get(b.bid);
    const tabCid = c.tab ?? p?.cid;
    const t = tabCid !== undefined ? this.journal.tabs.get(tabKey(b.bid, tabCid)) : undefined;
    if (!t) {
      if (c.tab === undefined) this.deleteSessionToken(b.bid);
      return this.result(b, c, { ok: true, value: { state: 'not_running' } });
    }
    if (this.pendingClose(b.bid, t.cid)) return this.result(b, c, { ok: true, value: { state: 'closing', pane: t.pane, server: t.server } });
    const session = t.cid === p?.cid ? this.paneSessionOf(b.bid) : undefined;
    const deps = this.closeDeps();
    const own = await ownCheck(deps, t);
    if (own.ours === 'unknown') return refuse(execError('herdr_unavailable', `${own.why} on this machine; nothing was closed or ended`, { reason: 'not_running' }));
    if (own.ours === 'gone') {
      this.journal.append({ k: 'tab.gone', bid: t.bid, cid: t.cid });
      if (c.tab === undefined) this.deleteSessionToken(b.bid);
      return this.result(b, c, { ok: true, value: { state: 'not_running' } });
    }
    if (own.ours === 'no') return refuse(execError('pane_unsupported', `${HostRuntime.tabWhere(t, own.pane)} was opened by agents-io, but it cannot prove it its own now: ${own.why}; nothing was closed`, { reason: 'unproven', ...(own.pane ? { pane: own.pane } : {}) }));
    if (own.ours === 'live' && (own.moved || own.terminal !== t.terminal)) this.journal.append({ k: 'tab.moved', bid: b.bid, cid: t.cid, pane: own.pane, terminal: own.terminal }, true);
    if (own.ours === 'live') {
      // The clean-up's `tab` is for a tab with no live agent: a launcher there is ended, an agent never (its session's close does that).
      if (c.tab !== undefined && !(await launcherRuns(deps, t)))
        return refuse(execError('session_busy', `an agent agents-io started still runs in ${HostRuntime.tabWhere(t, own.pane)}; the clean-up ends none: close its session (aio close), or end it there`, { pane: own.pane }));
      const r = session ? await session.closeRefusal(c.force === true, c.cid) : await this.unfollowedRefusal(b, t, own, c.force === true);
      if (r) return refuse(execError(r.code, r.message, { pane: own.pane }));
    }
    this.journal.append({ k: 'close', bid: b.bid, cid: c.cid, tab: t.cid, why: c.why, ...(c.by !== undefined ? { by: c.by } : {}), ...(t.pid !== undefined ? { pid: t.pid } : {}), ...(t.start !== undefined ? { start: t.start } : {}), ...(c.force ? { force: true as const } : {}) }, true);
    if (c.tab === undefined) this.deleteSessionToken(b.bid);
    this.emitClosing(b, t, own.pane, c.why, c.by);
    return this.result(b, c, await this.runClose(this.journal.closes.get(c.cid)!, t, c.force === true));
  }

  /**
   * The terminal agents-io did not open where a binding's agent runs now (decision 68), as a `held`
   * close target: the person's herdr pane a pane binding follows (its `hand` record: pid and start),
   * or the terminal an observe binding adopted (its cursor's `owner` `pid:<pid>:<start>` and pane).
   * Undefined: it runs in a tab this executor opened, or in none; `unknown`: it follows a person's
   * pane whose process was never journaled (never guessed).
   */
  private heldTerminal(b: BindingState): CloseTarget | 'unknown' | undefined {
    const p = this.journal.panes.get(b.bid);
    const kind = this.cfg.instances.get(b.harness)?.kind;
    const target = (pid: number, start: number | undefined, at: { server?: string; pane?: string; terminal?: string } | undefined): CloseTarget => ({
      bid: b.bid,
      cid: `held:${pid}:${start ?? ''}`,
      server: at?.server ?? '',
      pane: at?.pane ?? '',
      ...(at?.terminal ? { terminal: at.terminal } : {}),
      tab: '',
      pid,
      ...(start !== undefined ? { start } : {}),
      ...(kind !== undefined ? { kind } : {}),
      held: true,
    });
    if (p?.hand) return target(p.hand.pid, p.hand.start, p.hand);
    if (this.isHandPane(b.bid)) return 'unknown';
    if (!this.isObserve(b.harness) || b.ended) return undefined;
    const owner = /^pid:(\d+):(\d+)$/.exec(b.obs?.owner ?? '');
    if (!owner) return undefined;
    const at = b.obs?.pane;
    return target(Number(owner[1]), Number(owner[2]), at ? { server: at.server, pane: at.id, ...(at.terminal ? { terminal: at.terminal } : {}) } : undefined);
  }

  /**
   * Step 1 alone (decision 68): end the agent in a terminal agents-io did not open, under the same
   * proof of its process (`liveOurs`), the same refusals (its followed session's, else its registry
   * and one read of its screen), `close` (fsync) with `held`, `session.closing`, and the same clean
   * end (`endProcess`). Its tab is never closed: the person's shell holds it again (`tab: "kept"`).
   */
  private async closeHeld(c: ExecPaneCloseCmd, b: BindingState, t: CloseTarget): Promise<ExecRes> {
    const refuse = (error: ExecError): ExecRes => this.result(b, c, { ok: false, error });
    const where = HostRuntime.tabWhere(t);
    const pane = t.pane ? { pane: t.pane } : {};
    const pending = this.pendingClose(b.bid, t.cid);
    if (pending) return this.result(b, c, this.closeOutcome(pending));
    const deps = this.closeDeps();
    if (!(await liveOurs(deps, t))) {
      if (t.pid !== undefined && (await deps.alive(t.pid)))
        return refuse(execError('pane_unsupported', `the process the agent in ${where} ran as (pid ${t.pid}) is not that agent any more; nothing was ended`, { reason: 'unproven', ...pane }));
      return this.result(b, c, { ok: true, value: { state: 'not_running', ...(t.pane ? { pane: t.pane, server: t.server } : {}) } });
    }
    let own: Extract<Own, { ours: 'live' }> | undefined;
    if (t.pane) {
      const checked = await this.paneDeps!.herdr.check(t.server);
      if (!checked.ok) return refuse(execError('herdr_unavailable', `${checked.message} on this machine; nothing was ended`, { reason: 'not_running' }));
      own = { ours: 'live', server: checked.server, pane: t.pane, terminal: t.terminal ?? '', moved: false };
    }
    const session = this.journal.panes.get(b.bid)?.hand ? this.paneSessionOf(b.bid) : undefined;
    const r = session ? await session.closeRefusal(c.force === true, c.cid) : await this.unfollowedRefusal(b, t, own, c.force === true);
    if (r) return refuse(execError(r.code, r.message, pane));
    const held = { server: t.server, pane: t.pane, ...(t.terminal ? { terminal: t.terminal } : {}), ...(t.kind !== undefined ? { kind: t.kind } : {}) };
    this.journal.append({ k: 'close', bid: b.bid, cid: c.cid, tab: t.cid, why: c.why, ...(c.by !== undefined ? { by: c.by } : {}), pid: t.pid!, start: t.start!, ...(c.force ? { force: true as const } : {}), held }, true);
    this.deleteSessionToken(b.bid);
    this.emitClosing(b, t, t.pane, c.why, c.by);
    return this.result(b, c, await this.runClose(this.journal.closes.get(c.cid)!, t, c.force === true));
  }

  /** The `held` close target of a journaled close (its process and terminal), for a restart that goes on with it. */
  private static heldOf(rec: CloseRecord): CloseTarget | undefined {
    if (!rec.held) return undefined;
    const { server, pane, terminal, kind } = rec.held;
    return { bid: rec.bid, cid: rec.tab, server, pane, ...(terminal ? { terminal } : {}), tab: '', ...(rec.pid !== undefined ? { pid: rec.pid } : {}), ...(rec.start !== undefined ? { start: rec.start } : {}), ...(kind !== undefined ? { kind } : {}), held: true };
  }

  /**
   * The requested `held` close that ended (or is ending) the process a binding's terminal ran
   * (decision 68): its session's end is that close, said so, not an exit. Matched by that process
   * (pid and start), never one that ended nothing (`abandoned`, `step: "process"`).
   */
  private heldCloseOf(b: BindingState): CloseRecord | undefined {
    const hand = this.journal.panes.get(b.bid)?.hand;
    const owner = /^pid:(\d+):(\d+)$/.exec(b.obs?.owner ?? '');
    const proc = hand ? { pid: hand.pid, start: hand.start } : owner ? { pid: Number(owner[1]), start: Number(owner[2]) } : undefined;
    if (!proc) return undefined;
    let last: CloseRecord | undefined;
    for (const c of this.journal.closes.values())
      if (c.bid === b.bid && c.held && c.pid === proc.pid && (proc.start === undefined || c.start === undefined || Math.abs(c.start - proc.start) <= 1) && c.done?.result !== 'abandoned' && c.done?.step !== 'process') last = c;
    return last;
  }

  /**
   * A live agent of ours that this process does not follow (an earlier start's launcher, a binding
   * the host stopped following): its registry's `busy` and one read of its screen decide, as for a
   * followed one; a launcher (agents-io's own failure text) is not read. `force` passes.
   */
  private async unfollowedRefusal(b: BindingState, t: CloseTarget, own: Extract<Own, { ours: 'live' }> | undefined, force: boolean): Promise<{ code: 'session_busy' | 'input_pending'; message: string } | undefined> {
    if (force || t.pid === undefined) return undefined;
    const stat = await this.closeDeps().proc(t.pid);
    if (!t.held && stat && isLauncherCommand(stat.command)) return undefined;
    const where = HostRuntime.tabWhere(t, own?.pane ?? t.pane);
    const inst = this.cfg.instances.get(b.harness);
    const driver = this.driverForTab(t, inst);
    if (inst && driver) {
      const native = t.uuid ?? b.nativeId;
      const proof = await driver
        .proveProcess({
          pid: t.pid,
          ...(t.start !== undefined ? { startSec: t.start } : {}),
          ...(native !== undefined ? { knownNativeId: native } : {}),
          dirs: this.paneDirs(inst, driver),
          inst,
          herdr: this.paneDeps!.herdr,
          ...(own ? { server: own.server, paneId: own.pane } : {}),
        })
        .catch(() => undefined);
      if (proof?.status === 'busy') return { code: 'session_busy', message: `a turn is running in ${where}; stop it, or close with --force` };
    }
    // A terminal outside herdr: its screen cannot be read here, so it may hold typed text.
    const text = own ? await this.paneDeps!.herdr.read(own.server, own.pane) : undefined;
    const screenKind = driver ? driver.screenKind(inst) : 'claude-code';
    const sc = text === undefined ? undefined : readScreen(screenKind, text);
    if (sc?.kind === 'idle' && sc.box === '') return undefined;
    if (sc?.kind === 'working') return { code: 'session_busy', message: `a turn is running in ${where}; stop it, or close with --force` };
    return { code: 'input_pending', message: `someone may be typing in ${where} (${sc?.kind === 'idle' ? 'there is text in its input box' : sc?.kind === 'dialog' ? 'a dialog is open there' : 'its screen could not be read'}); close with --force to discard it` };
  }

  /** Steps 4-5 of a journaled close: end the process (SIGTERM, `close.sig` first), then close its pane (a `held` terminal's never). */
  private async runClose(rec: CloseRecord, t: CloseTarget, force: boolean): Promise<{ ok: true; value: unknown } | { ok: false; error: ExecError }> {
    const deps = this.closeDeps();
    if (t.pid !== undefined && (await liveOurs(deps, t))) {
      const session = this.journal.panes.get(rec.bid)?.cid === t.cid ? this.paneSessionOf(rec.bid) : undefined;
      const ended = await endProcess(deps, t, {
        waitMs: this.paneDeps!.settings.closeWaitMs,
        force,
        quiet: this.quietOf(t, session),
        sig: (sig) => this.journal.append({ k: 'close.sig', bid: rec.bid, cid: rec.cid, sig }, true),
      });
      if (ended === 'unproven') {
        this.journal.append({ k: 'close.done', bid: rec.bid, cid: rec.cid, result: 'kept', step: 'process', why: 'its process is not the session\'s agent any more' }, true);
        this.closeNotice(rec.bid, `the close of ${HostRuntime.tabWhere(t)} ended nothing: its process is not the session's agent any more; the tab stays open`);
        return { ok: false, error: execError('pane_unsupported', `${HostRuntime.tabWhere(t)}: agents-io cannot prove its process the session's agent now; nothing was ended`, { reason: 'unproven' }) };
      }
      if (ended === 'alive') {
        // Left to its end: the pane closes once it ended (watched here), the session ends as an exit does.
        this.watchClose(rec, t);
        return this.closeOutcome(rec, t);
      }
    }
    return this.finishClose(rec, t);
  }

  /**
   * Step 5: the own check again and the pane close, then `close.done`. A `held` terminal stays
   * (`ended`), except after a retire's or an archive's close (decision 85): closed (`closed`) when
   * nothing else is in it (`closeHeldPane`), else kept, with why.
   */
  private async finishClose(rec: CloseRecord, t: CloseTarget): Promise<{ ok: true; value: unknown } | { ok: false; error: ExecError }> {
    if (t.held) {
      const r = rec.why === 'archive' && t.pane ? await this.closeHeldTerminal(t) : undefined;
      if (r && r.result !== 'closed') this.log('info', `close ${rec.cid}: ${HostRuntime.tabWhere(t, r.pane)} stays open: ${r.why ?? r.result}`);
      this.journal.append({ k: 'close.done', bid: rec.bid, cid: rec.cid, result: r?.result === 'closed' ? 'closed' : 'ended', ...(r && r.result !== 'closed' && r.why !== undefined ? { why: r.why } : {}) }, true);
      return this.closeOutcome(this.journal.closes.get(rec.cid)!);
    }
    const r = await closePane(this.closeDeps(), t);
    this.journal.append({ k: 'close.done', bid: rec.bid, cid: rec.cid, result: r.result, ...(r.result === 'failed' ? { step: 'tab' as const } : {}), ...(r.why !== undefined ? { why: r.why } : {}) }, true);
    if (r.result === 'kept' || r.result === 'failed') this.log('warn', `close ${rec.cid}: ${HostRuntime.tabWhere(t, r.pane)} stayed open: ${r.why ?? r.result}`);
    return this.closeOutcome(this.journal.closes.get(rec.cid)!, { server: t.server, pane: r.pane ?? t.pane });
  }

  /** `closeHeldPane`, read again a few times while the shell takes its terminal back (its foreground may still be the agent's for a moment). */
  private async closeHeldTerminal(t: CloseTarget): Promise<Awaited<ReturnType<typeof closeHeldPane>>> {
    let r = await closeHeldPane(this.closeDeps(), t).catch((e: unknown) => ({ result: 'failed' as const, why: e instanceof Error ? e.message : String(e) }));
    for (let i = 0; i < 4 && r.result === 'kept' && /foreground|still runs there/.test(r.why ?? '') && !this.stopped; i++) {
      await new Promise((res) => setTimeout(res, 500));
      r = await closeHeldPane(this.closeDeps(), t).catch((e: unknown) => ({ result: 'failed' as const, why: e instanceof Error ? e.message : String(e) }));
    }
    return r;
  }

  /** A close whose process outlived the wait (or an earlier process's, after its signal): its pane closes once it ended; given up after the wait again. */
  private watchClose(rec: CloseRecord, t: CloseTarget): void {
    const deps = this.closeDeps();
    const until = Date.now() + this.paneDeps!.settings.closeWaitMs;
    const tick = async () => {
      this.closeTimers.delete(rec.cid);
      if (this.stopped || rec.done) return;
      const ours = t.pid !== undefined && (await liveOurs(deps, t));
      if (this.stopped || rec.done) return;
      if (ours) {
        if (Date.now() < until) return void this.closeTimers.set(rec.cid, setTimeout(run, 1000).unref());
        this.journal.append({ k: 'close.done', bid: rec.bid, cid: rec.cid, result: 'failed', step: 'process' }, true);
        this.log('warn', `close ${rec.cid}: the agent in ${HostRuntime.tabWhere(t)} did not end; it stays`);
        this.closeNotice(rec.bid, `the close of ${HostRuntime.tabWhere(t)} gave up: the agent did not end after it was asked to; it still runs there (close it again with --force, or end it there)`);
        return;
      }
      void this.finishClose(rec, t).catch((e: unknown) => this.log('error', `close ${rec.cid}: ${e instanceof Error ? e.message : String(e)}`));
    };
    const run = () => void tick().catch((e: unknown) => this.log('error', `close ${rec.cid}: ${e instanceof Error ? e.message : String(e)}`));
    this.closeTimers.set(rec.cid, setTimeout(run, 1000).unref());
  }

  /**
   * It exited by itself after it was up (§5.7): when it ended cleanly (determined via `driver.exitedCleanly`),
   * `close` with `why: "exited"` and `at`, `session.closing`, and its pane closes after `pane.closeExitedMs`.
   */
  private exitClose(b: BindingState, ended?: { how: PaneEndHow; transcriptPath?: string; hadOpenTurn?: boolean }): void {
    const grace = this.paneDeps?.settings.closeExitedMs;
    if (grace === undefined || grace === false) return;
    const p = this.journal.panes.get(b.bid);
    const t = p ? this.journal.tabs.get(tabKey(b.bid, p.cid)) : undefined;
    if (!t || t.pid === undefined || t.start === undefined || this.isHandPane(b.bid)) return;
    const cid = `e:${t.cid}`;
    if (this.journal.closes.has(cid)) return;
    const inst = this.cfg.instances.get(b.harness);
    const driver = this.driverForTab(t, inst);
    if (!inst || !driver) return;
    const dirs = this.paneDirs(inst, driver);
    const native = t.uuid ?? b.nativeId;
    const transcriptPath = ended?.transcriptPath ?? (native !== undefined ? driver.findTranscript(dirs, native, b.open.cwd) : undefined);
    const hadOpenTurn = ended?.hadOpenTurn ?? false;
    if (!driver.exitedCleanly({ pid: t.pid, dirs, ...(transcriptPath ? { transcriptPath } : {}), hadOpenTurn })) return;
    this.journal.append({ k: 'close', bid: b.bid, cid, tab: t.cid, why: 'exited', pid: t.pid, start: t.start, at: Date.now() + grace }, true);
    this.emitClosing(b, t, t.pane, 'exited');
    this.armExitClose(this.journal.closes.get(cid)!);
  }

  /**
   * Its terminal left this binding's conversation (a `/clear`, a `/resume`; decision 68): the tab of
   * its current start is forgotten (`tab.gone` `left`), so a later archive or close of this session
   * signals nothing and closes no pane, and its reopen starts this conversation again (`--resume`,
   * step 1c) instead of following that process. A hand-opened terminal was never its tab.
   */
  private leaveTab(bid: string): void {
    const p = this.journal.panes.get(bid);
    if (!p || p.hand !== undefined || this.paneShown.has(bid)) return;
    this.journal.append({ k: 'tab.gone', bid, cid: p.cid, left: true }, true);
  }

  /** Number of non-closing pane tabs open for this host (used by `pane.maxOpenTabs`). */
  openTabCount(): number {
    let n = 0;
    for (const t of this.journal.tabs.values()) {
      if (!this.pendingClose(t.bid, t.cid)) n += 1;
    }
    return n;
  }

  /**
   * Candidate host-opened tabs eligible for idle auto-close or LRU eviction, sorted oldest activity first.
   * Excludes `humanTyped` tabs, hand-started tabs, tabs with active turns or open requests, and tabs already closing.
   */
  eligibleIdleTabs(now = Date.now(), minIdleMs = 0): Array<{ bid: string; lastActivityAt: number }> {
    if (!this.paneDeps) return [];
    const out: Array<{ bid: string; lastActivityAt: number }> = [];
    for (const p of this.journal.panes.values()) {
      const b = this.journal.bindings.get(p.bid);
      if (!b || b.ended || !b.open.pane || this.isHandPane(b.bid)) continue;
      const t = this.journal.tabs.get(tabKey(b.bid, p.cid));
      if (!t || t.humanTyped || p.humanTyped) continue;
      if (this.pendingClose(b.bid, t.cid)) continue;
      if (this.journal.hasOpenTurn(b) || b.openRequests.size > 0) continue;
      const session = this.paneSessionOf(b.bid);
      if (session?.isHumanTyped || session?.hasOpenTurn) continue;
      const last = session?.lastActivity ?? t.at ?? 0;
      if (minIdleMs > 0 && now - last < minIdleMs) continue;
      out.push({ bid: b.bid, lastActivityAt: last });
    }
    out.sort((a, b) => a.lastActivityAt - b.lastActivityAt);
    return out;
  }

  /**
   * Close one eligible idle tab on its binding's command chain, re-checking idle age (when requested),
   * `humanTyped`, open turns/requests, `ownCheck`, and `closeRefusal(false)`.
   */
  async tryAutoCloseIdleTab(bid: string, checkIdleAge: boolean): Promise<boolean> {
    if (!this.paneDeps || this.draining || this.stopped) return false;
    return this.onChain(bid, async () => {
      if (!this.paneDeps || this.draining || this.stopped) return false;
      const b = this.journal.bindings.get(bid);
      if (!b || b.ended || !b.open.pane || this.isHandPane(bid)) return false;
      const p = this.journal.panes.get(bid);
      const t = p ? this.journal.tabs.get(tabKey(bid, p.cid)) : undefined;
      if (!t || t.humanTyped || p?.humanTyped) return false;
      if (this.pendingClose(bid, t.cid)) return false;
      if (this.journal.hasOpenTurn(b) || b.openRequests.size > 0) return false;
      const session = this.paneSessionOf(bid);
      if (session?.isHumanTyped || session?.hasOpenTurn) return false;
      const idleMs = this.paneDeps.settings.closeIdleMs;
      const last = session?.lastActivity ?? t.at ?? 0;
      if (checkIdleAge) {
        if (idleMs === false || Date.now() - last < idleMs) return false;
      }
      const deps = this.closeDeps();
      const own = await ownCheck(deps, t);
      if (own.ours === 'gone') {
        this.journal.append({ k: 'tab.gone', bid: t.bid, cid: t.cid });
        return false;
      }
      if (own.ours === 'unknown' || own.ours === 'no') return false;
      if (own.ours === 'live') {
        const refusal = session
          ? await session.closeRefusal(false, `idle:${t.cid}:${Date.now()}`)
          : await this.unfollowedRefusal(b, t, own, false);
        if (refusal) return false;
      }
      const cid = `idle:${t.cid}:${Date.now()}`;
      const pane = own.ours === 'live' || own.ours === 'exited' ? own.pane : t.pane;
      this.journal.append(
        {
          k: 'close',
          bid,
          cid,
          tab: t.cid,
          why: 'idle',
          ...(t.pid !== undefined ? { pid: t.pid } : {}),
          ...(t.start !== undefined ? { start: t.start } : {}),
        },
        true,
      );
      this.deleteSessionToken(bid);
      this.emitClosing(b, t, pane, 'idle');
      const r = await this.runClose(this.journal.closes.get(cid)!, t, false);
      return r.ok;
    });
  }

  private async sweepIdleTabs(): Promise<void> {
    const idleMs = this.paneDeps?.settings.closeIdleMs;
    if (!this.paneDeps || idleMs === false || this.draining || this.stopped) return;
    const candidates = this.eligibleIdleTabs(Date.now(), idleMs);
    for (const c of candidates) {
      if (this.draining || this.stopped) break;
      await this.tryAutoCloseIdleTab(c.bid, true);
    }
  }

  private async evictIdleTabsIfNeeded(): Promise<void> {
    const max = this.paneDeps?.settings.maxOpenTabs;
    if (max === undefined || max === false) return;
    const count = () => (this.totalOpenTabsCb ? this.totalOpenTabsCb() : this.openTabCount());
    const evictOne = async (triedLocal: Set<string>): Promise<boolean> => {
      if (this.evictOldestIdleTabCb) return this.evictOldestIdleTabCb();
      for (const c of this.eligibleIdleTabs()) {
        if (triedLocal.has(c.bid)) continue;
        triedLocal.add(c.bid);
        if (await this.tryAutoCloseIdleTab(c.bid, false)) return true;
      }
      return false;
    };
    const triedLocal = new Set<string>();
    while (count() >= max) {
      const evicted = await evictOne(triedLocal);
      if (!evicted) {
        this.log('warn', `open tabs (${count()}) reached pane.maxOpenTabs (${max}), but no eligible idle tab can be closed`);
        break;
      }
    }
  }

  private armExitClose(rec: CloseRecord): void {
    const t = this.journal.tabs.get(tabKey(rec.bid, rec.tab));
    if (!t) {
      this.journal.append({ k: 'close.done', bid: rec.bid, cid: rec.cid, result: 'gone' }, true);
      return;
    }
    const fire = () => {
      this.closeTimers.delete(rec.cid);
      if (this.stopped || rec.done) return;
      void this.finishClose(rec, t).catch((e: unknown) => this.log('error', `close ${rec.cid}: ${e instanceof Error ? e.message : String(e)}`));
    };
    this.closeTimers.set(rec.cid, setTimeout(fire, Math.max(0, (rec.at ?? 0) - Date.now())).unref());
  }

  /**
   * At start (§5.7): every close an earlier process left. An exit's grace is armed again (at once
   * when past). A requested close without a signal is given up (`abandoned`, a notice: nothing was
   * ended, and whatever happened in the tab since is not checked again); one with a signal is
   * finished: its pane closes once the process ended, no signal again, nothing typed.
   */
  resumeCloses(): void {
    if (!this.paneDeps) return;
    for (const rec of this.journal.closes.values()) {
      if (rec.done) continue;
      if (rec.why === 'exited') {
        this.armExitClose(rec);
        continue;
      }
      const t = HostRuntime.heldOf(rec) ?? this.journal.tabs.get(tabKey(rec.bid, rec.tab));
      if (!rec.sig || !t) {
        this.journal.append({ k: 'close.done', bid: rec.bid, cid: rec.cid, result: rec.sig ? 'gone' : 'abandoned' }, true);
        // `aio exec panes clean`'s own closes (no session asked, nothing to end) say nothing to a session.
        const b = this.journal.bindings.get(rec.bid);
        if (b && !rec.sig && rec.why !== 'clean') this.emit(b, { ts: Date.now(), level: 'primary', audience: 'status', durability: 'durable', body: { t: 'notice', code: 'other', message: `the close of ${t ? HostRuntime.tabWhere(t) : 'its herdr tab'} was given up: the executor restarted before it ended the agent; nothing was ended (close it again)` } });
        continue;
      }
      this.watchClose(rec, t);
    }
  }

  /** `pane.tabs` (§5.7): the journal's tabs herdr still lists, with their state now; one at a time per server, read only. */
  private async paneTabs(): Promise<ExecPaneTab[]> {
    const deps = this.closeDeps();
    const out: ExecPaneTab[] = [];
    for (const t of [...this.journal.tabs.values()]) {
      const own = await deps.herdr.serial(t.server, () => ownCheck(deps, t));
      const pending = this.pendingClose(t.bid, t.cid);
      if (own.ours === 'gone') {
        // herdr removed it by itself, nothing of ours runs there: forgotten (never asked about again).
        if (!pending) this.journal.append({ k: 'tab.gone', bid: t.bid, cid: t.cid });
        continue;
      }
      const b = this.journal.bindings.get(t.bid);
      const current = b !== undefined && !b.ended && this.journal.panes.get(t.bid)?.cid === t.cid;
      const pane = own.ours === 'live' || own.ours === 'exited' ? own.pane : own.ours === 'no' ? (own.pane ?? t.pane) : t.pane;
      const humanTyped = Boolean(t.humanTyped || (b && this.paneSessionOf(t.bid)?.isHumanTyped));
      const base = {
        bid: t.bid,
        cid: t.cid,
        server: t.server,
        pane,
        ...(t.label !== undefined ? { label: t.label } : {}),
        current,
        ...(t.at !== undefined ? { since: t.at } : {}),
        ...(humanTyped ? { humanTyped: true } : {}),
      };
      if (pending) out.push({ ...base, state: 'closing', closable: false });
      // A live agent: closed only by its session's close (`current`); an earlier start's launcher (no agent yet) by the clean-up's `tab`.
      else if (own.ours === 'live') {
        const closable = current || (await launcherRuns(deps, t));
        out.push({ ...base, state: 'running', closable, ...(closable ? {} : { why: 'an agent agents-io started still runs there, not followed now: aio close <its session> ends it, or end it there' }) });
      }
      else if (own.ours === 'exited') out.push({ ...base, state: 'exited', closable: true });
      else out.push({ ...base, state: 'kept', closable: false, why: own.why });
    }
    return out;
  }

  // ---- typed input (docs/design/observe-only §5.3, §5.4) ------------------

  /** The journal port of a binding's typed input: each step on disk (fsync) before its bytes. */
  private inputPort(bid: string, resume?: InputState[]): InputOption {
    return {
      step: (st) => {
        // Stopping: no new intent and no Enter; a paste already sent is still recorded (a restart then says it may be in the box).
        if (this.stopped && st.step !== 'pasted') throw Object.assign(new Error(`the executor is stopping${st.step === 'intent' ? '; nothing was typed' : ''}`), { code: 'input_unavailable' });
        this.journal.append({ k: 'input', bid, ...st }, true);
      },
      key: (cid, key) => {
        // A card's or a stop's key (OV-5): on disk before it is pressed; none while stopping.
        if (this.stopped) throw Object.assign(new Error('the executor is stopping; nothing was pressed'), { code: 'stale_request' });
        this.journal.append({ k: 'key', bid, cid, key }, true);
      },
      keyed: (cid) => this.journal.isKeyed(bid, cid),
      requestTurn: (id) => this.journal.bindings.get(bid)?.openRequests.get(id)?.turnId,
      cards: () => this.hostFeatures.has(EXEC_HOST_FEATURES.respond),
      ...(resume?.length ? { resume } : {}),
    };
  }

  /** Deliveries of a binding whose host turn is open: what a reopen looks for (a result `accepted` keeps its mapping). */
  private openInputs(b: BindingState): InputState[] {
    return [...b.inputs.values()].filter((x) => {
      const t = b.turns.get(x.turnId);
      return t !== undefined && isOpen(t) && (x.res === undefined || x.res.state === 'accepted');
    });
  }

  // ---- observe (docs/design/observe-only §2.5, §4.6) ----------------------

  private isObserve(harness: string): boolean {
    return this.cfg.instances.get(harness)?.mode === 'observe';
  }

  private pinClaude(origin: ClaudeOrigin, requested?: string): ObsCursor['claudePin'] {
    const deps = this.paneDeps;
    if (!deps) return undefined;
    const candidates = [...this.cfg.instances.values()].filter((inst) => inst.kind === 'claude-code' && inst.mode !== 'observe');
    const matches = candidates.filter((inst) => {
      const home = claudeLaunchHome(inst, deps.env);
      const settings = (inst.launch as { settings?: unknown } | undefined)?.settings;
      return home && realOr(home) === origin.home && (settings === undefined ? !origin.settings : typeof settings === 'string' && launchPathKey(settings) === origin.settings);
    });
    let inst = matches.length === 1 ? matches[0] : undefined;
    if (!matches.length) {
      const bases = candidates.filter((base) => {
        const launch = base.launch as { configDir?: string; settings?: unknown } | undefined;
        const home = claudeLaunchHome(base, deps.env);
        return !launch?.settings && ((!launch?.configDir && !base.env.CLAUDE_CONFIG_DIR) || (home && realOr(home) === origin.home));
      });
      inst = bases.length === 1 ? bases[0] : undefined;
    }
    if (!inst || inst.unavailable) return undefined;
    return { ...origin, harness: inst.name, launcher: launchPathKey(paneDriverFor('claude-code')!.executablePath(inst) ?? 'claude'), ...(requested || !matches.length ? { viaProvider: true } : {}) };
  }

  private pinnedProvider(origin: ClaudeOrigin, requested?: string): string | undefined {
    const providers = findProviders(providerContextOf(this.cfg, this.stateDir, this.env)).filter((candidate) => {
      if (candidate.report.kind !== 'claude-code' || candidate.homeAbs !== origin.home || candidate.report.broken) return false;
      if (requested && requested !== candidate.report.id) return false;
      const file = candidate.fileAbs;
      if (origin.settings) return !!file && !!candidate.addedAs?.length && launchPathKey(file) === origin.settings;
      return !file || realOr(file) === realOr(join(origin.home, 'settings.json'));
    });
    return providers.length === 1 ? providers[0]!.report.id : undefined;
  }

  private matchesClaudePin(pin: NonNullable<ObsCursor['claudePin']>, inst: Instance, body: OpenBody, native: string): boolean {
    const home = claudeLaunchHome(inst, this.paneDeps!.env);
    const settings = (inst.launch as { settings?: unknown } | undefined)?.settings;
    if (inst.kind !== 'claude-code' || inst.name !== pin.harness || !!body.run.provider !== !!pin.viaProvider || !home || realOr(home) !== pin.home) return false;
    if (body.run.env && ('CLAUDE_CONFIG_DIR' in body.run.env || 'HOME' in body.run.env)) return false;
    if (launchPathKey(paneDriverFor('claude-code')!.executablePath(inst) ?? 'claude') !== pin.launcher) return false;
    if (settings === undefined ? pin.settings !== undefined : typeof settings !== 'string' || launchPathKey(settings) !== pin.settings || !existsSync(settings)) return false;
    return findClaudeTranscriptInDirs([home], native, body.cwd) !== undefined;
  }

  /**
   * An observed terminal agent exited (decision 68: a session the host started and one it follows
   * from a terminal a person opened are one kind): its binding becomes a pane binding of the same
   * kind that starts again, exactly as a pane binding whose terminal UI exited is opened to start
   * again (`reopenPane`'s `defer`): `bind` with `paneAgain` on a pane-capable instance of that kind,
   * its bid, gen and esid kept, with the directory it ran in, the home its conversation is kept in
   * (an instance that starts from there, else that home's provider as `run.provider`) and the herdr
   * pane it ran in (`hand`). Its next `startTurn` resumes the conversation in one new herdr tab
   * (`startTurn` → `reopenPane`); from then on it is a pane binding like any other. Refused only for
   * what this machine cannot do (`why`, actionable); `gone`: there is no conversation to start again.
   */
  private observedAgain(b: BindingState): { ok: true; hint: string } | { ok: false; why: string; gone?: true } {
    const native = b.nativeId;
    const kind = this.cfg.instances.get(b.harness)?.kind as ObservedKind | undefined;
    if (native === undefined || kind === undefined) return { ok: false, gone: true, why: 'its conversation is not known' };
    if (isDesktopOwner(b.obs?.owner)) return { ok: false, why: DESKTOP_REOPEN };
    const pin = kind === 'claude-code' && isObsCursor(b.obs) && b.obs.nativeId === native ? b.obs.claudePin : undefined;
    const manualId = /^[A-Za-z0-9][A-Za-z0-9-]{0,127}$/.test(native) ? native : '<session-id>';
    const manual = `cannot verify its original Claude launcher, home and profile: run claude --resume ${manualId} manually from the original directory with that profile`;
    if (kind === 'claude-code' && !pin) return { ok: false, why: manual };
    const transcript = pin ? this.observer?.discovery.pinnedClaudeTranscript(pin.home, native, b.obs?.cwd) : this.observer?.discovery.findTranscript(native, kind);
    if (pin && !transcript) return { ok: false, why: manual };
    if (transcript === undefined) return { ok: false, gone: true, why: `its conversation ${native} is gone from this machine` };
    const d = this.paneDeps;
    if (!d) return { ok: false, why: `this executor opens no herdr tabs (its config ${this.cfg.path} has no pane section, or the launcher cannot run here): add one, then send again` };
    const driverKind = kind === 'agy' ? 'acp' : kind;
    const driver = paneDriverFor(driverKind);
    const insts = driver ? [...this.cfg.instances.values()].filter((i) => i.mode !== 'observe' && !i.unavailable && i.kind === driverKind && (d.settings.kinds as string[]).includes(i.kind) && driver.supports(i).ok) : [];
    if (pin && !insts.length) return { ok: false, why: manual };
    if (!driver || !insts.length) return { ok: false, why: `no ${kind} harness in ${this.cfg.path} runs in a herdr tab (pane.kinds: ${d.settings.kinds.join(', ') || 'none'}): add one, then send again` };
    // The home its conversation is kept in: an instance that starts from that home, else that home's provider.
    const real = realOr(transcript);
    const holds = (dir: string | undefined) => dir !== undefined && real.startsWith(`${realOr(dir)}${sep}`);
    const own = (i: Instance) => driver.dataDirs(i, d.env, { ...d.settings, claudeConfigDirs: [], codexHomes: [], agyHomes: [] })[0];
    const homes = pin ? [] : findProviders(providerContextOf(this.cfg, this.stateDir, this.env))
      .filter((p) => p.report.kind === kind && holds(p.homeAbs))
      .sort((x, y) => x.report.id.length - y.report.id.length);
    let inst = pin ? insts.find((candidate) => candidate.name === pin.harness) : insts.find((i) => {
      const o = own(i);
      return o !== undefined ? holds(o) : homes.some((p) => p.defaultHome);
    });
    if (pin && !inst) return { ok: false, why: manual };
    let provider = pin?.viaProvider ? this.pinnedProvider(pin, b.open.run.provider) : undefined;
    if (pin?.viaProvider && !provider) return { ok: false, why: manual };
    if (!inst && homes[0]) {
      inst = insts[0]!;
      provider = homes[0].report.id;
    }
    if (!inst) return { ok: false, why: `its conversation (${transcript}) is kept in a home no ${kind} harness here starts from: add that home as a provider (aio providers add <home>), then send again` };
    const cwd = b.obs?.cwd ?? transcriptCwd(transcript);
    if (cwd === undefined) return { ok: false, why: `the directory it ran in is not known: run ${driver.resumeHint(native)} there in a terminal` };
    const { provider: _p, ...run } = b.open.run;
    const body: OpenBody = { harness: inst.name, cwd, run: { ...run, ...(provider !== undefined ? { provider } : {}) }, pane: { start: 'turn' } };
    const plan = this.planOpen(body);
    if (!plan.ok) return { ok: false, why: pin ? manual : plan.error.message };
    if (pin && !this.matchesClaudePin(pin, plan.value.instance, body, native)) return { ok: false, why: manual };
    if (!pin && driver.findTranscript(this.paneDirs(plan.value.instance, driver), native, plan.value.args.cwd) === undefined)
      return { ok: false, why: `${inst.name} does not find conversation ${native} where it starts from: add its home as a provider (aio providers add <home>), then send again` };
    const owner = /^pid:(\d+):(\d+)$/.exec(b.obs?.owner ?? '');
    const at = b.obs?.pane;
    const hand: HandPaneRecord | undefined = at && owner ? { server: at.server, pane: at.id, ...(at.terminal ? { terminal: at.terminal } : {}), pid: Number(owner[1]), start: Number(owner[2]) } : undefined;
    this.journal.append({ k: 'bind', bid: b.bid, esid: b.esid, gen: b.gen, he: b.he, harness: inst.name, open: body, nativeId: native, paneAgain: true, ...(hand ? { hand } : {}) });
    this.observeExited.delete(b.bid);
    this.paneShown.delete(b.bid);
    this.panePlaced.delete(b.bid);
    this.paneTabbed.delete(b.bid);
    this.paneTyped.delete(b.bid);
    this.typedAhead.delete(b.bid);
    return { ok: true, hint: driver.resumeHint(native) };
  }

  /**
   * After an observed terminal agent exited (its harness session closed, or found gone at a reopen):
   * startable again (`observedAgain`), said by a notice and `session.state idle` (a message the host
   * holds for the terminal is sent again), never `closed`; not yet, why, once, the binding kept for
   * its next try; no conversation to start again: false (the caller ends it).
   */
  private observeExitedNow(b: BindingState, said = 'the terminal agent exited'): boolean {
    const again = this.observedAgain(b);
    if (!again.ok && again.gone) return false;
    const note = (message: string) => this.emit(b, { ts: Date.now(), level: 'primary', audience: 'status', durability: 'durable', body: { t: 'notice', code: 'other', message } });
    if (again.ok) {
      note(`${said}; the next message starts it again in a new herdr tab (${again.hint})`);
      this.emit(b, { ts: Date.now(), level: 'debug', audience: 'status', durability: 'durable', body: { t: 'session.state', state: 'idle' } });
    } else if (this.observeExited.get(b.bid) !== again.why) {
      this.observeExited.set(b.bid, again.why);
      if (isDesktopOwner(b.obs?.owner) && b.nativeId) {
        // Retain the chat and its cursor while its writer is unavailable. The next live binding
        // reports the actual capabilities of the reconnected thread.
        this.emit(b, { ts: Date.now(), level: 'primary', audience: 'status', durability: 'durable', body: {
          t: 'session.bound', nativeId: b.nativeId,
          observe: { client: 'codex-app', where: 'Codex App', fidelity: 'transcript', input: 'none', answers: 'none', interrupt: 'none', note: DESKTOP_REOPEN },
        } });
        note(DESKTOP_REOPEN);
      } else note(`${said}; it cannot start again here yet: ${again.why}`);
    }
    return true;
  }

  /** A dormant desktop binding holds no harness slot or file watcher. Re-follow it as soon as
   * the exact home and conversation reappear, without waiting for the next host message. */
  private returningDesktop(): boolean {
    if (!this.observeExited.size || !this.observer || this.observer.failed) return false;
    const owners = new Set<string>();
    for (const bid of this.observeExited.keys()) {
      const b = this.journal.bindings.get(bid);
      if (b && !b.ended && isDesktopOwner(b.obs?.owner)) owners.add(b.obs.owner);
    }
    if (owners.size) return this.observer.discovery.latestEntries().some(e => e.bound && owners.has(e.owner));
    return false;
  }

  /** True when the current host link advertised `feature` in `welcome.features`. */
  hasHostFeature(feature: string): boolean {
    return this.hostFeatures.has(feature);
  }

  /**
   * Synchronously flush `{ t: 'observed' }` on the active link ahead of a witnessed `ExecRpc`
   * when the link is behind, bypassing the 2 s `sendObserved()` throttle so the host sees
   * the proved entry and its current freshness before `rpc` arrives.
   */
  flushObservedIfNeeded(minRev?: number): boolean {
    const link = this.link;
    if (!link || !this.synced || !this.observer || !this.observedBehind(minRev)) return false;
    clearTimeout(this.observedTimer);
    this.observedTimer = undefined;
    link.send(this.observedFrame());
    return true;
  }

  /** The `observed` frame when the list, or whether it is stale, changed since this link last had it, at most every 2 s. */
  private sendObserved(): void {
    const link = this.link;
    if (!link || !this.synced || !this.observer || !this.observedBehind() || this.observedTimer) return;
    const wait = this.lastObservedAt + EXEC_OBSERVED_LIMITS.minMs - Date.now();
    if (wait > 0) {
      this.observedTimer = setTimeout(() => {
        this.observedTimer = undefined;
        this.sendObserved();
      }, wait);
      this.observedTimer.unref();
      return;
    }
    link.send(this.observedFrame());
  }

  /** Observed entries capped to the host's advertised limit (`observed.512` or legacy 64) and frame budget. */
  private observedEntries(forHello: boolean) {
    const maxEntries = this.hostFeatures.has(EXEC_HOST_FEATURES.observed512) ? EXEC_OBSERVED_LIMITS.maxEntries : EXEC_OBSERVED_LEGACY_MAX_ENTRIES;
    const maxBytes = Math.max(4_096, Math.floor(this.maxFrame * (forHello ? 0.5 : 0.85)));
    return this.observer!.entries({ maxEntries, maxBytes });
  }

  /**
   * Reopen the observe bindings whose sessions are not open in this process (at start, and on a
   * host's `resume` that keeps them): from the last cursor, so nothing is sent twice. Already-ended
   * observe bindings whose final events and command results were acked are forgotten first; one that
   * cannot be reopened (its terminal agent exited and its transcript is gone) ends with `closed`.
   */
  async reopenObserved(): Promise<void> {
    if (this.draining || this.stopped) return;
    if (this.reopenInFlight) {
      this.reopenAgain = true;
      return this.reopenInFlight;
    }
    const run = (async () => {
      try {
        if (this.waitObserverReady) {
          await this.waitObserverReady();
        }
        if (this.draining || this.stopped) return;
        do {
          if (this.draining || this.stopped) break;
          this.reopenAgain = false;
          await this.runReopenObservedOnce();
        } while (this.reopenAgain);
      } finally {
        this.reopenInFlight = undefined;
        this.reopenAgain = false;
      }
    })();
    this.reopenInFlight = run;
    return run;
  }

  private async runReopenObservedOnce(): Promise<void> {
    this.pruneEndedBindings(true);
    // Pane bindings (step 1c) first: their own reopen.
    await this.reopenPanes().catch((e: unknown) => this.log('error', `following pane sessions again: ${e instanceof Error ? e.message : String(e)}`));
    let pendingRetry = false;
    const toReopen = [...this.journal.bindings.values()].filter(
      (b) => this.isObserve(b.harness) && !b.ended && !this.live.has(b.bid) && !this.opening.has(b.bid),
    );
    if (toReopen.length > 0) {
      await this.observer?.snapshot(0).catch(() => undefined);
    }
    for (const b of toReopen) {
      if (this.draining || this.stopped) break;
      if (!this.isObserve(b.harness) || b.ended || this.live.has(b.bid) || this.opening.has(b.bid)) continue;
      if (b.nativeId === undefined) {
        this.emit(b, { ts: Date.now(), level: 'primary', audience: 'status', durability: 'durable', body: { t: 'notice', code: 'other', message: GONE_EXIT } }, { reason: GONE_EXIT });
        continue;
      }
      const drivenOwner = this.liveNonObserveForNative(b.nativeId, b.bid);
      if (drivenOwner !== undefined) {
        this.log(
          'warn',
          `observed session ${b.bid} skipped on reopen: live host-driven binding ${drivenOwner.bid} already owns conversation ${b.nativeId}`,
        );
        continue;
      }
      const inst = this.cfg.instances.get(b.harness)!;
      const cursor = this.journal.observeCursor(b, b.harness, b.nativeId);
      const pending = this.openInputs(b);
      const options = {
        ...(cursor ? { [OBSERVE_CURSOR_OPTION]: cursor } : {}),
        [OBSERVE_REOPEN_OPTION]: true,
        [INPUT_OPTION]: this.inputPort(b.bid, pending),
      };
      // Like pane follow, serialize question restore with a concurrent host open.
      // Otherwise two readers can replace each other while sharing the opening buffer.
      const follow = async () => {
        if (this.stopped || this.draining || this.journal.bindings.get(b.bid) !== b || b.ended ||
            this.live.has(b.bid) || this.opening.has(b.bid)) return;
        const result = await this.openSession(b.bid, b.gen, inst, { cwd: '/', run: runFor(b.open.run, inst), resume: b.nativeId, options });
        if (result.ok) {
          this.opened(b);
          this.resumeQuestions(b);
        }
        return result;
      };
      const opened = cursor?.questions?.some(q => q.state === 'pending')
        ? await this.onChain(b.bid, follow)
        : await follow();
      if (!opened || opened.ok) continue;
      if (this.observer?.failed || opened.error.code === 'observe_unavailable') {
        pendingRetry = true;
        this.log('warn', `observed session ${b.bid} could not be reopened right now (${opened.error.message}); will retry`);
        continue;
      }
      this.log('warn', `observed session ${b.bid} could not be reopened: ${opened.error.message}`);
      // Its typed inputs' turns (left open by `settleOrphans` for this reopen) end here: never typed again.
      for (const x of pending)
        this.emit(b, { ts: Date.now(), turnId: x.turnId, level: 'primary', audience: 'status', durability: 'durable', body: { t: 'turn.completed', turnId: x.turnId, status: 'ambiguous', error: { code: 'delivery_unconfirmed', retryable: false, message: 'the executor restarted while this message was typed into the terminal, and the terminal agent is gone; it is not typed again' } } });
      // Gone meanwhile: startable again where its conversation is (decision 68), else ended.
      if (this.observeExitedNow(b)) continue;
      this.emit(b, { ts: Date.now(), level: 'primary', audience: 'status', durability: 'durable', body: { t: 'notice', code: 'other', message: GONE_EXIT } }, { reason: GONE_EXIT });
    }
    this.observeReopenPending = pendingRetry;
    this.pruneEndedBindings();
    this.flushNow();
  }

  /** A live non-observe binding (pane or headless) already holding `nativeId` (single-writer guard). */
  private liveNonObserveForNative(nativeId: string, excludeBid?: string) {
    for (const x of this.journal.bindings.values()) {
      if (x.bid === excludeBid || x.ended || this.isObserve(x.harness)) continue;
      if (!this.live.has(x.bid)) continue;
      if (x.nativeId === nativeId) return x;
    }
    return undefined;
  }

  /**
   * Live non-observe bindings held for this host (for an explicitly configured `limits.maxBindings`;
   * absent by default = unlimited). Observe bindings and ended bindings are never counted or refused.
   */
  private liveBindingCount(): number {
    let n = 0;
    for (const b of this.journal.bindings.values()) if (!b.ended && !this.isObserve(b.harness)) n += 1;
    for (const bid of this.pendingLive) {
      const b = this.journal.bindings.get(bid);
      if (!b || (b.ended && !this.isObserve(b.harness))) n += 1;
    }
    return n;
  }

  /** Whether a binding still has an unclosed herdr tab tracked in the journal. */
  private hasOpenTab(bid: string): boolean {
    for (const t of this.journal.tabs.values()) if (t.bid === bid) return true;
    return false;
  }

  /** Forget a binding from the journal and clear its in-memory state (observe cursors and pane tabs survive `forget`). */
  private forgetBinding(bid: string, sync = false): void {
    this.journal.append({ k: 'forget', bid }, sync);
    this.deleteSessionToken(bid);
    this.sentX.delete(bid);
    this.durableX.delete(bid);
    this.replayTo.delete(bid);
    this.resolved.delete(bid);
    this.checkedModels.delete(bid);
    this.launchNoticed.delete(bid);
    this.paneShown.delete(bid);
    this.panePlaced.delete(bid);
    this.paneTyped.delete(bid);
    this.typedAhead.delete(bid);
    this.itemDiffs.drop(bid);
    this.checkReplays();
  }

  /**
   * Release ended bindings that are no longer needed:
   * - An ended observe binding whose events and command results have all been acked (`ackX >= lastX`,
   *   `rackN >= maxN`) is forgotten immediately (its cursor and sequence high-water mark stay in the
   *   journal, and its host session and log stay as past).
   * - Unacked ended bindings (`ackX < lastX` or `rackN < maxN`) are never discarded before the host
   *   acknowledges them, so class-A events (turn completions, `closed`) and command results are not
   *   lost while offline.
   * - Settled ended non-observe bindings (closed headless/pane bindings retained for `rebuild` /
   *   `paneClose`, with no open tab) are bounded to `max(maxBindings * 2, 64)`, evicting the oldest
   *   settled ones first when exceeded.
   */
  private pruneEndedBindings(sync = false): void {
    let forgotten = false;
    for (const b of [...this.journal.bindings.values()]) {
      if (!b.ended || !this.isObserve(b.harness) || this.live.has(b.bid) || this.opening.has(b.bid)) continue;
      if (b.ackX >= b.lastX && b.rackN >= b.maxN) {
        this.forgetBinding(b.bid);
        forgotten = true;
      }
    }
    const cap = Math.max((this.cfg.maxBindings ?? 64) * 2, 128);
    const settledNonObserve = [...this.journal.bindings.values()].filter(
      (b) => b.ended && !this.isObserve(b.harness) && !this.live.has(b.bid) && !this.opening.has(b.bid) && b.ackX >= b.lastX && b.rackN >= b.maxN && !this.hasOpenTab(b.bid),
    );
    if (settledNonObserve.length > cap) {
      let excess = settledNonObserve.length - cap;
      for (const b of settledNonObserve) {
        if (excess <= 0) break;
        this.forgetBinding(b.bid);
        forgotten = true;
        excess -= 1;
      }
    }
    if (forgotten) {
      if (sync) this.journal.sync();
      else this.scheduleFlush();
      void this.journal.maybeCompact();
    }
  }

  /**
   * Reattach to held sessions that outlived a previous executor slot (`adopts === true`) BEFORE
   * `settleOrphans()` and BEFORE dialing, preserving `(bid, esid)` and open requests.
   */
  async adoptHeldSessions(): Promise<Set<string>> {
    const adoptedBids = new Set<string>();
    for (const b of [...this.journal.bindings.values()]) {
      if (b.ended || this.live.has(b.bid) || this.opening.has(b.bid)) continue;
      if (this.isObserve(b.harness) || b.open.pane !== undefined || this.journal.panes.get(b.bid)?.pane !== undefined) continue;
      if (b.nativeId === undefined) continue;
      const hasOpenTurn = this.journal.hasOpenTurn(b);
      if (!hasOpenTurn && b.openRequests.size === 0) continue;

      const body: OpenBody = { ...b.open, resume: b.nativeId };
      const plan = this.planOpen(body);
      if (!plan.ok) continue;
      const baseInst = plan.value.instance;
      if (baseInst.mode === 'observe') continue;

      let declares: HarnessDeclares;
      try {
        declares = await this.declaresOf(baseInst);
      } catch {
        continue;
      }
      if (declares.adopts !== true) continue;

      let inst = baseInst;
      let args = plan.value.args;
      let resolution: Resolution | undefined;
      if (body.namedModel !== undefined) {
        const r = await this.resolveFor(body.namedModel, inst);
        if (!r.ok) {
          this.log('warn', `adoptHeldSessions ${b.bid}: model ${body.namedModel} failed (${r.error.message})`);
          continue;
        }
        resolution = r.value;
        const w = await this.withModel(b.bid, inst, args, body.run, r.value, false);
        if (!w.ok) {
          this.log('warn', `adoptHeldSessions ${b.bid}: withModel failed (${w.error.message})`);
          continue;
        }
        ({ instance: inst, args } = w);
      }

      const reachTok = this.loadSessionToken(b.bid);
      const reached = await this.withSessionEnv(b.bid, baseInst, inst, args, false, resolution, reachTok, { skipCredProxy: true });
      if (!reached.ok) {
        if (inst !== baseInst) await this.dropModelInstance(inst.name);
        this.log('warn', `adoptHeldSessions ${b.bid}: session env failed (${reached.error.message})`);
        continue;
      }
      inst = reached.instance;
      args = reached.args;
      args = {
        ...args,
        options: {
          ...(args.options ?? {}),
          adoptOnly: true,
          reattachTimeoutMs: this.deadlines.open,
        },
      };

      const opened = await this.openSession(b.bid, b.gen, inst, args);
      if (!opened.ok) {
        if (inst !== baseInst) await this.dropModelInstance(inst.name);
        this.log('info', `binding ${b.bid}: held session not adopted (${opened.error.message})`);
        continue;
      }

      const held = this.opening.get(b.bid) ?? [];
      const adoptedEv = held.find((ev) => ev.body.t === 'turn.adopted');
      const turnId = adoptedEv ? (adoptedEv.body as { turnId: string }).turnId : undefined;
      const adoptedTurn = turnId !== undefined ? b.turns.get(turnId) : undefined;
      if (!adoptedEv || !adoptedTurn || !isOpen(adoptedTurn)) {
        // Adapter did not confirm adoption of an open journaled turn: close without marking turns 'lost' so settleOrphans() settles them.
        this.opening.delete(b.bid);
        this.endedWhileOpening.delete(b.bid);
        const live = this.live.get(b.bid);
        this.live.delete(b.bid);
        this.emitCapacityIfChanged();
        if (live) {
          await bounded(this.dispatch(live.instance, { type: 'close', sessionKey: b.bid, reason: 'not_adopted' }), this.deadlines.other).catch(() => undefined);
          if (this.modelInstances.has(live.instance)) {
            await this.dropModelInstance(live.instance);
            if (this.ownServed.get(b.bid) === live.instance) this.ownServed.delete(b.bid);
          }
        }
        this.log(
          'info',
          `binding ${b.bid}: ${adoptedEv ? `adopted turn ${turnId} is not open in journal` : 'session opened without turn.adopted'}; settling as restarted`,
        );
        continue;
      }

      if (inst === baseInst) this.ownServed.delete(b.bid);
      if (resolution) this.resolved.set(b.bid, resolution);
      else this.resolved.delete(b.bid);
      if (opened.nativeId !== undefined && opened.nativeId !== b.nativeId) {
        this.journal.append({ k: 'native', bid: b.bid, nativeId: opened.nativeId });
      }

      this.journal.append({ k: 'turn.adopt', bid: b.bid, turnId: turnId!, inst: this.instanceId }, true);

      // Replay opening events under the SAME (bid, esid), absorbing duplicate internal events.
      this.opening.delete(b.bid);
      const live = this.live.get(b.bid);
      for (const ev of held) {
        if (ev.body.t === 'session.bound') {
          if (ev.body.nativeId !== undefined && ev.body.nativeId !== b.nativeId) {
            this.journal.append({ k: 'native', bid: b.bid, nativeId: ev.body.nativeId });
          }
          continue;
        }
        if (ev.body.t === 'turn.adopted') {
          continue;
        }
        if (ev.body.t === 'request.opened' && b.openRequests.has(ev.body.requestId)) {
          if (live) {
            const activeTurn = ev.turnId ?? this.journal.firstOpenTurn(b)?.turnId;
            live.openRequests.set(
              ev.body.requestId,
              activeTurn !== undefined && ev.turnId === undefined ? { ...ev, turnId: activeTurn } : ev,
            );
            live.answeredRequests.delete(ev.body.requestId);
          }
          continue;
        }
        if (ev.body.t === 'request.resolved' && !b.openRequests.has(ev.body.requestId) && !live?.openRequests.has(ev.body.requestId)) {
          continue;
        }
        this.onEvent(live?.instance ?? inst.name, b.bid, ev);
      }
      const ended = this.endedWhileOpening.get(b.bid);
      this.endedWhileOpening.delete(b.bid);
      if (ended !== undefined) {
        this.onClosed(ended, b.bid);
      } else {
        // Reconcile any journaled open requests that were not re-offered into `live.openRequests`
        // (e.g., Codex `unix` answered or dropped requests while no executor was connected).
        for (const req of [...b.openRequests.values()]) {
          if (live?.openRequests.has(req.requestId)) continue;
          this.emit(b, {
            ts: Date.now(),
            ...(req.turnId !== undefined ? { turnId: req.turnId } : {}),
            level: 'detail',
            audience: req.audience ?? 'approval',
            durability: 'durable',
            body: { t: 'request.resolved', requestId: req.requestId, decision: null, by: 'runtime_cancelled' },
          });
        }
      }

      adoptedBids.add(b.bid);
    }
    if (adoptedBids.size > 0) this.flushNow();
    return adoptedBids;
  }

  /** Active `--settings` overlay paths held by adopted sessions, opening bindings, and live panes (for deferred `session-files/` cleanup). */
  keptSessionFiles(): Set<string> {
    const kept = new Set<string>();
    const collectForBid = (bid: string) => {
      for (const s of this.servers.values()) {
        const sess = s.server.sessionOf(bid) as { settingsFile?: string } | undefined;
        if (sess?.settingsFile) kept.add(sess.settingsFile);
      }
      for (const pa of this.paneAdapters.values()) {
        const ps = pa.sessionFor(bid);
        if (ps?.activeSettingsFile) kept.add(ps.activeSettingsFile);
      }
    };
    for (const [bid, live] of this.live) {
      const s = (this.retained.get(bid) ?? this.servers.get(live.instance))?.server.sessionOf(bid) as { settingsFile?: string } | undefined;
      if (s?.settingsFile) kept.add(s.settingsFile);
      const ps = this.paneAdapters.get(live.instance)?.sessionFor(bid);
      if (ps?.activeSettingsFile) kept.add(ps.activeSettingsFile);
    }
    for (const bid of this.opening.keys()) collectForBid(bid);
    for (const bid of this.journal.panes.keys()) {
      for (const pa of this.paneAdapters.values()) {
        const ps = pa.sessionFor(bid);
        if (ps?.activeSettingsFile) kept.add(ps.activeSettingsFile);
      }
    }
    return kept;
  }

  /** Active per-session attachment staging dirs held by live, opening, and pane sessions (preserved across startup cleanup). */
  keptAttachDirs(): Set<string> {
    const kept = new Set<string>();
    for (const [bid, live] of this.live) {
      const ps = this.paneAdapters.get(live.instance)?.sessionFor(bid);
      if (ps?.activeAttachDir) kept.add(ps.activeAttachDir);
    }
    for (const bid of this.opening.keys()) {
      for (const pa of this.paneAdapters.values()) {
        const ps = pa.sessionFor(bid);
        if (ps?.activeAttachDir) kept.add(ps.activeAttachDir);
      }
    }
    for (const bid of this.journal.panes.keys()) {
      for (const pa of this.paneAdapters.values()) {
        const ps = pa.sessionFor(bid);
        if (ps?.activeAttachDir) kept.add(ps.activeAttachDir);
      }
    }
    return kept;
  }

  /**
   * At start after a crash or an upgrade (§7.2): the harness sessions died with the process, so
   * every turn the journal shows started (an intent) and not ended gets `turn.completed ambiguous
   * executor_restarted`, journaled as class A, plus a durable status `notice`. Adopted turns
   * (`t.inst === this.instanceId`), observed bindings, and followed panes are skipped.
   */
  settleOrphans(adoptedBids: ReadonlySet<string> = new Set()): void {
    for (const b of this.journal.bindings.values()) {
      // An observe binding that is reopened: its typed inputs' turns end by their receipts (observe-only §5.4).
      // So is a pane binding followed again (step 1c), whose first message is such a delivery too.
      const p0 = this.journal.panes.get(b.bid);
      const pane = this.paneDeps !== undefined && b.open.pane !== undefined && (p0?.step === 'launch' || p0?.hand !== undefined);
      const reopened = (this.isObserve(b.harness) || pane) && !b.ended && (b.nativeId !== undefined || pane) ? new Set(this.openInputs(b).map((x) => x.turnId)) : new Set<string>();
      if (!b.ended) {
        const driven = !adoptedBids.has(b.bid) && !this.isObserve(b.harness) && !pane && b.open.pane === undefined;
        for (const req of [...b.openRequests.values()]) {
          if (!driven && req.proxy !== true) continue;
          this.emit(b, {
            ts: Date.now(),
            ...(req.turnId !== undefined ? { turnId: req.turnId } : {}),
            level: 'detail',
            audience: req.audience ?? 'approval',
            durability: 'durable',
            body: { t: 'request.resolved', requestId: req.requestId, decision: null, by: 'runtime_cancelled' },
          });
        }
      }
      let settledAny = false;
      for (const t of b.turns.values()) {
        if (t.state !== 'intent' && t.state !== 'accepted' && t.state !== 'running') continue;
        if (t.inst === this.instanceId) continue;
        if (reopened.has(t.turnId)) continue;
        settledAny = true;
        this.emit(b, {
          ts: Date.now(),
          turnId: t.turnId,
          level: 'primary',
          audience: 'status',
          durability: 'durable',
          body: {
            t: 'turn.completed',
            turnId: t.turnId,
            status: 'ambiguous',
            error: { code: 'executor_restarted', retryable: false, message: 'the executor restarted while this turn was running; it may have done part of the work; it is not rerun' },
          },
        });
      }
      if (settledAny) {
        this.emit(b, {
          ts: Date.now(),
          level: 'primary',
          audience: 'status',
          durability: 'durable',
          body: {
            t: 'notice',
            code: 'other',
            message: 'the turn was cut by an executor restart; send a follow-up message to continue',
          },
        });
      }
    }
    this.flushNow();
  }

  // ---- link lifecycle -----------------------------------------------------

  /** A link authenticated: `welcome` is the first frame. Answers whether to go on (and sends `hello`), or a `bye`. */
  async welcome(link: LinkPort, w: ExecWelcome): Promise<boolean> {
    if (w.hostId !== this.hostId) {
      this.log('error', `the host at this address is ${w.hostId}, not ${this.hostId} that this machine joined; check the url in the executor config`);
      link.close(4400, 'wrong host');
      return false;
    }
    if (w.hostEpoch < this.journal.seenEpoch) {
      const bye: ExecBye = { t: 'bye', reason: 'stale_host_epoch', seen: this.journal.seenEpoch };
      link.send(bye);
      link.close(1000, 'stale_host_epoch');
      return false;
    }
    if (w.hostEpoch > this.journal.seenEpoch) this.journal.append({ k: 'epoch', he: w.hostEpoch }, true);
    this.link = link;
    this.synced = false;
    this.maxFrame = Math.min(w.limits.maxFrame, EXEC_LIMITS.maxFrame);
    this.window = { ...w.limits.window };
    this.hostFeatures = new Set(w.features);
    this.sentX.clear();
    this.replayTo.clear();
    link.send(await this.hello());
    return true;
  }

  /** The link dropped. Sessions go on; their events go to the journal and wait (§7.2). */
  detach(link: LinkPort): void {
    if (this.link !== link) return;
    this.link = undefined;
    this.synced = false;
    this.lastSentActiveHarnesses = undefined;
    this.outQ.length = 0;
    this.ephQ.clear();
    // Commands waiting for a replay on this link run when the next link's replay catches up.
  }

  /** `resume` (§5.2): store `syncN` first, trim to the host's cursors, close what it no longer has, then replay. */
  async resume(r: ExecResume): Promise<void> {
    this.journal.append({ k: 'sync', syncN: r.syncN }, true);
    for (const [bid, verdict] of Object.entries(r.bindings)) {
      if (verdict !== 'close' || !this.journal.bindings.has(bid)) continue;
      await this.closeLive(bid, 'the host no longer has this session');
      this.forgetBinding(bid, true);
    }
    for (const b of this.journal.bindings.values()) {
      const acked = r.acks[b.bid] ?? 0;
      if (acked > b.lastX) {
        // The host has more of this binding than the journal (it was rolled back): new events continue above the host's.
        this.log('warn', `binding ${b.bid}: the host has events up to ${acked}, this journal only to ${b.lastX}`);
        this.journal.append({ k: 'ack', bid: b.bid, x: acked, floor: true });
      } else if (acked > b.ackX) {
        this.journal.append({ k: 'ack', bid: b.bid, x: acked });
      }
      if (acked < b.ackX) this.log('warn', `binding ${b.bid}: the host asks for events from ${acked + 1}, already trimmed to ${b.ackX}`);
      this.sentX.set(b.bid, Math.max(acked, b.ackX));
      const rack = r.racks[b.bid];
      if (rack !== undefined && rack > b.rackN) this.journal.append({ k: 'rack', bid: b.bid, n: rack });
    }
    this.pruneEndedBindings(true);
    void this.journal.maybeCompact();
    this.synced = true;
    for (const b of this.journal.bindings.values()) {
      if (r.jidKnown && r.bindings[b.bid] === 'keep' && this.hostFeatures.has(EXEC_HOST_FEATURES.questionConfirm) &&
          b.obs?.questions?.some(q => q.state === 'pending' && b.openRequests.get(q.requestId)?.turnId)) {
        this.keptQuestions.add(b);
        this.resumeQuestions(b);
      } else this.keptQuestions.delete(b);
    }
    this.pump();
    this.sendObserved();
    this.emitCapacityIfChanged();
    void this.reopenObserved().catch((e: unknown) => this.log('error', `reopening observed sessions: ${e instanceof Error ? e.message : String(e)}`));
  }

  ack(a: ExecAck): void {
    for (const [bid, x] of Object.entries(a.a)) {
      const b = this.journal.bindings.get(bid);
      if (b && x > b.ackX) this.journal.append({ k: 'ack', bid, x: Math.min(x, b.lastX) });
    }
    this.pruneEndedBindings();
    void this.journal.maybeCompact();
    this.pump();
  }

  rack(r: ExecRack): void {
    for (const [bid, n] of Object.entries(r.r)) {
      const b = this.journal.bindings.get(bid);
      if (b && n > b.rackN) this.journal.append({ k: 'rack', bid, n });
    }
    this.pruneEndedBindings();
    void this.journal.maybeCompact();
  }

  /** Run `fn` on a binding's command chain (after its earlier commands, before its later ones). */
  private onChain<T>(bid: string, fn: () => Promise<T>): Promise<T> {
    const run = (this.chains.get(bid) ?? Promise.resolve()).then(fn);
    this.chains.set(
      bid,
      run.then(
        () => undefined,
        () => undefined,
      ),
    );
    return run;
  }

  /** A host command: answered through the link once its result is journaled and fsynced. */
  command(c: ExecCmd): void {
    if (this.draining || this.stopped) return;
    const prev = this.chains.get(c.bid) ?? Promise.resolve();
    const next = prev
      .then(() => this.replayed(c.bid))
      .then(() => this.run(c))
      .then((res) => this.answer(res))
      .catch((err: unknown) => this.log('error', `command ${c.cid}: ${err instanceof Error ? err.stack : String(err)}`));
    this.chains.set(c.bid, next);
  }

  /** A host's query (`q`, feature `query`): answered at once on the link it came on, never journaled. */
  query(q: ExecQuery, port: LinkPort): void {
    if (q.op === 'session.activity') {
      const answer = (value: ActivityReply) => { try { port.send({ t: 'qr', qid: q.qid, ok: true, value }); } catch {} };
      const request = activityControl(q.args);
      const b = typeof q.args.bid === 'string' ? this.journal.bindings.get(q.args.bid) : undefined;
      const live = b && this.live.get(b.bid);
      if (!request || !b || b.ended || !live || b.gen !== q.args.gen || b.esid !== q.args.esid) return answer({ state: 'gone' });
      const session = (this.retained.get(b.bid) ?? this.servers.get(live.instance))?.server.sessionOf(b.bid);
      if (!session?.activity) return answer({ state: 'unsupported' });
      void session.activity(request).then(answer, () => answer({ state: 'unconfirmed' }));
      return;
    }
    if (q.op === 'workspace.checkpoint') {
      const send = (answer: ExecQueryResult) => { try { port.send(answer); } catch {} };
      const cwd = typeof q.args.cwd === 'string' ? resolveCwd(q.args.cwd, this.cfg) : undefined;
      if (!this.checkpoints || !cwd?.ok) {
        send({ t: 'qr', qid: q.qid, ok: false, error: { code: 'cwd_refused', message: 'Unavailable checkpoint scope', retryable: false } });
        return;
      }
      void this.checkpoints.query(cwd.value, q.args as unknown as CheckpointAction).then(
        value => send({ t: 'qr', qid: q.qid, ok: true, value }),
        () => send({ t: 'qr', qid: q.qid, ok: false, error: { code: 'invalid', message: 'Checkpoint unavailable', retryable: false } }),
      );
      return;
    }
    if (q.op === 'harness.manage') {
      let answer: ExecQueryResult;
      try {
        if (!this.cfg.registry) throw new SetupError('No registry on this executor.');
        const params = q.args.params;
        const value = this.cfg.registry.manage(this.hostId, String(q.args.action), params && typeof params === 'object' ? params as Record<string, unknown> : {}, this.cfg);
        answer = { t: 'qr', qid: q.qid, ok: true, value };
      } catch (err) {
        answer = { t: 'qr', qid: q.qid, ok: false, error: { code: 'invalid', message: err instanceof SetupError ? err.message : 'Harness management failed.', retryable: false } };
      }
      try { port.send(answer); } catch {}
      return;
    }
    if (q.op === 'providers.list' || q.op === 'providers.add' || q.op === 'providers.remove' || q.op === 'providers.candidates') {
      // Feature `providers` (decision 84): this machine's providers, found and asked here; read and kept by the owner only.
      const send = (a: ExecQueryResult) => {
        try {
          port.send(a);
        } catch {}
      };
      void this.answerProviders(q).then(send, (err: unknown) => send({ t: 'qr', qid: q.qid, ok: false, error: { code: 'internal', message: shortenMessage(err), retryable: true } }));
      return;
    }
    if (q.op === 'pane.tabs') {
      // Feature `pane.close` (§5.7): read only, never journaled.
      const send = (a: ExecQueryResult) => {
        try {
          port.send(a);
        } catch {}
      };
      if (!this.paneDeps) return send({ t: 'qr', qid: q.qid, ok: false, error: { code: 'unsupported', message: 'this executor does not open panes', retryable: false } });
      void this.paneTabs().then(
        (tabs) => send({ t: 'qr', qid: q.qid, ok: true, value: { tabs } }),
        (err: unknown) => send({ t: 'qr', qid: q.qid, ok: false, error: { code: 'internal', message: shortenMessage(err), retryable: true } }),
      );
      return;
    }
    void answerQuery(
      q,
      this.cfg,
      this.paneDeps?.herdr,
      this.queryModels(),
      (args) => pastList(args, this.cfg, this.boundNatives(), this.log),
      (args) => pastInfoGet(args, this.cfg, this.log),
      {
        itemDiff: (args) => this.queryItemDiff(args),
        diffFile: (args) => this.queryDiffFile(args),
        itemFull: (args) => this.queryItemFull(args),
        itemChildren: (args) => this.queryItemChildren(args),
        ...(this.observer
          ? {
              observeChoose: async (args) => {
                const ref = typeof args.ref === 'string' ? args.ref : '';
                const nativeId = typeof args.nativeId === 'string' ? args.nativeId : '';
                if (!ref || !nativeId) return { ok: false as const, error: { code: 'bad_request', message: 'observe.choose needs ref and nativeId', retryable: false } };
                return this.observer!.choose(ref, nativeId);
              },
            }
          : {}),
      },
    )
      // The message may name a file: this machine's home shown as `~` (PL-1).
      .catch((err: unknown) => ({ t: 'qr' as const, qid: q.qid, ok: false, error: { code: 'internal', message: shortenMessage(err), retryable: true } }))
      .then((answer) => {
        try {
          port.send(answer);
        } catch {
          // the link dropped meanwhile: the host fails the question itself
        }
      });
  }

  /**
   * An open that resumes a native conversation under a config home that does not hold it (a conversation
   * continued under another provider of the same harness kind): its transcript is copied there first
   * (`transcript-copy.ts`), from whichever home on this machine holds it, the providers' homes included.
   * Best effort: a copy that fails is logged and the open goes on as it would without the file.
   */
  private carryConversation(inst: Instance, args: Omit<HarnessOpenArgs, 'sessionKey' | 'generation'>, pane: boolean): void {
    if (args.resume === undefined || inst.mode === 'observe' || (inst.kind !== 'claude-code' && inst.kind !== 'codex')) return;
    const nativeId = args.resume;
    try {
      const target = targetHomeOf(inst.kind, inst, pane ? {} : args.run, this.env ?? process.env);
      if (!target) return;
      const homes = findProviders(providerContextOf(this.cfg, this.stateDir, this.env))
        .filter((p) => p.report.kind === inst.kind)
        .map((p) => p.homeAbs);
      const dirs = inst.kind === 'claude-code' ? { claudeConfigDirs: homes } : { codexHomes: homes };
      const wide = transcriptLocator({ ...(this.cfg.pane ?? {}), ...dirs }, this.env ?? process.env, () => this.cfg.instances.values());
      const r = carryTranscript({ kind: inst.kind, nativeId, cwd: args.cwd, targetHome: target, locate: (id, kind, cwd) => this.transcripts(id, kind, cwd) ?? wide(id, kind, cwd) });
      if (r.state === 'copied') this.log('info', `conversation ${nativeId}: its transcript copied into ${shortenHome(r.to!)} for the provider it continues under`);
      else if (r.state === 'none') this.log('warn', `conversation ${nativeId}: its transcript was not carried to the provider's home (${r.why})`);
    } catch (e) {
      this.log('warn', `conversation ${nativeId}: carrying its transcript failed: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  /** `planOpen` with the run's provider applied (feature `run.provider`): found again in this machine's files now. */
  private planOpen(body: Parameters<typeof planOpen>[0]): ReturnType<typeof planOpen> {
    const first = planOpen(body, this.cfg);
    const plan = !first.ok || first.value.args.run.provider === undefined ? first : withProvider(first.value, providerLaunch(first.value.args.run.provider, providerContextOf(this.cfg, this.stateDir, this.env)), body.pane !== undefined);
    if (!plan.ok || plan.value.instance.mode === 'observe' || plan.value.instance.kind !== 'claude-code') return plan;
    // A gateway model Claude Code does not know: the window its provider declares, so it compacts before the endpoint refuses.
    const { instance, args } = plan.value;
    let provider: ReturnType<ProviderService['forLaunch']>;
    try {
      provider = this.providers().forLaunch('claude-code', instance.name, args.run.provider);
    } catch {
      return plan;
    }
    const run = withClaudeWindow({ kind: instance.kind, run: args.run, instanceEnv: instance.env, ...(provider ? { provider } : {}) });
    return run === args.run ? plan : { ok: true, value: { instance, args: { ...args, run } } };
  }

  /** The service of this executor's providers (feature `providers`). */
  providers(): ProviderService {
    return providerServiceFor(this.stateDir ?? this.cfg.path, () => providerContextOf(this.cfg, this.stateDir, this.env));
  }

  /** `providers.list` `{ refresh?, id? }`, `providers.add` `{ path, kind? }`, `providers.remove` `{ id }`, `providers.candidates` `{ kind? }`. */
  private async answerProviders(q: ExecQuery): Promise<ExecQueryResult> {
    const bad = (message: string): ExecQueryResult => ({ t: 'qr', qid: q.qid, ok: false, error: { code: 'invalid_args', message, retryable: false } });
    const a = q.args;
    if (q.op === 'providers.list') return { t: 'qr', qid: q.qid, ok: true, value: await this.providers().list({ ...(a.refresh === true ? { refresh: true } : {}), ...(typeof a.id === 'string' ? { id: a.id } : {}) }) };
    if (q.op === 'providers.candidates') return { t: 'qr', qid: q.qid, ok: true, value: this.providers().candidates(typeof a.kind === 'string' ? { kind: a.kind } : {}) };
    if (q.op === 'providers.add') {
      if (typeof a.path !== 'string' || !a.path.trim() || a.path.length > 4096) return bad('providers.add needs path: a settings file or a config home on this machine');
      const r = this.providers().add(a.path.trim(), typeof a.kind === 'string' ? a.kind : undefined);
      return r.ok ? { t: 'qr', qid: q.qid, ok: true, value: { providers: r.value } } : bad(r.message);
    }
    if (typeof a.id !== 'string' || !a.id) return bad('providers.remove needs id');
    const r = this.providers().remove(a.id);
    return r.ok ? { t: 'qr', qid: q.qid, ok: true, value: { removed: a.id } } : bad(r.message);
  }

  /** A command that failed its schema: answered, never journaled. */
  badCommand(cid: string, message: string): void {
    this.answer({ t: 'res', cid, ok: false, error: execError('bad_command', message) });
  }

  /**
   * Stop:
   * - `handover: true`: detach adopting adapters (`probe.declares.adopts && probe.methods.includes('detach')`),
   *   stop non-adopting adapters, flush/fsync journals, and preserve persisted session tokens.
   * - `handover: false` (default): stop all adapters (killing held workers cleanly) and flush journals.
   */
  async stop(opts?: { handover?: boolean }): Promise<void> {
    this.draining = true;
    for (const w of this.replayWaiters.splice(0)) w.done();
    for (const t of this.closeTimers.values()) clearTimeout(t);
    this.closeTimers.clear();
    clearInterval(this.idleSweepTimer);
    this.unwatch?.();
    this.unwatchRegistry?.();
    clearTimeout(this.observedTimer);
    // Drain already-queued binding command chains before detaching/stopping adapters so an in-flight
    // `respond`/`startTurn` finishes before detached mode flips or the socket closes, bounded so a
    // slow adapter call cannot starve detach/flush past the keeper drain timeout.
    const chains = [...this.chains.values()];
    if (chains.length > 0) {
      let drainTimer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          Promise.allSettled(chains),
          new Promise<void>((resolve) => {
            drainTimer = setTimeout(resolve, 1500);
            drainTimer.unref?.();
          }),
        ]);
      } finally {
        if (drainTimer !== undefined) clearTimeout(drainTimer);
      }
    }
    await Promise.all([...this.live.values()].map((l) => l.credProxy?.close().catch(() => undefined)));
    const handover = opts?.handover === true;
    await this.reopenInFlight?.catch(() => undefined);
    if (handover) {
      // Detach adopting adapters before flipping `stopped`, then flip `stopped` before tearing down
      // non-adopting servers so their shutdown cannot race `harness_exited` into the journal ahead
      // of `settleOrphans()` (`executor_restarted`, EU-4).
      const nonAdopting: Array<{ server: { stop(): Promise<void> } }> = [];
      await Promise.all(
        [...this.servers.values()].map(async (s) => {
          const probe = await s.probe.catch(() => undefined);
          if (probe?.declares?.adopts === true && probe.methods?.includes('detach')) {
            await s.server.dispatch({ type: 'detach' }).catch(() => undefined);
            return;
          }
          nonAdopting.push(s);
        }),
      );
      await new Promise((r) => setImmediate(r));
      this.stopped = true;
      await Promise.all(nonAdopting.map((s) => s.server.stop().catch(() => undefined)));
      this.flushNow();
      await this.journal.closeAsync();
      return;
    }
    await Promise.all([...this.servers.values()].map((s) => s.server.closeAllSessions().catch(() => undefined)));
    await Promise.all(
      [...this.servers.values()].map(async (s) => {
        await s.server.stop().catch(() => undefined);
        await s.server.shutdownOwn().catch(() => undefined);
      }),
    );
    // What the sessions said as they closed is journaled; anything later is not.
    await new Promise((r) => setImmediate(r));
    this.stopped = true;
    this.flushNow();
    await this.journal.closeAsync();
  }

  /** Feature `past`: the native ids this host's bindings hold (`past.list` leaves them out: the host lists them as hosted). */
  private boundNatives(): Set<string> {
    const out = new Set<string>();
    for (const b of this.journal.bindings.values()) if (b.nativeId !== undefined) out.add(b.nativeId);
    return out;
  }

  // ---- hello --------------------------------------------------------------

  async hello(): Promise<ExecHello> {
    this.pruneEndedBindings(true);
    const bindings: ExecHelloBinding[] = [...this.journal.bindings.values()].map((b) => {
      this.replayTo.set(b.bid, b.lastX);
      const live = this.live.get(b.bid);
      const drivenLive = live !== undefined && !this.isObserve(b.harness) && !this.paneInstances.has(live.instance);
      const openReqs = live
        ? drivenLive
          ? [...live.openRequests.keys()]
          : [...live.openRequests.values()]
              .filter((ev) => ev.body.t === 'request.opened' && ev.body.requireHuman === true)
              .map((ev) => (ev.body as { requestId: string }).requestId)
        : [];
      return {
        bid: b.bid,
        esid: b.esid,
        gen: b.gen,
        lastX: b.lastX,
        ackX: b.ackX,
        he: b.he,
        ...(b.nativeId !== undefined ? { nativeId: b.nativeId } : {}),
        floorN: b.floorN,
        maxN: b.maxN,
        // Open turns, and those whose result the host has not recorded yet (`rack`): the rest it knows, so `hello` stays small.
        turns: [...b.turns.values()].filter((t) => t.n > b.floorN && (isOpen(t) || t.n > b.rackN)).map((t) => ({ turnId: t.turnId, n: t.n, state: Journal.helloState(t, this.instanceId) })),
        ...(drivenLive || openReqs.length > 0 ? { openRequests: openReqs } : {}),
      };
    });
    const limits: ExecLimitsInfo | undefined =
      this.cfg.maxConcurrentHarnesses !== undefined || this.cfg.maxBindings !== undefined
        ? {
            ...(this.cfg.maxConcurrentHarnesses !== undefined ? { maxConcurrentHarnesses: this.cfg.maxConcurrentHarnesses } : {}),
            ...(this.cfg.maxBindings !== undefined ? { maxBindings: this.cfg.maxBindings } : {}),
          }
        : undefined;
    const activeHarnesses = this.harnessCount();
    this.lastSentActiveHarnesses = activeHarnesses;
    let skills: ExecSkillSetReport | undefined;
    try {
      skills = this.getSkillSet?.();
    } catch {
      skills = undefined;
    }
    return {
      t: 'hello',
      jid: this.journal.jid,
      instanceId: this.instanceId,
      syncN: this.journal.syncN,
      // `query`: it answers the host's `q` (`place.check`, docs/design/session-placement §2.3).
      // `pane`: it opens agents in herdr tabs (`open.pane`, `place.check` with `pane`, §5.3).
      // `models`: it answers `models.list`, resolves `namedModel` (with or without a resolver configured here, §2.3).
      // `respond`: it takes a card's answer (observe-only §6, increment 5).
      // `respond.driven`: it answers requests of driven headless harnesses (host-executor §5.3, §9.3; HX-11).
      // `past`: it answers `past.list`, its own earlier harness sessions (session-placement §4.5 step 2).
      // `pane.close`: it closes the tabs it opened itself (`paneClose`, `pane.tabs`, §5.7).
      exec: {
        impl: 'aio-exec',
        version: readExecutorVersion(),
        features: [
          EXEC_FEATURES.query,
          ...(this.paneDeps ? [EXEC_FEATURES.pane, EXEC_FEATURES.paneStartupPolicy, EXEC_FEATURES.paneLabel] : []),
          EXEC_FEATURES.models,
          EXEC_FEATURES.respond,
          EXEC_FEATURES.respondDriven,
          EXEC_FEATURES.steerDriven,
          EXEC_FEATURES.past,
          ...(this.paneDeps ? [EXEC_FEATURES.paneClose] : []),
          EXEC_FEATURES.origin,
          ...(this.paneDeps ? [EXEC_FEATURES.paneTab, EXEC_FEATURES.listenLine] : []),
          EXEC_FEATURES.pastInfo,
          EXEC_FEATURES.itemDiff,
          EXEC_FEATURES.itemDiffOutside,
          EXEC_FEATURES.itemFull,
          EXEC_FEATURES.workspace,
          EXEC_FEATURES.acpHistory,
          EXEC_FEATURES.activity,
          ...(this.checkpoints ? [EXEC_FEATURES.checkpoint] : []),
          EXEC_FEATURES.agentRpc,
          EXEC_FEATURES.update,
          // `update.prestage`: it stages the release its host is updating to before the host switches (EU-7).
          EXEC_FEATURES.updatePrestage,
          EXEC_FEATURES.observeReliable,
          // `observe.panes`: its `observed` list has the terminals it started in tabs too (decision 68).
          ...(this.observer ? [EXEC_FEATURES.observeChoose, EXEC_FEATURES.observePanes] : []),
          // `run.aliases`: it takes `run.aliases` (a harness's own roles' models, `runAliasEnv`) on `open` and `startTurn`.
          EXEC_FEATURES.aliases,
          // `run.settings`: it takes `run.settings` and `run.env` (a harness's own settings and variables, secrets from this machine's store).
          EXEC_FEATURES.settings,
          // `providers`: it reports its providers, their models and usage (`providers.list`, decision 84); `run.provider`: it starts one by its id.
          EXEC_FEATURES.providers,
          // `providers.candidates`: the files and homes here that could be added as providers, described as providers.
          EXEC_FEATURES.providerCandidates,
          ...(this.cfg.registry ? [EXEC_FEATURES.harnessManage] : []),
          EXEC_FEATURES.provider,
          // `skills`: it installs the host's skill set (`skills.set`) where it installs the aio skill, and says what became of it.
          ...(this.getSkillSet ? [EXEC_FEATURES.skills] : []),
          // `run.apply`: it types a changed model, effort or mode into an idle terminal at once (`applyRun`).
          EXEC_FEATURES.applyRun,
          // `resume.carry`: an `open` that resumes a conversation of another provider's home copies its transcript there first.
          EXEC_FEATURES.resumeCarry,
        ],
      },
      inventory: await this.inventory(),
      defaults: { cwd: this.cfg.defaultCwd },
      buffer: { state: 'ok', unackedBytes: this.journal.unackedBytes() },
      bindings,
      ...(this.observer ? this.observedHello() : {}),
      ...(this.paneDeps ? { pane: await paneInfo(this.paneDeps.settings, this.paneDeps.herdr, this.cfg.path) } : {}),
      update: this.getUpdateReport ? await this.getUpdateReport() : { managed: false, state: 'unmanaged' },
      ...(this.getAgentTools ? { agentTools: await this.getAgentTools() } : {}),
      ...(skills ? { skills } : {}),
      ...(limits ? { limits } : {}),
      activeHarnesses,
    };
  }

  /**
   * What `hello` says of the terminal agents: the list (this link has it from then on), or, before
   * the first good scan, that it is unknown (never an empty list it did not scan: the host keeps the
   * machine's last one, marked stale). A kept list that is stale now goes in a frame right after the sync.
   */
  private observedHello(): Pick<ExecHello, 'observed' | 'observedRev' | 'observedState'> {
    const obs = this.observer!;
    this.sentStale = undefined;
    this.sentHerdrStaleRefs = obs.herdrStaleRefs;
    if (!obs.known) {
      this.sentRev = -1;
      return { observedState: 'unknown' };
    }
    // Only a hello carrying a list starts the throttle. After 'unknown' the first
    // good scan must replace the host's stale list as soon as the link is synced.
    this.lastObservedAt = Date.now();
    const list = this.observedEntries(true);
    this.sentRev = obs.rev;
    return { observed: list, observedRev: obs.rev };
  }

  /** The `observed` frame: the list, the good scan it is from, and whether it is stale. */
  private observedFrame(): ExecObservedFrame {
    const obs = this.observer!;
    const stale = obs.stale;
    this.lastObservedAt = Date.now();
    this.sentRev = obs.rev;
    this.sentStale = stale?.since;
    this.sentHerdrStaleRefs = obs.herdrStaleRefs;
    return {
      t: 'observed',
      rev: obs.rev,
      list: this.observedEntries(false),
      ...(obs.scannedAt !== undefined ? { scannedAt: obs.scannedAt } : {}),
      ...(stale ? { stale: { since: stale.since, reason: stale.reason.slice(0, 512) } } : {}),
    };
  }

  /** A link may have the current revision but older scan or pane health. */
  private observedBehind(minRev = 0): boolean {
    const obs = this.observer!;
    return obs.known && (this.sentRev < minRev || obs.rev !== this.sentRev ||
      obs.stale?.since !== this.sentStale || obs.herdrStaleRefs !== this.sentHerdrStaleRefs);
  }

  /** What the config offers, probed once per process; an instance that cannot start is left out (and logged). */
  private async inventory(): Promise<ExecInventoryEntry[]> {
    if (this.inventoryCache) return this.inventoryCache;
    const revision = this.inventoryRevision;
    const out: ExecInventoryEntry[] = [];
    let complete = true;
    for (const inst of this.cfg.instances.values()) {
      if (inst.unavailable) {
        this.log('warn', `harness ${inst.name} is not offered: ${inst.unavailable}`);
        continue;
      }
      try {
        const p = this.cfg.registry?.snapshot(inst.name) ?? await this.served(inst).probe;
        const flavor = acpInstanceFlavor(inst);
        const native = this.cfg.registry?.options(inst.name);
        out.push({ name: inst.name, kind: inst.kind, ...(native ? { native } : {}), ...(flavor !== undefined ? { flavor } : {}), version: p.version, mode: inst.mode ?? 'drive', caps: p.caps, declares: p.declares ?? {}, methods: p.methods ?? [] });
      } catch (err) {
        complete = false;
        this.log('warn', `harness ${inst.name} is not offered: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (revision !== this.inventoryRevision) return this.inventory();
    if (complete) this.inventoryCache = out;
    return out;
  }

  // ---- commands -----------------------------------------------------------

  private async run(c: ExecCmd): Promise<ExecRes | undefined> {
    if (this.draining || this.stopped) return undefined;
    const b = this.journal.bindings.get(c.bid);
    // (1) A result already journaled answers every copy of the command (§5.3).
    const stored = b?.results.get(c.cid);
    if (stored) return { t: 'res', cid: c.cid, ok: stored.ok, ...(stored.ok ? { value: stored.value } : { error: stored.error! }), replayed: true };
    if (c.he < this.journal.seenEpoch) return { t: 'res', cid: c.cid, ok: false, error: execError('stale_host_epoch', `host epoch ${c.he} is older than ${this.journal.seenEpoch}`) };
    if (b) {
      // An intent with no result: an earlier process's, or this one's whose result could not be
      // journaled (a binding's commands run one at a time, so a copy never overlaps its first run).
      // It may have run; never again.
      const orphan = this.journal.turnByCid(b.bid, c.cid);
      if (orphan) return this.result(b, c, c.op === 'startTurn' ? { ok: true, value: { state: 'unknown' } } : { ok: false, error: execError('unknown', 'this command was started before and its result is not known; it is not run again') });
      if (b.respondIntents.has(c.cid)) return this.result(b, c, { ok: false, error: execError('unknown', 'this dispatch was started before and its result is not known; it is not sent again') });
      if (c.n <= b.floorN) return this.result(b, c, { ok: false, error: execError('unknown', `command ${c.n} is below this journal's floor ${b.floorN}`) });
    }
    switch (c.op) {
      case 'open':
        return this.open(c, b);
      case 'startTurn':
        return this.startTurn(c, b);
      case 'steer':
        return this.steer(c, b);
      case 'interrupt': {
        if (!b) return { t: 'res', cid: c.cid, ok: true, value: { state: 'not_running' } };
        // Escape was journaled for it before a restart (OV-5): never pressed again.
        if (b.keyed.has(c.cid)) return this.result(b, c, { ok: true, value: { state: 'interrupting' } });
        const live = this.live.get(b.bid);
        const t = b.turns.get(c.turnId);
        // A pane's session (observed, or pane-hosted) also stops a turn typed in its terminal: it checks the turn itself (PR-3).
        const pane = live !== undefined && (this.isObserve(b.harness) || this.paneInstances.has(live.instance));
        if (!live || (t ? !isOpen(t) : !pane)) return this.result(b, c, { ok: true, value: { state: 'not_running' } });
        live.interrupting.add(c.turnId);
        live.credProxy?.cancelTurn(c.turnId);
        try {
          await bounded(this.dispatch(live.instance, { type: 'interrupt', sessionKey: b.bid, turnId: c.turnId }), this.deadlines.other);
        } catch (err) {
          this.log('warn', `interrupt ${c.turnId}: ${err instanceof Error ? err.message : String(err)}`);
        }
        return this.result(b, c, { ok: true, value: { state: 'interrupting' } });
      }
      case 'respond':
        return this.respond(c, b);
      case 'paneClose':
        return this.paneClose(c, b);
      case 'applyRun':
        return this.applyRunNow(c, b);
      case 'close': {
        if (!b) return { t: 'res', cid: c.cid, ok: true };
        await this.closeLive(b.bid, c.reason);
        this.deleteSessionToken(b.bid);
        this.resolved.delete(b.bid);
        this.checkedModels.delete(b.bid);
        this.launchNoticed.delete(b.bid);
        // Any binding explicitly closed by the host is no longer live (frees its `maxBindings` slot; observe/pane are not reopened at start).
        this.journal.append({ k: 'end', bid: b.bid });
        return this.result(b, c, { ok: true });
      }
    }
  }

  /**
   * `respond` (feature `respond` for pane cards, observe-only §6; feature `respond.driven` for
   * driven headless harnesses, host-executor §5.3, §9.3, HX-11).
   * - Pane / observe: presses the menu's keys (each journaled first under this cid). Never run again
   *   once a key of it is journaled: `unknown`, nothing pressed.
   * - Driven headless: validates `esid` and that the live harness still holds `requestId` (refusing
   *   `unknown_request` or answering `already_resolved` without calling the harness), fsyncs a
   *   `respond.intent` before dispatching to the adapter (at most once across drops and restarts),
   *   and answers `{ state: 'applied' }`.
   */
  private async respond(c: ExecRespondCmd, b: BindingState | undefined): Promise<ExecRes> {
    if (!b) {
      return c.esid !== undefined
        ? { t: 'res', cid: c.cid, ok: false, error: execError('unknown_request', `no binding ${c.bid} on this machine; nothing was sent`) }
        : { t: 'res', cid: c.cid, ok: false, error: execError('stale_request', `no binding ${c.bid} on this machine; nothing was pressed`) };
    }
    const live = this.live.get(b.bid);
    if (live?.credProxy?.ownsRequest(c.requestId)) {
      if (c.esid !== undefined && c.esid !== b.esid) {
        return this.result(b, c, { ok: false, error: execError('unknown_request', `binding ${b.bid} moved on from ${c.esid}; request ${c.requestId} is no longer held`) });
      }
      if (!live.credProxy.hasPending(c.requestId)) {
        if (live.credProxy.wasAnswered(c.requestId) || live.answeredRequests.has(c.requestId)) {
          return this.result(b, c, { ok: true, value: { state: 'already_resolved' } });
        }
        return this.result(b, c, { ok: false, error: execError('unknown_request', `request ${c.requestId} is no longer held by ${b.harness}; nothing was sent`) });
      }
      this.journal.append({ k: 'respond.intent', bid: b.bid, cid: c.cid, n: c.n, requestId: c.requestId, inst: this.instanceId }, true);
      const turnId = live.credProxy.pendingTurnId(c.requestId) ?? live.openRequests.get(c.requestId)?.turnId;
      const applied = live.credProxy.respond(c.requestId, c.decision);
      if (!applied) {
        if (live.credProxy.wasAnswered(c.requestId) || live.answeredRequests.has(c.requestId)) {
          return this.result(b, c, { ok: true, value: { state: 'already_resolved' } });
        }
        return this.result(b, c, { ok: false, error: execError('unknown_request', `request ${c.requestId} is no longer held by ${b.harness}; nothing was sent`) });
      }
      this.onEvent(
        live.instance,
        b.bid,
        {
          ts: Date.now(),
          ...(turnId !== undefined ? { turnId } : {}),
          level: 'primary',
          audience: 'approval',
          durability: 'durable',
          body: { t: 'request.resolved', requestId: c.requestId, decision: c.decision, by: { kind: 'host' } },
        },
        true,
      );
      return this.result(b, c, { ok: true, value: { state: 'applied' } });
    }
    const isPaneOrObserve = this.isObserve(b.harness) || b.open.pane !== undefined || (live !== undefined && this.paneInstances.has(live.instance));
    if (isPaneOrObserve) {
      if (c.esid !== undefined) {
        if (c.esid !== b.esid) {
          return this.result(b, c, { ok: false, error: execError('unknown_request', `binding ${b.bid} moved on from ${c.esid}; request ${c.requestId} is no longer held`) });
        }
        if (!live) {
          return this.result(b, c, { ok: false, error: execError('unknown_request', `session ${b.bid} is not running on this machine; request ${c.requestId} is no longer held`) });
        }
        if (live.answeredRequests.has(c.requestId)) {
          return this.result(b, c, { ok: true, value: { state: 'already_resolved' } });
        }
        return this.result(b, c, { ok: false, error: execError('unknown_request', `request ${c.requestId} is no longer held by ${b.harness}; nothing was sent`) });
      }
      // The host does not wait for this answer: a refusal is also said in the session (a stale card's own notice comes with its fresh card).
      const refuse = (error: ExecError, say = error.code !== 'stale_request'): ExecRes => {
        if (say) this.emit(b, { ts: Date.now(), level: 'primary', audience: 'status', durability: 'durable', body: { t: 'notice', code: 'other', message: `the answer was not pressed: ${error.message}` } });
        return this.result(b, c, { ok: false, error });
      };
      if (b.keyed.has(c.cid)) return refuse(execError('unknown', 'it was being pressed when the executor restarted; it is not pressed again: look at the terminal'));
      if (!live) return refuse(execError('stale_request', 'this session is not followed here now; nothing was pressed'), true);
      try {
        await bounded(this.dispatch(live.instance, { type: 'respond', sessionKey: b.bid, requestId: c.requestId, decision: c.decision }), this.deadlines.other);
      } catch (err) {
        if (err instanceof Timeout) {
          this.log('warn', `respond ${c.requestId}: no answer within ${this.deadlines.other} ms`);
          return refuse(execError('unknown', 'it did not finish in time; some of its keys may have been pressed: look at the terminal'));
        }
        return refuse(adapterError(err, 'stale_request'));
      }
      return this.result(b, c, { ok: true, value: { state: 'applied' } });
    }
    // Driven headless binding (feature `respond.driven`, HX-11).
    if (c.esid !== undefined && c.esid !== b.esid) {
      return this.result(b, c, { ok: false, error: execError('unknown_request', `binding ${b.bid} moved on from ${c.esid}; request ${c.requestId} is no longer held`) });
    }
    if (!live) {
      return this.result(b, c, { ok: false, error: execError('unknown_request', `session ${b.bid} is not running on this machine; request ${c.requestId} is no longer held`) });
    }
    if (!live.openRequests.has(c.requestId)) {
      if (live.answeredRequests.has(c.requestId)) {
        return this.result(b, c, { ok: true, value: { state: 'already_resolved' } });
      }
      return this.result(b, c, { ok: false, error: execError('unknown_request', `request ${c.requestId} is no longer held by ${b.harness}; nothing was sent`) });
    }
    // Fsync intent before calling the harness: a crash before `res` never dispatches the same decision twice.
    this.journal.append({ k: 'respond.intent', bid: b.bid, cid: c.cid, n: c.n, requestId: c.requestId, inst: this.instanceId }, true);
    const openEv = live.openRequests.get(c.requestId);
    try {
      await bounded(this.dispatch(live.instance, { type: 'respond', sessionKey: b.bid, requestId: c.requestId, decision: c.decision }), this.deadlines.other);
    } catch (err) {
      if (err instanceof Timeout) {
        this.log('warn', `respond ${c.requestId}: no answer within ${this.deadlines.other} ms`);
        live.openRequests.delete(c.requestId);
        const res = this.result(b, c, { ok: false, error: execError('unknown', `respond for ${c.requestId} did not finish in time; it is not sent again`) });
        void this.closeLive(b.bid, 'respond_timeout');
        return res;
      }
      if (!live.openRequests.has(c.requestId) && live.answeredRequests.has(c.requestId)) {
        return this.result(b, c, { ok: true, value: { state: 'already_resolved' } });
      }
      live.openRequests.delete(c.requestId);
      if (b.openRequests.has(c.requestId)) {
        this.emit(b, {
          ts: Date.now(),
          ...(openEv?.turnId !== undefined ? { turnId: openEv.turnId } : {}),
          level: 'detail',
          audience: openEv?.audience ?? 'approval',
          durability: 'durable',
          body: { t: 'request.resolved', requestId: c.requestId, decision: null, by: 'runtime_cancelled' },
        });
      }
      return this.result(b, c, { ok: false, error: adapterError(err, 'unknown_request') });
    }
    live.openRequests.delete(c.requestId);
    live.answeredRequests.add(c.requestId);
    if (live.answeredRequests.size > 1024) {
      const oldest = live.answeredRequests.values().next().value;
      if (oldest !== undefined) live.answeredRequests.delete(oldest);
    }
    return this.result(b, c, { ok: true, value: { state: 'applied' } });
  }

  private async open(cmd: ExecOpenCmd, b: BindingState | undefined): Promise<ExecRes> {
    let c = cmd;
    const fail = (error: ExecError) => (b ? this.result(b, c, { ok: false, error }) : ({ t: 'res', cid: c.cid, ok: false, error } as ExecRes));
    if (b && c.gen < b.gen) return fail(execError('stale_gen', `generation ${c.gen} is older than ${b.gen}`));
    // A binding is one kind of session (decision 68): an observed terminal agent that exited is a pane binding here
    // (`observedAgain`), whose host still names the observe instance it adopted it on: opened as the pane binding it is.
    if (b && !b.ended && c.pane === undefined && this.isObserve(c.harness)) {
      if (this.observeExited.has(b.bid) && this.isObserve(b.harness) && !this.live.has(b.bid)) {
        const again = this.observedAgain(b);
        if (!again.ok) return fail(execError('input_unavailable', isDesktopOwner(b.obs?.owner) ? again.why : `the terminal agent exited and cannot start again here: ${again.why}`));
      }
      if (b.open.pane !== undefined && !this.isObserve(b.harness) && this.journal.panes.has(b.bid)) {
        const { harness: _h, cwd: _c, resume: _r, run: _run, instructions: _i, disallowedTools: _d, isolatedPosture: _p, options: _o, pane: _pn, namedModel: _n, ...envelope } = c;
        c = { ...envelope, ...b.open };
      }
    }
    const plan = this.planOpen(c);
    if (!plan.ok) return fail(plan.error);
    const live = b && this.live.get(b.bid);
    // The live compute binding, named by its esid: rebind it to the new generation (§5.3).
    // A pane binding is live on its instance's pane harness (`pane:<instance>`), never on the instance itself;
    // one with a resolved model on a process of its own, on that (`<instance>#<bid>#<n>`).
    // Rebind rule: strict on binding identity (`esid`, base `harness`, pane vs headless, isolated posture,
    // and any explicitly supplied `namedModel` — never rebinding a live harness under a different model or
    // binding a plain harness under a catalog model), tolerant when `c.namedModel` is omitted (`undefined`
    // means "unchanged", never tearing down a live harness on a "something vs nothing" mismatch).
    const sameHarness = b !== undefined && b.harness === plan.value.instance.name;
    const curNamed = b ? this.resolved.get(b.bid)?.name : undefined;
    const namedMatches = c.namedModel === undefined || curNamed === c.namedModel;
    const isolatedSafe = !(c.isolatedPosture === true && !b?.open.isolatedPosture);
    const own = b && sameHarness ? this.ownServed.get(b.bid) : undefined;
    const liveOn = c.pane ? `pane:${plan.value.instance.name}` : own !== undefined && namedMatches ? own : plan.value.instance.name;
    // A pane binding followed here is rebound whatever esid or model name the host has (its terminal UI keeps its settings; step 1c).
    const paneLive = c.pane !== undefined && live !== undefined && sameHarness && live.instance === liveOn && !this.paneAgainOf.has(b!.bid);
    if (b && live && sameHarness && isolatedSafe && (paneLive || (c.esid === b.esid && live.instance === liveOn && namedMatches))) {
      // P0-6: NEVER overwrite an existing persisted session token on rebind.
      if (c.reachToken && !this.isObserve(b.harness) && !this.loadSessionToken(b.bid)) {
        this.saveSessionToken(b.bid, c.reachToken);
      }
      this.journal.append({ k: 'gen', bid: b.bid, gen: c.gen, he: c.he });
      const p = paneLive ? this.journal.panes.get(b.bid) : undefined;
      const isHand = paneLive && this.isHandPane(b.bid);
      // A pane binding says so (step 1c: it is followed, its terminal UI up): its pane as its last `session.bound` declared it, else as journaled.
      const at = paneLive
        ? (this.panePlaced.get(b.bid) ??
          (p?.hand
            ? { ...(p.hand.server ? { server: p.hand.server } : {}), id: p.hand.pane }
            : p?.pane
              ? { ...(p.server ? { server: p.server } : {}), id: p.pane }
              : undefined))
        : undefined;
      const tabRec = paneLive && p && !isHand ? this.journal.tabs.get(tabKey(b.bid, p.cid)) : undefined;
      const tabSrv = at?.server ?? (isHand ? p?.hand?.server : p?.server) ?? 'default';
      const tabPlace =
        paneLive && ((!isHand && p?.tab) || at?.id)
          ? await this.observer?.discovery.resolveTabPlace(tabSrv, isHand ? undefined : p?.tab, at?.id ?? (isHand ? undefined : p?.pane)).catch(() => undefined)
          : undefined;
      const resolvedTabId = tabPlace?.id ?? (isHand ? undefined : p?.tab);
      const resolvedTabLabel = tabPlace?.label ?? cleanMuxLabel(tabRec?.label);
      const tabVal =
        paneLive && resolvedTabId
          ? {
              server: tabSrv,
              id: resolvedTabId,
              ...(at?.id ?? p?.pane ? { pane: at?.id ?? p?.pane } : {}),
              ...(tabPlace?.workspaceId ? { workspaceId: tabPlace.workspaceId } : {}),
              ...(tabPlace?.workspaceLabel ? { workspaceLabel: tabPlace.workspaceLabel } : {}),
              ...(resolvedTabLabel ? { label: resolvedTabLabel } : {}),
            }
          : undefined;
      const pane = paneLive ? { hosting: 'pane' as const, ...(at ? { pane: { mux: 'herdr', ...at } } : {}), ...(tabVal ? { tab: tabVal } : {}), paneStart: { state: 'started' as const } } : {};
      // Feature `respond.driven` (host-executor §5.3, §7.2): re-emit every still-pending request this
      // executor holds before the `open` answer. A followed terminal (a pane, or one a person opened)
      // holds only its `requireHuman` ones: the requests on its screen are its session's own (`followed`).
      const followed = paneLive || this.isObserve(b.harness);
      const reofferReqs = followed
        ? [...live.openRequests.values()].filter((ev) => ev.body.t === 'request.opened' && ev.body.requireHuman === true)
        : [...live.openRequests.values()];
      for (const reqEv of reofferReqs) {
        this.emit(b, reqEv);
      }
      // A followed terminal's Codex questions are held by its session, not `openRequests`: it re-offers the proven ones.
      if (followed) this.reofferQuestions(b, live);
      return this.result(b, c, {
        ok: true,
        value: {
          esid: b.esid,
          mode: 'rebound',
          ...(b.nativeId !== undefined ? { nativeId: b.nativeId } : {}),
          ...pane,
          openRequests: reofferReqs.map((ev) => (ev.body as { requestId: string }).requestId),
          ...(followed ? { followed: true } : {}),
        },
      });
    }
    const isObs = plan.value.instance.mode === 'observe';
    // The terminal this observe binding followed, followed again from its cursor: rebound like a pane
    // followed again (the requests on its screen stay its session's own), never rebuilt.
    const refollow = isObs && b?.nativeId !== undefined && b.nativeId === plan.value.args.resume;
    const needsSlot = !isObs && (!b || b.ended === true);
    if (needsSlot && this.cfg.maxBindings !== undefined && this.liveBindingCount() >= this.cfg.maxBindings)
      return fail(execError('limit_reached', `this machine serves at most ${this.cfg.maxBindings} live non-observe bindings per host; raise or remove limits.maxBindings in ${this.cfg.path}`));
    if (!live && !isObs && !c.pane && this.cfg.maxConcurrentHarnesses !== undefined && this.harnessCount() >= this.cfg.maxConcurrentHarnesses)
      return fail(execError('limit_reached', `this machine runs at most ${this.cfg.maxConcurrentHarnesses} headless harness sessions at a time; raise or remove limits.maxConcurrentHarnesses in ${this.cfg.path} or close an idle session`));
    if (needsSlot) this.pendingLive.add(c.bid);
    try {
      let args = plan.value.args;
      let inst = plan.value.instance;
      // Feature `models` (§2.3): the name resolved here, now; refused with the source's code before anything opens.
      let resolution: Resolution | undefined;
      if (c.namedModel !== undefined) {
        if (inst.mode === 'observe') return fail(execError('model_unavailable', `${inst.name} follows a terminal agent, which runs the model it was started with`, { model: c.namedModel }));
        const r = await this.resolveFor(c.namedModel, inst);
        if (!r.ok) return fail(modelError(r.error));
        resolution = r.value;
        const w = await this.withModel(c.bid, inst, args, c.run, r.value, c.pane !== undefined);
        if (!w.ok) return fail(w.error);
        ({ instance: inst, args } = w);
      }
      this.carryConversation(inst, args, c.pane !== undefined);
      if (c.pane) return await this.openPane(c, b, inst, args, fail, resolution);
      if (plan.value.instance.mode === 'observe' && args.resume !== undefined) {
        const drivenOwner = this.liveNonObserveForNative(args.resume, c.bid);
        if (drivenOwner !== undefined) {
          return fail(
            execError(
              'native_in_use',
              `conversation ${args.resume} is already followed by host-driven binding ${drivenOwner.bid}; refusing a second observe writer`,
              { nativeId: args.resume, binding: drivenOwner.bid },
            ),
          );
        }
        // A native id this journal has read before (a re-follow): continue from its cursor (§4.6).
        const cursor = this.journal.observeCursor(b, plan.value.instance.name, args.resume);
        // Typed input (§5.3) journals its steps on this binding.
        args = { ...args, options: { ...(cursor ? { [OBSERVE_CURSOR_OPTION]: cursor } : {}), [INPUT_OPTION]: this.inputPort(c.bid) } };
      }
      const lm = await this.withLaunchMaterial(inst, args, 'headless');
      if (!lm.ok) {
        if (inst !== plan.value.instance) await this.dropModelInstance(inst.name);
        return fail(lm.error);
      }
      args = lm.args;
      let reachTok: string | undefined;
      if (!isObs) {
        // Reaching here means a new OS process is launched (live rebind returned above).
        // When the host provides a fresh reachToken (new open or reopen after revocation), prefer and persist it.
        if (c.reachToken) {
          this.saveSessionToken(c.bid, c.reachToken);
          reachTok = c.reachToken;
        } else {
          reachTok = this.loadSessionToken(c.bid);
        }
      }
      const envRes = await this.withSessionEnv(c.bid, plan.value.instance, inst, args, false, resolution, reachTok);
      if (!envRes.ok) {
        if (inst !== plan.value.instance) await this.dropModelInstance(inst.name);
        return fail(envRes.error);
      }
      inst = envRes.instance;
      args = envRes.args;
      const opened = await this.openSession(c.bid, c.gen, inst, args, undefined, envRes.credProxy);
      if (!opened.ok) {
        if (inst !== plan.value.instance) await this.dropModelInstance(inst.name);
        return fail(opened.error);
      }
      if (inst === plan.value.instance) this.ownServed.delete(c.bid);
      if (resolution) this.resolved.set(c.bid, resolution);
      else this.resolved.delete(c.bid);
      const esid = randomId('e');
      // The journal keeps the open as sent: the model's name, never its settings (PL-2).
      const followQuestions = refollow && sameHarness && !b.ended && opened.nativeId === b.nativeId && b.obs?.owner &&
        b.obs.nativeId === b.nativeId && b.obs.questions?.some(q => q.state === 'pending' && b.openRequests.get(q.requestId)?.turnId);
      this.journal.append({ k: 'bind', bid: c.bid, esid, gen: c.gen, he: c.he, ...(followQuestions ? { followQuestions: true } : {}), harness: plan.value.instance.name, open: openBodyOf(c), ...(opened.nativeId !== undefined ? { nativeId: opened.nativeId } : {}) });
      const nb = this.journal.bindings.get(c.bid)!;
      if (!this.durableX.has(c.bid)) this.durableX.set(c.bid, nb.lastX);
      if (this.synced && !this.sentX.has(c.bid)) this.sentX.set(c.bid, nb.ackX);
      this.opened(nb);
      const followedLive = this.live.get(c.bid);
      if (followQuestions && followedLive) this.reofferQuestions(nb, followedLive);
      if (resolution) this.warnModel(nb, resolution);
      this.launchOutcome(nb, lm.outcome);
      const safeStarted = opened.started
        ? { ...opened.started, ...(Array.isArray(opened.started.flags) ? { flags: filterLaunchFlags(opened.started.flags as string[]) } : {}) }
        : undefined;
      return this.result(nb, c, {
        ok: true,
        value: {
          esid,
          mode: refollow ? 'rebound' : b ? 'rebuilt' : 'opened',
          ...(opened.nativeId !== undefined ? { nativeId: opened.nativeId } : {}),
          ...(safeStarted ? { started: safeStarted } : {}),
          ...(refollow ? { openRequests: [], followed: true } : {}),
        },
      });
    } finally {
      if (needsSlot) this.pendingLive.delete(c.bid);
    }
  }

  /**
   * `open` with `pane` (§5.2 steps 1-3, and 4-7 with `start: "now"`): on the instance's pane
   * harness, its steps journaled under this `cid`. An open whose tab is journaled already (a copy
   * after a crash, or a binding whose terminal UI an earlier process started) never asks herdr for
   * another tab. Answers `hosting: "pane"`, the pane, the directory (home shortened) and `paneStart`.
   */
  private async openPane(c: ExecOpenCmd, b: BindingState | undefined, inst: Instance, planned: Omit<HarnessOpenArgs, 'sessionKey' | 'generation'>, fail: (e: ExecError) => ExecRes, resolution?: Resolution): Promise<ExecRes> {
    let args = planned;
    const d = this.paneDeps;
    if (!d) return fail(execError('pane_unsupported', 'this executor does not open panes', { reason: 'executor_too_old' }));
    const badStartup = c.pane?.startupPolicy ? badPaneStartupPolicy(c.pane.startupPolicy) : undefined;
    if (badStartup) return fail(execError('bad_command', `open.pane.startupPolicy: ${badStartup}`));
    const driver = paneDriverFor(inst.kind);
    if (!driver || inst.mode === 'observe' || !(d.settings.kinds as string[]).includes(inst.kind)) return fail(execError('pane_unsupported', `${inst.kind} on this machine cannot run in a pane (pane.kinds: ${d.settings.kinds.join(', ') || 'none'})`, { reason: 'kind', kind: inst.kind }));
    const sup = driver.supports(inst);
    if (!sup.ok) return fail(execError('pane_unsupported', sup.reason, { reason: 'kind', kind: inst.kind }));
    const prior = this.journal.panes.get(c.bid);
    if (prior) {
      const where = this.paneWhere(c.bid);
      const detail = { step: 'tab', ...(prior.pane ? { pane: prior.pane } : {}) };
      if (prior.cid === c.cid) return fail(execError('pane_start_failed', `this open asked herdr for a tab before and its answer is not known; a tab may have opened on this machine (${where}): close it if it is empty`, detail));
      if (this.live.has(c.bid) && !this.paneAgainOf.has(c.bid)) return fail(execError('pane_start_failed', `the agent of this session runs in ${where}, followed here under another harness; nothing was opened`, detail));
      // Step 1c: its terminal UI ran before; never a tab here: followed again, or started again at the next startTurn.
      const native = b?.nativeId ?? prior.uuid;
      if (c.resume !== undefined && c.resume !== native && c.resume !== prior.uuid) return fail(execError('pane_unsupported', `this session's terminal UI runs conversation ${native ?? '(none yet)'}, not ${c.resume}; nothing was opened`, { reason: 'resume' }));
      // A new open: its start again may ask for one tab (PL-9).
      this.paneTabbed.delete(c.bid);
      const r = await this.reopenPane(c.bid, c.gen, c.he, openBodyOf(c), b, { inst, args, ...(resolution ? { resolution } : {}), ...(c.reachToken ? { reachToken: c.reachToken } : {}), defer: true });
      if (!r.ok) return fail(r.error);
      const nb = this.journal.bindings.get(c.bid)!;
      const p = this.journal.panes.get(c.bid);
      const isHand = r.hand === true || this.isHandPane(c.bid);
      const tabRec = p && !isHand ? this.journal.tabs.get(tabKey(c.bid, p.cid)) : undefined;
      const curServer = r.pane?.server ?? (isHand ? p?.hand?.server : p?.server) ?? 'default';
      const curPane = r.pane?.pane ?? (isHand ? p?.hand?.pane : p?.pane);
      const tabPlace =
        r.how !== 'again' && ((!isHand && p?.tab) || curPane)
          ? await this.observer?.discovery.resolveTabPlace(curServer, isHand ? undefined : p?.tab, curPane).catch(() => undefined)
          : undefined;
      const resolvedTabId = tabPlace?.id ?? (isHand ? undefined : p?.tab);
      const tabLabel = tabPlace?.label ?? cleanMuxLabel(tabRec?.label);
      return this.result(nb, c, {
        ok: true,
        value: {
          esid: nb.esid,
          mode: r.how === 'follow' ? 'rebound' : b ? 'rebuilt' : 'opened',
          ...(nb.nativeId !== undefined ? { nativeId: nb.nativeId } : {}),
          hosting: 'pane',
          ...(r.pane ? { pane: { mux: 'herdr', server: r.pane.server, id: r.pane.pane } } : {}),
          ...(r.how !== 'again' && resolvedTabId
            ? {
                tab: {
                  server: curServer,
                  id: resolvedTabId,
                  ...(curPane ? { pane: curPane } : {}),
                  ...(tabPlace?.workspaceId ? { workspaceId: tabPlace.workspaceId } : {}),
                  ...(tabPlace?.workspaceLabel ? { workspaceLabel: tabPlace.workspaceLabel } : {}),
                  ...(tabLabel ? { label: tabLabel } : {}),
                },
              }
            : {}),
          cwd: shortenHome(args.cwd),
          paneStart: { state: r.how === 'again' ? 'pending' : 'started' },
          ...(r.how === 'follow' ? { openRequests: [], followed: true } : {}),
        },
      });
    }
    // Its first launch (now, or at the first startTurn): with this machine's launch material.
    const lm = await this.withLaunchMaterial(inst, args, 'pane');
    if (!lm.ok) return fail(lm.error);
    args = lm.args;
    const paneInst = this.paneInstance(inst);
    this.paneHere.set(c.bid, false);
    let launched = false;
    const opt: PaneOpenOption = {
      pane: c.pane!,
      instance: inst,
      // A conversation another provider's session held, continued in this first tab (`--resume`).
      ...(c.resume !== undefined ? { resume: c.resume } : {}),
      hooks: {
        ...this.paneHooks(c.bid, c.cid, inst.kind),
        launch: (l, cid = c.cid) => {
          launched = true;
          this.journal.append({ k: 'launch', bid: c.bid, cid, ...l, kind: inst.kind }, true);
        },
      },
      input: this.inputPort(c.bid),
    };
    if (c.reachToken) this.saveSessionToken(c.bid, c.reachToken);
    const tok = c.reachToken ?? this.loadSessionToken(c.bid);
    const withEnv = await this.withSessionEnv(c.bid, inst, inst, args, true, resolution, tok);
    if (!withEnv.ok) return fail(withEnv.error);
    args = withEnv.args;
    const exeCheck = driver.checkExecutable(inst, d.env, args.cwd, {
      ...(args.env ? { env: args.env } : {}),
      ...(args.unsetEnv ? { unsetEnv: args.unsetEnv } : {}),
    });
    if (!exeCheck.ok) {
      await withEnv.credProxy?.close().catch(() => undefined);
      return fail(execError('pane_start_failed', exeCheck.reason, { step: 'launch', reason: 'program_missing' }));
    }
    await this.evictIdleTabsIfNeeded();
    const opened = await this.openSession(c.bid, c.gen, paneInst, { ...args, options: { ...args.options, [PANE_OPTION]: opt } }, this.deadlines.open + d.settings.startTimeoutMs, withEnv.credProxy);
    if (!opened.ok) return fail(opened.error);
    // A resolved model's settings reach the terminal UI through the launcher only (its local socket, PL-2, PL-9).
    if (resolution) this.resolved.set(c.bid, resolution);
    const esid = randomId('e');
    const realNativeId = opened.nativeId !== undefined && !opened.nativeId.startsWith('pending:') ? opened.nativeId : undefined;
    this.journal.append({ k: 'bind', bid: c.bid, esid, gen: c.gen, he: c.he, harness: inst.name, open: openBodyOf(c), ...(realNativeId !== undefined ? { nativeId: realNativeId } : {}) });
    const nb = this.journal.bindings.get(c.bid)!;
    if (!this.durableX.has(c.bid)) this.durableX.set(c.bid, nb.lastX);
    if (this.synced && !this.sentX.has(c.bid)) this.sentX.set(c.bid, nb.ackX);
    this.opened(nb);
    this.launchOutcome(nb, lm.outcome);
    const p = this.journal.panes.get(c.bid);
    const tabRec = p ? this.journal.tabs.get(tabKey(c.bid, p.cid)) : undefined;
    const tabPlace = p?.tab ? await this.observer?.discovery.resolveTabPlace(p.server ?? 'default', p.tab, p.pane).catch(() => undefined) : undefined;
    const tabLabel = tabPlace?.label ?? cleanMuxLabel(tabRec?.label);
    const state = !launched ? 'pending' : (opt.started ?? 'started');
    return this.result(nb, c, {
      ok: true,
      value: {
        esid,
        mode: b ? 'rebuilt' : 'opened',
        ...(realNativeId !== undefined ? { nativeId: realNativeId } : {}),
        hosting: 'pane',
        ...(p?.pane ? { pane: { mux: 'herdr', ...(p.server ? { server: p.server } : {}), id: p.pane } } : {}),
        ...(p?.tab
          ? {
              tab: {
                server: p.server ?? 'default',
                id: p.tab,
                ...(p.pane ? { pane: p.pane } : {}),
                ...(tabPlace?.workspaceId ? { workspaceId: tabPlace.workspaceId } : {}),
                ...(tabPlace?.workspaceLabel ? { workspaceLabel: tabPlace.workspaceLabel } : {}),
                ...(tabLabel ? { label: tabLabel } : {}),
              },
            }
          : {}),
        ...(opened.started ? { started: opened.started } : {}),
        cwd: shortenHome(args.cwd),
        paneStart: { state },
      },
    });
  }

  /** Open the binding's harness session (replacing any older one of the bid), bounded by the open deadline. */
  private async openSession(
    bid: string,
    gen: number,
    instance: Instance,
    args: Omit<HarnessOpenArgs, 'sessionKey' | 'generation'>,
    deadlineMs = this.deadlines.open,
    credProxy?: CredentialProxy,
  ): Promise<{ ok: true; nativeId?: string; started?: Record<string, unknown> } | { ok: false; error: ExecError }> {
    const old = this.live.get(bid);
    if (old && old.instance !== instance.name) {
      await this.closeLive(bid, 'reopened on another harness');
    } else if (old?.credProxy) {
      await old.credProxy.close().catch(() => undefined);
    }
    this.live.delete(bid);
    this.emitCapacityIfChanged();
    const request = { type: 'open', sessionKey: bid, generation: gen, ...args } as HarnessServerRequest;
    this.opening.set(bid, []);
    try {
      const value = (await bounded(this.dispatch(instance.name, request, instance), deadlineMs)) as { nativeId?: string; started?: Record<string, unknown> };
      this.live.set(bid, { instance: instance.name, interrupting: new Set(), openRequests: new Map(), answeredRequests: new Set(), ...(credProxy ? { credProxy } : {}) });
      this.emitCapacityIfChanged();
      return { ok: true, ...(value?.nativeId !== undefined ? { nativeId: value.nativeId } : {}), ...(value?.started ? { started: value.started } : {}) };
    } catch (err) {
      await credProxy?.close().catch(() => undefined);
      this.opening.delete(bid);
      this.endedWhileOpening.delete(bid);
      if (err instanceof Timeout) {
        // Whatever it opens late is closed, so nothing runs that the host does not know of.
        void this.dispatch(instance.name, { type: 'close', sessionKey: bid, reason: 'open timed out' }).catch(() => undefined);
        return { ok: false, error: execError('start_failed', `the harness did not open within ${deadlineMs} ms`) };
      }
      return { ok: false, error: adapterError(err, 'start_failed') };
    }
  }

  /** A steer can only address the existing driven turn. It never starts a process, types into
   *  a pane, changes the run or replays a dispatch that may have reached the adapter. */
  private async steer(c: ExecSteerCmd, b: BindingState | undefined): Promise<ExecRes> {
    if (!b) return { t: 'res', cid: c.cid, ok: false, error: execError('stale_binding', 'no such compute binding') };
    const refused = refusedField(c, undefined);
    if (refused) return this.result(b, c, { ok: false, error: refused });
    const answer = (state: SteerResult) => this.result(b, c, { ok: true, value: { state } });
    if (c.gen !== b.gen || c.esid !== b.esid) return answer('stale');
    const live = this.live.get(b.bid);
    const turn = b.turns.get(c.turnId);
    if (!live || b.ended || !turn || !isOpen(turn)) return answer('no_active_turn');
    if (this.isObserve(b.harness) || this.paneInstances.has(live.instance) || b.open.pane ||
        live.interrupting.has(c.turnId) || c.inputs.length !== 1 || c.inputs[0]?.channelContext.nativeCommand) return answer('not_steerable');
    this.journal.append({ k: 'steer.intent', bid: b.bid, cid: c.cid, n: c.n, turnId: c.turnId, inst: this.instanceId }, true);
    let result: unknown;
    try {
      result = await bounded(this.dispatch(live.instance, {
        type: 'steer', sessionKey: b.bid, inputs: c.inputs, expectedTurnId: c.turnId, queued: true,
      }), this.deadlines.other);
    } catch {
      // Beyond the intent an error cannot prove that the harness did not take the message.
    }
    if (STEER_RESULTS.includes(result as SteerResult)) return answer(result as SteerResult);
    return this.result(b, c, { ok: false, error: execError('unknown', 'steer delivery was not confirmed') });
  }

  /** `startTurn` in the order of §5.3: stored answer, checks, busy, intent (fsync), the harness call, the result. */
  private async startTurn(c: ExecStartTurnCmd, b: BindingState | undefined): Promise<ExecRes> {
    if (!b) return { t: 'res', cid: c.cid, ok: false, error: execError('stale_binding', `no binding ${c.bid} on this machine; open it first`) };
    if (c.esid !== undefined && c.esid !== b.esid) return this.result(b, c, { ok: false, error: execError('stale_binding', `the binding's harness session is ${b.esid}, not ${c.esid}`) });
    if (c.gen < b.gen) return this.result(b, c, { ok: false, error: execError('stale_gen', `generation ${c.gen} is older than ${b.gen}`) });
    // An observed terminal agent that exited and could not start again then (decision 68): tried again now.
    if (this.observeExited.has(b.bid) && this.isObserve(b.harness) && !b.ended && !this.live.has(b.bid)) {
      const again = this.observedAgain(b);
      if (!again.ok) return this.result(b, c, { ok: false, error: execError('input_unavailable', isDesktopOwner(b.obs?.owner) ? again.why : `the terminal agent exited and cannot start again here: ${again.why}; nothing was typed`) });
    }
    const retained = this.retained.get(b.bid);
    const inst = retained ? { ok: true as const, value: retained.launch } : instanceOf(this.cfg, b.harness);
    if (!inst.ok) return this.result(b, c, { ok: false, error: inst.error });
    const refused = refusedField(c, inst.value);
    if (refused) return this.result(b, c, { ok: false, error: refused });
    let run = c.run ? runFor(c.run, inst.value) : undefined;
    if (isObsCursor(b.obs) && b.obs.claudePin && b.open.pane && run &&
        ((run.env && ('CLAUDE_CONFIG_DIR' in run.env || 'HOME' in run.env)) || (run.provider !== undefined && run.provider !== b.open.run.provider))) {
      return this.result(b, c, { ok: false, error: execError('input_unavailable', `cannot override the original Claude home; run claude --resume ${b.obs.nativeId} manually with the original profile; nothing was typed`) });
    }

    // (3) One turn at a time: a turn still ending is waited for (bounded), a running one is `busy`. A terminal that
    // takes a message while it works (IN-11) is the exception: the message is typed into it (its pane's checks decide).
    const running = [...b.turns.values()].find((t) => t.turnId !== c.turnId && isOpen(t));
    if (running && !this.typedAhead.has(b.bid)) {
      const live = this.live.get(b.bid);
      if (!live?.interrupting.has(running.turnId) || !(await this.turnEnds(b.bid, running.turnId, this.busyHoldMs)))
        return this.result(b, c, { ok: false, error: execError('busy', `turn ${running.turnId} is still running on this binding`) });
    }

    // A close of its tab is under way (§5.7): nothing goes in; once it closed, the next message starts it again in a new tab.
    const closing = b.open.pane ? this.pendingClose(b.bid) : undefined;
    if (closing) return this.result(b, c, { ok: false, error: execError('input_unavailable', `${this.paneWhere(b.bid)} is being closed (asked ${closing.by ? `by ${closing.by}` : `by ${closing.why}`}); nothing was typed: once it closed, the next message starts it again in a new tab`) });
    // A pane binding whose terminal UI this process does not follow (it exited, or an earlier process started it), or that
    // is opened to start again: followed again, or started again in one new tab by this turn after the held check (step 1c).
    if (b.open.pane && (!this.live.has(b.bid) || this.paneAgainOf.has(b.bid))) {
      if (!this.paneDeps || !this.journal.panes.has(b.bid)) return this.result(b, c, { ok: false, error: execError('input_unavailable', `read only: the agent in ${this.paneWhere(b.bid)} is not running here, and this executor opens no herdr tabs now`) });
      const r = await this.reopenPane(b.bid, b.gen, Math.max(b.he, c.he), b.open, b, { noTab: this.paneTabbed.has(b.bid) });
      // One that never ran cannot start again (step 1a's answer to an input); one whose open had its tab says so as it is.
      if (!r.ok) return this.result(b, c, { ok: false, error: r.error.code === 'pane_start_failed' && !this.paneTabbed.has(b.bid) ? execError('input_unavailable', r.error.message) : r.error });
    }
    // A binding whose harness is not open in this process (the executor restarted, or it timed out) is rebuilt with `resume` first.
    if (!this.live.has(b.bid)) {
      if (this.isObserve(b.harness) && b.ended) {
        return this.result(b, c, {
          ok: false,
          error: execError('observe_gone', "this observed session has ended; nothing was typed — open the pane's current conversation or type in its terminal"),
        });
      }
      const rebuilt = await this.rebuild(b, c.he);
      if (!rebuilt.ok) return this.result(b, c, { ok: false, error: rebuilt.error });
    }
    const live = this.live.get(b.bid)!;

    // Feature `models` (§2.3): the turn's name. The binding's cached resolution answers it without a command; a
    // name a `place.check` with this `bid` resolved is taken from there; one whose process settings differ from
    // what the binding runs is `reopen_needed` (the host closes and reopens it with `resume`), before any intent.
    // A pane binding cannot be reopened so: its terminal UI keeps the settings it was started with.
    const cur = this.resolved.get(b.bid);
    if (c.namedModel !== undefined || cur !== undefined) {
      let r: Resolution | undefined;
      if (c.namedModel !== undefined) {
        const checked = this.checkedModels.get(b.bid);
        r = cur?.name === c.namedModel ? cur : checked?.name === c.namedModel ? checked : undefined;
        if (!r) {
          const x = await this.resolveFor(c.namedModel, inst.value);
          if (!x.ok) return this.result(b, c, { ok: false, error: modelError(x.error) });
          r = x.value;
        }
        this.checkedModels.delete(b.bid);
      }
      if (!sameModelProcess(cur?.settings, r?.settings) || (r !== undefined && cur !== undefined && r.instance !== cur.instance)) {
        const named = c.namedModel ?? "this turn's model";
        if (this.paneInstances.has(live.instance))
          return this.result(b, c, { ok: false, error: execError('model_unavailable', `${named} needs other settings than the terminal UI in ${this.paneWhere(b.bid)} was started with; start a new session for it`, { ...(c.namedModel !== undefined ? { model: c.namedModel } : {}), reason: 'pane' }) });
        return this.result(b, c, { ok: false, error: execError('reopen_needed', `${named} needs another harness process than this binding runs (${cur?.name ?? 'no model name'}); open it again with resume`, { ...(c.namedModel !== undefined ? { model: c.namedModel } : {}) }) });
      }
      // A new name with no run sent: the binding's own run, so the turn really runs the name's model and effort.
      if (r && r !== cur && !run) run = runFor(b.open.run, inst.value);
      if (r && run) {
        const effort = c.run?.effort ?? r.effort ?? run.effort;
        run = { ...run, ...(r.model !== undefined ? { model: r.model } : {}), ...(effort !== undefined ? { effort } : {}) };
      }
      if (r) this.resolved.set(b.bid, r);
      else this.resolved.delete(b.bid);
    }

    // (4) The intent is on disk before the harness hears of the turn: a crash after this point can never lead to a second run.
    if (this.checkpoints) {
      const cwd = resolveCwd(b.obs?.cwd ?? b.open.cwd, this.cfg);
      if (cwd.ok) await this.checkpoints.begin(cwd.value, c.turnId);
    }
    this.journal.append({ k: 'intent', bid: b.bid, cid: c.cid, n: c.n, turnId: c.turnId, inst: this.instanceId }, true);
    live.credProxy?.setTurn(c.turnId, run?.profile ?? b.open.run.profile);
    // (5) The harness call, bounded.
    // A pane binding's first turn launches its terminal UI (the launch line and the launcher's report), and
    // a turn typed into a terminal pane (hosted or observed, as its `session.bound` declares) waits for the
    // pane's own checks (box, screen, herdr) before anything is typed: the open's deadline. Typed input's
    // own budget refuses first (`agent_blocked`, "nothing was typed"); this stays the honest backstop.
    const deadline = b.open.pane || this.paneTyped.has(b.bid) ? this.deadlines.open : this.deadlines.other;
    try {
      await bounded(this.dispatch(live.instance, { type: 'startTurn', sessionKey: b.bid, turnId: c.turnId, inputs: c.inputs, ...(run ? { run } : {}) }), deadline);
    } catch (err) {
      live.credProxy?.cancelTurn(c.turnId);
      if (err instanceof Timeout) {
        // Past the deadline the outcome is unknown (§5.3): the session is closed and rebuilt on the next command.
        this.log('warn', `turn ${c.turnId}: the harness did not accept it within ${deadline} ms; outcome unknown`);
        await this.closeLive(b.bid, 'adapter timeout');
        this.emit(b, {
          ts: Date.now(),
          turnId: c.turnId,
          level: 'primary',
          audience: 'status',
          durability: 'durable',
          body: { t: 'turn.completed', turnId: c.turnId, status: 'ambiguous', error: { code: 'adapter_timeout', retryable: false, message: 'the harness did not answer in time; it may have started this turn; it is not rerun' } },
        });
        return this.result(b, c, { ok: true, value: { state: 'unknown' } });
      }
      void this.checkpoints?.finish(c.turnId, true);
      const failed = this.result(b, c, { ok: false, error: adapterError(err, 'start_failed') });
      // A start again that did not launch holds no harness slot: closed (its next try opens it again, PL-9 permitting).
      if (this.paneAgainOf.has(b.bid)) await this.closeLive(b.bid, 'start again failed');
      return failed;
    }
    // A start again launched (or tried): the binding follows that tab now.
    this.paneAgainOf.delete(b.bid);
    // (6) Journaled, then answered.
    return this.result(b, c, { ok: true, value: { state: 'accepted' } });
  }

  /**
   * The harness processes this executor runs, for `limits.maxConcurrentHarnesses`: not the sessions it
   * only follows, an agent in a terminal pane (`pane:<instance>`, its own process in herdr, whoever
   * started it) or an observed terminal agent (`observe-<kind>`): following one reads its transcript
   * and screen, it starts nothing (seen on a real machine: test tabs still running filled the limit at
   * start and refused a new create).
   */
  private harnessCount(): number {
    let n = 0;
    for (const l of this.live.values()) if (!l.instance.startsWith('pane:') && !l.instance.startsWith('observe-')) n++;
    return n;
  }

  /** Notify the connected host whenever the active headless harness count changes after `hello`. */
  private emitCapacityIfChanged(): void {
    const count = this.harnessCount();
    if (this.lastSentActiveHarnesses === count) return;
    if (!this.link || !this.synced) return;
    this.lastSentActiveHarnesses = count;
    this.link.send({ t: 'capacity', activeHarnesses: count });
  }

  /** Reopen a binding's harness from what its last `open` asked for, resuming its native session. */
  private async rebuild(b: BindingState, he: number): Promise<{ ok: true } | { ok: false; error: ExecError }> {
    const body: OpenBody = { ...b.open, ...(b.nativeId !== undefined ? { resume: b.nativeId } : {}) };
    const plan = this.planOpen(body);
    if (!plan.ok) return plan;
    const isObs = plan.value.instance.mode === 'observe';
    const needsSlot = !isObs && b.ended === true;
    if (needsSlot && this.cfg.maxBindings !== undefined && this.liveBindingCount() >= this.cfg.maxBindings)
      return { ok: false, error: execError('limit_reached', `this machine serves at most ${this.cfg.maxBindings} live non-observe bindings per host; raise or remove limits.maxBindings in ${this.cfg.path}`) };
    if (!isObs && this.cfg.maxConcurrentHarnesses !== undefined && this.harnessCount() >= this.cfg.maxConcurrentHarnesses)
      return { ok: false, error: execError('limit_reached', `this machine runs at most ${this.cfg.maxConcurrentHarnesses} headless harness sessions at a time; raise or remove limits.maxConcurrentHarnesses in ${this.cfg.path} or close an idle session`) };
    if (needsSlot) this.pendingLive.add(b.bid);
    try {
      let inst = plan.value.instance;
      let args = plan.value.args;
      // An observed terminal agent opened again on a command: its typed input journals here too (§5.3).
      if (inst.mode === 'observe') {
        const cursor = b.nativeId !== undefined ? this.journal.observeCursor(b, inst.name, b.nativeId) : undefined;
        args = {
          ...args,
          options: {
            ...args.options,
            ...(cursor ? { [OBSERVE_CURSOR_OPTION]: cursor, [OBSERVE_REOPEN_OPTION]: true } : {}),
            [INPUT_OPTION]: this.inputPort(b.bid),
          },
        };
      }
      // The journal keeps the name: it is resolved again here (never replaced by another model, PL-3).
      let resolution: Resolution | undefined;
      if (body.namedModel !== undefined) {
        const r = await this.resolveFor(body.namedModel, inst);
        if (!r.ok) return { ok: false, error: modelError(r.error) };
        resolution = r.value;
        const w = await this.withModel(b.bid, inst, args, body.run, r.value, false);
        if (!w.ok) return w;
        ({ instance: inst, args } = w);
      }
      const lm = await this.withLaunchMaterial(inst, args, 'headless');
      if (!lm.ok) {
        if (inst !== plan.value.instance) await this.dropModelInstance(inst.name);
        return lm;
      }
      args = lm.args;
      const reachTok = !isObs ? this.loadSessionToken(b.bid) : undefined;
      const envRes = await this.withSessionEnv(b.bid, plan.value.instance, inst, args, false, resolution, reachTok);
      if (!envRes.ok) {
        if (inst !== plan.value.instance) await this.dropModelInstance(inst.name);
        return envRes;
      }
      inst = envRes.instance;
      args = envRes.args;
      const opened = await this.openSession(b.bid, b.gen, inst, args, undefined, envRes.credProxy);
      if (!opened.ok) {
        if (inst !== plan.value.instance) await this.dropModelInstance(inst.name);
        return opened;
      }
      if (inst === plan.value.instance) this.ownServed.delete(b.bid);
      if (resolution) this.resolved.set(b.bid, resolution);
      else this.resolved.delete(b.bid);
      const esid = randomId('e');
      const nativeId = opened.nativeId ?? b.nativeId;
      this.journal.append({ k: 'bind', bid: b.bid, esid, gen: b.gen, he: Math.max(b.he, he), harness: b.harness, open: b.open, ...(nativeId !== undefined ? { nativeId } : {}) });
      // The new compute binding is announced before any event of it (§5.3); every `ev` carries its esid too.
      if (nativeId !== undefined) this.emit(b, { ts: Date.now(), level: 'debug', audience: 'internal', durability: 'durable', body: { t: 'session.bound', nativeId } });
      this.opened(b);
      if (resolution) this.warnModel(b, resolution);
      this.launchOutcome(b, lm.outcome);
      return { ok: true };
    } finally {
      if (needsSlot) this.pendingLive.delete(b.bid);
    }
  }

  /** What the session said while it opened (a `turn.adopted`), now under its binding's new esid. */
  private opened(b: BindingState): void {
    this.observeExited.delete(b.bid);
    const held = this.opening.get(b.bid) ?? [];
    this.opening.delete(b.bid);
    for (const ev of held) this.onEvent(this.live.get(b.bid)?.instance ?? b.harness, b.bid, ev);
    // It ended while it opened: closed now, after what it said.
    const ended = this.endedWhileOpening.get(b.bid);
    this.endedWhileOpening.delete(b.bid);
    if (ended !== undefined) this.onClosed(ended, b.bid);
  }

  /**
   * Close a binding's harness session on the host's word (or to replace it). A turn it leaves open
   * ends here with a `turn` record (no event: the host closed the session and settles its own
   * turns), so the binding is not `busy` when it is opened again.
   */
  private async closeLive(bid: string, reason: string): Promise<void> {
    this.checkedModels.delete(bid);
    this.paneAgainOf.delete(bid);
    const live = this.live.get(bid);
    if (!live) return;
    await live.credProxy?.close().catch(() => undefined);
    this.live.delete(bid);
    this.emitCapacityIfChanged();
    try {
      await bounded(this.dispatch(live.instance, { type: 'close', sessionKey: bid, reason }), this.deadlines.other);
    } catch (err) {
      this.log('warn', `close ${bid}: ${err instanceof Error ? err.message : String(err)}`);
    }
    // Its own process for a resolved model ends with it.
    if (this.modelInstances.has(live.instance)) {
      await this.dropModelInstance(live.instance);
      if (this.ownServed.get(bid) === live.instance) this.ownServed.delete(bid);
    }
    const b = this.journal.bindings.get(bid);
    if (b) for (const t of b.turns.values()) if (isOpen(t)) this.journal.append({ k: 'turn', bid, turnId: t.turnId, state: 'lost' });
  }

  /** Journal a command's result (fsynced at the next flush, before it is sent) and make the answer. */
  private result(b: BindingState, c: ExecCmd, r: { ok: true; value?: unknown } | { ok: false; error: ExecError }): ExecRes {
    const rec: JournalRecord = r.ok
      ? { k: 'res', bid: b.bid, cid: c.cid, n: c.n, ok: true, ...(r.value !== undefined ? { value: r.value } : {}) }
      : { k: 'res', bid: b.bid, cid: c.cid, n: c.n, ok: false, error: r.error };
    this.journal.append(rec);
    return r.ok ? { t: 'res', cid: c.cid, ok: true, ...(r.value !== undefined ? { value: r.value } : {}) } : { t: 'res', cid: c.cid, ok: false, error: r.error };
  }

  private answer(res: ExecRes | undefined): void {
    if (!res || !this.link) return;
    this.outQ.push(res);
    this.scheduleFlush();
  }

  // ---- harness servers and their events -----------------------------------

  private served(inst: Instance): Served {
    let s = this.servers.get(inst.name);
    if (s?.launch === inst) return s;
    for (const retained of this.retained.values()) if (retained.launch === inst) return retained;
    if (s) return s;
    const server = new HarnessServer(inst.adapter(this.log, this.blobs), {
      event: (key, _gen, ev) => this.onEvent(inst.name, key, ev),
      nativeId: (key, nativeId) => {
        // While a binding opens, its native id comes with the open's answer (the `bind` record).
        const b = this.journal.bindings.get(key);
        if (b && !this.opening.has(key) && b.nativeId !== nativeId) this.journal.append({ k: 'native', bid: key, nativeId });
      },
      closed: (key) => this.onClosed(inst.name, key),
      itemDiff: (key, diff: CapturedItemDiff) => this.itemDiffs.put(key, diff),
      log: (level, msg, data) => this.log(level, `${inst.name}: ${msg}`, data),
      fatal: (err) => this.log('error', `${inst.name}: the harness could not be made: ${err instanceof Error ? err.message : String(err)}`),
    });
    const probe = bounded(server.dispatch({ type: 'probe' }) as Promise<ProbeResult>, this.deadlines.open);
    probe.catch(() => { if (this.servers.get(inst.name) === s) this.servers.delete(inst.name); });
    s = { instance: inst.name, launch: inst, server, probe };
    this.servers.set(inst.name, s);
    return s;
  }

  private usesServer(s: Served) { return [...this.retained.values()].includes(s); }

  private forgetServer(bid: string, s: Served) {
    if (this.retained.get(bid) !== s) return;
    this.retained.delete(bid);
    if (this.servers.get(s.instance) === s || this.usesServer(s)) return;
    for (const [key, other] of this.servers) if (other === s) {
      this.servers.delete(key);
      void s.server.stop().catch(() => {});
    }
  }

  private async dispatch(instanceName: string, req: HarnessServerRequest, inst?: Instance): Promise<unknown> {
    const bid = 'sessionKey' in req ? req.sessionKey : undefined;
    const old = bid && this.retained.get(bid);
    const i = inst ?? this.instanceNamed(instanceName);
    const s = old && old.instance === instanceName ? old : i ? this.served(i) : undefined;
    if (!s) throw Object.assign(new Error(`no harness ${instanceName}`), { code: 'harness_unknown' });
    const pin = !!bid && req.type === 'open' && this.cfg.registry?.snapshot(instanceName) !== undefined;
    if (pin) this.retained.set(bid, s);
    try {
      await s.probe;
      return await s.server.dispatch(req);
    } catch (error) {
      if (pin) this.forgetServer(bid, s);
      throw error;
    } finally {
      if (bid && req.type === 'close') this.forgetServer(bid, s);
    }
  }

  private onEvent(instance: string, bid: string, ev: HarnessEvent, fromProxy = false): void {
    if (this.stopped) return;
    // How its turns reach it, as the session declares it (never inferred from the harness's name).
    if (ev.body.t === 'session.bound') {
      const input = (ev.body as { observe?: { input?: string } }).observe?.input;
      if (input === 'pane') this.paneTyped.add(bid);
      else if (input !== undefined) this.paneTyped.delete(bid);
      const observe = (ev.body as { observe?: { typeAhead?: unknown } }).observe;
      if (observe?.typeAhead === true) this.typedAhead.add(bid);
      else if (observe !== undefined) this.typedAhead.delete(bid);
    }
    const held = this.opening.get(bid);
    if (held) return void held.push(ev);
    const b = this.journal.bindings.get(bid);
    if (!b) return;
    const live = this.live.get(bid);
    if (live && live.instance !== instance) return;
    // Drop harness-emitted request events whose ID collides with an active proxy-owned request.
    if (
      !fromProxy &&
      live?.credProxy &&
      (ev.body.t === 'request.opened' || ev.body.t === 'request.resolved') &&
      live.credProxy.ownsRequest(ev.body.requestId)
    ) {
      return;
    }
    // Passing events (deltas, `durability: "ephemeral"`) are never journaled: they go to the host coalesced, lossy (§5.4, §6.1 class E).
    if (ev.durability === 'ephemeral' || ev.body.t === 'text.delta') return this.passing(b, ev);
    if (this.ephQ.size) this.dropStaleEph(bid, ev);
    // A terminal that left its conversation (an observed one or a pane's, decision 68): its notice is the close's reason.
    if (live && ev.body.t === 'notice' && ev.body.code === 'other' && isConversationEndNotice(ev.body.message)) {
      live.closeMessage = ev.body.message;
      return;
    }
    if (ev.body.t === 'turn.completed') {
      live?.interrupting.delete(ev.body.turnId);
      live?.credProxy?.cancelTurn(ev.body.turnId);
    }
    const isDriven = !this.isObserve(instance) && !this.paneInstances.has(instance);
    const isProxyReq =
      fromProxy ||
      ((ev.body.t === 'request.opened' || ev.body.t === 'request.resolved') && (live?.credProxy?.ownsRequest(ev.body.requestId) ?? false));
    if (live && (isDriven || isProxyReq)) {
      if (ev.body.t === 'request.opened') {
        const activeTurn = ev.turnId ?? this.journal.firstOpenTurn(b)?.turnId;
        live.openRequests.set(ev.body.requestId, activeTurn !== undefined && ev.turnId === undefined ? { ...ev, turnId: activeTurn } : ev);
        live.answeredRequests.delete(ev.body.requestId);
      } else if (ev.body.t === 'request.resolved') {
        live.openRequests.delete(ev.body.requestId);
        if (ev.body.decision !== null) {
          live.answeredRequests.add(ev.body.requestId);
          if (live.answeredRequests.size > 1024) {
            const oldest = live.answeredRequests.values().next().value;
            if (oldest !== undefined) live.answeredRequests.delete(oldest);
          }
        }
      } else if (ev.body.t === 'turn.completed') {
        for (const [id, r] of [...live.openRequests]) {
          if (r.turnId === ev.body.turnId) live.openRequests.delete(id);
        }
      }
    }
    // A pane binding's pane as declared now (step 1c: what a `rebound` answer says).
    if (ev.body.t === 'session.bound' && this.paneInstances.has(instance)) {
      const at = (ev.body as { observe?: { pane?: { server?: string; id?: string } } }).observe?.pane;
      if (at?.id) this.panePlaced.set(bid, { ...(at.server ? { server: at.server } : {}), id: at.id });
    }
    // An observe session's transcript cursor goes into the record, never on the wire (§4.6); a typed
    // input's result (`native.input`, §5.4) is journaled right after its event.
    const native = ev.native as { obs?: unknown; input?: unknown } | undefined;
    if (native && (native.obs !== undefined || native.input !== undefined)) {
      const { native: _native, ...rest } = ev;
      const obs = isObsCursor(native.obs) ? { ...native.obs } : undefined;
      if (obs) {
        delete obs.claudePin;
        const prior = isObsCursor(b.obs) && b.obs.nativeId === obs.nativeId ? b.obs.claudePin : undefined;
        if (prior !== undefined) obs.claudePin = prior;
        else if (this.isObserve(instance) && this.cfg.instances.get(instance)?.kind === 'claude-code') {
          const origin = obs.owner ? this.observer?.claudeOrigin?.(obs.owner, obs.nativeId) : undefined;
          obs.claudePin = origin ? this.pinClaude(origin, b.open.run.provider) ?? null : null;
        }
      }
      const pane = this.paneInstances.get(instance);
      const wake = obs && b.open.pane && !this.isHandPane(bid) ? paneWake(pane, ev, obs) : undefined;
      this.emit(b, rest as HarnessEvent, undefined, obs, wake);
      const res = native.input as InputRes | undefined;
      if (res?.step === 'res' && typeof res.turnId === 'string') this.journal.append({ k: 'input', bid, ...res });
    } else this.emit(b, ev);
    if (ev.body.t === 'turn.completed') this.wake(bid);
  }

  /**
   * The harness session ended by itself (it crashed, or exited): a turn it leaves open ends
   * `ambiguous harness_closed` (it may have done part of the work), then its last durable event
   * says the session is gone (`closed`), and the next command rebuilds it.
   */
  private onClosed(instance: string, bid: string): void {
    if (this.opening.has(bid)) return void this.endedWhileOpening.set(bid, instance);
    const b = this.journal.bindings.get(bid);
    const live = this.live.get(bid);
    if (!b || live?.instance !== instance) return;
    const retained = this.retained.get(bid);
    if (retained) this.forgetServer(bid, retained);
    if (live.credProxy) {
      void live.credProxy.close().catch(() => undefined);
    }
    this.live.delete(bid);
    this.emitCapacityIfChanged();
    this.checkedModels.delete(bid);
    if (this.modelInstances.has(instance)) {
      void this.dropModelInstance(instance);
      if (this.ownServed.get(bid) === instance) this.ownServed.delete(bid);
    }
    // An observed terminal agent exited: its session drained the transcript and ended its own turn (§3.4).
    const pane = this.paneInstances.has(instance);
    const closed = pane ? this.closeOf(bid) : undefined;
    // Its agent was ended by a close in a terminal agents-io did not open (decision 68): said so; that terminal stays.
    const heldClose = !closed && (pane || this.isObserve(instance)) && live.closeMessage === undefined ? this.heldCloseOf(b) : undefined;
    const heldSaid = heldClose
      ? `ended the agent in ${HostRuntime.tabWhere(heldClose.held!)} (asked ${heldClose.by ? `by ${heldClose.by}` : `by ${heldClose.why}`}); ${heldClose.why === 'archive' ? 'the terminal closes too when nothing else runs in it' : 'the terminal stays, it is yours'}`
      : undefined;
    const ended = this.paneEnded.get(bid);
    this.paneEnded.delete(bid);
    const reason = live.closeMessage ?? (this.isObserve(instance)
      ? 'the terminal agent exited'
      : closed
        ? `closed ${this.paneWhere(bid)} (asked ${closed.by ? `by ${closed.by}` : `by ${closed.why}`}); nothing is deleted: the next message starts it again in a new tab`
        : heldSaid
          ? `${heldSaid}; nothing is deleted: the next message starts it again in a new tab`
          : pane
            ? `the agent in ${this.paneWhere(bid)} ${this.paneHere.get(bid) ? 'exited' : 'did not start'}`
            : undefined);
    // It exited by itself after it was up (§5.7): its tab closes after the grace, when it ended cleanly.
    if (pane && !closed && ended?.how === 'exited') this.exitClose(b, ended);
    // Its terminal left this conversation (decision 68): the process and its tab are the new conversation's now, never ended by this binding's close.
    if (pane && (ended?.how === 'switched' || ended?.how === 'unbound')) this.leaveTab(bid);
    this.paneShown.delete(bid);
    this.panePlaced.delete(bid);
    for (const req of [...b.openRequests.values()]) {
      if ((this.isObserve(instance) || pane) && req.proxy !== true) continue;
      this.emit(b, {
        ts: Date.now(),
        ...(req.turnId !== undefined ? { turnId: req.turnId } : {}),
        level: 'detail',
        audience: req.audience ?? 'approval',
        durability: 'durable',
        body: { t: 'request.resolved', requestId: req.requestId, decision: null, by: 'runtime_cancelled' },
      });
    }
    for (const t of [...b.turns.values()].filter(isOpen)) {
      this.emit(b, {
        ts: Date.now(),
        turnId: t.turnId,
        level: 'primary',
        audience: 'status',
        durability: 'durable',
        body: { t: 'turn.completed', turnId: t.turnId, status: 'ambiguous', error: { code: 'harness_closed', retryable: false, message: 'the harness on this machine exited while this turn ran; it may have done part of the work; it is not rerun' } },
      });
    }
    // An observed terminal agent that exited (not one that left its conversation): startable again (decision 68), never closed.
    if (this.isObserve(instance) && live.closeMessage === undefined && this.observeExitedNow(b, heldSaid)) return void this.wake(bid);
    const ending = this.isObserve(instance) && live.closeMessage === undefined ? GONE_EXIT : reason;
    this.emit(b, { ts: Date.now(), level: 'primary', audience: 'status', durability: 'durable', body: { t: 'notice', code: 'other', message: ending ?? 'the harness session on this machine ended' } }, { reason: ending ?? 'harness exited' });
    this.wake(bid);
  }

  /** Number, journal and queue one durable event of a binding (sent after the next fsync). */
  private emit(b: BindingState, e: HarnessEvent, closed?: { reason: string }, obs?: ObsRecordCursor, wake?: ExecEv['agyWake']): void {
    if (e.body.t === 'turn.completed') void this.checkpoints?.finish(e.body.turnId, e.body.status === 'not_started');
    const x = b.lastX + 1;
    let tracker = this.taskReceipts.get(b);
    if (!tracker && e.body.t === 'item.completed') {
      tracker = new TaskReceipts();
      this.taskReceipts.set(b, tracker);
    }
    const task = tracker?.observe(b, x, e);
    this.journal.append({ k: 'ev', bid: b.bid, esid: b.esid, gen: b.gen, x, cls: classOf(e), e, ...(task ? { task } : {}), ...(wake ? { agyWake: wake } : {}), ...(closed ? { closed } : {}), ...(obs ? { obs } : {}) });
    this.scheduleFlush();
  }

  // ---- passing events (§5.4 `eph`, §6.1 class E) ----------------------------

  /**
   * Queue one passing event for the host: never journaled, never blocking a durable one. The latest of
   * each item wins (a binding's `text.delta`s of one item and stream are joined up to
   * `EXEC_EPH_LIMITS.deltaChars`); what waits goes out every `flushMs`, `perFlush` at a time. Dropped
   * while the link is down or not synced, or when the host does not take them (no `eph` feature).
   */
  private passing(b: BindingState, ev: HarnessEvent): void {
    if (!this.link || !this.synced || !this.hostFeatures.has(EXEC_HOST_FEATURES.eph)) return;
    const { native: _native, src: _src, ...e } = ev;
    const body = e.body;
    const key = `${b.bid}\u0000${body.t}\u0000${ephItem(e) ?? ''}${body.t === 'text.delta' ? `\u0000${body.stream}` : ''}`;
    const was = this.ephQ.get(key);
    if (was && body.t === 'text.delta' && was.e.body.t === 'text.delta') {
      const delta = was.e.body.delta + body.delta;
      if (delta.length > EXEC_EPH_LIMITS.deltaChars) return void this.ephLost.add(b.bid);
      was.e = { ...was.e, ts: e.ts, body: { ...was.e.body, delta } };
      return;
    }
    if (was) this.ephQ.delete(key);
    this.ephQ.set(key, { t: 'eph', bid: b.bid, esid: b.esid, gen: b.gen, e: { ...e, durability: 'ephemeral' } });
    if (this.ephQ.size > EXEC_EPH_LIMITS.maxQueued) {
      const [oldest, f] = this.ephQ.entries().next().value!;
      this.ephQ.delete(oldest);
      this.ephLost.add(f.bid);
    }
    if (!this.ephTimer) {
      this.ephTimer = setTimeout(() => this.flushEph(), EXEC_EPH_LIMITS.flushMs);
      this.ephTimer.unref?.();
    }
  }

  /** A durable end makes what still waits to pass for it stale: an item's (its `item.completed`, its final text), a turn's or the binding's. */
  private dropStaleEph(bid: string, ev: HarnessEvent): void {
    const body = ev.body;
    let stale: (f: ExecEph) => boolean;
    if (body.t === 'turn.completed' || body.t === 'session.closing') stale = () => true;
    else if (body.t === 'item.completed') stale = (f) => ephItem(f.e) === body.item.itemId;
    // A durable text replaces what streamed of it (its deltas, its unfinished snapshot).
    else if (body.t === 'text.snapshot') stale = (f) => f.e.body.t !== 'item.progress' && ephItem(f.e) === ephItem(ev);
    else return;
    for (const [key, f] of this.ephQ) if (f.bid === bid && stale(f)) this.ephQ.delete(key);
  }

  /** Send what waits to pass, `perFlush` at a time; all of it is dropped while the socket is backed up. */
  private flushEph(): void {
    this.ephTimer = undefined;
    const link = this.link;
    if (this.stopped || !link || !this.synced) return void this.ephQ.clear();
    if ((link.buffered?.() ?? 0) > EXEC_EPH_LIMITS.backpressureBytes) {
      for (const f of this.ephQ.values()) this.ephLost.add(f.bid);
      return void this.ephQ.clear();
    }
    let sent = 0;
    for (const [key, f] of this.ephQ) {
      if (sent >= EXEC_EPH_LIMITS.perFlush) break;
      this.ephQ.delete(key);
      if (this.ephLost.delete(f.bid)) f.lossy = true;
      if (JSON.stringify(f).length > this.maxFrame) {
        this.ephLost.add(f.bid);
        continue;
      }
      link.send(f);
      sent += 1;
    }
    if (this.ephQ.size && !this.ephTimer) {
      this.ephTimer = setTimeout(() => this.flushEph(), EXEC_EPH_LIMITS.flushMs);
      this.ephTimer.unref?.();
    }
  }

  // ---- sending ------------------------------------------------------------

  private scheduleFlush(): void {
    if (this.flushScheduled) return;
    this.flushScheduled = true;
    setImmediate(() => this.flushNow());
  }

  /** fsync what was appended, then send: durable events (within the window), then the answers, in order. */
  private flushNow(): void {
    this.flushScheduled = false;
    this.journal.sync();
    for (const b of this.journal.bindings.values()) this.durableX.set(b.bid, b.lastX);
    this.pump();
    const link = this.link;
    const q = this.outQ.splice(0);
    if (link) for (const f of q) link.send(f);
  }

  /** Send journaled, fsynced events above what this link has sent, with per-binding fair share while the window allows. */
  private pump(): void {
    const link = this.link;
    if (!link || !this.synced) return;
    let totalEv = 0;
    let totalBytes = 0;
    interface BindingPumpState {
      b: BindingState;
      sent: number;
      durable: number;
      bInflightEv: number;
      bInflightBytes: number;
      nextIdx: number;
      evCount: number;
    }
    const active: BindingPumpState[] = [];
    for (const b of this.journal.bindings.values()) {
      const sent = Math.max(this.sentX.get(b.bid) ?? b.ackX, b.ackX);
      if (this.sentX.get(b.bid) !== sent) this.sentX.set(b.bid, sent);
      const durable = this.durableX.get(b.bid) ?? 0;
      const evCount = this.journal.unackedCount(b);
      let bInflightEv = 0;
      let bInflightBytes = 0;
      let nextIdx = 0;
      for (; nextIdx < evCount; nextIdx++) {
        const e = this.journal.unackedAt(b, nextIdx)!;
        if (e.x > sent) break;
        bInflightEv += 1;
        bInflightBytes += eventBytes(e);
      }
      totalEv += bInflightEv;
      totalBytes += bInflightBytes;
      const hasUnsent = nextIdx < evCount && this.journal.unackedAt(b, nextIdx)!.x <= durable;
      if (bInflightEv > 0 || hasUnsent) {
        active.push({ b, sent, durable, bInflightEv, bInflightBytes, nextIdx, evCount });
      }
    }
    const activeCount = active.length;
    if (activeCount === 0) {
      this.checkReplays();
      return;
    }
    const fairEv = Math.max(1, Math.floor(this.window.events / activeCount));
    const fairBytes = Math.max(1, Math.floor(this.window.bytes / activeCount));
    const start = this.pumpCursor % activeCount;
    this.pumpCursor = (start + 1) % activeCount;

    const hasNext = (s: BindingPumpState): boolean => s.nextIdx < s.evCount && this.journal.unackedAt(s.b, s.nextIdx)!.x <= s.durable;
    const sendOne = (s: BindingPumpState, e: EvRecord, bytes: number): void => {
      link.send(evFrame(e, this.hostFeatures));
      s.sent = e.x;
      s.nextIdx += 1;
      s.bInflightEv += 1;
      s.bInflightBytes += bytes;
      totalEv += 1;
      totalBytes += bytes;
    };

    // Pass 1: anti-starvation fair share with bounded global overshoot ceiling.
    for (let i = 0; i < activeCount; i++) {
      const s = active[(start + i) % activeCount]!;
      while (hasNext(s)) {
        const e = this.journal.unackedAt(s.b, s.nextIdx)!;
        const bytes = eventBytes(e);
        if (s.bInflightEv >= fairEv || (s.bInflightBytes + bytes > fairBytes && s.bInflightEv > 0)) break;
        const withinOvershoot =
          totalEv < this.window.events * 2 && (totalBytes + bytes <= this.window.bytes * 2 || totalEv === 0);
        if (!withinOvershoot) break;
        sendOne(s, e, bytes);
      }
    }

    // Pass 2: work-conserving excess round-robin, capped at 50% per binding when multiple are active.
    const maxPerBindingEv = activeCount > 1 ? Math.max(fairEv, Math.floor(this.window.events / 2)) : this.window.events;
    const maxPerBindingBytes = activeCount > 1 ? Math.max(fairBytes, Math.floor(this.window.bytes / 2)) : this.window.bytes;
    while (totalEv < this.window.events) {
      let progressed = false;
      for (let i = 0; i < activeCount && totalEv < this.window.events; i++) {
        const s = active[(start + i) % activeCount]!;
        if (!hasNext(s)) continue;
        const e = this.journal.unackedAt(s.b, s.nextIdx)!;
        const bytes = eventBytes(e);
        if (totalBytes + bytes > this.window.bytes && totalEv > 0) continue;
        if (activeCount > 1) {
          if (s.bInflightEv >= maxPerBindingEv) continue;
          if (s.bInflightBytes + bytes > maxPerBindingBytes && s.bInflightEv > 0) continue;
        }
        sendOne(s, e, bytes);
        progressed = true;
      }
      if (!progressed) break;
    }

    for (const s of active) this.sentX.set(s.b.bid, s.sent);
    this.checkReplays();
  }

  /** Resolves when this link's replay of the binding reached the `lastX` its `hello` reported (§5.2). */
  private replayed(bid: string): Promise<void> {
    if (this.draining || this.stopped || this.replayCaughtUp(bid)) return Promise.resolve();
    return new Promise((done) => this.replayWaiters.push({ bid, done }));
  }

  private replayCaughtUp(bid: string): boolean {
    if (!this.synced) return false;
    const to = this.replayTo.get(bid);
    return to === undefined || (this.sentX.get(bid) ?? 0) >= to;
  }

  private checkReplays(): void {
    if (!this.replayWaiters.length) return;
    const waiting = this.replayWaiters;
    this.replayWaiters = [];
    for (const w of waiting) {
      if (this.replayCaughtUp(w.bid) || !this.journal.bindings.has(w.bid)) w.done();
      else this.replayWaiters.push(w);
    }
  }

  private turnEnds(bid: string, turnId: string, ms: number): Promise<boolean> {
    const ended = () => {
      const t = this.journal.bindings.get(bid)?.turns.get(turnId);
      return !t || t.state === 'completed' || t.state === 'lost';
    };
    if (ended()) return Promise.resolve(true);
    return new Promise((done) => {
      const timer = setTimeout(() => finish(), ms);
      const finish = () => {
        if (!ended() && Date.now() < deadline) return void this.waitTurn(bid, finish);
        clearTimeout(timer);
        done(ended());
      };
      const deadline = Date.now() + ms;
      this.waitTurn(bid, finish);
    });
  }

  private waitTurn(bid: string, cb: () => void): void {
    const list = this.turnWaiters.get(bid) ?? [];
    list.push(cb);
    this.turnWaiters.set(bid, list);
  }

  private wake(bid: string): void {
    const list = this.turnWaiters.get(bid);
    if (!list) return;
    this.turnWaiters.delete(bid);
    for (const cb of list) cb();
  }

  /** Resolve full text, child and diff requests with the same bound-session identity as the observer. */
  private itemTranscript(nativeId: string, kind: string, cwd?: string) {
    if (nativeKind(kind)) {
      const path = this.observer?.discovery.findTranscript(nativeId, kind);
      return path ? { path, kind } : undefined;
    }
    return this.transcripts(nativeId, kind, cwd);
  }

  private async readTranscriptDiff(
    kind: string | undefined,
    nativeId: string | undefined,
    q: { itemId?: string; path?: string; cwd?: string },
  ): Promise<NativeItemDiffResult | undefined> {
    if (!kind || !nativeId) return undefined;
    const t = this.itemTranscript(nativeId, kind, q.cwd);
    if (t) return readObservedItemDiff(t.kind, t.path, { ...q, nativeId });
    for (const inst of this.cfg.instances.values()) {
      if (inst.kind !== kind) continue;
      let a;
      try {
        a = inst.adapter(this.log, this.blobs);
      } catch {
        continue;
      }
      if (typeof a.readItemDiff !== 'function') continue;
      const hit = await a.readItemDiff(nativeId, q).catch(() => undefined);
      if (hit) return hit;
    }
    return undefined;
  }

  /**
   * Feature `item.full` (`session.item.full`, docs/HOSTS.md §4.53): one item's part, whole, read from
   * the session's transcript on this machine (found by the executor's transcript locator, observing
   * or not; else an instance's harness), paged here.
   */
  private async queryItemFull(args: Record<string, unknown>): Promise<{ ok: true; value: SessionItemFullAnswer } | { ok: false; error: ExecQueryError }> {
    const itemId = typeof args.itemId === 'string' && args.itemId ? args.itemId : undefined;
    if (!itemId) return { ok: false, error: { code: 'invalid_args', message: 'itemId is required', retryable: false } };
    const bid = typeof args.bid === 'string' && args.bid ? args.bid : undefined;
    const binding = bid ? this.journal.bindings.get(bid) : undefined;
    const kind = typeof args.kind === 'string' && args.kind ? args.kind : undefined;
    const nativeId = typeof args.nativeId === 'string' && args.nativeId ? args.nativeId : binding?.nativeId;
    const cwd = typeof args.cwd === 'string' && args.cwd ? args.cwd : undefined;
    const part = args.part === 'result' || args.part === 'input' || args.part === 'text' ? args.part : undefined;
    const sessionKey = typeof args.sessionKey === 'string' ? args.sessionKey : '';
    let found: NativeItemFull | undefined;
    const active = binding && !binding.ended && this.live.get(binding.bid);
    if (binding && active && (!nativeId || binding.nativeId === nativeId)) {
      const served = this.retained.get(binding.bid) ?? this.servers.get(active.instance);
      found = served?.server.sessionOf(binding.bid)?.readItemFull?.(itemId);
    }
    if (!found?.found && kind && nativeId) {
      const t = this.itemTranscript(nativeId, kind, cwd);
      if (t) found = await readObservedItemFull(t.kind, t.path, { itemId, nativeId, ...(cwd ? { cwd } : {}) }).catch(() => undefined);
      if (!found?.found) {
        for (const inst of this.cfg.instances.values()) {
          if (inst.kind !== kind) continue;
          let a;
          try {
            a = inst.adapter(this.log, this.blobs);
          } catch {
            continue;
          }
          if (typeof a.readItemFull !== 'function') continue;
          const hit = await a.readItemFull(nativeId, { itemId, ...(cwd ? { cwd } : {}) }).catch(() => undefined);
          if (hit?.found) {
            found = hit;
            break;
          }
        }
      }
    }
    const chosen = itemFullPart(found ?? { found: false }, part);
    const base = { sessionKey, itemId, part: chosen };
    if (!found?.found) return { ok: true, value: { ...base, available: false, reason: 'not_found', text: '', offset: 0, total: 0, bytes: 0 } };
    const offset = typeof args.offset === 'number' ? args.offset : 0;
    const maxChars = typeof args.maxChars === 'number' ? args.maxChars : undefined;
    return { ok: true, value: pageItemFull(base, found[chosen], offset, maxChars) };
  }

  /**
   * Feature `item.full` (`session.item.children`, docs/HOSTS.md §4.54): the items a subagent item's
   * run produced, read from its own record beside the session's transcript on this machine.
   */
  private async queryItemChildren(args: Record<string, unknown>): Promise<{ ok: true; value: SessionItemChildrenAnswer } | { ok: false; error: ExecQueryError }> {
    const itemId = typeof args.itemId === 'string' && args.itemId ? args.itemId : undefined;
    if (!itemId) return { ok: false, error: { code: 'invalid_args', message: 'itemId is required', retryable: false } };
    const bid = typeof args.bid === 'string' && args.bid ? args.bid : undefined;
    const binding = bid ? this.journal.bindings.get(bid) : undefined;
    const kind = typeof args.kind === 'string' && args.kind ? args.kind : undefined;
    const nativeId = typeof args.nativeId === 'string' && args.nativeId ? args.nativeId : binding?.nativeId;
    const sessionKey = typeof args.sessionKey === 'string' ? args.sessionKey : '';
    const offset = typeof args.offset === 'number' ? args.offset : undefined;
    const limit = typeof args.limit === 'number' ? args.limit : undefined;
    const base = { sessionKey, itemId };
    const t = kind && nativeId ? this.itemTranscript(nativeId, kind) : undefined;
    if (!t) return { ok: true, value: pageItemChildren(base, { found: false, items: [] }, offset, limit) };
    const found = await readItemChildren(t.kind, t.path, itemId, (id, k) => this.transcripts(id, k)?.path, undefined, args.includeMessages === true).catch(() => ({ found: false, items: [] }));
    return { ok: true, value: pageItemChildren(base, found, offset, limit) };
  }

  /**
   * Feature `item.diff` (SI-9): answer `session.item.diff` from the executor's bounded
   * non-streamed store or native transcript on disk. Never returns hunks for secret-shaped files
   * across the executor link by default.
   */
  private async queryItemDiff(
    args: Record<string, unknown>,
  ): Promise<{ ok: true; value: SessionItemDiffAnswer } | { ok: false; error: ExecQueryError }> {
    const itemId = typeof args.itemId === 'string' && args.itemId ? args.itemId : undefined;
    if (!itemId) return { ok: false, error: { code: 'invalid_args', message: 'itemId is required', retryable: false } };
    const bid = typeof args.bid === 'string' && args.bid ? args.bid : undefined;
    const binding = bid ? this.journal.bindings.get(bid) : undefined;
    const kind = typeof args.kind === 'string' && args.kind ? args.kind : undefined;
    const nativeId = typeof args.nativeId === 'string' && args.nativeId ? args.nativeId : binding?.nativeId;
    const cwd = typeof args.cwd === 'string' && args.cwd ? args.cwd : undefined;
    const extraDirs = Array.isArray(args.extraDirs) ? args.extraDirs.filter((x): x is string => typeof x === 'string' && x.length > 0) : [];
    const filterPath = typeof args.path === 'string' && args.path ? args.path : undefined;
    const cursor = typeof args.cursor === 'string' ? args.cursor : undefined;
    const maxLines = typeof args.maxLines === 'number' ? args.maxLines : undefined;
    const maxBytes = typeof args.maxBytes === 'number' ? args.maxBytes : undefined;
    // Secrets never cross the executor link by default (SI-9).
    const allowSecrets = false;
    const allowOutside = args.allowOutside === true;

    let source: ItemDiffSource = 'none';
    let turnId: string | undefined;
    let rawFiles: DiffFilePatch[] = [];
    let reason: ItemDiffUnavailableReason | undefined;

    const stored = bid ? this.itemDiffs.get(bid, itemId) : undefined;
    if (stored) {
      source = 'store';
      turnId = stored.turnId;
      rawFiles = stored.files;
      reason = stored.reason;
    } else {
      const hit = await this.readTranscriptDiff(kind, nativeId, { itemId, path: filterPath, cwd });
      if (hit && hit.found) {
        source = 'transcript';
        turnId = hit.turnId;
        rawFiles = hit.files;
        reason = hit.reason;
      } else {
        reason = hit?.reason ?? (bid && this.itemDiffs.wasEvicted(bid) ? 'evicted' : 'not_found');
      }
    }

    const scoped = applyScopeAndSecretsToPatches(rawFiles, { cwd, extraDirs, allowSecrets, allowOutside, filterPath });
    const paged = paginateDiffFiles(scoped.files, { cursor, maxLines, maxBytes });
    const hasContent = paged.files.some((f) => f.hunks.length > 0 || f.binary || f.oversized || f.redacted === 'secret' || f.op === 'move');
    const available = hasContent || (rawFiles.length > 0 && scoped.outside > 0 && !filterPath);
    if (!available && !reason) reason = scoped.outside > 0 ? 'outside_scope' : 'no_content';

    return {
      ok: true,
      value: {
        sessionKey: typeof args.sessionKey === 'string' ? args.sessionKey : '',
        itemId,
        ...(turnId ? { turnId } : {}),
        source,
        available,
        ...(!available && reason ? { reason } : {}),
        files: paged.files,
        outside: scoped.outside,
        truncated: paged.truncated || scoped.cut,
        ...(paged.nextCursor ? { nextCursor: paged.nextCursor } : {}),
      },
    };
  }

  /**
   * Feature `item.diff` (SI-9): answer `session.diff.file` for one file across the session or a
   * single turn from the executor's store or native transcript on disk.
   */
  private async queryDiffFile(
    args: Record<string, unknown>,
  ): Promise<{ ok: true; value: SessionDiffFileAnswer } | { ok: false; error: ExecQueryError }> {
    const path = typeof args.path === 'string' && args.path ? args.path : undefined;
    if (!path) return { ok: false, error: { code: 'invalid_args', message: 'path is required', retryable: false } };
    const bid = typeof args.bid === 'string' && args.bid ? args.bid : undefined;
    const binding = bid ? this.journal.bindings.get(bid) : undefined;
    const kind = typeof args.kind === 'string' && args.kind ? args.kind : undefined;
    const nativeId = typeof args.nativeId === 'string' && args.nativeId ? args.nativeId : binding?.nativeId;
    const cwd = typeof args.cwd === 'string' && args.cwd ? args.cwd : undefined;
    const extraDirs = Array.isArray(args.extraDirs) ? args.extraDirs.filter((x): x is string => typeof x === 'string' && x.length > 0) : [];
    const turnId = typeof args.turnId === 'string' && args.turnId ? args.turnId : undefined;
    const cursor = typeof args.cursor === 'string' ? args.cursor : undefined;
    const maxLines = typeof args.maxLines === 'number' ? args.maxLines : undefined;
    const maxBytes = typeof args.maxBytes === 'number' ? args.maxBytes : undefined;
    const allowSecrets = false;
    const allowOutside = args.allowOutside === true;

    const normWant = normalizeScopedRecordPath(path, cwd, extraDirs);
    if (!normWant.inside && !allowOutside) {
      return {
        ok: true,
        value: {
          sessionKey: typeof args.sessionKey === 'string' ? args.sessionKey : '',
          path,
          ...(turnId ? { turnId } : {}),
          source: 'session_record',
          entries: [],
          truncated: false,
        },
      };
    }

    const entries: SessionDiffFileEntry[] = [];
    const seenItems = new Set<string>();

    if (bid) {
      for (const d of this.itemDiffs.list(bid, turnId)) {
        const scoped = applyScopeAndSecretsToPatches(d.files, { cwd, extraDirs, allowSecrets, allowOutside, filterPath: path });
        for (const p of scoped.files) {
          seenItems.add(d.itemId);
          entries.push({
            itemId: d.itemId,
            ...(d.turnId ? { turnId: d.turnId } : {}),
            ts: d.ts,
            source: 'store',
            available: p.hunks.length > 0 || p.redacted === 'secret' || p.op === 'move',
            ...(p.hunks.length === 0 && !p.redacted && p.op !== 'move' ? { reason: d.reason ?? 'no_content' } : {}),
            patch: p,
          });
        }
      }
    }

    if (entries.length === 0) {
      const hit = await this.readTranscriptDiff(kind, nativeId, { path, cwd });
      if (hit?.entries) {
        for (const e of hit.entries) {
          if (turnId !== undefined && e.turnId !== turnId) continue;
          if (e.itemId && seenItems.has(e.itemId)) continue;
          if (e.patch) {
            const scoped = applyScopeAndSecretsToPatches([e.patch], { cwd, extraDirs, allowSecrets, allowOutside, filterPath: path });
            const p = scoped.files[0];
            if (!p) continue;
            entries.push({
              ...(e.itemId ? { itemId: e.itemId } : {}),
              ...(e.turnId ? { turnId: e.turnId } : {}),
              ...(e.ts !== undefined ? { ts: e.ts } : {}),
              source: 'transcript',
              available: p.hunks.length > 0 || p.redacted === 'secret' || p.op === 'move',
              ...(p.hunks.length === 0 && !p.redacted && p.op !== 'move' ? { reason: e.reason ?? 'no_content' } : {}),
              patch: p,
            });
          } else {
            entries.push({
              ...(e.itemId ? { itemId: e.itemId } : {}),
              ...(e.turnId ? { turnId: e.turnId } : {}),
              ...(e.ts !== undefined ? { ts: e.ts } : {}),
              source: 'transcript',
              available: false,
              reason: e.reason ?? 'no_content',
            });
          }
        }
      }
    }

    const paged = paginateDiffEntries(entries, { cursor, maxLines, maxBytes });
    return {
      ok: true,
      value: {
        sessionKey: typeof args.sessionKey === 'string' ? args.sessionKey : '',
        path,
        ...(turnId ? { turnId } : {}),
        source: 'session_record',
        entries: paged.entries,
        truncated: paged.truncated,
        ...(paged.nextCursor ? { nextCursor: paged.nextCursor } : {}),
      },
    };
  }
}

/** A resolver's refusal as a command's (`model_unknown`, `model_unavailable`, `model_source_failed`, `model_source_invalid`). */
function modelError(e: ModelSourceError): ExecError {
  return execError(e.code, e.message, e.detail);
}

/** Synchronously flush `{ t: 'observed' }` for `hostId` ahead of a witnessed `ExecRpc` when needed. */
export function flushObservedIfNeeded(
  runtimes: ReadonlyMap<string, HostRuntime>,
  hostId: string,
  minRev?: number,
): boolean {
  return runtimes.get(hostId)?.flushObservedIfNeeded(minRev) ?? false;
}

/** The item a passing event is of (`item.progress` names it in its body), if any. */
function ephItem(e: Pick<HarnessEvent, 'body' | 'itemId'>): string | undefined {
  return e.body.t === 'item.progress' ? e.body.itemId : e.itemId;
}

export function paneWake(pane: Pick<Instance, 'kind' | 'launch'> | undefined, e: AgyEvent, obs: Pick<ObsCursor, 'nativeId' | 'fileKey'>): ExecEv['agyWake'] {
  const wake = e[agyWake];
  if (wake && pane?.kind === 'acp' && acpInstanceFlavor(pane) === 'agy' &&
      wake.jobId.startsWith(obs.nativeId + ':') && wake.itemId.startsWith('ag:' + obs.fileKey + ':')) return wake;
}

/** A journaled event as this link's host takes it (`hostFeatures`: what its `welcome` listed). */
export function evFrame(e: EvRecord, hostFeatures: ReadonlySet<string>): ExecEv {
  const frame: ExecEv = {
    t: 'ev', bid: e.bid, esid: e.esid, gen: e.gen, x: e.x, e: forHost(e.e, hostFeatures),
    ...(e.agyWake && hostFeatures.has(EXEC_HOST_FEATURES.agyWake) ? { agyWake: e.agyWake } : {}),
    ...(e.task && hostFeatures.has(EXEC_HOST_FEATURES.taskReceipt) ? { task: e.task } : {}),
    ...(e.closed ? { closed: e.closed } : {}),
  };
  // Never send a frame the host would reject with 4400: the journal would replay it forever.
  return conformExecEv(frame).frame as ExecEv;
}

/**
 * An event in a form the host knows, decided at each send (never at the emit: the journal keeps the
 * event, and a host may be rolled back while it waits unacknowledged). A host that does not list
 * `launch.material` would close its link on that body and get it again at every reconnect: it gets a
 * `notice` with code `other` instead (the outcome, `debug`/`internal`; the skip notice as it is,
 * coded `other`). Its place in the binding's sequence is kept.
 */
function forHost(e: HarnessEvent, hostFeatures: ReadonlySet<string>): HarnessEvent {
  const body = e.body as { t: string; code?: string; state?: string; status?: string; rev?: string; reason?: string; error?: string; why?: string };
  if (e.confirmOnly && !hostFeatures.has(EXEC_HOST_FEATURES.questionConfirm)) {
    // A rollback must not interpret an unacked proof as an ordinary open.
    return { ts: e.ts, level: 'debug', audience: 'internal', durability: 'durable', body: { t: 'notice', code: 'other', message: 'terminal question confirmation unsupported' } };
  }
  if (body.t === 'session.closing' && body.why === 'idle' && !hostFeatures.has(EXEC_HOST_FEATURES.closingIdle)) {
    return { ...e, body: { ...(e.body as Record<string, unknown>), why: 'clean' } } as HarnessEvent;
  }
  if (!hostFeatures.has(EXEC_HOST_FEATURES.compacted) && body.t === 'session.compacted') {
    const msg = body.status === 'running' ? 'compacting context' : body.status === 'failed' ? `compaction failed${body.error ? `: ${body.error}` : ''}` : 'the conversation was compacted';
    return { ...e, level: 'detail', audience: 'status', body: { t: 'notice', code: body.status === 'failed' ? 'other' : 'compacting', message: msg } };
  }
  if (hostFeatures.has(EXEC_HOST_FEATURES.launchMaterial)) return e;
  if (body.t === 'launch.material')
    return { ...e, level: 'debug', audience: 'internal', body: { t: 'notice', code: 'other', message: `launch material ${body.state === 'applied' ? `applied${body.rev ? ` (rev ${body.rev})` : ''}` : `skipped (${body.reason ?? 'invalid'})`}` } };
  if (body.t === 'notice' && body.code === 'launch_material') return { ...e, body: { ...(e.body as { t: 'notice'; message: string }), code: 'other' } };
  return e;
}

/**
 * The closing notice of an observed terminal agent that exited with no conversation to start again
 * (decision 68: one that has one stays startable); the host ends the session on it.
 */
const DESKTOP_REOPEN = 'Open this conversation in Codex App to reconnect it.';
const GONE_EXIT = 'the terminal agent exited and its conversation is gone from this machine';

/** A path's real path, or the path as it is when it cannot be resolved. */
function realOr(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

/** The directory a transcript's own lines say its conversation ran in (Claude Code's `cwd`, Codex's `payload.cwd`), from its first 256 KiB. */
function transcriptCwd(path: string): string | undefined {
  let text: string;
  try {
    const fd = openSync(path, 'r');
    try {
      const buf = Buffer.allocUnsafe(256 * 1024);
      text = buf.subarray(0, readSync(fd, buf, 0, buf.length, 0)).toString('utf8');
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  }
  for (const line of text.split('\n')) {
    if (!line.includes('"cwd"')) continue;
    try {
      const v = JSON.parse(line) as { cwd?: unknown; payload?: { cwd?: unknown } };
      const cwd = typeof v.cwd === 'string' ? v.cwd : typeof v.payload?.cwd === 'string' ? v.payload.cwd : undefined;
      if (cwd !== undefined && cwd.startsWith('/')) return cwd;
    } catch {
      // a partial last line
    }
  }
  return undefined;
}
