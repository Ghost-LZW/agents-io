import { describe, expect, it } from 'vitest';
import { emptyAttention, foldAttention } from '../src/attention.js';
import { ManualHarness, bodies, draft, input, policy, setup, until } from './helpers.js';

/*
 * Admission on an observed terminal agent's session (docs/design/observe-only §5.5): typed input is
 * refused with the read-only reason, on the sender's route, while the session declares
 * `input: "none"`; where it takes input, what `policy.admit` admits is typed in, as for any session and
 * whoever started the terminal (decision 68). Read from the log at the first input
 * (a module agent's session, `observable`) and from the harness's `session.bound` afterwards.
 * Typed input its terminal refused (`agent_blocked`, observe-only §5.3): held, IN-10
 * (`held-queue.test.ts`).
 */

const readOnly = { input: 'none', answers: 'none', interrupt: 'none', fidelity: 'transcript', where: 'iTerm2', note: 'read only: iTerm2; type in its terminal' };

describe('observed session admission (observe-only §5.5)', () => {
  it('input: none → input.rejected read_only: <note>, with the reply route; nothing reaches the harness', async () => {
    const harness = new ManualHarness();
    const { lane, hub, events } = setup({ harness, observable: true });
    hub.append('s1', draft({ t: 'session.bound', nativeId: 'm_x/5b1e', observe: readOnly }));
    const i = input('please fix it');
    const r = await lane.command({ type: 'input', sessionKey: 's1', input: i, mode: 'queue' });
    expect(r).toMatchObject({ ok: false, reason: 'read_only: read only: iTerm2; type in its terminal' });
    expect(bodies(events(), 'input.rejected')).toEqual([{ t: 'input.rejected', inputIds: [i.inputId], reason: 'read_only: read only: iTerm2; type in its terminal', replyRoute: i.replyRoute }]);
    expect(harness.session).toBeUndefined();
  });

  it('a hand-opened terminal that takes input admits a non-owner as any session does (decision 68); without `observable` the log is not read', async () => {
    const harness = new ManualHarness();
    const { lane, hub, events } = setup({ harness, observable: true });
    hub.append('s1', draft({ t: 'session.bound', nativeId: 'm_x/5b1e', observe: { ...readOnly, input: 'pane', note: 'messages are typed into herdr w1:p1' } }));
    const guest = input('hi', { principal: 'fake:guest', labels: [] });
    expect(await lane.command({ type: 'input', sessionKey: 's1', input: guest, mode: 'queue' })).toMatchObject({ ok: true });
    const owner = input('hi');
    expect(await lane.command({ type: 'input', sessionKey: 's1', input: owner, mode: 'queue' })).toMatchObject({ ok: true });
    await until(() => harness.session !== undefined);

    const plain = setup({ harness: new ManualHarness() });
    plain.hub.append('s1', draft({ t: 'session.bound', nativeId: 'n', observe: readOnly }));
    expect(await plain.lane.command({ type: 'input', sessionKey: 's1', input: input('x'), mode: 'queue' })).toMatchObject({ ok: true });
    expect(bodies(events(), 'input.rejected')).toHaveLength(0);
  });

  it('a session.bound with observe from the open harness counts from then on', async () => {
    const harness = new ManualHarness();
    const { lane } = setup({ harness });
    expect(await lane.command({ type: 'input', sessionKey: 's1', input: input('first'), mode: 'queue' })).toMatchObject({ ok: true });
    await until(() => harness.session !== undefined && harness.session.starts.length === 1);
    const s = harness.session!;
    s.complete(s.starts[0]!.turnId, [s.starts[0]!.inputs[0]!.inputId]);
    s.push({ t: 'session.bound', nativeId: 'n', observe: readOnly });
    await new Promise((r) => setTimeout(r, 20));
    expect(await lane.command({ type: 'input', sessionKey: 's1', input: input('second'), mode: 'queue' })).toMatchObject({ ok: false, reason: expect.stringMatching(/^read_only: /) });
  });

  it('a choiceless request on a read-only observed session (herdr blocked) waits for the terminal under the default policy: no auto deny, no deadline, needs a person #OV-3', async () => {
    const harness = new ManualHarness();
    const { lane, events } = setup({ harness, requestTimeoutMs: 50 });
    expect(await lane.command({ type: 'input', sessionKey: 's1', input: input('first'), mode: 'queue' })).toMatchObject({ ok: true });
    await until(() => harness.session !== undefined && harness.session.starts.length === 1);
    const s = harness.session!;
    s.complete(s.starts[0]!.turnId, [s.starts[0]!.inputs[0]!.inputId]);
    s.push({ t: 'session.bound', nativeId: 'n', observe: readOnly });
    // The terminal's own turn (no reply route, no owner, no inputs: nobody the policy could ask).
    s.push({ t: 'turn.started', turnId: 'o:p-1', inputIds: [], replyRoute: null, initiator: 'foreign' }, { turnId: 'o:p-1' });
    const blocked = { t: 'request.opened', requestId: 'b:k:o:p-1:s3', kind: 'question', title: 'Claude Code is waiting for an answer in its terminal', risk: {}, questions: [{ id: 'blocked', text: 'Waiting for an answer in its terminal (iTerm2).' }], allowedDecisions: [], allowAlways: false, defaultDeny: false } as const;
    s.push(blocked as never, { turnId: 'o:p-1' });
    await until(() => bodies(events(), 'request.opened').length === 1);
    // Past the session's request deadline: still open, nobody here can answer it.
    await new Promise((r) => setTimeout(r, 120));
    expect(bodies(events(), 'request.resolved')).toEqual([]);
    expect(bodies(events(), 'request.opened')[0]).toMatchObject({ requestId: blocked.requestId, resolver: { kind: 'human', principals: [], routes: [] } });
    expect(events().filter((e) => e.body.t === 'request.opened')[0]!.audience).toBe('approval');
    const attention = () => events().reduce(foldAttention, emptyAttention());
    expect(attention()).toMatchObject({ state: 'needs_you', reasons: expect.arrayContaining([expect.objectContaining({ kind: 'request', requestId: blocked.requestId })]) });
    expect(await lane.command({ type: 'resolve', sessionKey: 's1', requestId: blocked.requestId, decision: { kind: 'deny' }, origin: input('x').origin } as never)).toMatchObject({ ok: false });
    expect(s.responses).toEqual([]);
    // Answered in the terminal: the executor's request.resolved settles it.
    s.push({ t: 'request.resolved', requestId: blocked.requestId, decision: null, by: { kind: 'harness' } } as never, { turnId: 'o:p-1' });
    await until(() => bodies(events(), 'request.resolved').length === 1);
    expect(bodies(events(), 'request.resolved')[0]).toMatchObject({ by: { kind: 'harness' } });
    expect(attention().reasons.some((r) => r.kind === 'request')).toBe(false);
  });

  it('a menu card of a terminal that takes keys (answers: screen) on a turn the person started there: the policy has nobody to ask, so no auto deny is pressed; it waits for a person; an owner answers it and the decision reaches the harness; a cancelled one presses nothing #OV-5', async () => {
    const harness = new ManualHarness();
    // The default policy's answer for a turn it cannot tell the person of (a restricted run): an automatic deny.
    const { lane, events } = setup({ harness, policy: policy({ resolve: async () => ({ kind: 'auto', decision: { kind: 'deny', message: 'not allowed in restricted profile' } }) }) });
    expect(await lane.command({ type: 'input', sessionKey: 's1', input: input('first'), mode: 'queue' })).toMatchObject({ ok: true });
    await until(() => harness.session !== undefined && harness.session.starts.length === 1);
    const s = harness.session!;
    s.complete(s.starts[0]!.turnId, [s.starts[0]!.inputs[0]!.inputId]);
    s.push({ t: 'session.bound', nativeId: 'n', observe: { ...readOnly, input: 'pane', answers: 'screen', interrupt: 'keys', note: 'messages are typed into herdr w1:p1 as you' } });
    s.push({ t: 'turn.started', turnId: 'o:p-1', inputIds: [], replyRoute: null, initiator: 'foreign' }, { turnId: 'o:p-1' });
    const card = { t: 'request.opened', requestId: 'm:k:1a2b3c4d:aabbcc', kind: 'tool_approval', title: 'Claude Code asks in herdr w1:p1: Do you want to proceed?', risk: {}, inputPreview: 'Bash command\nls', allowedDecisions: ['allow_once', 'allow_session', 'deny'], allowAlways: true, defaultDeny: false } as const;
    s.push(card as never, { turnId: 'o:p-1' });
    await until(() => bodies(events(), 'request.opened').length === 1);
    await new Promise((r) => setTimeout(r, 120));
    // Under the default policy nobody the turn names could be asked (its automatic deny): a person is at the terminal, so it waits for one (decision 68).
    expect(bodies(events(), 'request.resolved')).toEqual([]);
    expect(bodies(events(), 'request.opened')[0]).toMatchObject({ requestId: card.requestId, resolver: { kind: 'human', note: 'messages are typed into herdr w1:p1 as you' } });
    expect(s.responses).toEqual([]);
    // A guest cannot answer it; an owner (as one may type there) can, and the decision reaches the harness.
    expect(await lane.command({ type: 'resolve', sessionKey: 's1', requestId: card.requestId, decision: { kind: 'allow_once' }, origin: input('x', { principal: 'fake:guest', labels: [] }).origin } as never)).toMatchObject({ ok: false, reason: 'not_eligible' });
    expect(await lane.command({ type: 'resolve', sessionKey: 's1', requestId: card.requestId, decision: { kind: 'allow_session' }, origin: input('x').origin } as never)).toMatchObject({ ok: true });
    await until(() => s.responses.length === 1);
    expect(s.responses[0]).toMatchObject({ requestId: card.requestId, decision: { kind: 'allow_session' } });
    // Cancelled (not a person's answer): resolved on the host, nothing pressed.
    const second = { ...card, requestId: 'm:k:1a2b3c4d:ddeeff' };
    s.push(second as never, { turnId: 'o:p-1' });
    await until(() => bodies(events(), 'request.opened').length === 2);
    lane.cancelRequest(second.requestId, 'held');
    await until(() => bodies(events(), 'request.resolved').length === 2);
    await new Promise((r) => setTimeout(r, 20));
    expect(s.responses).toHaveLength(1);
    // The executor's choiceless request (no choices: "waiting in its terminal") is answered there only: nobody here can, nothing reaches the harness.
    const waiting = { t: 'request.opened', requestId: 'b:k:o:p-1:s7', kind: 'question', title: 'Claude Code is waiting for an answer in its terminal', risk: {}, questions: [{ id: 'blocked', text: 'Waiting.' }], allowedDecisions: [], allowAlways: false, defaultDeny: false } as const;
    s.push(waiting as never, { turnId: 'o:p-1' });
    await until(() => bodies(events(), 'request.opened').length === 3);
    expect(bodies(events(), 'request.opened')[2]).toMatchObject({ requestId: waiting.requestId, resolver: { kind: 'human', principals: [] } });
    expect(await lane.command({ type: 'resolve', sessionKey: 's1', requestId: waiting.requestId, decision: { kind: 'deny' }, origin: input('x').origin } as never)).toMatchObject({ ok: false, reason: 'not_eligible' });
    expect(s.responses).toHaveLength(1);
  });

  it('a terminal that takes input, host-started (origin: "pane") or hand-opened, admits system wakes and policy-admitted inputs alike; only input: none refuses (read_only) #WN-3 #OV-4', async () => {
    const sysInput = (adapter: 'listen' | 'timer' | 'schedule' | 'host', text: string) => ({
      ...input(text),
      origin: { kind: 'system' as const, principal: { id: `system:${adapter}`, labels: ['system'] }, evidence: 'device_only' as const, via: `${adapter}:1`, adapter },
    });

    // 1. Host-started tab (`origin: 'pane'`, `input: 'pane'`): accepts listen, timer, schedule, host system inputs and policy-admitted inputs.
    const paneHarness = new ManualHarness();
    const pane = setup({ harness: paneHarness, observable: true });
    pane.hub.append('s1', draft({ t: 'session.bound', nativeId: 'm_x/p1', observe: { ...readOnly, input: 'pane', origin: 'pane' } }));
    for (const adapter of ['listen', 'timer', 'schedule', 'host'] as const) {
      expect(await pane.lane.command({ type: 'input', sessionKey: 's1', input: sysInput(adapter, `wake ${adapter}`), mode: 'queue' })).toMatchObject({ ok: true });
    }
    const guest = input('guest hi', { principal: 'fake:guest', labels: [] });
    expect(await pane.lane.command({ type: 'input', sessionKey: 's1', input: guest, mode: 'queue' })).toMatchObject({ ok: true });

    // 2. `input: 'none'` refuses read_only, whoever started the terminal.
    const roPane = setup({ harness: new ManualHarness(), observable: true });
    roPane.hub.append('s1', draft({ t: 'session.bound', nativeId: 'm_x/p2', observe: { ...readOnly, input: 'none', origin: 'pane' } }));
    expect(await roPane.lane.command({ type: 'input', sessionKey: 's1', input: sysInput('timer', 'wake'), mode: 'queue' })).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/^read_only: /),
    });

    const roHand = setup({ harness: new ManualHarness(), observable: true });
    roHand.hub.append('s1', draft({ t: 'session.bound', nativeId: 'm_x/h2', observe: { ...readOnly, input: 'none' } }));
    expect(await roHand.lane.command({ type: 'input', sessionKey: 's1', input: guest, mode: 'queue' })).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/^read_only: /),
    });

    // 3. Hand-opened terminal (no `origin`, `input: 'pane'`), and a host-started session resumed by hand (it loses `origin`): the same as part 1 (decision 68).
    const hand = setup({ harness: new ManualHarness(), observable: true });
    hand.hub.append('s1', draft({ t: 'session.bound', nativeId: 'm_x/h1', observe: { ...readOnly, input: 'pane', note: 'messages are typed into herdr w1:p2' } }));
    for (const adapter of ['listen', 'timer', 'schedule', 'host'] as const) {
      expect(await hand.lane.command({ type: 'input', sessionKey: 's1', input: sysInput(adapter, `wake ${adapter}`), mode: 'queue' })).toMatchObject({ ok: true });
    }
    expect(await hand.lane.command({ type: 'input', sessionKey: 's1', input: guest, mode: 'queue' })).toMatchObject({ ok: true });
    expect(bodies(hand.events(), 'input.rejected')).toEqual([]);
  });
});
