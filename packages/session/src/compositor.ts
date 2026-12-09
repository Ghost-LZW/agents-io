import {
  routeKey,
  type BodyOf,
  type AckState,
  type ChannelAdapter,
  type ChannelCaps,
  type DecisionKind,
  type ItemSummary,
  type ProgressStep,
  type ProgressView,
  type RenderedMessage,
  type ReplyRoute,
  type SessionEvent,
  type Tier,
} from '@agents-io/protocol';
import type { Hub, Subscription } from './hub.js';
import { actionId, interruptActionId } from './ingress.js';
import { QUESTION_KEY, questionActionId, questionPrompt, type QuestionData } from './question.js';
import { sanitizeOutboxPreview, type Outbox } from './outbox.js';

/** What one turn looks like to a rendering end. */
export interface TurnView {
  turnId: string;
  /** All answer text so far (also what the model said before a tool call), or the latest snapshot. */
  text: string;
  /**
   * The final snapshot's text (`text.snapshot` with `final`): the answer as the harness gave it.
   * Null while there is none; the end does not fill it in (renders fall back to `text`).
   */
  finalText: string | null;
  currentTool: string | null;
  headline: string | null;
  plan: BodyOf<'plan.updated'>['steps'] | null;
  /** Requests routed to humans that are still open. */
  pending: BodyOf<'request.opened'>[];
  status: BodyOf<'turn.completed'>['status'] | null;
  /** Ordered process (reasoning, narration, tools) for native process UIs. */
  steps: ProgressStep[];
  /**
   * Text of the current assistant message. Unlike `text`, interim text that is
   * followed by a tool call moves into a narration step, so this ends as the answer.
   */
  answer: string;
  answerFinal: boolean;
  startedAt?: number;
  endedAt?: number;
  /** The turn handed its message to another topic (session_rotate / session_switch): that topic answers. */
  movedTo?: { topicId: string; title?: string };
}

export function newTurnView(turnId: string, startedAt?: number): TurnView {
  return {
    turnId,
    text: '',
    finalText: null,
    currentTool: null,
    headline: null,
    plan: null,
    pending: [],
    status: null,
    steps: [],
    answer: '',
    answerFinal: false,
    ...(startedAt !== undefined ? { startedAt } : {}),
  };
}

/** Bounds so a long turn cannot grow the view (and every render of it) without limit. */
const MAX_STEPS = 300;
const MAX_STEP_TEXT = 20_000;
const MAX_PREVIEW = 2_000;
const MAX_INPUT = 500;
/** Item types that are not tool calls: they never become `tool` steps. */
const NOT_TOOLS: ReadonlySet<ItemSummary['type']> = new Set<ItemSummary['type']>(['user_message', 'agent_message', 'reasoning']);

const clipTo = (s: string, max: number) => (s.length > max ? `${s.slice(0, max - 1)}…` : s);

function appendCapped(text: string, delta: string): string {
  if (text.length >= MAX_STEP_TEXT) return text;
  const next = text + delta;
  return next.length > MAX_STEP_TEXT ? `${next.slice(0, MAX_STEP_TEXT - 1)}…` : next;
}

function pushStep(v: TurnView, step: ProgressStep): void {
  v.steps.push(step);
  if (v.steps.length > MAX_STEPS) v.steps.splice(0, v.steps.length - MAX_STEPS);
}

/** A reasoning block ends as soon as anything else happens in the turn. */
function closeReasoning(v: TurnView): void {
  for (const s of v.steps) if (s.kind === 'reasoning' && !s.done) s.done = true;
}

function textStep(v: TurnView, kind: 'reasoning' | 'narration', id: string | undefined): Extract<ProgressStep, { kind: 'reasoning' | 'narration' }> {
  const last = v.steps.at(-1);
  // Without an item id, consecutive deltas of the same kind belong to the open block.
  if (last && last.kind === kind && (id === undefined ? last.kind === 'narration' || !last.done : last.id === id)) return last;
  if (id !== undefined) {
    const known = v.steps.find((s) => s.kind === kind && s.id === id);
    if (known) return known as Extract<ProgressStep, { kind: 'reasoning' | 'narration' }>;
  }
  if (kind === 'reasoning') closeReasoning(v);
  const sid = id ?? `${kind === 'reasoning' ? 'r' : 'n'}${v.steps.length}`;
  const step: ProgressStep = kind === 'reasoning' ? { kind, id: sid, text: '', done: false } : { kind, id: sid, text: '' };
  pushStep(v, step);
  return step;
}

/** Interim answer text that a tool call follows was narration, not the answer. */
function answerToNarration(v: TurnView): void {
  if (!v.answer.trim() || v.answerFinal) return;
  pushStep(v, { kind: 'narration', id: `n${v.steps.length}`, text: clipTo(v.answer, MAX_STEP_TEXT) });
  v.answer = '';
}

function toolStep(v: TurnView, item: ItemSummary, parentItemId: string | undefined): void {
  const fields = {
    type: item.type,
    title: item.title,
    status: item.status,
    ...(item.inputSummary !== undefined ? { inputSummary: clipTo(item.inputSummary, MAX_INPUT) } : {}),
    ...(item.result ? { resultPreview: clipTo(item.result.preview, MAX_PREVIEW), isError: item.result.isError } : {}),
  };
  const known = v.steps.find((s): s is Extract<ProgressStep, { kind: 'tool' }> => s.kind === 'tool' && s.itemId === item.itemId);
  if (known) {
    Object.assign(known, fields);
    return;
  }
  closeReasoning(v);
  if (!parentItemId) answerToNarration(v);
  pushStep(v, { kind: 'tool', itemId: item.itemId, ...fields, ...(parentItemId ? { parentItemId } : {}) });
}

/** The turn called a tool of its own (a subagent's calls are under one). */
const hasTool = (v: TurnView) => v.steps.some((s) => s.kind === 'tool' && !s.parentItemId);
/** Something a reply card can show: answer text, a tool call, or thinking/narration text. */
const hasProcessOrAnswer = (v: TurnView) =>
  !!v.answer.trim() || v.steps.some((s) => s.kind === 'tool' || !!s.text.trim());

function reasoningItem(v: TurnView, item: ItemSummary, completed: boolean): boolean {
  const known = v.steps.find((s): s is Extract<ProgressStep, { kind: 'reasoning' }> => s.kind === 'reasoning' && s.id === item.itemId);
  if (known) {
    if (completed && !known.done) known.done = true;
    if (!known.text && completed && item.title && item.title !== 'Reasoning') known.text = item.title;
    return true;
  }
  if (!completed || !item.title || item.title === 'Reasoning') return false;
  closeReasoning(v);
  pushStep(v, { kind: 'reasoning', id: item.itemId, text: clipTo(item.title, MAX_STEP_TEXT), done: true });
  return true;
}

/** Fold one event of the turn into its view. Returns whether anything visible changed. */
export function foldTurn(v: TurnView, e: SessionEvent): boolean {
  const b = e.body;
  switch (b.t) {
    case 'text.delta':
      if (e.parentItemId !== undefined) return false; // a subagent's text is neither this turn's answer nor its thinking
      if (b.stream === 'reasoning') {
        const s = textStep(v, 'reasoning', e.itemId);
        s.text = appendCapped(s.text, b.delta);
        return true;
      }
      if (b.stream !== 'answer') return false;
      if (e.audience === 'commentary') {
        const s = textStep(v, 'narration', e.itemId);
        s.text = appendCapped(s.text, b.delta);
        return true;
      }
      closeReasoning(v);
      v.text += b.delta;
      v.answer += b.delta;
      return true;
    case 'text.snapshot':
      if (e.audience === 'commentary') {
        const s = textStep(v, 'narration', e.itemId);
        s.text = clipTo(b.text, MAX_STEP_TEXT);
        return true;
      }
      if (e.audience !== 'answer') return false;
      closeReasoning(v);
      v.text = b.text;
      v.answer = b.text;
      if (b.final) {
        v.finalText = b.text;
        v.answerFinal = true;
      }
      return true;
    case 'item.started':
      if (b.item.type === 'reasoning') return reasoningItem(v, b.item, false);
      if (NOT_TOOLS.has(b.item.type)) return false;
      toolStep(v, b.item, e.parentItemId);
      v.currentTool = b.item.title;
      return true;
    case 'item.completed': {
      if (b.item.type === 'reasoning') return reasoningItem(v, b.item, true);
      if (NOT_TOOLS.has(b.item.type)) return false;
      toolStep(v, b.item, e.parentItemId);
      if (v.currentTool === b.item.title) v.currentTool = null;
      return true;
    }
    case 'headline':
      v.headline = b.text;
      return true;
    case 'plan.updated':
      v.plan = b.steps;
      return true;
    case 'request.opened':
      v.pending = v.pending.filter((r) => r.requestId !== b.requestId);
      if (b.resolver?.kind === 'human') v.pending.push(b);
      return true;
    case 'request.resolved': {
      const n = v.pending.length;
      v.pending = v.pending.filter((r) => r.requestId !== b.requestId);
      return v.pending.length !== n;
    }
    case 'topic.changed':
      // Recorded under this turn only when the turn itself moved the conversation (reason agent); a failed
      // handover switches back (reason system) and the turn answers here after all.
      if (b.reason === 'agent') v.movedTo = { topicId: b.to, ...(b.title !== undefined ? { title: b.title } : {}) };
      else delete v.movedTo;
      return true;
    case 'turn.completed':
      v.status = b.status;
      v.currentTool = null;
      v.pending = [];
      closeReasoning(v);
      // Ends that show text so far keep it (`text` when there was no final snapshot); `finalText`
      // stays the harness's, so `progressOf` can tell an answer from what was said along the way.
      if (!v.answer) v.answer = v.finalText ?? v.text;
      v.answerFinal = true;
      v.endedAt = e.ts;
      return true;
    default:
      return false;
  }
}

/**
 * The turn has a final answer (`ProgressView.finalAnswer`): a final snapshot, while it runs or once it
 * completed. One that failed, was interrupted or has an unknown outcome has none: a harness's final
 * snapshot there is what it said so far (Codex's last message; HC-8's, with the stall notice).
 */
const hasFinalAnswer = (v: TurnView) => v.finalText !== null && (v.status === null || v.status === 'completed');

/** The cumulative structured view of a turn (`RenderedMessage.progress`). */
export function progressOf(v: TurnView): ProgressView {
  return {
    turnId: v.turnId,
    // A turn that never began (`not_started`, IN-10) ends here as one stopped before it ran; its inputs wait for a later turn.
    status: v.status === 'not_started' ? 'interrupted' : (v.status ?? (v.pending.length ? 'requires_action' : 'running')),
    ...(v.headline !== null ? { headline: v.headline } : {}),
    steps: v.steps.map((s) => ({ ...s })),
    ...(v.plan ? { plan: v.plan.map((p) => ({ ...p })) } : {}),
    answer: v.answer,
    answerFinal: v.answerFinal,
    ...(hasFinalAnswer(v) ? { finalAnswer: true } : {}),
    ...(v.startedAt !== undefined ? { startedAt: v.startedAt } : {}),
    ...(v.endedAt !== undefined ? { endedAt: v.endedAt } : {}),
  };
}

const DECISION_LABEL: Record<string, string> = { allow_once: 'Allow', allow_session: 'Always allow', deny: 'Deny' };
const STATUS_LABEL: Record<string, string> = {
  completed: 'Done',
  interrupted: 'Interrupted',
  failed: 'Failed',
  ambiguous: 'Outcome unknown',
  not_started: 'Not started: the agent is busy; the message waits until it is free',
};

/**
 * What a sender is told when their message is rejected before any turn showed it
 * (`input.rejected` with a reply route). The detail after `code:` stays in the log
 * (`aio explain`, the session stream): it may name hosts, paths or harness errors.
 */
export function rejectionNotice(reason: string): string {
  const code = reason.split(':', 1)[0]!.trim();
  switch (code) {
    case 'lane_closed':
      return 'This message was not processed: the agent stopped or restarted before it got to it. Please send it again.';
    case 'start_failed':
      return 'This message was not processed: the agent could not start. Try again later, or ask the operator.';
    case 'executor_away_expired':
      return 'This message was not processed: the machine the agent runs on stayed offline too long. Please send it again.';
    default:
      return `This message was not processed (${code}).`;
  }
}

export interface RenderOptions {
  route?: ReplyRoute;
  caps?: Pick<ChannelCaps, 'buttons' | 'text'>;
  /** Offer a stop button (`interruptActionId`) while the turn runs, on card/full tiers. */
  interrupt?: boolean;
  /** Title of the session's topic (decision 6): card/full renders carry it as `channelData[TOPIC_KEY]`. */
  title?: string;
  /** Whether the target route may resolve the given pending human request (controls ask/actions visibility). */
  canResolveRequest?: (req: BodyOf<'request.opened'>) => boolean;
}

/**
 * `RenderedMessage.channelData[TOPIC_KEY]`: `{ title }` of the topic a turn's card
 * belongs to. Adapters that have a card header show it there (Lark); others ignore it.
 */
export const TOPIC_KEY = 'agents-io/topic';
export interface TopicCardData {
  title: string;
}

/** Render a turn view for one tier. Pending human requests always show. */
export function renderTurn(v: TurnView, tier: Tier, o: RenderOptions = {}): RenderedMessage {
  const max = o.caps?.text.maxChars ?? Number.MAX_SAFE_INTEGER;
  const clip = (s: string) => (s.length > max ? s.slice(0, Math.max(0, max - 1)) + '…' : s);
  const here = o.route ? routeKey(o.route) : undefined;
  const actions: NonNullable<RenderedMessage['actions']> = [];
  const asks: string[] = [];
  for (const r of v.pending) {
    const routes = r.resolver?.kind === 'human' ? r.resolver.routes : [];
    const routeAllowed = o.canResolveRequest
      ? o.canResolveRequest(r)
      : (!routes.length || !here || routes.includes(here));
    if (!routeAllowed && routes.length === 0 && r.resolver?.kind === 'human' && r.resolver.principals.length > 0) {
      // Do not expose internal approval asks, notes, or buttons to external routes when routes is empty.
      continue;
    }
    // A human resolver's `note` (why it is asked; what "always" would keep) goes with the ask.
    const note = r.resolver?.kind === 'human' ? r.resolver.note : undefined;
    // The host may say how the ask reads for its people (`heading`, e.g. not in English).
    const heading = (r.resolver?.kind === 'human' ? r.resolver.heading : undefined) || (r.kind === 'question' ? 'Answer needed: ' : 'Approval needed: ');
    asks.push(`${heading}${r.title}${note ? `\n${note}` : ''}`);
    // Buttons only where the resolver said people answer; elsewhere just say it is waiting.
    if (o.caps?.buttons === false || !routeAllowed) continue;
    for (const d of r.allowedDecisions) {
      if (d === 'allow_session' && !r.allowAlways) continue;
      if (!(d in DECISION_LABEL)) continue;
      actions.push({ id: actionId(r.requestId, d as DecisionKind), label: DECISION_LABEL[d]!, ...(d === 'deny' ? { style: 'danger' as const } : d === 'allow_once' && !r.defaultDeny ? { style: 'primary' as const } : {}) });
    }
  }
  if (v.movedTo) {
    // Nothing of the old topic's turn matters any more: one line saying where the conversation went.
    const line = clip(`→ Moved to topic ${v.movedTo.title !== undefined ? `"${v.movedTo.title}"` : v.movedTo.topicId}`);
    if (tier === 'headline' || tier === 'final') return { text: line, ...(tier === 'headline' ? { spokenText: line } : {}) };
    const topic: TopicCardData | undefined = o.title ? { title: o.title } : undefined;
    return { text: line, sections: [], progress: { ...progressOf(v), steps: [], answer: line, finalAnswer: true }, ...(topic ? { channelData: { [TOPIC_KEY]: topic } } : {}) };
  }
  const done = v.status !== null;
  const statusLine = asks[0] ?? (done ? STATUS_LABEL[v.status!] : v.currentTool ? `▶ ${v.currentTool}` : (v.headline ?? 'Working…'));

  switch (tier) {
    case 'headline': {
      const line = clip(statusLine ?? '');
      return { text: line, spokenText: line, ...(actions.length ? { actions } : {}) };
    }
    case 'final': {
      if (!done && asks.length) return { text: clip(asks.join('\n')), ...(actions.length ? { actions } : {}) };
      // A turn that ended without text (failed, interrupted…) still says how it ended.
      return { text: clip(v.finalText || v.text || (done ? (STATUS_LABEL[v.status!] ?? '') : '')) };
    }
    case 'card':
    case 'full': {
      if (o.interrupt && !done && o.caps?.buttons !== false) {
        actions.push({ id: interruptActionId(v.turnId), label: 'Stop', style: 'danger' });
      }
      const sections: NonNullable<RenderedMessage['sections']> = [];
      if (v.plan && !done) {
        const mark = { pending: '○', in_progress: '◐', completed: '●' } as const;
        sections.push({ kind: 'details', text: v.plan.map((s) => `${mark[s.status]} ${s.text}`).join('\n'), collapsed: true });
      }
      if (statusLine) sections.push({ kind: 'status', text: statusLine });
      const text = done ? (v.finalText ?? v.text) : v.text || '…';
      const topic: TopicCardData | undefined = o.title ? { title: o.title } : undefined;
      return { text: clip(text), sections, ...(actions.length ? { actions } : {}), progress: progressOf(v), ...(topic ? { channelData: { [TOPIC_KEY]: topic } } : {}) };
    }
  }
}

export interface CompositorOptions {
  hub: Hub;
  sessionKey: string;
  adapter: ChannelAdapter;
  outbox: Outbox;
  /**
   * U20: an `outbound.scoped` host's scope covers this route now. A topic title edit there goes through
   * the outbox (`kind: title`, past the exit check). Unset or false: edited directly as before.
   */
  inScope?: (route: ReplyRoute) => boolean;
  /** Override the adapter's default tier. */
  tier?: Tier;
  /**
   * The adapter's account: only routes of this account are rendered here (several
   * accounts of one channel id, e.g. two Lark bots, each render their own). Unset:
   * every route of the channel id.
   */
  account?: string;
  /** Edit interval when the channel declares no native stream limit (default 1000 ms). */
  throttleMs?: number;
  /** Sender identity attached to every send (required when caps.declaresSender). */
  as?: string;
  /** Put a stop button on streaming cards while the turn runs (see `interruptActionId`). Default false. */
  interruptButton?: boolean;
  /**
   * Hold a streaming turn's first message this long (ms). A request opens it immediately;
   * answer text opens it early unless `holdAnswerUntilOpen` is set. A turn that ends during
   * the delay gets one final message. Default 0: open as soon as the turn starts.
   */
  openDelayMs?: number;
  /** Show native process progress after this delay, before the first reply message. */
  previewDelayMs?: number;
  /** Keep answer deltas within `openDelayMs` from opening the first message early. */
  holdAnswerUntilOpen?: boolean;
  /** Once the delay expires, wait for answer text instead of opening an empty working card. */
  requireAnswerToOpen?: boolean;
  /**
   * Open the first message at the turn's first tool call, before the delay; once the delay
   * expired, open it as soon as there is any process or answer to show (not an empty card).
   * Wins over `requireAnswerToOpen`: the person sees the steps while the tools run.
   */
  openOnProcess?: boolean;
  /**
   * Acknowledge inbound messages on this channel (`ChannelAdapter.acknowledge`): `working` once
   * admitted; when their turn ends the mark goes away if the turn replied on their route within
   * `doneAfterMs` of the message, else it becomes `done` (a long task, a steer folded into
   * another turn); `failed` when the turn did not complete or the message was rejected.
   */
  ack?: { doneAfterMs: number };
  /** The session's title, read at every render (a topic or session can be renamed); `route` is the destination route. */
  title?: (route?: ReplyRoute) => string | undefined;
  onError?: (err: unknown) => void;
}

interface TurnInputOrigins {
  hasInputs: boolean;
  restricted: boolean;
  byRoute: Map<string, (string | null)[]>;
  all: (string | null)[];
}

interface RouteState {
  route: ReplyRoute;
  view: TurnView;
  /** U20: the turn is checked on this route: no streaming, no process; one answer after the turn, past the exit check. */
  checked: boolean;
  caps: ChannelCaps;
  tier: Tier;
  streaming: boolean;
  /** The first message was queued (or an earlier process sent it). */
  opened: boolean;
  openReady: boolean;
  openTimer?: ReturnType<typeof setTimeout>;
  previewTimer?: ReturnType<typeof setTimeout>;
  previewDue: boolean;
  messageId?: string;
  editSeq: number;
  lastEditAt: number;
  /** Serialised last render sent, so an unchanged render is not sent again. */
  lastRender?: string;
  timer?: ReturnType<typeof setTimeout>;
  chain: Promise<void>;
  sentRequests: Set<string>;
  questions: Map<string, BodyOf<'request.opened'>>;
  finished: boolean;
  /** Consecutive failed edits; the next retry backs off by this. */
  editFailures: number;
  /** Triggering input principals for this turn (for suppressing approval cards on unauthorized routes). */
  turnInputs?: TurnInputOrigins;
}

/** Longest wait between retries of a failed streaming edit. */
const MAX_EDIT_BACKOFF_MS = 30_000;

/**
 * Renders the turns of one session onto one channel adapter: for each turn whose
 * reply route (or added delivery) is on this channel, send a message, edit it as
 * the turn progresses (throttled), and finalize it when the turn ends. Channels
 * that cannot edit, and the `final` tier, get one message per turn plus one per
 * human request.
 */
export class Compositor {
  private sub: Subscription | undefined;
  private routes = new Map<string, RouteState>();
  private loop: Promise<void> | undefined;
  private stopped = false;
  /** Rejection notices being sent (they belong to no turn's route state). */
  private notices: Promise<void> = Promise.resolve();
  /** Acknowledged inbound messages, by input id, until their turn ends. */
  private readonly acks = new Map<string, { route: ReplyRoute; messageId: string; at: number; steer: boolean; turnId?: string }>();
  /** U20: per turn, the checked answers being sent (until they settle). */
  private readonly checkedSends = new Map<string, Promise<void>[]>();
  /** Last seq this compositor has folded, and who waits for it to reach a seq. */
  private seenSeq = 0;
  private seqWaiters: { seq: number; resolve: () => void }[] = [];
  /** Cached input origins (`input.admitted`) for the current session so turns can check resolver eligibility. */
  private readonly inputOrigins = new Map<string, { routeKey?: string; principalId: string | null }>();
  /** Per-turn input origins shared across all routes of that turn. */
  private readonly turnInputsByTurn = new Map<string, TurnInputOrigins>();

  constructor(private readonly o: CompositorOptions) {}

  start(): void {
    if (this.sub) return;
    this.restore();
    this.sub = this.o.hub.subscribe({ sessionKey: this.o.sessionKey, fromSeq: this.o.hub.log.head(this.o.sessionKey), tier: 'full' });
    const sub = this.sub;
    this.loop = (async () => {
      for await (const e of sub) this.onEvent(e);
    })();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.sub?.close();
    await this.loop;
    for (const r of this.routes.values()) {
      if (r.timer) clearTimeout(r.timer);
      if (r.openTimer) clearTimeout(r.openTimer);
      if (r.previewTimer) clearTimeout(r.previewTimer);
    }
    await this.flush();
  }

  /** Wait for every queued send/edit/finalize. */
  async flush(): Promise<void> {
    await Promise.all([...this.routes.values()].map((r) => r.chain).concat(this.notices));
  }

  /** Refresh the latest completed card after a topic or session title change. */
  async refreshLatestTitle(opts?: { skipExitCheck?: boolean; allowEmpty?: boolean }): Promise<void> {
    if (!this.o.adapter.edit) return;
    await this.flush();
    const events = this.o.hub.log.read(this.o.sessionKey, 0);
    const completed = [...events].reverse().find((e) => e.body.t === 'turn.completed');
    if (!completed || completed.body.t !== 'turn.completed') return;
    const turnId = completed.body.turnId;
    const start = events.find((e) => e.body.t === 'turn.started' && e.body.turnId === turnId);
    if (start?.body.t !== 'turn.started' || !start.body.replyRoute || !this.owns(start.body.replyRoute)) return;
    const route = start.body.replyRoute;
    const title = this.o.title?.(route);
    if (!title && !opts?.allowEmpty) return;
    const base = `${this.o.sessionKey}:${turnId}:${routeKey(route)}`;
    const anchor = [...events].reverse().find((e) => e.body.t === 'render.anchor' && e.body.turnId === turnId && routeKey(e.body.route) === routeKey(route));
    const id = anchor?.body.t === 'render.anchor' ? anchor.body.providerMessageId : this.o.outbox.get(`${base}:final`)?.providerMessageId;
    if (!id) return;
    const view = newTurnView(turnId, start.ts);
    for (const e of events) if (e.turnId === turnId || (e.body.t === 'turn.completed' && e.body.turnId === turnId)) foldTurn(view, e);
    const caps = this.o.adapter.caps(route.account);
    const checked = start.body.checked === true;
    const msg = renderTurn(view, checked ? 'final' : (this.o.tier ?? caps.defaultTier), { route, caps, ...(title ? { title } : {}) });
    if (!msg.channelData && !opts?.allowEmpty) return;
    if (!opts?.skipExitCheck && (checked || this.o.inScope?.(route))) {
      // U20: a title where an outbound.scoped host checks is asked of it first (`kind: title`); held: the card keeps its title.
      const edit = this.o.adapter.edit.bind(this.o.adapter);
      const operationId = `${base}:title:${Date.now()}`;
      const preview = sanitizeOutboxPreview(msg.text);
      await this.o.outbox.deliver(
        {
          operationId,
          sessionKey: this.o.sessionKey,
          turnId,
          route,
          kind: 'title',
          content: msg,
          msg,
          edit: { providerMessageId: id, kind: 'edit' },
          ...(preview !== undefined ? { preview } : {}),
          ...(checked ? { checked: true } : {}),
        },
        async () => {
          await edit(route, id, msg, { operationId, sequence: Date.now() });
          return { providerMessageId: id };
        },
      );
      return;
    }
    await this.o.adapter.edit(route, id, msg, { operationId: `${base}:title:${Date.now()}`, sequence: Date.now() });
  }

  /**
   * U20: resolves when every checked answer of `turnId` this compositor sends has settled (at once when
   * it sends none). Catches up with the log first, so a turn that just ended is seen.
   */
  async checkedSettled(turnId: string): Promise<void> {
    const head = this.o.hub.log.head(this.o.sessionKey);
    if (this.sub && !this.stopped && this.seenSeq < head) await new Promise<void>((resolve) => this.seqWaiters.push({ seq: head, resolve }));
    await Promise.all(this.checkedSends.get(turnId) ?? []);
  }

  private key(turnId: string, route: ReplyRoute) {
    return `${turnId}\u0000${routeKey(route)}`;
  }

  private onEvent(e: SessionEvent): void {
    try {
      this.onEvent$(e);
    } finally {
      if (e.seq > this.seenSeq) this.seenSeq = e.seq;
      if (this.seqWaiters.length) {
        const ready = this.seqWaiters.filter((w) => w.seq <= this.seenSeq);
        this.seqWaiters = this.seqWaiters.filter((w) => w.seq > this.seenSeq);
        for (const w of ready) w.resolve();
      }
    }
  }

  private cacheInputOrigin(b: BodyOf<'input.admitted'>): void {
    const info = {
      ...(b.input?.replyRoute ? { routeKey: routeKey(b.input.replyRoute) } : {}),
      principalId: b.input?.origin?.principal?.id ?? null,
    };
    this.inputOrigins.set(b.inputId, info);
    if (this.inputOrigins.size > 500) {
      const oldest = this.inputOrigins.keys().next().value;
      if (oldest !== undefined) this.inputOrigins.delete(oldest);
    }
  }

  private buildTurnInputs(turnId: string, inputIds: readonly string[], restricted: boolean): TurnInputOrigins {
    const existing = this.turnInputsByTurn.get(turnId);
    if (existing) return existing;
    const missing = inputIds.filter((id) => !this.inputOrigins.has(id));
    if (missing.length > 0) {
      const want = new Set(missing);
      const log = this.o.hub.log;
      if (log.inputMeta && log.readBySeqs) {
        const meta = log.inputMeta(this.o.sessionKey, missing);
        const seqs: number[] = [];
        for (const id of missing) {
          const m = meta.get(id);
          const seq = m?.queueRecordSeq ?? m?.observeLastSeq ?? m?.queueFirstSeq;
          if (seq !== null && seq !== undefined) seqs.push(seq);
        }
        if (seqs.length > 0) {
          for (const ev of log.readBySeqs(this.o.sessionKey, seqs)) {
            if (ev.body.t === 'input.admitted' && want.has(ev.body.inputId)) {
              this.cacheInputOrigin(ev.body);
              want.delete(ev.body.inputId);
            }
          }
        }
      } else {
        const events = log.read(this.o.sessionKey, 0);
        for (const ev of events) {
          if (ev.body.t === 'input.admitted' && want.has(ev.body.inputId)) {
            this.cacheInputOrigin(ev.body);
            want.delete(ev.body.inputId);
          }
        }
      }
    }
    const byRoute = new Map<string, (string | null)[]>();
    const all: (string | null)[] = [];
    for (const id of inputIds) {
      const info = this.inputOrigins.get(id);
      const principalId = info ? info.principalId : null;
      all.push(principalId);
      if (info?.routeKey) {
        let arr = byRoute.get(info.routeKey);
        if (!arr) {
          arr = [];
          byRoute.set(info.routeKey, arr);
        }
        arr.push(principalId);
      }
    }
    const built: TurnInputOrigins = { hasInputs: inputIds.length > 0, restricted, byRoute, all };
    this.turnInputsByTurn.set(turnId, built);
    if (this.turnInputsByTurn.size > 200) {
      const oldest = this.turnInputsByTurn.keys().next().value;
      if (oldest !== undefined) this.turnInputsByTurn.delete(oldest);
    }
    return built;
  }

  private applySteeredInput(ti: TurnInputOrigins, b: BodyOf<'input.admitted'>): void {
    ti.hasInputs = true;
    const principalId = b.input?.origin?.principal?.id ?? null;
    ti.all.push(principalId);
    if (b.input?.replyRoute) {
      const rk = routeKey(b.input.replyRoute);
      let arr = ti.byRoute.get(rk);
      if (!arr) {
        arr = [];
        ti.byRoute.set(rk, arr);
      }
      arr.push(principalId);
    }
  }

  private routeCanResolve(r: RouteState, req: BodyOf<'request.opened'>): boolean {
    if (req.resolver?.kind !== 'human') return false;
    const here = routeKey(r.route);
    if (req.resolver.routes.length > 0) return req.resolver.routes.includes(here);
    if (req.resolver.principals.length === 0) return true;
    const allowed = new Set(req.resolver.principals);
    const ti = r.turnInputs;
    if (!ti) return false;
    const forRoute = ti.byRoute.get(here);
    if (forRoute && forRoute.length > 0) return forRoute.every((p) => p !== null && allowed.has(p));
    if (ti.hasInputs) return ti.all.length > 0 && ti.all.every((p) => p !== null && allowed.has(p));
    return !ti.restricted;
  }

  private onEvent$(e: SessionEvent): void {
    if (this.o.ack && this.o.adapter.acknowledge) this.ackEvent(e);
    const b = e.body;
    if (b.t === 'input.admitted') {
      this.cacheInputOrigin(b);
      if (b.disposition === 'steer' && e.turnId) {
        const ti = this.turnInputsByTurn.get(e.turnId);
        if (ti) this.applySteeredInput(ti, b);
      }
      return;
    }
    if (b.t === 'turn.started') {
      const turnInputs = this.buildTurnInputs(b.turnId, b.inputIds, b.run?.profile === 'restricted');
      if (b.replyRoute) this.track(b.turnId, b.replyRoute, e.ts, undefined, b.checked === true, turnInputs);
      return;
    }
    if (b.t === 'turn.delivery_added') {
      const turnInputs = this.turnInputsByTurn.get(b.turnId);
      this.track(b.turnId, b.route, e.ts, undefined, b.checked === true, turnInputs);
      return;
    }
    if (b.t === 'input.rejected') {
      if (b.replyRoute && this.owns(b.replyRoute)) this.notifyRejected(b, b.replyRoute);
      return;
    }
    if (b.t === 'notice' && b.code === 'executor_away' && b.replyRoute && e.turnId === undefined && e.src === undefined) {
      // A notice for the sender too (`executor_away`: their message waits for an away machine). Only
      // the session layer writes it; a harness's notice never carries a route (the lane drops it).
      if (this.owns(b.replyRoute)) this.notifySender(e.seq, b.message, b.replyRoute);
      return;
    }
    const turnId = e.turnId ?? (b.t === 'turn.completed' ? b.turnId : undefined);
    if (!turnId) return;
    for (const r of this.routes.values()) {
      if (r.view.turnId !== turnId || r.finished) continue;
      if (!foldTurn(r.view, e)) continue;
      if (b.t === 'request.opened' && b.kind === 'question') this.sendQuestion(r, b);
      if (b.t === 'request.resolved') this.closeQuestion(r, b.requestId, b.decision?.kind === 'answer' || (b.decision === null && typeof b.by === 'object' && b.by.kind === 'human') ? 'submitted' : 'ended');
      if (b.t === 'turn.completed') for (const requestId of r.questions.keys()) this.closeQuestion(r, requestId, 'ended');
      if (b.t === 'turn.completed') this.finish(r);
      else this.changed(r, b.t === 'request.opened' ? b.requestId : undefined);
    }
  }

  private ackEvent(e: SessionEvent): void {
    const b = e.body;
    const mark = (a: { route: ReplyRoute; messageId: string }, state: AckState) => {
      this.o.adapter.acknowledge!(a.route, a.messageId, state).catch((err) => this.o.onError?.(err));
    };
    const take = (ids: string[], turnId: string) => {
      for (const id of ids) {
        const a = this.acks.get(id);
        if (a) a.turnId = turnId;
      }
    };
    switch (b.t) {
      case 'input.admitted': {
        const r = b.input?.replyRoute;
        if (b.disposition === 'observe_only' || !r?.replyToMessageId || !this.owns(r) || this.acks.has(b.inputId)) return;
        const a = { route: r, messageId: r.replyToMessageId, at: e.ts, steer: b.disposition === 'steer' };
        this.acks.set(b.inputId, a);
        mark(a, 'working');
        return;
      }
      case 'turn.started':
        return take(b.inputIds, b.turnId);
      case 'input.consumed':
        return take(b.inputIds, b.turnId);
      case 'input.rejected':
      case 'input.cancelled':
        for (const id of b.inputIds) {
          const a = this.acks.get(id);
          if (!a) continue;
          this.acks.delete(id);
          mark(a, b.t === 'input.rejected' ? 'failed' : 'none');
        }
        return;
      case 'turn.completed':
        // Never began (IN-10): its inputs are still queued, still working.
        if (b.status === 'not_started') return;
        for (const [id, a] of this.acks) {
          if (a.turnId !== b.turnId) continue;
          this.acks.delete(id);
          const v = this.routes.get(this.key(b.turnId, a.route))?.view;
          const replied = !!(v && (v.finalText ?? v.text).trim());
          mark(a, b.status !== 'completed' ? 'failed' : !a.steer && replied && e.ts - a.at < this.o.ack!.doneAfterMs ? 'none' : 'done');
        }
        return;
    }
  }

  /**
   * Inputs rejected before any turn showed them here (still queued when the lane closed,
   * or their turn failed to start): one short message on their route, so the sender
   * knows the message went nowhere. Once per (event's first input, route), via the outbox.
   */
  private notifyRejected(b: BodyOf<'input.rejected'>, route: ReplyRoute): void {
    const msg: RenderedMessage = { text: rejectionNotice(b.reason) };
    // A system notice, not the agent's words: no `as` (an echo must not read as agent output).
    const op = { operationId: `${this.o.sessionKey}:rejected:${b.inputIds[0] ?? ''}:${routeKey(route)}`, sessionKey: this.o.sessionKey, route, msg, kind: 'notice' as const, exitChecked: true };
    this.notices = this.notices.then(async () => {
      await this.o.outbox.send(this.o.adapter, op);
    }).catch((err) => this.o.onError?.(err));
  }

  /** A session notice meant for a sender (`notice.replyRoute`): one short message on their route, once per event, via the outbox. */
  private notifySender(seq: number, text: string, route: ReplyRoute): void {
    const op = { operationId: `${this.o.sessionKey}:notice:${seq}:${routeKey(route)}`, sessionKey: this.o.sessionKey, route, msg: { text } satisfies RenderedMessage, kind: 'notice' as const, exitChecked: true };
    this.notices = this.notices.then(async () => {
      await this.o.outbox.send(this.o.adapter, op);
    }).catch((err) => this.o.onError?.(err));
  }

  /** Keep the native question in its own message so progress edits cannot reset a form being filled. */
  private sendQuestion(r: RouteState, req: BodyOf<'request.opened'>): void {
    if (req.resolver?.kind !== 'human' || r.sentRequests.has(req.requestId)) return;
    if (!this.routeCanResolve(r, req)) return;
    r.sentRequests.add(req.requestId);
    r.questions.set(req.requestId, req);
    const actionId = questionActionId(this.o.sessionKey, req.requestId);
    const data: QuestionData = { actionId, title: req.title, questions: req.questions?.length ? req.questions : [{ id: '0', text: req.title }] };
    const msg: RenderedMessage = { text: questionPrompt(req, actionId), channelData: { [QUESTION_KEY]: data } };
    this.enqueue(r, async () => {
      // U20: answered before its card went out (the host's resolve callout): no card.
      if (r.checked && !r.questions.has(req.requestId)) return;
      await this.o.outbox.send(this.o.adapter, {
        operationId: `${this.base(r)}:question:${req.requestId}`,
        sessionKey: this.o.sessionKey,
        turnId: r.view.turnId,
        route: r.route,
        msg,
        kind: 'question',
        requestId: req.requestId,
        ...(r.checked ? { checked: true } : {}),
        ...(this.o.as !== undefined ? { as: this.o.as } : {}),
      });
    });
  }

  /** Close the separate question card as soon as its request settles. */
  private closeQuestion(r: RouteState, requestId: string, state: 'submitted' | 'ended'): void {
    const req = r.questions.get(requestId);
    if (!req) return;
    r.questions.delete(requestId);
    this.enqueue(r, async () => {
      const sent = this.o.outbox.get(`${this.base(r)}:question:${requestId}`);
      if (sent?.status !== 'delivered' || !sent.providerMessageId || !this.o.adapter.edit) return;
      const data: QuestionData = { actionId: questionActionId(this.o.sessionKey, requestId), title: req.title, questions: req.questions?.length ? req.questions : [{ id: '0', text: req.title }], state };
      const msg: RenderedMessage = { text: questionPrompt(req, data.actionId), channelData: { [QUESTION_KEY]: data } };
      const preview = sanitizeOutboxPreview(msg.text);
      await this.o.outbox.deliver(
        {
          operationId: `${this.base(r)}:question:${requestId}:closed`,
          sessionKey: this.o.sessionKey,
          turnId: r.view.turnId,
          route: r.route,
          kind: 'question',
          requestId,
          exitChecked: true,
          msg,
          ...(this.o.as !== undefined ? { as: this.o.as } : {}),
          edit: { providerMessageId: sent.providerMessageId, kind: 'edit' },
          ...(preview !== undefined ? { preview } : {}),
        },
        async () => {
          await this.o.adapter.edit!(r.route, sent.providerMessageId!, msg, { operationId: `${this.base(r)}:question:${requestId}:closed`, sequence: ++r.editSeq });
          return { providerMessageId: sent.providerMessageId };
        },
      );
    });
  }

  /**
   * A turn the log shows still open was started by an earlier host process: pick up
   * its routes (and, from `render.anchor`, the message already sent) so its end, an
   * ambiguous settle or an adopted turn completing, finalizes the existing card.
   */
  private restore(): void {
    const snapshot = this.o.hub.snapshot(this.o.sessionKey);
    const turn = snapshot.turn;
    if (!turn) return;
    const routes = [turn.replyRoute, ...turn.deliveries].filter((r): r is ReplyRoute => !!r && this.owns(r));
    if (!routes.length) return;
    const anchors = new Map<string, string>();
    const pending = new Set(snapshot.pendingRequests.map((req) => req.requestId));
    const turnStart = this.o.hub.log.laneContext?.(this.o.sessionKey)?.turnStart;
    const fromSeq = turnStart && turnStart.turnId === turn.turnId ? Math.max(0, turnStart.seq - 1) : 0;
    const slice = this.o.hub.log.read(this.o.sessionKey, fromSeq);
    const pendingQuestions: BodyOf<'request.opened'>[] = [];
    const steered: BodyOf<'input.admitted'>[] = [];
    let turnInputs: TurnInputOrigins | undefined;
    for (const e of slice) {
      if (e.body.t === 'input.admitted') {
        this.cacheInputOrigin(e.body);
        if (e.body.disposition === 'steer' && e.turnId === turn.turnId) {
          steered.push(e.body);
        }
      } else if (e.body.t === 'turn.started' && e.body.turnId === turn.turnId) {
        turnInputs = this.buildTurnInputs(turn.turnId, e.body.inputIds, e.body.run?.profile === 'restricted');
      } else if (e.body.t === 'render.anchor' && e.body.turnId === turn.turnId) {
        anchors.set(routeKey(e.body.route), e.body.providerMessageId);
      } else if (e.turnId === turn.turnId && e.body.t === 'request.opened' && e.body.kind === 'question' && pending.has(e.body.requestId)) {
        pendingQuestions.push(e.body);
      }
    }
    if (turnInputs) {
      for (const b of steered) this.applySteeredInput(turnInputs, b);
    }
    for (const route of routes) {
      const base = `${this.o.sessionKey}:${turn.turnId}:${routeKey(route)}`;
      const openRec = this.o.outbox.get(`${base}:open`);
      const messageId = anchors.get(routeKey(route)) ?? (openRec?.status === 'delivered' ? openRec.providerMessageId : undefined);
      // U20: which of its routes made the turn checked is not in the snapshot: all of them are (fail closed).
      this.track(turn.turnId, route, Date.now(), messageId ?? null, turn.checked === true, turnInputs);
      const r = this.routes.get(this.key(turn.turnId, route));
      if (!r) continue;
      for (const req of pendingQuestions) {
        this.sendQuestion(r, req);
      }
    }
  }

  /** A route this compositor renders: the adapter's channel id and, when set, its account. */
  private owns(r: ReplyRoute): boolean {
    return r.channel === this.o.adapter.id && (this.o.account === undefined || r.account === this.o.account);
  }

  /** `restored`: the turn's message from an earlier process (null: none was sent); undefined for a new turn. */
  private track(
    turnId: string,
    route: ReplyRoute,
    startedAt: number,
    restored?: string | null,
    checked = false,
    turnInputs?: TurnInputOrigins,
  ): void {
    if (!this.owns(route)) return;
    const k = this.key(turnId, route);
    if (this.routes.has(k)) return;
    const caps = this.o.adapter.caps(route.account);
    // U20: a checked route gets the answer alone (the `final` tier: no process, no buttons but a request's).
    const tier = checked ? 'final' : (this.o.tier ?? caps.defaultTier);
    const r: RouteState = {
      route,
      view: newTurnView(turnId, startedAt),
      checked,
      caps,
      tier,
      streaming: !checked && caps.edit && !!this.o.adapter.edit && tier !== 'final',
      opened: restored !== undefined,
      openReady: false,
      previewDue: false,
      editSeq: 0,
      lastEditAt: 0,
      chain: Promise.resolve(),
      sentRequests: new Set(),
      questions: new Map(),
      finished: false,
      editFailures: 0,
      ...(restored ? { messageId: restored } : {}),
      ...(turnInputs ? { turnInputs } : {}),
    };
    this.routes.set(k, r);
    if (!r.streaming || r.opened) return;
    const delay = this.o.openDelayMs ?? 0;
    // Without a delay, send right away so the end is never blank while the harness thinks.
    if (delay <= 0) this.open(r);
    else r.openTimer = setTimeout(() => {
      r.openTimer = undefined;
      r.openReady = true;
      if (this.o.openOnProcess ? hasProcessOrAnswer(r.view) : !this.o.requireAnswerToOpen || r.view.answer.trim()) this.open(r);
    }, delay);
    const previewDelay = this.o.previewDelayMs;
    if (previewDelay !== undefined && this.o.adapter.previewProgress && previewDelay < delay) {
      r.previewTimer = setTimeout(() => {
        r.previewTimer = undefined;
        if (r.finished || r.opened || this.stopped) return;
        r.previewDue = true;
        this.preview(r, false);
      }, Math.max(0, previewDelay));
    }
  }

  private preview(r: RouteState, final: boolean): void {
    if (!this.o.adapter.previewProgress || (!r.previewDue && !final)) return;
    this.enqueue(r, () => this.o.adapter.previewProgress!(r.route, progressOf(r.view), final));
  }

  private open(r: RouteState): void {
    if (r.opened || r.finished || this.stopped) return;
    if (r.openTimer) clearTimeout(r.openTimer);
    r.openTimer = undefined;
    if (r.previewTimer) clearTimeout(r.previewTimer);
    r.previewTimer = undefined;
    r.opened = true;
    this.enqueue(r, () => this.sendCard(r));
  }

  private interval(r: RouteState): number {
    return r.caps.nativeStream?.minIntervalMs ?? this.o.throttleMs ?? 1000;
  }

  private base(r: RouteState): string {
    return `${this.o.sessionKey}:${r.view.turnId}:${routeKey(r.route)}`;
  }

  private enqueue(r: RouteState, fn: () => Promise<void>): void {
    r.chain = r.chain.then(fn).catch((err) => this.o.onError?.(err));
  }

  private render(r: RouteState): RenderedMessage {
    const title = this.o.title?.(r.route);
    return renderTurn(r.view, r.tier, {
      route: r.route,
      caps: r.caps,
      ...(this.o.interruptButton ? { interrupt: true } : {}),
      ...(title ? { title } : {}),
      canResolveRequest: (req) => this.routeCanResolve(r, req),
    });
  }

  private async sendCard(r: RouteState): Promise<void> {
    const msg = this.render(r);
    r.lastRender = JSON.stringify(msg);
    const rec = await this.o.outbox.send(this.o.adapter, {
      operationId: `${this.base(r)}:open`,
      sessionKey: this.o.sessionKey,
      turnId: r.view.turnId,
      route: r.route,
      msg,
      kind: 'reply',
      ...(this.o.as !== undefined ? { as: this.o.as } : {}),
    });
    r.lastEditAt = Date.now();
    if (rec.status === 'delivered' && rec.providerMessageId) {
      r.messageId = rec.providerMessageId;
      this.o.hub.append(this.o.sessionKey, {
        ts: Date.now(),
        turnId: r.view.turnId,
        level: 'detail',
        audience: 'status',
        durability: 'durable',
        visibility: 'operators',
        body: { t: 'render.anchor', route: r.route, turnId: r.view.turnId, providerMessageId: rec.providerMessageId },
      });
    }
  }

  private changed(r: RouteState, openedRequest?: string): void {
    const visibleOpenedRequest = openedRequest
      ? r.view.pending.some((p) => p.requestId === openedRequest && this.routeCanResolve(r, p))
      : false;
    if (!r.streaming) {
      // No edits: a human request still has to reach people, as its own message.
      const req = openedRequest && r.view.pending.find((p) => p.requestId === openedRequest);
      if (req && req.kind !== 'question' && !r.sentRequests.has(req.requestId) && this.routeCanResolve(r, req)) {
        r.sentRequests.add(req.requestId);
        const msg = renderTurn({ ...r.view, pending: [req] }, 'final', { route: r.route, caps: r.caps, canResolveRequest: (rq) => this.routeCanResolve(r, rq) });
        this.enqueue(r, async () => {
          // U20: settled before its card went out (the host's resolve callout answered it): no card.
          if (r.checked && !r.view.pending.some((p) => p.requestId === req.requestId)) return;
          await this.o.outbox.send(this.o.adapter, {
            operationId: `${this.base(r)}:req:${req.requestId}`,
            sessionKey: this.o.sessionKey,
            turnId: r.view.turnId,
            route: r.route,
            msg,
            kind: 'request',
            requestId: req.requestId,
            ...(r.checked ? { checked: true } : {}),
            ...(this.o.as !== undefined ? { as: this.o.as } : {}),
          });
        });
      }
      return;
    }
    if (!r.opened) {
      // Still holding the first message: an approval opens it; answer text may do so.
      if (visibleOpenedRequest || (this.o.openOnProcess
        ? hasTool(r.view) || (r.openReady && hasProcessOrAnswer(r.view))
        : this.o.requireAnswerToOpen
          ? r.openReady && !!r.view.answer.trim()
          : !this.o.holdAnswerUntilOpen && !!(r.view.answer || r.view.text))) this.open(r);
      else if (r.previewDue) this.preview(r, false);
      return;
    }
    // Approvals skip the throttle, even past an edit already scheduled: they are what a person is waiting to act on.
    if (r.timer && !openedRequest) return; // an edit is already scheduled and will pick up this change
    const wait = Math.max(0, r.lastEditAt + this.interval(r) - Date.now());
    this.schedule(r, openedRequest ? 0 : wait);
  }

  private schedule(r: RouteState, delay: number): void {
    if (r.timer) clearTimeout(r.timer);
    if (this.stopped) return;
    r.timer = setTimeout(() => {
      r.timer = undefined;
      this.enqueue(r, () => this.edit(r));
    }, delay);
  }

  private async edit(r: RouteState): Promise<void> {
    if (r.finished || !r.messageId || !this.o.adapter.edit) return;
    const msg = this.render(r);
    const json = JSON.stringify(msg);
    if (json === r.lastRender) return;
    const n = ++r.editSeq;
    r.lastEditAt = Date.now();
    try {
      await this.o.adapter.edit(r.route, r.messageId, msg, {
        operationId: `${this.base(r)}:edit:${n}`,
        sequence: n,
        ...(this.o.as !== undefined ? { as: this.o.as } : {}),
      });
    } catch (err) {
      // Edits bypass the outbox: retry here (with backoff), or e.g. approval buttons may never show.
      this.o.onError?.(err);
      r.editFailures++;
      if (!r.finished && !r.timer) this.schedule(r, Math.min(this.interval(r) * 2 ** (r.editFailures - 1), MAX_EDIT_BACKOFF_MS));
      return;
    }
    // Only a delivered render counts as sent, so a failed one is never skipped as unchanged.
    r.lastRender = json;
    r.editFailures = 0;
  }

  private finish(r: RouteState): void {
    r.finished = true;
    if (r.timer) clearTimeout(r.timer);
    r.timer = undefined;
    // A turn that ended before its first message opened gets one final message.
    if (r.openTimer) clearTimeout(r.openTimer);
    r.openTimer = undefined;
    if (r.previewTimer) clearTimeout(r.previewTimer);
    r.previewTimer = undefined;
    // A turn that never began (IN-10) with nothing sent yet: no message at all (its inputs run in a later turn).
    if (r.view.status === 'not_started' && !r.opened && !r.messageId) return;
    if (!r.opened && r.previewDue) this.preview(r, true);
    let settled!: () => void;
    if (r.checked) {
      const p = new Promise<void>((res) => (settled = res));
      this.checkedSends.set(r.view.turnId, [...(this.checkedSends.get(r.view.turnId) ?? []), p]);
    }
    this.enqueue(r, async () => {
      const msg = this.render(r);
      const preview = sanitizeOutboxPreview(msg.text);
      const d = {
        operationId: `${this.base(r)}:final`,
        sessionKey: this.o.sessionKey,
        turnId: r.view.turnId,
        route: r.route,
        kind: 'reply' as const,
        ...(r.checked ? { checked: true } : {}),
        ...(preview !== undefined ? { preview } : {}),
      };
      const id = r.messageId;
      const adapter = this.o.adapter;
      // A turn that moved to another topic, with nothing sent yet (final-only channels): no message at all.
      if (r.view.movedTo && !id) return;
      if (r.streaming && id) {
        await this.o.outbox.deliver(
          {
            ...d,
            msg,
            ...(this.o.as !== undefined ? { as: this.o.as } : {}),
            edit: { providerMessageId: id, kind: adapter.finalize ? 'finalize' : 'edit' },
          },
          async () => {
            if (adapter.finalize) await adapter.finalize(r.route, id, msg);
            else await adapter.edit!(r.route, id, msg, { operationId: d.operationId, sequence: ++r.editSeq });
            return { providerMessageId: id };
          },
        );
      } else {
        await this.o.outbox.send(adapter, { ...d, msg, ...(this.o.as !== undefined ? { as: this.o.as } : {}) });
      }
    });
    this.enqueue(r, async () => {
      this.routes.delete(this.key(r.view.turnId, r.route));
      if (r.checked) {
        settled();
        // Kept a little while for a gate that asks late, then dropped.
        setTimeout(() => this.checkedSends.delete(r.view.turnId), 60_000).unref?.();
      }
    });
  }
}
