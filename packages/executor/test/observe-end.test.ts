import { describe, expect, it } from 'vitest';
import { observedEnd } from '../src/observe/end.js';

/* HC-11: an observed turn's end, from how the agent's own session record ends it and its last stop reason. */

describe('turn.completed.end (observed sessions)', () => {
  it('from the session record: how the turn ended there and the last stop reason; not known when ambiguous #HC-11', () => {
    expect(observedEnd('completed', 'end_turn')).toEqual({ reason: 'finished' });
    expect(observedEnd('completed')).toEqual({ reason: 'finished' });
    expect(observedEnd('completed', 'max_tokens')).toEqual({ reason: 'limit', limit: 'output' });
    expect(observedEnd('completed', 'model_context_window_exceeded')).toEqual({ reason: 'limit', limit: 'context' });
    expect(observedEnd('failed', 'refusal')).toEqual({ reason: 'declined' });
    expect(observedEnd('interrupted', 'end_turn')).toEqual({ reason: 'interrupted' });
    expect(observedEnd('failed')).toEqual({ reason: 'failed' });
    expect(observedEnd('ambiguous')).toBeUndefined();
  });
});
