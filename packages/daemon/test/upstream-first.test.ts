import { describe, expect, it } from 'vitest';
import type { ClientCommand, Decision } from '@agents-io/protocol';
import { LocalClient } from '@agents-io/kernel';
import type { FakeTurnApi, FakeTurnScript } from '@agents-io/testkit';
import { cleanups, daemon, until, type World } from './helpers.js';

/*
 * A dispatched session's request goes first to the agent that dispatched it (`default:request-lifecycle`'s upstream
 * answer step): that agent is asked as an agent a rule gave answer standing is, the person's inbox holds it as
 * `pending_agent`, and the person answers it alone once it is passed up or its time is up. A session the owner
 * started keeps today's way: the inbox, at once.
 */

const promptTextOf = (t: FakeTurnApi): string =>
  t.inputs
    .flatMap((i) => i.content)
    .map((c) => (c.type === 'text' ? c.text : ''))
    .join('\n');
const sessionKeyOf = (t: FakeTurnApi): string => t.inputs[0]!.replyRoute.conversationId;

async function untilAsync<T>(get: () => Promise<T | undefined | false>, ms = 5000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await get();
    if (v !== undefined && v !== false) return v;
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 15));
  }
}

async function sessionClient(w: World, sessionKey: string, agent: string): Promise<LocalClient> {
  const minted = w.gw.sessionTokens.mint({ hostId: 'h_aaaaaaaaaaaaaaaa', sessionKey, agent, machineId: null, bid: null });
  const client = await LocalClient.connect(w.config.socketPath, { token: minted.token });
  cleanups.push(() => client.close());
  return client;
}

describe('a request goes to the agent above it first (default:request-lifecycle upstream step) #IR-1 #RQ-8', () => {
  it.each(['s:lead', 'role:review', 'reassigned'])("%s: the dispatcher is asked, the inbox holds it as pending_agent, the dispatcher's answer reaches the worker; an owner-started session asks the person", async (target) => {
    const decisions: Array<{ id: string; decision: Decision }> = [];
    const leadPrompts: string[] = [];
    let lead!: LocalClient;
    let release!: () => void;
    const released = new Promise<void>((r) => (release = r));

    const script: FakeTurnScript = async (t) => {
      const sk = sessionKeyOf(t);
      const text = promptTextOf(t);
      if (sk === 's:worker' || sk === 's:solo') {
        const id = sk === 's:worker' ? 'q-next' : 'q-solo';
        t.emit({
          t: 'request.opened',
          requestId: id,
          kind: 'question',
          title: 'Next step',
          risk: {},
          questions: [{ id: 'menu', text: 'Which should I do next?', options: [{ label: 'Fix the text' }, { label: 'Change the rule' }] }],
          allowedDecisions: ['answer', 'deny'],
          allowAlways: false,
          defaultDeny: false,
        });
        const d = await t.waitDecision(id);
        decisions.push({ id, decision: d });
        t.emit({ t: 'text.snapshot', text: 'went on', final: true }, { audience: 'answer' });
        return;
      }
      if (sk === 's:lead' && text.includes('Request ID: q-next')) {
        leadPrompts.push(text);
        await released;
        const res = await lead.command({ type: 'resolve', sessionKey: 's:worker', requestId: 'q-next', decision: { kind: 'answer', answers: { menu: 'Change the rule' } } } as unknown as ClientCommand);
        expect(res).toMatchObject({ ok: true, settled: true });
        t.emit({ t: 'text.snapshot', text: 'answered my worker', final: true }, { audience: 'answer' });
        return;
      }
      t.emit({ t: 'text.snapshot', text: 'ok', final: true }, { audience: 'answer' });
    };

    const w = await daemon({
      script,
      policy: { resolve: async () => ({ kind: 'human', principals: ['fake:alice', 'local:me'], routes: [] }) },
      raw: { policy: { owners: ['fake:alice'] }, agents: { worker: { harness: 'claude-code' }, lead: { harness: 'claude-code' } }, defaultAgent: 'worker' },
    });
    const owner = await w.client();
    await owner.createSession({ sessionKey: 's:lead', agent: 'lead' });
    if (target !== 's:lead') await owner.setSessionRole('s:lead', 'review');
    await owner.createSession({ sessionKey: 's:worker', agent: 'worker', ...(target === 'reassigned' ? {} : { dispatchedBy: target }) });
    if (target === 'reassigned') {
      expect(w.gw.setSessionUpstream('s:worker', 'review', { kind: 'system', principal: { id: 'host', labels: ['host'] }, evidence: 'device_only', via: 'host', adapter: 'host' }).ok).toBe(true);
    }
    await owner.createSession({ sessionKey: 's:solo', agent: 'worker' });
    lead = await sessionClient(w, 's:lead', 'lead');

    // The worker's question: its dispatcher is asked, and the inbox holds it as waiting on that agent.
    await owner.input('s:worker', 'go');
    const held = await untilAsync(async () => (await owner.requestsList({ sessionKey: 's:worker' })).requests.find((r) => r.requestId === 'q-next' && r.waitState === 'pending_agent'));
    expect(held.appointed).toMatchObject({ sessionKey: 's:lead' });
    expect(held.resolverKind).toBe('agent');
    release();
    await until(() => decisions.some((d) => d.id === 'q-next'), 8000);
    expect(leadPrompts[0]).toContain('rule default:request-lifecycle step 0');
    expect(decisions.find((d) => d.id === 'q-next')?.decision).toEqual({ kind: 'answer', answers: { menu: 'Change the rule' } });
    const resolved = w.gw.hub.log
      .read('s:worker', 0)
      .find((e) => e.body.t === 'request.resolved' && (e.body as { requestId?: string }).requestId === 'q-next')?.body as { by?: { kind?: string } } | undefined;
    expect(resolved?.by?.kind).toBe('agent');

    // A session the owner started: the person is asked, at once, as before.
    await owner.input('s:solo', 'go');
    const solo = await untilAsync(async () => (await owner.requestsList({ sessionKey: 's:solo' })).requests.find((r) => r.requestId === 'q-solo'));
    expect(solo.waitState).not.toBe('pending_agent');
    expect(solo.resolverKind).toBe('human');
    expect(leadPrompts.every((p) => !p.includes('q-solo'))).toBe(true);
    await owner.command({ type: 'resolve', sessionKey: 's:solo', requestId: 'q-solo', decision: { kind: 'answer', answers: { menu: 'Fix the text' } } } as unknown as ClientCommand);
    await until(() => decisions.some((d) => d.id === 'q-solo'), 5000);
  });
});
