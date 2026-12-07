import { chmodSync, lstatSync, unlinkSync } from 'node:fs';
import { createConnection, createServer, type Server, type Socket } from 'node:net';
import { dirname } from 'node:path';
import {
  checkPrivateDir,
  EXEC_RPC_LIMITS,
  parseSessionTokenHostId,
  PROTOCOL_VERSION,
  type ExecRpcError,
  type ExecSessionToken,
} from '@agents-io/protocol';
import type { ExecLog } from './bindings.js';
import type { Dialer } from './link.js';

const MAX_RAW_LINE_BYTES = EXEC_RPC_LIMITS.maxRequestBytes + 4096;

interface ClientState {
  socket: Socket;
  controllers: Set<AbortController>;
}

function probeSocket(path: string): Promise<'live' | 'refused' | 'missing'> {
  return new Promise((resolve, reject) => {
    const conn = createConnection(path);
    const done = (res: 'live' | 'refused' | 'missing') => {
      conn.removeAllListeners();
      conn.destroy();
      resolve(res);
    };
    conn.once('connect', () => done('live'));
    conn.once('error', (err: NodeJS.ErrnoException) => {
      if (err.code === 'ECONNREFUSED') return done('refused');
      if (err.code === 'ENOENT') return done('missing');
      conn.removeAllListeners();
      conn.destroy();
      reject(err);
    });
  });
}

function resultFrame(
  id: string,
  res: { ok: true; value?: unknown } | { ok: false; error: ExecRpcError },
): string {
  return (
    JSON.stringify({
      v: PROTOCOL_VERSION,
      type: 'result',
      id,
      ...(res.ok
        ? { ok: true, ...(res.value !== undefined ? { value: res.value } : {}) }
        : { ok: false, error: res.error }),
    }) + '\n'
  );
}

/**
 * Local 0600 AF_UNIX socket server exposed to host-launched agents on this executor (`AIO_SOCKET`).
 * Speaks the exact flat JSONL frames (`{ v, id, type, ... }`), requires `session.hello` first,
 * routes deterministically to the token's `hostId` dialer, caps raw NDJSON buffers before parsing,
 * and cancels host-side work via `rpc.cancel` when a local client disconnects.
 */
export class ReachServer {
  private server: Server | undefined;
  private readonly clients = new Set<ClientState>();
  private inFlight = 0;

  constructor(
    readonly path: string,
    private readonly dialers: ReadonlyMap<string, Dialer>,
    private readonly log: ExecLog = () => undefined,
  ) {}

  async start(): Promise<void> {
    if (this.server) return;
    const parent = dirname(this.path);
    const dirSt = lstatSync(parent);
    if (dirSt.isSymbolicLink() || !dirSt.isDirectory()) {
      throw new Error(`reach socket parent ${parent} is not a real directory`);
    }
    checkPrivateDir(parent, 'reach socket directory');

    try {
      const st = lstatSync(this.path);
      if (st.isSymbolicLink()) {
        throw new Error(`reach socket ${this.path} is a symlink; refusing to bind`);
      }
      if (!st.isSocket()) {
        throw new Error(`reach socket path ${this.path} exists and is not a socket`);
      }
      const probe = await probeSocket(this.path);
      if (probe === 'live') {
        throw new Error(`reach socket already active at ${this.path}`);
      }
      if (probe === 'refused') {
        unlinkSync(this.path);
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
    }

    const server = createServer((sock) => this.onConnection(sock));
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.path, () => {
        server.off('error', reject);
        resolve();
      });
    });
    chmodSync(this.path, 0o600);
    this.server = server;
  }

  async stop(): Promise<void> {
    const s = this.server;
    this.server = undefined;
    for (const c of [...this.clients]) {
      for (const ac of c.controllers) ac.abort();
      c.controllers.clear();
      c.socket.destroy();
    }
    this.clients.clear();
    if (s) await new Promise<void>((resolve) => s.close(() => resolve()));
    try {
      const st = lstatSync(this.path);
      if (!st.isSymbolicLink() && st.isSocket()) unlinkSync(this.path);
    } catch {}
  }

  private onConnection(socket: Socket): void {
    const state: ClientState = { socket, controllers: new Set() };
    this.clients.add(state);

    let sessionToken: ExecSessionToken | undefined;
    let hostId: string | undefined;
    let helloRejected = false;
    let buffer: Buffer = Buffer.alloc(0);
    let closed = false;
    let chain = Promise.resolve();

    const write = (payload: string) => {
      if (!closed && !socket.destroyed) socket.write(payload);
    };

    const failAndClose = (id: string, error: ExecRpcError) => {
      write(resultFrame(id, { ok: false, error }));
      closed = true;
      socket.end();
    };

    const handleLine = async (lineBuf: Buffer): Promise<void> => {
      if (closed) return;
      const lineStr = lineBuf.toString('utf8').replace(/\r$/, '').trim();
      if (!lineStr) return;

      if (lineBuf.byteLength > EXEC_RPC_LIMITS.maxRequestBytes) {
        // Parse id best-effort if possible or reply with empty id, then continue cleanly unless malformed.
        let id = '';
        try {
          const partial = JSON.parse(lineStr) as { id?: unknown };
          if (typeof partial.id === 'string') id = partial.id;
        } catch {}
        write(
          resultFrame(id, {
            ok: false,
            error: {
              code: 'payload_too_large',
              message: `request exceeds ${EXEC_RPC_LIMITS.maxRequestBytes} bytes`,
              retryable: false,
            },
          }),
        );
        return;
      }

      let raw: unknown;
      try {
        raw = JSON.parse(lineStr);
      } catch {
        failAndClose('', { code: 'bad_request', message: 'invalid JSON frame', retryable: false });
        return;
      }
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        failAndClose('', { code: 'bad_request', message: 'frame must be an object', retryable: false });
        return;
      }

      const f = raw as Record<string, unknown>;
      const id = typeof f.id === 'string' && f.id.length > 0 ? f.id : undefined;
      const type = typeof f.type === 'string' && f.type.length > 0 ? f.type : undefined;
      if (!id || !type) {
        write(
          resultFrame(id ?? '', {
            ok: false,
            error: { code: 'bad_request', message: 'frame requires string id and type', retryable: false },
          }),
        );
        return;
      }

      if (helloRejected) {
        write(
          resultFrame(id, {
            ok: false,
            error: { code: 'unauthorized', message: 'session authentication failed', retryable: false },
          }),
        );
        return;
      }

      if (!sessionToken || !hostId) {
        if (type !== 'session.hello') {
          write(
            resultFrame(id, {
              ok: false,
              error: { code: 'unauthorized', message: 'session.hello required first', retryable: false },
            }),
          );
          return;
        }
        const rawTok = typeof f.token === 'string' ? f.token : '';
        const parsedHost = parseSessionTokenHostId(rawTok);
        const dialer = parsedHost ? this.dialers.get(parsedHost) : undefined;
        if (!parsedHost || !dialer) {
          helloRejected = true;
          write(
            resultFrame(id, {
              ok: false,
              error: { code: 'unauthorized', message: 'invalid or unknown host session token', retryable: false },
            }),
          );
          return;
        }
        const ac = new AbortController();
        state.controllers.add(ac);
        const ans = await dialer.callRpc(rawTok, 'caller.whoami', {}, EXEC_RPC_LIMITS.defaultDeadlineMs, ac.signal);
        state.controllers.delete(ac);
        if (closed) return;
        if (!ans.ok) {
          if (!ans.error.retryable) helloRejected = true;
          write(resultFrame(id, ans));
          return;
        }
        sessionToken = rawTok;
        hostId = parsedHost;
        write(resultFrame(id, ans));
        return;
      }

      if (type === 'session.hello' || type === 'host.hello' || type.startsWith('host.') || type === 'module.connect') {
        write(
          resultFrame(id, {
            ok: false,
            error: { code: 'forbidden', message: `operation ${type} is forbidden for session tokens`, retryable: false },
          }),
        );
        return;
      }

      const dialer = this.dialers.get(hostId);
      if (!dialer) {
        write(
          resultFrame(id, {
            ok: false,
            error: { code: 'unauthorized', message: 'host dialer no longer active', retryable: false },
          }),
        );
        return;
      }

      if (this.inFlight >= EXEC_RPC_LIMITS.maxInFlightPerLink) {
        write(
          resultFrame(id, {
            ok: false,
            error: { code: 'busy', message: 'too many concurrent RPC requests', retryable: true },
          }),
        );
        return;
      }

      const { v: _v, id: _id, type: _type, ...body } = f;
      const bodyBytes = Buffer.byteLength(JSON.stringify(body), 'utf8');
      if (bodyBytes > EXEC_RPC_LIMITS.maxRequestBytes) {
        write(
          resultFrame(id, {
            ok: false,
            error: {
              code: 'payload_too_large',
              message: `request body exceeds ${EXEC_RPC_LIMITS.maxRequestBytes} bytes`,
              retryable: false,
            },
          }),
        );
        return;
      }

      let deadlineMs: number = EXEC_RPC_LIMITS.defaultDeadlineMs;
      if (type === 'listen.next' && body.waitMs !== undefined) {
        const rawWait = body.waitMs;
        const clamped =
          typeof rawWait === 'number' && Number.isFinite(rawWait) && rawWait >= 0
            ? Math.min(rawWait, EXEC_RPC_LIMITS.maxPollWaitMs)
            : EXEC_RPC_LIMITS.maxPollWaitMs;
        deadlineMs = clamped + EXEC_RPC_LIMITS.pollWireMarginMs;
      }

      const ac = new AbortController();
      state.controllers.add(ac);
      this.inFlight += 1;
      void dialer
        .callRpc(sessionToken, type, body, deadlineMs, ac.signal)
        .then((ans) => {
          if (!closed) write(resultFrame(id, ans));
        })
        .catch((err: unknown) => {
          this.log('error', `reach rpc ${type}: ${err instanceof Error ? err.message : String(err)}`);
          if (!closed) {
            write(
              resultFrame(id, {
                ok: false,
                error: { code: 'internal', message: 'internal reach server error', retryable: false },
              }),
            );
          }
        })
        .finally(() => {
          this.inFlight = Math.max(0, this.inFlight - 1);
          state.controllers.delete(ac);
        });
    };

    socket.on('data', (chunk: Buffer) => {
      if (closed) return;
      buffer = buffer.length === 0 ? chunk : Buffer.concat([buffer, chunk]);
      while (!closed) {
        const nl = buffer.indexOf(0x0a);
        if (nl === -1) {
          if (buffer.byteLength > MAX_RAW_LINE_BYTES) {
            buffer = Buffer.alloc(0);
            failAndClose('', {
              code: 'payload_too_large',
              message: `line exceeds ${MAX_RAW_LINE_BYTES} bytes`,
              retryable: false,
            });
          }
          break;
        }
        const lineBuf = buffer.subarray(0, nl);
        buffer = buffer.subarray(nl + 1);
        if (lineBuf.byteLength > MAX_RAW_LINE_BYTES) {
          failAndClose('', {
            code: 'payload_too_large',
            message: `line exceeds ${MAX_RAW_LINE_BYTES} bytes`,
            retryable: false,
          });
          continue;
        }
        // Serialize session.hello parsing/completion before subsequent lines; once authenticated,
        // non-hello RPCs dispatch concurrently up to maxInFlightPerLink.
        chain = chain.then(() => handleLine(lineBuf));
      }
    });

    const cleanup = () => {
      if (closed) return;
      closed = true;
      this.clients.delete(state);
      for (const ac of state.controllers) ac.abort();
      state.controllers.clear();
    };
    socket.once('close', cleanup);
    socket.once('error', cleanup);
  }
}
