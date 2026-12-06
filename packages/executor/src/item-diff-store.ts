import { paginateDiffFiles, WORKSPACE_LIMITS, type CapturedItemDiff } from '@agents-io/protocol';

const MAX_TOTAL_STORE_BYTES = 64 * 1024 * 1024; // 64 MiB global cap across all bindings

interface Bucket {
  /** itemId → { diff, bytes }, insertion-ordered for FIFO eviction. */
  items: Map<string, { diff: CapturedItemDiff; bytes: number }>;
  totalBytes: number;
  evicted: boolean;
}

/**
 * Bounded per-binding non-streamed item diff store on the executor (feature `item.diff`, SI-9).
 * Keeps captured hunks from hosted harnesses (including ACP and Codex app-server) available on
 * demand without putting hunks into the event stream or binding journal. Enforces both per-binding
 * and cross-binding memory caps and tracks eviction honestly.
 */
export class ExecutorItemDiffStore {
  private readonly buckets = new Map<string, Bucket>();
  private globalBytes = 0;

  put(bid: string, diff: CapturedItemDiff): void {
    let payload = diff;
    let json = JSON.stringify(payload);
    let bytes = Buffer.byteLength(json, 'utf8');
    if (bytes > WORKSPACE_LIMITS.maxStoredItemBytes) {
      // Bound huge single-hunk items by paginating lines to fit under the per-item cap.
      const paged = paginateDiffFiles(diff.files, {
        maxBytes: Math.floor(WORKSPACE_LIMITS.maxStoredItemBytes * 0.8),
        maxLines: WORKSPACE_LIMITS.maxDiffLines,
      });
      payload = { ...diff, files: paged.files };
      json = JSON.stringify(payload);
      bytes = Buffer.byteLength(json, 'utf8');
      if (bytes > WORKSPACE_LIMITS.maxStoredItemBytes) {
        this.markEvicted(bid);
        return;
      }
    }
    this.insert(bid, payload, bytes);
  }

  private markEvicted(bid: string): void {
    let b = this.buckets.get(bid);
    if (!b) {
      b = { items: new Map(), totalBytes: 0, evicted: true };
      this.buckets.set(bid, b);
    } else {
      b.evicted = true;
    }
  }

  private insert(bid: string, diff: CapturedItemDiff, bytes: number): void {
    let b = this.buckets.get(bid);
    if (!b) {
      b = { items: new Map(), totalBytes: 0, evicted: false };
      this.buckets.set(bid, b);
    } else {
      // Refresh LRU order across buckets.
      this.buckets.delete(bid);
      this.buckets.set(bid, b);
    }
    const prev = b.items.get(diff.itemId);
    if (prev) {
      b.totalBytes -= prev.bytes;
      this.globalBytes -= prev.bytes;
      b.items.delete(diff.itemId);
    }
    b.items.set(diff.itemId, { diff, bytes });
    b.totalBytes += bytes;
    this.globalBytes += bytes;

    while (b.items.size > WORKSPACE_LIMITS.maxStoredItemsPerSession || b.totalBytes > WORKSPACE_LIMITS.maxStoredBytesPerSession) {
      const oldest = b.items.entries().next().value as [string, { diff: CapturedItemDiff; bytes: number }] | undefined;
      if (!oldest) break;
      b.items.delete(oldest[0]);
      b.totalBytes -= oldest[1].bytes;
      this.globalBytes -= oldest[1].bytes;
      b.evicted = true;
    }

    // Cross-binding cap: evict oldest non-current buckets when total RAM exceeds 64 MiB.
    while (this.globalBytes > MAX_TOTAL_STORE_BYTES && this.buckets.size > 1) {
      const oldestEntry = this.buckets.entries().next().value as [string, Bucket] | undefined;
      if (!oldestEntry || oldestEntry[0] === bid) break;
      this.globalBytes -= oldestEntry[1].totalBytes;
      this.buckets.delete(oldestEntry[0]);
    }
  }

  get(bid: string, itemId: string): CapturedItemDiff | undefined {
    return this.buckets.get(bid)?.items.get(itemId)?.diff;
  }

  wasEvicted(bid: string): boolean {
    return this.buckets.get(bid)?.evicted === true;
  }

  list(bid: string, turnId?: string): CapturedItemDiff[] {
    const b = this.buckets.get(bid);
    if (!b) return [];
    const out: CapturedItemDiff[] = [];
    for (const { diff } of b.items.values()) {
      if (turnId !== undefined && diff.turnId !== turnId) continue;
      out.push(diff);
    }
    return out;
  }

  drop(bid: string): void {
    const b = this.buckets.get(bid);
    if (!b) return;
    this.globalBytes -= b.totalBytes;
    this.buckets.delete(bid);
  }
}
