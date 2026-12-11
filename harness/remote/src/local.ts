import { spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { hostname as osHostname } from 'node:os';
import { join } from 'node:path';
import { ensurePrivateDir, writePrivateFile } from '@agents-io/protocol';
import { wsUrlOf } from './enroll.js';
import type { ExecutorHost } from './host.js';
import { LOCAL_MACHINE_NAME } from './session.js';

/*
 * The host's own machine as an executor (docs/design/session-placement §5.3 "Pane-only instances",
 * amending observe-only §8.4; step 1b): with `executors.local`, `aio serve` starts one `aio-exec`
 * for this machine, named `local`, over loopback. Its machine row is made approved here and its
 * token written into its own state directory (0600), so nobody joins or approves anything. Its
 * config is written by the host: one pane-only instance per Claude Code instance of the host's
 * config, with the same name (an `open` only with `pane`: a session created on `local` in a herdr
 * tab runs there, one in no tab stays in the daemon's process), and the `pane` settings
 * `executors.local.pane` gives. It observes this machine's terminal agents as any executor does.
 * The program is the host's to find (the daemon's `aio exec` route): a module without it starts
 * nothing and says so once.
 */

/** How to start `aio-exec` on this machine (the daemon finds it). */
export interface LocalProgram {
  command: string;
  args: string[];
}

/** `executors.local` resolved: where the child keeps its state and config, and what the config says. */
export interface LocalChildConfig {
  /** `<dataDir>/local-exec`: its config file and state directory. */
  dir: string;
  /** Its pane-only instances, as the executor config writes them. */
  instances: Record<string, Record<string, unknown>>;
  /** Its `pane` section (`default`, `server`, `startTimeoutMs`). */
  pane?: Record<string, unknown>;
  /** `false`: it does not observe this machine's terminal agents (`observe.enabled: false`). */
  observe?: false;
  /**
   * Variables the instances' `"env:NAME"` values name that the daemon has from its env file
   * (`.env.live`) and not in its own environment: given to the child's environment, where those
   * values resolve (never written to its config).
   */
  childEnv?: Record<string, string>;
  /** The daemon's `models` section (feature `models`): the child resolves this machine's model names with the same commands (a session in a tab here). */
  models?: { list: string[]; resolve: string[]; timeoutMs?: number };
  /** The daemon's `launchMaterial` section (PL-12), its file's path expanded: the child asks it for this machine's panes too. Absent: the child's config has none. */
  launchMaterial?: { command?: string[]; file?: string; timeoutMs?: number; onFail?: 'skip' | 'refuse' };
}

export interface LocalChildOptions {
  /** `aio-exec` here, or undefined when it is not installed. */
  program(): LocalProgram | undefined;
  /** Tests: how a child is started (default `spawn`). */
  spawn?: typeof spawn;
  /** Tests: the restart delay after an exit (default 5 s, doubling to 60 s; back to the first after a run of `stableMs`). */
  restartMs?: number;
  /** Tests: how long a run lasts before the restart delay starts over (default 60 s). */
  stableMs?: number;
}

/**
 * What a keeper sets for the one child it controls over IPC (`@agents-io/keeper` supervisor.ts
 * `spawnSlotChild`). A daemon kept by `aio host keep` has them; its local executor is not that
 * child and has no IPC channel, so it never inherits them: with `AIO_KEEPER_CONTROL=1` it would
 * take itself for one `aio exec keep` controls and exit at once. `AIO_SLOT_DIR` stays: it names
 * the release this executor comes from (the daemon's own).
 */
export const KEEPER_CONTROL_ENV = ['AIO_KEEPER_CONTROL', 'AIO_PREWARM', 'AIO_KEEPER_GEN', 'AIO_SLOT', 'AIO_SLOTS_DIR', 'AIO_SLOT_VERSION'] as const;

/** `env` without what a keeper gives only its own child. */
export function withoutKeeperControl(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const out = { ...env };
  for (const k of KEEPER_CONTROL_ENV) delete out[k];
  return out;
}

/** How `aio-exec run` says its state directory is another executor's (`LockError`). */
const LOCKED = /another executor(?: \(pid (\d+)\))? uses /;

/** The files the child reads: its config, its token for this host. */
export function writeLocalChild(c: LocalChildConfig, hostId: string, url: string, token: string): { stateDir: string; configPath: string } {
  ensurePrivateDir(c.dir, 'local executor directory');
  const stateDir = join(c.dir, 'state');
  ensurePrivateDir(stateDir, 'local executor state');
  ensurePrivateDir(join(stateDir, 'hosts'), 'local executor hosts');
  ensurePrivateDir(join(stateDir, 'hosts', hostId), 'local executor host');
  writePrivateFile(join(stateDir, 'hosts', hostId, 'token'), token);
  const configPath = join(c.dir, 'config.json');
  const config = {
    hosts: { [hostId]: { url } },
    harnesses: c.instances,
    cwdRoots: ['/'],
    defaultCwd: '~',
    ...(c.pane && Object.keys(c.pane).length ? { pane: c.pane } : {}),
    ...(c.observe === false ? { observe: { enabled: false } } : {}),
    ...(c.models ? { models: c.models } : {}),
    ...(c.launchMaterial ? { launchMaterial: c.launchMaterial } : {}),
  };
  mkdirSync(c.dir, { recursive: true, mode: 0o700 });
  writeFileSync(configPath, JSON.stringify(config, null, 2) + '\n', { mode: 0o600 });
  return { stateDir, configPath };
}

/** The running child: started once the listener listens, restarted after an exit, stopped with the module. */
export class LocalChild {
  private child: ChildProcess | undefined;
  private stopping = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private delay: number;
  private started = false;

  constructor(
    private readonly cfg: LocalChildConfig,
    private readonly o: LocalChildOptions,
    private readonly log: (level: 'debug' | 'info' | 'warn' | 'error', msg: string) => void,
  ) {
    this.delay = o.restartMs ?? 5000;
  }


  /**
   * Start it for `host` listening on `port` (loopback) or full `url` (e.g. `HttpMux` localUrl).
   * False when it is not started (no program, or the owner revoked `local`), with one line saying why.
   */
  start(host: ExecutorHost, listen: { url: string } | { host: string; port: number; tls?: boolean }): boolean {
    const program = this.o.program();
    if (!program) {
      this.log('info', 'executors.local: aio-exec is not installed here, so this machine opens no herdr tabs (install @agents-io/executor next to the daemon)');
      return false;
    }
    if (!Object.keys(this.cfg.instances).length) this.log('info', 'executors.local: no pane-capable harness instance in this config, so the local executor offers no pane-only instance (it still observes this machine)');
    if (this.stopping) return false;
    const machine = host.enroll.localMachine(LOCAL_MACHINE_NAME, osHostname());
    if (!machine) {
      this.log('info', `executors.local: the machine ${LOCAL_MACHINE_NAME} is revoked here, so the local executor does not start; aio executor approve ${LOCAL_MACHINE_NAME} turns it back on`);
      return false;
    }
    const baseUrl = listenBaseUrl(listen);
    // A fresh token each start (a running child reads it at its next dial).
    const files = writeLocalChild(this.cfg, host.hostId, wsUrlOf(baseUrl), machine.token);
    if (this.started) return true;
    this.started = true;
    this.run(program, files);
    return true;
  }

  private run(program: LocalProgram, files: { stateDir: string; configPath: string }): void {
    if (this.stopping) return;
    const args = [...program.args, 'run', '--state', files.stateDir, '--config', files.configPath];
    // stdin is a pipe it watches (`AIO_EXEC_WITH_PARENT`): when this daemon dies, even by SIGKILL, it stops too.
    const child = (this.o.spawn ?? spawn)(program.command, args, {
      stdio: ['pipe', 'ignore', 'pipe'],
      env: { ...withoutKeeperControl(process.env), ...(this.cfg.childEnv ?? {}), AIO_EXEC_PROG: 'aio exec (local)', AIO_EXEC_WITH_PARENT: 'stdin' },
    });
    this.child = child;
    child.stdin?.on('error', () => {});
    const since = Date.now();
    let locked: { pid?: string } | undefined;
    let tail = '';
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (d: string) => {
      tail += d;
      const lines = tail.split('\n');
      tail = lines.pop() ?? '';
      for (const l of lines) {
        if (!l.trim()) continue;
        const lock = LOCKED.exec(l);
        if (lock) locked = lock[1] ? { pid: lock[1] } : {};
        this.log(/ (error|fatal):/.test(l) ? 'warn' : 'debug', `local executor: ${l}`);
      }
    });
    child.on('error', (e) => this.log('warn', `executors.local: ${program.command} did not start: ${e.message}`));
    child.on('exit', (code, signal) => {
      if (this.child === child) this.child = undefined;
      if (this.stopping) return;
      if (locked) {
        // Another aio-exec holds its state directory (one an earlier daemon left, or one started by hand): it is
        // this machine's executor already and dials with the token written there; starting again would only fail again.
        this.started = false;
        this.log('warn', `executors.local: another aio-exec${locked.pid ? ` (pid ${locked.pid})` : ''} already runs for this machine with ${files.stateDir}; it is not started again. Stop that one and restart aio serve to run this config's`);
        return;
      }
      // A run that lasted starts the delay over; quick exits double it, up to 60 s.
      if (Date.now() - since >= (this.o.stableMs ?? 60_000)) this.delay = this.o.restartMs ?? 5000;
      this.log('warn', `executors.local: the local executor ended (${signal ?? `exit ${code}`}); starting it again in ${Math.round(this.delay / 1000)} s`);
      this.timer = setTimeout(() => this.run(program, files), this.delay);
      this.delay = Math.min(this.delay * 2, 60_000);
    });
    this.log('info', `executors.local: the local executor runs (pid ${child.pid ?? '?'}): this machine (${LOCAL_MACHINE_NAME}) opens herdr tabs and is observed through it`);
  }

  async stop(): Promise<void> {
    this.stopping = true;
    if (this.timer) clearTimeout(this.timer);
    const child = this.child;
    if (!child || child.exitCode !== null || child.signalCode !== null) return;
    const exited = new Promise<void>((r) => child.once('exit', () => r()));
    child.kill('SIGTERM');
    const t = setTimeout(() => child.kill('SIGKILL'), 5000);
    await exited;
    clearTimeout(t);
  }
}

function listenBaseUrl(listen: { url: string } | { host: string; port: number; tls?: boolean }): string {
  if ('url' in listen) return listen.url;
  const host = listen.host === '0.0.0.0' || listen.host === '::' ? '127.0.0.1' : listen.host;
  const formatted = host.includes(':') && !host.startsWith('[') ? `[${host}]` : host;
  return `${listen.tls ? 'https' : 'http'}://${formatted}:${listen.port}`;
}
