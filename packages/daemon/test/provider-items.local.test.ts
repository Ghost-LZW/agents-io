import { expect, it } from 'vitest';
import { fakeEnvelope } from '@agents-io/testkit';
import { daemon } from './helpers.js';

it('retains only a bounded provider topic across live receipts, duplicates and restart', async () => {
  const w = await daemon();
  const live: unknown[] = [];
  const off = w.gw.ioItems.onChange(w.gw.localOrigin(''), (item) => live.push(item));
  const provider = (id: string, topic: string) => fakeEnvelope({
    id, channel: 'provider', account: 'workflow',
    sender: { channelUserId: 'events', evidence: 'platform_signed' },
    conversation: { id: 'dispatch-1', kind: 'other' },
    source: { kind: 'extension_event', title: 'Work finished' },
    context: { topic, resultRef: 'opaque pointer', urgent: true },
    text: 'Work finished', replyRoute: null,
  });
  const env = provider('evt-1', 'flow:root-123');
  const accepted = await w.gw.ingress.accept(env);
  const inputId = accepted.explanation?.inputId;
  expect(inputId).toBeTruthy();
  expect(accepted.explanation).toMatchObject({ topic: 'flow:root-123' });
  await w.gw.ingress.accept(env);
  expect(live).toMatchObject([{ id: `in:${inputId}`, topic: 'flow:root-123' }]);
  expect(JSON.stringify(live)).not.toContain('opaque pointer');
  expect(live[0]).not.toHaveProperty('urgent');
  off();
  for (const [id, topic] of [['evt-2', 'flow:\nwrong'], ['evt-3', 'a'.repeat(257)], ['evt-4', '   ']] as const) {
    const other = await w.gw.ingress.accept(provider(id, topic));
    expect(other.explanation).toBeDefined();
    expect(other.explanation).not.toHaveProperty('topic');
  }
  await w.stop();
  const resumed = await daemon({ dir: w.dir });
  const client = await resumed.client();
  const items = (await client.itemsList({ kind: 'channel_message' })).items;
  expect(items.filter((i) => i.topic === 'flow:root-123')).toMatchObject([{ inputId }]);
  expect(JSON.stringify(items)).not.toContain('opaque pointer');
});
