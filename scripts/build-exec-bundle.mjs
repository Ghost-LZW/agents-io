#!/usr/bin/env node
// Builds a platform-independent portable JS tarball of `@agents-io/executor`
// (docs/design/executor-update/README.md §2.2; INVARIANTS EU-1):
// - Zero native `.node` addons (excludes `ws` optional peers `bufferutil` / `utf-8-validate`
//   and `@anthropic-ai/claude-agent-sdk-*` optional platform binaries).
// - Relative symlinks under `node_modules/@agents-io/*` pointing to `../../packages/*` and
//   `../../harness/*` so Node.js >=24 resolves bare `@agents-io/*` specifiers standalone outside
//   any monorepo.
//
// Usage:
//   node scripts/build-exec-bundle.mjs [--out <dir>] [--version <semver>] [--root <dir>]
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

function realPath(p) {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
}

const DEFAULT_ROOT = resolve(dirname(realPath(fileURLToPath(import.meta.url))), '..');
const RELEASE_VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

const WORKSPACE_PACKAGES = [
  { name: '@agents-io/protocol', rel: 'packages/protocol', symlinkTarget: '../../packages/protocol' },
  { name: '@agents-io/keeper', rel: 'packages/keeper', symlinkTarget: '../../packages/keeper' },
  { name: '@agents-io/executor', rel: 'packages/executor', symlinkTarget: '../../packages/executor' },
  { name: '@agents-io/harness-claude-code', rel: 'harness/claude-code', symlinkTarget: '../../harness/claude-code' },
  { name: '@agents-io/harness-codex', rel: 'harness/codex', symlinkTarget: '../../harness/codex' },
  { name: '@agents-io/harness-jsonl-bridge', rel: 'harness/jsonl-bridge', symlinkTarget: '../../harness/jsonl-bridge' },
];

const EXCLUDED_EXACT = new Set(['bufferutil', 'utf-8-validate']);

function isExcludedExternalPkg(name) {
  return (
    name.startsWith('@agents-io/') ||
    EXCLUDED_EXACT.has(name) ||
    name.startsWith('@anthropic-ai/claude-agent-sdk-')
  );
}

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

function sha256File(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function shouldSkipRuntimeAsset(fileName) {
  return (
    fileName.endsWith('.d.ts') ||
    fileName.endsWith('.d.mts') ||
    fileName.endsWith('.d.cts') ||
    fileName.endsWith('.map')
  );
}

function copyTreeFiltered(srcDir, destDir, opts = {}) {
  const skipNodeModules = opts.skipNodeModules !== false;
  const skipTypesAndMaps = opts.skipTypesAndMaps === true;
  mkdirSync(destDir, { recursive: true, mode: 0o755 });
  for (const entry of readdirSync(srcDir)) {
    if (skipNodeModules && entry === 'node_modules') continue;
    if (entry === '.git' || entry === '.DS_Store') continue;
    const srcPath = join(srcDir, entry);
    const destPath = join(destDir, entry);
    const st = statSync(srcPath);
    if (st.isDirectory()) {
      copyTreeFiltered(srcPath, destPath, opts);
    } else if (st.isFile()) {
      if (entry.endsWith('.node')) {
        throw new Error(`refusing native addon (.node) in portable executor bundle: ${srcPath}`);
      }
      if (skipTypesAndMaps && shouldSkipRuntimeAsset(entry)) continue;
      copyFileSync(srcPath, destPath);
      if ((st.mode & 0o111) !== 0) {
        try {
          chmodSync(destPath, 0o755);
        } catch {
          // Ignore on unsupported filesystems.
        }
      }
    }
  }
}

function resolveDepDir(fromDir, name) {
  let cur = resolve(fromDir);
  for (;;) {
    const candidate = join(cur, 'node_modules', ...name.split('/'));
    if (existsSync(join(candidate, 'package.json'))) {
      return realpathSync(candidate);
    }
    const parent = dirname(cur);
    if (parent === cur) return null;
    cur = parent;
  }
}

function collectExternalDeps(root) {
  const topLevel = new Map(); // name -> { realDir, destRel }
  const nested = []; // { parentRealDir, name, realDir }
  const visitedRealDirs = new Map(); // realDir -> { name, destRel }
  const queue = [];

  const enqueue = (fromRealDir, depName, required) => {
    if (isExcludedExternalPkg(depName)) return;
    const resolved = resolveDepDir(fromRealDir, depName);
    if (!resolved) {
      if (required) {
        throw new Error(`missing runtime dependency "${depName}" required from ${fromRealDir}`);
      }
      return;
    }

    const existingForReal = visitedRealDirs.get(resolved);
    if (existingForReal) return;

    const existingTop = topLevel.get(depName);
    if (!existingTop) {
      const destRel = join('node_modules', ...depName.split('/'));
      topLevel.set(depName, { realDir: resolved, destRel });
      visitedRealDirs.set(resolved, { name: depName, destRel });
      queue.push({ realDir: resolved, destRel });
      return;
    }

    if (existingTop.realDir !== resolved) {
      const parentInfo = visitedRealDirs.get(fromRealDir);
      if (!parentInfo) {
        throw new Error(`version collision for "${depName}" from unmapped parent ${fromRealDir}`);
      }
      const destRel = join(parentInfo.destRel, 'node_modules', ...depName.split('/'));
      nested.push({ realDir: resolved, destRel });
      visitedRealDirs.set(resolved, { name: depName, destRel });
      queue.push({ realDir: resolved, destRel });
    }
  };

  for (const pkg of WORKSPACE_PACKAGES) {
    const pkgDir = realpathSync(join(root, pkg.rel));
    const pj = readJson(join(pkgDir, 'package.json'));
    for (const dep of Object.keys(pj.dependencies ?? {})) {
      enqueue(pkgDir, dep, true);
    }
  }

  while (queue.length > 0) {
    const item = queue.shift();
    const pj = readJson(join(item.realDir, 'package.json'));
    for (const dep of Object.keys(pj.dependencies ?? {})) {
      enqueue(item.realDir, dep, true);
    }
    for (const peer of Object.keys(pj.peerDependencies ?? {})) {
      const optionalPeer = pj.peerDependenciesMeta?.[peer]?.optional === true;
      enqueue(item.realDir, peer, !optionalPeer);
    }
  }

  return [...topLevel.values(), ...nested];
}

function resolveVersion(root, explicitVersion) {
  if (explicitVersion) {
    const v = explicitVersion.trim();
    if (!RELEASE_VERSION_RE.test(v)) {
      throw new Error(`invalid --version ${JSON.stringify(explicitVersion)}: expected SemVer`);
    }
    return v;
  }
  const releaseFile = join(root, 'release.json');
  if (existsSync(releaseFile)) {
    const parsed = readJson(releaseFile);
    if (typeof parsed.version === 'string' && RELEASE_VERSION_RE.test(parsed.version.trim())) {
      return parsed.version.trim();
    }
  }
  const execPkg = readJson(join(root, 'packages', 'executor', 'package.json'));
  if (typeof execPkg.version === 'string' && RELEASE_VERSION_RE.test(execPkg.version.trim())) {
    return execPkg.version.trim();
  }
  return '0.1.0';
}

export async function buildExecBundle(opts = {}) {
  const root = resolve(opts.root ?? DEFAULT_ROOT);
  const outDir = resolve(opts.outDir ?? join(root, 'dist-exec'));
  const version = resolveVersion(root, opts.version);

  for (const pkg of WORKSPACE_PACKAGES) {
    const pkgRoot = join(root, pkg.rel);
    if (!existsSync(join(pkgRoot, 'package.json')) || !existsSync(join(pkgRoot, 'dist'))) {
      throw new Error(`${pkg.rel}/dist is missing: run \`pnpm build\` first`);
    }
  }
  if (!existsSync(join(root, 'packages', 'executor', 'dist', 'main.js'))) {
    throw new Error('packages/executor/dist/main.js is missing: run `pnpm build` first');
  }

  mkdirSync(outDir, { recursive: true });
  const stageDir = mkdtempSync(join(outDir, '.portable-stage-'));
  const tarballName = `aio-exec-portable-${version}.tar.gz`;
  const tarballPath = join(outDir, tarballName);
  const tmpTarball = join(outDir, `.${tarballName}.tmp-${process.pid}`);
  const sha256Path = `${tarballPath}.sha256`;

  try {
    writeFileSync(
      join(stageDir, 'release.json'),
      JSON.stringify(
        {
          version,
          format: 'portable-js',
          node: '>=24',
          entry: 'packages/executor/dist/main.js',
        },
        null,
        2,
      ) + '\n',
      { mode: 0o644 },
    );

    writeFileSync(
      join(stageDir, 'package.json'),
      JSON.stringify(
        {
          name: 'aio-exec-portable',
          version,
          type: 'module',
          private: true,
        },
        null,
        2,
      ) + '\n',
      { mode: 0o644 },
    );

    for (const pkg of WORKSPACE_PACKAGES) {
      const srcPkg = join(root, pkg.rel);
      const destPkg = join(stageDir, pkg.rel);
      mkdirSync(destPkg, { recursive: true, mode: 0o755 });
      copyFileSync(join(srcPkg, 'package.json'), join(destPkg, 'package.json'));
      copyTreeFiltered(join(srcPkg, 'dist'), join(destPkg, 'dist'), {
        skipNodeModules: true,
        skipTypesAndMaps: true,
      });
    }

    const agentsIoNmDir = join(stageDir, 'node_modules', '@agents-io');
    mkdirSync(agentsIoNmDir, { recursive: true, mode: 0o755 });
    for (const pkg of WORKSPACE_PACKAGES) {
      const linkName = pkg.name.replace(/^@agents-io\//, '');
      symlinkSync(pkg.symlinkTarget, join(agentsIoNmDir, linkName));
    }

    const externalDeps = collectExternalDeps(root);
    for (const dep of externalDeps) {
      copyTreeFiltered(dep.realDir, join(stageDir, dep.destRel), {
        skipNodeModules: true,
        skipTypesAndMaps: true,
      });
    }

    const pack = spawnSync('tar', ['-C', stageDir, '-czf', tmpTarball, '.'], {
      encoding: 'utf8',
      env: { ...process.env, COPYFILE_DISABLE: '1' },
    });
    if (pack.error) throw pack.error;
    if (pack.status !== 0) {
      throw new Error(`tar pack failed (${pack.status}): ${(pack.stderr || pack.stdout).trim()}`);
    }

    const list = spawnSync('tar', ['-tzf', tmpTarball], {
      encoding: 'utf8',
      maxBuffer: 16 * 1024 * 1024,
    });
    if (list.error) throw list.error;
    if (list.status !== 0) {
      throw new Error(`tar verify failed (${list.status}): ${(list.stderr || list.stdout).trim()}`);
    }
    const entries = list.stdout
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    if (entries.length === 0) {
      throw new Error(`portable tarball is empty: ${tmpTarball}`);
    }
    const nativeEntries = entries.filter((l) => l.endsWith('.node'));
    if (nativeEntries.length > 0) {
      throw new Error(`portable tarball contains native .node files: ${nativeEntries.join(', ')}`);
    }

    renameSync(tmpTarball, tarballPath);
    if (!existsSync(tarballPath)) {
      throw new Error(`portable tarball was not written: ${tarballPath}`);
    }
    const size = statSync(tarballPath).size;
    if (size <= 0) {
      throw new Error(`portable tarball is empty: ${tarballPath}`);
    }
    const sha256 = sha256File(tarballPath);
    writeFileSync(sha256Path, `${sha256}  ${tarballName}\n`, { mode: 0o644 });
    if (!existsSync(sha256Path) || statSync(sha256Path).size <= 0) {
      throw new Error(`portable tarball sha256 was not written: ${sha256Path}`);
    }

    return { tarballPath, sha256Path, sha256, version, size };
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
    rmSync(tmpTarball, { force: true });
  }
}

async function cli() {
  const { values } = parseArgs({
    options: {
      out: { type: 'string' },
      version: { type: 'string' },
      root: { type: 'string' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) {
    process.stdout.write(
      'usage: node scripts/build-exec-bundle.mjs [--out <dir>] [--version <semver>] [--root <dir>]\n',
    );
    return;
  }
  const res = await buildExecBundle({
    ...(values.out ? { outDir: values.out } : {}),
    ...(values.version ? { version: values.version } : {}),
    ...(values.root ? { root: values.root } : {}),
  });
  if (!res?.tarballPath || !existsSync(res.tarballPath) || res.size <= 0) {
    throw new Error('no portable executor bundle was produced');
  }
  process.stdout.write(
    `${res.sha256}  ${res.tarballPath} (${res.size} bytes, v${res.version})\n`,
  );
}

if (process.argv[1] && realPath(process.argv[1]) === realPath(fileURLToPath(import.meta.url))) {
  cli().catch((err) => {
    process.stderr.write(`build-exec-bundle: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exit(1);
  });
}
