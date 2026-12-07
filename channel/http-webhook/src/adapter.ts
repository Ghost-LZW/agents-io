import { randomBytes } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import {
  PROTOCOL_VERSION,
  type ChannelAdapter,
  type ChannelCaps,
  type ChannelContext,
  type ContentBlock,
  type InboundEnvelope,
  type RenderedMessage,
  type ReplyRoute,
  type SendOp,
  type SendResult,
} from '@agents-io/protocol';
import { WebhookStore, type WebhookEventRow } from './store.js';
import {
  WebhookVerifier,
  getHeader,
  parseWebhookTimestamp,
  type SignatureFormat,
  type SigningPayloadMode,
} from './verify.js';

export const CHANNEL_ID = 'http-webhook' as const;
export const DEFAULT_HOST = '127.0.0.1';
export const DEFAULT_PORT = 0;
export const DEFAULT_MAX_BODY_BYTES = 1_048_576; // 1 MiB
export const DEFAULT_RATE_LIMIT: RateLimitConfig = { maxRequests: 60, windowMs: 60_000 };
export const DEFAULT_EVENT_ID_HEADER = 'x-webhook-id';
export const DEFAULT_EVENT_TYPE_HEADER = 'x-webhook-event';
export const DEFAULT_RETRY_BASE_DELAY_MS = 250;
export const DEFAULT_RETRY_MAX_DELAY_MS = 30_000;

const FORBIDDEN_PATH_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const STRIPPED_HEADERS = new Set(['authorization', 'proxy-authorization', 'cookie', 'set-cookie']);

export interface RateLimitConfig {
  maxRequests: number;
  windowMs: number;
}

export interface EndpointConfig {
  /** Explicit URL path identifier. Auto-generated and persisted in SQLite when omitted. */
  endpointId?: string;
  /** Shared HMAC-SHA256 secret (resolved from config / env:NAME). Never logged or persisted. */
  secret: string;
  signatureHeader?: string;
  signaturePrefix?: string;
  signatureFormat?: SignatureFormat;
  timestampHeader?: string;
  replayWindowSec?: number;
  signingPayload?: SigningPayloadMode;
  timestampSeparator?: string;
  /** Header carrying the provider's unique event id. Default: 'x-webhook-id'. Set to '' to disable header lookup. */
  eventIdHeader?: string;
  /** Dot path in JSON body for the provider's unique event id (e.g. 'id', 'event_id', 'data.id'). */
  eventIdField?: string;
  /** Reject requests missing a provider event id with 400 Bad Request. Default: true. */
  requireEventId?: boolean;
  /** Dot path in JSON body for sender identity (fallback: common sender fields or endpoint name). */
  senderField?: string;
  /** Header carrying event type metadata. Default: 'x-webhook-event'. */
  eventTypeHeader?: string;
  /** Dot path in JSON body for event type metadata. */
  eventTypeField?: string;
  /** Per-endpoint body size limit override in bytes. */
  maxBodyBytes?: number;
  /** Per-endpoint rate limit override. */
  rateLimit?: RateLimitConfig;
}

export interface HttpWebhookConfig {
  /** Bind address as `host:port`, `[ipv6]:port`, `:port`, or `host` (default `127.0.0.1:0`). */
  listen?: string;
  /** Bind host (used when `listen` is omitted). Default: `127.0.0.1`. */
  host?: string;
  /** Bind port (used when `listen` is omitted). Default: `0`. */
  port?: number;
  /** Default maximum request body size in bytes. Default: 1_048_576 (1 MiB). */
  maxBodyBytes?: number;
  /** Default per-endpoint rate limit. Default: 60 requests / 60_000 ms. */
  rateLimit?: RateLimitConfig;
  /** Named webhook endpoints. */
  endpoints: Record<string, EndpointConfig>;
  /** Initial retry delay for transient emit failures in ms. Default: 250. */
  retryBaseDelayMs?: number;
  /** Maximum retry delay for transient emit failures in ms. Default: 30_000. */
  retryMaxDelayMs?: number;
}

export interface HttpWebhookAdapterDeps {
  account?: string;
  stateDir?: string;
  store?: WebhookStore;
  now?: () => number;
  onListening?: (addr: { host: string; port: number }) => void;
  onState?: (s: { connected: boolean; error?: string }) => void;
}

export interface ListenAddress {
  host: string;
  port: number;
}

/** Parse a `listen` specification (`host:port`, `[::1]:port`, `:port`, `port`, or `host`). */
export function parseListenAddress(listen?: string, host?: string, port?: number): ListenAddress {
  if (!listen) {
    const resolvedHost = host?.trim() || DEFAULT_HOST;
    const resolvedPort = port ?? DEFAULT_PORT;
    if (!Number.isInteger(resolvedPort) || resolvedPort < 0 || resolvedPort > 65_535) {
      throw new Error(`invalid port: ${String(resolvedPort)}`);
    }
    return { host: resolvedHost, port: resolvedPort };
  }

  const trimmed = listen.trim();
  if (!trimmed) return { host: host?.trim() || DEFAULT_HOST, port: port ?? DEFAULT_PORT };

  let parsedHost = DEFAULT_HOST;
  let parsedPortStr: string | undefined;

  if (trimmed.startsWith('[')) {
    const closeIdx = trimmed.indexOf(']');
    if (closeIdx === -1) throw new Error(`invalid listen address: ${listen}`);
    parsedHost = trimmed.slice(1, closeIdx);
    const rest = trimmed.slice(closeIdx + 1);
    if (rest.startsWith(':')) parsedPortStr = rest.slice(1);
    else if (rest.length > 0) throw new Error(`invalid listen address: ${listen}`);
  } else if (trimmed.startsWith(':')) {
    parsedPortStr = trimmed.slice(1);
  } else if (/^\d+$/.test(trimmed)) {
    parsedPortStr = trimmed;
  } else {
    const lastColon = trimmed.lastIndexOf(':');
    if (lastColon !== -1 && trimmed.indexOf(':') === lastColon) {
      parsedHost = trimmed.slice(0, lastColon) || DEFAULT_HOST;
      parsedPortStr = trimmed.slice(lastColon + 1);
    } else {
      parsedHost = trimmed;
    }
  }

  const resolvedPort =
    parsedPortStr !== undefined
      ? parsedPortStr.length > 0 && /^\d+$/.test(parsedPortStr)
        ? Number(parsedPortStr)
        : Number.NaN
      : (port ?? DEFAULT_PORT);

  if (!Number.isInteger(resolvedPort) || resolvedPort < 0 || resolvedPort > 65_535) {
    throw new Error(`invalid listen port in ${JSON.stringify(listen)}`);
  }

  return { host: parsedHost, port: resolvedPort };
}

class SlidingWindowRateLimiter {
  private readonly timestamps: number[] = [];

  constructor(
    private readonly maxRequests: number,
    private readonly windowMs: number,
  ) {}

  check(nowMs: number): { allowed: true } | { allowed: false; retryAfterSec: number } {
    const cutoff = nowMs - this.windowMs;
    while (this.timestamps.length > 0 && this.timestamps[0]! <= cutoff) {
      this.timestamps.shift();
    }
    if (this.timestamps.length >= this.maxRequests) {
      const oldest = this.timestamps[0]!;
      const retryAfterMs = Math.max(1, oldest + this.windowMs - nowMs);
      return { allowed: false, retryAfterSec: Math.max(1, Math.ceil(retryAfterMs / 1000)) };
    }
    this.timestamps.push(nowMs);
    return { allowed: true };
  }
}

interface ResolvedEndpoint {
  readonly name: string;
  readonly endpointId: string;
  readonly verifier: WebhookVerifier;
  readonly eventIdHeader: string;
  readonly eventIdField: string | undefined;
  readonly requireEventId: boolean;
  readonly senderField: string | undefined;
  readonly eventTypeHeader: string;
  readonly eventTypeField: string | undefined;
  readonly maxBodyBytes: number;
  readonly rateLimiter: SlidingWindowRateLimiter;
}

function getDotPath(obj: unknown, dotPath: string): unknown {
  if (!obj || typeof obj !== 'object') return undefined;
  const parts = dotPath.split('.');
  let current: unknown = obj;
  for (const part of parts) {
    if (!part || FORBIDDEN_PATH_KEYS.has(part)) return undefined;
    if (current === null || typeof current !== 'object' || Array.isArray(current)) return undefined;
    if (!Object.prototype.hasOwnProperty.call(current, part)) return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

function asNonEmptyScalarString(value: unknown): string | undefined {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  }
  if (typeof value === 'number' && Number.isFinite(value)) return String(value);
  return undefined;
}

function extractSender(parsed: unknown, senderField?: string): string | undefined {
  if (senderField) {
    return asNonEmptyScalarString(getDotPath(parsed, senderField));
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
  const record = parsed as Record<string, unknown>;
  const direct = asNonEmptyScalarString(record.sender);
  if (direct) return direct;
  if (record.sender && typeof record.sender === 'object' && !Array.isArray(record.sender)) {
    const s = record.sender as Record<string, unknown>;
    const candidate =
      asNonEmptyScalarString(s.login) ??
      asNonEmptyScalarString(s.id) ??
      asNonEmptyScalarString(s.username) ??
      asNonEmptyScalarString(s.email) ??
      asNonEmptyScalarString(s.name);
    if (candidate) return candidate;
  }
  return asNonEmptyScalarString(record.actor);
}

function sanitizeHeaders(headers: IncomingMessage['headers']): Record<string, string> {
  const clean: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    const lower = key.toLowerCase();
    if (STRIPPED_HEADERS.has(lower) || value === undefined) continue;
    clean[lower] = Array.isArray(value) ? value.join(', ') : value;
  }
  return clean;
}

type ReadBodyResult =
  | { ok: true; body: Buffer }
  | { ok: false; reason: 'too_large' | 'aborted' | 'error'; error?: string };

/**
 * Stream the request body while enforcing `maxBodyBytes` without buffering past the limit.
 */
function readBodyWithLimit(req: IncomingMessage, maxBodyBytes: number): Promise<ReadBodyResult> {
  const clHeader = req.headers['content-length'];
  const clRaw = Array.isArray(clHeader) ? clHeader[0] : clHeader;
  if (clRaw !== undefined) {
    const declared = Number(clRaw);
    if (Number.isFinite(declared) && declared > maxBodyBytes) {
      return Promise.resolve({ ok: false, reason: 'too_large' });
    }
  }

  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;

    const finish = (result: ReadBodyResult) => {
      if (settled) return;
      settled = true;
      resolve(result);
    };

    req.on('data', (chunk: Buffer | string) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > maxBodyBytes) {
        chunks.length = 0;
        finish({ ok: false, reason: 'too_large' });
        return;
      }
      chunks.push(buf);
    });

    req.on('end', () => {
      if (settled) return;
      finish({ ok: true, body: Buffer.concat(chunks, totalBytes) });
    });

    req.on('aborted', () => {
      chunks.length = 0;
      finish({ ok: false, reason: 'aborted' });
    });

    req.on('error', (err) => {
      chunks.length = 0;
      finish({ ok: false, reason: 'error', error: err.message });
    });
  });
}

function sendJson(res: ServerResponse, status: number, body: Record<string, unknown>, extraHeaders?: Record<string, string>): void {
  if (res.headersSent || res.writableEnded) return;
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
    ...extraHeaders,
  });
  res.end(payload);
}

/**
 * Inbound HTTP webhook channel adapter.
 *
 * - Routes `POST /webhooks/<endpointId>` with per-endpoint HMAC-SHA256 verification and replay protection.
 * - Enforces streaming body size limits (413) and per-endpoint rate limits (429 + Retry-After).
 * - Persists verified events into SQLite BEFORE sending HTTP 202 Accepted, deduplicating on
 *   `(endpoint_id, provider_event_id)` and draining pending rows asynchronously with retry/backoff.
 */
export class HttpWebhookAdapter implements ChannelAdapter {
  readonly id = CHANNEL_ID;
  private readonly account: string;
  private readonly listen: ListenAddress;
  private readonly store: WebhookStore;
  private readonly ownsStore: boolean;
  private readonly now: () => number;
  private readonly retryBaseDelayMs: number;
  private readonly retryMaxDelayMs: number;
  private readonly onListening: ((addr: ListenAddress) => void) | undefined;
  private readonly onState: ((s: { connected: boolean; error?: string }) => void) | undefined;

  private readonly byName = new Map<string, ResolvedEndpoint>();
  private readonly byId = new Map<string, ResolvedEndpoint>();

  private server: Server | null = null;
  private boundAddress: ListenAddress | null = null;
  private ctx: ChannelContext | null = null;
  private draining = false;
  private drainRequested = false;
  private activeDrain: Promise<void> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly nextAttemptAt = new Map<string, number>();

  constructor(cfg: HttpWebhookConfig, deps: HttpWebhookAdapterDeps = {}) {
    this.account = deps.account ?? 'default';
    this.listen = parseListenAddress(cfg.listen, cfg.host, cfg.port);
    this.now = deps.now ?? Date.now;
    this.retryBaseDelayMs = cfg.retryBaseDelayMs ?? DEFAULT_RETRY_BASE_DELAY_MS;
    this.retryMaxDelayMs = cfg.retryMaxDelayMs ?? DEFAULT_RETRY_MAX_DELAY_MS;
    this.onListening = deps.onListening;
    this.onState = deps.onState;

    if (deps.store) {
      this.store = deps.store;
      this.ownsStore = false;
    } else {
      this.store = new WebhookStore(deps.stateDir ? { stateDir: deps.stateDir } : {});
      this.ownsStore = true;
    }

    const defaultMaxBody = cfg.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
    const defaultRate = cfg.rateLimit ?? DEFAULT_RATE_LIMIT;

    for (const [name, ep] of Object.entries(cfg.endpoints)) {
      const endpointId = this.store.getOrCreateEndpointId(name, ep.endpointId);
      if (this.byId.has(endpointId)) {
        throw new Error(`http-webhook: duplicate endpointId for endpoint ${JSON.stringify(name)}`);
      }
      const rate = ep.rateLimit ?? defaultRate;
      const resolved: ResolvedEndpoint = {
        name,
        endpointId,
        verifier: new WebhookVerifier({
          secret: ep.secret,
          ...(ep.signatureHeader !== undefined ? { signatureHeader: ep.signatureHeader } : {}),
          ...(ep.signaturePrefix !== undefined ? { signaturePrefix: ep.signaturePrefix } : {}),
          ...(ep.signatureFormat !== undefined ? { signatureFormat: ep.signatureFormat } : {}),
          ...(ep.timestampHeader !== undefined ? { timestampHeader: ep.timestampHeader } : {}),
          ...(ep.replayWindowSec !== undefined ? { replayWindowSec: ep.replayWindowSec } : {}),
          ...(ep.signingPayload !== undefined ? { signingPayload: ep.signingPayload } : {}),
          ...(ep.timestampSeparator !== undefined ? { timestampSeparator: ep.timestampSeparator } : {}),
          now: this.now,
        }),
        eventIdHeader: ep.eventIdHeader ?? DEFAULT_EVENT_ID_HEADER,
        eventIdField: ep.eventIdField,
        requireEventId: ep.requireEventId ?? true,
        senderField: ep.senderField,
        eventTypeHeader: ep.eventTypeHeader ?? DEFAULT_EVENT_TYPE_HEADER,
        eventTypeField: ep.eventTypeField,
        maxBodyBytes: ep.maxBodyBytes ?? defaultMaxBody,
        rateLimiter: new SlidingWindowRateLimiter(rate.maxRequests, rate.windowMs),
      };
      this.byName.set(name, resolved);
      this.byId.set(endpointId, resolved);
    }
  }

  caps(_account: string): ChannelCaps {
    return {
      text: { maxChars: 100_000, markdown: 'none' },
      edit: false,
      buttons: false,
      media: { in: [], out: [] },
      voiceOut: 'none',
      threads: false,
      approvals: 'none',
      defaultTier: 'final',
      evidence: ['platform_signed'],
      declaresSender: false,
    };
  }

  /** Return the resolved endpointId for a configured endpoint name. */
  endpointId(name: string): string | undefined {
    return this.byName.get(name)?.endpointId;
  }

  /** Return all configured endpoint names and their resolved endpointIds. */
  endpoints(): ReadonlyMap<string, string> {
    const out = new Map<string, string>();
    for (const [name, ep] of this.byName) out.set(name, ep.endpointId);
    return out;
  }

  /** Return the currently bound listen address when running, else null. */
  address(): ListenAddress | null {
    return this.boundAddress;
  }

  /** Return the full local HTTP URL for a configured endpoint when running. */
  endpointUrl(name: string): string | undefined {
    const ep = this.byName.get(name);
    if (!ep || !this.boundAddress) return undefined;
    const host = this.boundAddress.host.includes(':') ? `[${this.boundAddress.host}]` : this.boundAddress.host;
    return `http://${host}:${this.boundAddress.port}/webhooks/${encodeURIComponent(ep.endpointId)}`;
  }

  async start(ctx: ChannelContext): Promise<void> {
    this.ctx = ctx;

    if (ctx.signal.aborted) return;

    const deadline = Date.now() + 2000;
    let delay = 25;
    let server: Server;
    for (;;) {
      const candidate = createServer((req, res) => {
        void this.handleRequest(req, res).catch((err: unknown) => {
          const message = err instanceof Error ? err.message : String(err);
          ctx.log('error', `http-webhook: unhandled request error: ${message}`);
          sendJson(res, 500, { error: 'internal_error' });
        });
      });
      try {
        await new Promise<void>((resolve, reject) => {
          const onError = (err: Error) => {
            candidate.off('listening', onListen);
            reject(err);
          };
          const onListen = () => {
            candidate.off('error', onError);
            resolve();
          };
          candidate.once('error', onError);
          candidate.once('listening', onListen);
          candidate.listen(this.listen.port, this.listen.host);
        });
        server = candidate;
        break;
      } catch (err) {
        try {
          candidate.close();
        } catch {
          // ignore close error
        }
        if ((err as NodeJS.ErrnoException).code === 'EADDRINUSE' && this.listen.port > 0 && !ctx.signal.aborted) {
          const remaining = deadline - Date.now();
          if (remaining > 0) {
            await new Promise<void>((r) => setTimeout(r, Math.min(delay, remaining)));
            delay = Math.min(100, delay * 2);
            continue;
          }
        }
        if (!ctx.signal.aborted) {
          this.onState?.({ connected: false, error: err instanceof Error ? err.message : String(err) });
        }
        throw err;
      }
    }

    this.server = server;
    const rawAddr = server.address() as AddressInfo | null;
    this.boundAddress = rawAddr
      ? { host: rawAddr.address, port: rawAddr.port }
      : { host: this.listen.host, port: this.listen.port };

    ctx.log('info', `http-webhook: listening on ${this.boundAddress.host}:${this.boundAddress.port}`, {
      endpoints: [...this.byName.keys()],
    });
    this.onListening?.(this.boundAddress);
    this.onState?.({ connected: true });

    // Resume any undelivered rows persisted before restart.
    this.wakeDispatcher();

    await new Promise<void>((resolve) => {
      if (ctx.signal.aborted) {
        resolve();
        return;
      }
      ctx.signal.addEventListener('abort', () => resolve(), { once: true });
    });

    await this.stopServer();
  }

  async send(_route: ReplyRoute, _msg: RenderedMessage, _op: SendOp): Promise<SendResult> {
    throw Object.assign(new Error('http-webhook: outbound send is not supported (inbound-only channel)'), {
      retryable: false,
    });
  }

  async close(): Promise<void> {
    await this.stopServer();
    if (this.ownsStore) this.store.close();
  }

  private async stopServer(): Promise<void> {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }

    const server = this.server;
    this.server = null;
    this.boundAddress = null;

    if (server) {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    }

    if (this.activeDrain) {
      await this.activeDrain.catch(() => {});
    }
    this.ctx = null;
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const rawUrl = req.url ?? '/';
    let pathname: string;
    try {
      pathname = new URL(rawUrl, 'http://localhost').pathname;
    } catch {
      sendJson(res, 400, { error: 'bad_request', message: 'malformed request URL' });
      return;
    }

    const match = /^\/webhooks\/([^/]+)$/.exec(pathname);
    if (!match) {
      sendJson(res, 404, { error: 'not_found' });
      return;
    }

    let endpointId: string;
    try {
      endpointId = decodeURIComponent(match[1]!);
    } catch {
      sendJson(res, 404, { error: 'not_found' });
      return;
    }

    const endpoint = this.byId.get(endpointId);
    if (!endpoint) {
      sendJson(res, 404, { error: 'not_found' });
      return;
    }

    if (req.method !== 'POST') {
      sendJson(res, 405, { error: 'method_not_allowed' }, { allow: 'POST' });
      return;
    }

    const nowMs = this.now();
    const rateCheck = endpoint.rateLimiter.check(nowMs);
    if (!rateCheck.allowed) {
      sendJson(
        res,
        429,
        { error: 'rate_limit_exceeded', retryAfter: rateCheck.retryAfterSec },
        { 'retry-after': String(rateCheck.retryAfterSec) },
      );
      return;
    }

    const bodyRes = await readBodyWithLimit(req, endpoint.maxBodyBytes);
    if (!bodyRes.ok) {
      if (bodyRes.reason === 'too_large') {
        sendJson(
          res,
          413,
          { error: 'payload_too_large', maxBodyBytes: endpoint.maxBodyBytes },
          { connection: 'close' },
        );
        req.resume();
        return;
      }
      sendJson(res, 400, { error: 'body_read_failed' });
      return;
    }

    const rawBody = bodyRes.body;
    const verification = endpoint.verifier.verify(rawBody, req.headers, nowMs);
    if (!verification.ok) {
      this.ctx?.log('warn', `http-webhook: rejected request for ${endpoint.name}: ${verification.reason}`);
      sendJson(res, 401, { error: verification.reason, message: verification.message });
      return;
    }

    const rawText = rawBody.toString('utf8');
    let parsedJson: unknown;
    let isJson = false;
    if (rawText.length > 0) {
      try {
        parsedJson = JSON.parse(rawText);
        isJson = true;
      } catch {
        parsedJson = undefined;
      }
    }

    const providerEventId = this.extractProviderEventId(endpoint, req.headers, parsedJson);
    if (!providerEventId) {
      if (endpoint.requireEventId) {
        sendJson(res, 400, {
          error: 'missing_event_id',
          message: 'unable to determine provider event id from configured header or body field',
        });
        return;
      }
    }
    const finalEventId = providerEventId ?? `auto-${randomBytes(12).toString('base64url')}`;

    const payloadJson = isJson ? rawText : JSON.stringify(rawText);
    const headersJson = JSON.stringify(sanitizeHeaders(req.headers));

    // Persist synchronously in SQLite BEFORE replying 202 Accepted.
    const { inserted } = this.store.insertEvent({
      endpointId: endpoint.endpointId,
      providerEventId: finalEventId,
      receivedAt: nowMs,
      payloadJson,
      headersJson,
    });

    if (!inserted) {
      sendJson(res, 202, { accepted: true, duplicate: true, eventId: finalEventId });
      return;
    }

    sendJson(res, 202, { accepted: true, duplicate: false, eventId: finalEventId });
    this.wakeDispatcher();
  }

  private extractProviderEventId(
    endpoint: ResolvedEndpoint,
    headers: IncomingMessage['headers'],
    parsedJson: unknown,
  ): string | undefined {
    if (endpoint.eventIdHeader) {
      const fromHeader = getHeader(headers, endpoint.eventIdHeader)?.trim();
      if (fromHeader) return fromHeader;
    }
    if (endpoint.eventIdField && parsedJson !== undefined) {
      return asNonEmptyScalarString(getDotPath(parsedJson, endpoint.eventIdField));
    }
    return undefined;
  }

  private wakeDispatcher(): void {
    if (!this.ctx || this.ctx.signal.aborted) return;
    if (this.draining) {
      this.drainRequested = true;
      return;
    }
    this.draining = true;
    this.activeDrain = this.drainLoop().finally(() => {
      this.draining = false;
      this.activeDrain = null;
      if (this.drainRequested && this.ctx && !this.ctx.signal.aborted) {
        this.drainRequested = false;
        this.wakeDispatcher();
      }
    });
  }

  private async drainLoop(): Promise<void> {
    const ctx = this.ctx;
    if (!ctx || ctx.signal.aborted) return;

    const BATCH_LIMIT = 100;
    const pending = this.store.listPending(BATCH_LIMIT);
    if (pending.length === 0) return;

    const nowMs = this.now();
    let earliestNextRetry: number | undefined;
    let deliveredCount = 0;

    for (const row of pending) {
      if (ctx.signal.aborted) return;
      const endpoint = this.byId.get(row.endpoint_id);
      if (!endpoint) {
        ctx.log('warn', `http-webhook: pending event for unconfigured endpointId ${row.endpoint_id}; skipping`);
        continue;
      }

      const key = `${row.endpoint_id}\0${row.provider_event_id}`;
      const readyAt = this.nextAttemptAt.get(key) ?? 0;
      if (readyAt > nowMs) {
        if (earliestNextRetry === undefined || readyAt < earliestNextRetry) earliestNextRetry = readyAt;
        continue;
      }

      const envelope = this.buildEnvelope(endpoint, row);
      try {
        const result = await ctx.emit(envelope);
        if (result.accepted) {
          this.store.markDelivered(row.endpoint_id, row.provider_event_id);
          this.nextAttemptAt.delete(key);
          deliveredCount++;
        } else if (result.permanent) {
          ctx.log('error', `http-webhook: host permanently rejected event ${envelope.id}: ${result.error ?? 'no reason'}`);
          this.store.markDelivered(row.endpoint_id, row.provider_event_id);
          this.nextAttemptAt.delete(key);
          deliveredCount++;
        } else {
          const reason = result.error ?? 'host did not accept envelope';
          const retryAt = this.recordRetry(row, key, reason);
          ctx.log('warn', `http-webhook: transient emit refusal for ${envelope.id}: ${reason}`);
          if (earliestNextRetry === undefined || retryAt < earliestNextRetry) earliestNextRetry = retryAt;
        }
      } catch (err: unknown) {
        const message = err instanceof Error ? err.message : String(err);
        const retryAt = this.recordRetry(row, key, message);
        ctx.log('warn', `http-webhook: emit failed for ${envelope.id}: ${message}`);
        if (earliestNextRetry === undefined || retryAt < earliestNextRetry) earliestNextRetry = retryAt;
      }
    }

    if (pending.length === BATCH_LIMIT && deliveredCount > 0 && !ctx.signal.aborted) {
      this.drainRequested = true;
    } else if (earliestNextRetry !== undefined && !ctx.signal.aborted) {
      this.scheduleRetryTimer(Math.max(10, earliestNextRetry - this.now()));
    }
  }

  private recordRetry(row: WebhookEventRow, key: string, error: string): number {
    const attempts = this.store.markFailedAttempt(row.endpoint_id, row.provider_event_id, error);
    const delay = Math.min(this.retryMaxDelayMs, this.retryBaseDelayMs * 2 ** Math.max(0, attempts - 1));
    const retryAt = this.now() + delay;
    this.nextAttemptAt.set(key, retryAt);
    return retryAt;
  }

  private scheduleRetryTimer(delayMs: number): void {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      this.wakeDispatcher();
    }, delayMs);
    this.retryTimer.unref?.();
  }

  private buildEnvelope(endpoint: ResolvedEndpoint, row: WebhookEventRow): InboundEnvelope {
    let parsedPayload: unknown;
    try {
      parsedPayload = JSON.parse(row.payload_json);
    } catch {
      parsedPayload = row.payload_json;
    }

    let headers: Record<string, string> = {};
    try {
      const h = JSON.parse(row.headers_json);
      if (h && typeof h === 'object' && !Array.isArray(h)) headers = h as Record<string, string>;
    } catch {
      headers = {};
    }

    const senderFromPayload = extractSender(parsedPayload, endpoint.senderField);
    const eventType =
      (endpoint.eventTypeHeader ? getHeader(headers, endpoint.eventTypeHeader)?.trim() : undefined) ||
      (endpoint.eventTypeField ? asNonEmptyScalarString(getDotPath(parsedPayload, endpoint.eventTypeField)) : undefined);
    const contentType = getHeader(headers, 'content-type')?.trim();

    let sentAt = row.received_at;
    if (endpoint.verifier.timestampHeader) {
      const tsHeader = getHeader(headers, endpoint.verifier.timestampHeader);
      if (tsHeader) {
        const parsedTs = parseWebhookTimestamp(tsHeader);
        if (parsedTs !== undefined) sentAt = parsedTs;
      }
    }

    const textPayload = typeof parsedPayload === 'string' ? parsedPayload : JSON.stringify(parsedPayload, null, 2);
    const eventName = eventType ? `webhook.${endpoint.name}.${eventType}` : `webhook.${endpoint.name}`;
    const content: ContentBlock[] = [
      { type: 'text', text: textPayload },
      {
        type: 'event',
        name: eventName,
        data: {
          webhook: endpoint.name,
          providerEventId: row.provider_event_id,
          ...(eventType ? { eventType } : {}),
          payload: parsedPayload,
        },
      },
    ];

    const context: Record<string, string | number | boolean> = {
      webhook: endpoint.name,
      providerEventId: row.provider_event_id,
      endpointId: row.endpoint_id,
      ...(eventType ? { eventType } : {}),
      ...(contentType ? { contentType } : {}),
    };

    return {
      v: PROTOCOL_VERSION,
      id: `${endpoint.name}:${row.provider_event_id}`,
      channel: CHANNEL_ID,
      account: this.account,
      conversation: { id: endpoint.name, kind: 'other' },
      sender: {
        channelUserId: senderFromPayload || endpoint.name,
        evidence: 'platform_signed',
      },
      content,
      context,
      replyRoute: null,
      sentAt,
      source: {
        kind: 'webhook',
        webhook: endpoint.name,
        channel: { id: CHANNEL_ID, kind: 'webhook', name: endpoint.name },
      },
      raw: parsedPayload,
    };
  }
}
