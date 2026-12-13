import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  unlinkSync,
} from 'node:fs';
import { createConnection, type Socket } from 'node:net';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { KEEPER_PROTOCOL_VERSION } from '@agents-io/protocol/lite';
import type {
  ConfigFollowStatus,
  DaemonBackupDoneMsg,
  DaemonConfigStatusMsg,
  DaemonFatalMsg,
  DaemonHealthyMsg,
  DaemonPrewarmedMsg,
  DaemonReleasedMsg,
  DaemonReloadReadyMsg,
  DaemonServingChannel,
  DaemonServingMsg,
  DaemonStartupMsg,
  DaemonToKeeperMsg,
  HostHealthSnapshot,
  HostPreflightResult,
  HostSlotsStatus,
  KeeperDrainReason,
  KeeperToDaemonMsg,
  ProbationState,
  SlotEntry,
  SlotId,
  SlotState,
  StartupProgress,
  StartupStage,
} from '@agents-io/protocol';
import {
  assertSocketPathFits,
  KeeperControlError,
  KeeperControlServer,
  keeperSocketPath,
  type KeeperCommandContext,
  type KeeperControlRequest,
  type KeeperControlResponse,
} from './control.js';
import {
  computeOwnKeeperFingerprint,
  computeSlotKeeperFingerprint,
  evaluateKeeperRestart,
} from './fingerprint.js';
import { describeKeeperEnd, KeeperExitRecorder } from './exit-record.js';
import { HOST_SLOT_PROFILE, type SlotProgramProfile } from './profile.js';
import {
  checkStepBackCompatibility,
  clearFailedVersion,
  clearFailedVersionsUpTo,
  defaultInspectPid,
  DEFAULT_LOCK_STALE_MS,
  DEFAULT_ORPHAN_SELF_DRAIN_MS,
  DEFAULT_ORPHAN_SIGKILL_MS,
  DEFAULT_ORPHAN_SIGTERM_MS,
  ensurePrivateSocketDir,
  ensureSlotsDir,
  findFailedVersion,
  getOwnPgid,
  isLikelyDaemonProcess,
  isPidRunningNonZombie,
  keeperAdoptSocketPath,
  keeperStatePath,
  otherSlot,
  readCurrentSlot,
  readKeeperState,
  readSlotMeta,
  reapRecordedOrphans,
  recordFailedVersion,
  setCurrentSlot,
  settle,
  slotDir,
  writeSlotMeta,
  SlotsLockError,
  withSlotsLock,
  writeKeeperState,
  type KeeperAdopt,
  type KeeperPending,
  type KeeperState,
  type SlotMetadata,
} from './slots.js';
import {
  buildEntryInvocation,
  compareSemver,
  runLivePreflight,
  runPreflightCheck,
  seedSlot,
  StageError,
  identifySource,
  stageSlot,
  type CommandRunner,
  type FetchFn,
} from './stage.js';

export type ExecveFn = (file: string, args?: readonly string[], env?: NodeJS.ProcessEnv) => void;

export interface KeeperTimingConfig {
  prewarmTimeoutMs: number;
  readyTimeoutMs: number;
  drainTimeoutMs: number;
  rollbackDrainTimeoutMs: number;
  postReleasedExitMs: number;
  outboxDrainMs: number;
  backupTimeoutMs: number;
  probationMs: number;
  healthIntervalMs: number;
  healthTimeoutMs: number;
  healthUnresponsiveMs: number;
  healthMisses: number;
  channelGraceMs: number;
  steadyHealthIntervalMs: number;
  rescueQuickCrashCount: number;
  rescueQuickCrashWindowMs: number;
  rescueTimeoutMs: number;
  stepBackBackoffMs: number[];
  steadyRestartDelayMs: number;
  orphanSelfDrainWaitMs: number;
  orphanSigtermWaitMs: number;
  orphanSigkillWaitMs: number;
  lockStaleMs: number;
  adoptGraceMs: number;
}

export interface KeeperSupervisorOptions extends Partial<KeeperTimingConfig> {
  slotsDir: string;
  stateDir?: string;
  dataDir?: string;
  configPath?: string;
  envFile?: string;
  tokenFile?: string;
  daemonArgs?: string[];
  keeperVersion?: string;
  keeperFingerprint?: string;
  seedDir?: string;
  seedLink?: boolean;
  originalKeepArgs?: string[];
  installSignalHandlers?: boolean;
  /** Program-specific behavior profile (defaults to `HOST_SLOT_PROFILE`). */
  profile?: SlotProgramProfile;
  /** Override child stdio (defaults to `['ignore', 'inherit', 'inherit', 'ipc']`). */
  childStdio?: ['ignore', 'inherit' | 'pipe' | 'ignore', 'inherit' | 'pipe' | 'ignore', 'ipc'];
  /** Extra environment variables passed to spawned daemon children. */
  env?: NodeJS.ProcessEnv;
  /** Injectable command runner for version probe and pre-flight check. */
  runCommand?: CommandRunner;
  /** Injectable fetch function for staging remote sources. */
  fetch?: FetchFn;
  /** Injectable `process.execve` for `keeper-reload` testing. */
  execve?: ExecveFn;
  /** Callback invoked on every status transition. */
  onStatusChange?: (status: HostSlotsStatus) => void;
  /** Callback invoked if synchronous `process.execve` fails after `keeper.sock` was closed. */
  onFatalReloadError?: (err: Error) => void;
  onRescueExitTimeout?: (pid: number) => never;
  recoverCurrentAfterRescueTimeout?: boolean;
  /**
   * Called, with why, after the keeper stopped by itself because what owns it is gone: `keeper.sock`
   * was unlinked or replaced, or the slots dir was removed (`watchOwnership`). Its serve child has
   * been stopped; the caller ends the process.
   */
  onOwnerGone?: (reason: string) => void;
  /** How often `keeper.sock` and the slots dir are checked (default 3 s). */
  ownershipWatchMs?: number;
}

function readEnvInt(name: string): number | undefined {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return undefined;
  const n = Number(raw);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : undefined;
}

function readEnvIntList(name: string): number[] | undefined {
  const raw = process.env[name];
  if (raw === undefined || raw.trim() === '') return undefined;
  const nums = raw
    .split(',')
    .map((s) => Number(s.trim()))
    .filter((n) => Number.isFinite(n) && n >= 0)
    .map((n) => Math.floor(n));
  return nums.length > 0 ? nums : undefined;
}

export function resolveKeeperTimingConfig(opts: Partial<KeeperTimingConfig> = {}): KeeperTimingConfig {
  return {
    prewarmTimeoutMs: opts.prewarmTimeoutMs ?? readEnvInt('AIO_KEEPER_PREWARM_TIMEOUT_MS') ?? 30_000,
    readyTimeoutMs: opts.readyTimeoutMs ?? readEnvInt('AIO_KEEPER_READY_TIMEOUT_MS') ?? 30_000,
    drainTimeoutMs: opts.drainTimeoutMs ?? readEnvInt('AIO_KEEPER_DRAIN_TIMEOUT_MS') ?? 15_000,
    rollbackDrainTimeoutMs: opts.rollbackDrainTimeoutMs ?? readEnvInt('AIO_KEEPER_ROLLBACK_DRAIN_TIMEOUT_MS') ?? 5_000,
    postReleasedExitMs: opts.postReleasedExitMs ?? readEnvInt('AIO_KEEPER_POST_RELEASED_EXIT_MS') ?? 1_000,
    outboxDrainMs: opts.outboxDrainMs ?? readEnvInt('AIO_KEEPER_OUTBOX_DRAIN_MS') ?? 2_000,
    backupTimeoutMs: opts.backupTimeoutMs ?? readEnvInt('AIO_KEEPER_BACKUP_TIMEOUT_MS') ?? 60_000,
    probationMs: opts.probationMs ?? readEnvInt('AIO_KEEPER_PROBATION_MS') ?? 600_000,
    healthIntervalMs: opts.healthIntervalMs ?? readEnvInt('AIO_KEEPER_HEALTH_INTERVAL_MS') ?? 2_000,
    healthTimeoutMs: opts.healthTimeoutMs ?? readEnvInt('AIO_KEEPER_HEALTH_TIMEOUT_MS') ?? 5_000,
    healthUnresponsiveMs: opts.healthUnresponsiveMs ?? readEnvInt('AIO_KEEPER_HEALTH_UNRESPONSIVE_MS') ?? 60_000,
    healthMisses: opts.healthMisses ?? readEnvInt('AIO_KEEPER_HEALTH_MISSES') ?? 3,
    channelGraceMs: opts.channelGraceMs ?? readEnvInt('AIO_KEEPER_CHANNEL_GRACE_MS') ?? 30_000,
    steadyHealthIntervalMs: opts.steadyHealthIntervalMs ?? readEnvInt('AIO_KEEPER_STEADY_HEALTH_INTERVAL_MS') ?? 30_000,
    rescueQuickCrashCount: opts.rescueQuickCrashCount ?? readEnvInt('AIO_KEEPER_RESCUE_CRASH_COUNT') ?? 5,
    rescueQuickCrashWindowMs:
      opts.rescueQuickCrashWindowMs ?? readEnvInt('AIO_KEEPER_RESCUE_CRASH_WINDOW_MS') ?? 60_000,
    rescueTimeoutMs: opts.rescueTimeoutMs ?? readEnvInt('AIO_KEEPER_RESCUE_TIMEOUT_MS') ?? 1_800_000,
    stepBackBackoffMs:
      opts.stepBackBackoffMs ?? readEnvIntList('AIO_KEEPER_STEPBACK_BACKOFF_MS') ?? [1_000, 2_000, 5_000],
    steadyRestartDelayMs: opts.steadyRestartDelayMs ?? readEnvInt('AIO_KEEPER_STEADY_RESTART_DELAY_MS') ?? 200,
    orphanSelfDrainWaitMs:
      opts.orphanSelfDrainWaitMs ?? readEnvInt('AIO_KEEPER_ORPHAN_SELF_DRAIN_MS') ?? DEFAULT_ORPHAN_SELF_DRAIN_MS,
    orphanSigtermWaitMs:
      opts.orphanSigtermWaitMs ?? readEnvInt('AIO_KEEPER_ORPHAN_SIGTERM_MS') ?? DEFAULT_ORPHAN_SIGTERM_MS,
    orphanSigkillWaitMs:
      opts.orphanSigkillWaitMs ?? readEnvInt('AIO_KEEPER_ORPHAN_SIGKILL_MS') ?? DEFAULT_ORPHAN_SIGKILL_MS,
    lockStaleMs: opts.lockStaleMs ?? readEnvInt('AIO_KEEPER_LOCK_STALE_MS') ?? DEFAULT_LOCK_STALE_MS,
    adoptGraceMs: opts.adoptGraceMs ?? readEnvInt('AIO_KEEPER_ADOPT_GRACE_MS') ?? 15_000,
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Extract the single-line daemon fatal message from an IPC fatal error string
 * (e.g. `activate failed: daemon fatal (activate): <msg>` -> `<msg>`), or from
 * a raw `DaemonFatalMsg.message`. Returns `undefined` when the error is not a
 * daemon fatal (such as a timeout or plain exit code).
 */
export function extractDaemonFatalLine(detail: string | undefined, opts?: { rawFatal?: boolean }): string | undefined {
  if (!detail) return undefined;
  let body: string | undefined;
  if (opts?.rawFatal) {
    body = detail;
  } else {
    const m = /(?:daemon )?fatal \([^)]+\):\s*([\s\S]+)/.exec(detail);
    if (!m?.[1]) return undefined;
    body = m[1];
  }
  const line = body
    .split(/\r?\n/)
    .map((l) => l.trim())
    .find((l) => l.length > 0);
  return line || undefined;
}

function normalizeFatalLine(line: string): string {
  return line.replace(/\s+/g, ' ').trim();
}

/**
 * Build the degraded reason when stepping back or rescuing to `targetSlot` fails.
 * When both the failing slot and the previous/fallback slot died with the SAME
 * daemon fatal line, say so explicitly (pointing to host state, data, or environment
 * rather than the release) and include the daemon's fatal line.
 */
export function formatBothSlotsFailedReason(params: {
  verb: 'step-back' | 'rescue';
  failingSlot: SlotId;
  failingVersion: string;
  failingReason: string;
  failingFatalMessage?: string;
  targetSlot: SlotId;
  targetVersion: string;
  targetError: string;
  targetFatalMessage?: string;
  attempts?: number;
}): string {
  const newFatal =
    extractDaemonFatalLine(params.failingFatalMessage, { rawFatal: true }) ??
    extractDaemonFatalLine(params.failingReason);
  const prevFatal =
    extractDaemonFatalLine(params.targetFatalMessage, { rawFatal: true }) ??
    extractDaemonFatalLine(params.targetError);
  if (newFatal && prevFatal && normalizeFatalLine(newFatal) === normalizeFatalLine(prevFatal)) {
    return `previous slot ${params.targetSlot} (${params.targetVersion}) failed with the same fatal as slot ${params.failingSlot} (${params.failingVersion}) — likely host state, data, or environment rather than the release: ${prevFatal}`;
  }
  if (params.verb === 'rescue') {
    return `rescue to slot ${params.targetSlot} (${params.targetVersion}) failed: ${params.targetError}`;
  }
  const tries = params.attempts !== undefined ? ` after ${params.attempts} attempts` : '';
  return `step-back to slot ${params.targetSlot} (${params.targetVersion}) failed${tries}: ${params.targetError}`;
}

function nextId(prefix: string): string {
  return `${prefix}_${randomBytes(6).toString('hex')}`;
}

function channelKey(ch: Pick<DaemonServingChannel, 'id' | 'account' | 'tenant'>): string {
  return ch.tenant ? `${ch.tenant}:${ch.id}:${ch.account}` : `${ch.id}:${ch.account}`;
}

function isDaemonMsg(raw: unknown): raw is DaemonToKeeperMsg {
  return typeof raw === 'object' && raw !== null && typeof (raw as { t?: unknown }).t === 'string';
}

function formatStartupBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MiB`;
}

function formatStartupProgressMessage(p: StartupProgress): string {
  const details: string[] = [];
  if (p.bytesDone !== undefined && p.bytesTotal !== undefined) {
    details.push(`${formatStartupBytes(p.bytesDone)} / ${formatStartupBytes(p.bytesTotal)}`);
  } else if (p.bytesDone !== undefined) {
    details.push(formatStartupBytes(p.bytesDone));
  }
  if (p.records !== undefined) {
    details.push(`${p.records} records`);
  }
  if (p.segmentsDone !== undefined && p.segmentsTotal !== undefined) {
    details.push(`${p.segmentsDone}/${p.segmentsTotal} segments`);
  }
  if (p.message) details.push(p.message);
  return details.length > 0 ? `${p.stage} (${details.join(', ')})` : p.stage;
}

/** Force-kill a detached child's process group (`-pid`) even after the leader has exited. */
function killProcessGroupForce(pid: number): void {
  if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid || pid === process.ppid) return;
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    // Ignore ESRCH/EPERM when process group is already empty.
  }
}

// ---- Managed daemon child process -----------------------------------------

interface ExitInfo {
  observed?: boolean;
  code: number | null;
  signal: NodeJS.Signals | null;
  at: number;
}

const MAX_ADOPT_LINE_BYTES = 1024 * 1024;

interface ChildTransport {
  requireObservedExit?: boolean;
  send(msg: KeeperToDaemonMsg): boolean;
  onMessage(fn: (raw: unknown) => void): void;
  exitPromise: Promise<ExitInfo>;
}

function spawnedChildTransport(proc: ChildProcess): ChildTransport {
  const transport: ChildTransport = {
    send(msg) {
      if (!proc.connected) return false;
      try {
        proc.send(msg);
        return true;
      } catch {
        return false;
      }
    },
    onMessage(fn) {
      proc.on('message', fn);
    },
    exitPromise: new Promise<ExitInfo>((resolveExit) => {
      let done = false;
      const finish = (code: number | null, signal: NodeJS.Signals | null, observed: boolean) => {
        if (done) return;
        done = true;
        resolveExit({ code, signal, at: Date.now(), observed });
      };
      proc.once('exit', (code, signal) => finish(code, signal, true));
      const onError = () => {
        if (proc.pid && transport.requireObservedExit) proc.once('error', onError);
        else finish(1, null, false);
      };
      proc.once('error', onError);
    }),
  };
  return transport;
}

/**
 * Confirm an adopted child PID has exited (or entered zombie state) after its adopt socket closed.
 * Reuses `isPidRunningNonZombie` (fast-pathing `ESRCH` with 0 subprocesses, zombie-aware on Linux
 * and macOS, conservative on `ps` failure) and re-verifies PGID/identity before `-pid` SIGKILL.
 */
async function confirmAdoptedProcessStopped(
  pid: number,
  cleanRelease: boolean,
  isExpectedProcess?: (pid: number, cmdline: string, comm?: string) => boolean,
): Promise<void> {
  if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid || pid === process.ppid) return;
  if (!isPidRunningNonZombie(pid)) return;
  const graceEnd = Date.now() + (cleanRelease ? 500 : 200);
  while (Date.now() < graceEnd) {
    await sleep(25);
    if (!isPidRunningNonZombie(pid)) return;
  }
  const identity = defaultInspectPid(pid);
  const ownPgid = getOwnPgid();
  const expected =
    identity !== null &&
    (isExpectedProcess
      ? isExpectedProcess(pid, identity.args, identity.comm)
      : isLikelyDaemonProcess(identity));
  if (
    identity &&
    identity.pgid === pid &&
    (ownPgid === null || identity.pgid !== ownPgid) &&
    expected
  ) {
    killProcessGroupForce(pid);
  }
  const killEnd = Date.now() + 2_000;
  while (Date.now() < killEnd) {
    await sleep(25);
    if (!isPidRunningNonZombie(pid)) return;
  }
}

function adoptedSocketTransport(
  pid: number,
  socket: Socket,
  wasCleanRelease: () => boolean,
  isExpectedProcess?: (pid: number, cmdline: string, comm?: string) => boolean,
): ChildTransport {
  let msgHandler: ((raw: unknown) => void) | null = null;
  let buf = '';

  socket.on('data', (chunk: Buffer) => {
    buf += chunk.toString('utf8');
    if (Buffer.byteLength(buf, 'utf8') > MAX_ADOPT_LINE_BYTES) {
      socket.destroy();
      return;
    }
    let nl: number;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      try {
        const parsed: unknown = JSON.parse(line);
        msgHandler?.(parsed);
      } catch {
        // Ignore malformed frame.
      }
    }
  });

  const exitPromise = new Promise<ExitInfo>((resolveExit) => {
    let closed = false;
    const onClosed = () => {
      if (closed) return;
      closed = true;
      void confirmAdoptedProcessStopped(pid, wasCleanRelease(), isExpectedProcess).then(() => {
        resolveExit({ code: wasCleanRelease() ? 0 : null, signal: null, at: Date.now() });
      });
    };
    socket.once('close', onClosed);
    socket.once('end', () => {
      if (!socket.destroyed) socket.destroy();
    });
    socket.on('error', () => {
      // Handled by 'close'.
    });
  });

  return {
    send(msg) {
      if (socket.destroyed || !socket.writable) return false;
      try {
        socket.write(JSON.stringify(msg) + '\n', 'utf8');
        return true;
      } catch {
        return false;
      }
    },
    onMessage(fn) {
      msgHandler = fn;
    },
    exitPromise,
  };
}

function connectUnixSocket(socketPath: string, timeoutMs: number): Promise<Socket> {
  return new Promise<Socket>((resolveSock, rejectSock) => {
    let settled = false;
    const socket = createConnection({ path: socketPath });
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      socket.destroy();
      rejectSock(new Error(`timed out connecting to adopt socket ${socketPath}`));
    }, timeoutMs);

    socket.once('connect', () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolveSock(socket);
    });
    socket.once('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      socket.destroy();
      rejectSock(err);
    });
  });
}

class ManagedChild {
  readonly slot: SlotId;
  readonly version: string;
  readonly gen: number;
  readonly pid: number;
  startedAt: number;
  readonly exitPromise: Promise<ExitInfo>;

  exited = false;
  exitInfo: ExitInfo | null = null;
  prewarmed: DaemonPrewarmedMsg | null = null;
  serving: DaemonServingMsg | null = null;
  released: DaemonReleasedMsg | null = null;
  fatal: DaemonFatalMsg | null = null;
  onHealthy: ((msg: DaemonHealthyMsg, at: number) => void) | null = null;
  onConfigStatus: ((msg: DaemonConfigStatusMsg) => void) | null = null;

  private readonly transport: ChildTransport;
  private readonly waiters = new Set<(msg: DaemonToKeeperMsg) => void>();

  private constructor(
    slot: SlotId,
    version: string,
    gen: number,
    pid: number,
    startedAt: number,
    transport: ChildTransport,
  ) {
    this.slot = slot;
    this.version = version;
    this.gen = gen;
    this.pid = pid;
    this.startedAt = startedAt;
    this.transport = transport;

    transport.onMessage((raw: unknown) => {
      if (!isDaemonMsg(raw)) return;
      if (raw.t === 'prewarmed') this.prewarmed = raw;
      else if (raw.t === 'serving') this.serving = raw;
      else if (raw.t === 'released') this.released = raw;
      else if (raw.t === 'fatal') this.fatal = raw;
      else if (raw.t === 'healthy') this.onHealthy?.(raw, Date.now());
      else if (raw.t === 'config.status') this.onConfigStatus?.(raw);
      for (const listener of [...this.waiters]) {
        listener(raw);
      }
    });

    this.exitPromise = transport.exitPromise.then((info) => {
      this.exited = true;
      this.exitInfo = info;
      this.waiters.clear();
      return info;
    });
  }

  setRescueExitFence(required: boolean): void {
    this.transport.requireObservedExit = required;
  }

  static fromSpawned(slot: SlotId, version: string, gen: number, proc: ChildProcess): ManagedChild {
    return new ManagedChild(slot, version, gen, proc.pid ?? 0, Date.now(), spawnedChildTransport(proc));
  }

  static fromAdopted(
    slot: SlotId,
    version: string,
    gen: number,
    pid: number,
    startedAt: number,
    socket: Socket,
    isExpectedProcess?: (pid: number, cmdline: string, comm?: string) => boolean,
  ): ManagedChild {
    let childRef: ManagedChild | null = null;
    const transport = adoptedSocketTransport(
      pid,
      socket,
      () => childRef?.released?.clean === true,
      isExpectedProcess,
    );
    const child = new ManagedChild(slot, version, gen, pid, startedAt, transport);
    childRef = child;
    return child;
  }

  send(msg: KeeperToDaemonMsg): boolean {
    if (this.exited) return false;
    return this.transport.send(msg);
  }

  killGroup(signal: NodeJS.Signals = 'SIGKILL'): void {
    if (this.exited || this.pid <= 0) return;
    try {
      process.kill(-this.pid, signal);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ESRCH') {
        try {
          process.kill(this.pid, signal);
        } catch {
          // Already exited.
        }
      }
    }
  }

  waitForMessage<T extends DaemonToKeeperMsg>(
    predicate: (msg: DaemonToKeeperMsg) => msg is T,
    timeoutMs: number,
  ): Promise<T> {
    return this.waitForMessageWithProgress({
      predicate,
      inactivityMs: timeoutMs,
    });
  }

  waitForMessageWithProgress<T extends DaemonToKeeperMsg>(opts: {
    predicate: (msg: DaemonToKeeperMsg) => msg is T;
    inactivityMs: number;
    timeoutError?: () => Error;
    onMessage?: (msg: DaemonToKeeperMsg, resetTimer: () => void) => void;
  }): Promise<T> {
    if (this.exited) {
      const reason = this.fatal
        ? `daemon fatal (${this.fatal.stage}): ${this.fatal.message}`
        : `child exited (code=${this.exitInfo?.code ?? 'null'}, signal=${this.exitInfo?.signal ?? 'null'})`;
      return Promise.reject(new Error(reason));
    }

    return new Promise<T>((resolveMsg, rejectMsg) => {
      let settled = false;
      let timer: NodeJS.Timeout | undefined;
      const cleanup = () => {
        if (timer) {
          clearTimeout(timer);
          timer = undefined;
        }
        this.waiters.delete(onMsg);
      };
      const finishOk = (msg: T) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolveMsg(msg);
      };
      const finishErr = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        rejectMsg(err);
      };
      const resetTimer = () => {
        if (settled) return;
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => {
          finishErr(
            opts.timeoutError?.() ?? new Error(`timed out after ${opts.inactivityMs}ms waiting for daemon response`),
          );
        }, opts.inactivityMs);
      };

      const onMsg = (msg: DaemonToKeeperMsg) => {
        if (msg.t === 'fatal') {
          finishErr(new Error(`daemon fatal (${msg.stage}): ${msg.message}`));
          return;
        }
        if (opts.predicate(msg)) {
          finishOk(msg);
          return;
        }
        opts.onMessage?.(msg, resetTimer);
      };

      resetTimer();
      this.waiters.add(onMsg);
      void this.exitPromise.then((info) => {
        const detail = this.fatal
          ? `daemon fatal (${this.fatal.stage}): ${this.fatal.message}`
          : `daemon exited unexpectedly (code=${info.code}, signal=${info.signal})`;
        finishErr(new Error(detail));
      });
    });
  }
}

// ---- Active probation context ---------------------------------------------

interface ActiveProbation {
  slot: SlotId;
  version: string;
  fromSlot: SlotId | null;
  fromVersion: string;
  irreversible: boolean;
  backupPath?: string;
  fromRescue: boolean;
  rescueReason?: string;
  isReload?: boolean;
  /** The version whose probation this update ended (supersedeProbation): the one it steps back to. */
  supersedes?: string;
  startedAt: number;
  endsAt: number;
  healthyProbes: number;
  consecutiveMisses: number;
  prevConnectedChannels: Set<string>;
  hadConnectedChannels: boolean;
  disconnectSince: number | null;
  unresponsiveSince: number | null;
  lastHealthyAt: number | null;
  wakeSleep?: () => void;
  cancelled: boolean;
  cancelReason?: string;
  donePromise: Promise<'confirmed' | 'stepped_back' | 'degraded' | 'cancelled' | 'superseded'>;
  resolveDone: (outcome: 'confirmed' | 'stepped_back' | 'degraded' | 'cancelled' | 'superseded') => void;
}

// ---- KeeperSupervisor -----------------------------------------------------

class StartupProgressTimeout extends Error {
  constructor(timeoutMs: number, readonly child: ManagedChild) {
    super(`timed out after ${timeoutMs}ms waiting for daemon startup progress`);
  }
}

export class KeeperSupervisor {
  readonly slotsDir: string;
  readonly socketPath: string;
  readonly config: KeeperTimingConfig;

  private readonly opts: KeeperSupervisorOptions;
  private readonly profile: SlotProgramProfile;
  private readonly hintCmd: string;
  private readonly keeperVersion: string;
  private readonly keeperFingerprint: string | undefined;
  private readonly slotFpCache = new Map<string, string | undefined>();
  private readonly server: KeeperControlServer;

  private state: SlotState = 'starting';
  private keeperState: KeeperState;
  private activeSlot: SlotId | null = null;
  private activeMeta: SlotMetadata | null = null;
  private activeChild: ManagedChild | null = null;
  private bootingSlot: SlotId | null = null;
  private bootingChild: ManagedChild | null = null;
  private startup: StartupProgress | null = null;
  private prewarmChild: ManagedChild | null = null;
  private activeDataDir: string | undefined;

  private gen = 0;
  private probation: ActiveProbation | null = null;
  private degradedReason: string | undefined;
  private backupPath: string | undefined;

  private steadyHealthTimer: NodeJS.Timeout | null = null;
  private autoReloadTimer: NodeJS.Timeout | null = null;
  private steadyUnhealthySince: number | null = null;
  private steadyUnresponsiveSince: number | null = null;
  private lastHealth: HostHealthSnapshot | null = null;
  private lastConfigFollow: ConfigFollowStatus | undefined;
  private readonly pendingHealthProbes = new Set<string>();
  private consecutiveQuickCrashes = 0;
  private lastKnownConnectedChannels = new Set<string>();
  private lastKnownHadConnectedChannels = false;
  private lastKnownUsesChannelKeys = false;
  private readonly spentRescues = new Set<string>();
  private recoveryTimer?: NodeJS.Timeout;

  private expectedExitGens = new Set<number>();
  private started = false;
  private stopping = false;
  private reloading = false;
  /** Set once the slots dir or `keeper.sock` is no longer this keeper's: nothing is written there any more. */
  private ownerGoneReason: string | undefined;
  private signalCleanup: (() => void) | null = null;
  private backgroundOp: Promise<void> = Promise.resolve();
  private mutatingOp: string | null = null;
  /** `keeper-last.json` on the slots volume: what this keeper did last and why it ended. */
  private readonly exitRecorder: KeeperExitRecorder;
  /** How the keeper before this one ended, from its `keeper-last.json` (`describeKeeperEnd`). */
  private previousKeeper: string | undefined;

  constructor(opts: KeeperSupervisorOptions) {
    this.opts = opts;
    this.profile = opts.profile ?? HOST_SLOT_PROFILE;
    this.hintCmd = this.profile.commandHintPrefix ?? 'aio host';
    this.slotsDir = resolve(opts.slotsDir);
    this.socketPath = keeperSocketPath(this.slotsDir);
    this.config = resolveKeeperTimingConfig(opts);
    this.keeperVersion = opts.keeperVersion ?? '0.1.0';
    this.keeperFingerprint =
      opts.keeperFingerprint ??
      computeOwnKeeperFingerprint({ companions: this.profile.fingerprintCompanions });
    this.activeDataDir = opts.dataDir ? resolve(opts.dataDir) : undefined;
    this.keeperState = readKeeperState(this.slotsDir);
    this.server = new KeeperControlServer(
      this.socketPath,
      (req, ctx) => this.handleControl(req, ctx),
      {
        commandHintPrefix: this.hintCmd,
        watch: {
          stateDir: this.slotsDir,
          ...(opts.ownershipWatchMs !== undefined ? { everyMs: opts.ownershipWatchMs } : {}),
          onGone: (why) => void this.ownerGone(why),
        },
      },
    );
    this.exitRecorder = new KeeperExitRecorder(this.slotsDir, {
      keeperVersion: this.keeperVersion,
      // Never once the slots dir or keeper.sock is another keeper's: its record is its own.
      canWrite: () => this.ownerGoneReason === undefined && this.started && this.server.ownershipGone() === undefined,
    });
  }

  /** Note a step in `keeper-last.json`, with the state it leaves the keeper in. */
  private noteStep(what: string, key?: string): void {
    const pending = this.keeperState?.pending;
    this.exitRecorder.step(
      what,
      {
        state: this.state,
        activeSlot: this.activeSlot,
        pending: pending ? { slot: pending.slot, version: pending.version, at: pending.at } : undefined,
      },
      key,
    );
  }

  /**
   * Say, in `keeper-last.json` on the slots volume, why this keeper is ending; the first reason given stands.
   * `stop({ why })` says it too; the caller uses this for ends that do not go through `stop()` (an uncaught
   * exception, the process exiting).
   */
  noteExit(why: string, err?: unknown): void {
    this.exitRecorder.exit(why, err);
  }

  /** The slots dir or `keeper.sock` is gone or someone else's: stop the serve child and this keeper. */
  private async ownerGone(why: string): Promise<void> {
    if (this.stopping || this.reloading || this.ownerGoneReason !== undefined) return;
    this.ownerGoneReason = why;
    try {
      await this.stop();
    } finally {
      this.opts.onOwnerGone?.(why);
    }
  }

  /** Start the keeper: bind `keeper.sock`, reap orphans, optional seed, `settle()`, boot target slot. */
  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    this.stopping = false;
    ensureSlotsDir(this.slotsDir);

    // 1. Bind keeper.sock FIRST so a duplicate keeper fails fast (exit 75) without mutating slots/state.
    try {
      await this.server.listen();
    } catch (err) {
      this.started = false;
      throw err;
    }
    // This keeper owns the slots dir now: file the previous keeper's record and start its own.
    const previous = this.exitRecorder.begin();
    this.previousKeeper = previous ? describeKeeperEnd(previous) : undefined;
    this.noteStep(`keeper started (pid ${process.pid})`);

    try {
      if (this.opts.installSignalHandlers !== false) {
        const onSignal = () => {
          void this.stop();
        };
        process.once('SIGTERM', onSignal);
        process.once('SIGINT', onSignal);
        this.signalCleanup = () => {
          process.removeListener('SIGTERM', onSignal);
          process.removeListener('SIGINT', onSignal);
        };
      }

      // 2. If the previous keeper prepared a zero-gap `keeper-reload` adoption handoff, try to
      //    adopt the already-serving daemon child BEFORE reaping orphans or seeding.
      //    Any adoption failure clears `adopt` (preserving `activePid`) and falls through to normal
      //    orphan reaping + settle so we never leave two serving children or an orphan.
      this.keeperState = readKeeperState(this.slotsDir);
      if (this.keeperState.adopt) {
        const adopted = await this.tryAdoptRunningChild(this.keeperState.adopt);
        if (adopted || this.stopping) return;
      }

      // 3. Reap any surviving orphan PIDs BEFORE seedSlot() can overwrite slots or keeper.json.
      const reapOpts = {
        selfDrainWaitMs: this.config.orphanSelfDrainWaitMs,
        sigtermWaitMs: this.config.orphanSigtermWaitMs,
        sigkillWaitMs: this.config.orphanSigkillWaitMs,
        isExpectedProcess: this.profile.isExpectedProcess,
      };
      const preReap = await reapRecordedOrphans(this.slotsDir, reapOpts);
      this.keeperState = preReap.state;
      if (preReap.failedPid !== undefined) {
        this.enterDegraded(
          `orphan daemon pid ${preReap.failedPid} could not be terminated`,
          preReap.state.pending?.backupPath,
        );
        return;
      }

      // 3. Optional `--seed <dir>` only after single-keeper lock and orphan reaping succeed.
      if (this.opts.seedDir) {
        await withSlotsLock(
          this.slotsDir,
          async () => {
            await seedSlot(this.slotsDir, this.opts.seedDir!, {
              link: this.opts.seedLink,
              runCommand: this.opts.runCommand,
              fetch: this.opts.fetch,
              profile: this.profile,
            });
          },
          { staleAfterMs: this.config.lockStaleMs },
        );
      }

      // 4. Reconcile `pending` and `slots/current`.
      const decision = await settle(this.slotsDir, {
        ...reapOpts,
        ...(this.previousKeeper ? { previousKeeper: this.previousKeeper } : {}),
      });
      this.keeperState = decision.state;
      this.noteStep(
        `settled: ${decision.action}${decision.slot ? ` on slot ${decision.slot}` : ''}${
          decision.action === 'start_steady' && decision.failedPending
            ? ` (v${decision.failedPending.version} was on probation when the keeper before died: marked failed)`
            : ''
        }`,
      );

      if (decision.action === 'degraded') {
        this.enterDegraded(decision.reason, decision.backupPath);
        return;
      }

      if (decision.action === 'resume_probation') {
        await this.bootResumedProbation(decision.slot, decision.meta, decision.pending);
        return;
      }

      await this.bootSteadyWithRetries(decision.slot, decision.meta);
    } catch (err) {
      if (this.signalCleanup) {
        this.signalCleanup();
        this.signalCleanup = null;
      }
      await this.server.close();
      this.started = false;
      throw err;
    }
  }

  private clearAutoReloadTimer(): void {
    if (this.autoReloadTimer) {
      clearTimeout(this.autoReloadTimer);
      this.autoReloadTimer = null;
    }
  }

  /**
   * Gracefully drain active daemon, close & unlink `keeper.sock`. `why` (e.g. `SIGTERM received`) goes into
   * `keeper-last.json` before anything is stopped, so it is there even if the process is killed while draining.
   */
  async stop(opts: { why?: string } = {}): Promise<void> {
    if (this.stopping) return;
    this.noteExit(opts.why ?? 'stopped');
    this.noteStep(`stopping (${opts.why ?? 'stopped'})${this.probation ? ': the probation ends unfinished' : ''}`);
    this.stopping = true;
    clearTimeout(this.recoveryTimer);

    this.stopSteadyHealthLoop();
    this.clearAutoReloadTimer();
    if (this.probation) {
      this.probation.cancelled = true;
      this.probation.cancelReason = 'shutdown';
      this.probation.wakeSleep?.();
      this.probation.resolveDone('cancelled');
      this.probation = null;
    }

    if (this.signalCleanup) {
      this.signalCleanup();
      this.signalCleanup = null;
    }

    if (this.prewarmChild && !this.prewarmChild.exited) {
      this.expectedExitGens.add(this.prewarmChild.gen);
      this.prewarmChild.killGroup('SIGKILL');
      await this.prewarmChild.exitPromise;
      this.prewarmChild = null;
    }

    if (this.bootingChild && !this.bootingChild.exited && this.bootingChild !== this.activeChild) {
      this.expectedExitGens.add(this.bootingChild.gen);
      this.bootingChild.killGroup('SIGKILL');
      await this.bootingChild.exitPromise;
      this.clearBootingState();
    }

    if (this.activeChild && !this.activeChild.exited) {
      await this.drainAndAwaitExit(this.activeChild, 'shutdown', this.config.drainTimeoutMs);
      this.activeChild = null;
    }

    // Once the slots dir is gone or another keeper's, writing there would recreate or clobber it.
    if (this.ownsSlotsDir()) {
      this.keeperState = readKeeperState(this.slotsDir);
      delete this.keeperState.activePid;
      writeKeeperState(this.slotsDir, this.keeperState);
    }

    this.noteStep('stopped: serve child drained');
    await this.server.close();
    await this.backgroundOp.catch(() => {});
  }

  /** Return a fresh `HostSlotsStatus` snapshot matching `@agents-io/protocol`. */
  getStatus(): HostSlotsStatus {
    const currentSymlink = readCurrentSlot(this.slotsDir);
    const metaA = readSlotMeta(this.slotsDir, 'a');
    const metaB = readSlotMeta(this.slotsDir, 'b');
    const currentMeta = currentSymlink === 'a' ? metaA : currentSymlink === 'b' ? metaB : null;

    const toEntry = (slot: SlotId, meta: SlotMetadata | null): SlotEntry | undefined => {
      if (!meta) return undefined;
      const entry: SlotEntry = {
        version: meta.version,
        schemaVersion: meta.schemaVersion,
        minReaderVersion: meta.minReaderVersion,
        stagedAt: meta.stagedAt,
      };
      const servedAt = this.keeperState.served[meta.version];
      if (servedAt !== undefined) entry.lastServedAt = servedAt;
      if (this.activeSlot === slot && this.activeChild && !this.activeChild.exited && this.activeChild.pid > 0) {
        entry.pid = this.activeChild.pid;
      } else if (
        this.bootingSlot === slot &&
        this.bootingChild &&
        !this.bootingChild.exited &&
        this.bootingChild.pid > 0
      ) {
        entry.pid = this.bootingChild.pid;
      }
      if (meta.source) entry.source = meta.source;
      if (meta.sha256) entry.sha256 = meta.sha256;
      if (meta.entry) entry.entry = meta.entry;
      const fp = this.resolveSlotFingerprint(slot, meta);
      if (fp) entry.keeperFingerprint = fp;
      return entry;
    };

    const currentFp = currentSymlink ? this.resolveSlotFingerprint(currentSymlink, currentMeta) : undefined;
    const restart = evaluateKeeperRestart({
      runningVersion: this.keeperVersion,
      runningFingerprint: this.keeperFingerprint,
      currentSlot: currentSymlink,
      currentVersion: currentMeta?.version,
      currentFingerprint: currentFp,
    });

    let probationView: ProbationState | undefined;
    if (this.probation) {
      const p = this.probation;
      probationView = {
        version: p.version,
        fromVersion: p.fromVersion,
        irreversible: p.irreversible,
        startedAt: p.startedAt,
        endsAt: p.endsAt,
        remainingMs: Math.max(0, p.endsAt - Date.now()),
        healthyProbes: p.healthyProbes,
        consecutiveMisses: p.consecutiveMisses,
        ...(p.unresponsiveSince !== null ? { unresponsiveSince: p.unresponsiveSince } : {}),
        ...(p.supersedes ? { supersedes: p.supersedes } : {}),
      };
    }

    const activeUnresponsiveSince =
      this.probation?.unresponsiveSince ?? (this.state === 'steady' ? this.steadyUnresponsiveSince : null);
    const healthView: HostHealthSnapshot | undefined = this.lastHealth
      ? {
          ...this.lastHealth,
          ...(activeUnresponsiveSince !== null ? { unresponsiveSince: activeUnresponsiveSince } : {}),
        }
      : undefined;

    const status: HostSlotsStatus = {
      keeperVersion: this.keeperVersion,
      keeperProtocol: KEEPER_PROTOCOL_VERSION,
      keeperPid: process.pid,
      ...(this.keeperFingerprint ? { keeperFingerprint: this.keeperFingerprint } : {}),
      keeperRestartNeeded: restart.needed,
      keeperRestartReason: restart.reason,
      state: this.state,
      op: this.mutatingOp,
      activeSlot: this.activeSlot,
      currentSymlink,
      dbMinReaderVersion: this.keeperState.dbMinReaderVersion,
      slots: {
        ...(metaA ? { a: toEntry('a', metaA) } : {}),
        ...(metaB ? { b: toEntry('b', metaB) } : {}),
      },
      failed: [...this.keeperState.failed],
    };

    if (probationView) status.probation = probationView;
    if (healthView) status.health = healthView;
    if (this.lastConfigFollow) status.configFollow = this.lastConfigFollow;
    if (this.startup) status.startup = { ...this.startup };
    if (this.keeperState.lastHandover) status.lastHandover = this.keeperState.lastHandover;
    if (this.keeperState.superseded) status.superseded = this.keeperState.superseded;
    if (this.degradedReason) status.degradedReason = this.degradedReason;
    if (this.backupPath) status.backupPath = this.backupPath;
    if (this.previousKeeper) status.previousKeeper = this.previousKeeper;
    return status;
  }

  /** Wait until current probation completes (returns immediately if not in probation). */
  async waitForProbation(): Promise<'confirmed' | 'stepped_back' | 'degraded' | 'cancelled' | 'superseded' | 'none'> {
    if (!this.probation) return 'none';
    return this.probation.donePromise;
  }

  // ---- Internal state helpers ---------------------------------------------

  private resolveSlotFingerprint(slot: SlotId, meta: SlotMetadata | null): string | undefined {
    if (!meta) return undefined;
    if (meta.keeperFingerprint) return meta.keeperFingerprint;
    const cacheKey = `${slot}:${meta.version}:${meta.stagedAt}`;
    if (this.slotFpCache.has(cacheKey)) {
      return this.slotFpCache.get(cacheKey);
    }
    const computed = computeSlotKeeperFingerprint(slotDir(this.slotsDir, slot), this.profile.fingerprintCompanions);
    this.slotFpCache.set(cacheKey, computed);
    return computed;
  }

  /**
   * Attempt to adopt an already-serving daemon child handed off across `keeper-reload` (`execve`).
   * On success, clears `adopt` from `keeper.json` and installs the child directly into `steady`.
   * On any failure, clears `adopt` (leaving `activePid` intact for `reapRecordedOrphans`) and returns false.
   */
  private async tryAdoptRunningChild(adopt: KeeperAdopt): Promise<boolean> {
    let socket: Socket | null = null;
    const cleanupOnFailure = () => {
      if (socket && !socket.destroyed) socket.destroy();
      delete this.keeperState.adopt;
      this.persistKeeperState();
      try {
        unlinkSync(adopt.socketPath);
      } catch {
        // Best-effort cleanup of stale adopt socket.
      }
    };

    try {
      if (this.stopping || this.keeperState.pending) {
        cleanupOnFailure();
        return false;
      }
      const remainingMs = adopt.expiresAt - Date.now();
      if (remainingMs <= 0) {
        cleanupOnFailure();
        return false;
      }
      const expectedAdoptSock = resolve(keeperAdoptSocketPath(this.slotsDir));
      if (resolve(adopt.socketPath) !== expectedAdoptSock) {
        cleanupOnFailure();
        return false;
      }
      const currentSlot = readCurrentSlot(this.slotsDir);
      const meta = currentSlot ? readSlotMeta(this.slotsDir, currentSlot) : null;
      if (currentSlot !== adopt.slot || !meta || meta.version !== adopt.version) {
        cleanupOnFailure();
        return false;
      }
      assertSocketPathFits(expectedAdoptSock);

      const handshakeTimeoutMs = Math.min(5_000, Math.max(500, remainingMs));
      socket = await connectUnixSocket(expectedAdoptSock, handshakeTimeoutMs);

      const gen = ++this.gen;
      const child = this.attachHealthObserver(
        ManagedChild.fromAdopted(
          adopt.slot,
          meta.version,
          gen,
          adopt.pid,
          adopt.at,
          socket,
          this.profile.isExpectedProcess,
        ),
      );
      if (!child.send({ t: 'keeper.adopt', token: adopt.token, gen })) {
        throw new Error('failed to send keeper.adopt frame');
      }
      const serving = await child.waitForMessage(
        (m): m is DaemonServingMsg => m.t === 'serving' && m.gen === gen,
        handshakeTimeoutMs,
      );
      if (serving.pid !== adopt.pid) {
        throw new Error(`adopted pid mismatch (expected ${adopt.pid}, got ${serving.pid})`);
      }
      child.startedAt = serving.startedAt;
      if (serving.channels.some((c) => c.state === 'failed')) {
        throw new Error('adopted daemon reported failed channels');
      }

      const health = await this.probeHealth(child);
      const healthCheck = this.isProbeHealthy(health);
      if (!healthCheck.ok) {
        throw new Error(`adopted daemon health probe failed: ${healthCheck.reason}`);
      }
      if (this.stopping) {
        cleanupOnFailure();
        return false;
      }

      delete this.keeperState.adopt;
      this.installSteadyChild(adopt.slot, meta, child, serving, health);
      return true;
    } catch {
      cleanupOnFailure();
      return false;
    }
  }

  private setState(next: SlotState): void {
    const prev = this.state;
    this.state = next;
    if (prev !== next) this.noteStep(`state ${prev} -> ${next}${this.activeSlot ? ` (active slot ${this.activeSlot})` : ''}`);
    this.syncStatusToDaemon();
  }

  private syncStatusToDaemon(): void {
    const status = this.getStatus();
    this.opts.onStatusChange?.(status);
    if (this.activeChild && !this.activeChild.exited) {
      this.activeChild.send({ t: 'slots.sync', status });
    }
  }

  private persistKeeperState(): void {
    if (!this.ownsSlotsDir()) return;
    writeKeeperState(this.slotsDir, this.keeperState);
  }

  /**
   * False once the slots dir or `keeper.sock` is no longer this keeper's (checked now, not only on the
   * watch's next tick): writing `keeper.json` then would recreate an abandoned slots dir. The keeper
   * then stops, if the watch has not stopped it yet.
   */
  private ownsSlotsDir(): boolean {
    if (this.ownerGoneReason !== undefined) return false;
    const why = this.server.ownershipGone();
    if (why === undefined) return true;
    // Not from inside the caller's state change: stop on the next turn, as the watch would.
    setImmediate(() => void this.ownerGone(why));
    return false;
  }

  private clearBootingState(): void {
    this.bootingChild = null;
    this.bootingSlot = null;
    this.startup = null;
  }

  private makeStartingProgressEmitter(
    ctx: KeeperCommandContext,
    prefix: string,
  ): (p: StartupProgress) => void {
    let lastEmitAt = 0;
    let lastStage: StartupStage | null = null;
    return (p: StartupProgress) => {
      const now = Date.now();
      if (p.stage === lastStage && now - lastEmitAt < 500) return;
      lastStage = p.stage;
      lastEmitAt = now;
      ctx.emit({
        event: 'starting',
        state: this.state,
        message: `${prefix}: ${formatStartupProgressMessage(p)}`,
      });
    };
  }

  private async waitForServingWithProgress(
    child: ManagedChild,
    slot: SlotId,
    opts?: { onProgress?: (p: StartupProgress) => void; fixedDeadline?: boolean },
  ): Promise<DaemonServingMsg> {
    const startAt = Date.now();
    this.bootingSlot = slot;
    this.bootingChild = child;
    this.startup = {
      stage: 'starting',
      startedAt: startAt,
      updatedAt: startAt,
    };
    this.syncStatusToDaemon();

    let sawStarting = false;
    let prevStage: StartupStage | null = null;
    let maxBytesDone = -1;
    let maxRecords = -1;
    let maxSegmentsDone = -1;
    let lastStatusNotifyAt = 0;

    try {
      return await child.waitForMessageWithProgress({
        predicate: (m): m is DaemonServingMsg => m.t === 'serving' && m.gen === child.gen,
        inactivityMs: this.config.readyTimeoutMs,
        timeoutError: () => new StartupProgressTimeout(this.config.readyTimeoutMs, child),
        onMessage: (msg, resetTimer) => {
          if (msg.t !== 'starting' || msg.gen !== child.gen) return;
          const m = msg as DaemonStartupMsg;
          const bytesDone = m.bytesDone ?? -1;
          const records = m.records ?? -1;
          const segmentsDone = m.segmentsDone ?? -1;
          const stageChanged = !sawStarting || m.stage !== prevStage;
          if (stageChanged) {
            maxBytesDone = -1;
            maxRecords = -1;
            maxSegmentsDone = -1;
          }
          const counterAdvanced =
            bytesDone > maxBytesDone || records > maxRecords || segmentsDone > maxSegmentsDone;
          if (!stageChanged && !counterAdvanced) return;

          sawStarting = true;
          prevStage = m.stage;
          if (bytesDone > maxBytesDone) maxBytesDone = bytesDone;
          if (records > maxRecords) maxRecords = records;
          if (segmentsDone > maxSegmentsDone) maxSegmentsDone = segmentsDone;

          if (!opts?.fixedDeadline) resetTimer();
          const nowMsg = Date.now();
          this.startup = {
            stage: m.stage,
            startedAt: startAt,
            updatedAt: nowMsg,
            ...(m.bytesDone !== undefined ? { bytesDone: m.bytesDone } : {}),
            ...(m.bytesTotal !== undefined ? { bytesTotal: m.bytesTotal } : {}),
            ...(m.records !== undefined ? { records: m.records } : {}),
            ...(m.segmentsDone !== undefined ? { segmentsDone: m.segmentsDone } : {}),
            ...(m.segmentsTotal !== undefined ? { segmentsTotal: m.segmentsTotal } : {}),
            ...(m.message !== undefined ? { message: m.message } : {}),
          };
          if (stageChanged || nowMsg - lastStatusNotifyAt >= 200) {
            lastStatusNotifyAt = nowMsg;
            this.syncStatusToDaemon();
          }
          opts?.onProgress?.({ ...this.startup });
        },
      });
    } finally {
      if (this.bootingChild === child) {
        this.startup = null;
      }
    }
  }

  private enterDegraded(reason: string, backupPath?: string): void {
    this.stopSteadyHealthLoop();
    this.clearBootingState();
    this.steadyUnhealthySince = null;
    this.steadyUnresponsiveSince = null;
    this.lastHealth = null;
    this.lastConfigFollow = undefined;
    this.activeSlot = null;
    this.activeMeta = null;
    this.activeChild = null;
    this.probation = null;
    this.degradedReason = reason;
    if (backupPath) this.backupPath = backupPath;
    this.keeperState.active = null;
    delete this.keeperState.activePid;
    this.persistKeeperState();
    this.setState('degraded');
  }

  // ---- Spawning & strict 'exit' fence -------------------------------------

  private spawnSlotChild(slot: SlotId, meta: SlotMetadata, prewarm: boolean): ManagedChild {
    const dir = resolve(slotDir(this.slotsDir, slot));
    const { command, prefixArgs } = buildEntryInvocation(dir, meta.entry);
    const gen = ++this.gen;

    const childArgs = this.profile.serveArgs({
      configPath: this.opts.configPath,
      envFile: this.opts.envFile,
      tokenFile: this.opts.tokenFile,
      stateDir: this.opts.stateDir,
      daemonArgs: this.opts.daemonArgs,
    });
    const args: string[] = [...prefixArgs, ...childArgs];

    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ...this.opts.env,
      AIO_KEEPER_CONTROL: '1',
      AIO_SLOT: slot,
      AIO_SLOTS_DIR: this.slotsDir,
      AIO_SLOT_DIR: dir,
      AIO_SLOT_VERSION: meta.version,
      AIO_KEEPER_GEN: String(gen),
      AIO_PREWARM: prewarm ? '1' : '0',
    };

    const stdio = this.opts.childStdio ?? ['ignore', 'inherit', 'inherit', 'ipc'];
    const proc = spawn(command, args, {
      cwd: dir,
      env,
      detached: true,
      stdio,
    });

    return this.attachHealthObserver(ManagedChild.fromSpawned(slot, meta.version, gen, proc));
  }

  private watchRescueExit(child: ManagedChild): void {
    const onTimeout = this.opts.onRescueExitTimeout;
    if (!onTimeout || this.state !== 'rescuing' || child.exited) return;
    const timer = setTimeout(() => {
      if (!child.exited) onTimeout(child.pid);
    }, this.config.orphanSigkillWaitMs);
    void child.exitPromise.then(() => clearTimeout(timer));
  }

  private attachHealthObserver(child: ManagedChild): ManagedChild {
    child.onHealthy = (msg, at) => this.handleIncomingHealthy(child, msg, at);
    child.onConfigStatus = (msg) => {
      if (this.stopping || this.activeChild !== child) return;
      if (!this.lastConfigFollow || msg.configFollow.at >= this.lastConfigFollow.at) {
        this.lastConfigFollow = msg.configFollow;
        this.syncStatusToDaemon();
      }
    };
    return child;
  }

  /**
   * Drain a running child and strictly await its `'exit'` event before returning.
   * Escalates `process.kill(-pid, 'SIGKILL')` if:
   * - `released.clean === false`, OR
   * - child does not exit within `postReleasedExitMs` (`1s`) after `released`, OR
   * - overall `drainTimeoutMs` elapses.
   */
  private async drainAndAwaitExit(
    child: ManagedChild,
    reason: KeeperDrainReason,
    drainTimeoutMs: number,
  ): Promise<{ released: DaemonReleasedMsg | null; forcedKill: boolean }> {
    this.expectedExitGens.add(child.gen);
    if (child.exited) {
      return { released: child.released, forcedKill: false };
    }

    let forcedKill = false;
    let releasedMsg: DaemonReleasedMsg | null = child.released;
    let postReleaseTimer: NodeJS.Timeout | null = null;

    const killNow = () => {
      if (child.exited) return;
      if (!forcedKill && reason === 'rollback') this.watchRescueExit(child);
      forcedKill = true;
      child.killGroup('SIGKILL');
    };

    const overallTimer = setTimeout(killNow, drainTimeoutMs);

    const onReleased = (msg: DaemonReleasedMsg) => {
      releasedMsg = msg;
      if (!msg.clean) {
        killNow();
        return;
      }
      if (!postReleaseTimer && !child.exited) {
        postReleaseTimer = setTimeout(killNow, this.config.postReleasedExitMs);
      }
    };

    // Watch for `released` IPC frame concurrently while awaiting `'exit'`.
    const releasePromise = child
      .waitForMessage((m): m is DaemonReleasedMsg => m.t === 'released', drainTimeoutMs)
      .then((msg) => onReleased(msg))
      .catch(() => {
        // Exit or timeout handled by overallTimer + exitPromise.
      });

    const sent = child.send({ t: 'drain', reason, outboxDrainMs: this.config.outboxDrainMs });
    if (!sent) {
      killNow();
    }

    await child.exitPromise;
    clearTimeout(overallTimer);
    if (postReleaseTimer) clearTimeout(postReleaseTimer);
    await releasePromise;

    // Even when a daemon exits immediately after `released(clean: false)`, non-detached
    // helpers (`provider`, `jsonl-bridge`, `executors.local`) may still be alive in `-child.pid`.
    const finalReleased = releasedMsg ?? child.released;
    if (finalReleased?.clean === false || forcedKill) {
      killProcessGroupForce(child.pid);
    }

    return { released: finalReleased, forcedKill };
  }

  private async probeHealth(
    child: ManagedChild,
    timeoutMs = this.config.healthTimeoutMs,
  ): Promise<DaemonHealthyMsg> {
    const id = nextId('h');
    this.pendingHealthProbes.add(id);
    try {
      const sent = child.send({ t: 'health', id });
      if (!sent) {
        throw new Error('daemon IPC channel disconnected');
      }
      return await child.waitForMessage(
        (m): m is DaemonHealthyMsg => m.t === 'healthy' && m.id === id,
        timeoutMs,
      );
    } finally {
      this.pendingHealthProbes.delete(id);
    }
  }

  private isProbeHealthy(msg: DaemonHealthyMsg): { ok: boolean; immediate?: boolean; reason?: string } {
    if (msg.channelsFailed > 0) {
      return { ok: false, immediate: true, reason: `channelsFailed=${msg.channelsFailed}` };
    }
    if (msg.tenantsFailed > 0) {
      return { ok: false, immediate: true, reason: `tenantsFailed=${msg.tenantsFailed}` };
    }
    if (!msg.sqliteOk) {
      return { ok: false, reason: 'sqlite health check failed' };
    }
    if (!msg.ok) {
      return { ok: false, reason: msg.reason ?? 'daemon reported unhealthy' };
    }
    return { ok: true };
  }

  private recordLastHealth(msg: DaemonHealthyMsg, ok: boolean, at: number): void {
    this.lastHealth = {
      at,
      ok,
      eventLoopLagMs: msg.eventLoopLagMs,
      ...(msg.maxEventLoopDelayMs !== undefined ? { maxEventLoopDelayMs: msg.maxEventLoopDelayMs } : {}),
      ...(msg.replay !== undefined ? { replay: msg.replay } : {}),
    };
    if (msg.configFollow !== undefined && (!this.lastConfigFollow || msg.configFollow.at >= this.lastConfigFollow.at)) {
      this.lastConfigFollow = msg.configFollow;
    }
  }

  private handleIncomingHealthy(child: ManagedChild, msg: DaemonHealthyMsg, at: number): void {
    if (this.stopping || this.activeChild !== child) return;
    // Live replies whose probe ID is still in `pendingHealthProbes` are evaluated when `probeHealth` resolves;
    // late replies to timed-out probes still clear unresponsiveness, update `lastHealth`, and evaluate failures.
    if (this.pendingHealthProbes.has(msg.id)) return;

    if (this.probation && !this.probation.cancelled && this.state === 'probation') {
      const prob = this.probation;
      const res = this.applyProbationHealth(prob, msg, at);
      if (res !== 'ok') {
        prob.cancelled = true;
        prob.wakeSleep?.();
        const failP = this.failProbation(prob, child, res.failReason);
        this.backgroundOp = this.backgroundOp.catch(() => {}).then(() => failP);
      }
      return;
    }

    if (this.state === 'steady') {
      this.applySteadyHealth(child, msg, at);
    }
  }

  private recordConnectedChannelsFromServing(serving: DaemonServingMsg): void {
    this.lastKnownConnectedChannels = new Set(
      serving.channels.filter((c) => c.connected).map((c) => channelKey(c)),
    );
    this.lastKnownHadConnectedChannels = this.lastKnownConnectedChannels.size > 0;
  }

  private recordConnectedChannelsFromHealth(msg: DaemonHealthyMsg): void {
    if (msg.connectedChannelKeys !== undefined) {
      this.lastKnownUsesChannelKeys = true;
      this.lastKnownConnectedChannels = new Set(msg.connectedChannelKeys);
      this.lastKnownHadConnectedChannels = msg.connectedChannelKeys.length > 0;
      return;
    }
    if (msg.channelsTotal > msg.channelsDisconnected) {
      this.lastKnownHadConnectedChannels = true;
    }
  }

  private async refreshPreCutoverChannelState(child: ManagedChild | null): Promise<void> {
    if ((!this.lastKnownUsesChannelKeys && this.lastKnownHadConnectedChannels) || !child || child.exited) return;
    try {
      const quickTimeout = Math.min(1_000, this.config.healthTimeoutMs);
      const msg = await this.probeHealth(child, quickTimeout).catch(() => null);
      if (msg) this.recordConnectedChannelsFromHealth(msg);
    } catch {
      // Best-effort pre-cutover probe.
    }
  }

  private async bootDirectSlot(
    slot: SlotId,
    meta: SlotMetadata,
    onProgress?: (p: StartupProgress) => void,
    mode: 'normal' | 'recover-current' = 'normal',
  ): Promise<{ child: ManagedChild; serving: DaemonServingMsg; health: DaemonHealthyMsg }> {
    const child = this.spawnSlotChild(slot, meta, false);
    const recovering = mode === 'recover-current';
    if (this.opts.recoverCurrentAfterRescueTimeout && this.state === 'rescuing') child.setRescueExitFence(true);
    // Persist child PID immediately so a keeper SIGKILL during startup can reap this child.
    if (child.pid > 0) {
      this.keeperState.activePid = child.pid;
      if (this.keeperState.pending && this.keeperState.pending.slot === slot) {
        this.keeperState.pending.pid = child.pid;
      }
      if (!recovering) this.persistKeeperState();
    }
    try {
      if (recovering) {
        if (child.pid <= 1 || !this.ownsSlotsDir()) throw new Error('cannot establish recovery child ownership');
        this.persistKeeperState();
      }
      const serving = await this.waitForServingWithProgress(child, slot, { onProgress, fixedDeadline: recovering });
      if (serving.channels.some((c) => c.state === 'failed')) {
        throw new Error('one or more channels entered failed state at startup');
      }
      const initialHealthTimeoutMs = Math.max(
        this.config.healthTimeoutMs,
        Math.min(this.config.readyTimeoutMs, 10_000),
      );
      const health = await this.probeHealth(child, initialHealthTimeoutMs);
      const check = this.isProbeHealthy(health);
      if (!check.ok) {
        throw new Error(`initial health probe failed: ${check.reason}`);
      }
      return { child, serving, health };
    } catch (err) {
      this.expectedExitGens.add(child.gen);
      child.killGroup('SIGKILL');
      this.watchRescueExit(child);
      await child.exitPromise;
      killProcessGroupForce(child.pid);
      if (this.keeperState.activePid === child.pid) {
        delete this.keeperState.activePid;
        this.persistKeeperState();
      }
      throw err;
    } finally {
      if (this.bootingChild === child) {
        this.clearBootingState();
      }
    }
  }

  private async bootSteadyWithRetries(slot: SlotId, meta: SlotMetadata): Promise<boolean> {
    const backoffs = this.config.stepBackBackoffMs;
    const maxAttempts = Math.max(1, backoffs.length);
    let lastError = 'unknown error';

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (this.stopping) return false;
      if (attempt > 0) {
        const delay = backoffs[attempt - 1] ?? backoffs[backoffs.length - 1] ?? 1_000;
        await sleep(delay);
        if (this.stopping) return false;
      }
      try {
        const { child, serving, health } = await this.bootDirectSlot(slot, meta);
        if (this.stopping) {
          await this.drainAndAwaitExit(child, 'shutdown', this.config.rollbackDrainTimeoutMs);
          return false;
        }
        this.installSteadyChild(slot, meta, child, serving, health);
        return true;
      } catch (err) {
        if (this.stopping) return false;
        lastError = (err as Error).message;
      }
    }

    this.enterDegraded(
      `slot ${slot} (${meta.version}) failed to start after ${maxAttempts} attempts: ${lastError}`,
      this.backupPath,
    );
    return false;
  }

  private async bootResumedProbation(slot: SlotId, meta: SlotMetadata, pending: KeeperPending): Promise<void> {
    try {
      const { child, serving, health } = await this.bootDirectSlot(slot, meta);
      if (this.stopping) {
        await this.drainAndAwaitExit(child, 'shutdown', this.config.rollbackDrainTimeoutMs);
        return;
      }
      this.clearBootingState();
      this.activeSlot = slot;
      this.activeMeta = meta;
      this.activeChild = child;
      this.degradedReason = undefined;
      this.backupPath = pending.backupPath;
      this.keeperState.active = slot;
      this.keeperState.activePid = child.pid;
      this.keeperState.dbMinReaderVersion = Math.max(
        this.keeperState.dbMinReaderVersion,
        serving.dbMinReaderVersion,
      );
      if (this.keeperState.pending) {
        this.keeperState.pending.pid = child.pid;
      }
      this.persistKeeperState();
      this.recordConnectedChannelsFromServing(serving);
      this.lastConfigFollow = serving.configFollow;
      this.recordConnectedChannelsFromHealth(health);
      this.recordLastHealth(health, true, Date.now());

      const elapsed = Date.now() - pending.at;
      const remainingProbationMs = Math.max(this.config.healthIntervalMs, this.config.probationMs - elapsed);
      this.startProbation({
        slot,
        meta,
        fromSlot: otherSlot(slot),
        fromVersion: pending.from,
        irreversible: pending.irreversible === true,
        backupPath: pending.backupPath,
        fromRescue: false,
        probationMs: remainingProbationMs,
        prevConnectedChannels: new Set(),
        hadConnectedChannels: false,
      });
    } catch (err) {
      if (this.stopping) return;
      recordFailedVersion(this.keeperState, {
        version: meta.version,
        at: Date.now(),
        stage: 'probation',
        reason: `resumed irreversible slot failed to start: ${(err as Error).message}`,
      });
      this.enterDegraded(
        `irreversible slot ${slot} (${meta.version}) failed to boot during resumed probation: ${(err as Error).message}`,
        pending.backupPath,
      );
    }
  }

  private installSteadyChild(
    slot: SlotId,
    meta: SlotMetadata,
    child: ManagedChild,
    serving: DaemonServingMsg,
    health?: DaemonHealthyMsg,
  ): void {
    this.clearBootingState();
    this.activeSlot = slot;
    this.activeMeta = meta;
    this.activeChild = child;
    this.degradedReason = undefined;
    this.steadyUnhealthySince = null;
    this.steadyUnresponsiveSince = null;

    this.keeperState.active = slot;
    this.keeperState.activePid = child.pid;
    this.keeperState.dbMinReaderVersion = Math.max(
      this.keeperState.dbMinReaderVersion,
      serving.dbMinReaderVersion,
    );
    this.keeperState.served[meta.version] = Date.now();
    this.persistKeeperState();

    this.recordConnectedChannelsFromServing(serving);
    this.lastConfigFollow = serving.configFollow;
    if (health) {
      this.recordConnectedChannelsFromHealth(health);
      this.recordLastHealth(health, true, Date.now());
    }
    this.setState('steady');
    this.watchSteadyChildExit(child);
    this.startSteadyHealthLoop();
  }

  // ---- Steady-state monitoring & TS-9 crash-loop rescue -------------------

  private watchSteadyChildExit(child: ManagedChild): void {
    void child.exitPromise.then((info) => {
      if (this.stopping || this.reloading || this.mutatingOp !== null) return;
      if (this.expectedExitGens.has(child.gen)) {
        this.expectedExitGens.delete(child.gen);
        return;
      }
      if (this.activeChild !== child || this.state !== 'steady') return;

      this.backgroundOp = this.backgroundOp.then(() => this.handleSteadyUnexpectedExit(child, info));
    });
  }

  private async handleSteadyUnexpectedExit(child: ManagedChild, info: ExitInfo): Promise<void> {
    if (this.stopping || this.reloading || this.mutatingOp !== null || this.state !== 'steady' || !this.activeSlot || !this.activeMeta) {
      return;
    }
    this.stopSteadyHealthLoop();
    this.activeChild = null;
    delete this.keeperState.activePid;
    this.persistKeeperState();

    const uptimeMs = info.at - child.startedAt;
    if (uptimeMs < this.config.rescueQuickCrashWindowMs) {
      this.consecutiveQuickCrashes++;
    } else {
      // A long-lived process crash resets the consecutive quick-crash streak (§3.2).
      this.consecutiveQuickCrashes = 0;
    }

    let lastFatal: string | undefined = child.fatal?.message;
    while (!this.stopping && this.mutatingOp === null && this.state === 'steady' && this.activeSlot && this.activeMeta) {
      if (this.consecutiveQuickCrashes >= this.config.rescueQuickCrashCount) {
        await this.tryTriggerRescue(
          `active slot ${this.activeSlot} (${this.activeMeta.version}) crashed ${this.consecutiveQuickCrashes} times within ${this.config.rescueQuickCrashWindowMs}ms`,
          lastFatal,
          this.gen === child.gen ? child : null,
        );
        return;
      }

      // Below crash-loop threshold: restart active slot after brief backoff.
      await sleep(this.config.steadyRestartDelayMs);
      if (this.stopping || this.mutatingOp !== null || this.state !== 'steady' || !this.activeSlot || !this.activeMeta) {
        return;
      }

      const targetSlot = this.activeSlot;
      const targetMeta = this.activeMeta;
      try {
        const { child: nextChild, serving, health } = await this.bootDirectSlot(targetSlot, targetMeta);
        // Re-check state & operation lock AFTER async boot to preserve strict zero-overlap!
        if (this.stopping || this.mutatingOp !== null || this.state !== 'steady' || this.activeSlot !== targetSlot) {
          await this.drainAndAwaitExit(nextChild, 'shutdown', this.config.rollbackDrainTimeoutMs);
          return;
        }
        this.installSteadyChild(targetSlot, targetMeta, nextChild, serving, health);
        return;
      } catch (err) {
        // Failed restart itself counts as a quick crash; preserve daemon fatal line if present.
        const fatalLine = extractDaemonFatalLine((err as Error).message);
        if (fatalLine) lastFatal = fatalLine;
        this.consecutiveQuickCrashes++;
      }
    }
  }

  private startSteadyHealthLoop(): void {
    this.stopSteadyHealthLoop();
    this.steadyHealthTimer = setInterval(() => {
      if (this.stopping || this.state !== 'steady' || !this.activeChild || this.activeChild.exited) return;
      const child = this.activeChild;
      void this.runSteadyHealthTick(child);
    }, this.config.steadyHealthIntervalMs);
    this.steadyHealthTimer.unref?.();
  }

  private stopSteadyHealthLoop(): void {
    if (this.steadyHealthTimer) {
      clearInterval(this.steadyHealthTimer);
      this.steadyHealthTimer = null;
    }
    this.clearAutoReloadTimer();
  }

  private applySteadyHealth(child: ManagedChild, msg: DaemonHealthyMsg, at: number): void {
    const res = this.isProbeHealthy(msg);
    this.recordLastHealth(msg, res.ok, at);
    this.steadyUnresponsiveSince = null;
    if (res.ok) {
      this.clearBootingState();
      this.steadyUnhealthySince = null;
      this.recordConnectedChannelsFromHealth(msg);
      if (Date.now() - child.startedAt >= this.config.rescueQuickCrashWindowMs) {
        this.consecutiveQuickCrashes = 0;
      }
      return;
    }
    this.steadyUnhealthySince ??= at;
    this.maybeTriggerSteadyRescue();
  }

  private maybeTriggerSteadyRescue(): void {
    if (
      this.steadyUnhealthySince !== null &&
      Date.now() - this.steadyUnhealthySince >= this.config.rescueTimeoutMs
    ) {
      this.backgroundOp = this.backgroundOp.then(() =>
        this.tryTriggerRescue(
          `active slot unhealthy continuously for >= ${this.config.rescueTimeoutMs}ms`,
        ),
      );
    }
  }

  private async runSteadyHealthTick(child: ManagedChild): Promise<void> {
    if (this.stopping || this.state !== 'steady' || this.activeChild !== child) return;
    const probeStartedAt = Date.now();
    try {
      const msg = await this.probeHealth(child);
      if (this.state !== 'steady' || this.activeChild !== child) return;
      this.applySteadyHealth(child, msg, Date.now());
      return;
    } catch {
      if (this.state !== 'steady' || this.activeChild !== child) return;
      const now = Date.now();
      this.steadyUnhealthySince ??= now;
      this.steadyUnresponsiveSince ??= probeStartedAt;
      this.maybeTriggerSteadyRescue();
    }
  }

  private findRescueCandidate(): { slot: SlotId; meta: SlotMetadata } | null {
    if (!this.activeSlot || !this.activeMeta) return null;
    const targetSlot = otherSlot(this.activeSlot);
    const targetMeta = readSlotMeta(this.slotsDir, targetSlot);
    if (!targetMeta) return null;
    if (targetMeta.version === this.activeMeta.version) return null;
    if ((this.keeperState.served[targetMeta.version] ?? 0) <= 0) return null;
    if (findFailedVersion(this.keeperState, targetMeta.version)) return null;
    if (this.keeperState.dbMinReaderVersion > targetMeta.schemaVersion) return null;

    const edgeKey = `${this.activeMeta.version}>${targetMeta.version}`;
    if (this.spentRescues.has(edgeKey)) return null;

    return { slot: targetSlot, meta: targetMeta };
  }

  private async tryTriggerRescue(reason: string, lastFatalMessage?: string, previous = this.activeChild): Promise<void> {
    if (this.stopping || this.mutatingOp !== null || this.state !== 'steady' || !this.activeSlot || !this.activeMeta) {
      return;
    }
    let recoverable = !!this.opts.recoverCurrentAfterRescueTimeout && !this.keeperState.pending &&
      !this.keeperState.adopt && !this.backupPath && !lastFatalMessage && !this.bootingChild &&
      !this.prewarmChild && !this.probation && this.keeperState.active === this.activeSlot &&
      this.keeperState.activePid === this.activeChild?.pid;
    this.stopSteadyHealthLoop();
    this.clearBootingState();

    const candidate = this.findRescueCandidate();
    if (!candidate) {
      if (this.activeChild && !this.activeChild.exited) {
        if (this.opts.onRescueExitTimeout) this.setState('rescuing');
        await this.drainAndAwaitExit(this.activeChild, 'rollback', this.config.rollbackDrainTimeoutMs);
        this.activeChild = null;
      }
      this.enterDegraded(`${reason}; no schema-compatible proven rescue slot available (or rescue already spent)`);
      return;
    }

    const fromSlot = this.activeSlot;
    const fromMeta = this.activeMeta;
    const fromVersion = this.activeMeta.version;
    const failingFatalMessage = lastFatalMessage ?? this.activeChild?.fatal?.message;
    this.spentRescues.add(`${fromVersion}>${candidate.meta.version}`);
    this.consecutiveQuickCrashes = 0;
    this.clearBootingState();
    this.steadyUnhealthySince = null;
    if (recoverable) previous?.setRescueExitFence(true);
    this.setState('rescuing');

    if (this.activeChild && !this.activeChild.exited) {
      await this.drainAndAwaitExit(this.activeChild, 'rollback', this.config.rollbackDrainTimeoutMs);
      this.activeChild = null;
    }

    const startedAt = Date.now();
    this.keeperState.pending = {
      slot: candidate.slot,
      version: candidate.meta.version,
      from: fromVersion,
      at: startedAt,
    };
    this.persistKeeperState();

    const backoffs = this.config.stepBackBackoffMs;
    const maxAttempts = Math.max(1, backoffs.length);
    let lastErr = 'unknown error';

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (this.stopping) return;
      if (attempt > 0) {
        await sleep(backoffs[attempt - 1] ?? 1_000);
        if (this.stopping) return;
      }
      try {
        const { child, serving, health } = await this.bootDirectSlot(candidate.slot, candidate.meta);
        if (this.stopping) {
          await this.drainAndAwaitExit(child, 'shutdown', this.config.rollbackDrainTimeoutMs);
          return;
        }
        child.setRescueExitFence(false);
        this.activeSlot = candidate.slot;
        this.activeMeta = candidate.meta;
        this.activeChild = child;
        this.keeperState.active = candidate.slot;
        this.keeperState.activePid = child.pid;
        this.keeperState.dbMinReaderVersion = Math.max(
          this.keeperState.dbMinReaderVersion,
          serving.dbMinReaderVersion,
        );
        if (this.keeperState.pending) this.keeperState.pending.pid = child.pid;
        this.keeperState.lastHandover = {
          at: Date.now(),
          from: fromVersion,
          to: candidate.meta.version,
          outcome: 'probation',
          handoverMs: Date.now() - startedAt,
          reason,
        };
        this.persistKeeperState();
        this.recordConnectedChannelsFromServing(serving);
        this.lastConfigFollow = serving.configFollow;
        this.recordConnectedChannelsFromHealth(health);
        this.recordLastHealth(health, true, Date.now());

        this.startProbation({
          slot: candidate.slot,
          meta: candidate.meta,
          fromSlot,
          fromVersion,
          irreversible: false,
          fromRescue: true,
          rescueReason: reason,
          probationMs: this.config.probationMs,
          prevConnectedChannels: new Set(),
          hadConnectedChannels: false,
        });
        return;
      } catch (err) {
        if (this.stopping) return;
        recoverable &&= err instanceof StartupProgressTimeout && err.child.exitInfo?.observed === true &&
          !err.child.fatal && !err.child.serving;
        lastErr = (err as Error).message;
      }
    }

    const degradedMsg = formatBothSlotsFailedReason({
      verb: 'rescue',
      failingSlot: fromSlot,
      failingVersion: fromVersion,
      failingReason: reason,
      failingFatalMessage,
      targetSlot: candidate.slot,
      targetVersion: candidate.meta.version,
      targetError: lastErr,
    });
    delete this.keeperState.pending;
    this.keeperState.lastHandover = {
      at: Date.now(),
      from: fromVersion,
      to: candidate.meta.version,
      outcome: 'degraded',
      handoverMs: Date.now() - startedAt,
      reason: degradedMsg,
    };
    this.enterDegraded(degradedMsg);
    if (recoverable && previous?.exitInfo?.observed && !previous.fatal) {
      this.scheduleCurrentRecovery(fromSlot, fromMeta, candidate.meta);
    }
  }

  private scheduleCurrentRecovery(slot: SlotId, meta: SlotMetadata, standby: SlotMetadata): void {
    if (this.stopping || this.mutatingOp || this.reloading) return;
    const snapshot = JSON.parse(JSON.stringify(this.keeperState)) as KeeperState;
    const generation = this.gen;
    if (snapshot.active !== null || snapshot.activePid !== undefined || snapshot.pending || snapshot.adopt ||
        snapshot.lastHandover?.outcome !== 'degraded') return;
    for (const entry of [meta, standby]) {
      if (!((snapshot.served[entry.version] ?? 0) > 0) || findFailedVersion(snapshot, entry.version) ||
          snapshot.dbMinReaderVersion > entry.schemaVersion) return;
    }
    const unchanged = (child?: ManagedChild) => {
      const expected = child ? { ...snapshot, activePid: child.pid } : snapshot;
      return !this.stopping && !this.reloading && !this.mutatingOp && this.ownsSlotsDir() &&
        this.state === (child ? 'rescuing' : 'degraded') && this.gen === generation + (child ? 1 : 0) &&
        !this.activeChild && !this.prewarmChild && !this.bootingChild && !this.probation && !this.backupPath &&
        this.spentRescues.has(`${meta.version}>${standby.version}`) && readCurrentSlot(this.slotsDir) === slot &&
        isDeepStrictEqual(readSlotMeta(this.slotsDir, slot), meta) &&
        isDeepStrictEqual(readSlotMeta(this.slotsDir, otherSlot(slot)), standby) &&
        isDeepStrictEqual(JSON.parse(JSON.stringify(this.keeperState)), expected) &&
        isDeepStrictEqual(JSON.parse(readFileSync(keeperStatePath(this.slotsDir), 'utf8')), expected);
    };
    this.recoveryTimer = setTimeout(() => {
      this.backgroundOp = this.backgroundOp.then(async () => {
        if (this.stopping || this.mutatingOp || !this.ownsSlotsDir()) return;
        await withSlotsLock(this.slotsDir, () => this.recoverCurrent(slot, meta, unchanged), { waitTimeoutMs: 0 });
      }).catch((error) => this.noteStep(`current recovery skipped: ${(error as Error).message}`));
    }, 30_000);
  }

  private async recoverCurrent(slot: SlotId, meta: SlotMetadata, unchanged: (child?: ManagedChild) => boolean): Promise<void> {
    if (!unchanged()) return;
    const reason = this.degradedReason;
    this.setState('rescuing');
    let recovering: ManagedChild | undefined;
    try {
      const { child, serving, health } = await this.bootDirectSlot(slot, meta, undefined, 'recover-current');
      recovering = child;
      if (child.exited || !unchanged(child)) throw new Error('child exited or keeper state changed');
      child.setRescueExitFence(false);
      this.installSteadyChild(slot, meta, child, serving, health);
    } catch (error) {
      if (recovering && !recovering.exited) {
        await this.drainAndAwaitExit(recovering, 'rollback', this.config.rollbackDrainTimeoutMs);
      }
      if (!this.stopping) this.enterDegraded(`${reason}; current recovery failed: ${(error as Error).message}`);
    }
  }

  // ---- Probation loop & automatic step-back -------------------------------

  private startProbation(params: {
    slot: SlotId;
    meta: SlotMetadata;
    fromSlot: SlotId | null;
    fromVersion: string;
    irreversible: boolean;
    backupPath?: string;
    fromRescue: boolean;
    rescueReason?: string;
    isReload?: boolean;
    supersedes?: string;
    probationMs: number;
    prevConnectedChannels: Set<string>;
    hadConnectedChannels: boolean;
    initialConnectedChannelKeys?: string[];
  }): ActiveProbation {
    const now = Date.now();
    let resolveDone!: (outcome: 'confirmed' | 'stepped_back' | 'degraded' | 'cancelled' | 'superseded') => void;
    const donePromise = new Promise<'confirmed' | 'stepped_back' | 'degraded' | 'cancelled' | 'superseded'>((r) => {
      resolveDone = r;
    });

    // Check if any previously connected channel is already disconnected at `serving` / initial `health`.
    let initialDisconnectSince: number | null = null;
    if (params.prevConnectedChannels.size > 0) {
      if (params.initialConnectedChannelKeys !== undefined) {
        const currentKeys = new Set(params.initialConnectedChannelKeys);
        for (const key of params.prevConnectedChannels) {
          if (!currentKeys.has(key)) {
            initialDisconnectSince = now;
            break;
          }
        }
      } else {
        const servingChannels = this.activeChild?.serving?.channels ?? [];
        const currentMap = new Map(servingChannels.map((c) => [channelKey(c), c]));
        for (const key of params.prevConnectedChannels) {
          const ch = currentMap.get(key);
          if (!ch || !ch.connected) {
            initialDisconnectSince = now;
            break;
          }
        }
      }
    }

    const prob: ActiveProbation = {
      slot: params.slot,
      version: params.meta.version,
      fromSlot: params.fromSlot,
      fromVersion: params.fromVersion,
      irreversible: params.irreversible,
      backupPath: params.backupPath,
      fromRescue: params.fromRescue,
      rescueReason: params.rescueReason,
      ...(params.isReload ? { isReload: true } : {}),
      ...(params.supersedes ? { supersedes: params.supersedes } : {}),
      startedAt: now,
      endsAt: now + Math.max(0, params.probationMs),
      healthyProbes: 1,
      consecutiveMisses: 0,
      prevConnectedChannels: params.prevConnectedChannels,
      hadConnectedChannels: params.hadConnectedChannels,
      disconnectSince: initialDisconnectSince,
      unresponsiveSince: null,
      lastHealthyAt: null,
      cancelled: false,
      donePromise,
      resolveDone,
    };

    this.clearBootingState();
    this.steadyUnhealthySince = null;
    this.steadyUnresponsiveSince = null;
    this.probation = prob;
    this.setState('probation');

    const child = this.activeChild!;
    void this.runProbationLoop(prob, child);
    return prob;
  }

  private applyProbationHealth(
    prob: ActiveProbation,
    msg: DaemonHealthyMsg,
    at: number,
  ): 'ok' | { failReason: string } {
    const health = this.isProbeHealthy(msg);
    this.recordLastHealth(msg, health.ok, at);
    const wasUnresponsive = prob.unresponsiveSince !== null;
    prob.unresponsiveSince = null;
    prob.lastHealthyAt = Math.max(prob.lastHealthyAt ?? 0, at);

    if (!health.ok) {
      if (health.immediate) {
        return { failReason: health.reason ?? 'immediate health failure' };
      }
      prob.consecutiveMisses++;
      this.syncStatusToDaemon();
      if (prob.consecutiveMisses >= this.config.healthMisses) {
        return { failReason: `health probe failed ${prob.consecutiveMisses}x: ${health.reason ?? 'unhealthy'}` };
      }
      return 'ok';
    }

    // Check channel disconnect regression (`channelGraceMs`).
    let hasDisconnectRegression = false;
    let disconnectDetail = '';
    if (msg.connectedChannelKeys !== undefined) {
      if (prob.prevConnectedChannels.size > 0) {
        const currentKeys = new Set(msg.connectedChannelKeys);
        const missing = [...prob.prevConnectedChannels].filter((k) => !currentKeys.has(k));
        if (missing.length > 0) {
          hasDisconnectRegression = true;
          disconnectDetail = `missing=${missing.join(',')}`;
        }
      }
    } else {
      hasDisconnectRegression =
        msg.channelsDisconnected > 0 && (prob.hadConnectedChannels || prob.prevConnectedChannels.size > 0);
      if (hasDisconnectRegression) {
        disconnectDetail = `disconnected=${msg.channelsDisconnected}`;
      }
    }

    if (hasDisconnectRegression) {
      prob.disconnectSince ??= at;
      if (at - prob.disconnectSince > this.config.channelGraceMs) {
        return { failReason: `channel disconnected > ${this.config.channelGraceMs}ms (${disconnectDetail})` };
      }
    } else {
      prob.disconnectSince = null;
      this.recordConnectedChannelsFromHealth(msg);
    }

    prob.consecutiveMisses = 0;
    prob.healthyProbes++;
    if (wasUnresponsive) {
      this.syncStatusToDaemon();
    }
    return 'ok';
  }

  private async runProbationLoop(prob: ActiveProbation, child: ManagedChild): Promise<void> {
    let exitTriggered = false;
    const exitWatcher = child.exitPromise.then((info) => {
      if (prob.cancelled || this.probation !== prob) return;
      exitTriggered = true;
      return info;
    });

    while (!prob.cancelled && !this.stopping && this.probation === prob) {
      const remaining = prob.endsAt - Date.now();
      if (remaining <= 0) {
        if (prob.disconnectSince !== null) {
          const elapsedDisc = Date.now() - prob.disconnectSince;
          if (elapsedDisc > this.config.channelGraceMs) {
            await this.failProbation(prob, child, `channel disconnected > ${this.config.channelGraceMs}ms`);
            return;
          }
          // Do not confirm probation while a previously-connected channel is actively disconnected;
          // keep polling until it reconnects or exceeds `channelGraceMs`.
        } else if (prob.unresponsiveSince !== null) {
          const elapsedUnresp = Date.now() - prob.unresponsiveSince;
          if (elapsedUnresp >= this.config.healthUnresponsiveMs) {
            await this.failProbation(
              prob,
              child,
              `daemon unresponsive to health probes for >= ${this.config.healthUnresponsiveMs}ms`,
            );
            return;
          }
          // Do not confirm probation while daemon is unresponsive; wait for late/next reply or timeout.
        } else if (prob.consecutiveMisses === 0) {
          await this.confirmProbation(prob, child);
          return;
        }
      }

      let waitMs = this.config.healthIntervalMs;
      if (remaining > 0) {
        waitMs = Math.min(this.config.healthIntervalMs, remaining);
      } else {
        const caps: number[] = [this.config.healthIntervalMs];
        if (prob.disconnectSince !== null) {
          caps.push(Math.max(10, this.config.channelGraceMs - (Date.now() - prob.disconnectSince) + 5));
        }
        if (prob.unresponsiveSince !== null) {
          caps.push(Math.max(10, this.config.healthUnresponsiveMs - (Date.now() - prob.unresponsiveSince) + 5));
        }
        waitMs = Math.min(...caps);
      }

      const sleepCancelable = new Promise<null>((resolveSleep) => {
        const timer = setTimeout(() => {
          prob.wakeSleep = undefined;
          resolveSleep(null);
        }, waitMs);
        prob.wakeSleep = () => {
          clearTimeout(timer);
          prob.wakeSleep = undefined;
          resolveSleep(null);
        };
      });

      const exitedInfo = await Promise.race([
        exitWatcher.then((info) => info ?? null),
        sleepCancelable,
      ]);

      if (prob.cancelled || this.stopping || this.probation !== prob) return;

      if (exitTriggered || child.exited) {
        const detail = child.fatal
          ? `fatal (${child.fatal.stage}): ${child.fatal.message}`
          : `process exited during probation (code=${exitedInfo?.code ?? child.exitInfo?.code ?? 'null'}, signal=${exitedInfo?.signal ?? child.exitInfo?.signal ?? 'null'})`;
        await this.failProbation(prob, child, detail);
        return;
      }

      // Run a probation health probe.
      const probeStartedAt = Date.now();
      try {
        const msg = await this.probeHealth(child);
        if (prob.cancelled || this.stopping || this.probation !== prob) return;

        const res = this.applyProbationHealth(prob, msg, Date.now());
        if (res !== 'ok') {
          await this.failProbation(prob, child, res.failReason);
          return;
        }
      } catch (err) {
        if (prob.cancelled || this.stopping || this.probation !== prob) return;
        if (child.exited) {
          await this.failProbation(prob, child, `process exited during health probe: ${(err as Error).message}`);
          return;
        }
        const hadUnresponsive = prob.unresponsiveSince !== null;
        prob.unresponsiveSince ??= Math.max(probeStartedAt, prob.lastHealthyAt ?? 0);
        if (!hadUnresponsive) {
          this.syncStatusToDaemon();
        }
        if (Date.now() - prob.unresponsiveSince >= this.config.healthUnresponsiveMs) {
          await this.failProbation(
            prob,
            child,
            `daemon unresponsive to health probes for >= ${this.config.healthUnresponsiveMs}ms (${(err as Error).message})`,
          );
          return;
        }
      }
    }
  }

  private async confirmProbation(prob: ActiveProbation, child: ManagedChild): Promise<void> {
    if (this.probation !== prob) return;
    const now = Date.now();

    if (readCurrentSlot(this.slotsDir) !== prob.slot) {
      setCurrentSlot(this.slotsDir, prob.slot);
    }

    this.keeperState.active = prob.slot;
    this.keeperState.activePid = child.pid;
    this.keeperState.served[prob.version] = now;
    clearFailedVersionsUpTo(this.keeperState, prob.version);

    if (prob.fromRescue && prob.fromVersion && prob.fromVersion !== 'none') {
      recordFailedVersion(this.keeperState, {
        version: prob.fromVersion,
        at: now,
        stage: 'rescue',
        reason: prob.rescueReason ?? 'abandoned after crash-loop rescue',
      });
    }

    delete this.keeperState.pending;
    if (this.keeperState.lastHandover) {
      this.keeperState.lastHandover = {
        ...this.keeperState.lastHandover,
        outcome: prob.fromRescue ? 'rescued' : 'confirmed',
      };
    }
    this.persistKeeperState();

    this.probation = null;
    this.backupPath = undefined;
    this.degradedReason = undefined;
    this.consecutiveQuickCrashes = 0;
    this.clearBootingState();
    this.steadyUnhealthySince = null;
    this.setState('steady');
    this.watchSteadyChildExit(child);
    this.startSteadyHealthLoop();
    prob.resolveDone('confirmed');

    if (this.profile.autoReloadKeeperAfterProbation && !this.stopping && !this.reloading) {
      const execveFn = this.opts.execve ?? (process as unknown as { execve?: ExecveFn }).execve;
      if (typeof execveFn === 'function' && this.getStatus().keeperRestartNeeded) {
        this.clearAutoReloadTimer();
        this.autoReloadTimer = setTimeout(() => {
          this.autoReloadTimer = null;
          void this.triggerAutoKeeperReload();
        }, 50);
        this.autoReloadTimer.unref?.();
      }
    }
  }

  private async triggerAutoKeeperReload(): Promise<void> {
    if (this.stopping || this.reloading || this.state !== 'steady' || this.mutatingOp !== null) {
      return;
    }
    this.mutatingOp = 'keeper-reload';
    let reloadSocketClosed = false;
    try {
      await this.backgroundOp.catch(() => {});
      if (this.stopping || this.reloading || this.state !== 'steady') return;
      if (!this.getStatus().keeperRestartNeeded) return;
      await this.handleKeeperReload({
        emit: () => {},
        flushAndCloseForReload: async () => {
          reloadSocketClosed = true;
          await this.server.close({ drainMs: 500 });
        },
      });
    } catch (err) {
      this.reloading = false;
      if (reloadSocketClosed && !this.stopping) {
        const reason = `automatic keeper-reload failed: ${err instanceof Error ? err.message : String(err)}`;
        this.enterDegraded(reason);
        await this.server.listen().catch(() => {});
      }
    } finally {
      if (this.mutatingOp === 'keeper-reload') {
        this.mutatingOp = null;
      }
    }
  }

  /**
   * End `prob` as superseded: an update to a newer release (`by`) was asked for while it ran, and is taken at once (a
   * release does not wait for a probation). Not failed: nothing is quarantined. The version on probation becomes the
   * active, steady one the update hands over from, and the one it steps back to: the newer release is staged into the
   * other slot, the one before's, so `slots/current` names the version on probation from now on.
   */
  private supersedeProbation(prob: ActiveProbation, by: string): void {
    const child = this.activeChild;
    const now = Date.now();
    prob.cancelled = true;
    prob.cancelReason = 'superseded';
    prob.wakeSleep?.();
    this.probation = null;

    if (readCurrentSlot(this.slotsDir) !== prob.slot) {
      setCurrentSlot(this.slotsDir, prob.slot);
    }
    this.keeperState.active = prob.slot;
    if (child && child.pid > 0) this.keeperState.activePid = child.pid;
    delete this.keeperState.pending;
    this.keeperState.superseded = {
      version: prob.version,
      fromVersion: prob.fromVersion,
      by,
      startedAt: prob.startedAt,
      at: now,
    };
    if (this.keeperState.lastHandover) {
      this.keeperState.lastHandover = { ...this.keeperState.lastHandover, outcome: 'superseded' };
    }
    this.persistKeeperState();

    this.clearBootingState();
    this.steadyUnhealthySince = null;
    this.setState('steady');
    if (child && !child.exited) {
      this.watchSteadyChildExit(child);
      this.startSteadyHealthLoop();
    }
    prob.resolveDone('superseded');
  }

  private async failProbation(prob: ActiveProbation, child: ManagedChild, reason: string): Promise<void> {
    if (this.probation !== prob) return;
    this.probation = null;
    const outcome = await this.performStepBack({
      failingChild: child,
      failingSlot: prob.slot,
      failingVersion: prob.version,
      targetSlot: prob.fromSlot ?? otherSlot(prob.slot),
      irreversible: prob.irreversible,
      backupPath: prob.backupPath,
      stage: 'probation',
      reason,
      ...(prob.isReload ? { skipQuarantine: true } : {}),
    });
    prob.resolveDone(outcome);
  }

  private async performStepBack(params: {
    failingChild: ManagedChild | null;
    failingSlot: SlotId;
    failingVersion: string;
    targetSlot: SlotId;
    irreversible: boolean;
    backupPath?: string;
    stage: string;
    reason: string;
    skipQuarantine?: boolean;
  }): Promise<'stepped_back' | 'degraded'> {
    this.stopSteadyHealthLoop();
    this.clearBootingState();
    this.clearBootingState();
    this.steadyUnhealthySince = null;
    this.steadyUnresponsiveSince = null;
    this.setState('stepping_back');
    const startedAt = Date.now();

    const targetMeta = readSlotMeta(this.slotsDir, params.targetSlot);
    const gate = checkStepBackCompatibility({
      dbMinReaderVersion: this.keeperState.dbMinReaderVersion,
      targetSlot: params.targetSlot,
      targetMeta,
      irreversible: params.irreversible,
    });

    // Always stop failing child cleanly before anything else (zero overlap).
    if (params.failingChild && !params.failingChild.exited) {
      await this.drainAndAwaitExit(params.failingChild, 'rollback', this.config.rollbackDrainTimeoutMs);
    }
    if (this.activeChild === params.failingChild) {
      this.activeChild = null;
    }

    // Quarantine failed version in `keeper.json` (skipped on config reload of the active version).
    if (!params.skipQuarantine) {
      recordFailedVersion(this.keeperState, {
        version: params.failingVersion,
        at: Date.now(),
        stage: params.stage,
        reason: params.reason,
      });
    }
    delete this.keeperState.pending;
    delete this.keeperState.activePid;

    if (!gate.ok || !targetMeta) {
      const hint = params.backupPath
        ? `run: ${this.hintCmd} restore-backup ${params.backupPath} --to-slot ${params.targetSlot}`
        : `push a fixed build via: ${this.hintCmd} update <source>`;
      const degradedMsg = `${params.reason}; step-back refused (${gate.ok ? 'missing metadata' : gate.reason}); ${hint}`;
      this.keeperState.lastHandover = {
        at: Date.now(),
        from: params.failingVersion,
        to: targetMeta?.version ?? 'none',
        outcome: 'degraded',
        handoverMs: Date.now() - startedAt,
        reason: degradedMsg,
      };
      this.enterDegraded(degradedMsg, params.backupPath);
      return 'degraded';
    }

    // Keep `slots/current` pointing to the previous proven slot.
    if (readCurrentSlot(this.slotsDir) !== params.targetSlot) {
      setCurrentSlot(this.slotsDir, params.targetSlot);
    }
    this.keeperState.active = params.targetSlot;
    this.persistKeeperState();

    // Restore previous slot with bounded retries (`1s -> 2s -> 5s`, max 3 attempts).
    const backoffs = this.config.stepBackBackoffMs;
    const maxAttempts = Math.max(1, backoffs.length);
    let lastErr = 'unknown error';

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (this.stopping) return 'degraded';
      if (attempt > 0) {
        const delay = backoffs[attempt - 1] ?? backoffs[backoffs.length - 1] ?? 1_000;
        await sleep(delay);
        if (this.stopping) return 'degraded';
      }
      try {
        const { child, serving, health } = await this.bootDirectSlot(params.targetSlot, targetMeta);
        if (this.stopping) {
          await this.drainAndAwaitExit(child, 'shutdown', this.config.rollbackDrainTimeoutMs);
          return 'degraded';
        }
        this.keeperState.lastHandover = {
          at: Date.now(),
          from: params.failingVersion,
          to: targetMeta.version,
          outcome: 'stepped_back',
          handoverMs: Date.now() - startedAt,
          reason: params.reason,
        };
        this.installSteadyChild(params.targetSlot, targetMeta, child, serving, health);
        return 'stepped_back';
      } catch (err) {
        if (this.stopping) return 'degraded';
        lastErr = (err as Error).message;
      }
    }

    const degradedMsg = formatBothSlotsFailedReason({
      verb: 'step-back',
      failingSlot: params.failingSlot,
      failingVersion: params.failingVersion,
      failingReason: params.reason,
      failingFatalMessage: params.failingChild?.fatal?.message,
      targetSlot: params.targetSlot,
      targetVersion: targetMeta.version,
      targetError: lastErr,
      attempts: maxAttempts,
    });
    this.keeperState.lastHandover = {
      at: Date.now(),
      from: params.failingVersion,
      to: targetMeta.version,
      outcome: 'degraded',
      handoverMs: Date.now() - startedAt,
      reason: degradedMsg,
    };
    this.enterDegraded(degradedMsg, params.backupPath);
    return 'degraded';
  }

  // ---- Control command dispatch -------------------------------------------

  private async handleControl(
    req: KeeperControlRequest,
    ctx: KeeperCommandContext,
  ): Promise<Omit<KeeperControlResponse, 't' | 'id'> | void> {
    if (req.cmd === 'status') {
      return { ok: true, exitCode: 0, status: this.getStatus() };
    }

    // Serialize all state-mutating control commands synchronously before any `await`.
    if (this.mutatingOp !== null) {
      return {
        ok: false,
        code: req.cmd === 'update' || req.cmd === 'reload' ? 'handover_in_progress' : 'busy',
        error: `operation "${this.mutatingOp}" is already in progress`,
        exitCode: 75,
        hint: `wait for it or inspect with: ${this.hintCmd} status --json`,
        status: this.getStatus(),
      };
    }

    let released = false;
    clearTimeout(this.recoveryTimer);
    this.mutatingOp = req.cmd;
    const source = (req as { source?: unknown }).source;
    this.noteStep(`${req.cmd} asked${typeof source === 'string' ? ` (${source})` : ''}`);
    const callerCtx = ctx;
    ctx = {
      ...callerCtx,
      emit: (progress) => {
        this.noteStep(progress.message ?? progress.event, `emit:${progress.event}`);
        callerCtx.emit(progress);
      },
    };
    const releaseOp = () => {
      if (released) return;
      released = true;
      if (this.mutatingOp === req.cmd) this.mutatingOp = null;
    };

    try {
      // Wait for any in-flight background crash-recovery/rescue step to settle before mutating state.
      await this.backgroundOp.catch(() => {});

      switch (req.cmd) {
        case 'update':
          return await this.handleUpdate(req, ctx, releaseOp);
        case 'stage':
          return await this.handleStage(req, ctx);
        case 'reload':
          return await this.handleReload(req, ctx, releaseOp);
        case 'rollback':
          return await this.handleRollback(req, ctx, releaseOp);
        case 'keeper-reload':
          return await this.handleKeeperReload(ctx);
        case 'restore-backup':
          return await this.handleRestoreBackup(req, ctx);
      }
    } finally {
      releaseOp();
    }
  }

  /**
   * Stage a release into the spare slot and switch nothing (EU-7). The slot is marked `prestaged` until an
   * `update` with the same `sha256` resumes it, so a `rollback` never "returns" to a release that never ran.
   */
  private async handleStage(
    req: Extract<KeeperControlRequest, { cmd: 'stage' }>,
    ctx: KeeperCommandContext,
  ): Promise<Omit<KeeperControlResponse, 't' | 'id'>> {
    if (this.state !== 'steady' || !this.activeSlot || !this.activeMeta) {
      return {
        ok: false,
        code: 'not_steady',
        error: `staging needs a steady keeper with an active slot (state ${this.state})`,
        exitCode: 75,
        status: this.getStatus(),
      };
    }
    const targetSlot = otherSlot(this.activeSlot);
    try {
      const meta = await withSlotsLock(
        this.slotsDir,
        async () => {
          ctx.emit({ event: 'staging', state: this.state, message: `staging ${req.source} into slot ${targetSlot} (no switch)` });
          const staged = await stageSlot(this.slotsDir, targetSlot, req.source, {
            sha256: req.sha256,
            runCommand: this.opts.runCommand,
            fetch: this.opts.fetch,
            profile: this.profile,
          });
          const marked: SlotMetadata = { ...staged, prestaged: true };
          writeSlotMeta(this.slotsDir, targetSlot, marked);
          return marked;
        },
        { staleAfterMs: this.config.lockStaleMs },
      );
      return {
        ok: true,
        exitCode: 0,
        status: this.getStatus(),
        data: { slot: targetSlot, version: meta.version },
      };
    } catch (err) {
      if (err instanceof SlotsLockError) {
        return { ok: false, code: 'busy', error: err.message, exitCode: 75, status: this.getStatus() };
      }
      const stageErr = err instanceof StageError ? err : null;
      return {
        ok: false,
        code: stageErr?.code ?? 'stage_failed',
        error: (err as Error).message,
        exitCode: stageErr?.exitCode ?? 2,
        status: this.getStatus(),
      };
    }
  }

  private async handleReload(
    req: Extract<KeeperControlRequest, { cmd: 'reload' }>,
    ctx: KeeperCommandContext,
    releaseOp: () => void,
  ): Promise<Omit<KeeperControlResponse, 't' | 'id'>> {
    return this.executeHandover(
      {
        mode: 'reload',
        probationMs: req.probationMs,
        skipPreflight: req.skipPreflight,
        preflightTimeoutMs: req.preflightTimeoutMs,
        maxSnapshotBytes: req.maxSnapshotBytes,
        waitProbation: req.waitProbation,
      },
      ctx,
      releaseOp,
    );
  }

  private async handleUpdate(
    req: Extract<KeeperControlRequest, { cmd: 'update' }>,
    ctx: KeeperCommandContext,
    releaseOp: () => void,
  ): Promise<Omit<KeeperControlResponse, 't' | 'id'>> {
    return this.executeHandover(
      {
        mode: 'update',
        source: req.source,
        sha256: req.sha256,
        link: req.link,
        retry: req.retry,
        force: req.force,
        allowIrreversibleMigration: req.allowIrreversibleMigration,
        probationMs: req.probationMs,
        skipPreflight: req.skipPreflight,
        preflightTimeoutMs: req.preflightTimeoutMs,
        maxSnapshotBytes: req.maxSnapshotBytes,
        waitProbation: req.waitProbation,
      },
      ctx,
      releaseOp,
    );
  }

  private async executeHandover(
    req:
      | {
          mode: 'update';
          source: string;
          sha256?: string;
          link?: boolean;
          retry?: boolean;
          force?: boolean;
          allowIrreversibleMigration?: boolean;
          probationMs?: number;
          skipPreflight?: boolean;
          preflightTimeoutMs?: number;
          maxSnapshotBytes?: number;
          waitProbation?: boolean;
        }
      | {
          mode: 'reload';
          probationMs?: number;
          skipPreflight?: boolean;
          preflightTimeoutMs?: number;
          maxSnapshotBytes?: number;
          waitProbation?: boolean;
        },
    ctx: KeeperCommandContext,
    releaseOp: () => void,
  ): Promise<Omit<KeeperControlResponse, 't' | 'id'>> {
    // An update asked for on probation supersedes it: a release does not wait for a probation. The same release again
    // on its own probation is already there. Told without staging, so that the slot to step back to stays untouched.
    let superseded: ActiveProbation | null = null;
    if (req.mode === 'update' && this.state === 'probation' && this.probation && this.activeSlot && this.activeMeta) {
      const prob = this.probation;
      const id = await identifySource(req.source, {
        sha256: req.sha256,
        runCommand: this.opts.runCommand,
        fetch: this.opts.fetch,
        profile: this.profile,
      });
      const meta = this.activeMeta;
      if (this.probation === prob && this.state === 'probation' && meta) {
        const same = (id.sha256 !== undefined && id.sha256 === meta.sha256) || (id.version !== undefined && id.version === meta.version);
        if (same && !req.retry && !req.force) {
          return {
            ok: false,
            code: 'same_version',
            error: `version ${meta.version} is already active in slot ${this.activeSlot}, on probation until ${new Date(prob.endsAt).toISOString()}`,
            exitCode: 65,
            hint: `inspect with: ${this.hintCmd} status`,
            status: this.getStatus(),
          };
        }
        ctx.emit({
          event: 'superseding',
          state: this.state,
          message: `ending the probation of slot ${prob.slot} (${prob.version}) as superseded by ${id.version ?? req.source}; it is the slot to step back to`,
        });
        this.supersedeProbation(prob, id.version ?? req.source);
        superseded = prob;
      }
    }

    if (this.state !== 'steady' && this.state !== 'degraded') {
      return {
        ok: false,
        code: 'handover_in_progress',
        error: `a handover is already in state ${this.state}`,
        exitCode: 75,
        hint: `wait for it or inspect with: ${this.hintCmd} status --json`,
        status: this.getStatus(),
      };
    }

    const isReload = req.mode === 'reload';
    const previousState = this.state;
    const prevSlot = this.activeSlot;
    const prevMeta = this.activeMeta;
    const initialPrevChild = this.activeChild;
    const reloadSlot = prevSlot ?? readCurrentSlot(this.slotsDir);
    const reloadMeta = prevMeta ?? (reloadSlot ? readSlotMeta(this.slotsDir, reloadSlot) : null);
    if (isReload && (!reloadSlot || !reloadMeta)) {
      return {
        ok: false,
        code: 'no_active_slot',
        error: 'no active slot is staged to reload',
        exitCode: 65,
        status: this.getStatus(),
      };
    }
    const targetSlot: SlotId = isReload
      ? reloadSlot!
      : prevSlot
        ? otherSlot(prevSlot)
        : readCurrentSlot(this.slotsDir) === 'a'
          ? 'b'
          : 'a';

    let pendingProbation: ActiveProbation | null = null;
    let lockResult: Omit<KeeperControlResponse, 't' | 'id'>;
    try {
      lockResult = await withSlotsLock(
        this.slotsDir,
        async () => {
        const hintCmd = this.hintCmd;
        let targetMeta: SlotMetadata;
        let sourceLabel: string;

        if (isReload) {
          targetMeta = reloadMeta!;
          sourceLabel = targetSlot;
        } else {
          sourceLabel = req.source;
          // 1. Stage target source into spare slot (never touching active slot).
          ctx.emit({ event: 'staging', state: this.state, message: `staging ${req.source} into slot ${targetSlot}` });
          try {
            targetMeta = await stageSlot(this.slotsDir, targetSlot, req.source, {
              sha256: req.sha256,
              link: req.link,
              runCommand: this.opts.runCommand,
              fetch: this.opts.fetch,
              profile: this.profile,
            });
          } catch (err) {
            const stageErr = err instanceof StageError ? err : null;
            return {
              ok: false,
              code: stageErr?.code ?? 'stage_failed',
              error: (err as Error).message,
              exitCode: stageErr?.exitCode ?? 2,
              status: this.getStatus(),
            };
          }

          // 2. Check quarantine, same-version, and downgrade guards.
          if (!req.retry) {
            const quarantined = findFailedVersion(this.keeperState, targetMeta.version);
            if (quarantined) {
              return {
                ok: false,
                code: 'version_failed',
                error: `version ${quarantined.version} failed earlier (${quarantined.stage}: ${quarantined.reason} at ${new Date(quarantined.at).toISOString()}${quarantined.detail ? `; ${quarantined.detail}` : ''})`,
                exitCode: 65,
                hint: `fix the issue or pass --retry: ${hintCmd} update ${req.source} --retry`,
                status: this.getStatus(),
              };
            }
          }
          if (!req.retry && !req.force) {
            if (previousState === 'steady' && prevMeta && targetMeta.version === prevMeta.version) {
              return {
                ok: false,
                code: 'same_version',
                error: `version ${targetMeta.version} is already active in slot ${prevSlot}`,
                exitCode: 65,
                hint: `run \`${hintCmd} reload\` to apply config changes, or pass --retry or --force to re-deploy the same version`,
                status: this.getStatus(),
              };
            }
          }
          if (
            !req.force &&
            this.profile.refuseDowngrade &&
            previousState === 'steady' &&
            prevMeta &&
            compareSemver(targetMeta.version, prevMeta.version) < 0
          ) {
            return {
              ok: false,
              code: 'downgrade_refused',
              error: `target ${targetMeta.version} is older than active slot ${prevSlot} (${prevMeta.version})`,
              exitCode: 65,
              hint: `pass --force to allow downgrading: ${hintCmd} update ${req.source} --force`,
              status: this.getStatus(),
            };
          }
        }

        const allowIrreversibleMigration = !isReload && req.allowIrreversibleMigration === true;

        const againstSchema =
          prevMeta?.schemaVersion ??
          Math.max(this.keeperState.dbMinReaderVersion, this.profile.defaultSchemaVersion);

        // 3. Enter prewarming and run read-only pre-flight check (`TS-5`).
        this.setState('prewarming');
        ctx.emit({ event: 'checking', state: 'prewarming', message: `running pre-flight check on slot ${targetSlot}` });

        const checkRes = await runPreflightCheck(this.slotsDir, targetSlot, {
          configPath: this.opts.configPath,
          ...(this.opts.envFile ? { envFile: this.opts.envFile } : {}),
          ...(this.opts.stateDir ? { stateDir: this.opts.stateDir } : {}),
          againstSchema,
          runCommand: this.opts.runCommand,
          env: this.opts.env,
          profile: this.profile,
        });

        // Check non-schema check failures FIRST so `--allow-irreversible-migration` never
        // bypasses a broken config or failing module check.
        if (!checkRes.ok && checkRes.code !== 'incompatible_rollback_schema') {
          // A check that ran out of time says the machine is slow, not that the release is bad: no quarantine.
          if (!isReload && checkRes.code !== 'check_timeout') {
            recordFailedVersion(this.keeperState, {
              version: targetMeta.version,
              at: Date.now(),
              stage: 'check',
              reason: checkRes.reason ?? 'pre-flight check failed',
            });
            this.persistKeeperState();
          }
          this.setState(previousState);
          return {
            ok: false,
            code: checkRes.code ?? 'check_failed',
            error: checkRes.reason ?? 'pre-flight check failed',
            exitCode: checkRes.exitCode || 1,
            status: this.getStatus(),
          };
        }

        const schemaIncompatible =
          checkRes.code === 'incompatible_rollback_schema' || targetMeta.minReaderVersion > againstSchema;

        if (schemaIncompatible && !allowIrreversibleMigration) {
          this.setState(previousState);
          return {
            ok: false,
            code: 'incompatible_rollback_schema',
            error:
              checkRes.reason ??
              `target ${targetMeta.version} requires schema reader >= ${targetMeta.minReaderVersion}, but rollback slot ${prevSlot ?? 'none'} supports up to ${againstSchema}`,
            exitCode: 65,
            hint: `upgrade through an additive intermediate release, or pass --allow-irreversible-migration (disables auto step-back and writes a SQLite backup)`,
            status: this.getStatus(),
          };
        }

        let preflightSummary: HostPreflightResult | undefined;
        if (this.profile.preflightArgs) {
          if (previousState === 'degraded') {
            preflightSummary = {
              ok: true,
              outcome: 'skipped',
              skipReason: 'degraded',
              message: 'host is degraded (nothing to protect); skipping live-state preflight',
              restoreFailures: [],
            };
            ctx.emit({
              event: 'preflight_skipped',
              state: 'prewarming',
              message: preflightSummary.message,
              data: { preflight: preflightSummary },
            });
          } else if (req.skipPreflight) {
            preflightSummary = {
              ok: true,
              outcome: 'skipped',
              skipReason: 'flag',
              message: 'skipped live-state preflight (--skip-preflight)',
              restoreFailures: [],
            };
            ctx.emit({
              event: 'preflight_skipped',
              state: 'prewarming',
              message: preflightSummary.message,
              data: { preflight: preflightSummary },
            });
          } else {
            ctx.emit({
              event: 'preflight',
              state: 'prewarming',
              message: `running live-state snapshot preflight on slot ${targetSlot} (${targetMeta.version})`,
            });
            const effectiveDataDir = this.activeDataDir ?? extractFlagValue(this.opts.daemonArgs, '--data-dir');
            const pfRes = await runLivePreflight(this.slotsDir, targetSlot, {
              configPath: this.opts.configPath,
              ...(this.opts.envFile ? { envFile: this.opts.envFile } : {}),
              ...(effectiveDataDir ? { dataDir: effectiveDataDir } : {}),
              againstSchema,
              ...(req.maxSnapshotBytes !== undefined ? { maxSnapshotBytes: req.maxSnapshotBytes } : {}),
              ...(req.preflightTimeoutMs !== undefined ? { timeoutMs: req.preflightTimeoutMs } : {}),
              sourceLabel,
              runCommand: this.opts.runCommand,
              env: this.opts.env,
              profile: this.profile,
            });
            if (!pfRes.ok) {
              // Live-state preflight refused BEFORE handover: restore keeper state without mutating
              // keeper.json, failed[], activeSlot, current symlink, or touching the active daemon.
              this.setState(previousState);
              const pf = pfRes.preflight;
              const detailLines: string[] = [
                `live-state preflight failed for slot ${targetSlot} (${targetMeta.version}): ${pfRes.reason ?? 'unknown error'}`,
              ];
              if (pf?.snapshotDir) detailLines.push(`snapshot kept: ${pf.snapshotDir}`);
              if (pf?.logPath) detailLines.push(`preflight log: ${pf.logPath}`);
              const rerun =
                pf?.rerunCommand ??
                `${hintCmd} preflight ${sourceLabel}${this.opts.configPath ? ` --config ${this.opts.configPath}` : ''}`;
              const hintParts: string[] = [`run preflight alone: ${rerun}`];
              if (
                pfRes.code === 'preflight_state_too_large' ||
                pfRes.code === 'preflight_insufficient_space' ||
                pfRes.code === 'preflight_timeout' ||
                pfRes.code === 'preflight_unsupported'
              ) {
                hintParts.push(`or pass --skip-preflight to bypass live-state preflight`);
              }
              return {
                ok: false,
                code: pfRes.code ?? 'preflight_fatal',
                error: detailLines.join('\n'),
                exitCode: pfRes.exitCode || 1,
                hint: hintParts.join('; '),
                status: this.getStatus(),
                ...(pf ? { data: { preflight: pf } } : {}),
              };
            }
            if (pfRes.preflight?.schema && !pfRes.preflight.schema.rollbackCompatible && !allowIrreversibleMigration) {
              this.setState(previousState);
              return {
                ok: false,
                code: 'incompatible_rollback_schema',
                error:
                  pfRes.preflight.schema.rollbackWarning ??
                  `target ${targetMeta.version} migration requires schema reader >= ${pfRes.preflight.schema.after.minReaderVersion}, but rollback slot ${prevSlot ?? 'none'} supports up to ${againstSchema}`,
                exitCode: 65,
                hint: `upgrade through an additive intermediate release, or pass --allow-irreversible-migration (disables auto step-back and writes a SQLite backup)`,
                status: this.getStatus(),
                data: { preflight: pfRes.preflight },
              };
            }
            preflightSummary = pfRes.preflight;
            if (preflightSummary) {
              const parts: string[] = [];
              if (preflightSummary.snapshot) {
                const mb = (preflightSummary.snapshot.bytes / (1024 * 1024)).toFixed(1);
                parts.push(
                  `snapshot ${mb} MiB in ${preflightSummary.snapshot.durationMs}ms${preflightSummary.snapshot.method ? ` (${preflightSummary.snapshot.method})` : ''}`,
                );
              }
              if (preflightSummary.restoreMs !== undefined) {
                parts.push(`restore ${preflightSummary.restoreMs}ms`);
              }
              if (preflightSummary.schema?.migrated) {
                parts.push(
                  `schema migrated on copy in ${preflightSummary.schema.migrationMs}ms (v${preflightSummary.schema.before.schemaVersion} -> v${preflightSummary.schema.after.schemaVersion}; live state not migrated)`,
                );
              }
              if (preflightSummary.restoreFailures.length > 0) {
                parts.push(`${preflightSummary.restoreFailures.length} unrestorable item(s)`);
              }
              ctx.emit({
                event: 'preflight_ok',
                state: 'prewarming',
                message: parts.length > 0 ? `live-state preflight ok (${parts.join(', ')})` : 'live-state preflight ok',
                data: { preflight: preflightSummary },
              });
            }
          }
        }

        // 4. Prewarm spare slot (`AIO_PREWARM=1`, zero DB/channel/listener side effects).
        ctx.emit({ event: 'prewarming', state: 'prewarming', message: `prewarming slot ${targetSlot} (${targetMeta.version})` });
        const spareChild = this.spawnSlotChild(targetSlot, targetMeta, true);
        this.prewarmChild = spareChild;

        let prewarmed: DaemonPrewarmedMsg;
        try {
          prewarmed = await spareChild.waitForMessage(
            (m): m is DaemonPrewarmedMsg => m.t === 'prewarmed' && m.gen === spareChild.gen,
            this.config.prewarmTimeoutMs,
          );
        } catch (err) {
          this.expectedExitGens.add(spareChild.gen);
          spareChild.killGroup('SIGKILL');
          await spareChild.exitPromise;
          this.prewarmChild = null;
          if (!isReload) {
            recordFailedVersion(this.keeperState, {
              version: targetMeta.version,
              at: Date.now(),
              stage: 'prewarm',
              reason: (err as Error).message,
            });
            this.persistKeeperState();
          }
          this.setState(previousState);
          return {
            ok: false,
            code: 'prewarm_failed',
            error: `prewarm failed for slot ${targetSlot} (${targetMeta.version}): ${(err as Error).message}`,
            exitCode: 1,
            status: this.getStatus(),
          };
        }

        this.activeDataDir = this.activeDataDir ?? prewarmed.dataDir;

        // Re-check schema gate against prewarmed binary constants.
        const irreversible =
          allowIrreversibleMigration || prewarmed.minReaderVersion > againstSchema;
        if (prewarmed.minReaderVersion > againstSchema && !allowIrreversibleMigration) {
          this.expectedExitGens.add(spareChild.gen);
          spareChild.killGroup('SIGKILL');
          await spareChild.exitPromise;
          this.prewarmChild = null;
          this.setState(previousState);
          return {
            ok: false,
            code: 'incompatible_rollback_schema',
            error: `target ${targetMeta.version} requires schema reader >= ${prewarmed.minReaderVersion}, but rollback slot ${prevSlot ?? 'none'} supports up to ${againstSchema}`,
            exitCode: 65,
            hint: `pass --allow-irreversible-migration to proceed with an irreversible migration`,
            status: this.getStatus(),
          };
        }

        // 5. Pre-cutover online backup if schema bumps or `--allow-irreversible-migration`.
        let backupPath: string | undefined;
        const needsBackup =
          !isReload &&
          ((prevMeta !== null && targetMeta.schemaVersion > prevMeta.schemaVersion) ||
            allowIrreversibleMigration);
        const backupTargetChild = this.activeChild ?? initialPrevChild;

        if (needsBackup && backupTargetChild && !backupTargetChild.exited) {
          const baseDir = this.activeDataDir ?? prewarmed.dataDir;
          const destDir = join(baseDir, 'backups', `pre-${targetMeta.version}-${Date.now()}`);
          ctx.emit({ event: 'backup', state: 'prewarming', message: `running pre-cutover backup to ${destDir}` });
          const backupId = nextId('bk');
          const sent = backupTargetChild.send({ t: 'backup', id: backupId, destDir });
          if (!sent) {
            this.expectedExitGens.add(spareChild.gen);
            spareChild.killGroup('SIGKILL');
            await spareChild.exitPromise;
            this.prewarmChild = null;
            this.setState(previousState);
            return {
              ok: false,
              code: 'backup_failed',
              error: 'active daemon IPC disconnected before backup could run',
              exitCode: 1,
              status: this.getStatus(),
            };
          }
          try {
            const done = await backupTargetChild.waitForMessage(
              (m): m is DaemonBackupDoneMsg => m.t === 'backup.done' && m.id === backupId,
              this.config.backupTimeoutMs,
            );
            if (!done.ok) {
              throw new Error(done.error ?? 'backup returned ok=false');
            }
            backupPath = destDir;
          } catch (err) {
            this.expectedExitGens.add(spareChild.gen);
            spareChild.killGroup('SIGKILL');
            await spareChild.exitPromise;
            this.prewarmChild = null;
            this.setState(previousState);
            return {
              ok: false,
              code: 'backup_failed',
              error: `pre-cutover backup failed: ${(err as Error).message}`,
              exitCode: 1,
              status: this.getStatus(),
            };
          }
        }

        // 6. Cutover (`prewarming -> handing_over`).
        const livePrevChild = this.activeChild;
        await this.refreshPreCutoverChannelState(livePrevChild ?? initialPrevChild);

        const handoverStartedAt = Date.now();
        const prevConnectedChannels = new Set(this.lastKnownConnectedChannels);
        const hadConnectedChannels = this.lastKnownHadConnectedChannels;

        this.keeperState.pending = {
          slot: targetSlot,
          version: targetMeta.version,
          from: prevMeta?.version ?? 'none',
          pid: spareChild.pid,
          at: handoverStartedAt,
          ...(irreversible ? { irreversible: true } : {}),
          ...(backupPath ? { backupPath } : {}),
        };
        // Persist `pending` (including `irreversible` and `backupPath`) BEFORE flipping `slots/current`!
        this.persistKeeperState();
        if (irreversible) {
          // Irreversible migration flips `slots/current` at cutover after backup (`TS-7`/`TS-8`).
          setCurrentSlot(this.slotsDir, targetSlot);
        }

        this.stopSteadyHealthLoop();
        this.setState('handing_over');
        ctx.emit({ event: 'handing_over', state: 'handing_over', message: `draining old slot and activating ${targetSlot}` });

        // Strict `'exit'` fence: drain EVERY live previous child (`this.activeChild` and any distinct
        // `initialPrevChild`) and await `'exit'` BEFORE sending `activate`.
        let channelsClosedAt: number | undefined;
        const toDrain: ManagedChild[] = [];
        if (this.activeChild && !this.activeChild.exited) toDrain.push(this.activeChild);
        if (initialPrevChild && initialPrevChild !== this.activeChild && !initialPrevChild.exited) {
          toDrain.push(initialPrevChild);
        }
        for (const oldChild of toDrain) {
          const { released } = await this.drainAndAwaitExit(oldChild, 'handover', this.config.drainTimeoutMs);
          channelsClosedAt = released?.channelsClosedAt ?? Date.now();
        }
        this.activeChild = null;

        // 7. Activate prewarmed spare slot.
        this.prewarmChild = null;
        let serving: DaemonServingMsg;
        let initialHealth: DaemonHealthyMsg;
        try {
          if (!spareChild.send({ t: 'activate', gen: spareChild.gen })) {
            throw new Error('prewarmed daemon IPC disconnected before activate');
          }
          serving = await this.waitForServingWithProgress(spareChild, targetSlot, {
            onProgress: this.makeStartingProgressEmitter(ctx, `activating slot ${targetSlot}`),
          });
          if (serving.channels.some((c) => c.state === 'failed')) {
            throw new Error('one or more channels entered failed state on activate');
          }
          const initialHealthTimeoutMs = Math.max(
            this.config.healthTimeoutMs,
            Math.min(this.config.readyTimeoutMs, 10_000),
          );
          initialHealth = await this.probeHealth(spareChild, initialHealthTimeoutMs);
          const healthCheck = this.isProbeHealthy(initialHealth);
          if (!healthCheck.ok) {
            throw new Error(`initial health probe failed: ${healthCheck.reason}`);
          }
          if (this.stopping) {
            await this.drainAndAwaitExit(spareChild, 'shutdown', this.config.rollbackDrainTimeoutMs);
            return {
              ok: false,
              code: 'stopping',
              error: 'keeper stopping',
              exitCode: 1,
              status: this.getStatus(),
            };
          }
        } catch (err) {
          if (this.stopping) {
            return {
              ok: false,
              code: 'stopping',
              error: 'keeper stopping',
              exitCode: 1,
              status: this.getStatus(),
            };
          }
          const reason = `activate failed: ${(err as Error).message}`;
          const outcome = await this.performStepBack({
            failingChild: spareChild,
            failingSlot: targetSlot,
            failingVersion: targetMeta.version,
            targetSlot: prevSlot ?? otherSlot(targetSlot),
            irreversible,
            backupPath,
            stage: 'activate',
            reason,
            ...(isReload ? { skipQuarantine: true } : {}),
          });
          return {
            ok: false,
            code: outcome === 'degraded' ? 'degraded' : 'activate_failed',
            error: outcome === 'degraded' && this.degradedReason ? this.degradedReason : reason,
            exitCode: 1,
            status: this.getStatus(),
          };
        } finally {
          if (this.bootingChild === spareChild) {
            this.clearBootingState();
          }
        }

        // 8. Record handover telemetry and enter `probation`.
        const now = Date.now();
        const handoverMs = Math.max(0, now - handoverStartedAt);
        const consumerGapMs =
          channelsClosedAt !== undefined ? Math.max(0, serving.startedAt - channelsClosedAt) : handoverMs;

        this.activeSlot = targetSlot;
        this.activeMeta = targetMeta;
        this.activeChild = spareChild;
        this.degradedReason = undefined;
        this.backupPath = backupPath;

        this.keeperState.active = targetSlot;
        this.keeperState.activePid = spareChild.pid;
        this.keeperState.dbMinReaderVersion = Math.max(
          this.keeperState.dbMinReaderVersion,
          serving.dbMinReaderVersion,
        );
        this.keeperState.lastHandover = {
          at: now,
          from: prevMeta?.version ?? 'none',
          to: targetMeta.version,
          outcome: 'probation',
          handoverMs,
          consumerGapMs,
        };
        if (superseded && this.keeperState.superseded?.version === superseded.version) {
          this.keeperState.superseded = { ...this.keeperState.superseded, by: targetMeta.version };
        } else if (!superseded) {
          delete this.keeperState.superseded;
        }
        this.persistKeeperState();
        this.recordConnectedChannelsFromServing(serving);
        this.lastConfigFollow = serving.configFollow;
        this.recordConnectedChannelsFromHealth(initialHealth);
        this.recordLastHealth(initialHealth, true, now);

        // On config reload, channels intentionally removed from the new config are not expected to reconnect.
        const expectedPrevChannels = isReload
          ? new Set(
              [...prevConnectedChannels].filter((key) =>
                serving.channels.some((c) => channelKey(c) === key),
              ),
            )
          : prevConnectedChannels;

        const expectedHadConnected = isReload
          ? prevConnectedChannels.size > 0
            ? expectedPrevChannels.size > 0
            : hadConnectedChannels && serving.channels.length > 0
          : hadConnectedChannels;

        const prob = this.startProbation({
          slot: targetSlot,
          meta: targetMeta,
          fromSlot: prevSlot,
          fromVersion: prevMeta?.version ?? 'none',
          irreversible,
          backupPath,
          fromRescue: false,
          ...(isReload ? { isReload: true } : {}),
          ...(superseded ? { supersedes: superseded.version } : {}),
          probationMs: req.probationMs ?? this.config.probationMs,
          prevConnectedChannels: expectedPrevChannels,
          hadConnectedChannels: expectedHadConnected,
          initialConnectedChannelKeys: initialHealth.connectedChannelKeys,
        });

        ctx.emit({
          event: 'probation',
          state: 'probation',
          message: `slot ${targetSlot} (${targetMeta.version}) serving; probation started`,
        });

        pendingProbation = prob;
        return {
          ok: true,
          exitCode: 0,
          status: this.getStatus(),
          ...(preflightSummary ? { data: { preflight: preflightSummary } } : {}),
        };
      },
      { staleAfterMs: this.config.lockStaleMs },
      );
    } catch (err) {
      if (err instanceof SlotsLockError) {
        return {
          ok: false,
          code: 'handover_in_progress',
          error: err.message,
          exitCode: 75,
          hint: `wait for the active operation or inspect with: ${this.hintCmd} status --json`,
          status: this.getStatus(),
        };
      }
      throw err;
    }

    // Release the mutating-op guard before awaiting long probation so `rollback` can abort probation.
    releaseOp();

    // Await full probation confirmation OUTSIDE `.lock` so the lock never goes stale.
    if (lockResult.ok && req.waitProbation && pendingProbation) {
      const prob = pendingProbation as ActiveProbation;
      const outcome = await prob.donePromise;
      // Superseded is not failed: a newer release took over during the probation, and is on its own now.
      if (outcome === 'confirmed' || outcome === 'superseded') {
        return {
          ok: true,
          exitCode: 0,
          status: this.getStatus(),
          ...(lockResult.data ? { data: lockResult.data } : {}),
        };
      }
      return {
        ok: false,
        code: outcome,
        error:
          outcome === 'degraded' && this.degradedReason
            ? this.degradedReason
            : `probation ended with outcome "${outcome}"`,
        exitCode: 1,
        status: this.getStatus(),
        ...(lockResult.data ? { data: lockResult.data } : {}),
      };
    }

    return lockResult;
  }

  private async handleRollback(
    req: Extract<KeeperControlRequest, { cmd: 'rollback' }>,
    ctx: KeeperCommandContext,
    releaseOp: () => void,
  ): Promise<Omit<KeeperControlResponse, 't' | 'id'>> {
    if (this.state === 'probation' && this.probation && this.activeSlot && this.activeMeta) {
      const prob = this.probation;
      const targetSlot = prob.fromSlot ?? otherSlot(prob.slot);
      const targetMeta = readSlotMeta(this.slotsDir, targetSlot);
      const gate = checkStepBackCompatibility({
        dbMinReaderVersion: this.keeperState.dbMinReaderVersion,
        targetSlot,
        targetMeta,
        irreversible: prob.irreversible,
      });
      if (!gate.ok) {
        return {
          ok: false,
          code: gate.code,
          error: gate.reason,
          exitCode: 65,
          hint: prob.backupPath
            ? `restore pre-migration backup: ${this.hintCmd} restore-backup ${prob.backupPath} --to-slot ${targetSlot}`
            : undefined,
          status: this.getStatus(),
        };
      }

      prob.cancelled = true;
      prob.cancelReason = 'operator_rollback';
      prob.wakeSleep?.();
      this.probation = null;

      ctx.emit({ event: 'stepping_back', state: 'stepping_back', message: `rolling back to slot ${targetSlot}` });
      const outcome = await this.performStepBack({
        failingChild: this.activeChild,
        failingSlot: prob.slot,
        failingVersion: prob.version,
        targetSlot,
        irreversible: prob.irreversible,
        backupPath: prob.backupPath,
        stage: 'rollback',
        reason: 'operator requested rollback',
        ...(prob.isReload ? { skipQuarantine: true } : {}),
      });
      prob.resolveDone(outcome);
      return outcome === 'stepped_back'
        ? { ok: true, exitCode: 0, status: this.getStatus() }
        : { ok: false, code: 'degraded', error: this.degradedReason ?? 'rollback failed', exitCode: 1, status: this.getStatus() };
    }

    if (this.state === 'steady' && this.activeSlot && this.activeMeta) {
      const targetSlot = otherSlot(this.activeSlot);
      const targetMeta = readSlotMeta(this.slotsDir, targetSlot);
      if (targetMeta?.prestaged === true) {
        return {
          ok: false,
          code: 'standby_prestaged',
          error: `standby slot ${targetSlot} holds ${targetMeta.version}, staged ahead of an update and never served; there is no earlier release to roll back to`,
          exitCode: 65,
          status: this.getStatus(),
        };
      }
      const gate = checkStepBackCompatibility({
        dbMinReaderVersion: this.keeperState.dbMinReaderVersion,
        targetSlot,
        targetMeta,
        irreversible: false,
      });
      if (!gate.ok || !targetMeta) {
        return {
          ok: false,
          code: gate.ok ? 'no_standby_slot' : gate.code,
          error: gate.ok ? `standby slot ${targetSlot} is not staged` : gate.reason,
          exitCode: 65,
          status: this.getStatus(),
        };
      }

      const prevSlot = this.activeSlot;
      const prevMeta = this.activeMeta;
      const prevChild = this.activeChild;
      await this.refreshPreCutoverChannelState(prevChild);
      const prevConnectedChannels = new Set(this.lastKnownConnectedChannels);
      const hadConnectedChannels = this.lastKnownHadConnectedChannels;

      const handoverStartedAt = Date.now();
      this.stopSteadyHealthLoop();
      this.setState('handing_over');
      ctx.emit({ event: 'handing_over', state: 'handing_over', message: `rolling back to standby slot ${targetSlot}` });

      this.keeperState.pending = {
        slot: targetSlot,
        version: targetMeta.version,
        from: prevMeta.version,
        at: handoverStartedAt,
      };
      this.persistKeeperState();

      let channelsClosedAt: number | undefined;
      if (this.activeChild && !this.activeChild.exited) {
        const { released } = await this.drainAndAwaitExit(this.activeChild, 'rollback', this.config.drainTimeoutMs);
        channelsClosedAt = released?.channelsClosedAt ?? Date.now();
      }
      this.activeChild = null;

      try {
        const { child, serving, health } = await this.bootDirectSlot(
          targetSlot,
          targetMeta,
          this.makeStartingProgressEmitter(ctx, `starting rollback slot ${targetSlot}`),
        );
        if (this.stopping) {
          await this.drainAndAwaitExit(child, 'shutdown', this.config.rollbackDrainTimeoutMs);
          return {
            ok: false,
            code: 'stopping',
            error: 'keeper stopping',
            exitCode: 1,
            status: this.getStatus(),
          };
        }
        const now = Date.now();
        const handoverMs = Math.max(0, now - handoverStartedAt);
        const consumerGapMs =
          channelsClosedAt !== undefined ? Math.max(0, serving.startedAt - channelsClosedAt) : handoverMs;

        this.activeSlot = targetSlot;
        this.activeMeta = targetMeta;
        this.activeChild = child;
        this.keeperState.active = targetSlot;
        this.keeperState.activePid = child.pid;
        this.keeperState.dbMinReaderVersion = Math.max(
          this.keeperState.dbMinReaderVersion,
          serving.dbMinReaderVersion,
        );
        if (this.keeperState.pending) this.keeperState.pending.pid = child.pid;
        this.keeperState.lastHandover = {
          at: now,
          from: prevMeta.version,
          to: targetMeta.version,
          outcome: 'probation',
          handoverMs,
          consumerGapMs,
        };
        this.persistKeeperState();
        this.recordConnectedChannelsFromServing(serving);
        this.lastConfigFollow = serving.configFollow;
        this.recordConnectedChannelsFromHealth(health);
        this.recordLastHealth(health, true, now);

        const prob = this.startProbation({
          slot: targetSlot,
          meta: targetMeta,
          fromSlot: prevSlot,
          fromVersion: prevMeta.version,
          irreversible: false,
          fromRescue: false,
          probationMs: this.config.probationMs,
          prevConnectedChannels,
          hadConnectedChannels,
          initialConnectedChannelKeys: health.connectedChannelKeys,
        });

        releaseOp();
        if (req.waitProbation) {
          const outcome = await prob.donePromise;
          return outcome === 'confirmed'
            ? { ok: true, exitCode: 0, status: this.getStatus() }
            : {
                ok: false,
                code: outcome,
                error:
                  outcome === 'degraded' && this.degradedReason
                    ? this.degradedReason
                    : `rollback probation ended with "${outcome}"`,
                exitCode: 1,
                status: this.getStatus(),
              };
        }
        return { ok: true, exitCode: 0, status: this.getStatus() };
      } catch (err) {
        if (this.stopping) {
          return {
            ok: false,
            code: 'stopping',
            error: 'keeper stopping',
            exitCode: 1,
            status: this.getStatus(),
          };
        }
        const outcome = await this.performStepBack({
          failingChild: null,
          failingSlot: targetSlot,
          failingVersion: targetMeta.version,
          targetSlot: prevSlot,
          irreversible: false,
          stage: 'rollback',
          reason: `rollback target failed to start: ${(err as Error).message}`,
        });
        return {
          ok: false,
          code: outcome === 'degraded' ? 'degraded' : 'rollback_failed',
          error: outcome === 'degraded' && this.degradedReason ? this.degradedReason : (err as Error).message,
          exitCode: 1,
          status: this.getStatus(),
        };
      }
    }

    return {
      ok: false,
      code: 'busy',
      error: `cannot rollback while in state ${this.state}`,
      exitCode: 75,
      status: this.getStatus(),
    };
  }

  private async handleKeeperReload(
    ctx: KeeperCommandContext,
  ): Promise<Omit<KeeperControlResponse, 't' | 'id'> | void> {
    if (this.stopping) {
      return {
        ok: false,
        code: 'stopping',
        error: 'keeper is shutting down',
        exitCode: 75,
        status: this.getStatus(),
      };
    }

    if (this.state !== 'steady') {
      return {
        ok: false,
        code: 'busy',
        error: `keeper-reload requires state "steady" (currently "${this.state}")`,
        exitCode: 75,
        status: this.getStatus(),
      };
    }

    const execveFn = this.opts.execve ?? (process as unknown as { execve?: ExecveFn }).execve;
    if (typeof execveFn !== 'function') {
      return {
        ok: false,
        code: 'unsupported',
        error: 'process.execve is not available on this platform/runtime',
        exitCode: 65,
        hint: 'restart the keeper via your service manager (systemd/launchd/container)',
        status: this.getStatus(),
      };
    }

    const currentSlot = readCurrentSlot(this.slotsDir);
    const currentMeta = currentSlot ? readSlotMeta(this.slotsDir, currentSlot) : null;
    if (!currentSlot || !currentMeta) {
      return {
        ok: false,
        code: 'no_active_slot',
        error: 'slots/current does not point to a valid staged slot',
        exitCode: 1,
        status: this.getStatus(),
      };
    }

    // Prefer zero-gap child adoption when the active child is already serving `currentSlot`
    // and advertises `adoptSupported: true`; otherwise fall back cleanly to drain-then-execve.
    let preparedAdopt: KeeperAdopt | null = null;
    const canAdopt =
      this.activeChild !== null &&
      !this.activeChild.exited &&
      this.activeSlot === currentSlot &&
      this.activeChild.version === currentMeta.version &&
      this.activeChild.serving?.adoptSupported === true;

    if (canAdopt && this.activeChild) {
      const adoptSock = keeperAdoptSocketPath(this.slotsDir);
      try {
        assertSocketPathFits(adoptSock);
        ensurePrivateSocketDir(dirname(adoptSock));
        const token = randomBytes(32).toString('hex');
        const id = nextId('rl');
        const graceMs = Math.max(1_000, this.config.adoptGraceMs);
        const sent = this.activeChild.send({
          t: 'keeper.reloading',
          id,
          socketPath: adoptSock,
          token,
          graceMs,
        });
        if (sent) {
          const ready = await this.activeChild.waitForMessage(
            (m): m is DaemonReloadReadyMsg => m.t === 'keeper.reload_ready' && m.id === id,
            Math.min(5_000, this.config.drainTimeoutMs),
          );
          if (ready.ok) {
            const now = Date.now();
            preparedAdopt = {
              slot: currentSlot,
              version: currentMeta.version,
              pid: this.activeChild.pid,
              socketPath: adoptSock,
              token,
              at: now,
              expiresAt: now + graceMs,
            };
          }
        }
      } catch {
        // Child declined or failed to prepare adopt socket; fall back to clean drain below.
        preparedAdopt = null;
      }
    }

    if (this.stopping) {
      if (preparedAdopt) {
        try {
          unlinkSync(preparedAdopt.socketPath);
        } catch {
          // Best-effort cleanup.
        }
      }
      return {
        ok: false,
        code: 'stopping',
        error: 'keeper is shutting down',
        exitCode: 75,
        status: this.getStatus(),
      };
    }

    this.reloading = true;
    this.stopSteadyHealthLoop();
    this.clearAutoReloadTimer();
    if (preparedAdopt) {
      if (this.activeChild) this.expectedExitGens.add(this.activeChild.gen);
      this.keeperState.active = currentSlot;
      this.keeperState.activePid = preparedAdopt.pid;
      this.keeperState.adopt = preparedAdopt;
      this.persistKeeperState();
    } else {
      // Fallback for legacy daemons without adoption support: drain active daemon cleanly before execve.
      if (this.activeChild && !this.activeChild.exited) {
        await this.drainAndAwaitExit(this.activeChild, 'shutdown', this.config.drainTimeoutMs);
        this.activeChild = null;
      }
      delete this.keeperState.activePid;
      delete this.keeperState.adopt;
      this.persistKeeperState();
    }

    if (this.stopping) {
      if (preparedAdopt) {
        delete this.keeperState.adopt;
        this.persistKeeperState();
        try {
          unlinkSync(preparedAdopt.socketPath);
        } catch {
          // Best-effort cleanup.
        }
      }
      return {
        ok: false,
        code: 'stopping',
        error: 'keeper is shutting down',
        exitCode: 75,
        status: this.getStatus(),
      };
    }

    // Flush response to client, close server, and inode-verified unlink keeper.sock BEFORE execve.
    await ctx.flushAndCloseForReload({
      ok: true,
      exitCode: 0,
      reloading: true,
      nextSlot: currentSlot,
      status: this.getStatus(),
    });

    if (this.signalCleanup) {
      this.signalCleanup();
      this.signalCleanup = null;
    }

    if (this.stopping) {
      if (preparedAdopt) {
        delete this.keeperState.adopt;
        try {
          unlinkSync(preparedAdopt.socketPath);
        } catch {
          // Best-effort cleanup.
        }
        if (this.activeChild && !this.activeChild.exited) {
          await this.drainAndAwaitExit(this.activeChild, 'shutdown', this.config.drainTimeoutMs).catch(() => {});
          this.activeChild = null;
        }
        delete this.keeperState.activePid;
        this.persistKeeperState();
      }
      return;
    }

    const nextSlotDir = resolve(slotDir(this.slotsDir, currentSlot));
    const { command, prefixArgs } = buildEntryInvocation(nextSlotDir, currentMeta.entry);
    const keepArgs = this.opts.originalKeepArgs ?? ['--slots-dir', this.slotsDir];
    // POSIX `execve(file, argv, env)` maps `argv[0]` to the program name (`command`).
    try {
      this.noteExit(`keeper-reload: replaced by the keeper of slot ${currentSlot}`);
      execveFn(command, [command, ...prefixArgs, ...this.profile.keepArgs(keepArgs)], {
        ...process.env,
        AIO_SLOT_DIR: nextSlotDir,
      });
    } catch (err) {
      if (preparedAdopt) {
        delete this.keeperState.adopt;
        try {
          unlinkSync(preparedAdopt.socketPath);
        } catch {
          // Best-effort cleanup.
        }
        if (this.activeChild && !this.activeChild.exited) {
          await this.drainAndAwaitExit(this.activeChild, 'shutdown', this.config.drainTimeoutMs).catch(() => {});
          this.activeChild = null;
        }
        delete this.keeperState.activePid;
        this.persistKeeperState();
      }
      this.exitRecorder.exit('keeper-reload failed to exec the new keeper', err, { replace: true });
      this.opts.onFatalReloadError?.(err instanceof Error ? err : new Error(String(err)));
      throw err;
    }
  }

  private async handleRestoreBackup(
    req: Extract<KeeperControlRequest, { cmd: 'restore-backup' }>,
    ctx: KeeperCommandContext,
  ): Promise<Omit<KeeperControlResponse, 't' | 'id'>> {
    if (this.state !== 'steady' && this.state !== 'degraded') {
      return {
        ok: false,
        code: 'busy',
        error: `cannot restore-backup while in state ${this.state}`,
        exitCode: 75,
        status: this.getStatus(),
      };
    }

    const backupDir = resolve(req.backupDir);
    if (!existsSync(backupDir) || !statSync(backupDir).isDirectory()) {
      return {
        ok: false,
        code: 'invalid_backup',
        error: `backup directory not found: ${backupDir}`,
        exitCode: 2,
        status: this.getStatus(),
      };
    }

    const targetMeta = readSlotMeta(this.slotsDir, req.toSlot);
    if (!targetMeta) {
      return {
        ok: false,
        code: 'no_standby_slot',
        error: `target slot ${req.toSlot} is not staged`,
        exitCode: 65,
        status: this.getStatus(),
      };
    }

    const dataDir = this.activeDataDir;
    if (!dataDir) {
      return {
        ok: false,
        code: 'missing_data_dir',
        error: 'cannot determine dataDir for backup restoration; configure dataDir on keeper',
        exitCode: 2,
        status: this.getStatus(),
      };
    }

    const dbFiles = collectBackupDbFiles(backupDir);
    if (dbFiles.length === 0) {
      return {
        ok: false,
        code: 'invalid_backup',
        error: `no SQLite backup files (*.sqlite / *.db) found in ${backupDir}`,
        exitCode: 2,
        status: this.getStatus(),
      };
    }

    // 1. Drain and stop active daemon before overwriting SQLite files.
    this.stopSteadyHealthLoop();
    if (this.activeChild && !this.activeChild.exited) {
      ctx.emit({ event: 'draining', state: this.state, message: 'draining active daemon before restoring backup' });
      await this.drainAndAwaitExit(this.activeChild, 'shutdown', this.config.drainTimeoutMs);
      this.activeChild = null;
    }

    // 2. Atomically restore each backed-up DB file (0600) and remove stale WAL/SHM sidecars.
    ctx.emit({ event: 'restoring', state: this.state, message: `restoring ${dbFiles.length} database file(s)` });
    const restored: string[] = [];
    for (const srcFile of dbFiles) {
      const relPath = relative(backupDir, srcFile);
      const destFile = resolve(dataDir, relPath);
      const relCheck = relative(dataDir, destFile);
      if (relCheck === '' || relCheck.startsWith('..') || isAbsolute(relCheck)) {
        throw new KeeperControlError('invalid_backup', `backup file escapes dataDir: ${relPath}`, 2);
      }
      mkdirSync(dirname(destFile), { recursive: true, mode: 0o700 });
      const tmpDest = `${destFile}.restore.${process.pid}.${randomBytes(4).toString('hex')}`;
      copyFileSync(srcFile, tmpDest);
      try {
        chmodSync(tmpDest, 0o600);
      } catch {
        // Ignore on unsupported filesystems.
      }
      // Remove stale WAL/SHM sidecars before swapping in the clean backup DB.
      for (const suffix of ['-wal', '-shm']) {
        try {
          unlinkSync(`${destFile}${suffix}`);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
        }
      }
      renameSync(tmpDest, destFile);
      restored.push(destFile);
    }

    // 3. Flip `slots/current` to `--to-slot`, clear `pending`, reset `dbMinReaderVersion`.
    setCurrentSlot(this.slotsDir, req.toSlot);
    this.keeperState.active = req.toSlot;
    delete this.keeperState.activePid;
    delete this.keeperState.pending;
    this.keeperState.dbMinReaderVersion = targetMeta.minReaderVersion;
    clearFailedVersion(this.keeperState, targetMeta.version);
    this.persistKeeperState();

    // 4. Boot restored slot.
    ctx.emit({ event: 'starting', state: this.state, message: `starting restored slot ${req.toSlot} (${targetMeta.version})` });
    try {
      const { child, serving, health } = await this.bootDirectSlot(
        req.toSlot,
        targetMeta,
        this.makeStartingProgressEmitter(ctx, `starting restored slot ${req.toSlot}`),
      );
      if (this.stopping) {
        await this.drainAndAwaitExit(child, 'shutdown', this.config.rollbackDrainTimeoutMs);
        return {
          ok: false,
          code: 'stopping',
          error: 'keeper stopping',
          exitCode: 1,
          status: this.getStatus(),
        };
      }
      this.backupPath = undefined;
      this.degradedReason = undefined;
      this.installSteadyChild(req.toSlot, targetMeta, child, serving, health);
      return {
        ok: true,
        exitCode: 0,
        status: this.getStatus(),
        data: { restoredFiles: restored },
      };
    } catch (err) {
      if (this.stopping) {
        return {
          ok: false,
          code: 'stopping',
          error: 'keeper stopping',
          exitCode: 1,
          status: this.getStatus(),
        };
      }
      this.enterDegraded(
        `restored slot ${req.toSlot} (${targetMeta.version}) failed to start: ${(err as Error).message}`,
        backupDir,
      );
      return {
        ok: false,
        code: 'restore_boot_failed',
        error: (err as Error).message,
        exitCode: 1,
        status: this.getStatus(),
      };
    }
  }
}

function extractFlagValue(args: readonly string[] | undefined, flag: string): string | undefined {
  if (!args) return undefined;
  for (let i = 0; i < args.length; i++) {
    const cur = args[i];
    if (cur === flag && i + 1 < args.length) return args[i + 1];
    if (cur?.startsWith(`${flag}=`)) return cur.slice(flag.length + 1);
  }
  return undefined;
}

function collectBackupDbFiles(rootDir: string, curDir: string = rootDir, out: string[] = []): string[] {
  for (const name of readdirSync(curDir)) {
    const full = join(curDir, name);
    const st = lstatSync(full);
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) {
      collectBackupDbFiles(rootDir, full, out);
    } else if (st.isFile() && /\.(?:sqlite|db)$/i.test(name)) {
      out.push(full);
    }
  }
  return out;
}
