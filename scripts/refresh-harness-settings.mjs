#!/usr/bin/env node
// Refreshes each harness module's settings schema from what its upstream publishes (feature `harness.settings`):
//
//   node scripts/refresh-harness-settings.mjs [--from DIR]
//
// - Claude Code: the published JSON schema of settings.json (SchemaStore's claude-code-settings.json) and the
//   environment variables its documentation lists (code.claude.com/docs/en/env-vars, one table row per variable);
// - Codex: the JSON schema of config.toml in its repository (codex-rs/core/config.schema.json).
//
// Antigravity (agy) has a settings file but publishes no schema of it, so its module offers none: a session still
// sets any of its keys by name.
//
// Each schema is flattened to the keys a person sets (`HarnessSetting`: a dotted key of the file, or an environment
// variable, with its type, choices, description and the harness's own default as the schema says it) and written to
// harness/<kind>/src/settings-schema.gen.ts, which the module offers (`HarnessModule.settings`). Nothing per key is
// written by hand here but which few come first (`COMMON`: what a person changes most, shown on top). `--from DIR`
// reads the upstream files from DIR (named as they are fetched) instead of the network.
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const from = process.argv.includes('--from') ? process.argv[process.argv.indexOf('--from') + 1] : undefined;

const SOURCES = {
  claudeSettings: { url: 'https://json.schemastore.org/claude-code-settings.json', file: 'cc-settings.json' },
  claudeEnv: { url: 'https://code.claude.com/docs/en/env-vars.md', file: 'env-vars.md' },
  codexConfig: { url: 'https://raw.githubusercontent.com/openai/codex/main/codex-rs/core/config.schema.json', file: 'codex-config.json' },
};

/** What comes first in each harness's list, in this order (`env:` for a variable). Everything else follows by name. */
const COMMON = {
  'claude-code': ['permissions.defaultMode', 'env:CLAUDE_CODE_SUBAGENT_MODEL', 'env:ANTHROPIC_DEFAULT_OPUS_MODEL', 'env:ANTHROPIC_DEFAULT_SONNET_MODEL', 'env:ANTHROPIC_DEFAULT_HAIKU_MODEL', 'env:CLAUDE_CONFIG_DIR', 'env:ANTHROPIC_BASE_URL', 'model', 'hooks.PreToolUse', 'permissions.allow'],
  codex: ['approval_policy', 'sandbox_mode', 'model_provider', 'sandbox_workspace_write.network_access', 'web_search', 'model_verbosity'],
};

/** Keys that are not a person's setting: the schema's own pointer, and Claude Code's `env` (its variables are listed one by one). */
const SKIP = { 'claude-code': new Set(['$schema', 'env']), codex: new Set(['$schema']) };

/** A variable whose value is a credential: set only by reference to the secret store. */
const SECRET_ENV = /(^|_)(API_KEY|KEY|TOKEN|SECRET|PASSWORD|PASSPHRASE)$|BEARER_TOKEN|SECRET_ACCESS|SESSION_TOKEN/;
/** A setting whose value is a credential. */
const SECRET_KEY = /(^|[._])(api_key|bearer_token|token|secret|password)$/i;

async function fetchText(s) {
  if (from) return readFileSync(join(from, s.file), 'utf8');
  const r = await fetch(s.url, { headers: { 'user-agent': 'agents-io-refresh' } });
  if (!r.ok) throw new Error(`${s.url}: ${r.status}`);
  return r.text();
}

/** A description as one short paragraph: links as their words, at most 400 characters. */
function short(text) {
  if (typeof text !== 'string') return undefined;
  let t = text
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\s*\n+\s*/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!t) return undefined;
  if (t.length > 400) t = `${t.slice(0, 397).replace(/\s+\S*$/, '')}…`;
  return t;
}

/** Follows `$ref`, and an `allOf` of one `$ref` (schemars' way of putting a description on a reference), keeping the outer description and default. */
function deref(schema, node, seen = new Set()) {
  let n = node;
  for (let i = 0; i < 16 && n && typeof n === 'object'; i++) {
    const ref = n.$ref ?? (Array.isArray(n.allOf) && n.allOf.length === 1 ? n.allOf[0].$ref : undefined);
    if (typeof ref !== 'string' || !ref.startsWith('#/') || seen.has(ref)) break;
    seen.add(ref);
    const target = ref.slice(2).split('/').reduce((o, k) => (o ? o[k] : undefined), schema);
    if (!target) break;
    const { $ref: _r, allOf: _a, ...outer } = n;
    n = { ...target, ...outer, description: outer.description ?? target.description };
  }
  return n;
}

/** The plain values a node takes, when it is a choice of strings (an enum, or a oneOf/anyOf of enums and consts). */
function choices(schema, n) {
  if (Array.isArray(n.enum) && n.enum.every((v) => typeof v === 'string')) return n.enum;
  const alts = n.oneOf ?? n.anyOf;
  if (!Array.isArray(alts)) return undefined;
  const out = [];
  let other = false;
  for (const a0 of alts) {
    const a = deref(schema, a0);
    if (Array.isArray(a.enum) && a.enum.every((v) => typeof v === 'string')) out.push(...a.enum);
    else if (typeof a.const === 'string') out.push(a.const);
    else if (a.type === 'null') continue;
    // Another shape beside the plain values (Codex's granular approval object): the plain values are still the choices offered.
    else other = true;
  }
  if (other && !out.length) return undefined;
  return out.length ? [...new Set(out)] : undefined;
}

function typeOf(n, enumValues) {
  if (enumValues) return 'enum';
  const t = Array.isArray(n.type) ? n.type.filter((x) => x !== 'null') : [n.type];
  if (t.length === 1 && ['string', 'boolean', 'integer', 'number', 'array', 'object'].includes(t[0])) return t[0];
  return 'json';
}

/** Whether a node is an object of named keys a person sets one by one (not a map of their own names). */
const isRecordOfKeys = (n) => n && n.type !== 'array' && n.properties && Object.keys(n.properties).length > 0 && (n.additionalProperties === undefined || n.additionalProperties === false);

/** Every key of a JSON schema, dotted: objects of named keys are opened, everything else is one key. */
function flatten(schema, kind) {
  const out = [];
  const walk = (props, prefix, depth) => {
    for (const [name, raw] of Object.entries(props)) {
      const key = prefix ? `${prefix}.${name}` : name;
      if (!prefix && SKIP[kind].has(name)) continue;
      const n = deref(schema, raw);
      if (depth < 3 && isRecordOfKeys(n)) {
        walk(n.properties, key, depth + 1);
        continue;
      }
      const values = choices(schema, n);
      const s = { key, in: 'settings', type: typeOf(n, values) };
      if (values) s.enum = values;
      const d = short(n.description ?? raw.description);
      if (d) s.description = d;
      const def = raw.default !== undefined ? raw.default : n.default;
      if (def !== undefined && def !== null && JSON.stringify(def).length <= 200) s.default = def;
      if (n.deprecated === true || /^deprecated\b/i.test(d ?? '')) s.deprecated = true;
      if (SECRET_KEY.test(key)) s.secret = true;
      out.push(s);
    }
  };
  walk(schema.properties ?? {}, '', 0);
  return out;
}

/** The variables of Claude Code's documentation: one table row each, `| \`NAME\` | what it does |`. */
function envFromDocs(md, fromSchema) {
  const out = new Map();
  for (const line of md.split('\n')) {
    const m = /^\|\s*`([A-Z][A-Z0-9_]+)`\s*\|\s*(.*?)\s*\|\s*$/.exec(line);
    if (!m) continue;
    if (!out.has(m[1])) out.set(m[1], short(m[2].replace(/`/g, '')));
  }
  // The settings schema's own `env` keys, for one the page does not list.
  for (const [name, raw] of Object.entries(fromSchema ?? {})) if (!out.has(name)) out.set(name, short(raw?.description));
  return [...out].map(([key, description]) => ({ key, in: 'env', type: 'string', ...(description ? { description } : {}), ...(SECRET_ENV.test(key) ? { secret: true } : {}) }));
}

/** The list in its order: the common ones first (`common: <rank>`), then settings by key, then variables by name. */
function ordered(kind, list) {
  const rank = new Map(COMMON[kind].map((k, i) => [k, i]));
  const id = (s) => (s.in === 'env' ? `env:${s.key}` : s.key);
  for (const s of list) if (rank.has(id(s))) s.common = rank.get(id(s)) + 1;
  const missing = COMMON[kind].filter((k) => !list.some((s) => id(s) === k));
  if (missing.length) console.warn(`${kind}: common keys the schema no longer has: ${missing.join(', ')}`);
  return list.sort((a, b) => (a.common ?? 1e9) - (b.common ?? 1e9) || (a.in === b.in ? 0 : a.in === 'settings' ? -1 : 1) || a.key.localeCompare(b.key));
}

function write(kind, dir, file, sources, settings) {
  const head = { kind, file, sources: sources.map((s) => s.url), fetched: new Date().toISOString().slice(0, 10) };
  // One key a line: a refresh's diff says what changed upstream.
  const text = `// Generated by scripts/refresh-harness-settings.mjs from what ${kind} publishes; do not edit, run the script again.
import type { HarnessSettingsSchema } from '@agents-io/protocol';

export const SETTINGS_SCHEMA: HarnessSettingsSchema = {
${Object.entries(head).map(([k, v]) => `  ${JSON.stringify(k)}: ${JSON.stringify(v)},`).join('\n')}
  "settings": [
${settings.map((s) => `    ${JSON.stringify(s)},`).join('\n')}
  ],
};
`;
  const path = join(root, 'harness', dir, 'src', 'settings-schema.gen.ts');
  writeFileSync(path, text);
  console.log(`${path}: ${settings.length} keys (${settings.filter((s) => s.in === 'env').length} variables)`);
}

const claude = JSON.parse(await fetchText(SOURCES.claudeSettings));
const claudeEnvMd = await fetchText(SOURCES.claudeEnv);
write('claude-code', 'claude-code', 'settings.json', [SOURCES.claudeSettings, SOURCES.claudeEnv], ordered('claude-code', [...flatten(claude, 'claude-code'), ...envFromDocs(claudeEnvMd, claude.properties?.env?.properties)]));
const codex = JSON.parse(await fetchText(SOURCES.codexConfig));
write('codex', 'codex', 'config.toml', [SOURCES.codexConfig], ordered('codex', flatten(codex, 'codex')));
