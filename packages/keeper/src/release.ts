import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

/** SemVer 2.0.0 pattern (major.minor.patch, optional prerelease and build metadata) used for release ordering. */
export const RELEASE_VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

export interface ResolveReleaseRootOptions {
  env?: NodeJS.ProcessEnv;
  ownRoot?: string;
  entryFile?: string;
  markers?: readonly string[];
}

function tryRealpath(p: string): string | undefined {
  try {
    if (!existsSync(p)) return undefined;
    return realpathSync(p);
  } catch {
    return undefined;
  }
}

/**
 * Resolve the active slot/release root directory without module-relative URL resolution:
 * 1. Explicit `AIO_SLOT_DIR` (always set by the keeper for version/check/serve/run/reload).
 * 2. Explicit `ownRoot` when it carries `release.json` or another configured marker.
 * 3. Ancestor directory of `entryFile` / `process.argv[1]` carrying `release.json` (or a marker alongside `packages/`).
 */
export function resolveReleaseRoot(opts: ResolveReleaseRootOptions = {}): string | undefined {
  const env = opts.env ?? process.env;
  const fromEnv = env.AIO_SLOT_DIR?.trim();
  if (fromEnv) return resolve(fromEnv);

  const markers = opts.markers ?? ['release.json', 'plugins'];
  if (opts.ownRoot) {
    const root = resolve(opts.ownRoot);
    if (markers.some((m) => existsSync(join(root, m)))) {
      return root;
    }
  }

  const entry = (opts.entryFile ?? process.argv[1])?.trim();
  if (entry) {
    const realEntry = tryRealpath(entry);
    if (realEntry) {
      let dir = dirname(realEntry);
      for (let i = 0; i < 6; i++) {
        if (existsSync(join(dir, 'release.json'))) return dir;
        if (
          markers.some((m) => existsSync(join(dir, m))) &&
          (existsSync(join(dir, 'packages', 'daemon', 'package.json')) ||
            existsSync(join(dir, 'packages', 'executor', 'package.json')))
        ) {
          return dir;
        }
        const parent = dirname(dir);
        if (parent === dir) break;
        dir = parent;
      }
    }
  }

  return undefined;
}

/**
 * Read `<rootDir>/release.json` `"version"` when present.
 * Returns `undefined` when no `release.json` exists.
 * Throws on malformed JSON or an invalid SemVer `"version"` so broken releases fail loudly.
 */
export function readReleaseVersionFromRoot(rootDir: string): string | undefined {
  const manifestPath = join(resolve(rootDir), 'release.json');
  if (!existsSync(manifestPath)) return undefined;

  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(manifestPath, 'utf8'));
  } catch (err) {
    throw new Error(`invalid release.json at ${manifestPath}: ${(err as Error).message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`invalid release.json at ${manifestPath}: expected a JSON object`);
  }
  const rawVersion = (parsed as Record<string, unknown>).version;
  if (typeof rawVersion !== 'string' || !RELEASE_VERSION_RE.test(rawVersion.trim())) {
    throw new Error(
      `invalid release.json at ${manifestPath}: "version" must be a SemVer string (e.g. "0.1.20261208083001+abc123")`,
    );
  }
  return rawVersion.trim();
}

/**
 * Read `<releaseRoot>/release.json` `"version"` when present.
 * Returns `undefined` when no release root or `release.json` exists.
 */
export function readReleaseVersion(opts: ResolveReleaseRootOptions = {}): string | undefined {
  const root = resolveReleaseRoot(opts);
  if (!root) return undefined;
  return readReleaseVersionFromRoot(root);
}

/**
 * Read `"version"` from `<rootDir>/<pkgRelDir>/package.json` (or `<rootDir>/package.json` if omitted).
 * Returns `undefined` if missing or malformed.
 */
export function readPackageVersionFromRoot(rootDir: string, pkgRelDir?: string): string | undefined {
  const pkgPath = pkgRelDir ? join(resolve(rootDir), pkgRelDir, 'package.json') : join(resolve(rootDir), 'package.json');
  if (!existsSync(pkgPath)) return undefined;
  try {
    const parsed = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version?: unknown };
    return typeof parsed.version === 'string' && parsed.version.trim().length > 0 ? parsed.version.trim() : undefined;
  } catch {
    return undefined;
  }
}

function matchesPackageManifest(pkgDir: string, packageName?: string): boolean {
  const manifest = join(pkgDir, 'package.json');
  if (!existsSync(manifest)) return false;
  if (!packageName) return true;
  try {
    const parsed = JSON.parse(readFileSync(manifest, 'utf8')) as { name?: unknown };
    return parsed.name === packageName;
  } catch {
    return false;
  }
}

/**
 * Locate a workspace package directory without module-relative URL resolution, checking:
 * 1. Explicit `ownRoot`
 * 2. `AIO_SLOT_DIR` (`<slot>/<pkgRelDir>`, `<slot>/agents-io/<pkgRelDir>`, or `<slot>/node_modules/<packageName>`)
 * 3. Ancestors of `entryFile` / `process.argv[1]`
 * 4. Ancestors of `process.cwd()`
 */
export function resolvePackageRoot(
  pkgRelDir: string,
  opts: { env?: NodeJS.ProcessEnv; ownRoot?: string; entryFile?: string; packageName?: string; cwd?: string } = {},
): string | undefined {
  const checkBase = (base: string): string | undefined => {
    const direct = join(base, pkgRelDir);
    if (matchesPackageManifest(direct, opts.packageName)) return direct;
    const nested = join(base, 'agents-io', pkgRelDir);
    if (matchesPackageManifest(nested, opts.packageName)) return nested;
    if (opts.packageName) {
      const nm = join(base, 'node_modules', ...opts.packageName.split('/'));
      if (matchesPackageManifest(nm, opts.packageName)) return tryRealpath(nm) ?? nm;
    }
    if (matchesPackageManifest(base, opts.packageName)) return base;
    return undefined;
  };

  if (opts.ownRoot) {
    const found = checkBase(resolve(opts.ownRoot));
    if (found) return found;
  }

  const env = opts.env ?? process.env;
  const fromSlot = env.AIO_SLOT_DIR?.trim();
  if (fromSlot) {
    const found = checkBase(resolve(fromSlot));
    if (found) return found;
  }

  const entry = (opts.entryFile ?? process.argv[1])?.trim();
  if (entry) {
    const realEntry = tryRealpath(entry);
    if (realEntry) {
      let dir = dirname(realEntry);
      for (let i = 0; i < 6; i++) {
        const found = checkBase(dir);
        if (found) return found;
        const parent = dirname(dir);
        if (parent === dir) break;
        dir = parent;
      }
    }
  }

  let cwdDir = resolve(opts.cwd ?? process.cwd());
  for (let i = 0; i < 5; i++) {
    const found = checkBase(cwdDir);
    if (found) return found;
    const parent = dirname(cwdDir);
    if (parent === cwdDir) break;
    cwdDir = parent;
  }

  return undefined;
}
