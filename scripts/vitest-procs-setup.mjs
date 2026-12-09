import { afterAll, afterEach, beforeEach } from 'vitest';
import { registerVitestCleanup } from '../packages/testkit/src/procs.ts';

/**
 * Vitest worker setupFile for every project (`vitest.config.ts`), after the hermetic one: each test
 * file owns the processes and temporary directories it starts through `@agents-io/testkit`
 * (`spawnTracked`, `trackPid`, `tmpDir`). What a test started is stopped after that test, what the
 * file started (in `beforeAll`) after the file: SIGTERM to each process group, SIGKILL two seconds
 * later (`packages/testkit/src/procs.ts`).
 */
registerVitestCleanup({ beforeEach, afterEach, afterAll });
