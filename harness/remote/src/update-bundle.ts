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
import { open } from 'node:fs/promises';
import { dirname, join, posix, resolve } from 'node:path';
import {
  EXEC_UPDATE_LIMITS,
  type ExecUpdateChunk,
  type ExecUpdateChunkGet,
} from '@agents-io/protocol';

/*
 * Host-side portable executor bundle resolution and bounded chunk serving
 * (docs/design/executor-update/README.md §2.2, §2.3; INVARIANTS EU-1).
 */

export interface ResolvedExecutorBundle {
  readonly path: string;
  readonly version: string;
  readonly sha256: string;
  readonly size: number;
}

export interface BundleResolveOptions {
  readonly version?: string;
  readonly releaseRoot?: string;
  readonly dataDir?: string;
  readonly explicitBundle?: string;
  readonly log?: (level: 'debug' | 'info' | 'warn', msg: string) => void;
}

const EXCLUDED_EXACT = new Set(['bufferutil', 'utf-8-validate']);
const PLATFORM_SUFFIX_RE = /-(?:darwin|linux|win32)-(?:arm64|x64|ia32|universal)(?:-musl)?$/;
const RELEASE_VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const FALLBACK_WORKSPACE_PATTERNS = ['packages/*', 'harness/*', 'channel/*', 'plugin/*'];

function isExcludedExternalPkg(name: string, workspaceNames?: ReadonlySet<string>): boolean {
  return (
    workspaceNames?.has(name) === true ||
    name.startsWith('@agents-io/') ||
    EXCLUDED_EXACT.has(name) ||
    name.startsWith('@anthropic-ai/claude-agent-sdk-') ||
    PLATFORM_SUFFIX_RE.test(name)
  );
}

function readJson(filePath: string): Record<string, unknown> {
  return JSON.parse(readFileSync(filePath, 'utf8')) as Record<string, unknown>;
}

function sha256FileSync(filePath: string): string {
  const hash = createHash('sha256');
  hash.update(readFileSync(filePath));
  return hash.digest('hex');
}

function isRegularFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function shouldSkipRuntimeAsset(fileName: string): boolean {
  return (
    fileName.endsWith('.d.ts') ||
    fileName.endsWith('.d.mts') ||
    fileName.endsWith('.d.cts') ||
    fileName.endsWith('.map')
  );
}

function copyTreeFiltered(srcDir: string, destDir: string, skipTypesAndMaps = true): void {
  mkdirSync(destDir, { recursive: true, mode: 0o755 });
  for (const entry of readdirSync(srcDir)) {
    if (entry === 'node_modules' || entry === '.git' || entry === '.DS_Store') continue;
    const srcPath = join(srcDir, entry);
    const destPath = join(destDir, entry);
    const st = statSync(srcPath);
    if (st.isDirectory()) {
      copyTreeFiltered(srcPath, destPath, skipTypesAndMaps);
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

function resolveDepDir(fromDir: string, name: string): string | null {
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

interface WorkspacePkg {
  name: string;
  rel: string;
  symlinkTarget: string;
}

function parseWorkspacePatterns(releaseRoot: string): string[] {
  const wsFile = join(releaseRoot, 'pnpm-workspace.yaml');
  if (!isRegularFile(wsFile)) return FALLBACK_WORKSPACE_PATTERNS;
  const lines = readFileSync(wsFile, 'utf8').split(/\r?\n/);
  const patterns: string[] = [];
  let inPackages = false;
  for (const rawLine of lines) {
    const line = rawLine.replace(/#.*$/, '');
    if (!inPackages) {
      if (/^\s*packages\s*:\s*$/.test(line)) inPackages = true;
      continue;
    }
    if (/^\S/.test(line)) break;
    const item = /^\s*-\s*(.+?)\s*$/.exec(line);
    if (!item) continue;
    const val = item[1]!.replace(/^['"]|['"]$/g, '').trim();
    if (val && !val.startsWith('!')) patterns.push(val);
  }
  return patterns.length > 0 ? patterns : FALLBACK_WORKSPACE_PATTERNS;
}

function discoverExecutorWorkspacePackages(releaseRoot: string): WorkspacePkg[] {
  const catalog = new Map<string, WorkspacePkg>();
  const candidateRels = new Set<string>();
  for (const rawPattern of parseWorkspacePatterns(releaseRoot)) {
    const pattern = rawPattern.replace(/\/+$/, '');
    if (pattern.endsWith('/*')) {
      const parentRel = pattern.slice(0, -2);
      const groupDir = join(releaseRoot, parentRel);
      if (!isDir(groupDir)) continue;
      for (const entry of readdirSync(groupDir)) {
        if (entry.startsWith('.') || entry === 'node_modules') continue;
        const rel = parentRel ? `${parentRel}/${entry}` : entry;
        if (isRegularFile(join(releaseRoot, rel, 'package.json'))) candidateRels.add(rel);
      }
    } else if (!pattern.includes('*') && isRegularFile(join(releaseRoot, pattern, 'package.json'))) {
      candidateRels.add(pattern);
    }
  }

  for (const rel of [...candidateRels].sort()) {
    const pjPath = join(releaseRoot, rel, 'package.json');
    try {
      const pj = readJson(pjPath);
      if (typeof pj.name === 'string' && pj.name.trim()) {
        const name = pj.name.trim();
        const linkDirPosix = posix.dirname(posix.join('node_modules', ...name.split('/')));
        catalog.set(name, {
          name,
          rel,
          symlinkTarget: posix.relative(linkDirPosix, rel),
        });
      }
    } catch {
      // Ignore unreadable package manifests.
    }
  }

  const ordered: WorkspacePkg[] = [];
  const seen = new Set<string>();
  const queue = ['@agents-io/executor'];
  while (queue.length > 0) {
    const pkgName = queue.shift()!;
    if (seen.has(pkgName)) continue;
    const pkg = catalog.get(pkgName);
    if (!pkg) {
      throw new Error(`missing workspace package ${pkgName} under ${releaseRoot}`);
    }
    seen.add(pkgName);
    ordered.push(pkg);
    const pj = readJson(join(releaseRoot, pkg.rel, 'package.json'));
    const deps = (pj.dependencies ?? {}) as Record<string, unknown>;
    for (const [depName, depSpec] of Object.entries(deps).sort(([a], [b]) => a.localeCompare(b))) {
      const isWorkspace =
        (typeof depSpec === 'string' && depSpec.startsWith('workspace:')) ||
        (depName.startsWith('@agents-io/') && catalog.has(depName));
      if (isWorkspace && !seen.has(depName)) {
        queue.push(depName);
      }
    }
  }
  return ordered;
}

function collectExternalDeps(releaseRoot: string, workspacePkgs: readonly WorkspacePkg[]): Array<{ realDir: string; destRel: string }> {
  const workspaceNames = new Set(workspacePkgs.map((p) => p.name));
  const topLevel = new Map<string, { realDir: string; destRel: string }>();
  const nested: Array<{ realDir: string; destRel: string }> = [];
  const visitedRealDirs = new Map<string, { name: string; destRel: string }>();
  const queue: Array<{ realDir: string; destRel: string }> = [];

  for (const pkg of workspacePkgs) {
    visitedRealDirs.set(realpathSync(join(releaseRoot, pkg.rel)), { name: pkg.name, destRel: pkg.rel });
  }

  const enqueue = (fromRealDir: string, depName: string, required: boolean) => {
    if (isExcludedExternalPkg(depName, workspaceNames)) return;
    const resolved = resolveDepDir(fromRealDir, depName);
    if (!resolved) {
      if (required) {
        throw new Error(`missing runtime dependency "${depName}" required from ${fromRealDir}`);
      }
      return;
    }

    if (visitedRealDirs.has(resolved)) return;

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

  for (const pkg of workspacePkgs) {
    const pkgDir = realpathSync(join(releaseRoot, pkg.rel));
    const pj = readJson(join(pkgDir, 'package.json'));
    const deps = (pj.dependencies ?? {}) as Record<string, unknown>;
    for (const dep of Object.keys(deps)) {
      enqueue(pkgDir, dep, true);
    }
  }

  while (queue.length > 0) {
    const item = queue.shift()!;
    const pj = readJson(join(item.realDir, 'package.json'));
    const deps = (pj.dependencies ?? {}) as Record<string, unknown>;
    for (const dep of Object.keys(deps)) {
      enqueue(item.realDir, dep, true);
    }
    const peers = (pj.peerDependencies ?? {}) as Record<string, unknown>;
    const peerMeta = (pj.peerDependenciesMeta ?? {}) as Record<string, { optional?: boolean } | undefined>;
    for (const peer of Object.keys(peers)) {
      const optionalPeer = peerMeta[peer]?.optional === true;
      enqueue(item.realDir, peer, !optionalPeer);
    }
  }

  return [...topLevel.values(), ...nested];
}

function buildPortableBundle(releaseRoot: string, outDir: string, version: string): string {
  const workspacePkgs = discoverExecutorWorkspacePackages(releaseRoot);
  for (const pkg of workspacePkgs) {
    const pkgRoot = join(releaseRoot, pkg.rel);
    if (!isDir(join(pkgRoot, 'dist'))) {
      throw new Error(`${pkg.rel}/dist is missing under ${releaseRoot}`);
    }
  }

  mkdirSync(outDir, { recursive: true, mode: 0o700 });
  const stageDir = mkdtempSync(join(outDir, '.portable-stage-'));
  const tarballName = `aio-exec-portable-${version}.tar.gz`;
  const tarballPath = join(outDir, tarballName);
  const tmpTarball = join(outDir, `.${tarballName}.tmp-${process.pid}`);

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

    for (const pkg of workspacePkgs) {
      const srcPkg = join(releaseRoot, pkg.rel);
      const destPkg = join(stageDir, pkg.rel);
      mkdirSync(destPkg, { recursive: true, mode: 0o755 });
      copyFileSync(join(srcPkg, 'package.json'), join(destPkg, 'package.json'));
      copyTreeFiltered(join(srcPkg, 'dist'), join(destPkg, 'dist'), true);
    }

    try {
      chmodSync(join(stageDir, 'packages', 'executor', 'dist', 'main.js'), 0o755);
    } catch {
      // Ignore on unsupported filesystems.
    }

    for (const pkg of workspacePkgs) {
      const linkPath = join(stageDir, 'node_modules', ...pkg.name.split('/'));
      mkdirSync(dirname(linkPath), { recursive: true, mode: 0o755 });
      symlinkSync(pkg.symlinkTarget, linkPath);
    }

    for (const dep of collectExternalDeps(releaseRoot, workspacePkgs)) {
      copyTreeFiltered(dep.realDir, join(stageDir, dep.destRel), true);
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
    const nativeEntries = list.stdout
      .split('\n')
      .map((l) => l.trim())
      .filter((l) => l.endsWith('.node'));
    if (nativeEntries.length > 0) {
      throw new Error(`portable tarball contains native .node files: ${nativeEntries.join(', ')}`);
    }

    renameSync(tmpTarball, tarballPath);
    const sha256 = sha256FileSync(tarballPath);
    writeFileSync(`${tarballPath}.sha256`, `${sha256}  ${tarballName}\n`, { mode: 0o644 });
    return tarballPath;
  } finally {
    rmSync(stageDir, { recursive: true, force: true });
    rmSync(tmpTarball, { force: true });
  }
}

function readBundleReleaseVersion(tarballPath: string): string | undefined {
  for (const entry of ['./release.json', 'release.json']) {
    const res = spawnSync('tar', ['-xOzf', tarballPath, entry], {
      encoding: 'utf8',
      maxBuffer: 1024 * 1024,
    });
    if (res.status === 0 && res.stdout.trim()) {
      try {
        const parsed = JSON.parse(res.stdout) as { version?: unknown };
        if (typeof parsed.version === 'string' && RELEASE_VERSION_RE.test(parsed.version.trim())) {
          return parsed.version.trim();
        }
      } catch {
        return undefined;
      }
    }
  }
  return undefined;
}

/** Process-wide cache of on-demand portable bundles so multi-tenant hosts sharing one releaseRoot build at most once. */
const onDemandBundleCache = new Map<string, { path: string; size: number }>();

/**
 * Resolves and caches the host's matching portable executor bundle in §2.2 order:
 * 1. Explicit `executors.update.bundle` (`.tar.gz` file or directory containing `aio-exec-portable.tar.gz`)
 * 2. Prebuilt `<releaseRoot>/executor-bundle/aio-exec-portable.tar.gz`
 * 3. On-demand fallback in dev/monorepo deployments: builds `<dataDir>/exec-bundles/aio-exec-portable-<version>.tar.gz`
 * 4. Otherwise `undefined` (caller omits `welcome.release` and fails `aio executor update` with `no_bundle`).
 */
export class ExecutorBundleResolver {
  private cacheKey: string | undefined;
  private cached: ResolvedExecutorBundle | undefined;

  resolve(opts: BundleResolveOptions): ResolvedExecutorBundle | undefined {
    const versionHint = opts.version?.trim() || '0.1.0';
    const explicit = opts.explicitBundle ? resolve(opts.explicitBundle) : undefined;
    const releaseRoot = opts.releaseRoot ? resolve(opts.releaseRoot) : undefined;
    const dataDir = opts.dataDir && opts.dataDir !== ':memory:' ? resolve(opts.dataDir) : undefined;

    let bundlePath: string | undefined;
    if (explicit) {
      if (isRegularFile(explicit)) {
        bundlePath = explicit;
      } else if (isDir(explicit)) {
        const canonical = join(explicit, 'aio-exec-portable.tar.gz');
        const versioned = join(explicit, `aio-exec-portable-${versionHint}.tar.gz`);
        if (isRegularFile(canonical)) bundlePath = canonical;
        else if (isRegularFile(versioned)) bundlePath = versioned;
      }
      if (!bundlePath) {
        opts.log?.('warn', `executors.update.bundle ${explicit} does not exist or contains no aio-exec-portable.tar.gz`);
        this.cacheKey = undefined;
        this.cached = undefined;
        return undefined;
      }
    } else if (releaseRoot) {
      const prebuilt = join(releaseRoot, 'executor-bundle', 'aio-exec-portable.tar.gz');
      if (isRegularFile(prebuilt)) {
        bundlePath = prebuilt;
      } else {
        const execMain = join(releaseRoot, 'packages', 'executor', 'dist', 'main.js');
        if (isRegularFile(execMain) && dataDir) {
          const outDir = join(dataDir, 'exec-bundles');
          const candidate = join(outDir, `aio-exec-portable-${versionHint}.tar.gz`);
          const execStat = statSync(execMain);
          const needsBuild =
            !isRegularFile(candidate) ||
            execStat.mtimeMs > statSync(candidate).mtimeMs;
          if (needsBuild) {
            const buildKey = `${releaseRoot}\0${versionHint}\0${execStat.mtimeMs}\0${execStat.size}`;
            const reusable = onDemandBundleCache.get(buildKey);
            let copied = false;
            if (reusable && reusable.path !== candidate && isRegularFile(reusable.path)) {
              const tmpCopy = join(outDir, `.aio-exec-portable-${versionHint}.copy-${process.pid}-${Date.now()}`);
              try {
                if (statSync(reusable.path).size === reusable.size) {
                  mkdirSync(outDir, { recursive: true, mode: 0o700 });
                  copyFileSync(reusable.path, tmpCopy);
                  chmodSync(tmpCopy, 0o600);
                  renameSync(tmpCopy, candidate);
                  bundlePath = candidate;
                  copied = true;
                }
              } catch {
                rmSync(tmpCopy, { force: true });
                // Fall back to building fresh below.
              }
            }
            if (!copied) {
              try {
                bundlePath = buildPortableBundle(releaseRoot, outDir, versionHint);
                if (onDemandBundleCache.size >= 16) onDemandBundleCache.clear();
                onDemandBundleCache.set(buildKey, { path: bundlePath, size: statSync(bundlePath).size });
              } catch (err) {
                opts.log?.('warn', `executors: failed to build on-demand portable bundle: ${(err as Error).message}`);
                this.cacheKey = undefined;
                this.cached = undefined;
                return undefined;
              }
            }
          } else {
            bundlePath = candidate;
          }
        }
      }
    }

    if (!bundlePath || !isRegularFile(bundlePath)) {
      this.cacheKey = undefined;
      this.cached = undefined;
      return undefined;
    }

    const st = statSync(bundlePath);
    if (st.size <= 0 || st.size > EXEC_UPDATE_LIMITS.maxBundleBytes) {
      opts.log?.('warn', `executors: portable bundle ${bundlePath} has invalid size ${st.size} bytes`);
      this.cacheKey = undefined;
      this.cached = undefined;
      return undefined;
    }

    const key = `${bundlePath}:${st.size}:${st.mtimeMs}:${versionHint}`;
    if (this.cacheKey === key && this.cached) {
      return this.cached;
    }

    const sha256 = sha256FileSync(bundlePath);
    const bundleVersion = explicit
      ? readBundleReleaseVersion(bundlePath) || opts.version?.trim() || versionHint
      : opts.version?.trim() || readBundleReleaseVersion(bundlePath) || versionHint;
    this.cacheKey = key;
    this.cached = {
      path: bundlePath,
      version: bundleVersion,
      sha256,
      size: st.size,
    };
    return this.cached;
  }
}

/**
 * Serves bounded pull-based `update.chunk.get` requests across all live executor links:
 * - max 4 concurrent disk chunk reads across all machines on the host
 * - strict `sha256` match (`bundle_changed` on mismatch)
 * - strict integer `offset` (`0 <= offset < size`) and `length` (`1 <= length <= 256 KiB`)
 * - `ws.bufferedAmount <= 1 MiB` backpressure check before sending
 */
export class ExecutorChunkServer {
  private activeReads = 0;
  private readonly waiters: Array<() => void> = [];

  private async acquire(): Promise<void> {
    if (this.activeReads < EXEC_UPDATE_LIMITS.maxConcurrentHostTransfers) {
      this.activeReads += 1;
      return;
    }
    await new Promise<void>((resolveWait) => {
      this.waiters.push(() => {
        this.activeReads += 1;
        resolveWait();
      });
    });
  }

  private release(): void {
    this.activeReads = Math.max(0, this.activeReads - 1);
    const next = this.waiters.shift();
    if (next) next();
  }

  async handleChunkGet(
    req: ExecUpdateChunkGet,
    bundle: ResolvedExecutorBundle | undefined,
    waitBackpressure: () => Promise<boolean>,
  ): Promise<ExecUpdateChunk | undefined> {
    if (!bundle || bundle.sha256 !== req.sha256) {
      return {
        t: 'update.chunk',
        id: req.id,
        ok: false,
        error: { code: 'bundle_changed', message: 'host bundle changed or is unavailable' },
      };
    }
    if (
      !Number.isInteger(req.offset) ||
      req.offset < 0 ||
      req.offset >= bundle.size ||
      !Number.isInteger(req.length) ||
      req.length < 1 ||
      req.length > EXEC_UPDATE_LIMITS.maxChunkBytes
    ) {
      return {
        t: 'update.chunk',
        id: req.id,
        ok: false,
        error: { code: 'bad_request', message: 'invalid chunk offset or length' },
      };
    }

    await this.acquire();
    try {
      const readLen = Math.min(req.length, bundle.size - req.offset);
      const buf = Buffer.allocUnsafe(readLen);
      const fh = await open(bundle.path, 'r');
      let bytesRead = 0;
      try {
        while (bytesRead < readLen) {
          const r = await fh.read(buf, bytesRead, readLen - bytesRead, req.offset + bytesRead);
          if (r.bytesRead === 0) break;
          bytesRead += r.bytesRead;
        }
      } finally {
        await fh.close();
      }
      const okToWrite = await waitBackpressure();
      if (!okToWrite) return undefined;
      return {
        t: 'update.chunk',
        id: req.id,
        ok: true,
        offset: req.offset,
        size: bytesRead,
        base64: buf.subarray(0, bytesRead).toString('base64'),
        eof: req.offset + bytesRead >= bundle.size,
      };
    } catch (err) {
      return {
        t: 'update.chunk',
        id: req.id,
        ok: false,
        error: { code: 'bundle_read_failed', message: (err as Error).message },
      };
    } finally {
      this.release();
    }
  }
}
