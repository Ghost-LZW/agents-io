import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SlotId } from '@agents-io/protocol';

const OWN_KEEPER_PKG_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');

const RUNTIME_JS_RE = /\.(?:m?js|cjs)$/;
const RUNTIME_TS_RE = /\.ts$/;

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

/**
 * Compute a deterministic SHA-256 fingerprint of the code executed by the keeper process itself:
 * - `packages/keeper/package.json` and `packages/keeper/dist/**\/*.js` (or `src/**\/*.ts` if unbuilt)
 * - `packages/protocol/dist/slots.js` (keeper/slot protocol constants and schemas)
 * - `packages/daemon/dist/host-cmd.js` and `packages/daemon/dist/release.js` (`aio host keep` entry wiring)
 *
 * Files outside the keeper (release.json version stamp, plugins, kernel, session, channels,
 * harnesses, and non-keeper CLI commands) are excluded so releases that do not change keeper code
 * produce the identical fingerprint.
 */
export function computeKeeperFingerprintForRoot(
  keeperPkgRoot: string,
  releaseRoot?: string,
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

  if (inferredRoot) {
    const companions: Array<[string, string]> = useDist
      ? [
          ['packages/protocol/dist/slots.js', join(inferredRoot, 'packages', 'protocol', 'dist', 'slots.js')],
          ['packages/daemon/dist/host-cmd.js', join(inferredRoot, 'packages', 'daemon', 'dist', 'host-cmd.js')],
          ['packages/daemon/dist/release.js', join(inferredRoot, 'packages', 'daemon', 'dist', 'release.js')],
        ]
      : [
          ['packages/protocol/src/slots.ts', join(inferredRoot, 'packages', 'protocol', 'src', 'slots.ts')],
          ['packages/daemon/src/host-cmd.ts', join(inferredRoot, 'packages', 'daemon', 'src', 'host-cmd.ts')],
          ['packages/daemon/src/release.ts', join(inferredRoot, 'packages', 'daemon', 'src', 'release.ts')],
        ];
    for (const [key, absPath] of companions) {
      addIfFile(files, key, absPath);
    }
  } else if (parentName === '@agents-io') {
    const companions: Array<[string, string]> = useDist
      ? [
          ['packages/protocol/dist/slots.js', join(parentDir, 'protocol', 'dist', 'slots.js')],
          ['packages/daemon/dist/host-cmd.js', join(parentDir, 'daemon', 'dist', 'host-cmd.js')],
          ['packages/daemon/dist/release.js', join(parentDir, 'daemon', 'dist', 'release.js')],
        ]
      : [
          ['packages/protocol/src/slots.ts', join(parentDir, 'protocol', 'src', 'slots.ts')],
          ['packages/daemon/src/host-cmd.ts', join(parentDir, 'daemon', 'src', 'host-cmd.ts')],
          ['packages/daemon/src/release.ts', join(parentDir, 'daemon', 'src', 'release.ts')],
        ];
    for (const [key, absPath] of companions) {
      addIfFile(files, key, absPath);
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

let cachedOwnFingerprint: string | undefined | null = null;

/** Compute (and cache) the fingerprint of the currently running keeper's own runtime files. */
export function computeOwnKeeperFingerprint(): string | undefined {
  if (cachedOwnFingerprint !== null) return cachedOwnFingerprint;
  cachedOwnFingerprint = computeKeeperFingerprintForRoot(OWN_KEEPER_PKG_ROOT);
  return cachedOwnFingerprint;
}

/**
 * Compute the keeper fingerprint for a staged slot directory on disk.
 * Supports direct monorepo layout (`<slot>/packages/keeper`), nested layout
 * (`<slot>/agents-io/packages/keeper`), and `node_modules/@agents-io/keeper`.
 * Returns `undefined` for synthetic or unrecognizable directories that carry no keeper package.
 */
export function computeSlotKeeperFingerprint(slotRoot: string): string | undefined {
  const root = resolve(slotRoot);
  const directPkg = join(root, 'packages', 'keeper');
  if (existsSync(join(directPkg, 'package.json'))) {
    return computeKeeperFingerprintForRoot(directPkg, root);
  }
  const nestedRoot = join(root, 'agents-io');
  const nestedPkg = join(nestedRoot, 'packages', 'keeper');
  if (existsSync(join(nestedPkg, 'package.json'))) {
    return computeKeeperFingerprintForRoot(nestedPkg, nestedRoot);
  }
  const nmPkg = join(root, 'node_modules', '@agents-io', 'keeper');
  if (existsSync(join(nmPkg, 'package.json'))) {
    try {
      return computeKeeperFingerprintForRoot(realpathSync(nmPkg));
    } catch {
      return computeKeeperFingerprintForRoot(nmPkg);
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
