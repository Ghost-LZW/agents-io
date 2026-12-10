import type { ExecAgentTools } from './agent-tools.js';

/* `hello.agentTools` for a person; plain (no schema), so a short-lived client can load it from `@agents-io/protocol/lite`. */

/** A skill target's state that means the skill is there. */
const PLACED = new Set(['installed', 'updated', 'unchanged']);
/** A skill target's state that means it was refused or failed (the reason in `note`). */
const REFUSED = new Set(['modified', 'unsafe', 'failed']);

/**
 * `hello.agentTools` in one line for a person:
 * `aio skill: 2 in place, 1 refused (<path>: unsafe, <why>); record not kept (<why>); aio: created (launcher)`.
 */
export function formatAgentTools(r: ExecAgentTools): string {
  const t = r.skill.targets;
  const refused = t.filter((x) => REFUSED.has(x.state));
  const placed = t.filter((x) => PLACED.has(x.state)).length;
  const skill = r.skill.error
    ? `failed: ${r.skill.error}`
    : `${placed} in place${refused.length ? `, ${refused.length} refused (${refused.map((x) => `${x.path}: ${x.state}${x.note ? `, ${x.note}` : ''}`).join('; ')})` : ''}`;
  const record = r.skill.record && r.skill.record.path === undefined ? `; record not kept${r.skill.record.note ? ` (${r.skill.record.note})` : ''}` : '';
  return `aio skill: ${skill}${record}${r.aio ? `; aio: ${r.aio.action}${r.aio.form ? ` (${r.aio.form})` : ''}` : ''}`;
}
