import type { Body } from './events.js';

/*
 * The model a reply was written by (`ItemSummary.model`, `text.snapshot.model`): every transcript
 * parser and harness adapter stamps it here, so a client can mark where a conversation's replies
 * changed model the same way whatever harness wrote them.
 */

const MODEL_MAX = 200;

/** Items that are not the agent's own work: a person's or another agent's message, a harness note. */
const NOT_THE_AGENTS = new Set(['user_message', 'compaction', 'hook']);

/**
 * `body` with `model` as the model that wrote it: a `text.snapshot`, or an `item.started` /
 * `item.completed` of the agent's own (a call, its thinking, its message). A body that names a model
 * already, any other body, and an unknown or stand-in model (`<synthetic>`, empty) are left as they are.
 */
export function withReplyModel<B extends Body>(body: B, model: string | undefined): B {
  const m = model?.trim();
  if (!m || m.length > MODEL_MAX || /^<.*>$/.test(m)) return body;
  const b: Body = body;
  if (b.t === 'text.snapshot') return b.model ? body : ({ ...b, model: m } as B);
  if (b.t === 'item.started' || b.t === 'item.completed') {
    if (b.item.model || NOT_THE_AGENTS.has(b.item.type)) return body;
    return { ...b, item: { ...b.item, model: m } } as B;
  }
  return body;
}
