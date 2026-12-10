import { describe, expect, it } from 'vitest';
import { daemon } from './helpers.js';

describe('channel places in rules.list and items.list (`places`)', () => {
  it('rules.list and items.list answer the places of the rules\' steps and of the items: the owner\'s direct conversation with their name and the owner label', async () => {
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
