import type { BodyOf, ContentBlock, SessionEvent } from '@agents-io/protocol';

/*
 * A session event as an xm client reads it (the xm protocol's "Session events": `{ session, seq,
 * ts, turnId?, body }`). The shape mirrors `SessionEvent` on purpose, so most bodies pass through;
 * what does not is what a person on another machine has no business reading:
 *
 * - Only `participants` events (and the approvals a person must see, `audience: "approval"` or a
 *   request asked of a person): never `internal`, and not `operators` (the deployment's own
 *   diagnostics). Never `debug` level.
 * - Never the raw harness payload (`native`), nor a `native` body.
 * - A body is rebuilt field by field from a fixed list (an unknown body, or a new field of a known
 *   one, is not forwarded until it is added here): no origins, principals, reply routes, run specs
 *   (working directories, instructions), resolvers, usage, or harness-native suggestions.
 * - Not a denial's message: neither in `request.resolved` nor as the result of the step it declined.
 * - Streamed text of the main answer and its reasoning only (not a subagent's, not a command's output).
 * - A request's `inputPreview` (what is approved, as written) only when an xm client may answer it.
 *
 * Pure: the same event gives the same answer, so a replay and the live stream draw the same chat.
 */

/** One event on the xm `session` stream. */
export interface XmSessionEvent {
  session: string;
  /** The session log's seq: an ephemeral event carries the seq of the durable one before it, as xm expects of a passing event. */
  seq: number;
  ts: number;
  turnId?: string;
  body: { t: string } & Record<string, unknown>;
}

export interface XmProjectionOptions {
  /**
   * Whether an xm client may answer this request (its resolver is a person's and names the
   * provider's principal). One it may not answer is still shown, with no decisions to choose from
   * and without its `inputPreview`.
   */
  mayResolve(req: BodyOf<'request.opened'>): boolean;
  /**
   * The ids of a request's questions whose answers must not be shown (`RequestQuestion.secret`), when
   * the request is known: the other answers of its `request.resolved` are carried. Not given, or a
   * request it does not know: no answer is carried, only that it was answered.
   */
  secretQuestions?(requestId: string): ReadonlySet<string> | undefined;
}

/** What a content block is for a remote reader: its text, or a short placeholder (never a blob reference or a path). */
function block(c: ContentBlock): { type: 'text'; text: string } | undefined {
  if (c.type === 'text' || c.type === 'quote' || c.type === 'transcript') return c.text ? { type: 'text', text: c.type === 'quote' ? `> ${c.text}` : c.text } : undefined;
  const label = 'name' in c && typeof c.name === 'string' && c.name ? c.name : 'title' in c && typeof c.title === 'string' && c.title ? c.title : '';
  return { type: 'text', text: `[${c.type}${label ? ` ${label}` : ''}]` };
}

const DECISIONS = new Set(['allow_once', 'allow_session', 'deny', 'answer']);

/** The event for an xm client, or undefined when it is not theirs to read. */
export function toXmEvent(e: SessionEvent, o: XmProjectionOptions): XmSessionEvent | undefined {
  const b = e.body;
  const approval = e.audience === 'approval' || (b.t === 'request.opened' && b.resolver?.kind === 'human');
  if (e.visibility === 'internal') return undefined;
  if (!approval && (e.visibility !== 'participants' || e.level === 'debug')) return undefined;
  const body = bodyOf(e, o);
  if (!body) return undefined;
  return { session: e.sessionKey, seq: e.seq, ts: e.ts, ...(e.turnId !== undefined ? { turnId: e.turnId } : {}), body };
}

function bodyOf(e: SessionEvent, o: XmProjectionOptions): XmSessionEvent['body'] | undefined {
  const b = e.body;
  switch (b.t) {
    case 'session.state':
      return { t: b.t, state: b.state };
    case 'input.admitted': {
      // Context kept without a turn (the loop guard, an observed message) is not a message the agent answers.
      if (b.disposition === 'observe_only') return undefined;
      const content = (b.input?.content ?? []).flatMap((c) => block(c) ?? []);
      return { t: b.t, inputId: b.inputId, disposition: b.disposition, input: { inputId: b.inputId, content } };
    }
    case 'input.rejected':
    case 'input.cancelled':
      return { t: b.t, inputIds: b.inputIds, reason: b.reason };
    case 'turn.started':
      return { t: b.t, turnId: b.turnId, inputIds: b.inputIds, ...(b.initiator !== undefined ? { initiator: b.initiator } : {}) };
    case 'turn.adopted':
      return { t: b.t, turnId: b.turnId, inputIds: b.inputIds };
    case 'turn.completed':
      return {
        t: b.t,
        turnId: b.turnId,
        status: b.status,
        ...(b.error ? { error: { code: b.error.code, retryable: b.error.retryable, ...(b.error.message !== undefined ? { message: b.error.message } : {}) } } : {}),
      };
    case 'text.delta':
      // The main answer and its reasoning only: a subagent's own text (`parentItemId`) is not the answer, and a
      // command's output stream is not chat text (a client would append either to the answer it draws).
      if (e.parentItemId !== undefined || (b.stream !== 'answer' && b.stream !== 'reasoning')) return undefined;
      return { t: b.t, delta: b.delta, stream: b.stream };
    case 'text.snapshot':
      // The answer being written; a snapshot for another audience (status lines, an approval's text) is not chat text.
      if (e.audience !== 'answer' && e.audience !== 'commentary') return undefined;
      return { t: b.t, text: b.text, final: b.final };
    case 'item.started':
    case 'item.completed': {
      const i = b.item;
      // A declined step's result is the denial as the harness hands it to the model: the denier's message, which may
      // name a person. Not carried (the status says it was declined); the model may still repeat it in its answer.
      const result = i.result && i.status !== 'declined' ? { result: { preview: i.result.preview, truncated: i.result.truncated, isError: i.result.isError } } : {};
      return {
        t: b.t,
        item: {
          itemId: i.itemId,
          type: i.type,
          title: i.title,
          status: i.status,
          ...(i.inputSummary !== undefined ? { inputSummary: i.inputSummary } : {}),
          ...result,
        },
      };
    }
    case 'item.progress':
      return { t: b.t, itemId: b.itemId, ...(b.text !== undefined ? { text: b.text } : {}), ...(b.elapsedMs !== undefined ? { elapsedMs: b.elapsedMs } : {}) };
    case 'plan.updated':
      return { t: b.t, steps: b.steps.map((s) => ({ text: s.text, status: s.status })) };
    case 'headline':
      return { t: b.t, text: b.text };
    case 'request.opened': {
      const may = o.mayResolve(b);
      return {
        t: b.t,
        requestId: b.requestId,
        kind: b.kind,
        title: b.title,
        risk: { ...(b.risk.writes !== undefined ? { writes: b.risk.writes } : {}), ...(b.risk.network !== undefined ? { network: b.risk.network } : {}), ...(b.risk.elevated !== undefined ? { elevated: b.risk.elevated } : {}) },
        // What is approved as written (a command whole, what a write puts in a file, a plan): for whoever decides it.
        // A request asked of someone else is shown by its title (its step has the input's summary).
        ...(may && b.inputPreview !== undefined ? { inputPreview: b.inputPreview } : {}),
        ...(b.questions ? { questions: b.questions.map((q) => ({ id: q.id, text: q.text, ...(q.header !== undefined ? { header: q.header } : {}), ...(q.options ? { options: q.options.map((x) => ({ label: x.label, ...(x.description !== undefined ? { description: x.description } : {}) })) } : {}), ...(q.multiSelect !== undefined ? { multiSelect: q.multiSelect } : {}), ...(q.secret !== undefined ? { secret: q.secret } : {}) })) } : {}),
        // `native` decisions carry a harness's own payload: not offered to a remote client.
        allowedDecisions: may ? b.allowedDecisions.filter((d) => DECISIONS.has(d)) : [],
        allowAlways: may && b.allowAlways,
        defaultDeny: b.defaultDeny,
        ...(b.expiresAt !== undefined ? { expiresAt: b.expiresAt } : {}),
        // Of who answers, only the line written for whoever is asked (why it is asked): never the principals or routes.
        ...(b.resolver?.kind === 'human' && b.resolver.note !== undefined ? { resolver: { note: b.resolver.note } } : {}),
      };
    }
    case 'request.resolved': {
      // The decision's kind, and a question's answers that are not secret: never a denial's message (it may name a
      // person; nor is it in the declined step's result, above), a permission update or a harness's own payload; of
      // who answered, only what kind of resolver.
      const secret = b.decision?.kind === 'answer' ? o.secretQuestions?.(b.requestId) : undefined;
      const shown = b.decision?.kind === 'answer' && secret ? Object.fromEntries(Object.entries(b.decision.answers).filter(([id]) => !secret.has(id))) : undefined;
      return { t: b.t, requestId: b.requestId, decision: b.decision ? { kind: b.decision.kind, ...(shown ? { answers: shown } : {}) } : null, by: typeof b.by === 'string' ? b.by : { kind: b.by.kind } };
    }
    case 'notice':
      return { t: b.t, code: b.code, message: b.message };
    case 'model.fallback':
      return { t: b.t, from: b.from, to: b.to, trigger: b.trigger };
    default:
      // input.consumed, turn.delivery_added, diff.updated, session.bound / ready / snapshot, permission.mode, usage,
      // delivery.settled, render.anchor, topic.changed, live.*, native: the daemon's own bookkeeping, routes or raw payloads.
      return undefined;
  }
}
