import { execFileSync } from 'node:child_process';
import {
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  compareSemver,
  readCurrentSlot,
  readSlotMeta,
  resolveSlotEntry,
  runPreflightCheck,
  seedSlot,
  sha256File,
  slotDir,
  StageError,
  stageSlot,
} from '../src/index.js';

const temps: string[] = [];

function makeTempDir(prefix = 'aio-keeper-stage-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

/** Create a runnable fake release directory with `packages/daemon/dist/cli.js`. */
function makeFakeReleaseDir(
  dir: string,
  opts: {
    version: string;
    schemaVersion?: number;
    minReaderVersion?: number;
    checkOk?: boolean;
    checkExitCode?: number;
    checkCode?: string;
    checkReason?: string;
    entryStyle?: 'daemon-dist' | 'bin-aio' | 'pkg-bin';
  },
): string {
  const schemaVersion = opts.schemaVersion ?? 1;
  const minReaderVersion = opts.minReaderVersion ?? 1;
  const script = `#!/usr/bin/env node
const args = process.argv.slice(2);
if (args[0] === 'host' && args[1] === 'version') {
  console.log(JSON.stringify({
    version: ${JSON.stringify(opts.version)},
    protocol: 1,
    keeperProtocol: 1,
    schemaVersion: ${schemaVersion},
    minReaderVersion: ${minReaderVersion},
  }));
  process.exit(0);
}
if (args[0] === 'host' && args[1] === 'check') {
  const againstIdx = args.indexOf('--against-schema');
  const against = againstIdx >= 0 ? Number(args[againstIdx + 1]) : 1;
  if (${minReaderVersion} > against) {
    console.log(JSON.stringify({
      ok: false,
      code: 'incompatible_rollback_schema',
      reason: 'minReaderVersion exceeds active schema',
      version: ${JSON.stringify(opts.version)},
      schemaVersion: ${schemaVersion},
      minReaderVersion: ${minReaderVersion},
    }));
    process.exit(65);
  }
  const ok = ${opts.checkOk !== false};
  console.log(JSON.stringify({
    ok,
    code: ${JSON.stringify(opts.checkCode ?? (opts.checkOk === false ? 'check_failed' : undefined))},
    reason: ${JSON.stringify(opts.checkReason ?? (opts.checkOk === false ? 'broken config' : undefined))},
    version: ${JSON.stringify(opts.version)},
    schemaVersion: ${schemaVersion},
    minReaderVersion: ${minReaderVersion},
  }));
  process.exit(ok ? 0 : ${opts.checkExitCode ?? 1});
}
process.exit(2);
`;

  const style = opts.entryStyle ?? 'daemon-dist';
  if (style === 'daemon-dist') {
    const cliDir = join(dir, 'packages', 'daemon', 'dist');
    mkdirSync(cliDir, { recursive: true });
    writeFileSync(join(cliDir, 'cli.js'), script, { mode: 0o755 });
  } else if (style === 'bin-aio') {
    const binDir = join(dir, 'bin');
    mkdirSync(binDir, { recursive: true });
    writeFileSync(join(binDir, 'aio'), script, { mode: 0o755 });
  } else {
    const distDir = join(dir, 'dist');
    mkdirSync(distDir, { recursive: true });
    writeFileSync(join(distDir, 'custom-cli.js'), script, { mode: 0o755 });
    writeFileSync(
      join(dir, 'package.json'),
      JSON.stringify({ name: 'fake-aio', version: opts.version, bin: { aio: 'dist/custom-cli.js' } }),
    );
  }
  return dir;
}

afterEach(() => {
  for (const dir of temps.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('slot staging, seeding, and read-only pre-flight check', () => {
  it('stages local directories via copy and --link without modifying the active slot #TS-5', async () => {
    const slotsDir = makeTempDir('aio-slots-');
    const srcA = makeFakeReleaseDir(makeTempDir('aio-src-a-'), { version: '0.1.0', entryStyle: 'daemon-dist' });
    const srcB = makeFakeReleaseDir(makeTempDir('aio-src-b-'), { version: '0.2.0', entryStyle: 'pkg-bin' });

    const metaA = await stageSlot(slotsDir, 'a', srcA);
    expect(metaA.version).toBe('0.1.0');
    expect(metaA.entry).toBe('packages/daemon/dist/cli.js');
    expect(readSlotMeta(slotsDir, 'a')?.version).toBe('0.1.0');

    // Stage slot B with --link; verify source dir is untouched and slot A is untouched.
    const metaB = await stageSlot(slotsDir, 'b', srcB, { link: true });
    expect(metaB.version).toBe('0.2.0');
    expect(metaB.entry).toBe('dist/custom-cli.js');
    expect(existsSync(join(srcB, 'slot.json'))).toBe(false);
    expect(lstatSync(join(slotDir(slotsDir, 'b'), 'dist')).isSymbolicLink()).toBe(true);
    expect(readSlotMeta(slotsDir, 'a')?.version).toBe('0.1.0');
    expect(readSlotMeta(slotsDir, 'b')?.version).toBe('0.2.0');

    // Verify bin/aio discovery.
    const srcBin = makeFakeReleaseDir(makeTempDir('aio-src-bin-'), { version: '0.2.1', entryStyle: 'bin-aio' });
    expect(resolveSlotEntry(srcBin)).toBe('bin/aio');
  });

  it('stages .tar.gz with SHA-256 verification and rejects mismatch or unsafe archive paths #TS-5', async () => {
    const slotsDir = makeTempDir('aio-slots-');
    const work = makeTempDir('aio-tar-');
    const releaseRoot = join(work, 'release-0.2.0');
    makeFakeReleaseDir(releaseRoot, { version: '0.2.0', schemaVersion: 2, minReaderVersion: 1 });

    // Create valid tarball with wrapper folder.
    const goodTar = join(work, 'release-0.2.0.tar.gz');
    execFileSync('tar', ['-czf', goodTar, '-C', work, 'release-0.2.0']);
    const goodSha = sha256File(goodTar);

    // Wrong SHA-256 fails before unpacking.
    await expect(
      stageSlot(slotsDir, 'b', goodTar, { sha256: '0'.repeat(64) }),
    ).rejects.toMatchObject({ code: 'sha256_mismatch', exitCode: 2 });
    expect(existsSync(slotDir(slotsDir, 'b'))).toBe(false);

    // Matching SHA-256 unpacks and unwraps single top-level dir.
    const meta = await stageSlot(slotsDir, 'b', goodTar, { sha256: goodSha });
    expect(meta.version).toBe('0.2.0');
    expect(meta.schemaVersion).toBe(2);
    expect(meta.sha256).toBe(goodSha);
    expect(meta.entry).toBe('packages/daemon/dist/cli.js');

    // Path traversal `..` archive rejected before extraction.
    const traversalTar = join(work, 'bad-traversal.tar.gz');
    const inner = join(work, 'nested', 'sub');
    mkdirSync(inner, { recursive: true });
    writeFileSync(join(work, 'nested', 'escape.txt'), 'evil');
    execFileSync('tar', ['-czf', traversalTar, '-C', inner, '../escape.txt']);
    await expect(stageSlot(slotsDir, 'a', traversalTar)).rejects.toMatchObject({
      code: 'unsafe_archive',
      exitCode: 2,
    });

    // Escaping symlink inside archive rejected before swap into slot.
    const symlinkSrc = join(work, 'sym-pkg');
    makeFakeReleaseDir(symlinkSrc, { version: '0.2.5' });
    symlinkSync('/etc/hosts', join(symlinkSrc, 'evil-link'));
    const symlinkTar = join(work, 'bad-symlink.tar.gz');
    execFileSync('tar', ['-czf', symlinkTar, '-C', symlinkSrc, '.']);
    await expect(stageSlot(slotsDir, 'a', symlinkTar)).rejects.toMatchObject({
      code: 'unsafe_archive',
      exitCode: 2,
    });
    expect(existsSync(slotDir(slotsDir, 'a'))).toBe(false);

    // Post-unwrap symlink escape (`release-0.2.6/escape -> ../keeper.json`) rejected!
    const unwrapWork = join(work, 'unwrap-attack');
    const wrappedRel = join(unwrapWork, 'release-0.2.6');
    makeFakeReleaseDir(wrappedRel, { version: '0.2.6' });
    symlinkSync('../keeper.json', join(wrappedRel, 'escape'));
    const unwrapTar = join(work, 'bad-unwrap-symlink.tar.gz');
    execFileSync('tar', ['-czf', unwrapTar, '-C', unwrapWork, 'release-0.2.6']);
    await expect(stageSlot(slotsDir, 'a', unwrapTar)).rejects.toMatchObject({
      code: 'unsafe_archive',
      exitCode: 2,
    });
    expect(existsSync(slotDir(slotsDir, 'a'))).toBe(false);

    // 2-hop chained symlink escape (`sub/a -> ..`, `sub/b -> a/../../etc/hosts`) rejected!
    const chainSrc = join(work, 'chain-pkg');
    makeFakeReleaseDir(chainSrc, { version: '0.2.7' });
    mkdirSync(join(chainSrc, 'sub'), { recursive: true });
    symlinkSync('..', join(chainSrc, 'sub', 'a'));
    symlinkSync('a/../../etc/hosts', join(chainSrc, 'sub', 'b'));
    const chainTar = join(work, 'bad-chain-symlink.tar.gz');
    execFileSync('tar', ['-czf', chainTar, '-C', chainSrc, '.']);
    await expect(stageSlot(slotsDir, 'a', chainTar)).rejects.toMatchObject({
      code: 'unsafe_archive',
      exitCode: 2,
    });
    expect(existsSync(slotDir(slotsDir, 'a'))).toBe(false);

    // Hardlink (`typeflag '1'`) inside archive rejected before extraction!
    const hardlinkSrc = join(work, 'hardlink-pkg');
    makeFakeReleaseDir(hardlinkSrc, { version: '0.2.8' });
    writeFileSync(join(hardlinkSrc, 'orig.txt'), 'hello');
    linkSync(join(hardlinkSrc, 'orig.txt'), join(hardlinkSrc, 'hard.txt'));
    const hardlinkTar = join(work, 'bad-hardlink.tar.gz');
    execFileSync('tar', ['-czf', hardlinkTar, '-C', hardlinkSrc, '.']);
    await expect(stageSlot(slotsDir, 'a', hardlinkTar)).rejects.toMatchObject({
      code: 'unsafe_archive',
      exitCode: 2,
    });
    expect(existsSync(slotDir(slotsDir, 'a'))).toBe(false);
  });

  it('stages from local and remote https:// manifest JSON files and refuses insecure http:// #TS-5', async () => {
    const slotsDir = makeTempDir('aio-slots-');
    const work = makeTempDir('aio-manifest-');
    const rel = join(work, 'pkg');
    makeFakeReleaseDir(rel, { version: '0.3.0' });

    const tarPath = join(work, 'aio-0.3.0.tgz');
    execFileSync('tar', ['-czf', tarPath, '-C', rel, '.']);
    const sha = sha256File(tarPath);
    const tarBytes = readFileSync(tarPath);

    // Local manifest referencing relative tarball path.
    const manifestPath = join(work, 'release.json');
    writeFileSync(
      manifestPath,
      JSON.stringify({ version: '0.3.0', url: './aio-0.3.0.tgz', sha256: sha }),
    );
    const localMeta = await stageSlot(slotsDir, 'a', manifestPath);
    expect(localMeta.version).toBe('0.3.0');
    expect(localMeta.sha256).toBe(sha);

    // Remote https:// manifest + tarball via injectable fetch.
    const remoteMeta = await stageSlot(slotsDir, 'b', 'https://releases.example.com/latest.json', {
      fetch: async (url) => {
        if (url === 'https://releases.example.com/latest.json') {
          return {
            ok: true,
            status: 200,
            text: async () => JSON.stringify({ version: '0.3.0', url: './aio-0.3.0.tgz', sha256: sha }),
            arrayBuffer: async () => new ArrayBuffer(0),
          };
        }
        if (url === 'https://releases.example.com/aio-0.3.0.tgz') {
          return {
            ok: true,
            status: 200,
            text: async () => '',
            arrayBuffer: async () => tarBytes.buffer.slice(tarBytes.byteOffset, tarBytes.byteOffset + tarBytes.byteLength),
          };
        }
        return { ok: false, status: 404, text: async () => '', arrayBuffer: async () => new ArrayBuffer(0) };
      },
    });
    expect(remoteMeta.version).toBe('0.3.0');
    expect(remoteMeta.sha256).toBe(sha);

    // Reject insecure http:// by default.
    await expect(stageSlot(slotsDir, 'b', 'http://releases.example.com/latest.json')).rejects.toBeInstanceOf(
      StageError,
    );
  });

  it('seeds slot a + slots/current only when absent or strictly newer by SemVer #TS-5', async () => {
    expect(compareSemver('0.2.0', '0.1.9')).toBeGreaterThan(0);
    expect(compareSemver('1.0.0', '1.0.0-beta.1')).toBeGreaterThan(0);
    expect(compareSemver('0.2.0', '0.2.0')).toBe(0);

    const slotsDir = makeTempDir('aio-seed-slots-');
    const v1 = makeFakeReleaseDir(makeTempDir('aio-seed-v1-'), { version: '0.1.0' });
    const v2 = makeFakeReleaseDir(makeTempDir('aio-seed-v2-'), { version: '0.2.0' });
    const v3 = makeFakeReleaseDir(makeTempDir('aio-seed-v3-'), { version: '0.3.0' });

    // 1. Initial seed when slots/current is absent.
    const r1 = await seedSlot(slotsDir, v2);
    expect(r1.seeded).toBe(true);
    expect(readCurrentSlot(slotsDir)).toBe('a');
    expect(readSlotMeta(slotsDir, 'a')?.version).toBe('0.2.0');

    // 2. Older seed (0.1.0) must NOT overwrite active 0.2.0.
    const r2 = await seedSlot(slotsDir, v1);
    expect(r2.seeded).toBe(false);
    expect(readSlotMeta(slotsDir, 'a')?.version).toBe('0.2.0');

    // 3. Equal seed (0.2.0) must NOT overwrite active 0.2.0.
    const r3 = await seedSlot(slotsDir, v2);
    expect(r3.seeded).toBe(false);

    // 4. Strictly newer seed (0.3.0) upgrades slot a.
    const r4 = await seedSlot(slotsDir, v3);
    expect(r4.seeded).toBe(true);
    expect(readCurrentSlot(slotsDir)).toBe('a');
    expect(readSlotMeta(slotsDir, 'a')?.version).toBe('0.3.0');
  });

  it('runs read-only pre-flight check and blocks broken configs or incompatible rollback schema #TS-5', async () => {
    const slotsDir = makeTempDir('aio-check-slots-');
    const goodDir = makeFakeReleaseDir(makeTempDir('aio-good-'), { version: '0.2.0', schemaVersion: 2, minReaderVersion: 1 });
    const brokenDir = makeFakeReleaseDir(makeTempDir('aio-broken-'), {
      version: '0.2.1',
      checkOk: false,
      checkReason: 'invalid module export',
    });
    const breakingSchemaDir = makeFakeReleaseDir(makeTempDir('aio-breaking-'), {
      version: '0.3.0',
      schemaVersion: 2,
      minReaderVersion: 2,
    });

    await stageSlot(slotsDir, 'a', goodDir);
    const okRes = await runPreflightCheck(slotsDir, 'a', {
      configPath: '/tmp/fake.json',
      againstSchema: 1,
    });
    expect(okRes.ok).toBe(true);
    expect(okRes.exitCode).toBe(0);

    // Broken update blocked.
    await stageSlot(slotsDir, 'b', brokenDir);
    const badRes = await runPreflightCheck(slotsDir, 'b', {
      configPath: '/tmp/fake.json',
      againstSchema: 1,
    });
    expect(badRes.ok).toBe(false);
    expect(badRes.exitCode).toBe(1);
    expect(badRes.reason).toContain('invalid module export');

    // Incompatible rollback schema blocked with exit 65.
    await stageSlot(slotsDir, 'b', breakingSchemaDir);
    const schemaRes = await runPreflightCheck(slotsDir, 'b', {
      configPath: '/tmp/fake.json',
      againstSchema: 1,
    });
    expect(schemaRes.ok).toBe(false);
    expect(schemaRes.exitCode).toBe(65);
    expect(schemaRes.code).toBe('incompatible_rollback_schema');

    // Injectable command runner verifies exact CLI args passed.
    let capturedArgs: string[] = [];
    const mocked = await runPreflightCheck(slotsDir, 'a', {
      configPath: '/etc/aio/config.json',
      againstSchema: 3,
      runCommand: async (_cmd, args) => {
        capturedArgs = args;
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, version: '0.2.0', schemaVersion: 2, minReaderVersion: 1 }), stderr: '' };
      },
    });
    expect(mocked.ok).toBe(true);
    expect(capturedArgs.slice(-6)).toEqual(['host', 'check', '--config', '/etc/aio/config.json', '--against-schema', '3', '--json'].slice(-6));
    expect(capturedArgs).toContain('--config');
    expect(capturedArgs).toContain('/etc/aio/config.json');
    expect(capturedArgs).toContain('--against-schema');
    expect(capturedArgs).toContain('3');
    // Non-schema check failure (exitCode 1) on a target with higher minReaderVersion must NOT be
    // misclassified as `incompatible_rollback_schema` (so --allow-irreversible-migration cannot bypass it).
    const brokenIrrevRes = await runPreflightCheck(slotsDir, 'b', {
      configPath: '/etc/aio/broken.json',
      againstSchema: 1,
      runCommand: async () => ({
        exitCode: 1,
        stdout: JSON.stringify({
          ok: false,
          code: 'check_failed',
          reason: 'syntax error in config',
          version: '0.3.0',
          schemaVersion: 2,
          minReaderVersion: 2,
        }),
        stderr: '',
      }),
    });
    expect(brokenIrrevRes.ok).toBe(false);
    expect(brokenIrrevRes.exitCode).toBe(1);
    expect(brokenIrrevRes.code).toBe('check_failed');
  });
});
