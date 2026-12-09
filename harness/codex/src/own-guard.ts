import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { watchOwnership } from '@agents-io/protocol';

/*
 * The guard beside a `spawn: 'own'` app-server. The server is the codex binary, started detached so
 * it outlives the host; it cannot watch its own socket, so this small process does it for it
 * (`watchOwnership`, the rule every long-lived helper follows): once the socket is unlinked or
 * replaced, or the state directory is removed, nothing can reach the server again, and the guard
 * stops it (its process group). The guard exits as soon as the server is gone, whoever stopped it.
 */

export interface OwnGuardOptions {
  /** The app-server's pid, the leader of its own process group. */
  pid: number;
  socketPath: string;
  stateDir: string;
  /** Check interval (default 3 s). */
  everyMs?: number;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function signalGroup(pid: number, sig: NodeJS.Signals): void {
  try {
    process.kill(-pid, sig);
  } catch {
    try {
      process.kill(pid, sig);
    } catch {
      /* already gone */
    }
  }
}

/** Watch until the server exits (resolves) or its socket / state dir is gone (stops it, then resolves). */
export function guardOwnServer(o: OwnGuardOptions): Promise<string> {
  const everyMs = o.everyMs ?? 3_000;
  return new Promise((resolve) => {
    const live = setInterval(() => {
      if (alive(o.pid)) return;
      clearInterval(live);
      watch.stop();
      resolve('server exited');
    }, everyMs);
    const watch = watchOwnership({
      socketPath: o.socketPath,
      stateDir: o.stateDir,
      everyMs,
      onGone: (why) => {
        clearInterval(live);
        if (!alive(o.pid)) return resolve('server exited');
        signalGroup(o.pid, 'SIGTERM');
        const until = Date.now() + 5_000;
        const wait = setInterval(() => {
          if (alive(o.pid) && Date.now() < until) return;
          clearInterval(wait);
          if (alive(o.pid)) signalGroup(o.pid, 'SIGKILL');
          resolve(`${why}; stopped the server`);
        }, 100);
      },
    });
  });
}

function parseArgs(argv: readonly string[]): OwnGuardOptions | undefined {
  const get = (name: string) => {
    const i = argv.indexOf(name);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  const pid = Number(get('--pid'));
  const socketPath = get('--socket');
  const stateDir = get('--state-dir');
  const everyMs = get('--every-ms') !== undefined ? Number(get('--every-ms')) : undefined;
  if (!Number.isInteger(pid) || pid <= 0 || !socketPath || !stateDir) return undefined;
  return { pid, socketPath, stateDir, ...(everyMs !== undefined && everyMs > 0 ? { everyMs } : {}) };
}

/** `own-guard --pid <pid> --socket <path> --state-dir <dir>`: exits 0 once the server is gone, 2 on bad arguments. */
export async function runOwnGuardCli(argv: readonly string[]): Promise<number> {
  const o = parseArgs(argv);
  if (!o) {
    process.stderr.write('usage: own-guard --pid <pid> --socket <path> --state-dir <dir> [--every-ms <ms>]\n');
    return 2;
  }
  const why = await guardOwnServer(o);
  process.stderr.write(`codex own-guard: ${why}\n`);
  return 0;
}

/**
 * How to start this guard as its own process: the built `own-guard.js` beside this module, or in
 * the source tree the `.ts` through the workspace's source loader. Undefined when neither is there
 * (a single-file build): the server then runs unguarded, as before.
 */
export function ownGuardCommand(): { command: string; args: string[] } | undefined {
  const dir = dirname(fileURLToPath(import.meta.url));
  const js = join(dir, 'own-guard.js');
  if (existsSync(js)) return { command: process.execPath, args: [js] };
  const ts = join(dir, 'own-guard.ts');
  const loader = join(dir, '..', '..', '..', 'scripts', 'source-loader.mjs');
  if (existsSync(ts) && existsSync(loader))
    return { command: process.execPath, args: ['--experimental-transform-types', '--disable-warning=ExperimentalWarning', '--import', loader, ts] };
  return undefined;
}

const directEntry = process.argv[1];
const isDirectMain =
  (import.meta as { main?: boolean }).main ?? (typeof directEntry === 'string' && /(?:^|[\\/])own-guard\.(?:[mc]?js|tsx?)$/.test(directEntry));

if (isDirectMain) {
  void runOwnGuardCli(process.argv.slice(2)).then((code) => process.exit(code));
}
