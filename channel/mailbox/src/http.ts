import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { HttpMountHandle, HttpMountHandler, MuxRateCtx } from '@agents-io/protocol';
import { PREFIX, WireError, type MailEvent } from './wire.js';

/*
 * The `http` transport (docs/design/agent-mailbox §5.1-5.4): the listener this side's pals pair,
 * push and poll on, and the client this side reaches its pals with. JSON bodies, `Authorization:
 * Bearer` on everything but `pair` and the join page; errors `{ error: { code, message } }`.
 */

/** What the listener asks the mailbox. */
export interface ListenerHandlers {
  pair(body: unknown): Promise<{ status: number; body: unknown }>;
  events(token: string, body: unknown): Promise<{ status: number; body: unknown }>;
  poll(token: string, a: { wait: number; acks: string[]; signal: AbortSignal }): Promise<{ status: number; body: unknown }>;
}

/** Largest request body taken (a batch of events; one event is at most 64 KiB). */
const MAX_BODY = 1024 * 1024;

const JOIN_PAGE = `<!doctype html><meta charset="utf-8"><title>agents-io mailbox invite</title>
<body style="font-family:system-ui,sans-serif;max-width:36em;margin:3em auto;line-height:1.5">
<h1>An invitation to exchange letters between your agents</h1>
<p>Give this link to your agent, or run <code>aio mail join &lt;link&gt;</code> where your agents-io daemon runs.</p>
</body>`;

export class MailboxListener {
  private server: Server | undefined;
  private mountHandle: HttpMountHandle | undefined;
  private closing = false;
  private readonly open = new Set<ServerResponse>();

  constructor(private readonly h: ListenerHandlers) {}

  /**
   * Listen on `host`: retries the primary configured `port` with bounded backoff (25 ms → 100 ms,
   * up to 2 s) across planned handovers before shifting to `port + 1..port + span` (§2.2);
   * port 0 takes any free one. Answers the port taken.
   */
  async listen(host: string, port: number, span = 9): Promise<number> {
    if (port === 0) return this.tryListen(host, 0);
    const deadline = Date.now() + 2000;
    let delay = 25;
    let lastErr: unknown;
    for (;;) {
      try {
        return await this.tryListen(host, port);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw e;
        lastErr = e;
        const remaining = deadline - Date.now();
        if (remaining > 0) {
          await new Promise<void>((r) => setTimeout(r, Math.min(delay, remaining)));
          delay = Math.min(100, delay * 2);
          continue;
        }
        break;
      }
    }
    if (span <= 0) throw lastErr;
    const last = port + span;
    for (let p = port + 1; p <= last; p++) {
      try {
        return await this.tryListen(host, p);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code !== 'EADDRINUSE' || p === last) throw e;
      }
    }
    throw lastErr ?? new Error('unreachable');
  }

  private tryListen(host: string, port: number): Promise<number> {
    const server = createServer((req, res) => void this.handle(req, res));
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, host, () => {
        server.off('error', reject);
        this.server = server;
        resolve((server.address() as AddressInfo).port);
      });
    });
  }

  get listening(): boolean {
    return this.server !== undefined || this.mountHandle !== undefined;
  }

  /** Handler for mounting onto a shared host `HttpMux`. */
  mountHandler(): HttpMountHandler {
    return {
      request: (req, res, subPath, rate) => this.handle(req, res, subPath, rate),
    };
  }

  /** Attach the `HttpMountHandle` returned by `KernelContext.http.mount`. */
  attachMount(handle: HttpMountHandle): void {
    this.mountHandle = handle;
  }

  async close(): Promise<void> {
    this.closing = true;
    const mount = this.mountHandle;
    this.mountHandle = undefined;
    if (mount) await mount.unmount();
    for (const r of this.open) r.destroy();
    const s = this.server;
    this.server = undefined;
    if (!s) return;
    const closed = new Promise<void>((resolve) => s.close(() => resolve()));
    // Idle keep-alive connections too: a stop never waits for a pal's client to let go.
    s.closeAllConnections();
    await closed;
  }

  private async handle(req: IncomingMessage, res: ServerResponse, subPath?: string, rate?: MuxRateCtx): Promise<void> {
    if (this.closing) {
      this.answer(res, { status: 503, body: { error: { code: 'unavailable', message: 'the mailbox is stopping' } } });
      return;
    }
    this.open.add(res);
    res.on('close', () => this.open.delete(res));
    const ac = new AbortController();
    res.on('close', () => ac.abort());
    try {
      if (rate?.limited()) throw new WireError(429, 'too_many', 'too many requests');
      const url = new URL(req.url ?? '/', 'http://x');
      const path = (subPath !== undefined ? subPath : url.pathname).replace(/\/+$/, '');
      if (req.method === 'GET' && path === `${PREFIX}/join`) {
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }).end(JOIN_PAGE);
        return;
      }
      if (req.method === 'POST' && path === `${PREFIX}/pair`) return this.answer(res, await this.h.pair(await body(req)), rate);
      const token = bearer(req);
      if (req.method === 'POST' && path === `${PREFIX}/events`) {
        if (!token) throw new WireError(401, 'unauthorized', 'Authorization: Bearer <token>');
        return this.answer(res, await this.h.events(token, await body(req)), rate);
      }
      if (req.method === 'GET' && path === `${PREFIX}/poll`) {
        if (!token) throw new WireError(401, 'unauthorized', 'Authorization: Bearer <token>');
        const wait = Math.max(0, Math.min(30, Number(url.searchParams.get('wait') ?? '0') || 0));
        const acks = (url.searchParams.get('ack') ?? '').split(',').filter((a) => /^ev_\d+$/.test(a)).slice(0, 100);
        return this.answer(res, await this.h.poll(token, { wait, acks, signal: ac.signal }), rate);
      }
      throw new WireError(404, 'not_found', 'no such endpoint');
    } catch (e) {
      const w = e instanceof WireError ? e : new WireError(503, 'unavailable', 'the mailbox could not take it now');
      if (w.status === 401 || w.status === 403) rate?.noteFailure();
      this.answer(res, { status: w.status, body: { error: { code: w.code, message: w.message } } });
    }
  }

  private answer(res: ServerResponse, a: { status: number; body: unknown }, rate?: MuxRateCtx): void {
    if (a.status === 401 || a.status === 403) rate?.noteFailure();
    if (res.writableEnded || res.destroyed) return;
    const json = JSON.stringify(a.body);
    res.writeHead(a.status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(json) }).end(json);
  }
}

function bearer(req: IncomingMessage): string | undefined {
  const m = /^Bearer\s+(\S+)$/i.exec(req.headers.authorization ?? '');
  return m?.[1];
}

function body(req: IncomingMessage): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY) {
        reject(new WireError(413, 'too_large', `a request body is at most ${MAX_BODY} bytes`));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined);
      } catch {
        reject(new WireError(400, 'bad_json', 'the body is not JSON'));
      }
    });
    req.on('error', reject);
  });
}

// ---- client ----

/** A pal's answer that was not a 2xx: its status and error code. */
export class PeerError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly retryAfter?: number,
  ) {
    super(message);
  }
}

async function call(url: string, init: RequestInit & { timeoutMs?: number }): Promise<unknown> {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), init.timeoutMs ?? 15_000);
  const outer = init.signal;
  const onAbort = () => ac.abort();
  outer?.addEventListener('abort', onAbort, { once: true });
  try {
    const r = await fetch(url, { ...init, signal: ac.signal });
    const text = await r.text();
    let json: unknown;
    try {
      json = text ? JSON.parse(text) : undefined;
    } catch {
      json = undefined;
    }
    if (!r.ok) {
      const err = (json as { error?: { code?: string; message?: string; retryAfter?: number } } | undefined)?.error;
      throw new PeerError(r.status, err?.code ?? `http_${r.status}`, err?.message ?? r.statusText, err?.retryAfter);
    }
    return json;
  } finally {
    clearTimeout(timer);
    outer?.removeEventListener('abort', onAbort);
  }
}

export const httpClient = {
  pair: (base: string, body: unknown) => call(`${base}${PREFIX}/pair`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }),
  push: (base: string, token: string, events: MailEvent[]) =>
    call(`${base}${PREFIX}/events`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` }, body: JSON.stringify({ events }) }) as Promise<{ results: unknown[] }>,
  poll: (base: string, token: string, a: { wait: number; acks: string[]; signal: AbortSignal }) =>
    call(`${base}${PREFIX}/poll?wait=${a.wait}${a.acks.length ? `&ack=${a.acks.join(',')}` : ''}`, { method: 'GET', headers: { authorization: `Bearer ${token}` }, signal: a.signal, timeoutMs: (a.wait + 15) * 1000 }) as Promise<{
      events: { seq: string }[];
      more: boolean;
    }>,
};
