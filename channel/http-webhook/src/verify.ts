import { createHmac, timingSafeEqual } from 'node:crypto';

export type SignatureFormat = 'hex' | 'base64';
export type SigningPayloadMode = 'timestamp.body' | 'body';

export interface WebhookVerifyOptions {
  /** Shared HMAC-SHA256 secret. Never logged or persisted. */
  secret: string;
  /** Header carrying the signature (case-insensitive). Default: 'x-webhook-signature-256'. */
  signatureHeader?: string;
  /** Required prefix before the digest (e.g. 'sha256=' or ''). Default: 'sha256='. */
  signaturePrefix?: string;
  /** Encoding of the digest. Default: 'hex'. */
  signatureFormat?: SignatureFormat;
  /**
   * Header carrying the request timestamp (case-insensitive).
   * Supports Unix seconds, Unix milliseconds, or ISO-8601 strings.
   * Default: 'x-webhook-timestamp'. Set to '' (with signingPayload: 'body') to disable timestamp checks.
   */
  timestampHeader?: string;
  /** Allowed clock skew / replay window in seconds (+/-). Default: 300. */
  replayWindowSec?: number;
  /** What bytes are signed: 'timestamp.body' (default) or 'body'. */
  signingPayload?: SigningPayloadMode;
  /** Separator between timestamp and body when signingPayload is 'timestamp.body'. Default: '.'. */
  timestampSeparator?: string;
  /** Clock source returning Unix ms (defaults to Date.now). */
  now?: () => number;
}

export type VerifyFailureReason =
  | 'missing_secret'
  | 'missing_signature'
  | 'invalid_signature_prefix'
  | 'invalid_signature_encoding'
  | 'invalid_signature'
  | 'missing_timestamp'
  | 'invalid_timestamp'
  | 'timestamp_expired'
  | 'timestamp_in_future';

export type VerifyResult =
  | { ok: true; timestampMs?: number }
  | { ok: false; reason: VerifyFailureReason; message: string };

export type HeaderMap = Readonly<Record<string, string | readonly string[] | undefined>>;

export const DEFAULT_SIGNATURE_HEADER = 'x-webhook-signature-256';
export const DEFAULT_SIGNATURE_PREFIX = 'sha256=';
export const DEFAULT_SIGNATURE_FORMAT: SignatureFormat = 'hex';
export const DEFAULT_TIMESTAMP_HEADER = 'x-webhook-timestamp';
export const DEFAULT_REPLAY_WINDOW_SEC = 300;
export const DEFAULT_SIGNING_PAYLOAD: SigningPayloadMode = 'timestamp.body';
export const DEFAULT_TIMESTAMP_SEPARATOR = '.';

const NUMERIC_RE = /^\d+(?:\.\d+)?$/;
const ISO8601_RE = /^\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?$/;
const HEX_RE = /^[0-9a-fA-F]+$/;
const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

/** Read a single header value case-insensitively. */
export function getHeader(headers: HeaderMap, name: string): string | undefined {
  const lower = name.toLowerCase();
  let val = headers[lower];
  if (val === undefined) {
    for (const [k, v] of Object.entries(headers)) {
      if (k.toLowerCase() === lower) {
        val = v;
        break;
      }
    }
  }
  if (Array.isArray(val)) return val[0];
  return typeof val === 'string' ? val : undefined;
}

/**
 * Parse a webhook timestamp header value into Unix milliseconds.
 * Accepts Unix seconds, Unix milliseconds, or ISO-8601 timestamps.
 */
export function parseWebhookTimestamp(raw: string): number | undefined {
  const trimmed = raw.trim();
  if (!trimmed) return undefined;

  if (NUMERIC_RE.test(trimmed)) {
    const n = Number(trimmed);
    if (!Number.isFinite(n) || n <= 0) return undefined;
    // Values >= 1e11 are treated as Unix milliseconds (>= 1973-03-03 in ms, vs year 5138 in seconds).
    return n >= 1e11 ? Math.round(n) : Math.round(n * 1000);
  }

  if (ISO8601_RE.test(trimmed)) {
    const ms = Date.parse(trimmed);
    if (Number.isFinite(ms)) return ms;
  }

  return undefined;
}

function toBuffer(rawBody: Buffer | Uint8Array | string): Buffer {
  if (Buffer.isBuffer(rawBody)) return rawBody;
  if (typeof rawBody === 'string') return Buffer.from(rawBody, 'utf8');
  return Buffer.from(rawBody.buffer, rawBody.byteOffset, rawBody.byteLength);
}

function decodeSignature(encoded: string, format: SignatureFormat): Buffer | undefined {
  if (!encoded) return undefined;
  if (format === 'hex') {
    if (encoded.length % 2 !== 0 || !HEX_RE.test(encoded)) return undefined;
    return Buffer.from(encoded, 'hex');
  }
  if (!BASE64_RE.test(encoded)) return undefined;
  return Buffer.from(encoded, 'base64');
}

function buildSigningBytes(
  rawBody: Buffer,
  mode: SigningPayloadMode,
  rawTimestamp: string | undefined,
  separator: string,
): Buffer {
  if (mode === 'body') return rawBody;
  const prefix = Buffer.from(`${rawTimestamp ?? ''}${separator}`, 'utf8');
  return Buffer.concat([prefix, rawBody]);
}

/**
 * Compute an HMAC-SHA256 webhook signature matching the given verifier configuration.
 * Does not mutate or log the secret.
 */
export function computeWebhookSignature(
  rawBody: Buffer | Uint8Array | string,
  opts: Pick<
    WebhookVerifyOptions,
    'secret' | 'signaturePrefix' | 'signatureFormat' | 'signingPayload' | 'timestampSeparator'
  > & { timestamp?: string | number },
): string {
  const prefix = opts.signaturePrefix ?? DEFAULT_SIGNATURE_PREFIX;
  const format = opts.signatureFormat ?? DEFAULT_SIGNATURE_FORMAT;
  const mode = opts.signingPayload ?? DEFAULT_SIGNING_PAYLOAD;
  const separator = opts.timestampSeparator ?? DEFAULT_TIMESTAMP_SEPARATOR;
  const tsStr = opts.timestamp !== undefined ? String(opts.timestamp) : undefined;
  const bytes = buildSigningBytes(toBuffer(rawBody), mode, tsStr, separator);
  const digest = createHmac('sha256', opts.secret).update(bytes).digest(format);
  return `${prefix}${digest}`;
}

/**
 * Verify an inbound HTTP webhook's HMAC-SHA256 signature and timestamp replay window
 * using constant-time comparison (`crypto.timingSafeEqual`).
 */
export function verifyWebhookSignature(
  rawBody: Buffer | Uint8Array | string,
  headers: HeaderMap,
  opts: WebhookVerifyOptions,
): VerifyResult {
  if (!opts.secret) {
    return { ok: false, reason: 'missing_secret', message: 'webhook verification secret is not configured' };
  }

  const signatureHeader = opts.signatureHeader ?? DEFAULT_SIGNATURE_HEADER;
  const signaturePrefix = opts.signaturePrefix ?? DEFAULT_SIGNATURE_PREFIX;
  const signatureFormat = opts.signatureFormat ?? DEFAULT_SIGNATURE_FORMAT;
  const timestampHeader = opts.timestampHeader ?? DEFAULT_TIMESTAMP_HEADER;
  const replayWindowSec = opts.replayWindowSec ?? DEFAULT_REPLAY_WINDOW_SEC;
  const signingPayload = opts.signingPayload ?? DEFAULT_SIGNING_PAYLOAD;
  const timestampSeparator = opts.timestampSeparator ?? DEFAULT_TIMESTAMP_SEPARATOR;
  const nowMs = (opts.now ?? Date.now)();

  // Timestamp & replay window check
  let rawTimestamp: string | undefined;
  let timestampMs: number | undefined;
  const needsTimestamp = signingPayload === 'timestamp.body' || timestampHeader.length > 0;
  if (needsTimestamp) {
    if (!timestampHeader) {
      return { ok: false, reason: 'missing_timestamp', message: 'timestamp header is required for timestamp.body signing' };
    }
    rawTimestamp = getHeader(headers, timestampHeader)?.trim();
    if (!rawTimestamp) {
      return { ok: false, reason: 'missing_timestamp', message: `missing required timestamp header ${timestampHeader}` };
    }
    timestampMs = parseWebhookTimestamp(rawTimestamp);
    if (timestampMs === undefined) {
      return { ok: false, reason: 'invalid_timestamp', message: `invalid timestamp header ${timestampHeader}` };
    }
    const windowMs = replayWindowSec * 1000;
    const delta = nowMs - timestampMs;
    if (delta > windowMs) {
      return { ok: false, reason: 'timestamp_expired', message: 'webhook timestamp is outside the replay window (expired)' };
    }
    if (delta < -windowMs) {
      return { ok: false, reason: 'timestamp_in_future', message: 'webhook timestamp is outside the replay window (future)' };
    }
  }

  // Signature header check
  const rawSig = getHeader(headers, signatureHeader)?.trim();
  if (!rawSig) {
    return { ok: false, reason: 'missing_signature', message: `missing required signature header ${signatureHeader}` };
  }

  let encodedSig: string;
  if (signaturePrefix.length > 0) {
    if (!rawSig.startsWith(signaturePrefix)) {
      return {
        ok: false,
        reason: 'invalid_signature_prefix',
        message: `signature header ${signatureHeader} missing expected prefix`,
      };
    }
    encodedSig = rawSig.slice(signaturePrefix.length);
  } else {
    encodedSig = rawSig;
  }

  const providedDigest = decodeSignature(encodedSig, signatureFormat);
  if (!providedDigest) {
    return {
      ok: false,
      reason: 'invalid_signature_encoding',
      message: `signature header ${signatureHeader} is not valid ${signatureFormat}`,
    };
  }

  const signingBytes = buildSigningBytes(toBuffer(rawBody), signingPayload, rawTimestamp, timestampSeparator);
  const expectedDigest = createHmac('sha256', opts.secret).update(signingBytes).digest();

  if (providedDigest.length !== expectedDigest.length || !timingSafeEqual(providedDigest, expectedDigest)) {
    return { ok: false, reason: 'invalid_signature', message: 'webhook HMAC signature verification failed' };
  }

  return timestampMs !== undefined ? { ok: true, timestampMs } : { ok: true };
}

/**
 * Reusable HMAC-SHA256 webhook verifier. Holds the secret in a private field
 * so inspection or serialization never leaks credentials.
 */
export class WebhookVerifier {
  readonly #secret: string;
  readonly signatureHeader: string;
  readonly signaturePrefix: string;
  readonly signatureFormat: SignatureFormat;
  readonly timestampHeader: string;
  readonly replayWindowSec: number;
  readonly signingPayload: SigningPayloadMode;
  readonly timestampSeparator: string;
  readonly #now: () => number;

  constructor(opts: WebhookVerifyOptions) {
    this.#secret = opts.secret;
    this.signatureHeader = opts.signatureHeader ?? DEFAULT_SIGNATURE_HEADER;
    this.signaturePrefix = opts.signaturePrefix ?? DEFAULT_SIGNATURE_PREFIX;
    this.signatureFormat = opts.signatureFormat ?? DEFAULT_SIGNATURE_FORMAT;
    this.timestampHeader = opts.timestampHeader ?? DEFAULT_TIMESTAMP_HEADER;
    this.replayWindowSec = opts.replayWindowSec ?? DEFAULT_REPLAY_WINDOW_SEC;
    this.signingPayload = opts.signingPayload ?? DEFAULT_SIGNING_PAYLOAD;
    this.timestampSeparator = opts.timestampSeparator ?? DEFAULT_TIMESTAMP_SEPARATOR;
    this.#now = opts.now ?? Date.now;
  }

  verify(rawBody: Buffer | Uint8Array | string, headers: HeaderMap, nowMs?: number): VerifyResult {
    return verifyWebhookSignature(rawBody, headers, {
      secret: this.#secret,
      signatureHeader: this.signatureHeader,
      signaturePrefix: this.signaturePrefix,
      signatureFormat: this.signatureFormat,
      timestampHeader: this.timestampHeader,
      replayWindowSec: this.replayWindowSec,
      signingPayload: this.signingPayload,
      timestampSeparator: this.timestampSeparator,
      now: nowMs !== undefined ? () => nowMs : this.#now,
    });
  }

  /** Sign a payload using this verifier's settings, returning the signature and headers. */
  sign(
    rawBody: Buffer | Uint8Array | string,
    timestamp?: string | number,
  ): { signature: string; headers: Record<string, string> } {
    const ts =
      timestamp !== undefined
        ? String(timestamp)
        : this.timestampHeader
          ? String(Math.floor(this.#now() / 1000))
          : undefined;
    const signature = computeWebhookSignature(rawBody, {
      secret: this.#secret,
      signaturePrefix: this.signaturePrefix,
      signatureFormat: this.signatureFormat,
      signingPayload: this.signingPayload,
      timestampSeparator: this.timestampSeparator,
      ...(ts !== undefined ? { timestamp: ts } : {}),
    });
    const headers: Record<string, string> = {
      [this.signatureHeader]: signature,
    };
    if (this.timestampHeader && ts !== undefined) {
      headers[this.timestampHeader] = ts;
    }
    return { signature, headers };
  }
}
