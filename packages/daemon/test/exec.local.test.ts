import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';
import { main } from '../src/cli.js';
import { EXEC_INSTALL_HINT, handOver, packageExecutor, pathExecutor, resolveExecutorFile, type ExecTarget } from '../src/exec.js';
import { cli } from './cli-helpers.js';

/*
 * `aio exec <op> …` hands everything after `exec` to the executor program (aio-exec): argv as given,
 * the same stdio, its exit code, signals passed on.
 */

// Whether this workspace could resolve @agents-io/executor from the daemon (hoisting, a dev dependency)
// must not decide what these tests run: the package lookup finds nothing here, so `aio exec` through
// `main` takes the PATH route; the package route is tested with its own lookup.
vi.mock('node:module', async (importOriginal) => {
  const m = await importOriginal<typeof import('node:module')>();
  const createRequire = (from: string | URL) => {
    const r = m.createRequire(from);
    const base = r.resolve;
    const resolve = (id: string, o?: { paths?: string[] }) => {
      if (id.startsWith('@agents-io/executor')) throw Object.assign(new Error(`Cannot find module '${id}'`), { code: 'MODULE_NOT_FOUND' });
      return base(id, o);
    };
    return Object.assign(r, { resolve: Object.assign(resolve, { paths: r.resolve.paths }) });
  };
  return { ...m, createRequire, default: { ...m.default, createRequire } };
});

const dirs: string[] = [];
const tmp = () => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), 'aio-exec-cli-')));
  dirs.push(d);
  return d;
};
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

/** A fake `aio-exec` on a PATH directory: writes its arguments (one per line) and $AIO_EXEC_PROG to $RECORD, exits 7. */
function fakeOnPath(): { dir: string; record: string } {
  const dir = tmp();
  const bin = join(dir, 'bin');
  mkdirSync(bin);
  const file = join(bin, 'aio-exec');
  writeFileSync(file, `#!/bin/sh\nprintf '%s\\n' "$@" > "$RECORD"\nprintf '%s' "$AIO_EXEC_PROG" > "$RECORD.prog"\nexit 7\n`);
  chmodSync(file, 0o755);
  return { dir: bin, record: join(dir, 'record') };
}

const node = (script: string): ExecTarget => ({ command: process.execPath, args: ['-e', script], from: 'path' });

async function until(p: () => boolean, ms = 5000): Promise<void> {
  const end = Date.now() + ms;
  while (!p()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
}

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('aio exec: the hand-over to the executor', () => {
  it('runs the aio-exec on PATH with every argument after exec, unchanged, and exits with its code', async () => {
    const f = fakeOnPath();
    vi.stubEnv('PATH', `${f.dir}${delimiter}${process.env.PATH ?? ''}`);
    vi.stubEnv('RECORD', f.record);
    const argv = ['join', 'http://127.0.0.1:1/executor/join/aioi_x?a=1&b', '--no-run', '--state', '/s t', '--config', 'c.json', '', '-v'];
    const r = await cli(['exec', ...argv]);
    expect(r.code).toBe(7);
    expect(readFileSync(f.record, 'utf8')).toBe(argv.map((a) => a + '\n').join(''));
    // The executor's usage lines name `aio exec`, not aio-exec.
    expect(readFileSync(`${f.record}.prog`, 'utf8')).toBe('aio exec');
  });

  it('without an executor: one line on how to install it, exit 2', async () => {
    vi.stubEnv('PATH', tmp());
    const r = await cli(['exec', 'status']);
    expect(r.code).toBe(2);
    expect(r.err.trim()).toBe(EXEC_INSTALL_HINT);
    expect(r.err.trim().split('\n')).toHaveLength(1);
  });

  it('aio options before exec are a usage error (everything after exec is the executor\'s)', async () => {
    await expect(main(['--config', 'x.json', 'exec', 'run'])).rejects.toThrow(/after `aio exec <op>`/);
  });

  it('aio help lists aio exec', async () => {
    const r = await cli(['help']);
    expect(r.out).toMatch(/aio exec {6}join <invite link> \[--no-run\] \| run \| status \| observe/);
  });

  it('finds the executor package installed with the daemon: its aio-exec bin, run by this Node', async () => {
    const pkg = tmp();
    writeFileSync(join(pkg, 'package.json'), JSON.stringify({ name: '@agents-io/executor', bin: { 'aio-exec': './dist/main.js' } }));
    const resolveFrom = (id: string) => {
      if (id !== '@agents-io/executor/package.json') throw new Error('not found');
      return join(pkg, 'package.json');
    };
    // Not built: no bin file, so PATH is tried instead.
    expect(packageExecutor(resolveFrom)).toBeUndefined();
    mkdirSync(join(pkg, 'dist'));
    const record = join(pkg, 'record');
    writeFileSync(join(pkg, 'dist', 'main.js'), `require('node:fs').writeFileSync(${JSON.stringify(record)}, JSON.stringify(process.argv.slice(2))); process.exit(3);`);
    const t = packageExecutor(resolveFrom);
    expect(t).toEqual({ command: process.execPath, args: [join(pkg, 'dist', 'main.js')], from: 'package' });
    expect(packageExecutor(() => {
      throw new Error('Cannot find module');
    })).toBeUndefined();
    // A daemon compiled into one binary (not node or bun) would start itself again: no package route.
    expect(packageExecutor(resolveFrom, '/opt/bin/aio')).toBeUndefined();
    expect(packageExecutor(resolveFrom, '/opt/node/bin/node.exe')).toMatchObject({ command: '/opt/node/bin/node.exe', from: 'package' });
    expect(await handOver(['observe', '--json'], { target: t!, terminal: false })).toBe(3);
    expect(JSON.parse(readFileSync(record, 'utf8'))).toEqual(['observe', '--json']);
  });

  it("the executor of the daemon's own tree when nothing links it into the daemon's modules (a release slot)", () => {
    // (The mock above hides @agents-io/executor itself: the tree's package is given another name here.)
    const root = tmp();
    mkdirSync(join(root, 'packages', 'daemon', 'dist'), { recursive: true });
    mkdirSync(join(root, 'packages', 'executor', 'dist'), { recursive: true });
    const from = pathToFileURL(join(root, 'packages', 'daemon', 'dist', 'exec.js')).href;
    // A tree without one: not found (another tree: Node keeps what it read of a directory's package.json).
    const bare = tmp();
    mkdirSync(join(bare, 'packages', 'daemon', 'dist'), { recursive: true });
    expect(() => resolveExecutorFile('tree-exec/package.json', pathToFileURL(join(bare, 'packages', 'daemon', 'dist', 'exec.js')).href)).toThrow();
    const manifest = { name: 'tree-exec', bin: { 'aio-exec': './dist/main.js' }, exports: { '.': './dist/main.js', './package.json': './package.json' } };
    writeFileSync(join(root, 'packages', 'executor', 'package.json'), JSON.stringify(manifest));
    writeFileSync(join(root, 'packages', 'executor', 'dist', 'main.js'), '');
    const own = realpathSync(join(root, 'packages', 'executor'));
    expect(realpathSync(resolveExecutorFile('tree-exec/package.json', from))).toBe(join(own, 'package.json'));
    expect(() => resolveExecutorFile('other-exec/package.json', from)).toThrow();
    const t = packageExecutor((id) => resolveExecutorFile(id.replace('@agents-io/executor', 'tree-exec'), from));
    expect(t && { ...t, args: t.args.map((a) => realpathSync(a)) }).toEqual({ command: process.execPath, args: [join(own, 'dist', 'main.js')], from: 'package' });
  });

  it('PATH: the first executable aio-exec; a file that is not executable is skipped', () => {
    const a = tmp();
    const b = fakeOnPath().dir;
    writeFileSync(join(a, 'aio-exec'), 'not executable');
    expect(pathExecutor(`${a}${delimiter}${b}`)).toEqual({ command: join(b, 'aio-exec'), args: [], from: 'path' });
    expect(pathExecutor(a)).toBeUndefined();
    expect(pathExecutor(undefined)).toBeUndefined();
  });

  it('signals: SIGTERM always passed on; Ctrl-C at a terminal not again (the terminal sent it to the executor already)', async () => {
    const dir = tmp();
    const ready = join(dir, 'ready');
    const record = join(dir, 'record');
    const script = `const fs = require('node:fs');
      for (const s of ['SIGINT', 'SIGTERM']) process.on(s, () => { fs.appendFileSync(${JSON.stringify(record)}, s + '\\n'); if (s === 'SIGTERM') process.exit(5); });
      fs.writeFileSync(${JSON.stringify(ready)}, '1'); setInterval(() => {}, 1000);`;
    const signals = new EventEmitter();
    const ended = handOver([], { target: node(script), signals: signals as unknown as NodeJS.Process, terminal: true });
    await until(() => existsSync(ready));
    signals.emit('SIGINT');
    signals.emit('SIGTERM');
    expect(await ended).toBe(5);
    expect(readFileSync(record, 'utf8')).toBe('SIGTERM\n');
    // Its listeners are gone once the executor ended.
    expect(signals.listenerCount('SIGINT') + signals.listenerCount('SIGTERM')).toBe(0);
  });

  it('signals: not at a terminal, SIGINT is passed on too', async () => {
    const dir = tmp();
    const ready = join(dir, 'ready');
    const script = `process.on('SIGINT', () => process.exit(6)); require('node:fs').writeFileSync(${JSON.stringify(ready)}, '1'); setInterval(() => {}, 1000);`;
    const signals = new EventEmitter();
    const ended = handOver([], { target: node(script), signals: signals as unknown as NodeJS.Process, terminal: false });
    await until(() => existsSync(ready));
    signals.emit('SIGINT');
    expect(await ended).toBe(6);
  });

  it('where it can, aio becomes the executor (execve): its path, the arguments after its name, the env with AIO_EXEC_PROG; nothing is spawned', async () => {
    const f = fakeOnPath();
    const t = pathExecutor(f.dir)!;
    const calls: Array<{ file: string; args: string[]; env: NodeJS.ProcessEnv }> = [];
    class Replaced extends Error {}
    const ended = handOver(['run', '--verbose'], {
      target: t,
      env: { RECORD: f.record, KEEP: 'x', GONE: undefined },
      execve: (file, args, env) => {
        calls.push({ file, args, env });
        throw new Replaced();
      },
      signals: new EventEmitter() as unknown as NodeJS.Process,
      terminal: false,
    });
    expect(calls).toEqual([{ file: t.command, args: [t.command, 'run', '--verbose'], env: { RECORD: f.record, KEEP: 'x', AIO_EXEC_PROG: 'aio exec' } }]);
    // A refused execve (it threw): the executor runs as a child instead.
    expect(await ended).toBe(7);
    expect(readFileSync(f.record, 'utf8')).toBe('run\n--verbose\n');
  });

  it.skipIf(process.platform === 'win32')('execve for real: the executor runs in aio\'s process (the same pid), with the same arguments', () => {
    const dir = tmp();
    const fake = join(dir, 'aio-exec');
    // Prints its own pid and then its arguments.
    writeFileSync(fake, `#!/bin/sh\nprintf '%s|' "$$" "$@"\n`);
    chmodSync(fake, 0o755);
    const script = `import { writeSync } from 'node:fs';
      import { handOver } from ${JSON.stringify(new URL('../src/exec.ts', import.meta.url).href)};
      writeSync(1, process.pid + '|');
      handOver(process.argv.slice(1), { target: { command: ${JSON.stringify(fake)}, args: [], from: 'path' }, execve: (f, a, e) => process.execve(f, a, e) }).then((c) => process.exit(c));`;
    const r = spawnSync(process.execPath, ['--no-warnings', '--input-type=module', '-e', script, 'observe', 'a b', ''], { encoding: 'utf8', timeout: 30_000 });
    expect(r.status, r.stderr).toBe(0);
    const [pid, ...rest] = r.stdout.split('|');
    expect(rest).toEqual([pid, 'observe', 'a b', '', '']);
  });

  it('an executor ended by a signal ends aio by the same signal (else 128 + its number)', async () => {
    const raised: string[] = [];
    const code = await handOver([], { target: node(`process.kill(process.pid, 'SIGTERM')`), signals: new EventEmitter() as unknown as NodeJS.Process, terminal: false, raise: (s) => void raised.push(s) });
    expect(raised).toEqual(['SIGTERM']);
    expect(code).toBe(143);
  });
});
