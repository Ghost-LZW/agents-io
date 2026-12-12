import { execFileSync } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readlinkSync,
  readSync,
  realpathSync,
  renameSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import type { FailedVersion, HandoverMetrics, SlotId, SupersededProbation } from '@agents-io/protocol';
import { compareSemver } from '@agents-io/protocol/lite';

export const KEEPER_STATE_VERSION = 1;
export const DEFAULT_LOCK_STALE_MS = 30_000;
export const DEFAULT_LOCK_WAIT_MS = 3_000;
export const DEFAULT_ORPHAN_SELF_DRAIN_MS = 5_000;
export const DEFAULT_ORPHAN_SIGTERM_MS = 3_000;
export const DEFAULT_ORPHAN_SIGKILL_MS = 2_000;

/** On-disk metadata stored in `<slotsDir>/<a|b>/slot.json`. */
export interface SlotMetadata {
  version: string;
  schemaVersion: number;
  minReaderVersion: number;
  source: string;
  stagedAt: number;
  sha256?: string;
  entry: string;
  keeperFingerprint?: string;
  [extra: string]: unknown;
}

/** Pending promotion state persisted in `keeper.json` during handover/probation. */
export interface KeeperPending {
  slot: SlotId;
  version: string;
  from: string;
  pid?: number;
  at: number;
  irreversible?: boolean;
  backupPath?: string;
}

/**
 * Ephemeral handoff record persisted in `0600` `keeper.json` across `keeper-reload` (`execve`)
 * so the replacement keeper can adopt the already-serving daemon child without draining it.
 * Cleared immediately on successful adoption or fallback recovery; `activePid` stays set so
 * `reapRecordedOrphans()` still terminates the child if adoption fails.
 */
export interface KeeperAdopt {
  slot: SlotId;
  version: string;
  pid: number;
  socketPath: string;
  token: string;
  at: number;
  expiresAt: number;
}

/**
 * Persistent keeper state stored in `<slotsDir>/keeper.json` (0600, atomic rename).
 * Unknown top-level keys are preserved across upgrades and downgrades.
 */
export interface KeeperState {
  v: number;
  active: SlotId | null;
  activePid?: number;
  dbMinReaderVersion: number;
  pending?: KeeperPending;
  adopt?: KeeperAdopt;
  served: Record<string, number>;
  failed: FailedVersion[];
  lastHandover?: HandoverMetrics;
  superseded?: SupersededProbation;
  [extra: string]: unknown;
}

const KNOWN_KEEPER_KEYS = new Set<string>([
  'v',
  'active',
  'activePid',
  'dbMinReaderVersion',
  'pending',
  'adopt',
  'served',
  'failed',
  'lastHandover',
  'superseded',
]);

export function otherSlot(slot: SlotId): SlotId {
  return slot === 'a' ? 'b' : 'a';
}

export function isSlotId(value: unknown): value is SlotId {
  return value === 'a' || value === 'b';
}

export function slotDir(slotsDir: string, slot: SlotId): string {
  return join(slotsDir, slot);
}

export function slotMetaPath(slotsDir: string, slot: SlotId): string {
  return join(slotDir(slotsDir, slot), 'slot.json');
}

export function currentSymlinkPath(slotsDir: string): string {
  return join(slotsDir, 'current');
}

export function keeperStatePath(slotsDir: string): string {
  return join(slotsDir, 'keeper.json');
}

export function keeperLockPath(slotsDir: string): string {
  return join(slotsDir, '.lock');
}

/** OS `sun_path` limit (macOS: 103 bytes + NUL; Linux: 107 bytes + NUL). */
export const MAX_UNIX_SOCKET_PATH_BYTES = process.platform === 'darwin' ? 103 : 107;

function canonicalSlotsPath(slotsDir: string): string {
  const abs = resolve(slotsDir);
  const trailing: string[] = [];
  let cur = abs;
  for (;;) {
    try {
      const real = realpathSync(cur);
      return trailing.length > 0 ? join(real, ...trailing.reverse()) : real;
    } catch {
      const parent = dirname(cur);
      if (parent === cur) return abs;
      trailing.push(basename(cur));
      cur = parent;
    }
  }
}

/**
 * Verify that `dir` is a real `0700` directory owned by the current UID (never a symlink)
 * and create it if missing.
 */
export function ensurePrivateSocketDir(dir: string): void {
  const check = (st: ReturnType<typeof lstatSync> | undefined) => {
    if (!st || st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error(`socket directory ${dir} must be a real directory, not a symlink`);
    }
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) {
      throw new Error(`socket directory ${dir} is owned by uid ${st.uid} (expected ${process.getuid()})`);
    }
  };
  try {
    check(lstatSync(dir));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  check(lstatSync(dir));
  try {
    chmodSync(dir, 0o700);
  } catch {
    // Ignore on filesystems that do not support chmod.
  }
}

export interface KeeperSocketPathOptions {
  tmpDir?: string;
  maxBytes?: number;
}

/**
 * Deterministic short-path fallback for keeper AF_UNIX sockets (`keeper.sock` / `adopt.sock`):
 * uses `<slotsDir>/<fileName>` if `<= maxBytes`, else `<tmpdir>/aio-k-<uid>-<hash12>/{k,a}.sock`,
 * falling back to `/tmp/aio-k-<uid>-<hash12>/{k,a}.sock` if `tmpdir()` also exceeds `maxBytes`.
 */
export function resolveKeeperSocketPath(
  slotsDir: string,
  fileName: 'keeper.sock' | 'adopt.sock',
  opts?: KeeperSocketPathOptions,
): string {
  const maxBytes = opts?.maxBytes ?? MAX_UNIX_SOCKET_PATH_BYTES;
  const direct = join(resolve(slotsDir), fileName);
  if (Buffer.byteLength(direct, 'utf8') <= maxBytes) {
    return direct;
  }
  const hash12 = createHash('sha256').update(canonicalSlotsPath(slotsDir)).digest('hex').slice(0, 12);
  const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
  const sub = `aio-k-${uid}-${hash12}`;
  const shortName = fileName === 'adopt.sock' ? 'a.sock' : 'k.sock';
  const tmpBase = opts?.tmpDir ? resolve(opts.tmpDir) : tmpdir();
  const sysTmpCandidate = join(tmpBase, sub, shortName);
  if (Buffer.byteLength(sysTmpCandidate, 'utf8') <= maxBytes) {
    return sysTmpCandidate;
  }
  return join('/tmp', sub, shortName);
}

/** Unix domain socket bound temporarily by a serving child during `keeper-reload` adoption. */
export function keeperAdoptSocketPath(slotsDir: string, opts?: KeeperSocketPathOptions): string {
  return resolveKeeperSocketPath(slotsDir, 'adopt.sock', opts);
}

export function ensureSlotsDir(slotsDir: string): void {
  mkdirSync(slotsDir, { recursive: true, mode: 0o700 });
  try {
    chmodSync(slotsDir, 0o700);
  } catch {
    // Ignore on filesystems that do not support chmod.
  }
}

/** Read `<slotsDir>/current` symlink target as `'a' | 'b'`, or `null` if absent/invalid. */
export function readCurrentSlot(slotsDir: string): SlotId | null {
  let target: string;
  try {
    target = readlinkSync(currentSymlinkPath(slotsDir));
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    if ((err as NodeJS.ErrnoException).code === 'EINVAL') return null;
    throw err;
  }
  const normalized = target.replace(/\/+$/, '');
  if (isSlotId(normalized)) return normalized;
  const base = basename(normalized);
  return isSlotId(base) ? base : null;
}

/** Atomically swap `<slotsDir>/current` to point to `slot` via temp symlink + `renameSync`. */
export function setCurrentSlot(slotsDir: string, slot: SlotId): void {
  ensureSlotsDir(slotsDir);
  const tmpName = `current.tmp.${process.pid}.${randomBytes(4).toString('hex')}`;
  const tmpPath = join(slotsDir, tmpName);
  const finalPath = currentSymlinkPath(slotsDir);
  try {
    symlinkSync(slot, tmpPath);
    renameSync(tmpPath, finalPath);
  } catch (err) {
    try {
      unlinkSync(tmpPath);
    } catch {
      // Best-effort cleanup.
    }
    throw err;
  }
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

function isPositiveInt(v: unknown): v is number {
  return typeof v === 'number' && Number.isInteger(v) && v >= 1;
}

/** Read and validate `<slotsDir>/<slot>/slot.json`, returning `null` if missing or invalid. */
export function readSlotMeta(slotsDir: string, slot: SlotId): SlotMetadata | null {
  let rawText: string;
  try {
    rawText = readFileSync(slotMetaPath(slotsDir, slot), 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return null;
  }
  if (!isPlainObject(parsed)) return null;
  if (
    typeof parsed.version !== 'string' ||
    parsed.version.length === 0 ||
    !isPositiveInt(parsed.schemaVersion) ||
    !isPositiveInt(parsed.minReaderVersion) ||
    typeof parsed.stagedAt !== 'number' ||
    !Number.isFinite(parsed.stagedAt) ||
    typeof parsed.entry !== 'string' ||
    parsed.entry.length === 0
  ) {
    return null;
  }
  const meta: SlotMetadata = {
    ...parsed,
    version: parsed.version,
    schemaVersion: parsed.schemaVersion,
    minReaderVersion: parsed.minReaderVersion,
    source: typeof parsed.source === 'string' ? parsed.source : '',
    stagedAt: parsed.stagedAt,
    entry: parsed.entry,
  };
  if (typeof parsed.sha256 === 'string' && parsed.sha256.length > 0) {
    meta.sha256 = parsed.sha256;
  } else {
    delete meta.sha256;
  }
  if (typeof parsed.keeperFingerprint === 'string' && parsed.keeperFingerprint.length > 0) {
    meta.keeperFingerprint = parsed.keeperFingerprint;
  } else {
    delete meta.keeperFingerprint;
  }
  return meta;
}

/** Atomically write `<slotsDir>/<slot>/slot.json`. */
export function writeSlotMeta(slotsDir: string, slot: SlotId, meta: SlotMetadata): void {
  const dir = slotDir(slotsDir, slot);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const target = slotMetaPath(slotsDir, slot);
  const tmp = join(dir, `.slot.json.tmp.${process.pid}.${randomBytes(4).toString('hex')}`);
  const payload = JSON.stringify(meta, null, 2) + '\n';
  try {
    writeFileSync(tmp, payload, { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, target);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      // Best-effort cleanup.
    }
    throw err;
  }
}

export function defaultKeeperState(): KeeperState {
  return {
    v: KEEPER_STATE_VERSION,
    active: null,
    dbMinReaderVersion: 1,
    served: {},
    failed: [],
  };
}

function readRawKeeperJson(slotsDir: string): Record<string, unknown> | null {
  try {
    const raw = readFileSync(keeperStatePath(slotsDir), 'utf8');
    const parsed: unknown = JSON.parse(raw);
    return isPlainObject(parsed) ? parsed : null;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    if (err instanceof SyntaxError) return null;
    throw err;
  }
}

function parsePending(raw: unknown): KeeperPending | undefined {
  if (!isPlainObject(raw)) return undefined;
  if (
    !isSlotId(raw.slot) ||
    typeof raw.version !== 'string' ||
    raw.version.length === 0 ||
    typeof raw.from !== 'string' ||
    typeof raw.at !== 'number' ||
    !Number.isFinite(raw.at)
  ) {
    return undefined;
  }
  const out: KeeperPending = {
    slot: raw.slot,
    version: raw.version,
    from: raw.from,
    at: raw.at,
  };
  if (isPositiveInt(raw.pid)) out.pid = raw.pid;
  if (typeof raw.irreversible === 'boolean') out.irreversible = raw.irreversible;
  if (typeof raw.backupPath === 'string' && raw.backupPath.length > 0) out.backupPath = raw.backupPath;
  return out;
}

function parseAdopt(raw: unknown): KeeperAdopt | undefined {
  if (!isPlainObject(raw)) return undefined;
  if (
    !isSlotId(raw.slot) ||
    typeof raw.version !== 'string' ||
    raw.version.length === 0 ||
    !isPositiveInt(raw.pid) ||
    typeof raw.socketPath !== 'string' ||
    raw.socketPath.length === 0 ||
    typeof raw.token !== 'string' ||
    raw.token.length === 0 ||
    typeof raw.at !== 'number' ||
    !Number.isFinite(raw.at) ||
    typeof raw.expiresAt !== 'number' ||
    !Number.isFinite(raw.expiresAt)
  ) {
    return undefined;
  }
  return {
    slot: raw.slot,
    version: raw.version,
    pid: raw.pid,
    socketPath: raw.socketPath,
    token: raw.token,
    at: raw.at,
    expiresAt: raw.expiresAt,
  };
}

function parseFailed(raw: unknown): FailedVersion[] {
  if (!Array.isArray(raw)) return [];
  const out: FailedVersion[] = [];
  for (const item of raw) {
    if (!isPlainObject(item)) continue;
    if (
      typeof item.version === 'string' &&
      item.version.length > 0 &&
      typeof item.at === 'number' &&
      Number.isFinite(item.at) &&
      typeof item.stage === 'string' &&
      item.stage.length > 0 &&
      typeof item.reason === 'string' &&
      item.reason.length > 0
    ) {
      out.push({
        version: item.version,
        at: item.at,
        stage: item.stage,
        reason: item.reason,
        ...(typeof item.detail === 'string' && item.detail.length > 0 ? { detail: item.detail } : {}),
      });
    }
  }
  return out;
}

function parseServed(raw: unknown): Record<string, number> {
  if (!isPlainObject(raw)) return {};
  const out: Record<string, number> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === 'number' && Number.isFinite(v)) out[k] = v;
  }
  return out;
}

function parseLastHandover(raw: unknown): HandoverMetrics | undefined {
  if (!isPlainObject(raw)) return undefined;
  const outcomes = new Set(['probation', 'confirmed', 'stepped_back', 'rescued', 'failed', 'degraded', 'superseded']);
  if (
    typeof raw.at !== 'number' ||
    !Number.isFinite(raw.at) ||
    typeof raw.from !== 'string' ||
    typeof raw.to !== 'string' ||
    typeof raw.outcome !== 'string' ||
    !outcomes.has(raw.outcome) ||
    typeof raw.handoverMs !== 'number' ||
    !Number.isFinite(raw.handoverMs) ||
    raw.handoverMs < 0
  ) {
    return undefined;
  }
  const out: HandoverMetrics = {
    at: raw.at,
    from: raw.from,
    to: raw.to,
    outcome: raw.outcome as HandoverMetrics['outcome'],
    handoverMs: raw.handoverMs,
  };
  if (typeof raw.consumerGapMs === 'number' && Number.isFinite(raw.consumerGapMs) && raw.consumerGapMs >= 0) {
    out.consumerGapMs = raw.consumerGapMs;
  }
  if (typeof raw.reason === 'string') out.reason = raw.reason;
  return out;
}

function parseSuperseded(raw: unknown): SupersededProbation | undefined {
  if (!isPlainObject(raw)) return undefined;
  const str = (v: unknown): v is string => typeof v === 'string' && v.length > 0;
  const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
  if (!str(raw.version) || !str(raw.fromVersion) || !str(raw.by) || !num(raw.startedAt) || !num(raw.at)) return undefined;
  return { version: raw.version, fromVersion: raw.fromVersion, by: raw.by, startedAt: raw.startedAt, at: raw.at };
}

/**
 * Read `<slotsDir>/keeper.json`, returning defaults when absent and preserving any unknown
 * top-level keys from newer or older keeper versions.
 */
export function readKeeperState(slotsDir: string): KeeperState {
  const raw = readRawKeeperJson(slotsDir);
  if (!raw) return defaultKeeperState();

  const extras: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (!KNOWN_KEEPER_KEYS.has(k)) extras[k] = v;
  }

  const state: KeeperState = {
    ...extras,
    v: isPositiveInt(raw.v) ? raw.v : KEEPER_STATE_VERSION,
    active: isSlotId(raw.active) ? raw.active : null,
    dbMinReaderVersion: isPositiveInt(raw.dbMinReaderVersion) ? raw.dbMinReaderVersion : 1,
    served: parseServed(raw.served),
    failed: parseFailed(raw.failed),
  };

  if (isPositiveInt(raw.activePid)) state.activePid = raw.activePid;
  const pending = parsePending(raw.pending);
  if (pending) state.pending = pending;
  const adopt = parseAdopt(raw.adopt);
  if (adopt) state.adopt = adopt;
  const lastHandover = parseLastHandover(raw.lastHandover);
  if (lastHandover) state.lastHandover = lastHandover;
  const superseded = parseSuperseded(raw.superseded);
  if (superseded) state.superseded = superseded;

  return state;
}

/**
 * Atomically write `<slotsDir>/keeper.json` with mode `0600` (temp file + `renameSync`),
 * preserving any unknown top-level keys already on disk or on `state`.
 */
export function writeKeeperState(slotsDir: string, state: KeeperState): void {
  ensureSlotsDir(slotsDir);
  const existing = readRawKeeperJson(slotsDir);
  const merged: Record<string, unknown> = {};

  // Preserve unknown top-level keys from disk first.
  if (existing) {
    for (const [k, v] of Object.entries(existing)) {
      if (!KNOWN_KEEPER_KEYS.has(k)) merged[k] = v;
    }
  }
  // Overlay any unknown top-level keys carried on `state`.
  for (const [k, v] of Object.entries(state)) {
    if (!KNOWN_KEEPER_KEYS.has(k) && v !== undefined) merged[k] = v;
  }

  // Write known keys cleanly (omitting undefined optionals).
  merged.v = isPositiveInt(state.v) ? state.v : KEEPER_STATE_VERSION;
  merged.active = isSlotId(state.active) ? state.active : null;
  if (isPositiveInt(state.activePid)) merged.activePid = state.activePid;
  merged.dbMinReaderVersion = isPositiveInt(state.dbMinReaderVersion) ? state.dbMinReaderVersion : 1;
  if (state.pending) merged.pending = state.pending;
  if (state.adopt) merged.adopt = state.adopt;
  merged.served = state.served ?? {};
  merged.failed = state.failed ?? [];
  if (state.lastHandover) merged.lastHandover = state.lastHandover;
  if (state.superseded) merged.superseded = state.superseded;

  const target = keeperStatePath(slotsDir);
  const tmp = join(slotsDir, `.keeper.json.tmp.${process.pid}.${randomBytes(4).toString('hex')}`);
  const payload = JSON.stringify(merged, null, 2) + '\n';
  try {
    writeFileSync(tmp, payload, { encoding: 'utf8', mode: 0o600 });
    try {
      chmodSync(tmp, 0o600);
    } catch {
      // Ignore on unsupported filesystems.
    }
    renameSync(tmp, target);
  } catch (err) {
    try {
      unlinkSync(tmp);
    } catch {
      // Best-effort cleanup.
    }
    throw err;
  }
}

/** Record a failed version in `state.failed`, replacing any previous entry for the same version. */
export function recordFailedVersion(state: KeeperState, entry: FailedVersion): void {
  const idx = state.failed.findIndex((f) => f.version === entry.version);
  if (idx >= 0) {
    state.failed[idx] = entry;
  } else {
    state.failed.push(entry);
  }
}

/** Remove a version from `state.failed` (e.g., once it confirms probation). */
export function clearFailedVersion(state: KeeperState, version: string): void {
  state.failed = state.failed.filter((f) => f.version !== version);
}

/**
 * A version that passed probation supersedes every quarantine of an older (or equal) version: the host runs newer
 * code than the one that failed, so keeping the old record would show a stale quarantine forever.
 */
export function clearFailedVersionsUpTo(state: KeeperState, version: string): void {
  state.failed = state.failed.filter((f) => {
    try {
      return compareSemver(f.version, version) > 0;
    } catch {
      return f.version !== version;
    }
  });
}

/** Look up a quarantined version in `state.failed`. */
export function findFailedVersion(state: KeeperState, version: string): FailedVersion | undefined {
  return state.failed.find((f) => f.version === version);
}

// ---- O_EXCL staging/promotion lock (<slotsDir>/.lock) --------------------

export class SlotsLockError extends Error {
  readonly code = 'lock_held' as const;
  readonly holderPid?: number;
  readonly startedAt?: number;
  constructor(message: string, holderPid?: number, startedAt?: number) {
    super(message);
    this.name = 'SlotsLockError';
    this.holderPid = holderPid;
    this.startedAt = startedAt;
  }
}

export interface SlotsLockOptions {
  /** Treat lock older than this as stale (default 30_000 ms). */
  staleAfterMs?: number;
  /** Maximum time to wait for a live lock holder before failing (default 3_000 ms). */
  waitTimeoutMs?: number;
  /** Polling interval while waiting (default 25 ms). */
  pollMs?: number;
  /** Override clock for tests. */
  now?: () => number;
  /** Override PID liveness probe for tests. */
  isPidAlive?: (pid: number) => boolean;
}

export interface SlotsLockHandle {
  readonly path: string;
  readonly ino: number;
  readonly token: string;
  release(): void;
}

/** Probe POSIX PID state (`'alive'`, `'dead'` on `ESRCH`, `'eperm'` on `EPERM`). */
export function probePidState(pid: number): 'alive' | 'dead' | 'eperm' {
  if (!Number.isInteger(pid) || pid <= 0) return 'dead';
  try {
    process.kill(pid, 0);
    return 'alive';
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ESRCH') return 'dead';
    if (code === 'EPERM') return 'eperm';
    return 'dead';
  }
}

/** Check whether a POSIX process ID currently exists (`ESRCH` => false, `EPERM` => true). */
export function isPidAlive(pid: number): boolean {
  const s = probePidState(pid);
  return s === 'alive' || s === 'eperm';
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

interface LockFileSnapshot {
  dev: number;
  ino: number;
  mtimeMs: number;
  raw: string;
  pid?: number;
  startedAt?: number;
  token?: string;
  fingerprint: string;
}

const MAX_LOCK_FILE_BYTES = 16 * 1024;

function computeLockFingerprint(dev: number, ino: number, raw: string): string {
  return createHash('sha256').update(`${dev}:${ino}:${raw}`).digest('hex').slice(0, 24);
}

/**
 * Atomically read a lock file's `(dev, ino, mtimeMs)` and content from the same open file
 * descriptor (`O_NOFOLLOW`), avoiding path-based `lstatSync` + `readFileSync` TOCTOU races.
 */
function readLockFileSnapshot(filePath: string): LockFileSnapshot | null {
  const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0);
  let fd: number;
  try {
    fd = openSync(filePath, flags);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return null;
    if (code === 'ELOOP') {
      try {
        const st = lstatSync(filePath);
        return {
          dev: st.dev,
          ino: st.ino,
          mtimeMs: st.mtimeMs,
          raw: '',
          fingerprint: computeLockFingerprint(st.dev, st.ino, ''),
        };
      } catch (statErr) {
        if ((statErr as NodeJS.ErrnoException).code === 'ENOENT') return null;
        return null;
      }
    }
    return null;
  }

  let st: ReturnType<typeof fstatSync>;
  let raw = '';
  try {
    st = fstatSync(fd);
    const buf = Buffer.allocUnsafe(MAX_LOCK_FILE_BYTES);
    let offset = 0;
    while (offset < buf.length) {
      const n = readSync(fd, buf, offset, buf.length - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    raw = buf.subarray(0, offset).toString('utf8');
  } catch {
    return null;
  } finally {
    try {
      closeSync(fd);
    } catch {
      // Ignore close error.
    }
  }

  let pid: number | undefined;
  let startedAt: number | undefined;
  let token: string | undefined;
  const trimmed = raw.trim();
  if (trimmed.length > 0) {
    try {
      const obj: unknown = JSON.parse(trimmed);
      if (isPlainObject(obj)) {
        if (isPositiveInt(obj.pid)) pid = obj.pid;
        if (typeof obj.startedAt === 'number' && Number.isFinite(obj.startedAt)) startedAt = obj.startedAt;
        if (typeof obj.token === 'string' && obj.token.length > 0) token = obj.token;
      }
    } catch {
      // Corrupt or partially written lock file; handled by caller via grace window.
    }
  }

  return {
    dev: st.dev,
    ino: st.ino,
    mtimeMs: st.mtimeMs,
    raw,
    pid,
    startedAt,
    token,
    fingerprint: computeLockFingerprint(st.dev, st.ino, raw),
  };
}

function lockSnapshotsMatch(actual: LockFileSnapshot, expected: Pick<LockFileSnapshot, 'dev' | 'ino' | 'raw' | 'token'>): boolean {
  if (actual.dev !== expected.dev || actual.ino !== expected.ino) return false;
  if (expected.token !== undefined) {
    return actual.token === expected.token;
  }
  return actual.raw === expected.raw;
}

function lockReapPath(slotsDir: string, fingerprint: string): string {
  return join(slotsDir, `.lock.reap.${fingerprint}`);
}

/**
 * Unlink `lockFile` ONLY if it still represents the exact lock instance `expected`
 * (matching `(dev, ino)` AND unique `token` / exact content — immune to immediate inode reuse
 * on ext4), serialized via a per-instance `O_EXCL` claim file so concurrent stale recoverers
 * and a waking stale holder's `release()` cannot race to unlink a newly acquired live lock.
 */
function tryUnlinkLockIfMatching(
  slotsDir: string,
  lockFile: string,
  expected: Pick<LockFileSnapshot, 'dev' | 'ino' | 'raw' | 'token' | 'fingerprint'>,
  opts: {
    mode: 'release' | 'recover';
    nowFn: () => number;
    aliveFn?: (pid: number) => boolean;
    staleAfterMs?: number;
  },
): boolean {
  const before = readLockFileSnapshot(lockFile);
  if (!before) return opts.mode === 'recover';
  if (!lockSnapshotsMatch(before, expected)) return false;

  const reapFile = lockReapPath(slotsDir, expected.fingerprint);
  let reapAcquired = false;
  try {
    const reapFd = openSync(reapFile, 'wx', 0o600);
    reapAcquired = true;
    try {
      const claim = JSON.stringify({ pid: process.pid, startedAt: opts.nowFn() }) + '\n';
      writeSync(reapFd, claim, undefined, 'utf8');
    } finally {
      closeSync(reapFd);
    }
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'EEXIST' && opts.mode === 'recover') {
      // Clean up a crashed reaper's claim file if its PID is dead or it has expired.
      const reapSnap = readLockFileSnapshot(reapFile);
      if (reapSnap) {
        const now = opts.nowFn();
        const reapStaleMs = Math.min(5_000, Math.max(500, opts.staleAfterMs ?? DEFAULT_LOCK_STALE_MS));
        const reapDead =
          (reapSnap.pid !== undefined && opts.aliveFn !== undefined && !opts.aliveFn(reapSnap.pid)) ||
          (reapSnap.startedAt !== undefined && now - reapSnap.startedAt > reapStaleMs) ||
          (reapSnap.pid === undefined && now - reapSnap.mtimeMs > 500);
        if (reapDead) {
          const checkAgain = readLockFileSnapshot(reapFile);
          if (checkAgain && lockSnapshotsMatch(checkAgain, reapSnap)) {
            try {
              unlinkSync(reapFile);
            } catch {
              // Another process already removed it.
            }
          }
        }
      }
    }
    return false;
  }

  try {
    const fresh = readLockFileSnapshot(lockFile);
    if (!fresh) return opts.mode === 'recover';
    if (!lockSnapshotsMatch(fresh, expected)) return false;
    try {
      unlinkSync(lockFile);
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return opts.mode === 'recover';
      return false;
    }
  } finally {
    if (reapAcquired) {
      try {
        unlinkSync(reapFile);
      } catch {
        // Best-effort cleanup.
      }
    }
  }
}

/**
 * Acquire the `O_EXCL` staging/promotion `.lock` in `<slotsDir>` (`0600`), recovering stale
 * locks (dead PID `ESRCH` or age > `staleAfterMs`) via identity-verified (`dev`, `ino`, unique
 * `token`/content) and claim-serialized unlink so inode reuse (e.g. on ext4) cannot delete a
 * live holder's lock.
 */
export async function acquireSlotsLock(slotsDir: string, opts: SlotsLockOptions = {}): Promise<SlotsLockHandle> {
  ensureSlotsDir(slotsDir);
  const lockFile = keeperLockPath(slotsDir);
  const staleAfterMs = opts.staleAfterMs ?? DEFAULT_LOCK_STALE_MS;
  const waitTimeoutMs = opts.waitTimeoutMs ?? DEFAULT_LOCK_WAIT_MS;
  const pollMs = opts.pollMs ?? 25;
  const nowFn = opts.now ?? Date.now;
  const aliveFn = opts.isPidAlive ?? isPidAlive;
  const deadline = nowFn() + waitTimeoutMs;

  let lastHolderPid: number | undefined;
  let lastStartedAt: number | undefined;

  for (;;) {
    try {
      const fd = openSync(lockFile, 'wx', 0o600);
      let dev: number;
      let ino: number;
      const token = randomBytes(16).toString('hex');
      const body = JSON.stringify({ pid: process.pid, startedAt: nowFn(), token }) + '\n';
      try {
        writeSync(fd, body, undefined, 'utf8');
        const st = fstatSync(fd);
        dev = st.dev;
        ino = st.ino;
      } catch (writeErr) {
        try {
          closeSync(fd);
        } catch {
          // Ignore close error.
        }
        throw writeErr;
      }
      try {
        chmodSync(lockFile, 0o600);
      } catch {
        // Ignore on unsupported filesystems.
      }
      const expected = {
        dev,
        ino,
        raw: body,
        token,
        fingerprint: computeLockFingerprint(dev, ino, body),
      };
      let released = false;
      return {
        path: lockFile,
        ino,
        token,
        release() {
          if (released) return;
          released = true;
          try {
            tryUnlinkLockIfMatching(slotsDir, lockFile, expected, {
              mode: 'release',
              nowFn,
            });
          } finally {
            // Keep the open fd until after release finishes so the kernel cannot reuse `ino`
            // while this handle is still live.
            try {
              closeSync(fd);
            } catch {
              // Ignore close error.
            }
          }
        },
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
    }

    // Lock exists: atomically inspect metadata, token, and `(dev, ino)` from a single open fd.
    const snap = readLockFileSnapshot(lockFile);
    if (!snap) continue;

    const currentNow = nowFn();
    let stale = false;

    if (snap.pid !== undefined && snap.startedAt !== undefined) {
      lastHolderPid = snap.pid;
      lastStartedAt = snap.startedAt;
      const age = currentNow - snap.startedAt;
      if (!aliveFn(snap.pid) || age > staleAfterMs) {
        stale = true;
      }
    } else {
      // Unparseable/empty lock file: allow a short write window (500 ms) before treating as stale.
      const fileAge = currentNow - snap.mtimeMs;
      if (fileAge > Math.min(500, staleAfterMs)) {
        stale = true;
      }
    }

    if (stale) {
      if (
        tryUnlinkLockIfMatching(slotsDir, lockFile, snap, {
          mode: 'recover',
          nowFn,
          aliveFn,
          staleAfterMs,
        })
      ) {
        continue;
      }
    }

    if (currentNow >= deadline) {
      const detail = lastHolderPid !== undefined ? ` (held by pid ${lastHolderPid})` : '';
      throw new SlotsLockError(`slots lock ${lockFile} is busy${detail}`, lastHolderPid, lastStartedAt);
    }

    await sleep(Math.min(pollMs, Math.max(1, deadline - currentNow)));
  }
}

/** Run `fn` while holding `<slotsDir>/.lock`. */
export async function withSlotsLock<T>(
  slotsDir: string,
  fn: () => Promise<T> | T,
  opts?: SlotsLockOptions,
): Promise<T> {
  const lock = await acquireSlotsLock(slotsDir, opts);
  try {
    return await fn();
  } finally {
    lock.release();
  }
}

// ---- Schema compatibility gate & orphan reaping (`settle`) ---------------

export type StepBackGateResult =
  | { ok: true }
  | { ok: false; code: 'no_standby_slot' | 'incompatible_rollback_schema'; reason: string };

/** Check whether stepping back to `targetMeta` is schema-safe and permitted. */
export function checkStepBackCompatibility(opts: {
  dbMinReaderVersion: number;
  targetSlot: SlotId;
  targetMeta: SlotMetadata | null;
  irreversible?: boolean;
}): StepBackGateResult {
  if (opts.irreversible) {
    return {
      ok: false,
      code: 'incompatible_rollback_schema',
      reason: 'update was applied with --allow-irreversible-migration; automatic step-back is disabled',
    };
  }
  if (!opts.targetMeta) {
    return {
      ok: false,
      code: 'no_standby_slot',
      reason: `standby slot ${opts.targetSlot} is not staged`,
    };
  }
  if (opts.dbMinReaderVersion > opts.targetMeta.schemaVersion) {
    return {
      ok: false,
      code: 'incompatible_rollback_schema',
      reason: `database requires schema reader >= ${opts.dbMinReaderVersion}, but slot ${opts.targetSlot} (${opts.targetMeta.version}) supports up to ${opts.targetMeta.schemaVersion}`,
    };
  }
  return { ok: true };
}

export interface PidIdentity {
  pgid: number;
  comm: string;
  args: string;
}

export interface ReapOrphanOptions {
  /** Wait for orphan self-drain exit before sending SIGTERM (default 5_000 ms). */
  selfDrainWaitMs?: number;
  /** Wait after SIGTERM before sending process-group SIGKILL (default 3_000 ms). */
  sigtermWaitMs?: number;
  /** Wait after SIGKILL for PID to disappear (default 2_000 ms). */
  sigkillWaitMs?: number;
  /** Polling interval (default 25 ms). */
  pollMs?: number;
  /** Injectable liveness probe for tests. */
  isPidAlive?: (pid: number) => boolean;
  /** Injectable signal sender for tests. */
  sendSignal?: (pid: number, signal: NodeJS.Signals) => void;
  /** Injectable process identity / PGID lookup for tests. */
  inspectPid?: (pid: number) => PidIdentity | null;
  /** Injectable own PGID for tests. */
  ownPgid?: number | null;
  /** Optional `/proc` root override (used on Linux / tests without `ps`). */
  procRoot?: string;
  /** Optional predicate to verify an orphan PID is an expected program process before signaling. */
  isExpectedProcess?: (pid: number, cmdline: string, comm?: string) => boolean;
}

export interface ReapResult {
  pid: number;
  outcome: 'already_gone' | 'self_drained' | 'sigterm' | 'sigkill' | 'still_alive';
}

function defaultSendSignal(pid: number, signal: NodeJS.Signals): void {
  process.kill(pid, signal);
}

/**
 * Read PGID, command name, and command-line args for `pid` directly from Linux procfs
 * (`<procRoot>/<pid>/stat` and `<procRoot>/<pid>/cmdline`), requiring no external `ps` binary.
 * Returns `null` if the process is absent or unreadable.
 */
export function inspectPidFromProc(pid: number, procRoot = '/proc', allowPid1 = false): PidIdentity | null {
  if (!Number.isInteger(pid) || (allowPid1 ? pid < 1 : pid <= 1)) return null;
  let statRaw: string;
  try {
    statRaw = readFileSync(join(procRoot, String(pid), 'stat'), 'utf8');
  } catch {
    return null;
  }
  // Per proc(5), `<comm>` is enclosed in `(` and `)` and may itself contain spaces or parentheses.
  const openParen = statRaw.indexOf('(');
  const closeParen = statRaw.lastIndexOf(')');
  if (openParen < 0 || closeParen <= openParen) return null;

  const comm = statRaw.slice(openParen + 1, closeParen);
  const after = statRaw.slice(closeParen + 1).trim();
  if (!after) return null;
  const fields = after.split(/\s+/);
  // Fields after `(<comm>)`: [0]=state, [1]=ppid, [2]=pgrp
  const state = fields[0];
  // A zombie (`Z`) or dead (`X`/`x`) process has already exited and released all FDs/locks.
  if (!allowPid1 && (state === 'Z' || state === 'X' || state === 'x')) return null;
  const pgid = Number(fields[2]);
  if (!Number.isInteger(pgid) || pgid <= 0) return null;

  let args = '';
  try {
    const cmdRaw = readFileSync(join(procRoot, String(pid), 'cmdline'), 'utf8');
    const parts = cmdRaw.split('\0').filter((p) => p.length > 0);
    args = parts.join(' ').trim();
  } catch {
    // Kernel threads or transient EACCES: fall back to comm.
  }

  return {
    pgid,
    comm,
    args: args || comm,
  };
}

/** Read own PGID from Linux procfs (`allowPid1 = true` for container PID 1 keepers). */
export function readOwnPgidFromProc(procRoot = '/proc', pid = process.pid): number | null {
  const identity = inspectPidFromProc(pid, procRoot, true);
  return identity ? identity.pgid : null;
}

/**
 * Query POSIX PGID, command name, and args for `pid`.
 * Uses `/proc` directly on Linux (works in slim containers without `ps`), and `ps` elsewhere.
 * Returns `null` if not found.
 */
export function defaultInspectPid(
  pid: number,
  opts?: { platform?: NodeJS.Platform; procRoot?: string },
): PidIdentity | null {
  if (!Number.isInteger(pid) || pid <= 1) return null;
  if (opts?.procRoot !== undefined) {
    return inspectPidFromProc(pid, opts.procRoot);
  }
  const platform = opts?.platform ?? process.platform;
  if (platform === 'linux' && existsSync('/proc')) {
    return inspectPidFromProc(pid, '/proc');
  }
  try {
    const out = execFileSync('ps', ['-o', 'state=,pgid=,comm=,args=', '-p', String(pid)], {
      encoding: 'utf8',
      timeout: 2_000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (!out) return null;
    const line = out.split('\n')[0]?.trim() ?? '';
    const match = /^(\S+)\s+(\d+)\s+(\S+)(?:\s+(.*))?$/.exec(line);
    if (!match) return null;
    const state = match[1] ?? '';
    if (state.startsWith('Z') || state.startsWith('X')) return null;
    const pgid = Number(match[2]);
    if (!Number.isInteger(pgid) || pgid <= 0) return null;
    return {
      pgid,
      comm: match[3] ?? '',
      args: match[4] ?? match[3] ?? '',
    };
  } catch {
    return null;
  }
}

export function getOwnPgid(opts?: { platform?: NodeJS.Platform; procRoot?: string; pid?: number }): number | null {
  const pid = opts?.pid ?? process.pid;
  if (opts?.procRoot !== undefined) {
    return readOwnPgidFromProc(opts.procRoot, pid);
  }
  const platform = opts?.platform ?? process.platform;
  if (platform === 'linux' && existsSync('/proc')) {
    return readOwnPgidFromProc('/proc', pid);
  }
  try {
    const out = execFileSync('ps', ['-o', 'pgid=', '-p', String(pid)], {
      encoding: 'utf8',
      timeout: 2_000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    const pgid = Number(out.split('\n')[0]?.trim() ?? '');
    return Number.isInteger(pgid) && pgid > 0 ? pgid : null;
  } catch {
    return null;
  }
}

export function isLikelyDaemonProcess(identity: PidIdentity): boolean {
  const firstArg = identity.args.trim().split(/\s+/)[0] ?? '';
  const pattern = /(?:^|\/)(?:node|nodejs|aio)(?:\b|$)/i;
  return pattern.test(identity.comm) || pattern.test(firstArg);
}

/**
 * Check whether an owned PID is actively running (not exited and not a `Z`/`X` zombie) on both
 * Linux (`/proc`) and non-Linux (`ps`).
 *
 * Fast-paths `probePidState(pid) !== 'alive'` with zero subprocess spawns. When `ps` fails to
 * spawn (`ENOENT`/`EPERM`/timeout) while `kill(pid, 0)` still succeeds, returns `true`
 * conservatively so single-writer fencing (`TS-1`) is never bypassed.
 */
export function isPidRunningNonZombie(
  pid: number,
  opts?: { platform?: NodeJS.Platform; procRoot?: string },
): boolean {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  if (probePidState(pid) !== 'alive') return false;

  const effectiveProcRoot =
    opts?.procRoot ??
    ((opts?.platform ?? process.platform) === 'linux' && existsSync('/proc') ? '/proc' : undefined);
  if (effectiveProcRoot !== undefined) {
    return inspectPidFromProc(pid, effectiveProcRoot) !== null;
  }

  try {
    const out = execFileSync('ps', ['-o', 'state=', '-p', String(pid)], {
      encoding: 'utf8',
      timeout: 2_000,
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
    if (!out) return false;
    const state = out.split('\n')[0]?.trim() ?? '';
    if (!state || state.startsWith('Z') || state.startsWith('X')) return false;
    return true;
  } catch (err) {
    const execErr = err as { status?: number | null; code?: string };
    // `ps -p <pid>` exits with status 1 when the process does not exist.
    if (execErr.status === 1) return false;
    // Failed to spawn `ps` (ENOENT/EPERM/timeout): stay conservative while kill(pid, 0) succeeded.
    return true;
  }
}

function sendSignalSafely(
  pid: number,
  signal: NodeJS.Signals,
  useGroupKill: boolean,
  send: (target: number, sig: NodeJS.Signals) => void,
): 'sent' | 'eperm' {
  if (pid <= 1 || pid === process.pid || pid === process.ppid) return 'sent';
  if (signal === 'SIGKILL' && useGroupKill) {
    try {
      send(-pid, 'SIGKILL');
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'EPERM') return 'eperm';
      if (code === 'ESRCH') {
        try {
          send(pid, 'SIGKILL');
        } catch (err2) {
          if ((err2 as NodeJS.ErrnoException).code === 'EPERM') return 'eperm';
        }
      }
    }
    return 'sent';
  }
  try {
    send(pid, signal);
    return 'sent';
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'EPERM') return 'eperm';
    return 'sent';
  }
}

async function waitUntilGone(
  pid: number,
  timeoutMs: number,
  pollMs: number,
  aliveFn: (p: number) => boolean,
): Promise<boolean> {
  if (!aliveFn(pid)) return true;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await sleep(Math.min(pollMs, Math.max(1, deadline - Date.now())));
    if (!aliveFn(pid)) return true;
  }
  return !aliveFn(pid);
}

/**
 * Wait for a surviving orphan daemon PID (from `activePid` or `pending.pid`) to self-drain,
 * escalating `SIGTERM` -> `process.kill(-pid, 'SIGKILL')` and verifying it is gone.
 *
 * Safety guards:
 * - Never signals `pid <= 1`, `process.pid`, `process.ppid`, or the keeper's own PGID.
 * - Treats `EPERM` (PID reused by another UID) as not-our-orphan (`'already_gone'`).
 * - Verifies PGID and process identity (detached node/aio process) before signaling,
 *   and only sends `-pid` `SIGKILL` when `pgid === pid && pgid !== ownPgid`.
 */
export async function reapOrphanPid(pid: number, opts: ReapOrphanOptions = {}): Promise<ReapResult> {
  // Never signal init/broadcast (<= 1), self, or parent process.
  if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid || pid === process.ppid) {
    return { pid, outcome: 'already_gone' };
  }

  const send = opts.sendSignal ?? defaultSendSignal;
  const pollMs = opts.pollMs ?? 25;
  const selfDrainWaitMs = opts.selfDrainWaitMs ?? DEFAULT_ORPHAN_SELF_DRAIN_MS;
  const sigtermWaitMs = opts.sigtermWaitMs ?? DEFAULT_ORPHAN_SIGTERM_MS;
  const sigkillWaitMs = opts.sigkillWaitMs ?? DEFAULT_ORPHAN_SIGKILL_MS;

  // Treat EPERM as another UID's process (not our orphan), and treat exited / zombie (`Z`/`X`)
  // processes as gone on BOTH Linux (`/proc`) and non-Linux (`ps`), because `kill(pid, 0)` still
  // succeeds on a zombie even though it has released all FDs and locks.
  const effectiveProcRoot =
    opts.procRoot ?? (process.platform === 'linux' && existsSync('/proc') ? '/proc' : undefined);
  const ownedAliveFn =
    opts.isPidAlive ??
    ((p: number) =>
      isPidRunningNonZombie(p, effectiveProcRoot !== undefined ? { procRoot: effectiveProcRoot } : undefined));

  if (!ownedAliveFn(pid)) {
    return { pid, outcome: 'already_gone' };
  }

  // Verify PGID and process identity before waiting or signaling.
  const inspectFn =
    opts.inspectPid ??
    (opts.procRoot !== undefined
      ? (p: number) => inspectPidFromProc(p, opts.procRoot)
      : defaultInspectPid);
  const identity = inspectFn(pid);
  if (!identity) {
    return { pid, outcome: 'already_gone' };
  }

  const ownPgid =
    opts.ownPgid !== undefined
      ? opts.ownPgid
      : opts.procRoot !== undefined
        ? readOwnPgidFromProc(opts.procRoot)
        : getOwnPgid();
  if (ownPgid !== null && identity.pgid === ownPgid) {
    // Never signal our own process group or a process sharing the keeper's PGID.
    return { pid, outcome: 'already_gone' };
  }
  const isExpected =
    opts.isExpectedProcess ??
    ((p: number, cmdline: string, comm = '') => isLikelyDaemonProcess({ pgid: p, comm, args: cmdline }));

  if (!isExpected(pid, identity.args, identity.comm)) {
    // PID was reused by an unrelated process; refuse to signal it.
    return { pid, outcome: 'already_gone' };
  }

  const useGroupKill = identity.pgid === pid && (ownPgid === null || identity.pgid !== ownPgid);

  if (await waitUntilGone(pid, selfDrainWaitMs, pollMs, ownedAliveFn)) {
    return { pid, outcome: 'self_drained' };
  }

  if (sendSignalSafely(pid, 'SIGTERM', false, send) === 'eperm') {
    return { pid, outcome: 'already_gone' };
  }
  if (await waitUntilGone(pid, sigtermWaitMs, pollMs, ownedAliveFn)) {
    return { pid, outcome: 'sigterm' };
  }

  // Re-verify PGID & identity right before SIGKILL in case of rapid PID reuse.
  const identityBeforeKill = inspectFn(pid);
  if (
    !identityBeforeKill ||
    (ownPgid !== null && identityBeforeKill.pgid === ownPgid) ||
    !isExpected(pid, identityBeforeKill.args, identityBeforeKill.comm)
  ) {
    return { pid, outcome: 'already_gone' };
  }
  const canGroupKillNow =
    useGroupKill && identityBeforeKill.pgid === pid && (ownPgid === null || identityBeforeKill.pgid !== ownPgid);

  if (sendSignalSafely(pid, 'SIGKILL', canGroupKillNow, send) === 'eperm') {
    return { pid, outcome: 'already_gone' };
  }
  if (await waitUntilGone(pid, sigkillWaitMs, pollMs, ownedAliveFn)) {
    return { pid, outcome: 'sigkill' };
  }

  return { pid, outcome: 'still_alive' };
}

/**
 * Reap any surviving orphan PIDs recorded in `keeper.json` (`activePid` / `pending.pid`)
 * and clear the stale PID fields once confirmed gone.
 */
export async function reapRecordedOrphans(
  slotsDir: string,
  opts: ReapOrphanOptions = {},
): Promise<{ reaped: ReapResult[]; state: KeeperState; failedPid?: number }> {
  ensureSlotsDir(slotsDir);
  const state = readKeeperState(slotsDir);
  const pidsToReap = new Set<number>();
  if (isPositiveInt(state.activePid)) pidsToReap.add(state.activePid);
  if (state.pending && isPositiveInt(state.pending.pid)) pidsToReap.add(state.pending.pid);

  const reaped: ReapResult[] = [];
  for (const pid of pidsToReap) {
    const res = await reapOrphanPid(pid, opts);
    reaped.push(res);
    if (res.outcome === 'still_alive') {
      return { reaped, state, failedPid: pid };
    }
  }

  if (state.activePid !== undefined || state.pending?.pid !== undefined) {
    delete state.activePid;
    if (state.pending) delete state.pending.pid;
    writeKeeperState(slotsDir, state);
  }
  return { reaped, state };
}

export interface SettleOptions extends ReapOrphanOptions {
  /** Override clock for tests. */
  now?: () => number;
  /** How the keeper before this one ended (`describeKeeperEnd`): kept with a release marked failed because it died. */
  previousKeeper?: string;
}

export type SettleDecision =
  | {
      action: 'start_steady';
      slot: SlotId;
      meta: SlotMetadata;
      state: KeeperState;
      reaped: ReapResult[];
      failedPending?: KeeperPending;
    }
  | {
      action: 'resume_probation';
      slot: SlotId;
      meta: SlotMetadata;
      pending: KeeperPending;
      state: KeeperState;
      reaped: ReapResult[];
    }
  | {
      action: 'degraded';
      slot: SlotId | null;
      reason: string;
      backupPath?: string;
      state: KeeperState;
      reaped: ReapResult[];
      failedPending?: KeeperPending;
    };

/**
 * Reconcile on-disk `slots/current` and `keeper.json` on keeper startup:
 * 1. Reap any surviving orphan `activePid` / `pending.pid` before starting any slot (`TS-8`).
 * 2. Reversible pending (`pending.slot !== currentSlot`): mark `pending.version` failed
 *    (`keeper_died_during_probation`), clear `pending`, verify `dbMinReaderVersion <= currentSlot.schemaVersion`.
 * 3. Irreversible pending (`pending.slot === currentSlot` and `pending.irreversible`): keep `pending`
 *    and resume probation on the new slot.
 */
export async function settle(slotsDir: string, opts: SettleOptions = {}): Promise<SettleDecision> {
  ensureSlotsDir(slotsDir);
  const nowFn = opts.now ?? Date.now;
  // 1. Collect and reap any recorded orphan PIDs before touching any slot.
  const { reaped, state, failedPid } = await reapRecordedOrphans(slotsDir, opts);
  const currentSlot = readCurrentSlot(slotsDir);
  if (failedPid !== undefined) {
    return {
      action: 'degraded',
      slot: currentSlot,
      reason: `orphan daemon pid ${failedPid} could not be terminated`,
      backupPath: state.pending?.backupPath,
      state,
      reaped,
    };
  }

  // 2. Reconcile `pending` against `slots/current`.
  let failedPending: KeeperPending | undefined;
  let lastBackupPath = state.pending?.backupPath;

  if (state.pending) {
    const pending = state.pending;
    if (pending.slot !== currentSlot) {
      // Reversible update crashed mid-probation: quarantine candidate and boot `currentSlot`.
      failedPending = pending;
      recordFailedVersion(state, {
        version: pending.version,
        at: nowFn(),
        stage: 'probation',
        reason: 'keeper_died_during_probation',
        ...(opts.previousKeeper ? { detail: opts.previousKeeper } : {}),
      });
      state.lastHandover = {
        at: nowFn(),
        from: pending.from,
        to: pending.version,
        outcome: 'stepped_back',
        handoverMs: 0,
        reason: 'keeper_died_during_probation',
      };
      delete state.pending;
    } else if (pending.irreversible) {
      // Irreversible migration flipped `slots/current` at cutover: resume probation on `currentSlot`.
      const meta = currentSlot ? readSlotMeta(slotsDir, currentSlot) : null;
      state.active = currentSlot;
      writeKeeperState(slotsDir, state);
      if (!currentSlot || !meta) {
        return {
          action: 'degraded',
          slot: currentSlot,
          reason: `irreversible pending slot ${pending.slot} metadata is missing`,
          backupPath: pending.backupPath,
          state,
          reaped,
        };
      }
      if (state.dbMinReaderVersion > meta.schemaVersion) {
        return {
          action: 'degraded',
          slot: currentSlot,
          reason: `dbMinReaderVersion (${state.dbMinReaderVersion}) exceeds slot ${currentSlot} (${meta.version}) schemaVersion (${meta.schemaVersion})`,
          backupPath: pending.backupPath,
          state,
          reaped,
        };
      }
      return {
        action: 'resume_probation',
        slot: currentSlot,
        meta,
        pending,
        state,
        reaped,
      };
    } else {
      // `slots/current` already points to `pending.slot` on a reversible update (crash right after swap).
      state.served[pending.version] = nowFn();
      clearFailedVersionsUpTo(state, pending.version);
      delete state.pending;
    }
  }

  // 3. Validate target `currentSlot` and schema compatibility gate (`TS-7`).
  state.active = currentSlot;
  if (!currentSlot) {
    writeKeeperState(slotsDir, state);
    return {
      action: 'degraded',
      slot: null,
      reason: 'no active slot: slots/current symlink is missing',
      backupPath: lastBackupPath,
      state,
      reaped,
      failedPending,
    };
  }

  const meta = readSlotMeta(slotsDir, currentSlot);
  if (!meta) {
    writeKeeperState(slotsDir, state);
    return {
      action: 'degraded',
      slot: currentSlot,
      reason: `active slot ${currentSlot} is missing valid slot.json metadata`,
      backupPath: lastBackupPath,
      state,
      reaped,
      failedPending,
    };
  }

  if (state.dbMinReaderVersion > meta.schemaVersion) {
    writeKeeperState(slotsDir, state);
    return {
      action: 'degraded',
      slot: currentSlot,
      reason: `dbMinReaderVersion (${state.dbMinReaderVersion}) exceeds slot ${currentSlot} (${meta.version}) schemaVersion (${meta.schemaVersion}); restore backup before booting`,
      backupPath: lastBackupPath,
      state,
      reaped,
      failedPending,
    };
  }

  writeKeeperState(slotsDir, state);
  return {
    action: 'start_steady',
    slot: currentSlot,
    meta,
    state,
    reaped,
    failedPending,
  };
}
