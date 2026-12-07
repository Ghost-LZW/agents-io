import { Type, type Static } from '@sinclair/typebox';
import type { ChannelModule } from '@agents-io/protocol';
import { PersonaChannelAdapter, type PersonaChannelConfig } from './adapter.js';
import { PERSONA_CHANNEL_ID } from './events.js';

const WebhookEntrySchema = Type.Object(
  {
    enabled: Type.Optional(Type.Boolean()),
    host: Type.Optional(Type.String({ minLength: 1 })),
    port: Type.Optional(Type.Integer({ minimum: 0, maximum: 65535 })),
    path: Type.Optional(Type.String({ minLength: 1 })),
    /** Optional per-webhook HMAC-SHA256 secret (use "env:NAME"). */
    secret: Type.Optional(Type.String({ minLength: 1, 'x-credential': true })),
    signatureHeader: Type.Optional(Type.String({ minLength: 1 })),
    signaturePrefix: Type.Optional(Type.String()),
    signatureFormat: Type.Optional(Type.Union([Type.Literal('hex'), Type.Literal('base64')])),
    timestampHeader: Type.Optional(Type.String()),
    signingPayload: Type.Optional(
      Type.Union([
        Type.Literal('timestamp.body'),
        Type.Literal('timestamp:body'),
        Type.Literal('body'),
      ]),
    ),
    replayWindowSec: Type.Optional(Type.Number({ minimum: 0 })),
    eventIdHeader: Type.Optional(Type.String()),
    eventIdField: Type.Optional(Type.String()),
    maxBodyBytes: Type.Optional(Type.Integer({ minimum: 1 })),
    provider: Type.Optional(Type.String({ minLength: 1 })),
    webhookName: Type.Optional(Type.String({ minLength: 1 })),
  },
  { additionalProperties: false },
);

export const personaEntrySchema = {
  hubUrl: Type.String({ minLength: 1 }),
  /** Persona Hub API token (use "env:NAME"). */
  token: Type.String({ minLength: 1, 'x-credential': true }),
  manager: Type.Optional(Type.String({ minLength: 1 })),
  wsPath: Type.Optional(Type.String({ minLength: 1 })),
  wsAuthMode: Type.Optional(
    Type.Union([Type.Literal('header'), Type.Literal('query'), Type.Literal('both')]),
  ),
  wsEnabled: Type.Optional(Type.Boolean()),
  pollEnabled: Type.Optional(Type.Boolean()),
  pollPath: Type.Optional(Type.String({ minLength: 1 })),
  pollIntervalMs: Type.Optional(Type.Number({ minimum: 50 })),
  reconnectBaseMs: Type.Optional(Type.Number({ minimum: 50 })),
  reconnectMaxMs: Type.Optional(Type.Number({ minimum: 100 })),
  httpTimeoutMs: Type.Optional(Type.Number({ minimum: 100 })),
  events: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
  defaultPushTarget: Type.Optional(Type.String({ minLength: 1 })),
  pushEndpoint: Type.Optional(Type.String({ minLength: 1 })),
  cardEndpoint: Type.Optional(Type.String({ minLength: 1 })),
  assistantEventEndpoint: Type.Optional(Type.String({ minLength: 1 })),
  /** Shared HMAC-SHA256 webhook verification secret (use "env:NAME"). */
  webhookSecret: Type.Optional(Type.String({ minLength: 1, 'x-credential': true })),
  webhook: Type.Optional(WebhookEntrySchema),
  stateDir: Type.Optional(Type.String({ minLength: 1 })),
  dedupWindowMs: Type.Optional(Type.Number({ minimum: 1000 })),
  dedupMaxEntries: Type.Optional(Type.Integer({ minimum: 1 })),
  /** Opt-in cross-restart outbound deduplication window (ms); default 0 (omitted). */
  outboundDedupWindowMs: Type.Optional(Type.Number({ minimum: 0 })),
} as const;

const PersonaEntryObject = Type.Object(personaEntrySchema);
type PersonaEntryFields = Static<typeof PersonaEntryObject>;

/** A `persona` channel config entry as written. */
export type PersonaChannelEntry = { type: 'persona' } & PersonaEntryFields;

/** A resolved `persona` channel entry with secrets substituted and paths expanded. */
export type PersonaChannelSettings = PersonaChannelEntry;

const TOP_LEVEL_CREDENTIALS = new Set(['token', 'webhookSecret']);
const WEBHOOK_CREDENTIALS = new Set(['secret', 'webhookSecret']);

function requireNonEmptyString(
  raw: unknown,
  msg: string,
  fail: (m: string) => never,
): string {
  if (typeof raw !== 'string' || raw.trim().length === 0) {
    return fail(msg);
  }
  return raw;
}

function validateHubUrl(raw: unknown, where: string, fail: (msg: string) => never): string {
  const urlStr = requireNonEmptyString(raw, `${where}.hubUrl must be a non-empty http(s) URL`, fail);
  let parsed: URL;
  try {
    parsed = new URL(urlStr);
  } catch {
    return fail(`${where}.hubUrl must be a valid http(s) URL`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return fail(`${where}.hubUrl must use http: or https:`);
  }
  return urlStr.replace(/\/+$/, '');
}

/**
 * The Persona channel module (`{ "type": "persona", ... }`):
 * connects Hub event streams, signed webhooks, and forwarded messages into agents-io,
 * and delivers replies back to Persona push notifications, sessions, or assistant events.
 */
export const personaChannelModule: ChannelModule<PersonaChannelEntry, PersonaChannelSettings> = {
  type: PERSONA_CHANNEL_ID,
  ids: [PERSONA_CHANNEL_ID],
  entry: personaEntrySchema,

  isCredential(path) {
    if (path.length === 1 && TOP_LEVEL_CREDENTIALS.has(path[0]!)) return true;
    if (path.length === 2 && path[0] === 'webhook' && WEBHOOK_CREDENTIALS.has(path[1]!)) {
      return true;
    }
    return false;
  },

  resolve(entry, ctx) {
    const hubUrlRaw = ctx.substitute(entry.hubUrl, `${ctx.where}.hubUrl`);
    const hubUrl = validateHubUrl(hubUrlRaw, ctx.where, ctx.fail);

    const token = requireNonEmptyString(
      ctx.substitute(entry.token, `${ctx.where}.token`),
      `${ctx.where}.token must resolve to a non-empty string`,
      ctx.fail,
    );

    let webhookSecret: string | undefined;
    if (entry.webhookSecret !== undefined) {
      webhookSecret = requireNonEmptyString(
        ctx.substitute(entry.webhookSecret, `${ctx.where}.webhookSecret`),
        `${ctx.where}.webhookSecret must resolve to a non-empty string`,
        ctx.fail,
      );
    }

    let webhook = entry.webhook;
    if (webhook !== undefined) {
      let nestedSecret: string | undefined;
      if (webhook.secret !== undefined) {
        nestedSecret = requireNonEmptyString(
          ctx.substitute(webhook.secret, `${ctx.where}.webhook.secret`),
          `${ctx.where}.webhook.secret must resolve to a non-empty string`,
          ctx.fail,
        );
      }
      webhook = {
        ...webhook,
        ...(nestedSecret !== undefined ? { secret: nestedSecret } : {}),
      };

      const needsSecret =
        webhook.enabled !== false && (webhook.enabled === true || webhook.port !== undefined);
      if (needsSecret && !webhookSecret && !webhook.secret) {
        return ctx.fail(
          `${ctx.where}.webhook requires webhookSecret (or webhook.secret) when webhook ingress is enabled`,
        );
      }
    }

    const stateDir = entry.stateDir !== undefined ? ctx.path(entry.stateDir) : undefined;

    return {
      ...entry,
      hubUrl,
      token,
      ...(webhookSecret !== undefined ? { webhookSecret } : {}),
      ...(webhook !== undefined ? { webhook } : {}),
      ...(stateDir !== undefined ? { stateDir } : {}),
    };
  },

  create(entry, init) {
    const config: PersonaChannelConfig = {
      ...entry,
      account: entry.account,
      stateDir: entry.stateDir ?? init.stateDir,
    };
    const adapter = new PersonaChannelAdapter(config, {
      onState: init.onState,
    });
    return {
      adapter,
      close: () => adapter.close(),
    };
  },
};
