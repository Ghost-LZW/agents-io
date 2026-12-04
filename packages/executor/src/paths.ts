import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

/*
 * Where aio-exec keeps things (docs/design/host-executor §4.2, §4.7, §6.5):
 *   <state>/hosts/<hostId>/token         the machine token (0600)
 *   <state>/hosts/<hostId>/dial.sha256   the hash of the host's dial token (§4.3)
 *   <state>/hosts/<hostId>/journal/      intents, results, events (§6.5)
 *   <state>/joins/<sha256(code)>         a join in progress, then which host it joined
 *   <state>/lock                         one process per state directory
 * The state directory is `$XDG_STATE_HOME/aio-exec` (default `~/.local/state/aio-exec`); the config
 * is `$XDG_CONFIG_HOME/aio-exec/config.json` (default `~/.config/aio-exec/config.json`). `--state`
 * and `--config` (or `AIO_EXEC_STATE`, `AIO_EXEC_CONFIG`) name others.
 */

type Env = Readonly<Record<string, string | undefined>>;

export function defaultStateDir(env: Env = process.env): string {
  if (env.AIO_EXEC_STATE) return resolve(env.AIO_EXEC_STATE);
  return join(env.XDG_STATE_HOME || join(homedir(), '.local', 'state'), 'aio-exec');
}

export function defaultConfigPath(env: Env = process.env): string {
  if (env.AIO_EXEC_CONFIG) return resolve(env.AIO_EXEC_CONFIG);
  return join(env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'aio-exec', 'config.json');
}

export const hostDir = (state: string, hostId: string): string => join(state, 'hosts', hostId);
export const tokenPath = (state: string, hostId: string): string => join(hostDir(state, hostId), 'token');
export const dialHashPath = (state: string, hostId: string): string => join(hostDir(state, hostId), 'dial.sha256');
export const journalDir = (state: string, hostId: string): string => join(hostDir(state, hostId), 'journal');
export const joinsDir = (state: string): string => join(state, 'joins');

/** `~` and `~/…` against the home directory; anything else as given. */
export function expandHome(p: string): string {
  if (p === '~') return homedir();
  if (p.startsWith('~/')) return join(homedir(), p.slice(2));
  return p;
}
