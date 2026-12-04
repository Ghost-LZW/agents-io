import type { RenderedMessage, ReplyRoute, SendOp, SendResult } from '@agents-io/protocol';

export interface PersonaEgressConfig {
  hubUrl: string;
  /** Bearer token for Persona Hub API. Never logged. */
  token: string;
  /** Hub endpoint for user push notifications (default `'/api/v1/notify'`). */
  pushEndpoint?: string;
  /** Optional custom endpoint for rich card/actions push messages and edits. */
  cardEndpoint?: string;
  /** Hub endpoint for main assistant events (default `'/api/v1/assistant/events'`). */
  assistantEventEndpoint?: string;
  /** HTTP request timeout in milliseconds (default `15_000`). */
  httpTimeoutMs?: number;
  /** Injectable fetch implementation (default global `fetch`). */
  fetchFn?: typeof fetch;
}

export type PersonaRouteTarget =
  | { kind: 'session'; machineId: string; sessionId: string }
  | { kind: 'assistant'; target: string }
  | { kind: 'push'; target: string };

export type EgressEditResult =
  | { supported: true }
  | { supported: false; reason: string };

export class PersonaUnsupportedError extends Error {
  readonly code = 'UNSUPPORTED';
  readonly retryable = false;

  constructor(message: string) {
    super(message);
    this.name = 'PersonaUnsupportedError';
  }
}

export class PersonaEgressError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly retryable: boolean;

  constructor(message: string, opts: { status: number; code?: string; retryable: boolean }) {
    super(message);
    this.name = 'PersonaEgressError';
    this.status = opts.status;
    if (opts.code !== undefined) this.code = opts.code;
    this.retryable = opts.retryable;
  }
}

/**
 * Parse a `ReplyRoute.conversationId` into its concrete Persona Hub egress target:
 * - `session:<machine_id>/<session_id>` -> Hub session message API
 * - `assistant:<target>` -> Hub assistant event API
 * - `push:<target>`, `notify:<target>`, or default -> Hub push notification API
 */
export function parsePersonaRoute(route: ReplyRoute): PersonaRouteTarget {
  const conv = route.conversationId;

  if (conv.startsWith('session:')) {
    const rest = conv.slice('session:'.length);
    const slash = rest.indexOf('/');
    const machineId = slash > 0 ? rest.slice(0, slash) : '';
    const sessionId = slash > 0 ? rest.slice(slash + 1) : '';
    if (!machineId || !sessionId) {
      throw new PersonaEgressError(
        `invalid session route ${JSON.stringify(conv)}: expected "session:<machine_id>/<session_id>"`,
        { status: 400, code: 'invalid_route', retryable: false },
      );
    }
    return { kind: 'session', machineId, sessionId };
  }

  if (conv.startsWith('assistant:')) {
    const target = conv.slice('assistant:'.length) || 'main';
    return { kind: 'assistant', target };
  }

  if (conv.startsWith('push:')) {
    return { kind: 'push', target: conv.slice('push:'.length) || 'owner' };
  }

  if (conv.startsWith('notify:')) {
    return { kind: 'push', target: conv.slice('notify:'.length) || 'owner' };
  }

  return { kind: 'push', target: conv || 'owner' };
}

function renderMessageText(msg: RenderedMessage): string {
  if (msg.text && msg.text.length > 0) return msg.text;
  if (msg.sections && msg.sections.length > 0) {
    return msg.sections
      .map((s) => s.text)
      .filter((t) => t.length > 0)
      .join('\n\n');
  }
  return '';
}

function derivePushTitle(msg: RenderedMessage, text: string): string {
  if (msg.progress?.headline && msg.progress.headline.trim().length > 0) {
    return msg.progress.headline.trim();
  }
  if (
    msg.channelData &&
    typeof msg.channelData === 'object' &&
    !Array.isArray(msg.channelData) &&
    typeof (msg.channelData as Record<string, unknown>).title === 'string'
  ) {
    const title = ((msg.channelData as Record<string, unknown>).title as string).trim();
    if (title.length > 0) return title;
  }
  const firstLine = text.split('\n').find((line) => line.trim().length > 0);
  if (firstLine) return firstLine.trim().slice(0, 120);
  return 'Persona Notification';
}

function buildProvenance(op: SendOp): Record<string, unknown> | undefined {
  if (!op.as && !op.cause) return undefined;
  // Optional provenance metadata only — never includes caller-claimed `kind`.
  const provenance: Record<string, unknown> = {};
  if (op.as) provenance.sender = op.as;
  if (op.cause) {
    provenance.chain_id = op.cause.chain;
    provenance.hop = op.cause.hop;
  }
  return provenance;
}

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;
}

function nonEmptyString(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

function normalizeEndpointPath(path: string): string {
  return path.startsWith('/') ? path : `/${path}`;
}

function isRetryableStatus(status: number): boolean {
  return status === 409 || status === 423 || status === 429 || status >= 500;
}

/**
 * Egress client delivering `RenderedMessage` replies from agents-io to Persona Hub
 * (sessions, push notifications / cards, and assistant events).
 */
export class PersonaEgress {
  private readonly baseUrl: string;
  private readonly pushEndpoint: string;
  private readonly cardEndpoint: string | undefined;
  private readonly assistantEventEndpoint: string;
  private readonly httpTimeoutMs: number;
  private readonly fetchFn: typeof fetch;

  constructor(private readonly cfg: PersonaEgressConfig) {
    this.baseUrl = cfg.hubUrl.replace(/\/+$/, '');
    this.pushEndpoint = normalizeEndpointPath(cfg.pushEndpoint ?? '/api/v1/notify');
    this.cardEndpoint = cfg.cardEndpoint ? normalizeEndpointPath(cfg.cardEndpoint) : undefined;
    this.assistantEventEndpoint = normalizeEndpointPath(
      cfg.assistantEventEndpoint ?? '/api/v1/assistant/events',
    );
    this.httpTimeoutMs = cfg.httpTimeoutMs ?? 15_000;
    this.fetchFn = cfg.fetchFn ?? fetch;
  }

  /** Whether editing/finalizing in place is supported for `route`. */
  supportsEdit(route: ReplyRoute): boolean {
    if (!this.cardEndpoint) return false;
    try {
      return parsePersonaRoute(route).kind === 'push';
    } catch {
      return false;
    }
  }

  async send(route: ReplyRoute, msg: RenderedMessage, op: SendOp): Promise<SendResult> {
    const target = parsePersonaRoute(route);
    const text = renderMessageText(msg);

    if (target.kind === 'session') {
      const path = `/api/v1/sessions/${encodeURIComponent(target.machineId)}/${encodeURIComponent(target.sessionId)}/messages`;
      const provenance = buildProvenance(op);
      const body: Record<string, unknown> = {
        text,
        client_msg_id: op.operationId,
        ...(provenance ? { provenance } : {}),
      };
      // Session message route uses `client_msg_id` as its idempotency key (no X-Persona-Op-Id header).
      const data = await this.request('POST', path, {}, body);
      const providerMessageId =
        nonEmptyString(data?.message_id) ??
        nonEmptyString(data?.item_id) ??
        nonEmptyString(data?.id) ??
        op.operationId;
      return { providerMessageId };
    }

    if (target.kind === 'assistant') {
      const provenance = buildProvenance(op);
      const body: Record<string, unknown> = {
        target: target.target,
        conversation_id: route.conversationId,
        text,
        operation_id: op.operationId,
        ...(route.threadId ? { thread_id: route.threadId } : {}),
        ...(route.replyToMessageId ? { reply_to_message_id: route.replyToMessageId } : {}),
        ...(msg.actions?.length ? { actions: msg.actions } : {}),
        ...(msg.link ? { link: msg.link } : {}),
        ...(provenance ? { provenance } : {}),
      };
      const data = await this.request(
        'POST',
        this.assistantEventEndpoint,
        { 'X-Persona-Op-Id': op.operationId },
        body,
      );
      const providerMessageId =
        nonEmptyString(data?.event_id) ??
        nonEmptyString(data?.message_id) ??
        nonEmptyString(data?.id) ??
        op.operationId;
      return { providerMessageId };
    }

    // Push / notify / default user route.
    const title = derivePushTitle(msg, text);
    const hasCardPayload = Boolean(
      msg.actions?.length || msg.sections?.length || msg.channelData !== undefined,
    );
    const useCardEndpoint = Boolean(this.cardEndpoint && hasCardPayload);
    const endpoint = useCardEndpoint ? this.cardEndpoint! : this.pushEndpoint;

    const body: Record<string, unknown> = {
      target: target.target,
      title,
      text,
      ...(route.threadId ? { thread_id: route.threadId } : {}),
      ...(route.replyToMessageId ? { reply_to_message_id: route.replyToMessageId } : {}),
      ...(msg.link ? { link: msg.link } : {}),
      ...(useCardEndpoint
        ? {
            ...(msg.actions?.length ? { actions: msg.actions } : {}),
            ...(msg.sections?.length ? { sections: msg.sections } : {}),
            ...(msg.channelData !== undefined ? { card: msg.channelData } : {}),
          }
        : {}),
    };

    const data = await this.request(
      'POST',
      endpoint,
      { 'X-Persona-Op-Id': op.operationId },
      body,
    );
    const providerMessageId =
      nonEmptyString(data?.notification_id) ??
      nonEmptyString(data?.card_id) ??
      nonEmptyString(data?.message_id) ??
      nonEmptyString(data?.id) ??
      op.operationId;
    return { providerMessageId };
  }

  async edit(
    route: ReplyRoute,
    providerMessageId: string,
    msg: RenderedMessage,
    op: SendOp & { sequence: number },
  ): Promise<EgressEditResult> {
    if (!this.supportsEdit(route) || !this.cardEndpoint) {
      return {
        supported: false,
        reason: `persona egress route ${JSON.stringify(route.conversationId)} does not support in-place edits`,
      };
    }

    const text = renderMessageText(msg);
    const title = derivePushTitle(msg, text);
    const path = `${this.cardEndpoint}/${encodeURIComponent(providerMessageId)}`;
    const body: Record<string, unknown> = {
      title,
      text,
      sequence: op.sequence,
      ...(msg.actions ? { actions: msg.actions } : {}),
      ...(msg.sections ? { sections: msg.sections } : {}),
      ...(msg.link ? { link: msg.link } : {}),
      ...(msg.channelData !== undefined ? { card: msg.channelData } : {}),
    };

    await this.request('PATCH', path, { 'X-Persona-Op-Id': op.operationId }, body);
    return { supported: true };
  }

  async finalize(
    route: ReplyRoute,
    providerMessageId: string,
    msg: RenderedMessage,
  ): Promise<EgressEditResult> {
    if (!this.supportsEdit(route) || !this.cardEndpoint) {
      return {
        supported: false,
        reason: `persona egress route ${JSON.stringify(route.conversationId)} does not support finalize`,
      };
    }

    const text = renderMessageText(msg);
    const title = derivePushTitle(msg, text);
    const path = `${this.cardEndpoint}/${encodeURIComponent(providerMessageId)}/finalize`;
    const body: Record<string, unknown> = {
      title,
      text,
      final: true,
      ...(msg.actions ? { actions: msg.actions } : {}),
      ...(msg.sections ? { sections: msg.sections } : {}),
      ...(msg.link ? { link: msg.link } : {}),
      ...(msg.channelData !== undefined ? { card: msg.channelData } : {}),
    };

    await this.request('POST', path, {}, body);
    return { supported: true };
  }

  private async request(
    method: string,
    path: string,
    extraHeaders: Record<string, string>,
    body: Record<string, unknown>,
  ): Promise<Record<string, unknown> | undefined> {
    const url = `${this.baseUrl}${path}`;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.httpTimeoutMs);

    try {
      const resp = await this.fetchFn(url, {
        method,
        headers: {
          Authorization: `Bearer ${this.cfg.token}`,
          'Content-Type': 'application/json',
          Accept: 'application/json',
          ...extraHeaders,
        },
        body: JSON.stringify(body),
        signal: controller.signal,
      });

      const rawText = await resp.text();
      let parsed: Record<string, unknown> | undefined;
      if (rawText.trim().length > 0) {
        try {
          parsed = asRecord(JSON.parse(rawText));
        } catch {
          parsed = undefined;
        }
      }

      if (!resp.ok) {
        const code =
          nonEmptyString(parsed?.code) ?? nonEmptyString(parsed?.error);
        const detail =
          nonEmptyString(parsed?.message) ?? code ?? `HTTP ${resp.status}`;
        throw new PersonaEgressError(
          `persona hub ${method} ${path} failed (${resp.status}): ${detail}`,
          {
            status: resp.status,
            ...(code ? { code } : {}),
            retryable: isRetryableStatus(resp.status),
          },
        );
      }

      return parsed;
    } catch (err) {
      if (err instanceof PersonaEgressError) throw err;
      throw new PersonaEgressError(
        `persona hub ${method} ${path} network error: ${(err as Error).message}`,
        { status: 0, code: 'network_error', retryable: true },
      );
    } finally {
      clearTimeout(timer);
    }
  }
}
