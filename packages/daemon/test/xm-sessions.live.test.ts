import { expect, it } from 'vitest';
import { legacySessions } from './legacy-sessions.js';

const providerPath = process.env.XM_HUB_TEST_PROVIDER;

it.skipIf(!providerPath)('XmProvider sessions.list returns legacy blank keys alongside ordinary sessions #SI-13', async () => {
  const { keys, kernel } = await legacySessions();
  const { XmProvider, resolveXmHub } = await import(providerPath!);
  const config = resolveXmHub({ url: 'https://hub.example/ws', token: 'env:XM_TOKEN', scopes: ['read:*'] }, {
    where: 'modules[0].config', substitute: (value: string) => value === 'env:XM_TOKEN' ? 'test-token-1234567890' : value,
    valueAt: () => 'test-token-1234567890',
    fail: (message: string) => { throw new Error(message); },
  });
  const provider = new XmProvider(kernel, config, { connected: () => true, event: () => 'sent', drained: async () => {} });
  const result = await provider.request('client', 'sessions.list', {});
  expect(result.sessions.map((row: { id: string }) => row.id).sort()).toEqual(keys);
});
