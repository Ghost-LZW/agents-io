/*
 * The plain half of the adapter wire (wire.ts has the frames' schemas): its size limits, the frame
 * types each side may send, the adapter's error and the JSONL codec. No TypeBox here
 * (`@agents-io/protocol/lite`), so a client that only speaks frames starts without building schemas.
 */

/** The largest blob `blob.get` answers with its bytes. */
export const BLOB_GET_MAX_BYTES = 16 * 1024 * 1024;
/**
 * The most bytes (before base64) one host-protocol `blob.get` answer or `blob.put` frame carries
 * (`HostBlobGet`, `HostBlobPut`): larger blobs are read in ranges and uploaded in parts.
 */
export const BLOB_FRAME_MAX_BYTES = 1024 * 1024;

/**
 * What this side of the harness bridge speaks beyond the original frames (`probe.features`):
 * `declares` (the probe answer's `declares` and `methods`), `detach`, `inject`, `closed`,
 * `nativeClient` (`nativeId.client`, `OpenResult`) and `blobs` (`blob.stat`, `blob.get`).
 */
export const HARNESS_BRIDGE_FEATURES = ['declares', 'detach', 'inject', 'closed', 'nativeClient', 'blobs', 'origin'] as const;

/** Frame types each side may send. Anything else must be ignored by the receiver. */
export const CHANNEL_HOST_FRAME_TYPES = ['hello', 'send', 'edit', 'finalize', 'retract', 'speak', 'typing', 'reconcile', 'result', 'shutdown'] as const;
export const CHANNEL_ADAPTER_FRAME_TYPES = ['result', 'inbound', 'log'] as const;
export const HARNESS_HOST_FRAME_TYPES = ['probe', 'open', 'startTurn', 'steer', 'cancelQueued', 'inject', 'interrupt', 'respond', 'close', 'detach', 'result', 'shutdown'] as const;
export const HARNESS_ADAPTER_FRAME_TYPES = ['result', 'event', 'nativeId', 'closed', 'blob.stat', 'blob.get', 'log'] as const;

/**
 * Error thrown by adapter methods. `code` and `retryable` travel through
 * `ResultFrame.error` unchanged when the adapter runs out of process.
 */
export class AdapterError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly retryable = false,
  ) {
    super(message);
    this.name = 'AdapterError';
  }
}

// ---- JSONL codec ----------------------------------------------------------

export function encodeFrame(frame: unknown): string {
  const line = JSON.stringify(frame);
  if (line.includes('\n')) throw new Error('frame serialization produced a newline');
  return line + '\n';
}

export interface FrameDecoderOptions {
  /** Longest line accepted, in UTF-16 code units. Longer lines are dropped and reported. Default 32Mi. */
  maxLineLength?: number;
}

/**
 * Splits a byte/text stream into JSON frames. Malformed and oversized lines are
 * reported to `onError` and skipped; they never break the stream.
 */
export class FrameDecoder {
  private buf = '';
  /** Where to resume looking for a newline in `buf`; everything before it has none. */
  private scanned = 0;
  /** Inside an oversized line: discard input until its newline. */
  private skipping = false;
  private readonly max: number;
  // One decoder for the whole stream, so multi-byte characters split across chunks survive.
  private readonly text = new TextDecoder();
  constructor(
    private readonly onError: (line: string, err: unknown) => void = () => {},
    opts: FrameDecoderOptions = {},
  ) {
    this.max = opts.maxLineLength ?? 32 * 1024 * 1024;
  }

  push(chunk: string | Uint8Array): unknown[] {
    this.buf += typeof chunk === 'string' ? chunk : this.text.decode(chunk, { stream: true });
    const out: unknown[] = [];
    let start = 0;
    let nl: number;
    while ((nl = this.buf.indexOf('\n', Math.max(start, this.scanned))) >= 0) {
      this.scanned = 0;
      if (this.skipping) this.skipping = false;
      else if (nl - start > this.max) this.tooLong(this.buf.slice(start, start + 200));
      else this.parse(this.buf.slice(start, nl).trim(), out);
      start = nl + 1;
    }
    this.buf = this.buf.slice(start);
    if (this.skipping) this.buf = '';
    else if (this.buf.length > this.max) {
      this.tooLong(this.buf.slice(0, 200));
      this.skipping = true;
      this.buf = '';
    }
    this.scanned = this.buf.length;
    return out;
  }

  private parse(line: string, out: unknown[]): void {
    if (!line) return;
    try {
      out.push(JSON.parse(line));
    } catch (err) {
      this.onError(line, err);
    }
  }

  private tooLong(head: string): void {
    this.onError(head, new Error(`line exceeds ${this.max} characters; dropped`));
  }
}
