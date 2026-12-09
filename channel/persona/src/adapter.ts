import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  parseInputSource,
  type ChannelAdapter,
  type ChannelCaps,
  type ChannelContext,
  type EmitResult,
  type RenderedMessage,
  type ReplyRoute,
  type SendOp,
  type SendResult,
} from '@agents-io/protocol';
import {
  PersonaEgress,
  PersonaUnsupportedError,
  type PersonaEgressConfig,
} from './egress.js';
import {
  EventDedupWindow,
  HubEventStream,
  PERSONA_CHANNEL_ID,
  type HubEventsConfig,
  type WsAuthMode,
} from './events.js';
import {
  defaultForwardedMessageParser,
  type ForwardedMessageParser,
} from './forward.js';
import {
  PersonaWebhookReceiver,
  type WebhookConfig,
} from './webhook.js';

export type PersonaWebhookOptions = Omit<
  WebhookConfig,
  'account' | 'secret' | 'stateDir' | 'defaultPushTarget' | 'now'
> & {
  enabled?: boolean;
  secret?: string;
};

export interface PersonaChannelConfig {
  account: string;
  hubUrl: string;
  /** Persona Hub API bearer token. Never logged or persisted. */
  token: string;
  manager?: string;
  wsPath?: string;
  wsAuthMode?: WsAuthMode;
  wsEnabled?: boolean;
  pollEnabled?: boolean;
  pollPath?: string;
  pollIntervalMs?: number;
  reconnectBaseMs?: number;
  reconnectMaxMs?: number;
  httpTimeoutMs?: number;
  events?: readonly string[];
  defaultPushTarget?: string;
  pushEndpoint?: string;
  cardEndpoint?: string;
  assistantEventEndpoint?: string;
  /** Shared HMAC-SHA256 webhook secret. Never logged or persisted. */
  webhookSecret?: string;
  webhook?: PersonaWebhookOptions;
  stateDir?: string;
  dedupWindowMs?: number;
  dedupMaxEntries?: number;
  emitRetryBaseMs?: number;
  emitRetryMaxAttempts?: number;
  /**
   * Opt-in cross-restart outbound deduplication window in ms (default 0: disabled).
   * Enable only when the backing hub is verified to enforce idempotency on `client_msg_id`
   * and `X-Persona-Op-Id` across all configured outbound endpoints.
   */
  outboundDedupWindowMs?: number;
}

export interface PersonaAdapterDeps {
  fetchFn?: typeof fetch;
  forwardedParser?: ForwardedMessageParser;
  onState?: (s: { connected: boolean; error?: string }) => void;
  now?: () => number;
}

/**
 * Persona `ChannelAdapter` uniting:
 * - Ingress 1: Hub WS event stream + HTTP polling fallback (`src/events.ts`)
 * - Ingress 2: Signed HMAC-SHA256 webhooks with persist-before-202 SQLite store (`src/webhook.ts`)
 * - Ingress 3: Pluggable forwarded channel messages (`src/forward.ts`)
 * - Egress: Hub session messages, user push notifications/cards, and assistant events (`src/egress.ts`)
 */
export class PersonaChannelAdapter implements ChannelAdapter {
  readonly id = PERSONA_CHANNEL_ID;
  readonly events: HubEventStream;
  readonly webhook: PersonaWebhookReceiver | undefined;
  readonly egress: PersonaEgress;

  private readonly forwardedParser: ForwardedMessageParser;
  private readonly forwardDedup: EventDedupWindow;
  private ctx: ChannelContext | undefined;

  constructor(
    private readonly cfg: PersonaChannelConfig,
    deps: PersonaAdapterDeps = {},
  ) {
    this.forwardedParser = deps.forwardedParser ?? defaultForwardedMessageParser;
    this.forwardDedup = new EventDedupWindow(
      cfg.dedupWindowMs ?? 600_000,
      cfg.dedupMaxEntries ?? 10_000,
      deps.now,
    );

    const eventsCfg: HubEventsConfig = {
      hubUrl: cfg.hubUrl,
      token: cfg.token,
      account: cfg.account,
      ...(cfg.manager !== undefined ? { manager: cfg.manager } : {}),
      ...(cfg.wsPath !== undefined ? { wsPath: cfg.wsPath } : {}),
      ...(cfg.wsAuthMode !== undefined ? { wsAuthMode: cfg.wsAuthMode } : {}),
      ...(cfg.wsEnabled !== undefined ? { wsEnabled: cfg.wsEnabled } : {}),
      ...(cfg.pollEnabled !== undefined ? { pollEnabled: cfg.pollEnabled } : {}),
      ...(cfg.pollPath !== undefined ? { pollPath: cfg.pollPath } : {}),
      ...(cfg.pollIntervalMs !== undefined ? { pollIntervalMs: cfg.pollIntervalMs } : {}),
      ...(cfg.reconnectBaseMs !== undefined ? { reconnectBaseMs: cfg.reconnectBaseMs } : {}),
      ...(cfg.reconnectMaxMs !== undefined ? { reconnectMaxMs: cfg.reconnectMaxMs } : {}),
      ...(cfg.httpTimeoutMs !== undefined ? { httpTimeoutMs: cfg.httpTimeoutMs } : {}),
      ...(cfg.events !== undefined ? { events: cfg.events } : {}),
      ...(cfg.defaultPushTarget !== undefined ? { defaultPushTarget: cfg.defaultPushTarget } : {}),
      ...(cfg.dedupWindowMs !== undefined ? { dedupWindowMs: cfg.dedupWindowMs } : {}),
      ...(cfg.dedupMaxEntries !== undefined ? { dedupMaxEntries: cfg.dedupMaxEntries } : {}),
      ...(cfg.emitRetryBaseMs !== undefined ? { emitRetryBaseMs: cfg.emitRetryBaseMs } : {}),
      ...(cfg.emitRetryMaxAttempts !== undefined ? { emitRetryMaxAttempts: cfg.emitRetryMaxAttempts } : {}),
      ...(deps.fetchFn !== undefined ? { fetchFn: deps.fetchFn } : {}),
      ...(deps.onState !== undefined ? { onState: deps.onState } : {}),
    };
    this.events = new HubEventStream(eventsCfg);

    const webhookEnabled = cfg.webhook?.enabled ?? true;
    const webhookSecret = cfg.webhookSecret ?? cfg.webhook?.secret;
    if (webhookEnabled && webhookSecret) {
      const wh = cfg.webhook;
      const whCfg: WebhookConfig = {
        account: cfg.account,
        secret: webhookSecret,
        ...(cfg.stateDir !== undefined ? { stateDir: cfg.stateDir } : {}),
        ...(wh?.host !== undefined ? { host: wh.host } : {}),
        ...(wh?.port !== undefined ? { port: wh.port } : {}),
        ...(wh?.path !== undefined ? { path: wh.path } : {}),
        ...(wh?.signatureHeader !== undefined ? { signatureHeader: wh.signatureHeader } : {}),
        ...(wh?.signaturePrefix !== undefined ? { signaturePrefix: wh.signaturePrefix } : {}),
        ...(wh?.signatureFormat !== undefined ? { signatureFormat: wh.signatureFormat } : {}),
        ...(wh?.timestampHeader !== undefined ? { timestampHeader: wh.timestampHeader } : {}),
        ...(wh?.signingPayload !== undefined ? { signingPayload: wh.signingPayload } : {}),
        ...(wh?.replayWindowSec !== undefined ? { replayWindowSec: wh.replayWindowSec } : {}),
        ...(wh?.eventIdHeader !== undefined ? { eventIdHeader: wh.eventIdHeader } : {}),
        ...(wh?.eventIdField !== undefined ? { eventIdField: wh.eventIdField } : {}),
        ...(wh?.maxBodyBytes !== undefined ? { maxBodyBytes: wh.maxBodyBytes } : {}),
        ...(wh?.provider !== undefined ? { provider: wh.provider } : {}),
        ...(wh?.webhookName !== undefined ? { webhookName: wh.webhookName } : {}),
        ...(wh?.retryBaseDelayMs !== undefined ? { retryBaseDelayMs: wh.retryBaseDelayMs } : {}),
        ...(wh?.retryMaxDelayMs !== undefined ? { retryMaxDelayMs: wh.retryMaxDelayMs } : {}),
        ...(cfg.defaultPushTarget !== undefined ? { defaultPushTarget: cfg.defaultPushTarget } : {}),
        ...(deps.now !== undefined ? { now: deps.now } : {}),
      };
      this.webhook = new PersonaWebhookReceiver(whCfg);
    }

    const egressCfg: PersonaEgressConfig = {
      hubUrl: cfg.hubUrl,
      token: cfg.token,
      ...(cfg.pushEndpoint !== undefined ? { pushEndpoint: cfg.pushEndpoint } : {}),
      ...(cfg.cardEndpoint !== undefined ? { cardEndpoint: cfg.cardEndpoint } : {}),
      ...(cfg.assistantEventEndpoint !== undefined
        ? { assistantEventEndpoint: cfg.assistantEventEndpoint }
        : {}),
      ...(cfg.httpTimeoutMs !== undefined ? { httpTimeoutMs: cfg.httpTimeoutMs } : {}),
      ...(deps.fetchFn !== undefined ? { fetchFn: deps.fetchFn } : {}),
    };
    this.egress = new PersonaEgress(egressCfg);
  }

  caps(_account: string): ChannelCaps {
    const hasCards = Boolean(this.cfg.cardEndpoint);
    const dedupWindowMs = this.cfg.outboundDedupWindowMs ?? 0;
    return {
      text: { maxChars: 32_000, markdown: 'full' },
      edit: hasCards,
      buttons: hasCards,
      media: { in: [], out: [] },
      voiceOut: 'none',
      threads: true,
      approvals: hasCards ? 'buttons' : 'none',
      defaultTier: 'final',
      evidence: ['platform_signed', 'device_only', 'none'],
      declaresSender: false,
      ...(dedupWindowMs > 0 ? { outboundDedup: { windowMs: dedupWindowMs } } : {}),
    };
  }

  /** Run Hub event stream and optional webhook listener until `ctx.signal` aborts. */
  async start(ctx: ChannelContext): Promise<void> {
    this.ctx = ctx;
    this.webhook?.attachContext(ctx);

    const tasks: Array<Promise<void>> = [this.events.start(ctx)];
    if (this.webhook) {
      tasks.push(this.webhook.start(ctx));
    }
    await Promise.all(tasks);
  }

  /** Return bound address of the built-in webhook HTTP server, if active. */
  webhookAddress(): { host: string; port: number } | null {
    return this.webhook?.address() ?? null;
  }

  /** Pluggable HTTP handler for Ingress 2 signed webhooks. */
  async handleWebhookRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    if (!this.webhook) {
      if (!res.writableEnded) {
        const body = JSON.stringify({ ok: false, error: 'webhook_not_configured' });
        res.statusCode = 503;
        res.setHeader('Content-Type', 'application/json');
        res.setHeader('Content-Length', Buffer.byteLength(body));
        res.end(body);
      }
      return;
    }
    if (this.ctx) {
      this.webhook.attachContext(this.ctx);
    }
    await this.webhook.handleWebhookRequest(req, res);
  }

  /**
   * Pluggable hook for Ingress 3 forwarded channel messages.
   * Parses via `ForwardedMessageParser`, enforces typed `source` via `parseInputSource`
   * (unrecognized kinds always fall back to `'unknown'`), deduplicates, and emits.
   */
  async handleForwardedMessage(raw: unknown): Promise<EmitResult> {
    const parsed = this.forwardedParser.parse(raw, {
      account: this.cfg.account,
      ...(this.cfg.manager !== undefined ? { defaultManager: this.cfg.manager } : {}),
      ...(this.cfg.defaultPushTarget !== undefined
        ? { defaultPushTarget: this.cfg.defaultPushTarget }
        : {}),
    });
    if (!parsed) {
      return { accepted: false, permanent: true, error: 'ignored_forwarded_message' };
    }

    // Defense-in-depth: always enforce channel, account, and validated typed source.
    const env = {
      ...parsed,
      channel: PERSONA_CHANNEL_ID,
      account: this.cfg.account,
      source: parseInputSource(parsed.source),
    };

    const dedupKeys = [env.id];
    if (!this.forwardDedup.beginInflight(dedupKeys)) {
      return { accepted: true, inputId: env.id };
    }

    if (!this.ctx) {
      this.forwardDedup.releaseInflight(dedupKeys);
      return { accepted: false, error: 'adapter_not_started' };
    }

    try {
      const result = await this.ctx.emit(env);
      if (result.accepted || result.permanent) {
        this.forwardDedup.commit(dedupKeys);
      } else {
        this.forwardDedup.releaseInflight(dedupKeys);
      }
      return result;
    } catch (err) {
      this.forwardDedup.releaseInflight(dedupKeys);
      return { accepted: false, error: (err as Error).message };
    }
  }

  send(route: ReplyRoute, msg: RenderedMessage, op: SendOp): Promise<SendResult> {
    return this.egress.send(route, msg, op);
  }

  async edit(
    route: ReplyRoute,
    providerMessageId: string,
    msg: RenderedMessage,
    op: SendOp & { sequence: number },
  ): Promise<void> {
    const res = await this.egress.edit(route, providerMessageId, msg, op);
    if (!res.supported) {
      throw new PersonaUnsupportedError(res.reason);
    }
  }

  async finalize(
    route: ReplyRoute,
    providerMessageId: string,
    msg: RenderedMessage,
  ): Promise<void> {
    const res = await this.egress.finalize(route, providerMessageId, msg);
    if (!res.supported) {
      throw new PersonaUnsupportedError(res.reason);
    }
  }

  async close(): Promise<void> {
    await Promise.all([this.events.close(), this.webhook?.close()]);
  }
}
