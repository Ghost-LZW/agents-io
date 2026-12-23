import { createHash } from 'node:crypto';
import { closeSync, openSync, readSync, statSync } from 'node:fs';

/*
 * The incremental JSONL reader of a transcript (docs/design/observe-only §4.1, §4.2). It only ever
 * opens the one file it is given. The offset moves past whole lines only; an unfinished last line
 * waits for the next poll. A file that shrank below the offset, changed its `dev:ino`, or no longer
 * has a line end just before the offset was rewritten: reading goes on after the line whose key is
 * the last one read. A rewrite may be seen half done (emptied, or partly written), so the search for
 * that line goes on while the new file grows; only when a poll finds it neither there nor growing
 * does it say `lost`, and the caller opens it again (`findOpening`) with a fresh parser.
 */

export interface TailLine {
  /** Byte offset of the line's first byte. */
  offset: number;
  value: unknown;
}

export interface TailOptions {
  /** Lines starting with one of these bytes are skipped before JSON parsing (Claude's `api-request*`). */
  skipPrefixes?: readonly string[];
  /** Longer lines are skipped. Default 16 MiB. */
  maxLine?: number;
  /** The key a rewrite resumes after (Claude `uuid`). */
  keyOf?: (value: unknown) => string | undefined;
  /**
   * Verify a bounded tail digest before `offset` whenever size or mtime/ctime changes, catching
   * in-place step rewrites that keep the same inode and size or land a newline at `offset - 1`.
   */
  verifyTail?: boolean;
  log?: (msg: string) => void;
}

export interface TailPoll {
  lines: TailLine[];
  /** The file was rewritten: `resumed` after the last key read, or `lost` (that line is gone and the file stopped growing). */
  rewritten?: 'resumed' | 'lost';
}

const CHUNK = 1024 * 1024;
const VERIFY_TAIL_BYTES = 4096;
export const MAX_LINE = 16 * 1024 * 1024;
const NL = 0x0a;

/** Claude Code writes every `api-request*` line so; they are large and carry nothing a session shows. */
export const CLAUDE_SKIP_PREFIXES = ['{"type":"api-request'] as const;

export const claudeKey = (v: unknown): string | undefined => {
  const u = (v as { uuid?: unknown } | null)?.uuid;
  return typeof u === 'string' ? u : undefined;
};

export class JsonlTail {
  private fileId: string | undefined;
  /** Every byte before it is a whole line already read. */
  offset: number;
  /** The size the last read went up to (an unfinished line below it is not read again until the file grows). */
  private readTo = -1;

  receiptOffset(): number | undefined {
    const info = statSync(this.path);
    if (this.seek !== undefined || this.fileId !== `${info.dev}:${info.ino}` || info.size < this.offset) return undefined;
    return info.size;
  }
  /** The key of the last line read. */
  lastKey: string | undefined;
  /** Inside a line longer than `maxLine`: skip to its end. */
  private skipping = false;
  /** After a rewrite: the key being looked for in the new file (lines before it are not handed on). */
  private seek: string | undefined;
  /** Tail witness before `offset` when `opts.verifyTail` is enabled. */
  private tailDigest: string | undefined;
  private readonly skip: Buffer[];
  private readonly maxLine: number;

  constructor(
    readonly path: string,
    private readonly opts: TailOptions = {},
    start = 0,
  ) {
    this.offset = start;
    this.skip = (opts.skipPrefixes ?? []).map((p) => Buffer.from(p));
    this.maxLine = opts.maxLine ?? MAX_LINE;
  }

  /** Continue from `offset` (a fresh open after `lost`, with a fresh parser: keys read before do not count). */
  reset(offset: number): void {
    this.offset = offset;
    this.readTo = -1;
    this.skipping = false;
    this.seek = undefined;
    this.lastKey = undefined;
    this.fileId = undefined;
    this.tailDigest = undefined;
  }

  poll(): TailPoll {
    let st;
    try {
      st = statSync(this.path);
    } catch {
      return { lines: [] };
    }
    const id = `${st.dev}:${st.ino}`;
    const checkContinues = st.size !== this.readTo || (this.opts.verifyTail === true && this.tailDigest !== undefined);
    if (this.fileId === undefined) this.fileId = id;
    else if (id !== this.fileId || st.size < this.offset || (checkContinues && !this.continuesAt(st.size))) {
      const nothingRead = this.offset === 0 && this.seek === undefined;
      this.fileId = id;
      this.offset = 0;
      this.readTo = -1;
      this.skipping = false;
      this.tailDigest = undefined;
      this.seek ??= this.lastKey;
      // Nothing read yet: the new file is read from its start. Read but no key to find again: lost.
      if (this.seek === undefined && !nothingRead) return { lines: [], rewritten: 'lost' };
    }
    if (st.size === this.readTo || st.size <= this.offset) {
      // Still looking for the last key, and the new file did not grow since the last look: it is gone.
      if (this.seek !== undefined && st.size === this.readTo) {
        this.seek = undefined;
        return { lines: [], rewritten: 'lost' };
      }
      if (this.seek !== undefined) this.readTo = st.size;
      return { lines: [] };
    }
    const lines: TailLine[] = [];
    let rewritten: TailPoll['rewritten'];
    this.read(st.size, (line) => {
      if (this.seek !== undefined) {
        if (this.opts.keyOf?.(line.value) === this.seek) {
          this.seek = undefined;
          rewritten = 'resumed';
        }
        return;
      }
      lines.push(line);
      const k = this.opts.keyOf?.(line.value);
      if (k !== undefined) this.lastKey = k;
    });
    if (this.opts.verifyTail && this.offset > 0 && !this.skipping && this.seek === undefined) this.tailDigest = this.digestAt(this.offset);
    return { lines, ...(rewritten ? { rewritten } : {}) };
  }

  /** SHA-256 of the last `VERIFY_TAIL_BYTES` bytes ending at `end`. */
  private digestAt(end: number): string | undefined {
    const start = Math.max(0, end - VERIFY_TAIL_BYTES);
    const len = end - start;
    if (len <= 0) return undefined;
    const fd = openSync(this.path, 'r');
    try {
      const b = Buffer.allocUnsafe(len);
      const n = readSync(fd, b, 0, len, start);
      if (n !== len) return undefined;
      return createHash('sha256').update(b).digest('hex');
    } finally {
      closeSync(fd);
    }
  }

  /** The byte before `offset` is still a line end (a file rewritten in place, as long as before, is not). */
  private continuesAt(size: number): boolean {
    if (this.offset === 0 || this.skipping || size < this.offset) return true;
    if (this.opts.verifyTail && this.tailDigest !== undefined) {
      return this.digestAt(this.offset) === this.tailDigest;
    }
    const fd = openSync(this.path, 'r');
    try {
      const b = Buffer.alloc(1);
      return readSync(fd, b, 0, 1, this.offset - 1) === 1 && b[0] === NL;
    } finally {
      closeSync(fd);
    }
  }

  /** Read [offset, size) and hand each whole line on; the offset ends after the last `\n`. */
  private read(size: number, each: (l: TailLine) => void): void {
    const fd = openSync(this.path, 'r');
    try {
      let pos = this.offset;
      let lineStart = this.offset;
      let parts: Buffer[] = [];
      let partLen = 0;
      const buf = Buffer.allocUnsafe(CHUNK);
      while (pos < size) {
        const n = readSync(fd, buf, 0, Math.min(CHUNK, size - pos), pos);
        if (n <= 0) break;
        let from = 0;
        for (let i = 0; i < n; i++) {
          if (buf[i] !== NL) continue;
          const end = pos + i + 1;
          if (this.skipping) {
            this.skipping = false;
            this.opts.log?.(`skipped a transcript line longer than ${this.maxLine} bytes`);
          } else {
            const piece = buf.subarray(from, i);
            const line = partLen ? Buffer.concat([...parts, piece]) : piece;
            if (line.length <= this.maxLine) this.emit(line, lineStart, each);
            else this.opts.log?.(`skipped a transcript line of ${line.length} bytes`);
          }
          parts = [];
          partLen = 0;
          from = i + 1;
          lineStart = end;
          this.offset = end;
        }
        if (from < n && !this.skipping) {
          parts.push(Buffer.from(buf.subarray(from, n)));
          partLen += n - from;
          if (partLen > this.maxLine) {
            // Too long already: drop it and skip to its end, without reading it again.
            this.skipping = true;
            parts = [];
            partLen = 0;
          }
        }
        pos += n;
      }
      if (this.skipping) this.offset = pos;
      this.readTo = size;
    } finally {
      closeSync(fd);
    }
  }

  private emit(line: Buffer, offset: number, each: (l: TailLine) => void): void {
    for (const p of this.skip) if (line.length >= p.length && line.subarray(0, p.length).equals(p)) return;
    if (line.length === 0 || (line.length === 1 && line[0] === 0x0d)) return;
    let value: unknown;
    try {
      value = JSON.parse(line.toString('utf8'));
    } catch {
      return;
    }
    each({ offset, value });
  }
}

/** Every whole line of [from, to), parsed (`from` must be a line start). */
function linesIn(path: string, from: number, to: number, skip: readonly Buffer[], filter?: (raw: Buffer) => boolean): TailLine[] {
  const out: TailLine[] = [];
  if (to <= from) return out;
  const fd = openSync(path, 'r');
  try {
    const buf = Buffer.allocUnsafe(to - from);
    let got = 0;
    while (got < buf.length) {
      const n = readSync(fd, buf, got, buf.length - got, from + got);
      if (n <= 0) break;
      got += n;
    }
    let start = 0;
    for (let i = 0; i < got; i++) {
      if (buf[i] !== NL) continue;
      const line = buf.subarray(start, i);
      const offset = from + start;
      start = i + 1;
      if (!line.length || skip.some((p) => line.length >= p.length && line.subarray(0, p.length).equals(p))) continue;
      if (filter && !filter(line)) continue;
      try {
        out.push({ offset, value: JSON.parse(line.toString('utf8')) });
      } catch {}
    }
  } finally {
    closeSync(fd);
  }
  return out;
}

/** The offset of the first line that starts at or after `pos` (a line start itself when `pos` is 0 or follows a `\n`). */
function lineStartAtOrAfter(path: string, pos: number, size: number): number {
  if (pos <= 0) return 0;
  const fd = openSync(path, 'r');
  try {
    const buf = Buffer.allocUnsafe(64 * 1024);
    let at = pos - 1;
    while (at < size) {
      const n = readSync(fd, buf, 0, Math.min(buf.length, size - at), at);
      if (n <= 0) break;
      const i = buf.subarray(0, n).indexOf(NL);
      if (i >= 0) return at + i + 1;
      at += n;
    }
    return size;
  } finally {
    closeSync(fd);
  }
}

export interface OpeningOptions {
  /** The line that opens a turn. */
  opensTurn: (value: unknown) => boolean;
  /** A line that carries a plan (its tool call); `rawHint` narrows the lines parsed for it. */
  isPlan?: (value: unknown) => boolean;
  planHint?: string;
  /** How many turns back to start (1: the last). */
  turns?: number;
  skipPrefixes?: readonly string[];
  window?: number;
  /** Stop growing the window past this many bytes once at least one turn opener is found (first-page history cap). */
  maxWindow?: number;
  planChunk?: number;
  planCap?: number;
}

/**
 * Where a first adoption starts reading (§4.2): the start of the last turn (or the last `turns`),
 * found in a window from the end that grows ×4; and the latest plan line before it, found by
 * scanning back in chunks (capped), so the plan is there.
 */
export function findOpening(path: string, o: OpeningOptions): { start: number; plan?: TailLine } {
  const size = statSync(path).size; // throws when the file is gone: the caller says so
  const skip = (o.skipPrefixes ?? []).map((p) => Buffer.from(p));
  const want = Math.max(1, o.turns ?? 1);
  let window = o.window ?? 1024 * 1024;
  let start = 0;
  for (;;) {
    const from = lineStartAtOrAfter(path, size - window, size);
    const openers = linesIn(path, from, size, skip).filter((l) => o.opensTurn(l.value));
    if (openers.length >= want) {
      start = openers[openers.length - want]!.offset;
      break;
    }
    if (from === 0 || (o.maxWindow !== undefined && window >= o.maxWindow && openers.length > 0)) {
      start = openers[0]?.offset ?? 0;
      break;
    }
    window *= 4;
  }
  if (!o.isPlan || start === 0) return { start };
  const chunk = o.planChunk ?? 512 * 1024;
  const cap = o.planCap ?? 16 * 1024 * 1024;
  const hint = o.planHint ? Buffer.from(o.planHint) : undefined;
  // Each step reads only the chunk before the last one read (whole lines), newest first.
  let end = start;
  for (let back = chunk; ; back += chunk) {
    const from = lineStartAtOrAfter(path, start - back, end);
    if (from < end) {
      const plans = linesIn(path, from, end, skip, hint ? (raw) => raw.includes(hint) : undefined).filter((l) => o.isPlan!(l.value));
      if (plans.length) return { start, plan: plans[plans.length - 1]! };
      end = from;
    }
    if (from === 0 || back >= cap) return { start };
  }
}

export interface ContinuationScan {
  /** Byte offset in the continued transcript immediately after `seekKey` (or `0` when `seekKey` is absent). */
  resumeOffset: number;
  /** True when `seekKey` was found (or no `seekKey` was needed). */
  found: boolean;
  /** Byte offset of `turnKey` in the continued transcript when seen before `resumeOffset`. */
  turnStart?: number;
  /** File size observed during this scan. */
  size: number;
}

/**
 * Scan a continued Claude Code transcript (`continued-in`) to resume right after `seekKey` without
 * re-emitting copied history, while also locating `turnKey` for an in-progress turn's reopen cursor.
 */
export function scanContinuationFile(
  path: string,
  seekKey: string | undefined,
  turnKey: string | undefined,
  keyOf: (value: unknown) => string | undefined,
  skipPrefixes: readonly string[] = CLAUDE_SKIP_PREFIXES,
): ContinuationScan | undefined {
  let size: number;
  try {
    size = statSync(path).size;
  } catch {
    return undefined;
  }
  if (seekKey === undefined) return { resumeOffset: 0, found: true, size };
  let turnStart: number | undefined;
  const tail = new JsonlTail(path, { skipPrefixes }, 0);
  for (;;) {
    const r = tail.poll();
    for (let i = 0; i < r.lines.length; i++) {
      const l = r.lines[i]!;
      const k = keyOf(l.value);
      if (turnKey !== undefined && turnStart === undefined && k === turnKey) turnStart = l.offset;
      if (k === seekKey) {
        const resumeOffset = i + 1 < r.lines.length ? r.lines[i + 1]!.offset : tail.offset;
        return { resumeOffset, found: true, ...(turnStart !== undefined ? { turnStart } : {}), size };
      }
    }
    if (!r.lines.length) break;
  }
  return { resumeOffset: 0, found: false, ...(turnStart !== undefined ? { turnStart } : {}), size };
}
