import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach } from 'vitest';
import type { HarnessAdapter, Policy } from '@agents-io/protocol';
import { FakeChannel, FakeHarness, type FakeTurnScript } from '@agents-io/testkit';
import { type Config, Gateway, type GatewayOptions, type HarnessInstance, InstanceHarness, LocalClient, importConfigModules, readTokenFile, resolveConfig, tokenPath } from '@agents-io/daemon';

/*
 * A daemon for the plugin's tests, built the way `aio serve` builds one: the config names the
 * plugin in a `modules` entry, the daemon imports the files the config names
 * (`importConfigModules`), resolves the config with the registries that gives and starts on them.
 * Nothing here registers the plugin by hand: without the entry the daemon has no xm hub provider.
 * The entry points at the plugin's source (the tests need no build); `plugin.e2e.test.ts` loads the
 * built package instead.
 */

/** What a `modules` entry's `module` is in these tests: the plugin's source entry. */
export const PLUGIN = fileURLToPath(new URL('../src/index.ts', import.meta.url));

export const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

export async function until<T>(get: () => T | undefined | false, ms = 3000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = get();
    if (v !== undefined && v !== false) return v;
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 5));
  }
}

export function tmp(prefix = 'aio-xm-'): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(d, { recursive: true, force: true }));
  return d;
}

export interface World {
  gw: Gateway;
  dir: string;
  config: Config;
  harness: HarnessAdapter;
  client(): Promise<LocalClient>;
  /** A connection that said host.hello with the daemon's token. */
  host(o?: { name?: string; callouts?: boolean | string[] }): Promise<LocalClient>;
  stop(): Promise<void>;
}

/** The config file of these daemons, as written: `plugin` (the plugin's settings) makes the `modules` entry. */
export function rawConfig(dir: string, o: { raw?: Record<string, unknown>; plugin?: Record<string, unknown> } = {}): Record<string, unknown> {
  return {
    dataDir: dir,
    policy: { owners: ['fake:alice'] },
    local: { principal: 'me' },
    cwd: join(dir, 'work'),
    ...(o.plugin ? { modules: [{ use: 'module', module: PLUGIN, config: o.plugin }] } : {}),
    ...o.raw,
  };
}

/** `rawConfig` resolved as `aio serve` resolves a file: its module files imported first. */
export async function resolved(raw: Record<string, unknown>, o: { dir: string; env?: Record<string, string> }) {
  const registries = await importConfigModules(raw, { baseDir: o.dir });
  return { registries, config: resolveConfig(raw, { env: o.env ?? {}, baseDir: o.dir, cwd: o.dir, moduleRegistry: registries.moduleRegistry, channelRegistry: registries.channelRegistry }) };
}

/**
 * A daemon over a SQLite log in `dir` (reuse `dir` to restart it), a FakeChannel `fake` (owner
 * fake:alice) and a FakeHarness behind every instance (or `harness`, e.g. `CcShapedHarness`).
 */
export async function daemon(
  o: {
    raw?: Record<string, unknown>;
    /** The plugin's settings (its `modules` entry's `config`); without them the config names no module. */
    plugin?: Record<string, unknown>;
    script?: FakeTurnScript;
    /** The adapter behind every instance instead of a FakeHarness running `script`. */
    harness?: HarnessAdapter;
    dir?: string;
    policy?: Partial<Policy>;
    /** The environment the config is resolved with (`env:NAME` values); default none. */
    env?: Record<string, string>;
    gateway?: Pick<GatewayOptions, 'logger'>;
  } = {},
): Promise<World> {
  const dir = o.dir ?? tmp();
  mkdirSync(join(dir, 'work'), { recursive: true });
  const { registries, config: base } = await resolved(rawConfig(dir, o), { dir, ...(o.env ? { env: o.env } : {}) });
  const config = { ...base, socketPath: join(dir, 'run', 'aio.sock') };
  const harness = o.harness ?? new FakeHarness(o.script);
  const gw = await Gateway.start({
    config,
    buildHarness: (i: HarnessInstance) => new InstanceHarness(i, harness),
    channels: [{ adapter: new FakeChannel('fake') }],
    ...(o.policy ? { policy: o.policy } : {}),
    hostPush: { timeoutMs: 300, retryMs: 20 },
    logger: () => {},
    ...registries,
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
  const host = async (h: { name?: string; callouts?: boolean | string[] } = {}) => {
    const c = await client();
    await c.hello({ token: readTokenFile(tokenPath(config.socketPath)), name: h.name ?? 'xwo', ...(h.callouts ? { callouts: h.callouts } : {}) });
    return c;
  };
  return { gw, dir, config, harness, client, host, stop };
}
