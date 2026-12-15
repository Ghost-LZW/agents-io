import type { TObject } from '@sinclair/typebox';
import type { AdminContribution } from './admin-module.js';
import type { BodyOf, SessionEvent } from './events.js';
import type { HarnessAdapter, HarnessFactoryInit } from './harness.js';
import type { KernelDatabase } from './module.js';
import type { LaunchMaterialSupport } from './launch-material.js';
import type { Decision } from './requests.js';
import type { HarnessSettingsSchema } from './harness-settings.js';

/*
 * A harness kind as a module (core-slimming G3): its config shape, defaults and construction,
 * registered by the host's composition root (the daemon's `bundle.ts` registers Claude Code and
 * Codex). The host knows a kind only through this; built-in kinds and a third party's alike.
 */

/**
 * The static members of `HarnessAdapter` (`displayName`, `compact`, `modes`, `ownerProfileSwitch`,
 * `ephemeralOpen`, `adopts`, `sessionEnv`, `attach`, `modelLaunch`, `modelArgs`): what an adapter declares without starting anything.
 */
export type HarnessDeclarations = Pick<HarnessAdapter, 'displayName' | 'compact' | 'modes' | 'ownerProfileSwitch' | 'ephemeralOpen' | 'adopts' | 'sessionEnv' | 'attach' | 'modelLaunch' | 'modelArgs'>;

/** `HarnessDeclarations`' members, in one order (as a bridged harness's program declares them in its hello, `ProbeResult.declares`). */
export const HARNESS_DECLARATION_KEYS = ['displayName', 'compact', 'modes', 'ownerProfileSwitch', 'ephemeralOpen', 'adopts', 'attach', 'sessionEnv', 'modelLaunch', 'modelArgs'] as const satisfies readonly (keyof HarnessDeclarations)[];

/**
 * A command a harness kind adds to the host's CLI (`HarnessModule.cli`): `argv` is what follows
 * its name, `env` the process's environment; it answers the exit code. Such commands are for the
 * kind's own processes to start (a terminal's helper, `TakeoverServices.cli`), not for people: the
 * CLI's help does not list them.
 */
export type HarnessCliCommand = (o: { argv: readonly string[]; env: Readonly<Record<string, string | undefined>> }) => Promise<number>;

/**
 * How an instance hands `"env:NAME"` values to its harness's child process: a setting that ends
 * up on the child's command line (readable by other local users via `ps`) never gets the value
 * itself; the value goes into the child's environment and the setting names the variable.
 */
export interface HarnessChildSecrets {
  /** The variable's value; `undefined` when it is not set (the instance is then unavailable, naming it). `at` is where it was named. */
  value(name: string, at: string): string | undefined;
  /** Put `k=v` into the child's environment (a config error when the instance's `env` sets `k` differently). */
  toChild(k: string, v: string, at: string): void;
}

/** What `HarnessModule.resolve` gets besides the entry. */
export interface HarnessResolveContext {
  /** The instance name (`harnesses.<name>`; for the older `harness` block, the kind). */
  name: string;
  /** Where the entry is, for messages (`harnesses.<name>`). */
  where: string;
  /**
   * The instance's environment so far (its `env`, `"env:NAME"` substituted; `undefined` removes a
   * variable), read-only: `secrets.toChild` adds to it. SECRET: never put a value in a message.
   */
  env: Readonly<Record<string, string | undefined>>;
  /** A path from the config: `~` is the home directory, a relative one is relative to the config file. */
  path(p: string): string;
  secrets: HarnessChildSecrets;
  /** Fail the config with this message. Messages name keys and variables, never values. */
  fail(msg: string): never;
}

/** What `HarnessModule.legacy.resolve` gets: the older block has no `env` and no `"env:NAME"` values. */
export type HarnessLegacyContext = Pick<HarnessResolveContext, 'name' | 'where' | 'path' | 'fail'>;

/**
 * What `HarnessModule.create` gets: the factory's init (`HarnessFactoryInit`), with what the host
 * resolved for the instance. `config` is a `use: "module"` entry's; a registered kind's instance
 * gets `undefined` there (its settings are `launch`).
 */
export interface HarnessModuleInit<L = unknown> extends HarnessFactoryInit {
  /** What `resolve` made of the instance's entry (a `use: "module"` entry's descriptor: its `config`). */
  launch: L;
  /** The instance's environment over the host's (`undefined` removes a variable). SECRET: never log values. */
  env: Readonly<Record<string, string | undefined>>;
  /** The instance's `profiles`: profile name → harness-native settings. */
  profiles: Readonly<Record<string, Record<string, unknown>>>;
  /** What the host hands a kind that declares `needsKernel`; absent for every other kind. */
  kernel?: HarnessKernel;
}

/** Content fingerprint of a `request.opened` body used to confirm a re-offer is the same request (RQ-1, RS-7). */
export interface HarnessRequestFingerprint {
  kind: BodyOf<'request.opened'>['kind'];
  title: string;
  inputPreview?: string;
  questionsJson?: string;
  allowedDecisionsJson: string;
  allowAlways: boolean;
  requireHuman?: true;
  itemId?: string;
}

/** Indexed O(1) view of a session's turns and requests exposed by `HarnessKernel.turnView`. */
export interface HarnessTurnView {
  /** The log holds this turn's `turn.started` or `turn.adopted`. */
  opened(turnId: string): boolean;
  /** The status of this turn's `turn.completed` in the log, if it has one. */
  settled(turnId: string): string | undefined;
  /** A non-`o:` host turn in the log carries this `nativeTurnId`. */
  nativeTurn(nativeTurnId: string): boolean;
  /** The currently active unsettled turn id in the log, if any. */
  activeTurn(): string | undefined;
  /** The currently open turn (`turnId` and `inputIds`) in the log, if any. */
  openTurn(): { turnId: string; inputIds: string[] } | undefined;
  /** The logged resolution of `(turnId, requestId)`, if `request.resolved` already exists for that turn. */
  resolvedRequest(requestId: string, turnId?: string): { decision: Decision | null; fingerprint?: HarnessRequestFingerprint } | undefined;
  /** Requests currently open in the log (not resolved and whose turn is not settled). */
  openRequests(): Array<{ requestId: string; turnId?: string; audience?: SessionEvent['audience']; seq?: number; requireHuman?: true }>;
}

/**
 * The host's records a harness kind that declares `HarnessModule.needsKernel` reaches (a harness on
 * another machine, docs/design/host-executor §12.2): the session log's database, so what the adapter
 * records commits in the same transaction as the log rows it goes with (`HarnessSession.prepareTurn`),
 * and a synchronous read of a session's log, so the adapter can check what the log already holds.
 * Usable from `create` on, also before the host's feature modules start.
 */
export interface HarnessKernel {
  /**
   * The session log's database, shared with the host and its feature modules (the same object their
   * `KernelContext.db` is): name tables `module_<id>_…` and create them on first use. Never read or
   * change another's tables.
   */
  readonly db: KernelDatabase;
  /** A session's durable log events with `seq > fromSeq` (default 0), oldest first. */
  events(sessionKey: string, fromSeq?: number): SessionEvent[];
  /** Last durable seq of `sessionKey` (0 when empty). Optional O(1) fast path over `events()`. */
  head?(sessionKey: string): number;
  /** Optional O(1) indexed turn/request view for `sessionKey`, avoiding full-session `events(key, 0)` scans. */
  turnView?(sessionKey: string): HarnessTurnView;
  /**
   * Whether the feature module `id` is on in this daemon's config (set up, whether or not it has
   * started or is stopping): a kind whose instances need a companion module (`remote` needs
   * `executors`) tells "not configured" from "not started yet". Absent: not known (an embedder's kernel).
   */
  moduleOn?(id: string): boolean;
}

/** Where a harness kind looks for user-level skills (`defaults.skillDirs`). */
export interface SkillDirSpec {
  /** Environment variables pointing to the harness's config dir. */
  readonly env?: readonly string[];
  /** Default config dirs to check when already present on disk. */
  readonly defaultDirs?: readonly string[];
  /** Instance config key holding a custom config dir. */
  readonly instanceDirKey?: string;
  /** Subdirectory inside the config dir where skills live. */
  readonly subdir: string;
  /**
   * The harness's own config dir when nothing names another (`~/.claude`): an executor reports it
   * for every machine, whether the harness is installed there or not, and puts the skill there
   * once it exists. Usually also in `defaultDirs`.
   */
  readonly homeDir?: string;
  /** Only for instances of this flavor (`flavor` in the entry; an ACP kind's agents): also the harness's name in reports. */
  readonly flavor?: string;
  /** The harness's program (`claude`): found on PATH, the harness is installed on the machine. */
  readonly program?: string;
  /** The instance key holding the program's path or name (`executable`, `command`). */
  readonly programKey?: string;
  /**
   * herdr's integration of this harness (`herdr integration install <name>`: `claude`, `codex`,
   * `antigravity-cli`), the hook through which herdr learns a pane's session: an executor puts it in
   * every config dir it finds (with the dir in `env`'s first variable), when herdr is on the machine.
   */
  readonly herdr?: string;
  /**
   * agents-io's own session hook for this harness (`claude-code`: `settings.json` SessionStart;
   * `codex`: `hooks.json` SessionStart, trusted in `config.toml`; `agy`: the `hooks.json` beside the
   * home, PreInvocation): the harness tells the executor which session each of its processes runs,
   * at start, `/new`, `/clear` and resume. An executor puts it in every config dir it finds; one it
   * does not know is left out.
   */
  readonly sessionHook?: string;
}

/**
 * A harness kind: what a config entry `{ "use": "<kind>", … }` means. The host owns the keys every
 * instance has (`use`, `env`, `cwd`, `run`, `profiles`, `options`), the instance names and the
 * `"env:NAME"` substitution of `env`; the kind owns the rest of the entry.
 *
 * A `use: "module"` entry's module may export one of these instead of a `HarnessFactory` (as
 * `createHarness`, or the entry's `export`, or default): `schema`, when given, checks the entry's
 * `config` (an absent one as `{}`; unknown keys are errors) when the module loads, and `create`
 * gets the factory's init with `launch` = that `config`, plus the instance's `env` and `profiles`.
 * `declares` is what its adapters declare where they do not say themselves (each member: the
 * adapter's own value when it has one, else the descriptor's), checked when the module loads like
 * the adapter's own. `cli` adds commands to the host's CLI as a registered kind's do, found
 * through the config the CLI is given (`--config`, `$AIO_CONFIG`; `TakeoverServices.config` names
 * the daemon's); checked when the daemon starts (a name a registered kind or another instance's
 * module adds too fails it). Its other members are not used there: the instance's kind stays `module`.
 */
export interface HarnessModule<L = unknown> {
  /** The `use` that selects it, and `HarnessInstance.kind`. Never `module`. */
  readonly kind: string;
  /**
   * The kind may run in a tenant of a shared host (docs/design/tenants §2.5, TN-3; default false):
   * it runs nothing on the host itself (the `remote` kind: its harnesses run on the tenant's
   * machines). Without it only the host's own config and tenants in `tenants.local` may use it.
   */
  readonly tenantSafe?: boolean;
  /** The entry's own keys, beside the common ones; the host closes the object (an unknown key is a config error). */
  readonly schema: TObject;
  /** Per-harness CLI command to resume a session by its native id (feature `session.info`). */
  readonly resumeCommand?: (nativeId: string) => string | undefined;
  /**
   * Feature `harness.settings`: every key this harness reads, as it publishes them (its settings file's
   * schema, its documented variables), generated by `scripts/refresh-harness-settings.mjs`. A kind
   * that offers none still takes any key by name in a session's `settings` and `env`.
   */
  readonly settings?: HarnessSettingsSchema;
  /** Feature `session.create.settings`: it takes a session's own settings and variables (`RunSpec.settings`, `.env`). */
  readonly runSettings?: boolean;
  /** Launch variable for a per-session context window, in tokens. */
  readonly contextWindowEnv?: string;
  /** How this harness uses the model menu of its default provider kind. */
  readonly providerModels?: {
    /** Refresh incomplete provider reports before listing models. */
    readonly enumerated?: boolean;
    /** Only use a menu bound to the run or its instance for window selection. */
    readonly requiresBinding?: boolean;
    /** Menu windows are estimates when a live harness limit is available. */
    readonly preferLiveLimit?: boolean;
  };
  /**
   * Feature `session.create.aliases`: the variable it reads for the model of each of its own roles
   * (`RunAliases`, through `runAliasEnv`). A kind without it has no such roles and takes no aliases.
   */
  readonly roleVariable?: (role: string) => string;
  /**
   * The instance's launch settings from its entry (valid against `schema` and the common keys):
   * paths resolved with `ctx.path`, `"env:NAME"` values bound for argv routed through `ctx.secrets`,
   * violations reported with `ctx.fail`. `unavailable`: why the instance cannot be built for now
   * (names variables, never values); a variable `ctx.secrets.value` did not find already makes it so.
   * Without `resolve` the launch is the entry itself.
   */
  resolve?(entry: Record<string, unknown>, ctx: HarnessResolveContext): { launch: L; unavailable?: string };
  /** Rules across this kind's instances (in config order); the message of the first one broken. */
  checkAll?(instances: ReadonlyArray<{ readonly name: string; readonly launch: L }>): string | undefined;
  readonly defaults?: {
    readonly providerKind?: string;
    /** `run.model` of an instance that sets none (default `''`). */
    readonly model?: string;
    /** A variable whose value overrides the default instance's model (only the default instance's). */
    readonly modelEnv?: string;
    /** Variables naming this harness's config dir: a session launch may set them only under roots (`sessionParams.envPathRoots`). */
    readonly configDirEnv?: readonly string[];
    /** Where this harness looks for user skills; targets are added only when the base config dir already exists. */
    readonly skillDirs?: readonly SkillDirSpec[];
    /** Other terminal commands and stock labels besides the declared program and display name. */
    readonly titleAliases?: { readonly programs?: readonly string[]; readonly names?: readonly string[] };
  };
  /**
   * Its section of the older single `harness` block (`harness.<kind>`), which becomes an instance
   * named after the kind. `schema`: the section's own keys beside `run`, `profiles`, `options`.
   * `envPrefixes`: the `.env.live` keys that block's instances get (with the proxy variables).
   */
  readonly legacy?: {
    readonly schema: TObject;
    readonly envPrefixes?: readonly string[];
    resolve(section: Record<string, unknown>, ctx: HarnessLegacyContext): L;
  };
  /**
   * What every adapter of the kind declares statically, answered without building one (e.g. the
   * kinds the owner's `/plan` reply names when no configured instance has Plan mode). Members that
   * depend on an instance's settings (Codex `adopts`, `sessionEnv`) are read from its adapter.
   */
  readonly declares?: HarnessDeclarations;
  /**
   * Its adapters take the instance's `profiles` in every open's `options.profiles` (over any the
   * instance's `options` set), besides `create`'s `profiles`. Claude Code; the bridge.
   */
  readonly profilesInOpen?: boolean;
  /**
   * Its adapters learn what they declare (`HarnessDeclarations`, and which of the optional methods
   * `detach` / `ownProcess` they have) from the harness itself, in the answer to their first
   * `probe`: an out-of-process harness, whose program says it in its hello (the bridge kind,
   * `@agents-io/harness-jsonl-bridge`). The host builds each available instance's adapter at start
   * and awaits its `probe` before it reads any of them, as it runs a `use: "module"` factory at
   * start; a rejection fails the start, naming the instance (CF-4). An adapter of the kind built
   * later (a task run's) is probed when its lane opens, as any other.
   */
  readonly probeAtStart?: boolean;
  /**
   * Commands it adds to the host's CLI, by name (lowercase letters, digits and `-`, starting with a
   * letter): `aio <name> …` runs it. The kinds of the CLI's own bundle are reachable there as they
   * are; a `use: "module"` instance's descriptor's through the config the CLI is given, after them
   * (see above). Two registered kinds adding the same name is refused when the registry is built,
   * and the CLI's own commands keep their names. Claude Code: `tui-bridge`, which its terminal UI starts.
   */
  readonly cli?: Readonly<Record<string, HarnessCliCommand>>;
  /**
   * What the kind adds to the host's admin API and console (core-slimming G5), as a channel type's
   * `ChannelModule.admin`: console settings, schemas, routes and what runs while the console serves
   * them. A registered kind's only (see above); served whether or not the config has an instance of it.
   */
  readonly admin?: AdminContribution;
  /**
   * Its adapters keep records in the host's own database and read sessions' logs: `create` gets
   * `init.kernel` (`HarnessKernel`). For a kind whose dispatch is a database row that must commit
   * with the log (a harness on another machine, docs/design/host-executor §6.2). A registered
   * kind's only, as `admin`: a third-party module (`use: "module"`) gets no `kernel`.
   */
  readonly needsKernel?: boolean;
  /** The adapter of one instance (or of a task run on it, its env joined to the instance's). Starts nothing: its first `probe` or `open` does. */
  /**
   * Launch material (docs/design/launch-material, PL-12): how this kind takes the owner's material
   * at a launch (its native instruction text, whether its session environment takes
   * `LAUNCH_MATERIAL_REV`). Absent: a session of this kind is never given any, and nothing is asked.
   */
  readonly launchMaterial?: LaunchMaterialSupport;
  /** Whether sessions of this harness kind support the `exit` wake channel (`false` refuses `via: "exit"` with `not_yet`). */
  readonly listenExit?: boolean;
  create(init: HarnessModuleInit<L>): HarnessAdapter;
}
