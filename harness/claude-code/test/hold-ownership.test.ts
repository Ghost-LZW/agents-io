import { spawn, type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, renameSync, rmSync } from 'node:fs';
import { createConnection, createServer, type Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { HoldConnection, resolveHoldDaemonCommand } from '../src/hold-client.js';
import { HoldDaemon } from '../src/hold-daemon.js';

/*
 * aio-hold lives only while what owns it is there (AIO-3): its socket path (the inode it bound) and
 * its state directory. And with nothing to hold it stops after an idle period; one serving a worker
 * on an intact socket never does.
 */

const dirs: string[] = [];
const cleanups: (() => unknown)[] = [];

function privDir(): string {
  const d = mkdtempSync(join(tmpdir(), 'aio-ho-'));
  chmodSync(d, 0o700);
  dirs.push(d);
  return d;
}

afterEach(async () => {
  for (const fn of cleanups.splice(0).reverse()) {
    try {
      await fn();
    } catch {
      // best effort
    }
  }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function waitFor(what: string, pred: () => boolean | Promise<boolean>, ms: number): Promise<void> {
  const deadline = Date.now() + ms;
  while (!(await pred())) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 25));
  }
}

const canConnect = (path: string) =>
  new Promise<boolean>((resolve) => {
    const s = createConnection(path);
    s.once('connect', () => (s.destroy(), resolve(true)));
    s.once('error', () => resolve(false));
  });

/** Start the `aio-hold` CLI as its own process, the way `ensureOwnHoldDaemon` does. */
async function startDaemonProcess(socket: string, stateDir: string): Promise<{ child: ChildProcess; exited: Promise<number | null> }> {
  const { command, args } = resolveHoldDaemonCommand(['--socket', socket, '--state-dir', stateDir]);
  const child = spawn(command, args, { stdio: 'ignore' });
  const exited = new Promise<number | null>((resolve) => child.once('exit', (code) => resolve(code)));
  cleanups.push(() => {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  });
  await waitFor('aio-hold to listen', () => canConnect(socket), 30_000);
  return { child, exited };
}

function within<T>(p: Promise<T>, ms: number, what: string): Promise<T> {
  return Promise.race([p, new Promise<T>((_, reject) => setTimeout(() => reject(new Error(`${what} not within ${ms} ms`)), ms))]);
}

describe('aio-hold stops once what owns it is gone (AIO-3)', () => {
  it('exits within 10 s once its state directory (and the socket in it) is removed #RS-11', async () => {
    const dir = privDir();
    const stateDir = join(dir, 'state');
    const socket = join(stateDir, 'hold.sock');
    const { exited } = await startDaemonProcess(socket, stateDir);
    rmSync(stateDir, { recursive: true, force: true });
    expect(await within(exited, 10_000, 'aio-hold exit')).toBe(0);
  }, 45_000);

  it('exits once its socket is replaced by another, and leaves the new socket alone #RS-11', async () => {
    const dir = privDir();
    const socket = join(dir, 'hold.sock');
    const { exited } = await startDaemonProcess(socket, dir);
    // A successor binds beside it and takes the path over (a new inode at the same path).
    const successor: Server = await new Promise((resolve) => {
      const s = createServer((c) => c.destroy());
      s.listen(join(dir, 'next.sock'), () => resolve(s));
    });
    cleanups.push(() => new Promise((r) => successor.close(r)));
    renameSync(join(dir, 'next.sock'), socket);
    expect(await within(exited, 10_000, 'aio-hold exit')).toBe(0);
    expect(existsSync(socket)).toBe(true);
    expect(await canConnect(socket)).toBe(true);
  }, 45_000);
});

describe('aio-hold idle exit (AIO-3)', () => {
  it('stops after its idle period with no workers and no clients #RS-11', async () => {
    const socket = join(privDir(), 'hold.sock');
    const daemon = new HoldDaemon({ socketPath: socket, idleExitMs: 200 });
    await daemon.start();
    cleanups.push(() => daemon.stop());
    expect(await within(daemon.done, 5_000, 'idle stop')).toBe('idle');
    expect(existsSync(socket)).toBe(false);
  });

  it('never stops while a live worker is held, even with no client attached #RS-11', async () => {
    const socket = join(privDir(), 'hold.sock');
    const daemon = new HoldDaemon({ socketPath: socket, idleExitMs: 200, watchEveryMs: 50 });
    await daemon.start();
    cleanups.push(() => daemon.stop({ killWorkers: true }));
    const conn = await HoldConnection.connect(socket);
    await conn.hello('idle-test');
    const spawned = await conn.request({
      t: 'spawn',
      holdId: 'w-live',
      sessionId: 's-live',
      command: process.execPath,
      args: ['-e', 'setTimeout(() => {}, 60_000)'],
    });
    expect(spawned.t).toBe('spawn.ok');
    conn.destroy();

    let stopped: string | undefined;
    void daemon.done.then((why) => (stopped = why));
    await new Promise((r) => setTimeout(r, 1_000));
    expect(stopped).toBeUndefined();
    expect(daemon.listWorkers().filter((w) => w.alive)).toHaveLength(1);
    expect(await canConnect(socket)).toBe(true);
  });
});
