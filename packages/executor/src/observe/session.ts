import { closeSync, openSync, readSync, statSync, watch, type FSWatcher } from 'node:fs';
import type {
  Decision,
  HarnessAdapter,
  HarnessCaps,
  HarnessEvent,
  HarnessOpenArgs,
  HarnessSession,
  InputRecord,
  ObserveDeclaration,
  RunSpec,
  SteerResult,
} from '@agents-io/protocol';
import type { PaneHerdr } from '../pane/herdr.js';
import { fileKeyOf, type ObservedLocal } from './discover.js';
import type { ObservedKind } from './bind.js';
import { PaneCards, type CardsPace, type OpenCard } from './cards.js';
import { PaneInput, type InputPace, type InputState, type InputStep } from './input.js';
import type { Observer } from './observer.js';
import { herdrPane, type InputPane, type PaneKey } from './pane.js';
import { AGY_PLAN_HINT, AgyTranscriptParser, agyInputLine, agyIsPlan, agyKey, agyOpensTurn } from './parse-agy.js';
import { CLAUDE_PLAN_HINT, ClaudeTranscriptParser, claudeInputLine, claudeIsPlan, claudeOpensTurn, onceKey } from './parse-claude.js';
import { CodexTranscriptParser, codexInputLine, codexKey, codexOpensTurn } from './parse-codex.js';
import { CLAUDE_SKIP_PREFIXES, claudeKey, findOpening, JsonlTail, type TailLine } from './tail.js';

/*
 * The observe instance (docs/design/observe-only §2.2, increments 1b and 1c): a `HarnessAdapter` the
 * executor provides itself (`observe-claude`), served behind the same `HostRuntime`, journal and
 * window as a driven harness. `open` with `resume` adopts the terminal agent that holds that native
 * id now; anything else is `observe_gone`. Read only (input `none`, OV-3): `startTurn` is refused
 * `input_unavailable`, nothing is ever written, signalled or typed.
 *
 * An adopted session tails the transcript and parses it into session events, each carrying its
 * transcript cursor in `native.obs` (§4.6): `turnStart` the byte offset of the line that opened the
 * current turn (or of the first line read between turns), `n` the number of events emitted since
 * it. `HostRuntime` moves the cursor into the event's journal record and strips it before sending.
 * Reopened with a cursor (after an executor restart, or a re-follow of a native id the executor
 * already read), it reads again from `turnStart` with a fresh parser and drops every event at or
 * below the cursor, so a restart never sends an event twice (OV-6); a first adoption imports only
 * the last turn and the latest plan (§4.2). A transcript rewritten under it (`lost`) is read again
 * from its last turn's start; what was already sent of that turn is not sent again (`onceKey`).
 *
 * The cursor also names the terminal agent's process (`owner`, `pid:<pid>:<start>`) and the
 * choiceless request open then. A reopen whose terminal agent is not listed and bound right now
 * waits while that process lives (a scan that failed, a registry file being rewritten, a `/clear`
 * the binder has not seen since the restart), and follows it to another conversation the same way
 * a `/clear` is followed; only a process that is gone ends the session.
 *
 * The session's `session.bound` carries its `observe` declaration (where, the herdr pane, read only)
 * and is sent again when it changes (a pane move). In a herdr pane, herdr's `blocked` opens a
 * choiceless request ("answer in the terminal", §6) and its end resolves it. The terminal agent's
 * exit drains the transcript, ends a still open turn `ambiguous process_exited`, and ends the session.
 *
 * Typed input (increment 4, §5.3): in a herdr pane herdr answered for, with `observe.input: "pane"`,
 * the declaration says `input: "pane"` and `startTurn` types the host's input into the pane under the
 * exact-box rule (`input.ts`): the native turn its receipt finds is the host's turn. Elsewhere read
 * only, as before. Nothing else is ever typed (OV-3, OV-4): no key but the paste and its Enter.
 *
 * Cards and stop (increment 5, §6 and §5.7; `cards.ts`): where typed input goes into the pane, the
 * declaration also says `answers: "screen"` and `interrupt: "keys"`. While herdr says `blocked`, a
 * Claude Code menu read stably on the screen replaces the choiceless request with a card whose
 * answer (`respond`) is pressed as the menu's own keys (OV-5); `interrupt` of the open turn presses
 * Escape once, after a read that shows it working or the open card's menu. Only where the host takes
 * them (`InputOption.cards`: its `welcome` lists `respond`). The open card rides in the cursor, so a
 * reopen that finds the same menu in the same turn keeps it. While cards can open, the choiceless
 * request waits `PaneCards.graceMs` into a blocked period first (no request that a card replaces at
 * once), and opens again (a new id) when a card closes and herdr still says blocked with no card.
 */

/** The transcript cursor an observe session's event carries (`native.obs`). */
export interface ObsCursor {
  nativeId: string;
  fileKey: string;
  turnStart: number;
  n: number;
  /** Key of the transcript line at `turnStart` (guards reopen across in-place rewrites/checkpoints). */
  turnKey?: string;
  /** The terminal agent's process (`pid:<pid>:<start>`): a reopen waits for it while it lives. */
  owner?: string;
  /** The choiceless request open then (herdr's `blocked`): a reopen resolves it once herdr says otherwise. */
  blocked?: { requestId: string; turnId?: string };
  /** The menu card open then (increment 5): a reopen keeps it while the same menu shows, else resolves it. */
  card?: OpenCard;
  /** The model last reported via `session.ready`: a reopen whose transcript has another (or an older cursor without one) reports it once. */
  model?: string;
}

/** The executor-internal open option a reopen passes (the host cannot send `options`). */
export const OBSERVE_CURSOR_OPTION = 'observeCursor';

/**
 * The executor-internal open option for typed input (observe-only §5.3, §5.4): how a step is
 * journaled (fsynced, before its bytes) and, on a reopen, the deliveries the journal holds.
 */
export const INPUT_OPTION = 'paneInput';

export interface InputOption {
  step(s: InputStep): void;
  resume?: InputState[];
  /** A card's or a stop's key (increment 5), journaled (fsync) under its command's cid before it is pressed. Absent: no key is pressed. */
  key?(cid: string, key: PaneKey): void;
  /** A command (`cid`) with a journaled key (a restart): never run again, its card not kept. */
  keyed?(cid: string): boolean;
  /**
   * The host takes cards and stop (its `welcome` lists the host feature `respond`, increment 5):
   * asked each time, the declaration says `answers: "screen"` / `interrupt: "keys"` only then (an
   * older host's lane would treat a card as an ordinary request). Absent or false: no card, no key.
   */
  cards?(): boolean;
}

export const isInputOption = (v: unknown): v is InputOption => !!v && typeof v === 'object' && typeof (v as InputOption).step === 'function';

export const isObsCursor = (v: unknown): v is ObsCursor => {
  const c = v as ObsCursor | null;
  if (!c || typeof c !== 'object' || typeof c.nativeId !== 'string' || typeof c.fileKey !== 'string' || !Number.isSafeInteger(c.turnStart) || !Number.isSafeInteger(c.n)) return false;
  if (c.turnKey !== undefined && typeof c.turnKey !== 'string') return false;
  if (c.owner !== undefined && typeof c.owner !== 'string') return false;
  const b = c.blocked;
  if (b !== undefined && !(!!b && typeof b === 'object' && typeof b.requestId === 'string' && (b.turnId === undefined || typeof b.turnId === 'string'))) return false;
  const k = c.card;
  if (c.model !== undefined && typeof c.model !== 'string') return false;
  return k === undefined || (!!k && typeof k === 'object' && typeof k.requestId === 'string' && typeof k.fp === 'string' && (k.turnId === undefined || typeof k.turnId === 'string'));
};

/** The pid of an owner key `pid:<pid>:<start>`. */
const pidOf = (owner: string | undefined): number | undefined => {
  const m = owner ? /^pid:(\d+):\d+$/.exec(owner) : null;
  return m ? Number(m[1]) : undefined;
};

/**
 * Observe instances: what one session can do to its terminal agent is what its declaration says
 * (`session.bound.observe`: `input`, `answers`, `interrupt`); these caps are the most any can
 * (increment 5: a pane's menus answered, Escape as stop), never more than the declaration.
 */
export const OBSERVE_CAPS: HarnessCaps = {
  steer: 'none',
  interrupt: true,
  approvals: true,
  questions: true,
  tokenDeltas: false,
  cancelQueued: false,
  injectWithoutTurn: false,
  resume: false,
  switchModelMidSession: false,
  switchProfileMidSession: false,
  switchEffortMidSession: false,
};

export const OBSERVE_VERSION = 'observe-1';

const coded = (code: string, message: string) => Object.assign(new Error(message), { code });

export interface ObservePace {
  /** Between transcript polls while a turn runs, and while idle. */
  runningMs: number;
  idleMs: number;
  /** How old the observer's list may be when the session looks at its terminal agent. */
  scanMs: number;
}

export interface ObserveHarnessOptions {
  /** The instance name (`observe-claude`, `observe-codex`, `observe-agy`). */
  name: string;
  /** The harness kind this observe instance projects (default `'claude-code'`). */
  kind?: ObservedKind;
  observer: Observer;
  log?: (level: 'debug' | 'info' | 'warn' | 'error', msg: string) => void;
  pace?: Partial<ObservePace>;
  /** How many turns to import as the first page of history on first adoption (default 20, bounded by 2 MiB). */
  historyTurns?: number;
  /** Tests: whether a pid is still there (default: signal 0). */
  alive?: (pid: number) => boolean;
  /** Typed input into herdr panes (`observe.input: "pane"`): the executor's herdr client. Absent: read only. */
  herdr?: PaneHerdr;
  inputPace?: Partial<InputPace>;
  cardsPace?: Partial<CardsPace>;
}

export class ObserveHarness implements HarnessAdapter {
  readonly id: string;
  private readonly sessions = new Set<ObserveSession>();

  constructor(private readonly o: ObserveHarnessOptions) {
    this.id = o.name;
  }

  async probe(): Promise<{ version: string; caps: HarnessCaps }> {
    return { version: OBSERVE_VERSION, caps: { ...OBSERVE_CAPS } };
  }

  async open(args: HarnessOpenArgs): Promise<HarnessSession> {
    const id = args.resume;
    if (id === undefined) throw coded('observe_gone', 'adopting a terminal agent needs its conversation id (resume); see the observed list');
    const raw = args.options?.[OBSERVE_CURSOR_OPTION];
    const cursor = isObsCursor(raw) ? raw : undefined;
    const inputRaw = args.options?.[INPUT_OPTION];
    const input = isInputOption(inputRaw) ? inputRaw : undefined;
    const kind: ObservedKind = this.o.kind ?? (this.o.name === 'observe-codex' ? 'codex' : this.o.name === 'observe-agy' ? 'agy' : 'claude-code');
    const live = (await this.o.observer.snapshot(1000)).find((l) => l.entry.kind === kind && l.entry.bound && l.entry.nativeId === id && l.path !== undefined);
    let s: ObserveSession;
    if (live) {
      s = new ObserveSession({ ...this.sessionOptions(kind), target: live, nativeId: id, path: live.path!, ...(cursor ? { cursor } : {}), ...(input ? { input } : {}) });
    } else {
      // A reopen: its terminal agent is not listed and bound now. While its process lives the session
      // waits for it; gone while the executor was down, what it wrote is still read, then the session ends.
      const path = cursor ? this.o.observer.discovery.findTranscript(cursor.nativeId, kind) : undefined;
      if (!cursor || !path) throw coded('observe_gone', `no terminal agent holds conversation ${id} on this machine now (it exited, or it is not bound: aio exec observe)`);
      s = new ObserveSession({ ...this.sessionOptions(kind), nativeId: cursor.nativeId, path, cursor, ...(input ? { input } : {}) });
    }
    this.sessions.add(s);
    this.o.observer.adopted.add(id);
    s.ended.then(() => {
      this.sessions.delete(s);
      if (![...this.sessions].some((x) => x.nativeId() === id)) this.o.observer.adopted.delete(id);
    });
    s.start();
    return s;
  }

  async dispose(): Promise<void> {
    await Promise.all([...this.sessions].map((s) => s.close('shutdown')));
  }

  private sessionOptions(kind: ObservedKind) {
    return {
      kind,
      observer: this.o.observer,
      pace: { runningMs: 250, idleMs: 1000, scanMs: 4000, ...this.o.pace },
      ...(this.o.historyTurns !== undefined ? { historyTurns: this.o.historyTurns } : {}),
      alive: this.o.alive ?? alive,
      ...(this.o.log ? { log: this.o.log } : {}),
      ...(this.o.herdr ? { herdr: this.o.herdr } : {}),
      ...(this.o.inputPace ? { inputPace: this.o.inputPace } : {}),
      ...(this.o.cardsPace ? { cardsPace: this.o.cardsPace } : {}),
    };
  }
}

interface SessionOptions {
  kind: ObservedKind;
  observer: Observer;
  pace: ObservePace;
  historyTurns?: number;
  alive: (pid: number) => boolean;
  log?: (level: 'debug' | 'info' | 'warn' | 'error', msg: string) => void;
  /** The terminal agent now; absent: a reopen looks for it (by the cursor's `owner`) and waits while its process lives. */
  target?: ObservedLocal;
  nativeId: string;
  path: string;
  cursor?: ObsCursor;
  herdr?: PaneHerdr;
  input?: InputOption;
  inputPace?: Partial<InputPace>;
  cardsPace?: Partial<CardsPace>;
}

/** Common interface of passive transcript parsers (`ClaudeTranscriptParser`, `CodexTranscriptParser`, `AgyTranscriptParser`). */
interface TranscriptParser {
  readonly turnOpen: boolean;
  readonly turnStartPending?: boolean;
  readonly turnId: string | undefined;
  readonly toolResults: number;
  readonly modelId: string | undefined;
  line(value: unknown): HarnessEvent[];
  prime(value: unknown): void;
  plan(value: unknown): HarnessEvent[];
  idle(): HarnessEvent[];
  end(why: 'process_exited' | 'conversation_cleared'): HarnessEvent[];
}

/** First-page history defaults on first adoption (§15.2): up to 20 recent turns within 2 MiB (always ≥1 turn). */
const DEFAULT_HISTORY_TURNS = 20;
const HISTORY_MAX_WINDOW = 2 * 1024 * 1024;

/** Signal 0: is the pid there (the start is checked by the next scan). */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** One line of where a terminal agent runs: `herdr default w1:p1 · iTerm2`, `tmux · ssh`, `iTerm2`. */
export function whereLine(w: ObservedLocal['entry']['where'] | undefined): string {
  if (!w) return 'its terminal';
  const mux = w.mux === 'none' ? '' : [w.mux, w.server, w.pane].filter(Boolean).join(' ');
  return [mux, w.terminal ?? ''].filter(Boolean).join(' · ') || 'its terminal';
}

/**
 * The session's declaration (§2.5, §5.1): the herdr pane for a display's join; `input: "pane"` where
 * typed input goes into that pane (increment 4), and then, where the host takes them (`cards`),
 * `answers: "screen"` and `interrupt: "keys"` too (increment 5: its menus as cards, Escape as stop),
 * else read only.
 */
export function declarationOf(target: ObservedLocal | undefined, input = false, cards = false): ObserveDeclaration {
  const w = target?.entry.where;
  const where = whereLine(w);
  const pane = w?.mux === 'herdr' && w.pane ? { mux: 'herdr', ...(w.server ? { server: w.server } : {}), id: w.pane } : undefined;
  return {
    input: input ? 'pane' : 'none',
    answers: input && cards ? 'screen' : 'none',
    interrupt: input && cards ? 'keys' : 'none',
    fidelity: 'transcript',
    where,
    ...(pane ? { pane } : {}),
    note: input ? `messages are typed into ${where} as you` : `read only: ${where === 'its terminal' ? 'a terminal' : where}; type in its terminal`,
  };
}

/** Bounded dedup set cap for in-place transcript rewrites (covers many turns + checkpoints). */
const SENT_CAP = 16_384;

/**
 * Verify or relocate a persisted `turnStart` byte offset on reopen (e.g. after an in-place
 * transcript rewrite around a compaction/checkpoint). Returns the byte offset to tail from and
 * whether `skipTo` (skipping the first `c.n` events from that line) still applies.
 */
function resolveReopenStart(
  path: string,
  turnStart: number,
  turnKey: string | undefined,
  keyOf: (v: unknown) => string | undefined,
  skipPrefixes: readonly string[],
): { start: number; exact: boolean } | undefined {
  let size: number;
  try {
    size = statSync(path).size;
  } catch {
    return undefined;
  }
  const readLineKeyAt = (off: number): string | undefined => {
    if (off < 0 || off >= size) return undefined;
    const fd = openSync(path, 'r');
    try {
      if (off > 0) {
        const prev = Buffer.allocUnsafe(1);
        if (readSync(fd, prev, 0, 1, off - 1) !== 1 || prev[0] !== 0x0a) return undefined;
      }
      const chunks: Buffer[] = [];
      const buf = Buffer.allocUnsafe(64 * 1024);
      let pos = off;
      let total = 0;
      while (pos < size && total < 16 * 1024 * 1024) {
        const n = readSync(fd, buf, 0, Math.min(buf.length, size - pos), pos);
        if (n <= 0) break;
        const nl = buf.subarray(0, n).indexOf(0x0a);
        if (nl >= 0) {
          chunks.push(Buffer.from(buf.subarray(0, nl)));
          break;
        }
        chunks.push(Buffer.from(buf.subarray(0, n)));
        pos += n;
        total += n;
      }
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw || skipPrefixes.some((p) => raw.startsWith(p))) return undefined;
      return keyOf(JSON.parse(raw));
    } catch {
      return undefined;
    } finally {
      closeSync(fd);
    }
  };

  if (turnStart >= 0 && turnStart <= size) {
    if (turnKey === undefined) {
      if (turnStart === 0 || turnStart === size) return { start: turnStart, exact: true };
      const fd = openSync(path, 'r');
      try {
        const prev = Buffer.allocUnsafe(1);
        if (readSync(fd, prev, 0, 1, turnStart - 1) === 1 && prev[0] === 0x0a) return { start: turnStart, exact: true };
      } finally {
        closeSync(fd);
      }
    } else if (turnStart < size && readLineKeyAt(turnStart) === turnKey) {
      return { start: turnStart, exact: true };
    }
  }

  // Offset drifted (file rewritten in place while executor was down): scan for `turnKey`,
  // falling back for agy keys (`ag:<step_index>:<type>:...`) to the stable step prefix when a step
  // mutated in place (e.g., CHECKPOINT RUNNING → DONE) so earlier turns are never re-emitted.
  if (turnKey !== undefined) {
    const agyPrefixMatch = /^(ag:\d+:[^:]+:)/.exec(turnKey);
    const agyPrefix = agyPrefixMatch?.[1];
    let prefixOffset: number | undefined;
    const tail = new JsonlTail(path, { skipPrefixes }, 0);
    for (;;) {
      const r = tail.poll();
      for (const l of r.lines) {
        const k = keyOf(l.value);
        if (k === turnKey) return { start: l.offset, exact: true };
        if (agyPrefix && prefixOffset === undefined && k?.startsWith(agyPrefix)) prefixOffset = l.offset;
      }
      if (!r.lines.length) break;
    }
    if (prefixOffset !== undefined) return { start: prefixOffset, exact: false };
  }
  return undefined;
}

const PRIME_WINDOW = 1024 * 1024;

/**
 * A Claude parser's cross-turn state (mode, model, whether turns end on `turn_duration`) from the
 * transcript's lines before byte `to` (at most the last MiB), emitting nothing: a reopen from a
 * cursor (§4.6) and a pane session's start again or re-follow (session-placement §5.6 step 1c).
 */
export function primeClaude(parser: Pick<TranscriptParser, 'prime'>, path: string, to: number, skipPrefixes: readonly string[] = CLAUDE_SKIP_PREFIXES): void {
  if (to <= 0) return;
  const from = Math.max(0, to - PRIME_WINDOW);
  const fd = openSync(path, 'r');
  let text: string;
  try {
    const buf = Buffer.allocUnsafe(to - from);
    const got = readSync(fd, buf, 0, buf.length, from);
    text = buf.subarray(0, got).toString('utf8');
  } finally {
    closeSync(fd);
  }
  const lines = text.split('\n');
  if (from > 0) lines.shift(); // a partial first line
  for (const raw of lines) {
    if (!raw || skipPrefixes.some((p) => raw.startsWith(p))) continue;
    try {
      parser.prime(JSON.parse(raw));
    } catch {
      // not a whole line
    }
  }
}

export class ObserveSession implements HarnessSession {
  readonly events: AsyncIterable<HarnessEvent>;
  /** Settles when the session has ended (closed by the host, or the terminal agent exited); what it queued is still read. */
  readonly ended: Promise<void>;
  private endedResolve!: () => void;
  private readonly queue: HarnessEvent[] = [];
  private waiter: (() => void) | undefined;
  private done = false;
  private closing = false;
  private wake: (() => void) | undefined;
  private watcher: FSWatcher | undefined;

  private native: string;
  private path: string;
  private fileKey: string;
  private parser: TranscriptParser;
  private tail: JsonlTail | undefined;
  private target: ObservedLocal | undefined;
  private declaration: string = '';
  /** The cursor of the next event: the restart point, its line key, and how many events came since it. */
  private turnStart = 0;
  private turnKey: string | undefined;
  private n = 0;
  /** Offset and key of a deferred turn start (Codex `task_started` before `UserMessage`) so `turnStart` stays anchored there. */
  private pendingTurnStart: { offset: number; key?: string } | undefined;
  /** A reopen drops every event at or below this cursor. */
  private skipTo: { turnStart: number; n: number } | undefined;
  /** herdr said `blocked`: the choiceless request open for it, and how many blocked periods this turn had (without herdr's seq). */
  private blocked: { requestId: string; turnId?: string } | undefined;
  private blockedCount = new Map<string, number>();
  /** A reopen without its terminal agent listed and bound: the process it waits for. */
  private awaiting: { owner: string; pid: number } | undefined;
  /**
   * Bounded FIFO set of `onceKey`s already emitted across turns and checkpoints, so an in-place
   * transcript rewrite (`rewritten: "lost"`) replaying from `findOpening` never re-emits events
   * already recorded (even across a checkpoint or harness-initiated turn).
   */
  private sent = new Set<string>();
  private replaying = false;
  /** Typed input (increment 4), when this executor types into herdr panes. */
  private readonly input: PaneInput | undefined;
  /** Menus as cards and stop (increment 5), where typed input goes. */
  private readonly cards: PaneCards | undefined;
  /** The blocked period's request id a card replaced, and how often it opened again since (`<id>:<n>`). */
  private blockedDone: { base: string; n: number } | undefined;
  /** When herdr first said blocked in this period (the choiceless request waits `graceMs` for a card). */
  private blockedSince: number | undefined;
  /** The base id of the choiceless request open now. */
  private blockedBase: string | undefined;
  /** The model last reported while reading lines (matches replay cursor `n` on reopen). */
  private reportedModel: string | undefined;
  /** The model last emitted past `skipTo` (or carried in the reopen cursor); persisted in `obs.model`. */
  private emittedModel: string | undefined;

  constructor(private readonly o: SessionOptions) {
    this.native = o.nativeId;
    this.path = o.path;
    this.target = o.target;
    this.fileKey = fileKeyOf(this.native, this.path);
    this.parser = this.newParser();
    this.ended = new Promise((r) => (this.endedResolve = r));
    this.events = { [Symbol.asyncIterator]: () => this.stream() };
    const c = o.cursor;
    if (c && c.nativeId === this.native) {
      if (c.blocked) this.blocked = { ...c.blocked };
      if (c.fileKey === this.fileKey && c.model) this.emittedModel = c.model;
      const pid = pidOf(c.owner);
      if (!o.target && c.owner && pid !== undefined) this.awaiting = { owner: c.owner, pid };
    }
    // With the journal port there is input state even where nothing is typed (herdr off, `observe.input: "none"`): a
    // delivery an earlier process journaled is still looked for in the transcript and ends (never typed again).
    const interactiveKind: ObservedKind = o.kind;
    const port = o.input;
    if (port)
      this.input = new PaneInput({
        kind: interactiveKind,
        inputLine: interactiveKind === 'agy' ? agyInputLine : interactiveKind === 'codex' ? codexInputLine : claudeInputLine,
        pane: () => this.inputPane(),
        step: (s) => port.step(s),
        emit: (events) => this.signal(events),
        nativeId: () => this.native,
        ...(o.log ? { log: (level, msg) => o.log!(level, `observe ${this.native}: ${msg}`) } : {}),
        ...(o.inputPace ? { pace: o.inputPace } : {}),
      });
    if (port)
      this.cards = new PaneCards({
        kind: interactiveKind,
        pane: () => (this.takesCards() ? this.inputPane() : undefined),
        key: port.key ? (cid, key) => port.key!(cid, key) : undefined,
        emit: (events) => this.signal(events),
        base: () => `m:${this.fileKey}`,
        turn: () => (this.parser.turnOpen ? this.parser.turnId : undefined),
        mark: () => this.parser.toolResults,
        ...(port.keyed ? { keyed: (cid: string) => port.keyed!(cid) } : {}),
        beforeOpen: () => {
          const b = this.blocked;
          if (b) this.blockedDone = { base: this.blockedBase ?? b.requestId, n: this.blockedDone?.base === (this.blockedBase ?? b.requestId) ? this.blockedDone.n : 0 };
          this.resolveBlocked();
        },
        ...(o.log ? { log: (level, msg) => o.log!(level, `observe ${this.native}: ${msg}`) } : {}),
        ...(o.cardsPace ? { pace: o.cardsPace } : {}),
      });
    if (c && c.nativeId === this.native && c.card) this.cards?.restore(c.card);
  }

  /** Cards and stop here: keys journaled, and a host that takes them (`InputOption.cards`). */
  private takesCards(): boolean {
    return this.o.input?.key !== undefined && this.o.input.cards?.() === true;
  }

  /** The herdr pane typed input goes into now: the terminal agent's, while herdr answers for it. */
  private inputPane(): InputPane | undefined {
    const t = this.target;
    const w = t?.entry.where;
    if (!this.o.herdr || !t?.herdr || w?.mux !== 'herdr' || !w.pane) return undefined;
    const server = w.server ?? 'default';
    // One per server (it looks the server up once); the pane id is read at each use (a move gives a new one).
    // It must still hold the terminal agent this session follows: its process, and the terminal herdr gave its pane (OV-4).
    if (this.paneOf?.server !== server)
      this.paneOf = {
        server,
        pane: herdrPane(this.o.herdr, server, () => this.target?.entry.where.pane ?? w.pane!, {
          alive: () => this.target !== undefined && this.o.alive(this.target.pid),
          terminal: () => this.target?.herdr?.terminal,
        }),
      };
    return this.paneOf.pane;
  }
  private paneOf: { server: string; pane: InputPane } | undefined;

  nativeId(): string | undefined {
    return this.native;
  }

  start(): void {
    void this.run().catch((e: unknown) => {
      this.o.log?.('error', `observe ${this.native}: ${e instanceof Error ? e.stack : String(e)}`);
      this.finish();
    });
  }

  /** Typed into its herdr pane (§5.3 steps 1-4; the rest follows on its own), or refused read only. */
  async startTurn(turnId: string, inputs: InputRecord[], _run?: RunSpec): Promise<void> {
    if (!this.input || !this.inputPane() || this.done) throw coded('input_unavailable', `read only: ${this.declarationNow().note ?? 'type in its terminal'}`);
    // What the transcript holds now: the receipt is looked for after it.
    if (this.tail) this.drain();
    await this.input.start(turnId, inputs, this.tail?.offset ?? 0);
    this.wake?.();
  }

  async steer(_inputs: InputRecord[], _expectedTurnId: string): Promise<SteerResult> {
    return 'not_steerable';
  }

  /**
   * Stop (§5.7): only the turn its transcript has open (PR-3: never a later one), and only where its
   * pane takes keys: Escape once, after a read that shows it working or a menu (`cards.ts`). Read
   * only: nothing is sent (OV-3); its turn ends by its own events either way.
   */
  async interrupt(turnId: string): Promise<void> {
    if (!this.cards || !this.parser.turnOpen || this.parser.turnId === undefined) return;
    const open = this.input?.hostOf(this.parser.turnId) ?? this.parser.turnId;
    if (open !== turnId) return;
    // Nothing to stop on its screen (not working, no card's menu): said, so a Stop that pressed nothing is not taken for one that did.
    if (!(await this.cards.interrupt(`i:${turnId}`))) this.signal([notice(`Stop was not pressed: ${whereLine(this.target?.entry.where)} shows neither a running turn nor its card's menu; stop it in its terminal`)]);
  }

  /** A card's answer as the menu's keys (§6, OV-5); a choiceless request has nothing to answer with, so nothing is sent. */
  async respond(requestId: string, decision: Decision): Promise<void> {
    if (this.cards) await this.cards.respond(requestId, decision);
  }

  async close(_reason: string): Promise<void> {
    this.closing = true;
    this.input?.close();
    this.cards?.close();
    this.wake?.();
    this.finish();
    await this.ended;
  }

  // ---- the stream ----

  private push(e: HarnessEvent): void {
    if (this.done) return;
    this.queue.push(e);
    const w = this.waiter;
    this.waiter = undefined;
    w?.();
  }

  private finish(): void {
    if (this.done) return;
    this.done = true;
    this.watcher?.close();
    this.endedResolve();
    const w = this.waiter;
    this.waiter = undefined;
    w?.();
  }

  private async *stream(): AsyncGenerator<HarnessEvent> {
    for (;;) {
      const e = this.queue.shift();
      if (e) {
        yield e;
        continue;
      }
      if (this.done) return;
      await new Promise<void>((r) => (this.waiter = r));
    }
  }

  private rememberSent(key: string): void {
    if (this.sent.has(key)) return;
    this.sent.add(key);
    if (this.sent.size > SENT_CAP) {
      const oldest = this.sent.values().next().value;
      if (oldest !== undefined) this.sent.delete(oldest);
    }
  }

  private keyOf(value: unknown): string | undefined {
    if (this.o.kind === 'codex') return codexKey(value);
    if (this.o.kind === 'agy') return agyKey(value);
    return claudeKey(value);
  }

  /** An event with the cursor it came from (§4.6); one at or below a reopen's cursor is dropped. */
  private out(e: HarnessEvent, cursor: { turnStart: number; n: number; turnKey?: string }): void {
    if (this.skipTo) {
      if (cursor.turnStart === this.skipTo.turnStart && cursor.n <= this.skipTo.n) return;
      this.skipTo = undefined;
    }
    if (e.body.t === 'session.ready' && e.body.model) this.emittedModel = e.body.model;
    const owner = this.target?.owner ?? this.awaiting?.owner;
    const prior = e.native as Record<string, unknown> | undefined;
    const obs: ObsCursor = {
      nativeId: this.native,
      fileKey: this.fileKey,
      turnStart: cursor.turnStart,
      n: cursor.n,
      ...(cursor.turnKey ? { turnKey: cursor.turnKey } : {}),
      ...(owner ? { owner } : {}),
      ...(this.blocked ? { blocked: { requestId: this.blocked.requestId, ...(this.blocked.turnId ? { turnId: this.blocked.turnId } : {}) } } : {}),
      ...(this.cards?.card ? { card: this.cards.card } : {}),
      ...(this.emittedModel ? { model: this.emittedModel } : {}),
    };
    this.push({ ...e, native: { ...(prior && typeof prior === 'object' ? prior : {}), obs } });
  }

  /** Events of one transcript line: the cursor restarts at a line read between turns and at the line that opens a turn. */
  private line(l: TailLine): void {
    const prevOpen = this.parser.turnOpen;
    const prevTurnId = this.parser.turnId;
    const lineKey = this.keyOf(l.value);
    if (!prevOpen) {
      this.turnStart = l.offset;
      this.turnKey = lineKey;
      this.n = 0;
      this.pendingTurnStart = undefined;
    }
    const parsed = this.parser.line(l.value);
    const emitModelIfChanged = () => {
      const model = this.parser.modelId;
      if (model !== undefined && model !== this.reportedModel) {
        this.reportedModel = model;
        this.n += 1;
        if (this.replaying && model === this.emittedModel) return;
        this.out(this.ready(model), { turnStart: this.turnStart, n: this.n, ...(this.turnKey ? { turnKey: this.turnKey } : {}) });
      }
    };
    // The receipt of typed input (§5.3 step 6): a native turn that is a host turn carries its id.
    for (const e of this.input ? this.input.lineEvents(l.value, l.offset, parsed) : parsed) {
      if (e.body.t === 'turn.started') {
        if (this.pendingTurnStart !== undefined) {
          this.turnStart = this.pendingTurnStart.offset;
          this.turnKey = this.pendingTurnStart.key;
          this.pendingTurnStart = undefined;
        } else {
          this.turnStart = l.offset;
          this.turnKey = lineKey;
          this.n = 0;
        }
      }
      if (e.body.t === 'turn.completed') emitModelIfChanged();
      this.n += 1;
      // A rewritten transcript read again: what was sent before is not sent again (across turns and checkpoints).
      const key = onceKey(e);
      if (key !== undefined) {
        if (this.replaying && this.sent.has(key)) continue;
        this.rememberSent(key);
      }
      this.out(e, { turnStart: this.turnStart, n: this.n, ...(this.turnKey ? { turnKey: this.turnKey } : {}) });
    }
    if (this.parser.turnStartPending && (!prevOpen || this.parser.turnId !== prevTurnId)) {
      this.turnStart = l.offset;
      this.turnKey = lineKey;
      this.n = 0;
      this.pendingTurnStart = { offset: l.offset, ...(lineKey ? { key: lineKey } : {}) };
    }
    emitModelIfChanged();
  }

  /**
   * Events no line gave (the live idle signal, the agent's exit, a `/clear`, herdr's state): a reopen
   * starts after everything read so far, so they are never counted against a turn's lines.
   */
  private signal(events: HarnessEvent[]): void {
    if (!events.length) return;
    // Between turns the restart point moves past what was read; within one it stays at the turn's start.
    if (!this.parser.turnOpen) {
      this.turnStart = this.tail?.offset ?? this.turnStart;
      this.turnKey = undefined;
      this.n = 0;
    }
    for (const e of events) this.out(this.input ? this.input.rewrite(e) : e, { turnStart: this.turnStart, n: this.n, ...(this.turnKey ? { turnKey: this.turnKey } : {}) });
  }

  // ---- reading ----

  private newParser(): TranscriptParser {
    const cwd = this.target?.cwd;
    if (this.o.kind === 'codex') return new CodexTranscriptParser({ fileKey: this.fileKey, ...(cwd ? { cwd } : {}) });
    if (this.o.kind === 'agy') return new AgyTranscriptParser({ fileKey: this.fileKey, ...(cwd ? { cwd } : {}) });
    return new ClaudeTranscriptParser({ fileKey: this.fileKey, ...(cwd ? { cwd } : {}) });
  }

  private openingOptions(turns?: number) {
    if (this.o.kind === 'codex') {
      return {
        opensTurn: codexOpensTurn,
        ...(turns !== undefined ? { turns, maxWindow: HISTORY_MAX_WINDOW } : {}),
      };
    }
    if (this.o.kind === 'agy') {
      return {
        opensTurn: agyOpensTurn,
        isPlan: agyIsPlan,
        planHint: AGY_PLAN_HINT,
        ...(turns !== undefined ? { turns, maxWindow: HISTORY_MAX_WINDOW } : {}),
      };
    }
    return {
      opensTurn: claudeOpensTurn,
      skipPrefixes: CLAUDE_SKIP_PREFIXES,
      isPlan: claudeIsPlan,
      planHint: CLAUDE_PLAN_HINT,
      ...(turns !== undefined ? { turns, maxWindow: HISTORY_MAX_WINDOW } : {}),
    };
  }

  private declarationNow(): ObserveDeclaration {
    const input = this.input !== undefined && this.inputPane() !== undefined;
    return declarationOf(this.target, input, input && this.cards !== undefined && this.takesCards());
  }

  private bound(): HarnessEvent {
    const observe = this.declarationNow();
    this.declaration = JSON.stringify(observe);
    return { ts: Date.now(), level: 'primary', audience: 'status', durability: 'durable', body: { t: 'session.bound', nativeId: this.native, observe } };
  }

  /** What the terminal agent runs, from its transcript (`placement.modelId`): `session.ready` when it changes. */
  private ready(model: string): HarnessEvent {
    return { ts: Date.now(), level: 'debug', audience: 'internal', durability: 'durable', body: { t: 'session.ready', nativeId: this.native, model } };
  }

  private open(): void {
    const c = this.o.cursor;
    if (c && c.nativeId === this.native && c.fileKey === this.fileKey) {
      // Reopen (§4.6): verify/relocate `turnStart` (handles in-place rewrites around checkpoints while down),
      // prime cross-turn state before it, and drop events at or below the cursor when exact.
      const skipPrefixes = this.o.kind === 'claude-code' ? CLAUDE_SKIP_PREFIXES : [];
      const resolved = resolveReopenStart(this.path, c.turnStart, c.turnKey, (v) => this.keyOf(v), skipPrefixes);
      if (resolved) {
        this.prime(resolved.start);
        this.reportedModel = this.parser.modelId;
        this.turnStart = resolved.start;
        this.turnKey = resolved.exact ? c.turnKey : undefined;
        this.n = 0;
        this.skipTo = resolved.exact ? { turnStart: resolved.start, n: c.n } : undefined;
        this.tail = this.newTail(resolved.start);
        return;
      }
      // Rewritten while down and the prior line is gone: start cleanly from the latest turn opening.
      let start = 0;
      try {
        start = findOpening(this.path, this.openingOptions()).start;
      } catch {}
      this.prime(start);
      this.reportedModel = this.parser.modelId;
      this.turnStart = start;
      this.turnKey = undefined;
      this.n = 0;
      this.tail = this.newTail(start);
      return;
    }
    // A first adoption (§15.2): history first page (up to 20 recent turns within 2 MiB, always ≥1) and latest plan.
    const first = findOpening(this.path, this.openingOptions(this.o.historyTurns ?? DEFAULT_HISTORY_TURNS));
    this.turnStart = first.start;
    this.n = 0;
    if (first.start > 0) this.prime(first.start);
    this.out(this.bound(), { turnStart: first.start, n: 0 });
    if (this.parser.modelId) {
      this.reportedModel = this.parser.modelId;
      this.out(this.ready(this.parser.modelId), { turnStart: first.start, n: 0 });
    }
    if (first.plan) for (const e of this.parser.plan(first.plan.value)) this.out(e, { turnStart: first.start, n: 0 });
    this.tail = this.newTail(first.start);
  }

  private newTail(start: number): JsonlTail {
    const log = (m: string) => this.o.log?.('debug', `observe ${this.native}: ${m}`);
    const opts =
      this.o.kind === 'codex'
        ? { keyOf: codexKey, log }
        : this.o.kind === 'agy'
          ? { keyOf: agyKey, verifyTail: true, log }
          : { skipPrefixes: CLAUDE_SKIP_PREFIXES, keyOf: claudeKey, log };
    return new JsonlTail(this.path, opts, start);
  }

  /** The cross-turn parser state (mode, model, whether turns end on `turn_duration`) from the lines before `to`, emitting nothing. */
  private prime(to: number): void {
    primeClaude(this.parser, this.path, to, this.o.kind === 'claude-code' ? CLAUDE_SKIP_PREFIXES : []);
  }

  private drain(): void {
    for (;;) {
      const r = this.tail!.poll();
      if (r.rewritten === 'lost') {
        // Read again with a fresh parser: ids are deterministic, and the cross-turn `sent` set suppresses
        // everything already emitted. Prefer relocating `this.turnKey` (or its agy step prefix) so a
        // mutated CHECKPOINT followed by a new turn is not skipped; else read the last 2 turns.
        if (this.o.kind === 'agy') this.o.log?.('debug', `observe ${this.native}: transcript rewritten in place; re-reading from checkpoint/turn`);
        else this.signal([notice('the transcript was rewritten; reading from the start of its last turn')]);
        this.replaying = true;
        const skipPrefixes = this.o.kind === 'claude-code' ? CLAUDE_SKIP_PREFIXES : [];
        let start: number | undefined =
          this.turnKey !== undefined ? resolveReopenStart(this.path, this.turnStart, this.turnKey, (v) => this.keyOf(v), skipPrefixes)?.start : undefined;
        if (start === undefined) {
          start = 0;
          try {
            start = findOpening(this.path, this.openingOptions(2)).start;
          } catch {}
        }
        this.parser = this.newParser();
        this.pendingTurnStart = undefined;
        this.prime(start);
        this.reportedModel = this.parser.modelId;
        this.tail!.reset(start);
        continue;
      }
      for (const l of r.lines) this.line(l);
      if (!r.lines.length) {
        this.replaying = false;
        return;
      }
    }
  }

  private rewatch(): void {
    this.watcher?.close();
    try {
      this.watcher = watch(this.path, { persistent: false }, () => this.wake?.());
    } catch {
      this.watcher = undefined;
    }
  }

  private async run(): Promise<void> {
    this.open();
    // Deliveries an earlier process journaled without a result: their receipts are looked for in what is read again (§5.4).
    if (this.input && this.o.input?.resume?.length) this.input.resume(this.o.input.resume);
    // A reopen's replay reads every line there is at once: past it, nothing is dropped any more.
    this.drain();
    this.skipTo = undefined;
    // A reopen whose cursor did not carry this model (e.g. from an older executor before `session.ready` was emitted):
    // report the model the transcript says now, once, without disturbing line cursors.
    if (this.parser.modelId !== undefined && this.parser.modelId !== this.emittedModel) {
      this.reportedModel = this.parser.modelId;
      this.signal([this.ready(this.parser.modelId)]);
    }
    this.rewatch();
    // A reopen without its terminal agent looks for it at once.
    let lastScan = this.target ? Date.now() : 0;
    while (!this.closing && !this.done) {
      this.drain();
      this.unblockIfTurnEnded();
      const pid = this.target?.pid ?? this.awaiting?.pid;
      const dead = pid === undefined || !this.o.alive(pid);
      if (dead || Date.now() - lastScan >= this.o.pace.scanMs) {
        lastScan = Date.now();
        const now = await this.look(dead);
        if (this.closing || this.done) break;
        if (now === 'wait') {
          await this.pause();
          continue;
        }
        if (now === 'gone') {
          // The terminal agent exited (§3.4): what it wrote is read first; only a turn still open then ends ambiguous.
          this.drain();
          this.resolveBlocked();
          this.cards?.drop();
          this.signal(this.parser.end('process_exited'));
          this.input?.exited(whereLine(this.target?.entry.where));
          break;
        }
        if (now.path && now.entry.nativeId && now.entry.nativeId !== this.native) {
          // `/clear` (or a resume) in the same process: another conversation, read from its start; the host writes `continuity`.
          this.drain();
          this.resolveBlocked();
          this.cards?.drop();
          this.signal(this.parser.end('conversation_cleared'));
          this.native = now.entry.nativeId;
          this.path = now.path;
          this.target = now;
          this.fileKey = fileKeyOf(this.native, this.path);
          this.parser = this.newParser();
          this.pendingTurnStart = undefined;
          this.reportedModel = undefined;
          this.emittedModel = undefined;
          this.turnStart = 0;
          this.n = 0;
          this.out(this.bound(), { turnStart: 0, n: 0 });
          this.tail = this.newTail(0);
          this.awaiting = undefined;
          this.o.observer.adopted.add(this.native);
          this.rewatch();
          continue;
        }
        this.target = now;
        this.awaiting = undefined;
        // A pane move, or herdr answering again: the declaration changed.
        if (JSON.stringify(this.declarationNow()) !== this.declaration) this.signal([this.bound()]);
        if (now.entry.state === 'idle') {
          this.signal(this.parser.idle());
          this.input?.idle();
        }
        this.herdrState(now);
      }
      if (this.input) await this.input.poll();
      // Menus as cards (increment 5): read while herdr says it is blocked, while a card is open, or
      // for agy / Codex while a turn is open (some prompts may appear without flipping herdr to `blocked`).
      if (this.cards) {
        const herdrBlocked = this.target?.herdr?.detected === true && this.target.herdr.status === 'blocked';
        const watch = herdrBlocked || ((this.o.kind === 'agy' || this.o.kind === 'codex') && this.target?.herdr?.detected === true && (this.parser.turnOpen || this.input?.busy === true || this.blocked !== undefined));
        await this.cards.poll(watch);
        if (this.target && (this.o.kind === 'agy' || this.o.kind === 'codex') && (this.cards.hasUnrecognizedDialog || this.cards.feedbackVisible || this.blocked !== undefined)) this.herdrState(this.target);
      }
      await this.pause();
    }
    if (!this.closing) this.finish();
  }

  private async pause(): Promise<void> {
    await new Promise<void>((done) => {
      const timer = setTimeout(done, this.parser.turnOpen || this.input?.busy ? this.o.pace.runningMs : this.o.pace.idleMs);
      this.wake = () => (clearTimeout(timer), done());
    });
    this.wake = undefined;
  }

  /**
   * The terminal agent in the observer's list now: by its process (`owner`), or, for a reopen from a
   * cursor without one, by its conversation. `wait`: its process lives but is not listed and bound
   * now (a reopen), or the scan failed and it is not in the last list; `gone`: it exited.
   */
  private async look(dead: boolean): Promise<ObservedLocal | 'wait' | 'gone'> {
    if (dead && (this.target || this.awaiting)) return 'gone';
    const list = await this.o.observer.snapshot(this.o.pace.scanMs);
    const owner = this.target?.owner ?? this.awaiting?.owner;
    const now = owner !== undefined ? list.find((l) => l.owner === owner) : list.find((l) => l.entry.bound && l.entry.nativeId === this.native && l.path !== undefined);
    if (!now) {
      if (this.o.observer.failed) return 'wait';
      // Never declare a process exited while the exact `pid:startSec` owner is still in the latest `ps`
      // snapshot and alive (handles transient discovery/herdr/subagent unlisting while staying immune to PID reuse).
      const pid = this.target?.pid ?? this.awaiting?.pid;
      if (owner !== undefined && pid !== undefined && this.o.observer.ownerAlive(owner) && this.o.alive(pid)) return 'wait';
      return 'gone';
    }
    if (!this.target && !(now.entry.bound && now.path && now.entry.nativeId)) return 'wait';
    return now;
  }

  // ---- herdr's state: a choiceless request while it says `blocked` (§6) ----

  private herdrState(now: ObservedLocal): void {
    // Non-request feedback lines (e.g. agy's CLI experience survey) are never surfaced, even if herdr reports blocked.
    if (this.cards?.feedbackVisible) {
      this.blockedDone = undefined;
      this.blockedSince = undefined;
      return this.resolveBlocked();
    }
    const blocked = (now.herdr?.detected === true && now.herdr.status === 'blocked') || ((this.o.kind === 'agy' || this.o.kind === 'codex') && this.cards?.hasUnrecognizedDialog === true);
    if (!blocked) {
      this.blockedDone = undefined;
      this.blockedSince = undefined;
      return this.resolveBlocked();
    }
    this.blockedSince ??= Date.now();
    // A card shows what it waits for (increment 5): no choiceless request beside it, nor one a card would replace at once.
    if (this.blocked || this.cards?.busy) return;
    if (this.cards && this.takesCards() && Date.now() - this.blockedSince < this.cards.graceMs) return;
    const turnId = this.parser.turnId;
    const turnKey = turnId ?? `idle:${this.tail?.offset ?? 0}`;
    // herdr's state_change_seq names the blocked period across an executor restart (the same id: the
    // lane keeps one request); a herdr without it, this process's count (a restart may reuse an id).
    const seq = now.herdr?.stateSeq;
    let period: string;
    if (seq !== undefined) period = `s${seq}`;
    else {
      const k = (this.blockedCount.get(turnKey) ?? 0) + 1;
      this.blockedCount.set(turnKey, k);
      period = String(k);
    }
    const base = `b:${this.fileKey}:${turnKey}:${period}`;
    // The period a card already replaced: no card now (answered, refused, or a screen no card reads), so it opens again, under a new id.
    const requestId = this.blockedDone?.base === base ? `${base}:${++this.blockedDone.n}` : base;
    this.blockedBase = base;
    this.blocked = { requestId, turnId };
    const where = whereLine(now.entry.where);
    const screenText = this.cards?.unrecognizedText;
    const text = screenText ? `${screenText}\n\nWaiting for an answer in its terminal (${where}).` : `Waiting for an answer in its terminal (${where}).`;
    this.signal([
      {
        ts: Date.now(),
        ...(turnId ? { turnId } : {}),
        level: 'primary',
        audience: 'status',
        durability: 'durable',
        body: {
          t: 'request.opened',
          requestId,
          kind: 'question',
          title: `${this.o.kind === 'codex' ? 'Codex' : this.o.kind === 'agy' ? 'Antigravity' : 'Claude Code'} is waiting for an answer in its terminal`,
          risk: {},
          questions: [{ id: 'blocked', text }],
          allowedDecisions: [],
          allowAlways: false,
          defaultDeny: false,
        },
      } as HarnessEvent,
    ]);
  }

  private resolveBlocked(): void {
    const b = this.blocked;
    if (!b) return;
    this.blocked = undefined;
    this.signal([
      {
        ts: Date.now(),
        ...(b.turnId ? { turnId: b.turnId } : {}),
        level: 'detail',
        audience: 'status',
        durability: 'durable',
        body: { t: 'request.resolved', requestId: b.requestId, decision: null, by: { kind: 'harness', where: 'terminal' } },
      } as HarnessEvent,
    ]);
  }

  /** The turn a choiceless request was opened in ended: it is answered (in the terminal). */
  private unblockIfTurnEnded(): void {
    if (this.blocked?.turnId !== undefined && this.blocked.turnId !== this.parser.turnId) this.resolveBlocked();
  }
}

const notice = (message: string): HarnessEvent => ({ ts: Date.now(), level: 'primary', audience: 'status', durability: 'durable', body: { t: 'notice', code: 'other', message } });
