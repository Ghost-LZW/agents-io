import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { compareSemver, seedSlot } from '@agents-io/keeper';
import { ConfigStore, loadConfig, loadConfigModules } from '../src/defaults.js';
import { cli } from './cli-helpers.js';

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(HERE, '..', '..', '..');
const DAEMON_CLI_DIST = join(REPO_ROOT, 'packages', 'daemon', 'dist', 'cli.js');
const DAEMON_CLI_URL = pathToFileURL(DAEMON_CLI_DIST).href;

const temps: string[] = [];
function makeTmp(prefix = 'aio-gaps-'): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  temps.push(d);
  return d;
}

afterEach(() => {
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
});

function makePluginPackage(dir: string, pkgName: string, code: string): void {
  const pkgDir = join(dir, 'plugins', pkgName);
  mkdirSync(join(pkgDir, 'dist'), { recursive: true });
  writeFileSync(
    join(pkgDir, 'package.json'),
    JSON.stringify({
      name: pkgName,
      type: 'module',
      exports: { '.': { import: './dist/index.js', default: './dist/index.js' } },
    }),
  );
  writeFileSync(join(pkgDir, 'dist', 'index.js'), code);
}

function makeReleaseWithVersion(dir: string, version: string): string {
  mkdirSync(join(dir, 'bin'), { recursive: true });
  writeFileSync(
    join(dir, 'bin', 'aio'),
    `#!/usr/bin/env node\nconst { run } = await import(${JSON.stringify(DAEMON_CLI_URL)});\nrun(process.argv.slice(2));\n`,
    { mode: 0o755 },
  );
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ type: 'module', bin: { aio: './bin/aio' } }));
  writeFileSync(join(dir, 'release.json'), JSON.stringify({ version }) + '\n');
  return dir;
}

describe('keeper real-deployment gaps', () => {
  it('resolves bare-specifier feature, channel, and harness plugins inside the starting slot over NODE_PATH and preserves existing config resolution #TS-5', async () => {
    const root = makeTmp();
    const cfgDir = join(root, 'etc-aio');
    const slotA = join(root, 'slot-a');
    const slotB = join(root, 'slot-b');
    mkdirSync(cfgDir, { recursive: true });

    const featureCode = (tag: string) => `export const manifest = { id: 'slot.feat', kind: 'feature', setup() { return { tag: ${JSON.stringify(tag)} }; } };\n`;
    const channelCode = (tag: string) => `export function createChannel() { return { id: 'slot-ch', tag: ${JSON.stringify(tag)}, caps: () => ({}), start: async () => {}, send: async () => ({}) }; }\n`;
    const harnessCode = (tag: string) => `export function createHarness() { return { id: 'slot-h', tag: ${JSON.stringify(tag)}, probe: async () => ({ version: '1', caps: {} }), open: async () => ({}) }; }\n`;

    makePluginPackage(slotA, 'slot-feature', featureCode('a'));
    makePluginPackage(slotA, 'slot-channel', channelCode('a'));
    makePluginPackage(slotA, 'slot-harness', harnessCode('a'));

    makePluginPackage(slotB, 'slot-feature', featureCode('b'));
    makePluginPackage(slotB, 'slot-channel', channelCode('b'));
    makePluginPackage(slotB, 'slot-harness', harnessCode('b'));

    const cfgPath = join(cfgDir, 'aio.config.json');
    writeFileSync(
      cfgPath,
      JSON.stringify({
        dataDir: join(root, 'data'),
        modules: [{ use: 'module', module: 'slot-feature' }],
        channels: [{ type: 'module', module: 'slot-channel' }],
        harnesses: { custom: { use: 'module', module: 'slot-harness' } },
      }),
    );

    // Even if NODE_PATH points at slot A's plugins, slot B resolves strictly inside slot B!
    const envB: NodeJS.ProcessEnv = { ...process.env, AIO_SLOT_DIR: slotB, NODE_PATH: join(slotA, 'plugins') };
    const registries = await loadConfigModules({ path: cfgPath, env: envB });
    const cfg = loadConfig({ path: cfgPath, env: envB, ...registries });

    expect(cfg.moduleEntries?.[0]?.module).toBe(join(slotB, 'plugins', 'slot-feature', 'dist', 'index.js'));
    expect((cfg.channels[0] as { module?: string }).module).toBe(join(slotB, 'plugins', 'slot-channel', 'dist', 'index.js'));
    expect((cfg.harnesses.custom?.launch as { file?: string }).file).toBe(join(slotB, 'plugins', 'slot-harness', 'dist', 'index.js'));

    // Backward compatibility: relative paths, config-dir node_modules, scoped packages, and slot node_modules fallback all work.
    const localRel = join(cfgDir, 'local-chan.mjs');
    writeFileSync(localRel, channelCode('rel'));
    const cfgNmPkg = join(cfgDir, 'node_modules', 'cfg-nm-chan');
    mkdirSync(cfgNmPkg, { recursive: true });
    writeFileSync(join(cfgNmPkg, 'package.json'), JSON.stringify({ name: 'cfg-nm-chan', type: 'module', main: './index.js' }));
    writeFileSync(join(cfgNmPkg, 'index.js'), channelCode('cfg-nm'));

    makePluginPackage(slotB, '@acme/scoped-chan', channelCode('scoped'));
    const slotNmPkg = join(slotB, 'node_modules', 'slot-nm-chan');
    mkdirSync(slotNmPkg, { recursive: true });
    writeFileSync(join(slotNmPkg, 'package.json'), JSON.stringify({ name: 'slot-nm-chan', type: 'module', main: './index.js' }));
    writeFileSync(join(slotNmPkg, 'index.js'), channelCode('slot-nm'));

    const compatCfg = join(cfgDir, 'compat.config.json');
    writeFileSync(
      compatCfg,
      JSON.stringify({
        dataDir: join(root, 'data-compat'),
        channels: [
          { type: 'module', module: './local-chan.mjs', account: 'a' },
          { type: 'module', module: 'cfg-nm-chan', account: 'b' },
          { type: 'module', module: '@acme/scoped-chan', account: 'c' },
          { type: 'module', module: 'slot-nm-chan', account: 'd' },
        ],
      }),
    );
    const regCompat = await loadConfigModules({ path: compatCfg, env: envB });
    const loadedCompat = loadConfig({ path: compatCfg, env: envB, ...regCompat });
    expect(
      loadedCompat.channels
        .filter((ch) => ch.type === 'module')
        .map((ch) => (ch as { module?: string }).module),
    ).toEqual([
      localRel,
      join(cfgNmPkg, 'index.js'),
      join(slotB, 'plugins', '@acme', 'scoped-chan', 'dist', 'index.js'),
      join(slotNmPkg, 'index.js'),
    ]);

    // ConfigStore preserves `slotDir` on console validation / live reloads even when `env` lacks `AIO_SLOT_DIR`.
    expect(cfg.source?.slotDir).toBe(slotB);
    const store = new ConfigStore({
      path: cfgPath,
      env: {},
      slotDir: slotB,
      harnessRegistry: undefined,
      channelRegistry: registries.channelRegistry,
      moduleRegistry: registries.moduleRegistry,
      importModules: registries.importModules,
    });
    const validated = await store.validate({
      dataDir: join(root, 'data'),
      modules: [{ use: 'module', module: 'slot-feature' }],
      channels: [{ type: 'module', module: 'slot-channel' }],
      harnesses: { custom: { use: 'module', module: 'slot-harness' } },
    });
    expect(validated.valid).toBe(true);
    expect(validated.issues).toEqual([]);
  });

  it('rejects malformed or non-SemVer release.json loudly instead of silently falling back to 0.1.0 #TS-5', () => {
    const root = makeTmp();
    const badRel = makeReleaseWithVersion(join(root, 'rel-bad'), 'not-semver');
    expect(() =>
      execFileSync(join(badRel, 'bin', 'aio'), ['host', 'version', '--json'], {
        cwd: badRel,
        env: { ...process.env, AIO_SLOT_DIR: badRel },
        encoding: 'utf8',
        stdio: 'pipe',
      }),
    ).toThrow();
  });

  it('reads release.json version to distinguish and order releases in host version and seedSlot #TS-5', async () => {
    const root = makeTmp();
    const slotsDir = join(root, 'slots');
    const rel1 = makeReleaseWithVersion(join(root, 'rel-1'), '0.1.20261208080001+aaa1111');
    const rel2 = makeReleaseWithVersion(join(root, 'rel-2'), '0.1.20261208080002+bbb2222');

    expect(compareSemver('0.1.20261208080002+bbb2222', '0.1.20261208080001+aaa1111')).toBeGreaterThan(0);

    const v1Out = execFileSync(join(rel1, 'bin', 'aio'), ['host', 'version', '--json'], {
      cwd: rel1,
      env: { ...process.env, AIO_SLOT_DIR: rel1 },
      encoding: 'utf8',
    });
    expect(JSON.parse(v1Out).version).toBe('0.1.20261208080001+aaa1111');

    const s1 = await seedSlot(slotsDir, rel1);
    expect(s1.seeded).toBe(true);
    if (s1.seeded) expect(s1.meta.version).toBe('0.1.20261208080001+aaa1111');

    const s2 = await seedSlot(slotsDir, rel2);
    expect(s2.seeded).toBe(true);
    if (s2.seeded) expect(s2.meta.version).toBe('0.1.20261208080002+bbb2222');

    // Re-seeding older rel1 does NOT overwrite newer rel2.
    const s3 = await seedSlot(slotsDir, rel1);
    expect(s3.seeded).toBe(false);
  }, 45_000);

  it('host check catches channel and harness plugins whose expected export is missing or not a function before handover #TS-5', async () => {
    const root = makeTmp();
    const badChan = join(root, 'bad-chan.mjs');
    writeFileSync(badChan, 'export const createChannel = "not-a-fn";\n');

    const cfgBadChan = join(root, 'bad-chan.config.json');
    writeFileSync(
      cfgBadChan,
      JSON.stringify({
        dataDir: join(root, 'data1'),
        channels: [{ type: 'module', module: badChan }],
      }),
    );

    const chanRes = await cli(['host', 'check', '--config', cfgBadChan, '--against-schema', '1', '--json']);
    expect(chanRes.code).toBe(1);
    const chanJson = JSON.parse(chanRes.out);
    expect(chanJson.ok).toBe(false);
    expect(chanJson.code).toBe('check_failed');
    expect(chanJson.reason).toContain('is not a function');

    const badHarness = join(root, 'bad-harness.mjs');
    writeFileSync(badHarness, 'export const somethingElse = () => {};\n');
    const cfgBadHarness = join(root, 'bad-harness.config.json');
    writeFileSync(
      cfgBadHarness,
      JSON.stringify({
        dataDir: join(root, 'data2'),
        harnesses: { plug: { use: 'module', module: badHarness } },
      }),
    );

    const harnessRes = await cli(['host', 'check', '--config', cfgBadHarness, '--against-schema', '1', '--json']);
    expect(harnessRes.code).toBe(1);
    const harnessJson = JSON.parse(harnessRes.out);
    expect(harnessJson.ok).toBe(false);
    expect(harnessJson.code).toBe('check_failed');
    expect(harnessJson.reason).toContain('is not a function');
  });
});
