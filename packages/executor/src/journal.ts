import {
  closeSync,
  fsyncSync,
  ftruncateSync,
  openSync,
  readdirSync,
  readSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from 'node:fs';
import { open as openAsyncFs, type FileHandle } from 'node:fs/promises';
import { join } from 'node:path';
import { ensurePrivateDir, type ExecEv, type ExecError, type ExecTurnState, type HarnessEvent } from '@agents-io/protocol';
import { randomId } from './ids.js';
import type { InputRes, InputState, InputStep } from './observe/input.js';
import type { OpenBody } from './open-args.js';

/*
 * The executor's journal for one host (docs/design/host-executor §6.5): append-only JSONL segments
 * `seg-<n>.jsonl`, plain so another implementation reads the same files. It holds what at-most-once
 * and replay need, and nothing else: the binding records, every intent (fsynced before the harness
 * is called), every command result until the host's `rack` covers it, every durable event until the
 * host's `ack` covers it, the last `syncN` and the highest `hostEpoch` seen. At start the segments
 * are scanned to rebuild that state; a record cut short by a crash is dropped.
 *
 * Records (`k`): `jid`, `bind`, `gen` (a rebind), `native`, `ev`, `intent`, `res`, `turn` (a turn
 * ended here without an event: its session was closed by the host), `ack` and `rack` (hints: the
 * authoritative values come with `resume`), `sync`, `epoch`, `forget`, and a pane start's `tab`,
 * `tab.done` and `launch` (docs/design/session-placement §5.3; a start again after an exit, step
 * 1c, journals them again under the `startTurn`'s `cid`), and pane input's steps `input`
 * (docs/design/observe-only §5.3, §5.4: `intent`, `pasted`, `entered` fsynced before their bytes;
 * `res` journaled right after the event it came with), and a pane key's `key` (observe-only §6, §5.7
 * increment 5: a card's arrow or Enter, a deny's or a stop's Escape, fsynced before the key, under
 * the command's `cid`: a command with a journaled key is never run again), and closing what it
 * opened (docs/design/session-placement §5.7): `tab.moved` (the tab's terminal found again under a
 * new id), `close` (fsynced before the first signal or herdr write of a close), `close.sig` (fsynced
 * right before each signal), `close.done`, `tab.gone` (herdr removed it by itself, or `left`: its
 * process left the binding's conversation). `Journal.tabs`
 * keeps every tab a pane start opened (not only a binding's last), across `forget`, until a close
 * ends it or it is found gone. `Journal.read` scans without writing (a dry run's).
 *
 * An observe session's `ev` carries `obs`, the transcript cursor its event came from
 * (docs/design/observe-only §4.6), in the same record, so the cursor and its event are journaled
 * together. The journal keeps each binding's last one (its reopen point at start) and the last one
 * per native id (a re-follow under a new `bid` continues from it), across `forget` and segments.
 *
 * Compaction writes a self-contained checkpoint segment (`seg-<K>.jsonl`) bracketed by
 * `checkpoint.begin` and `checkpoint.end`, rotates appends to `seg-(K+1).jsonl` before streaming,
 * atomically renames `compact-<K>.tmp` into place, unlinks pre-checkpoint segments, and advances
 * `floorN` up to `rackN` (capped strictly below any open turn or respond intent).
 */

/** Event classes (§6.1): A is never dropped and is fsynced before it is sent; B is fsynced (batched) before it is sent. Ephemeral events never reach the journal. */
export type EventClass = 'A' | 'B';

export type JournalRecord =
  | { k: 'jid'; jid: string; at: number }
  /**
   * `paneAgain` (session-placement §5.6 step 1c): a pane binding opened to start again after its
   * terminal UI exited, with no session (its next `startTurn` opens one, and a tab): never followed
   * at start; cleared by the next `tab` of that binding. A binding with no pane record yet (an
   * observed terminal agent that exited, decision 68) gets one here, under the cid `again:<esid>`,
   * with `hand` the pane it ran in when herdr answered for one.
   */
  | { k: 'bind'; bid: string; esid: string; gen: number; he: number; harness: string; open: OpenBody; nativeId?: string; followQuestions?: true; paneAgain?: true; hand?: HandPaneRecord }
  | { k: 'gen'; bid: string; gen: number; he: number }
  | { k: 'native'; bid: string; nativeId: string }
  | { k: 'ev'; bid: string; esid: string; gen: number; x: number; cls: EventClass; e: HarnessEvent; task?: ExecEv['task']; agyWake?: ExecEv['agyWake']; closed?: { reason: string }; obs?: ObsRecordCursor }
  | { k: 'intent'; bid: string; cid: string; n: number; turnId: string; inst: string }
  | { k: 'res'; bid: string; cid: string; n: number; ok: boolean; value?: unknown; error?: ExecError }
  | { k: 'ack'; bid: string; x: number; floor?: true }
  | { k: 'rack'; bid: string; n: number }
  | { k: 'turn'; bid: string; turnId: string; state: 'lost' }
  /**
   * Executor handover adoption (EU-4): advances an open turn's state to `'running'` owned by this
   * `inst` (never leaving `state === 'intent'` with `t.inst === this.instanceId`).
   */
  | { k: 'turn.adopt'; bid: string; turnId: string; inst: string }
  | { k: 'sync'; syncN: number }
  | { k: 'epoch'; he: number }
  | { k: 'forget'; bid: string }
  /** An observe binding the host closed: never reopened at start (a new `bind` opens it again). */
  | { k: 'end'; bid: string }
  /**
   * A pane start (docs/design/session-placement §5.2, §5.3), under the open's `cid`: `tab` before
   * herdr is asked for a tab (fsynced), `tab.done` with what it opened, `launch` before the launch
   * line (fsynced; the uuid is then excluded from the observe scan). Kept across `forget`.
   */
  | { k: 'tab'; bid: string; cid: string; kind?: string }
  /** `label` and `at` (§5.7: the clean-up's listing), `serverId` herdr's identity of that server then, when it says one. */
  | { k: 'tab.done'; bid: string; cid: string; server: string; tab: string; pane: string; terminal?: string; label?: string; labelId?: string; serverId?: string; at?: number; kind?: string }
  | { k: 'tab.label'; bid: string; cid: string; seq: number; label?: string }
  /** §5.7: the tab of that start found again (its process, after a herdr restart that renumbered): its pane and terminal now. */
  | { k: 'tab.moved'; bid: string; cid: string; pane: string; terminal?: string }
  /**
   * §5.7: the tab of that start is gone by itself (herdr lists no pane under its terminal id and no
   * process of ours runs): forgotten, so the clean-up stops asking herdr about it. Nothing is closed.
   * `left`: its process left the binding's conversation instead (a `/clear`, a `/resume`; decision
   * 68): it runs on as another conversation's, so the binding forgets the tab the same way and never
   * follows that process again (a reopen starts its conversation again, step 1c).
   */
  | { k: 'tab.gone'; bid: string; cid: string; left?: true }
  /**
   * §5.7: a close of the tab of start `tab` (its `tab.done` cid), under the close's own `cid` (the
   * `paneClose` command's, or `e:<tab cid>` for an exit's): fsynced after every refusal passed and
   * before any signal or herdr write. `pid` / `start` the process it ends (the `launch`'s); `at`
   * (an exit's) when the pane closes. `held` (decision 68): the agent runs in a terminal agents-io
   * did not open (a person's pane a binding follows, a terminal it adopted; `tab` is then
   * `held:<pid>:<start>`, no tab record): its process is ended, that terminal is never closed;
   * `server` and `pane` herdr's when it runs in one, else empty.
   */
  | { k: 'close'; bid: string; cid: string; tab: string; why: 'archive' | 'close' | 'clean' | 'exited' | 'idle'; by?: string; pid?: number; start?: number; at?: number; force?: true; held?: { server: string; pane: string; terminal?: string; kind?: string } }
  /** §5.7: fsynced right before each signal of a close: a restart goes on only from one (a close without it is given up). */
  | { k: 'close.sig'; bid: string; cid: string; sig: 'SIGTERM' | 'SIGKILL' }
  /** §5.7: how a close ended: `closed` (the pane closed), `gone` (herdr had removed it), `kept` (not ours by then), `ended` (a `held` close: the agent ended, its terminal stays), `abandoned` (a restart before its signal), `failed` (`step`). */
  | { k: 'close.done'; bid: string; cid: string; result: 'closed' | 'gone' | 'kept' | 'ended' | 'abandoned' | 'failed'; step?: 'process' | 'tab'; why?: string }
  /**
   * `pid`: the tab's shell, which the launcher and then the terminal UI keep (`exec`); `start` its
   * start time (epoch seconds, step 1c: a restarted executor follows the same process again only when
   * pid and start match); `resume` a start again after an exit (`--resume <uuid>`, step 1c), whose
   * `cid` is the `startTurn`'s that opened its tab.
   */
  | { k: 'launch'; bid: string; cid: string; uuid?: string; server: string; pane: string; terminal?: string; pid?: number; start?: number; resume?: true; launchId: string; kind?: string }
  /** Native session id proved post-launch (`preassignsId: false` kinds). */
  | { k: 'pane.native'; bid: string; cid?: string; uuid: string }
  /** A person typed directly in this host-opened tab (`initiator: 'foreign'`). */
  | { k: 'tab.human'; bid: string; cid: string }
  /** A step of typed input into a pane (observe-only §5.3): keyed by the host turn. */
  | ({ k: 'input'; bid: string } & (InputStep | InputRes))
  /** A key into a pane (observe-only §6, §5.7), fsynced before it, under the command it answers (`r:<requestId>`, `i:<turnId>`). */
  | { k: 'key'; bid: string; cid: string; key: string }
  /**
   * Feature `respond.driven` (host-executor §5.3, HX-11): fsynced before calling `respond` on a
   * driven headless harness, so a crash before `res` never dispatches the same decision twice.
   */
  | { k: 'respond.intent'; bid: string; cid: string; n: number; requestId: string; inst: string }
  /** Shares the one-shot dispatch index and its compaction floor; no message content in the journal. */
  | { k: 'steer.intent'; bid: string; cid: string; n: number; turnId: string; inst: string }
  /** Checkpoint framing & snapshot records written by crash-safe compaction. */
  | { k: 'checkpoint.begin'; v: 1; seg: number }
  | { k: 'checkpoint.end'; v: 1; seg: number }
  | { k: 'watermark'; bid: string; lastX: number; maxN: number }
  | { k: 'obs.cursor'; key: string; obs: ObsRecordCursor }
  | { k: 'pane.snap'; pane: PaneRecord }
  | { k: 'tab.snap'; tab: TabRecord }
  | { k: 'close.snap'; close: CloseRecord }
  | {
      k: 'bind.snap';
      bid: string;
      esid: string;
      gen: number;
      he: number;
      harness: string;
      open: OpenBody;
      nativeId?: string;
      ended?: true;
      obs?: ObsRecordCursor;
      lastX: number;
      ackX: number;
      rackN: number;
      floorN: number;
      maxN: number;
      openRequests?: OpenRequestRecord[];
      respondIntents?: RespondIntentRecord[];
      inputs?: InputState[];
      keyed?: string[];
    }
  | { k: 'turn.snap'; bid: string; turn: TurnRecord };

/** A hand-opened herdr terminal followed by a driven pane binding (persisted across executor restarts, RS-10). */
export interface HandPaneRecord {
  server: string;
  pane: string;
  terminal?: string;
  pid: number;
  start?: number;
}

/** What the journal knows of a binding's pane start (the last open that asked for one). */
export interface PaneRecord {
  bid: string;
  cid: string;
  step: 'tab' | 'tab.done' | 'launch';
  kind?: string;
  humanTyped?: boolean;
  server?: string;
  tab?: string;
  pane?: string;
  terminal?: string;
  uuid?: string;
  pid?: number;
  /** The pid's start time (epoch seconds), journaled from step 1c on. */
  start?: number;
  /** A start again with `--resume <uuid>` after an exit (step 1c). */
  resume?: true;
  /** Its binding was opened to start again, with no session yet (`bind` with `paneAgain`, step 1c). */
  again?: true;
  /** Hand-opened terminal currently followed by this pane binding (cleared on exit, `paneAgain`, or new tab launch). */
  hand?: HandPaneRecord;
  /** The launched tab (`cid`) already emitted its terminal `closed` event; never re-emitted on restart. */
  ended?: true;
  /** Its process left this binding's conversation (`tab.gone` `left`): never followed again. */
  left?: true;
}

/** A tab a pane start opened (§5.7): what proves it this executor's own. */
export interface TabRecord {
  bid: string;
  /** The `tab.done`'s cid: the open's, or a start again's `startTurn`'s. */
  cid: string;
  kind?: string;
  humanTyped?: boolean;
  server: string;
  serverId?: string;
  tab: string;
  pane: string;
  terminal?: string;
  label?: string;
  /** Only a tab we created without a requested label. Never re-acquired by matching a name. */
  labelId?: string;
  labelSeq?: number;
  at?: number;
  /** The process launched in it (`launch`): the shell's pid, `exec`ed into the launcher, then the harness. */
  pid?: number;
  start?: number;
  uuid?: string;
}

/** A close (§5.7) and how far it got. */
export type CloseRecord = Extract<JournalRecord, { k: 'close' }> & { sig?: 'SIGTERM' | 'SIGKILL'; done?: Extract<JournalRecord, { k: 'close.done' }> };

export const tabKey = (bid: string, cid: string): string => `${bid} ${cid}`;

export type EvRecord = Extract<JournalRecord, { k: 'ev' }> & { bytes?: number };

/** An observe event's transcript cursor (`observe/session.ts` `ObsCursor`). */
export interface ObsRecordCursor {
  nativeId: string;
  fileKey: string;
  turnStart: number;
  n: number;
  /** The terminal agent's process (`pid:<pid>:<start>`). */
  owner?: string;
  /** The choiceless request open then. */
  blocked?: { requestId: string; turnId?: string };
  /** The menu card open then (observe-only §6): a reopen that finds the same menu keeps it, else resolves it. */
  card?: { requestId: string; fp: string; turnId?: string };
  questions?: import('./observe/codex-questions.js').QuestionCursor[];
  /** The model last reported via `session.ready` (`observe/session.ts` `ObsCursor`). */
  model?: string;
  /** Where the terminal agent ran: its directory and herdr pane (`observe/session.ts` `ObsCursor`). */
  cwd?: string;
  pane?: { server: string; id: string; terminal?: string };
}

function protectCardKeys(protectedCids: Set<string>, obs: ObsRecordCursor | undefined): void {
  if (obs?.card?.requestId) protectedCids.add(`r:${obs.card.requestId}`);
  for (const q of obs?.questions ?? []) if (q.state === 'pending') protectedCids.add(`r:${q.requestId}`);
}

export type ResRecord = Extract<JournalRecord, { k: 'res' }>;

/** What the journal knows of one turn. `intent`: journaled, no answer yet. */
export interface TurnRecord {
  turnId: string;
  cid: string;
  n: number;
  /** The process (`instanceId`) that journaled the intent. */
  inst: string;
  state: 'intent' | 'accepted' | 'running' | 'completed' | 'lost';
}

/** An open request of a driven headless binding tracked in the journal (withdrawn on executor restart, HX-11). */
export interface OpenRequestRecord {
  requestId: string;
  turnId?: string;
  audience?: HarnessEvent['audience'];
  proxy?: true;
}

/** A journaled `respond` intent (before calling a driven headless harness; cleared once `res` is written). */
export interface RespondIntentRecord {
  cid: string;
  n: number;
  requestId: string;
  inst: string;
}

export interface BindingState {
  bid: string;
  esid: string;
  gen: number;
  he: number;
  harness: string;
  open: OpenBody;
  nativeId?: string;
  /** The highest event sequence journaled. */
  lastX: number;
  /** Every event at or below it is in the host's log (the last `ack` seen). */
  ackX: number;
  /** Every result at or below it is recorded on the host (the last `rack` seen). */
  rackN: number;
  /** Results at or below it were compacted. */
  floorN: number;
  /** The highest command number journaled. */
  maxN: number;
  /** Durable events not yet acked, in `x` order (non-mutating view). */
  readonly events: EvRecord[];
  /** An observe binding's last transcript cursor (its reopen point). */
  obs?: ObsRecordCursor;
  /** Its session ended by itself (the last event carried `closed`): not reopened at start; a new `bind` clears it. */
  ended?: boolean;
  /** Command results by `cid`. */
  results: Map<string, ResRecord>;
  /** Pane input deliveries by host turn (observe-only §5.4): what a reopen needs. */
  inputs: Map<string, InputState>;
  /** Commands (`cid`) that pressed a key in a pane (observe-only §6, §5.7): never run again. */
  keyed: Set<string>;
  turns: Map<string, TurnRecord>;
  /** Requests opened and not yet resolved in this binding's journal (for orphan withdrawal at start, HX-11). */
  openRequests: Map<string, OpenRequestRecord>;
  /** Driven headless `respond` intents without a `res` yet, keyed by `cid` (at-most-once across restarts, HX-11). */
  respondIntents: Map<string, RespondIntentRecord>;
}

/** Progress emitted during async replay or compaction. */
export interface JournalProgress {
  stage: 'replaying' | 'compacting';
  bytesDone: number;
  bytesTotal: number;
  records: number;
  segmentsDone: number;
  segmentsTotal: number;
}

/** Thresholds governing automatic startup and runtime compaction. */
export interface CompactOptions {
  compactMinBytes?: number;
  compactMinSegments?: number;
  compactGarbageRatio?: number;
  compactCooldownMs?: number;
}

export interface JournalOpenAsyncOptions extends CompactOptions {
  signal?: AbortSignal;
  onProgress?: (p: JournalProgress) => void;
  autoCompact?: boolean;
}

interface ResolvedCompactOptions {
  compactMinBytes: number;
  compactMinSegments: number;
  compactGarbageRatio: number;
  compactCooldownMs: number;
}

interface BindingIndex {
  turnsByCid: Map<string, TurnRecord>;
  openTurns: Set<string>;
  evBuf: EvRecord[];
  evHead: number;
  unackedBytes: number;
}

interface BindingCompactionPlan {
  bid: string;
  snapshotFloorN: number;
  compactedResCids: string[];
  compactedTurnIds: string[];
}

interface CompactionPlan {
  checkpointSeg: number;
  baseArchivedBytes: number;
  baseArchivedSegs: number;
  records: JournalRecord[];
  bindings: BindingCompactionPlan[];
  compactedCloses: Array<[string, CloseRecord]>;
}

const SEGMENT_MAX = 16 * 1024 * 1024;
const SCAN_CHUNK_BYTES = 1024 * 1024;
const WRITE_BATCH_BYTES = 64 * 1024;
const YIELD_INTERVAL_MS = 8;
const PEEK_BYTES = 256;

const DEFAULT_COMPACT_MIN_BYTES = 8 * 1024 * 1024;
const DEFAULT_COMPACT_MIN_SEGMENTS = 2;
const DEFAULT_COMPACT_GARBAGE_RATIO = 2;
const DEFAULT_COMPACT_COOLDOWN_MS = 5_000;

const EMPTY_BUF = Buffer.alloc(0);
const UNKNOWN_CODES = new Set(['executor_restarted', 'adapter_timeout', 'executor_reset']);

function resolveCompactOptions(opts?: CompactOptions): ResolvedCompactOptions {
  return {
    compactMinBytes: opts?.compactMinBytes ?? DEFAULT_COMPACT_MIN_BYTES,
    compactMinSegments: opts?.compactMinSegments ?? DEFAULT_COMPACT_MIN_SEGMENTS,
    compactGarbageRatio: opts?.compactGarbageRatio ?? DEFAULT_COMPACT_GARBAGE_RATIO,
    compactCooldownMs: opts?.compactCooldownMs ?? DEFAULT_COMPACT_COOLDOWN_MS,
  };
}

function abortError(): DOMException {
  return new DOMException('The operation was aborted', 'AbortError');
}

function isAbortError(err: unknown): boolean {
  return err instanceof Error && err.name === 'AbortError';
}

function yieldEventLoop(): Promise<void> {
  return new Promise((resolve) => setImmediate(resolve));
}

function fsyncDir(dir: string): void {
  const dfd = openSync(dir, 'r');
  try {
    fsyncSync(dfd);
  } catch {
    // Some filesystems refuse fsync on a directory.
  } finally {
    closeSync(dfd);
  }
}

export class Journal {
  readonly bindings = new Map<string, BindingState>();
  /** Keys journaled before a binding's `bind` record (e.g., folder-trust at `start: "now"`). */
  private readonly preBindKeys = new Map<string, Set<string>>();
  /** High-water marks (`lastX`, `maxN`) of forgotten bindings, kept so re-binding the same `bid` stays strictly monotonic against host cursors. */
  readonly forgotWatermarks = new Map<string, { lastX: number; maxN: number }>();
  /** The last observe cursor per `<harness>:<nativeId>`, whatever binding read it (kept across `forget`). */
  readonly obsCursors = new Map<string, ObsRecordCursor>();
  /** Pane starts by binding (kept across `forget`): at most one tab per open, and the uuids agents-io launched. */
  readonly panes = new Map<string, PaneRecord>();
  /** Every tab a pane start opened (§5.7), by `tabKey(bid, cid)`, kept across `forget`; removed once a close ended it (`closed`, `gone`). */
  readonly tabs = new Map<string, TabRecord>();
  /** Closes by their cid (§5.7): pending ones and how each ended (a copy of the command gets its answer). */
  readonly closes = new Map<string, CloseRecord>();
  jid = '';
  private jidAt = 0;
  syncN = 0;
  /** The highest `hostEpoch` this journal has seen; lower ones are refused (§4.4). */
  seenEpoch = 0;
  private fd = -1;
  private seg = 0;
  private size = 0;
  private dirty = false;
  private closing = false;
  private inCheckpoint = false;
  private archivedBytes = 0;
  private lastCheckpointBytes = 0;
  private segsAfterCheckpoint = 0;
  private lastCompactAt = 0;
  private compactOpts: ResolvedCompactOptions;
  private compactingPromise: Promise<void> | null = null;
  private compactAbort: AbortController | null = null;
  private readonly indexes = new WeakMap<BindingState, BindingIndex>();

  private constructor(private readonly dir: string, opts?: CompactOptions) {
    this.compactOpts = resolveCompactOptions(opts);
  }

  /** Fast pre-stat of segments that will be scanned on open (skips `< latestCheckpointSeg`). */
  static statSegments(dir: string): { bytesTotal: number; segmentsTotal: number } {
    let entries: string[];
    try {
      entries = readdirSync(dir);
    } catch {
      return { bytesTotal: 0, segmentsTotal: 0 };
    }
    const segs = Journal.listSegments(entries);
    if (segs.length === 0) return { bytesTotal: 0, segmentsTotal: 0 };
    const cpIdx = Journal.findLatestCheckpointIndex(dir, segs);
    const start = cpIdx >= 0 ? cpIdx : 0;
    let bytesTotal = 0;
    let segmentsTotal = 0;
    for (let i = start; i < segs.length; i++) {
      try {
        const st = statSync(Journal.segPathFor(dir, segs[i]!));
        bytesTotal += st.size;
        segmentsTotal += 1;
      } catch {}
    }
    return { bytesTotal, segmentsTotal };
  }

  /** Open (or create) the journal in `dir`: scan every segment, drop a torn last record, append from there. */
  static open(dir: string, opts?: CompactOptions): Journal {
    ensurePrivateDir(dir, 'journal directory');
    return Journal.scan(dir, false, opts);
  }

  /** Open (or create) the journal asynchronously, yielding every ~8 ms and supporting cancellation via `signal`. */
  static async openAsync(dir: string, opts?: JournalOpenAsyncOptions): Promise<Journal> {
    if (opts?.signal?.aborted) throw abortError();
    ensurePrivateDir(dir, 'journal directory');
    return Journal.scanAsync(dir, opts);
  }

  /**
   * The state of the journal in `dir`, read only (`aio exec panes clean --dry-run`, §5.7): a torn
   * last record is skipped, never cut; no segment or `jid` is written. `append` throws.
   */
  static read(dir: string): Journal {
    return Journal.scan(dir, true);
  }

  private static segPathFor(dir: string, n: number): string {
    return join(dir, `seg-${String(n).padStart(6, '0')}.jsonl`);
  }

  private static listSegments(entries: string[]): number[] {
    return entries
      .map((n) => /^seg-(\d+)\.jsonl$/.exec(n))
      .filter((m): m is RegExpExecArray => m !== null)
      .map((m) => Number(m[1]))
      .sort((a, b) => a - b);
  }

  private static isCheckpointHead(path: string, segNum: number): boolean {
    let fd = -1;
    try {
      const size = statSync(path).size;
      if (size === 0) return false;
      fd = openSync(path, 'r');
      const headLen = Math.min(PEEK_BYTES, size);
      const headBuf = Buffer.allocUnsafe(headLen);
      const headRead = readSync(fd, headBuf, 0, headLen, 0);
      const headSlice = headBuf.subarray(0, headRead);
      const firstNl = headSlice.indexOf(0x0a);
      const firstLine = (firstNl >= 0 ? headSlice.subarray(0, firstNl) : headSlice).toString('utf8');
      const begin = JSON.parse(firstLine) as Partial<JournalRecord>;
      return begin.k === 'checkpoint.begin' && begin.v === 1 && begin.seg === segNum;
    } catch {
      return false;
    } finally {
      if (fd >= 0) closeSync(fd);
    }
  }

  private static isCompleteCheckpoint(path: string, segNum: number): boolean {
    let size = 0;
    let fd = -1;
    try {
      size = statSync(path).size;
      if (size === 0) return false;
      if (!Journal.isCheckpointHead(path, segNum)) return false;
      fd = openSync(path, 'r');
      const tailLen = Math.min(PEEK_BYTES, size);
      const tailBuf = Buffer.allocUnsafe(tailLen);
      const tailRead = readSync(fd, tailBuf, 0, tailLen, size - tailLen);
      let tailEnd = tailRead;
      while (tailEnd > 0 && tailBuf[tailEnd - 1] === 0x0a) tailEnd -= 1;
      if (tailEnd === 0) return false;
      const lastNl = tailBuf.subarray(0, tailEnd).lastIndexOf(0x0a);
      const lastLine = tailBuf.subarray(lastNl + 1, tailEnd).toString('utf8');
      const end = JSON.parse(lastLine) as Partial<JournalRecord>;
      return end.k === 'checkpoint.end' && end.v === 1 && end.seg === segNum;
    } catch {
      return false;
    } finally {
      if (fd >= 0) closeSync(fd);
    }
  }

  private static findLatestCheckpointIndex(dir: string, segs: number[]): number {
    for (let i = segs.length - 1; i >= 0; i--) {
      const segNum = segs[i]!;
      if (Journal.isCompleteCheckpoint(Journal.segPathFor(dir, segNum), segNum)) return i;
    }
    return -1;
  }

  private static cleanupPreCheckpoint(dir: string, latestCheckpointSeg: number): void {
    let removed = false;
    for (const name of readdirSync(dir)) {
      if (/^compact-\d+\.tmp$/.test(name)) {
        try {
          unlinkSync(join(dir, name));
          removed = true;
        } catch {}
        continue;
      }
      if (latestCheckpointSeg > 0) {
        const m = /^seg-(\d+)\.jsonl$/.exec(name);
        if (m && Number(m[1]) < latestCheckpointSeg) {
          try {
            unlinkSync(join(dir, name));
            removed = true;
          } catch {}
        }
      }
    }
    if (removed) fsyncDir(dir);
  }

  private static scanSegmentSync(path: string, onRecord: (rec: JournalRecord) => void): { fileSize: number; lastNewlineOffset: number } {
    const chunkBuf = Buffer.allocUnsafe(SCAN_CHUNK_BYTES);
    const fd = openSync(path, 'r');
    let fileOffset = 0;
    let lastNewlineOffset = 0;
    let carry: Buffer = EMPTY_BUF;
    try {
      while (true) {
        const bytesRead = readSync(fd, chunkBuf, 0, SCAN_CHUNK_BYTES, fileOffset);
        if (bytesRead === 0) break;
        const slice = chunkBuf.subarray(0, bytesRead);
        let pos = 0;
        while (pos < bytesRead) {
          const nl = slice.indexOf(0x0a, pos);
          if (nl === -1) break;
          const lineBuf = carry.length > 0 ? Buffer.concat([carry, slice.subarray(pos, nl)]) : slice.subarray(pos, nl);
          carry = EMPTY_BUF;
          lastNewlineOffset = fileOffset + nl + 1;
          pos = nl + 1;
          if (lineBuf.length > 0) {
            let rec: JournalRecord;
            try {
              rec = JSON.parse(lineBuf.toString('utf8')) as JournalRecord;
            } catch {
              continue;
            }
            onRecord(rec);
          }
        }
        if (pos < bytesRead) {
          const rem = slice.subarray(pos);
          carry = carry.length > 0 ? Buffer.concat([carry, rem]) : Buffer.from(rem);
        }
        fileOffset += bytesRead;
      }
    } finally {
      closeSync(fd);
    }
    return { fileSize: fileOffset, lastNewlineOffset };
  }

  private static async scanSegmentAsync(
    path: string,
    segSize: number,
    onRecord: (rec: JournalRecord) => void,
    maybeYield: (segBytesDone: number, recordsDelta: number) => Promise<void>,
  ): Promise<{ fileSize: number; lastNewlineOffset: number }> {
    const chunkBuf = Buffer.allocUnsafe(SCAN_CHUNK_BYTES);
    let fh: FileHandle | undefined;
    let fileOffset = 0;
    let lastNewlineOffset = 0;
    let carry: Buffer = EMPTY_BUF;
    let pendingRecords = 0;
    try {
      fh = await openAsyncFs(path, 'r');
      while (true) {
        const { bytesRead } = await fh.read(chunkBuf, 0, SCAN_CHUNK_BYTES, fileOffset);
        if (bytesRead === 0) break;
        const slice = chunkBuf.subarray(0, bytesRead);
        let pos = 0;
        let linesInBatch = 0;
        while (pos < bytesRead) {
          const nl = slice.indexOf(0x0a, pos);
          if (nl === -1) break;
          const lineBuf = carry.length > 0 ? Buffer.concat([carry, slice.subarray(pos, nl)]) : slice.subarray(pos, nl);
          carry = EMPTY_BUF;
          lastNewlineOffset = fileOffset + nl + 1;
          pos = nl + 1;
          if (lineBuf.length > 0) {
            let rec: JournalRecord;
            try {
              rec = JSON.parse(lineBuf.toString('utf8')) as JournalRecord;
            } catch {
              continue;
            }
            onRecord(rec);
            pendingRecords += 1;
            linesInBatch += 1;
            if (linesInBatch >= 256) {
              linesInBatch = 0;
              await maybeYield(Math.min(segSize, fileOffset + pos), pendingRecords);
              pendingRecords = 0;
            }
          }
        }
        if (pos < bytesRead) {
          const rem = slice.subarray(pos);
          carry = carry.length > 0 ? Buffer.concat([carry, rem]) : Buffer.from(rem);
        }
        fileOffset += bytesRead;
        await maybeYield(Math.min(segSize, fileOffset), pendingRecords);
        pendingRecords = 0;
      }
    } finally {
      if (fh !== undefined) await fh.close().catch(() => undefined);
    }
    return { fileSize: fileOffset, lastNewlineOffset };
  }

  private static scan(dir: string, readOnly: boolean, opts?: CompactOptions): Journal {
    const j = new Journal(dir, opts);
    const segs = Journal.listSegments(readdirSync(dir));
    const cpIdx = Journal.findLatestCheckpointIndex(dir, segs);
    const latestCheckpointSeg = cpIdx >= 0 ? segs[cpIdx]! : 0;
    const scanSegs = cpIdx >= 0 ? segs.slice(cpIdx) : segs;

    let lastFileSize = 0;
    let lastKeepOffset = 0;
    let lastWasSkippedCheckpoint = false;
    for (let i = 0; i < scanSegs.length; i++) {
      const n = scanSegs[i]!;
      const path = j.segPath(n);
      if (n !== latestCheckpointSeg && Journal.isCheckpointHead(path, n)) {
        if (i === scanSegs.length - 1) lastWasSkippedCheckpoint = true;
        continue;
      }
      j.inCheckpoint = false;
      const { fileSize, lastNewlineOffset } = Journal.scanSegmentSync(path, (rec) => j.apply(rec));
      j.inCheckpoint = false;
      if (n === latestCheckpointSeg) j.lastCheckpointBytes = fileSize;
      else j.segsAfterCheckpoint += 1;
      if (i < scanSegs.length - 1) {
        j.archivedBytes += fileSize;
      } else {
        lastFileSize = fileSize;
        lastKeepOffset = lastNewlineOffset;
      }
    }
    if (readOnly) return j;

    Journal.cleanupPreCheckpoint(dir, latestCheckpointSeg);
    if (scanSegs.length > 0) {
      const lastSeg = scanSegs[scanSegs.length - 1]!;
      j.seg = lastSeg;
      if (lastSeg === latestCheckpointSeg || lastWasSkippedCheckpoint) {
        if (lastSeg === latestCheckpointSeg) j.archivedBytes += lastFileSize;
        j.rotate();
      } else {
        const path = j.segPath(lastSeg);
        j.fd = openSync(path, 'r+');
        // A record a crash cut short is dropped, so the next one starts on its own line.
        if (lastKeepOffset < lastFileSize) {
          ftruncateSync(j.fd, lastKeepOffset);
          fsyncSync(j.fd);
        }
        j.size = lastKeepOffset;
      }
    }
    if (j.fd < 0) j.rotate();
    if (!j.jid) j.append({ k: 'jid', jid: randomId('j'), at: Date.now() }, true);
    if (j.shouldCompactOnStart()) j.compact();
    return j;
  }

  private static async scanAsync(dir: string, opts?: JournalOpenAsyncOptions): Promise<Journal> {
    const signal = opts?.signal;
    const onProgress = opts?.onProgress;
    if (signal?.aborted) throw abortError();

    const j = new Journal(dir, opts);
    const segs = Journal.listSegments(readdirSync(dir));
    const cpIdx = Journal.findLatestCheckpointIndex(dir, segs);
    const latestCheckpointSeg = cpIdx >= 0 ? segs[cpIdx]! : 0;
    const scanSegs = cpIdx >= 0 ? segs.slice(cpIdx) : segs;

    const segSizes = scanSegs.map((n) => statSync(j.segPath(n)).size);
    const bytesTotal = segSizes.reduce((sum, s) => sum + s, 0);
    const segmentsTotal = scanSegs.length;

    let completedSegBytes = 0;
    let segmentsDone = 0;
    let totalRecords = 0;
    let lastYieldAt = performance.now();

    const maybeYield = async (segBytesDone: number, recordsDelta: number): Promise<void> => {
      totalRecords += recordsDelta;
      if (signal?.aborted) throw abortError();
      const now = performance.now();
      if (now - lastYieldAt < YIELD_INTERVAL_MS) return;
      onProgress?.({
        stage: 'replaying',
        bytesDone: Math.min(bytesTotal, completedSegBytes + segBytesDone),
        bytesTotal,
        records: totalRecords,
        segmentsDone,
        segmentsTotal,
      });
      await yieldEventLoop();
      lastYieldAt = performance.now();
      if (signal?.aborted) throw abortError();
    };

    if (segmentsTotal > 0) {
      onProgress?.({
        stage: 'replaying',
        bytesDone: 0,
        bytesTotal,
        records: 0,
        segmentsDone: 0,
        segmentsTotal,
      });
    }

    let lastFileSize = 0;
    let lastKeepOffset = 0;
    let lastWasSkippedCheckpoint = false;
    for (let i = 0; i < scanSegs.length; i++) {
      if (signal?.aborted) throw abortError();
      const n = scanSegs[i]!;
      const segSize = segSizes[i]!;
      const path = j.segPath(n);
      if (n !== latestCheckpointSeg && Journal.isCheckpointHead(path, n)) {
        if (i === scanSegs.length - 1) lastWasSkippedCheckpoint = true;
        completedSegBytes += segSize;
        segmentsDone += 1;
        continue;
      }
      j.inCheckpoint = false;
      const { fileSize, lastNewlineOffset } = await Journal.scanSegmentAsync(
        path,
        segSize,
        (rec) => j.apply(rec),
        maybeYield,
      );
      j.inCheckpoint = false;
      if (n === latestCheckpointSeg) j.lastCheckpointBytes = fileSize;
      else j.segsAfterCheckpoint += 1;
      completedSegBytes += segSize;
      segmentsDone += 1;
      if (i < scanSegs.length - 1) {
        j.archivedBytes += fileSize;
      } else {
        lastFileSize = fileSize;
        lastKeepOffset = lastNewlineOffset;
      }
    }

    if (segmentsTotal > 0) {
      onProgress?.({
        stage: 'replaying',
        bytesDone: bytesTotal,
        bytesTotal,
        records: totalRecords,
        segmentsDone,
        segmentsTotal,
      });
    }
    if (signal?.aborted) throw abortError();

    Journal.cleanupPreCheckpoint(dir, latestCheckpointSeg);
    if (scanSegs.length > 0) {
      const lastSeg = scanSegs[scanSegs.length - 1]!;
      j.seg = lastSeg;
      if (lastSeg === latestCheckpointSeg || lastWasSkippedCheckpoint) {
        if (lastSeg === latestCheckpointSeg) j.archivedBytes += lastFileSize;
        j.rotate();
      } else {
        const path = j.segPath(lastSeg);
        j.fd = openSync(path, 'r+');
        // A record a crash cut short is dropped, so the next one starts on its own line.
        if (lastKeepOffset < lastFileSize) {
          ftruncateSync(j.fd, lastKeepOffset);
          fsyncSync(j.fd);
        }
        j.size = lastKeepOffset;
      }
    }
    if (j.fd < 0) j.rotate();
    if (!j.jid) j.append({ k: 'jid', jid: randomId('j'), at: Date.now() }, true);
    if (opts?.autoCompact !== false && j.shouldCompactOnStart()) {
      try {
        await j.compactAsync({
          ...(signal ? { signal } : {}),
          ...(onProgress ? { onProgress } : {}),
        });
      } catch (err) {
        j.close();
        throw err;
      }
    }
    return j;
  }

  /** Append a record; `sync` fsyncs before returning (an intent: before the harness is called). */
  append(rec: JournalRecord, sync = false): void {
    if (this.fd < 0) throw new Error('the journal is read only here (or closed)');
    const line = Buffer.from(JSON.stringify(rec) + '\n');
    let rotated = false;
    if (this.size + line.length > SEGMENT_MAX && this.size > 0) {
      this.sync();
      this.rotate();
      rotated = true;
    }
    writeSync(this.fd, line, 0, line.length, this.size);
    this.size += line.length;
    this.dirty = true;
    this.apply(rec);
    if (sync) this.sync();
    if (rotated) void this.maybeCompact();
  }

  /** Make every appended record durable. */
  sync(): void {
    if (!this.dirty || this.fd < 0) return;
    fsyncSync(this.fd);
    this.dirty = false;
  }

  /** Abort any in-flight background compaction and close the active fd synchronously. */
  close(): void {
    this.closing = true;
    this.compactAbort?.abort();
    if (this.fd < 0) return;
    this.sync();
    closeSync(this.fd);
    this.fd = -1;
  }

  /** Abort/await any in-flight compaction cleanly, sync, and close the active fd. */
  async closeAsync(): Promise<void> {
    if (this.fd < 0 && !this.compactingPromise) return;
    this.closing = true;
    this.compactAbort?.abort();
    if (this.compactingPromise) {
      await this.compactingPromise.catch(() => undefined);
    }
    this.sync();
    if (this.fd >= 0) {
      closeSync(this.fd);
      this.fd = -1;
    }
  }

  /** Await any in-flight compaction (mainly for tests / orderly drain). */
  waitCompaction(): Promise<void> {
    return this.compactingPromise ?? Promise.resolve();
  }

  /** O(1) lookup of a turn by command `cid` for binding `bid`. */
  turnByCid(bid: string, cid: string): TurnRecord | undefined {
    const b = this.bindings.get(bid);
    return b ? this.indexes.get(b)?.turnsByCid.get(cid) : undefined;
  }

  /** O(1) lookup of the earliest open turn for binding `b`. */
  firstOpenTurn(b: BindingState): TurnRecord | undefined {
    const idx = this.indexes.get(b);
    if (!idx) {
      for (const t of b.turns.values()) if (isOpen(t)) return t;
      return undefined;
    }
    const id = idx.openTurns.values().next().value;
    return id !== undefined ? b.turns.get(id) : undefined;
  }

  /** O(1) check whether binding `b` has any open turn. */
  hasOpenTurn(b: BindingState): boolean {
    const idx = this.indexes.get(b);
    if (idx) return idx.openTurns.size > 0;
    for (const t of b.turns.values()) if (isOpen(t)) return true;
    return false;
  }

  /** O(1) count of unacked events in binding `b`. */
  unackedCount(b: BindingState): number {
    const idx = this.indexes.get(b);
    return idx ? idx.evBuf.length - idx.evHead : b.events.length;
  }

  /** O(1) indexed access to unacked event `index` (0-based from `ackX`) in binding `b`. */
  unackedAt(b: BindingState, index: number): EvRecord | undefined {
    const idx = this.indexes.get(b);
    if (!idx) return b.events[index];
    const pos = idx.evHead + index;
    return pos >= idx.evHead && pos < idx.evBuf.length ? idx.evBuf[pos] : undefined;
  }

  /** Non-allocating iterator over unacked events in binding `b`. */
  *unackedEvents(b: BindingState): IterableIterator<EvRecord> {
    const idx = this.indexes.get(b);
    if (!idx) {
      yield* b.events;
      return;
    }
    for (let i = idx.evHead; i < idx.evBuf.length; i++) {
      yield idx.evBuf[i]!;
    }
  }

  /** Bytes of durable events not yet acked, over every binding (`hello.buffer`). */
  unackedBytes(): number {
    let n = 0;
    for (const b of this.bindings.values()) {
      const idx = this.indexes.get(b);
      if (idx) {
        n += idx.unackedBytes;
      } else {
        for (const e of b.events) n += eventBytes(e);
      }
    }
    return n;
  }

  /** Current byte size across active + archived segments since latest checkpoint. */
  diskBytes(): number {
    return this.archivedBytes + this.size;
  }

  /** Whether runtime compaction conditions (threshold, garbage ratio, cooldown) are met. */
  shouldCompactRuntime(): boolean {
    const disk = this.diskBytes();
    const minBytes = this.compactOpts.compactMinBytes;
    if (disk < minBytes) return false;
    const baseline = Math.max(this.estimateLiveBytes(), this.lastCheckpointBytes);
    return disk >= Math.max(minBytes, baseline * this.compactOpts.compactGarbageRatio);
  }

  private shouldCompactOnStart(): boolean {
    const disk = this.diskBytes();
    const minBytes = this.compactOpts.compactMinBytes;
    const minSegs = this.compactOpts.compactMinSegments;
    if (this.segsAfterCheckpoint < minSegs && disk < minBytes) return false;
    const baseline = Math.max(this.estimateLiveBytes(), this.lastCheckpointBytes);
    return (
      disk >= Math.max(minBytes / 2, baseline * 1.5) ||
      (this.segsAfterCheckpoint >= minSegs && disk > baseline * 1.5 && disk >= minBytes / 4)
    );
  }

  private safeFloorFor(b: BindingState, idx: BindingIndex): number {
    let minOpenTurnN = Infinity;
    for (const turnId of idx.openTurns) {
      const t = b.turns.get(turnId);
      if (t && t.n < minOpenTurnN) minOpenTurnN = t.n;
    }
    let minOpenRespN = Infinity;
    for (const r of b.respondIntents.values()) {
      if (r.n < minOpenRespN) minOpenRespN = r.n;
    }
    const minOpenN = Math.min(minOpenTurnN, minOpenRespN);
    return Math.max(b.floorN, minOpenN === Infinity ? b.rackN : Math.min(b.rackN, minOpenN - 1));
  }

  private estimateLiveBytes(): number {
    let n = 512;
    n += (this.forgotWatermarks.size + this.obsCursors.size + this.panes.size + this.tabs.size + this.closes.size) * 256;
    for (const b of this.bindings.values()) {
      const idx = this.indexes.get(b)!;
      const safeFloorN = this.safeFloorFor(b, idx);
      const unackedCount = idx.evBuf.length - idx.evHead;
      const unackedEvBytes = idx.unackedBytes;

      let keptResBytes = 0;
      for (const r of b.results.values()) {
        if (r.n > safeFloorN) {
          keptResBytes +=
            160 +
            (r.value !== undefined ? JSON.stringify(r.value).length : r.error !== undefined ? JSON.stringify(r.error).length : 0);
        }
      }

      let keptTurnCount = 0;
      for (const t of b.turns.values()) {
        if (isOpen(t) || t.n > safeFloorN) keptTurnCount += 1;
      }

      let inputBytes = 0;
      for (const inp of b.inputs.values()) {
        inputBytes += inp.fp.length + 256;
      }

      n +=
        512 +
        unackedEvBytes +
        unackedCount * 128 +
        keptResBytes +
        keptTurnCount * 160 +
        inputBytes +
        (b.openRequests.size + b.respondIntents.size) * 256 +
        b.keyed.size * 48;
    }
    return n;
  }

  /** Trigger background compaction if thresholds and cooldown are satisfied (never throws). */
  maybeCompact(): Promise<void> {
    if (this.fd < 0 || this.closing) return Promise.resolve();
    if (this.compactingPromise) return this.compactingPromise;
    if (Date.now() - this.lastCompactAt < this.compactOpts.compactCooldownMs) return Promise.resolve();
    if (!this.shouldCompactRuntime()) return Promise.resolve();
    const ac = new AbortController();
    this.compactAbort = ac;
    const p = this.compactAsync({ signal: ac.signal })
      .catch(() => undefined)
      .finally(() => {
        this.lastCompactAt = Date.now();
        if (this.compactAbort === ac) this.compactAbort = null;
      });
    return p;
  }

  /** Synchronously compact the journal into a fresh immutable checkpoint segment. */
  compact(): void {
    if (this.fd < 0) throw new Error('the journal is read only here (or closed)');
    if (this.compactingPromise) throw new Error('compaction already in progress');
    const plan = this.prepareCompaction();
    const tmpPath = join(this.dir, `compact-${plan.checkpointSeg}.tmp`);
    let tmpFd = -1;
    let totalBytes = 0;
    try {
      tmpFd = openSync(tmpPath, 'w', 0o600);
      let batch = '';
      for (const rec of plan.records) {
        batch += JSON.stringify(rec) + '\n';
        if (batch.length >= WRITE_BATCH_BYTES) {
          const buf = Buffer.from(batch);
          writeSync(tmpFd, buf, 0, buf.length);
          totalBytes += buf.length;
          batch = '';
        }
      }
      if (batch.length > 0) {
        const buf = Buffer.from(batch);
        writeSync(tmpFd, buf, 0, buf.length);
        totalBytes += buf.length;
      }
      fsyncSync(tmpFd);
      closeSync(tmpFd);
      tmpFd = -1;
      this.finishCompaction(plan, tmpPath, totalBytes);
    } catch (err) {
      if (tmpFd >= 0) {
        try {
          closeSync(tmpFd);
        } catch {}
      }
      try {
        unlinkSync(tmpPath);
      } catch {}
      throw err;
    }
  }

  /** Asynchronously compact the journal into a fresh immutable checkpoint segment with ~8 ms yields. */
  async compactAsync(opts?: { signal?: AbortSignal; onProgress?: (p: JournalProgress) => void }): Promise<void> {
    if (this.fd < 0) throw new Error('the journal is read only here (or closed)');
    if (this.compactingPromise) return this.compactingPromise;
    if (opts?.signal?.aborted || this.closing) throw abortError();

    const run = async (): Promise<void> => {
      const signal = opts?.signal;
      const onProgress = opts?.onProgress;
      const plan = this.prepareCompaction();
      const tmpPath = join(this.dir, `compact-${plan.checkpointSeg}.tmp`);
      const totalRecords = plan.records.length;
      const estTotalBytes = Math.max(256, totalRecords * 160);
      let fh: FileHandle | undefined;
      let bytesWritten = 0;
      let recordsWritten = 0;
      let lastYieldAt = performance.now();

      try {
        fh = await openAsyncFs(tmpPath, 'w', 0o600);
        let batch = '';
        for (let i = 0; i < plan.records.length; i++) {
          batch += JSON.stringify(plan.records[i]!) + '\n';
          recordsWritten += 1;
          if (batch.length >= WRITE_BATCH_BYTES) {
            const buf = Buffer.from(batch);
            await fh.write(buf, 0, buf.length);
            bytesWritten += buf.length;
            batch = '';
            const now = performance.now();
            if (now - lastYieldAt >= YIELD_INTERVAL_MS) {
              onProgress?.({
                stage: 'compacting',
                bytesDone: bytesWritten,
                bytesTotal: Math.max(bytesWritten, estTotalBytes),
                records: recordsWritten,
                segmentsDone: 0,
                segmentsTotal: 1,
              });
              await yieldEventLoop();
              lastYieldAt = performance.now();
              if (signal?.aborted || this.closing) throw abortError();
            }
          }
        }
        if (batch.length > 0) {
          const buf = Buffer.from(batch);
          await fh.write(buf, 0, buf.length);
          bytesWritten += buf.length;
        }
        if (signal?.aborted || this.closing) throw abortError();
        await fh.sync();
        await fh.close();
        fh = undefined;
        if (signal?.aborted || this.closing) throw abortError();

        this.finishCompaction(plan, tmpPath, bytesWritten);
        onProgress?.({
          stage: 'compacting',
          bytesDone: bytesWritten,
          bytesTotal: bytesWritten,
          records: recordsWritten,
          segmentsDone: 1,
          segmentsTotal: 1,
        });
      } catch (err) {
        if (fh !== undefined) await fh.close().catch(() => undefined);
        try {
          unlinkSync(tmpPath);
        } catch {}
        throw err;
      }
    };

    const p = run().finally(() => {
      if (this.compactingPromise === p) this.compactingPromise = null;
    });
    this.compactingPromise = p;
    return p;
  }

  private prepareCompaction(): CompactionPlan {
    this.sync();
    const checkpointSeg = this.seg + 1;
    this.seg = checkpointSeg;
    this.rotate();
    const baseArchivedBytes = this.archivedBytes;
    const baseArchivedSegs = this.segsAfterCheckpoint;

    const records: JournalRecord[] = [
      { k: 'checkpoint.begin', v: 1, seg: checkpointSeg },
      { k: 'jid', jid: this.jid, at: this.jidAt || Date.now() },
    ];
    if (this.syncN > 0) records.push({ k: 'sync', syncN: this.syncN });
    if (this.seenEpoch > 0) records.push({ k: 'epoch', he: this.seenEpoch });
    for (const [bid, wm] of this.forgotWatermarks) {
      records.push({ k: 'watermark', bid, lastX: wm.lastX, maxN: wm.maxN });
    }
    for (const [key, obs] of this.obsCursors) {
      records.push({ k: 'obs.cursor', key, obs: { ...obs } });
    }
    for (const [bid, cids] of this.preBindKeys) {
      for (const cid of cids) {
        records.push({ k: 'key', bid, cid, key: '' });
      }
    }
    for (const pane of this.panes.values()) {
      records.push({ k: 'pane.snap', pane: { ...pane, ...(pane.hand ? { hand: { ...pane.hand } } : {}) } });
    }
    for (const tab of this.tabs.values()) {
      records.push({ k: 'tab.snap', tab: { ...tab } });
    }

    const keptResultKeys = new Set<string>();
    const bindingPlans: BindingCompactionPlan[] = [];
    const protectedCardCids = new Set<string>();
    for (const obs of this.obsCursors.values()) protectCardKeys(protectedCardCids, obs);
    for (const b of this.bindings.values()) protectCardKeys(protectedCardCids, b.obs);

    for (const b of this.bindings.values()) {
      const idx = this.indexes.get(b)!;
      const snapshotFloorN = this.safeFloorFor(b, idx);

      const openReqTurnIds = new Set<string>();
      for (const req of b.openRequests.values()) {
        if (req.turnId !== undefined) openReqTurnIds.add(req.turnId);
      }

      const compactedResCids: string[] = [];
      const compactedResSet = b.keyed.size > 0 ? new Set<string>() : undefined;
      const keptResults: ResRecord[] = [];
      for (const r of b.results.values()) {
        if (r.n > snapshotFloorN) {
          keptResults.push(r);
          keptResultKeys.add(tabKey(b.bid, r.cid));
        } else {
          compactedResCids.push(r.cid);
          compactedResSet?.add(r.cid);
        }
      }

      const compactedTurnIds: string[] = [];
      const keptTurns: TurnRecord[] = [];
      for (const t of b.turns.values()) {
        if (isOpen(t) || t.n > snapshotFloorN || openReqTurnIds.has(t.turnId)) {
          keptTurns.push(t);
        } else {
          compactedTurnIds.push(t.turnId);
        }
      }

      let keptKeyed: string[] | undefined;
      if (b.keyed.size > 0) {
        keptKeyed = [];
        for (const cid of b.keyed) {
          if (!compactedResSet!.has(cid) || protectedCardCids.has(cid)) {
            keptKeyed.push(cid);
          }
        }
      }

      records.push({
        k: 'bind.snap',
        bid: b.bid,
        esid: b.esid,
        gen: b.gen,
        he: b.he,
        harness: b.harness,
        open: b.open,
        ...(b.nativeId !== undefined ? { nativeId: b.nativeId } : {}),
        ...(b.ended ? { ended: true as const } : {}),
        ...(b.obs !== undefined ? { obs: { ...b.obs } } : {}),
        lastX: b.lastX,
        ackX: b.ackX,
        rackN: b.rackN,
        floorN: snapshotFloorN,
        maxN: b.maxN,
        ...(b.openRequests.size > 0 ? { openRequests: [...b.openRequests.values()].map((r) => ({ ...r })) } : {}),
        ...(b.respondIntents.size > 0 ? { respondIntents: [...b.respondIntents.values()].map((r) => ({ ...r })) } : {}),
        ...(b.inputs.size > 0 ? { inputs: [...b.inputs.values()].map((inp) => ({ ...inp })) } : {}),
        ...(keptKeyed && keptKeyed.length > 0 ? { keyed: keptKeyed } : {}),
      });

      for (const t of keptTurns) {
        records.push({ k: 'turn.snap', bid: b.bid, turn: { ...t } });
      }
      for (const r of keptResults) {
        records.push({ ...r });
      }
      for (let i = idx.evHead; i < idx.evBuf.length; i++) {
        const e = idx.evBuf[i]!;
        records.push({
          k: 'ev',
          bid: e.bid,
          esid: e.esid,
          gen: e.gen,
          x: e.x,
          cls: e.cls,
          e: e.e,
          ...(e.closed ? { closed: e.closed } : {}),
          ...(e.task ? { task: e.task } : {}),
          ...(e.obs ? { obs: e.obs } : {}),
        });
      }

      bindingPlans.push({
        bid: b.bid,
        snapshotFloorN,
        compactedResCids,
        compactedTurnIds,
      });
    }

    const compactedCloses: Array<[string, CloseRecord]> = [];
    for (const [cid, c] of this.closes) {
      const pane = this.panes.get(c.bid);
      const activeTabClose = pane !== undefined && pane.cid === c.tab && !pane.ended && !pane.hand;
      const referenced =
        !c.done ||
        activeTabClose ||
        this.tabs.has(tabKey(c.bid, c.tab)) ||
        keptResultKeys.has(tabKey(c.bid, c.cid));
      if (referenced) {
        records.push({ k: 'close.snap', close: { ...c } });
      } else {
        compactedCloses.push([cid, c]);
      }
    }

    records.push({ k: 'checkpoint.end', v: 1, seg: checkpointSeg });
    return {
      checkpointSeg,
      baseArchivedBytes,
      baseArchivedSegs,
      records,
      bindings: bindingPlans,
      compactedCloses,
    };
  }

  private finishCompaction(plan: CompactionPlan, tmpPath: string, checkpointBytes: number): void {
    const cpPath = this.segPath(plan.checkpointSeg);
    renameSync(tmpPath, cpPath);
    fsyncDir(this.dir);

    for (const name of readdirSync(this.dir)) {
      const m = /^seg-(\d+)\.jsonl$/.exec(name);
      if (m && Number(m[1]) < plan.checkpointSeg) {
        try {
          unlinkSync(join(this.dir, name));
        } catch {}
      }
    }
    fsyncDir(this.dir);

    const protectedCardCids = new Set<string>();
    for (const obs of this.obsCursors.values()) protectCardKeys(protectedCardCids, obs);
    for (const b of this.bindings.values()) protectCardKeys(protectedCardCids, b.obs);

    for (const bp of plan.bindings) {
      const b = this.bindings.get(bp.bid);
      if (!b) continue;
      const idx = this.indexes.get(b)!;
      b.floorN = Math.max(b.floorN, bp.snapshotFloorN);
      for (const cid of bp.compactedResCids) {
        const cur = b.results.get(cid);
        if (cur && cur.n <= bp.snapshotFloorN) {
          b.results.delete(cid);
          if (!protectedCardCids.has(cid)) {
            b.keyed.delete(cid);
          }
        }
      }
      const openReqTurnIds = new Set<string>();
      for (const req of b.openRequests.values()) {
        if (req.turnId !== undefined) openReqTurnIds.add(req.turnId);
      }
      for (const turnId of bp.compactedTurnIds) {
        const cur = b.turns.get(turnId);
        if (cur && !isOpen(cur) && cur.n <= bp.snapshotFloorN && !openReqTurnIds.has(turnId)) {
          b.turns.delete(turnId);
          idx.turnsByCid.delete(cur.cid);
          idx.openTurns.delete(turnId);
        }
      }
    }
    for (const [cid, ref] of plan.compactedCloses) {
      if (this.closes.get(cid) === ref) this.closes.delete(cid);
    }

    const deltaBytes = this.archivedBytes - plan.baseArchivedBytes;
    const deltaSegs = this.segsAfterCheckpoint - plan.baseArchivedSegs;
    this.archivedBytes = checkpointBytes + deltaBytes;
    this.lastCheckpointBytes = checkpointBytes;
    this.segsAfterCheckpoint = 1 + deltaSegs;
    this.lastCompactAt = Date.now();
  }

  /** A turn's state as `hello` reports it: `intent` splits by whether this process wrote it (§5.2). */
  static helloState(t: TurnRecord, inst: string): ExecTurnState {
    if (t.state === 'intent') return t.inst === inst ? 'intent-inflight' : 'intent-orphaned';
    return t.state;
  }

  private segPath(n: number): string {
    return Journal.segPathFor(this.dir, n);
  }

  private rotate(): void {
    if (this.fd >= 0) {
      closeSync(this.fd);
      this.archivedBytes += this.size;
    }
    this.seg += 1;
    this.segsAfterCheckpoint += 1;
    this.fd = openSync(this.segPath(this.seg), 'wx', 0o600);
    this.size = 0;
    this.dirty = false;
    // The new name is durable before anything relies on it.
    fsyncDir(this.dir);
  }

  private createBindingState(
    init: Omit<BindingState, 'events' | 'results' | 'turns' | 'inputs' | 'keyed' | 'openRequests' | 'respondIntents'> & {
      inputs?: Map<string, InputState>;
      keyed?: Set<string>;
      openRequests?: Map<string, OpenRequestRecord>;
      respondIntents?: Map<string, RespondIntentRecord>;
    },
  ): { b: BindingState; idx: BindingIndex } {
    const idx: BindingIndex = {
      turnsByCid: new Map(),
      openTurns: new Set(),
      evBuf: [],
      evHead: 0,
      unackedBytes: 0,
    };
    const b: BindingState = {
      bid: init.bid,
      esid: init.esid,
      gen: init.gen,
      he: init.he,
      harness: init.harness,
      open: init.open,
      ...(init.nativeId !== undefined ? { nativeId: init.nativeId } : {}),
      ...(init.ended ? { ended: true } : {}),
      ...(init.obs !== undefined ? { obs: init.obs } : {}),
      lastX: init.lastX,
      ackX: init.ackX,
      rackN: init.rackN,
      floorN: init.floorN,
      maxN: init.maxN,
      get events(): EvRecord[] {
        return idx.evHead === 0 ? idx.evBuf : idx.evBuf.slice(idx.evHead);
      },
      results: new Map(),
      turns: new Map(),
      inputs: init.inputs ?? new Map(),
      keyed: init.keyed ?? new Set(),
      openRequests: init.openRequests ?? new Map(),
      respondIntents: init.respondIntents ?? new Map(),
    };
    this.indexes.set(b, idx);
    return { b, idx };
  }

  /** The one reducer: scan and append both go through it, so the state is the same either way. */
  private apply(rec: JournalRecord): void {
    switch (rec.k) {
      case 'checkpoint.begin':
        this.inCheckpoint = true;
        return;
      case 'checkpoint.end':
        this.inCheckpoint = false;
        return;
      case 'jid':
        if (!this.jid) {
          this.jid = rec.jid;
          this.jidAt = rec.at;
        }
        return;
      case 'sync':
        this.syncN = Math.max(this.syncN, rec.syncN);
        return;
      case 'epoch':
        this.seenEpoch = Math.max(this.seenEpoch, rec.he);
        return;
      case 'watermark':
        this.forgotWatermarks.set(rec.bid, { lastX: rec.lastX, maxN: rec.maxN });
        return;
      case 'obs.cursor':
        this.obsCursors.set(rec.key, rec.obs);
        return;
      case 'pane.snap':
        this.panes.set(rec.pane.bid, { ...rec.pane, ...(rec.pane.hand ? { hand: { ...rec.pane.hand } } : {}) });
        return;
      case 'tab.snap':
        this.tabs.set(tabKey(rec.tab.bid, rec.tab.cid), { ...rec.tab });
        return;
      case 'close.snap':
        this.closes.set(rec.close.cid, { ...rec.close });
        return;
      case 'bind.snap': {
        this.preBindKeys.delete(rec.bid);
        const openRequests = new Map<string, OpenRequestRecord>();
        if (rec.openRequests) for (const r of rec.openRequests) openRequests.set(r.requestId, { ...r });
        const respondIntents = new Map<string, RespondIntentRecord>();
        if (rec.respondIntents) for (const r of rec.respondIntents) respondIntents.set(r.cid, { ...r });
        const inputs = new Map<string, InputState>();
        if (rec.inputs) for (const inp of rec.inputs) inputs.set(inp.turnId, { ...inp });
        const { b } = this.createBindingState({
          bid: rec.bid,
          esid: rec.esid,
          gen: rec.gen,
          he: rec.he,
          harness: rec.harness,
          open: rec.open,
          ...(rec.nativeId !== undefined ? { nativeId: rec.nativeId } : {}),
          ...(rec.ended ? { ended: true } : {}),
          ...(rec.obs !== undefined ? { obs: rec.obs } : {}),
          lastX: rec.lastX,
          ackX: rec.ackX,
          rackN: rec.rackN,
          floorN: rec.floorN,
          maxN: rec.maxN,
          inputs,
          keyed: new Set(rec.keyed ?? []),
          openRequests,
          respondIntents,
        });
        this.bindings.set(rec.bid, b);
        return;
      }
      case 'turn.snap': {
        const b = this.bindings.get(rec.bid);
        if (!b) return;
        const idx = this.indexes.get(b)!;
        const turn: TurnRecord = { ...rec.turn };
        b.turns.set(turn.turnId, turn);
        idx.turnsByCid.set(turn.cid, turn);
        if (isOpen(turn)) idx.openTurns.add(turn.turnId);
        else idx.openTurns.delete(turn.turnId);
        return;
      }
      case 'bind': {
        let p = this.panes.get(rec.bid);
        if (!p && rec.paneAgain) this.panes.set(rec.bid, (p = { bid: rec.bid, cid: `again:${rec.esid}`, step: 'tab' }));
        if (p) {
          if (rec.paneAgain) p.again = true;
          else delete p.again;
          if (rec.hand) p.hand = { ...rec.hand };
          else delete p.hand;
        }
        const b = this.bindings.get(rec.bid);
        const pre = this.preBindKeys.get(rec.bid);
        if (pre) this.preBindKeys.delete(rec.bid);
        if (b) {
          const changedEsid = b.esid !== rec.esid;
          Object.assign(b, { esid: rec.esid, gen: rec.gen, he: rec.he, harness: rec.harness, open: rec.open });
          if (rec.nativeId !== undefined) b.nativeId = rec.nativeId;
          delete b.ended;
          if (changedEsid) {
            // An explicit re-follow mints a new esid. Keep only the old turn references
            // for this binding's pending questions until transcript reconciliation.
            const pending = rec.followQuestions ? new Set(b.obs?.questions?.filter(q => q.state === 'pending').map(q => q.requestId)) : undefined;
            for (const [id, req] of b.openRequests) if (!pending?.has(id) || !req.turnId || req.proxy) b.openRequests.delete(id);
          }
          if (pre) for (const c of pre) b.keyed.add(c);
        } else {
          const wm = this.forgotWatermarks.get(rec.bid);
          const baseX = wm?.lastX ?? 0;
          const baseN = wm?.maxN ?? 0;
          const { b: created } = this.createBindingState({
            bid: rec.bid,
            esid: rec.esid,
            gen: rec.gen,
            he: rec.he,
            harness: rec.harness,
            open: rec.open,
            ...(rec.nativeId !== undefined ? { nativeId: rec.nativeId } : {}),
            lastX: baseX,
            ackX: baseX,
            rackN: baseN,
            floorN: baseN,
            maxN: baseN,
            keyed: new Set(pre),
          });
          this.bindings.set(rec.bid, created);
        }
        return;
      }
      case 'forget': {
        const prev = this.bindings.get(rec.bid);
        if (prev) {
          const cur = this.forgotWatermarks.get(rec.bid);
          this.forgotWatermarks.set(rec.bid, {
            lastX: Math.max(cur?.lastX ?? 0, prev.lastX),
            maxN: Math.max(cur?.maxN ?? 0, prev.maxN),
          });
        }
        this.bindings.delete(rec.bid);
        this.preBindKeys.delete(rec.bid);
        return;
      }
      case 'tab':
        this.panes.set(rec.bid, { bid: rec.bid, cid: rec.cid, step: 'tab', ...(rec.kind !== undefined ? { kind: rec.kind } : {}) });
        return;
      case 'tab.done':
      case 'launch': {
        const p = this.panes.get(rec.bid);
        const base: PaneRecord = p && p.cid === rec.cid ? p : { bid: rec.bid, cid: rec.cid, step: 'tab' };
        const { k, launchId: _l, label: _lb, labelId: _id, serverId: _s, at: _a, ...rest } = rec as typeof rec & { launchId?: string; label?: string; labelId?: string; serverId?: string; at?: number };
        this.panes.set(rec.bid, { ...base, ...rest, step: k });
        const key = tabKey(rec.bid, rec.cid);
        if (rec.k === 'tab.done') {
          const { k: _k, ...t } = rec;
          this.tabs.set(key, t);
        } else {
          const t = this.tabs.get(key);
          if (t) {
            Object.assign(t, {
              ...(rec.pid !== undefined ? { pid: rec.pid } : {}),
              ...(rec.start !== undefined ? { start: rec.start } : {}),
              ...(rec.uuid !== undefined ? { uuid: rec.uuid } : {}),
              ...(rec.kind !== undefined ? { kind: rec.kind } : {}),
            });
          }
        }
        return;
      }
      case 'pane.native': {
        const p = this.panes.get(rec.bid);
        if (p && (rec.cid === undefined || p.cid === rec.cid)) p.uuid = rec.uuid;
        const tabCid = rec.cid ?? p?.cid;
        if (tabCid !== undefined) {
          const t = this.tabs.get(tabKey(rec.bid, tabCid));
          if (t) {
            if (t.uuid !== undefined && t.uuid !== rec.uuid) delete t.labelId;
            t.uuid = rec.uuid;
          }
        }
        const b = this.bindings.get(rec.bid);
        if (b) b.nativeId = rec.uuid;
        return;
      }
      case 'tab.human': {
        const p = this.panes.get(rec.bid);
        if (p && p.cid === rec.cid) p.humanTyped = true;
        const t = this.tabs.get(tabKey(rec.bid, rec.cid));
        if (t) t.humanTyped = true;
        return;
      }
      case 'tab.label': {
        const t = this.tabs.get(tabKey(rec.bid, rec.cid));
        if (t?.labelId && rec.seq > (t.labelSeq ?? 0)) {
          t.labelSeq = rec.seq;
          if (rec.label === undefined) delete t.labelId;
          else t.label = rec.label;
        }
        return;
      }
      case 'tab.moved': {
        const t = this.tabs.get(tabKey(rec.bid, rec.cid));
        if (t) {
          delete t.labelId;
          t.pane = rec.pane;
          if (rec.terminal !== undefined) t.terminal = rec.terminal;
        }
        return;
      }
      case 'tab.gone': {
        this.tabs.delete(tabKey(rec.bid, rec.cid));
        const p = this.panes.get(rec.bid);
        if (rec.left && p && p.cid === rec.cid) p.left = true;
        return;
      }
      case 'close':
        this.closes.set(rec.cid, { ...rec });
        return;
      case 'close.sig': {
        const c = this.closes.get(rec.cid);
        if (c) c.sig = rec.sig;
        return;
      }
      case 'close.done': {
        const c = this.closes.get(rec.cid);
        if (c) {
          c.done = rec;
          if (rec.result === 'closed' || rec.result === 'gone') this.tabs.delete(tabKey(c.bid, c.tab));
        }
        return;
      }
    }
    const b = this.bindings.get(rec.bid);
    if (!b) {
      if (rec.k === 'key') {
        let s = this.preBindKeys.get(rec.bid);
        if (!s) this.preBindKeys.set(rec.bid, (s = new Set()));
        s.add(rec.cid);
      }
      return;
    }
    const idx = this.indexes.get(b)!;
    switch (rec.k) {
      case 'gen':
        b.gen = rec.gen;
        b.he = rec.he;
        return;
      case 'native':
        b.nativeId = rec.nativeId;
        return;
      case 'ev': {
        b.lastX = Math.max(b.lastX, rec.x);
        if (rec.x > b.ackX) {
          const len = idx.evBuf.length;
          if (len === idx.evHead || rec.x >= idx.evBuf[len - 1]!.x) {
            idx.evBuf.push(rec);
          } else {
            let pos = len;
            while (pos > idx.evHead && idx.evBuf[pos - 1]!.x > rec.x) pos -= 1;
            idx.evBuf.splice(pos, 0, rec);
          }
          idx.unackedBytes += eventBytes(rec);
        }
        if (this.inCheckpoint) return;
        if (rec.obs) {
          b.obs = rec.obs;
          this.obsCursors.set(`${b.harness}:${rec.obs.nativeId}`, rec.obs);
        }
        if (rec.closed) {
          b.ended = true;
          b.openRequests.clear();
          const p = this.panes.get(rec.bid);
          if (p) {
            if (p.hand) delete p.hand;
            else p.ended = true;
          }
        }
        const body = rec.e.body;
        if (body.t === 'turn.started' || body.t === 'turn.adopted') {
          const t = b.turns.get(body.turnId);
          if (t && t.state !== 'completed' && t.state !== 'lost') {
            t.state = 'running';
            idx.openTurns.add(t.turnId);
          }
        } else if (body.t === 'turn.completed') {
          const t = b.turns.get(body.turnId);
          if (t) {
            t.state = body.status === 'ambiguous' && UNKNOWN_CODES.has(body.error?.code ?? '') ? 'lost' : 'completed';
            idx.openTurns.delete(t.turnId);
          }
          for (const [id, r] of [...b.openRequests]) if (r.turnId === body.turnId) b.openRequests.delete(id);
        } else if (body.t === 'request.opened' && !rec.e.confirmOnly) {
          let activeTurn = rec.e.turnId;
          if (activeTurn === undefined) {
            const firstOpen = idx.openTurns.values().next().value;
            if (firstOpen !== undefined) activeTurn = firstOpen;
          }
          b.openRequests.set(body.requestId, {
            requestId: body.requestId,
            ...(activeTurn !== undefined ? { turnId: activeTurn } : {}),
            ...(rec.e.audience !== undefined ? { audience: rec.e.audience } : {}),
            ...(body.requireHuman === true ? { proxy: true } : {}),
          });
        } else if (body.t === 'request.resolved') {
          b.openRequests.delete(body.requestId);
        }
        return;
      }
      case 'intent': {
        b.maxN = Math.max(b.maxN, rec.n);
        const turn: TurnRecord = { turnId: rec.turnId, cid: rec.cid, n: rec.n, inst: rec.inst, state: 'intent' };
        b.turns.set(rec.turnId, turn);
        idx.turnsByCid.set(rec.cid, turn);
        idx.openTurns.add(rec.turnId);
        return;
      }
      case 'steer.intent':
      case 'respond.intent':
        b.maxN = Math.max(b.maxN, rec.n);
        b.respondIntents.set(rec.cid, { cid: rec.cid, n: rec.n, requestId: rec.k === 'steer.intent' ? rec.turnId : rec.requestId, inst: rec.inst });
        return;
      case 'res': {
        b.maxN = Math.max(b.maxN, rec.n);
        b.results.set(rec.cid, rec);
        if (rec.ok && rec.cid.startsWith('r:') && b.keyed.has(rec.cid) && (rec.value as { state?: string } | undefined)?.state === 'applied') {
          this.questionDelivered(b, rec.cid.slice(2));
        }
        b.respondIntents.delete(rec.cid);
        const t = idx.turnsByCid.get(rec.cid);
        if (t && t.state === 'intent') {
          t.state = rec.ok && (rec.value as { state?: string } | undefined)?.state === 'accepted' ? 'accepted' : rec.ok ? 'lost' : 'completed';
          if (!isOpen(t)) idx.openTurns.delete(t.turnId);
        }
        return;
      }
      case 'ack':
        if (rec.floor) b.lastX = Math.max(b.lastX, rec.x);
        if (rec.x > b.ackX) {
          b.ackX = rec.x;
          while (idx.evHead < idx.evBuf.length && idx.evBuf[idx.evHead]!.x <= rec.x) {
            idx.unackedBytes -= eventBytes(idx.evBuf[idx.evHead]!);
            idx.evHead += 1;
          }
          if (idx.evHead === idx.evBuf.length) {
            idx.evBuf = [];
            idx.evHead = 0;
            idx.unackedBytes = 0;
          } else if (idx.evHead >= 256 && idx.evHead * 2 >= idx.evBuf.length) {
            idx.evBuf = idx.evBuf.slice(idx.evHead);
            idx.evHead = 0;
          }
        }
        return;
      case 'rack':
        b.rackN = Math.max(b.rackN, rec.n);
        return;
      case 'turn': {
        const t = b.turns.get(rec.turnId);
        if (t && isOpen(t)) {
          t.state = rec.state;
          idx.openTurns.delete(t.turnId);
        }
        return;
      }
      case 'turn.adopt': {
        const t = b.turns.get(rec.turnId);
        if (t && isOpen(t)) {
          t.state = 'running';
          t.inst = rec.inst;
          idx.openTurns.add(t.turnId);
        }
        return;
      }
      case 'end':
        b.ended = true;
        b.openRequests.clear();
        return;
      case 'key':
        b.keyed.add(rec.cid);
        return;
      case 'input': {
        if (rec.step === 'intent') {
          const { k: _k, bid: _b, step: _s, ...rest } = rec;
          b.inputs.set(rec.turnId, { ...rest, step: 'intent' });
          // At most a few deliveries are kept: the oldest settled ones go first.
          if (b.inputs.size > 32) for (const [id, x] of b.inputs) if (b.inputs.size > 32 && x.res) b.inputs.delete(id);
          return;
        }
        const x = b.inputs.get(rec.turnId);
        if (!x) return;
        if (rec.step === 'res') x.res = { state: rec.state, ...(rec.nativeTurn !== undefined ? { nativeTurn: rec.nativeTurn } : {}), ...(rec.slash ? { slash: true } : {}) };
        else if (rec.step === 'pasted' && x.step === 'intent') x.step = 'pasted';
        else if (rec.step === 'entered') {
          x.step = 'entered';
          if (rec.offset !== undefined) x.offset = rec.offset;
        }
        return;
      }
    }
  }

  /** Fold a successful screen respond into both cursors before compaction can discard
   * its result. A key alone is uncertain. Keep historical events and other follows intact. */
  private questionDelivered(b: BindingState, requestId: string): void {
    const obs = b.obs;
    const delivered = obs?.questions?.find(q => q.requestId === requestId);
    if (!obs || !delivered) return;
    b.openRequests.delete(requestId);
    const mark = (cursor: ObsRecordCursor): ObsRecordCursor => {
      const questions = cursor.questions?.map(q =>
        q.requestId === requestId && q.fp === delivered.fp && q.state === 'pending' ? { ...q, state: 'screen' as const } : q);
      return questions ? { ...cursor, questions } : cursor;
    };
    b.obs = mark(obs);
    const key = `${b.harness}:${obs.nativeId}`;
    const shared = this.obsCursors.get(key);
    if (shared?.questions) this.obsCursors.set(key, mark(shared));
  }

  /** A different binding can borrow transcript position and replay counts, never a
   * pending answer target (or the authority to withdraw it from the original binding). */
  observeCursor(b: BindingState | undefined, harness: string, nativeId: string): ObsRecordCursor | undefined {
    if (b?.harness === harness && b.nativeId === nativeId && b.obs?.nativeId === nativeId) return b.obs;
    const shared = this.obsCursors.get(`${harness}:${nativeId}`);
    if (!Array.isArray(shared?.questions)) return shared;
    return { ...shared, questions: shared.questions.filter(q => q?.state !== 'pending') };
  }

  /** Whether a key command (`cid`) was already journaled for `bid` (including pre-bind launch keys). */
  isKeyed(bid: string, cid: string): boolean {
    return this.bindings.get(bid)?.keyed.has(cid) === true || this.preBindKeys.get(bid)?.has(cid) === true;
  }
}

/** A turn the journal shows started and not ended. */
export const isOpen = (t: TurnRecord): boolean => t.state === 'intent' || t.state === 'accepted' || t.state === 'running';

export const eventBytes = (e: EvRecord): number => (e.bytes ??= JSON.stringify(e.e).length);
