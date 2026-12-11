import { secretLooking } from './model-source.js';
import { parseModelContextWindow } from './events.js';
import type { HarnessSetting, HarnessSettingsSchema, SettingsDefaults } from './harness-settings.js';

/*
 * A machine's providers (feature `providers`, decision 84): each way a harness is started on that
 * machine to reach models, found and reported by the machine itself. A provider is a config home AND
 * the settings that go with it: Claude Code's config dir and a settings file (the home's own
 * `settings.json`, or another file given with `--settings`); Codex's `CODEX_HOME` with its config's
 * default, one of its `model_providers` or one of its `profiles`; agy's settings file. For each: the
 * file's path and its contents with every secret value replaced by `set` (never sent), the base URL,
 * whether it reaches models through a gateway or an API key or the official subscription, the default
 * model and effort the file sets, the models the endpoint lists (asked on the machine, with that
 * config's own key, through the machine's proxy settings, as the harness asks), and for a
 * subscription its plan and usage as the harness reads them.
 *
 * What a session started with a provider runs is exactly that home and file (`RunSpec.provider`, the
 * executor resolves it again from its own files at the launch; nothing of it is sent). One provider of
 * each kind is marked `default`: the one a session of that kind starts with there when it names none.
 *
 * Files that are not providers yet but could be added by path (`providers.add`) are the machine's
 * candidates (feature `providers.candidates`): each described as it would be as a provider.
 *
 * Pure helpers shared by the executor (which finds and reads them) and the host (which ranks the
 * settings by how often the owner sets them, feature `settings.usage`).
 */

/** What a value replaced because it is a credential reads as. */
export const SECRET_SHOWN = 'set';

/** How a provider reaches models. */
export type ProviderAccess = 'subscription' | 'gateway' | 'api-key' | 'cloud' | 'none';

/** One usage window of a subscription, as the harness reads it (`usedPercent` 0 to 100). */
export interface ProviderUsageWindow {
  /** `five_hour`, `seven_day`, `seven_day_opus`, `primary`, `secondary`, … as the source names it. */
  id: string;
  usedPercent: number;
  /** When it resets (epoch ms). */
  resetsAt?: number;
  /** The window's length in minutes, when said. */
  windowMins?: number;
}

/** A subscription's plan and usage (`account`). */
export interface ProviderAccount {
  state: 'ok' | 'failed' | 'expired' | 'none';
  /** `max`, `pro`, `team`, `plus`, … as the sign-in says it. */
  plan?: string;
  /** A finer tier the sign-in says (`default_claude_max_20x`). */
  tier?: string;
  usage?: ProviderUsageWindow[];
  /** Credits or extra usage, said as the source says it (a balance), when it says one. */
  credits?: string;
  message?: string;
  at?: number;
}

/** A model a provider's endpoint (or subscription) lists. */
export interface ProviderModel {
  id: string;
  name?: string;
  /** What the harness's own menu says of it (Claude Code's `/model`). */
  description?: string;
  /** The model an alias resolves to there, when the menu says (`opus` → `claude-opus-…`). */
  resolved?: string;
  /**
   * The most input tokens and answer tokens the endpoint says (`max_input_tokens`, `max_tokens`, or a
   * gateway's `context_length`, `max_output_tokens`, …), as it says them: a gateway may give a
   * compatibility default for a model it has no entry for (AsterGate: 200k), so these alone never
   * decide a window.
   */
  maxInputTokens?: number;
  maxOutputTokens?: number;
  /**
   * The window the endpoint declares for it: `maxInputTokens` when the endpoint says it is the
   * model's own (the harness's official endpoint; an entry whose `token_limits_source` is
   * `documented` or `operator`), never a default. What the launch, the context meter and a client's
   * check of a `[1m]` marker go by.
   */
  contextWindow?: number;
}

/** The models a provider lists, as asked on the machine. */
export interface ProviderModels {
  state: 'ok' | 'failed' | 'none';
  ids?: ProviderModel[];
  /** How they were asked: `GET <base>/v1/models`, `codex app-server model/list`, the harness's own aliases, … */
  via?: string;
  message?: string;
  at?: number;
}

/** One provider of one machine. */
export interface MachineProvider {
  /** Stable on that machine: `claude-code:~/.config/claude`, `claude-code:~/.config/claude/setting.json`, `codex:~/.codex#gateway`. */
  id: string;
  /** The harness kind (`claude-code`, `codex`, `agy`). */
  kind: string;
  /** The config home (`~` for the machine's home). The owner's alone (`providerForOthers`). */
  home: string;
  /** The settings file its values come from (the home's own, or another one), as the harness is given it. */
  file?: string;
  /** The real file when `file` is a link (a home whose `settings.json` links to another file beside it). */
  fileTarget?: string;
  /** Files read besides it (Claude Code's home `settings.json` under another `--settings` file). */
  also?: string[];
  /** Codex: the profile or the model provider of its config it selects. */
  profile?: string;
  modelProvider?: string;
  /** Where it was found: `home` (the harness's own), `env` (the executor's variable), `instance`, `launcher` (another launcher's config passes it), `found` (a settings file in a home), `added` (by the owner). */
  via: string[];
  /** What starts it here: an agents-io instance (`instance:<name>`), another launcher's harness (`<launcher>:<harness>`), … */
  usedBy?: string[];
  access: ProviderAccess;
  /** `anthropic`, `openai`, `google`. */
  api?: string;
  baseUrl?: string;
  /** The harness's own endpoint (no base URL set). */
  official?: boolean;
  /** The setting that holds the key, by name (never its value): `env.ANTHROPIC_AUTH_TOKEN`, `OPENAI_API_KEY`, `oauth`. */
  keyFrom?: string;
  /** The default model and effort the file sets. */
  model?: string;
  effort?: string;
  /** The file's contents, every value not plainly harmless replaced by `set` (`redactConfig`). The owner's alone. */
  contents?: unknown;
  /** The values it sets, by `in`: settings keys dotted, variables by name (as `contents` shows them): a layer of their own in Advanced. */
  values?: { settings?: Record<string, unknown>; env?: Record<string, unknown> };
  /** When the file last changed (epoch ms). */
  mtime?: number;
  models?: ProviderModels;
  account?: ProviderAccount;
  /** Why it cannot be started (a file that does not read). */
  broken?: string;
  /**
   * The provider a session of this kind starts with on this machine when it names none (at most one per
   * kind): the launch of the machine's first instance of the kind (its config home and settings file),
   * else the home the executor's own `CLAUDE_CONFIG_DIR` / `CODEX_HOME` names, else the harness's own
   * home (`~/.claude`, `~/.codex` with its config's default model provider, agy's).
   */
  default?: true;
}

/** `providers.list`'s answer (one machine). */
export interface ProvidersAnswer {
  machine?: string;
  providers: MachineProvider[];
  at: number;
}

/**
 * A file or a home on a machine that is not one of its providers yet but could be added by path
 * (`providers.add`), described as it would be as a provider (feature `providers.candidates`). Found
 * from the machine's files alone: other config homes, settings-shaped JSON files, the shell's aliases
 * and functions and the scripts that start a harness with another file or home. Nothing in it is a key.
 */
export interface ProviderCandidate {
  /** What `providers.add` takes: the file or the home, `~/…` under the machine's home. */
  path: string;
  /** The harness kind it is a provider of, as `MachineProvider.kind`. */
  kind: string;
  shape: 'settings-file' | 'config-home';
  /** The id it would have once added. */
  id: string;
  /**
   * Where it was seen: `dir:~/.config/foo` (a folder's listing), `alias:<name>@~/.zshrc`,
   * `function:<name>@~/.zshrc`, `script:~/.local/bin/<name>`, `launcher:<launcher>:<harness>`.
   */
  from: string[];
  access: ProviderAccess;
  baseUrl?: string;
  official?: boolean;
  model?: string;
  /** The setting that holds the key, by name (never its value). */
  keyFrom?: string;
  /** Codex: the model provider (and profile) its config selects. */
  modelProvider?: string;
  profile?: string;
  /** Why it would not read (where, never what). */
  broken?: string;
}

/** `providers.candidates`' answer (one machine). */
export interface ProviderCandidatesAnswer {
  machine?: string;
  candidates: ProviderCandidate[];
  at: number;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * Keys whose values run a program, carry headers or pass arguments (Claude Code's `apiKeyHelper`,
 * `hooks`, `statusLine`; a server's `command`, `args`, `headers`; Codex's `notify`): every value under
 * them is `set`, whatever it looks like. `env` is one of them below the top (an MCP server's own
 * variables); the top-level `env` block is a harness's variables, each shown by its own rule.
 */
const NEVER_SHOWN = /^(apiKeyHelper|awsAuthRefresh|awsCredentialExport|otelHeadersHelper|gcpAuthRefresh|hooks|statusLine|subagentStatusLine|fileSuggestion|command|args|headers|http_headers|env_http_headers|notify|bearer_token|auth|credentials?)$/i;
/** A value shaped as a boolean or a number (a variable's `1`, `false`, `120000`). */
const LITERAL = /^(true|false|-?\d{1,9}(\.\d{1,6})?)$/i;
/** A model's name: letters, digits and `._:/@[]+-`, short. */
const MODEL_NAME = /^[A-Za-z0-9][\w.:/@[\]+-]{0,127}$/;
/** A key that holds a model's name (`model`, `ANTHROPIC_DEFAULT_OPUS_MODEL`, `availableModels`), never a file or a prompt. */
const MODEL_KEY = /model/i;
const NOT_MODEL_KEY = /(file|path|instructions|prompt|key|token|secret|url)/i;
/** A key that holds an address (`ANTHROPIC_BASE_URL`, `base_url`, `HTTPS_PROXY`, an MCP server's `url`, a file's `$schema`). */
const URL_KEY = /(url|uri|endpoint|proxy|host|origin|server|address|^\$schema$)/i;

/** A URL shown as it is: http(s) or ws(s), no user or password, no query or fragment, no part of its path that looks like a key. */
function plainUrl(v: string): boolean {
  let u: URL;
  try {
    u = new URL(v);
  } catch {
    return false;
  }
  if (!/^(https?|wss?):$/.test(u.protocol) || u.username || u.password || u.search || u.hash || /[?#@]/.test(v)) return false;
  return !u.pathname.split('/').some((seg) => seg !== '' && secretLooking(decodeURIComponent(seg)));
}

/** A schema's settings by key, settings and variables apart. */
function schemaIndex(schema?: Pick<HarnessSettingsSchema, 'settings'>): { settings: Map<string, HarnessSetting>; env: Map<string, HarnessSetting> } {
  const settings = new Map<string, HarnessSetting>();
  const env = new Map<string, HarnessSetting>();
  for (const s of schema?.settings ?? []) (s.in === 'env' ? env : settings).set(s.key, s);
  return { settings, env };
}

/**
 * Whether one string of a settings document is shown as it is (an allow-list: everything else is
 * `set`). `path` is its keys from the top, array indices left out. Shown: a value the schema types as
 * an enum and lists, a boolean or a number, a model's name under a model's key, an address under an
 * address's key; never one under a key of `NEVER_SHOWN`, one the schema marks `secret`, or one that
 * looks like a key.
 */
function shownString(v: string, path: readonly string[], idx: ReturnType<typeof schemaIndex>): boolean {
  if (v === '') return true;
  if (path.some((k, i) => NEVER_SHOWN.test(k) || (i > 0 && k === 'env'))) return false;
  const last = path[path.length - 1] ?? '';
  if (secretLooking(v, path.join('.'))) return false;
  // The setting the schema has for it: a variable of the top-level `env` block by its name, else the dotted
  // path, or its end (a nested table that takes the harness's own keys again, Codex's `profiles.<name>.…`).
  let s: HarnessSetting | undefined;
  if (path.length === 2 && path[0] === 'env') s = idx.env.get(last);
  else for (let i = 0; i < path.length && !s; i++) s = idx.settings.get(path.slice(i).join('.'));
  if (s?.secret) return false;
  if (s?.type === 'enum' && s.enum?.includes(v)) return true;
  if (LITERAL.test(v)) return true;
  if (MODEL_KEY.test(last) && !NOT_MODEL_KEY.test(last) && MODEL_NAME.test(v)) return true;
  if (URL_KEY.test(last) && plainUrl(v)) return true;
  return false;
}

/**
 * `doc` as a provider's report shows it: every value the harness's schema does not type as plainly
 * not a secret replaced by `SECRET_SHOWN` (an allow-list, `shownString`): booleans, numbers and
 * null kept; strings shown only as `shownString` says; every value under a key that runs a program
 * or carries headers `set`. Arrays and objects walked, their keys kept.
 */
export function redactConfig(doc: unknown, schema?: Pick<HarnessSettingsSchema, 'settings'>): unknown {
  const idx = schemaIndex(schema);
  const walk = (v: unknown, path: string[], depth: number): unknown => {
    if (depth > 24) return SECRET_SHOWN;
    if (typeof v === 'string') return shownString(v, path, idx) ? v : SECRET_SHOWN;
    if (Array.isArray(v)) return v.map((x) => walk(x, path, depth + 1));
    if (isObject(v)) {
      const out: Record<string, unknown> = {};
      for (const [k, x] of Object.entries(v)) out[k] = walk(x, [...path, k], depth + 1);
      return out;
    }
    if (typeof v === 'boolean' || typeof v === 'number' || v === null) return path.some((k, i) => NEVER_SHOWN.test(k) || (i > 0 && k === 'env')) ? SECRET_SHOWN : v;
    return SECRET_SHOWN;
  };
  return walk(doc, [], 0);
}

/**
 * What of a provider anyone but the owner reads (`models` and `providers` answered for another: a
 * client key, a module's request on another's behalf, a peer): how it reaches models, its models and
 * its defaults; never its file's contents or values, its config home, what starts it, or a
 * subscription's plan and usage.
 */
export function providerForOthers(p: MachineProvider): Omit<MachineProvider, 'contents' | 'values' | 'home' | 'usedBy' | 'account'> {
  const { contents: _c, values: _v, home: _h, usedBy: _u, account: _a, ...rest } = p;
  return rest;
}

/**
 * The keys a settings document sets, as a harness's schema names them (`settings:<dotted>`,
 * `env:<NAME>`): each leaf's path cut at the longest key the schema lists (a map such as
 * `hooks.PreToolUse` or `model_providers` stays one key), else its first segment; a Claude Code
 * `env` block's variables by name.
 */
export function keysOf(doc: unknown, schema?: Pick<HarnessSettingsSchema, 'settings'>): string[] {
  const known = new Set((schema?.settings ?? []).filter((s) => s.in === 'settings').map((s) => s.key));
  const out = new Set<string>();
  if (!isObject(doc)) return [];
  const walk = (path: string[], v: unknown, depth: number) => {
    const key = path.join('.');
    if (path.length > 0 && known.has(key) && !(isObject(v) && [...known].some((k) => k.startsWith(`${key}.`)))) {
      out.add(`settings:${key}`);
      return;
    }
    if (isObject(v) && depth < 6 && Object.keys(v).length) {
      for (const [k, x] of Object.entries(v)) walk([...path, k], x, depth + 1);
      return;
    }
    // Not in the schema: the longest listed prefix, else its first segment.
    for (let i = path.length - 1; i >= 1; i--) {
      const p = path.slice(0, i).join('.');
      if (known.has(p)) {
        out.add(`settings:${p}`);
        return;
      }
    }
    if (path.length) out.add(`settings:${path[0]}`);
  };
  for (const [k, v] of Object.entries(doc)) {
    if (k === '$schema') continue;
    if (k === 'env' && isObject(v) && !known.has('env')) {
      for (const name of Object.keys(v)) out.add(`env:${name}`);
      continue;
    }
    walk([k], v, 0);
  }
  return [...out].sort();
}

/** The values a document sets, flat (`settings` by the keys `keysOf` gives, `env` by name), secrets `set`. */
export function valuesOf(doc: unknown, schema?: Pick<HarnessSettingsSchema, 'settings'>): { settings?: Record<string, unknown>; env?: Record<string, unknown> } {
  const red = redactConfig(doc, schema);
  if (!isObject(red)) return {};
  const settings: Record<string, unknown> = {};
  const env: Record<string, unknown> = {};
  for (const k of keysOf(doc, schema)) {
    const [part, key] = [k.slice(0, k.indexOf(':')), k.slice(k.indexOf(':') + 1)];
    if (part === 'env') {
      const v = (red.env as Record<string, unknown>)[key];
      if (v !== undefined) env[key] = v;
      continue;
    }
    let at: unknown = red;
    for (const seg of key.split('.')) at = isObject(at) ? at[seg] : undefined;
    if (at !== undefined) settings[key] = at;
  }
  return { ...(Object.keys(settings).length ? { settings } : {}), ...(Object.keys(env).length ? { env } : {}) };
}

/**
 * A setting's category, from its key alone, for one whose module names none (`HarnessSetting.category`:
 * a harness's own variables are its module's to group): a settings key by its first segment when the
 * schema has several under it (`permissions`, `sandbox`, `hooks`), a variable by its family
 * (`ANTHROPIC_*` model and endpoint, `OTEL_*` telemetry, cloud providers, proxy and network, `MCP_*`),
 * the rest `general`. Shown as group headings; never decides what applies.
 */
export function settingCategory(s: Pick<HarnessSetting, 'key' | 'in'>, siblings?: ReadonlyMap<string, number>): string {
  const k = s.key;
  if (s.in === 'env') {
    if (/^(ANTHROPIC_(BASE_URL|AUTH_TOKEN|API_KEY|MODEL|DEFAULT_|SMALL_FAST|CUSTOM_)|OPENAI_|MAX_THINKING)/.test(k)) return 'model';
    if (/^(OTEL_|DISABLE_TELEMETRY|DISABLE_ERROR_REPORTING)/.test(k)) return 'telemetry';
    if (/(BEDROCK|VERTEX|FOUNDRY|AWS_|GOOGLE_|CLOUD_ML|ANTHROPIC_FOUNDRY)/.test(k)) return 'cloud';
    if (/(PROXY|_CA_|CERT|NODE_EXTRA|MTLS|CLIENT_KEY)/.test(k)) return 'network';
    if (/^(MCP_|ENABLE_TOOL_SEARCH|MAX_MCP)/.test(k)) return 'mcp';
    if (/^(BASH_|SHELL)/.test(k)) return 'shell';
    return 'env';
  }
  const top = k.split('.')[0]!;
  if (k.includes('.') && (siblings?.get(top) ?? 2) >= 2) return top;
  if (/^(model|availableModels|model_|modelSettings|effort|reasoning|model_reasoning|advisorModel|alwaysThinking|outputStyle|model_provider)/.test(k)) return 'model';
  if (/^(permissions|approval|sandbox|allow|deny|disable(Bypass|Auto)|defaultMode|skipDangerous)/.test(k)) return 'permissions';
  if (/^(hooks|statusLine|subagentStatusLine|notify)/.test(k)) return 'hooks';
  if (/^(mcp|enabledMcp|allowedMcp|deniedMcp|enableAllProject)/i.test(k)) return 'mcp';
  if (/^(theme|tui|spinner|prefersReduced|terminal|editor|vim|autoScroll|fileSuggestion|voice)/i.test(k)) return 'interface';
  if (/^(enabledPlugins|extraKnownMarketplaces|plugins?|blockedMarketplaces|skills)/i.test(k)) return 'plugins';
  return 'general';
}

/** The number of schema keys under each first segment, for `settingCategory`. */
export function categorySiblings(list: readonly Pick<HarnessSetting, 'key' | 'in'>[]): Map<string, number> {
  const m = new Map<string, number>();
  for (const s of list) if (s.in === 'settings' && s.key.includes('.')) m.set(s.key.split('.')[0]!, (m.get(s.key.split('.')[0]!) ?? 0) + 1);
  return m;
}

/** How often the owner sets one key (feature `settings.usage`): counted where agents-io sees it. */
export interface SettingUse {
  /** Machines whose provider files set it. */
  machines: number;
  /** Config homes (providers) whose files set it. */
  homes: number;
  /** Saved defaults that set it (all machines, a machine, a provider). */
  defaults: number;
  /** Sessions whose own run sets it. */
  sessions: number;
  /** The newest file that sets it (epoch ms). */
  lastAt?: number;
}

/** `settings.usage`'s answer: by `settings:<key>` / `env:<NAME>` / `effort`, and the machines counted. */
export interface SettingsUsageAnswer {
  kind: string;
  keys: Record<string, SettingUse>;
  machines: string[];
  at: number;
}

const DAY = 86_400_000;

/**
 * One key's weight from how the owner uses it: each machine and home that sets it, each saved
 * default (a deliberate choice), each session (a lighter one); a file changed lately counts more.
 */
export function useScore(u: SettingUse | undefined, now = Date.now()): number {
  if (!u) return 0;
  const recent = u.lastAt === undefined ? 1 : now - u.lastAt < 7 * DAY ? 1.5 : now - u.lastAt < 60 * DAY ? 1.2 : 1;
  return (u.machines * 3 + u.homes * 2 + u.defaults * 3 + Math.min(u.sessions, 20) * 0.5) * recent;
}

/** Adds the uses of one more source (another deployment's `settings.usage`) into `into`. */
export function addUses(into: Record<string, SettingUse>, more: Readonly<Record<string, SettingUse>>): Record<string, SettingUse> {
  for (const [k, u] of Object.entries(more)) {
    const a = (into[k] ??= { machines: 0, homes: 0, defaults: 0, sessions: 0 });
    a.machines += u.machines;
    a.homes += u.homes;
    a.defaults += u.defaults;
    a.sessions += u.sessions;
    if (u.lastAt !== undefined && (a.lastAt === undefined || u.lastAt > a.lastAt)) a.lastAt = u.lastAt;
  }
  return into;
}

/** The keys saved defaults set for one kind, each once per layer that sets it. */
export function defaultsKeys(d: SettingsDefaults | undefined, kind: string): string[] {
  const out: string[] = [];
  const layer = (l: { settings?: Record<string, unknown>; env?: Record<string, unknown>; effort?: string } | undefined) => {
    if (!l) return;
    for (const k of Object.keys(l.settings ?? {})) out.push(`settings:${k}`);
    for (const k of Object.keys(l.env ?? {})) out.push(`env:${k}`);
    if (l.effort !== undefined) out.push('effort');
  };
  layer(d?.all?.[kind]);
  for (const m of Object.values(d?.machines ?? {})) {
    layer(m.kinds?.[kind]);
    for (const p of Object.values(m.providers ?? {})) layer(p[kind]);
  }
  return out;
}

// ---- a model's window as its provider says it --------------------------------------------------------

/** A model id without its bracketed window marker (`seed-m15[1m]` → `seed-m15`). */
export function withoutWindowMarker(model: string): string {
  return model.replace(/\s*\[\s*\d+(?:\.\d+)?\s*[km]\s*\]\s*/gi, '').trim();
}

/**
 * The entry of a provider's listing a model id names: the same id (its window marker left out), else
 * one whose last `/` part is the same (a gateway's namespace, `anthropic-compat/<id>`, either way);
 * the window of several such is the smallest. Undefined when the listing does not name it.
 */
export function providerModelOf(models: Pick<ProviderModels, 'ids'> | undefined, model: string | undefined): ProviderModel | undefined {
  if (!model || !models?.ids?.length) return undefined;
  const base = withoutWindowMarker(model);
  if (!base) return undefined;
  const lower = base.toLowerCase();
  const exact = models.ids.find((m) => m.id === base) ?? models.ids.find((m) => withoutWindowMarker(m.id).toLowerCase() === lower);
  if (exact) return exact;
  const tail = (id: string) => withoutWindowMarker(id).toLowerCase().split('/').pop() ?? '';
  const t = tail(base);
  const same = models.ids.filter((m) => tail(m.id) === t);
  if (!same.length) return undefined;
  const windows = same.map((m) => m.contextWindow).filter((w): w is number => w !== undefined);
  const outs = same.map((m) => m.maxOutputTokens).filter((w): w is number => w !== undefined);
  return { ...same[0]!, ...(windows.length ? { contextWindow: Math.min(...windows) } : {}), ...(outs.length ? { maxOutputTokens: Math.min(...outs) } : {}) };
}

/** The context window a provider's endpoint says for a model id; undefined when it says none. */
export function providerWindowOf(models: Pick<ProviderModels, 'ids'> | undefined, model: string | undefined): number | undefined {
  return providerModelOf(models, model)?.contextWindow;
}

/**
 * A model id whose window marker says more than its provider takes (`seed-m15[1m]` on an endpoint
 * that takes 200k): the harness believes the marker and compacts too late, so the endpoint refuses
 * first. `fixed` is the id without the marker. Undefined when there is no marker, the provider says
 * no window, or the marker is within it.
 */
export function windowMarkerTooBig(models: Pick<ProviderModels, 'ids'> | undefined, model: string | undefined): { marker: number; window: number; fixed: string } | undefined {
  const marker = parseModelContextWindow(model);
  if (marker === undefined) return undefined;
  const window = providerWindowOf(models, model);
  if (window === undefined || marker <= window) return undefined;
  return { marker, window, fixed: withoutWindowMarker(model!) };
}

/**
 * The window a session's provider lists for its model: the provider its run names, else the one its
 * instance starts with (`usedBy`), else its kind's default on that machine. Undefined when unknown.
 */
export function sessionProviderWindow(providers: readonly MachineProvider[] | undefined, s: { kind: string; model: string | undefined; provider?: string; instance?: string }): number | undefined {
  if (!providers?.length || !s.model) return undefined;
  const kind = s.kind === 'acp' ? 'agy' : s.kind;
  const ofKind = providers.filter((p) => p.kind === kind);
  const p =
    (s.provider !== undefined ? ofKind.find((x) => x.id === s.provider) : undefined) ??
    (s.instance !== undefined ? ofKind.find((x) => x.usedBy?.includes(`instance:${s.instance}`)) : undefined) ??
    ofKind.find((x) => x.default);
  return providerWindowOf(p?.models, s.model);
}

/** Claude Code's own aliases (its `--model` takes them; a gateway maps them with `ANTHROPIC_DEFAULT_<ALIAS>_MODEL`). */
const CLAUDE_ALIAS = /^(opus|sonnet|haiku|fable|best|default|opusplan)$/i;

/**
 * Whether Claude Code knows a model's window by itself: one of its own aliases, or a `claude-…` id
 * (its catalog, a cloud's `anthropic.claude-…`). Any other id (a gateway's model) it takes at a
 * default window (1M since 2.1.323) unless told (`CLAUDE_CODE_MAX_CONTEXT_TOKENS`, which it reads
 * only for such ids).
 */
export function claudeCodeKnowsModel(model: string): boolean {
  const base = withoutWindowMarker(model).toLowerCase();
  if (!base || CLAUDE_ALIAS.test(base)) return true;
  // A namespaced id (`anthropic-compat/claude-…`) is a gateway's own name: Claude Code does not read it as its model.
  return /^(claude-|(?:[a-z]{2,4}\.)?anthropic\.claude-)/.test(base);
}

/** The variable that tells Claude Code the window of a model it does not know. */
export const CLAUDE_WINDOW_ENV = 'CLAUDE_CODE_MAX_CONTEXT_TOKENS';
