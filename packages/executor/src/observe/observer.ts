import { EXEC_OBSERVED_LIMITS, type ExecObserved } from '@agents-io/protocol';
import { Discovery, type DiscoverOptions, type ObservedLocal } from './discover.js';

/*
 * The executor's one discovery loop (docs/design/observe-only §3.2, increment 1b): a scan every 4 s,
 * shared by every host this executor serves and by the adopted sessions, which read its last list.
 * When the list changes, `rev` rises and listeners hear it (each host link then sends its `observed`
 * frame, at most every 2 s). What goes on the wire is metadata only (OV-8): bound and adopted
 * entries first, up to `EXEC_OBSERVED_LIMITS.maxEntries` (64 for hosts without `observed.512`).
 */

export interface ObserverOptions extends DiscoverOptions {
  /** Between scans. Default 4 s. */
  scanMs?: number;
  log?: (level: 'debug' | 'info' | 'warn' | 'error', msg: string) => void;
}

export class Observer {
  readonly discovery: Discovery;
  private list: ObservedLocal[] = [];
  private scanned = false;
  private at = 0;
  private wire = '';
  rev = 0;
  private timer: NodeJS.Timeout | undefined;
  private lastOverflow = 0;
  private readonly listeners = new Set<() => void>();
  private readonly scanMs: number;
  /** Native ids an adopted session holds, by any host: listed first. */
  readonly adopted = new Set<string>();

  constructor(private readonly o: ObserverOptions = {}) {
    this.discovery = new Discovery(o);
    this.scanMs = o.scanMs ?? 4000;
  }

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.scan(), this.scanMs);
    this.timer.unref();
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Hear every change of the list. */
  onChange(fn: () => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  /** The last list, scanning first when it is older than `maxAgeMs` (or there is none). */
  async snapshot(maxAgeMs = this.scanMs): Promise<ObservedLocal[]> {
    if (!this.scanned || Date.now() - this.at >= maxAgeMs) return this.scan();
    return this.list;
  }

  /**
   * The last scan failed (`ps` did not answer): its list is the one before, or none. An adopted
   * session never takes a terminal agent missing from it for one that exited.
   */
  failed = false;

  /** True when the exact process (`pid:<pid>:<startSec>`) was present in the last successful `ps` scan. */
  ownerAlive(owner: string): boolean {
    return this.discovery.hasLiveOwner(owner);
  }

  /** Scan now (one at a time: the discovery's); a changed list raises `rev` and tells listeners. Recovery from `failed` also tells listeners. */
  async scan(): Promise<ObservedLocal[]> {
    try {
      const list = await this.discovery.scan();
      const recovered = this.failed;
      this.failed = false;
      return this.adopt(list, recovered);
    } catch (e) {
      this.failed = true;
      this.o.log?.('warn', `observe: could not list terminal agents: ${(e as Error).message}`);
      return this.list;
    }
  }

  private adopt(list: ObservedLocal[], recovered = false): ObservedLocal[] {
    this.list = list;
    this.at = Date.now();
    this.scanned = true;
    const wire = JSON.stringify(this.entries());
    const changed = wire !== this.wire;
    if (changed) {
      this.wire = wire;
      this.rev += 1;
    }
    if (changed || recovered) {
      for (const fn of [...this.listeners]) {
        try {
          fn();
        } catch {
          // a listener's failure is its own
        }
      }
    }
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
