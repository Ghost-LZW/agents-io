import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, resolve } from 'node:path';
import { Type, type Static, type TObject, type TSchema } from '@sinclair/typebox';
import { blankSessionKeyField } from './session-key-check.js';
import {
  APPOINTMENT_ID_PATTERN,
  AppointmentMaxRisk,
  AppointmentRequestKind,
  Binding,
  Evidence,
  FeedRouteCategory,
  HarnessCredentialsSchema,
  IdentityEntry,
  IoRuleDraft,
  LISTEN_LIMITS,
  PaneStartupPolicySchema,
  ScheduleDraft,
  Tier,
  WatchAgentEventSource,
  WatchDraft,
  badPaneStartupPolicy,
  errors,
  validateCredentialsConfig,
  type AppointmentMaxRisk as AppointmentMaxRiskType,
  type AppointmentRequestKind as AppointmentRequestKindType,
  type BindingTable,
  type ChannelResolveContext,
  type ChannelValidateContext,
  type HarnessChildSecrets,
  type HarnessCredentials,
  type HarnessModule,
  type HarnessResolveContext,
  type IoRule,
  type ModuleConfig,
  type ModuleManifest,
  type OutboundScopeRoute,
  type PaneStartupPolicy,
  type Principal,
  type RunSpec,
  ModelSourceSection,
  badModelSource,
  LaunchMaterialSection,
  launchMaterialSection,
} from '@agents-io/protocol';
import { DEFAULT_BLOB_MAX_BYTES, DEFAULT_REQUEST_WAIT_POLICY, DEFAULT_WATCH_LIMIT, Router, RouterError, checkIdentities, ownerIdentities, ownerPrincipalsOf, ownersTable, type AgentContactRule, type AgentSpec, type LoopGuardOptions, type WatchAllowlistEntry } from '@agents-io/session';
import { NO_REGISTRIES, type Registries } from './core.js';
import { adminContributions, ownerName } from './admin-contributions.js';
import { CORE_CHANNEL_IDS, tenantChannelModuleMeta, type ChannelRegistry } from './channel-registry.js';
import { BACKEND_ID } from './backends.js';
import { ConfigError } from './config-error.js';
import { loadEnvFile } from './env-file.js';
import { lowerLegacyRules, validateRuleDraft, type LegacyLoweredIoRule } from './io-rules-plan.js';
import type { HarnessRegistry } from './harness-registry.js';
import { setChannelResolveSlotDir, validateAccountFieldNames } from './module-channel.js';
import { resolveModuleFile } from './module-loader.js';
import type { ModuleEntryRef, ModuleRegistry, RegisteredModule, ResolvedModule } from './modules.js';
import { NamedRuns, type NamedRun, type RunDefaultsProvider } from './run-defaults.js';
import { KERNEL_TOOL_NAMES, OPT_IN_TOOL_NAMES } from '@agents-io/host-mcp';

/*
 * aio.config.json: what runs. Secrets never go in it: they come from the
 * environment or a gitignored `.env.live` (KEY=VALUE), and any string in a
 * channel's `config` or a harness instance's `env`, `settings`, `mcpServers`
 * or `config` written as "env:NAME" is replaced by that variable. Settings
 * that reach a child's command line (claude `mcpServers` and inline
 * `settings`, codex `config`) never get the value itself: it goes into the
 * child's environment and the setting names the variable (`${NAME}`,
 * `settings.env`, codex `env_http_headers` / `bearer_token_env_var` /
 * `env_key` / `env_vars`); where that is impossible "env:" is refused. Each
 * harness kind's module does that for its own keys (`HarnessModule.resolve`,
 * through `HarnessChildSecrets`); the kinds are the ones a `HarnessRegistry`
 * holds (`@agents-io/daemon`'s `bundle.ts` registers Claude Code and Codex).
 *
 * Agents (`agents: { <name>: { harness | preset, model?, effort?, profile?, cwd?,
 * mode?, tools?, instructionsFile? } }`) are named run configurations over the
 * instances. A preset names one harness instance + model + effort: an agent may
 * take its defaults from one, and the owner switches a session to another with
 * `/preset <name>`. The presets are named run defaults a module provides
 * (`ModuleManifest.runDefaults`; the bundled `presets` module's section
 * `presets: { <name>: { harness, model?, effort? } }`), which an agent's
 * `preset` is resolved against (`run-defaults.ts`).
 * `bindings` (+ `identities`) is the local binding table
 * (docs/HOSTS.md §2). Without `bindings` the owners-based default table routes
 * to the default agent. Without `agents` there is one agent, `default`, on the
 * default instance (as before).
 *
 * Harnesses are NAMED INSTANCES (`harnesses: { <name>: { use, … } }`): each has
 * its own process environment and config dirs, `RunSpec.harness` is the
 * instance name, and the default policy plans `defaultHarness`. The older
 * single `harness: { use, 'claude-code': {…}, codex: {…} }` block still loads:
 * each section becomes an instance named after its kind. `use: "module"` loads a
 * harness plugin (a HarnessFactory) from an ES module, like a module channel.
 */

const Closed = { additionalProperties: false } as const;

/** A registered harness kind's name (`HarnessModule.kind`, the `use` of its instances). */
export type HarnessKind = string;

const RunDefaults = Type.Object({ model: Type.Optional(Type.String()), effort: Type.Optional(Type.String()) }, Closed);
const Profiles = Type.Record(Type.String(), Type.Record(Type.String(), Type.Unknown()));

const LegacySection = {
  /** RunSpec base; the policy adds `profile`. Env AGENTS_IO_LIVE_<CLAUDE|CODEX>_MODEL overrides `model`. */
  run: Type.Optional(RunDefaults),
  /** Profile name (`bypass`, `restricted`, …) → harness-native settings (ClaudeProfile / CodexProfile). */
  profiles: Type.Optional(Profiles),
  /** Passed through as HarnessOpenArgs.options (ClaudeCodeOptions / CodexOpenOptions). */
  options: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
  /** Feature `session.context.limit` (SI-8): operator-declared context window size in tokens for sessions on this harness instance. */
  contextWindow: Type.Optional(Type.Integer({ minimum: 1 })),
  /** Optional per-instance credential proxy & named-secret rules (`CP-1`; off by default). */
  credentials: Type.Optional(HarnessCredentialsSchema),
};

const InstanceCommon = {
  /**
   * Environment for the harness process, over the gateway's own. Values may be
   * "env:NAME" (from the environment / .env.live); `null` removes a variable.
   */
  env: Type.Optional(Type.Record(Type.String(), Type.Union([Type.String(), Type.Null()]))),
  /** Working directory for this instance's sessions (default: top-level `cwd`). */
  cwd: Type.Optional(Type.String()),
  /** RunSpec defaults; the policy adds `profile`. */
  run: Type.Optional(RunDefaults),
  /** Profile name (`bypass`, `restricted`, …) → harness-native settings (ClaudeProfile / CodexProfile). */
  profiles: Type.Optional(Profiles),
  /** Passed through as HarnessOpenArgs.options (ClaudeCodeOptions / CodexOpenOptions). */
  options: Type.Optional(Type.Record(Type.String(), Type.Unknown())),
  /** Feature `session.context.limit` (SI-8): operator-declared context window size in tokens for sessions on this harness instance. */
  contextWindow: Type.Optional(Type.Integer({ minimum: 1 })),
  /** Optional per-instance credential proxy & named-secret rules (`CP-1`; off by default). */
  credentials: Type.Optional(HarnessCredentialsSchema),
};

/**
 * In-process harness plugin: an ES module exporting a HarnessFactory (`@agents-io/protocol`), or a
 * HarnessModule. `module` resolves like a channel module's (relative to the config file, absolute,
 * a package directory, or a bare specifier); `config` is env-substituted and handed to the factory.
 */
const ModuleInstance = Type.Object(
  {
    use: Type.Literal('module'),
    ...InstanceCommon,
    module: Type.String(),
    /** Export holding the factory or descriptor (default `createHarness`, else `default`). */
    export: Type.Optional(Type.String()),
    config: Type.Optional(Type.Unknown()),
  },
  Closed,
);

const instanceSchemas = new WeakMap<HarnessModule, TObject>();

/** A registered kind's instance entry: `use`, the keys every instance has, then the kind's own (closed). */
function instanceSchema(m: HarnessModule): TObject {
  let s = instanceSchemas.get(m);
  if (!s) instanceSchemas.set(m, (s = Type.Object({ use: Type.Literal(m.kind), ...InstanceCommon, ...m.schema.properties }, Closed)));
  return s;
}

/** Named instances (`harnesses`): each entry's `use` is a registered kind or `module`; the rest is checked against that. */
function harnessesSchema(registry: HarnessRegistry) {
  return Type.Optional(Type.Record(Type.String(), Type.Object({ use: registry.kinds.length ? Type.Union([kindSchema(registry), Type.Literal('module')]) : Type.Literal('module') })));
}

/** The older single `harness` block: `use`, then each kind's section (`HarnessModule.legacy`), named after it. */
function legacyBlockSchema(registry: HarnessRegistry) {
  const sections = registry.modules.flatMap((m) => (m.legacy ? [[m.kind, Type.Optional(Type.Object({ ...LegacySection, ...m.legacy.schema.properties }, Closed))] as const] : []));
  return Type.Optional(Type.Object({ use: Type.Optional(kindSchema(registry)), ...Object.fromEntries(sections) }, Closed));
}

/** One of the registered kinds (`Type.Never` for none). */
function kindSchema(registry: HarnessRegistry): TSchema {
  return Type.Union(registry.kinds.map((k) => Type.Literal(k)));
}

const INSTANCE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

const ChannelCommon = {
  account: Type.Optional(Type.String()),
  /** Rendering tier for this channel (default: the adapter's `caps.defaultTier`). */
  tier: Type.Optional(Tier),
  /**
   * Hold each turn's first message this long (ms) on streaming tiers. Lark defaults to 5000
   * and waits through answer deltas, then opens with the first answer text; an approval still opens immediately. Other channels
   * default to 0 and answer text opens early.
   */
  openDelayMs: Type.Optional(Type.Integer({ minimum: 0, maximum: 60_000 })),
  /**
   * With `openDelayMs`: the first message opens at the turn's first tool call, or once the delay
   * passed with something to show (a tool, thinking, answer text), instead of with the first
   * answer text. Default: what the adapter declares (`ChannelCaps.pacing.openOnProcess`: on for
   * Lark bots, whose card lists the steps), off elsewhere. A module channel that edits its message
   * (open-lark's personal account on the `card` tier) sets it to show one progress line early and
   * edit it into the answer.
   */
  openOnProcess: Type.Optional(Type.Boolean()),
  /** Lark native process preview delay (ms), before the reply card. Default 2000. */
  previewDelayMs: Type.Optional(Type.Integer({ minimum: 0, maximum: 60_000 })),
  /**
   * Acknowledge inbound messages (Lark: a reaction on them): working while handled; taken away
   * once a reply came, or `done` when the reply took longer than `doneAfterMs` (default 60000);
   * `failed` when it did not complete. `true` for the defaults.
   */
  ack: Type.Optional(Type.Union([Type.Boolean(), Type.Object({ doneAfterMs: Type.Optional(Type.Integer({ minimum: 0 })) }, Closed)])),
  /**
   * Sender evidence this channel may give (channel-stamping): the cap is this ∩ the
   * adapter's `caps.evidence`, and stronger claims become `none`. Default: what the
   * type was registered with (`ChannelRegistry.defaultEvidence`; `bundle.ts`: lark-bot
   * and mail `caps.evidence`); bridge and module channels, and any type registered
   * without, only `device_only` (never `platform_signed` / `dkim_pass` unless granted here).
   */
  evidence: Type.Optional(Type.Array(Evidence)),
};

export type ChannelCommonFields = Static<TObject<typeof ChannelCommon>>;

/** The keys of a channel entry the host owns (`type` and `ChannelCommon`): what a type's `resolve` returns for them does not count. */
const HOST_CHANNEL_KEYS: ReadonlySet<string> = new Set(['type', ...Object.keys(ChannelCommon)]);

/*
 * The channel ids no bridge or module channel may use are a registry's (`ChannelRegistry.reservedIds`:
 * the ids its types declare, `ChannelModule.ids`, then the daemon's own, `CORE_CHANNEL_IDS`: local
 * ends and agent addresses, `agent:<agent>:<sessionKey>` routes, the `agent` identity namespace the
 * daemon stamps, ID-7); `RESERVED_CHANNEL_IDS` is `@agents-io/daemon`'s, over the built-in types.
 */
/** Evidence a channel of a type registered `ungranted` (bridge, module) may give without an `evidence` grant. */
export const UNGRANTED_EVIDENCE: readonly Evidence[] = ['device_only', 'none'];

const channelEntrySchemas = new WeakMap<ChannelRegistry, TSchema>();

/** A `channels[]` entry: for each registered type (in order), `type`, the keys every entry has, then the type's own (`ChannelModule.entry`), closed. */
function channelEntrySchema(registry: ChannelRegistry): TSchema {
  let s = channelEntrySchemas.get(registry);
  if (!s) {
    const members = registry.modules.map((m) => {
      const taken = Object.keys(m.entry).find((k) => k === 'type' || Object.hasOwn(ChannelCommon, k));
      if (taken !== undefined) throw new Error(`channel type ${JSON.stringify(m.type)}: every channel entry has ${JSON.stringify(taken)}; its module cannot declare it`);
      return Type.Object({ type: Type.Literal(m.type), ...ChannelCommon, ...m.entry }, Closed);
    });
    channelEntrySchemas.set(registry, (s = Type.Union(members)));
  }
  return s;
}

/** A `channels[]` entry as written: `type` (a registered one), the keys every entry has and the type's own (`@agents-io/daemon`'s `ChannelEntry` is typed for the built-in types). */
export type ChannelEntry = ChannelCommonFields & { type: string; [key: string]: unknown };
const ChannelEntry = channelEntrySchema(NO_REGISTRIES.channelRegistry) as TSchema & { static: ChannelEntry };

/** The `console` section's own keys before the modules' ones: the console server's. */
const ConsoleServerKeys = {
  enabled: Type.Optional(Type.Boolean()),
  host: Type.Optional(Type.String()),
  /** 0: any free port (the URL is written next to the socket, `<socket>.console`). */
  port: Type.Optional(Type.Integer({ minimum: 0, maximum: 65535 })),
  allowRemote: Type.Optional(Type.Boolean()),
  /**
   * Extra names the `Host` header may carry (anti DNS rebinding), e.g. the LAN name or
   * address remote browsers use. Loopback names and a concrete `host` are always accepted.
   * Required with a wildcard `host` (0.0.0.0, ::) and `allowRemote`.
   */
  allowedHosts: Type.Optional(Type.Array(Type.String())),
  /** Origins of separately hosted UIs allowed to call the API (CORS); none by default. */
  origins: Type.Optional(Type.Array(Type.String())),
  /** Where the UI is; login links point there (default: the console URL itself). */
  uiUrl: Type.Optional(Type.String()),
  /** Lifetime of console sessions from a login link (default 12 h). */
  sessionTtlMs: Type.Optional(Type.Number({ minimum: 1000 })),
  /**
   * WebSocket heartbeat of `/ws`: a ping every `intervalMs` (default 30 s; 0 turns it off);
   * a connection that has not answered (pong, or any message) within `timeoutMs` after a
   * ping (default 10 s) is closed, which frees the host role it held.
   */
  heartbeat: Type.Optional(Type.Object({ intervalMs: Type.Optional(Type.Integer({ minimum: 0 })), timeoutMs: Type.Optional(Type.Integer({ minimum: 100 })) }, Closed)),
};

/** The `console` section's own keys after the modules' ones. */
const ConsoleApplyKeys = {
  /**
   * Apply `channels` changes written through the console (`PUT /api/config`, or a module's
   * route that adds a channel, such as a provisioned bot) to the running daemon: start new or
   * changed entries, stop removed or changed ones, keep the rest. Default false (changes take
   * effect at the next start).
   */
  liveChannels: Type.Optional(Type.Boolean()),
};

type ConsoleSection = TObject<typeof ConsoleServerKeys & typeof ConsoleApplyKeys>;
const consoleSections = new WeakMap<HarnessRegistry, WeakMap<ChannelRegistry, ConsoleSection>>();

/**
 * The `console` section over a registry's harness kinds and a registry's channel types: the
 * console's own keys and, between the server's and `liveChannels`, the settings they contribute
 * (`AdminContribution.console`, each optional, in the order `adminContributions` lists them: the
 * channel types', then the harness kinds'; lark-bot's `larkBotCommand` is where it always was).
 * Closed, so a setting no registered type or kind declares is a config error.
 */
function consoleSchema(harnesses: HarnessRegistry, channels: ChannelRegistry): ConsoleSection {
  let byChannels = consoleSections.get(harnesses);
  if (!byChannels) consoleSections.set(harnesses, (byChannels = new WeakMap()));
  let s = byChannels.get(channels);
  if (!s) {
    const contributed: Record<string, TSchema> = {};
    for (const c of adminContributions(harnesses, channels)) {
      for (const [k, schema] of Object.entries(c.admin.console ?? {})) {
        if (Object.hasOwn(ConsoleServerKeys, k) || Object.hasOwn(ConsoleApplyKeys, k)) throw new Error(`${ownerName(c)}: admin setting console.${k} is the console's own`);
        contributed[k] = Type.Optional(schema);
      }
    }
    // The static type has the console's own keys only: `resolveConsole` reads the others by name.
    s = Type.Object({ ...ConsoleServerKeys, ...contributed, ...ConsoleApplyKeys }, Closed) as unknown as ConsoleSection;
    byChannels.set(channels, s);
  }
  return s;
}

const MIN_REQUEST_EXPIRE_MS = 1_000;
const MAX_REQUEST_EXPIRE_MS = 7 * 86_400_000;
const MIN_REQUEST_DEFAULT_MS = 1_000;
const MIN_APPOINTMENT_TIMEOUT_MS = 5_000;
const MAX_APPOINTMENT_TIMEOUT_MS = 900_000;
const DEFAULT_APPOINTMENT_TIMEOUT_MS = 120_000;
const MIN_DELEGATION_DEPTH = 1;
const MAX_DELEGATION_DEPTH = 6;
const APPOINTMENT_ID_RE = new RegExp(APPOINTMENT_ID_PATTERN);

const RequestWaitPolicySection = Type.Object(
  {
    remindAfterMs: Type.Optional(Type.Array(Type.Integer({ minimum: 1 }))),
    expireAfterMs: Type.Optional(Type.Integer({ minimum: MIN_REQUEST_EXPIRE_MS, maximum: MAX_REQUEST_EXPIRE_MS })),
    questionDefaultAfterMs: Type.Optional(Type.Integer({ minimum: MIN_REQUEST_DEFAULT_MS })),
  },
  Closed,
);

const AppointmentEntrySection = Type.Object(
  {
    id: Type.String({ minLength: 1, maxLength: 64, pattern: APPOINTMENT_ID_PATTERN }),
    appointedBy: Type.Optional(Type.String({ minLength: 1 })),
    delegate: Type.Object({ sessionKey: Type.String({ minLength: 1 }) }, Closed),
    scope: Type.Object(
      {
        sessions: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 1 })),
        agents: Type.Optional(Type.Array(Type.String({ minLength: 1 }), { minItems: 1 })),
        kinds: Type.Array(AppointmentRequestKind, { minItems: 1 }),
        maxRisk: Type.Optional(AppointmentMaxRisk),
      },
      Closed,
    ),
    timeoutMs: Type.Optional(Type.Integer({ minimum: MIN_APPOINTMENT_TIMEOUT_MS, maximum: MAX_APPOINTMENT_TIMEOUT_MS })),
    enabled: Type.Optional(Type.Boolean()),
  },
  Closed,
);

const AgentEntry = Type.Object(
  {
    /** Harness instance (a name from `harnesses`). Give this or `preset`. */
    harness: Type.Optional(Type.String()),
    /**
     * Preset (a name the module providing named run defaults gives: the bundled one's `presets`)
     * giving the harness, model and effort; the agent's own `model` / `effort` win. Give this or `harness`.
     */
    preset: Type.Optional(Type.String()),
    /** Over the instance's (or preset's) model. */
    model: Type.Optional(Type.String()),
    effort: Type.Optional(Type.String()),
    /**
     * Permission profile of every turn. Interactive default: the policy's (`bypass` when only owners
     * triggered the turn, else `restricted`); task default `restricted`.
     */
    profile: Type.Optional(Type.String()),
    /** Working directory (over the instance's and the top-level `cwd`); a run may name its own. */
    cwd: Type.Optional(Type.String()),
    /** `task`: only `run.start` / `aio run` runs it; no binding may target it. Default `interactive`. */
    mode: Type.Optional(Type.Union([Type.Literal('interactive'), Type.Literal('task')])),
    /**
     * Mount the host MCP output tools for this agent (default: top-level `outputTools`,
     * itself off by default: principle 2, decision 13). This is the per-agent switch:
     * `true` mounts every tool, a list of tool names only those (`[]` is `false`). Unset, the
     * agent also gets the default-on tools of the modules that are on (`ModuleToolDef.defaultOn`:
     * the agent mailbox's), alone when `outputTools` is false; `false` turns them off too.
     */
    tools: Type.Optional(Type.Union([Type.Boolean(), Type.Array(Type.String())])),
    /** Extra system instructions read from this file (Claude: appended to the preset prompt; Codex: developer instructions). */
    instructionsFile: Type.Optional(Type.String()),
    /**
     * Bounds within which a host may launch this agent's sessions with their own cwd and
     * env (decision 7: callout answers' `launch`, `session.prepare`), and what a caller that
     * is not the owner may choose at `session.create` (`machines`, `models`). Without it every
     * launch is refused. Interactive agents only.
     */
    sessionParams: Type.Optional(
      Type.Object(
        {
          /** `launch.cwd` must be under one of these (after realpath). Relative paths are relative to the config file. */
          cwdRoots: Type.Array(Type.String()),
          /** The only variables `launch.env` may set (never `AGENTS_IO_*`). */
          envKeys: Type.Array(Type.String()),
          /**
           * Variables whose values are paths, checked like `cwd` against their own roots.
           * Required for `CLAUDE_CONFIG_DIR` and `CODEX_HOME` when they are in `envKeys`;
           * any other path-valued key left out here (`HOME`, `XDG_CONFIG_HOME`, `GIT_DIR`, …)
           * lets the host name any path for it.
           */
          envPathRoots: Type.Optional(Type.Record(Type.String(), Type.Array(Type.String()))),
          /**
           * The machines a caller that is not the owner may create this agent's sessions on
           * (`session.create`'s `machine`, docs/HOSTS.md §4.20): names, or `"*"` for every approved
           * one. Absent: this machine (`local`) only. The directory there is checked by that
           * machine's executor (its `cwdRoots`, by default `/`: the owner's reach there), not by
           * `cwdRoots` here.
           */
          machines: Type.Optional(Type.Union([Type.Literal('*'), Type.Array(Type.String({ minLength: 1 }))])),
          /**
           * The model names a caller that is not the owner may choose at `session.create`, matched as
           * given (`preset:deep`, `fast`, `instance:claude`, `id:<model id>`), or `"*"` for every name
           * the model source lists (every `instance:<x>` on a granted machine, with its options, env
           * and credentials; never a free `id:`). With it such a caller may also choose `effort`, and
           * a `harness` that is the one it runs anyway or a listed `instance:<harness>`. Absent: none
           * of them (`launch_not_allowed`). The same names and `effort` bound what it may set later
           * (`session.config.set`, feature `session.config`); going back to the agent's own needs none.
           */
          models: Type.Optional(Type.Union([Type.Literal('*'), Type.Array(Type.String({ minLength: 1 }))])),
          /**
           * Whether a caller that is not the owner (a host connection, a display's plugin through
           * `KernelContext.sessions.create`) may have this agent's new session run its harness's own
           * terminal UI in a new herdr tab (`session.create`'s `pane`, docs/HOSTS.md §4.21). Absent or
           * false: its `pane: true` runs headless (`paneSkipped`, reason `not_allowed`) and
           * `pane: "required"` is refused `launch_not_allowed`.
           */
          panes: Type.Optional(Type.Boolean()),
        },
        Closed,
      ),
    ),
    /** Optional per-agent request waiting policy override (`RQ-7`). */
    requests: Type.Optional(RequestWaitPolicySection),
    /** Optional per-agent pane startup prompt policy layered over the machine's `pane.startupPolicy`. */
    startupPolicy: Type.Optional(PaneStartupPolicySchema),
    /** Default herdr session for this agent's new pane placements. */
    paneServer: Type.Optional(Type.String({ minLength: 1, maxLength: 128, pattern: '^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$' })),
  },
  Closed,
);

/**
 * A `modules` entry: a feature module of someone else's, from an ES module outside this repo.
 * `module` resolves like a module channel's (relative to the config file, absolute, a package
 * directory, or a bare specifier); `export` names the `ModuleManifest` (default `manifest`, else
 * `default`; a named one never falls back); `config` is the module's settings, what a built-in
 * module's section holds (`enabled` and the keys of its `config.schema`, closed; absent: `{}`).
 */
const ModuleFileEntry = Type.Object(
  {
    use: Type.Literal('module'),
    module: Type.String(),
    export: Type.Optional(Type.String()),
    config: Type.Optional(Type.Unknown()),
  },
  Closed,
);

/** A `modules` entry as written. */
export type ModuleFileEntry = Static<typeof ModuleFileEntry>;

/**
 * The config file's own keys (the kernel's), with no harness kind or channel type registered:
 * `configFileSchema` puts a registry's in their places and adds its modules' sections.
 */
/** A tenant's name: lower-case letters, digits and `-`, at most 32; `default` is the host's own. */
export const TENANT_NAME = /^[a-z0-9][a-z0-9-]{0,31}$/;

const KernelFile = Type.Object(
  {
    /** State directory (default ~/.agents-io/aio). Relative paths are relative to the config file. */
    dataDir: Type.Optional(Type.String()),
    /** SQLite session log (default <dataDir>/log.sqlite; ":memory:" for none). */
    logPath: Type.Optional(Type.String()),
    /** Local client socket (default <dataDir>/run/aio.sock). A missing directory is created 0700; an existing one must already be ours and 0700. */
    socketPath: Type.Optional(Type.String()),
    /**
     * Content-addressed store for inbound media (`sha256:<hex>` refs): Lark images/files and
     * mail attachments are kept here and handed to the harnesses. Default dir <dataDir>/blobs,
     * maxBytes 20 MiB per blob. What stays (`blob-retention.ts`): a blob nothing holds (no session
     * that is not archived references it, no queued, deferred or in-flight item carries it, no
     * backend's grant to it is current) goes after `keepDays` unused (default 14), and the least
     * recently used of those go while the store holds more than `keepBytes` (default 2 GiB); an
     * archived session takes its inputs' media with it.
     */
    blobs: Type.Optional(
      Type.Object(
        {
          dir: Type.Optional(Type.String()),
          maxBytes: Type.Optional(Type.Number({ minimum: 1 })),
          keepDays: Type.Optional(Type.Number({ exclusiveMinimum: 0 })),
          keepBytes: Type.Optional(Type.Number({ minimum: 0 })),
        },
        Closed,
      ),
    ),
    /**
     * What the host archives by itself (`session-retention.ts`, INVARIANTS SR-1): a session whose
     * harness is gone and that never completed a turn (its only turns failed), `deadAfterMinutes`
     * after its last event (default 10; its upstream is told once); any session whose harness is gone
     * with nothing queued, asked or waited on, `endedAfterDays` after its last event (default 3; a
     * quiet record only). 0 turns that rule off; `enabled: false` both. Never a session with a role,
     * the owner's, the local default or a backend's session, one a binding names, one a channel conversation feeds,
     * or one `keep` lists. `manualOwnerSessions` keeps direct owner conversations open across sweeps,
     * self-retirement (including parking) and role transfers. Explicit owner actions still work.
     */
    sessionRetention: Type.Optional(
      Type.Object(
        {
          enabled: Type.Optional(Type.Boolean()),
          deadAfterMinutes: Type.Optional(Type.Number({ minimum: 0 })),
          endedAfterDays: Type.Optional(Type.Number({ minimum: 0 })),
          manualOwnerSessions: Type.Optional(Type.Boolean()),
          keep: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
        },
        Closed,
      ),
    ),
    /** Working directory for harness sessions (default: the current directory). */
    cwd: Type.Optional(Type.String()),
    /** Named harness instances; `RunSpec.harness` is the name. Each entry is checked against its `use` (a registered kind, or `module`). */
    harnesses: harnessesSchema(NO_REGISTRIES.harnessRegistry),
    /**
     * This machine's model resolver (docs/design/session-placement §2.3, feature `models`; INVARIANTS
     * PL-2, PL-8): a command the owner configures that lists model names (`list`, argv, no shell) and
     * turns one into the settings of a harness this daemon runs in its own process (`resolve`, one
     * element `{name}`), as an executor's `models` section does for its machine. `timeoutMs` (100 to
     * 9000, default 5000) is one resolution's budget. Its names are listed with `source: "catalog"`
     * and taken by `session.create`, `session.config.set` and `/model` for sessions on this machine.
     * Not in a tenant's config (unless in `tenants.local`): a tenant's kernel runs no host command.
     * Absent: agents-io's own config is the whole model source, as before.
     */
    models: Type.Optional(ModelSourceSection),
    /**
     * Feature `session.context.limit` (SI-8): operator-declared context window sizes (positive
     * integer tokens) keyed by exact `modelId` or `<harnessKind>:<modelId>`. Used only when neither
     * the harness nor the model/resolver reports a window (`limitSource: "config"`).
     */
    contextWindows: Type.Optional(Type.Record(Type.String({ minLength: 1, maxLength: 256 }), Type.Integer({ minimum: 1 }))),
    /**
     * This machine's launch material (docs/design/launch-material; INVARIANTS PL-12) for the Claude
     * Code and Codex sessions this daemon runs in its own process, as an executor's `launchMaterial`
     * section is for its machine (`executors.local` gets a copy, for this machine's panes): a command
     * (`command`, argv, its first element an absolute path; no shell) or a file (`file`, absolute or
     * `~/…`: plain text, or a `.json` answer) asked at each launch for instructions that go after the
     * session's own. `timeoutMs` 100 to 5000 (default 2000); `onFail` `skip` (default) or `refuse`.
     * Not in a tenant's config (unless in `tenants.local`). Absent: every open as before.
     */
    launchMaterial: Type.Optional(LaunchMaterialSection),
    /** Instance the default policy plans (default: the only one, else the first). */
    defaultHarness: Type.Optional(Type.String()),
    /** Older single-harness form; each section becomes an instance named after its kind. */
    harness: legacyBlockSchema(NO_REGISTRIES.harnessRegistry),
    // (The presets module's section `presets` comes here: `ModuleFields.sectionAfter`.)
    /** Named run configurations (agents); see AgentEntry. */
    agents: Type.Optional(Type.Record(Type.String(), AgentEntry)),
    /** Agent of the owners default table and of rules that name none (default: the first interactive agent). */
    defaultAgent: Type.Optional(Type.String()),
    /** The local binding table (docs/HOSTS.md §2). Without it the owners-based default table applies. */
    bindings: Type.Optional(Type.Array(Binding)),
    /** Identity map entries (channel identity → principal + labels), next to the ones `policy.owners` makes. */
    identities: Type.Optional(Type.Array(IdentityEntry)),
    channels: Type.Optional(Type.Array(ChannelEntry)),
    /**
     * Feature modules of someone else's to load (`ModuleManifest`, `@agents-io/protocol`), each
     * imported when the daemon starts, before the config is resolved (`loadConfigModules`; `aio
     * serve` does): `module` resolves like a module channel's, `export` names the manifest (default
     * `manifest`, else `default`), `config` is its settings (its section, closed).
     */
    modules: Type.Optional(Type.Array(ModuleFileEntry)),
    /**
     * Default of every agent's `tools`: mount the host MCP output tools (send_file,
     * ask_choice, mention, reply_to, send_message, watch_*, session_*, live_*…).
     * Default false since decision 13 (it was true): turn tools on per agent with
     * `agents.<name>.tools: true`, or set this to true for every agent. False still offers an
     * agent whose `tools` is unset the modules' default-on tools (`ModuleToolDef.defaultOn`).
     */
    outputTools: Type.Optional(Type.Boolean()),
    /**
     * Topics (decision 6). `parkedIdleMs`: a parked topic's lane (and harness session) closes
     * once it has been parked and idle this long (default 30 min; 0 = never); switching back
     * reopens it, resuming the harness session by its native id.
     */
    topics: Type.Optional(Type.Object({ parkedIdleMs: Type.Optional(Type.Number({ minimum: 0 })) }, Closed)),
    /**
     * Waits (docs/design/waited-on §11.2; every key optional). `person.route`: where a person
     * waiter with no route of its own is told besides their feed: `owner` (default; an owner in
     * their DM with the deployment, anyone else the feed only) or `none` (the feed only).
     * `rate.perChild`: channel notices per (waiter, child) in a window before they fold into one
     * digest line with a Stop notices button (default 10 per 15 min).
     */
    waits: Type.Optional(
      Type.Object(
        {
          person: Type.Optional(Type.Object({ route: Type.Optional(Type.Union([Type.Literal('owner'), Type.Literal('none')])) }, Closed)),
          rate: Type.Optional(
            Type.Object(
              { perChild: Type.Optional(Type.Object({ count: Type.Integer({ minimum: 1 }), windowMs: Type.Integer({ minimum: 1000 }) }, Closed)) },
              Closed,
            ),
          ),
          /** Optional cap on active waits per waiter (absent = unlimited). */
          maxChildren: Type.Optional(Type.Integer({ minimum: 1 })),
          /**
           * Feature `feed.turns`: optional opt-in minimum live turn duration (ms) for an automatic
           * wait-free owner feed notice (`code: "turn.completed"`) on completed turns when no active
           * wait covers the session. Default `0` (completed turns are silent unless watched/waited);
           * failed live turns always write `code: "turn.failed"` immediately.
           */
          turnNoticeAfterMs: Type.Optional(Type.Integer({ minimum: 0 })),
        },
        Closed,
      ),
    ),
    /**
     * Unified IO rules (feature `io.rules`): declarative event routing, timed escalation, and session delivery.
     */
    rules: Type.Optional(Type.Array(IoRuleDraft)),
    /**
     * Feed channel delivery routing rules (feature `feed.deliveries`, INVARIANTS FD-1).
     */
    feed: Type.Optional(
      Type.Object(
        {
          routes: Type.Optional(
            Type.Array(
              Type.Object(
                {
                  id: Type.Optional(Type.String({ pattern: '^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$' })),
                  when: Type.Optional(Type.Array(FeedRouteCategory, { minItems: 1 })),
                  agents: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
                  to: Type.Object(
                    {
                      channel: Type.String({ minLength: 1 }),
                      account: Type.Optional(Type.String({ minLength: 1 })),
                      conversationId: Type.Optional(Type.String({ minLength: 1 })),
                      threadId: Type.Optional(Type.String({ minLength: 1 })),
                    },
                    Closed,
                  ),
                  label: Type.Optional(Type.String({ minLength: 1, maxLength: 64 })),
                  push: Type.Optional(Type.Union([Type.Literal('immediate'), Type.Literal('on_reminder')])),
                  enabled: Type.Optional(Type.Boolean()),
                },
                Closed,
              ),
            ),
          ),
        },
        Closed,
      ),
    ),
    /**
     * Timeouts of the host's `resolve` / `review` / `outbound` / `external` / `front` callouts (a host opts in with
     * `host.hello { callouts: [...] }`; `route` callouts use the rule's own timeout).
     * Defaults 3000 / 15000 / 2000 / 2000 / 1500 ms.
     */
    hostCallouts: Type.Optional(
      Type.Object(
        {
          resolve: Type.Optional(Type.Object({ timeoutMs: Type.Optional(Type.Number({ minimum: 1 })) }, Closed)),
          review: Type.Optional(Type.Object({ timeoutMs: Type.Optional(Type.Number({ minimum: 1 })) }, Closed)),
          outbound: Type.Optional(Type.Object({ timeoutMs: Type.Optional(Type.Number({ minimum: 1 })) }, Closed)),
          external: Type.Optional(Type.Object({ timeoutMs: Type.Optional(Type.Number({ minimum: 1 })) }, Closed)),
          front: Type.Optional(Type.Object({ timeoutMs: Type.Optional(Type.Number({ minimum: 1 })) }, Closed)),
        },
        Closed,
      ),
    ),
    policy: Type.Optional(
      Type.Object(
        {
          /** `${channel}:${channelUserId}`, e.g. `lark-bot:<union_id>`. Env AGENTS_IO_OWNERS (comma separated) adds more. */
          owners: Type.Optional(Type.Array(Type.String())),
          selfAccounts: Type.Optional(Type.Array(Type.String())),
          agentAccounts: Type.Optional(Type.Array(Type.String())),
          /** Put every owner DM (any channel) into this one session. */
          ownerSessionKey: Type.Optional(Type.String()),
          /** Global fallback session key for `session: "front"` rules that set no `fallbackSession` (default: target agent's `main`). */
          defaultFrontSession: Type.Optional(Type.String({ minLength: 1 })),
          /** Default reply mode for bindings that omit `reply` (default `"auto"`). `"manual"` makes every answer explicit. */
          defaultReply: Type.Optional(Type.Union([Type.Literal('auto'), Type.Literal('manual')])),
          /**
           * Messages from people the deployment does not know, addressed to it (a DM, an @ in a group;
           * not mail): `drop` (default) leaves them as routed; `ask` asks the owner, in the chat of
           * `ownerSessionKey`, whether to let the agent answer (decision 15). The stranger approval
           * module's setting (an alias of its section `strangers`: `ask` turns it on, `drop` off).
           */
          strangers: Type.Optional(Type.Union([Type.Literal('drop'), Type.Literal('ask')])),
          routes: Type.Optional(Type.Array(Type.String())),
          /**
           * Let a request be answered on someone's behalf (default false, decision 13): a host
           * connection's `resolve { onBehalfOf }` is refused with `on_behalf_not_allowed` until
           * this is true. The one switch for answering in another's name; agent-on-behalf
           * approval (decision 12) will sit behind it too.
           */
          answerOnBehalf: Type.Optional(Type.Boolean()),
          /** Schedules an agent may keep for its session (schedule_add), default 20. */
          scheduleLimit: Type.Optional(Type.Integer({ minimum: 0 })),
          /** Optional maximum active watches per target session (absent = unlimited). */
          watchLimit: Type.Optional(Type.Integer({ minimum: 0 })),
          /** The shortest period of an agent's schedule, in minutes, default 5. */
          scheduleMinMinutes: Type.Optional(Type.Number({ minimum: 1 })),
          /** Maximum simultaneous active (armed + paused) follow-up timers per target session, default 16. */
          timerLimit: Type.Optional(Type.Integer({ minimum: 0 })),
          /** Minimum delay in seconds for agent-set follow-up timers and one-shot `{ at }` schedules, default 60. */
          timerMinSeconds: Type.Optional(Type.Number({ minimum: 0 })),
          /** Maximum consecutive self-wakes (self-set timers or agent self-turn schedules) without human or external-channel input, default 5. */
          maxConsecutiveSelfWakes: Type.Optional(Type.Integer({ minimum: 1 })),
          /**
           * The limits on agent tell/ask (`aio tell`, `aio ask`; RF-16), each defaulting to today's
           * value: per sender 6 a minute (`perMinute`) and 60 an hour (`perHour`); 10 to one
           * session (`pairCount`) per 15 min (`pairWindowMs`); 8 hops (`maxHops`); a 240-character
           * line (`lineMaxChars`) and up to 4096 inline characters (`bodyMaxChars`). A longer
           * body stays on the receipt for `aio items --original`. `aio whoami --json` lists these limits.
           */
          reach: Type.Optional(
            Type.Object(
              {
                perMinute: Type.Optional(Type.Integer({ minimum: 1 })),
                perHour: Type.Optional(Type.Integer({ minimum: 1 })),
                pairCount: Type.Optional(Type.Integer({ minimum: 1 })),
                pairWindowMs: Type.Optional(Type.Integer({ minimum: 1000 })),
                maxHops: Type.Optional(Type.Integer({ minimum: 1 })),
                lineMaxChars: Type.Optional(Type.Integer({ minimum: 1, maximum: LISTEN_LIMITS.lineMaxChars })),
                bodyMaxChars: Type.Optional(Type.Integer({ minimum: 1, maximum: LISTEN_LIMITS.bodyMaxChars })),
                /** Allow agent reach (tell/ask/listen/timers/waits/session.read and cross-deployment relay) on shared/group sessions in single-owner deployments (default false). */
                allowShared: Type.Optional(Type.Boolean()),
              },
              Closed,
            ),
          ),
          /**
           * Sources an agent may watch without asking (defaultPolicy `watchAllowlist`):
           * each entry matches when every field it sets equals the watch source's.
           */
          watchAllowlist: Type.Optional(
            Type.Array(
              Type.Object(
                {
                  channel: Type.Optional(Type.String()),
                  account: Type.Optional(Type.String()),
                  conversation: Type.Optional(Type.String()),
                  conversationKind: Type.Optional(WatchDraft.properties.source.properties.conversationKind),
                  provider: Type.Optional(Type.String()),
                  webhook: Type.Optional(Type.String()),
                  schedule: Type.Optional(Type.String()),
                  agentEvent: Type.Optional(WatchAgentEventSource),
                },
                Closed,
              ),
            ),
          ),
          /**
           * Loop guard (docs/design/agent-messaging §4.4): an agent input with a hop above
           * `maxHops` (default 8), or one more from a peer that started `pair.maxTurns`
           * (default 10) turns in a session within `pair.windowMs` (default 15 min) since a
           * person last wrote there, is recorded as context instead of starting a turn.
           */
          loopGuard: Type.Optional(
            Type.Object(
              {
                maxHops: Type.Optional(Type.Integer({ minimum: 1 })),
                pair: Type.Optional(Type.Object({ maxTurns: Type.Optional(Type.Integer({ minimum: 1 })), windowMs: Type.Optional(Type.Integer({ minimum: 1 })) }, Closed)),
                mode: Type.Optional(Type.Union([Type.Literal('enforce'), Type.Literal('observe')])),
              },
              Closed,
            ),
          ),
          /**
           * Which agent may contact which (`Policy.contact`; `from` / `to` an agent name or `*`,
           * `ops` default all). Not set: every contact is denied (agent-messaging §4.6).
           */
          agentContacts: Type.Optional(
            Type.Array(
              Type.Object(
                {
                  from: Type.String(),
                  to: Type.String(),
                  ops: Type.Optional(Type.Array(Type.Union(['list', 'send', 'run', 'observe', 'control'].map((x) => Type.Literal(x))))),
                },
                Closed,
              ),
            ),
          ),
          /** Request waiting lifecycle policy (`RQ-7`): reminders, parking timeout, declared question default delay. */
          requests: Type.Optional(RequestWaitPolicySection),
          /** Static owner-configured appointed-agent delegations (`RQ-8`, feature `requests.appointed`). */
          appointments: Type.Optional(Type.Array(AppointmentEntrySection)),
          /** Maximum delegation chain depth across appointed-agent reviews (default 3, bounds [1, 6]). */
          maxDelegationDepth: Type.Optional(Type.Integer({ minimum: MIN_DELEGATION_DEPTH, maximum: MAX_DELEGATION_DEPTH })),
          /** Agent-tenant mode (`TN-7`, default false): routes non-owner requests to owner/agent rules without exposing approval cards to external chats. */
          agentOwner: Type.Optional(Type.Boolean()),
        },
        Closed,
      ),
    ),
    /**
     * Watches the owner sets up (loaded at start, created as the local principal).
     * Each needs an `id`; an existing watch with that id is replaced, so editing
     * the config takes effect on restart.
     */
    watches: Type.Optional(Type.Array(Type.Intersect([WatchDraft, Type.Object({ id: Type.String() })]))),
    /**
     * Schedules the owner sets up (docs/design/schedules): each needs an `id`; loaded at start
     * (an existing one with that id is replaced, its next time recomputed). `timeZone` is the
     * default for cron schedules without `tz` (default the system's).
     */
    schedules: Type.Optional(Type.Array(Type.Object({ ...ScheduleDraft.properties, id: Type.String() }, { additionalProperties: false }))),
    timeZone: Type.Optional(Type.String()),
    /**
     * The console API (HTTP + WebSocket for web UIs; protocol admin.ts). Default on for
     * `aio serve`, on 127.0.0.1:7464. A non-loopback `host` is refused unless
     * `allowRemote` is true (then every request still needs a token).
     */
    console: Type.Optional(consoleSchema(NO_REGISTRIES.harnessRegistry, NO_REGISTRIES.channelRegistry)),
    /**
     * The host connection. `tokenFile`: an operator-set host token, stable across restarts
     * (relative paths are relative to the config file). Read when the file exists (it must be
     * ours, 0600-ish, in a directory others cannot write); otherwise generated and written there
     * (0600). Without it every start makes a fresh token. `aio serve --token-file` wins.
     * The token is still copied to `<socket>.token` for the CLI.
     */
    /**
     * Backends (docs/design/persona-backend): other processes that take inputs from the host queue
     * and deliver, each under its own key. The key of an entry is the backend's id
     * (`^[a-z0-9][a-z0-9._-]{0,63}$`): what a rule's `to` names and what its queue consumer
     * (`backend:<id>`) is called. Changing this section needs a restart.
     */
    backends: Type.Optional(
      Type.Record(
        Type.String(),
        Type.Object(
          {
            /** For the operator; shown in lists. */
            note: Type.Optional(Type.String()),
            /** Destinations registered for this backend: it may deliver there without having received an input from them (every thread of the conversation). */
            routes: Type.Optional(Type.Array(Type.Object({ channel: Type.String(), account: Type.String(), conversationId: Type.String() }, Closed))),
            /** Whether this backend may read conversation history (`history.read`; default false). */
            history: Type.Optional(Type.Boolean()),
            /** Whether this backend may query agent inbox scopes and inbound channels (`scopes.list` / `scopes.channels`; default false). */
            scopes: Type.Optional(Type.Boolean()),
            /** Whether this backend may read the operational overview (`overview.read`: bindings, watches, key ids/levels/counts; default false). */
            overview: Type.Optional(Type.Boolean()),
            /** Restrict the write key to consuming and recording its own inbound items. */
            intakeOnly: Type.Optional(Type.Boolean()),
          },
          Closed,
        ),
      ),
    ),
    host: Type.Optional(Type.Object({ tokenFile: Type.Optional(Type.String()) }, Closed)),
    /**
     * Tenants (docs/design/tenants): this host serves other people too, each from a directory of its
     * own (`aio tenant add`). Only in the host's own config. `dir`: the tenants directory (default
     * `<dataDir>/tenants`; relative paths are relative to the config file). `local`: tenants
     * trusted like the operator (their config may name modules, host paths and every kind; TN-3).
     * Absent: no tenants, nothing changes (TN-5).
     */
    tenants: Type.Optional(
      Type.Object(
        {
          dir: Type.Optional(Type.String({ minLength: 1 })),
          local: Type.Optional(Type.Array(Type.String({ pattern: TENANT_NAME.source }))),
          console: Type.Optional(Type.Object({ ...ConsoleServerKeys }, Closed)),
          channelModules: Type.Optional(
            Type.Array(
              Type.Object(
                {
                  module: Type.String({ minLength: 1 }),
                  export: Type.Optional(Type.String({ minLength: 1 })),
                  type: Type.Optional(Type.String({ minLength: 1 })),
                  tenantSafe: Type.Optional(Type.Boolean()),
                  defaultEvidence: Type.Optional(Type.Union([Type.Literal('caps'), Type.Literal('ungranted')])),
                  allowAdmin: Type.Optional(Type.Boolean()),
                  accountFields: Type.Optional(Type.Array(Type.String({ minLength: 1 }))),
                  allowUnclaimed: Type.Optional(Type.Boolean()),
                },
                Closed,
              ),
            ),
          ),
        },
        Closed,
      ),
    ),
    /** Who local socket clients are. */
    local: Type.Optional(
      Type.Object(
        {
          /** Principal id (default: the first owner, else `local:owner`). */
          principal: Type.Optional(Type.String()),
          labels: Type.Optional(Type.Array(Type.String())),
          /** Default session for attach/send (default: ownerSessionKey, else `local:main`). */
          session: Type.Optional(Type.String()),
        },
        Closed,
      ),
    ),
  },
  Closed,
);

/** The config file as written: the kernel's keys (`@agents-io/daemon`'s `ConfigFile` adds the built-in modules' sections). */
export type ConfigFile = Static<typeof KernelFile>;

const fileSchemas = new WeakMap<HarnessRegistry, WeakMap<ChannelRegistry, WeakMap<ModuleRegistry, TObject>>>();

/** A module's section as the file's schema checks it: a map of named entries (`ModuleConfig.entries`), else `enabled` and its own keys, closed. */
function sectionSchema(c: Pick<ModuleConfig, 'schema' | 'entries'>): TSchema {
  return c.entries !== undefined ? Type.Record(Type.String(), c.entries) : Type.Object({ enabled: Type.Optional(Type.Boolean()), ...c.schema }, Closed);
}

/**
 * The registered modules' config sections (`ModuleConfig`): each its `section` key, an object of
 * `enabled` and the module's own keys, closed, or a map of named entries (`entries`); and the
 * file's own key each comes right after, when its registry says (`ModuleFields.sectionAfter`). A
 * section may not be one of the file's own keys.
 */
function moduleSections(modules: ModuleRegistry): { key: string; schema: TSchema; after?: string }[] {
  const out: { key: string; schema: TSchema; after?: string }[] = [];
  for (const { manifest: m, entry } of modules.modules) {
    // A module a `modules` entry loaded has its settings in the entry (`config`), not in a section.
    if (!m.config || entry) continue;
    const key = m.config.section;
    if (Object.hasOwn(KernelFile.properties, key)) throw new Error(`module ${m.id}: config section ${JSON.stringify(key)} is one of the config file's own keys`);
    const after = modules.fields.get(m.id)?.sectionAfter;
    if (after !== undefined && (!Object.hasOwn(KernelFile.properties, after) || after === 'local')) throw new Error(`module ${m.id}: sectionAfter ${JSON.stringify(after)} is not one of the config file's own keys before local`);
    out.push({ key, schema: Type.Optional(sectionSchema(m.config)), ...(after !== undefined ? { after } : {}) });
  }
  return out;
}

/**
 * The config file's schema over a registry's harness kinds (`harnesses.<name>.use`, the older
 * `harness` block and the settings they add to `console`), a registry's channel types
 * (`channels[].type` and the settings they add to `console`; default none) and a registry's modules (their config sections; default none); the
 * rest is the kernel's own keys. The modules' sections come before `local`,
 * where `externalMcp` was before it was a module, unless the registry places one after a key of
 * the file's own, where it was before it was a module's (`ModuleFields.sectionAfter`: `presets`
 * after `harness`), so a file's schema errors come in the order they always did. Built once per set
 * of registries (`@agents-io/daemon`'s `ConfigFile` is the built-in ones').
 */
export function configFileSchema(registry: HarnessRegistry, channels: ChannelRegistry = NO_REGISTRIES.channelRegistry, modules: ModuleRegistry = NO_REGISTRIES.moduleRegistry): TObject {
  let byChannels = fileSchemas.get(registry);
  if (!byChannels) fileSchemas.set(registry, (byChannels = new WeakMap()));
  let byModules = byChannels.get(channels);
  if (!byModules) byChannels.set(channels, (byModules = new WeakMap()));
  let s = byModules.get(modules);
  if (!s) {
    const { local, ...head } = KernelFile.properties;
    const own: Record<string, TSchema> = {
      ...head,
      harnesses: harnessesSchema(registry),
      harness: legacyBlockSchema(registry),
      channels: Type.Optional(Type.Array(channelEntrySchema(channels))),
      console: Type.Optional(consoleSchema(registry, channels)),
    };
    const sections = moduleSections(modules);
    const props: Record<string, TSchema> = {};
    for (const [k, v] of Object.entries(own)) {
      props[k] = v;
      for (const x of sections) if (x.after === k) props[x.key] = x.schema;
    }
    for (const x of sections) if (x.after === undefined) props[x.key] = x.schema;
    props.local = local;
    s = Type.Object(props, Closed);
    byModules.set(modules, s);
  }
  return s;
}

interface InstanceBase {
  /** Instance name: `RunSpec.harness`, and the `harness` of its session events. */
  name: string;
  /** RunSpec defaults; `harness` is the instance name. */
  run: Omit<RunSpec, 'profile'>;
  profiles: Record<string, Record<string, unknown>>;
  /** HarnessOpenArgs.options passthrough. */
  options: Record<string, unknown>;
  /** Feature `session.context.limit` (SI-8): operator-declared context window in tokens for this harness instance. */
  contextWindow?: number;
  /** Sessions of this instance run here (default: Config.cwd). */
  cwd?: string;
  /** Over the gateway's environment; `undefined` removes a variable. SECRET: never log values. */
  env: Record<string, string | undefined>;
  /** Optional per-instance credential proxy & named-secret rules (`CP-1`; off by default). */
  credentials?: HarnessCredentials;
  /** Why this instance cannot be built (a missing "env:NAME"); names the variable, never a value. */
  unavailable?: string;
}

/** A harness plugin module (`use: "module"`). */
export interface ModuleLaunch {
  /** The resolved file to import. */
  file: string;
  /** Export name; default `createHarness`, falling back to `default`. */
  export?: string;
  /** The entry's `config`, env-substituted. */
  config?: unknown;
}

export type HarnessInstance = InstanceBase & {
  /**
   * A registered kind (`HarnessModule.kind`, e.g. `claude-code`, `codex`), or `module`; with no kind
   * registered and none configured, `embedded` (`EMBEDDED_HARNESS`: the embedder's adapter).
   */
  kind: string;
  /**
   * The kind's launch settings, as its module resolved the entry (`HarnessModule.resolve`, e.g.
   * `ClaudeLaunch` / `CodexLaunch` of the harness packages); for `module`, a `ModuleLaunch`.
   *
   * Deprecated, kept for one release: an instance `resolveConfig` returns also has it under the
   * field it had before (`module`; a registered kind's `HarnessRegistry.launchAlias`, the built-in
   * ones `claude` / `codex`), an accessor of `launch` for reading and writing, not enumerable (a
   * spread or JSON copy has only `launch`).
   */
  launch: unknown;
};

/** A named run configuration. */
export interface AgentConfig {
  name: string;
  /** Harness instance name (the preset's, when the agent names one). */
  harness: string;
  /** The preset `harness`, `model` and `effort` came from (the agent's own `model` / `effort` win), as the module providing presets gave it when the config resolved. */
  preset?: string;
  model?: string;
  effort?: string;
  profile?: string;
  /** Profile given by `preset` when resolved (never elevates non-owner turns over policy). */
  presetProfile?: string;
  cwd?: string;
  mode: 'interactive' | 'task';
  /** Host MCP output tools mounted. */
  tools: boolean;
  /** Only these tools are listed (`agents.<name>.tools` as a list); every tool when absent. */
  toolNames?: string[];
  /** Contents of `instructionsFile`. */
  instructions?: string;
  /** Session launch bounds (decision 7); roots are absolute. */
  sessionParams?: SessionParams;
  /** Optional per-agent request waiting policy override (`RQ-7`). */
  requests?: RequestWaitPolicyConfig;
  /** Optional per-agent pane startup prompt policy layered over the machine's `pane.startupPolicy`. */
  startupPolicy?: PaneStartupPolicy;
  paneServer?: string;
  /** From the config file's `agents` (false: the synthesized `default` agent of a config without agents). */
  configured: boolean;
}

/** Where a host may launch an agent's sessions (`agents.<name>.sessionParams`). */
export interface SessionParams {
  cwdRoots: string[];
  envKeys: string[];
  envPathRoots: Record<string, string[]>;
  /** The machines a non-owner may create sessions on (`session.create`); absent: `local` only. */
  machines?: string[] | '*';
  /** The model names a non-owner may choose at `session.create` (and with them `effort`, `harness`); absent: none. */
  models?: string[] | '*';
  /** A non-owner's `session.create` may ask for a new herdr tab (`pane`); absent: false. */
  panes?: boolean;
}

export interface Config {
  /** Not fatal, logged at start (e.g. a lark-bot account with ':'). */
  warnings?: string[];
  dataDir: string;
  logPath: string;
  socketPath: string;
  /** Blob store directory (0700), per-blob limit, and what of it stays (`keepDays`, `keepBytes`; defaults in blob-retention.ts). */
  blobs: { dir: string; maxBytes: number; keepDays?: number; keepBytes?: number };
  /** What the host archives by itself (`sessionRetention`; defaults below): each duration in ms, 0 off; absent: the defaults. */
  sessionRetention?: { deadAfterMs: number; endedAfterMs: number; keep: string[]; manualOwnerSessions?: boolean };
  cwd: string;
  /** Named harness instances. */
  harnesses: Record<string, HarnessInstance>;
  /** The instance the default policy plans. */
  defaultHarness: string;
  /** Named agents (without `agents` in the file: one, `default`, on the default instance). */
  agents: Record<string, AgentConfig>;
  /** Agent of the default table and of rules naming none; undefined when there is no interactive agent. */
  defaultAgent: string | undefined;
  /** The local binding table from `bindings`; undefined: the owners default table (`ownersTable`). */
  table?: BindingTable;
  /** `identities` from the config (next to the owners' entries; they win for the same channel identity). */
  identities: IdentityEntry[];
  channels: ResolvedChannel[];
  policy: {
    owners: string[];
    selfAccounts: string[];
    agentAccounts: string[];
    ownerSessionKey?: string;
    /** Global fallback session key for `session: "front"` rules without `fallbackSession`. */
    defaultFrontSession?: string;
    /** Default reply mode for bindings omitting `reply` (default `auto`). */
    defaultReply?: 'auto' | 'manual';
    /**
     * `policy.strangers` (default `drop`). Deprecated, kept for one release: whether the stranger
     * approval module is on (`ask`) or off (`drop`), as `modules` says (its section `strangers`
     * decides over `policy.strangers`). Given the other value before `Gateway.start`, or in a config
     * without `modules`, it still turns the module on or off (`ModuleFields.switch`).
     */
    strangers: 'drop' | 'ask';
    routes: string[];
    watchAllowlist: WatchAllowlistEntry[];
    /** Maximum active watches per target session. */
    watchLimit?: number;
    /** Schedules an agent may keep for its session. */
    scheduleLimit: number;
    /** The shortest period of an agent's schedule, in minutes. */
    scheduleMinMinutes: number;
    /** Maximum simultaneous active (armed + paused) follow-up timers per target session. */
    timerLimit: number;
    /** Minimum delay in seconds for agent-set follow-up timers and one-shot `{ at }` schedules. */
    timerMinSeconds: number;
    /** Maximum consecutive self-wakes without human or external-channel input. */
    maxConsecutiveSelfWakes: number;
    /** `policy.reach`: the limits on agent tell/ask, defaults from `LISTEN_LIMITS`. */
    reach: ReachLimits;
    /** `policy.answerOnBehalf` (default false): `resolve { onBehalfOf }` is allowed. */
    answerOnBehalf: boolean;
    /** `policy.loopGuard` (defaults in `LOOP_GUARD_DEFAULTS`). */
    loopGuard: LoopGuardOptions;
    /** `policy.agentContacts` (none: every contact denied). */
    agentContacts: AgentContactRule[];
    /** `policy.requests` (`RQ-7`): reminders, expiry/parking, declared question default delay. */
    requests?: RequestWaitPolicyConfig;
    /** `policy.appointments` (`RQ-8`): static owner-appointed delegate rules. */
    appointments?: AppointmentConfig[];
    /** `policy.maxDelegationDepth` (`RQ-8`): max causal delegation chain depth (default 3, bounds [1, 6]). */
    maxDelegationDepth?: number;
    /** `policy.agentOwner` (`TN-7`): tenant runs in agent-owner mode (default false). */
    agentOwner: boolean;
  };
  /** Owner watches from the config file. */
  watches: (WatchDraft & { id: string })[];
  /** Owner schedules from the config file. */
  schedules: (ScheduleDraft & { id: string })[];
  /** Default time zone of cron schedules. */
  timeZone: string;
  /** The config's `outputTools` (default false): the default of every agent's `tools`. */
  outputTools: boolean;
  /** How long a parked topic's lane stays open while idle (0: until the daemon stops). */
  topics: { parkedIdleMs: number };
  /** The `waits` section with its defaults (docs/design/waited-on §11.2). */
  waits?: { personRoute: 'owner' | 'none'; rate: { perChild: { count: number; windowMs: number } }; maxChildren?: number; turnNoticeAfterMs?: number };
  /** Resolved top-level IO rules (`rules[]`, feature `io.rules`). */
  rules?: IoRule[];
  /** Deterministically lowered legacy IO rules from `policy.requests`, `agents.*.requests`, `bindings[].requests`, `feed.routes`, and `policy.appointments`. */
  legacyRules?: LegacyLoweredIoRule[];
  /** Concise deprecation notices when legacy rule config sections are present (logged once at `Gateway.start()`). */
  legacyRuleDeprecations?: string[];
  /** Feed channel delivery routing rules (feature `feed.deliveries`, INVARIANTS FD-1). */
  feed?: FeedConfig;
  /** Host `resolve` / `review` / `outbound` / `external` / `front` callout timeouts (ms). */
  hostCallouts: { resolveTimeoutMs: number; reviewTimeoutMs: number; outboundTimeoutMs: number; externalTimeoutMs: number; frontTimeoutMs: number };
  local: { principal: Principal; session: string };
  /** The console API server. */
  console: ConsoleConfig;
  /** The host connection: `tokenFile` is an absolute path when set. */
  host?: { tokenFile?: string };
  /** The configured backends by id (`backends`; none: `{}`). */
  backends: Record<string, BackendConfig>;
  /**
   * The registered feature modules, on or off, with their settings (`resolveModules`), in
   * registration order (a module of a `modules` entry where its entry is); absent when there are none.
   * A module's settings may also be on a field of the config its registry names (`ModuleFields.config`:
   * `@agents-io/daemon`'s deprecated `Config.presets` and `Config.externalMcp`).
   */
  modules?: ResolvedModule[];
  /**
   * The file's `modules` entries, resolved: the module file and export each names (absent without
   * `modules`). `Gateway.start` needs each in its module registry (`loadConfigModules` imports them).
   */
  moduleEntries?: ModuleEntryRef[];
  /** Where this config came from (loadConfig): the file (it may not exist) and the env file found for it. */
  source?: { path: string; envFile?: string; slotDir?: string };
  /** The tenant this config is the home of on a shared host (`ResolveContext.tenant`); absent for the host's own. */
  tenant?: TenantContext;
  /** `tenants` (the host's own config only): where tenant directories are and which are trusted like the operator. */
  tenants?: TenantsSettings;
  /** `models`: this machine's model resolver's commands (feature `models`), when configured. */
  models?: ModelSourceSection;
  /** `contextWindows` (feature `session.context.limit`, SI-8): operator-declared model context windows (`modelId` or `<kind>:<modelId>` -> tokens). */
  contextWindows?: Record<string, number>;
  /** `launchMaterial` (PL-12), checked, `~/` expanded, when configured. */
  launchMaterial?: LaunchMaterialSection;
}

/** `launchMaterial` as written, checked (exactly one of `command` and `file`, absolute paths), `~/` expanded. */
function launchSection(s: LaunchMaterialSection): LaunchMaterialSection {
  try {
    return launchMaterialSection(s);
  } catch (e) {
    throw new ConfigError(`launchMaterial ${(e as Error).message}`);
  }
}

/** `models` as written, checked (`{name}` one element of `resolve`, none in `list`). */
function modelsSection(m: ModelSourceSection): ModelSourceSection {
  const bad = badModelSource(m);
  if (bad) throw new ConfigError(`models.${bad}`);
  return { list: [...m.list], resolve: [...m.resolve], ...(m.timeoutMs !== undefined ? { timeoutMs: m.timeoutMs } : {}) };
}

/** The tenant a config is the home of (docs/design/tenants §2): its name and whether it is in `tenants.local`. */
export interface TenantContext {
  readonly name: string;
  /** Trusted like the operator: TN-3 does not apply (modules, host paths, every kind; the process env too). */
  readonly local: boolean;
}


/** One deployment-declared module channel entry (`tenants.channelModules[]`, §15.3). */
export interface TenantChannelModuleEntry {
  module: string;
  export?: string;
  type?: string;
  tenantSafe?: boolean;
  defaultEvidence?: 'caps' | 'ungranted';
  allowAdmin?: boolean;
  accountFields?: string[];
  allowUnclaimed?: boolean;
}

/** `tenants` resolved (docs/design/tenants §2.3). */
export interface TenantsSettings {
  /** The tenants directory (default `<dataDir>/tenants`; relative: to the config file). */
  dir: string;
  /** Tenants trusted like the operator (TN-3 lifted). */
  local: string[];
  /** Shared console listener config for named tenants (`tenants.console`, §15.2). */
  console?: ConsoleConfig;
  /** Deployment-declared module channels for non-local tenants (`tenants.channelModules`, §15.3). */
  channelModules?: TenantChannelModuleEntry[];
}

/** The limits on agent tell/ask (`policy.reach`, RF-16), resolved with `LISTEN_LIMITS` as defaults. */
export interface ReachLimits {
  perMinute: number;
  perHour: number;
  pairCount: number;
  pairWindowMs: number;
  maxHops: number;
  lineMaxChars: number;
  bodyMaxChars: number;
  /** When true, shared/group sessions participate in agent reach instead of being refused `shared_session`. */
  allowShared?: boolean;
}

/** Request waiting policy (`policy.requests`, `agents.<name>.requests`, `bindings[].requests`, `RQ-7`). */
export interface RequestWaitPolicyConfig {
  remindAfterMs?: number[];
  expireAfterMs?: number;
  questionDefaultAfterMs?: number;
}

/** One static owner-appointed delegate rule (`policy.appointments[]`, `RQ-8`). */
export interface AppointmentConfig {
  id: string;
  appointedBy: string;
  delegate: { sessionKey: string };
  scope: {
    sessions?: string[];
    agents?: string[];
    kinds: AppointmentRequestKindType[];
    maxRisk: AppointmentMaxRiskType;
  };
  timeoutMs: number;
  enabled: boolean;
}

/** One configured feed channel delivery rule (`feed.routes[]`). */
export interface FeedRouteRule {
  id: string;
  when: FeedRouteCategory[];
  agents?: string[];
  to: {
    channel: string;
    account?: string;
    conversationId?: string;
    threadId?: string;
  };
  label?: string;
  /** When to push request items: `'immediate'` (default) at open + reminders, or `'on_reminder'` quiet at t=0. */
  push?: 'immediate' | 'on_reminder';
  enabled: boolean;
}

/** Resolved `feed` config section. */
export interface FeedConfig {
  routes: FeedRouteRule[];
}

/** One configured backend (`backends.<id>`). */
export interface BackendConfig {
  id: string;
  note?: string;
  /** Destinations the admin registered for it; compared field by field. */
  routes: OutboundScopeRoute[];
  /** May use `history.read`. */
  history: boolean;
  /** May use `scopes.list` and `scopes.channels`. */
  scopes: boolean;
  overview: boolean;
  intakeOnly: boolean;
}

export interface ConsoleConfig {
  enabled: boolean;
  host: string;
  port: number;
  allowRemote: boolean;
  /** Lowercased host names (no port, no brackets) the `Host` header may carry besides loopback and `host`. */
  allowedHosts: string[];
  /** Normalized origins (`scheme://host[:port]`). */
  origins: string[];
  uiUrl?: string;
  sessionTtlMs: number;
  /** `/ws` ping interval (0: off) and how long a ping waits for an answer. */
  heartbeat: { intervalMs: number; timeoutMs: number };
  /** Apply channel changes written through the console at once. */
  liveChannels: boolean;
  /**
   * The settings the channel types and harness kinds contribute (`AdminContribution.console`; the
   * built-in lark-bot type's `larkBotCommand`), by key, as `consoleSettings` resolves them: the
   * value written, else the key's schema default.
   */
  readonly [setting: string]: unknown;
}
export const DEFAULT_CONSOLE_PORT = 7464;
export const DEFAULT_TENANT_CONSOLE_PORT = 7465;
export const DEFAULT_WS_HEARTBEAT_MS = 30_000;
export const DEFAULT_WS_HEARTBEAT_TIMEOUT_MS = 10_000;

/** 127.0.0.0/8, ::1, localhost. */
export function isLoopbackHost(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, '').toLowerCase();
  return h === 'localhost' || h === '::1' || /^127(\.\d{1,3}){3}$/.test(h);
}

/** 0.0.0.0, ::, [::]: every interface. */
export function isWildcardHost(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, '');
  return h === '0.0.0.0' || h === '::' || h === '';
}

/**
 * The console settings one contribution declares (`AdminContribution.console`), from a console
 * section (as written, or a resolved `ConsoleConfig`): each key's value, else a copy of its
 * schema's `default`; a key with neither is left out. What the module gets as `AdminContext.console`.
 */
export function consoleSettings(section: Readonly<Record<string, unknown>> | undefined, keys: Readonly<Record<string, TSchema>> | undefined): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, schema] of Object.entries(keys ?? {})) {
    const written = section?.[k];
    const v = written !== undefined ? written : structuredClone((schema as { default?: unknown }).default);
    if (v !== undefined) out[k] = v;
  }
  return out;
}

function resolveConsole(
  c: ConfigFile['console'] | NonNullable<ConfigFile['tenants']>['console'],
  harnesses: HarnessRegistry,
  channels: ChannelRegistry,
  section = 'console',
  defaultPort = DEFAULT_CONSOLE_PORT,
): ConsoleConfig {
  const host = c?.host ?? '127.0.0.1';
  if (!isLoopbackHost(host) && c?.allowRemote !== true)
    fail(`${section}.host ${JSON.stringify(host)} is not a loopback address; the console only listens on loopback unless ${section}.allowRemote is true`);
  const allowedHosts = (c?.allowedHosts ?? []).map((h, i) => {
    const n = h.replace(/^\[|\]$/g, '').toLowerCase();
    if (!/^[a-z0-9.:-]+$/.test(n) || isWildcardHost(n)) fail(`${section}.allowedHosts[${i}]: ${JSON.stringify(h)} is not a host name or address (no port, no wildcard)`);
    return n;
  });
  if (isWildcardHost(host) && c?.allowRemote === true && allowedHosts.length === 0)
    fail(`${section}.host ${JSON.stringify(host)} listens on every interface: list the names remote browsers use in ${section}.allowedHosts (the Host header is checked against them)`);
  const origins = (c?.origins ?? []).map((o, i) => {
    try {
      const u = new URL(o);
      if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.origin !== o.replace(/\/$/, '')) throw new Error('not an origin');
      return u.origin;
    } catch {
      return fail(`${section}.origins[${i}]: ${JSON.stringify(o)} is not an origin (scheme://host[:port], no path)`);
    }
  });
  if (c?.uiUrl !== undefined && !/^https?:\/\//.test(c.uiUrl)) fail(`${section}.uiUrl must be an http(s) URL`);
  return {
    enabled: c?.enabled ?? true,
    host,
    port: c?.port ?? defaultPort,
    allowRemote: c?.allowRemote === true,
    allowedHosts,
    origins,
    ...(c?.uiUrl !== undefined ? { uiUrl: c.uiUrl.replace(/\/$/, '') } : {}),
    sessionTtlMs: c?.sessionTtlMs ?? 12 * 3_600_000,
    ...Object.assign({}, ...adminContributions(harnesses, channels).map(({ admin }) => consoleSettings(c, admin.console))),
    heartbeat: { intervalMs: c?.heartbeat?.intervalMs ?? DEFAULT_WS_HEARTBEAT_MS, timeoutMs: c?.heartbeat?.timeoutMs ?? DEFAULT_WS_HEARTBEAT_TIMEOUT_MS },
    liveChannels: (c as ConfigFile['console'])?.liveChannels === true,
  };
}

/**
 * A `channels[]` entry as resolved: `type`, the keys every entry has, `account` (default `default`)
 * and what the type's module made of the rest (`ChannelModule.resolve`; a `module` entry's `module`
 * is the resolved file to import). `@agents-io/daemon`'s `ResolvedChannel` is typed for the built-in types.
 */
export type ResolvedChannel = ChannelCommonFields & { type: string; account: string; [key: string]: unknown };

/** The resolved entries that are implicit (`ChannelRegistryOptions.implicit`), not written: CF-4. */
const IMPLICIT = new WeakSet<object>();

/**
 * Whether a resolved `channels` entry is the composition root's implicit one (CF-4) rather than
 * written: the gateway builds it through its type's `create` only, never an embedder's
 * `GatewayOptions.channelAdapter` (which builds the written entries).
 */
export function isImplicitChannel(c: ResolvedChannel): boolean {
  return IMPLICIT.has(c);
}

/** `topics.parkedIdleMs` default: a parked topic's lane closes after 30 idle minutes. */
export const DEFAULT_PARKED_IDLE_MS = 30 * 60_000;

export { ConfigError };

/**
 * `.env.live` keys the older block's instances get besides their kinds' own (`legacy.envPrefixes`);
 * everything else (Lark, mail secrets) stays in this process.
 */
const PROXY_ENV = /^(HTTPS?_PROXY|NO_PROXY)$/;

/**
 * Where `.env.live` is: an explicit path, next to the config file, or the nearest one up from `cwd`.
 * A discovered file must be ours, not writable by others, in a directory others cannot write:
 * anything else (e.g. a `/tmp/.env.live` another user created) is skipped, since its keys can
 * add owners. Our own file with loose permissions is an error rather than silently ignored.
 * An explicit `envFile` is taken as given.
 */
export function findEnvFile(o: { envFile?: string; configDir?: string; cwd?: string; uid?: number; pinned?: boolean }): string | undefined {
  if (o.envFile) return o.envFile;
  const uid = o.uid ?? process.getuid?.();
  const usable = (dir: string): boolean => {
    const p = join(dir, '.env.live');
    if (!existsSync(p)) return false;
    if (uid === undefined) return true;
    const st = statSync(p);
    if (st.uid !== uid || statSync(dir).mode & 0o002) return false;
    if (st.mode & 0o022) fail(`${p} is writable by other users (mode ${(st.mode & 0o777).toString(8)}); chmod 600 it`);
    return true;
  };
  if (o.configDir && usable(o.configDir)) return join(o.configDir, '.env.live');
  // A tenant's (`pinned`): the one next to its config or none, never another directory's (TN-3).
  if (o.pinned) return undefined;
  for (let d = resolve(o.cwd ?? process.cwd()); ; d = dirname(d)) {
    if (usable(d)) return join(d, '.env.live');
    if (dirname(d) === d) return undefined;
  }
}

export interface LoadOptions {
  /** Config file; default `$AIO_CONFIG` or `./aio.config.json`. A missing default file means "all defaults". */
  path?: string;
  envFile?: string;
  /** Process environment (default process.env). Wins over `.env.live`. */
  env?: NodeJS.ProcessEnv;
  /** Override the default instance: an instance name, or a kind (its first instance, else a default one). */
  harness?: string;
  cwd?: string;
  /** Resolve `channels` (default true). Clients and e2e leave them out, so they need no channel secrets. */
  channels?: boolean;
  /** The harness kinds `use` may name (default none, as `coreRegistries`; `@agents-io/daemon`'s: the built-in ones); give `Gateway.start` the same. */
  harnessRegistry?: HarnessRegistry;
  /** The channel types `channels[].type` may name (default none; `@agents-io/daemon`'s: the built-in ones); give `Gateway.start` the same. */
  channelRegistry?: ChannelRegistry;
  /** The feature modules whose config sections the file may have (default none; `@agents-io/daemon`'s: the built-in ones); give `Gateway.start` the same. */
  moduleRegistry?: ModuleRegistry;
  /** Optional slot/release root directory for bare-specifier plugin resolution (`<slotDir>/plugins`, `<slotDir>/node_modules`). Defaults to `$AIO_SLOT_DIR`. */
  slotDir?: string;
  /**
   * The config is a tenant's home (docs/design/tenants §2.5): its env file is the `.env.live` next
   * to it or none (never found up from `cwd`); a tenant not in `tenants.local` reads that file only,
   * never the process env; `AGENTS_IO_OWNERS` is not read; TN-3 applies (`ResolveContext.tenant`).
   */
  tenant?: TenantContext;
}

/** A tenant's environment: its own env file (`.env.live` next to its config) only, or nothing (TN-3). */
export function tenantEnv(envFile: string | undefined): Record<string, string> {
  if (!envFile || !existsSync(envFile)) return {};
  return loadEnvFile(envFile);
}

/**
 * The config file `loadConfig` reads (`o.path`, else `$AIO_CONFIG`, else `./aio.config.json`) and
 * what it holds: `{}` when the default one is missing; a missing explicit one or one that is not
 * JSON is a config error.
 */
export function readConfigFile(o: Pick<LoadOptions, 'path' | 'env' | 'cwd'> = {}): { path: string; raw: unknown } {
  const procEnv = o.env ?? process.env;
  const cwd = o.cwd ?? process.cwd();
  const explicit = o.path ?? procEnv.AIO_CONFIG;
  const path = resolve(cwd, explicit ?? 'aio.config.json');
  let raw: unknown = {};
  if (existsSync(path)) {
    try {
      raw = JSON.parse(readFileSync(path, 'utf8'));
    } catch (e) {
      throw new ConfigError(`${path}: ${(e as Error).message}`);
    }
  } else if (explicit) throw new ConfigError(`config file not found: ${path}`);
  return { path, raw };
}

export function loadConfig(o: LoadOptions = {}): Config {
  const procEnv = o.env ?? process.env;
  const { path, raw } = readConfigFile(o);
  // A tenant's paths are its directory's, whatever directory the command runs in.
  const cwd = o.cwd ?? (o.tenant ? dirname(path) : process.cwd());
  const envPath = findEnvFile({ envFile: o.envFile, configDir: dirname(path), cwd, ...(o.tenant ? { pinned: true } : {}) });
  const fileEnv = envPath ? loadEnvFile(envPath) : {};
  // TN-3: the process env holds the operator's secrets; a tenant not trusted like the operator never reads it.
  const env: Record<string, string | undefined> = o.tenant && !o.tenant.local ? { ...fileEnv } : { ...fileEnv, ...procEnv };
  const slotDir = o.slotDir ?? (procEnv.AIO_SLOT_DIR?.trim() || undefined);
  const c = resolveConfig(raw, {
    env,
    fileEnv,
    baseDir: dirname(path),
    harness: o.harness,
    cwd,
    channels: o.channels,
    ...(slotDir ? { slotDir } : {}),
    ...(o.harnessRegistry ? { harnessRegistry: o.harnessRegistry } : {}),
    ...(o.channelRegistry ? { channelRegistry: o.channelRegistry } : {}),
    ...(o.moduleRegistry ? { moduleRegistry: o.moduleRegistry } : {}),
    ...(o.tenant ? { tenant: o.tenant } : {}),
  });
  // A tenant's env file is where it would be even before it exists: provisioning writes there, never elsewhere.
  const envFile = envPath ? resolve(cwd, envPath) : o.tenant ? join(dirname(path), '.env.live') : undefined;
  return { ...c, source: { path, ...(envFile ? { envFile } : {}), ...(slotDir ? { slotDir } : {}) } };
}

export interface ResolveContext {
  env: Record<string, string | undefined>;
  /** Only these (filtered) reach the harness CLI. */
  fileEnv?: Record<string, string>;
  baseDir: string;
  /** Optional slot/release root directory for bare-specifier plugin resolution (`<slotDir>/plugins`, `<slotDir>/node_modules`). */
  slotDir?: string;
  harness?: string;
  cwd?: string;
  channels?: boolean;
  /** The harness kinds `use` may name (default none, as `coreRegistries`; `@agents-io/daemon`'s: the built-in ones). */
  harnessRegistry?: HarnessRegistry;
  /** The channel types `channels[].type` may name (default none; `@agents-io/daemon`'s: the built-in ones); give `Gateway.start` the same. */
  channelRegistry?: ChannelRegistry;
  /** The feature modules whose config sections the file may have (default none; `@agents-io/daemon`'s: the built-in ones); give `Gateway.start` the same. */
  moduleRegistry?: ModuleRegistry;
  /**
   * The config is a tenant's home on a shared host (docs/design/tenants §2.5). Its `dataDir`
   * defaults to its own directory (`baseDir`), it has no `tenants`, and `AGENTS_IO_OWNERS` is not
   * read. Not `local`: TN-3 (`tenantRefusals` on the file as written, before anything else; then
   * no host path, no harness kind and no module that is not `tenantSafe`). `env` is the caller's
   * to give: the tenant's own env file only (`loadConfig` does).
   */
  tenant?: TenantContext;
}

/**
 * TN-3 (docs/design/tenants §2.5): what the file as written says that a tenant may not, one message
 * per key, naming it (never a value). For a tenant in `tenants.local` only `tenants` (the host's own
 * config has them). Reads the registries' `tenantSafe` marks; imports nothing.
 */
export function tenantRefusals(raw: unknown, tenant: TenantContext, regs: Partial<Registries> = {}): string[] {
  if (!isRecord(raw)) return [];
  const out: string[] = [];
  if (raw.tenants !== undefined) out.push(`tenants: only the host's own config has tenants (this is tenant ${tenant.name}'s)`);
  if (tenant.local) return out;
  const channels = regs.channelRegistry ?? NO_REGISTRIES.channelRegistry;
  const kinds = regs.harnessRegistry ?? NO_REGISTRIES.harnessRegistry;
  const modules = regs.moduleRegistry ?? NO_REGISTRIES.moduleRegistry;
  const refuse = (key: string, what: string) => out.push(`${key}: ${what} (TN-3: tenant ${tenant.name} is not in tenants.local)`);
  const hostPath = 'a path on the host; a tenant\'s files are in its directory';
  if (raw.modules !== undefined) refuse('modules', 'a tenant runs no module code of its own');
  if (raw.dataDir !== undefined && raw.dataDir !== '.') refuse('dataDir', 'a tenant\'s data stays in its directory ("dataDir": ".")');
  for (const k of ['logPath', 'socketPath', 'cwd']) if (raw[k] !== undefined) refuse(k, hostPath);
  if (isRecord(raw.blobs) && raw.blobs.dir !== undefined) refuse('blobs.dir', hostPath);
  if (isRecord(raw.host) && raw.host.tokenFile !== undefined) refuse('host.tokenFile', hostPath);
  if (raw.models !== undefined) refuse('models', "a tenant's daemon runs no host command; its machines' executors resolve model names (aio exec models set there)");
  if (raw.launchMaterial !== undefined) refuse('launchMaterial', "a tenant's daemon runs no host command and reads no host file; its machines' executors have their own");
  if (raw.console !== undefined) refuse('console', 'the host sets a tenant\'s console');
  if (Array.isArray(raw.channels)) {
    raw.channels.forEach((e, i) => {
      if (!isRecord(e)) return;
      if (e.evidence !== undefined) refuse(`channels[${i}].evidence`, 'a tenant cannot grant channel evidence (ID-3/ID-4)');
      const type = e.type;
      if (typeof type !== 'string') return;
      const m = channels.get(type);
      if (type === 'module' || (m && m.tenantSafe !== true)) refuse(`channels[${i}].type`, `channel type${quotable(type)} is not tenantSafe (it spawns a process, binds a listener or loads code on the host)`);
    });
  }
  if (raw.harness !== undefined) refuse('harness', 'the older harness block runs on the host; give `harnesses` of a tenantSafe kind (remote)');
  if (isRecord(raw.harnesses)) {
    for (const [name, e] of Object.entries(raw.harnesses)) {
      if (isRecord(e) && e.credentials !== undefined) {
        refuse(`harnesses.${name}.credentials`, 'a tenant cannot configure host-side credential proxies or secret stores');
      }
      const use = isRecord(e) ? e.use : undefined;
      if (typeof use !== 'string') continue;
      const kind = use === 'module' ? undefined : kinds.get(use);
      if (use === 'module' || (kind && kind.tenantSafe !== true)) refuse(`harnesses.${name}.use`, `harness kind${quotable(use)} runs on the host (not tenantSafe); a tenant's harnesses run on its machines (remote)`);
    }
  }
  if (isRecord(raw.agents)) {
    for (const [name, a] of Object.entries(raw.agents)) {
      if (!isRecord(a)) continue;
      for (const k of ['cwd', 'instructionsFile', 'sessionParams']) if (a[k] !== undefined) refuse(`agents.${name}.${k}`, hostPath);
    }
  }
  for (const r of modules.modules) {
    const m = r.manifest as ModuleManifest<unknown>;
    if (m.tenantSafe === true || !m.config) continue;
    for (const key of [m.config.section, ...(m.config.aliases ?? [])]) if (at(raw, key) !== undefined) refuse(key, `module ${m.id} is not tenantSafe`);
  }
  return out;
}

/**
 * `tenants` of a host's own config file as written (`raw`, of the file in `baseDir`), resolved as
 * `resolveConfig` does (`Config.tenants`); undefined without the section. Reads nothing else, so
 * the CLI finds the tenants directory without resolving the whole file.
 */
export function tenantsSettings(raw: unknown, baseDir: string): TenantsSettings | undefined {
  if (!isRecord(raw) || !isRecord(raw.tenants)) return undefined;
  const path = configPath(baseDir);
  const dataDir = path(typeof raw.dataDir === 'string' ? raw.dataDir : join(homedir(), '.agents-io', 'aio'));
  const t = raw.tenants;
  const channelModules = Array.isArray(t.channelModules)
    ? t.channelModules
        .filter((e): e is Record<string, unknown> => isRecord(e) && typeof e.module === 'string' && e.module.length > 0)
        .map((e): TenantChannelModuleEntry => ({
          module: e.module as string,
          ...(typeof e.export === 'string' ? { export: e.export } : {}),
          ...(typeof e.type === 'string' ? { type: e.type } : {}),
          ...(typeof e.tenantSafe === 'boolean' ? { tenantSafe: e.tenantSafe } : {}),
          ...(e.defaultEvidence === 'caps' || e.defaultEvidence === 'ungranted' ? { defaultEvidence: e.defaultEvidence } : {}),
          ...(typeof e.allowAdmin === 'boolean' ? { allowAdmin: e.allowAdmin } : {}),
          ...(Array.isArray(e.accountFields) ? { accountFields: e.accountFields.filter((f): f is string => typeof f === 'string') } : {}),
          ...(typeof e.allowUnclaimed === 'boolean' ? { allowUnclaimed: e.allowUnclaimed } : {}),
        }))
    : undefined;
  return {
    dir: typeof t.dir === 'string' ? path(t.dir) : join(dataDir, 'tenants'),
    local: Array.isArray(t.local) ? t.local.filter((x): x is string => typeof x === 'string') : [],
    ...(channelModules !== undefined ? { channelModules } : {}),
  };
}

/** A path a tenant not trusted like the operator writes: refused (TN-3), naming where. */
function tenantPath(tenant: TenantContext | undefined, where: string, path: (p: string) => string): (p: string) => string {
  if (!tenant || tenant.local) return path;
  return () => fail(`${where}: a path on the host (TN-3: tenant ${tenant.name} is not in tenants.local)`);
}

/** Paths from a config file in `baseDir`: `~` is the home directory, a relative one is relative to `baseDir`. */
export function configPath(baseDir: string): (p: string) => string {
  return (p) => {
    const home = p === '~' || p.startsWith('~/') ? join(homedir(), p.slice(1)) : p;
    return isAbsolute(home) || home === ':memory:' ? home : resolve(baseDir, home);
  };
}

/**
 * A `modules` entry's file, resolved like a module channel's (`resolveModuleFile`): the entry's
 * module file (absolute) and export; a missing one fails the config (`modules[<i>].module: …`).
 */
export function resolveModuleEntry(e: ModuleFileEntry, index: number, path: (p: string) => string, slotDir?: string): ModuleEntryRef {
  const spec = e.module;
  const rel = spec.startsWith('.') || spec.startsWith('~') || isAbsolute(spec);
  const r = resolveModuleFile(spec, rel ? path(spec) : undefined, path('.'), slotDir);
  if ('error' in r) fail(`modules[${index}].module: ${r.error}`);
  return { module: r.file, ...(e.export !== undefined ? { export: e.export } : {}) };
}

/** Validate a parsed config file and fill defaults. Error messages name keys, never values. */
export function resolveConfig(raw: unknown, ctx: ResolveContext): Config {
  const registry = ctx.harnessRegistry ?? NO_REGISTRIES.harnessRegistry;
  const channelRegistry = ctx.channelRegistry ?? NO_REGISTRIES.channelRegistry;
  const moduleRegistry = ctx.moduleRegistry ?? NO_REGISTRIES.moduleRegistry;
  const tenant = ctx.tenant;
  // TN-3 first, on the file as written: before its schema, so a refused key is named as refused.
  if (tenant) {
    const refused = tenantRefusals(raw, tenant, { harnessRegistry: registry, channelRegistry, moduleRegistry });
    if (refused.length) throw new ConfigError(`refused: ${refused.slice(0, 5).join('; ')}`);
  }
  const untrusted = tenant !== undefined && !tenant.local;
  const schema = configFileSchema(registry, channelRegistry, moduleRegistry);
  const errs = errors(schema, raw);
  if (errs.length) throw new ConfigError(`invalid config: ${[...errs.slice(0, 5), ...unregistered(raw, schema, registry, channelRegistry)].join('; ')}`);
  const c = raw as ConfigFile;
  const env = ctx.env;
  const path = configPath(ctx.baseDir);
  const slotDir = ctx.slotDir ?? (env.AIO_SLOT_DIR?.trim() || undefined);

  const warnings: string[] = [];
  // A tenant's data is in its own directory unless it says otherwise (a tenant in tenants.local may).
  const dataDir = path(c.dataDir ?? (tenant ? '.' : join(homedir(), '.agents-io', 'aio')));
  const { harnesses, defaultHarness } = resolveHarnesses(c, ctx, tenantPath(tenant, 'harnesses', path), registry, slotDir);
  if (untrusted) {
    // TN-3: also the instance a file without `harnesses` gets by default (the first kind's).
    for (const i of Object.values(harnesses))
      if (registry.get(i.kind)?.tenantSafe !== true)
        fail(`${c.harnesses ? `harnesses.${i.name}` : 'harnesses'}: ${c.harnesses ? 'its kind' : `none configured, and the default (${i.kind})`} runs on the host (TN-3: tenant ${tenant.name} is not in tenants.local); give a harness of a tenantSafe kind (remote)`);
  }

  // AGENTS_IO_OWNERS adds owners to the host's own config only, never a tenant's.
  const envOwners = tenant ? [] : (env.AGENTS_IO_OWNERS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const owners = [...(c.policy?.owners ?? []), ...envOwners];
  const ownerSessionKey = c.policy?.ownerSessionKey;
  for (const [field, key] of Object.entries({ 'local.session': c.local?.session, 'policy.ownerSessionKey': ownerSessionKey, 'policy.defaultFrontSession': c.policy?.defaultFrontSession })) {
    if (key !== undefined && !key.trim()) fail(`${field} must not be empty or blank`);
  }
  // Off unless asked for (principle 2, decision 13: the default was true before 2026-10-11).
  const outputTools = c.outputTools ?? false;
  // The modules of this config: the registry's own, then the ones its `modules` entries loaded, where the entries are.
  const entries = (c.modules ?? []).map((e, i) => resolveModuleEntry(e, i, path, slotDir));
  const listed = listedModules(moduleRegistry, c.modules ?? [], entries);
  // Which modules are on now (the tool catalog needs it); their settings resolve last (below), but for
  // the one providing named run defaults (the presets): the agents name them, so its settings resolve
  // now, where the kernel resolved its presets before they were a module's.
  const switches = moduleSwitches(raw as Record<string, unknown>, listed);
  if (untrusted) {
    // TN-3: a module on by default is on in a tenant too, so it must be tenantSafe as well.
    for (const x of switches) if (x.enabled && x.m.tenantSafe !== true) fail(`${x.where ?? x.m.config?.section ?? x.id}: module ${x.id} is on and is not tenantSafe (TN-3: tenant ${tenant.name} is not in tenants.local)`);
  }
  const settings = { raw: raw as Record<string, unknown>, env, path, harnesses: Object.keys(harnesses), ...(tenant ? { tenant } : {}) };
  const provided = moduleSettings(switches.filter((x) => x.m.runDefaults), settings);
  const runDefaults = new NamedRuns(runDefaultsProvider(listed, switches, provided), (n) => Object.hasOwn(harnesses, n));
  runDefaults.check();
  for (const presetName of runDefaults.names()) {
    const preset = runDefaults.get(presetName);
    if (!preset || preset.profile === undefined) continue;
    const inst = harnesses[preset.harness]!;
    if (!Object.hasOwn(inst.profiles, preset.profile) && !(BUILTIN_PROFILES as readonly string[]).includes(preset.profile)) {
      const own = Object.keys(inst.profiles);
      fail(`presets.${presetName}.profile: profile ${JSON.stringify(preset.profile)} is not defined on harness instance ${inst.name} (${own.length ? `its profiles: ${own.join(', ')}; ` : ''}built in: ${BUILTIN_PROFILES.join(', ')})`);
    }
  }
  const catalog = toolCatalog(listed, switches, entries.some((e) => !moduleRegistry.fromEntry(e)));
  const policyRequests = validateRequestWaitPolicy(c.policy?.requests, 'policy.requests', DEFAULT_REQUEST_WAIT_POLICY.expireAfterMs);
  const { agents, defaultAgent } = resolveAgents(c, harnesses, runDefaults, defaultHarness, outputTools, tenantPath(tenant, 'agents', path), registry.configDirKeys(), catalog, policyRequests?.expireAfterMs ?? DEFAULT_REQUEST_WAIT_POLICY.expireAfterMs);
  const identities = c.identities ?? [];
  const localSession = c.local?.session ?? ownerSessionKey ?? 'local:main';
  if (c.bindings) {
    for (const [i, b] of c.bindings.entries()) {
      if (b.requests !== undefined) {
        const parentExpire =
          (b.agent ? agents[b.agent]?.requests?.expireAfterMs : undefined) ??
          policyRequests?.expireAfterMs ??
          DEFAULT_REQUEST_WAIT_POLICY.expireAfterMs;
        validateRequestWaitPolicy(b.requests, `bindings[${i}].requests`, parentExpire);
      }
    }
  }
  const table: BindingTable | undefined = c.bindings ? { version: 'config', bindings: c.bindings, identities: [] } : undefined;
  const backends = resolveBackends(c.backends);
  checkTable({ agents, defaultAgent, owners, identities, table, ownerSessionKey, localSession, backends: Object.keys(backends) });
  const effectiveOwners = ownerPrincipalsOf([ownerIdentities(owners), identities]);
  const agentOwner = c.policy?.agentOwner === true;
  if (agentOwner && effectiveOwners.length === 0) {
    fail('policy.agentOwner: true requires at least one human owner in policy.owners or identities (with label "owner")');
  }
  const defaultAppointedBy = effectiveOwners[0] ?? c.local?.principal ?? 'local:owner';
  const policyAppointments = validateAppointments(c.policy?.appointments, defaultAppointedBy);
  const maxDelegationDepth = validateMaxDelegationDepth(c.policy?.maxDelegationDepth);
  const feed = c.feed !== undefined ? resolveFeed(c.feed, env) : undefined;
  const resolvedRules = resolveRules(c.rules, env, defaultAppointedBy);
  const legacyRules = lowerLegacyRules({
    policy: {
      ...(policyRequests !== undefined ? { requests: policyRequests } : {}),
      ...(policyAppointments !== undefined ? { appointments: policyAppointments } : {}),
    },
    agents,
    ...(table ? { table } : {}),
    ...(feed ? { feed } : {}),
  });
  const legacySources: string[] = [];
  if (feed && feed.routes.length > 0) legacySources.push('feed.routes');
  if (
    policyRequests !== undefined ||
    Object.values(agents).some((a) => a.requests !== undefined) ||
    (table?.bindings.some((b) => b.requests !== undefined) ?? false)
  ) {
    legacySources.push('policy.requests');
  }
  if (policyAppointments && policyAppointments.length > 0) legacySources.push('policy.appointments');
  const legacyRuleDeprecations =
    legacySources.length > 0
      ? [
          `deprecated config section${legacySources.length > 1 ? 's' : ''} (${legacySources.join(', ')}) lowered to IO rules (source: legacy); migrate to top-level "rules" (legacy forms remain supported until v2.0)`,
        ]
      : undefined;

  const tenants = c.tenants && !tenant ? tenantsSettings(raw, ctx.baseDir)! : undefined;
  if (tenants && c.tenants?.channelModules) {
    for (const [i, cm] of c.tenants.channelModules.entries()) {
      if (cm.accountFields) validateAccountFieldNames(cm.accountFields, `tenants.channelModules[${i}].accountFields`);
    }
  }
  if (tenants && c.tenants?.console) {
    tenants.console = resolveConsole(c.tenants.console, NO_REGISTRIES.harnessRegistry, NO_REGISTRIES.channelRegistry, 'tenants.console', DEFAULT_TENANT_CONSOLE_PORT);
  }
  const config: Config = {
    dataDir,
    logPath: path(c.logPath ?? join(dataDir, 'log.sqlite')),
    socketPath: path(c.socketPath ?? join(dataDir, 'run', 'aio.sock')),
    blobs: {
      dir: path(c.blobs?.dir ?? join(dataDir, 'blobs')),
      maxBytes: c.blobs?.maxBytes ?? DEFAULT_BLOB_MAX_BYTES,
      ...(c.blobs?.keepDays !== undefined ? { keepDays: c.blobs.keepDays } : {}),
      ...(c.blobs?.keepBytes !== undefined ? { keepBytes: c.blobs.keepBytes } : {}),
    },
    sessionRetention: resolveSessionRetention(c.sessionRetention),
    cwd: path(c.cwd ?? ctx.cwd ?? process.cwd()),
    harnesses,
    defaultHarness,
    agents,
    defaultAgent,
    ...(table ? { table } : {}),
    identities,
    channels: ctx.channels === false ? [] : resolveChannels(c.channels ?? [], env, path, warnings, channelRegistry, tenant, slotDir),
    outputTools,
    topics: { parkedIdleMs: c.topics?.parkedIdleMs ?? DEFAULT_PARKED_IDLE_MS },
    waits: {
      personRoute: c.waits?.person?.route ?? 'owner',
      rate: { perChild: c.waits?.rate?.perChild ?? { count: 10, windowMs: 900_000 } },
      ...(c.waits?.maxChildren !== undefined ? { maxChildren: c.waits.maxChildren } : {}),
      turnNoticeAfterMs: c.waits?.turnNoticeAfterMs ?? 0,
    },
    hostCallouts: {
      resolveTimeoutMs: c.hostCallouts?.resolve?.timeoutMs ?? 3000,
      reviewTimeoutMs: c.hostCallouts?.review?.timeoutMs ?? 15_000,
      outboundTimeoutMs: c.hostCallouts?.outbound?.timeoutMs ?? 2000,
      externalTimeoutMs: c.hostCallouts?.external?.timeoutMs ?? 2000,
      frontTimeoutMs: c.hostCallouts?.front?.timeoutMs ?? 1500,
    },
    policy: {
      owners,
      selfAccounts: c.policy?.selfAccounts ?? [],
      agentAccounts: c.policy?.agentAccounts ?? [],
      ...(ownerSessionKey ? { ownerSessionKey } : {}),
      ...(c.policy?.defaultFrontSession ? { defaultFrontSession: c.policy.defaultFrontSession } : {}),
      ...(c.policy?.defaultReply ? { defaultReply: c.policy.defaultReply } : {}),
      strangers: c.policy?.strangers ?? 'drop',
      routes: c.policy?.routes ?? [],
      watchAllowlist: c.policy?.watchAllowlist ?? [],
      ...(c.policy?.watchLimit !== undefined ? { watchLimit: c.policy.watchLimit } : DEFAULT_WATCH_LIMIT !== undefined ? { watchLimit: DEFAULT_WATCH_LIMIT } : {}),
      scheduleLimit: c.policy?.scheduleLimit ?? 20,
      scheduleMinMinutes: c.policy?.scheduleMinMinutes ?? 5,
      timerLimit: c.policy?.timerLimit ?? 16,
      timerMinSeconds: c.policy?.timerMinSeconds ?? 60,
      maxConsecutiveSelfWakes: c.policy?.maxConsecutiveSelfWakes ?? 5,
      reach: {
        perMinute: c.policy?.reach?.perMinute ?? LISTEN_LIMITS.perMinute,
        perHour: c.policy?.reach?.perHour ?? LISTEN_LIMITS.perHour,
        pairCount: c.policy?.reach?.pairCount ?? LISTEN_LIMITS.pairCount,
        pairWindowMs: c.policy?.reach?.pairWindowMs ?? LISTEN_LIMITS.pairWindowMs,
        maxHops: c.policy?.reach?.maxHops ?? LISTEN_LIMITS.maxHops,
        lineMaxChars: c.policy?.reach?.lineMaxChars ?? LISTEN_LIMITS.lineMaxChars,
        bodyMaxChars: c.policy?.reach?.bodyMaxChars ?? LISTEN_LIMITS.bodyMaxChars,
        ...(c.policy?.reach?.allowShared === true ? { allowShared: true } : {}),
      },
      answerOnBehalf: c.policy?.answerOnBehalf ?? false,
      loopGuard: c.policy?.loopGuard ?? {},
      agentContacts: (c.policy?.agentContacts ?? []) as AgentContactRule[],
      ...(policyRequests !== undefined ? { requests: policyRequests } : {}),
      ...(policyAppointments !== undefined ? { appointments: policyAppointments } : {}),
      ...(maxDelegationDepth !== undefined ? { maxDelegationDepth } : {}),
      agentOwner,
    },
    watches: c.watches ?? [],
    schedules: c.schedules ?? [],
    timeZone: c.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
    local: {
      principal: { id: c.local?.principal ?? effectiveOwners[0] ?? 'local:owner', labels: c.local?.labels ?? ['owner'] },
      session: localSession,
    },
    console: resolveConsole(c.console, registry, channelRegistry),
    host: c.host?.tokenFile !== undefined ? { tokenFile: path(c.host.tokenFile) } : {},
    backends,
    ...(c.models ? { models: modelsSection(c.models) } : {}),
    ...(c.contextWindows && Object.keys(c.contextWindows).length ? { contextWindows: { ...c.contextWindows } } : {}),
    ...(c.launchMaterial ? { launchMaterial: launchSection(c.launchMaterial) } : {}),
    ...(resolvedRules !== undefined ? { rules: resolvedRules } : {}),
    ...(legacyRules.length > 0 ? { legacyRules } : {}),
    ...(legacyRuleDeprecations !== undefined ? { legacyRuleDeprecations } : {}),
    ...(feed !== undefined ? { feed } : {}),
    ...(tenant ? { tenant: { name: tenant.name, local: tenant.local } } : {}),
    ...(tenants ? { tenants } : {}),
  };
  // After everything else, where the external MCP endpoint's settings were resolved before it was a
  // module: a file with several mistakes fails on the one it always did (the presets' resolved above).
  const modules = moduleSettings(switches, settings, provided);
  const fields = moduleRegistry.fields;
  for (const m of modules) {
    // Where a module's on/off was before it was a module (`policy.strangers`): what it is now (deprecated).
    const sw = fields.get(m.id)?.switch;
    if (sw !== undefined) {
      const keys = sw.path.split('.');
      const parent = keys.slice(0, -1).reduce<unknown>((o, k) => (o && typeof o === 'object' && !Array.isArray(o) ? (o as Record<string, unknown>)[k] : undefined), config);
      if (!parent || typeof parent !== 'object' || Array.isArray(parent)) throw new Error(`module ${m.id}: Config.${sw.path} is not in an object of the config`);
      (parent as Record<string, unknown>)[keys.at(-1)!] = m.enabled ? sw.on : sw.off;
    }
    const field = fields.get(m.id)?.config;
    if (field === undefined || !m.enabled || m.config === undefined) continue;
    if (Object.hasOwn(config, field) || ['table', 'modules', 'warnings', 'source'].includes(field)) throw new Error(`module ${m.id}: Config.${field} is one of the config's own fields`);
    (config as unknown as Record<string, unknown>)[field] = m.config;
  }
  return {
    ...config,
    ...(listed.length ? { modules } : {}),
    ...(c.modules ? { moduleEntries: entries } : {}),
    ...(warnings.length ? { warnings } : {}),
  };
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** A name the errors below may quote (a type or kind name, not a value that could be a secret). */
const quotable = (v: string) => (/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(v) ? ` ${JSON.stringify(v)}` : '');

/**
 * What a file that fails its schema uses of a module these registries do not have (CF-4): a
 * channel type, a harness kind, a config section, a console setting. Said after the schema's
 * errors, so a config written for modules the daemon lacks (one built with `coreRegistries`, an
 * embedder's own registries) fails naming them, not only the schema path.
 */
function unregistered(raw: unknown, schema: TObject, harnesses: HarnessRegistry, channels: ChannelRegistry): string[] {
  if (!isRecord(raw)) return [];
  const out: string[] = [];
  const listed = (names: string[]) => (names.length ? names.join(', ') : 'none');
  if (Array.isArray(raw.channels)) {
    raw.channels.forEach((e, i) => {
      const type = isRecord(e) ? e.type : undefined;
      if (typeof type === 'string' && !channels.get(type)) out.push(`channels[${i}].type: no channel module${quotable(type)} is registered (registered types: ${listed(channels.types)})`);
    });
  }
  const kinds = `registered kinds: ${listed(harnesses.kinds)}`;
  if (isRecord(raw.harnesses)) {
    for (const [name, e] of Object.entries(raw.harnesses)) {
      const use = isRecord(e) ? e.use : undefined;
      if (typeof use === 'string' && use !== 'module' && !harnesses.get(use)) out.push(`harnesses.${name}.use: no harness module${quotable(use)} is registered (${kinds}; or "module")`);
    }
  }
  if (isRecord(raw.harness)) {
    for (const [k, v] of Object.entries(raw.harness)) {
      const kind = k === 'use' ? v : k;
      if (typeof kind === 'string' && kind !== 'module' && !harnesses.get(kind)) out.push(`harness.${k}: no harness module${quotable(kind)} is registered (${kinds})`);
    }
  }
  for (const k of Object.keys(raw)) if (!Object.hasOwn(schema.properties, k)) out.push(`${k}: not a key of the config, and no registered module has a section of that name`);
  if (isRecord(raw.console)) {
    const settings = (consoleSchema(harnesses, channels) as unknown as TObject).properties;
    for (const k of Object.keys(raw.console)) if (!Object.hasOwn(settings, k)) out.push(`console.${k}: not a console setting, and no registered channel module adds one of that name`);
  }
  return out;
}

/** The value at a dotted path of the file (`policy.strangers`), if set. */
function at(raw: Record<string, unknown>, dotted: string): unknown {
  let cur: unknown = raw;
  for (const k of dotted.split('.')) {
    if (!cur || typeof cur !== 'object' || Array.isArray(cur) || !Object.hasOwn(cur, k)) return undefined;
    cur = (cur as Record<string, unknown>)[k];
  }
  return cur;
}

/**
 * Step 1 of the module lifecycle (core-slimming G6): every registered module, on or off, with its
 * settings. A module without a config section is on. One with a section: the section present is on
 * unless `enabled: false` (`resolve` gets the rest; a map of named entries, `ModuleConfig.entries`,
 * has no `enabled` and is on, `resolve` getting all of it); absent, the first of its `aliases` that
 * is set decides: on unless its `aliasEnabled` says false or, without one, the value is an object
 * with `enabled: false` (`resolve` gets the value as it is); with neither, `defaultEnabled`
 * (`resolve` gets `{}`). A module that is on and needs another (`module:<id>`) that is off fails
 * the config. Whether each is on is settled first, for all of them; then the ones that are on
 * resolve. `harnesses`: the configured instances a module's settings may name
 * (`ModuleResolveContext.harnesses`; default none).
 */
export function resolveModules(raw: Record<string, unknown>, registry: ModuleRegistry, env: Record<string, string | undefined>, path: (p: string) => string, harnesses: readonly string[] = []): ResolvedModule[] {
  const own = (Array.isArray(raw.modules) ? raw.modules : []) as ModuleFileEntry[];
  return moduleSettings(moduleSwitches(raw, listedModules(registry, own, own.map((e, i) => resolveModuleEntry(e, i, path)))), { raw, env, path, harnesses });
}

/** A module of a config: as registered, and for one a `modules` entry loaded, that entry. */
interface ListedModule {
  r: RegisteredModule;
  from?: { index: number; entry: ModuleFileEntry };
}

/**
 * The modules of a config, in registration order: the registry's (those no `modules` entry
 * loaded), then, in file order, the one each entry loaded (a module of the registry an entry
 * loaded is left out when the file has no entry naming its file and export: the entry was
 * removed). An entry whose module the registry lacks is not loaded (`resolveConfig` then checks
 * less of the file: the daemon needs it loaded to start).
 */
function listedModules(registry: ModuleRegistry, written: readonly ModuleFileEntry[], entries: readonly ModuleEntryRef[]): ListedModule[] {
  const out: ListedModule[] = registry.modules.filter((r) => !r.entry).map((r) => ({ r }));
  entries.forEach((e, index) => {
    const r = registry.fromEntry(e);
    if (r) out.push({ r, from: { index, entry: written[index]! } });
  });
  return out;
}

/** A module on or off, and, when on, what its `config.resolve` gets. */
interface ModuleSwitch {
  m: ModuleManifest<unknown>;
  id: string;
  enabled: boolean;
  value?: unknown;
  where?: string;
  alias?: string;
}

const entrySchemas = new WeakMap<ModuleManifest<unknown>, TSchema>();

/** What a `modules` entry's `config` is checked against: its section's schema (`enabled` and the module's own keys, closed, or a map of named entries). */
function entryConfigSchema(m: ModuleManifest<unknown>): TSchema {
  let s = entrySchemas.get(m);
  if (!s) entrySchemas.set(m, (s = sectionSchema(m.config ?? { schema: {} })));
  return s;
}

/** `resolveModules`, first half: every module on or off (and the `needs` between them). */
function moduleSwitches(raw: Record<string, unknown>, listed: readonly ListedModule[]): ModuleSwitch[] {
  const out: ModuleSwitch[] = [];
  for (const { r, from } of listed) {
    const m = r.manifest as ModuleManifest<unknown>;
    if (from) {
      // A module a `modules` entry loaded: the entry is its section (on unless `enabled: false`).
      const config = from.entry.config ?? {};
      const where = `modules[${from.index}].config`;
      const errs = errors(entryConfigSchema(m), config);
      if (errs.length) fail(`invalid config: ${errs.slice(0, 5).map((e) => `${where}${e}`).join('; ')}`);
      // A map of named entries has no `enabled`: all of it is the module's.
      if (m.config?.entries !== undefined) {
        out.push({ m, id: m.id, enabled: true, value: config, where });
        continue;
      }
      const { enabled: on, ...rest } = config as Record<string, unknown>;
      out.push(on === false ? { m, id: m.id, enabled: false } : { m, id: m.id, enabled: true, value: rest, where });
      continue;
    }
    const cfg = m.config;
    if (!cfg) {
      out.push({ m, id: m.id, enabled: true });
      continue;
    }
    const section = Object.hasOwn(raw, cfg.section) ? (raw[cfg.section] as Record<string, unknown>) : undefined;
    let value: unknown;
    let where = cfg.section;
    let alias: string | undefined;
    let enabled: boolean;
    if (section !== undefined && cfg.entries !== undefined) {
      // A map of named entries: present is on, and every name in it is an entry (none is `enabled`).
      enabled = true;
      value = section;
    } else if (section !== undefined) {
      const { enabled: on, ...rest } = section;
      enabled = on !== false;
      value = rest;
    } else {
      alias = cfg.aliases?.find((a) => at(raw, a) !== undefined);
      if (alias !== undefined) {
        value = at(raw, alias);
        where = alias;
        if (cfg.aliasEnabled) {
          const on: unknown = cfg.aliasEnabled(value, alias);
          if (typeof on !== 'boolean') fail(`module ${m.id}: config.aliasEnabled must return a boolean (got ${typeof on} for ${alias})`);
          enabled = on;
        } else enabled = !(value && typeof value === 'object' && !Array.isArray(value) && (value as { enabled?: unknown }).enabled === false);
      } else {
        enabled = cfg.defaultEnabled;
        value = {};
      }
    }
    out.push(enabled ? { m, id: m.id, enabled, value, where, ...(alias !== undefined ? { alias } : {}) } : { m, id: m.id, enabled });
  }
  const on = new Set(out.filter((x) => x.enabled).map((x) => x.id));
  for (const { r } of listed) {
    const m = r.manifest;
    if (!on.has(m.id)) continue;
    for (const n of m.needs ?? []) if (n.startsWith('module:') && !on.has(n.slice('module:'.length))) fail(`module ${m.id} needs module ${n.slice('module:'.length)}, which is off`);
  }
  return out;
}

/**
 * `resolveModules`, second half: the settings of the modules that are on, in registration order;
 * those of `done` as they resolved there (the presets', resolved before the agents).
 */
function moduleSettings(
  switches: readonly ModuleSwitch[],
  o: { raw: Record<string, unknown>; env: Record<string, string | undefined>; path: (p: string) => string; harnesses: readonly string[]; tenant?: TenantContext },
  done: readonly ResolvedModule[] = [],
): ResolvedModule[] {
  return switches.map((x): ResolvedModule => {
    const already = done.find((d) => d.id === x.id);
    if (already) return already;
    if (!x.enabled) return { id: x.id, enabled: false };
    // A module without settings (one a `modules` entry loaded too: its `config` may hold only `enabled`).
    const ownerBy = extractOwnerBy(x.value);
    if (!x.m.config) return { id: x.id, enabled: true, ...(ownerBy ? { ownerBy } : {}) };
    const config = x.m.config.resolve(x.value, {
      where: x.where!,
      ...(x.alias !== undefined ? { alias: x.alias } : {}),
      env: o.env,
      substitute: (v, w) => substituteEnv(v, o.env, w),
      path: tenantPath(o.tenant, x.where!, o.path),
      valueAt: (dotted) => structuredClone(at(o.raw, dotted)),
      harnesses: [...o.harnesses],
      fail: (msg) => fail(msg),
      ...(o.tenant ? { tenant: o.tenant } : {}),
    });
    return { id: x.id, enabled: true, config, ...(ownerBy ? { ownerBy } : {}) };
  });
}

/**
 * Extract `ownerBy` rules from the owner's raw module config BEFORE the module's own `resolve()`
 * runs (ID-10 amendment): only what the owner wrote in the config file counts; a module cannot
 * forge `ownerBy` at resolve time or runtime.
 */
function extractOwnerBy(raw: unknown): { tenant?: string; user?: string }[] | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const list = (raw as { ownerBy?: unknown }).ownerBy;
  if (!Array.isArray(list) || !list.length) return undefined;
  const out: { tenant?: string; user?: string }[] = [];
  for (const entry of list) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const e = entry as Record<string, unknown>;
    const tenant = typeof e.tenant === 'string' && e.tenant.length > 0 && e.tenant.length <= 256 ? e.tenant : undefined;
    const user = typeof e.user === 'string' && e.user.length > 0 && e.user.length <= 256 ? e.user : undefined;
    if (tenant === undefined && user === undefined) continue;
    out.push({ ...(tenant !== undefined ? { tenant } : {}), ...(user !== undefined ? { user } : {}) });
  }
  return out.length ? out : undefined;
}

/**
 * The module of a config that provides named run defaults (the registry lets one module claim
 * them), on or off, with its settings (`resolved`: what `moduleSettings` made of it). Its section
 * names what "none configured" says, unless a `modules` entry loaded it (its settings are the entry's).
 */
function runDefaultsProvider(listed: readonly ListedModule[], switches: readonly ModuleSwitch[], resolved: readonly ResolvedModule[]): RunDefaultsProvider | undefined {
  const x = switches.find((s) => s.m.runDefaults);
  if (!x) return undefined;
  const fromEntry = listed.some((l) => l.r.manifest.id === x.id && l.from);
  const section = !fromEntry ? x.m.config?.section : undefined;
  return { id: x.id, ...(section !== undefined ? { section } : {}), enabled: x.enabled, runDefaults: x.m.runDefaults!, config: resolved.find((m) => m.id === x.id)?.config };
}

/**
 * The model tools agents may list (`agents.<name>.tools`): the kernel's output and reach tools, then the modules' that
 * are on (the watch, live and topic tools are the built-in modules'), in that order; and whose tools are off.
 */
interface ToolCatalog {
  names: readonly string[];
  /** The tools of modules that are on and offer them by default (`ModuleToolDef.defaultOn`), in catalog order. */
  defaultOn: readonly string[];
  /** A tool of a registered module that is off → that module. */
  off: ReadonlyMap<string, string>;
  /** A `modules` entry is not loaded: its module's tools are unknown here, so a name not in `names` is taken as written (the daemon's start, which loads it, checks). */
  open?: boolean;
}

function toolCatalog(listed: readonly ListedModule[], modules: readonly { id: string; enabled: boolean }[], open = false): ToolCatalog {
  const on = new Set(modules.filter((x) => x.enabled).map((x) => x.id));
  const names: string[] = [...KERNEL_TOOL_NAMES];
  const defaultOn: string[] = [];
  const off = new Map<string, string>();
  for (const { r } of listed)
    for (const t of r.manifest.mcpTools ?? []) {
      if (!on.has(r.manifest.id)) off.set(t.name, r.manifest.id);
      else {
        names.push(t.name);
        if (t.defaultOn === true) defaultOn.push(t.name);
      }
    }
  return { names, defaultOn, off, ...(open ? { open } : {}) };
}

/**
 * The tools of an agent whose `tools` is unset: the top-level `outputTools` (every tool when true);
 * when that is false, the default-on tools of the modules that are on (`ModuleToolDef.defaultOn`),
 * alone, when there are any.
 */
function unsetTools(outputTools: boolean, catalog: ToolCatalog): Pick<AgentConfig, 'tools' | 'toolNames'> {
  if (outputTools || !catalog.defaultOn.length) return { tools: outputTools };
  return { tools: true, toolNames: [...catalog.defaultOn] };
}

/** Profiles every harness maps without configuration: a preset or `run.overrides` may name them on any instance. */
export const BUILTIN_PROFILES = ['bypass', 'restricted'] as const;

/** The synthesized agent of a config without `agents`: the default instance, bare route-key sessions. */
export const DEFAULT_AGENT = 'default';

/**
 * The agents. One naming a `preset` takes the harness instance, model and effort that the module
 * providing named run defaults gives for it (`runDefaults`), its own `model` / `effort` over them; a
 * name it does not give, or no such module (a build without the presets), fails, saying which.
 */
function validateRequestWaitPolicy(
  raw: RequestWaitPolicyConfig | undefined,
  where: string,
  parentExpireAfterMs: number,
): RequestWaitPolicyConfig | undefined {
  if (raw === undefined) return undefined;
  let expireAfterMs = parentExpireAfterMs;
  if (raw.expireAfterMs !== undefined) {
    if (!Number.isInteger(raw.expireAfterMs) || raw.expireAfterMs < MIN_REQUEST_EXPIRE_MS || raw.expireAfterMs > MAX_REQUEST_EXPIRE_MS) {
      fail(`${where}.expireAfterMs must be an integer between ${MIN_REQUEST_EXPIRE_MS} and ${MAX_REQUEST_EXPIRE_MS}`);
    }
    expireAfterMs = raw.expireAfterMs;
  }
  if (raw.remindAfterMs !== undefined) {
    let prev = 0;
    for (let i = 0; i < raw.remindAfterMs.length; i++) {
      const v = raw.remindAfterMs[i]!;
      if (!Number.isInteger(v) || v <= 0) {
        fail(`${where}.remindAfterMs[${i}] must be a positive integer`);
      }
      if (i > 0 && v <= prev) {
        fail(`${where}.remindAfterMs must be sorted strictly ascending (${prev} >= ${v})`);
      }
      if (v >= expireAfterMs) {
        fail(`${where}.remindAfterMs[${i}] (${v}) must be strictly less than expireAfterMs (${expireAfterMs})`);
      }
      prev = v;
    }
  }
  if (raw.questionDefaultAfterMs !== undefined) {
    if (
      !Number.isInteger(raw.questionDefaultAfterMs) ||
      raw.questionDefaultAfterMs < MIN_REQUEST_DEFAULT_MS ||
      raw.questionDefaultAfterMs >= expireAfterMs
    ) {
      fail(`${where}.questionDefaultAfterMs must be an integer in [${MIN_REQUEST_DEFAULT_MS}, ${expireAfterMs - 1}]`);
    }
  }
  return {
    ...(raw.remindAfterMs !== undefined ? { remindAfterMs: [...raw.remindAfterMs] } : {}),
    ...(raw.expireAfterMs !== undefined ? { expireAfterMs: raw.expireAfterMs } : {}),
    ...(raw.questionDefaultAfterMs !== undefined ? { questionDefaultAfterMs: raw.questionDefaultAfterMs } : {}),
  };
}

function validateMaxDelegationDepth(raw: number | undefined): number | undefined {
  if (raw === undefined) return undefined;
  if (!Number.isInteger(raw) || raw < MIN_DELEGATION_DEPTH || raw > MAX_DELEGATION_DEPTH) {
    fail(`policy.maxDelegationDepth must be an integer between ${MIN_DELEGATION_DEPTH} and ${MAX_DELEGATION_DEPTH}`);
  }
  return raw;
}

const ALLOWED_APPOINTMENT_KINDS = new Set<string>(['tool_approval', 'file_change', 'question', 'elicitation']);

function validateAppointments(
  raw: Static<typeof AppointmentEntrySection>[] | undefined,
  defaultAppointedBy: string,
): AppointmentConfig[] | undefined {
  if (raw === undefined) return undefined;
  const seenIds = new Set<string>();
  const out: AppointmentConfig[] = [];
  for (let i = 0; i < raw.length; i++) {
    const entry = raw[i]!;
    const where = `policy.appointments[${i}]`;
    if (!APPOINTMENT_ID_RE.test(entry.id)) {
      fail(`${where}.id: invalid appointment id ${JSON.stringify(entry.id)} (must match ${APPOINTMENT_ID_PATTERN})`);
    }
    if (seenIds.has(entry.id)) {
      fail(`${where}.id: duplicate appointment id ${JSON.stringify(entry.id)}`);
    }
    seenIds.add(entry.id);
    const delegateKey = entry.delegate?.sessionKey?.trim() ?? '';
    if (!delegateKey) fail(`${where}.delegate.sessionKey must be non-empty`);
    if (delegateKey.startsWith('run:')) {
      fail(`${where}.delegate.sessionKey: task run sessions ("run:*") cannot be appointed as delegates`);
    }
    const sessions = entry.scope.sessions?.map((s) => s.trim()).filter(Boolean);
    const agents = entry.scope.agents?.map((a) => a.trim()).filter(Boolean);
    if ((!sessions || sessions.length === 0) && (!agents || agents.length === 0)) {
      fail(`${where}.scope: at least one of scope.sessions or scope.agents must be non-empty`);
    }
    if (!Array.isArray(entry.scope.kinds) || entry.scope.kinds.length === 0) {
      fail(`${where}.scope.kinds must be a non-empty array`);
    }
    const kinds: AppointmentRequestKindType[] = [];
    for (const k of entry.scope.kinds) {
      if (!ALLOWED_APPOINTMENT_KINDS.has(k)) {
        fail(`${where}.scope.kinds: ${JSON.stringify(k)} is not allowed in appointments (permissions are always high-risk human-only)`);
      }
      if (!kinds.includes(k as AppointmentRequestKindType)) kinds.push(k as AppointmentRequestKindType);
    }
    const maxRisk = entry.scope.maxRisk ?? 'low';
    if (maxRisk !== 'low' && maxRisk !== 'medium') {
      fail(`${where}.scope.maxRisk must be "low" or "medium" (high-risk requests are strictly human-only)`);
    }
    const timeoutMs = entry.timeoutMs ?? DEFAULT_APPOINTMENT_TIMEOUT_MS;
    if (!Number.isInteger(timeoutMs) || timeoutMs < MIN_APPOINTMENT_TIMEOUT_MS || timeoutMs > MAX_APPOINTMENT_TIMEOUT_MS) {
      fail(`${where}.timeoutMs must be an integer between ${MIN_APPOINTMENT_TIMEOUT_MS} and ${MAX_APPOINTMENT_TIMEOUT_MS}`);
    }
    const appointedBy = entry.appointedBy?.trim() || defaultAppointedBy;
    out.push({
      id: entry.id,
      appointedBy,
      delegate: { sessionKey: delegateKey },
      scope: {
        ...(sessions && sessions.length > 0 ? { sessions } : {}),
        ...(agents && agents.length > 0 ? { agents } : {}),
        kinds,
        maxRisk,
      },
      timeoutMs,
      enabled: entry.enabled ?? true,
    });
  }
  return out;
}

function resolveAgents(
  c: ConfigFile,
  harnesses: Record<string, HarnessInstance>,
  runDefaults: NamedRuns,
  defaultHarness: string,
  outputTools: boolean,
  path: (p: string) => string,
  configDirKeys: readonly string[],
  catalog: ToolCatalog,
  defaultExpireAfterMs = DEFAULT_REQUEST_WAIT_POLICY.expireAfterMs,
): { agents: Record<string, AgentConfig>; defaultAgent: string | undefined } {
  if (!c.agents) {
    if (c.defaultAgent !== undefined && c.defaultAgent !== DEFAULT_AGENT) fail('`defaultAgent` needs `agents`');
    return { agents: { [DEFAULT_AGENT]: { name: DEFAULT_AGENT, harness: defaultHarness, mode: 'interactive', ...unsetTools(outputTools, catalog), configured: false } }, defaultAgent: DEFAULT_AGENT };
  }
  const agents: Record<string, AgentConfig> = {};
  for (const [name, a] of Object.entries(c.agents)) {
    const where = `agents.${name}`;
    if (!INSTANCE_NAME.test(name)) fail(`${where}: agent names are letters, digits, '.', '_' and '-' (at most 64)`);
    if ((a.harness === undefined) === (a.preset === undefined)) fail(`${where}: give either \`harness\` or \`preset\``);
    let preset: NamedRun | undefined;
    if (a.preset !== undefined) {
      preset = runDefaults.get(a.preset);
      if (!preset) fail(`${where}.preset: ${runDefaults.unknown(a.preset)}`);
    } else if (!harnesses[a.harness!]) fail(`${where}.harness: unknown harness instance ${JSON.stringify(a.harness)} (configured: ${Object.keys(harnesses).join(', ')})`);
    const model = a.model ?? preset?.model;
    const effort = a.effort ?? preset?.effort;
    let instructions: string | undefined;
    if (a.instructionsFile !== undefined) {
      const file = path(a.instructionsFile);
      try {
        instructions = readFileSync(file, 'utf8');
      } catch (e) {
        fail(`${where}.instructionsFile: cannot read ${file}: ${(e as NodeJS.ErrnoException).code ?? (e as Error).message}`);
      }
    }
    const sessionParams = a.sessionParams && resolveSessionParams(a.sessionParams, `${where}.sessionParams`, a.mode ?? 'interactive', path, configDirKeys);
    const agentRequests = validateRequestWaitPolicy(a.requests, `${where}.requests`, defaultExpireAfterMs);
    let toolNames: string[] | undefined;
    if (Array.isArray(a.tools)) {
      // `reply_appointed_request` was the token-based answer of an appointment; an agent answers with
      // `answer_request` now (decision 86). The old name keeps a config loading for one release.
      const tools = a.tools.map((t) => (t === 'reply_appointed_request' ? 'answer_request' : t));
      const optInSet = new Set<string>(OPT_IN_TOOL_NAMES);
      const unknown = catalog.open ? [] : tools.filter((t) => !catalog.names.includes(t) && !optInSet.has(t) && !catalog.off.has(t));
      if (unknown.length) fail(`${where}.tools: unknown tool ${unknown.map((t) => JSON.stringify(t)).join(', ')} (tools: ${catalog.names.join(', ')})`);
      const off = tools.find((t) => catalog.off.has(t));
      if (off !== undefined) fail(`${where}.tools: ${JSON.stringify(off)} is a tool of module ${catalog.off.get(off)}, which is off`);
      toolNames = [...new Set(tools)];
    }
    if (a.startupPolicy !== undefined) {
      const bad = badPaneStartupPolicy(a.startupPolicy);
      if (bad) fail(`${where}.startupPolicy: ${bad}`);
    }
    agents[name] = {
      name,
      harness: preset?.harness ?? a.harness!,
      ...(preset ? { preset: preset.name } : {}),
      ...(model !== undefined ? { model } : {}),
      ...(effort !== undefined ? { effort } : {}),
      ...(a.profile !== undefined ? { profile: a.profile } : {}),
      ...(preset?.profile !== undefined ? { presetProfile: preset.profile } : {}),
      ...(a.cwd !== undefined ? { cwd: path(a.cwd) } : {}),
      mode: a.mode ?? 'interactive',
      ...(toolNames ? { tools: toolNames.length > 0, ...(toolNames.length ? { toolNames } : {}) } : a.tools !== undefined ? { tools: a.tools as boolean } : unsetTools(outputTools, catalog)),
      ...(instructions !== undefined ? { instructions } : {}),
      ...(sessionParams ? { sessionParams } : {}),
      ...(a.paneServer ? { paneServer: a.paneServer } : {}),
      ...(agentRequests !== undefined ? { requests: agentRequests } : {}),
      ...(a.startupPolicy !== undefined ? { startupPolicy: { ...a.startupPolicy, ...(a.startupPolicy.trustRoots ? { trustRoots: [...a.startupPolicy.trustRoots] } : {}) } } : {}),
      configured: true,
    };
  }
  if (c.defaultAgent !== undefined) {
    const d = agents[c.defaultAgent];
    if (!d) fail(`defaultAgent ${JSON.stringify(c.defaultAgent)} is not one of the agents (${Object.keys(agents).join(', ')})`);
    if (d.mode === 'task') fail(`defaultAgent ${JSON.stringify(c.defaultAgent)} is a task agent; task agents only run through run.start`);
  }
  return { agents, defaultAgent: c.defaultAgent ?? Object.values(agents).find((a) => a.mode === 'interactive')?.name };
}

function resolveSessionParams(p: NonNullable<AgentEntry['sessionParams']>, where: string, mode: 'interactive' | 'task', path: (p: string) => string, configDirKeys: readonly string[]): SessionParams {
  if (mode === 'task') fail(`${where}: task agents take their cwd and env per run (run.start), not sessionParams`);
  for (const k of p.envKeys) {
    if (!VAR_NAME.test(k)) fail(`${where}.envKeys: ${JSON.stringify(k)} is not a variable name`);
    if (k.startsWith('AGENTS_IO_')) fail(`${where}.envKeys: ${k}: AGENTS_IO_* variables are the daemon's own`);
  }
  const envPathRoots: Record<string, string[]> = {};
  for (const [k, roots] of Object.entries(p.envPathRoots ?? {})) {
    if (!p.envKeys.includes(k)) fail(`${where}.envPathRoots.${k}: not in envKeys`);
    if (!roots.length) fail(`${where}.envPathRoots.${k}: needs at least one root`);
    envPathRoots[k] = roots.map(path);
  }
  // Each harness kind's config-dir variables (`HarnessModule.defaults.configDirEnv`).
  for (const k of configDirKeys) {
    if (p.envKeys.includes(k) && !envPathRoots[k]) fail(`${where}: ${k} is in envKeys, so envPathRoots.${k} must say under which roots its value may point`);
  }
  const grant = (k: 'machines' | 'models') => (p[k] === undefined ? {} : { [k]: p[k] === '*' ? '*' : [...new Set(p[k])] });
  return { cwdRoots: p.cwdRoots.map(path), envKeys: [...p.envKeys], envPathRoots, ...grant('machines'), ...grant('models'), ...(p.panes === true ? { panes: true } : {}) };
}

type AgentEntry = Static<typeof AgentEntry>;

/** Router view of an agent: the default agent keeps bare route-key sessions and the local session as `main`. */
export function agentSpec(a: AgentConfig, c: Pick<Config, 'defaultAgent' | 'local'>): AgentSpec {
  return a.name === c.defaultAgent ? { name: a.name, mode: a.mode, mainSession: c.local.session, sessionPrefix: '' } : { name: a.name, mode: a.mode };
}

/**
 * The local table routing uses: `bindings` when given, else the owners default
 * table for the default agent; identities are the owners' entries plus the
 * config's (which win for the same channel identity).
 */
export function configTable(c: Pick<Config, 'defaultAgent' | 'identities' | 'table' | 'policy'>): BindingTable | undefined {
  const extra = new Set(c.identities.map((e) => `${e.channel}:${e.channelUserId}`));
  const identities = [...ownerIdentities(c.policy.owners).filter((e) => !extra.has(`${e.channel}:${e.channelUserId}`)), ...c.identities];
  if (c.table) return { ...c.table, identities };
  if (c.defaultAgent === undefined) return identities.length ? { version: 'config', bindings: [], identities } : undefined;
  return { ...ownersTable({ owners: [], agent: c.defaultAgent, ...(c.policy.ownerSessionKey ? { ownerSessionKey: c.policy.ownerSessionKey } : {}) }), identities };
}

/** `backends`: ids are checked (they become consumer names and operation id prefixes), registered routes must name all three fields. */
const DEFAULT_FEED_WHEN: readonly FeedRouteCategory[] = ['request', 'failed', 'letter', 'finished'];
const FEED_CONTROL_RE = /[\x00-\x1f\x7f]/;

function resolveRules(
  raw: readonly IoRuleDraft[] | undefined,
  env: Record<string, string | undefined>,
  defaultCreatedBy: string,
): IoRule[] | undefined {
  if (raw === undefined) return undefined;
  const seenIds = new Set<string>();
  const out: IoRule[] = [];
  const now = Date.now();
  for (let i = 0; i < raw.length; i++) {
    const where = `rules[${i}]`;
    const res = validateRuleDraft(raw[i]!, {
      requireId: true,
      now,
      existingIds: seenIds,
      resolveEnv: (val, field) => substituteEnv(val, env, `${where}.${field}`) as string,
    });
    if (!res.ok) {
      const msg =
        res.message.startsWith(`${where}.`) || res.message.startsWith(`${where}:`) ? res.message : `${where}: ${res.message}`;
      fail(msg);
    }
    const v = res.value;
    seenIds.add(v.id);
    out.push({
      id: v.id,
      ...(v.label !== undefined ? { label: v.label } : {}),
      enabled: v.enabled,
      priority: v.priority,
      on: v.on,
      ...(v.when !== undefined ? { when: v.when } : {}),
      steps: v.steps,
      source: 'config',
      createdBy: defaultCreatedBy,
      createdAt: 0,
      ...(v.expiresAt !== undefined ? { expiresAt: v.expiresAt } : {}),
    });
  }
  return out;
}

function resolveFeed(raw: NonNullable<ConfigFile['feed']>, env: Record<string, string | undefined>): FeedConfig {
  const routes: FeedRouteRule[] = [];
  const seenIds = new Set<string>();
  for (const [i, r] of (raw.routes ?? []).entries()) {
    const where = `feed.routes[${i}]`;
    const ch = r.to.channel;
    if (!ch || !ch.trim() || /[\s\x00-\x1f\x7f]/.test(ch)) {
      fail(`${where}.to.channel must be a valid non-empty channel id`);
    }
    if (CORE_CHANNEL_IDS.includes(ch)) {
      fail(`${where}.to.channel ${JSON.stringify(ch)} is a reserved core channel id`);
    }
    const id = r.id ?? `r${i}`;
    if (seenIds.has(id)) {
      fail(`${where}.id ${JSON.stringify(id)} is duplicated`);
    }
    seenIds.add(id);
    if (r.label !== undefined && (r.label.length < 1 || r.label.length > 64 || FEED_CONTROL_RE.test(r.label))) {
      fail(`${where}.label must be 1..64 characters without control characters`);
    }
    const resolveToField = (val: string | undefined, key: 'account' | 'conversationId' | 'threadId'): string | undefined => {
      if (val === undefined) return undefined;
      const resolved = substituteEnv(val, env, `${where}.to.${key}`) as string;
      if (!resolved) fail(`${where}.to.${key} must be a non-empty string`);
      return resolved;
    };
    const account = resolveToField(r.to.account, 'account');
    const conversationId = resolveToField(r.to.conversationId, 'conversationId');
    const threadId = resolveToField(r.to.threadId, 'threadId');
    routes.push({
      id,
      when: r.when ? [...new Set(r.when)] : [...DEFAULT_FEED_WHEN],
      ...(r.agents !== undefined ? { agents: [...r.agents] } : {}),
      to: {
        channel: ch,
        ...(account !== undefined ? { account } : {}),
        ...(conversationId !== undefined ? { conversationId } : {}),
        ...(threadId !== undefined ? { threadId } : {}),
      },
      ...(r.label !== undefined ? { label: r.label } : {}),
      push: r.push ?? 'immediate',
      enabled: r.enabled ?? true,
    });
  }
  return { routes };
}

function resolveBackends(file: ConfigFile['backends']): Record<string, BackendConfig> {
  const out: Record<string, BackendConfig> = {};
  for (const [id, b] of Object.entries(file ?? {})) {
    if (!BACKEND_ID.test(id)) fail(`backends: id ${JSON.stringify(id)} must match ${BACKEND_ID.source}`);
    const routes = (b.routes ?? []).map((r, i) => {
      for (const k of ['channel', 'account', 'conversationId'] as const) if (!r[k]) fail(`backends.${id}.routes[${i}]: ${k} is empty`);
      return { channel: r.channel, account: r.account, conversationId: r.conversationId };
    });
    out[id] = { id, ...(b.note !== undefined ? { note: b.note } : {}), routes, history: b.history ?? false, scopes: b.scopes ?? false, overview: b.overview ?? false, intakeOnly: b.intakeOnly ?? false };
  }
  return out;
}

/** Check the table at load: rule targets exist and are interactive (task agents can not be targets), digests have periods, no identity conflicts. */
function checkTable(o: {
  agents: Record<string, AgentConfig>;
  defaultAgent: string | undefined;
  owners: string[];
  identities: IdentityEntry[];
  table: BindingTable | undefined;
  ownerSessionKey: string | undefined;
  localSession: string;
  /** Ids a rule's `to` may name. */
  backends: string[];
}): void {
  let table: BindingTable | undefined;
  try {
    const blank = blankSessionKeyField({ table: o.table }, 'bindings.put');
    if (blank) fail(`${blank} must not be empty or blank`);
    checkIdentities(o.identities);
    table = configTable({
      defaultAgent: o.defaultAgent,
      identities: o.identities,
      ...(o.table ? { table: o.table } : {}),
      policy: { owners: o.owners, ...(o.ownerSessionKey ? { ownerSessionKey: o.ownerSessionKey } : {}) } as Config['policy'],
    });
  } catch (e) {
    fail(`identities: ${(e as Error).message}`);
  }
  if (!table) return;
  const at = { defaultAgent: o.defaultAgent, local: { principal: { id: '', labels: [] }, session: o.localSession } };
  try {
    new Router({ agents: Object.values(o.agents).map((a) => agentSpec(a, at)), ...(o.defaultAgent ? { defaultAgent: o.defaultAgent } : {}), config: table, backends: o.backends }).close();
  } catch (e) {
    if (e instanceof RouterError) fail(`bindings: ${e.message}`);
    throw e;
  }
}

/** The instance the default policy plans. */
export function defaultInstance(c: Config): HarnessInstance {
  return c.harnesses[c.defaultHarness]!;
}

/** `c` with its default instance replaced. */
export function withDefaultInstance(c: Config, i: HarnessInstance): Config {
  return { ...c, harnesses: { ...c.harnesses, [c.defaultHarness]: i } };
}

type Section = { run?: { model?: string; effort?: string }; profiles?: Record<string, Record<string, unknown>>; options?: Record<string, unknown>; contextWindow?: number };

/**
 * The name and kind of the one instance of a config resolved with no harness kind registered that
 * configures no harness (a kernel with no modules, `coreRegistries`): it stands for the adapter the
 * embedder passes the gateway (`GatewayOptions.harness` or `buildHarness`), which builds nothing
 * for it. Its run has no model (the embedder's adapter decides); it has no launch, env or profiles.
 */
export const EMBEDDED_HARNESS = 'embedded';

function resolveHarnesses(c: ConfigFile, ctx: ResolveContext, path: (p: string) => string, registry: HarnessRegistry, slotDir?: string): { harnesses: Record<string, HarnessInstance>; defaultHarness: string } {
  const env = ctx.env;
  if (c.harness && c.harnesses) fail('use either `harnesses` (named instances) or the older `harness` block, not both');
  const out: Record<string, HarnessInstance> = {};
  let def: string;
  if (c.harnesses) {
    const names = Object.keys(c.harnesses);
    if (!names.length) fail('`harnesses` is empty');
    for (const name of names) out[name] = resolveInstance(name, c.harnesses[name], env, path, registry, slotDir);
    def = c.defaultHarness ?? names[0]!;
    if (!out[def]) fail(`defaultHarness ${JSON.stringify(def)} is not one of the harnesses (${names.join(', ')})`);
  } else {
    if (c.defaultHarness) fail('`defaultHarness` needs `harnesses`');
    // Older form: one instance per present section, named after its kind, with the
    // harness-ish `.env.live` keys (the kinds' `legacy.envPrefixes`, proxies) passed through as before.
    const block = (c.harness ?? {}) as Record<string, unknown> & { use?: string };
    const prefixes = registry.modules.flatMap((m) => m.legacy?.envPrefixes ?? []);
    const legacyEnv = Object.fromEntries(Object.entries(ctx.fileEnv ?? {}).filter(([k]) => PROXY_ENV.test(k) || prefixes.some((x) => k.startsWith(x))));
    // With no kind registered (the file schema then admits no `use` and no section), the embedder's adapter.
    def = block.use ?? registry.defaultKind ?? EMBEDDED_HARNESS;
    if (registry.defaultKind === undefined) out[def] = { ...base(def, undefined, {}), env: {}, kind: def, launch: undefined };
    for (const m of registry.modules) {
      const sec = block[m.kind] as (Section & Record<string, unknown>) | undefined;
      if (!sec && def !== m.kind) continue;
      out[m.kind] = m.legacy
        ? { ...base(m.kind, m, sec ?? {}), env: legacyEnv, kind: m.kind, launch: m.legacy.resolve(sec ?? {}, { name: m.kind, where: `harness.${m.kind}`, path, fail }) }
        : { ...resolveInstance(m.kind, { use: m.kind }, env, path, registry), env: legacyEnv };
    }
  }

  // --harness: an instance name, or a kind (its first instance, else one with defaults).
  const pick = ctx.harness;
  if (pick !== undefined && !out[pick]) {
    const kind = registry.get(pick) ? pick : undefined;
    if (!kind) fail(`unknown harness instance ${JSON.stringify(pick)} (configured: ${Object.keys(out).join(', ')})`);
    const first = Object.values(out).find((i) => i.kind === kind);
    if (first) def = first.name;
    else {
      out[kind] = resolveInstance(kind, { use: kind }, env, path, registry);
      def = kind;
    }
  } else if (pick !== undefined) def = pick;

  // Env model override applies to the default instance only (other instances may target other providers).
  const d = out[def]!;
  const modelEnv = registry.get(d.kind)?.defaults?.modelEnv;
  const envModel = modelEnv !== undefined ? env[modelEnv] : undefined;
  if (envModel) d.run = { ...d.run, model: envModel };

  // Rules across one kind's instances (e.g. two codex instances never share a stateDir).
  for (const m of registry.modules) {
    const broken = m.checkAll?.(Object.values(out).filter((i) => i.kind === m.kind).map((i) => ({ name: i.name, launch: i.launch })));
    if (broken) fail(broken);
  }
  for (const i of Object.values(out)) launchAlias(i, i.kind === 'module' ? 'module' : registry.launchAlias(i.kind));
  return { harnesses: out, defaultHarness: def };
}

/**
 * Deprecated, for one release: `i[field]` reads and writes `i.launch` (hosts written before `launch`
 * read `claude` / `codex` / `module`, and set one before `buildHarness`). Not enumerable, so copies
 * and JSON show `launch` only.
 */
function launchAlias(i: HarnessInstance, field: string | undefined): void {
  if (!field) return;
  Object.defineProperty(i, field, {
    get(this: HarnessInstance) {
      return this.launch;
    },
    set(this: HarnessInstance, v: unknown) {
      this.launch = v;
    },
    enumerable: false,
    configurable: true,
  });
}

/** An instance's name, RunSpec defaults (the kind's default model), profiles and options. */
function base(name: string, kind: HarnessModule | undefined, sec: Section) {
  return {
    name,
    run: { harness: name, model: sec.run?.model ?? kind?.defaults?.model ?? '', ...(sec.run?.effort ? { effort: sec.run.effort } : {}) },
    profiles: sec.profiles ?? {},
    options: sec.options ?? {},
    ...(sec.contextWindow !== undefined ? { contextWindow: sec.contextWindow } : {}),
  };
}

function resolveInstance(name: string, raw: unknown, env: Record<string, string | undefined>, path: (p: string) => string, registry: HarnessRegistry, slotDir?: string): HarnessInstance {
  const where = `harnesses.${name}`;
  if (!INSTANCE_NAME.test(name)) fail(`${where}: instance names are letters, digits, '.', '_' and '-' (at most 64)`);
  const use = (raw as { use: string }).use;
  // `use` is a registered kind or `module` (the file schema says so).
  const kind = use === 'module' ? undefined : registry.get(use);
  const errs = errors(kind ? instanceSchema(kind) : ModuleInstance, raw);
  if (errs.length) fail(`invalid config: ${errs.slice(0, 5).map((e) => `${where}${e}`).join('; ')}`);
  // A missing "env:NAME" makes only this instance unusable (reported when it is built), not the whole config.
  let unavailable: string | undefined;
  const sub = <T>(v: T, key: string): T => {
    try {
      return substituteEnv(v, env, `${where}.${key}`) as T;
    } catch (e) {
      unavailable ??= (e as Error).message;
      return v;
    }
  };
  const envOut: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries((raw as { env?: Record<string, string | null> }).env ?? {})) {
    if (!VAR_NAME.test(k)) fail(`${where}.env: ${JSON.stringify(k)} is not a variable name`);
    envOut[k] = v === null ? undefined : sub(v, `env.${k}`);
  }
  // "env:NAME" in settings that end up on the child's command line (codex `-c`, claude
  // `--mcp-config` / `--settings`, readable by other local users via ps) never becomes the
  // value there: the value goes into the child's environment and the setting names the variable.
  // The kind's module decides which of its settings those are (`HarnessModule.resolve`).
  const secrets: HarnessChildSecrets = {
    value: (name, at) => {
      if (!VAR_NAME.test(name)) fail(`${at}: ${JSON.stringify(name)} is not a variable name`);
      const v = env[name];
      if (v === undefined) unavailable ??= `${at}: environment variable ${name} is not set`;
      return v;
    },
    toChild: (k, v, at) => {
      if (k in envOut && envOut[k] !== v) fail(`${where}: env.${k} and ${at} set ${k} differently; use one`);
      envOut[k] = v;
    },
  };
  let credentials: HarnessCredentials | undefined;
  const rawCredentials = (raw as { credentials?: unknown }).credentials;
  if (rawCredentials !== undefined) {
    if ((raw as { mode?: unknown }).mode === 'observe') {
      fail(`${where}.credentials: credential proxy cannot be enabled on mode "observe" instances`);
    }
    try {
      const validated = validateCredentialsConfig(rawCredentials);
      credentials = {
        ...validated,
        ...(validated.storeDir !== undefined ? { storeDir: path(validated.storeDir) } : {}),
      };
    } catch (e) {
      fail(`${where}.credentials: ${(e as Error).message}`);
    }
  }
  const common = {
    ...base(name, kind, raw as Section),
    env: envOut,
    ...((raw as { cwd?: string }).cwd ? { cwd: path((raw as { cwd: string }).cwd) } : {}),
    ...(credentials !== undefined ? { credentials } : {}),
  };
  if (!kind) {
    const x = raw as Static<typeof ModuleInstance>;
    const spec = x.module;
    const rel = spec.startsWith('.') || spec.startsWith('~') || isAbsolute(spec);
    const r = resolveModuleFile(spec, rel ? path(spec) : undefined, path('.'), slotDir);
    if ('error' in r) fail(`${where}.module: ${r.error}`);
    const module: ModuleLaunch = { file: r.file, ...(x.export ? { export: x.export } : {}), ...(x.config !== undefined ? { config: sub(x.config, 'config') } : {}) };
    return { ...common, kind: 'module', launch: module, ...(unavailable ? { unavailable } : {}) };
  }
  const rctx: HarnessResolveContext = { name, where, env: envOut, path, secrets, fail };
  const r: { launch: unknown; unavailable?: string } = kind.resolve ? kind.resolve(raw as Record<string, unknown>, rctx) : { launch: raw };
  unavailable ??= r.unavailable;
  return { ...common, kind: kind.kind, launch: r.launch, ...(unavailable ? { unavailable } : {}) };
}

export const VAR_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/**
 * Every channel entry, resolved by its type's module (`ChannelModule.resolve`, in config order),
 * then each type's rules across its entries (`validateAll`, in registration order): e.g. the
 * lark-bot rules of decision 8, and one bridge program per channel id.
 */
function resolveChannels(written: readonly ChannelEntry[], env: Record<string, string | undefined>, path: (p: string) => string, warnings: string[], registry: ChannelRegistry, tenant?: TenantContext, slotDir?: string): ResolvedChannel[] {
  const substitute = (v: unknown, where: string) => substituteEnv(v, env, where);
  // CF-4: the composition root's implicit entries (`ChannelRegistryOptions.implicit`), after the written
  // ones, for each type no written entry names; never in a tenant not trusted like the operator unless
  // its type is tenantSafe (TN-3).
  const implicit = registry
    .implicitEntries()
    .filter((e) => !written.some((w) => w.type === e.type) && (!tenant || tenant.local || registry.get(e.type)?.tenantSafe === true))
    .map((e) => e as ChannelEntry);
  const entries = [...written, ...implicit];
  const out = entries.map((ch, index): ResolvedChannel => {
    // The file schema admits only registered types.
    const m = registry.get(ch.type)!;
    const where = index < written.length ? `channels[${index}]` : `the implicit ${ch.type} channel`;
    const ctx: ChannelResolveContext = { index, where, env, substitute, path: tenantPath(tenant, where, path), fail, ...(tenant ? { tenant } : {}) };
    setChannelResolveSlotDir(ctx, slotDir);
    // The host's keys stay as written (its `evidence` grant above all, ID-3 / ID-4): only the type's own keys come from its module.
    const own = Object.entries((m.resolve(ch, ctx) ?? {}) as Record<string, unknown>).filter(([k]) => !HOST_CHANNEL_KEYS.has(k));
    return { ...ch, ...Object.fromEntries(own), account: ch.account ?? 'default' } as ResolvedChannel;
  });
  const vctx: ChannelValidateContext = { reservedIds: registry.reservedIds, fail, warn: (msg) => void warnings.push(msg) };
  for (const m of registry.modules) {
    if (!m.validateAll) continue;
    m.validateAll(entries.flatMap((entry, index) => (entry.type === m.type ? [{ index, entry, resolved: out[index]! }] : [])), vctx);
  }
  if (tenant && !tenant.local) {
    for (let index = 0; index < written.length; index++) {
      const ch = out[index]!;
      const meta = tenantChannelModuleMeta(registry.get(ch.type));
      if (meta && !meta.allowUnclaimed && !registry.platformAccount(ch)) {
        fail(`channels[${index}]: deployment-installed module channel ${JSON.stringify(ch.type)} has no platformAccount (TN-6: configure platformAccount/accountFields or set allowUnclaimed: true)`);
      }
    }
  }
  for (const c of out.slice(written.length)) IMPLICIT.add(c);
  return out;
}

/** Replace every string `"env:NAME"` with the variable's value; a missing variable is an error naming it. */
export function substituteEnv(v: unknown, env: Record<string, string | undefined>, where: string): unknown {
  if (typeof v === 'string' && v.startsWith('env:')) {
    const name = v.slice(4);
    return env[name] ?? fail(`${where}: environment variable ${name} is not set`);
  }
  if (Array.isArray(v)) return v.map((x, i) => substituteEnv(x, env, `${where}[${i}]`));
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, substituteEnv(x, env, `${where}.${k}`)]));
  return v;
}

function fail(msg: string): never {
  throw new ConfigError(msg);
}

/** `sessionRetention` as the host runs it: each duration in ms (0: that rule off; `enabled: false`: both). */
export function resolveSessionRetention(r: { enabled?: boolean; deadAfterMinutes?: number; endedAfterDays?: number; keep?: string[]; manualOwnerSessions?: boolean } | undefined): NonNullable<Config['sessionRetention']> {
  const on = r?.enabled !== false;
  return {
    deadAfterMs: on ? Math.round((r?.deadAfterMinutes ?? DEFAULT_SESSION_DEAD_AFTER_MINUTES) * 60_000) : 0,
    endedAfterMs: on ? Math.round((r?.endedAfterDays ?? DEFAULT_SESSION_ENDED_AFTER_DAYS) * 86_400_000) : 0,
    ...(r?.manualOwnerSessions ? { manualOwnerSessions: true } : {}),
    keep: [...new Set(r?.keep ?? [])],
  };
}

/** A session dead at its start (its harness gone, no turn completed) is archived this long after its last event. */
export const DEFAULT_SESSION_DEAD_AFTER_MINUTES = 10;
/** A session ended (its harness gone, nothing waiting on it) is archived this long after its last event. */
export const DEFAULT_SESSION_ENDED_AFTER_DAYS = 3;
