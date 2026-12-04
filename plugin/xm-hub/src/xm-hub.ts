import WebSocket from 'ws';
import { Type, type Static, type TObject } from '@sinclair/typebox';
import type { BodyOf, ContentBlock, InputRecord, KernelContext, KernelExternalSubscription, ModuleManifest, ModuleResolveContext, Origin, Resolver, SessionEvent, TurnContext } from '@agents-io/protocol';
import { CLIENT, ENDPOINT, OWN_PREFIX, PeerRefusal, RateWindow, VIA, checkText, hostAllows, isLoopback, mayInput, mayRead, newOwnSession, peerOrigin, resolveHubPeer, type HubPeer } from './peer.js';
import { toXmEvent, type XmSessionEvent } from './projection.js';
import { HubAlways, alwaysNote, callOf } from './always.js';
import { PassingWindow } from './passing.js';

/*
 * The xm hub provider (north): this daemon's sessions as an xm provider. xm is a thin multi-client
 * shell: a hub that only relays frames, and clients (a browser, a phone) that draw chats. A provider
 * dials the hub's `/ws` (outbound only: nothing listens here), says hello, and answers the session
 * methods the hub relays from its clients (`sessions.list`, `session.subscribe`, `session.input`,
 * `session.interrupt`, `session.resolve`, `session.create`); a session's events go back on the
 * `session` stream, addressed to the client that subscribed (`projection.ts`, through the kernel's
 * U20 gate: `KernelContext.subscribeExternal`).
 *
 * A plugin: the daemon knows nothing of it unless its config file names this package in a `modules`
 * entry (`{ "use": "module", "module": "<this package>", "config": { … } }`), and it uses only the
 * public module contract (`@agents-io/protocol`: `ModuleManifest`, `KernelContext`).
 *
 * The hub checks its clients' tokens, and tells a provider only a connection id: the daemon cannot
 * tell the people behind the hub apart. So everything a hub client does is stamped as one principal,
 * the provider's own (`peer`, never a person, ID-10), bounded by the settings' scopes (CF-10) like a
 * client of the daemon's own north endpoints (`peer.ts`): it reads and writes only the sessions its scopes
 * name and the ones it opened itself, interrupts only turns it started (CT-1), and answers only the
 * requests asked of it (RQ-1; `approvals`).
 */

const FEATURE = 'xm-hub';
const SUBPROTOCOL = 'xm.v1';
const PROTOCOL_VERSION = 1;
/** The hub closes a connection that sends a frame over 4 MiB (bytes). */
const HUB_MAX_FRAME_BYTES = 4 * 1024 * 1024;
/** The largest frame sent: under the hub's limit, with room for what the hub adds when it relays one. */
const MAX_FRAME_BYTES = HUB_MAX_FRAME_BYTES - 64 * 1024;
/**
 * Replayed events go out in bursts of this many, with a pause and a drained socket in between. The
 * hub keeps at most 1024 frames for a client that reads slowly and drops the client past that, and a
 * provider cannot see that queue: a replay stays well under it (`replayMaxEvents`), and is not sent
 * all at once.
 */
const REPLAY_BURST = 50;
const REPLAY_PAUSE_MS = 20;
/** How many sessions created from the hub are remembered as its own (the newest). */
const ISSUED_MAX = 500;

/**
 * The connection's waits and bounds. They are not settings: a test shortens them.
 * `dialMs`: no answer to the dial; `helloMs`: no welcome after it; `pingEveryMs` / `pingWaitMs`: how
 * often the hub is asked whether it is there, and how long it has to answer (as xm's own peers do);
 * `closeWaitMs`: how long a goodbye waits for the hub's; `stableMs`: a connection that lasted this
 * long was a good one (the next retry starts from the shortest wait again); `maxBufferedBytes`:
 * unsent bytes at which the hub is taken as not reading; `passingMs`: how long a subscription's
 * live text deltas and progress are held to go out together (`PassingWindow`; 0: each at once);
 * `listEveryMs`: how often, while connected, the listed sessions' logs are looked at for a change
 * of state no client subscribes to (`watch`); `listAllEveryMs`: how often the whole list is read
 * again anyway (a session new meanwhile).
 */
export const xmHubTiming = { dialMs: 20_000, helloMs: 10_000, pingEveryMs: 30_000, pingWaitMs: 15_000, closeWaitMs: 2_000, stableMs: 30_000, maxBufferedBytes: 16 * 1024 * 1024, passingMs: 60, listEveryMs: 2_000, listAllEveryMs: 60_000 };
/** The events that change a session's `state` in the list (the log's fold). */
const STATE_EVENTS = new Set(['session.state', 'turn.started', 'turn.adopted', 'turn.completed']);
/** How long after a change the session list is announced (changes close together are one announcement). */
const ANNOUNCE_DELAY_MS = 200;
/** The id of an input an xm client sent, in the session's log: the client's own id after this prefix. */
const INPUT_PREFIX = 'xm:';

const Closed = { additionalProperties: false } as const;

/** The keys of the plugin's settings: its `modules` entry's `config` (the daemon adds `enabled`). */
const XmHubKeys = {
  /** The hub's address (`https://…`, `wss://…`; with or without `/ws`), or `env:NAME`. Plain `http://` / `ws://` only to a loopback address. */
  url: Type.String({ minLength: 1 }),
  /** `env:NAME`: the variable holding this provider's hub token (`xm token add provider <name>`). Never a literal. */
  token: Type.String({ minLength: 1 }),
  /** What the hub's clients may do: `read`, `read:<session pattern>`, `input:<session pattern>` (`*` matches any run of characters). */
  scopes: Type.Array(Type.String()),
  /** The principal everything from the hub is stamped with (default `external:xm-hub`); always `external:…`, never a person. */
  principal: Type.Optional(Type.String()),
  /** Extra principal labels (`external` is always there; `owner` is refused). */
  labels: Type.Optional(Type.Array(Type.String())),
  /** An agent of the deployment: `session.create` opens sessions with it (`xm-hub:hub:<id>`). Without it no session is created from the hub. */
  agent: Type.Optional(Type.String()),
  /**
   * Ask the hub's clients the approvals of the turns they started (their inputs only, not a bypass
   * turn's); default false: the policy decides, which denies a peer's restricted turn's tools.
   */
  approvals: Type.Optional(Type.Boolean()),
  /**
   * Every input from the hub is a person typing: do not count them against the loop guard's
   * same-pair limit (`policy.loopGuard.pair`; default false: counted like any outside agent's).
   */
  personTyping: Type.Optional(Type.Boolean()),
  limits: Type.Optional(
    Type.Object(
      {
        /** Longest input text (default 16000 characters). */
        maxTextChars: Type.Optional(Type.Integer({ minimum: 1 })),
        /** Inputs per minute, all hub clients together (default 30). */
        inputsPerMinute: Type.Optional(Type.Integer({ minimum: 1 })),
        /** How many of a session's last durable events a subscription replays (default 500; the hub drops a client it holds more than 1024 frames for). */
        replayMaxEvents: Type.Optional(Type.Integer({ minimum: 1 })),
        /** Sessions open to a subscription at once, all hub clients together (default 256). */
        maxSubscriptions: Type.Optional(Type.Integer({ minimum: 1 })),
      },
      Closed,
    ),
  ),
  /** The wait before dialing again after the connection dropped: from `minMs` (default 1000), doubling up to `maxMs` (default 30000). */
  reconnect: Type.Optional(Type.Object({ minMs: Type.Optional(Type.Integer({ minimum: 10 })), maxMs: Type.Optional(Type.Integer({ minimum: 10 })) }, Closed)),
};

/** The plugin's settings as written (its `modules` entry's `config`). */
export type XmHubSettings = Static<TObject<typeof XmHubKeys>> & { enabled?: boolean };

/** The xm hub provider's settings, resolved. */
export interface XmHubConfig {
  /** The WebSocket address dialed (`ws(s)://…/ws`). No credentials in it. */
  url: string;
  /** The hub as a client of this daemon: its token (SECRET: never log it), principal, scopes and agent. */
  client: HubPeer;
  approvals: boolean;
  personTyping: boolean;
  limits: { maxTextChars: number; inputsPerMinute: number; replayMaxEvents: number; maxSubscriptions: number };
  reconnect: { minMs: number; maxMs: number };
}

/** The hub's address as the WebSocket URL to dial; errors name the key (`at`: where the settings are), never the value. */
export function resolveHubUrl(given: string, at: string, fail: (msg: string) => never): string {
  let u: URL;
  try {
    u = new URL(given.trim());
  } catch {
    return fail(`${at}.url is not a URL (https://<hub address>)`);
  }
  const scheme = { 'http:': 'ws:', 'https:': 'wss:', 'ws:': 'ws:', 'wss:': 'wss:' }[u.protocol];
  if (!scheme) return fail(`${at}.url must be an http(s):// or ws(s):// address`);
  if (u.username || u.password || u.search || u.hash) return fail(`${at}.url must carry no credentials, query or fragment (the token goes in ${at}.token)`);
  // The token is a bearer credential sent with the first request: in clear text only to this machine.
  if (scheme === 'ws:' && !isLoopback(u.hostname.replace(/^\[|\]$/g, '')) && u.hostname !== 'localhost') return fail(`${at}.url: a hub that is not on this machine must be reached over TLS (https:// or wss://)`);
  const path = u.pathname.replace(/\/+$/, '');
  return `${scheme}//${u.host}${path.endsWith('/ws') ? path : `${path}/ws`}`;
}

/** The settings as written, resolved; errors name keys (under `ctx.where`: `modules[<i>].config`), never values. */
export function resolveXmHub(c: Omit<XmHubSettings, 'enabled'>, ctx: Pick<ModuleResolveContext, 'where' | 'substitute' | 'valueAt' | 'fail'>): XmHubConfig {
  const at = ctx.where;
  // First of all: a literal token fails before anything is read from it.
  if (!c.token.startsWith('env:')) ctx.fail(`${at}.token must be "env:NAME" (a literal token does not belong in the config)`);
  const url = resolveHubUrl(String(ctx.substitute(c.url, `${at}.url`)), at, (m) => ctx.fail(m));
  const client = resolveHubPeer(at, { token: c.token, scopes: c.scopes, ...(c.principal !== undefined ? { principal: c.principal } : {}), ...(c.labels ? { labels: c.labels } : {}), ...(c.agent !== undefined ? { agent: c.agent } : {}) }, ctx);
  const l = c.limits ?? {};
  const minMs = c.reconnect?.minMs ?? 1000;
  return {
    url,
    client,
    approvals: c.approvals === true,
    personTyping: c.personTyping === true,
    limits: { maxTextChars: l.maxTextChars ?? 16_000, inputsPerMinute: l.inputsPerMinute ?? 30, replayMaxEvents: l.replayMaxEvents ?? 500, maxSubscriptions: l.maxSubscriptions ?? 256 },
    reconnect: { minMs, maxMs: Math.max(minMs, c.reconnect?.maxMs ?? 30_000) },
  };
}

/**
 * The xm hub provider as a feature module (`ModuleManifest`), for a `modules` entry of the daemon's
 * config: its settings are the entry's `config` (`enabled: false` turns it off), feature `xm-hub`
 * while it is connected, status `{ url, connected, name, subscriptions }`. It dials when the
 * daemon's modules start and keeps dialing; a hub that is away, or one that rejects the token, is
 * logged, never fatal.
 */
export const xmHubModule: ModuleManifest<XmHubConfig> = {
  id: ENDPOINT,
  kind: 'feature',
  config: {
    // The key an embedder's own registry would read the settings from. The daemon reads no such key for a
    // `modules` entry: the settings are the entry's `config`.
    section: 'xmHub',
    schema: XmHubKeys,
    defaultEnabled: false,
    resolve: (raw, ctx) => resolveXmHub(raw as Omit<XmHubSettings, 'enabled'>, ctx),
  },
  features: [FEATURE],
  setup: (kernel, cfg) => {
    let link: XmHubLink | undefined;
    const principal = cfg.client.principal.id;
    const always = new HubAlways(kernel);
    return {
      start: async () => {
        if (kernel.host.isToken(cfg.client.token)) throw new Error('token: its variable holds the host token; give the hub provider a token of its own');
        link = new XmHubLink(kernel, cfg, always);
        link.start();
      },
      features: () => (link?.connected ? [FEATURE] : []),
      status: () => (link ? link.status() : undefined),
      hooks: {
        onTurnCompleted: () => link?.provider.touch(),
        ...(cfg.approvals
          ? {
              // The hub's clients are asked the requests of the turns they alone started (never a bypass turn's: the policy allows those).
              resolver: (ctx: TurnContext, req?: BodyOf<'request.opened'>, native?: unknown): Resolver | undefined => {
                if (ctx.run.profile === 'bypass' || !ctx.inputs.length) return undefined;
                if (!ctx.inputs.every((i) => i.origin.kind === 'peer' && i.origin.adapter === ENDPOINT && i.origin.principal?.id === principal)) return undefined;
                // A call a client allowed "always" in this session is not asked again (`always.ts`).
                const call = req ? callOf(req, native) : undefined;
                if (call && req && always.allows(ctx.sessionKey, req.requestId, call)) return { kind: 'auto', decision: { kind: 'allow_once' } };
                if (call && req) always.asking(ctx.sessionKey, req.requestId, call);
                // "Always" is the plugin's to keep: the harness gets a plain allow, never a rule of its own to write.
                const note = req?.allowedDecisions.includes('allow_session') ? { note: alwaysNote(call) } : {};
                return { kind: 'human', principals: [principal], routes: [], allowSessionAs: 'allow_once', ...note };
              },
            }
          : {}),
      },
      stop: async () => {
        await link?.stop();
        always.clear();
      },
    };
  },
};

// ---- frames ------------------------------------------------------------------------------

/** A frame of the xm hub protocol, as a provider sees it (one JSON object per text message). */
interface HubFrame {
  type?: unknown;
  id?: unknown;
  from?: unknown;
  by?: unknown;
  method?: unknown;
  params?: unknown;
  role?: unknown;
  name?: unknown;
}

/** Why a request failed, as the asking client reads it (`res.error`). */
export class XmError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
  }
}

const invalid = (message: string) => new XmError('invalid', message);

/**
 * Who asked, as the hub says on a relayed request (`req.by`; xm's tenants: the hub stamps it, a
 * client cannot set it): the tenant, the person (`sso:<id>`, else the tenant's id), the workspace
 * when the request names one, and how the connection got in (`token:<name>`, `sso`). A hub that
 * does not send it (an older one) leaves everything as it was.
 *
 * Recorded, never obeyed: it says which hub user a message or an answer came from, in the session's
 * log and the daemon's log. Who the daemon takes the hub's clients for stays the provider's one
 * principal, and what they may do stays its scopes.
 */
export interface HubBy {
  tenant?: string;
  user?: string;
  workspace?: string;
  via?: string;
}

const BY_KEYS = ['tenant', 'user', 'workspace', 'via'] as const;

/** `req.by` as far as it is what the protocol says (short printable strings); undefined when nothing of it is. */
export function hubBy(v: unknown): HubBy | undefined {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
  const out: HubBy = {};
  for (const k of BY_KEYS) {
    const x = (v as Record<string, unknown>)[k];
    if (typeof x === 'string' && x.length > 0 && x.length <= 256 && !/[\u0000-\u001f\u007f]/.test(x)) out[k] = x;
  }
  return Object.keys(out).length ? out : undefined;
}

/** `by` for a log line: `sso:… (tenant t_…, via token:phone)`. */
const byLine = (by: HubBy) => `${by.user ?? 'unknown user'} (${[by.tenant !== undefined ? `tenant ${by.tenant}` : '', by.workspace !== undefined ? `workspace ${by.workspace}` : '', by.via !== undefined ? `via ${by.via}` : ''].filter(Boolean).join(', ')})`;

// ---- the connection ------------------------------------------------------------------------

/** How one connection ended. */
interface LinkEnd {
  reason: string;
  /** The hub answered 401: it does not know this token. */
  rejected?: boolean;
  /** Not fixed by dialing again soon (the token is another role's). */
  fatal?: boolean;
}

/** The provider's connection to the hub: dial, hello, answer, and dial again when it drops. */
export class XmHubLink {
  readonly provider: XmProvider;
  private ws: WebSocket | undefined;
  private stopped = false;
  private welcomed: { name: string } | undefined;
  /** Ends the wait between two dials. */
  private wake: (() => void) | undefined;
  /** Gives the current connection up now, without waiting for the hub to agree. */
  private giveUp: ((reason: string) => void) | undefined;
  private running: Promise<void> | undefined;
  private lastFailure = '';

  constructor(
    private readonly k: KernelContext,
    private readonly cfg: XmHubConfig,
    always?: HubAlways,
  ) {
    this.provider = new XmProvider(
      k,
      cfg,
      {
        connected: () => this.connected,
        event: (to, stream, data) => this.send({ type: 'event', ...(to !== undefined ? { to } : {}), stream, data }),
        drained: () => this.drained(),
      },
      always,
    );
  }

  get connected(): boolean {
    return this.welcomed !== undefined;
  }

  status(): unknown {
    return { url: this.cfg.url, connected: this.connected, ...(this.welcomed ? { name: this.welcomed.name } : {}), subscriptions: this.provider.subscriptions };
  }

  start(): void {
    this.running = this.run();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.provider.gone(undefined);
    this.wake?.();
    const ws = this.ws;
    const giveUp = this.giveUp;
    if (ws && giveUp) {
      if (ws.readyState === WebSocket.OPEN) {
        // Say goodbye, but do not depend on the answer: a hub that is not there never gives one.
        ws.close(1000);
        setTimeout(() => giveUp('stopped'), xmHubTiming.closeWaitMs).unref();
      } else giveUp('stopped');
    }
    await this.running;
  }

  private async run(): Promise<void> {
    let wait = this.cfg.reconnect.minMs;
    while (!this.stopped) {
      const started = Date.now();
      const end = await this.once();
      // Every client is gone with the connection: they subscribe again when the provider is back.
      this.provider.gone(undefined);
      if (this.stopped || this.k.stopping()) return;
      if (Date.now() - started > xmHubTiming.stableMs) wait = this.cfg.reconnect.minMs;
      // A token the hub does not know is not fixed by retrying fast (it may be added later: keep trying, slowly).
      const why = end.rejected ? 'the hub rejected this token (token: a provider token of that hub)' : end.reason;
      const slow = end.rejected === true || end.fatal === true;
      const delay = slow ? this.cfg.reconnect.maxMs : wait;
      // One line per distinct failure: a hub that is away is retried for as long as it takes.
      if (why !== this.lastFailure) this.k.log(slow ? 'error' : 'warn', `xm hub connection lost (${why}); retrying every ${delay} ms at most`);
      this.lastFailure = why;
      await new Promise<void>((resolve) => {
        const t = setTimeout(resolve, delay);
        t.unref();
        this.wake = () => {
          clearTimeout(t);
          resolve();
        };
      });
      this.wake = undefined;
      wait = Math.min(wait * 2, this.cfg.reconnect.maxMs);
    }
  }

  /**
   * One connection, from dial to its end. It ends when the socket closes, or as soon as this side
   * gives it up (no welcome, no pong, the hub not reading): never waiting for a close handshake,
   * which a hub that stopped answering does not complete.
   */
  private once(): Promise<LinkEnd> {
    return new Promise((resolve) => {
      const T = xmHubTiming;
      let ws: WebSocket;
      try {
        // The token goes in a request header: never in the URL or a subprotocol. No redirect is followed with it.
        ws = new WebSocket(this.cfg.url, [SUBPROTOCOL], { headers: { authorization: `Bearer ${this.cfg.client.token}` }, handshakeTimeout: T.dialMs, maxPayload: HUB_MAX_FRAME_BYTES, perMessageDeflate: false, followRedirects: false });
      } catch (e) {
        return resolve({ reason: `cannot dial: ${(e as Error).message}` });
      }
      this.ws = ws;
      let opened = false;
      let httpStatus: number | undefined;
      let given: { reason: string; fatal?: boolean } | undefined;
      let ended = false;
      let hello: NodeJS.Timeout | undefined;
      let pingEvery: NodeJS.Timeout | undefined;
      let pong: NodeJS.Timeout | undefined;

      const finish = (code?: number) => {
        if (ended) return;
        ended = true;
        clearTimeout(hello);
        clearInterval(pingEvery);
        clearTimeout(pong);
        // What a socket given up still says is nobody's to hear (an error with no listener would throw).
        ws.removeAllListeners();
        ws.on('error', () => {});
        if (this.ws === ws) this.ws = undefined;
        this.giveUp = undefined;
        const was = this.welcomed;
        this.welcomed = undefined;
        const reason =
          given?.reason ??
          (was ? `closed${code ? ` (${code})` : ''}` : opened ? 'closed before the welcome' : httpStatus !== undefined ? `the hub answered HTTP ${httpStatus}` : 'the hub did not answer');
        resolve({ reason, ...(httpStatus === 401 ? { rejected: true } : {}), ...(given?.fatal ? { fatal: true } : {}) });
      };
      const giveUp = (reason: string, fatal = false) => {
        if (ended) return;
        given = { reason, ...(fatal ? { fatal } : {}) };
        finish();
        ws.terminate();
      };
      this.giveUp = giveUp;

      ws.on('unexpected-response', (_req, res) => {
        httpStatus = res.statusCode;
        res.resume();
        ws.terminate();
      });
      ws.on('open', () => {
        opened = true;
        hello = setTimeout(() => giveUp('no welcome from the hub'), T.helloMs);
        hello.unref();
        ws.send(JSON.stringify({ type: 'hello', v: PROTOCOL_VERSION }));
        // A hub that went away without closing the connection answers no ping: nothing else would say so.
        pingEvery = setInterval(() => {
          if (pong || ws.readyState !== WebSocket.OPEN) return;
          pong = setTimeout(() => giveUp('the hub stopped answering'), T.pingWaitMs);
          pong.unref();
          ws.ping();
        }, T.pingEveryMs);
        pingEvery.unref();
      });
      ws.on('pong', () => {
        clearTimeout(pong);
        pong = undefined;
      });
      ws.on('message', (data, isBinary) => {
        if (isBinary) return;
        let f: HubFrame;
        try {
          f = JSON.parse(String(data)) as HubFrame;
        } catch {
          return;
        }
        if (!f || typeof f !== 'object') return;
        if (f.type === 'welcome') {
          clearTimeout(hello);
          // A client's or a node's token: the hub would never relay a session request here.
          if (f.role !== 'provider') return giveUp(`the hub knows the token as a ${typeof f.role === 'string' ? f.role.slice(0, 32) : 'non-provider'} token, not a provider's`, true);
          this.welcomed = { name: typeof f.name === 'string' ? f.name.slice(0, 128) : '' };
          this.lastFailure = '';
          this.k.log('info', `connected to the xm hub at ${this.cfg.url} as provider ${JSON.stringify(this.welcomed.name)}`);
          this.provider.touch(true);
        } else if (!this.welcomed) {
          // Nothing is served before the hub said who this connection is.
        } else if (f.type === 'gone') {
          if (typeof f.from === 'string' && f.from) this.provider.gone(f.from);
        } else if (f.type === 'req') {
          void this.answer(ws, f);
        }
      });
      ws.on('error', () => {
        // The close that follows says the rest; an error event carries nothing safe to log.
      });
      ws.on('close', (code) => finish(code));
    });
  }

  private async answer(ws: WebSocket, f: HubFrame): Promise<void> {
    if (typeof f.id !== 'string' || f.id.length > 512) return;
    const from = typeof f.from === 'string' ? f.from : '';
    const method = typeof f.method === 'string' ? f.method : '';
    let res: Record<string, unknown>;
    try {
      if (!from) throw invalid('the request names no client connection');
      const value = await this.provider.request(from, method, f.params, hubBy(f.by));
      res = { type: 'res', id: f.id, ok: true, value };
    } catch (e) {
      const known = e instanceof XmError || e instanceof PeerRefusal;
      if (!known) this.k.log('warn', `xm hub: ${method || 'request'} failed: ${(e as Error).message}`);
      res = { type: 'res', id: f.id, ok: false, error: known ? { code: (e as XmError).code, message: (e as Error).message } : { code: 'failed', message: 'internal error' } };
    }
    // Answered on the connection that asked: a newer one's clients never asked this.
    if (this.ws !== ws) return;
    // An answer the hub would not relay is still an answer: the client is told, not left to wait.
    if (this.send(res) === 'too_large') this.send({ type: 'res', id: f.id, ok: false, error: { code: 'too_large', message: 'the answer is larger than one frame of the hub' } });
  }

  /** Send one frame: `sent`, or why not (`too_large`: over the hub's frame limit; `closed`: no connection, or it was just given up). */
  private send(frame: Record<string, unknown>): 'sent' | 'too_large' | 'closed' {
    const ws = this.ws;
    if (!ws || !this.welcomed || ws.readyState !== WebSocket.OPEN) return 'closed';
    const text = JSON.stringify(frame);
    // The hub's limit is in bytes: text outside ASCII is up to three per character.
    const bytes = Buffer.byteLength(text);
    if (bytes > MAX_FRAME_BYTES) {
      this.k.log('warn', `xm hub: a ${String(frame.type)} frame of ${bytes} bytes is over the hub's frame limit; not sent`);
      return 'too_large';
    }
    if (ws.bufferedAmount > xmHubTiming.maxBufferedBytes) {
      // The hub is not reading: give the connection up rather than hold everyone's frames.
      this.k.log('warn', 'xm hub: the hub is not taking frames; reconnecting');
      this.giveUp?.('the hub stopped reading');
      return 'closed';
    }
    ws.send(text);
    return 'sent';
  }

  /** Resolves once what was sent has mostly left this process (or the connection is gone). */
  private async drained(): Promise<void> {
    await new Promise<void>((r) => setTimeout(r, REPLAY_PAUSE_MS));
    for (let i = 0; i < 500; i++) {
      const ws = this.ws;
      if (!ws || ws.readyState !== WebSocket.OPEN || ws.bufferedAmount < 1024 * 1024) return;
      await new Promise<void>((r) => setTimeout(r, 10));
    }
  }
}

// ---- the provider side of the protocol -----------------------------------------------------

/** One client's subscription to one session. */
interface Subscription {
  view: KernelExternalSubscription;
  closed: boolean;
}

interface XmSessionInfo {
  id: string;
  title?: string;
  state?: string;
  head?: number;
}

const str = (v: unknown, max = 512): string | undefined => (typeof v === 'string' && v.length > 0 && v.length <= max ? v : undefined);
const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

/** What the hub's clients ask of this daemon, and the events they subscribed to. */
export class XmProvider {
  private readonly c: HubPeer;
  private readonly origin: Origin;
  /** Client connection id → session key → subscription. */
  private readonly subs = new Map<string, Map<string, Subscription>>();
  private readonly inputs = new RateWindow();
  private announceTimer: NodeJS.Timeout | undefined;
  /** Looks at the listed sessions now and then while connected (`watch`). */
  private listTimer: NodeJS.Timeout | undefined;
  /** The sessions of the list last read, and the seq each log was looked at up to (`watch`). */
  private watched = new Map<string, number>();
  /** When the whole list was last read for an announcement. */
  private listedAt = 0;
  private announced = '';
  /** Session key and request id → the ids of the request's secret questions. */
  private readonly secrets = new Map<string, ReadonlySet<string>>();

  constructor(
    private readonly k: KernelContext,
    private readonly cfg: XmHubConfig,
    private readonly out: { connected(): boolean; event(to: string | undefined, stream: string, data: unknown): 'sent' | 'too_large' | 'closed'; drained(): Promise<void> },
    /** The calls the hub's clients allowed "always" (`always.ts`); none: an answer `allow_session` is kept nowhere. */
    private readonly always?: HubAlways,
  ) {
    this.c = cfg.client;
    this.origin = peerOrigin(this.c);
  }

  get subscriptions(): number {
    let n = 0;
    for (const m of this.subs.values()) n += m.size;
    return n;
  }

  /** A client left (`from`), or the hub connection dropped (undefined: every client is gone). */
  gone(from: string | undefined): void {
    for (const [conn, m] of this.subs) {
      if (from !== undefined && conn !== from) continue;
      for (const s of m.values()) end(s);
      this.subs.delete(conn);
    }
    if (from === undefined) {
      if (this.announceTimer) clearTimeout(this.announceTimer);
      clearInterval(this.listTimer);
      this.announceTimer = undefined;
      this.listTimer = undefined;
      this.announced = '';
      this.watched.clear();
    }
  }

  /**
   * The session list may have changed: tell every client, unless it reads the same as the last one
   * told (`force`: tell them anyway, the connection is new).
   *
   * Besides the changes this side sees (a turn ends, a session is created, a client's input, an
   * event of a subscribed session), a session nobody subscribes to changes too (a turn started
   * from a chat channel, a request waiting on someone), and a client's list shows it: `watch`.
   */
  touch(force = false): void {
    if (force) {
      this.announced = '';
      if (!this.listTimer) {
        this.listTimer = setInterval(() => this.watch(), xmHubTiming.listEveryMs);
        this.listTimer.unref();
      }
    }
    // Nobody to tell while the hub is away (the list is told anew when it is back).
    if (this.announceTimer || !this.out.connected()) return;
    this.announceTimer = setTimeout(() => {
      this.announceTimer = undefined;
      if (!this.out.connected()) return;
      let sessions: XmSessionInfo[];
      try {
        sessions = this.list();
      } catch {
        return; // The daemon is stopping.
      }
      this.watched = new Map(sessions.map((s) => [s.id, s.head ?? 0]));
      this.listedAt = Date.now();
      // What a client shows of the list; not `head`, which moves with every event a session logs (most of them never sent).
      const text = JSON.stringify(sessions.map((s) => [s.id, s.title ?? null, s.state ?? null]));
      if (text === this.announced) return;
      if (this.out.event(undefined, 'sessions', { sessions }) === 'sent') this.announced = text;
    }, ANNOUNCE_DELAY_MS);
    this.announceTimer.unref();
  }

  /**
   * Every `listEveryMs` while connected: has a session of the list last read changed its state? The
   * daemon's list reads every session's whole log, so it is not read on a timer: each listed
   * session's head is looked at (cheap), and only the events logged since it was last looked at
   * (`session.state`, a turn starting or ending: what a client's list shows). The list is read and
   * announced again when one did, and every `listAllEveryMs` anyway, for sessions new since.
   */
  private watch(): void {
    if (this.announceTimer || !this.out.connected()) return;
    if (Date.now() - this.listedAt >= xmHubTiming.listAllEveryMs) return this.touch();
    try {
      for (const [key, seen] of this.watched) {
        const head = this.k.head(key);
        if (head === seen) continue;
        this.watched.set(key, head);
        if (head < seen || this.k.events(key, seen).some((e) => STATE_EVENTS.has(e.body.t))) return this.touch();
      }
    } catch {
      // The daemon is stopping.
    }
  }

  /**
   * Answer one request of the client connection `from`; a refusal is thrown (`XmError`, `PeerRefusal`).
   * `by`: who asked, when the hub says (`hubBy`); recorded with what is written, never deciding anything.
   */
  async request(from: string, method: string, raw: unknown, by?: HubBy): Promise<unknown> {
    const p = obj(raw);
    switch (method) {
      case 'sessions.list':
        return { sessions: this.list() };
      case 'session.create':
        return this.noted(by, method, await this.create(p), (v) => v.session);
      case 'session.subscribe':
        return this.subscribe(from, p);
      case 'session.unsubscribe':
        return this.unsubscribe(from, p);
      case 'session.input':
        return this.input(p, by);
      case 'session.interrupt':
        return this.noted(by, method, await this.interrupt(p), () => str(p.session));
      case 'session.resolve':
        return this.noted(by, method, await this.resolve(p), () => `${str(p.session)} request ${str(p.requestId)}`);
      default:
        throw new XmError('unknown_method', `this provider does not answer ${JSON.stringify(method.slice(0, 64))}`);
    }
  }

  /** A write that went through, in the daemon's log with who asked (an input's is in the session's log, with the input). */
  private noted<T>(by: HubBy | undefined, method: string, value: T, what: (v: T) => string | undefined): T {
    if (by) this.k.log('info', `${method} ${what(value) ?? ''} asked by ${byLine(by)}`);
    return value;
  }

  // ---- sessions ----------------------------------------------------------------------------

  /** The sessions the hub's clients may read, the one with the latest event first. */
  private list(): XmSessionInfo[] {
    const titles = this.titles();
    return this.k.sessions
      .list()
      .filter((s) => mayRead(this.c, s.sessionKey))
      .sort((a, b) => (b.lastEventAt ?? 0) - (a.lastEventAt ?? 0) || (a.sessionKey < b.sessionKey ? -1 : 1))
      .map((s) => {
        const title = s.topic?.title ?? titles[s.sessionKey];
        return { id: s.sessionKey, ...(title ? { title } : {}), state: s.state, head: s.head };
      });
  }

  /** The titles given to sessions created from the hub (the module's records; a topic's title is the kernel's). */
  private titles(): Record<string, string> {
    try {
      const v = JSON.parse(this.k.records.get('titles') ?? '{}') as unknown;
      return obj(v) as Record<string, string>;
    } catch {
      return {};
    }
  }

  private async create(p: Record<string, unknown>): Promise<{ session: string }> {
    if (this.k.stopping()) throw new PeerRefusal('stopping', 'the daemon is stopping; try again later');
    if (p.title !== undefined && typeof p.title !== 'string') throw invalid('session.create: title is a string');
    const rate = this.inputs.take(this.cfg.limits.inputsPerMinute);
    if (!rate.ok) throw new PeerRefusal('rate_limited', `rate limited: at most ${this.cfg.limits.inputsPerMinute} inputs and new sessions per minute; retry in ${Math.ceil(rate.retryMs / 1000)} s`);
    const s = newOwnSession(this.c);
    await this.open(s.key, s.agent);
    const title = (p.title as string | undefined)?.trim().slice(0, 200);
    if (title) this.setTitle(s.key, title);
    // Remembered as issued here: only such a session is opened again once the daemon no longer runs it.
    this.k.records.set('issued', JSON.stringify([...this.issued(), s.key].slice(-ISSUED_MAX)));
    this.touch();
    return { session: s.key };
  }

  private setTitle(key: string, title: string): void {
    // The newest 500: a session that never got a message is gone at the next start, and its title with it then.
    const known = Object.entries(this.titles()).filter(([k]) => k !== key && this.k.sessions.known(k));
    this.k.records.set('titles', JSON.stringify(Object.fromEntries([...known, [key, title]].slice(-500))));
  }

  /**
   * A session the hub created without a title is named after its first message (its first line,
   * short, as the daemon names a topic): a client's list would show only its key otherwise.
   */
  private autoTitle(key: string, text: string): void {
    if (!key.startsWith(OWN_PREFIX) || this.titles()[key] !== undefined) return;
    const title = titleFrom(text);
    if (title) this.setTitle(key, title);
  }

  /** The keys `session.create` gave out (the newest `ISSUED_MAX`). */
  private issued(): string[] {
    try {
      const v = JSON.parse(this.k.records.get('issued') ?? '[]') as unknown;
      return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
    } catch {
      return [];
    }
  }

  private async open(key: string, agent: string | undefined): Promise<void> {
    try {
      await this.k.lanes.open(key, agent, this.cfg.personTyping ? { loopGuardExemptPrincipals: [this.c.principal.id] } : undefined);
    } catch (e) {
      // The kernel's refusal carries a `code` (the session's agent is gone, the daemon is stopping).
      const code = (e as { code?: unknown }).code;
      throw new PeerRefusal('unavailable', typeof code === 'string' ? `${code}: ${(e as Error).message}` : (e as Error).message);
    }
  }

  /**
   * The session a request names, when the hub's clients may `need` it. One they may not read is as
   * if there were none (its existence is not theirs to learn). `reopen` (`session.input` alone, which
   * is rate limited): one `session.create` gave out that this daemon no longer runs is opened again;
   * no other name ever makes a session.
   */
  private session(p: Record<string, unknown>, method: string, need: 'read' | 'input', reopen = false): { key: string; agent?: string } {
    const key = str(p.session);
    if (!key) throw invalid(`${method} needs session`);
    const known = this.k.sessions.known(key);
    if (need === 'read') {
      if (known && mayRead(this.c, key)) return { key };
      throw new PeerRefusal('not_found', 'no such session');
    }
    if (known && mayInput(this.c, key)) return { key };
    // One it gave out that the daemon's session store no longer has: opened again.
    if (!known && reopen && this.c.agent !== undefined && key.startsWith(OWN_PREFIX) && this.issued().includes(key)) return { key, agent: this.c.agent };
    if (!known || !mayRead(this.c, key)) throw new PeerRefusal('not_found', 'no such session');
    throw new PeerRefusal('forbidden', 'this session is read-only from the hub (not in the provider\'s input scopes)');
  }

  // ---- subscriptions -------------------------------------------------------------------------

  /**
   * `head`: the seq of the last event the replay sends (none sent: `fromSeq`, at most the log's
   * head). Not the log's head: the log holds events no client is sent (a harness's own, after the
   * last one shown), and a client that waited for that seq would wait for good. Events that come
   * live carry the seq of the log as ever, so a passing one may carry a seq above it.
   * `from` and `truncated: true` (only then): the replay was cut to the last `replayMaxEvents`;
   * what the client may read in (`fromSeq`, `from`] is not sent. A client that ignores them draws
   * the chat from `from` on, as before.
   */
  private subscribe(from: string, p: Record<string, unknown>): { head: number; from?: number; truncated?: true } {
    const { key } = this.session(p, 'session.subscribe', 'read');
    const fromSeq = p.fromSeq ?? 0;
    if (typeof fromSeq !== 'number' || !Number.isInteger(fromSeq) || fromSeq < 0) throw invalid('session.subscribe: fromSeq is a seq (an integer, 0 or more)');
    this.drop(from, key);
    if (this.subscriptions >= this.cfg.limits.maxSubscriptions) throw new PeerRefusal('rate_limited', `too many open subscriptions (at most ${this.cfg.limits.maxSubscriptions})`);
    // Through the kernel's gate for a reader outside the daemon (U20): read and subscribed with nothing in
    // between, every event after `fromSeq` once, a checked turn's only once it is past the host's check.
    const view = this.k.subscribeExternal(key, { fromSeq });
    const sub: Subscription = { view, closed: false };
    let m = this.subs.get(from);
    if (!m) this.subs.set(from, (m = new Map()));
    m.set(key, sub);
    // The last of what the client is given (mapped first: the log holds much a client never gets).
    const all = view.replayed.flatMap((e) => this.project(e) ?? []);
    const shown = all.slice(-this.cfg.limits.replayMaxEvents);
    const cut = all.length - shown.length;
    // After this request's answer: the client learns the head, then gets the events.
    setImmediate(() => void this.pump(from, sub, shown));
    return { head: shown.at(-1)?.seq ?? Math.min(fromSeq, view.head), ...(cut > 0 ? { from: all[cut - 1]!.seq, truncated: true as const } : {}) };
  }

  private async pump(to: string, sub: Subscription, shown: XmSessionEvent[]): Promise<void> {
    const passing = new PassingWindow(xmHubTiming.passingMs, (x) => {
      if (!sub.closed) this.deliver(to, x);
    });
    try {
      for (let i = 0; i < shown.length && !sub.closed; i++) {
        this.deliver(to, shown[i]!);
        if (i % REPLAY_BURST === REPLAY_BURST - 1) await this.out.drained();
      }
      for await (const e of sub.view) {
        if (sub.closed) break;
        const x = this.project(e);
        if (!x) continue;
        if (passing.take(x)) continue;
        passing.flush();
        this.deliver(to, x);
        if (e.body.t === 'session.state' || e.body.t === 'turn.started') this.touch();
      }
    } catch (e) {
      if (!sub.closed) this.k.log('warn', `xm hub: a subscription ended: ${(e as Error).message}`);
    } finally {
      passing.drop();
      end(sub);
    }
  }

  /**
   * One event to one client. One over the hub's frame limit is not skipped: its stand-in goes with
   * the same seq (its text cut short, else a notice that it was left out), so the client's chat
   * and the seq it subscribes again from stay the log's.
   */
  private deliver(to: string, x: XmSessionEvent): void {
    if (this.out.event(to, 'session', x) !== 'too_large') return;
    const short = shortened(x);
    if (short && this.out.event(to, 'session', short) !== 'too_large') {
      this.k.log('info', `xm hub: the ${x.body.t} event at seq ${x.seq} of session ${x.session} went out with its text cut short`);
      return;
    }
    this.k.log('info', `xm hub: the ${x.body.t} event at seq ${x.seq} of session ${x.session} went out as a too_large notice`);
    this.out.event(to, 'session', { ...x, body: { t: 'notice', code: 'too_large', message: `a ${x.body.t} event too large to send was left out` } });
  }

  /** The event as the hub's clients get it, if they do. */
  private project(e: SessionEvent): XmSessionEvent | undefined {
    const b = e.body;
    if (b.t === 'request.opened' && b.questions) {
      // Kept for the request's answer (a client is given the answers that are not secret); the newest 2000.
      this.secrets.delete(`${e.sessionKey}\n${b.requestId}`);
      this.secrets.set(`${e.sessionKey}\n${b.requestId}`, new Set(b.questions.filter((q) => q.secret).map((q) => q.id)));
      if (this.secrets.size > 2000) this.secrets.delete(this.secrets.keys().next().value!);
    }
    const x = toXmEvent(e, { mayResolve: (req) => this.mayResolve(req), secretQuestions: (requestId) => this.secrets.get(`${e.sessionKey}\n${requestId}`) });
    return x && ownIds(x);
  }

  private mayResolve(req: BodyOf<'request.opened'>): boolean {
    return req.resolver?.kind === 'human' && req.resolver.principals.includes(this.c.principal.id);
  }

  private drop(from: string, key: string): void {
    const m = this.subs.get(from);
    const s = m?.get(key);
    if (!m || !s) return;
    end(s);
    m.delete(key);
    if (!m.size) this.subs.delete(from);
  }

  private unsubscribe(from: string, p: Record<string, unknown>): Record<string, never> {
    const key = str(p.session);
    if (!key) throw invalid('session.unsubscribe needs session');
    this.drop(from, key);
    return {};
  }

  // ---- writes --------------------------------------------------------------------------------

  private async input(p: Record<string, unknown>, by?: HubBy): Promise<{ inputId: string }> {
    const clientId = str(p.inputId, 200);
    if (!clientId || typeof p.text !== 'string') throw invalid('session.input needs inputId and text');
    const mode = p.mode ?? 'queue';
    if (mode !== 'queue' && mode !== 'steer' && mode !== 'interrupt') throw invalid('session.input: mode is queue, steer or interrupt');
    const s = this.session(p, 'session.input', 'input', true);
    const content: ContentBlock[] = [{ type: 'text', text: p.text }];
    checkText(content, this.cfg.limits.maxTextChars);
    if (this.k.stopping()) throw new PeerRefusal('stopping', 'the daemon is stopping; try again later');
    const rate = this.inputs.take(this.cfg.limits.inputsPerMinute);
    if (!rate.ok) throw new PeerRefusal('rate_limited', `rate limited: at most ${this.cfg.limits.inputsPerMinute} inputs and new sessions per minute; retry in ${Math.ceil(rate.retryMs / 1000)} s`);
    // The client's id, under this endpoint's prefix: the lane takes the same id once (a retry is a duplicate, IN-5), and it never collides with another end's.
    const inputId = `${INPUT_PREFIX}${clientId}`;
    // The host that declared the `external` hook decides every write; then the lane, as for any outside agent's input.
    await hostAllows(this.k, this.c, { sessionKey: s.key, content, id: inputId, ...(by?.user !== undefined ? { declared: by.user } : {}) });
    await this.open(s.key, s.agent);
    const input: InputRecord = {
      inputId,
      origin: this.origin,
      content,
      // The answer stays in the session's log: the hub's clients read it there.
      replyRoute: { channel: 'local', account: 'local', conversationId: s.key },
      // Where the hub's clients sit in a chain of agents is unknown; `personTyping` says there is none.
      ...(this.cfg.personTyping ? {} : { cause: { peer: VIA, basis: 'none' as const } }),
      // Which hub user sent it, when the hub says: with the input in the session's log. The origin stays the provider's.
      channelContext: {
        channel: ENDPOINT,
        client: CLIENT,
        ...(by?.user !== undefined ? { hubUser: by.user } : {}),
        ...(by?.tenant !== undefined ? { hubTenant: by.tenant } : {}),
        ...(by?.workspace !== undefined ? { hubWorkspace: by.workspace } : {}),
        ...(by?.via !== undefined ? { hubVia: by.via } : {}),
      },
    };
    const agent = this.k.sessions.agentOf(s.key) ?? s.agent;
    this.k.router.record({
      inputId,
      tableVersions: [],
      matched: [{ bindingId: VIA, source: 'config', on: 'dispatch', ...(agent !== undefined ? { agent } : {}), sessionKey: s.key }],
      principal: this.c.principal.id,
      evidence: this.origin.evidence,
      at: Date.now(),
      ...(input.cause ? { cause: input.cause } : {}),
    });
    const r = await this.k.lanes.input(s.key, input, mode);
    if (!r.ok) throw new PeerRefusal('denied', `the session refused the input: ${r.reason}`);
    if (r.disposition === 'observe_only') throw guardRefusal();
    if (r.disposition === 'duplicate') {
      // The same id again (IN-5): answered as the first time. One the loop guard kept as context was refused, and still is:
      // no `input.admitted` ever reaches the client for it, so an ok here would leave its message "sending" for good.
      const first = this.k.events(s.key, 0).findLast((e) => e.body.t === 'input.admitted' && e.body.inputId === inputId);
      if (first?.body.t === 'input.admitted' && first.body.disposition === 'observe_only') throw guardRefusal();
    } else this.autoTitle(s.key, p.text);
    this.touch();
    return { inputId: clientId };
  }

  private async interrupt(p: Record<string, unknown>): Promise<Record<string, never>> {
    const { key } = this.session(p, 'session.interrupt', 'input');
    const r = await this.k.lanes.command({ type: 'interrupt', sessionKey: key }, this.origin);
    // Nothing runs: stopped already, as asked.
    if (!r.ok && r.code !== 'no_active_turn') throw new XmError(r.code, r.code === 'forbidden' ? 'the running turn was not started from the hub: only its starter or the owner stops it' : r.message);
    return {};
  }

  private async resolve(p: Record<string, unknown>): Promise<Record<string, never>> {
    const { key } = this.session(p, 'session.resolve', 'input');
    const requestId = str(p.requestId);
    if (!requestId) throw invalid('session.resolve needs requestId');
    const d = obj(p.decision);
    let decision: { kind: 'allow_once' } | { kind: 'allow_session' } | { kind: 'deny'; message?: string } | { kind: 'answer'; answers: Record<string, string | string[]> };
    if (d.kind === 'allow_once' || d.kind === 'allow_session') decision = { kind: d.kind };
    else if (d.kind === 'deny') decision = { kind: 'deny', ...(typeof d.message === 'string' && d.message ? { message: d.message.slice(0, 2000) } : {}) };
    else if (d.kind === 'answer') decision = { kind: 'answer', answers: answers(d.answers) };
    else throw invalid('session.resolve: decision.kind is allow_once, allow_session, deny or answer');
    // The lane checks who may answer (RQ-1): only a request asked of the hub's principal is taken.
    const r = await this.k.lanes.command({ type: 'resolve', sessionKey: key, requestId, decision }, this.origin);
    if (!r.ok) throw new XmError(r.code === 'unknown_request' ? 'not_found' : r.code, r.code === 'not_eligible' ? 'this request is not asked of the hub\'s clients' : r.code === 'unknown_request' ? 'that request is not open' : r.message);
    // The harness was told allow once (the resolver's `allowSessionAs`): "always" is kept here, for this session.
    if (decision.kind === 'allow_session') this.always?.granted(key, requestId);
    return {};
  }
}

/** A title from a message: its first line, at most `max` characters; none for a command (`/…`). As the daemon titles a topic from its first message. */
export function titleFrom(text: string, max = 40): string | undefined {
  const line = text.split('\n').map((l) => l.replace(/\s+/g, ' ').trim()).find(Boolean);
  if (!line || line.startsWith('/')) return undefined;
  return line.length > max ? `${whole(line, max - 1)}…` : line;
}

/** The first `n` UTF-16 units of `s`, never half a surrogate pair (an emoji cut in two shows as a replacement character). */
function whole(s: string, n: number): string {
  const t = s.slice(0, n);
  return /[\ud800-\udbff]$/.test(t) ? t.slice(0, -1) : t;
}

/** How much of a text an event too large to send keeps (characters: at most 6 bytes each once in JSON, well under a frame). */
const SHORT_CHARS = 256 * 1024;
const TRUNCATED = '…[truncated]';

function cutText(s: string): string {
  return s.length <= SHORT_CHARS ? s : `${whole(s, SHORT_CHARS)}${TRUNCATED}`;
}

/** Each of an object's string fields named in `keys` cut short (the others as they are). */
function cutFields<T extends Record<string, unknown>>(o: T, keys: string[]): T {
  const out: Record<string, unknown> = { ...o };
  for (const k of keys) if (typeof out[k] === 'string') out[k] = cutText(out[k] as string);
  return out as T;
}

/**
 * An event too large to send with its text cut short, when it is text that makes it large; undefined
 * otherwise. What the event means stays: a turn's end with its error, a request with its decisions,
 * a step with its status.
 */
function shortened(x: XmSessionEvent): XmSessionEvent | undefined {
  const b = x.body;
  const body = ((): XmSessionEvent['body'] | undefined => {
    switch (b.t) {
      case 'text.snapshot':
        return cutFields(b, ['text']);
      case 'text.delta':
        return cutFields(b, ['delta']);
      case 'input.admitted': {
        const input = b.input as { inputId: string; content: { type: 'text'; text: string }[] };
        return { ...b, input: { ...input, content: input.content.map((c) => cutFields(c, ['text'])) } };
      }
      case 'turn.completed':
        return b.error && typeof b.error === 'object' ? { ...b, error: cutFields(b.error as Record<string, unknown>, ['message']) } : undefined;
      case 'request.opened':
        return cutFields(b, ['title', 'inputPreview']);
      case 'item.started':
      case 'item.completed': {
        const item = cutFields(b.item as Record<string, unknown>, ['title', 'inputSummary']);
        const r = item.result as { preview?: unknown; truncated?: unknown } | undefined;
        if (r && typeof r === 'object') item.result = { ...cutFields(r, ['preview']), truncated: r.truncated === true || (typeof r.preview === 'string' && r.preview.length > SHORT_CHARS) };
        return { ...b, item };
      }
      case 'item.progress':
      case 'headline':
        return cutFields(b, ['text']);
      case 'notice':
        return cutFields(b, ['message']);
      default:
        return undefined;
    }
  })();
  return body && { ...x, body };
}

const guardRefusal = () =>
  new PeerRefusal('denied', 'kept as context only: the loop guard stopped it (too many turns started from outside without a person writing in this session; policy.loopGuard.pair, or the provider\'s personTyping)');

function end(s: Subscription): void {
  if (s.closed) return;
  s.closed = true;
  s.view.close();
}

/** A question's answers as a decision carries them: each a string or a list of strings. */
function answers(v: unknown): Record<string, string | string[]> {
  const out: Record<string, string | string[]> = {};
  for (const [id, a] of Object.entries(obj(v))) {
    if (typeof a === 'string') out[id] = a;
    else if (Array.isArray(a) && a.every((x) => typeof x === 'string')) out[id] = a as string[];
    else throw invalid('session.resolve: an answer is a string or a list of strings');
  }
  if (!Object.keys(out).length) throw invalid('session.resolve: an answer decision carries answers');
  return out;
}

const own = (id: string) => (id.startsWith(INPUT_PREFIX) ? id.slice(INPUT_PREFIX.length) : id);

/** The ids of the hub's own inputs as its clients sent them (without this endpoint's prefix), so a client finds the message it shows. */
function ownIds(x: XmSessionEvent): XmSessionEvent {
  const b = x.body;
  if (b.t === 'input.admitted') {
    const input = b.input as { inputId: string; content: unknown };
    return { ...x, body: { ...b, inputId: own(b.inputId as string), input: { ...input, inputId: own(input.inputId) } } };
  }
  if (b.t === 'input.rejected' || b.t === 'input.cancelled' || b.t === 'turn.started' || b.t === 'turn.adopted') return { ...x, body: { ...b, inputIds: (b.inputIds as string[]).map(own) } };
  return x;
}
