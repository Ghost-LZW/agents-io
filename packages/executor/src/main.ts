#!/usr/bin/env node
import { existsSync, realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import type { ExecLog } from './bindings.js';
import { readConfigFile } from './config.js';
import { runExecutor } from './executor.js';
import { join, JoinError } from './join.js';
import { LockError } from './lock.js';
import { defaultConfigPath, defaultStateDir, tokenPath } from './paths.js';

/*
 * aio-exec: drives harnesses on this machine for a session host elsewhere (docs/design/host-executor).
 *
 *   aio-exec join <invite link> [--no-run]   join a host (the owner approves with one tap), then run
 *   aio-exec run                             serve the hosts this machine joined
 *   aio-exec status                          which hosts, and whether this machine has their token
 *   aio-exec observe [--follow <ref>] [--json]  the terminal agents started by hand here, and the
 *                                            parsed events of one (docs/design/observe-only §8.1)
 *
 * Common: --state <dir> (default $XDG_STATE_HOME/aio-exec), --config <file> (default
 * $XDG_CONFIG_HOME/aio-exec/config.json), --verbose.
 */

const USAGE = `usage: aio-exec join <invite link> [--no-run] | run | status | observe [--follow <ref>] [--json]   [--state <dir>] [--config <file>] [--verbose]`;

export async function main(argv: readonly string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const { values, positionals } = parseArgs({
    args: [...argv],
    allowPositionals: true,
    options: {
      state: { type: 'string' },
      config: { type: 'string' },
      'no-run': { type: 'boolean' },
      verbose: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
      follow: { type: 'string' },
      json: { type: 'boolean' },
    },
  });
  const [cmd, ...rest] = positionals;
  if (values.help || !cmd) {
    process.stdout.write(USAGE + '\n');
    return cmd || values.help ? 0 : 2;
  }
  if (cmd !== 'observe' && (values.follow !== undefined || values.json)) return (process.stderr.write(`aio-exec: --follow and --json are options of observe\n${USAGE}\n`), 2);
  if (cmd === 'observe' && rest.length) return (process.stderr.write(`aio-exec observe: unexpected "${rest[0]}" (follow one with --follow <ref>)\n`), 2);
  const stateDir = values.state ?? defaultStateDir(env);
  const configPath = values.config ?? defaultConfigPath(env);
  const log: ExecLog = (level, msg) => {
    if (level === 'debug' && !values.verbose) return;
    process.stderr.write(`aio-exec ${level}: ${msg}\n`);
  };

  if (cmd === 'join') {
    const link = rest[0];
    if (!link) return (process.stderr.write(USAGE + '\n'), 2);
    let joined;
    try {
      joined = await join(link, { stateDir, configPath, log });
    } catch (e) {
      if (e instanceof JoinError) return (log('error', e.message), 1);
      throw e;
    }
    if (values['no-run']) return 0;
    try {
      return await serve(stateDir, configPath, log);
    } catch (e) {
      // aio-exec already runs here: it reads the token at its next connection; a host it did not serve needs a restart.
      if (!(e instanceof LockError)) throw e;
      log('info', `joined; the aio-exec already running here${e.pid ? ` (pid ${e.pid})` : ''} uses the new token at its next connection${joined.already ? '' : ', or restart it if it did not serve this host before'}`);
      return 0;
    }
  }
  if (cmd === 'run') return serve(stateDir, configPath, log);
  if (cmd === 'observe') {
    // Loaded here: `run` never loads the observer, `observe` never connects anywhere.
    const { observeCommand } = await import('./observe/cli.js');
    const stop = new AbortController();
    process.once('SIGINT', () => stop.abort());
    return observeCommand({ configPath, signal: stop.signal, ...(values.follow !== undefined ? { follow: values.follow } : {}), ...(values.json ? { json: true } : {}) });
  }
  if (cmd === 'status') {
    if (!existsSync(configPath)) return (process.stdout.write(`no executor config at ${configPath}\n`), 1);
    const cfg = readConfigFile(configPath);
    for (const [hostId, { url }] of Object.entries(cfg.hosts)) {
      process.stdout.write(`${hostId}  ${url}  token: ${existsSync(tokenPath(stateDir, hostId)) ? 'yes' : 'missing (join again)'}\n`);
    }
    process.stdout.write(`harnesses: ${Object.keys(cfg.harnesses).join(', ') || 'none'}\n`);
    return 0;
  }
  process.stderr.write(USAGE + '\n');
  return 2;
}

/** Run until SIGINT or SIGTERM. */
async function serve(stateDir: string, configPath: string, log: ExecLog): Promise<number> {
  const exec = await runExecutor({ stateDir, configPath, log });
  log('info', `serving ${[...exec.runtimes.keys()].join(', ')}`);
  await new Promise<void>((done) => {
    const stop = () => void exec.stop().then(done);
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  });
  return 0;
}

const invoked = process.argv[1] ? pathToFileURL(realpathSync(process.argv[1])).href : undefined;
if (invoked === import.meta.url) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err: unknown) => {
      process.stderr.write(`aio-exec: ${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(1);
    },
  );
}
