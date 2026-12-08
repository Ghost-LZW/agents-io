import { chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, readdirSync, renameSync, rmSync, unlinkSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  ConfigError,
  HttpMux,
  TENANT_NAME,
  canonical,
  checkHarnessModule,
  isImplicitChannel,
  isLoopbackHost,
  loadTenantChannelModules,
  readConfigFile,
  tenantsSettings,
  withModuleAccountMatchers,
  type ChannelRegistry,
  type ConsoleConfig,
  type GatewayOptions,
  type GatewayStopOptions,
  type LoadedTenantChannelModules,
  type LogFn,
  type ModuleAccountMatcher,
  type ModuleLaunch,
  type Outcome,
  type Registries,
  type TenantContext,
  type TenantFrames,
  type TenantsSettings,
} from '@agents-io/kernel';
import { EXEC_LIMITS, type DaemonServingChannel, type HostRequestFrame, type KernelHttp, type ReplayProgress, type TenantApplyResult, type TenantListResult, type TenantRemoveResult, type TenantView } from '@agents-io/protocol';
import { DEFAULT_REMOTE_TARGET, builtinChannels } from './bundle.js';
import { Gateway, loadConfig, loadConfigModules, type Config } from './defaults.js';

/*
 * Tenants (docs/design/tenants, increment T1): one agents-io host serving several people. Each
 * tenant is a complete agents-io home in `<tenants.dir>/<name>/` run as a kernel (`Gateway`) of its
 * own inside the one daemon process; the default tenant is the host's own home, exactly as without
 * tenants (TN-5). The supervisor here starts, stops and lists the tenants' kernels, answers the
 * `tenant.*` host frames on the default tenant's socket, and keeps the account registry (TN-6).
 * The kernel knows almost nothing of tenants: isolation is separate objects (TN-1), and what a
 * tenant's config may say is TN-3 (`ResolveContext.tenant`, `tenantRefusals`).
 */

/** A tenant directory's config file. */
export const TENANT_CONFIG = 'aio.config.json';
/** The operator's notes on a tenant (`title`, `stopped`): read by the supervisor and `aio tenant`, never by the tenant's kernel. */
export const TENANT_META = 'tenant.json';
/** The account registry, in the tenants directory (TN-6). */
export const ACCOUNTS_FILE = 'accounts.json';
/** Where `aio tenant remove` moves a tenant's directory (not a tenant name, so never listed). */
export const REMOVED_DIR = '.removed';
/** The longest socket path (`sun_path` is 104 bytes on macOS, 108 on Linux, with its NUL). */
const MAX_SOCKET_PATH = 103;

/** What `tenant.json` holds. */
export interface TenantMeta {
  title?: string;
  /** `aio tenant stop`: not started until `aio tenant start` (also across daemon restarts). */
  stopped?: boolean;
}

/** A tenant's name is valid and not the default tenant's. */
export function checkTenantName(name: string): void {
  if (name === 'default') throw new ConfigError('tenant name "default" is the host\'s own (no --tenant)');
  if (!TENANT_NAME.test(name)) throw new ConfigError(`not a tenant name: lower-case letters, digits and '-', starting with a letter or digit, at most 32`);
}

export const tenantDir = (s: TenantsSettings, name: string) => join(s.dir, name);
export const tenantConfigPath = (s: TenantsSettings, name: string) => join(tenantDir(s, name), TENANT_CONFIG);

/** The tenants in `s.dir`, in name order: every directory with a tenant's name and a config file. */
export function tenantNames(s: TenantsSettings): string[] {
  let entries: string[];
  try {
    entries = readdirSync(s.dir);
  } catch {
    return [];
  }
  return entries.filter((n) => TENANT_NAME.test(n) && n !== 'default' && existsSync(join(s.dir, n, TENANT_CONFIG))).sort();
}

export function readMeta(dir: string): TenantMeta {
  try {
    const v = JSON.parse(readFileSync(join(dir, TENANT_META), 'utf8')) as unknown;
    if (!v || typeof v !== 'object' || Array.isArray(v)) return {};
    const m = v as Record<string, unknown>;
    return { ...(typeof m.title === 'string' ? { title: m.title } : {}), ...(m.stopped === true ? { stopped: true } : {}) };
  } catch {
    return {};
  }
}

export function writeMeta(dir: string, meta: TenantMeta): void {
  writeFileAtomic(join(dir, TENANT_META), JSON.stringify(meta, null, 2) + '\n');
}

/** Write via a temp file in the same directory, fsync, rename; the file ends up `mode` (0600 by default). */
export function writeFileAtomic(path: string, text: string, mode = 0o600): void {
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  const fd = openSync(tmp, 'wx', 0o600);
  try {
    writeSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    chmodSync(tmp, mode);
    renameSync(tmp, path);
  } catch (e) {
    try {
      unlinkSync(tmp);
    } catch {
      // already gone
    }
    throw e;
  }
}

/** What `aio tenant add` writes. */
export interface NewTenant {
  title?: string;
  /** `policy.owners` (`<channel>:<id>`). */
  owners?: string[];
  /** The machine its first harness runs on (`harnesses.main`, kind `remote`; default `laptop`). */
  machine?: string;
}

/** The config `aio tenant add` writes: its data in its directory, a harness on its own machine (`remote`), its owners. */
export function newTenantConfig(o: NewTenant): Record<string, unknown> {
  return {
    dataDir: '.',
    harnesses: { main: { use: 'remote', machine: o.machine ?? 'laptop', target: DEFAULT_REMOTE_TARGET } },
    ...(o.owners?.length ? { policy: { owners: [...o.owners] } } : {}),
  };
}

/**
 * Make a tenant's directory (0700): its config (`newTenantConfig`, 0600), an empty `.env.live`
 * (0600: the only env its `"env:NAME"` reads, TN-3) and `tenant.json` with its title. The config is
 * resolved first, as the tenant's kernel will read it; nothing is written when it does not resolve.
 */
export function createTenant(s: TenantsSettings, name: string, o: NewTenant = {}): string {
  checkTenantName(name);
  const dir = tenantDir(s, name);
  if (existsSync(dir)) throw new ConfigError(`tenant ${name} exists (${dir})`);
  const socket = join(dir, 'run', 'aio.sock');
  if (Buffer.byteLength(socket) > MAX_SOCKET_PATH) throw new ConfigError(`tenant ${name}: its socket path would be ${Buffer.byteLength(socket)} bytes, over ${MAX_SOCKET_PATH}; use a shorter name or a shorter tenants.dir`);
  const raw = newTenantConfig(o);
  mkdirSync(s.dir, { recursive: true, mode: 0o700 });
  mkdirSync(dir, { mode: 0o700 });
  try {
    writeFileAtomic(join(dir, TENANT_CONFIG), JSON.stringify(raw, null, 2) + '\n');
    // Checked as its kernel will read it (TN-3 and all), before anything else is written.
    loadConfig({ path: join(dir, TENANT_CONFIG), tenant: { name, local: s.local.includes(name) }, channels: false });
    writeFileAtomic(join(dir, '.env.live'), '');
    if (o.title !== undefined) writeMeta(dir, { title: o.title });
  } catch (e) {
    rmSync(dir, { recursive: true, force: true });
    throw e;
  }
  return dir;
}

/** `aio tenant remove`: move the directory to `<dir>/.removed/<name>-<time>/`, or (`purge`) delete it. */
export function removeTenantDir(s: TenantsSettings, name: string, purge: boolean, now = new Date()): TenantRemoveResult {
  checkTenantName(name);
  const dir = tenantDir(s, name);
  if (!existsSync(join(dir, TENANT_CONFIG))) throw new ConfigError(`no tenant ${name} in ${s.dir}`);
  if (purge) {
    rmSync(dir, { recursive: true, force: true });
    return { name, removed: 'purged' };
  }
  const removed = join(s.dir, REMOVED_DIR);
  mkdirSync(removed, { recursive: true, mode: 0o700 });
  const stamp = now.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
  let to = join(removed, `${name}-${stamp}`);
  for (let i = 2; existsSync(to); i++) to = join(removed, `${name}-${stamp}-${i}`);
  renameSync(dir, to);
  return { name, removed: 'moved', to };
}

/** One claim of the account registry: a platform account (`ChannelModule.platformAccount`) of a channel type, and its holder (`""`: the default tenant). */
export interface AccountClaim {
  type: string;
  account: string;
  tenant: string;
}

/** The answer a channel gets when another tenant holds its platform account (TN-6). */
export const ACCOUNT_HELD = 'account held by another tenant';
/** The answer while `accounts.json` does not read: every claim is refused until it is fixed (TN-6). */
export const ACCOUNT_UNKNOWN = `account registry unreadable (${ACCOUNTS_FILE} in the tenants directory)`;

/**
 * TN-6: one platform account (a Lark app, a mailbox) belongs to one tenant, and its first holder
 * keeps it. `accounts.json` (0600) in the tenants directory; the supervisor is its only writer.
 */
export class AccountRegistry {
  constructor(readonly file: string) {}

  /**
   * Every claim, in a stable order; none while the file does not exist. A file that does not read
   * as the registry throws (`ConfigError`): the claims in it are never dropped by a rewrite.
   */
  claims(): AccountClaim[] {
    let text: string;
    try {
      text = readFileSync(this.file, 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw new ConfigError(`account registry ${this.file} unreadable: ${(e as Error).message}`);
    }
    let v: unknown;
    try {
      v = JSON.parse(text);
    } catch (e) {
      throw new ConfigError(`account registry ${this.file} unreadable: ${(e as Error).message}`);
    }
    const accounts = v && typeof v === 'object' && !Array.isArray(v) ? (v as { accounts?: unknown }).accounts : undefined;
    const ok = (x: unknown): x is AccountClaim => !!x && typeof x === 'object' && typeof (x as AccountClaim).type === 'string' && typeof (x as AccountClaim).account === 'string' && typeof (x as AccountClaim).tenant === 'string';
    if (!Array.isArray(accounts) || !accounts.every(ok)) throw new ConfigError(`account registry ${this.file} unreadable: not {"accounts": [{type, account, tenant}…]}`);
    return accounts;
  }

  /**
   * `tenant` runs these channels' accounts now (in config order; undefined: a channel that claims
   * none): per channel, undefined (held by `tenant` now) or `ACCOUNT_HELD`. The tenant's claims
   * not in the list are released (it removed those channels).
   */
  claim(tenant: string, accounts: ReadonlyArray<{ type: string; account: string } | undefined>): (string | undefined)[] {
    let all: AccountClaim[];
    try {
      all = this.claims();
    } catch {
      // Unreadable: nobody's claims are known, so no channel that claims an account starts, and nothing is rewritten.
      return accounts.map((a) => (a ? ACCOUNT_UNKNOWN : undefined));
    }
    const key = (c: { type: string; account: string }) => `${c.type}\0${c.account}`;
    const others = new Map(all.filter((c) => c.tenant !== tenant).map((c) => [key(c), c]));
    const mine = new Map<string, AccountClaim>();
    const answers = accounts.map((a) => {
      if (!a) return undefined;
      if (others.has(key(a))) return ACCOUNT_HELD;
      mine.set(key(a), { type: a.type, account: a.account, tenant });
      return undefined;
    });
    this.write([...others.values(), ...mine.values()], all);
    return answers;
  }

  /** `tenant` is removed: its claims go. */
  release(tenant: string): void {
    const all = this.claims();
    this.write(
      all.filter((c) => c.tenant !== tenant),
      all,
    );
  }

  private write(next: AccountClaim[], before: AccountClaim[]): void {
    const sorted = [...next].sort((a, b) => (a.type === b.type ? (a.account < b.account ? -1 : 1) : a.type < b.type ? -1 : 1));
    if (canonical(sorted) === canonical([...before].sort((a, b) => (a.type === b.type ? (a.account < b.account ? -1 : 1) : a.type < b.type ? -1 : 1))) && existsSync(this.file)) return;
    writeFileAtomic(this.file, JSON.stringify({ v: 1, accounts: sorted }, null, 2) + '\n');
  }
}

/** A tenant's config resolved for its kernel (`Tenants.prepare`). */
interface Prepared {
  config: Config;
  registries: Partial<Awaited<ReturnType<typeof loadConfigModules>>>;
  shape: string;
}

/** A tenant's kernel as the supervisor holds it. */
interface Kernel {
  name: string;
  state: 'running' | 'stopped' | 'failed';
  reason?: string;
  gw?: Gateway;
  /** Its config as written, without `channels`, when it started: another one restarts it (`tenant.apply`). */
  shape?: string;
}

export interface TenantsOptions {
  /** The host's own config file (the default tenant's): the `tenants` section is read from it again on each `tenant.*` frame. */
  configPath: string;
  /** The default tenant's registries (`loadConfigModules`): a tenant in `tenants.local` gets its own the same way. */
  registries?: Partial<Registries>;
  /** Log lines of the supervisor (`[aio] …`) and its kernels (`[aio <name>] …`): stderr by default. */
  print?: (line: string) => void;
  testHooks?: boolean;
  /** Start one kernel (default `Gateway.start`; tests). */
  start?: (o: GatewayOptions) => Promise<Gateway>;
  /** Do not create directories or touch `accounts.json` on disk (used by `aio host check` and `prewarm`). */
  readOnly?: boolean;
}

/** Result of `Tenants.prepareAll()` during prewarm / pre-flight check. */
export interface TenantsPrepareResult {
  tenants: string[];
  failed: Array<{ name: string; error: string }>;
}

/** Result of `Tenants.healthProbe()` during probation / steady monitoring. */
export interface TenantsHealthProbe {
  tenantsFailed: number;
  tenants: Array<{ name: string; state: string; ok: boolean; error?: string }>;
  channels: DaemonServingChannel[];
  muxesOk: boolean;
  muxError?: string;
  warnings?: string[];
  maxEventLoopDelayMs?: number;
  replay?: ReplayProgress;
}

/**
 * The tenants of one host (docs/design/tenants §2.2, §4.7): the default tenant's gateway is the
 * daemon's as before; each tenant directory gets a kernel of its own, started in name order after
 * it. One that fails to resolve or start is `failed: <reason>` and the others run (TN-4).
 */
export class Tenants implements TenantFrames {
  private settings: TenantsSettings | undefined;
  private registry: AccountRegistry | undefined;
  private readonly kernels = new Map<string, Kernel>();
  private host: Gateway | undefined;
  private executorsMux: HttpMux | undefined;
  private mailboxMux: HttpMux | undefined;
  private consoleMux: HttpMux | undefined;
  private consoleConfig: ConsoleConfig | undefined;
  /** `tenant.*` one at a time. */
  private queue: Promise<unknown> = Promise.resolve();
  private stopping = false;
  /** The last `tenants` section seen: kernels still running after it went from the host config can still be listed, stopped and removed. */
  private known: TenantsSettings | undefined;
  private tenantChannelCache:
    | { key: string; loaded: LoadedTenantChannelModules; nonLocalRegistry: ChannelRegistry }
    | undefined;

  constructor(private readonly o: TenantsOptions) {
    this.refresh();
  }

  private print(line: string): void {
    (this.o.print ?? ((l: string) => console.error(l)))(line);
  }

  /** Read `tenants` from the host's config file again; the account registry exists from the first time it is there. */
  private refresh(): void {
    let next: TenantsSettings | undefined;
    try {
      const { path, raw } = readConfigFile({ path: this.o.configPath });
      next = tenantsSettings(raw, dirname(path));
    } catch {
      next = this.settings;
    }
    const first = next !== undefined && this.registry === undefined;
    this.settings = next;
    if (next) this.known = next;
    if (!next || this.o.readOnly) return;
    if (first || this.registry?.file !== join(next.dir, ACCOUNTS_FILE)) {
      mkdirSync(next.dir, { recursive: true, mode: 0o700 });
      this.registry = new AccountRegistry(join(next.dir, ACCOUNTS_FILE));
      // Turned on while the host ran: its own channels' accounts are claimed before any tenant's (§7).
      if (this.host) this.registry.claim('', accountsOf(this.host, this.host.config.channels, this.tenantChannelCache?.loaded.defaultMatchers));
    }
  }

  /**
   * Load host `tenants.channelModules` once per config/slot revision for non-local tenants and
   * default-tenant `type: "module"` matchers (never registering them into default's `ChannelRegistry`, Round 2 P0-1).
   */
  private async ensureTenantChannelModules(): Promise<{ loaded: LoadedTenantChannelModules; nonLocalRegistry: ChannelRegistry }> {
    const specs = this.settings?.channelModules ?? [];
    const slotDir = process.env.AIO_SLOT_DIR?.trim() || undefined;
    const baseDir = dirname(this.o.configPath);
    const key = canonical({ baseDir, slotDir, specs });
    const prevKey = this.tenantChannelCache?.key;
    if (prevKey === key) {
      return { loaded: this.tenantChannelCache!.loaded, nonLocalRegistry: this.tenantChannelCache!.nonLocalRegistry };
    }
    const loaded = await loadTenantChannelModules(specs, { baseDir, ...(slotDir ? { slotDir } : {}) });
    let nonLocalRegistry: ChannelRegistry = builtinChannels;
    if (loaded.modules.length) {
      try {
        nonLocalRegistry = builtinChannels.with({ add: loaded.modules, defaultEvidence: loaded.defaultEvidence });
      } catch (e) {
        throw new ConfigError(`tenants.channelModules: ${(e as Error).message}`);
      }
    }
    this.tenantChannelCache = { key, loaded, nonLocalRegistry };
    if (this.host && this.registry && (loaded.defaultMatchers.length > 0 || prevKey !== undefined)) {
      this.registry.claim('', accountsOf(this.host, this.host.config.channels, loaded.defaultMatchers));
    }
    return { loaded, nonLocalRegistry };
  }

  /** The host serves tenants (its config has a `tenants` section). */
  enabled(): boolean {
    return this.settings !== undefined;
  }

  /**
   * Bind shared `HttpMux` listeners configured on the host (`executors`, explicit `mailbox`, and `tenants.console`).
   * No-op when `tenants` is absent (TN-5); binds zero ports in `new Tenants()` / `prepareAll()`.
   */
  async startListeners(hostConfig?: Config): Promise<void> {
    this.refresh();
    if (!this.settings || this.stopping || this.executorsMux || this.mailboxMux || this.consoleMux) return;
    const cfg = hostConfig ?? loadConfig({ path: this.o.configPath, ...this.o.registries });
    const isKnownTenant = (name: string) => this.isStoppedOrUnstarted(name);
    try {
      const execMod = cfg.modules?.find((m) => m.id === 'executors' && m.enabled);
      if (execMod) {
        const s = execMod.config as { listen?: { host?: string; port?: number; tls?: { cert: string; key: string } }; publicUrl?: string } | undefined;
        this.executorsMux = new HttpMux({
          surface: 'executors',
          host: s?.listen?.host ?? '0.0.0.0',
          port: s?.listen?.port ?? 7443,
          ...(s?.listen?.tls ? { tls: s.listen.tls } : {}),
          ...(s?.publicUrl ? { publicUrl: s.publicUrl } : {}),
          log: (level, msg) => this.print(`[aio] ${level}: executors mux: ${msg}`),
          headersTimeout: EXEC_LIMITS.handshakeMs,
          isKnownTenant,
        });
        const addr = await this.executorsMux.start();
        this.print(`[aio] shared executors mux listening on ${addr.address}:${addr.port}${s?.listen?.tls ? ' (TLS)' : ''}`);
      }
      const mb = cfg.channels.find((ch) => ch.type === 'mailbox' && !isImplicitChannel(ch));
      if (mb && mb.enabled !== false && mb.listen !== false) {
        const listen = mb.listen as { host?: string; port?: number } | undefined;
        const publicUrl = typeof mb.publicUrl === 'string' ? mb.publicUrl : undefined;
        this.mailboxMux = new HttpMux({
          surface: 'mailbox',
          host: listen?.host ?? '0.0.0.0',
          port: listen?.port ?? 7445,
          ...(publicUrl ? { publicUrl } : {}),
          isKnownTenant,
        });
        const addr = await this.mailboxMux.start();
        this.print(`[aio] shared mailbox mux listening on ${addr.address}:${addr.port}`);
      }
      const tc = cfg.tenants?.console;
      if (tc && tc.enabled !== false) {
        if (!isLoopbackHost(tc.host)) {
          this.print(`[aio] warn: tenants.console listening on ${tc.host}, which is not loopback (tenants.console.allowRemote): anyone who can reach it and has a tenant token controls that tenant`);
        }
        this.consoleConfig = tc;
        this.consoleMux = new HttpMux({
          surface: 'console',
          host: tc.host,
          port: tc.port,
          ...(tc.uiUrl ? { publicUrl: tc.uiUrl } : {}),
          isKnownTenant,
        });
        const addr = await this.consoleMux.start();
        this.print(`[aio] shared console mux listening on ${addr.address}:${addr.port}`);
      }
      for (const name of tenantNames(this.settings)) this.syncMuxTenant(name, true);
    } catch (e) {
      await this.closeListeners().catch(() => undefined);
      throw e;
    }
  }

  /** Close all shared `HttpMux` listeners (call only after all gateways have stopped). */
  async closeListeners(): Promise<void> {
    const muxes = [this.executorsMux, this.mailboxMux, this.consoleMux].filter((m): m is HttpMux => m !== undefined);
    this.executorsMux = undefined;
    this.mailboxMux = undefined;
    this.consoleMux = undefined;
    this.consoleConfig = undefined;
    await Promise.all(muxes.map((m) => m.close().catch(() => undefined)));
  }

  /** Bound local URLs of started shared `HttpMux` listeners (for two-slot `serving.listeners`). */
  muxListeners(): string[] {
    const out: string[] = [];
    for (const mux of [this.executorsMux, this.mailboxMux, this.consoleMux]) {
      if (mux?.isListening()) {
        out.push(mux.localUrl(''));
      }
    }
    return out;
  }

  /** Channel health snapshots across all running tenants, namespaced with `tenant: <name>` for keeper `channelKey`. */
  async servingChannels(): Promise<DaemonServingChannel[]> {
    const running = [...this.kernels.values()]
      .filter((k): k is Kernel & { gw: Gateway } => k.state === 'running' && k.gw !== undefined)
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    const out: DaemonServingChannel[] = [];
    for (const k of running) {
      try {
        const probe = await k.gw.healthProbe();
        for (const ch of probe.channels) {
          out.push({
            id: ch.id,
            account: ch.account,
            tenant: k.name,
            state: ch.state,
            connected: ch.connected,
            ...(ch.error !== undefined ? { error: ch.error } : {}),
          });
        }
      } catch {
        // Unhealthy or stopping tenant is surfaced by `healthProbe()`.
      }
    }
    return out;
  }

  /** Non-fatal TN-6 `accountRefused` warnings across host and running tenants for operator visibility. */
  refusedAccountWarnings(): string[] {
    const out: string[] = [];
    if (this.host) {
      for (const [ch, why] of this.host.refusedAccounts()) {
        out.push(`host channel ${ch} refused (${why})`);
      }
    }
    const running = [...this.kernels.values()]
      .filter((k): k is Kernel & { gw: Gateway } => k.state === 'running' && k.gw !== undefined)
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const k of running) {
      for (const [ch, why] of k.gw.refusedAccounts()) {
        out.push(`tenant "${k.name}" channel ${ch} refused (${why})`);
      }
    }
    return out;
  }

  /** Shared-host `KernelHttp` view for a tenant (`undefined` when `tenants` is off, TN-5). */
  httpFor(tenantName: string, local?: boolean): KernelHttp | undefined {
    if (!this.enabled()) return undefined;
    const isLocal = tenantName === '' || local === true;
    return {
      nonLocal: !isLocal,
      mount: (surface, subPath, handler) => {
        const mux =
          surface === 'executors'
            ? this.executorsMux
            : surface === 'mailbox'
              ? this.mailboxMux
              : surface === 'console' && tenantName !== ''
                ? this.consoleMux
                : undefined;
        if (!mux || !mux.isListening()) return undefined;
        return mux.mount(tenantName, subPath, handler);
      },
    };
  }

  private isStoppedOrUnstarted(name: string): boolean {
    const k = this.kernels.get(name);
    if (k) return k.state !== 'running';
    return this.settings !== undefined && existsSync(tenantConfigPath(this.settings, name));
  }

  private syncMuxTenant(name: string, stopped: boolean): void {
    this.executorsMux?.setTenantStopped(name, stopped);
    this.mailboxMux?.setTenantStopped(name, stopped);
    this.consoleMux?.setTenantStopped(name, stopped);
  }

  /** `GatewayOptions.claimAccounts` of one tenant's kernel (`""`: the default tenant's); claims nothing while the host has no tenants (TN-5). */
  claimFor(tenant: string): NonNullable<GatewayOptions['claimAccounts']> {
    return (accounts) => (this.registry ? this.registry.claim(tenant, accounts) : accounts.map(() => undefined));
  }

  /** `tenant.*` work and the start at boot, one at a time (none sees a kernel half started). */
  private enqueue<T>(run: () => Promise<T>): Promise<T> {
    const p = this.queue.then(run);
    this.queue = p.catch(() => undefined);
    return p;
  }

  /**
   * Load and validate all enabled tenant configs without opening SQLite, channels, or listeners
   * (used by two-slot `prewarm` and read-only `aio host check`).
   */
  async prepareAll(): Promise<TenantsPrepareResult> {
    this.refresh();
    const s = this.settings;
    if (!s) return { tenants: [], failed: [] };
    await this.ensureTenantChannelModules();
    const names = tenantNames(s);
    const enabled: string[] = [];
    for (const name of names) {
      if (!readMeta(tenantDir(s, name)).stopped) enabled.push(name);
    }
    const failed: Array<{ name: string; error: string }> = [];
    await runBounded(enabled, 4, async (name) => {
      try {
        await this.prepare(name);
      } catch (e) {
        failed.push({ name, error: (e as Error).message });
      }
    });
    failed.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    return { tenants: enabled, failed };
  }

  /**
   * Load and validate all enabled tenant configs and return their resolved `Config` + registries
   * without opening SQLite, channels, or listeners (used by live-state `aio host preflight`).
   */
  async prepareEnabledConfigs(): Promise<{
    prepared: Array<{ name: string; config: Config; registries: Partial<Awaited<ReturnType<typeof loadConfigModules>>> }>;
    failed: Array<{ name: string; error: string }>;
  }> {
    this.refresh();
    const s = this.settings;
    if (!s) return { prepared: [], failed: [] };
    await this.ensureTenantChannelModules();
    const names = tenantNames(s);
    const enabled: string[] = [];
    for (const name of names) {
      if (!readMeta(tenantDir(s, name)).stopped) enabled.push(name);
    }
    const prepared: Array<{ name: string; config: Config; registries: Partial<Awaited<ReturnType<typeof loadConfigModules>>> }> = [];
    const failed: Array<{ name: string; error: string }> = [];
    await runBounded(enabled, 4, async (name) => {
      try {
        const p = await this.prepare(name);
        prepared.push({ name, config: p.config, registries: p.registries });
      } catch (e) {
        failed.push({ name, error: (e as Error).message });
      }
    });
    prepared.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    failed.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    return { prepared, failed };
  }

  /**
   * The default tenant's gateway is running: start every tenant not stopped, with bounded
   * parallelism (concurrency 4) and deterministic name-order account claiming. Its socket already
   * answers, so this runs in the `tenant.*` queue: an `aio tenant start` sent now waits for it
   * and finds the kernel running, never starts a second one.
   */
  attach(host: Gateway): Promise<void> {
    this.host = host;
    return this.enqueue(() => this.attachNow());
  }

  private async attachNow(): Promise<void> {
    const s = this.settings;
    if (!s) return;
    await this.ensureTenantChannelModules();
    const names = tenantNames(s);
    const toStart: string[] = [];
    for (const name of names) {
      if (this.stopping) break;
      if (readMeta(tenantDir(s, name)).stopped) {
        this.kernels.set(name, { name, state: 'stopped' });
        this.syncMuxTenant(name, true);
      } else {
        this.syncMuxTenant(name, true);
        toStart.push(name);
      }
    }

    // Prepare configs with bounded parallelism, preserving deterministic name order for account claims.
    const preparedMap = new Map<string, Prepared>();
    const prepErrors = new Map<string, Error>();
    await runBounded(toStart, 4, async (name) => {
      if (this.stopping) return;
      try {
        preparedMap.set(name, await this.prepare(name));
      } catch (e) {
        prepErrors.set(name, e as Error);
      }
    });

    // Claim accounts in sorted name order before starting kernels concurrently so TN-6 order is deterministic.
    const preClaimed = new Set<string>();
    if (this.registry) {
      let existingTenants: Set<string>;
      try {
        existingTenants = new Set(this.registry.claims().map((c) => c.tenant));
      } catch {
        existingTenants = new Set();
      }
      for (const name of toStart) {
        if (this.stopping) break;
        const prep = preparedMap.get(name);
        if (!prep) continue;
        const reg = prep.registries.channelRegistry ?? builtinChannels;
        this.registry.claim(name, accountsOfConfig(reg, prep.config.channels));
        if (!existingTenants.has(name)) preClaimed.add(name);
      }
    }

    await runBounded(toStart, 4, async (name) => {
      if (this.stopping) return;
      const err = prepErrors.get(name);
      if (err) {
        const log: LogFn = (level, msg) => this.print(`[aio ${name}] ${level}: ${msg}`);
        const k: Kernel = { name, state: 'failed', reason: err.message };
        log('error', `not started: ${k.reason}`);
        this.kernels.set(name, k);
        this.syncMuxTenant(name, true);
        return;
      }
      const k = await this.startKernel(name, preparedMap.get(name));
      if (k.state !== 'running' && preClaimed.has(name)) {
        try {
          this.registry?.release(name);
        } catch {
          // ignore if registry is unreadable
        }
      }
      // Stopped (SIGTERM) while it started: it stops too.
      if (this.stopping) await this.stopKernel(name);
    });

    const states = [...this.kernels.values()].map((k) => `${k.name} ${k.state}${k.reason ? ` (${k.reason})` : ''}`);
    this.print(`[aio] tenants: ${states.join(', ') || 'none'} (${s.dir})`);
  }

  private tenantOf(name: string): TenantContext {
    return { name, local: this.settings?.local.includes(name) === true };
  }

  /** A tenant's config resolved as its kernel will run it (throws `ConfigError` when it does not resolve). */
  private async prepare(name: string): Promise<Prepared> {
    const s = this.settings!;
    const tenant = this.tenantOf(name);
    const path = tenantConfigPath(s, name);
    if (!existsSync(path)) throw new ConfigError(`no tenant ${name} (${path} is missing)`);
    const shape = shapeOf(readConfigFile({ path }).raw);
    // TN-3: a tenant not trusted like the operator gets the built-in modules + host-declared tenantSafe channel modules only; one in tenants.local imports its config's like the host does.
    let registries: Partial<Awaited<ReturnType<typeof loadConfigModules>>>;
    if (tenant.local) {
      const loadedMods = await loadConfigModules({ path, tenant });
      const { loaded } = await this.ensureTenantChannelModules();
      registries = {
        ...loadedMods,
        ...(loaded.defaultMatchers.length
          ? { channelRegistry: withModuleAccountMatchers(loadedMods.channelRegistry, loaded.defaultMatchers) }
          : {}),
      };
    } else {
      const { nonLocalRegistry } = await this.ensureTenantChannelModules();
      registries = { channelRegistry: nonLocalRegistry };
    }
    const config: Config = loadConfig({ path, tenant, ...registries });
    if (tenant.local) {
      for (const [hName, inst] of Object.entries(config.harnesses)) {
        if (inst.kind === 'module' && !inst.unavailable) {
          await checkHarnessModule({ name: hName, module: inst.launch as ModuleLaunch });
        }
      }
    }
    // The supervisor mounts tenant consoles onto the host's shared mux (`tenants.console`); channels apply live (`tenant.apply`).
    config.console = { ...config.console, enabled: false, liveChannels: true };
    return { config, registries, shape };
  }

  private async startKernel(name: string, prepared?: Prepared): Promise<Kernel> {
    const log: LogFn = (level, msg) => this.print(`[aio ${name}] ${level}: ${msg}`);
    this.syncMuxTenant(name, true);
    let k: Kernel;
    try {
      const { config, registries, shape } = prepared ?? (await this.prepare(name));
      for (const w of config.warnings ?? []) log('warn', w);
      const start = this.o.start ?? ((o: GatewayOptions) => Gateway.start(o));
      const http = this.httpFor(name, config.tenant?.local);
      const consoleEnabled = this.consoleMux !== undefined && this.consoleMux.isListening() && this.consoleConfig !== undefined;
      const gw = await start({
        config,
        ...registries,
        console: consoleEnabled,
        ...(consoleEnabled ? { tenantConsole: this.consoleConfig } : {}),
        logger: log,
        claimAccounts: this.claimFor(name),
        ...(http ? { http } : {}),
        ...(this.o.testHooks ? { testHooks: true } : {}),
      });
      k = { name, state: 'running', gw, shape };
      this.syncMuxTenant(name, false);
      log('info', `serving on ${config.socketPath}; channels: ${config.channels.map((c) => c.type).join(', ') || 'none'}; owners: ${config.policy.owners.length}`);
    } catch (e) {
      k = { name, state: 'failed', reason: (e as Error).message };
      this.syncMuxTenant(name, true);
      log('error', `not started: ${k.reason}`);
    }
    this.kernels.set(name, k);
    return k;
  }

  private async stopKernel(
    name: string,
    o?: GatewayStopOptions,
  ): Promise<{ clean: boolean; timedOut: string[]; channelsClosedAt?: number }> {
    const k = this.kernels.get(name);
    // Mark stopped before gw.stop() unmounts so draining requests return 503 instead of 404 (TN-2).
    this.syncMuxTenant(name, true);
    let res: { clean: boolean; timedOut: string[]; channelsClosedAt?: number } = { clean: true, timedOut: [] };
    if (k?.gw) {
      try {
        const r = await k.gw.stop(o);
        res = {
          clean: r.clean,
          timedOut: r.timedOut.map((t) => `tenant:${name}:${t}`),
          ...(r.channelsClosedAt !== undefined ? { channelsClosedAt: r.channelsClosedAt } : {}),
        };
      } catch (e) {
        this.print(`[aio ${name}] error: stop: ${(e as Error).message}`);
        res = { clean: false, timedOut: [`tenant:${name}:stop_error`] };
      }
    }
    this.kernels.set(name, { name, state: 'stopped' });
    return res;
  }

  /** Every tenant's kernel (SIGTERM or handover drain; in parallel, each bounded by its own stop, RS-8). */
  async stopAll(o?: GatewayStopOptions): Promise<{ clean: boolean; timedOut: string[]; channelsClosedAt?: number }> {
    this.stopping = true;
    await this.queue.catch(() => undefined);
    const results = await Promise.all([...this.kernels.keys()].map((n) => this.stopKernel(n, o)));
    const timedOut = results.flatMap((r) => r.timedOut);
    const closedTimes = results.map((r) => r.channelsClosedAt).filter((t): t is number => t !== undefined);
    return {
      clean: results.every((r) => r.clean) && timedOut.length === 0,
      timedOut,
      ...(closedTimes.length > 0 ? { channelsClosedAt: Math.max(...closedTimes) } : {}),
    };
  }

  /** Health probe across all non-stopped tenants and started shared `HttpMux` listeners for two-slot probation / steady monitoring (TS-6, TN-8). */
  async healthProbe(): Promise<TenantsHealthProbe> {
    const names = [...this.kernels.keys()].sort();
    const perTenant = await Promise.all(
      names.map(async (name) => {
        const k = this.kernels.get(name)!;
        if (k.state === 'stopped') {
          return {
            tenant: { name, state: 'stopped', ok: true },
            channels: [] as DaemonServingChannel[],
            failed: false,
          };
        }
        if (k.state === 'failed' || !k.gw) {
          return {
            tenant: { name, state: 'failed', ok: false, ...(k.reason ? { error: k.reason } : {}) },
            channels: [] as DaemonServingChannel[],
            failed: true,
          };
        }
        try {
          const probe = await k.gw.healthProbe({ skipDelaySample: true });
          const chs: DaemonServingChannel[] = probe.channels.map((ch) => ({
            id: ch.id,
            account: ch.account,
            tenant: k.name,
            state: ch.state,
            connected: ch.connected,
            ...(ch.error !== undefined ? { error: ch.error } : {}),
          }));
          return {
            tenant: probe.ok
              ? { name, state: 'running', ok: true }
              : { name, state: 'running', ok: false, ...(probe.reason ? { error: probe.reason } : {}) },
            channels: chs,
            failed: !probe.ok,
            maxEventLoopDelayMs: probe.maxEventLoopDelayMs,
            replay: probe.replay,
          };
        } catch (e) {
          return {
            tenant: { name, state: 'running', ok: false, error: (e as Error).message },
            channels: [] as DaemonServingChannel[],
            failed: true,
          };
        }
      }),
    );

    const tenants: Array<{ name: string; state: string; ok: boolean; error?: string }> = [];
    const channels: DaemonServingChannel[] = [];
    let tenantsFailed = 0;
    let maxEventLoopDelayMs: number | undefined;
    let replay: ReplayProgress | undefined;
    for (const r of perTenant) {
      tenants.push(r.tenant);
      if (r.failed) tenantsFailed++;
      channels.push(...r.channels);
      if (r.maxEventLoopDelayMs !== undefined) {
        maxEventLoopDelayMs = Math.max(maxEventLoopDelayMs ?? 0, r.maxEventLoopDelayMs);
      }
      if (r.replay !== undefined) {
        if (!replay) {
          replay = { ...r.replay };
        } else {
          replay.eventsApplied += r.replay.eventsApplied;
          replay.queuedEvents += r.replay.queuedEvents;
          replay.unackedBytes += r.replay.unackedBytes;
        }
      }
    }
    const deadMuxes: string[] = [];
    for (const [label, mux] of [
      ['executors', this.executorsMux],
      ['mailbox', this.mailboxMux],
      ['console', this.consoleMux],
    ] as const) {
      if (mux !== undefined && !mux.isListening()) {
        deadMuxes.push(label);
      }
    }
    const muxesOk = deadMuxes.length === 0;
    const muxError = deadMuxes.length > 0 ? `shared mux stopped listening: ${deadMuxes.join(', ')}` : undefined;
    const warnings = this.refusedAccountWarnings();
    return {
      tenantsFailed,
      tenants,
      channels,
      muxesOk,
      ...(muxError !== undefined ? { muxError } : {}),
      ...(warnings.length > 0 ? { warnings } : {}),
      ...(maxEventLoopDelayMs !== undefined ? { maxEventLoopDelayMs } : {}),
      ...(replay !== undefined ? { replay } : {}),
    };
  }

  /**
   * Back up each running tenant's SQLite DBs (`log.sqlite` + channel DBs) into
   * `join(destDir, 'tenants', tenantName)` (`0700` dirs, `0600` files) (TS-7).
   */
  async backupAll(destDir: string): Promise<string[]> {
    const files: string[] = [];
    const running = [...this.kernels.values()]
      .filter((k): k is Kernel & { gw: Gateway } => k.state === 'running' && k.gw !== undefined)
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    if (running.length === 0) return files;
    const tenantsBackupRoot = join(destDir, 'tenants');
    mkdirSync(tenantsBackupRoot, { recursive: true, mode: 0o700 });
    try {
      chmodSync(tenantsBackupRoot, 0o700);
    } catch {
      // ignore chmod failure on unsupported filesystems
    }
    for (const k of running) {
      const tenantDest = join(tenantsBackupRoot, k.name);
      files.push(...k.gw.backupTo(tenantDest));
    }
    return files;
  }

  /** A tenant's kernel, when it runs (tests, embedding). */
  gateway(name: string): Gateway | undefined {
    return this.kernels.get(name)?.gw;
  }

  /** `tenant.list`: the default tenant, then each tenant directory (and each kernel still running after the `tenants` section went). */
  list(): TenantView[] {
    const out: TenantView[] = [];
    if (this.host) out.push(viewOf('', this.host, { local: true }));
    const s = this.settings ?? this.known;
    if (!s) return out;
    const running = [...this.kernels.values()].filter((k) => k.gw).map((k) => k.name);
    const names = new Set(this.settings ? [...tenantNames(s), ...this.kernels.keys()] : running);
    for (const name of [...names].sort()) {
      const k = this.kernels.get(name);
      const meta = readMeta(tenantDir(s, name));
      const local = s.local.includes(name);
      if (k?.gw) out.push(viewOf(name, k.gw, { local, ...(meta.title !== undefined ? { title: meta.title } : {}) }));
      else out.push({ name, ...(meta.title !== undefined ? { title: meta.title } : {}), state: k?.state ?? 'stopped', ...(k?.reason ? { reason: k.reason } : {}), local, ...fileView(tenantConfigPath(s, name)) });
    }
    return out;
  }

  /**
   * `tenant.apply`: start a tenant (a new one, a stopped or failed one), restart one whose config
   * changed beyond its channels, else apply its channels live (CF-2: only those restart).
   */
  async apply(name: string): Promise<TenantApplyResult> {
    if (this.stopping) throw new ConfigError('the daemon is stopping');
    const s = this.need(name);
    const dir = tenantDir(s, name);
    if (!existsSync(join(dir, TENANT_CONFIG))) throw new ConfigError(`no tenant ${name} in ${s.dir}`);
    const meta = readMeta(dir);
    if (meta.stopped) writeMeta(dir, { ...meta, stopped: undefined });
    const k = this.kernels.get(name);
    if (!k?.gw) return { tenant: this.viewOfKernel(await this.startKernel(name)), action: 'started' };
    // A running tenant: the file is resolved first; one that does not resolve leaves its kernel as it runs.
    let next: Prepared;
    try {
      next = await this.prepare(name);
    } catch (e) {
      throw new ConfigError(`tenant ${name}: not applied, it runs as before: ${(e as Error).message}`);
    }
    // The trust it runs with changed (tenants.local), the non-local channel registry changed, or more than its channels: a restart of this tenant only.
    if (
      next.shape !== k.shape ||
      k.gw.config.tenant?.local !== this.tenantOf(name).local ||
      (!this.tenantOf(name).local && next.registries.channelRegistry !== k.gw.channelRegistry)
    ) {
      await this.stopKernel(name);
      return { tenant: this.viewOfKernel(await this.startKernel(name, next)), action: 'restarted' };
    }
    const r = await k.gw.applyChannels();
    if (!r) throw new ConfigError(`tenant ${name}: its channels were not applied (the daemon log says why); it runs as before`);
    return { tenant: this.viewOfKernel(k), action: r.channels.started.length || r.channels.stopped.length || r.channels.failed?.length ? 'channels' : 'unchanged' };
  }

  /** `tenant.stop`: stop its kernel; it stays stopped (`tenant.json`) until `tenant.apply`. */
  async stop(name: string): Promise<TenantApplyResult> {
    const s = this.need(name, true);
    const dir = tenantDir(s, name);
    if (!existsSync(join(dir, TENANT_CONFIG))) throw new ConfigError(`no tenant ${name} in ${s.dir}`);
    writeMeta(dir, { ...readMeta(dir), stopped: true });
    const was = this.kernels.get(name)?.state;
    await this.stopKernel(name);
    return { tenant: this.viewOfKernel(this.kernels.get(name)!), action: was === 'running' ? 'stopped' : 'unchanged' };
  }

  /** `tenant.remove`: stop it, release its accounts (TN-6), move (or purge) its directory. */
  async remove(name: string, purge: boolean): Promise<TenantRemoveResult> {
    const s = this.need(name, true);
    // Its claims must be releasable before anything goes (an unreadable registry refuses here, TN-6).
    this.registry?.claims();
    await this.stopKernel(name);
    const r = removeTenantDir(s, name, purge);
    this.kernels.delete(name);
    this.syncMuxTenant(name, false);
    this.registry?.release(name);
    return r;
  }

  /** The `tenants` section for acting on `name`; `running`: also when the section went while its kernel runs (stop, remove). */
  private need(name: string, running = false): TenantsSettings {
    checkTenantName(name);
    this.refresh();
    if (this.settings) return this.settings;
    if (running && this.known && this.kernels.get(name)?.gw) return this.known;
    throw new ConfigError(`this host serves no tenants: its config has no \`tenants\` section`);
  }

  private viewOfKernel(k: Kernel): TenantView {
    const s = (this.settings ?? this.known)!;
    const meta = readMeta(tenantDir(s, k.name));
    const local = s.local.includes(k.name);
    const title = meta.title !== undefined ? { title: meta.title } : {};
    if (k.gw) return viewOf(k.name, k.gw, { local, ...title });
    return { name: k.name, ...title, state: k.state, ...(k.reason ? { reason: k.reason } : {}), local, ...fileView(tenantConfigPath(s, k.name)) };
  }

  /** The `tenant.*` host frames (the default tenant's host token; HOSTS.md §4.15). */
  handle(f: Extract<HostRequestFrame, { type: 'tenant.list' | 'tenant.apply' | 'tenant.stop' | 'tenant.remove' }>): Promise<Outcome> {
    const run = async (): Promise<Outcome> => {
      try {
        switch (f.type) {
          case 'tenant.list':
            this.refresh();
            return { ok: true, value: { tenants: this.list() } satisfies TenantListResult };
          case 'tenant.apply':
            return { ok: true, value: await this.apply(f.name) };
          case 'tenant.stop':
            return { ok: true, value: await this.stop(f.name) };
          case 'tenant.remove':
            return { ok: true, value: await this.remove(f.name, f.purge === true) };
        }
      } catch (e) {
        if (e instanceof ConfigError) return { ok: false, code: 'invalid', message: e.message };
        throw e;
      }
    };
    // Shutting down: nothing starts any more (one queued before the signal is stopped by `stopAll`).
    if (this.stopping && f.type !== 'tenant.list') return Promise.resolve({ ok: false, code: 'stopping', message: 'the daemon is stopping' });
    return this.enqueue(run);
  }
}

/** The platform accounts of a gateway's channels (`ChannelRegistry.platformAccount`), for the registry. */
function accountsOf(gw: Gateway, channels: Config['channels'], defaultMatchers?: readonly ModuleAccountMatcher[]): ({ type: string; account: string } | undefined)[] {
  return accountsOfConfig(gw.channelRegistry, channels, defaultMatchers);
}

function accountsOfConfig(
  registry: ChannelRegistry,
  channels: Config['channels'],
  defaultMatchers?: readonly ModuleAccountMatcher[],
): ({ type: string; account: string } | undefined)[] {
  const effective = defaultMatchers?.length ? withModuleAccountMatchers(registry, defaultMatchers) : registry;
  return channels.map((ch) => effective.platformAccount(ch));
}

async function runBounded<T>(items: readonly T[], concurrency: number, fn: (item: T) => Promise<void>): Promise<void> {
  if (items.length === 0) return;
  let index = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (index < items.length) {
      const i = index++;
      await fn(items[i]!);
    }
  });
  await Promise.all(workers);
}

/** A config as written without `channels`: what a live apply cannot change. */
function shapeOf(raw: unknown): string {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return canonical(raw);
  const { channels: _c, ...rest } = raw as Record<string, unknown>;
  return canonical(rest);
}

function viewOf(name: string, gw: Gateway, o: { local: boolean; title?: string }): TenantView {
  const refused = gw.refusedAccounts();
  const running = gw.config.channels.map((c) => `${c.type} (${c.account})`).filter((c) => !refused.has(c));
  return {
    name,
    ...(o.title !== undefined ? { title: o.title } : {}),
    state: 'running',
    local: o.local,
    owners: gw.config.policy.owners.length,
    channels: [...running, ...[...refused].map(([ch, why]) => `${ch}: ${why}`)],
  };
}

/** Owners and channels of a tenant that does not run, from its file as written. */
export function fileView(path: string): { owners: number; channels: string[] } {
  try {
    const raw = JSON.parse(readFileSync(path, 'utf8')) as { policy?: { owners?: unknown }; channels?: unknown };
    const owners = Array.isArray(raw.policy?.owners) ? raw.policy.owners.length : 0;
    const channels = Array.isArray(raw.channels) ? raw.channels.map((c: { type?: unknown; account?: unknown }) => `${String(c?.type)} (${typeof c?.account === 'string' ? c.account : 'default'})`) : [];
    return { owners, channels };
  } catch {
    return { owners: 0, channels: [] };
  }
}
