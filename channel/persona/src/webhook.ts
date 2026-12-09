import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  PROTOCOL_VERSION,
  parseInputSource,
  type ChannelContext,
  type ContentBlock,
  type EmitResult,
  type InboundEnvelope,
  type ReplyRoute,
} from '@agents-io/protocol';
import { PERSONA_CHANNEL_ID } from './events.js';

export type WebhookSignatureFormat = 'hex' | 'base64';
export type WebhookSigningPayload = 'timestamp.body' | 'timestamp:body' | 'body';

export interface WebhookConfig {
  account: string;
  /** Shared secret for HMAC-SHA256 verification. Never logged or persisted. */
  secret: string;
  /** Directory for durable SQLite webhook event storage; defaults to `:memory:` when omitted. */
  stateDir?: string;
  /** Optional HTTP listener bind host (default `127.0.0.1`). */
  host?: string;
  /** Optional HTTP listener port. When omitted, no standalone server is started; use `handleWebhookRequest`. */
  port?: number;
  /** Expected URL pathname (default `'/webhook'`). */
  path?: string;
  /** Header carrying the HMAC-SHA256 signature (default `'x-persona-signature'`). */
  signatureHeader?: string;
  /** Expected prefix before the encoded digest (default `'sha256='`; set `''` for none). */
  signaturePrefix?: string;
  /** Encoding of the signature digest (default `'hex'`). */
  signatureFormat?: WebhookSignatureFormat;
  /** Header carrying the request timestamp (default `'x-persona-timestamp'`; set `''` to disable). */
  timestampHeader?: string;
  /** How the HMAC signing payload is constructed (default `'timestamp.body'`). */
  signingPayload?: WebhookSigningPayload;
  /** Maximum allowed clock skew / replay age in seconds (default `300`; `0` disables age check). */
  replayWindowSec?: number;
  /** Header carrying the webhook event id (default `'x-persona-event-id'`). */
  eventIdHeader?: string;
  /** JSON field path carrying the event id when header is absent (default `'id'`). */
  eventIdField?: string;
  /** Maximum request body size in bytes (default `1_048_576`). */
  maxBodyBytes?: number;
  /** Optional provider label stamped onto `source.provider` if absent. */
  provider?: string;
  /** Optional webhook name stamped onto `source.webhook` if absent. */
  webhookName?: string;
  /** Default reply route target when payload carries no `replyTo`/`conversationId` (default `'push:owner'`). */
  defaultPushTarget?: string;
  /** Injectable clock for tests (default `Date.now`). */
  now?: () => number;
  /** Initial retry delay for transient emit refusals in ms (default `250`). */
  retryBaseDelayMs?: number;
  /** Maximum retry delay for transient emit refusals in ms (default `30_000`). */
  retryMaxDelayMs?: number;
}

export interface WebhookStoredEvent {
  eventId: string;
  receivedAt: number;
  headersJson: string;
  payloadJson: string;
  status: string;
  emittedAt: number | null;
  error: string | null;
}

export type WebhookVerifyResult =
  | { ok: true; timestampMs?: number }
  | { ok: false; status: 401; code: string };

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;
}

function nonEmptyString(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim().length > 0 ? v : undefined;
}

function getHeaderValue(
  headers: Record<string, string | string[] | undefined>,
  name: string,
): string | undefined {
  const lower = name.toLowerCase();
  const v = headers[lower] ?? headers[name];
  if (Array.isArray(v)) return v[0];
  return typeof v === 'string' ? v : undefined;
}

function getFieldByPath(obj: Record<string, unknown>, fieldPath: string): unknown {
  const parts = fieldPath.split('.').filter(Boolean);
  let cur: unknown = obj;
  for (const part of parts) {
    const rec = asRecord(cur);
    if (!rec) return undefined;
    cur = rec[part];
  }
  return cur;
}

function parseHeaderTimestampSec(raw: string): number | null {
  const trimmed = raw.trim();
  if (!/^\d+(\.\d+)?$/.test(trimmed)) return null;
  const num = Number(trimmed);
  if (!Number.isFinite(num)) return null;
  // Values > 1e12 are Unix milliseconds; convert to seconds.
  return num > 1e12 ? num / 1000 : num;
}

/**
 * Compute an HMAC-SHA256 webhook signature header value matching the configured options.
 */
export function signWebhookPayload(opts: {
  secret: string;
  body: Buffer | string;
  timestamp?: string | number;
  signingPayload?: WebhookSigningPayload;
  signaturePrefix?: string;
  signatureFormat?: WebhookSignatureFormat;
}): string {
  const bodyBuf = typeof opts.body === 'string' ? Buffer.from(opts.body, 'utf8') : opts.body;
  const mode = opts.signingPayload ?? 'timestamp.body';
  const prefix = opts.signaturePrefix ?? 'sha256=';
  const format = opts.signatureFormat ?? 'hex';

  let signingInput: Buffer;
  if (mode === 'body') {
    signingInput = bodyBuf;
  } else {
    const ts = opts.timestamp !== undefined ? String(opts.timestamp) : '';
    const sep = mode === 'timestamp:body' ? ':' : '.';
    signingInput = Buffer.concat([Buffer.from(`${ts}${sep}`, 'utf8'), bodyBuf]);
  }

  const digest = createHmac('sha256', opts.secret).update(signingInput).digest(format);
  return `${prefix}${digest}`;
}

/**
 * Verify a webhook request's timestamp window and HMAC-SHA256 signature using `crypto.timingSafeEqual`.
 */
export function verifyWebhookSignature(opts: {
  secret: string;
  rawBody: Buffer;
  headers: Record<string, string | string[] | undefined>;
  signatureHeader?: string;
  signaturePrefix?: string;
  signatureFormat?: WebhookSignatureFormat;
  timestampHeader?: string;
  signingPayload?: WebhookSigningPayload;
  replayWindowSec?: number;
  now?: () => number;
}): WebhookVerifyResult {
  const signatureHeader = opts.signatureHeader ?? 'x-persona-signature';
  const signaturePrefix = opts.signaturePrefix ?? 'sha256=';
  const signatureFormat = opts.signatureFormat ?? 'hex';
  const timestampHeader = opts.timestampHeader ?? 'x-persona-timestamp';
  const signingPayload = opts.signingPayload ?? 'timestamp.body';
  const replayWindowSec = opts.replayWindowSec ?? 300;
  const nowMs = (opts.now ?? Date.now)();

  let rawTimestamp = '';
  let timestampMs: number | undefined;
  const needsTimestamp = timestampHeader.length > 0 || signingPayload !== 'body';

  if (needsTimestamp) {
    const tsHeaderName = timestampHeader || 'x-persona-timestamp';
    const tsVal = getHeaderValue(opts.headers, tsHeaderName);
    if (!tsVal) {
      return { ok: false, status: 401, code: 'missing_timestamp' };
    }
    const tsSec = parseHeaderTimestampSec(tsVal);
    if (tsSec === null) {
      return { ok: false, status: 401, code: 'invalid_timestamp' };
    }
    if (replayWindowSec > 0) {
      const nowSec = nowMs / 1000;
      if (Math.abs(nowSec - tsSec) > replayWindowSec) {
        return { ok: false, status: 401, code: 'stale_timestamp' };
      }
    }
    rawTimestamp = tsVal.trim();
    timestampMs = Math.trunc(tsSec * 1000);
  }

  const sigVal = getHeaderValue(opts.headers, signatureHeader);
  if (!sigVal) {
    return { ok: false, status: 401, code: 'missing_signature' };
  }

  let encoded = sigVal.trim();
  if (signaturePrefix.length > 0) {
    if (!encoded.startsWith(signaturePrefix)) {
      return { ok: false, status: 401, code: 'invalid_signature' };
    }
    encoded = encoded.slice(signaturePrefix.length);
  }

  let providedBuf: Buffer;
  if (signatureFormat === 'hex') {
    if (encoded.length === 0 || encoded.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(encoded)) {
      return { ok: false, status: 401, code: 'invalid_signature' };
    }
    providedBuf = Buffer.from(encoded, 'hex');
  } else {
    if (encoded.length === 0 || !/^[A-Za-z0-9+/=]+$/.test(encoded)) {
      return { ok: false, status: 401, code: 'invalid_signature' };
    }
    providedBuf = Buffer.from(encoded, 'base64');
  }

  let signingInput: Buffer;
  if (signingPayload === 'body') {
    signingInput = opts.rawBody;
  } else {
    const sep = signingPayload === 'timestamp:body' ? ':' : '.';
    signingInput = Buffer.concat([Buffer.from(`${rawTimestamp}${sep}`, 'utf8'), opts.rawBody]);
  }

  const expectedBuf = createHmac('sha256', opts.secret).update(signingInput).digest();
  if (providedBuf.length !== expectedBuf.length || !timingSafeEqual(providedBuf, expectedBuf)) {
    return { ok: false, status: 401, code: 'invalid_signature' };
  }

  return { ok: true, ...(timestampMs !== undefined ? { timestampMs } : {}) };
}

/**
 * Durable SQLite store for persist-before-202 webhook delivery and event id deduplication.
 */
export class WebhookStore {
  private readonly db: DatabaseSync;
  private closed = false;

  constructor(stateDir?: string) {
    let dbPath = ':memory:';
    if (stateDir && stateDir !== ':memory:') {
      mkdirSync(stateDir, { recursive: true });
      dbPath = join(stateDir, 'persona-webhooks.sqlite');
    }
    this.db = new DatabaseSync(dbPath);
    if (dbPath !== ':memory:') {
      this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 5000;');
    }
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS webhook_events (
        event_id TEXT PRIMARY KEY,
        received_at INTEGER NOT NULL,
        headers_json TEXT NOT NULL,
        payload_json TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        emitted_at INTEGER,
        error TEXT
      );
    `);
  }

  persistEvent(record: {
    eventId: string;
    receivedAt: number;
    headersJson: string;
    payloadJson: string;
  }): { inserted: boolean } {
    const stmt = this.db.prepare(
      `INSERT OR IGNORE INTO webhook_events (event_id, received_at, headers_json, payload_json, status)
       VALUES (?, ?, ?, ?, 'pending')`,
    );
    const res = stmt.run(
      record.eventId,
      record.receivedAt,
      record.headersJson,
      record.payloadJson,
    );
    return { inserted: Number(res.changes) > 0 };
  }

  markEmitted(eventId: string, emittedAt = Date.now()): void {
    if (this.closed) return;
    const stmt = this.db.prepare(
      `UPDATE webhook_events SET status = 'emitted', emitted_at = ?, error = NULL WHERE event_id = ?`,
    );
    stmt.run(emittedAt, eventId);
  }

  markFailed(eventId: string, error: string): void {
    if (this.closed) return;
    const stmt = this.db.prepare(
      `UPDATE webhook_events SET status = 'failed', error = ? WHERE event_id = ?`,
    );
    stmt.run(error, eventId);
  }

  getEvent(eventId: string): WebhookStoredEvent | undefined {
    const stmt = this.db.prepare(
      `SELECT event_id, received_at, headers_json, payload_json, status, emitted_at, error
       FROM webhook_events WHERE event_id = ?`,
    );
    const row = stmt.get(eventId) as Record<string, unknown> | undefined;
    if (!row) return undefined;
    return {
      eventId: String(row.event_id),
      receivedAt: Number(row.received_at),
      headersJson: String(row.headers_json),
      payloadJson: String(row.payload_json),
      status: String(row.status),
      emittedAt: row.emitted_at === null || row.emitted_at === undefined ? null : Number(row.emitted_at),
      error: row.error === null || row.error === undefined ? null : String(row.error),
    };
  }

  listPending(limit = 100): WebhookStoredEvent[] {
    const stmt = this.db.prepare(
      `SELECT event_id, received_at, headers_json, payload_json, status, emitted_at, error
       FROM webhook_events WHERE status = 'pending' ORDER BY received_at ASC LIMIT ?`,
    );
    const rows = stmt.all(limit) as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      eventId: String(row.event_id),
      receivedAt: Number(row.received_at),
      headersJson: String(row.headers_json),
      payloadJson: String(row.payload_json),
      status: String(row.status),
      emittedAt: row.emitted_at === null || row.emitted_at === undefined ? null : Number(row.emitted_at),
      error: row.error === null || row.error === undefined ? null : String(row.error),
    }));
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.db.close();
  }
}

export interface MapWebhookOptions {
  account: string;
  provider?: string;
  webhookName?: string;
  defaultPushTarget?: string;
  sentAt?: number;
}

/**
 * Map a verified webhook payload to a typed `InboundEnvelope`.
 * `source` is parsed via `parseInputSource`: defaults `kind` to `'webhook'` when absent;
 * any unrecognized `kind` value ALWAYS falls back to `'unknown'`.
 */
export function mapWebhookPayloadToEnvelope(
  eventId: string,
  payload: Record<string, unknown>,
  opts: MapWebhookOptions,
): InboundEnvelope {
  const rawSource = payload.source;
  let sourceInput: unknown;

  if (rawSource === undefined) {
    sourceInput = {
      kind: 'webhook',
      ...(opts.provider ? { provider: opts.provider } : {}),
      ...(opts.webhookName ? { webhook: opts.webhookName } : {}),
      channel: {
        id: PERSONA_CHANNEL_ID,
        kind: 'webhook',
        ...(opts.webhookName ? { name: opts.webhookName } : {}),
      },
    };
  } else {
    const srcObj = asRecord(rawSource);
    if (srcObj) {
      const hasExplicitKind = Object.prototype.hasOwnProperty.call(srcObj, 'kind') && srcObj.kind !== undefined;
      sourceInput = {
        ...srcObj,
        ...(hasExplicitKind ? {} : { kind: 'webhook' }),
        ...(srcObj.provider === undefined && opts.provider ? { provider: opts.provider } : {}),
        ...(srcObj.webhook === undefined && opts.webhookName ? { webhook: opts.webhookName } : {}),
      };
    } else {
      // Non-object source falls back to 'unknown' via parseInputSource.
      sourceInput = rawSource;
    }
  }

  const source = parseInputSource(sourceInput);

  const eventName =
    nonEmptyString(payload.event) ??
    nonEmptyString(payload.type) ??
    nonEmptyString(payload.name) ??
    'webhook';

  const summaryText =
    nonEmptyString(payload.text) ??
    nonEmptyString(payload.message) ??
    nonEmptyString(payload.summary) ??
    `[webhook:${eventName}] event ${eventId}`;

  const content: ContentBlock[] = [
    { type: 'event', name: eventName, data: payload },
    { type: 'text', text: summaryText },
  ];

  const senderObj = asRecord(payload.sender);
  const senderId =
    nonEmptyString(payload.sender) ??
    nonEmptyString(senderObj?.channelUserId) ??
    nonEmptyString(senderObj?.id) ??
    `webhook:${source.provider ?? source.webhook ?? 'persona'}`;
  const senderName =
    nonEmptyString(senderObj?.displayName) ??
    nonEmptyString(senderObj?.name) ??
    source.webhook ??
    source.provider ??
    'Persona Webhook';

  const defaultPushTarget = opts.defaultPushTarget ?? 'push:owner';
  const conversationId =
    source.conversationId ??
    nonEmptyString(payload.conversationId) ??
    nonEmptyString(payload.conversation_id) ??
    `webhook:${source.webhook ?? source.provider ?? 'default'}`;

  const replyRoute: ReplyRoute = {
    channel: PERSONA_CHANNEL_ID,
    account: opts.account,
    conversationId: source.replyTo ?? source.conversationId ?? defaultPushTarget,
  };

  const context: Record<string, string | number | boolean> = {
    webhookEvent: eventName,
    eventId,
  };
  if (source.provider) context.provider = source.provider;
  if (source.webhook) context.webhook = source.webhook;
  if (source.title) context.title = source.title;
  if (source.machineId) context.machineId = source.machineId;

  return {
    v: PROTOCOL_VERSION,
    id: `persona:webhook:${eventId}`,
    channel: PERSONA_CHANNEL_ID,
    account: opts.account,
    conversation: {
      id: conversationId,
      kind: 'other',
    },
    sender: {
      channelUserId: senderId,
      displayName: senderName,
      isBot: true,
      evidence: 'platform_signed',
    },
    content,
    context,
    replyRoute,
    admission: 'dispatch',
    sentAt: opts.sentAt ?? Date.now(),
    source,
    raw: payload,
  };
}

function sendJson(res: ServerResponse, status: number, body: Record<string, unknown>): void {
  if (res.writableEnded) return;
  const payload = JSON.stringify(body);
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json');
  res.setHeader('Content-Length', Buffer.byteLength(payload));
  res.end(payload);
}

class BodyTooLargeError extends Error {
  constructor(limit: number) {
    super(`request body exceeds limit of ${limit} bytes`);
  }
}

function readRawBody(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const contentLengthHeader = req.headers['content-length'];
    if (typeof contentLengthHeader === 'string') {
      const declared = Number(contentLengthHeader);
      if (Number.isFinite(declared) && declared > maxBytes) {
        req.resume();
        reject(new BodyTooLargeError(maxBytes));
        return;
      }
    }

    const chunks: Buffer[] = [];
    let total = 0;
    let failed = false;

    req.on('data', (chunk: Buffer | string) => {
      if (failed) return;
      const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
      total += buf.length;
      if (total > maxBytes) {
        failed = true;
        req.pause();
        reject(new BodyTooLargeError(maxBytes));
        return;
      }
      chunks.push(buf);
    });

    req.on('end', () => {
      if (!failed) resolve(Buffer.concat(chunks));
    });

    req.on('error', (err) => {
      if (!failed) {
        failed = true;
        reject(err);
      }
    });
  });
}

function sanitizeHeadersForStorage(
  headers: Record<string, string | string[] | undefined>,
  cfg: WebhookConfig,
): Record<string, string> {
  const safe: Record<string, string> = {};
  const allow = new Set([
    'content-type',
    'user-agent',
    (cfg.eventIdHeader ?? 'x-persona-event-id').toLowerCase(),
    (cfg.timestampHeader ?? 'x-persona-timestamp').toLowerCase(),
  ]);
  for (const [k, v] of Object.entries(headers)) {
    const lower = k.toLowerCase();
    if (!allow.has(lower)) continue;
    const val = Array.isArray(v) ? v[0] : v;
    if (typeof val === 'string') safe[lower] = val;
  }
  return safe;
}

/**
 * Ingress 2: Signed Webhook receiver with configurable HMAC-SHA256 verification,
 * replay window enforcement, body size limit, durable persist-before-202 in SQLite,
 * event-id deduplication, and optional built-in HTTP listener.
 */
export class PersonaWebhookReceiver {
  readonly store: WebhookStore;
  private server: Server | undefined;
  private ctx: ChannelContext | undefined;
  private readonly inflightEmits = new Set<Promise<void>>();
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private retryScheduledAt: number | undefined;
  private readonly retryAttempts = new Map<string, number>();
  private readonly nextAttemptAt = new Map<string, number>();
  private draining = false;
  private drainRequested = false;
  private stopped = false;

  constructor(
    private readonly cfg: WebhookConfig,
    private readonly onEmit?: (env: InboundEnvelope) => Promise<EmitResult>,
  ) {
    this.store = new WebhookStore(cfg.stateDir);
  }

  /** Attach a ChannelContext (used by `start` or standalone handler wiring). */
  attachContext(ctx: ChannelContext): void {
    this.ctx = ctx;
  }

  /** Return the bound address if the built-in HTTP server is listening. */
  address(): { host: string; port: number } | null {
    const addr = this.server?.address();
    if (!addr || typeof addr === 'string') return null;
    return { host: addr.address, port: addr.port };
  }

  /**
   * Pluggable HTTP handler for incoming webhook requests.
   * Verifies HMAC-SHA256 + timestamp window, persists to SQLite BEFORE responding 202,
   * deduplicates by event id, and asynchronously dispatches the `InboundEnvelope`.
   */
  async handleWebhookRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (req.method !== 'POST') {
      sendJson(res, 405, { ok: false, error: 'method_not_allowed' });
      return;
    }

    const expectedPath = this.cfg.path ?? '/webhook';
    const rawUrl = req.url ?? '/';
    const pathname = rawUrl.split('?')[0] ?? '/';
    if (expectedPath && pathname !== expectedPath) {
      sendJson(res, 404, { ok: false, error: 'not_found' });
      return;
    }

    const maxBodyBytes = this.cfg.maxBodyBytes ?? 1_048_576;
    let rawBody: Buffer;
    try {
      rawBody = await readRawBody(req, maxBodyBytes);
    } catch (err) {
      if (err instanceof BodyTooLargeError) {
        sendJson(res, 413, { ok: false, error: 'payload_too_large' });
        return;
      }
      sendJson(res, 400, { ok: false, error: 'body_read_failed' });
      return;
    }

    const verify = verifyWebhookSignature({
      secret: this.cfg.secret,
      rawBody,
      headers: req.headers,
      ...(this.cfg.signatureHeader !== undefined ? { signatureHeader: this.cfg.signatureHeader } : {}),
      ...(this.cfg.signaturePrefix !== undefined ? { signaturePrefix: this.cfg.signaturePrefix } : {}),
      ...(this.cfg.signatureFormat !== undefined ? { signatureFormat: this.cfg.signatureFormat } : {}),
      ...(this.cfg.timestampHeader !== undefined ? { timestampHeader: this.cfg.timestampHeader } : {}),
      ...(this.cfg.signingPayload !== undefined ? { signingPayload: this.cfg.signingPayload } : {}),
      ...(this.cfg.replayWindowSec !== undefined ? { replayWindowSec: this.cfg.replayWindowSec } : {}),
      ...(this.cfg.now !== undefined ? { now: this.cfg.now } : {}),
    });

    if (!verify.ok) {
      sendJson(res, verify.status, { ok: false, error: verify.code });
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody.toString('utf8'));
    } catch {
      sendJson(res, 400, { ok: false, error: 'invalid_json' });
      return;
    }

    const payload = asRecord(parsed);
    if (!payload) {
      sendJson(res, 400, { ok: false, error: 'invalid_json_object' });
      return;
    }

    const eventIdHeader = this.cfg.eventIdHeader ?? 'x-persona-event-id';
    const eventIdField = this.cfg.eventIdField ?? 'id';
    const fromHeader = eventIdHeader ? nonEmptyString(getHeaderValue(req.headers, eventIdHeader)) : undefined;
    const rawFieldVal = eventIdField ? getFieldByPath(payload, eventIdField) : undefined;
    const fromField =
      typeof rawFieldVal === 'string' && rawFieldVal.trim().length > 0
        ? rawFieldVal.trim()
        : typeof rawFieldVal === 'number' && Number.isFinite(rawFieldVal)
          ? String(rawFieldVal)
          : undefined;
    const eventId =
      fromHeader ??
      fromField ??
      `sha256:${createHash('sha256').update(rawBody).digest('hex')}`;

    const receivedAt = (this.cfg.now ?? Date.now)();
    const safeHeaders = sanitizeHeadersForStorage(req.headers, this.cfg);

    // Persist durably in SQLite BEFORE returning HTTP 202.
    const { inserted } = this.store.persistEvent({
      eventId,
      receivedAt,
      headersJson: JSON.stringify(safeHeaders),
      payloadJson: JSON.stringify(payload),
    });

    if (!inserted) {
      sendJson(res, 202, { ok: true, accepted: true, duplicate: true, eventId });
      return;
    }

    // Respond 202 only after SQLite commit succeeded.
    sendJson(res, 202, { ok: true, accepted: true, duplicate: false, eventId });

    const env = mapWebhookPayloadToEnvelope(eventId, payload, {
      account: this.cfg.account,
      ...(this.cfg.provider !== undefined ? { provider: this.cfg.provider } : {}),
      ...(this.cfg.webhookName !== undefined ? { webhookName: this.cfg.webhookName } : {}),
      ...(this.cfg.defaultPushTarget !== undefined ? { defaultPushTarget: this.cfg.defaultPushTarget } : {}),
      sentAt: verify.timestampMs ?? receivedAt,
    });

    this.scheduleDispatch(eventId, env);
  }

  /** Start the optional HTTP listener (if `port` is set) and drain any pending persisted events. */
  async start(ctx: ChannelContext): Promise<void> {
    this.stopped = false;
    this.ctx = ctx;

    if (this.cfg.port !== undefined) {
      const host = this.cfg.host ?? '127.0.0.1';
      await this.listen(host, this.cfg.port);
      const bound = this.address();
      ctx.log('info', `persona webhook listener started on http://${bound?.host ?? host}:${bound?.port ?? this.cfg.port}${this.cfg.path ?? '/webhook'}`);
    }

    await this.drainPending(ctx);

    await new Promise<void>((resolve) => {
      if (ctx.signal.aborted) return resolve();
      ctx.signal.addEventListener('abort', () => resolve(), { once: true });
    });

    await this.stopServer();
  }

  /** Replay any persisted `'pending'` webhook events from SQLite. */
  async drainPending(ctx?: ChannelContext, opts?: { respectBackoff?: boolean }): Promise<number> {
    const emitter = ctx ? (env: InboundEnvelope) => ctx.emit(env) : this.getEmitter();
    if (!emitter || this.stopped) return 0;
    if (this.draining) {
      this.drainRequested = true;
      return 0;
    }
    this.draining = true;
    let totalCount = 0;
    try {
      do {
        this.drainRequested = false;
        const signal = ctx?.signal ?? this.ctx?.signal;
        if (this.stopped || signal?.aborted) break;
        const pending = this.store.listPending();
        const nowMs = (this.cfg.now ?? Date.now)();
        let earliestNextRetry: number | undefined;

        for (const row of pending) {
          if (this.stopped || signal?.aborted) break;
          if (opts?.respectBackoff) {
            const readyAt = this.nextAttemptAt.get(row.eventId) ?? 0;
            if (readyAt > nowMs) {
              if (earliestNextRetry === undefined || readyAt < earliestNextRetry) earliestNextRetry = readyAt;
              continue;
            }
          }
          let payload: Record<string, unknown> | undefined;
          try {
            payload = asRecord(JSON.parse(row.payloadJson));
          } catch {
            this.store.markFailed(row.eventId, 'corrupt_payload_json');
            this.clearRetryState(row.eventId);
            continue;
          }
          if (!payload) {
            this.store.markFailed(row.eventId, 'corrupt_payload_object');
            this.clearRetryState(row.eventId);
            continue;
          }
          const env = mapWebhookPayloadToEnvelope(row.eventId, payload, {
            account: this.cfg.account,
            ...(this.cfg.provider !== undefined ? { provider: this.cfg.provider } : {}),
            ...(this.cfg.webhookName !== undefined ? { webhookName: this.cfg.webhookName } : {}),
            ...(this.cfg.defaultPushTarget !== undefined ? { defaultPushTarget: this.cfg.defaultPushTarget } : {}),
            sentAt: row.receivedAt,
          });
          const outcome = await this.dispatchOne(row.eventId, env, emitter);
          if (outcome === 'emitted') {
            totalCount++;
          } else if (outcome === 'transient') {
            const retryAt = this.recordRetry(row.eventId);
            if (earliestNextRetry === undefined || retryAt < earliestNextRetry) earliestNextRetry = retryAt;
          }
        }

        if (earliestNextRetry !== undefined && !this.stopped && !signal?.aborted) {
          this.scheduleRetryTimer(Math.max(10, earliestNextRetry - (this.cfg.now ?? Date.now)()));
        }
      } while (this.drainRequested && !this.stopped && !(ctx?.signal ?? this.ctx?.signal)?.aborted);
    } finally {
      this.draining = false;
    }
    return totalCount;
  }

  /** Wait for in-flight dispatches, stop the HTTP server, and close SQLite. */
  async close(): Promise<void> {
    this.stopped = true;
    this.clearRetryTimer();
    await this.stopServer();
    if (this.inflightEmits.size > 0) {
      await Promise.allSettled([...this.inflightEmits]);
    }
    this.store.close();
  }

  private getEmitter(): ((env: InboundEnvelope) => Promise<EmitResult>) | undefined {
    if (this.ctx) return (env) => this.ctx!.emit(env);
    return this.onEmit;
  }

  private scheduleDispatch(eventId: string, env: InboundEnvelope): void {
    const emitter = this.getEmitter();
    if (!emitter || this.stopped) return;
    const p = this.dispatchOne(eventId, env, emitter)
      .then((outcome) => {
        if (outcome === 'transient' && !this.stopped && !this.ctx?.signal.aborted) {
          const retryAt = this.recordRetry(eventId);
          this.scheduleRetryTimer(Math.max(10, retryAt - (this.cfg.now ?? Date.now)()));
        }
      })
      .finally(() => {
        this.inflightEmits.delete(p);
      });
    this.inflightEmits.add(p);
  }

  private recordRetry(eventId: string): number {
    const baseDelay = this.cfg.retryBaseDelayMs ?? 250;
    const maxDelay = this.cfg.retryMaxDelayMs ?? 30_000;
    const attempts = (this.retryAttempts.get(eventId) ?? 0) + 1;
    this.retryAttempts.set(eventId, attempts);
    const delay = Math.min(maxDelay, baseDelay * 2 ** Math.max(0, attempts - 1));
    const retryAt = (this.cfg.now ?? Date.now)() + delay;
    this.nextAttemptAt.set(eventId, retryAt);
    return retryAt;
  }

  private clearRetryState(eventId: string): void {
    this.retryAttempts.delete(eventId);
    this.nextAttemptAt.delete(eventId);
  }

  private clearRetryTimer(): void {
    if (this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = undefined;
      this.retryScheduledAt = undefined;
    }
  }

  private scheduleRetryTimer(delayMs: number): void {
    if (this.stopped || this.ctx?.signal.aborted) return;
    const targetAt = (this.cfg.now ?? Date.now)() + delayMs;
    if (this.retryTimer && this.retryScheduledAt !== undefined && this.retryScheduledAt <= targetAt) {
      return;
    }
    this.clearRetryTimer();
    this.retryScheduledAt = targetAt;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = undefined;
      this.retryScheduledAt = undefined;
      if (this.stopped || this.ctx?.signal.aborted) return;
      const p = this.drainPending(undefined, { respectBackoff: true })
        .then(() => undefined)
        .finally(() => {
          this.inflightEmits.delete(p);
        });
      this.inflightEmits.add(p);
    }, delayMs);
    this.retryTimer.unref?.();
  }

  private async dispatchOne(
    eventId: string,
    env: InboundEnvelope,
    emitter: (env: InboundEnvelope) => Promise<EmitResult>,
  ): Promise<'emitted' | 'permanent' | 'transient'> {
    try {
      const result = await emitter(env);
      if (result.accepted) {
        this.store.markEmitted(eventId, (this.cfg.now ?? Date.now)());
        this.clearRetryState(eventId);
        return 'emitted';
      }
      if (result.permanent) {
        this.store.markFailed(eventId, result.error ?? 'permanently_rejected');
        this.clearRetryState(eventId);
        this.ctx?.log('error', `persona webhook event permanently rejected: ${result.error ?? 'unknown'}`, {
          eventId,
        });
        return 'permanent';
      }
      // Leave status = 'pending' and let the caller schedule a retry (IN-7).
      this.ctx?.log('warn', `persona webhook event kept pending: ${result.error ?? 'transient'}`, {
        eventId,
      });
      return 'transient';
    } catch (err) {
      this.ctx?.log('warn', `persona webhook dispatch error (kept pending): ${(err as Error).message}`, {
        eventId,
      });
      return 'transient';
    }
  }

  private async listen(host: string, port: number): Promise<void> {
    const deadline = Date.now() + 2000;
    let delay = 25;
    for (;;) {
      const server = createServer((req, res) => {
        void this.handleWebhookRequest(req, res).catch((err) => {
          this.ctx?.log('error', `persona webhook handler error: ${(err as Error).message}`);
          sendJson(res, 500, { ok: false, error: 'internal_error' });
        });
      });
      try {
        await new Promise<void>((resolve, reject) => {
          server.once('error', reject);
          server.listen(port, host, () => {
            server.off('error', reject);
            resolve();
          });
        });
        this.server = server;
        return;
      } catch (err) {
        try {
          server.close();
        } catch {
          // ignore close error
        }
        if ((err as NodeJS.ErrnoException).code === 'EADDRINUSE' && port > 0) {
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

  private async stopServer(): Promise<void> {
    this.stopped = true;
    this.clearRetryTimer();
    const server = this.server;
    this.server = undefined;
    if (server) {
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
    }
    if (this.inflightEmits.size > 0) {
      await Promise.allSettled([...this.inflightEmits]);
    }
  }
}
