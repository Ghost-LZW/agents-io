import { execFileSync } from 'node:child_process';
import {
  createWriteStream,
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
import { createGzip, gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import {
  compareSemver,
  inspectGzipTarHeaders,
  MAX_TAR_META_BYTES,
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

function makeUstarHeader(name: string, size: number, typeflag = '0', linkname = '', mode = '0000644'): Buffer {
  const h = Buffer.alloc(512, 0);
  h.write(name, 0, 100, 'utf8');
  h.write(`${mode}\0`, 100, 8, 'ascii');
  h.write('0000000\0', 108, 8, 'ascii');
  h.write('0000000\0', 116, 8, 'ascii');
  h.write(size.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii');
  h.write('00000000000\0', 136, 12, 'ascii');
  h.fill(0x20, 148, 156);
  h.write(typeflag, 156, 1, 'ascii');
  if (linkname) h.write(linkname, 157, 100, 'utf8');
  h.write('ustar\0', 257, 6, 'ascii');
  h.write('00', 263, 2, 'ascii');
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += h[i]!;
  h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
  return h;
}

function padTarBlock(buf: Buffer): Buffer {
  const rem = buf.length % 512;
  return rem === 0 ? buf : Buffer.concat([buf, Buffer.alloc(512 - rem, 0)]);
}

function writeCraftedTarGz(
  outPath: string,
  entries: Array<{ name: string; typeflag?: string; linkname?: string; mode?: string; data?: Buffer | string }>,
): void {
  const chunks: Buffer[] = [];
  for (const e of entries) {
    const dataBuf = e.data === undefined ? Buffer.alloc(0) : typeof e.data === 'string' ? Buffer.from(e.data, 'utf8') : e.data;
    const mode = e.mode ?? (e.typeflag === '5' ? '0000755' : '0000644');
    chunks.push(makeUstarHeader(e.name, dataBuf.length, e.typeflag ?? '0', e.linkname ?? '', mode));
    if (dataBuf.length > 0) {
      chunks.push(padTarBlock(dataBuf));
    }
  }
  chunks.push(Buffer.alloc(1024, 0));
  writeFileSync(outPath, gzipSync(Buffer.concat(chunks)));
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

    // Path traversal `..` archive (crafted directly in tar headers so the archive actually contains
    // `../escape.txt` regardless of whether host `tar` strips leading `../` on creation) rejected
    // BEFORE extraction, writing nothing outside the slot.
    const traversalTar = join(work, 'bad-traversal.tar.gz');
    writeCraftedTarGz(traversalTar, [{ name: '../escape.txt', data: 'evil' }]);
    await expect(inspectGzipTarHeaders(traversalTar)).rejects.toMatchObject({
      code: 'unsafe_archive',
      exitCode: 2,
    });
    await expect(stageSlot(slotsDir, 'a', traversalTar)).rejects.toMatchObject({
      code: 'unsafe_archive',
      exitCode: 2,
    });
    expect(existsSync(join(slotsDir, 'escape.txt'))).toBe(false);
    expect(existsSync(slotDir(slotsDir, 'a'))).toBe(false);

    // Mid-path `..` traversal and absolute path member rejected before extraction.
    const midTraversalTar = join(work, 'bad-mid-traversal.tar.gz');
    writeCraftedTarGz(midTraversalTar, [{ name: 'sub/../../escape.txt', data: 'evil' }]);
    await expect(stageSlot(slotsDir, 'a', midTraversalTar)).rejects.toMatchObject({
      code: 'unsafe_archive',
      exitCode: 2,
    });

    const absTarget = join(work, 'abs-escaped.txt');
    const absTar = join(work, 'bad-abs.tar.gz');
    writeCraftedTarGz(absTar, [{ name: absTarget, data: 'evil' }]);
    await expect(stageSlot(slotsDir, 'a', absTar)).rejects.toMatchObject({
      code: 'unsafe_archive',
      exitCode: 2,
    });
    expect(existsSync(absTarget)).toBe(false);

    // Conflicting GNU LongName (`L`) + PAX (`x`) metadata and unsafe raw ustar name behind PAX
    // override are rejected before extraction (closing GNU tar vs bsdtar precedence differentials).
    const conflictTar = join(work, 'bad-pax-gnu-conflict.tar.gz');
    writeCraftedTarGz(conflictTar, [
      { name: '././@LongLink', typeflag: 'L', data: '../evil.txt\0' },
      { name: 'PaxHeaders/f', typeflag: 'x', data: '17 path=safe.txt\n' },
      { name: 'fallback.txt', data: 'evil' },
    ]);
    await expect(inspectGzipTarHeaders(conflictTar)).rejects.toMatchObject({
      code: 'unsafe_archive',
      exitCode: 2,
    });
    await expect(stageSlot(slotsDir, 'a', conflictTar)).rejects.toMatchObject({
      code: 'unsafe_archive',
      exitCode: 2,
    });

    const rawBehindPaxTar = join(work, 'bad-raw-behind-pax.tar.gz');
    writeCraftedTarGz(rawBehindPaxTar, [
      { name: 'PaxHeaders/f', typeflag: 'x', data: '17 path=safe.txt\n' },
      { name: '../evil.txt', data: 'evil' },
    ]);
    await expect(inspectGzipTarHeaders(rawBehindPaxTar)).rejects.toMatchObject({
      code: 'unsafe_archive',
      exitCode: 2,
    });

    // Non-USTAR (V7) header with non-empty bytes at the USTAR prefix offset cannot hide an
    // absolute `rawName`.
    const v7AbsTar = join(work, 'bad-v7-abs.tar.gz');
    const v7Hdr = Buffer.alloc(512, 0);
    v7Hdr.write('/tmp/v7-abs-escape.txt', 0, 100, 'utf8');
    v7Hdr.write('0000644\0', 100, 8, 'ascii');
    v7Hdr.write('0000000\0', 108, 8, 'ascii');
    v7Hdr.write('0000000\0', 116, 8, 'ascii');
    v7Hdr.write('00000000004\0', 124, 12, 'ascii');
    v7Hdr.write('00000000000\0', 136, 12, 'ascii');
    v7Hdr.fill(0x20, 148, 156);
    v7Hdr.write('0', 156, 1, 'ascii');
    v7Hdr.write('safe', 345, 155, 'utf8');
    let v7Sum = 0;
    for (let i = 0; i < 512; i++) v7Sum += v7Hdr[i]!;
    v7Hdr.write(v7Sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
    writeFileSync(v7AbsTar, gzipSync(Buffer.concat([v7Hdr, padTarBlock(Buffer.from('evil')), Buffer.alloc(1024, 0)])));
    await expect(inspectGzipTarHeaders(v7AbsTar)).rejects.toMatchObject({
      code: 'unsafe_archive',
      exitCode: 2,
    });

    // Chained symlink escape without any valid entrypoint (and reversed order: `sub/b` before
    // `sub/a`) is rejected BEFORE extraction in `inspectGzipTarHeaders`, never reaching `tar` or
    // `resolveSlotEntry`.
    const chainedNoEntryTar = join(work, 'bad-chain-no-entry.tar.gz');
    writeCraftedTarGz(chainedNoEntryTar, [
      { name: 'sub/', typeflag: '5' },
      { name: 'sub/b', typeflag: '2', linkname: 'a/..' },
      { name: 'sub/a', typeflag: '2', linkname: '..' },
    ]);
    await expect(inspectGzipTarHeaders(chainedNoEntryTar)).rejects.toMatchObject({
      code: 'unsafe_archive',
      exitCode: 2,
    });
    await expect(stageSlot(slotsDir, 'a', chainedNoEntryTar)).rejects.toMatchObject({
      code: 'unsafe_archive',
      exitCode: 2,
    });
    expect(existsSync(slotDir(slotsDir, 'a'))).toBe(false);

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

    // Injectable command runner verifies exact CLI args passed (including --env-file and AIO_SLOT_DIR).
    let capturedArgs: string[] = [];
    let capturedEnv: NodeJS.ProcessEnv | undefined;
    const mocked = await runPreflightCheck(slotsDir, 'a', {
      configPath: '/etc/aio/config.json',
      envFile: '/etc/aio/secret/.env.live',
      againstSchema: 3,
      runCommand: async (_cmd, args, opts) => {
        capturedArgs = args;
        capturedEnv = opts?.env;
        return { exitCode: 0, stdout: JSON.stringify({ ok: true, version: '0.2.0', schemaVersion: 2, minReaderVersion: 1 }), stderr: '' };
      },
    });
    expect(mocked.ok).toBe(true);
    expect(capturedArgs).toContain('--config');
    expect(capturedArgs).toContain('/etc/aio/config.json');
    expect(capturedArgs).toContain('--env-file');
    expect(capturedArgs).toContain('/etc/aio/secret/.env.live');
    expect(capturedArgs).toContain('--against-schema');
    expect(capturedArgs).toContain('3');
    expect(capturedEnv?.AIO_SLOT_DIR).toBe(slotDir(slotsDir, 'a'));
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

  it('streams large tarball inspection with bounded memory without holding the decompressed archive in RAM #TS-5', async () => {
    const writeChunk = (stream: NodeJS.WritableStream, buf: Buffer): Promise<void> =>
      new Promise((res, rej) => {
        const ok = stream.write(buf, (err) => (err ? rej(err) : undefined));
        if (ok) res();
        else stream.once('drain', res);
      });

    const work = makeTempDir('aio-large-tar-');
    const slotsDir = makeTempDir('aio-large-slots-');
    const largeTar = join(work, 'large-200mb-trailing-bad.tar.gz');
    const payloadMb = 200;
    const payloadBytes = payloadMb * 1024 * 1024; // 200 MiB uncompressed, compresses to ~200 KiB on disk
    const zeroMb = Buffer.alloc(1024 * 1024, 0);

    const gz = createGzip({ level: 1 });
    const out = createWriteStream(largeTar);
    const done = new Promise<void>((res, rej) => {
      out.once('finish', res);
      out.once('error', rej);
      gz.once('error', rej);
    });
    gz.pipe(out);
    await writeChunk(gz, makeUstarHeader('big-payload.bin', payloadBytes, '0'));
    for (let i = 0; i < payloadMb; i++) {
      await writeChunk(gz, zeroMb);
    }
    // Place an unsafe hardlink AFTER the 200 MiB payload to prove inspection streamed all the way through.
    await writeChunk(gz, makeUstarHeader('evil-hardlink.txt', 0, '1', 'big-payload.bin'));
    await writeChunk(gz, Buffer.alloc(1024, 0));
    gz.end();
    await done;

    const baseArrayBuffers = process.memoryUsage().arrayBuffers;
    let peakDelta = 0;
    const sample = () => {
      const delta = process.memoryUsage().arrayBuffers - baseArrayBuffers;
      if (delta > peakDelta) peakDelta = delta;
    };
    const timer = setInterval(sample, 2);
    try {
      await expect(stageSlot(slotsDir, 'a', largeTar)).rejects.toMatchObject({
        code: 'unsafe_archive',
        exitCode: 2,
      });
      sample();
    } finally {
      clearInterval(timer);
    }
    // Streaming inspection must never buffer the 200 MiB uncompressed tarball in memory
    // (`gunzipSync` would hold >= 200 MiB live; streaming holds only bounded I/O chunks while V8's
    // lazy external-memory GC threshold may keep up to ~64 MiB of unreferenced transient buffers).
    expect(peakDelta).toBeLessThan(96 * 1024 * 1024);

    // Valid large 200 MiB tarball (no trailing unsafe entry) passes streaming inspection cleanly.
    const validLargeTar = join(work, 'large-200mb-valid.tar.gz');
    const gz2 = createGzip({ level: 1 });
    const out2 = createWriteStream(validLargeTar);
    const done2 = new Promise<void>((res, rej) => {
      out2.once('finish', res);
      out2.once('error', rej);
      gz2.once('error', rej);
    });
    gz2.pipe(out2);
    await writeChunk(gz2, makeUstarHeader('big-payload.bin', payloadBytes, '0'));
    for (let i = 0; i < payloadMb; i++) {
      await writeChunk(gz2, zeroMb);
    }
    await writeChunk(gz2, Buffer.alloc(1024, 0));
    gz2.end();
    await done2;
    await expect(inspectGzipTarHeaders(validLargeTar)).resolves.toBeUndefined();

    // PAX extended header (`x`) with traversal path and oversized metadata (> MAX_TAR_META_BYTES) are rejected.
    const paxTar = join(work, 'bad-pax.tar.gz');
    const paxLine = '22 path=../pax-escape\n';
    const paxPayload = Buffer.from(paxLine, 'utf8');
    const paxPad = Buffer.alloc(Math.ceil(paxPayload.length / 512) * 512 - paxPayload.length, 0);
    const gz3 = createGzip({ level: 1 });
    const out3 = createWriteStream(paxTar);
    const done3 = new Promise<void>((res, rej) => {
      out3.once('finish', res);
      out3.once('error', rej);
      gz3.once('error', rej);
    });
    gz3.pipe(out3);
    await writeChunk(gz3, makeUstarHeader('PaxHeaders/file', paxPayload.length, 'x'));
    await writeChunk(gz3, paxPayload);
    await writeChunk(gz3, paxPad);
    await writeChunk(gz3, makeUstarHeader('safe-fallback.txt', 0, '0'));
    await writeChunk(gz3, Buffer.alloc(1024, 0));
    gz3.end();
    await done3;
    await expect(inspectGzipTarHeaders(paxTar)).rejects.toMatchObject({
      code: 'unsafe_archive',
      exitCode: 2,
    });

    const hugeMetaTar = join(work, 'huge-meta.tar.gz');
    const gz4 = createGzip({ level: 1 });
    const out4 = createWriteStream(hugeMetaTar);
    const done4 = new Promise<void>((res, rej) => {
      out4.once('finish', res);
      out4.once('error', rej);
      gz4.once('error', rej);
    });
    gz4.pipe(out4);
    await writeChunk(gz4, makeUstarHeader('LongLink', MAX_TAR_META_BYTES + 1, 'L'));
    await writeChunk(gz4, Buffer.alloc(1024, 0));
    gz4.end();
    await done4;
    await expect(inspectGzipTarHeaders(hugeMetaTar)).rejects.toMatchObject({
      code: 'unsafe_archive',
      exitCode: 2,
    });
  }, 30_000);
});

describe('a slow machine is not a failed update', () => {
  it('a retry of the same archive resumes from the slot an earlier attempt staged, without unpacking again #EU-6', async () => {
    const slotsDir = makeTempDir('aio-resume-slots-');
    const work = makeTempDir('aio-resume-tar-');
    makeFakeReleaseDir(join(work, 'release-0.2.0'), { version: '0.2.0' });
    const tarball = join(work, 'release-0.2.0.tar.gz');
    execFileSync('tar', ['-czf', tarball, '-C', work, 'release-0.2.0']);
    const sha = sha256File(tarball);

    const first = await stageSlot(slotsDir, 'b', tarball, { sha256: sha, now: () => 1_000 });
    // Anything the first attempt left in the slot is still there when the retry is staged from it.
    const marker = join(slotDir(slotsDir, 'b'), 'staged-by-the-first-attempt');
    writeFileSync(marker, '');

    const again = await stageSlot(slotsDir, 'b', tarball, { sha256: sha, now: () => 2_000 });
    expect(existsSync(marker)).toBe(true);
    expect(again).toMatchObject({ version: '0.2.0', sha256: sha, entry: first.entry, stagedAt: 2_000 });
    expect(readSlotMeta(slotsDir, 'b')?.stagedAt).toBe(2_000);

    // Without the digest up front, the archive's own digest finds the staged slot all the same.
    const third = await stageSlot(slotsDir, 'b', tarball, { now: () => 3_000 });
    expect(existsSync(marker)).toBe(true);
    expect(third.stagedAt).toBe(3_000);

    // Another archive is unpacked afresh.
    makeFakeReleaseDir(join(work, 'release-0.3.0'), { version: '0.3.0' });
    const other = join(work, 'release-0.3.0.tar.gz');
    execFileSync('tar', ['-czf', other, '-C', work, 'release-0.3.0']);
    const next = await stageSlot(slotsDir, 'b', other);
    expect(next.version).toBe('0.3.0');
    expect(existsSync(marker)).toBe(false);
  });

  it('a pre-flight check killed at its deadline is check_timeout (the machine was slow), not a failed check #EU-6', async () => {
    const slotsDir = makeTempDir('aio-check-timeout-');
    await stageSlot(slotsDir, 'a', makeFakeReleaseDir(makeTempDir('aio-src-'), { version: '0.2.0' }));
    const res = await runPreflightCheck(slotsDir, 'a', {
      againstSchema: 1,
      timeoutMs: 5_000,
      runCommand: async () => ({ exitCode: 124, stdout: '', stderr: 'command timed out' }),
    });
    expect(res).toMatchObject({ ok: false, exitCode: 124, code: 'check_timeout', version: '0.2.0' });
    expect(res.reason).toContain('5s');
  });
});

describe('a stage leaves nothing behind in the temp dir (aio-keeper-died)', () => {
  // The home host's pod was evicted mid-probation on 2026-12-12: its 256Mi `/tmp` held one Node compile cache per
  // stage, because each stage probes the release where it was unpacked (`.stage.<slot>.<pid>.<rand>/`) and Node
  // keys the cache by path.
  it('the version probe of a stage writes no compile cache, while a run from the slot itself still caches', async () => {
    const saved = { TMPDIR: process.env.TMPDIR, NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE, NODE_DISABLE_COMPILE_CACHE: process.env.NODE_DISABLE_COMPILE_CACHE };
    const tmp = makeTempDir('aio-stage-tmp-');
    const cacheDir = join(tmp, 'node-compile-cache');
    const cacheFiles = (): string[] =>
      existsSync(cacheDir) ? execFileSync('find', [cacheDir, '-type', 'f'], { encoding: 'utf8' }).split('\n').filter(Boolean) : [];
    process.env.TMPDIR = tmp;
    delete process.env.NODE_COMPILE_CACHE;
    delete process.env.NODE_DISABLE_COMPILE_CACHE;
    try {
      const slotsDir = makeTempDir('aio-slots-');
      const makeRelease = (version: string): string => {
        const dir = makeTempDir(`aio-src-${version}-`);
        const dist = join(dir, 'packages', 'daemon', 'dist');
        mkdirSync(dist, { recursive: true });
        // Like the real CLI: enable the cache (in os.tmpdir()), then load the rest.
        writeFileSync(
          join(dist, 'cli.js'),
          `require('node:module').enableCompileCache?.();\nrequire('./lib.js').main(${JSON.stringify(version)});\n`,
        );
        writeFileSync(
          join(dist, 'lib.js'),
          `exports.main = (version) => {\n  if (process.argv[2] === 'host' && process.argv[3] === 'version') {\n    console.log(JSON.stringify({ version, schemaVersion: 1, minReaderVersion: 1 }));\n  }\n};\n`,
        );
        return dir;
      };
      for (const v of ['0.1.0', '0.1.1', '0.1.2']) {
        expect((await stageSlot(slotsDir, 'b', makeRelease(v))).version).toBe(v);
      }
      expect(cacheFiles()).toEqual([]);

      // The same program run from the slot (as `serve` is) does cache: the probe above was really kept out of it.
      execFileSync(process.execPath, [join(slotDir(slotsDir, 'b'), 'packages', 'daemon', 'dist', 'cli.js'), 'host', 'version'], {
        env: { ...process.env, TMPDIR: tmp },
      });
      expect(cacheFiles().length).toBeGreaterThan(0);
    } finally {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});
