import { Type, type Static } from '@sinclair/typebox';
import type { ChannelModule } from '@agents-io/protocol';
import {
  CHANNEL_ID,
  HttpWebhookAdapter,
  parseListenAddress,
  type EndpointConfig,
  type RateLimitConfig,
} from './adapter.js';
import type { SignatureFormat, SigningPayloadMode } from './verify.js';

export const RateLimitSchema = Type.Object({
  maxRequests: Type.Integer({ minimum: 1 }),
  windowMs: Type.Integer({ minimum: 1 }),
});

export const SignatureFormatSchema = Type.Union([Type.Literal('hex'), Type.Literal('base64')]);
export const SigningPayloadSchema = Type.Union([Type.Literal('timestamp.body'), Type.Literal('body')]);

export const EndpointConfigSchema = Type.Object({
  endpointId: Type.Optional(Type.String({ minLength: 1 })),
  /** Shared HMAC-SHA256 secret (use "env:NAME"). Never logged or persisted. */
  secret: Type.String({ minLength: 1, 'x-credential': true }),
  signatureHeader: Type.Optional(Type.String()),
  signaturePrefix: Type.Optional(Type.String()),
  signatureFormat: Type.Optional(SignatureFormatSchema),
  timestampHeader: Type.Optional(Type.String()),
  replayWindowSec: Type.Optional(Type.Number({ minimum: 0 })),
  signingPayload: Type.Optional(SigningPayloadSchema),
  timestampSeparator: Type.Optional(Type.String()),
  eventIdHeader: Type.Optional(Type.String()),
  eventIdField: Type.Optional(Type.String()),
  requireEventId: Type.Optional(Type.Boolean()),
  senderField: Type.Optional(Type.String()),
  eventTypeHeader: Type.Optional(Type.String()),
  eventTypeField: Type.Optional(Type.String()),
  maxBodyBytes: Type.Optional(Type.Integer({ minimum: 1 })),
  rateLimit: Type.Optional(RateLimitSchema),
});

export type EndpointConfigEntry = Static<typeof EndpointConfigSchema>;

/** An `http-webhook` config entry as written (multi-endpoint map or single-endpoint shorthand). */
export type HttpWebhookChannelEntry = {
  type: 'http-webhook';
  listen?: string;
  host?: string;
  port?: number;
  maxBodyBytes?: number;
  rateLimit?: RateLimitConfig;
  retryBaseDelayMs?: number;
  retryMaxDelayMs?: number;
  endpoints?: Record<string, EndpointConfigEntry>;
  // Optional single-endpoint shorthand keys
  endpointName?: string;
  endpointId?: string;
  secret?: string;
  signatureHeader?: string;
  signaturePrefix?: string;
  signatureFormat?: SignatureFormat;
  timestampHeader?: string;
  replayWindowSec?: number;
  signingPayload?: SigningPayloadMode;
  timestampSeparator?: string;
  eventIdHeader?: string;
  eventIdField?: string;
  requireEventId?: boolean;
  senderField?: string;
  eventTypeHeader?: string;
  eventTypeField?: string;
};

/** Resolved `http-webhook` settings passed to `create()`. */
export type HttpWebhookChannelSettings = {
  type: 'http-webhook';
  host: string;
  port: number;
  maxBodyBytes?: number;
  rateLimit?: RateLimitConfig;
  retryBaseDelayMs?: number;
  retryMaxDelayMs?: number;
  endpoints: Record<string, EndpointConfig>;
};

function resolveEndpoint(
  raw: EndpointConfigEntry,
  where: string,
  substitute: (v: unknown, where: string) => unknown,
  fail: (msg: string) => never,
): EndpointConfig {
  const secret = substitute(raw.secret, `${where}.secret`);
  if (typeof secret !== 'string' || secret.length === 0) {
    fail(`${where}.secret must resolve to a non-empty string`);
  }
  return {
    ...raw,
    secret,
  };
}

export const httpWebhookChannelModule: ChannelModule<HttpWebhookChannelEntry, HttpWebhookChannelSettings> = {
  type: CHANNEL_ID,
  ids: [CHANNEL_ID],
  entry: {
    /** Bind address as `host:port`, `[::1]:port`, `:port`, or `host` (default `127.0.0.1:0`). */
    listen: Type.Optional(Type.String()),
    host: Type.Optional(Type.String()),
    port: Type.Optional(Type.Integer({ minimum: 0, maximum: 65_535 })),
    maxBodyBytes: Type.Optional(Type.Integer({ minimum: 1 })),
    rateLimit: Type.Optional(RateLimitSchema),
    retryBaseDelayMs: Type.Optional(Type.Integer({ minimum: 1 })),
    retryMaxDelayMs: Type.Optional(Type.Integer({ minimum: 1 })),
    /** Named webhook endpoints mapped by name. */
    endpoints: Type.Optional(Type.Record(Type.String(), EndpointConfigSchema)),
    /** Single-endpoint shorthand fields (when `endpoints` is omitted). */
    endpointName: Type.Optional(Type.String({ minLength: 1 })),
    endpointId: Type.Optional(Type.String({ minLength: 1 })),
    secret: Type.Optional(Type.String({ minLength: 1, 'x-credential': true })),
    signatureHeader: Type.Optional(Type.String()),
    signaturePrefix: Type.Optional(Type.String()),
    signatureFormat: Type.Optional(SignatureFormatSchema),
    timestampHeader: Type.Optional(Type.String()),
    replayWindowSec: Type.Optional(Type.Number({ minimum: 0 })),
    signingPayload: Type.Optional(SigningPayloadSchema),
    timestampSeparator: Type.Optional(Type.String()),
    eventIdHeader: Type.Optional(Type.String()),
    eventIdField: Type.Optional(Type.String()),
    requireEventId: Type.Optional(Type.Boolean()),
    senderField: Type.Optional(Type.String()),
    eventTypeHeader: Type.Optional(Type.String()),
    eventTypeField: Type.Optional(Type.String()),
  },

  isCredential(path) {
    if (path.length === 1 && path[0] === 'secret') return true;
    if (path.length === 3 && path[0] === 'endpoints' && path[2] === 'secret') return true;
    return false;
  },

  resolve(entry, ctx) {
    let addr: { host: string; port: number };
    try {
      addr = parseListenAddress(entry.listen, entry.host, entry.port);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return ctx.fail(`${ctx.where}: ${msg}`);
    }

    const hasEndpoints = entry.endpoints !== undefined;
    const hasTopLevelSecret = entry.secret !== undefined;

    if (hasEndpoints && hasTopLevelSecret) {
      ctx.fail(`${ctx.where}: specify either endpoints or top-level secret, not both`);
    }

    const resolvedEndpoints: Record<string, EndpointConfig> = {};
    const seenExplicitIds = new Set<string>();

    if (hasEndpoints) {
      const entries = Object.entries(entry.endpoints!);
      if (entries.length === 0) {
        ctx.fail(`${ctx.where}.endpoints must define at least one webhook endpoint`);
      }
      for (const [name, ep] of entries) {
        if (!name.trim()) ctx.fail(`${ctx.where}.endpoints: endpoint name must be non-empty`);
        const resolved = resolveEndpoint(ep, `${ctx.where}.endpoints.${name}`, ctx.substitute, ctx.fail);
        if (resolved.endpointId) {
          if (seenExplicitIds.has(resolved.endpointId)) {
            ctx.fail(`${ctx.where}.endpoints.${name}: duplicate endpointId ${JSON.stringify(resolved.endpointId)}`);
          }
          seenExplicitIds.add(resolved.endpointId);
        }
        resolvedEndpoints[name] = resolved;
      }
    } else if (hasTopLevelSecret) {
      const fallbackAccount = (entry as { account?: unknown }).account;
      const name =
        entry.endpointName ?? (typeof fallbackAccount === 'string' && fallbackAccount.trim() ? fallbackAccount : 'default');
      const rawEndpoint: EndpointConfigEntry = {
        secret: entry.secret!,
        ...(entry.endpointId !== undefined ? { endpointId: entry.endpointId } : {}),
        ...(entry.signatureHeader !== undefined ? { signatureHeader: entry.signatureHeader } : {}),
        ...(entry.signaturePrefix !== undefined ? { signaturePrefix: entry.signaturePrefix } : {}),
        ...(entry.signatureFormat !== undefined ? { signatureFormat: entry.signatureFormat } : {}),
        ...(entry.timestampHeader !== undefined ? { timestampHeader: entry.timestampHeader } : {}),
        ...(entry.replayWindowSec !== undefined ? { replayWindowSec: entry.replayWindowSec } : {}),
        ...(entry.signingPayload !== undefined ? { signingPayload: entry.signingPayload } : {}),
        ...(entry.timestampSeparator !== undefined ? { timestampSeparator: entry.timestampSeparator } : {}),
        ...(entry.eventIdHeader !== undefined ? { eventIdHeader: entry.eventIdHeader } : {}),
        ...(entry.eventIdField !== undefined ? { eventIdField: entry.eventIdField } : {}),
        ...(entry.requireEventId !== undefined ? { requireEventId: entry.requireEventId } : {}),
        ...(entry.senderField !== undefined ? { senderField: entry.senderField } : {}),
        ...(entry.eventTypeHeader !== undefined ? { eventTypeHeader: entry.eventTypeHeader } : {}),
        ...(entry.eventTypeField !== undefined ? { eventTypeField: entry.eventTypeField } : {}),
      };
      resolvedEndpoints[name] = resolveEndpoint(rawEndpoint, ctx.where, ctx.substitute, ctx.fail);
    } else {
      ctx.fail(`${ctx.where}: configure at least one endpoint in endpoints or provide a top-level secret`);
    }

    return {
      type: CHANNEL_ID,
      host: addr.host,
      port: addr.port,
      ...(entry.maxBodyBytes !== undefined ? { maxBodyBytes: entry.maxBodyBytes } : {}),
      ...(entry.rateLimit !== undefined ? { rateLimit: entry.rateLimit } : {}),
      ...(entry.retryBaseDelayMs !== undefined ? { retryBaseDelayMs: entry.retryBaseDelayMs } : {}),
      ...(entry.retryMaxDelayMs !== undefined ? { retryMaxDelayMs: entry.retryMaxDelayMs } : {}),
      endpoints: resolvedEndpoints,
    };
  },

  validateAll(entries, ctx) {
    const accounts = new Map<string, number>();
    const binds = new Map<string, number>();

    for (const item of entries) {
      const priorAcc = accounts.get(item.resolved.account);
      if (priorAcc !== undefined) {
        ctx.fail(
          `http-webhook channels[${priorAcc}] and channels[${item.index}] share account ${JSON.stringify(item.resolved.account)}; accounts must differ`,
        );
      }
      accounts.set(item.resolved.account, item.index);

      if (item.resolved.port > 0) {
        const bindKey = `${item.resolved.host}:${item.resolved.port}`;
        const priorBind = binds.get(bindKey);
        if (priorBind !== undefined) {
          ctx.fail(
            `http-webhook channels[${priorBind}] and channels[${item.index}] bind to the same address ${JSON.stringify(bindKey)}`,
          );
        }
        binds.set(bindKey, item.index);
      }
    }
  },

  create(entry, init) {
    const adapter = new HttpWebhookAdapter(
      {
        host: entry.host,
        port: entry.port,
        ...(entry.maxBodyBytes !== undefined ? { maxBodyBytes: entry.maxBodyBytes } : {}),
        ...(entry.rateLimit !== undefined ? { rateLimit: entry.rateLimit } : {}),
        ...(entry.retryBaseDelayMs !== undefined ? { retryBaseDelayMs: entry.retryBaseDelayMs } : {}),
        ...(entry.retryMaxDelayMs !== undefined ? { retryMaxDelayMs: entry.retryMaxDelayMs } : {}),
        endpoints: entry.endpoints,
      },
      {
        account: entry.account,
        stateDir: init.stateDir,
        onState: init.onState,
      },
    );
    return { adapter, close: () => adapter.close() };
  },
};
