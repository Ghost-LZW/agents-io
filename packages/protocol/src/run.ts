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

/** A setting's key in `RunSettings`: the dotted path of a key in the harness's settings file (`permissions.defaultMode`, `sandbox_workspace_write.network_access`). */
export const RUN_SETTING_KEY = '^[A-Za-z0-9_$@][A-Za-z0-9_$@-]*(\\.[A-Za-z0-9_$@-]+)*$';
/** A variable's name in `RunEnv`. */
export const RUN_ENV_KEY = '^[A-Za-z_][A-Za-z0-9_]{0,127}$';
/** A secret's name, as the secret store takes it (`SECRET_NAME_PATTERN`). */
const SECRET_REF_NAME = '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$';

/** A harness's own settings for a session, by dotted key: any JSON value each, at most 256. */
export const RunSettings = Type.Record(Type.String({ pattern: RUN_SETTING_KEY, maxLength: 200 }), Type.Unknown(), { maxProperties: 256, additionalProperties: false });
export type RunSettings = Static<typeof RunSettings>;

/** A variable's value: as it is, or by reference to a secret of the machine that runs the harness (`aio secret set`, `aio exec secret set` there). */
export const RunEnvValue = Type.Union([Type.String({ maxLength: 32768 }), Type.Object({ secret: Type.String({ pattern: SECRET_REF_NAME }) }, { additionalProperties: false })]);
export type RunEnvValue = Static<typeof RunEnvValue>;

/** Environment variables for a session's harness, at most 256. */
export const RunEnv = Type.Record(Type.String({ pattern: RUN_ENV_KEY }), RunEnvValue, { maxProperties: 256, additionalProperties: false });
export type RunEnv = Static<typeof RunEnv>;

const isPlainObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * `RunSettings` as the settings file holds them: each dotted key opened into nested objects
 * (`{"permissions.defaultMode": "plan"}` → `{permissions: {defaultMode: "plan"}}`), a key that is also
 * the prefix of another merged with it.
 */
export function nestSettings(flat: Readonly<Record<string, unknown>> | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(flat ?? {})) {
    const path = key.split('.');
    let at = out;
    for (const p of path.slice(0, -1)) {
      if (!isPlainObject(at[p])) at[p] = {};
      at = at[p] as Record<string, unknown>;
    }
    const last = path[path.length - 1]!;
    at[last] = isPlainObject(value) && isPlainObject(at[last]) ? deepMerge(at[last] as Record<string, unknown>, value) : value;
  }
  return out;
}

/** `over` laid on `base`: objects merged key by key, anything else (an array too) replaced. */
export function deepMerge(base: Readonly<Record<string, unknown>>, over: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(over)) out[k] = isPlainObject(v) && isPlainObject(out[k]) ? deepMerge(out[k] as Record<string, unknown>, v) : v;
  return out;
}

/**
 * `RunEnv`'s values: each secret read by `secret` (the secret store of the machine that runs the
 * harness), or the first one that cannot be read (`missing`: its name, never a value).
 */
export function runEnvValues(env: Readonly<Record<string, RunEnvValue>> | undefined, secret?: (name: string) => string | undefined): { ok: true; env: Record<string, string> } | { ok: false; missing: string; variable: string } {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env ?? {})) {
    if (typeof v === 'string') out[k] = v;
    else {
      let got: string | undefined;
      try {
        got = secret?.(v.secret);
      } catch {
        got = undefined;
      }
      if (got === undefined) return { ok: false, missing: v.secret, variable: k };
      out[k] = got;
    }
  }
  return { ok: true, env: out };
}

/**
 * A run as the session's log and its clients see it (`turn.started.run`, `turn.adopted.run`): a
 * variable's value given as it is shows as `…` (it may be a credential the owner typed), a secret by
 * its name; a setting shows by its key alone, its value `…` (a value may hold one too: an `env`
 * block, a provider's headers or bearer token). What runs is never read back from the log.
 */
export function shownRun<T extends { env?: Readonly<Record<string, RunEnvValue>> | undefined; settings?: Readonly<Record<string, unknown>> | undefined }>(run: T): T {
  const env = run.env && Object.keys(run.env).length ? run.env : undefined;
  const settings = run.settings && Object.keys(run.settings).length ? run.settings : undefined;
  if (!env && !settings) return run;
  return {
    ...run,
    ...(env ? { env: Object.fromEntries(Object.entries(env).map(([k, v]) => [k, typeof v === 'string' ? '…' : v])) } : {}),
    ...(settings ? { settings: Object.fromEntries(Object.keys(settings).map((k) => [k, '…'])) } : {}),
  };
}

/** Whether a run carries the harness's own settings or variables (`RunSpec.settings`, `RunSpec.env`). */
export const hasRunSettings = (run: { settings?: Readonly<Record<string, unknown>> | undefined; env?: Readonly<Record<string, unknown>> | undefined } | undefined): boolean =>
  !!run && (Object.keys(run.settings ?? {}).length > 0 || Object.keys(run.env ?? {}).length > 0);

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
  /**
   * Feature `session.create.settings` (executor feature `run.settings`): the harness's own settings for this
   * session, by the dotted keys of its settings file (`HarnessSettingsSchema`), laid over every layer the
   * harness reads (Claude Code: the private settings overlay; Codex: `-c` / the thread's config; agy:
   * `--settings`). The saved defaults and the session's own choice, merged by the host.
   */
  settings: Type.Optional(RunSettings),
  /** The same for environment variables: a value, or a name in the secret store of the machine that runs it. */
  env: Type.Optional(RunEnv),
  /**
   * Feature `session.create.provider` (executor feature `run.provider`, decision 84): the provider the
   * harness starts with, by the id its machine reports (`providers.list`): exactly that config home and
   * its settings file (Claude Code `CLAUDE_CONFIG_DIR` and `--settings`), Codex profile or model provider,
   * agy settings file. The executor finds it again in its own files at the launch; nothing of it travels.
   */
  provider: Type.Optional(Type.String({ minLength: 1, maxLength: 1024 })),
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
