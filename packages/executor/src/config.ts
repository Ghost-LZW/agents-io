import { nativeRoots } from './observe/native-history.js';
import { NATIVE_KINDS, PROGRAMS, type NativeKind } from './observe/native-kind.js';
import { accessSync, chmodSync, constants, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, resolve } from 'node:path';
import { Type, type Static } from '@sinclair/typebox';
import { Value } from '@sinclair/typebox/value';
import {
  badLaunchMaterial,
  badModelSource,
  badPaneStartupPolicy,
  ExecHostId,
  HarnessCredentialsSchema,
  LaunchMaterialSection,
  launchMaterialSection,
  ModelSourceSection,
  PaneStartupPolicySchema,
  resolveSecretsDir,
  validateCredentialsConfig,
  type BlobAccess,
  type HarnessAdapter,
  type HarnessCredentials,
  type HarnessModule,
  type HarnessResolveContext,
  type PaneStartupPolicy,
} from '@agents-io/protocol';
import { AcpRegistry } from './acp-registry.js';
import { defaultStateDir, expandHome, holdSocketPath, selfCommand } from './paths.js';

/*
 * The executor config (docs/design/host-executor §4.7): what runs on this machine. The host only
 * names a harness instance and a working directory; binaries, config dirs, env values, profiles and
 * sign-ins live here and never cross the wire. Instances are built by each kind's own
 * `HarnessModule` (`resolve`, then `create`), as the daemon builds them, without the kernel.
 */

export class ConfigError extends Error {
  override name = 'ConfigError';
}

/** The keys every instance has, beside its kind's own. */
const COMMON_KEYS = ['use', 'env', 'run', 'profiles', 'options', 'mode', 'credentials'] as const;

const InstanceEntry = Type.Object({
  use: Type.String({ minLength: 1 }),
  /**
   * The instance's environment over the executor's; `"env:NAME"` resolves against the executor's own
   * environment; `null` removes the variable (as a host instance's `env` does; step 1b: the local
   * executor's config carries them as the host's config writes them).
   */
  env: Type.Optional(Type.Record(Type.String(), Type.Union([Type.String(), Type.Null()]))),
  /** Defaults for what the host leaves out of `run`. */
  run: Type.Optional(Type.Object({ model: Type.Optional(Type.String()), effort: Type.Optional(Type.String()) }, { additionalProperties: false })),
  /** Profile name → harness-native settings. A name not listed falls back to the adapter's own default for it (§4.7). */
  profiles: Type.Optional(Type.Record(Type.String(), Type.Record(Type.String(), Type.Unknown()))),
  /** Adapter options set here, on this machine (never by the host). */
  options: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
  /**
   * `pane` (docs/design/session-placement §5.3, step 1b): a pane-only instance, which takes an
   * `open` only with `pane` (its terminal UI in a new herdr tab, never headless); listed with mode
   * `pane`. The local executor `aio serve` starts writes its instances so (`local` hosts panes
   * through it; its headless sessions stay in the daemon). Absent: the instance drives (and may also
   * run in a pane).
   */
  mode: Type.Optional(Type.Literal('pane')),
  /** Optional per-instance credential proxy & named-secret rules (`CP-1`; off by default). */
  credentials: Type.Optional(HarnessCredentialsSchema),
});

export const ExecutorConfigSchema = Type.Object(
  {
    /** The hosts this executor serves, by `hostId`: where it dials. Written by `aio-exec join`. */
    hosts: Type.Record(Type.String(), Type.Object({ url: Type.String({ pattern: '^wss?://' }) }, { additionalProperties: false })),
    harnesses: Type.Record(Type.String({ minLength: 1 }), Type.Object({ use: Type.String({ minLength: 1 }) })),
    /** A host's cwd (and its realpath) must be under one of these. */
    cwdRoots: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
    /** The cwd of an `open` that sends none. */
    defaultCwd: Type.Optional(Type.String({ minLength: 1 })),
    /** Environment for every instance; `"env:NAME"` resolves here, never sent. */
    env: Type.Optional(Type.Record(Type.String(), Type.String())),
    limits: Type.Optional(
      Type.Object({ maxBindings: Type.Optional(Type.Integer({ minimum: 1 })), maxConcurrentHarnesses: Type.Optional(Type.Integer({ minimum: 1 })) }),
    ),
    /** Terminal agents a person started by hand on this machine (docs/design/observe-only §2.2); every key optional. */
    observe: Type.Optional(
      Type.Object(
        {
          /** Default true: observe instances appear in the inventory and the observed list is sent. */
          enabled: Type.Optional(Type.Boolean()),
          /** Default: every observable kind that is installed (on PATH) or has a config dir here. */
          harnesses: Type.Optional(Type.Array(Type.Union([Type.Literal('claude-code'), Type.Literal('codex'), Type.Literal('agy'), ...NATIVE_KINDS.map(k => Type.Literal(k))]))),
          /** Default: `$CLAUDE_CONFIG_DIR`, `~/.claude`, `~/.config/claude`, those that exist. */
          claudeConfigDirs: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
          /** Default: `$CODEX_HOME`, `~/.codex`, `~/.config/codex`, those that exist. */
          codexHomes: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
          /** Default: `$ANTIGRAVITY_CLI_CONFIG_DIR`, `~/.gemini/antigravity-cli`, `~/.config/antigravity-cli`, those that exist. */
          agyHomes: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
          /** `auto` (default: ask the machine's herdr when a terminal agent runs in it) or `off`. */
          herdr: Type.Optional(Type.Union([Type.Literal('auto'), Type.Literal('off')])),
          /** Default `herdr` on PATH. */
          herdrPath: Type.Optional(Type.String({ minLength: 1 })),
          /**
           * `pane` (default): a terminal agent in a herdr pane takes typed input from the host (its
           * owners), under the exact-box rule (observe-only §5.3); `none`: read only everywhere.
           */
          input: Type.Optional(Type.Union([Type.Literal('pane'), Type.Literal('none')])),
          /**
           * `store` (default): an image in a prompt typed in a terminal goes into the host's blob
           * store and the prompt names it by ref, as a hosted input's image (HX-13); `reference`:
           * it stays a reference (its mime, path and size), its bytes never leave this machine.
           */
          promptImages: Type.Optional(Type.Union([Type.Literal('store'), Type.Literal('reference')])),
        },
        { additionalProperties: false },
      ),
    ),
    /**
     * Agents in herdr tabs (docs/design/session-placement §5.3); every key optional. `observe.herdr`
     * and `observe.herdrPath` apply (`observe.herdr: "off"` turns panes off), and so do
     * `observe.claudeConfigDirs`, also when observing is off.
     */
    pane: Type.Optional(
      Type.Object(
        {
          /** The herdr server (its session name) new tabs open in; default herdr's default server. */
          server: Type.Optional(Type.String({ minLength: 1, maxLength: 128 })),
          /** Kinds that may run in a pane (default: every pane-capable kind: claude-code, codex, acp). */
          kinds: Type.Optional(Type.Array(Type.Union([Type.Literal('claude-code'), Type.Literal('codex'), Type.Literal('acp')]))),
          /** How long a terminal UI has to come up before it counts as waiting at a startup screen (default 30 s). */
          startTimeoutMs: Type.Optional(Type.Integer({ minimum: 1000, maximum: 600_000 })),
          /**
           * What a create that names this machine and says no `pane` gets, for a client that declares
           * `session.pane` (the CLI, the chat): `pane` (a new herdr tab when herdr runs here) or
           * `headless` (the built-in default until pane input lands). `aio exec pane default` sets it.
           */
          default: Type.Optional(Type.Union([Type.Literal('pane'), Type.Literal('headless')])),
          /**
           * A tab agents-io opened whose agent exited by itself cleanly is closed this long after the
           * exit, when herdr keeps it (docs/design/session-placement §5.7; default 10 s); `false`
           * keeps such tabs open. A crash or a failed start keeps its tab (its screen says why).
           */
          closeExitedMs: Type.Optional(Type.Union([Type.Integer({ minimum: 0, maximum: 3_600_000 }), Type.Literal(false)])),
          /** How long a close waits for the agent to end after SIGTERM before it answers `closing` (§5.7; default and at most 60 s: the host waits 150 s for a close's answer). */
          closeWaitMs: Type.Optional(Type.Integer({ minimum: 100, maximum: 60_000 })),
          /**
           * Opt-in: auto-close idle host-opened tabs after this many ms. Off by default (`false`): a
           * quiet tab is often an agent waiting for its owner's reply, and closing it silently makes the
           * owner lose track of it. A session retires when it is done or handed off (it exits, or is
           * closed or archived), never for being quiet (INVARIANTS PL-9).
           */
          closeIdleMs: Type.Optional(Type.Union([Type.Integer({ minimum: 10_000, maximum: 86_400_000 }), Type.Literal(false)])),
          /** Opt-in: soft LRU bound on open host-opened tabs across the executor. Off by default (`false`), for the same reason as `closeIdleMs`. */
          maxOpenTabs: Type.Optional(Type.Union([Type.Integer({ minimum: 1, maximum: 100 }), Type.Literal(false)])),
          /** Machine-level policy for startup prompts shown in pane-hosted sessions (default: auto-answer folder trust unless restricted). */
          startupPolicy: Type.Optional(PaneStartupPolicySchema),
        },
        { additionalProperties: false },
      ),
    ),
    /**
     * The model resolver of this machine (docs/design/session-placement §2.3, feature `models`): a
     * command the owner configures (`aio exec models set`), run here, that lists model names
     * (`list`) and turns one into this machine's harness settings (`resolve`, with `{name}` as one
     * element). Its settings go into the harness's process only (PL-2). Absent: no catalog names
     * here; agents-io's own config names work as before.
     */
    models: Type.Optional(ModelSourceSection),
    /**
     * Launch material of this machine (docs/design/launch-material, PL-12): a command (`command`,
     * argv, its first element an absolute path) or a file (`file`: plain text, or a `.json` answer)
     * the owner configures, asked at each launch of a Claude Code or Codex session here for
     * instructions that go after the session's own. `timeoutMs` 100 to 5000 (default 2000); `onFail`
     * `skip` (default) or `refuse`. Absent: every launch is as before, byte for byte.
     */
    launchMaterial: Type.Optional(LaunchMaterialSection),
    // `journal` (byte bounds), `blobCacheMax` and `mcpRelay` (§4.7) come with what they control (§12.3 (4), (5)); until then the closed schema refuses them.
  },
  { additionalProperties: false },
);
export type ExecutorConfigFile = Static<typeof ExecutorConfigSchema>;

/**
 * The harness kinds this executor can run, loaded on first use (so a bridge-only machine never loads
 * an SDK). A static map of literal imports: the single-file build bundles exactly these, and a
 * computed specifier would not be bundled (docs/design/executor-packaging §3 #8;
 * test/single-file.local.test.ts). A new kind is a new line here.
 */
const KINDS: Record<string, () => Promise<HarnessModule<any>>> = {
  acp: async () => (await import('@agents-io/harness-acp')).acpHarnessModule,
  bridge: async () => (await import('@agents-io/harness-jsonl-bridge')).bridgeHarnessModule,
  'claude-code': async () => (await import('@agents-io/harness-claude-code')).claudeCodeHarnessModule,
  codex: async () => (await import('@agents-io/harness-codex')).codexHarnessModule,
};

/** Load every harness module supported by this executor (e.g. for `defaults.skillDirs`). */
export async function loadExecutorHarnessModules(): Promise<HarnessModule<any>[]> {
  return Promise.all(Object.values(KINDS).map((load) => load()));
}

/** The programs `aio-exec join` looks for on PATH, and the instance it writes for each (§4.7). */
export const DISCOVERABLE: readonly { name: string; bin: string; use: string }[] = [
  { name: 'claude', bin: 'claude', use: 'claude-code' },
  { name: 'codex', bin: 'codex', use: 'codex' },
];

export function findOnPath(bin: string, path: string | undefined): string | undefined {
  for (const dir of (path ?? '').split(delimiter)) {
    if (!dir) continue;
    const p = join(dir, bin);
    try {
      if (statSync(p).isFile()) {
        accessSync(p, constants.X_OK);
        return p;
      }
    } catch {}
  }
  return undefined;
}

/** The installed harnesses a starter config lists: name → entry. */
export function discoverHarnesses(path: string | undefined = process.env.PATH): Record<string, { use: string }> {
  return Object.fromEntries(DISCOVERABLE.filter((d) => findOnPath(d.bin, path)).map((d) => [d.name, { use: d.use }]));
}

/** One harness instance of the config, resolved; its adapter is built on first use. */
export interface Instance {
  name: string;
  kind: string;
  /**
   * `observe`: an observe instance the executor provides itself (`observe-<kind>`, observe-only §2.2);
   * `pane`: a pane-only instance (an `open` only with `pane`, session-placement §5.3); else `drive`.
   */
  mode?: 'drive' | 'observe' | 'pane';
  module: HarnessModule<any>;
  /** Why it cannot run now (a missing variable), naming keys and variables, never values. */
  unavailable?: string;
  env: Record<string, string | undefined>;
  profiles: Record<string, Record<string, unknown>>;
  options: Record<string, unknown>;
  run: { model?: string; effort?: string };
  /** Optional per-instance credential proxy & named-secret rules (`CP-1`; off by default). */
  credentials?: HarnessCredentials;
  /** What the kind's `resolve` made of the entry (Claude Code: `claudePath`, `configDir`): a pane's command line reads it. */
  launch?: unknown;
  /** The adapter, built once. */
  adapter(log: (level: 'debug' | 'info' | 'warn' | 'error' | 'fatal', msg: string, data?: unknown) => void, blobs?: BlobAccess): HarnessAdapter;
}

export interface ExecutorConfig {
  path: string;
  hosts: Record<string, { url: string }>;
  instances: Map<string, Instance>;
  registry?: AcpRegistry;
  /** Absolute, `~` expanded, normalized. */
  cwdRoots: string[];
  /** As written (`~` is expanded when used). */
  defaultCwd: string;
  /** Optional per-host cap on live non-observe bindings (`limits.maxBindings`; absent = unlimited). Observe bindings are never capped. */
  maxBindings?: number;
  /** Optional cap on concurrent headless harness sessions (`limits.maxConcurrentHarnesses`; absent = unlimited). Observe and pane sessions are never capped. */
  maxConcurrentHarnesses?: number;
  /** Config entries that were skipped, said once at start. */
  warnings?: string[];
  /** Observe settings resolved; `undefined` when observing is off. */
  observe?: ObserveSettings;
  /** Pane settings resolved (always: whether herdr answers is asked when a pane is wanted). */
  pane?: PaneSettings;
  /** The model resolver's commands (`models`), when configured. */
  models?: ModelSourceSection;
  /** Launch material (`launchMaterial`), checked, `~/` expanded, when configured. */
  launchMaterial?: LaunchMaterialSection;
}

/** The `pane` section resolved (docs/design/session-placement §5.3). */
export interface PaneSettings {
  /** `off`: `observe.herdr` is `off` (no pane opens; `herdr_unavailable` reason `off`). */
  herdr: 'auto' | 'off';
  herdrPath?: string;
  /** Absent: herdr's default server. */
  server?: string;
  kinds: ('claude-code' | 'codex' | 'acp')[];
  startTimeoutMs: number;
  /** `pane.default`: what a create that says no `pane` gets here, for a client that declares `session.pane` (default `headless`). */
  default: 'pane' | 'headless';
  /** `observe.claudeConfigDirs` (absent: the defaults), where a pane's registry file and transcript are looked for besides its own `CLAUDE_CONFIG_DIR`. */
  claudeConfigDirs?: string[];
  /** `observe.codexHomes` (absent: the defaults). */
  codexHomes?: string[];
  /** `observe.agyHomes` (absent: the defaults). */
  agyHomes?: string[];
  /** §5.7: the grace before a tab whose agent exited cleanly is closed (`false`: never). Default 10 s. */
  closeExitedMs: number | false;
  /** §5.7: how long a close waits for the agent to end after SIGTERM. Default 60 s. */
  closeWaitMs: number;
  /** Auto-close idle host-opened tabs after this many ms (`false` to disable). Default 15 min. */
  closeIdleMs: number | false;
  /** Soft LRU cap on host-opened tabs (`false` to disable). Default 12. */
  maxOpenTabs: number | false;
  /** Machine-level policy for startup prompts shown in pane-hosted sessions. */
  startupPolicy?: PaneStartupPolicy;
}

/** The `observe` section resolved (observe-only §2.2). */
export interface ObserveSettings {
  kinds: ('claude-code' | 'codex' | 'agy' | NativeKind)[];
  /** Absent: the defaults (`defaultClaudeConfigDirs`). */
  claudeConfigDirs?: string[];
  /** Absent: the defaults (`defaultCodexHomes`). */
  codexHomes?: string[];
  /** Absent: the defaults (`defaultAgyHomes`). */
  agyHomes?: string[];
  herdr: 'auto' | 'off';
  herdrPath?: string;
  /** `observe.input` (default `pane`). */
  input: 'pane' | 'none';
  /** `observe.promptImages` (absent: `store`). */
  promptImages?: 'store' | 'reference';
}

/** Instance names starting so are the executor's own observe instances: a configured one is skipped. */
export const OBSERVE_PREFIX = 'observe-';

export function readConfigFile(path: string): ExecutorConfigFile {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, 'utf8'));
  } catch (e) {
    const err = e as NodeJS.ErrnoException;
    throw new ConfigError(err.code === 'ENOENT' ? `no executor config at ${path}: run \`aio exec join <invite link>\` first` : `${path}: ${err.message}`);
  }
  if (!Value.Check(ExecutorConfigSchema, raw)) {
    const first = [...Value.Errors(ExecutorConfigSchema, raw)][0];
    throw new ConfigError(`${path}: ${first ? `${first.path || '/'} ${first.message}` : 'invalid'}`);
  }
  for (const id of Object.keys(raw.hosts)) if (!Value.Check(ExecHostId, id)) throw new ConfigError(`${path}: hosts.${id} is not a host id`);
  const badModels = raw.models ? badModelSource(raw.models) : undefined;
  if (badModels) throw new ConfigError(`${path}: models.${badModels}`);
  const badLaunch = raw.launchMaterial ? badLaunchMaterial(raw.launchMaterial) : undefined;
  if (badLaunch) throw new ConfigError(`${path}: launchMaterial ${badLaunch}`);
  const badStartup = raw.pane?.startupPolicy ? badPaneStartupPolicy(raw.pane.startupPolicy) : undefined;
  if (badStartup) throw new ConfigError(`${path}: pane.startupPolicy ${badStartup}`);
  return raw;
}

/** Read the config and resolve every instance (kinds load here). `env` is the executor's own environment. */
export async function loadConfig(
  path: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
  o: { sessionFiles?: string; stateDir?: string; self?: string[] } = {},
): Promise<ExecutorConfig> {
  const file = readConfigFile(path);
  const base = dirname(path);
  const fromConfig = (p: string) => {
    const e = expandHome(p);
    return isAbsolute(e) ? resolve(e) : resolve(base, e);
  };
  const fallbackSecretsDir = join(resolve(expandHome(o.stateDir ?? defaultStateDir(env))), 'secrets');
  const instances = new Map<string, Instance>();
  const warnings: string[] = [];
  for (const [name, entry] of Object.entries(file.harnesses)) {
    if (name.startsWith(OBSERVE_PREFIX)) {
      warnings.push(`harnesses.${name}: names starting "${OBSERVE_PREFIX}" are this executor's observe instances; this one is skipped`);
      continue;
    }
    instances.set(name, await resolveInstance(name, entry as Record<string, unknown>, file, env, fromConfig, o.sessionFiles, fallbackSecretsDir, o.stateDir, o.self));
  }
  const registry = o.stateDir ? new AcpRegistry(join(o.stateDir, 'acp'), instances,
    (name, entry) => resolveInstance(name, entry, file, env, fromConfig, o.sessionFiles, fallbackSecretsDir, o.stateDir, o.self), env) : undefined;
  await registry?.load(warnings);
  const observe = observeSettings(file, env, fromConfig);
  const pane = paneSettings(file, fromConfig);
  return {
    path,
    hosts: file.hosts,
    instances,
    ...(registry ? { registry } : {}),
    cwdRoots: (file.cwdRoots ?? ['/']).map((r) => resolve(expandHome(r))),
    defaultCwd: file.defaultCwd ?? '~',
    ...(file.limits?.maxBindings !== undefined ? { maxBindings: file.limits.maxBindings } : {}),
    ...(file.limits?.maxConcurrentHarnesses !== undefined ? { maxConcurrentHarnesses: file.limits.maxConcurrentHarnesses } : {}),
    ...(observe ? { observe } : {}),
    pane,
    ...(file.models ? { models: file.models } : {}),
    ...(file.launchMaterial ? { launchMaterial: launchMaterialSection(file.launchMaterial, homedir()) } : {}),
    ...(warnings.length ? { warnings } : {}),
  };
}

/** `pane.default` as the config file says it now (undefined: not set, or the file cannot be read). */
export function readPaneDefault(path: string): 'pane' | 'headless' | undefined {
  try {
    const d = (JSON.parse(readFileSync(path, 'utf8')) as { pane?: { default?: unknown } }).pane?.default;
    return d === 'pane' || d === 'headless' ? d : undefined;
  } catch {
    return undefined;
  }
}

function writeExecutorConfigAtomic(path: string, next: ExecutorConfigFile): void {
  // A temporary file renamed over it: a crash mid-write leaves the old config, never half of one.
  const tmp = `${path}.${process.pid}.tmp`;
  try {
    writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, path);
  } catch (e) {
    rmSync(tmp, { force: true });
    throw e;
  }
}

/**
 * `aio exec pane default pane|headless` (session-placement §5.3): writes `pane.default` into the
 * config file (0600), every other key kept; the file must pass the schema afterwards. The running
 * executor says it at its next connection.
 */
export function writePaneDefault(path: string, value: 'pane' | 'headless'): void {
  const file = readConfigFile(path);
  const next = { ...file, pane: { ...(file.pane ?? {}), default: value } };
  if (!Value.Check(ExecutorConfigSchema, next)) throw new ConfigError(`${path}: pane.default ${value} does not fit the config`);
  writeExecutorConfigAtomic(path, next);
}

/**
 * `aio exec pane startup-policy set|clear`: writes or removes `pane.startupPolicy` in the executor
 * config file (0600), every other key kept; the file must pass the schema afterwards.
 */
export function writePaneStartupPolicy(path: string, policy: PaneStartupPolicy | undefined): void {
  const file = readConfigFile(path);
  const bad = policy ? badPaneStartupPolicy(policy) : undefined;
  if (bad) throw new ConfigError(`${path}: pane.startupPolicy ${bad}`);
  let nextPane: ExecutorConfigFile['pane'];
  if (policy !== undefined && Object.keys(policy).length > 0) {
    nextPane = { ...(file.pane ?? {}), startupPolicy: policy };
  } else if (file.pane) {
    const { startupPolicy: _old, ...restPane } = file.pane;
    nextPane = Object.keys(restPane).length > 0 ? restPane : undefined;
  }
  const { pane: _oldPane, ...restFile } = file;
  const next = nextPane ? { ...restFile, pane: nextPane } : restFile;
  if (!Value.Check(ExecutorConfigSchema, next)) {
    const first = [...Value.Errors(ExecutorConfigSchema, next)][0];
    throw new ConfigError(`${path}: pane.startupPolicy ${first ? `${first.path} ${first.message}` : 'does not fit the config'}`);
  }
  writeExecutorConfigAtomic(path, next);
}

/**
 * `aio exec models set --list "<cmd>" --resolve "<cmd>"` / `aio exec models clear` (session-placement
 * §2.3): writes (or removes) the `models` section, every other key kept, through a temporary file
 * renamed over it (0600); the file must pass the schema afterwards. A running executor reads it
 * again within a second (`liveModels`).
 */
export function writeModelsSource(path: string, value: ModelSourceSection | undefined): void {
  // No config yet (a machine whose executor `aio serve` runs, or one not joined): the file holds this machine's
  // resolver alone, for what runs here with no resolver of its own (`executorModels`); `join` adds the rest.
  if (!existsSync(path)) {
    if (!value) return;
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  }
  const file: ExecutorConfigFile = existsSync(path) ? readConfigFile(path) : { hosts: {}, harnesses: {} };
  const { models: _old, ...rest } = file;
  const next = value ? { ...rest, models: value } : rest;
  if (!Value.Check(ExecutorConfigSchema, next)) {
    const first = [...Value.Errors(ExecutorConfigSchema, next)][0];
    throw new ConfigError(`${path}: models: ${first ? `${first.path} ${first.message}` : 'does not fit the config'}`);
  }
  const bad = value ? badModelSource(value) : undefined;
  if (bad) throw new ConfigError(`models.${bad}`);
  writeExecutorConfigAtomic(path, next);
}

/**
 * A command as one string, split into argv the way a shell splits words (single and double quotes,
 * backslash escapes), without running a shell: `aio exec models set` takes each command so.
 */
export function splitCommand(line: string): string[] {
  const out: string[] = [];
  let cur = '';
  let has = false;
  let q: '"' | "'" | undefined;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]!;
    if (q) {
      if (ch === q) q = undefined;
      else if (ch === '\\' && q === '"' && i + 1 < line.length) cur += line[++i];
      else cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      q = ch;
      has = true;
    } else if (ch === '\\' && i + 1 < line.length) {
      cur += line[++i];
      has = true;
    } else if (/\s/.test(ch)) {
      if (has) out.push(cur);
      cur = '';
      has = false;
    } else {
      cur += ch;
      has = true;
    }
  }
  if (q) throw new ConfigError(`unbalanced ${q} in: ${line}`);
  if (has) out.push(cur);
  return out;
}

/** The `pane` section with its defaults; herdr's switch and binary are `observe`'s. */
export function paneSettings(file: ExecutorConfigFile, path: (p: string) => string): PaneSettings {
  const o = file.observe ?? {};
  const p = file.pane ?? {};
  return {
    herdr: o.herdr ?? 'auto',
    ...(o.herdrPath ? { herdrPath: o.herdrPath } : {}),
    ...(p.server ? { server: p.server } : {}),
    kinds: [...(p.kinds ?? ['claude-code', 'codex', 'acp'])],
    startTimeoutMs: p.startTimeoutMs ?? 30_000,
    default: p.default ?? 'headless',
    ...(o.claudeConfigDirs ? { claudeConfigDirs: o.claudeConfigDirs.map(path) } : {}),
    ...(o.codexHomes ? { codexHomes: o.codexHomes.map(path) } : {}),
    ...(o.agyHomes ? { agyHomes: o.agyHomes.map(path) } : {}),
    closeExitedMs: p.closeExitedMs ?? 10_000,
    closeWaitMs: p.closeWaitMs ?? 60_000,
    closeIdleMs: p.closeIdleMs ?? false,
    maxOpenTabs: p.maxOpenTabs ?? false,
    ...(p.startupPolicy
      ? {
          startupPolicy: {
            ...p.startupPolicy,
            ...(p.startupPolicy.trustRoots ? { trustRoots: p.startupPolicy.trustRoots.map(path) } : {}),
          },
        }
      : {}),
  };
}

/**
 * By default, observe interactive CLIs with an executable on PATH or a local store.
 * An explicit list continues to select exactly the requested providers (§8.4).
 */
export function observeSettings(file: ExecutorConfigFile, env: Readonly<Record<string, string | undefined>>, path: (p: string) => string): ObserveSettings | undefined {
  const o = file.observe ?? {};
  if (o.enabled === false) return undefined;
  const dirs = o.claudeConfigDirs?.map(path);
  const codexDirs = o.codexHomes?.map(path);
  const agyDirs = o.agyHomes?.map(path);
  const installed = (kind: 'claude-code' | 'codex' | 'agy') =>
    kind === 'claude-code'
      ? findOnPath('claude', env.PATH) !== undefined || (dirs ?? [env.CLAUDE_CONFIG_DIR, join(homedir(), '.claude'), join(homedir(), '.config', 'claude')]).some((d) => !!d && existsSync(d))
      : kind === 'codex'
        ? findOnPath('codex', env.PATH) !== undefined || (codexDirs ?? [env.CODEX_HOME, join(homedir(), '.codex'), join(homedir(), '.config', 'codex')]).some((d) => !!d && existsSync(d))
        : findOnPath('agy', env.PATH) !== undefined || (agyDirs ?? [env.ANTIGRAVITY_CLI_CONFIG_DIR, join(homedir(), '.gemini', 'antigravity-cli'), join(homedir(), '.config', 'antigravity-cli')]).some((d) => !!d && existsSync(d));
  const kinds = o.harnesses ?? [
    ...(['claude-code', 'codex', 'agy'] as const).filter(installed),
    ...NATIVE_KINDS.filter(kind => PROGRAMS[kind].some(name => findOnPath(name, env.PATH) !== undefined) ||
      nativeRoots(kind, env.HOME || homedir(), env).some(f => existsSync(f))),
  ];
  if (!kinds.length) return undefined;
  return {
    kinds: [...kinds],
    ...(dirs ? { claudeConfigDirs: dirs } : {}),
    ...(codexDirs ? { codexHomes: codexDirs } : {}),
    ...(agyDirs ? { agyHomes: agyDirs } : {}),
    herdr: o.herdr ?? 'auto',
    ...(o.herdrPath ? { herdrPath: o.herdrPath } : {}),
    input: o.input ?? 'pane',
    promptImages: o.promptImages ?? 'store',
  };
}

function resolvedSelf(explicit?: string[]): string[] | undefined {
  if (explicit && explicit.length > 0) return explicit;
  const script = process.argv[1];
  if (!script) return selfCommand();
  try {
    if (!statSync(script).isFile()) return selfCommand();
  } catch {
    return selfCommand();
  }
  if (/(?:^|[\\/])(?:main\.(?:[mc]?js|tsx?)|aio-exec(?:\.(?:[mc]?js|tsx?))?|aio)$/.test(script)) {
    return selfCommand();
  }
  return undefined;
}

async function resolveInstance(
  name: string,
  entry: Record<string, unknown>,
  file: ExecutorConfigFile,
  procEnv: Readonly<Record<string, string | undefined>>,
  path: (p: string) => string,
  sessionFiles?: string,
  fallbackSecretsDir?: string,
  stateDir?: string,
  self?: string[],
): Promise<Instance> {
  const where = `harnesses.${name}`;
  const fail = (msg: string): never => {
    throw new ConfigError(msg);
  };
  if ((entry as { mode?: unknown }).mode === 'observe' && entry.credentials !== undefined) {
    fail(`${where}.credentials: credential proxy cannot be enabled on mode "observe" instances`);
  }
  if (!Value.Check(InstanceEntry, entry)) {
    const first = [...Value.Errors(InstanceEntry, entry)][0];
    fail(`${where}${first?.path ?? ''}: ${first?.message ?? 'invalid'}`);
  }
  const common = entry as Static<typeof InstanceEntry>;
  let credentials: HarnessCredentials | undefined;
  if (common.credentials !== undefined) {
    try {
      const validated = validateCredentialsConfig(common.credentials);
      const storeDir = resolveSecretsDir({
        ...(validated.storeDir !== undefined ? { dir: path(validated.storeDir) } : {}),
        env: procEnv,
        ...(fallbackSecretsDir ? { fallbackDir: fallbackSecretsDir } : {}),
      });
      credentials = { ...validated, storeDir };
    } catch (err) {
      fail(`${where}.credentials: ${(err as Error).message}`);
    }
  }
  const load = KINDS[common.use];
  if (!load) fail(`${where}.use: unknown kind "${common.use}" (this executor runs ${Object.keys(KINDS).join(', ')})`);
  const module = await load!();
  // The kind's own keys, closed as the daemon closes them.
  const own = Object.fromEntries(Object.entries(entry).filter(([k]) => !(COMMON_KEYS as readonly string[]).includes(k)));
  const known = Object.keys(module.schema.properties ?? {});
  const stray = Object.keys(own).find((k) => !known.includes(k));
  if (stray) fail(`${where}.${stray}: not a key of a ${common.use} instance`);
  if (!Value.Check(module.schema, own)) {
    const first = [...Value.Errors(module.schema, own)][0];
    fail(`${where}${first?.path ?? ''}: ${first?.message ?? 'invalid'}`);
  }

  // `"env:NAME"` against this machine's environment; a missing one makes the instance unavailable.
  const missing: string[] = [];
  const env: Record<string, string | undefined> = {};
  const setEnv = (vars: Record<string, string | null> | undefined, at: string) => {
    for (const [k, v] of Object.entries(vars ?? {})) {
      // `null`: unset here (an `undefined` value removes the variable from the harness's environment).
      if (v === null) env[k] = undefined;
      else if (!v.startsWith('env:')) env[k] = v;
      else if (procEnv[v.slice(4)] !== undefined) env[k] = procEnv[v.slice(4)];
      else missing.push(`${at}.${k} (${v.slice(4)} is not set)`);
    }
  };
  setEnv(file.env, 'env');
  setEnv(common.env, `${where}.env`);
  const ctx: HarnessResolveContext = {
    name,
    where,
    env,
    path,
    secrets: {
      value: (n, at) => {
        const v = procEnv[n];
        if (v === undefined) missing.push(`${at} (${n} is not set)`);
        return v;
      },
      toChild: (k, v, at) => {
        if (env[k] !== undefined && env[k] !== v) fail(`${at}: ${where}.env sets ${k} differently`);
        env[k] = v;
      },
    },
    fail,
  };
  const resolved = module.resolve ? module.resolve(entry, ctx) : { launch: own };
  // Default `hold` on for driven headless `claude-code` instances on executors when not explicitly disabled.
  if (common.use === 'claude-code' && common.mode !== 'pane' && stateDir && resolved.launch && typeof resolved.launch === 'object') {
    const launchObj = resolved.launch as {
      hold?: {
        enabled?: boolean;
        spawn?: 'own' | 'daemon' | 'none';
        stateDir?: string;
        socketPath?: string;
        daemonCommand?: { command: string; args: string[] };
      };
    };
    const configured = launchObj.hold;
    if (configured?.enabled !== false && configured?.spawn !== 'none') {
      const cmdSelf = resolvedSelf(self);
      const daemonCommand =
        configured?.daemonCommand ??
        (cmdSelf ? { command: cmdSelf[0]!, args: [...cmdSelf.slice(1), 'hold-daemon'] } : undefined);
      const holdState = configured?.stateDir ?? join(stateDir, 'claude-hold');
      const holdSocket = configured?.socketPath ?? holdSocketPath(stateDir, holdState);
      launchObj.hold = {
        ...configured,
        enabled: true,
        spawn: configured?.spawn ?? 'own',
        stateDir: holdState,
        socketPath: holdSocket,
        ...(daemonCommand ? { daemonCommand } : {}),
      };
    }
  }
  // A codex `spawn: "own"` app-server gets a guard that stops it once its socket or state dir is gone;
  // this binary runs it (`codex-own-guard`), as the hold daemon above, since a single-file build has no script for it.
  if (common.use === 'codex' && resolved.launch && typeof resolved.launch === 'object') {
    const t = (resolved.launch as { transport?: { kind?: string; spawn?: string; guardCommand?: { command: string; args: string[] } } }).transport;
    const cmdSelf = t?.kind === 'unix' && t.spawn === 'own' && !t.guardCommand ? resolvedSelf(self) : undefined;
    if (t && cmdSelf) t.guardCommand = { command: cmdSelf[0]!, args: [...cmdSelf.slice(1), 'codex-own-guard'] };
  }
  const unavailable = resolved.unavailable ?? (missing.length ? `missing: ${missing.join(', ')}` : undefined);
  const profiles = common.profiles ?? {};
  const adaptersByBlobs = new WeakMap<BlobAccess, HarnessAdapter>();
  let adapterWithoutBlobs: HarnessAdapter | undefined;
  return {
    name,
    kind: common.use,
    ...(common.mode === 'pane' ? { mode: 'pane' as const } : {}),
    module,
    ...(unavailable ? { unavailable } : {}),
    env,
    profiles,
    options: common.options ?? {},
    run: common.run ?? {},
    ...(credentials !== undefined ? { credentials } : {}),
    launch: resolved.launch,
    adapter(log, blobs) {
      const make = () =>
        module.create({
          name,
          config: undefined,
          launch: resolved.launch,
          env,
          profiles,
          log: (level, msg, data) => log(level, `${name}: ${msg}`, data),
          harness: (other) => {
            throw new ConfigError(`${where}: another instance (${other}) is not reachable from an executor instance`);
          },
          // The executor's private session files directory (a resolved model's settings overlay), emptied at its start.
          ...(sessionFiles !== undefined ? { sessionFiles } : {}),
          ...(blobs !== undefined ? { blobs } : {}),
        });
      if (blobs === undefined) {
        return (adapterWithoutBlobs ??= make());
      }
      let cached = adaptersByBlobs.get(blobs);
      if (!cached) {
        cached = make();
        adaptersByBlobs.set(blobs, cached);
      }
      return cached;
    },
  };
}

/** The starter config `aio-exec join` writes for a fresh machine (§4.7): it opens sessions with no edits. */
export function starterConfig(hostId: string, url: string, harnesses: Record<string, { use: string }>): ExecutorConfigFile {
  return { hosts: { [hostId]: { url } }, harnesses, cwdRoots: ['/'], defaultCwd: '~' };
}

export const configExists = (path: string): boolean => existsSync(path);
