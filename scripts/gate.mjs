#!/usr/bin/env node
/**
 * The single local pre-merge gate (`pnpm gate`, docs/TESTING.md).
 *
 * Runs the full verification matrix locally with bounded workers and per-step wall-clock
 * deadlines so it passes reliably on both idle and CPU-saturated machines without hanging:
 *   1. build (TypeScript project references across the workspace)
 *   2. schema drift check (emitted JSON Schemas match committed files byte-for-byte)
 *   3. invariants check (docs/INVARIANTS.md <-> test tags & conformance scenarios)
 *   4. boundaries check (core-slimming import/vendor/dep guard)
 *   5. core test suite (`*.test.ts`, bounded workers)
 *   6. local test suite (`*.local.test.ts`, bounded workers)
 *   7. e2e test suite (`*.e2e.test.ts`, bounded workers)
 *   8. persona-plugin Go checks (`gofmt`, `go vet`, `go test -count=1 ./...`) when `go` is on PATH
 */
import { spawn, spawnSync } from 'node:child_process';
import { availableParallelism } from 'node:os';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CPUS = Math.max(1, availableParallelism());
const IS_WIN = process.platform === 'win32';

function positiveInt(envName, fallback) {
  const raw = process.env[envName];
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

const CORE_WORKERS = positiveInt('AIO_GATE_WORKERS', Math.max(2, Math.min(4, Math.floor(CPUS / 2))));
const E2E_WORKERS = positiveInt('AIO_GATE_E2E_WORKERS', Math.max(2, Math.min(4, Math.floor(CPUS / 2))));
const PNPM = IS_WIN ? 'pnpm.cmd' : 'pnpm';

const hasGo = spawnSync('go', ['version'], { stdio: 'ignore' }).status === 0;

/**
 * @typedef {{
 *   name: string;
 *   cmd: string;
 *   args: string[];
 *   cwd?: string;
 *   timeoutMs: number;
 *   shell?: boolean;
 *   expectEmptyStdout?: boolean;
 * }} GateStep
 */

/** @type {GateStep[]} */
const steps = [
  { name: 'build', cmd: PNPM, args: ['build'], timeoutMs: 180_000, shell: IS_WIN },
  { name: 'schema:check', cmd: process.execPath, args: ['scripts/emit-schema.mjs', '--check'], timeoutMs: 60_000 },
  { name: 'invariants:check', cmd: process.execPath, args: ['scripts/invariants.mjs', 'check'], timeoutMs: 60_000 },
  { name: 'boundaries:check', cmd: process.execPath, args: ['scripts/boundaries.mjs', 'check'], timeoutMs: 60_000 },
  {
    name: `test:core (workers=${CORE_WORKERS})`,
    cmd: PNPM,
    args: ['exec', 'vitest', 'run', '--project', 'core', `--maxWorkers=${CORE_WORKERS}`],
    timeoutMs: 480_000,
    shell: IS_WIN,
  },
  {
    name: `test:local (workers=${CORE_WORKERS})`,
    cmd: PNPM,
    args: ['exec', 'vitest', 'run', '--project', 'local', '--passWithNoTests', `--maxWorkers=${CORE_WORKERS}`],
    timeoutMs: 300_000,
    shell: IS_WIN,
  },
  {
    name: `test:e2e (workers=${E2E_WORKERS})`,
    cmd: PNPM,
    args: ['exec', 'vitest', 'run', '--project', 'e2e', '--passWithNoTests', `--maxWorkers=${E2E_WORKERS}`],
    timeoutMs: 900_000,
    shell: IS_WIN,
  },
];

if (hasGo) {
  steps.push(
    {
      name: 'persona-plugin:gofmt',
      cmd: 'gofmt',
      args: ['-l', '.'],
      cwd: resolve(ROOT, 'persona-plugin'),
      timeoutMs: 30_000,
      expectEmptyStdout: true,
    },
    {
      name: 'persona-plugin:go-vet',
      cmd: 'go',
      args: ['vet', './...'],
      cwd: resolve(ROOT, 'persona-plugin'),
      timeoutMs: 60_000,
    },
    {
      name: 'persona-plugin:go-test',
      cmd: 'go',
      args: ['test', '-count=1', './...'],
      cwd: resolve(ROOT, 'persona-plugin'),
      timeoutMs: 240_000,
    },
  );
}

/** Terminate child (and its POSIX process group) with SIGTERM -> 5s SIGKILL escalation. */
function killTree(child) {
  if (!child.pid) return () => {};
  const send = (sig) => {
    try {
      if (!IS_WIN) process.kill(-child.pid, sig);
      else child.kill(sig);
    } catch {
      // already exited
    }
  };
  send('SIGTERM');
  const force = setTimeout(() => send('SIGKILL'), 5_000);
  force.unref();
  return () => clearTimeout(force);
}

let interruptedSignal = null;

function runStep(step) {
  return new Promise((resolveStep) => {
    const t0 = Date.now();
    process.stdout.write(`\n[gate] === ${step.name} ===\n`);
    const child = spawn(step.cmd, step.args, {
      cwd: step.cwd ?? ROOT,
      stdio: step.expectEmptyStdout ? ['ignore', 'pipe', 'inherit'] : 'inherit',
      detached: !IS_WIN,
      shell: step.shell === true,
    });

    let capturedOut = '';
    if (step.expectEmptyStdout && child.stdout) {
      child.stdout.on('data', (d) => {
        capturedOut += String(d);
      });
    }

    let timedOut = false;
    let cancelForce = () => {};
    const timer = setTimeout(() => {
      timedOut = true;
      process.stderr.write(`\n[gate] TIMEOUT: ${step.name} exceeded ${Math.round(step.timeoutMs / 1000)}s\n`);
      cancelForce = killTree(child);
    }, step.timeoutMs);
    timer.unref();

    const onSignal = (sig) => {
      if (interruptedSignal) return;
      interruptedSignal = sig;
      process.stderr.write(`\n[gate] ${sig}: stopping ${step.name}...\n`);
      cancelForce = killTree(child);
    };
    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);

    const cleanup = () => {
      clearTimeout(timer);
      cancelForce();
      process.off('SIGINT', onSignal);
      process.off('SIGTERM', onSignal);
    };

    child.on('error', (err) => {
      cleanup();
      resolveStep({ name: step.name, ok: false, code: 1, ms: Date.now() - t0, detail: err.message });
    });

    child.on('exit', (code, signal) => {
      cleanup();
      if (step.expectEmptyStdout && capturedOut.trim().length > 0) {
        process.stderr.write(`unformatted files:\n${capturedOut}`);
        resolveStep({ name: step.name, ok: false, code: 1, ms: Date.now() - t0, detail: 'unformatted files' });
        return;
      }
      const ok = !timedOut && !interruptedSignal && code === 0;
      const detail = timedOut
        ? 'timeout'
        : interruptedSignal
          ? interruptedSignal
          : signal
            ? `signal ${signal}`
            : `exit ${code}`;
      resolveStep({ name: step.name, ok, code: ok ? 0 : (code ?? 1), ms: Date.now() - t0, detail });
    });
  });
}

const startedAt = Date.now();
/** @type {Array<{ name: string; ok: boolean; code: number; ms: number; detail: string }>} */
const results = [];
let failed = false;

for (const step of steps) {
  if (interruptedSignal) break;
  const res = await runStep(step);
  results.push(res);
  if (!res.ok) {
    failed = true;
    // Stop early if build failed (schema:check depends on fresh dist/) or interrupted.
    if (step.name === 'build' || interruptedSignal) break;
  }
}

if (interruptedSignal) {
  process.exit(interruptedSignal === 'SIGINT' ? 130 : 143);
}

const totalSec = ((Date.now() - startedAt) / 1000).toFixed(1);
process.stdout.write('\n[gate] Summary:\n');
for (const r of results) {
  const sec = (r.ms / 1000).toFixed(1).padStart(6);
  process.stdout.write(`  ${r.ok ? 'PASS' : 'FAIL'}  ${sec}s  ${r.name}${r.ok ? '' : ` (${r.detail})`}\n`);
}
if (!hasGo) {
  process.stdout.write('  SKIP          persona-plugin Go checks (`go` not on PATH)\n');
}
process.stdout.write(`[gate] ${failed ? 'FAILED' : 'PASSED'} in ${totalSec}s (cpus=${CPUS}, core/local workers=${CORE_WORKERS}, e2e workers=${E2E_WORKERS})\n`);
process.exit(failed ? 1 : 0);
