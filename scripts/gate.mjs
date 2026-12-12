#!/usr/bin/env node
/**
 * The whole local gate (`pnpm gate`, docs/TESTING.md). It is not a condition of a merge: it runs against `main`
 * after the merge, and a red `main` is fixed forward. Documents do not block it either: the two document checks
 * (schema drift, invariants) print what they find and mark it REPORT in the summary, without failing the gate.
 *
 * Runs the full verification matrix locally with bounded workers, per-step wall-clock deadlines,
 * a strict allow-list hermetic environment (`scripts/hermetic-env.mjs`), and a canary/real-home
 * guard so it passes reliably on idle, CPU-saturated, or multiplexer/coding-agent shells without
 * ever touching a person's real configuration or dialing external services:
 *   1. build (TypeScript project references across the workspace)
 *   2. schema drift check (emitted JSON Schemas match committed files byte-for-byte), reported only
 *   3. invariants check (docs/INVARIANTS.md <-> test tags & conformance scenarios), reported only
 *   4. boundaries check (core-slimming import/vendor/dep guard)
 *   5. core test suite (`*.test.ts`, bounded workers)
 *   6. local test suite (`*.local.test.ts`, bounded workers)
 *   7. e2e test suite (`*.e2e.test.ts`, bounded workers)
 *   8. persona-plugin Go checks (`gofmt`, `go vet`, `go test -count=1 ./...`) when `go` is on PATH
 *   9. hermetic:canary guard (canary tree untouched & real-home harness roots unchanged)
 */
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { availableParallelism, homedir, tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildHermeticEnv,
  createCanaryScaffold,
  diffRealHomeHarnessRoots,
  snapshotRealHomeHarnessRoots,
  verifyCanaryUntouched,
} from './hermetic-env.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const CPUS = Math.max(1, availableParallelism());
const IS_WIN = process.platform === 'win32';
const ORIG_ENV = { ...process.env };
const REAL_HOME = ORIG_ENV.HOME?.trim() || homedir();

function positiveInt(envName, fallback) {
  const raw = ORIG_ENV[envName];
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

const CORE_WORKERS = positiveInt('AIO_GATE_WORKERS', Math.max(2, Math.min(4, Math.floor(CPUS / 2))));
const LOCAL_WORKERS = positiveInt('AIO_GATE_LOCAL_WORKERS', CORE_WORKERS);
const E2E_WORKERS = positiveInt('AIO_GATE_E2E_WORKERS', Math.max(2, Math.min(4, Math.floor(CPUS / 2))));

const TSC_BIN = resolve(ROOT, 'node_modules', 'typescript', 'bin', 'tsc');
const VITEST_BIN = resolve(ROOT, 'node_modules', 'vitest', 'vitest.mjs');

const hasGo = spawnSync('go', ['version'], { stdio: 'ignore', env: ORIG_ENV }).status === 0;

/** Read a single `go env <var>` value from the caller's Go toolchain before sandboxing HOME. */
function readGoEnv(name) {
  const r = spawnSync('go', ['env', name], { encoding: 'utf8', env: ORIG_ENV });
  if (r.status !== 0) return undefined;
  const v = (r.stdout ?? '').trim();
  return v.length > 0 ? v : undefined;
}

// Create the gate run directory with sibling `t/` (TMPDIR, kept short for Unix sun_path limits)
// and `canary/` (outside TMPDIR).
const tmpBase = !IS_WIN && existsSync('/tmp') ? '/tmp' : tmpdir();
const GATE_RUN_DIR = realpathSync(mkdtempSync(join(tmpBase, 'aio-g-')));
const TEST_TMP_DIR = join(GATE_RUN_DIR, 't');
mkdirSync(TEST_TMP_DIR, { recursive: true, mode: 0o755 });
const GO_CACHE_DIR = ORIG_ENV.AIO_GATE_GO_CACHE || join(GATE_RUN_DIR, 'go-cache');
mkdirSync(GO_CACHE_DIR, { recursive: true, mode: 0o755 });
const GO_HOME_DIR = join(GATE_RUN_DIR, 'go-home');
const GO_XDG_CONFIG_DIR = join(GATE_RUN_DIR, 'go-xdg-config');
mkdirSync(GO_HOME_DIR, { recursive: true, mode: 0o755 });
mkdirSync(GO_XDG_CONFIG_DIR, { recursive: true, mode: 0o755 });
// Disable Go 1.27 local telemetry counter writes inside the temporary Go home/config dirs.
const GO_EXPECTED_HOME_DIRS = new Set([
  GO_HOME_DIR,
  join(GO_HOME_DIR, 'Library'),
  join(GO_HOME_DIR, 'Library', 'Application Support'),
  join(GO_HOME_DIR, 'Library', 'Application Support', 'go'),
  join(GO_HOME_DIR, 'Library', 'Application Support', 'go', 'telemetry'),
]);
const GO_EXPECTED_XDG_DIRS = new Set([
  GO_XDG_CONFIG_DIR,
  join(GO_XDG_CONFIG_DIR, 'go'),
  join(GO_XDG_CONFIG_DIR, 'go', 'telemetry'),
]);
const GO_EXPECTED_FILES = new Set([
  join(GO_HOME_DIR, 'Library', 'Application Support', 'go', 'telemetry', 'mode'),
  join(GO_XDG_CONFIG_DIR, 'go', 'telemetry', 'mode'),
]);
for (const telDir of [
  join(GO_HOME_DIR, 'Library', 'Application Support', 'go', 'telemetry'),
  join(GO_XDG_CONFIG_DIR, 'go', 'telemetry'),
]) {
  mkdirSync(telDir, { recursive: true, mode: 0o755 });
  writeFileSync(join(telDir, 'mode'), 'off\n');
}
const GO_ENV_FILE = join(GATE_RUN_DIR, 'go-env');

const CANARY = createCanaryScaffold(GATE_RUN_DIR);

// Snapshot the caller's real-home harness roots before any step runs.
const REAL_HOME_BEFORE = snapshotRealHomeHarnessRoots(REAL_HOME, ORIG_ENV);

// Build the strict allow-list hermetic environment with HOME, XDG_*, and known harness config
// directory variables pointed into the canary tree (outside TEST_TMP_DIR).
const GATE_ENV = buildHermeticEnv(ORIG_ENV, {
  home: CANARY.dirs.HOME,
  xdgConfigHome: CANARY.dirs.XDG_CONFIG_HOME,
  xdgStateHome: CANARY.dirs.XDG_STATE_HOME,
  xdgCacheHome: CANARY.dirs.XDG_CACHE_HOME,
  xdgDataHome: CANARY.dirs.XDG_DATA_HOME,
  xdgRuntimeDir: CANARY.dirs.XDG_RUNTIME_DIR,
  tmpDir: TEST_TMP_DIR,
  hermeticRoot: CANARY.canaryRoot,
  canaryRoot: CANARY.canaryRoot,
  canaryConfigDirs: CANARY.dirs,
});

// Fail fast if any forbidden external-service or multiplexer variable somehow entered GATE_ENV.
const FORBIDDEN_PREFIXES = ['ANTHROPIC_', 'OPENAI_', 'HERDR_', 'TMUX', 'ZELLIJ', 'WEZTERM_', 'KITTY_'];
const FORBIDDEN_EXACT = new Set(['CLAUDECODE', 'CLAUDE_PID']);
const leaked = Object.keys(GATE_ENV).filter(
  (k) => FORBIDDEN_EXACT.has(k) || FORBIDDEN_PREFIXES.some((p) => k.startsWith(p)),
);
if (leaked.length > 0) {
  rmSync(GATE_RUN_DIR, { recursive: true, force: true });
  process.stderr.write(`[gate] FATAL: forbidden env vars leaked into hermetic env: ${leaked.join(', ')}\n`);
  process.exit(1);
}

/** Go steps share the same allow-list + canary harness vars, with telemetry-off Go home and dedicated GOCACHE. */
const GO_ENV = hasGo
  ? buildHermeticEnv(ORIG_ENV, {
      home: GO_HOME_DIR,
      xdgConfigHome: GO_XDG_CONFIG_DIR,
      xdgStateHome: CANARY.dirs.XDG_STATE_HOME,
      xdgCacheHome: CANARY.dirs.XDG_CACHE_HOME,
      xdgDataHome: CANARY.dirs.XDG_DATA_HOME,
      xdgRuntimeDir: CANARY.dirs.XDG_RUNTIME_DIR,
      tmpDir: TEST_TMP_DIR,
      hermeticRoot: CANARY.canaryRoot,
      canaryRoot: CANARY.canaryRoot,
      canaryConfigDirs: CANARY.dirs,
      includeGo: true,
      extra: {
        ...(readGoEnv('GOROOT') ? { GOROOT: readGoEnv('GOROOT') } : {}),
        ...(readGoEnv('GOPATH') ? { GOPATH: readGoEnv('GOPATH') } : {}),
        ...(readGoEnv('GOMODCACHE') ? { GOMODCACHE: readGoEnv('GOMODCACHE') } : {}),
        ...(readGoEnv('GOPROXY') ? { GOPROXY: readGoEnv('GOPROXY') } : {}),
        ...(readGoEnv('GOSUMDB') ? { GOSUMDB: readGoEnv('GOSUMDB') } : {}),
        GOCACHE: GO_CACHE_DIR,
        GOTMPDIR: TEST_TMP_DIR,
        GOENV: GO_ENV_FILE,
        GOTELEMETRY: 'off',
      },
    })
  : GATE_ENV;

/**
 * @typedef {{
 *   name: string;
 *   cmd: string;
 *   args: string[];
 *   cwd?: string;
 *   env?: Record<string, string>;
 *   timeoutMs: number;
 *   shell?: boolean;
 *   expectEmptyStdout?: boolean;
 *   report?: boolean;
 * }} GateStep
 */

/** @type {GateStep[]} */
const steps = [
  { name: 'build', cmd: process.execPath, args: [TSC_BIN, '-b'], timeoutMs: 180_000 },
  { name: 'schema:check', cmd: process.execPath, args: ['scripts/emit-schema.mjs', '--check'], timeoutMs: 60_000, report: true },
  { name: 'invariants:check', cmd: process.execPath, args: ['scripts/invariants.mjs', 'check'], timeoutMs: 60_000, report: true },
  { name: 'boundaries:check', cmd: process.execPath, args: ['scripts/boundaries.mjs', 'check'], timeoutMs: 60_000 },
  {
    name: `test:core (workers=${CORE_WORKERS})`,
    cmd: process.execPath,
    args: [VITEST_BIN, 'run', '--project', 'core', `--maxWorkers=${CORE_WORKERS}`],
    timeoutMs: 480_000,
  },
  {
    name: `test:local (workers=${LOCAL_WORKERS})`,
    cmd: process.execPath,
    args: [VITEST_BIN, 'run', '--project', 'local', '--passWithNoTests', `--maxWorkers=${LOCAL_WORKERS}`],
    timeoutMs: 300_000,
  },
  {
    name: `test:e2e (workers=${E2E_WORKERS})`,
    cmd: process.execPath,
    args: [VITEST_BIN, 'run', '--project', 'e2e', '--passWithNoTests', `--maxWorkers=${E2E_WORKERS}`],
    timeoutMs: 900_000,
  },
];

if (hasGo) {
  steps.push(
    {
      name: 'persona-plugin:gofmt',
      cmd: 'gofmt',
      args: ['-l', '.'],
      cwd: resolve(ROOT, 'persona-plugin'),
      env: GO_ENV,
      timeoutMs: 30_000,
      expectEmptyStdout: true,
    },
    {
      name: 'persona-plugin:go-vet',
      cmd: 'go',
      args: ['vet', './...'],
      cwd: resolve(ROOT, 'persona-plugin'),
      env: GO_ENV,
      timeoutMs: 60_000,
    },
    {
      name: 'persona-plugin:go-test',
      cmd: 'go',
      args: ['test', '-count=1', './...'],
      cwd: resolve(ROOT, 'persona-plugin'),
      env: GO_ENV,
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
      env: step.env ?? GATE_ENV,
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
      interruptedSignal ??= sig;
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

function checkHermeticity() {
  const t0 = Date.now();
  process.stdout.write('\n[gate] === hermetic:canary ===\n');
  const canaryViolations = [
    ...verifyCanaryUntouched(CANARY.canaryRoot, CANARY.expectedDirs),
    ...verifyCanaryUntouched(GO_HOME_DIR, GO_EXPECTED_HOME_DIRS).filter((p) => !GO_EXPECTED_FILES.has(p)),
    ...verifyCanaryUntouched(GO_XDG_CONFIG_DIR, GO_EXPECTED_XDG_DIRS).filter((p) => !GO_EXPECTED_FILES.has(p)),
  ];
  const realHomeAfter = snapshotRealHomeHarnessRoots(REAL_HOME, ORIG_ENV);
  const realHomeViolations = diffRealHomeHarnessRoots(REAL_HOME_BEFORE, realHomeAfter);
  const ok = canaryViolations.length === 0 && realHomeViolations.length === 0;

  if (!ok) {
    if (canaryViolations.length > 0) {
      process.stderr.write(`[gate] HERMETIC VIOLATION: canary tree was modified (${CANARY.canaryRoot}):\n`);
      for (const p of canaryViolations) {
        process.stderr.write(`  - ${p}\n`);
      }
    }
    if (realHomeViolations.length > 0) {
      process.stderr.write('[gate] HERMETIC VIOLATION: real-home harness/config roots changed during gate:\n');
      for (const v of realHomeViolations) {
        process.stderr.write(`  - ${v}\n`);
      }
    }
  } else {
    process.stdout.write(`[gate] canary untouched (${CANARY.canaryRoot}); real-home harness roots unchanged.\n`);
  }

  return {
    name: 'hermetic:canary',
    ok,
    code: ok ? 0 : 1,
    ms: Date.now() - t0,
    detail: ok
      ? 'ok'
      : `${canaryViolations.length} canary + ${realHomeViolations.length} real-home violation(s)`,
  };
}

const startedAt = Date.now();
/** @type {Array<{ name: string; ok: boolean; code: number; ms: number; detail: string; report?: boolean }>} */
const results = [];
let failed = false;

async function runLane(lane) {
  const completed = [];
  for (const step of lane) {
    if (interruptedSignal) break;
    const res = await runStep(step);
    completed.push(step.report ? { ...res, report: true } : res);
    if (!res.ok && !step.report) {
      failed = true;
      // Stop early if build failed (schema:check depends on fresh dist/) or interrupted.
      if (step.name === 'build' || interruptedSignal) break;
    }
  }

  return completed;
}

try {
  if (ORIG_ENV.AIO_GATE_PARALLEL === '1') {
    const firstTest = steps.findIndex(step => step.name.startsWith('test:'));
    results.push(...await runLane(steps.slice(0, firstTest)));
    if (results[0]?.ok && !interruptedSignal) {
      const rest = steps.slice(firstTest);
      const lanes = rest.filter(step => step.name.startsWith('test:')).map(step => [step]);
      lanes.push(rest.filter(step => !step.name.startsWith('test:')));
      results.push(...(await Promise.all(lanes.map(runLane))).flat());
    }
  } else {
    results.push(...await runLane(steps));
  }
  if (!interruptedSignal) {
    const guardRes = checkHermeticity();
    results.push(guardRes);
    if (!guardRes.ok) failed = true;
  }
} finally {
  try {
    rmSync(GATE_RUN_DIR, { recursive: true, force: true });
  } catch {
    // best-effort cleanup
  }
}

if (interruptedSignal) {
  process.exit(interruptedSignal === 'SIGINT' ? 130 : 143);
}

const totalSec = ((Date.now() - startedAt) / 1000).toFixed(1);
process.stdout.write('\n[gate] Summary:\n');
for (const r of results) {
  const sec = (r.ms / 1000).toFixed(1).padStart(6);
  const verdict = r.ok ? 'PASS' : r.report ? 'REPORT' : 'FAIL';
  process.stdout.write(`  ${verdict.padEnd(6)}  ${sec}s  ${r.name}${r.ok ? '' : ` (${r.detail})`}\n`);
}
if (!hasGo) {
  process.stdout.write('  SKIP             persona-plugin Go checks (`go` not on PATH)\n');
}
process.stdout.write(`[gate] ${failed ? 'FAILED' : 'PASSED'} in ${totalSec}s (cpus=${CPUS}, core workers=${CORE_WORKERS}, local workers=${LOCAL_WORKERS}, e2e workers=${E2E_WORKERS})\n`);
process.exit(failed ? 1 : 0);
