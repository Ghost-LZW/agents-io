import { execFile, spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import {
  deepMerge,
  keysOf,
  redactConfig,
  tildePath,
  valuesOf,
  type HarnessSettingsSchema,
  type MachineProvider,
  type ProviderAccess,
  type ProviderAccount,
  type ProviderCandidate,
  type ProviderCandidatesAnswer,
  type ProviderModel,
  type ProviderModels,
  type ProviderUsageWindow,
  type ProvidersAnswer,
} from '@agents-io/protocol';
import { claudeCodeHarnessModule } from '@agents-io/harness-claude-code';
import { codexHarnessModule } from '@agents-io/harness-codex';
import { agyCommand, agyMenu } from './agy-models.js';
import { resolveExecutableWithEnv } from './shell-path.js';
import { parseToml } from './toml.js';

/*
 * This machine's providers (executor feature `providers`, decision 84): every way a harness is
 * started here to reach models, found from the files themselves and from what starts harnesses here,
 * and the models and usage of each, asked here.
 *
 *   - Claude Code: each config home (`~/.claude`, the executor's `CLAUDE_CONFIG_DIR`, `~/.config/claude`,
 *     an instance's `configDir`), with its own `settings.json` and every other settings-shaped JSON file in
 *     it (a file `--settings` takes: `~/.config/claude/setting.json`), and the files a launcher passes
 *     with `--settings` (any launcher whose config in a folder of the home, `~/.<name>/config.json`, lists
 *     `harnesses` with their command and arguments).
 *   - Codex: each `CODEX_HOME` (`~/.codex`, the variable, `~/.config/codex`, an instance's `codexHome`) with
 *     its `config.toml`'s default, each of its `model_providers` and each of its `profiles`.
 *   - agy: its settings file.
 *   - What the owner adds by path (`providers.add`), kept in the executor's state directory.
 *
 * One of each kind is the `default`: what a session of that kind starts with here when it names no
 * provider (the first instance's launch, else the executor's own variable's home, else the harness's
 * own home). A file that is a home's own `settings.json` (the same real file: a link, or what it links
 * to) is that home, one provider.
 *
 * The files and homes that could be added by path but are not providers yet are the candidates
 * (`providers.candidates`, `findCandidates`): found from the files alone (other config homes, settings-
 * shaped JSON files a folder deep, the shell's aliases and one-line functions, the scripts in the
 * home's bin folders, read as text and never run), each described by the same code as an added one.
 *
 * A provider's models are asked as its harness asks them, with that config's own key, and its
 * subscription's plan and usage as the harness reads them; every request runs in a child process with
 * the harness's environment (`HTTPS_PROXY`, `NO_PROXY`, `NODE_EXTRA_CA_CERTS`, the settings file's own
 * `env`) and Node's proxy support on (`NODE_USE_ENV_PROXY`), never a socket around them. Keys stay in
 * that child; the answer holds names and redacted contents only. Answers are kept a few minutes, asked
 * again on demand (`refresh`) or when a file they were asked from changes, and asked at once when an
 * executor starts (a new version never answers with what an earlier one asked).
 */

/** How long models and usage are kept before they are asked again. */
export const PROVIDER_TTL_MS = 5 * 60_000;
/** How long one request (or one `codex app-server` exchange) may take. */
const REQUEST_MS = 12_000;
/** How long a listing waits for what is not known yet before it answers with what it has. */
const LIST_WAIT_MS = 4_000;
const ANTHROPIC = 'https://api.anthropic.com';
const OPENAI = 'https://api.openai.com/v1';

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);

/** What a provider is found from (the executor's config and its environment). */
export interface ProviderContext {
  home?: string;
  env?: Readonly<Record<string, string | undefined>>;
  /** Instances, by name: their kind, `launch` (`configDir`, `codexHome`, `settings`) and `env`. */
  instances?: readonly { name: string; kind: string; launch?: unknown; env?: Readonly<Record<string, string | undefined>> }[];
  /** Where the owner's added providers are kept (`<state>/providers.json`). */
  stateFile?: string;
  /** Launchers' configs to read (default: every `~/.<name>/config.json` that lists `harnesses`). */
  launcherConfigs?: readonly string[];
  /** The harness kinds' schemas: a settings file's keys are named as the schema names them. */
  schemas?: Readonly<Record<string, HarnessSettingsSchema | undefined>>;
  /** Taken as added besides what the state file keeps (a candidate described as it would be; never written). */
  alsoAdded?: readonly { kind: string; path: string }[];
}

/** A provider as found here: its report and what this machine needs to ask and to start it (never sent). */
export interface FoundProvider {
  report: MachineProvider;
  /** Absolute paths. */
  homeAbs: string;
  fileAbs?: string;
  /** The harness's own home (`~/.claude`, `~/.codex`): started without the variable, as a person starts it. */
  defaultHome: boolean;
  /** The settings document as the harness reads it (the home's own under another file). */
  doc: Record<string, unknown>;
  /** The environment the harness gets (the executor's, the instance's, the file's own `env`). */
  env: Record<string, string>;
  /** Antigravity CLI command of the configured ACP instance. */
  agyBin?: string;
  /** Codex: the provider's table, and its auth file. */
  codex?: { name: string; table: Record<string, unknown>; auth: Record<string, unknown> };
  /** The added paths (absolute, as kept) that name it. */
  addedAs?: string[];
}

function realpathSafe(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

/**
 * Where a JSON text stops reading, as `line L, column C` (from the parser's position), never the text
 * itself: the file may hold keys, and why it is broken is reported.
 */
export function jsonErrorAt(text: string, e: unknown): string {
  const m = /position (\d+)/.exec((e as Error)?.message ?? '');
  const lc = /line (\d+) column (\d+)/.exec((e as Error)?.message ?? '');
  if (lc) return `line ${lc[1]}, column ${lc[2]}`;
  if (!m) return 'at its end';
  const at = Math.min(Number(m[1]), text.length);
  const before = text.slice(0, at);
  const line = before.split('\n').length;
  return `line ${line}, column ${at - before.lastIndexOf('\n')}`;
}

function readJson(path: string): { ok: true; value: unknown; mtime: number } | { ok: false; why: string } {
  let text: string;
  let mtime: number;
  try {
    text = readFileSync(path, 'utf8');
    mtime = statSync(path).mtimeMs;
  } catch (e) {
    return { ok: false, why: (e as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'it cannot be read' };
  }
  try {
    return { ok: true, value: text.trim() ? JSON.parse(text) : {}, mtime };
  } catch (e) {
    return { ok: false, why: `it does not read as JSON (${jsonErrorAt(text, e)})` };
  }
}

const isDir = (p: string): boolean => {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
};

/** The top-level keys a Claude Code settings file takes (its schema's first segments, and `env`). */
function claudeTopKeys(schema: HarnessSettingsSchema | undefined): Set<string> {
  const s = new Set(['env', 'model', 'permissions', 'hooks', 'apiKeyHelper', 'statusLine', 'enabledPlugins']);
  for (const x of schema?.settings ?? []) if (x.in === 'settings') s.add(x.key.split('.')[0]!);
  return s;
}

/** Whether a JSON document is shaped like a Claude Code settings file: an object most of whose keys the schema has, `env` or `model` among them. */
function settingsShaped(doc: unknown, top: Set<string>): boolean {
  if (!isObject(doc)) return false;
  const keys = Object.keys(doc).filter((k) => k !== '$schema');
  if (!keys.length) return false;
  const known = keys.filter((k) => top.has(k)).length;
  return known >= Math.ceil(keys.length / 2) && (keys.includes('env') || keys.includes('model') || keys.includes('permissions') || keys.includes('apiKeyHelper'));
}

interface Added {
  kind: string;
  path: string;
}

function readAdded(stateFile: string | undefined): Added[] {
  if (!stateFile) return [...memoryAdded];
  const r = readJson(stateFile);
  if (!r.ok || !isObject(r.value) || !Array.isArray(r.value.added)) return [];
  return r.value.added.filter((a): a is Added => isObject(a) && typeof a.kind === 'string' && typeof a.path === 'string');
}

function writeAdded(stateFile: string | undefined, added: Added[]): void {
  if (!stateFile) {
    memoryAdded.splice(0, memoryAdded.length, ...added);
    return;
  }
  mkdirSync(dirname(stateFile), { recursive: true, mode: 0o700 });
  const tmp = `${stateFile}.tmp`;
  writeFileSync(tmp, JSON.stringify({ added }, null, 2), { mode: 0o600 });
  renameSync(tmp, stateFile);
}
const memoryAdded: Added[] = [];

/** The launchers' configs of a home: each `~/.<name>/config.json` (a dot-folder's own config) that lists `harnesses`. */
function launcherConfigsOf(home: string): string[] {
  let names: string[] = [];
  try {
    names = readdirSync(home).filter((n) => n.startsWith('.') && n.length > 1);
  } catch {}
  return names.sort().map((n) => join(home, n, 'config.json')).filter((f) => existsSync(f));
}

/**
 * The files a launcher passes to a harness (`--settings <file>` in a harness's `args` or `cmd`), by harness name: read
 * from a config that lists `harnesses` (`{harnesses: {<name>: {kind?, cmd?, args?}}}`); its launcher is named after its
 * folder.
 */
function launcherSettings(path: string): { launcher: string; name: string; kind: string; file: string }[] {
  const r = readJson(path);
  if (!r.ok || !isObject(r.value) || !isObject(r.value.harnesses)) return [];
  const launcher = basename(dirname(path)).replace(/^\./, '');
  const out: { launcher: string; name: string; kind: string; file: string }[] = [];
  for (const [name, h] of Object.entries(r.value.harnesses)) {
    if (!isObject(h)) continue;
    const words = [...(typeof h.cmd === 'string' ? h.cmd.split(/\s+/) : []), ...(Array.isArray(h.args) ? h.args.filter((a): a is string => typeof a === 'string') : [])];
    const kind = /claude/.test(String(h.kind ?? h.cmd ?? name)) ? 'claude-code' : /codex/.test(String(h.kind ?? h.cmd ?? name)) ? 'codex' : /agy|antigravity/.test(String(h.kind ?? h.cmd ?? name)) ? 'agy' : undefined;
    if (!kind) continue;
    for (let i = 0; i < words.length; i++) {
      const w = words[i]!;
      const v = w === '--settings' ? words[i + 1] : w.startsWith('--settings=') ? w.slice(11) : undefined;
      if (v && !v.trim().startsWith('{')) out.push({ launcher, name, kind, file: v.replace(/^["']|["']$/g, '') });
    }
  }
  return out;
}

/**
 * Every provider of this machine, from the files (read now; nothing asked over the network). A file
 * that does not read is listed `broken` with why.
 */
export function findProviders(ctx: ProviderContext = {}): FoundProvider[] {
  const env = ctx.env ?? process.env;
  const home = resolve(ctx.home ?? (env.HOME?.trim() || homedir()));
  const abs = (p: string) => {
    const e = p === '~' ? home : p.startsWith('~/') ? join(home, p.slice(2)) : p;
    return isAbsolute(e) ? resolve(e) : resolve(home, e);
  };
  const shown = (p: string) => tildePath(p, home);
  const baseEnv: Record<string, string> = {};
  for (const [k, v] of Object.entries(env)) if (typeof v === 'string') baseEnv[k] = v;
  const out: FoundProvider[] = [];
  const byId = new Map<string, FoundProvider>();
  const added = [...readAdded(ctx.stateFile), ...(ctx.alsoAdded ?? [])];
  const launchers = (ctx.launcherConfigs ?? launcherConfigsOf(home)).flatMap(launcherSettings);
  const insts = ctx.instances ?? [];
  const push = (p: FoundProvider, via: string, usedBy?: string) => {
    const had = byId.get(p.report.id);
    const at = had ?? p;
    if (!had) {
      byId.set(p.report.id, p);
      out.push(p);
    }
    if (!at.report.via.includes(via)) at.report.via.push(via);
    if (usedBy && !(at.report.usedBy ??= []).includes(usedBy)) at.report.usedBy!.push(usedBy);
    return at;
  };
  const addedAs = (p: FoundProvider | undefined, path: string) => {
    if (p && !(p.addedAs ??= []).includes(path)) p.addedAs.push(path);
  };
  const markDefault = (id: string | undefined) => {
    const p = id === undefined ? undefined : byId.get(id);
    if (p) p.report.default = true;
  };

  // ---- Claude Code ----
  {
    const schema = ctx.schemas?.['claude-code'];
    const top = claudeTopKeys(schema);
    const own = join(home, '.claude');
    // The home a harness started without a config dir of its own gets: the executor's variable's, else its own.
    const started = env.CLAUDE_CONFIG_DIR?.trim() ? abs(env.CLAUDE_CONFIG_DIR) : own;
    const homes: { dir: string; via: string; usedBy?: string; env?: Record<string, string | undefined> }[] = [{ dir: own, via: 'home' }];
    if (env.CLAUDE_CONFIG_DIR?.trim()) homes.push({ dir: abs(env.CLAUDE_CONFIG_DIR), via: 'env' });
    if (isDir(join(home, '.config', 'claude'))) homes.push({ dir: join(home, '.config', 'claude'), via: 'found' });
    const claudeInsts = insts.filter((x) => x.kind === 'claude-code');
    for (const i of claudeInsts) {
      const l = isObject(i.launch) ? i.launch : {};
      const dir = str(l.configDir) ?? str(i.env?.CLAUDE_CONFIG_DIR);
      homes.push({ dir: dir ? abs(dir) : started, via: 'instance', usedBy: `instance:${i.name}`, ...(i.env ? { env: i.env } : {}) });
    }
    // The ids a session of this kind may start with when it names none, in order (`default`).
    const defaults: { instance?: string; env?: string; home?: string } = {};
    const claude = (dir: string, file: string | undefined, via: string, usedBy?: string, instEnv?: Record<string, string | undefined>): FoundProvider => {
      const homeAbs = realpathSafe(dir);
      const defaultHome = homeAbs === realpathSafe(own);
      const ownFile = join(homeAbs, 'settings.json');
      const ownReal = realpathSafe(ownFile);
      // Real paths on both sides: a file that is the home's own settings.json (a link to it, or what it links to) is the home.
      const given = file ? realpathSafe(abs(file)) : undefined;
      const isOwn = given === undefined || given === ownReal;
      const fileAbs = isOwn ? (existsSync(ownFile) ? ownFile : undefined) : given;
      const fileTarget = isOwn && fileAbs !== undefined && ownReal !== ownFile ? ownReal : undefined;
      const id = `claude-code:${shown(homeAbs)}${isOwn ? '' : fileAbs!.startsWith(`${homeAbs}/`) ? fileAbs!.slice(homeAbs.length) : `+${shown(fileAbs!)}`}`;
      if (byId.has(id)) return push(byId.get(id)!, via, usedBy);
      const base = existsSync(ownFile) ? readJson(ownFile) : ({ ok: true, value: {}, mtime: undefined } as const);
      const over = isOwn ? undefined : readJson(fileAbs!);
      const broken = !base.ok ? `${shown(ownFile)}: ${base.why}` : over && !over.ok ? `${shown(fileAbs!)}: ${over.why}` : undefined;
      const baseDoc = base.ok && isObject(base.value) ? base.value : {};
      const overDoc = over?.ok && isObject(over.value) ? over.value : {};
      const doc = isOwn ? baseDoc : deepMerge(baseDoc, overDoc);
      const fileDoc = isOwn ? baseDoc : overDoc;
      const docEnv = isObject(doc.env) ? Object.fromEntries(Object.entries(doc.env).filter(([, v]) => typeof v === 'string')) as Record<string, string> : {};
      const runEnv: Record<string, string> = { ...baseEnv };
      for (const [k, v] of Object.entries(instEnv ?? {})) {
        if (v === undefined) delete runEnv[k];
        else runEnv[k] = v;
      }
      Object.assign(runEnv, docEnv);
      if (defaultHome) delete runEnv.CLAUDE_CONFIG_DIR;
      else runEnv.CLAUDE_CONFIG_DIR = homeAbs;
      const p: FoundProvider = {
        report: {
          id,
          kind: 'claude-code',
          home: shown(homeAbs),
          ...(fileAbs ? { file: shown(fileAbs) } : {}),
          ...(fileTarget ? { fileTarget: shown(fileTarget) } : {}),
          ...(!isOwn && existsSync(ownFile) ? { also: [shown(ownFile)] } : {}),
          via: [],
          access: 'none',
          ...(Object.keys(fileDoc).length ? { contents: redactConfig(fileDoc, schema) } : {}),
          ...valuesReport(doc, schema),
          ...(over?.ok ? { mtime: over.mtime } : base.ok && base.mtime !== undefined ? { mtime: base.mtime } : {}),
          ...(broken ? { broken } : {}),
        },
        homeAbs,
        ...(fileAbs ? { fileAbs } : {}),
        defaultHome,
        doc,
        env: runEnv,
      };
      describeClaude(p);
      return push(p, via, usedBy);
    };
    for (const h of homes) {
      if (!isDir(h.dir) && h.via !== 'home') continue;
      const p = claude(h.dir, undefined, h.via, h.usedBy, h.env);
      if (h.via === 'home') defaults.home = p.report.id;
      if (h.via === 'env') defaults.env = p.report.id;
      if (claudeInsts[0] && h.usedBy === `instance:${claudeInsts[0].name}`) defaults.instance = p.report.id;
      // Every other settings-shaped JSON file in the home: a file `--settings` takes.
      if (!isDir(h.dir) || h.via === 'instance') continue;
      let names: string[] = [];
      try {
        names = readdirSync(h.dir);
      } catch {}
      for (const name of names.sort()) {
        if (!name.endsWith('.json') || name.startsWith('.') || name === 'settings.json' || name === 'settings.local.json') continue;
        const r = readJson(join(h.dir, name));
        if (r.ok && settingsShaped(r.value, top)) claude(h.dir, join(h.dir, name), 'found');
      }
    }
    for (const i of claudeInsts) {
      const l = isObject(i.launch) ? i.launch : {};
      const s = str(l.settings);
      const dir = str(l.configDir) ?? str(i.env?.CLAUDE_CONFIG_DIR);
      if (!s) continue;
      const p = claude(dir ? abs(dir) : started, s, 'instance', `instance:${i.name}`, i.env);
      if (i === claudeInsts[0]) defaults.instance = p.report.id;
    }
    for (const m of launchers.filter((x) => x.kind === 'claude-code')) {
      const f = abs(m.file);
      const dir = homes.map((h) => realpathSafe(h.dir)).find((d) => realpathSafe(f).startsWith(`${d}/`)) ?? own;
      claude(dir, f, 'launcher', `${m.launcher}:${m.name}`);
    }
    for (const a of added.filter((x) => x.kind === 'claude-code')) {
      const p = abs(a.path);
      if (isDir(p)) addedAs(claude(p, undefined, 'added'), a.path);
      else {
        const dir = homes.map((h) => realpathSafe(h.dir)).find((d) => realpathSafe(p).startsWith(`${d}/`)) ?? (existsSync(join(dirname(p), 'projects')) ? dirname(p) : own);
        addedAs(claude(dir, p, 'added'), a.path);
      }
    }
    markDefault(defaults.instance ?? defaults.env ?? defaults.home);
  }

  // ---- Codex ----
  {
    const schema = ctx.schemas?.codex;
    const own = join(home, '.codex');
    const started = env.CODEX_HOME?.trim() ? abs(env.CODEX_HOME) : own;
    const homes: { dir: string; via: string; usedBy?: string; added?: string }[] = [{ dir: own, via: 'home' }];
    if (env.CODEX_HOME?.trim()) homes.push({ dir: abs(env.CODEX_HOME), via: 'env' });
    if (isDir(join(home, '.config', 'codex'))) homes.push({ dir: join(home, '.config', 'codex'), via: 'found' });
    const codexInsts = insts.filter((x) => x.kind === 'codex');
    for (const i of codexInsts) {
      const l = isObject(i.launch) ? i.launch : {};
      const dir = str(l.codexHome) ?? str(i.env?.CODEX_HOME);
      homes.push({ dir: dir ? abs(dir) : started, via: 'instance', usedBy: `instance:${i.name}` });
    }
    for (const a of added.filter((x) => x.kind === 'codex')) homes.push({ dir: abs(a.path).endsWith('config.toml') ? dirname(abs(a.path)) : abs(a.path), via: 'added', added: a.path });
    const defaults: { instance?: string; env?: string; home?: string } = {};
    for (const h of homes) {
      if (!isDir(h.dir)) continue;
      const homeAbs = realpathSafe(h.dir);
      const defaultHome = homeAbs === realpathSafe(own);
      const fileAbs = join(homeAbs, 'config.toml');
      let cfg: Record<string, unknown> = {};
      let broken: string | undefined;
      let mtime: number | undefined;
      if (existsSync(fileAbs)) {
        try {
          cfg = parseToml(readFileSync(fileAbs, 'utf8'));
          mtime = statSync(fileAbs).mtimeMs;
        } catch (e) {
          broken = `${shown(fileAbs)}: ${(e as Error).message}`;
        }
      }
      const authR = readJson(join(homeAbs, 'auth.json'));
      const auth = authR.ok && isObject(authR.value) ? authR.value : {};
      const tables = isObject(cfg.model_providers) ? cfg.model_providers : {};
      const profiles = isObject(cfg.profiles) ? cfg.profiles : {};
      const runEnv: Record<string, string> = { ...baseEnv };
      if (defaultHome) delete runEnv.CODEX_HOME;
      else runEnv.CODEX_HOME = homeAbs;
      const codex = (suffix: string, name: string, profile: string | undefined, model: unknown, effort: unknown) => {
        const id = `codex:${shown(homeAbs)}${suffix}`;
        if (byId.has(id)) return push(byId.get(id)!, h.via, h.usedBy);
        const table = isObject(tables[name]) ? tables[name] : {};
        const p: FoundProvider = {
          report: {
            id,
            kind: 'codex',
            home: shown(homeAbs),
            ...(existsSync(fileAbs) ? { file: shown(fileAbs) } : {}),
            ...(profile ? { profile } : {}),
            modelProvider: name,
            via: [],
            access: 'none',
            ...(str(model) ? { model: str(model) } : {}),
            ...(str(effort) ? { effort: str(effort) } : {}),
            ...(Object.keys(cfg).length ? { contents: redactConfig(cfg, schema) } : {}),
            ...valuesReport(cfg, schema, true),
            ...(mtime !== undefined ? { mtime } : {}),
            ...(broken ? { broken } : {}),
          },
          homeAbs,
          ...(existsSync(fileAbs) ? { fileAbs } : {}),
          defaultHome,
          doc: cfg,
          env: runEnv,
          codex: { name, table, auth },
        };
        describeCodex(p);
        push(p, h.via, h.usedBy);
      };
      const def = str(cfg.model_provider) ?? 'openai';
      codex('', def, undefined, cfg.model, cfg.model_reasoning_effort);
      // The config's default is what the home is started with (no model provider or profile chosen).
      const base = `codex:${shown(homeAbs)}`;
      if (h.via === 'home') defaults.home = base;
      if (h.via === 'env') defaults.env = base;
      if (codexInsts[0] && h.usedBy === `instance:${codexInsts[0].name}`) defaults.instance = base;
      if (h.added) addedAs(byId.get(base), h.added);
      for (const name of Object.keys(tables)) if (name !== def) codex(`#${name}`, name, undefined, cfg.model, cfg.model_reasoning_effort);
      for (const [pn, pv] of Object.entries(profiles)) {
        const t = isObject(pv) ? pv : {};
        codex(`#profile:${pn}`, str(t.model_provider) ?? def, pn, t.model ?? cfg.model, t.model_reasoning_effort ?? cfg.model_reasoning_effort);
      }
    }
    markDefault(defaults.instance ?? defaults.env ?? defaults.home);
  }

  // ---- agy ----
  {
    const own = join(home, '.gemini', 'antigravity-cli');
    const started = abs(str(baseEnv.ANTIGRAVITY_CLI_CONFIG_DIR) ?? own);
    const homes = insts.flatMap((i) => {
      const bin = i.kind === 'acp' ? agyCommand(i.launch) : undefined;
      if (!bin) return [];
      const dir = abs(str(i.env?.ANTIGRAVITY_CLI_CONFIG_DIR) ?? started);
      return [{ dir, bin, instance: i }];
    });
    let first: string | undefined;
    for (const h of [...homes, { dir: started, bin: 'agy', instance: undefined }, { dir: own, bin: 'agy', instance: undefined }]) {
      const { dir, instance } = h;
      if (!instance && !isDir(dir)) continue;
      const via = instance ? 'instance' : dir === own ? 'home' : 'env';
      const usedBy = instance ? `instance:${instance.name}` : undefined;
      const id = `agy:${shown(dir)}`;
      first ??= id;
      const existing = byId.get(id);
      if (existing) {
        push(existing, via, usedBy);
        continue;
      }
      const runEnv: Record<string, string> = { ...baseEnv };
      for (const [k, v] of Object.entries(instance?.env ?? {})) {
        if (v === undefined) delete runEnv[k];
        else runEnv[k] = v;
      }
      const fileAbs = join(dir, 'settings.json');
      const r = existsSync(fileAbs) ? readJson(fileAbs) : ({ ok: true, value: {}, mtime: undefined } as const);
      const doc = r.ok && isObject(r.value) ? r.value : {};
      const model = isObject(doc.model) ? str(doc.model.name) : str(doc.model);
      const signedIn = existsSync(join(dir, 'antigravity-oauth-token'));
      const p: FoundProvider = {
        report: {
          id,
          kind: 'agy',
          home: shown(dir),
          ...(existsSync(fileAbs) ? { file: shown(fileAbs) } : {}),
          via: [],
          access: signedIn ? 'subscription' : 'none',
          api: 'google',
          official: true,
          ...(signedIn ? { keyFrom: 'oauth' } : {}),
          ...(model ? { model } : {}),
          ...(Object.keys(doc).length ? { contents: redactConfig(doc, ctx.schemas?.agy) } : {}),
          ...valuesReport(doc, ctx.schemas?.agy),
          ...(r.ok && r.mtime !== undefined ? { mtime: r.mtime } : {}),
          ...(!r.ok ? { broken: `${shown(fileAbs)}: ${r.why}` } : {}),
        },
        homeAbs: dir,
        ...(existsSync(fileAbs) ? { fileAbs } : {}),
        defaultHome: dir === own,
        doc,
        agyBin: h.bin,
        env: { ...runEnv, ANTIGRAVITY_CLI_CONFIG_DIR: dir },
      };
      push(p, via, usedBy);
    }
    markDefault(first);
  }
  for (const m of launchers) {
    if (m.kind === 'claude-code') continue;
    for (const p of out) if (p.report.kind === m.kind && p.defaultHome && !p.report.profile && p.report.id.indexOf('#') < 0) (p.report.usedBy ??= []).includes(`${m.launcher}:${m.name}`) || p.report.usedBy!.push(`${m.launcher}:${m.name}`);
  }
  return out;
}

function valuesReport(doc: Record<string, unknown>, schema: HarnessSettingsSchema | undefined, codex = false): Pick<MachineProvider, 'values'> {
  // Codex's own tables of what it knows (projects trusted, its notices) are not settings a person chooses per session.
  const d = codex ? Object.fromEntries(Object.entries(doc).filter(([k]) => k !== 'projects' && k !== 'notice' && k !== 'tui')) : doc;
  const v = valuesOf(d, schema);
  return v.settings || v.env ? { values: v } : {};
}

const officialAnthropic = (u: string | undefined) => !u || /^https:\/\/api\.anthropic\.com\/?$/.test(u);

/** Claude Code: where its requests go and with which key, as it decides it (its settings' `env` over the process's). */
function describeClaude(p: FoundProvider): void {
  const e = p.env;
  const r = p.report;
  r.api = 'anthropic';
  const base = str(e.ANTHROPIC_BASE_URL);
  if (base) r.baseUrl = base;
  r.official = officialAnthropic(base);
  r.model = str(p.doc.model) ?? str(e.ANTHROPIC_MODEL);
  if (r.model === undefined) delete r.model;
  const ms = isObject(p.doc.modelSettings) && r.model && isObject(p.doc.modelSettings[r.model]) ? (p.doc.modelSettings[r.model] as Record<string, unknown>) : undefined;
  const effort = str(p.doc.effortLevel) ?? str(ms?.effortLevel) ?? str(e.CLAUDE_CODE_EFFORT_LEVEL);
  if (effort) r.effort = effort;
  let access: ProviderAccess;
  if (/^(1|true)$/i.test(e.CLAUDE_CODE_USE_BEDROCK ?? '') || /^(1|true)$/i.test(e.CLAUDE_CODE_USE_VERTEX ?? '') || /^(1|true)$/i.test(e.CLAUDE_CODE_USE_FOUNDRY ?? '')) {
    access = 'cloud';
    r.keyFrom = e.CLAUDE_CODE_USE_BEDROCK ? 'CLAUDE_CODE_USE_BEDROCK' : e.CLAUDE_CODE_USE_VERTEX ? 'CLAUDE_CODE_USE_VERTEX' : 'CLAUDE_CODE_USE_FOUNDRY';
  } else if (str(e.ANTHROPIC_AUTH_TOKEN) || str(e.ANTHROPIC_API_KEY) || str(p.doc.apiKeyHelper)) {
    r.keyFrom = str(e.ANTHROPIC_AUTH_TOKEN) ? 'ANTHROPIC_AUTH_TOKEN' : str(e.ANTHROPIC_API_KEY) ? 'ANTHROPIC_API_KEY' : 'apiKeyHelper';
    access = r.official ? 'api-key' : 'gateway';
  } else if (!r.official) {
    access = 'gateway';
  } else {
    access = claudeOauthHere(p) ? 'subscription' : 'none';
    if (access === 'subscription') r.keyFrom = 'oauth';
  }
  r.access = access;
}

/** The service Claude Code keeps a home's sign-in under in the macOS keychain (its own naming: a home given by `CLAUDE_CONFIG_DIR` gets a hash of the path). */
export function claudeKeychainService(homeAbs: string, defaultHome: boolean): string {
  return `Claude Code-credentials${defaultHome ? '' : `-${createHash('sha256').update(homeAbs.normalize('NFC')).digest('hex').slice(0, 8)}`}`;
}

function claudeOauthHere(p: FoundProvider): boolean {
  if (existsSync(join(p.homeAbs, '.credentials.json'))) return true;
  return process.platform === 'darwin' && keychainHas(claudeKeychainService(p.homeAbs, p.defaultHome));
}

const keychainSeen = new Map<string, boolean>();
function keychainHas(service: string): boolean {
  if (keychainSeen.has(service)) return keychainSeen.get(service)!;
  // Whether the item exists, without reading it (`-w` reads it; this lists its attributes only), asked once per process.
  let has = false;
  try {
    has = spawnSyncOk('security', ['find-generic-password', '-s', service]);
  } catch {}
  keychainSeen.set(service, has);
  return has;
}

function spawnSyncOk(cmd: string, args: string[]): boolean {
  const r = spawnSync(cmd, args, { stdio: 'ignore', timeout: 3000 });
  return r.status === 0;
}

/** Codex: its model provider's endpoint and key, as it decides them. */
function describeCodex(p: FoundProvider): void {
  const r = p.report;
  const c = p.codex!;
  const t = c.table;
  const builtinOpenai = c.name === 'openai' && !Object.keys(t).length;
  r.api = 'openai';
  if (builtinOpenai || t.requires_openai_auth === true) {
    const tokens = isObject(c.auth.tokens) ? c.auth.tokens : undefined;
    const apiKey = str(c.auth.OPENAI_API_KEY) ?? str(p.env.OPENAI_API_KEY);
    const mode = str(c.auth.auth_mode);
    if (tokens && mode !== 'apikey') {
      r.access = 'subscription';
      r.keyFrom = 'oauth';
      r.baseUrl = 'https://chatgpt.com/backend-api/codex';
    } else if (apiKey) {
      r.access = 'api-key';
      r.keyFrom = str(c.auth.OPENAI_API_KEY) ? 'auth.json OPENAI_API_KEY' : 'OPENAI_API_KEY';
      r.baseUrl = str(t.base_url) ?? str(p.env.OPENAI_BASE_URL) ?? OPENAI;
    } else r.access = 'none';
    r.official = !str(t.base_url);
    return;
  }
  const base = str(t.base_url);
  if (base) r.baseUrl = base;
  r.official = base === OPENAI;
  const auth = codexAuthOf(t);
  const keyName = str(t.env_key);
  if (auth) r.keyFrom = 'auth command';
  else if (str(t.experimental_bearer_token)) r.keyFrom = 'experimental_bearer_token';
  else if (keyName) r.keyFrom = keyName;
  r.access = r.official ? 'api-key' : 'gateway';
  if (/ollama|localhost|127\.0\.0\.1/.test(base ?? '')) r.api = 'openai';
}

// ---- asking (models, usage) ----------------------------------------------------------------------

/** The script the child runs: requests from stdin (`[{url, headers}]`), answers on stdout (`[{status, body}]`). */
const FETCH_SCRIPT = `
let input = '';
process.stdin.on('data', (d) => (input += d)).on('end', async () => {
  const out = [];
  for (const q of JSON.parse(input)) {
    try {
      const r = await fetch(q.url, { headers: q.headers, signal: AbortSignal.timeout(${REQUEST_MS - 1000}) });
      out.push({ status: r.status, body: (await r.text()).slice(0, 2000000) });
    } catch (e) {
      out.push({ error: String(e && e.cause ? e.cause.code || e.cause.message || e.message : e && e.message) });
    }
  }
  process.stdout.write(JSON.stringify(out));
});
`;

interface FetchAnswer {
  status?: number;
  body?: string;
  error?: string;
}

/**
 * GET each URL in a child process with the harness's environment and Node's proxy support on: the
 * machine's proxy settings apply as they apply to the harness; keys go to the child on its stdin only.
 */
export function fetchAsHarness(env: Readonly<Record<string, string>>, requests: { url: string; headers: Record<string, string> }[]): Promise<FetchAnswer[]> {
  return new Promise((resolveP) => {
    const childEnv: Record<string, string> = { ...env, NODE_USE_ENV_PROXY: '1' };
    delete childEnv.NODE_OPTIONS;
    const child = spawn(process.execPath, ['-e', FETCH_SCRIPT], { env: childEnv, stdio: ['pipe', 'pipe', 'ignore'] });
    let out = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), REQUEST_MS * Math.max(1, requests.length));
    child.stdout.on('data', (d) => (out += d));
    child.on('error', () => resolveP(requests.map(() => ({ error: 'the request could not start' }))));
    child.on('close', () => {
      clearTimeout(timer);
      try {
        resolveP(JSON.parse(out) as FetchAnswer[]);
      } catch {
        resolveP(requests.map(() => ({ error: 'no answer in time' })));
      }
    });
    child.stdin.end(JSON.stringify(requests));
  });
}

const failed = (message: string): ProviderModels => ({ state: 'failed', message, at: Date.now() });

function httpWhy(a: FetchAnswer | undefined, what: string): string {
  if (!a) return `${what}: no answer`;
  if (a.error) return `${what}: ${a.error}`;
  let msg = '';
  try {
    const j = JSON.parse(a.body ?? '') as { error?: { message?: string } | string; message?: string };
    msg = typeof j.error === 'string' ? j.error : (j.error?.message ?? j.message ?? '');
  } catch {}
  return `${what}: HTTP ${a.status}${msg ? ` (${String(msg).slice(0, 160)})` : ''}`;
}

/** A token count as an endpoint says one: a positive integer, at most 100M. */
const tokens = (v: unknown): number | undefined => {
  const n = typeof v === 'string' && /^\d+$/.test(v.trim()) ? Number(v) : v;
  return typeof n === 'number' && Number.isInteger(n) && n > 0 && n <= 100_000_000 ? n : undefined;
};

/** What a listing entry says of where its limits come from (`token_limits_source`): a declared window, or a default. */
const DECLARED_SOURCES = new Set(['documented', 'operator', 'declared']);

/**
 * A listed model's limits as the endpoint says them: `maxInputTokens` / `maxOutputTokens` as given
 * (Anthropic's `max_input_tokens` / `max_tokens`; a gateway's `context_length` (OpenRouter),
 * `context_window`, `max_model_len` (vLLM), `input_token_limit` (Gemini), `max_output_tokens`,
 * `max_completion_tokens`, …), and `contextWindow`, the window it declares, only when it says the
 * value is declared and not a default: the official endpoint's (`official`), or an entry whose
 * `max_input_tokens_source` or `token_limits_source` is `documented` or `operator` (a gateway such as AsterGate gives 200k for
 * any model it has no entry for: a compatibility default, never the model's window). Nothing guessed
 * from the name.
 */
export function modelLimitsOf(m: Record<string, unknown>, official = false): { maxInputTokens?: number; maxOutputTokens?: number; contextWindow?: number } {
  const top = isObject(m.top_provider) ? m.top_provider : {};
  const limits = isObject(m.limits) ? m.limits : {};
  const first = (...vs: unknown[]) => vs.map(tokens).find((x) => x !== undefined);
  const maxInputTokens = first(m.max_input_tokens, m.maxInputTokens, m.context_window, m.contextWindow, m.context_length, m.max_context_length, m.max_model_len, m.input_token_limit, m.inputTokenLimit, limits.max_input_tokens, limits.context_window, top.context_length);
  const maxOutputTokens = first(m.max_tokens, m.max_output_tokens, m.maxOutputTokens, m.max_completion_tokens, m.output_token_limit, m.outputTokenLimit, limits.max_output_tokens, limits.max_tokens, top.max_completion_tokens);
  // AsterGate names the source of the input limit separately. Its per-field "default"
  // also wins over an older, generic declaration about the pair of limits.
  const source = (str(m.max_input_tokens_source) ?? str(m.token_limits_source))?.toLowerCase();
  const declared = maxInputTokens !== undefined && (source !== undefined ? DECLARED_SOURCES.has(source) : official);
  return { ...(maxInputTokens !== undefined ? { maxInputTokens } : {}), ...(maxOutputTokens !== undefined ? { maxOutputTokens } : {}), ...(declared ? { contextWindow: maxInputTokens } : {}) };
}

/** Keep the server's vocabulary. A new effort may be available on only one model. */
function modelMenu(m: Record<string, unknown>): Pick<ProviderModel, 'efforts' | 'defaultEffort' | 'isDefault'> {
  const level = (v: unknown) => {
    const s = str(v);
    return s && s.length <= 64 && !/[\x00-\x1f\x7f]/.test(s) ? s : undefined;
  };
  const raw = m.supportedReasoningEfforts ?? m.supported_reasoning_efforts ?? m.supported_reasoning_levels;
  const levels = new Set<string>();
  if (Array.isArray(raw)) for (const option of raw) {
    const v = level(isObject(option) ? option.reasoningEffort ?? option.reasoning_effort ?? option.effort : option);
    if (v) levels.add(v);
  }
  const d = level(m.defaultReasoningEffort ?? m.default_reasoning_effort ?? m.default_reasoning_level);
  return {
    ...(levels.size ? { efforts: [...levels] } : {}),
    ...(d && (!levels.size || levels.has(d)) ? { defaultEffort: d } : {}),
    ...(m.isDefault === true || m.is_default === true ? { isDefault: true } : {}),
  };
}

/** A listing's models; `official`: the harness's own endpoint, whose limits are the models' own. */
export function modelsFromBody(body: string | undefined, official = false): ProviderModel[] | undefined {
  try {
    const j = JSON.parse(body ?? '') as { data?: unknown; models?: unknown };
    const list = Array.isArray(j.data) ? j.data : Array.isArray(j.models) ? j.models : undefined;
    if (!list) return undefined;
    const out: ProviderModel[] = [];
    for (const m of list) {
      if (typeof m === 'string') out.push({ id: m });
      else if (isObject(m)) {
        const id = str(m.id) ?? str(m.name) ?? str(m.slug);
        if (!id) continue;
        const name = str(m.display_name) ?? str(m.displayName);
        out.push({ id, ...(name && name !== id ? { name } : {}), ...modelLimitsOf(m, official), ...modelMenu(m) });
      }
    }
    return out.slice(0, 500);
  } catch {
    return undefined;
  }
}

/** Claude Code's custom headers (`ANTHROPIC_CUSTOM_HEADERS`: `Name: value` lines). */
function customHeaders(v: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of (v ?? '').split(/\r?\n/)) {
    const i = line.indexOf(':');
    if (i > 0) out[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return out;
}

function runHelper(cmd: string, env: Record<string, string>): Promise<string | undefined> {
  return new Promise((r) => {
    execFile('/bin/sh', ['-c', cmd], { env, timeout: 10_000, maxBuffer: 64 * 1024 }, (err, stdout) => r(err ? undefined : stdout.trim() || undefined));
  });
}

/** Claude Code's sign-in of a home (its keychain item on macOS, else `.credentials.json`): never leaves this process but to Anthropic. */
function claudeOauth(p: FoundProvider): Promise<Record<string, unknown> | undefined> {
  const fromFile = (): Record<string, unknown> | undefined => {
    const r = readJson(join(p.homeAbs, '.credentials.json'));
    return r.ok && isObject(r.value) && isObject(r.value.claudeAiOauth) ? r.value.claudeAiOauth : undefined;
  };
  if (process.platform !== 'darwin') return Promise.resolve(fromFile());
  return new Promise((r) => {
    execFile('security', ['find-generic-password', '-a', process.env.USER ?? '', '-w', '-s', claudeKeychainService(p.homeAbs, p.defaultHome)], { timeout: 5000 }, (err, stdout) => {
      if (err) return r(fromFile());
      try {
        const j = JSON.parse(stdout) as Record<string, unknown>;
        r(isObject(j.claudeAiOauth) ? j.claudeAiOauth : fromFile());
      } catch {
        r(fromFile());
      }
    });
  });
}

/** The aliases Claude Code takes when its endpoint lists nothing it can ask (a subscription without a model list). */
const CLAUDE_ALIASES: ProviderModel[] = ['opus', 'sonnet', 'haiku', 'fable'].map((id) => ({ id }));

/** What Claude Code itself says of a home: its `/model` menu, its sign-in's plan, and its usage windows. */
export interface ClaudeSays {
  models?: ProviderModel[];
  plan?: string;
  /** `rate_limits_available` of its `get_usage`: false for an API key or a signed-out home. */
  available?: boolean;
  usage?: ProviderUsageWindow[];
  error?: string;
}

/** How Claude Code's usage answer names a window, and its length. */
const CLAUDE_WINDOWS: readonly [string, number][] = [
  ['five_hour', 300],
  ['seven_day', 10080],
  ['seven_day_opus', 10080],
  ['seven_day_sonnet', 10080],
];

/** A `resets_at` as Claude Code says it (RFC 3339, or seconds, or milliseconds), as epoch ms. */
function resetsAtOf(v: unknown): number | undefined {
  if (typeof v === 'number' && Number.isFinite(v)) return v < 1e12 ? v * 1000 : v;
  if (typeof v === 'string' && v.trim()) {
    const n = Number(v);
    if (Number.isFinite(n)) return n < 1e12 ? n * 1000 : n;
    const t = Date.parse(v);
    return Number.isFinite(t) ? t : undefined;
  }
  return undefined;
}

/**
 * Claude Code's `get_usage` answer read: the plan and every window it
 * names, a model's own weekly window by the model's name; the server's `limits[]` rows when the named
 * windows are absent (an Enterprise seat). `utilization` is a percentage.
 */
export function claudeUsageOf(raw: unknown): { available: boolean; plan?: string; usage: ProviderUsageWindow[] } | undefined {
  if (!isObject(raw) || typeof raw.rate_limits_available !== 'boolean') return undefined;
  const plan = str(raw.subscription_type);
  const out: ProviderUsageWindow[] = [];
  const add = (id: string, mins: number, pct: unknown, resets: unknown) => {
    if (typeof pct !== 'number' || !Number.isFinite(pct) || out.some((w) => w.id === id)) return;
    const at = resetsAtOf(resets);
    out.push({ id, usedPercent: Math.min(100, Math.max(0, Math.round(pct * 10) / 10)), windowMins: mins, ...(at !== undefined ? { resetsAt: at } : {}) });
  };
  const rl = isObject(raw.rate_limits) ? raw.rate_limits : {};
  for (const [id, mins] of CLAUDE_WINDOWS) {
    const w = rl[id];
    if (isObject(w)) add(id, mins, w.utilization, w.resets_at);
  }
  for (const m of Array.isArray(rl.model_scoped) ? rl.model_scoped : []) if (isObject(m) && str(m.display_name)) add(`seven_day:${str(m.display_name)}`, 10080, m.utilization, m.resets_at);
  for (const row of Array.isArray(rl.limits) ? rl.limits : []) {
    if (!isObject(row)) continue;
    if (row.kind === 'session') add('five_hour', 300, row.percent, row.resets_at);
    else if (row.kind === 'weekly_all') add('seven_day', 10080, row.percent, row.resets_at);
    else if (row.kind === 'weekly_scoped' && isObject(row.scope) && isObject(row.scope.model) && str(row.scope.model.display_name)) add(`seven_day:${str(row.scope.model.display_name)}`, 10080, row.percent, row.resets_at);
  }
  return { available: raw.rate_limits_available, ...(plan && !/^(none|unknown)$/i.test(plan) ? { plan: plan.toLowerCase().replace(/^claude\s+/, '') } : {}), usage: out };
}

/** Claude Code's `initialize` answer's `models` (its `/model` menu), each once, its default first as it lists it. */
export function claudeMenuOf(raw: unknown): ProviderModel[] | undefined {
  if (!isObject(raw) || !Array.isArray(raw.models)) return undefined;
  const out: ProviderModel[] = [];
  for (const m of raw.models) {
    if (!isObject(m)) continue;
    const id = str(m.value);
    if (!id || out.some((x) => x.id === id)) continue;
    const name = str(m.displayName);
    const description = str(m.description);
    const resolved = str(m.resolvedModel);
    out.push({ id, ...(name && name !== id ? { name } : {}), ...(description ? { description } : {}), ...(resolved && resolved !== id ? { resolved } : {}) });
  }
  return out;
}

/** How long one ask of Claude Code may take: its start in a login shell's PATH, its sign-in read (a token renewed), two answers. */
const CLAUDE_ASK_MS = 30_000;

/**
 * Ask Claude Code itself, as its own clients do: the
 * harness started headless in an empty directory with the home's environment (its config dir, the
 * machine's proxy variables), no tools, no hooks, no setting sources and no session kept, answers the
 * stream-json control requests `initialize` (its `/model` menu, the sign-in's plan) and `get_usage`
 * (its usage windows, read by Claude Code with its own sign-in, which it renews itself). Nothing is sent
 * to a model; no credential is read here.
 */
export async function askClaudeCode(env: Readonly<Record<string, string>>, bin?: string): Promise<ClaudeSays> {
  const exe = bin ?? (await resolveExecutableWithEnv('claude', { env: { ...process.env, ...env } }));
  const path = typeof exe === 'string' ? exe : exe?.path;
  if (!path) return { error: 'claude is not on this machine' };
  const cwd = mkdtempSync(join(tmpdir(), 'aio-claude-ask-'));
  const childEnv: Record<string, string> = { ...env };
  for (const k of ['CLAUDECODE', 'CLAUDE_CODE_ENTRYPOINT', 'CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC', 'NODE_OPTIONS']) delete childEnv[k];
  if (typeof exe === 'object' && exe?.envPath) childEnv.PATH = exe.envPath;
  const args = ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json', '--verbose', '--tools', '', '--strict-mcp-config', '--setting-sources', '', '--settings', '{"disableAllHooks":true}', '--no-session-persistence'];
  return new Promise<ClaudeSays>((done) => {
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(path, args, { cwd, env: childEnv, stdio: ['pipe', 'pipe', 'ignore'], detached: process.platform !== 'win32' });
    } catch (e) {
      rmSync(cwd, { recursive: true, force: true });
      return done({ error: `claude did not start (${(e as Error).message})` });
    }
    const says: ClaudeSays = {};
    let buf = '';
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      // The end of its input ends it (it removes its own session files then); killed only if it lingers.
      try {
        child.stdin?.end();
      } catch {}
      const kill = setTimeout(() => {
        try {
          if (child.pid !== undefined && process.platform !== 'win32') process.kill(-child.pid, 'SIGKILL');
          else child.kill('SIGKILL');
        } catch {}
      }, 5000);
      kill.unref?.();
      child.once('close', () => {
        clearTimeout(kill);
        rmSync(cwd, { recursive: true, force: true });
      });
      done(says);
    };
    const timer = setTimeout(() => {
      says.error ??= `claude did not answer in ${CLAUDE_ASK_MS / 1000} s`;
      finish();
    }, CLAUDE_ASK_MS);
    const send = (id: string, request: Record<string, unknown>) => {
      try {
        child.stdin?.write(`${JSON.stringify({ type: 'control_request', request_id: id, request })}\n`);
      } catch {}
    };
    child.on('error', (e) => {
      says.error = `claude did not start (${e.message})`;
      finish();
    });
    child.on('close', () => {
      says.error ??= says.models || says.usage ? undefined : 'claude ended without answering';
      if (says.error === undefined) delete says.error;
      finish();
    });
    child.stdout?.on('data', (d: Buffer) => {
      buf += d.toString('utf8');
      let nl: number;
      while ((nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line.startsWith('{')) continue;
        let m: { type?: string; response?: { subtype?: string; request_id?: string; response?: unknown; error?: string } };
        try {
          m = JSON.parse(line);
        } catch {
          continue;
        }
        if (m.type !== 'control_response' || !m.response) continue;
        const r = m.response;
        if (r.request_id === 'init') {
          if (r.subtype === 'success') {
            const menu = claudeMenuOf(r.response);
            if (menu) says.models = menu;
            const acct = isObject(r.response) && isObject(r.response.account) ? str(r.response.account.subscriptionType) : undefined;
            if (acct && !/^(none|unknown)$/i.test(acct)) says.plan = acct.toLowerCase().replace(/^claude\s+/, '');
          } else says.error = r.error ?? 'initialize was refused';
          send('usage', { subtype: 'get_usage', skip_behaviors: true });
        } else if (r.request_id === 'usage') {
          if (r.subtype === 'success') {
            const u = claudeUsageOf(r.response);
            if (u) {
              says.available = u.available;
              if (u.plan) says.plan = u.plan;
              says.usage = u.usage;
            }
          } else if (!/unsupported|unknown|not supported/i.test(r.error ?? '')) says.error ??= r.error;
          finish();
        }
      }
    });
    send('init', { subtype: 'initialize' });
  });
}

/** One ask of Claude Code per home at a time (a listing asks each provider; a home's files share its sign-in). */
const claudeAsked = new Map<string, Promise<ClaudeSays>>();
function claudeSaysOf(p: FoundProvider): Promise<ClaudeSays> {
  const key = `${p.homeAbs}\n${p.env.ANTHROPIC_BASE_URL ?? ''}`;
  let q = claudeAsked.get(key);
  if (!q) {
    q = askClaudeCode(p.env);
    claudeAsked.set(key, q);
    void q.finally(() => setTimeout(() => claudeAsked.delete(key), 1000));
  }
  return q;
}

async function askClaude(p: FoundProvider): Promise<{ models: ProviderModels; account?: ProviderAccount }> {
  const e = p.env;
  const r = p.report;
  if (r.access === 'cloud') return { models: { state: 'none', message: 'a cloud provider lists its models in its own console', at: Date.now() } };
  if (r.access === 'subscription') {
    // Claude Code's own answer first: its menu, its plan, its usage as its /usage reads it.
    const says = await claudeSaysOf(p);
    if (says.usage !== undefined || says.models) {
      const account: ProviderAccount = says.available === false
        ? { state: 'none', message: 'Claude Code says this home has no subscription usage (an API key, or signed out)', at: Date.now() }
        : { state: says.usage !== undefined ? 'ok' : 'failed', ...(says.plan ? { plan: says.plan } : {}), ...(says.usage?.length ? { usage: says.usage } : {}), ...(says.usage === undefined && says.error ? { message: says.error } : {}), at: Date.now() };
      return { models: says.models?.length ? { state: 'ok', ids: says.models, via: "Claude Code's /model menu", at: Date.now() } : { state: 'ok', ids: CLAUDE_ALIASES, via: "Claude Code's aliases", at: Date.now() }, account };
    }
    // An older Claude Code (no control requests), or none here: its sign-in read as it reads it.
    const o = await claudeOauth(p);
    const token = str(o?.accessToken);
    const plan = str(o?.subscriptionType);
    const tier = str(o?.rateLimitTier);
    const account: ProviderAccount = { state: 'ok', ...(plan ? { plan } : {}), ...(tier ? { tier } : {}), at: Date.now() };
    if (!token) return { models: { state: 'ok', ids: CLAUDE_ALIASES, via: "Claude Code's aliases", at: Date.now() }, account: { ...account, state: 'none', message: 'no sign-in to read here' } };
    const h = { authorization: `Bearer ${token}`, 'anthropic-beta': 'oauth-2025-04-20', 'anthropic-version': '2023-06-01' };
    const [usage, models] = await fetchAsHarness(e, [
      { url: `${ANTHROPIC}/api/oauth/usage`, headers: h },
      { url: `${ANTHROPIC}/v1/models?limit=1000`, headers: h },
    ]);
    if (usage?.status === 200) {
      try {
        const j = JSON.parse(usage.body ?? '{}') as Record<string, unknown>;
        const windows: ProviderUsageWindow[] = [];
        for (const [id, w] of Object.entries(j)) {
          if (!isObject(w) || typeof w.utilization !== 'number') continue;
          const at = str(w.resets_at) ? Date.parse(str(w.resets_at)!) : undefined;
          windows.push({ id, usedPercent: Math.round(w.utilization * 10) / 10, ...(at !== undefined && Number.isFinite(at) ? { resetsAt: at } : {}), ...(id === 'five_hour' ? { windowMins: 300 } : /^seven_day/.test(id) ? { windowMins: 10080 } : {}) });
        }
        account.usage = windows;
        const extra = isObject(j.extra_usage) ? j.extra_usage : undefined;
        if (extra && extra.is_enabled === true && typeof extra.used_credits === 'number') account.credits = `${extra.used_credits}${typeof extra.monthly_limit === 'number' ? ` / ${extra.monthly_limit}` : ''}`;
      } catch {}
    } else if (usage?.status === 401) {
      account.state = 'expired';
      account.message = "the sign-in has expired here; Claude Code renews it when it next runs";
    } else {
      account.state = 'failed';
      account.message = httpWhy(usage, 'usage');
    }
    const ids = models?.status === 200 ? modelsFromBody(models.body, true) : undefined;
    return { models: ids?.length ? { state: 'ok', ids, via: 'GET /v1/models (sign-in)', at: Date.now() } : { state: 'ok', ids: CLAUDE_ALIASES, via: "Claude Code's aliases", at: Date.now() }, account };
  }
  // A gateway or an API key: as Claude Code asks it (gateway model discovery), with that config's own key.
  const base = (str(e.ANTHROPIC_BASE_URL) ?? ANTHROPIC).replace(/\/+$/, '');
  const helper = str(p.doc.apiKeyHelper);
  const key = str(e.ANTHROPIC_AUTH_TOKEN) ?? str(e.ANTHROPIC_API_KEY) ?? (helper ? await runHelper(helper, e) : undefined);
  if (!key) return { models: { state: 'failed', message: 'no key in this config (ANTHROPIC_AUTH_TOKEN, ANTHROPIC_API_KEY or apiKeyHelper)', at: Date.now() } };
  const headers: Record<string, string> = {
    'anthropic-version': '2023-06-01',
    ...customHeaders(e.ANTHROPIC_CUSTOM_HEADERS),
    ...(str(e.ANTHROPIC_AUTH_TOKEN) || helper ? { authorization: `Bearer ${key}` } : {}),
    ...(str(e.ANTHROPIC_API_KEY) || helper ? { 'x-api-key': key } : {}),
  };
  const [a] = await fetchAsHarness(e, [{ url: `${base}/v1/models?limit=1000`, headers }]);
  if (a?.status !== 200) return { models: failed(httpWhy(a, `GET ${base}/v1/models`)) };
  const ids = modelsFromBody(a.body);
  return { models: ids ? { state: 'ok', ids, via: `GET ${base}/v1/models`, at: Date.now() } : failed(`GET ${base}/v1/models: an answer of another shape`) };
}

/** `codex app-server` asked once, as Codex's own clients ask it: the account, its rate limits, the models. */
async function codexAppServer(p: FoundProvider): Promise<{ account?: Record<string, unknown>; limits?: Record<string, unknown>; models?: unknown[]; error?: string }> {
  const exe = await resolveExecutableWithEnv('codex', { env: { ...process.env, ...p.env } });
  if (!exe) return { error: 'codex is not on this machine' };
  return new Promise((resolveP) => {
    const childEnv: Record<string, string> = { ...p.env, ...(exe.envPath ? { PATH: exe.envPath } : {}) };
    delete childEnv.NODE_OPTIONS;
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(exe.path, ['app-server'], { env: childEnv, stdio: ['pipe', 'pipe', 'ignore'] });
    } catch {
      return resolveP({ error: 'codex is not on this machine' });
    }
    const got: { account?: Record<string, unknown>; limits?: Record<string, unknown>; models?: unknown[]; error?: string } = {};
    let buf = '';
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      try {
        child.kill();
      } catch {}
      resolveP(got);
    };
    const timer = setTimeout(() => {
      got.error ??= 'codex app-server did not answer in time';
      finish();
    }, REQUEST_MS);
    child.on('error', () => {
      got.error = 'codex is not on this machine';
      finish();
    });
    child.on('close', finish);
    child.stdin!.on('error', finish);
    const rows: unknown[] = [];
    const cursors = new Set<string>();
    const answered = new Set<number>();
    let pageId = 4;
    const listPage = (cursor?: string) => send({ jsonrpc: '2.0', id: pageId, method: 'model/list', params: {
      limit: 100, ...(cursor ? { cursor } : {}), ...(p.report.modelProvider ? { modelProvider: p.report.modelProvider } : {}),
    } });
    child.stdout!.setEncoding('utf8').on('data', (d: string) => {
      buf += d;
      let nl: number;
      while (!done && (nl = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        let m: { id?: number; result?: Record<string, unknown>; error?: { message?: string } };
        try {
          m = JSON.parse(line);
        } catch {
          continue;
        }
        if (m.id === 2) got.account = m.result;
        if (m.id === 3) got.limits = m.result;
        if (m.id === pageId) {
          const data = m.result?.data;
          if (Array.isArray(data)) rows.push(...data.slice(0, 500 - rows.length));
          const cursor = str(m.result?.nextCursor);
          if (cursor && !cursors.has(cursor) && cursors.size < 500 && rows.length < 500) {
            cursors.add(cursor);
            pageId++;
            listPage(cursor);
          } else if (Array.isArray(data) || rows.length) got.models = rows;
        }
        if (m.error && m.id !== undefined && m.id > 1) got.error ??= m.error.message;
        if (m.id === 2 || m.id === 3 || m.id === pageId) answered.add(m.id);
        if (answered.has(2) && answered.has(3) && answered.has(pageId)) finish();
      }
    });
    const send = (o: unknown) => child.stdin!.write(`${JSON.stringify(o)}\n`);
    send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { clientInfo: { name: 'aio-exec', version: '1' } } });
    send({ jsonrpc: '2.0', method: 'initialized' });
    send({ jsonrpc: '2.0', id: 2, method: 'account/read', params: {} });
    send({ jsonrpc: '2.0', id: 3, method: 'account/rateLimits/read' });
    listPage();
  });
}

const codexServed = new Map<string, Promise<Awaited<ReturnType<typeof codexAppServer>>>>();

async function askCodex(p: FoundProvider): Promise<{ models: ProviderModels; account?: ProviderAccount }> {
  const r = p.report;
  const c = p.codex!;
  if (r.access === 'subscription') {
    // Profiles share a sign-in, but different model providers can have different effort menus.
    const key = JSON.stringify([p.homeAbs, r.modelProvider]);
    let q = codexServed.get(key);
    if (!q) {
      q = codexAppServer(p);
      codexServed.set(key, q);
      void q.finally(() => setTimeout(() => codexServed.delete(key), 1000));
    }
    const a = await q;
    const acct = isObject(a.account?.account) ? (a.account!.account as Record<string, unknown>) : undefined;
    const rl = isObject(a.limits?.rateLimits) ? (a.limits!.rateLimits as Record<string, unknown>) : undefined;
    const usage: ProviderUsageWindow[] = [];
    for (const id of ['primary', 'secondary']) {
      const w = rl?.[id];
      if (!isObject(w) || typeof w.usedPercent !== 'number') continue;
      usage.push({ id, usedPercent: w.usedPercent, ...(typeof w.resetsAt === 'number' ? { resetsAt: w.resetsAt * 1000 } : {}), ...(typeof w.windowDurationMins === 'number' ? { windowMins: w.windowDurationMins } : {}) });
    }
    const credits = isObject(rl?.credits) && typeof (rl!.credits as Record<string, unknown>).balance === 'string' ? String((rl!.credits as Record<string, unknown>).balance).replace(/\.0+$/, '') : undefined;
    const plan = str(acct?.planType) ?? str(rl?.planType);
    const account: ProviderAccount = a.account || a.limits ? { state: 'ok', ...(plan ? { plan } : {}), ...(usage.length ? { usage } : {}), ...(credits ? { credits } : {}), at: Date.now() } : { state: 'failed', message: a.error ?? 'codex app-server said nothing', at: Date.now() };
    const ids: ProviderModel[] = (a.models ?? []).flatMap((m) => {
      if (!isObject(m) || m.hidden === true) return [];
      const id = str(m.model) ?? str(m.id);
      const name = str(m.displayName);
      return id ? [{ id, ...(name && name !== id ? { name } : {}), ...modelMenu(m) }] : [];
    });
    return { models: a.models ? { state: 'ok', ids, via: 'codex app-server model/list', at: Date.now() } : failed(a.error ?? 'codex app-server listed no models'), account };
  }
  const base = (r.baseUrl ?? OPENAI).replace(/\/+$/, '');
  const url = codexUrl(`${base}/models`, c.table);
  const headers: Record<string, string> = {};
  if (isObject(c.table.http_headers)) for (const [k, v] of Object.entries(c.table.http_headers)) if (typeof v === 'string') headers[k] = v;
  if (isObject(c.table.env_http_headers)) for (const [k, v] of Object.entries(c.table.env_http_headers)) if (typeof v === 'string' && str(p.env[v])) headers[k] = p.env[v]!;
  const k = await codexKey(p);
  if ('error' in k) return { models: failed(k.error) };
  const ask = (key: string | undefined) => fetchAsHarness(p.env, [{ url, headers: key ? { ...headers, authorization: `Bearer ${key}` } : headers }]);
  let [a] = await ask(k.key);
  // Codex's own retry: a 401 runs the auth command again, once, and asks with the new token.
  if (a?.status === 401 && codexAuthOf(c.table)) {
    const again = await codexKey(p, true);
    if ('error' in again) return { models: failed(again.error) };
    [a] = await ask(again.key);
  }
  const shownUrl = `${base}/models`;
  if (a?.status !== 200) return { models: failed(httpWhy(a, `GET ${shownUrl}`)) };
  const ids = modelsFromBody(a.body, r.baseUrl === undefined);
  return { models: ids ? { state: 'ok', ids, via: `GET ${shownUrl}`, at: Date.now() } : failed(`GET ${shownUrl}: an answer of another shape`) };
}

/** A Codex provider's `query_params` on a URL (an Azure `api-version`), as Codex adds them to every request. */
function codexUrl(url: string, table: Record<string, unknown>): string {
  if (!isObject(table.query_params)) return url;
  const u = new URL(url);
  for (const [k, v] of Object.entries(table.query_params)) if (typeof v === 'string') u.searchParams.set(k, v);
  return u.toString();
}

/** A Codex provider's `[model_providers.<id>.auth]`: the command that prints its bearer token, with Codex's defaults. */
interface CodexAuthCommand {
  command: string;
  args: string[];
  timeoutMs: number;
  /** 0: the token is kept until a 401 asks for another. */
  refreshMs: number;
  cwd?: string;
}

/** Codex's defaults for an auth command (`timeout_ms`, `refresh_interval_ms`). */
const CODEX_AUTH_TIMEOUT_MS = 5_000;
const CODEX_AUTH_REFRESH_MS = 300_000;

function codexAuthOf(table: Record<string, unknown>): CodexAuthCommand | undefined {
  const a = table.auth;
  if (!isObject(a)) return undefined;
  const command = str(a.command);
  if (!command) return undefined;
  const num = (v: unknown, d: number) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : d);
  const timeoutMs = num(a.timeout_ms, CODEX_AUTH_TIMEOUT_MS);
  return {
    command,
    args: Array.isArray(a.args) ? a.args.filter((x): x is string => typeof x === 'string') : [],
    timeoutMs: timeoutMs > 0 ? timeoutMs : CODEX_AUTH_TIMEOUT_MS,
    refreshMs: num(a.refresh_interval_ms, CODEX_AUTH_REFRESH_MS),
    ...(str(a.cwd) ? { cwd: str(a.cwd) } : {}),
  };
}

/** Tokens an auth command printed, kept as Codex keeps them (by home, provider and command): never logged, never reported. */
const codexTokens = new Map<string, { token: string; at: number }>();
const codexTokenRuns = new Map<string, Promise<{ key: string } | { error: string }>>();

/**
 * A Codex provider's key, obtained as Codex obtains it: the auth command's output (kept
 * `refresh_interval_ms`, run again on a 401 when `fresh`), else `experimental_bearer_token`, else the
 * variable `env_key` names, else (OpenAI's own, with an API key) the key in `auth.json` or `OPENAI_API_KEY`.
 */
async function codexKey(p: FoundProvider, fresh = false): Promise<{ key?: string } | { error: string }> {
  const c = p.codex!;
  const t = c.table;
  const auth = codexAuthOf(t);
  if (auth) {
    const id = `${p.homeAbs}\n${c.name}\n${JSON.stringify(auth)}`;
    const had = codexTokens.get(id);
    if (!fresh && had && (auth.refreshMs === 0 || Date.now() - had.at < auth.refreshMs)) return { key: had.token };
    let run = codexTokenRuns.get(id);
    if (!run) {
      run = runCodexAuth(auth, p).then((r) => {
        if ('key' in r) codexTokens.set(id, { token: r.key, at: Date.now() });
        return r;
      });
      codexTokenRuns.set(id, run);
      void run.finally(() => codexTokenRuns.delete(id));
    }
    return run;
  }
  const bearer = str(t.experimental_bearer_token);
  if (bearer) return { key: bearer };
  const keyName = str(t.env_key);
  if (keyName) {
    const v = str(p.env[keyName]);
    return v ? { key: v } : { error: `${keyName} is not set in this machine's environment (Codex reads the key from it)` };
  }
  if (p.report.access === 'api-key') {
    const v = str(c.auth.OPENAI_API_KEY) ?? str(p.env.OPENAI_API_KEY);
    if (v) return { key: v };
  }
  return {};
}

/**
 * Run an auth command as Codex runs it: a bare name found on the harness's PATH (the login shell's when
 * the executor's lacks it), a relative path from `cwd` (the config home by default), the harness's
 * environment, no input, `timeout_ms`; its trimmed output is the token. A failure says the command and
 * how it failed, never what it printed.
 */
async function runCodexAuth(a: CodexAuthCommand, p: FoundProvider): Promise<{ key: string } | { error: string }> {
  const cwd = a.cwd ? (isAbsolute(a.cwd) ? a.cwd : resolve(p.homeAbs, a.cwd)) : p.homeAbs;
  const env: Record<string, string> = { ...p.env };
  delete env.NODE_OPTIONS;
  let program = a.command;
  if (isAbsolute(program)) {
    // as written
  } else if (program.includes('/')) program = resolve(cwd, program);
  else {
    const exe = await resolveExecutableWithEnv(program, { env: { ...process.env, ...p.env } });
    if (!exe) return { error: `the auth command \`${a.command}\` is not on this machine's PATH` };
    program = exe.path;
    if (exe.envPath) env.PATH = exe.envPath;
  }
  return new Promise((done) => {
    execFile(program, a.args, { cwd, env, timeout: a.timeoutMs, killSignal: 'SIGKILL', maxBuffer: 256 * 1024, encoding: 'utf8' }, (err, stdout, stderr) => {
      const what = `the auth command \`${a.command}\``;
      if (err) {
        const e = err as NodeJS.ErrnoException & { killed?: boolean; signal?: string | null; code?: number | string };
        if (e.killed || e.signal === 'SIGKILL') return done({ error: `${what} did not finish in ${a.timeoutMs} ms` });
        if (typeof e.code === 'string') return done({ error: `${what} did not start (${e.code})` });
        const out = String(stdout ?? '').trim();
        const last = String(stderr ?? '').trim().split(/\r?\n/).pop()?.slice(0, 200);
        const why = last && !(out && last.includes(out)) ? last : undefined;
        return done({ error: `${what} exited with status ${e.code ?? '?'}${why ? `: ${why}` : ''}` });
      }
      const token = String(stdout).trim();
      done(token ? { key: token } : { error: `${what} printed no token` });
    });
  });
}

interface ProviderAnswer {
  models: ProviderModels;
  account?: ProviderAccount;
  selection?: { model: string; effort?: string };
}

async function askAgy(p: FoundProvider): Promise<ProviderAnswer> {
  const exe = await resolveExecutableWithEnv(p.agyBin ?? 'agy', { env: p.env });
  if (!exe) return { models: failed('agy is not on this machine') };
  const env = { ...p.env, ...(exe.envPath ? { PATH: exe.envPath } : {}) };
  return new Promise((done) => {
    execFile(exe.path, ['models'], { env, cwd: tmpdir(), timeout: REQUEST_MS, killSignal: 'SIGKILL', maxBuffer: 256 * 1024, encoding: 'utf8' }, (err, stdout, stderr) => {
      // The CLI can include authentication details in diagnostics. Never return raw output.
      if (err?.killed) return done({ models: failed('agy models timed out') });
      const { ids, effort } = agyMenu(stdout, p.report.model);
      if (err || !ids.length) {
        const login = /\b(?:please sign in|sign[- ]in required|not (?:signed|logged) in)\b/i;
        if (login.test(stderr) || login.test(stdout)) return done({ models: failed('Antigravity sign-in required') });
        return done({ models: failed(err ? 'agy models failed' : 'agy models returned no model IDs') });
      }
      const model = ids.find(m => m.isDefault)?.id;
      done({
        models: { state: 'ok', ids, via: 'agy models', at: Date.now() },
        ...(model ? { selection: { model, ...(effort ? { effort } : {}) } } : {}),
      });
    }).stdin?.end();
  });
}

/** A provider's models and (a subscription's) plan and usage, asked here now. */
export async function askProvider(p: FoundProvider): Promise<ProviderAnswer> {
  try {
    if (p.report.broken) return { models: failed(p.report.broken) };
    if (p.report.kind === 'claude-code') return await askClaude(p);
    if (p.report.kind === 'codex') return await askCodex(p);
    if (p.report.kind === 'agy') return await askAgy(p);
    return { models: { state: 'none', message: `${p.report.kind} lists its models only inside a session`, at: Date.now() } };
  } catch (e) {
    return { models: failed((e as Error).message) };
  }
}

// ---- candidates ---------------------------------------------------------------------------------

/** The kind a path added with none names: a `config.toml` or a Codex home is Codex; a Claude Code home or a JSON file is Claude Code. */
function kindOfPath(abs: string): 'claude-code' | 'codex' {
  if (abs.endsWith('config.toml')) return 'codex';
  if (isDir(abs)) {
    if (['settings.json', '.credentials.json', 'projects'].some((n) => existsSync(join(abs, n)))) return 'claude-code';
    if (['config.toml', 'auth.json'].some((n) => existsSync(join(abs, n)))) return 'codex';
  }
  return !abs.endsWith('.json') && /codex/.test(abs) ? 'codex' : 'claude-code';
}

/** How much one look for candidates reads: folders one level deep, small regular files, a bounded number of them, briefly. */
const CANDIDATE_FILES = 200;
const CANDIDATE_MS = 400;
const JSON_BYTES = 256 * 1024;
const SCRIPT_BYTES = 64 * 1024;
const SCRIPT_LINES = 40;
/** The shell files read (as text, never run) for aliases and functions that start a harness. */
const RC_FILES = ['.zshrc', '.bashrc', '.bash_aliases', '.zprofile', '.profile'];
/** The folders of scripts read the same way. */
const BIN_DIRS = ['.local/bin', 'bin'];
/** Folders of the home never looked into (caches, package stores, the trash, the bin folders read as scripts). */
const SKIP_DIRS = new Set(['.Trash', '.cache', '.npm', '.pnpm-store', '.git', '.local', '.cargo', '.rustup', '.nvm', '.m2', '.gradle']);
/** The variables that make a JSON document a Claude Code settings file even when the stricter check does not. */
const CLAUDE_ENV_KEYS = ['ANTHROPIC_BASE_URL', 'ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_API_KEY', 'ANTHROPIC_MODEL'];

/** The kinds a candidate is found for (`ProviderCandidate.kind`). */
type CandidateKind = 'claude-code' | 'codex';
interface Seen {
  kind: CandidateKind;
  /** Absolute, as found (not resolved through links). */
  path: string;
  shape: ProviderCandidate['shape'];
  from: string[];
}

/** Whether a JSON document would do as a Claude Code settings file: shaped as one, or its `env` naming an endpoint, a key or a model. */
function claudeLike(doc: unknown, top: Set<string>): boolean {
  if (settingsShaped(doc, top)) return true;
  return isObject(doc) && isObject(doc.env) && CLAUDE_ENV_KEYS.some((k) => typeof (doc.env as Record<string, unknown>)[k] === 'string');
}

/** Whether a Codex `config.toml` chooses a model or a provider (not another tool's config of the same name). */
function codexLike(cfg: Record<string, unknown>): boolean {
  return ['model', 'model_provider', 'model_providers', 'profiles'].some((k) => k in cfg);
}

/** A shell word as written (quotes taken off), `~`, `$HOME` and `${HOME}` expanded; undefined when anything else in it is dynamic or it is not absolute. */
function shellPath(word: string, home: string): string | undefined {
  let w = word.replace(/^"(.*)"$/s, '$1').replace(/^'(.*)'$/s, '$1');
  w = w.replace(/^~(?=\/|$)/, home).replace(/^\$\{HOME\}(?=\/|$)/, home).replace(/^\$HOME(?=\/|$)/, home);
  if (/[$`*?{}()<>|;&\s]/.test(w) || !isAbsolute(w)) return undefined;
  return resolve(w);
}

const WORD = String.raw`("[^"]*"|'[^']*'|[^\s;&|)'"]+)`;

/**
 * The files and homes a piece of shell starts a harness with: Claude Code with `--settings <file>` or
 * `CLAUDE_CONFIG_DIR=<dir>`, Codex with `CODEX_HOME=<dir>`. Read as text; nothing dynamic is guessed.
 */
function harnessUses(text: string, home: string): { kind: CandidateKind; shape: Seen['shape']; path: string }[] {
  const out: { kind: CandidateKind; shape: Seen['shape']; path: string }[] = [];
  const runs = (cmd: string) => new RegExp(String.raw`(^|[\s;&|(])(?:[\w.~$/{}-]*/)?${cmd}(?=$|[\s;&|)])`, 'm').test(text);
  const each = (re: RegExp, kind: CandidateKind, shape: Seen['shape']) => {
    for (const m of text.matchAll(re)) {
      const p = m[1]!.startsWith('{') ? undefined : shellPath(m[1]!, home);
      if (p) out.push({ kind, shape, path: p });
    }
  };
  if (runs('claude')) {
    each(new RegExp(String.raw`--settings(?:=|\s+)${WORD}`, 'g'), 'claude-code', 'settings-file');
    each(new RegExp(String.raw`\bCLAUDE_CONFIG_DIR=${WORD}`, 'g'), 'claude-code', 'config-home');
  }
  if (runs('codex')) each(new RegExp(String.raw`\bCODEX_HOME=${WORD}`, 'g'), 'codex', 'config-home');
  return out;
}

/** A shell file's aliases and one-line functions: their name and the text they run. */
function shellDefs(text: string): { what: 'alias' | 'function'; name: string; body: string }[] {
  const out: { what: 'alias' | 'function'; name: string; body: string }[] = [];
  for (const line of text.split(/\r?\n/)) {
    const a = /^\s*alias\s+(?:--\s+)?([\w.:+-]+)=('([^']*)'|"([^"]*)"|(\S+))/.exec(line);
    if (a) {
      out.push({ what: 'alias', name: a[1]!, body: a[3] ?? a[4] ?? a[5] ?? '' });
      continue;
    }
    const f = /^\s*(?:function\s+([\w.:+-]+)\s*(?:\(\))?|([\w.:+-]+)\s*\(\))\s*\{(.*)\}\s*;?\s*$/.exec(line);
    if (f) out.push({ what: 'function', name: (f[1] ?? f[2])!, body: f[3]! });
  }
  return out;
}

/**
 * The files and homes on this machine that are not providers yet but could be added by path
 * (`providers.add`), each described as it would be once added: found from the files alone, a folder
 * deep, in a bounded number of small files read (`CANDIDATE_FILES`, `CANDIDATE_MS`), and described by
 * `findProviders` with them taken as added (nothing written, nothing asked over the network). One
 * whose id is already a provider's is not a candidate; the key is named, never read out.
 */
export function findCandidates(ctx: ProviderContext = {}, o: { kind?: string } = {}): ProviderCandidate[] {
  const env = ctx.env ?? process.env;
  const home = resolve(ctx.home ?? (env.HOME?.trim() || homedir()));
  const abs = (p: string) => (p === '~' ? home : p.startsWith('~/') ? join(home, p.slice(2)) : resolve(home, p));
  const shown = (p: string) => tildePath(p, home);
  const top = claudeTopKeys(ctx.schemas?.['claude-code']);
  const end = Date.now() + CANDIDATE_MS;
  let budget = CANDIDATE_FILES;
  const seen = new Map<string, Seen>();
  const want = (k: CandidateKind) => o.kind === undefined || o.kind === k;
  const add = (kind: CandidateKind, path: string, shape: Seen['shape'], from: string) => {
    if (!want(kind) || !existsSync(path)) return;
    const key = `${kind}\n${path}`;
    const s = seen.get(key) ?? { kind, path, shape, from: [] };
    if (!s.from.includes(from)) s.from.push(from);
    seen.set(key, s);
  };
  /** A small regular file's text, counted against the budget; undefined past it or when too large. */
  const read = (path: string, max: number): string | undefined => {
    if (budget <= 0 || Date.now() > end) return undefined;
    try {
      const st = statSync(path);
      if (!st.isFile() || st.size > max) return undefined;
      budget--;
      return readFileSync(path, 'utf8');
    } catch {
      return undefined;
    }
  };
  const list = (dir: string): string[] => {
    try {
      return readdirSync(dir).sort();
    } catch {
      return [];
    }
  };
  const launcherFiles = new Set((ctx.launcherConfigs ?? launcherConfigsOf(home)).map((f) => resolve(f)));
  const skipFiles = new Set([...launcherFiles, ...(ctx.stateFile ? [resolve(ctx.stateFile)] : [])]);
  /** Every settings-shaped JSON file of a folder (its own `settings.json` aside: that is the folder as a home). */
  const jsonIn = (dir: string) => {
    for (const name of list(dir)) {
      if (!name.endsWith('.json') || name.startsWith('.') || name === 'settings.json') continue;
      const f = join(dir, name);
      if (skipFiles.has(f)) continue;
      const text = read(f, JSON_BYTES);
      if (text === undefined) continue;
      try {
        if (claudeLike(JSON.parse(text), top)) add('claude-code', f, 'settings-file', `dir:${shown(dir)}`);
      } catch {}
    }
  };
  const claudeHome = (dir: string) => ['settings.json', '.credentials.json', 'projects'].some((n) => existsSync(join(dir, n)));
  /** A folder holding a Codex `config.toml` that chooses a model or a provider. */
  const codexHome = (dir: string, from: string, loose = false) => {
    const text = read(join(dir, 'config.toml'), JSON_BYTES);
    let ok = loose && existsSync(join(dir, 'auth.json'));
    if (text !== undefined) {
      try {
        ok ||= codexLike(parseToml(text));
      } catch {
        ok ||= loose;
      }
    }
    if (ok) add('codex', dir, 'config-home', from);
  };
  const config = join(home, '.config');
  const dotDirs = list(home).filter((n) => n.startsWith('.') && n.length > 1 && !SKIP_DIRS.has(n) && isDir(join(home, n)));
  const configDirs = list(config).filter((n) => !n.startsWith('.') && isDir(join(config, n)));

  // Claude Code's homes this machine knows: their other settings files (a stricter check found none of them).
  const knownClaude = [join(home, '.claude'), ...(env.CLAUDE_CONFIG_DIR?.trim() ? [abs(env.CLAUDE_CONFIG_DIR)] : []), join(config, 'claude')];
  for (const i of ctx.instances ?? []) {
    const l = isObject(i.launch) ? i.launch : {};
    const dir = i.kind === 'claude-code' ? (str(l.configDir) ?? str(i.env?.CLAUDE_CONFIG_DIR)) : undefined;
    if (dir) knownClaude.push(abs(dir));
  }
  if (want('claude-code')) for (const d of knownClaude) if (isDir(d)) jsonIn(d);
  // Other Claude Code homes (`~/.claude-*`, `~/.config/claude-*`) and Codex homes (`~/.codex-*`, `~/.config/codex*`).
  for (const [parent, names] of [[home, dotDirs], [config, configDirs]] as const) {
    for (const n of names) {
      const dir = join(parent, n);
      if (want('claude-code') && (parent === home ? /^\.claude-./ : /^claude-./).test(n) && claudeHome(dir)) {
        add('claude-code', dir, 'config-home', `dir:${shown(parent)}`);
        jsonIn(dir);
      }
      if (want('codex') && (parent === home ? /^\.codex-./ : /^codex/).test(n)) codexHome(dir, `dir:${shown(parent)}`, true);
    }
  }
  // What the shell's aliases and one-line functions start, and the home's scripts.
  for (const rc of RC_FILES) {
    const text = read(join(home, rc), JSON_BYTES);
    for (const d of text === undefined ? [] : shellDefs(text)) for (const u of harnessUses(d.body, home)) add(u.kind, u.path, u.shape, `${d.what}:${d.name}@${shown(join(home, rc))}`);
  }
  for (const f of launcherFiles) {
    const r = readJson(f);
    if (!r.ok || !isObject(r.value) || !isObject(r.value.harnesses)) continue;
    const launcher = basename(dirname(f)).replace(/^\./, '');
    for (const [name, h] of Object.entries(r.value.harnesses)) {
      if (!isObject(h)) continue;
      const e = isObject(h.env) ? h.env : {};
      const words = `${typeof h.cmd === 'string' ? h.cmd : ''} ${Object.entries(e).map(([k, v]) => `${k}=${typeof v === 'string' ? v : ''}`).join(' ')}`;
      const kind = String(h.kind ?? h.cmd ?? name);
      for (const u of harnessUses(`${/codex/.test(kind) ? 'codex' : /claude/.test(kind) ? 'claude' : ''} ${words}`, home)) if (u.shape === 'config-home') add(u.kind, u.path, u.shape, `launcher:${launcher}:${name}`);
    }
  }
  for (const b of BIN_DIRS) {
    const dir = join(home, b);
    for (const name of list(dir)) {
      const f = join(dir, name);
      try {
        if ((statSync(f).mode & 0o111) === 0) continue;
      } catch {
        continue;
      }
      const text = read(f, SCRIPT_BYTES);
      if (text === undefined || text.includes('\0')) continue;
      for (const u of harnessUses(text.split('\n').slice(0, SCRIPT_LINES).join('\n'), home)) add(u.kind, u.path, u.shape, `script:${shown(f)}`);
    }
  }
  // Settings files and Codex homes anywhere a folder deep: `~/.config/<name>/`, `~/*.json`, `~/.<name>/`.
  for (const n of configDirs) {
    if (want('claude-code')) jsonIn(join(config, n));
    if (want('codex')) codexHome(join(config, n), `dir:${shown(config)}`);
  }
  if (want('claude-code')) jsonIn(home);
  for (const n of dotDirs) {
    if (want('claude-code')) jsonIn(join(home, n));
    if (want('codex')) codexHome(join(home, n), `dir:${shown(home)}`);
  }
  return describeCandidates(ctx, [...seen.values()]);
}

/** Each candidate as `findProviders` describes it once added; one already a provider dropped, one id once. */
function describeCandidates(ctx: ProviderContext, seen: Seen[]): ProviderCandidate[] {
  if (!seen.length) return [];
  const home = resolve(ctx.home ?? ((ctx.env ?? process.env).HOME?.trim() || homedir()));
  const have = new Set(findProviders(ctx).map((p) => p.report.id));
  const found = findProviders({ ...ctx, alsoAdded: seen.map((s) => ({ kind: s.kind, path: s.path })) });
  const byId = new Map<string, ProviderCandidate>();
  for (const s of seen) {
    const p = found.find((x) => x.report.kind === s.kind && x.addedAs?.includes(s.path));
    if (!p || have.has(p.report.id)) continue;
    const had = byId.get(p.report.id);
    if (had) {
      for (const f of s.from) if (!had.from.includes(f)) had.from.push(f);
      continue;
    }
    const r = p.report;
    byId.set(r.id, {
      path: tildePath(s.path, home),
      kind: s.kind,
      shape: s.shape,
      id: r.id,
      from: [...s.from],
      access: r.access,
      ...(r.baseUrl !== undefined ? { baseUrl: r.baseUrl } : {}),
      ...(r.official !== undefined ? { official: r.official } : {}),
      ...(r.model !== undefined ? { model: r.model } : {}),
      ...(r.keyFrom !== undefined ? { keyFrom: r.keyFrom } : {}),
      ...(r.modelProvider !== undefined ? { modelProvider: r.modelProvider } : {}),
      ...(r.profile !== undefined ? { profile: r.profile } : {}),
      ...(r.broken !== undefined ? { broken: r.broken } : {}),
    });
  }
  return [...byId.values()];
}

// ---- the service --------------------------------------------------------------------------------

/** The files in a provider's home its harness reads to reach models, by kind (besides its settings file). */
const PROVIDER_FILES: Readonly<Record<string, readonly string[]>> = {
  'claude-code': ['settings.json', '.credentials.json'],
  codex: ['config.toml', 'auth.json'],
  agy: ['settings.json', 'antigravity-oauth-token'],
};

interface Asked {
  at: number;
  value?: ProviderAnswer;
  running?: Promise<void>;
}

/**
 * This machine's providers, with what was asked of each kept `PROVIDER_TTL_MS`. One per executor
 * (its runtimes share it).
 */
export class ProviderService {
  private readonly asked = new Map<string, Asked>();
  /** The last models each provider listed, by its id, whatever changed since (a launch reads it, never waits). */
  private readonly lastModels = new Map<string, ProviderModels>();
  private homesSeen: string | undefined;
  private homesListener: ((found: readonly FoundProvider[]) => void) | undefined;

  constructor(private readonly ctx: () => ProviderContext) {}

  find(): FoundProvider[] {
    const found = findProviders(this.ctx());
    if (this.homesListener) {
      const seen = JSON.stringify([...new Set(found.map((p) => `${p.report.kind}\0${p.homeAbs}`))].sort());
      if (seen !== this.homesSeen) {
        this.homesSeen = seen;
        this.homesListener(found);
      }
    }
    return found;
  }

  /** `cb` with the providers whenever a finding (a listing, an add, a remove) names another set of homes than the one before; the next finding always does. */
  onHomes(cb: (found: readonly FoundProvider[]) => void): void {
    this.homesListener = cb;
    this.homesSeen = undefined;
  }

  /** `providers.list`: each provider with its models and usage; `refresh` asks every one again now. */
  async list(o: { refresh?: boolean; id?: string } = {}): Promise<ProvidersAnswer> {
    const found = this.find().filter((p) => o.id === undefined || p.report.id === o.id);
    const now = Date.now();
    const waits: Promise<void>[] = [];
    for (const p of found) {
      const key = this.keyOf(p);
      const a = this.asked.get(key);
      if (a?.running) {
        waits.push(a.running);
        continue;
      }
      if (!o.refresh && a && now - a.at < PROVIDER_TTL_MS) continue;
      const entry: Asked = { at: a?.at ?? 0, ...(a?.value ? { value: a.value } : {}) };
      entry.running = askProvider(p).then((v) => {
        entry.value = v;
        if (v.models.state === 'ok') this.lastModels.set(p.report.id, v.models);
        entry.at = Date.now();
        delete entry.running;
      });
      this.asked.set(key, entry);
      waits.push(entry.running);
    }
    // Some agy versions spend several seconds loading their first model list. Don't
    // freeze an empty report in the host cache, or delay a warm menu on a refresh.
    const coldAgy = found.some(p => p.report.kind === 'agy' && !this.asked.get(this.keyOf(p))?.value);
    if (waits.length) await Promise.race([Promise.all(waits), new Promise((r) => setTimeout(r, o.refresh || coldAgy ? 8_500 : LIST_WAIT_MS).unref())]);
    return {
      at: Date.now(),
      providers: found.map((p) => {
        const v = this.asked.get(this.keyOf(p))?.value;
        return { ...p.report, ...v?.selection, ...(v?.models ? { models: v.models } : {}), ...(v?.account ? { account: v.account } : {}) };
      }),
    };
  }

  /**
   * What an answer was asked from: the id, the time of every file the harness reads for it (its
   * settings file and its home's own beneath it, its sign-in, Codex's `config.toml` and `auth.json`) and
   * how it reaches models as found now. A change to any of them asks it again.
   */
  private keyOf(p: FoundProvider): string {
    const r = p.report;
    const files = new Set<string>(p.fileAbs ? [p.fileAbs] : []);
    for (const f of PROVIDER_FILES[r.kind] ?? []) files.add(join(p.homeAbs, f));
    const times = [...files].map((f) => {
      try {
        return statSync(f).mtimeMs;
      } catch {
        return 0;
      }
    });
    return JSON.stringify([r.id, times, p.agyBin, r.access, r.keyFrom ?? null, r.baseUrl ?? null, r.broken ?? null]);
  }

  /**
   * The provider a session of instance `instance` (of kind `kind`) starts with, as found now, with the
   * models it listed last (never asked here: a launch does not wait; a provider not asked yet is asked
   * now, for the next one): the one its run names, else the one that instance's own launch uses, else
   * the kind's default.
   */
  forLaunch(kind: string, instance: string, id: string | undefined): { found: FoundProvider; models?: ProviderModels } | undefined {
    const all = this.find().filter((p) => p.report.kind === kind);
    const found = id !== undefined ? all.find((p) => p.report.id === id) : (all.find((p) => p.report.usedBy?.includes(`instance:${instance}`)) ?? all.find((p) => p.report.default));
    if (!found) return undefined;
    const models = this.lastModels.get(found.report.id);
    if (!models && !this.asked.get(this.keyOf(found))?.running) void this.list({ id: found.report.id }).catch(() => undefined);
    return { found, ...(models ? { models } : {}) };
  }

  /** `providers.candidates`: the files and homes here that could be added, each as it would be as a provider. */
  candidates(o: { kind?: string } = {}): ProviderCandidatesAnswer {
    return { candidates: findCandidates(this.ctx(), o), at: Date.now() };
  }

  /**
   * `providers.add`: a settings file or a config home the owner names; it is listed from then on, and
   * its models and usage are asked at once (a listing right after shows them).
   */
  add(path: string, kind?: string): { ok: true; value: ProvidersAnswer['providers'] } | { ok: false; message: string } {
    const c = this.ctx();
    const home = resolve(c.home ?? homedir());
    const abs = path === '~' ? home : path.startsWith('~/') ? join(home, path.slice(2)) : resolve(path);
    if (!existsSync(abs)) return { ok: false, message: `${tildePath(abs, home)} does not exist on this machine` };
    const k = kind ?? kindOfPath(abs);
    if (k !== 'claude-code' && k !== 'codex') return { ok: false, message: 'a provider is added for claude-code or codex' };
    if (k === 'claude-code' && !isDir(abs)) {
      const r = readJson(abs);
      if (!r.ok || !isObject(r.value)) return { ok: false, message: `${tildePath(abs, home)} is not a settings file (${r.ok ? 'not a JSON object' : r.why})` };
    }
    const added = readAdded(c.stateFile);
    const had = added.find((a) => a.kind === k && resolve(a.path) === abs);
    if (!had) added.push({ kind: k, path: abs });
    writeAdded(c.stateFile, added);
    const now = this.find().filter((p) => p.addedAs?.includes(had?.path ?? abs));
    for (const p of now) void this.list({ id: p.report.id });
    return { ok: true, value: now.map((p) => p.report) };
  }

  /** `providers.remove`: one the owner added goes from the list (a file found by itself stays). */
  remove(id: string): { ok: true } | { ok: false; message: string } {
    const c = this.ctx();
    const p = this.find().find((x) => x.report.id === id);
    if (!p) return { ok: false, message: `no provider ${id} here` };
    const added = readAdded(c.stateFile);
    const left = added.filter((a) => !(resolve(a.path) === p.fileAbs || resolve(a.path) === p.homeAbs || realpathSafe(a.path) === p.fileAbs || realpathSafe(a.path) === p.homeAbs));
    if (left.length === added.length) return { ok: false, message: `${id} was not added by hand; it is found from the files here` };
    writeAdded(c.stateFile, left);
    return { ok: true };
  }
}

// ---- starting a session with a provider -----------------------------------------------------------

/** What starting a harness with a provider changes: its environment (`undefined` removes), its launch, the session's settings under its own. */
export interface ProviderLaunch {
  env: Record<string, string | undefined>;
  launch: Record<string, unknown>;
  /** Codex's `-c` keys (`model_provider`, `profile`). */
  config?: Record<string, string>;
  /** The settings file the harness takes besides its home's own (Claude Code `--settings`). */
  settingsFile?: string;
}

/** The launch of provider `id` as found here now; undefined when there is none of that id. */
export function providerLaunch(id: string, ctx: ProviderContext): { kind: string; launch: ProviderLaunch } | undefined {
  const p = findProviders(ctx).find((x) => x.report.id === id);
  if (!p) return undefined;
  const k = p.report.kind;
  if (k === 'claude-code') {
    // The home's own settings.json (or a link to it) is read by the harness itself: never passed again.
    const own = p.fileAbs === undefined || realpathSafe(p.fileAbs) === realpathSafe(join(p.homeAbs, 'settings.json'));
    return {
      kind: k,
      launch: {
        env: { CLAUDE_CONFIG_DIR: p.defaultHome ? undefined : p.homeAbs },
        launch: { configDir: p.defaultHome ? undefined : p.homeAbs, settings: own ? undefined : p.fileAbs },
        ...(own ? {} : { settingsFile: p.fileAbs! }),
      },
    };
  }
  if (k === 'codex') {
    const config: Record<string, string> = p.report.profile ? { profile: p.report.profile } : p.report.id.includes('#') ? { model_provider: p.codex!.name } : {};
    return { kind: k, launch: { env: { CODEX_HOME: p.defaultHome ? undefined : p.homeAbs }, launch: { codexHome: p.defaultHome ? undefined : p.homeAbs }, ...(Object.keys(config).length ? { config } : {}) } };
  }
  if (k === 'agy') return { kind: k, launch: { env: { ANTIGRAVITY_CLI_CONFIG_DIR: p.defaultHome ? undefined : p.homeAbs }, launch: {} } };
  return { kind: k, launch: { env: {}, launch: {} } };
}

/** What an executor's config says of its providers: its instances, its state directory, the kinds' schemas. */
export function providerContextOf(cfg: { instances: ReadonlyMap<string, { name: string; kind: string; mode?: string; launch?: unknown; env: Record<string, string | undefined>; module: { settings?: HarnessSettingsSchema } }> }, stateDir: string | undefined, env?: Readonly<Record<string, string | undefined>>): ProviderContext {
  const instances = [...cfg.instances.values()].filter((i) => i.mode !== 'observe');
  // The kinds' own schemas, whether or not an instance of them is configured here.
  const schemas: Record<string, HarnessSettingsSchema | undefined> = { 'claude-code': claudeCodeHarnessModule.settings, codex: codexHarnessModule.settings };
  for (const i of instances) if (i.module.settings) schemas[i.kind] = i.module.settings;
  return {
    instances: instances.map((i) => ({ name: i.name, kind: i.kind, ...(i.launch !== undefined ? { launch: i.launch } : {}), env: i.env })),
    ...(stateDir ? { stateFile: join(stateDir, 'providers.json') } : {}),
    ...(env ? { env } : {}),
    schemas,
  };
}

const services = new Map<string, ProviderService>();

/** The one service of an executor (by its state directory): its runtimes share what was asked. */
export function providerServiceFor(key: string, ctx: () => ProviderContext): ProviderService {
  let s = services.get(key);
  if (!s) services.set(key, (s = new ProviderService(ctx)));
  return s;
}
