import { describe, expect, it } from 'vitest';
import type { BodyOf, ClientCommand, Decision, ObserveDeclaration } from '@agents-io/protocol';
import { LocalClient } from '@agents-io/kernel';
import { FakeHarness, type FakeTurnApi, type FakeTurnScript } from '@agents-io/testkit';
import { cleanups, daemon, until, type World } from './helpers.js';

const promptTextOf = (t: FakeTurnApi): string =>
  t.inputs
    .flatMap((i) => i.content)
    .map((c) => (c.type === 'text' ? c.text : ''))
    .join('\n');

const sessionKeyOf = (t: FakeTurnApi): string => t.inputs[0]!.replyRoute.conversationId;

const question = (requestId: string): BodyOf<'request.opened'> => ({
  t: 'request.opened',
  requestId,
  kind: 'question',
  title: `Question ${requestId}`,
  risk: {},
  questions: [{ id: 'q0', text: 'Go ahead?' }],
  allowedDecisions: ['answer', 'deny'],
  allowAlways: false,
  defaultDeny: false,
});

/** A terminal a person resumed or opened by hand (no `origin: "pane"`), typed into through its pane. */
const handTerminal = (answers: 'native' | 'screen'): ObserveDeclaration => ({
  input: 'pane',
  answers,
  interrupt: 'keys',
  fidelity: 'transcript',
  where: 'herdr w2:p9',
  pane: { mux: 'herdr', server: 'default', id: 'w2:p9' },
});

async function sessionClient(w: World, sessionKey: string, agent: string): Promise<LocalClient> {
  const minted = w.gw.sessionTokens.mint({ hostId: 'h_aaaaaaaaaaaaaaaa', sessionKey, agent, machineId: null, bid: null });
  const client = await LocalClient.connect(w.config.socketPath, { token: minted.token });
  cleanups.push(() => client.close());
  return client;
}

describe('one kind of session (decisions 56 and 68)', () => {
  it('a hosted session, one a person resumed by hand and then the host resumed, and one a person opened are answered, listed and routed alike, screen cards too #RQ-6 #RQ-8 #RS-10', async () => {
    // A: hosted headless with an agent pin. B: the same, resumed by hand in a terminal (its binding declared
    // the terminal), then bound again by the host without one. C: a terminal a person opened, on a module's agent.
    const A = 's:hosted';
    const B = 's:hand-resumed';
    const C = 'obs:m_x/hand-opened';
    const screenHosted = 's:screen-hosted';
    const screenHand = 'obs:m_x/screen';
    const asked: Record<string, string> = { 'q-a': A, 'q-b': B, 'q-c': C, 'q-sh': screenHosted, 'q-sx': screenHand };
    const decisions = new Map<string, Decision>();
    let delegate!: LocalClient;

    const script: FakeTurnScript = async (t) => {
      const sk = sessionKeyOf(t);
      if (sk === 's:delegate') {
        const text = promptTextOf(t);
        const requestId = Object.keys(asked).find((id) => text.includes(`Request ID: ${id}`));
        if (requestId) {
          const r = await delegate.command({
            type: 'resolve',
            sessionKey: asked[requestId]!,
            requestId,
            decision: { kind: 'answer', answers: { q0: `yes for ${requestId}` } },
          } as ClientCommand);
          expect(r).toMatchObject({ ok: true, action: 'answer', settled: true });
        }
        t.emit({ t: 'text.snapshot', text: 'answered', final: true }, { audience: 'answer' });
        return;
      }
      const requestId = Object.keys(asked).find((id) => asked[id] === sk);
      if (!requestId) {
        t.emit({ t: 'text.snapshot', text: 'ok', final: true }, { audience: 'answer' });
        return;
      }
      // A hosted session whose binding now declares a terminal that answers on screen.
      if (sk === screenHosted) t.emit({ t: 'session.bound', nativeId: 'nat-screen-hosted', observe: handTerminal('screen') });
      t.emit(question(requestId));
      decisions.set(sk, await t.waitDecision(requestId));
      t.emit({ t: 'text.snapshot', text: 'done', final: true }, { audience: 'answer' });
    };

    const w = await daemon({
      script,
      policy: { resolve: async () => ({ kind: 'human', principals: ['fake:alice', 'local:me'], routes: [] }) },
      raw: {
        policy: { owners: ['fake:alice', 'local:me'] },
        agents: { 'worker-agent': { harness: 'claude-code' }, 'helper-agent': { harness: 'claude-code' } },
        defaultAgent: 'worker-agent',
        rules: [
          {
            id: 'delegate-answers',
            on: ['question'],
            when: { sessions: [A, B, C, screenHosted, screenHand], kinds: ['question'], maxRisk: 'low' },
            steps: [{ after: '0s', target: { kind: 'agent', sessionKey: 's:delegate' }, standing: 'answer', timeout: '30s' }],
          },
        ],
      },
    });
    const owner = await w.client();
    await owner.createSession({ sessionKey: 's:delegate', agent: 'helper-agent' });
    delegate = await sessionClient(w, 's:delegate', 'helper-agent');

    // The hosted sessions are pinned to their agent, as the host records it.
    for (const k of [A, B, screenHosted]) w.gw.records.setAgent(k, 'worker-agent');
    const bound = (key: string, harness: string, generation: number, nativeId: string, observe?: ObserveDeclaration) =>
      w.gw.hub.append(key, {
        ts: Date.now(),
        harness,
        generation,
        level: 'primary',
        audience: 'status',
        durability: 'durable',
        body: { t: 'session.bound', nativeId, ...(observe ? { observe } : {}) },
      });
    bound(A, 'claude-code', 1, 'nat-a');
    // B: a person resumed it in a terminal (binding 1), then the host bound it again without one (binding 2).
    bound(B, 'claude-code', 1, 'nat-b', handTerminal('screen'));
    bound(B, 'claude-code', 2, 'nat-b');
    // C and the screen one: terminals a person opened, followed by a module's agent.
    w.gw.provideAgent('obs', new FakeHarness(script, 'obs-hand'));
    bound(C, 'obs', 1, 'm_x/hand-opened', handTerminal('native'));
    bound(screenHand, 'obs', 1, 'm_x/screen', handTerminal('screen'));

    // B goes by its latest binding: no terminal holds it any more.
    expect(w.gw.index.get(B)?.observe).toBeUndefined();
    expect(w.gw.index.get(C)?.observe).toMatchObject({ answers: 'native' });

    // The rules engine plans the same agent answer for each, from the same sample (no origin of its own).
    const plans = await Promise.all([A, B, C].map((sessionKey) => owner.rulesTest({ event: 'question', sessionKey, requestKind: 'question', riskLevel: 'low' })));
    for (const p of plans) {
      expect(p.plan.agentAnswerSteps).toHaveLength(1);
      expect(p.plan.agentAnswerSteps[0]!.target).toEqual({ kind: 'agent', sessionKey: 's:delegate' });
      expect((p.notes ?? []).some((n) => n.includes('origin'))).toBe(false);
    }
    expect(plans[1]!.plan).toEqual(plans[0]!.plan);
    expect(plans[2]!.plan).toEqual(plans[0]!.plan);

    // Each is answered by the delegate.
    for (const [k, id] of [
      [A, 'q-a'],
      [B, 'q-b'],
      [C, 'q-c'],
    ] as const) {
      await owner.input(k, `ask ${id}`);
      await until(() => decisions.has(k), 8000);
      expect(decisions.get(k), k).toEqual({ kind: 'answer', answers: { q0: `yes for ${id}` } });
      const resolved = w.gw.hub.log.read(k, 0).find((e) => e.body.t === 'request.resolved' && e.body.requestId === id);
      expect(resolved?.body, k).toMatchObject({ by: { kind: 'agent' } });
    }

    // The same upstream, the same way: the owner who holds each.
    const upstreams = [A, B, C].map((k) => w.gw.resolveSessionUpstream(k));
    expect(upstreams.map((u) => u.kind)).toEqual(['owner', 'owner', 'owner']);

    // Listed as what holds each now, the physical fact (#308): only C runs a terminal UI, in its pane; who started each
    // is said for display alone (startedBy), and no listing says where a session came from (no `observed`).
    const listed = new Map(w.gw.sessions().map((s) => [s.sessionKey, s]));
    for (const k of [A, B, C]) expect(listed.get(k)?.placement, k).not.toHaveProperty('observed');
    expect([A, B, C].map((k) => listed.get(k)?.placement?.startedBy)).toEqual(['host', 'host', 'person']);
    expect([A, B, C].map((k) => listed.get(k)?.placement?.hosting)).toEqual(['headless', 'headless', 'pane']);

    // A timer for C is taken like one for A.
    for (const target of [A, C]) {
      await expect(owner.listenTimerAdd({ target, delayMs: 3_600_000, note: 'check in' }), target).resolves.toMatchObject({ target });
    }

    // A card answered in its terminal is answered by the delegate too, pressed in the pane like the owner's
    // answer, the same for a hosted session whose binding declares that terminal and a hand-opened one.
    for (const [k, id] of [
      [screenHosted, 'q-sh'],
      [screenHand, 'q-sx'],
    ] as const) {
      await owner.input(k, `ask ${id}`);
      await until(() => decisions.has(k), 8000);
      expect(decisions.get(k), k).toEqual({ kind: 'answer', answers: { q0: `yes for ${id}` } });
    }
  }, 30_000);
});
