import { describe, expect, it } from 'vitest';
import { turnOutcome } from '../src/map.js';

/* HC-11: why a turn ended, from the prompt's stop reason; an unknown one says nothing. */

describe('turn.completed.end (ACP)', () => {
  it('from the prompt stop reason; an unknown or missing one says nothing #HC-11', () => {
    expect(turnOutcome('end_turn').end).toEqual({ reason: 'finished' });
    expect(turnOutcome('cancelled').end).toEqual({ reason: 'interrupted' });
    expect(turnOutcome('refusal').end).toEqual({ reason: 'declined' });
    expect(turnOutcome('max_tokens').end).toEqual({ reason: 'limit', limit: 'output' });
    expect(turnOutcome('max_turn_requests').end).toEqual({ reason: 'limit', limit: 'turns' });
    expect(turnOutcome('something_new').end).toBeUndefined();
    expect(turnOutcome(undefined).end).toBeUndefined();
  });
});
