import { EXEC_OBSERVED_LIMITS, type ExecObserved } from '@agents-io/protocol';
import { Discovery, type DiscoverOptions, type ObservedLocal } from './discover.js';

/*
 * The executor's one discovery loop (docs/design/observe-only §3.2, increment 1b): a scan every 4 s,
 * shared by every host this executor serves and by the adopted sessions, which read its last list.
 * When the list changes, `rev` rises and listeners hear it (each host link then sends its `observed`
 * frame, at most every 2 s). What goes on the wire is metadata only (OV-8): bound and adopted
 * entries first, up to `EXEC_OBSERVED_LIMITS.maxEntries` (64 for hosts without `observed.512`).
 *
 * On a loaded machine (`ps` slow or timing out) the loop never holds the event loop and never says
 * more than it proved: one scan runs at a time, shared by every caller (`scan`, `snapshot`); the next
 * one is due `scanMs` after one ends, and after failures later (`scanMs` doubling per failure, at most
 * `maxBackoffMs`, back to `scanMs` on a success); `snapshot` takes a failed attempt as fresh (a burst
 * of callers after a failure runs no `ps` each). A failed scan keeps the last list: before the first
 * good scan the list is unknown (`known` false: `hello` says so instead of sending an empty list),
 * and after one, the first failure makes it `stale` (since when, and why), cleared by the next good
 * scan; each transition tells listeners once (the host links send one frame) and raises no `rev`.
 */

export interface ObserverOptions extends DiscoverOptions {
  /** Between scans. Default 4 s. */
  scanMs?: number;
  /** The longest wait between scans after failures. Default 60 s. */
  maxBackoffMs?: number;
  log?: (level: 'debug' | 'info' | 'warn' | 'error', msg: string) => void;
}

/** A kept list the last scans could not confirm: failing since `since` (epoch ms), for `reason`. */
export interface ObservedStale {
  since: number;
  reason: string;
}

export class Observer {
  readonly discovery: Discovery;
  private list: ObservedLocal[] = [];
  private scanned = false;
  /** When the last good scan ended (epoch ms; 0: none yet). */
  private at = 0;
  private from = 0;
  /** When the last scan ended, good or failed (epoch ms; 0: none yet). */
  private attemptAt = 0;
  private wire = '';
  rev = 0;
  /** Stale pane refs in wire order. Each link tracks these separately from the list revision. */
  herdrStaleRefs = '';
  private timer: NodeJS.Timeout | undefined;
  private running = false;
  private inflight: Promise<ObservedLocal[]> | undefined;
  /** Failed scans in a row. */
  private failures = 0;
  private staleState: ObservedStale | undefined;
  private lastOverflow = 0;
  private readonly listeners = new Set<() => void>();
  private readonly scanMs: number;
  private readonly maxBackoffMs: number;
  /** Native ids an adopted session holds, by any host: listed first. */
  readonly adopted = new Set<string>();

  constructor(private readonly o: ObserverOptions = {}) {
    this.discovery = new Discovery(o);
    this.scanMs = o.scanMs ?? 4000;
    this.maxBackoffMs = Math.max(this.scanMs, o.maxBackoffMs ?? 60_000);
  }

  /** The scan loop: a scan `nextDelayMs()` after the last one ended (a scan now when none ran yet). */
  start(): void {
    if (this.running) return;
    this.running = true;
    this.schedule(this.attemptAt === 0 ? 0 : this.nextDelayMs());
  }

  stop(): void {
    this.running = false;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.discovery.cancel();
  }

  private schedule(ms: number): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.scan().finally(() => {
        if (this.running && !this.timer) this.schedule(this.nextDelayMs());
      });
    }, ms);
    this.timer.unref();
  }

  /** The wait before the next scan of the loop: `scanMs`, doubled per failure in a row, at most `maxBackoffMs`. */
  nextDelayMs(): number {
    return this.delayAfter(this.failures);
  }

  /** Hear changes to the list, whole-scan health and individual pane freshness. */
  onChange(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /**
   * The last list, scanning first when the last attempt (good or failed) is older than `maxAgeMs`
   * or there is none; a scan in flight is joined.
   */
  async snapshot(maxAgeMs = this.scanMs): Promise<ObservedLocal[]> {
    if (this.inflight) return this.inflight;
    if (this.attemptAt === 0 || Date.now() - this.attemptAt >= maxAgeMs) return this.scan();
    return this.list;
  }

  /**
   * The last scan failed (`ps` did not answer): its list is the one before, or none. An adopted
   * session never takes a terminal agent missing from it for one that exited.
   */
  failed = false;

  /** A good scan has listed the terminal agents (before it, the list is unknown, not empty). */
  get known(): boolean {
    return this.scanned;
  }

  claudeOrigin(owner: string, nativeId: string) {
    return this.list.find((local) => local.owner === owner && local.entry.nativeId === nativeId)?.claudeOrigin;
  }

  /** When the last good scan began (epoch ms): what its list says (herdr's status too) was read after this. */
  get listedFrom(): number | undefined {
    return this.scanned ? this.from : undefined;
  }

  /** When the last good scan ended (epoch ms), if any. */
  get scannedAt(): number | undefined {
    return this.scanned ? this.at : undefined;
  }

  /** Set while scans fail after a good one: the list is the last good one, kept. */
  get stale(): ObservedStale | undefined {
    return this.scanned ? this.staleState : undefined;
  }

  /**
   * `observe.choose`: a person chose `nativeId` for the unbound terminal agent `ref` among the
   * conversations its entry offered; bound, then a scan lists it (and tells the host links).
   */
  async choose(ref: string, nativeId: string): Promise<{ ok: true; value: { ref: string; nativeId: string } } | { ok: false; error: { code: string; message: string; retryable: boolean } }> {
    if (this.inflight) await this.inflight.catch(() => undefined);
    const r = this.discovery.choose(ref, nativeId);
    if (!r.ok) return { ok: false, error: { code: r.code, message: r.message, retryable: false } };
    const list = await this.scan();
    const now = list.find((l) => l.entry.ref === ref);
    if (!now?.entry.bound || now.entry.nativeId !== nativeId) {
      return { ok: false, error: { code: 'not_bound', message: `${ref} could not be bound to ${nativeId}${now?.entry.note ? `: ${now.entry.note}` : ''}`, retryable: true } };
    }
    return { ok: true, value: { ref, nativeId } };
  }

  /** True when the exact process (`pid:<pid>:<startSec>`) was present in the last successful `ps` scan. */
  ownerAlive(owner: string): boolean {
    return this.discovery.hasLiveOwner(owner);
  }

  /**
   * Scan now, or join the scan in flight (one at a time, shared by every caller); a changed list
   * raises `rev` and tells listeners. A failure keeps the list; the first one after a good scan, and
   * the recovery from failing, tell listeners too.
   */
  scan(): Promise<ObservedLocal[]> {
    if (this.inflight) return this.inflight;
    const p = this.scanOnce().finally(() => {
      if (this.inflight === p) this.inflight = undefined;
    });
    this.inflight = p;
    return p;
  }

  private async scanOnce(): Promise<ObservedLocal[]> {
    let list: ObservedLocal[];
    const began = Date.now();
    try {
      list = await this.discovery.scan();
    } catch (e) {
      // A scan stopped by `stop` (the executor stops) is no failure of the machine.
      if (!this.running && (e as Error).name === 'AbortError') return this.list;
      this.attemptAt = Date.now();
      this.failed = true;
      this.failures += 1;
      const reason = (e as Error).message || String(e);
      const first = this.staleState === undefined;
      if (first) this.staleState = { since: this.attemptAt, reason };
      const next = this.nextDelayMs();
      const msg = `observe: could not list terminal agents: ${reason} (${this.failures} in a row; ${this.scanned ? 'the last list is kept, marked stale' : 'none listed yet'}; next try in ${Math.round(next / 1000)} s)`;
      // At warn once per outage and when the wait first reaches its longest; the rest at debug (a loaded machine fails every scan).
      const longest = next === this.maxBackoffMs && this.delayAfter(this.failures - 1) < next;
      this.o.log?.(first || longest ? 'warn' : 'debug', msg);
      if (first && this.scanned) this.notify();
      return this.list;
    }
    const now = Date.now();
    this.attemptAt = now;
    this.from = began;
    const recovered = this.failed;
    const since = this.staleState?.since;
    this.failed = false;
    this.failures = 0;
    this.staleState = undefined;
    if (since !== undefined) this.o.log?.('info', `observe: listing terminal agents again (failing since ${Math.round((now - since) / 1000)} s)`);
    return this.adopt(list, recovered);
  }

  private delayAfter(failures: number): number {
    return failures <= 0 ? this.scanMs : Math.min(this.maxBackoffMs, this.scanMs * 2 ** Math.min(failures - 1, 30));
  }

  private notify(): void {
    for (const fn of [...this.listeners]) {
      try {
        fn();
      } catch {
        // a listener's failure is its own
      }
    }
  }

  private adopt(list: ObservedLocal[], recovered = false): ObservedLocal[] {
    this.list = list;
    this.at = Date.now();
    this.scanned = true;
    // A retained pane and its recovery both need delivery, even when the list revision stays put.
    const entries = this.entries();
    const staleRefs = entries.filter((e) => e.herdrStale).map((e) => e.ref).join(',');
    const freshnessChanged = staleRefs !== this.herdrStaleRefs;
    this.herdrStaleRefs = staleRefs;
    const wire = JSON.stringify(entries.map(({ herdrStale: _h, ...e }) => e));
    const changed = wire !== this.wire;
    if (changed) {
      this.wire = wire;
      this.rev += 1;
    }
    if (changed || recovered || freshnessChanged) this.notify();
    return list;
  }

  /**
   * The `observed` list: bound and adopted entries first, capped by `maxEntries` (default
   * `EXEC_OBSERVED_LIMITS.maxEntries`) and an optional serialized UTF-8 byte budget (`maxBytes`).
   */
  entries(opts?: { maxEntries?: number; maxBytes?: number }): ExecObserved[] {
    const maxEntries = Math.max(1, opts?.maxEntries ?? EXEC_OBSERVED_LIMITS.maxEntries);
    const maxBytes = opts?.maxBytes;
    const rank = (l: ObservedLocal) => (l.entry.nativeId !== undefined && this.adopted.has(l.entry.nativeId) ? 0 : l.entry.bound ? 1 : 2);
    const sorted = [...this.list].sort((a, b) => rank(a) - rank(b));
    const out: ExecObserved[] = [];
    let bytes = 2; // `[]`
    let byteTrimmed = false;
    for (const l of sorted) {
      if (out.length >= maxEntries) break;
      const item: ExecObserved = {
        ...l.entry,
        where: { ...l.entry.where },
        ...(l.entry.children ? { children: l.entry.children.map((c) => ({ ...c })) } : {}),
      };
      if (maxBytes !== undefined) {
        const itemBytes = Buffer.byteLength(JSON.stringify(item), 'utf8') + (out.length > 0 ? 1 : 0);
        if (bytes + itemBytes > maxBytes) {
          byteTrimmed = true;
          break;
        }
        bytes += itemBytes;
      }
      out.push(item);
    }
    const dropped = this.list.length - out.length;
    if (dropped > 0 && dropped !== this.lastOverflow) {
      this.lastOverflow = dropped;
      const why = byteTrimmed ? `frame byte budget (${maxBytes} bytes)` : `wire cap ${maxEntries}`;
      this.o.log?.('warn', `observed list has ${this.list.length} terminal agents (${why}); showing the first ${out.length} (adopted and bound first)`);
    } else if (dropped === 0) {
      this.lastOverflow = 0;
    }
    return out;
  }
}
