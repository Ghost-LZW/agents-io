import { existsSync, mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CANARY_CONFIG_DIR_VARS,
  CANARY_ROOT_ENV,
  HERMETIC_ROOT_ENV,
  HERMETIC_TMP_ENV,
  buildHermeticEnv,
  createHermeticScaffold,
  replaceEnvInPlace,
} from './hermetic-env.mjs';

/**
 * Vitest worker setupFile for `core`, `local`, and `e2e` projects (`vitest.config.ts`).
 *
 * Applies the strict allow-list from `scripts/hermetic-env.mjs` to `process.env` before any test
 * file is imported, so neither `pnpm gate` nor plain `pnpm test:*` ever leaks caller harness,
 * multiplexer, or API-credential variables into tests.
 */
const canaryRoot = process.env[CANARY_ROOT_ENV];
let hermeticRoot = process.env[HERMETIC_ROOT_ENV];
let hermeticTmp = process.env[HERMETIC_TMP_ENV];

if (!hermeticRoot && !canaryRoot) {
  const tmpBase = process.platform !== 'win32' && existsSync('/tmp') ? '/tmp' : tmpdir();
  const fallback = createHermeticScaffold(realpathSync(mkdtempSync(join(tmpBase, 'aio-w-'))));
  hermeticRoot = fallback.root;
  hermeticTmp = fallback.tmpDir;
}

if (canaryRoot) {
  /** @type {Record<string, string>} */
  const canaryConfigDirs = {};
  for (const key of CANARY_CONFIG_DIR_VARS) {
    if (typeof process.env[key] === 'string') {
      canaryConfigDirs[key] = process.env[key];
    }
  }
  const next = buildHermeticEnv(process.env, {
    home: join(canaryRoot, 'home'),
    xdgConfigHome: join(canaryRoot, 'xdg-config'),
    xdgStateHome: join(canaryRoot, 'xdg-state'),
    xdgCacheHome: join(canaryRoot, 'xdg-cache'),
    xdgDataHome: join(canaryRoot, 'xdg-data'),
    xdgRuntimeDir: join(canaryRoot, 'xdg-runtime'),
    tmpDir: hermeticTmp ?? process.env.TMPDIR ?? tmpdir(),
    hermeticRoot: hermeticRoot ?? canaryRoot,
    canaryRoot,
    canaryConfigDirs,
    includeVitest: true,
  });
  replaceEnvInPlace(process.env, next);
} else {
  const root = hermeticRoot;
  const next = buildHermeticEnv(process.env, {
    home: join(root, 'home'),
    xdgConfigHome: join(root, 'xdg-config'),
    xdgStateHome: join(root, 'xdg-state'),
    xdgCacheHome: join(root, 'xdg-cache'),
    xdgDataHome: join(root, 'xdg-data'),
    xdgRuntimeDir: join(root, 'xdg-runtime'),
    tmpDir: hermeticTmp ?? join(root, 't'),
    hermeticRoot: root,
    includeVitest: true,
  });
  replaceEnvInPlace(process.env, next);
}
