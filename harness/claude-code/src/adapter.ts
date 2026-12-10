import { execFile, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { accessSync, constants, existsSync, readFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { nestSettings, removeSessionFile, runAliasEnv, runEnvValues, type BlobAccess, type HarnessAdapter, type HarnessCaps, type HarnessDeclarations, type HarnessOpenArgs, type HarnessSession, type HarnessTakeover, type HarnessTakeoverArgs, type NativeItemDiffResult, type NativeItemFull, type NativePast, type PastCursor, type PastQuery, type TranscriptRead } from '@agents-io/protocol';
import {
  HoldConnection,
  HoldProcessClient,
  defaultHoldSocketPath,
  defaultHoldStateDir,
  ensureOwnHoldDaemon,
  loadHoldTurnSnapshot,
  removeHoldTurnSnapshot,
  stopOwnHoldDaemon,
} from './hold-client.js';
import type { HoldOptions, HoldReattachOkFrame, HoldTurnSnapshot } from './hold-protocol.js';
import { readClaudeItemDiff } from './item-diff.js';
import { readClaudeItemFull } from './item-full.js';
import { claudeConfigDirOf, claudePastInfo, claudePastSessions } from './past.js';
import { readClaudeTurns } from './read-turns.js';
import { blobResolvers } from './media.js';
import { settingsOverlay, settingsOverlayRefused } from './overlay.js';
import { AsyncQueue } from './queue.js';
import { ClaudeCodeSession, defaultProfile, isEffort, ownPermissionMode, permissionModeFor } from './session.js';
import { claudeTuiTakeover } from './takeover.js';
import type { ClaudeCodeOptions, ClaudeProfile, Options, QueryFn, SDKUserMessage } from './types.js';
import {
  DEFAULT_FIRST_BYTE_TIMEOUT_MS,
  DEFAULT_IDLE_TIMEOUT_MS,
  DEFAULT_STALL_NOTICE,
  type FallbackSources,
  fallbackChain,
} from './watchdog.js';

/** The variable Claude Code reads for the model of one of its own roles (`HarnessModule.roleVariable`, feature `session.create.aliases`). */
export const claudeRoleVariable = (role: string): string => (role === 'subagent' ? 'CLAUDE_CODE_SUBAGENT_MODEL' : `ANTHROPIC_DEFAULT_${role.toUpperCase()}_MODEL`);

/** SDK 0.x: the minor is the breaking component. */
export const SUPPORTED_SDK = /^0\.3\./;
export const SUPPORTED_CLI = /^2\./;

export const claudeCodeCaps: HarnessCaps = {
  steer: 'tool_boundary',
  interrupt: true,
  approvals: true,
  questions: true,
  tokenDeltas: true,
  // Query.cancelAsyncMessage ships in sdk.mjs 0.3.x (control_request cancel_async_message) but is untyped.
  cancelQueued: true,
  // shouldQuery:false exists but is unverified in headless mode; not offered.
  injectWithoutTurn: false,
  resume: true,
  switchModelMidSession: true,
  // Tool-list changes need a new CLI process; permission-mode-only changes do not.
  switchProfileMidSession: false,
  // `applyFlagSettings({ effortLevel })` per turn (session.ts), at these levels.
  switchEffortMidSession: true,
  efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
};

/**
 * How this adapter launches Claude Code: one value per deployment harness
 * instance. Everything is optional; omitted means the CLI's own default.
 */
export interface ClaudeCodeHarnessConfig {
  /** Path of the `claude` CLI to drive (default: first `claude` on PATH). */
  claudePath?: string;
  /**
   * The `claude` command its own terminal UI runs as when it takes a session over (`takeover`),
   * started by the host's `aio tui` client: a bare name is looked up on that client's PATH.
   * Default: `claudePath`, else `claude`.
   */
  tuiCommand?: string;
  /**
   * Environment for the CLI, over `process.env` (an `undefined` value removes
   * the variable). Per-open `ClaudeCodeOptions.env` goes over this.
   */
  env?: Record<string, string | undefined>;
  /**
   * Claude Code's config directory (`CLAUDE_CONFIG_DIR`, default `~/.claude`):
   * login, user settings, user skills/agents/commands, session transcripts.
   * Wins over `env.CLAUDE_CONFIG_DIR`.
   */
  configDir?: string;
  /** Flag-layer settings: a settings.json path or an object (SDK `settings`, CLI `--settings`). */
  settings?: Options['settings'];
  /** Filesystem settings to load (SDK `settingSources`; `[]` = none, omitted = all). */
  settingSources?: Options['settingSources'];
  /** MCP servers for every session (the host's `HarnessOpenArgs.mcp` server is added on top). */
  mcpServers?: Options['mcpServers'];
  /** Local plugin directories (SDK `plugins: [{ type: 'local', path }]`, CLI `--plugin-dir`). */
  plugins?: string[];
  /** Skills to enable (SDK `skills`): `'all'` or names. Omitted: the CLI's defaults. */
  skills?: Options['skills'];
  /** Extra CLI flags (SDK `extraArgs`: name without `--` → value, `null` for a bare flag). */
  extraArgs?: Record<string, string | null>;
  /** Directories every session may access besides `cwd` (merged with the profile's). */
  additionalDirectories?: string[];
  /** Profile name → native settings, defaults for every session (per-open `options.profiles` win). */
  profiles?: Record<string, ClaudeProfile>;
  /**
   * The host's blob store (`HarnessFactoryInit.blobs`): media inputs resolve against it
   * (`blobResolvers`) unless the open options give `resolveImage` / `resolveFile`.
   */
  blobs?: BlobAccess;
  /**
   * The host's private session files directory (`HarnessFactoryInit.sessionFiles`): where a session
   * with a resolved model's settings file gets its settings overlay (`settingsOverlay`), removed when
   * the session ends. Absent: such a model is refused `model_unavailable`, unless there is nothing to
   * lay it over or hide (no instance settings and no user, project or local settings loaded).
   */
  sessionFiles?: string;
  /** Detached `aio-hold` supervisor configuration (`RS-3`). */
  hold?: HoldOptions;
  /** Injected `query` (tests). Default: the Agent SDK's. */
  query?: QueryFn;
  /** Override detected versions (tests). */
  sdkVersion?: string;
  cliVersion?: () => Promise<string>;
}

function isHoldEnabled(hold?: HoldOptions): boolean {
  return hold?.enabled === true && hold.spawn !== 'none';
}

export function findOnPath(bin: string, path = process.env.PATH ?? ''): string | undefined {
  for (const dir of path.split(delimiter)) {
    if (!dir) continue;
    const p = join(dir, bin);
    try {
      accessSync(p, constants.X_OK);
      return p;
    } catch {
      // next
    }
  }
  return undefined;
}

/**
 * Whether the SDK takes `path` for a script to start with a JavaScript runtime rather than a
 * program to run (its own test: these endings). It then picks bun when it runs under bun, as in the
 * executor's single-file build, where no bun is installed; the adapter asks for Node instead.
 */
export function isScriptPath(path: string): boolean {
  return /\.(m?js|jsx|tsx?)$/.test(path);
}

/**
 * The Claude Agent SDK version this package is built with: the exact version `package.json` pins.
 * Baked in, not read from `node_modules` at run time: a single-file build of the executor
 * (docs/design/executor-packaging §3 #2) has no `node_modules`. `test/sdk-version.local.test.ts`
 * fails when it and the pin (or the installed SDK) differ: bump all three together.
 */
export const CLAUDE_AGENT_SDK_VERSION = '0.3.291';

export function readSdkVersion(): string {
  return CLAUDE_AGENT_SDK_VERSION;
}

export function cliVersionOf(path: string, env?: NodeJS.ProcessEnv): Promise<string> {
  return new Promise((resolve, reject) =>
    execFile(path, ['--version'], { timeout: 15_000, ...(env ? { env } : {}) }, (err, stdout) => {
      if (err) return reject(new Error(`cannot run ${path} --version: ${err.message}`));
      const m = /(\d+\.\d+\.\d+)/.exec(stdout);
      if (!m) return reject(new Error(`unrecognized ${path} --version output: ${stdout.trim()}`));
      resolve(m[1]!);
    }),
  );
}

/** Throws unless both versions are ones this adapter was written against. */
export function assertSupported(sdk: string, cli: string): void {
  if (!SUPPORTED_SDK.test(sdk))
    throw new Error(`@agents-io/harness-claude-code: unsupported Claude Agent SDK ${sdk} (supported: 0.3.x)`);
  if (!SUPPORTED_CLI.test(cli))
    throw new Error(`@agents-io/harness-claude-code: unsupported Claude Code CLI ${cli} (supported: 2.x)`);
}

/** What every Claude Code adapter declares statically (`HarnessModule.declares`). */
export const CLAUDE_CODE_DECLARATIONS = Object.freeze({
  displayName: 'Claude Code',
  /** `/compact` sent as the turn's user message compacts the session (`compact_boundary`, no answer text). */
  compact: Object.freeze({ command: '/compact' } as const),
  /** Every session runs its own CLI child: `args.env` is the top layer of its environment. */
  sessionEnv: 'open',
  /** Its own TUI takes a session over (`takeover`): one Claude session has one writer. */
  attach: 'takeover',
  /** A resolved model's env, unset list and arguments reach the session's own CLI child through its open (feature `models`). */
  modelLaunch: 'open',
  /**
   * What a model resolver's arguments may set (INVARIANTS PL-8): the model, the effort, and a
   * settings file that holds only routing `env` (`to: "settings"`: an existing absolute path, its JSON
   * only `env` with keys a resolver may set; never inline JSON, permissions, hooks or a key helper). A
   * catalog writes one so that its routing wins over the person's own settings. Nothing else: no
   * permission mode, tools, MCP config or system prompt.
   */
  modelArgs: Object.freeze([
    Object.freeze({ flag: '--model', to: 'model' } as const),
    Object.freeze({ flag: '--effort', to: 'effort' } as const),
    Object.freeze({ flag: '--settings', to: 'settings' } as const),
  ]),
}) satisfies HarnessDeclarations;

/**
 * Drives the locally installed Claude Code CLI through the official Agent SDK's
 * `query()` with streaming input. No agent loop of its own.
 */
export class ClaudeCodeHarness implements HarnessAdapter {
  readonly id = 'claude-code';
  /** True when detached `aio-hold` supervision is enabled (`RS-3`); false in plain stdio mode. */
  readonly adopts: boolean;
  /** Present only when `hold` is enabled so `Gateway.stop()` detaches lanes instead of interrupting turns. */
  readonly detach?: () => Promise<void>;
  readonly displayName = CLAUDE_CODE_DECLARATIONS.displayName;
  readonly compact = CLAUDE_CODE_DECLARATIONS.compact;
  readonly sessionEnv = CLAUDE_CODE_DECLARATIONS.sessionEnv;
  readonly attach = CLAUDE_CODE_DECLARATIONS.attach;
  readonly modelLaunch = CLAUDE_CODE_DECLARATIONS.modelLaunch;
  readonly modelArgs = CLAUDE_CODE_DECLARATIONS.modelArgs;
  private probed: Promise<{ version: string; caps: HarnessCaps }> | undefined;
  private readonly activeSessions = new Set<ClaudeCodeSession>();

  constructor(private readonly config: ClaudeCodeHarnessConfig = {}) {
    const holdOn = isHoldEnabled(config.hold);
    this.adopts = holdOn;
    if (holdOn) {
      this.detach = () => this.detachAll();
    }
  }

  /** Detach every active session from `aio-hold` before closing SDK `Query` instances (`RS-3`). */
  private async detachAll(): Promise<void> {
    const sessions = [...this.activeSessions];
    this.activeSessions.clear();
    await Promise.all(sessions.map((s) => s.detach()));
  }

  /**
   * Stops any remaining sessions and terminates the `spawn: 'own'` `aio-hold` daemon cleanly
   * on non-handover shutdown (`drain { reason: 'shutdown' }`). Never called after `detach()`.
   */
  async dispose(): Promise<void> {
    const sessions = [...this.activeSessions];
    this.activeSessions.clear();
    await Promise.all(sessions.map((s) => s.close('shutdown').catch(() => undefined)));
    const h = this.config.hold;
    if (!isHoldEnabled(h) || (h?.spawn ?? 'own') !== 'own') return;
    const stateDir = h?.stateDir ?? defaultHoldStateDir();
    let holdPid: number | undefined;
    try {
      const rec = JSON.parse(readFileSync(join(stateDir, 'hold.json'), 'utf8')) as { pid?: unknown };
      if (typeof rec.pid === 'number' && Number.isSafeInteger(rec.pid) && rec.pid > 1) holdPid = rec.pid;
    } catch {
      // No hold.json record.
    }
    const stopped = stopOwnHoldDaemon(stateDir);
    if (stopped && holdPid !== undefined) {
      const deadline = Date.now() + 2500;
      while (Date.now() < deadline) {
        try {
          process.kill(holdPid, 0);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'EPERM') break;
        }
        await new Promise((r) => setTimeout(r, 25));
      }
    }
  }

  /** Stops the `spawn: 'own'` `aio-hold` daemon recorded for this harness (tests / ops cleanup). */
  shutdownOwnHoldDaemon(): boolean {
    const h = this.config.hold;
    if (!isHoldEnabled(h) || (h?.spawn ?? 'own') !== 'own') return false;
    return stopOwnHoldDaemon(h?.stateDir ?? defaultHoldStateDir());
  }

  /**
   * Claude Code's interactive TUI takes the session (decision 15, S2): it starts on the same
   * Claude session id with hooks and a bridge of this launch only (`claudeTuiTakeover`), in this
   * instance's config dir; its `harness` (`ClaudeTuiHarness`) runs the session's turns meanwhile.
   */
  takeover(a: HarnessTakeoverArgs): Promise<HarnessTakeover> {
    const executable = this.config.tuiCommand ?? this.config.claudePath;
    return claudeTuiTakeover(a, { ...(executable ? { executable } : {}), ...(this.config.configDir ? { configDir: this.config.configDir } : {}) });
  }

  /**
   * Feature `models` (`HarnessAdapter.modelLaunchRefused`): a resolved model's settings file cannot be
   * laid over this instance's own settings (`settingsOverlayRefused`): refused when the name is
   * resolved, not at the first message. The posture is not known then: the settings are checked as a
   * non-isolated open of this instance reads them (its options' `sdk.settings` over the instance's, as `open`).
   */
  modelLaunchRefused(s: { launchArgs?: readonly string[]; unsetEnv?: readonly string[]; options?: Readonly<Record<string, unknown>> }): string | undefined {
    const sdk = (s.options as ClaudeCodeOptions | undefined)?.sdk;
    const own = (sdk?.settings !== undefined ? sdk.settings : this.config.settings) as string | Record<string, unknown> | undefined;
    const sources = sdk?.settingSources ?? this.config.settingSources;
    return settingsOverlayRefused(own, s.launchArgs, this.config.sessionFiles, sources === undefined || sources.length > 0);
  }

  /**
   * Claude Code's own earlier sessions in this instance's config dir (`HarnessAdapter.pastSessions`,
   * feature `sessions.past`): listed from the transcripts' first and last lines, never their body.
   */
  pastSessions(q: PastQuery): Promise<{ sessions: NativePast[]; next?: PastCursor }> {
    return claudePastSessions(claudeConfigDirOf(this.config), q);
  }

  pastInfo(nativeId: string): Promise<NativePast | undefined> {
    return claudePastInfo(claudeConfigDirOf(this.config), nativeId);
  }

  /**
   * One of Claude Code's own sessions in this instance's config dir as turns (`HarnessAdapter.readTurns`,
   * docs/design/session-references §3.1): read from its transcript on demand, for the host to reduce.
   */
  readTurns(q: { nativeId: string }): Promise<TranscriptRead | undefined> {
    return readClaudeTurns(claudeConfigDirOf(this.config), q.nativeId);
  }

  readItemDiff(nativeId: string, q: { itemId?: string; path?: string; cwd?: string }): Promise<NativeItemDiffResult | undefined> {
    return readClaudeItemDiff(claudeConfigDirOf(this.config), nativeId, q);
  }

  readItemFull(nativeId: string, q: { itemId: string; cwd?: string }): Promise<NativeItemFull | undefined> {
    return readClaudeItemFull(claudeConfigDirOf(this.config), nativeId, q);
  }

  private claudePath(): string {
    const p = this.config.claudePath ?? findOnPath('claude');
    if (!p) throw new Error('@agents-io/harness-claude-code: `claude` CLI not found on PATH; install Claude Code, or set `executable` on its harness entry in aio.config.json (`claudePath` in the adapter options)');
    return p;
  }

  /** process.env < config.env < CLAUDE_CONFIG_DIR < options.env < args.env (per session, top layer); undefined values removed. */
  private childEnv(extra?: Record<string, string | undefined>): Record<string, string> {
    const env: Record<string, string | undefined> = {
      ...process.env,
      CLAUDE_AGENT_SDK_CLIENT_APP: 'agents-io/0.1.0',
      ...this.config.env,
      ...(this.config.configDir ? { CLAUDE_CONFIG_DIR: this.config.configDir } : {}),
      ...extra,
    };
    // A restart must not silently re-run side effects of an interrupted turn.
    delete env.CLAUDE_CODE_RESUME_INTERRUPTED_TURN;
    for (const k of Object.keys(env)) if (env[k] === undefined) delete env[k];
    return env as Record<string, string>;
  }

  probe(): Promise<{ version: string; caps: HarnessCaps }> {
    this.probed ??= (async () => {
      const sdk = this.config.sdkVersion ?? readSdkVersion();
      const cli = await (this.config.cliVersion ?? (() => cliVersionOf(this.claudePath(), this.childEnv())))();
      assertSupported(sdk, cli);
      return { version: `claude-code ${cli} (agent-sdk ${sdk})`, caps: claudeCodeCaps };
    })();
    this.probed.catch(() => (this.probed = undefined));
    return this.probed;
  }

  async open(args: HarnessOpenArgs): Promise<HarnessSession> {
    await this.probe();
    const c = this.config;
    const given = (args.options ?? {}) as ClaudeCodeOptions;
    // Explicit options win over the blob store's resolvers.
    const options: ClaudeCodeOptions = { ...(c.blobs ? blobResolvers(c.blobs) : {}), ...given, profiles: { ...c.profiles, ...given.profiles } };
    const isolated = args.isolatedPosture === true;
    const rawProfile = options.profiles?.[args.run.profile] ?? defaultProfile(args.run.profile);
    const profile: ClaudeProfile = isolated
      ? {
          permissionMode: 'default',
          permissionPrompts: rawProfile.permissionPrompts ?? 'host',
          ...(rawProfile.disallowedTools ? { disallowedTools: rawProfile.disallowedTools } : {}),
        }
      : rawProfile;
    // Never omit: the CLI default may be 'auto'. With `bypassModels` it is the run model's (HC-5).
    // A session's own `permissions.defaultMode` (`run.settings`) is its mode: the SDK's option would otherwise win over the settings.
    const ownMode = isolated ? undefined : ownPermissionMode(args.run);
    const permissionMode = isolated ? 'default' : (ownMode ?? permissionModeFor(profile, args.run.model));
    // HC-5: a profile whose mode follows the model may enter bypass later (setPermissionMode needs the
    // launch flag) and may leave it (prompts then need canUseTool).
    const byModel = isolated ? false : (profile.bypassModels?.length ?? 0) > 0;
    const sessionId = args.resume ?? randomUUID();
    const prompt = new AsyncQueue<SDKUserMessage>();
    const stderr: string[] = [];
    const pushStderr = (chunk: string) => {
      stderr.push(chunk);
      if (stderr.length > 200) stderr.splice(0, stderr.length - 200);
      options.sdk?.stderr?.(chunk);
    };
    // Filled in below from the options the CLI is given; read when the watchdog fires.
    let fallbackSources: FallbackSources | undefined;
    const firstByteMs = options.firstByteTimeoutMs ?? DEFAULT_FIRST_BYTE_TIMEOUT_MS;
    const idleMs = options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS;
    const fallbackModels = () =>
      options.firstByteFallbackModel
        ? [options.firstByteFallbackModel]
        : fallbackSources
          ? fallbackChain(fallbackSources)
          : [];

    const env = this.childEnv({ ...options.env, ...args.env });
    // A resolved model's unset list goes last, over every layer (feature `models`; the executor let only model variables through, PL-8).
    for (const k of args.unsetEnv ?? []) delete env[k];
    // The session's own roles' models (`run.aliases`, feature `session.create.aliases`): over every layer, the overlay's too.
    const aliasEnv = runAliasEnv(claudeRoleVariable, args.run.aliases);
    Object.assign(env, aliasEnv);
    // The session's own variables and settings (`run.env`, `run.settings`, feature `session.create.settings`): over every
    // layer, the config directory's and the overlay's too; none in the isolated posture. A secret is read on this machine.
    const ownEnv = isolated ? { ok: true as const, env: {} } : runEnvValues(args.run.env, args.secret);
    if (!ownEnv.ok) throw Object.assign(new Error(`secret_missing: ${ownEnv.variable} names the secret ${ownEnv.missing}, which this machine's secret store does not have (aio secret set ${ownEnv.missing})`), { code: 'secret_missing' });
    Object.assign(env, ownEnv.env);
    const ownSettingsFlat = isolated ? {} : (args.run.settings ?? {});
    const mine = Object.keys(ownSettingsFlat).length || Object.keys(ownEnv.env).length ? { settings: nestSettings(ownSettingsFlat), env: ownEnv.env } : undefined;
    if (isolated) env.CLAUDE_CODE_DISABLE_AUTO_MEMORY = '1';

    const mcpServers: Options['mcpServers'] = isolated ? {} : { ...c.mcpServers, ...options.sdk?.mcpServers };
    const hostServer = options.mcpServerName ?? 'agents_io';
    if (args.mcp) {
      const transport = options.mcpTransport ?? args.mcp.transport ?? 'http';
      // The SDK passes mcpServers to the CLI as `--mcp-config <json>` (argv, readable via ps by
      // other local users). The token goes in the CLI's env instead; the CLI expands ${VAR} in headers.
      env[MCP_TOKEN_ENV] = args.mcp.token;
      mcpServers[hostServer] = {
        type: transport,
        url: args.mcp.url,
        headers: { Authorization: `Bearer \${${MCP_TOKEN_ENV}}` },
        // Host output tools are in every prompt, not deferred behind tool search, unless the
        // deployment trades that for a shorter fixed prefix (`mcpAlwaysLoad: false`).
        ...(transport === 'http' && options.mcpAlwaysLoad !== false ? { alwaysLoad: true } : {}),
      } as NonNullable<Options['mcpServers']>[string];
    }

    // Hold supervision is strictly instance-level (`ClaudeCodeHarnessConfig.hold` / `harnesses.<name>.hold`)
    // so `adopts`, `detach`, and `open()` never disagree.
    const adoptOnly = options.adoptOnly === true;
    const hold = c.hold;
    const holdActive = isHoldEnabled(hold) && !options.sdk?.spawnClaudeCodeProcess && !this.config.query;
    if (adoptOnly && (!holdActive || !args.resume)) {
      throw Object.assign(new Error('adoptOnly requires active hold supervision and a resume session id'), { code: 'adopt_unavailable' });
    }
    const holdStateDir = hold?.stateDir ?? defaultHoldStateDir();
    const holdSocketPath = hold?.socketPath ?? defaultHoldSocketPath(holdStateDir);
    const holdSpawn = hold?.spawn ?? 'own';

    let reattachState: { conn: HoldConnection; ok: HoldReattachOkFrame; snap: HoldTurnSnapshot } | undefined;
    let freshHold: { conn: HoldConnection; holdId: string; stateDir: string } | undefined;

    if (holdActive) {
      if (args.resume) {
        const existingSnap = loadHoldTurnSnapshot(holdStateDir, args.resume);
        if (existingSnap) {
          let conn: HoldConnection | undefined;
          try {
            if (!existsSync(holdSocketPath)) {
              throw new Error('aio-hold socket not present');
            }
            conn = await HoldConnection.connect(holdSocketPath);
            await conn.hello();
            const ok = await conn.request<HoldReattachOkFrame>({
              t: 'reattach',
              holdId: existingSnap.holdId,
              afterSeq: existingSnap.lastSeq,
            });
            if (ok.gap && !ok.alive) {
              conn.destroy();
              removeHoldTurnSnapshot(holdStateDir, args.resume);
            } else {
              reattachState = { conn, ok, snap: existingSnap };
            }
          } catch {
            conn?.destroy();
            removeHoldTurnSnapshot(holdStateDir, args.resume);
          }
        }
      }

      if (!reattachState && adoptOnly) {
        throw Object.assign(new Error(`adoptOnly: no live held Claude Code turn to adopt for ${args.resume}`), { code: 'adopt_unavailable' });
      }

      if (!reattachState) {
        if (holdSpawn === 'own') {
          const ensured = await ensureOwnHoldDaemon({
            ...hold,
            stateDir: holdStateDir,
            socketPath: holdSocketPath,
          });
          const conn = await HoldConnection.connect(ensured.socketPath);
          try {
            await conn.hello();
          } catch (err) {
            conn.destroy();
            throw err;
          }
          freshHold = { conn, holdId: randomUUID(), stateDir: ensured.stateDir };
        } else if (holdSpawn === 'daemon') {
          try {
            if (existsSync(holdSocketPath)) {
              const conn = await HoldConnection.connect(holdSocketPath);
              try {
                await conn.hello();
                freshHold = { conn, holdId: randomUUID(), stateDir: holdStateDir };
              } catch {
                conn.destroy();
              }
            }
          } catch {
            // External aio-hold unreachable: fall back to local spawn so honest cut recovery
            // settles the dangling turn and future turns resume cleanly via --resume.
          }
        }
      }
    }

    // On reattach, build an MCP server map carrying the new daemon's URL & freshly minted bearer
    // token (sent over the 0600 Unix socket via `Query.setMcpServers`, never in argv), preserving
    // any user-configured MCP servers.
    const refreshMcpServers: Options['mcpServers'] | undefined =
      reattachState && args.mcp
        ? {
            ...(isolated ? {} : { ...c.mcpServers, ...options.sdk?.mcpServers }),
            [hostServer]: {
              type: options.mcpTransport ?? args.mcp.transport ?? 'http',
              url: args.mcp.url,
              headers: { Authorization: `Bearer ${args.mcp.token}` },
              ...((options.mcpTransport ?? args.mcp.transport ?? 'http') === 'http' && options.mcpAlwaysLoad !== false
                ? { alwaysLoad: true }
                : {}),
            } as NonNullable<Options['mcpServers']>[string],
          }
        : undefined;

    // A resolved model's settings file laid over the instance's in a private session file (feature `models`, PL-2, PL-8):
    // the instance's own settings in the isolated posture are none, the catalog's routing still applies. Removed when the session ends.
    // The base is the settings the CLI would get without the model: `options.sdk.settings` wins over the instance's (not in the isolated posture).
    // When reattaching to an already-running held CLI, skip writing a spare unused overlay file and reuse `snap.settingsFile`.
    const own = (!isolated && options.sdk?.settings !== undefined ? options.sdk.settings : c.settings) as string | Record<string, unknown> | undefined;
    const sources = isolated ? [] : (options.sdk?.settingSources ?? c.settingSources);
    const layered = reattachState
      ? {
          ok: true as const,
          settings: reattachState.snap.settingsFile ?? (isolated ? undefined : own),
          ...(reattachState.snap.settingsFile ? { file: reattachState.snap.settingsFile } : {}),
        }
      : settingsOverlay(own, { launchArgs: args.launchArgs, unsetEnv: args.unsetEnv, env: aliasEnv, ...(mine ? { session: mine } : {}) }, { dir: c.sessionFiles, owner: 'claude-code', session: args.sessionKey, isolated, lowerLayers: sources === undefined || sources.length > 0 });
    if (!layered.ok) {
      reattachState?.conn.destroy();
      freshHold?.conn.destroy();
      throw Object.assign(new Error(layered.message), { code: 'model_unavailable', detail: { reason: 'settings_overlay' } });
    }
    const activeSettingsFile = reattachState ? reattachState.snap.settingsFile : layered.file;

    const session: ClaudeCodeSession = new ClaudeCodeSession({
      args,
      options,
      profile,
      permissionMode,
      sessionId,
      prompt,
      stderrTail: () => stderr.slice(-20).join('').trim(),
      ...(firstByteMs > 0 ? { watchdog: { timeoutMs: firstByteMs, fallbackModels } } : {}),
      ...(idleMs > 0
        ? { stall: { timeoutMs: idleMs, notice: options.idleStallNotice ?? DEFAULT_STALL_NOTICE, fallbackModels } }
        : {}),
      ...(reattachState
        ? {
            adopt: reattachState.snap,
            hold: {
              holdId: reattachState.snap.holdId,
              stateDir: holdStateDir,
              ...(refreshMcpServers ? { refreshMcpServers } : {}),
              ...(activeSettingsFile ? { settingsFile: activeSettingsFile } : {}),
            },
          }
        : freshHold
          ? {
              hold: {
                holdId: freshHold.holdId,
                stateDir: freshHold.stateDir,
                ...(activeSettingsFile ? { settingsFile: activeSettingsFile } : {}),
              },
            }
          : {}),
    });

    let reattachedClient: HoldProcessClient | undefined;
    if (reattachState) {
      reattachedClient = HoldProcessClient.createForReattach(
        reattachState.conn,
        reattachState.ok,
        reattachState.snap.lastSeq,
        {
          onPid: (pid) => session.setWorkerPid(pid),
          onStderr: pushStderr,
        },
      );
      session.setHoldClient(reattachedClient);
    }
    // Host tools check their own destinations (Policy.outbound): never ask a person to approve them.
    const allowedTools = isolated
      ? args.mcp && options.mcpAutoAllow !== false
        ? [`mcp__${hostServer}`]
        : undefined
      : args.mcp && options.mcpAutoAllow !== false
        ? [...new Set([...(profile.allowedTools ?? []), `mcp__${hostServer}`])]
        : profile.allowedTools;

    const ISOLATED_BUILTIN_TOOLS = ['Read', 'Glob', 'Grep', 'Edit', 'Write', 'Bash', 'WebFetch', 'WebSearch', 'TodoWrite'];
    const ISOLATED_DISALLOWED_TOOLS = ['PushNotification', 'Monitor', 'PowerShell', 'RemoteTrigger', 'CronCreate'];
    const disallowedTools = [
      ...new Set([
        ...(profile.disallowedTools ?? []),
        ...(args.disallowedTools ?? []),
        ...(isolated ? ISOLATED_DISALLOWED_TOOLS : []),
      ]),
    ];
    const additionalDirectories = isolated
      ? []
      : [...new Set([...(c.additionalDirectories ?? []), ...(profile.additionalDirectories ?? [])])];
    const usePidSpawn = !options.sdk?.spawnClaudeCodeProcess && !this.config.query;
    const isolatedHooks: Options['hooks'] | undefined = isolated
      ? {
          ...options.sdk?.hooks,
          PreToolUse: [
            ...(options.sdk?.hooks?.PreToolUse ?? []),
            {
              matcher: 'Bash|Monitor|PowerShell',
              hooks: [
                async () => ({
                  hookSpecificOutput: {
                    hookEventName: 'PreToolUse' as const,
                    permissionDecision: 'ask' as const,
                    permissionDecisionReason: 'Isolated session requires explicit command confirmation.',
                  },
                }),
              ],
            },
          ],
        }
      : options.sdk?.hooks;

    const ISOLATED_STRIPPED_EXTRA_ARGS = new Set([
      'permission-mode',
      'dangerously-skip-permissions',
      'allow-dangerously-skip-permissions',
      'allowedTools',
      'allowed-tools',
      'tools',
      'settings',
      'setting-sources',
      'mcp-config',
      'plugin-dir',
      'add-dir',
    ]);
    const filterExtraArgs = (extra?: Record<string, string | null>): Record<string, string | null> | undefined => {
      if (!extra) return undefined;
      if (!isolated) return extra;
      const out: Record<string, string | null> = {};
      for (const [k, v] of Object.entries(extra)) {
        if (!ISOLATED_STRIPPED_EXTRA_ARGS.has(k)) out[k] = v;
      }
      return Object.keys(out).length > 0 ? out : undefined;
    };

    const sdkSpread: Partial<Options> = (() => {
      if (!options.sdk) return {};
      if (!isolated) return options.sdk;
      const {
        settings: _s,
        settingSources: _ss,
        allowedTools: _at,
        tools: _t,
        plugins: _pl,
        mcpServers: _m,
        strictMcpConfig: _sm,
        additionalDirectories: _ad,
        permissionMode: _pm,
        allowDangerouslySkipPermissions: _adsp,
        extraArgs: sdkExtra,
        ...safeSdk
      } = options.sdk;
      const filteredSdkExtra = filterExtraArgs(sdkExtra);
      return filteredSdkExtra ? { ...safeSdk, extraArgs: filteredSdkExtra } : safeSdk;
    })();
    const filteredConfigExtra = filterExtraArgs(c.extraArgs);
    const claudePath = this.claudePath();
    const sdkOptions: Options = {
      ...(layered.settings !== undefined ? { settings: layered.settings } : {}),
      ...(isolated ? { settingSources: [] } : c.settingSources ? { settingSources: c.settingSources } : {}),
      ...(!isolated && c.plugins?.length ? { plugins: c.plugins.map((path) => ({ type: 'local' as const, path })) } : {}),
      ...(!isolated && c.skills !== undefined ? { skills: c.skills } : {}),
      ...(filteredConfigExtra ? { extraArgs: filteredConfigExtra } : {}),
      // Without a systemPrompt the SDK sends an empty one: no Claude Code prompt, no tool guidance.
      systemPrompt: { type: 'preset', preset: 'claude_code' },
      ...sdkSpread,
      // A resolved model's overlay already holds `options.sdk.settings` (its base): it goes over it.
      ...(layered.file ? { settings: layered.file } : {}),
      // Enforce isolated posture over any options.sdk override.
      ...(isolated
        ? {
            settingSources: [],
            strictMcpConfig: true,
            tools: ISOLATED_BUILTIN_TOOLS,
            hooks: isolatedHooks,
          }
        : {}),
      // The agent's instructions go after Claude Code's own prompt, over one the options set.
      ...(args.instructions !== undefined ? { systemPrompt: { type: 'preset', preset: 'claude_code', append: args.instructions } } : {}),
      cwd: args.cwd,
      model: args.run.model,
      ...(isEffort(args.run.effort) ? { effort: args.run.effort } : {}),
      permissionMode,
      ...(permissionMode === 'bypassPermissions' || byModel ? { allowDangerouslySkipPermissions: true } : {}),
      ...(allowedTools ? { allowedTools } : {}),
      ...(disallowedTools.length ? { disallowedTools } : {}),
      ...(additionalDirectories.length ? { additionalDirectories } : {}),
      permissionPrompts: profile.permissionPrompts ?? 'host',
      // bypassPermissions never consults canUseTool (the SDK warns when both are set); a profile
      // whose mode follows the model needs it for the turns it does not bypass in.
      ...(permissionMode === 'bypassPermissions' && !byModel ? {} : { canUseTool: session.canUseTool }),
      includePartialMessages: true,
      forwardSubagentText: options.forwardSubagentText ?? false,
      agentProgressSummaries: options.agentProgressSummaries ?? false,
      ...(args.resume ? { resume: args.resume } : { sessionId }),
      ...(Object.keys(mcpServers).length ? { mcpServers } : {}),
      pathToClaudeCodeExecutable: claudePath,
      // The SDK starts a script path (`.js`, `.mjs`) with bun when it runs under bun, as in the
      // executor's single-file build, where no bun is installed: such a `claude` runs under Node.
      ...(isScriptPath(claudePath) && !sdkSpread.executable ? { executable: 'node' as const } : {}),
      env,
      ...(reattachedClient
        ? {
            spawnClaudeCodeProcess: (spawnOpts) => {
              reattachedClient.bindAbortSignal(spawnOpts.signal);
              return reattachedClient;
            },
          }
        : freshHold
          ? {
              spawnClaudeCodeProcess: (spawnOpts) => {
                const client = HoldProcessClient.createForSpawn(
                  freshHold.conn,
                  freshHold.holdId,
                  sessionId,
                  spawnOpts,
                  {
                    onPid: (pid) => session.setWorkerPid(pid),
                    onStderr: pushStderr,
                  },
                );
                session.setHoldClient(client);
                return client;
              },
            }
          : usePidSpawn
            ? {
                spawnClaudeCodeProcess: (spawnOpts) => {
                  const child = spawn(spawnOpts.command, spawnOpts.args, {
                    cwd: spawnOpts.cwd,
                    env: spawnOpts.env,
                    stdio: ['pipe', 'pipe', 'pipe'],
                    signal: spawnOpts.signal,
                    windowsHide: true,
                  });
                  session.setWorkerPid(child.pid);
                  child.once('exit', () => session.setWorkerPid(undefined));
                  child.stderr.setEncoding('utf8');
                  child.stderr.on('data', (chunk: string) => pushStderr(chunk));
                  child.stderr.on('error', () => undefined);
                  return child;
                },
              }
            : {}),
      stderr: (d: string) => pushStderr(d),
    };

    fallbackSources = {
      sdkFallbackModel: sdkOptions.fallbackModel,
      extraArgFallbackModel: sdkOptions.extraArgs?.['fallback-model'],
      settings: sdkOptions.settings,
      settingSources: sdkOptions.settingSources,
      cwd: args.cwd,
      configDir: env.CLAUDE_CONFIG_DIR,
      home: env.HOME,
    };

    try {
      const query = this.config.query ?? (await loadQuery());
      session.attach(query({ prompt, options: sdkOptions }));
      if (reattachState) {
        const barrierMs = options.reattachTimeoutMs ?? 45_000;
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
          await Promise.race([
            session.whenReattachReady(),
            new Promise<never>((_, reject) => {
              timer = setTimeout(() => reject(new Error(`claude-code reattach barrier timed out after ${barrierMs} ms`)), barrierMs);
              timer.unref?.();
            }),
          ]);
        } catch (err) {
          if (adoptOnly) {
            await session.detach().catch(() => undefined);
            throw err;
          }
        } finally {
          clearTimeout(timer);
        }
      }
    } catch (e) {
      reattachState?.conn.destroy();
      freshHold?.conn.destroy();
      if (!reattachState) removeSessionFile(layered.file);
      throw e;
    }
    this.activeSessions.add(session);
    // The overlay lives as long as the session's CLI (it reads its settings at start and again later); gone with it (preserved while detached).
    session.onEnded(() => {
      this.activeSessions.delete(session);
      if (!session.isDetached && activeSettingsFile) removeSessionFile(activeSettingsFile);
    });
    return session;
  }
}

/** Env var carrying the host MCP bearer token to the CLI (referenced as ${…} in the server's headers). */
const MCP_TOKEN_ENV = 'AGENTS_IO_MCP_TOKEN';

async function loadQuery(): Promise<QueryFn> {
  const sdk = await import('@anthropic-ai/claude-agent-sdk');
  return sdk.query as unknown as QueryFn;
}
