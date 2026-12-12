import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import type { SlotId } from '@agents-io/protocol';
import { resolvePackageRoot } from './release.js';

const RUNTIME_JS_RE = /\.(?:m?js|cjs)$/;
const RUNTIME_TS_RE = /\.ts$/;

export interface FingerprintCompanions {
  dist: readonly string[];
  src: readonly string[];
}

export const DEFAULT_HOST_FINGERPRINT_COMPANIONS: FingerprintCompanions = {
  dist: [
    'packages/protocol/dist/slots.js',
    'packages/protocol/dist/semver.js',
    'packages/protocol/dist/keeper-version.js',
    'packages/daemon/dist/host-cmd.js',
    'packages/daemon/dist/host-info.js',
    'packages/daemon/dist/release.js',
  ],
  src: [
    'packages/protocol/src/slots.ts',
    'packages/protocol/src/semver.ts',
    'packages/protocol/src/keeper-version.ts',
    'packages/daemon/src/host-cmd.ts',
    'packages/daemon/src/host-info.ts',
    'packages/daemon/src/release.ts',
  ],
};

function collectMatchingFiles(
  rootDir: string,
  keyPrefix: string,
  pattern: RegExp,
  excludeDts: boolean,
  out: Array<{ key: string; path: string }>,
  curDir: string = rootDir,
  visitedDirs: Set<string> = new Set<string>(),
): void {
  let realCur: string;
  try {
    realCur = realpathSync(curDir);
  } catch {
    return;
  }
  if (visitedDirs.has(realCur)) return;
  visitedDirs.add(realCur);

  let entries: string[];
  try {
    entries = readdirSync(curDir);
  } catch {
    return;
  }
  for (const name of entries) {
    const full = join(curDir, name);
    let st;
    try {
      st = statSync(full);
    } catch {
      continue;
    }
    if (st.isDirectory()) {
      collectMatchingFiles(rootDir, keyPrefix, pattern, excludeDts, out, full, visitedDirs);
    } else if (st.isFile() && pattern.test(name) && (!excludeDts || !name.endsWith('.d.ts'))) {
      const rel = relative(rootDir, full).split('\\').join('/');
      out.push({ key: `${keyPrefix}/${rel}`, path: full });
    }
  }
}

function addIfFile(out: Array<{ key: string; path: string }>, key: string, absPath: string): void {
  try {
    if (statSync(absPath).isFile()) {
      out.push({ key, path: absPath });
    }
  } catch {
    // Optional companion file not present in this layout.
  }
}

function companionPathInScopedDir(scopeDir: string, relKey: string): string | undefined {
  const parts = relKey.split('/');
  if (parts[0] === 'packages' && parts.length >= 3) {
    return join(scopeDir, parts[1]!, ...parts.slice(2));
  }
  if (parts[0] === 'harness' && parts.length >= 3) {
    return join(scopeDir, `harness-${parts[1]!}`, ...parts.slice(2));
  }
  return undefined;
}

/**
 * Compute a deterministic SHA-256 fingerprint of the code executed by the keeper process itself:
 * - `packages/keeper/package.json` and `packages/keeper/dist/**\/*.js` (or `src/**\/*.ts` if unbuilt)
 * - `companions` relative paths under the release root (defaults to host keeper companions:
 *   `packages/protocol/dist/slots.js` and `keeper-version.js`, `packages/daemon/dist/host-cmd.js` and
 *   `host-info.js`, `packages/daemon/dist/release.js`)
 *
 * Files outside the keeper (release.json version stamp, plugins, kernel, session, channels,
 * harnesses, and non-keeper CLI commands) are excluded so releases that do not change keeper code
 * produce the identical fingerprint.
 */
export function computeKeeperFingerprintForRoot(
  keeperPkgRoot: string,
  releaseRoot?: string,
  companions: FingerprintCompanions = DEFAULT_HOST_FINGERPRINT_COMPANIONS,
): string | undefined {
  const pkgRoot = resolve(keeperPkgRoot);
  const codeFiles: Array<{ key: string; path: string }> = [];

  const distDir = join(pkgRoot, 'dist');
  const srcDir = join(pkgRoot, 'src');
  let useDist = false;

  if (existsSync(distDir)) {
    collectMatchingFiles(distDir, 'packages/keeper/dist', RUNTIME_JS_RE, false, codeFiles);
    if (codeFiles.length > 0) useDist = true;
  }
  if (codeFiles.length === 0 && existsSync(srcDir)) {
    collectMatchingFiles(srcDir, 'packages/keeper/src', RUNTIME_TS_RE, true, codeFiles);
  }
  if (codeFiles.length === 0) return undefined;

  const files: Array<{ key: string; path: string }> = [...codeFiles];
  addIfFile(files, 'packages/keeper/package.json', join(pkgRoot, 'package.json'));

  const parentDir = dirname(pkgRoot);
  const parentName = basename(parentDir);
  const inferredRoot = releaseRoot ?? (parentName === 'packages' ? resolve(pkgRoot, '..', '..') : undefined);
  const companionRels = useDist ? companions.dist : companions.src;

  if (inferredRoot) {
    for (const relKey of companionRels) {
      addIfFile(files, relKey, join(inferredRoot, ...relKey.split('/')));
    }
  } else if (parentName === '@agents-io') {
    for (const relKey of companionRels) {
      const absPath = companionPathInScopedDir(parentDir, relKey);
      if (absPath) addIfFile(files, relKey, absPath);
    }
  }

  files.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));

  const hash = createHash('sha256');
  for (const entry of files) {
    hash.update(entry.key, 'utf8');
    hash.update('\0');
    hash.update(readFileSync(entry.path));
    hash.update('\0');
  }
  return `sha256:${hash.digest('hex')}`;
}

const ownFingerprintCache = new Map<string, string | undefined>();

export interface OwnFingerprintOptions {
  ownRoot?: string;
  companions?: FingerprintCompanions;
  env?: NodeJS.ProcessEnv;
  entryFile?: string;
}

/**
 * Compute (and cache) the fingerprint of the currently running keeper's own runtime files,
 * resolving the keeper root via `ownRoot` / `AIO_SLOT_DIR` / `process.argv[1]` / cwd.
 */
export function computeOwnKeeperFingerprint(opts: OwnFingerprintOptions = {}): string | undefined {
  const companions = opts.companions ?? DEFAULT_HOST_FINGERPRINT_COMPANIONS;
  const pkgRoot = resolvePackageRoot('packages/keeper', {
    ...(opts.ownRoot ? { ownRoot: opts.ownRoot } : {}),
    ...(opts.env ? { env: opts.env } : {}),
    ...(opts.entryFile ? { entryFile: opts.entryFile } : {}),
    packageName: '@agents-io/keeper',
  });
  if (!pkgRoot) return undefined;

  const effectiveEnv = opts.env ?? process.env;
  const slotDirEnv = effectiveEnv.AIO_SLOT_DIR?.trim();
  const inferredRoot =
    opts.ownRoot ? resolve(opts.ownRoot) : slotDirEnv ? resolve(slotDirEnv) : undefined;
  const cacheKey = `${pkgRoot}|${inferredRoot ?? ''}|${companions.dist.join(',')}|${companions.src.join(',')}`;
  if (ownFingerprintCache.has(cacheKey)) {
    return ownFingerprintCache.get(cacheKey);
  }
  const fp = computeKeeperFingerprintForRoot(pkgRoot, inferredRoot, companions);
  ownFingerprintCache.set(cacheKey, fp);
  return fp;
}

/**
 * Compute the keeper fingerprint for a staged slot directory on disk.
 * Supports direct monorepo layout (`<slot>/packages/keeper`), nested layout
 * (`<slot>/agents-io/packages/keeper`), and `node_modules/@agents-io/keeper`.
 * Returns `undefined` for synthetic or unrecognizable directories that carry no keeper package.
 */
export function computeSlotKeeperFingerprint(
  slotRoot: string,
  companions: FingerprintCompanions = DEFAULT_HOST_FINGERPRINT_COMPANIONS,
): string | undefined {
  const root = resolve(slotRoot);
  const directPkg = join(root, 'packages', 'keeper');
  if (existsSync(join(directPkg, 'package.json'))) {
    return computeKeeperFingerprintForRoot(directPkg, root, companions);
  }
  const nestedRoot = join(root, 'agents-io');
  const nestedPkg = join(nestedRoot, 'packages', 'keeper');
  if (existsSync(join(nestedPkg, 'package.json'))) {
    return computeKeeperFingerprintForRoot(nestedPkg, nestedRoot, companions);
  }
  const nmPkg = join(root, 'node_modules', '@agents-io', 'keeper');
  if (existsSync(join(nmPkg, 'package.json'))) {
    try {
      return computeKeeperFingerprintForRoot(realpathSync(nmPkg), undefined, companions);
    } catch {
      return computeKeeperFingerprintForRoot(nmPkg, undefined, companions);
    }
  }
  return undefined;
}

/** Short human-readable form of a `sha256:<hex>` fingerprint (`sha256:<12-hex>`). */
export function shortFingerprint(fp: string): string {
  if (fp.startsWith('sha256:') && fp.length > 19) {
    return fp.slice(0, 19);
  }
  return fp;
}

export interface KeeperRestartAssessment {
  needed: boolean;
  reason: string;
}

/**
 * Decide whether the running keeper needs a reload to match `slots/current`, and explain why.
 * Compares keeper code fingerprints when both sides have one; falls back explicitly to release
 * version comparison only when a legacy/synthetic slot provides no keeper fingerprint.
 */
export function evaluateKeeperRestart(opts: {
  runningVersion: string;
  runningFingerprint?: string;
  currentSlot: SlotId | null;
  currentVersion?: string;
  currentFingerprint?: string;
}): KeeperRestartAssessment {
  if (!opts.currentSlot || !opts.currentVersion) {
    return { needed: false, reason: 'no current slot' };
  }

  if (opts.runningFingerprint && opts.currentFingerprint) {
    if (opts.runningFingerprint === opts.currentFingerprint) {
      const fp = shortFingerprint(opts.runningFingerprint);
      if (opts.currentVersion !== opts.runningVersion) {
        return {
          needed: false,
          reason: `keeper code matches current slot (${fp}); release version differs only outside keeper`,
        };
      }
      return {
        needed: false,
        reason: `keeper code matches current slot (${fp})`,
      };
    }
    return {
      needed: true,
      reason: `keeper code differs from slot ${opts.currentSlot} (running ${shortFingerprint(opts.runningFingerprint)} != slot ${shortFingerprint(opts.currentFingerprint)})`,
    };
  }

  if (opts.currentVersion !== opts.runningVersion) {
    return {
      needed: true,
      reason: `keeper fingerprint unavailable; release version differs (running ${opts.runningVersion} != slot ${opts.currentSlot} ${opts.currentVersion})`,
    };
  }
  return {
    needed: false,
    reason: `keeper fingerprint unavailable; release version matches (${opts.runningVersion})`,
  };
}
