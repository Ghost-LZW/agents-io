// Config of the nested run in procs.e2e.test.ts: only leak.spec.ts, with the repository's procs setup
// file (the one every project uses) and no hermetic setup of its own; its cache under the TMPDIR it
// inherits, not in the source tree.
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const procsSetupFile = fileURLToPath(new URL('../../../../../scripts/vitest-procs-setup.mjs', import.meta.url));

export default {
  cacheDir: join(tmpdir(), 'procs-fixture-vite'),
  test: { include: ['leak.spec.ts'], pool: 'forks', setupFiles: [procsSetupFile] },
};
