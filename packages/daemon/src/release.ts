import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/** SemVer 2.0.0 pattern (major.minor.patch, optional prerelease and build metadata) used for release ordering. */
export const RELEASE_VERSION_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

const DAEMON_REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

/**
 * Resolve the active slot/release root directory:
 * 1. Explicit `AIO_SLOT_DIR` (always set by the keeper for `host version`, `host check`, `prewarm`,
 *    `serve`, and `keeper-reload`, and by `aio host check <source>`).
 * 2. When invoked directly from a release directory (`<root>/packages/daemon/dist/cli.js`), `<root>`
 *    if `<root>/release.json` or `<root>/plugins` exists.
 */
export function resolveReleaseRoot(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const fromEnv = env.AIO_SLOT_DIR?.trim();
  if (fromEnv) return resolve(fromEnv);
  if (
    existsSync(join(DAEMON_REPO_ROOT, 'packages', 'daemon', 'package.json')) &&
    (existsSync(join(DAEMON_REPO_ROOT, 'release.json')) || existsSync(join(DAEMON_REPO_ROOT, 'plugins')))
  ) {
    return DAEMON_REPO_ROOT;
  }
  return undefined;
}

/**
 * Read `<releaseRoot>/release.json` `"version"` when present.
 * Returns `undefined` when no `release.json` exists (caller falls back to `package.json`).
 * Throws on malformed JSON or an invalid SemVer `"version"` so broken releases fail loudly.
 */
export function readReleaseVersion(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const root = resolveReleaseRoot(env);
  if (!root) return undefined;
  const manifestPath = join(root, 'release.json');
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
