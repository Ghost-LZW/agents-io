import { randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import {
  check,
  describeTlsError,
  EXEC_BLOB_LIMITS,
  EXEC_CLOSE,
  EXEC_LIMITS,
  EXEC_RPC_LIMITS,
  EXEC_SUBPROTOCOL,
  EXEC_UPDATE_LIMITS,
  EXEC_UPGRADE_STATUS,
  ExecAck,
  ExecBlobChunk,
  ExecBye,
  ExecCmd,
  ExecPing,
  ExecQuery,
  ExecRack,
  ExecResume,
  ExecUpdateApply,
  ExecUpdateChunk,
  ExecUpdateOffer,
  ExecWelcome,
  parseExecRpcResult,
  type ExecBlobChunkGet,
  type ExecExecutorFrame,
  type ExecReleaseOffer,
  type ExecRpc,
  type ExecRpcAs,
  type ExecRpcCancel,
  type ExecRpcError,
  type ExecSessionToken,
  type ExecUpdateChunkGet,
  type ExecUpdateReport,
} from '@agents-io/protocol';
import type { ExecLog, HostRuntime, LinkPort } from './bindings.js';

/*
 * The executor's side of the link (docs/design/host-executor §3, §4.4, §7.2): it dials the host
 * with its machine token in the upgrade's `Authorization` header, waits for `welcome`, sends
 * `hello`, applies `resume`, then serves commands. A drop changes nothing on the machine: the
 * sessions run on and their events wait in the journal; the link dials again with backoff
 * (0.5 s doubling to 60 s, ±20 %, reset after 60 s connected). A refused token (401) or a revoked
 * machine (403, close 4403) slows that to every 5 minutes with one log line. The token is read
 * from its file at every dial, so a `join` with a new link while this runs is picked up at the next
 * connection. It says when it is connected and when it lost the host, and once per new reason why
 * it cannot connect. The token never appears in a log line.
 *
 * Not yet (later steps of §12.3): `--listen` (the host dials, §4.3), closing a revoked host's
 * bindings. `wss://` verifies the host certificate against Node's trust store (plus any private CA
 * configured via `NODE_EXTRA_CA_CERTS`) and never falls back to an unverified connection.
 */

/**
 * TCP keepalive on the upgraded connection. Under bun's `ws` layer the `upgrade` response has no
 * socket (docs/design/executor-packaging §3 #4): then nothing, the link's own pings still find a
 * dead connection.
 */
export function keepAlive(res: { socket?: { setKeepAlive(enable: boolean, delayMs: number): unknown } | null }): void {
  res.socket?.setKeepAlive(true, 15_000);
}

/** 3-step fast reconnect schedule (ms, ±20% jitter) on WS `1012` / `host_handover` before standard backoff (TS-4). */
export const HANDOVER_RECONNECT_SCHEDULE_MS = [200, 400, 700] as const;

export interface DialerOptions {
  url: string;
  /** The machine token, or how to read it (at every dial). */
  token: string | (() => string);
  runtime: HostRuntime;
  log: ExecLog;
  /** Called when the host revokes this machine (HTTP 403 or close 4403). */
  onRevoked?: () => void;
  /** Called asynchronously after `resume` completes (`state === 'live'`). */
  onLive?: (dialer: Dialer, release?: ExecReleaseOffer) => void;
  /** Called asynchronously off the serial inbox chain when `update.offer` arrives. */
  onUpdateOffer?: (dialer: Dialer, release: ExecReleaseOffer) => void;
  /** Called asynchronously off the serial inbox chain when `update.apply` arrives. */
  onUpdateApply?: (dialer: Dialer, apply: ExecUpdateApply) => void;
  /** Tests: shorter timers. */
  timers?: Partial<{ backoffMinMs: number; backoffMaxMs: number; refusedMs: number; stableMs: number; silenceMs: number; pingMs: number; appPingMs: number; handoverScheduleMs: readonly number[] }>;
}

export type ExecRpcAnswer = { ok: true; value?: unknown } | { ok: false; error: ExecRpcError };

interface PendingRpc {
  timer: NodeJS.Timeout;
  cleanup: () => void;
  settle: (ans: ExecRpcAnswer) => void;
}

type State = 'offline' | 'auth' | 'sync' | 'live' | 'stopped';

export type ExecRpcAuth = { token: ExecSessionToken } | { as: ExecRpcAs };

export class Dialer {
  private state: State = 'offline';
  private ws: WebSocket | undefined;
  private retry: NodeJS.Timeout | undefined;
  private failures = 0;
  private handoverRetryStep: number | undefined;
  private sawHandoverBye = false;
  private refusedLogged = false;
  private connectedAt = 0;
  /** What was last said about the connection: connected, or the last reason it failed. */
  private said: string | undefined;
  private readonly inFlight = new Map<string, PendingRpc>();
  private readonly pendingChunks = new Map<string, { timer: NodeJS.Timeout; settle: (chunk: ExecUpdateChunk) => void }>();
  private readonly pendingBlobChunks = new Map<string, { ref: string; timer: NodeJS.Timeout; settle: (chunk: ExecBlobChunk) => void }>();
  private welcomeRelease: ExecReleaseOffer | undefined;
  hostId: string | undefined;
  latestRelease: ExecReleaseOffer | undefined;
  private readonly t: Required<Omit<NonNullable<DialerOptions['timers']>, 'handoverScheduleMs'>> & { handoverScheduleMs: readonly number[] };

  constructor(private readonly o: DialerOptions) {
    this.t = {
      backoffMinMs: 500,
      backoffMaxMs: 60_000,
      refusedMs: 5 * 60_000,
      stableMs: 60_000,
      silenceMs: EXEC_LIMITS.silenceMs,
      pingMs: EXEC_LIMITS.pingMs,
      appPingMs: EXEC_LIMITS.appPingMs,
      handoverScheduleMs: HANDOVER_RECONNECT_SCHEDULE_MS,
      ...o.timers,
    };
  }

  get status(): State {
    return this.state;
  }

  start(): void {
    if (this.state === 'stopped') return;
    this.dial();
  }

  /** Close the link (with `bye`) and stop dialing. */
  async stop(opts?: { handover?: boolean }): Promise<void> {
    this.state = 'stopped';
    clearTimeout(this.retry);
    this.failInFlight('link_dropped', 'executor link stopping', true);
    this.failPendingChunks('executor link stopping');
    this.failPendingBlobChunks('executor link stopping');
    const ws = this.ws;
    if (!ws) return;
    if (ws.readyState === WebSocket.OPEN) {
      const reason = opts?.handover ? 'executor_handover' : 'executor_stopping';
      ws.send(JSON.stringify({ t: 'bye', reason } satisfies ExecBye));
      ws.close(1000, reason);
    } else ws.terminate();
    await new Promise<void>((done) => {
      if (ws.readyState === WebSocket.CLOSED) return done();
      const timer = setTimeout(() => (ws.terminate(), done()), 2000);
      ws.once('close', () => (clearTimeout(timer), done()));
    });
  }

  /** Pull one bounded bundle chunk from the host (at most 1 chunk in flight per link). */
  sendUpdateChunkGet(req: ExecUpdateChunkGet, timeoutMs = EXEC_UPDATE_LIMITS.chunkTimeoutMs): Promise<ExecUpdateChunk> {
    const ws = this.ws;
    if (this.state !== 'live' || !ws || ws.readyState !== WebSocket.OPEN) {
      return Promise.resolve({
        t: 'update.chunk',
        id: req.id,
        ok: false,
        error: { code: 'link_dropped', message: 'host link is disconnected' },
      });
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        const pending = this.pendingChunks.get(req.id);
        if (!pending) return;
        this.pendingChunks.delete(req.id);
        resolve({
          t: 'update.chunk',
          id: req.id,
          ok: false,
          error: { code: 'timeout', message: `chunk ${req.id} timed out after ${timeoutMs} ms` },
        });
      }, timeoutMs);
      timer.unref?.();
      this.pendingChunks.set(req.id, {
        timer,
        settle: (chunk) => {
          clearTimeout(timer);
          this.pendingChunks.delete(req.id);
          resolve(chunk);
        },
      });
      ws.send(JSON.stringify(req));
    });
  }

  /** Pull one bounded blob chunk from the host (`blob.chunk.get` / `blob.chunk`). */
  requestBlobChunk(req: ExecBlobChunkGet, timeoutMs = EXEC_BLOB_LIMITS.chunkTimeoutMs): Promise<ExecBlobChunk> {
    const ws = this.ws;
    if (this.state !== 'live' || !ws || ws.readyState !== WebSocket.OPEN) {
      return Promise.resolve({
        t: 'blob.chunk',
        reqId: req.reqId,
        ref: req.ref,
        error: { code: 'link_dropped', message: 'host link is disconnected' },
      });
    }
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        const pending = this.pendingBlobChunks.get(req.reqId);
        if (!pending) return;
        this.pendingBlobChunks.delete(req.reqId);
        resolve({
          t: 'blob.chunk',
          reqId: req.reqId,
          ref: req.ref,
          error: { code: 'timeout', message: `blob chunk ${req.reqId} timed out after ${timeoutMs} ms` },
        });
      }, timeoutMs);
      timer.unref?.();
      this.pendingBlobChunks.set(req.reqId, {
        ref: req.ref,
        timer,
        settle: (chunk) => {
          clearTimeout(timer);
          this.pendingBlobChunks.delete(req.reqId);
          resolve(chunk);
        },
      });
      try {
        ws.send(JSON.stringify(req));
      } catch (e) {
        clearTimeout(timer);
        this.pendingBlobChunks.delete(req.reqId);
        resolve({
          t: 'blob.chunk',
          reqId: req.reqId,
          ref: req.ref,
          error: { code: 'link_dropped', message: e instanceof Error ? e.message : String(e) },
        });
      }
    });
  }

  /** Send an `update.status` frame over this link if live. */
  sendUpdateStatus(report: ExecUpdateReport): void {
    const ws = this.ws;
    if (this.state !== 'live' || !ws || ws.readyState !== WebSocket.OPEN) return;
    ws.send(JSON.stringify({ t: 'update.status', report }));
  }

  /**
   * Invoke a session-scoped agent RPC over this host link using either a bearer `token` or an
   * observed session witness `as`. Fails immediately with `host_unreachable` when disconnected
   * and rejects all pending calls with `link_dropped` on WebSocket close.
   */
  callRpc(auth: ExecRpcAuth, op: string, body: unknown, deadlineMs: number, signal?: AbortSignal): Promise<ExecRpcAnswer> {
    const ws = this.ws;
    if (this.state !== 'live' || !ws || ws.readyState !== WebSocket.OPEN) {
      return Promise.resolve({
        ok: false,
        error: { code: 'host_unreachable', message: 'host link is disconnected', retryable: true },
      });
    }
    if (signal?.aborted) {
      return Promise.resolve({
        ok: false,
        error: { code: 'executor_disconnected', message: 'local client disconnected', retryable: true },
      });
    }
    if (this.inFlight.size >= EXEC_RPC_LIMITS.maxInFlightPerLink) {
      return Promise.resolve({
        ok: false,
        error: { code: 'busy', message: 'too many in-flight host RPC calls', retryable: true },
      });
    }
    const id = randomUUID();
    const frame: ExecRpc =
      'token' in auth
        ? { t: 'rpc', id, token: auth.token, op, body, deadlineMs }
        : { t: 'rpc', id, as: auth.as, op, body, deadlineMs };
    const encoded = JSON.stringify(frame);
    if (Buffer.byteLength(encoded, 'utf8') > EXEC_LIMITS.maxFrame) {
      return Promise.resolve({
        ok: false,
        error: { code: 'payload_too_large', message: 'RPC request frame exceeds link frame limit', retryable: false },
      });
    }
    return new Promise<ExecRpcAnswer>((resolve) => {
      let settled = false;
      const onAbort = () => {
        if (settled) return;
        if (ws.readyState === WebSocket.OPEN) {
          const cancel: ExecRpcCancel = { t: 'rpc.cancel', id };
          ws.send(JSON.stringify(cancel));
        }
        finish({
          ok: false,
          error: { code: 'executor_disconnected', message: 'local client disconnected', retryable: true },
        });
      };
      const timer = setTimeout(() => {
        if (settled) return;
        if (ws.readyState === WebSocket.OPEN) {
          const cancel: ExecRpcCancel = { t: 'rpc.cancel', id };
          ws.send(JSON.stringify(cancel));
        }
        finish({
          ok: false,
          error: { code: 'timeout', message: `host RPC timed out after ${deadlineMs} ms`, retryable: true },
        });
      }, deadlineMs + EXEC_RPC_LIMITS.pollWireMarginMs);
      timer.unref();
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      };
      const finish = (ans: ExecRpcAnswer) => {
        if (settled) return;
        settled = true;
        this.inFlight.delete(id);
        cleanup();
        resolve(ans);
      };
      this.inFlight.set(id, { timer, cleanup, settle: finish });
      signal?.addEventListener('abort', onAbort, { once: true });
      ws.send(encoded);
    });
  }

  private failInFlight(code: ExecRpcError['code'], message: string, retryable: boolean): void {
    for (const entry of [...this.inFlight.values()]) {
      entry.settle({ ok: false, error: { code, message, retryable } });
    }
    this.inFlight.clear();
  }

  private failPendingChunks(message: string): void {
    for (const [id, entry] of [...this.pendingChunks.entries()]) {
      entry.settle({ t: 'update.chunk', id, ok: false, error: { code: 'link_dropped', message } });
    }
    this.pendingChunks.clear();
  }

  private failPendingBlobChunks(message: string): void {
    for (const [reqId, entry] of [...this.pendingBlobChunks.entries()]) {
      entry.settle({ t: 'blob.chunk', reqId, ref: entry.ref, error: { code: 'link_dropped', message } });
    }
    this.pendingBlobChunks.clear();
  }

  private onBlobChunkFrame(ws: WebSocket, f: unknown): void {
    if (this.ws !== ws || this.state !== 'live') return;
    if (!check(ExecBlobChunk, f)) return;
    this.pendingBlobChunks.get(f.reqId)?.settle(f);
  }

  private onUpdateFrame(ws: WebSocket, f: unknown): void {
    if (this.ws !== ws || this.state === 'auth' || this.state === 'offline' || this.state === 'stopped') return;
    const t = (f as { t?: unknown }).t;
    if (t === 'update.chunk') {
      if (this.state !== 'live' || !check(ExecUpdateChunk, f)) return;
      this.pendingChunks.get(f.id)?.settle(f);
      return;
    }
    if (t === 'update.offer') {
      if (!check(ExecUpdateOffer, f)) return;
      this.latestRelease = f.release;
      if (this.state === 'live') {
        void Promise.resolve().then(() => this.o.onUpdateOffer?.(this, f.release));
      } else {
        this.welcomeRelease = f.release;
      }
      return;
    }
    if (t === 'update.apply') {
      if (this.state !== 'live' || !check(ExecUpdateApply, f)) return;
      void Promise.resolve().then(() => this.o.onUpdateApply?.(this, f));
    }
  }

  /** Say `what` once (until something else was said). */
  private say(level: 'info' | 'warn' | 'error', what: string): void {
    if (this.said === what) return;
    this.said = what;
    this.o.log(level, what);
  }

  private dial(): void {
    this.state = 'auth';
    this.sawHandoverBye = false;
    let token: string;
    try {
      token = typeof this.o.token === 'function' ? this.o.token() : this.o.token;
    } catch (err) {
      this.say('warn', `cannot read this machine's token for ${this.o.url} (${err instanceof Error ? err.message : String(err)}): join again with an invite link (\`aio exec join <link>\`)`);
      this.state = 'offline';
      return this.schedule(this.t.refusedMs);
    }
    const ws = new WebSocket(this.o.url, [EXEC_SUBPROTOCOL], {
      headers: { Authorization: `Bearer ${token}` },
      perMessageDeflate: false,
      followRedirects: false,
      handshakeTimeout: EXEC_LIMITS.handshakeMs,
      maxPayload: EXEC_LIMITS.maxFrame,
    });
    this.ws = ws;
    let refused: number | undefined;
    let netError: string | undefined;
    let tlsError: string | undefined;
    let wentLive = false;
    // Frames are handled one after another (`welcome` waits for `hello`, `resume` before any command).
    let inbox: Promise<void> = Promise.resolve();
    let silence: NodeJS.Timeout | undefined;
    let ping: NodeJS.Timeout | undefined;
    let appPing: NodeJS.Timeout | undefined;
    const heard = () => {
      clearTimeout(silence);
      silence = setTimeout(() => {
        this.o.log('warn', `no word from the host for ${this.t.silenceMs} ms; reconnecting`);
        ws.terminate();
      }, this.t.silenceMs);
    };
    const port: LinkPort = {
      send: (f: ExecExecutorFrame) => {
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(f));
      },
      close: (code, reason) => ws.close(code, reason),
    };

    ws.on('upgrade', keepAlive);
    ws.on('unexpected-response', (_req, res) => {
      refused = res.statusCode;
      res.resume();
      ws.terminate();
    });
    ws.on('open', () => {
      this.connectedAt = Date.now();
      heard();
      ping = setInterval(() => ws.readyState === WebSocket.OPEN && ws.ping(), this.t.pingMs);
      appPing = setInterval(() => port.send({ t: 'ping', ts: Date.now() }), this.t.appPingMs);
    });
    ws.on('ping', heard);
    ws.on('pong', heard);
    ws.on('message', (data, isBinary) => {
      heard();
      if (isBinary) return;
      let f: unknown;
      try {
        f = JSON.parse(data.toString());
      } catch {
        return void ws.close(EXEC_CLOSE.protocol, 'not JSON');
      }
      const frameType = typeof f === 'object' && f !== null ? (f as { t?: unknown }).t : undefined;
      if (frameType === 'blob.chunk') {
        this.onBlobChunkFrame(ws, f);
        return;
      }
      if (frameType === 'update.chunk' || frameType === 'update.offer' || frameType === 'update.apply') {
        // Dispatch off the serial `inbox` chain so downloads and keeper IPC never block `cmd`/`ack`/`ping`/`rpc.res`.
        this.onUpdateFrame(ws, f);
        return;
      }
      inbox = inbox
        .then(() => (this.ws === ws ? this.onFrame(ws, port, f) : undefined))
        .catch((err: unknown) => {
          this.o.log('error', `link: ${err instanceof Error ? err.message : String(err)}`);
          ws.close(EXEC_CLOSE.protocol, 'executor error');
        });
    });
    ws.on('error', (err) => {
      const tlsErr = describeTlsError(err, this.o.url);
      if (tlsErr) tlsError = tlsErr.message;
      const code = (err as NodeJS.ErrnoException).code;
      netError = code ?? err.message;
      if (refused === undefined) this.o.log('debug', `link: ${err.message}`);
    });
    ws.on('close', (code) => {
      clearTimeout(silence);
      clearInterval(ping);
      clearInterval(appPing);
      this.failInFlight('link_dropped', 'host link closed mid-call', true);
      this.failPendingChunks('host link closed mid-transfer');
      this.failPendingBlobChunks('host link closed mid-transfer');
      this.o.runtime.detach(port);
      if (this.ws === ws) this.ws = undefined;
      wentLive = wentLive || this.state === 'live';
      if (this.state === 'stopped') return;
      this.state = 'offline';
      if (wentLive) this.say('info', `lost the host at ${this.o.url}; reconnecting`);
      else if (refused === 404) this.say('warn', `no executor endpoint at ${this.o.url} (404): check the url in the executor config`);
      else if (refused === 503) this.say('warn', `the host at ${this.o.url} serves no executors right now (503); trying again`);
      else if (refused === 429) this.say('warn', `the host at ${this.o.url} turns away too many attempts (429); trying again`);
      else if (refused !== undefined && refused !== EXEC_UPGRADE_STATUS.tokenRefused && refused !== EXEC_UPGRADE_STATUS.revoked) this.say('warn', `the host at ${this.o.url} answered ${refused}; trying again`);
      else if (refused === undefined && code !== EXEC_CLOSE.revoked && tlsError !== undefined) this.say('error', tlsError);
      else if (refused === undefined && code !== EXEC_CLOSE.revoked) this.say('warn', `cannot reach the host at ${this.o.url} (${netError ?? `closed ${code}`}); trying again`);
      if (refused === EXEC_UPGRADE_STATUS.revoked || code === EXEC_CLOSE.revoked) this.o.onRevoked?.();
      const tokenRefused = refused === EXEC_UPGRADE_STATUS.tokenRefused || refused === EXEC_UPGRADE_STATUS.revoked || code === EXEC_CLOSE.revoked;
      if (tokenRefused) {
        this.handoverRetryStep = undefined;
        if (!this.refusedLogged) this.o.log('error', 'the host refused this machine\'s token: join again with a new invite link (`aio exec join <link>`)');
        this.refusedLogged = true;
        return this.schedule(this.t.refusedMs);
      }
      this.refusedLogged = false;
      const handoverClose = code === EXEC_CLOSE.handover || this.sawHandoverBye;
      this.sawHandoverBye = false;
      if (handoverClose) {
        this.failures = 0;
        this.handoverRetryStep = 0;
        this.connectedAt = 0;
      } else {
        if (this.connectedAt && Date.now() - this.connectedAt >= this.t.stableMs) this.failures = 0;
        this.connectedAt = 0;
      }
      if (this.handoverRetryStep !== undefined && this.handoverRetryStep < this.t.handoverScheduleMs.length) {
        const fastBase = this.t.handoverScheduleMs[this.handoverRetryStep]!;
        this.handoverRetryStep += 1;
        this.schedule(fastBase * (0.8 + Math.random() * 0.4));
        return;
      }
      this.handoverRetryStep = undefined;
      const base = Math.min(this.t.backoffMaxMs, this.t.backoffMinMs * 2 ** this.failures);
      this.failures += 1;
      this.schedule(base * (0.8 + Math.random() * 0.4));
    });
  }

  private schedule(ms: number): void {
    clearTimeout(this.retry);
    this.retry = setTimeout(() => this.dial(), ms);
  }

  private async onFrame(ws: WebSocket, port: LinkPort, f: unknown): Promise<void> {
    const t = typeof f === 'object' && f !== null ? (f as { t?: unknown }).t : undefined;
    const rt = this.o.runtime;
    if (this.state === 'auth') {
      // Nothing is sent before `welcome`; anything else first is a protocol error.
      if (t !== 'welcome' || !check(ExecWelcome, f)) return void ws.close(EXEC_CLOSE.protocol, 'welcome expected');
      this.hostId = f.hostId;
      this.welcomeRelease = f.release;
      this.latestRelease = f.release;
      if (await rt.welcome(port, f)) this.state = 'sync';
      return;
    }
    switch (t) {
      case 'resume':
        if (this.state !== 'sync' || !check(ExecResume, f)) return void ws.close(EXEC_CLOSE.protocol, 'bad resume');
        await rt.resume(f);
        this.state = 'live';
        this.handoverRetryStep = undefined;
        this.say('info', `connected to ${this.o.url}`);
        void Promise.resolve().then(() => this.o.onLive?.(this, this.welcomeRelease));
        return;
      case 'cmd': {
        if (this.state !== 'live') return void ws.close(EXEC_CLOSE.protocol, 'command before resume');
        if (!check(ExecCmd, f)) {
          const cid = (f as { cid?: unknown }).cid;
          if (typeof cid === 'string' && cid) rt.badCommand(cid, 'the command does not match its schema');
          return;
        }
        rt.command(f);
        return;
      }
      case 'q':
        // A host's query (feature `query`): read only, answered on this link; one that fails its schema is ignored.
        if (this.state === 'live' && check(ExecQuery, f)) rt.query(f, port);
        return;
      case 'ack':
        if (check(ExecAck, f)) rt.ack(f);
        return;
      case 'rack':
        if (check(ExecRack, f)) rt.rack(f);
        return;
      case 'rpc.res': {
        const parsed = parseExecRpcResult(f);
        if (!parsed.ok) return;
        const pending = this.inFlight.get(parsed.frame.id);
        if (!pending) return;
        pending.settle(
          parsed.frame.ok
            ? { ok: true, ...(parsed.frame.value !== undefined ? { value: parsed.frame.value } : {}) }
            : { ok: false, error: parsed.frame.error ?? { code: 'internal', message: 'host RPC failed', retryable: false } },
        );
        return;
      }
      case 'ping':
        if (check(ExecPing, f)) port.send({ t: 'pong', ts: f.ts });
        return;
      case 'bye':
        if (check(ExecBye, f)) {
          if (f.reason === 'host_handover') this.sawHandoverBye = true;
          this.o.log('info', `the host ends the link: ${f.reason}`);
        }
        return;
      default:
        // Unknown frames (and `pong`) are ignored, so the host can be newer.
        return;
    }
  }
}
