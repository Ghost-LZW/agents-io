import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const BUILD_BUNDLE_SCRIPT = join(REPO_ROOT, 'scripts', 'build-exec-bundle.mjs');
const BUILD_EXEC_SCRIPT = join(REPO_ROOT, 'scripts', 'build-exec.mjs');

const WORKSPACE_PKGS = [
  'packages/protocol',
  'packages/keeper',
  'packages/executor',
  'harness/claude-code',
  'harness/codex',
  'harness/jsonl-bridge',
];

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function tmpDir(prefix: string): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(d);
  return d;
}

/** Minimal workspace fixture so build-exec-bundle.mjs runs fast without depending on a prior `pnpm build`. */
function makeMinimalWorkspace(
  root: string,
  opts: {
    withDist?: boolean;
    executorDeps?: Record<string, string>;
    extraPkgs?: Array<{ rel: string; name: string; dependencies?: Record<string, string>; mainJs?: string; indexJs?: string }>;
  } = {},
): void {
  const withDist = opts.withDist !== false;
  for (const rel of WORKSPACE_PKGS) {
    const pkgDir = join(root, rel);
    mkdirSync(pkgDir, { recursive: true });
    const isExec = rel === 'packages/executor';
    writeFileSync(
      join(pkgDir, 'package.json'),
      JSON.stringify({
        name: `@agents-io/${rel.split('/').pop()}`,
        version: '0.1.0',
        type: 'module',
        exports: { '.': './dist/index.js' },
        dependencies: isExec ? (opts.executorDeps ?? {}) : {},
      }) + '\n',
    );
    if (withDist) {
      mkdirSync(join(pkgDir, 'dist'), { recursive: true });
      writeFileSync(join(pkgDir, 'dist', 'index.js'), 'export {};\n');
      if (isExec) {
        writeFileSync(join(pkgDir, 'dist', 'main.js'), 'console.log("ok");\n');
      }
    }
  }
  for (const extra of opts.extraPkgs ?? []) {
    const pkgDir = join(root, extra.rel);
    mkdirSync(pkgDir, { recursive: true });
    writeFileSync(
      join(pkgDir, 'package.json'),
      JSON.stringify({
        name: extra.name,
        version: '0.1.0',
        type: 'module',
        exports: { '.': './dist/index.js' },
        dependencies: extra.dependencies ?? {},
      }) + '\n',
    );
    if (withDist) {
      mkdirSync(join(pkgDir, 'dist'), { recursive: true });
      writeFileSync(join(pkgDir, 'dist', 'index.js'), extra.indexJs ?? 'export {};\n');
      if (extra.mainJs !== undefined) {
        writeFileSync(join(pkgDir, 'dist', 'main.js'), extra.mainJs);
      }
    }
  }
}

describe('build scripts main-entry guard through symlinked paths', () => {
  it('scripts/build-exec-bundle.mjs executes and writes a non-empty bundle when invoked via a symlinked directory or file', () => {
    const base = tmpDir('aio-bundle-symlink-');
    const fixtureRoot = join(base, 'fixture');
    makeMinimalWorkspace(fixtureRoot, { withDist: true });

    const repoLink = join(base, 'repo-link');
    symlinkSync(realpathSync(REPO_ROOT), repoLink);
    const scriptLink = join(base, 'build-exec-bundle-link.mjs');
    symlinkSync(realpathSync(BUILD_BUNDLE_SCRIPT), scriptLink);

    // 1. Invoked through a symlinked directory path (like /tmp -> /private/tmp on macOS).
    const out1 = join(base, 'out-dir-link');
    const r1 = spawnSync(
      process.execPath,
      [join(repoLink, 'scripts', 'build-exec-bundle.mjs'), '--root', fixtureRoot, '--out', out1, '--version', '1.2.3', '--skip-smoke'],
      { encoding: 'utf8' },
    );
    expect(r1.status, r1.stderr).toBe(0);
    const tar1 = join(out1, 'aio-exec-portable-1.2.3.tar.gz');
    const sha1 = `${tar1}.sha256`;
    expect(existsSync(tar1)).toBe(true);
    expect(statSync(tar1).size).toBeGreaterThan(0);
    expect(existsSync(sha1)).toBe(true);
    expect(r1.stdout).toContain('aio-exec-portable-1.2.3.tar.gz');

    // 2. Invoked through a direct file symlink.
    const out2 = join(base, 'out-file-link');
    const r2 = spawnSync(
      process.execPath,
      [scriptLink, '--root', fixtureRoot, '--out', out2, '--version', '1.2.4', '--skip-smoke'],
      { encoding: 'utf8' },
    );
    expect(r2.status, r2.stderr).toBe(0);
    const tar2 = join(out2, 'aio-exec-portable-1.2.4.tar.gz');
    expect(existsSync(tar2)).toBe(true);
    expect(statSync(tar2).size).toBeGreaterThan(0);

    // 3. Invoked with --preserve-symlinks-main through a symlinked path.
    const r3 = spawnSync(
      process.execPath,
      ['--preserve-symlinks-main', scriptLink, '--help'],
      { encoding: 'utf8' },
    );
    expect(r3.status, r3.stderr).toBe(0);
    expect(r3.stdout).toContain('usage: node scripts/build-exec-bundle.mjs');
  });

  it('scripts/build-exec-bundle.mjs fails non-zero when no bundle can be produced (even through a symlinked path)', () => {
    const base = tmpDir('aio-bundle-fail-');
    const fixtureRoot = join(base, 'fixture-no-dist');
    makeMinimalWorkspace(fixtureRoot, { withDist: false });
    const repoLink = join(base, 'repo-link');
    symlinkSync(realpathSync(REPO_ROOT), repoLink);
    const out = join(base, 'out');

    const r = spawnSync(
      process.execPath,
      [join(repoLink, 'scripts', 'build-exec-bundle.mjs'), '--root', fixtureRoot, '--out', out, '--version', '1.2.5'],
      { encoding: 'utf8' },
    );
    expect(r.status).not.toBe(0);
    expect(r.stderr).toContain('is missing');
    expect(existsSync(join(out, 'aio-exec-portable-1.2.5.tar.gz'))).toBe(false);
  });

  it('scripts/build-exec.mjs executes through a symlinked path and fails on empty --targets', () => {
    const base = tmpDir('aio-build-exec-symlink-');
    const repoLink = join(base, 'repo-link');
    symlinkSync(realpathSync(REPO_ROOT), repoLink);
    const scriptLink = join(base, 'build-exec-link.mjs');
    symlinkSync(realpathSync(BUILD_EXEC_SCRIPT), scriptLink);

    const helpRun = spawnSync(process.execPath, [join(repoLink, 'scripts', 'build-exec.mjs'), '--help'], { encoding: 'utf8' });
    expect(helpRun.status, helpRun.stderr).toBe(0);
    expect(helpRun.stdout).toContain('usage: node scripts/build-exec.mjs');

    const emptyTargets = spawnSync(process.execPath, [scriptLink, '--targets', ''], { encoding: 'utf8' });
    expect(emptyTargets.status).not.toBe(0);
    expect(emptyTargets.stderr).toContain('no targets selected');
  });

  it('derives workspace:* dependencies transitively and fails when bundled dist imports an unbundled @agents-io/* package #EU-1', () => {
    const base = tmpDir('aio-bundle-deps-');
    const fixtureRoot = join(base, 'fixture');
    mkdirSync(fixtureRoot, { recursive: true });
    writeFileSync(join(fixtureRoot, 'pnpm-workspace.yaml'), 'packages:\n  - packages/*\n  - harness/*\n');
    makeMinimalWorkspace(fixtureRoot, {
      withDist: true,
      executorDeps: {
        '@agents-io/protocol': 'workspace:*',
        '@agents-io/harness-extra': 'workspace:*',
      },
      extraPkgs: [
        {
          rel: 'harness/extra',
          name: '@agents-io/harness-extra',
          dependencies: { '@agents-io/helper-trans': 'workspace:*' },
          indexJs: "import '@agents-io/helper-trans';\nexport const ok = true;\n",
        },
        {
          rel: 'packages/helper-trans',
          name: '@agents-io/helper-trans',
          dependencies: {},
          indexJs: 'export const helper = 1;\n',
        },
        {
          rel: 'packages/unused-pkg',
          name: '@agents-io/unused-pkg',
          dependencies: {},
          indexJs: 'export const unused = 1;\n',
        },
      ],
    });
    // Executor dist dynamically imports the newly added workspace package.
    writeFileSync(
      join(fixtureRoot, 'packages', 'executor', 'dist', 'main.js'),
      "export async function load() { return import('@agents-io/harness-extra'); }\n",
    );

    const out = join(base, 'out');
    const okRun = spawnSync(
      process.execPath,
      [BUILD_BUNDLE_SCRIPT, '--root', fixtureRoot, '--out', out, '--version', '1.3.0', '--skip-smoke'],
      { encoding: 'utf8' },
    );
    expect(okRun.status, okRun.stderr).toBe(0);
    const tarPath = join(out, 'aio-exec-portable-1.3.0.tar.gz');
    const list = spawnSync('tar', ['-tzf', tarPath], { encoding: 'utf8' });
    expect(list.status).toBe(0);
    expect(list.stdout).toContain('harness/extra/dist/index.js');
    expect(list.stdout).toContain('node_modules/@agents-io/harness-extra');
    expect(list.stdout).toContain('packages/helper-trans/dist/index.js');
    expect(list.stdout).toContain('node_modules/@agents-io/helper-trans');
    expect(list.stdout).not.toContain('unused-pkg');

    // Now import an undeclared `@agents-io/*` package -> bundle self-check MUST fail non-zero!
    writeFileSync(
      join(fixtureRoot, 'packages', 'executor', 'dist', 'main.js'),
      "export async function load() { return import('@agents-io/unused-pkg'); }\n",
    );
    const badRun = spawnSync(
      process.execPath,
      [BUILD_BUNDLE_SCRIPT, '--root', fixtureRoot, '--out', out, '--version', '1.3.1', '--skip-smoke'],
      { encoding: 'utf8' },
    );
    expect(badRun.status).not.toBe(0);
    expect(badRun.stderr).toContain('@agents-io/unused-pkg');
    expect(existsSync(join(out, 'aio-exec-portable-1.3.1.tar.gz'))).toBe(false);
  });
});
