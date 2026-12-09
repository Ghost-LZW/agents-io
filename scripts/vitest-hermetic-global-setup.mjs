import { existsSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CANARY_ROOT_ENV,
  HERMETIC_ROOT_ENV,
  HERMETIC_TMP_ENV,
  createHermeticScaffold,
} from './hermetic-env.mjs';

/**
 * Vitest globalSetup for `core`, `local`, and `e2e` projects (`vitest.config.ts`).
 *
 * When launched via `scripts/gate.mjs`, `AIO_TEST_HERMETIC_ROOT` / `AIO_GATE_CANARY_ROOT` are
 * already configured and owned by the gate (which verifies the canary after every suite).
 * When launched via plain `pnpm test:*` / `vitest run`, this creates one isolated temporary
 * HOME/XDG/TMPDIR tree (short path under `/tmp` on POSIX to preserve Unix socket sun_path budget)
 * for the run and removes it on teardown.
 */
export default function setup() {
  if (process.env[HERMETIC_ROOT_ENV] || process.env[CANARY_ROOT_ENV]) {
    return () => {};
  }
  const tmpBase = process.platform !== 'win32' && existsSync('/tmp') ? '/tmp' : tmpdir();
  const base = realpathSync(mkdtempSync(join(tmpBase, 'aio-v-')));
  const scaffold = createHermeticScaffold(base);
  process.env[HERMETIC_ROOT_ENV] = scaffold.root;
  process.env[HERMETIC_TMP_ENV] = scaffold.tmpDir;
  return () => {
    try {
      rmSync(base, { recursive: true, force: true });
    } catch {
      // best-effort cleanup
    }
  };
}
