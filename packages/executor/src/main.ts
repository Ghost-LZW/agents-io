#!/usr/bin/env node
import { accessSync, constants as fsConstants, existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { basename, delimiter, join as joinPath } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';
import type { ExecLog } from './bindings.js';
import { readConfigFile, splitCommand, writeModelsSource, writePaneDefault } from './config.js';
import { runExecutor } from './executor.js';
import { join, JoinError } from './join.js';
import { LockError } from './lock.js';
import { defaultConfigPath, defaultStateDir, tokenPath } from './paths.js';
import { REACH_CLI_COMMANDS, runReachCli } from './reach-cli.js';

/*
 * aio-exec: drives harnesses on this machine for a session host elsewhere (docs/design/host-executor).
 *
 *   aio-exec join <invite link> [--no-run]   join a host (the owner approves with one tap), then run
 *   aio-exec run                             serve the hosts this machine joined
 *   aio-exec status                          which hosts, and whether this machine has their token
 *   aio-exec observe [--follow <ref>] [--json]  the terminal agents started by hand here, and the
 *                                            parsed events of one (docs/design/observe-only §8.1)
 *   aio-exec pane default [pane|headless]    what a create that names this machine and says no pane
 *                                            gets (docs/design/session-placement §5.3): show, or set
 *   aio-exec models [set --list "<cmd>" --resolve "<cmd>" [--timeout <ms>] | clear]
 *                                            this machine's model resolver (docs/design/session-placement
 *                                            §2.3): show, set or remove the commands
 *   aio-exec panes clean [--dry-run]         with no executor running here: close the herdr tabs its
 *                                            journals say it opened whose agent ended (§5.7)
 *   aio-exec pane-launch --socket <path> <id>  internal: the launcher the executor types into a new
 *                                            herdr tab (docs/design/session-placement §5.2 step 4)
 *
 * Common: --state <dir> (default $XDG_STATE_HOME/aio-exec), --config <file> (default
 * $XDG_CONFIG_HOME/aio-exec/config.json), --verbose.
 *
 * Users never run aio-exec by name: they run `aio exec <op> …`. With the daemon installed, its `aio`
 * hands over to this program (packages/daemon/src/exec.ts). On a machine with only the executor, `aio`
 * is a link to this program, and invoked as `aio` it answers `aio exec …` itself (`invokedAsAio`,
 * `aioLauncher`), with no daemon package. The package has no `aio` bin, which would clash with the
 * daemon's where both are installed: the install makes the link (packages/daemon/README.md,
 * "Executors"), to this file (dist/main.js), not to a shell shim of `aio-exec` (the name is lost
 * through it), and only where no `aio` is on PATH yet: a link ahead of the daemon's `aio` would hide
 * it (the launcher then names the hidden one, `shadowedAio`). A symbolic link serves the Node program;
 * for a compiled single-file binary make a hard link in the same directory, since such a binary may
 * only see its resolved path through a symbolic one.
 */

/** The name the usage lines give: `aio exec` when reached through `aio` (the daemon sets it), else aio-exec. */
export const EXEC_PROG_ENV = 'AIO_EXEC_PROG';

const usage = (prog: string) => `usage: ${prog} join <invite link> [--no-run] | run | status [--json] | observe [--follow <ref>] [--json] | pane default [pane|headless] | models [set --list "<cmd>" --resolve "<cmd>" [--timeout <ms>] | clear] | panes clean [--dry-run] [--json]   [--state <dir>] [--config <file>] [--verbose]
exit codes: 0 done, 1 failed (no executor config here: ${prog} join first), 2 usage, 75 the executor runs here (panes clean: stop it, or aio panes clean on the host)`;

export async function main(argv: readonly string[], env: NodeJS.ProcessEnv = process.env, prog = 'aio-exec'): Promise<number> {
  const USAGE = usage(prog);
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
      socket: { type: 'string' },
      list: { type: 'string' },
      resolve: { type: 'string' },
      timeout: { type: 'string' },
      'dry-run': { type: 'boolean' },
    },
  });
  const [cmd, ...rest] = positionals;
  if (cmd === 'pane-launch') {
    // The launcher in a new herdr tab: it reaches the executor's socket, then becomes the agent (or says why not, and waits for Enter).
    const { paneLaunch } = await import('./pane/launch.js');
    if (!values.socket || rest.length !== 1) return (process.stderr.write(`usage: ${prog} pane-launch --socket <path> <launch id>\n`), 2);
    return paneLaunch({ socket: values.socket, id: rest[0]! });
  }
  if (values.help || !cmd) {
    process.stdout.write(USAGE + '\n');
    return cmd || values.help ? 0 : 2;
  }
  if (cmd !== 'observe' && values.follow !== undefined) return (process.stderr.write(`${prog}: --follow is an option of observe\n${USAGE}\n`), 2);
  if (values.json && cmd !== 'observe' && cmd !== 'status' && cmd !== 'panes') return (process.stderr.write(`${prog}: --json is an option of observe, status and panes clean\n${USAGE}\n`), 2);
  if (cmd === 'observe' && rest.length) return (process.stderr.write(`${prog} observe: unexpected "${rest[0]}" (follow one with --follow <ref>)\n`), 2);
  const stateDir = values.state ?? defaultStateDir(env);
  const configPath = values.config ?? defaultConfigPath(env);
  const log: ExecLog = (level, msg) => {
    if (level === 'debug' && !values.verbose) return;
    process.stderr.write(`${prog} ${level}: ${msg}\n`);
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
      return await serve(stateDir, configPath, log, env);
    } catch (e) {
      // The executor already runs here: it reads the token at its next connection; a host it did not serve needs a restart.
      if (!(e instanceof LockError)) throw e;
      log('info', `joined; the executor already running here${e.pid ? ` (pid ${e.pid})` : ''} uses the new token at its next connection${joined.already ? '' : ', or restart it if it did not serve this host before'}`);
      return 0;
    }
  }
  if (cmd === 'run') return serve(stateDir, configPath, log, env);
  if (cmd !== 'models' && (values.list !== undefined || values.resolve !== undefined || values.timeout !== undefined)) return (process.stderr.write(`${prog}: --list, --resolve and --timeout are options of models set\n${USAGE}\n`), 2);
  if (cmd !== 'panes' && values['dry-run']) return (process.stderr.write(`${prog}: --dry-run is an option of panes clean\n${USAGE}\n`), 2);
  if (cmd === 'pane') return paneCommand(prog, configPath, rest);
  if (cmd === 'panes') return panesCommand(prog, stateDir, configPath, rest, values['dry-run'] === true, values.json === true);
  if (cmd === 'models') return modelsCommand(prog, configPath, rest, values);
  if (cmd === 'observe') {
    // Loaded here: `run` never loads the observer, `observe` never connects anywhere.
    const { observeCommand } = await import('./observe/cli.js');
    const stop = new AbortController();
    process.once('SIGINT', () => stop.abort());
    return observeCommand({ configPath, signal: stop.signal, ...(values.follow !== undefined ? { follow: values.follow } : {}), ...(values.json ? { json: true } : {}) });
  }
  if (cmd === 'status') {
    // --json: `{ config, joined, hosts: [{ id, url, token }], harnesses }` (`joined: false` and exit 1 with no config here).
    if (!existsSync(configPath)) {
      if (values.json) process.stdout.write(JSON.stringify({ config: configPath, joined: false, hosts: [], harnesses: [] }) + '\n');
      else process.stdout.write(`no executor config at ${configPath}\n`);
      return 1;
    }
    const cfg = readConfigFile(configPath);
    const hosts = Object.entries(cfg.hosts).map(([id, { url }]) => ({ id, url, token: existsSync(tokenPath(stateDir, id)) }));
    if (values.json) {
      process.stdout.write(JSON.stringify({ config: configPath, joined: true, hosts, harnesses: Object.keys(cfg.harnesses) }) + '\n');
      return 0;
    }
    for (const h of hosts) process.stdout.write(`${h.id}  ${h.url}  token: ${h.token ? 'yes' : 'missing (join again)'}\n`);
    process.stdout.write(`harnesses: ${Object.keys(cfg.harnesses).join(', ') || 'none'}\n`);
    return 0;
  }
  process.stderr.write(USAGE + '\n');
  return 2;
}

/**
 * `panes clean [--dry-run]` (docs/design/session-placement §5.7): with no executor running here (its
 * state lock), the tabs this machine's journals say agents-io opened: those whose agent ended are
 * closed, the rest listed with why they stay. Exit 0; 75 the executor runs (the host's `aio panes
 * clean` reaches it); 2 usage.
 */
async function panesCommand(prog: string, stateDir: string, configPath: string, rest: string[], dryRun: boolean, json = false): Promise<number> {
  if (rest[0] !== 'clean' || rest.length !== 1) return (process.stderr.write(`usage: ${prog} panes clean [--dry-run] [--json]\n`), 2);
  if (!existsSync(configPath)) return (process.stderr.write(`${prog}: no executor config at ${configPath}\n`), 1);
  const { acquireLock } = await import('./lock.js');
  let release: () => void;
  try {
    release = acquireLock(stateDir);
  } catch (e) {
    if (!(e instanceof LockError)) throw e;
    process.stderr.write(`${prog} panes clean: the executor runs here${e.pid ? ` (pid ${e.pid})` : ''}: on the host, aio panes clean reaches it (or stop it first)\n`);
    return 75;
  }
  try {
    const { loadConfig } = await import('./config.js');
    const { cleanPanes } = await import('./pane/clean.js');
    const { PaneHerdr } = await import('./pane/herdr.js');
    const { defaultClaudeConfigDirs } = await import('./observe/discover.js');
    const cfg = await loadConfig(configPath);
    if (!cfg.pane || cfg.pane.herdr === 'off') return (process.stdout.write(json ? JSON.stringify({ dryRun, herdr: false, tabs: [] }) + '\n' : 'herdr is off here: no tabs to clean\n'), 0);
    const dirs = [...new Set([...(cfg.pane.claudeConfigDirs ?? defaultClaudeConfigDirs()), ...[...cfg.instances.values()].flatMap((i) => ((i.launch as { configDir?: string } | undefined)?.configDir ? [(i.launch as { configDir: string }).configDir] : []))])];
    const lines = await cleanPanes({ stateDir, hosts: Object.keys(cfg.hosts), herdr: new PaneHerdr({ ...(cfg.pane.herdrPath ? { path: cfg.pane.herdrPath } : {}) }), claudeConfigDirs: dirs, dryRun });
    // --json: one object, each tab as cleanPanes said it (`where`, `label`, `state`, `why`).
    if (json) return (process.stdout.write(JSON.stringify({ dryRun, herdr: true, tabs: lines }) + '\n'), 0);
    if (!lines.length) process.stdout.write('no tabs agents-io opened are left here\n');
    for (const l of lines) process.stdout.write(`${l.where}  ${l.label ? JSON.stringify(l.label) : '-'}  ${l.state}${l.why ? `: ${l.why}` : ''}\n`);
    return 0;
  } finally {
    release();
  }
}

/**
 * `pane default [pane|headless]` (docs/design/session-placement §5.3, step 1b): what a create that
 * names this machine and says no pane gets, for a client that declares `session.pane` (the CLI, the
 * chat). Without a value it says the current one. Written into this machine's executor config; the
 * running executor tells its hosts at its next connection.
 */
function paneCommand(prog: string, configPath: string, rest: string[]): number {
  const [sub, value, ...more] = rest;
  if (sub !== 'default' || more.length || (value !== undefined && value !== 'pane' && value !== 'headless')) return (process.stderr.write(`usage: ${prog} pane default [pane|headless]\n`), 2);
  // Reached through the daemon's `aio exec`: the daemon is installed here, and if `aio serve` runs here, its own
  // executor (`executors.local`) is configured from aio's config, which this file is not.
  const viaDaemon = prog.startsWith('aio exec');
  const serveNote = `${prog}: for the machine aio serve runs on (local), set executors.local.pane.default in aio's config instead; aio serve writes its own executor's config at every start\n`;
  try {
    if (value === undefined) {
      const file = readConfigFile(configPath);
      process.stdout.write(`${file.pane?.default ?? 'headless'}${file.pane?.default === undefined ? ' (not set)' : ''}\n`);
      if (viaDaemon) process.stderr.write(serveNote);
      return 0;
    }
    writePaneDefault(configPath, value);
  } catch (e) {
    process.stderr.write(`${prog}: ${e instanceof Error ? e.message : String(e)}\n`);
    if (viaDaemon) process.stderr.write(serveNote);
    return 1;
  }
  if (viaDaemon) process.stderr.write(serveNote);
  process.stdout.write(
    value === 'pane'
      ? `a create that names this machine and says neither --pane nor --headless now runs in a new herdr tab here when herdr runs (read only from clients until pane input lands); the hosts hear it at the next connection (restart ${prog} run to say it now)\n`
      : `a create that names this machine runs headless unless it says --pane; the hosts hear it at the next connection (restart ${prog} run to say it now)\n`,
  );
  return 0;
}

/**
 * `models [set --list "<cmd>" --resolve "<cmd>" [--timeout <ms>] | clear]` (docs/design/session-placement
 * §2.3): this machine's model resolver, a command the owner configures that lists model names and
 * turns one into the harness settings here (`{name}` in `--resolve` is the name, one argument; no
 * shell runs either). Without a subcommand it shows the commands. Written into this machine's
 * executor config (0600); the running executor takes it at its next start.
 */
function modelsCommand(prog: string, configPath: string, rest: string[], v: { list?: string; resolve?: string; timeout?: string }): number {
  const [sub, ...more] = rest;
  const use = `usage: ${prog} models [set --list "<cmd>" --resolve "<cmd> {name}" [--timeout <ms>] | clear]\n`;
  if (more.length || (sub !== undefined && sub !== 'set' && sub !== 'clear')) return (process.stderr.write(use), 2);
  if (sub !== 'set' && (v.list !== undefined || v.resolve !== undefined || v.timeout !== undefined)) return (process.stderr.write(use), 2);
  try {
    if (sub === undefined) {
      const m = readConfigFile(configPath).models;
      if (!m) process.stdout.write(`no model resolver here (${prog} models set --list "<cmd>" --resolve "<cmd> {name}")\n`);
      else process.stdout.write(`list:    ${m.list.map(shellWord).join(' ')}\nresolve: ${m.resolve.map(shellWord).join(' ')}\ntimeout: ${m.timeoutMs ?? 5000} ms\n`);
      return 0;
    }
    if (sub === 'clear') {
      writeModelsSource(configPath, undefined);
      process.stdout.write(`the model resolver is removed; restart ${prog} run to apply it\n`);
      return 0;
    }
    if (v.list === undefined || v.resolve === undefined) return (process.stderr.write(use), 2);
    const timeout = v.timeout !== undefined ? Number(v.timeout) : undefined;
    if (timeout !== undefined && !Number.isInteger(timeout)) return (process.stderr.write(`${prog}: --timeout is a number of milliseconds\n`), 2);
    const list = splitCommand(v.list);
    const resolve = splitCommand(v.resolve);
    if (!list.length || !resolve.length) return (process.stderr.write(use), 2);
    writeModelsSource(configPath, { list, resolve, ...(timeout !== undefined ? { timeoutMs: timeout } : {}) });
  } catch (e) {
    process.stderr.write(`${prog}: ${e instanceof Error ? e.message : String(e)}\n`);
    return 1;
  }
  process.stdout.write(`the model resolver is set; restart ${prog} run to apply it (its names then show in aio models --on <this machine>)\n`);
  return 0;
}

/** An argv element as a shell would need it written (for showing a command). */
const shellWord = (w: string) => (/^[A-Za-z0-9_./:={}@%+-]+$/.test(w) ? w : `'${w.replace(/'/g, `'\\''`)}'`);

/**
 * Test-only (the observe e2e, docs/design/observe-only §12): `AIO_EXEC_OBSERVE_PS` names a file of
 * `ps` output read instead of running `ps`; `AIO_EXEC_OBSERVE_SCAN_MS` shortens the 4 s scan.
 */
function observeTestHooks(env: NodeJS.ProcessEnv) {
  const ps = env.AIO_EXEC_OBSERVE_PS;
  const scan = Number(env.AIO_EXEC_OBSERVE_SCAN_MS);
  if (!ps && !(scan > 0)) return undefined;
  return { ...(ps ? { ps: () => readFileSync(ps, 'utf8') } : {}), ...(scan > 0 ? { scanMs: scan, pace: { scanMs: scan, runningMs: 100, idleMs: 200 } } : {}) };
}

/**
 * Set by `aio serve` for the executor it starts on its own machine (`executors.local`): `stdin` (a
 * pipe from the daemon) — `run` stops when it closes, so a daemon that died (SIGKILL) leaves no
 * executor behind holding the state directory. Removed before anything is started, so no harness
 * inherits it.
 */
export const EXEC_PARENT_ENV = 'AIO_EXEC_WITH_PARENT';

/** Run until SIGINT or SIGTERM (or, under `aio serve`, until its pipe on stdin closes). */
async function serve(stateDir: string, configPath: string, log: ExecLog, env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const withParent = env[EXEC_PARENT_ENV] === 'stdin';
  delete env[EXEC_PARENT_ENV];
  delete process.env[EXEC_PARENT_ENV];
  const hooks = observeTestHooks(env);
  const exec = await runExecutor({ stateDir, configPath, log, ...(hooks ? { observe: hooks } : {}) });
  log('info', `serving ${[...exec.runtimes.keys()].join(', ')}`);
  await new Promise<void>((done) => {
    let stopping = false;
    const stop = () => {
      if (stopping) return;
      stopping = true;
      void exec.stop().then(done);
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    if (withParent) {
      process.stdin.on('end', () => (log('info', 'the daemon that started this executor is gone: stopping'), stop()));
      process.stdin.on('error', stop);
      process.stdin.resume();
    }
  });
  return 0;
}

/** A program name without its directory and a Windows or script extension. */
const programName = (p: string) => basename(p).replace(/\.(exe|cmd|js|mjs)$/i, '');

/**
 * Whether this program was started as `aio` (a link named `aio` to it): the script's path under Node
 * (`process.argv[1]`), and for a compiled single-file binary, whose `argv[1]` is a path inside the
 * binary, the name it was started by (`process.argv0`) or its own path (`process.execPath`).
 */
export function invokedAsAio(p: { argv: readonly string[]; argv0: string; execPath: string } = process): boolean {
  return [p.argv[1], p.argv0, p.execPath].some((x) => typeof x === 'string' && x !== '' && programName(x) === 'aio');
}

export const AIO_LAUNCHER_HELP = `aio: this machine has only the executor, which runs harnesses here for a host elsewhere.
The host's commands (aio serve, aio attach, aio input, …) come with the daemon (@agents-io/daemon).

  aio exec join <invite link> [--no-run]       join a host (its owner approves), then serve it
  aio exec run                                 serve the hosts this machine joined
  aio exec status [--json]                     which hosts, and whether this machine has their token
  aio exec observe [--follow <ref>] [--json]   the terminal agents started by hand here
  aio exec pane default [pane|headless]        whether a session created here without --pane or
                                               --headless opens in a new herdr tab (default headless)
  aio exec models [set --list "<cmd>" --resolve "<cmd> {name}" | clear]
                                               the model names this machine resolves (a command you configure)
  aio exec panes clean [--dry-run] [--json]    with the executor stopped: close the herdr tabs agents-io
                                               opened here whose agent ended
  aio exec --help                              the options`;

/** This program's file: the script under Node, the binary itself when compiled (its `argv[1]` is no file). */
const selfFile = (p: { argv: readonly string[]; execPath: string } = process) => {
  const script = p.argv[1];
  try {
    if (script && statSync(script).isFile()) return script;
  } catch {
    // Not a file: a path inside a compiled binary.
  }
  return p.execPath;
};

/**
 * Another `aio` on PATH than this program (the same file through any link is this program): the
 * daemon's, which a link named `aio` to this program ahead of it on PATH hides.
 */
export function shadowedAio(path: string | undefined, self: string): string | undefined {
  let me;
  try {
    me = statSync(self);
  } catch {
    return undefined;
  }
  for (const dir of (path ?? '').split(delimiter)) {
    if (!dir) continue;
    const file = joinPath(dir, 'aio');
    try {
      const st = statSync(file);
      if (!st.isFile() || (st.dev === me.dev && st.ino === me.ino)) continue;
      accessSync(file, fsConstants.X_OK);
      return file;
    } catch {
      // None here, or not executable.
    }
  }
  return undefined;
}

/** `aio …` on a machine with only the executor: `aio exec <op> …` is this program's `<op> …`; agent reach ops run over `AIO_SOCKET`; anything else gets the help. */
export async function aioLauncher(argv: readonly string[], env: NodeJS.ProcessEnv = process.env, o: { out?: (s: string) => void; err?: (s: string) => void; self?: string } = {}): Promise<number> {
  if (argv[0] === 'exec') return main(argv.slice(1), env, 'aio exec');
  if (argv[0] && REACH_CLI_COMMANDS.has(argv[0])) return runReachCli(argv, env);
  const help = argv.length === 0 || ['help', '--help', '-h'].includes(argv[0]!);
  const write = help ? (o.out ?? ((s) => void process.stdout.write(s))) : (o.err ?? ((s) => void process.stderr.write(s)));
  // The daemon is here after all, behind this link on PATH: say which `aio` has the command.
  const other = help ? undefined : shadowedAio(env.PATH, o.self ?? selfFile());
  const hidden = other ? `aio: this aio is the executor's link and comes first on PATH; the daemon's aio is ${other}: remove this link, or run that one\n` : '';
  write(`${help ? '' : `aio: unknown command ${JSON.stringify(argv[0])} here\n${hidden}`}${AIO_LAUNCHER_HELP}\n`);
  return help ? 0 : 2;
}

// A compiled binary's `argv[1]` is a path inside the binary (realpath fails) and its `import.meta.url`
// may not be the entry's: `import.meta.main` first (Node 24.2+, bun), then the path compare.
const realOr = (p: string) => {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
};
const invoked = process.argv[1] ? pathToFileURL(realOr(process.argv[1])).href : undefined;
if ((import.meta as { main?: boolean }).main ?? invoked === import.meta.url) {
  // Reached through `aio exec` of the daemon: only the usage lines use the name; harnesses never see it.
  const prog = process.env[EXEC_PROG_ENV] || 'aio-exec';
  delete process.env[EXEC_PROG_ENV];
  const asAio = invokedAsAio(process);
  (asAio ? aioLauncher(process.argv.slice(2)) : main(process.argv.slice(2), process.env, prog)).then(
    (code) => process.exit(code),
    (err: unknown) => {
      process.stderr.write(`${asAio ? 'aio exec' : prog}: ${err instanceof Error ? err.message : String(err)}\n`);
      process.exit(1);
    },
  );
}
