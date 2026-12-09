import { describe, expect, it } from 'vitest';
import { assertConformingStream } from '@agents-io/testkit';
import { turnEnd } from '../src/map.js';
import { collector, input, isCompleted, open, setup } from './codex-helpers.js';

/* HC-11: why a turn ended, from what Codex reported: the status and error info of `turn/completed`. */

describe('turn.completed.end (Codex)', () => {
  it('from the turn status and its error info #HC-11', () => {
    expect(turnEnd('completed')).toEqual({ reason: 'finished' });
    expect(turnEnd('interrupted')).toEqual({ reason: 'interrupted' });
    expect(turnEnd('failed', { code: 'contextWindowExceeded', retryable: false })).toEqual({ reason: 'limit', limit: 'context' });
    expect(turnEnd('failed', { code: 'sessionBudgetExceeded', retryable: false })).toEqual({ reason: 'limit', limit: 'budget' });
    expect(turnEnd('failed', { code: 'cyberPolicy', retryable: false })).toEqual({ reason: 'declined' });
    expect(turnEnd('failed', { code: 'serverOverloaded', retryable: true })).toEqual({ reason: 'failed' });
    expect(turnEnd('ambiguous')).toBeUndefined();
  });

  it('a turn Codex fails on the context window ends with that limit #HC-11', async () => {
    const { fake, harness } = setup();
    const s = await open(harness);
    const c = collector(s);
    fake.onTurnStart = (p, tid) => {
      fake.echoUser(p.threadId, tid, p.clientUserMessageId);
      fake.completeTurn(p.threadId, tid, 'failed', { message: 'too long', codexErrorInfo: 'contextWindowExceeded', additionalDetails: null });
    };
    await s.startTurn('T1', [input('i1', 'x')]);
    await c.until(isCompleted);
    expect(c.of('turn.completed')[0]).toMatchObject({ status: 'failed', error: { code: 'contextWindowExceeded' }, end: { reason: 'limit', limit: 'context' } });
    assertConformingStream(c.events);
  });
});
