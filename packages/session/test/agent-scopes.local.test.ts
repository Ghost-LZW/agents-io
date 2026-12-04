import { describe, expect, it } from 'vitest';
import type { BindingTable, Watch } from '@agents-io/protocol';
import { Router } from '../src/router.js';

describe('Router agent inbox scopes & inbound channels', () => {
  const table: BindingTable = {
    version: '1',
    identities: [],
    bindings: [
      {
        id: 'b-group',
        match: { channel: 'lark-bot', account: 'default', conversation: 'oc_release' },
        on: 'dispatch',
        agent: 'reviewer',
        session: 'main',
      },
      {
        id: 'b-webhook',
        match: { webhook: 'github-pr' },
        on: 'dispatch',
        agent: 'reviewer',
        session: 'main',
      },
      {
        id: 'b-all-mail',
        match: { channel: 'mail' },
        on: 'context',
        agent: 'assistant',
        session: 'main',
      },
      {
        id: 'b-host-ignored',
        match: { channel: 'lark-bot', conversation: 'oc_other' },
        on: 'host',
      },
    ],
  };

  const watches: Watch[] = [
    {
      id: 'w-provider',
      source: { provider: 'gh-notifs' },
      target: { sessionKey: 'reviewer:main' },
      mode: 'trigger',
      createdBy: 'owner',
      createdAt: 1000,
    },
    {
      id: 'w-custom-session',
      source: { channel: 'mail', account: 'work', conversation: 'th_otp' },
      target: { sessionKey: 'custom-room' },
      mode: 'trigger',
      createdBy: 'owner',
      createdAt: 1001,
    },
  ];

  it('lists interactive agent scopes without slash in id and excludes task agents', () => {
    const r = new Router({
      agents: [
        { name: 'reviewer', mode: 'interactive' },
        { name: 'assistant', mode: 'interactive' },
        { name: 'runner', mode: 'task' },
      ],
      defaultAgent: 'assistant',
      config: table,
    });
    const scopes = r.listAgentScopes({
      sessions: { reviewer: { machineId: 'm1', sessionId: 's1' } },
    });
    expect(scopes).toEqual([
      { id: 'agent:reviewer', name: 'reviewer', agent: 'reviewer', session: { machineId: 'm1', sessionId: 's1' } },
      { id: 'agent:assistant', name: 'assistant', agent: 'assistant' },
    ]);
    for (const s of scopes) {
      expect(s.id).not.toContain('/');
    }
    r.close();
  });

  it('returns inbound channels from both active bindings and watches, and undefined for unknown scope', () => {
    const r = new Router({
      agents: [
        { name: 'reviewer', mode: 'interactive' },
        { name: 'assistant', mode: 'interactive' },
      ],
      defaultAgent: 'assistant',
      config: table,
    });
    const ch = r.agentInboundChannels('agent:reviewer', {
      watches,
      sessionKeys: ['custom-room'],
      connectorSource: 'agentsio',
    });
    expect(ch).toBeDefined();
    expect(ch).toEqual([
      expect.objectContaining({ source: 'agentsio', id: 'lark-bot:default:oc_release', from: 'binding', ruleId: 'b-group' }),
      expect.objectContaining({ source: 'agentsio', webhook: 'github-pr', from: 'binding', ruleId: 'b-webhook' }),
      expect.objectContaining({ source: 'agentsio', provider: 'gh-notifs', from: 'watch', ruleId: 'w-provider' }),
      expect.objectContaining({ source: 'agentsio', id: 'mail:work:th_otp', from: 'watch', ruleId: 'w-custom-session' }),
    ]);
    // Webhook and provider-only matches leave id unset so connectors expand them against real places.
    expect(ch?.[1]?.id).toBeUndefined();
    expect(ch?.[2]?.id).toBeUndefined();

    // Channel + conversation without account also omits id (avoiding wrong "default" assumption).
    const rNoAcc = new Router({
      agents: [{ name: 'ops', mode: 'interactive' }],
      defaultAgent: 'ops',
      config: {
        version: '1',
        identities: [],
        bindings: [{ id: 'b-no-acc', match: { channel: 'lark-bot', conversation: 'oc_ops' }, on: 'dispatch', agent: 'ops', session: 'main' }],
      },
    });
    const noAccCh = rNoAcc.agentInboundChannels('agent:ops', { connectorSource: 'agentsio' });
    expect(noAccCh?.[0]?.id).toBeUndefined();
    expect(noAccCh?.[0]).toMatchObject({ channel: 'lark-bot', conversation: 'oc_ops' });
    rNoAcc.close();

    // Whole-channel binding omits id (matches every item of that source).
    const assistantCh = r.agentInboundChannels('assistant', { watches: [], connectorSource: 'agentsio' });
    expect(assistantCh).toEqual([
      expect.objectContaining({ source: 'agentsio', channel: 'mail', from: 'binding', ruleId: 'b-all-mail' }),
    ]);
    expect(assistantCh?.[0]?.id).toBeUndefined();

    // Unknown scope returns undefined.
    expect(r.agentInboundChannels('agent:does-not-exist')).toBeUndefined();
    r.close();
  });
});
