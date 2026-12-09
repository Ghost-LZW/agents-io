import { spawnSync } from 'node:child_process';
import { chmodSync, symlinkSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { AIO_LAUNCHER_HELP, aioLauncher, invokedAsAio, shadowedAio } from '../src/main.js';
import { loader, root, tmp } from './helpers.js';

/*
 * The thin `aio` on a machine with only the executor: aio-exec invoked as `aio` (a link named aio)
 * answers `aio exec <op> …` itself, with no daemon package.
 */

const MAIN = join(root, 'packages', 'executor', 'src', 'main.ts');

async function capture(f: () => Promise<number>): Promise<{ code: number; out: string; err: string }> {
  let out = '';
  let err = '';
  const o = vi.spyOn(process.stdout, 'write').mockImplementation((s) => ((out += String(s)), true));
  const e = vi.spyOn(process.stderr, 'write').mockImplementation((s) => ((err += String(s)), true));
  try {
    return { code: await f(), out, err };
  } finally {
    o.mockRestore();
    e.mockRestore();
  }
}

describe('aio on a machine with only the executor', () => {
  it('knows it was invoked as aio: the script path under Node; the start name or own path of a compiled binary', () => {
    const node = { argv0: 'node', execPath: '/usr/bin/node' };
    expect(invokedAsAio({ ...node, argv: ['/usr/bin/node', '/home/u/.local/bin/aio', 'exec', 'run'] })).toBe(true);
    expect(invokedAsAio({ ...node, argv: ['/usr/bin/node', '/home/u/.local/bin/aio-exec', 'run'] })).toBe(false);
    expect(invokedAsAio({ ...node, argv: ['/usr/bin/node', '/x/executor/dist/main.js', 'run'] })).toBe(false);
    expect(invokedAsAio({ ...node, argv: ['/usr/bin/node', '/x/bin/aio-e2e'] })).toBe(false);
    // A compiled binary: argv[1] is inside the binary.
    const bun = { argv: ['bun', '/$bunfs/root/aio-exec', 'exec', 'run'] };
    expect(invokedAsAio({ ...bun, argv0: 'aio', execPath: '/home/u/.local/bin/aio-exec' })).toBe(true);
    expect(invokedAsAio({ ...bun, argv0: 'bun', execPath: '/home/u/.local/bin/aio' })).toBe(true);
    expect(invokedAsAio({ ...bun, argv0: 'bun', execPath: '/opt/bin/aio.exe' })).toBe(true);
    expect(invokedAsAio({ ...bun, argv0: 'aio-exec', execPath: '/home/u/.local/bin/aio-exec' })).toBe(false);
  });

  it('aio exec <op> is the executor\'s <op>; its usage names aio exec', async () => {
    const missing = join(tmp(), 'config.json');
    const status = await capture(() => aioLauncher(['exec', 'status', '--config', missing]));
    expect(status).toMatchObject({ code: 1, out: `no executor config at ${missing}\n` });
    const bare = await capture(() => aioLauncher(['exec']));
    expect(bare.code).toBe(2);
    expect(bare.out).toMatch(/^usage: aio exec join <invite link>/);
  });

  it('anything else: a short help saying this machine has only the executor', async () => {
    const out: string[] = [];
    const err: string[] = [];
    const o = { out: (s: string) => void out.push(s), err: (s: string) => void err.push(s) };
    expect(await aioLauncher([], {}, o)).toBe(0);
    expect(await aioLauncher(['--help'], {}, o)).toBe(0);
    expect(out).toEqual([AIO_LAUNCHER_HELP + '\n', AIO_LAUNCHER_HELP + '\n']);
    expect(AIO_LAUNCHER_HELP).toMatch(/only the executor/);
    expect(await aioLauncher(['serve'], {}, o)).toBe(2);
    expect(err.join('')).toBe(`aio: unknown command "serve" here\n${AIO_LAUNCHER_HELP}\n`);
  });

  it('a link ahead of the daemon\'s aio on PATH: the launcher names the hidden one (links to itself are itself)', async () => {
    const mine = tmp();
    const daemon = tmp();
    symlinkSync(MAIN, join(mine, 'aio'));
    writeFileSync(join(daemon, 'aio'), '#!/bin/sh\n');
    chmodSync(join(daemon, 'aio'), 0o755);
    const PATH = `${mine}${delimiter}${daemon}`;
    expect(shadowedAio(PATH, MAIN)).toBe(join(daemon, 'aio'));
    expect(shadowedAio(mine, MAIN)).toBeUndefined();
    expect(shadowedAio(PATH, join(mine, 'none'))).toBeUndefined();
    const err: string[] = [];
    expect(await aioLauncher(['serve'], { PATH }, { err: (s) => void err.push(s), self: MAIN })).toBe(2);
    expect(err.join('')).toContain(`the daemon's aio is ${join(daemon, 'aio')}: remove this link, or run that one\n`);
  });

  it('a link named aio to the program answers aio exec; one named aio-exec stays aio-exec', () => {
    const dir = tmp();
    const missing = join(dir, 'config.json');
    symlinkSync(MAIN, join(dir, 'aio'));
    symlinkSync(MAIN, join(dir, 'aio-exec'));
    const run = (name: string, args: string[]) => spawnSync(process.execPath, [...loader, join(dir, name), ...args], { encoding: 'utf8', timeout: 30_000 });
    const viaAio = run('aio', ['exec', 'status', '--config', missing]);
    expect([viaAio.status, viaAio.stdout]).toEqual([1, `no executor config at ${missing}\n`]);
    const other = run('aio', ['serve']);
    expect(other.status).toBe(2);
    expect(other.stderr).toContain('this machine has only the executor');
    const direct = run('aio-exec', ['status', '--config', missing]);
    expect([direct.status, direct.stdout]).toEqual([1, `no executor config at ${missing}\n`]);
  }, 20_000);
});
