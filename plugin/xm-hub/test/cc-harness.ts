import { randomUUID } from 'node:crypto';
import type { Decision, HarnessAdapter, HarnessCaps, HarnessEvent, HarnessOpenArgs, HarnessSession, InputRecord, RunSpec, SteerResult } from '@agents-io/protocol';
import { AsyncQueue, fakeHarnessCaps } from '@agents-io/testkit';

/*
 * A harness that emits what the Claude Code adapter (`harness/claude-code`) emits in the same
 * situations, written by hand after real turns of the CLI driven through an xm hub (the shapes and
 * their order, never recorded data). Where it differs from the FakeHarness, and why it matters here:
 *
 * - Envelopes as the adapter sets them: steps `detail` / `commentary` with the tool use's id as
 *   `itemId` (a subagent's own steps and text with `parentItemId`), reasoning `detail`, the CLI's own
 *   messages it maps to nothing as `native` bodies (`debug`, `internal`, durable: a thinking block, a
 *   rate limit report, the init; the log's seq jumps between the events a client is sent), one more
 *   of them after the turn ended, `usage` an event of its own, `diff.updated` after a file change.
 * - An approval: the step starts first, then `request.opened` with the same `itemId`, an
 *   `inputPreview` of what is approved (the command and what it says it does; a write's path, relative
 *   to the working directory, and the head of what it writes), `risk`, `[allow_once, allow_session,
 *   deny]`, `allowAlways`, and the CLI's own suggestions (a rule for a settings file on disk, a mode)
 *   only in `native`, with the tool and its input. A denied step completes `declined` with the
 *   denial's message as its result, as the CLI hands it to the model.
 * - Text: a non-final snapshot per assistant message (that message's text only), then a final one
 *   with the last message's text; interrupted, a durable non-final snapshot of what was written.
 * - A question (AskUserQuestion) inside a step of its own, ids `"0"`, `"1"`…, never secret.
 * - Steering between tool calls (`tool_boundary`); a failed request to the model as the CLI's own
 *   words in a non-final snapshot and an error on `turn.completed` (no notice).
 *
 * The script (`ccScript`) picks a scene from the message: `run <command>`, `write <path>`, `opaque
 * <command>` (an approval whose `native` does not say the tool, as another harness's), `question`,
 * `subagent`, `long` (waits for a steer at its tool's end), `fail`, `fail huge` (a 5 MiB error),
 * `slow` (runs until interrupted), `huge` (a 5 MiB answer), `big plan` (a 5 MiB plan),
 * `steps <n>`, `stream <n>`; anything else is an echo.
 */

export const ccCaps: HarnessCaps = { ...fakeHarnessCaps, steer: 'tool_boundary', cancelQueued: true, resume: true };

type Body = HarnessEvent['body'];
type Envelope = Partial<Omit<HarnessEvent, 'body'>>;

/** What the CLI tells the model when a person denies a tool without a word. */
export const DEFAULT_DENY = 'The user doesn\'t want to proceed with this tool use. The tool use was rejected.';

/** A failure the CLI reports for a turn (an API error). */
export class CcFailure extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly retryable = false,
  ) {
    super(message);
  }
}

export interface CcTurn {
  turnId: string;
  inputs: InputRecord[];
  signal: AbortSignal;
  /** An event with the adapter's level, audience and durability for its body, over `envelope`. */
  emit(body: Body, envelope?: Envelope): void;
  /** One of the CLI's own messages, as the adapter records it (a durable native event no reader outside is sent). */
  native(name: string, payload?: unknown): void;
  /** A new tool use id. */
  toolId(): string;
  waitDecision(requestId: string): Promise<Decision>;
  /** The inputs steered into the turn, once there are any (at the end of the current tool). */
  steered(): Promise<InputRecord[]>;
  /** The answer so far: on an interrupt it is kept as a durable non-final snapshot. */
  partial(text: string): void;
}

export type CcScript = (t: CcTurn) => Promise<void>;

const EPHEMERAL = new Set<Body['t']>(['text.delta', 'item.progress', 'headline']);

function levelOf(b: Body): HarnessEvent['level'] {
  switch (b.t) {
    case 'native':
      return 'debug';
    case 'session.ready':
    case 'item.started':
    case 'item.completed':
    case 'item.progress':
    case 'plan.updated':
    case 'usage':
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

export class CcShapedHarness implements HarnessAdapter {
  readonly id = 'claude-code';
  readonly sessions: CcShapedSession[] = [];
  /** What the CLI was told, by request id: an "always" here never reaches it as anything but a plain allow. */
  readonly decisions = new Map<string, Decision>();

  constructor(private readonly script: CcScript = ccScript) {}

  async probe() {
    return { version: '2.1.0', caps: ccCaps };
  }

  async open(args: HarnessOpenArgs): Promise<HarnessSession> {
    const s = new CcShapedSession(args, this.script, this.decisions);
    this.sessions.push(s);
    return s;
  }
}

export class CcShapedSession implements HarnessSession {
  readonly queue = new AsyncQueue<HarnessEvent>();
  readonly events: AsyncIterable<HarnessEvent> = this.queue;
  private readonly nid = `cc-${randomUUID()}`;
  private bound = false;
  private tools = 0;
  private pending = new Map<string, (d: Decision) => void>();
  /** The running turn; `steered`: every input steered into it, of which the script has been given the first `given`. */
  private active: { turnId: string; ctl: AbortController; steered: InputRecord[]; given: number; wake?: () => void } | undefined;

  constructor(
    readonly args: HarnessOpenArgs,
    private readonly script: CcScript,
    private readonly decisions: Map<string, Decision>,
  ) {}

  nativeId() {
    return this.nid;
  }

  private push(body: Body, extra: Envelope = {}): void {
    this.queue.push({ ts: Date.now(), level: levelOf(body), audience: audienceOf(body), durability: EPHEMERAL.has(body.t) ? 'ephemeral' : 'durable', ...extra, body });
  }

  async startTurn(turnId: string, inputs: InputRecord[], run?: RunSpec): Promise<void> {
    if (this.active) throw new Error('turn already active');
    const ctl = new AbortController();
    const a: NonNullable<CcShapedSession['active']> = { turnId, ctl, steered: [], given: 0 };
    this.active = a;
    this.push({ t: 'turn.started', turnId, inputIds: inputs.map((i) => i.inputId), replyRoute: inputs[0]?.replyRoute ?? null, run: run ?? this.args.run }, { turnId });
    if (!this.bound) {
      this.bound = true;
      this.push({ t: 'session.bound', nativeId: this.nid }, { turnId });
    }
    this.push({ t: 'native', name: 'system/init' }, { turnId, native: { type: 'system', subtype: 'init', tools: ['Bash', 'Read', 'Write', 'Agent', 'AskUserQuestion'] } });
    this.push({ t: 'session.ready', nativeId: this.nid }, { turnId });
    let partial = '';
    void (async () => {
      let status: 'completed' | 'interrupted' | 'failed' = 'completed';
      let error: { code: string; retryable: boolean; message: string } | undefined;
      try {
        await this.script({
          turnId,
          inputs,
          signal: ctl.signal,
          emit: (body, envelope) => {
            if (!ctl.signal.aborted) this.push(body, { turnId, ...envelope });
          },
          native: (name, payload) => {
            if (!ctl.signal.aborted) this.push({ t: 'native', name }, { turnId, native: payload ?? { type: name } });
          },
          toolId: () => `toolu_${String(++this.tools).padStart(2, '0')}${turnId.slice(-6)}`,
          waitDecision: (requestId) =>
            new Promise<Decision>((resolve, reject) => {
              this.pending.set(requestId, resolve);
              ctl.signal.addEventListener('abort', () => reject(new Error('interrupted')), { once: true });
            }),
          steered: () =>
            new Promise<InputRecord[]>((resolve, reject) => {
              const give = () => {
                resolve(a.steered.slice(a.given));
                a.given = a.steered.length;
              };
              if (a.steered.length > a.given) return give();
              a.wake = give;
              ctl.signal.addEventListener('abort', () => reject(new Error('interrupted')), { once: true });
            }),
          partial: (text) => {
            partial = text;
          },
        });
      } catch (e) {
        if (ctl.signal.aborted) status = 'interrupted';
        else {
          status = 'failed';
          error = e instanceof CcFailure ? { code: e.code, retryable: e.retryable, message: e.message } : { code: 'other', retryable: false, message: (e as Error).message };
        }
      }
      if (ctl.signal.aborted) status = 'interrupted';
      // Interrupted: what was written stays, as the CLI's last assistant message does.
      if (status === 'interrupted' && partial) this.push({ t: 'text.snapshot', text: partial, final: false }, { turnId });
      this.push({ t: 'usage', usage: { output_tokens: 42 } }, { turnId });
      this.push({ t: 'input.consumed', inputIds: [...inputs, ...a.steered].map((i) => i.inputId), turnId }, { turnId });
      this.push({ t: 'turn.completed', turnId, status, ...(error ? { error } : {}) }, { turnId });
      this.active = undefined;
      // The CLI's own bookkeeping after the turn ended: logged, in no turn, never a reader's.
      this.push({ t: 'native', name: 'system/command_lifecycle' }, { native: { type: 'system', subtype: 'command_lifecycle' } });
    })();
  }

  async steer(inputs: InputRecord[], expectedTurnId: string): Promise<SteerResult> {
    const a = this.active;
    if (!a) return 'no_active_turn';
    if (a.turnId !== expectedTurnId) return 'stale';
    a.steered.push(...inputs);
    a.wake?.();
    a.wake = undefined;
    return 'steered';
  }

  async cancelQueued(): Promise<void> {}

  async interrupt(turnId: string): Promise<void> {
    if (this.active?.turnId === turnId) this.active.ctl.abort();
  }

  async respond(requestId: string, decision: Decision): Promise<void> {
    this.decisions.set(requestId, decision);
    const r = this.pending.get(requestId);
    this.pending.delete(requestId);
    r?.(decision);
    // As the adapter does: every request it opened is closed in its own stream (the lane keeps the first answer).
    this.push({ t: 'request.resolved', requestId, decision, by: { kind: 'host' } }, { turnId: this.active?.turnId });
  }

  async close(): Promise<void> {
    this.active?.ctl.abort();
    this.queue.close();
  }
}

// ---- the scenes ------------------------------------------------------------------------------

const said = (inputs: InputRecord[]) => inputs.flatMap((i) => i.content).map((c) => (c.type === 'text' ? c.text : '')).join(' ');

/** Text streamed (the CLI's stream events are no events of the log); kept as the answer so far. */
function stream(t: CcTurn, text: string): void {
  let so = '';
  for (const piece of text.match(/\S+\s*/g) ?? [text]) {
    t.emit({ t: 'text.delta', stream: 'answer', delta: piece });
    t.partial((so += piece));
  }
}

/** One assistant message: its text streamed, then its snapshot, not final. */
function say(t: CcTurn, text: string): void {
  stream(t, text);
  t.emit({ t: 'text.snapshot', text, final: false });
}

/** The turn's messages, then the final snapshot: the last message's text. */
function answer(t: CcTurn, ...messages: string[]): void {
  for (const m of messages) say(t, m);
  t.emit({ t: 'text.snapshot', text: messages.at(-1)!, final: true });
}

/** Reasoning streamed, then the thinking block of the message (logged, never a reader's). */
function think(t: CcTurn): void {
  t.native('rate_limit_event', { type: 'rate_limit_event', rate_limit_info: { status: 'allowed' } });
  for (const piece of ['Let me ', 'look at ', 'this.']) t.emit({ t: 'text.delta', stream: 'reasoning', delta: piece });
  t.native('assistant/thinking', { type: 'assistant', message: { content: [{ type: 'thinking', thinking: 'Let me look at this.' }] } });
}

/**
 * A tool that needs a person's yes: `run <command>` (Bash), `write <path>` (Write, in the working
 * directory `/work`), or `opaque <command>` (a command whose `native` does not say the tool).
 */
async function approval(t: CcTurn, text: string): Promise<void> {
  const write = text.startsWith('write ');
  const opaque = text.startsWith('opaque ');
  const arg = text.slice(text.indexOf(' ') + 1).trim();
  const tool = write ? 'Write' : 'Bash';
  const path = `/work/${arg}`;
  const itemId = t.toolId();
  // Claude Code words a new description for every call, even of the same command.
  const description = `Run what was asked (${itemId})`;
  const input = write ? { file_path: path, content: 'Rivers run.\n' } : { command: arg, description };
  const inputPreview = write ? `${arg}\n+Rivers run.` : `${arg}\n# ${description}`;
  say(t, write ? 'I will write the file.' : 'I will run it.');
  const item = { itemId, type: write ? ('file_change' as const) : ('command' as const), title: `${tool}: ${write ? path : arg}`, status: 'running' as const, inputSummary: write ? path : arg };
  t.emit({ t: 'item.started', item }, { itemId });
  const requestId = randomUUID();
  const suggestions = write ? [{ type: 'setMode', mode: 'acceptEdits', destination: 'session' }] : [{ type: 'addRules', rules: [{ toolName: tool, ruleContent: arg }], behavior: 'allow', destination: 'localSettings' }];
  t.emit(
    { t: 'request.opened', requestId, kind: write ? 'file_change' : 'tool_approval', title: item.title, risk: write ? { writes: true } : { writes: true, elevated: true }, inputPreview, allowedDecisions: ['allow_once', 'allow_session', 'deny'], allowAlways: true, defaultDeny: false },
    { itemId, native: opaque ? { request: 'approve', suggestions } : { toolName: tool, input, suggestions, decisionReason: 'Path is outside the allowed working directories', blockedPath: path } },
  );
  const d = await t.waitDecision(requestId);
  if (d.kind === 'deny') {
    const message = d.message ?? DEFAULT_DENY;
    t.emit({ t: 'item.completed', item: { ...item, status: 'declined', result: { preview: message, truncated: false, isError: true } } }, { itemId, native: `Error: ${message}` });
    return answer(t, 'Understood, I left it alone.');
  }
  t.emit({ t: 'item.progress', itemId, elapsedMs: 1000 });
  const preview = write ? `created ${arg} (+1)` : 'README.md\nsrc';
  t.emit({ t: 'item.completed', item: { ...item, status: 'completed', result: { preview, truncated: false, isError: false } } }, { itemId, native: write ? { type: 'create', filePath: path, content: input.content } : { stdout: preview, stderr: '', interrupted: false } });
  if (write) t.emit({ t: 'diff.updated', files: [{ path: arg, added: 1, removed: 0 }] });
  answer(t, write ? 'The file is written.' : 'The folder has README.md and src.');
}

/** AskUserQuestion: a step of its own, around the question. */
async function question(t: CcTurn): Promise<void> {
  const itemId = t.toolId();
  const asked = { question: 'Which color?', header: 'Color', options: [{ label: 'Red', description: 'Warm' }, { label: 'Blue', description: 'Cool' }], multiSelect: false };
  const item = { itemId, type: 'tool' as const, title: 'AskUserQuestion', status: 'running' as const, inputSummary: 'Which color?' };
  t.emit({ t: 'item.started', item }, { itemId });
  const requestId = randomUUID();
  t.emit(
    { t: 'request.opened', requestId, kind: 'question', title: 'Question: Which color?', risk: {}, questions: [{ id: '0', text: asked.question, header: asked.header, options: asked.options }], allowedDecisions: ['answer', 'deny'], allowAlways: false, defaultDeny: false },
    { itemId, native: { toolName: 'AskUserQuestion', input: { questions: [asked] } } },
  );
  const d = await t.waitDecision(requestId);
  const picked = d.kind === 'answer' ? String(d.answers['0']) : undefined;
  const preview = picked ? `User has answered your questions: "Which color?"="${picked}". You can now continue with the user's answers in mind.` : DEFAULT_DENY;
  t.emit({ t: 'item.completed', item: { ...item, status: picked ? 'completed' : 'declined', result: { preview, truncated: false, isError: !picked } } }, { itemId });
  answer(t, picked ? `You picked ${picked}.` : 'No color, then.');
}

/** A subagent: its own steps and its own streamed text under the parent's item. */
async function subagent(t: CcTurn): Promise<void> {
  t.emit({ t: 'plan.updated', steps: [{ text: 'Look around', status: 'in_progress' }, { text: 'Report', status: 'pending' }] });
  const parent = t.toolId();
  const agent = { itemId: parent, type: 'subagent' as const, title: 'Agent(general-purpose): look around', status: 'running' as const, inputSummary: 'look around' };
  t.emit({ t: 'item.started', item: agent }, { itemId: parent });
  t.emit({ t: 'item.progress', itemId: parent, text: 'Running ls', elapsedMs: 300 });
  const child = t.toolId();
  const ls = { itemId: child, type: 'command' as const, title: 'Bash: ls', status: 'running' as const, inputSummary: 'ls' };
  t.emit({ t: 'item.started', item: ls }, { itemId: child, parentItemId: parent });
  t.emit({ t: 'text.delta', stream: 'answer', delta: 'subagent musing' }, { parentItemId: parent, level: 'detail' });
  t.emit({ t: 'item.completed', item: { ...ls, status: 'completed', result: { preview: 'README.md', truncated: false, isError: false } } }, { itemId: child, parentItemId: parent });
  t.emit({ t: 'item.completed', item: { ...agent, status: 'completed', result: { preview: 'Found README.md', truncated: false, isError: false } } }, { itemId: parent });
  t.emit({ t: 'plan.updated', steps: [{ text: 'Look around', status: 'completed' }, { text: 'Report', status: 'in_progress' }] });
  answer(t, 'The folder has a README.');
}

/** A tool that runs until something is steered in; the steered text ends the answer. */
async function long(t: CcTurn): Promise<void> {
  const itemId = t.toolId();
  const item = { itemId, type: 'command' as const, title: 'Bash: sleep 2', status: 'running' as const, inputSummary: 'sleep 2' };
  t.emit({ t: 'item.started', item }, { itemId });
  const more = await t.steered();
  t.emit({ t: 'item.completed', item: { ...item, status: 'completed', result: { preview: '', truncated: false, isError: false } } }, { itemId });
  answer(t, `Done, and ${said(more)}.`);
}

export const ccScript: CcScript = async (t) => {
  const text = said(t.inputs);
  think(t);
  if (text.startsWith('run ') || text.startsWith('write ') || text.startsWith('opaque ')) return approval(t, text);
  if (text.includes('question')) return question(t);
  if (text.includes('subagent')) return subagent(t);
  if (text.includes('long')) return long(t);
  if (text.includes('fail')) {
    // The CLI's own words for a failed request to the model (not the model's): the text so far, then the turn's error.
    const words = text.includes('huge') ? `API Error: ${'z'.repeat(5 * 1024 * 1024)}` : 'API Error: the model was not found';
    if (!text.includes('huge')) t.emit({ t: 'text.snapshot', text: words, final: false }, { native: { type: 'assistant', error: 'model_not_found', is_api_error_message: true } });
    throw new CcFailure('api_error', words);
  }
  if (text.includes('big plan')) {
    t.emit({ t: 'plan.updated', steps: Array.from({ length: 50_000 }, (_, i) => ({ text: `step ${i} ${'p'.repeat(100)}`, status: 'pending' as const })) });
    return answer(t, 'Planned.');
  }
  if (text.includes('slow')) {
    stream(t, 'counting 1 2 3');
    await new Promise((_, reject) => t.signal.addEventListener('abort', () => reject(new Error('interrupted')), { once: true }));
  }
  if (text.includes('huge')) return void t.emit({ t: 'text.snapshot', text: 'y'.repeat(5 * 1024 * 1024), final: true });
  const steps = /^steps (\d+)$/.exec(text);
  if (steps) {
    for (let i = 0; i < Number(steps[1]); i++) {
      const itemId = t.toolId();
      const item = { itemId, type: 'tool' as const, title: `Read: /work/f${i}.txt`, status: 'running' as const, inputSummary: `/work/f${i}.txt` };
      t.emit({ t: 'item.started', item }, { itemId });
      t.native('assistant');
      t.emit({ t: 'item.completed', item: { ...item, status: 'completed', result: { preview: `line ${i}`, truncated: false, isError: false } } }, { itemId });
    }
    return answer(t, `Read ${steps[1]} files.`);
  }
  const many = /^stream (\d+)$/.exec(text);
  if (many) {
    for (let i = 0; i < Number(many[1]); i++) t.emit({ t: 'text.delta', stream: 'answer', delta: `w${i} ` });
    const itemId = t.toolId();
    const item = { itemId, type: 'tool' as const, title: 'Read: /work/a.txt', status: 'running' as const, inputSummary: '/work/a.txt' };
    t.emit({ t: 'item.started', item }, { itemId });
    for (let j = 1; j <= 5; j++) t.emit({ t: 'item.progress', itemId, text: `read ${j}/5`, elapsedMs: j * 100 });
    t.emit({ t: 'item.completed', item: { ...item, status: 'completed', result: { preview: 'a', truncated: false, isError: false } } }, { itemId });
    return answer(t, 'Streamed.');
  }
  answer(t, `echo: ${text}`);
};
