import type { Readable, Writable } from 'node:stream';
import { BlobBytes, BlobStat, HARNESS_HOST_FRAME_TYPES, HarnessHostFrame, PROTOCOL_VERSION, check, errors, type BlobAccess } from '@agents-io/protocol';
import { FrameLink, isObject, wireError } from './link.js';
import { HarnessServer, type HarnessServerLogLevel, type ServedHarness } from './server.js';

/*
 * The program side of the harness bridge: serve an in-process `HarnessAdapter` as a JSONL program
 * on stdio, for the host's `bridge` harness kind (`spawnHarness`). What the adapter declares
 * statically and whether it has `detach` go into its answer to `probe`; its sessions' events go
 * out as `event` frames, its native ids as `nativeId` frames (with `nativeClient`'s command). A
 * program in another language speaks the same frames (`HarnessHostFrame` / `HarnessAdapterFrame`).
 * The sessions and the dispatch are `HarnessServer`'s (`server.ts`); this is its stdio transport.
 */

export interface ServeHarnessOptions {
  input?: Readable;
  output?: Writable;
}

const HOST_FRAME_TYPES = new Set<string>(HARNESS_HOST_FRAME_TYPES);

/**
 * Serve a harness adapter (or the factory of one, called at the first `probe`) as a JSONL program:
 * answers `probe` with its caps and declarations, opens sessions and dispatches their requests,
 * forwards their events, detaches at `detach` and disposes at `shutdown` (closing what is still
 * open, unless it detached). Resolves after `shutdown` or when the input ends; rejects when the
 * factory throws.
 *
 * stdout is the protocol channel: the adapter must log through `init.log`, never `console.log`.
 */
export function serveHarness(harness: ServedHarness, opts: ServeHarnessOptions = {}): Promise<void> {
  const input = opts.input ?? process.stdin;
  const output = opts.output ?? process.stdout;

  return new Promise<void>((resolve, reject) => {
    const pending = new Map<string, { resolve(v: unknown): void; reject(e: Error): void }>();
    let finished = false;
    let nextId = 0;

    const link = new FrameLink(
      input,
      output,
      (raw) => onFrame(raw),
      (line) => log('warn', 'dropping malformed line from host', { line: line.slice(0, 200) }),
      () => void finish(),
    );

    function log(level: HarnessServerLogLevel, msg: string, data?: unknown) {
      link.send({ v: PROTOCOL_VERSION, type: 'log', level, msg, ...(data !== undefined ? { data } : {}) });
    }

    const reply = (id: string, ok: boolean, value?: unknown, error?: { code: string; message: string; retryable?: boolean }) =>
      link.send({ v: PROTOCOL_VERSION, type: 'result', id, ok, ...(ok ? { value: value ?? null } : { error }) });

    /** A request to the host (`blob.stat` / `blob.get`). */
    const ask = (type: string, body: Record<string, unknown>) =>
      new Promise<unknown>((res, rej) => {
        const id = `a${++nextId}`;
        pending.set(id, { resolve: res, reject: rej });
        if (!link.send({ v: PROTOCOL_VERSION, type, id, ...body })) {
          pending.delete(id);
          rej(new Error('host connection closed'));
        }
      });

    const blobs: BlobAccess = {
      stat: async (ref) => {
        const v = await ask('blob.stat', { ref });
        if (v === null || v === undefined) return undefined;
        if (!check(BlobStat, v)) throw new Error(`blob.stat answered ${errors(BlobStat, v).slice(0, 3).join('; ')}`);
        return v;
      },
      get: async (ref) => {
        const v = await ask('blob.get', { ref });
        if (!check(BlobBytes, v)) throw new Error(`blob.get answered ${errors(BlobBytes, v).slice(0, 3).join('; ')}`);
        return { bytes: new Uint8Array(Buffer.from(v.base64, 'base64')), mime: v.mime, ...(v.name !== undefined ? { name: v.name } : {}) };
      },
    };

    const server = new HarnessServer(
      harness,
      {
        event: (sessionKey, generation, event) => link.send({ v: PROTOCOL_VERSION, type: 'event', sessionKey, generation, event }),
        nativeId: (sessionKey, nativeId, client) => link.send({ v: PROTOCOL_VERSION, type: 'nativeId', sessionKey, nativeId, ...(client ? { client } : {}) }),
        closed: (sessionKey, generation) => link.send({ v: PROTOCOL_VERSION, type: 'closed', sessionKey, generation }),
        log,
        fatal: (err) => void finish(err),
      },
      { blobs },
    );

    async function finish(err?: unknown): Promise<void> {
      if (finished) return;
      finished = true;
      for (const p of pending.values()) p.reject(new Error('host connection closed'));
      pending.clear();
      // Detached: what it runs carries on for the next host. Otherwise it stops (`dispose`).
      await server.stop();
      // Release stdin so a served process can exit; sockets are closed by the peer's end.
      input.destroy();
      if (output !== process.stdout && output !== input) output.end();
      if (err) reject(err);
      else resolve();
    }

    function onFrame(raw: unknown) {
      if (!isObject(raw) || typeof raw.type !== 'string') return log('warn', 'dropping frame without a type');
      if (!HOST_FRAME_TYPES.has(raw.type)) return log('debug', `ignoring unknown frame type ${raw.type}`);
      if (!check(HarnessHostFrame, raw)) {
        log('warn', `dropping invalid ${raw.type} frame`, { errors: errors(HarnessHostFrame, raw).slice(0, 3) });
        if (typeof raw.id === 'string' && raw.type !== 'result') reply(raw.id, false, undefined, { code: 'invalid_frame', message: `${raw.type} frame failed validation`, retryable: false });
        return;
      }
      const f = raw as HarnessHostFrame;
      if (f.type === 'shutdown') return void finish();
      if (f.type === 'result') {
        const p = pending.get(f.id);
        if (!p) return;
        pending.delete(f.id);
        if (f.ok) p.resolve(f.value);
        else p.reject(Object.assign(new Error(f.error?.message ?? 'host refused'), { code: f.error?.code }));
        return;
      }
      void server.dispatch(f).then(
        (value) => reply(f.id, true, value),
        (err: unknown) => reply(f.id, false, undefined, wireError(err, 'adapter_error')),
      );
    }
  });
}
