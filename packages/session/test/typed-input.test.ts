import { describe, expect, it } from 'vitest';
import type { InputRecord, SessionEvent } from '@agents-io/protocol';
import { isExternalInput } from '../src/index.js';
import { ManualHarness, bodies, draft, input, setup, until } from './helpers.js';

/*
 * HX-13 (decision 68): a prompt the session took that no input of the lane's carried (typed in its
 * terminal, or a message another agent wrote there) is recorded as the input it is: `input.admitted`
 * under the item's id, its words and its image blocks as content, taken by its turn, before the item.
 * The `user_message` of a turn the lane gave inputs to stays only their typed form.
 */

const pane = { input: 'pane', answers: 'screen', interrupt: 'keys', fidelity: 'transcript', where: 'herdr w1:p9', note: 'typed into herdr w1:p9' } as const;
const REF = `sha256:${'a'.repeat(64)}`;

async function session() {
  const harness = new ManualHarness();
  const env = setup({ harness, observable: true });
  env.hub.append('s1', draft({ t: 'session.bound', nativeId: 'm_x/u1', observe: pane }));
  await env.lane.command({ type: 'input', sessionKey: 's1', input: input('first'), mode: 'queue' });
  await until(() => harness.session !== undefined && harness.session.starts.length === 1);
  const s = harness.session!;
  return { ...env, s };
}

const admitted = (evs: SessionEvent[]) => evs.filter((e) => e.body.t === 'input.admitted');

describe('a prompt the host did not admit is recorded as an input (HX-13)', () => {
  it('a prompt typed in the terminal, with an image, is input.admitted with its text and image block, consumed by its turn, before the item; once #HX-13', async () => {
    const { s, events } = await session();
    const host = s.starts[0]!;
    // The host's own turn: its user_message is the typed form of its input, nothing more.
    s.push({ t: 'item.completed', item: { itemId: 'user:h:0', type: 'user_message', title: 'first', status: 'completed' } }, { turnId: host.turnId });
    s.complete(host.turnId, [host.inputs[0]!.inputId]);
    await until(() => bodies(events(), 'turn.completed').length === 1);
    expect(admitted(events()).map((e) => e.body.t === 'input.admitted' && e.body.inputId)).toEqual([host.inputs[0]!.inputId]);

    s.push({ t: 'turn.started', turnId: 'o:p-1', inputIds: [], replyRoute: null, initiator: 'foreign' }, { turnId: 'o:p-1' });
    const item = { itemId: 'user:u-1:0', type: 'user_message' as const, title: 'what is this [Image #1] [1 image]', status: 'completed' as const, inputSummary: 'what is this [Image #1]', content: [{ type: 'image' as const, ref: REF, mime: 'image/png' }] };
    s.push({ t: 'item.completed', item }, { turnId: 'o:p-1' });
    // Read again (an executor restarted): the same prompt is not a second input.
    s.push({ t: 'item.completed', item }, { turnId: 'o:p-1' });
    s.push({ t: 'turn.completed', turnId: 'o:p-1', status: 'completed' }, { turnId: 'o:p-1' });
    await until(() => bodies(events(), 'turn.completed').length === 2);

    const evs = events();
    const typed = admitted(evs).filter((e) => e.body.t === 'input.admitted' && e.body.inputId === 'user:u-1:0');
    expect(typed).toHaveLength(1);
    const e = typed[0]!;
    expect(e.turnId).toBe('o:p-1');
    expect(e.body).toMatchObject({
      t: 'input.admitted',
      disposition: 'new_turn',
      input: {
        inputId: 'user:u-1:0',
        origin: { kind: 'human', principal: null, evidence: 'none', adapter: 'terminal' },
        content: [{ type: 'text', text: 'what is this [Image #1]' }, { type: 'image', ref: REF, mime: 'image/png' }],
        replyRoute: null,
      },
    });
    const at = evs.indexOf(e);
    expect(evs[at + 1]!.body).toEqual({ t: 'input.consumed', inputIds: ['user:u-1:0'], turnId: 'o:p-1' });
    const itemAt = evs.findIndex((x) => x.body.t === 'item.completed' && x.body.item.itemId === 'user:u-1:0');
    expect(itemAt).toBeGreaterThan(at + 1);
    // The turn typed in the terminal ends as it ran: its input is its own, not one it was not given.
    expect(bodies(evs, 'turn.completed').at(-1)).toMatchObject({ turnId: 'o:p-1', status: 'completed' });
    // A human prompt typed at this session's own terminal is not external for its own session,
    // while another session's terminal input still is.
    const typedInput = (e.body as { input: InputRecord }).input;
    expect(isExternalInput(typedInput, 's1')).toBe(false);
    expect(isExternalInput(typedInput, 's-other')).toBe(true);
  });

  it('a message another agent wrote into the terminal is an agent input with its sender #HX-13', async () => {
    const { s, events } = await session();
    s.complete(s.starts[0]!.turnId, [s.starts[0]!.inputs[0]!.inputId]);
    await until(() => bodies(events(), 'turn.completed').length === 1);
    s.push({ t: 'turn.started', turnId: 'o:p-2', inputIds: [], replyRoute: null, initiator: 'harness' }, { turnId: 'o:p-2' });
    s.push({ t: 'item.completed', item: { itemId: 'user:u-2:0', type: 'user_message', title: 'please review', status: 'completed', from: { kind: 'agent', name: 'reviewer', nativeId: 'n-9' } } }, { turnId: 'o:p-2' });
    await until(() => admitted(events()).length === 2);
    const agentAdmitted = admitted(events())[1]!.body as { inputId: string; input: InputRecord };
    expect(agentAdmitted).toMatchObject({
      inputId: 'user:u-2:0',
      input: { origin: { kind: 'agent', principal: null }, cause: { peer: 'reviewer', basis: 'none' }, content: [{ type: 'text', text: 'please review' }], channelContext: { senderName: 'reviewer', senderNativeId: 'n-9' } },
    });
    // Another agent's message in the terminal still counts as external (unknown chain).
    expect(isExternalInput(agentAdmitted.input, 's1')).toBe(true);
  });
});
