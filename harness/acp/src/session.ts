import { ActivityControls, type ActivityControl, type ActivityReply, blockedNotice, commandExecution, inlineAgentDetail, PrefaceMemo, type BlobAccess, type Body, type BodyOf, type CapturedItemDiff, type Decision, type HarnessEvent, type HarnessSession, type HarnessSessionStarted, type InputRecord, type ItemSummary, type RunSpec, type SteerResult, type TurnEnd } from '@agents-io/protocol';
import type {
  CreateElicitationResponse,
  LoadSessionResponse,
  NewSessionResponse,
  PermissionOption,
  PromptResponse,
  RequestPermissionOutcome,
  SessionConfigOption,
  SessionModeState,
  SessionNotification,
  ToolCallContent,
} from '@agentclientprotocol/sdk';
import type { AcpCommand, AcpElicitationForm, AcpFlavor, AcpMode, AcpToolCallView } from './flavors.js';
import {
  detailOf,
  diffFiles,
  elicitationContent,
  extractAcpFilePatches,
  inputSummary,
  isNativeCommand,
  itemStatus,
  itemTypeOf,
  permissionDecisions,
  permissionKind,
  permissionOutcome,
  renderPrompt,
  resultOf,
  resultText,
  riskOf,
  turnOutcome,
  type PromptSupport,
} from './map.js';
import { AsyncQueue } from './queue.js';
import { AcpHistory } from './history.js';
import { AcpItemBodies } from './item-bodies.js';
import { FxDelegations } from './fx-delegations.js';
import { cancelled, readQuestion, type AgentQuestion } from './questions.js';
import { agyDefaults, agySelection, offersEffort } from './agy-options.js';
import { acpChoices, acpChoiceValue, type AcpChoice } from './choices.js';
import { SteeringReceipts, type SteeringMode } from './steering.js';
import { BackgroundJobs } from './background.js';
import { isOpenCode, natural, normalizeCall, normalizeOutput, obj, promptFailure, str, type Fields } from './dialects.js';
import { ChildActivity, agyFields, agyOutput } from './agy-activity.js';

/*
 * One ACP session (`session/new` or `session/load`) as a `HarnessSession`. A turn starts with a
 * `session/prompt`: its `session/update` notifications map to events until the prompt answers with
 * a stop reason. Updates outside a turn (the replay of `session/load`, commands and modes the agent
 * advertises between turns) update capabilities. Only an explicit first import brings earlier
 * messages to the session log. Additional input follows the agent's negotiated steering contract.
 * ACP interrupts with `session/cancel` and asks permission (`session/request_permission`)
 * and questions (`elicitation/create`) as requests that live only while the agent process does.
 * Updates carry no turn id, so a prompt the agent goes on with after its turn ended (the cancel timed
 * out) keeps the session: what it streams is `native`, and the next turn's prompt waits for it to
 * answer, or for the session to be closed and opened again (the same one only once the prompt has
 * answered, else a new one). A session closed (or opened again as a new one) while the agent has
 * not answered its prompt hands that prompt to the adapter (`forget`): until it answers, no session
 * takes what it streams and its id is not loaded again (`AcpHarness.open`).
 */

/** A prompt the agent has not answered: its turn, and when it answers (or the connection ends). */
export interface AcpPrompt {
  readonly turnId: string;
  readonly answered: Promise<void>;
}

/** What a session uses of its adapter's connection. */
export interface AcpLink {
  promptInstructions?: string;
  request<T>(method: string, params: unknown, timeoutMs?: number): Promise<T>;
  /** `session/prompt`: no timeout (a turn takes as long as it takes). */
  prompt(params: unknown): Promise<PromptResponse>;
  notify(method: string, params: unknown): Promise<void>;
  /** The connection to the agent is gone (its process exited). */
  readonly gone: boolean;
  readonly flavor: Required<Omit<AcpFlavor, 'matches' | 'displayName'>>;
  readonly blobs?: BlobAccess;
  readonly support: PromptSupport;
  readonly steering?: SteeringMode;
  readonly agentVersion?: string;
  /** The agent takes `session/close`. */
  readonly closes: boolean;
  /** The agent takes `session/load`. */
  readonly loads: boolean;
  /**
   * Open `s` again as its adapter opened it (cwd, MCP servers, instructions): `load` loads the ACP
   * session of its id, `new` starts a new one and rebinds `s` to it. Registered either way: the
   * agent's updates of that id reach `s`.
   */
  open(s: AcpSession, how: 'load' | 'new'): Promise<LoadSessionResponse | NewSessionResponse>;
  /**
   * How long `interrupt` waits for the prompt to stop before ending the turn anyway; how long the
   * next turn then waits for that prompt to answer before the session is closed and opened again;
   * and how long, `session/close` answered, the prompt still has to answer before the same session
   * is loaded again rather than a new one started (as long as an open of a closed session's id waits
   * for a prompt the agent still runs there: `AcpHarness.open`).
   */
  readonly cancelTimeoutMs: number;
  /** Instance profiles: profile → its settings (`mode`: the session mode it selects). */
  readonly profiles: Readonly<Record<string, Record<string, unknown>>>;
  /** The session mode Plan mode selects, as configured (over the flavor's). */
  readonly planMode: string | undefined;
  /** What a session learned that the adapter declares (`modes`, `compact`). */
  learned(o: { effort?: boolean; modes?: readonly string[]; commands?: readonly AcpCommand[] }): void;
  /**
   * `s` no longer takes the updates of its id. `running`: a prompt of that id the agent has not
   * answered; until it does, what it streams is no session's and the id is not loaded again.
   */
  forget(s: AcpSession, running?: AcpPrompt): void;
  log(level: 'debug' | 'info' | 'warn' | 'error', msg: string): void;
}

interface OpenRequest {
  requestId: string;
  turnId: string;
  kind: 'permission' | 'elicitation' | 'provider';
  provider?: { ask: AgentQuestion; resolve(value: unknown): void };
  elicitationMode?: 'form' | 'url';
  options?: PermissionOption[];
  properties?: Record<string, Record<string, unknown>>;
  /** Answers the agent's JSON-RPC request. */
  answer(v: { outcome: RequestPermissionOutcome } | CreateElicitationResponse): void;
}

const clipText = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);
const cleanText = (s: unknown) => (typeof s === 'string' ? s.replace(/[\x00-\x1f\x7f]+/g, ' ').trim() : '');

interface ItemState {
  view: AcpToolCallView;
  item: ItemSummary;
  /** Latest diff content seen on this tool call before completion. */
  pendingDiff?: BodyOf<'diff.updated'>['files'];
  pendingContent?: readonly ToolCallContent[] | null;
}

interface Turn {
  turnId: string;
  inputIds: string[];
  consumed: boolean;
  done: boolean;
  /** The message being written: its text, and the agent's message id when it gives one. */
  msg?: { text: string; messageId?: string };
  /** What it wrote since its last tool call: the answer when the turn completes. */
  lastWords: string;
  items: Map<string, ItemState>;
  /** Cumulative per-turn file counts emitted via `diff.updated` on successful tool completions. */
  diff?: Map<string, { added: number; removed: number }>;
  usage?: unknown;
  cancelTimer?: NodeJS.Timeout;
  interrupted: boolean;
  /** Settles when the agent answers the turn's `session/prompt` (or the connection ends). */
  answered: Promise<void>;
  /** It has. */
  isAnswered: boolean;
  receipts?: SteeringReceipts;
}

const EPHEMERAL = new Set<Body['t']>(['text.delta', 'item.progress', 'headline']);

function levelOf(b: Body): HarnessEvent['level'] {
  switch (b.t) {
    case 'native':
      return 'debug';
    case 'item.started':
    case 'item.completed':
    case 'item.progress':
    case 'plan.updated':
    case 'diff.updated':
    case 'input.consumed':
    case 'session.bound':
      return 'detail';
    case 'text.delta':
      return b.stream === 'answer' ? 'primary' : 'detail';
    default:
      return 'primary';
  }
}

function audienceOf(b: Body): HarnessEvent['audience'] {
  switch (b.t) {
    case 'text.delta':
      return b.stream === 'answer' ? 'answer' : 'commentary';
    case 'text.snapshot':
      return 'answer';
    case 'item.started':
    case 'item.completed':
    case 'item.progress':
    case 'plan.updated':
    case 'diff.updated':
      return 'commentary';
    case 'request.opened':
    case 'request.resolved':
      return 'approval';
    case 'native':
      return 'internal';
    default:
      return 'status';
  }
}

export class AcpSession implements HarnessSession {
  private readonly queue = new AsyncQueue<HarnessEvent>();
  readonly events: AsyncIterable<HarnessEvent> = this.queue;
  private readonly itemDiffListeners = new Set<(diff: CapturedItemDiff) => void>();
  private turn: Turn | undefined;

  onItemDiff(cb: (diff: CapturedItemDiff) => void): () => void {
    this.itemDiffListeners.add(cb);
    return () => this.itemDiffListeners.delete(cb);
  }
  /** A turn that ended at its cancel timeout while the agent goes on with its prompt: until the prompt answers, no other is sent. */
  private stale: Turn | undefined;
  /** Ends the next turn's wait for the stale prompt (the session closed, or the agent is gone). */
  private wake: (() => void) | undefined;
  private readonly requests = new Map<string, OpenRequest>();
  private nextRequest = 0;
  private closed = false;
  private readonly memo = new PrefaceMemo();
  private readonly controls = new ActivityControls();
  private readonly bodies = new AcpItemBodies();
  private readonly fx = new FxDelegations(this.bodies);

  readItemFull(itemId: string) { return this.bodies.read(itemId); }

  private readonly routes = new Map<string, Promise<boolean>>();
  private readonly jobs = new BackgroundJobs((item, turnId) => {
    this.emit({ t: 'item.completed', item }, { itemId: item.itemId, turnId });
  }, this.bodies);
  private readonly children = new ChildActivity((body, itemId, turnId, parentItemId) => {
    this.emit(body, { itemId, ...(turnId ? { turnId } : {}), ...(parentItemId ? { parentItemId } : {}) });
  }, this.bodies);
  /** Session modes: the one the agent is in, the one it opened in (`bypass` without a mode goes back to it), and what it offers (ids, and as offered). */
  private mode: { current?: string; base?: string; available: string[]; offered: AcpMode[] } = { available: [], offered: [] };
  private choices: AcpChoice[] = [];
  private explicitAgyEffort = false;
  private missing = new Set<string>();
  started?: HarnessSessionStarted;
  private history?: AcpHistory;
  private instructionsSent = false;

  beginImport(): void { this.history = new AcpHistory(); }

  constructor(
    private readonly link: AcpLink,
    /** The ACP session id: the native id. */
    private id: string,
    /** The run spec passed to `open`, used when a turn omits `run`. */
    private readonly openRun?: RunSpec,
  ) {}

  /** The ACP session id: the native id (another once the session was opened again as a new one). */
  get sessionId(): string {
    return this.id;
  }

  /** The adapter opened this session again as a new ACP session: its id from now on. */
  rebind(sessionId: string): void {
    if (this.id !== sessionId) { this.children.reset(); this.jobs.reset(); this.bodies.clear(); this.fx.reset(); }
    this.id = sessionId;
  }

  nativeId(): string {
    return this.sessionId;
  }

  /** What `session/new` or `session/load` answered: the session's modes and config options. */
  setup(o: { modes?: SessionModeState | null; configOptions?: SessionConfigOption[] | null }): void {
    this.choices = acpChoices(o);
    this.explicitAgyEffort = false;
    if (o.modes && this.choices.some(c => c.kind === 'mode'))
      this.mode = {
        current: o.modes.currentModeId,
        base: o.modes.currentModeId,
        available: o.modes.availableModes.map((m) => m.id),
        offered: o.modes.availableModes.map((m) => ({ id: m.id, name: m.name, ...(m.description !== undefined ? { description: m.description } : {}) })),
      };
    this.learnChoices();
    const model = this.choices.find(c => c.kind === 'model')?.current;
    const effort = this.choices.find(c => c.kind === 'effort')?.current;
    const version = this.link.agentVersion;
    if (version || model || this.mode.current) {
      this.started = {
        ...(version ? { version } : {}),
        ...(model ? { model } : {}),
        ...(effort ? { effort } : {}),
        ...(this.mode.current ? { permissionMode: this.mode.current } : {}),
        client: 'acp',
      };
    }
  }

  /** Emit `session.bound` (the host persists the native id for `resume`). */
  bound(): void {
    this.emit({ t: 'session.bound', nativeId: this.sessionId });
    if (this.history) {
      const history = this.history;
      this.history = undefined;
      if (history.truncated) this.notice('continuity', 'Some older messages did not fit in the imported history.');
      for (const event of history.events(this.sessionId, this.link.flavor, this.bodies)) this.queue.push(event);
    }
  }

  /** A notice outside any turn (e.g. why a resume started a new session). */
  notice(code: BodyOf<'notice'>['code'], message: string): void {
    this.emit({ t: 'notice', code, message }, { level: 'detail' });
  }

  private emit(body: Body, extra: Partial<Omit<HarnessEvent, 'body' | 'ts'>> = {}): void {
    this.queue.push({
      ts: Date.now(),
      level: levelOf(body),
      audience: audienceOf(body),
      // Native passthrough is for operators of the moment: not kept in the log.
      durability: EPHEMERAL.has(body.t) || body.t === 'native' ? 'ephemeral' : 'durable',
      ...extra,
      body,
    });
  }

  // ---- turns ------------------------------------------------------------------

  async startTurn(turnId: string, inputs: InputRecord[], run?: RunSpec): Promise<void> {
    this.usable();
    // The agent still runs the prompt of a turn whose cancel timed out: a second prompt beside it would get what it streams.
    if (this.stale) await this.outlast(this.stale);
    this.usable();
    const effectiveRun = run ?? this.openRun;
    if (effectiveRun) await this.applyRun(effectiveRun);
    // A harness command (the compaction command, the only one the host sends) may drop what the
    // model was shown: the next input's preface gives its context in full again (ID-2).
    if (inputs.length === 1 && isNativeCommand(inputs[0]!)) this.memo.reset();
    const prompt = await renderPrompt(inputs, { ...(this.link.blobs ? { blobs: this.link.blobs } : {}), support: this.link.support, memo: this.memo });
    if (!this.instructionsSent && this.link.promptInstructions && !inputs.some(isNativeCommand)) {
      prompt.unshift({ type: 'text', text: 'Session instructions:\n' + this.link.promptInstructions + '\n\n', _meta: { agentsIoInstructions: true } });
      this.instructionsSent = true;
    }
    const t: Turn = { turnId, inputIds: inputs.map((i) => i.inputId), consumed: false, done: false, lastWords: '', items: new Map(), interrupted: false, answered: Promise.resolve(), isAnswered: false };
    this.turn = t;
    this.emit({ t: 'turn.started', turnId, inputIds: t.inputIds, replyRoute: inputs[0]?.replyRoute ?? null, ...(run ? { run } : {}) }, { turnId });
    this.followPrompt(t, this.link.prompt({ sessionId: this.sessionId, prompt }));
  }

  /**
   * Antigravity yields the previous RPC with end_turn when the next prompt arrives. They own
   * one stream, including its running tools. Only the last answer closes it. Join in send order
   * even if an RPC fails early, so cancel, close and resume wait for every outstanding prompt.
   */
  private followPrompt(t: Turn, answer: Promise<PromptResponse>, steered?: string[]): void {
    const ordered = Promise.all([t.answered, answer.then(
      (value) => ({ ok: true as const, value }),
      (error: unknown) => ({ ok: false as const, error }),
    )]);
    const settled = ordered.then(async ([, result]) => {
      const last = t.answered === settled;
      if (last) this.promptAnswered(t);
      if (last && t.receipts) await t.receipts.settle();
      if (t.done) return;
      if (result.ok) {
        const r = result.value;
        this.consume(t);
        // Not checked by the SDK: an agent may answer anything, `null` among it (no stop reason: ambiguous).
        const res = (r && typeof r === 'object' ? r : {}) as Partial<PromptResponse> & { usage?: unknown };
        // The prompt's own usage when the agent reports it, else its last usage update.
        if (res.usage !== undefined && res.usage !== null)
          t.usage = obj(t.usage) && obj(res.usage) ? { ...obj(t.usage), ...obj(res.usage) } : res.usage;
        const o = turnOutcome(res.stopReason);
        // A usage or text update can still belong to the previous prompt. Only this RPC's
        // own answer acknowledges the steer. A cancel or a malformed answer proves nothing.
        const fx = obj(obj(obj(res)?._meta)?.fx);
        if (steered && fx?.steering !== 'dropped' && o.status !== 'interrupted' && o.status !== 'ambiguous') {
          this.emit({ t: 'input.consumed', inputIds: steered, turnId: t.turnId }, { turnId: t.turnId });
        }
        if (!last) return;
        // The agent refused to go on (`stopReason: "refusal"`): its model's provider, as far as ACP says (feature `notice.blocked`).
        if (res.stopReason === 'refusal') this.emit(blockedNotice({ by: 'policy', what: 'reply', stopped: true }), { turnId: t.turnId });
        this.finish(t, o.status, o.error, o.end);
      } else {
        if (!last) return;
        const err = result.error;
        if (this.link.gone) return this.finish(t, 'ambiguous', { code: 'agent_exited', retryable: false, message: 'the ACP agent process exited during the turn' });
        // The agent answered the prompt with an error: it did not run it (its inputs were not consumed) unless it said something first.
        this.finish(t, t.interrupted ? 'interrupted' : 'failed', promptFailure(err));
      }
    }).catch((err: unknown) => {
      const message = err instanceof Error ? err.message : String(err);
      try {
        this.finish(t, 'ambiguous', { code: 'adapter_error', retryable: false, message: `mapping the agent's answer to the prompt failed: ${message}` });
        this.link.log('error', `acp session ${this.sessionId}: mapping the answer to session/prompt failed: ${message}`);
      } catch {
        // Nothing more to do here; still never an unhandled rejection.
      }
    });
    t.answered = settled;
  }

  private usable(): void {
    if (this.closed) throw new Error('acp session is closed');
    if (this.link.gone) throw new Error('the ACP agent process is gone');
    if (this.turn && !this.turn.done) throw new Error('turn already active');
  }

  /** The prompt of this session's id the agent has not answered, if any: the stale one, else the running turn's. */
  private unanswered(): Turn | undefined {
    const t = this.stale ?? this.turn;
    return t && !t.isAnswered ? t : undefined;
  }

  /** The agent answered a turn's prompt: a stale one no longer holds the session. */
  private promptAnswered(t: Turn): void {
    t.isAnswered = true;
    if (this.stale !== t) return;
    this.stale = undefined;
    this.link.log('info', `acp session ${this.sessionId}: the agent answered the prompt of turn ${t.turnId} after its cancel timeout`);
  }

  /**
   * Wait for the agent to answer the prompt of turn `t`, which ended at its cancel timeout, at most
   * `cancelTimeoutMs`. Still no answer: the ACP session is closed and opened again (`reopen`). A
   * session that cannot be opened again ends (the lane opens another).
   */
  private async outlast(t: Turn): Promise<void> {
    if ((await this.answeredWithin(t, this.link.cancelTimeoutMs)) || this.stale !== t || this.closed || this.link.gone) return;
    try {
      await this.reopen(t);
    } catch (e) {
      const message = `could not open ACP session ${this.sessionId} again after turn ${t.turnId}'s prompt would not stop: ${e instanceof Error ? e.message : String(e)}`;
      this.link.log('warn', `acp session ${this.sessionId}: ${message}`);
      await this.close(message);
      throw new Error(message);
    }
  }

  /** Whether the agent answers turn `t`'s prompt within `ms`; the session closing (or the agent going) ends the wait (`wake`). */
  private async answeredWithin(t: Turn, ms: number): Promise<boolean> {
    if (t.isAnswered) return true;
    if (this.closed || this.link.gone) return false;
    let timer: NodeJS.Timeout | undefined;
    const woken = new Promise<false>((resolve) => (this.wake = () => resolve(false)));
    const late = new Promise<false>((resolve) => {
      timer = setTimeout(() => resolve(false), ms);
      timer.unref?.();
    });
    const answered = await Promise.race([t.answered.then(() => true), woken, late]);
    clearTimeout(timer);
    this.wake = undefined;
    return answered;
  }

  /**
   * Close the ACP session, whose agent goes on with turn `t`'s prompt, and open it again. The same
   * session is loaded again (`session/load`), keeping the conversation, only once `session/close` is
   * answered and then the prompt too, within another `cancelTimeoutMs`: the protocol has close stop
   * the session's work as `session/cancel` does, which this agent ignored, and a prompt still running
   * would stream into the session loaded under the same id (updates carry no turn id), or ask its
   * permissions there. Else a new session is started and the old one forgotten, whatever it goes on
   * streaming. A `continuity` notice says which.
   */
  private async reopen(t: Turn): Promise<void> {
    const old = this.sessionId;
    const ms = this.link.cancelTimeoutMs;
    const why = `the agent did not stop turn ${t.turnId}: no answer to its session/prompt within ${ms}ms of session/cancel, nor in the ${ms}ms after`;
    let detail = 'the agent does not take session/close';
    let closed = false;
    if (this.link.closes) {
      try {
        await this.link.request('session/close', { sessionId: old }, 5_000);
        closed = true;
      } catch (e) {
        detail = `session/close failed: ${e instanceof Error ? e.message : String(e)}`;
      }
    }
    let load = false;
    if (closed && !this.link.loads) detail = 'the agent cannot load sessions';
    else if (closed) {
      // Still stale while it is waited for: what the prompt streams meanwhile is native.
      load = await this.answeredWithin(t, ms);
      if (!load) detail = `the agent answered session/close, but still not the prompt ${ms}ms after`;
    }
    // Whatever the old session still says is no session's now; while the prompt runs, its id is not loaded again.
    this.stale = undefined;
    this.link.forget(this, t.isAnswered ? undefined : t);
    if (this.closed || this.link.gone) return; // startTurn says why
    if (load) {
      try {
        const r = await this.link.open(this, 'load');
        if (this.closed) return this.link.forget(this);
        this.setup(r);
        this.notice('continuity', `${why}: closed ACP session ${old} and loaded it again`);
        return;
      } catch (e) {
        this.link.forget(this);
        if (this.closed || this.link.gone) throw e;
        detail = `session/load failed: ${e instanceof Error ? e.message : String(e)}`;
      }
    }
    const r = await this.link.open(this, 'new');
    if (this.closed) return this.link.forget(this);
    this.setup(r);
    // None of the conversation is in the new session: the next input's preface gives its context in full again (ID-2).
    this.memo.reset();
    this.notice('continuity', `${why}: started a new ACP session ${this.sessionId} (${detail}); the conversation so far is not in it`);
    this.bound();
  }

  /**
   * The session mode the turn's run selects, set when it differs from the agent's: Plan mode
   * (`run.mode: "plan"`) selects the plan mode when the agent offers it, else the profile's `mode`
   * (an instance profile `{ "mode": "<session mode id>" }`). A profile with no `mode` runs, when it
   * is `bypass`, in the mode the session opened in; any other (the built-in `restricted` among
   * them) in the agent's asking mode (the flavor's `restrictedMode`, generic: `default`), never in
   * one the agent may have opened in that decides by itself (Claude Code's ACP agent opens in
   * `auto`). An agent offering modes none of which the flavor knows to ask, or not offering the
   * profile's mode, fails the turn's start (its permissions are at stake); an agent with no session
   * modes runs as it is. An unavailable Plan mode is a notice. A model the agent offers as a config
   * option (`category: "model"`) is selected the same way.
   */
  private async applyRun(run: RunSpec): Promise<void> {
    const profileMode = this.link.profiles[run.profile]?.mode;
    let want: string | undefined;
    /** No mode to run this profile's turn in: the agent's modes, none known to ask. */
    let unasked = false;
    if (typeof profileMode === 'string') want = profileMode;
    else if (run.profile === 'bypass' || !this.mode.available.length) want = this.mode.base;
    else {
      want = this.link.flavor.restrictedMode(this.mode.offered);
      unasked = want === undefined;
    }
    if (run.mode === 'plan') {
      const plan = this.link.planMode ?? this.link.flavor.planMode;
      if (this.mode.available.includes(plan)) {
        want = plan;
        unasked = false;
      } else this.notice('other', `Plan mode is not available on this agent (its modes: ${this.mode.available.join(', ') || 'none'})`);
    }
    if (unasked)
      throw new Error(
        `profile ${run.profile}: no session mode is configured for it (profiles.${run.profile}.mode) and the agent offers none known to ask before it acts (it has ${this.mode.available.map((m) => JSON.stringify(m)).join(', ')}); configure the mode its turns run in`,
      );
    if (want !== undefined && want !== this.mode.current) {
      if (!this.mode.available.includes(want))
        throw new Error(`profile ${run.profile}: the agent has no session mode ${JSON.stringify(want)} (it has ${this.mode.available.map((m) => JSON.stringify(m)).join(', ') || 'none'})`);
      const option = this.choices.find(c => c.kind === 'mode' && !c.legacy);
      if (option) await this.select(option, want);
      else await this.link.request('session/set_mode', { sessionId: this.sessionId, modeId: want });
      this.mode.current = want;
    }
    const agy = this.link.flavor.name === 'agy';
    const selection = agy ? agySelection(this.choices, run) : run;
    for (const kind of ['model', 'effort'] as const) {
      // Selecting the model can replace the entire menu, including the effort option.
      const option = this.choices.find(c => c.kind === kind);
      let requested = selection[kind];
      if (agy && kind === 'effort') {
        if (!requested && this.explicitAgyEffort && option) {
          const model = this.choices.find(c => c.kind === 'model')?.current;
          const level = model && agyDefaults(model)?.effort;
          if (level && option.options.some(o => o.value === level)) requested = level;
        }
        this.explicitAgyEffort = !!selection.effort;
      }
      if (!requested) continue;
      const value = option && acpChoiceValue(this.link.flavor.name, option, requested);
      if (value && option) await this.select(option, value);
      else if (!this.missing.has(kind + ':' + requested)) {
        this.notice('other', kind + ' ' + requested + ': the agent offers no such ' + kind + ' choice; it runs its own');
        this.missing.add(kind + ':' + requested);
      }
    }
  }

  private learnChoices(): void {
    const mode = this.choices.find(c => c.kind === 'mode' && !c.legacy);
    if (mode) this.mode = {
      current: mode.current, base: this.mode.base ?? mode.current,
      available: mode.options.map(o => o.value), offered: mode.options.map(o => ({ id: o.value, name: o.label })),
    };
    this.link.learned({ ...(this.mode.available.length ? { modes: this.mode.available } : {}),
      effort: offersEffort(this.link.flavor.name, this.choices) });
  }

  private configure(options: unknown): void {
    if (!Array.isArray(options)) return;
    const current = acpChoices({ configOptions: options });
    this.choices = [...current, ...this.choices.filter(c => c.legacy && !current.some(n => n.kind === c.kind))];
    this.learnChoices();
  }

  private async select(opt: AcpChoice, value: string): Promise<void> {
    if (opt.current === value) return;
    const answer = opt.legacy
      ? await this.link.request<Fields>('session/set_model', { sessionId: this.sessionId, modelId: value })
      : await this.link.request<Fields>('session/set_config_option', { sessionId: this.sessionId, configId: opt.id, value });
    if (answer?.configOptions) this.configure(answer.configOptions);
    else opt.current = value;
  }

  async steer(inputs: InputRecord[], expectedTurnId: string): Promise<SteerResult> {
    const mode = this.link.steering ?? (this.link.flavor.promptSteers ? 'prompt' : undefined);
    if (!mode) return 'unsupported';
    const t = this.turn;
    if (!t || t.done || t.isAnswered || this.closed || this.link.gone) return 'no_active_turn';
    if (t.turnId !== expectedTurnId) return 'stale';
    if (t.interrupted || this.requests.size || inputs.length !== 1 || isNativeCommand(inputs[0]!)) return 'not_steerable';
    if ((mode === 'kiro' || mode === 'fx') && inputs[0]!.content.some(c => c.type !== 'text')) return 'not_steerable';
    // Rendering an attachment can outlive the turn. Do not advance the session's preface
    // memo or write to a later turn while waiting for it.
    const prompt = await renderPrompt(inputs, { ...(this.link.blobs ? { blobs: this.link.blobs } : {}), support: this.link.support });
    if (this.turn !== t || t.isAnswered || t.done || this.closed || this.link.gone) return 'stale';
    if (t.interrupted || this.requests.size) return 'not_steerable';
    if (mode === 'extension' || mode === 'kiro') {
      t.receipts ??= new SteeringReceipts(this.link, this.sessionId, inputId => {
        if (this.turn !== t || t.done) return;
        this.consume(t);
        this.emit({ t: 'input.consumed', inputIds: [inputId], turnId: t.turnId }, { turnId: t.turnId });
      });
      return t.receipts.inject(mode, inputs[0]!.inputId, prompt);
    }
    try {
      const extra = mode === 'fx' ? { _meta: { fx: { steer: true } } } : {};
      this.followPrompt(t, this.link.prompt({ sessionId: this.sessionId, prompt, ...extra }), inputs.map(i => i.inputId));
    } catch {
      // The transport might have accepted the bytes. Never replay that steer as a new turn.
      return 'unconfirmed';
    }
    return 'steered';
  }

  steerQueued(inputs: InputRecord[], expectedTurnId: string): Promise<SteerResult> {
    return this.steer(inputs, expectedTurnId);
  }

  /**
   * `session/cancel`; every request the agent is waiting on is answered cancelled first (the
   * protocol asks that). The turn ends when the agent answers the prompt (`cancelled`), or after
   * `cancelTimeoutMs` anyway, as interrupted; a prompt still not answered then is stale: it keeps
   * the session until it answers (`outlast`).
   */
  async interrupt(turnId: string): Promise<void> {
    const t = this.turn;
    if (!t || t.done || t.turnId !== turnId) return;
    t.interrupted = true;
    this.cancelRequests(t.turnId);
    if (!t.cancelTimer) {
      t.cancelTimer = setTimeout(() => {
        if (t.done) return;
        this.finish(t, 'interrupted', { code: 'cancel_timeout', retryable: false, message: `the agent did not stop within ${this.link.cancelTimeoutMs}ms of session/cancel` });
        if (!t.isAnswered) this.stale = t;
      }, this.link.cancelTimeoutMs);
      t.cancelTimer.unref?.();
    }
    if (!this.link.gone) await this.link.notify('session/cancel', { sessionId: this.sessionId }).catch(() => undefined);
  }

  async respond(requestId: string, decision: Decision): Promise<void> {
    const r = this.requests.get(requestId);
    if (!r) throw new Error(`no open request ${requestId}`);
    const providerAnswer = r.provider?.ask.reply(decision);
    this.requests.delete(requestId);
    const resolved = (d: Decision | null) => this.emit({ t: 'request.resolved', requestId, decision: d, by: { kind: 'host' } }, { turnId: r.turnId });
    if (r.provider) {
      r.provider.resolve(providerAnswer);
      resolved(decision);
    } else if (r.kind === 'permission') {
      let outcome: RequestPermissionOutcome;
      try {
        outcome = permissionOutcome(r.options ?? [], decision);
      } catch (e) {
        // A decision that picks nothing offered is answered as a deny, and said so.
        const deny = permissionOutcome(r.options ?? [], { kind: 'deny' });
        r.answer({ outcome: deny });
        resolved({ kind: 'deny', message: (e as Error).message });
        throw new Error(`request ${requestId}: ${(e as Error).message}; answered as a deny`);
      }
      r.answer({ outcome });
      resolved(decision);
    } else if (r.elicitationMode === 'url') {
      if (decision.kind === 'allow_once') {
        r.answer({ action: 'accept' });
        resolved(decision);
      } else if (decision.kind === 'deny') {
        r.answer({ action: 'decline' });
        resolved(decision);
      } else {
        r.answer({ action: 'decline' });
        resolved({ kind: 'deny', message: `a ${decision.kind} decision is not valid for a URL elicitation` });
        throw new Error(`request ${requestId}: a ${decision.kind} decision is not valid for a URL elicitation; answered as a decline`);
      }
    } else {
      let answer: CreateElicitationResponse;
      if (decision.kind === 'answer') answer = { action: 'accept', content: elicitationContent(r.properties ?? {}, decision.answers) };
      else if (decision.kind === 'native' && decision.payload && typeof decision.payload === 'object' && typeof (decision.payload as { action?: unknown }).action === 'string') answer = decision.payload as CreateElicitationResponse;
      else if (decision.kind === 'deny') answer = { action: 'decline' };
      else {
        r.answer({ action: 'decline' });
        resolved({ kind: 'deny', message: `a ${decision.kind} decision is no answer to a question` });
        throw new Error(`request ${requestId}: a ${decision.kind} decision is no answer to a question; answered as a decline`);
      }
      r.answer(answer);
      resolved(decision);
    }
    if (decision.kind === 'deny' && decision.interruptTurn) await this.interrupt(r.turnId);
  }

  async close(reason: string): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.bodies.clear();
    this.fx.reset();
    this.wake?.();
    // A prompt the agent has not answered (a stale one, or the running turn's, cancelled below) outlives
    // the session: the adapter keeps it, so that the id is not loaded again while it runs.
    const running = this.unanswered();
    const t = this.turn;
    if (t && !t.done) {
      this.cancelRequests(t.turnId);
      if (!this.link.gone) void this.link.notify('session/cancel', { sessionId: this.sessionId }).catch(() => undefined);
      this.finish(t, 'interrupted', { code: 'session_closed', retryable: false, message: reason });
    }
    this.link.forget(this, running);
    if (this.link.closes && !this.link.gone) await this.link.request('session/close', { sessionId: this.sessionId }, 5_000).catch(() => undefined);
    this.queue.close();
  }

  /** The agent process is gone: a running turn's outcome is unknown, and the session ends. */
  lost(reason: string): void {
    const t = this.turn;
    if (t && !t.done) {
      for (const [id, r] of this.requests) if (r.turnId === t.turnId) this.dropRequest(id);
      this.finish(t, 'ambiguous', { code: 'agent_exited', retryable: false, message: reason });
    }
    this.closed = true;
    this.bodies.clear();
    this.fx.reset();
    this.wake?.();
    this.queue.close();
  }

  /** `end`: why the agent says the turn ended (`turnOutcome`); else an interrupt is `interrupted`, a failure `failed` (HC-11). */
  private finish(t: Turn, status: BodyOf<'turn.completed'>['status'], error?: BodyOf<'turn.completed'>['error'], end?: TurnEnd): void {
    if (t.done) return;
    t.done = true;
    if (status === 'interrupted') this.children.interrupt(t.turnId);
    if (t.cancelTimer) clearTimeout(t.cancelTimer);
    this.endMessage(t);
    this.cancelRequests(t.turnId);
    // Items the agent never finished: closed, so the turn's stream is whole (HC-1).
    for (const [itemId, s] of t.items) {
      this.emit({ t: 'item.completed', item: { ...s.item, status: 'skipped' } }, { turnId: t.turnId, itemId });
      if (this.link.flavor.compaction(s.view)) {
        this.emit(
          { t: 'session.compacted', scope: 'context', status: 'failed', compactionId: `compaction:${itemId}`, error: error?.message ?? `compaction ${status}` },
          { turnId: t.turnId },
        );
      }
    }
    t.items.clear();
    // An input the model may not have read took its preface with it.
    if (!t.consumed) this.memo.reset();
    const words = t.lastWords.trim();
    if (status === 'completed' && words) this.emit({ t: 'text.snapshot', text: words, final: true }, { turnId: t.turnId });
    const body: BodyOf<'turn.completed'> = { t: 'turn.completed', turnId: t.turnId, status };
    if (t.usage !== undefined) body.usage = t.usage;
    if (error && status !== 'completed') body.error = error;
    const ended: TurnEnd | undefined = end ?? (status === 'interrupted' ? { reason: 'interrupted' } : status === 'failed' ? { reason: 'failed' } : undefined);
    if (ended) body.end = ended;
    this.emit(body, { turnId: t.turnId });
    if (this.turn === t) this.turn = undefined;
  }

  /** The agent took the turn's inputs: it answered or said something about the prompt. */
  private consume(t: Turn): void {
    if (t.consumed || t.done) return;
    t.consumed = true;
    if (t.inputIds.length) this.emit({ t: 'input.consumed', inputIds: t.inputIds, turnId: t.turnId }, { turnId: t.turnId });
  }

  // ---- what the agent sends -----------------------------------------------------

  async activity(request: ActivityControl): Promise<ActivityReply> {
    if (this.link.flavor.name !== 'grok') return { state: 'unsupported' };
    if (this.link.gone || this.stale || this.closed) return { state: 'gone' };
    const job = this.jobs.target(request.itemId, request.turnId);
    const child = this.children.target(request.itemId, request.turnId);
    const target = job ?? child;
    if (!target || (job && child)) return { state: 'gone' };
    const route = job ? '_x.ai/task/kill' : '_x.ai/subagent/cancel';
    let support = this.routes.get(route);
    if (!support) {
      // Orca's Grok dialect probes with no session or target. A parameter error distinguishes
      // a known route from method-not-found. No job can be selected by the probe.
      support = this.link.request(route, {}, 3500).then(() => false, e => {
        if (e?.code === -32602) return true;
        if (e?.code !== -32601) this.routes.delete(route);
        return false;
      });
      this.routes.set(route, support);
    }
    if (!await support) return { state: 'unsupported' };
    const live = job ? this.jobs.target(request.itemId, request.turnId) : this.children.target(request.itemId, request.turnId);
    if (target.launch !== live?.launch || this.closed) return { state: 'gone' };
    return this.controls.run(target.launch, request, { stop: true }, async () => {
      const params = job ? { taskId: job.id } : { subagentId: target.id };
      const raw = obj(await this.link.request(route, { sessionId: this.id, ...params }, 7500));
      if (raw?.error) return { state: 'refused' };
      const r = obj(raw?.result);
      if (job) {
        if (!r || r.taskId !== job.id) return { state: 'unconfirmed' };
        if (r.outcome === 'killed') { job.finish('killed'); return { state: 'stopped' }; }
        if (r.outcome === 'already_exited') { job.finish('completed'); return { state: 'gone' }; }
        return { state: r.outcome === 'not_found' ? 'gone' : 'unconfirmed' };
      }
      if (!child || !r || r.subagentId !== child.id || typeof r.cancelled !== 'boolean') return { state: 'unconfirmed' };
      const outcome = obj(r.outcome);
      if (outcome?.kind === 'not_found') return { state: 'gone' };
      if (outcome?.kind === 'already_finished') {
        if (typeof outcome.status !== 'string') return { state: 'unconfirmed' };
        child.finish(outcome.status);
        return { state: 'gone' };
      }
      if (!r.cancelled && outcome?.kind !== 'cancelled') return { state: 'refused' };
      child.finish('killed');
      return { state: 'stopped' };
    });
  }

  childUpdate(params: unknown): void {
    const provider = this.link.flavor.name;
    if (this.closed || this.stale || (provider !== 'agy' && !isOpenCode(provider))) return;
    this.children.report(this.id, params, this.turn?.turnId, provider);
  }

  /** Extensions can arrive between two prompts. Never append a replayed child to the live turn. */
  private activityNotification(u: Fields, turnId?: string): boolean {
    if (this.link.flavor.name !== 'grok') return false;
    if (this.jobs.notification(u, turnId)) return true;
    const event = u.sessionUpdate;
    if (event !== 'subagent_spawned' && event !== 'subagent_progress' && event !== 'subagent_finished') return false;
    this.children.report(this.id, { type: 'status', rootSessionId: this.id, childSessionId: u.subagent_id,
      label: u.description ?? u.subagent_type, tokens: u.tokens_used,
      state: event === 'subagent_finished' ? u.status : 'running', output: u.output, error: u.error }, turnId, 'grok');
    return true;
  }

  /**
   * A `session/update`: an event of the running turn, else (a load's replay, advertisements between
   * turns) only what the session knows; while a stale prompt holds the session, `native` (no turn's).
   */
  update(n: SessionNotification): void {
    const u = n?.update as (SessionNotification['update'] & Record<string, unknown>) | undefined;
    if (u && typeof u === 'object' && !this.closed && this.history) {
      this.history.append(n);
      if (!['available_commands_update', 'current_mode_update', 'config_option_update'].includes(u.sessionUpdate)) return;
    }
    if (!u || typeof u !== 'object' || this.closed || obj(n._meta)?.isReplay === true || obj(u._meta)?.isReplay === true) return;
    if (!this.stale && this.activityNotification(u, this.turn?.turnId)) return;
    // ACP sends the same usage_update on model changes between turns (including agy).
    // A replay or a child must never replace the active session's meter.
    if (!this.stale && n.sessionId === this.sessionId && u.sessionUpdate === 'usage_update') {
      const used = natural(u.used);
      const limit = natural(u.size);
      if (used !== undefined && limit) this.emit(
        { t: 'usage', usage: {}, context: { used, limit, limitSource: 'harness', updatedAt: Date.now() } },
        { ...(this.turn ? { turnId: this.turn.turnId } : {}), level: 'debug', audience: 'internal' },
      );
    }
    const total = natural(obj(n._meta)?.totalTokens);
    if (this.turn && this.link.flavor.name === 'grok' && total) this.turn.usage = { ...obj(this.turn.usage), used: total };
    switch (u.sessionUpdate) {
      case 'available_commands_update':
        this.link.learned({ commands: (u.availableCommands as AcpCommand[]) ?? [] });
        return;
      case 'current_mode_update':
        if (this.link.flavor.name === 'pi' && !this.mode.available.length && this.choices.some(c => c.kind === 'effort')) return;
        this.mode.current = u.currentModeId as string;
        return;
      case 'config_option_update':
        this.configure(u.configOptions);
        return;
      case 'session_info_update': {
        const kiro = obj(obj(u._meta)?.kiro);
        if (this.link.steering === 'kiro' && n.sessionId === this.sessionId && !this.stale && this.turn && !this.turn.done)
          this.turn.receipts?.kiroUpdate(kiro);
        const percent = kiro?.usagePercentage ?? obj(kiro?.contextUsage)?.usagePercentage;
        if (this.turn && this.link.flavor.name === 'kiro' && typeof percent === 'number' && percent >= 0 && percent <= 100)
          this.turn.usage = { ...obj(this.turn.usage), usagePercentage: percent };
        return;
      }
    }
    if (this.link.flavor.name === 'fx' && n.sessionId === this.sessionId && u.sessionUpdate === 'tool_call_update' &&
        typeof u.toolCallId === 'string' && !this.turn?.items.has(u.toolCallId)) {
      const text = resultText(u.content, u.rawOutput);
      if (text && this.fx.update(u.toolCallId, text, (item, turnId) => {
        this.emit({ t: 'item.completed', item }, { itemId: item.itemId, turnId });
      })) return;
    }
    if (this.stale) return this.native(u);
    if (this.link.flavor.name === 'agy') {
      if ((u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update') && this.children.routeTool(u)) return;
    }
    const t = this.turn;
    if (!t || t.done) return;
    this.consume(t);
    const at = { turnId: t.turnId };
    switch (u.sessionUpdate) {
      case 'agent_message_chunk': {
        const c = u.content as { type: string; text?: string };
        if (c.type !== 'text' || typeof c.text !== 'string') return this.native(u, t.turnId);
        const messageId = typeof u.messageId === 'string' ? u.messageId : undefined;
        if (t.msg && messageId !== undefined && t.msg.messageId !== undefined && messageId !== t.msg.messageId) {
          this.endMessage(t);
          if (t.lastWords) t.lastWords += '\n\n';
        }
        t.msg ??= { text: '', ...(messageId !== undefined ? { messageId } : {}) };
        t.msg.text += c.text;
        t.lastWords += c.text;
        this.emit({ t: 'text.delta', delta: c.text, stream: 'answer' }, at);
        return;
      }
      case 'agent_thought_chunk': {
        const c = u.content as { type: string; text?: string };
        if (c.type !== 'text' || typeof c.text !== 'string') return this.native(u, t.turnId);
        this.emit({ t: 'text.delta', delta: c.text, stream: 'reasoning' }, at);
        return;
      }
      case 'user_message_chunk':
        return;
      case 'tool_call':
      case 'tool_call_update':
        if (typeof u.toolCallId !== 'string' || !u.toolCallId) return this.native(u, t.turnId);
        return this.toolCall(t, u as unknown as ToolUpdate);
      case 'plan': {
        const entries = (Array.isArray(u.entries) ? (u.entries as { content?: unknown; status?: unknown }[]) : []).filter((e): e is { content: string; status: unknown } => typeof e?.content === 'string');
        this.emit({ t: 'plan.updated', steps: entries.map((e) => ({ text: e.content, status: e.status === 'completed' ? 'completed' : e.status === 'in_progress' ? 'in_progress' : 'pending' })) }, at);
        return;
      }
      case 'usage_update':
        t.usage = { used: u.used, size: u.size, ...(u.cost ? { cost: u.cost } : {}) };
        return;
      default:
        return this.native(u, t.turnId);
    }
  }

  private native(u: { sessionUpdate?: unknown }, turnId?: string): void {
    this.emit({ t: 'native', name: `acp/session_update/${String(u.sessionUpdate)}` }, { ...(turnId ? { turnId } : {}), native: u });
  }

  /** The message being written ends (a tool call, another message, the turn's end): its text as a snapshot. */
  private endMessage(t: Turn): void {
    const m = t.msg;
    t.msg = undefined;
    if (m?.text) this.emit({ t: 'text.snapshot', text: m.text, final: false }, { turnId: t.turnId });
  }

  private toolCall(t: Turn, u: ToolUpdate): void {
    const id = u.toolCallId;
    const at = { turnId: t.turnId, itemId: id };
    let s = t.items.get(id);
    const first = !s;
    if (!s) {
      this.endMessage(t);
      t.lastWords = '';
      const view: AcpToolCallView = { toolCallId: id };
      s = { view, item: { itemId: id, type: 'tool', title: id, status: 'running' } };
      t.items.set(id, s);
    }
    const v = s.view;
    if (typeof u.title === 'string') v.title = u.title;
    if (typeof u.name === 'string') v.name = u.name;
    if (typeof u.kind === 'string') v.kind = u.kind;
    const agy = this.link.flavor.name === 'agy';
    if (agy && v.name === 'run_command') v.kind = 'execute';
    if (u.rawInput !== undefined) v.rawInput = agy ? agyFields(u.rawInput) : u.rawInput;
    if (u._meta && typeof u._meta === 'object') v.meta = u._meta as Record<string, unknown>;
    if (!agy && this.link.flavor.name !== 'generic') normalizeCall(this.link.flavor.name, v);
    // The agent compacting its context (on its own too) may drop what the model was shown (ID-2).
    if (this.link.flavor.compaction(v)) this.memo.reset();
    const tool = this.link.flavor.mcpTool(v);
    const sub = !tool && this.link.flavor.subagent(v);
    const label = tool ? `${tool.server}.${tool.name}` : undefined;
    const title = label ? (v.title && v.title !== v.name && !v.title.startsWith('mcp__') ? `${label}: ${v.title}` : label) : (v.title ?? id);
    const summary = inputSummary(v.rawInput, u.locations ?? null);
    const toolName = (v.meta?.claudeCode as { toolName?: string } | undefined)?.toolName ?? v.name;
    const workflow = v.kind === 'workflow' || ['Workflow', 'swarm', 'run_workflow'].includes(toolName ?? '') || (!toolName && /^Workflow\b/.test(v.title ?? ''));
    const startDetail = sub ? inlineAgentDetail(v.rawInput, workflow) : detailOf(v, u.locations ?? null, undefined, undefined, false);
    s.item = {
      ...s.item,
      type: itemTypeOf(v, tool, sub),
      title,
      ...(summary ? { inputSummary: summary } : {}),
      ...(tool ? { tool } : {}),
      ...(startDetail ? { detail: startDetail } : {}),
    };
    const isCompaction = this.link.flavor.compaction(v);
    if (first) {
      if (this.link.flavor.name === 'fx') this.fx.forget(id);
      s.item = this.bodies.describe(s.item, v.rawInput);
      this.emit({ t: 'item.started', item: { ...s.item, status: 'running' } }, at);
      if (isCompaction) this.emit({ t: 'session.compacted', scope: 'context', status: 'running', compactionId: `compaction:${id}` }, { turnId: t.turnId });
    }
    const files = diffFiles(u.content);
    if (files.length) {
      s.pendingDiff = files;
      s.pendingContent = u.content;
    }
    const status = itemStatus(u.status ?? undefined);
    if (status === 'running') {
      const r = resultOf(u.content, undefined, false);
      if (!first && r) this.emit({ t: 'item.progress', itemId: id, text: r.preview.split('\n').at(-1) ?? '' }, at);
      return;
    }
    const content = resultText(u.content, undefined);
    const raw = agy ? agyOutput(u.rawOutput) : normalizeOutput(this.link.flavor.name, v, u.rawOutput, content);
    const output = content ?? resultText(undefined, str(obj(raw)?.stdout) ?? raw);
    const diffContent = files.length ? u.content : s.pendingContent;
    const completeDetail = sub && !workflow && s.item.detail?.kind === 'subagent'
      ? this.children.attach(s.item.detail, u.rawOutput, id, t.turnId)
      : sub ? s.item.detail : detailOf(v, u.locations ?? null, diffContent, undefined, status !== 'failed') ?? s.item.detail;
    const execution = s.item.type === 'command' ? commandExecution(agy ? u.rawOutput : raw) : undefined;
    if (execution) s.item.execution = execution;
    const doneFiles = status === 'completed' ? (files.length ? files : (s.pendingDiff ?? [])) : [];
    t.items.delete(id);
    const item = { ...s.item, status, ...(completeDetail ? { detail: completeDetail } : {}) };
    const described = this.link.flavor.name === 'fx' && sub && output
      ? this.fx.complete(item, v.rawInput, output, t.turnId)
      : this.bodies.describe(item, v.rawInput, output);
    const completed = this.jobs.tool(this.link.flavor.name, described, u.rawOutput, t.turnId);
    this.emit({ t: 'item.completed', item: completed }, at);
    if (status === 'completed' && s.item.type === 'file_change' && this.itemDiffListeners.size > 0) {
      const patches = extractAcpFilePatches(v.kind, diffContent);
      const captured: CapturedItemDiff = {
        itemId: id,
        turnId: t.turnId,
        ts: Date.now(),
        files: patches,
        ...(patches.length === 0 ? { reason: 'no_content' } : {}),
      };
      for (const cb of this.itemDiffListeners) {
        try {
          cb(captured);
        } catch {
          // listener errors never disrupt the session stream
        }
      }
    }
    if (doneFiles.length) {
      const turnDiff = (t.diff ??= new Map<string, { added: number; removed: number }>());
      let moved = false;
      for (const f of doneFiles) {
        const was = turnDiff.get(f.path);
        turnDiff.set(f.path, { added: (was?.added ?? 0) + f.added, removed: (was?.removed ?? 0) + f.removed });
        if (!was || f.added || f.removed) moved = true;
      }
      if (moved) this.emit({ t: 'diff.updated', files: [...turnDiff].slice(0, 500).map(([path, c]) => ({ path, ...c })) }, { turnId: t.turnId });
    }
    if (isCompaction) {
      this.emit(
        {
          t: 'session.compacted',
          scope: 'context',
          status: status === 'failed' ? 'failed' : 'completed',
          compactionId: `compaction:${id}`,
          ...(status === 'failed' && completed.result?.preview ? { error: completed.result.preview.slice(0, 300) } : {}),
        },
        { turnId: t.turnId },
      );
    }
  }

  /** `session/request_permission`: a request of the running turn; outside one it is answered cancelled. */
  get prompting(): boolean { return !!this.turn && !this.turn.done && !this.closed; }

  private ask(ask: AgentQuestion, signal: AbortSignal, itemId?: string): Promise<unknown> {
    const t = this.turn;
    if (!t || !this.prompting || signal.aborted) return Promise.resolve(ask.reply());
    this.consume(t);
    const requestId = 'acp-question-' + ++this.nextRequest;
    return new Promise(resolve => {
      this.requests.set(requestId, { requestId, turnId: t.turnId, kind: 'provider',
        provider: { ask, resolve }, answer: () => resolve(ask.reply()) });
      this.emit({ t: 'request.opened', requestId, kind: 'question', title: ask.caption,
        questions: ask.questions, risk: {}, allowedDecisions: ['answer', 'deny'], allowAlways: false, defaultDeny: false },
      { turnId: t.turnId, ...(itemId ? { itemId } : {}) });
      signal.addEventListener('abort', () => this.dropRequest(requestId), { once: true });
    });
  }

  extension(method: string, p: Fields, signal: AbortSignal): unknown {
    const provider = this.link.flavor.name;
    if (!this.prompting || signal.aborted) return cancelled(provider);
    if (method === 'cursor/ask_question' || method === 'x.ai/ask_user_question') {
      const ask = readQuestion(provider, p, false);
      return ask ? this.ask(ask, signal, str(p.toolCallId)) : cancelled(provider);
    }
    if (method === 'x.ai/mcp/elicit') return this.elicitation({ ...p, mode: p.mode ?? 'form' } as Parameters<AcpSession['elicitation']>[0], signal);
    if (method === 'cursor/create_plan' || method === 'x.ai/exit_plan_mode') {
      const plan = str(p.plan) ?? str(p.overview) ?? str(p.planContent);
      if (plan) this.emit({ t: 'plan.updated', steps: [{ text: plan, status: 'pending' }] }, { turnId: this.turn!.turnId });
      return method === 'cursor/create_plan' ? { outcome: { outcome: 'accepted' } } :
        { outcome: 'abandoned', feedback: 'Plan displayed. Wait for the user to confirm the next step.' };
    }
    if (method === 'cursor/update_todos' && Array.isArray(p.todos)) {
      const steps = p.todos.flatMap(v => {
        const row = obj(v);
        const text = str(row?.content ?? row?.text);
        return text ? [{ text, status: row?.status === 'completed' ? 'completed' as const :
          row?.status === 'in_progress' ? 'in_progress' as const : 'pending' as const }] : [];
      });
      if (steps.length) this.emit({ t: 'plan.updated', steps }, { turnId: this.turn!.turnId });
    }
    return {};
  }

  permission(p: { toolCall: ToolUpdate; options: PermissionOption[] }, signal: AbortSignal): Promise<{ outcome: RequestPermissionOutcome }> {
    const t = this.turn;
    if (!t || t.done || this.closed || signal.aborted) return Promise.resolve({ outcome: { outcome: 'cancelled' } });
    this.consume(t);
    // The tool call it is about, if the agent did not announce it before asking.
    const ask = readQuestion(this.link.flavor.name, p, true);
    if (ask) return this.ask(ask, signal, p.toolCall?.toolCallId) as Promise<{ outcome: RequestPermissionOutcome }>;
    if (p.toolCall?.toolCallId && !t.items.has(p.toolCall.toolCallId)) this.toolCall(t, { ...p.toolCall, status: p.toolCall.status ?? 'pending' });
    const requestId = `acp-permission-${++this.nextRequest}`;
    const kind = p.toolCall?.kind ?? t.items.get(p.toolCall?.toolCallId)?.view.kind;
    const options = Array.isArray(p.options) ? p.options : [];
    const always = options.filter((o) => o.kind === 'allow_always' || o.kind === 'reject_always');
    const preview = inputSummary(p.toolCall?.rawInput, p.toolCall?.locations ?? null);
    return new Promise((resolve) => {
      this.requests.set(requestId, { requestId, turnId: t.turnId, kind: 'permission', options, answer: (v) => resolve(v as { outcome: RequestPermissionOutcome }) });
      this.emit(
        {
          t: 'request.opened',
          requestId,
          kind: permissionKind(kind),
          title: p.toolCall?.title ?? t.items.get(p.toolCall?.toolCallId)?.view.title ?? 'Permission requested',
          risk: riskOf(kind),
          ...(preview ? { inputPreview: preview } : {}),
          ...(always.length ? { suggestions: always.map((o) => ({ optionId: o.optionId, name: o.name, kind: o.kind })) } : {}),
          allowedDecisions: permissionDecisions(options),
          allowAlways: options.some((o) => o.kind === 'allow_always'),
          defaultDeny: true,
        },
        { turnId: t.turnId, ...(p.toolCall?.toolCallId ? { itemId: p.toolCall.toolCallId } : {}) },
      );
      // The agent withdrew it (`$/cancel_request`).
      signal.addEventListener('abort', () => this.dropRequest(requestId), { once: true });
    });
  }

  /** `elicitation/create` in form or url mode: a question or URL confirmation of the running turn; anything else is declined. */
  elicitation(
    p: { mode?: string; message?: string; url?: string; elicitationId?: string; requestedSchema?: AcpElicitationForm['requestedSchema'] },
    signal: AbortSignal,
  ): Promise<CreateElicitationResponse> {
    const t = this.turn;
    if (!t || t.done || this.closed || signal.aborted) return Promise.resolve({ action: 'cancel' });
    if (p.mode === 'url') {
      if (typeof p.url !== 'string' || !p.url.trim()) {
        this.notice('other', 'declined a URL elicitation with no URL');
        return Promise.resolve({ action: 'decline' });
      }
      // eslint-disable-next-line no-control-regex
      if (p.url.length > 4096 || /[\x00-\x1f\x7f]/.test(p.url)) {
        this.notice('other', 'declined a URL elicitation with an invalid or oversized URL');
        return Promise.resolve({ action: 'decline' });
      }
      let parsed: URL;
      try {
        parsed = new URL(p.url);
      } catch {
        this.notice('other', 'declined a URL elicitation with a malformed URL');
        return Promise.resolve({ action: 'decline' });
      }
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        this.notice('other', `declined a URL elicitation with unsupported scheme ${JSON.stringify(parsed.protocol)}`);
        return Promise.resolve({ action: 'decline' });
      }
      if (parsed.username || parsed.password) {
        this.notice('other', 'declined a URL elicitation containing credentials');
        return Promise.resolve({ action: 'decline' });
      }
      this.consume(t);
      const message = cleanText(p.message);
      const host = parsed.host || parsed.hostname;
      const suffix = host ? ` (${host})` : '';
      const head = message ? clipText(message, Math.max(1, 200 - suffix.length)) : 'Open URL';
      const title = `${head}${suffix}`;
      const safeUrl = clipText(parsed.href, 700);
      const inputPreview = message ? `${safeUrl}\n${clipText(message, 290)}` : safeUrl;
      const requestId = `acp-elicitation-${++this.nextRequest}`;
      return new Promise((resolve) => {
        this.requests.set(requestId, {
          requestId,
          turnId: t.turnId,
          kind: 'elicitation',
          elicitationMode: 'url',
          answer: (v) => resolve(v as CreateElicitationResponse),
        });
        this.emit(
          {
            t: 'request.opened',
            requestId,
            kind: 'elicitation',
            title,
            inputPreview,
            risk: { network: true },
            allowedDecisions: ['allow_once', 'deny'],
            allowAlways: false,
            defaultDeny: true,
          },
          { turnId: t.turnId },
        );
        signal.addEventListener('abort', () => this.dropRequest(requestId), { once: true });
      });
    }
    if (p.mode !== 'form' || !p.requestedSchema) {
      this.notice('other', `declined an elicitation of mode ${JSON.stringify(p.mode)}: only form and url modes are supported`);
      return Promise.resolve({ action: 'decline' });
    }
    this.consume(t);
    const form: AcpElicitationForm = { message: p.message ?? '', requestedSchema: p.requestedSchema };
    const requestId = `acp-question-${++this.nextRequest}`;
    return new Promise((resolve) => {
      this.requests.set(requestId, { requestId, turnId: t.turnId, kind: 'elicitation', elicitationMode: 'form', properties: form.requestedSchema.properties ?? {}, answer: (v) => resolve(v as CreateElicitationResponse) });
      // The agent asks its user: a `question` (as Codex's `requestUserInput`), which the host asks
      // the turn's person and never approves for them; `elicitation` is an MCP server's ask.
      const questions = this.link.flavor.elicitationQuestions(form).map((q) => {
        if (q.secret && q.defaultAnswer !== undefined) {
          const { defaultAnswer: _dropped, ...rest } = q;
          return rest;
        }
        return q;
      });
      this.emit(
        {
          t: 'request.opened',
          requestId,
          kind: 'question',
          title: form.message || form.requestedSchema.title || 'The agent asks',
          risk: {},
          questions,
          allowedDecisions: ['answer', 'deny', 'native'],
          allowAlways: false,
          defaultDeny: false,
        },
        { turnId: t.turnId },
      );
      signal.addEventListener('abort', () => this.dropRequest(requestId), { once: true });
    });
  }

  /** Answer every open request of the turn cancelled (`request.resolved` by `runtime_cancelled`). */
  private cancelRequests(turnId: string): void {
    for (const [id, r] of [...this.requests]) {
      if (r.turnId !== turnId) continue;
      this.requests.delete(id);
      r.answer(r.kind === 'permission' ? { outcome: { outcome: 'cancelled' } } : { action: 'cancel' });
      this.emit({ t: 'request.resolved', requestId: id, decision: null, by: 'runtime_cancelled' }, { turnId });
    }
  }

  /** The agent no longer waits for a request (it withdrew it, or is gone): resolved by `runtime_cancelled`, nothing to answer. */
  private dropRequest(requestId: string): void {
    const r = this.requests.get(requestId);
    if (!r) return;
    this.requests.delete(requestId);
    r.answer(r.kind === 'permission' ? { outcome: { outcome: 'cancelled' } } : { action: 'cancel' });
    this.emit({ t: 'request.resolved', requestId, decision: null, by: 'runtime_cancelled' }, { turnId: r.turnId });
  }
}

/** `tool_call` and `tool_call_update` as one shape (all but the id optional). */
interface ToolUpdate {
  toolCallId: string;
  title?: string | null;
  name?: string | null;
  kind?: string | null;
  status?: string | null;
  content?: ToolCallContent[] | null;
  locations?: { path: string }[] | null;
  rawInput?: unknown;
  rawOutput?: unknown;
  _meta?: unknown;
}
