import { createHash, randomBytes } from 'node:crypto';
import { chmod, link, mkdir, open, readdir, readFile, rename, rm, stat, unlink, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { BlobStore } from '@agents-io/protocol';

/** Default per-blob limit of {@link FsBlobStore}: 20 MiB. */
export const DEFAULT_BLOB_MAX_BYTES = 20 * 1024 * 1024;

const REF_RE = /^sha256:([0-9a-f]{64})$/;

/** Thrown by `put` when the payload exceeds the store's limit (nothing is written). */
export class BlobTooLargeError extends Error {
  override name = 'BlobTooLargeError';
  constructor(
    readonly size: number,
    readonly maxBytes: number,
  ) {
    super(`blob of ${size} bytes exceeds the ${maxBytes}-byte limit`);
  }
}

export interface FsBlobStoreOptions {
  /** Root directory (created 0700). */
  dir: string;
  /** Largest blob accepted by `put` (default {@link DEFAULT_BLOB_MAX_BYTES}). */
  maxBytes?: number;
}

interface BlobMeta {
  mime: string;
  name?: string;
  size: number;
  /** Data file name inside the shard directory (`<hex>.<ext>`). */
  file: string;
  /** The mime and name came from a writer that only vouches for the bytes: the next writer's replace them. */
  provisional?: true;
}

/** A conservative extension for a mime type, so tools that infer the format from the path work. */
function extOf(mime: string): string {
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
    'audio/opus': 'opus',
    'audio/ogg': 'ogg',
    'audio/mpeg': 'mp3',
    'audio/wav': 'wav',
    'video/mp4': 'mp4',
  };
  return known[m] ?? 'bin';
}

/** A read marks a blob used at most this often (a put always does). */
const TOUCH_EVERY_MS = 60_000;
const HEX_RE = /^[0-9a-f]{64}$/;
const SHARD_RE = /^[0-9a-f]{2}$/;

/** One stored blob as `FsBlobStore.list` sees it. */
export interface StoredBlob {
  ref: string;
  /** Bytes on disk (its data file). */
  size: number;
  /** When it was last put or read (epoch ms; the mtime of its metadata file). */
  usedAt: number;
}

/** What `FsBlobStore.sweep` keeps and removes. */
export interface BlobSweepOptions {
  /** Refs that are never removed (what live sessions reference). */
  keep: ReadonlySet<string>;
  /** A blob neither kept nor used for this long is removed. */
  maxAgeMs: number;
  /** While the store holds more than this, the least recently used blobs that are not kept go first. */
  maxTotalBytes: number;
  /** A blob used this recently is never removed for size (one being handed on right now). */
  minAgeMs: number;
  now?: number;
  /** Asked before each removal: true stops the sweep where it is (its owner is closing). */
  stop?: () => boolean;
}

/** Parses `sha256:<hex>`; undefined for any other ref (e.g. a platform ref). */
export function parseBlobRef(ref: string): string | undefined {
  return REF_RE.exec(ref)?.[1];
}

/**
 * Content-addressed blob store on the local filesystem. Refs are `sha256:<hex>` of
 * the bytes; the same bytes always get the same ref (the first `put` sets the stored
 * mime and name, unless it was `provisional`: then the first that is not). Layout: `<dir>/<hex[0..2]>/<hex>.<ext>` plus `<hex>.json` metadata;
 * directories are 0700 and files 0600. `get` re-hashes, so a tampered file is refused.
 */
export class FsBlobStore implements BlobStore {
  readonly dir: string;
  readonly maxBytes: number;
  private ready: Promise<void> | undefined;

  constructor(o: FsBlobStoreOptions) {
    this.dir = o.dir;
    this.maxBytes = o.maxBytes ?? DEFAULT_BLOB_MAX_BYTES;
  }

  private init(): Promise<void> {
    return (this.ready ??= (async () => {
      await mkdir(this.dir, { recursive: true, mode: 0o700 });
      await chmod(this.dir, 0o700);
    })());
  }

  private shard(hex: string): string {
    return join(this.dir, hex.slice(0, 2));
  }

  private readonly touched = new Map<string, number>();

  /** Marks a blob used now (its metadata file's mtime): a put always, a read at most every TOUCH_EVERY_MS. */
  private async touch(hex: string, always = false): Promise<void> {
    const now = Date.now();
    const last = this.touched.get(hex);
    if (!always && last !== undefined && now - last < TOUCH_EVERY_MS) return;
    this.touched.set(hex, now);
    const at = new Date(now);
    await utimes(join(this.shard(hex), `${hex}.json`), at, at).catch(() => {});
  }

  /**
   * `o.provisional`: the writer vouches for the bytes only (PB-6: a backend attaching its upload).
   * Its mime and name are kept until a `put` of the same bytes that is not provisional, whose mime
   * and name then replace them; they never replace what such a `put` stored.
   */
  async put(bytes: Uint8Array, meta: { mime: string; name?: string }, o: { provisional?: boolean } = {}): Promise<string> {
    if (bytes.byteLength > this.maxBytes) throw new BlobTooLargeError(bytes.byteLength, this.maxBytes);
    await this.init();
    const hex = createHash('sha256').update(bytes).digest('hex');
    return this.locked(hex, () => this.putLocked(hex, bytes, meta, o));
  }

  /** Puts and removals of the same bytes run one after another (a removal never takes a blob being put again). */
  private readonly locks = new Map<string, Promise<unknown>>();
  private locked<T>(hex: string, f: () => Promise<T>): Promise<T> {
    const run = (this.locks.get(hex) ?? Promise.resolve()).then(f, f);
    const tail = run.catch(() => undefined);
    this.locks.set(hex, tail);
    void tail.then(() => {
      if (this.locks.get(hex) === tail) this.locks.delete(hex);
    });
    return run;
  }

  private async putLocked(hex: string, bytes: Uint8Array, meta: { mime: string; name?: string }, o: { provisional?: boolean }): Promise<string> {
    const ref = `sha256:${hex}`;
    const shard = this.shard(hex);
    await mkdir(shard, { recursive: true, mode: 0o700 });
    const had = await this.readMeta(hex);
    if (had && (!had.provisional || o.provisional)) {
      await this.touch(hex, true);
      return ref;
    }
    const file = `${hex}.${extOf(meta.mime)}`;
    const m: BlobMeta = { mime: meta.mime, ...(meta.name ? { name: meta.name } : {}), size: bytes.byteLength, file, ...(o.provisional ? { provisional: true as const } : {}) };
    // Data first, then metadata: a blob is visible only once both are complete (tmp + rename).
    if (!had) await atomicWrite(join(shard, file), bytes);
    else if (had.file !== file) {
      // The bytes are here under the provisional extension. That file stays (a path handed out
      // earlier keeps working); the new name is a second link to it, or a copy where links are not to be had.
      try {
        await link(join(shard, had.file), join(shard, file));
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EEXIST') await atomicWrite(join(shard, file), bytes);
      }
    }
    await atomicWrite(join(shard, `${hex}.json`), Buffer.from(JSON.stringify(m)));
    this.touched.set(hex, Date.now());
    return ref;
  }

  async get(ref: string): Promise<{ bytes: Uint8Array; mime: string; name?: string }> {
    const hex = parseBlobRef(ref);
    if (!hex) throw new Error(`not a blob ref: ${ref}`);
    const m = await this.readMeta(hex);
    if (!m) throw new Error(`blob not found: ${ref}`);
    const bytes = await readFile(join(this.shard(hex), m.file));
    if (createHash('sha256').update(bytes).digest('hex') !== hex) throw new Error(`blob ${ref} is corrupt`);
    await this.touch(hex);
    return { bytes: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength), mime: m.mime, ...(m.name ? { name: m.name } : {}) };
  }

  /** Local path, mime and size of a stored blob (for harnesses that read files themselves); undefined when absent. */
  async stat(ref: string): Promise<{ path: string; mime: string; name?: string; size: number } | undefined> {
    const hex = parseBlobRef(ref);
    if (!hex) return undefined;
    const m = await this.readMeta(hex);
    if (!m) return undefined;
    const path = join(this.shard(hex), m.file);
    try {
      await stat(path);
    } catch {
      return undefined;
    }
    await this.touch(hex);
    return { path, mime: m.mime, ...(m.name ? { name: m.name } : {}), size: m.size };
  }

  /** Every stored blob, with its size and when it was last used. Never the staging directories beside the shards. */
  async list(): Promise<StoredBlob[]> {
    let shards: string[];
    try {
      shards = await readdir(this.dir);
    } catch {
      return [];
    }
    const out: StoredBlob[] = [];
    for (const name of shards) {
      if (!SHARD_RE.test(name)) continue;
      let files: string[];
      try {
        files = await readdir(join(this.dir, name));
      } catch {
        continue;
      }
      for (const f of files) {
        if (!f.endsWith('.json')) continue;
        const hex = f.slice(0, -5);
        if (!HEX_RE.test(hex) || hex.slice(0, 2) !== name) continue;
        try {
          const meta = await stat(join(this.dir, name, f));
          const m = await this.readMeta(hex);
          const data = m ? await stat(join(this.dir, name, m.file)).catch(() => undefined) : undefined;
          out.push({ ref: `sha256:${hex}`, size: data?.size ?? 0, usedAt: meta.mtimeMs });
        } catch {
          // Removed meanwhile.
        }
      }
    }
    return out;
  }

  /**
   * Removes a blob (its metadata first, so it is gone at once, then every file of it). `unusedSince`: only when it
   * was not used after that time (a put or read that came after the decision to remove it wins). Answers the bytes
   * freed, or undefined when nothing was removed.
   */
  async remove(ref: string, o: { unusedSince?: number } = {}): Promise<number | undefined> {
    const hex = parseBlobRef(ref);
    if (!hex) return undefined;
    return this.locked(hex, () => this.removeLocked(hex, o));
  }

  private async removeLocked(hex: string, o: { unusedSince?: number }): Promise<number | undefined> {
    const shard = this.shard(hex);
    const metaPath = join(shard, `${hex}.json`);
    try {
      const st = await stat(metaPath);
      if (o.unusedSince !== undefined && st.mtimeMs > o.unusedSince) return undefined;
      await unlink(metaPath);
    } catch {
      return undefined;
    }
    this.touched.delete(hex);
    let freed = 0;
    for (const f of await readdir(shard).catch(() => [] as string[])) {
      if (!f.startsWith(`${hex}.`)) continue;
      const p = join(shard, f);
      try {
        freed += (await stat(p)).size;
        await rm(p, { force: true });
      } catch {
        // Gone meanwhile.
      }
    }
    return freed;
  }

  /**
   * Retention: removes the blobs not in `keep` that were not used for `maxAgeMs`, then, while the store holds more
   * than `maxTotalBytes`, the least recently used ones not in `keep` and not used for `minAgeMs`.
   */
  async sweep(o: BlobSweepOptions): Promise<{ removed: number; bytes: number; total: number }> {
    const now = o.now ?? Date.now();
    const all = await this.list();
    let total = all.reduce((n, b) => n + b.size, 0);
    let removed = 0;
    let bytes = 0;
    const drop = async (b: StoredBlob) => {
      if (o.stop?.()) return;
      const freed = await this.remove(b.ref, { unusedSince: b.usedAt });
      if (freed === undefined) return;
      removed += 1;
      bytes += freed;
      total -= b.size;
    };
    const left: StoredBlob[] = [];
    for (const b of all) {
      if (o.keep.has(b.ref)) continue;
      if (now - b.usedAt > o.maxAgeMs) await drop(b);
      else left.push(b);
    }
    if (total > o.maxTotalBytes) {
      left.sort((a, b) => a.usedAt - b.usedAt);
      for (const b of left) {
        if (total <= o.maxTotalBytes) break;
        if (now - b.usedAt < o.minAgeMs) break;
        await drop(b);
      }
    }
    return { removed, bytes, total };
  }

  /** Bounded range-read of a stored blob (`fh.read(offset, length)` without reading the whole file into RAM). */
  async readChunk(ref: string, offset: number, length: number): Promise<{ bytes: Uint8Array; totalSize: number; mime: string; name?: string } | undefined> {
    if (!Number.isInteger(offset) || offset < 0 || !Number.isInteger(length) || length < 0) return undefined;
    const info = await this.stat(ref);
    if (!info || offset > info.size) return undefined;
    const toRead = Math.min(length, info.size - offset);
    if (toRead === 0) {
      return { bytes: new Uint8Array(0), totalSize: info.size, mime: info.mime, ...(info.name ? { name: info.name } : {}) };
    }
    let fh;
    try {
      fh = await open(info.path, 'r');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw e;
    }
    try {
      const buf = Buffer.allocUnsafe(toRead);
      let read = 0;
      while (read < toRead) {
        const r = await fh.read(buf, read, toRead - read, offset + read);
        if (r.bytesRead === 0) break;
        read += r.bytesRead;
      }
      // Fail closed if the file on disk was truncated below metadata size (prevents non-terminating eof: false loops).
      if (read < toRead) return undefined;
      return {
        bytes: new Uint8Array(buf.buffer, buf.byteOffset, read),
        totalSize: info.size,
        mime: info.mime,
        ...(info.name ? { name: info.name } : {}),
      };
    } finally {
      await fh.close();
    }
  }

  private async readMeta(hex: string): Promise<BlobMeta | undefined> {
    try {
      const m = JSON.parse(await readFile(join(this.shard(hex), `${hex}.json`), 'utf8')) as BlobMeta;
      return typeof m?.file === 'string' && typeof m.mime === 'string' && !m.file.includes('/') ? m : undefined;
    } catch {
      return undefined;
    }
  }
}

async function atomicWrite(path: string, bytes: Uint8Array): Promise<void> {
  const tmp = `${path}.${randomBytes(6).toString('hex')}.tmp`;
  try {
    await writeFile(tmp, bytes, { mode: 0o600, flag: 'wx' });
    await rename(tmp, path);
  } catch (e) {
    await rm(tmp, { force: true });
    throw e;
  }
}
