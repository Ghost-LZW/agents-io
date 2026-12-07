import { createServer, connect, type Server, type Socket } from 'node:net';
import type { AddressInfo } from 'node:net';

/*
 * A TCP proxy between aio-exec and the host's listener that can break the link the ways the
 * two-process proof needs (docs/design/host-executor §13): cut it, black-hole the host's side from a
 * given command on, duplicate data frames both ways, rewrite the host's `open`. Plain HTTP (the join
 * long-poll) passes through untouched; after a WebSocket upgrade it reads frames, so it can record
 * every frame's JSON (`frames`).
 */

export type Dir = 'up' | 'down';

/** A WebSocket frame as read off the wire. */
interface WsFrame {
  fin: boolean;
  opcode: number;
  /** Unmasked. */
  payload: Buffer;
  /** The frame's bytes as they came. */
  raw: Buffer;
}

export interface SeenFrame {
  dir: Dir;
  conn: number;
  json: Record<string, any>;
  /** Not passed on (black-holed). */
  dropped?: boolean;
}

/** Frame types the proxy duplicates when `duplicate` is on: the data path, not the handshake. */
const DATA_FRAMES = new Set(['cmd', 'ev', 'res', 'ack', 'rack']);

export class FaultProxy {
  readonly frames: SeenFrame[] = [];
  /** Upgraded (WebSocket) connections so far. */
  links = 0;
  /** Send every data frame twice, both ways. */
  duplicate = false;
  /** Add these fields to every host `open` command (a host sending what the executor refuses). */
  openExtra: Record<string, unknown> | undefined;
  /** Refuse/close every incoming connection while true (simulates a down network across redials). */
  blackhole = false;
  /** From the first host frame matching this on, drop everything the host sends on that connection. */
  blackholeFrom: ((json: Record<string, any>) => boolean) | undefined;
  private server: Server | undefined;
  private readonly conns = new Set<{ c: Socket; s: Socket }>();
  private seq = 0;

  constructor(private readonly target: { host: string; port: number }) {}

  async listen(): Promise<number> {
    this.server = createServer((c) => this.accept(c));
    await new Promise<void>((r) => this.server!.listen(0, '127.0.0.1', r));
    return (this.server.address() as AddressInfo).port;
  }

  /** Cut every connection now (both sockets destroyed, as a dropped network would end them). */
  cut(): void {
    for (const p of this.conns) {
      p.c.destroy();
      p.s.destroy();
    }
    this.conns.clear();
  }

  async close(): Promise<void> {
    this.cut();
    await new Promise<void>((r) => (this.server ? this.server.close(() => r()) : r()));
  }

  /** JSON frames seen, by direction and type. */
  seen(dir: Dir, t: string): SeenFrame[] {
    return this.frames.filter((f) => f.dir === dir && f.json.t === t);
  }

  private accept(c: Socket): void {
    if (this.blackhole) {
      c.destroy();
      return;
    }
    const s = connect(this.target.port, this.target.host);
    const pair = { c, s };
    this.conns.add(pair);
    const conn = ++this.seq;
    const state = { blackholed: false };
    const end = () => {
      c.destroy();
      s.destroy();
      this.conns.delete(pair);
    };
    c.on('error', end).on('close', end);
    s.on('error', end).on('close', end);
    this.pump(c, s, 'up', conn, state);
    this.pump(s, c, 'down', conn, state);
  }

  private pump(from: Socket, to: Socket, dir: Dir, conn: number, state: { blackholed: boolean }): void {
    let buf = Buffer.alloc(0);
    let mode: 'head' | 'raw' | 'ws' = 'head';
    const write = (b: Buffer) => {
      if (dir === 'down' && state.blackholed) return;
      if (!to.destroyed) to.write(b);
    };
    from.on('data', (d: Buffer) => {
      if (mode === 'raw') return write(d);
      buf = Buffer.concat([buf, d]);
      if (mode === 'head') {
        const at = buf.indexOf('\r\n\r\n');
        if (at < 0) return;
        const head = buf.subarray(0, at + 4);
        const text = head.toString('latin1');
        const upgraded = dir === 'up' ? /^upgrade:\s*websocket/im.test(text) : /^HTTP\/1\.1 101/.test(text);
        write(head);
        buf = buf.subarray(at + 4);
        if (!upgraded) {
          mode = 'raw';
          if (buf.length) write(buf);
          buf = Buffer.alloc(0);
          return;
        }
        mode = 'ws';
        if (dir === 'down') this.links++;
      }
      for (;;) {
        const f = readFrame(buf);
        if (!f) break;
        buf = buf.subarray(f.raw.length);
        for (const out of this.onFrame(f, dir, conn, state)) write(out);
      }
    });
  }

  private onFrame(f: WsFrame, dir: Dir, conn: number, state: { blackholed: boolean }): Buffer[] {
    if (f.opcode !== 1 || !f.fin) return [f.raw];
    let json: Record<string, any>;
    try {
      json = JSON.parse(f.payload.toString('utf8'));
    } catch {
      return [f.raw];
    }
    const seen: SeenFrame = { dir, conn, json };
    this.frames.push(seen);
    if (dir === 'down' && !state.blackholed && this.blackholeFrom?.(json)) state.blackholed = true;
    if (dir === 'down' && state.blackholed) {
      seen.dropped = true;
      return [];
    }
    let raw = f.raw;
    if (dir === 'down' && this.openExtra && json.t === 'cmd' && json.op === 'open') {
      // Host frames are unmasked: rebuilt with the extra fields.
      raw = textFrame(JSON.stringify({ ...json, ...this.openExtra }));
    }
    return this.duplicate && DATA_FRAMES.has(json.t) ? [raw, raw] : [raw];
  }
}

function readFrame(buf: Buffer): WsFrame | undefined {
  if (buf.length < 2) return undefined;
  const fin = (buf[0]! & 0x80) !== 0;
  const opcode = buf[0]! & 0x0f;
  const masked = (buf[1]! & 0x80) !== 0;
  let len = buf[1]! & 0x7f;
  let at = 2;
  if (len === 126) {
    if (buf.length < 4) return undefined;
    len = buf.readUInt16BE(2);
    at = 4;
  } else if (len === 127) {
    if (buf.length < 10) return undefined;
    len = Number(buf.readBigUInt64BE(2));
    at = 10;
  }
  const key = masked ? buf.subarray(at, at + 4) : undefined;
  if (masked) at += 4;
  if (buf.length < at + len) return undefined;
  const payload = Buffer.from(buf.subarray(at, at + len));
  if (key) for (let i = 0; i < payload.length; i++) payload[i] = payload[i]! ^ key[i % 4]!;
  return { fin, opcode, payload, raw: Buffer.from(buf.subarray(0, at + len)) };
}

/** An unmasked text frame (server to client). */
function textFrame(text: string): Buffer {
  const payload = Buffer.from(text, 'utf8');
  const n = payload.length;
  const head = n < 126 ? Buffer.from([0x81, n]) : n < 65536 ? Buffer.from([0x81, 126, n >> 8, n & 0xff]) : Buffer.concat([Buffer.from([0x81, 127]), (() => {
    const b = Buffer.alloc(8);
    b.writeBigUInt64BE(BigInt(n));
    return b;
  })()]);
  return Buffer.concat([head, payload]);
}

/** A port free a moment ago (for a listener whose port must be known before it starts). */
export async function freePort(): Promise<number> {
  const srv = createServer();
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const port = (srv.address() as AddressInfo).port;
  await new Promise<void>((r) => srv.close(() => r()));
  return port;
}
