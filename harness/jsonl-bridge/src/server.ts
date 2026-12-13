import {
  HARNESS_DECLARATION_KEYS,
  type BlobAccess,
  type CapturedItemDiff,
  type HarnessAdapter,
  type HarnessDeclares,
  type HarnessEvent,
  type HarnessHostFrame,
  type HarnessSession,
  type NativeClient,
  type ProbeResult,
} from '@agents-io/protocol';

/*
 * The transport-neutral half of serving an in-process `HarnessAdapter`: its sessions by key, the
 * pump that forwards their events and native ids, and the dispatch of the host's requests. It
 * knows no frames, links or processes: requests come in as `HarnessServerRequest`s, answers go back
 * as the returned promise, and what the sessions say goes out through a `HarnessServerSink`.
 * `serveHarness` is its JSONL-on-stdio wrapper; another transport (a remote executor) wraps it the
 * same way.
 */

/** What a served harness's factory gets (as `HarnessFactoryInit` for an in-process one). */
export interface ServedHarnessInit {
  /** The instance this program serves (`harnesses.<name>`), when the host says. */
  instance?: string;
  /** The instance entry's `config`, `"env:NAME"` values substituted; `undefined` when absent. */
  config: unknown;
  /** The host's blob store, read-only, over the connection (`blob.stat` / `blob.get`); absent when the host has no such frames. */
  blobs?: BlobAccess;
  /** To the host's log (a `log` frame). stdout is the protocol: never write to it. */
  log(level: 'debug' | 'info' | 'warn' | 'error' | 'fatal', msg: string, data?: unknown): void;
}

/** A harness adapter, or the factory of one (called at the first `probe`). */
export type ServedHarness = HarnessAdapter | ((init: ServedHarnessInit) => HarnessAdapter | Promise<HarnessAdapter>);

export type HarnessServerLogLevel = 'debug' | 'info' | 'warn' | 'error' | 'fatal';

/** Where a `HarnessServer` sends what is not the answer to a request. */
export interface HarnessServerSink {
  /** A session's event, with the generation it was opened at. */
  event(sessionKey: string, generation: number, event: HarnessEvent): void;
  /** A session's native id, when it is first known and whenever it changes, with `nativeClient`'s command. */
  nativeId(sessionKey: string, nativeId: string, client: NativeClient | undefined): void;
  /** A session ended by itself (not when the host closed or replaced it, nor after a detach). */
  closed(sessionKey: string, generation: number): void;
  /** Optional non-streamed item diff hook (feature `session.item.diff`, SI-9). */
  itemDiff?(sessionKey: string, diff: CapturedItemDiff): void;
  log(level: HarnessServerLogLevel, msg: string, data?: unknown): void;
  /** The harness could not be made (its factory threw) at the first `probe`: the transport should end. */
  fatal(err: unknown): void;
}

export interface HarnessServerOptions {
  /** The host's blob store, handed to the factory when the `probe` lists the `blobs` feature. */
  blobs?: BlobAccess;
}

type Distribute<F> = F extends unknown ? Omit<F, 'v' | 'id'> : never;

/**
 * A request to the served harness: a host frame other than `result` and `shutdown`, without its
 * `v` and `id` (a frame that still has them is accepted; they are not passed to the adapter).
 */
export type HarnessServerRequest = Distribute<Exclude<HarnessHostFrame, { type: 'result' | 'shutdown' }>>;

/** What an adapter declares statically, as `ProbeResult.declares`. */
export function declaresOf(a: HarnessAdapter): HarnessDeclares {
  return Object.fromEntries(HARNESS_DECLARATION_KEYS.filter((k) => a[k] !== undefined).map((k) => [k, a[k]])) as HarnessDeclares;
}

interface Served {
  session: HarnessSession;
  generation: number;
  /** The native id last sent (`nativeId`). */
  native: string | undefined;
  /** Forwards the session's events; settles when they end. */
  pump: Promise<void>;
  /** The host closed it: its end is no news (`closed` is not sent). */
  closing: boolean;
  /** Unsubscribe from `session.onItemDiff` when attached. */
  unsubDiff?: () => void;
}

/**
 * Serves one harness adapter to one host connection: answers `probe` with its caps and
 * declarations, opens sessions (a newer open of a key replaces the older one) and dispatches their
 * requests, forwards their events, and detaches at `detach`. `stop` is the end of the connection:
 * it closes what is still open and disposes the adapter, unless it detached.
 */
export class HarnessServer {
  private readonly sessions = new Map<string, Served>();
  private adapter: Promise<HarnessAdapter> | undefined;
  private isDetached = false;

  constructor(
    private readonly harness: ServedHarness,
    private readonly sink: HarnessServerSink,
    private readonly opts: HarnessServerOptions = {},
  ) {}

  /** True after `detach`: what the sessions run carries on for the next host; `stop` leaves it. */
  get detached(): boolean {
    return this.isDetached;
  }

  /** Internal: return the live `HarnessSession` for `key` if open (never exposed on the wire). */
  sessionOf(key: string): HarnessSession | undefined {
    return this.sessions.get(key)?.session;
  }

  /** Answer a request; rejects with the adapter's error (its `code` and `retryable` when it has them). */
  async dispatch(f: HarnessServerRequest): Promise<unknown> {
    if (f.type === 'probe') {
      this.adapter ??= (async () => {
        const harness = this.harness;
        if (typeof harness !== 'function') return harness;
        const features = new Set(f.features ?? []);
        const blobs = this.opts.blobs;
        return harness({ ...(f.instance !== undefined ? { instance: f.instance } : {}), config: f.config, ...(features.has('blobs') && blobs ? { blobs } : {}), log: this.log });
      })();
      const a = await this.adapter.catch((err: unknown) => {
        this.log('fatal', `the harness could not be made: ${err instanceof Error ? err.message : String(err)}`);
        this.sink.fatal(err);
        throw err;
      });
      const p = await a.probe();
      const hello: ProbeResult = { version: p.version, caps: p.caps, declares: declaresOf(a), methods: typeof a.detach === 'function' ? ['detach'] : [] };
      return hello;
    }
    if (!this.adapter) throw Object.assign(new Error('probe must come first'), { code: 'no_probe', retryable: true });
    if (this.isDetached) {
      if (f.type === 'detach') return undefined;
      throw Object.assign(new Error('harness server is detached'), { code: 'detached' });
    }
    const a = await this.adapter;
    switch (f.type) {
      case 'open': {
        const { type: _t, ...rest } = f;
        const { v: _v, id: _id, ...args } = rest as typeof rest & { v?: unknown; id?: unknown };
        // A newer open of a key replaces an older one.
        const old = this.sessions.get(f.sessionKey);
        if (old) {
          old.closing = true;
          old.unsubDiff?.();
          this.sessions.delete(f.sessionKey);
          await old.session.close('replaced by a newer open').catch(() => undefined);
        }
        const session = await a.open(args);
        const unsubDiff = this.sink.itemDiff && typeof session.onItemDiff === 'function' ? session.onItemDiff((diff) => this.sink.itemDiff?.(f.sessionKey, diff)) : undefined;
        const sv: Served = { session, generation: f.generation, native: undefined, closing: false, pump: Promise.resolve(), ...(unsubDiff ? { unsubDiff } : {}) };
        this.sessions.set(f.sessionKey, sv);
        sv.pump = this.pump(f.sessionKey, sv, a);
        // What the session queued while opening (a `turn.adopted`) goes out before the answer.
        await new Promise((r) => setImmediate(r));
        const nativeId = session.nativeId();
        const started = session.started;
        if (nativeId === undefined) return started ? { started } : {};
        sv.native = nativeId;
        const client = a.nativeClient?.(nativeId);
        return { nativeId, ...(client ? { client } : {}), ...(started ? { started } : {}) };
      }
      case 'startTurn':
        return this.served(f.sessionKey).session.startTurn(f.turnId, f.inputs, f.run);
      case 'steer': {
        const s = this.served(f.sessionKey).session;
        if (f.queued && s.steerQueued) return s.steerQueued(f.inputs, f.expectedTurnId);
        return s.steer(f.inputs, f.expectedTurnId);
      }
      case 'cancelQueued': {
        const s = this.served(f.sessionKey).session;
        if (!s.cancelQueued) throw Object.assign(new Error('the session has no cancelQueued'), { code: 'unsupported' });
        return s.cancelQueued(f.inputIds);
      }
      case 'inject': {
        const s = this.served(f.sessionKey).session;
        if (!s.inject) throw Object.assign(new Error('the session has no inject'), { code: 'unsupported' });
        return s.inject(f.inputs);
      }
      case 'interrupt':
        return this.served(f.sessionKey).session.interrupt(f.turnId);
      case 'respond':
        return this.served(f.sessionKey).session.respond(f.requestId, f.decision);
      case 'close': {
        const sv = this.sessions.get(f.sessionKey);
        if (!sv) return undefined;
        sv.closing = true;
        sv.unsubDiff?.();
        this.sessions.delete(f.sessionKey);
        await sv.session.close(f.reason);
        // Its last events go out before the answer.
        await Promise.race([sv.pump, new Promise((r) => setTimeout(r, 5000))]);
        return undefined;
      }
      case 'detach': {
        if (typeof a.detach !== 'function') throw Object.assign(new Error('the harness has no detach'), { code: 'unsupported' });
        this.isDetached = true;
        await a.detach();
        return undefined;
      }
    }
  }

  /** Close all active sessions cleanly before adapter teardown/disposal. */
  async closeAllSessions(): Promise<void> {
    if (this.isDetached || !this.adapter) return;
    await Promise.all([...this.sessions.values()].map((s) => ((s.closing = true), s.session.close('shutdown').catch(() => undefined))));
  }

  /**
   * The connection ended. Detached: what it runs carries on for the next host. Otherwise it stops:
   * every open session is closed (`shutdown`, no `closed` sent) and the adapter disposed.
   */
  async stop(): Promise<void> {
    if (this.isDetached || !this.adapter) return;
    const a = await this.adapter.catch(() => undefined);
    await Promise.all([...this.sessions.values()].map((s) => ((s.closing = true), s.session.close('shutdown').catch(() => undefined))));
    if (a && typeof a.dispose === 'function') await a.dispose().catch(() => undefined);
  }

  /** Stop an instance-owned external server if the adapter exposes `shutdownOwnServer` (executor shutdown). */
  async shutdownOwn(): Promise<void> {
    if (this.isDetached || !this.adapter) return;
    const a = (await this.adapter.catch(() => undefined)) as { shutdownOwnServer?: () => Promise<unknown> } | undefined;
    if (a && typeof a.shutdownOwnServer === 'function') await a.shutdownOwnServer().catch(() => undefined);
  }

  private readonly log = (level: HarnessServerLogLevel, msg: string, data?: unknown): void => this.sink.log(level, msg, data);

  private served(key: string): Served {
    const s = this.sessions.get(key);
    if (!s) throw Object.assign(new Error(`no open session ${key}`), { code: 'unknown_session' });
    return s;
  }

  /** Forward a session's events, and its native id whenever it changes; `closed` when it ends by itself. */
  private async pump(key: string, sv: Served, a: HarnessAdapter): Promise<void> {
    const nativeOf = () => {
      const n = sv.session.nativeId();
      if (n === undefined || n === sv.native) return;
      sv.native = n;
      this.sink.nativeId(key, n, a.nativeClient?.(n));
    };
    try {
      for await (const event of sv.session.events) {
        if (this.isDetached) break;
        nativeOf();
        this.sink.event(key, sv.generation, event);
      }
      if (!this.isDetached) nativeOf();
    } catch (err) {
      this.log('error', `session ${key}: events failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!sv.closing && !this.isDetached && this.sessions.get(key) === sv) {
      this.sessions.delete(key);
      this.sink.closed(key, sv.generation);
    }
  }
}
