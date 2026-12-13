import { execFile } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { ensureOwnServer } from '@agents-io/harness-codex';
import { appThreads, codexAppPaths, recordedAppServer, type AppServer } from './codex-app.js';
import { parsePs, readCodexServerLinks, runPs, type PsRow } from './observe/discover.js';
import { selfCommand } from './paths.js';

type Bundle = { app: string; bin: string; executable: string };

export function desktopBundle(exists = existsSync): Bundle | undefined {
  for (const base of ['/Applications', join(homedir(), 'Applications')]) {
    for (const name of ['ChatGPT', 'Codex']) {
      const app = join(base, name + '.app');
      const executable = join(app, 'Contents/MacOS', name);
      for (const file of ['codex-cli/bin/codex', 'codex']) {
        const bin = join(app, 'Contents/Resources', file);
        if (exists(executable) && exists(bin)) return { app, bin, executable };
      }
    }
  }
  return undefined;
}

export function desktopLaunchArgs(bundle: Bundle, paths: ReturnType<typeof codexAppPaths>): string[] {
  return [
    '--env', `CODEX_HOME=${paths.home}`,
    '--env', `CODEX_APP_SERVER_WS_URL=ws+unix://localhost${paths.socket}:/rpc`,
    '--env', 'CODEX_APP_SERVER_FORCE_CLI=0',
    bundle.app,
  ];
}

/** LaunchServices can silently reuse an already running instance, ignoring the environment.
 * Check the actual Unix peer, including a helper process if the desktop build uses one. */
export async function desktopConnection(
  bundle: Bundle, server: AppServer | undefined, rows: PsRow[], links = readCodexServerLinks,
): Promise<'closed' | 'unlinked' | 'connected'> {
  const clients = new Set(rows.filter(r => r.command === bundle.executable || r.command.startsWith(bundle.executable + ' ')).map(r => r.pid));
  if (!clients.size) return 'closed';
  if (server && rows.some(r => r.pid === server.pid && r.command.includes(`--listen unix://${server.socket}`))) {
    for (const r of rows) if (clients.has(r.ppid) && r.command.startsWith(bundle.app + '/Contents/')) clients.add(r.pid);
    const matches = await links([...clients], [server.pid]);
    if ([...matches.values()].some(ids => ids.includes(server.pid))) return 'connected';
  }
  return 'unlinked';
}

async function connection(bundle: Bundle, server?: AppServer) {
  return desktopConnection(bundle, server, parsePs(await runPs(process.getuid!(), { timeoutMs: 5000 })));
}

export async function codexAppCommand(rest: readonly string[], env: NodeJS.ProcessEnv, json: boolean, prog: string): Promise<number> {
  const action = rest[0];
  if (rest.length !== 1 || (action !== 'start' && action !== 'status')) {
    process.stderr.write(`usage: ${prog} codex-app (start | status) [--json]\n`);
    return 2;
  }
  const fail = (message: string, code = 1) => {
    if (json) process.stdout.write(JSON.stringify({ connected: false, error: message }) + '\n');
    else process.stderr.write(`${prog} codex-app: ${message}\n`);
    return code;
  };
  if (process.platform !== 'darwin') return fail('Codex App launch requires macOS.');
  const bundle = desktopBundle();
  if (!bundle) return fail('Install the macOS ChatGPT or Codex app with its bundled Codex CLI in Applications.');
  const home = resolve(env.CODEX_HOME || join(homedir(), '.codex'));
  try {
    let server = recordedAppServer(home);
    let state = await connection(bundle, server);
    if (action === 'start' && state === 'unlinked') {
      return fail(`${bundle.app} is running without this shared server. Quit the app normally when ready, then run ${prog} codex-app start again.`, 75);
    }
    if (action === 'start' && state === 'closed') {
      mkdirSync(home, { recursive: true, mode: 0o700 });
      const paths = codexAppPaths(home);
      if (Buffer.byteLength(paths.socket) >= 104 || /[:?#%\s]/.test(paths.socket)) return fail('This home path cannot be used for the macOS Codex App socket.');
      const [command, ...args] = selfCommand();
      const launchEnv = { ...env, CODEX_HOME: paths.home };
      for (const key of ['CODEX_THREAD_ID', 'CODEX_APP_SERVER_WS_URL', 'CODEX_APP_SERVER_FORCE_CLI', 'AIO_SESSION_PASS']) delete (launchEnv as NodeJS.ProcessEnv)[key];
      await ensureOwnServer({ stateDir: paths.stateDir, socket: paths.socket, bin: bundle.bin, env: launchEnv, guardCommand: { command: command!, args: [...args, 'codex-own-guard'] } });
      server = recordedAppServer(home);
      if (!server) return fail('Could not confirm the shared Codex App Server.');
      await promisify(execFile)('/usr/bin/open', desktopLaunchArgs(bundle, paths), { env: launchEnv, timeout: 10_000 });
      const until = Date.now() + 20_000;
      do {
        await delay(400);
        state = await connection(bundle, server);
      } while (state !== 'connected' && Date.now() < until);
      if (state !== 'connected') return fail(`Could not confirm a shared connection. Check ${prog} codex-app status and the desktop build's CODEX_APP_SERVER_WS_URL support.`);
    }
    const threads = server ? await appThreads(server).catch(() => undefined) : undefined;
    const connected = state === 'connected' && threads !== undefined;
    const status = { app: bundle.app, home, running: state !== 'closed', connected, server: threads !== undefined, threads: threads?.length ?? 0 };
    if (json) process.stdout.write(JSON.stringify(status) + '\n');
    else process.stdout.write(`${bundle.app}: ${connected ? 'connected' : state === 'closed' ? 'closed' : 'not connected'} · shared server ${status.server ? 'ready' : 'unavailable'} · ${status.threads} user chats loaded\n`);
    return action === 'start' && !connected ? 1 : 0;
  } catch (err) {
    // The server's own error can contain its stderr. Never echo a log tail into an agent transcript.
    return fail(`Codex App connection failed. ${(err as Error).message.split('\n')[0]}`);
  }
}
