import { closeSync, constants, fstatSync, openSync, readSync, statSync } from 'node:fs';
import { databasePath, parsed, readPart } from './native-history.js';
import { GeminiJobs } from './gemini-jobs.js';
import { openCodeRows } from './native-opencode.js';
import { digest, listOf, journalRows, RecordDecoder, type NativeRecord } from './native-records.js';
import { openCodeStore, sqlStore, type NativeKind } from './native-kind.js';
import type { TailLine, TailPoll } from './tail.js';

const BUDGET = 8 * 1024 * 1024;
const identity = (r: NativeRecord) => digest(r.key + ':' + r.k);
const taskKey = (r: NativeRecord) => digest(r.job ?? r.call ?? r.key);
const version = (r: NativeRecord) => digest(JSON.stringify(r));
export const nativeKey = (r: NativeRecord) => identity(r) + '.' + version(r);

export interface NativePosition {
  at?: string;
  count: number;
  live?: string[];
  trail?: string[];
  ts?: number;
  offset?: number;
}

function stamp(path: string) {
  const st = statSync(path, { throwIfNoEntry: false });
  return st && st.isFile() ? [st.ino, st.size, st.mtimeMs, st.ctimeMs].join('/') : '';
}

/** Tail JSONL at byte boundaries, keeping incomplete writes for the next poll. Monolithic
 * JSON and SQLite snapshots are reconciled by record identity, not by file length. */
export class NativeTail {
  private jobs?: GeminiJobs;
  private geminiEnd?: { record: NativeRecord; due: number };
  get waitingForTools() {
    return !!this.geminiEnd;
  }

  /** Gemini appends text, then rewrites the same id with scheduled and resolved
   * tool calls. A provisional answer must not close the turn before those calls. */
  private geminiRows(rows: NativeRecord[]) {
    if (this.geminiEnd) {
      if (!rows.length && this.geminiEnd.due > Date.now()) return rows;
      rows.unshift(this.geminiEnd.record);
      this.geminiEnd = undefined;
    }
    const calls = new Set(rows.filter((r) => r.k === 'tool' || r.k === 'job').map((r) => r.key.replace(/:call:\d+$/, ':finish')));
    const result = rows.filter((r) => r.k !== 'finish' || r.status !== 'completed' || !calls.has(r.key));
    const last = result.at(-1);
    if (!this.initial && last?.k === 'finish' && last.status === 'completed' && result.length > 1) {
      this.geminiEnd = { record: last, due: Date.now() + 250 };
      result.pop();
    }
    return this.jobs!.rows(result, this.initial);
  }
  private stamp = '';
  private next = 0;
  private seq = 0;
  private calls = new Map<string, string>();
  private active?: { key: string; ts: number };
  private decoder: RecordDecoder;
  private file = { ino: 0, pos: 0, marker: '' };
  private seen = new Map<string, string>();
  private pending: TailLine[] = [];
  private tried = 0;
  private initial = true;
  private cursor: NativePosition = { count: 0 };
  private live = new Set<string>();
  private trail = new Set<string>();

  constructor(
    private kind: NativeKind,
    private path: string,
  ) {
    this.decoder = new RecordDecoder(kind);
  }

  get offset() {
    return this.next;
  }
  receiptOffset() {
    return this.next;
  }
  reset(start: number) {
    this.next = start;
  }

  private jsonLines() {
    const fd = openSync(this.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const st = fstatSync(fd);
      if (!st.isFile()) return [];
      const read = (start: number, size: number) => {
        const buf = Buffer.allocUnsafe(size);
        return buf.subarray(0, readSync(fd, buf, 0, size, start));
      };
      const marker = (pos: number) => read(Math.max(0, pos - 160), Math.min(pos, 160)).toString('base64');
      const pos = this.file.pos;
      const resume = st.ino === this.file.ino && st.size > pos && marker(pos) === this.file.marker && st.size - pos <= BUDGET;
      let start = resume ? pos : Math.max(0, st.size - BUDGET);
      if (!resume) {
        this.decoder = new RecordDecoder(this.kind);
        if (this.kind === 'gemini') this.jobs = new GeminiJobs(this.path);
      }
      const buffer = read(start, Math.min(st.size - start, BUDGET));
      const records: NativeRecord[] = [];
      let i = !resume && start > 0 ? buffer.indexOf(10) + 1 : 0;
      while (i < buffer.length) {
        const end = buffer.indexOf(10, i);
        const v = parsed(buffer.toString('utf8', i, end < 0 ? buffer.length : end));
        if (end < 0 && !v) break;
        if (v) records.push(...this.decoder.decode(v, 'b' + (start + i)));
        i = end < 0 ? buffer.length : end + 1;
      }
      start += i;
      this.file = { ino: st.ino, pos: start, marker: marker(start) };
      return records;
    } finally {
      closeSync(fd);
    }
  }

  private read() {
    const db = sqlStore(this.kind);
    const file = db ? databasePath(this.path) : this.path;
    const nextStamp = stamp(file) + (db ? '/' + stamp(file + '-wal') : '');
    if (!nextStamp) return [];
    let rows: NativeRecord[];
    if (nextStamp === this.stamp) {
      if ((!this.geminiEnd || this.geminiEnd.due > Date.now()) && !this.jobs?.due) return [];
      rows = [];
    } else if (sqlStore(this.kind) && !openCodeStore(this.kind)) {
      rows = journalRows(this.kind, this.path);
    } else if (db) {
      const batch = openCodeRows(this.path, this.seq);
      rows = batch.rows;
      this.seq = batch.lastSeq;
      for (const r of rows) {
        if (r.k !== 'job' || !r.job || !r.call) continue;
        if (r.call === r.job) r.call = this.calls.get(r.job) ?? r.call;
        else this.calls.set(r.job, r.call);
      }
      // Escape twice before the first token can roll the prompt back to the composer.
      // This is an interrupted turn, even when no separate idle row was retained.
      if (this.active && batch.busy === false && !rows.some((r) => r.key === this.active!.key || (r.k === 'finish' && r.ts >= this.active!.ts))) {
        rows.push({ k: 'finish', key: 'rollback:' + this.active.key, ts: Date.now(), status: 'interrupted' });
      }
      if (batch.busy === true) {
        const prompt = rows.findLast((r) => r.k === 'user' && !r.source);
        if (prompt) this.active = { key: prompt.key, ts: prompt.ts };
      } else this.active = undefined;
    } else if (file.endsWith('.json')) {
      const doc = parsed(readPart(file, BUDGET));
      if (!doc) return [];
      rows = listOf(doc.messages ?? doc.history).flatMap((message, i) => this.decoder.decode(message, 'i' + i));
    } else rows = this.jsonLines();
    if (this.kind === 'gemini' && !file.endsWith('.json')) rows = this.geminiRows(rows);
    this.stamp = nextStamp;
    const unique = new Map<string, NativeRecord>();
    for (const r of rows) unique.set(identity(r), r);
    const updates: NativeRecord[] = [];
    for (const [key, r] of unique) {
      const mark = version(r);
      if (this.seen.get(key) === mark) continue;
      this.seen.delete(key);
      this.seen.set(key, mark);
      updates.push(r);
    }
    while (this.seen.size > 32768) this.seen.delete(this.seen.keys().next().value!);
    return updates;
  }

  /** Rebuild parser state up to a materialized row. The event count belongs to that row
   * alone, so a hundred streaming rewrites cannot hide the final answer on reconnect. */
  open(turns: number, previous: NativePosition | undefined, prime: (row: NativeRecord) => void) {
    const rows = this.read();
    let start = rows.length;
    const at = previous?.at;
    const index = at ? rows.findIndex((r) => identity(r) === at.split('.')[0]) : -1;
    if (index >= 0) {
      start = index;
      if (nativeKey(rows[index]!) === at) this.cursor = { at, count: previous!.count };
      for (const key of previous?.live ?? []) this.live.add(key);
    } else if (at && previous?.ts && sqlStore(this.kind)) {
      // A rolled-back prompt or a removed message no longer has a row to anchor to.
      // Resume at the first later prompt, without replaying the earlier transcript.
      const newTurn = rows.findIndex((r) => !r.source && r.k === 'user' && r.ts > previous.ts!);
      start = newTurn < 0 ? rows.length : newTurn;
      this.cursor = previous;
    } else {
      let remain = Math.max(1, turns);
      while (start > 0) {
        const r = rows[--start]!;
        if (r.k === 'user' && !r.source && !(r.steering && r.untilIdle) && --remain === 0) break;
      }
    }
    const carry = new Map<string, NativeRecord>();
    const settled = new Set<string>();
    for (const row of rows.slice(0, start)) {
      // Prime the originating turn before publishing a late result. Publishing only
      // after the rest of the replay must not associate it with the newest turn.
      prime(row);
      if (row.k === 'job') {
        const key = taskKey(row);
        // Silent Gemini exits are reconstructed after the last transcript row.
        // A launch already passed by this cursor and absent from its running
        // set was settled on a prior pass, possibly before many newer turns.
        if (row.pid && index >= 0 && !this.live.has(key)) settled.add(key);
        if ((this.live.has(key) && row.status !== 'running') || (index < 0 && row.status === 'running')) carry.set(key, row);
        else carry.delete(key);
      }
    }
    this.next = Math.max(start, previous?.offset ?? 0);
    const already = new Set(previous?.trail);
    this.pending = [...carry.values(), ...rows.slice(start)]
      .filter((r) => !(r.source || r.k === 'job') || (!already.has(nativeKey(r)) && !(r.pid && r.k === 'job' && settled.has(taskKey(r)))))
      .map((value) => ({ offset: this.next++, value }));
    this.initial = false;
    return start;
  }

  begin(row: NativeRecord, offset: number) {
    if (row.source || row.k === 'job') {
      this.trail.add(nativeKey(row));
      if (this.trail.size > 128) this.trail.delete(this.trail.values().next().value!);
    }
    if (row.k === 'job') {
      if (row.status === 'running') this.live.add(taskKey(row));
      else this.live.delete(taskKey(row));
      return;
    }
    if (row.source) return;
    const at = nativeKey(row);
    const skip = at === this.cursor.at ? this.cursor.count : 0;
    if (!skip) this.trail.clear();
    this.cursor = { at, count: 0, ts: row.ts, offset };
    return skip;
  }

  position(inRow: boolean): NativePosition {
    if (inRow) this.cursor.count++;
    return { ...this.cursor, ...(this.trail.size ? { trail: [...this.trail] } : {}), ...(this.live.size ? { live: [...this.live].slice(-128) } : {}) };
  }

  poll(): TailPoll {
    if (this.pending.length) {
      const lines = this.pending;
      this.pending = [];
      return { lines };
    }
    if (this.initial || Date.now() < this.tried) return { lines: [] };
    try {
      const lines = this.read().map((value) => ({ offset: this.next++, value }));
      return { lines };
    } catch {
      // A writer can hold an exclusive lock while migrating. Retry on the normal poll.
      this.tried = Date.now() + 300;
      return { lines: [] };
    }
  }
}
