import { execFile, spawn, spawnSync, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/*
 * Tests own every process they start.
 *
 * `spawnTracked` starts a child in its own process group and records it with the current Vitest
 * file (whose hooks a setup file registered with `registerVitestCleanup`): the child (and everything it started) is stopped after the test that started it, or after
 * the file when it was started outside a test (`beforeAll`), with SIGTERM to the group and SIGKILL
 * two seconds later. If the worker exits or is signalled before that, a synchronous exit hook
 * SIGKILLs them.
 *
 * Detached descendants (a keeper's daemons, an executor's hold daemon, a fixture's double-forked
 * stub) leave the child's process group, and once their parent is gone, its tree too. They are
 * found by their environment: every tracked child carries `TESTKIT_PROC_OWNER=<file>.<n>`, and the
 * worker itself carries `TESTKIT_PROC_OWNER=<file>` so that what a test starts by other means
 * inherits it. The variable has no `AIO_` prefix, so the tests' own `AIO_*` scrubbing keeps it.
 *
 * `tmpDir` makes a directory under `os.tmpdir()` (the hermetic `TMPDIR` of the test run, already
 * short) instead of `/tmp`, and checks that it leaves room for Unix socket paths.
 */

/** Environment variable marking the processes a test file owns. */
export const PROC_OWNER_ENV = 'TESTKIT_PROC_OWNER';

/** `sun_path` budget: 104 bytes on macOS (108 on Linux), including the terminating NUL. */
export const MAX_SOCKET_PATH_BYTES = process.platform === 'darwin' ? 103 : 107;

/** Bytes a `tmpDir` must leave for the socket paths tests build under it (`/data/run/aio.sock`, `/slots/k.sock`, …). */
export const SOCKET_PATH_ROOM = 48;

/** Grace between SIGTERM and SIGKILL. */
export const STOP_GRACE_MS = 2_000;

type Lifetime = 'test' | 'file';

interface Owned {
  pid: number;
  /** Process group to signal (`pid` for a child started by `spawnTracked`). */
  pgid?: number;
  /** Owner mark in its environment (children started by `spawnTracked`). */
  mark?: string;
  lifetime: Lifetime;
}

/**
 * In a Vitest worker, as opposed to a process a test started (which may carry Vitest's variables
 * and import this module too, e.g. a fixture importing the fakes): only a worker marks itself.
 */
const inVitestWorker = typeof (globalThis as { __vitest_worker__?: unknown }).__vitest_worker__ === 'object';
const inherited = process.env[PROC_OWNER_ENV];
const ownMark = `${process.pid.toString(36)}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
/** Nested under an inherited mark, so whoever owns this process owns what it starts too. */
const fileMark = inherited ? `${inherited}.${ownMark}` : ownMark;
if (inVitestWorker) process.env[PROC_OWNER_ENV] = fileMark;

let seq = 0;
let inTest = false;
let pendingSweep = false;
let hooksOnExit = false;
const owned: Owned[] = [];
const dirs: { path: string; lifetime: Lifetime }[] = [];

/** The hook registrars of the running Vitest (`import { beforeEach, afterEach, afterAll } from 'vitest'`). */
export interface VitestHooks {
  beforeEach(fn: () => unknown): unknown;
  afterEach(fn: () => unknown, timeout?: number): unknown;
  afterAll(fn: () => unknown, timeout?: number): unknown;
}

/**
 * Register the cleanup with the current Vitest file: after each test, stop what it started; after
 * the file, what the file started. Called once per test file by a Vitest setup file
 * (`scripts/vitest-procs-setup.mjs` here) with that Vitest's own hook functions, so this module never
 * imports Vitest itself (a workspace that links these sources may run another copy of it). Without
 * it, the exit hook still stops everything when the worker exits.
 */
export function registerVitestCleanup(hooks: VitestHooks): void {
  hooks.beforeEach(() => {
    inTest = true;
  });
  hooks.afterEach(async () => {
    inTest = false;
    await cleanup('test');
  }, 60_000);
  hooks.afterAll(async () => {
    await cleanup('file');
  }, 60_000);
}

/** What a spawn started now is owned by: the running test, or the file. */
function currentLifetime(requested?: Lifetime): Lifetime {
  return requested ?? (inTest ? 'test' : 'file');
}

export interface SpawnTrackedOptions extends SpawnOptions {
  /** Stop it after the current test (default inside a test) or after the file (default elsewhere). */
  lifetime?: Lifetime;
}

/**
 * `spawn`, in the child's own process group, owned by the current test (or file): stopped after it
 * with SIGTERM to the group, then SIGKILL; also on worker exit. Works for children meant to be
 * detached (keepers, daemons, executors); their own detached descendants are found by
 * `TESTKIT_PROC_OWNER` in their environment.
 */
export function spawnTracked(command: string, args: readonly string[] = [], options: SpawnTrackedOptions = {}): ChildProcess {
  const { lifetime, ...rest } = options;
  const mark = `${fileMark}.${++seq}`;
  const env = { ...(rest.env ?? process.env), [PROC_OWNER_ENV]: mark };
  const child = spawn(command, args, { ...rest, env, detached: process.platform !== 'win32' });
  if (child.pid) {
    owned.push({ pid: child.pid, pgid: process.platform === 'win32' ? undefined : child.pid, mark, lifetime: currentLifetime(lifetime) });
    armExitHooks();
  }
  return child;
}

/**
 * Own a process started by something else (a keeper's daemon, a hold daemon read from its record):
 * stopped with the rest of the test's (or file's) processes; its group too when it leads one.
 */
export function trackPid(pid: number | undefined, lifetime?: Lifetime): void {
  if (!pid || !Number.isInteger(pid) || pid <= 1 || pid === process.pid) return;
  owned.push({ pid, lifetime: currentLifetime(lifetime) });
  armExitHooks();
}

/** A directory under `os.tmpdir()` (the run's hermetic TMPDIR), removed after the test (or file) that made it. */
export function tmpDir(prefix = 'aio-t-', lifetime?: Lifetime): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  dirs.push({ path: dir, lifetime: currentLifetime(lifetime) });
  const room = MAX_SOCKET_PATH_BYTES - Buffer.byteLength(dir, 'utf8');
  if (room < SOCKET_PATH_ROOM) {
    throw new Error(
      `tmpDir: ${dir} leaves ${room} bytes for Unix socket paths (need ${SOCKET_PATH_ROOM}; sun_path limit ${MAX_SOCKET_PATH_BYTES}); shorten TMPDIR or the prefix`,
    );
  }
  return dir;
}

/** `path`, after checking it fits a Unix socket address (`sun_path`). */
export function socketPath(path: string): string {
  const bytes = Buffer.byteLength(path, 'utf8');
  if (bytes > MAX_SOCKET_PATH_BYTES) {
    throw new Error(`socket path ${path} is ${bytes} bytes, over the ${MAX_SOCKET_PATH_BYTES}-byte sun_path limit`);
  }
  return path;
}

/** Whether `pid` is alive (a zombie counts until reaped). */
export function isAlive(pid: number | undefined): boolean {
  if (!pid || !Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Send `signal` to the process group `pid` leads, or to `pid` alone when it leads none. Never to this process. */
export function signalGroup(pid: number | undefined, signal: NodeJS.Signals): void {
  if (!pid || !Number.isInteger(pid) || pid <= 1 || pid === process.pid) return;
  if (process.platform !== 'win32') {
    try {
      process.kill(-pid, signal);
      return;
    } catch {
      // not a group leader (or gone)
    }
  }
  try {
    process.kill(pid, signal);
  } catch {
    // gone
  }
}

/** Resolves when `pid` has exited, or after `timeoutMs`; true when it has exited. */
export async function waitExit(pid: number | undefined, timeoutMs = STOP_GRACE_MS): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (isAlive(pid)) {
    if (Date.now() >= deadline) return false;
    await sleep(25);
  }
  return true;
}

/**
 * Stop a child and its process group now: SIGTERM (or `signal`), then SIGKILL after `graceMs`.
 * For a `ChildProcess`, waits for its `exit` too.
 */
export async function stopTracked(
  target: ChildProcess | number | undefined,
  opts: { signal?: NodeJS.Signals; graceMs?: number } = {},
): Promise<void> {
  const child = typeof target === 'object' ? target : undefined;
  const pid = typeof target === 'object' ? target.pid : target;
  if (!pid) return;
  const exited = () => (child ? child.exitCode !== null || child.signalCode !== null : !isAlive(pid));
  if (exited() && !groupAlive(pid)) return;
  signalGroup(pid, opts.signal ?? 'SIGTERM');
  const deadline = Date.now() + (opts.graceMs ?? STOP_GRACE_MS);
  while (Date.now() < deadline && (!exited() || groupAlive(pid))) await sleep(25);
  if (!exited() || groupAlive(pid)) {
    signalGroup(pid, 'SIGKILL');
    const killDeadline = Date.now() + 1_000;
    while (Date.now() < killDeadline && !exited()) await sleep(25);
  }
}

// ---- process table ----------------------------------------------------------

export interface ProcRow {
  pid: number;
  ppid: number;
  pgid: number;
  /** `TESTKIT_PROC_OWNER` in its environment, when readable. */
  owner?: string;
  /** The full environment-bearing line (`ps -E`) or the environment (`/proc`), for `findProcessesByEnv`. */
  env: string;
}

const PS_ARGS_DARWIN = ['-Eww', '-Ao', 'pid=,ppid=,pgid=,command='];
const PS_ARGS_LINUX = ['-Ao', 'pid=,ppid=,pgid='];

function parsePs(out: string): ProcRow[] {
  const rows: ProcRow[] = [];
  for (const line of out.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s?(.*)$/.exec(line);
    if (!m) continue;
    const pid = Number(m[1]);
    let env = m[4] ?? '';
    if (process.platform === 'linux') {
      try {
        env = readFileSync(`/proc/${pid}/environ`, 'latin1').split('\0').join(' ');
      } catch {
        env = '';
      }
    }
    const owner = new RegExp(`(?:^|\\s)${PROC_OWNER_ENV}=(\\S+)`).exec(env)?.[1];
    rows.push({ pid, ppid: Number(m[2]), pgid: Number(m[3]), env, ...(owner ? { owner } : {}) });
  }
  return rows;
}

const psArgs = () => (process.platform === 'darwin' ? PS_ARGS_DARWIN : PS_ARGS_LINUX);

/** The process table (with environments on macOS and Linux), or undefined when `ps` fails. */
export function processTableSync(): ProcRow[] | undefined {
  if (process.platform === 'win32') return undefined;
  const r = spawnSync('ps', psArgs(), { encoding: 'utf8', maxBuffer: 512 * 1024 * 1024, timeout: 20_000 });
  return r.status === 0 && typeof r.stdout === 'string' ? parsePs(r.stdout) : undefined;
}

/** `processTableSync`, without blocking the event loop. */
export function processTable(): Promise<ProcRow[] | undefined> {
  if (process.platform === 'win32') return Promise.resolve(undefined);
  return new Promise((resolve) => {
    execFile('ps', psArgs(), { encoding: 'utf8', maxBuffer: 512 * 1024 * 1024, timeout: 30_000 }, (err, stdout) => {
      resolve(err ? undefined : parsePs(stdout));
    });
  });
}

/** Live processes (other than this one) whose environment carries `name=value` (`value` a substring when `contains`). */
export function findProcessesByEnv(name: string, value: string, opts: { contains?: boolean } = {}): ProcRow[] {
  const rows = processTableSync() ?? [];
  return rows.filter((r) => {
    if (r.pid === process.pid) return false;
    const m = new RegExp(`(?:^|\\s)${name}=(\\S*)`).exec(r.env);
    if (!m) return false;
    return opts.contains ? m[1]!.includes(value) : m[1] === value;
  });
}

// ---- cleanup ----------------------------------------------------------------

interface Target {
  pid: number;
  group: boolean;
}

/** What to stop for `batch`: the owned processes, their descendants, and every process carrying their marks. */
function targetsOf(batch: Owned[], lifetime: Lifetime, table: ProcRow[] | undefined): Target[] {
  const out = new Map<number, Target>();
  const self = process.pid;
  const ownPgid = table?.find((r) => r.pid === self)?.pgid;
  const forbidden = new Set([self, process.ppid, ownPgid ?? -1, 0, 1]);
  const add = (pid: number, group: boolean) => {
    if (forbidden.has(pid)) return;
    const prev = out.get(pid);
    out.set(pid, { pid, group: group || (prev?.group ?? false) });
  };
  for (const o of batch) add(o.pid, o.pgid !== undefined || (table?.some((r) => r.pid === o.pid && r.pgid === o.pid) ?? true));
  if (table) {
    const marks = new Set(batch.map((o) => o.mark).filter((m): m is string => !!m));
    const byParent = new Map<number, ProcRow[]>();
    for (const r of table) {
      const list = byParent.get(r.ppid) ?? [];
      list.push(r);
      byParent.set(r.ppid, list);
    }
    const queue = batch.map((o) => o.pid);
    const seen = new Set<number>(queue);
    const visit = (r: ProcRow) => {
      if (seen.has(r.pid)) return;
      seen.add(r.pid);
      queue.push(r.pid);
    };
    if (lifetime === 'file') marks.add(fileMark);
    const isMine = (owner: string) => [...marks].some((m) => owner === m || owner.startsWith(`${m}.`));
    for (const r of table) {
      if (r.pid !== self && r.owner && isMine(r.owner)) visit(r);
    }
    for (const r of table) {
      if (batch.some((o) => o.pgid !== undefined && r.pgid === o.pgid)) visit(r);
    }
    while (queue.length) {
      const pid = queue.shift()!;
      const row = table.find((r) => r.pid === pid);
      if (row || batch.some((o) => o.pid === pid)) add(pid, row ? row.pgid === pid : false);
      for (const c of byParent.get(pid) ?? []) visit(c);
    }
  }
  return [...out.values()];
}

function signalTarget(t: Target, signal: NodeJS.Signals): void {
  if (t.group) signalGroup(t.pid, signal);
  else {
    try {
      process.kill(t.pid, signal);
    } catch {
      // gone
    }
  }
}

const targetAlive = (t: Target) => isAlive(t.pid) || (t.group && groupAlive(t.pid));

function groupAlive(pgid: number): boolean {
  if (process.platform === 'win32' || pgid <= 1) return false;
  try {
    process.kill(-pgid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function take(lifetime: Lifetime): { batch: Owned[]; paths: string[] } {
  const keep = (l: Lifetime) => lifetime === 'test' && l === 'file';
  const batch = owned.filter((o) => !keep(o.lifetime));
  const paths = dirs.filter((d) => !keep(d.lifetime)).map((d) => d.path);
  owned.splice(0, owned.length, ...owned.filter((o) => keep(o.lifetime)));
  dirs.splice(0, dirs.length, ...dirs.filter((d) => keep(d.lifetime)));
  return { batch, paths };
}

/** Stop what the test (or file) owns: SIGTERM to every group and marked process, SIGKILL after the grace; then remove its dirs. */
async function cleanup(lifetime: Lifetime): Promise<void> {
  const { batch, paths } = take(lifetime);
  const sweep = lifetime === 'file' && pendingSweep;
  if (batch.length || sweep) {
    const targets = targetsOf(batch, lifetime, await processTable());
    for (const t of targets) signalTarget(t, 'SIGTERM');
    const deadline = Date.now() + STOP_GRACE_MS;
    while (Date.now() < deadline && targets.some(targetAlive)) await sleep(25);
    const left = targets.filter(targetAlive);
    for (const t of left) signalTarget(t, 'SIGKILL');
    const killDeadline = Date.now() + 1_000;
    while (Date.now() < killDeadline && left.some((t) => isAlive(t.pid))) await sleep(25);
  }
  if (lifetime === 'file') pendingSweep = false;
  for (const p of paths.reverse()) {
    try {
      rmSync(p, { recursive: true, force: true });
    } catch {
      // best effort
    }
  }
}

/** Synchronous last resort (worker exit or signal): SIGKILL everything the file still owns, remove its dirs. */
function cleanupSync(): void {
  const { batch, paths } = take('file');
  if (batch.length || pendingSweep) {
    for (const t of targetsOf(batch, 'file', processTableSync())) signalTarget(t, 'SIGKILL');
  }
  pendingSweep = false;
  for (const p of paths.reverse()) {
    try {
      rmSync(p, { recursive: true, force: true });
    } catch {
      // best effort
    }
  }
}

function armExitHooks(): void {
  pendingSweep = true;
  if (hooksOnExit) return;
  hooksOnExit = true;
  process.on('exit', cleanupSync);
  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const) {
    const onSignal = () => {
      cleanupSync();
      // Only listener: keep the default outcome (the process dies of the signal).
      if (process.listenerCount(sig) === 1) {
        process.off(sig, onSignal);
        process.kill(process.pid, sig);
      }
    };
    process.on(sig, onSignal);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
