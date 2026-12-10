import { Type, type Static } from '@sinclair/typebox';

/** A role's name in `RunAliases` (`subagent`, `opus`, …). */
export const RUN_ALIAS_KEY = '^[a-z][a-z0-9]{0,31}$';

/**
 * The models a harness uses inside a session for its own roles (feature `session.create.aliases`),
 * by role: Claude Code's `subagent`, and what its model aliases (`opus`, `sonnet`, `haiku`, …)
 * resolve to. A model id each, as the harness takes it (no control characters); at most 8. A harness
 * takes them as `runAliasEnv` says, or not at all.
 */
export const RunAliases = Type.Record(Type.String({ pattern: RUN_ALIAS_KEY }), Type.String({ minLength: 1, maxLength: 256, pattern: '^[^\\u0000-\\u001f\\u007f]+$' }), { maxProperties: 8, additionalProperties: false });
export type RunAliases = Static<typeof RunAliases>;

/**
 * Where a catalog name's requests go, as its resolver says it (`models.list`, shown only): an
 * endpoint (`kind: "endpoint"`, by the name its catalog gives it) or the machine's own sign-in of the
 * harness (`kind: "login"`). Never an address or a key.
 */
export const CatalogProvider = Type.Object(
  {
    kind: Type.String({ minLength: 1, maxLength: 32 }),
    name: Type.Optional(Type.String({ minLength: 1, maxLength: 200 })),
  },
  { additionalProperties: true },
);
export type CatalogProvider = Static<typeof CatalogProvider>;

/** Whether `v` is a model id a role may name: 1 to 256 characters, none of them a control character. */
export function isRoleModelId(v: unknown): v is string {
  if (typeof v !== 'string' || v.length < 1 || v.length > 256) return false;
  for (let i = 0; i < v.length; i++) {
    const c = v.charCodeAt(i);
    if (c < 0x20 || c === 0x7f) return false;
  }
  return true;
}

/** The variable a harness kind reads for each role of `RunAliases`: Claude Code's only (others have none). */
const ALIAS_ENV: Readonly<Record<string, (role: string) => string>> = {
  'claude-code': (role) => (role === 'subagent' ? 'CLAUDE_CODE_SUBAGENT_MODEL' : `ANTHROPIC_DEFAULT_${role.toUpperCase()}_MODEL`),
};

/** Whether a harness kind takes `RunAliases` (feature `session.create.aliases`). */
export const takesRunAliases = (kind: string | undefined): boolean => kind !== undefined && Object.hasOwn(ALIAS_ENV, kind);

/**
 * The environment `aliases` set for a harness of `kind`: each role's variable to its model id. A
 * role or a value of another shape is left out (the schema refused it already where it came in); a
 * kind that takes none gives none.
 */
export function runAliasEnv(kind: string | undefined, aliases: Readonly<Record<string, string>> | undefined): Record<string, string> {
  const to = kind !== undefined && Object.hasOwn(ALIAS_ENV, kind) ? ALIAS_ENV[kind] : undefined;
  const out: Record<string, string> = {};
  if (!to || !aliases) return out;
  const key = new RegExp(RUN_ALIAS_KEY);
  for (const [role, id] of Object.entries(aliases)) {
    if (!key.test(role) || !isRoleModelId(id)) continue;
    out[to(role)] = id;
  }
  return out;
}

/**
 * How one turn runs. Harness (Claude Code, Codex, …) and model are independent:
 * the harness provides tools, sandbox and session; the model provides intelligence.
 * agents-io passes `model` through untouched.
 */
export const RunSpec = Type.Object({
  harness: Type.String(),
  model: Type.String(),
  effort: Type.Optional(Type.String()),
  /** Collaboration mode for this turn: `plan` on a harness that declares it (`HarnessAdapter.modes`); others ignore it. */
  mode: Type.Optional(Type.Union([Type.Literal('default'), Type.Literal('plan')])),
  /** Permission profile name; mapped to harness-native settings by deployment config. */
  profile: Type.String(),
  /** Feature `session.create.aliases`: the models the harness uses for its own roles in this session (`runAliasEnv`). */
  aliases: Type.Optional(RunAliases),
});
export type RunSpec = Static<typeof RunSpec>;

export const HarnessCaps = Type.Object({
  /** native: mid-turn injection; tool_boundary: only between tool calls; none: queue only. */
  steer: Type.Union([Type.Literal('native'), Type.Literal('tool_boundary'), Type.Literal('none')]),
  interrupt: Type.Boolean(),
  approvals: Type.Boolean(),
  questions: Type.Boolean(),
  tokenDeltas: Type.Boolean(),
  cancelQueued: Type.Boolean(),
  /** Can add context without starting a turn. */
  injectWithoutTurn: Type.Boolean(),
  resume: Type.Boolean(),
  switchModelMidSession: Type.Boolean(),
  /** false: a profile change needs the session reopened (new generation). */
  switchProfileMidSession: Type.Boolean(),
  models: Type.Optional(Type.Array(Type.String())),
  /**
   * Newer (feature `session.config`): the turn's `run.effort` applies per turn in the same process
   * (`SessionCaps.effortSwitch: "turn"`); false: it does not apply (`"none"`); absent: not said (left out, or
   * `"reopen"` where a model change reopens the session: the reopen takes the effort too).
   */
  switchEffortMidSession: Type.Optional(Type.Boolean()),
  /** Newer (feature `session.config`): the effort levels the harness takes (`SessionCaps.efforts`); absent: any. */
  efforts: Type.Optional(Type.Array(Type.String())),
});
export type HarnessCaps = Static<typeof HarnessCaps>;
