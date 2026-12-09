import type { TurnEnd } from '@agents-io/protocol';

/** The fields of a Claude Code result message that say why its run stopped (`SDKResultMessage`). */
export interface ResultStop {
  subtype: string;
  is_error?: boolean;
  stop_reason?: string | null;
  terminal_reason?: string;
}

/**
 * Why a CLI run ended, from what its result message reports (`turn.completed.end`, INVARIANTS HC-11):
 * the result's subtype, the model's last stop reason and the CLI's terminal reason. Never from the
 * answer's words. An interrupt and the idle deadline are the session's to say (it issued them).
 */
export function resultEnd(m: ResultStop): TurnEnd {
  const stop = m.stop_reason ?? undefined;
  const term = m.terminal_reason;
  if (m.subtype === 'error_max_turns' || term === 'max_turns') return { reason: 'limit', limit: 'turns' };
  if (m.subtype === 'error_max_budget_usd' || term === 'budget_exhausted') return { reason: 'limit', limit: 'budget' };
  if (term === 'prompt_too_long' || stop === 'model_context_window_exceeded') return { reason: 'limit', limit: 'context' };
  if (stop === 'max_tokens') return { reason: 'limit', limit: 'output' };
  if (stop === 'refusal') return { reason: 'declined' };
  if (term === 'aborted_streaming' || term === 'aborted_tools') return { reason: 'interrupted' };
  if (m.subtype !== 'success' || m.is_error) return { reason: 'failed' };
  return { reason: 'finished' };
}
