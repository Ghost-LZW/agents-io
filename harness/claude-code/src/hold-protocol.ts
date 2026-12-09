import type { RunSpec } from '@agents-io/protocol';

/** Wire protocol version spoken over the `aio-hold` Unix socket (JSONL). */
export const HOLD_PROTOCOL_VERSION = 1;

/** Default per-worker stdout ring buffer byte cap (4 MiB). */
export const DEFAULT_HOLD_RING_MAX_BYTES = 4 * 1024 * 1024;

/** Default per-worker stdout ring buffer line cap. */
export const DEFAULT_HOLD_RING_MAX_LINES = 4096;

/** Default TTL to keep an exited worker's stdout ring + exit status (5 min). */
export const DEFAULT_HOLD_EXIT_GRACE_MS = 5 * 60_000;

/**
 * Default time `aio-hold` stays up with no workers and no clients before it exits (5 min).
 * `spawn: 'own'` starts it again on demand, so an idle exit costs one start.
 */
export const DEFAULT_HOLD_IDLE_EXIT_MS = 5 * 60_000;

/** Maximum number of seen message/tool IDs retained in a `HoldTurnSnapshot`. */
export const HOLD_SEEN_IDS_LIMIT = 512;

/**
 * Configuration for the detached `aio-hold` Unix-socket supervisor.
 * Additive option on `ClaudeCodeOptions` and `ClaudeCodeHarnessConfig` (`RS-3`).
 */
export interface HoldOptions {
  /** Enable detached hold supervision so running turns survive local daemon restarts. */
  enabled?: boolean;
  /**
   * How to reach `aio-hold`:
   * - `'own'` (default when `enabled: true`): auto-spawn a detached `aio-hold` daemon on demand.
   * - `'daemon'`: connect to an externally supervised `aio-hold` at `socketPath`.
   * - `'none'`: disable hold transport (plain stdio).
   */
  spawn?: 'own' | 'daemon' | 'none';
  /** Unix socket path for `aio-hold` (default: `<stateDir>/hold.sock`). */
  socketPath?: string;
  /** Private (`0700`) state directory for socket, daemon record, and `HoldTurnSnapshot` files. */
  stateDir?: string;
  /** Per-worker stdout ring buffer byte cap (default 4 MiB). */
  ringMaxBytes?: number;
  /** Per-worker stdout ring buffer line cap (default 4096). */
  ringMaxLines?: number;
  /** How long exited workers stay reattachable so buffered results can drain (default 5 min). */
  exitGraceMs?: number;
  /** How long `aio-hold` stays up with no workers and no clients before it exits (default 5 min; 0 never). */
  idleExitMs?: number;
  /**
   * Explicit command + prefix args to spawn `aio-hold` (e.g. `{ command: process.execPath, args: ['aio-exec', 'hold-daemon'] }`).
   * Injected by the runtime so single-file builds never resolve scripts relative to module URLs.
   */
  daemonCommand?: { command: string; args: string[] };
}

/** Durable per-session snapshot written atomically under `stateDir/turns/` so a restarted host can reattach. */
export interface HoldTurnSnapshot {
  version: 1;
  holdId: string;
  sessionKey: string;
  nativeSessionId: string;
  turnId: string;
  inputIds: string[];
  /** Pending user message uuid -> inputIds still awaiting `result` consumption. */
  pendingMessages?: Record<string, string[]>;
  /** Currently open permission/question request IDs so unconfirmed ones can be withdrawn on reattach. */
  openRequestIds?: string[];
  run?: RunSpec;
  lastSeq: number;
  seenMessageUuids: string[];
  seenToolUseIds: string[];
  seenToolResultIds?: string[];
  /** Active settings overlay file path (`--settings`) to preserve across handover and clean up on end. */
  settingsFile?: string;
  updatedAt: number;
}

export interface HoldWorkerSummary {
  holdId: string;
  sessionId: string;
  pid: number | null;
  alive: boolean;
  epoch: number;
  lastSeq: number;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
}

export interface HoldBufferedLine {
  seq: number;
  data: string;
}

export type HoldErrorCode =
  | 'unsupported_version'
  | 'invalid_frame'
  | 'unknown_worker'
  | 'duplicate_worker'
  | 'stale_epoch'
  | 'spawn_failed'
  | 'worker_exited';

// ---- Client -> Daemon frames ------------------------------------------------

export interface HoldHelloFrame {
  t: 'hello';
  id?: string;
  protocolVersion: number;
  clientId: string;
}

export interface HoldSpawnFrame {
  t: 'spawn';
  id?: string;
  holdId: string;
  sessionId: string;
  command: string;
  args: string[];
  cwd?: string;
  env?: Record<string, string>;
}

export interface HoldReattachFrame {
  t: 'reattach';
  id?: string;
  holdId: string;
  afterSeq: number;
}

export interface HoldStdinFrame {
  t: 'stdin';
  id?: string;
  holdId: string;
  epoch: number;
  data: string;
}

export interface HoldDetachFrame {
  t: 'detach';
  id?: string;
  holdId: string;
  epoch: number;
}

export interface HoldKillFrame {
  t: 'kill';
  id?: string;
  holdId: string;
  epoch: number;
  signal?: NodeJS.Signals;
}

export type HoldClientFrame =
  | HoldHelloFrame
  | HoldSpawnFrame
  | HoldReattachFrame
  | HoldStdinFrame
  | HoldDetachFrame
  | HoldKillFrame;

// ---- Daemon -> Client frames ------------------------------------------------

export interface HoldHelloOkFrame {
  t: 'hello.ok';
  id?: string;
  holdPid: number;
  workers: HoldWorkerSummary[];
}

export interface HoldSpawnOkFrame {
  t: 'spawn.ok';
  id?: string;
  holdId: string;
  pid: number;
  epoch: number;
}

export interface HoldReattachOkFrame {
  t: 'reattach.ok';
  id?: string;
  holdId: string;
  pid: number | null;
  epoch: number;
  alive: boolean;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  gap: boolean;
  buffered: HoldBufferedLine[];
}

export interface HoldDetachOkFrame {
  t: 'detach.ok';
  id?: string;
  holdId: string;
}

export interface HoldKillOkFrame {
  t: 'kill.ok';
  id?: string;
  holdId: string;
  killed: boolean;
}

export interface HoldErrorFrame {
  t: 'error';
  id?: string;
  code: HoldErrorCode;
  message: string;
  holdId?: string;
}

export interface HoldStdoutPushFrame {
  t: 'stdout';
  holdId: string;
  seq: number;
  data: string;
}

export interface HoldStderrPushFrame {
  t: 'stderr';
  holdId: string;
  data: string;
}

export interface HoldExitPushFrame {
  t: 'exit';
  holdId: string;
  code: number | null;
  signal: NodeJS.Signals | null;
}

export type HoldServerFrame =
  | HoldHelloOkFrame
  | HoldSpawnOkFrame
  | HoldReattachOkFrame
  | HoldDetachOkFrame
  | HoldKillOkFrame
  | HoldErrorFrame
  | HoldStdoutPushFrame
  | HoldStderrPushFrame
  | HoldExitPushFrame;

/**
 * Returns true if a stdout JSONL line is a Claude Code `control_request` frame.
 * Used during reattach replay to suppress stale historical control requests so SDK `Query`
 * relies solely on its `initialize({ first: true })` response for live pending requests.
 */
export function isControlRequestFrame(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{')) return false;
  try {
    const parsed = JSON.parse(trimmed) as { type?: unknown };
    return parsed?.type === 'control_request';
  } catch {
    return false;
  }
}

/** Add an entry to a bounded FIFO dedup set (returns true if newly added, false if already present). */
export function addBoundedId(set: Set<string>, id: string, max = HOLD_SEEN_IDS_LIMIT): boolean {
  if (!id || set.has(id)) return false;
  set.add(id);
  while (set.size > max) {
    const oldest = set.values().next().value;
    if (oldest === undefined) break;
    set.delete(oldest);
  }
  return true;
}
