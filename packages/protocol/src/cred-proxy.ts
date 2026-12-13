import { randomBytes } from 'node:crypto';
import { lookup as dnsLookupDefault, type LookupAddress, type LookupOneOptions, type LookupOptions } from 'node:dns';
import {
  createServer,
  request as httpRequest,
  type ClientRequest,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import { request as httpsRequest } from 'node:https';
import { isIP, isIPv4, isIPv6 } from 'node:net';
import { Type, type Static } from '@sinclair/typebox';
import type { BodyOf, HarnessEvent } from './events.js';
import type { HarnessAdapter, HarnessSession } from './harness.js';
import type { InputRecord } from './inbound.js';
import type { Decision } from './requests.js';
import type { RunSpec } from './run.js';
import {
  isValidSecretName,
  resolveSecretsDir,
  SECRET_NAME_PATTERN,
  SecretStore,
  SecretStoreError,
} from './secret-store.js';
import { errors as schemaErrors } from './validate.js';

/*
 * Per-session loopback HTTP credential proxy (docs/design/cred-proxy).
 * Plain HTTP on `127.0.0.1:0` (both standard forward-proxy `HTTP_PROXY` and direct `/forward/`
 * via `AIO_CRED_PROXY`), re-originating matched requests to `https://` (default) or explicit
 * `http://` with header injection from `SecretStore`. Zero external dependencies and zero vendor
 * coupling.
 */

export const CRED_RULE_ID_PATTERN = '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$';
export const HTTP_HEADER_TOKEN_PATTERN = "^[!#$%&'*+\\-.^_`|~0-9A-Za-z]+$";

export const DEFAULT_UPSTREAM_TIMEOUT_MS = 60_000;
export const DEFAULT_MAX_REQUEST_BYTES = 10_485_760;
export const DEFAULT_MAX_PENDING_APPROVALS = 16;
export const DEFAULT_APPROVAL_TIMEOUT_MS = 300_000;
export const CRED_PROXY_RECENT_IDS_MAX = 1024;

export const CredentialRuleSchema = Type.Object(
  {
    /** Optional unique rule ID within the instance (defaults to `rule-<index>`). */
    id: Type.Optional(Type.String({ pattern: CRED_RULE_ID_PATTERN })),
    /** Exact target host: ASCII hostname, IPv4, or bracketed IPv6 `[...]` (no port, no wildcards in v1). */
    host: Type.String({ minLength: 1, maxLength: 253 }),
    /** Optional target port (1..65535); matched per exact port-matching matrix. */
    port: Type.Optional(Type.Integer({ minimum: 1, maximum: 65535 })),
    /** Normalized path prefix starting with `/` (default `'/'`). Segment-boundary matched. */
    pathPrefix: Type.Optional(Type.String({ pattern: '^/' })),
    /** Optional HTTP method allowlist (uppercase ASCII; `CONNECT` and `TRACE` always forbidden). */
    methods: Type.Optional(Type.Array(Type.String({ pattern: '^[A-Z]{2,16}$' }), { minItems: 1 })),
    /** Header to inject (default `'Authorization'`; hop-by-hop & framing headers rejected at config load). */
    header: Type.Optional(Type.String({ pattern: HTTP_HEADER_TOKEN_PATTERN, maxLength: 128 })),
    /** Header value template containing `{secret}` exactly once (default `'{secret}'`). */
    template: Type.Optional(Type.String({ minLength: 8, maxLength: 128 })),
    /** Named secret in this machine's secret store (never a literal value). */
    secret: Type.String({ pattern: SECRET_NAME_PATTERN }),
    /** Upstream scheme for matched requests (default `'https'`). */
    upstream: Type.Optional(Type.Union([Type.Literal('https'), Type.Literal('http')])),
    /** `'never'` (default): inject immediately; `'ask'`: open an ordinary `request.opened` approval first. */
    approval: Type.Optional(Type.Union([Type.Literal('never'), Type.Literal('ask')])),
    /** Optional narrowing: active only while the turn runs one of these profile names. */
    profiles: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 1 })),
  },
  { additionalProperties: false },
);
export type CredentialRule = Static<typeof CredentialRuleSchema>;

export const HarnessCredentialsSchema = Type.Object(
  {
    /** Optional override for this machine's secret store directory. */
    storeDir: Type.Optional(Type.String({ minLength: 1 })),
    /** Ordered rules; first matching rule wins (at most one secret injected per request). */
    rules: Type.Array(CredentialRuleSchema, { minItems: 1, maxItems: 128 }),
    /** Max ms waiting for `approval: 'ask'` before failing closed with 504 (default 300_000). */
    approvalTimeoutMs: Type.Optional(Type.Integer({ minimum: 1_000, maximum: 3_600_000 })),
    /**
     * Allow unmatched `HTTP_PROXY` passthrough to loopback / RFC1918 / ULA addresses (default `false`).
     * Active proxy ports and cloud metadata/link-local ranges are ALWAYS blocked even when `true`.
     */
    allowUnmatchedPrivate: Type.Optional(Type.Boolean()),
  },
  { additionalProperties: false },
);
export type HarnessCredentials = Static<typeof HarnessCredentialsSchema>;

const FORBIDDEN_INJECT_HEADERS = new Set([
  'host',
  'content-length',
  'transfer-encoding',
  'connection',
  'keep-alive',
  'proxy-connection',
  'proxy-authorization',
  'proxy-authenticate',
  'te',
  'trailers',
  'upgrade',
  'expect',
]);

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailers',
  'transfer-encoding',
  'upgrade',
]);

const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);

/** Process-local registry of bound loopback credential proxy ports to block cross-session pivoting. */
export const activeProxyPorts = new Set<number>();

interface ParsedAuthority {
  /** Lowercase authority host, bracketed when IPv6 (`[...]` or hostname/IPv4). */
  host: string;
  /** Bare host suitable for `net.isIP`, SNI, and `http.request({ host })` (no brackets for IPv6). */
  bareHost: string;
  explicitPort?: number;
}

const ASCII_CONTROL_OR_SPACE = /[\x00-\x20\x7f]/;
const INVALID_HEADER_VALUE_RE = /[^\t\x20-\x7e]/;
const HOSTNAME_LABEL = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

function isValidAsciiHostname(name: string): boolean {
  if (!name || name.length > 253) return false;
  if (name.startsWith('.') || name.endsWith('.') || name.includes('..')) return false;
  const labels = name.split('.');
  if (labels.every((l) => /^[0-9]+$/.test(l))) {
    // All-numeric dotted labels must be valid IPv4 (checked separately); reject things like 999.999.999.999.
    return false;
  }
  return labels.every((l) => HOSTNAME_LABEL.test(l));
}

function parseAuthority(raw: string): ParsedAuthority | undefined {
  if (!raw || ASCII_CONTROL_OR_SPACE.test(raw) || /[@/?#\\/%]/.test(raw)) return undefined;
  if (raw.startsWith('[')) {
    const m = /^\[([0-9a-fA-F:.]+)\](?::([1-9][0-9]{0,4}))?$/.exec(raw);
    if (!m) return undefined;
    const addr = m[1]!;
    if (!isIPv6(addr)) return undefined;
    let explicitPort: number | undefined;
    if (m[2] !== undefined) {
      explicitPort = Number(m[2]);
      if (!Number.isInteger(explicitPort) || explicitPort < 1 || explicitPort > 65535) return undefined;
    }
    const bareHost = addr.toLowerCase();
    return { host: `[${bareHost}]`, bareHost, explicitPort };
  }

  const m = /^([^:\[\]/\s@]+)(?::([1-9][0-9]{0,4}))?$/.exec(raw);
  if (!m) return undefined;
  const name = m[1]!;
  let explicitPort: number | undefined;
  if (m[2] !== undefined) {
    explicitPort = Number(m[2]);
    if (!Number.isInteger(explicitPort) || explicitPort < 1 || explicitPort > 65535) return undefined;
  }
  const bareHost = name.toLowerCase();
  if (!isIPv4(bareHost) && !isValidAsciiHostname(bareHost)) return undefined;
  return { host: bareHost, bareHost, explicitPort };
}

/** Parse and normalize a configured rule host (no port suffix, no wildcards, lowercase). */
export function parseRuleHost(rawHost: string): { host: string; bareHost: string } {
  if (!rawHost || ASCII_CONTROL_OR_SPACE.test(rawHost) || /[@/?#\\/%]/.test(rawHost)) {
    throw new TypeError(`invalid credential rule host "${rawHost}"`);
  }
  if (rawHost.startsWith('[')) {
    const m = /^\[([0-9a-fA-F:.]+)\]$/.exec(rawHost);
    if (!m || !isIPv6(m[1]!)) {
      throw new TypeError(`invalid credential rule IPv6 host "${rawHost}"`);
    }
    const bareHost = m[1]!.toLowerCase();
    return { host: `[${bareHost}]`, bareHost };
  }
  if (rawHost.includes(':') || rawHost.includes('[') || rawHost.includes(']')) {
    throw new TypeError(`invalid credential rule host "${rawHost}" (ports and unbracketed IPv6 are not allowed in host)`);
  }
  const bareHost = rawHost.toLowerCase();
  if (!isIPv4(bareHost) && !isValidAsciiHostname(bareHost)) {
    throw new TypeError(`invalid credential rule host "${rawHost}"`);
  }
  return { host: bareHost, bareHost };
}

function normalizeRulePathPrefix(rawPrefix: string | undefined): string {
  const raw = rawPrefix ?? '/';
  if (!raw.startsWith('/')) {
    throw new TypeError(`invalid pathPrefix "${raw}": must start with /`);
  }
  if (/[?#\\%\s\x00-\x1f\x7f]/.test(raw) || raw.includes('//')) {
    throw new TypeError(`invalid pathPrefix "${raw}": disallowed characters or empty segments`);
  }
  const trimmed = raw.length > 1 && raw.endsWith('/') ? raw.slice(0, -1) : raw;
  const segs = trimmed.split('/').slice(1);
  if (segs.some((s) => s === '.' || s === '..' || (trimmed !== '/' && s === ''))) {
    throw new TypeError(`invalid pathPrefix "${raw}": dot or empty path segments are not allowed`);
  }
  return trimmed;
}

/**
 * Validate and normalize a `HarnessCredentials` configuration object.
 * Throws `TypeError` on schema or semantic violations.
 */
export function validateCredentialsConfig(raw: unknown): HarnessCredentials {
  const errs = schemaErrors(HarnessCredentialsSchema, raw);
  if (errs.length > 0) {
    throw new TypeError(`invalid credentials config: ${errs.slice(0, 5).join('; ')}`);
  }
  const cfg = raw as HarnessCredentials;
  const seenIds = new Set<string>();
  const normalizedRules: CredentialRule[] = [];

  for (let i = 0; i < cfg.rules.length; i++) {
    const r = cfg.rules[i]!;
    const id = r.id ?? `rule-${i}`;
    if (seenIds.has(id)) {
      throw new TypeError(`duplicate credential rule id "${id}"`);
    }
    seenIds.add(id);

    const { host } = parseRuleHost(r.host);
    const pathPrefix = normalizeRulePathPrefix(r.pathPrefix);
    const header = r.header ?? 'Authorization';
    if (FORBIDDEN_INJECT_HEADERS.has(header.toLowerCase())) {
      throw new TypeError(`credential rule "${id}": forbidden header "${header}"`);
    }

    if (!isValidSecretName(r.secret)) {
      throw new TypeError(`credential rule "${id}": invalid secret name "${r.secret}"`);
    }

    const template = r.template ?? '{secret}';
    if (INVALID_HEADER_VALUE_RE.test(template)) {
      throw new TypeError(`credential rule "${id}": template contains disallowed header characters`);
    }
    const firstMarker = template.indexOf('{secret}');
    if (firstMarker < 0 || template.indexOf('{secret}', firstMarker + 8) >= 0) {
      throw new TypeError(`credential rule "${id}": template must contain "{secret}" exactly once`);
    }

    if (r.methods?.some((m) => m === 'CONNECT' || m === 'TRACE')) {
      throw new TypeError(`credential rule "${id}": CONNECT and TRACE methods are forbidden`);
    }

    normalizedRules.push({
      ...r,
      id,
      host,
      pathPrefix,
    });
  }

  return {
    ...cfg,
    rules: normalizedRules,
  };
}

// ---- IPv4 / IPv6 SSRF & DNS-Rebinding Guards --------------------------------

function parseIpv4Octets(ip: string): [number, number, number, number] | undefined {
  if (!isIPv4(ip)) return undefined;
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return undefined;
  return parts as [number, number, number, number];
}

function parseIpv6Groups(rawIp: string): number[] | undefined {
  const zoneIdx = rawIp.indexOf('%');
  const ip = (zoneIdx >= 0 ? rawIp.slice(0, zoneIdx) : rawIp).toLowerCase();
  if (!isIPv6(ip)) return undefined;

  const halves = ip.split('::');
  if (halves.length > 2) return undefined;

  const parseSide = (side: string): number[] | undefined => {
    if (!side) return [];
    const tokens = side.split(':');
    const groups: number[] = [];
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i]!;
      if (tok.includes('.')) {
        if (i !== tokens.length - 1) return undefined;
        const v4 = parseIpv4Octets(tok);
        if (!v4) return undefined;
        groups.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
      } else {
        if (!/^[0-9a-f]{1,4}$/.test(tok)) return undefined;
        groups.push(parseInt(tok, 16));
      }
    }
    return groups;
  };

  if (halves.length === 1) {
    const groups = parseSide(halves[0]!);
    return groups && groups.length === 8 ? groups : undefined;
  }

  const left = parseSide(halves[0]!);
  const right = parseSide(halves[1]!);
  if (!left || !right) return undefined;
  const missing = 8 - left.length - right.length;
  if (missing < 1) return undefined;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

type UnwrappedIp =
  | { family: 4; octets: [number, number, number, number] }
  | { family: 6; groups: number[] };

function unwrapIp(addr: string): UnwrappedIp | undefined {
  const v4 = parseIpv4Octets(addr);
  if (v4) return { family: 4, octets: v4 };
  const g = parseIpv6Groups(addr);
  if (!g) return undefined;
  // Unwrap IPv4-mapped IPv6 (`::ffff:a.b.c.d` / `::ffff:xxxx:yyyy`) to IPv4.
  if (g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0xffff) {
    return {
      family: 4,
      octets: [g[6]! >> 8, g[6]! & 0xff, g[7]! >> 8, g[7]! & 0xff],
    };
  }
  return { family: 6, groups: g };
}

function isLoopbackOrUnspecifiedIp(ip: UnwrappedIp): boolean {
  if (ip.family === 4) {
    return ip.octets[0] === 127 || ip.octets[0] === 0;
  }
  const g = ip.groups;
  const prefixZero = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0 && g[6] === 0;
  return prefixZero && (g[7] === 0 || g[7] === 1);
}

function isMetadataOrLinkLocalIp(ip: UnwrappedIp): boolean {
  if (ip.family === 4) {
    const [a, b, c, d] = ip.octets;
    if (a === 169 && b === 254) return true;
    if (a === 100 && b === 100 && c === 100 && d === 200) return true;
    return false;
  }
  const g = ip.groups;
  if ((g[0]! & 0xffc0) === 0xfe80) return true; // fe80::/10 link-local
  if (
    g[0] === 0xfd00 &&
    g[1] === 0x0ec2 &&
    g[2] === 0 &&
    g[3] === 0 &&
    g[4] === 0 &&
    g[5] === 0 &&
    g[6] === 0 &&
    g[7] === 0x0254
  ) {
    return true; // fd00:ec2::254
  }
  return false;
}

function isPrivateOrReservedIp(ip: UnwrappedIp): boolean {
  if (isLoopbackOrUnspecifiedIp(ip) || isMetadataOrLinkLocalIp(ip)) return true;
  if (ip.family === 4) {
    const [a, b] = ip.octets;
    if (a === 10) return true; // 10.0.0.0/8
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
    if (a === 192 && b === 168) return true; // 192.168.0.0/16
    if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
    return false;
  }
  const g = ip.groups;
  return (g[0]! & 0xfe00) === 0xfc00; // fc00::/7 ULA
}

function isMetadataHostname(bareHost: string): boolean {
  return bareHost === 'metadata.google.internal' || bareHost.endsWith('.metadata.google.internal');
}

class ProxyPolicyError extends Error {
  override name = 'ProxyPolicyError';
  constructor(
    readonly statusCode: number,
    readonly reason: string,
    message: string,
  ) {
    super(message);
  }
}

// ---- Audit Formatter & Request Helpers --------------------------------------

function scrubControl(s: string): string {
  return s.replace(/[\x00-\x1f\x7f]/g, '');
}

export function formatCredProxyAudit(params: {
  outcome: 'injected' | 'approved' | 'denied' | 'timeout' | 'cancelled' | 'error';
  ruleId: string;
  secret: string;
  method: string;
  target: string;
  status?: number;
  requestId?: string;
  reason?: string;
}): string {
  const parts = [
    'cred-proxy',
    `outcome=${params.outcome}`,
    `rule=${scrubControl(params.ruleId)}`,
    `secret=${scrubControl(params.secret)}`,
    `method=${scrubControl(params.method)}`,
    `target=${scrubControl(params.target)}`,
    `status=${params.status !== undefined ? String(params.status) : '-'}`,
  ];
  if (params.requestId) parts.push(`requestId=${scrubControl(params.requestId)}`);
  if (params.reason) parts.push(`reason=${scrubControl(params.reason)}`);
  return parts.join(' ');
}

function sendPlainResponse(res: ServerResponse, statusCode: number, message: string): void {
  if (res.writableEnded || res.destroyed) return;
  if (!res.headersSent) {
    res.writeHead(statusCode, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Connection': 'close',
    });
  }
  res.end(`${message}\n`);
}

function collectOutboundHeaders(
  rawHeaders: readonly string[],
  opts: { hostAuthority: string; injectHeaderLower?: string },
): Record<string, string | string[]> {
  const connListed = new Set<string>();
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
    if (rawHeaders[i]!.toLowerCase() === 'connection') {
      for (const token of rawHeaders[i + 1]!.split(',')) {
        const t = token.trim().toLowerCase();
        if (t) connListed.add(t);
      }
    }
  }

  const out: Record<string, string | string[]> = Object.create(null) as Record<string, string | string[]>;
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
    const name = rawHeaders[i]!;
    const lower = name.toLowerCase();
    const val = rawHeaders[i + 1]!;
    if (HOP_BY_HOP_HEADERS.has(lower) || connListed.has(lower) || lower === 'host') continue;
    if (opts.injectHeaderLower && lower === opts.injectHeaderLower) continue;

    const existing = out[lower];
    if (existing === undefined) out[lower] = val;
    else if (Array.isArray(existing)) existing.push(val);
    else out[lower] = [existing, val];
  }
  out.host = opts.hostAuthority;
  return out;
}

function collectUpstreamResponseHeaders(rawHeaders: readonly string[]): Record<string, string | string[]> {
  const connListed = new Set<string>();
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
    if (rawHeaders[i]!.toLowerCase() === 'connection') {
      for (const token of rawHeaders[i + 1]!.split(',')) {
        const t = token.trim().toLowerCase();
        if (t) connListed.add(t);
      }
    }
  }

  const out: Record<string, string | string[]> = Object.create(null) as Record<string, string | string[]>;
  for (let i = 0; i + 1 < rawHeaders.length; i += 2) {
    const name = rawHeaders[i]!;
    const lower = name.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(lower) || connListed.has(lower)) continue;
    const val = rawHeaders[i + 1]!;
    const existing = out[lower];
    if (existing === undefined) out[lower] = val;
    else if (Array.isArray(existing)) existing.push(val);
    else out[lower] = [existing, val];
  }
  return out;
}

// ---- CredentialProxy ---------------------------------------------------------

interface NormalizedRule {
  id: string;
  host: string;
  port?: number;
  pathPrefix: string;
  methods?: readonly string[];
  header: string;
  headerLower: string;
  template: string;
  secret: string;
  upstream: 'https' | 'http';
  approval: 'never' | 'ask';
  profiles?: readonly string[];
}

interface PendingApproval {
  requestId: string;
  turnId?: string;
  rule: NormalizedRule;
  method: string;
  targetAuthority: string;
  rawPath: string;
  openedBody: BodyOf<'request.opened'>;
  timer: NodeJS.Timeout;
  resolve: (result: { kind: 'approved' } | { kind: 'denied' } | { kind: 'timeout' } | { kind: 'cancelled'; reason: string }) => void;
}

export type DnsLookupFn = (
  hostname: string,
  options: LookupOptions,
  callback: (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void,
) => void;

export interface CredentialProxyOptions {
  config: HarnessCredentials;
  store?: SecretStore;
  onEvent?: (event: HarnessEvent) => void;
  onDebugLog?: (message: string) => void;
  upstreamTimeoutMs?: number;
  maxRequestBytes?: number;
  maxPendingApprovals?: number;
  dnsLookup?: DnsLookupFn;
}

export class CredentialProxy {
  private readonly rules: NormalizedRule[];
  private readonly ruleHosts = new Set<string>();
  private readonly store: SecretStore;
  private readonly approvalTimeoutMs: number;
  private readonly allowUnmatchedPrivate: boolean;
  private readonly upstreamTimeoutMs: number;
  private readonly maxRequestBytes: number;
  private readonly maxPendingApprovals: number;
  private readonly dnsLookup: DnsLookupFn;
  private readonly onEvent?: (event: HarnessEvent) => void;
  private readonly onDebugLog?: (message: string) => void;
  private readonly eventListeners = new Set<(event: HarnessEvent) => void>();

  private server: Server | undefined;
  private boundPort = 0;
  private closed = false;
  private startPromise: Promise<{ port: number }> | undefined;
  private closePromise: Promise<void> | undefined;
  private activeTurnId: string | undefined;
  private activeProfile: string | undefined;

  private readonly pending = new Map<string, PendingApproval>();
  private readonly recentIds = new Map<string, 'answered' | 'settled'>();

  constructor(opts: CredentialProxyOptions) {
    const validated = validateCredentialsConfig(opts.config);
    this.store = opts.store ?? new SecretStore(resolveSecretsDir({ dir: validated.storeDir }));
    this.approvalTimeoutMs = validated.approvalTimeoutMs ?? DEFAULT_APPROVAL_TIMEOUT_MS;
    this.allowUnmatchedPrivate = validated.allowUnmatchedPrivate ?? false;
    this.upstreamTimeoutMs = opts.upstreamTimeoutMs ?? DEFAULT_UPSTREAM_TIMEOUT_MS;
    this.maxRequestBytes = opts.maxRequestBytes ?? DEFAULT_MAX_REQUEST_BYTES;
    this.maxPendingApprovals = opts.maxPendingApprovals ?? DEFAULT_MAX_PENDING_APPROVALS;
    this.dnsLookup = opts.dnsLookup ?? (dnsLookupDefault as unknown as DnsLookupFn);
    this.onEvent = opts.onEvent;
    this.onDebugLog = opts.onDebugLog;

    this.rules = validated.rules.map((r, i) => {
      const header = r.header ?? 'Authorization';
      const rule: NormalizedRule = {
        id: r.id ?? `rule-${i}`,
        host: r.host,
        port: r.port,
        pathPrefix: r.pathPrefix ?? '/',
        methods: r.methods,
        header,
        headerLower: header.toLowerCase(),
        template: r.template ?? '{secret}',
        secret: r.secret,
        upstream: r.upstream ?? 'https',
        approval: r.approval ?? 'never',
        profiles: r.profiles,
      };
      this.ruleHosts.add(rule.host);
      return rule;
    });
  }

  get port(): number {
    return this.boundPort;
  }

  subscribeEvents(listener: (event: HarnessEvent) => void): () => void {
    this.eventListeners.add(listener);
    return () => {
      this.eventListeners.delete(listener);
    };
  }

  private emit(ev: HarnessEvent): void {
    this.onEvent?.(ev);
    for (const listener of this.eventListeners) {
      listener(ev);
    }
  }

  async start(): Promise<{ port: number }> {
    if (this.closed) throw new Error('credential proxy is already closed');
    if (this.server && this.boundPort > 0) return { port: this.boundPort };
    if (this.startPromise) return this.startPromise;

    this.startPromise = (async () => {
      try {
        const server = createServer((req, res) => {
          void this.handleRequest(req, res).catch(() => {
            try {
              sendPlainResponse(res, 500, 'Internal Server Error');
            } catch {
              if (!res.destroyed) res.destroy();
            }
          });
        });
        server.on('connect', (_req, socket) => {
          socket.end('HTTP/1.1 405 Method Not Allowed\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
        });
        server.on('checkContinue', (_req, res) => {
          sendPlainResponse(res, 417, 'Expectation Failed');
        });
        server.on('checkExpectation', (_req, res) => {
          sendPlainResponse(res, 417, 'Expectation Failed');
        });

        await new Promise<void>((resolveStart, rejectStart) => {
          const onErr = (err: Error) => {
            server.off('listening', onListening);
            rejectStart(err);
          };
          const onListening = () => {
            server.off('error', onErr);
            resolveStart();
          };
          server.once('error', onErr);
          server.once('listening', onListening);
          server.listen(0, '127.0.0.1');
        });

        if (this.closed) {
          server.closeAllConnections?.();
          await new Promise<void>((resolveClose) => {
            server.close(() => resolveClose());
          });
          throw new Error('credential proxy is already closed');
        }

        const addr = server.address();
        if (!addr || typeof addr === 'string') {
          server.closeAllConnections?.();
          await new Promise<void>((resolveClose) => {
            server.close(() => resolveClose());
          });
          throw new Error('failed to determine loopback proxy port');
        }

        const boundPort = addr.port;
        this.server = server;
        this.boundPort = boundPort;
        activeProxyPorts.add(boundPort);

        server.on('error', (err) => {
          this.onDebugLog?.(`cred-proxy server error: ${err.message}`);
        });
        server.on('close', () => {
          activeProxyPorts.delete(boundPort);
          if (this.server === server) {
            this.server = undefined;
            this.boundPort = 0;
          }
        });

        return { port: boundPort };
      } finally {
        this.startPromise = undefined;
      }
    })();

    return this.startPromise;
  }

  async close(): Promise<void> {
    if (this.closePromise) return this.closePromise;

    this.closePromise = (async () => {
      if (!this.closed) {
        this.closed = true;
        for (const [requestId, entry] of [...this.pending.entries()]) {
          this.settlePending(requestId, 'settled', { kind: 'cancelled', reason: 'proxy_closed' }, entry);
        }
      }

      if (this.startPromise) {
        await this.startPromise.catch(() => undefined);
      }

      const p = this.boundPort;
      this.boundPort = 0;
      if (p > 0) activeProxyPorts.delete(p);

      const server = this.server;
      this.server = undefined;
      if (!server) return;

      server.closeAllConnections?.();
      await new Promise<void>((resolveClose) => {
        server.close(() => resolveClose());
      });
    })();

    return this.closePromise;
  }

  env(): Record<string, string> {
    if (this.boundPort <= 0 || this.closed) {
      throw new Error('credential proxy is not running');
    }
    const proxyUrl = `http://127.0.0.1:${this.boundPort}`;
    return {
      HTTP_PROXY: proxyUrl,
      http_proxy: proxyUrl,
      AIO_CRED_PROXY: proxyUrl,
    };
  }

  setTurn(turnId: string | undefined, profile?: string): void {
    this.activeTurnId = turnId;
    this.activeProfile = profile;
  }

  ownsRequest(requestId: string): boolean {
    return this.pending.has(requestId) || this.recentIds.has(requestId);
  }

  hasPending(requestId: string): boolean {
    return this.pending.has(requestId);
  }

  pendingTurnId(requestId: string): string | undefined {
    return this.pending.get(requestId)?.turnId;
  }

  wasAnswered(requestId: string): boolean {
    return !this.pending.has(requestId) && this.recentIds.get(requestId) === 'answered';
  }

  openRequests(): ReadonlyArray<BodyOf<'request.opened'>> {
    return [...this.pending.values()].map((p) => p.openedBody);
  }

  resolveApproval(requestId: string, decision: Decision): boolean {
    const entry = this.pending.get(requestId);
    if (!entry) return false;
    const outcome = decision.kind === 'allow_once' ? { kind: 'approved' as const } : { kind: 'denied' as const };
    this.settlePending(requestId, 'answered', outcome, entry);
    return true;
  }

  respond(requestId: string, decision: Decision): boolean {
    return this.resolveApproval(requestId, decision);
  }

  cancelTurn(turnId: string): void {
    for (const [requestId, entry] of [...this.pending.entries()]) {
      if (entry.turnId === turnId) {
        this.settlePending(requestId, 'settled', { kind: 'cancelled', reason: 'turn_cancelled' }, entry);
      }
    }
    if (this.activeTurnId === turnId) {
      this.activeTurnId = undefined;
      this.activeProfile = undefined;
    }
  }

  private rememberId(requestId: string, kind: 'answered' | 'settled'): void {
    this.recentIds.delete(requestId);
    this.recentIds.set(requestId, kind);
    while (this.recentIds.size > CRED_PROXY_RECENT_IDS_MAX) {
      const oldest = this.recentIds.keys().next().value;
      if (oldest === undefined) break;
      this.recentIds.delete(oldest);
    }
  }

  private settlePending(
    requestId: string,
    state: 'answered' | 'settled',
    outcome: { kind: 'approved' } | { kind: 'denied' } | { kind: 'timeout' } | { kind: 'cancelled'; reason: string },
    entry: PendingApproval,
  ): void {
    if (!this.pending.delete(requestId)) return;
    clearTimeout(entry.timer);
    this.rememberId(requestId, state);
    try {
      if (outcome.kind === 'timeout') {
        this.emit({
          ts: Date.now(),
          ...(entry.turnId ? { turnId: entry.turnId } : {}),
          level: 'primary',
          audience: 'approval',
          durability: 'durable',
          body: {
            t: 'request.resolved',
            requestId,
            decision: null,
            by: 'timeout',
            reason: 'approval_timeout',
          },
        });
        this.emitAudit({
          outcome: 'timeout',
          rule: entry.rule,
          method: entry.method,
          targetAuthority: entry.targetAuthority,
          rawPath: entry.rawPath,
          status: 504,
          requestId,
          reason: 'approval_timeout',
          turnId: entry.turnId,
        });
      } else if (outcome.kind === 'cancelled') {
        this.emit({
          ts: Date.now(),
          ...(entry.turnId ? { turnId: entry.turnId } : {}),
          level: 'primary',
          audience: 'approval',
          durability: 'durable',
          body: {
            t: 'request.resolved',
            requestId,
            decision: null,
            by: 'runtime_cancelled',
            reason: outcome.reason,
          },
        });
        this.emitAudit({
          outcome: 'cancelled',
          rule: entry.rule,
          method: entry.method,
          targetAuthority: entry.targetAuthority,
          rawPath: entry.rawPath,
          status: 503,
          requestId,
          reason: outcome.reason,
          turnId: entry.turnId,
        });
      }
    } finally {
      entry.resolve(outcome);
    }
  }

  private matchRule(
    targetAuth: ParsedAuthority,
    rawPath: string,
    method: string,
  ): { rule: NormalizedRule; upstreamPort: number } | undefined {
    for (const rule of this.rules) {
      if (rule.host !== targetAuth.host) continue;

      const defaultUpstreamPort = rule.upstream === 'https' ? 443 : 80;
      let upstreamPort: number;
      if (rule.port !== undefined) {
        const matches =
          targetAuth.explicitPort === rule.port ||
          (targetAuth.explicitPort === undefined && rule.port === defaultUpstreamPort);
        if (!matches) continue;
        upstreamPort = rule.port;
      } else {
        const matches =
          targetAuth.explicitPort === undefined || targetAuth.explicitPort === defaultUpstreamPort;
        if (!matches) continue;
        upstreamPort = defaultUpstreamPort;
      }

      if (
        rule.pathPrefix !== '/' &&
        rawPath !== rule.pathPrefix &&
        !rawPath.startsWith(`${rule.pathPrefix}/`)
      ) {
        continue;
      }

      if (rule.methods !== undefined && !rule.methods.includes(method)) continue;

      if (rule.profiles !== undefined) {
        if (this.activeProfile === undefined || !rule.profiles.includes(this.activeProfile)) continue;
      }

      return { rule, upstreamPort };
    }
    return undefined;
  }

  private checkAddressPolicy(addr: string, upstreamPort: number, isMatched: boolean): ProxyPolicyError | undefined {
    const ip = unwrapIp(addr);
    if (!ip) {
      return new ProxyPolicyError(403, 'invalid_ip', 'refused target address');
    }
    if (isLoopbackOrUnspecifiedIp(ip) && activeProxyPorts.has(upstreamPort)) {
      if (upstreamPort === this.boundPort) {
        return new ProxyPolicyError(508, 'proxy_loop', 'refused self proxy loop');
      }
      return new ProxyPolicyError(403, 'active_proxy_port', 'refused target active proxy port');
    }
    if (!isMatched) {
      if (isMetadataOrLinkLocalIp(ip)) {
        return new ProxyPolicyError(403, 'metadata_blocked', 'refused link-local or metadata address');
      }
      if (!this.allowUnmatchedPrivate && isPrivateOrReservedIp(ip)) {
        return new ProxyPolicyError(403, 'private_ip_blocked', 'refused private or loopback address');
      }
    }
    return undefined;
  }

  private checkLiteralHostPolicy(bareHost: string, upstreamPort: number, isMatched: boolean): ProxyPolicyError | undefined {
    if (!isMatched && isMetadataHostname(bareHost)) {
      return new ProxyPolicyError(403, 'metadata_blocked', 'refused metadata hostname');
    }
    if (isIP(bareHost) !== 0) {
      return this.checkAddressPolicy(bareHost, upstreamPort, isMatched);
    }
    return undefined;
  }

  private createSafeLookup(upstreamPort: number, isMatched: boolean) {
    return (
      hostname: string,
      options: number | LookupOneOptions | LookupOptions | undefined,
      callback: (err: NodeJS.ErrnoException | null, address: string | LookupAddress[], family?: number) => void,
    ) => {
      const lookupOpts: LookupOptions =
        typeof options === 'number'
          ? { family: options, verbatim: true }
          : { ...(options ?? {}), verbatim: true };

      if (!isMatched && isMetadataHostname(hostname.toLowerCase())) {
        callback(new ProxyPolicyError(403, 'metadata_blocked', 'refused metadata hostname') as NodeJS.ErrnoException, '');
        return;
      }
      if (isIP(hostname) !== 0) {
        const policyErr = this.checkAddressPolicy(hostname, upstreamPort, isMatched);
        if (policyErr) {
          callback(policyErr as NodeJS.ErrnoException, '');
          return;
        }
        const fam = isIP(hostname);
        if (lookupOpts.all) {
          callback(null, [{ address: hostname, family: fam }]);
        } else {
          callback(null, hostname, fam);
        }
        return;
      }

      this.dnsLookup(hostname, lookupOpts, (err, result, family) => {
        if (err) {
          callback(err, '');
          return;
        }
        if (Array.isArray(result)) {
          if (result.length === 0) {
            callback(new ProxyPolicyError(502, 'dns_empty', 'DNS returned no addresses') as NodeJS.ErrnoException, '');
            return;
          }
          for (const entry of result) {
            const policyErr = this.checkAddressPolicy(entry.address, upstreamPort, isMatched);
            if (policyErr) {
              callback(policyErr as NodeJS.ErrnoException, '');
              return;
            }
          }
          if (lookupOpts.all) {
            callback(null, result);
          } else {
            callback(null, result[0]!.address, result[0]!.family);
          }
          return;
        }
        const policyErr = this.checkAddressPolicy(result, upstreamPort, isMatched);
        if (policyErr) {
          callback(policyErr as NodeJS.ErrnoException, '');
          return;
        }
        const resolvedFamily = family ?? (isIP(result) || 4);
        if (lookupOpts.all) {
          callback(null, [{ address: result, family: resolvedFamily }]);
        } else {
          callback(null, result, resolvedFamily);
        }
      });
    };
  }

  private emitAudit(params: {
    outcome: 'injected' | 'approved' | 'denied' | 'timeout' | 'cancelled' | 'error';
    rule: NormalizedRule;
    method: string;
    targetAuthority: string;
    rawPath: string;
    status?: number;
    requestId?: string;
    reason?: string;
    turnId?: string;
  }): void {
    const cappedPath = params.rawPath.length > 256 ? params.rawPath.slice(0, 256) : params.rawPath;
    const message = formatCredProxyAudit({
      outcome: params.outcome,
      ruleId: params.rule.id,
      secret: params.rule.secret,
      method: params.method,
      target: `${params.rule.upstream}://${params.targetAuthority}${cappedPath}`,
      status: params.status,
      requestId: params.requestId,
      reason: params.reason,
    });
    this.emit({
      ts: Date.now(),
      ...(params.turnId ? { turnId: params.turnId } : {}),
      level: 'detail',
      audience: 'status',
      durability: 'durable',
      body: { t: 'notice', code: 'other', message },
    });
  }

  private async handleRequest(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      await this.handleRequestInner(req, res);
    } catch {
      try {
        sendPlainResponse(res, 500, 'Internal Server Error');
      } catch {
        if (!res.destroyed) res.destroy();
      }
    }
  }

  private async handleRequestInner(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const method = (req.method ?? '').toUpperCase();

    // 1. Method & Expect filter
    if (method === 'CONNECT' || method === 'TRACE') {
      sendPlainResponse(res, 405, 'Method Not Allowed');
      return;
    }

    // 2. Raw header smuggling audit (req.rawHeaders)
    let hostCount = 0;
    let hostHeader = '';
    let contentLengthCount = 0;
    let contentLengthVal: string | undefined;
    let transferEncodingCount = 0;

    for (let i = 0; i + 1 < req.rawHeaders.length; i += 2) {
      const name = req.rawHeaders[i]!;
      const value = req.rawHeaders[i + 1]!;
      if (/[\r\n\0]/.test(name) || /[\r\n\0]/.test(value)) {
        sendPlainResponse(res, 400, 'Bad Request');
        return;
      }
      const lower = name.toLowerCase();
      if (lower === 'expect') {
        sendPlainResponse(res, 417, 'Expectation Failed');
        return;
      }
      if (lower === 'host') {
        hostCount += 1;
        hostHeader = value;
      } else if (lower === 'content-length') {
        contentLengthCount += 1;
        contentLengthVal = value;
      } else if (lower === 'transfer-encoding') {
        transferEncodingCount += 1;
        if (value.trim().toLowerCase() !== 'chunked') {
          sendPlainResponse(res, 400, 'Bad Request');
          return;
        }
      }
    }

    if (hostCount !== 1) {
      sendPlainResponse(res, 400, 'Bad Request');
      return;
    }
    if (contentLengthCount > 1) {
      sendPlainResponse(res, 400, 'Bad Request');
      return;
    }
    if (contentLengthVal !== undefined) {
      if (contentLengthVal.includes(',') || !/^[0-9]+$/.test(contentLengthVal)) {
        sendPlainResponse(res, 400, 'Bad Request');
        return;
      }
    }
    if (transferEncodingCount > 1 || (contentLengthCount > 0 && transferEncodingCount > 0)) {
      sendPlainResponse(res, 400, 'Bad Request');
      return;
    }

    // 3. Raw req.url pre-validation BEFORE any URL parsing
    const rawUrl = req.url ?? '';
    if (!rawUrl || /[#\\\s\x00-\x1f\x7f]/.test(rawUrl)) {
      sendPlainResponse(res, 400, 'Bad Request');
      return;
    }
    const qIdx = rawUrl.indexOf('?');
    const rawBeforeQuery = qIdx >= 0 ? rawUrl.slice(0, qIdx) : rawUrl;
    const rawQuery = qIdx >= 0 ? rawUrl.slice(qIdx + 1) : undefined;

    let mode: 'proxy' | 'forward';
    let rawAuthority: string;
    let rawPath: string;

    if (/^http:\/\//i.test(rawBeforeQuery)) {
      mode = 'proxy';
      const rest = rawBeforeQuery.slice(7);
      const slashIdx = rest.indexOf('/');
      rawAuthority = slashIdx >= 0 ? rest.slice(0, slashIdx) : rest;
      rawPath = slashIdx >= 0 ? rest.slice(slashIdx) : '/';
    } else if (rawBeforeQuery.startsWith('/forward/')) {
      mode = 'forward';
      const hostAuth = parseAuthority(hostHeader);
      if (!hostAuth) {
        sendPlainResponse(res, 400, 'Bad Request');
        return;
      }
      const isLoopbackHost =
        hostAuth.bareHost === '127.0.0.1' || hostAuth.bareHost === 'localhost' || hostAuth.bareHost === '::1';
      if (!isLoopbackHost || hostAuth.explicitPort !== this.boundPort) {
        sendPlainResponse(res, 403, 'Forbidden');
        return;
      }
      const rest = rawBeforeQuery.slice('/forward/'.length);
      const slashIdx = rest.indexOf('/');
      rawAuthority = slashIdx >= 0 ? rest.slice(0, slashIdx) : rest;
      rawPath = slashIdx >= 0 ? rest.slice(slashIdx) : '/';
    } else {
      sendPlainResponse(res, 400, 'Bad Request');
      return;
    }

    if (!rawAuthority || rawAuthority.includes('@') || rawAuthority.includes('%')) {
      sendPlainResponse(res, 400, 'Bad Request');
      return;
    }
    const targetAuth = parseAuthority(rawAuthority);
    if (!targetAuth) {
      sendPlainResponse(res, 400, 'Bad Request');
      return;
    }

    if (mode === 'proxy') {
      const hostAuth = parseAuthority(hostHeader);
      if (!hostAuth) {
        sendPlainResponse(res, 400, 'Bad Request');
        return;
      }
      if (hostAuth.host !== targetAuth.host || (hostAuth.explicitPort ?? 80) !== (targetAuth.explicitPort ?? 80)) {
        sendPlainResponse(res, 400, 'Bad Request');
        return;
      }
    }

    const rawSegments = rawPath.split('/').slice(1);
    if (rawSegments.includes('..')) {
      sendPlainResponse(res, 400, 'Bad Request');
      return;
    }
    if (mode === 'forward' || this.ruleHosts.has(targetAuth.host)) {
      if (rawPath.includes('//') || rawSegments.some((s) => s === '.' || s === '..') || /%(?:2e|2f|5c|00)/i.test(rawPath)) {
        sendPlainResponse(res, 400, 'Bad Request');
        return;
      }
    }

    // 4. Rule matching
    const matched = this.matchRule(targetAuth, rawPath, method);
    if (mode === 'forward' && !matched) {
      sendPlainResponse(res, 403, 'Forbidden');
      return;
    }

    const upstreamScheme: 'https' | 'http' = matched ? matched.rule.upstream : 'http';
    const upstreamPort = matched ? matched.upstreamPort : (targetAuth.explicitPort ?? 80);
    const defaultUpstreamPort = upstreamScheme === 'https' ? 443 : 80;
    const targetAuthority =
      upstreamPort === defaultUpstreamPort ? targetAuth.host : `${targetAuth.host}:${upstreamPort}`;

    if (contentLengthVal !== undefined && Number(contentLengthVal) > this.maxRequestBytes) {
      sendPlainResponse(res, 413, 'Payload Too Large');
      return;
    }

    // Pause incoming stream before any async checks or approval waits (zero body buffering).
    req.pause();

    // Pre-check literal IP / activeProxyPorts / metadata hostname before approval prompt.
    const literalErr = this.checkLiteralHostPolicy(targetAuth.bareHost, upstreamPort, matched !== undefined);
    if (literalErr) {
      if (matched) {
        this.emitAudit({
          outcome: 'error',
          rule: matched.rule,
          method,
          targetAuthority,
          rawPath,
          status: literalErr.statusCode,
          reason: literalErr.reason,
          turnId: this.activeTurnId,
        });
      }
      sendPlainResponse(res, literalErr.statusCode, literalErr.message);
      return;
    }

    let requestId: string | undefined;
    let turnIdAtOpen = this.activeTurnId;

    if (matched && matched.rule.approval === 'ask') {
      if (this.pending.size >= this.maxPendingApprovals) {
        this.emitAudit({
          outcome: 'error',
          rule: matched.rule,
          method,
          targetAuthority,
          rawPath,
          status: 429,
          reason: 'too_many_pending',
          turnId: turnIdAtOpen,
        });
        sendPlainResponse(res, 429, 'Too Many Requests');
        return;
      }

      requestId = `cred:${matched.rule.id}:${randomBytes(8).toString('hex')}`;
      const now = Date.now();
      const cappedPath = rawPath.length > 256 ? rawPath.slice(0, 256) : rawPath;
      const openedBody: BodyOf<'request.opened'> = {
        t: 'request.opened',
        requestId,
        kind: 'permissions',
        title: `Use secret "${matched.rule.secret}" for ${method} ${targetAuth.host}${cappedPath}`,
        inputPreview: [
          `Rule: ${matched.rule.id}`,
          `Secret: ${matched.rule.secret}`,
          `Target: ${upstreamScheme}://${targetAuthority}${cappedPath}`,
          `Method: ${method}`,
          `Header: ${matched.rule.header}`,
        ].join('\n'),
        risk: {
          network: true,
          elevated: true,
          ...(MUTATING_METHODS.has(method) ? { writes: true } : {}),
        },
        allowedDecisions: ['allow_once', 'deny'],
        allowAlways: false,
        defaultDeny: true,
        requireHuman: true,
        expiresAt: now + this.approvalTimeoutMs + 30_000,
      };

      const decisionOutcome = await new Promise<
        { kind: 'approved' } | { kind: 'denied' } | { kind: 'timeout' } | { kind: 'cancelled'; reason: string }
      >((resolveApproval, rejectApproval) => {
        const onResClose = () => {
          if (!res.writableEnded) {
            const entry = this.pending.get(requestId!);
            if (entry) {
              this.settlePending(requestId!, 'settled', { kind: 'cancelled', reason: 'client_disconnected' }, entry);
            }
          }
        };

        const onReqError = () => {
          const entry = this.pending.get(requestId!);
          if (entry) {
            this.settlePending(requestId!, 'settled', { kind: 'cancelled', reason: 'client_stream_error' }, entry);
          }
        };

        const timer = setTimeout(() => {
          const entry = this.pending.get(requestId!);
          if (entry) {
            this.settlePending(requestId!, 'settled', { kind: 'timeout' }, entry);
          }
        }, this.approvalTimeoutMs);
        timer.unref?.();

        const entry: PendingApproval = {
          requestId: requestId!,
          turnId: turnIdAtOpen,
          rule: matched.rule,
          method,
          targetAuthority,
          rawPath,
          openedBody,
          timer,
          resolve: (resOutcome) => {
            res.off('close', onResClose);
            req.off('error', onReqError);
            resolveApproval(resOutcome);
          },
        };

        this.pending.set(requestId!, entry);
        res.on('close', onResClose);
        req.on('error', onReqError);

        try {
          this.emit({
            ts: now,
            ...(turnIdAtOpen ? { turnId: turnIdAtOpen } : {}),
            level: 'primary',
            audience: 'approval',
            durability: 'durable',
            body: openedBody,
          });
        } catch (err) {
          this.pending.delete(requestId!);
          clearTimeout(timer);
          res.off('close', onResClose);
          req.off('error', onReqError);
          rejectApproval(err);
        }
      });

      if (decisionOutcome.kind === 'denied') {
        this.emitAudit({
          outcome: 'denied',
          rule: matched.rule,
          method,
          targetAuthority,
          rawPath,
          status: 403,
          requestId,
          reason: 'denied',
          turnId: turnIdAtOpen,
        });
        sendPlainResponse(res, 403, 'Forbidden');
        return;
      }

      if (decisionOutcome.kind === 'timeout') {
        sendPlainResponse(res, 504, 'Gateway Timeout');
        return;
      }

      if (decisionOutcome.kind === 'cancelled') {
        sendPlainResponse(res, 503, 'Service Unavailable');
        return;
      }
    }

    // Read secret fresh on every matched request (after approval if required).
    let injectedHeaderValue: string | undefined;
    if (matched) {
      try {
        const secret = this.store.get(matched.rule.secret);
        if (INVALID_HEADER_VALUE_RE.test(secret)) {
          throw new SecretStoreError(`secret "${matched.rule.secret}" contains disallowed header characters`, 'invalid_value');
        }
        injectedHeaderValue = matched.rule.template.replace('{secret}', () => secret);
        if (INVALID_HEADER_VALUE_RE.test(injectedHeaderValue)) {
          throw new SecretStoreError(
            `rendered header for secret "${matched.rule.secret}" contains disallowed header characters`,
            'invalid_value',
          );
        }
      } catch (err) {
        const reason = err instanceof SecretStoreError ? err.problem : 'secret_error';
        this.emitAudit({
          outcome: 'error',
          rule: matched.rule,
          method,
          targetAuthority,
          rawPath,
          status: 502,
          requestId,
          reason,
          turnId: turnIdAtOpen,
        });
        sendPlainResponse(res, 502, `Bad Gateway: unavailable secret "${matched.rule.secret}" (${reason})`);
        return;
      }
    } else {
      this.onDebugLog?.(`cred-proxy passthrough method=${method} target=http://${targetAuthority}`);
    }

    const outboundHeaders = collectOutboundHeaders(req.rawHeaders, {
      hostAuthority: targetAuthority,
      injectHeaderLower: matched?.rule.headerLower,
    });
    if (matched && injectedHeaderValue !== undefined) {
      outboundHeaders[matched.rule.header] = injectedHeaderValue;
    }

    const upstreamPath = rawQuery !== undefined ? `${rawPath}?${rawQuery}` : rawPath;
    const reqFn = upstreamScheme === 'https' ? httpsRequest : httpRequest;

    let finished = false;
    let bodyBytes = 0;

    let proxyReq: ClientRequest;
    try {
      proxyReq = reqFn({
        host: targetAuth.bareHost,
        port: upstreamPort,
        method,
        path: upstreamPath,
        headers: outboundHeaders,
        agent: false,
        lookup: this.createSafeLookup(upstreamPort, matched !== undefined) as never,
        ...(upstreamScheme === 'https'
          ? {
              servername: isIP(targetAuth.bareHost) !== 0 ? undefined : targetAuth.bareHost,
              rejectUnauthorized: true,
            }
          : {}),
      });
    } catch {
      if (matched) {
        this.emitAudit({
          outcome: 'error',
          rule: matched.rule,
          method,
          targetAuthority,
          rawPath,
          status: 502,
          requestId,
          reason: 'upstream_request_error',
          turnId: turnIdAtOpen,
        });
      }
      sendPlainResponse(res, 502, 'Bad Gateway');
      return;
    }

    const cleanupStreams = () => {
      req.off('data', onReqData);
      req.off('end', onReqEnd);
      req.off('error', onReqError);
      proxyReq.off('drain', onProxyDrain);
      res.off('close', onClientClose);
    };

    const failUpstream = (status: number, msg: string, reason: string) => {
      if (finished) return;
      finished = true;
      cleanupStreams();
      proxyReq.destroy();
      if (matched) {
        this.emitAudit({
          outcome: 'error',
          rule: matched.rule,
          method,
          targetAuthority,
          rawPath,
          status,
          requestId,
          reason,
          turnId: turnIdAtOpen,
        });
      }
      sendPlainResponse(res, status, msg);
    };

    const onProxyDrain = () => {
      if (!finished) req.resume();
    };

    const onReqData = (chunk: Buffer) => {
      if (finished) return;
      bodyBytes += chunk.length;
      if (bodyBytes > this.maxRequestBytes) {
        req.pause();
        res.once('finish', () => {
          if (!req.destroyed) req.destroy();
        });
        failUpstream(413, 'Payload Too Large', 'request_too_large');
        return;
      }
      if (!proxyReq.write(chunk)) {
        req.pause();
      }
    };

    const onReqEnd = () => {
      if (!finished) proxyReq.end();
    };

    const onReqError = () => {
      failUpstream(400, 'Bad Request', 'client_stream_error');
    };

    const onClientClose = () => {
      if (!res.writableEnded && !finished) {
        finished = true;
        cleanupStreams();
        if (matched) {
          this.emitAudit({
            outcome: 'cancelled',
            rule: matched.rule,
            method,
            targetAuthority,
            rawPath,
            requestId,
            reason: 'client_disconnected',
            turnId: turnIdAtOpen,
          });
        }
        proxyReq.destroy();
      }
    };

    proxyReq.setTimeout(this.upstreamTimeoutMs, () => {
      failUpstream(504, 'Gateway Timeout', 'upstream_timeout');
    });

    proxyReq.on('error', (err) => {
      if (err instanceof ProxyPolicyError) {
        failUpstream(err.statusCode, err.message, err.reason);
        return;
      }
      failUpstream(502, 'Bad Gateway', 'upstream_error');
    });

    proxyReq.on('response', (upstreamRes) => {
      if (finished) {
        upstreamRes.resume();
        return;
      }
      finished = true;
      cleanupStreams();

      const status = upstreamRes.statusCode ?? 502;
      if (matched) {
        this.emitAudit({
          outcome: matched.rule.approval === 'ask' ? 'approved' : 'injected',
          rule: matched.rule,
          method,
          targetAuthority,
          rawPath,
          status,
          requestId,
          turnId: turnIdAtOpen,
        });
      }

      const respHeaders = collectUpstreamResponseHeaders(upstreamRes.rawHeaders);
      if (!req.complete) {
        respHeaders.connection = 'close';
      }
      if (!res.headersSent) {
        res.writeHead(status, respHeaders);
      }

      let idleTimer: NodeJS.Timeout | undefined;
      const clearIdleTimer = () => {
        if (idleTimer !== undefined) {
          clearTimeout(idleTimer);
          idleTimer = undefined;
        }
      };
      const onClientCloseAfterResponse = () => {
        clearIdleTimer();
        if (!res.writableEnded && !upstreamRes.destroyed) {
          upstreamRes.destroy();
        }
      };
      const cleanupUpstream = () => {
        clearIdleTimer();
        res.off('close', onClientCloseAfterResponse);
      };
      const resetIdleTimer = () => {
        clearIdleTimer();
        idleTimer = setTimeout(() => {
          cleanupUpstream();
          if (!upstreamRes.destroyed) upstreamRes.destroy();
          if (!res.writableEnded && !res.destroyed) res.destroy();
        }, this.upstreamTimeoutMs);
        idleTimer.unref?.();
      };

      res.on('close', onClientCloseAfterResponse);
      resetIdleTimer();
      upstreamRes.on('data', resetIdleTimer);
      upstreamRes.on('end', cleanupUpstream);
      upstreamRes.on('close', cleanupUpstream);
      upstreamRes.on('error', () => {
        cleanupUpstream();
        if (!res.writableEnded && !res.destroyed) res.destroy();
      });
      upstreamRes.pipe(res);
    });

    proxyReq.on('drain', onProxyDrain);
    res.on('close', onClientClose);
    req.on('data', onReqData);
    req.on('end', onReqEnd);
    req.on('error', onReqError);
    req.resume();
  }
}

// ---- Session Wrapper for In-Process Harnesses -------------------------------

class AsyncEventQueue<T> implements AsyncIterable<T> {
  private readonly buffer: T[] = [];
  private readonly waiters: Array<(result: IteratorResult<T>) => void> = [];
  private ended = false;
  private failure: unknown;

  push(item: T): void {
    if (this.ended) return;
    const waiter = this.waiters.shift();
    if (waiter) {
      waiter({ value: item, done: false });
      return;
    }
    this.buffer.push(item);
  }

  finish(err?: unknown): void {
    if (this.ended) return;
    this.ended = true;
    this.failure = err;
    while (this.waiters.length > 0) {
      const waiter = this.waiters.shift()!;
      if (err !== undefined) {
        // Error is surfaced by rejecting via next() override; store and reject below.
        waiter({ value: undefined as T, done: true });
      } else {
        waiter({ value: undefined as T, done: true });
      }
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: () => {
        if (this.buffer.length > 0) {
          return Promise.resolve({ value: this.buffer.shift()!, done: false });
        }
        if (this.ended) {
          if (this.failure !== undefined) {
            const err = this.failure;
            this.failure = undefined;
            return Promise.reject(err);
          }
          return Promise.resolve({ value: undefined as T, done: true });
        }
        return new Promise<IteratorResult<T>>((resolve, reject) => {
          this.waiters.push((res) => {
            if (res.done && this.failure !== undefined) {
              const err = this.failure;
              this.failure = undefined;
              reject(err);
              return;
            }
            resolve(res);
          });
        });
      },
      return: () => {
        this.finish();
        this.buffer.length = 0;
        return Promise.resolve({ value: undefined as T, done: true });
      },
    };
  }
}

export interface WrapSessionCredProxyOptions {
  ownAdapter?: Pick<HarnessAdapter, 'dispose'>;
  defaultProfile?: string;
}

/**
 * Wrap an in-process `HarnessSession` with a `CredentialProxy` (and optional per-open
 * `ownProcess` adapter):
 * - Merges proxy `request.opened`, `request.resolved`, and audit `notice` events into `events`.
 * - Drops any inner-session `request.opened` / `request.resolved` colliding with `proxy.ownsRequest`.
 * - Routes `respond(requestId, decision)` for proxy-owned requests to `proxy.respond(...)` and emits
 *   `request.resolved { by: { kind: 'host' } }` per `HarnessSession.respond` contract.
 * - Updates proxy turn/profile on `startTurn` (falling back to `defaultProfile`), cancels on
 *   `interrupt` / `turn.completed`, and unconditionally closes `proxy` and disposes `ownAdapter` on
 *   `close` or `inner.events` exit.
 */
export function wrapSessionWithCredProxy(
  inner: HarnessSession,
  proxy: CredentialProxy,
  ownAdapterOrOpts?: Pick<HarnessAdapter, 'dispose'> | WrapSessionCredProxyOptions,
  defaultProfile?: string,
): HarnessSession {
  let ownAdapter: Pick<HarnessAdapter, 'dispose'> | undefined;
  let resolvedDefaultProfile = defaultProfile;
  if (ownAdapterOrOpts) {
    if ('ownAdapter' in ownAdapterOrOpts || 'defaultProfile' in ownAdapterOrOpts) {
      const opts = ownAdapterOrOpts as WrapSessionCredProxyOptions;
      ownAdapter = opts.ownAdapter;
      resolvedDefaultProfile ??= opts.defaultProfile;
    } else {
      ownAdapter = ownAdapterOrOpts as Pick<HarnessAdapter, 'dispose'>;
    }
  }

  const queue = new AsyncEventQueue<HarnessEvent>();
  const unsubProxy = proxy.subscribeEvents((ev) => queue.push(ev));

  let disposePromise: Promise<void> | undefined;
  const disposeAll = () =>
    (disposePromise ??= (async () => {
      try {
        await proxy.close();
      } finally {
        unsubProxy();
        await ownAdapter?.dispose?.();
      }
    })());

  let pumpStarted = false;
  const startPump = () => {
    if (pumpStarted) return;
    pumpStarted = true;
    void (async () => {
      let finalErr: unknown;
      try {
        for await (const ev of inner.events) {
          if (
            (ev.body.t === 'request.opened' || ev.body.t === 'request.resolved') &&
            proxy.ownsRequest(ev.body.requestId)
          ) {
            continue;
          }
          if (ev.body.t === 'turn.completed') {
            proxy.cancelTurn(ev.body.turnId);
          }
          queue.push(ev);
        }
      } catch (err) {
        finalErr = err;
      } finally {
        try {
          await disposeAll();
        } catch (disposeErr) {
          if (finalErr === undefined) finalErr = disposeErr;
        } finally {
          queue.finish(finalErr);
        }
      }
    })();
  };

  const events: AsyncIterable<HarnessEvent> = {
    [Symbol.asyncIterator]() {
      startPump();
      return queue[Symbol.asyncIterator]();
    },
  };

  return {
    nativeId: () => inner.nativeId(),
    get started() {
      return inner.started;
    },
    ...(inner.readItemFull ? { readItemFull: (id: string) => inner.readItemFull!(id) } : {}),
    ...(inner.activity ? { activity: (q: Parameters<NonNullable<HarnessSession['activity']>>[0]) => inner.activity!(q) } : {}),
    ...(inner.workerPid ? { workerPid: () => inner.workerPid!() } : {}),
    async startTurn(turnId: string, inputs: InputRecord[], run?: RunSpec): Promise<void> {
      proxy.setTurn(turnId, run?.profile ?? resolvedDefaultProfile);
      try {
        await inner.startTurn(turnId, inputs, run);
      } catch (err) {
        proxy.cancelTurn(turnId);
        throw err;
      }
    },
    ...(inner.prepareTurn ? { prepareTurn: (turnId: string, inputs: InputRecord[], run?: RunSpec) => inner.prepareTurn!(turnId, inputs, run) } : {}),
    ...(inner.prepareSteer ? { prepareSteer: (inputs: InputRecord[], expectedTurnId: string) => inner.prepareSteer!(inputs, expectedTurnId) } : {}),
    steer: (inputs: InputRecord[], expectedTurnId: string) => inner.steer(inputs, expectedTurnId),
    ...(inner.steerQueued ? { steerQueued: (inputs: InputRecord[], expectedTurnId: string) => inner.steerQueued!(inputs, expectedTurnId) } : {}),
    ...(inner.cancelQueued ? { cancelQueued: (inputIds: string[]) => inner.cancelQueued!(inputIds) } : {}),
    ...(inner.inject ? { inject: (inputs: InputRecord[]) => inner.inject!(inputs) } : {}),
    async interrupt(turnId: string): Promise<void> {
      proxy.cancelTurn(turnId);
      await inner.interrupt(turnId);
    },
    async respond(requestId: string, decision: Decision): Promise<void> {
      if (proxy.ownsRequest(requestId)) {
        const turnId = proxy.pendingTurnId(requestId);
        if (proxy.respond(requestId, decision)) {
          queue.push({
            ts: Date.now(),
            ...(turnId ? { turnId } : {}),
            level: 'primary',
            audience: 'approval',
            durability: 'durable',
            body: {
              t: 'request.resolved',
              requestId,
              decision,
              by: { kind: 'host' },
            },
          });
        }
        return;
      }
      await inner.respond(requestId, decision);
    },
    ...(inner.prepareRespond
      ? {
          prepareRespond: (requestId: string, decision: Decision) => {
            if (proxy.ownsRequest(requestId)) return;
            inner.prepareRespond!(requestId, decision);
          },
        }
      : {}),
    get live() {
      return inner.live;
    },
    events,
    ...(inner.onItemDiff ? { onItemDiff: (cb: Parameters<NonNullable<HarnessSession['onItemDiff']>>[0]) => inner.onItemDiff!(cb) } : {}),
    async close(reason: string): Promise<void> {
      try {
        await proxy.close();
        await inner.close(reason);
      } finally {
        await disposeAll();
      }
    },
  };
}
