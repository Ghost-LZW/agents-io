import { Type, type Static } from '@sinclair/typebox';
import { InboundRouting } from './inbound-routing.js';
import { ITEMS_LIMIT_MAX } from './items-format.js';
import { ChannelAccountProfile, ChannelPlace } from './places.js';
import { IoNoticeUpstream } from './rules.js';
import { LetterKind } from './wait.js';
import { TELL_TOPIC_MAX, TELL_TOPIC_PATTERN } from './reach-local.js';

export * from './items-format.js';

/*
 * Unified IO item record (feature `io.items`, docs/design/notice-addressee/README.md).
 * One read model over every item received from outside (channel message, webhook,
 * tell/ask, fired timer/schedule) or produced by the host (notice, request, reminder),
 * and every read of a session by another session's agent (`read`, RF-22), with where it
 * came from, which rules decided, and every destination + outcome — including items that
 * went to nobody. An owner or the host lists every item; a session's agent lists only
 * the items of its own session (RF-23).
 */

export const IoItemKind = Type.Union([
  Type.Literal('channel_message'),
  Type.Literal('webhook'),
  Type.Literal('tell'),
  Type.Literal('ask'),
  Type.Literal('timer'),
  Type.Literal('notice'),
  Type.Literal('request'),
  Type.Literal('reminder'),
  Type.Literal('read'),
]);
export type IoItemKind = Static<typeof IoItemKind>;

export const IoItemFrom = Type.Object(
  {
    channel: Type.Optional(Type.String()),
    account: Type.Optional(Type.String()),
    conversationId: Type.Optional(Type.String()),
    sender: Type.Optional(Type.String()),
    principal: Type.Optional(Type.Union([Type.String(), Type.Null()])),
    sessionKey: Type.Optional(Type.String()),
    scheduleId: Type.Optional(Type.String()),
    timerId: Type.Optional(Type.String()),
    webhook: Type.Optional(Type.String()),
    /** A machine's event (`sourceKind: "machine"`): the machine it is about. */
    machine: Type.Optional(Type.String()),
    sourceKind: Type.Optional(Type.String()),
  },
  { additionalProperties: true },
);
export type IoItemFrom = Static<typeof IoItemFrom>;

export const IoItemDestination = Type.Union([
  Type.Object(
    {
      kind: Type.Literal('inbox'),
      principal: Type.Optional(Type.String()),
      outcome: Type.Union([
        Type.Literal('delivered'),
        Type.Literal('skipped'),
        Type.Literal('folded'),
      ]),
      seq: Type.Optional(Type.Integer()),
      reason: Type.Optional(Type.String()),
    },
    { additionalProperties: true },
  ),
  Type.Object(
    {
      kind: Type.Literal('channel'),
      channel: Type.String(),
      account: Type.String(),
      conversationId: Type.Optional(Type.String()),
      target: Type.Optional(Type.String()),
      outcome: Type.Union([
        Type.Literal('sending'),
        Type.Literal('delivered'),
        Type.Literal('closed'),
        Type.Literal('failed'),
        Type.Literal('folded'),
        Type.Literal('skipped'),
      ]),
      deliveryId: Type.Optional(Type.String()),
      reason: Type.Optional(Type.String()),
    },
    { additionalProperties: true },
  ),
  Type.Object(
    {
      kind: Type.Literal('agent'),
      sessionKey: Type.String(),
      agent: Type.Optional(Type.String()),
      /** The target is an address on a linked deployment, not a same-named local session. */
      remote: Type.Optional(Type.Boolean()),
      /** Reach records use the observed delivery method, or quiet while parked. Unknown on legacy rows. */
      mode: Type.Optional(
        Type.Union([
          Type.Literal('dispatch'),
          Type.Literal('context'),
          Type.Literal('digest'),
          Type.Literal('wake'),
          Type.Literal('pull'),
          Type.Literal('listen'),
          Type.Literal('quiet'),
          Type.Literal('observe'),
          Type.Literal('answer'),
          Type.Literal('wait'),
        ]),
      ),
      outcome: Type.Union([
        Type.Literal('delivered'),
        Type.Literal('queued'),
        Type.Literal('rejected'),
        Type.Literal('dropped'),
        Type.Literal('skipped'),
      ]),
      reason: Type.Optional(Type.String()),
    },
    { additionalProperties: true },
  ),
  Type.Object(
    {
      kind: Type.Literal('host'),
      backend: Type.Optional(Type.String()),
      bindingId: Type.Optional(Type.String()),
      outcome: Type.Union([
        Type.Literal('queued'),
        Type.Literal('deferred'),
        Type.Literal('redispatched'),
        Type.Literal('dropped'),
        Type.Literal('skipped'),
      ]),
      reason: Type.Optional(Type.String()),
    },
    { additionalProperties: true },
  ),
  Type.Object(
    {
      kind: Type.Literal('nobody'),
      reason: Type.String(),
    },
    { additionalProperties: true },
  ),
]);
export type IoItemDestination = Static<typeof IoItemDestination>;

export const IoItemRecord = Type.Object(
  {
    id: Type.String({ minLength: 1 }),
    kind: IoItemKind,
    awaitingAgentReply: Type.Optional(Type.Literal(true)),
    at: Type.Number(),
    code: Type.Optional(Type.String()),
    sessionKey: Type.Optional(Type.String()),
    requestId: Type.Optional(Type.String()),
    inputId: Type.Optional(Type.String()),
    eventId: Type.Optional(Type.String()),
    summary: Type.Optional(Type.String()),
    topic: Type.Optional(Type.String({ minLength: 1, maxLength: TELL_TOPIC_MAX, pattern: TELL_TOPIC_PATTERN.source })),
    urgent: Type.Optional(Type.Boolean()),
    routing: Type.Optional(InboundRouting),
    hasBody: Type.Optional(Type.Boolean()),
    /** Only returned for a single authorized originalId lookup. Never part of a page or stream. */
    body: Type.Optional(Type.String()),
    /** Next UTF-16 offset of this original, omitted at the end. Never on list rows. */
    bodyNext: Type.Optional(Type.Integer({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER })),
    from: IoItemFrom,
    rules: Type.Array(Type.String()),
    destinations: Type.Array(IoItemDestination),
    wentToNobody: Type.Boolean(),
    upstream: Type.Optional(IoNoticeUpstream),
    /** A letter to the owner with a kind (`aio tell owner --kind problem`). */
    letterKind: Type.Optional(LetterKind),
  },
  { additionalProperties: true },
);
export type IoItemRecord = Static<typeof IoItemRecord>;

export const ItemsListQueryFields = {
  /** Exact work label within the caller's existing scope. */
  topic: IoItemRecord.properties.topic,
  personalInbox: Type.Optional(Type.Literal(true)),
  /** Non-consuming lookup by li: ledger id or owner-only in: source id. */
  originalId: Type.Optional(Type.String({ minLength: 4, maxLength: 128 })),
  /** Offset into one authorized original. Continue only with the same originalId. */
  bodyOffset: Type.Optional(Type.Integer({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER })),
  /** One agent question and its answer receipts in the caller's scope, across pages and dates. */
  askId: Type.Optional(Type.String({ pattern: '^ask_(?:[0-9a-f]{12}|[0-9a-f]{32})$' })),
  since: Type.Optional(Type.Integer({ minimum: 0 })),
  until: Type.Optional(Type.Integer({ minimum: 0 })),
  kind: Type.Optional(IoItemKind),
  kinds: Type.Optional(Type.Array(IoItemKind, { minItems: 1, maxItems: 16 })),
  sessionKey: Type.Optional(Type.String()),
  addressee: Type.Optional(Type.String({ minLength: 1 })),
  nobody: Type.Optional(Type.Boolean()),
  /** Only letters of this kind (`problem`): what agents reported as wrong. */
  letterKind: Type.Optional(LetterKind),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: ITEMS_LIMIT_MAX })),
  cursor: Type.Optional(Type.String({ minLength: 1, maxLength: 512 })),
};

export const ItemsListQuery = Type.Object(ItemsListQueryFields, { additionalProperties: false });
export type ItemsListQuery = Static<typeof ItemsListQuery>;

export const ItemsListAnswer = Type.Object(
  {
    items: Type.Array(IoItemRecord),
    nextCursor: Type.Optional(Type.String()),
    hasMore: Type.Boolean(),
    /** How the channel places the items went to or came from read (`ChannelPlace`): only those something is known about. */
    places: Type.Optional(Type.Array(ChannelPlace)),
    /** Who the channel accounts these name are on their platforms (`ChannelAccountProfile`), for those that told. */
    accounts: Type.Optional(Type.Array(ChannelAccountProfile)),
  },
  { additionalProperties: true },
);
export type ItemsListAnswer = Static<typeof ItemsListAnswer>;
