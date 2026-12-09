import { existsSync, lstatSync, mkdirSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, relative, resolve } from 'node:path';

/**
 * Single source of truth for hermetic test & gate environments.
 *
 * Uses a strict allow-list so caller harness variables (`CLAUDE*`, `CODEX*`, `ANTIGRAVITY*`,
 * `PERSONA_*`), API credentials/endpoints (`ANTHROPIC_*`, `OPENAI_*`, proxies), multiplexer
 * variables (`HERDR_*`, `TMUX*`, `ZELLIJ*`, `WEZTERM_*`, `KITTY_*`), and caller `AIO_*`
 * overrides can never leak into `core`, `local`, `e2e`, or `pnpm gate` runs.
 */

export const HERMETIC_ROOT_ENV = 'AIO_TEST_HERMETIC_ROOT';
export const HERMETIC_TMP_ENV = 'AIO_TEST_HERMETIC_TMP';
export const CANARY_ROOT_ENV = 'AIO_GATE_CANARY_ROOT';

/** Caller variables allowed through into all hermetic runs (strict allow-list). */
export const HERMETIC_ENV_ALLOWLIST = Object.freeze(
  new Set([
    // OS, executable search, locale, terminal basics, and Windows system roots
    'PATH',
    'LANG',
    'LC_ALL',
    'LC_CTYPE',
    'LC_MESSAGES',
    'TZ',
    'TERM',
    'COLORTERM',
    'USER',
    'LOGNAME',
    'SHELL',
    'SYSTEMROOT',
    'COMSPEC',
    'PATHEXT',
    'WINDIR',
    // Node.js and pnpm runtime knobs
    'NODE_ENV',
    'NODE_OPTIONS',
    'NODE_EXTRA_CA_CERTS',
    'NODE_NO_WARNINGS',
    'FORCE_COLOR',
    'NO_COLOR',
    'COREPACK_HOME',
    'PNPM_HOME',
    'npm_config_store_dir',
    'npm_config_offline',
    // CI metadata flags
    'CI',
    'GITHUB_ACTIONS',
    'GITHUB_WORKFLOW',
    'GITHUB_RUN_ID',
    'RUNNER_OS',
    'RUNNER_ARCH',
  ]),
);

/** Vitest internal worker variables preserved when sanitizing inside Vitest workers. */
export const VITEST_ENV_ALLOWLIST = Object.freeze(
  new Set(['VITEST', 'VITEST_WORKER_ID', 'VITEST_POOL_ID', 'VITEST_MODE', 'TEST']),
);

/** Go toolchain variables allowed only for Go steps in `scripts/gate.mjs`. */
export const GO_ENV_ALLOWLIST = Object.freeze(
  new Set([
    'GOROOT',
    'GOPATH',
    'GOMODCACHE',
    'GOCACHE',
    'GOPROXY',
    'GOSUMDB',
    'GOFLAGS',
    'CGO_ENABLED',
    'GOTMPDIR',
    'GOENV',
    'GOTELEMETRY',
  ]),
);

/** Known harness config-directory variables redirected to the canary during `pnpm gate`. */
export const CANARY_CONFIG_DIR_VARS = Object.freeze([
  'CLAUDE_CONFIG_DIR',
  'CODEX_HOME',
  'ANTIGRAVITY_CLI_CONFIG_DIR',
  'PERSONA_HOME',
]);

const CANARY_SUBDIRS = Object.freeze({
  HOME: 'home',
  XDG_CONFIG_HOME: 'xdg-config',
  XDG_STATE_HOME: 'xdg-state',
  XDG_CACHE_HOME: 'xdg-cache',
  XDG_DATA_HOME: 'xdg-data',
  XDG_RUNTIME_DIR: 'xdg-runtime',
  CLAUDE_CONFIG_DIR: 'claude-config',
  CODEX_HOME: 'codex-home',
  ANTIGRAVITY_CLI_CONFIG_DIR: 'antigravity-config',
  PERSONA_HOME: 'persona-home',
});

const PLAIN_HERMETIC_SUBDIRS = Object.freeze({
  HOME: 'home',
  XDG_CONFIG_HOME: 'xdg-config',
  XDG_STATE_HOME: 'xdg-state',
  XDG_CACHE_HOME: 'xdg-cache',
  XDG_DATA_HOME: 'xdg-data',
  XDG_RUNTIME_DIR: 'xdg-runtime',
});

function isInsideDir(parent, candidate) {
  const rel = relative(resolve(parent), resolve(candidate));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/**
 * Create the empty canary directory tree at `<baseDir>/canary` (outside `<baseDir>/tmp`).
 * Every HOME/XDG and known harness config-dir variable points inside this tree during `pnpm gate`.
 */
export function createCanaryScaffold(baseDir) {
  const canaryRoot = resolve(baseDir, 'canary');
  mkdirSync(canaryRoot, { recursive: true, mode: 0o755 });
  /** @type {Record<string, string>} */
  const dirs = {};
  /** @type {Set<string>} */
  const expectedDirs = new Set([canaryRoot]);
  for (const [envKey, sub] of Object.entries(CANARY_SUBDIRS)) {
    const p = join(canaryRoot, sub);
    mkdirSync(p, { recursive: true, mode: envKey === 'XDG_RUNTIME_DIR' ? 0o700 : 0o755 });
    dirs[envKey] = p;
    expectedDirs.add(p);
  }
  return { canaryRoot, dirs, expectedDirs };
}

/**
 * Create a plain hermetic home/XDG scaffold under `rootDir` (used by plain `pnpm test:*`).
 */
export function createHermeticScaffold(rootDir) {
  const root = resolve(rootDir);
  mkdirSync(root, { recursive: true, mode: 0o755 });
  /** @type {Record<string, string>} */
  const dirs = {};
  for (const [envKey, sub] of Object.entries(PLAIN_HERMETIC_SUBDIRS)) {
    const p = join(root, sub);
    mkdirSync(p, { recursive: true, mode: envKey === 'XDG_RUNTIME_DIR' ? 0o700 : 0o755 });
    dirs[envKey] = p;
  }
  const tmpDir = join(root, 't');
  mkdirSync(tmpDir, { recursive: true, mode: 0o755 });
  return { root, dirs, tmpDir };
}

/**
 * Build a clean environment from `sourceEnv` using the strict allow-list.
 *
 * @param {NodeJS.ProcessEnv} sourceEnv
 * @param {{
 *   home: string;
 *   xdgConfigHome: string;
 *   xdgStateHome: string;
 *   xdgCacheHome: string;
 *   xdgDataHome: string;
 *   xdgRuntimeDir: string;
 *   tmpDir: string;
 *   hermeticRoot?: string;
 *   canaryRoot?: string;
 *   canaryConfigDirs?: Readonly<Record<string, string>>;
 *   includeVitest?: boolean;
 *   includeGo?: boolean;
 *   extra?: Readonly<Record<string, string | undefined>>;
 * }} opts
 * @returns {Record<string, string>}
 */
export function buildHermeticEnv(sourceEnv, opts) {
  /** @type {Record<string, string>} */
  const out = {};

  for (const key of HERMETIC_ENV_ALLOWLIST) {
    const val = sourceEnv[key];
    if (typeof val === 'string') out[key] = val;
  }
  if (opts.includeVitest) {
    for (const key of VITEST_ENV_ALLOWLIST) {
      const val = sourceEnv[key];
      if (typeof val === 'string') out[key] = val;
    }
  }
  if (opts.includeGo) {
    for (const key of GO_ENV_ALLOWLIST) {
      const val = sourceEnv[key];
      if (typeof val === 'string') out[key] = val;
    }
  }

  out.HOME = resolve(opts.home);
  out.XDG_CONFIG_HOME = resolve(opts.xdgConfigHome);
  out.XDG_STATE_HOME = resolve(opts.xdgStateHome);
  out.XDG_CACHE_HOME = resolve(opts.xdgCacheHome);
  out.XDG_DATA_HOME = resolve(opts.xdgDataHome);
  out.XDG_RUNTIME_DIR = resolve(opts.xdgRuntimeDir);
  out.TMPDIR = resolve(opts.tmpDir);

  if (process.platform === 'win32') {
    out.USERPROFILE = out.HOME;
    out.TEMP = out.TMPDIR;
    out.TMP = out.TMPDIR;
  }

  if (opts.hermeticRoot) {
    out[HERMETIC_ROOT_ENV] = resolve(opts.hermeticRoot);
    out[HERMETIC_TMP_ENV] = out.TMPDIR;
  }

  if (opts.canaryRoot && opts.canaryConfigDirs) {
    const cRoot = resolve(opts.canaryRoot);
    out[CANARY_ROOT_ENV] = cRoot;
    for (const key of CANARY_CONFIG_DIR_VARS) {
      const val = opts.canaryConfigDirs[key];
      if (typeof val === 'string' && isInsideDir(cRoot, val)) {
        out[key] = resolve(val);
      }
    }
  }

  if (opts.extra) {
    for (const [k, v] of Object.entries(opts.extra)) {
      if (v === undefined) delete out[k];
      else out[k] = v;
    }
  }

  return out;
}

/**
 * Mutate `targetEnv` (typically `process.env`) in place to match `nextEnv`.
 * Deletes every key absent from `nextEnv` so nothing from the caller leaks.
 */
export function replaceEnvInPlace(targetEnv, nextEnv) {
  for (const key of Object.keys(targetEnv)) {
    if (!(key in nextEnv)) delete targetEnv[key];
  }
  for (const [key, val] of Object.entries(nextEnv)) {
    targetEnv[key] = val;
  }
}

/**
 * Verify that `canaryRoot` contains ZERO unexpected files, symlinks, or subdirectories.
 * Returns a sorted list of violating absolute paths (empty when untouched).
 */
export function verifyCanaryUntouched(canaryRoot, expectedDirs) {
  const root = resolve(canaryRoot);
  const expected = new Set([...expectedDirs].map((d) => resolve(d)));
  /** @type {string[]} */
  const violations = [];

  function walk(dir) {
    let entries;
    try {
      entries = readdirSync(dir);
    } catch {
      return;
    }
    for (const name of entries) {
      const full = join(dir, name);
      let st;
      try {
        st = lstatSync(full);
      } catch {
        continue;
      }
      if (st.isSymbolicLink() || !st.isDirectory()) {
        violations.push(full);
        continue;
      }
      if (!expected.has(full)) {
        violations.push(full);
      }
      walk(full);
    }
  }

  if (existsSync(root)) walk(root);
  for (const dir of expected) {
    if (!existsSync(dir)) {
      violations.push(`deleted expected canary dir: ${dir}`);
    }
  }
  violations.sort();
  return violations;
}

/**
 * @typedef {{
 *   exists: boolean;
 *   entries: Map<string, { isDir: boolean; isSymlink: boolean; size: number; mtimeMs: number }>;
 * }} ShallowDirSnap
 */

/**
 * @typedef {{
 *   existenceRoots: Map<string, boolean>;
 *   shallowDirs: Map<string, ShallowDirSnap>;
 * }} RealHomeSnapshot
 */

function snapShallowDir(dir) {
  /** @type {ShallowDirSnap['entries']} */
  const entries = new Map();
  let st;
  try {
    st = lstatSync(dir);
  } catch {
    return { exists: false, entries };
  }
  if (!st.isDirectory() || st.isSymbolicLink()) {
    return { exists: true, entries };
  }
  let names;
  try {
    names = readdirSync(dir);
  } catch {
    return { exists: true, entries };
  }
  for (const name of names) {
    const full = join(dir, name);
    try {
      const est = lstatSync(full);
      entries.set(name, {
        isDir: est.isDirectory(),
        isSymlink: est.isSymbolicLink(),
        size: est.size,
        mtimeMs: est.mtimeMs,
      });
    } catch {
      // entry vanished between readdir and lstat
    }
  }
  return { exists: true, entries };
}

/**
 * Capture a cheap, non-recursive snapshot of the known harness & agents-io roots under the
 * caller's REAL home (and any caller-set config-directory env vars). Never walks `$HOME`.
 *
 * @param {string} [realHome]
 * @param {NodeJS.ProcessEnv} [origEnv]
 * @returns {RealHomeSnapshot}
 */
export function snapshotRealHomeHarnessRoots(realHome = homedir(), origEnv = process.env) {
  const home = resolve(realHome);
  /** @type {Set<string>} */
  const existenceSet = new Set([
    join(home, '.agents'),
    join(home, '.claude'),
    join(home, '.config', 'claude'),
    join(home, '.codex'),
    join(home, '.config', 'codex'),
    join(home, '.gemini', 'antigravity-cli'),
    join(home, '.config', 'antigravity-cli'),
    join(home, '.agents-io'),
    join(home, '.local', 'state', 'agents-io'),
    join(home, '.local', 'state', 'aio-exec'),
    join(home, '.config', 'aio-exec'),
  ]);

  /** @type {Set<string>} */
  const skillBases = new Set([
    join(home, '.agents'),
    join(home, '.claude'),
    join(home, '.config', 'claude'),
    join(home, '.codex'),
    join(home, '.config', 'codex'),
    join(home, '.gemini', 'antigravity-cli'),
    join(home, '.config', 'antigravity-cli'),
  ]);

  /** @type {Set<string>} */
  const shallowSet = new Set([
    join(home, '.agents-io'),
    join(home, '.agents-io', 'aio'),
    join(home, '.local', 'state', 'agents-io'),
    join(home, '.local', 'state', 'aio-exec'),
    join(home, '.config', 'aio-exec'),
  ]);

  for (const varName of ['CLAUDE_CONFIG_DIR', 'CODEX_HOME', 'ANTIGRAVITY_CLI_CONFIG_DIR', 'PERSONA_HOME']) {
    const raw = origEnv[varName]?.trim();
    if (!raw) continue;
    const expanded = raw === '~' ? home : raw.startsWith('~/') ? join(home, raw.slice(2)) : resolve(raw);
    existenceSet.add(expanded);
    if (varName !== 'PERSONA_HOME') {
      skillBases.add(expanded);
    } else {
      shallowSet.add(expanded);
    }
  }

  const origXdgState = origEnv.XDG_STATE_HOME?.trim();
  if (origXdgState) {
    const base = origXdgState === '~' ? home : origXdgState.startsWith('~/') ? join(home, origXdgState.slice(2)) : resolve(origXdgState);
    for (const sub of ['agents-io', 'aio-exec']) {
      const p = join(base, sub);
      existenceSet.add(p);
      shallowSet.add(p);
    }
  }

  const origXdgConfig = origEnv.XDG_CONFIG_HOME?.trim();
  if (origXdgConfig) {
    const base = origXdgConfig === '~' ? home : origXdgConfig.startsWith('~/') ? join(home, origXdgConfig.slice(2)) : resolve(origXdgConfig);
    const p = join(base, 'aio-exec');
    existenceSet.add(p);
    shallowSet.add(p);
  }

  for (const base of skillBases) {
    shallowSet.add(join(base, 'skills'));
    // The skill agents-io installs (`aio`) and its old name (`aio-reach`, removed by `aio skill install`).
    for (const name of ['aio', 'aio-reach']) shallowSet.add(join(base, 'skills', name));
  }

  /** @type {Map<string, boolean>} */
  const existenceRoots = new Map();
  for (const p of existenceSet) {
    existenceRoots.set(p, existsSync(p));
  }

  /** @type {Map<string, ShallowDirSnap>} */
  const shallowDirs = new Map();
  for (const p of shallowSet) {
    shallowDirs.set(p, snapShallowDir(p));
  }

  return { existenceRoots, shallowDirs };
}

/**
 * Compare before/after snapshots of the caller's real-home harness roots.
 * Reports any previously-absent root that was created, any new entry created inside a monitored
 * skill/state/config directory, or any modification to `SKILL.md` or `skills.json`.
 *
 * @param {RealHomeSnapshot} before
 * @param {RealHomeSnapshot} after
 * @returns {string[]}
 */
export function diffRealHomeHarnessRoots(before, after) {
  /** @type {string[]} */
  const violations = [];

  for (const [rootPath, existedBefore] of before.existenceRoots) {
    const existsAfter = after.existenceRoots.get(rootPath) ?? false;
    if (!existedBefore && existsAfter) {
      violations.push(`created harness/config root: ${rootPath}`);
    }
  }

  for (const [dirPath, snapBefore] of before.shallowDirs) {
    const snapAfter = after.shallowDirs.get(dirPath);
    if (!snapAfter) continue;
    if (!snapBefore.exists && snapAfter.exists) {
      violations.push(`created directory: ${dirPath}`);
    }
    for (const [name, metaAfter] of snapAfter.entries) {
      const metaBefore = snapBefore.entries.get(name);
      const entryPath = join(dirPath, name);
      if (!metaBefore) {
        violations.push(`created entry: ${entryPath}`);
      } else if (
        (name === 'SKILL.md' || name === 'skills.json') &&
        (metaBefore.mtimeMs !== metaAfter.mtimeMs || metaBefore.size !== metaAfter.size)
      ) {
        violations.push(`modified file: ${entryPath}`);
      }
    }
  }

  violations.sort();
  return violations;
}
