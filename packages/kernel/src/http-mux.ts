import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createServer as createHttpsServer, type Server as HttpsServer } from 'node:https';
import type { AddressInfo, Socket } from 'node:net';
import { hostname } from 'node:os';
import type { Duplex } from 'node:stream';
import {
  loadTlsCredentials,
  TLS_MIN_VERSION,
  watchTlsCredentials,
  type HttpMountHandle,
  type HttpMountHandler,
  type HttpSurface,
  type ListenerTlsConfig,
  type MuxRateCtx,
  type TlsCertReloader,
} from '@agents-io/protocol';

const TENANT_PREFIX_RE = /^\/t\/([a-z0-9][a-z0-9-]{0,31})(\/.*)?$/;
const MAX_RATE_ENTRIES = 4096;
const MAX_UPGRADES_PER_ADDRESS = 4;
const MAX_FAILURES_PER_MINUTE = 10;
const FAILURE_WINDOW_MS = 60_000;
const EADDRINUSE_RETRY_MS = 2000;

export interface HttpMuxOptions {
  surface: HttpSurface;
  host: string;
  port: number;
  publicUrl?: string;
  tls?: ListenerTlsConfig;
  tlsPollMs?: number;
  tlsDebounceMs?: number;
  log?: (level: 'info' | 'warn', msg: string) => void;
  headersTimeout?: number;
  /** Returns true when a named tenant exists on the host (stopped/unmounted -> 503 instead of 404). */
  isKnownTenant?: (name: string) => boolean;
}

interface MountEntry {
  subPath: string;
  handler: HttpMountHandler;
  handle: HttpMountHandle;
}

/**
 * Shared HTTP/WebSocket multiplexer (docs/design/tenants §15.2).
 * Wraps one `node:http` `Server`, enforces TN-2 raw-path sanitization and `/t/<name>/` routing,
 * tracks bounded per-IP failure rate limits and per-`(ip, tenant)` WS upgrade concurrency.
 */
export class HttpMux {
  private server: Server | HttpsServer | undefined;
  private tlsReloader: TlsCertReloader | undefined;
  private bound: AddressInfo | undefined;
  private readonly mounts = new Map<string, Map<string, MountEntry>>();
  private readonly upgrading = new Map<string, number>();
  private readonly failures = new Map<string, number[]>();
  private readonly stoppedTenants = new Set<string>();
  private readonly publicBase: string | undefined;

  constructor(private readonly o: HttpMuxOptions) {
    this.publicBase = o.publicUrl ? o.publicUrl.replace(/\/+$/, '') : undefined;
  }

  get surface(): HttpSurface {
    return this.o.surface;
  }

  isListening(): boolean {
    return this.server !== undefined && this.bound !== undefined && this.server.listening;
  }

  /** Bound loopback URL + `pathPrefix` (`""` for default tenant, `"/t/<name>"` for named). */
  localUrl(pathPrefix: string): string {
    if (!this.bound) throw new Error(`HttpMux(${this.o.surface}) is not listening`);
    const addr = this.bound.address;
    const host = addr === '0.0.0.0' ? '127.0.0.1' : addr === '::' || addr === '::1' ? '[::1]' : addr.includes(':') ? `[${addr}]` : addr;
    return `${this.o.tls ? 'https' : 'http'}://${host}:${this.bound.port}${pathPrefix}`;
  }

  /** Public URL + `pathPrefix` (`""` for default tenant, `"/t/<name>"` for named). */
  baseUrl(pathPrefix: string): string {
    if (this.publicBase) return `${this.publicBase}${pathPrefix}`;
    if (!this.bound) throw new Error(`HttpMux(${this.o.surface}) is not listening`);
    const host = this.o.host === '0.0.0.0' || this.o.host === '::' ? hostname() : this.o.host;
    return `${this.o.tls ? 'https' : 'http'}://${host.includes(':') ? `[${host}]` : host}:${this.bound.port}${pathPrefix}`;
  }

  /** Mark or clear a known tenant whose mounts are currently inactive (returns 503 when unmounted). */
  setTenantStopped(name: string, stopped: boolean): void {
    if (stopped) this.stoppedTenants.add(name);
    else this.stoppedTenants.delete(name);
  }

  /** Start listening on `(host, port)`, retrying transient `EADDRINUSE` for up to 2 s across handovers. */
  async start(): Promise<AddressInfo> {
    if (this.bound) return this.bound;
    const initialTls = this.o.tls ? loadTlsCredentials(this.o.tls) : undefined;
    const deadline = Date.now() + EADDRINUSE_RETRY_MS;
    let delay = 25;
    for (;;) {
      const server: Server | HttpsServer = initialTls
        ? createHttpsServer({ cert: initialTls.cert, key: initialTls.key, minVersion: TLS_MIN_VERSION }, (req, res) => void this.handleRequest(req, res))
        : createServer((req, res) => void this.handleRequest(req, res));
      server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => this.handleUpgrade(req, socket as Socket, head));
      if (this.o.headersTimeout !== undefined) server.headersTimeout = this.o.headersTimeout;
      try {
        await new Promise<void>((resolve, reject) => {
          server.once('error', reject);
          server.listen(this.o.port, this.o.host, () => {
            server.off('error', reject);
            resolve();
          });
        });
        this.server = server;
        this.bound = server.address() as AddressInfo;
        if (this.o.tls && initialTls) {
          this.tlsReloader = watchTlsCredentials(this.o.tls, server as HttpsServer, initialTls, {
            ...(this.o.tlsPollMs !== undefined ? { pollMs: this.o.tlsPollMs } : {}),
            ...(this.o.tlsDebounceMs !== undefined ? { debounceMs: this.o.tlsDebounceMs } : {}),
            ...(this.o.log ? { log: this.o.log } : {}),
          });
        }
        return this.bound;
      } catch (err) {
        try {
          server.close();
        } catch {
          // ignore close error on failed bind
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

  /** Close the shared HTTP server and all active sockets. */
  async close(): Promise<void> {
    this.mounts.clear();
    this.upgrading.clear();
    this.failures.clear();
    this.tlsReloader?.close();
    this.tlsReloader = undefined;
    const s = this.server;
    this.server = undefined;
    this.bound = undefined;
    if (!s) return;
    s.closeAllConnections();
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }

  /** Mount one tenant's handler at `subPath` (`""` for default tenant, `<name>` for named tenant). */
  mount(tenant: string, subPath: string, handler: HttpMountHandler): HttpMountHandle {
    const pathPrefix = tenant === '' ? '' : `/t/${tenant}`;
    const normSub = normalizeSubPath(subPath);
    const self = this;
    const handle: HttpMountHandle = {
      get localUrl() {
        return self.localUrl(pathPrefix);
      },
      get baseUrl() {
        return self.baseUrl(pathPrefix);
      },
      pathPrefix,
      unmount: async () => {
        const bySub = self.mounts.get(tenant);
        if (!bySub) return;
        const cur = bySub.get(normSub);
        if (cur?.handle === handle) {
          bySub.delete(normSub);
          if (bySub.size === 0) self.mounts.delete(tenant);
        }
      },
    };
    let bySub = this.mounts.get(tenant);
    if (!bySub) {
      bySub = new Map();
      this.mounts.set(tenant, bySub);
    }
    bySub.set(normSub, { subPath: normSub, handler, handle });
    return handle;
  }

  private isKnown(tenant: string): boolean {
    if (!tenant) return false;
    return this.stoppedTenants.has(tenant) || this.o.isKnownTenant?.(tenant) === true;
  }

  private rateFor(address: string, _tenant: string, onRelease?: () => void): MuxRateCtx {
    return {
      limited: () => {
        const now = Date.now();
        const recent = this.recentFailures(address, now);
        return recent.length >= MAX_FAILURES_PER_MINUTE;
      },
      noteFailure: () => {
        const now = Date.now();
        const recent = this.recentFailures(address, now);
        if (recent.length < MAX_FAILURES_PER_MINUTE) recent.push(now);
        setBounded(this.failures, address, recent, MAX_RATE_ENTRIES, (ts) => ts.some((t) => now - t < FAILURE_WINDOW_MS));
      },
      ...(onRelease ? { releaseUpgrade: onRelease } : {}),
    };
  }

  private recentFailures(address: string, now: number): number[] {
    const prev = this.failures.get(address);
    if (!prev) return [];
    const filtered = prev.filter((t) => now - t < FAILURE_WINDOW_MS);
    if (filtered.length !== prev.length) {
      if (filtered.length > 0) this.failures.set(address, filtered);
      else this.failures.delete(address);
    }
    return filtered;
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const parsed = sanitizeAndSplit(req.url ?? '/');
    if ('error' in parsed) {
      sendStatus(res, parsed.error);
      return;
    }
    const bySub = this.mounts.get(parsed.tenant);
    if (this.o.surface === 'console' && (req.method === 'GET' || req.method === 'HEAD') && parsed.tenant !== '' && parsed.relPath === '') {
      if (!bySub || bySub.size === 0) {
        sendStatus(res, this.isKnown(parsed.tenant) ? 503 : 404);
        return;
      }
      const location = `/t/${parsed.tenant}/${parsed.query}`;
      res.writeHead(308, { location, 'content-length': 0, 'cache-control': 'no-store' });
      res.end();
      return;
    }
    if (!bySub || bySub.size === 0) {
      sendStatus(res, parsed.tenant !== '' && this.isKnown(parsed.tenant) ? 503 : 404);
      return;
    }
    const match = matchSubPath(bySub, parsed.relPath);
    if (!match) {
      sendStatus(res, 404);
      return;
    }
    const rate = this.rateFor(addressOf(req), parsed.tenant);
    try {
      await match.handler.request(req, res, parsed.relPath, rate);
    } catch {
      if (!res.headersSent && !res.destroyed && !res.writableEnded) sendStatus(res, 500);
    }
  }

  private handleUpgrade(req: IncomingMessage, socket: Socket, head: Buffer): void {
    socket.on('error', () => undefined);
    const parsed = sanitizeAndSplit(req.url ?? '/');
    if ('error' in parsed) {
      refuseSocket(socket, parsed.error);
      return;
    }
    const bySub = this.mounts.get(parsed.tenant);
    if (!bySub || bySub.size === 0) {
      refuseSocket(socket, parsed.tenant !== '' && this.isKnown(parsed.tenant) ? 503 : 404);
      return;
    }
    const match = matchSubPath(bySub, parsed.relPath);
    if (!match || !match.handler.upgrade) {
      refuseSocket(socket, 404);
      return;
    }
    const address = addressOf(req);
    const uKey = `${address}\0${parsed.tenant}`;
    const curUpgrades = this.upgrading.get(uKey) ?? 0;
    if (curUpgrades >= MAX_UPGRADES_PER_ADDRESS) {
      refuseSocket(socket, 429);
      return;
    }
    setBounded(this.upgrading, uKey, curUpgrades + 1, MAX_RATE_ENTRIES);
    let counted = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const done = () => {
      if (!counted) return;
      counted = false;
      if (timer) clearTimeout(timer);
      socket.off('close', done);
      const k = (this.upgrading.get(uKey) ?? 1) - 1;
      if (k > 0) this.upgrading.set(uKey, k);
      else this.upgrading.delete(uKey);
    };
    socket.once('close', done);
    timer = setTimeout(done, this.o.headersTimeout ?? 15_000);
    timer.unref?.();
    const rate = this.rateFor(address, parsed.tenant, done);
    try {
      match.handler.upgrade(req, socket, head, parsed.relPath, rate);
    } catch {
      done();
      refuseSocket(socket, 500);
    }
  }
}

function normalizeSubPath(subPath: string): string {
  const s = subPath.startsWith('/') ? subPath : `/${subPath}`;
  return s.length > 1 ? s.replace(/\/+$/, '') : s;
}

function matchSubPath(bySub: Map<string, MountEntry>, relPath: string): MountEntry | undefined {
  let best: MountEntry | undefined;
  let bestLen = -1;
  for (const entry of bySub.values()) {
    const p = entry.subPath;
    const matched = p === '/' ? relPath.startsWith('/') : relPath === p || relPath.startsWith(`${p}/`);
    if (matched && p.length > bestLen) {
      best = entry;
      bestLen = p.length;
    }
  }
  return best;
}

function sanitizeAndSplit(rawUrl: string): { tenant: string; relPath: string; query: string } | { error: 400 | 404 } {
  const qIdx = rawUrl.indexOf('?');
  const rawPath = qIdx >= 0 ? rawUrl.slice(0, qIdx) : rawUrl;
  const query = qIdx >= 0 ? rawUrl.slice(qIdx) : '';
  if (!rawPath.startsWith('/') || rawPath.startsWith('//')) return { error: 400 };
  if (rawPath.includes('#') || rawPath.includes('\0') || rawPath.includes('\\') || rawPath.includes('..')) {
    return { error: 400 };
  }
  if (/%2f|%2e|%5c|%00/i.test(rawPath)) {
    return { error: 400 };
  }
  if (rawPath === '/t' || rawPath.startsWith('/t/')) {
    const m = TENANT_PREFIX_RE.exec(rawPath);
    if (!m || m[1] === 'default') return { error: 404 };
    return { tenant: m[1]!, relPath: m[2] ?? '', query };
  }
  return { tenant: '', relPath: rawPath, query };
}

function setBounded<K, V>(map: Map<K, V>, key: K, value: V, maxSize: number, isLive?: (v: V) => boolean): void {
  if (map.has(key)) {
    map.delete(key);
  } else if (map.size >= maxSize) {
    if (isLive) {
      for (const [k, v] of map) {
        if (!isLive(v)) map.delete(k);
      }
    }
    while (map.size >= maxSize) {
      const oldest = map.keys().next().value;
      if (oldest === undefined) break;
      map.delete(oldest);
    }
  }
  map.set(key, value);
}

function addressOf(req: IncomingMessage): string {
  return req.socket.remoteAddress ?? 'unknown';
}

const REASONS: Record<number, string> = {
  400: 'Bad Request',
  404: 'Not Found',
  429: 'Too Many Requests',
  500: 'Internal Server Error',
  503: 'Service Unavailable',
};

function sendStatus(res: ServerResponse, status: number): void {
  if (res.writableEnded || res.destroyed) return;
  const text = JSON.stringify({ error: { code: status === 503 ? 'unavailable' : status === 404 ? 'not_found' : status === 400 ? 'bad_request' : 'internal', message: REASONS[status] ?? 'Error' } });
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text), 'cache-control': 'no-store' });
  res.end(text);
}

function refuseSocket(socket: Socket, status: number): void {
  if (socket.destroyed) return;
  socket.end(`HTTP/1.1 ${status} ${REASONS[status] ?? 'Error'}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
  setTimeout(() => socket.destroy(), 1_000).unref();
}
