import { randomBytes } from 'node:crypto';
import { chmodSync, lstatSync, unlinkSync } from 'node:fs';
import { createConnection, createServer, type Server, type Socket } from 'node:net';
import { dirname } from 'node:path';
import {
  check,
  checkPrivateDir,
  EXEC_RPC_LIMITS,
  parseSessionTokenHostId,
  PROTOCOL_VERSION,
  REACH_CHALLENGE_TTL_MS,
  SessionProveRequest,
  type ExecRpcAs,
  type ExecRpcError,
  type ExecSessionToken,
} from '@agents-io/protocol';
import type { ExecLog } from './bindings.js';
import type { Dialer } from './link.js';
import type { ProofResult } from './reach-proof.js';

const MAX_RAW_LINE_BYTES = EXEC_RPC_LIMITS.maxRequestBytes + 4096;
const DEFAULT_CHALLENGE_LIMIT_PER_MIN = 20;
const CHALLENGE_WINDOW_MS = 60_000;

export interface ReachServerWitnessHost {
  /** True when the host's `welcome.features` advertised `agent.rpc.as`. */
  supportsWitness(): boolean;
  /** Flush `{ t: 'observed' }` synchronously on the host link ahead of a witnessed RPC. */
  flushObservedIfNeeded(minRev?: number): void;
}

export interface ReachServerOptions {
  /** Process-proof evaluator (wraps `proveCallerProcess`). */
  prove?: (pid: number, nonce: string) => Promise<ProofResult>;
  /** Returns true while the proved anchor (`pid:<pid>:<startSec>`) remains live in the last scan. */
  isAnchorLive?: (anchor: string) => boolean;
  /** Whether terminal agent observation is enabled on this executor. */
  observeEnabled?: boolean | (() => boolean);
  /** Per-host witness capabilities and observed-list flush hooks, keyed by `hostId`. */
  hosts?: ReadonlyMap<string, ReachServerWitnessHost>;
  /** Clock for challenge expiry and rate limiting (defaults to `Date.now`). */
  now?: () => number;
  /** Challenge rate limit per minute across this reach server (defaults to 20). */
  challengeLimitPerMin?: number;
  /** Challenge TTL in ms (defaults to `REACH_CHALLENGE_TTL_MS`). */
  challengeTtlMs?: number;
}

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
  private proveInFlight = false;
  private readonly challengeTimestamps: number[] = [];

  constructor(
    readonly path: string,
    private readonly dialers: ReadonlyMap<string, Dialer>,
    private readonly log: ExecLog = () => undefined,
    private readonly options: ReachServerOptions = {},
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

  private nowMs(): number {
    return (this.options.now ?? Date.now)();
  }

  private isObserveEnabled(): boolean {
    const opt = this.options.observeEnabled;
    if (typeof opt === 'function') return opt();
    if (typeof opt === 'boolean') return opt;
    return this.options.prove !== undefined;
  }

  private resolveWitnessHost():
    | { ok: true; hostId: string; dialer: Dialer; host: ReachServerWitnessHost }
    | { ok: false; error: ExecRpcError } {
    if (!this.isObserveEnabled() || !this.options.prove) {
      return {
        ok: false,
        error: {
          code: 'unsupported',
          message: 'terminal agent observation is disabled on this executor',
          retryable: false,
        },
      };
    }
    if (this.dialers.size > 1) {
      return {
        ok: false,
        error: {
          code: 'ambiguous_host',
          message: 'executor is joined to more than one host; process proof cannot select a host',
          retryable: false,
        },
      };
    }
    const first = this.dialers.entries().next();
    if (first.done) {
      return {
        ok: false,
        error: {
          code: 'unsupported',
          message: 'no host is configured on this executor',
          retryable: false,
        },
      };
    }
    const [targetHostId, dialer] = first.value;
    if (dialer.status !== 'live') {
      return {
        ok: false,
        error: {
          code: 'host_unreachable',
          message: 'host link is disconnected',
          retryable: true,
        },
      };
    }
    const host = this.options.hosts?.get(targetHostId);
    if (!host?.supportsWitness()) {
      return {
        ok: false,
        error: {
          code: 'unsupported',
          message: 'the host does not support witnessed agent RPC (agent.rpc.as)',
          retryable: false,
        },
      };
    }
    return { ok: true, hostId: targetHostId, dialer, host };
  }

  private onConnection(socket: Socket): void {
    const state: ClientState = { socket, controllers: new Set() };
    this.clients.add(state);

    let auth:
      | { mode: 'token'; token: ExecSessionToken; hostId: string }
      | { mode: 'witness'; hostId: string; as: ExecRpcAs; anchor: string; scanRev: number }
      | undefined;
    let pendingChallenge: { nonce: string; expiresAt: number } | undefined;
    let attemptedHello = false;
    let attemptedChallenge = false;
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

      if (!auth) {
        if (type === 'session.challenge') {
          if (attemptedHello) {
            write(
              resultFrame(id, {
                ok: false,
                error: { code: 'forbidden', message: 'cannot mix session.hello with process proof', retryable: false },
              }),
            );
            return;
          }
          attemptedChallenge = true;
          const target = this.resolveWitnessHost();
          if (!target.ok) {
            write(resultFrame(id, target));
            return;
          }
          const now = this.nowMs();
          const cutoff = now - CHALLENGE_WINDOW_MS;
          while (this.challengeTimestamps.length > 0 && this.challengeTimestamps[0]! <= cutoff) {
            this.challengeTimestamps.shift();
          }
          const limit = this.options.challengeLimitPerMin ?? DEFAULT_CHALLENGE_LIMIT_PER_MIN;
          if (this.challengeTimestamps.length >= limit) {
            const retryAt = this.challengeTimestamps[0]! + CHALLENGE_WINDOW_MS;
            write(
              resultFrame(id, {
                ok: false,
                error: {
                  code: 'rate_limited',
                  message: `too many process-proof challenges (${limit} a minute); retry in ${Math.max(1, Math.ceil((retryAt - now) / 1000))} s`,
                  retryable: true,
                  detail: { retryAt, retryAfterMs: Math.max(0, retryAt - now) },
                },
              }),
            );
            return;
          }
          const ttlMs = this.options.challengeTtlMs ?? REACH_CHALLENGE_TTL_MS;
          const nonce = `aioc_${randomBytes(16).toString('hex')}`;
          this.challengeTimestamps.push(now);
          pendingChallenge = { nonce, expiresAt: now + ttlMs };
          write(resultFrame(id, { ok: true, value: { nonce, ttlMs } }));
          return;
        }

        if (type === 'session.prove') {
          if (attemptedHello) {
            pendingChallenge = undefined;
            write(
              resultFrame(id, {
                ok: false,
                error: { code: 'forbidden', message: 'cannot mix session.hello with process proof', retryable: false },
              }),
            );
            return;
          }
          attemptedChallenge = true;
          const challenge = pendingChallenge;
          pendingChallenge = undefined;
          const req = { nonce: f.nonce, pid: f.pid };
          if (!check(SessionProveRequest, req)) {
            write(
              resultFrame(id, {
                ok: false,
                error: { code: 'unproven', message: 'session.prove requires valid nonce and pid', retryable: false },
              }),
            );
            return;
          }
          const now = this.nowMs();
          if (!challenge || challenge.nonce !== req.nonce || now > challenge.expiresAt) {
            write(
              resultFrame(id, {
                ok: false,
                error: {
                  code: 'unproven',
                  message: !challenge
                    ? 'no active challenge on this connection'
                    : challenge.nonce !== req.nonce
                      ? 'challenge nonce does not match this connection'
                      : 'challenge nonce expired',
                  retryable: false,
                },
              }),
            );
            return;
          }
          if (this.proveInFlight) {
            write(
              resultFrame(id, {
                ok: false,
                error: { code: 'rate_limited', message: 'another process proof is already in flight', retryable: true },
              }),
            );
            return;
          }
          const target = this.resolveWitnessHost();
          if (!target.ok) {
            write(resultFrame(id, target));
            return;
          }
          this.proveInFlight = true;
          let proof: ProofResult;
          try {
            proof = await this.options.prove!(req.pid, req.nonce);
          } catch (err) {
            this.log('error', `reach proof error: ${err instanceof Error ? err.message : String(err)}`);
            if (!closed) {
              write(
                resultFrame(id, {
                  ok: false,
                  error: { code: 'unproven', message: 'process proof failed', retryable: false },
                }),
              );
            }
            return;
          } finally {
            this.proveInFlight = false;
          }
          if (closed) return;
          if (!proof.ok) {
            write(
              resultFrame(id, {
                ok: false,
                error: { code: proof.code, message: proof.message, retryable: proof.retryable },
              }),
            );
            return;
          }

          const as: ExecRpcAs = { ref: proof.ref, nativeId: proof.nativeId };
          target.host.flushObservedIfNeeded(proof.scanRev);
          const ac = new AbortController();
          state.controllers.add(ac);
          const ans = await target.dialer.callRpc({ as }, 'caller.whoami', {}, EXEC_RPC_LIMITS.defaultDeadlineMs, ac.signal);
          state.controllers.delete(ac);
          if (closed) return;
          if (!ans.ok) {
            write(resultFrame(id, ans));
            return;
          }
          auth = { mode: 'witness', hostId: target.hostId, as, anchor: proof.anchor, scanRev: proof.scanRev };
          write(resultFrame(id, ans));
          return;
        }

        if (type === 'session.hello') {
          if (pendingChallenge || attemptedChallenge) {
            pendingChallenge = undefined;
            write(
              resultFrame(id, {
                ok: false,
                error: { code: 'forbidden', message: 'cannot mix session.hello with process proof', retryable: false },
              }),
            );
            return;
          }
          attemptedHello = true;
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
          const ans = await dialer.callRpc({ token: rawTok }, 'caller.whoami', {}, EXEC_RPC_LIMITS.defaultDeadlineMs, ac.signal);
          state.controllers.delete(ac);
          if (closed) return;
          if (!ans.ok) {
            if (!ans.error.retryable) helloRejected = true;
            write(resultFrame(id, ans));
            return;
          }
          auth = { mode: 'token', token: rawTok, hostId: parsedHost };
          write(resultFrame(id, ans));
          return;
        }

        write(
          resultFrame(id, {
            ok: false,
            error: { code: 'unauthorized', message: 'session.hello or session.prove required first', retryable: false },
          }),
        );
        return;
      }

      if (type === 'session.prove') {
        write(
          resultFrame(id, {
            ok: false,
            error: { code: 'unproven', message: 'connection is already authenticated', retryable: false },
          }),
        );
        return;
      }

      if (
        type === 'session.challenge' ||
        type === 'session.hello' ||
        type === 'host.hello' ||
        type.startsWith('host.') ||
        type === 'module.connect'
      ) {
        write(
          resultFrame(id, {
            ok: false,
            error: {
              code: 'forbidden',
              message: `operation ${type} is forbidden for ${auth.mode === 'token' ? 'session tokens' : 'witnessed sessions'}`,
              retryable: false,
            },
          }),
        );
        return;
      }

      if (auth.mode === 'witness' && this.options.isAnchorLive && !this.options.isAnchorLive(auth.anchor)) {
        failAndClose(id, {
          code: 'unauthorized',
          message: 'the terminal agent ended',
          retryable: false,
        });
        return;
      }

      const dialer = this.dialers.get(auth.hostId);
      if (!dialer) {
        write(
          resultFrame(id, {
            ok: false,
            error: { code: 'unauthorized', message: 'host dialer no longer active', retryable: false },
          }),
        );
        return;
      }

      let witnessHost: ReachServerWitnessHost | undefined;
      if (auth.mode === 'witness') {
        witnessHost = this.options.hosts?.get(auth.hostId);
        if (!witnessHost?.supportsWitness()) {
          write(
            resultFrame(id, {
              ok: false,
              error: { code: 'unsupported', message: 'the host does not support witnessed agent RPC (agent.rpc.as)', retryable: false },
            }),
          );
          return;
        }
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
      if (auth.mode === 'witness') witnessHost?.flushObservedIfNeeded(auth.scanRev);
      const rpcAuth = auth.mode === 'token' ? { token: auth.token } : { as: auth.as };
      void dialer
        .callRpc(rpcAuth, type, body, deadlineMs, ac.signal)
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
