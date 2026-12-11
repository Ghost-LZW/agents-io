import { spawn } from 'node:child_process';
import { accessSync, constants as fsConstants, readFileSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { constants as osConstants } from 'node:os';
import { basename, delimiter, dirname, join, resolve } from 'node:path';
import { isatty } from 'node:tty';

/*
 * `aio exec <op> …`: the executor's operations under the one command users know. Everything after
 * `exec` is handed over, unchanged, to the executor program (`aio-exec`, package `@agents-io/executor`,
 * docs/design/host-executor), which stays its own package with its own small dependency set. The
 * daemon does not depend on it (scripts/boundaries.json: the executor is a `program`): it is found at
 * run time, the package installed next to the daemon first (as Node resolves it, else the one of the
 * daemon's own tree: a workspace or a release slot), else an `aio-exec` on PATH.
 */

export const EXEC_PACKAGE = '@agents-io/executor';
export const EXEC_PROGRAM = 'aio-exec';
/** What the executor prints in its usage lines when it was reached through `aio exec`. */
export const EXEC_PROG_ENV = 'AIO_EXEC_PROG';
export const EXEC_INSTALL_HINT = `aio exec: the executor is not installed here; install ${EXEC_PACKAGE} (npm install -g ${EXEC_PACKAGE}), or put its ${EXEC_PROGRAM} program on PATH`;

/** How to start the executor: a command and the arguments before the handed-over ones. */
export interface ExecTarget {
  command: string;
  args: string[];
  /** `package`: @agents-io/executor resolved from the daemon's install; `path`: an aio-exec on PATH. */
  from: 'package' | 'path';
}

const isFile = (p: string) => {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
};

const isExecutable = (p: string) => {
  if (!isFile(p)) return false;
  try {
    accessSync(p, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
};

/** A program name without its directory and a Windows extension. */
const programName = (p: string) => basename(p).replace(/\.exe$/i, '');

/**
 * A file of the executor package installed with the daemon: as Node resolves it from here, else the
 * one in the daemon's own tree, `packages/executor` beside `packages/daemon` (a workspace, and a release
 * slot: the daemon does not depend on the executor, so nothing links it into the daemon's modules).
 * So `aio serve`'s own executor (`executors.local`) and `aio exec` run the executor of the same release
 * as the daemon, never an older `aio-exec` that happens to be on PATH.
 */
export function resolveExecutorFile(id: string, from: string = import.meta.url): string {
  try {
    return createRequire(from).resolve(id);
  } catch (e) {
    try {
      // The package resolves itself by its own name from inside it (its `exports`).
      return createRequire(new URL('../../executor/package.json', from)).resolve(id);
    } catch {
      throw e;
    }
  }
}

/**
 * The executor package installed with the daemon (its `aio-exec` bin, run by this Node), if any. Only
 * when this process runs under a JavaScript runtime (`execPath` is node or bun): a daemon compiled into
 * one binary would start itself again.
 */
export function packageExecutor(resolveFrom: (id: string) => string = resolveExecutorFile, execPath: string = process.execPath): ExecTarget | undefined {
  if (!/^(node|nodejs|bun)$/i.test(programName(execPath))) return undefined;
  let manifest: string;
  try {
    manifest = resolveFrom(`${EXEC_PACKAGE}/package.json`);
  } catch {
    return undefined;
  }
  let bin: unknown;
  try {
    bin = (JSON.parse(readFileSync(manifest, 'utf8')) as { bin?: Record<string, unknown> }).bin?.[EXEC_PROGRAM];
  } catch {
    return undefined;
  }
  if (typeof bin !== 'string') return undefined;
  const file = resolve(dirname(manifest), bin);
  // A package that was never built has no bin file: try PATH instead.
  return isFile(file) ? { command: execPath, args: [file], from: 'package' } : undefined;
}

/**
 * An executable `aio-exec` in one of `PATH`'s directories, the first one. Not Windows' `aio-exec.cmd`:
 * such a shim starts only through a shell, which would parse the arguments again (`&`); there the
 * package route serves (npm installs the two packages side by side).
 */
export function pathExecutor(path: string | undefined): ExecTarget | undefined {
  for (const dir of (path ?? '').split(delimiter)) {
    if (!dir) continue;
    const file = join(dir, EXEC_PROGRAM);
    if (isExecutable(file)) return { command: file, args: [], from: 'path' };
  }
  return undefined;
}

/** Where the executor is: the package next to the daemon, else PATH. */
export function findExecutor(env: NodeJS.ProcessEnv = process.env): ExecTarget | undefined {
  return packageExecutor() ?? pathExecutor(env.PATH);
}

/**
 * The executor `aio serve` starts for its own machine (`executors.local`, docs/design/session-placement
 * §5.3): found as `aio exec` finds it. Test-only: `AIO_EXEC_LOCAL_ARGV` (a JSON array, the command
 * and its leading arguments) names another, so a test runs the executor from source.
 */
export function localExecutorProgram(env: NodeJS.ProcessEnv = process.env): { command: string; args: string[] } | undefined {
  const argv = env.AIO_EXEC_LOCAL_ARGV;
  if (argv) {
    try {
      const a = JSON.parse(argv) as unknown;
      if (Array.isArray(a) && a.length && a.every((x) => typeof x === 'string')) return { command: a[0] as string, args: a.slice(1) as string[] };
    } catch {
      // not a JSON array: the usual lookup
    }
  }
  const t = findExecutor(env);
  return t ? { command: t.command, args: t.args } : undefined;
}

/** The signals a terminal sends to its whole foreground process group (the executor included). */
const GROUP_SIGNALS = ['SIGINT', 'SIGQUIT', 'SIGHUP'] as const;
const SIGNALS = [...GROUP_SIGNALS, 'SIGTERM'] as const;

export interface HandOverOptions {
  env?: NodeJS.ProcessEnv;
  /** The executor to start; default `findExecutor(env)`. `null`: none is installed. */
  target?: ExecTarget | null;
  /** Where this process's signals come from (default `process`). */
  signals?: Pick<NodeJS.Process, 'on' | 'off'>;
  /**
   * Whether this process runs at a terminal (default: stdin, fd 0, is a TTY). There the terminal's Ctrl-C,
   * Ctrl-\ and hangup reach the executor directly (one process group): forwarding them too would
   * deliver them twice, and the executor's second SIGINT is its hard stop. Otherwise they are forwarded.
   * SIGTERM is always forwarded.
   */
  terminal?: boolean;
  /**
   * Replace this process with the executor (`process.execve`: the `aio` bin passes it where the platform
   * has it, POSIX). One process then: every signal reaches the executor once, whoever sends it (a job's
   * `kill %1`, `timeout`, systemd's control group, `kill <pid>`), and nothing is left running when `aio`
   * would have been killed. It does not return; if it throws, a child process is started instead (the
   * default, also for an embedder's `main`). Signals this process ignores stay ignored (SIGPIPE, which
   * Node ignores itself).
   */
  execve?: (file: string, args: string[], env: NodeJS.ProcessEnv) => void;
  /** The executor ended by a signal: end this process the same way (default: the signal on itself). */
  raise?: (signal: NodeJS.Signals) => void;
  err?: (line: string) => void;
}

/**
 * Run the executor with `argv` (what followed `aio exec`): in place of this process where `execve` is
 * given, else as a child with the same stdio, its exit code returned, the signals this process gets
 * passed on, and a death by a signal repeated on this process.
 * Without an executor: one line on how to install it, exit 2.
 */
export function handOver(argv: readonly string[], o: HandOverOptions = {}): Promise<number> {
  const env = o.env ?? process.env;
  const err = o.err ?? ((line: string) => void process.stderr.write(line + '\n'));
  const target = o.target === undefined ? findExecutor(env) : o.target;
  if (!target) {
    err(EXEC_INSTALL_HINT);
    return Promise.resolve(2);
  }
  const childEnv: NodeJS.ProcessEnv = { ...env, [EXEC_PROG_ENV]: 'aio exec' };
  if (o.execve) {
    try {
      o.execve(target.command, [target.command, ...target.args, ...argv], Object.fromEntries(Object.entries(childEnv).filter(([, v]) => v !== undefined)));
    } catch {
      // Not replaced (refused, or no such call here): run it as a child below.
    }
  }
  const signals = o.signals ?? process;
  const terminal = o.terminal ?? isatty(0);
  const raise = o.raise ?? ((s: NodeJS.Signals) => void process.kill(process.pid, s));
  const child = spawn(target.command, [...target.args, ...argv], { stdio: 'inherit', env: childEnv });
  const handlers = SIGNALS.map((s) => {
    const forward = !terminal || !(GROUP_SIGNALS as readonly string[]).includes(s);
    // Listening also keeps this process alive until the executor has ended.
    const h = () => {
      if (forward && child.exitCode === null && child.signalCode === null) child.kill(s);
    };
    signals.on(s, h);
    return [s, h] as const;
  });
  const cleanup = () => {
    for (const [s, h] of handlers) signals.off(s, h);
  };
  return new Promise((done) => {
    let settled = false;
    child.on('error', (e) => {
      if (settled) return;
      settled = true;
      cleanup();
      err(`aio exec: cannot start ${target.command}: ${e.message}`);
      done(1);
    });
    child.on('exit', (code, signal) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (signal) {
        raise(signal);
        done(128 + (osConstants.signals[signal] ?? 0));
        return;
      }
      done(code ?? 1);
    });
  });
}
