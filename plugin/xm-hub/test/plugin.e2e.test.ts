import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeAll, describe, expect, it } from 'vitest';
import { FakeHarness } from '@agents-io/testkit';
import { ConfigError, Gateway, type HarnessInstance, InstanceHarness, importConfigModules, loadConfig, loadConfigModules, resolveConfig } from '@agents-io/daemon';
import { cleanups, tmp, until } from './helpers.js';
import { A, FakeXmHub, TOKEN, script } from './xm-hub-helpers.js';

/*
 * The plugin as a deployment has it: the package built (`dist/`), named by its directory in a
 * `modules` entry of a config file on disk, and that file read the way `aio serve` reads one
 * (`loadConfigModules`, then `loadConfig`, then `Gateway.start` on the registries the first gave).
 * The other tests load the plugin's source through the same entry; this one proves the built
 * package is what the entry needs, and that the daemon has nothing of it otherwise.
 */

const PACKAGE = fileURLToPath(new URL('..', import.meta.url));
const ROOT = fileURLToPath(new URL('../../..', import.meta.url));

beforeAll(() => {
  // Built as a user builds it (`pnpm build` does the same for the whole workspace); quick when it is up to date.
  const tsc = createRequire(join(ROOT, 'package.json')).resolve('typescript/bin/tsc');
  execFileSync(process.execPath, [tsc, '-b', PACKAGE], { cwd: ROOT, stdio: 'pipe' });
}, 120_000);

describe('xm hub provider: the built package, loaded from a config file', () => {
  it('a modules entry naming the package directory loads its manifest from dist; the config read without importing it does not start; with it the daemon serves a hub client\'s chat end to end #CF-4 #ID-10', async () => {
    expect(existsSync(join(PACKAGE, 'dist', 'index.js'))).toBe(true);
    const hub = await new FakeXmHub(TOKEN).listen();
    const dir = tmp();
    mkdirSync(join(dir, 'work'), { recursive: true });
    const path = join(dir, 'aio.config.json');
    const file = {
      dataDir: dir,
      socketPath: join(dir, 'run', 'aio.sock'),
      cwd: join(dir, 'work'),
      policy: { owners: ['fake:alice'] },
      agents: { dev: { harness: 'claude-code' } },
      modules: [{ use: 'module', module: PACKAGE, config: { url: hub.url, token: 'env:XM_HUB_TOKEN', scopes: ['read'], agent: 'dev', personTyping: true, reconnect: { minMs: 20, maxMs: 60 } } }],
    };
    writeFileSync(path, JSON.stringify(file, null, 2) + '\n', { mode: 0o600 });
    const env = { XM_HUB_TOKEN: TOKEN };
    const harness = new FakeHarness(script);
    const start = (config: ReturnType<typeof loadConfig>, registries: object = {}) =>
      Gateway.start({ config, buildHarness: (i: HarnessInstance) => new InstanceHarness(i, harness), channels: [], logger: () => {}, ...registries });

    // The daemon alone does not know the module: the file loads for a client, and a gateway refuses to run it.
    const unloaded = loadConfig({ path, env, channels: false });
    expect(unloaded.modules!.some((m) => m.id === 'xm-hub')).toBe(false);
    const refused = await start(unloaded).then(
      async (gw) => void (await gw.stop()),
      (e: Error) => e,
    );
    expect(refused).toBeInstanceOf(ConfigError);
    expect((refused as Error).message).toMatch(/modules\[0\]/);
    expect(hub.dials).toHaveLength(0);

    // As `aio serve`: import what the file names, resolve the file with that, start on it.
    const registries = await loadConfigModules({ path, env });
    const config = loadConfig({ path, env, ...registries });
    expect(config.moduleEntries).toEqual([{ module: join(PACKAGE, 'dist', 'index.js') }]);
    const mod = config.modules!.find((m) => m.id === 'xm-hub')!;
    expect(mod).toMatchObject({ enabled: true, config: { url: `ws://127.0.0.1:${hub.port}/ws`, personTyping: true, approvals: false } });
    const gw = await start(config, registries);
    cleanups.push(() => gw.stop());
    const status = () => gw.adminStatus().modules!.find((m) => m.id === 'xm-hub')!;
    await until(() => hub.connected && (status().status as { connected?: boolean } | undefined)?.connected);
    expect(status()).toMatchObject({ id: 'xm-hub', origin: 'module', enabled: true });
    expect(hub.dials).toEqual([{ authorization: `Bearer ${TOKEN}`, protocols: ['xm.v1'], path: '/ws', upgrade: true }]);

    const { session } = (await hub.ask(A, 'session.create', { title: 'From a phone' })) as { session: string };
    expect(await hub.ask(A, 'session.subscribe', { session, fromSeq: 0 })).toEqual({ head: 0 });
    expect(await hub.ask(A, 'session.input', { session, inputId: 'm-1', text: 'hello plugin' })).toEqual({ inputId: 'm-1' });
    const end = await hub.got(A, 'turn.completed');
    expect(end.body).toMatchObject({ status: 'completed' });
    expect(hub.session(A, session).filter((e) => e.body.t === 'text.snapshot').at(-1)!.body).toEqual({ t: 'text.snapshot', text: 'echo: hello plugin', final: true });
    const admitted = gw.hub.log.read(session, 0).flatMap((e) => (e.body.t === 'input.admitted' && e.body.input ? [e.body.input] : []));
    expect(admitted[0]!.origin).toEqual({ kind: 'peer', principal: { id: 'external:xm-hub', labels: ['external'] }, evidence: 'device_only', via: 'xm-hub:hub', adapter: 'xm-hub' });
  });

  it('the example config (examples/xm-hub) loads the plugin by its relative path and resolves with every option it shows #CF-4', async () => {
    const baseDir = join(ROOT, 'examples', 'xm-hub');
    const raw = JSON.parse(readFileSync(join(baseDir, 'aio.config.example.json'), 'utf8')) as { modules: { config: Record<string, unknown> }[] };
    const registries = await importConfigModules(raw, { baseDir });
    const config = resolveConfig(raw, { env: { XM_HUB_URL: 'https://hub.example', XM_HUB_TOKEN: TOKEN }, baseDir, cwd: tmp(), moduleRegistry: registries.moduleRegistry, channelRegistry: registries.channelRegistry });
    expect(config.moduleEntries).toEqual([{ module: join(PACKAGE, 'dist', 'index.js') }]);
    expect(config.modules!.find((m) => m.id === 'xm-hub')).toMatchObject({
      enabled: true,
      config: { url: 'wss://hub.example/ws', approvals: true, personTyping: true, client: { agent: 'assistant', scopes: { read: ['*'], input: ['*'] } }, limits: { maxTextChars: 16000, inputsPerMinute: 30, replayMaxEvents: 500, maxSubscriptions: 256 }, reconnect: { minMs: 1000, maxMs: 30000 } },
    });
    // Every option the plugin has is in the example (the daemon's own `enabled` aside, and the principal's defaults).
    expect(Object.keys(raw.modules[0]!.config).sort()).toEqual(['agent', 'approvals', 'limits', 'personTyping', 'reconnect', 'scopes', 'token', 'url']);
  });
});
