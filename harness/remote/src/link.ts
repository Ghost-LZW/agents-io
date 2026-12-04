import type WebSocket from 'ws';
import { check, EXEC_CLOSE, EXEC_LIMITS, ExecBye, ExecEv, ExecHello, ExecObservedFrame, ExecPing, ExecPong, ExecQueryResult, ExecRes, type ExecHostFrame } from '@agents-io/protocol';
import type { ExecutorHost, LinkHandle } from './host.js';

/*
 * The host's side of one link (docs/design/host-executor §3, §4.4, §7.1), after the token was
 * checked at the upgrade: `welcome` first, then the executor's `hello` starts SYNC; after `resume`
 * the link is live (commands go out, events come in). Unknown frame types are ignored; a known
 * one that fails its schema, or an event before `hello`, is a protocol error (4400). Keepalive:
 * a WebSocket ping every 15 s and a `ping` frame every 30 s; nothing received for 45 s closes the
 * link (the machine is away, its sessions are not touched).
 */

export interface LinkTimers {
  pingMs: number;
  appPingMs: number;
  silenceMs: number;
}

export class HostLink implements LinkHandle {
  instanceId: string | undefined;
  jid: string | undefined;
  live = false;
  private closed = false;
  private lastRecv = Date.now();
  private readonly timers: NodeJS.Timeout[] = [];

  constructor(
    private readonly ws: WebSocket,
    readonly machineId: string,
    private readonly host: ExecutorHost,
    readonly address: string,
    t: Partial<LinkTimers> = {},
  ) {
    const timers: LinkTimers = { pingMs: EXEC_LIMITS.pingMs, appPingMs: EXEC_LIMITS.appPingMs, silenceMs: EXEC_LIMITS.silenceMs, ...t };
    ws.on('message', (data, isBinary) => this.onMessage(data, isBinary));
    ws.on('pong', () => (this.lastRecv = Date.now()));
    ws.on('ping', () => (this.lastRecv = Date.now()));
    ws.on('close', () => this.onClose());
    ws.on('error', () => undefined);
    this.timers.push(setInterval(() => ws.readyState === ws.OPEN && ws.ping(), timers.pingMs));
    this.timers.push(setInterval(() => this.send({ t: 'ping', ts: Date.now() }), timers.appPingMs));
    this.timers.push(
      setInterval(() => {
        if (Date.now() - this.lastRecv > timers.silenceMs) this.close(1001, 'silent');
      }, Math.min(timers.silenceMs, 5_000)),
    );
    for (const x of this.timers) x.unref();
    host.audit(machineId, 'connected', { address });
    this.send(host.register(this));
  }

  send(frame: ExecHostFrame): void {
    if (this.closed || this.ws.readyState !== this.ws.OPEN) return;
    this.ws.send(JSON.stringify(frame));
  }

  close(code: number, reason: string): void {
    if (this.closed) return;
    this.closed = true;
    this.live = false;
    try {
      this.ws.close(code, reason);
    } catch {
      this.ws.terminate();
    }
    // A peer that does not answer the close within 5 s is cut.
    setTimeout(() => this.ws.terminate(), 5_000).unref();
    this.onClose();
  }

  private onClose(): void {
    for (const x of this.timers) clearInterval(x);
    this.timers.length = 0;
    this.closed = true;
    this.live = false;
    this.host.unregister(this);
  }

  private onMessage(data: WebSocket.RawData, isBinary: boolean): void {
    this.lastRecv = Date.now();
    if (this.closed) return;
    if (isBinary) return this.close(EXEC_CLOSE.protocol, 'binary frame');
    let f: { t?: unknown };
    try {
      f = JSON.parse(data.toString()) as { t?: unknown };
    } catch {
      return this.close(EXEC_CLOSE.protocol, 'not JSON');
    }
    if (f === null || typeof f !== 'object') return this.close(EXEC_CLOSE.protocol, 'not an object');
    switch (f.t) {
      case 'hello': {
        if (this.jid !== undefined || !check(ExecHello, f)) return this.close(EXEC_CLOSE.protocol, 'bad hello');
        this.instanceId = f.instanceId;
        this.jid = f.jid;
        if (!this.host.sync(this, f)) return;
        this.live = true;
        this.host.pump();
        // Queues that waited for the machine start again (the away gate, §9.3).
        this.host.becameLive(this);
        return;
      }
      case 'ev':
        if (!this.live || !check(ExecEv, f)) return this.close(EXEC_CLOSE.protocol, 'bad ev');
        return this.host.event(this, f);
      case 'res':
        if (!this.live || !check(ExecRes, f)) return this.close(EXEC_CLOSE.protocol, 'bad res');
        return this.host.answer(this, f);
      case 'qr':
        // The answer to a query (`q`, feature `query`): one that fails its schema is ignored (the asker times out).
        if (this.live && check(ExecQueryResult, f)) this.host.queryAnswer(this, f);
        return;
      case 'observed':
        // The executor's terminal agents (observe-only §2.5): metadata only; a list that fails its schema is ignored.
        if (this.live && check(ExecObservedFrame, f)) this.host.observed(this, f);
        return;
      case 'ping':
        if (check(ExecPing, f)) this.send({ t: 'pong', ts: f.ts });
        return;
      case 'pong':
        if (!check(ExecPong, f)) return this.close(EXEC_CLOSE.protocol, 'bad pong');
        return;
      case 'bye':
        if (!check(ExecBye, f)) return this.close(EXEC_CLOSE.protocol, 'bad bye');
        if (f.reason === 'stale_host_epoch' && f.seen !== undefined) this.host.staleEpoch(f.seen);
        return this.close(1000, f.reason);
      default:
        // A frame type this host does not know: ignored, so the executor can be newer.
        return;
    }
  }
}
