import { Type, type Static } from '@sinclair/typebox';

const label = Type.String({ minLength: 1, maxLength: 256, pattern: '\\S' });
const reference = Type.String({ minLength: 1, maxLength: 1024, pattern: '\\S' });
const note = Type.String({ maxLength: 1024 });

/** Opaque host observations. No field authorizes an operation or changes a route. */
export const InboundRoutingRecord = Type.Object({
  sourceKey: reference,
  sourceRef: reference,
  site: label,
  operationId: reference,
  action: label,
  status: Type.Union([
    Type.Literal('pending'), Type.Literal('queued'), Type.Literal('delivered'), Type.Literal('handled'),
    Type.Literal('unknown'), Type.Literal('failed'), Type.Literal('skipped'),
  ]),
  personalInbox: Type.Boolean(),
  handler: Type.Optional(Type.Union([label, Type.Null()])),
  attention: Type.Optional(Type.Union([Type.Literal('reference'), Type.Literal('request'), Type.Literal('incident')])),
  policyVersion: Type.Optional(label),
  reason: Type.Optional(note),
  receiptRef: Type.Optional(note),
  error: Type.Optional(note),
  replyPolicy: Type.Optional(label),
}, { additionalProperties: false });
export type InboundRoutingRecord = Static<typeof InboundRoutingRecord>;

export const ROUTING_LIMIT = 16;
export const InboundRouting = Type.Array(InboundRoutingRecord, { minItems: 1, maxItems: ROUTING_LIMIT });
export const InboundReceiptBody = Type.Object({ routing: InboundRouting }, { additionalProperties: false });
