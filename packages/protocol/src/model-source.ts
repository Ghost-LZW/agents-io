import { readFileSync, statSync } from 'node:fs';
import { isAbsolute } from 'node:path';
import { Type, type Static } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';

/*
 * The model source seam's resolver (docs/design/session-placement §2.3, feature `models`;
 * INVARIANTS PL-2, PL-8): a command the owner configures, run on the machine that runs the harness,
 * that lists model names and turns one name into that harness's settings. An executor runs it for
 * its sessions, the daemon (its own `models` section) for the sessions it runs in its own process;
 * its answers go through the checks here, so a wrong shape, a variable or an argument a resolver
 * may not set is refused the same way wherever a resolver runs. Running it is `model-runner.ts`
 * (node-only; one implementation for both); this file only checks.
 *
 * What leaves the machine is never the settings: names, the display fields (model id, effort,
 * profile) and env **keys** only (PL-2). The resolved `env`, `unset` and arguments go into the
 * harness's process only (`HarnessOpenArgs.env`, `.unsetEnv`, `.launchArgs`, or an `ownProcess`).
 */

/** What a model name may be (`{name}` is passed as one argv element, never through a shell). */
export const MODEL_NAME_PATTERN = '^[A-Za-z0-9][A-Za-z0-9._/:-]{0,127}$';
const NAME = new RegExp(MODEL_NAME_PATTERN);
export const isModelName = (s: string): boolean => NAME.test(s);

/**
 * Bounds of one resolution: stdout capped at 64 KiB; `timeoutMs` (default 5 s) is the budget of a
 * whole resolution (the list, when it is not cached, and the resolve together), at most 9 s so a
 * `place.check` is answered within the host's query deadline (10 s, `EXEC_QUERY_DEADLINE_MS`).
 */
export const MODEL_SOURCE_LIMITS = { outputBytes: 64 * 1024, timeoutMs: 5_000, maxTimeoutMs: 9_000, stderrLine: 300 } as const;

/** The placeholder in `resolve` replaced by the name (one whole argv element). */
export const MODEL_NAME_PLACEHOLDER = '{name}';

/**
 * The `models` config section (the daemon's, and an executor's): two commands as argv (no shell),
 * `list` printing `[CatalogEntry]`, `resolve` (one element `{name}`) printing `ResolvedModel`.
 */
export const ModelSourceSection = Type.Object(
  {
    list: Type.Array(Type.String({ minLength: 1 }), { minItems: 1, maxItems: 64 }),
    resolve: Type.Array(Type.String({ minLength: 1 }), { minItems: 2, maxItems: 64 }),
    timeoutMs: Type.Optional(Type.Integer({ minimum: 100, maximum: MODEL_SOURCE_LIMITS.maxTimeoutMs })),
  },
  { additionalProperties: false },
);
export type ModelSourceSection = Static<typeof ModelSourceSection>;

/** A section's `resolve` names `{name}` as one element (the only place the name goes). */
export function badModelSource(s: ModelSourceSection): string | undefined {
  if (!s.resolve.includes(MODEL_NAME_PLACEHOLDER)) return `resolve must have ${MODEL_NAME_PLACEHOLDER} as one of its elements`;
  if (s.list.includes(MODEL_NAME_PLACEHOLDER)) return `list takes no ${MODEL_NAME_PLACEHOLDER}`;
  return undefined;
}

/** One name a resolver's list prints. */
export const CatalogEntry = Type.Object(
  {
    name: Type.String({ pattern: MODEL_NAME_PATTERN }),
    /** The harness kind it runs on. */
    harness: Type.String({ minLength: 1 }),
    ready: Type.Optional(Type.Boolean()),
    why: Type.Optional(Type.String()),
    description: Type.Optional(Type.String()),
    profile: Type.Optional(Type.String()),
    /** The model id, for display. */
    model: Type.Optional(Type.String()),
    effort: Type.Optional(Type.String()),
    /** Feature `session.context.limit` (SI-8): model context window size in tokens when the host's catalog knows it. */
    contextWindow: Type.Optional(Type.Integer({ minimum: 1 })),
    /**
     * Shown only: where its requests go (`CatalogProvider`: `{ kind: "endpoint", name }` or `{ kind: "login" }`), and the
     * models its harness uses for its own roles (`RunAliases`). `models` passes on what has those shapes and leaves out
     * the rest, so a resolver's other shape never costs its list.
     */
    provider: Type.Optional(Type.Unknown()),
    aliases: Type.Optional(Type.Unknown()),
  },
  { additionalProperties: true },
);
export type CatalogEntry = Static<typeof CatalogEntry>;

const ENV_KEY = '^[A-Za-z_][A-Za-z0-9_]*$';

/** What a resolver prints for one name: the harness's settings on this machine. SECRET: `env` values, never logged or sent. */
export const ResolvedModel = Type.Object(
  {
    harness: Type.String({ minLength: 1 }),
    env: Type.Optional(Type.Record(Type.String({ pattern: ENV_KEY }), Type.String())),
    unset: Type.Optional(Type.Array(Type.String({ pattern: ENV_KEY }))),
    args: Type.Optional(Type.Array(Type.String())),
    warn: Type.Optional(Type.Array(Type.String())),
    model: Type.Optional(Type.String()),
    effort: Type.Optional(Type.String()),
    profile: Type.Optional(Type.String()),
    /** Feature `session.context.limit` (SI-8): model context window size in tokens when the host's resolver knows it. */
    contextWindow: Type.Optional(Type.Integer({ minimum: 1 })),
  },
  { additionalProperties: true },
);
export type ResolvedModel = Static<typeof ResolvedModel>;

/** A resolver's refusal or failure, as the codes the protocol answers. `detail.source` names the source (`catalog`). */
export interface ModelSourceError {
  code: 'model_source_failed' | 'model_source_invalid' | 'model_unknown' | 'model_unavailable';
  message: string;
  detail: Record<string, unknown>;
}

export type ModelSourceResult<T> = { ok: true; value: T } | { ok: false; error: ModelSourceError };

const invalid = (field: string, what: string, source = 'catalog'): { ok: false; error: ModelSourceError } => ({
  ok: false,
  error: { code: 'model_source_invalid', message: `the model resolver printed ${what}: ${field}`, detail: { source, field } },
});

/** The first wrong field of a TypeBox check, as a dotted path (never the value). */
function firstField(schema: Parameters<typeof Value.Errors>[0], raw: unknown, prefix = ''): string {
  const e = [...Value.Errors(schema, raw)][0];
  const p = (e?.path ?? '').replace(/^\//, '').split('/').filter(Boolean).map((seg) => shownName(seg)).join('.');
  return prefix + (p || '(top)');
}

/** A list command's output, checked: an array of entries (an entry with a bad name or no harness names its field). */
export function checkCatalog(raw: unknown, source = 'catalog'): ModelSourceResult<CatalogEntry[]> {
  if (!Array.isArray(raw)) return invalid('(top)', 'a list that is not an array', source);
  for (const [i, e] of raw.entries()) if (!Value.Check(CatalogEntry, e)) return invalid(firstField(CatalogEntry, e, `[${i}].`), 'a wrong entry', source);
  return { ok: true, value: raw as CatalogEntry[] };
}

/**
 * A resolve command's output, checked; the field it got wrong is named (never its value). A resolver
 * may answer a model that does not run here as `{"error": {"code": "unknown" | "unavailable", "why"}}`
 * (exit 0): `model_unknown` / `model_unavailable` with `detail.why`.
 */
export function checkResolved(raw: unknown, source = 'catalog'): ModelSourceResult<ResolvedModel> {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return invalid('(top)', 'settings that are not an object', source);
  const refusal = (raw as { error?: unknown }).error;
  if (refusal !== undefined && (raw as { harness?: unknown }).harness === undefined) {
    const r = refusal as { code?: unknown; why?: unknown };
    if (typeof r !== 'object' || r === null || (r.code !== 'unknown' && r.code !== 'unavailable')) return invalid('error.code', 'a refusal without a known code', source);
    const why = typeof r.why === 'string' ? redactLine(r.why).slice(0, 300) : undefined;
    return { ok: false, error: { code: r.code === 'unknown' ? 'model_unknown' : 'model_unavailable', message: `the model resolver says the model ${r.code === 'unknown' ? 'is not known here' : 'cannot run here now'}${why ? `: ${why}` : ''}`, detail: { source, ...(why ? { why } : {}) } } };
  }
  if (!Value.Check(ResolvedModel, raw)) return invalid(firstField(ResolvedModel, raw), 'a wrong field', source);
  return { ok: true, value: raw as ResolvedModel };
}

/** The display fields of a resolution and its env **keys** (PL-2: what may leave the machine). */
export function resolvedView(name: string, r: ResolvedModel, extra: { model?: string; effort?: string; contextWindow?: number } = {}): Record<string, unknown> {
  const model = extra.model ?? r.model;
  const effort = extra.effort ?? r.effort;
  const contextWindow = extra.contextWindow ?? r.contextWindow;
  return {
    name,
    harness: r.harness,
    ...(model !== undefined ? { model } : {}),
    ...(effort !== undefined ? { effort } : {}),
    ...(r.profile !== undefined ? { profile: r.profile } : {}),
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ready: true,
    envKeys: Object.keys(r.env ?? {}).sort(),
  };
}

// ---- What a resolver may set (PL-8) ----------------------------------------

/**
 * One entry of an adapter's closed allowlist of resolved arguments (`HarnessAdapter.modelArgs`):
 * `flag` takes one value (`--flag value` or `--flag=value`); with `key` the value is `key=value`
 * and the rule matches that dotted key: segment by segment, `*` matching any one segment, and
 * every key under it when `key` ends with `.`. `to`: `model` becomes `RunSpec.model`, `effort`
 * `RunSpec.effort` (the run's own effort wins), `launch` stays an argument of the harness's command
 * line (`HarnessOpenArgs.launchArgs`; its value may not be an inline table or array); `settings` a
 * settings file the harness reads (Claude Code's `--settings`, as a catalog writes it so that its
 * routing wins over the person's own settings): an existing absolute path to a JSON object that holds
 * nothing but `env`, every key one a resolver may set (`modelEnvKeyAllowed`), never inline JSON,
 * permissions, hooks or a key helper; it stays a command-line argument. Anything not
 * listed is refused `model_source_invalid`, naming it: a resolver chooses a model, never
 * permissions, tools, MCP, hooks or a system prompt.
 */
export const ModelArgRule = Type.Object(
  {
    flag: Type.String({ pattern: '^-{1,2}[A-Za-z][A-Za-z0-9-]*$' }),
    key: Type.Optional(Type.String({ minLength: 1 })),
    to: Type.Union([Type.Literal('model'), Type.Literal('effort'), Type.Literal('launch'), Type.Literal('settings')]),
  },
  { additionalProperties: false },
);
export type ModelArgRule = Static<typeof ModelArgRule>;

/** Whether a dotted key matches a rule's key (`*`: one segment; a trailing `.`: every key under it). */
export function modelArgKeyMatches(ruleKey: string, key: string): boolean {
  const prefix = ruleKey.endsWith('.');
  const r = (prefix ? ruleKey.slice(0, -1) : ruleKey).split('.');
  const k = key.split('.');
  if (prefix ? k.length <= r.length : k.length !== r.length) return false;
  return r.every((seg, i) => seg === '*' || seg === k[i]);
}

/** Names that hold a secret value (`api_key`, `token`, `Authorization`, `http_headers`…). */
const SECRET_NAME = /(^|[_.-])(token|secret|password|passwd|api[_-]?key|apikey|authorization|credentials?|cookie|bearer|headers?)$/i;
/** A name whose value, and every name under it, is an environment variable's name, not a secret (`env_key`, `env_http_headers.<h>`, `bearer_token_env_var`). */
const ENV_REF = /^env_|_env_var$/i;
/** A known key prefix (`sk-…`, `ghp_…`, `AKIA…`), a bearer or basic credential anywhere, a JWT, a key in a URL's query. */
const SECRET_VALUE =
  /(^|[^A-Za-z0-9])((sk|pk|rk)[-_]|(ghp|gho|ghs|ghu|github_pat)_|glpat-|xox[abprs]-|AKIA(?=[A-Z0-9]{16})|AIza(?=[A-Za-z0-9_-]{30}))[A-Za-z0-9_-]{12,}|\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{12,}|\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}|[?&](key|api[_-]?key|token|access_token|sig|signature|password)=/i;
/** A long unbroken token of letters and digits (hex, base64url). */
const LONG_TOKEN = /[A-Za-z0-9+_=-]{40,}/g;
/** A run of standard base64 (with `/` or `+`) mixing cases and digits. */
const BASE64_TOKEN = /[A-Za-z0-9+/]{40,}={0,2}/g;

/** Free text: a known key prefix and its run (`sk-`/`pk_`/`rk-` count only with a digit in the run: `pk_unique_names` is prose). */
const FREE_KEY = /(?:^|[^A-Za-z0-9])((sk|pk|rk)[-_]|(ghp|gho|ghs|ghu|github_pat)_|glpat-|xox[abprs]-|AKIA(?=[A-Z0-9]{16})|AIza(?=[A-Za-z0-9_-]{30}))([A-Za-z0-9_-]{12,})/gi;
/** Free text: `Bearer`/`Basic` and the word after it (a credential only when that word is token-shaped). */
const FREE_AUTH = /\b(?:bearer|basic)\s+([A-Za-z0-9._~+/=-]{12,})/gi;
const FREE_JWT = /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/;
/** Free text: a URL, and a key-named parameter of its query. */
const FREE_URL = /\b[a-z][a-z0-9+.-]*:\/\/[^\s<>"'`]+/gi;
const FREE_URL_KEY = /[?&](?:key|api[_-]?key|token|access_token|sig|signature|password)=([^&#\s]*)/gi;

/** A word shaped like a credential, not like prose: letters and digits mixed, base64 padding, or random-looking case changes. */
function tokenShaped(w: string): boolean {
  if (w.length < 12) return false;
  if (/[0-9]/.test(w) && /[A-Za-z]/.test(w)) return true;
  if (/[A-Za-z0-9]=+$/.test(w)) return true;
  return (w.match(/[a-z][A-Z]/g)?.length ?? 0) >= 2;
}

/**
 * Whether free text (launch material's instructions and rev) holds a credential in a known form: a
 * known key prefix with its run, a token-shaped word after `Bearer` or `Basic`, a JWT, a
 * token-shaped value of a key-named parameter in a URL's query. Stricter than `secretLooking` in
 * what it takes as a credential, so ordinary prose passes ("keep the basic configuration", "use
 * Bearer authentication", `https://example.com/search?key=value`, a commit hash).
 */
export function secretValueLooking(text: string): boolean {
  for (const m of text.matchAll(FREE_KEY)) if (!m[2] || /[0-9]/.test(m[4]!)) return true;
  for (const m of text.matchAll(FREE_AUTH)) if (tokenShaped(m[1]!)) return true;
  if (FREE_JWT.test(text)) return true;
  for (const u of text.matchAll(FREE_URL)) for (const q of u[0].matchAll(FREE_URL_KEY)) if (tokenShaped(q[1]!)) return true;
  return false;
}

function tokenLooking(value: string): boolean {
  for (const m of value.match(LONG_TOKEN) ?? []) if (/[0-9]/.test(m) && /[A-Za-z]/.test(m)) return true;
  for (const m of value.match(BASE64_TOKEN) ?? []) if (/[+/]/.test(m) && /[0-9]/.test(m) && /[a-z]/.test(m) && /[A-Z]/.test(m)) return true;
  return false;
}

/**
 * Whether an argument's value, or a `key=value`'s key, looks like a secret: a key goes in `env`,
 * never in argv. The value is always checked; the key's names up to the first one whose value is
 * a variable's name (`env_key`, `env_http_headers`).
 */
export function secretLooking(value: string, key?: string): boolean {
  if (key !== undefined) {
    for (const seg of key.split('.')) {
      if (ENV_REF.test(seg)) break;
      if (SECRET_NAME.test(seg)) return true;
    }
  }
  return SECRET_VALUE.test(value) || tokenLooking(value);
}

/** A name to show in a refusal or a log line: as it is, unless it looks like a secret (then never shown). */
export function shownName(name: string, max = 60): string {
  return secretLooking(name) ? '(a value that looks like a secret)' : name.length > max ? `${name.slice(0, max)}…` : name;
}

/** A line of a resolver's stderr with every word that looks like a secret replaced (it may be logged and answered). */
export function redactLine(line: string): string {
  return redactWords(line).replace(/\b(bearer|basic)\s+\S+/gi, '$1 [redacted]');
}

/**
 * Every whitespace-separated word of a text that looks like a secret replaced (`[redacted]`, or
 * `key=[redacted]`): `redactLine`'s word test, without its catch-all after `bearer` / `basic`
 * (a brief's prose keeps "a basic test"; docs/design/session-references §3.2).
 */
export function redactWords(text: string): string {
  return text
    .split(/(\s+)/)
    .map((w) => {
      if (w === '' || /^\s+$/.test(w)) return w;
      const eq = w.indexOf('=');
      const k = eq > 0 ? w.slice(0, eq) : undefined;
      return secretLooking(eq > 0 ? w.slice(eq + 1) : w, k) || (k !== undefined && SECRET_NAME.test(k)) ? (k !== undefined ? `${k}=[redacted]` : '[redacted]') : w;
    })
    .join('');
}

const unquote = (v: string) => (v.length >= 2 && ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) ? v.slice(1, -1) : v);

/** What a resolver's `args` gave once through an adapter's allowlist. */
export interface MappedModelArgs {
  model?: string;
  effort?: string;
  /** For the harness's command line only (allowlisted, no secret-looking value, no inline table). */
  launchArgs: string[];
}

/**
 * A resolver's `args` through an adapter's allowlist (PL-8): each argument either maps to the run
 * (`model`, `effort`), stays a command-line argument of the harness (`launch`), or the whole
 * resolution is refused `model_source_invalid` naming the argument (never its value, nor a name
 * that looks like a secret). A secret-looking value is refused in every adapter's arguments: a key
 * goes in `env`.
 */
export function applyModelArgs(rules: readonly ModelArgRule[], args: readonly string[], source = 'catalog'): ModelSourceResult<MappedModelArgs> {
  const out: MappedModelArgs = { launchArgs: [] };
  const no = (arg: string, why: string): { ok: false; error: ModelSourceError } => {
    const shown = shownName(arg);
    return { ok: false, error: { code: 'model_source_invalid', message: `the model resolver asked for ${shown}, ${why}; a resolver may only choose a model`, detail: { source, field: 'args', arg: shown } } };
  };
  for (let i = 0; i < args.length; i++) {
    const tok = args[i]!;
    // Only a flag's name is ever shown: `--name` before any `=`, a single dash and its letter.
    const named = /^(--[A-Za-z][A-Za-z0-9-]*|-[A-Za-z])/.exec(tok)?.[0];
    let flag = tok;
    let value: string | undefined;
    const eq = tok.startsWith('--') ? tok.indexOf('=') : -1;
    if (eq > 0) {
      flag = tok.slice(0, eq);
      value = tok.slice(eq + 1);
    }
    const mine = rules.filter((r) => r.flag === flag);
    if (!mine.length) return no(named ?? 'a bare argument', 'which this harness does not take from a resolver');
    if (value === undefined) {
      value = args[i + 1];
      if (value === undefined) return no(flag, 'without its value');
      i += 1;
    }
    let rule: ModelArgRule | undefined;
    let key: string | undefined;
    let v = value;
    if (mine.some((r) => r.key !== undefined)) {
      const e = value.indexOf('=');
      if (e <= 0) return no(flag, 'without key=value');
      key = value.slice(0, e).trim();
      v = value.slice(e + 1).trim();
      rule = mine.find((r) => r.key !== undefined && modelArgKeyMatches(r.key, key!));
      if (!rule) return no(`${flag} ${key}`, 'which this harness does not take from a resolver');
    } else rule = mine[0]!;
    const what = key !== undefined ? `${flag} ${key}` : flag;
    if (rule.to === 'settings') {
      const bad = settingsFileRefused(v);
      if (bad) return no(what, bad);
      out.launchArgs.push(flag, v);
      continue;
    }
    if (secretLooking(v, key)) return no(what, 'with a value that looks like a secret (put it in env)');
    if (rule.to === 'launch' && /^[{[]/.test(v.trim())) return no(what, 'with an inline table or array (set each key on its own)');
    if (rule.to === 'model') out.model = unquote(v.trim());
    else if (rule.to === 'effort') out.effort = unquote(v.trim());
    else out.launchArgs.push(flag, value);
  }
  return { ok: true, value: out };
}

/**
 * Why a settings file a resolver names is refused (`ModelArgRule.to: "settings"`), or undefined: it
 * must be an existing absolute path to a JSON object of at most 64 KiB holding only `env`, whose keys
 * a resolver may set and whose values are strings. Its values are never read out or shown.
 */
function settingsFileRefused(path: string): string | undefined {
  if (!isAbsolute(path) || /^[{[]/.test(path.trim())) return 'with a value that is not a settings file\'s absolute path';
  let raw: unknown;
  try {
    if (statSync(path).size > 64 * 1024) return 'with a settings file over 64 KiB';
    raw = JSON.parse(readFileSync(path, 'utf8')) as unknown;
  } catch {
    return 'with a settings file that cannot be read as JSON';
  }
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return 'with a settings file that is not an object';
  const keys = Object.keys(raw);
  if (keys.some((k) => k !== 'env')) return 'with a settings file that sets more than env (permissions, hooks, a key helper are never a resolver\'s)';
  const env = (raw as { env?: unknown }).env;
  if (env === undefined) return undefined;
  if (typeof env !== 'object' || env === null || Array.isArray(env)) return 'with a settings file whose env is not an object';
  for (const [k, v] of Object.entries(env)) {
    if (typeof v !== 'string') return 'with a settings file whose env has a value that is not a string';
    if (!modelEnvKeyAllowed(k)) return `with a settings file that sets ${shownName(k)}, which a resolver may not change`;
  }
  return undefined;
}

/**
 * Variables a resolver may never set or unset (PL-8), on every adapter: what decides which program
 * runs and with what code (`PATH`, `NODE_OPTIONS`, the loaders' `LD_*` / `DYLD_*`, shells' startup
 * files), where it reads its settings, permissions and MCP servers (`HOME`, `XDG_*`,
 * `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `CODEX_*`, `CLAUDE_CODE_*` but the model-routing ones below),
 * what the agent's own tools use to reach other machines (`GIT_*`, `SSH_*`), and agents-io's own.
 * A model's endpoint, key, region and model variables are what a resolver sets.
 */
const ENV_REFUSED_EXACT = new Set([
  'PATH', 'HOME', 'USER', 'LOGNAME', 'SHELL', 'PWD', 'TMPDIR', 'TMP', 'TEMP', 'IFS', 'ENV', 'BASH_ENV', 'ZDOTDIR', 'PROMPT_COMMAND',
  'NODE_OPTIONS', 'NODE_PATH', 'PYTHONPATH', 'PYTHONSTARTUP', 'PYTHONHOME', 'PERL5OPT', 'PERL5LIB', 'RUBYOPT', 'RUBYLIB',
  'CLAUDE_CONFIG_DIR', 'EDITOR', 'VISUAL', 'PAGER',
]);
const ENV_REFUSED_PREFIX = ['LD_', 'DYLD_', 'XDG_', 'GIT_', 'SSH_', 'CODEX_', 'CLAUDE_CODE_', 'AIO_', 'AGENTS_IO_', 'BASH_FUNC_'];
/** The `CLAUDE_CODE_*` variables that choose where a model runs (a provider, its sign-in, output size): a resolver may set these. */
const ENV_ALLOWED_PROVIDER = new Set([
  'CLAUDE_CODE_USE_BEDROCK', 'CLAUDE_CODE_USE_VERTEX', 'CLAUDE_CODE_USE_FOUNDRY', 'CLAUDE_CODE_SKIP_BEDROCK_AUTH', 'CLAUDE_CODE_SKIP_VERTEX_AUTH',
  'CLAUDE_CODE_SKIP_FOUNDRY_AUTH', 'CLAUDE_CODE_MAX_OUTPUT_TOKENS', 'CLAUDE_CODE_SUBAGENT_MODEL', 'CLAUDE_CODE_API_KEY_HELPER_TTL_MS',
]);

/**
 * Variables a resolver may only unset, never set (PL-8): a harness's own sign-in, which a catalog
 * removes so that it is never sent to the catalog's endpoint. Taking one away can only narrow what the
 * harness reaches.
 */
const ENV_UNSET_ONLY = new Set(['CLAUDE_CODE_OAUTH_TOKEN', 'CODEX_API_KEY', 'CODEX_ACCESS_TOKEN']);

/** Whether a resolver may set or unset variable `key` (PL-8). */
export function modelEnvKeyAllowed(key: string): boolean {
  const k = key.toUpperCase();
  if (ENV_REFUSED_EXACT.has(k)) return false;
  if (ENV_ALLOWED_PROVIDER.has(k)) return true;
  return !ENV_REFUSED_PREFIX.some((p) => k.startsWith(p));
}

/** A resolution's `env` and `unset` through `modelEnvKeyAllowed`: the first refused variable, named (never its value). */
export function checkModelEnv(r: Pick<ResolvedModel, 'env' | 'unset'>, source = 'catalog'): ModelSourceResult<true> {
  for (const [field, keys] of [['env', Object.keys(r.env ?? {})], ['unset', r.unset ?? []]] as const)
    for (const k of keys)
      if (!modelEnvKeyAllowed(k) && !(field === 'unset' && ENV_UNSET_ONLY.has(k.toUpperCase())))
        return { ok: false, error: { code: 'model_source_invalid', message: `the model resolver asked to ${field === 'env' ? 'set' : 'unset'} ${k}, which a resolver may not change; a resolver may only choose a model`, detail: { source, field: `${field}.${k}` } } };
  return { ok: true, value: true };
}

/** The process part of a resolution (what needs a new harness process when it changes): env, unset, launch arguments. */
export interface ModelProcessSettings {
  env: Record<string, string>;
  unset: string[];
  launchArgs: string[];
}

/** Whether two resolutions need the same harness process (compared on this machine only; never hashed onto the wire). */
export function sameModelProcess(a: ModelProcessSettings | undefined, b: ModelProcessSettings | undefined): boolean {
  const norm = (p: ModelProcessSettings | undefined) => JSON.stringify([Object.entries(p?.env ?? {}).sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0)), [...(p?.unset ?? [])].sort(), p?.launchArgs ?? []]);
  return norm(a) === norm(b);
}

/** How a harness takes a resolved model's process settings (`HarnessAdapter.modelLaunch`). */
export type ModelLaunch = 'open' | 'own-process';

/**
 * Explicit ACP flavor of a harness instance (`inst.flavor`, or `inst.launch.flavor` when `inst.kind === 'acp'`).
 * Never inferred from the instance's name or command basename: an ACP instance with no configured
 * `flavor` has `undefined` and is never matched by a flavor name.
 */
export function acpInstanceFlavor(inst: { kind: string; flavor?: unknown; launch?: unknown }): string | undefined {
  if (inst.kind !== 'acp') return undefined;
  if (typeof inst.flavor === 'string' && inst.flavor !== '') return inst.flavor;
  const f = (inst.launch as { flavor?: unknown } | undefined)?.flavor;
  return typeof f === 'string' && f !== '' ? f : undefined;
}

/**
 * Whether a catalog harness name (`CatalogEntry.harness`, `ResolvedModel.harness`, or `place.check`'s
 * `kind`) matches a driven instance: exact kind match, OR an ACP instance with that explicit flavor.
 */
export function harnessMatchesInstance(harness: string, inst: { kind: string; flavor?: unknown; launch?: unknown }): boolean {
  if (inst.kind === harness) return true;
  const flavor = acpInstanceFlavor(inst);
  return flavor !== undefined && flavor === harness;
}

/**
 * Format the driven kinds (and explicit ACP flavors, when any are present) for refusal messages and details.
 */
export function formatDrivenHarnesses(
  instances: readonly { kind: string; flavor?: unknown; launch?: unknown }[],
  empty = 'none',
): { kinds: string[]; flavors: string[]; summary: string } {
  const kinds = [...new Set(instances.map((i) => i.kind))];
  const flavors = [...new Set(instances.map((i) => acpInstanceFlavor(i)).filter((f): f is string => f !== undefined))];
  const summary =
    kinds.length === 0
      ? empty
      : flavors.length > 0
        ? `${kinds.join(', ')} (flavors: ${flavors.join(', ')})`
        : kinds.join(', ');
  return { kinds, flavors, summary };
}
