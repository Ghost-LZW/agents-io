/*
 * Feature `session.create.aliases`, its plain parts (no schema, so `@agents-io/protocol/lite` has them too):
 * a role's name, a role's model id, and the environment a harness's roles take (`RunAliases` is in run.ts).
 */

/** A role's name in `RunAliases` (`subagent`, `opus`, …). */
export const RUN_ALIAS_KEY = '^[a-z][a-z0-9]{0,31}$';

/** Whether `v` is a model id a role may name: 1 to 256 characters, none of them a control character. */
export function isRoleModelId(v: unknown): v is string {
  if (typeof v !== 'string' || v.length < 1 || v.length > 256) return false;
  for (let i = 0; i < v.length; i++) {
    const c = v.charCodeAt(i);
    if (c < 0x20 || c === 0x7f) return false;
  }
  return true;
}

/**
 * The environment `aliases` set for a harness whose module reads `roleVariable` for each role
 * (`HarnessModule.roleVariable`): each role's variable to its model id. A role or a value of another
 * shape is left out (the schema refused it already where it came in); a kind without roles gives none.
 */
export function runAliasEnv(roleVariable: ((role: string) => string) | undefined, aliases: Readonly<Record<string, string>> | undefined): Record<string, string> {
  const to = roleVariable;
  const out: Record<string, string> = {};
  if (!to || !aliases) return out;
  const key = new RegExp(RUN_ALIAS_KEY);
  for (const [role, id] of Object.entries(aliases)) {
    if (!key.test(role) || !isRoleModelId(id)) continue;
    out[to(role)] = id;
  }
  return out;
}
