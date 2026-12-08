import { describe, expect, it } from 'vitest';
import { emptyAttention, foldAttention } from '../src/attention.js';
import { ManualHarness, bodies, draft, input, setup, until } from './helpers.js';

/*
 * Admission on an observed terminal agent's session (docs/design/observe-only §5.5): typed input is
 * refused with the read-only reason, on the sender's route, while the session declares
 * `input: "none"`; where it takes input, only an owner may send. Read from the log at the first input
 * (a module agent's session, `observable`) and from the harness's `session.bound` afterwards.
 * Typed input its terminal refused (`agent_blocked`, observe-only §5.3; session-placement §5.2): kept
 * for the session's next idle signal, then tried again (once for an observed session, for
 * `blockedRetryMs` for a pane-hosted one), then rejected with the terminal's reason on its route.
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

  it('a session that takes input: owners only (terminal_owner_only); without `observable` the log is not read', async () => {
    const harness = new ManualHarness();
    const { lane, hub, events } = setup({ harness, observable: true });
    hub.append('s1', draft({ t: 'session.bound', nativeId: 'm_x/5b1e', observe: { ...readOnly, input: 'pane' } }));
    const guest = input('hi', { principal: 'fake:guest', labels: [] });
    expect(await lane.command({ type: 'input', sessionKey: 's1', input: guest, mode: 'queue' })).toMatchObject({ ok: false, reason: 'terminal_owner_only' });
    const owner = input('hi');
    expect(await lane.command({ type: 'input', sessionKey: 's1', input: owner, mode: 'queue' })).toMatchObject({ ok: true });
    await until(() => harness.session !== undefined);

    const plain = setup({ harness: new ManualHarness() });
    plain.hub.append('s1', draft({ t: 'session.bound', nativeId: 'n', observe: readOnly }));
    expect(await plain.lane.command({ type: 'input', sessionKey: 's1', input: input('x'), mode: 'queue' })).toMatchObject({ ok: true });
    expect(bodies(events(), 'input.rejected')).toHaveLength(1);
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

  it('a menu card of a terminal that takes keys (answers: screen) is never answered automatically: no auto deny, no deadline; an owner answers it and only then does the decision reach the harness; a cancelled one presses nothing #OV-5', async () => {
    const harness = new ManualHarness();
    const { lane, events } = setup({ harness, requestTimeoutMs: 50 });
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
    // Under the default policy nobody the turn names could be asked: it waits for a person, past the deadline.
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

  it('agent_blocked: the input waits for the next idle signal (not a timer), is tried once more, then rejected with the reason on its route; a refusal after the paste is rejected at once', async () => {
    const harness = new ManualHarness();
    const { lane, hub, events } = setup({ harness, observable: true });
    hub.append('s1', draft({ t: 'session.bound', nativeId: 'm_x/5b1e', observe: { ...readOnly, input: 'pane', note: 'messages are typed into herdr default w1:p1 as you' } }));
    const i = input('please fix it');
    expect(await lane.command({ type: 'input', sessionKey: 's1', input: i, mode: 'queue' })).toMatchObject({ ok: true });
    await until(() => harness.session !== undefined && harness.session.starts.length === 1);
    const s = harness.session!;
    const blocked = (turnId: string, retryable = true) => s.push({ t: 'turn.completed', turnId, status: 'failed', error: { code: 'agent_blocked', retryable, message: 'herdr default w1:p1: someone is typing in the terminal' } }, { turnId });
    blocked(s.starts[0]!.turnId);
    await new Promise((r) => setTimeout(r, 60));
    // Held: no second start until the terminal is idle again.
    expect(s.starts).toHaveLength(1);
    expect(bodies(events(), 'input.rejected')).toEqual([]);
    s.push({ t: 'session.state', state: 'idle' });
    await until(() => s.starts.length === 2);
    expect(s.starts[1]!.inputs.map((x) => x.inputId)).toEqual([i.inputId]);
    blocked(s.starts[1]!.turnId);
    await until(() => bodies(events(), 'input.rejected').length === 1);
    expect(bodies(events(), 'input.rejected')).toEqual([{ t: 'input.rejected', inputIds: [i.inputId], reason: 'agent_blocked: herdr default w1:p1: someone is typing in the terminal', replyRoute: i.replyRoute }]);
    s.push({ t: 'session.state', state: 'idle' });
    await new Promise((r) => setTimeout(r, 30));
    expect(s.starts).toHaveLength(2);
    // Pasted, not sent (the box differed): not retried.
    const j = input('second');
    await lane.command({ type: 'input', sessionKey: 's1', input: j, mode: 'queue' });
    await until(() => s.starts.length === 3);
    blocked(s.starts[2]!.turnId, false);
    await until(() => bodies(events(), 'input.rejected').length === 2);
    expect(bodies(events(), 'input.rejected')[1]).toMatchObject({ inputIds: [j.inputId], reason: expect.stringMatching(/^agent_blocked: /) });
  });

  it('a pane-hosted session keeps trying at each idle signal until blockedRetryMs, then rejects it with the reason; the rest of the queue moves', async () => {
    const harness = new ManualHarness();
    const { lane, hub, events } = setup({ harness, observable: true, blockedRetryMs: 300 });
    hub.append('s1', draft({ t: 'session.bound', nativeId: 'm_x/u1', observe: { ...readOnly, input: 'pane', origin: 'pane', note: 'messages are typed into herdr w1:p3' } }));
    const i = input('hi');
    await lane.command({ type: 'input', sessionKey: 's1', input: i, mode: 'queue' });
    await until(() => harness.session !== undefined && harness.session.starts.length === 1);
    const s = harness.session!;
    const blocked = (k: number) => s.push({ t: 'turn.completed', turnId: s.starts[k]!.turnId, status: 'failed', error: { code: 'agent_blocked', retryable: true, message: 'herdr w1:p3: it is working' } }, { turnId: s.starts[k]!.turnId });
    for (let k = 0; k < 3; k += 1) {
      blocked(k);
      await new Promise((r) => setTimeout(r, 20));
      s.push({ t: 'session.state', state: 'idle' });
      await until(() => s.starts.length === k + 2);
    }
    blocked(3);
    // No idle signal any more: past blockedRetryMs the input is rejected with the reason.
    await until(() => bodies(events(), 'input.rejected').length === 1, 2000);
    expect(bodies(events(), 'input.rejected')[0]).toMatchObject({ inputIds: [i.inputId], reason: 'agent_blocked: herdr w1:p3: it is working', replyRoute: i.replyRoute });
    const j = input('next');
    await lane.command({ type: 'input', sessionKey: 's1', input: j, mode: 'queue' });
    await until(() => s.starts.length === 5);
  });

  it('hosted pane (origin: "pane") allows trusted kernel system wakes and policy-admitted inputs (no terminal_owner_only), while hand-opened observed sessions still refuse them as terminal_owner_only #WN-3 #OV-4', async () => {
    const sysInput = (adapter: 'listen' | 'timer' | 'schedule' | 'host', text: string) => ({
      ...input(text),
      origin: { kind: 'system' as const, principal: { id: `system:${adapter}`, labels: ['system'] }, evidence: 'device_only' as const, via: `${adapter}:1`, adapter },
    });

    // 1. Hosted pane (`origin: 'pane'`, `input: 'pane'`): accepts listen, timer, schedule, host system inputs and policy-admitted inputs (never `terminal_owner_only`).
    const paneHarness = new ManualHarness();
    const pane = setup({ harness: paneHarness, observable: true });
    pane.hub.append('s1', draft({ t: 'session.bound', nativeId: 'm_x/p1', observe: { ...readOnly, input: 'pane', origin: 'pane' } }));
    for (const adapter of ['listen', 'timer', 'schedule', 'host'] as const) {
      expect(await pane.lane.command({ type: 'input', sessionKey: 's1', input: sysInput(adapter, `wake ${adapter}`), mode: 'queue' })).toMatchObject({ ok: true });
    }
    const guest = input('guest hi', { principal: 'fake:guest', labels: [] });
    expect(await pane.lane.command({ type: 'input', sessionKey: 's1', input: guest, mode: 'queue' })).toMatchObject({ ok: true });

    // 2. Hosted pane with `input: 'none'` still refuses read_only.
    const roPane = setup({ harness: new ManualHarness(), observable: true });
    roPane.hub.append('s1', draft({ t: 'session.bound', nativeId: 'm_x/p2', observe: { ...readOnly, input: 'none', origin: 'pane' } }));
    expect(await roPane.lane.command({ type: 'input', sessionKey: 's1', input: sysInput('timer', 'wake'), mode: 'queue' })).toMatchObject({
      ok: false,
      reason: expect.stringMatching(/^read_only: /),
    });

    // 3. Hand-opened observed session (`origin` absent / !== 'pane'): strictly refuses system inputs and guests (`terminal_owner_only`).
    const hand = setup({ harness: new ManualHarness(), observable: true });
    hand.hub.append('s1', draft({ t: 'session.bound', nativeId: 'm_x/h1', observe: { ...readOnly, input: 'pane' } }));
    for (const adapter of ['listen', 'timer', 'schedule', 'host'] as const) {
      expect(await hand.lane.command({ type: 'input', sessionKey: 's1', input: sysInput(adapter, `wake ${adapter}`), mode: 'queue' })).toMatchObject({
        ok: false,
        reason: 'terminal_owner_only',
      });
    }
    expect(await hand.lane.command({ type: 'input', sessionKey: 's1', input: guest, mode: 'queue' })).toMatchObject({
      ok: false,
      reason: 'terminal_owner_only',
    });
  });
});
