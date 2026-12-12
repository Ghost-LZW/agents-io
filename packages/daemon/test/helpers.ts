import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach } from 'vitest';
import type { HarnessAdapter, Policy } from '@agents-io/protocol';
import { FakeChannel, FakeHarness, type FakeHarnessOptions, type FakeTurnScript } from '@agents-io/testkit';
import { type ChannelRegistry, type GatewayOptions, type HarnessInstance, type HarnessRegistry, type HelloResult, LocalClient, type ModuleRegistry, readTokenFile, tokenPath } from '@agents-io/kernel';
import { type Config, Gateway, InstanceHarness, resolveConfig } from '../src/defaults.js';
import type { HarnessDeclares } from './declares.js';

export const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
}, 30_000);

export async function until<T>(get: () => T | undefined | false, ms = 3000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = get();
    if (v !== undefined && v !== false) return v;
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 5));
  }
}

export function tmp(prefix = 'aio-d-'): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(d, { recursive: true, force: true }));
  return d;
}

/** What a backend's hello says besides its key (`World.backend`). */
export interface BackendHello {
  /** Use this key instead of making one. */
  key?: string;
  /** Without `key`: make (rotate) the key of this level. Default the read-write key. */
  access?: 'read' | 'readwrite';
  name?: string;
  consumer?: string;
  callouts?: boolean | string[];
  optIn?: string[];
  takeover?: boolean;
}

export interface World {
  gw: Gateway;
  dir: string;
  config: Config;
  chat: FakeChannel;
  harness: FakeHarness;
  /** Instances the daemon built (each run builds its own), with their env. */
  built: HarnessInstance[];
  client(): Promise<LocalClient>;
  /** A connection that said host.hello with the daemon's token. */
  host(o?: { name?: string; consumer?: string; callouts?: boolean | string[] }): Promise<LocalClient>;
  /**
   * A connection that said host.hello with backend `id`'s key. Without `key` a key is made first
   * (issued, or rotated when the backend has one: its earlier connections are closed).
   */
  backend(id: string, o?: BackendHello): Promise<{ c: LocalClient; key: string; hello: HelloResult }>;
  stop(): Promise<void>;
}

/**
 * A daemon over a SQLite log in `dir` (reuse `dir` to restart it), a FakeChannel `fake`
 * (owner fake:alice) and a FakeHarness behind every instance (declaring `declares`).
 */
export async function daemon(
  o: {
    raw?: Record<string, unknown>;
    script?: FakeTurnScript;
    dir?: string;
    policy?: Partial<Policy>;
    single?: boolean;
    /** Serve the console API (on a free port unless `raw.console.port` says otherwise); the config is written to `<dir>/aio.config.json` (0600) as its source. */
    console?: boolean;
    /** The env the console's config store and provisioning children see. */
    consoleEnv?: NodeJS.ProcessEnv;
    /** Build configured channels' adapters (GatewayOptions.channelAdapter). */
    channelAdapter?: GatewayOptions['channelAdapter'];
    /** GatewayOptions.channelStartGraceMs. */
    channelStartGraceMs?: number;
    /** What the FakeHarness declares (as the adapter it stands in for would). */
    declares?: HarnessDeclares;
    /** The FakeHarness's options (its caps; `fixedProfile` as Claude Code fixes permissions at launch). */
    harnessOptions?: FakeHarnessOptions;
    /** The harness kinds the config is resolved with and the daemon runs (default the built-in ones; every instance is still the FakeHarness). */
    harnessRegistry?: HarnessRegistry;
    /** The channel types the config is resolved with and the daemon runs (default the built-in ones). */
    channelRegistry?: ChannelRegistry;
    /** The feature modules the config is resolved with and the daemon runs (default the built-in ones). */
    moduleRegistry?: ModuleRegistry;
    /** GatewayOptions.testHooks, outboxAttemptTimeoutMs, backendEchoWaitMs, logger, hostBlobs, clientKeys and configWatchDebounceMs. */
    gateway?: Pick<GatewayOptions, 'testHooks' | 'reachListen' | 'outboxAttemptTimeoutMs' | 'backendEchoWaitMs' | 'logger' | 'hostBlobs' | 'blobRetention' | 'sessionRetention' | 'clientKeys' | 'configWatchDebounceMs'>;
    /** The channel `fake` (default a plain FakeChannel): a subclass adds what a test needs (`openLive`). */
    chat?: FakeChannel;
    /** In-process channels besides `fake`, each under its adapter's id. */
    moreChannels?: FakeChannel[];
  } = {},
): Promise<World> {
  const dir = o.dir ?? tmp();
  mkdirSync(join(dir, 'work'), { recursive: true });
  const raw = { dataDir: dir, policy: { owners: ['fake:alice'] }, local: { principal: 'me' }, cwd: join(dir, 'work'), ...o.raw };
  if (o.console) {
    const c = (raw as { console?: Record<string, unknown> }).console;
    (raw as Record<string, unknown>).console = { port: 0, ...c };
  }
  const base = resolveConfig(raw, { env: {}, baseDir: dir, cwd: dir, ...(o.harnessRegistry ? { harnessRegistry: o.harnessRegistry } : {}), ...(o.channelRegistry ? { channelRegistry: o.channelRegistry } : {}), ...(o.moduleRegistry ? { moduleRegistry: o.moduleRegistry } : {}) });
  const configPath = join(dir, 'aio.config.json');
  if (o.console && !o.dir) writeFileSync(configPath, JSON.stringify(raw, null, 2) + '\n', { mode: 0o600 });
  const config = { ...base, socketPath: join(dir, 'run', 'aio.sock'), ...(o.console ? { source: { path: configPath, envFile: join(dir, '.env.live') } } : {}) };
  const chat = o.chat ?? new FakeChannel('fake');
  const harness = Object.assign(new FakeHarness(o.script, 'fake', o.harnessOptions), o.declares);
  const built: HarnessInstance[] = [];
  const gw = await Gateway.start({
    config,
    ...(o.single ? { harness: harness as HarnessAdapter } : {
      buildHarness: (i: HarnessInstance) => {
        built.push(i);
        return new InstanceHarness(i, harness);
      },
    }),
    channels: [{ adapter: chat }, ...(o.moreChannels ?? []).map((adapter) => ({ adapter }))],
    ...(o.policy ? { policy: o.policy } : {}),
    hostPush: { timeoutMs: 300, retryMs: 20 },
    logger: () => {},
    ...(o.console ? { console: true, consoleEnv: o.consoleEnv ?? {} } : {}),
    ...(o.channelAdapter ? { channelAdapter: o.channelAdapter } : {}),
    ...(o.channelStartGraceMs !== undefined ? { channelStartGraceMs: o.channelStartGraceMs } : {}),
    ...(o.harnessRegistry ? { harnessRegistry: o.harnessRegistry } : {}),
    ...(o.channelRegistry ? { channelRegistry: o.channelRegistry } : {}),
    ...(o.moduleRegistry ? { moduleRegistry: o.moduleRegistry } : {}),
    ...o.gateway,
  });
  let stopped = false;
  const stop = async () => {
    if (stopped) return;
    stopped = true;
    await gw.stop();
  };
  cleanups.push(stop);
  const client = async () => {
    const c = await LocalClient.connect(config.socketPath);
    cleanups.push(() => c.close());
    return c;
  };
  const host = async (h: { name?: string; consumer?: string; callouts?: boolean | string[] } = {}) => {
    const c = await client();
    await c.hello({ token: readTokenFile(tokenPath(config.socketPath)), name: h.name ?? 'xwo', ...(h.consumer !== undefined ? { consumer: h.consumer } : {}), ...(h.callouts ? { callouts: h.callouts } : {}) });
    return c;
  };
  const backend = async (id: string, b: BackendHello = {}) => {
    let key = b.key;
    if (key === undefined) {
      const r = gw.backendKey(id, 'rotate', b.access ?? 'readwrite');
      if (!r.ok) throw new Error(`${r.code}: ${r.message}`);
      key = (r.value as { key: string }).key;
    }
    const c = await client();
    const hello = await c.hello({
      token: key,
      name: b.name ?? id,
      ...(b.consumer !== undefined ? { consumer: b.consumer } : {}),
      ...(b.callouts !== undefined ? { callouts: b.callouts } : {}),
      ...(b.optIn !== undefined ? { optIn: b.optIn } : {}),
      ...(b.takeover !== undefined ? { takeover: b.takeover } : {}),
    });
    return { c, key, hello };
  };
  return { gw, dir, config, chat, harness, built, client, host, backend, stop };
}

/** Wait for `c` to be fully closed on the daemon side. */
export async function closeAndWait(gw: Gateway, c: LocalClient, wasHost = true): Promise<void> {
  c.close();
  if (wasHost) await until(() => gw.host.hostPeer() === undefined);
}

/** Node flags that let a fixture child run the workspace's TypeScript sources (no dist/ needed). */
export const SOURCE_LOADER = [
  '--experimental-transform-types',
  '--disable-warning=ExperimentalWarning',
  '--import',
  join(import.meta.dirname, '..', '..', '..', 'scripts', 'source-loader.mjs'),
];
