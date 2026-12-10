import { Type, type Static } from '@sinclair/typebox';
import { RUN_ENV_KEY, RUN_SETTING_KEY, RunEnv, RunSettings, type RunEnvValue } from './run.js';
import { errors } from './validate.js';

/*
 * A harness's settings, all of them (feature `harness.settings`, decision: "advanced offers all of a
 * harness's settings, generated from the harness's own schema"), and the defaults the owner saves for
 * them (feature `settings.defaults`).
 *
 * Each harness module offers its own schema (`HarnessModule.settings`): generated from what the
 * harness publishes (Claude Code's settings.json schema and its documented environment variables,
 * Codex's config.toml schema) by `scripts/refresh-harness-settings.mjs`, never written per key. A key
 * is the dotted path of a key in the harness's settings file, or an environment variable.
 *
 * A session's settings come from four layers, the most specific winning: saved for all machines, for
 * one machine, for one provider on one machine, and the session's own (`session.create` `settings`,
 * `env`). A key set at no layer is not written at all: the harness's own default applies, which the
 * schema says (`default`) and nothing copies.
 */

/** One key a harness reads. */
export const HarnessSetting = Type.Object(
  {
    /** The dotted key in its settings file (`settings`), or the variable's name (`env`). */
    key: Type.String({ minLength: 1 }),
    in: Type.Union([Type.Literal('settings'), Type.Literal('env')]),
    /** `json`: any JSON value (a schema that is not one plain type). */
    type: Type.Union([Type.Literal('string'), Type.Literal('boolean'), Type.Literal('integer'), Type.Literal('number'), Type.Literal('enum'), Type.Literal('array'), Type.Literal('object'), Type.Literal('json')]),
    /** The values it takes (`type: "enum"`); others may still be written. */
    enum: Type.Optional(Type.Array(Type.String())),
    description: Type.Optional(Type.String()),
    /** The harness's own default as its schema says it: shown, never written. */
    default: Type.Optional(Type.Unknown()),
    /** Shown on top, in this order (1 first). */
    common: Type.Optional(Type.Integer({ minimum: 1 })),
    /** A credential: its value is set only by reference to the secret store. */
    secret: Type.Optional(Type.Boolean()),
    deprecated: Type.Optional(Type.Boolean()),
    /** Its group heading, as the harness's module knows its own keys; `settingCategory` for one without. Never decides what applies. */
    category: Type.Optional(Type.String()),
  },
  { additionalProperties: true },
);
export type HarnessSetting = Static<typeof HarnessSetting>;

/** A harness kind's settings (`harness.settings`), as its module offers them. */
export const HarnessSettingsSchema = Type.Object(
  {
    kind: Type.String(),
    /** The file its settings are kept in (`settings.json`, `config.toml`). */
    file: Type.Optional(Type.String()),
    /** Where the schema was generated from. */
    sources: Type.Optional(Type.Array(Type.String())),
    /** When (`YYYY-MM-DD`). */
    fetched: Type.Optional(Type.String()),
    settings: Type.Array(HarnessSetting),
  },
  { additionalProperties: true },
);
export type HarnessSettingsSchema = Static<typeof HarnessSettingsSchema>;

/** What one layer sets for one harness kind: settings by dotted key, variables, and the run's effort. */
export const SettingsLayer = Type.Object(
  {
    settings: Type.Optional(RunSettings),
    env: Type.Optional(RunEnv),
    effort: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
  },
  { additionalProperties: false },
);
export type SettingsLayer = Static<typeof SettingsLayer>;

/** A layer of every harness kind, by kind. */
const KindLayers = Type.Record(Type.String({ minLength: 1, maxLength: 64 }), SettingsLayer);

/**
 * The defaults the owner saved (`settings.defaults`): for all machines (`all`), and per machine (by
 * the name `machines` lists, `local` for this one) with its own providers. A provider is what the
 * session runs through: `home:<instance>` (an instance with its own config directory and sign-in),
 * `endpoint:<name>` (a catalog's endpoint), `login` (the machine's sign-in through the catalog),
 * `catalog` (a catalog name that says neither).
 */
export const SettingsDefaults = Type.Object(
  {
    all: Type.Optional(KindLayers),
    machines: Type.Optional(
      Type.Record(
        Type.String({ minLength: 1, maxLength: 128 }),
        Type.Object({ kinds: Type.Optional(KindLayers), providers: Type.Optional(Type.Record(Type.String({ minLength: 1, maxLength: 256 }), KindLayers)) }, { additionalProperties: false }),
      ),
    ),
  },
  { additionalProperties: false },
);
export type SettingsDefaults = Static<typeof SettingsDefaults>;

/** Where a default is saved: all machines, one machine, or one provider on one machine. */
export const SettingsScope = Type.Object(
  {
    machine: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
    provider: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
  },
  { additionalProperties: false },
);
export type SettingsScope = Static<typeof SettingsScope>;

/** `harness.settings`' query: one kind's schema (an ACP instance by its flavor: `agy`). */
export const HarnessSettingsQueryFields = { kind: Type.String({ minLength: 1, maxLength: 64 }) };
export const HarnessSettingsQuery = Type.Object(HarnessSettingsQueryFields);
export type HarnessSettingsQuery = Static<typeof HarnessSettingsQuery>;

/** `harness.settings`' answer: the schema, or `none` with why (a harness that publishes none takes any key by name). */
export const HarnessSettingsAnswer = Type.Object(
  { kind: Type.String(), schema: Type.Optional(HarnessSettingsSchema), none: Type.Optional(Type.String()) },
  { additionalProperties: true },
);
export type HarnessSettingsAnswer = Static<typeof HarnessSettingsAnswer>;

/**
 * `settings.defaults.set`: one key at one scope, of one kind. `value` sets it (a variable's: a string
 * or `{secret}`; `effort`'s: a string); absent removes it there, so the layer above applies again.
 */
export const SettingsDefaultsSetFields = {
  scope: SettingsScope,
  kind: Type.String({ minLength: 1, maxLength: 64 }),
  in: Type.Union([Type.Literal('settings'), Type.Literal('env'), Type.Literal('effort')]),
  /** The dotted settings key, or the variable's name; `effort` for `in: "effort"`. */
  key: Type.String({ minLength: 1, maxLength: 200 }),
  value: Type.Optional(Type.Unknown()),
};
export const SettingsDefaultsSetArgs = Type.Object(SettingsDefaultsSetFields);
export type SettingsDefaultsSetArgs = Static<typeof SettingsDefaultsSetArgs>;

/** `settings.defaults` and `settings.defaults.set`'s answer: every default saved now. */
export const SettingsDefaultsAnswer = Type.Object(
  {
    defaults: SettingsDefaults,
    /** What is kept does not read (why, never a value): none applies, and `settings.defaults.set` saves nothing over it (`state_unreadable`). */
    unreadable: Type.Optional(Type.String()),
  },
  { additionalProperties: true },
);
export type SettingsDefaultsAnswer = Static<typeof SettingsDefaultsAnswer>;

/** The most saved: keys of one layer of one kind, and kinds, machines and providers in all. */
export const SETTINGS_DEFAULTS_LIMITS = { keysPerLayer: 256, bytes: 256 * 1024 } as const;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The layers that apply to a session of `kind` on `machine` through `provider`, least specific first. */
export function defaultLayers(d: SettingsDefaults | undefined, kind: string, machine: string, provider: string | undefined): SettingsLayer[] {
  const m = d?.machines?.[machine];
  return [d?.all?.[kind], m?.kinds?.[kind], provider !== undefined ? m?.providers?.[provider]?.[kind] : undefined].filter((l): l is SettingsLayer => l !== undefined);
}

/** Layers merged, later ones winning key by key; empty parts left out. */
export function mergeLayers(layers: readonly (SettingsLayer | undefined)[]): SettingsLayer {
  const settings: Record<string, unknown> = {};
  const env: Record<string, RunEnvValue> = {};
  let effort: string | undefined;
  for (const l of layers) {
    if (!l) continue;
    Object.assign(settings, l.settings ?? {});
    Object.assign(env, l.env ?? {});
    if (l.effort !== undefined) effort = l.effort;
  }
  return { ...(Object.keys(settings).length ? { settings } : {}), ...(Object.keys(env).length ? { env } : {}), ...(effort !== undefined ? { effort } : {}) };
}

/**
 * Why a value may not be given for a key the harness's schema marks a credential (`secret`), or
 * undefined when it may: a variable's only by reference to the secret store (`{secret}`); a
 * setting's never (a settings file holds it in clear: set it through a variable, or in the harness's
 * own config). A setting is checked at every key it reaches inside an object value too, and a
 * settings key `env.<NAME>` (the settings file's `env` block) as the variable `NAME`. Names the key,
 * never a value.
 */
export function secretRefused(schema: HarnessSettingsSchema | undefined, part: 'settings' | 'env', key: string, value: unknown): string | undefined {
  if (!schema || value === undefined) return undefined;
  const secretEnv = (name: string) => schema.settings.some((s) => s.in === 'env' && s.secret === true && s.key === name);
  if (part === 'env') return secretEnv(key) && typeof value === 'string' ? `${key} is a credential: give it by its name in the secret store ({"secret": "<name>"}), never as a value` : undefined;
  const secretSettings = schema.settings.filter((s) => s.in === 'settings' && s.secret === true).map((s) => s.key);
  const leaves: [string, unknown][] = [];
  const walk = (path: string, v: unknown, depth: number): void => {
    leaves.push([path, v]);
    if (isObject(v) && depth < 16) for (const [k, x] of Object.entries(v)) walk(`${path}.${k}`, x, depth + 1);
  };
  walk(key, value, 0);
  for (const [path, v] of leaves) {
    if (v === undefined || v === null) continue;
    if (secretSettings.includes(path)) return `${path} is a credential: a setting is written in clear, so it is not taken; give it through a variable from the secret store, or in the harness's own config`;
    const env = /^env\.([A-Za-z_][A-Za-z0-9_]*)$/.exec(path);
    if (env && secretEnv(env[1]!)) return `${path} is the credential ${env[1]}: a setting is written in clear, so give it as the variable ${env[1]} by its name in the secret store`;
  }
  return undefined;
}

/**
 * `defaults` with one key set (`value` given) or removed at one scope: a new object, empty layers,
 * kinds, providers and machines pruned, the result checked against `SettingsDefaults` (what does not
 * read back is never saved). `schema`: the kind's (`HarnessModule.settings`), whose credentials take
 * no plain value (`secretRefused`). A refusal names what is wrong, never a value.
 */
export function setDefault(defaults: SettingsDefaults | undefined, a: SettingsDefaultsSetArgs, schema?: HarnessSettingsSchema): { ok: true; defaults: SettingsDefaults } | { ok: false; message: string } {
  if (a.scope.provider !== undefined && a.scope.machine === undefined) return { ok: false, message: 'a provider default is saved for one machine: name the machine too' };
  if (a.in === 'settings' && !new RegExp(RUN_SETTING_KEY).test(a.key)) return { ok: false, message: `${a.key} is not a settings key (dotted names of letters, digits, _ $ @ -)` };
  if (a.in === 'env' && !new RegExp(RUN_ENV_KEY).test(a.key)) return { ok: false, message: `${a.key} is not a variable's name` };
  if (a.in === 'effort' && a.key !== 'effort') return { ok: false, message: 'the effort is saved under the key effort' };
  if (a.value !== undefined) {
    if (a.in === 'env' && !(typeof a.value === 'string' || (isObject(a.value) && typeof a.value.secret === 'string' && Object.keys(a.value).length === 1 && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(a.value.secret))))
      return { ok: false, message: `${a.key}'s value is a string or {"secret": "<name in the secret store>"}` };
    if (a.in === 'effort' && (typeof a.value !== 'string' || !a.value || a.value.length > 64)) return { ok: false, message: 'an effort is a word' };
    if (a.in !== 'effort') {
      const refused = secretRefused(schema, a.in, a.key, a.value);
      if (refused) return { ok: false, message: refused };
    }
  }
  const d: SettingsDefaults = structuredClone(defaults ?? {});
  let kinds: Record<string, SettingsLayer>;
  if (a.scope.machine === undefined) kinds = d.all ??= {};
  else {
    const m = ((d.machines ??= {})[a.scope.machine] ??= {});
    kinds = a.scope.provider === undefined ? (m.kinds ??= {}) : ((m.providers ??= {})[a.scope.provider] ??= {});
  }
  const layer = (kinds[a.kind] ??= {});
  if (a.in === 'effort') {
    if (a.value === undefined) delete layer.effort;
    else layer.effort = a.value as string;
  } else {
    const part = (a.in === 'settings' ? (layer.settings ??= {}) : (layer.env ??= {})) as Record<string, unknown>;
    if (a.value === undefined) delete part[a.key];
    else part[a.key] = a.value;
    if (Object.keys(part).length > SETTINGS_DEFAULTS_LIMITS.keysPerLayer) return { ok: false, message: `at most ${SETTINGS_DEFAULTS_LIMITS.keysPerLayer} keys are saved in one place` };
  }
  const pruned = prune(d);
  if (JSON.stringify(pruned).length > SETTINGS_DEFAULTS_LIMITS.bytes) return { ok: false, message: 'the saved defaults would be larger than 256 KiB' };
  // What is saved must read back as saved defaults (a variable's value at most 32768 characters, a key's shape, …).
  const bad = errors(SettingsDefaults, pruned);
  if (bad.length) return { ok: false, message: `${a.key} cannot be saved so: ${bad[0]}` };
  return { ok: true, defaults: pruned };
}

function pruneKinds(kinds: Record<string, SettingsLayer> | undefined): Record<string, SettingsLayer> | undefined {
  if (!kinds) return undefined;
  const out: Record<string, SettingsLayer> = {};
  for (const [k, l] of Object.entries(kinds)) {
    const next: SettingsLayer = {
      ...(l.settings && Object.keys(l.settings).length ? { settings: l.settings } : {}),
      ...(l.env && Object.keys(l.env).length ? { env: l.env } : {}),
      ...(l.effort !== undefined ? { effort: l.effort } : {}),
    };
    if (Object.keys(next).length) out[k] = next;
  }
  return Object.keys(out).length ? out : undefined;
}

function prune(d: SettingsDefaults): SettingsDefaults {
  const all = pruneKinds(d.all);
  const machines: NonNullable<SettingsDefaults['machines']> = {};
  for (const [name, m] of Object.entries(d.machines ?? {})) {
    const kinds = pruneKinds(m.kinds);
    const providers: Record<string, Record<string, SettingsLayer>> = {};
    for (const [p, ks] of Object.entries(m.providers ?? {})) {
      const k = pruneKinds(ks);
      if (k) providers[p] = k;
    }
    if (kinds || Object.keys(providers).length) machines[name] = { ...(kinds ? { kinds } : {}), ...(Object.keys(providers).length ? { providers } : {}) };
  }
  return { ...(all ? { all } : {}), ...(Object.keys(machines).length ? { machines } : {}) };
}
