import type WebSocket from 'ws';
import {
  check,
  errors,
  EXEC_CLOSE,
  EXEC_LIMITS,
  EXEC_RPC_LIMITS,
  EXEC_UPDATE_LIMITS,
  ExecBlobChunkGet,
  ExecSkillsStatus,
  ExecBlobPut,
  ExecBye,
  ExecCapacity,
  EXEC_EPH_LIMITS,
  ExecEph,
  ExecEv,
  ExecHello,
  ExecInventoryFrame,
  ExecObservedFrame,
  ExecPing,
  ExecPong,
  ExecQueryResult,
  ExecRes,
  ExecRpcCancel,
  ExecStarting,
  ExecUpdateChunkGet,
  ExecUpdateStatus,
  parseExecRpc,
  type ExecHostFrame,
  type ExecRpc,
  type ExecRpcResult,
} from '@agents-io/protocol';
import type { ExecutorHost, LinkHandle } from './host.js';

/*
 * The host's side of one link (docs/design/host-executor §3, §4.4, §7.1), after the token was
 * checked at the upgrade: `welcome` first, then the executor's `hello` starts SYNC; after `resume`
 * the link is live (commands go out, events come in). Unknown frame types are ignored; a known
 * one that fails its schema, or an event before `hello`, is a protocol error (4400). Keepalive:
 * a WebSocket ping every 15 s and a `ping` frame every 30 s; nothing received for 45 s closes the
 * link (the machine is away, its sessions are not touched).
 */

export interface LinkTimers {
  pingMs: number;
  appPingMs: number;
  silenceMs: number;
}

export class HostLink implements LinkHandle {
  instanceId: string | undefined;
  jid: string | undefined;
  features: readonly string[] | undefined;
  live = false;
  private closed = false;
  private chunkInFlight = false;
  private blobChunksInFlight = 0;
  private putChain: Promise<void> = Promise.resolve();
  private static readonly MAX_BLOB_CHUNKS_IN_FLIGHT = 2;
  private lastRecv = Date.now();
  private readonly timers: NodeJS.Timeout[] = [];
  private readonly inFlightRpcs = new Map<string, AbortController>();
  /** Passing events taken in the current second (at most `EXEC_EPH_LIMITS.hostPerSecond`; the rest dropped, the link kept). */
  private eph = { second: 0, n: 0 };

  constructor(
    private readonly ws: WebSocket,
    readonly machineId: string,
    private readonly host: ExecutorHost,
    readonly address: string,
    t: Partial<LinkTimers> = {},
  ) {
    const timers: LinkTimers = { pingMs: EXEC_LIMITS.pingMs, appPingMs: EXEC_LIMITS.appPingMs, silenceMs: EXEC_LIMITS.silenceMs, ...t };
    ws.on('message', (data, isBinary) => this.onMessage(data, isBinary));
    ws.on('pong', () => (this.lastRecv = Date.now()));
    ws.on('ping', () => (this.lastRecv = Date.now()));
    ws.on('close', () => this.onClose());
    ws.on('error', () => undefined);
    this.timers.push(setInterval(() => ws.readyState === ws.OPEN && ws.ping(), timers.pingMs));
    this.timers.push(setInterval(() => this.send({ t: 'ping', ts: Date.now() }), timers.appPingMs));
    this.timers.push(
      setInterval(() => {
        if (Date.now() - this.lastRecv > timers.silenceMs) this.close(1001, 'silent');
      }, Math.min(timers.silenceMs, 5_000)),
    );
    for (const x of this.timers) x.unref();
    host.audit(machineId, 'connected', { address });
    this.send(host.register(this));
  }

  send(frame: ExecHostFrame): void {
    if (this.closed || this.ws.readyState !== this.ws.OPEN) return;
    this.ws.send(JSON.stringify(frame));
  }

  private sendRaw(encoded: string): void {
    if (this.closed || this.ws.readyState !== this.ws.OPEN) return;
    this.ws.send(encoded);
  }

  whenClosed(): Promise<void> {
    if (this.ws.readyState === this.ws.CLOSED) return Promise.resolve();
    return new Promise<void>((resolve) => {
      this.ws.once('close', () => resolve());
    });
  }

  close(code: number, reason: string): void {
    if (this.closed) return;
    this.closed = true;
    this.live = false;
    try {
      this.ws.close(code, reason);
    } catch {
      this.ws.terminate();
    }
    // A peer that does not answer the close within 5 s is cut.
    setTimeout(() => this.ws.terminate(), 5_000).unref();
    this.onClose();
  }

  private onClose(): void {
    for (const x of this.timers) clearInterval(x);
    this.timers.length = 0;
    this.closed = true;
    this.live = false;
    for (const ac of this.inFlightRpcs.values()) ac.abort('link_closed');
    this.inFlightRpcs.clear();
    this.host.unregister(this);
  }

  private onMessage(data: WebSocket.RawData, isBinary: boolean): void {
    this.lastRecv = Date.now();
    if (this.closed) return;
    if (isBinary) return this.close(EXEC_CLOSE.protocol, 'binary frame');
    const rawText =
      typeof data === 'string'
        ? data
        : Array.isArray(data)
          ? Buffer.concat(data).toString('utf8')
          : data instanceof ArrayBuffer
            ? Buffer.from(data).toString('utf8')
            : data.toString('utf8');
    let f: { t?: unknown; id?: unknown };
    try {
      f = JSON.parse(rawText) as { t?: unknown; id?: unknown };
    } catch {
      return this.close(EXEC_CLOSE.protocol, 'not JSON');
    }
    if (f === null || typeof f !== 'object') return this.close(EXEC_CLOSE.protocol, 'not an object');
    switch (f.t) {
      case 'starting':
        if (!this.live && check(ExecStarting, f)) {
          this.host.reportStarting(this, f);
        }
        return;
      case 'hello': {
        if (this.jid !== undefined || !check(ExecHello, f)) return this.close(EXEC_CLOSE.protocol, 'bad hello');
        this.instanceId = f.instanceId;
        this.jid = f.jid;
        this.features = [...f.exec.features];
        if (!this.host.sync(this, f)) return;
        this.live = true;
        this.host.pump();
        // Queues that waited for the machine start again (the away gate, §9.3).
        this.host.becameLive(this);
        return;
      }
      case 'ev':
        if (!this.live || !check(ExecEv, f)) {
          if (this.live) {
            const detail = errors(ExecEv, f).slice(0, 5).join('; ') || 'schema mismatch';
            const bad = f as { bid?: unknown; x?: unknown };
            this.host.log(
              'warn',
              `machine ${this.machineId}: closing executor link on bad ev (bid=${String(bad?.bid ?? '?')}, x=${String(bad?.x ?? '?')}): ${detail}`,
            );
          }
          return this.close(EXEC_CLOSE.protocol, 'bad ev');
        }
        return this.host.event(this, f);
      case 'eph': {
        // A passing event (§5.4): lossy by design, so one over the rate, before the link is live, or that fails its schema (a newer body) is dropped, never fatal.
        const second = Math.floor(Date.now() / 1000);
        if (second !== this.eph.second) this.eph = { second, n: 0 };
        if (!this.live || ++this.eph.n > EXEC_EPH_LIMITS.hostPerSecond || !check(ExecEph, f)) return;
        return this.host.passing(this, f);
      }
      case 'capacity':
        if (this.live && check(ExecCapacity, f)) this.host.capacity(this, f);
        return;
      case 'res':
        if (!this.live || !check(ExecRes, f)) return this.close(EXEC_CLOSE.protocol, 'bad res');
        return this.host.answer(this, f);
      case 'qr':
        // The answer to a query (`q`, feature `query`): one that fails its schema is ignored (the asker times out).
        if (this.live && check(ExecQueryResult, f)) this.host.queryAnswer(this, f);
        return;
      case 'inventory':
        if (this.live && check(ExecInventoryFrame, f)) this.host.inventoryChanged(this, f);
        return;
      case 'observed':
        // The executor's terminal agents (observe-only §2.5): metadata only; a list that fails its schema is ignored.
        if (this.live && check(ExecObservedFrame, f)) this.host.observed(this, f);
        return;
      case 'rpc': {
        if (!this.live) return this.close(EXEC_CLOSE.protocol, 'rpc before live');
        const rpcId = typeof f.id === 'string' && f.id.length > 0 ? f.id : undefined;
        if (Buffer.byteLength(rawText, 'utf8') > EXEC_RPC_LIMITS.maxRequestBytes) {
          if (rpcId) {
            this.send({ t: 'rpc.res', id: rpcId, ok: false, error: { code: 'payload_too_large', message: 'RPC request exceeds maxRequestBytes', retryable: false } });
          }
          return;
        }
        const parsedRpc = parseExecRpc(f);
        if (!parsedRpc.ok) {
          if (rpcId) {
            this.send({ t: 'rpc.res', id: rpcId, ok: false, error: { code: 'bad_request', message: parsedRpc.error, retryable: false } });
          }
          return;
        }
        const rpc = parsedRpc.frame;
        if (this.inFlightRpcs.size >= EXEC_RPC_LIMITS.maxInFlightPerLink) {
          this.send({ t: 'rpc.res', id: rpc.id, ok: false, error: { code: 'busy', message: 'too many in-flight RPC calls on link', retryable: true } });
          return;
        }
        if (this.inFlightRpcs.has(rpc.id)) {
          this.send({ t: 'rpc.res', id: rpc.id, ok: false, error: { code: 'bad_request', message: `duplicate in-flight rpc id ${rpc.id}`, retryable: false } });
          return;
        }
        // P1-6: dispatch asynchronously so WS heartbeats and events are never blocked.
        void this.dispatchRpc(rpc);
        return;
      }
      case 'rpc.cancel':
        if (this.live && check(ExecRpcCancel, f)) {
          this.inFlightRpcs.get(f.id)?.abort('cancel');
        }
        return;
      case 'update.chunk.get':
        if (this.live && check(ExecUpdateChunkGet, f)) {
          if (this.chunkInFlight) {
            this.send({
              t: 'update.chunk',
              id: f.id,
              ok: false,
              error: { code: 'busy', message: 'chunk transfer already in flight on this link' },
            });
            return;
          }
          this.chunkInFlight = true;
          void this.dispatchUpdateChunk(f);
        }
        return;
      case 'update.status':
        if (this.live && check(ExecUpdateStatus, f)) {
          this.host.updateStatus(this, f);
        }
        return;
      case 'skills.status':
        if (this.live && check(ExecSkillsStatus, f)) this.host.skillsStatus(this, f);
        return;
      case 'blob.chunk.get':
        if (this.live && check(ExecBlobChunkGet, f)) {
          if (this.blobChunksInFlight >= HostLink.MAX_BLOB_CHUNKS_IN_FLIGHT) {
            this.send({
              t: 'blob.chunk',
              reqId: f.reqId,
              ref: f.ref,
              error: { code: 'busy', message: 'too many blob chunk transfers in flight on this link' },
            });
            return;
          }
          this.blobChunksInFlight += 1;
          void this.dispatchBlobChunk(f);
        }
        return;
      case 'blob.put':
        if (this.live && check(ExecBlobPut, f)) {
          // One chunk at a time a push (the executor waits for each ack); answered in the order they came.
          this.putChain = this.putChain.then(async () => {
            const ack = await this.host.handleBlobPut(this.machineId, f);
            if (!this.closed && this.ws.readyState === this.ws.OPEN) this.send(ack);
          });
        }
        return;
      case 'ping':
        if (check(ExecPing, f)) this.send({ t: 'pong', ts: f.ts });
        return;
      case 'pong':
        if (!check(ExecPong, f)) return this.close(EXEC_CLOSE.protocol, 'bad pong');
        return;
      case 'bye':
        if (!check(ExecBye, f)) return this.close(EXEC_CLOSE.protocol, 'bad bye');
        if (f.reason === 'stale_host_epoch' && f.seen !== undefined) this.host.staleEpoch(f.seen);
        return this.close(1000, f.reason);
      default:
        // A frame type this host does not know: ignored, so the executor can be newer.
        return;
    }
  }

  private async waitBackpressure(): Promise<boolean> {
    const BACKPRESSURE_IDLE_MS = 10_000;
    let lastBuffered = this.ws.bufferedAmount;
    let deadline = Date.now() + BACKPRESSURE_IDLE_MS;
    while (!this.closed && this.ws.readyState === this.ws.OPEN) {
      const cur = this.ws.bufferedAmount;
      if (cur <= EXEC_UPDATE_LIMITS.wsBackpressureBytes) return true;
      if (cur < lastBuffered) {
        deadline = Date.now() + BACKPRESSURE_IDLE_MS;
      }
      lastBuffered = cur;
      if (Date.now() >= deadline) return false;
      await new Promise<void>((r) => setTimeout(r, 10));
    }
    return false;
  }

  private async dispatchUpdateChunk(req: ExecUpdateChunkGet): Promise<void> {
    try {
      const res = await this.host.serveUpdateChunk(req, () => this.waitBackpressure());
      if (this.closed || this.ws.readyState !== this.ws.OPEN) return;
      if (!res) {
        this.send({
          t: 'update.chunk',
          id: req.id,
          ok: false,
          error: { code: 'backpressure_timeout', message: 'host link backpressure stalled' },
        });
        return;
      }
      this.send(res);
    } finally {
      this.chunkInFlight = false;
    }
  }

  private async dispatchBlobChunk(req: ExecBlobChunkGet): Promise<void> {
    try {
      const res = await this.host.handleBlobChunkGet(this.machineId, req);
      const okToWrite = await this.waitBackpressure();
      if (!okToWrite || this.closed || this.ws.readyState !== this.ws.OPEN) return;
      this.send(res);
    } finally {
      this.blobChunksInFlight = Math.max(0, this.blobChunksInFlight - 1);
    }
  }

  private async dispatchRpc(rpc: ExecRpc): Promise<void> {
    const maxDeadline = EXEC_RPC_LIMITS.maxPollWaitMs + EXEC_RPC_LIMITS.pollWireMarginMs;
    const deadlineMs = Math.min(Math.max(1, rpc.deadlineMs ?? EXEC_RPC_LIMITS.defaultDeadlineMs), maxDeadline);
    const ac = new AbortController();
    this.inFlightRpcs.set(rpc.id, ac);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      ac.abort('timeout');
    }, deadlineMs);
    timer.unref?.();

    const aborted = new Promise<'aborted'>((resolve) => {
      if (ac.signal.aborted) return resolve('aborted');
      ac.signal.addEventListener('abort', () => resolve('aborted'), { once: true });
    });

    try {
      const outcome = await Promise.race([this.host.handleRpc(this, rpc, ac.signal), aborted]);
      if (this.closed) return;
      if (outcome === 'aborted') {
        if (timedOut) {
          this.send({
            t: 'rpc.res',
            id: rpc.id,
            ok: false,
            error: { code: 'timeout', message: `RPC timed out after ${deadlineMs} ms`, retryable: true },
          });
        }
        return;
      }
      const resFrame: ExecRpcResult = outcome.ok
        ? { t: 'rpc.res', id: rpc.id, ok: true, value: outcome.value }
        : {
            t: 'rpc.res',
            id: rpc.id,
            ok: false,
            error: {
              code: outcome.code,
              message: outcome.message,
              retryable: outcome.retryable ?? false,
              ...(outcome.detail ? { detail: outcome.detail } : {}),
            },
          };
      const encoded = JSON.stringify(resFrame);
      if (Buffer.byteLength(encoded, 'utf8') > EXEC_RPC_LIMITS.maxResponseBytes) {
        this.send({
          t: 'rpc.res',
          id: rpc.id,
          ok: false,
          error: { code: 'payload_too_large', message: 'RPC response exceeds maxResponseBytes', retryable: false },
        });
      } else {
        this.sendRaw(encoded);
      }
    } finally {
      clearTimeout(timer);
      this.inFlightRpcs.delete(rpc.id);
    }
  }
}
