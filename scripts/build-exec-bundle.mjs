#!/usr/bin/env node
// Builds a platform-independent portable JS tarball of `@agents-io/executor`
// (docs/design/executor-update/README.md §2.2; INVARIANTS EU-1):
// - Derives workspace packages transitively from `@agents-io/executor`'s `workspace:*` dependencies.
// - Zero native `.node` addons (excludes `ws` optional peers `bufferutil` / `utf-8-validate`
//   and `@anthropic-ai/claude-agent-sdk-*` optional platform binaries).
// - Relative symlinks under `node_modules/@agents-io/*` pointing to `../../packages/*` and
//   `../../harness/*` so Node.js >=24 resolves bare `@agents-io/*` specifiers standalone outside
//   any monorepo.
// - Self-verifies the packed tarball in an isolated directory outside the monorepo.
//
// Usage:
//   node scripts/build-exec-bundle.mjs [--out <dir>] [--version <semver>] [--root <dir>] [--skip-smoke]
//   node scripts/build-exec-bundle.mjs --verify <tarball>
import { execFile } from 'node:child_process';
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
import { tmpdir } from 'node:os';
import { dirname, join, posix, relative, resolve } from 'node:path';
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
const ENTRY_PKG_NAME = '@agents-io/executor';
const ENTRY_REL = 'packages/executor/dist/main.js';
const FALLBACK_WORKSPACE_PATTERNS = ['packages/*', 'harness/*', 'channel/*', 'plugin/*'];
const EXCLUDED_EXACT = new Set(['bufferutil', 'utf-8-validate']);
const PLATFORM_SUFFIX_RE = /-(?:darwin|linux|win32)-(?:arm64|x64|ia32|universal)(?:-musl)?$/;

function isExcludedExternalPkg(name, workspaceNames) {
  return (
    workspaceNames.has(name) ||
    name.startsWith('@agents-io/') ||
    EXCLUDED_EXACT.has(name) ||
    name.startsWith('@anthropic-ai/claude-agent-sdk-') ||
    PLATFORM_SUFFIX_RE.test(name)
  );
}

function readJson(path) {
  return JSON.parse(readFileSync(path, 'utf8'));
}

function isDir(p) {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function isRegularFile(p) {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

function parseWorkspacePatterns(root) {
  const wsFile = join(root, 'pnpm-workspace.yaml');
  if (!isRegularFile(wsFile)) return FALLBACK_WORKSPACE_PATTERNS;
  const lines = readFileSync(wsFile, 'utf8').split(/\r?\n/);
  const patterns = [];
  let inPackages = false;
  for (const rawLine of lines) {
    const line = rawLine.replace(/#.*$/, '');
    if (!inPackages) {
      if (/^\s*packages\s*:\s*$/.test(line)) {
        inPackages = true;
      }
      continue;
    }
    if (/^\S/.test(line)) break;
    const item = /^\s*-\s*(.+?)\s*$/.exec(line);
    if (!item) continue;
    const val = item[1].replace(/^['"]|['"]$/g, '').trim();
    if (val && !val.startsWith('!')) patterns.push(val);
  }
  return patterns.length > 0 ? patterns : FALLBACK_WORKSPACE_PATTERNS;
}

function toPosixRel(from, to) {
  return relative(from, to).split('\\').join('/');
}

function catalogWorkspacePackages(root) {
  const catalog = new Map();
  const patterns = parseWorkspacePatterns(root);
  const candidateRels = new Set();

  for (const rawPattern of patterns) {
    const pattern = rawPattern.replace(/\/+$/, '');
    if (pattern.endsWith('/*')) {
      const parentRel = pattern.slice(0, -2);
      const parentDir = join(root, parentRel);
      if (!isDir(parentDir)) continue;
      for (const entry of readdirSync(parentDir)) {
        if (entry.startsWith('.') || entry === 'node_modules') continue;
        const rel = parentRel ? `${parentRel}/${entry}` : entry;
        if (isRegularFile(join(root, rel, 'package.json'))) {
          candidateRels.add(rel);
        }
      }
    } else if (!pattern.includes('*')) {
      if (isRegularFile(join(root, pattern, 'package.json'))) {
        candidateRels.add(pattern);
      }
    }
  }

  for (const rel of [...candidateRels].sort()) {
    const pkgDir = join(root, rel);
    let pj;
    try {
      pj = readJson(join(pkgDir, 'package.json'));
    } catch {
      continue;
    }
    if (typeof pj.name !== 'string' || !pj.name.trim()) continue;
    const name = pj.name.trim();
    const linkDirPosix = posix.dirname(posix.join('node_modules', ...name.split('/')));
    const symlinkTarget = posix.relative(linkDirPosix, rel);
    catalog.set(name, { name, rel, symlinkTarget, pkgJson: pj });
  }
  return catalog;
}

/**
 * Derive the exact set of workspace packages required by `@agents-io/executor`
 * by walking `workspace:*` dependencies transitively from `package.json` files.
 */
export function discoverWorkspacePackages(root) {
  const resolvedRoot = resolve(root);
  const catalog = catalogWorkspacePackages(resolvedRoot);
  if (!catalog.has(ENTRY_PKG_NAME)) {
    throw new Error(`missing workspace package "${ENTRY_PKG_NAME}" under ${resolvedRoot}`);
  }

  const ordered = [];
  const seen = new Set();
  const queue = [ENTRY_PKG_NAME];

  while (queue.length > 0) {
    const pkgName = queue.shift();
    if (seen.has(pkgName)) continue;
    const pkg = catalog.get(pkgName);
    if (!pkg) {
      throw new Error(`missing workspace package "${pkgName}" required by ${ENTRY_PKG_NAME}`);
    }
    seen.add(pkgName);
    ordered.push({ name: pkg.name, rel: pkg.rel, symlinkTarget: pkg.symlinkTarget });
    const deps = pkg.pkgJson.dependencies ?? {};
    for (const [depName, depSpec] of Object.entries(deps).sort(([a], [b]) => a.localeCompare(b))) {
      if (typeof depSpec === 'string' && depSpec.startsWith('workspace:')) {
        if (!catalog.has(depName)) {
          throw new Error(`missing workspace package "${depName}" required by "${pkg.name}" (${pkg.rel}/package.json)`);
        }
        if (!seen.has(depName)) queue.push(depName);
      }
    }
  }

  return ordered;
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

function collectExternalDeps(root, workspacePackages) {
  const workspaceNames = new Set(workspacePackages.map((p) => p.name));
  const topLevel = new Map(); // name -> { realDir, destRel }
  const nested = []; // { realDir, destRel }
  const visitedRealDirs = new Map(); // realDir -> { name, destRel }
  const queue = [];

  for (const pkg of workspacePackages) {
    const pkgDir = realpathSync(join(root, pkg.rel));
    visitedRealDirs.set(pkgDir, { name: pkg.name, destRel: pkg.rel });
  }

  const enqueue = (fromRealDir, depName, required) => {
    if (isExcludedExternalPkg(depName, workspaceNames)) return;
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

  for (const pkg of workspacePackages) {
    const pkgDir = realpathSync(join(root, pkg.rel));
    const pj = readJson(join(pkgDir, 'package.json'));
    for (const [dep, spec] of Object.entries(pj.dependencies ?? {})) {
      if (typeof spec === 'string' && spec.startsWith('workspace:')) continue;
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

function walkBundledDistJsFiles(bundleRoot) {
  const files = [];
  const visit = (dir, inDist) => {
    for (const entry of readdirSync(dir)) {
      if (entry === 'node_modules' || entry === '.git') continue;
      const full = join(dir, entry);
      const st = statSync(full);
      if (st.isDirectory()) {
        visit(full, inDist || entry === 'dist');
      } else if (inDist && st.isFile() && /\.(?:js|mjs|cjs)$/.test(entry)) {
        files.push(full);
      }
    }
  };
  visit(bundleRoot, false);
  files.sort();
  return files;
}

function stripJsComments(src) {
  let out = '';
  let i = 0;
  const n = src.length;
  while (i < n) {
    const ch = src[i];
    const next = src[i + 1];
    if (ch === "'" || ch === '"' || ch === '`') {
      const q = ch;
      out += ch;
      i += 1;
      while (i < n) {
        const c = src[i];
        out += c;
        if (c === '\\' && i + 1 < n) {
          out += src[i + 1];
          i += 2;
          continue;
        }
        i += 1;
        if (c === q) break;
      }
      continue;
    }
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < n && src[i] !== '\n') i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < n && !(src[i] === '*' && src[i + 1] === '/')) i += 1;
      i += 2;
      continue;
    }
    out += ch;
    i += 1;
  }
  return out;
}

const AGENTS_IO_SPEC_PATTERNS = [
  /\b(?:import|export)\s+(?:[^'"]*?\s+from\s+)?['"](@agents-io\/[^'"]+)['"]/g,
  /\bimport\s*\(\s*['"](@agents-io\/[^'"]+)['"]\s*\)/g,
  /\brequire\s*\(\s*['"](@agents-io\/[^'"]+)['"]\s*\)/g,
];

function extractAgentsIoSpecifiers(jsSource) {
  const cleaned = stripJsComments(jsSource);
  const found = new Set();
  for (const re of AGENTS_IO_SPEC_PATTERNS) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(cleaned)) !== null) {
      found.add(m[1]);
    }
  }
  return [...found].sort();
}

/**
 * Extract `tarballPath` into an isolated temp directory outside the monorepo and prove:
 * 1. Every `@agents-io/*` specifier imported (static or dynamic) by any bundled `dist` file
 *    resolves inside the extracted bundle via Node's ESM resolver.
 * 2. Unless `opts.skipSmoke` is true, an `aio` symlink to `packages/executor/dist/main.js`
 *    runs `skill status --json`, `exec check --json`, and `exec version --json` with exit 0.
 */
function runCmdAsync(cmd, args, opts = {}) {
  return new Promise((resolveRun, rejectRun) => {
    execFile(
      cmd,
      args,
      {
        cwd: opts.cwd,
        env: opts.env,
        encoding: 'utf8',
        maxBuffer: opts.maxBuffer ?? 16 * 1024 * 1024,
        timeout: opts.timeout,
      },
      (err, stdout, stderr) => {
        if (!err) {
          resolveRun({ status: 0, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
          return;
        }
        if (typeof err.code === 'number') {
          resolveRun({ status: err.code, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
          return;
        }
        rejectRun(err);
      },
    );
  });
}

export async function verifyExecBundle(tarballPath, opts = {}) {
  const absTarball = resolve(tarballPath);
  if (!isRegularFile(absTarball)) {
    throw new Error(`portable tarball does not exist: ${absTarball}`);
  }
  const verifyBase = mkdtempSync(join(tmpdir(), 'aio-exec-bundle-verify-'));
  try {
    const extDir = join(verifyBase, 'bundle');
    mkdirSync(extDir, { recursive: true, mode: 0o755 });
    const extract = await runCmdAsync('tar', ['-xzf', absTarball, '-C', extDir]);
    if (extract.status !== 0) {
      throw new Error(`tar extract failed (${extract.status}): ${(extract.stderr || extract.stdout).trim()}`);
    }

    const distFiles = walkBundledDistJsFiles(extDir);
    const checks = [];
    for (const filePath of distFiles) {
      const specs = extractAgentsIoSpecifiers(readFileSync(filePath, 'utf8'));
      for (const spec of specs) {
        checks.push({ file: filePath, spec });
      }
    }

    if (checks.length > 0) {
      const resolverScript = [
        "import { pathToFileURL } from 'node:url';",
        'const checks = JSON.parse(process.argv[1]);',
        'const missing = [];',
        'for (const { file, spec } of checks) {',
        '  try {',
        '    import.meta.resolve(spec, pathToFileURL(file).href);',
        '  } catch (err) {',
        '    missing.push(`${spec} imported from ${file}: ${err instanceof Error ? err.message : String(err)}`);',
        '  }',
        '}',
        'if (missing.length > 0) {',
        "  process.stderr.write(missing.join('\\n') + '\\n');",
        '  process.exit(1);',
        '}',
      ].join('\n');
      const resolveRes = await runCmdAsync(
        process.execPath,
        ['--experimental-import-meta-resolve', '--input-type=module', '-e', resolverScript, JSON.stringify(checks)],
        { cwd: extDir },
      );
      if (resolveRes.status !== 0) {
        throw new Error(
          `unresolved @agents-io/* import(s) in extracted bundle:\n${(resolveRes.stderr || resolveRes.stdout).trim()}`,
        );
      }
    }

    if (opts.skipSmoke === true) {
      return { checkedImports: checks.length, smokeRan: false };
    }

    const entry = join(extDir, ENTRY_REL);
    if (!isRegularFile(entry)) {
      throw new Error(`extracted bundle is missing ${ENTRY_REL}`);
    }
    const binDir = join(verifyBase, 'bin');
    const homeDir = join(verifyBase, 'home');
    const stateDir = join(verifyBase, 'state');
    const xdgState = join(verifyBase, 'xdg-state');
    const xdgConfig = join(verifyBase, 'xdg-config');
    mkdirSync(binDir, { recursive: true, mode: 0o755 });
    mkdirSync(homeDir, { recursive: true, mode: 0o755 });
    mkdirSync(stateDir, { recursive: true, mode: 0o700 });
    mkdirSync(xdgState, { recursive: true, mode: 0o755 });
    mkdirSync(xdgConfig, { recursive: true, mode: 0o755 });

    const aioLink = join(binDir, 'aio');
    symlinkSync(entry, aioLink);

    const cfgPath = join(verifyBase, 'config.json');
    writeFileSync(cfgPath, JSON.stringify({ hosts: {}, harnesses: {}, observe: { enabled: false } }) + '\n', {
      mode: 0o600,
    });

    const cleanEnv = {
      PATH: `${binDir}:${dirname(process.execPath)}:/usr/bin:/bin`,
      HOME: homeDir,
      XDG_STATE_HOME: xdgState,
      XDG_CONFIG_HOME: xdgConfig,
      TMPDIR: verifyBase,
    };

    const runAio = async (label, args) => {
      let r;
      try {
        r = await runCmdAsync(aioLink, args, { cwd: verifyBase, env: cleanEnv, timeout: 60_000 });
      } catch (err) {
        throw new Error(`bundle smoke ${label} failed to exec: ${err instanceof Error ? err.message : String(err)}`);
      }
      if (r.status !== 0) {
        throw new Error(
          `bundle smoke \`aio ${args.join(' ')}\` failed (exit ${r.status}): ${(r.stderr || r.stdout).trim()}`,
        );
      }
      let parsed;
      try {
        parsed = JSON.parse(r.stdout);
      } catch (err) {
        throw new Error(
          `bundle smoke \`aio ${args.join(' ')}\` produced invalid JSON: ${(err instanceof Error ? err.message : String(err))}\nstdout: ${r.stdout}`,
        );
      }
      return parsed;
    };

    const [skillJson, checkJson, versionJson] = await Promise.all([
      runAio('skill status', ['skill', 'status', '--json']),
      runAio('exec check', ['exec', 'check', '--config', cfgPath, '--state', stateDir, '--json']),
      runAio('exec version', ['exec', 'version', '--json']),
    ]);
    if (!skillJson || !Array.isArray(skillJson.targets)) {
      throw new Error(`bundle smoke \`aio skill status --json\` missing targets array`);
    }
    if (!checkJson || checkJson.ok !== true) {
      throw new Error(`bundle smoke \`aio exec check --json\` returned ok=${String(checkJson?.ok)}`);
    }
    const releaseMeta = readJson(join(extDir, 'release.json'));
    if (!versionJson || versionJson.version !== releaseMeta.version) {
      throw new Error(
        `bundle smoke \`aio exec version --json\` version mismatch: got ${JSON.stringify(versionJson?.version)}, expected ${JSON.stringify(releaseMeta.version)}`,
      );
    }

    return {
      checkedImports: checks.length,
      smokeRan: true,
      version: versionJson.version,
    };
  } finally {
    rmSync(verifyBase, { recursive: true, force: true });
  }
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
  const workspacePackages = discoverWorkspacePackages(root);

  for (const pkg of workspacePackages) {
    const pkgRoot = join(root, pkg.rel);
    if (!existsSync(join(pkgRoot, 'package.json')) || !existsSync(join(pkgRoot, 'dist'))) {
      throw new Error(`${pkg.rel}/dist is missing: run \`pnpm build\` first`);
    }
  }
  if (!existsSync(join(root, ENTRY_REL))) {
    throw new Error(`${ENTRY_REL} is missing: run \`pnpm build\` first`);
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
          entry: ENTRY_REL,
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

    for (const pkg of workspacePackages) {
      const srcPkg = join(root, pkg.rel);
      const destPkg = join(stageDir, pkg.rel);
      mkdirSync(destPkg, { recursive: true, mode: 0o755 });
      copyFileSync(join(srcPkg, 'package.json'), join(destPkg, 'package.json'));
      copyTreeFiltered(join(srcPkg, 'dist'), join(destPkg, 'dist'), {
        skipNodeModules: true,
        skipTypesAndMaps: true,
      });
    }

    try {
      chmodSync(join(stageDir, ENTRY_REL), 0o755);
    } catch {
      // Ignore on unsupported filesystems.
    }

    for (const pkg of workspacePackages) {
      const linkPath = join(stageDir, 'node_modules', ...pkg.name.split('/'));
      mkdirSync(dirname(linkPath), { recursive: true, mode: 0o755 });
      symlinkSync(pkg.symlinkTarget, linkPath);
    }

    const externalDeps = collectExternalDeps(root, workspacePackages);
    for (const dep of externalDeps) {
      copyTreeFiltered(dep.realDir, join(stageDir, dep.destRel), {
        skipNodeModules: true,
        skipTypesAndMaps: true,
      });
    }

    const pack = await runCmdAsync('tar', ['-C', stageDir, '-czf', tmpTarball, '.'], {
      env: { ...process.env, COPYFILE_DISABLE: '1' },
    });
    if (pack.status !== 0) {
      throw new Error(`tar pack failed (${pack.status}): ${(pack.stderr || pack.stdout).trim()}`);
    }

    const list = await runCmdAsync('tar', ['-tzf', tmpTarball], {
      maxBuffer: 16 * 1024 * 1024,
    });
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

    await verifyExecBundle(tmpTarball, { skipSmoke: opts.skipSmoke === true });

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

    return {
      tarballPath,
      sha256Path,
      sha256,
      version,
      size,
      workspacePackages: workspacePackages.map((p) => p.name),
    };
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
      verify: { type: 'string' },
      'skip-smoke': { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.help) {
    process.stdout.write(
      'usage: node scripts/build-exec-bundle.mjs [--out <dir>] [--version <semver>] [--root <dir>] [--skip-smoke]\n' +
        '       node scripts/build-exec-bundle.mjs --verify <tarball>\n',
    );
    return;
  }
  if (values.verify) {
    const info = await verifyExecBundle(values.verify, { skipSmoke: values['skip-smoke'] === true });
    process.stdout.write(
      `verified ${resolve(values.verify)} (${info.checkedImports} @agents-io/* imports resolved${info.smokeRan ? `, aio smoke ok v${info.version}` : ''})\n`,
    );
    return;
  }
  const res = await buildExecBundle({
    ...(values.out ? { outDir: values.out } : {}),
    ...(values.version ? { version: values.version } : {}),
    ...(values.root ? { root: values.root } : {}),
    ...(values['skip-smoke'] ? { skipSmoke: true } : {}),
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
