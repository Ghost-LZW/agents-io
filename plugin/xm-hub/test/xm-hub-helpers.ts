import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, type WebSocket } from 'ws';
import type { HarnessAdapter, InputRecord, Policy } from '@agents-io/protocol';
import type { FakeTurnScript } from '@agents-io/testkit';
import { xmHubTiming } from '../src/xm-hub.js';
import { cleanups, daemon, until, type World } from './helpers.js';
import { CcShapedHarness } from './cc-harness.js';

/*
 * A stand-in for the xm hub (its protocol: `/ws`, subprotocol `xm.v1`, `Authorization: Bearer`,
 * hello / welcome, then `req` / `res` / `event` / `gone`), with the test in the place of the hub's
 * clients: `req` sends a request as a client connection and gives its answer, `events` is what the
 * provider sent, `gone` says a client left.
 */

export interface HubEvent {
  to?: string;
  stream: string;
  data: Record<string, unknown>;
}

export interface HubAnswer {
  ok: boolean;
  value?: Record<string, unknown>;
  error?: { code: string; message: string };
}

export interface XmEvent {
  session: string;
  seq: number;
  ts: number;
  turnId?: string;
  body: { t: string } & Record<string, unknown>;
}

export class FakeXmHub {
  /** Every event frame a provider sent, in order. */
  readonly events: HubEvent[] = [];
  /** How each dial presented itself. */
  readonly dials: { authorization?: string; protocols: string[]; path: string; upgrade: boolean }[] = [];
  /** When each dial that was upgraded came (ms). */
  readonly dialedAt: number[] = [];
  /**
   * What a dial that is upgraded meets: `serve` (the hub); `refuse`: closed at once, before any
   * welcome; `silent`: a peer that takes the connection and then neither reads nor answers anything
   * (no welcome, no pong, no close handshake).
   */
  mode: 'serve' | 'refuse' | 'silent' = 'serve';
  /** The hello frames taken. */
  readonly hellos: unknown[] = [];
  /** What the welcome says this connection is. */
  role = 'provider';
  /** Frames a provider sent that are none of res / event. */
  readonly odd: unknown[] = [];
  private provider: WebSocket | undefined;
  private readonly pending = new Map<string, (a: HubAnswer) => void>();
  private next = 0;
  private http!: Server;
  /** As the hub: a frame over 4 MiB closes the connection that sent it. */
  private readonly wss = new WebSocketServer({ noServer: true, maxPayload: 4 * 1024 * 1024, handleProtocols: (p) => (p.has('xm.v1') ? 'xm.v1' : false) });

  constructor(private token: string) {}

  get port(): number {
    return (this.http.address() as AddressInfo).port;
  }

  get url(): string {
    return `http://127.0.0.1:${this.port}`;
  }

  /** A provider is connected and welcomed. */
  get connected(): boolean {
    return this.provider !== undefined;
  }

  /** Accept this token from now on (as `xm token add` would). */
  setToken(token: string): void {
    this.token = token;
  }

  async listen(port = 0): Promise<this> {
    const note = (req: IncomingMessage, upgrade: boolean) => {
      const protocols = String(req.headers['sec-websocket-protocol'] ?? '').split(',').map((s) => s.trim()).filter(Boolean);
      this.dials.push({ ...(req.headers.authorization !== undefined ? { authorization: req.headers.authorization } : {}), protocols, path: req.url ?? '', upgrade });
      return req.headers.authorization === `Bearer ${this.token}`;
    };
    this.http = createServer((req, res) => {
      // As the hub: the token is checked before anything else.
      if (!note(req, false)) return void res.writeHead(401).end('unauthorized');
      res.writeHead(400).end('expected a WebSocket');
    });
    this.http.on('upgrade', (req, socket, head) => {
      if (req.url !== '/ws' || !note(req, true)) {
        return void socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\nContent-Length: 0\r\n\r\n');
      }
      this.dialedAt.push(Date.now());
      this.wss.handleUpgrade(req, socket, head, (ws) => this.accept(ws));
    });
    await new Promise<void>((r) => this.http.listen(port, '127.0.0.1', r));
    cleanups.push(() => this.close());
    return this;
  }

  private accept(ws: WebSocket): void {
    if (this.mode === 'refuse') return void ws.close(1011, 'not now');
    if (this.mode === 'silent') return void stall(ws);
    let welcomed = false;
    ws.on('message', (raw) => {
      const f = JSON.parse(String(raw)) as Record<string, unknown>;
      if (!welcomed) {
        this.hellos.push(f);
        if (f.type !== 'hello' || f.v !== 1) return void ws.close(1008, 'expected hello with v=1');
        welcomed = true;
        // A second connection under the same name replaces the first.
        this.provider?.close(1008, 'replaced by a newer connection');
        this.provider = ws;
        return void ws.send(JSON.stringify({ type: 'welcome', v: 1, role: this.role, name: 'aio', conn: `p${this.hellos.length}` }));
      }
      if (f.type === 'res') {
        const done = this.pending.get(f.id as string);
        this.pending.delete(f.id as string);
        done?.({ ok: f.ok === true, ...(f.value !== undefined ? { value: f.value as Record<string, unknown> } : {}), ...(f.error !== undefined ? { error: f.error as HubAnswer['error'] } : {}) } as HubAnswer);
      } else if (f.type === 'event') {
        this.events.push({ ...(typeof f.to === 'string' ? { to: f.to } : {}), stream: f.stream as string, data: f.data as Record<string, unknown> });
      } else this.odd.push(f);
    });
    ws.on('close', () => {
      if (this.provider !== ws) return;
      this.provider = undefined;
      // As the hub: a request whose target left before answering fails `unavailable`.
      for (const [id, done] of this.pending) {
        this.pending.delete(id);
        done({ ok: false, error: { code: 'unavailable', message: 'the provider left' } });
      }
    });
  }

  /** What the hub stamps on every request it relays (`by`: who asks), when it is one that does; undefined: an older hub. */
  by: Record<string, unknown> | undefined;

  /** A request of the client connection `from`, relayed to the provider; its answer. */
  req(from: string, method: string, params?: unknown): Promise<HubAnswer> {
    const p = this.provider;
    if (!p) return Promise.resolve({ ok: false, error: { code: 'unavailable', message: 'no provider' } });
    const id = `h${++this.next}`;
    return new Promise((resolve) => {
      this.pending.set(id, resolve);
      p.send(JSON.stringify({ type: 'req', id, from, ...(this.by !== undefined ? { by: this.by } : {}), method, ...(params !== undefined ? { params } : {}) }));
    });
  }

  /** As `req`, expecting it to succeed: its value. */
  async ask(from: string, method: string, params?: unknown): Promise<Record<string, unknown>> {
    const a = await this.req(from, method, params);
    if (!a.ok) throw new Error(`${method}: ${a.error?.code}: ${a.error?.message}`);
    return a.value ?? {};
  }

  /** Send the provider any frame (a `gone`, something it should ignore). */
  frame(f: unknown): void {
    this.provider?.send(typeof f === 'string' ? f : JSON.stringify(f));
  }

  /** The client connection `from` left. */
  gone(from: string): void {
    this.frame({ type: 'gone', from });
  }

  /** Drop the provider's connection (the hub restarts, the network goes). */
  drop(): void {
    this.provider?.terminate();
  }

  /** Stop reading the provider's connection without closing it (a hub that froze, a network that went away): nothing it sends is answered from now on. */
  freeze(): void {
    if (this.provider) stall(this.provider);
  }

  /** The session events sent to the client connection `to`. */
  session(to: string, session?: string): XmEvent[] {
    return this.events.filter((e) => e.stream === 'session' && e.to === to).map((e) => e.data as unknown as XmEvent).filter((e) => session === undefined || e.session === session);
  }

  /** The session lists announced to every client. */
  lists(): { id: string; title?: string; state?: string; head?: number }[][] {
    return this.events.filter((e) => e.stream === 'sessions' && e.to === undefined).map((e) => e.data.sessions as { id: string }[]);
  }

  /** Wait until the client connection `to` got an event with this body type (after `after` such events). */
  async got(to: string, t: string, n = 1): Promise<XmEvent> {
    return until(() => this.session(to).filter((e) => e.body.t === t)[n - 1]);
  }

  async close(): Promise<void> {
    for (const c of this.wss.clients) c.terminate();
    this.wss.close();
    this.http.closeAllConnections?.();
    await new Promise<void>((r) => this.http.close(() => r()));
  }
}

/** Leave the connection open and never read it again. */
function stall(ws: WebSocket): void {
  (ws as unknown as { _socket: { pause(): void } })._socket.pause();
}

/** Shorten the connection's waits for this test (put back after it). */
export function timing(o: Partial<typeof xmHubTiming>): void {
  const was = { ...xmHubTiming };
  cleanups.push(() => void Object.assign(xmHubTiming, was));
  Object.assign(xmHubTiming, o);
}

// ---- a daemon whose config loads the plugin, dialing a stand-in hub --------------------------------

export const TOKEN = 'xm-provider-token-0123456789';
/** Two client connections of the hub, as the hub names them in `from` / `to`. */
export const A = 'c1';
export const B = 'c2';

export const textOf = (inputs: InputRecord[]) => inputs.flatMap((i) => i.content).map((c) => (c.type === 'text' ? c.text : '')).join(' ');

/** `tool`: an approval, then a step; `slow`: writes until stopped; anything else: a streamed echo. */
export const script: FakeTurnScript = async (t) => {
  const text = textOf(t.inputs);
  if (text.includes('tool')) {
    const requestId = `r-${t.turnId}`;
    t.emit({ t: 'request.opened', requestId, kind: 'tool_approval', title: 'Run a command', risk: { writes: true }, inputPreview: 'ls -la', suggestions: { native: 'rule' }, allowedDecisions: ['allow_once', 'deny', 'native'], allowAlways: false, defaultDeny: true });
    const d = await t.waitDecision(requestId);
    if (d.kind === 'allow_once') {
      t.emit({ t: 'item.started', item: { itemId: 'i1', type: 'command', title: 'ls -la', status: 'running', inputSummary: 'ls -la' } });
      t.emit({ t: 'item.completed', item: { itemId: 'i1', type: 'command', title: 'ls -la', status: 'completed', inputSummary: 'ls -la', result: { preview: 'README.md', truncated: false, isError: false } } });
    }
    return void t.emit({ t: 'text.snapshot', text: `decided ${d.kind}`, final: true }, { audience: 'answer' });
  }
  if (text.includes('ask')) {
    t.emit({ t: 'request.opened', requestId: 'q1', kind: 'question', title: 'Two things', risk: {}, questions: [{ id: 'color', text: 'Which color?', options: [{ label: 'blue' }, { label: 'red' }] }, ...(text.includes('pin') ? [{ id: 'pin', text: 'The PIN?', secret: true }] : [])], allowedDecisions: ['answer', 'deny'], allowAlways: false, defaultDeny: false });
    const d = await t.waitDecision('q1');
    return void t.emit({ t: 'text.snapshot', text: d.kind === 'answer' ? `color ${String(d.answers.color)}` : 'no answer', final: true }, { audience: 'answer' });
  }
  if (text.includes('slow')) {
    t.emit({ t: 'text.delta', stream: 'answer', delta: 'working ' }, { audience: 'answer', durability: 'ephemeral' });
    await new Promise((_, reject) => t.signal.addEventListener('abort', () => reject(new Error('stopped')), { once: true }));
  }
  t.emit({ t: 'text.delta', stream: 'answer', delta: 'echo: ' }, { audience: 'answer', durability: 'ephemeral' });
  t.emit({ t: 'text.delta', stream: 'answer', delta: text }, { audience: 'answer', durability: 'ephemeral' });
  t.emit({ t: 'text.snapshot', text: `echo: ${text}`, final: true }, { audience: 'answer' });
};

export async function world(o: { plugin?: Record<string, unknown>; raw?: Record<string, unknown>; hubToken?: string; role?: string; mode?: FakeXmHub['mode']; connect?: boolean; policy?: Partial<Policy>; dir?: string; harness?: HarnessAdapter } = {}) {
  const hub = await new FakeXmHub(o.hubToken ?? TOKEN).listen();
  if (o.role) hub.role = o.role;
  if (o.mode) hub.mode = o.mode;
  const lines: string[] = [];
  const w = await daemon({
    ...(o.policy ? { policy: o.policy } : {}),
    ...(o.dir ? { dir: o.dir } : {}),
    ...(o.harness ? { harness: o.harness } : { script }),
    env: { XM_HUB_TOKEN: TOKEN },
    gateway: { logger: (level, msg) => void lines.push(`${level} ${msg}`) },
    raw: { agents: { dev: { harness: 'claude-code' } }, ...(o.raw ?? {}) },
    // The plugin's settings: its `modules` entry's `config`.
    plugin: { url: hub.url, token: 'env:XM_HUB_TOKEN', scopes: ['read:S*', 'input:S1'], agent: 'dev', approvals: true, reconnect: { minMs: 20, maxMs: 60 }, ...(o.plugin ?? {}) },
  });
  if (o.connect !== false) await until(() => hub.connected && status(w).connected);
  return { w, hub, lines };
}

/** `world` with a harness shaped like Claude Code's adapter behind every session (`cc-harness.ts`). */
export async function ccWorld(o: Parameters<typeof world>[0] = {}) {
  const harness = new CcShapedHarness();
  return { ...(await world({ ...o, harness })), harness };
}

export const status = (w: World) => (w.gw.adminStatus().modules!.find((m) => m.id === 'xm-hub')!.status ?? {}) as { url?: string; connected?: boolean; name?: string; subscriptions?: number };
export const log = (w: World, key: string) => w.gw.hub.log.read(key, 0);
export const admitted = (w: World, key: string): InputRecord[] => log(w, key).flatMap((e) => (e.body.t === 'input.admitted' && e.body.input ? [e.body.input] : []));
export const types = (es: XmEvent[]) => es.map((e) => e.body.t);
export const done = (w: World, key: string, n = 1) => until(() => log(w, key).filter((e) => e.body.t === 'turn.completed').length >= n);
/** Events that pass by: never replayed, carrying the seq of the durable event before them. */
export const passing = (e: XmEvent) => e.body.t === 'text.delta' || e.body.t === 'headline' || e.body.t === 'item.progress';
export const settle = () => new Promise((r) => setTimeout(r, 60));

/** A new session from the hub, with `from` subscribed to it. */
export async function chat(hub: FakeXmHub, from = A): Promise<string> {
  const { session } = (await hub.ask(from, 'session.create', { title: 'Trip' })) as { session: string };
  await hub.ask(from, 'session.subscribe', { session, fromSeq: 0 });
  return session;
}
