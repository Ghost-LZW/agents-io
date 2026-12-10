import type { ExecAgentTools, ExecSkillProfile } from './agent-tools.js';

/* `hello.agentTools` for a person; plain (no schema), so a short-lived client can load it from `@agents-io/protocol/lite`. */

/** A skill target's state that means the skill is there. */
const PLACED = new Set(['installed', 'updated', 'unchanged']);
/** A skill target's state that means it was refused or failed (the reason in `note`). */
const REFUSED = new Set(['modified', 'unsafe', 'failed']);

/**
 * `hello.agentTools` in one line for a person:
 * `aio skill: 2 in place, 1 refused (<path>: unsafe, <why>); record not kept (<why>); aio: created (launcher)`;
 * with profiles, `aio skill: 6 harness profiles: 5 current; codex default (~/.codex): missing, <why>; …`.
 */
export function formatAgentTools(r: ExecAgentTools): string {
  const t = r.skill.targets;
  const refused = t.filter((x) => REFUSED.has(x.state));
  const placed = t.filter((x) => PLACED.has(x.state)).length;
  const profiles = r.skill.profiles;
  const skill = r.skill.error
    ? `failed: ${r.skill.error}`
    : profiles?.length
      ? formatProfiles(profiles, r.skill.home)
      : `${placed} in place${refused.length ? `, ${refused.length} refused (${refused.map((x) => `${x.path}: ${x.state}${x.note ? `, ${x.note}` : ''}`).join('; ')})` : ''}`;
  const record = r.skill.record && r.skill.record.path === undefined ? `; record not kept${r.skill.record.note ? ` (${r.skill.record.note})` : ''}` : '';
  return `aio skill: ${skill}${record}${formatHerdr(r.herdr, r.skill.home)}${formatSessionHooks(r.sessionHooks, r.skill.home)}${r.aio ? `; aio: ${r.aio.action}${r.aio.form ? ` (${r.aio.form})` : ''}` : ''}`;
}

/** `; herdr: 4 homes: 3 current, 1 installed; codex (~/.config/codex): failed, <why>`; nothing where herdr is not used here. */
function formatHerdr(h: ExecAgentTools['herdr'], home?: string): string {
  if (!h?.path) return '';
  const homes = h.homes.filter((x) => x.state !== 'not_applicable');
  const count = (s: string) => homes.filter((x) => x.state === s).length;
  const counts = [`${count('current')} current`, ...(count('installed') ? [`${count('installed')} installed`] : [])].join(', ');
  const failed = homes.filter((x) => x.state === 'failed').map((x) => `; ${x.harness} (${tildePath(x.configDir, home)}): failed${x.note ? `, ${x.note}` : ''}`);
  return `; herdr: ${homes.length} home${homes.length === 1 ? '' : 's'}: ${counts}${failed.join('')}`;
}

/** `; session hooks: 4 homes: 3 current, 1 installed; codex (~/.config/codex): failed, <why>`; nothing before the first try. */
function formatSessionHooks(h: ExecAgentTools['sessionHooks'], home?: string): string {
  if (!h) return '';
  if (!h.script) return `; session hooks: ${h.note ?? 'not written'}`;
  const homes = h.homes.filter((x) => x.state !== 'not_applicable');
  const count = (s: string) => homes.filter((x) => x.state === s).length;
  const counts = [`${count('current')} current`, ...(count('installed') ? [`${count('installed')} installed`] : [])].join(', ');
  const failed = homes.filter((x) => x.state === 'failed').map((x) => `; ${x.harness} (${tildePath(x.configDir, home)}): failed${x.note ? `, ${x.note}` : ''}`);
  return `; session hooks: ${homes.length} home${homes.length === 1 ? '' : 's'}: ${counts}${failed.join('')}`;
}

/** A path under `home` as `~/…`. */
export function tildePath(path: string, home?: string): string {
  if (!home) return path;
  const h = home.endsWith('/') ? home.slice(0, -1) : home;
  return path === h ? '~' : path.startsWith(`${h}/`) ? `~${path.slice(h.length)}` : path;
}

/**
 * A harness + profile for a person: the harness, then the instances that run with its dir, else how
 * the dir is known (`default`, `$CLAUDE_CONFIG_DIR`, `by hand`): `claude-code claude-work`, `codex default`.
 */
export function skillProfileLabel(p: Pick<ExecSkillProfile, 'harness' | 'via' | 'env' | 'instances'>): string {
  if (p.via.includes('shared')) return 'shared';
  const names = (p.instances ?? []).map((i) => i.name);
  const how = p.via.includes('default') ? 'default' : p.env?.length ? `$${p.env[0]}` : names.length ? '' : 'by hand';
  return `${p.harness} ${[...names, how].filter(Boolean).join(', ')}`;
}

/** `6 harness profiles: 5 current; codex default (~/.codex): missing, <why>`. */
function formatProfiles(profiles: readonly ExecSkillProfile[], home?: string): string {
  const current = profiles.filter((p) => p.state === 'current').length;
  const others = profiles
    .filter((p) => p.state !== 'current')
    .map((p) => `${skillProfileLabel(p)} (${tildePath(p.configDir, home)}): ${p.state.replace('_', ' ')}${p.reason ? `, ${p.reason}` : ''}`);
  return `${profiles.length} harness profile${profiles.length === 1 ? '' : 's'}: ${current} current${others.length ? `; ${others.join('; ')}` : ''}`;
}
