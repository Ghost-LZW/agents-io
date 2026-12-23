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
import { renderInputs, RpcClosedError } from '@agents-io/harness-codex';
import { appCommand, type AppTarget } from '../codex-app.js';
import type { PaneHerdr } from '../pane/herdr.js';
import { declaredPaneCaps, paneDriverForScreen, type PaneTerminalCaps } from '../pane/drivers.js';
import { fileKeyOf, isDesktopOwner, ownersMatch, type ClaudeOrigin, type ObservedLocal } from './discover.js';
import type { ObservedKind } from './bind.js';
import type { QuestionCursor } from './codex-questions.js';
import { PaneCards, withdrawQuestion, type CardsPace, type OpenCard } from './cards.js';
import { nativeInputLine, NativeParser } from './parse-native.js';
import { nativeKey, NativeTail, type NativePosition } from './native-tail.js';
import type { NativeRecord } from './native-records.js';
import { databasePath } from './native-history.js';
import { nativeKind, sqlStore } from './native-kind.js';
import { TYPES_WHILE_WORKING } from './screen.js';
import { attachDirOf, attachmentStager, ensureAttachDir, PaneInput, STAGED_KINDS, type AttachmentStore, type InputPace, type InputRes, type InputState, type InputStep, type StageAttachmentFn } from './input.js';
import type { Observer } from './observer.js';
import { herdrPane, type InputPane, type PaneKey } from './pane.js';
import { ScreenWatch } from './watch.js';
import type { PutBlob } from './prompt-images.js';
import { ConversationCheck, endConversation, type ConversationLook } from './conversation.js';
import { AGY_PLAN_HINT, AgyTranscriptParser, agyInputLine, agyIsPlan, agyKey, agyOpensTurn } from './parse-agy.js';
import { CLAUDE_PLAN_HINT, ClaudeTranscriptParser, claudeContinuedIn, claudeInputLine, claudeIsPlan, claudeOpensTurn, onceKey } from './parse-claude.js';
import { CodexTranscriptParser, codexInputLine, codexKey, codexOpensTurn } from './parse-codex.js';
import { CLAUDE_SKIP_PREFIXES, claudeKey, findOpening, JsonlTail, scanContinuationFile, type TailLine } from './tail.js';
import { SubagentWatch } from './subagents.js';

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
 * choiceless request open then. A reopen whose terminal agent is not listed or transiently lacks
 * binding evidence right now (a scan that failed, herdr did not answer, a registry file being
 * rewritten, or `starting:`) waits while that process lives. A proved conversation switch or
 * confirmed unbind (including a `/clear` across a restart) drains the old transcript and ends the
 * old session cleanly with `conversation_cleared` (keeping its history and never following the new
 * conversation in the old session); process exit ends this harness session with `process_exited`,
 * and the binding stays startable again (decision 68: the executor makes it a pane binding of the
 * same kind, whose next message resumes the conversation in a new herdr tab, as for a pane session
 * whose terminal UI exited). The cursor also carries where the agent ran (`cwd`, its herdr `pane`),
 * which that start again needs once the process is gone.
 *
 * The session's `session.bound` carries its `observe` declaration (where, the herdr pane, read only)
 * and is sent again when it changes (a pane move). In a herdr pane, herdr's `blocked` opens a
 * choiceless request ("answer in the terminal", §6) and its end resolves it. The terminal agent's
 * exit drains the transcript, ends a still open turn `ambiguous process_exited`, and ends this
 * harness session; the session itself is startable again (above).
 *
 * Typed input (increment 4, §5.3): in a herdr pane herdr answered for, with `observe.input: "pane"`,
 * the declaration says `input: "pane"` and `startTurn` types the host's input into the pane under the
 * exact-box rule (`input.ts`): the native turn its receipt finds is the host's turn. Elsewhere read
 * only, as before. A changed model, effort or plan mode of the host's run goes first as the terminal
 * UI's own slash command (`PaneInput.applyRun`, as for a pane session; the run it was opened with is
 * taken as it is). Nothing else is ever typed (OV-3, OV-4): no key but the paste and its Enter.
 * Attachments go the way they go for a pane-hosted session (one input path): staged into the
 * binding's `<sessionFiles>/attachments/<bid>/` and typed as `[Attached image (mime): path]`; that
 * directory is removed when the terminal agent exits. A refusal is final (`input_unavailable`) only
 * for a fact: the session ended, the agent left this conversation, or it is not in a pane this
 * executor types into. What can pass (the scan failed, herdr did not answer, the agent could not be
 * verified just now, or it exited just now and its binding is about to start again) is
 * `agent_blocked`, retryable, with the readiness watch armed.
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
  claudePin?: (ClaudeOrigin & { harness: string; launcher: string; viaProvider?: true }) | null;
  nativeId: string;
  fileKey: string;
  turnStart: number;
  n: number;
  /** Key of the transcript line at `turnStart` (guards reopen across in-place rewrites/checkpoints). */
  turnKey?: string;
  /** Last materialized native row and in-flight task ids (digests only). */
  position?: NativePosition;
  /** The terminal process (`pid:<pid>:<start>`) or the desktop's home and conversation key. */
  owner?: string;
  /** The choiceless request open then (herdr's `blocked`): a reopen resolves it once herdr says otherwise. */
  blocked?: { requestId: string; turnId?: string };
  /** The menu card open then (increment 5): a reopen keeps it while the same menu shows, else resolves it. */
  card?: OpenCard;
  /** Codex async cards, including resolution state needed to replay transcript event counts. */
  questions?: QuestionCursor[];
  /** The model last reported via `session.ready`: a reopen whose transcript has another (or an older cursor without one) reports it once. */
  model?: string;
  /** The directory the terminal agent runs in (absolute): where its conversation starts again after it exits (decision 68). */
  cwd?: string;
  /** Its herdr pane, when herdr answered for it: the pane a start again after its exit names and checks first. */
  pane?: { server: string; id: string; terminal?: string };
}

/** The executor-internal open option a reopen passes (the host cannot send `options`). */
export const OBSERVE_CURSOR_OPTION = 'observeCursor';
/** Executor-internal reopen flag passed ONLY by HostRuntime.reopenObserved() / rebuild() for restart drain/wait. */
export const OBSERVE_REOPEN_OPTION = 'observeReopen';

/**
 * The executor-internal open option for typed input (observe-only §5.3, §5.4): how a step is
 * journaled (fsynced, before its bytes) and, on a reopen, the deliveries the journal holds.
 */
export const INPUT_OPTION = 'paneInput';

export interface InputOption {
  step(s: InputStep | InputRes): void;
  resume?: InputState[];
  /** A card's or a stop's key (increment 5), journaled (fsync) under its command's cid before it is pressed. Absent: no key is pressed. */
  key?(cid: string, key: PaneKey): void;
  /** A command (`cid`) with a journaled key (a restart): never run again, its card not kept. */
  keyed?(cid: string): boolean;
  /** Original host turn, before a follow can replace the binding's open requests. */
  requestTurn?(requestId: string): string | undefined;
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
  if (c.position !== undefined && (!c.position || typeof c.position !== 'object' ||
      !Number.isSafeInteger(c.position.count) || c.position.count < 0 ||
      c.position.ts !== undefined && !Number.isSafeInteger(c.position.ts) ||
      c.position.offset !== undefined && (!Number.isSafeInteger(c.position.offset) || c.position.offset < 0) ||
      c.position.at !== undefined && typeof c.position.at !== 'string' ||
      c.position.trail !== undefined && (!Array.isArray(c.position.trail) || c.position.trail.some(k => typeof k !== 'string')) ||
      c.position.live !== undefined && (!Array.isArray(c.position.live) || c.position.live.some(k => typeof k !== 'string')))) return false;
  if (c.turnKey !== undefined && typeof c.turnKey !== 'string') return false;
  if (c.owner !== undefined && typeof c.owner !== 'string') return false;
  const pin = c.claudePin;
  if (pin != null && (typeof pin.home !== 'string' || !pin.home.startsWith('/') || typeof pin.harness !== 'string' || !pin.harness ||
      typeof pin.launcher !== 'string' || !/^[a-f0-9]{64}$/.test(pin.launcher) || (pin.settings !== undefined && !/^[a-f0-9]{64}$/.test(pin.settings)) ||
      (pin.viaProvider !== undefined && pin.viaProvider !== true))) return false;
  const b = c.blocked;
  if (b !== undefined && !(!!b && typeof b === 'object' && typeof b.requestId === 'string' && (b.turnId === undefined || typeof b.turnId === 'string'))) return false;
  if (c.questions !== undefined) {
    if (!Array.isArray(c.questions)) return false;
    const prefixes = [`m:${c.fileKey}:question:v2:`, `m:${c.nativeId}:question:v2:`];
    const fingerprints = new Set<string>();
    const requests = new Set<string>();
    for (const q of c.questions) {
      if (!q || typeof q.fp !== 'string' || !/^[a-f0-9]{64}$/.test(q.fp) || fingerprints.has(q.fp)) return false;
      if (typeof q.requestId !== 'string' || requests.has(q.requestId) || !['pending', 'screen', 'transcript'].includes(q.state)) return false;
      if (!prefixes.some(prefix => q.requestId.startsWith(prefix) && /^[a-f0-9]{16}$/.test(q.requestId.slice(prefix.length)))) return false;
      fingerprints.add(q.fp);
      requests.add(q.requestId);
    }
  }
  const k = c.card;
  if (c.model !== undefined && typeof c.model !== 'string') return false;
  if (c.cwd !== undefined && typeof c.cwd !== 'string') return false;
  const p = c.pane;
  if (p !== undefined && !(!!p && typeof p === 'object' && typeof p.server === 'string' && typeof p.id === 'string' && (p.terminal === undefined || typeof p.terminal === 'string'))) return false;
  return k === undefined || (!!k && typeof k === 'object' && typeof k.requestId === 'string' && typeof k.fp === 'string' && (k.turnId === undefined || typeof k.turnId === 'string'));
};

/** Retain completed entries for replay counts even when the terminal owner changed.
 * Withdraw pending controls before reading any new turn. Each withdrawal checkpoints the
 * remaining entries at the OLD position and owner, so an interrupted rebind can resume. */
export function restoreCodexQuestions(
  parser: CodexTranscriptParser, cursor: ObsCursor, sameFile: boolean, sameOwner: boolean,
  port: InputOption | undefined, push: (event: HarnessEvent) => void,
): void {
  let questions = cursor.questions;
  if (!questions?.length) return;
  if (!sameOwner || !sameFile) {
    for (const { state, requestId } of questions) {
      if (state !== 'pending') continue;
      questions = questions.filter(q => q.requestId !== requestId);
      push({
        ...withdrawQuestion(requestId, port?.requestTurn?.(requestId)),
        native: { obs: { ...cursor, questions } },
      });
    }
  }
  if (sameFile) parser.restoreQuestions(questions);
}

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
  /** The executor's session files directory: a binding's attachments are staged under `attachments/<bid>/` there. Absent: attachments are refused. */
  sessionFiles?: string;
  /**
   * `observe.promptImages`: `store` (default) puts an image a prompt carried into the host's blob store
   * (HX-13) where the host takes them; `reference` keeps it a reference only (`ItemSummary.media`).
   */
  promptImages?: 'store' | 'reference';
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

  /**
   * This harness for a host whose blob client stages attachments (`Instance.adapter(log, blobs)`):
   * its opens stage into the binding's attachments directory; one per store, sharing this harness's
   * sessions and lifecycle.
   */
  withAttachments(store: AttachmentStore): HarnessAdapter {
    let a = this.byStore.get(store);
    if (!a) {
      a = { id: this.id, probe: () => this.probe(), open: (args) => this.open(args, store), dispose: () => this.dispose() };
      this.byStore.set(store, a);
    }
    return a;
  }
  private readonly byStore = new WeakMap<AttachmentStore, HarnessAdapter>();

  async open(args: HarnessOpenArgs, store?: AttachmentStore): Promise<HarnessSession> {
    const id = args.resume;
    if (id === undefined) throw coded('observe_gone', 'adopting a terminal agent needs its conversation id (resume); see the observed list');
    const raw = args.options?.[OBSERVE_CURSOR_OPTION];
    const cursor = isObsCursor(raw) ? raw : undefined;
    const reopen = args.options?.[OBSERVE_REOPEN_OPTION] === true;
    const inputRaw = args.options?.[INPUT_OPTION];
    const input = isInputOption(inputRaw) ? inputRaw : undefined;
    const kind: ObservedKind = this.o.kind ?? (this.o.name === 'observe-codex' ? 'codex' : this.o.name === 'observe-agy' ? 'agy' : 'claude-code');
    const attachments = store && this.o.sessionFiles !== undefined ? { attachments: { store, dir: attachDirOf(this.o.sessionFiles, args.sessionKey) } } : {};
    const put = store?.put && this.o.promptImages !== 'reference' ? store.put.bind(store) : undefined;
    const extra = { ...attachments, ...(put ? { putBlob: put } : {}) };
    const live = (await this.o.observer.snapshot(1000)).find((l) => l.entry.kind === kind && l.entry.bound && l.entry.nativeId === id && l.path !== undefined);
    if (reopen && isDesktopOwner(cursor?.owner) && live?.owner !== cursor.owner)
      throw coded('observe_gone', 'Open the original conversation in Codex App on this Mac.');
    const pin = kind === 'claude-code' && cursor?.nativeId === id ? cursor.claudePin : undefined;
    if (reopen && pin === null && (!live || cursor?.owner !== live.owner)) throw coded('observe_gone', 'the original Claude launch was not proved');
    const pinnedPath = pin ? this.o.observer.discovery.pinnedClaudeTranscript(pin.home, id, cursor?.cwd) : undefined;
    if (pin && (!pinnedPath || (live && (live.claudeOrigin?.home !== pin.home || live.claudeOrigin.settings !== pin.settings || live.path !== pinnedPath)))) {
      throw coded('observe_gone', `cannot verify the original Claude home and profile; run claude --resume ${id} manually with the original profile`);
    }
    let s: ObserveSession;
    if (live) {
      s = new ObserveSession({ ...this.sessionOptions(kind), target: live, nativeId: id, path: live.path!, ...(cursor ? { cursor } : {}), ...(reopen ? { reopen: true } : {}), ...(input ? { input } : {}), ...extra, run: args.run });
    } else {
      // A reopen: its terminal agent is not listed and bound now. If discovery itself failed, ask the
      // caller to retry on the next scan instead of ending the session; otherwise drain what it wrote
      // while awaiting its process (or looking up by native id when no cursor was recorded).
      const nativeId = cursor?.nativeId ?? id;
      const path = reopen ? pinnedPath ?? this.o.observer.discovery.findTranscript(nativeId, kind) : undefined;
      if (reopen && this.o.observer.failed && (!cursor?.owner || !path)) {
        throw coded('observe_unavailable', 'could not verify terminal agents right now (scan failed)');
      }
      if (!reopen || !path) throw coded('observe_gone', `no terminal agent holds conversation ${id} on this machine now (it exited, or it is not bound: aio exec observe)`);
      s = new ObserveSession({ ...this.sessionOptions(kind), nativeId, path, ...(cursor ? { cursor } : {}), reopen: true, ...(input ? { input } : {}), ...extra, run: args.run });
    }
    this.sessions.add(s);
    this.o.observer.adopted.add(id);
    s.ended.then(() => {
      this.sessions.delete(s);
      const cur = s.nativeId();
      for (const candidate of new Set([id, ...(cur ? [cur] : [])])) {
        if (![...this.sessions].some((x) => x.nativeId() === candidate)) this.o.observer.adopted.delete(candidate);
      }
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
  reopen?: boolean;
  herdr?: PaneHerdr;
  input?: InputOption;
  inputPace?: Partial<InputPace>;
  cardsPace?: Partial<CardsPace>;
  /** Where this binding's attachments are staged (created at first use), and by what. Absent: attachments are refused. */
  attachments?: { store: AttachmentStore; dir: string };
  /** The session's run when the host opened it: what its terminal runs is taken as it is, a change from it is typed (`PaneInput.followed`). */
  run?: Pick<RunSpec, 'model' | 'effort'>;
  /** Puts an image a prompt carried into the host's blob store (HX-13): the parsers name it by ref. Absent: references only. */
  putBlob?: PutBlob;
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
  const place = [w.workspaceLabel, w.tabLabel].filter(Boolean).join(' › ');
  const muxBase = w.mux === 'none' ? '' : [w.mux, w.server, w.pane].filter(Boolean).join(' ');
  const mux = muxBase && place ? `${muxBase} (${place})` : muxBase;
  return [mux, w.terminal ?? ''].filter(Boolean).join(' · ') || 'its terminal';
}

/**
 * The session's declaration (§2.5, §5.1): the herdr pane for a display's join; `input: "pane"` where
 * typed input goes into that pane (increment 4), and then, where the host takes them (`cards`),
 * `answers: "screen"` and `interrupt: "keys"` too (increment 5: its menus as cards, Escape as stop),
 * else read only.
 */
export function declarationOf(target: ObservedLocal | undefined, input = false, cards = false, attachments = false, typeAhead = false, paneCaps?: PaneTerminalCaps): ObserveDeclaration {
  const w = target?.entry.where;
  const where = whereLine(w);
  if (target?.codexApp) {
    const native = input && target.entry.input === 'native';
    return {
      input: native ? 'native' : 'none', answers: 'none', interrupt: native ? 'native' : 'none',
      client: 'codex-app', fidelity: 'transcript', where, attachments: native && attachments ? [...STAGED_KINDS] : [],
      note: native ? 'Messages go to this conversation. Answer requests in Codex App.' : 'Read only. Send messages in Codex App.',
    };
  }
  const pane = w?.mux === 'herdr' && w.pane ? { mux: 'herdr', ...(w.server ? { server: w.server } : {}), id: w.pane } : undefined;
  const meta = target?.entry;
  const declared = declaredPaneCaps(paneCaps, input);
  return {
    input: input ? 'pane' : 'none',
    answers: input && cards ? 'screen' : 'none',
    interrupt: input && cards ? 'keys' : 'none',
    fidelity: 'transcript',
    where,
    // What typed input stages (#214): none without typed input or without a store to stage from.
    attachments: input && attachments ? [...STAGED_KINDS] : [],
    // Its terminal takes a message while the agent works (IN-11): the lane types at once instead of holding it.
    ...(input && typeAhead ? { typeAhead: true } : {}),
    ...(pane ? { pane } : {}),
    ...(typeof meta?.parent === 'string' && meta.parent ? { parent: meta.parent } : {}),
    ...(meta?.sessionKind === 'subagent' ? { sessionKind: 'subagent' as const } : {}),
    // What its terminal takes from here (model, effort, plan, compact), as for a terminal agents-io started; read only, its efforts.
    ...(declared ? { paneCaps: declared } : {}),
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
export function resolveReopenStart(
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
  private tail: JsonlTail | NativeTail | undefined;
  private rowSkip: number | undefined;
  private target: ObservedLocal | undefined;
  /** When the list `target` (and herdr's status in it) was last looked up from began to be read. */
  private listedFrom: number | undefined;
  private declaration: string = '';
  /** The cursor of the next event: the restart point, its line key, and how many events came since it. */
  private turnStart = 0;
  private turnKey: string | undefined;
  private n = 0;
  /** Offset and key of a deferred turn start (Codex `task_started` before `UserMessage`) so `turnStart` stays anchored there. */
  private pendingTurnStart: { offset: number; key?: string } | undefined;
  /** A reopen drops every event at or below this cursor. */
  private skipTo: { turnStart: number; n: number } | undefined;
  /** How many blocked periods this turn had (without herdr's seq). */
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
  /** Key of the last transcript line processed, used to seek cleanly across Claude Code `continued-in` files. */
  private lastLineKey: string | undefined;
  /** Deferred Claude Code `continued-in` continuation while waiting for the new transcript file to materialize. */
  private pendingContinuation: { nextId: string; seekKey: string | undefined; lastSize: number; misses: number } | undefined;
  /** Typed input (increment 4), when this executor types into herdr panes. */
  private readonly input: PaneInput | undefined;
  private readonly stage: StageAttachmentFn | undefined;
  private awaitingReceipt = false;
  /** Menus as cards and stop (increment 5), where typed input goes. */
  private readonly cards: PaneCards | undefined;
  /** Shared screen-card polling and choiceless blocked-request state. */
  private readonly watch: ScreenWatch;
  /** Set when this session ended because the terminal switched to another proved conversation or left unbound. */
  private switchedTo: string | undefined;
  private unboundNote: string | undefined;
  private forceScan = false;
  /** Which conversation its terminal holds (`conversation.ts`). */
  private readonly conversation: ConversationCheck;
  private checkedWithoutOwner = false;
  /** The model last reported while reading lines (matches replay cursor `n` on reopen). */
  private reportedModel: string | undefined;
  /** The model last emitted past `skipTo` (or carried in the reopen cursor); persisted in `obs.model`. */
  private emittedModel: string | undefined;
  /** The session's subagents while they run (`item.progress`; a background run's end, observe/subagents.ts). */
  private readonly subagents: SubagentWatch;

  constructor(private readonly o: SessionOptions) {
    this.native = o.nativeId;
    this.path = o.path;
    this.target = o.target;
    this.conversation = new ConversationCheck(o.target !== undefined || o.cursor !== undefined || o.reopen === true);
    this.fileKey = fileKeyOf(this.native, this.path);
    this.parser = this.newParser();
    this.subagents = new SubagentWatch({
      kind: o.kind,
      transcript: () => this.path,
      find: (id, kind) => o.observer.discovery.findTranscript(id, kind),
      emit: (events) => this.signal(events),
    });
    this.ended = new Promise((r) => (this.endedResolve = r));
    this.events = { [Symbol.asyncIterator]: () => this.stream() };
    const c = o.cursor;
    if (c && c.nativeId === this.native) {
      if (c.fileKey === this.fileKey && c.model) this.emittedModel = c.model;
      const pid = pidOf(c.owner);
      if (!o.target && c.owner && pid !== undefined) this.awaiting = { owner: c.owner, pid };
    }
    // With the journal port there is input state even where nothing is typed (herdr off, `observe.input: "none"`): a
    // delivery an earlier process journaled is still looked for in the transcript and ends (never typed again).
    const interactiveKind: ObservedKind = o.kind;
    const port = o.input;
    // Attachments are staged as for a pane-hosted session (one input path): into this binding's directory.
    const stage = this.stage = attachmentStager(o.attachments?.store, () => (o.attachments ? ensureAttachDir(o.attachments.dir) : undefined));
    // Its model, effort and plan mode change as its terminal UI's own slash commands (one input path with a pane session).
    const controls = nativeKind(interactiveKind) ? undefined : paneDriverForScreen(interactiveKind).controlCommands;
    if (port)
      this.input = new PaneInput({
        kind: interactiveKind,
        ...(interactiveKind === 'opencode' || interactiveKind === 'gemini' ? { nativeTurn: () => this.target?.nativeSteer ? this.parser.turnId : undefined } : {}),
        turnOpen: () => this.parser.turnOpen,
        inputLine: nativeKind(interactiveKind) ? nativeInputLine : interactiveKind === 'agy' ? agyInputLine : interactiveKind === 'codex' ? codexInputLine : claudeInputLine,
        rolloutOffset: () => this.tail?.receiptOffset(),
        pane: () => this.inputPane(),
        step: (s) => port.step(s),
        emit: (events) => this.signal(events),
        nativeId: () => this.native,
        ...(stage ? { stageAttachment: stage } : {}),
        ...(o.log ? { log: (level, msg) => o.log!(level, `observe ${this.native}: ${msg}`) } : {}),
        ...(o.inputPace ? { pace: o.inputPace } : {}),
        ...(controls ? { controls } : {}),
        drain: () => {
          if (this.tail) this.drain();
        },
      });
    // A person's terminal runs what that person chose: taken as it is; a model or effort chosen from here after is typed, the first one too.
    this.input?.followed(o.run);
    if (port && (!nativeKind(interactiveKind) || interactiveKind === 'opencode' || interactiveKind === 'gemini'))
      this.cards = new PaneCards({
        form: () => (interactiveKind === 'opencode' || interactiveKind === 'gemini') && this.parser instanceof NativeParser ? this.parser.form : undefined,
        ...(port?.requestTurn ? { requestTurn: port.requestTurn } : {}),
        drainQuestions: () => this.drain(),
        canReoffer: () => {
          const cursor = this.o.cursor;
          const owner = this.target?.owner;
          return this.parser instanceof CodexTranscriptParser && !this.parser.restoringQuestions &&
            (!cursor?.questions?.some(q => q.state === 'pending') || (!!cursor.owner && !!owner && ownersMatch(cursor.owner, owner)));
        },
        questions: () => this.parser instanceof CodexTranscriptParser ? this.parser.asyncQueue : undefined,
        kind: interactiveKind,
        pane: () => (this.takesCards() ? this.inputPane() : undefined),
        key: port.key ? (cid, key) => port.key!(cid, key) : undefined,
        emit: (events) => this.signal(events),
        base: () => `m:${this.fileKey}`,
        turn: () => (this.parser.turnOpen ? this.parser.turnId : undefined),
        cwd: () => this.target?.entry.cwd,
        mark: () => this.parser.toolResults,
        ...(port.keyed ? { keyed: (cid: string) => port.keyed!(cid) } : {}),
        beforeOpen: () => this.watch.beforeOpen(),
        ...(o.log ? { log: (level, msg) => o.log!(level, `observe ${this.native}: ${msg}`) } : {}),
        ...(o.cardsPace ? { pace: o.cardsPace } : {}),
      });
    this.watch = new ScreenWatch({
      kind: interactiveKind,
      ...(this.cards ? { cards: this.cards } : {}),
      takesCards: () => this.takesCards(),
      hasPane: () => this.inputPane() !== undefined,
      turnId: () => this.parser.turnId,
      where: () => whereLine(this.target?.entry.where),
      mintBase: (turnId, herdrBlocked) => {
        const turnKey = turnId ?? `idle:${this.tail?.offset ?? 0}`;
        const seq = herdrBlocked ? this.target?.herdr?.stateSeq : undefined;
        let period: string;
        if (seq !== undefined) period = `s${seq}`;
        else {
          const k = (this.blockedCount.get(turnKey) ?? 0) + 1;
          this.blockedCount.set(turnKey, k);
          period = String(k);
        }
        return `b:${this.fileKey}:${turnKey}:${period}`;
      },
      emit: (events) => this.signal(events),
      ...(o.cardsPace?.readEveryMs !== undefined ? { idleWatchMs: Math.max(o.cardsPace.readEveryMs * 2, 20) } : {}),
      // herdr's status comes with the observer's scan the terminal agent was last looked up in.
      statusAt: () => this.listedFrom,
    });
    if (c && c.nativeId === this.native) {
      if (c.blocked) this.watch.restore(c.blocked);
      if (c.card) this.cards?.restore(c.card);
    }
  }

  /** Cards and stop here: keys journaled, and a host that takes them (`InputOption.cards`). */
  private takesCards(): boolean {
    return (!nativeKind(this.o.kind) || this.o.kind === 'opencode' || this.o.kind === 'gemini') && this.o.input?.key !== undefined && this.o.input.cards?.() === true;
  }

  /** The herdr pane typed input goes into now: only while this terminal agent is bound to `this.native` and herdr answers for it. */
  private inputPane(): InputPane | undefined {
    const t = this.target;
    if (!t?.entry.bound || t.entry.nativeId !== this.native) return undefined;
    const w = t.entry.where;
    if (!this.o.herdr || !t.herdr || w.mux !== 'herdr' || !w.pane) return undefined;
    const server = w.server ?? 'default';
    // One per server (it looks the server up once); the pane id is read at each use (a move gives a new one).
    // It must still hold the terminal agent this session follows: its process, bound to this conversation, and the terminal herdr gave its pane (OV-4).
    if (this.paneOf?.server !== server)
      this.paneOf = {
        server,
        pane: herdrPane(this.o.herdr, server, () => this.target?.entry.where.pane ?? w.pane!, {
          alive: () =>
            this.target !== undefined &&
            this.target.entry.bound &&
            this.target.entry.nativeId === this.native &&
            this.o.alive(this.target.pid),
          terminal: () => this.target?.herdr?.terminal,
          place: () => {
            const cur = this.target?.entry.where;
            return cur ? { workspaceLabel: cur.workspaceLabel, tabLabel: cur.tabLabel } : undefined;
          },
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

  /** Typed into its herdr pane (§5.3 steps 1-4; the rest follows on its own), or refused with actionable words. */
  async startTurn(turnId: string, inputs: InputRecord[], run?: RunSpec): Promise<void> {
    if (this.target?.codexApp) return this.startDesktopTurn(this.target.codexApp, turnId, inputs);
    await this.typeable();
    // A changed model, effort or mode first, as its own slash commands (the same typed-input path as a pane session's).
    await this.input!.applyRun(run);
    // What the transcript holds now: the receipt is looked for after it.
    if (this.tail) this.drain();
    await this.input!.start(turnId, inputs, this.tail?.offset ?? 0);
    this.wake?.();
  }

  /** A Desktop turn has an exact server receipt. Hold the tail until we can bind that id, since
   * task_started may be flushed before the RPC returns. No prompt matching or second delivery. */
  private async startDesktopTurn(target: AppTarget, turnId: string, inputs: InputRecord[]): Promise<void> {
    const port = this.o.input;
    const input = this.input;
    if (!port || !input || this.target?.entry.input !== 'native') throw this.readOnly();
    const blocks = await renderInputs(inputs, {
      preface: false,
      resolveMedia: block => {
        if (!this.stage) throw coded('input_unavailable', 'This connection cannot stage attachments for Codex App');
        return this.stage(block);
      },
    });
    await appCommand(target, async (rpc, current) => {
      if (this.closing || this.done || current.id !== this.native || this.target?.entry.input !== 'native' ||
          this.target.codexApp?.server.socket !== target.server.socket || this.target.pid !== target.server.pid ||
          this.target.entry.nativeId !== this.native || !this.o.alive(target.server.pid)) throw this.exitedNow();
      this.drain();
      if (current.state !== 'idle' || this.parser.turnOpen || this.awaitingReceipt) throw coded('agent_blocked', 'Codex App is already working in this conversation');
      const intent = {
        step: 'intent' as const, nativeRpc: true as const, nativeId: this.native, turnId,
        inputIds: inputs.map(i => i.inputId), fp: '', offset: this.tail?.offset ?? 0,
      };
      port.step(intent);
      this.awaitingReceipt = true;
      try {
        const response = await rpc.request<{ turn: { id: string } }>('turn/start', { threadId: this.native, input: blocks }).catch(err => {
          if (err instanceof RpcClosedError) return;
          port.step({ step: 'res', turnId, state: 'failed' });
          throw err;
        });
        const turn = response?.turn;
        if (!turn || typeof turn.id !== 'string' || !turn.id) {
          port.step({ step: 'res', turnId, state: 'unconfirmed' });
          throw coded('delivery_unconfirmed', 'Codex App did not return a turn id. Check the conversation before sending again.');
        }
        const res = { state: 'accepted' as const, nativeTurn: `o:${turn.id}` };
        port.step({ step: 'res', turnId, ...res });
        input.resume([{ ...intent, res }]);
      } finally {
        this.awaitingReceipt = false;
        this.wake?.();
      }
    });
  }

  /**
   * A model, effort or mode chosen from here, typed into its idle terminal now (`applyRun` command,
   * executor feature `run.apply`) instead of before the next message: `applied`, or `deferred` while
   * a turn is open, a message is being typed, a card waits or the terminal does not take typing right
   * now (it is then typed before the next message, as without this).
   */
  async applyRunNow(run: Partial<Pick<RunSpec, 'model' | 'effort' | 'mode'>>): Promise<'applied' | 'deferred'> {
    if (this.parser.turnOpen || this.input?.busy === true || this.cards?.card !== undefined) return 'deferred';
    try {
      await this.typeable();
      await this.input!.applyRun(run);
      return 'applied';
    } catch (e) {
      const code = (e as { code?: string }).code;
      if (code === 'agent_blocked') return 'deferred';
      throw e;
    }
  }

  /** Whether its terminal takes typed input now: a fresh scan, its conversation held; throws as `startTurn` refuses. */
  private async typeable(): Promise<void> {
    if (this.switchedTo !== undefined) {
      throw coded(
        'input_unavailable',
        `the terminal started a new conversation (${this.switchedTo}) and this session ended; nothing was typed — open the pane's new conversation or type in its terminal`,
      );
    }
    if (this.unboundNote !== undefined) {
      throw coded(
        'input_unavailable',
        `the terminal left this conversation and its new conversation is not proved yet (${this.unboundNote}); nothing was typed — send a message in its terminal or reopen it with its session id`,
      );
    }
    if (this.closing) {
      throw coded('input_unavailable', "this session has ended; nothing was typed — open the pane's current conversation or type in its terminal");
    }
    // Ended by itself and not by leaving its conversation (above): its terminal agent exited, and its binding starts again.
    if (this.done) throw this.exitedNow();
    if (!this.input) throw this.readOnly();
    // Fresh scan before typing so an immediate `/clear` or exit cannot race ahead of the periodic scanMs poll.
    const pid = this.target?.pid ?? this.awaiting?.pid;
    const dead = pid === undefined || !this.o.alive(pid);
    if (dead && (this.target || this.awaiting)) {
      this.forceScan = true;
      this.wake?.();
      throw this.exitedNow();
    }
    const list = await this.o.observer.scan();
    if (this.switchedTo !== undefined) {
      throw coded(
        'input_unavailable',
        `the terminal started a new conversation (${this.switchedTo}) and this session ended; nothing was typed — open the pane's new conversation or type in its terminal`,
      );
    }
    if (this.unboundNote !== undefined) {
      throw coded(
        'input_unavailable',
        `the terminal left this conversation and its new conversation is not proved yet (${this.unboundNote}); nothing was typed — send a message in its terminal or reopen it with its session id`,
      );
    }
    if (this.closing) {
      throw coded('input_unavailable', "this session has ended; nothing was typed — open the pane's current conversation or type in its terminal");
    }
    // Ended by itself and not by leaving its conversation (above): its terminal agent exited, and its binding starts again.
    if (this.done) throw this.exitedNow();
    if (this.o.observer.failed) throw this.notNow('the scan of terminal agents failed');
    const owner = this.target?.owner ?? this.awaiting?.owner;
    const now = owner !== undefined ? list.find((l) => ownersMatch(l.owner, owner)) : list.find((l) => l.entry.bound && l.entry.nativeId === this.native && l.path !== undefined);
    if (!now) {
      if (owner !== undefined && pid !== undefined && this.o.observer.ownerAlive(owner) && this.o.alive(pid)) throw this.notNow('the scan does not list it');
      this.forceScan = true;
      this.wake?.();
      throw this.exitedNow();
    }
    if (now.entry.nativeId && now.entry.nativeId !== this.native && (now.entry.bound || now.entry.note?.startsWith('starting:'))) {
      if (this.o.kind === 'claude-code' && (now.continuedFrom?.includes(this.native) === true || this.pendingContinuation?.nextId === now.entry.nativeId)) {
        this.drain();
        if (this.native !== now.entry.nativeId) {
          this.tryContinue(now.entry.nativeId, this.lastLineKey, now.path);
        }
        if (this.native !== now.entry.nativeId) throw this.notNow('continuing into parked Claude session');
      } else {
        this.target = now;
        this.awaiting = undefined;
        this.forceScan = true;
        this.wake?.();
        throw coded(
          'input_unavailable',
          `the terminal started a new conversation (${now.entry.nativeId}) and this session ended; nothing was typed — open the pane's new conversation or type in its terminal`,
        );
      }
    }
    if (!now.entry.bound) {
      this.target = { ...now };
      this.awaiting = undefined;
      const transient = now.evidenceUnavailable === true || isTransientHerdrUnbind(now) || (now.entry.nativeId === this.native && now.entry.note?.startsWith('starting:'));
      if (!transient) {
        this.forceScan = true;
        this.wake?.();
      }
      const why = now.entry.note ?? 'no active conversation proved';
      if (transient) throw this.notNow(why);
      throw coded(
        'input_unavailable',
        `the terminal left this conversation and its new conversation is not proved yet (${why}); nothing was typed — send a message in its terminal or reopen it with its session id`,
      );
    }
    this.target = now;
    this.awaiting = undefined;
    if (!this.inputPane()) {
      // Under herdr, typed into, but herdr gave no pane for it now (it did not answer, or not yet): that can pass.
      const t = this.target;
      if (this.o.herdr && t?.entry.where.mux === 'herdr' && (!t.herdr || !t.entry.where.pane)) throw this.notNow(t.entry.note ?? 'herdr did not answer for its pane');
      throw this.readOnly();
    }
  }

  /**
   * The terminal agent exited just now (this session has not ended yet): nothing was typed, and the
   * host tries again (`agent_blocked`, retryable) once the binding is startable again (decision 68:
   * the next try starts its conversation again in a new herdr tab).
   */
  private exitedNow(): Error {
    return coded('agent_blocked', 'the terminal agent exited just now; nothing was typed — it starts again in a new herdr tab when the message is sent again');
  }

  /** A proved fact: this agent is not in a pane this executor types into (the declaration's note says where to type). */
  private readOnly(): Error {
    return coded('input_unavailable', this.declarationNow().note ?? 'read only: type in its terminal');
  }

  /**
   * A condition that can pass (a scan or herdr hiccup): nothing was typed and the host may try again
   * (`agent_blocked`, retryable); the readiness watch says `session.state idle` once its pane would
   * take a paste.
   */
  private notNow(why: string): Error {
    this.input?.armReady();
    return coded('agent_blocked', `could not check ${whereLine(this.target?.entry.where)} right now (${why}); nothing was typed`);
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
    if (this.target?.codexApp) {
      if (!this.input || this.target.entry.input !== 'native') throw this.readOnly();
      const native = this.parser.turnId;
      if (!native?.startsWith('o:') || (this.input.hostOf(native) ?? native) !== turnId) return;
      const target = this.target.codexApp;
      return appCommand(target, async (rpc, current) => {
        if (this.closing || this.done || this.parser.turnId !== native || current.state === 'idle' || current.id !== this.native ||
            this.target?.codexApp?.server.socket !== target.server.socket || this.target.pid !== target.server.pid || this.target.entry.input !== 'native') return;
        await rpc.request('turn/interrupt', { threadId: this.native, turnId: native.slice(2) });
      });
    }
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

  /** A host rebound this binding: its pending Codex questions again, once the transcript has proved them (`PaneCards.reofferQuestions`). */
  reofferQuestions(turns?: ReadonlyMap<string, string>): void {
    if (this.o.kind === 'codex') this.cards?.reofferQuestions(turns);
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
    if (nativeKind(this.o.kind)) return nativeKey(value as NativeRecord);
    if (this.o.kind === 'codex') return codexKey(value);
    if (this.o.kind === 'agy') return agyKey(value);
    return claudeKey(value);
  }

  /** An event with the cursor it came from (§4.6); one at or below a reopen's cursor is dropped. */
  private out(e: HarnessEvent, cursor: { turnStart: number; n: number; turnKey?: string }): void {
    if (!nativeKind(this.o.kind)) this.subagents.saw(e);
    const position = this.tail instanceof NativeTail ? this.tail.position(this.rowSkip !== undefined) : undefined;
    if (this.rowSkip !== undefined && this.rowSkip > 0) { this.rowSkip--; return; }
    if (this.skipTo) {
      if (cursor.turnStart === this.skipTo.turnStart && cursor.n <= this.skipTo.n) return;
      this.skipTo = undefined;
    }
    if (e.body.t === 'session.ready' && e.body.model) this.emittedModel = e.body.model;
    const priorOwner = this.o.cursor?.owner;
    const owner = this.target?.owner ?? this.awaiting?.owner ?? (isDesktopOwner(priorOwner) ? priorOwner : undefined);
    const place = this.placeNow();
    const prior = e.native as Record<string, unknown> | undefined;
    const questions = this.parser instanceof CodexTranscriptParser ? this.parser.questionCursor() : undefined;
    const obs: ObsCursor = {
      ...(questions?.length ? { questions } : {}),
      nativeId: this.native,
      fileKey: this.fileKey,
      turnStart: cursor.turnStart,
      n: cursor.n,
      ...(cursor.turnKey ? { turnKey: cursor.turnKey } : {}),
      ...(position ? { position } : {}),
      ...(owner ? { owner } : {}),
      ...(this.watch.blocked ? { blocked: { requestId: this.watch.blocked.requestId, ...(this.watch.blocked.turnId ? { turnId: this.watch.blocked.turnId } : {}) } } : {}),
      ...(this.cards?.card ? { card: this.cards.card } : {}),
      ...(this.emittedModel ? { model: this.emittedModel } : {}),
      ...place,
    };
    this.push({ ...e, native: { ...(prior && typeof prior === 'object' ? prior : {}), obs } });
  }

  /** Where the terminal agent runs (its directory, its herdr pane), as listed now, else as the reopen's cursor said. */
  private placeNow(): Pick<ObsCursor, 'cwd' | 'pane'> {
    const t = this.target;
    const c = this.o.cursor?.nativeId === this.native ? this.o.cursor : undefined;
    const listed = t?.cwd ?? t?.entry.cwd;
    const cwd = listed !== undefined && listed.startsWith('/') ? listed : c?.cwd;
    const w = t?.entry.where;
    const pane = w?.mux === 'herdr' && w.pane ? { server: w.server ?? 'default', id: w.pane, ...(t?.herdr?.terminal ? { terminal: t.herdr.terminal } : {}) } : c?.pane;
    return { ...(cwd !== undefined ? { cwd } : {}), ...(pane ? { pane } : {}) };
  }

  /** Events of one transcript line: the cursor restarts at a line read between turns and at the line that opens a turn. Returns true when a Claude `continued-in` switched (or armed) the tail. */
  private line(l: TailLine): boolean {
    if (this.o.kind === 'claude-code') {
      const nextId = claudeContinuedIn(l.value);
      if (nextId !== undefined && nextId !== this.native) {
        this.tryContinue(nextId, this.lastLineKey);
        return true;
      }
    }
    if (this.tail instanceof NativeTail) this.rowSkip = this.tail.begin(l.value as NativeRecord, l.offset);
    const prevOpen = this.parser.turnOpen;
    const prevTurnId = this.parser.turnId;
    const lineKey = this.keyOf(l.value);
    if (lineKey !== undefined) this.lastLineKey = lineKey;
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
    this.n += this.input?.codexReceiptCursorPadding ?? 0;
    if (this.parser.turnStartPending && (!prevOpen || this.parser.turnId !== prevTurnId)) {
      this.turnStart = l.offset;
      this.turnKey = lineKey;
      this.n = 0;
      this.pendingTurnStart = { offset: l.offset, ...(lineKey ? { key: lineKey } : {}) };
    }
    emitModelIfChanged();
    this.rowSkip = undefined;
    return false;
  }

  /**
   * Seamlessly continue this observed Claude Code session into `nextId` after a `continued-in`
   * marker or a `parkedJobId`-resolved registry continuation.
   */
  private tryContinue(nextId: string, seekKey: string | undefined, knownPath?: string): boolean {
    const nextPath = knownPath ?? this.o.observer.discovery.findTranscript(nextId, 'claude-code');
    if (!nextPath) {
      this.pendingContinuation = { nextId, seekKey, lastSize: -1, misses: 0 };
      return false;
    }
    const scan = scanContinuationFile(
      nextPath,
      seekKey,
      this.parser.turnOpen ? this.turnKey : undefined,
      (v) => this.keyOf(v),
      CLAUDE_SKIP_PREFIXES,
    );
    if (!scan) {
      this.pendingContinuation = { nextId, seekKey, lastSize: -1, misses: 0 };
      return false;
    }
    let resumeOffset = scan.resumeOffset;
    if (seekKey !== undefined && !scan.found) {
      const prev = this.pendingContinuation?.nextId === nextId ? this.pendingContinuation : undefined;
      const misses = prev && prev.lastSize === scan.size ? prev.misses + 1 : 0;
      if (misses < 3) {
        this.pendingContinuation = { nextId, seekKey, lastSize: scan.size, misses };
        return false;
      }
      this.o.log?.('debug', `observe ${this.native}: continuation ${nextId} missing seekKey ${seekKey}; reading from start`);
      resumeOffset = 0;
    }
    const oldId = this.native;
    const newFileKey = fileKeyOf(nextId, nextPath);
    this.native = nextId;
    this.path = nextPath;
    this.fileKey = newFileKey;
    this.pendingContinuation = undefined;
    if (this.parser instanceof ClaudeTranscriptParser) this.parser.setFileKey(newFileKey);
    if (this.parser.turnOpen) {
      if (scan.turnStart !== undefined) {
        this.turnStart = scan.turnStart;
      } else {
        this.turnStart = resumeOffset;
        this.turnKey = undefined;
      }
    } else {
      this.turnStart = resumeOffset;
      this.turnKey = undefined;
      this.n = 0;
      this.pendingTurnStart = undefined;
    }
    this.skipTo = undefined;
    const nextTail = this.newTail(resumeOffset);
    if (seekKey !== undefined) nextTail.lastKey = seekKey;
    this.tail = nextTail;
    this.input?.transcriptContinued(resumeOffset);
    this.o.observer.adopted.delete(oldId);
    this.o.observer.adopted.add(nextId);
    this.rewatch();
    this.o.log?.('info', `observe ${oldId}: conversation continued -> ${nextId}`);
    this.signal([this.bound()]);
    return true;
  }

  /**
   * Events no line gave (the live idle signal, the agent's exit, a `/clear`, herdr's state): a reopen
   * starts after everything read so far, so they are never counted against a turn's lines.
   */
  private signal(events: HarnessEvent[]): void {
    if (!events.length) return;
    // A confirmation already names the host turn. It advances no transcript cursor.
    if (events.every(e => e.confirmOnly)) {
      for (const e of events) this.push(e);
      return;
    }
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
    const put = this.o.putBlob ? { putBlob: this.o.putBlob } : {};
    if (nativeKind(this.o.kind)) return new NativeParser(this.fileKey);
    if (this.o.kind === 'codex') return new CodexTranscriptParser({ fileKey: this.fileKey, ...(cwd ? { cwd } : {}), ...put });
    if (this.o.kind === 'agy') return new AgyTranscriptParser({ fileKey: this.fileKey, ...(cwd ? { cwd } : {}), ...put });
    return new ClaudeTranscriptParser({ fileKey: this.fileKey, ...(cwd ? { cwd } : {}), peerSessionOf: (pid) => this.claudeSessionOfPid(pid), ...put });
  }

  /** The Claude Code session the terminal agent with this pid has, in the observer's last list (a message's sender). */
  private claudeSessionOfPid(pid: number): string | undefined {
    const owner = `pid:${pid}:`;
    return this.o.observer.discovery.latestEntries().find((e) => e.kind === 'claude-code' && e.bound && e.nativeId && e.owner.startsWith(owner))?.nativeId;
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
    const input = this.input !== undefined && (this.target?.codexApp !== undefined || this.inputPane() !== undefined);
    const typeAhead = TYPES_WHILE_WORKING[this.o.kind] && (!nativeKind(this.o.kind) || this.target?.nativeSteer === true) && (this.o.kind !== 'codex' || (this.parser instanceof CodexTranscriptParser && this.target?.entry.sessionKind !== 'subagent'));
    return declarationOf(this.target, input, input && this.cards !== undefined && this.takesCards(), this.o.attachments?.store.available === true, typeAhead, nativeKind(this.o.kind) ? undefined : paneDriverForScreen(this.o.kind).terminalCaps());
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
    if (nativeKind(this.o.kind)) {
      const tail = this.tail = new NativeTail(this.o.kind, this.path);
      const prior = c?.nativeId === this.native && c.fileKey === this.fileKey ? c.position : undefined;
      const start = this.turnStart = tail.open(this.o.historyTurns ?? DEFAULT_HISTORY_TURNS, prior, r => this.parser.prime(r));
      this.n = 0;
      this.reportedModel = this.parser.modelId;
      if (!prior) {
        this.out(this.bound(), { turnStart: start, n: 0 });
        if (this.reportedModel) this.out(this.ready(this.reportedModel), { turnStart: start, n: 0 });
      }
      return;
    }
    if (c?.nativeId === this.native && this.parser instanceof CodexTranscriptParser) {
      restoreCodexQuestions(this.parser, c, c.fileKey === this.fileKey,
        !c.owner || !this.target || ownersMatch(c.owner, this.target.owner), this.o.input, e => this.push(e));
    }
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
    if (this.awaitingReceipt) return;
    outer: for (;;) {
      if (this.pendingContinuation) {
        if (!this.tryContinue(this.pendingContinuation.nextId, this.pendingContinuation.seekKey)) return;
        continue;
      }
      const r = this.tail!.poll();
      if (r.rewritten) this.input?.rolloutRewritten(r.rewritten === 'lost');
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
        const questions = this.parser instanceof CodexTranscriptParser ? this.parser.questionCursor() : undefined;
        this.parser = this.newParser();
        if (this.parser instanceof CodexTranscriptParser) this.parser.restoreQuestions(questions);
        this.pendingTurnStart = undefined;
        this.prime(start);
        this.reportedModel = this.parser.modelId;
        this.tail!.reset(start);
        continue;
      }
      for (const l of r.lines) {
        if (this.line(l)) {
          if (this.pendingContinuation) return;
          continue outer;
        }
      }
      if (!r.lines.length) {
        this.replaying = false;
        const missing = this.parser instanceof CodexTranscriptParser ? this.parser.finishQuestionReplay() : undefined;
        if (missing) {
          this.skipTo = undefined;
          this.cards?.reconcileQuestions(missing);
        }
        return;
      }
    }
  }

  private rewatch(): void {
    this.watcher?.close();
    try {
      this.watcher = watch(sqlStore(this.o.kind) ? databasePath(this.path) + '-wal' : this.path, { persistent: false }, () => this.wake?.());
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
    // An explicit re-follow/re-adopt from a cursor immediately emits `session.bound` so the host clears `ended_at` right away.
    if ((!this.o.reopen || this.target?.codexApp) && this.o.cursor !== undefined && this.declaration === '') {
      this.signal([this.bound()]);
    }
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
      this.subagents.poll();
      this.watch.unblockIfTurnEnded(this.parser.turnId);
      const pid = this.target?.pid ?? this.awaiting?.pid;
      const dead = pid === undefined || !this.o.alive(pid);
      if (dead || this.forceScan || Date.now() - lastScan >= this.o.pace.scanMs) {
        this.forceScan = false;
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
          this.watch.resolve();
          this.cards?.drop();
          this.signal(this.parser.end('process_exited'));
          this.input?.exited(whereLine(this.target?.entry.where));
          // Nothing reads what was staged for it any more.
          if (this.o.attachments) this.o.attachments.store.cleanupSessionAttachments(this.o.attachments.dir);
          break;
        }
        // Handle seamless Claude Code `parkedJobId` / `continued-in` continuation before switch check.
        let continuationPending = false;
        if (
          this.o.kind === 'claude-code' &&
          now.entry.nativeId !== undefined &&
          now.entry.nativeId !== this.native &&
          (now.continuedFrom?.includes(this.native) === true || this.pendingContinuation?.nextId === now.entry.nativeId)
        ) {
          this.drain();
          if (this.native !== now.entry.nativeId) {
            this.tryContinue(now.entry.nativeId, this.lastLineKey, now.path);
          }
          if (this.native === now.entry.nativeId) {
            this.drain();
          } else {
            continuationPending = true;
          }
        }
        // Which conversation the terminal holds (one rule for every followed terminal, decision 68).
        const held = continuationPending ? 'wait' : this.conversation.look(this.native, this.lookOf(now));
        if (held === 'wait') {
          this.target = { ...now };
          this.awaiting = undefined;
          await this.pause();
          continue;
        }
        if (held !== 'held') {
          // Switched, or left unbound: the old transcript drained, this session ends cleanly (never mutate `this.native`).
          this.target = now;
          this.awaiting = undefined;
          if (held.kind === 'switched') this.switchedTo = held.nativeId;
          else this.unboundNote = held.note;
          endConversation({ drain: () => this.drain(), watch: this.watch, ...(this.cards ? { cards: this.cards } : {}), parser: this.parser, ...(this.input ? { input: this.input } : {}), signal: (e) => this.signal(e), where: whereLine(now.entry.where) }, held);
          break;
        }
        this.target = now;
        this.awaiting = undefined;
        // A pane move, or herdr answering again: the declaration changed.
        if (JSON.stringify(this.declarationNow()) !== this.declaration) this.signal([this.bound()]);
        if (now.entry.state === 'idle' && !(this.tail instanceof NativeTail && this.tail.waitingForTools)) {
          this.signal(this.parser.idle());
          this.input?.idle();
        }
      }
      if (this.input) await this.input.poll();
      if (this.target?.codexApp) {
        this.watch.sync(this.target.entry.state === 'requires_action', {
          immediate: true, title: 'Codex App is waiting for an answer', text: 'Review the request in Codex App on this Mac.',
        });
      } else {
        const herdrBlocked = this.target?.herdr?.detected === true && this.target.herdr.status === 'blocked';
        await this.watch.poll(this.parser.turnOpen || this.input?.busy === true, herdrBlocked);
      }
      await this.pause();
    }
    if (!this.closing) this.finish();
  }

  /** What one listing says of the conversation its terminal holds (`ConversationCheck`). */
  private lookOf(now: ObservedLocal): ConversationLook {
    const note = now.entry.note;
    return {
      ...(now.entry.nativeId ? { nativeId: now.entry.nativeId } : {}),
      bound: now.entry.bound === true,
      starting: note?.startsWith('starting:') === true,
      transient: this.o.observer.failed || isTransientHerdrUnbind(now),
      muxMissing: isMuxMissingUnbind(now),
      ...(note !== undefined ? { note } : {}),
    };
  }

  private async pause(): Promise<void> {
    await new Promise<void>((done) => {
      const timer = setTimeout(done, this.parser.turnOpen || this.input?.busy || this.subagents.size > 0 ? this.o.pace.runningMs : this.o.pace.idleMs);
      this.wake = () => (clearTimeout(timer), done());
    });
    this.wake = undefined;
  }

  /**
   * The terminal agent in the observer's list now: by its process (`owner`), or, for a reopen from a
   * cursor without one, by its conversation. `wait`: its process lives but is not listed or
   * transiently lacks binding evidence now (a reopen), or the scan failed; `gone`: it exited.
   */
  private async look(dead: boolean): Promise<ObservedLocal | 'wait' | 'gone'> {
    if (dead && (this.target || this.awaiting) && !this.target?.codexApp) return 'gone';
    const owner = this.target?.owner ?? this.awaiting?.owner;
    const findNow = (entries: readonly ObservedLocal[]) =>
      owner !== undefined
        ? entries.find((l) => ownersMatch(l.owner, owner))
        : entries.find((l) => l.entry.bound && l.entry.nativeId === this.native && l.path !== undefined) ??
          (!this.target ? entries.find((l) => l.entry.nativeId === this.native) : undefined);
    let list = await this.o.observer.snapshot(dead && this.target?.codexApp ? 0 : this.o.pace.scanMs);
    this.listedFrom = this.o.observer.listedFrom;
    if (this.o.observer.failed) return 'wait';
    let now = findNow(list);
    if (!now && owner === undefined && !this.checkedWithoutOwner) {
      this.checkedWithoutOwner = true;
      list = await this.o.observer.snapshot(0);
      this.listedFrom = this.o.observer.listedFrom;
      if (this.o.observer.failed) return 'wait';
      now = findNow(list);
      if (!now) return 'wait';
    }
    if (!now) {
      // Never declare a process exited while the process (`pid:startSec`, ±1 s) is still in the latest `ps`
      // snapshot and alive (handles transient discovery/herdr/subagent unlisting while staying immune to PID reuse).
      const pid = this.target?.pid ?? this.awaiting?.pid;
      if (owner !== undefined && pid !== undefined && this.o.observer.ownerAlive(owner) && this.o.alive(pid)) return 'wait';
      return 'gone';
    }
    if (!this.target && !now.entry.bound) {
      if (now.entry.nativeId && now.entry.nativeId !== this.native && now.entry.note?.startsWith('starting:')) return now;
      if (now.evidenceUnavailable === true || isTransientHerdrUnbind(now) || (now.entry.nativeId === this.native && now.entry.note?.startsWith('starting:'))) return 'wait';
      return now;
    }
    return now;
  }

}

function isTransientHerdrUnbind(now: ObservedLocal): boolean {
  if (now.evidenceUnavailable === true) return true;
  const note = (now.entry.note ?? '').trim().toLowerCase();
  return note === 'herdr did not answer' || note.startsWith('herdr did not answer:') || note.endsWith('; herdr did not answer');
}

function isMuxMissingUnbind(now: ObservedLocal): boolean {
  const note = (now.entry.note ?? '').toLowerCase();
  return note.includes('herdr does not show') || note.includes('herdr did not report a session id');
}

const notice = (message: string): HarnessEvent => ({ ts: Date.now(), level: 'primary', audience: 'status', durability: 'durable', body: { t: 'notice', code: 'other', message } });
