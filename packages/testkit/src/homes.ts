import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/*
 * Private homes for what a test starts.
 *
 * An executor (in-process or a spawned `aio-exec`) puts the aio skill, herdr's integration and its
 * session hooks in every harness home its environment names. A test that hands it the test run's own
 * environment lets it write wherever that names: in `pnpm gate`, the canary folders (a hermeticity
 * failure); run any other way, possibly a person's real `~/.claude`, `~/.codex`, `~/.config/…`. So
 * every start in a test gets homes of its own instead: `privateHomesEnv()` for a whole environment
 * (the test file's private homes), `privateHomes()` for a new set of the variables.
 */

/** The variables that name a person's home and the harnesses' homes (all of them point into a private home). */
export const HOME_ENV_VARS = Object.freeze([
  'HOME',
  'XDG_CONFIG_HOME',
  'XDG_STATE_HOME',
  'XDG_CACHE_HOME',
  'XDG_DATA_HOME',
  'CLAUDE_CONFIG_DIR',
  'CODEX_HOME',
  'ANTIGRAVITY_CLI_CONFIG_DIR',
  'PERSONA_HOME',
] as const);

export type HomeEnv = Record<(typeof HOME_ENV_VARS)[number], string> & { USERPROFILE?: string };

/**
 * A new private home under the test run's temporary directory (or `dir`), laid out as a real one:
 * `HOME`, its XDG directories (created) and each harness's home inside it (`~/.claude`, `~/.codex`,
 * `~/.gemini/antigravity-cli`, `~/.persona`; named, not created, so no harness counts as installed).
 */
export function privateHomes(dir?: string): HomeEnv {
  const root = dir ?? realpathSync(mkdtempSync(join(tmpdir(), 'aio-home-')));
  const home = join(root, 'home');
  const env: HomeEnv = {
    HOME: home,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_STATE_HOME: join(home, '.local', 'state'),
    XDG_CACHE_HOME: join(home, '.cache'),
    XDG_DATA_HOME: join(home, '.local', 'share'),
    CLAUDE_CONFIG_DIR: join(home, '.claude'),
    CODEX_HOME: join(home, '.codex'),
    ANTIGRAVITY_CLI_CONFIG_DIR: join(home, '.gemini', 'antigravity-cli'),
    PERSONA_HOME: join(home, '.persona'),
  };
  for (const d of [env.XDG_CONFIG_HOME, env.XDG_STATE_HOME, env.XDG_CACHE_HOME, env.XDG_DATA_HOME]) mkdirSync(d, { recursive: true, mode: 0o700 });
  if (process.platform === 'win32') env.USERPROFILE = home;
  return env;
}

let fileHomes: HomeEnv | undefined;

/**
 * `base` (default: this process's environment) with this test file's private homes (`privateHomes`,
 * made once per file, so the processes a file starts share them as they would share a person's),
 * then `extra` over them.
 */
export function privateHomesEnv(extra: Readonly<Record<string, string | undefined>> = {}, base: Readonly<Record<string, string | undefined>> = process.env): NodeJS.ProcessEnv {
  fileHomes ??= privateHomes();
  return { ...base, ...fileHomes, ...extra };
}
