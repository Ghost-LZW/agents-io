import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https';
import type { AddressInfo, Socket } from 'node:net';
import { WebSocketServer } from 'ws';
import {
  check,
  EXEC_CLOSE,
  EXEC_LIMITS,
  EXEC_PATH,
  EXEC_SUBPROTOCOL,
  EXEC_UPGRADE_STATUS,
  ExecJoinRequest,
  loadTlsCredentials,
  TLS_MIN_VERSION,
  watchTlsCredentials,
  type HttpMountHandle,
  type HttpMountHandler,
  type ListenerTlsConfig,
  type MuxRateCtx,
  type TlsCertReloader,
} from '@agents-io/protocol';
import type { ExecutorHost } from './host.js';
import { HostLink, type LinkTimers } from './link.js';

/*
 * The executors' listener (docs/design/host-executor §3, §4.1): one HTTP(S) server for the join
 * endpoint (`POST …/executor/join/<code>`, long-polled) and the link (`/executor`, upgraded to a
 * WebSocket once the machine token in its `Authorization` header checks out). A refused upgrade
 * is an HTTP status and nothing else: 401 unknown or wrong token, 403 revoked, 429 too many
 * attempts from one address. Logs name machine ids, never tokens.
 *
 * When `tls` (`{ cert, key }`) is configured, the listener serves HTTPS / WSS (TLS 1.2+ minimum)
 * and reloads certificate renewals in place without restarting.
 */

/** At most this many upgrades of one address in progress at once. */
const MAX_UPGRADES_PER_ADDRESS = 4;
/** Refused upgrades of one address within a minute before it is answered 429 for the rest of that minute. */
const MAX_FAILURES_PER_MINUTE = 10;
const MAX_JOIN_BODY = 16 * 1024;

export interface ListenerOptions {
  host: string;
  port: number;
  /** Native TLS certificate and private key PEM files (`executors.listen.tls`). Absent: plain HTTP/WS. */
  tls?: ListenerTlsConfig;
  /** Tests: override TLS renewal poll/debounce intervals. */
  tlsPollMs?: number;
  tlsDebounceMs?: number;
  /** Tests: a shorter join long-poll and link timers. */
  pollMs?: number;
  linkTimers?: Partial<LinkTimers>;
}

export class ExecutorListener {
  private server: Server | HttpsServer | undefined;
  private tlsReloader: TlsCertReloader | undefined;
  private mountHandle: HttpMountHandle | undefined;
  private closing = false;
  private readonly wss = new WebSocketServer({
    noServer: true,
    perMessageDeflate: false,
    maxPayload: EXEC_LIMITS.maxFrame,
    handleProtocols: (p) => (p.has(EXEC_SUBPROTOCOL) ? EXEC_SUBPROTOCOL : false),
  });
  private readonly upgrading = new Map<string, number>();
  private readonly failures = new Map<string, number[]>();
  private readonly joins = new Set<AbortController>();
  readonly links = new Set<HostLink>();

  constructor(
    private readonly host: ExecutorHost,
    private readonly o: ListenerOptions,
  ) {}

  /** Listen; answers the bound address (`port: 0` picks one). Retries transient `EADDRINUSE` up to 2 s across handovers. */
  async listen(): Promise<AddressInfo> {
    const initialTls = this.o.tls ? loadTlsCredentials(this.o.tls) : undefined;
    const deadline = Date.now() + 2000;
    let delay = 25;
    for (;;) {
      const server: Server | HttpsServer = initialTls
        ? createHttpsServer({ cert: initialTls.cert, key: initialTls.key, minVersion: TLS_MIN_VERSION }, (req, res) => void this.request(req, res))
        : createServer((req, res) => void this.request(req, res));
      server.on('upgrade', (req: IncomingMessage, socket: Socket, head: Buffer) => this.upgrade(req, socket, head));
      server.headersTimeout = EXEC_LIMITS.handshakeMs;
      try {
        await new Promise<void>((resolve, reject) => {
          server.once('error', reject);
          server.listen(this.o.port, this.o.host, () => {
            server.off('error', reject);
            resolve();
          });
        });
        this.server = server;
        if (this.o.tls && initialTls) {
          this.tlsReloader = watchTlsCredentials(this.o.tls, server as HttpsServer, initialTls, {
            ...(this.o.tlsPollMs !== undefined ? { pollMs: this.o.tlsPollMs } : {}),
            ...(this.o.tlsDebounceMs !== undefined ? { debounceMs: this.o.tlsDebounceMs } : {}),
            log: (level, msg) => this.host.log(level, `executors: ${msg}`),
          });
        }
        return server.address() as AddressInfo;
      } catch (err) {
        try {
          server.close();
        } catch {
          // ignore close error
        }
        if ((err as NodeJS.ErrnoException).code === 'EADDRINUSE' && this.o.port > 0) {
          const remaining = deadline - Date.now();
          if (remaining > 0) {
            await new Promise<void>((r) => setTimeout(r, Math.min(delay, remaining)));
            delay = Math.min(100, delay * 2);
            continue;
          }
        }
        throw err;
      }
    }
  }

  /** Handler for mounting onto a shared host `HttpMux`. */
  mountHandler(): HttpMountHandler {
    return {
      request: (req, res, subPath, rate) => this.request(req, res, subPath, rate),
      upgrade: (req, socket, head, subPath, rate) => this.upgrade(req, socket as Socket, head, subPath, rate),
    };
  }

  /** Attach the `HttpMountHandle` returned by `KernelContext.http.mount`. */
  attachMount(handle: HttpMountHandle): void {
    this.mountHandle = handle;
  }

  async close(o?: { handover?: boolean }): Promise<void> {
    this.closing = true;
    const mount = this.mountHandle;
    this.mountHandle = undefined;
    if (mount) await mount.unmount();
    for (const c of this.joins) c.abort();
    const handover = o?.handover === true;
    const code = handover ? EXEC_CLOSE.handover : 1001;
    const reason = handover ? 'host handover' : 'host stopping';
    const remaining = [...this.links];
    const closedWait = handover && remaining.length > 0 ? Promise.all(remaining.map((l) => l.whenClosed())) : undefined;
    for (const l of remaining) l.close(code, reason);
    if (closedWait) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([closedWait, new Promise<void>((r) => (timer = setTimeout(r, 100)))]);
      clearTimeout(timer);
    }
    this.wss.close();
    this.tlsReloader?.close();
    this.tlsReloader = undefined;
    const s = this.server;
    this.server = undefined;
    if (!s) return;
    s.closeAllConnections();
    await new Promise<void>((r) => s.close(() => r()));
  }

  // ---- join (§4.1) --------------------------------------------------------------

  private async request(req: IncomingMessage, res: ServerResponse, subPath?: string, rate?: MuxRateCtx): Promise<void> {
    if (this.closing || this.host.stopping) return answer(res, 503, { error: { code: 'unavailable', message: 'host stopping' } });
    if (rate?.limited()) return answer(res, 429, { error: { code: 'too_many', message: 'too many requests' } });
    const path = subPath !== undefined ? subPath : (req.url ?? '/').split('?')[0]!;
    const m = (subPath !== undefined ? /^\/executor\/join\/(aioi_[a-z2-7]{26})$/ : /\/executor\/join\/(aioi_[a-z2-7]{26})$/).exec(path);
    if (!m) return answer(res, 404, { error: { code: 'not_found', message: 'not found' } });
    if (req.method !== 'POST') return answer(res, 405, { error: { code: 'method', message: 'POST the join request to the invite link' } });
    let body: unknown;
    try {
      body = JSON.parse(await readBody(req, MAX_JOIN_BODY));
    } catch {
      return answer(res, 400, { error: { code: 'bad_request', message: 'the join request is not JSON (or too large)' } });
    }
    if (!check(ExecJoinRequest, body)) return answer(res, 400, { error: { code: 'bad_request', message: 'not a join request' } });
    const ac = new AbortController();
    this.joins.add(ac);
    res.on('close', () => ac.abort());
    try {
      const a = await this.host.enroll.join(m[1]!, body, addressOf(req), { signal: ac.signal, ...(this.o.pollMs !== undefined ? { pollMs: this.o.pollMs } : {}) });
      if (a.status === 403) rate?.noteFailure();
      answer(res, a.status, a.body);
    } catch (e) {
      this.host.log('error', `join failed: ${e instanceof Error ? e.message : String(e)}`);
      answer(res, 500, { error: { code: 'internal', message: 'internal error' } });
    } finally {
      this.joins.delete(ac);
    }
  }

  // ---- the link's upgrade (§3) ----------------------------------------------------

  private upgrade(req: IncomingMessage, socket: Socket, head: Buffer, subPath?: string, rate?: MuxRateCtx): void {
    // A socket's 'error' with no listener is thrown: a peer that answers a refusal with a reset
    // (ECONNRESET) would stop the daemon without ever showing a token. The socket is ended or
    // handed to the WebSocket server either way; an error on it here needs no other handling.
    socket.on('error', () => undefined);
    const release = () => rate?.releaseUpgrade?.();
    const address = addressOf(req);
    const matchedPath = subPath !== undefined ? subPath === EXEC_PATH : (req.url ?? '/').split('?')[0]!.endsWith(EXEC_PATH);
    if (!matchedPath) {
      release();
      return refuse(socket, 404);
    }
    if (this.closing || this.host.conflict || this.host.stopping) {
      release();
      return refuse(socket, 503);
    }
    const now = Date.now();
    let recent: number[] = [];
    if (rate !== undefined) {
      if (rate.limited()) {
        release();
        return refuse(socket, EXEC_UPGRADE_STATUS.rateLimited);
      }
    } else {
      recent = (this.failures.get(address) ?? []).filter((t) => now - t < 60_000);
      if (recent.length >= MAX_FAILURES_PER_MINUTE || (this.upgrading.get(address) ?? 0) >= MAX_UPGRADES_PER_ADDRESS) return refuse(socket, EXEC_UPGRADE_STATUS.rateLimited);
    }
    const auth = this.host.enroll.authenticate(req.headers.authorization);
    if (!auth.ok) {
      if (rate !== undefined) rate.noteFailure();
      else this.failures.set(address, [...recent, now]);
      this.host.audit(auth.machineId ?? '', 'token_refused', { address, status: auth.status });
      if (auth.machineId) this.host.log('warn', `refused a link of machine ${auth.machineId} from ${address}: ${auth.status === 403 ? 'revoked' : 'wrong token'}`);
      release();
      return refuse(socket, auth.status);
    }
    const offered = String(req.headers['sec-websocket-protocol'] ?? '').split(',').map((s) => s.trim());
    if (!offered.includes(EXEC_SUBPROTOCOL)) {
      release();
      return refuse(socket, 400);
    }
    let done = () => {};
    if (rate === undefined) {
      this.upgrading.set(address, (this.upgrading.get(address) ?? 0) + 1);
      let counted = true;
      done = () => {
        if (!counted) return;
        counted = false;
        const k = (this.upgrading.get(address) ?? 1) - 1;
        if (k > 0) this.upgrading.set(address, k);
        else this.upgrading.delete(address);
      };
      socket.once('close', done);
    }
    socket.setTimeout(EXEC_LIMITS.handshakeMs, () => socket.destroy());
    this.wss.handleUpgrade(req, socket, head, (ws) => {
      done();
      release();
      socket.setTimeout(0);
      if (this.closing || this.host.conflict || this.host.stopping) {
        return ws.close(this.host.conflict ? 1013 : EXEC_CLOSE.handover, this.host.conflict ? 'epoch_conflict' : 'host stopping');
      }
      const link = new HostLink(ws, auth.machine.machine_id, this.host, address, this.o.linkTimers);
      this.links.add(link);
      ws.on('close', () => this.links.delete(link));
    });
  }
}

function addressOf(req: IncomingMessage): string {
  return req.socket.remoteAddress ?? 'unknown';
}

function answer(res: ServerResponse, status: number, body: unknown): void {
  if (res.writableEnded || res.destroyed) return;
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text), 'cache-control': 'no-store' });
  res.end(text);
}

const REASONS: Record<number, string> = { 400: 'Bad Request', 401: 'Unauthorized', 403: 'Forbidden', 404: 'Not Found', 429: 'Too Many Requests', 503: 'Service Unavailable' };

/** Refuse an upgrade with a bare status: nothing else is revealed. */
function refuse(socket: Socket, status: number): void {
  if (socket.destroyed) return;
  socket.end(`HTTP/1.1 ${status} ${REASONS[status] ?? 'Error'}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  setTimeout(() => socket.destroy(), 1_000).unref();
}

function readBody(req: IncomingMessage, max: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > max) {
        reject(new Error('too large'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}
