import { createHash } from 'node:crypto';
import { isAbsolute, join, resolve as resolvePath } from 'node:path';
import { Type, type TObject, type TSchema } from '@sinclair/typebox';
import { errors, type AdminContribution, type ChannelModule, type ChannelResolveContext } from '@agents-io/protocol';
import { setModuleAccountResolver, type ChannelRegistry } from './channel-registry.js';
import { ConfigError } from './config-error.js';
import { badChannelAdapter, loadChannelModule, resolveModuleFile } from './module-loader.js';
import { credentialMark, isSecretKey } from './schema-marks.js';

/*
 * The `module` channel type: an in-process channel plugin, an ES module outside this repo
 * exporting a ChannelFactory, or a ChannelModule descriptor (`@agents-io/protocol`). The daemon's
 * own type (it needs the daemon's module loader), registered in its bundle next to the channel
 * packages' types. A descriptor is read only when the daemon imported the config's module files
 * before it resolved the config (`loadConfigModules`, which registers this type bound to what they
 * export: `moduleChannelType(files)`); the type registered in the bundle knows none, and imports a
 * factory when the channel is built, as before descriptors.
 */

/**
 * A `module` entry's own keys. `module` as written is a path (relative to the config file) to a
 * package directory or a .js/.mjs file, or a bare package specifier resolved from the config
 * file's directory; resolved, it is the file to import. `config` is env-substituted and handed to
 * the factory; with a descriptor, its `resolve` makes it what `create` gets.
 */
export type ModuleChannelEntry = { type: 'module'; module: string; export?: string; config?: unknown };

/**
 * A resolved `module` entry: `module` is the file to import. An entry whose file exports a
 * descriptor also keeps `spec`, its `module` as written (`moduleSpec`: a path made absolute
 * against the config file's directory, a bare specifier as is), which names its state directory
 * (`descriptorStateDir`); the file schema has no such key.
 */
export type ModuleChannelSettings = ModuleChannelEntry & { spec?: string };

/** Whether a `module` as written is a path (relative to the config file's directory, under `~`, or absolute), not a bare specifier. */
export const isModulePath = (spec: string): boolean => spec.startsWith('.') || spec.startsWith('~') || isAbsolute(spec);

/**
 * A `module` as written, normalized: a path made absolute against the config file's directory
 * (`path`: the config's `ctx.path`) and normalized (`a/../b` is `b`), a bare specifier as written.
 * Not the file it resolves to, which a package upgrade moves (pnpm's real path carries the version).
 */
export const moduleSpec = (spec: string, path: (p: string) => string): string => (isModulePath(spec) ? resolvePath(path(spec)) : spec);

/** A module file and export, as one key (a resolved entry's: its owner, channel-stamping F4). */
const fileKey = (module: string, exp: string | undefined) => JSON.stringify([module, exp ?? null]);

/**
 * The state directory of a channel a descriptor builds: the host's for the `module` type and the
 * account (`<dataDir>/channels/module.<account>`, which every module file's channels on that
 * account would share), divided by the entry's `module` as written and its export (the first 16
 * hex digits of the SHA-256 of `["<spec>", <export or null>]`, `spec` as `moduleSpec` normalizes
 * it). Not by the file it resolves to (the owner's): a package upgrade moves that, and the channel
 * keeps its state across it, as across a restart. Another `module` (another spelling of it too,
 * such as a path into `node_modules` for a bare specifier) or another export names another
 * directory. An entry without `spec` (not resolved by this type) is divided by its file. One
 * descriptor's entries on one account with the same spec share it (its `validateAll` can refuse two such).
 */
function descriptorStateDir(typeDir: string, entry: ModuleChannelSettings): string {
  return join(typeDir, createHash('sha256').update(fileKey(entry.spec ?? entry.module, entry.export)).digest('hex').slice(0, 16));
}

/** A module file and export as the descriptors are kept by: the file normalized (`a/../b` is `b`), as the module loader imports it. */
const descriptorKey = (file: string, exp: string | undefined) => fileKey(resolvePath(file), exp);

/**
 * What the module files of a config's `type: "module"` entries export (`loadConfigModules`): their
 * descriptors, by the file an entry's `module` resolves to (`fileOf`: from the config file's
 * directory, as the config's resolution does), so another spelling of the same file finds the same.
 * An entry's `module` as written (`specOf` normalizes it: `moduleSpec` against the config file's
 * directory) keeps the file it resolved to when it was imported, so a descriptor these files were
 * made with still answers for its entries after the file is gone or resolves elsewhere (the
 * console's marks of the daemon's start, `ConfigStore`).
 */
export class ChannelModuleFiles {
  private readonly resolved = new Map<string, ChannelModule>();
  private readonly exports = new Map<string, unknown>();
  /** `module` as entries write it (`specOf`) → the file it resolved to (only ones that resolved). */
  private readonly files = new Map<string, string>();

  constructor(
    private readonly fileOf: (spec: string) => string | undefined,
    private readonly specOf: (spec: string) => string = (spec) => spec,
  ) {}

  /** A descriptor an entry's file exports: `spec` as the entry writes `module`, `file` as it resolved. */
  addDescriptor(spec: string, file: string, exp: string | undefined, d: ChannelModule): void {
    this.files.set(this.specOf(spec), file);
    this.resolved.set(descriptorKey(file, exp), d);
    this.exports.set(descriptorKey(file, exp), d);
  }

  /** Record the loaded export value (factory or descriptor) for `(file, exp)`. */
  addLoadedExport(file: string, exp: string | undefined, value: unknown): void {
    this.exports.set(descriptorKey(file, exp), value);
  }

  /** Previously loaded export value for `(file, exp)`, if recorded. */
  loadedExport(file: string, exp: string | undefined): unknown {
    return this.exports.get(descriptorKey(file, exp));
  }

  /** The descriptor of an entry as the document has it (`module` as written: the file it resolved to when imported, else now). */
  ofWritten(entry: { module?: unknown; export?: unknown }): ChannelModule | undefined {
    if (typeof entry.module !== 'string') return undefined;
    const spec = this.specOf(entry.module);
    let file = this.files.get(spec);
    if (file === undefined) {
      file = this.fileOf(entry.module);
      if (file === undefined) return undefined;
      this.files.set(spec, file);
    }
    return this.resolved.get(descriptorKey(file, typeof entry.export === 'string' ? entry.export : undefined));
  }

  /** The descriptor of a resolved entry (`module` the file). */
  ofFile(entry: { module: string; export?: string }): ChannelModule | undefined {
    return this.resolved.get(descriptorKey(entry.module, entry.export));
  }

  /** How many files and exports export a descriptor. */
  get size(): number {
    return this.resolved.size;
  }
}

/** Internal per-call slot directory attached to `ChannelResolveContext` by `resolveChannels`. */
const channelResolveSlotDirs = new WeakMap<ChannelResolveContext, string>();

/** Associate a slot/release directory with a `ChannelResolveContext` for bare-specifier resolution. */
export function setChannelResolveSlotDir(ctx: ChannelResolveContext, slotDir: string | undefined): void {
  if (slotDir) channelResolveSlotDirs.set(ctx, slotDir);
}

/** The `module` types this file made (the loader replaces only one of these in a registry), with the module files each reads. */
const moduleTypes = new WeakMap<ChannelModule, ChannelModuleFiles | undefined>();

/** Whether `m` is the daemon's `module` channel type (the bundle's, or one bound to a config's module files). */
export function isModuleChannelType(m: ChannelModule | undefined): boolean {
  return m !== undefined && moduleTypes.has(m);
}

/**
 * The admin contribution (`ChannelModule.admin`) of the descriptor a resolved entry's module file
 * exports, when `registry` has the daemon's `module` type bound to it; none for any other entry. For
 * a channel applied live: its routes are served only if the console mounted them at the start.
 */
export function descriptorAdmin(registry: ChannelRegistry, entry: { type: string }): AdminContribution | undefined {
  const m = registry.get(entry.type);
  const files = m ? moduleTypes.get(m) : undefined;
  return files?.ofFile(entry as ModuleChannelSettings)?.admin;
}

const entrySchemas = new WeakMap<ChannelModule, TObject>();

/** A descriptor's `entry` as the closed object a `module` entry's `config` is checked against. */
function configSchema(d: ChannelModule): TObject {
  let s = entrySchemas.get(d);
  if (!s) entrySchemas.set(d, (s = Type.Object(d.entry as Record<string, TSchema>, { additionalProperties: false })));
  return s;
}

const asObject = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

/** Host `tenants.channelModules` metadata for matching default-tenant `type: "module"` entries (TN-6). */
export interface ModuleAccountMatcher {
  readonly file: string;
  readonly export?: string;
  readonly type?: string;
  readonly accountFields?: readonly string[];
  readonly value?: unknown;
}

/** Reject `accountFields` entries whose key segments are empty or match the free-form secret-key matcher (SE-1). */
export function validateAccountFieldNames(fields: readonly string[], where: string): void {
  for (const [i, field] of fields.entries()) {
    const segs = field.split('.');
    if (segs.some((s) => !s || isSecretKey(s))) {
      throw new ConfigError(`${where}[${i}]: field ${JSON.stringify(field)} cannot be used in accountFields (matches secret-key rule SE-1)`);
    }
  }
}

/** Whether `field` on descriptor `d` is marked `x-credential` (or `isCredential`) in its schema. */
export function isDescriptorCredentialField(d: ChannelModule, field: string, entry?: Record<string, unknown>): boolean {
  const segs = field.split('.');
  if (segs.some((s) => !s || isSecretKey(s))) return true;
  const top = Object.hasOwn(d.entry, segs[0]!) ? d.entry[segs[0]!] : undefined;
  if (top && credentialMark(top, segs.slice(1))) return true;
  if (!top && Object.hasOwn(d.entry, 'config') && credentialMark(d.entry.config, segs)) return true;
  if (d.isCredential) {
    const target = entry ?? {};
    try {
      if (d.isCredential(segs, target) === true) return true;
      if (!top && Object.hasOwn(d.entry, 'config') && d.isCredential(['config', ...segs], target) === true) return true;
    } catch {
      // ignore descriptors whose isCredential assumes populated entry fields
    }
  }
  return false;
}

function readConfigField(obj: Record<string, unknown>, field: string): unknown {
  if (Object.hasOwn(obj, field)) return obj[field];
  if (!field.includes('.')) return undefined;
  let cur: unknown = obj;
  for (const s of field.split('.')) {
    if (!cur || typeof cur !== 'object' || Array.isArray(cur) || !Object.hasOwn(cur, s)) return undefined;
    cur = (cur as Record<string, unknown>)[s];
  }
  return cur;
}

/** Join non-empty scalar values from resolved config in `fields` order (`undefined` if none). */
export function accountFromFields(resolved: Record<string, unknown>, fields: readonly string[]): string | undefined {
  const parts: string[] = [];
  for (const field of fields) {
    const val = readConfigField(resolved, field);
    if (typeof val === 'string') {
      const s = val.trim();
      if (s.length > 0) parts.push(s);
    } else if ((typeof val === 'number' && Number.isFinite(val)) || typeof val === 'boolean') {
      parts.push(String(val));
    }
  }
  return parts.length > 0 ? parts.join(':') : undefined;
}

function findAccountMatcher(
  matchers: readonly ModuleAccountMatcher[] | undefined,
  files: ChannelModuleFiles | undefined,
  modFile: string,
  modExport: string | undefined,
): ModuleAccountMatcher | undefined {
  if (!matchers?.length) return undefined;
  const target = resolvePath(modFile);
  const exact = matchers.find((m) => resolvePath(m.file) === target && m.export === modExport);
  if (exact) return exact;
  const loaded = files?.loadedExport(modFile, modExport);
  if (loaded !== undefined) {
    const byVal = matchers.find((m) => resolvePath(m.file) === target && m.value !== undefined && m.value === loaded);
    if (byVal) return byVal;
  }
  return undefined;
}

function resolveModulePlatformAccount(
  entry: Record<string, unknown>,
  files?: ChannelModuleFiles,
  matchers?: readonly ModuleAccountMatcher[],
): { type: string; account: string } | undefined {
  const modFile = typeof entry.module === 'string' ? entry.module : undefined;
  if (!modFile) return undefined;
  const modExport = typeof entry.export === 'string' ? entry.export : undefined;
  const cfgObj = asObject(entry.config);
  const account = typeof entry.account === 'string' ? entry.account : 'default';
  const d = files?.ofFile({ module: modFile, ...(modExport !== undefined ? { export: modExport } : {}) });
  const matcher = findAccountMatcher(matchers, files, modFile, modExport);
  if (d) {
    const fullEntry = { ...cfgObj, account, type: d.type };
    const fromDesc = d.platformAccount?.(fullEntry);
    if (typeof fromDesc === 'string' && fromDesc.length > 0) return { type: d.type, account: fromDesc };
    if (matcher?.accountFields?.length && !matcher.accountFields.some((f) => isDescriptorCredentialField(d, f, fullEntry))) {
      const acc = accountFromFields(fullEntry, matcher.accountFields);
      if (acc !== undefined) return { type: d.type, account: acc };
    }
    return undefined;
  }
  if (matcher?.type && matcher.accountFields?.length && !matcher.accountFields.some((f) => f.split('.').some((s) => !s || isSecretKey(s)))) {
    const acc = accountFromFields(cfgObj, matcher.accountFields);
    if (acc !== undefined) return { type: matcher.type, account: acc };
  }
  return undefined;
}

/**
 * The `module` channel type, reading the descriptors in `files` (none: the bundle's, which builds
 * from a factory only). For an entry whose file exports a descriptor: its `entry` checks the
 * entry's `config` (closed; absent is `{}`), its `resolve` resolves that `config` (`ctx.where` is
 * `channels[<i>].config`), its `validateAll` gets the entries naming the same file and export, its
 * `isCredential`, `credentialHint` and `implicitEnv` answer under `config`, and its `create` gets the
 * resolved `config` with the entry's `account`, and a `stateDir` of its `module` as written and
 * export (`descriptorStateDir`; the resolved entry keeps that as `spec`). The entry's own keys
 * (`type`, `account`, `evidence`, …) stay the host's whatever it returns (`config.ts` `resolveChannels`).
 */
export function moduleChannelType(
  files?: ChannelModuleFiles,
  matchers?: readonly ModuleAccountMatcher[],
): ChannelModule<ModuleChannelEntry, ModuleChannelSettings> {
  const m: ChannelModule<ModuleChannelEntry, ModuleChannelSettings> = {
    type: 'module',
    entry: {
      module: Type.String(),
      /** Export holding the factory or descriptor (default `createChannel`, else `default`). */
      export: Type.Optional(Type.String()),
      config: Type.Optional(Type.Unknown()),
    },

    // One module file and export is one adapter (channel-stamping F4).
    owner: (entry) => fileKey(entry.module, entry.export),

    platformAccount: (entry) => resolveModulePlatformAccount(entry as Record<string, unknown>, files, matchers)?.account,

    isCredential(path, entry) {
      const d = files?.ofWritten(entry);
      if (!d || path[0] !== 'config' || path.length < 2) return false;
      const [key, ...below] = path.slice(1);
      const own = Object.hasOwn(d.entry, key!) ? d.entry[key!] : undefined;
      return credentialMark(own, below) || d.isCredential?.(path.slice(1), asObject(entry.config)) === true;
    },

    credentialHint(path, entry) {
      const d = files?.ofWritten(entry);
      return d && path[0] === 'config' ? d.credentialHint?.(path.slice(1), asObject(entry.config)) : undefined;
    },

    implicitEnv(entry) {
      const names = files?.ofWritten(entry)?.implicitEnv?.(asObject(entry.config));
      return Array.isArray(names) ? names.filter((n): n is string => typeof n === 'string') : [];
    },

    resolve(entry, ctx) {
      const spec = entry.module;
      const slotDir = channelResolveSlotDirs.get(ctx) ?? (ctx.env.AIO_SLOT_DIR?.trim() || undefined);
      const r = resolveModuleFile(spec, isModulePath(spec) ? ctx.path(spec) : undefined, ctx.path('.'), slotDir);
      if ('error' in r) return ctx.fail(`${ctx.where}.module: ${r.error}`);
      const d = files?.ofFile({ module: r.file, ...(entry.export !== undefined ? { export: entry.export } : {}) });
      if (!d) return { ...entry, module: r.file, ...(entry.config !== undefined ? { config: ctx.substitute(entry.config, `${ctx.where}.config`) } : {}) };
      const where = `${ctx.where}.config`;
      const config = entry.config ?? {};
      const errs = errors(configSchema(d), config);
      if (errs.length) return ctx.fail(`invalid config: ${errs.slice(0, 5).map((e) => `${where}${e}`).join('; ')}`);
      const dctx: ChannelResolveContext = { ...ctx, where };
      return { ...entry, module: r.file, spec: moduleSpec(spec, ctx.path), config: d.resolve(config as Record<string, unknown>, dctx) };
    },

    validateAll(entries, ctx) {
      if (!files) return;
      // Each descriptor's rules, over the entries naming its file and export (in config order).
      const groups = new Map<ChannelModule, { index: number; entry: Record<string, unknown>; resolved: Record<string, unknown> & { account: string } }[]>();
      for (const e of entries) {
        const d = files.ofFile(e.resolved);
        if (!d?.validateAll) continue;
        if (!groups.has(d)) groups.set(d, []);
        groups.get(d)!.push({ index: e.index, entry: asObject(e.entry.config), resolved: { ...asObject(e.resolved.config), account: e.resolved.account } });
      }
      for (const [d, group] of groups) d.validateAll!(group, ctx);
    },

    async create(entry, init) {
      const log = (level: 'debug' | 'info' | 'warn' | 'error' | 'fatal', msg: string, data?: unknown) => init.log(level, `channel module ${entry.module}: ${msg}`, data);
      const d = files?.ofFile(entry);
      if (d) {
        const where = `channels[${init.index}] (module ${entry.module})`;
        const built = await Promise.resolve()
          // The host's stateDir is the `module` type's on this account (every module file's): its own is below it, named by its `module` as written.
          .then(() => d.create({ ...asObject(entry.config), account: entry.account }, { ...init, log, stateDir: descriptorStateDir(init.stateDir, entry) }))
          .catch((e: Error) => {
            throw new ConfigError(`${where}: create failed: ${e.message}`);
          });
        const bad = badChannelAdapter(built?.adapter);
        if (bad) throw new ConfigError(`${where}: create did not return a built channel with a ChannelAdapter (bad adapter.${bad})`);
        return built;
      }
      // A plugin that fails to load is a config error (exit 2), like any other bad channel entry.
      const adapter = await loadChannelModule({
        file: entry.module,
        ...(entry.export ? { export: entry.export } : {}),
        index: init.index,
        account: entry.account,
        config: entry.config,
        log,
      }).catch((e: Error) => {
        throw new ConfigError(e.message);
      });
      return { adapter, config: entry.config, ...(adapter.close ? { close: () => adapter.close!() } : {}) };
    },
  };
  moduleTypes.set(m, files);
  setModuleAccountResolver(m, (entry) => resolveModulePlatformAccount(entry, files, matchers));
  return m;
}

/** The bundle's `module` type: a factory, imported when the channel is built (no module files read before the config). */
export const moduleChannelModule: ChannelModule<ModuleChannelEntry, ModuleChannelSettings> = moduleChannelType();

/**
 * Derive a registry with `matchers` attached to its `module` type while preserving any existing
 * `ChannelModuleFiles` (descriptors, `isCredential`, and `loadedExport` values).
 */
export function withModuleAccountMatchers(
  registry: ChannelRegistry,
  matchers: readonly ModuleAccountMatcher[],
): ChannelRegistry {
  if (!matchers.length) return registry;
  const mod = registry.get('module');
  if (!mod || !isModuleChannelType(mod)) return registry;
  const existingFiles = moduleTypes.get(mod);
  return registry.with({ replace: moduleChannelType(existingFiles, matchers) });
}
