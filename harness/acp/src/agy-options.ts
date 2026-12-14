import type { AcpChoice } from './choices.js';

/**
 * Antigravity 1.5.30 reports context_window.context_window_size on the status line
 * and usage_update.size over ACP. The /context auto-compaction threshold can be lower.
 * Exact, observed fallbacks for the CLI menu, which has no size or default column.
 * These never add a model or level. A live usage_update takes precedence.
 */
const measured = new Map<string, { contextWindow: number; effort?: string }>([
  ['gemini-4-neon', { contextWindow: 1_048_576, effort: 'high' }],
  ['gemini-4-carbon', { contextWindow: 1_048_576, effort: 'medium' }],
  ['gemini-4-hydrogen', { contextWindow: 1_048_576, effort: 'medium' }],
  ['gemini-pro-orchestrator-neon', { contextWindow: 1_048_576 }],
  ['gemini-pro-orchestrator', { contextWindow: 1_048_576 }],
  ['gemini-pro-orchestrator-argon', { contextWindow: 1_048_576 }],
  ['claude-opus-5-5', { contextWindow: 1_000_000, effort: 'medium' }],
  ['claude-sonnet-5-5', { contextWindow: 1_000_000, effort: 'medium' }],
]);

export const agyDefaults = (id: string) => measured.get(id);

/** An instance probe applies to every session. A fixed Orchestrator hides the
 * effort option for itself, even when the same selector offers adjustable models. */
export function offersEffort(flavor: string, choices: readonly AcpChoice[]): boolean {
  return choices.some(c => c.kind === 'effort' ||
    (flavor === 'agy' && c.kind === 'model' && !c.legacy && c.options.some(o => !!agyDefaults(o.value)?.effort)));
}

/** Accept older saved variant IDs and labels when this ACP peer offers the base ID. */
export function agySelection(choices: readonly AcpChoice[], request: { model?: string; effort?: string }) {
  const option = choices.find(c => c.kind === 'model');
  const raw = request.model?.trim().toLowerCase();
  if (!option || !raw) return request;
  const match = option.options.find(m => m.value.toLowerCase() === raw || m.label.toLowerCase() === raw);
  const level = /(?:-| \()(none|minimal|low|medium|high|xhigh|max)\)?$/.exec(raw)?.[1];
  if (option.legacy) {
    const slug = match?.value.toLowerCase() ?? raw;
    const base = level && slug.endsWith('-' + level) ? slug.slice(0, -level.length - 1) : slug;
    const effort = request.effort ?? level ?? agyDefaults(base)?.effort;
    const variant = effort && option.options.find(m => m.value.toLowerCase() === base + '-' + effort);
    return variant ? { model: variant.value } : request;
  }
  if (match) return { model: match.value, effort: request.effort };
  if (!level) return request;
  const entry = option.options.find(m => m.value.toLowerCase() + '-' + level === raw || m.label.toLowerCase() + ' (' + level + ')' === raw);
  return entry ? { model: entry.value, effort: request.effort ?? level } : request;
}
