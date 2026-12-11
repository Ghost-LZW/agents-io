import { chmodSync, mkdtempSync, renameSync, rmSync, unlinkSync, writeFileSync, writeSync } from 'node:fs';
import { createConnection, createServer, type Server, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

/*
 * The launcher and its local socket (docs/design/session-placement §5.2 step 4, #PL-2, #PL-9).
 *
 * The executor types one line into the new tab's shell: ` exec <state>/aio-launch <launch id>`. The
 * leading space keeps it out of a shell's history where `ignorespace` is on; `exec` replaces the
 * shell, so the pane's process becomes the launcher and then the harness (`process.execve` keeps
 * the pid), and no plain shell is left behind. `aio-launch` is a two-line sh script the executor
 * writes into its state directory at each start: it `exec`s `aio-exec pane-launch --socket <path>`
 * with the id, so the line a person sees in the tab (and the title a shell makes of it) is short and
 * never names node or the release's paths. Right before its `exec` the launcher clears the screen
 * and titles the terminal with the harness's name, so the tab shows the agent from its first frame,
 * also for a terminal UI that sets no title of its own. The launcher connects to the
 * executor's socket (0600, in its state directory), presents the id, and reports its pid, parent pid
 * and `HERDR_PANE_ID`; the executor answers the argv, the environment and the directory, which the
 * launcher `exec`s. So a model's settings reach the harness through this socket only: never through
 * herdr, the shell line or the launcher's arguments, which carry only the id and the socket's path.
 *
 * An id is good once, for as long as the executor waits for its launcher (10 s by default, the
 * pane session's `reportMs`, from the hello to the `exec`): a repeated line never starts a second
 * agent, and a launch the executor called off or gave up on is refused (its connection closed, so a
 * launcher that had its answer does not `exec`). The
 * launcher keeps from the pane's environment only `TERM`, `COLORTERM`, `LANG`, `LC_*` and
 * `HERDR_*` (the person's rc files may set `ANTHROPIC_*`, `CLAUDE_CONFIG_DIR` or a proxy); the rest
 * is the executor's. If it fails before its `exec`, it says why in the tab and waits for Enter.
 *
 * Lines, JSON, one object each: launcher → `{ t: "hello", id, pid, ppid, pane }`; executor →
 * `{ t: "go", argv, env, unset, cwd }` or `{ t: "no", reason }`; launcher → `{ t: "exec" }` right
 * before its `exec` (the socket then closes with the old image), or `{ t: "failed", reason }`.
 */

/** What the launcher says of itself. */
export interface LaunchReport {
  pid: number;
  ppid: number;
  /** `HERDR_PANE_ID` of the pane it runs in. */
  pane?: string;
}

/** What the launcher `exec`s: `argv[0]` is the program's path. */
export interface LaunchPlan {
  argv: string[];
  env: Record<string, string>;
  unset: string[];
  cwd: string;
}

/** How one launch ended, as the executor sees it. */
export type LaunchOutcome = { ok: true; report: LaunchReport } | { ok: false; reason: string };

interface Expected {
  accept(r: LaunchReport): { ok: true; plan: LaunchPlan } | { ok: false; reason: string };
  done(o: LaunchOutcome): void;
  report?: LaunchReport;
  /** Its hello came (single use: a second one is refused). */
  used?: boolean;
  settled?: boolean;
  /** The launcher's connection, once its hello came. */
  sock?: Socket;
  timer?: NodeJS.Timeout;
}

/** Variables the launcher keeps from the pane (its terminal, its language, herdr's own). */
export function keptFromPane(name: string): boolean {
  return name === 'TERM' || name === 'COLORTERM' || name === 'LANG' || name.startsWith('LC_') || name.startsWith('HERDR_');
}

/** The environment the harness gets: the executor's, the pane's terminal and herdr variables over it, then `unset` removed. */
export function launchEnv(plan: Pick<LaunchPlan, 'env' | 'unset'>, pane: Readonly<Record<string, string | undefined>>): Record<string, string> {
  const env: Record<string, string> = { ...plan.env };
  for (const [k, v] of Object.entries(pane)) if (v !== undefined && keptFromPane(k)) env[k] = v;
  for (const k of plan.unset) delete env[k];
  return env;
}

const quote = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
/** A shell word: as it is when it needs no quotes, else quoted. */
const word = (s: string) => (/^[A-Za-z0-9_./@%+=:,-]+$/.test(s) ? s : quote(s));

/** The launcher's script in the state directory: what the launch line runs. */
export const LAUNCH_SCRIPT = 'aio-launch';

/** A process that is agents-io's launcher (before its `exec` into the harness): `aio-exec pane-launch …`, or the `aio-launch` script that runs it. */
export function isLauncherCommand(command: string): boolean {
  return /(^|\s)pane-launch(\s|$)/.test(command) || /(^|[\s/])aio-launch\s+l_/.test(command);
}

/** The launch line (step 4): a leading space, `exec`, the launcher's script and the id; nothing else. */
export function launchLine(script: string, launchId: string): string {
  return ` exec ${word(script)} ${launchId}`;
}

/** The text of the launcher's script: `exec` this program's `pane-launch` on the socket (or say why it cannot, and wait for Enter). */
export function launchScript(self: readonly string[], socket: string): string {
  const prog = self[0] ?? '';
  return [
    '#!/bin/sh',
    "# agents-io's launcher for a new herdr tab (written by aio-exec at each start): becomes the agent.",
    `[ -x ${quote(prog)} ] || { printf '\\nagents-io could not start the agent in this tab: %s is gone\\nPress Enter to close this tab.\\n' ${quote(prog)}; read _; exit 127; }`,
    `exec ${[...self, 'pane-launch', '--socket', socket].map(quote).join(' ')} "$@"`,
    '',
  ].join('\n');
}

/** Write the launcher's script (0700) into the state directory, in one step; its path. */
export function writeLaunchScript(stateDir: string, self: readonly string[], socket: string): string {
  const path = join(stateDir, LAUNCH_SCRIPT);
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, launchScript(self, socket), { mode: 0o700 });
  chmodSync(tmp, 0o700);
  renameSync(tmp, path);
  return path;
}

/** The name a person knows the harness by, from its program's path (`/…/claude.exe` → `claude`, `/…/codex.js` → `codex`). */
export function harnessTitle(program: string): string {
  return basename(program).replace(/\.(?:[mc]?js|exe)$/, '').replace(/[\x00-\x1f\x7f]/g, '') || 'agent';
}

/** What the launcher writes to its terminal right before its `exec`: the title (OSC 2) the harness's name, the screen and its scrollback cleared (the typed line gone). */
export function terminalStart(title: string): string {
  return `\x1b]2;${title}\x07\x1b[H\x1b[2J\x1b[3J`;
}

/** A socket path short enough for `sun_path` (104 bytes on macOS): the state directory's, else a private temporary directory's. */
export function socketPathFor(stateDir: string): { path: string; cleanup(): void } {
  const inState = join(stateDir, 'pane.sock');
  if (Buffer.byteLength(inState) < 100) return { path: inState, cleanup: () => undefined };
  const dir = mkdtempSync(join(tmpdir(), 'aio-exec-'));
  return { path: join(dir, 'pane.sock'), cleanup: () => rmSync(dir, { recursive: true, force: true }) };
}

export class LaunchServer {
  private server: Server | undefined;
  private readonly expected = new Map<string, Expected>();

  /** The launcher's script the launch line runs (written at `start` when the server knows its state directory and program). */
  script: string;

  constructor(
    readonly path: string,
    private readonly log: (level: 'debug' | 'info' | 'warn' | 'error', msg: string) => void = () => undefined,
    private readonly launch?: { stateDir: string; self: readonly string[] },
  ) {
    this.script = launch ? join(launch.stateDir, LAUNCH_SCRIPT) : LAUNCH_SCRIPT;
  }

  async start(): Promise<void> {
    if (this.server) return;
    if (this.launch) this.script = writeLaunchScript(this.launch.stateDir, this.launch.self, this.path);
    try {
      unlinkSync(this.path); // a socket file an earlier process left (the state directory is locked: it is not live)
    } catch {}
    const server = createServer((sock) => this.connection(sock));
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.path, () => resolve());
    });
    chmodSync(this.path, 0o600);
    this.server = server;
  }

  async stop(): Promise<void> {
    const s = this.server;
    this.server = undefined;
    for (const id of [...this.expected.keys()]) this.cancel(id, 'the executor is stopping');
    if (s) await new Promise<void>((r) => s.close(() => r()));
    try {
      unlinkSync(this.path);
    } catch {}
  }

  /**
   * Expect the launcher of `id` (single use, `ttlMs` from now to its `exec`): `accept` checks its
   * report and gives the plan; `done` hears how it ended, once: `ok` once it `exec`ed, else the
   * reason (refused, failed before its `exec`, never came or never `exec`ed within the time, called off).
   */
  expect(id: string, o: { ttlMs: number; accept: Expected['accept']; done: Expected['done'] }): void {
    const e: Expected = { accept: o.accept, done: o.done };
    this.expected.set(id, e);
    const s = Math.round(o.ttlMs / 1000);
    e.timer = setTimeout(() => this.settle(id, e, { ok: false, reason: e.used ? `the launcher did not start the agent within ${s} s` : `the launcher did not report within ${s} s` }, true), o.ttlMs);
    e.timer.unref();
  }

  /** Call a launch off (its open gave up, its session closed): a launcher that comes later is refused, one that had its answer loses its connection before its `exec`. */
  cancel(id: string, reason: string): void {
    const e = this.expected.get(id);
    if (e) this.settle(id, e, { ok: false, reason }, true);
  }

  /** How a launch ended, said once; `drop`: close the launcher's connection (a launcher that has not `exec`ed yet then fails in its tab). */
  private settle(id: string, e: Expected, o: LaunchOutcome, drop = false): void {
    if (e.settled) return;
    e.settled = true;
    if (e.timer) clearTimeout(e.timer);
    if (this.expected.get(id) === e) this.expected.delete(id);
    if (drop && !o.ok) e.sock?.destroy();
    e.done(o);
  }

  private connection(sock: Socket): void {
    let buf = '';
    let e: Expected | undefined;
    let id = '';
    let execing = false;
    const settle = (o: LaunchOutcome) => {
      if (e) this.settle(id, e, o);
    };
    sock.setEncoding('utf8');
    sock.on('error', () => undefined);
    sock.on('data', (d: string) => {
      buf += d;
      for (let i = buf.indexOf('\n'); i >= 0; i = buf.indexOf('\n')) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        let m: Record<string, unknown>;
        try {
          m = JSON.parse(line) as Record<string, unknown>;
        } catch {
          sock.destroy();
          return;
        }
        if (m.t === 'hello' && !e) {
          const asked = typeof m.id === 'string' ? m.id : '';
          const found = this.expected.get(asked);
          if (!found || found.used || found.settled) {
            sock.end(JSON.stringify({ t: 'no', reason: 'this launch id is unknown, used or expired: nothing was started' }) + '\n');
            continue;
          }
          // Single use: whatever happens next, this id is spent.
          found.used = true;
          found.sock = sock;
          e = found;
          id = asked;
          const report: LaunchReport = { pid: Number(m.pid), ppid: Number(m.ppid), ...(typeof m.pane === 'string' ? { pane: m.pane } : {}) };
          const a = Number.isSafeInteger(report.pid) && report.pid > 0 ? e.accept(report) : { ok: false as const, reason: 'the launcher did not say its pid' };
          if (!a.ok) {
            sock.end(JSON.stringify({ t: 'no', reason: a.reason }) + '\n');
            settle({ ok: false, reason: a.reason });
            continue;
          }
          e.report = report;
          sock.write(JSON.stringify({ t: 'go', ...a.plan }) + '\n');
        } else if (m.t === 'exec' && e?.report) execing = true;
        else if (m.t === 'failed') settle({ ok: false, reason: typeof m.reason === 'string' ? m.reason : 'the launcher failed' });
      }
    });
    sock.on('close', () => {
      if (execing && e?.report) settle({ ok: true, report: e.report });
      else settle({ ok: false, reason: 'the launcher ended before it started the agent' });
    });
  }
}

/** Say why in the tab, then wait for Enter (or the end of input), so the person reads it before the tab ends. */
async function failInTab(reason: string, sock: Socket | undefined, out: NodeJS.WritableStream, input: NodeJS.ReadableStream): Promise<number> {
  try {
    sock?.end(JSON.stringify({ t: 'failed', reason }) + '\n');
  } catch {}
  out.write(`\nagents-io could not start the agent in this tab: ${reason}\nPress Enter to close this tab.\n`);
  await new Promise<void>((done) => {
    const finish = () => done();
    input.once('data', finish);
    input.once('end', finish);
    input.once('error', finish);
    (input as NodeJS.ReadStream).resume?.();
  });
  return 1;
}

export interface LauncherOptions {
  socket: string;
  id: string;
  env?: NodeJS.ProcessEnv;
  /** Tests: how the program is replaced (default `process.execve`). */
  execve?: (file: string, argv: string[], env: Record<string, string>) => void;
  /** Tests: the pid it reports (default `process.pid`): an in-process launcher standing in for one process of several. */
  pid?: number;
  chdir?: (dir: string) => void;
  out?: NodeJS.WritableStream;
  input?: NodeJS.ReadableStream;
  /** How long to wait for the executor's answer (default 10 s). */
  timeoutMs?: number;
}

/**
 * `aio-exec pane-launch --socket <path> <id>`: the launcher (step 4). Resolves only when it could
 * not `exec` (its exit code); a successful `exec` never returns.
 */
export async function paneLaunch(o: LauncherOptions): Promise<number> {
  const env = o.env ?? process.env;
  const out = o.out ?? process.stderr;
  const input = o.input ?? process.stdin;
  let sock: Socket | undefined;
  const answer = await new Promise<Record<string, unknown> | string>((done) => {
    const timer = setTimeout(() => done('the executor did not answer'), o.timeoutMs ?? 10_000);
    let buf = '';
    try {
      sock = createConnection(o.socket);
    } catch (e) {
      clearTimeout(timer);
      return done(`cannot reach the executor (${(e as Error).message})`);
    }
    sock.setEncoding('utf8');
    sock.on('error', (e) => (clearTimeout(timer), done(`cannot reach the executor (${(e as NodeJS.ErrnoException).code ?? e.message})`)));
    sock.on('connect', () => sock!.write(JSON.stringify({ t: 'hello', id: o.id, pid: o.pid ?? process.pid, ppid: process.ppid, ...(env.HERDR_PANE_ID ? { pane: env.HERDR_PANE_ID } : {}) }) + '\n'));
    sock.on('data', (d: string) => {
      buf += d;
      const i = buf.indexOf('\n');
      if (i < 0) return;
      clearTimeout(timer);
      try {
        done(JSON.parse(buf.slice(0, i)) as Record<string, unknown>);
      } catch {
        done('the executor answered something unreadable');
      }
    });
    sock.on('close', () => (clearTimeout(timer), done('the executor closed the connection')));
  });
  if (typeof answer === 'string') return failInTab(answer, sock, out, input);
  if (answer.t !== 'go') return failInTab(typeof answer.reason === 'string' ? answer.reason : 'the executor refused this launch', sock, out, input);
  const plan = answer as unknown as LaunchPlan & { t: 'go' };
  if (!Array.isArray(plan.argv) || typeof plan.argv[0] !== 'string' || typeof plan.cwd !== 'string') return failInTab('the executor sent no command', sock, out, input);
  const childEnv = launchEnv({ env: plan.env ?? {}, unset: plan.unset ?? [] }, env);
  try {
    (o.chdir ?? process.chdir)(plan.cwd);
  } catch (e) {
    return failInTab(`cannot enter ${plan.cwd} (${(e as NodeJS.ErrnoException).code ?? (e as Error).message})`, sock, out, input);
  }
  // The executor still wants it (it closes the connection of a launch it called off): only then the `exec`.
  const gone = await new Promise<Error | null | undefined>((r) => {
    if (sock!.destroyed || !sock!.writable) return r(new Error('closed'));
    sock!.write(JSON.stringify({ t: 'exec' }) + '\n', (err) => r(err));
  });
  if (gone) return failInTab('the executor called this launch off', sock, out, input);
  try {
    // Written at once (the `exec` follows): to the terminal's fd itself when the stream has one.
    const start = terminalStart(harnessTitle(plan.argv[0]));
    const fd = (out as { fd?: unknown }).fd;
    if (typeof fd === 'number') writeSync(fd, start);
    else out.write(start);
    const execve = o.execve ?? ((f: string, a: string[], e: Record<string, string>) => process.execve!(f, a, e));
    execve(plan.argv[0], plan.argv, childEnv);
  } catch (e) {
    return failInTab(`cannot run ${plan.argv[0]} (${(e as NodeJS.ErrnoException).code ?? (e as Error).message})`, sock, out, input);
  }
  // Only a test's `execve` returns: the socket closes as an `exec` would close it.
  sock?.destroy();
  return 0;
}
