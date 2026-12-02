import { describe, expect, it } from 'vitest';
import type { RouteExplanation } from '@agents-io/protocol';
import { formatExplainNotes } from '../src/cli.js';
import { cli } from './cli-helpers.js';
import { daemon, until } from './helpers.js';

describe('aio explain formatting for routing extensions and front resolution', () => {
  it('formatExplainNotes clearly renders matchedCriteria and all front outcomes', () => {
    const explanation: RouteExplanation = {
      inputId: 'in_ext_1',
      tableVersions: ['config'],
      principal: 'fake:alice',
      evidence: 'platform_signed',
      source: { kind: 'webhook', webhook: 'deploy', provider: 'ci', chainId: 'ch_9', hop: 2 },
      matched: [
        {
          bindingId: 'rule-front-ok',
          source: 'config',
          on: 'dispatch',
          agent: 'assistant',
          sessionKey: 'front:tab-1',
          matchedCriteria: {
            sourceKind: 'webhook',
            provider: 'ci',
            webhook: 'deploy',
            chainId: 'ch_9',
            hop: 2,
          },
          front: {
            outcome: 'resolved',
            sessionKey: 'front:tab-1',
            agent: 'assistant',
            reason: 'focused window',
          },
        },
        {
          bindingId: 'rule-front-fb',
          source: 'host',
          on: 'context',
          agent: 'ops',
          sessionKey: 'ops:main',
          front: {
            outcome: 'fallback_timeout',
            sessionKey: 'ops:main',
            agent: 'ops',
            reason: 'no answer within 50 ms',
          },
        },
      ],
    };

    const notes = formatExplainNotes(explanation);
    expect(notes).toContainEqual(expect.stringContaining('source: webhook'));
    expect(notes).toContainEqual(
      'rule rule-front-ok: matchedCriteria sourceKind=webhook provider=ci webhook=deploy chainId=ch_9 hop=2',
    );
    expect(notes).toContainEqual(
      'rule rule-front-ok: front outcome=resolved session=front:tab-1 agent=assistant reason=focused window',
    );
    expect(notes).toContainEqual(
      'rule rule-front-fb: front outcome=fallback_timeout session=ops:main agent=ops reason=no answer within 50 ms',
    );
  });

  it('aio explain CLI shows matchedCriteria and front resolution / fallback in both JSON and stderr', async () => {
    const w = await daemon({
      raw: {
        policy: { owners: ['fake:alice'] },
        bindings: [
          {
            id: 'front-webhook',
            match: { channel: 'fake', sourceKind: ['channel'], hop: { eq: 0 } },
            on: 'dispatch',
            session: 'front',
            fallbackSession: { key: 'fallback-sess' },
          },
        ],
      },
      script: async (t) => {
        t.emit({ t: 'text.snapshot', text: 'done', final: true }, { audience: 'answer' });
      },
    });

    // Fallback case (no host connected)
    const rFallback = await w.chat.inject({
      id: 'm-cli-fb',
      sender: { channelUserId: 'alice', evidence: 'platform_signed' },
      text: 'hello fallback',
    });
    await until(() => w.gw.hub.log.read('fallback-sess', 0).some((e) => e.body.t === 'turn.completed'));

    const exFb = await cli(['explain', '--socket', w.config.socketPath, rFallback.inputId!]);
    expect(exFb.code).toBe(0);
    const jsonFb = JSON.parse(exFb.out) as RouteExplanation;
    expect(jsonFb.matched[0]).toMatchObject({
      bindingId: 'front-webhook',
      matchedCriteria: { sourceKind: 'channel', hop: 0 },
      front: { outcome: 'fallback_no_host', sessionKey: 'fallback-sess', agent: 'default' },
    });
    expect(exFb.err).toContain('rule front-webhook: matchedCriteria sourceKind=channel hop=0');
    expect(exFb.err).toContain('rule front-webhook: front outcome=fallback_no_host session=fallback-sess agent=default');

    // Resolved case (host connected with 'front' hook)
    const h = await w.host({ callouts: ['front'] });
    h.onRequest('policy', () => ({ sessionKey: 'resolved-front', reason: 'active tab' }));
    const rResolved = await w.chat.inject({
      id: 'm-cli-ok',
      sender: { channelUserId: 'alice', evidence: 'platform_signed' },
      text: 'hello resolved',
    });
    await until(() => w.gw.hub.log.read('resolved-front', 0).some((e) => e.body.t === 'turn.completed'));

    const exOk = await cli(['explain', '--socket', w.config.socketPath, rResolved.inputId!]);
    expect(exOk.code).toBe(0);
    const jsonOk = JSON.parse(exOk.out) as RouteExplanation;
    expect(jsonOk.matched[0]).toMatchObject({
      bindingId: 'front-webhook',
      matchedCriteria: { sourceKind: 'channel', hop: 0 },
      front: { outcome: 'resolved', sessionKey: 'resolved-front', agent: 'default', reason: 'active tab' },
    });
    expect(exOk.err).toContain('rule front-webhook: matchedCriteria sourceKind=channel hop=0');
    expect(exOk.err).toContain('rule front-webhook: front outcome=resolved session=resolved-front agent=default reason=active tab');
  });
});
