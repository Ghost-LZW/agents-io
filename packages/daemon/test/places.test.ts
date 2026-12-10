import { describe, expect, it } from 'vitest';
import type { RenderedMessage, ReplyRoute, SendOp, SendResult } from '@agents-io/protocol';
import { FakeChannel } from '@agents-io/testkit';
import { daemon, until } from './helpers.js';

describe('channel places in rules.list and items.list (`places`)', () => {
  it('rules.list and items.list answer the places of the rules\' steps and of the items: the owner\'s direct conversation with their name and the owner label #IR-1', async () => {
    const w = await daemon({
      raw: {
        rules: [
          {
            id: 'to-owner',
            on: ['request'],
            steps: [
              { after: 0, target: { kind: 'channel', channel: 'fake', account: 'default', conversationId: 'dm-alice' } },
              { after: '1m', target: { kind: 'channel', channel: 'fake', account: 'default', conversationId: 'alice' } },
              { after: '2m', target: { kind: 'channel', channel: 'fake', account: 'default', conversationId: 'grp-nobody-knows' } },
            ],
          },
        ],
      },
    });
    await w.chat.inject({
      id: 'm-1',
      sender: { channelUserId: 'alice', displayName: 'Alice', evidence: 'platform_signed' },
      conversation: { id: 'dm-alice', kind: 'dm' },
      text: 'hello',
      addressed: true,
    });
    const c = await w.client();
    const rules = await c.rulesList();
    const owner = { channelUserId: 'alice', principal: 'fake:alice', labels: ['owner'] };
    expect(rules.places).toEqual([
      { channel: 'fake', account: 'default', conversationId: 'dm-alice', kind: 'dm', person: { ...owner, displayName: 'Alice' } },
      { channel: 'fake', account: 'default', conversationId: 'alice', kind: 'dm', person: owner },
    ]);
    const items = await c.itemsList({ kind: 'channel_message' });
    expect(items.items.some((i) => i.from.conversationId === 'dm-alice')).toBe(true);
    expect(items.places).toEqual([{ channel: 'fake', account: 'default', conversationId: 'dm-alice', kind: 'dm', person: { ...owner, displayName: 'Alice' } }]);
  });
});

/** A channel that, like Lark, reports the person a direct conversation named by their id reached, by another id. */
class PersonChannel extends FakeChannel {
  override async send(route: ReplyRoute, msg: RenderedMessage, op: SendOp): Promise<SendResult> {
    const r = await super.send(route, msg, op);
    return route.conversationId === 'ou-alice' ? { ...r, providerConversationId: 'oc-alice', providerPerson: { channelUserId: 'on-alice', displayName: 'Alice' } } : r;
  }
}

describe('channel places learned by deliveries', () => {
  it('a direct conversation named by an id the identity maps do not know reads as the person a delivery to it reached: the owner, by the id their inputs carry #IR-1 #FD-1', async () => {
    const dm = new PersonChannel('dm-bot');
    const w = await daemon({
      moreChannels: [dm],
      raw: {
        policy: { owners: ['fake:alice', 'dm-bot:on-alice'] },
        rules: [{ id: 'letters', on: ['letter'], steps: [{ after: 0, target: { kind: 'channel', channel: 'dm-bot', account: 'default', conversationId: 'ou-alice' } }] }],
      },
    });
    const c = await w.client();
    expect((await c.rulesList()).places).toEqual([]);
    await c.tell({ target: 'owner', line: 'A letter', from: 's:places' });
    await until(() => dm.sent.length === 1);
    // The delivery is recorded as sent once the send returned.
    let places = (await c.rulesList()).places;
    for (let i = 0; i < 100 && places.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 20));
      places = (await c.rulesList()).places;
    }
    expect(places).toEqual([
      {
        channel: 'dm-bot',
        account: 'default',
        conversationId: 'ou-alice',
        canonicalId: 'oc-alice',
        kind: 'dm',
        person: { channelUserId: 'on-alice', displayName: 'Alice', principal: expect.any(String), labels: expect.arrayContaining(['owner']) },
      },
    ]);
  });
});
