import { chmodSync, rmSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ensureOwnServer, stopOwnServer } from '../src/index.js';
import { cleanupAfterEach, cleanups, privDir } from './unix-helpers.js';

/*
 * A `spawn: "own"` codex app-server outlives the host by design, but not what owns it (AIO-3): the
 * guard started beside it stops it once its socket is unlinked or replaced or its state dir is gone.
 */

cleanupAfterEach();

const bin = join(import.meta.dirname, 'fixtures', 'fake-codex.mjs');

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitDead(pid: number, ms: number): Promise<void> {
  const deadline = Date.now() + ms;
  while (alive(pid)) {
    if (Date.now() > deadline) throw new Error(`pid ${pid} still alive after ${ms} ms`);
    await new Promise((r) => setTimeout(r, 50));
  }
}

async function startOwn() {
  chmodSync(bin, 0o755);
  const stateDir = join(privDir(), 'state');
  const { state, spawned } = await ensureOwnServer({ stateDir, bin });
  cleanups.push(() => {
    stopOwnServer(stateDir);
    for (const pid of [state.pid, state.guard]) if (pid && alive(pid)) process.kill(pid, 'SIGKILL');
  });
  expect(spawned).toBe(true);
  expect(state.guard).toBeGreaterThan(0);
  expect(alive(state.pid)).toBe(true);
  return { stateDir, state };
}

describe('codex own app-server guard (AIO-3)', () => {
  it('stops the server within 10 s once its socket is unlinked, then exits itself #RS-11', async () => {
    const { state } = await startOwn();
    unlinkSync(state.socket);
    await waitDead(state.pid, 10_000);
    await waitDead(state.guard!, 5_000);
  }, 30_000);

  it('stops the server once its state dir is removed #RS-11', async () => {
    const { stateDir, state } = await startOwn();
    rmSync(stateDir, { recursive: true, force: true });
    await waitDead(state.pid, 10_000);
    await waitDead(state.guard!, 5_000);
  }, 30_000);

  it('exits by itself once the server is stopped another way #RS-11', async () => {
    const { stateDir, state } = await startOwn();
    process.kill(-state.pid, 'SIGTERM');
    await waitDead(state.pid, 5_000);
    await waitDead(state.guard!, 10_000);
    stopOwnServer(stateDir);
  }, 30_000);
});
