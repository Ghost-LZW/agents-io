import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { MAX_SOCKET_PATH_BYTES, findProcessesByEnv, socketPath, spawnTracked, tmpDir } from '../src/index.js';

/*
 * The helper tests use to own every process they start (packages/testkit/src/procs.ts). Each case
 * runs a child that leaves a detached grandchild ignoring SIGTERM, with a marker in its
 * environment, and checks that nothing carrying the marker is left: once through a whole Vitest
 * file (afterEach, afterAll), once through a plain `process.exit` (the exit hook).
 */

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..', '..');
const fixtures = join(here, 'fixtures', 'procs');
const loader = ['--experimental-transform-types', '--disable-warning=ExperimentalWarning', '--import', join(root, 'scripts', 'source-loader.mjs')];
const VITEST_BIN = join(root, 'node_modules', 'vitest', 'vitest.mjs');
const MARK = 'PROCS_E2E_MARK';

/** This environment minus Vitest's own variables (a nested run must not think it is a worker), plus a marker. */
function nestedEnv(mark: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, [MARK]: mark };
  for (const k of Object.keys(env)) if (k.startsWith('VITEST') || k === 'TEST') delete env[k];
  return env;
}

async function run(cmd: string, args: string[], env: NodeJS.ProcessEnv): Promise<{ code: number | null; out: string }> {
  const child = spawnTracked(cmd, args, { cwd: fixtures, env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  child.stdout!.on('data', (d: Buffer) => (out += d.toString('utf8')));
  child.stderr!.on('data', (d: Buffer) => (out += d.toString('utf8')));
  const code = await new Promise<number | null>((r) => child.once('exit', (c) => r(c)));
  return { code, out };
}

async function leftWith(mark: string, ms = 3_000): Promise<number[]> {
  const deadline = Date.now() + ms;
  for (;;) {
    const left = findProcessesByEnv(MARK, mark).map((r) => r.pid);
    if (!left.length || Date.now() > deadline) return left;
    await new Promise((r) => setTimeout(r, 100));
  }
}

const mark = () => `m${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;

describe('spawnTracked: a test file owns every process it starts', () => {
  it('stops a detached, SIGTERM-ignoring grandchild after the test (afterEach) and the file (afterAll)', async () => {
    expect(existsSync(VITEST_BIN), VITEST_BIN).toBe(true);
    const m = mark();
    const r = await run(process.execPath, [VITEST_BIN, 'run', '--root', fixtures, '--config', join(fixtures, 'vitest.config.mjs')], nestedEnv(m));
    expect(r.code, r.out).toBe(0);
    expect(await leftWith(m)).toEqual([]);
  }, 90_000);

  it('stops them when the process exits without afterAll (exit hook)', async () => {
    const m = mark();
    const r = await run(process.execPath, [...loader, join(fixtures, 'exit.ts')], nestedEnv(m));
    expect(r.code, r.out).toBe(0);
    expect(r.out).toMatch(/GRANDCHILD \d+/);
    expect(await leftWith(m)).toEqual([]);
  }, 60_000);
});

describe('tmpDir', () => {
  it('makes the directory under the hermetic TMPDIR, with room for socket paths', () => {
    const d = tmpDir('aio-pt-');
    expect(d.startsWith(tmpdir()) || d.startsWith(`/private${tmpdir()}`)).toBe(true);
    expect(existsSync(d)).toBe(true);
    expect(() => socketPath(join(d, 'run', 'aio.sock'))).not.toThrow();
    expect(() => socketPath(`/${'x'.repeat(MAX_SOCKET_PATH_BYTES)}`)).toThrow(/sun_path/);
  });
});

// A plain spawn (not spawnTracked) is still found through the worker's own owner mark.
it('a process started by other means inherits the file mark', async () => {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 60_000)'], { stdio: 'ignore', detached: true });
  child.unref();
  try {
    expect(findProcessesByEnv('TESTKIT_PROC_OWNER', process.env.TESTKIT_PROC_OWNER!).map((r) => r.pid)).toContain(child.pid);
  } finally {
    process.kill(child.pid!, 'SIGKILL');
  }
});
