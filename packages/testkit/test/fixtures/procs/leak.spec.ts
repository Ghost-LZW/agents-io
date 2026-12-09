// Run by procs.e2e.test.ts as its own Vitest run: a file whose processes the helper must stop.
import { beforeAll, expect, it } from 'vitest';
import { isAlive } from '../../../src/procs.ts';
import { startStubborn } from './start-stubborn.ts';

let fileOwned: { grandchild: number };
let testOwned: { child: { pid?: number }; grandchild: number };

beforeAll(async () => {
  fileOwned = await startStubborn();
});

it('starts a stubborn tree inside a test', async () => {
  testOwned = await startStubborn();
  expect(isAlive(testOwned.grandchild)).toBe(true);
});

it("has stopped the first test's tree after that test, and keeps the file's until the file ends", () => {
  expect(isAlive(testOwned.child.pid)).toBe(false);
  expect(isAlive(testOwned.grandchild)).toBe(false);
  expect(isAlive(fileOwned.grandchild)).toBe(true);
});
