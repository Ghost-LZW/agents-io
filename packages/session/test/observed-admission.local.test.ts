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
});
