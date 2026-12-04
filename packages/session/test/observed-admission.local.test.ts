import { describe, expect, it } from 'vitest';
import { emptyAttention, foldAttention } from '../src/attention.js';
import { ManualHarness, bodies, draft, input, setup, until } from './helpers.js';

/*
 * Admission on an observed terminal agent's session (docs/design/observe-only §5.5): typed input is
 * refused with the read-only reason, on the sender's route, while the session declares
 * `input: "none"`; where it takes input, only an owner may send. Read from the log at the first input
 * (a module agent's session, `observable`) and from the harness's `session.bound` afterwards.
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
});
