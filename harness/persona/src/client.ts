import { createHash } from 'node:crypto';
import type { Decision, HarnessCaps } from '@agents-io/protocol';

/** Capabilities advertised for remote sessions driven through a Persona Hub API. */
export const PERSONA_HARNESS_CAPS: HarnessCaps = {
  steer: 'native',
  interrupt: true,
  approvals: true,
  questions: true,
  tokenDeltas: true,
  cancelQueued: false,
  injectWithoutTurn: false,
  resume: true,
  switchModelMidSession: false,
  switchProfileMidSession: false,
  switchEffortMidSession: false,
};

export interface PersonaProvenanceChannel {
  id: string;
  kind: string;
  name?: string;
}

/**
 * Caller-supplied provenance forwarded to Hub `/messages`.
 * Deliberately omits any top-level `kind`: Hub core determines source kind from caller identity.
 */
export interface PersonaProvenance {
  reply_to?: string;
  chain_id?: string;
  hop?: number;
  channel?: PersonaProvenanceChannel;
}

export interface PersonaSendMessagePayload {
  text: string;
  client_msg_id: string;
  provenance?: PersonaProvenance;
}

export interface PersonaSendMessageResult {
  status: number;
  delivered?: string;
  code?: string;
  kept: boolean;
  raw?: unknown;
}

export interface PersonaStartSessionParams {
  machineId: string;
  launcher: string;
  opId: string;
  cwd?: string;
  prompt?: string;
  clientMsgId?: string;
  model?: string;
  effort?: string;
  permissionMode?: string;
  host?: string;
  speed?: string;
}

export interface PersonaSessionRef {
  machineId: string;
  sessionId: string;
}

export interface PersonaSessionRow {
  machine_id: string;
  session_id: string;
  status: string;
  starting?: boolean;
  pending_interactions?: number;
  launcher?: string;
  title?: string;
}

export interface PersonaInteractionOption {
  id?: string;
  label: string;
  description?: string;
  value?: string;
}

export interface PersonaInteractionQuestion {
  id?: string;
  text?: string;
  prompt?: string;
  header?: string;
  options?: PersonaInteractionOption[];
  multi_select?: boolean;
  multiSelect?: boolean;
  secret?: boolean;
}

export interface PersonaHubInteraction {
  id?: string;
  interaction_id?: string;
  kind?: string;
  type?: string;
  title?: string;
  message?: string;
  tool_name?: string;
  tool_use_id?: string;
  input_preview?: string;
  inputPreview?: string;
  input?: unknown;
  options?: PersonaInteractionOption[];
  questions?: PersonaInteractionQuestion[];
  allow_always?: boolean;
  allowAlways?: boolean;
  default_deny?: boolean;
  defaultDeny?: boolean;
  expires_at?: number;
  expiresAt?: number;
  risk?: {
    writes?: boolean;
    network?: boolean;
    elevated?: boolean;
  };
}

export interface PersonaHubItem {
  id: string;
  seq: number;
  ts?: string | number;
  role?: string;
  kind?: string;
  text?: string;
  delta?: string;
  final?: boolean;
  client_msg_id?: string;
  queued?: boolean;
  full_size?: number;
  tool_use_id?: string;
  tool_name?: string;
  tool_server?: string;
  title?: string;
  status?: string;
  input?: unknown;
  input_summary?: string;
  output?: unknown;
  is_error?: boolean;
  interaction_id?: string;
  interaction?: PersonaHubInteraction;
  from?: string;
  injected?: unknown;
  source?: unknown;
}

export interface PersonaFetchItemsResult {
  items: PersonaHubItem[];
  complete: boolean;
  lastSeq: number;
}

export interface PersonaProbeResult {
  version: string;
  caps: HarnessCaps;
  capabilities?: Record<string, unknown>;
}

export interface PersonaHubClientOptions {
  baseUrl: string;
  /** Scoped API/device token with agents.read & agents.control. Never logged. */
  token: string;
  timeoutMs?: number;
  fetch?: typeof globalThis.fetch;
}

export interface ResolveInteractionOptions {
  /** Hint for selecting `/choose` vs `/resolve` when answering a question/choice interaction. */
  kind?: 'approval' | 'choice' | 'question' | string;
}

/** Error returned when a Persona Hub HTTP call fails. Never carries credentials. */
export class PersonaHubError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly delivered?: string;

  constructor(message: string, opts: { status: number; code?: string; delivered?: string }) {
    super(message);
    this.name = 'PersonaHubError';
    this.status = opts.status;
    this.code = opts.code;
    this.delivered = opts.delivered;
  }
}

const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_ITEM_PAGES = 50;

/** Derive a deterministic UUID-shaped v5 operation id over SHA-1 for `X-Persona-Op-Id`. */
export function deriveOpId(seed: string): string {
  const sum = createHash('sha1').update(`agents-io/${seed}`).digest();
  const b = Buffer.from(sum.subarray(0, 16));
  b[6] = (b[6]! & 0x0f) | 0x50;
  b[8] = (b[8]! & 0x3f) | 0x80;
  const hex = b.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export function sessionApiPath(machineId: string, sessionId: string): string {
  return `/api/v1/sessions/${encodeURIComponent(machineId)}/${encodeURIComponent(sessionId)}`;
}

/** Map a protocol `Decision` to the Hub interaction endpoint and JSON body. */
export function mapDecisionToHubRequest(
  decision: Decision,
  opts?: ResolveInteractionOptions,
): { endpoint: 'resolve' | 'choose'; body: Record<string, unknown> } {
  switch (decision.kind) {
    case 'allow_once':
      return { endpoint: 'resolve', body: { decision: 'allow_once', approved: true } };
    case 'allow_session':
      return {
        endpoint: 'resolve',
        body: {
          decision: 'allow_session',
          approved: true,
          ...(decision.updatedPermissions !== undefined ? { updated_permissions: decision.updatedPermissions } : {}),
        },
      };
    case 'deny':
      return {
        endpoint: 'resolve',
        body: {
          decision: 'deny',
          approved: false,
          ...(decision.message !== undefined ? { message: decision.message } : {}),
        },
      };
    case 'answer': {
      const entries = Object.values(decision.answers);
      const first = entries[0];
      const choice = typeof first === 'string' ? first : Array.isArray(first) ? first[0] : undefined;
      const useChoose = opts?.kind === 'choice' || opts?.kind === 'question';
      if (useChoose) {
        return {
          endpoint: 'choose',
          body: {
            answers: decision.answers,
            ...(choice !== undefined ? { choice } : {}),
          },
        };
      }
      return {
        endpoint: 'resolve',
        body: {
          decision: 'answer',
          answers: decision.answers,
          ...(choice !== undefined ? { choice } : {}),
        },
      };
    }
    case 'native': {
      const payload =
        decision.payload && typeof decision.payload === 'object' && !Array.isArray(decision.payload)
          ? (decision.payload as Record<string, unknown>)
          : { payload: decision.payload };
      return { endpoint: 'resolve', body: payload };
    }
  }
}

interface HttpResult {
  status: number;
  json?: Record<string, unknown>;
  rawText: string;
}

/** HTTP client for the Persona Hub v1 API. */
export class PersonaHubClient {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof globalThis.fetch;

  constructor(opts: PersonaHubClientOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, '');
    this.token = opts.token;
    this.timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.fetchImpl = opts.fetch ?? globalThis.fetch;
  }

  private async request(
    method: 'GET' | 'POST',
    path: string,
    opts?: {
      query?: Record<string, string | number | undefined>;
      headers?: Record<string, string>;
      body?: unknown;
      signal?: AbortSignal;
    },
  ): Promise<HttpResult> {
    const url = new URL(this.baseUrl + path);
    if (opts?.query) {
      for (const [k, v] of Object.entries(opts.query)) {
        if (v !== undefined) url.searchParams.set(k, String(v));
      }
    }
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.token}`,
      ...opts?.headers,
    };
    let serialized: string | undefined;
    if (opts?.body !== undefined) {
      headers['Content-Type'] = 'application/json';
      serialized = JSON.stringify(opts.body);
    }
    const timeoutSignal = AbortSignal.timeout(this.timeoutMs);
    const signal = opts?.signal ? AbortSignal.any([opts.signal, timeoutSignal]) : timeoutSignal;
    const resp = await this.fetchImpl(url.toString(), {
      method,
      headers,
      ...(serialized !== undefined ? { body: serialized } : {}),
      signal,
    });
    const rawText = await resp.text();
    let json: Record<string, unknown> | undefined;
    if (rawText.trim()) {
      try {
        const parsed: unknown = JSON.parse(rawText);
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
          json = parsed as Record<string, unknown>;
        }
      } catch {
        // Non-JSON response body; keep rawText for error diagnostics.
      }
    }
    return { status: resp.status, json, rawText };
  }

  private toError(path: string, res: HttpResult): PersonaHubError {
    const code = typeof res.json?.code === 'string' ? res.json.code : undefined;
    const delivered = typeof res.json?.delivered === 'string' ? res.json.delivered : undefined;
    const detail = typeof res.json?.error === 'string' ? res.json.error : code ?? `HTTP ${res.status}`;
    return new PersonaHubError(`persona hub ${path} failed (${res.status}): ${detail}`, {
      status: res.status,
      code,
      delivered,
    });
  }

  /**
   * Check Hub reachability, auth validity, and capabilities.
   * Calls `GET /api/v1/assistant/capabilities` first and falls back to `GET /api/v1/sessions?summary=1` on 404.
   */
  async probe(signal?: AbortSignal): Promise<PersonaProbeResult> {
    const capsRes = await this.request('GET', '/api/v1/assistant/capabilities', { signal });
    if (capsRes.status === 401 || capsRes.status === 403) {
      throw this.toError('/api/v1/assistant/capabilities', capsRes);
    }
    if (capsRes.status >= 200 && capsRes.status < 300) {
      const version = extractVersion(capsRes.json) ?? 'persona-hub';
      return {
        version,
        caps: { ...PERSONA_HARNESS_CAPS },
        ...(capsRes.json ? { capabilities: capsRes.json } : {}),
      };
    }
    if (capsRes.status === 404) {
      const listRes = await this.request('GET', '/api/v1/sessions', {
        query: { summary: '1' },
        signal,
      });
      if (listRes.status < 200 || listRes.status >= 300) {
        throw this.toError('/api/v1/sessions', listRes);
      }
      const version = extractVersion(listRes.json) ?? 'persona-hub';
      return {
        version,
        caps: { ...PERSONA_HARNESS_CAPS },
      };
    }
    throw this.toError('/api/v1/assistant/capabilities', capsRes);
  }

  /** Start a new session on a target machine via `POST /api/v1/sessions` with `X-Persona-Op-Id`. */
  async startSession(params: PersonaStartSessionParams, signal?: AbortSignal): Promise<PersonaSessionRef> {
    const body: Record<string, unknown> = {
      machine_id: params.machineId,
      launcher: params.launcher,
    };
    if (params.cwd) body.cwd = params.cwd;
    if (params.prompt !== undefined) body.prompt = params.prompt;
    if (params.clientMsgId) body.client_msg_id = params.clientMsgId;
    if (params.model) body.model = params.model;
    if (params.effort) body.effort = params.effort;
    if (params.permissionMode) body.permission_mode = params.permissionMode;
    if (params.host) body.host = params.host;
    if (params.speed) body.speed = params.speed;

    const res = await this.request('POST', '/api/v1/sessions', {
      headers: { 'X-Persona-Op-Id': params.opId },
      body,
      signal,
    });
    if (res.status < 200 || res.status >= 300) {
      throw this.toError('/api/v1/sessions', res);
    }
    const sessObj =
      res.json?.session && typeof res.json.session === 'object' && !Array.isArray(res.json.session)
        ? (res.json.session as Record<string, unknown>)
        : res.json;
    const sessionId = typeof sessObj?.session_id === 'string' ? sessObj.session_id : '';
    const machineId =
      typeof sessObj?.machine_id === 'string' && sessObj.machine_id ? sessObj.machine_id : params.machineId;
    if (!sessionId) {
      throw new PersonaHubError('persona hub /api/v1/sessions succeeded without returning session_id', {
        status: res.status,
      });
    }
    return { machineId, sessionId };
  }

  /**
   * Send a message into an active session (`POST /api/v1/sessions/{mid}/{sid}/messages`).
   * Never sends caller-declared `kind` in `provenance`.
   */
  async sendMessage(
    machineId: string,
    sessionId: string,
    payload: PersonaSendMessagePayload,
    signal?: AbortSignal,
  ): Promise<PersonaSendMessageResult> {
    const path = `${sessionApiPath(machineId, sessionId)}/messages`;
    const body: Record<string, unknown> = {
      text: payload.text,
      client_msg_id: payload.client_msg_id,
    };
    if (payload.provenance) {
      const prov: Record<string, unknown> = {};
      if (payload.provenance.reply_to !== undefined) prov.reply_to = payload.provenance.reply_to;
      if (payload.provenance.chain_id !== undefined) prov.chain_id = payload.provenance.chain_id;
      if (payload.provenance.hop !== undefined) prov.hop = payload.provenance.hop;
      if (payload.provenance.channel !== undefined) {
        prov.channel = {
          id: payload.provenance.channel.id,
          kind: payload.provenance.channel.kind,
          ...(payload.provenance.channel.name !== undefined ? { name: payload.provenance.channel.name } : {}),
        };
      }
      if (Object.keys(prov).length > 0) {
        body.provenance = prov;
      }
    }
    const res = await this.request('POST', path, { body, signal });
    const delivered = typeof res.json?.delivered === 'string' ? res.json.delivered : undefined;
    const code = typeof res.json?.code === 'string' ? res.json.code : undefined;
    if (res.status < 200 || res.status >= 300) {
      throw this.toError(path, res);
    }
    return {
      status: res.status,
      delivered,
      code,
      kept: res.status === 202 && delivered === 'later',
      raw: res.json,
    };
  }

  /** Interrupt the active turn of a session (`POST /api/v1/sessions/{mid}/{sid}/interrupt`). */
  async interrupt(machineId: string, sessionId: string, signal?: AbortSignal): Promise<void> {
    const path = `${sessionApiPath(machineId, sessionId)}/interrupt`;
    const res = await this.request('POST', path, { body: {}, signal });
    if (res.status < 200 || res.status >= 300) {
      throw this.toError(path, res);
    }
  }

  /** Resolve a pending interaction via `POST /api/v1/interactions/{id}/resolve` or `/choose`. */
  async resolveInteraction(
    interactionId: string,
    decision: Decision,
    opts?: ResolveInteractionOptions,
    signal?: AbortSignal,
  ): Promise<void> {
    const mapped = mapDecisionToHubRequest(decision, opts);
    const base = `/api/v1/interactions/${encodeURIComponent(interactionId)}`;
    const primaryPath = `${base}/${mapped.endpoint}`;
    const res = await this.request('POST', primaryPath, { body: mapped.body, signal });
    if (res.status >= 200 && res.status < 300) return;
    // If `/choose` is not implemented on the Hub, fall back gracefully to `/resolve`.
    if (mapped.endpoint === 'choose' && (res.status === 404 || res.status === 405)) {
      const fallbackPath = `${base}/resolve`;
      const fallbackRes = await this.request('POST', fallbackPath, {
        body: { decision: 'answer', ...mapped.body },
        signal,
      });
      if (fallbackRes.status >= 200 && fallbackRes.status < 300) return;
      throw this.toError(fallbackPath, fallbackRes);
    }
    throw this.toError(primaryPath, res);
  }

  /**
   * Fetch transcript items strictly after `afterSeq`, following `more_after` pagination
   * (`GET /api/v1/sessions/{mid}/{sid}/items?after_seq=N&lazy_images=1`).
   */
  async fetchItems(
    machineId: string,
    sessionId: string,
    afterSeq: number,
    signal?: AbortSignal,
  ): Promise<PersonaFetchItemsResult> {
    const path = `${sessionApiPath(machineId, sessionId)}/items`;
    const all: PersonaHubItem[] = [];
    let cursor = afterSeq;
    for (let page = 0; page < MAX_ITEM_PAGES; page++) {
      const res = await this.request('GET', path, {
        query: { after_seq: cursor, lazy_images: '1' },
        signal,
      });
      if (res.status < 200 || res.status >= 300) {
        throw this.toError(path, res);
      }
      const rawItems = Array.isArray(res.json?.items) ? (res.json.items as PersonaHubItem[]) : [];
      const moreAfter = res.json?.more_after === true;
      for (const item of rawItems) {
        all.push(item);
        if (typeof item.seq === 'number' && item.seq > cursor) {
          cursor = item.seq;
        }
      }
      if (!moreAfter || rawItems.length === 0) {
        return { items: all, complete: true, lastSeq: cursor };
      }
    }
    return { items: all, complete: false, lastSeq: cursor };
  }

  /** Fetch the full text of a truncated transcript item (`GET /api/v1/sessions/{mid}/{sid}/items/{id}/full`). */
  async fetchFullItem(machineId: string, sessionId: string, itemId: string, signal?: AbortSignal): Promise<string> {
    const path = `${sessionApiPath(machineId, sessionId)}/items/${encodeURIComponent(itemId)}/full`;
    const res = await this.request('GET', path, { signal });
    if (res.status < 200 || res.status >= 300) {
      throw this.toError(path, res);
    }
    return typeof res.json?.text === 'string' ? res.json.text : '';
  }

  /** Query session summary status (`GET /api/v1/sessions?machine_id=...&session_id=...&summary=1`). */
  async getSession(
    machineId: string,
    sessionId: string,
    signal?: AbortSignal,
  ): Promise<PersonaSessionRow | undefined> {
    let res = await this.request('GET', '/api/v1/sessions', {
      query: { machine_id: machineId, session_id: sessionId, summary: '1' },
      signal,
    });
    if (
      res.status >= 400 &&
      res.status < 500 &&
      res.status !== 401 &&
      res.status !== 403 &&
      res.status !== 429
    ) {
      // Fallback for older hubs that do not accept filter query params.
      res = await this.request('GET', '/api/v1/sessions', { signal });
    }
    if (res.status < 200 || res.status >= 300) {
      throw this.toError('/api/v1/sessions', res);
    }
    const sessions = Array.isArray(res.json?.sessions) ? (res.json.sessions as PersonaSessionRow[]) : [];
    return sessions.find((s) => s.machine_id === machineId && s.session_id === sessionId);
  }
}

function extractVersion(json: Record<string, unknown> | undefined): string | undefined {
  if (!json) return undefined;
  if (typeof json.version === 'string' && json.version.trim()) return json.version.trim();
  if (typeof json.hub_version === 'string' && json.hub_version.trim()) return json.hub_version.trim();
  return undefined;
}
