import { dirname } from 'node:path';
import { Type } from '@sinclair/typebox';
import type { AdminContribution, ChannelAdapter, ChannelModule } from '@agents-io/protocol';
import { adminContributions } from './admin-contributions.js';
import { NO_REGISTRIES } from './core.js';
import {
  badChannelModule,
  markTenantChannelModule,
  type ChannelAdminContribution,
  type ChannelRegistry,
  type DefaultEvidence,
} from './channel-registry.js';
import { ConfigError, configPath, readConfigFile, resolveModuleEntry, type LoadOptions, type ModuleFileEntry, type TenantChannelModuleEntry } from './config.js';
import type { HarnessRegistry } from './harness-registry.js';
import {
  ChannelModuleFiles,
  accountFromFields,
  isDescriptorCredentialField,
  isModuleChannelType,
  isModulePath,
  moduleChannelType,
  moduleSpec,
  validateAccountFieldNames,
  type ModuleAccountMatcher,
} from './module-channel.js';
import { badChannelAdapter, loadChannelFile, loadFeatureModule, resolveModuleFile } from './module-loader.js';
import type { ModuleRegistry, RegisteredModule } from './modules.js';

/*
 * Third parties' modules named in a config file (core-slimming §5 "the same contract"): the bundled
 * `aio serve` imports them when it starts, before it resolves the config, so that what they say
 * about the config is read as a built-in module's is:
 *   - `modules` entries: feature modules (`ModuleManifest`, origin `module`), registered after the
 *     registry's own, in file order; each one's settings are its entry's `config`;
 *   - `type: "module"` channel entries: their files, so a `ChannelModule` descriptor one exports
 *     checks, resolves and builds its entries (`moduleChannelType`), and its admin routes are served
 *     (claimed against the channel types' and the harness kinds' as theirs are against one another).
 * Their code is in-process code the deployment's config names, as trusted as the daemon's own
 * (INVARIANTS ID-3 boundary 2), and gets what a built-in module gets; what it may stamp or grant
 * stays the kernel's to say (ID-3, ID-10). A `use: "module"` harness module is imported at the
 * gateway's start, as before (its descriptor's `declares` and `cli` are read then).
 */

/** The registries a config is resolved with and a gateway runs, with what a config file's modules add. */
export interface ConfigModules {
  /** The given feature modules (default none; `@agents-io/daemon`'s: the built-in ones), then those of the file's `modules` entries (origin `module`). */
  moduleRegistry: ModuleRegistry;
  /** The given channel types (default none; `@agents-io/daemon`'s: the built-in ones); their `module` type reads the descriptors the file's module channel entries export. */
  channelRegistry: ChannelRegistry;
  /**
   * The same import of another version of the file, over the registries this one was given (not
   * the ones it answered): what the next start would read it with. For the console
   * (`GatewayOptions.importModules`), which validates, shows and applies a document so.
   */
  importModules: ImportConfigModules;
}

/**
 * `importConfigModules` of a parsed config file in `baseDir`, over registries fixed beforehand
 * (`ConfigModules.importModules`); `o.harnessRegistry`, the harness kinds the daemon runs (the
 * console's), replaces the one given beforehand, whose admin contributions a descriptor's are
 * claimed against.
 */
export type ImportConfigModules = (raw: unknown, o: { baseDir: string; harnessRegistry?: HarnessRegistry }) => Promise<ConfigModules>;

/**
 * `importConfigModules` of the file `loadConfig` would read (`o.path`, `$AIO_CONFIG`,
 * `./aio.config.json`): give the registries it returns to `loadConfig` and to `Gateway.start`.
 */
export async function loadConfigModules(o: LoadOptions = {}): Promise<ConfigModules> {
  const { path, raw } = readConfigFile(o);
  const slotDir = o.slotDir ?? ((o.env ?? process.env).AIO_SLOT_DIR?.trim() || undefined);
  return importConfigModules(raw, {
    baseDir: dirname(path),
    ...(slotDir ? { slotDir } : {}),
    ...(o.moduleRegistry ? { moduleRegistry: o.moduleRegistry } : {}),
    ...(o.channelRegistry ? { channelRegistry: o.channelRegistry } : {}),
    ...(o.harnessRegistry ? { harnessRegistry: o.harnessRegistry } : {}),
  });
}

/**
 * Import the module files a parsed config file names that its resolution reads, and answer the
 * registries to resolve it with and run it on (the same to both: `resolveConfig` / `loadConfig`
 * and `Gateway.start`). An entry that does not have the shape the file schema wants is left to
 * the config's resolution, which says what is wrong with it. A `modules` entry whose file is
 * missing, cannot be imported, exports no manifest, or whose manifest its registry refuses (its
 * shape; an id, config section, tool, command or feature another module has) fails with a
 * `ConfigError` naming the entry (`modules[<i>] (module <file>): …`); so does a module channel file
 * that cannot be imported or exports a descriptor of the wrong shape (`channels[<i>] (module <file>): …`),
 * or whose descriptor's admin contribution has a route or schema name that is the console's own
 * or that a channel type, an earlier descriptor or a harness kind of `o.harnessRegistry` (default
 * none; `@agents-io/daemon`'s: the built-in ones) contributes too. The answer has no harness
 * registry: the one given is only claimed against (give `loadConfig` and `Gateway.start` the same).
 * A file naming no module files gives the registries back as they are. `importModules` in the
 * answer imports another version of the file over the same given registries.
 */
export async function importConfigModules(raw: unknown, o: { baseDir: string; slotDir?: string; moduleRegistry?: ModuleRegistry; channelRegistry?: ChannelRegistry; harnessRegistry?: HarnessRegistry }): Promise<ConfigModules> {
  const base = {
    moduleRegistry: o.moduleRegistry ?? NO_REGISTRIES.moduleRegistry,
    channelRegistry: o.channelRegistry ?? NO_REGISTRIES.channelRegistry,
    harnessRegistry: o.harnessRegistry ?? NO_REGISTRIES.harnessRegistry,
    ...(o.slotDir ? { slotDir: o.slotDir } : {}),
  };
  const importModules: ImportConfigModules = (next, at) => importConfigModules(next, { ...base, baseDir: at.baseDir, ...(at.harnessRegistry ? { harnessRegistry: at.harnessRegistry } : {}) });
  let { moduleRegistry, channelRegistry } = base;
  const { harnessRegistry } = base;
  const slotDir = o.slotDir;
  const file = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const path = configPath(o.baseDir);
  // A module channel entry's file, as the config's resolution finds it (`moduleChannelType` `resolve`).
  const fileOf = (spec: string): { file: string } | { error: string } => resolveModuleFile(spec, isModulePath(spec) ? path(spec) : undefined, path('.'), slotDir);

  const entries = Array.isArray(file.modules) ? file.modules : [];
  for (const [index, e] of entries.entries()) {
    if (!isEntry(e)) continue;
    const ref = resolveModuleEntry(e, index, path, slotDir);
    const where = `modules[${index}] (module ${ref.module})`;
    const manifest = await loadFeatureModule({ file: ref.module, ...(ref.export !== undefined ? { export: ref.export } : {}), where }).catch((err: Error) => {
      throw new ConfigError(err.message);
    });
    const r: RegisteredModule = { manifest, origin: 'module', entry: ref };
    try {
      moduleRegistry = moduleRegistry.with([r]);
    } catch (err) {
      throw new ConfigError(`${where}: ${(err as Error).message}`);
    }
  }

  const moduleType = channelRegistry.get('module');
  const channels = Array.isArray(file.channels) ? file.channels : [];
  if (isModuleChannelType(moduleType)) {
    const files = new ChannelModuleFiles(
      (spec) => {
        const r = fileOf(spec);
        return 'file' in r ? r.file : undefined;
      },
      (spec) => moduleSpec(spec, path),
    );
    const admins: ChannelAdminContribution[] = [];
    // Each descriptor's contribution once, whichever entries (and spellings of its file) name it.
    const seen = new Set<AdminContribution>();
    for (const [index, e] of channels.entries()) {
      if (!isModuleChannel(e)) continue;
      const spec = e.module;
      const r = fileOf(spec);
      // A missing file is the config's resolution's to report (`channels[<i>].module: …`).
      if ('error' in r) continue;
      const where = `channels[${index}] (module ${r.file})`;
      const loaded = await loadChannelFile({ file: r.file, ...(e.export !== undefined ? { export: e.export } : {}), where }).catch((err: Error) => {
        throw new ConfigError(err.message);
      });
      if ('other' in loaded) {
        throw new ConfigError(`${where}: ${loaded.what} is not a function`);
      }
      files.addLoadedExport(r.file, e.export, 'descriptor' in loaded ? loaded.descriptor : loaded.factory);
      if (!('descriptor' in loaded)) continue;
      const d = loaded.descriptor;
      const bad = badChannelModule(d as unknown as Partial<Record<string, unknown>>);
      if (bad) throw new ConfigError(`${where}: the export is not a ChannelModule descriptor (bad ${bad})`);
      if (d.admin?.console !== undefined)
        throw new ConfigError(`${where}: bad admin.console (a module file's descriptor adds no console settings: the config's console section is checked before its module files are imported)`);
      files.addDescriptor(spec, r.file, e.export, d);
      if (d.admin && !seen.has(d.admin)) {
        const admin: AdminContribution = d.admin;
        seen.add(admin);
        // The given registries against one another first: a clash of theirs is not the entry's (a plain Error, as at the gateway's start).
        adminContributions(harnessRegistry, channelRegistry);
        try {
          // After the channel types' and the descriptors' before it, before the harness kinds': in the order the daemon serves them (`adminContributions`).
          adminContributions(harnessRegistry, channelRegistry.with({ admins: [...admins, { type: 'module', admin }] }));
        } catch (err) {
          throw new ConfigError(`${where}: ${(err as Error).message}`);
        }
        admins.push({ type: 'module', admin });
      }
    }
    const matchers = await collectDefaultChannelMatchers(file, fileOf);
    if (files.size || matchers.length) channelRegistry = channelRegistry.with({ replace: moduleChannelType(files, matchers), admins });
  }
  return { moduleRegistry, channelRegistry, importModules };
}

/** Loaded deployment-declared channel modules for non-local tenants and default-tenant `type: "module"` matchers. */
export interface LoadedTenantChannelModules {
  /** Wrapped `ChannelModule`s (`tenantSafe: true`) for non-local tenants' `ChannelRegistry` only (Round 2 P0-1). */
  readonly modules: readonly ChannelModule[];
  /** Per-type defaultEvidence (`'caps' | 'ungranted'`, defaulting to `'ungranted'`). */
  readonly defaultEvidence: Readonly<Record<string, DefaultEvidence>>;
  /** Matchers for default-tenant `type: "module"` channels sharing a platform account namespace (TN-6). */
  readonly defaultMatchers: readonly ModuleAccountMatcher[];
}

const asObj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

/**
 * Load host-declared `tenants.channelModules` entries via `loadChannelFile`, stamping
 * `tenantSafe: true`, stripping `admin` unless `allowAdmin: true`, applying `defaultEvidence`,
 * validating `accountFields` against `SE-1` and `x-credential`, and tagging each wrapped module
 * with `allowUnclaimed`. Never registers these modules into the default tenant's `ChannelRegistry`.
 */
export async function loadTenantChannelModules(
  specs: readonly TenantChannelModuleEntry[],
  o: { baseDir: string; slotDir?: string },
): Promise<LoadedTenantChannelModules> {
  if (!specs.length) return { modules: [], defaultEvidence: {}, defaultMatchers: [] };
  const path = configPath(o.baseDir);
  const modules: ChannelModule[] = [];
  const defaultEvidence: Record<string, DefaultEvidence> = {};
  const defaultMatchers: ModuleAccountMatcher[] = [];
  const seenTypes = new Set<string>();

  for (const [index, entry] of specs.entries()) {
    const where = `tenants.channelModules[${index}]`;
    if (entry.accountFields) {
      validateAccountFieldNames(entry.accountFields, `${where}.accountFields`);
    }
    const r = resolveModuleFile(entry.module, isModulePath(entry.module) ? path(entry.module) : undefined, path('.'), o.slotDir);
    if (entry.tenantSafe !== true) continue;
    if ('error' in r) throw new ConfigError(`${where}.module: ${r.error}`);
    const modWhere = `${where} (module ${r.file})`;
    const loaded = await loadChannelFile({
      file: r.file,
      ...(entry.export !== undefined ? { export: entry.export } : {}),
      where: modWhere,
    }).catch((err: Error) => {
      throw new ConfigError(err.message);
    });
    if ('other' in loaded) {
      throw new ConfigError(`${modWhere}: ${loaded.what} is not a function or ChannelModule descriptor`);
    }

    let wrapped: ChannelModule;
    let exportValue: unknown;
    if ('descriptor' in loaded) {
      const d = loaded.descriptor;
      const bad = badChannelModule(d as unknown as Partial<Record<string, unknown>>);
      if (bad) throw new ConfigError(`${modWhere}: the export is not a ChannelModule descriptor (bad ${bad})`);
      if (entry.type !== undefined && entry.type !== d.type) {
        throw new ConfigError(`${where}: type ${JSON.stringify(entry.type)} does not match descriptor type ${JSON.stringify(d.type)}`);
      }
      if (entry.allowAdmin === true && d.admin?.console !== undefined) {
        throw new ConfigError(`${modWhere}: bad admin.console (a module file's descriptor adds no console settings)`);
      }
      if (entry.accountFields?.length) {
        for (const [fi, f] of entry.accountFields.entries()) {
          if (isDescriptorCredentialField(d, f)) {
            throw new ConfigError(`${where}.accountFields[${fi}]: field ${JSON.stringify(f)} is marked as a credential (SE-1)`);
          }
        }
      }
      const { admin: rawAdmin, ...rest } = d;
      wrapped = {
        ...(rest as ChannelModule<Record<string, unknown>, Record<string, unknown>>),
        tenantSafe: true,
        ...(entry.allowAdmin === true && rawAdmin !== undefined ? { admin: rawAdmin } : {}),
        platformAccount: (resolved) => {
          const fromDesc = d.platformAccount?.(resolved);
          if (typeof fromDesc === 'string' && fromDesc.length > 0) return fromDesc;
          if (entry.accountFields?.length && !entry.accountFields.some((f) => isDescriptorCredentialField(d, f, resolved))) {
            return accountFromFields(resolved, entry.accountFields);
          }
          return undefined;
        },
      } as ChannelModule;
      exportValue = d;
    } else {
      const factory = loaded.factory;
      if (typeof entry.type !== 'string' || !entry.type.trim()) {
        throw new ConfigError(`${modWhere}: factory channel module requires an explicit "type"`);
      }
      const type = entry.type;
      wrapped = {
        type,
        tenantSafe: true,
        entry: {
          config: Type.Optional(Type.Unknown()),
        },
        resolve(ch, ctx) {
          return ch.config !== undefined ? { ...ch, config: ctx.substitute(ch.config, `${ctx.where}.config`) } : ch;
        },
        platformAccount: (resolved) => {
          if (!entry.accountFields?.length) return undefined;
          return accountFromFields(asObj(resolved.config), entry.accountFields);
        },
        async create(ch, init) {
          const log = (level: 'debug' | 'info' | 'warn' | 'error' | 'fatal', msg: string, data?: unknown) =>
            init.log(level, `channel ${type} (${r.file}): ${msg}`, data);
          let adapter: ChannelAdapter;
          try {
            adapter = await factory({ account: ch.account, config: ch.config, log });
          } catch (e) {
            throw new ConfigError(`channels[${init.index}] (${type}): factory failed: ${(e as Error).message}`);
          }
          const bad = badChannelAdapter(adapter);
          if (bad) throw new ConfigError(`channels[${init.index}] (${type}): the factory did not return a ChannelAdapter (bad ${bad})`);
          return { adapter, config: ch.config, ...(adapter.close ? { close: () => adapter.close!() } : {}) };
        },
      };
      exportValue = factory;
    }

    if (seenTypes.has(wrapped.type)) {
      throw new ConfigError(`${where}: channel type ${JSON.stringify(wrapped.type)} is declared twice in tenants.channelModules`);
    }
    seenTypes.add(wrapped.type);
    markTenantChannelModule(wrapped, { allowUnclaimed: entry.allowUnclaimed === true });
    modules.push(wrapped);
    defaultEvidence[wrapped.type] = entry.defaultEvidence ?? 'ungranted';
    defaultMatchers.push({
      file: r.file,
      ...(entry.export !== undefined ? { export: entry.export } : {}),
      type: wrapped.type,
      value: exportValue,
      ...(entry.accountFields ? { accountFields: entry.accountFields } : {}),
    });
  }

  return { modules, defaultEvidence, defaultMatchers };
}

/** Collect `tenants.channelModules` matchers for default-tenant `type: "module"` entries without adding types to default's registry. */
async function collectDefaultChannelMatchers(
  file: Record<string, unknown>,
  fileOf: (spec: string) => { file: string } | { error: string },
): Promise<ModuleAccountMatcher[]> {
  const tenantsRaw = file.tenants;
  if (!tenantsRaw || typeof tenantsRaw !== 'object' || Array.isArray(tenantsRaw)) return [];
  const specs = (tenantsRaw as { channelModules?: unknown }).channelModules;
  if (!Array.isArray(specs)) return [];
  const out: ModuleAccountMatcher[] = [];
  for (const rawSpec of specs) {
    if (!isTenantChannelModuleSpec(rawSpec) || rawSpec.tenantSafe !== true) continue;
    const r = fileOf(rawSpec.module);
    if ('error' in r) continue;
    let value: unknown;
    let resolvedType = rawSpec.type;
    try {
      const loaded = await loadChannelFile({
        file: r.file,
        ...(rawSpec.export !== undefined ? { export: rawSpec.export } : {}),
        where: `tenants.channelModules (module ${r.file})`,
      });
      if ('descriptor' in loaded) {
        value = loaded.descriptor;
        resolvedType ??= loaded.descriptor.type;
      } else if ('factory' in loaded) {
        value = loaded.factory;
      }
    } catch {
      // Errors on host-declared tenant channel modules are reported by loadTenantChannelModules.
    }
    out.push({
      file: r.file,
      ...(rawSpec.export !== undefined ? { export: rawSpec.export } : {}),
      ...(resolvedType !== undefined ? { type: resolvedType } : {}),
      ...(rawSpec.accountFields ? { accountFields: rawSpec.accountFields } : {}),
      ...(value !== undefined ? { value } : {}),
    });
  }
  return out;
}

function isTenantChannelModuleSpec(e: unknown): e is TenantChannelModuleEntry {
  if (!e || typeof e !== 'object' || Array.isArray(e)) return false;
  const x = e as Record<string, unknown>;
  return (
    typeof x.module === 'string' &&
    x.module.length > 0 &&
    (x.export === undefined || typeof x.export === 'string') &&
    (x.type === undefined || typeof x.type === 'string') &&
    (x.accountFields === undefined || (Array.isArray(x.accountFields) && x.accountFields.every((f) => typeof f === 'string')))
  );
}

/** A `modules` entry of the file schema's shape (anything else is the resolution's to report). */
function isEntry(e: unknown): e is ModuleFileEntry {
  if (!e || typeof e !== 'object' || Array.isArray(e)) return false;
  const x = e as Record<string, unknown>;
  return x.use === 'module' && typeof x.module === 'string' && (x.export === undefined || typeof x.export === 'string') && Object.keys(x).every((k) => ['use', 'module', 'export', 'config'].includes(k));
}

/** A `type: "module"` channel entry naming a file (and an export). */
function isModuleChannel(e: unknown): e is { type: 'module'; module: string; export?: string } {
  if (!e || typeof e !== 'object' || Array.isArray(e)) return false;
  const x = e as Record<string, unknown>;
  return x.type === 'module' && typeof x.module === 'string' && (x.export === undefined || typeof x.export === 'string');
}
