import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  accessSync,
  closeSync,
  constants as fsConstants,
  cpSync,
  createReadStream,
  createWriteStream,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { once } from 'node:events';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, posix, relative, resolve } from 'node:path';
import { createGunzip } from 'node:zlib';
import type { HostPreflightResult, SlotId } from '@agents-io/protocol';
import { describeTlsError } from '@agents-io/protocol/lite';
import { computeSlotKeeperFingerprint } from './fingerprint.js';
import { HOST_SLOT_PROFILE, type SlotProgramProfile } from './profile.js';
import {
  ensureSlotsDir,
  readCurrentSlot,
  readKeeperState,
  readSlotMeta,
  setCurrentSlot,
  slotDir,
  writeKeeperState,
  writeSlotMeta,
  type SlotMetadata,
} from './slots.js';

export type StageErrorCode =
  | 'invalid_source'
  | 'sha256_mismatch'
  | 'unsafe_archive'
  | 'download_failed'
  | 'version_probe_failed'
  | 'version_mismatch'
  | 'check_failed'
  | 'incompatible_rollback_schema';

export class StageError extends Error {
  readonly code: StageErrorCode;
  readonly exitCode: number;
  constructor(code: StageErrorCode, message: string, exitCode = 2, opts?: ErrorOptions) {
    super(message, opts);
    this.name = 'StageError';
    this.code = code;
    this.exitCode = exitCode;
  }
}

export interface CommandRunResult {
  exitCode: number;
  stdout: string;
  stderr: string;
}

/** Injectable command runner used for `host version --json` and `host check ...`. */
export type CommandRunner = (
  command: string,
  args: string[],
  opts?: { cwd?: string; timeoutMs?: number; env?: NodeJS.ProcessEnv },
) => Promise<CommandRunResult>;

/** Injectable fetch function for downloading `https://` tarballs and manifests. */
export type FetchFn = (
  url: string,
  init?: RequestInit,
) => Promise<{
  ok: boolean;
  status: number;
  headers?: { get(name: string): string | null } | Headers;
  body?: ReadableStream<Uint8Array> | null;
  arrayBuffer(): Promise<ArrayBuffer>;
  text(): Promise<string>;
}>;

export interface VersionProbeResult {
  version: string;
  schemaVersion: number;
  minReaderVersion: number;
  protocol?: number;
  keeperProtocol?: number;
  keeperFingerprint?: string;
}

export interface StageSlotOptions {
  /** Use per-entry symlinks instead of copying for local directory sources (dev/tests). */
  link?: boolean;
  /** Expected SHA-256 hex digest for tarball verification before unpacking. */
  sha256?: string;
  /** Allow `http://` URLs (disabled by default; only `https://` is accepted). */
  allowInsecureHttp?: boolean;
  /** Override clock for tests. */
  now?: () => number;
  /** Injectable command runner for `host version --json` and `tar`. */
  runCommand?: CommandRunner;
  /** Injectable fetch implementation for tests. */
  fetch?: FetchFn;
  /** Timeout for probing version (default `DEFAULT_PROBE_TIMEOUT_MS`). */
  probeTimeoutMs?: number;
  /** Maximum archive download size in bytes (default 128 MiB). */
  maxBytes?: number;
  /** Connect + per-chunk idle timeout in ms for remote fetches (default 15_000 ms). */
  idleTimeoutMs?: number;
  /** Program profile (`HOST_SLOT_PROFILE` by default). */
  profile?: SlotProgramProfile;
}

export interface PreflightCheckOptions {
  configPath?: string;
  envFile?: string;
  stateDir?: string;
  againstSchema: number;
  timeoutMs?: number;
  runCommand?: CommandRunner;
  env?: NodeJS.ProcessEnv;
  profile?: SlotProgramProfile;
}

export interface PreflightCheckResult {
  ok: boolean;
  exitCode: number;
  code?: string;
  reason?: string;
  version?: string;
  schemaVersion?: number;
  minReaderVersion?: number;
  raw?: unknown;
}

export interface LivePreflightOptions {
  configPath?: string;
  envFile?: string;
  dataDir?: string;
  againstSchema: number;
  maxSnapshotBytes?: number;
  timeoutMs?: number;
  sourceLabel?: string;
  runCommand?: CommandRunner;
  env?: NodeJS.ProcessEnv;
  profile?: SlotProgramProfile;
}

export interface LivePreflightRunResult {
  ok: boolean;
  exitCode: number;
  code?: string;
  reason?: string;
  preflight?: HostPreflightResult;
}

export interface InspectedReleaseSource {
  dir: string;
  entry: string;
  cleanup: () => void;
}

export interface SeedSlotOptions extends StageSlotOptions {
  /** Force slot target (defaults to `'a'`). */
  targetSlot?: SlotId;
}

export type SeedSlotResult =
  | {
      seeded: true;
      slot: SlotId;
      meta: SlotMetadata;
      reason: 'initial_seed' | 'seed_is_newer' | 'repaired_missing_meta';
      previousVersion?: string;
    }
  | {
      seeded: false;
      slot: SlotId;
      currentVersion: string;
      seedVersion: string;
      reason: 'current_is_same_or_newer';
    };

/*
 * Deadlines for the steps of staging and checking a release. A freshly unpacked release is cold: on a
 * loaded machine with an on-access scanner, the first run of its entry point can take most of a minute.
 * These bound a step that hangs, not a slow one; callers see progress while they run.
 */
export const DEFAULT_PROBE_TIMEOUT_MS = 60_000;
export const DEFAULT_CHECK_TIMEOUT_MS = 120_000;
export const DEFAULT_EXTRACT_TIMEOUT_MS = 600_000;

export function defaultCommandRunner(
  command: string,
  args: string[],
  opts?: { cwd?: string; timeoutMs?: number; env?: NodeJS.ProcessEnv },
): Promise<CommandRunResult> {
  return new Promise((resolvePromise, rejectPromise) => {
    execFile(
      command,
      args,
      {
        cwd: opts?.cwd,
        timeout: opts?.timeoutMs ?? 30_000,
        maxBuffer: 10 * 1024 * 1024,
        env: opts?.env ?? process.env,
        encoding: 'utf8',
      },
      (err, stdout, stderr) => {
        if (!err) {
          resolvePromise({ exitCode: 0, stdout: stdout ?? '', stderr: stderr ?? '' });
          return;
        }
        const execErr = err as NodeJS.ErrnoException & { code?: number | string; killed?: boolean };
        if (typeof execErr.code === 'number') {
          resolvePromise({ exitCode: execErr.code, stdout: stdout ?? '', stderr: stderr ?? '' });
          return;
        }
        if (execErr.killed) {
          resolvePromise({ exitCode: 124, stdout: stdout ?? '', stderr: stderr || 'command timed out' });
          return;
        }
        rejectPromise(err);
      },
    );
  });
}

function defaultFetch(url: string, init?: RequestInit) {
  return globalThis.fetch(url, init);
}

// ---- Semver comparison ----------------------------------------------------

interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
}

function parseSemver(input: string): ParsedSemver | null {
  const cleaned = input.trim().replace(/^v/, '').split('+')[0] ?? '';
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(cleaned);
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split('.') : [],
  };
}

/**
 * Compare two SemVer strings per SemVer 2.0.0.
 * Returns `< 0` if `a < b`, `0` if equal, `> 0` if `a > b`.
 */
export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) {
    return a === b ? 0 : a < b ? -1 : 1;
  }
  if (pa.major !== pb.major) return pa.major - pb.major;
  if (pa.minor !== pb.minor) return pa.minor - pb.minor;
  if (pa.patch !== pb.patch) return pa.patch - pb.patch;

  const aPre = pa.prerelease;
  const bPre = pb.prerelease;
  if (aPre.length === 0 && bPre.length === 0) return 0;
  if (aPre.length === 0) return 1;
  if (bPre.length === 0) return -1;

  const len = Math.max(aPre.length, bPre.length);
  for (let i = 0; i < len; i++) {
    const ai = aPre[i];
    const bi = bPre[i];
    if (ai === undefined) return -1;
    if (bi === undefined) return 1;
    if (ai === bi) continue;
    const aNum = /^\d+$/.test(ai);
    const bNum = /^\d+$/.test(bi);
    if (aNum && bNum) return Number(ai) - Number(bi);
    if (aNum) return -1;
    if (bNum) return 1;
    return ai < bi ? -1 : 1;
  }
  return 0;
}

// ---- Entrypoint discovery & command invocation ----------------------------

/**
 * Resolve the program CLI entrypoint relative to `dir` using `entryCandidates`
 * (defaults to `HOST_SLOT_PROFILE.entryCandidates`, then `package.json` `bin`).
 */
export function resolveSlotEntry(dir: string, entryCandidates?: readonly string[]): string {
  const root = resolve(dir);
  const candidates: string[] = [...(entryCandidates ?? HOST_SLOT_PROFILE.entryCandidates)];

  const pkgPath = join(root, 'package.json');
  if (existsSync(pkgPath)) {
    try {
      const parsed: unknown = JSON.parse(readFileSync(pkgPath, 'utf8'));
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const bin = (parsed as Record<string, unknown>).bin;
        if (typeof bin === 'string' && bin.length > 0) {
          candidates.push(bin);
        } else if (bin && typeof bin === 'object' && !Array.isArray(bin)) {
          const binObj = bin as Record<string, unknown>;
          for (const key of ['aio', 'aio-exec']) {
            const val = binObj[key];
            if (typeof val === 'string' && val.length > 0) {
              candidates.push(val);
            }
          }
        }
      }
    } catch {
      // Ignore malformed package.json; fall back to standard paths.
    }
  }

  for (const relCandidate of candidates) {
    const abs = resolve(root, relCandidate);
    const rel = relative(root, abs);
    if (rel.startsWith('..') || isAbsolute(rel)) continue;
    try {
      const st = statSync(abs);
      if (st.isFile()) return rel.split('\\').join('/');
    } catch {
      // Candidate does not exist.
    }
  }

  throw new StageError(
    'invalid_source',
    `no valid slot entrypoint found in ${dir} (tried ${candidates.join(', ')})`,
    2,
  );
}

/** Build `[command, baseArgs]` to execute a slot entrypoint. */
export function buildEntryInvocation(slotRoot: string, entryRel: string): { command: string; prefixArgs: string[] } {
  const entryAbs = resolve(slotRoot, entryRel);
  if (/\.(?:m?js|cjs)$/.test(entryAbs)) {
    return { command: process.execPath, prefixArgs: [entryAbs] };
  }
  try {
    accessSync(entryAbs, fsConstants.X_OK);
    return { command: entryAbs, prefixArgs: [] };
  } catch {
    return { command: process.execPath, prefixArgs: [entryAbs] };
  }
}

function parseJsonObject(text: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    // Try last non-empty JSON line in case of leading log output.
    const lines = trimmed.split('\n').map((l) => l.trim()).filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        const parsed: unknown = JSON.parse(lines[i]!);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          return parsed as Record<string, unknown>;
        }
      } catch {
        // Keep scanning.
      }
    }
    return null;
  }
}

/** Probe a staged slot directory via the profile's `versionArgs` (default `host version --json`). */
export async function probeSlotVersion(
  slotRoot: string,
  entryRel: string,
  opts: {
    runCommand?: CommandRunner;
    timeoutMs?: number;
    env?: NodeJS.ProcessEnv;
    versionArgs?: readonly string[];
    defaultSchemaVersion?: number;
    defaultMinReaderVersion?: number;
    profile?: SlotProgramProfile;
  } = {},
): Promise<VersionProbeResult> {
  const run = opts.runCommand ?? defaultCommandRunner;
  const resolvedRoot = resolve(slotRoot);
  const { command, prefixArgs } = buildEntryInvocation(resolvedRoot, entryRel);
  const versionArgs = opts.versionArgs ?? opts.profile?.versionArgs ?? HOST_SLOT_PROFILE.versionArgs;
  const cmdLabel = versionArgs.join(' ');
  let res: CommandRunResult;
  try {
    res = await run(command, [...prefixArgs, ...versionArgs], {
      cwd: resolvedRoot,
      timeoutMs: opts.timeoutMs ?? DEFAULT_PROBE_TIMEOUT_MS,
      // No compile cache: a stage probes the release where it was unpacked (`.stage.<slot>.<pid>.<rand>/`), a
      // path no later run uses, and Node keys its cache by path, so each stage would leave ~12 MB in
      // `os.tmpdir()/node-compile-cache` for good; on the home host that filled the 256Mi `/tmp` and the pod
      // was evicted mid-probation (2026-12-12).
      env: { ...process.env, ...opts.env, AIO_SLOT_DIR: resolvedRoot, NODE_DISABLE_COMPILE_CACHE: '1' },
    });
  } catch (err) {
    throw new StageError(
      'version_probe_failed',
      `failed to run ${cmdLabel} for ${slotRoot}: ${(err as Error).message}`,
      1,
    );
  }
  if (res.exitCode !== 0) {
    throw new StageError(
      'version_probe_failed',
      `${cmdLabel} exited ${res.exitCode}: ${(res.stderr || res.stdout).trim()}`,
      1,
    );
  }
  const obj = parseJsonObject(res.stdout);
  if (!obj) {
    throw new StageError('version_probe_failed', `${cmdLabel} returned invalid JSON`, 1);
  }
  const version = typeof obj.version === 'string' && obj.version.length > 0 ? obj.version : null;
  const rawSchema = obj.schemaVersion;
  const rawMinReader = obj.minReaderVersion;
  const defaultSchema = opts.defaultSchemaVersion ?? opts.profile?.defaultSchemaVersion;
  const defaultMinReader = opts.defaultMinReaderVersion ?? opts.profile?.defaultMinReaderVersion;

  const schemaVersion =
    typeof rawSchema === 'number' && Number.isInteger(rawSchema) && rawSchema >= 1
      ? rawSchema
      : rawSchema === undefined && defaultSchema !== undefined
        ? defaultSchema
        : null;
  const minReaderVersion =
    typeof rawMinReader === 'number' && Number.isInteger(rawMinReader) && rawMinReader >= 1
      ? rawMinReader
      : rawMinReader === undefined && defaultMinReader !== undefined
        ? defaultMinReader
        : null;

  if (!version || schemaVersion === null || minReaderVersion === null) {
    throw new StageError(
      'version_probe_failed',
      `${cmdLabel} missing required fields (version, schemaVersion, minReaderVersion)`,
      1,
    );
  }

  return {
    version,
    schemaVersion,
    minReaderVersion,
    protocol: typeof obj.protocol === 'number' ? obj.protocol : undefined,
    keeperProtocol: typeof obj.keeperProtocol === 'number' ? obj.keeperProtocol : undefined,
    keeperFingerprint:
      typeof obj.keeperFingerprint === 'string' && obj.keeperFingerprint.length > 0
        ? obj.keeperFingerprint
        : undefined,
  };
}

// ---- Archive verification & extraction ------------------------------------

function isRemoteUrl(source: string): boolean {
  return /^https?:\/\//i.test(source);
}

function assertAllowedUrl(url: string, allowInsecureHttp: boolean): void {
  if (/^https:\/\//i.test(url)) return;
  if (allowInsecureHttp && /^http:\/\//i.test(url)) return;
  throw new StageError('invalid_source', `remote source URL must use https:// (got: ${url})`, 2);
}

function isTarballPath(source: string): boolean {
  const pathPart = source.split('?')[0]?.split('#')[0] ?? source;
  return /\.(?:tar\.gz|tgz)$/i.test(pathPart);
}

function isManifestPath(source: string): boolean {
  const pathPart = source.split('?')[0]?.split('#')[0] ?? source;
  return /\.json$/i.test(pathPart);
}

/** Fixed chunk size (64 KiB) used for streaming SHA-256 hashing and gzip/tar header inspection. */
export const TAR_INSPECT_STREAM_CHUNK_BYTES = 64 * 1024;

/** Maximum byte size permitted for a single tar metadata pseudo-entry (PAX `x`/`g`, GNU `L`/`K`). */
export const MAX_TAR_META_BYTES = 1024 * 1024;

export function sha256Buffer(buf: Uint8Array): string {
  return createHash('sha256').update(buf).digest('hex');
}

export function sha256File(filePath: string): string {
  const hash = createHash('sha256');
  const fd = openSync(filePath, 'r');
  const chunk = Buffer.allocUnsafe(TAR_INSPECT_STREAM_CHUNK_BYTES);
  try {
    for (;;) {
      const n = readSync(fd, chunk, 0, chunk.length, null);
      if (n <= 0) break;
      hash.update(chunk.subarray(0, n));
    }
  } finally {
    closeSync(fd);
  }
  return hash.digest('hex');
}

function assertTarEntrySafe(entry: string): string {
  const trimmed = entry.replace(/\r$/, '');
  if (!trimmed) return '';
  if (trimmed.includes('\0')) {
    throw new StageError('unsafe_archive', `archive contains null byte in path`, 2);
  }
  if (trimmed.startsWith('/') || trimmed.startsWith('\\') || /^[A-Za-z]:/.test(trimmed)) {
    throw new StageError('unsafe_archive', `archive contains absolute path entry: ${trimmed}`, 2);
  }
  const normalized = trimmed.replace(/\\/g, '/');
  const segments = normalized.split('/');
  for (const seg of segments) {
    if (seg === '..') {
      throw new StageError('unsafe_archive', `archive contains path traversal entry: ${trimmed}`, 2);
    }
  }
  const cleaned = segments.filter((s) => s.length > 0 && s !== '.').join('/');
  return cleaned;
}

function readTarString(buf: Buffer, offset: number, length: number): string {
  const slice = buf.subarray(offset, offset + length);
  const nul = slice.indexOf(0);
  const end = nul >= 0 ? nul : slice.length;
  return slice.subarray(0, end).toString('utf8');
}

function parseTarSize(field: Buffer): number {
  if (field.length > 0 && (field[0]! & 0x80) !== 0) {
    // GNU base-256 size encoding.
    let val = BigInt(field[0]! & 0x7f);
    for (let i = 1; i < field.length; i++) {
      val = (val << 8n) | BigInt(field[i]!);
    }
    return Number(val);
  }
  const text = field
    .toString('ascii')
    .replace(/\0.*$/, '')
    .trim();
  if (!text) return 0;
  const parsed = Number.parseInt(text, 8);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new StageError('invalid_source', `corrupt tar header size field: ${text}`, 2);
  }
  return parsed;
}

function parsePaxHeaders(payload: Buffer): Record<string, string> {
  const result: Record<string, string> = {};
  let offset = 0;
  while (offset < payload.length) {
    const space = payload.indexOf(0x20, offset);
    if (space <= offset) {
      throw new StageError('unsafe_archive', 'archive contains malformed PAX extended header', 2);
    }
    const lenStr = payload.subarray(offset, space).toString('ascii');
    if (!/^\d+$/.test(lenStr)) {
      throw new StageError('unsafe_archive', 'archive contains malformed PAX record length', 2);
    }
    const recLen = Number.parseInt(lenStr, 10);
    if (!Number.isSafeInteger(recLen) || recLen <= space - offset + 1 || offset + recLen > payload.length) {
      throw new StageError('unsafe_archive', 'archive contains truncated or invalid PAX record', 2);
    }
    if (payload[offset + recLen - 1] !== 0x0a) {
      throw new StageError('unsafe_archive', 'archive contains unterminated PAX record', 2);
    }
    const record = payload.subarray(space + 1, offset + recLen - 1).toString('utf8');
    const eq = record.indexOf('=');
    if (eq <= 0) {
      throw new StageError('unsafe_archive', 'archive contains malformed PAX key/value record', 2);
    }
    result[record.slice(0, eq)] = record.slice(eq + 1);
    offset += recLen;
  }
  return result;
}

function assertTarSymlinkChainWithinRoot(
  symlinks: ReadonlyMap<string, string>,
  linkPath: string,
  rawTarget: string,
  maxHops = 40,
): void {
  let hops = 0;
  const curParts = linkPath.includes('/') ? linkPath.split('/').slice(0, -1) : [];
  const queue = rawTarget
    .replace(/\\/g, '/')
    .split('/')
    .filter((s) => s.length > 0 && s !== '.');

  while (queue.length > 0) {
    const seg = queue.shift()!;
    if (seg === '..') {
      if (curParts.length === 0) {
        throw new StageError(
          'unsafe_archive',
          `archive contains chained symlink escaping archive root: ${linkPath} -> ${rawTarget}`,
          2,
        );
      }
      curParts.pop();
      continue;
    }
    curParts.push(seg);
    const curPath = curParts.join('/');
    const chainedTarget = symlinks.get(curPath);
    if (chainedTarget !== undefined) {
      if (++hops > maxHops) {
        throw new StageError(
          'unsafe_archive',
          `archive contains symlink loop (> ${maxHops} hops): ${linkPath}`,
          2,
        );
      }
      if (chainedTarget.startsWith('/') || chainedTarget.startsWith('\\') || /^[A-Za-z]:/.test(chainedTarget)) {
        throw new StageError(
          'unsafe_archive',
          `archive contains chained absolute symlink target: ${linkPath} -> ${chainedTarget}`,
          2,
        );
      }
      curParts.pop();
      const nextSegs = chainedTarget
        .replace(/\\/g, '/')
        .split('/')
        .filter((s) => s.length > 0 && s !== '.');
      queue.unshift(...nextSegs);
    }
  }
}

function isZeroBlock(buf: Buffer, offset: number): boolean {
  const end = Math.min(buf.length, offset + 512);
  for (let i = offset; i < end; i++) {
    if (buf[i] !== 0) return false;
  }
  return true;
}

/**
 * Inspect gzipped tar headers BEFORE extracting a single byte, streaming with bounded memory:
 * - Never buffers the decompressed tarball or file payloads in RAM: holds only fixed 64 KiB
 *   read/gunzip stream chunks, a 512-byte tar header buffer, at most `MAX_TAR_META_BYTES` (1 MiB)
 *   for a single PAX/GNU long-name metadata entry, and the set of symlink paths in the archive.
 * - Rejects hardlinks (`'1'`), devices (`'3'`, `'4'`), FIFOs (`'6'`), and unknown special types.
 * - Rejects path traversal (`..`), absolute paths, and null bytes.
 * - Rejects absolute symlink targets, symlinks escaping the archive root, and entries written
 *   through an earlier symlink directory in the archive.
 */
export async function inspectGzipTarHeaders(tarballPath: string): Promise<void> {
  // Feed small compressed slices (1 KiB) one at a time into gunzip and consume each decompressed
  // 64 KiB chunk before reading the next slice, so even 1000:1 all-zero gzip payloads keep peak
  // ArrayBuffer usage to a few MiB instead of buffering tens of MiB inside pipe()/zlib queues.
  const gunzip = createGunzip({ chunkSize: TAR_INSPECT_STREAM_CHUNK_BYTES });

  const parser: { state: 'header' | 'skip' | 'meta' | 'done' } = { state: 'header' };
  const headerBuf = Buffer.alloc(512);
  let headerFilled = 0;
  let skipRemaining = 0;

  let metaType: 'x' | 'g' | 'L' | 'K' = 'x';
  let metaBuf: Buffer = Buffer.alloc(0);
  let metaFilled = 0;
  let metaPadBytes = 0;

  let entryCount = 0;
  let globalPax: Record<string, string> = {};
  let nextPax: Record<string, string> | null = null;
  let nextLongName: string | null = null;
  let nextLongLink: string | null = null;
  const seenSymlinks = new Map<string, string>();

  const applyMeta = () => {
    if (metaType === 'x') {
      nextPax = parsePaxHeaders(metaBuf);
    } else if (metaType === 'g') {
      globalPax = { ...globalPax, ...parsePaxHeaders(metaBuf) };
    } else if (metaType === 'L') {
      nextLongName = metaBuf.toString('utf8').replace(/\0.*$/, '');
    } else if (metaType === 'K') {
      nextLongLink = metaBuf.toString('utf8').replace(/\0.*$/, '');
    }
    metaBuf = Buffer.alloc(0);
    metaFilled = 0;
  };

  const processHeader = () => {
    if (isZeroBlock(headerBuf, 0)) {
      parser.state = 'done';
      return;
    }

    const rawType = headerBuf[156]!;
    const typeflag = rawType === 0 ? '0' : String.fromCharCode(rawType);
    const rawSize = parseTarSize(headerBuf.subarray(124, 136));

    // Metadata pseudo-entries (PAX and GNU long path/link) always use their own header's `rawSize`,
    // never an earlier PAX `size` override intended for the following target entry.
    if (typeflag === 'x' || typeflag === 'g' || typeflag === 'L' || typeflag === 'K') {
      if (!Number.isSafeInteger(rawSize) || rawSize < 0) {
        throw new StageError('invalid_source', `corrupt tar metadata size`, 2);
      }
      if (rawSize > MAX_TAR_META_BYTES) {
        throw new StageError(
          'unsafe_archive',
          `archive metadata entry (type "${typeflag}") exceeds ${MAX_TAR_META_BYTES} bytes`,
          2,
        );
      }
      const metaBlocks = Math.ceil(rawSize / 512) * 512;
      metaType = typeflag;
      metaBuf = Buffer.allocUnsafe(rawSize);
      metaFilled = 0;
      metaPadBytes = metaBlocks - rawSize;
      if (rawSize === 0) {
        applyMeta();
        if (metaPadBytes > 0) {
          skipRemaining = metaPadBytes;
          parser.state = 'skip';
        } else {
          headerFilled = 0;
          parser.state = 'header';
        }
      } else {
        parser.state = 'meta';
      }
      return;
    }

    const pax = { ...globalPax, ...(nextPax ?? {}) };
    let effectiveSize = rawSize;
    if (pax.size !== undefined) {
      if (!/^\d+$/.test(pax.size)) {
        throw new StageError('invalid_source', `corrupt PAX tar entry size: ${pax.size}`, 2);
      }
      effectiveSize = Number(pax.size);
    }
    if (!Number.isSafeInteger(effectiveSize) || effectiveSize < 0 || effectiveSize > Number.MAX_SAFE_INTEGER - 512) {
      throw new StageError('invalid_source', `corrupt tar entry size`, 2);
    }
    const dataBlocks = Math.ceil(effectiveSize / 512) * 512;

    const rawName = readTarString(headerBuf, 0, 100);
    // Only POSIX USTAR headers (`magic === "ustar\0"`) define the 155-byte path `prefix` at
    // offset 345; V7 and old-GNU headers leave those bytes unset or use them for other fields,
    // so reading `prefix` unconditionally would hide a leading `/` in `rawName`.
    const isPosixUstar =
      headerBuf[257] === 0x75 &&
      headerBuf[258] === 0x73 &&
      headerBuf[259] === 0x74 &&
      headerBuf[260] === 0x61 &&
      headerBuf[261] === 0x72 &&
      headerBuf[262] === 0x00;
    const prefix = isPosixUstar ? readTarString(headerBuf, 345, 155) : '';
    const rawLink = readTarString(headerBuf, 157, 100);
    const ustarPath = prefix ? `${prefix}/${rawName}` : rawName;

    if (pax.path !== undefined && nextLongName !== null && pax.path !== nextLongName) {
      throw new StageError(
        'unsafe_archive',
        `archive contains conflicting PAX and GNU long path headers: ${pax.path} vs ${nextLongName}`,
        2,
      );
    }
    if (pax.linkpath !== undefined && nextLongLink !== null && pax.linkpath !== nextLongLink) {
      throw new StageError(
        'unsafe_archive',
        `archive contains conflicting PAX and GNU long link headers: ${pax.linkpath} vs ${nextLongLink}`,
        2,
      );
    }

    const entryPath = pax.path ?? nextLongName ?? ustarPath;
    const linkTarget = pax.linkpath ?? nextLongLink ?? rawLink;

    nextPax = null;
    nextLongName = null;
    nextLongLink = null;

    // Also validate raw ustar path/link fields when they differ from (and are not a truncated
    // prefix of) the effective metadata override, closing GNU tar vs bsdtar precedence differentials.
    if (ustarPath && ustarPath !== entryPath && !entryPath.startsWith(ustarPath)) {
      assertTarEntrySafe(ustarPath);
    }
    if (rawName && rawName !== entryPath && !entryPath.startsWith(rawName)) {
      assertTarEntrySafe(rawName);
    }
    if (typeflag === '2' && rawLink && rawLink !== linkTarget && !linkTarget.startsWith(rawLink)) {
      const parentDir = (assertTarEntrySafe(entryPath).includes('/') ? posix.dirname(assertTarEntrySafe(entryPath)) : '.');
      const rawRelCheck = posix.relative('/__archive_root__', posix.resolve('/__archive_root__', parentDir, rawLink));
      if (
        rawLink.includes('\0') ||
        rawLink.startsWith('/') ||
        rawLink.startsWith('\\') ||
        /^[A-Za-z]:/.test(rawLink) ||
        rawRelCheck.startsWith('..') ||
        rawRelCheck.startsWith('/')
      ) {
        throw new StageError(
          'unsafe_archive',
          `archive contains unsafe raw symlink target header: ${entryPath} -> ${rawLink}`,
          2,
        );
      }
    }

    // Only allow regular files ('0'), directories ('5'), and symlinks ('2').
    if (typeflag !== '0' && typeflag !== '5' && typeflag !== '2') {
      const kind =
        typeflag === '1'
          ? 'hardlink'
          : typeflag === '3' || typeflag === '4'
            ? 'device'
            : typeflag === '6'
              ? 'fifo'
              : `typeflag "${typeflag}"`;
      throw new StageError(
        'unsafe_archive',
        `archive contains disallowed ${kind} entry: ${entryPath}`,
        2,
      );
    }

    entryCount++;
    const normPath = assertTarEntrySafe(entryPath);

    // Reject entries whose ancestor path passes through a symlink already created by the archive.
    if (normPath) {
      const parts = normPath.split('/');
      let cur = '';
      for (let i = 0; i < parts.length - 1; i++) {
        cur = cur ? `${cur}/${parts[i]}` : parts[i]!;
        if (seenSymlinks.has(cur)) {
          throw new StageError(
            'unsafe_archive',
            `archive writes through symlink directory "${cur}": ${entryPath}`,
            2,
          );
        }
      }
    }

    if (typeflag === '2') {
      if (!linkTarget || linkTarget.includes('\0')) {
        throw new StageError('unsafe_archive', `archive contains invalid symlink target at ${entryPath}`, 2);
      }
      if (linkTarget.startsWith('/') || linkTarget.startsWith('\\') || /^[A-Za-z]:/.test(linkTarget)) {
        throw new StageError(
          'unsafe_archive',
          `archive contains absolute symlink target: ${entryPath} -> ${linkTarget}`,
          2,
        );
      }
      const parentDir = normPath.includes('/') ? posix.dirname(normPath) : '.';
      const resolvedLex = posix.normalize(posix.join('/', parentDir, linkTarget));
      if (!resolvedLex.startsWith('/') || resolvedLex === '/..' || resolvedLex.startsWith('/../')) {
        throw new StageError(
          'unsafe_archive',
          `archive contains symlink escaping archive root: ${entryPath} -> ${linkTarget}`,
          2,
        );
      }
      const relCheck = posix.relative('/__archive_root__', posix.resolve('/__archive_root__', parentDir, linkTarget));
      if (relCheck.startsWith('..') || relCheck.startsWith('/')) {
        throw new StageError(
          'unsafe_archive',
          `archive contains symlink escaping archive root: ${entryPath} -> ${linkTarget}`,
          2,
        );
      }
      if (normPath) seenSymlinks.set(normPath, linkTarget);
    }

    if (dataBlocks > 0) {
      skipRemaining = dataBlocks;
      parser.state = 'skip';
    } else {
      headerFilled = 0;
      parser.state = 'header';
    }
  };

  const consumeChunk = (rawChunk: Buffer | Uint8Array): void => {
    const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
    let pos = 0;
    while (pos < chunk.length && parser.state !== 'done') {
      if (parser.state === 'header') {
        const need = 512 - headerFilled;
        const take = Math.min(need, chunk.length - pos);
        chunk.copy(headerBuf, headerFilled, pos, pos + take);
        headerFilled += take;
        pos += take;
        if (headerFilled === 512) {
          processHeader();
        }
      } else if (parser.state === 'skip') {
        const take = Math.min(skipRemaining, chunk.length - pos);
        skipRemaining -= take;
        pos += take;
        if (skipRemaining === 0) {
          headerFilled = 0;
          parser.state = 'header';
        }
      } else if (parser.state === 'meta') {
        const need = metaBuf.length - metaFilled;
        const take = Math.min(need, chunk.length - pos);
        chunk.copy(metaBuf, metaFilled, pos, pos + take);
        metaFilled += take;
        pos += take;
        if (metaFilled === metaBuf.length) {
          applyMeta();
          if (metaPadBytes > 0) {
            skipRemaining = metaPadBytes;
            parser.state = 'skip';
          } else {
            headerFilled = 0;
            parser.state = 'header';
          }
        }
      }
    }
  };

  let fd: number | undefined;
  let parseErr: unknown;
  let gunzipErr: unknown;
  gunzip.on('data', (rawChunk: Buffer | Uint8Array) => {
    if (parseErr !== undefined) return;
    try {
      consumeChunk(rawChunk);
    } catch (err) {
      parseErr = err;
      gunzip.destroy();
    }
  });
  gunzip.on('error', (err) => {
    if (gunzipErr === undefined) gunzipErr = err;
  });

  try {
    fd = openSync(tarballPath, 'r');
    const inBuf = Buffer.allocUnsafe(1024);
    for (;;) {
      if (parseErr !== undefined) throw parseErr;
      if (gunzipErr !== undefined) throw gunzipErr;
      const n = readSync(fd, inBuf, 0, inBuf.length, null);
      if (n === 0) break;
      const slice = Buffer.from(inBuf.subarray(0, n));
      await new Promise<void>((resolveWrite, rejectWrite) => {
        let settled = false;
        const done = (err?: Error | null) => {
          if (settled) return;
          settled = true;
          gunzip.off('close', onClose);
          gunzip.off('error', onErr);
          if (err) rejectWrite(err);
          else resolveWrite();
        };
        const onClose = () => done();
        const onErr = (err: Error) => done(err);
        gunzip.once('close', onClose);
        gunzip.once('error', onErr);
        gunzip.write(slice, (err) => done(err));
      });
    }
    if (parseErr !== undefined) throw parseErr;
    if (gunzipErr !== undefined) throw gunzipErr;
    if (!gunzip.destroyed) {
      await new Promise<void>((resolveEnd, rejectEnd) => {
        let settled = false;
        const done = (err?: Error) => {
          if (settled) return;
          settled = true;
          gunzip.off('end', onEnd);
          gunzip.off('close', onClose);
          gunzip.off('error', onErr);
          if (err) rejectEnd(err);
          else resolveEnd();
        };
        const onEnd = () => done();
        const onClose = () => done();
        const onErr = (err: Error) => done(err);
        gunzip.once('end', onEnd);
        gunzip.once('close', onClose);
        gunzip.once('error', onErr);
        gunzip.end();
      });
    }
    if (parseErr !== undefined) throw parseErr;
    if (gunzipErr !== undefined) throw gunzipErr;
  } catch (err) {
    const cause = parseErr ?? err;
    if (cause instanceof StageError) throw cause;
    throw new StageError(
      'invalid_source',
      `failed to decompress tarball ${tarballPath}: ${(cause as Error).message}`,
      2,
    );
  } finally {
    if (fd !== undefined) closeSync(fd);
    if (!gunzip.destroyed) gunzip.destroy();
  }

  if (parser.state === 'meta' || (parser.state === 'header' && headerFilled > 0)) {
    throw new StageError('invalid_source', `truncated tar archive in ${tarballPath}`, 2);
  }
  if (entryCount === 0) {
    throw new StageError('invalid_source', `tarball ${tarballPath} is empty`, 2);
  }

  // Resolve multi-hop symlink chains in memory BEFORE any tar extraction begins, catching
  // chained escapes and loops regardless of entry order or tar implementation.
  for (const [linkPath, target] of seenSymlinks) {
    assertTarSymlinkChainWithinRoot(seenSymlinks, linkPath, target);
  }
}

/**
 * Iteratively resolve a symlink target hop-by-hop inside `rootReal`, rejecting any
 * intermediate or final hop that escapes `rootReal` (including multi-hop chained symlinks
 * and symlink loops).
 */
function assertSymlinkWithinRootIterative(
  rootReal: string,
  linkFullPath: string,
  rawTarget: string,
  maxHops = 40,
): void {
  if (!rawTarget || rawTarget.includes('\0')) {
    throw new StageError('unsafe_archive', `archive contains invalid symlink at ${relative(rootReal, linkFullPath)}`, 2);
  }
  if (rawTarget.startsWith('/') || rawTarget.startsWith('\\') || /^[A-Za-z]:/.test(rawTarget)) {
    throw new StageError(
      'unsafe_archive',
      `archive contains absolute symlink target: ${relative(rootReal, linkFullPath)} -> ${rawTarget}`,
      2,
    );
  }

  let hops = 0;
  let curDir = dirname(linkFullPath);
  const queue = rawTarget.replace(/\\/g, '/').split('/').filter((s) => s.length > 0 && s !== '.');

  while (queue.length > 0) {
    const seg = queue.shift()!;
    const nextPath = resolve(curDir, seg);
    const relToRoot = relative(rootReal, nextPath);
    if (relToRoot.startsWith('..') || isAbsolute(relToRoot)) {
      throw new StageError(
        'unsafe_archive',
        `archive contains symlink escaping slot root: ${relative(rootReal, linkFullPath)} -> ${rawTarget}`,
        2,
      );
    }

    let st: ReturnType<typeof lstatSync> | null = null;
    try {
      st = lstatSync(nextPath);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
    }

    if (st && st.isSymbolicLink()) {
      if (++hops > maxHops) {
        throw new StageError(
          'unsafe_archive',
          `archive contains symlink loop (> ${maxHops} hops): ${relative(rootReal, linkFullPath)}`,
          2,
        );
      }
      const nextTarget = readlinkSync(nextPath);
      if (nextTarget.startsWith('/') || nextTarget.startsWith('\\') || /^[A-Za-z]:/.test(nextTarget)) {
        throw new StageError(
          'unsafe_archive',
          `archive contains chained absolute symlink target: ${relative(rootReal, linkFullPath)} -> ${nextTarget}`,
          2,
        );
      }
      curDir = dirname(nextPath);
      const nextSegs = nextTarget.replace(/\\/g, '/').split('/').filter((s) => s.length > 0 && s !== '.');
      queue.unshift(...nextSegs);
      continue;
    }

    curDir = nextPath;
  }
}

/**
 * Verify every entry inside the FINAL unwrapped slot directory:
 * - Only regular files (no hardlinks `nlink > 1`), directories, and symlinks are allowed.
 * - Every symlink is iteratively resolved hop-by-hop and confined strictly within `realpathSync(rootDir)`.
 */
function verifyExtractedTree(rootDir: string, currentDir?: string, rootReal?: string): void {
  const realRoot = rootReal ?? realpathSync(rootDir);
  const cur = currentDir ?? realRoot;
  for (const name of readdirSync(cur)) {
    const full = join(cur, name);
    const st = lstatSync(full);
    if (st.isSymbolicLink()) {
      const target = readlinkSync(full);
      assertSymlinkWithinRootIterative(realRoot, full, target);
    } else if (st.isDirectory()) {
      verifyExtractedTree(realRoot, full, realRoot);
    } else if (st.isFile()) {
      if (st.nlink > 1) {
        throw new StageError(
          'unsafe_archive',
          `archive contains hardlinked file: ${relative(realRoot, full)}`,
          2,
        );
      }
    } else {
      throw new StageError(
        'unsafe_archive',
        `archive contains disallowed special file: ${relative(realRoot, full)}`,
        2,
      );
    }
  }
}

async function extractTarballSafely(
  tarballPath: string,
  destDir: string,
  run: CommandRunner,
): Promise<void> {
  // 1. Inspect every tar header (types, paths, link targets) BEFORE unpacking a single byte.
  await inspectGzipTarHeaders(tarballPath);

  // 2. Extract into isolated temp directory.
  mkdirSync(destDir, { recursive: true, mode: 0o700 });
  const extractRes = await run('tar', ['-xzf', tarballPath, '-C', destDir], { timeoutMs: DEFAULT_EXTRACT_TIMEOUT_MS });
  if (extractRes.exitCode !== 0) {
    throw new StageError(
      'invalid_source',
      `failed to extract tarball ${tarballPath}: ${(extractRes.stderr || extractRes.stdout).trim()}`,
      2,
    );
  }

  // 3. Verify extracted tree BEFORE any unwrapping or entrypoint probing touches extracted files.
  verifyExtractedTree(destDir);
}

/**
 * If an archive unpacks to a single top-level wrapper folder (e.g. `release-0.2.0/...`)
 * and the entrypoint lives inside it, unwrap it so the slot root has the entrypoint directly.
 */
function maybeUnwrapSingleTopDir(extractDir: string, entryCandidates?: readonly string[]): string {
  try {
    resolveSlotEntry(extractDir, entryCandidates);
    return extractDir;
  } catch {
    // Check if there is exactly one non-hidden subdirectory containing the entrypoint.
  }
  const items = readdirSync(extractDir).filter((n) => n !== '.' && n !== '..' && n !== '__MACOSX');
  if (items.length === 1) {
    const inner = join(extractDir, items[0]!);
    if (lstatSync(inner).isDirectory()) {
      resolveSlotEntry(inner, entryCandidates);
      return inner;
    }
  }
  // Re-run to throw the standard invalid_source error.
  resolveSlotEntry(extractDir, entryCandidates);
  return extractDir;
}

export const DEFAULT_MAX_DOWNLOAD_BYTES = 128 * 1024 * 1024;
export const DEFAULT_DOWNLOAD_IDLE_TIMEOUT_MS = 15_000;
export const MAX_DOWNLOAD_REDIRECTS = 5;
export const MAX_MANIFEST_BYTES = 1024 * 1024;

export interface DownloadToFileOptions {
  allowInsecureHttp?: boolean;
  maxBytes?: number;
  idleTimeoutMs?: number;
  onProgress?: (p: { bytesDone: number; bytesTotal?: number; bytesPerSec: number }) => void;
}

async function withTimeout<T>(promise: Promise<T>, ms: number, label: string, onTimeout?: () => void): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  let timedOut = false;
  try {
    const value = await Promise.race([
      promise,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          timedOut = true;
          reject(new Error(`${label} timed out after ${ms}ms`));
          onTimeout?.();
        }, ms);
      }),
    ]);
    if (timedOut) {
      throw new Error(`${label} timed out after ${ms}ms`);
    }
    return value;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function fetchFollowingRedirects(
  initialUrl: string,
  allowInsecureHttp: boolean,
  fetchFn: FetchFn,
  idleTimeoutMs: number,
): Promise<{ resp: Awaited<ReturnType<FetchFn>>; controller: AbortController }> {
  let currentUrl = initialUrl;
  for (let hop = 0; ; hop++) {
    assertAllowedUrl(currentUrl, allowInsecureHttp);
    const controller = new AbortController();
    let resp: Awaited<ReturnType<FetchFn>>;
    try {
      resp = await withTimeout(
        fetchFn(currentUrl, { redirect: 'manual', signal: controller.signal }),
        idleTimeoutMs,
        `connect to ${currentUrl}`,
        () => controller.abort(new Error(`connect timed out after ${idleTimeoutMs}ms`)),
      );
    } catch (err) {
      if (err instanceof StageError) throw err;
      const tlsErr = describeTlsError(err, currentUrl);
      if (tlsErr) {
        throw new StageError('download_failed', tlsErr.message, 2, { cause: err });
      }
      throw new StageError('download_failed', `failed to fetch ${currentUrl}: ${(err as Error).message}`, 2, { cause: err });
    }

    if (resp.status >= 300 && resp.status < 400) {
      await resp.body?.cancel?.().catch(() => {});
      if (hop >= MAX_DOWNLOAD_REDIRECTS) {
        throw new StageError(
          'download_failed',
          `too many redirects (> ${MAX_DOWNLOAD_REDIRECTS}) while fetching ${initialUrl}`,
          2,
        );
      }
      const location = resp.headers?.get('location');
      if (!location) {
        throw new StageError(
          'download_failed',
          `redirect (${resp.status}) missing Location header from ${currentUrl}`,
          2,
        );
      }
      let nextUrl: string;
      try {
        nextUrl = new URL(location, currentUrl).toString();
      } catch {
        throw new StageError(
          'download_failed',
          `invalid redirect Location header ${JSON.stringify(location)} from ${currentUrl}`,
          2,
        );
      }
      if (/^https:\/\//i.test(currentUrl) && /^http:\/\//i.test(nextUrl)) {
        throw new StageError(
          'invalid_source',
          `refusing https -> http redirect downgrade: ${currentUrl} -> ${nextUrl}`,
          2,
        );
      }
      assertAllowedUrl(nextUrl, allowInsecureHttp);
      currentUrl = nextUrl;
      continue;
    }

    return { resp, controller };
  }
}

async function readBoundedText(
  resp: Awaited<ReturnType<FetchFn>>,
  controller: AbortController,
  url: string,
  maxBytes: number,
  idleTimeoutMs: number,
): Promise<string> {
  const contentLengthHeader = resp.headers?.get('content-length');
  if (contentLengthHeader !== null && contentLengthHeader !== undefined) {
    const contentLength = Number(contentLengthHeader);
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      await resp.body?.cancel?.().catch(() => {});
      controller.abort(new Error('maxBytes exceeded'));
      throw new StageError(
        'download_failed',
        `manifest ${url} exceeds maxBytes (${contentLength} > ${maxBytes})`,
        2,
      );
    }
  }

  try {
    if (resp.body) {
      const reader = resp.body.getReader();
      const chunks: Buffer[] = [];
      let totalBytes = 0;
      for (;;) {
        const result = await withTimeout(
          reader.read(),
          idleTimeoutMs,
          `manifest idle from ${url}`,
          () => {
            controller.abort(new Error('idle timeout'));
            void reader.cancel(new Error('idle timeout')).catch(() => {});
          },
        );
        if (result.done) break;
        const chunk = result.value;
        totalBytes += chunk.byteLength;
        if (totalBytes > maxBytes) {
          controller.abort(new Error('maxBytes exceeded'));
          await reader.cancel(new Error('maxBytes exceeded')).catch(() => {});
          throw new StageError(
            'download_failed',
            `manifest ${url} exceeded maxBytes (${totalBytes} > ${maxBytes})`,
            2,
          );
        }
        chunks.push(Buffer.from(chunk));
      }
      return Buffer.concat(chunks, totalBytes).toString('utf8');
    }

    const text = await withTimeout(
      resp.text(),
      idleTimeoutMs,
      `manifest body from ${url}`,
      () => controller.abort(new Error(`manifest body timed out after ${idleTimeoutMs}ms`)),
    );
    const bytes = Buffer.byteLength(text, 'utf8');
    if (bytes > maxBytes) {
      throw new StageError(
        'download_failed',
        `manifest ${url} exceeded maxBytes (${bytes} > ${maxBytes})`,
        2,
      );
    }
    return text;
  } catch (err) {
    if (err instanceof StageError) throw err;
    throw new StageError('download_failed', `failed to read manifest ${url}: ${(err as Error).message}`, 2);
  }
}

/**
 * Download `url` to `destFile` (`0600`) with bounded `maxBytes`, manual redirect loop
 * re-validating every `Location` via `assertAllowedUrl()` (rejecting `https -> http`
 * downgrade), and connect + per-chunk idle timeout.
 */
export async function downloadToFile(
  url: string,
  destFile: string,
  fetchFn: FetchFn,
  opts: DownloadToFileOptions = {},
): Promise<void> {
  const allowInsecureHttp = opts.allowInsecureHttp === true;
  const maxBytes = opts.maxBytes ?? DEFAULT_MAX_DOWNLOAD_BYTES;
  const idleTimeoutMs = opts.idleTimeoutMs ?? DEFAULT_DOWNLOAD_IDLE_TIMEOUT_MS;

  const { resp, controller } = await fetchFollowingRedirects(url, allowInsecureHttp, fetchFn, idleTimeoutMs);
  if (!resp.ok) {
    await resp.body?.cancel?.().catch(() => {});
    throw new StageError('download_failed', `HTTP ${resp.status} while fetching ${url}`, 2);
  }

  const contentLengthHeader = resp.headers?.get('content-length');
  let bytesTotal: number | undefined;
  if (contentLengthHeader !== null && contentLengthHeader !== undefined) {
    const contentLength = Number(contentLengthHeader);
    if (Number.isFinite(contentLength) && contentLength > maxBytes) {
      await resp.body?.cancel?.().catch(() => {});
      controller.abort(new Error('maxBytes exceeded'));
      throw new StageError(
        'download_failed',
        `download from ${url} exceeds maxBytes (${contentLength} > ${maxBytes})`,
        2,
      );
    }
    if (Number.isFinite(contentLength) && contentLength > 0) {
      bytesTotal = contentLength;
    }
  }

  const startedAt = Date.now();
  try {
    if (resp.body) {
      const reader = resp.body.getReader();
      const ws = createWriteStream(destFile, { mode: 0o600 });
      let streamErr: Error | null = null;
      ws.once('error', (err) => {
        streamErr = err;
      });
      let totalBytes = 0;
      try {
        for (;;) {
          if (streamErr) throw streamErr;
          const result = await withTimeout(
            reader.read(),
            idleTimeoutMs,
            `download idle from ${url}`,
            () => {
              controller.abort(new Error('idle timeout'));
              void reader.cancel(new Error('idle timeout')).catch(() => {});
            },
          );
          if (result.done) break;
          const chunk = result.value;
          totalBytes += chunk.byteLength;
          if (totalBytes > maxBytes) {
            controller.abort(new Error('maxBytes exceeded'));
            await reader.cancel(new Error('maxBytes exceeded')).catch(() => {});
            throw new StageError(
              'download_failed',
              `download from ${url} exceeded maxBytes (${totalBytes} > ${maxBytes})`,
              2,
            );
          }
          if (streamErr) throw streamErr;
          if (!ws.write(chunk)) {
            await once(ws, 'drain');
          }
          if (opts.onProgress) {
            const elapsedSec = Math.max(0.001, (Date.now() - startedAt) / 1000);
            opts.onProgress({
              bytesDone: totalBytes,
              ...(bytesTotal !== undefined ? { bytesTotal } : {}),
              bytesPerSec: Math.round(totalBytes / elapsedSec),
            });
          }
        }
        if (streamErr) throw streamErr;
        await new Promise<void>((resolveWrite, rejectWrite) => {
          ws.once('error', rejectWrite);
          ws.end(() => resolveWrite());
        });
      } catch (err) {
        ws.destroy();
        rmSync(destFile, { force: true });
        throw err;
      }
      return;
    }

    const buf = Buffer.from(
      await withTimeout(
        resp.arrayBuffer(),
        idleTimeoutMs,
        `download body from ${url}`,
        () => controller.abort(new Error(`download body timed out after ${idleTimeoutMs}ms`)),
      ),
    );
    if (buf.byteLength > maxBytes) {
      throw new StageError(
        'download_failed',
        `download from ${url} exceeded maxBytes (${buf.byteLength} > ${maxBytes})`,
        2,
      );
    }
    writeFileSync(destFile, buf, { mode: 0o600 });
  } catch (err) {
    rmSync(destFile, { force: true });
    if (err instanceof StageError) throw err;
    throw new StageError('download_failed', `failed to download ${url}: ${(err as Error).message}`, 2);
  }
}

interface ParsedManifest {
  version: string;
  url: string;
  sha256?: string;
}

async function loadManifest(
  source: string,
  allowInsecureHttp: boolean,
  fetchFn: FetchFn,
  idleTimeoutMs = DEFAULT_DOWNLOAD_IDLE_TIMEOUT_MS,
): Promise<ParsedManifest> {
  let rawText: string;
  if (isRemoteUrl(source)) {
    const { resp, controller } = await fetchFollowingRedirects(source, allowInsecureHttp, fetchFn, idleTimeoutMs);
    if (!resp.ok) {
      await resp.body?.cancel?.().catch(() => {});
      throw new StageError('download_failed', `HTTP ${resp.status} while fetching manifest ${source}`, 2);
    }
    rawText = await readBoundedText(resp, controller, source, MAX_MANIFEST_BYTES, idleTimeoutMs);
  } else {
    try {
      rawText = readFileSync(source, 'utf8');
    } catch (err) {
      throw new StageError('invalid_source', `cannot read manifest ${source}: ${(err as Error).message}`, 2);
    }
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (err) {
    throw new StageError('invalid_source', `invalid manifest JSON in ${source}: ${(err as Error).message}`, 2);
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new StageError('invalid_source', `manifest ${source} must be a JSON object`, 2);
  }
  const obj = parsed as Record<string, unknown>;
  if (typeof obj.version !== 'string' || obj.version.length === 0) {
    throw new StageError('invalid_source', `manifest ${source} missing non-empty "version"`, 2);
  }
  if (typeof obj.url !== 'string' || obj.url.length === 0) {
    throw new StageError('invalid_source', `manifest ${source} missing non-empty "url"`, 2);
  }

  let resolvedUrl = obj.url;
  if (isRemoteUrl(source)) {
    resolvedUrl = new URL(obj.url, source).toString();
    assertAllowedUrl(resolvedUrl, allowInsecureHttp);
  } else if (!isRemoteUrl(obj.url) && !isAbsolute(obj.url)) {
    resolvedUrl = resolve(dirname(resolve(source)), obj.url);
  }

  let sha256: string | undefined;
  if (obj.sha256 !== undefined) {
    if (typeof obj.sha256 !== 'string' || !/^[0-9a-fA-F]{64}$/.test(obj.sha256)) {
      throw new StageError('invalid_source', `manifest ${source} has invalid "sha256" hex digest`, 2);
    }
    sha256 = obj.sha256.toLowerCase();
  }

  return { version: obj.version, url: resolvedUrl, sha256 };
}

function linkDirectoryEntries(sourceDir: string, targetDir: string): void {
  mkdirSync(targetDir, { recursive: true, mode: 0o700 });
  for (const name of readdirSync(sourceDir)) {
    if (name === 'slot.json') continue;
    symlinkSync(join(sourceDir, name), join(targetDir, name));
  }
}

function swapDirectoryIntoSlot(slotsDir: string, slot: SlotId, stagedDir: string): void {
  const target = slotDir(slotsDir, slot);
  const oldBackup = join(slotsDir, `.old.${slot}.${process.pid}.${randomBytes(4).toString('hex')}`);
  const hadOld = existsSync(target);
  if (hadOld) {
    renameSync(target, oldBackup);
  }
  try {
    renameSync(stagedDir, target);
  } catch (err) {
    if (hadOld && !existsSync(target) && existsSync(oldBackup)) {
      try {
        renameSync(oldBackup, target);
      } catch {
        // Best-effort restore.
      }
    }
    throw err;
  }
  if (hadOld) {
    rmSync(oldBackup, { recursive: true, force: true });
  }
}

/**
 * The metadata of `slot` when it already holds a complete staging of the archive with `sha256` (the swap
 * into the slot happens only after `slot.json` is written, so a slot with matching metadata is whole).
 * A retry after a slow or interrupted update resumes from it instead of unpacking again.
 */
function reusableStagedSlot(
  slotsDir: string,
  slot: SlotId,
  sha256: string,
  profile: SlotProgramProfile,
  manifestVersion: string | undefined,
): SlotMetadata | null {
  const meta = readSlotMeta(slotsDir, slot);
  if (!meta || meta.sha256 !== sha256) return null;
  if (manifestVersion && meta.version !== manifestVersion) return null;
  try {
    const dir = slotDir(slotsDir, slot);
    verifyExtractedTree(dir);
    if (resolveSlotEntry(dir, profile.entryCandidates) !== meta.entry) return null;
  } catch {
    return null;
  }
  return meta;
}

/**
 * Stage `<source>` (local dir, `.tar.gz`/`.tgz` file/URL, or manifest `.json` file/URL)
 * into `<slotsDir>/<targetSlot>/` without touching the other slot, and write `slot.json`.
 */
export async function stageSlot(
  slotsDir: string,
  targetSlot: SlotId,
  source: string,
  opts: StageSlotOptions = {},
): Promise<SlotMetadata> {
  ensureSlotsDir(slotsDir);
  const profile = opts.profile ?? HOST_SLOT_PROFILE;
  const nowFn = opts.now ?? Date.now;
  const run = opts.runCommand ?? defaultCommandRunner;
  const fetchFn = opts.fetch ?? defaultFetch;
  const allowInsecureHttp = opts.allowInsecureHttp === true;
  const idleTimeoutMs = opts.idleTimeoutMs ?? DEFAULT_DOWNLOAD_IDLE_TIMEOUT_MS;

  let expectedSha = opts.sha256 ? opts.sha256.toLowerCase() : undefined;
  if (expectedSha && !/^[0-9a-f]{64}$/.test(expectedSha)) {
    throw new StageError('invalid_source', `invalid --sha256 digest: expected 64 hex chars`, 2);
  }

  let effectiveSource = source;
  let manifestVersion: string | undefined;

  if (isManifestPath(source)) {
    const manifest = await loadManifest(source, allowInsecureHttp, fetchFn, idleTimeoutMs);
    manifestVersion = manifest.version;
    effectiveSource = manifest.url;
    if (manifest.sha256) {
      if (expectedSha && expectedSha !== manifest.sha256) {
        throw new StageError(
          'sha256_mismatch',
          `manifest sha256 (${manifest.sha256}) does not match requested --sha256 (${expectedSha})`,
          2,
        );
      }
      expectedSha = manifest.sha256;
    }
  }

  const resumeFrom = (sha: string): SlotMetadata | null => {
    const staged = reusableStagedSlot(slotsDir, targetSlot, sha, profile, manifestVersion);
    if (!staged) return null;
    // Taken up by an update now: no longer only staged ahead (`prestaged`, EU-7).
    const { prestaged: _prestaged, ...rest } = staged;
    const meta: SlotMetadata = { ...rest, source, stagedAt: nowFn() };
    writeSlotMeta(slotsDir, targetSlot, meta);
    return meta;
  };
  const isArchive = isRemoteUrl(effectiveSource) || isTarballPath(effectiveSource);
  if (isArchive && expectedSha) {
    const resumed = resumeFrom(expectedSha);
    if (resumed) return resumed;
  }

  const workDir = join(slotsDir, `.stage.${targetSlot}.${process.pid}.${randomBytes(4).toString('hex')}`);
  let computedSha: string | undefined;

  try {
    let contentDir: string;

    if (isArchive) {
      mkdirSync(workDir, { recursive: true, mode: 0o700 });
      let tarballPath: string;
      if (isRemoteUrl(effectiveSource)) {
        assertAllowedUrl(effectiveSource, allowInsecureHttp);
        tarballPath = join(workDir, 'release.tar.gz');
        await downloadToFile(effectiveSource, tarballPath, fetchFn, {
          allowInsecureHttp,
          maxBytes: opts.maxBytes,
          idleTimeoutMs,
        });
      } else {
        tarballPath = resolve(effectiveSource);
        if (!existsSync(tarballPath) || !statSync(tarballPath).isFile()) {
          throw new StageError('invalid_source', `tarball not found: ${effectiveSource}`, 2);
        }
      }

      computedSha = sha256File(tarballPath);
      if (expectedSha && computedSha !== expectedSha) {
        throw new StageError(
          'sha256_mismatch',
          `sha256 mismatch for ${effectiveSource}: expected ${expectedSha}, got ${computedSha}`,
          2,
        );
      }
      const resumed = resumeFrom(computedSha);
      if (resumed) return resumed;

      const extractDir = join(workDir, 'unpacked');
      // Always use real `tar` command for safe extraction; probeSlotVersion uses `run`.
      await extractTarballSafely(tarballPath, extractDir, defaultCommandRunner);
      contentDir = maybeUnwrapSingleTopDir(extractDir, profile.entryCandidates);
      // Verify symlinks (iteratively) and file types against the FINAL unwrapped slot root!
      verifyExtractedTree(contentDir);
    } else {
      const localDir = resolve(effectiveSource);
      if (!existsSync(localDir) || !statSync(localDir).isDirectory()) {
        throw new StageError('invalid_source', `source directory not found: ${effectiveSource}`, 2);
      }
      // Verify entrypoint on source before copying/linking.
      resolveSlotEntry(localDir, profile.entryCandidates);
      contentDir = join(workDir, 'content');
      if (opts.link) {
        linkDirectoryEntries(localDir, contentDir);
      } else {
        mkdirSync(workDir, { recursive: true, mode: 0o700 });
        cpSync(localDir, contentDir, { recursive: true, verbatimSymlinks: true });
      }
    }

    const entry = resolveSlotEntry(contentDir, profile.entryCandidates);
    const probed = await probeSlotVersion(contentDir, entry, {
      runCommand: run,
      timeoutMs: opts.probeTimeoutMs,
      profile,
    });

    if (manifestVersion && probed.version !== manifestVersion) {
      throw new StageError(
        'version_mismatch',
        `manifest declared version ${manifestVersion}, but staged binary reported ${probed.version}`,
        2,
      );
    }

    const keeperFingerprint =
      probed.keeperFingerprint ?? computeSlotKeeperFingerprint(contentDir, profile.fingerprintCompanions);
    const meta: SlotMetadata = {
      version: probed.version,
      schemaVersion: probed.schemaVersion,
      minReaderVersion: probed.minReaderVersion,
      source,
      stagedAt: nowFn(),
      entry,
      ...(computedSha ? { sha256: computedSha } : {}),
      ...(keeperFingerprint ? { keeperFingerprint } : {}),
    };

    // Write `slot.json` inside the staged directory before swapping into `<slotsDir>/<targetSlot>`.
    const slotJsonTmp = join(contentDir, 'slot.json');
    writeFileSync(slotJsonTmp, JSON.stringify(meta, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });

    swapDirectoryIntoSlot(slotsDir, targetSlot, contentDir);
    // Ensure `slot.json` is written cleanly (and in case link/swap needed normalization).
    writeSlotMeta(slotsDir, targetSlot, meta);
    return meta;
  } finally {
    rmSync(workDir, { recursive: true, force: true });
  }
}

/**
 * What a release source is, told without staging it (nothing in the slots is touched): its SHA-256 (what `--sha256`
 * or its manifest says, or a local tarball's own) and its version (a manifest's, or what a source directory's entry
 * reports). A field is absent when it cannot be told without fetching or unpacking the release (a remote tarball
 * without `--sha256`), or when the source cannot be read: staging says why then.
 */
export async function identifySource(
  source: string,
  opts: StageSlotOptions = {},
): Promise<{ sha256?: string; version?: string }> {
  const profile = opts.profile ?? HOST_SLOT_PROFILE;
  let sha = opts.sha256 ? opts.sha256.toLowerCase() : undefined;
  let version: string | undefined;
  let effective = source;
  try {
    if (isManifestPath(source)) {
      const manifest = await loadManifest(
        source,
        opts.allowInsecureHttp === true,
        opts.fetch ?? defaultFetch,
        opts.idleTimeoutMs ?? DEFAULT_DOWNLOAD_IDLE_TIMEOUT_MS,
      );
      version = manifest.version;
      effective = manifest.url;
      sha = manifest.sha256 ?? sha;
    }
    if (isRemoteUrl(effective) || isTarballPath(effective)) {
      const path = resolve(effective);
      if (!sha && !isRemoteUrl(effective) && existsSync(path) && statSync(path).isFile()) sha = sha256File(path);
    } else if (!version) {
      const dir = resolve(effective);
      if (existsSync(dir) && statSync(dir).isDirectory()) {
        const entry = resolveSlotEntry(dir, profile.entryCandidates);
        version = (await probeSlotVersion(dir, entry, { runCommand: opts.runCommand, timeoutMs: opts.probeTimeoutMs, profile }))
          .version;
      }
    }
  } catch {
    // Not told here: staging reads the source again, and says what is wrong with it.
  }
  return { ...(sha ? { sha256: sha } : {}), ...(version ? { version } : {}) };
}

/**
 * Seed `<slotsDir>` from `<seedDir>` into slot `a` + `slots/current -> a` ONLY when:
 * - `slots/current` is absent, OR
 * - `<seedDir>` reports a SemVer strictly newer than the current active slot's version.
 * Never overwrites a newer in-place updated slot on a persistent volume.
 */
export async function seedSlot(
  slotsDir: string,
  seedDir: string,
  opts: SeedSlotOptions = {},
): Promise<SeedSlotResult> {
  ensureSlotsDir(slotsDir);
  const resolvedSeed = resolve(seedDir);
  if (!existsSync(resolvedSeed) || !statSync(resolvedSeed).isDirectory()) {
    throw new StageError('invalid_source', `seed directory not found: ${seedDir}`, 2);
  }
  const profile = opts.profile ?? HOST_SLOT_PROFILE;
  const seedEntry = resolveSlotEntry(resolvedSeed, profile.entryCandidates);
  const seedProbe = await probeSlotVersion(resolvedSeed, seedEntry, {
    runCommand: opts.runCommand,
    timeoutMs: opts.probeTimeoutMs,
    profile,
  });

  const currentSlot = readCurrentSlot(slotsDir);
  const targetSlot = opts.targetSlot ?? 'a';

  if (currentSlot !== null) {
    const currentMeta = readSlotMeta(slotsDir, currentSlot);
    if (currentMeta) {
      if (compareSemver(seedProbe.version, currentMeta.version) <= 0) {
        return {
          seeded: false,
          slot: currentSlot,
          currentVersion: currentMeta.version,
          seedVersion: seedProbe.version,
          reason: 'current_is_same_or_newer',
        };
      }
      const meta = await stageSlot(slotsDir, targetSlot, resolvedSeed, opts);
      setCurrentSlot(slotsDir, targetSlot);
      const state = readKeeperState(slotsDir);
      state.active = targetSlot;
      writeKeeperState(slotsDir, state);
      return {
        seeded: true,
        slot: targetSlot,
        meta,
        previousVersion: currentMeta.version,
        reason: 'seed_is_newer',
      };
    }
    // `slots/current` existed but its metadata was missing; repair via seed.
    const meta = await stageSlot(slotsDir, targetSlot, resolvedSeed, opts);
    setCurrentSlot(slotsDir, targetSlot);
    const state = readKeeperState(slotsDir);
    state.active = targetSlot;
    writeKeeperState(slotsDir, state);
    return {
      seeded: true,
      slot: targetSlot,
      meta,
      reason: 'repaired_missing_meta',
    };
  }

  const meta = await stageSlot(slotsDir, targetSlot, resolvedSeed, opts);
  setCurrentSlot(slotsDir, targetSlot);
  const state = readKeeperState(slotsDir);
  state.active = targetSlot;
  writeKeeperState(slotsDir, state);
  return {
    seeded: true,
    slot: targetSlot,
    meta,
    reason: 'initial_seed',
  };
}

/**
 * Run read-only pre-flight check (`TS-5`) against a staged slot:
 * `<slot> host check [--config <cfg>] --against-schema <activeSchema> --json`.
 */
export async function runPreflightCheck(
  slotsDir: string,
  slot: SlotId,
  opts: PreflightCheckOptions,
): Promise<PreflightCheckResult> {
  const profile = opts.profile ?? HOST_SLOT_PROFILE;
  const dir = resolve(slotDir(slotsDir, slot));
  const meta = readSlotMeta(slotsDir, slot);
  const entry = meta?.entry ?? resolveSlotEntry(dir, profile.entryCandidates);
  const run = opts.runCommand ?? defaultCommandRunner;
  const { command, prefixArgs } = buildEntryInvocation(dir, entry);

  const checkArgs = profile.checkArgs({
    configPath: opts.configPath,
    envFile: opts.envFile,
    againstSchema: opts.againstSchema,
    stateDir: opts.stateDir,
  });
  const args = [...prefixArgs, ...checkArgs];

  let res: CommandRunResult;
  try {
    res = await run(command, args, {
      cwd: dir,
      timeoutMs: opts.timeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS,
      env: { ...process.env, ...opts.env, AIO_SLOT_DIR: dir },
    });
  } catch (err) {
    return {
      ok: false,
      exitCode: 1,
      code: 'check_failed',
      reason: `pre-flight check invocation failed: ${(err as Error).message}`,
    };
  }

  const parsed = parseJsonObject(res.stdout) ?? parseJsonObject(res.stderr);
  if (res.exitCode === 124 && !parsed) {
    // Killed at the deadline: says the machine was slow, not that the release is bad.
    return {
      ok: false,
      exitCode: 124,
      code: 'check_timeout',
      reason: `pre-flight check did not finish within ${Math.round((opts.timeoutMs ?? DEFAULT_CHECK_TIMEOUT_MS) / 1000)}s`,
      version: meta?.version,
    };
  }
  const parsedMinReader =
    parsed && typeof parsed.minReaderVersion === 'number' ? parsed.minReaderVersion : meta?.minReaderVersion;
  const parsedSchema =
    parsed && typeof parsed.schemaVersion === 'number' ? parsed.schemaVersion : meta?.schemaVersion;
  const parsedVersion =
    parsed && typeof parsed.version === 'string' ? parsed.version : meta?.version;
  const parsedCode = parsed && typeof parsed.code === 'string' ? parsed.code : undefined;
  const parsedReason =
    parsed && typeof parsed.reason === 'string'
      ? parsed.reason
      : parsed && typeof parsed.error === 'string'
        ? parsed.error
        : undefined;

  // Check non-schema check failures (e.g., broken config/module with exitCode 1) BEFORE
  // static schema mismatch so `--allow-irreversible-migration` never bypasses a broken config!
  if (res.exitCode !== 0 && res.exitCode !== 65 && parsedCode !== 'incompatible_rollback_schema') {
    return {
      ok: false,
      exitCode: res.exitCode,
      code: parsedCode ?? 'check_failed',
      reason: parsedReason ?? ((res.stderr || res.stdout).trim() || `host check exited ${res.exitCode}`),
      version: parsedVersion,
      schemaVersion: parsedSchema,
      minReaderVersion: parsedMinReader,
      raw: parsed ?? undefined,
    };
  }

  if (
    res.exitCode === 65 ||
    parsedCode === 'incompatible_rollback_schema' ||
    (typeof parsedMinReader === 'number' && parsedMinReader > opts.againstSchema)
  ) {
    return {
      ok: false,
      exitCode: 65,
      code: 'incompatible_rollback_schema',
      reason:
        parsedReason ??
        `target ${parsedVersion ?? slot} requires schema reader >= ${parsedMinReader ?? '?'}, but active slot supports up to ${opts.againstSchema}`,
      version: parsedVersion,
      schemaVersion: parsedSchema,
      minReaderVersion: parsedMinReader,
      raw: parsed ?? undefined,
    };
  }

  if (parsed && parsed.ok === false) {
    return {
      ok: false,
      exitCode: 1,
      code: parsedCode ?? 'check_failed',
      reason: parsedReason ?? ((res.stderr || res.stdout).trim() || 'host check reported ok=false'),
      version: parsedVersion,
      schemaVersion: parsedSchema,
      minReaderVersion: parsedMinReader,
      raw: parsed ?? undefined,
    };
  }

  return {
    ok: true,
    exitCode: 0,
    version: parsedVersion,
    schemaVersion: parsedSchema,
    minReaderVersion: parsedMinReader,
    raw: parsed ?? undefined,
  };
}

/**
 * Resolve a release `<source>` (local directory, `.tar.gz`/`.tgz`, `https://` URL, or manifest
 * `.json`) into a readable directory + entrypoint for read-only inspection (`aio host preflight`)
 * without touching any live slot. Callers MUST invoke `cleanup()` in a `finally` block.
 */
export async function resolveReleaseSourceForInspect(
  source: string,
  opts: Pick<StageSlotOptions, 'sha256' | 'allowInsecureHttp' | 'fetch' | 'maxBytes' | 'idleTimeoutMs' | 'profile'> = {},
): Promise<InspectedReleaseSource> {
  const profile = opts.profile ?? HOST_SLOT_PROFILE;
  const fetchFn = opts.fetch ?? defaultFetch;
  const allowInsecureHttp = opts.allowInsecureHttp === true;
  const idleTimeoutMs = opts.idleTimeoutMs ?? DEFAULT_DOWNLOAD_IDLE_TIMEOUT_MS;

  let expectedSha = opts.sha256 ? opts.sha256.toLowerCase() : undefined;
  if (expectedSha && !/^[0-9a-f]{64}$/.test(expectedSha)) {
    throw new StageError('invalid_source', `invalid --sha256 digest: expected 64 hex chars`, 2);
  }

  let effectiveSource = source;
  if (isManifestPath(source)) {
    const manifest = await loadManifest(source, allowInsecureHttp, fetchFn, idleTimeoutMs);
    effectiveSource = manifest.url;
    if (manifest.sha256) {
      if (expectedSha && expectedSha !== manifest.sha256) {
        throw new StageError(
          'sha256_mismatch',
          `manifest sha256 (${manifest.sha256}) does not match requested --sha256 (${expectedSha})`,
          2,
        );
      }
      expectedSha = manifest.sha256;
    }
  }

  if (!isRemoteUrl(effectiveSource) && !isTarballPath(effectiveSource)) {
    const localDir = resolve(effectiveSource);
    if (!existsSync(localDir) || !statSync(localDir).isDirectory()) {
      throw new StageError('invalid_source', `source directory not found: ${effectiveSource}`, 2);
    }
    const entry = resolveSlotEntry(localDir, profile.entryCandidates);
    return { dir: localDir, entry, cleanup: () => undefined };
  }

  const workDir = mkdtempSync(join(tmpdir(), 'aio-preflight-src-'));
  try {
    let tarballPath: string;
    if (isRemoteUrl(effectiveSource)) {
      assertAllowedUrl(effectiveSource, allowInsecureHttp);
      tarballPath = join(workDir, 'release.tar.gz');
      await downloadToFile(effectiveSource, tarballPath, fetchFn, {
        allowInsecureHttp,
        maxBytes: opts.maxBytes,
        idleTimeoutMs,
      });
    } else {
      tarballPath = resolve(effectiveSource);
      if (!existsSync(tarballPath) || !statSync(tarballPath).isFile()) {
        throw new StageError('invalid_source', `tarball not found: ${effectiveSource}`, 2);
      }
    }

    if (expectedSha) {
      const computedSha = sha256File(tarballPath);
      if (computedSha !== expectedSha) {
        throw new StageError(
          'sha256_mismatch',
          `sha256 mismatch for ${effectiveSource}: expected ${expectedSha}, got ${computedSha}`,
          2,
        );
      }
    }

    const extractDir = join(workDir, 'unpacked');
    await extractTarballSafely(tarballPath, extractDir, defaultCommandRunner);
    const contentDir = maybeUnwrapSingleTopDir(extractDir, profile.entryCandidates);
    verifyExtractedTree(contentDir);
    const entry = resolveSlotEntry(contentDir, profile.entryCandidates);
    return {
      dir: contentDir,
      entry,
      cleanup: () => {
        try {
          rmSync(workDir, { recursive: true, force: true });
        } catch {
          // ignore cleanup failure
        }
      },
    };
  } catch (err) {
    try {
      rmSync(workDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup failure
    }
    throw err;
  }
}

export const DEFAULT_LIVE_PREFLIGHT_TIMEOUT_MS = 120_000;

/**
 * Run live-state snapshot preflight against a staged slot:
 * `<slot> host preflight [--config <cfg>] [--env-file <env>] [--data-dir <dir>] --against-schema <n> --json`.
 * Never silently skips on failure, timeout, oversized state, or an older binary lacking `host preflight`.
 */
export async function runLivePreflight(
  slotsDir: string,
  slot: SlotId,
  opts: LivePreflightOptions,
): Promise<LivePreflightRunResult> {
  const profile = opts.profile ?? HOST_SLOT_PROFILE;
  if (!profile.preflightArgs) {
    return { ok: true, exitCode: 0 };
  }
  const dir = resolve(slotDir(slotsDir, slot));
  const meta = readSlotMeta(slotsDir, slot);
  const entry = meta?.entry ?? resolveSlotEntry(dir, profile.entryCandidates);
  const run = opts.runCommand ?? defaultCommandRunner;
  const { command, prefixArgs } = buildEntryInvocation(dir, entry);
  const timeoutMs = opts.timeoutMs ?? DEFAULT_LIVE_PREFLIGHT_TIMEOUT_MS;

  const preflightArgs = profile.preflightArgs({
    configPath: opts.configPath,
    envFile: opts.envFile,
    dataDir: opts.dataDir,
    againstSchema: opts.againstSchema,
    maxSnapshotBytes: opts.maxSnapshotBytes,
    timeoutMs,
    sourceLabel: opts.sourceLabel ?? slot,
  });
  const args = [...prefixArgs, ...preflightArgs];

  let res: CommandRunResult;
  try {
    res = await run(command, args, {
      cwd: dir,
      timeoutMs,
      env: { ...process.env, ...opts.env, AIO_SLOT_DIR: dir },
    });
  } catch (err) {
    return {
      ok: false,
      exitCode: 1,
      code: 'preflight_failed',
      reason: `live-state preflight invocation failed: ${(err as Error).message}`,
    };
  }

  const parsed = parseJsonObject(res.stdout) ?? parseJsonObject(res.stderr);
  const preflight =
    parsed && typeof parsed.outcome === 'string' && Array.isArray(parsed.restoreFailures)
      ? (parsed as unknown as HostPreflightResult)
      : undefined;

  if (res.exitCode === 124) {
    const reason =
      preflight?.fatal ??
      preflight?.message ??
      `live-state preflight timed out after ${timeoutMs}ms`;
    return {
      ok: false,
      exitCode: 124,
      code: 'preflight_timeout',
      reason,
      ...(preflight ? { preflight } : {}),
    };
  }

  if (!preflight && res.exitCode !== 0) {
    const combined = `${res.stderr}\n${res.stdout}`.trim();
    if (/unknown host subcommand.*preflight/i.test(combined)) {
      return {
        ok: false,
        exitCode: 65,
        code: 'preflight_unsupported',
        reason: `target release in slot ${slot} (${meta?.version ?? 'unknown'}) does not support \`aio host preflight\``,
      };
    }
    return {
      ok: false,
      exitCode: res.exitCode || 1,
      code: 'preflight_failed',
      reason: combined || `live-state preflight exited ${res.exitCode}`,
    };
  }

  if (res.exitCode !== 0 || (preflight && !preflight.ok)) {
    const code = preflight?.code ?? (res.exitCode === 65 ? 'preflight_refused' : 'preflight_fatal');
    const reason =
      preflight?.fatal ??
      preflight?.message ??
      ((res.stderr || res.stdout).trim() || `live-state preflight failed (exit ${res.exitCode})`);
    return {
      ok: false,
      exitCode: res.exitCode || 1,
      code,
      reason,
      ...(preflight ? { preflight } : {}),
    };
  }

  return {
    ok: true,
    exitCode: 0,
    ...(preflight ? { preflight } : {}),
  };
}
