import { createHash } from 'node:crypto';
import {
  authoritativeConversationId,
  canonicalHarnessKind,
  compareSemver,
  EXEC_BLOB_LIMITS,
  EXEC_CLOSE,
  EXEC_EPH_LIMITS,
  EXEC_FEATURES,
  EXEC_HOST_FEATURES,
  EXEC_LIMITS,
  EXEC_QUERY_DEADLINE_MS,
  EXEC_VERSION,
  execCid,
  hasValidExecRpcAuth,
  mediaBlocks,
  parseExecSrc,
  parseSemver,
  type ContentBlock,
  type ExecBlobChunk,
  type ExecBlobChunkGet,
  type ExecBlobPut,
  type ExecBlobPutAck,
  type ExecCapacity,
  type ExecEph,
  type ExecEv,
  type ExecHello,
  type ExecPaneLabel,
  type ExecHostFrame,
  type ExecInventoryEntry,
  type ExecInventoryFrame,
  type ExecLimitsInfo,
  type ExecObserved,
  type ExecObservedFrame,
  type ExecObservedStale,
  type ExecPaneInfo,
  type ExecAgentTools,
  type ExecQueryResult,
  type ExecReleaseOffer,
  type ExecRes,
  type ExecResume,
  type ExecRpc,
  type ExecSkillsStatus,
  type ExecStarting,
  type ExecUpdateApply,
  type ExecUpdateChunk,
  type ExecUpdateChunkGet,
  type ExecUpdatePrestage,
  type ExecUpdateReport,
  type ExecUpdateStatus,
  type ExecutorUpdatePolicy,
  type ExecutorVersionRelation,
  type HarnessEvent,
  type HarnessTurnView,
  type KernelAgentRpcRequest,
  type KernelAgentRpcResult,
  type KernelContext,
  type KernelDatabase,
  type KernelStatement,
  type PlacementMachineUpdate,
  type ReplayProgress,
  type SkillSetContent,
  type SessionEvent,
  type StartupProgress,
} from '@agents-io/protocol';
import { Enrollment, type WaitingJoin } from './enroll.js';
import { ephKey, LogTurns } from './filter.js';
import { newBid, newHostId } from './ids.js';
import { ensureTables, statements, TENANT, type CursorRow, type MachineRow, type ObserveRow, type OutboxRow, type OutboxState, type SessionRow } from './tables.js';
import { HostSkillSets } from './skill-sets.js';
import { ExecutorBundleResolver, ExecutorChunkServer, type ResolvedExecutorBundle } from './update-bundle.js';

/*
 * The session host's side of its executors (docs/design/host-executor §4.4, §5, §6.3, §7.1), one
 * per log database: shared by the harness kind `remote` (its sessions, from the first `open`) and
 * the feature module `executors` (its listener, from its `start`), which both reach it through the
 * database they are given (`ExecutorHost.of`), so neither needs a module-level singleton.
 *
 * It owns the outbox (commands numbered `n` per binding, sent in that order, resent with the same
 * `cid` when the executor provably never got them), the cursors (the highest event `x` per binding
 * whose log row is committed, read back from the rows' `src`), the links (one live per machine)
 * and the SYNC that a `hello` starts.
 *
 * First increment (§12.3): acks, racks and `welcome` follow a plain commit (no durability barrier
 * yet), so the guarantees hold against a process crash, not a power loss (§6.3).
 *
 * Observe-only (docs/design/observe-only §2.3): it keeps each machine's last `observed` list and the
 * adopted sessions (`module_executors_observe`); the `executors` feature adopts from them.
 */

/** The machine name of the host's own machine (its local observe child, observe-only §8.4): never an executor's invite. */
export const LOCAL_MACHINE_NAME = 'local';

/** Honest warning shown when a live remote executor is behind the host and lacks `observe.reliable`. */
export const UNTRUSTED_OBSERVE_WARNING = "this machine's sessions are not known exactly: update its executor";

/** Legacy CLI/adapter kind aliases normalized to canonical harness kinds in `harness/remote`. */
export const HARNESS_KIND_ALIASES: Readonly<Record<string, string>> = {
  claude: 'claude-code',
  antigravity: 'agy',
  'antigravity-cli': 'agy',
};

/** An observed terminal agent as the host lists it: the machine's entry, and the session that adopted it. */
export interface ObservedView extends ExecObserved {
  machine: string;
  machineId: string;
  /** The machine's link is live now (else: the list is its last one, `at`). */
  machineLive: boolean;
  /** The machine's list `rev` and when it came. */
  rev: number;
  at: number;
  /** When the executor's good scan this list is from ended (epoch ms), when it said so. */
  scannedAt?: number;
  /**
   * The list is kept, not confirmed: the executor's scans fail (`ps` does not answer), or it has not
   * listed its terminal agents yet since it started; since when, and why. Its entries are the last good list's.
   */
  stale?: ExecObservedStale;
  /** The host session that adopted it, if any. */
  session?: string;
  /** Last automatic follow/adopt refusal for this terminal agent, cleared on adoption or exit. */
  adoptError?: { code: string; message: string };
  /** Whether this machine's executor is trusted for exact terminal observation. */
  trusted?: boolean;
  /** Whether the owner ran `aio observe forget` on this conversation (`nativeId`). */
  forgotten?: boolean;
  /** Host-driven session key that already owns this `nativeId` (RS-10), if any. */
  drivenSession?: string;
  /** Whether `drivenSession` is currently live on its machine. */
  drivenLive?: boolean;
  /** Warning when this machine's executor is behind and lacks `observe.reliable` (omitted when trusted). */
  observeWarning?: string;
  /** Its executor takes a person's choice among `candidates` (feature `observe.choose`). */
  choose?: boolean;
}

/** A retained snapshot is useful to diagnose a terminal, but cannot identify its current holder.
 * Check both ids before any normalization can hide a different machine or conversation. */
export function observationIssue(e: ObservedView): 'stale' | 'identity_conflict' | undefined {
  if (!e.live || e.stale || e.herdrStale) return 'stale';
  if (!e.bound) return undefined;
  if (e.harnessKind !== undefined && canonicalHarnessKind(e.harnessKind, HARNESS_KIND_ALIASES) !== canonicalHarnessKind(e.kind, HARNESS_KIND_ALIASES)) return 'identity_conflict';
  const conversation = (raw?: string) => {
    const prefix = raw && /^(m_[a-z2-7]{20})\//.exec(raw.trim());
    return prefix && prefix[1] !== e.machineId ? undefined : authoritativeConversationId(raw, e.machineId);
  };
  const id = conversation(e.nativeId);
  if (!id || (e.conversationId !== undefined && conversation(e.conversationId) !== id)) return 'identity_conflict';
  return undefined;
}

interface ObservedSnapshot {
  entries: ObservedView[];
  /** Separate current lists, including empty ones, for placement and queued ownership checks. */
  current: Map<string, ObservedView[]>;
}

/** The host keys bindings by bare native id. A foreign prefix must stay visible. */
function observedNativeId(machineId: string, raw: string): string {
  return raw.startsWith(`${machineId}/`) ? raw.slice(machineId.length + 1) : raw;
}

/** Defense-in-depth (EX-9): subagents are never standalone observed agents, never auto-adopted, and never take a binding. */
export function isObservedSubagent(e: unknown): boolean {
  if (!e || typeof e !== 'object') return false;
  const r = e as Record<string, unknown>;
  return r.sessionKind === 'subagent' || (typeof r.parent === 'string' && r.parent.length > 0);
}

export type HostLog = (level: 'debug' | 'info' | 'warn' | 'error' | 'fatal', msg: string, data?: unknown) => void;

/** What the host needs of one live link (`HostLink`). */
export interface LinkHandle {
  readonly machineId: string;
  readonly instanceId: string | undefined;
  /** The `jid` of the executor's journal (from its `hello`). */
  readonly jid: string | undefined;
  /** Executor features declared in `hello.exec.features`. */
  readonly features?: readonly string[];
  /** `resume` sent: commands may go out. */
  readonly live: boolean;
  send(frame: ExecHostFrame): void;
  close(code: number, reason: string): void;
  /** Optional promise that resolves once the underlying WebSocket finishes its close handshake (TS-4 handover flush grace). */
  whenClosed?(): Promise<void>;
}

/** Narrow session-token lifecycle callbacks supplied by the kernel via `KernelContext`. */
export interface SessionTokenCallbacks {
  mintSessionToken(args: { hostId: string; sessionKey: string; agent?: string; machineId: string; bid: string; esid?: string }): { token: string; tokenHash: string };
  bindSessionTokenEsid(tokenHash: string, esid: string): void;
  hasActiveSessionToken(sessionKey: string, bid: string): boolean;
  revokeMachineTokens(machineId: string): void;
  revokeBindingTokens(bid: string): void;
}

/** Redact bearer tokens (`reachToken`, `rpc.token`) from any wire frame before logging. */
export function redactWireFrame(frame: Record<string, unknown>): Record<string, unknown> {
  if (!('reachToken' in frame) && !('token' in frame)) return frame;
  return {
    ...frame,
    ...('reachToken' in frame ? { reachToken: '[redacted]' } : {}),
    ...('token' in frame ? { token: '[redacted]' } : {}),
  };
}

/** Where a binding's events wait until its session pulls them. */
type Item = { ev: ExecEv; jid: string } | { own: HarnessEvent } | { eph: ExecEph };

/** A session attached to a binding (`RemoteSession`), as the host drives it. */
export interface BindingSession {
  journalReset?(logSeq: number): void;
  /** New items queued for it. */
  wake(): void;
  /** The host has no compute binding for it any more (the executor's journal was reset): end the stream once what is queued was pulled. */
  lost(reason: string): void;
  /** A newer session took the binding (the lane opened it again): end the stream now, leaving the queue to the newer one. */
  end(): void;
  /** Whether a live harness process currently backs this binding session (false while pane-pending). */
  processLive?(): boolean;
  /** Record the compute binding established by this session's `open` answer (`esid` and `mode`). */
  setOpenBinding?(esid: string, mode?: string): void;
  /** Update pending-start state and compute binding esid when an async `open` result arrives. */
  setPanePending?(pending: boolean, esid?: string): void;
}

/** One binding (session × instance on one machine) as this process tracks it. */
export interface Route {
  readonly bid: string;
  readonly sessionKey: string;
  readonly machineId: string;
  session?: BindingSession;
  readonly queue: Item[];
  /** The highest `x` received on the current link (hole detection). */
  recvX: number;
  /** The highest `x` handed to the lane in this process, and under which journal. */
  pulledX: number;
  pulledJid: string | undefined;
  /** `x` values the proxy dropped (never logged): they count as applied once everything below them is. */
  readonly dropped: Set<number>;
  /** The cursor: the journal and the highest applied `x` of it. */
  jid: string | undefined;
  appliedX: number;
  /** The log `seq` the cursor was last read up to. */
  logSeq: number;
  esid: string | undefined;
  /** Prior compute-binding esids superseded on this route (fenced against stale binding-lifecycle events, RS-10). */
  readonly supersededEsids: Set<string>;
  nativeId: string | undefined;
  /** Target `lastX` reported at the last `sync()` for replay progress tracking. */
  replayTargetX?: number;
  /** Byte lengths of received, not-yet-applied events keyed by `x`. */
  readonly evBytes: Map<number, number>;
  /** True once this process's latest `open` command for the binding failed without attaching a live session. */
  openFailed: boolean;
}

export interface ExecutorHostOptions {
  log?: HostLog;
  /** A session's durable log events after `fromSeq` (the kernel's read). */
  events?: (sessionKey: string, fromSeq: number) => SessionEvent[];
  /** Optional O(1) durable head seq lookup for a session (`HarnessKernel.head`). */
  head?: (sessionKey: string) => number;
  /** Optional O(1) indexed turn/request view (`HarnessKernel.turnView`). */
  turnView?: (sessionKey: string) => HarnessTurnView;
  /** Optional check for whether a session is archived (defaults to `session_index.archived_at` when present). */
  isArchived?: (sessionKey: string) => boolean;
  /** Builtin-only bounded range-read access to the host's blob store. */
  internalBlobs?: KernelContext['internalBlobs'];
  /** Put a blob an executor pushed (`blob.put`, HX-13) into the host's store (`KernelContext.blobs.put`). */
  putBlob?: (bytes: Uint8Array, meta: { mime: string }) => Promise<string>;
}

/** An error the host's harness kind throws, with a code the session layer reports. */
export class RemoteError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly retryable = false,
    readonly detail?: Record<string, unknown>,
  ) {
    super(message);
  }
}

const hosts = new WeakMap<KernelDatabase, ExecutorHost>();
/** The feature module that serves executors (`executors`); a `remote` instance needs it on. */
export const EXECUTORS_MODULE_ID = 'executors';

/** The `cid` tail of a turn's start sent again after a reopen for its model name (`reopenFor`): its own `reopen_needed` is not retried. */
const REOPEN_TURN_TAIL = ':r';
/** After a host (re)start, how long a machine may take to dial again before a sender is told it is offline (its backoff tops at 60 s ±20%). */
export const AWAY_GRACE_START_MS = 90_000;
/** After a machine's link went, how long before a sender is told it is offline (its first redials come within seconds). */
export const AWAY_GRACE_LINK_MS = 10_000;

export class ExecutorHost {
  /** The host of this database, created on first use (this process's `hostEpoch` is raised then). */
  static of(db: KernelDatabase, o: ExecutorHostOptions = {}): ExecutorHost {
    let h = hosts.get(db);
    if (!h) {
      h = new ExecutorHost(db, o);
      hosts.set(db, h);
    }
    if (o.events && !h.events) h.events = o.events;
    if (o.head && !h.head) h.head = o.head;
    if (o.turnView && !h.turnView) h.turnView = o.turnView;
    if (o.isArchived && !h.isArchived) h.isArchived = o.isArchived;
    if (o.internalBlobs && !h.internalBlobs) h.internalBlobs = o.internalBlobs;
    if (o.putBlob && !h.putBlob) h.putBlob = o.putBlob;
    if (o.log && h.log === noLog) h.log = o.log;
    return h;
  }

  readonly hostId: string;
  /** This process's epoch, committed before any `welcome` (§4.4). */
  hostEpoch: number;
  readonly enroll: Enrollment;
  log: HostLog = noLog;
  audit: (machineId: string, what: string, data: Record<string, unknown>) => void = () => {};
  /** A join waits for the owner (the `executors` feature sends the approve card). */
  joinWaiting: (j: WaitingJoin) => void = () => {};
  /** Observed terminal lists or auto-adopt predicate inputs changed (for `reconcileAutoAdopt`, observe-only §15.3). */
  onObserved: (machineId?: string) => void = () => {};
  /** Where invite links point (`executors.publicUrl`); set by the feature module while it listens. */
  publicUrl: string | undefined;
  /** A newer host process owns this database, or the epoch was raised too often: serve no executor (§4.4). */
  conflict: string | undefined;
  /** Limits sent in `welcome` (tests lower them). */
  limits = { maxFrame: EXEC_LIMITS.maxFrame, window: { ...EXEC_LIMITS.window } };
  /** How long acks and racks are batched. */
  ackDelayMs = 50;

  private events: ExecutorHostOptions['events'];
  private head: ExecutorHostOptions['head'];
  private turnView: ExecutorHostOptions['turnView'];
  private isArchived: ExecutorHostOptions['isArchived'];
  private hasSessionIndex: boolean | undefined;
  private internalBlobs: KernelContext['internalBlobs'];
  private putBlob: ExecutorHostOptions['putBlob'];
  /** Blobs executors are pushing (`blob.put`), by `<machineId>/<reqId>`: the chunks so far. */
  private readonly puts = new Map<string, { ref: string; mime: string; totalSize: number; chunks: Buffer[]; got: number; at: number }>();
  private readonly blobGrants = new Map<string, Set<string>>();
  private readonly links = new Map<string, LinkHandle>();
  private readonly routes = new Map<string, Route>();
  /** Recent automatic follow/adopt refusals per `<machineId>/<nativeId>`, surfaced so refusals are never silent. */
  private readonly adoptErrors = new Map<string, { code: string; message: string; at: number }>();
  private readonly waiters = new Map<string, Set<(r: ExecRes) => void>>();
  private readonly dirtyAcks = new Set<string>();
  private readonly dirtyRacks = new Set<string>();
  /** Per session: which turns its log has settled (read incrementally). */
  private readonly logTurns = new Map<string, LogTurns>();
  private flushTimer: NodeJS.Timeout | undefined;
  private pumpQueued = false;
  private raises: number[] = [];
  /** Per machine: who waits for it to come back or go away (`RemoteHarness.availability`). */
  private readonly watchers = new Map<string, Set<(state: 'ready' | 'away') => void>>();
  /** Per machine: when its last link went (the away period's identity); before any, this process's start. */
  private readonly awayAt = new Map<string, number>();
  private readonly liveGen = new Map<string, number>();
  private readonly startedAt = Date.now();
  /** `stop` ran (the feature stops before the lanes detach): no machine is reported offline meanwhile. */
  stopping = false;
  /** Turns this process adopted after a restart (`turn.adopted` written once per binding and turn). */
  private readonly adopted = new Set<string>();
  /** Queries (`q`) waiting for their `qr`, by `qid`: the machine asked and how to answer the asker. */
  private readonly queries = new Map<string, { machineId: string; done: (r: ExecQueryResult) => void }>();
  private querySeq = 0;
  /**
   * Cached placement read models. `observedLists()` is a full scan (two table queries plus every
   * machine's `list_json` parse) and sits on every machines list and every session placement;
   * `inventoryOf`/`execInfo` each query and parse a machine row. The caches are rebuilt only when
   * a write or a link transition changes their inputs (see the `invalidate*` call sites).
   */
  private observedSnapshot: ObservedSnapshot | undefined;
  /** The statements this host runs, each prepared once (`statements`). */
  private readonly q: (sql: string) => KernelStatement;
  private readonly machineReadCache = new Map<string, { inventory: ExecInventoryEntry[]; exec: { defaultCwd?: string; features?: string[]; pane?: ExecPaneInfo; version?: string; impl?: string; agentTools?: ExecAgentTools; limits?: ExecLimitsInfo; helloAt?: number } | undefined }>();
  private readonly activeHarnessesByMachine = new Map<string, number>();
  private readonly chunkServer = new ExecutorChunkServer();
  private readonly bundleResolver = new ExecutorBundleResolver();
  /** The release this host's keeper is handing over to (EU-7), offered to stage ahead. */
  private nextRelease: { releaseRoot: string; version: string } | undefined;
  private readonly nextBundleResolver = new ExecutorBundleResolver();
  private updatePolicy: { default: ExecutorUpdatePolicy; perMachine: Record<string, ExecutorUpdatePolicy> } = { default: 'offered', perMachine: {} };
  private updateBundleOpts: { version?: string; releaseRoot?: string; dataDir?: string; explicitBundle?: string; url?: string } = {};
  private readonly updateReports = new Map<string, { report: ExecUpdateReport; updatedAt: number }>();
  private readonly startingByMachine = new Map<string, StartupProgress>();
  private updateSeq = 0;
  private readonly updateSeqs = new Map<string, number>();
  private readonly updateWaiters = new Set<() => void>();
  /** The host's skill set (feature `skills`) and what each machine said of it. */
  readonly skillSets: HostSkillSets;

  /** Drop the cached observed placement scan (rows, adoption links, adopt errors or live flags changed). */
  private invalidateObserved(): void {
    this.observedSnapshot = undefined;
  }

  /** Drop one machine's cached inventory/exec row and the enrollment list that carries its state. */
  private invalidateMachineRead(machineId: string): void {
    this.machineReadCache.delete(machineId);
    this.enroll.invalidateList();
  }
  /** Token hashes minted in memory for pending `open` commands so `res` can bind their `esid`. */
  private readonly pendingOpenTokens = new Map<string, string>();
  /** Cumulative count of executor events applied across routes in this host process. */
  private replayAppliedEvents = 0;
  /** Estimated unacked replay bytes remaining per connected machine. */
  private readonly machineUnackedBytes = new Map<string, number>();
  private agentRpcHandler:
    | ((req: KernelAgentRpcRequest) => Promise<KernelAgentRpcResult>)
    | undefined;
  private sessionTokens: SessionTokenCallbacks | undefined;
  private onBecameLive: ((machineId: string) => void) | undefined;

  private constructor(
    private readonly db: KernelDatabase,
    o: ExecutorHostOptions,
  ) {
    this.q = statements(db);
    if (o.log) this.log = o.log;
    this.events = o.events;
    this.head = o.head;
    this.turnView = o.turnView;
    this.isArchived = o.isArchived;
    this.internalBlobs = o.internalBlobs;
    this.putBlob = o.putBlob;
    ensureTables(db);
    this.skillSets = new HostSkillSets(db);
    this.rehydrateBlobGrants();
    this.hostId = this.hostIdentity();
    this.hostEpoch = this.raiseEpoch();
    this.enroll = new Enrollment(db, { hostId: () => this.hostId, publicUrl: () => this.publicUrl, audit: (m, w, d) => this.audit(m, w, d), onWaiting: (j) => this.joinWaiting(j) });
  }

  // ---- identity and epoch (§2.2, §4.4) ----------------------------------------

  private hostIdentity(): string {
    this.db.prepare('INSERT OR IGNORE INTO module_executors_host (k, v) VALUES (?, ?)').run('hostId', newHostId());
    return (this.db.prepare('SELECT v FROM module_executors_host WHERE k = ?').get('hostId') as { v: string }).v;
  }

  private storedEpoch(): number {
    const r = this.db.prepare('SELECT v FROM module_executors_host WHERE k = ?').get('hostEpoch') as { v: string } | undefined;
    return r ? Number(r.v) : 0;
  }

  /** Compare-and-set the stored epoch from `from` to `to`; false when another process changed it first. */
  private casEpoch(from: number, to: number): boolean {
    if (from === 0) {
      const r = this.db.prepare('INSERT OR IGNORE INTO module_executors_host (k, v) VALUES (?, ?)').run('hostEpoch', String(to)) as { changes?: number | bigint };
      return Number(r.changes ?? 0) === 1;
    }
    const r = this.db.prepare('UPDATE module_executors_host SET v = ? WHERE k = ? AND v = ?').run(String(to), 'hostEpoch', String(from)) as { changes?: number | bigint };
    return Number(r.changes ?? 0) === 1;
  }

  /** +1 per process start, by compare-and-set. */
  private raiseEpoch(): number {
    for (;;) {
      const cur = this.storedEpoch();
      if (this.casEpoch(cur, cur + 1)) return cur + 1;
    }
  }

  /**
   * An executor has seen a higher epoch than this process's (`bye{stale_host_epoch, seen}`). The
   * stored epoch still this process's own: the database was restored from a backup, so raise it
   * above `seen` (once, by compare-and-set) and let the executor reconnect. Higher: a newer process
   * owns the database; stop serving executors and never raise. Three raises within 60 s: stop too.
   */
  staleEpoch(seen: number): void {
    const stored = this.storedEpoch();
    if (stored !== this.hostEpoch) return this.stopServing(`epoch_conflict: a newer host process (epoch ${stored}) uses this database`);
    const now = Date.now();
    this.raises = [...this.raises.filter((t) => now - t < 60_000), now];
    if (this.raises.length >= 3) return this.stopServing('epoch_conflict: the host epoch was raised three times within 60 s');
    if (seen < this.hostEpoch) return;
    if (!this.casEpoch(stored, seen + 1)) return this.stopServing('epoch_conflict: another host process changed the epoch');
    this.log('warn', `an executor had seen host epoch ${seen}, above this host's ${stored} (restored from a backup?); raised to ${seen + 1}`);
    this.hostEpoch = seen + 1;
  }

  private stopServing(why: string): void {
    if (this.conflict) return;
    this.conflict = why;
    this.log('error', `${why}; this host serves no executor until it restarts`);
    for (const l of [...this.links.values()]) l.close(1000, 'epoch_conflict');
  }

  // ---- machines, pins, routes (§9.2) --------------------------------------------

  machine(name: string): MachineRow | undefined {
    return this.enroll.machineByName(name);
  }

  isLive(machineId: string): boolean {
    return this.links.get(machineId)?.live === true;
  }

  // ---- availability (§9.3) ----------------------------------------------------------

  /** When the machine's current away period began; undefined while it is live. */
  awaySince(machineId: string): number | undefined {
    if (this.isLive(machineId)) return undefined;
    return this.awayAt.get(machineId) ?? this.startedAt;
  }

  /**
   * When a sender may be told the machine is offline (`HarnessAvailability.noticeAt`): not while
   * this host stops (the links close because of it, not the machine), and not before the executor
   * had its chance to dial again: `AWAY_GRACE_START_MS` after this process started (its redial
   * backoff reaches 60 s while the host was down), `AWAY_GRACE_LINK_MS` after a link went.
   */
  awayNoticeAt(machineId: string): number {
    if (this.stopping) return Number.POSITIVE_INFINITY;
    const since = this.awaySince(machineId);
    if (since === undefined) return 0;
    return since + (this.awayAt.has(machineId) ? AWAY_GRACE_LINK_MS : AWAY_GRACE_START_MS);
  }

  /** Hear the machine go live (`ready`) or away; returns the unsubscribe. */
  watch(machineId: string, cb: (state: 'ready' | 'away') => void): () => void {
    const set = this.watchers.get(machineId) ?? new Set();
    this.watchers.set(machineId, set);
    set.add(cb);
    return () => {
      set.delete(cb);
      if (!set.size) this.watchers.delete(machineId);
    };
  }

  private tell(machineId: string, state: 'ready' | 'away'): void {
    // `observedLists` embeds each entry's `machineLive`; a link transition changes it.
    this.invalidateObserved();
    for (const cb of [...(this.watchers.get(machineId) ?? [])]) {
      try {
        cb(state);
      } catch (e) {
        this.log('warn', `machine ${machineId}: a watcher failed: ${(e as Error).message}`);
      }
    }
  }

  /** Wire narrow kernel callbacks for `agent.rpc`, session tokens, and deferred wake retries. */
  setReachCallbacks(cbs: {
    agentRpc?: (req: KernelAgentRpcRequest) => Promise<KernelAgentRpcResult>;
    sessionTokens?: SessionTokenCallbacks;
    onBecameLive?: (machineId: string) => void;
  }): void {
    this.agentRpcHandler = cbs.agentRpc;
    this.sessionTokens = cbs.sessionTokens;
    this.onBecameLive = cbs.onBecameLive;
  }

  /** Revoke all session tokens bound to `bid` (on binding close or forget). */
  revokeBindingTokens(bid: string): void {
    this.sessionTokens?.revokeBindingTokens(bid);
  }

  /** Dispatch an incoming `ExecRpc` frame from a live link to `KernelContext.agentRpc`. */
  async handleRpc(link: LinkHandle, rpc: ExecRpc, signal: AbortSignal): Promise<KernelAgentRpcResult> {
    if (this.stopping || !this.agentRpcHandler) {
      return { ok: false, code: 'host_unreachable', message: 'host is not serving agent RPCs', retryable: true };
    }
    if (this.links.get(link.machineId) !== link || !link.live) {
      return { ok: false, code: 'unauthorized', message: 'executor link is not live', retryable: false };
    }
    if (!hasValidExecRpcAuth(rpc)) {
      return { ok: false, code: 'bad_request', message: 'rpc frame requires exactly one of token or as', retryable: false };
    }
    if (rpc.as !== undefined) {
      const entry = this.findLiveObservedByMachineId(link.machineId, rpc.as.ref, rpc.as.nativeId);
      if (!entry) {
        return {
          ok: false,
          code: 'unauthorized',
          message: 'observed session witness is not live, bound, or permitted on this machine',
          retryable: false,
        };
      }
      // The session that follows it (its adoption on this machine: `entry` is this machine's list); none before it is adopted.
      const session = entry.session;
      if (session === undefined) {
        return { ok: false, code: 'forbidden', message: 'this terminal agent is not followed by the host: adopt it first (aio observe adopt)', retryable: false };
      }
      try {
        return await this.agentRpcHandler({
          as: { session, harness: entry.kind },
          op: rpc.op,
          body: rpc.body,
          machineId: link.machineId,
          signal,
        });
      } catch (e) {
        return { ok: false, code: 'internal', message: (e as Error).message, retryable: false };
      }
    }
    try {
      return await this.agentRpcHandler({
        token: rpc.token!,
        op: rpc.op,
        body: rpc.body,
        machineId: link.machineId,
        signal,
      });
    } catch (e) {
      return { ok: false, code: 'internal', message: (e as Error).message, retryable: false };
    }
  }

  private peerSupportsAgentRpc(link: LinkHandle): boolean {
    if (link.features) return link.features.includes(EXEC_FEATURES.agentRpc);
    return this.execInfo(link.machineId)?.features?.includes(EXEC_FEATURES.agentRpc) ?? false;
  }

  /** Monotonic generation incremented each time `machineId` becomes live (fences stale async auto-adopt errors). */
  machineLiveGen(machineId: string): number {
    return this.liveGen.get(machineId) ?? 0;
  }

  /** The link finished its SYNC: commands go out; the queues waiting for the machine start again. */
  becameLive(link: LinkHandle): void {
    if (this.links.get(link.machineId) !== link || !link.live) return;
    this.awayAt.delete(link.machineId);
    this.liveGen.set(link.machineId, (this.liveGen.get(link.machineId) ?? 0) + 1);
    this.clearMachineAdoptErrors(link.machineId);
    this.tell(link.machineId, 'ready');
    this.sendPrestage(link);
    this.sendSkillSet(link);
    try {
      this.onBecameLive?.(link.machineId);
    } catch (e) {
      this.log('warn', `machine ${link.machineId}: onBecameLive failed: ${(e as Error).message}`);
    }
  }

  // ---- host-restart adoption (§7.3) --------------------------------------------------

  /**
   * After a host restart, the turn the session's log shows open, when it was dispatched on this
   * binding and its outbox row is not settled (`queued`, `sent`, `accepted`): the executor may be
   * running it, so the proxy adopts it (`turn.adopted`, queued before anything the executor
   * replays) instead of letting the lane settle it `host_restarted`. Once per binding and turn.
   */
  /** Indexed O(1) turn view when wired by `HarnessKernel.turnView`. */
  turnViewFor(sessionKey: string): HarnessTurnView | undefined {
    return this.turnView?.(sessionKey);
  }

  adoptOpenTurn(r: Route): void {
    if (!this.turnView && !this.events) return;
    const turns = this.turnView?.(r.sessionKey) ?? new LogTurns(this.events!, r.sessionKey).refresh();
    const open = turns.openTurn();
    if (!open || this.adopted.has(`${r.bid}:${open.turnId}`)) return;
    const row = this.db
      .prepare("SELECT state FROM module_executors_outbox WHERE bid = ? AND op = 'startTurn' AND turn_id = ? AND state IN ('queued', 'sent', 'accepted')")
      .get(r.bid, open.turnId) as { state: string } | undefined;
    if (!row) return;
    this.adopted.add(`${r.bid}:${open.turnId}`);
    this.own(r, { ts: Date.now(), turnId: open.turnId, level: 'detail', audience: 'status', durability: 'durable', body: { t: 'turn.adopted', turnId: open.turnId, inputIds: open.inputIds } });
  }

  // ---- revocation (§4.5) --------------------------------------------------------------

  /**
   * `aio executor revoke <machine>`: its token is gone (the next upgrade gets 403) and its live link
   * closes now (4403). Its turns that were sent end `ambiguous executor_revoked` (they may have run),
   * the ones never sent end `failed machine_revoked`; its sessions' streams end, so their next turn
   * opens again and is refused `machine_revoked`, which rejects what waits in their queues with
   * the reply route (IN-1).
   */
  revoke(name: string, by?: string): { machineId: string } {
    const m = this.enroll.revoke(name, by);
    this.blobGrants.delete(m.machineId);
    // HX-3 / HX-12: revoke all machine session tokens BEFORE closing the link (4403).
    this.sessionTokens?.revokeMachineTokens(m.machineId);
    const link = this.links.get(m.machineId);
    if (link) {
      link.send({ t: 'bye', reason: 'revoked' });
      link.close(EXEC_CLOSE.revoked, 'revoked');
    }
    const bids = (this.db.prepare('SELECT bid FROM module_executors_sessions WHERE tenant = ? AND machine_id = ?').all(TENANT, m.machineId) as { bid: string }[]).map((x) => x.bid);
    for (const bid of bids) {
      const r = this.route(bid);
      if (!r) continue;
      for (const row of this.rows(bid, ['queued', 'sent', 'accepted'])) {
        if (row.op !== 'startTurn') {
          this.setState(row.bid, row.n, 'abandoned');
          continue;
        }
        if (row.state === 'queued') {
          this.setState(row.bid, row.n, 'abandoned');
          if (row.turn_id) this.own(r, { ts: Date.now(), turnId: row.turn_id, level: 'primary', audience: 'status', durability: 'durable', body: { t: 'turn.completed', turnId: row.turn_id, status: 'failed', error: { code: 'machine_revoked', retryable: false, message: `machine ${name} was revoked before this turn reached it; it did not run` } } });
        } else this.lose(r, row, 'executor_revoked', `machine ${name} was revoked while this ran; it may have done part of the work; it is not rerun`);
      }
      this.withdrawOpenRequests(r, new Set(), 'executor_revoked');
      r.session?.lost(`machine ${name} was revoked`);
    }
    // Queues waiting for the machine go on: their next open is refused `machine_revoked`.
    this.tell(m.machineId, 'ready');
    return { machineId: m.machineId };
  }

  /** The cached inventory entry `target` of a machine (from its last `hello`). */
  inventory(machineId: string, target: string): ExecInventoryEntry | undefined {
    return this.inventoryOf(machineId).find((i) => i.name === target);
  }

  /** A machine's whole cached inventory (from its last `hello`; none before one). */
  inventoryOf(machineId: string): ExecInventoryEntry[] {
    return this.machineRead(machineId).inventory;
  }

  /** What a machine's last `hello` said of its executor: its default directory (as its config writes it), features, version, impl, agent tools, limits, whether it opens herdr tabs (`pane`), and when it came (`helloAt`). */
  execInfo(machineId: string): { defaultCwd?: string; features?: string[]; pane?: ExecPaneInfo; version?: string; impl?: string; agentTools?: ExecAgentTools; limits?: ExecLimitsInfo; helloAt?: number } | undefined {
    return this.machineRead(machineId).exec;
  }

  /** Live active headless harness count reported by a connected executor (absent when unreported or away). */
  activeHarnessesOf(machineId: string): number | undefined {
    return this.isLive(machineId) ? this.activeHarnessesByMachine.get(machineId) : undefined;
  }

  /** An executor's `capacity` frame: live update of its active headless harness count. */
  capacity(link: LinkHandle, f: ExecCapacity): void {
    if (this.links.get(link.machineId) !== link) return;
    this.activeHarnessesByMachine.set(link.machineId, f.activeHarnesses);
  }

  /** The inventory/exec row of one machine, parsed once per hello and cached until that hello is replaced. */
  private machineRead(machineId: string): { inventory: ExecInventoryEntry[]; exec: { defaultCwd?: string; features?: string[]; pane?: ExecPaneInfo; version?: string; impl?: string; agentTools?: ExecAgentTools; limits?: ExecLimitsInfo; helloAt?: number } | undefined } {
    const cached = this.machineReadCache.get(machineId);
    if (cached) return cached;
    const r = this.db
      .prepare('SELECT inventory_json, exec_json FROM module_executors_machines WHERE tenant = ? AND machine_id = ?')
      .get(TENANT, machineId) as { inventory_json: string | null; exec_json: string | null } | undefined;
    const inventory = r?.inventory_json ? (JSON.parse(r.inventory_json) as ExecInventoryEntry[]) : [];
    let exec: { defaultCwd?: string; features?: string[]; pane?: ExecPaneInfo; version?: string; impl?: string; agentTools?: ExecAgentTools; limits?: ExecLimitsInfo; helloAt?: number } | undefined;
    if (r?.exec_json) {
      try {
        exec = JSON.parse(r.exec_json) as { defaultCwd?: string; features?: string[]; pane?: ExecPaneInfo; version?: string; impl?: string; agentTools?: ExecAgentTools; limits?: ExecLimitsInfo; helloAt?: number };
      } catch {
        exec = undefined;
      }
    }
    const value = { inventory, exec };
    this.machineReadCache.set(machineId, value);
    return value;
  }

  /**
   * The binding of (session, instance), pinned to its machine at the first open (first value wins,
   * §9.2): an open whose instance now names another machine fails `machine_mismatch`.
   */
  pin(sessionKey: string, instance: string, machine: MachineRow): SessionRow {
    this.db
      .prepare('INSERT OR IGNORE INTO module_executors_sessions (tenant, session_key, instance, machine_id, bid, pinned_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(TENANT, sessionKey, instance, machine.machine_id, newBid(), Date.now());
    const row = this.db.prepare('SELECT * FROM module_executors_sessions WHERE tenant = ? AND session_key = ? AND instance = ?').get(TENANT, sessionKey, instance) as unknown as SessionRow;
    if (row.machine_id !== machine.machine_id) {
      const pinned = this.enroll.machineById(row.machine_id)?.name ?? row.machine_id;
      throw new RemoteError('machine_mismatch', `session ${sessionKey} runs on machine ${pinned}, not ${machine.name}; it stays on the machine it started on`);
    }
    return row;
  }

  private sessionByBid(bid: string): SessionRow | undefined {
    return this.db.prepare('SELECT * FROM module_executors_sessions WHERE bid = ?').get(bid) as SessionRow | undefined;
  }

  /** A binding this host has, by its id (session-placement §5.7: a tab an executor lists names its binding). */
  bindingByBid(bid: string): SessionRow | undefined {
    const row = this.sessionByBid(bid);
    return row && row.tenant === TENANT ? row : undefined;
  }

  /** The generation of a binding's last `open` (a command that is no turn carries it; 0 before any). */
  lastGen(bid: string): number {
    const open = this.db.prepare("SELECT body_json FROM module_executors_outbox WHERE bid = ? AND op = 'open' ORDER BY n DESC LIMIT 1").get(bid) as { body_json: string } | undefined;
    const gen = open ? (JSON.parse(open.body_json) as { gen?: unknown }).gen : undefined;
    return typeof gen === 'number' ? gen : 0;
  }

  /**
   * A command nobody waits for any more (session-placement §5.7: a close whose answer did not come
   * in time): never sent or resent after this (a tab closing later on someone's screen would
   * surprise them); one the executor already has runs there, and its answer changes nothing here.
   */
  abandonCommand(bid: string, cid: string): void {
    this.db.prepare("UPDATE module_executors_outbox SET state = 'abandoned', at = ? WHERE bid = ? AND cid = ? AND state IN ('queued', 'sent')").run(Date.now(), bid, cid);
  }

  /** The route of a binding this host knows, created on first use (its cursor recovered from the log). */
  route(bid: string): Route | undefined {
    let r = this.routes.get(bid);
    if (r) return r;
    const row = this.sessionByBid(bid);
    if (!row) return undefined;
    const c = this.db.prepare('SELECT * FROM module_executors_cursors WHERE bid = ?').get(bid) as CursorRow | undefined;
    r = {
      bid,
      sessionKey: row.session_key,
      machineId: row.machine_id,
      queue: [],
      recvX: 0,
      pulledX: 0,
      pulledJid: undefined,
      dropped: new Set(),
      jid: c?.jid ?? undefined,
      appliedX: c?.applied_x ?? 0,
      logSeq: c?.log_seq ?? 0,
      esid: row.esid ?? undefined,
      supersededEsids: new Set(),
      nativeId: row.native_id ?? undefined,
      evBytes: new Map(),
      openFailed: false,
    };
    this.routes.set(bid, r);
    // Cursor recovery (§6.3): the log rows carry their `src`; the checkpoint may be behind them.
    this.readApplied(r);
    r.recvX = r.appliedX;
    return r;
  }

  attach(bid: string, s: BindingSession): Route {
    const r = this.route(bid)!;
    r.openFailed = false;
    if (r.session && r.session !== s) r.session.end();
    r.session = s;
    if (r.queue.length) s.wake();
    return r;
  }

  detach(bid: string, s: BindingSession): void {
    const r = this.routes.get(bid);
    if (r?.session !== s) return;
    r.session = undefined;
    if (r.openFailed) this.dropQueuedEvents(r);
  }

  private isSessionArchived(sessionKey: string): boolean {
    if (this.isArchived) return this.isArchived(sessionKey);
    if (this.hasSessionIndex === undefined) {
      this.hasSessionIndex = this.db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'session_index'").get() !== undefined;
    }
    if (!this.hasSessionIndex) return false;
    const row = this.q('SELECT archived_at FROM session_index WHERE session_key = ?').get(sessionKey) as { archived_at: number | null } | undefined;
    return row !== undefined && row.archived_at !== null;
  }

  /** Drop and ack unpulled durable events queued on an unattached route whose consumer cannot run. */
  private dropQueuedEvents(r: Route): void {
    if (r.session) return;
    for (let i = r.queue.length - 1; i >= 0; i--) {
      const item = r.queue[i]!;
      if (!('ev' in item)) continue;
      r.queue.splice(i, 1);
      if (item.ev.x <= (r.replayTargetX ?? 0)) r.evBytes.set(item.ev.x, JSON.stringify(item.ev.e).length);
      this.droppedX(r.bid, item.ev.x);
    }
  }

  /** The binding's compute binding changed (an `open` answer, a `session.bound`). */
  setBinding(bid: string, o: { esid?: string; nativeId?: string }): void {
    const r = this.route(bid);
    if (!r) return;
    const nativeId = o.nativeId !== undefined && !o.nativeId.startsWith('pending:') ? o.nativeId : undefined;
    if (o.esid !== undefined) {
      if (r.esid !== undefined && r.esid !== o.esid) {
        r.supersededEsids.add(r.esid);
        if (r.supersededEsids.size > 64) {
          const oldest = r.supersededEsids.values().next().value;
          if (oldest !== undefined) r.supersededEsids.delete(oldest);
        }
      }
      r.esid = o.esid;
    }
    if (nativeId !== undefined) r.nativeId = nativeId;
    this.db.prepare('UPDATE module_executors_sessions SET esid = COALESCE(?, esid), native_id = COALESCE(?, native_id) WHERE bid = ?').run(o.esid ?? null, nativeId ?? null, bid);
  }

  private grantBlobsFromBody(machineId: string, body: Record<string, unknown>): void {
    const inputs = body.inputs;
    if (!Array.isArray(inputs)) return;
    let set = this.blobGrants.get(machineId);
    for (const inp of inputs) {
      if (!inp || typeof inp !== 'object') continue;
      const content = (inp as { content?: unknown }).content;
      if (!Array.isArray(content)) continue;
      for (const block of mediaBlocks(content as readonly ContentBlock[])) {
        if (typeof block.ref === 'string' && block.ref.length > 0) {
          if (!set) this.blobGrants.set(machineId, (set = new Set()));
          set.add(block.ref);
        }
      }
    }
  }

  private rehydrateBlobGrants(): void {
    const rows = this.db
      .prepare("SELECT s.machine_id, o.body_json FROM module_executors_outbox o JOIN module_executors_sessions s ON s.bid = o.bid WHERE o.op = 'startTurn' AND o.state IN ('queued', 'sent')")
      .all() as Array<{ machine_id: string; body_json: string }>;
    for (const row of rows) {
      try {
        const body = JSON.parse(row.body_json) as Record<string, unknown>;
        this.grantBlobsFromBody(row.machine_id, body);
      } catch {
        // Ignore malformed outbox JSON during rehydration.
      }
    }
  }

  /** Serve one bounded range-read of a blob granted to `machineId` (`blob.chunk.get`). */
  async handleBlobChunkGet(machineId: string, req: ExecBlobChunkGet): Promise<ExecBlobChunk> {
    const err = (code: string, message: string): ExecBlobChunk => ({ t: 'blob.chunk', reqId: req.reqId, ref: req.ref, error: { code, message } });
    if (!this.blobGrants.get(machineId)?.has(req.ref)) {
      return err('forbidden', 'blob ref is not granted to this machine');
    }
    if (!this.internalBlobs) {
      return err('not_found', 'blob store unavailable');
    }
    if (
      !Number.isInteger(req.offset) ||
      req.offset < 0 ||
      !Number.isInteger(req.length) ||
      req.length < 1 ||
      req.length > EXEC_BLOB_LIMITS.maxChunkBytes
    ) {
      return err('bad_request', 'invalid chunk offset or length');
    }
    try {
      const info = await this.internalBlobs.stat(req.ref);
      if (!info) return err('not_found', 'blob not found');
      if (info.size > EXEC_BLOB_LIMITS.maxBlobBytes) return err('too_large', 'blob exceeds maxBlobBytes');
      if (req.offset > info.size || (info.size > 0 && req.offset >= info.size)) {
        return err('bad_request', 'chunk offset out of range');
      }
      const readLen = Math.min(req.length, EXEC_BLOB_LIMITS.maxChunkBytes);
      const chunk = await this.internalBlobs.readChunk(req.ref, req.offset, readLen);
      if (!chunk) return err('not_found', 'blob not found');
      const dataBase64 = Buffer.from(chunk.bytes.buffer, chunk.bytes.byteOffset, chunk.bytes.byteLength).toString('base64');
      const eof = req.offset + chunk.bytes.byteLength >= chunk.totalSize;
      return {
        t: 'blob.chunk',
        reqId: req.reqId,
        ref: req.ref,
        offset: req.offset,
        totalSize: chunk.totalSize,
        mime: chunk.mime,
        ...(chunk.name !== undefined ? { name: chunk.name } : {}),
        dataBase64,
        eof,
      };
    } catch (e) {
      this.log('warn', `blob.chunk.get failed for ${machineId} ${req.ref}: ${e instanceof Error ? e.message : String(e)}`);
      return err('read_failed', 'blob read failed');
    }
  }

  /**
   * Take one chunk of a blob an executor pushes (`blob.put`, HX-13): chunks of one `reqId` in order
   * from 0, at most `EXEC_BLOB_LIMITS.maxPutBytes` in all and `maxPutsInFlight` blobs a machine at a
   * time; at `eof` the whole goes into the store if its sha256 is `ref`. What a machine pushes is
   * bytes only: which session names them is the events' to say (SE-7: a ref counts for a session
   * once its log records it).
   */
  async handleBlobPut(machineId: string, f: ExecBlobPut): Promise<ExecBlobPutAck> {
    const ack = (o: Partial<ExecBlobPutAck> = {}): ExecBlobPutAck => ({ t: 'blob.put.ack', reqId: f.reqId, ref: f.ref, ...o });
    const err = (code: string, message: string) => {
      this.puts.delete(key);
      return ack({ error: { code, message } });
    };
    const key = `${machineId}/${f.reqId}`;
    if (!this.putBlob) return ack({ error: { code: 'unsupported', message: 'this host takes no pushed blobs' } });
    if (!/^sha256:[0-9a-f]{64}$/.test(f.ref)) return err('bad_request', 'ref must be sha256:<hex>');
    if (f.totalSize < 1 || f.totalSize > EXEC_BLOB_LIMITS.maxPutBytes) return err('too_large', `a pushed blob is 1 to ${EXEC_BLOB_LIMITS.maxPutBytes} bytes`);
    const now = Date.now();
    for (const [k, p] of this.puts) if (now - p.at > 5 * EXEC_BLOB_LIMITS.chunkTimeoutMs) this.puts.delete(k);
    let p = this.puts.get(key);
    if (f.offset === 0) {
      const mine = [...this.puts.keys()].filter((k) => k.startsWith(`${machineId}/`) && k !== key).length;
      if (mine >= EXEC_BLOB_LIMITS.maxPutsInFlight) return ack({ error: { code: 'busy', message: 'too many blob pushes in flight from this machine' } });
      p = { ref: f.ref, mime: f.mime, totalSize: f.totalSize, chunks: [], got: 0, at: now };
      this.puts.set(key, p);
    }
    if (!p || p.ref !== f.ref || p.totalSize !== f.totalSize || f.offset !== p.got) return err('bad_request', 'chunks of a push come in order from offset 0');
    const data = Buffer.from(f.dataBase64, 'base64');
    if (data.length > EXEC_BLOB_LIMITS.maxChunkBytes || p.got + data.length > p.totalSize) return err('bad_request', 'chunk too large');
    p.chunks.push(data);
    p.got += data.length;
    p.at = now;
    if (!f.eof) return p.got < p.totalSize ? ack({ offset: f.offset }) : err('bad_request', 'all bytes came without eof');
    this.puts.delete(key);
    if (p.got !== p.totalSize) return ack({ error: { code: 'bad_request', message: 'eof before every byte came' } });
    const bytes = Buffer.concat(p.chunks);
    if (`sha256:${createHash('sha256').update(bytes).digest('hex')}` !== p.ref) return ack({ error: { code: 'bad_ref', message: 'the bytes do not hash to ref' } });
    try {
      await this.putBlob(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength), { mime: p.mime });
      return ack({ offset: f.offset, stored: true });
    } catch (e) {
      this.log('warn', `blob.put from ${machineId} ${p.ref}: ${e instanceof Error ? e.message : String(e)}`);
      return ack({ error: { code: 'write_failed', message: 'the blob could not be stored' } });
    }
  }

  // ---- the outbox (§5.3, §7.1) ---------------------------------------------------

  /**
   * Record a command (synchronous: it may run inside the session layer's log transaction, §6.2).
   * The same `cid` again is the same command: nothing new is recorded. Sent by `pump`.
   */
  enqueue(bid: string, op: string, cid: string, body: Record<string, unknown>, turnId?: string): void {
    if (op === 'open') {
      const r = this.routes.get(bid);
      if (r) r.openFailed = false;
    }
    if (op === 'startTurn' || op === 'steer') {
      const machineId = this.routes.get(bid)?.machineId ?? this.sessionByBid(bid)?.machine_id;
      if (machineId) this.grantBlobsFromBody(machineId, body);
    }
    if (this.db.prepare('SELECT 1 FROM module_executors_outbox WHERE bid = ? AND cid = ?').get(bid, cid)) return;
    const n = ((this.db.prepare('SELECT MAX(n) AS n FROM module_executors_outbox WHERE bid = ?').get(bid) as { n: number | null }).n ?? 0) + 1;
    this.db
      .prepare('INSERT INTO module_executors_outbox (bid, n, cid, op, turn_id, state, body_json, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(bid, n, cid, op, turnId ?? null, 'queued', JSON.stringify(body), Date.now());
  }

  hasCommand(bid: string, cid: string): boolean {
    return this.db.prepare('SELECT 1 FROM module_executors_outbox WHERE bid = ? AND cid = ?').get(bid, cid) !== undefined;
  }

  private setState(bid: string, n: number, state: OutboxState, result?: unknown): void {
    this.db.prepare('UPDATE module_executors_outbox SET state = ?, result_json = COALESCE(?, result_json), at = ? WHERE bid = ? AND n = ?').run(state, result === undefined ? null : JSON.stringify(result), Date.now(), bid, n);
    // Scrub decision payloads (which may contain secret question answers) from settled `respond` rows.
    if (state === 'done' || state === 'failed' || state === 'lost' || state === 'abandoned') {
      const row = this.db.prepare("SELECT body_json FROM module_executors_outbox WHERE bid = ? AND n = ? AND op = 'respond'").get(bid, n) as { body_json: string } | undefined;
      if (row) {
        try {
          const parsed = JSON.parse(row.body_json) as Record<string, unknown>;
          if ('decision' in parsed) {
            const { decision: _decision, ...rest } = parsed;
            this.db.prepare('UPDATE module_executors_outbox SET body_json = ? WHERE bid = ? AND n = ?').run(JSON.stringify(rest), bid, n);
          }
        } catch {
          // Leave malformed JSON untouched.
        }
      }
    }
  }

  /** A host-dispatched turn's `turn.completed` reached the lane: its row is done. */
  turnDone(bid: string, turnId: string): void {
    this.db.prepare("UPDATE module_executors_outbox SET state = 'done', at = ? WHERE bid = ? AND op = 'startTurn' AND turn_id = ? AND state IN ('sent', 'accepted')").run(Date.now(), bid, turnId);
  }

  /** Send what is queued, soon (after the current transaction, if any, has committed). */
  pump(): void {
    if (this.pumpQueued) return;
    this.pumpQueued = true;
    queueMicrotask(() => {
      this.pumpQueued = false;
      for (const l of this.links.values()) if (l.live) this.sendQueued(l);
    });
  }

  private openCidEpoch(cid: string): number | undefined {
    const m = /^o:[^:]+:(\d+):/.exec(cid);
    return m ? Number(m[1]) : undefined;
  }

  private isNewestOpen(bid: string, n: number): boolean {
    const row = this.db.prepare("SELECT MAX(n) AS n FROM module_executors_outbox WHERE bid = ? AND op = 'open'").get(bid) as { n: number | null };
    return row.n === null || n >= row.n;
  }

  private isSupersededOpen(row: OutboxRow): boolean {
    if (row.op !== 'open') return false;
    if (!this.isNewestOpen(row.bid, row.n)) return true;
    const ep = this.openCidEpoch(row.cid);
    return ep !== undefined && ep < this.hostEpoch;
  }

  private abandonOpen(row: OutboxRow): void {
    this.setState(row.bid, row.n, 'abandoned');
    this.pendingOpenTokens.delete(row.cid);
    this.reopening.delete(row.cid);
  }

  private reorderLateOpens(rows: OutboxRow[]): OutboxRow[] {
    const firstStartTurnIdx = rows.findIndex((r) => r.op === 'startTurn');
    if (firstStartTurnIdx < 0) return rows;
    const firstStartTurnN = rows[firstStartTurnIdx]!.n;
    const closeNs = rows.filter((r) => r.op === 'close').map((r) => r.n);
    const lateOpens = rows.filter(
      (r) =>
        r.op === 'open' &&
        !this.isSupersededOpen(r) &&
        r.n > firstStartTurnN &&
        !closeNs.some((cn) => cn > firstStartTurnN && cn < r.n),
    );
    if (lateOpens.length === 0) return rows;
    const moved = new Set(lateOpens.map((r) => r.n));
    const rest = rows.filter((r) => !moved.has(r.n));
    const insertAt = rest.findIndex((r) => r.op === 'startTurn');
    return insertAt >= 0 ? [...rest.slice(0, insertAt), ...lateOpens, ...rest.slice(insertAt)] : [...lateOpens, ...rest];
  }

  private sendQueued(link: LinkHandle): void {
    const rows = this.db
      .prepare("SELECT o.* FROM module_executors_outbox o JOIN module_executors_sessions s ON s.bid = o.bid WHERE s.machine_id = ? AND o.state = 'queued' ORDER BY o.bid, o.n")
      .all(link.machineId) as unknown as OutboxRow[];
    const inFlight = new Map<string, number>();
    const byBid = new Map<string, OutboxRow[]>();
    for (const row of rows) {
      if (this.abandon(row)) continue;
      let kept = byBid.get(row.bid);
      if (!kept) byBid.set(row.bid, (kept = []));
      kept.push(row);
    }
    for (const [bid, kept] of byBid) {
      const ordered = this.reorderLateOpens(kept);
      for (const row of ordered) {
        let k = inFlight.get(bid);
        if (k === undefined) {
          k = (this.db.prepare("SELECT COUNT(*) AS k FROM module_executors_outbox WHERE bid = ? AND state = 'sent'").get(bid) as { k: number }).k;
        }
        // Commands of one binding go in `n` order: a later one waits while the window is full.
        if (k >= EXEC_LIMITS.maxUnansweredPerBinding) {
          inFlight.set(bid, Number.POSITIVE_INFINITY);
          break;
        }
        inFlight.set(bid, k + 1);
        this.setState(row.bid, row.n, 'sent');
        this.send(link, row);
      }
    }
  }

  private send(link: LinkHandle, row: OutboxRow): void {
    const body = JSON.parse(row.body_json) as Record<string, unknown>;
    let frame: Record<string, unknown> = { t: 'cmd', cid: row.cid, n: row.n, op: row.op, bid: row.bid, he: this.hostEpoch, ...body };
    // P0-6: For non-observe `open`, mint & attach `reachToken` in memory ONLY on fresh opens or when no active token exists.
    if (row.op === 'open' && this.sessionTokens && this.peerSupportsAgentRpc(link)) {
      const r = this.route(row.bid);
      const isObserve = r ? this.observeRow(r.sessionKey) !== undefined : false;
      if (r && !isObserve) {
        const isRebind = body.esid !== undefined;
        if (!isRebind || !this.sessionTokens.hasActiveSessionToken(r.sessionKey, row.bid)) {
          const minted = this.sessionTokens.mintSessionToken({
            hostId: this.hostId,
            sessionKey: r.sessionKey,
            machineId: link.machineId,
            bid: row.bid,
          });
          this.pendingOpenTokens.set(row.cid, minted.tokenHash);
          frame = { ...frame, reachToken: minted.token };
        }
      }
    }
    link.send(frame as ExecHostFrame);
    this.audit(link.machineId, 'command', { cid: row.cid, op: row.op, bid: row.bid });
  }

  /**
   * A start or steer whose turn the log has already settled (the host
   * restarted while the machine was away, or the start failed after `turn.started` committed): it
   * is never sent, so a turn the person was told ended cannot run afterwards. Only abandon a start the executor provably never got. A steer
   * never needs a replay after settlement, even if its response was lost.
   */
  private abandon(row: OutboxRow): boolean {
    if (this.isSupersededOpen(row)) {
      this.abandonOpen(row);
      return true;
    }
    if ((row.op !== 'startTurn' && row.op !== 'steer') || !row.turn_id || (!this.turnView && !this.events)) return false;
    const r = this.routes.get(row.bid) ?? this.route(row.bid);
    if (!r) return false;
    let settled: string | undefined;
    if (this.turnView) {
      settled = this.turnView(r.sessionKey).settled(row.turn_id);
    } else {
      let turns = this.logTurns.get(r.sessionKey);
      if (!turns) this.logTurns.set(r.sessionKey, (turns = new LogTurns(this.events!, r.sessionKey)));
      settled = turns.refresh().settled(row.turn_id);
    }
    if (settled === undefined) return false;
    this.setState(row.bid, row.n, 'abandoned');
    return true;
  }

  /** The executor's answer to `cid`, or undefined after `ms` (the command stays sent: resent at the next SYNC, never rerun). */
  result(cid: string, ms: number): Promise<ExecRes | undefined> {
    return new Promise((resolve) => {
      const set = this.waiters.get(cid) ?? new Set();
      this.waiters.set(cid, set);
      const done = (r: ExecRes | undefined) => {
        clearTimeout(timer);
        set.delete(fn);
        if (!set.size) this.waiters.delete(cid);
        resolve(r);
      };
      const fn = (r: ExecRes) => done(r);
      const timer = setTimeout(() => done(undefined), ms);
      set.add(fn);
    });
  }

  /**
   * Every result of the binding up to this `n` is recorded (`rack`): the executor may compact them.
   * A turn marked `accepted` from what `hello` said, with no answer of its own yet, holds it back.
   */
  private rackOf(bid: string): number {
    const open = (
      this.db.prepare("SELECT MIN(n) AS n FROM module_executors_outbox WHERE bid = ? AND (state IN ('queued', 'sent') OR (state = 'accepted' AND result_json IS NULL))").get(bid) as { n: number | null }
    ).n;
    if (open !== null) return open - 1;
    return (this.db.prepare('SELECT MAX(n) AS n FROM module_executors_outbox WHERE bid = ?').get(bid) as { n: number | null }).n ?? 0;
  }

  // ---- links (§3, §4.4) -------------------------------------------------------------

  /** Configure host release version, bundle resolution paths, and per-machine update policies. */
  configureUpdate(opts: {
    version?: string;
    releaseRoot?: string;
    dataDir?: string;
    explicitBundle?: string;
    url?: string;
    policy?: { default: ExecutorUpdatePolicy; perMachine: Record<string, ExecutorUpdatePolicy> };
  }): void {
    this.updateBundleOpts = {
      ...(opts.version ? { version: opts.version } : {}),
      ...(opts.releaseRoot ? { releaseRoot: opts.releaseRoot } : {}),
      ...(opts.dataDir ? { dataDir: opts.dataDir } : {}),
      ...(opts.explicitBundle ? { explicitBundle: opts.explicitBundle } : {}),
      ...(opts.url ? { url: opts.url } : {}),
    };
    if (opts.policy) {
      this.updatePolicy = { default: opts.policy.default, perMachine: { ...opts.policy.perMachine } };
    }
    this.invalidateObserved();
    this.broadcastUpdateOffer();
    this.notifyObservedChange();
  }

  /** Policy configured for a machine name (default `'offered'`). */
  policyFor(machineName: string): ExecutorUpdatePolicy {
    return this.updatePolicy.perMachine[machineName] ?? this.updatePolicy.default;
  }

  /** Host's release SemVer if configured. */
  hostReleaseVersion(): string | undefined {
    return this.updateBundleOpts.version;
  }

  /** Resolve the host's portable executor bundle, or undefined if unavailable. */
  resolveBundle(): ResolvedExecutorBundle | undefined {
    return this.bundleResolver.resolve({
      ...this.updateBundleOpts,
      log: this.log,
    });
  }

  /** Build `ExecReleaseOffer` for `machineName` if a bundle is available on this host. */
  releaseOfferFor(machineName: string): ExecReleaseOffer | undefined {
    const bundle = this.resolveBundle();
    if (!bundle) return undefined;
    return {
      version: bundle.version,
      format: 'portable-js',
      sha256: bundle.sha256,
      size: bundle.size,
      ...(this.updateBundleOpts.url ? { url: this.updateBundleOpts.url } : {}),
      policy: this.policyFor(machineName),
    };
  }

  /** Compare an executor's version against the host's release version. */
  versionRelationOf(execVersion: string | undefined): ExecutorVersionRelation {
    const hostVersion = this.updateBundleOpts.version;
    if (!execVersion || !hostVersion) return 'unknown';
    if (!parseSemver(execVersion) || !parseSemver(hostVersion)) return 'unknown';
    const cmp = compareSemver(execVersion, hostVersion);
    return cmp === 0 ? 'current' : cmp < 0 ? 'behind' : 'ahead';
  }

  /**
   * Whether `machineId`'s observed terminal list can be trusted as exact:
   * `false` only when it is a live, non-local approved machine whose executor version is `'behind'`
   * the host and that lacks `EXEC_FEATURES.observeReliable`.
   */
  isObserveTrusted(machineId: string): boolean {
    const m = this.enroll.machineById(machineId);
    if (!m || m.state !== 'approved') return true;
    if (m.name === LOCAL_MACHINE_NAME) return true;
    if (!this.isLive(machineId)) return true;
    const info = this.execInfo(machineId);
    if (this.versionRelationOf(info?.version) !== 'behind') return true;
    return (info?.features ?? []).includes(EXEC_FEATURES.observeReliable);
  }

  /** Last recorded update report and timestamp for `machineId`, if any. */
  updateReportOf(machineId: string): { report: ExecUpdateReport; updatedAt: number } | undefined {
    return this.updateReports.get(machineId);
  }

  /** Compute `PlacementMachineUpdate` summary for `machineId` / `machineName`. */
  machineUpdateView(machineId: string, machineName: string): PlacementMachineUpdate {
    const policy = this.policyFor(machineName);
    const info = this.execInfo(machineId);
    if (info?.features && !info.features.includes(EXEC_FEATURES.update)) {
      return { policy, state: 'unsupported', managed: false };
    }
    const stored = this.updateReports.get(machineId);
    if (!stored) {
      return { policy, state: 'idle', managed: false };
    }
    const r = stored.report;
    const state = policy === 'pinned' && r.state === 'offered' ? 'idle' : r.state;
    return {
      policy,
      state,
      managed: r.managed,
      ...(r.targetVersion !== undefined ? { targetVersion: r.targetVersion } : {}),
      ...(r.activeSlot !== undefined ? { activeSlot: r.activeSlot } : {}),
      ...(r.keeperRestartNeeded !== undefined ? { keeperRestartNeeded: r.keeperRestartNeeded } : {}),
      ...(r.quarantinedVersion !== undefined ? { quarantinedVersion: r.quarantinedVersion } : {}),
      ...(r.progress !== undefined ? { progress: r.progress } : {}),
      ...(r.errorCode !== undefined ? { errorCode: r.errorCode } : {}),
      ...(r.error !== undefined ? { error: r.error } : {}),
      updatedAt: stored.updatedAt,
    };
  }

  /** Push `update.offer` to live links advertising `'update'`. */
  private broadcastUpdateOffer(): void {
    const eligible: Array<{ machineId: string; link: LinkHandle }> = [];
    for (const [machineId, link] of this.links) {
      if (!link.live || !link.features?.includes(EXEC_FEATURES.update)) continue;
      eligible.push({ machineId, link });
    }
    if (eligible.length === 0) return;
    const bundle = this.resolveBundle();
    if (!bundle) return;
    for (const { machineId, link } of eligible) {
      const m = this.enroll.machineById(machineId);
      if (!m) continue;
      const release = this.releaseOfferFor(m.name);
      if (release) link.send({ t: 'update.offer', release });
    }
  }

  /**
   * The release this host's keeper is handing over to, or `undefined` once there is none (EU-7). Its
   * prebuilt executor bundle (`<releaseRoot>/executor-bundle/aio-exec-portable.tar.gz`, never built here)
   * is sent as `update.prestage` to every live executor that advertises the feature and is not `pinned`,
   * now and when one comes live meanwhile; this host serves its chunks beside its own bundle's.
   */
  setNextRelease(next: { releaseRoot: string; version: string } | undefined): void {
    const same =
      next?.releaseRoot === this.nextRelease?.releaseRoot && next?.version === this.nextRelease?.version;
    this.nextRelease = next;
    if (same || !next) return;
    for (const link of this.links.values()) this.sendPrestage(link);
  }

  /** The next release's bundle, when there is one and it is not the one this host offers already. */
  nextBundle(): ResolvedExecutorBundle | undefined {
    const next = this.nextRelease;
    if (!next) return undefined;
    const bundle = this.nextBundleResolver.resolve({ releaseRoot: next.releaseRoot, version: next.version, log: this.log });
    if (!bundle || bundle.sha256 === this.resolveBundle()?.sha256) return undefined;
    return bundle;
  }

  private sendPrestage(link: LinkHandle): void {
    if (!this.nextRelease || !link.live || !link.features?.includes(EXEC_FEATURES.updatePrestage)) return;
    const m = this.enroll.machineById(link.machineId);
    if (!m) return;
    const policy = this.policyFor(m.name);
    if (policy === 'pinned') return;
    const bundle = this.nextBundle();
    if (!bundle) return;
    const frame: ExecUpdatePrestage = {
      t: 'update.prestage',
      release: { version: bundle.version, format: 'portable-js', sha256: bundle.sha256, size: bundle.size, policy },
    };
    link.send(frame);
  }

  /** Send `update.apply` to a live machine advertising `'update'`. */
  sendUpdateApply(machineId: string, frame: ExecUpdateApply): boolean {
    const link = this.links.get(machineId);
    if (!link?.live || !link.features?.includes(EXEC_FEATURES.update)) return false;
    link.send(frame);
    return true;
  }

  /** Subscribe to update status / reconnect transitions (used by `aio executor update --wait`). */
  onUpdateChange(fn: () => void): () => void {
    this.updateWaiters.add(fn);
    return () => {
      this.updateWaiters.delete(fn);
    };
  }

  private notifyUpdateWaiters(): void {
    for (const fn of [...this.updateWaiters]) {
      try {
        fn();
      } catch {
        // Waiter listener errors never break link processing.
      }
    }
  }

  /** Monotonic sequence counter incremented on every `sync()` / `update.status` update for `machineId`. */
  updateSeqOf(machineId: string): number {
    return this.updateSeqs.get(machineId) ?? 0;
  }

  private recordUpdateReport(machineId: string, report: ExecUpdateReport): void {
    this.updateReports.set(machineId, { report, updatedAt: Date.now() });
    this.updateSeq += 1;
    this.updateSeqs.set(machineId, this.updateSeq);
    this.notifyUpdateWaiters();
  }

  /** Record pre-sync `starting` / replay progress from a connected link before `hello`. */
  reportStarting(link: LinkHandle, f: ExecStarting): void {
    if (this.links.get(link.machineId) !== link) return;
    const now = Date.now();
    const existing = this.startingByMachine.get(link.machineId);
    const progress: StartupProgress = {
      stage: f.stage,
      startedAt: f.startedAt ?? existing?.startedAt ?? now,
      updatedAt: f.updatedAt ?? now,
      ...(f.bytesDone !== undefined ? { bytesDone: f.bytesDone } : {}),
      ...(f.bytesTotal !== undefined ? { bytesTotal: f.bytesTotal } : {}),
      ...(f.records !== undefined ? { records: f.records } : {}),
      ...(f.segmentsDone !== undefined ? { segmentsDone: f.segmentsDone } : {}),
      ...(f.segmentsTotal !== undefined ? { segmentsTotal: f.segmentsTotal } : {}),
      ...(f.message !== undefined ? { message: f.message } : {}),
    };
    this.startingByMachine.set(link.machineId, progress);
    this.updateSeq += 1;
    this.updateSeqs.set(link.machineId, this.updateSeq);
    this.notifyUpdateWaiters();
  }

  /** Latest pre-sync startup progress for `machineId` while connected and not yet live. */
  startingOf(machineId: string): StartupProgress | undefined {
    return this.startingByMachine.get(machineId);
  }

  /** Handle `update.status` frame from a live executor link. */
  updateStatus(link: LinkHandle, f: ExecUpdateStatus): void {
    this.recordUpdateReport(link.machineId, f.report);
  }

  /** Serve a bounded pull-based `update.chunk.get` request. */
  serveUpdateChunk(req: ExecUpdateChunkGet, waitBackpressure: () => Promise<boolean>): Promise<ExecUpdateChunk | undefined> {
    const own = this.resolveBundle();
    const bundle = own?.sha256 === req.sha256 ? own : (this.nextBundle() ?? own);
    return this.chunkServer.handleChunkGet(req, bundle, waitBackpressure);
  }

  // ---- skill set (feature `skills`) ---------------------------------------------------

  /** Send the host's skill set to `link` when its executor takes sets and has another version than the host's (`always`: whatever it has). */
  private sendSkillSet(link: LinkHandle, always = false): void {
    if (!link.live || !link.features?.includes(EXEC_FEATURES.skills)) return;
    const cur = this.skillSets.current();
    if (!always && this.skillSets.reportOf(link.machineId)?.report.version === cur.version) return;
    link.send({ t: 'skills.set', version: cur.version, skills: cur.skills });
  }

  /** An executor's `skills.status`: what became of the set there. */
  skillsStatus(link: LinkHandle, f: ExecSkillsStatus): void {
    this.skillSets.record(link.machineId, f.report);
  }

  /**
   * Replace the host's skill set (`aio skills publish`; `SkillSetError` when `set` is not one) and
   * send it to every live executor that takes sets; one away gets it when it comes back.
   */
  publishSkillSet(set: SkillSetContent, by: string): { version: string; previous: string; changed: boolean; sent: string[] } {
    const r = this.skillSets.publish(set, by);
    this.audit('', 'skills.published', { version: r.version, previous: r.previous, by });
    const sent: string[] = [];
    for (const [machineId, link] of this.links) {
      if (!link.live || !link.features?.includes(EXEC_FEATURES.skills)) continue;
      // Also to one that says it has this version: it may be installing another one published meanwhile.
      this.sendSkillSet(link, true);
      const m = this.enroll.machineById(machineId);
      if (m) sent.push(m.name);
    }
    return { ...r, sent };
  }

  /** A link authenticated as `machineId`: it supersedes an older one; answers its `welcome`. */
  register(link: LinkHandle): ExecHostFrame {
    const old = this.links.get(link.machineId);
    if (old && old !== link) {
      this.audit(link.machineId, 'superseded', {});
      old.close(EXEC_CLOSE.superseded, 'superseded');
    }
    this.links.set(link.machineId, link);
    this.startingByMachine.delete(link.machineId);
    this.db.prepare('UPDATE module_executors_machines SET link_epoch = link_epoch + 1, last_seen = ? WHERE tenant = ? AND machine_id = ?').run(Date.now(), TENANT, link.machineId);
    this.enroll.invalidateList();
    const linkEpoch = (this.db.prepare('SELECT link_epoch FROM module_executors_machines WHERE tenant = ? AND machine_id = ?').get(TENANT, link.machineId) as { link_epoch: number }).link_epoch;
    const machine = this.enroll.machineById(link.machineId);
    const release = machine ? this.releaseOfferFor(machine.name) : undefined;
    return {
      t: 'welcome',
      v: EXEC_VERSION,
      hostId: this.hostId,
      hostEpoch: this.hostEpoch,
      linkEpoch,
      limits: { maxFrame: this.limits.maxFrame, window: { ...this.limits.window } },
      features: [
        EXEC_HOST_FEATURES.respond,
        EXEC_HOST_FEATURES.questionConfirm,
        EXEC_HOST_FEATURES.respondDriven,
        EXEC_HOST_FEATURES.launchMaterial,
        EXEC_HOST_FEATURES.inventory,
        EXEC_HOST_FEATURES.observed512,
        EXEC_HOST_FEATURES.compacted,
        EXEC_HOST_FEATURES.agentRpc,
        EXEC_HOST_FEATURES.agentRpcAs,
        EXEC_HOST_FEATURES.agentRpcRules,
        EXEC_HOST_FEATURES.update,
        ...(this.internalBlobs ? [EXEC_HOST_FEATURES.blobs] : []),
        ...(this.putBlob ? [EXEC_HOST_FEATURES.blobPut] : []),
        EXEC_HOST_FEATURES.closingIdle,
        EXEC_HOST_FEATURES.taskReceipt,
        EXEC_HOST_FEATURES.agyWake,
        EXEC_HOST_FEATURES.eph,
        EXEC_HOST_FEATURES.skills,
      ],
      ...(release ? { release } : {}),
    };
  }

  /** The link is gone: the machine is away; its sessions stay open (§7.1). */
  unregister(link: LinkHandle): void {
    if (this.links.get(link.machineId) !== link) return;
    this.links.delete(link.machineId);
    this.startingByMachine.delete(link.machineId);
    this.activeHarnessesByMachine.delete(link.machineId);
    this.machineUnackedBytes.delete(link.machineId);
    this.awayAt.set(link.machineId, Date.now());
    this.tell(link.machineId, 'away');
    // Its open questions get no answer now: they are refused, never resent.
    for (const [qid, q] of [...this.queries]) if (q.machineId === link.machineId) q.done({ t: 'qr', qid, ok: false, error: { code: 'machine_away', message: 'the machine went away before it answered', retryable: true } });
    this.db.prepare('UPDATE module_executors_machines SET last_seen = ? WHERE tenant = ? AND machine_id = ?').run(Date.now(), TENANT, link.machineId);
    this.enroll.invalidateList();
    for (const r of this.routes.values()) {
      if (r.machineId !== link.machineId) continue;
      r.evBytes.clear();
      // Not pulled yet: the next link's replay brings them again, from the acked cursor.
      for (let i = r.queue.length - 1; i >= 0; i--) if (!('own' in r.queue[i]!)) r.queue.splice(i, 1);
    }
  }

  /**
   * Close every link (`bye{host_stopping}` or `bye{host_handover}` + WS `1012` on handover);
   * nothing on the executor is closed or interrupted.
   *
   * On `handover: true`, waits up to `100 ms` (resolving early once all links emit `'close'`) so
   * the `bye` and WS `1012` close frames flush cleanly before `ExecutorListener.close()` tears
   * down TCP sockets (TS-4).
   */
  async stop(o?: { handover?: boolean }): Promise<void> {
    this.stopping = true;
    clearTimeout(this.flushTimer);
    this.flush();
    const links = [...this.links.values()];
    if (o?.handover === true) {
      const closedWait = links.length > 0 ? Promise.all(links.map((l) => l.whenClosed?.() ?? Promise.resolve())) : undefined;
      for (const l of links) {
        l.send({ t: 'bye', reason: 'host_handover' });
        l.close(EXEC_CLOSE.handover, 'host handover');
      }
      if (closedWait) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([closedWait, new Promise<void>((r) => (timer = setTimeout(r, 100)))]);
        clearTimeout(timer);
      }
      return;
    }
    for (const l of links) {
      l.send({ t: 'bye', reason: 'host_stopping' });
      l.close(1000, 'host stopping');
    }
  }

  // ---- SYNC (§7.1) -----------------------------------------------------------------

  /**
   * The executor's `hello`: check every binding it names against the link's machine, decide
   * whether its journal is the one the host last synced with, settle or resend each outstanding
   * command, answer `resume`, then send in `n` order. Returns false when the link was closed.
   */
  sync(link: LinkHandle, hello: ExecHello): ExecResume | undefined {
    const machineId = link.machineId;
    const m = this.enroll.machineById(machineId);
    if (!m) {
      link.close(EXEC_CLOSE.revoked, 'unknown machine');
      return undefined;
    }
    this.startingByMachine.delete(machineId);
    // (0) HX-auth: a binding of another machine closes the link before anything changes.
    const listed = new Map<string, ExecHello['bindings'][number]>();
    const verdicts: Record<string, 'keep' | 'close'> = {};
    for (const b of hello.bindings) {
      const row = this.sessionByBid(b.bid);
      if (!row) {
        verdicts[b.bid] = 'close';
        continue;
      }
      if (row.machine_id !== machineId || row.tenant !== TENANT) {
        this.bidMismatch(link, b.bid);
        return undefined;
      }
      verdicts[b.bid] = 'keep';
      listed.set(b.bid, b);
    }
    // With what the executor said of itself (session placement: its default directory, its features, version, impl, limits; whether it opens herdr tabs, feature `pane`; its agent tools).
    const limits: ExecLimitsInfo | undefined =
      hello.limits && (hello.limits.maxConcurrentHarnesses !== undefined || hello.limits.maxBindings !== undefined)
        ? {
            ...(hello.limits.maxConcurrentHarnesses !== undefined ? { maxConcurrentHarnesses: hello.limits.maxConcurrentHarnesses } : {}),
            ...(hello.limits.maxBindings !== undefined ? { maxBindings: hello.limits.maxBindings } : {}),
          }
        : undefined;
    const exec = {
      ...(hello.defaults.cwd !== undefined ? { defaultCwd: hello.defaults.cwd } : {}),
      features: hello.exec.features,
      ...(hello.exec.version ? { version: hello.exec.version } : {}),
      ...(hello.exec.impl ? { impl: hello.exec.impl } : {}),
      ...(hello.pane && hello.exec.features.includes(EXEC_FEATURES.pane) ? { pane: hello.pane } : {}),
      // What it keeps for the agents there (the aio skill per target, `aio`), at its start: `aio executor list` shows it.
      ...(hello.agentTools ? { agentTools: hello.agentTools } : {}),
      ...(limits ? { limits } : {}),
      // When this hello came: a new run or a reconnect of the executor (what was asked of an earlier one is not this one's).
      helloAt: Date.now(),
    };
    if (hello.activeHarnesses !== undefined) {
      this.activeHarnessesByMachine.set(machineId, hello.activeHarnesses);
    } else {
      this.activeHarnessesByMachine.delete(machineId);
    }
    this.db
      .prepare('UPDATE module_executors_machines SET inventory_json = ?, inventory_at = ?, last_seen = ?, exec_json = ? WHERE tenant = ? AND machine_id = ?')
      .run(JSON.stringify(hello.inventory), Date.now(), Date.now(), JSON.stringify(exec), TENANT, machineId);
    this.invalidateMachineRead(machineId);
    if (hello.exec.features.includes(EXEC_FEATURES.update)) {
      this.recordUpdateReport(machineId, hello.update ?? { managed: false, state: 'idle' });
    } else {
      this.recordUpdateReport(machineId, { managed: false, state: 'unsupported' });
    }
    // Feature `skills`: the host's set as the machine has it (none: it is sent the set once live).
    if (hello.exec.features.includes(EXEC_FEATURES.skills)) this.skillSets.record(machineId, hello.skills);
    // An executor that has not listed its terminal agents yet (its first scan has not succeeded) says
    // so: the machine's last list stays, marked stale, never replaced by an empty one it did not scan.
    // One that observes nothing (off, or older) has no terminal agents: its last list goes.
    if (hello.observed === undefined && hello.observedState === 'unknown') this.markObservedStale(machineId, { since: Date.now(), reason: 'the executor has not listed its terminal agents yet since it started' });
    else this.storeObserved(machineId, hello.observedRev ?? 0, hello.observed ?? []);

    const bids = (this.db.prepare('SELECT bid FROM module_executors_sessions WHERE tenant = ? AND machine_id = ?').all(TENANT, machineId) as { bid: string }[]).map((r) => r.bid);
    const routes = bids.map((bid) => this.route(bid)!);
    for (const r of routes) this.readApplied(r);
    // An observed terminal agent whose session already ended (or was forgotten), or an archived
    // unattached session whose command results are all settled, no longer needs an executor binding:
    // tell the executor to close and forget it so dead bindings never hoard send-window slots.
    for (const [bid, b] of [...listed]) {
      const row = this.sessionByBid(bid);
      if (!row) continue;
      const r = this.routes.get(bid);
      const applied = r?.appliedX ?? 0;
      const hasPendingOutbox = this.rows(bid, ['queued', 'sent', 'accepted']).length > 0;
      if (b.maxN > this.rackOf(bid) || hasPendingOutbox) continue;
      const obs = this.observeRow(row.session_key);
      if (obs && (obs.forgotten_at !== null || (obs.ended_at !== null && r?.jid === hello.jid && b.lastX <= applied))) {
        verdicts[bid] = 'close';
        this.revokeBindingTokens(bid);
        listed.delete(bid);
        continue;
      }
      if (!r?.session && this.isSessionArchived(row.session_key)) {
        verdicts[bid] = 'close';
        this.revokeBindingTokens(bid);
        listed.delete(bid);
      }
    }
    // (1) Wiped or rolled back: another journal, an older `syncN`, or a binding behind the host's cursor.
    const reset =
      routes.some((r) => r.jid !== undefined && r.jid !== hello.jid) ||
      // The host stores `hello.syncN + 1` before `resume`; a `resume` that never arrived leaves the
      // executor one behind, so only a value below the last one the executor itself reported is a rollback.
      hello.syncN < m.sync_n - 1 ||
      routes.some((r) => {
        const b = listed.get(r.bid);
        return b !== undefined && r.jid === hello.jid && b.lastX < r.appliedX;
      });
    const resend: OutboxRow[] = [];
    if (reset) {
      this.log('warn', `machine ${m.name}: its executor's journal is not the one this host last synced with (wiped, reinstalled or restored); turns in flight there end with an unknown outcome`);
      for (const r of routes) {
        for (const row of this.rows(r.bid, ['sent', 'accepted'])) this.lose(r, row, 'executor_reset', `the executor on ${m.name} lost its journal while this ran; it may have done part of the work; it is not rerun`);
        this.withdrawOpenRequests(r, new Set(), 'executor_restarted');
        // The journal can replay no lower than its own trim point: the cursor starts there, so the replay has no hole.
        this.setCursor(r, hello.jid, listed.get(r.bid)?.ackX ?? 0);
        r.session?.journalReset?.(r.logSeq);
        r.recvX = r.appliedX;
        r.pulledX = r.appliedX;
        r.pulledJid = hello.jid;
        r.dropped.clear();
        // Its compute binding is gone with the journal: the session ends and opens again (with `resume`) on its next turn.
        if (!listed.has(r.bid)) r.session?.lost(`the executor on ${m.name} no longer has this session`);
      }
    } else {
      // (2)-(4) Per outbox row past `queued`, by what the executor reports (§7.1 table).
      for (const r of routes) {
        if (r.jid === undefined) this.setCursor(r, hello.jid, r.appliedX);
        r.recvX = r.appliedX;
        const b = listed.get(r.bid);
        for (const row of this.rows(r.bid, ['sent', 'accepted'])) {
          if (row.op !== 'startTurn') {
            if (row.state === 'sent') {
              // A lost response cannot justify sending a steer to a turn the host has ended.
              if (!this.abandon(row)) resend.push(row);
            }
            continue;
          }
          const t = b?.turns.find((x) => x.turnId === row.turn_id);
          if (!t) {
            if (row.state === 'accepted') continue;
            if (b && row.n <= b.floorN) this.lose(r, row, 'executor_reset', `the executor on ${m.name} has no record of this turn; it may have run; it is not rerun`);
            else if (!this.abandon(row)) resend.push(row); // provably never received: the first execution
          } else if (t.state === 'intent-inflight') {
            resend.push(row);
          } else {
            // `intent-orphaned`, `lost`: the executor's replay carries the ambiguous end; else the events follow.
            if (row.state === 'sent') this.setState(row.bid, row.n, 'accepted');
          }
        }
      }
      const promoteBids = new Set<string>();
      for (const row of resend) {
        if (row.op === 'startTurn') promoteBids.add(row.bid);
      }
      for (const bid of promoteBids) {
        const firstStartTurn = resend
          .filter((row) => row.bid === bid && row.op === 'startTurn')
          .sort((a, b) => a.n - b.n)[0];
        if (!firstStartTurn) continue;
        const queuedRows = this.rows(bid, ['queued']);
        const sentCloseNs = resend.filter((row) => row.bid === bid && row.op === 'close').map((row) => row.n);
        const queuedCloseNs = queuedRows.filter((row) => row.op === 'close').map((row) => row.n);
        for (const qo of queuedRows) {
          if (qo.op !== 'open' || this.isSupersededOpen(qo)) continue;
          if (qo.n <= firstStartTurn.n) continue;
          // Never promote an `open` past an intervening `close` (queued or resent).
          if (sentCloseNs.some((cn) => cn > firstStartTurn.n && cn < qo.n)) continue;
          if (queuedCloseNs.some((cn) => cn < qo.n)) continue;
          this.setState(qo.bid, qo.n, 'sent');
          resend.push(qo);
        }
      }
    }
    this.machineUnackedBytes.set(machineId, hello.buffer.unackedBytes);
    for (const r of routes) {
      r.replayTargetX = listed.get(r.bid)?.lastX ?? 0;
      r.evBytes.clear();
    }
    this.reconcileMachineUnackedBytes(machineId);
    // (5) Store `syncN` + 1, then `resume`.
    const syncN = hello.syncN + 1;
    this.db.prepare('UPDATE module_executors_machines SET sync_n = ? WHERE tenant = ? AND machine_id = ?').run(syncN, TENANT, machineId);
    const acks: Record<string, number> = {};
    const racks: Record<string, number> = {};
    for (const bid of listed.keys()) {
      const r = this.routes.get(bid)!;
      acks[bid] = r.appliedX;
      racks[bid] = this.rackOf(bid);
    }
    const resume: ExecResume = { t: 'resume', acks, racks, bindings: verdicts, jidKnown: !reset, syncN };
    link.send(resume);
    resend.sort((a, b) => (a.bid === b.bid ? a.n - b.n : a.bid < b.bid ? -1 : 1));
    const orderedResend: OutboxRow[] = [];
    for (let i = 0; i < resend.length; ) {
      const bid = resend[i]!.bid;
      let j = i;
      while (j < resend.length && resend[j]!.bid === bid) j++;
      orderedResend.push(...this.reorderLateOpens(resend.slice(i, j)));
      i = j;
    }
    for (const row of orderedResend) this.send(link, row);
    return resume;
  }

  private rows(bid: string, states: OutboxState[]): OutboxRow[] {
    return this.db
      .prepare(`SELECT * FROM module_executors_outbox WHERE bid = ? AND state IN (${states.map(() => '?').join(', ')}) ORDER BY n`)
      .all(bid, ...states) as unknown as OutboxRow[];
  }

  /** A command whose outcome cannot be learned: its row is `lost`, a turn ends `ambiguous` (§8). */
  private lose(r: Route, row: OutboxRow, code: string, message: string): void {
    this.setState(row.bid, row.n, 'lost');
    if (row.op === 'startTurn' && row.turn_id) this.own(r, { ts: Date.now(), turnId: row.turn_id, level: 'primary', audience: 'status', durability: 'durable', body: { t: 'turn.completed', turnId: row.turn_id, status: 'ambiguous', error: { code, retryable: false, message } } });
  }

  /**
   * Any request the session's log still shows open that the executor's compute binding no longer
   * holds (after an executor reset, a fresh/rebuilt open, a rebind without it, or revocation)
   * resolves as withdrawn (`decision: null, by: 'runtime_cancelled', reason`), never as answered (HX-11).
   * The same for every session; `requireHumanOnly`: a followed terminal's rebind, whose screen requests
   * are its session's own.
   */
  private withdrawOpenRequests(r: Route, held: ReadonlySet<string>, reason: string, requireHumanOnly = false): void {
    if (!this.turnView && !this.events) return;
    let openReqs: Array<{ requestId: string; turnId?: string; audience?: HarnessEvent['audience']; seq?: number; requireHuman?: true }>;
    if (this.turnView) {
      openReqs = this.turnView(r.sessionKey).openRequests();
    } else {
      let turns = this.logTurns.get(r.sessionKey);
      if (!turns) this.logTurns.set(r.sessionKey, (turns = new LogTurns(this.events!, r.sessionKey)));
      openReqs = turns.refresh().openRequests();
    }
    for (const req of openReqs) {
      if (requireHumanOnly && req.requireHuman !== true) continue;
      if (held.has(req.requestId)) continue;
      this.own(r, {
        ts: Date.now(),
        ...(req.turnId !== undefined ? { turnId: req.turnId } : {}),
        level: 'detail',
        audience: req.audience ?? 'approval',
        durability: 'durable',
        body: { t: 'request.resolved', requestId: req.requestId, decision: null, by: 'runtime_cancelled', reason },
      });
    }
  }

  /**
   * Feature `models` (docs/design/session-placement §2.3): a `startTurn` the executor answered
   * `reopen_needed` (its model name needs another harness process than the binding runs: the
   * catalog changed after the name was set). Once per turn: the binding is closed and opened again
   * on the same native session (`resume`) with the turn's name and run, then the turn starts again;
   * nothing had started there (no native id known: a new context, said in the notice). A second
   * `reopen_needed` (the retried start's) ends the turn. In memory: a host restart in between leaves
   * the turn to the lane's restart handling.
   */
  private reopenFor(r: Route, row: OutboxRow): boolean {
    if (!row.turn_id || row.cid.endsWith(REOPEN_TURN_TAIL)) return false;
    const open = this.db.prepare("SELECT body_json FROM module_executors_outbox WHERE bid = ? AND op = 'open' ORDER BY n DESC LIMIT 1").get(row.bid) as { body_json: string } | undefined;
    if (!open || !r.session) return false;
    const turn = JSON.parse(row.body_json) as Record<string, unknown>;
    const gen = typeof turn.gen === 'number' ? turn.gen : undefined;
    if (gen === undefined) return false;
    const { esid: _esid, resume: _resume, namedModel: _named, ...was } = JSON.parse(open.body_json) as Record<string, unknown>;
    const named = typeof turn.namedModel === 'string' ? turn.namedModel : undefined;
    const tag = `:r:${row.turn_id}`;
    const openCid = `${execCid.open(row.bid, this.hostEpoch, gen)}${tag}`;
    this.reopening.set(openCid, { turnId: row.turn_id, body: turn });
    this.enqueue(row.bid, 'close', `${execCid.close(row.bid, this.hostEpoch, gen)}${tag}`, { gen, reason: 'reopening for the turn\'s model' });
    // The turn's run (its plan's), not the last open's: an effort set since is not overridden by the older one there.
    const run = turn.run !== undefined && turn.run !== null && typeof turn.run === 'object' ? { run: turn.run } : {};
    this.enqueue(row.bid, 'open', openCid, { ...was, gen, ...run, ...(r.nativeId !== undefined ? { resume: r.nativeId } : {}), ...(named !== undefined ? { namedModel: named } : {}) });
    // Without a native id to resume (the harness never said one), the reopened harness starts a new context: said so.
    const where = r.nativeId !== undefined ? 'on the same session' : 'in a new context (no native session id to resume)';
    this.own(r, { ts: Date.now(), level: 'detail', audience: 'status', durability: 'durable', body: { t: 'notice', code: 'runtime_restart', message: `reopening the harness ${where}: ${named ?? "this turn's model"} needs another harness process there` } });
    this.pump();
    return true;
  }

  /** Per reopen `open` cid (`reopenFor`): the turn it reopens for and that turn's `startTurn` body. */
  private readonly reopening = new Map<string, { turnId: string; body: Record<string, unknown> }>();

  /** An event the proxy itself writes into a binding's stream (it goes through the turn fence too). */
  own(r: Route, e: HarnessEvent): void {
    r.queue.push({ own: e });
    r.session?.wake();
  }

  private bidMismatch(link: LinkHandle, bid: string): void {
    this.audit(link.machineId, 'bid_mismatch', { bid });
    this.log('warn', `machine ${link.machineId} named a binding of another machine; link closed`);
    link.close(EXEC_CLOSE.protocol, 'bid_mismatch');
  }

  // ---- executor frames ------------------------------------------------------------

  /** One durable event: checked against the link, deduplicated against the cursor, queued for its session. */
  event(link: LinkHandle, ev: ExecEv): void {
    const row = this.sessionByBid(ev.bid);
    if (!row) return; // a binding the host does not have: `resume` told the executor to close it
    if (row.machine_id !== link.machineId || row.tenant !== TENANT) return this.bidMismatch(link, ev.bid);
    const r = this.route(ev.bid)!;
    // A binding first opened after this link's SYNC: its cursor starts on this link's journal.
    if (r.jid === undefined) this.setCursor(r, link.jid!, r.appliedX);
    if (ev.x <= r.appliedX) {
      this.dirtyAcks.add(r.bid);
      this.scheduleFlush();
      return;
    }
    if (ev.x <= r.recvX) return; // a duplicate on this link
    if (ev.x > r.recvX + 1) {
      // A hole (§6.3): not applied; the next link's `resume` asks again from the cursor.
      this.log('warn', `binding ${ev.bid}: event ${ev.x} after ${r.recvX}; the link is reset to replay from the cursor`);
      link.close(EXEC_CLOSE.protocol, 'event hole');
      return;
    }
    r.recvX = ev.x;
    if (!r.session) {
      const obs = this.observeRow(r.sessionKey);
      if ((obs && (obs.ended_at !== null || obs.forgotten_at !== null)) || this.isSessionArchived(r.sessionKey) || r.openFailed) {
        // Trailing events arriving for an ended/forgotten observe session, an unattached archived
        // session, or a binding whose latest open failed must be dropped and acked so dead routes
        // never pin executor send-window slots or replay telemetry.
        if (ev.x <= (r.replayTargetX ?? 0)) r.evBytes.set(ev.x, JSON.stringify(ev.e).length);
        this.droppedX(r.bid, ev.x);
        return;
      }
    }
    if (ev.x <= (r.replayTargetX ?? 0)) r.evBytes.set(ev.x, JSON.stringify(ev.e).length);
    r.queue.push({ ev, jid: link.jid! });
    r.session?.wake();
  }

  /**
   * One passing event (§5.4 `eph`): for a binding of this link whose session is attached now, queued
   * behind what its lane has yet to pull (so it never overtakes the durable events sent before it) and
   * filtered when pulled. Never stored, never acked: with no session, or once `hostQueued` of them wait
   * (the oldest goes), it is dropped; a newer one of the same item replaces the one still waiting.
   */
  passing(link: LinkHandle, f: ExecEph): void {
    const row = this.sessionByBid(f.bid);
    if (!row) return;
    if (row.machine_id !== link.machineId || row.tenant !== TENANT) return this.bidMismatch(link, f.bid);
    const r = this.routes.get(f.bid);
    if (!r?.session) return;
    const key = ephKey(f.e);
    let waiting = 0;
    for (let i = r.queue.length - 1; i >= 0; i--) {
      const q = r.queue[i]!;
      if (!('eph' in q)) continue;
      if (key !== undefined && ephKey(q.eph.e) === key) r.queue.splice(i, 1);
      else waiting += 1;
    }
    if (waiting >= EXEC_EPH_LIMITS.hostQueued) r.queue.splice(r.queue.findIndex((q) => 'eph' in q), 1);
    r.queue.push({ eph: f });
    r.session.wake();
  }

  /** A command's answer: recorded on its row, then racked; the proxy's session hears it. */
  answer(link: LinkHandle, res: ExecRes): void {
    const row = this.db
      .prepare('SELECT o.* FROM module_executors_outbox o JOIN module_executors_sessions s ON s.bid = o.bid WHERE o.cid = ? AND s.machine_id = ?')
      .get(res.cid, link.machineId) as OutboxRow | undefined;
    if (!row) return;
    const r = this.route(row.bid)!;
    const value = res.value as Record<string, unknown> | undefined;
    // A copy answered again (`replayed`) after the row moved on changes nothing.
    if (row.state === 'queued' || row.state === 'sent') {
      if (row.op === 'open' && this.isSupersededOpen(row)) {
        this.setState(row.bid, row.n, res.ok ? 'done' : 'failed', res.ok ? (res.value === undefined ? undefined : { value: res.value }) : { error: res.error });
        this.pendingOpenTokens.delete(res.cid);
        this.reopening.delete(row.cid);
      } else if (!res.ok) {
        if (row.op === 'open') this.pendingOpenTokens.delete(res.cid);
        this.setState(row.bid, row.n, 'failed', { error: res.error });
        // An open sent while nobody waited (the machine was away then): the session has no harness there; it ends, and the next turn opens again.
        const reopen = row.op === 'open' ? this.reopening.get(row.cid) : undefined;
        if (reopen) {
          // Feature `models`: the reopen for a turn's model name failed (the name no longer resolves there): the turn ends with why (PL-3).
          this.reopening.delete(row.cid);
          const err = res.error ?? { code: 'start_failed', message: 'refused', retryable: false };
          this.own(r, { ts: Date.now(), turnId: reopen.turnId, level: 'primary', audience: 'status', durability: 'durable', body: { t: 'turn.completed', turnId: reopen.turnId, status: 'failed', error: { code: err.code, retryable: false, message: err.message } } });
        } else if (row.op === 'open') {
          r.openFailed = true;
          if (r.session) r.session.lost(`the executor refused to open the session: ${res.error?.message ?? res.error?.code ?? 'refused'}`);
          else this.dropQueuedEvents(r);
        }
        if (row.op === 'startTurn' && row.turn_id && !(res.error?.code === 'reopen_needed' && this.reopenFor(r, row))) {
          const err = res.error ?? { code: 'start_failed', message: 'refused', retryable: false };
          this.own(r, { ts: Date.now(), turnId: row.turn_id, level: 'primary', audience: 'status', durability: 'durable', body: { t: 'turn.completed', turnId: row.turn_id, status: 'failed', error: { code: err.code, retryable: err.retryable, message: err.message } } });
        }
        if (row.op === 'respond') {
          const code = res.error?.code;
          const body = JSON.parse(row.body_json) as { esid?: unknown };
          if (code === 'unknown_request' || (code === 'unknown' && body.esid !== undefined)) {
            const mName = this.enroll.machineById(link.machineId)?.name ?? link.machineId;
            this.own(r, { ts: Date.now(), level: 'detail', audience: 'status', durability: 'durable', body: { t: 'notice', code: 'other', message: `${mName}: ${res.error?.message ?? code}` } });
          }
        }
      } else if (row.op === 'startTurn' && value?.state === 'unknown') {
        this.lose(r, row, 'executor_restarted', 'the executor restarted while this turn was starting; it may have done part of the work; it is not rerun');
      } else {
        this.setState(row.bid, row.n, row.op === 'startTurn' ? 'accepted' : 'done', res.value === undefined ? undefined : { value: res.value });
        if (row.op === 'open' && value) {
          this.setBinding(row.bid, { ...(typeof value.esid === 'string' ? { esid: value.esid } : {}), ...(typeof value.nativeId === 'string' ? { nativeId: value.nativeId } : {}) });
          if (typeof value.esid === 'string') {
            r.session?.setOpenBinding?.(value.esid, typeof value.mode === 'string' ? value.mode : undefined);
          }
          const isPaneOpen = value.hosting === 'pane' || (JSON.parse(row.body_json) as { pane?: unknown }).pane !== undefined;
          if (isPaneOpen) {
            const paneStart = value.paneStart as { state?: unknown } | undefined;
            r.session?.setPanePending?.(paneStart?.state === 'pending', typeof value.esid === 'string' ? value.esid : undefined);
          }
          const tokenHash = this.pendingOpenTokens.get(res.cid);
          if (tokenHash !== undefined) {
            this.pendingOpenTokens.delete(res.cid);
            if (typeof value.esid === 'string') {
              this.sessionTokens?.bindSessionTokenEsid(tokenHash, value.esid);
            }
          }
          if (value.mode === 'opened' || value.mode === 'rebuilt') {
            this.withdrawOpenRequests(r, new Set(), 'executor_restarted');
          } else if (value.mode === 'rebound' && Array.isArray(value.openRequests)) {
            const held = new Set(value.openRequests.filter((x): x is string => typeof x === 'string'));
            // A followed terminal (a pane, or one a person opened) keeps the requests on its screen: only
            // `requireHuman` ones the executor no longer holds are withdrawn. `hosting`/`pane`: executors before `followed`.
            const followed = value.followed === true || value.hosting === 'pane' || (JSON.parse(row.body_json) as { pane?: unknown }).pane !== undefined;
            this.withdrawOpenRequests(r, held, 'harness_closed', followed);
          }
        }
        if (row.op === 'respond' && value?.state === 'already_resolved') {
          const body = JSON.parse(row.body_json) as { requestId?: unknown };
          const mName = this.enroll.machineById(link.machineId)?.name ?? link.machineId;
          this.own(r, { ts: Date.now(), level: 'detail', audience: 'status', durability: 'durable', body: { t: 'notice', code: 'other', message: `${mName}: request ${typeof body.requestId === 'string' ? body.requestId : row.cid} was already resolved` } });
        }
        const reopen = row.op === 'open' ? this.reopening.get(row.cid) : undefined;
        if (reopen) {
          // Reopened on the same native session: the turn's start again, once (a second `reopen_needed` ends it).
          this.reopening.delete(row.cid);
          this.enqueue(row.bid, 'startTurn', `${execCid.startTurn(reopen.turnId)}${REOPEN_TURN_TAIL}`, reopen.body, reopen.turnId);
          this.pump();
        }
      }
    }
    this.dirtyRacks.add(row.bid);
    this.scheduleFlush();
    for (const w of [...(this.waiters.get(res.cid) ?? [])]) w(res);
  }

  // ---- queries (docs/design/session-placement §2.3) --------------------------------

  /**
   * Ask a live machine one read-only question (`q`, feature `query`): not journaled, not in the
   * outbox, never resent. Answers its `qr`, or a refusal of the host's own: `machine_away` (no live
   * link now, or it dropped before answering), `timeout` (no answer within `ms`), `aborted`.
   */
  query(machineId: string, op: string, args: Record<string, unknown>, ms = EXEC_QUERY_DEADLINE_MS, signal?: AbortSignal): Promise<ExecQueryResult> {
    const link = this.links.get(machineId);
    const qid = `q_${++this.querySeq}`;
    const refused = (code: string, message: string): ExecQueryResult => ({ t: 'qr', qid, ok: false, error: { code, message, retryable: true } });
    if (!link?.live) return Promise.resolve(refused('machine_away', 'the machine is not connected'));
    return new Promise((resolve) => {
      const finish = (r: ExecQueryResult) => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        this.queries.delete(qid);
        resolve(r);
      };
      const onAbort = () => finish(refused('aborted', 'the question was withdrawn'));
      const timer = setTimeout(() => finish(refused('timeout', `the machine did not answer within ${ms} ms`)), ms);
      timer.unref?.();
      signal?.addEventListener('abort', onAbort, { once: true });
      this.queries.set(qid, { machineId, done: finish });
      link.send({ t: 'q', qid, op, args });
    });
  }

  /** A machine's `qr`: to the query it answers, only from the machine that was asked. */
  queryAnswer(link: LinkHandle, r: ExecQueryResult): void {
    const q = this.queries.get(r.qid);
    if (!q || q.machineId !== link.machineId) return;
    q.done(r);
  }

  // ---- observe (docs/design/observe-only §2.3, §2.5) --------------------------------

  /** An executor's `observed` frame: its whole list now. */
  inventoryChanged(link: LinkHandle, f: ExecInventoryFrame): void {
    this.db.prepare('UPDATE module_executors_machines SET inventory_json = ?, inventory_at = ? WHERE tenant = ? AND machine_id = ?')
      .run(JSON.stringify(f.inventory), Date.now(), TENANT, link.machineId);
    this.invalidateMachineRead(link.machineId);
    this.notifyObservedChange(link.machineId);
  }

  observed(link: LinkHandle, f: ExecObservedFrame): void {
    this.storeObserved(link.machineId, f.rev, f.list, { ...(f.scannedAt !== undefined ? { scannedAt: f.scannedAt } : {}), ...(f.stale ? { stale: f.stale } : {}) });
  }

  private notifyObservedChange(machineId?: string): void {
    try {
      this.onObserved(machineId);
    } catch {
      // auto-adopt hook errors never break the executor link
    }
  }

  /** A machine became approved: refresh cached observed views and re-evaluate auto-adopt. */
  notifyApproved(machineId: string): void {
    this.invalidateObserved();
    this.notifyObservedChange(machineId);
  }

  /**
   * Keep a machine's stored list as it is and mark it stale (a restarted executor that has not
   * listed yet): only the first mark counts (`since` stays); a machine with no list stays without one.
   */
  private markObservedStale(machineId: string, stale: ExecObservedStale): void {
    const r = this.db.prepare('UPDATE module_executors_observed SET stale_json = ? WHERE tenant = ? AND machine_id = ? AND stale_json IS NULL').run(JSON.stringify(stale), TENANT, machineId) as { changes?: number | bigint };
    if (Number(r.changes ?? 0) === 0) return;
    this.invalidateObserved();
    const m = this.enroll.machineById(machineId);
    if (m && m.state === 'approved' && this.isLive(machineId)) this.notifyObservedChange(machineId);
  }

  private storeObserved(machineId: string, rev: number, list: ExecObserved[], o: { scannedAt?: number; stale?: ExecObservedStale } = {}): void {
    // Defense-in-depth (EX-9): subagents are never stored as standalone observed agents.
    const filtered = list.filter((e) => !isObservedSubagent(e));
    this.db
      .prepare(
        'INSERT INTO module_executors_observed (tenant, machine_id, rev, list_json, at, stale_json, scanned_at) VALUES (?, ?, ?, ?, ?, ?, ?) ON CONFLICT (tenant, machine_id) DO UPDATE SET rev = excluded.rev, list_json = excluded.list_json, at = excluded.at, stale_json = excluded.stale_json, scanned_at = excluded.scanned_at',
      )
      .run(TENANT, machineId, rev, JSON.stringify(filtered), Date.now(), o.stale ? JSON.stringify({ since: o.stale.since, reason: o.stale.reason }) : null, o.scannedAt ?? null);
    const present = new Set(filtered.flatMap((e) => e.bound && e.nativeId !== undefined
      ? [`${machineId}/${observedNativeId(machineId, e.nativeId)}`] : []));
    for (const k of [...this.adoptErrors.keys()]) if (k.startsWith(`${machineId}/`) && !present.has(k)) this.adoptErrors.delete(k);
    this.invalidateObserved();
    const m = this.enroll.machineById(machineId);
    if (m && m.state === 'approved' && this.isLive(machineId)) {
      this.notifyObservedChange(machineId);
    }
  }

  /** Even an empty list can be stale. Track scan coverage alongside the cached rows. */
  hasCurrentObservedList(machineId: string): boolean {
    return (this.observedSnapshot ??= this.buildObservedLists()).current.has(machineId);
  }

  /** Every approved machine's last list, machines by name, each list in the executor's order.
   *  The aggregate scan (two table queries plus every list's JSON parse) is cached until a write
   *  or link transition changes its inputs; the optional machine filter applies to the snapshot.
   *  `machineLive` is overlaid on every read from the live link map, so a link whose `live` flag
   *  flips without a cache invalidation (e.g. during SYNC, before `becameLive`) is still current. */
  observedLists(machineName?: string): ObservedView[] {
    const { entries } = this.observedSnapshot ??= this.buildObservedLists();
    return this.observedViews(machineName === undefined ? entries : entries.filter((e) => e.machine === machineName));
  }

  private observedViews(snapshot: ObservedView[]): ObservedView[] {
    // Preload forgotten native ids once per call (avoids per-entry SQLite/JSON scans).
    const forgottenByMachine = new Map<string, Set<string>>();
    for (const r of this.q('SELECT machine_id, native_ids FROM module_executors_observe WHERE tenant = ? AND forgotten_at IS NOT NULL').all(TENANT) as {
      machine_id: string;
      native_ids: string;
    }[]) {
      let set = forgottenByMachine.get(r.machine_id);
      if (!set) {
        set = new Set<string>();
        forgottenByMachine.set(r.machine_id, set);
      }
      try {
        for (const id of JSON.parse(r.native_ids) as string[]) set.add(id);
      } catch {
        // ignore malformed row
      }
    }
    // Copy per read: callers may keep/mutate the view, and live/trust/driven/forgotten state must not be cached.
    // Whether a machine's list is trusted: once per machine, not once per entry (it reads the machine's row).
    const trust = new Map<string, boolean>();
    const chooses = new Map<string, boolean>();
    return snapshot.map((e) => {
      const machineLive = this.isLive(e.machineId);
      let trusted = trust.get(e.machineId);
      if (trusted === undefined) trust.set(e.machineId, (trusted = this.isObserveTrusted(e.machineId)));
      let choose = chooses.get(e.machineId);
      if (choose === undefined) chooses.set(e.machineId, (choose = (this.execInfo(e.machineId)?.features ?? []).includes(EXEC_FEATURES.observeChoose)));
      const forgotten = e.nativeId !== undefined ? forgottenByMachine.get(e.machineId)?.has(e.nativeId) === true : false;
      const driven = e.session === undefined && e.bound && e.nativeId !== undefined ? this.drivenSessionForNative(e.machineId, e.nativeId) : undefined;
      return {
        ...e,
        machineLive,
        trusted,
        forgotten,
        ...(driven ? { drivenSession: driven.sessionKey, drivenLive: driven.live } : {}),
        ...(!trusted ? { observeWarning: UNTRUSTED_OBSERVE_WARNING } : {}),
        ...(choose && !e.bound && e.candidates?.length ? { choose: true } : {}),
      };
    });
  }

  /**
   * Look up a live, bound, non-forgotten observed entry by `machineId` (never by machine name),
   * verifying the machine link itself is live (`machineLive: true`). Used to validate `ExecRpc.as`
   * witnesses (`RF-19`) and recheck queued observations before opening a lane. Neither
   * an ambiguous holder nor a retained pane is current evidence.
   */
  findLiveObservedByMachineId(machineId: string, ref: string, nativeId: string): ObservedView | undefined {
    const machine = this.enroll.machineById(machineId);
    if (machine?.state !== 'approved' || !this.isLive(machineId)) return undefined;
    const list = (this.observedSnapshot ??= this.buildObservedLists()).current.get(machineId);
    if (!list) return undefined;
    const hit = list.find((e) => e.ref === ref && e.nativeId === nativeId && e.bound && !observationIssue(e));
    if (!hit) return undefined;
    const w = hit.where;
    // Only read binding state for possible rivals on this machine. Forgotten and
    // unbound duplicates cannot claim another entry's binding.
    const matches = list.filter((e) => e.bound &&
      (e.ref === ref || e.nativeId === nativeId ||
        (w.pane && e.where.mux === w.mux && e.where.pane === w.pane && (e.where.server ?? 'default') === (w.server ?? 'default'))) &&
      !observationIssue(e));
    const eligible = this.observedViews(matches).filter((e) => e.machineLive && !e.forgotten);
    const first = eligible[0];
    return eligible.length === 1 && first?.ref === ref && first.nativeId === nativeId ? first : undefined;
  }

  private buildObservedLists(): ObservedSnapshot {
    const rows = this.db.prepare('SELECT * FROM module_executors_observed WHERE tenant = ?').all(TENANT) as { machine_id: string; rev: number; list_json: string; at: number; stale_json?: string | null; scanned_at?: number | null }[];
    const adopted = new Map<string, string>();
    for (const r of this.db.prepare('SELECT * FROM module_executors_observe WHERE tenant = ? AND ended_at IS NULL AND forgotten_at IS NULL').all(TENANT) as unknown as ObserveRow[]) {
      for (const id of JSON.parse(r.native_ids) as string[]) adopted.set(`${r.machine_id}/${id}`, r.session_key);
    }
    const out: ObservedView[] = [];
    const current = new Map<string, ObservedView[]>();
    const machines = rows
      .map((r) => ({ r, m: this.enroll.machineById(r.machine_id) }))
      .filter((x): x is { r: (typeof rows)[number]; m: MachineRow } => !!x.m && x.m.state === 'approved')
      .sort((a, b) => (a.m.name < b.m.name ? -1 : a.m.name > b.m.name ? 1 : 0));
    for (const { r, m } of machines) {
      let list: ExecObserved[] = [];
      try {
        list = JSON.parse(r.list_json) as ExecObserved[];
        if (!Array.isArray(list)) continue;
      } catch {
        continue;
      }
      const start = out.length;
      let stale: ExecObservedStale | undefined;
      try {
        stale = r.stale_json ? (JSON.parse(r.stale_json) as ExecObservedStale) : undefined;
      } catch {}
      const scannedAt = typeof r.scanned_at === 'number' ? r.scanned_at : undefined;
      for (const e of list) {
        if (isObservedSubagent(e)) continue;
        const nativeId = e.nativeId !== undefined ? observedNativeId(m.machine_id, e.nativeId) : undefined;
        // Only bound entries own a conversation key; unbound duplicate panes sharing a nativeId must
        // never inherit a bound sibling's adopted `session` or `adoptError`.
        const key = e.bound && nativeId !== undefined ? `${m.machine_id}/${nativeId}` : undefined;
        const session = key !== undefined ? adopted.get(key) : undefined;
        const err = session === undefined && key !== undefined ? this.adoptErrors.get(key) : undefined;
        out.push({
          ...e,
          ...(nativeId !== undefined ? { nativeId } : {}),
          machine: m.name,
          machineId: m.machine_id,
          machineLive: this.isLive(m.machine_id),
          rev: r.rev,
          at: r.at,
          ...(scannedAt !== undefined ? { scannedAt } : {}),
          ...(stale ? { stale } : {}),
          ...(session ? { session } : {}),
          ...(err ? { adoptError: { code: err.code, message: err.message } } : {}),
        });
      }
      if (!r.stale_json) current.set(m.machine_id, out.slice(start));
    }
    return { entries: out, current };
  }

  observeRow(sessionKey: string): ObserveRow | undefined {
    return this.q('SELECT * FROM module_executors_observe WHERE tenant = ? AND session_key = ?').get(TENANT, sessionKey) as ObserveRow | undefined;
  }

  /**
   * The directory of an adopted session's terminal agent, as its machine's last list says (feature `session.placement`):
   * from the cached scan, without the per-read live, trust and forgotten state `observedLists` adds, which a
   * directory does not depend on. A listing asks it once per session.
   */
  observedCwd(sessionKey: string, machineName: string): string | undefined {
    const { entries } = this.observedSnapshot ??= this.buildObservedLists();
    return entries.find((e) => e.session === sessionKey && e.machine === machineName)?.cwd;
  }

  /** The adopted sessions to keep open (not ended, not forgotten). */
  observeRows(): ObserveRow[] {
    return this.db.prepare('SELECT * FROM module_executors_observe WHERE tenant = ? AND ended_at IS NULL AND forgotten_at IS NULL').all(TENANT) as unknown as ObserveRow[];
  }

  /** Record a failed automatic adoption so displays and `aio observe` never stay silent. */
  recordAdoptError(machineId: string, nativeId: string, code: string, message: string): void {
    this.adoptErrors.set(`${machineId}/${nativeId}`, { code, message, at: Date.now() });
    this.invalidateObserved();
  }

  /** Clear any recorded auto-adopt refusal once the agent is adopted or forgotten. */
  clearAdoptError(machineId: string, nativeId: string): void {
    if (this.adoptErrors.delete(`${machineId}/${nativeId}`)) this.invalidateObserved();
  }

  /** Clear recorded auto-adopt refusals for a machine when its link reconnects. */
  clearMachineAdoptErrors(machineId: string): void {
    let changed = false;
    for (const k of [...this.adoptErrors.keys()]) {
      if (k.startsWith(`${machineId}/`)) {
        this.adoptErrors.delete(k);
        changed = true;
      }
    }
    if (changed) this.invalidateObserved();
  }

  /** Record an adoption (again: a re-follow of a forgotten or ended one starts a new life of the same session). */
  adoptObserved(o: { sessionKey: string; machineId: string; harness: string; nativeId: string; by: string }): void {
    this.clearAdoptError(o.machineId, o.nativeId);
    const row = this.observeRow(o.sessionKey);
    if (!row) {
      this.db
        .prepare('INSERT INTO module_executors_observe (tenant, session_key, machine_id, harness, native_ids, adopted_by, adopted_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(TENANT, o.sessionKey, o.machineId, o.harness, JSON.stringify([o.nativeId]), o.by, Date.now());
      this.invalidateObserved();
      return;
    }
    const ids = JSON.parse(row.native_ids) as string[];
    if (!ids.includes(o.nativeId)) {
      const other = this.activeOwnerOfNative(row.machine_id, o.nativeId, o.sessionKey);
      if (other) {
        this.log('warn', `observe: not merging native id ${o.nativeId} into ${o.sessionKey}; already owned by ${other.session_key}`);
        return;
      }
    }
    if (row.ended_at !== null || row.forgotten_at !== null) {
      // Re-adopting an ended/forgotten session must start fresh from any stale compute binding or mismatched native id.
      for (const binding of this.bindingsOf(o.sessionKey)) {
        const clearNative = binding.native_id !== o.nativeId;
        this.db
          .prepare(`UPDATE module_executors_sessions SET esid = NULL${clearNative ? ', native_id = NULL' : ''} WHERE bid = ?`)
          .run(binding.bid);
        const route = this.routes.get(binding.bid);
        if (route) {
          route.esid = undefined;
          if (route.nativeId !== o.nativeId) route.nativeId = undefined;
        }
      }
    }
    const wasForgotten = row.forgotten_at !== null;
    this.db.prepare('UPDATE module_executors_observe SET ended_at = NULL, forgotten_at = NULL, adopted_by = ?, adopted_at = ? WHERE tenant = ? AND session_key = ?').run(o.by, Date.now(), TENANT, o.sessionKey);
    this.observedNative(o.sessionKey, o.nativeId);
    this.invalidateObserved();
    if (wasForgotten) this.notifyObservedChange(o.machineId);
  }

  /** An active (non-forgotten) adoption row on `machineId` that already owns `nativeId`, other than `exceptSessionKey`. */
  private activeOwnerOfNative(machineId: string, nativeId: string, exceptSessionKey?: string): ObserveRow | undefined {
    const rows = this.db
      .prepare('SELECT * FROM module_executors_observe WHERE tenant = ? AND machine_id = ? AND forgotten_at IS NULL')
      .all(TENANT, machineId) as unknown as ObserveRow[];
    for (const r of rows) {
      if (exceptSessionKey && r.session_key === exceptSessionKey) continue;
      try {
        if ((JSON.parse(r.native_ids) as string[]).includes(nativeId)) return r;
      } catch {}
    }
    return undefined;
  }

  /** The session now holds another native id too (a `/clear` in the same terminal).
   *  Returns false when `nativeId` is already owned by a different active adoption row: merging it
   *  here would cross two distinct conversations (a stale observed frame or a pane reused during a
   *  restart), which previously left both rows containing both ids and mis-attributed panes. */
  observedNative(sessionKey: string, nativeId: string): boolean {
    const row = this.observeRow(sessionKey);
    if (!row) return false;
    const ids = JSON.parse(row.native_ids) as string[];
    if (ids.includes(nativeId)) return true;
    const other = this.activeOwnerOfNative(row.machine_id, nativeId, sessionKey);
    if (other) {
      this.log('warn', `observe: not merging native id ${nativeId} into ${sessionKey}; already owned by ${other.session_key}`);
      return false;
    }
    this.db.prepare('UPDATE module_executors_observe SET native_ids = ? WHERE tenant = ? AND session_key = ?').run(JSON.stringify([...ids, nativeId]), TENANT, sessionKey);
    this.invalidateObserved();
    return true;
  }

  /** Whether the owner explicitly forgot this native id on this machine (auto-adopt never resurrects it). */
  isForgottenNative(machineId: string, nativeId: string): boolean {
    const rows = this.db.prepare('SELECT native_ids FROM module_executors_observe WHERE tenant = ? AND machine_id = ? AND forgotten_at IS NOT NULL').all(TENANT, machineId) as { native_ids: string }[];
    for (const r of rows) {
      try {
        if ((JSON.parse(r.native_ids) as string[]).includes(nativeId)) return true;
      } catch {}
    }
    return false;
  }

  /**
   * Any non-forgotten observed session (active or ended) that owns `nativeId` on `machineId`, so re-follows reuse it;
   * with `forgotten`, one the owner forgot (adopting it again starts a new life of that session).
   */
  observeSessionForNative(machineId: string, nativeId: string, o?: { forgotten?: boolean }): string | undefined {
    const rows = this.db
      .prepare(`SELECT session_key, native_ids FROM module_executors_observe WHERE tenant = ? AND machine_id = ? AND forgotten_at IS ${o?.forgotten ? 'NOT NULL ORDER BY forgotten_at DESC' : 'NULL'}`)
      .all(TENANT, machineId) as { session_key: string; native_ids: string }[];
    for (const r of rows) {
      try {
        if ((JSON.parse(r.native_ids) as string[]).includes(nativeId)) return r.session_key;
      } catch {}
    }
    return undefined;
  }

  /** The bindings on `machineId` holding `nativeId` of sessions the host drives (no adoption record: not following a terminal). */
  private drivenBindingsOf(machineId: string, nativeId: string): { session_key: string; bid: string }[] {
    return this.db
      .prepare(
        'SELECT s.session_key, s.bid FROM module_executors_sessions s WHERE s.tenant = ? AND s.machine_id = ? AND s.native_id = ? AND NOT EXISTS (SELECT 1 FROM module_executors_observe o WHERE o.tenant = s.tenant AND o.session_key = s.session_key)',
      )
      .all(TENANT, machineId, nativeId) as { session_key: string; bid: string }[];
  }

  /** Driven session (one that follows no terminal) on `machineId` that already owns `nativeId`, if any. */
  drivenSessionForNative(machineId: string, nativeId: string): { sessionKey: string; live: boolean } | undefined {
    let fallback: { sessionKey: string; live: boolean } | undefined;
    for (const r of this.drivenBindingsOf(machineId, nativeId)) {
      const sess = this.routes.get(r.bid)?.session;
      const live = sess !== undefined && (sess.processLive?.() ?? true);
      if (live) return { sessionKey: r.session_key, live: true };
      fallback ??= { sessionKey: r.session_key, live: false };
    }
    return fallback;
  }

  /** Whether any driven binding owning `(machineId, nativeId)` currently has an in-flight `open` command. */
  hasDrivenPendingOpen(machineId: string, nativeId: string): boolean {
    for (const r of this.drivenBindingsOf(machineId, nativeId)) {
      if (this.rows(r.bid, ['queued', 'sent']).some((o) => o.op === 'open')) return true;
    }
    return false;
  }

  /** Remove a brand-new adoption row whose initial open failed before anything was followed. */
  unadoptObserved(sessionKey: string): void {
    this.db.prepare('DELETE FROM module_executors_observe WHERE tenant = ? AND session_key = ?').run(TENANT, sessionKey);
    this.invalidateObserved();
  }

  /** It left its conversation or its conversation is gone (`closed`; an exit alone leaves it startable again, decision 68), or the owner forgot it. */
  observeEnded(sessionKey: string, how: 'ended' | 'forgotten'): void {
    this.db.prepare(`UPDATE module_executors_observe SET ${how === 'ended' ? 'ended_at' : 'forgotten_at'} = ? WHERE tenant = ? AND session_key = ?`).run(Date.now(), TENANT, sessionKey);
    this.invalidateObserved();
  }

  /**
   * `aio observe forget`: the session's stream says it ended (`session_ended`, written through its
   * lane like the executor's events, before the lane closes the binding). False when it has no binding.
   */
  observeForget(sessionKey: string, machineName: string): boolean {
    this.observeEnded(sessionKey, 'forgotten');
    const rows = this.bindingsOf(sessionKey);
    for (const row of rows) this.revokeBindingTokens(row.bid);
    // The binding its lane holds now (its stream carries the notice).
    const r = rows.map((row) => this.routes.get(row.bid)).find((x) => x?.session !== undefined) ?? (rows.length ? this.route(rows.at(-1)!.bid) : undefined);
    if (!r) return false;
    this.own(r, { ts: Date.now(), level: 'primary', audience: 'status', durability: 'durable', body: { t: 'notice', code: 'session_ended', message: `forgotten: this session no longer follows the terminal agent on ${machineName}` } });
    return true;
  }

  /** A best-effort hint to the executor currently holding this exact binding. Never enqueue it
   * across a disconnect or resolve a pane by its display name or the machine name alone. */
  paneLabel(machine: string, sessionKey: string, instance: string, change: Omit<ExecPaneLabel, 't' | 'bid'>): void {
    const m = this.machine(machine);
    if (!m || m.state !== 'approved') return;
    const link = this.links.get(m.machine_id);
    if (!link?.live || !link.features?.includes(EXEC_FEATURES.paneLabel)) return;
    const row = this.bindingOf(sessionKey, instance);
    if (!row?.esid || row.machine_id !== m.machine_id) return;
    link.send({ ...change, t: 'pane.label', bid: row.bid });
  }

  /** The binding of a session on an instance, if it has one. */
  bindingOf(sessionKey: string, instance: string): SessionRow | undefined {
    return this.db.prepare('SELECT * FROM module_executors_sessions WHERE tenant = ? AND session_key = ? AND instance = ?').get(TENANT, sessionKey, instance) as SessionRow | undefined;
  }

  /** Every binding of a session, on any instance, the oldest first. */
  bindingsOf(sessionKey: string): SessionRow[] {
    return this.db.prepare('SELECT * FROM module_executors_sessions WHERE tenant = ? AND session_key = ? ORDER BY pinned_at, bid').all(TENANT, sessionKey) as unknown as SessionRow[];
  }

  /** Whether a session currently has a live attached stream on this host, on any instance. */
  hasLiveBinding(sessionKey: string): boolean {
    return this.bindingsOf(sessionKey).some((row) => this.routes.get(row.bid)?.session !== undefined);
  }

  /**
   * Bindings of adopted sessions on an instance that is not the placed adapter of their machine's
   * observe instance (`idOf(machine name, observe instance)`): those from before adopted terminals ran
   * on it (the agent `observe`) move there, so a reopen finds its compute binding (esid) and native id
   * again. Its key, log and cursor stay; a session that already has a binding there keeps that one.
   */
  rebindAdoptions(idOf: (machine: string, target: string) => string): void {
    const rows = this.db
      .prepare('SELECT s.bid, s.session_key, s.instance, o.machine_id, o.harness FROM module_executors_sessions s JOIN module_executors_observe o ON o.tenant = s.tenant AND o.session_key = s.session_key AND o.machine_id = s.machine_id WHERE s.tenant = ?')
      .all(TENANT) as { bid: string; session_key: string; instance: string; machine_id: string; harness: string }[];
    for (const r of rows) {
      const m = this.enroll.machineById(r.machine_id);
      if (!m) continue;
      const id = idOf(m.name, r.harness);
      if (r.instance === id || this.bindingOf(r.session_key, id)) continue;
      this.db.prepare('UPDATE module_executors_sessions SET instance = ? WHERE bid = ?').run(id, r.bid);
      this.log('info', `executors: ${r.session_key} now runs on ${id} (was ${r.instance})`);
    }
  }

  // ---- acks (§6.3) -------------------------------------------------------------------

  /** The lane pulled past an event of this binding: ack what the log now holds. */
  handled(bid: string): void {
    this.dirtyAcks.add(bid);
    this.scheduleFlush();
  }

  /** An event the proxy dropped: it counts as applied once everything below it is. */
  droppedX(bid: string, x: number): void {
    const r = this.routes.get(bid);
    if (r && x > r.appliedX) r.dropped.add(x);
    this.handled(bid);
  }

  private scheduleFlush(): void {
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = undefined;
      this.flush();
    }, this.ackDelayMs);
  }

  /** Send the batched acks (from the log's committed `src`) and racks, per machine. */
  flush(): void {
    const acks = new Map<string, Record<string, number>>();
    const racks = new Map<string, Record<string, number>>();
    for (const bid of this.dirtyAcks) {
      const r = this.routes.get(bid);
      if (!r) continue;
      this.readApplied(r);
      (acks.get(r.machineId) ?? acks.set(r.machineId, {}).get(r.machineId)!)[bid] = r.appliedX;
    }
    for (const bid of this.dirtyRacks) {
      const r = this.routes.get(bid);
      if (!r) continue;
      (racks.get(r.machineId) ?? racks.set(r.machineId, {}).get(r.machineId)!)[bid] = this.rackOf(bid);
    }
    this.dirtyAcks.clear();
    this.dirtyRacks.clear();
    for (const [m, a] of acks) {
      const l = this.links.get(m);
      if (l?.live) l.send({ t: 'ack', a });
    }
    for (const [m, a] of racks) {
      const l = this.links.get(m);
      if (l?.live) l.send({ t: 'rack', r: a });
    }
  }

  /**
   * The cursor from the log (§6.3): the highest `x` of the binding's current journal among the
   * session's log rows since the checkpoint, extended over the `x` values the proxy dropped. Pulled
   * is not committed (the lane swallows a failed write), so only what the log holds counts.
   */
  private readApplied(r: Route): void {
    let applied = r.appliedX;
    let seq = r.logSeq;
    if (this.events && r.jid !== undefined) {
      for (const e of this.events(r.sessionKey, r.logSeq)) {
        seq = Math.max(seq, e.seq);
        const p = e.src !== undefined ? parseExecSrc(e.src) : undefined;
        if (p && p.bid === r.bid && p.jid === r.jid && p.x > applied) applied = p.x;
      }
    }
    while (r.dropped.has(applied + 1)) applied += 1;
    for (const x of r.dropped) if (x <= applied) r.dropped.delete(x);
    if (applied !== r.appliedX || seq !== r.logSeq) {
      if (applied > r.appliedX) this.replayAppliedEvents += applied - r.appliedX;
      r.appliedX = applied;
      r.logSeq = seq;
      this.writeCursor(r);
    }
    if (r.evBytes.size > 0) {
      let cur = this.machineUnackedBytes.get(r.machineId) ?? 0;
      for (const [x, bytes] of r.evBytes) {
        if (x <= r.appliedX) {
          cur = Math.max(0, cur - bytes);
          r.evBytes.delete(x);
        }
      }
      this.machineUnackedBytes.set(r.machineId, cur);
    }
    this.reconcileMachineUnackedBytes(r.machineId);
  }

  private reconcileMachineUnackedBytes(machineId: string): void {
    if (!this.machineUnackedBytes.has(machineId)) return;
    for (const mr of this.routes.values()) {
      if (mr.machineId !== machineId) continue;
      if (mr.appliedX < (mr.replayTargetX ?? 0) || mr.queue.some((item) => 'ev' in item)) return;
    }
    this.machineUnackedBytes.set(machineId, 0);
  }

  /** Replay progress across all connected machines and routes on this host. */
  replayProgress(): ReplayProgress {
    for (const bid of this.dirtyAcks) {
      const r = this.routes.get(bid);
      if (r) this.readApplied(r);
    }
    let queuedEvents = 0;
    for (const r of this.routes.values()) {
      for (const item of r.queue) {
        if ('ev' in item) queuedEvents += 1;
      }
    }
    let unackedBytes = 0;
    for (const bytes of this.machineUnackedBytes.values()) unackedBytes += bytes;
    return {
      eventsApplied: this.replayAppliedEvents,
      queuedEvents,
      unackedBytes,
    };
  }

  private setCursor(r: Route, jid: string, appliedX: number): void {
    r.jid = jid;
    r.appliedX = appliedX;
    // A new journal: rows written under the old one never count again.
    if (this.head) r.logSeq = Math.max(r.logSeq, this.head(r.sessionKey));
    else if (this.events) r.logSeq = Math.max(r.logSeq, ...this.events(r.sessionKey, r.logSeq).map((e) => e.seq));
    this.writeCursor(r);
  }

  private writeCursor(r: Route): void {
    this.db
      .prepare('INSERT INTO module_executors_cursors (bid, jid, applied_x, log_seq, at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (bid) DO UPDATE SET jid = excluded.jid, applied_x = excluded.applied_x, log_seq = excluded.log_seq, at = excluded.at')
      .run(r.bid, r.jid ?? null, r.appliedX, r.logSeq, Date.now());
  }

  /** What `status()` shows. */
  status(): Record<string, unknown> {
    return {
      hostId: this.hostId,
      hostEpoch: this.hostEpoch,
      ...(this.conflict ? { conflict: this.conflict } : {}),
      machines: this.enroll.list().map((m) => ({ ...m, live: this.isLive(m.machineId) })),
    };
  }
}

const noLog: HostLog = () => {};
