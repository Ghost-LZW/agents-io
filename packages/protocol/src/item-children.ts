import { Type, type Static } from '@sinclair/typebox';
import { ItemSummary } from './events.js';
import { ItemFullReason } from './item-full.js';

/*
 * The items an item's run produced, read on demand (feature `session.item.children`, docs/HOSTS.md
 * §4.54): a subagent's own conversation (its calls, its thinking, a person-facing step per call), a
 * workflow's agents (each a `subagent` item of its own, read the same way by its id). Read from the
 * subagent's own record on the session's machine (Claude Code's `subagents/agent-<id>.jsonl`, a Codex
 * child thread's rollout, an agy child conversation), with the same parser that reads the session.
 */

export const ITEM_CHILDREN_LIMITS = {
  defaultLimit: 200,
  maxLimit: 500,
  /** The subagent's latest words (`words`) at most. */
  wordsChars: 8000,
} as const;

/**
 * A page of an item's children, oldest first. Without `offset` the query gets the last page (`offset`
 * then says where it starts: the earlier ones are `offset` items). `words`: what the subagent said
 * last (its report, once it ended); `running`: its record says it still runs.
 */
export const WorkflowSummary = Type.Object({
  status: Type.Union([Type.Literal('running'), Type.Literal('completed'), Type.Literal('failed'), Type.Literal('killed')]),
  phases: Type.Array(Type.String({ maxLength: 256 }), { maxItems: 256 }),
  name: Type.Optional(Type.String({ maxLength: 512 })),
  summary: Type.Optional(Type.String({ maxLength: 4000 })),
  error: Type.Optional(Type.String({ maxLength: 4000 })),
  startedAt: Type.Optional(Type.Integer({ minimum: 0 })),
  durationMs: Type.Optional(Type.Integer({ minimum: 0 })),
});
export type WorkflowSummary = Static<typeof WorkflowSummary>;

export const SessionItemChildrenAnswer = Type.Object({
  sessionKey: Type.String(),
  itemId: Type.String(),
  available: Type.Boolean(),
  reason: Type.Optional(ItemFullReason),
  items: Type.Array(ItemSummary),
  words: Type.Optional(Type.String()),
  workflow: Type.Optional(WorkflowSummary),
  running: Type.Optional(Type.Boolean()),
  /** Confirmed by the parent record. A quiet or stale child need not have an outcome. */
  outcome: Type.Optional(Type.Union([Type.Literal('completed'), Type.Literal('failed'), Type.Literal('killed')])),
  total: Type.Integer({ minimum: 0 }),
  /** How many of all `total` items are calls (`isCallItem`): what a subagent's figures count, never its thinking. */
  calls: Type.Optional(Type.Integer({ minimum: 0 })),
  offset: Type.Integer({ minimum: 0 }),
});
export type SessionItemChildrenAnswer = Static<typeof SessionItemChildrenAnswer>;

export interface SessionItemChildrenQuery {
  sessionKey: string;
  itemId: string;
  offset?: number;
  limit?: number;
  /** Include user and agent messages at their original positions. Tool counts are unchanged. */
  includeMessages?: boolean;
}

/**
 * Items that are no call of the agent's: what it thought (`reasoning`, a thinking or redacted
 * thinking block included), said or was told, and the harness's own notes (a compaction, a hook).
 */
const NOT_CALLS: ReadonlySet<string> = new Set<ItemSummary['type']>(['reasoning', 'agent_message', 'user_message', 'compaction', 'hook']);

/** Whether an item is a call the agent made (a tool, a command, an edit, a search, a subagent): what its steps count. */
export const isCallItem = (item: Pick<ItemSummary, 'type'>): boolean => !NOT_CALLS.has(item.type);

/** What a reader found of an item's children, all of them (the caller pages). */
export interface NativeItemChildren {
  found: boolean;
  items: ItemSummary[];
  words?: string;
  workflow?: WorkflowSummary;
  running?: boolean;
  outcome?: SessionItemChildrenAnswer['outcome'];
}

/** One page of `found` for `q` (the last page without `offset`). */
export function pageItemChildren(base: { sessionKey: string; itemId: string }, found: NativeItemChildren, offset?: number, limit?: number): SessionItemChildrenAnswer {
  const size = Math.max(1, Math.min(Math.floor(limit ?? ITEM_CHILDREN_LIMITS.defaultLimit) || ITEM_CHILDREN_LIMITS.defaultLimit, ITEM_CHILDREN_LIMITS.maxLimit));
  const total = found.items.length;
  const from = offset === undefined ? Math.max(0, total - size) : Math.max(0, Math.min(Math.floor(offset), total));
  const words = found.words?.trim();
  return {
    ...base,
    available: found.found,
    ...(found.found ? {} : { reason: 'not_found' as const }),
    items: found.items.slice(from, from + size),
    ...(found.workflow ? { workflow: found.workflow } : {}),
    ...(words ? { words: words.length > ITEM_CHILDREN_LIMITS.wordsChars ? words.slice(0, ITEM_CHILDREN_LIMITS.wordsChars) : words } : {}),
    ...(found.running !== undefined ? { running: found.running } : {}),
    ...(found.outcome ? { outcome: found.outcome } : {}),
    total,
    calls: found.items.filter(isCallItem).length,
    offset: from,
  };
}
