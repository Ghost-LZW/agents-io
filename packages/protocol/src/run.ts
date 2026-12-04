import { Type, type Static } from '@sinclair/typebox';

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
