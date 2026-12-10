import { describe, expect, it } from 'vitest';
import type { ChannelPlace, VerifiedInput } from '@agents-io/protocol';
import { describePlaces, type PlaceSources } from '../src/places.js';

const input = (o: Partial<VerifiedInput> & { conversation: VerifiedInput['conversation']; author: VerifiedInput['author'] }): VerifiedInput => ({
  channelRef: `ref-${Math.random()}`,
  channel: 'lark-bot',
  account: 'bot',
  evidence: 'platform_signed',
  principal: null,
  labels: [],
  kind: 'human',
  receivedAt: 1,
  ...o,
});

describe('channel places: how the places rules name and items went to read (rules.list / items.list `places`)', () => {
  it('a direct conversation named by the person\'s own id reads through the conversation a delivery learned; a group by the title a channel gave; nothing known, nothing listed', () => {
    const inputs: Record<string, VerifiedInput[]> = {
      oc_dm: [
        input({ conversation: { id: 'oc_dm', kind: 'dm' }, author: { channelUserId: 'bot-self', isBot: true }, self: true }),
        input({ conversation: { id: 'oc_dm', kind: 'dm' }, author: { channelUserId: 'on_owner', displayName: 'Lan' }, principal: 'lan', labels: ['family', 'owner'], inputId: 'in-1' }),
      ],
      oc_grp: [input({ conversation: { id: 'oc_grp', kind: 'group' }, author: { channelUserId: 'on_other', displayName: 'Bo' }, inputId: 'in-2' })],
    };
    const src: PlaceSources = {
      canonical: (_c, _a, id) => (id === 'ou_owner' ? 'oc_dm' : undefined),
      inputs: (_c, _a, id) => inputs[id] ?? [],
      inputTitle: (id) => (id === 'in-2' ? 'Release room' : undefined),
      identify: (_c, _a, id) => (id === 'on_bing' ? { id: 'bing', labels: ['family'] } : undefined),
    };
    const got = describePlaces(
      [
        { channel: 'lark-bot', account: 'bot', conversationId: 'ou_owner' },
        { channel: 'lark-bot', account: 'bot', conversationId: 'ou_owner' },
        { channel: 'lark-bot', account: 'bot', conversationId: 'oc_grp' },
        { channel: 'lark-bot', account: 'bot', conversationId: 'on_bing' },
        { channel: 'lark-bot', account: 'bot', conversationId: 'oc_unknown' },
        { channel: 'lark-bot', account: 'bot' },
      ],
      src,
    );
    expect(got).toEqual<ChannelPlace[]>([
      { channel: 'lark-bot', account: 'bot', conversationId: 'ou_owner', canonicalId: 'oc_dm', kind: 'dm', person: { channelUserId: 'on_owner', displayName: 'Lan', principal: 'lan', labels: ['family', 'owner'] } },
      { channel: 'lark-bot', account: 'bot', conversationId: 'oc_grp', kind: 'group', title: 'Release room' },
      { channel: 'lark-bot', account: 'bot', conversationId: 'on_bing', kind: 'dm', person: { channelUserId: 'on_bing', principal: 'bing', labels: ['family'] } },
    ]);
  });
});
