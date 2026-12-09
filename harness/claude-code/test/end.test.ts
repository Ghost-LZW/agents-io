import { describe, expect, it } from 'vitest';
import { resultEnd } from '../src/end.js';
import { collectUntil, input, isTurnCompleted, sdk } from './fake-query.js';
import { setup, uuidOf } from './claude-code-helpers.js';

/* HC-11: why a turn ended, from what the CLI's result reports; the session's own interrupts say so. */

describe('turn.completed.end (Claude Code)', () => {
  it('from the result subtype, the stop reason and the terminal reason, never the answer #HC-11', () => {
    const ok = { subtype: 'success', is_error: false };
    expect(resultEnd({ ...ok, stop_reason: 'end_turn' })).toEqual({ reason: 'finished' });
    expect(resultEnd({ ...ok, stop_reason: 'max_tokens' })).toEqual({ reason: 'limit', limit: 'output' });
    expect(resultEnd({ ...ok, stop_reason: 'model_context_window_exceeded' })).toEqual({ reason: 'limit', limit: 'context' });
    expect(resultEnd({ ...ok, stop_reason: 'refusal' })).toEqual({ reason: 'declined' });
    expect(resultEnd({ subtype: 'error_max_turns', is_error: true, stop_reason: null })).toEqual({ reason: 'limit', limit: 'turns' });
    expect(resultEnd({ subtype: 'error_max_budget_usd', is_error: true })).toEqual({ reason: 'limit', limit: 'budget' });
    expect(resultEnd({ subtype: 'success', is_error: true, terminal_reason: 'prompt_too_long' })).toEqual({ reason: 'limit', limit: 'context' });
    expect(resultEnd({ ...ok, terminal_reason: 'aborted_streaming' })).toEqual({ reason: 'interrupted' });
    expect(resultEnd({ subtype: 'error_during_execution', is_error: true })).toEqual({ reason: 'failed' });
    expect(resultEnd({ subtype: 'success', is_error: true, terminal_reason: 'api_error' })).toEqual({ reason: 'failed' });
  });

  it('a turn whose result says the output limit stopped it ends with that reason; a plain one finished #HC-11', async () => {
    const { s, q, it } = await setup();
    await s.startTurn('t1', [input('i1', 'write a lot')]);
    q.push(sdk.init(), sdk.text('m1', 'part of it'), sdk.result({ uuids: [uuidOf(q, 0)], stop_reason: 'max_tokens' }));
    const first = await collectUntil(it, isTurnCompleted);
    expect(first.at(-1)!.body).toMatchObject({ t: 'turn.completed', status: 'completed', end: { reason: 'limit', limit: 'output' } });
    await s.startTurn('t2', [input('i2', 'thanks')]);
    await q.waitWritten(2);
    q.push(sdk.text('m2', 'ok'), sdk.result({ uuids: [uuidOf(q, 1)] }));
    const second = await collectUntil(it, isTurnCompleted);
    expect(second.at(-1)!.body).toMatchObject({ t: 'turn.completed', turnId: 't2', status: 'completed', end: { reason: 'finished' } });
  });
});
