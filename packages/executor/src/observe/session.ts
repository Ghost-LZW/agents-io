import { closeSync, openSync, readSync, watch, type FSWatcher } from 'node:fs';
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
import { PaneInput, type InputPace, type InputState, type InputStep } from './input.js';
import type { Observer } from './observer.js';
import { herdrPane, type InputPane } from './pane.js';
import { CLAUDE_PLAN_HINT, ClaudeTranscriptParser, claudeIsPlan, claudeOpensTurn, onceKey } from './parse-claude.js';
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
 */

/** The transcript cursor an observe session's event carries (`native.obs`). */
export interface ObsCursor {
  nativeId: string;
  fileKey: string;
  turnStart: number;
  n: number;
  /** The terminal agent's process (`pid:<pid>:<start>`): a reopen waits for it while it lives. */
  owner?: string;
  /** The choiceless request open then (herdr's `blocked`): a reopen resolves it once herdr says otherwise. */
  blocked?: { requestId: string; turnId?: string };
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
}

export const isInputOption = (v: unknown): v is InputOption => !!v && typeof v === 'object' && typeof (v as InputOption).step === 'function';

export const isObsCursor = (v: unknown): v is ObsCursor => {
  const c = v as ObsCursor | null;
  if (!c || typeof c !== 'object' || typeof c.nativeId !== 'string' || typeof c.fileKey !== 'string' || !Number.isSafeInteger(c.turnStart) || !Number.isSafeInteger(c.n)) return false;
  if (c.owner !== undefined && typeof c.owner !== 'string') return false;
  const b = c.blocked;
  return b === undefined || (!!b && typeof b === 'object' && typeof b.requestId === 'string' && (b.turnId === undefined || typeof b.turnId === 'string'));
};

/** The pid of an owner key `pid:<pid>:<start>`. */
const pidOf = (owner: string | undefined): number | undefined => {
  const m = owner ? /^pid:(\d+):\d+$/.exec(owner) : null;
  return m ? Number(m[1]) : undefined;
};

/** Observe instances can do nothing to the terminal agent yet (increments 1-3). */
export const OBSERVE_CAPS: HarnessCaps = {
  steer: 'none',
  interrupt: false,
  approvals: false,
  questions: false,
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
  /** The instance name (`observe-claude`). */
  name: string;
  observer: Observer;
  log?: (level: 'debug' | 'info' | 'warn' | 'error', msg: string) => void;
  pace?: Partial<ObservePace>;
  /** Tests: whether a pid is still there (default: signal 0). */
  alive?: (pid: number) => boolean;
  /** Typed input into herdr panes (`observe.input: "pane"`): the executor's herdr client. Absent: read only. */
  herdr?: PaneHerdr;
  inputPace?: Partial<InputPace>;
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
    const live = (await this.o.observer.snapshot(1000)).find((l) => l.entry.bound && l.entry.nativeId === id && l.path !== undefined);
    let s: ObserveSession;
    if (live) {
      s = new ObserveSession({ ...this.sessionOptions(), target: live, nativeId: id, path: live.path!, ...(cursor ? { cursor } : {}), ...(input ? { input } : {}) });
    } else {
      // A reopen: its terminal agent is not listed and bound now. While its process lives the session
      // waits for it; gone while the executor was down, what it wrote is still read, then the session ends.
      const path = cursor ? this.o.observer.discovery.findTranscript(cursor.nativeId) : undefined;
      if (!cursor || !path) throw coded('observe_gone', `no terminal agent holds conversation ${id} on this machine now (it exited, or it is not bound: aio exec observe)`);
      s = new ObserveSession({ ...this.sessionOptions(), nativeId: cursor.nativeId, path, cursor, ...(input ? { input } : {}) });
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

  private sessionOptions() {
    return {
      observer: this.o.observer,
      pace: { runningMs: 250, idleMs: 1000, scanMs: 4000, ...this.o.pace },
      alive: this.o.alive ?? alive,
      ...(this.o.log ? { log: this.o.log } : {}),
      ...(this.o.herdr ? { herdr: this.o.herdr } : {}),
      ...(this.o.inputPace ? { inputPace: this.o.inputPace } : {}),
    };
  }
}

interface SessionOptions {
  observer: Observer;
  pace: ObservePace;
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
}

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
 * typed input goes into that pane (increment 4), else read only.
 */
export function declarationOf(target: ObservedLocal | undefined, input = false): ObserveDeclaration {
  const w = target?.entry.where;
  const where = whereLine(w);
  const pane = w?.mux === 'herdr' && w.pane ? { mux: 'herdr', ...(w.server ? { server: w.server } : {}), id: w.pane } : undefined;
  return {
    input: input ? 'pane' : 'none',
    answers: 'none',
    interrupt: 'none',
    fidelity: 'transcript',
    where,
    ...(pane ? { pane } : {}),
    note: input ? `messages are typed into ${where} as you` : `read only: ${where === 'its terminal' ? 'a terminal' : where}; type in its terminal`,
  };
}

const PRIME_WINDOW = 1024 * 1024;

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
  private parser: ClaudeTranscriptParser;
  private tail: JsonlTail | undefined;
  private target: ObservedLocal | undefined;
  private declaration: string = '';
  /** The cursor of the next event: the restart point and how many events came since it. */
  private turnStart = 0;
  private n = 0;
  /** A reopen drops every event at or below this cursor. */
  private skipTo: { turnStart: number; n: number } | undefined;
  /** herdr said `blocked`: the choiceless request open for it, and how many blocked periods this turn had (without herdr's seq). */
  private blocked: { requestId: string; turnId?: string } | undefined;
  private blockedCount = new Map<string, number>();
  /** A reopen without its terminal agent listed and bound: the process it waits for. */
  private awaiting: { owner: string; pid: number } | undefined;
  /** What was sent of the current turn (`onceKey`), and whether a rewritten transcript is being read again. */
  private sent = new Set<string>();
  private sentTurn: string | undefined;
  private replaying = false;
  /** Typed input (increment 4), when this executor types into herdr panes. */
  private readonly input: PaneInput | undefined;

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
      const pid = pidOf(c.owner);
      if (!o.target && c.owner && pid !== undefined) this.awaiting = { owner: c.owner, pid };
    }
    // With the journal port there is input state even where nothing is typed (herdr off, `observe.input: "none"`): a
    // delivery an earlier process journaled is still looked for in the transcript and ends (never typed again).
    const port = o.input;
    if (port)
      this.input = new PaneInput({
        pane: () => this.inputPane(),
        step: (s) => port.step(s),
        emit: (events) => this.signal(events),
        nativeId: () => this.native,
        ...(o.log ? { log: (level, msg) => o.log!(level, `observe ${this.native}: ${msg}`) } : {}),
        ...(o.inputPace ? { pace: o.inputPace } : {}),
      });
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

  /** Nothing is ever sent to the terminal agent (OV-3): its turn ends by its own events. */
  async interrupt(_turnId: string): Promise<void> {}

  /** A choiceless request has nothing to answer with; no key is sent (OV-3). */
  async respond(_requestId: string, _decision: Decision): Promise<void> {}

  async close(_reason: string): Promise<void> {
    this.closing = true;
    this.input?.close();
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

  /** An event with the cursor it came from (§4.6); one at or below a reopen's cursor is dropped. */
  private out(e: HarnessEvent, cursor: { turnStart: number; n: number }): void {
    if (this.skipTo) {
      if (cursor.turnStart === this.skipTo.turnStart && cursor.n <= this.skipTo.n) return;
      this.skipTo = undefined;
    }
    const owner = this.target?.owner ?? this.awaiting?.owner;
    const prior = e.native as Record<string, unknown> | undefined;
    const obs: ObsCursor = {
      nativeId: this.native,
      fileKey: this.fileKey,
      turnStart: cursor.turnStart,
      n: cursor.n,
      ...(owner ? { owner } : {}),
      ...(this.blocked ? { blocked: { requestId: this.blocked.requestId, ...(this.blocked.turnId ? { turnId: this.blocked.turnId } : {}) } } : {}),
    };
    this.push({ ...e, native: { ...(prior && typeof prior === 'object' ? prior : {}), obs } });
  }

  /** Events of one transcript line: the cursor restarts at a line read between turns and at the line that opens a turn. */
  private line(l: TailLine): void {
    if (!this.parser.turnOpen) {
      this.turnStart = l.offset;
      this.n = 0;
    }
    const parsed = this.parser.line(l.value);
    // The receipt of typed input (§5.3 step 6): a native turn that is a host turn carries its id.
    for (const e of this.input ? this.input.lineEvents(l.value, l.offset, parsed) : parsed) {
      if (e.body.t === 'turn.started') {
        this.turnStart = l.offset;
        this.n = 0;
        if (e.body.turnId !== this.sentTurn) {
          this.sent.clear();
          this.sentTurn = e.body.turnId;
        }
      }
      this.n += 1;
      // A rewritten transcript read again: what was sent of this turn is not sent again; the first new event ends the replay.
      const key = onceKey(e);
      if (key !== undefined) {
        if (this.replaying && this.sent.has(key)) continue;
        this.replaying = false;
        this.sent.add(key);
      }
      this.out(e, { turnStart: this.turnStart, n: this.n });
    }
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
      this.n = 0;
    }
    for (const e of events) this.out(this.input ? this.input.rewrite(e) : e, { turnStart: this.turnStart, n: this.n });
  }

  // ---- reading ----

  private newParser(): ClaudeTranscriptParser {
    const cwd = this.target?.cwd;
    return new ClaudeTranscriptParser({ fileKey: this.fileKey, ...(cwd ? { cwd } : {}) });
  }

  private declarationNow(): ObserveDeclaration {
    return declarationOf(this.target, this.input !== undefined && this.inputPane() !== undefined);
  }

  private bound(): HarnessEvent {
    const observe = this.declarationNow();
    this.declaration = JSON.stringify(observe);
    return { ts: Date.now(), level: 'primary', audience: 'status', durability: 'durable', body: { t: 'session.bound', nativeId: this.native, observe } };
  }

  private open(): void {
    const c = this.o.cursor;
    if (c && c.nativeId === this.native && c.fileKey === this.fileKey) {
      // Reopen (§4.6): from the restart point, with the mode and model the lines before it set; events up to the cursor are not sent again.
      this.prime(c.turnStart);
      this.turnStart = c.turnStart;
      this.n = 0;
      this.skipTo = { turnStart: c.turnStart, n: c.n };
      this.tail = this.newTail(c.turnStart);
      return;
    }
    // A first adoption (§4.2): the last turn and the latest plan.
    const first = findOpening(this.path, { opensTurn: claudeOpensTurn, skipPrefixes: CLAUDE_SKIP_PREFIXES, isPlan: claudeIsPlan, planHint: CLAUDE_PLAN_HINT });
    this.turnStart = first.start;
    this.n = 0;
    if (first.start > 0) this.prime(first.start);
    this.out(this.bound(), { turnStart: first.start, n: 0 });
    if (first.plan) for (const e of this.parser.plan(first.plan.value)) this.out(e, { turnStart: first.start, n: 0 });
    this.tail = this.newTail(first.start);
  }

  private newTail(start: number): JsonlTail {
    return new JsonlTail(this.path, { skipPrefixes: CLAUDE_SKIP_PREFIXES, keyOf: claudeKey, log: (m) => this.o.log?.('debug', `observe ${this.native}: ${m}`) }, start);
  }

  /** The cross-turn parser state (mode, model, whether turns end on `turn_duration`) from the lines before `to`, emitting nothing. */
  private prime(to: number): void {
    if (to <= 0) return;
    const from = Math.max(0, to - PRIME_WINDOW);
    const fd = openSync(this.path, 'r');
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
      if (!raw || CLAUDE_SKIP_PREFIXES.some((p) => raw.startsWith(p))) continue;
      try {
        this.parser.prime(JSON.parse(raw));
      } catch {
        // not a whole line
      }
    }
  }

  private drain(): void {
    for (;;) {
      const r = this.tail!.poll();
      if (r.rewritten === 'lost') {
        // Read the last turn again with a fresh parser: its ids are the same, and what was sent of it is not sent again.
        this.signal([notice('the transcript was rewritten; reading from the start of its last turn')]);
        this.replaying = true;
        let start = 0;
        try {
          start = findOpening(this.path, { opensTurn: claudeOpensTurn, skipPrefixes: CLAUDE_SKIP_PREFIXES }).start;
        } catch {}
        this.parser = this.newParser();
        this.prime(start);
        this.tail!.reset(start);
        continue;
      }
      for (const l of r.lines) this.line(l);
      if (!r.lines.length) return;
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
          this.signal(this.parser.end('process_exited'));
          this.input?.exited(whereLine(this.target?.entry.where));
          break;
        }
        if (now.path && now.entry.nativeId && now.entry.nativeId !== this.native) {
          // `/clear` (or a resume) in the same process: another conversation, read from its start; the host writes `continuity`.
          this.drain();
          this.resolveBlocked();
          this.signal(this.parser.end('conversation_cleared'));
          this.native = now.entry.nativeId;
          this.path = now.path;
          this.target = now;
          this.fileKey = fileKeyOf(this.native, this.path);
          this.parser = this.newParser();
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
    if (!now) return this.o.observer.failed ? 'wait' : 'gone';
    if (!this.target && !(now.entry.bound && now.path && now.entry.nativeId)) return 'wait';
    return now;
  }

  // ---- herdr's state: a choiceless request while it says `blocked` (§6) ----

  private herdrState(now: ObservedLocal): void {
    const blocked = now.herdr?.detected === true && now.herdr.status === 'blocked';
    if (!blocked) return this.resolveBlocked();
    if (this.blocked) return;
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
    const requestId = `b:${this.fileKey}:${turnKey}:${period}`;
    this.blocked = { requestId, turnId };
    const where = whereLine(now.entry.where);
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
          title: 'Claude Code is waiting for an answer in its terminal',
          risk: {},
          questions: [{ id: 'blocked', text: `Waiting for an answer in its terminal (${where}).` }],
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
        body: { t: 'request.resolved', requestId: b.requestId, decision: null, by: { kind: 'harness' } },
      } as HarnessEvent,
    ]);
  }

  /** The turn a choiceless request was opened in ended: it is answered (in the terminal). */
  private unblockIfTurnEnded(): void {
    if (this.blocked?.turnId !== undefined && this.blocked.turnId !== this.parser.turnId) this.resolveBlocked();
  }
}

const notice = (message: string): HarnessEvent => ({ ts: Date.now(), level: 'primary', audience: 'status', durability: 'durable', body: { t: 'notice', code: 'other', message } });
