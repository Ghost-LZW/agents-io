import { Type, type Static } from '@sinclair/typebox';
import { ChannelProfile } from './channel.js';
import { ConversationKind } from './inbound.js';

/*
 * How a channel place reads to a person (`rules.list` and `items.list` answer `places`): what the deployment
 * already knows about a conversation a rule names or an item went to or came from, so a client shows "you" or a
 * group's title rather than `lark-bot · ops-bot · ou_…`. Nothing here is asked of the platform: it comes from the
 * inputs the deployment received (the conversation's kind, the person who wrote in a direct conversation, the title a
 * channel gave it), what a delivery to a person's id learned (the platform's own id for the conversation, the person
 * as the channel's inputs name them: a Lark open_id target is the person of union_id …), and the identity maps. A place is
 * listed only when something is known; the ids stay the truth.
 */

/** The person a direct conversation is with, or a conversation id that is a person's own id. */
export const ChannelPlacePerson = Type.Object(
  {
    /** The person's id within the channel, when an input showed it. */
    channelUserId: Type.Optional(Type.String()),
    /** Their name as the channel reported it. */
    displayName: Type.Optional(Type.String()),
    /** The principal the identity maps give them. */
    principal: Type.Optional(Type.String()),
    /** That principal's labels (`owner` for the deployment's owner). */
    labels: Type.Array(Type.String()),
  },
  { additionalProperties: true },
);
export type ChannelPlacePerson = Static<typeof ChannelPlacePerson>;

export const ChannelPlace = Type.Object(
  {
    channel: Type.String(),
    account: Type.String(),
    conversationId: Type.Optional(Type.String()),
    /** The platform's own id of the conversation when it was named by another (a Lark direct chat named by the person's open_id). */
    canonicalId: Type.Optional(Type.String()),
    kind: Type.Optional(ConversationKind),
    /** The conversation's title, as a channel gave it with an input. */
    title: Type.Optional(Type.String()),
    person: Type.Optional(ChannelPlacePerson),
  },
  { additionalProperties: true },
);
export type ChannelPlace = Static<typeof ChannelPlace>;

/**
 * A channel account as the platform has it (`accounts` of `rules.list` and `items.list`, the `channels` of `status`):
 * the deployment's own bot or person there, from the channel's last `ChannelAdapter.profile` answer, so a client shows
 * "Lark · Porygon" with its avatar rather than the config's account id. Listed only once a channel answered.
 */
export const ChannelAccountProfile = Type.Composite([
  Type.Object({
    channel: Type.String(),
    account: Type.String(),
    /** When the platform was read (ms). */
    at: Type.Number(),
  }),
  ChannelProfile,
]);
export type ChannelAccountProfile = Static<typeof ChannelAccountProfile>;
