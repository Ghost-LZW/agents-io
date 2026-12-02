import type { Duplex } from 'node:stream';

/** Structured JSON-RPC error matching the Persona runtime wire protocol. */
export class RpcError extends Error {
  override name = 'RpcError';
  readonly code?: string;
  readonly data?: Record<string, unknown>;

  constructor(message: string, code?: string, data?: Record<string, unknown>) {
    super(message);
    if (code !== undefined) this.code = code;
    if (data !== undefined) this.data = data;
  }
}

export interface PeerOptions {
  prefix?: string;
  onRequest?: (method: string, params: Record<string, unknown>, signal: AbortSignal) => Promise<unknown> | unknown;
  onEvent?: (event: string, params: Record<string, unknown>) => void;
  cancels?: Iterable<string>;
  maxLine?: number;
}

interface PendingCall {
  resolve: (v: unknown) => void;
  reject: (e: unknown) => void;
}

const DEFAULT_MAX_LINE = 64 * 1024 * 1024;

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Bidirectional JSON-lines RPC peer over a Unix domain socket or Duplex stream.
 * Speaks the exact wire framing of Persona's runtime socket protocol.
 */
export class Peer {
  private readonly prefix: string;
  private readonly onRequest?: PeerOptions['onRequest'];
  private readonly onEvent?: PeerOptions['onEvent'];
  private readonly cancels: Set<string> | null;
  private readonly maxLine: number;
  private next = 0;
  private readonly pending = new Map<string, PendingCall>();
  private readonly running = new Map<string, AbortController>();
  private closed = false;
  private partial: string[] = [];
  private partialLength = 0;
  private resolveDone!: (err?: unknown) => void;
  readonly done: Promise<unknown>;

  constructor(
    readonly socket: Duplex,
    opts: PeerOptions = {},
  ) {
    this.prefix = opts.prefix ?? 'a';
    this.onRequest = opts.onRequest;
    this.onEvent = opts.onEvent;
    this.cancels = opts.cancels ? new Set(opts.cancels) : null;
    this.maxLine = opts.maxLine ?? DEFAULT_MAX_LINE;
    this.done = new Promise((resolve) => {
      this.resolveDone = resolve;
    });
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string | Buffer) => this.read(String(chunk)));
    socket.on('close', () => this.close(new Error('connection closed')));
    socket.on('error', (err: Error) => this.close(err));
  }

  get isClosed(): boolean {
    return this.closed;
  }

  private read(text: string): void {
    let start = 0;
    let nl: number;
    while (!this.closed && (nl = text.indexOf('\n', start)) >= 0) {
      if (this.partialLength + nl - start > this.maxLine) {
        this.close(new Error('line too long'));
        return;
      }
      let line = text.slice(start, nl);
      if (this.partial.length > 0) {
        this.partial.push(line);
        line = this.partial.join('');
        this.partial = [];
        this.partialLength = 0;
      }
      start = nl + 1;
      if (line.trim() !== '') this.dispatch(line);
    }
    if (!this.closed && start < text.length) {
      const rest = start === 0 ? text : text.slice(start);
      this.partial.push(rest);
      this.partialLength += rest.length;
      if (this.partialLength > this.maxLine) this.close(new Error('line too long'));
    }
  }

  private dispatch(line: string): void {
    let m: unknown;
    try {
      m = JSON.parse(line);
    } catch {
      return;
    }
    if (!m || typeof m !== 'object' || Array.isArray(m)) return;
    const msg = m as Record<string, unknown>;
    if (typeof msg.method === 'string' && msg.id !== undefined) {
      void this.handle(String(msg.id), msg.method, (msg.params as Record<string, unknown>) ?? {});
    } else if (typeof msg.event === 'string') {
      if (msg.event === 'rpc.cancel') {
        const id = (msg.params as Record<string, unknown> | undefined)?.id;
        if (typeof id === 'string') {
          this.running.get(id)?.abort(new RpcError('request cancelled', 'cancelled'));
        }
        return;
      }
      try {
        this.onEvent?.(msg.event, (msg.params as Record<string, unknown>) ?? {});
      } catch {
        // Ignore handler exceptions on notifications.
      }
    } else if (msg.id !== undefined) {
      const id = String(msg.id);
      const p = this.pending.get(id);
      if (!p) return;
      this.pending.delete(id);
      if (msg.error && typeof msg.error === 'object') {
        const err = msg.error as Record<string, unknown>;
        p.reject(
          new RpcError(
            typeof err.message === 'string' ? err.message : 'error',
            typeof err.code === 'string' ? err.code : undefined,
            err.data && typeof err.data === 'object' ? (err.data as Record<string, unknown>) : undefined,
          ),
        );
      } else {
        p.resolve(msg.result);
      }
    }
  }

  private async handle(id: string, method: string, params: Record<string, unknown>): Promise<void> {
    const ac = new AbortController();
    this.running.set(id, ac);
    let out: Record<string, unknown>;
    try {
      if (!this.onRequest) throw new RpcError(`no handler for ${method}`, 'unsupported');
      const result = await this.onRequest(method, params, ac.signal);
      out = { id, result: result === undefined ? null : result };
    } catch (err) {
      const error: Record<string, unknown> = { message: messageOf(err) };
      if (err instanceof RpcError) {
        if (err.code !== undefined) error.code = err.code;
        if (err.data !== undefined) error.data = err.data;
      } else if (err && typeof err === 'object') {
        const e = err as { code?: unknown; data?: unknown };
        if (typeof e.code === 'string') error.code = e.code;
        if (e.data && typeof e.data === 'object') error.data = e.data;
      }
      out = { id, error };
    } finally {
      if (this.running.get(id) === ac) this.running.delete(id);
    }
    try {
      this.writeLine(`${JSON.stringify(out)}\n`);
    } catch (err) {
      this.writeLine(`${JSON.stringify({ id, error: { message: `encode error: ${messageOf(err)}`, code: 'internal' } })}\n`);
    }
  }

  private writeLine(line: string): boolean {
    if (this.closed) return false;
    this.socket.write(line);
    return true;
  }

  notify(event: string, params: Record<string, unknown> = {}): boolean {
    if (this.closed) return false;
    return this.writeLine(`${JSON.stringify({ event, params })}\n`);
  }

  call<T = unknown>(
    method: string,
    params: Record<string, unknown> = {},
    opts: { timeoutMs?: number; signal?: AbortSignal; cancel?: boolean } = {},
  ): Promise<T> {
    if (this.closed) return Promise.reject(new RpcError('connection closed', 'closed'));
    const id = `${this.prefix}${++this.next}`;
    let line: string;
    try {
      line = `${JSON.stringify({ id, method, params })}\n`;
    } catch (err) {
      return Promise.reject(new RpcError(`${method}: encode error: ${messageOf(err)}`, 'internal'));
    }
    return new Promise<T>((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let sent = false;
      const waitMs =
        typeof opts.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
          ? Math.min(2_147_483_647, Math.floor(opts.timeoutMs))
          : opts.timeoutMs === 0
            ? 0
            : 30_000;

      const sendCancel = () => {
        if (sent && (opts.cancel || this.cancels?.has(method))) {
          try {
            this.notify('rpc.cancel', { id });
          } catch {
            // ignore
          }
        }
      };

      const cleanup = () => {
        if (timer !== undefined) clearTimeout(timer);
        opts.signal?.removeEventListener('abort', onAbort);
      };

      const onAbort = () => {
        this.pending.delete(id);
        cleanup();
        sendCancel();
        reject(opts.signal?.reason ?? new RpcError('aborted', 'cancelled'));
      };

      this.pending.set(id, {
        resolve: (v) => {
          cleanup();
          resolve(v as T);
        },
        reject: (e) => {
          cleanup();
          reject(e);
        },
      });

      if (waitMs > 0) {
        timer = setTimeout(() => {
          this.pending.delete(id);
          cleanup();
          sendCancel();
          reject(new RpcError(`${method}: timed out`, 'timeout'));
        }, waitMs);
        timer.unref?.();
      }

      if (opts.signal) {
        if (opts.signal.aborted) {
          onAbort();
          return;
        }
        opts.signal.addEventListener('abort', onAbort, { once: true });
      }

      try {
        if (!this.writeLine(line)) throw new RpcError('connection closed', 'closed');
        sent = true;
      } catch (err) {
        this.pending.delete(id);
        cleanup();
        reject(err instanceof RpcError ? err : new RpcError(messageOf(err), 'closed'));
      }
    });
  }

  close(err?: unknown): void {
    if (this.closed) return;
    this.closed = true;
    const closedErr = new RpcError(err ? messageOf(err) : 'connection closed', 'closed');
    for (const p of this.pending.values()) p.reject(closedErr);
    this.pending.clear();
    for (const ac of this.running.values()) ac.abort(closedErr);
    this.running.clear();
    this.socket.destroy();
    this.resolveDone(err);
  }
}
