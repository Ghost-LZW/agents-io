import { Type, type Static } from '@sinclair/typebox';
import { secretRefused, type HarnessSettingsSchema } from './harness-settings.js';
import { RunAliases, RunEnv, RunSettings } from './run.js';
import { errors } from './validate.js';

/*
 * Named presets (feature `presets`): what New agent chooses (a harness kind, an instance, a provider,
 * a model, an effort, the models of the harness's own roles, any of its settings and variables)
 * saved under a name, for all machines or one, and picked to fill everything (`session.create`
 * `preset`, feature `session.create.preset`). Not a saved default (`settings.defaults`, which lays
 * keys under every session): a preset is applied when named, or as its scope's default. One preset
 * of a scope may be its default: what the owner's `session.create` that names no preset, harness,
 * provider or model is filled from (feature `session.create.preset.default`; the machine's default
 * over the all-machines one; `defaultPresetFor`). A credential only by reference to the
 * secret store (`{secret}`), as in `session.create` and the saved defaults.
 */

/** Where a preset is saved: one machine (by the name `machines` lists, `local` for this one), or all machines (absent). */
export const PresetScope = Type.Object({ machine: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })) }, { additionalProperties: false });
export type PresetScope = Static<typeof PresetScope>;

/** A preset's name: 1 to 64 characters of any language, no control characters. */
export const PresetName = Type.String({ minLength: 1, maxLength: 128, pattern: '^[^\\u0000-\\u001f\\u007f-\\u009f]+$' });

const PresetFields = {
  /** Unique within its scope; 1 to 64 characters, any language, no control characters. */
  name: PresetName,
  scope: PresetScope,
  /** The harness kind (`claude-code`, `codex`, an ACP flavor such as `agy`). */
  kind: Type.String({ minLength: 1, maxLength: 64 }),
  /** A `models` name: `instance:<name>`, a catalog name, `id:<model id>`, `preset:<name>`. */
  model: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
  /** The instance to drive (`session.create` `harness`). */
  instance: Type.Optional(Type.String({ minLength: 1, maxLength: 256 })),
  /** A provider of the machine, by the id it reports (`providers`, decision 84); only with `scope.machine`. */
  provider: Type.Optional(Type.String({ minLength: 1, maxLength: 1024 })),
  effort: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
  /** The models of the harness's own roles (`session.create.aliases`). */
  aliases: Type.Optional(RunAliases),
  /** The harness's own settings by dotted key (`session.create.settings`). */
  settings: Type.Optional(RunSettings),
  /** Its variables: a value, or `{secret}` (a name in the secret store of the machine that runs it); a credential only so. */
  env: Type.Optional(RunEnv),
  /** The default of its scope: at most one per scope. */
  default: Type.Optional(Type.Literal(true)),
};

/** A preset as it is saved (`presets.save` `preset`): everything but when. */
export const PresetDraft = Type.Object(PresetFields, { additionalProperties: false });
export type PresetDraft = Static<typeof PresetDraft>;

/** A saved preset. */
export const Preset = Type.Object({ ...PresetFields, /** When it was saved (epoch ms). */ at: Type.Integer({ minimum: 0 }) }, { additionalProperties: false });
export type Preset = Static<typeof Preset>;

/** The most saved: presets in all, and their JSON size. */
export const PRESETS_LIMITS = { presets: 200, bytes: 256 * 1024, nameChars: 64 } as const;

/** Every saved preset, as kept in the daemon's state. */
export const SavedPresets = Type.Array(Preset, { maxItems: PRESETS_LIMITS.presets });
export type SavedPresets = Static<typeof SavedPresets>;

/** `presets`, `presets.save` and `presets.remove`'s answer: every preset saved now. */
export const PresetsAnswer = Type.Object(
  {
    presets: Type.Array(Preset),
    /** What is kept does not read (why, never a value): none is listed or applied, and nothing is saved over it (`state_unreadable`). */
    unreadable: Type.Optional(Type.String()),
  },
  { additionalProperties: true },
);
export type PresetsAnswer = Static<typeof PresetsAnswer>;

/** `presets.save`: one preset; `from` names the one it replaces (a rename or a move to another scope). */
export const PresetsSaveFields = {
  preset: PresetDraft,
  from: Type.Optional(Type.Object({ name: PresetName, scope: Type.Optional(PresetScope) }, { additionalProperties: false })),
};
export const PresetsSaveArgs = Type.Object(PresetsSaveFields);
export type PresetsSaveArgs = Static<typeof PresetsSaveArgs>;

/** `presets.remove`: one preset by its name and scope (absent: all machines). */
export const PresetsRemoveFields = { name: PresetName, scope: Type.Optional(PresetScope) };
export const PresetsRemoveArgs = Type.Object(PresetsRemoveFields);
export type PresetsRemoveArgs = Static<typeof PresetsRemoveArgs>;

/** Whether two scopes are the same place (both all machines, or the same machine). */
export function sameScope(a: PresetScope | undefined, b: PresetScope | undefined): boolean {
  return (a?.machine ?? undefined) === (b?.machine ?? undefined);
}

/** Where a scope is, as said to a person: `all machines` or `machine <name>`. */
export function scopeText(s: PresetScope | undefined): string {
  return s?.machine !== undefined ? `machine ${s.machine}` : 'all machines';
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Why a name is not a preset's name, or undefined when it is. */
export function presetNameRefused(name: string): string | undefined {
  if (typeof name !== 'string' || !name.trim()) return 'a preset has a name';
  if (/[\u0000-\u001f\u007f-\u009f]/.test(name)) return 'a preset\'s name has no control characters';
  if ([...name].length > PRESETS_LIMITS.nameChars) return `a preset's name is at most ${PRESETS_LIMITS.nameChars} characters`;
  return undefined;
}

export type PresetChange = { ok: true; presets: Preset[] } | { ok: false; code: string; message: string; fields?: string[] };

/**
 * `presets` with one saved (`presets.save`), now `at`: a new list. The same name in the same scope is
 * replaced (in its place); `from` names the one replaced instead (a rename or a move: gone from where
 * it was, in its place, in one change), refused when it is not there or when another preset already
 * has the new name there. `default: true` clears `default` from every other preset of its scope. A
 * provider only for one machine; a credential of the kind's schema (`schema`, `secretRefused`) only
 * by reference to the secret store; what would not read back as saved presets is never saved. A
 * refusal names what is wrong, never a value.
 */
export function savePreset(presets: readonly Preset[], args: PresetsSaveArgs, at: number, schema?: HarnessSettingsSchema): PresetChange {
  const p = args.preset;
  const bad = (message: string, fields: string[], code = 'invalid_frame'): PresetChange => ({ ok: false, code, message, fields });
  const nameWhy = presetNameRefused(p.name);
  if (nameWhy) return bad(nameWhy, ['preset.name']);
  if (p.provider !== undefined && p.scope.machine === undefined) return bad(`preset ${p.name}: a provider is one machine's; save it for that machine (scope.machine)`, ['preset.provider']);
  for (const [k, v] of Object.entries(p.env ?? {}))
    if (!(typeof v === 'string' || (isObject(v) && typeof v.secret === 'string' && Object.keys(v).length === 1)))
      return bad(`preset ${p.name}: ${k}'s value is a string or {"secret": "<name in the secret store>"}`, ['preset.env']);
  for (const part of ['settings', 'env'] as const)
    for (const [k, v] of Object.entries(p[part] ?? {})) {
      const refused = secretRefused(schema, part, k, v);
      if (refused) return bad(`preset ${p.name}: ${refused}`, [`preset.${part}`]);
    }
  const from = args.from !== undefined ? { name: args.from.name, scope: args.from.scope ?? {} } : { name: p.name, scope: p.scope };
  const replaced = presets.findIndex((x) => x.name === from.name && sameScope(x.scope, from.scope));
  if (args.from !== undefined && replaced < 0) return bad(`no preset ${from.name} for ${scopeText(from.scope)} to replace (aio presets list)`, ['from'], 'not_found');
  const taken = presets.findIndex((x, i) => i !== replaced && x.name === p.name && sameScope(x.scope, p.scope));
  if (taken >= 0) return bad(`a preset ${p.name} is already saved for ${scopeText(p.scope)}: remove it first, or save over it by its own name`, ['preset.name'], 'preset_exists');
  const saved: Preset = {
    name: p.name,
    scope: p.scope.machine !== undefined ? { machine: p.scope.machine } : {},
    kind: p.kind,
    ...(p.model !== undefined ? { model: p.model } : {}),
    ...(p.instance !== undefined ? { instance: p.instance } : {}),
    ...(p.provider !== undefined ? { provider: p.provider } : {}),
    ...(p.effort !== undefined ? { effort: p.effort } : {}),
    ...(p.aliases && Object.keys(p.aliases).length ? { aliases: { ...p.aliases } } : {}),
    ...(p.settings && Object.keys(p.settings).length ? { settings: structuredClone(p.settings) } : {}),
    ...(p.env && Object.keys(p.env).length ? { env: structuredClone(p.env) } : {}),
    ...(p.default === true ? { default: true as const } : {}),
    at,
  };
  const next: Preset[] = presets.map((x) => {
    if (saved.default && x.default && sameScope(x.scope, saved.scope)) {
      const { default: _d, ...rest } = x;
      return rest;
    }
    return x;
  });
  if (replaced >= 0) next[replaced] = saved;
  else next.push(saved);
  if (next.length > PRESETS_LIMITS.presets) return bad(`at most ${PRESETS_LIMITS.presets} presets are saved; remove one first`, ['preset'], 'limit');
  if (JSON.stringify(next).length > PRESETS_LIMITS.bytes) return bad('the saved presets would be larger than 256 KiB', ['preset'], 'limit');
  // What is saved must read back as saved presets (a variable's value at most 32768 characters, a key's shape, …).
  const wrong = errors(SavedPresets, next);
  if (wrong.length) return bad(`preset ${p.name} cannot be saved so: ${wrong[0]}`, ['preset']);
  return { ok: true, presets: next };
}

/** `presets` without the one named in `scope` (absent: all machines); `not_found` when it is not there. */
export function removePreset(presets: readonly Preset[], args: PresetsRemoveArgs): PresetChange {
  const at = presets.findIndex((x) => x.name === args.name && sameScope(x.scope, args.scope));
  if (at < 0) return { ok: false, code: 'not_found', message: `no preset ${args.name} for ${scopeText(args.scope)} (aio presets list)`, fields: ['name'] };
  return { ok: true, presets: presets.filter((_, i) => i !== at) };
}

/** The preset a create on `machine` names: that machine's of the name first, else the all-machines one. */
export function presetFor(presets: readonly Preset[], name: string, machine: string): Preset | undefined {
  return presets.find((x) => x.name === name && x.scope.machine === machine) ?? presets.find((x) => x.name === name && x.scope.machine === undefined);
}

/** The preset a new session on `machine` uses when the person picks nothing: the machine's default, else the all-machines default. */
export function defaultPresetFor(presets: readonly Preset[], machine: string): Preset | undefined {
  return presets.find((x) => x.default && x.scope.machine === machine) ?? presets.find((x) => x.default && x.scope.machine === undefined);
}
