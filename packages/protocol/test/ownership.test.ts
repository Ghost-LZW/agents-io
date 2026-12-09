import { chmodSync, mkdirSync, mkdtempSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { pathIdentity, watchOwnership, type OwnershipWatch } from '../src/index.js';

const dirs: string[] = [];
const watches: OwnershipWatch[] = [];
const servers: Server[] = [];

function dir(): string {
  const d = mkdtempSync(join(tmpdir(), 'aio-own-'));
  chmodSync(d, 0o700);
  dirs.push(d);
  return d;
}

function listen(path: string): Promise<Server> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once('error', reject);
    s.listen(path, () => resolve(s));
    servers.push(s);
  });
}

function gone(opts: { socketPath?: string; stateDir?: string }): Promise<string> {
  return new Promise((resolve) => watches.push(watchOwnership({ ...opts, everyMs: 20, onGone: resolve })));
}

afterEach(() => {
  for (const w of watches.splice(0)) w.stop();
  for (const s of servers.splice(0)) s.close();
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('watchOwnership: a helper lives only while its socket and state dir are its own', () => {
  it('reports a socket path that was unlinked #RS-11', async () => {
    const d = dir();
    const sock = join(d, 'a.sock');
    await listen(sock);
    const why = gone({ socketPath: sock });
    unlinkSync(sock);
    expect(await why).toMatch(/was removed/);
  });

  it('reports a socket path replaced by another inode, and keeps quiet while it is the same one #RS-11', async () => {
    const d = dir();
    const sock = join(d, 'a.sock');
    const first = await listen(sock);
    const before = pathIdentity(sock);
    let called = '';
    watches.push(watchOwnership({ socketPath: sock, everyMs: 20, onGone: (w) => (called = w) }));
    await new Promise((r) => setTimeout(r, 100));
    expect(called).toBe('');
    expect(watches[0]!.check()).toBeUndefined();

    const why = gone({ socketPath: sock });
    // Made beside it first, then renamed over it: a new inode, never the freed one again.
    writeFileSync(`${sock}.new`, '');
    renameSync(`${sock}.new`, sock);
    expect(pathIdentity(sock)).not.toBe(before);
    expect(await why).toMatch(/was replaced/);
    first.unref();
  });

  it('reports a state dir that was removed, with or without the socket inside it #RS-11', async () => {
    const d = dir();
    const state = join(d, 'state');
    mkdirSync(state);
    const why = gone({ stateDir: state });
    rmSync(state, { recursive: true });
    expect(await why).toMatch(/state directory .* was removed/);
  });

  it('stop() ends the watch: onGone is never called after it #RS-11', async () => {
    const d = dir();
    const sock = join(d, 'a.sock');
    await listen(sock);
    let called = false;
    const w = watchOwnership({ socketPath: sock, everyMs: 20, onGone: () => (called = true) });
    w.stop();
    unlinkSync(sock);
    await new Promise((r) => setTimeout(r, 120));
    expect(called).toBe(false);
  });
});
