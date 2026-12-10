import { secretLooking } from './model-source.js';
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
 * executor resolves it again from its own files at the launch; nothing of it is sent).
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
  /** The config home (`~` for the machine's home). */
  home: string;
  /** The settings file its values come from (the home's own, or another one). */
  file?: string;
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
  /** The file's contents, every secret value replaced by `set`. */
  contents?: unknown;
  /** The values it sets, by `in`: settings keys dotted, variables by name (secrets `set`): a layer of their own in Advanced. */
  values?: { settings?: Record<string, unknown>; env?: Record<string, unknown> };
  /** When the file last changed (epoch ms). */
  mtime?: number;
  models?: ProviderModels;
  account?: ProviderAccount;
  /** Why it cannot be started (a file that does not read). */
  broken?: string;
}

/** `providers.list`'s answer (one machine). */
export interface ProvidersAnswer {
  machine?: string;
  providers: MachineProvider[];
  at: number;
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** A key whose value is a credential (`ANTHROPIC_AUTH_TOKEN`, `api_key`, `headers`), or whose value looks like one. */
function secretAt(key: string, value: string): boolean {
  if (value === '') return false;
  return secretLooking(value, key) || /(^|[_.-])(key|token)$/i.test(key);
}

/**
 * `v` with every secret value replaced by `SECRET_SHOWN`: a string under a credential's name (or one
 * under `headers`), or one that looks like a key, a token or a URL with a password. Arrays and objects
 * walked; nothing else changed.
 */
export function redactConfig(v: unknown, key = '', depth = 0, underHeaders = false): unknown {
  if (depth > 24) return SECRET_SHOWN;
  if (typeof v === 'string') {
    if (underHeaders || secretAt(key, v)) return SECRET_SHOWN;
    return v.replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^/\s:@]+:[^/\s@]+@/gi, `$1${SECRET_SHOWN}@`);
  }
  if (Array.isArray(v)) return v.map((x) => redactConfig(x, key, depth + 1, underHeaders));
  if (isObject(v)) {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v)) out[k] = redactConfig(x, k, depth + 1, underHeaders || /^(http_)?headers$/i.test(k));
    return out;
  }
  return v;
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
  const red = redactConfig(doc);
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
 * A setting's category, from its key alone (the schemas publish none): a settings key by its
 * first segment when the schema has several under it (`permissions`, `sandbox`, `hooks`), a variable
 * by its family (`ANTHROPIC_*` model and endpoint, `OTEL_*` telemetry, cloud providers, proxy and
 * network, `MCP_*`), the rest `general`. Shown as group headings; never decides what applies.
 */
export function settingCategory(s: Pick<HarnessSetting, 'key' | 'in'>, siblings?: ReadonlyMap<string, number>): string {
  const k = s.key;
  if (s.in === 'env') {
    if (/^(ANTHROPIC_(BASE_URL|AUTH_TOKEN|API_KEY|MODEL|DEFAULT_|SMALL_FAST|CUSTOM_)|CLAUDE_CODE_SUBAGENT_MODEL|OPENAI_|CODEX_|MAX_THINKING|CLAUDE_CODE_MAX_OUTPUT|CLAUDE_CODE_EFFORT)/.test(k)) return 'model';
    if (/^(OTEL_|CLAUDE_CODE_ENABLE_TELEMETRY|DISABLE_TELEMETRY|DISABLE_ERROR_REPORTING)/.test(k)) return 'telemetry';
    if (/(BEDROCK|VERTEX|FOUNDRY|AWS_|GOOGLE_|CLOUD_ML|ANTHROPIC_FOUNDRY)/.test(k)) return 'cloud';
    if (/(PROXY|_CA_|CERT|NODE_EXTRA|MTLS|CLIENT_KEY)/.test(k)) return 'network';
    if (/^(MCP_|ENABLE_TOOL_SEARCH|MAX_MCP)/.test(k)) return 'mcp';
    if (/^(BASH_|CLAUDE_BASH|CLAUDE_CODE_SHELL|SHELL)/.test(k)) return 'shell';
    if (/^(CLAUDE_CONFIG_DIR|CLAUDE_CODE_(TMPDIR|DATA|CONFIG))/.test(k)) return 'files';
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
