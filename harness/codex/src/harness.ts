import { createHash } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { join } from 'node:path';
import type {
  BlobAccess,
  HarnessAdapter,
  HarnessCaps,
  HarnessDeclarations,
  HarnessFactoryInit,
  HarnessOpenArgs,
  HarnessSession,
  NativeClient,
  NativeItemDiffResult,
  NativeItemFull,
  NativePast,
  PastCursor,
  PastQuery,
  OwnProcessArgs,
  SessionEnvSupport,
} from '@agents-io/protocol';
import { codexHomeOf, codexPastInfo, codexPastSessions } from './past.js';
import { readCodexItemDiff } from './item-diff.js';
import { readCodexItemFull } from './item-full.js';
import type { ClientInfo } from './generated/ClientInfo.js';
import type { InitializeParams } from './generated/InitializeParams.js';
import type { InitializeResponse } from './generated/InitializeResponse.js';
import type { RequestId } from './generated/RequestId.js';
import type { ThreadStartParams } from './generated/v2/ThreadStartParams.js';
import type { ThreadStartResponse } from './generated/v2/ThreadStartResponse.js';
import type { ThreadResumeParams } from './generated/v2/ThreadResumeParams.js';
import type { ThreadResumeResponse } from './generated/v2/ThreadResumeResponse.js';
import type { JsonValue } from './generated/serde_json/JsonValue.js';
import { CODEX_CAPS, DEFAULT_OPT_OUT, LIVE_NOTIFICATIONS } from './caps.js';
import { blobMediaResolver, resolveProfile, sandboxModeOf, type CodexProfile, type MediaResolver } from './map.js';
import { RpcClient, spawnTransport, type Transport } from './rpc.js';
import { CodexSession, ownPerms, type CodexOpenOptions, type SessionHost, type TurnSnapshot } from './session.js';
import {
  assertPrivateSocket,
  canConnect,
  connectUnix,
  defaultCodexSocket,
  defaultStateDir,
  ensureOwnServer,
  ensurePrivateDir,
  pidAlive,
  readJson,
  removeFile,
  startDaemon,
  stopOwnServer,
  writeJson,
  type OwnServerState,
} from './unix.js';
import { isApprovalMethod } from './approvals.js';
import { checkCodexVersion, versionFromUserAgent } from './version.js';

export { CODEX_CAPS, DEFAULT_OPT_OUT };

/**
 * How to reach `codex app-server`.
 * - `stdio`: a child process tied to this host (dies with it).
 * - `unix`: WebSocket over a Unix socket to a server that outlives the host.
 *   `spawn: 'own'` starts (or reattaches to, via `stateDir/server.json`) a detached
 *   `codex app-server --listen unix://PATH`; `'daemon'` uses `codex app-server daemon
 *   start` (shared by every Codex client, needs the standalone install, never
 *   stopped by us); `'none'` only connects (default path:
 *   `$CODEX_HOME/app-server-control/app-server-control.sock`, the daemon's socket).
 */
export type CodexTransportOption =
  | { kind: 'stdio' }
  | {
      kind: 'unix';
      spawn: 'own' | 'daemon' | 'none';
      path?: string;
      /** Socket (own), server record and running-turn snapshots. Default `~/.agents-io/codex`, created 0700. */
      stateDir?: string;
      /** How long to keep trying to reconnect after the connection drops (default 60s). */
      reconnectWindowMs?: number;
      /** Skip the owner/0600/0700 check on the socket. Any client on the socket can answer approvals. */
      allowInsecureSocket?: boolean;
      /** How to start the guard beside a spawn 'own' server (`ensureOwnServer`); set by the executor. */
      guardCommand?: { command: string; args: string[] };
    };

export interface CodexHarnessOptions {
  /** codex binary (default `codex`). */
  bin?: string;
  /** Arguments after the binary for stdio (default `['app-server']`); launch flags are appended. */
  args?: string[];
  /** Environment for the app-server, over `process.env` (an `undefined` value removes the variable). */
  env?: NodeJS.ProcessEnv;
  /**
   * A resolved model's arguments for the app-server's command line (feature `models`; already
   * through `CODEX_DECLARATIONS.modelArgs`, PL-8): appended after the config's launch flags, on a
   * server this adapter starts over stdio (`ownProcess`).
   */
  launchArgs?: string[];
  /**
   * `CODEX_HOME` (default `~/.codex`): config.toml, auth, sessions, skills.
   * Wins over `env.CODEX_HOME`. Each distinct home needs its own app-server.
   */
  codexHome?: string;
  /**
   * Config overrides for the app-server process: dotted key → value, passed as
   * `-c key=<TOML value>` (strings quoted, arrays/objects as inline TOML).
   * Only for servers this adapter starts (stdio, unix `own`). These are on the
   * command line, so secret-looking settings are refused: give secrets through
   * `env` and Codex's env-var indirection (`env_key`, `bearer_token_env_var`,
   * `env_http_headers`, `env_vars`).
   */
  config?: Record<string, unknown>;
  /** Features to turn on/off (`--enable NAME` / `--disable NAME`). Same restriction as `config`. */
  enable?: string[];
  disable?: string[];
  /** Transport (default stdio), or a factory for a custom one (tests). */
  transport?: CodexTransportOption | (() => Transport | Promise<Transport>);
  clientInfo?: ClientInfo;
  /**
   * Run any codex version, also one older than SUPPORTED_CODEX_LINES or whose version cannot be
   * read, without a warning. Without it (decision 17) an older version is refused, and a newer
   * unverified one, or an unreadable version, runs with one warning (`log`, and a notice on the
   * first session). Wins over `strictVersion`.
   */
  allowUnknownVersion?: boolean;
  /** Refuse every version outside SUPPORTED_CODEX_LINES and an unreadable one (`UnsupportedCodexVersionError`), as before decision 17. */
  strictVersion?: boolean;
  /** Where the adapter's warnings go (the daemon log, `HarnessFactoryInit.log`). Default: nowhere. */
  log?: HarnessFactoryInit['log'];
  requestTimeoutMs?: number;
  handshakeTimeoutMs?: number;
  /** Notification methods this connection never wants (sent in initialize). */
  optOutNotificationMethods?: string[];
  /**
   * Realtime voice on threads (decision 11, `HarnessSession.live`): opts the connection
   * into Codex's experimental API (`thread/realtime/*`, v3 over WebRTC). Off by default.
   */
  live?: boolean;
  /** Defaults for every session; `HarnessOpenArgs.options` overrides per session. */
  profiles?: Record<string, CodexProfile>;
  /** How media inputs reach Codex; default with `blobs`: their local paths in the host's blob store. */
  resolveMedia?: MediaResolver;
  /** The host's blob store (`HarnessFactoryInit.blobs`), read for media inputs. */
  blobs?: BlobAccess;
}

interface Buffered {
  kind: 'n' | 'r';
  id?: RequestId;
  method: string;
  params: unknown;
  /** The connection a server request came on: an answer the AppServer gives goes back on it. */
  rpc?: RpcClient;
  /** A buffered server request another client answered (`serverRequest/resolved` arrived meanwhile). */
  resolved?: boolean;
}

/** How long, and how many messages, a thread's events wait for its session to register (`AppServer.early`). */
const EARLY_MS = 10_000;
const EARLY_LIMIT = 256;

/** What an adapter, and the adapters its `ownProcess` makes, already warned of (decision 17: once each). */
interface VersionWarnings {
  /** Versions whose warning went to the log. */
  logged: Set<string>;
  /** Versions whose warning a session got as a notice. */
  noticed: Set<string>;
}

/** What the handshake learned: the connection, Codex's answer, its version (`unknown` when unreadable), and the warning to give once. */
interface Handshake {
  rpc: RpcClient;
  init: InitializeResponse;
  version: string;
  warning?: string;
}

interface Connector {
  open(): Promise<Transport>;
  /** Reconnect after a dropped connection instead of failing the sessions (the server outlives connections). */
  reconnect: boolean;
  reconnectWindowMs: number;
  /** Where running-turn snapshots live, for transports whose server outlives the host. */
  turnsDir?: string;
  /** Stop the server once no session uses it (stdio child only). */
  stopWhenIdle: boolean;
  /** The Unix socket last connected to (unix transports): where a terminal client attaches too. */
  socket?: string;
}

/** `env` over process.env, `CODEX_HOME` from `codexHome`, undefined values removed. */
export function codexEnv(opts: Pick<CodexHarnessOptions, 'env' | 'codexHome'>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...opts.env, ...(opts.codexHome ? { CODEX_HOME: opts.codexHome } : {}) };
  for (const k of Object.keys(env)) if (env[k] === undefined) delete env[k];
  return env;
}

const SEG = String.raw`(?:[A-Za-z0-9_][A-Za-z0-9_-]*|"[^"\\]*")`;
const KEY = new RegExp(String.raw`^${SEG}(?:\.${SEG})*$`);
const FEATURE = /^[A-Za-z0-9_][A-Za-z0-9_-]*$/;

/** A JSON value as an inline TOML value (what `codex -c key=value` parses). */
export function tomlValue(v: unknown, where = 'value'): string {
  if (typeof v === 'string') return JSON.stringify(v); // JSON string escapes are valid TOML basic-string escapes
  if (typeof v === 'boolean') return String(v);
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) throw new Error(`${where}: TOML has no ${v}`);
    return String(v);
  }
  if (Array.isArray(v)) return `[${v.map((x, i) => tomlValue(x, `${where}[${i}]`)).join(', ')}]`;
  if (v && typeof v === 'object') {
    const parts = Object.entries(v).map(([k, x]) => `${/^[A-Za-z0-9_-]+$/.test(k) ? k : JSON.stringify(k)} = ${tomlValue(x, `${where}.${k}`)}`);
    return `{ ${parts.join(', ')} }`;
  }
  throw new Error(`${where}: ${v === null ? 'null' : typeof v} cannot be written as TOML`);
}

/** Names that hold a secret value (`GITHUB_TOKEN`, `Authorization`, `experimental_bearer_token`, `X-Api-Key`…). */
const SECRET = /(^|[_-])(token|secret|password|passwd|api[_-]?key|authorization|credentials?|cookie)$/i;
/** Names whose values are environment variable names, not secrets (`env_key`, `env_http_headers`, `bearer_token_env_var`). */
const ENV_REF = /^env_|_env_var$/i;

/** The dotted path of the first secret-looking setting under `segs`/`v`, if any. */
function secretAt(segs: string[], v: unknown): string | undefined {
  for (const [i, raw] of segs.entries()) {
    const seg = raw.replace(/^"|"$/g, '');
    if (ENV_REF.test(seg)) return undefined;
    if (SECRET.test(seg)) return segs.slice(0, i + 1).join('.');
  }
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    for (const [k, x] of Object.entries(v)) {
      const hit = secretAt([...segs, k], x);
      if (hit) return hit;
    }
  }
  return undefined;
}

/**
 * `-c key=value`, `--enable`, `--disable` flags for `codex app-server`. Throws on keys/names
 * codex would misparse, and on secret-looking settings: argv is readable by other local users.
 */
export function launchFlags(opts: Pick<CodexHarnessOptions, 'config' | 'enable' | 'disable'>): string[] {
  const out: string[] = [];
  for (const [k, v] of Object.entries(opts.config ?? {})) {
    if (!KEY.test(k)) throw new Error(`@agents-io/harness-codex: config key ${JSON.stringify(k)} is not a dotted TOML key`);
    const secret = secretAt(k.match(new RegExp(SEG, 'g')) ?? [k], v);
    if (secret) {
      throw new Error(
        `@agents-io/harness-codex: config ${secret} looks like a secret; -c values are on the app-server command line (visible via ps). ` +
          'Pass it through `env` and name the variable instead (env_key, bearer_token_env_var, env_http_headers, env_vars), or put it in CODEX_HOME/config.toml',
      );
    }
    out.push('-c', `${k}=${tomlValue(v, `config.${k}`)}`);
  }
  for (const [flag, names] of [['--enable', opts.enable], ['--disable', opts.disable]] as const) {
    for (const n of names ?? []) {
      if (!FEATURE.test(n)) throw new Error(`@agents-io/harness-codex: feature name ${JSON.stringify(n)} is invalid`);
      out.push(flag, n);
    }
  }
  return out;
}

function makeConnector(opts: CodexHarnessOptions): Connector {
  const t = opts.transport;
  const bin = opts.bin ?? 'codex';
  const env = codexEnv(opts);
  const flags = launchFlags(opts);
  if (typeof t === 'function') return { open: async () => t(), reconnect: false, reconnectWindowMs: 0, stopWhenIdle: true };
  if (!t || t.kind === 'stdio') {
    return {
      open: async () => spawnTransport({ bin, args: [...(opts.args ?? ['app-server']), ...flags, ...(opts.launchArgs ?? [])], env }),
      reconnect: false,
      reconnectWindowMs: 0,
      stopWhenIdle: true,
    };
  }
  if (t.spawn !== 'own' && flags.length)
    throw new Error(`@agents-io/harness-codex: config/enable/disable need a server this adapter starts (stdio or unix spawn 'own'), not unix spawn '${t.spawn}'`);
  const stateDir = t.stateDir ?? defaultStateDir();
  // Identifies how the server was launched, so a host never reattaches to one started for other settings.
  const launch = createHash('sha256').update(JSON.stringify([bin, env.CODEX_HOME ?? '', flags])).digest('hex').slice(0, 16);
  const open = async (): Promise<Transport> => {
    let path: string;
    if (t.spawn === 'own') path = (await ensureOwnServer({ stateDir, socket: t.path, bin, env, args: flags, launch, ...(t.guardCommand ? { guardCommand: t.guardCommand } : {}) })).socket;
    else if (t.spawn === 'daemon') path = t.path ?? (await startDaemon(bin, env)).socket;
    else path = t.path ?? defaultCodexSocket(env);
    if (!t.allowInsecureSocket) assertPrivateSocket(path);
    const transport = await connectUnix(path, opts.handshakeTimeoutMs ?? 10_000);
    connector.socket = path;
    return transport;
  };
  const connector: Connector = { open, reconnect: true, reconnectWindowMs: t.reconnectWindowMs ?? 60_000, turnsDir: join(stateDir, 'turns'), stopWhenIdle: false };
  return connector;
}

async function handshake(transport: Transport, opts: CodexHarnessOptions): Promise<Handshake> {
  const rpc = new RpcClient(transport, opts.requestTimeoutMs ?? 120_000);
  try {
    const params: InitializeParams = {
      clientInfo: opts.clientInfo ?? { name: 'agents_io', title: 'agents-io', version: '0.1.0' },
      capabilities: {
        // Plan collaboration mode on turn/start is experimental even without realtime live.
        experimentalApi: true,
        requestAttestation: false,
        optOutNotificationMethods: (opts.optOutNotificationMethods ?? DEFAULT_OPT_OUT).filter((m) => !opts.live || !LIVE_NOTIFICATIONS.includes(m)),
      },
    };
    const init = await rpc.request<InitializeResponse>('initialize', params, opts.handshakeTimeoutMs ?? 30_000);
    const version = versionFromUserAgent((init as { userAgent?: unknown } | null)?.userAgent as string | undefined);
    // Decision 17: older than the oldest verified line is refused; newer or unreadable runs with a warning.
    const { warning } = checkCodexVersion(version, opts);
    rpc.notify('initialized');
    return { rpc, init, version: version ?? 'unknown', ...(warning ? { warning } : {}) };
  } catch (e) {
    rpc.close();
    const tail = 'stderrTail' in transport ? (transport as { stderrTail(): string }).stderrTail().trim() : '';
    if (tail && e instanceof Error && !e.message.includes(tail)) e.message += `\n--- codex stderr ---\n${tail.slice(-1500)}`;
    throw e;
  }
}

/** One app-server and our initialized connection to it, shared by all sessions of a CodexHarness. */
class AppServer implements SessionHost {
  readonly sessions = new Map<string, CodexSession>();
  /** Thread events that arrive before the session registers (thread/start response and notifications share a chunk). */
  private early = new Map<string, Buffered[]>();
  private closing = false;
  private deadCbs: (() => void)[] = [];
  /** Methods of server requests without a thread already logged (once each). */
  private unroutedLogged = new Set<string>();
  rpc!: RpcClient;
  version!: string;
  init!: InitializeResponse;
  /** The version warning of the current connection (decision 17), for the adapter's first session. */
  warning: string | undefined;

  private constructor(
    private readonly connector: Connector,
    private readonly opts: CodexHarnessOptions,
    private readonly onEmpty: (s: AppServer) => void,
    private readonly onWarning: (version: string, warning: string) => void,
  ) {}

  static async start(
    connector: Connector,
    opts: CodexHarnessOptions,
    onEmpty: (s: AppServer) => void,
    onWarning: (version: string, warning: string) => void = () => {},
  ): Promise<AppServer> {
    const s = new AppServer(connector, opts, onEmpty, onWarning);
    s.attach(await handshake(await connector.open(), opts));
    return s;
  }

  /** The server is gone for good (no reconnect, or reconnect gave up). */
  onDead(cb: () => void): void {
    this.deadCbs.push(cb);
  }

  private attach(h: Handshake): void {
    this.rpc = h.rpc;
    this.init = h.init;
    this.version = h.version;
    this.warning = h.warning;
    if (h.warning) this.onWarning(h.version, h.warning);
    const rpc = h.rpc;
    rpc.onNotification((method, params) => this.route({ kind: 'n', method, params }));
    rpc.onServerRequest((id, method, params) => this.route({ kind: 'r', id, method, params, rpc }));
    rpc.onHandlerError((method, e) => this.opts.log?.('warn', `handling codex ${method} failed: ${(e as Error)?.message ?? String(e)}`));
    rpc.onClose((reason) => {
      if (this.rpc !== rpc) return;
      if (this.closing || !this.connector.reconnect) return this.fail(reason);
      void this.reconnect(reason);
    });
  }

  /** New connection to the same server: initialize again, then every session rejoins its thread. */
  private async reconnect(reason: string): Promise<void> {
    const until = Date.now() + this.connector.reconnectWindowMs;
    let wait = 200;
    let last = reason;
    while (!this.closing && Date.now() < until) {
      try {
        this.attach(await handshake(await this.connector.open(), this.opts));
        for (const s of [...this.sessions.values()]) {
          await s.reattach().catch((e: Error) => s.transportClosed(`reattach failed: ${e.message}`));
        }
        return;
      } catch (e) {
        last = (e as Error).message;
        await new Promise((r) => setTimeout(r, wait));
        wait = Math.min(wait * 2, 5000);
      }
    }
    if (!this.closing) this.fail(`lost codex app-server connection (${reason}); reconnect failed: ${last}`);
  }

  private fail(reason: string): void {
    for (const s of [...this.sessions.values()]) s.transportClosed(reason);
    this.sessions.clear();
    for (const cb of this.deadCbs.splice(0)) cb();
  }

  register(s: CodexSession): void {
    this.sessions.set(s.threadId, s);
    const early = this.early.get(s.threadId);
    this.early.delete(s.threadId);
    for (const m of early ?? []) this.deliver(s, m);
  }

  detach(s: CodexSession): void {
    if (this.sessions.get(s.threadId) === s) this.sessions.delete(s.threadId);
    if (this.sessions.size === 0) this.onEmpty(this);
  }

  saveTurn(threadId: string, snap: TurnSnapshot | undefined): void {
    const dir = this.connector.turnsDir;
    if (!dir) return;
    const file = join(dir, `${threadId}.json`);
    if (!snap) return removeFile(file);
    ensurePrivateDir(dir);
    writeJson(file, snap);
  }

  loadTurn(threadId: string): TurnSnapshot | undefined {
    return this.connector.turnsDir ? readJson<TurnSnapshot>(join(this.connector.turnsDir, `${threadId}.json`)) : undefined;
  }

  get stopWhenIdle(): boolean {
    return this.connector.stopWhenIdle;
  }

  close(): void {
    this.closing = true;
    this.rpc.close();
  }

  /**
   * Every server request is answered in bounded time (HC-9): one for a registered thread by its
   * session; one without a thread at once (an error, recorded as `native` on every session of this
   * connection); one for a thread not registered yet waits up to EARLY_MS for its session, then is
   * answered with an error, unless another client answered it meanwhile (`serverRequest/resolved`).
   */
  private route(m: Buffered): void {
    const threadId = (m.params as { threadId?: unknown } | null | undefined)?.threadId;
    if (typeof threadId !== 'string') {
      if (m.kind === 'r') this.unrouted(m);
      return;
    }
    const s = this.sessions.get(threadId);
    if (s) return this.deliver(s, m);
    // Keep a little for a session that is about to register; Codex replays pending requests on resume anyway.
    let buf = this.early.get(threadId);
    if (!buf) {
      const b: Buffered[] = (buf = []);
      this.early.set(threadId, b);
      setTimeout(() => this.expire(threadId, b), EARLY_MS).unref();
    }
    if (m.kind === 'n' && m.method === 'serverRequest/resolved') {
      const answered = String((m.params as { requestId?: unknown }).requestId);
      for (const r of buf) if (r.kind === 'r' && String(r.id) === answered) r.resolved = true;
    }
    if (buf.length < EARLY_LIMIT) buf.push(m);
    else if (m.kind === 'r') this.refuse(m, `no session took thread ${threadId}: more than ${EARLY_LIMIT} messages waiting for it`);
  }

  /** A thread's buffer whose session never registered: its requests nobody answered get an error, none is dropped silently. */
  private expire(threadId: string, buf: Buffered[]): void {
    if (this.early.get(threadId) !== buf) return; // delivered to its session meanwhile
    this.early.delete(threadId);
    for (const m of buf) if (m.kind === 'r' && !m.resolved) this.refuse(m, `no session took thread ${threadId} within ${EARLY_MS / 1000}s`);
  }

  private refuse(m: Buffered, why: string): void {
    const rpc = m.rpc ?? this.rpc;
    if (rpc.closed !== undefined) return; // that connection is gone: Codex replays what is still pending to the next one
    rpc.respondError(m.id!, -32603, `@agents-io/harness-codex cannot answer ${m.method}: ${why}`);
    this.opts.log?.('warn', `answered codex ${m.method} (request ${String(m.id)}) with an error: ${why}`);
  }

  /** A server request without a thread id: nothing here can answer it, so an error now, recorded on this connection's sessions. */
  private unrouted(m: Buffered): void {
    const rpc = m.rpc ?? this.rpc;
    if (isApprovalMethod(m.method)) rpc.respondError(m.id!, -32602, `@agents-io/harness-codex cannot route ${m.method} without a threadId`);
    else rpc.respondError(m.id!, -32601, `@agents-io/harness-codex does not handle ${m.method}`);
    for (const s of this.sessions.values()) s.recordNative(m.method, m.params);
    if (!this.unroutedLogged.has(m.method)) {
      this.unroutedLogged.add(m.method);
      this.opts.log?.('info', `codex app-server request ${m.method} has no thread; answered with an error (logged once per method)`);
    }
  }

  private deliver(s: CodexSession, m: Buffered): void {
    if (m.kind === 'n') s.onNotification(m.method, m.params);
    else s.onServerRequest(m.id!, m.method, m.params);
  }
}

/**
 * What every Codex adapter declares statically, whatever its transport (`HarnessModule.declares`);
 * `adopts` and `sessionEnv` depend on the transport, so each adapter declares them itself.
 */
export const CODEX_DECLARATIONS = Object.freeze({
  displayName: 'Codex',
  /** Plan is a collaboration mode of the turn (`RunSpec.mode`). */
  modes: Object.freeze(['plan'] as const),
  /** `bypass` and `restricted` map to Codex approval policies and sandboxes per turn. */
  ownerProfileSwitch: true,
  /** `thread/start { ephemeral }` (a module's ephemeral turns: topic titles). */
  ephemeralOpen: true,
  /** Its TUI joins a thread as another client of the app-server (`nativeClient`, unix transports). */
  attach: 'join',
  // `modelLaunch` depends on the transport (`'own-process'` over stdio only), so the adapter declares it itself.
  /**
   * What a model resolver's arguments may set (INVARIANTS PL-8): the model (`-m`, `--model`, `-c
   * model=`), the effort (`-c model_reasoning_effort=`), and the app-server's model provider
   * (`-c model_provider=`, the fields of `-c model_providers.<id>.…` below, the other `model_*` keys
   * below), nothing else: no approval policy, sandbox, MCP servers, tools, instructions, profile,
   * and no `http_headers` (a header's value is a key: `env_http_headers` names its variable).
   */
  modelArgs: Object.freeze(
    [
      { flag: '-m', to: 'model' },
      { flag: '--model', to: 'model' },
      { flag: '-c', key: 'model', to: 'model' },
      { flag: '-c', key: 'model_reasoning_effort', to: 'effort' },
      { flag: '-c', key: 'model_provider', to: 'launch' },
      ...['name', 'base_url', 'env_key', 'env_key_instructions', 'wire_api', 'requires_openai_auth', 'request_max_retries', 'stream_max_retries', 'stream_idle_timeout_ms'].map((f) => ({ flag: '-c', key: `model_providers.*.${f}`, to: 'launch' })),
      { flag: '-c', key: 'model_providers.*.query_params.', to: 'launch' },
      { flag: '-c', key: 'model_providers.*.env_http_headers.', to: 'launch' },
      { flag: '-c', key: 'model_reasoning_summary', to: 'launch' },
      { flag: '-c', key: 'model_verbosity', to: 'launch' },
      { flag: '-c', key: 'model_context_window', to: 'launch' },
      { flag: '-c', key: 'model_max_output_tokens', to: 'launch' },
      { flag: '-c', key: 'model_auto_compact_token_limit', to: 'launch' },
      { flag: '-c', key: 'model_supports_reasoning_summaries', to: 'launch' },
    ].map((r) => Object.freeze(r as { flag: string; key?: string; to: 'model' | 'effort' | 'launch' })),
  ),
}) satisfies HarnessDeclarations;

/**
 * Harness adapter for Codex. One app-server per adapter instance; each `open()`
 * is one Codex thread on it. Over stdio the process is a child of this host and
 * is stopped with the last session. Over a Unix socket the server outlives the
 * host: dropped connections are re-established (initialize, `thread/resume` of
 * every open thread, pending approvals replayed by Codex), and after a host
 * restart `open({ resume })` adopts a turn that is still running.
 */
export class CodexHarness implements HarnessAdapter {
  readonly id = 'codex';
  /**
   * A restarted host's `open({ resume })` adopts a turn still running: only a Unix socket's
   * app-server outlives the host (over stdio it dies with it, so the host settles the turn).
   */
  readonly adopts: boolean;
  readonly displayName = CODEX_DECLARATIONS.displayName;
  readonly modes = CODEX_DECLARATIONS.modes;
  readonly ownerProfileSwitch = CODEX_DECLARATIONS.ownerProfileSwitch;
  readonly ephemeralOpen = CODEX_DECLARATIONS.ephemeralOpen;
  readonly attach = CODEX_DECLARATIONS.attach;
  /** Feature `models`: on a process of the session's own (stdio); a shared Unix socket server cannot take one, as `sessionEnv`. */
  readonly modelLaunch: 'own-process' | undefined;
  readonly modelArgs = CODEX_DECLARATIONS.modelArgs;
  /**
   * One app-server serves every session, so a launched session's env needs one of its own
   * (`ownProcess`); a Unix socket's server is shared and outlives the host, so it cannot.
   */
  readonly sessionEnv: SessionEnvSupport;
  private server: Promise<AppServer> | undefined;
  private opening = 0;
  private readonly connector: Connector;
  private readonly opts: CodexHarnessOptions;
  /** Shared with the adapters `ownProcess` makes: their servers run the same binary, so one warning covers them. */
  private readonly warnings: VersionWarnings;

  /** `warnings` is internal: what `ownProcess` hands the adapter it makes. */
  constructor(opts: CodexHarnessOptions = {}, warnings?: VersionWarnings) {
    this.warnings = warnings ?? { logged: new Set(), noticed: new Set() };
    // Media inputs resolve against the host's blob store unless the options say how.
    this.opts = opts.resolveMedia || !opts.blobs ? opts : { ...opts, resolveMedia: blobMediaResolver(opts.blobs) };
    this.connector = makeConnector(this.opts);
    const unix = typeof opts.transport === 'object' && opts.transport.kind === 'unix';
    this.adopts = unix;
    this.sessionEnv = unix ? { refused: 'a shared Codex app-server (unix transport)' } : 'own-process';
    this.modelLaunch = unix ? undefined : 'own-process';
  }

  /**
   * These settings on an app-server of its own over stdio (`HarnessAdapter.ownProcess`), for one
   * launched session or task run: `env` over this adapter's environment, its `CODEX_HOME` (a
   * launched session's) as the home. Ended by `dispose`. Over a Unix socket too: a task run gets a
   * server of its own even where a launched session cannot (`sessionEnv`).
   */
  ownProcess(o: OwnProcessArgs): CodexHarness {
    // A resolved model's unset list goes over every layer (an `undefined` value removes the variable).
    const unset = Object.fromEntries((o.unsetEnv ?? []).map((k) => [k, undefined]));
    return new CodexHarness(
      {
        ...this.opts,
        env: { ...this.opts.env, ...o.env, ...unset },
        ...(o.launchArgs?.length ? { launchArgs: [...o.launchArgs] } : {}),
        transport: typeof this.opts.transport === 'function' ? this.opts.transport : { kind: 'stdio' },
        ...(o.env.CODEX_HOME !== undefined ? { codexHome: o.env.CODEX_HOME } : {}),
      },
      this.warnings,
    );
  }

  /**
   * The Codex TUI on the same app-server and thread (`codex --remote … resume <thread>`), for
   * unix transports once connected. The update check is off: its dialog blocks the attach.
   */
  nativeClient(nativeId: string): NativeClient | undefined {
    const socket = this.connector.socket;
    if (!socket) return undefined;
    const home = this.opts.codexHome ?? this.opts.env?.CODEX_HOME;
    return {
      command: this.opts.bin ?? 'codex',
      args: ['-c', 'check_for_update_on_startup=false', '--remote', `unix://${realpathSync(socket)}`, 'resume', nativeId],
      ...(home ? { env: { CODEX_HOME: home } } : {}),
    };
  }

  /**
   * Codex's own earlier sessions in this instance's home (`HarnessAdapter.pastSessions`, feature
   * `sessions.past`): listed from `session_index.jsonl` and each rollout's first lines, never their body.
   */
  pastSessions(q: PastQuery): Promise<{ sessions: NativePast[]; next?: PastCursor }> {
    return codexPastSessions(codexHomeOf(this.opts), q);
  }

  pastInfo(nativeId: string): Promise<NativePast | undefined> {
    return codexPastInfo(codexHomeOf(this.opts), nativeId);
  }

  readItemDiff(nativeId: string, q: { itemId?: string; path?: string; cwd?: string }): Promise<NativeItemDiffResult | undefined> {
    return readCodexItemDiff(codexHomeOf(this.opts), nativeId, q);
  }

  readItemFull(nativeId: string, q: { itemId: string; cwd?: string }): Promise<NativeItemFull | undefined> {
    return readCodexItemFull(codexHomeOf(this.opts), nativeId, q);
  }

  async probe(): Promise<{ version: string; caps: HarnessCaps }> {
    const s = await this.connect();
    const out = { version: s.version, caps: { ...CODEX_CAPS } };
    this.stop(s); // no-op while sessions or opens are using it
    return out;
  }

  async open(args: HarnessOpenArgs): Promise<HarnessSession> {
    // One app-server process serves every session, so its environment cannot differ per session.
    if (args.env && Object.keys(args.env).length)
      throw new Error('codex: a per-session env is not supported (all sessions share one app-server); give that session its own app-server');
    const options = (args.options ?? {}) as CodexOpenOptions;
    const opts: CodexOpenOptions = {
      ...options,
      profiles: { ...this.opts.profiles, ...options.profiles },
      resolveMedia: options.resolveMedia ?? this.opts.resolveMedia,
      live: !!this.opts.live && options.live !== false,
    };
    if (opts.adoptOnly) {
      if (!this.adopts || !args.resume) {
        throw Object.assign(new Error('adoptOnly requires unix transport and a resume threadId'), { code: 'adopt_unavailable' });
      }
      if (this.connector.turnsDir && !readJson<TurnSnapshot>(join(this.connector.turnsDir, `${args.resume}.json`))) {
        throw Object.assign(new Error(`adoptOnly: no running codex turn snapshot for ${args.resume}`), { code: 'adopt_unavailable' });
      }
      if (!this.server && typeof this.opts.transport === 'object' && this.opts.transport.kind === 'unix') {
        const t = this.opts.transport;
        if (t.spawn === 'own') {
          const stateDir = t.stateDir ?? defaultStateDir();
          const rec = readJson<OwnServerState>(join(stateDir, 'server.json'));
          if (!rec || !pidAlive(rec.pid) || !(await canConnect(rec.socket))) {
            throw Object.assign(new Error('adoptOnly: codex own app-server is not running'), { code: 'adopt_unavailable' });
          }
        } else if (t.spawn === 'daemon') {
          const sock = t.path ?? defaultCodexSocket(codexEnv(this.opts));
          if (!(await canConnect(sock))) {
            throw Object.assign(new Error('adoptOnly: codex daemon app-server is not running'), { code: 'adopt_unavailable' });
          }
        }
      }
    }
    this.opening++;
    try {
      return await this.openOn(await this.connect(), args, opts);
    } finally {
      this.opening--;
    }
  }

  /**
   * Host shutdown that must not disturb Codex (`HarnessAdapter.detach`, both transports):
   * sessions end without interrupting or unsubscribing, running turns stay snapshotted,
   * the connection closes. Over a Unix socket the app-server keeps running (`adopts`);
   * over stdio it dies with us, and the next host settles the turn it left.
   */
  async detach(): Promise<void> {
    const p = this.server;
    this.server = undefined;
    const s = await p?.catch(() => undefined);
    if (!s) return;
    for (const session of [...s.sessions.values()]) session.detachFromServer();
    s.sessions.clear();
    s.close();
  }

  /** Closes the connection (and the stdio child) now, failing every session on it (`HarnessAdapter.dispose`). */
  async dispose(): Promise<void> {
    const p = this.server;
    this.server = undefined;
    (await p?.catch(() => undefined))?.close();
  }

  /** Stops the server started by `transport: { kind: 'unix', spawn: 'own' }`. */
  async shutdownOwnServer(): Promise<boolean> {
    await this.dispose();
    const t = this.opts.transport;
    if (typeof t !== 'object' || t.kind !== 'unix' || t.spawn !== 'own') return false;
    return stopOwnServer(t.stateDir ?? defaultStateDir());
  }

  private async openOn(server: AppServer, args: HarnessOpenArgs, opts: CodexOpenOptions): Promise<HarnessSession> {
    if (args.isolatedPosture) {
      throw new Error('launch_unsupported: codex cannot enforce Inbox isolation');
    }
    const profile = resolveProfile(args.run.profile, opts.profiles);
    // Feature `session.create.settings`: the session's own config.toml keys go in the thread's config (dotted keys, as `-c`),
    // over the instance's; its approval policy and sandbox over the profile's (and at every turn, `CodexSession.overrides`).
    // Its own variables need a process of its own: this app-server is the instance's, shared, so they apply only in a terminal
    // tab; here they are left out and said, never a failed open (a saved default may carry them to every session).
    const own = (args.run.settings ?? {}) as Record<string, JsonValue>;
    const skippedEnv = Object.keys(args.run.env ?? {});
    const config: Record<string, JsonValue> = { ...(opts.config as Record<string, JsonValue> | undefined) };
    for (const [k, v] of Object.entries(own)) if (k !== 'approval_policy' && k !== 'sandbox_mode') config[k] = v;
    if (args.mcp) {
      const mcpServers = { ...((config.mcp_servers as Record<string, JsonValue> | undefined) ?? {}) };
      mcpServers[opts.mcpServerName ?? 'agents_io'] = {
        url: args.mcp.url,
        http_headers: { Authorization: `Bearer ${args.mcp.token}` },
        // Host tools enforce Policy.outbound themselves. Without this Codex asks before every
        // non-read-only MCP call, and under approvalPolicy "never" it declines them outright.
        ...(opts.mcpApprovalMode !== null ? { default_tools_approval_mode: opts.mcpApprovalMode ?? 'approve' } : {}),
      };
      config.mcp_servers = mcpServers;
    }
    const common = {
      cwd: args.cwd,
      approvalPolicy: (own.approval_policy as ThreadStartParams['approvalPolicy'] | undefined) ?? profile.approvalPolicy ?? null,
      approvalsReviewer: profile.approvalsReviewer ?? null,
      sandbox: (own.sandbox_mode as ThreadStartParams['sandbox'] | undefined) ?? sandboxModeOf(profile) ?? null,
      config: Object.keys(config).length ? config : null,
      baseInstructions: opts.baseInstructions ?? null,
      // The agent's instructions replace the options' (`HarnessOpenArgs.instructions`).
      developerInstructions: args.instructions ?? opts.developerInstructions ?? null,
      ...(args.run.model ? { model: args.run.model } : {}),
    };
    let res: ThreadStartResponse | ThreadResumeResponse;
    try {
      if (args.resume) {
        const params: ThreadResumeParams = { threadId: args.resume, excludeTurns: true, ...common };
        res = await server.rpc.request<ThreadResumeResponse>('thread/resume', params);
      } else {
        const params: ThreadStartParams = { ...common, ephemeral: opts.ephemeral ?? null, serviceName: 'agents-io' };
        res = await server.rpc.request<ThreadStartResponse>('thread/start', params);
      }
    } catch (e) {
      this.stop(server);
      throw e;
    }
    const adopt = args.resume ? server.loadTurn(res.thread.id) : undefined;
    if (opts.adoptOnly && !adopt) {
      this.stop(server);
      throw Object.assign(new Error(`adoptOnly: no running codex turn snapshot for ${res.thread.id}`), { code: 'adopt_unavailable' });
    }
    const threadCreatedSec = typeof res.thread.createdAt === 'number' && Number.isFinite(res.thread.createdAt) ? res.thread.createdAt : undefined;
    const threadCliVersion = typeof res.thread.cliVersion === 'string' && res.thread.cliVersion ? res.thread.cliVersion : undefined;
    const started = {
      ...(server.version ? { version: server.version } : {}),
      ...(threadCliVersion ? { createdBy: threadCliVersion } : {}),
      ...(typeof res.model === 'string' && res.model ? { model: res.model } : {}),
      ...(typeof res.reasoningEffort === 'string' && res.reasoningEffort ? { effort: res.reasoningEffort } : {}),
      ...(threadCreatedSec !== undefined ? { startedAt: Math.floor(threadCreatedSec * 1000) } : {}),
      ...(typeof profile.approvalPolicy === 'string' ? { permissionMode: profile.approvalPolicy } : {}),
      client: 'app-server',
    };
    const session = new CodexSession(
      server,
      res.thread.id,
      args,
      opts,
      { model: res.model, effort: res.reasoningEffort ?? undefined, profile: args.run.profile, perms: ownPerms(args.run) },
      adopt,
      started,
    );
    server.register(session);
    if (skippedEnv.length)
      session.notice(`this session's own variables (${skippedEnv.join(', ')}) are not applied: Codex runs one app-server for this instance, so they apply only when the session runs in a terminal tab (pane)`);
    // Decision 17: an unverified codex version is said once, in the first session's stream too.
    if (server.warning && !this.warnings.noticed.has(server.version)) {
      this.warnings.noticed.add(server.version);
      session.notice(server.warning);
    }
    if (adopt) {
      const adoptedOk = await session.afterResume(res.thread.status);
      // Allow any pending server requests replayed around thread/resume + thread/turns/list to enter session.events.
      await new Promise<void>((r) => setImmediate(r));
      if (opts.adoptOnly && !adoptedOk) {
        session.detachFromServer();
        server.detach(session);
        this.stop(server);
        throw Object.assign(new Error(`adoptOnly: codex turn for ${res.thread.id} is no longer live`), { code: 'adopt_unavailable' });
      }
    }
    return session;
  }

  private connect(): Promise<AppServer> {
    if (!this.server) {
      const p = AppServer.start(
        this.connector,
        this.opts,
        (s) => this.stop(s),
        (version, warning) => {
          if (this.warnings.logged.has(version)) return;
          this.warnings.logged.add(version);
          this.opts.log?.('warn', warning);
        },
      );
      this.server = p;
      p.then(
        (s) =>
          s.onDead(() => {
            if (this.server === p) this.server = undefined;
          }),
        () => {
          if (this.server === p) this.server = undefined;
        },
      );
    }
    return this.server;
  }

  private stop(s: AppServer): void {
    void this.server?.then((cur) => {
      if (cur === s && s.sessions.size === 0 && this.opening === 0) {
        this.server = undefined;
        s.close();
      }
    });
  }
}
