import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { KeeperControlClient, KeeperControlServer, type KeeperProgressEvent } from '../src/index.js';

const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) await fn();
});

function sockPath(): string {
  const dir = mkdtempSync('/tmp/aio-kc-');
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'keeper.sock');
}

describe('keeper control under a slow step', () => {
  it('a command that runs longer than the client idle deadline without progress of its own still answers: the keeper sends heartbeats #EU-6', async () => {
    const path = sockPath();
    // A slow stage: nothing to report for far longer than the client's idle deadline.
    const server = new KeeperControlServer(
      path,
      async (req) => {
        if (req.cmd === 'status') return { ok: true, exitCode: 0 };
        await new Promise((r) => setTimeout(r, 600));
        return { ok: true, exitCode: 0, data: { staged: true } };
      },
      { heartbeatMs: 50 },
    );
    await server.listen();
    cleanups.push(() => server.close());

    const events: KeeperProgressEvent[] = [];
    const client = new KeeperControlClient(path);
    const resp = await client.update({ source: '/nowhere.tar.gz' }, { timeoutMs: 200, onProgress: (e) => events.push(e) });
    expect(resp).toMatchObject({ ok: true, data: { staged: true } });
    expect(events.filter((e) => e.event === 'working').length).toBeGreaterThanOrEqual(3);

    // A keeper that says nothing at all is still a timeout.
    const silent = new KeeperControlServer(
      sockPath(),
      async () => {
        await new Promise((r) => setTimeout(r, 600));
        return { ok: true, exitCode: 0 };
      },
      { heartbeatMs: 0 },
    );
    await silent.listen();
    cleanups.push(() => silent.close());
    await expect(
      new KeeperControlClient(silent.socketPath).update({ source: '/nowhere.tar.gz' }, { timeoutMs: 200 }),
    ).rejects.toMatchObject({ code: 'timeout' });
  });
});
