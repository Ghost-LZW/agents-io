import { Type, type Static } from '@sinclair/typebox';
import { SETTINGS_SCHEMA } from './settings-schema.gen.js';
import type { HarnessModule, HarnessResolveContext, LaunchMaterialSupport } from '@agents-io/protocol';
import { CLAUDE_CODE_DECLARATIONS, ClaudeCodeHarness, claudeRoleVariable, findOnPath, type ClaudeCodeHarnessConfig } from './adapter.js';
import { TUI_BRIDGE_COMMAND, tuiBridge } from './bridge.js';
import { HOLD_DAEMON_COMMAND, runHoldDaemonCli } from './hold-daemon.js';
import type { HoldOptions } from './hold-protocol.js';

/*
 * The Claude Code harness kind (`use: "claude-code"`, and the `claude-code` section of the older
 * `harness` block): its config keys, defaults and construction. The daemon registers it in its
 * bundle, first: it is the kind of a config that names none.
 */

const HoldSchema = Type.Object({
  /** Enable detached `aio-hold` supervision so running turns survive local daemon restarts (RS-3). */
  enabled: Type.Optional(Type.Boolean()),
  /** How to reach `aio-hold`: `'own'` (auto-spawn detached), `'daemon'` (external), or `'none'` (disabled). */
  spawn: Type.Optional(Type.Union([Type.Literal('own'), Type.Literal('daemon'), Type.Literal('none')])),
  /** Unix socket path for `aio-hold` (default: `<stateDir>/hold.sock`). */
  socketPath: Type.Optional(Type.String()),
  /** Private (0700) state directory for socket, daemon record, and running-turn snapshots. */
  stateDir: Type.Optional(Type.String()),
  /** Per-worker stdout ring buffer byte cap (default 4 MiB). */
  ringMaxBytes: Type.Optional(Type.Integer({ minimum: 1024 })),
  /** Per-worker stdout ring buffer line cap (default 4096). */
  ringMaxLines: Type.Optional(Type.Integer({ minimum: 1 })),
  /** Grace TTL to keep exited workers' buffered output for reattach drain (ms; default 5 min). */
  exitGraceMs: Type.Optional(Type.Integer({ minimum: 100 })),
  /** How long an own `aio-hold` stays up with no workers and no clients before it exits (ms; default 5 min; 0 never). */
  idleExitMs: Type.Optional(Type.Integer({ minimum: 0 })),
});

/** A `use: "claude-code"` instance's own keys (beside `use`, `env`, `cwd`, `run`, `profiles`, `options`). */
const Instance = Type.Object({
  /** CLAUDE_CONFIG_DIR: login, user settings, user skills/agents/commands, transcripts (default ~/.claude). */
  configDir: Type.Optional(Type.String()),
  /** The `claude` CLI (default: first on PATH). */
  executable: Type.Optional(Type.String()),
  /** Flag-layer settings: a settings.json path, or an inline object (Agent SDK `settings`). */
  settings: Type.Optional(Type.Union([Type.String(), Type.Record(Type.String(), Type.Unknown())])),
  /** Which settings files load (`[]` = none; default all). */
  settingSources: Type.Optional(Type.Array(Type.Union([Type.Literal('user'), Type.Literal('project'), Type.Literal('local')]))),
  mcpServers: Type.Optional(Type.Record(Type.String(), Type.Record(Type.String(), Type.Unknown()))),
  /** Local plugin directories (each may carry skills, agents, commands, hooks). */
  plugins: Type.Optional(Type.Array(Type.String())),
  /** Skills to enable: "all" or names (default: the CLI's own). */
  skills: Type.Optional(Type.Union([Type.Literal('all'), Type.Array(Type.String())])),
  /** Extra CLI flags: name without `--` → value, null for a bare flag. */
  extraArgs: Type.Optional(Type.Record(Type.String(), Type.Union([Type.String(), Type.Null()]))),
  additionalDirectories: Type.Optional(Type.Array(Type.String())),
  /** Detached `aio-hold` supervisor configuration (RS-3). */
  hold: Type.Optional(HoldSchema),
});

/** The older block's `harness.claude-code` section (beside `run`, `profiles`, `options`). */
const LegacySection = Type.Object({ claudePath: Type.Optional(Type.String()) });

/** Claude Code launch settings (ClaudeCodeHarnessConfig): what an instance's entry resolves to (`HarnessInstance.launch`). */
export interface ClaudeLaunch {
  claudePath?: string;
  configDir?: string;
  settings?: string | Record<string, unknown>;
  settingSources?: ('user' | 'project' | 'local')[];
  mcpServers?: Record<string, Record<string, unknown>>;
  plugins?: string[];
  skills?: 'all' | string[];
  extraArgs?: Record<string, string | null>;
  additionalDirectories?: string[];
  hold?: HoldOptions;
}

const pathish = (p: string) => p.startsWith('~') || p.startsWith('.') || p.includes('/');

/**
 * Launch material (docs/design/launch-material, PL-12): appended to the preset prompt like a
 * session's instructions; its rev in the session's environment. Without instructions of the session,
 * the base is the `append` of an instance's `options.sdk.systemPrompt` that is exactly the preset; a
 * prompt that replaces it (a string, another preset, any other key) gets nothing.
 */
export const CLAUDE_CODE_LAUNCH_MATERIAL: LaunchMaterialSupport = {
  revEnv: true,
  native(options) {
    const sdk = options.sdk as { systemPrompt?: unknown } | undefined;
    const sp = sdk && typeof sdk === 'object' ? sdk.systemPrompt : undefined;
    if (sp === undefined) return {};
    if (sp === null || typeof sp !== 'object' || Array.isArray(sp)) return 'replaced';
    const p = sp as Record<string, unknown>;
    const preset = p.type === 'preset' && p.preset === 'claude_code' && Object.keys(p).every((k) => k === 'type' || k === 'preset' || k === 'append') && (p.append === undefined || typeof p.append === 'string');
    if (!preset) return 'replaced';
    return typeof p.append === 'string' ? { text: p.append } : {};
  },
};

/** The group heading of one of Claude Code's own variables (`HarnessSetting.category`); the rest are grouped by `settingCategory`. */
function claudeVariableCategory(key: string): string | undefined {
  if (/^CLAUDE_CODE_(SUBAGENT_MODEL|MAX_OUTPUT|EFFORT)/.test(key)) return 'model';
  if (/^CLAUDE_CODE_ENABLE_TELEMETRY/.test(key)) return 'telemetry';
  if (/^(CLAUDE_BASH|CLAUDE_CODE_SHELL)/.test(key)) return 'shell';
  if (/^(CLAUDE_CONFIG_DIR|CLAUDE_CODE_(TMPDIR|DATA|CONFIG))/.test(key)) return 'files';
  return undefined;
}

export const claudeCodeHarnessModule: HarnessModule<ClaudeLaunch> = {
  kind: 'claude-code',
  // Feature `harness.settings`: every key it reads, as it publishes them (scripts/refresh-harness-settings.mjs), its own variables grouped.
  settings: { ...SETTINGS_SCHEMA, settings: SETTINGS_SCHEMA.settings.map((s) => { const category = s.in === 'env' ? claudeVariableCategory(s.key) : undefined; return category ? { ...s, category } : s; }) },
  runSettings: true,
  contextWindowEnv: 'CLAUDE_CODE_MAX_CONTEXT_TOKENS',
  roleVariable: claudeRoleVariable,
  schema: Instance,
  resumeCommand: (nativeId) => `claude --resume ${nativeId}`,
  defaults: {
    // No model of its own: an instance that sets none runs what Claude Code itself runs there with no `--model` (its
    // settings file's `model`, else its own default), as Codex does; never a model nobody chose (it was `haiku`).
    modelEnv: 'AGENTS_IO_LIVE_CLAUDE_MODEL',
    configDirEnv: ['CLAUDE_CONFIG_DIR'],
    // `~/.config/claude`: where a person keeps a second profile (`CLAUDE_CONFIG_DIR=~/.config/claude`), used when it exists.
    skillDirs: [
      {
        env: ['CLAUDE_CONFIG_DIR'],
        homeDir: '~/.claude',
        defaultDirs: ['~/.claude', '~/.config/claude'],
        instanceDirKey: 'configDir',
        subdir: 'skills',
        program: 'claude',
        programKey: 'executable',
        herdr: 'claude',
        sessionHook: 'claude-code',
      },
    ],
  },
  declares: CLAUDE_CODE_DECLARATIONS,
  launchMaterial: CLAUDE_CODE_LAUNCH_MATERIAL,
  // The adapter reads them from the open options (`ClaudeCodeOptions.profiles`), as it always has.
  profilesInOpen: true,
  // The terminal UI's bridge (`takeover`) and detached `aio-hold` supervisor (`HoldOptions`).
  cli: {
    [TUI_BRIDGE_COMMAND]: ({ env }) => tuiBridge(env),
    [HOLD_DAEMON_COMMAND]: ({ argv }) => runHoldDaemonCli(argv),
  },
  legacy: {
    schema: LegacySection,
    envPrefixes: ['ANTHROPIC_', 'CLAUDE_'],
    resolve: (s, ctx) => {
      const x = s as Static<typeof LegacySection>;
      return x.claudePath ? { claudePath: ctx.path(x.claudePath) } : {};
    },
  },
  listenExit: true,

  resolve(entry, ctx) {
    const x = entry as Static<typeof Instance>;
    const where = ctx.where;
    if ('CLAUDE_CONFIG_DIR' in ctx.env && x.configDir) ctx.fail(`${where}: set \`configDir\` or env.CLAUDE_CONFIG_DIR, not both`);
    const launch: ClaudeLaunch = {
      ...(x.executable ? { claudePath: pathish(x.executable) ? ctx.path(x.executable) : x.executable } : {}),
      ...(x.configDir ? { configDir: ctx.path(x.configDir) } : {}),
      ...(x.settings !== undefined ? { settings: typeof x.settings === 'string' ? ctx.path(x.settings) : claudeSettingsViaEnv(x.settings, `${where}.settings`, ctx) } : {}),
      ...(x.settingSources ? { settingSources: x.settingSources } : {}),
      ...(x.mcpServers ? { mcpServers: claudeMcpViaEnv(x.mcpServers, `${where}.mcpServers`, ctx) } : {}),
      ...(x.plugins ? { plugins: x.plugins.map((p) => ctx.path(p)) } : {}),
      ...(x.skills !== undefined ? { skills: x.skills } : {}),
      ...(x.extraArgs ? { extraArgs: x.extraArgs } : {}),
      ...(x.additionalDirectories ? { additionalDirectories: x.additionalDirectories.map((p) => ctx.path(p)) } : {}),
      ...(x.hold
        ? {
            hold: {
              ...(x.hold.enabled !== undefined ? { enabled: x.hold.enabled } : {}),
              ...(x.hold.spawn !== undefined ? { spawn: x.hold.spawn } : {}),
              ...(x.hold.socketPath ? { socketPath: ctx.path(x.hold.socketPath) } : {}),
              ...(x.hold.stateDir ? { stateDir: ctx.path(x.hold.stateDir) } : {}),
              ...(x.hold.ringMaxBytes !== undefined ? { ringMaxBytes: x.hold.ringMaxBytes } : {}),
              ...(x.hold.ringMaxLines !== undefined ? { ringMaxLines: x.hold.ringMaxLines } : {}),
              ...(x.hold.exitGraceMs !== undefined ? { exitGraceMs: x.hold.exitGraceMs } : {}),
              ...(x.hold.idleExitMs !== undefined ? { idleExitMs: x.hold.idleExitMs } : {}),
            },
          }
        : {}),
    };
    return { launch };
  },

  create(init) {
    const x = init.launch;
    // A bare name is looked up on the instance's PATH (else the daemon's), as the CLI would be.
    const claudePath = x.claudePath && !x.claudePath.includes('/') ? (findOnPath(x.claudePath, init.env.PATH ?? process.env.PATH) ?? x.claudePath) : x.claudePath;
    const config: ClaudeCodeHarnessConfig = {
      env: init.env,
      ...(claudePath ? { claudePath } : {}),
      // The terminal UI runs the command as configured: `aio tui` looks a bare name up on its own PATH.
      ...(x.claudePath ? { tuiCommand: x.claudePath } : {}),
      ...(x.configDir ? { configDir: x.configDir } : {}),
      ...(x.settings !== undefined ? { settings: x.settings as ClaudeCodeHarnessConfig['settings'] } : {}),
      ...(x.settingSources ? { settingSources: x.settingSources } : {}),
      ...(x.mcpServers ? { mcpServers: x.mcpServers as ClaudeCodeHarnessConfig['mcpServers'] } : {}),
      ...(x.plugins ? { plugins: x.plugins } : {}),
      ...(x.skills !== undefined ? { skills: x.skills } : {}),
      ...(x.extraArgs ? { extraArgs: x.extraArgs } : {}),
      ...(x.additionalDirectories ? { additionalDirectories: x.additionalDirectories } : {}),
      ...(x.hold ? { hold: x.hold } : {}),
      ...(init.blobs ? { blobs: init.blobs } : {}),
      ...(init.sessionFiles !== undefined ? { sessionFiles: init.sessionFiles } : {}),
    };
    return new ClaudeCodeHarness(config);
  },
};

const VAR_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
const envRef = (v: unknown): string | undefined => (typeof v === 'string' && v.startsWith('env:') ? v.slice(4) : undefined);

/** Claude `mcpServers`: "env:NAME" becomes `${NAME}` (the CLI expands it in command, args, env, url, headers). */
function claudeMcpViaEnv<T>(v: T, at: string, ctx: Pick<HarnessResolveContext, 'secrets'>): T {
  const name = envRef(v);
  if (name !== undefined) {
    const value = ctx.secrets.value(name, at);
    if (value !== undefined) ctx.secrets.toChild(name, value, at);
    return `\${${name}}` as T;
  }
  if (Array.isArray(v)) return v.map((x, i) => claudeMcpViaEnv(x, `${at}[${i}]`, ctx)) as T;
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, claudeMcpViaEnv(x, `${at}.${k}`, ctx)])) as T;
  return v;
}

/** Claude inline `settings` (passed as `--settings <json>`): "env:NAME" only under `settings.env`, moved to the child env. */
function claudeSettingsViaEnv(st: Record<string, unknown>, at: string, ctx: Pick<HarnessResolveContext, 'secrets' | 'fail'>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(st)) {
    if (k === 'env' && v && typeof v === 'object' && !Array.isArray(v)) {
      const kept: Record<string, unknown> = {};
      for (const [vk, vv] of Object.entries(v)) {
        const name = envRef(vv);
        if (name === undefined) kept[vk] = vv;
        else if (!VAR_NAME.test(vk)) ctx.fail(`${at}.env: ${JSON.stringify(vk)} is not a variable name`);
        else {
          const value = ctx.secrets.value(name, `${at}.env.${vk}`);
          if (value !== undefined) ctx.secrets.toChild(vk, value, `${at}.env.${vk}`);
        }
      }
      out[k] = kept;
    } else out[k] = noEnvRefs(v, `${at}.${k}`, 'the claude command line (--settings)', 'set it under settings.env or the instance env', ctx);
  }
  return out;
}

function noEnvRefs(v: unknown, at: string, line: string, hint: string, ctx: Pick<HarnessResolveContext, 'fail'>): unknown {
  if (envRef(v) !== undefined) ctx.fail(`${at}: "env:" values would be on ${line}, visible to other local users via ps; ${hint}`);
  if (Array.isArray(v)) v.forEach((x, i) => noEnvRefs(x, `${at}[${i}]`, line, hint, ctx));
  else if (v && typeof v === 'object') for (const [k, x] of Object.entries(v)) noEnvRefs(x, `${at}.${k}`, line, hint, ctx);
  return v;
}
