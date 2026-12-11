import { Type, type Static } from '@sinclair/typebox';
import { DELIVERIES_LIMIT_MAX } from './constants.js';
import { RequestNextAction, RequestWaitState, ResolvedBy } from './requests.js';

/*
 * Feed channel delivery receipts and routing categories (feature `feed.deliveries`,
 * docs/design/channel-delivery/README.md, INVARIANTS FD-1..FD-5).
 */

export const FeedDeliveryStatus = Type.Union([
  Type.Literal('sending'),
  Type.Literal('sent'),
  Type.Literal('closed'),
  Type.Literal('failed'),
]);
export type FeedDeliveryStatus = Static<typeof FeedDeliveryStatus>;

export const FeedDeliveryCategory = Type.Union([
  Type.Literal('approval'),
  Type.Literal('question'),
  Type.Literal('failed'),
  Type.Literal('letter'),
  Type.Literal('finished'),
  Type.Literal('stalled'),
  Type.Literal('notice'),
  Type.Literal('machine'),
]);
export type FeedDeliveryCategory = Static<typeof FeedDeliveryCategory>;

export const FeedRouteCategory = Type.Union([
  Type.Literal('request'),
  Type.Literal('approval'),
  Type.Literal('question'),
  Type.Literal('failed'),
  Type.Literal('letter'),
  Type.Literal('finished'),
  Type.Literal('stalled'),
  Type.Literal('notice'),
]);
export type FeedRouteCategory = Static<typeof FeedRouteCategory>;

export const FeedDelivery = Type.Object(
  {
    id: Type.String(),
    itemKey: Type.String(),
    kind: Type.Union([Type.Literal('request'), Type.Literal('notice')]),
    category: FeedDeliveryCategory,
    sessionKey: Type.String(),
    requestId: Type.Optional(Type.String()),
    noticeSeq: Type.Optional(Type.Integer()),
    eventId: Type.Optional(Type.String()),
    ruleId: Type.String(),
    target: Type.String(),
    channel: Type.String(),
    account: Type.String(),
    conversationId: Type.String(),
    threadId: Type.Optional(Type.String()),
    providerMessageId: Type.Optional(Type.String()),
    status: FeedDeliveryStatus,
    sentAt: Type.Number(),
    closedAt: Type.Optional(Type.Number()),
    closedWhere: Type.Optional(Type.String()),
    error: Type.Optional(Type.String()),
    stage: Type.Optional(Type.Union([Type.Literal('initial'), Type.Literal('reminder')])),
    reminderIndex: Type.Optional(Type.Integer({ minimum: 1 })),
    waitState: Type.Optional(RequestWaitState),
    nextAction: Type.Optional(RequestNextAction),
    nextActionAt: Type.Optional(Type.Number()),
    answeredBy: Type.Optional(ResolvedBy),
  },
  { additionalProperties: true },
);
export type FeedDelivery = Static<typeof FeedDelivery>;

export { DELIVERIES_LIMIT_DEFAULT, DELIVERIES_LIMIT_MAX } from './constants.js';

export const DeliveriesListQueryFields = {
  itemKey: Type.Optional(Type.String({ minLength: 1 })),
  sessionKey: Type.Optional(Type.String({ minLength: 1 })),
  requestId: Type.Optional(Type.String({ minLength: 1 })),
  noticeSeq: Type.Optional(Type.Integer({ minimum: 0 })),
  limit: Type.Optional(Type.Integer({ minimum: 1, maximum: DELIVERIES_LIMIT_MAX })),
};

export const DeliveriesListQuery = Type.Object(DeliveriesListQueryFields, { additionalProperties: false });
export type DeliveriesListQuery = Static<typeof DeliveriesListQuery>;

export const DeliveriesListAnswer = Type.Object(
  {
    deliveries: Type.Array(FeedDelivery),
  },
  { additionalProperties: true },
);
export type DeliveriesListAnswer = Static<typeof DeliveriesListAnswer>;
