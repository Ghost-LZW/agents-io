import { describe, expect, it } from 'vitest';
import type { HarnessOpenArgs, InputRecord, RunSpec } from '@agents-io/protocol';
import { ManualHarness, ManualSession, bodies, draft, input, setup, until } from './helpers.js';

/*
 * IN-11: a terminal that takes a message typed while the agent works (`ObserveDeclaration.typeAhead`,
 * Claude Code) gets it at once, into the turn running there, instead of the queue holding it until
 * that turn ends (IN-10). The executor types nothing while its pane shows a menu, a permission
 * prompt or a question: then the message waits in the queue as before, and goes when the terminal
 * is back at its input. A terminal without the declaration holds the queue as before.
 */

/** Like a remote executor: a turn's events come from the terminal, never from `startTurn` itself. */
class PaneSession extends ManualSession {
  override async startTurn(turnId: string, inputs: InputRecord[], run?: RunSpec) {
    this.starts.push({ turnId, inputs, ...(run ? { run } : {}) });
  }
}
class PaneHarness extends ManualHarness {
  override async open(args: HarnessOpenArgs) {
    this.session = new PaneSession(args);
    return this.session;
  }
}

const decl = (typeAhead: boolean) => ({
  input: 'pane',
  answers: 'screen',
  interrupt: 'keys',
  fidelity: 'transcript',
  where: 'herdr w1:p9',
  note: 'messages are typed into herdr w1:p9 as you',
  ...(typeAhead ? { typeAhead: true } : {}),
});
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const refusal = { code: 'agent_blocked', retryable: true, message: 'herdr w1:p9: it is asking a question in its terminal' };

/** An observed Claude Code (or not) whose first message, typed from here, runs as a long turn. */
async function busy(typeAhead: boolean) {
  const harness = new PaneHarness();
  const env = setup({ harness, observable: true });
  env.hub.append('s1', draft({ t: 'session.bound', nativeId: 'm_x/u1', observe: decl(typeAhead) }));
  await env.lane.command({ type: 'input', sessionKey: 's1', input: input('first'), mode: 'queue' });
  await until(() => harness.session !== undefined && harness.session.starts.length === 1);
  const s = harness.session!;
  const running = s.starts[0]!.turnId;
  s.push({ t: 'turn.started', turnId: running, inputIds: [], replyRoute: null, initiator: 'host' }, { turnId: running });
  s.push({ t: 'input.consumed', inputIds: [s.starts[0]!.inputs[0]!.inputId], turnId: running }, { turnId: running });
  await until(() => bodies(env.events(), 'input.consumed').length === 1);
  return { ...env, s, running };
}

describe('a terminal that takes input while it works gets a message at once (IN-11)', () => {
  it('a busy Claude Code pane: the message is typed at once into the running turn, and delivered there; that turn goes on #IN-11', async () => {
    const { lane, s, events, running } = await busy(true);
    const i = input('also check the docs');
    expect(await lane.command({ type: 'input', sessionKey: 's1', input: i, mode: 'queue' })).toEqual({ ok: true, disposition: 'steer' });
    await until(() => s.starts.length === 2);
    const ahead = s.starts[1]!.turnId;
    expect(ahead).not.toBe(running);
    expect(s.starts[1]!.inputs.map((x) => x.inputId)).toEqual([i.inputId]);
    expect(events().find((e) => e.body.t === 'input.admitted' && e.body.inputId === i.inputId)).toMatchObject({ turnId: running, body: { disposition: 'steer' } });
    expect(lane.queued()).toEqual([]);
    // The terminal queued it, the executor says so under the message's own id: recorded as the running turn's.
    s.push({ t: 'input.consumed', inputIds: [i.inputId], turnId: ahead }, { turnId: ahead });
    s.push({ t: 'notice', code: 'other', message: 'queued in the terminal while it worked: the agent takes it at its next step; its answer is there' }, { turnId: ahead });
    s.push({ t: 'turn.completed', turnId: ahead, status: 'completed' }, { turnId: ahead });
    await until(() => bodies(events(), 'notice').length >= 1);
    await sleep(30);
    expect(events().find((e) => e.body.t === 'input.consumed' && e.body.inputIds.includes(i.inputId))).toMatchObject({ turnId: running, body: { turnId: running } });
    expect(bodies(events(), 'turn.completed')).toEqual([]);
    expect(bodies(events(), 'session.state').at(-1)).toMatchObject({ state: 'running' });
    // The next message goes in at once too; the running turn ends as it would.
    const j = input('and the changelog');
    expect(await lane.command({ type: 'input', sessionKey: 's1', input: j, mode: 'queue' })).toEqual({ ok: true, disposition: 'steer' });
    await until(() => s.starts.length === 3);
    s.push({ t: 'turn.completed', turnId: running, status: 'completed' }, { turnId: running });
    await until(() => bodies(events(), 'turn.completed').length === 1);
    expect(bodies(events(), 'turn.completed')[0]).toMatchObject({ turnId: running, status: 'completed' });
  });

  it('a turn typed in its terminal (not the lane\'s) takes a message at once too; one its terminal runs as the next prompt is the lane\'s turn #IN-11', async () => {
    const { lane, s, events, running } = await busy(true);
    s.push({ t: 'turn.completed', turnId: running, status: 'completed' }, { turnId: running });
    s.push({ t: 'turn.started', turnId: 'o:p-2', inputIds: [], replyRoute: null, initiator: 'foreign' }, { turnId: 'o:p-2' });
    await until(() => bodies(events(), 'turn.started').length === 2);
    const i = input('one more thing');
    expect(await lane.command({ type: 'input', sessionKey: 's1', input: i, mode: 'queue' })).toEqual({ ok: true, disposition: 'steer' });
    await until(() => s.starts.length === 2);
    const ahead = s.starts[1]!.turnId;
    // Its turn ended before the agent took it: its terminal ran it as a prompt of its own, under the message's id.
    s.push({ t: 'turn.completed', turnId: 'o:p-2', status: 'completed' }, { turnId: 'o:p-2' });
    s.push({ t: 'turn.started', turnId: ahead, inputIds: [], replyRoute: null, initiator: 'host', nativeTurnId: 'p-3' }, { turnId: ahead });
    s.push({ t: 'input.consumed', inputIds: [i.inputId], turnId: ahead }, { turnId: ahead });
    s.push({ t: 'turn.completed', turnId: ahead, status: 'completed' }, { turnId: ahead });
    await until(() => bodies(events(), 'turn.completed').length === 3);
    expect(bodies(events(), 'turn.started').at(-1)).toMatchObject({ turnId: ahead, initiator: 'host' });
    expect(bodies(events(), 'turn.completed').at(-1)).toMatchObject({ turnId: ahead, status: 'completed' });
    expect(bodies(events(), 'input.rejected')).toEqual([]);
    expect(lane.queued()).toEqual([]);
  });

  it('a busy pane at a prompt holds: refused before typing, the message waits in the queue (nothing more is typed in), and goes once the prompt is answered #IN-11 #IN-10', async () => {
    const { lane, s, events, running } = await busy(true);
    const i = input('also this');
    await lane.command({ type: 'input', sessionKey: 's1', input: i, mode: 'queue' });
    await until(() => s.starts.length === 2);
    const ahead = s.starts[1]!.turnId;
    s.push({ t: 'turn.completed', turnId: ahead, status: 'failed', error: refusal }, { turnId: ahead });
    await until(() => lane.queued().length === 1);
    expect(lane.queued()).toEqual([i.inputId]);
    expect(bodies(events(), 'input.admitted').filter((b) => b.t === 'input.admitted' && b.inputId === i.inputId).map((b) => b.t === 'input.admitted' && b.disposition)).toEqual(['steer', 'queued']);
    expect(bodies(events(), 'turn.completed')).toEqual([]);
    // Held: another message waits behind it, nothing is typed while the prompt shows.
    const j = input('and this');
    expect(await lane.command({ type: 'input', sessionKey: 's1', input: j, mode: 'queue' })).toEqual({ ok: true, disposition: 'queued' });
    await sleep(40);
    expect(s.starts).toHaveLength(2);
    // The prompt is answered (its request resolved): back at its input, the held messages go in.
    s.push({ t: 'request.opened', requestId: 'm:1', kind: 'tool_approval', title: 'Bash', allowedDecisions: ['allow_once', 'deny'] } as never, { turnId: running });
    s.push({ t: 'request.resolved', requestId: 'm:1', decision: { kind: 'allow_once' }, by: { kind: 'human', where: 'terminal' } } as never, { turnId: running });
    await until(() => s.starts.length === 3);
    expect(s.starts[2]!.inputs.map((x) => x.inputId)).toEqual([i.inputId, j.inputId]);
    expect(lane.queued()).toEqual([]);
  });

  it('a refusal while the turn ends: the held message starts the next turn as before #IN-11 #IN-10', async () => {
    const { lane, s, running } = await busy(true);
    const i = input('later then');
    await lane.command({ type: 'input', sessionKey: 's1', input: i, mode: 'queue' });
    await until(() => s.starts.length === 2);
    const ahead = s.starts[1]!.turnId;
    s.push({ t: 'turn.completed', turnId: ahead, status: 'failed', error: refusal }, { turnId: ahead });
    await until(() => lane.queued().length === 1);
    s.push({ t: 'turn.completed', turnId: running, status: 'completed' }, { turnId: running });
    await until(() => s.starts.length === 3);
    expect(s.starts[2]!.inputs.map((x) => x.inputId)).toEqual([i.inputId]);
  });

  it('a harness without the declaration holds: the message is queued, nothing is typed until the turn ends #IN-11 #IN-10', async () => {
    const { lane, s, running } = await busy(false);
    const i = input('while it works');
    expect(await lane.command({ type: 'input', sessionKey: 's1', input: i, mode: 'queue' })).toEqual({ ok: true, disposition: 'queued' });
    await sleep(40);
    expect(s.starts).toHaveLength(1);
    expect(lane.queued()).toEqual([i.inputId]);
    s.push({ t: 'input.consumed', inputIds: [], turnId: running }, { turnId: running });
    s.push({ t: 'turn.completed', turnId: running, status: 'completed' }, { turnId: running });
    await until(() => s.starts.length === 2);
    expect(s.starts[1]!.inputs.map((x) => x.inputId)).toEqual([i.inputId]);
  });
});
