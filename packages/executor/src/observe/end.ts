import type { TurnEnd } from '@agents-io/protocol';

/**
 * Why an observed turn ended (`turn.completed.end`, INVARIANTS HC-11), from what the agent's own
 * session record says: how the turn ended there and, where it records one, the model's last stop
 * reason (`stop`). Never from the agent's words. A turn whose end is not known (`ambiguous`) has none;
 * who interrupted a turn in its terminal is not known.
 */
export function observedEnd(status: 'completed' | 'interrupted' | 'failed' | 'ambiguous', stop?: string | null): TurnEnd | undefined {
  if (status === 'ambiguous') return undefined;
  if (status === 'interrupted') return { reason: 'interrupted' };
  if (stop === 'refusal') return { reason: 'declined' };
  if (stop === 'model_context_window_exceeded') return { reason: 'limit', limit: 'context' };
  if (stop === 'max_tokens') return { reason: 'limit', limit: 'output' };
  return status === 'failed' ? { reason: 'failed' } : { reason: 'finished' };
}
