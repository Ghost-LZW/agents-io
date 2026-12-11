import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeSync,
  type Stats,
} from 'node:fs';
import { dirname, extname, join, resolve } from 'node:path';
import {
  EXEC_BLOB_LIMITS,
  safeAttachmentLabel,
  safeAttachmentMime,
  type BlobAccess,
  type ExecBlobChunk,
  type ExecBlobChunkGet,
  type ExecBlobPut,
  type ExecBlobPutAck,
  type MediaBlock,
} from '@agents-io/protocol';

const SHA256_REF_RE = /^sha256:([0-9a-f]{64})$/;
const DEFAULT_MAX_CACHE_BYTES = 128 * 1024 * 1024;
const DEFAULT_MAX_CACHE_AGE_MS = 14 * 86_400_000;
const MAX_STAGE_SEQ_ATTEMPTS = 1024;

export interface ExecutorBlobClientOptions {
  /** Cache directory under `<stateDir>/blobs`. */
  blobsDir: string;
  /** Whether the active host link advertised `EXEC_HOST_FEATURES.blobs`. */
  hasBlobsFeature: () => boolean;
  /** Send one `blob.chunk.get` request over the host link and await its `blob.chunk` response. */
  requestChunk: (req: ExecBlobChunkGet) => Promise<ExecBlobChunk>;
  /** Whether the active host link advertised `EXEC_HOST_FEATURES.blobPut` (it takes pushed blobs, HX-13). */
  hasPutFeature?: () => boolean;
  /** Send one `blob.put` chunk over the host link and await its `blob.put.ack`. */
  sendPut?: (frame: ExecBlobPut) => Promise<ExecBlobPutAck>;
  /** Bytes waiting to be pushed at most (default 64 MiB); a blob past it stays a reference. */
  maxPendingPutBytes?: number;
  /** Delay before a push that failed for a passing reason (the link dropped, the host busy) is tried again (default 5 s). */
  putRetryMs?: number;
  /** LRU cache cap in bytes (default 128 MiB). */
  maxCacheBytes?: number;
  /** A cached blob unused this long goes at the next eviction, and at start (default 14 days, as the host's store). */
  maxCacheAgeMs?: number;
  log?: (level: 'debug' | 'info' | 'warn' | 'error', msg: string) => void;
}

interface CachedBlobMeta {
  ref: string;
  mime: string;
  name?: string;
  size: number;
  file: string;
  lastUsedAt: number;
}

interface CachedBlob {
  path: string;
  mime: string;
  name?: string;
  size: number;
  bytes?: Buffer;
}

type FetchResult =
  | { ok: true; entry: CachedBlob }
  | { ok: false; code?: string; message: string; err: unknown };

function extOfMime(mime: string): string {
  const m = mime.toLowerCase().split(';')[0]!.trim();
  const known: Record<string, string> = {
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/gif': 'gif',
    'image/webp': 'webp',
    'image/bmp': 'bmp',
    'image/tiff': 'tiff',
    'image/heic': 'heic',
    'application/pdf': 'pdf',
    'text/plain': 'txt',
    'text/markdown': 'md',
    'text/csv': 'csv',
    'application/json': 'json',
    'audio/opus': 'opus',
    'audio/ogg': 'ogg',
    'audio/mpeg': 'mp3',
    'audio/wav': 'wav',
    'audio/webm': 'webm',
    'video/mp4': 'mp4',
  };
  return known[m] ?? 'bin';
}

function assertSafeRef(ref: string): { expectedSha256?: string; cacheKey: string } {
  if (
    !ref ||
    ref.length > 256 ||
    /[\x00-\x1f\x7f\\]/.test(ref) ||
    ref.startsWith('/') ||
    /(?:^|\/)\.\.(?:$|\/)/.test(ref)
  ) {
    throw new Error(`invalid blob ref: ${ref}`);
  }
  if (ref.startsWith('sha256:')) {
    const m = SHA256_REF_RE.exec(ref);
    if (!m) throw new Error(`invalid sha256 blob ref: ${ref}`);
    return { expectedSha256: m[1]!, cacheKey: m[1]! };
  }
  return { cacheKey: createHash('sha256').update(ref).digest('hex') };
}

function assertSafeAttachmentName(name: string): void {
  if (
    name.includes('\0') ||
    name.includes('/') ||
    name.includes('\\') ||
    name === '.' ||
    name === '..' ||
    /(?:^|[\\/])\.\.(?:$|[\\/])/.test(name) ||
    name.includes('..')
  ) {
    throw new Error(`invalid attachment name (path traversal rejected): ${name}`);
  }
}

function sanitizeAttachmentName(name: string | undefined, mime: string, fallbackStem: string): string {
  if (name !== undefined) assertSafeAttachmentName(name);
  const rawExt = name ? extname(name) : '';
  const hasStemBeforeExt = name !== undefined && rawExt !== '' && name.length > rawExt.length;
  // Always derive the staged file extension from the verified MIME type, never the client name.
  const ext = `.${extOfMime(mime)}`;
  const rawStem = name ? (hasStemBeforeExt ? name.slice(0, name.length - rawExt.length) : name) : fallbackStem;
  const stem = safeAttachmentLabel(rawStem, 64) ?? fallbackStem;
  return `${stem}${ext}`;
}

function writeAllSync(fd: number, data: Uint8Array): void {
  let written = 0;
  while (written < data.byteLength) {
    written += writeSync(fd, data, written, data.byteLength - written);
  }
}

function atomicWritePrivate(path: string, bytes: Uint8Array | string): void {
  const tmp = `${path}.${randomBytes(6).toString('hex')}.tmp`;
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);
  let fd = -1;
  try {
    fd = openSync(tmp, flags, 0o600);
    fchmodSync(fd, 0o600);
    writeAllSync(fd, typeof bytes === 'string' ? Buffer.from(bytes, 'utf8') : bytes);
    closeSync(fd);
    fd = -1;
    renameSync(tmp, path);
  } catch (e) {
    if (fd >= 0) {
      try {
        closeSync(fd);
      } catch {}
    }
    rmSync(tmp, { force: true });
    throw e;
  }
}

function assertPrivateDirStat(dir: string, st: Stats): void {
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`${dir} must be a real directory (refusing symlink or non-directory)`);
  }
  const uid = process.getuid?.();
  if (uid !== undefined && st.uid !== uid) {
    throw new Error(`${dir} must be owned by uid ${uid} (found uid ${st.uid})`);
  }
}

/**
 * Ensure `dir` exists as a private (0700) real directory owned by the current user.
 * Checks `lstat` before creating/using so symlinks (including dangling symlinks) are never
 * followed or `chmod`ded, and tightens permissions via `O_DIRECTORY|O_NOFOLLOW` + `fchmodSync`.
 */
export function ensurePrivateDirectory(dir: string): void {
  let st: Stats | undefined;
  try {
    st = lstatSync(dir);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
  if (st) {
    assertPrivateDirStat(dir, st);
  } else {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    st = lstatSync(dir);
    assertPrivateDirStat(dir, st);
  }
  if (constants.O_DIRECTORY !== undefined && constants.O_NOFOLLOW !== undefined) {
    let dfd = -1;
    try {
      dfd = openSync(dir, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
      const fst = fstatSync(dfd);
      assertPrivateDirStat(dir, fst);
      if ((fst.mode & 0o777) !== 0o700) {
        fchmodSync(dfd, 0o700);
      }
    } catch (e) {
      const code = (e as NodeJS.ErrnoException).code;
      if (code === 'ELOOP' || code === 'ENOTDIR') {
        throw new Error(`${dir} must be a real directory (refusing symlink or non-directory)`);
      }
      throw e;
    } finally {
      if (dfd >= 0) {
        try {
          closeSync(dfd);
        } catch {}
      }
    }
  } else {
    const fresh = lstatSync(dir);
    assertPrivateDirStat(dir, fresh);
    if ((fresh.mode & 0o777) !== 0o700) {
      chmodSync(dir, 0o700);
    }
  }
}

/**
 * Pull-based blob cache and per-session attachment stager for the executor (`EXEC_HOST_FEATURES.blobs`).
 * Implements `BlobAccess` (`stat`, `get`) for headless adapters and `stageForSession` (always copy,
 * never hardlink) for pane-hosted sessions.
 */
export class ExecutorBlobClient implements BlobAccess {
  readonly blobsDir: string;
  private readonly maxCacheBytes: number;
  private readonly maxCacheAgeMs: number;
  private readonly inflight = new Map<string, Promise<FetchResult>>();
  private readonly seqByDir = new Map<string, number>();

  constructor(private readonly o: ExecutorBlobClientOptions) {
    this.blobsDir = resolve(o.blobsDir);
    this.maxCacheBytes = o.maxCacheBytes ?? DEFAULT_MAX_CACHE_BYTES;
    this.maxCacheAgeMs = o.maxCacheAgeMs ?? DEFAULT_MAX_CACHE_AGE_MS;
    this.evictLru('');
  }

  /** Whether the connected host supports blob chunk pulls. */
  get available(): boolean {
    return this.o.hasBlobsFeature();
  }

  async stat(ref: string): Promise<{ path: string; mime: string; name?: string; size: number } | undefined> {
    const parsed = assertSafeRef(ref);
    const cached = this.readVerifiedCache(parsed.cacheKey, parsed.expectedSha256);
    if (cached) return cached;
    if (!this.o.hasBlobsFeature()) return undefined;
    try {
      return await this.fetchAndCache(ref, parsed.cacheKey, parsed.expectedSha256, { optional: true });
    } catch (e) {
      if ((e as { code?: string })?.code === 'not_found' || (e as { code?: string })?.code === 'forbidden') {
        return undefined;
      }
      throw e;
    }
  }

  async get(ref: string): Promise<{ bytes: Uint8Array; mime: string; name?: string }> {
    const parsed = assertSafeRef(ref);
    const cached = this.readVerifiedCache(parsed.cacheKey, parsed.expectedSha256);
    if (cached) {
      const bytes = cached.bytes ?? readFileSync(cached.path);
      return {
        bytes: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength),
        mime: cached.mime,
        ...(cached.name !== undefined ? { name: cached.name } : {}),
      };
    }
    if (!this.o.hasBlobsFeature()) {
      throw Object.assign(new Error(`host does not support blob transfer for ${ref}`), { code: 'blobs_unsupported' });
    }
    const fetched = await this.fetchAndCache(ref, parsed.cacheKey, parsed.expectedSha256, { optional: false });
    if (!fetched) {
      throw Object.assign(new Error(`blob not found: ${ref}`), { code: 'not_found' });
    }
    const bytes = fetched.bytes ?? readFileSync(fetched.path);
    return {
      bytes: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength),
      mime: fetched.mime,
      ...(fetched.name !== undefined ? { name: fetched.name } : {}),
    };
  }

  /**
   * Stage a `MediaBlock` into a private per-session directory (`attachDir/<seq>-<safeName>`).
   * Always creates the destination exclusively (`O_CREAT|O_EXCL`, mode 0600, advancing `seq` on `EEXIST`),
   * writes through that descriptor, and never follows symlinks or `chmod`s by path.
   */
  async stageForSession(
    attachDir: string,
    block: MediaBlock,
  ): Promise<{ path: string; mime: string; name?: string }> {
    const parsed = assertSafeRef(block.ref);
    if (block.name !== undefined) assertSafeAttachmentName(block.name);
    const resolvedAttachDir = resolve(attachDir);
    ensurePrivateDirectory(resolvedAttachDir);

    let cached = this.readVerifiedCache(parsed.cacheKey, parsed.expectedSha256);
    if (!cached) {
      if (!this.o.hasBlobsFeature()) {
        throw Object.assign(new Error(`host does not support blob transfer for ${block.ref}`), { code: 'blobs_unsupported' });
      }
      cached = await this.fetchAndCache(block.ref, parsed.cacheKey, parsed.expectedSha256, { optional: false });
    }
    if (!cached) {
      throw Object.assign(new Error(`blob not found: ${block.ref}`), { code: 'not_found' });
    }
    // Re-verify attachDir synchronously right before exclusive file creation (after async fetch).
    ensurePrivateDirectory(resolvedAttachDir);

    const effectiveMime = safeAttachmentMime(block.mime || cached.mime);
    const effectiveName = block.name ?? cached.name;
    const safeName = sanitizeAttachmentName(effectiveName, effectiveMime, block.type);

    const createFlags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0);
    let dest = '';
    let destFd = -1;
    for (let attempt = 0; attempt < MAX_STAGE_SEQ_ATTEMPTS; attempt++) {
      const seq = this.nextSeq(resolvedAttachDir);
      const candidate = join(resolvedAttachDir, `${seq}-${safeName}`);
      if (dirname(resolve(candidate)) !== resolvedAttachDir) {
        throw new Error(`invalid staged attachment path: ${candidate}`);
      }
      try {
        destFd = openSync(candidate, createFlags, 0o600);
        dest = candidate;
        break;
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'EEXIST') continue;
        throw e;
      }
    }
    if (destFd < 0) {
      throw new Error(`failed to allocate unique staged attachment path in ${resolvedAttachDir}`);
    }

    // Write directly through the exclusively-created fd (never copy/chmod by path, never hardlink).
    try {
      fchmodSync(destFd, 0o600);
      if (cached.bytes !== undefined) {
        writeAllSync(destFd, cached.bytes);
      } else {
        const srcFd = openSync(cached.path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
        try {
          const buf = Buffer.allocUnsafe(64 * 1024);
          for (;;) {
            const n = readSync(srcFd, buf, 0, buf.length, null);
            if (n === 0) break;
            writeAllSync(destFd, buf.subarray(0, n));
          }
        } finally {
          closeSync(srcFd);
        }
      }
      closeSync(destFd);
      destFd = -1;
    } catch (e) {
      if (destFd >= 0) {
        try {
          closeSync(destFd);
        } catch {}
      }
      try {
        unlinkSync(dest);
      } catch {}
      throw e;
    }

    return {
      path: dest,
      mime: effectiveMime,
      ...(effectiveName !== undefined ? { name: safeName } : {}),
    };
  }

  /**
   * Put bytes read on this machine into the host's blob store (HX-13, exec-wire `blob.put`): the
   * `sha256:` ref at once, the bytes pushed after, a chunk at a time, once per ref; a push the link
   * dropped is tried again. Undefined when the host takes no pushes, or the bytes are too large or
   * would overflow what may wait.
   */
  put(bytes: Uint8Array, mime: string): string | undefined {
    if (!this.o.sendPut || !this.o.hasPutFeature?.()) return undefined;
    if (bytes.byteLength === 0 || bytes.byteLength > EXEC_BLOB_LIMITS.maxPutBytes) return undefined;
    const ref = `sha256:${createHash('sha256').update(bytes).digest('hex')}`;
    if (this.pushed.has(ref) || this.queued.has(ref)) return ref;
    if (this.queuedBytes + bytes.byteLength > (this.o.maxPendingPutBytes ?? 64 * 1024 * 1024)) return undefined;
    this.queued.set(ref, { bytes, mime });
    this.queuedBytes += bytes.byteLength;
    void this.pump();
    return ref;
  }

  private readonly queued = new Map<string, { bytes: Uint8Array; mime: string }>();
  private queuedBytes = 0;
  /** Refs pushed (the host has them): the most recent 1024. */
  private readonly pushed = new Set<string>();
  private pumping = false;
  private retry: NodeJS.Timeout | undefined;

  private async pump(): Promise<void> {
    if (this.pumping) return;
    this.pumping = true;
    try {
      for (;;) {
        const next = this.queued.entries().next();
        if (next.done) return;
        const [ref, b] = next.value;
        const outcome = await this.push(ref, b.bytes, b.mime);
        if (outcome === 'later') {
          if (!this.retry) {
            this.retry = setTimeout(() => {
              this.retry = undefined;
              void this.pump();
            }, this.o.putRetryMs ?? 5_000);
            this.retry.unref?.();
          }
          return;
        }
        this.queued.delete(ref);
        this.queuedBytes -= b.bytes.byteLength;
        if (outcome === 'stored') {
          this.pushed.add(ref);
          for (const k of this.pushed) {
            if (this.pushed.size <= 1024) break;
            this.pushed.delete(k);
          }
        }
      }
    } finally {
      this.pumping = false;
    }
  }

  /** One blob, a chunk at a time: `stored`, `later` (a passing failure: tried again), or `dropped`. */
  private async push(ref: string, bytes: Uint8Array, mime: string): Promise<'stored' | 'later' | 'dropped'> {
    if (!this.o.hasPutFeature?.()) return 'later';
    const reqId = randomUUID();
    const step = EXEC_BLOB_LIMITS.maxChunkBytes;
    for (let offset = 0; offset < bytes.byteLength || offset === 0; offset += step) {
      const end = Math.min(bytes.byteLength, offset + step);
      const ack = await this.o.sendPut!({
        t: 'blob.put',
        reqId,
        ref,
        offset,
        totalSize: bytes.byteLength,
        mime,
        dataBase64: Buffer.from(bytes.buffer, bytes.byteOffset + offset, end - offset).toString('base64'),
        eof: end >= bytes.byteLength,
      });
      if (ack.error) {
        const passing = ack.error.code === 'link_dropped' || ack.error.code === 'timeout' || ack.error.code === 'busy';
        if (!passing) this.o.log?.('warn', `blob push ${ref}: ${ack.error.code}: ${ack.error.message}`);
        return passing ? 'later' : 'dropped';
      }
      if (ack.stored) return 'stored';
      if (end >= bytes.byteLength) return 'stored';
    }
    return 'stored';
  }

  cleanupSessionAttachments(attachDir: string): void {
    this.seqByDir.delete(resolve(attachDir));
    try {
      rmSync(attachDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup.
    }
  }

  private nextSeq(resolvedAttachDir: string): number {
    let seq = this.seqByDir.get(resolvedAttachDir);
    if (seq === undefined) {
      seq = 0;
      try {
        for (const entry of readdirSync(resolvedAttachDir)) {
          const m = /^(\d+)-/.exec(entry);
          if (m) seq = Math.max(seq, Number(m[1]));
        }
      } catch {
        // Empty or unreadable directory; start from 1.
      }
    }
    const next = seq + 1;
    this.seqByDir.set(resolvedAttachDir, next);
    return next;
  }

  private metaPath(cacheKey: string): string {
    return join(this.blobsDir, `${cacheKey}.json`);
  }

  private readMeta(cacheKey: string): CachedBlobMeta | undefined {
    try {
      const m = JSON.parse(readFileSync(this.metaPath(cacheKey), 'utf8')) as CachedBlobMeta;
      if (
        !m ||
        typeof m.ref !== 'string' ||
        typeof m.mime !== 'string' ||
        typeof m.file !== 'string' ||
        typeof m.size !== 'number' ||
        m.file.includes('/') ||
        m.file.includes('\\') ||
        m.file.includes('..') ||
        m.file.includes('\0')
      ) {
        return undefined;
      }
      return m;
    } catch {
      return undefined;
    }
  }

  private deleteCacheEntry(cacheKey: string, dataPath?: string): void {
    if (dataPath) {
      try {
        rmSync(dataPath, { force: true });
      } catch {}
    }
    try {
      rmSync(this.metaPath(cacheKey), { force: true });
    } catch {}
  }

  private readVerifiedCache(cacheKey: string, expectedSha256: string | undefined): CachedBlob | undefined {
    const meta = this.readMeta(cacheKey);
    if (!meta) return undefined;
    const dataPath = join(this.blobsDir, meta.file);
    let st;
    try {
      st = lstatSync(dataPath);
    } catch {
      this.deleteCacheEntry(cacheKey);
      return undefined;
    }
    if (!st.isFile() || st.isSymbolicLink() || st.size !== meta.size) {
      this.deleteCacheEntry(cacheKey, dataPath);
      throw new Error(`cached blob ${meta.ref} failed integrity verification`);
    }
    let verifiedBytes: Buffer | undefined;
    if (expectedSha256) {
      const bytes = readFileSync(dataPath);
      const actual = createHash('sha256').update(bytes).digest('hex');
      if (actual !== expectedSha256) {
        this.deleteCacheEntry(cacheKey, dataPath);
        throw new Error(`cached blob ${meta.ref} failed sha256 verification`);
      }
      verifiedBytes = bytes;
    }
    // Update LRU timestamp.
    try {
      atomicWritePrivate(this.metaPath(cacheKey), JSON.stringify({ ...meta, lastUsedAt: Date.now() }));
    } catch {
      // Best-effort LRU touch.
    }
    return {
      path: dataPath,
      mime: meta.mime,
      ...(meta.name !== undefined ? { name: meta.name } : {}),
      size: meta.size,
      ...(verifiedBytes !== undefined ? { bytes: verifiedBytes } : {}),
    };
  }

  private async fetchAndCache(
    ref: string,
    cacheKey: string,
    expectedSha256: string | undefined,
    opts: { optional: boolean },
  ): Promise<CachedBlob | undefined> {
    let p = this.inflight.get(cacheKey);
    if (!p) {
      p = this.pullAndStore(ref, cacheKey, expectedSha256)
        .then((entry): FetchResult => ({ ok: true, entry }))
        .catch((err: unknown): FetchResult => ({
          ok: false,
          code: (err as { code?: string })?.code,
          message: err instanceof Error ? err.message : String(err),
          err,
        }))
        .finally(() => {
          if (this.inflight.get(cacheKey) === p) this.inflight.delete(cacheKey);
        });
      this.inflight.set(cacheKey, p);
    }
    const res = await p;
    if (res.ok) return res.entry;
    if (opts.optional && (res.code === 'not_found' || res.code === 'forbidden')) {
      return undefined;
    }
    throw res.err;
  }

  private async pullAndStore(
    ref: string,
    cacheKey: string,
    expectedSha256: string | undefined,
  ): Promise<CachedBlob> {
    ensurePrivateDirectory(this.blobsDir);
    const tmpPath = join(this.blobsDir, `.${cacheKey}.${randomBytes(6).toString('hex')}.tmp`);
    const hash = createHash('sha256');
    let fd = -1;
    let offset = 0;
    let totalSize: number | undefined;
    let mime = 'application/octet-stream';
    let name: string | undefined;

    try {
      fd = openSync(tmpPath, 'wx', 0o600);
      for (;;) {
        const res = await this.o.requestChunk({
          t: 'blob.chunk.get',
          reqId: randomUUID(),
          ref,
          offset,
          length: EXEC_BLOB_LIMITS.maxChunkBytes,
        });
        if ('error' in res) {
          throw Object.assign(new Error(`blob ${ref}: ${res.error.message}`), { code: res.error.code });
        }
        if (res.offset !== offset) {
          throw new Error(`blob ${ref}: unexpected chunk offset ${res.offset} (expected ${offset})`);
        }
        if (res.totalSize > EXEC_BLOB_LIMITS.maxBlobBytes) {
          throw Object.assign(new Error(`blob ${ref} exceeds maxBlobBytes`), { code: 'too_large' });
        }
        if (totalSize === undefined) {
          totalSize = res.totalSize;
          mime = res.mime;
          if (res.name !== undefined) {
            assertSafeAttachmentName(res.name);
            name = res.name;
          }
        } else if (res.totalSize !== totalSize) {
          throw new Error(`blob ${ref}: totalSize changed mid-transfer`);
        }
        const buf = Buffer.from(res.dataBase64, 'base64');
        if (offset + buf.byteLength > totalSize) {
          throw new Error(`blob ${ref}: received more bytes than totalSize`);
        }
        if (buf.byteLength > 0) {
          let written = 0;
          while (written < buf.byteLength) {
            written += writeSync(fd, buf, written, buf.byteLength - written);
          }
          hash.update(buf);
          offset += buf.byteLength;
        }
        if (res.eof) {
          if (offset !== totalSize) {
            throw new Error(`blob ${ref}: premature eof at ${offset}/${totalSize}`);
          }
          break;
        }
        if (buf.byteLength === 0) {
          throw new Error(`blob ${ref}: stalled empty chunk before eof`);
        }
      }
      fchmodSync(fd, 0o600);
      closeSync(fd);
      fd = -1;

      if (expectedSha256) {
        const actual = hash.digest('hex');
        if (actual !== expectedSha256) {
          throw new Error(`blob ${ref} failed sha256 verification (expected ${expectedSha256}, got ${actual})`);
        }
      }

      const fileName = `${cacheKey}.${extOfMime(mime)}`;
      const dataPath = join(this.blobsDir, fileName);
      renameSync(tmpPath, dataPath);

      const meta: CachedBlobMeta = {
        ref,
        mime,
        ...(name !== undefined ? { name } : {}),
        size: totalSize ?? 0,
        file: fileName,
        lastUsedAt: Date.now(),
      };
      atomicWritePrivate(this.metaPath(cacheKey), JSON.stringify(meta));
      this.evictLru(cacheKey);
      return {
        path: dataPath,
        mime,
        ...(name !== undefined ? { name } : {}),
        size: meta.size,
      };
    } catch (e) {
      if (fd >= 0) {
        try {
          closeSync(fd);
        } catch {}
      }
      try {
        unlinkSync(tmpPath);
      } catch {}
      throw e;
    }
  }

  private evictLru(keepKey: string): void {
    let entries: string[];
    try {
      entries = readdirSync(this.blobsDir);
    } catch {
      return;
    }
    const items: Array<{ key: string; meta: CachedBlobMeta; dataPath: string }> = [];
    let total = 0;
    const agedBefore = Date.now() - this.maxCacheAgeMs;
    for (const entry of entries) {
      if (!entry.endsWith('.json')) continue;
      const key = entry.slice(0, -'.json'.length);
      const meta = this.readMeta(key);
      if (!meta) continue;
      const dataPath = join(this.blobsDir, meta.file);
      let size = meta.size;
      try {
        size = statSync(dataPath).size;
      } catch {
        this.deleteCacheEntry(key);
        continue;
      }
      if (key !== keepKey && meta.lastUsedAt < agedBefore) {
        this.deleteCacheEntry(key, dataPath);
        continue;
      }
      total += size;
      items.push({ key, meta: { ...meta, size }, dataPath });
    }
    if (total <= this.maxCacheBytes) return;
    items.sort((a, b) => a.meta.lastUsedAt - b.meta.lastUsedAt);
    for (const item of items) {
      if (total <= this.maxCacheBytes) break;
      if (item.key === keepKey) continue;
      this.deleteCacheEntry(item.key, item.dataPath);
      total -= item.meta.size;
    }
  }
}
