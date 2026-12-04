import WebSocket, { type RawData } from 'ws';
import type { PersonaHubInteraction, PersonaHubItem } from './client.js';

export type PersonaWsAuthMode = 'header' | 'query';

export type PersonaLog = (
  level: 'debug' | 'info' | 'warn' | 'error' | 'fatal',
  msg: string,
  data?: unknown,
) => void;

/** Incoming WebSocket frame from the Persona Hub event stream. */
export interface PersonaWsFrame {
  type: string;
  machine_id?: string;
  session_id?: string;
  seq?: number;
  id?: string;
  item_id?: string;
  delta?: string;
  text?: string;
  stream?: 'answer' | 'reasoning' | 'command_output';
  final?: boolean;
  client_msg_id?: string;
  status?: string;
  state?: string;
  code?: string;
  error?: string;
  message?: string;
  reason?: string;
  item?: PersonaHubItem;
  items?: PersonaHubItem[];
  interaction_id?: string;
  interaction?: PersonaHubInteraction;
  decision?: string;
  approved?: boolean;
  answers?: Record<string, string | string[]>;
  choice?: string;
  resolved_by?: string;
  actor_id?: string;
  usage?: unknown;
  [key: string]: unknown;
}

export interface PersonaWsStreamOptions {
  baseUrl: string;
  /** Scoped Hub token; never logged. */
  token: string;
  wsPath?: string;
  wsAuthMode?: PersonaWsAuthMode;
  machineId: string;
  sessionId: string;
  getAfterSeq: () => number;
  pollFallbackMs?: number;
  initialReconnectMs?: number;
  maxReconnectMs?: number;
  onEvent: (frame: PersonaWsFrame) => void;
  onCatchUp: () => Promise<void>;
  onStatusChange?: (connected: boolean) => void;
  log?: PersonaLog;
}

const DEFAULT_WS_PATH = '/api/v1/ws';
const DEFAULT_POLL_FALLBACK_MS = 2_000;
const DEFAULT_INITIAL_RECONNECT_MS = 200;
const DEFAULT_MAX_RECONNECT_MS = 10_000;

/** Build the Hub WebSocket URL (`ws:` / `wss:`) and optional auth headers. */
export function buildWsConnection(opts: {
  baseUrl: string;
  wsPath?: string;
  wsAuthMode?: PersonaWsAuthMode;
  token: string;
}): { url: string; headers?: Record<string, string> } {
  const base = opts.baseUrl.replace(/\/+$/, '');
  const rawPath = opts.wsPath ?? DEFAULT_WS_PATH;
  const path = rawPath.startsWith('/') ? rawPath : `/${rawPath}`;
  const parsed = new URL(base + path);
  parsed.protocol = parsed.protocol === 'https:' ? 'wss:' : 'ws:';
  const mode = opts.wsAuthMode ?? 'header';
  if (mode === 'query') {
    parsed.searchParams.set('token', opts.token);
    return { url: parsed.toString() };
  }
  return {
    url: parsed.toString(),
    headers: { Authorization: `Bearer ${opts.token}` },
  };
}

function redactSecret(text: string, secret: string): string {
  if (!secret) return text;
  let out = text.split(secret).join('[REDACTED]');
  const encoded = encodeURIComponent(secret);
  if (encoded !== secret) {
    out = out.split(encoded).join('[REDACTED]');
  }
  return out;
}

function rawDataToString(data: RawData): string {
  if (typeof data === 'string') return data;
  if (Buffer.isBuffer(data)) return data.toString('utf8');
  if (Array.isArray(data)) return Buffer.concat(data).toString('utf8');
  return Buffer.from(data).toString('utf8');
}

/**
 * Manages a resilient WebSocket subscription to a Persona Hub session with exponential
 * backoff reconnect and HTTP `/items?after_seq` catch-up fallback.
 */
export class PersonaWsStream {
  private ws: WebSocket | undefined;
  private stopped = false;
  private connected = false;
  private hasConnectedOnce = false;
  private reconnectAttempt = 0;
  private reconnectTimer: NodeJS.Timeout | undefined;
  private pollTimer: NodeJS.Timeout | undefined;
  private catchUpInFlight: Promise<void> | undefined;

  private readonly pollFallbackMs: number;
  private readonly initialReconnectMs: number;
  private readonly maxReconnectMs: number;
  private readonly log: PersonaLog;

  constructor(private readonly opts: PersonaWsStreamOptions) {
    this.pollFallbackMs = opts.pollFallbackMs ?? DEFAULT_POLL_FALLBACK_MS;
    this.initialReconnectMs = opts.initialReconnectMs ?? DEFAULT_INITIAL_RECONNECT_MS;
    this.maxReconnectMs = opts.maxReconnectMs ?? DEFAULT_MAX_RECONNECT_MS;
    this.log = opts.log ?? (() => {});
  }

  get isConnected(): boolean {
    return this.connected;
  }

  /**
   * Open the initial WebSocket connection and subscribe.
   * Resolves once the initial connection opens (or falls back to polling if the initial dial fails).
   */
  start(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    return this.connectOnce(true);
  }

  /** Stop the WebSocket stream and all reconnect/poll timers. Idempotent. */
  stop(): void {
    if (this.stopped) return;
    this.stopped = true;
    this.connected = false;
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = undefined;
    }
    if (this.pollTimer) {
      clearInterval(this.pollTimer);
      this.pollTimer = undefined;
    }
    const sock = this.ws;
    this.ws = undefined;
    if (sock) {
      sock.removeAllListeners();
      // Suppress any error emitted during teardown.
      sock.on('error', () => undefined);
      try {
        if (sock.readyState === WebSocket.OPEN || sock.readyState === WebSocket.CONNECTING) {
          sock.close();
        }
      } catch {
        try {
          sock.terminate();
        } catch {
          // Ignore teardown errors.
        }
      }
    }
  }

  private connectOnce(awaitInitial: boolean): Promise<void> {
    if (this.stopped) return Promise.resolve();
    const { url, headers } = buildWsConnection({
      baseUrl: this.opts.baseUrl,
      wsPath: this.opts.wsPath,
      wsAuthMode: this.opts.wsAuthMode,
      token: this.opts.token,
    });

    const sock = headers ? new WebSocket(url, { headers }) : new WebSocket(url);
    this.ws = sock;

    let settled = false;
    let resolveInitial: (() => void) | undefined;
    const initialDone = awaitInitial
      ? new Promise<void>((resolve) => {
          resolveInitial = () => {
            if (!settled) {
              settled = true;
              resolve();
            }
          };
        })
      : Promise.resolve();

    sock.on('open', () => {
      if (this.stopped || this.ws !== sock) {
        sock.close();
        resolveInitial?.();
        return;
      }
      const isReconnect = this.hasConnectedOnce;
      this.hasConnectedOnce = true;
      this.connected = true;
      this.reconnectAttempt = 0;
      this.stopPolling();

      const subscribeFrame = {
        type: 'subscribe',
        machine_id: this.opts.machineId,
        session_id: this.opts.sessionId,
        after_seq: this.opts.getAfterSeq(),
      };
      try {
        sock.send(JSON.stringify(subscribeFrame));
      } catch (err) {
        const msg = redactSecret(err instanceof Error ? err.message : String(err), this.opts.token);
        this.log('warn', `persona ws subscribe send failed: ${msg}`);
      }

      this.opts.onStatusChange?.(true);
      resolveInitial?.();

      if (isReconnect) {
        void this.triggerCatchUp();
      }
    });

    sock.on('message', (raw: RawData) => {
      if (this.stopped || this.ws !== sock) return;
      const text = rawDataToString(raw);
      let parsed: unknown;
      try {
        parsed = JSON.parse(text);
      } catch {
        this.log('debug', 'persona ws ignored non-JSON frame');
        return;
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return;
      const frame = parsed as PersonaWsFrame;
      if (typeof frame.type !== 'string') return;
      this.opts.onEvent(frame);
    });

    sock.on('error', (err: Error) => {
      if (this.stopped || this.ws !== sock) return;
      const msg = redactSecret(err.message, this.opts.token);
      this.log('warn', `persona ws error: ${msg}`);
      resolveInitial?.();
    });

    sock.on('close', () => {
      if (this.ws === sock) {
        this.ws = undefined;
      }
      const wasConnected = this.connected;
      this.connected = false;
      resolveInitial?.();
      if (this.stopped) return;
      if (wasConnected) {
        this.opts.onStatusChange?.(false);
      }
      this.startPolling();
      this.scheduleReconnect();
    });

    return initialDone;
  }

  private scheduleReconnect(): void {
    if (this.stopped || this.reconnectTimer) return;
    const delay = Math.min(this.maxReconnectMs, this.initialReconnectMs * 2 ** this.reconnectAttempt);
    this.reconnectAttempt++;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = undefined;
      if (!this.stopped) {
        void this.connectOnce(false);
      }
    }, delay);
    this.reconnectTimer.unref?.();
  }

  private startPolling(): void {
    if (this.stopped || this.pollTimer) return;
    this.pollTimer = setInterval(() => {
      if (!this.stopped && !this.connected) {
        void this.triggerCatchUp();
      }
    }, this.pollFallbackMs);
    this.pollTimer.unref?.();
  }

  private stopPolling(): void {
    if (!this.pollTimer) return;
    clearInterval(this.pollTimer);
    this.pollTimer = undefined;
  }

  /** Run HTTP catch-up serialized so out-of-order responses never interleave. */
  triggerCatchUp(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    if (this.catchUpInFlight) return this.catchUpInFlight;
    const run = this.opts
      .onCatchUp()
      .catch((err: unknown) => {
        const msg = redactSecret(err instanceof Error ? err.message : String(err), this.opts.token);
        this.log('warn', `persona http catch-up failed: ${msg}`);
      })
      .finally(() => {
        if (this.catchUpInFlight === run) this.catchUpInFlight = undefined;
      });
    this.catchUpInFlight = run;
    return run;
  }
}
