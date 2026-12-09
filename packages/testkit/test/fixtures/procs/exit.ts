// Run by procs.e2e.test.ts under plain Node (no Vitest, so no afterAll): starts a stubborn tree
// with spawnTracked, prints the grandchild's pid, and exits. The exit hook must stop the tree.
import { startStubborn } from './start-stubborn.ts';

const { grandchild } = await startStubborn();
process.stdout.write(`GRANDCHILD ${grandchild}\n`);
process.exit(0);
