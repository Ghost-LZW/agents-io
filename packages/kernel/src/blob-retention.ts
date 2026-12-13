import { mediaBlocks, type SessionEvent } from '@agents-io/protocol';
import { parseBlobRef, type FsBlobStore } from '@agents-io/session';
import type { LogFn } from './gateway.js';

/*
 * Retention of the daemon's shared blob store (`blobs.dir`): the media that channels, clients and peers put there
 * would otherwise stay for good.
 *
 * - Where requested on archive (excluding automatic retention and manual owner sessions), the media of
 *   its own inputs go a couple of minutes later, unless something still holds the
 *   same bytes (below; a session put back meanwhile holds its own again), or something used them after it was put
 *   away. Closing a session's tab is not putting it away: it stays live, and its media stay.
 * - Every hour: a blob nothing holds and that was not used (put or read) for `keepDays` goes; while the store holds
 *   more than `keepBytes`, the least recently used of those go too (never one used in the last hour).
 *
 * A blob something holds is never removed: that is what "live" is here. What holds a blob is every `sha256:` ref in
 * the log of a session that is not archived (its inputs, what its agent sent, anything else), and what waits outside
 * any log (`liveRefs`). Whatever cannot tell all of that (the daemon stopping, a read failing) removes nothing.
 */

export interface BlobRetentionOptions {
  store: FsBlobStore;
  /** Every ref something holds (see the header); throws rather than answer in part. */
  liveRefs(): Promise<Set<string>>;
  /** The refs of the media in a session's admitted inputs. */
  inputRefs(key: string): Promise<Set<string>>;
  log: LogFn;
  /** A blob no live session references goes after this many days unused (default 14). */
  keepDays?: number;
  /** The most the store holds of blobs no live session references, before the least recently used go (default 2 GiB). */
  keepBytes?: number;
  /** How often the store is swept (default 1 h; 0: never by itself). */
  sweepEveryMs?: number;
  /** How long after a session is put away its media go (default 2 min). */
  putAwayDelayMs?: number;
  now?: () => number;
}

/** The limits of `BlobRetention` a test may override (`GatewayOptions.blobRetention`). */
export type BlobRetentionLimits = Pick<BlobRetentionOptions, 'sweepEveryMs' | 'putAwayDelayMs' | 'now'>;

/** A content-addressed blob ref anywhere in an event. */
export const BLOB_REF_RE = /sha256:[0-9a-f]{64}/g;

/** The refs of the media in the inputs a log's `input.admitted` events carry. */
export function blobRefsOfInputs(events: Iterable<SessionEvent>): Set<string> {
  const out = new Set<string>();
  for (const e of events) {
    if (e.body.t !== 'input.admitted') continue;
    for (const b of mediaBlocks(e.body.input?.content)) if (parseBlobRef(b.ref)) out.add(b.ref);
  }
  return out;
}

export const DEFAULT_BLOB_KEEP_DAYS = 14;
export const DEFAULT_BLOB_KEEP_BYTES = 2 * 1024 * 1024 * 1024;
const DAY_MS = 86_400_000;
const MIN_AGE_MS = 3_600_000;

export class BlobRetention {
  private readonly now: () => number;
  private readonly timers = new Set<NodeJS.Timeout>();
  private sweeper: NodeJS.Timeout | undefined;
  /** One task at a time: a sweep and a put-away never remove side by side. */
  private chain: Promise<unknown> = Promise.resolve();
  private closed = false;

  constructor(private readonly o: BlobRetentionOptions) {
    this.now = o.now ?? Date.now;
    const every = o.sweepEveryMs ?? 3_600_000;
    if (every > 0) {
      this.sweeper = setInterval(() => void this.sweep(), every);
      this.sweeper.unref?.();
    }
  }

  private serial<T>(f: () => Promise<T>): Promise<T> {
    const run = this.chain.then(f, f);
    this.chain = run.catch(() => undefined);
    return run;
  }

  /** The session `key` was archived: its inputs' media go after `putAwayDelayMs`, as the header says. */
  putAway(key: string): void {
    if (this.closed) return;
    const since = this.now();
    const t = setTimeout(() => {
      this.timers.delete(t);
      this.removeInputsOf(key, since).catch((e: unknown) => this.o.log('warn', `blobs: removing what ${key} had failed: ${(e as Error)?.message ?? String(e)}`));
    }, this.o.putAwayDelayMs ?? 120_000);
    t.unref?.();
    this.timers.add(t);
  }

  /**
   * Removes the media of `key`'s inputs that nothing holds (`key` itself included, should it be live again) and
   * nothing used after `since`.
   */
  removeInputsOf(key: string, since = this.now()): Promise<{ removed: number; bytes: number }> {
    return this.serial(async () => {
      if (this.closed) return { removed: 0, bytes: 0 };
      const mine = await this.o.inputRefs(key);
      if (mine.size === 0) return { removed: 0, bytes: 0 };
      const live = await this.o.liveRefs();
      let removed = 0;
      let bytes = 0;
      for (const ref of mine) {
        if (this.closed) break;
        if (live.has(ref)) continue;
        const freed = await this.o.store.remove(ref, { unusedSince: since });
        if (freed === undefined) continue;
        removed += 1;
        bytes += freed;
      }
      if (removed) this.o.log('info', `blobs: removed ${removed} (${bytes} bytes) of ${key}, put away`);
      return { removed, bytes };
    });
  }

  /** The hourly sweep (see the header). */
  sweep(): Promise<{ removed: number; bytes: number; total: number }> {
    return this.serial(async () => {
      if (this.closed) return { removed: 0, bytes: 0, total: 0 };
      const keep = await this.o.liveRefs();
      const r = await this.o.store.sweep({
        keep,
        stop: () => this.closed,
        maxAgeMs: (this.o.keepDays ?? DEFAULT_BLOB_KEEP_DAYS) * DAY_MS,
        maxTotalBytes: this.o.keepBytes ?? DEFAULT_BLOB_KEEP_BYTES,
        minAgeMs: MIN_AGE_MS,
        now: this.now(),
      });
      if (r.removed) this.o.log('info', `blobs: removed ${r.removed} unused (${r.bytes} bytes); ${r.total} bytes kept`);
      return r;
    }).catch((e: unknown) => {
      this.o.log('warn', `blobs: sweep failed: ${(e as Error)?.message ?? String(e)}`);
      return { removed: 0, bytes: 0, total: 0 };
    });
  }

  close(): void {
    this.closed = true;
    if (this.sweeper) clearInterval(this.sweeper);
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
  }
}
