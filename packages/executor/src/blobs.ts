import { createHash, randomBytes, randomUUID } from 'node:crypto';
import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { dirname, extname, join, resolve } from 'node:path';
import {
  EXEC_BLOB_LIMITS,
  type BlobAccess,
  type ExecBlobChunk,
  type ExecBlobChunkGet,
  type MediaBlock,
} from '@agents-io/protocol';

const SHA256_REF_RE = /^sha256:([0-9a-f]{64})$/;
const SAFE_EXT_RE = /^\.[A-Za-z0-9]{1,16}$/;
const DEFAULT_MAX_CACHE_BYTES = 128 * 1024 * 1024;

export interface ExecutorBlobClientOptions {
  /** Cache directory under `<stateDir>/blobs`. */
  blobsDir: string;
  /** Whether the active host link advertised `EXEC_HOST_FEATURES.blobs`. */
  hasBlobsFeature: () => boolean;
  /** Send one `blob.chunk.get` request over the host link and await its `blob.chunk` response. */
  requestChunk: (req: ExecBlobChunkGet) => Promise<ExecBlobChunk>;
  /** LRU cache cap in bytes (default 128 MiB). */
  maxCacheBytes?: number;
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
    'image/svg+xml': 'svg',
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

const SAFE_MIME_RE = /^[a-z0-9][a-z0-9.+-]{0,62}\/[a-z0-9][a-z0-9.+-]{0,62}$/;

function sanitizeAttachmentMime(mime: string | undefined): string {
  const base = (mime ?? '').split(';')[0]!.trim().toLowerCase();
  return SAFE_MIME_RE.test(base) ? base : 'application/octet-stream';
}

function sanitizeAttachmentName(name: string | undefined, mime: string, fallbackStem: string): string {
  if (name !== undefined) assertSafeAttachmentName(name);
  const rawExt = name ? extname(name) : '';
  const hasStemBeforeExt = name !== undefined && rawExt !== '' && name.length > rawExt.length;
  const ext = hasStemBeforeExt && SAFE_EXT_RE.test(rawExt) ? rawExt.toLowerCase() : `.${extOfMime(mime)}`;
  const rawStem = name ? (hasStemBeforeExt ? name.slice(0, name.length - rawExt.length) : name) : fallbackStem;
  const cleaned = rawStem
    .replace(/[^A-Za-z0-9._-]+/g, '_')
    .replace(/^[._-]+/, '')
    .replace(/_+$/, '')
    .slice(0, 64);
  const stem = cleaned || fallbackStem;
  return `${stem}${ext}`;
}

function atomicWritePrivate(path: string, bytes: Uint8Array | string): void {
  const tmp = `${path}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    writeFileSync(tmp, bytes, { mode: 0o600, flag: 'wx' });
    chmodSync(tmp, 0o600);
    renameSync(tmp, path);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

function ensurePrivateDirectory(dir: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = lstatSync(dir);
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw new Error(`${dir} must be a real directory`);
  }
  chmodSync(dir, 0o700);
}

/**
 * Pull-based blob cache and per-session attachment stager for the executor (`EXEC_HOST_FEATURES.blobs`).
 * Implements `BlobAccess` (`stat`, `get`) for headless adapters and `stageForSession` (always copy,
 * never hardlink) for pane-hosted sessions.
 */
export class ExecutorBlobClient implements BlobAccess {
  readonly blobsDir: string;
  private readonly maxCacheBytes: number;
  private readonly inflight = new Map<string, Promise<FetchResult>>();
  private readonly seqByDir = new Map<string, number>();

  constructor(private readonly o: ExecutorBlobClientOptions) {
    this.blobsDir = resolve(o.blobsDir);
    this.maxCacheBytes = o.maxCacheBytes ?? DEFAULT_MAX_CACHE_BYTES;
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
   * Always copies (`copyFileSync` + `chmodSync(..., 0o600)`) from `<stateDir>/blobs/` — never hardlinks.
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
    const effectiveMime = sanitizeAttachmentMime(block.mime || cached.mime);
    const effectiveName = block.name ?? cached.name;
    const safeName = sanitizeAttachmentName(effectiveName, effectiveMime, block.type);
    const seq = this.nextSeq(resolvedAttachDir);
    const dest = join(resolvedAttachDir, `${seq}-${safeName}`);
    if (dirname(resolve(dest)) !== resolvedAttachDir) {
      throw new Error(`invalid staged attachment path: ${dest}`);
    }
    // Copy (never hardlink) so a pane-hosted agent cannot mutate or share the executor's blob cache inode.
    copyFileSync(cached.path, dest);
    chmodSync(dest, 0o600);
    return {
      path: dest,
      mime: effectiveMime,
      ...(effectiveName !== undefined ? { name: safeName } : {}),
    };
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
      chmodSync(tmpPath, 0o600);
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
