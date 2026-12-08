import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  RELEASE_VERSION_RE,
  readReleaseVersionFromRoot,
  resolveReleaseRoot as resolveKeeperReleaseRoot,
} from '@agents-io/keeper';

export { RELEASE_VERSION_RE };

export const DAEMON_REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');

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
  if (existsSync(join(DAEMON_REPO_ROOT, 'packages', 'daemon', 'package.json'))) {
    return resolveKeeperReleaseRoot({ env, ownRoot: DAEMON_REPO_ROOT });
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
  return readReleaseVersionFromRoot(root);
}
