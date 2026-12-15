import { Type, type Static } from '@sinclair/typebox';
import { PROTOCOL_VERSION } from './constants.js';

export { PROTOCOL_VERSION };

/** Wire protocol major version (`PROTOCOL_VERSION`): frames and envelopes carry it as `v`. */
export const V = Type.Literal(PROTOCOL_VERSION);

/** Where a reply goes. Opaque to the core except for routing and equality. */
export const ReplyRoute = Type.Object({
  channel: Type.String(),
  account: Type.String(),
  conversationId: Type.String(),
  threadId: Type.Optional(Type.String()),
  replyToMessageId: Type.Optional(Type.String()),
});
export type ReplyRoute = Static<typeof ReplyRoute>;

/** Only the host exit check can hold a delivery. A skipped quote produced no provider message. */
export const OutboundStatus = Type.Union([
  Type.Literal('delivered'), Type.Literal('rejected'), Type.Literal('unknown'), Type.Literal('held'), Type.Literal('skipped'),
]);
export type OutboundStatus = Static<typeof OutboundStatus>;

/** Only recognized provider outcomes may be recorded. Never include history or error text. */
export const SentReplyCheck = Type.Union([Type.Literal('checked'), Type.Literal('unverified')]);
export const ReplyCheck = Type.Union([...SentReplyCheck.anyOf, Type.Literal('already_replied')]);
export type ReplyCheck = Static<typeof ReplyCheck>;

/** `${channel}:${account}:${conversation}[:${thread}]` — the stable key of a route, ignoring reply target. */
export function routeKey(r: ReplyRoute): string {
  const base = `${r.channel}:${r.account}:${r.conversationId}`;
  return r.threadId ? `${base}:${r.threadId}` : base;
}

/**
 * How a model is told the time it has: `timeout=<s>s, deadline=<ISO>`. The one wording for every
 * time limit shown to an agent (a delegated review's grant, a task run's `timeoutMs`), so an agent
 * reads the same form wherever a deadline binds it.
 */
export function formatTimeLimit(timeoutMs: number, deadlineAt: number): string {
  return `timeout=${Math.max(1, Math.round(timeoutMs / 1000))}s, deadline=${new Date(deadlineAt).toISOString()}`;
}

/**
 * Content of an input. Large payloads are never inlined: `ref` points to a blob the
 * host stores (e.g. `sha256:<hex>`), so envelopes stay small.
 */
export const ContentBlock = Type.Union([
  Type.Object({ type: Type.Literal('text'), text: Type.String() }),
  Type.Object({
    type: Type.Union([Type.Literal('image'), Type.Literal('file'), Type.Literal('audio')]),
    ref: Type.String(),
    mime: Type.String(),
    name: Type.Optional(Type.String()),
  }),
  Type.Object({
    type: Type.Literal('quote'),
    text: Type.String(),
    fromMessageId: Type.Optional(Type.String()),
    /** Declared identity of the quoted message's author (same trust rules as sender.declared). */
    declared: Type.Optional(Type.String()),
  }),
  Type.Object({
    type: Type.Literal('transcript'),
    speaker: Type.Optional(Type.String()),
    text: Type.String(),
    startMs: Type.Number(),
    endMs: Type.Number(),
    /** Live captions are revised; only stable segments should trigger work. */
    stable: Type.Boolean(),
  }),
  /** Non-message events: meeting invite, card click, doc comment, webhook. */
  Type.Object({ type: Type.Literal('event'), name: Type.String(), data: Type.Record(Type.String(), Type.Unknown()) }),
  /** A pointer the agent can fetch on demand. */
  Type.Object({
    type: Type.Literal('ref'),
    uri: Type.String(),
    title: Type.Optional(Type.String()),
    mime: Type.Optional(Type.String()),
  }),
]);
export type ContentBlock = Static<typeof ContentBlock>;

/** A content block that carries a blob (`image`, `file`, `audio`). */
export type MediaBlock = Extract<ContentBlock, { ref: string }>;

/**
 * The blocks of `content` that carry a blob. Another block with a stray top-level `ref` (the schema
 * does not forbid one), a `ref` block's `uri`, text and event data do not count (SE-7, PB-6).
 */
export function mediaBlocks(content: readonly ContentBlock[] | undefined): MediaBlock[] {
  return (content ?? []).filter((c): c is MediaBlock => c.type === 'image' || c.type === 'file' || c.type === 'audio');
}

/** What an adapter can prove about a sender. Evidence, not a conclusion. */
export const Evidence = Type.Union([
  Type.Literal('platform_signed'),
  Type.Literal('dkim_pass'),
  Type.Literal('device_only'),
  Type.Literal('none'),
]);
export type Evidence = Static<typeof Evidence>;

/**
 * Evidence on a stamped `Origin`: what the channel proved (`Evidence`), or `daemon` —
 * the record was produced by this daemon itself (a turn of an agent it runs), never
 * through an external platform. The strongest level on this machine. Adapters cannot
 * claim it: it is not an `Evidence` an envelope or `ChannelCaps` can carry.
 */
export const OriginEvidence = Type.Union([...Evidence.anyOf, Type.Literal('daemon')]);
export type OriginEvidence = Static<typeof OriginEvidence>;

/** A host-side subject. `labels` are defined by the host; agents-io never interprets them. */
export const Principal = Type.Object({ id: Type.String(), labels: Type.Array(Type.String()) });
export type Principal = Static<typeof Principal>;
