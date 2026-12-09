import { createHash } from 'node:crypto';
import WebSocket from 'ws';
import {
  PROTOCOL_VERSION,
  parseInputSource,
  type ChannelContext,
  type ContentBlock,
  type InboundEnvelope,
  type ReplyRoute,
} from '@agents-io/protocol';

export const PERSONA_CHANNEL_ID = 'persona' as const;

export const DEFAULT_HUB_EVENTS = [
  'agent.needs_you',
  'agent.finished',
  'inbox.changed',
] as const;

export type WsAuthMode = 'header' | 'query' | 'both';

export interface HubEventsConfig {
  hubUrl: string;
  token: string;
  account: string;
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
  dedupWindowMs?: number;
  dedupMaxEntries?: number;
  /** Initial retry delay for transient WS emit refusals in ms (default `250`). */
  emitRetryBaseMs?: number;
  /** Maximum retry attempts for transient WS emit refusals (default `5`). */
  emitRetryMaxAttempts?: number;
  fetchFn?: typeof fetch;
  onState?: (state: { connected: boolean; error?: string }) => void;
}

export interface MapHubEventOptions {
  account: string;
  manager?: string;
  defaultPushTarget?: string;
  allowedEvents?: ReadonlySet<string>;
}

interface NormalizedHubEvent {
  eventType: string;
  eventId?: string;
  seq?: number | string;
  machineId?: string;
  sessionId?: string;
  conversationId?: string;
  title?: string;
  interactionId?: string;
  manager: string;
  sentAt: number;
  payload: Record<string, unknown>;
  raw: unknown;
}

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return v !== null && typeof v === 'object' && !Array.isArray(v)
    ? (v as Record<string, unknown>)
    : undefined;
}

function nonEmptyString(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim().length > 0 ? v : undefined;
}

function scalarSeq(v: unknown): number | string | undefined {
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && v.length > 0) return v;
  return undefined;
}

function parseTimestampMs(v: unknown): number | undefined {
  if (typeof v === 'number' && Number.isFinite(v)) {
    return v > 1e12 ? Math.trunc(v) : Math.trunc(v * 1000);
  }
  if (typeof v === 'string' && v.trim().length > 0) {
    const num = Number(v);
    if (Number.isFinite(num)) return num > 1e12 ? Math.trunc(num) : Math.trunc(num * 1000);
    const parsed = Date.parse(v);
    if (Number.isFinite(parsed)) return parsed;
  }
  return undefined;
}

function pickString(
  keyNames: readonly string[],
  ...sources: Array<Record<string, unknown> | undefined>
): string | undefined {
  for (const src of sources) {
    if (!src) continue;
    for (const k of keyNames) {
      const v = nonEmptyString(src[k]);
      if (v !== undefined) return v;
    }
  }
  return undefined;
}

function normalizeHubEvent(raw: unknown, defaultManager: string): NormalizedHubEvent | null {
  const root = asRecord(raw);
  if (!root) return null;

  const eventType =
    nonEmptyString(root.type) ??
    nonEmptyString(root.event) ??
    nonEmptyString(root.event_type) ??
    nonEmptyString(root.name);
  if (!eventType) return null;

  const nestedData = asRecord(root.data) ?? asRecord(root.payload);
  const nestedSession = asRecord(nestedData?.session) ?? asRecord(root.session);
  const payload: Record<string, unknown> = nestedData ? { ...nestedData } : { ...root };

  const eventId = pickString(['id', 'event_id', 'eventId'], root, nestedData);
  const seq =
    scalarSeq(root.seq) ??
    scalarSeq(nestedData?.seq) ??
    scalarSeq(root.sequence) ??
    scalarSeq(nestedData?.sequence);

  const machineId = pickString(['machineId', 'machine_id'], nestedData, nestedSession, root);
  const sessionId = pickString(['sessionId', 'session_id'], nestedData, nestedSession, root);
  const explicitConvId = pickString(
    ['conversationId', 'conversation_id'],
    nestedData,
    nestedSession,
    root,
  );
  const conversationId =
    explicitConvId ??
    (machineId && sessionId ? `session:${machineId}/${sessionId}` : sessionId ? `session:${sessionId}` : undefined);

  const title = pickString(
    ['title', 'session_title', 'sessionTitle', 'name'],
    nestedData,
    nestedSession,
    root,
  );
  const interactionId = pickString(['interactionId', 'interaction_id'], nestedData, root);
  const manager = pickString(['manager'], nestedData, root) ?? defaultManager;

  const sentAt =
    parseTimestampMs(root.timestamp ?? root.ts ?? root.created_at ?? root.sentAt) ??
    parseTimestampMs(nestedData?.timestamp ?? nestedData?.ts ?? nestedData?.created_at) ??
    Date.now();

  return {
    eventType,
    ...(eventId !== undefined ? { eventId } : {}),
    ...(seq !== undefined ? { seq } : {}),
    ...(machineId !== undefined ? { machineId } : {}),
    ...(sessionId !== undefined ? { sessionId } : {}),
    ...(conversationId !== undefined ? { conversationId } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(interactionId !== undefined ? { interactionId } : {}),
    manager,
    sentAt,
    payload,
    raw,
  };
}

/**
 * Compute deduplication keys for a Hub event.
 * Deduplicates by event id and by `(eventType, machineId, sessionId, seq/id)`.
 */
export function computeHubEventDedupKeys(
  raw: unknown,
  defaultManager = 'persona',
): { primaryId: string; keys: string[] } | null {
  const ev = normalizeHubEvent(raw, defaultManager);
  if (!ev) return null;

  const keys: string[] = [];
  if (ev.eventId !== undefined) {
    keys.push(`id:${ev.eventId}`);
  }
  const seqOrId =
    ev.seq !== undefined
      ? String(ev.seq)
      : ev.eventId !== undefined
        ? ev.eventId
        : ev.interactionId;
  if (seqOrId !== undefined) {
    keys.push(`tuple:${ev.eventType}:${ev.machineId ?? ''}:${ev.sessionId ?? ''}:${seqOrId}`);
  }

  if (keys.length === 0) {
    const hash = createHash('sha256')
      .update(
        JSON.stringify([
          ev.eventType,
          ev.machineId ?? '',
          ev.sessionId ?? '',
          ev.payload,
        ]),
      )
      .digest('hex')
      .slice(0, 24);
    keys.push(`hash:${ev.eventType}:${hash}`);
  }

  return { primaryId: keys[0]!, keys };
}

function summarizeHubEvent(ev: NormalizedHubEvent): string {
  const label = ev.title
    ? `"${ev.title}"`
    : ev.machineId && ev.sessionId
      ? `${ev.machineId}/${ev.sessionId}`
      : ev.sessionId ?? ev.machineId ?? 'session';
  const sessionRef =
    ev.title && ev.machineId && ev.sessionId ? ` (${ev.machineId}/${ev.sessionId})` : '';
  const detail =
    nonEmptyString(ev.payload.summary) ??
    nonEmptyString(ev.payload.message) ??
    nonEmptyString(ev.payload.reason) ??
    nonEmptyString(ev.payload.text);

  if (ev.eventType === 'agent.needs_you') {
    const base = `[agent.needs_you] ${label}${sessionRef} needs attention`;
    return detail ? `${base}: ${detail}` : base;
  }
  if (ev.eventType === 'agent.finished') {
    const status = nonEmptyString(ev.payload.status) ?? nonEmptyString(ev.payload.outcome);
    const statusPart = status ? ` (${status})` : '';
    const base = `[agent.finished] ${label}${sessionRef} finished${statusPart}`;
    return detail ? `${base}: ${detail}` : base;
  }
  if (ev.eventType === 'inbox.changed') {
    const scope = nonEmptyString(ev.payload.scope);
    const count =
      typeof ev.payload.count === 'number'
        ? ev.payload.count
        : typeof ev.payload.unread === 'number'
          ? ev.payload.unread
          : undefined;
    const parts: string[] = [];
    if (scope) parts.push(`scope=${scope}`);
    if (count !== undefined) parts.push(`count=${count}`);
    if (detail) parts.push(detail);
    return parts.length > 0 ? `[inbox.changed] Inbox updated (${parts.join(', ')})` : '[inbox.changed] Inbox updated';
  }
  return detail ? `[${ev.eventType}] ${label}${sessionRef}: ${detail}` : `[${ev.eventType}] ${label}${sessionRef}`;
}

/**
 * Map a raw Hub event object to a typed `InboundEnvelope`.
 * Returns `null` if the payload is not a recognized/allowed Hub event.
 */
export function mapHubEventToEnvelope(raw: unknown, opts: MapHubEventOptions): InboundEnvelope | null {
  const defaultManager = opts.manager ?? 'persona';
  const ev = normalizeHubEvent(raw, defaultManager);
  if (!ev) return null;

  if (opts.allowedEvents && !opts.allowedEvents.has(ev.eventType)) {
    return null;
  }

  const dedup = computeHubEventDedupKeys(raw, defaultManager);
  const envId = `persona:event:${dedup?.primaryId ?? `${ev.eventType}:${ev.sentAt}`}`;
  const defaultPushTarget = opts.defaultPushTarget ?? 'push:owner';
  const summary = summarizeHubEvent(ev);

  const content: ContentBlock[] = [
    { type: 'event', name: ev.eventType, data: ev.payload },
    { type: 'text', text: summary },
  ];

  if (ev.eventType === 'inbox.changed') {
    const source = parseInputSource({
      kind: 'inbox_wake',
      manager: ev.manager,
      ...(ev.machineId ? { machineId: ev.machineId } : {}),
      ...(ev.conversationId ? { conversationId: ev.conversationId } : {}),
      ...(ev.title ? { title: ev.title } : {}),
      channel: { id: PERSONA_CHANNEL_ID, kind: 'inbox' },
    });

    const context: Record<string, string | number | boolean> = {
      agentEvent: ev.eventType,
    };
    if (ev.machineId) context.machineId = ev.machineId;
    if (ev.sessionId) context.sessionId = ev.sessionId;
    const scope = nonEmptyString(ev.payload.scope);
    if (scope) context.scope = scope;
    if (typeof ev.payload.count === 'number' && Number.isFinite(ev.payload.count)) {
      context.count = ev.payload.count;
    }
    if (typeof ev.payload.unread === 'number' && Number.isFinite(ev.payload.unread)) {
      context.unread = ev.payload.unread;
    }

    const replyRoute: ReplyRoute = {
      channel: PERSONA_CHANNEL_ID,
      account: opts.account,
      conversationId: defaultPushTarget,
    };

    return {
      v: PROTOCOL_VERSION,
      id: envId,
      channel: PERSONA_CHANNEL_ID,
      account: opts.account,
      conversation: {
        id: ev.conversationId ?? 'inbox:default',
        kind: 'other',
      },
      sender: {
        channelUserId: 'persona:inbox',
        displayName: 'Persona Inbox',
        isBot: true,
        evidence: 'platform_signed',
      },
      content,
      context,
      replyRoute,
      admission: 'dispatch',
      sentAt: ev.sentAt,
      source,
      raw: ev.raw,
    };
  }

  // agent.needs_you, agent.finished, and other configured agent/extension events
  const source = parseInputSource({
    kind: 'extension_event',
    manager: ev.manager,
    ...(ev.machineId ? { machineId: ev.machineId } : {}),
    ...(ev.conversationId ? { conversationId: ev.conversationId } : {}),
    ...(ev.title ? { title: ev.title } : {}),
    channel: { id: PERSONA_CHANNEL_ID, kind: 'agent_event', name: ev.eventType },
  });

  const context: Record<string, string | number | boolean> = {
    agentEvent: ev.eventType,
  };
  if (ev.machineId) context.machineId = ev.machineId;
  if (ev.sessionId) context.sessionId = ev.sessionId;
  if (ev.interactionId) context.interactionId = ev.interactionId;
  if (ev.title) context.title = ev.title;

  const conversationId =
    ev.conversationId ??
    (ev.machineId && ev.sessionId
      ? `session:${ev.machineId}/${ev.sessionId}`
      : `event:${ev.eventType}`);

  const replyRoute: ReplyRoute = {
    channel: PERSONA_CHANNEL_ID,
    account: opts.account,
    conversationId:
      ev.machineId && ev.sessionId
        ? `session:${ev.machineId}/${ev.sessionId}`
        : defaultPushTarget,
  };

  return {
    v: PROTOCOL_VERSION,
    id: envId,
    channel: PERSONA_CHANNEL_ID,
    account: opts.account,
    conversation: {
      id: conversationId,
      kind: 'other',
    },
    sender: {
      channelUserId:
        ev.machineId && ev.sessionId ? `agent:${ev.machineId}/${ev.sessionId}` : 'persona:hub',
      displayName: ev.title ?? (ev.sessionId ? `Agent ${ev.sessionId}` : 'Persona Hub'),
      isBot: true,
      evidence: 'platform_signed',
    },
    content,
    context,
    replyRoute,
    admission: 'dispatch',
    sentAt: ev.sentAt,
    source,
    raw: ev.raw,
  };
}

/**
 * Construct the WebSocket URL and auth headers for Persona Hub `/api/v1/ws`.
 * `safeUrl` omits any token query parameter so it is safe to log.
 */
export function buildHubWsUrl(
  hubUrl: string,
  wsPath = '/api/v1/ws',
  authMode: WsAuthMode = 'header',
  token?: string,
): { url: string; headers: Record<string, string>; safeUrl: string } {
  const base = hubUrl.replace(/\/+$/, '');
  const path = wsPath.startsWith('/') ? wsPath : `/${wsPath}`;
  const parsed = new URL(base + path);
  if (parsed.protocol === 'http:') parsed.protocol = 'ws:';
  else if (parsed.protocol === 'https:') parsed.protocol = 'wss:';

  const safeUrl = parsed.toString();
  const headers: Record<string, string> = {};

  if (token) {
    if (authMode === 'header' || authMode === 'both') {
      headers['Authorization'] = `Bearer ${token}`;
    }
    if (authMode === 'query' || authMode === 'both') {
      parsed.searchParams.set('token', token);
    }
  }

  return { url: parsed.toString(), headers, safeUrl };
}

/** Bounded time-window deduplication cache with in-flight tracking. */
export class EventDedupWindow {
  private readonly seen = new Map<string, number>();
  private readonly inflight = new Set<string>();

  constructor(
    private readonly windowMs = 600_000,
    private readonly max = 10_000,
    private readonly now: () => number = Date.now,
  ) {}

  hasAny(keys: readonly string[]): boolean {
    const t = this.now();
    for (const key of keys) {
      if (this.inflight.has(key)) return true;
      const exp = this.seen.get(key);
      if (exp === undefined) continue;
      if (exp <= t) {
        this.seen.delete(key);
        continue;
      }
      return true;
    }
    return false;
  }

  beginInflight(keys: readonly string[]): boolean {
    if (this.hasAny(keys)) return false;
    for (const k of keys) this.inflight.add(k);
    return true;
  }

  commit(keys: readonly string[]): void {
    const exp = this.now() + this.windowMs;
    for (const k of keys) {
      this.inflight.delete(k);
      this.seen.delete(k);
      this.seen.set(k, exp);
    }
    while (this.seen.size > this.max) {
      const oldest = this.seen.keys().next();
      if (oldest.done) break;
      this.seen.delete(oldest.value);
    }
  }

  releaseInflight(keys: readonly string[]): void {
    for (const k of keys) this.inflight.delete(k);
  }
}

function abortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Ingress 1: Subscribes to Persona Hub events via WebSocket (`/api/v1/ws`) with
 * automatic reconnect, and falls back to HTTP polling when WebSocket is disabled
 * or unavailable.
 */
export class HubEventStream {
  private readonly allowedEvents: ReadonlySet<string>;
  private readonly dedup: EventDedupWindow;
  private readonly fetchFn: typeof fetch;
  private activeWs: WebSocket | undefined;
  private pollCursor: string | undefined;

  constructor(private readonly cfg: HubEventsConfig) {
    this.allowedEvents = new Set(cfg.events ?? DEFAULT_HUB_EVENTS);
    this.dedup = new EventDedupWindow(cfg.dedupWindowMs ?? 600_000, cfg.dedupMaxEntries ?? 10_000);
    this.fetchFn = cfg.fetchFn ?? fetch;
  }

  /** Run the Hub event ingress loop until `ctx.signal` aborts. */
  async start(ctx: ChannelContext): Promise<void> {
    const wsEnabled = this.cfg.wsEnabled ?? true;
    const pollEnabled = this.cfg.pollEnabled ?? true;

    if (!wsEnabled && !pollEnabled) {
      await new Promise<void>((resolve) => {
        if (ctx.signal.aborted) return resolve();
        ctx.signal.addEventListener('abort', () => resolve(), { once: true });
      });
      return;
    }

    if (!wsEnabled) {
      await this.runPollingLoop(ctx);
      return;
    }

    await this.runWebSocketLoop(ctx, pollEnabled);
  }

  /** Close any active WebSocket connection immediately. */
  async close(): Promise<void> {
    const ws = this.activeWs;
    this.activeWs = undefined;
    if (!ws) return;
    try {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) {
        ws.close(1000, 'shutdown');
      }
    } catch {
      try {
        ws.terminate();
      } catch {
        // ignore
      }
    }
  }

  /** Process one raw Hub event frame, deduplicating and emitting via `ctx.emit`. */
  async handleRawEvent(raw: unknown, ctx: ChannelContext): Promise<boolean> {
    return (await this.handleRawEventOutcome(raw, ctx)) === 'emitted';
  }

  private async handleRawEventOutcome(
    raw: unknown,
    ctx: ChannelContext,
  ): Promise<'emitted' | 'ignored' | 'permanent' | 'transient'> {
    const root = asRecord(raw);
    if (!root) return 'ignored';

    const eventType =
      nonEmptyString(root.type) ??
      nonEmptyString(root.event) ??
      nonEmptyString(root.event_type) ??
      nonEmptyString(root.name);
    if (!eventType || !this.allowedEvents.has(eventType)) {
      return 'ignored';
    }

    const manager = this.cfg.manager ?? 'persona';
    const dedupInfo = computeHubEventDedupKeys(raw, manager);
    if (!dedupInfo) return 'ignored';

    if (!this.dedup.beginInflight(dedupInfo.keys)) {
      return 'ignored';
    }

    const env = mapHubEventToEnvelope(raw, {
      account: this.cfg.account,
      manager,
      ...(this.cfg.defaultPushTarget !== undefined
        ? { defaultPushTarget: this.cfg.defaultPushTarget }
        : {}),
      allowedEvents: this.allowedEvents,
    });
    if (!env) {
      this.dedup.releaseInflight(dedupInfo.keys);
      return 'ignored';
    }

    try {
      const result = await ctx.emit(env);
      if (result.accepted) {
        this.dedup.commit(dedupInfo.keys);
        return 'emitted';
      }
      if (result.permanent) {
        this.dedup.commit(dedupInfo.keys);
        ctx.log('error', `persona hub event permanently rejected: ${result.error ?? 'unknown'}`, {
          eventType,
          id: env.id,
        });
        return 'permanent';
      }
      this.dedup.releaseInflight(dedupInfo.keys);
      ctx.log('warn', `persona hub event not accepted (will allow retry): ${result.error ?? 'transient'}`, {
        eventType,
        id: env.id,
      });
      return 'transient';
    } catch (err) {
      this.dedup.releaseInflight(dedupInfo.keys);
      ctx.log('warn', `persona hub event emit error: ${(err as Error).message}`, {
        eventType,
        id: env.id,
      });
      return 'transient';
    }
  }

  /** Deliver a WS-pushed Hub event, retrying bounded transient refusals (IN-7, e.g. gateway starting). */
  private async deliverWsEvent(raw: unknown, ctx: ChannelContext): Promise<void> {
    const maxRetries = this.cfg.emitRetryMaxAttempts ?? 5;
    const baseMs = this.cfg.emitRetryBaseMs ?? 250;
    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      const outcome = await this.handleRawEventOutcome(raw, ctx);
      if (outcome !== 'transient' || ctx.signal.aborted || attempt === maxRetries) return;
      const delay = Math.min(10_000, baseMs * 2 ** attempt);
      await abortableSleep(delay, ctx.signal);
    }
  }

  /** Execute a single HTTP poll request against the Hub events endpoint. */
  async pollOnce(ctx: ChannelContext): Promise<number> {
    const base = this.cfg.hubUrl.replace(/\/+$/, '');
    const pollPath = this.cfg.pollPath ?? '/api/v1/events';
    const path = pollPath.startsWith('/') ? pollPath : `/${pollPath}`;
    const url = new URL(base + path);
    if (this.pollCursor) {
      url.searchParams.set('after', this.pollCursor);
    }
    if (this.allowedEvents.size > 0) {
      url.searchParams.set('events', [...this.allowedEvents].join(','));
    }

    const timeoutMs = this.cfg.httpTimeoutMs ?? 15_000;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const onParentAbort = () => controller.abort();
    ctx.signal.addEventListener('abort', onParentAbort, { once: true });

    try {
      const resp = await this.fetchFn(url.toString(), {
        method: 'GET',
        headers: {
          Authorization: `Bearer ${this.cfg.token}`,
          Accept: 'application/json',
        },
        signal: controller.signal,
      });
      if (!resp.ok) {
        ctx.log('warn', `persona hub poll failed with HTTP ${resp.status}`);
        return 0;
      }
      const body = (await resp.json()) as unknown;
      let list: unknown[] = [];
      let nextCursor: string | undefined;

      if (Array.isArray(body)) {
        list = body;
      } else {
        const obj = asRecord(body);
        if (obj) {
          if (Array.isArray(obj.events)) list = obj.events;
          else if (Array.isArray(obj.items)) list = obj.items;
          nextCursor =
            nonEmptyString(obj.next_cursor) ??
            nonEmptyString(obj.cursor) ??
            (typeof obj.last_seq === 'number' ? String(obj.last_seq) : undefined);
        }
      }

      let emitted = 0;
      let hadTransient = false;
      for (const item of list) {
        if (ctx.signal.aborted) break;
        const outcome = await this.handleRawEventOutcome(item, ctx);
        if (outcome === 'emitted') emitted++;
        else if (outcome === 'transient') hadTransient = true;
        const itemObj = asRecord(item);
        if (!nextCursor && itemObj) {
          const seq = scalarSeq(itemObj.seq);
          if (seq !== undefined) nextCursor = String(seq);
        }
      }

      if (nextCursor && !hadTransient) this.pollCursor = nextCursor;
      return emitted;
    } catch (err) {
      if (!ctx.signal.aborted) {
        ctx.log('warn', `persona hub poll error: ${(err as Error).message}`);
      }
      return 0;
    } finally {
      clearTimeout(timer);
      ctx.signal.removeEventListener('abort', onParentAbort);
    }
  }

  private async runPollingLoop(ctx: ChannelContext): Promise<void> {
    const intervalMs = this.cfg.pollIntervalMs ?? 5_000;
    this.cfg.onState?.({ connected: true });
    while (!ctx.signal.aborted) {
      await this.pollOnce(ctx);
      await abortableSleep(intervalMs, ctx.signal);
    }
    this.cfg.onState?.({ connected: false });
  }

  private async runWebSocketLoop(ctx: ChannelContext, pollFallback: boolean): Promise<void> {
    const baseDelay = this.cfg.reconnectBaseMs ?? 1_000;
    const maxDelay = this.cfg.reconnectMaxMs ?? 30_000;
    let attempt = 0;

    while (!ctx.signal.aborted) {
      const outcome = await this.connectWebSocketOnce(ctx);
      if (ctx.signal.aborted) break;

      if (outcome.wasOpen) {
        attempt = 0;
      } else {
        attempt++;
      }

      this.cfg.onState?.({
        connected: false,
        ...(outcome.error ? { error: outcome.error } : {}),
      });

      // Fallback HTTP poll while WS is unavailable so events are not missed.
      if (pollFallback && !ctx.signal.aborted) {
        await this.pollOnce(ctx);
      }

      const backoff = Math.min(baseDelay * 2 ** Math.min(attempt, 10), maxDelay);
      await abortableSleep(backoff, ctx.signal);
    }
  }

  private connectWebSocketOnce(ctx: ChannelContext): Promise<{ wasOpen: boolean; error?: string }> {
    const { url, headers, safeUrl } = buildHubWsUrl(
      this.cfg.hubUrl,
      this.cfg.wsPath ?? '/api/v1/ws',
      this.cfg.wsAuthMode ?? 'header',
      this.cfg.token,
    );

    return new Promise((resolve) => {
      let settled = false;
      let wasOpen = false;
      let lastError: string | undefined;

      const ws = new WebSocket(url, { headers });
      this.activeWs = ws;

      const finish = () => {
        if (settled) return;
        settled = true;
        ctx.signal.removeEventListener('abort', onAbort);
        if (this.activeWs === ws) this.activeWs = undefined;
        resolve({ wasOpen, ...(lastError ? { error: lastError } : {}) });
      };

      const onAbort = () => {
        try {
          ws.close(1000, 'abort');
        } catch {
          try {
            ws.terminate();
          } catch {
            // ignore
          }
        }
        finish();
      };

      if (ctx.signal.aborted) {
        onAbort();
        return;
      }
      ctx.signal.addEventListener('abort', onAbort, { once: true });

      ws.on('open', () => {
        wasOpen = true;
        ctx.log('info', `persona hub ws connected: ${safeUrl}`);
        this.cfg.onState?.({ connected: true });
      });

      ws.on('message', (data) => {
        const text = typeof data === 'string' ? data : data.toString('utf8');
        let parsed: unknown;
        try {
          parsed = JSON.parse(text);
        } catch {
          ctx.log('debug', 'persona hub ws received non-JSON frame');
          return;
        }
        const obj = asRecord(parsed);
        if (obj?.type === 'ping') {
          if (ws.readyState === WebSocket.OPEN) {
            try {
              ws.send(JSON.stringify({ type: 'pong' }));
            } catch {
              // ignore
            }
          }
          return;
        }
        void this.deliverWsEvent(parsed, ctx);
      });

      ws.on('error', (err) => {
        lastError = err.message;
        if (!ctx.signal.aborted) {
          ctx.log('warn', `persona hub ws error (${safeUrl}): ${err.message}`);
        }
      });

      ws.on('close', (code, reasonBuf) => {
        const reason = reasonBuf?.toString('utf8') ?? '';
        if (!wasOpen && !lastError) {
          lastError = `closed before open (code ${code}${reason ? `: ${reason}` : ''})`;
        } else if (!ctx.signal.aborted && code !== 1000) {
          ctx.log('warn', `persona hub ws closed (${safeUrl}): code=${code}${reason ? ` ${reason}` : ''}`);
        }
        finish();
      });
    });
  }
}
