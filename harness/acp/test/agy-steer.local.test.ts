import { describe, expect, it } from 'vitest';
import { AcpSession, agyFlavor, genericFlavor, withDefaults, type AcpLink } from '../src/index.js';
import { completed, events, input } from './acp-helpers.js';

const tick = () => new Promise<void>(resolve => setImmediate(resolve));

function conversation(generic = false) {
  const prompts: { response: (reason?: string) => void; fail: () => void }[] = [];
  const notices: string[] = [];
  const link: AcpLink = {
    request: async () => ({}) as never,
    prompt: () => new Promise((resolve, reject) => {
      prompts.push({
        response: (stopReason = 'end_turn') => resolve({ stopReason } as never),
        fail: () => reject(new Error('prompt rejected')),
      });
    }),
    notify: async method => { notices.push(method); },
    gone: false, flavor: withDefaults(generic ? genericFlavor : agyFlavor), support: {}, closes: false,
    loads: false, cancelTimeoutMs: 80, profiles: {}, planMode: undefined, learned: () => {}, forget: () => {}, log: () => {},
  };
  const session = new AcpSession(link, 'chat');
  const ev = events(session);
  const call = (status: 'in_progress' | 'completed') => session.update({ sessionId: 'chat', update: {
    sessionUpdate: status === 'in_progress' ? 'tool_call' : 'tool_call_update', toolCallId: 'job',
    title: 'Inspect', name: 'invoke_subagent', kind: 'other', status,
  } as never });
  return { session, ev, prompts, notices, call };
}

describe('Antigravity ACP prompt steering', () => {
  it('keeps a single turn and its running tools across two prompt handovers and a queued promotion', async () => {
    const { session, ev, prompts, notices, call } = conversation();
    await session.startTurn('turn', [input('a', 'start')]);
    call('in_progress');
    expect(await session.steer([input('b', 'adjust')], 'turn')).toBe('steered');
    prompts[0]!.response();
    await tick();
    expect(ev.of('turn.completed')).toHaveLength(0);
    expect(ev.of('item.completed')).toHaveLength(0);
    expect(ev.of('input.consumed').map(e => e.inputIds)).toEqual([['a']]);
    expect(await session.steerQueued([input('c', 'promoted')], 'turn')).toBe('steered');
    prompts[1]!.response();
    await tick();
    call('completed');
    prompts[2]!.response();
    await ev.until(completed('turn'));
    expect(ev.of('turn.started')).toHaveLength(1);
    expect(ev.of('turn.completed')).toHaveLength(1);
    expect(ev.of('item.completed').map(e => e.item.status)).toEqual(['completed']);
    expect(ev.of('input.consumed').map(e => e.inputIds)).toEqual([['a'], ['b'], ['c']]);
    expect(notices).toEqual([]);
    await session.close('done');
  });

  it('guards the turn on both sides of rendering and does not inject commands, generic ACP, or a cancelled message', async () => {
    const { session, ev, prompts, notices } = conversation();
    const follow = [input('b', 'update')];
    expect(await session.steer(follow, 't')).toBe('no_active_turn');
    await session.startTurn('t', [input('a', 'start')]);
    expect(await session.steer(follow, 'another')).toBe('stale');
    expect(await session.steer([input('n', '/compact', { channelContext: { nativeCommand: true } })], 't')).toBe('not_steerable');
    const late = session.steer(follow, 't');
    await session.interrupt('t');
    expect(await late).toBe('not_steerable');
    expect(prompts).toHaveLength(1);
    prompts[0]!.response('cancelled');
    await ev.until(completed('t'));
    expect(notices).toEqual(['session/cancel']);
    await session.close('done');
    const other = conversation(true);
    expect(await other.session.steer(follow, 't')).toBe('unsupported');
    await other.session.close('done');
  });

  it('does not attribute a late answer or a rejected second prompt to the next turn', async () => {
    const { session, ev, prompts } = conversation();
    await session.startTurn('t', [input('a', 'start')]);
    await session.steer([input('b', 'update')], 't');
    prompts[1]!.fail();
    await tick();
    expect(ev.of('turn.completed')).toHaveLength(0);
    prompts[0]!.response();
    await ev.until(completed('t'));
    expect(ev.of('turn.completed')[0]?.status).toBe('failed');
    expect(ev.of('input.consumed').map(e => e.inputIds)).toEqual([['a']]);
    await session.startTurn('next', [input('c', 'next')]);
    prompts[2]!.response();
    await ev.until(completed('next'));
    expect(ev.of('input.consumed').map(e => e.inputIds)).toEqual([['a'], ['c']]);
    await session.close('done');
  });

  it('joins reported child IDs, ignores other sessions and replay, and renders actual command fields', async () => {
    const { session, prompts, ev } = conversation();
    await session.startTurn('t', [input('a', 'start')]);
    const call = (toolCallId: string, extra: Record<string, unknown>) => session.update({ sessionId: 'chat', update: {
      sessionUpdate: extra.status === 'completed' ? 'tool_call_update' : 'tool_call', toolCallId, ...extra,
    } as never });
    const state = { type: 'status', rootSessionId: 'chat', childSessionId: 'alice', label: 'Review', state: 'working' };
    session.childUpdate({ ...state, rootSessionId: 'other' });
    session.childUpdate({ ...state, _meta: { isReplay: true } });
    call('child', { name: 'invoke_subagent', title: 'Invoke', rawInput: { TypeName: 'reviewer', Prompt: 'Check', Model: 'compact' } });
    call('child', { status: 'completed', rawOutput: { childSessionId: 'alice' } });
    session.childUpdate(state);
    session.childUpdate(state);
    call('cmd', { title: 'Task', name: 'run_command', rawInput: { CommandLine: 'echo test' } });
    call('cmd', { status: 'completed', rawOutput: { combinedOutput: 'test', exit_code: 0 } });
    session.childUpdate({ ...state, state: 'failed', error: 'unavailable' });
    session.childUpdate({ ...state, state: 'idle' });
    prompts[0]!.response();
    await ev.until(completed('t'));
    expect(ev.of('item.completed').map(e => e.item)).toMatchObject([
      { itemId: 'child', detail: { agentId: 'alice', agentType: 'reviewer', model: 'compact' } },
      { itemId: 'child', detail: { agentId: 'alice', agentType: 'reviewer', run: 'running' } },
      { itemId: 'cmd', type: 'command', inputSummary: 'echo test', result: { preview: 'test' }, execution: { exitCode: 0 } },
      { itemId: 'child', status: 'failed', detail: { agentId: 'alice', run: 'failed', report: { text: 'unavailable' } } },
    ]);
    await session.close('done');
  });

  it('keeps cancel tied to the last prompt and does not invent a receipt for an interrupted steer', async () => {
    const { session, prompts, ev, notices } = conversation();
    await session.startTurn('t', [input('a', 'start')]);
    await session.steer([input('b', 'update')], 't');
    prompts[0]!.response();
    await tick();
    await session.interrupt('t');
    prompts[1]!.response('cancelled');
    await ev.until(completed('t'));
    expect(notices).toEqual(['session/cancel']);
    expect(ev.of('turn.completed')[0]?.status).toBe('interrupted');
    expect(ev.of('input.consumed').map(e => e.inputIds)).toEqual([['a']]);
    await session.close('done');
  });
});
