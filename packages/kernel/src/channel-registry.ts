import type { AdminContribution, ChannelModule } from '@agents-io/protocol';
import { AdminClaims, badAdmin } from './admin-contributions.js';

/**
 * Channel ids the daemon itself gives out: local ends (`local`) and agent addresses
 * (`agent:<agent>:<sessionKey>` routes, the `agent` identity namespace the daemon stamps, ID-7),
 * and the names the daemon writes senders and addresses under (`role:<label>`, `host`/`host:<id>`,
 * `session:<key>`, `cli`, `config`, `system:<what>`, `timer:<id>`, `run:<id>`): a channel's route key
 * `<channel>:<account>:<conversation>` names an outside sender (a routed input held for a role, RF-24
 * and SI-12), and must never read as one of the daemon's own. No channel module declares them and no
 * entry may use them.
 */
export const CORE_CHANNEL_IDS: readonly string[] = ['local', 'agent', 'role', 'host', 'session', 'cli', 'config', 'system', 'timer', 'run'];

/**
 * The evidence an entry gives without its own `evidence` grant (channel-stamping E3): `caps`, all
 * its adapter's `caps.evidence`; `ungranted`, only `device_only` (`UNGRANTED_EVIDENCE`).
 */
export type DefaultEvidence = 'caps' | 'ungranted';

export interface ChannelRegistryOptions {
  /**
   * Per registered type, the evidence its entries give without their own grant (default
   * `ungranted`). The composition root's trust in adapters it ships (`bundle.ts`: lark-bot and
   * mail), never a module's own claim: a `ChannelModule` has no say in it.
   */
  defaultEvidence?: Readonly<Record<string, DefaultEvidence>>;
  /**
   * Admin contributions besides the types' own (`ChannelModule.admin`), after them, each checked and
   * claimed as a type's is: the descriptors `type: "module"` entries' files export (`loadConfigModules`).
   * `type` names it in messages.
   */
  admins?: readonly ChannelAdminContribution[];
  /**
   * Per registered type, an entry the config gets when its `channels` names none of that type
   * (`{ type, account }`, every other key at its default), appended after the written entries by
   * `resolveConfig` (CF-4): a type that runs idle on every deployment and is turned on from a chat
   * or the CLI, where no config entry can be written (the agent mailbox, `bundle.ts`: `mailbox:
   * { account: "me" }`). The composition root's choice, never a module's claim. A written entry of
   * the type replaces it; a config resolved without channels (`channels: false`) gets none, and
   * neither does a tenant not trusted like the operator for a type that is not `tenantSafe` (TN-3).
   * The gateway builds an implicit entry through its type's `create` only, never an embedder's
   * `GatewayOptions.channelAdapter` (`isImplicitChannel`).
   */
  implicit?: Readonly<Record<string, { account: string }>>;
}

/** A resolved `channels[]` entry, as far as the registry reads it. */
type Entry = { type: string } & Record<string, unknown>;

const moduleAccountResolvers = new WeakMap<ChannelModule, (entry: Entry) => { type: string; account: string } | undefined>();

/** Metadata stamped onto wrapped deployment-installed channel modules (`tenants.channelModules`). */
export interface TenantChannelModuleMeta {
  readonly allowUnclaimed: boolean;
}

const tenantChannelMeta = new WeakMap<ChannelModule, TenantChannelModuleMeta>();

/** Tag a wrapped `ChannelModule` as deployment-installed (`tenants.channelModules`). */
export function markTenantChannelModule(m: ChannelModule, meta: TenantChannelModuleMeta): void {
  tenantChannelMeta.set(m, meta);
}

/** Whether `m` is a deployment-installed module channel (`tenants.channelModules`) and its host flags. */
export function tenantChannelModuleMeta(m: ChannelModule | undefined): TenantChannelModuleMeta | undefined {
  return m ? tenantChannelMeta.get(m) : undefined;
}

/**
 * Register a canonical `(type, account)` resolver for a channel type (used by `moduleChannelType` so
 * default-tenant `type: "module"` entries resolve to their underlying descriptor/module's canonical
 * `type` rather than `'module'`).
 */
export function setModuleAccountResolver(m: ChannelModule, fn: (entry: Entry) => { type: string; account: string } | undefined): void {
  moduleAccountResolvers.set(m, fn);
}

/**
 * A channel type's name: ASCII letters, digits, `-` and `_`, starting with a letter or digit. The
 * type names its entries' owners (`<type>:<owner>`) and state directories (`<type>.<account>`):
 * with a `:` one type could say another's owner (`a:b` + `c` is `a` + `b:c`), with a `.` or `/`
 * share or leave a directory. Two names that differ only in letter case (`Chat`, `chat`) are one
 * directory on a case-insensitive file system (macOS's default), so a registry has at most one of them.
 */
const TYPE_NAME = /^[A-Za-z0-9][A-Za-z0-9_-]*$/;

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * The first member of a channel module that is not what `ChannelModule` says, described; none when
 * all are. A module may be untyped code: one without `create` would pass the config and fail the
 * gateway's start with a TypeError.
 */
export function badChannelModule(m: Partial<Record<string, unknown>>): string | undefined {
  if (!isObject(m.entry)) return 'entry (an object of schemas)';
  const required = (['resolve', 'create'] as const).find((k) => typeof m[k] !== 'function');
  if (required) return `${required} (a function)`;
  const optional = (['isCredential', 'credentialHint', 'implicitEnv', 'validateAll', 'owner', 'idOf'] as const).find((k) => m[k] !== undefined && typeof m[k] !== 'function');
  if (optional) return `${optional} (a function when present)`;
  if (m.ids !== undefined && !(Array.isArray(m.ids) && m.ids.every((id) => typeof id === 'string' && id.length > 0))) return 'ids (an array of non-empty strings when present)';
  return m.admin === undefined ? undefined : badAdmin(m.admin);
}

/** One registered type's admin contribution (`ChannelModule.admin`). */
export interface ChannelAdminContribution {
  type: string;
  admin: AdminContribution;
}

/**
 * The channel types a deployment's config may name (`channels[].type`), each a `ChannelModule`, in
 * registration order (the order of the config file schema's union). Registration checks each
 * module's type name (`TYPE_NAME`) and members (`badChannelModule`), so a type that passes the
 * config has a `create` to build with. `bundle.ts` builds the built-in one (lark-bot, mail,
 * bridge, module); an embedder may build its own and hand it to `loadConfig` / `resolveConfig`
 * (`channelRegistry`) and to `Gateway.start`, which builds every configured channel through it.
 */
export class ChannelRegistry {
  private readonly byType = new Map<string, ChannelModule>();
  private readonly evidence = new Map<string, DefaultEvidence>();
  /**
   * Reserved channel ids: the ones the registered types declare (`ChannelModule.ids`, in
   * registration order), then the daemon's (`CORE_CHANNEL_IDS`). No entry of another type may use one.
   */
  readonly reservedIds: readonly string[];

  /** The registered types' admin contributions (`ChannelModule.admin`), in registration order. */
  readonly adminContributions: readonly ChannelAdminContribution[];
  private readonly admins: ChannelAdminContribution[] = [];
  private readonly options: ChannelRegistryOptions;

  constructor(modules: readonly ChannelModule[], o: ChannelRegistryOptions = {}) {
    this.options = o;
    const ids = new Map<string, string>();
    // What the contributions claim: a route, a console key or a schema name is one type's.
    const claims = new AdminClaims();
    for (const m of modules) {
      if (typeof m.type !== 'string' || !m.type) throw new Error('a channel module needs a non-empty type');
      if (!TYPE_NAME.test(m.type)) throw new Error(`channel type ${JSON.stringify(m.type)}: a type name is ASCII letters, digits, "-" and "_", starting with a letter or digit (it names owners "<type>:<owner>" and state directories "<type>.<account>")`);
      if (this.byType.has(m.type)) throw new Error(`channel type ${JSON.stringify(m.type)} is registered twice`);
      const same = [...this.byType.keys()].find((t) => t.toLowerCase() === m.type.toLowerCase());
      if (same !== undefined) throw new Error(`channel type ${JSON.stringify(m.type)}: differs from the registered type ${JSON.stringify(same)} only in letter case (their state directories "<type>.<account>" are one on a case-insensitive file system)`);
      const bad = badChannelModule(m as unknown as Partial<Record<string, unknown>>);
      if (bad) throw new Error(`channel type ${JSON.stringify(m.type)}: bad ${bad}`);
      for (const id of m.ids ?? []) {
        if (CORE_CHANNEL_IDS.includes(id)) throw new Error(`channel type ${JSON.stringify(m.type)}: channel id ${JSON.stringify(id)} is the daemon's own`);
        const other = ids.get(id);
        if (other !== undefined) throw new Error(`channel types ${JSON.stringify(other)} and ${JSON.stringify(m.type)} both declare channel id ${JSON.stringify(id)}`);
        ids.set(id, m.type);
      }
      if (m.admin) this.claimAdmin(m.type, m.admin, claims);
      this.byType.set(m.type, m);
    }
    for (const { type, admin } of o.admins ?? []) {
      const bad = badAdmin(admin);
      if (bad) throw new Error(`${type}: bad ${bad}`);
      this.claimAdmin(type, admin, claims);
    }
    for (const [type, ev] of Object.entries(o.defaultEvidence ?? {})) {
      if (!this.byType.has(type)) throw new Error(`defaultEvidence: channel type ${JSON.stringify(type)} is not registered`);
      if (ev !== 'caps' && ev !== 'ungranted') throw new Error(`defaultEvidence: channel type ${JSON.stringify(type)}: ${JSON.stringify(ev)} is neither "caps" nor "ungranted"`);
      this.evidence.set(type, ev);
    }
    for (const [type, e] of Object.entries(o.implicit ?? {})) {
      if (!this.byType.has(type)) throw new Error(`implicit: channel type ${JSON.stringify(type)} is not registered`);
      if (!isObject(e) || typeof e.account !== 'string' || !e.account) throw new Error(`implicit: channel type ${JSON.stringify(type)}: needs a non-empty account`);
    }
    this.reservedIds = Object.freeze([...ids.keys(), ...CORE_CHANNEL_IDS]);
    this.adminContributions = Object.freeze(this.admins);
  }

  /**
   * Record `type`'s admin contribution after checking it against the core's endpoints and the
   * contributions registered before it (`AdminClaims`): a route (method and path, parameters
   * unnamed), a console key or a schema name belongs to one type. The console's own keys are
   * config.ts's to check; a harness kind's contributions are checked against these where both
   * registries meet (`adminContributions`).
   */
  private claimAdmin(type: string, admin: AdminContribution, claims: AdminClaims): void {
    claims.claim({ owner: 'channel type', name: type }, admin);
    this.admins.push({ type, admin });
  }

  get(type: string): ChannelModule | undefined {
    return this.byType.get(type);
  }

  /**
   * A registry of the same types and options, `replace` in the place of the type of its name
   * (registered here), `add` appended after them, `defaultEvidence` merged (a single value applies
   * to the added modules, or to `replace` when `add` is absent), and `admins` after the
   * contributions this one has; checked as a new one is.
   */
  with(o: {
    replace?: ChannelModule;
    add?: readonly ChannelModule[];
    defaultEvidence?: DefaultEvidence | Readonly<Record<string, DefaultEvidence>>;
    admins?: readonly ChannelAdminContribution[];
  }): ChannelRegistry {
    const r = o.replace;
    if (r && !this.byType.has(r.type)) throw new Error(`channel type ${JSON.stringify(r.type)} is not registered`);
    const modules = [...this.modules.map((m) => (r && m.type === r.type ? r : m)), ...(o.add ?? [])];
    let defaultEvidence = this.options.defaultEvidence ? { ...this.options.defaultEvidence } : undefined;
    if (typeof o.defaultEvidence === 'string') {
      defaultEvidence ??= {};
      for (const m of o.add ?? []) defaultEvidence[m.type] = o.defaultEvidence;
      if (!o.add?.length && r) defaultEvidence[r.type] = o.defaultEvidence;
    } else if (o.defaultEvidence) {
      defaultEvidence = { ...(defaultEvidence ?? {}), ...o.defaultEvidence };
    }
    return new ChannelRegistry(modules, {
      ...this.options,
      ...(defaultEvidence !== undefined ? { defaultEvidence } : {}),
      admins: [...(this.options.admins ?? []), ...(o.admins ?? [])],
    });
  }

  /** In registration order. */
  get modules(): ChannelModule[] {
    return [...this.byType.values()];
  }

  get types(): string[] {
    return [...this.byType.keys()];
  }

  /** The implicit entries (`ChannelRegistryOptions.implicit`), in registration order of their types. */
  implicitEntries(): { type: string; account: string }[] {
    const im = this.options.implicit ?? {};
    return this.types.filter((t) => Object.hasOwn(im, t)).map((type) => ({ type, account: im[type]!.account }));
  }

  /** What an entry of `type` gives without its own `evidence` grant (`ChannelRegistryOptions.defaultEvidence`). */
  defaultEvidence(type: string): DefaultEvidence {
    return this.evidence.get(type) ?? 'ungranted';
  }

  /**
   * Who an entry's channel id belongs to (channel-stamping F4): `<type>:<ChannelModule.owner>`, or
   * the type when its module does not say (`bridge:["node",["peer.js"]]`, `lark-bot`). A type name
   * has no `:` (`TYPE_NAME`), so the prefix ends at the first one: no type can say another's owner.
   */
  owner(entry: Entry): string {
    const m = this.byType.get(entry.type);
    return m?.owner ? `${entry.type}:${m.owner(entry)}` : entry.type;
  }

  /** The entry's channel id before its adapter is built: `ChannelModule.idOf`, else the type's one declared id, else unknown. */
  idOf(entry: Entry): string | undefined {
    const m = this.byType.get(entry.type);
    if (!m) return undefined;
    if (m.idOf) return m.idOf(entry);
    return m.ids?.length === 1 ? m.ids[0] : undefined;
  }

  /**
   * The canonical `(type, account)` a resolved `channels[]` entry connects as, when it names one
   * (TN-6). For `type: "module"` entries, resolves to the underlying descriptor/module's canonical
   * `type` (never `'module'`). Undefined when unclaimed.
   */
  platformAccount(entry: Entry): { type: string; account: string } | undefined {
    const m = this.byType.get(entry.type);
    if (!m) return undefined;
    const pair = moduleAccountResolvers.get(m);
    if (pair) return pair(entry);
    const account = m.platformAccount?.(entry);
    return typeof account === 'string' && account.length > 0 ? { type: entry.type, account } : undefined;
  }

  /** Whether an adapter of an entry of `type` may use the channel id `id`: not reserved, or one its type declares. */
  mayUse(type: string, id: string): boolean {
    return !this.reservedIds.includes(id) || (this.byType.get(type)?.ids ?? []).includes(id);
  }
}
