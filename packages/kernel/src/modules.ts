import { blankSessionKeyField } from './session-key-check.js';
import { isInternalStreamKey } from './stream-keys.js';
import { METHODS, WaitAddRequest, methodEntry, parseInputSource, SESSION_BLOB_CHUNK_MAX, SESSION_HISTORY_LIMIT_MAX } from '@agents-io/protocol';
import type {
  FarCall,
  FarOutcome,
  FarRelay,
  KernelMethodOutcome,
  SessionDiffFileAnswer,
  SessionDiffFileQuery,
  AppointedDecisionsListAnswer,
  AppointedDecisionsListQuery,
  Appointment,
  AppointmentDraft,
  AppointmentsListAnswer,
  Attention,
  NoticesReadResult,
  OwnerGroupNotice,
  OwnerGroupsNoticesReadResult,
  RequestChangeEvent,
  RequestsListAnswer,
  RestoreFailure,
  SessionFilesAnswer,
  SessionFsFindAnswer,
  SessionFsFindQuery,
  SessionFsListAnswer,
  SessionFsListQuery,
  SessionFsReadAnswer,
  SessionFsReadQuery,
  SessionGitDiffAnswer,
  SessionGitDiffQuery,
  SessionGitStatusAnswer,
  SessionGitStatusQuery,
  SessionHistoryPage,
  SessionInfoAnswer,
  SessionInfoQuery,
  SessionItemDiffAnswer,
  SessionItemDiffQuery,
  Wait,
  WaitNotice,
  AdminModule,
  AdminSession,
  AdminStatus,
  AgentsListAnswer,
  ReplayProgress,
  BodyOf,
  ChannelAdapter,
  ClientCommand,
  DeliveriesListAnswer,
  DeliveriesListQuery,
  DispatchedAnswer,
  DispatchedQuery,
  FeedDelivery,
  IoItemRecord,
  ItemsListAnswer,
  ItemsListQuery,
  ExternalCalloutAnswer,
  ExternalCalloutArgs,
  ExternalSender,
  HarnessAdapter,
  IdentifyArgs,
  Identity,
  IdentityEntry,
  InboundEnvelope,
  InboundItem,
  InputRecord,
  ManageQueue,
  InputSource,
  AdminContribution,
  KernelAgentRpcRequest,
  KernelContext,
  KernelDatabase,
  KernelHold,
  KernelHttp,
  KernelInputResult,
  HttpMountHandle,
  HttpMountHandler,
  HttpSurface,
  KernelLaneHarness,
  KernelOutcome,
  KernelPreset,
  KernelReleaseInfo,
  KernelRunConfigChange,
  KernelRunOverrides,
  KernelScheduleResult,
  KernelSendResult,
  KernelSessionRun,
  KernelSettledSend,
  KernelSlots,
  KernelSubscription,
  KernelTimers,
  KernelUnscheduleResult,
  KernelUnwatchResult,
  KernelWatchResult,
  ModuleActionResult,
  ModuleCliCommand,
  ModuleConnection,
  ModuleInstance,
  ModuleManifest,
  ModuleOrigin,
  ModuleStopOptions,
  ModuleToolDef,
  ModuleTopicHandover,
  ModuleTurnStatus,
  Origin,
  OwnerByRule,
  RequestBy,
  RequestOverturnArgs,
  RequestOverturnResult,
  IoRuleDraft,
  IoRuleTestSample,
  RulesAddResult,
  RulesListArgs,
  RulesListResult,
  RulesRemoveResult,
  RulesSetEnabledResult,
  RulesTestResult,
  ModelsAnswer,
  ModelsQuery,
  ModulePlacement,
  Placement,
  PlacementMachine,
  SessionCreateAnswer,
  SessionConfig,
  SessionConfigSet,
  SessionCreateArgs,
  SessionsPastAnswer,
  SessionArchiveAnswer,
  SessionRenameAnswer,
  SessionRoleAnswer,
  SessionCloseAnswer,
  SessionAdoptArgs,
  ActivityControl,
  ActivityReply,
  SessionCheckpointArgs,
  SessionCheckpointAnswer,
  SessionForkArgs,
  SessionForkAnswer,
  SessionContinueAnswer,
  SessionContinueArgs,
  SessionAdoptAnswer,
  SessionsPastQuery,
  Policy,
  RenderedMessage,
  ReplyRoute,
  Resolver,
  RouteExplanation,
  ScheduleDraft,
  ScheduleView,
  SessionEvent,
  SessionScope,
  Topic,
  TurnContext,
  Watch,
  WatchDraft,
} from '@agents-io/protocol';
import { AdminStatus as AdminStatusSchema, IdentityEntry as IdentityEntrySchema, Resolver as ResolverSchema } from '@agents-io/protocol';
import { Value } from '@sinclair/typebox/value';
import { EXTERNAL_HAS_CHECKED, ExternalView, replay, replayWithFold, type ExternalSource } from './external-view.js';
import { KERNEL_TOOL_NAMES, moduleToolInput, type ModuleTools } from '@agents-io/host-mcp';
import { FinalFiringError, OWNER_LABEL } from '@agents-io/session';
import { CommandTable, KERNEL_COMMAND_NAMES, type ModuleCommand } from './commands.js';
import { ConfigError } from './config-error.js';
import { badAdmin } from './admin-contributions.js';
import { BACKENDS_FEATURE, BACKEND_ACCESS_FEATURE, BLOBS_READ_FEATURE, FEATURES, SLOTS_FEATURE, TENANTS_FEATURE } from './host.js';
import type { RunDefaultsProvider } from './run-defaults.js';
import { TokenError } from './token.js';

/*
 * Feature modules (core-slimming G6): the registry the composition root fills (`bundle.ts`), and
 * the five steps of their lifecycle in the daemon:
 *   1. resolve — `loadConfig` / `resolveConfig` read each module's config section (`config.ts`
 *      `resolveModules`): on or off, and its settings;
 *   2. setup — `Gateway.start`, before the gateway builds its ingress: every module that is on
 *      builds its instance (`ModuleHost.setup`); the gateway then assembles its tool catalog,
 *      command table and features from the kernel's own entries and these;
 *   3. start — after the channels, the local socket and the console run (`ModuleHost.start`);
 *   4. stop — first thing when the daemon stops, in reverse order (`ModuleHost.stop`);
 *   5. a config change to a module's section takes effect at the next start (the console answers
 *      `applied: "restart"`; nothing is applied live).
 * A module that is off does not exist for the deployment: no tools, no commands, no features.
 * The hooks the daemon serves are called from when the gateway is built: `onTurnCompleted` until
 * step 4; `inputHint`, `resolver` (pure answers for an input being routed, a request being
 * opened), `statusLines` (a `/status` being answered), `onUndispatched` and `onAction` (inputs,
 * which come in until late in the daemon's stop) to the end; `identities` once, right after the
 * gateway is built and before its channels run. Named run defaults (`ModuleManifest.runDefaults`,
 * the presets) are no hook: they are asked without running the module, from what its section
 * resolved to, by step 1 (an agent's `preset`, right after that section resolved) and by the
 * gateway while it runs (`ModuleHost.runDefaults`, `run-defaults.ts`); a module that is off gives
 * none.
 */

/** A module as registered: its manifest and where it comes from. */
export interface RegisteredModule {
  manifest: ModuleManifest<any>;
  origin: ModuleOrigin;
  /**
   * Imported from a config file's `modules` entry (`loadConfigModules`, origin `module`): the
   * module file and export the entry names. Such a module is part of a config only while its file
   * has an entry naming them, and its settings are that entry's `config` (its `config.section` and
   * `aliases` are claimed, never read in the file).
   */
  entry?: ModuleEntryRef;
}

/** A config file's `modules` entry as resolved: the module file (absolute) and the export. */
export interface ModuleEntryRef {
  module: string;
  export?: string;
}

/** One key for a file and an export (`ModuleEntryRef`). */
const entryKey = (e: ModuleEntryRef) => JSON.stringify([e.module, e.export ?? null]);

/**
 * Where a module's settings and status were before it was a module (`ModuleRegistryOptions.fields`;
 * `bundle.ts`: the external MCP endpoint's `externalMcp`).
 */
export interface ModuleFields {
  /**
   * A field of the resolved `Config` that also holds what the module's section resolved to (the
   * same object), while the module is on. Deprecated, kept for one release: given another value or
   * removed before `Gateway.start`, it decides over `Config.modules`, as it did before.
   */
  config?: string;
  /**
   * An optional field of `GET /api/status` (one `AdminStatus` declares, not `modules`) that holds
   * what its `status()` returns while it runs, besides its `modules` entry.
   */
  status?: string;
  /**
   * A field of the resolved `Config`, at a dotted path, that said whether the feature was on before
   * it was a module (deprecated, kept for one release; `bundle.ts`: the stranger approval's
   * `policy.strangers`, `ask` / `drop`): `resolveConfig` writes `on` there while the module is on
   * and `off` while it is off. Given the other value (or any other) before `Gateway.start`, or set in
   * a config without `modules` at all, it decides over `Config.modules`, as it did before: the
   * module is then what a file with that value at `path` and nothing else makes it. `path` is one
   * of the module's `config.aliases`, its `aliasEnabled` says on for `on` and off for `off`, and
   * the module needs no other module (it is resolved alone).
   */
  switch?: ModuleSwitchField;
  /**
   * The start of `createdBy` of the schedules the module's peers set before a schedule recorded the
   * module it was set through (`ScheduleView.module`; before 2026-11-24): such a schedule is the
   * module's peer's, and fires only through the module, as for one that records it (SC-3).
   * `bundle.ts`: the external MCP endpoint's clients, `external:`. No two modules' overlap.
   */
  schedules?: string;
  /**
   * The config file's own key its section comes right after in the file's schema, where the
   * section was before it was a module's (`bundle.ts`: the presets' `presets`, after `harness`), so a
   * file with several mistakes lists them in the order it always did. Without it, a section comes
   * with the other modules' sections, before `local`. Only for a module with a config section.
   */
  sectionAfter?: string;
}

/** `ModuleFields.switch`: where the old on/off field is and its two values. */
export interface ModuleSwitchField {
  path: string;
  on: string;
  off: string;
}

/** What `ModuleRegistry` takes besides the modules. */
export interface ModuleRegistryOptions {
  /** The origin of the modules given as bare manifests (default `module`; `bundle.ts` registers the built-in ones as `builtin`). */
  origin?: ModuleOrigin;
  /** Fields that keep a module's settings and status where they were before it was a module, by module id. */
  fields?: Readonly<Record<string, ModuleFields>>;
}

/** What `kernel:<capability>` may name in `ModuleManifest.needs`: the members of `KernelContext`. */
export const KERNEL_CAPABILITIES: readonly string[] = [
  'log', 'events', 'head', 'appendNative', 'sessions', 'status', 'stopping', 'policy', 'records', 'db', 'topics', 'watches', 'live', 'agents',
  'router', 'lanes', 'runConfig', 'channelFor', 'resolveRoute', 'send', 'settled', 'outbound', 'hold', 'owner', 'ownerRoute', 'redispatch', 'causeOf', 'sentBy', 'explain', 'host',
  'schedules', 'timers', 'slots', 'http', 'release', 'subscribe', 'subscribeExternal', 'historyExternal', 'blobs', 'placement', 'models', 'dispatches', 'deliveries', 'items', 'rules',
];

const MODULE_ID = /^[a-z0-9][a-z0-9._-]*$/;
const SECTION = /^[A-Za-z][A-Za-z0-9_]*$/;
const ALIAS = /^[A-Za-z][A-Za-z0-9_]*(?:\.[A-Za-z][A-Za-z0-9_]*)*$/;
const TOOL_NAME = /^[a-z][a-z0-9_]*$/;
const COMMAND_NAME = /^[a-z][a-z0-9_-]*$/;
const FIELD = /^[A-Za-z][A-Za-z0-9_]*$/;
/** A CLI command's name (`ModuleManifest.cli`) and its options' long names. */
const CLI_NAME = /^[a-z][a-z0-9-]*$/;

/** The CLI's options every module command takes besides its own (`ModuleCliCommand.options` names none of them). */
export const CLI_COMMON_OPTIONS: readonly string[] = ['config', 'env-file', 'socket', 'help'];

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const isFn = (v: unknown) => typeof v === 'function';
const optBool = (v: unknown) => v === undefined || typeof v === 'boolean';
const nonEmpty = (v: unknown): v is string => typeof v === 'string' && v.length > 0;

/** What is wrong with a manifest on its own (the first thing), or undefined. */
function badManifest(m: ModuleManifest<any>): string | undefined {
  if (m.kind !== 'feature') return `kind must be "feature" (got ${JSON.stringify(m.kind)})`;
  if (!isFn(m.setup)) return 'setup must be a function';
  if (m.needs !== undefined) {
    if (!Array.isArray(m.needs)) return 'needs must be an array';
    for (const n of m.needs) {
      if (typeof n === 'string' && n.startsWith('module:') && MODULE_ID.test(n.slice('module:'.length))) continue;
      if (typeof n === 'string' && n.startsWith('kernel:') && KERNEL_CAPABILITIES.includes(n.slice('kernel:'.length))) continue;
      return `needs: ${JSON.stringify(n)} is neither module:<id> nor kernel:<capability> (${KERNEL_CAPABILITIES.join(', ')})`;
    }
  }
  const c = m.config;
  if (c !== undefined) {
    if (!isObject(c)) return 'config must be an object';
    if (typeof c.section !== 'string' || !SECTION.test(c.section)) return `config.section ${JSON.stringify(c.section)} is not a config key (ASCII letters, digits and _, starting with a letter)`;
    if (!isObject(c.schema) || Object.values(c.schema).some((s) => !isObject(s))) return 'config.schema must map each key of the section to a JSON Schema';
    if (Object.hasOwn(c.schema, 'enabled')) return 'config.schema: every section has "enabled"; its module cannot declare it';
    if (c.entries !== undefined) {
      if (!isObject(c.entries)) return 'config.entries must be a JSON Schema (of each named entry)';
      if (Object.keys(c.schema).length) return 'config.entries: a section of named entries has no keys of its own (config.schema must be empty)';
    }
    if (c.aliases !== undefined && (!Array.isArray(c.aliases) || c.aliases.some((a) => typeof a !== 'string' || !ALIAS.test(a)))) return 'config.aliases must be dotted paths of the config file (policy.strangers)';
    if (c.aliasEnabled !== undefined) {
      if (!isFn(c.aliasEnabled)) return 'config.aliasEnabled must be a function';
      if (!c.aliases?.length) return 'config.aliasEnabled is for a module with aliases';
    }
    if (typeof c.defaultEnabled !== 'boolean') return 'config.defaultEnabled must be a boolean';
    if (!isFn(c.resolve)) return 'config.resolve must be a function';
  }
  if (m.features !== undefined) {
    if (!Array.isArray(m.features) || m.features.some((f) => !nonEmpty(f))) return 'features must be non-empty strings';
    const own = m.features.find((f) => FEATURES.includes(f) || f === BACKENDS_FEATURE || f === BACKEND_ACCESS_FEATURE || f === BLOBS_READ_FEATURE || f === TENANTS_FEATURE || f === SLOTS_FEATURE);
    if (own !== undefined) return `feature ${JSON.stringify(own)} is the kernel's`;
  }
  if (m.mcpTools !== undefined) {
    if (!Array.isArray(m.mcpTools)) return 'mcpTools must be an array';
    for (const t of m.mcpTools) {
      if (!isObject(t) || typeof t.name !== 'string' || !TOOL_NAME.test(t.name)) return `mcpTools: ${JSON.stringify(isObject(t) ? t.name : t)} is not a tool name (lower-case ASCII letters, digits and _, starting with a letter)`;
      if ((KERNEL_TOOL_NAMES as readonly string[]).includes(t.name)) return `mcpTools: ${t.name} is a kernel tool`;
      if (!nonEmpty(t.description)) return `mcpTools: ${t.name} needs a description`;
      if (!optBool(t.readOnly) || !optBool(t.needsTurn) || !optBool(t.defaultOn)) return `mcpTools: ${t.name}: readOnly, needsTurn and defaultOn are booleans`;
      try {
        moduleToolInput(t as unknown as ModuleToolDef);
      } catch (e) {
        return `mcpTools: ${(e as Error).message}`;
      }
    }
  }
  if (m.commands !== undefined) {
    if (!Array.isArray(m.commands)) return 'commands must be an array';
    for (const x of m.commands) {
      if (!isObject(x) || typeof x.name !== 'string' || !COMMAND_NAME.test(x.name)) return `commands: ${JSON.stringify(isObject(x) ? x.name : x)} is not a command name (lower-case ASCII letters, digits, _ and -, starting with a letter)`;
      if (x.aliases !== undefined && !Array.isArray(x.aliases)) return `commands: /${x.name}: aliases must be an array of command names`;
      for (const n of [x.name, ...((x.aliases ?? []) as unknown[])]) {
        if (typeof n !== 'string' || !COMMAND_NAME.test(n)) return `commands: /${x.name}: alias ${JSON.stringify(n)} is not a command name (lower-case ASCII letters, digits, _ and -, starting with a letter)`;
        if (KERNEL_COMMAND_NAMES.includes(n)) return `commands: /${n} is a kernel command`;
      }
      if (!nonEmpty(x.help)) return `commands: /${x.name} needs a help line`;
      if (x.helpBefore !== undefined && (typeof x.helpBefore !== 'string' || !KERNEL_COMMAND_NAMES.includes(x.helpBefore)))
        return `commands: /${x.name}: helpBefore ${JSON.stringify(x.helpBefore)} is not a kernel command (${KERNEL_COMMAND_NAMES.join(', ')})`;
      if (!optBool(x.ownerOnly)) return `commands: /${x.name}: ownerOnly is a boolean`;
    }
  }
  if (m.runDefaults !== undefined && (!isObject(m.runDefaults) || !isFn(m.runDefaults.names) || !isFn(m.runDefaults.resolve))) return 'runDefaults must be { names, resolve }, both functions';
  if (m.admin !== undefined) {
    const bad = badAdmin(m.admin);
    if (bad) return bad;
    // Its routes are served (each handler gets the module's kernel context, `AdminContext.kernel`); console keys and `mount` not yet.
    if (m.admin.console !== undefined || m.admin.mount !== undefined) return 'admin: a feature module contributes routes and schemas only (console keys and mount are not served for feature modules yet)';
  }
  if (m.cli !== undefined) {
    if (!isObject(m.cli)) return 'cli must map command names to commands';
    for (const [name, c] of Object.entries(m.cli as Record<string, unknown>)) {
      if (!CLI_NAME.test(name)) return `cli: ${JSON.stringify(name)} is not a command name (lower-case ASCII letters, digits and -, starting with a letter)`;
      if (!isObject(c) || !nonEmpty(c.usage) || !isFn(c.run)) return `cli.${name} must be { usage: a non-empty string, options?, run: a function }`;
      if (c.options !== undefined) {
        if (!isObject(c.options)) return `cli.${name}.options must map option names to "string" or "boolean"`;
        for (const [o, t] of Object.entries(c.options)) {
          if (!CLI_NAME.test(o) || (t !== 'string' && t !== 'boolean')) return `cli.${name}.options.${o} must be a lower-case option name with "string" or "boolean"`;
          if (CLI_COMMON_OPTIONS.includes(o)) return `cli.${name}.options.${o} is one of the CLI's common options`;
        }
      }
    }
  }
  return undefined;
}

/** What is wrong with a module's switch field (`ModuleFields.switch`), or undefined. */
function badSwitch(m: ModuleManifest<any>, sw: unknown): string | undefined {
  if (!isObject(sw) || typeof sw.path !== 'string' || !ALIAS.test(sw.path)) return 'must be { path: a dotted path of the config, on, off }';
  if (!nonEmpty(sw.on) || !nonEmpty(sw.off) || sw.on === sw.off) return 'on and off must be two different non-empty strings';
  if (!m.config?.aliases?.includes(sw.path)) return `${sw.path} is not one of the module's config.aliases`;
  const decide = m.config.aliasEnabled;
  if (!decide || decide(sw.on, sw.path) !== true || decide(sw.off, sw.path) !== false) return `the module's config.aliasEnabled must say on for ${JSON.stringify(sw.on)} and off for ${JSON.stringify(sw.off)}`;
  if (m.needs?.some((n) => n.startsWith('module:'))) return 'the module needs another module (a module with a switch is resolved alone)';
  return undefined;
}

/** The value at a dotted path of an object (a resolved `Config`), if set. */
function valueAtPath(o: unknown, dotted: string): unknown {
  let cur: unknown = o;
  for (const k of dotted.split('.')) {
    if (!isObject(cur) || !Object.hasOwn(cur, k)) return undefined;
    cur = cur[k];
  }
  return cur;
}

/** `{ a: { b: value } }` for the dotted path `a.b`: a file with only that value set. */
function fileWith(dotted: string, value: unknown): Record<string, unknown> {
  return dotted.split('.').reduceRight<Record<string, unknown>>((inner, k) => ({ [k]: inner }), value as Record<string, unknown>) as Record<string, unknown>;
}

/**
 * The feature modules a deployment may run (`ModuleManifest`), in registration order: the order
 * their tools, commands, features and status entries come in, and the order they start (they
 * stop in reverse). `bundle.ts` builds the built-in one; an embedder may build its own (its
 * `modules` can start from `builtinModules.modules`) and give it to `resolveConfig` / `loadConfig`
 * and `Gateway.start` (`moduleRegistry`), the same to both. Registering checks every manifest and
 * what they claim together: ids, config sections and aliases, tools, commands and features are
 * each one module's, `module:<id>` needs name a registered module.
 */
export class ModuleRegistry {
  private readonly byId = new Map<string, RegisteredModule>();
  private readonly byEntry = new Map<string, RegisteredModule>();
  /** `ModuleRegistryOptions.fields`, checked. */
  readonly fields: ReadonlyMap<string, ModuleFields>;
  private readonly options: ModuleRegistryOptions;

  constructor(modules: readonly (ModuleManifest<any> | RegisteredModule)[], o: ModuleRegistryOptions = {}) {
    this.options = o;
    const claims = new Map<string, string>();
    const claim = (what: string, by: string) => {
      const had = claims.get(what);
      if (had !== undefined) throw new Error(`module ${by}: ${what} is also module ${had}'s`);
      claims.set(what, by);
    };
    for (const x of modules) {
      const r: RegisteredModule = isObject(x) && 'manifest' in x && 'origin' in x ? (x as RegisteredModule) : { manifest: x as ModuleManifest<any>, origin: o.origin ?? 'module' };
      const m = r.manifest;
      if (!isObject(m)) throw new Error('a module is not an object');
      if (typeof m.id !== 'string' || !MODULE_ID.test(m.id)) throw new Error(`module id ${JSON.stringify(m.id)} is not one (lower-case ASCII letters, digits, ., _ and -, starting with a letter or digit)`);
      if (this.byId.has(m.id)) throw new Error(`module ${JSON.stringify(m.id)} is registered twice`);
      if (r.origin !== 'builtin' && r.origin !== 'module') throw new Error(`module ${m.id}: origin must be "builtin" or "module"`);
      if (r.entry !== undefined) {
        if (r.origin !== 'module' || typeof r.entry.module !== 'string') throw new Error(`module ${m.id}: one loaded from a config file's modules entry is someone else's (origin module) and names its file`);
        const other = this.byEntry.get(entryKey(r.entry));
        if (other) throw new Error(`module ${m.id}: its file and export are module ${other.manifest.id}'s`);
      }
      const bad = badManifest(m);
      if (bad) throw new Error(`module ${m.id}: ${bad}`);
      if (m.config) {
        claim(`config key ${m.config.section}`, m.id);
        for (const a of m.config.aliases ?? []) claim(`config key ${a}`, m.id);
      }
      for (const f of m.features ?? []) claim(`feature ${f}`, m.id);
      // One module's: a preset name means one thing.
      if (m.runDefaults) claim('the named run defaults (runDefaults)', m.id);
      for (const t of m.mcpTools ?? []) claim(`tool ${t.name}`, m.id);
      for (const c of m.commands ?? []) for (const n of [c.name, ...(c.aliases ?? [])]) claim(`command /${n}`, m.id);
      for (const n of Object.keys(m.cli ?? {})) claim(`CLI command ${n}`, m.id);
      const reg: RegisteredModule = { manifest: m, origin: r.origin, ...(r.entry ? { entry: { module: r.entry.module, ...(r.entry.export !== undefined ? { export: r.entry.export } : {}) } } : {}) };
      this.byId.set(m.id, reg);
      if (reg.entry) this.byEntry.set(entryKey(reg.entry), reg);
    }
    for (const { manifest: m } of this.byId.values()) {
      for (const n of m.needs ?? []) {
        if (!n.startsWith('module:')) continue;
        const dep = n.slice('module:'.length);
        if (dep === m.id) throw new Error(`module ${m.id}: needs itself`);
        if (!this.byId.has(dep)) throw new Error(`module ${m.id}: needs module ${dep}, which is not registered`);
      }
    }
    const fields = new Map<string, ModuleFields>();
    for (const [id, f] of Object.entries(o.fields ?? {}) as [string, unknown][]) {
      if (!this.byId.has(id)) throw new Error(`fields: module ${id} is not registered`);
      if (!isObject(f)) throw new Error(`fields.${id} must be an object`);
      const out: ModuleFields = {};
      for (const k of ['config', 'status'] as const) {
        const name = f[k];
        if (name === undefined) continue;
        if (typeof name !== 'string' || !FIELD.test(name)) throw new Error(`fields.${id}.${k}: ${JSON.stringify(name)} is not a field name`);
        if (k === 'status' && (!Object.hasOwn(AdminStatusSchema.properties, name) || name === 'modules' || ((AdminStatusSchema.required ?? []) as readonly string[]).includes(name)))
          throw new Error(`fields.${id}.status: ${name} is not an optional field of the status (AdminStatus) other than modules`);
        claim(`${k} field ${name}`, id);
        out[k] = name;
      }
      if (f.switch !== undefined) {
        const bad = badSwitch(this.byId.get(id)!.manifest, f.switch);
        if (bad) throw new Error(`fields.${id}.switch: ${bad}`);
        const sw = f.switch as ModuleSwitchField;
        claim(`switch field ${sw.path}`, id);
        out.switch = { path: sw.path, on: sw.on, off: sw.off };
      }
      if (f.schedules !== undefined) {
        const prefix = f.schedules;
        if (typeof prefix !== 'string' || !prefix) throw new Error(`fields.${id}.schedules must be the start of a schedule's createdBy (a non-empty string)`);
        for (const [other, g] of fields)
          if (g.schedules !== undefined && (g.schedules.startsWith(prefix) || prefix.startsWith(g.schedules)))
            throw new Error(`fields.${id}.schedules: ${JSON.stringify(prefix)} overlaps module ${other}'s ${JSON.stringify(g.schedules)}`);
        out.schedules = prefix;
      }
      if (f.sectionAfter !== undefined) {
        const r = this.byId.get(id)!;
        if (typeof f.sectionAfter !== 'string' || !SECTION.test(f.sectionAfter)) throw new Error(`fields.${id}.sectionAfter: ${JSON.stringify(f.sectionAfter)} is not a config key`);
        if (!r.manifest.config || r.entry) throw new Error(`fields.${id}.sectionAfter: the module has no section in the config file`);
        out.sectionAfter = f.sectionAfter;
      }
      fields.set(id, out);
    }
    this.fields = fields;
  }

  get(id: string): RegisteredModule | undefined {
    return this.byId.get(id);
  }

  /** The module imported from a config file's `modules` entry naming this file and export, if one is registered. */
  fromEntry(e: ModuleEntryRef): RegisteredModule | undefined {
    return this.byEntry.get(entryKey(e));
  }

  /** A registry of this one's modules followed by `more`, with the same options (`fields`); checked as a new one is. */
  with(more: readonly RegisteredModule[]): ModuleRegistry {
    return new ModuleRegistry([...this.modules, ...more], this.options);
  }

  /** In registration order. */
  get modules(): RegisteredModule[] {
    return [...this.byId.values()];
  }

  get size(): number {
    return this.byId.size;
  }

  /** The CLI command `name` a registered module adds (`ModuleManifest.cli`), with its module's id; undefined when none does. */
  cliCommand(name: string): { module: string; command: ModuleCliCommand } | undefined {
    for (const { manifest: m } of this.byId.values()) {
      const c = m.cli && Object.hasOwn(m.cli, name) ? m.cli[name] : undefined;
      if (c) return { module: m.id, command: c };
    }
    return undefined;
  }

  /** Every CLI command the registered modules add, in registration order (for the CLI's help). */
  cliCommands(): { name: string; module: string; command: ModuleCliCommand }[] {
    return this.modules.flatMap(({ manifest: m }) => Object.entries(m.cli ?? {}).map(([name, command]) => ({ name, module: m.id, command })));
  }

  /** The module whose tool `name` is, if a registered one's. */
  toolOwner(name: string): string | undefined {
    for (const { manifest: m } of this.byId.values()) if (m.mcpTools?.some((t) => t.name === name)) return m.id;
    return undefined;
  }
}

/** A module as the config resolved it (`Config.modules`, in registration order). */
export interface ResolvedModule {
  id: string;
  /** On for this run: its section (unless `enabled: false`), else the first alias set (unless its value is off), else its `defaultEnabled`. */
  enabled: boolean;
  /** What its `config.resolve` returned (a module that is on, with a config section). */
  config?: unknown;
  /**
   * `ownerBy` rules extracted from the owner's raw module config before `config.resolve()` ran
   * (ID-10 amendment): only requests whose `origin.by` matches one of these rules (and did not
   * arrive through a link) may be injected by this module as the owner.
   */
  ownerBy?: readonly OwnerByRule[];
}

/** The daemon's log function (`LogFn`). */
type Log = (level: 'debug' | 'info' | 'warn' | 'error' | 'fatal', msg: string, data?: unknown) => void;

/** What `ModuleHost` takes. */
export interface ModuleHostOptions {
  registry: ModuleRegistry;
  /** As the config resolved them (`Config.modules`), against the same registry. */
  resolved: readonly ResolvedModule[] | undefined;
  /**
   * The resolved config itself (`Config`), for a module's deprecated field (`ModuleFields.config`):
   * one given another value, or removed, since the config was resolved decides over `resolved`, as
   * it did before the setting was a module's (`config.externalMcp = …` before `Gateway.start`); so
   * does one of a config without `modules` at all.
   */
  config?: object;
  /**
   * For a config without `modules` at all (`resolved` undefined: built by hand, as before modules):
   * what the modules resolve to from a file without their sections (`resolveModules({}, …)`). A
   * built-in module without a field takes its entry here: a feature that was the kernel's before
   * it was a module (topic titles) runs as it did. A module of someone else's still fails the start.
   */
  defaults?: readonly ResolvedModule[];
  /**
   * For a module with a switch field (`ModuleFields.switch`) that decides (its value in `config`
   * is not what `resolved` says, or the config has no `modules`): what the module resolves to from
   * `file`, a file with only that value set at the field's path (the gateway: `resolveModules` of
   * the module alone). Without it, switch fields are not read.
   */
  switched?(id: string, file: Record<string, unknown>): ResolvedModule;
  log: Log;
}

/** One module in the daemon: as registered and resolved, its instance once set up, whether it runs. */
interface Running {
  r: RegisteredModule;
  enabled: boolean;
  config: unknown;
  ownerBy?: readonly OwnerByRule[];
  instance?: ModuleInstance;
  /** The kernel context its setup got (its admin routes' handlers get it too). */
  kernel?: KernelContext;
  started: boolean;
}

/** Hook members the daemon serves (functions, but `onAction`: `{ prefix, handle }`): any other a module sets fails its setup. */
const SERVED_HOOKS: readonly string[] = ['onTurnCompleted', 'inputProfile', 'inputHint', 'onUndispatched', 'onAction', 'resolver', 'identities', 'statusLines', 'scheduledMessage', 'scheduledWake'];

/** What is wrong with what `setup` returned (the first thing), or undefined. */
function badInstance(m: ModuleManifest<any>, i: ModuleInstance): string | undefined {
  if (!isObject(i)) return 'setup did not return an object (a ModuleInstance)';
  const tools = new Set((m.mcpTools ?? []).map((t) => t.name));
  if (i.tools !== undefined && !isObject(i.tools)) return 'tools must map tool names to handlers';
  for (const t of tools) if (!isFn(i.tools?.[t])) return `tools.${t}: no handler for its tool ${t}`;
  for (const k of Object.keys(i.tools ?? {})) if (!tools.has(k)) return `tools.${k}: not one of its mcpTools`;
  const commands = new Set((m.commands ?? []).map((c) => c.name));
  if (i.commands !== undefined && !isObject(i.commands)) return 'commands must map command names to handlers';
  for (const c of commands) if (!isFn(i.commands?.[c])) return `commands.${c}: no handler for its command /${c}`;
  for (const k of Object.keys(i.commands ?? {})) if (!commands.has(k)) return `commands.${k}: not one of its commands`;
  if (i.hooks !== undefined) {
    if (!isObject(i.hooks)) return 'hooks must be an object';
    for (const [k, v] of Object.entries(i.hooks)) {
      if (v === undefined) continue;
      if (!SERVED_HOOKS.includes(k)) return `hooks.${k} is not served yet`;
      if (k === 'onAction') {
        if (!isObject(v) || !nonEmpty(v.prefix) || !isFn(v.handle)) return 'hooks.onAction must be { prefix: a non-empty string, handle: a function }';
        continue;
      }
      if (!isFn(v)) return `hooks.${k} must be a function`;
    }
  }
  if (i.localFrames !== undefined && (!isObject(i.localFrames) || Object.keys(i.localFrames).length)) return 'localFrames are not served yet';
  for (const k of ['offeredTools', 'features', 'status', 'connect', 'start', 'prepareHandover', 'stop'] as const) if (i[k] !== undefined && !isFn(i[k])) return `${k} must be a function`;
  if (i.placement !== undefined && (!isObject(i.placement) || !isFn(i.placement.machines))) return 'placement must be { machines: a function }';
  for (const k of ['adapterFor', 'query', 'adopt'] as const) if (i.placement?.[k] !== undefined && !isFn(i.placement[k])) return `placement.${k} must be a function`;
  return undefined;
}

/** Wait for `p`, at most `ms` (the timer holds the event loop and is cleared when `p` wins). Returns true if settled before `ms`. */
async function withinTracked(p: Promise<unknown>, ms: number): Promise<boolean> {
  let t: ReturnType<typeof setTimeout> | undefined;
  let settled = false;
  const wrapped = p.then(
    () => {
      settled = true;
    },
    () => {
      settled = true;
    },
  );
  await Promise.race([wrapped, new Promise<void>((r) => (t = setTimeout(r, ms)))]);
  clearTimeout(t);
  return settled;
}

/** How long one module's `prepareHandover` may take during Phase A of a handover stop. */
export const MODULE_PREPARE_HANDOVER_MS = 5000;

/** How long one module's `stop` may take before the daemon goes on stopping. */
export const MODULE_STOP_MS = 2000;

/**
 * The daemon's modules for one run: steps 2-4 of the lifecycle, and what the gateway assembles
 * from them (tools, commands, features, status). The config must have been resolved with the
 * same registry (`Config.modules` names exactly its modules).
 */
export class ModuleHost {
  private readonly all: Running[];
  private setUp = false;
  /** Step 4 began: no more hooks. */
  private stopping = false;

  constructor(private readonly o: ModuleHostOptions) {
    const byId = new Map((o.resolved ?? []).map((r) => [r.id, r]));
    for (const id of byId.keys()) if (!o.registry.get(id)) throw new ConfigError(`the config was resolved with module ${id}, which this daemon does not register: give loadConfig and Gateway.start the same moduleRegistry`);
    const defaults = new Map((o.defaults ?? []).map((r) => [r.id, r]));
    this.all = o.registry.modules.map((r) => {
      const field = o.registry.fields.get(r.manifest.id)?.config;
      // A config without `modules` at all (one built by hand, as before modules): such a module is what its field
      // says; a built-in one without a field is as a file without its section makes it.
      const bare = o.resolved === undefined;
      const res =
        byId.get(r.manifest.id) ??
        (bare && field !== undefined && o.config !== undefined ? { id: r.manifest.id, enabled: false } : bare && field === undefined && r.origin === 'builtin' ? defaults.get(r.manifest.id) : undefined);
      if (!res) throw new ConfigError(`module ${r.manifest.id} is registered but the config was resolved without it: give loadConfig and Gateway.start the same moduleRegistry`);
      if (field !== undefined && o.config !== undefined) {
        // `resolveConfig` puts the module's settings there (the same object) while it is on; anything else was written since.
        const legacy = (o.config as Record<string, unknown>)[field];
        if (legacy !== (res.enabled ? res.config : undefined)) return { r, enabled: legacy !== undefined, config: legacy, started: false };
      }
      const sw = o.registry.fields.get(r.manifest.id)?.switch;
      if (sw !== undefined && o.config !== undefined && o.switched) {
        // `resolveConfig` writes `on` there while the module is on, `off` while it is off; anything else was written since.
        const legacy = valueAtPath(o.config, sw.path);
        if (bare || legacy !== (res.enabled ? sw.on : sw.off)) {
          const now = o.switched(r.manifest.id, fileWith(sw.path, legacy));
          return { r, enabled: now.enabled, config: now.config, started: false };
        }
      }
      return { r, enabled: res.enabled, config: res.config, ...(res.ownerBy ? { ownerBy: res.ownerBy } : {}), started: false };
    });
  }

  /**
   * Step 2: set up every module that is on, in registration order (`kernel` builds each one's
   * context). What one returns is checked against its manifest; a `setup` that throws or returns
   * something wrong fails the start (a config error naming the module).
   */
  async setup(kernel: (id: string, ownerBy?: readonly OwnerByRule[], builtin?: boolean) => KernelContext): Promise<void> {
    if (this.setUp) throw new Error('modules are set up once');
    this.setUp = true;
    for (const m of this.all) {
      if (!m.enabled) continue;
      const id = m.r.manifest.id;
      let instance: ModuleInstance;
      const ctx = kernel(id, m.ownerBy, m.r.origin === 'builtin');
      m.kernel = ctx;
      try {
        instance = await m.r.manifest.setup(ctx, m.config);
      } catch (e) {
        throw new ConfigError(`module ${id}: setup failed: ${(e as Error).message}`);
      }
      const bad = badInstance(m.r.manifest, instance);
      if (bad) throw new ConfigError(`module ${id}: ${bad}`);
      // One module's clicks: a prefix that starts another's (or is its start) would take them.
      const prefix = instance.hooks?.onAction?.prefix;
      if (prefix !== undefined) {
        for (const other of this.active()) {
          const theirs = other.instance!.hooks?.onAction?.prefix;
          if (theirs !== undefined && (theirs.startsWith(prefix) || prefix.startsWith(theirs)))
            throw new ConfigError(`module ${id}: hooks.onAction: its prefix ${JSON.stringify(prefix)} overlaps module ${other.r.manifest.id}'s ${JSON.stringify(theirs)}`);
        }
      }
      // Feature `session.placement`: one module says which other machines there are.
      if (instance.placement !== undefined) {
        const other = this.active().find((x) => x.instance!.placement !== undefined);
        if (other) throw new ConfigError(`module ${id}: placement: module ${other.r.manifest.id} provides the machines already (at most one module does)`);
      }
      m.instance = instance;
    }
  }

  /**
   * The module that provides named run defaults (`ModuleManifest.runDefaults`, at most one), as
   * this run has it: on or off, with its settings (a deprecated field written since the config
   * resolved included, `ModuleFields.config`). The gateway asks it for presets (`NamedRuns`).
   */
  runDefaults(): RunDefaultsProvider | undefined {
    const m = this.all.find((x) => x.r.manifest.runDefaults);
    if (!m) return undefined;
    const section = !m.r.entry ? m.r.manifest.config?.section : undefined;
    return { id: m.r.manifest.id, ...(section !== undefined ? { section } : {}), enabled: m.enabled, runDefaults: m.r.manifest.runDefaults!, config: m.config };
  }

  /** Whether a set-up module has the hook (the gateway hands its ingress `onUndispatched` / `onAction` only then). */
  hooked(name: 'onUndispatched' | 'onAction'): boolean {
    return this.active().some((m) => m.instance!.hooks?.[name] !== undefined);
  }

  /**
   * The set-up modules' identity entries when the daemon starts (`ModuleHooks.identities`), each
   * module's given to `set` (its own extra entries). A hook that throws or answers anything but an
   * array of identity entries fails the start, naming the module.
   */
  identities(set: (id: string, entries: IdentityEntry[]) => void): void {
    for (const m of this.active()) {
      const hook = m.instance!.hooks?.identities;
      if (!hook) continue;
      const id = m.r.manifest.id;
      let entries: unknown;
      try {
        entries = hook();
      } catch (e) {
        throw new Error(`module ${id}: identities failed: ${(e as Error)?.message ?? String(e)}`);
      }
      if (!Array.isArray(entries) || !entries.every((x) => Value.Check(IdentityEntrySchema, x))) throw new Error(`module ${id}: identities must return an array of identity entries`);
      set(id, entries as IdentityEntry[]);
    }
  }

  /**
   * An input no rule dispatched and no host took (`ModuleHooks.onUndispatched`): each set-up
   * module's hook in registration order, each awaited; one that throws or rejects is logged, the
   * next still hears it.
   */
  async undispatched(a: { env: InboundEnvelope; origin: Origin; input: InputRecord; addressed: boolean }): Promise<void> {
    for (const m of this.active()) {
      const hook = m.instance!.hooks?.onUndispatched;
      if (!hook) continue;
      try {
        await hook({ env: a.env, origin: a.origin, input: a.input, addressed: a.addressed });
      } catch (e) {
        this.o.log('warn', `module ${m.r.manifest.id}: onUndispatched failed: ${(e as Error)?.message ?? String(e)}`);
      }
    }
  }

  /**
   * A click (`ModuleHooks.onAction`): the module whose prefix the action id starts with answers
   * (prefixes never overlap); undefined when none does, or it leaves the click to be routed. Only
   * what a result may say comes back (`{ ok: true }`, or `{ ok: false, reason }` with `refused` for
   * a reason that is not a string). A throw is the click's.
   */
  async action(a: { actionId: string; env: InboundEnvelope; origin: Origin }): Promise<ModuleActionResult | undefined> {
    for (const m of this.active()) {
      const hook = m.instance!.hooks?.onAction;
      if (!hook || !a.actionId.startsWith(hook.prefix)) continue;
      const r: unknown = await hook.handle({ actionId: a.actionId, env: a.env, origin: a.origin });
      if (r === undefined || r === null) return undefined;
      if (isObject(r) && r.ok === true) return { ok: true };
      return { ok: false, reason: isObject(r) && typeof r.reason === 'string' ? r.reason : 'refused' };
    }
    return undefined;
  }

  /**
   * Who answers a request of the turn (`ModuleHooks.resolver`): the first set-up module, in
   * registration order, that gives a resolver; undefined when none does. A hook that throws, or
   * answers something that is no resolver, throws (the policy's error: the lane denies the request).
   */
  resolver(ctx: TurnContext, req?: BodyOf<'request.opened'>, native?: unknown): Resolver | undefined {
    for (const m of this.active()) {
      const hook = m.instance!.hooks?.resolver;
      if (!hook) continue;
      const r: unknown = hook(ctx, req, native);
      if (r === undefined || r === null) continue;
      if (!Value.Check(ResolverSchema, r)) throw new Error(`module ${m.r.manifest.id}: resolver answered no Resolver`);
      return r as Resolver;
    }
    return undefined;
  }

  /**
   * The set-up modules' tools, for the host MCP endpoint (`HostToolsOptions.modules`); modules
   * without tools are left out. A module whose instance has `offeredTools` says at every request
   * which it offers then (a throw is logged and offers none of them).
   */
  tools(): ModuleTools[] {
    return this.active()
      .filter((m) => m.r.manifest.mcpTools?.length)
      .map((m) => {
        const id = m.r.manifest.id;
        const instance = m.instance!;
        const offered = (): string[] => {
          try {
            return [...instance.offeredTools!()];
          } catch (e) {
            this.o.log('warn', `module ${id}: offeredTools failed: ${(e as Error).message}`);
            return [];
          }
        };
        return { module: id, tools: m.r.manifest.mcpTools!, handlers: instance.tools ?? {}, ...(instance.offeredTools ? { offered } : {}) };
      });
  }

  /** The chat command table: the kernel's commands, then the set-up modules'. */
  commandTable(): CommandTable {
    const commands: ModuleCommand[] = [];
    for (const m of this.active()) for (const def of m.r.manifest.commands ?? []) commands.push({ module: m.r.manifest.id, def, handler: m.instance!.commands![def.name]! });
    return new CommandTable(commands);
  }

  /**
   * Feature `session.placement`: the machines the running module that provides them says
   * (`ModuleInstance.placement`, at most one), in its order; none without one. A throw is logged
   * and lists none.
   */
  placementMachines(): PlacementMachine[] {
    const m = this.all.find((x) => x.started && x.instance?.placement);
    if (!m) return [];
    try {
      const list = m.instance!.placement!.machines();
      return Array.isArray(list) ? list : [];
    } catch (e) {
      this.o.log('warn', `module ${m.r.manifest.id}: placement.machines failed: ${(e as Error).message}`);
      return [];
    }
  }

  /**
   * Feature `session.create.place`: the module that provides the other machines
   * (`ModuleInstance.placement`, at most one), for a session's adapter there and the questions a
   * create asks first; none without one. Set up is enough (not started yet): the sessions left on
   * another machine are reopened and their queues kept before the modules start, as a configured
   * `remote` instance's are.
   */
  placementProvider(): ModulePlacement | undefined {
    return this.active().find((x) => x.instance?.placement)?.instance!.placement;
  }

  /**
   * `host.hello` features of the modules that run (started, not stopped), in registration order:
   * the manifest's, or those of them its instance's `features()` says it advertises now.
   */
  features(): string[] {
    return this.all.filter((m) => m.started).flatMap((m) => {
      const all = [...(m.r.manifest.features ?? [])];
      if (!m.instance?.features) return all;
      let now: Set<string>;
      try {
        now = new Set(m.instance.features());
      } catch (e) {
        this.o.log('warn', `module ${m.r.manifest.id}: features failed: ${(e as Error).message}`);
        return [];
      }
      return all.filter((f) => now.has(f));
    });
  }

  /** `GET /api/status` `modules`: every registered module; `status` from a module that runs. */
  status(): AdminModule[] {
    return this.report().modules;
  }

  /** Aggregate replay progress across all started modules that implement `replayProgress()`. */
  replayProgress(): ReplayProgress | undefined {
    let replay: ReplayProgress | undefined;
    for (const m of this.all) {
      if (!m.started || typeof m.instance?.replayProgress !== 'function') continue;
      try {
        const r = m.instance.replayProgress();
        if (!replay) {
          replay = { eventsApplied: r.eventsApplied, queuedEvents: r.queuedEvents, unackedBytes: r.unackedBytes };
        } else {
          replay.eventsApplied += r.eventsApplied;
          replay.queuedEvents += r.queuedEvents;
          replay.unackedBytes += r.unackedBytes;
        }
      } catch {
        // Ignore transient module replay telemetry errors during health probe.
      }
    }
    return replay;
  }

  /**
   * `GET /api/status`: `modules` (as `status()`), and the fields the registry keeps a module's
   * status in where it was before it was a module (`ModuleFields.status`), for each that runs and
   * shows one. Each module's `status()` is asked once.
   */
  report(): { modules: AdminModule[]; fields: Record<string, unknown> } {
    const fields: Record<string, unknown> = {};
    const modules = this.all.map((m): AdminModule => {
      const id = m.r.manifest.id;
      let status: unknown;
      if (m.started && m.instance?.status) {
        try {
          status = m.instance.status();
        } catch (e) {
          this.o.log('warn', `module ${id}: status failed: ${(e as Error).message}`);
        }
      }
      const field = this.o.registry.fields.get(id)?.status;
      if (field !== undefined && status !== undefined) fields[field] = status;
      return { id, origin: m.r.origin, enabled: m.enabled, ...(status !== undefined ? { status } : {}) };
    });
    return { modules, fields };
  }

  /**
   * Step 3: start the set-up modules in registration order; one that throws fails the start (those
   * started before it are stopped by `stop`). Its error says which module, unless it is a
   * `ConfigError` or a `TokenError` (a setting or a token file it was given is wrong): that one
   * names the setting itself and is thrown as it is (`aio serve` exits 2 for both).
   */
  async start(): Promise<void> {
    for (const m of this.active()) {
      try {
        await m.instance!.start?.();
      } catch (e) {
        if (e instanceof ConfigError || e instanceof TokenError) throw e;
        throw new Error(`module ${m.r.manifest.id}: start failed: ${(e as Error).message}`);
      }
      m.started = true;
    }
  }

  /**
   * A turn of a session ended (`ModuleHooks.onTurnCompleted`): each set-up module's hook, in
   * registration order, until step 4 begins. One that throws or rejects is logged; the others still run.
   */
  turnCompleted(a: { sessionKey: string; turnId: string; status: ModuleTurnStatus }): void {
    if (this.stopping) return;
    for (const m of this.active()) {
      const hooks = m.instance!.hooks;
      if (!hooks?.onTurnCompleted) continue;
      const failed = (e: unknown) => this.o.log('warn', `module ${m.r.manifest.id}: onTurnCompleted failed: ${(e as Error)?.message ?? String(e)}`);
      try {
        const r: unknown = hooks.onTurnCompleted(a);
        if (r && typeof (r as Promise<unknown>).then === 'function') (r as Promise<unknown>).then(undefined, failed);
      } catch (e) {
        failed(e);
      }
    }
  }

  /**
   * The line inputs routed to a current topic carry for `agent` (`ModuleHooks.inputHint`): the
   * set-up modules' lines, in registration order, joined with a newline; undefined when none gives
   * one. Asked also while the daemon stops (inputs routed then still carry it). A hook that throws
   * is logged and gives no line.
   */
  inputHint(agent: string | undefined): string | undefined {
    const lines: string[] = [];
    for (const m of this.active()) {
      const hint = m.instance!.hooks?.inputHint;
      if (!hint) continue;
      try {
        const line: unknown = hint(agent);
        if (typeof line === 'string' && line) lines.push(line);
      } catch (e) {
        this.o.log('warn', `module ${m.r.manifest.id}: inputHint failed: ${(e as Error)?.message ?? String(e)}`);
      }
    }
    return lines.length ? lines.join('\n') : undefined;
  }

  /**
   * The lines `/status` shows for a session after the line of what it runs
   * (`ModuleHooks.statusLines`): the set-up modules' lines, in registration order. Asked also
   * while the daemon stops (commands are answered then). A hook that throws, or answers anything
   * but an array, is logged and gives no line; entries that are not strings are left out.
   */
  statusLines(sessionKey: string): string[] {
    const lines: string[] = [];
    for (const m of this.active()) {
      const hook = m.instance!.hooks?.statusLines;
      if (!hook) continue;
      try {
        const got: unknown = hook(sessionKey);
        if (!Array.isArray(got)) throw new Error('statusLines must return an array of lines');
        for (const line of got) if (typeof line === 'string') lines.push(line);
      } catch (e) {
        this.o.log('warn', `module ${m.r.manifest.id}: statusLines failed: ${(e as Error)?.message ?? String(e)}`);
      }
    }
    return lines;
  }

  inputProfile(sessionKey: string, inputs: InputRecord[]): 'restricted' | 'bypass' | undefined {
    for (const mod of this.active()) {
      if (mod.r.origin !== 'builtin') continue;
      const hook = mod.instance!.hooks?.inputProfile;
      if (!hook) continue;
      try {
        const profiles = inputs.map(input => hook(sessionKey, input));
        if (profiles.some(profile => profile !== undefined))
          return profiles.every(profile => profile === 'bypass') ? 'bypass' : 'restricted';
      } catch (error) {
        this.o.log('warn', `module ${mod.r.manifest.id}: inputProfile failed: ${error}`);
        return 'restricted';
      }
    }
    return undefined;
  }

  /**
   * A `message` schedule that is no peer's (`peerModule`) fires (`ModuleHooks.scheduledMessage`): the
   * first set-up module, in registration order, whose hook answers true sent it (as its client);
   * false when none did (the kernel sends it). A hook's throw or rejection is the firing's failure, as
   * it is (`final: true` ends the firing; anything else is tried again later, SC-1). Served from when
   * the daemon runs; while the modules stop it throws (the gateway stops its schedules first, so only
   * a stray call gets here): a module's client's schedule never goes out as the daemon's message, and
   * the firing is redone at the next start.
   */
  async scheduledMessage(a: { schedule: ScheduleView; operationId: string }): Promise<boolean> {
    if (this.stopping) throw new Error('the daemon is stopping: the firing is redone at the next start');
    for (const m of this.active()) {
      const hook = m.instance!.hooks?.scheduledMessage;
      if (!hook) continue;
      const got: unknown = await hook({ schedule: { ...a.schedule }, operationId: a.operationId });
      if (got === true) return true;
    }
    return false;
  }

  /**
   * The module a peer's schedule fires through (SC-3): the one it was set through (`module`), or, for
   * one set before schedules recorded it, the module whose `ModuleFields.schedules` its `createdBy`
   * starts with (registered, on or off). Undefined for anyone else's (the owner's, a host's, an agent's).
   */
  peerModule(s: Pick<ScheduleView, 'module' | 'createdBy'>): string | undefined {
    if (s.module !== undefined) return s.module;
    for (const [id, f] of this.o.registry.fields) if (f.schedules !== undefined && s.createdBy.startsWith(f.schedules)) return id;
    return undefined;
  }

  /**
   * A peer's schedule fires, set through `module` (SC-3): only that module answers, as its peer. A
   * message: its `ModuleHooks.scheduledMessage` sends it; a wake (`action: "host"`): its
   * `ModuleHooks.scheduledWake` says it still acts for it, and the caller hands it to the host. The
   * module not registered, off, without the hook, or answering anything but true: the firing is over
   * (`FinalFiringError`, SC-1) and nothing goes out, never as the daemon's; the schedule is kept
   * (`keep`: a one-shot stays at its time for the next start, when the module may act for the peer
   * again, SC-2). A hook's throw or rejection is the firing's failure, as it is. While the modules
   * stop it throws (redone at the next start).
   */
  async peerSchedule(a: { schedule: ScheduleView; operationId: string }, module: string): Promise<void> {
    if (this.stopping) throw new Error('the daemon is stopping: the firing is redone at the next start');
    const by = a.schedule.createdBy;
    const wake = a.schedule.action === 'host';
    const not = (why: string) => new FinalFiringError(`set by ${by} through module ${module}, which ${why}; ${wake ? 'not handed to the host' : 'not sent'}`, { keep: true });
    const m = this.all.find((x) => x.r.manifest.id === module);
    if (!m) throw not('this daemon does not have');
    if (!m.instance) throw not('is off');
    const hook = wake ? m.instance.hooks?.scheduledWake : a.schedule.action === 'message' ? m.instance.hooks?.scheduledMessage : undefined;
    const got: unknown = hook ? await hook({ schedule: { ...a.schedule }, operationId: a.operationId }) : false;
    if (got !== true) throw not(`does not act for ${by} now`);
  }

  /**
   * A local socket connection asks to be module `id`'s (`module.connect`, `ModuleInstance.connect`):
   * its answer, while it runs (started, not stopping); `unsupported` when no running module of that
   * id takes connections. A throw is answered `internal` (logged).
   */
  async connect(id: string, hello: unknown, conn: ModuleConnection): Promise<KernelOutcome> {
    const blank = blankSessionKeyField({ hello }, 'module.connect');
    if (blank) return { ok: false, code: 'bad_request', message: `${blank} must not be empty or blank` };
    const m = this.all.find((x) => x.r.manifest.id === id);
    if (!m?.started || this.stopping || !m.instance?.connect) return { ok: false, code: 'unsupported', message: `no running module ${JSON.stringify(id)} takes connections` };
    try {
      const r: unknown = await m.instance.connect(hello, conn);
      if (isObject(r) && r.ok === true) return { ok: true, value: r.value ?? {} };
      if (isObject(r) && r.ok === false && nonEmpty(r.code)) return { ok: false, code: r.code, message: typeof r.message === 'string' ? r.message : r.code };
      throw new Error('connect answered neither { ok: true, value } nor { ok: false, code, message }');
    } catch (e) {
      this.o.log('warn', `module ${id}: connect failed: ${(e as Error)?.message ?? String(e)}`);
      return { ok: false, code: 'internal', message: `module ${id} failed to take the connection` };
    }
  }

  /**
   * Phase A handover hook: run `prepareHandover()` concurrently on started modules that define it
   * (bounded by `MODULE_PREPARE_HANDOVER_MS` each) so slow child teardown (e.g. `executors.local`)
   * runs while channels and listeners are still open.
   */
  async prepareHandover(): Promise<{ timedOut: string[] }> {
    const timedOut: string[] = [];
    const tasks: Promise<void>[] = [];
    for (const m of [...this.all].reverse()) {
      if (!m.started || !m.instance?.prepareHandover) continue;
      const id = m.r.manifest.id;
      const run = Promise.resolve()
        .then(() => m.instance!.prepareHandover!())
        .catch((e: Error) => this.o.log('warn', `module ${id}: prepareHandover failed: ${e.message}`));
      tasks.push(
        withinTracked(run, MODULE_PREPARE_HANDOVER_MS).then((settled) => {
          if (!settled) {
            timedOut.push(id);
            this.o.log('warn', `module ${id}: prepareHandover timed out after ${MODULE_PREPARE_HANDOVER_MS} ms`);
          }
        }),
      );
    }
    await Promise.all(tasks);
    return { timedOut };
  }

  /** Step 4: stop the started modules in reverse order, each bounded (`MODULE_STOP_MS`); failures are logged. Their hooks are no longer called. */
  async stop(o?: ModuleStopOptions): Promise<{ timedOut: string[] }> {
    this.stopping = true;
    const timedOut: string[] = [];
    for (const m of [...this.all].reverse()) {
      if (!m.started) continue;
      m.started = false;
      const id = m.r.manifest.id;
      const stopping = Promise.resolve()
        .then(() => m.instance!.stop?.(o))
        .catch((e: Error) => this.o.log('warn', `module ${id}: stop failed: ${e.message}`));
      const settled = await withinTracked(stopping, MODULE_STOP_MS);
      if (!settled) {
        timedOut.push(id);
        this.o.log('warn', `module ${id}: stop timed out after ${MODULE_STOP_MS} ms`);
      }
    }
    return { timedOut };
  }

  private active(): Running[] {
    return this.all.filter((m) => m.instance !== undefined);
  }

  /** Whether the module `id` is on in the config and was set up (`HarnessKernel.moduleOn`): still true while it stops. */
  isOn(id: string): boolean {
    return this.all.some((m) => m.r.manifest.id === id && m.instance !== undefined);
  }

  /** The admin contributions of the modules that are on (`ModuleManifest.admin`: routes), each with its kernel context, in registration order. */
  adminContributions(): { id: string; admin: AdminContribution; kernel: KernelContext }[] {
    return this.active()
      .filter((m) => m.r.manifest.admin !== undefined && m.kernel !== undefined)
      .map((m) => ({ id: m.r.manifest.id, admin: m.r.manifest.admin!, kernel: m.kernel! }));
  }
}

/**
 * What the gateway gives every module's kernel context (`kernelContext` namespaces it per module):
 * existing capabilities of the gateway, late-bound (`ready` is false until setup returned).
 * Exported for an embedder that builds `KernelContext`s over a kernel of its own; it grows with
 * what the modules need (every member is required, so each G6 step that adds one is a breaking
 * change for such an embedder: packages/daemon/README.md lists them). `Gateway` implements it.
 */
export interface KernelBackend {
  ready(): boolean;
  log: Log;
  reportRestoreFailure?(failure: RestoreFailure): void;
  events(sessionKey: string, fromSeq: number): SessionEvent[];
  head(sessionKey: string): number;
  /** Optional O(1) U20 exit-check hint (`SessionLog.hasChecked`). */
  hasChecked?(sessionKey: string): boolean;
  /** Optional bounded backward log read (`SessionLog.readBefore`) for O(tail) replay on unchecked sessions. */
  readBefore?(sessionKey: string, beforeSeq: number, limit: number): { events: SessionEvent[]; more: boolean };
  /** The hub's subscription at tier `full` (`KernelContext.subscribe`). */
  subscribe(sessionKey: string, fromSeq: number | undefined): KernelSubscription;
  /** Backward durable event paging through the U20 external gate (`KernelContext.historyExternal`). */
  historyExternal?(sessionKey: string, o?: { before?: number; limit?: number }): SessionHistoryPage;
  /** Put a blob in the host's store (`KernelContext.blobs.put`). */
  putBlob(bytes: Uint8Array, meta: { mime: string; name?: string }): Promise<string>;
  /** Builtin-only stat and bounded range-read of a stored blob (`KernelContext.internalBlobs`). */
  statBlob?(ref: string): Promise<{ size: number; mime: string; name?: string } | undefined>;
  readBlobChunk?(ref: string, offset: number, length: number): Promise<{ bytes: Uint8Array; totalSize: number; mime: string; name?: string } | undefined>;
  /** Stat and bounded range-read of a blob one session's log names (`KernelContext.sessionBlobs`, SE-8). */
  statSessionBlob?(sessionKey: string, ref: string): Promise<{ size: number; mime: string; name?: string } | undefined>;
  readSessionBlobChunk?(sessionKey: string, ref: string, offset: number, length: number): Promise<{ bytes: Uint8Array; totalSize: number; mime: string; name?: string } | undefined>;
  appendNative(logKey: string, e: Parameters<KernelContext['appendNative']>[1]): void;
  /** `KernelContext.dispatches.list` (feature `dispatches`, EX-9): list durable dispatch records visible to `origin`. */
  dispatchedList(q: DispatchedQuery, origin: Origin): DispatchedAnswer;
  sessions(includeChildren?: boolean): AdminSession[];
  sessionTasks?: NonNullable<KernelContext['sessions']['tasks']>;
  knownSession(sessionKey: string): boolean;
  agentOf(sessionKey: string): string | undefined;
  roleHolder(label: string): string | undefined;
  roles(): { label: string; machine: string }[];
  /** `KernelContext.placement.of`: a session's `Placement` (undefined for one the daemon does not know). */
  placementOf(sessionKey: string): Placement | undefined;
  /** `KernelContext.placement.machines`: the `machines` frame's answer. */
  machines(): PlacementMachine[];
  /** `KernelContext.features`: what `host.hello` would list now. */
  features(): string[];
  /** `KernelContext.call`: one method of the catalog as `origin`, as the client wire answers it (`answerMethod`). */
  call(name: string, params: Record<string, unknown>, origin: Origin, signal?: AbortSignal): Promise<KernelMethodOutcome>;
  /** `KernelContext.sessions.create`: the `session.create` frame, as `origin`. */
  createSession(args: SessionCreateArgs & { opId: string }, origin: Origin): Promise<{ ok: true; value: SessionCreateAnswer } | { ok: false; code: string; message: string; detail?: Record<string, unknown> }>;
  /** `KernelContext.models.list`: the `models` frame's answer, as `origin` (a provider's details for the owner alone). */
  models(q: ModelsQuery, origin?: Origin): Promise<ModelsAnswer>;
  /** `KernelContext.sessions.past`: the `sessions.past` frame, as `origin`. */
  sessionsPast(q: SessionsPastQuery, origin: Origin): Promise<{ ok: true; value: SessionsPastAnswer } | { ok: false; code: string; message: string; detail?: Record<string, unknown> }>;
  /** `KernelContext.sessions.archive`: the `session.archive` frame, as `origin`. */
  archiveSession(sessionKey: string, archived: boolean, origin: Origin, opts?: { close?: boolean; force?: boolean }): Promise<{ ok: true; value: SessionArchiveAnswer } | { ok: false; code: string; message: string; detail?: Record<string, unknown> }>;
  /** `KernelContext.sessions.rename`: the `session.rename` frame, as `origin`. */
  renameSession(sessionKey: string, title: string | null, origin: Origin, opts?: { opId?: string }): Promise<{ ok: true; value: SessionRenameAnswer; seq?: number; replayed?: true } | { ok: false; code: string; message: string; detail?: Record<string, unknown>; replayed?: true }>;
  setSessionUpstream?(sessionKey: string, role: string | null, origin: Origin): KernelOutcome;
  /** `KernelContext.sessions.setRole`: the `session.role.set` frame, as `origin` (feature `session.role`). */
  setSessionRole?(sessionKey: string, role: string | null, origin: Origin, opts?: { opId?: string }): Promise<{ ok: true; value: SessionRoleAnswer; seq?: number; replayed?: true } | { ok: false; code: string; message: string; detail?: Record<string, unknown>; replayed?: true }>;
  /** `KernelContext.sessions.info`: the `session.info` frame, as `origin`. */
  sessionInfoQuery(q: SessionInfoQuery, origin: Origin): Promise<{ ok: true; value: SessionInfoAnswer } | { ok: false; code: string; message: string; detail?: Record<string, unknown> }>;
  /** `KernelContext.sessions.files`: the `session.files` frame, as `origin`. */
  sessionFiles(sessionKey: string, origin: Origin, opts?: { turnId?: string }): Promise<{ ok: true; value: SessionFilesAnswer } | { ok: false; code: string; message: string; detail?: Record<string, unknown> }>;
  sessionItemDiff(q: SessionItemDiffQuery, origin: Origin): Promise<{ ok: true; value: SessionItemDiffAnswer } | { ok: false; code: string; message: string; detail?: Record<string, unknown> }>;
  sessionDiffFile(q: SessionDiffFileQuery, origin: Origin): Promise<{ ok: true; value: SessionDiffFileAnswer } | { ok: false; code: string; message: string; detail?: Record<string, unknown> }>;
  sessionGitStatus(q: SessionGitStatusQuery, origin: Origin): Promise<{ ok: true; value: SessionGitStatusAnswer } | { ok: false; code: string; message: string; detail?: Record<string, unknown> }>;
  sessionGitDiff(q: SessionGitDiffQuery, origin: Origin): Promise<{ ok: true; value: SessionGitDiffAnswer } | { ok: false; code: string; message: string; detail?: Record<string, unknown> }>;
  sessionFsList(q: SessionFsListQuery, origin: Origin): Promise<{ ok: true; value: SessionFsListAnswer } | { ok: false; code: string; message: string; detail?: Record<string, unknown> }>;
  sessionFsRead(q: SessionFsReadQuery, origin: Origin): Promise<{ ok: true; value: SessionFsReadAnswer } | { ok: false; code: string; message: string; detail?: Record<string, unknown> }>;
  sessionFsFind(q: SessionFsFindQuery, origin: Origin): Promise<{ ok: true; value: SessionFsFindAnswer } | { ok: false; code: string; message: string; detail?: Record<string, unknown> }>;
  /** `KernelContext.sessions.close`: the `session.close` frame, as `origin`. */
  closeSession(sessionKey: string, opts: { force?: boolean }, origin: Origin): Promise<{ ok: true; value: SessionCloseAnswer } | { ok: false; code: string; message: string; detail?: Record<string, unknown> }>;
  /** `KernelContext.sessions.adopt`: the `session.adopt` frame, as `origin`. */
  adoptSession(args: SessionAdoptArgs, origin: Origin): Promise<{ ok: true; value: SessionAdoptAnswer } | { ok: false; code: string; message: string; detail?: Record<string, unknown> }>;
  sessionActivity?(args: ActivityControl & { sessionKey: string }, origin: Origin): Promise<{ ok: true; value: ActivityReply } | { ok: false; code: string; message: string }>;
  sessionCheckpoint?(args: SessionCheckpointArgs, origin: Origin): Promise<{ ok: true; value: SessionCheckpointAnswer } | { ok: false; code: string; message: string; detail?: Record<string, unknown> }>;
  forkSession(args: SessionForkArgs, origin: Origin): Promise<{ ok: true; value: SessionForkAnswer } | { ok: false; code: string; message: string; detail?: Record<string, unknown> }>;
  /** Feature `session.continue`: continue a session on a new one (another harness, provider or model), same machine and directory. */
  continueSession(args: SessionContinueArgs, origin: Origin): Promise<{ ok: true; value: SessionContinueAnswer } | { ok: false; code: string; message: string; detail?: Record<string, unknown> }>;
  /** `KernelContext.requests.list`: open pending requests visible to `origin` (feature `requests.list`). */
  requestsList(origin: Origin, opts?: { sessionKey?: string; includeParked?: boolean }): Promise<{ ok: true; value: RequestsListAnswer } | { ok: false; code: string; message: string; detail?: Record<string, unknown> }>;
  requestsAppointedList?(origin: Origin, query?: AppointedDecisionsListQuery): Promise<{ ok: true; value: AppointedDecisionsListAnswer } | { ok: false; code: string; message: string; detail?: Record<string, unknown> }>;
  requestsOverturn?(origin: Origin, args: RequestOverturnArgs): Promise<{ ok: true; value: RequestOverturnResult } | { ok: false; code: string; message: string; detail?: Record<string, unknown> }>;
  appointmentsList?(origin: Origin, opts?: { includeAll?: boolean }): Promise<{ ok: true; value: AppointmentsListAnswer } | { ok: false; code: string; message: string; detail?: Record<string, unknown> }>;
  appointmentsAdd?(origin: Origin, draft: AppointmentDraft): Promise<{ ok: true; value: Appointment } | { ok: false; code: string; message: string; detail?: Record<string, unknown> }>;
  appointmentsRemove?(origin: Origin, appointmentId: string): Promise<{ ok: true; value: { removed: boolean; appointment?: Appointment } } | { ok: false; code: string; message: string; detail?: Record<string, unknown> }>;
  rulesList?(origin: Origin, opts?: RulesListArgs): Promise<{ ok: true; value: RulesListResult } | { ok: false; code: string; message: string; detail?: Record<string, unknown> }>;
  rulesAdd?(origin: Origin, draft: IoRuleDraft): Promise<{ ok: true; value: RulesAddResult } | { ok: false; code: string; message: string; detail?: Record<string, unknown> }>;
  rulesRemove?(origin: Origin, ruleId: string): Promise<{ ok: true; value: RulesRemoveResult } | { ok: false; code: string; message: string; detail?: Record<string, unknown> }>;
  rulesTest?(origin: Origin, sample: IoRuleTestSample): Promise<{ ok: true; value: RulesTestResult } | { ok: false; code: string; message: string; detail?: Record<string, unknown> }>;
  rulesSetEnabled?(origin: Origin, ruleId: string, enabled: boolean): Promise<{ ok: true; value: RulesSetEnabledResult } | { ok: false; code: string; message: string; detail?: Record<string, unknown> }>;
  /** `KernelContext.requests.onChange`: live committed `request.opened` / `request.resolved` events visible to `origin`. */
  onRequestChange(origin: Origin, fn: (ev: RequestChangeEvent) => void): () => void;
  requestHistory?: NonNullable<KernelContext['requests']>['history'];
  /** `KernelContext.attention.onChange`: live committed `Attention` updates visible to `origin` (LN-11). */
  onAttentionChange(origin: Origin, fn: (sessionKey: string, attention: Attention) => void): () => void;
  /** `KernelContext.notices.read`: read the owner's durable feed (`WaitNotice[]`). */
  noticesRead(origin: Origin, opts?: { all?: boolean; after?: number; limit?: number }): Promise<{ ok: true; value: NoticesReadResult } | { ok: false; code: string; message: string; detail?: Record<string, unknown> }>;
  /** `KernelContext.notices.readGroups`: read notices across all owner feed groups, each tagged with its canonical `person`. */
  noticesReadGroups?(origin: Origin, opts?: { all?: boolean; after?: number; limit?: number }): Promise<{ ok: true; value: OwnerGroupsNoticesReadResult } | { ok: false; code: string; message: string; detail?: Record<string, unknown> }>;
  /** `KernelContext.notices.ack`: ack rows in the owner's (or specified owner group's) durable feed. */
  noticesAck(origin: Origin, opts: { upTo?: number; seq?: number; person?: string }): Promise<{ ok: true; value: { acked: number; unread: number } } | { ok: false; code: string; message: string; detail?: Record<string, unknown> }>;
  deliverLetter?(eventId: string, text: string): void;
  /** `KernelContext.notices.onChange`: subscribe to new rows and read transitions in the owner's durable feed. */
  onNoticeChange(origin: Origin, fn: (notice: WaitNotice) => void): () => void;
  /** `KernelContext.notices.onGroupChange`: subscribe to new rows and read transitions across all owner feed groups. */
  onNoticeGroupChange?(origin: Origin, fn: (entry: OwnerGroupNotice) => void): () => void;
  /** `KernelContext.deliveries.list`: list durable feed channel delivery receipts (owner-only). */
  deliveriesList(origin: Origin, opts?: DeliveriesListQuery): Promise<{ ok: true; value: DeliveriesListAnswer } | { ok: false; code: string; message: string; detail?: Record<string, unknown> }>;
  /** `KernelContext.deliveries.onChange`: subscribe to live feed channel delivery receipt updates (owner-only). */
  onDeliveryChange(origin: Origin, fn: (receipt: FeedDelivery) => void): () => void;
  /** `KernelContext.items.list`: list unified IO item records (owner-only). */
  itemsList?(origin: Origin, opts?: ItemsListQuery): Promise<{ ok: true; value: ItemsListAnswer } | { ok: false; code: string; message: string; detail?: Record<string, unknown> }>;
  /** `KernelContext.items.onChange`: subscribe to live IO item record updates (owner-only). */
  onItemChange?(origin: Origin, fn: (item: IoItemRecord) => void): () => void;
  /** `KernelContext.agents.list`: reachable agent sessions (owner-only, feature `agents.list`). */
  agentsList?(origin: Origin): Promise<{ ok: true; value: AgentsListAnswer } | { ok: false; code: string; message: string; detail?: Record<string, unknown> }>;
  /** `KernelContext.far.relay` (feature `reach.far`, RF-25): set the module's relay to linked deployments. */
  farRelay?(r: FarRelay): () => void;
  /** `KernelContext.far.receive` (feature `reach.far`, RF-25): a call that came from a linked deployment. */
  farReceive?(link: string, call: FarCall): Promise<FarOutcome>;
  /** `KernelContext.waits.turnNoticeAfterMs`: configured automatic completed-turn notice threshold (0 by default). */
  turnNoticeAfterMs(): number;
  /** `KernelContext.waits.add`: register a durable wait (feature `waits`). */
  waitsAdd(origin: Origin, req: WaitAddRequest): Promise<{ ok: true; value: Wait } | { ok: false; code: string; message: string; detail?: Record<string, unknown> }>;
  /** `KernelContext.waits.remove`: stop a durable wait (feature `waits`). */
  waitsRemove(origin: Origin, id: string): Promise<{ ok: true; value: Wait } | { ok: false; code: string; message: string; detail?: Record<string, unknown> }>;
  /** `KernelContext.waits.list`: list durable waits visible to `origin` (feature `waits`). */
  waitsList(origin: Origin, filter?: { child?: string; waiter?: string }): Promise<{ ok: true; value: Wait[] } | { ok: false; code: string; message: string; detail?: Record<string, unknown> }>;
  status(): AdminStatus;
  stopping(): boolean;
  policy(): Policy;
  flag(name: string): string | undefined;
  setFlag(name: string, value: string | undefined): void;
  db(): KernelDatabase;
  topic(sessionKey: string): Topic | undefined;
  siblings(sessionKey: string): Topic[];
  titleSource(topicId: string): 'auto' | 'explicit' | undefined;
  /** Set while still auto and `expected` (U20: once the scoped host allowed it), then the cards that show it refreshed (`KernelContext.topics.setAutoTitle`). */
  setAutoTitle(topicId: string, expected: string | undefined, title: string, turnId: string | undefined): Promise<boolean>;
  /** A watch as the session's agent, delivering into the session (`KernelContext.watches.add`). */
  addWatch(sessionKey: string, draft: WatchDraft): Promise<KernelWatchResult>;
  removeWatch(sessionKey: string, id: string): Promise<KernelUnwatchResult>;
  listWatches(sessionKey: string): Watch[];
  /** A schedule as the session's agent (`KernelContext.schedules.add`): a route only from its running turn `turnId`, where it may send. */
  addSchedule(sessionKey: string, draft: ScheduleDraft, turnId: string | undefined): Promise<KernelScheduleResult>;
  removeSchedule(sessionKey: string, id: string): Promise<KernelUnscheduleResult>;
  listSchedules(sessionKey: string): ScheduleView[];
  /** A schedule as a peer of `module` (`KernelContext.schedules.addAs`; the origin is checked before): it fires only through that module (SC-3). */
  addScheduleAs(origin: Origin, draft: ScheduleDraft, module: string): Promise<KernelScheduleResult>;
  removeScheduleAs(origin: Origin, id: string): Promise<KernelUnscheduleResult>;
  /** The schedules the origin set (`creatorOf`). */
  listSchedulesAs(origin: Origin): ScheduleView[];
  /** Durable follow-up timers and unified owner-scoped timer/schedule controls (`KernelContext.timers`, feature `timers.wake`). */
  timers?: KernelTimers;
  /** Read-only two-slot keeper status and change notifications (`KernelContext.slots`, feature `host.slots`, TS-10). */
  slots?: KernelSlots;
  /** Shared host HTTP/WS mux seam (`KernelContext.http`, present on shared-host tenants; undefined standalone, TN-5). */
  http?: KernelHttp;
  /** Read-only host release metadata (`KernelContext.release`). */
  release?: KernelReleaseInfo;
  /** The kernel's handover of the running turn `turnId` under TP-1 (`KernelContext.topics.rotate` / `switch`). */
  rotateTopic(sessionKey: string, turnId: string, a: { title: string; summary: string; operationId: string }): Promise<ModuleTopicHandover>;
  switchTopic(sessionKey: string, turnId: string, a: { topicId: string; operationId: string }): Promise<ModuleTopicHandover>;
  /** The kernel's live mechanism (`KernelContext.live`). */
  joinLive(sessionKey: string, turnId: string, a: { target: string; channel?: string; instructions?: string; voice?: string }): Promise<{ liveId: string; title: string; route: string }>;
  sayLive(sessionKey: string, text: string, a: { operationId: string; turnId: string }): Promise<void>;
  leaveLive(sessionKey: string): Promise<boolean>;
  /** The running channels that can open a live (`KernelContext.live.channels`). */
  liveChannels(): string[];
  /** The sessions with a running live (`KernelContext.live.running`). */
  liveSessions(): string[];
  /** The tools an agent's sessions are offered (`KernelContext.agents.tools`). */
  agentTools(agent: string | undefined): string[];
  /** The agents a chat may talk to (`KernelContext.agents.names`). */
  agentNames(): string[];
  identify(a: IdentifyArgs): Identity;
  /** One owner's extra identity entries (a module's, by id), merged with the others'. */
  setExtraIdentities(owner: string, entries: IdentityEntry[]): void;
  newTopic(agent: string, conversation: string, title: string | undefined): string;
  conversationAgent(conversation: string): string | undefined;
  /** Throws for an agent a chat may not talk to. */
  setConversationAgent(conversation: string, agent: string): void;
  record(e: RouteExplanation & { at: number }): void;
  hasLane(sessionKey: string): boolean;
  openLane(
    sessionKey: string,
    agent: string | undefined,
    opts?: {
      cwd?: string;
      env?: Record<string, string>;
      disallowedTools?: readonly string[];
      allowedMcpTools?: readonly string[];
      isolatedPosture?: boolean;
      loopGuardExemptPrincipals?: readonly string[];
      eager?: boolean;
      reset?: boolean;
      resume?: string;
      place?: { instance: string };
    },
  ): Promise<{ workerPid?: number } | void>;
  /** A module's agent outside the config (`KernelContext.agents.provide`). */
  provideAgent?(name: string, adapter: HarnessAdapter): void;
  /** `KernelContext.agents.placed`. */
  placedAgent?(instance: string, kind: string | undefined): string | undefined;
  laneWorkerPid?(sessionKey: string): number | undefined;
  closeLane?(sessionKey: string, reason?: string): Promise<void>;
  setSessionInstructions?(sessionKey: string, instructions: string | null): Promise<void>;
  command(cmd: ClientCommand, origin: Origin): Promise<KernelOutcome>;
  /** The lane's answer to the input (the lane opened when it is not). */
  laneInput(sessionKey: string, input: InputRecord, mode: 'queue' | 'steer' | 'interrupt', expectedTurnId?: string): Promise<KernelInputResult>;
  /** Take a caller's queued inputs out of the queue (`KernelContext.lanes.withdraw`): those of `inputIds` whose origin matches `kind` and `principal`; the ids taken. */
  laneWithdraw(sessionKey: string, inputIds: string[], principal: string, kind?: 'peer' | 'human'): Promise<string[]>;
  laneManageQueue?: ManageQueue;
  laneSteerStatus?: KernelContext['lanes']['steerStatus'];
  laneSteerQueued?: KernelContext['lanes']['steerQueued'];
  /** What a module (`module`: its id, which names the ephemeral turn's session, profile and input) may run beside the lane (`KernelContext.lanes.harness`). */
  laneHarness(sessionKey: string, module: string): KernelLaneHarness | undefined;
  /** What a session's next turn runs, and what is set for it (`KernelContext.runConfig`). */
  sessionRun(sessionKey: string): KernelSessionRun;
  /** Throws for a preset the module providing named run defaults does not give, and for what `session.config.set` refuses (with its `code`); `by` goes in `config.changed`. */
  setSessionRun(sessionKey: string, o: KernelRunOverrides, by: string): void;
  /** `KernelContext.runConfig.config`: the `session.config` frame's answer. */
  sessionConfig(sessionKey: string): SessionConfig;
  /** `KernelContext.runConfig.change`: the `session.config.set` frame, as `origin`. */
  changeSessionConfig(sessionKey: string, set: SessionConfigSet & { lenient?: boolean }, origin: Origin): Promise<KernelRunConfigChange>;
  presets(): KernelPreset[];
  offering(cap: 'plan' | 'ownerProfileSwitch'): string[];
  channelFor(route: { channel: string; account: string }): ChannelAdapter | undefined;
  resolveRoute(route: ReplyRoute): { ok: true; route: ReplyRoute } | { ok: false; message: string };
  send(route: ReplyRoute, msg: RenderedMessage, a: { operationId: string; sessionKey: string; turnId?: string; external?: ExternalSender }): Promise<KernelSendResult | undefined>;
  settled(operationId: string): KernelSettledSend | undefined;
  outbound(from: TurnContext, to: ReplyRoute, content: RenderedMessage | undefined): Promise<'allow' | 'deny' | KernelHold>;
  /** Settle a send held at the outbound check (`KernelContext.hold`). */
  hold(route: ReplyRoute, a: { operationId: string; sessionKey: string; external?: ExternalSender; reason?: string }): KernelSendResult;
  /** The owner's principals and fixed session (`KernelContext.owner`). */
  owner(): { principals: string[]; sessionKey?: string };
  /** All principals with owner standing (effective configured/active-host owner identities plus local owner principal when labelled `owner`). */
  allOwners?(): string[];
  ownerRoute(): ReplyRoute | null;
  redispatch(item: InboundItem, o: { by: string; session?: SessionScope; agent?: string; on?: 'dispatch' | 'context'; note?: string }): Promise<{ ok: true; sessionKey: string; inputId: string } | { ok: false; code: string; message: string }>;
  /** `KernelContext.causeOf`: the cause the outbox gives a send of that turn; undefined for a turn the session's lane does not know. */
  causeOf(sessionKey: string, turnId: string): { hop: number; chain: string } | undefined;
  /** `KernelContext.sentBy`: the session whose turn delivered that platform message. */
  sentBy?(channel: string, providerMessageId: string): { sessionKey: string; turnId: string } | undefined;
  explain(inputId: string, chain: boolean): KernelOutcome;
  hostConnected(): boolean;
  hostAnswers(hook: string): boolean;
  hostHeldBy(hook: 'outbound' | 'external'): string | undefined;
  hostExternal(args: ExternalCalloutArgs): Promise<ExternalCalloutAnswer>;
  isHostToken(token: string): boolean;
  agentRpc?(req: KernelAgentRpcRequest): ReturnType<NonNullable<KernelContext['agentRpc']>>;
  mintSessionToken?(args: { hostId: string; sessionKey: string; agent?: string; machineId: string; bid: string; esid?: string }): { token: string; tokenHash: string };
  bindSessionTokenEsid?(tokenHash: string, esid: string): void;
  hasActiveSessionToken?(sessionKey: string, bid: string): boolean;
  revokeMachineTokens?(machineId: string): void;
  revokeBindingTokens?(bid: string): void;
  retryDeferredListen?(): void;
  reopenDrivenPane?(sessionKey: string): Promise<boolean>;
}

const frozenPolicies = new WeakMap<Policy, Policy>();

/** The policy as a module sees it (`KernelContext.policy`): a frozen copy (its hooks, never a way to replace them). */
function frozenPolicy(p: Policy): Policy {
  let f = frozenPolicies.get(p);
  if (!f) frozenPolicies.set(p, (f = Object.freeze({ ...p })));
  return f;
}

/** One module's `KernelContext` over the gateway's backend: its log prefix, its records namespace, its own extra identities. */
export function kernelContext(id: string, k: KernelBackend, ownerBy?: readonly OwnerByRule[], builtin = false): KernelContext {
  const live = (): KernelBackend => {
    if (!k.ready()) throw new Error(`module ${id}: the kernel is not ready during setup (only id and log are)`);
    return k;
  };
  const flag = (name: string) => `module:${id}:${name}`;
  const text = (v: unknown, what = 'sessionKey'): string => {
    if (typeof v !== 'string') throw new Error(`module ${id}: ${what} must be a string`);
    return v;
  };
  const writeKey = (value: unknown, what = 'sessionKey'): string => {
    const key = text(value, what);
    if (!key.trim()) throw Object.assign(new Error(`module ${id}: ${what} must not be empty or blank`), { code: 'bad_request' });
    return key;
  };
  const checkKeys = (operation: string, args: unknown): void => {
    const blank = blankSessionKeyField(args, operation);
    if (blank) throw Object.assign(new Error(`module ${id}: ${operation}: ${blank} must not be empty or blank`), { code: 'bad_request' });
  };
  return {
    ...(k.hasChecked ? { [EXTERNAL_HAS_CHECKED]: (sessionKey: string) => live().hasChecked!(text(sessionKey)) } : {}),
    id,
    log: (level, msg, data) => k.log(level, `module ${id}: ${msg}`, data),
    ...(k.reportRestoreFailure ? { reportRestoreFailure: (f: RestoreFailure) => live().reportRestoreFailure?.(f) } : {}),
    events: (sessionKey, fromSeq) => live().events(text(sessionKey), fromSeq ?? 0),
    head: (sessionKey) => live().head(text(sessionKey)),
    subscribe: (sessionKey, o) => {
      const fromSeq = o?.fromSeq;
      if (fromSeq !== undefined && (typeof fromSeq !== 'number' || !Number.isInteger(fromSeq) || fromSeq < 0)) throw new Error(`module ${id}: subscribe: fromSeq must be a seq (an integer, 0 or more)`);
      return live().subscribe(text(sessionKey, 'subscribe: sessionKey'), fromSeq);
    },
    subscribeExternal: (sessionKey, o) => {
      const key = text(sessionKey, 'subscribeExternal: sessionKey');
      const fromSeq = o?.fromSeq ?? 0;
      if (typeof fromSeq !== 'number' || !Number.isInteger(fromSeq) || fromSeq < 0) throw new Error(`module ${id}: subscribeExternal: fromSeq must be a seq (an integer, 0 or more)`);
      const tail = o?.tail;
      if (tail !== undefined && (typeof tail !== 'number' || !Number.isInteger(tail) || tail < 1)) {
        throw new Error(`module ${id}: subscribeExternal: tail must be a positive integer`);
      }
      const k = live();
      const source: ExternalSource = {
        events: (s, from) => k.events(s, from ?? 0),
        head: (s) => k.head(s),
        ...(k.hasChecked ? { hasChecked: (s) => k.hasChecked!(s) } : {}),
        ...(k.readBefore ? { readBefore: (s, beforeSeq, limit) => k.readBefore!(s, beforeSeq, limit) } : {}),
        subscribe: (s, a) => k.subscribe(s, a?.fromSeq),
      };
      // The log is read and the subscription opened with nothing in between: every event after `fromSeq`, once.
      const r = replayWithFold(source, key, fromSeq, tail);
      const view = new ExternalView(source, key, {
        fromSeq: r.head,
        waiting: r.waiting,
        ...(r.preFold ? { preFold: r.preFold } : {}),
      });
      return {
        head: r.head,
        replayed: r.shown,
        ...(r.truncated ? { truncated: true } : {}),
        get dropped() {
          return view.dropped;
        },
        close: () => view.close(),
        [Symbol.asyncIterator]: () => view[Symbol.asyncIterator](),
      };
    },
    historyExternal: (sessionKey, o) => {
      const key = text(sessionKey, 'historyExternal: sessionKey');
      const before = o?.before;
      const limit = o?.limit;
      if (before !== undefined && (typeof before !== 'number' || !Number.isInteger(before) || before < 0)) {
        throw new Error(`module ${id}: historyExternal: before must be a seq (an integer, 0 or more)`);
      }
      if (limit !== undefined && (typeof limit !== 'number' || !Number.isInteger(limit) || limit < 1 || limit > SESSION_HISTORY_LIMIT_MAX)) {
        throw new Error(`module ${id}: historyExternal: limit must be an integer between 1 and ${SESSION_HISTORY_LIMIT_MAX}`);
      }
      const k = live();
      if (k.historyExternal) return k.historyExternal(key, { ...(before !== undefined ? { before } : {}), ...(limit !== undefined ? { limit } : {}) });
      const source: ExternalSource = { events: (s, from) => k.events(s, from ?? 0), subscribe: (s, a) => k.subscribe(s, a?.fromSeq) };
      const cap = limit ?? 200;
      const all = replay(source, key, 0).shown;
      const eligible = before !== undefined ? all.filter((e) => e.seq < before) : all;
      if (eligible.length <= cap) return { events: eligible, more: false };
      const cut = eligible.length - cap;
      return { events: eligible.slice(cut), from: eligible[cut - 1]!.seq, more: true };
    },
    blobs: {
      put: async (bytes, meta) => {
        if (!(bytes instanceof Uint8Array)) throw new Error(`module ${id}: blobs.put takes the bytes as a Uint8Array`);
        return live().putBlob(bytes, { mime: text(meta?.mime, 'blobs.put: mime'), ...(meta?.name !== undefined ? { name: text(meta.name, 'blobs.put: name') } : {}) });
      },
    },
    ...(builtin && k.statBlob && k.readBlobChunk
      ? {
          internalBlobs: {
            stat: (ref) => live().statBlob!(text(ref, 'internalBlobs.stat: ref')),
            readChunk: (ref, offset, length) => {
              const r = text(ref, 'internalBlobs.readChunk: ref');
              if (typeof offset !== 'number' || !Number.isInteger(offset) || offset < 0) {
                throw new Error(`module ${id}: internalBlobs.readChunk: offset must be a non-negative integer`);
              }
              if (typeof length !== 'number' || !Number.isInteger(length) || length < 1) {
                throw new Error(`module ${id}: internalBlobs.readChunk: length must be a positive integer`);
              }
              return live().readBlobChunk!(r, offset, length);
            },
          },
        }
      : {}),
    ...(k.statSessionBlob && k.readSessionBlobChunk
      ? {
          sessionBlobs: {
            stat: (sessionKey, ref) => live().statSessionBlob!(text(sessionKey, 'sessionBlobs.stat: sessionKey'), text(ref, 'sessionBlobs.stat: ref')),
            readChunk: (sessionKey, ref, offset, length) => {
              const key = text(sessionKey, 'sessionBlobs.readChunk: sessionKey');
              const r = text(ref, 'sessionBlobs.readChunk: ref');
              if (typeof offset !== 'number' || !Number.isInteger(offset) || offset < 0) {
                throw new Error(`module ${id}: sessionBlobs.readChunk: offset must be a non-negative integer`);
              }
              if (typeof length !== 'number' || !Number.isInteger(length) || length < 1 || length > SESSION_BLOB_CHUNK_MAX) {
                throw new Error(`module ${id}: sessionBlobs.readChunk: length must be an integer from 1 to ${SESSION_BLOB_CHUNK_MAX}`);
              }
              return live().readSessionBlobChunk!(key, r, offset, length);
            },
          },
        }
      : {}),
    appendNative: (logKey, e) => live().appendNative(logKey, e),
    dispatches: {
      list: (query, origin) => {
        if (query !== undefined && !isObject(query)) throw new Error(`module ${id}: dispatches.list takes { by?, of?, orphaned?, active?, limit? }`);
        if (!isObject(origin)) throw new Error(`module ${id}: dispatches.list takes the caller's origin`);
        return live().dispatchedList(query ?? {}, origin);
      },
    },
    sessions: {
      list: (opts?: { includeChildren?: boolean }) =>
        live()
          .sessions(opts?.includeChildren === true)
          .filter((s) => !isInternalStreamKey(s.sessionKey)),
      tasks: (sessionKey) => !isInternalStreamKey(sessionKey) && live().knownSession(text(sessionKey)) ? live().sessionTasks?.(sessionKey) : undefined,
      known: (sessionKey) => !isInternalStreamKey(sessionKey) && live().knownSession(text(sessionKey)),
      agentOf: (sessionKey) => live().agentOf(text(sessionKey)),
      roleHolder: (label) => live().roleHolder(label),
      roles: () => live().roles(),
      create: (args, origin) => {
        if (!isObject(args) || !nonEmpty((args as { opId?: unknown }).opId)) throw new Error(`module ${id}: sessions.create takes { opId, … }`);
        return live().createSession(args, origin);
      },
      past: (q, origin) => {
        if (q !== undefined && !isObject(q)) throw new Error(`module ${id}: sessions.past takes { machine?, cwd?, … }`);
        if (!isObject(origin)) throw new Error(`module ${id}: sessions.past takes the caller's origin`);
        return live().sessionsPast(q ?? {}, origin);
      },
      archive: (sessionKey, archived, origin, opts) => {
        if (typeof archived !== 'boolean') throw new Error(`module ${id}: sessions.archive takes (sessionKey, archived: boolean, origin)`);
        if (!isObject(origin)) throw new Error(`module ${id}: sessions.archive takes the caller's origin`);
        const o = isObject(opts) ? opts : {};
        return live().archiveSession(text(sessionKey, 'sessions.archive: sessionKey'), archived, origin, { ...(typeof o.close === 'boolean' ? { close: o.close } : {}), ...(o.force === true ? { force: true } : {}) });
      },
      rename: async (sessionKey, title, origin, opts) => {
        if (title !== null && typeof title !== 'string') throw new Error(`module ${id}: sessions.rename takes (sessionKey, title: string | null, origin)`);
        if (!isObject(origin)) throw new Error(`module ${id}: sessions.rename takes the caller's origin`);
        if (!builtin) {
          const refused = moduleOriginRefusal(origin, live().owner().principals, ownerBy, live().allOwners?.());
          if (refused) throw new Error(`module ${id}: sessions.rename refused origin (${refused})`);
        }
        const o = isObject(opts) ? opts : {};
        return live().renameSession(writeKey(sessionKey, 'sessions.rename: sessionKey'), title, origin, { ...(typeof o.opId === 'string' ? { opId: o.opId } : {}) });
      },
      setUpstream: async (sessionKey, role, origin) => {
        if (!isObject(origin) || (role !== null && typeof role !== 'string')) throw new Error(`module ${id}: invalid sessions.setUpstream arguments`);
        if (!builtin) {
          const refused = moduleOriginRefusal(origin, live().owner().principals, ownerBy, live().allOwners?.());
          if (refused) throw new Error(`module ${id}: sessions.setUpstream refused origin (${refused})`);
        }
        return live().setSessionUpstream?.(writeKey(sessionKey, 'sessions.setUpstream: sessionKey'), role, origin) ?? { ok: false, code: 'unsupported', message: 'cannot set upstream' };
      },
      setRole: async (sessionKey, role, origin, opts) => {
        if (role !== null && typeof role !== 'string') throw new Error(`module ${id}: sessions.setRole takes (sessionKey, role: string | null, origin)`);
        if (!isObject(origin)) throw new Error(`module ${id}: sessions.setRole takes the caller's origin`);
        if (!builtin) {
          const refused = moduleOriginRefusal(origin, live().owner().principals, ownerBy, live().allOwners?.());
          if (refused) throw new Error(`module ${id}: sessions.setRole refused origin (${refused})`);
        }
        const fn = live().setSessionRole;
        if (!fn) return { ok: false as const, code: 'unsupported', message: 'session roles are not supported by this host' };
        const o = isObject(opts) ? opts : {};
        return fn.call(live(), writeKey(sessionKey, 'sessions.setRole: sessionKey'), role, origin, { ...(typeof o.opId === 'string' ? { opId: o.opId } : {}) });
      },
      info: async (q, origin) => {
        if (!isObject(q)) throw new Error(`module ${id}: sessions.info takes ({ sessionKey } | { machine, kind, nativeId }, origin)`);
        if (!isObject(origin)) throw new Error(`module ${id}: sessions.info takes the caller's origin`);
        if (!builtin) {
          const refused = moduleOriginRefusal(origin, live().owner().principals, ownerBy, live().allOwners?.());
          if (refused) throw new Error(`module ${id}: sessions.info refused origin (${refused})`);
        }
        if ('sessionKey' in q) text(q.sessionKey);
        return live().sessionInfoQuery(q as SessionInfoQuery, origin);
      },
      files: async (sessionKey, origin, opts) => {
        if (!isObject(origin)) throw new Error(`module ${id}: sessions.files takes (sessionKey, origin)`);
        if (!builtin) {
          const refused = moduleOriginRefusal(origin, live().owner().principals, ownerBy, live().allOwners?.());
          if (refused) throw new Error(`module ${id}: sessions.files refused origin (${refused})`);
        }
        const o = isObject(opts) && typeof opts.turnId === 'string' && opts.turnId ? { turnId: opts.turnId } : undefined;
        return live().sessionFiles(text(sessionKey, 'sessions.files: sessionKey'), origin, o);
      },
      itemDiff: async (q, origin) => {
        if (!isObject(q)) throw new Error(`module ${id}: sessions.itemDiff takes (query, origin)`);
        if (!isObject(origin)) throw new Error(`module ${id}: sessions.itemDiff takes the caller's origin`);
        if (!builtin) {
          const refused = moduleOriginRefusal(origin, live().owner().principals, ownerBy, live().allOwners?.());
          if (refused) throw new Error(`module ${id}: sessions.itemDiff refused origin (${refused})`);
        }
        if ('sessionKey' in q) text(q.sessionKey);
        return live().sessionItemDiff(q as SessionItemDiffQuery, origin);
      },
      diffFile: async (q, origin) => {
        if (!isObject(q)) throw new Error(`module ${id}: sessions.diffFile takes (query, origin)`);
        if (!isObject(origin)) throw new Error(`module ${id}: sessions.diffFile takes the caller's origin`);
        if (!builtin) {
          const refused = moduleOriginRefusal(origin, live().owner().principals, ownerBy, live().allOwners?.());
          if (refused) throw new Error(`module ${id}: sessions.diffFile refused origin (${refused})`);
        }
        if ('sessionKey' in q) text(q.sessionKey);
        return live().sessionDiffFile(q as SessionDiffFileQuery, origin);
      },
      gitStatus: async (q, origin) => {
        if (!isObject(q)) throw new Error(`module ${id}: sessions.gitStatus takes (query, origin)`);
        if (!isObject(origin)) throw new Error(`module ${id}: sessions.gitStatus takes the caller's origin`);
        if (!builtin) {
          const refused = moduleOriginRefusal(origin, live().owner().principals, ownerBy, live().allOwners?.());
          if (refused) throw new Error(`module ${id}: sessions.gitStatus refused origin (${refused})`);
        }
        if ('sessionKey' in q) text(q.sessionKey);
        return live().sessionGitStatus(q as SessionGitStatusQuery, origin);
      },
      gitDiff: async (q, origin) => {
        if (!isObject(q)) throw new Error(`module ${id}: sessions.gitDiff takes (query, origin)`);
        if (!isObject(origin)) throw new Error(`module ${id}: sessions.gitDiff takes the caller's origin`);
        if (!builtin) {
          const refused = moduleOriginRefusal(origin, live().owner().principals, ownerBy, live().allOwners?.());
          if (refused) throw new Error(`module ${id}: sessions.gitDiff refused origin (${refused})`);
        }
        if ('sessionKey' in q) text(q.sessionKey);
        return live().sessionGitDiff(q as SessionGitDiffQuery, origin);
      },
      fsList: async (q, origin) => {
        if (!isObject(q)) throw new Error(`module ${id}: sessions.fsList takes (query, origin)`);
        if (!isObject(origin)) throw new Error(`module ${id}: sessions.fsList takes the caller's origin`);
        if (!builtin) {
          const refused = moduleOriginRefusal(origin, live().owner().principals, ownerBy, live().allOwners?.());
          if (refused) throw new Error(`module ${id}: sessions.fsList refused origin (${refused})`);
        }
        if ('sessionKey' in q) text(q.sessionKey);
        return live().sessionFsList(q as SessionFsListQuery, origin);
      },
      fsRead: async (q, origin) => {
        if (!isObject(q)) throw new Error(`module ${id}: sessions.fsRead takes (query, origin)`);
        if (!isObject(origin)) throw new Error(`module ${id}: sessions.fsRead takes the caller's origin`);
        if (!builtin) {
          const refused = moduleOriginRefusal(origin, live().owner().principals, ownerBy, live().allOwners?.());
          if (refused) throw new Error(`module ${id}: sessions.fsRead refused origin (${refused})`);
        }
        if ('sessionKey' in q) text(q.sessionKey);
        return live().sessionFsRead(q as SessionFsReadQuery, origin);
      },
      fsFind: async (q, origin) => {
        if (!isObject(q)) throw new Error(`module ${id}: sessions.fsFind takes (query, origin)`);
        if (!isObject(origin)) throw new Error(`module ${id}: sessions.fsFind takes the caller's origin`);
        if (!builtin) {
          const refused = moduleOriginRefusal(origin, live().owner().principals, ownerBy, live().allOwners?.());
          if (refused) throw new Error(`module ${id}: sessions.fsFind refused origin (${refused})`);
        }
        if ('sessionKey' in q) text(q.sessionKey);
        return live().sessionFsFind(q as SessionFsFindQuery, origin);
      },
      close: (sessionKey, opts, origin) => {
        if (!isObject(origin)) throw new Error(`module ${id}: sessions.close takes (sessionKey, { force? }, origin)`);
        return live().closeSession(text(sessionKey, 'sessions.close: sessionKey'), { ...(isObject(opts) && opts.force === true ? { force: true } : {}) }, origin);
      },
      adopt: async (args, origin) => {
        if (!isObject(args)) throw new Error(`module ${id}: sessions.adopt takes ({ ref?, machine?, pane?, nativeId? }, origin)`);
        if (!isObject(origin)) throw new Error(`module ${id}: sessions.adopt takes the caller's origin`);
        const refused = moduleOriginRefusal(origin, live().owner().principals, ownerBy, live().allOwners?.());
        if (refused) throw new Error(`module ${id}: sessions.adopt refused origin (${refused})`);
        return live().adoptSession(args as SessionAdoptArgs, origin);
      },
      activity: async (args, origin) => {
        if (!isObject(args) || !isObject(origin)) throw new Error('sessions.activity takes (args, origin)');
        const refused = moduleOriginRefusal(origin, live().owner().principals, ownerBy, live().allOwners?.());
        if (refused) throw new Error('sessions.activity refused origin');
        const backend = live();
        if (!backend.sessionActivity) return { ok: false, code: 'unsupported', message: 'This host has no task controls' };
        return backend.sessionActivity(args, origin);
      },
      checkpoint: async (args, origin) => {
        if (!isObject(args) || !isObject(origin)) throw new Error('sessions.checkpoint takes (args, origin)');
        const refused = moduleOriginRefusal(origin, live().owner().principals, ownerBy, live().allOwners?.());
        if (refused) throw new Error('sessions.checkpoint refused origin');
        const backend = live();
        if (!backend.sessionCheckpoint) return { ok: false, code: 'unsupported', message: 'No checkpoint support' };
        return backend.sessionCheckpoint(args, origin);
      },
      fork: async (args, origin) => {
        if (!isObject(args) || !isObject(origin)) throw new Error(`module ${id}: sessions.fork takes (args, origin)`);
        const refused = moduleOriginRefusal(origin, live().owner().principals, ownerBy, live().allOwners?.());
        if (refused) throw new Error(`module ${id}: sessions.fork refused origin (${refused})`);
        return live().forkSession(args, origin);
      },
      continue: async (args, origin) => {
        if (!isObject(args) || !nonEmpty((args as { sessionKey?: unknown }).sessionKey) || !nonEmpty((args as { opId?: unknown }).opId)) throw new Error(`module ${id}: sessions.continue takes ({ sessionKey, opId, harness?, provider?, model?, effort?, pane?, retire? }, origin)`);
        if (!isObject(origin)) throw new Error(`module ${id}: sessions.continue takes the caller's origin`);
        const refused = moduleOriginRefusal(origin, live().owner().principals, ownerBy, live().allOwners?.());
        if (refused) throw new Error(`module ${id}: sessions.continue refused origin (${refused})`);
        return live().continueSession(args as SessionContinueArgs, origin);
      },
    },
    models: {
      // A provider's details only as an owner's origin this module may give (`moduleOriginRefusal`); any other: without them.
      list: (q, origin) => {
        checkKeys('models', q);
        return live().models(isObject(q) ? q : {}, isObject(origin) && (builtin || !moduleOriginRefusal(origin, live().owner().principals, ownerBy, live().allOwners?.())) ? origin : undefined);
      },
    },
    placement: {
      of: (sessionKey) => live().placementOf(text(sessionKey, 'placement.of: sessionKey')),
      machines: () => live().machines(),
    },
    requests: {
      list: async (origin, opts) => {
        if (!isObject(origin)) throw new Error(`module ${id}: requests.list takes the caller's origin`);
        if (!builtin) {
          const refused = moduleOriginRefusal(origin, live().owner().principals, ownerBy, live().allOwners?.());
          if (refused) throw new Error(`module ${id}: requests.list refused origin (${refused})`);
        }
        const o = isObject(opts) ? opts : {};
        const reqOpts: { sessionKey?: string; includeParked?: boolean } = {};
        if (o.sessionKey !== undefined) reqOpts.sessionKey = text(o.sessionKey);
        if (o.includeParked === true) reqOpts.includeParked = true;
        return live().requestsList(origin, Object.keys(reqOpts).length > 0 ? reqOpts : undefined);
      },
      onChange: (origin, fn) => {
        if (!isObject(origin)) throw new Error(`module ${id}: requests.onChange takes the caller's origin`);
        if (typeof fn !== 'function') throw new Error(`module ${id}: requests.onChange takes a listener function`);
        if (!builtin) {
          const refused = moduleOriginRefusal(origin, live().owner().principals, ownerBy, live().allOwners?.());
          if (refused) throw new Error(`module ${id}: requests.onChange refused origin (${refused})`);
        }
        return live().onRequestChange(origin, fn);
      },
      history: (origin, ref) => {
        if (!isObject(origin) || !isObject(ref) || !Number.isSafeInteger(ref.openedAt) || typeof ref.matches !== 'function') return;
        if (!builtin && (origin.kind !== 'human' || moduleOriginRefusal(origin, live().owner().principals, ownerBy, live().allOwners?.()))) return;
        return live().requestHistory?.(origin, ref);
      },
      appointedList: async (origin, query) => {
        if (!isObject(origin)) throw new Error(`module ${id}: requests.appointedList takes the caller's origin`);
        if (!builtin) {
          const refused = moduleOriginRefusal(origin, live().owner().principals, ownerBy, live().allOwners?.());
          if (refused) throw new Error(`module ${id}: requests.appointedList refused origin (${refused})`);
          if (origin.kind !== 'human') throw new Error(`module ${id}: requests.appointedList requires an owner origin`);
        }
        checkKeys('requests.appointed.list', query);
        const fn = live().requestsAppointedList;
        if (!fn) return { ok: false, code: 'unsupported', message: 'requests.appointedList is not supported' };
        return fn(origin, isObject(query) ? (query as AppointedDecisionsListQuery) : undefined);
      },
      overturn: async (origin, args) => {
        if (!isObject(origin)) throw new Error(`module ${id}: requests.overturn takes the caller's origin`);
        if (!isObject(args)) throw new Error(`module ${id}: requests.overturn takes arguments`);
        if (!builtin) {
          const refused = moduleOriginRefusal(origin, live().owner().principals, ownerBy, live().allOwners?.());
          if (refused) throw new Error(`module ${id}: requests.overturn refused origin (${refused})`);
          if (origin.kind !== 'human') throw new Error(`module ${id}: requests.overturn requires an owner origin`);
        }
        checkKeys('requests.overturn', args);
        const fn = live().requestsOverturn;
        if (!fn) return { ok: false, code: 'unsupported', message: 'requests.overturn is not supported' };
        return fn(origin, args as RequestOverturnArgs);
      },
    },
    appointments: {
      list: async (origin, opts) => {
        if (!isObject(origin)) throw new Error(`module ${id}: appointments.list takes the caller's origin`);
        if (!builtin) {
          const refused = moduleOriginRefusal(origin, live().owner().principals, ownerBy, live().allOwners?.());
          if (refused) throw new Error(`module ${id}: appointments.list refused origin (${refused})`);
          if (origin.kind !== 'human') throw new Error(`module ${id}: appointments.list requires an owner origin`);
        }
        const fn = live().appointmentsList;
        if (!fn) return { ok: false, code: 'unsupported', message: 'appointments.list is not supported' };
        return fn(origin, isObject(opts) && opts.includeAll === true ? { includeAll: true } : undefined);
      },
      add: async (origin, draft) => {
        if (!isObject(origin)) throw new Error(`module ${id}: appointments.add takes the caller's origin`);
        if (!isObject(draft)) throw new Error(`module ${id}: appointments.add takes an appointment draft`);
        if (!builtin) {
          const refused = moduleOriginRefusal(origin, live().owner().principals, ownerBy, live().allOwners?.());
          if (refused) throw new Error(`module ${id}: appointments.add refused origin (${refused})`);
          if (origin.kind !== 'human') throw new Error(`module ${id}: appointments.add requires an owner origin`);
        }
        const fn = live().appointmentsAdd;
        if (!fn) return { ok: false, code: 'unsupported', message: 'appointments.add is not supported' };
        checkKeys('appointments.add', { appointment: draft });
        return fn(origin, draft as AppointmentDraft);
      },
      remove: async (origin, appointmentId) => {
        if (!isObject(origin)) throw new Error(`module ${id}: appointments.remove takes the caller's origin`);
        const aid = text(appointmentId, 'appointments.remove: appointmentId');
        if (!builtin) {
          const refused = moduleOriginRefusal(origin, live().owner().principals, ownerBy, live().allOwners?.());
          if (refused) throw new Error(`module ${id}: appointments.remove refused origin (${refused})`);
          if (origin.kind !== 'human') throw new Error(`module ${id}: appointments.remove requires an owner origin`);
        }
        const fn = live().appointmentsRemove;
        if (!fn) return { ok: false, code: 'unsupported', message: 'appointments.remove is not supported' };
        return fn(origin, aid);
      },
    },
    rules: {
      list: async (origin, opts) => {
        if (!isObject(origin)) throw new Error(`module ${id}: rules.list takes the caller's origin`);
        if (!builtin) {
          const refused = moduleOriginRefusal(origin, live().owner().principals, ownerBy, live().allOwners?.());
          if (refused) throw new Error(`module ${id}: rules.list refused origin (${refused})`);
          if (origin.kind !== 'human') throw new Error(`module ${id}: rules.list requires an owner origin`);
        }
        const fn = live().rulesList;
        if (!fn) return { ok: false, code: 'unsupported', message: 'rules.list is not supported' };
        return fn(origin, isObject(opts) && opts.includeAll === true ? { includeAll: true } : undefined);
      },
      add: async (origin, draft) => {
        if (!isObject(origin)) throw new Error(`module ${id}: rules.add takes the caller's origin`);
        if (!isObject(draft)) throw new Error(`module ${id}: rules.add takes a rule draft`);
        if (!builtin) {
          const refused = moduleOriginRefusal(origin, live().owner().principals, ownerBy, live().allOwners?.());
          if (refused) throw new Error(`module ${id}: rules.add refused origin (${refused})`);
          if (origin.kind !== 'human') throw new Error(`module ${id}: rules.add requires an owner origin`);
        }
        const fn = live().rulesAdd;
        if (!fn) return { ok: false, code: 'unsupported', message: 'rules.add is not supported' };
        checkKeys('rules.add', { rule: draft });
        return fn(origin, draft as IoRuleDraft);
      },
      remove: async (origin, ruleId) => {
        if (!isObject(origin)) throw new Error(`module ${id}: rules.remove takes the caller's origin`);
        const rid = text(ruleId, 'rules.remove: ruleId');
        if (!builtin) {
          const refused = moduleOriginRefusal(origin, live().owner().principals, ownerBy, live().allOwners?.());
          if (refused) throw new Error(`module ${id}: rules.remove refused origin (${refused})`);
          if (origin.kind !== 'human') throw new Error(`module ${id}: rules.remove requires an owner origin`);
        }
        const fn = live().rulesRemove;
        if (!fn) return { ok: false, code: 'unsupported', message: 'rules.remove is not supported' };
        return fn(origin, rid);
      },
      test: async (origin, sample) => {
        if (!isObject(origin)) throw new Error(`module ${id}: rules.test takes the caller's origin`);
        if (!isObject(sample)) throw new Error(`module ${id}: rules.test takes a test sample`);
        if (!builtin) {
          const refused = moduleOriginRefusal(origin, live().owner().principals, ownerBy, live().allOwners?.());
          if (refused) throw new Error(`module ${id}: rules.test refused origin (${refused})`);
          if (origin.kind !== 'human') throw new Error(`module ${id}: rules.test requires an owner origin`);
        }
        const fn = live().rulesTest;
        if (!fn) return { ok: false, code: 'unsupported', message: 'rules.test is not supported' };
        checkKeys('rules.test', { sample });
        return fn(origin, sample as IoRuleTestSample);
      },
      setEnabled: async (origin, ruleId, enabled) => {
        if (!isObject(origin)) throw new Error(`module ${id}: rules.setEnabled takes the caller's origin`);
        const rid = text(ruleId, 'rules.setEnabled: ruleId');
        if (typeof enabled !== 'boolean') throw new Error(`module ${id}: rules.setEnabled takes enabled: boolean`);
        if (!builtin) {
          const refused = moduleOriginRefusal(origin, live().owner().principals, ownerBy, live().allOwners?.());
          if (refused) throw new Error(`module ${id}: rules.setEnabled refused origin (${refused})`);
          if (origin.kind !== 'human') throw new Error(`module ${id}: rules.setEnabled requires an owner origin`);
        }
        const fn = live().rulesSetEnabled;
        if (!fn) return { ok: false, code: 'unsupported', message: 'rules.setEnabled is not supported' };
        return fn(origin, rid, enabled);
      },
    },
    attention: {
      onChange: (origin, fn) => {
        if (!isObject(origin)) throw new Error(`module ${id}: attention.onChange takes the caller's origin`);
        if (typeof fn !== 'function') throw new Error(`module ${id}: attention.onChange takes a listener function`);
        if (!builtin) {
          const refused = moduleOriginRefusal(origin, live().owner().principals, ownerBy, live().allOwners?.());
          if (refused) throw new Error(`module ${id}: attention.onChange refused origin (${refused})`);
        }
        return live().onAttentionChange(origin, fn);
      },
    },
    notices: {
      ...(builtin ? { deliverLetter: (eventId: string, text: string) => live().deliverLetter?.(`${id}:${eventId}`, text) } : {}),
      read: async (origin, opts) => {
        if (!isObject(origin)) throw new Error(`module ${id}: notices.read takes the caller's origin`);
        if (!builtin) {
          const refused = moduleOriginRefusal(origin, live().owner().principals, ownerBy, live().allOwners?.());
          if (refused) throw new Error(`module ${id}: notices.read refused origin (${refused})`);
          if (origin.kind !== 'human') throw new Error(`module ${id}: notices.read requires an owner origin`);
        }
        const o = isObject(opts) ? opts : {};
        if (o.after !== undefined && (typeof o.after !== 'number' || !Number.isInteger(o.after) || o.after < 0)) {
          throw new Error(`module ${id}: notices.read: after must be a non-negative integer`);
        }
        if (o.limit !== undefined && (typeof o.limit !== 'number' || !Number.isInteger(o.limit) || o.limit < 1)) {
          throw new Error(`module ${id}: notices.read: limit must be a positive integer`);
        }
        return live().noticesRead(origin, {
          ...(o.all === true ? { all: true } : {}),
          ...(o.after !== undefined ? { after: o.after } : {}),
          ...(o.limit !== undefined ? { limit: Math.min(o.limit, 1000) } : {}),
        });
      },
      readGroups: async (origin, opts) => {
        if (!isObject(origin)) throw new Error(`module ${id}: notices.readGroups takes the caller's origin`);
        if (!builtin) {
          const refused = moduleOriginRefusal(origin, live().owner().principals, ownerBy, live().allOwners?.());
          if (refused) throw new Error(`module ${id}: notices.readGroups refused origin (${refused})`);
          if (origin.kind !== 'human') throw new Error(`module ${id}: notices.readGroups requires an owner origin`);
        }
        const o = isObject(opts) ? opts : {};
        if (o.after !== undefined && (typeof o.after !== 'number' || !Number.isInteger(o.after) || o.after < 0)) {
          throw new Error(`module ${id}: notices.readGroups: after must be a non-negative integer`);
        }
        if (o.limit !== undefined && (typeof o.limit !== 'number' || !Number.isInteger(o.limit) || o.limit < 1)) {
          throw new Error(`module ${id}: notices.readGroups: limit must be a positive integer`);
        }
        const fn = live().noticesReadGroups;
        if (!fn) return { ok: false, code: 'unsupported', message: 'notices.readGroups is not supported' };
        return fn(origin, {
          ...(o.all === true ? { all: true } : {}),
          ...(o.after !== undefined ? { after: o.after } : {}),
          ...(o.limit !== undefined ? { limit: Math.min(o.limit, 1000) } : {}),
        });
      },
      ack: async (origin, opts) => {
        if (!isObject(origin)) throw new Error(`module ${id}: notices.ack takes the caller's origin`);
        if (!builtin) {
          const refused = moduleOriginRefusal(origin, live().owner().principals, ownerBy, live().allOwners?.());
          if (refused) throw new Error(`module ${id}: notices.ack refused origin (${refused})`);
          if (origin.kind !== 'human') throw new Error(`module ${id}: notices.ack requires an owner origin`);
        }
        const o = isObject(opts) ? opts : {};
        if (o.upTo !== undefined && (typeof o.upTo !== 'number' || !Number.isInteger(o.upTo) || o.upTo < 0)) {
          throw new Error(`module ${id}: notices.ack: upTo must be a non-negative integer`);
        }
        if (o.seq !== undefined && (typeof o.seq !== 'number' || !Number.isInteger(o.seq) || o.seq < 0)) {
          throw new Error(`module ${id}: notices.ack: seq must be a non-negative integer`);
        }
        if (o.person !== undefined && (typeof o.person !== 'string' || o.person.length === 0)) {
          throw new Error(`module ${id}: notices.ack: person must be a non-empty string`);
        }
        return live().noticesAck(origin, {
          ...(o.upTo !== undefined ? { upTo: o.upTo } : {}),
          ...(o.seq !== undefined ? { seq: o.seq } : {}),
          ...(o.person !== undefined ? { person: o.person } : {}),
        });
      },
      onChange: (origin, fn) => {
        if (!isObject(origin)) throw new Error(`module ${id}: notices.onChange takes the caller's origin`);
        if (typeof fn !== 'function') throw new Error(`module ${id}: notices.onChange takes a listener function`);
        if (!builtin) {
          const refused = moduleOriginRefusal(origin, live().owner().principals, ownerBy, live().allOwners?.());
          if (refused) throw new Error(`module ${id}: notices.onChange refused origin (${refused})`);
          if (origin.kind !== 'human') throw new Error(`module ${id}: notices.onChange requires an owner origin`);
        }
        return live().onNoticeChange(origin, fn);
      },
      onGroupChange: (origin, fn) => {
        if (!isObject(origin)) throw new Error(`module ${id}: notices.onGroupChange takes the caller's origin`);
        if (typeof fn !== 'function') throw new Error(`module ${id}: notices.onGroupChange takes a listener function`);
        if (!builtin) {
          const refused = moduleOriginRefusal(origin, live().owner().principals, ownerBy, live().allOwners?.());
          if (refused) throw new Error(`module ${id}: notices.onGroupChange refused origin (${refused})`);
          if (origin.kind !== 'human') throw new Error(`module ${id}: notices.onGroupChange requires an owner origin`);
        }
        const sub = live().onNoticeGroupChange;
        if (!sub) return () => undefined;
        return sub(origin, fn);
      },
    },
    deliveries: {
      list: async (origin, opts) => {
        if (!isObject(origin)) throw new Error(`module ${id}: deliveries.list takes the caller's origin`);
        if (!builtin) {
          const refused = moduleOriginRefusal(origin, live().owner().principals, ownerBy, live().allOwners?.());
          if (refused) throw new Error(`module ${id}: deliveries.list refused origin (${refused})`);
          if (origin.kind !== 'human') throw new Error(`module ${id}: deliveries.list requires an owner origin`);
        }
        const o = isObject(opts) ? opts : {};
        if (o.noticeSeq !== undefined && (typeof o.noticeSeq !== 'number' || !Number.isInteger(o.noticeSeq) || o.noticeSeq < 0)) {
          throw new Error(`module ${id}: deliveries.list: noticeSeq must be a non-negative integer`);
        }
        if (o.limit !== undefined && (typeof o.limit !== 'number' || !Number.isInteger(o.limit) || o.limit < 1)) {
          throw new Error(`module ${id}: deliveries.list: limit must be a positive integer`);
        }
        checkKeys('deliveries.list', o);
        return live().deliveriesList(origin, o as DeliveriesListQuery);
      },
      onChange: (origin, fn) => {
        if (!isObject(origin)) throw new Error(`module ${id}: deliveries.onChange takes the caller's origin`);
        if (typeof fn !== 'function') throw new Error(`module ${id}: deliveries.onChange takes a listener function`);
        if (!builtin) {
          const refused = moduleOriginRefusal(origin, live().owner().principals, ownerBy, live().allOwners?.());
          if (refused) throw new Error(`module ${id}: deliveries.onChange refused origin (${refused})`);
          if (origin.kind !== 'human') throw new Error(`module ${id}: deliveries.onChange requires an owner origin`);
        }
        return live().onDeliveryChange(origin, fn);
      },
    },
    items: {
      list: async (origin, opts) => {
        if (!isObject(origin)) throw new Error(`module ${id}: items.list takes the caller's origin`);
        if (!builtin) {
          const refused = moduleOriginRefusal(origin, live().owner().principals, ownerBy, live().allOwners?.());
          if (refused) throw new Error(`module ${id}: items.list refused origin (${refused})`);
          if (origin.kind !== 'human') throw new Error(`module ${id}: items.list requires an owner origin`);
        }
        const o = isObject(opts) ? opts : {};
        if (o.limit !== undefined && (typeof o.limit !== 'number' || !Number.isInteger(o.limit) || o.limit < 1)) {
          throw new Error(`module ${id}: items.list: limit must be a positive integer`);
        }
        if (o.since !== undefined && (typeof o.since !== 'number' || !Number.isInteger(o.since) || o.since < 0)) {
          throw new Error(`module ${id}: items.list: since must be a non-negative integer`);
        }
        if (o.until !== undefined && (typeof o.until !== 'number' || !Number.isInteger(o.until) || o.until < 0)) {
          throw new Error(`module ${id}: items.list: until must be a non-negative integer`);
        }
        checkKeys('items.list', o);
        const fn = live().itemsList;
        if (!fn) return { ok: false, code: 'unsupported', message: 'items.list is not supported' };
        return fn(origin, o as ItemsListQuery);
      },
      onChange: (origin, fn) => {
        if (!isObject(origin)) throw new Error(`module ${id}: items.onChange takes the caller's origin`);
        if (typeof fn !== 'function') throw new Error(`module ${id}: items.onChange takes a listener function`);
        if (!builtin) {
          const refused = moduleOriginRefusal(origin, live().owner().principals, ownerBy, live().allOwners?.());
          if (refused) throw new Error(`module ${id}: items.onChange refused origin (${refused})`);
          if (origin.kind !== 'human') throw new Error(`module ${id}: items.onChange requires an owner origin`);
        }
        const sub = live().onItemChange;
        if (!sub) return () => {};
        return sub(origin, fn);
      },
    },
    waits: {
      get turnNoticeAfterMs() {
        return live().turnNoticeAfterMs();
      },
      add: async (origin, req) => {
        if (!isObject(origin)) throw new Error(`module ${id}: waits.add takes the caller's origin`);
        checkKeys('wait.add', req);
        if (!Value.Check(WaitAddRequest, req)) {
          throw new Error(`module ${id}: waits.add takes a valid WaitAddRequest`);
        }
        if (!builtin) {
          const refused = moduleOriginRefusal(origin, live().owner().principals, ownerBy, live().allOwners?.());
          if (refused) throw new Error(`module ${id}: waits.add refused origin (${refused})`);
          if (origin.kind !== 'human') throw new Error(`module ${id}: waits.add requires an owner origin`);
        }
        return live().waitsAdd(origin, req);
      },
      remove: async (origin, waitId) => {
        if (!isObject(origin)) throw new Error(`module ${id}: waits.remove takes the caller's origin`);
        if (typeof waitId !== 'string' || !waitId) throw new Error(`module ${id}: waits.remove takes a wait id`);
        if (!builtin) {
          const refused = moduleOriginRefusal(origin, live().owner().principals, ownerBy, live().allOwners?.());
          if (refused) throw new Error(`module ${id}: waits.remove refused origin (${refused})`);
          if (origin.kind !== 'human') throw new Error(`module ${id}: waits.remove requires an owner origin`);
        }
        return live().waitsRemove(origin, waitId);
      },
      list: async (origin, filter) => {
        if (!isObject(origin)) throw new Error(`module ${id}: waits.list takes the caller's origin`);
        if (filter !== undefined) {
          if (!isObject(filter)) throw new Error(`module ${id}: waits.list filter must be an object`);
          if (filter.child !== undefined) text(filter.child, 'waits.list filter.child');
          if (filter.waiter !== undefined) text(filter.waiter, 'waits.list filter.waiter');
        }
        if (!builtin) {
          const refused = moduleOriginRefusal(origin, live().owner().principals, ownerBy, live().allOwners?.());
          if (refused) throw new Error(`module ${id}: waits.list refused origin (${refused})`);
          if (origin.kind !== 'human') throw new Error(`module ${id}: waits.list requires an owner origin`);
        }
        return live().waitsList(origin, {
          ...(filter?.child !== undefined ? { child: filter.child } : {}),
          ...(filter?.waiter !== undefined ? { waiter: filter.waiter } : {}),
        });
      },
    },
    features: () => live().features(),
    methods: () => METHODS.map((m) => ({ ...m })),
    call: async (name, params, origin, opts) => {
      if (typeof name !== 'string' || !name) throw new Error(`module ${id}: call takes (name, params, origin)`);
      if (!isObject(params)) throw new Error(`module ${id}: call ${name} takes its params as an object`);
      if (!isObject(origin)) throw new Error(`module ${id}: call ${name} takes the caller's origin`);
      const entry = methodEntry(name);
      if (!entry) return { ok: false, code: 'unknown_method', message: `${name} is not a method of this daemon` };
      if (!builtin) {
        const refused = moduleOriginRefusal(origin, live().owner().principals, ownerBy, live().allOwners?.());
        if (refused) return { ok: false, code: 'forbidden', message: `module ${id}: ${name} refused origin (${refused})` };
        if (entry.audience === 'owner' && origin.kind !== 'human') return { ok: false, code: 'forbidden', message: `${name} is for the owner only` };
      }
      return live().call(name, params, origin, opts?.signal);
    },
    status: () => live().status(),
    stopping: () => live().stopping(),
    // Asked, never set (a module cannot change what the lanes decide with): a frozen view, the same while the policy object is.
    get policy() {
      return frozenPolicy(live().policy());
    },
    records: {
      get: (name) => live().flag(flag(name)),
      set: (name, value) => live().setFlag(flag(name), value),
    },
    get db() {
      return live().db();
    },
    topics: {
      bySession: (sessionKey) => live().topic(text(sessionKey)),
      siblings: (sessionKey) => live().siblings(text(sessionKey)),
      titleSource: (topicId) => live().titleSource(topicId),
      setAutoTitle: async (topicId, expected, title, turnId) => live().setAutoTitle(topicId, expected, title, typeof turnId === 'string' ? turnId : undefined),
      // Only what the module may say (strings): its untyped code passes nothing else on.
      rotate: async (sessionKey, turnId, a) =>
        live().rotateTopic(writeKey(sessionKey), turnId, { title: text(a?.title, 'topics.rotate: title'), summary: text(a?.summary, 'topics.rotate: summary'), operationId: text(a?.operationId, 'topics.rotate: operationId') }),
      switch: async (sessionKey, turnId, a) => live().switchTopic(writeKey(sessionKey), turnId, { topicId: text(a?.topicId, 'topics.switch: topicId'), operationId: text(a?.operationId, 'topics.switch: operationId') }),
    },
    watches: {
      add: async (sessionKey, draft) => live().addWatch(writeKey(sessionKey), draft),
      remove: async (sessionKey, wid) => live().removeWatch(writeKey(sessionKey), wid),
      list: (sessionKey) => live().listWatches(text(sessionKey)),
    },
    schedules: {
      add: async (sessionKey, draft, turnId) => live().addSchedule(writeKey(sessionKey), draft, typeof turnId === 'string' ? turnId : undefined),
      remove: async (sessionKey, sid) => live().removeSchedule(writeKey(sessionKey), sid),
      list: (sessionKey) => live().listSchedules(text(sessionKey)),
      // As lanes.input: a module acts as a peer, or as the owner only when `ownerBy` matches `origin.by` (ID-10).
      addAs: async (origin, draft) => {
        const refused = moduleOriginRefusal(origin, live().owner().principals, ownerBy, live().allOwners?.());
        if (refused) throw new Error(`module ${id}: schedules.addAs takes a peer's origin (${refused})`);
        checkKeys('schedule.put', { schedule: draft });
        return live().addScheduleAs(origin, draft, id);
      },
      removeAs: async (origin, sid) => {
        const refused = moduleOriginRefusal(origin, live().owner().principals, ownerBy, live().allOwners?.());
        if (refused) throw new Error(`module ${id}: schedules.removeAs takes a peer's origin (${refused})`);
        return live().removeScheduleAs(origin, sid);
      },
      listAs: (origin) => live().listSchedulesAs(origin),
    },
    timers: (() => {
      const requireTimers = (): KernelTimers => {
        const t = live().timers;
        if (!t) throw Object.assign(new Error(`module ${id}: timers capability is not implemented by this kernel`), { code: 'not_implemented' });
        return t;
      };
      const requireTimerOwner = (op: string, origin: Origin): void => {
        if (!isObject(origin)) throw new Error(`module ${id}: timers.${op} takes the caller's origin`);
        const owners = live().owner().principals;
        const allOwners = live().allOwners?.();
        if (!builtin) {
          const refused = moduleOriginRefusal(origin, owners, ownerBy, allOwners);
          if (refused) throw new Error(`module ${id}: timers.${op} refused origin (${refused})`);
        }
        if (origin.kind !== 'human') throw new Error(`module ${id}: timers.${op} requires an owner origin`);
        const p = origin.principal;
        if (!p || typeof p.id !== 'string' || !p.id) throw new Error(`module ${id}: timers.${op} requires an owner principal`);
        if (!Array.isArray(p.labels) || !p.labels.includes(OWNER_LABEL)) throw new Error(`module ${id}: timers.${op} requires the ${OWNER_LABEL} label`);
        const allowed = builtin && allOwners && allOwners.length > 0 ? allOwners : owners;
        if (allowed.length > 0 && !allowed.includes(p.id)) throw new Error(`module ${id}: timers.${op} refused origin (${p.id} is not one of policy.owners)`);
      };
      const resolveKind = (
        t: KernelTimers,
        origin: Origin,
        targetId: string,
        kind: 'timer' | 'schedule' | undefined,
        op: string,
      ): 'timer' | 'schedule' | undefined => {
        if (kind !== undefined) {
          if (kind !== 'timer' && kind !== 'schedule') {
            throw Object.assign(new Error(`module ${id}: timers.${op}: kind must be "timer" or "schedule"`), { code: 'bad_request' });
          }
          return kind;
        }
        const listed = t.listAll(origin);
        const hasTimer = listed.timers.some((x) => x.id === targetId);
        const hasSchedule = listed.schedules.some((x) => x.id === targetId);
        if (hasTimer && hasSchedule) {
          throw Object.assign(
            new Error(`id ${JSON.stringify(targetId)} matches both a timer and a schedule; specify kind "timer" or "schedule"`),
            { code: 'ambiguous' },
          );
        }
        return hasTimer ? 'timer' : hasSchedule ? 'schedule' : undefined;
      };
      return {
        add: async (sessionKey, draft) => {
          if (!isObject(draft)) throw new Error(`module ${id}: timers.add takes { delayMs?, fireAt?, note, clientId? }`);
          if (draft.delayMs !== undefined && (typeof draft.delayMs !== 'number' || !Number.isFinite(draft.delayMs) || draft.delayMs < 0)) {
            throw Object.assign(new Error(`module ${id}: timers.add: delayMs must be a non-negative finite number`), { code: 'bad_request' });
          }
          if (draft.fireAt !== undefined && (typeof draft.fireAt !== 'number' || !Number.isFinite(draft.fireAt) || draft.fireAt < 0)) {
            throw Object.assign(new Error(`module ${id}: timers.add: fireAt must be a non-negative finite number`), { code: 'bad_request' });
          }
          return requireTimers().add(writeKey(sessionKey, 'timers.add: sessionKey'), {
            ...(draft.delayMs !== undefined ? { delayMs: draft.delayMs } : {}),
            ...(draft.fireAt !== undefined ? { fireAt: draft.fireAt } : {}),
            note: text(draft.note, 'timers.add: note'),
            ...(draft.clientId !== undefined ? { clientId: text(draft.clientId, 'timers.add: clientId') } : {}),
          });
        },
        list: (sessionKey, opts) => {
          const o = isObject(opts) ? opts : {};
          return requireTimers().list(text(sessionKey, 'timers.list: sessionKey'), {
            ...(o.includeEnded === true ? { includeEnded: true } : {}),
          });
        },
        cancel: async (sessionKey, timerId) =>
          requireTimers().cancel(writeKey(sessionKey, 'timers.cancel: sessionKey'), text(timerId, 'timers.cancel: timerId')),
        listAll: (origin, filter) => {
          requireTimerOwner('listAll', origin);
          const f = isObject(filter) ? filter : {};
          return requireTimers().listAll(origin, {
            ...(f.sessionKey !== undefined ? { sessionKey: text(f.sessionKey) } : {}),
            ...(f.includeEnded === true ? { includeEnded: true } : {}),
          });
        },
        pause: async (origin, targetId, kind) => {
          requireTimerOwner('pause', origin);
          const cleanId = text(targetId, 'timers.pause: id');
          const t = requireTimers();
          const resolved = resolveKind(t, origin, cleanId, kind, 'pause');
          return t.pause(origin, cleanId, resolved);
        },
        resume: async (origin, targetId, kind) => {
          requireTimerOwner('resume', origin);
          const cleanId = text(targetId, 'timers.resume: id');
          const t = requireTimers();
          const resolved = resolveKind(t, origin, cleanId, kind, 'resume');
          return t.resume(origin, cleanId, resolved);
        },
        cancelAs: async (origin, targetId, kind) => {
          requireTimerOwner('cancelAs', origin);
          const cleanId = text(targetId, 'timers.cancelAs: id');
          const t = requireTimers();
          const resolved = resolveKind(t, origin, cleanId, kind, 'cancelAs');
          return t.cancelAs(origin, cleanId, resolved);
        },
        onChange: (origin, fn) => {
          requireTimerOwner('onChange', origin);
          if (typeof fn !== 'function') throw new Error(`module ${id}: timers.onChange takes a listener function`);
          const t = requireTimers();
          if (!t.onChange) {
            throw Object.assign(new Error(`module ${id}: timers.onChange is not implemented by this kernel`), { code: 'not_implemented' });
          }
          return t.onChange(origin, fn);
        },
      };
    })(),
    far: {
      relay: (r) => {
        if (!r || typeof r.send !== 'function') throw new Error(`module ${id}: far.relay takes { send(link, call) }`);
        const set = live().farRelay;
        if (!set) throw Object.assign(new Error(`module ${id}: far.relay is not supported by this kernel`), { code: 'unsupported' });
        return set(r);
      },
      receive: async (link, call) => {
        const recv = live().farReceive;
        if (!recv) return { ok: false, code: 'unsupported', message: 'this daemon does not take calls from other deployments' };
        return recv(link, call);
      },
    },
    slots: {
      status: () => {
        const s = live().slots?.status();
        return s ? structuredClone(s) : undefined;
      },
      onChange: (fn) => {
        if (typeof fn !== 'function') throw new Error(`module ${id}: slots.onChange takes a listener function`);
        const s = live().slots;
        if (!s) return () => undefined;
        return s.onChange(fn);
      },
    },
    live: {
      join: async (sessionKey, turnId, a) => {
        const opt = (k: 'channel' | 'instructions' | 'voice') => (typeof a?.[k] === 'string' ? { [k]: a[k] } : {});
        return live().joinLive(writeKey(sessionKey), turnId, { target: text(a?.target, 'live.join: target'), ...opt('channel'), ...opt('instructions'), ...opt('voice') });
      },
      say: async (sessionKey, said, a) => live().sayLive(writeKey(sessionKey), said, { operationId: text(a?.operationId, 'live.say: operationId'), turnId: text(a?.turnId, 'live.say: turnId') }),
      leave: async (sessionKey) => live().leaveLive(writeKey(sessionKey)),
      channels: () => [...live().liveChannels()],
      running: () => [...live().liveSessions()],
    },
    agents: {
      names: () => [...live().agentNames()],
      tools: (agent) => live().agentTools(agent),
      provide: (name, adapter) => {
        const fn = live().provideAgent;
        if (!fn) throw Object.assign(new Error('agents provided by a module are not supported by this kernel'), { code: 'unsupported' });
        fn(text(name, 'agents.provide: name'), adapter);
      },
      placed: (instance, kind) => {
        const fn = live().placedAgent;
        if (!fn) throw Object.assign(new Error('agents.placed is not supported by this kernel'), { code: 'unsupported' });
        return fn(text(instance, 'agents.placed: instance'), kind);
      },
      list: async (origin) => {
        if (!isObject(origin)) throw new Error(`module ${id}: agents.list takes the caller's origin`);
        if (!builtin) {
          const refused = moduleOriginRefusal(origin, live().owner().principals, ownerBy, live().allOwners?.());
          if (refused) throw new Error(`module ${id}: agents.list refused origin (${refused})`);
          if (origin.kind !== 'human') throw new Error(`module ${id}: agents.list requires an owner origin`);
        }
        const fn = live().agentsList;
        if (!fn) return { ok: false, code: 'unsupported', message: 'agents.list is not supported' };
        return fn(origin);
      },
    },
    router: {
      identify: async (a) => live().identify(a),
      setExtraIdentities: (entries) => live().setExtraIdentities(`module:${id}`, entries),
      newTopic: (agent, conversation, title) => live().newTopic(agent, conversation, title),
      conversationAgent: (conversation) => live().conversationAgent(conversation),
      setConversationAgent: (conversation, agent) => live().setConversationAgent(text(conversation, 'router.setConversationAgent: conversation'), text(agent, 'router.setConversationAgent: agent')),
      record: (e) => live().record(e),
    },
    lanes: {
      has: (sessionKey) => live().hasLane(text(sessionKey)),
      open: (sessionKey, agent, opts) => live().openLane(writeKey(sessionKey, 'lanes.open: sessionKey'), agent, opts),
      workerPid: (sessionKey) => live().laneWorkerPid?.(text(sessionKey)),
      close: async (sessionKey, reason) => {
        await live().closeLane?.(text(sessionKey, 'lanes.close: sessionKey'), reason);
      },
      setInstructions: async (sessionKey, instructions) => {
        const fn = live().setSessionInstructions;
        if (!fn) throw Object.assign(new Error('per-session instructions are not supported by this kernel'), { code: 'unsupported' });
        await fn(writeKey(sessionKey, 'lanes.setInstructions: sessionKey'), instructions === null ? null : String(instructions));
      },
      command: async (cmd, origin) => {
        // As lanes.input: a module acts as a peer, or as the owner only when `ownerBy` matches `origin.by` (ID-10).
        const refused = moduleOriginRefusal(origin, live().owner().principals, ownerBy, live().allOwners?.());
        if (refused) throw new Error(`module ${id}: lanes.command takes a peer's origin (${refused})`);
        return live().command(cmd, origin);
      },
      inputTurn: true,
      input: async (sessionKey, input, mode, expectedTurnId) => {
        // ID-10: a module stamps peers, or the owner only for a request whose `origin.by` matches its configured `ownerBy`.
        const refused = moduleOriginRefusal(input?.origin, live().owner().principals, ownerBy, live().allOwners?.());
        if (refused) throw new Error(`module ${id}: lanes.input takes a peer's input (${refused})`);
        // Only the kernel marks a harness's native command (CT-2), and the loop guard's label is the lane's.
        const { nativeCommand: _n, loopGuard: _l, ...channelContext } = input.channelContext ?? {};
        const asOwner = input.origin.kind === 'human';
        let source: InputSource;
        if (input.source !== undefined) {
          const parsed = parseInputSource(input.source);
          source = !asOwner && (parsed.kind === 'owner_device' || parsed.kind === 'owner_voice') ? { ...parsed, kind: 'unknown' } : parsed;
        } else {
          source = asOwner ? { kind: 'owner_device' } : { kind: 'a2a' };
        }
        return live().laneInput(writeKey(sessionKey, 'lanes.input: sessionKey'), { ...input, origin: structuredClone(input.origin), source, channelContext }, mode ?? 'queue',
          expectedTurnId === undefined ? undefined : writeKey(expectedTurnId, 'expectedTurnId'));
      },
      withdraw: async (sessionKey, inputIds, origin) => {
        // As lanes.input: a module takes back only its own queued inputs (CT-1), as a peer or owner matching `ownerBy` (ID-10).
        const refused = moduleOriginRefusal(origin, live().owner().principals, ownerBy, live().allOwners?.()) ?? (typeof origin.principal?.id === 'string' ? undefined : 'a peer with a principal');
        if (refused) throw new Error(`module ${id}: lanes.withdraw takes a peer's origin (${refused})`);
        const principal = origin.principal!.id;
        if (!Array.isArray(inputIds) || !inputIds.every((x) => typeof x === 'string')) throw new Error(`module ${id}: lanes.withdraw: inputIds must be strings`);
        return live().laneWithdraw(writeKey(sessionKey, 'lanes.withdraw: sessionKey'), [...inputIds], principal, origin.kind === 'human' ? 'human' : 'peer');
      },
      ...(k.laneManageQueue ? { manageQueue: (async (sessionKey, request, origin, authorize) => {
        const refused = moduleOriginRefusal(origin, live().owner().principals, ownerBy, live().allOwners?.());
        if (refused || !origin.principal?.id || typeof origin.principal.id !== 'string' || typeof authorize !== 'function') throw new Error(`module ${id}: invalid queue origin`);
        return live().laneManageQueue!(writeKey(sessionKey, 'lanes.manageQueue: sessionKey'), structuredClone(request), structuredClone(origin), authorize);
      }) satisfies ManageQueue } : {}),
      ...(k.laneSteerStatus && k.laneSteerQueued ? { steerStatus: async (sessionKey: string, expectedTurnId: string, origin: Origin, matches: (record: InputRecord) => boolean) => {
        const refused = moduleOriginRefusal(origin, live().owner().principals, ownerBy, live().allOwners?.());
        if (refused || !origin.principal?.id || typeof matches !== 'function') throw new Error(`module ${id}: invalid steer origin`);
        return live().laneSteerStatus!(writeKey(sessionKey, 'lanes.steerStatus: sessionKey'), writeKey(expectedTurnId, 'expectedTurnId'), structuredClone(origin), matches);
      } } : {}),
      ...(k.laneSteerQueued ? { steerQueued: async (sessionKey: string, inputId: string, origin: Origin, authorize: (record: InputRecord) => Promise<boolean>, expectedTurnId?: string) => {
        const refused = moduleOriginRefusal(origin, live().owner().principals, ownerBy, live().allOwners?.());
        if (refused || !origin.principal?.id || typeof origin.principal.id !== 'string') throw new Error(`module ${id}: invalid steer origin`);
        if (typeof inputId !== 'string' || !inputId.length || inputId.length > 256 || typeof authorize !== 'function') throw new Error(`module ${id}: invalid queued input`);
        const key = writeKey(sessionKey, 'lanes.steerQueued: sessionKey');
        return live().laneSteerQueued!(key, inputId, structuredClone(origin), authorize,
          expectedTurnId === undefined ? undefined : writeKey(expectedTurnId, 'expectedTurnId'));
      } } : {}),
      harness: (sessionKey) => {
        const lane = live().laneHarness(text(sessionKey), id);
        if (!lane) return undefined;
        // Only what the module may say (a turn and text): its untyped code passes nothing else on.
        return {
          ephemeral: (turnId) => lane.ephemeral(turnId),
          ephemeralTurn: async (a) => {
            for (const k of ['turnId', 'prompt', 'instructions'] as const) {
              if (typeof a?.[k] !== 'string') throw new Error(`module ${id}: lanes.harness(…).ephemeralTurn: ${k} must be a string`);
            }
            return lane.ephemeralTurn({ turnId: a.turnId, prompt: a.prompt, instructions: a.instructions });
          },
        };
      },
    },
    runConfig: {
      get: (sessionKey) => live().sessionRun(text(sessionKey)),
      set: (sessionKey, o, origin) => live().setSessionRun(writeKey(sessionKey), runOverrides(id, o), typeof origin?.principal?.id === 'string' ? origin.principal.id : `module:${id}`),
      config: (sessionKey) => live().sessionConfig(text(sessionKey)),
      change: (sessionKey, set, origin) => {
        if (!isObject(set)) throw new Error(`module ${id}: runConfig.change takes an object`);
        return live().changeSessionConfig(writeKey(sessionKey), set, origin);
      },
      presets: () => live().presets(),
      offering: (cap) => {
        if (cap !== 'plan' && cap !== 'ownerProfileSwitch') throw new Error(`module ${id}: runConfig.offering: ${JSON.stringify(cap)} is neither plan nor ownerProfileSwitch`);
        return live().offering(cap);
      },
    },
    channelFor: (route) => live().channelFor(route),
    resolveRoute: (route) => live().resolveRoute(route),
    send: (route, msg, a) => live().send(route, msg, a),
    settled: (operationId) => live().settled(operationId),
    outbound: (from, to, content) => live().outbound(from, to, content),
    hold: (route, a) =>
      live().hold(route, {
        operationId: text(a?.operationId, 'hold: operationId'),
        sessionKey: writeKey(a?.sessionKey, 'hold: sessionKey'),
        ...(a?.external !== undefined ? { external: a.external } : {}),
        ...(a?.reason !== undefined ? { reason: text(a.reason, 'hold: reason') } : {}),
      }),
    owner: () => {
      const o = live().owner();
      return { principals: [...o.principals], ...(o.sessionKey !== undefined ? { sessionKey: o.sessionKey } : {}) };
    },
    ownerRoute: () => live().ownerRoute(),
    redispatch: (item, o) => {
      if (o?.on !== undefined && o.on !== 'dispatch' && o.on !== 'context') throw new Error(`module ${id}: redispatch: on must be "dispatch" or "context"`);
      checkKeys('inbound.redispatch', o);
      return live().redispatch(item, o);
    },
    causeOf: (sessionKey, turnId) => {
      const c = live().causeOf(text(sessionKey, 'causeOf: sessionKey'), text(turnId, 'causeOf: turnId'));
      return c ? { hop: c.hop, chain: c.chain } : undefined;
    },
    sentBy: (channel, providerMessageId) => {
      const r = live().sentBy?.(text(channel, 'sentBy: channel'), text(providerMessageId, 'sentBy: providerMessageId'));
      return r ? { sessionKey: r.sessionKey, turnId: r.turnId } : undefined;
    },
    explain: (inputId, chain) => live().explain(inputId, chain ?? false),
    host: {
      connected: () => live().hostConnected(),
      answers: (hook) => live().hostAnswers(hook),
      heldBy: (hook) => live().hostHeldBy(hook),
      external: async (args) => {
        // A module names only itself as where a client came in: the host is never told another module's id on its word.
        if (args?.endpoint !== undefined && args.endpoint !== id) throw new Error(`module ${id}: host.external: endpoint must be the module's own id (or absent)`);
        return live().hostExternal(args);
      },
      isToken: (token) => live().isHostToken(token),
    },
    ...(k.agentRpc ? { agentRpc: (req) => live().agentRpc!(req) } : {}),
    ...(k.mintSessionToken ? { mintSessionToken: (args) => live().mintSessionToken!({ ...args, sessionKey: writeKey(args.sessionKey) }) } : {}),
    ...(k.bindSessionTokenEsid ? { bindSessionTokenEsid: (tokenHash, esid) => live().bindSessionTokenEsid!(tokenHash, esid) } : {}),
    ...(k.hasActiveSessionToken ? { hasActiveSessionToken: (sessionKey, bid) => live().hasActiveSessionToken!(text(sessionKey), bid) } : {}),
    ...(k.revokeMachineTokens ? { revokeMachineTokens: (machineId) => live().revokeMachineTokens!(machineId) } : {}),
    ...(k.revokeBindingTokens ? { revokeBindingTokens: (bid) => live().revokeBindingTokens!(bid) } : {}),
    ...(k.retryDeferredListen ? { retryDeferredListen: () => live().retryDeferredListen!() } : {}),
    ...(k.reopenDrivenPane ? { reopenDrivenPane: (sessionKey) => live().reopenDrivenPane!(writeKey(sessionKey)) } : {}),
    ...(k.http
      ? {
          http: {
            get nonLocal() {
              return k.http!.nonLocal;
            },
            mount: (surface: HttpSurface, subPath: string, handler: HttpMountHandler): HttpMountHandle | undefined =>
              live().http!.mount(surface, subPath, handler),
          },
        }
      : {}),
    ...(k.release ? { release: k.release } : {}),
  };
}

/**
 * Why a module may not act in a session as `origin` (ID-10):
 * - A `peer` origin may never carry the `owner` label or name one of `policy.owners`.
 * - A `human` origin (injecting as the owner) is allowed ONLY when the owner's raw module config
 *   declared `ownerBy` rules, `origin.by` matches one of those rules, `origin.by` did not arrive
 *   through a link (`via` or `user` starting with `link:`), and `origin.principal` is an owner.
 * - Any other origin kind is refused.
 */
function moduleOriginRefusal(
  origin: Origin | undefined,
  owners: readonly string[],
  ownerBy: readonly OwnerByRule[] | undefined,
  allOwners?: readonly string[],
): string | undefined {
  if (origin?.kind === 'human') {
    if (!ownerBy || ownerBy.length === 0) return 'origin.kind "peer", not "human"';
    const by = origin.by as RequestBy | undefined;
    if (!by || typeof by !== 'object' || Array.isArray(by)) return 'an owner origin requires origin.by matching ownerBy';
    if (typeof by.via === 'string' && by.via.startsWith('link:')) return 'a request through a link never has owner standing';
    if (typeof by.user === 'string' && by.user.startsWith('link:')) return 'a request through a link never has owner standing';
    const matched = ownerBy.some(
      (m) => (m.tenant !== undefined || m.user !== undefined) && (m.tenant === undefined || by.tenant === m.tenant) && (m.user === undefined || by.user === m.user),
    );
    if (!matched) return 'origin.by does not match ownerBy';
    const p = origin.principal;
    if (!p || typeof p.id !== 'string' || !p.id) return 'an owner origin requires an owner principal';
    if (!Array.isArray(p.labels) || !p.labels.includes(OWNER_LABEL)) return `an owner origin must carry the ${OWNER_LABEL} label`;
    if (owners.length > 0 && !owners.includes(p.id) && !(allOwners && allOwners.includes(p.id))) {
      return `${p.id} is not one of policy.owners`;
    }
    return undefined;
  }
  return peerRefusal(origin, allOwners && allOwners.length > 0 ? allOwners : owners);
}

/**
 * Why a module may not act in a session as `origin` (`KernelContext.lanes.command` / `input`), if
 * it may not: only as a peer (an agent outside this daemon), never one carrying the owner label or
 * named as an owner (`policy.owners`). A person's, a host's or the kernel's origin is the kernel's
 * to give, and an owner's would make the policy run the turn as the owner's (`Policy.plan`: bypass).
 */
function peerRefusal(origin: Origin | undefined, owners: readonly string[]): string | undefined {
  if (origin?.kind !== 'peer') return `origin.kind "peer", not ${JSON.stringify(origin?.kind)}`;
  const p = origin.principal;
  if (Array.isArray(p?.labels) && p.labels.includes(OWNER_LABEL)) return `a peer never carries the ${OWNER_LABEL} label`;
  if (p && owners.includes(p.id)) return `${p.id} is an owner, never a peer`;
  return undefined;
}

/** Only what `KernelContext.runConfig.set` may say: its untyped code passes nothing else on. */
function runOverrides(id: string, o: KernelRunOverrides): KernelRunOverrides {
  if (!isObject(o)) throw new Error(`module ${id}: runConfig.set takes an object`);
  const bad = (k: string, what: string): never => {
    throw new Error(`module ${id}: runConfig.set: ${k} must be ${what}`);
  };
  const out: KernelRunOverrides = {};
  for (const k of ['preset', 'model', 'effort'] as const) {
    const v = o[k];
    if (v === undefined) continue;
    out[k] = v === null || nonEmpty(v) ? v : bad(k, 'a non-empty string or null');
  }
  if (o.mode !== undefined) out.mode = o.mode === 'default' || o.mode === 'plan' ? o.mode : bad('mode', '"default" or "plan"');
  if (o.newContext !== undefined) out.newContext = typeof o.newContext === 'boolean' ? o.newContext : bad('newContext', 'a boolean');
  if (o.profile !== undefined) out.profile = o.profile === null || o.profile === 'bypass' || o.profile === 'restricted' ? o.profile : bad('profile', '"bypass", "restricted" or null');
  if (o.named !== undefined) {
    const n = o.named;
    if (n === null) out.named = null;
    else if (!isObject(n) || !nonEmpty(n.name) || !['catalog', 'preset', 'instance', 'id'].includes(n.source as string) || (n.profile !== undefined && !nonEmpty(n.profile))) bad('named', '{ name, source: catalog | preset | instance | id, profile? } or null');
    else out.named = { name: n.name, source: n.source as NonNullable<KernelRunOverrides['named']>['source'], ...(n.profile !== undefined ? { profile: n.profile } : {}) };
  }
  return out;
}
