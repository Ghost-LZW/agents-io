import type { ChannelPlace, ChannelPlacePerson, IoItemRecord, IoRule, VerifiedInput } from '@agents-io/protocol';

/*
 * How channel places read to a person (`ChannelPlace`, the `places` of `rules.list` and `items.list`), put together
 * from what the deployment already holds: the inputs it received in a conversation (their kind, the person who wrote
 * in a direct one, the title a channel gave the conversation), what a delivery learned of a conversation it named by
 * a person's id (the platform's own id of the conversation, the person as the channel's inputs name them), and the
 * identity maps. Nothing is asked of a platform when places are read.
 */

/** What the places are read from. */
export interface PlaceSources {
  /** The platform's own id of a conversation a delivery named by another id, once a send learned it. */
  canonical(channel: string, account: string, conversationId: string): string | undefined;
  /**
   * The person a delivery named by their own id reached, as the channel reported them once a send learned it (by the
   * id its inputs carry, which may differ from the one the delivery named: a Lark open_id and union_id).
   */
  person?(channel: string, account: string, conversationId: string): { channelUserId: string; displayName?: string } | undefined;
  /** The newest inputs received in a conversation, newest first. */
  inputs(channel: string, account: string, conversationId: string): VerifiedInput[];
  /** The conversation title a channel gave with an input, if any. */
  inputTitle(inputId: string): string | undefined;
  /** The principal the identity maps give a channel user, if any. */
  identify(channel: string, account: string, channelUserId: string): { id: string; labels: string[] } | undefined;
}

/** A channel place named by a rule step, an item destination or an item's origin. */
export interface PlaceKey {
  channel: string;
  account?: string;
  conversationId?: string;
}

/** At most this many places are described per answer (an items page names a few). */
export const MAX_PLACES = 64;

const keyOf = (p: PlaceKey) => `${p.channel}\0${p.account ?? ''}\0${p.conversationId ?? ''}`;

/** The channel places of rules' steps. */
export function rulePlaces(rules: readonly IoRule[]): PlaceKey[] {
  const out: PlaceKey[] = [];
  for (const r of rules) for (const s of r.steps) if (s.target.kind === 'channel') out.push({ channel: s.target.channel, account: s.target.account, conversationId: s.target.conversationId });
  return out;
}

/** The channel places items went to or came from. */
export function itemPlaces(items: readonly IoItemRecord[]): PlaceKey[] {
  const out: PlaceKey[] = [];
  for (const it of items) {
    if (it.from.channel && it.from.conversationId) out.push({ channel: it.from.channel, account: it.from.account, conversationId: it.from.conversationId });
    for (const d of it.destinations) if (d.kind === 'channel') out.push({ channel: d.channel, account: d.account, conversationId: d.conversationId });
  }
  return out;
}

/** The person behind an input, unless it was the deployment's own or a bot. */
function personOf(i: VerifiedInput): ChannelPlacePerson | undefined {
  if (i.self || i.author.isBot || i.kind === 'agent') return undefined;
  return {
    channelUserId: i.author.channelUserId,
    ...(i.author.displayName ? { displayName: i.author.displayName } : {}),
    ...(i.principal ? { principal: i.principal } : {}),
    labels: [...i.labels],
  };
}

/** Describes one place, or undefined when nothing is known about it. */
export function describePlace(p: PlaceKey, src: PlaceSources): ChannelPlace | undefined {
  const { channel, conversationId } = p;
  if (!conversationId) return undefined;
  const account = p.account ?? 'default';
  const canonical = src.canonical(channel, account, conversationId);
  const ids = canonical && canonical !== conversationId ? [conversationId, canonical] : [conversationId];
  let kind: ChannelPlace['kind'];
  let title: string | undefined;
  let person: ChannelPlacePerson | undefined;
  for (const id of ids) {
    const inputs = src.inputs(channel, account, id);
    if (!inputs.length) continue;
    kind ??= inputs[0]!.conversation.kind;
    for (const i of inputs) {
      if (!title && i.inputId) title = src.inputTitle(i.inputId);
      if (!person && kind === 'dm') person = personOf(i);
      if (title && (person || kind !== 'dm')) break;
    }
  }
  // A conversation named by a person's own id is the direct conversation with them: the person a send to it reached
  // (by the id the identity maps know), else the id itself when the maps know it.
  if (!person) {
    const reached = src.person?.(channel, account, conversationId);
    const who = (reached && src.identify(channel, account, reached.channelUserId)) || src.identify(channel, account, conversationId);
    if (reached || who) {
      person = {
        channelUserId: reached?.channelUserId ?? conversationId,
        ...(reached?.displayName ? { displayName: reached.displayName } : {}),
        ...(who ? { principal: who.id } : {}),
        labels: who ? [...who.labels] : [],
      };
      kind ??= 'dm';
    }
  } else if (!person.principal && person.channelUserId) {
    const who = src.identify(channel, account, person.channelUserId);
    if (who) person = { ...person, principal: who.id, labels: [...who.labels] };
  }
  if (!kind && !title && !person) return undefined;
  return {
    channel,
    account,
    conversationId,
    ...(canonical && canonical !== conversationId ? { canonicalId: canonical } : {}),
    ...(kind ? { kind } : {}),
    ...(title ? { title } : {}),
    ...(person ? { person } : {}),
  };
}

/** Describes the distinct places (at most `MAX_PLACES`), leaving out those nothing is known about. Never throws. */
export function describePlaces(keys: readonly PlaceKey[], src: PlaceSources): ChannelPlace[] {
  const seen = new Set<string>();
  const out: ChannelPlace[] = [];
  for (const k of keys) {
    if (!k.conversationId) continue;
    const key = keyOf(k);
    if (seen.has(key)) continue;
    seen.add(key);
    if (seen.size > MAX_PLACES) break;
    try {
      const d = describePlace(k, src);
      if (d) out.push(d);
    } catch {
      // a place that cannot be read stays its ids
    }
  }
  return out;
}
