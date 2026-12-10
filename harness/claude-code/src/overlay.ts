import { readFileSync } from 'node:fs';
import { deepMerge, modelEnvKeyAllowed, sessionFileName, writeSessionFile } from '@agents-io/protocol';

/*
 * A resolved model's settings file (a catalog's `--settings <path>`, INVARIANTS PL-8: routing `env`
 * only) laid over the instance's own Claude Code settings (feature `models`, HOSTS §4.24), so the
 * catalog's routing wins over the person's own and a key never goes to another endpoint, while
 * everything else of theirs (permissions, hooks, …) stays exactly as it is:
 *
 *   - the instance's own `settings` (none, an object, or a file path read here, on the machine
 *     that runs the harness) is the base; in the isolated posture there is none (only the
 *     catalog's routing);
 *   - the catalog file's `env` goes over the base's `env`, then every variable the resolution
 *     unsets is set empty in it: the flag layer wins over the user, project and local settings the
 *     CLI also loads, so an empty value hides theirs too (a settings `env` would otherwise set it
 *     again inside the CLI); Claude Code reads these variables by truthiness, so empty is unset;
 *   - when the catalog's env routes the model (sets anything but the model choice,
 *     `MODEL_CHOICE_ENV`), the credential helpers (`CREDENTIAL_HELPERS`: `apiKeyHelper` and the
 *     cloud ones) are set empty, hiding the instance's and every lower layer's: a person's own
 *     helper would otherwise hand its key to the catalog's endpoint;
 *   - the result is written to a private session file (0600, in the host's session files
 *     directory, `HarnessFactoryInit.sessionFiles`), whose path is the CLI's flag-layer settings
 *     (the SDK's `settings`, the terminal UI's `--settings`): the path is no secret, the content
 *     never goes on a command line, in a log, an error or a notice (PL-2). Its caller removes it
 *     when the session ends.
 *
 * Every refusal is `model_unavailable` with a reason that names no value.
 */

type Own = string | Record<string, unknown> | undefined;

/** The settings fields that run a command for a credential: emptied when a catalog routes the model elsewhere. */
export const CREDENTIAL_HELPERS = ['apiKeyHelper', 'awsAuthRefresh', 'awsCredentialExport', 'gcpAuthRefresh'] as const;

/** Variables that only choose the model on the instance's own endpoint and sign-in (anything else routes it). */
const MODEL_CHOICE_ENV = /^(ANTHROPIC_MODEL|ANTHROPIC_SMALL_FAST_MODEL|ANTHROPIC_DEFAULT_[A-Z0-9_]+_MODEL|CLAUDE_CODE_SUBAGENT_MODEL|CLAUDE_CODE_MAX_OUTPUT_TOKENS|MAX_THINKING_TOKENS)$/;
type Refusal = { ok: false; message: string };

/** The settings file a resolution names (`--settings <path>` in `launchArgs`), or none. */
function resolvedPath(launchArgs: readonly string[] | undefined): { path?: string } | Refusal {
  const at = launchArgs ? launchArgs.indexOf('--settings') : -1;
  if (at < 0) return {};
  const path = launchArgs![at + 1];
  return path ? { path } : { ok: false, message: 'a resolved model named a settings file without its path' };
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * The instance's own settings as an object: a JSON string (`{…}`, as the CLI's `--settings` takes it)
 * parsed, a file path read here; a refusal names the settings' role, never their content.
 */
function ownSettings(own: Own): { ok: true; value: Record<string, unknown> } | Refusal {
  if (own === undefined) return { ok: true, value: {} };
  if (typeof own !== 'string') return { ok: true, value: own };
  const inline = own.trimStart().startsWith('{');
  let raw: unknown;
  try {
    raw = JSON.parse(inline ? own : readFileSync(own, 'utf8')) as unknown;
  } catch {
    return { ok: false, message: inline ? "this instance's own settings (inline JSON) could not be parsed, so a resolved model's settings cannot be laid over them" : "this instance's own settings file could not be read as JSON on this machine, so a resolved model's settings cannot be laid over it" };
  }
  if (!isObject(raw)) return { ok: false, message: "this instance's own settings file is not a JSON object, so a resolved model's settings cannot be laid over it" };
  if (raw.env !== undefined && !isObject(raw.env)) return { ok: false, message: "this instance's own settings file has an env that is not an object, so a resolved model's settings cannot be laid over it" };
  return { ok: true, value: raw };
}

/** The catalog file's routing env, read again at the open (it was checked at the resolution; only allowed keys and string values are taken). */
function routingEnv(path: string): { ok: true; value: Record<string, string> } | Refusal {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8')) as unknown;
  } catch {
    return { ok: false, message: "a resolved model's settings file could not be read" };
  }
  const env = isObject(raw) ? (raw.env ?? {}) : undefined;
  if (!isObject(raw) || Object.keys(raw).some((k) => k !== 'env') || !isObject(env)) return { ok: false, message: "a resolved model's settings file holds more than routing env" };
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) {
    if (typeof v !== 'string' || !modelEnvKeyAllowed(k)) return { ok: false, message: "a resolved model's settings file holds more than routing env" };
    out[k] = v;
  }
  return { ok: true, value: out };
}

const NO_DIR = "no private session files directory here to lay a resolved model's settings file over the instance's own settings and the ones the CLI loads";

/**
 * Whether the catalog's file may be given as it is, with no session files directory: only when there
 * is nothing to lay it over and nothing to hide (no instance settings, or the isolated posture; and
 * the CLI loads no user, project or local settings, `lowerLayers` false).
 */
const bareAllowed = (own: Own, isolated: boolean | undefined, lowerLayers: boolean | undefined) => (own === undefined || isolated === true) && lowerLayers === false;

/**
 * Why a resolved model's settings could not be laid over this instance's (`HarnessAdapter.modelLaunchRefused`),
 * or undefined: asked when the name is resolved for a create or a set, so the refusal comes there.
 * Reads the instance's own settings only to see that they are a JSON object (nothing of them is kept).
 * `lowerLayers`: whether the CLI also loads user, project or local settings (`settingSources` not `[]`).
 */
export function settingsOverlayRefused(own: Own, launchArgs: readonly string[] | undefined, dir: string | undefined, lowerLayers = true): string | undefined {
  const r = resolvedPath(launchArgs);
  if ('ok' in r) return r.message;
  if (r.path === undefined) return undefined;
  if (dir === undefined) return bareAllowed(own, false, lowerLayers) ? undefined : NO_DIR;
  const o = ownSettings(own);
  return o.ok ? undefined : o.message;
}

/** The settings a session's CLI gets: `settings` its flag-layer settings, `file` the session file to remove when it ends. */
export type SettingsOverlay = { ok: true; settings: string | Record<string, unknown> | undefined; file?: string } | Refusal;

/**
 * The flag-layer settings of a session with a resolved model (`launchArgs`, `unsetEnv`): without a
 * resolved settings file, the instance's own (none in the isolated posture); with one, the overlay
 * written to a session file named by `owner` and `session` in `dir` (`stable`: the same name each
 * time, so a rewrite lands where a running CLI was pointed). Without a directory, the catalog's file
 * itself only when there is nothing to lay it over or hide (`bareAllowed`: no instance settings or the
 * isolated posture, and `lowerLayers` false: the CLI loads no user, project or local settings).
 */
export function settingsOverlay(
  own: Own,
  m: {
    launchArgs?: readonly string[] | undefined;
    unsetEnv?: readonly string[] | undefined;
    env?: Readonly<Record<string, string>> | undefined;
    /**
     * Feature `session.create.settings`: the session's own settings (nested, as the file holds them) and variables, laid
     * over everything else (the catalog's routing and the hidden helpers too): the owner chose them for this session.
     */
    session?: { settings: Record<string, unknown>; env: Readonly<Record<string, string>> } | undefined;
  },
  o: { dir: string | undefined; owner: string; session: string; isolated?: boolean; stable?: boolean; lowerLayers?: boolean },
): SettingsOverlay {
  const r = resolvedPath(m.launchArgs);
  if ('ok' in r) return r;
  // The session's own roles' models (`run.aliases`, `runAliasEnv`): model choice only, laid over every settings layer's `env`.
  const choice = Object.fromEntries(Object.entries(m.env ?? {}).filter(([k, v]) => MODEL_CHOICE_ENV.test(k) && typeof v === 'string' && v !== ''));
  const mine = o.isolated ? undefined : m.session;
  const hasMine = mine !== undefined && (Object.keys(mine.settings).length > 0 || Object.keys(mine.env).length > 0);
  if (r.path === undefined && hasMine) {
    // The session's own settings over the person's, its variables over their `env` (a settings file's `env` would set them
    // again inside the CLI). Without a directory, settings alone go inline; variables never go on a command line.
    const base = ownSettings(own);
    if (!base.ok) return { ok: false, message: "this instance's own settings do not read as JSON, so a session's own settings cannot be laid over them" };
    const value = deepMerge(base.value, mine!.settings);
    const env = { ...((base.value.env as Record<string, unknown> | undefined) ?? {}), ...((isObj(mine!.settings.env) ? mine!.settings.env : {}) as Record<string, unknown>), ...choice, ...mine!.env };
    const full = Object.keys(env).length ? { ...value, env } : value;
    if (o.dir === undefined) {
      if (Object.keys(mine!.env).length) return { ok: false, message: "no private session files directory here to give a session's own variables to its settings" };
      return { ok: true, settings: full };
    }
    try {
      const file = writeSessionFile(o.dir, sessionFileName(o.owner, o.session, o.stable === true), JSON.stringify(full));
      return { ok: true, settings: file, file };
    } catch {
      return { ok: false, message: "the private settings overlay for a session's own settings could not be written on this machine" };
    }
  }
  if (r.path === undefined) {
    if (!Object.keys(choice).length || o.dir === undefined) return { ok: true, settings: o.isolated ? undefined : own };
    // No catalog file, but the session names its roles' models: the same overlay, the person's settings with them over their `env`
    // (a settings file's `env` would otherwise set them again inside the CLI). Settings that do not read as an object stay as they
    // are, and the roles go by the process's environment alone.
    const base = o.isolated ? { ok: true as const, value: {} as Record<string, unknown> } : ownSettings(own);
    if (!base.ok) return { ok: true, settings: o.isolated ? undefined : own };
    try {
      const file = writeSessionFile(o.dir, sessionFileName(o.owner, o.session, o.stable === true), JSON.stringify({ ...base.value, env: { ...((base.value.env as Record<string, unknown> | undefined) ?? {}), ...choice } }));
      return { ok: true, settings: file, file };
    } catch {
      return { ok: true, settings: o.isolated ? undefined : own };
    }
  }
  if (o.dir === undefined) {
    // A host with no session files directory (an embedder's in-memory daemon): the catalog's file itself, when nothing is under it.
    if (bareAllowed(own, o.isolated, o.lowerLayers ?? true)) return { ok: true, settings: r.path };
    return { ok: false, message: NO_DIR };
  }
  const route = routingEnv(r.path);
  if (!route.ok) return route;
  const base = o.isolated ? { ok: true as const, value: {} as Record<string, unknown> } : ownSettings(own);
  if (!base.ok) return base;
  const env: Record<string, unknown> = { ...((base.value.env as Record<string, unknown> | undefined) ?? {}), ...route.value };
  // Empty, not deleted: the flag layer's value hides a lower layer's (a user settings env holding a key).
  for (const k of m.unsetEnv ?? []) env[k] = '';
  Object.assign(env, choice);
  // A catalog that routes the model elsewhere: no helper of the person's (any layer) hands its credential to that endpoint.
  const routes = Object.keys(route.value).some((k) => !MODEL_CHOICE_ENV.test(k));
  const hidden = routes ? Object.fromEntries(CREDENTIAL_HELPERS.map((h) => [h, ''])) : {};
  // The session's own settings and variables, last: the owner's choice for this session wins over the catalog's too.
  const value = hasMine ? deepMerge({ ...base.value, ...hidden }, mine!.settings) : { ...base.value, ...hidden };
  if (hasMine) Object.assign(env, isObj(mine!.settings.env) ? mine!.settings.env : {}, mine!.env);
  let file: string;
  try {
    file = writeSessionFile(o.dir, sessionFileName(o.owner, o.session, o.stable === true), JSON.stringify({ ...value, env }));
  } catch {
    return { ok: false, message: "the private settings overlay for a resolved model could not be written on this machine" };
  }
  return { ok: true, settings: file, file };
}
