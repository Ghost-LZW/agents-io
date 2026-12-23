import { execFile } from 'node:child_process';
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readlinkSync, readSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { createHash } from 'node:crypto';
import { authoritativeConversationId, canonicalHarnessKind, type ExecObservedChild } from '@agents-io/protocol';
import { appThreads, recordedAppServer, type AppTarget } from '../codex-app.js';
import { base32 } from '../ids.js';
import { transcriptKinds, transcriptLocator, type TranscriptLocator } from '../transcripts.js';
import { NativeCatalog, validSession } from './native-history.js';
import { terminalKind, nativeKind, nativeHint, type NativeKind } from './native-kind.js';
import { Binder, heldLaunch, WINDOW_SEC, type BindCandidate, type BindChoice, type BindFiles, type BindProc, type Binding, type LaunchedPane, type ObservedKind } from './bind.js';
import { HerdrClient, type HerdrExec, type HerdrMatch } from './herdr.js';
import { hookReporter, pruneHookRecords, readHookRecords, type HookRecord } from './hook-records.js';

/*
 * Discovery of terminal agents a person started by hand (docs/design/observe-only §3.1, §3.2):
 * metadata only, from local sources only.
 *
 *   - one `ps` of the own uid, `LC_ALL=C TZ=UTC`, start times as epoch seconds (never `ps e`: no
 *     process environment is ever read); argv is looked at for the program and the session flags only,
 *     never kept or shown;
 *   - the Claude registry `<config>/sessions/<pid>.json`, read by its exact name for a listed pid and
 *     believed only when that pid's start matches its `procStart` (UTC) within a second: the explicit
 *     session id. Never a `<pid>.*.key`, credentials or settings (OV-1);
 *   - an ancestor walk over the same snapshot: agents-io's own processes are never listed, the first
 *     multiplexer and the first terminal say where it runs;
 *   - transcripts are found by name and `stat`ed; read (a few header lines) only when binding needs it.
 *
 *   - herdr, read directly (§3.2 step 2a, increment 1c): only when a listed process has a `herdr`
 *     ancestor, the machine's `herdr` binary says which server and pane it runs in (its pane's shell
 *     pid on the process's ancestor chain), herdr's state of its agent, and the session herdr's
 *     integration saw there (an explicit id below the registry's). herdr that does not answer leaves
 *     the process in a bare `herdr` pane, with a note.
 *
 * Supports Claude Code, Codex, and Antigravity CLI (`agy`); no tmux panes. For Codex processes
 * without an explicit id or known cwd, open rollout FDs and cwd are read asynchronously via
 * `/proc/<pid>` (Linux) or batched `lsof -n -P` (macOS), never touching env or credentials (OV-1).
 */

export interface PsRow {
  pid: number;
  ppid: number;
  /** null: no controlling terminal. */
  tty: string | null;
  startSec: number;
  command: string;
}

/** The one `ps` discovery runs: own uid, no environment, full width. */
export const psArgs = (uid: number): string[] => ['-U', String(uid), '-ww', '-o', 'pid=,ppid=,tty=,lstart=,command='];

/** How long one `ps` may take: `max(5 s, 3x the last good run)`, at most 30 s (a loaded machine answers slowly, never forever). */
export const PS_TIMEOUT = { minMs: 5_000, maxMs: 30_000, factor: 3 } as const;

/** The `ps` timeout after a good run of `lastGoodMs` (none yet: the floor). */
export function psTimeoutMs(lastGoodMs: number | undefined, o: { minMs?: number; maxMs?: number } = {}): number {
  const min = o.minMs ?? PS_TIMEOUT.minMs;
  const max = Math.max(min, o.maxMs ?? PS_TIMEOUT.maxMs);
  return Math.min(max, Math.max(min, Math.ceil((lastGoodMs ?? 0) * PS_TIMEOUT.factor)));
}

const psEnv = (tz = true): Record<string, string> => ({ LC_ALL: 'C', ...(tz ? { TZ: 'UTC' } : {}), PATH: process.env.PATH ?? '/usr/bin:/bin' });

/**
 * Run `ps` asynchronously (`execFile`: a slow `ps` on a loaded machine never holds the executor's
 * event loop, its links, acks, pings and deadline timers). Rejects on a timeout (`ETIMEDOUT`), an
 * abort, or a failure.
 */
export function execPs(args: readonly string[], o: { timeoutMs: number; signal?: AbortSignal; tz?: boolean; maxBuffer?: number }): Promise<string> {
  return new Promise((resolve, reject) => {
    try {
      const child = execFile(
        'ps',
        [...args],
        { encoding: 'utf8', env: psEnv(o.tz ?? true), timeout: o.timeoutMs, killSignal: 'SIGKILL', maxBuffer: o.maxBuffer ?? 32 * 1024 * 1024, ...(o.signal ? { signal: o.signal } : {}) },
        (err, stdout) => {
          if (!err) return resolve(stdout);
          const e = err as NodeJS.ErrnoException & { killed?: boolean; signal?: string | null };
          if (e.killed && e.name !== 'AbortError' && !o.signal?.aborted) reject(Object.assign(new Error(`ps did not answer within ${o.timeoutMs} ms`), { code: 'ETIMEDOUT' }));
          else reject(err);
        },
      );
      child.stdin?.end();
    } catch (e) {
      reject(e);
    }
  });
}

/** The one `ps` discovery runs (own uid, no environment, full width), asynchronously. */
export function runPs(uid: number, o: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<string> {
  return execPs(psArgs(uid), { timeoutMs: o.timeoutMs ?? PS_TIMEOUT.minMs, ...(o.signal ? { signal: o.signal } : {}) });
}

/**
 * The last successful discovery scan's rows by pid (any `Discovery` of this process), with when it
 * ended: `procStat` answers from it while it is young, so a check right after a scan runs no `ps`.
 */
let lastRows: { at: number; byPid: ReadonlyMap<number, PsRow> } | undefined;

/** Discovery's scan hands its rows here (tests: `undefined` forgets them). */
export function rememberPsRows(rows: readonly PsRow[] | undefined, at = Date.now()): void {
  lastRows = rows ? { at, byPid: new Map(rows.map((r) => [r.pid, r])) } : undefined;
}

/** How young the last scan's rows must be for `procStat` to answer from them. */
export const PROC_ROWS_MAX_AGE_MS = 5_000;

/**
 * One process's start time (epoch seconds, UTC as `ps` gives it under `TZ=UTC`) and command line
 * (session-placement §5.6 step 1c: a pane's process is followed again only when its pid and start
 * match the journal's); undefined when it is not there or `ps` did not answer. From the last scan's
 * rows when they are young and list the pid, else one asynchronous `ps -p`.
 */
export async function procStat(pid: number): Promise<{ startSec: number; command: string } | undefined> {
  const cached = lastRows && Date.now() - lastRows.at < PROC_ROWS_MAX_AGE_MS ? lastRows.byPid.get(pid) : undefined;
  if (cached) return { startSec: cached.startSec, command: cached.command };
  let out: string;
  try {
    out = await execPs(['-ww', '-o', 'lstart=,command=', '-p', String(pid)], { timeoutMs: 3000 });
  } catch {
    return undefined;
  }
  const m = /^\s*(\w{3}\s+\w{3}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s(.*)$/m.exec(out);
  const startSec = m ? parseUtcStart(m[1]!) : undefined;
  return m && startSec !== undefined ? { startSec, command: m[2]!.trim() } : undefined;
}

/** `ps` state of one pid (`Z`: a zombie, ended and not reaped yet); undefined when `ps` does not list it. Asynchronous. */
export async function procState(pid: number): Promise<string | undefined> {
  try {
    const out = (await execPs(['-o', 'stat=', '-p', String(pid)], { timeoutMs: 3000, tz: false })).trim();
    return out || undefined;
  } catch {
    return undefined;
  }
}

/**
 * The live children of a pid (`ps -A -o pid=,ppid=,stat=`, zombies left out): what still runs under
 * a person's shell once a retire ended its agent (decision 85); undefined when `ps` did not answer.
 */
export async function procChildren(pid: number): Promise<number[] | undefined> {
  let out: string;
  try {
    out = await execPs(['-A', '-o', 'pid=,ppid=,stat='], { timeoutMs: 3000, tz: false, maxBuffer: 8 * 1024 * 1024 });
  } catch {
    return undefined;
  }
  const kids: number[] = [];
  for (const line of out.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\S+)/.exec(line);
    if (m && Number(m[2]) === pid && !m[3]!.startsWith('Z')) kids.push(Number(m[1]));
  }
  return kids;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const LSTART = /^\s*(\w{3})\s+(\w{3})\s+(\d{1,2})\s+(\d{2}):(\d{2}):(\d{2})\s+(\d{4})\s*$/;

/** `Thu Dec  3 14:01:38 2026` read as UTC (`ps` under `TZ=UTC`, the registry's `procStart`) → epoch seconds. */
export function parseUtcStart(s: string): number | undefined {
  const m = LSTART.exec(s);
  if (!m) return undefined;
  const month = MONTHS.indexOf(m[2]!);
  if (month < 0) return undefined;
  return Date.UTC(+m[7]!, month, +m[3]!, +m[4]!, +m[5]!, +m[6]!) / 1000;
}

const PS_LINE = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\w{3}\s+\w{3}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s(.*)$/;

export function parsePs(text: string): PsRow[] {
  const rows: PsRow[] = [];
  for (const line of text.split('\n')) {
    const m = PS_LINE.exec(line);
    if (!m) continue;
    const startSec = parseUtcStart(m[4]!);
    if (startSec === undefined) continue;
    const tty = m[3]!;
    rows.push({ pid: +m[1]!, ppid: +m[2]!, tty: tty === '?' || tty === '??' || tty === '-' ? null : tty, startSec, command: m[5]!.trim() });
  }
  return rows;
}

/** The program's name: a macOS app bundle's name, else the basename of argv[0] (`-zsh` → `zsh`). */
export function programOf(command: string): string {
  const app = /^\/.*?\/([^/]+)\.app\/Contents\//.exec(command);
  if (app) return app[1]!;
  return basename(command.split(/\s+/)[0] ?? '').replace(/^-/, '').replace(/:$/, ''); // `-zsh`, `sshd: user@pts/0`
}

const WRAPPERS = /^(node|nodejs|bun|deno|tsx)(\d+)?$/;
const CLAUDE_SCRIPT = /(^|\/)(claude|@anthropic-ai\/claude-code\/cli\.m?js)$/;
const CODEX_SCRIPT = /(^|\/)(codex|@openai\/codex\/bin\/codex\.m?js)$/;
const AGY_SCRIPT = /(^|\/)(agy|antigravity-cli)(\.m?js)?$/;
const AGY_NON_INTERACTIVE = new Set(['acp', 'serve', 'mcp']);
/** Runtime options whose value is the next argument (`node -r x script`, `node --import tsx script`). */
const VALUE_OPTIONS = new Set(['-r', '--require', '--import', '--loader', '--experimental-loader', '-C', '--conditions', '--env-file', '--preload', '--config', '--title']);
/** Runtime options after which there is no script (`node -e '…'`). */
const NO_SCRIPT = new Set(['-e', '--eval', '-p', '--print']);

/** The script a `node`/`bun`/`tsx` wrapper runs: its first argument that is neither an option nor an option's value. */
function scriptOf(argv: string[]): string | undefined {
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i]!;
    if (NO_SCRIPT.has(a)) return undefined;
    if (VALUE_OPTIONS.has(a)) i++;
    else if (a === 'run' && i === 1 && /^(bun|deno)/.test(basename(argv[0] ?? ''))) continue;
    else if (!a.startsWith('-')) return a;
  }
  return undefined;
}

/** The interactive agent UI, excluding auxiliary servers and non-interactive runners. */
export function harnessOf(command: string): ObservedKind | undefined {
  const argv = command.split(/\s+/);
  const prog = programOf(command);
  if (prog === 'claude') return 'claude-code';
  if (prog === 'codex') return argv.includes('app-server') ? undefined : 'codex';
  if (prog === 'agy' || prog === 'antigravity-cli') return AGY_NON_INTERACTIVE.has(argv[1] ?? '') ? undefined : 'agy';
  if (WRAPPERS.test(prog)) {
    const s = scriptOf(argv);
    if (s && CLAUDE_SCRIPT.test(s)) return 'claude-code';
    if (s && CODEX_SCRIPT.test(s)) return argv.includes('app-server') ? undefined : 'codex';
    if (s && AGY_SCRIPT.test(s)) {
      const idx = argv.indexOf(s);
      return AGY_NON_INTERACTIVE.has(argv[idx + 1] ?? '') ? undefined : 'agy';
    }
    return s ? terminalKind(s, argv.slice(argv.indexOf(s) + 1)) : undefined;
  }
  return terminalKind(argv[0] ?? '', argv.slice(1));
}

/** A `codex app-server` process: the server a Codex TUI of 0.174+ talks to (`--managed-daemon`), which holds the rollouts. */
export function isCodexAppServer(command: string): boolean {
  const argv = command.split(/\s+/);
  const prog = programOf(command);
  if (prog === 'codex') return argv.includes('app-server');
  if (WRAPPERS.test(prog)) {
    const s = scriptOf(argv);
    return !!s && CODEX_SCRIPT.test(s) && argv.includes('app-server');
  }
  return false;
}

const AGENTS_IO = /(^|\/)(aio|aio-exec)$|(^|\/)packages\/(daemon|executor)\/(dist|src)\/|@agents-io\/(daemon|executor)\//;
const HOLD_DAEMON = /(^|\/)(aio-hold|hold-daemon(\.[cm]?[jt]s)?)$/;

/** An agents-io process (`aio`, `aio-exec`, or node running one): what it starts is never listed (§3.5). */
export function isAgentsIo(command: string): boolean {
  const argv = command.split(/\s+/);
  const prog = programOf(command);
  if (prog === 'aio' || prog === 'aio-exec') return true;
  if (WRAPPERS.test(prog)) {
    const s = scriptOf(argv);
    return !!s && AGENTS_IO.test(s);
  }
  return false;
}

/**
 * True when `command` is an agents-io process or a detached hosted supervisor (`aio-hold` /
 * `hold-daemon` or `codex app-server`) whose child processes belong to hosted sessions (RF-18).
 */
export function isHostedAncestor(command: string): boolean {
  if (isAgentsIo(command)) return true;
  const argv = command.split(/\s+/);
  const prog = programOf(command);
  if (prog === 'aio-hold' || prog === 'hold-daemon') return true;
  if (prog === 'codex' && argv.includes('app-server')) return true;
  if (WRAPPERS.test(prog)) {
    const s = scriptOf(argv);
    if (!s) return false;
    if (HOLD_DAEMON.test(s)) return true;
    if (CODEX_SCRIPT.test(s) && argv.includes('app-server')) return true;
  }
  return false;
}

const SHELLS = new Set(['sh', 'bash', 'zsh', 'fish', 'dash', 'ksh', 'mksh', 'tcsh', 'csh', 'nu', 'xonsh', 'elvish', 'login', 'sudo', 'su', 'doas', 'env', 'script', 'nohup', 'time', 'direnv', 'mise', 'asdf']);
const MUX: Record<string, string> = { herdr: 'herdr', tmux: 'tmux', zellij: 'zellij', wezterm: 'wezterm', 'wezterm-gui': 'wezterm', 'wezterm-mux-server': 'wezterm', kitty: 'kitty' };
const TERMINALS: Record<string, string> = {
  sshd: 'ssh',
  'sshd-session': 'ssh',
  iTerm2: 'iTerm2',
  iTerm: 'iTerm2',
  Terminal: 'Terminal',
  ghostty: 'Ghostty',
  Ghostty: 'Ghostty',
  Alacritty: 'Alacritty',
  alacritty: 'Alacritty',
  WarpTerminal: 'Warp',
  Warp: 'Warp',
  'Visual Studio Code': 'VS Code',
  Code: 'VS Code',
  code: 'VS Code',
  Cursor: 'Cursor',
  'gnome-terminal-server': 'GNOME Terminal',
  konsole: 'Konsole',
  'xfce4-terminal': 'Xfce Terminal',
  xterm: 'xterm',
  foot: 'foot',
};
const ROOTS = new Set(['launchd', 'init', 'systemd', 'kernel_task']);

export interface Where {
  mux: string;
  /** In a herdr pane the executor bound: the herdr server's session name and the pane id (§2.5). */
  server?: string;
  pane?: string;
  terminal?: string;
  /** Multiplexer workspace & tab metadata from local `herdr` (OV-8: never screen content or `terminal_title*`). */
  workspaceId?: string;
  workspaceLabel?: string;
  tabId?: string;
  tabLabel?: string;
}

/** PaneHerdr.startNamed spawns this executable and exactly these arguments. An app bundle's
 * display name (programOf), a shell command or another program with the same flags is insufficient. */
const NAMED_SERVER_ARGS = /^\s+--session\s+(?!default\s)[^-\s]\S*\s+server$/;
function namedHerdrServer(command: string, path = 'herdr'): boolean {
  if (!command.endsWith('server')) return false;
  if (path.includes('/')) return command.startsWith(path) && NAMED_SERVER_ARGS.test(command.slice(path.length));
  const end = command.search(/\s/);
  return end > 0 && basename(command.slice(0, end)) === path && NAMED_SERVER_ARGS.test(command.slice(end));
}

/** The executor entry point can also be installed as the `aio exec` launcher. */
function isPaneExecutor(command: string): boolean {
  const argv = command.split(/\s+/);
  const runtime = WRAPPERS.test(basename(argv[0]!));
  const entry = runtime ? scriptOf(argv) : argv[0];
  if (!entry) return false;
  const name = basename(entry);
  if (name === 'aio') return argv[argv.indexOf(entry) + 1] === 'exec';
  return name === 'aio-exec' || (runtime && /(^|\/)(packages|@agents-io)\/executor\/(dist|src)\/main\.[jt]s$/.test(entry));
}

/** Walk up at most 30 parents: an agents-io ancestor, the first multiplexer, the first terminal, and any same-kind harness ancestor. */
export function ancestry(row: PsRow, byPid: ReadonlyMap<number, PsRow>, herdrPath?: string): { agentsIo: boolean; where: Where; parentSame: boolean; parentHarnessPid?: number } {
  const kind = harnessOf(row.command);
  let mux: string | undefined;
  let terminal: string | undefined;
  let agentsIo = false;
  let parentSame = false;
  let parentHarnessPid: number | undefined;
  let topLevel = true;
  let outsideServer = false;
  let p = byPid.get(row.ppid);
  for (let i = 0; p && i < 30; i++, p = byPid.get(p.ppid)) {
    if (isAgentsIo(p.command)) agentsIo = true;
    // A named server always ends pane attribution. Ownership can still come from above it.
    if (outsideServer) {
      if (agentsIo || p.ppid === p.pid) break;
      continue;
    }
    const pKind = harnessOf(p.command);
    const sameKind = kind !== undefined && pKind === kind;
    if (sameKind) {
      parentSame = true;
      if (parentHarnessPid === undefined) parentHarnessPid = p.pid;
    }
    const server = namedHerdrServer(p.command, herdrPath);
    const prog = server ? 'herdr' : programOf(p.command);
    if (!mux && MUX[prog]) mux = MUX[prog];
    else if (!terminal && !SHELLS.has(prog) && !MUX[prog] && !ROOTS.has(prog) && pKind === undefined) terminal = TERMINALS[prog] ?? prog;
    if (p.ppid === p.pid) break;
    if (server) {
      // Ignore only the direct executor parent of a top-level pane client. A service below
      // the server can allocate another tty or share its parent's pane.
      const launcher = byPid.get(p.ppid);
      if (topLevel && launcher && isPaneExecutor(launcher.command)) break;
      outsideServer = true;
    } else if (!SHELLS.has(prog) && !(sameKind && WRAPPERS.test(prog))) {
      // Keep a runtime wrapper and its native binary together for open-rollout lookup.
      topLevel = false;
    }
  }
  return { agentsIo, where: { mux: mux ?? 'none', ...(terminal ? { terminal } : {}) }, parentSame, ...(parentHarnessPid !== undefined ? { parentHarnessPid } : {}) };
}

const SESSION_FLAGS = new Set(['--resume', '-r', '--session-id']);
const AGY_SESSION_FLAGS = new Set(['--conversation', '--resume', '-r']);
const CODEX_VALUE_FLAGS = new Set([
  '-m',
  '--model',
  '-C',
  '--cd',
  '-c',
  '--config',
  '-p',
  '--profile',
  '-a',
  '--ask-for-approval',
  '-s',
  '--sandbox',
  '--add-dir',
  '-i',
  '--image',
  '--enable',
  '--disable',
  '--local-provider',
  '--color',
  '--output-schema',
  '--output-last-message',
]);
const BAD_VALUE = /^-|[/*?[]/;

/** The session id argv names (`--resume X`, `-r X`, `--session-id X`, `=X` forms; `agy --conversation X`; or Codex `resume [flags] <id>` subcommand). */
export function argvSessionId(command: string, kind: ObservedKind = 'claude-code'): string | undefined {
  if (nativeKind(kind)) return nativeHint(command, kind);
  const argv = command.split(/\s+/);
  if (kind === 'agy') {
    let start = 1;
    if (WRAPPERS.test(programOf(command))) {
      const s = scriptOf(argv);
      const sIdx = s ? argv.indexOf(s, 1) : -1;
      if (sIdx < 0) return undefined;
      start = sIdx + 1;
    }
    if (AGY_NON_INTERACTIVE.has(argv[start] ?? '')) return undefined;
    for (let i = start; i < argv.length; i++) {
      const a = argv[i]!;
      if (a === '--') break;
      const eq = a.indexOf('=');
      let v: string | undefined;
      if (eq > 0 && AGY_SESSION_FLAGS.has(a.slice(0, eq))) v = a.slice(eq + 1);
      else if (AGY_SESSION_FLAGS.has(a)) v = argv[i + 1];
      if (v !== undefined) return v && !BAD_VALUE.test(v) && SESSION_ID.test(v) ? v : undefined;
    }
    return undefined;
  }
  if (kind === 'codex') {
    // Only treat `resume` as the subcommand when it is the first positional argument (after any global flags
    // and, for node/bun/tsx wrappers, after the codex script path): never match the word `resume` inside a prompt.
    let start = 1;
    if (WRAPPERS.test(programOf(command))) {
      const s = scriptOf(argv);
      const sIdx = s ? argv.indexOf(s, 1) : -1;
      if (sIdx < 0) return undefined;
      start = sIdx + 1;
    }
    let resumeIdx = -1;
    for (let i = start; i < argv.length; i++) {
      const a = argv[i]!;
      if (a === '--') return undefined;
      if (a.startsWith('-')) {
        if (!a.includes('=') && CODEX_VALUE_FLAGS.has(a)) i++;
        continue;
      }
      if (a === 'resume') resumeIdx = i;
      break;
    }
    if (resumeIdx < 0) return undefined;
    for (let i = resumeIdx + 1; i < argv.length; i++) {
      const a = argv[i]!;
      if (a === '--last' || a === '-l') return undefined;
      if (a === '--') {
        const v = argv[i + 1];
        return v && !BAD_VALUE.test(v) && SESSION_ID.test(v) ? v : undefined;
      }
      if (a.startsWith('-')) {
        if (!a.includes('=') && CODEX_VALUE_FLAGS.has(a)) i++;
        continue;
      }
      return !BAD_VALUE.test(a) && SESSION_ID.test(a) ? a : undefined;
    }
    return undefined;
  }
  for (let i = 1; i < argv.length; i++) {
    const a = argv[i]!;
    const eq = a.indexOf('=');
    let v: string | undefined;
    if (eq > 0 && SESSION_FLAGS.has(a.slice(0, eq))) v = a.slice(eq + 1);
    else if (SESSION_FLAGS.has(a)) v = argv[i + 1];
    if (v !== undefined) return v && !BAD_VALUE.test(v) ? v : undefined;
  }
  return undefined;
}

// ---------- the Claude registry and transcripts ----------

/** What discovery keeps of a registry file: never its name, socket or job fields (except parkedJobId to follow Claude Code's background PTY continuation). */
export interface ClaudeRegistry {
  sessionId?: string;
  cwd?: string;
  procStartSec?: number;
  rawProcStart?: unknown;
  status?: string;
  kind?: string;
  entrypoint?: string;
  version?: string;
  parkedJobId?: string;
  /** Ancestor session IDs when this registry followed Claude Code's `parkedJobId` chain. */
  continuedFrom?: readonly string[];
}

export interface ParkedClaudeResolution {
  sessionId?: string;
  status?: string;
  continuedFrom?: readonly string[];
  parkedPid?: number;
}

function defaultPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Follow Claude Code's `parkedJobId` chain (`sessions/<pid>.json` -> live `kind: "bg"` session
 * whose `jobId` matches) so interactive sessions parked into a background daemon PTY resolve to
 * the live continuation's `sessionId` and `status` while keeping ancestor IDs in `continuedFrom`.
 */
export function resolveParkedClaudeRegistry(
  dir: string,
  initial: { sessionId?: string; status?: string; parkedJobId?: string },
  opts: {
    alive?: (pid: number) => boolean;
    startSecOfPid?: (pid: number) => number | undefined;
    procStartTicks?: (pid: number) => string | undefined;
  } = {},
): ParkedClaudeResolution {
  let sessionId = initial.sessionId;
  let status = initial.status;
  let jobId = initial.parkedJobId;
  if (!jobId) return { ...(sessionId ? { sessionId } : {}), ...(status ? { status } : {}) };

  const alive = opts.alive ?? defaultPidAlive;
  const readTicks = opts.procStartTicks ?? readLinuxProcStartTicks;
  const sessionsDir = join(dir, 'sessions');
  let names: string[];
  try {
    names = readdirSync(sessionsDir);
  } catch {
    return { ...(sessionId ? { sessionId } : {}), ...(status ? { status } : {}) };
  }

  interface BgEntry {
    pid: number;
    sessionId: string;
    status?: string;
    parkedJobId?: string;
    updatedAt: number;
  }
  const byJob = new Map<string, BgEntry>();
  for (const name of names) {
    if (!name.endsWith('.json')) continue;
    let raw: Record<string, unknown>;
    try {
      raw = JSON.parse(readFileSync(join(sessionsDir, name), 'utf8')) as Record<string, unknown>;
    } catch {
      continue;
    }
    if (raw.kind !== 'bg' || typeof raw.jobId !== 'string' || !raw.jobId) continue;
    const bgPid = typeof raw.pid === 'number' && Number.isInteger(raw.pid) && raw.pid > 0 ? raw.pid : undefined;
    const bgSessionId = typeof raw.sessionId === 'string' && SESSION_ID.test(raw.sessionId) ? raw.sessionId : undefined;
    if (bgPid === undefined || bgSessionId === undefined) continue;
    if (!alive(bgPid)) continue;
    if (raw.procStart != null) {
      const startSec = opts.startSecOfPid?.(bgPid);
      if (startSec !== undefined) {
        if (!procStartMatches(raw.procStart, bgPid, startSec, readTicks)) continue;
      } else if (typeof raw.procStart === 'string' && /^\d+$/.test(raw.procStart)) {
        const ticks = readTicks(bgPid);
        if (ticks !== undefined && ticks.length > 0 && raw.procStart !== ticks) continue;
      }
    }
    const updatedAt =
      typeof raw.updatedAt === 'number' && Number.isFinite(raw.updatedAt)
        ? raw.updatedAt
        : typeof raw.startedAt === 'number' && Number.isFinite(raw.startedAt)
          ? raw.startedAt
          : 0;
    const prev = byJob.get(raw.jobId);
    if (!prev || updatedAt >= prev.updatedAt) {
      byJob.set(raw.jobId, {
        pid: bgPid,
        sessionId: bgSessionId,
        ...(typeof raw.status === 'string' ? { status: raw.status } : {}),
        ...(typeof raw.parkedJobId === 'string' && raw.parkedJobId ? { parkedJobId: raw.parkedJobId } : {}),
        updatedAt,
      });
    }
  }

  const visited = new Set<string>();
  const continuedFrom: string[] = [];
  let parkedPid: number | undefined;
  while (jobId && !visited.has(jobId) && visited.size < 16) {
    visited.add(jobId);
    const next = byJob.get(jobId);
    if (!next) break;
    if (sessionId && sessionId !== next.sessionId && !continuedFrom.includes(sessionId)) {
      continuedFrom.push(sessionId);
    }
    sessionId = next.sessionId;
    status = next.status ?? status;
    parkedPid = next.pid;
    jobId = next.parkedJobId;
  }

  return {
    ...(sessionId ? { sessionId } : {}),
    ...(status ? { status } : {}),
    ...(continuedFrom.length ? { continuedFrom } : {}),
    ...(parkedPid !== undefined ? { parkedPid } : {}),
  };
}

const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9-]{0,127}$/;

/** Read `/proc/<pid>/stat` field 22 (`starttime` in clock ticks) on Linux; `undefined` elsewhere or when unreadable. */
export function readLinuxProcStartTicks(pid: number): string | undefined {
  if (process.platform !== 'linux' || !Number.isInteger(pid) || pid <= 0) return undefined;
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    const close = stat.lastIndexOf(')');
    if (close < 0) return undefined;
    const fields = stat.slice(close + 1).trim().split(/\s+/);
    const ticks = fields[19];
    return ticks && /^\d+$/.test(ticks) ? ticks : undefined;
  } catch {
    return undefined;
  }
}

/** A registry file's `procStart` in epoch seconds: `ps lstart` text (UTC), or a number in seconds or milliseconds. */
export function procStartOf(v: unknown): number | undefined {
  if (typeof v === 'string') return parseUtcStart(v);
  if (typeof v === 'number' && Number.isFinite(v)) return v > 1e12 ? Math.floor(v / 1000) : v;
  return undefined;
}

/**
 * Whether a registry file's `procStart` matches a process (`pid`, `startSec`): supports Linux
 * decimal clock-tick strings against `/proc/<pid>/stat`, numeric epoch strings (sec/ms), numeric
 * epoch values, and UTC `ps lstart` strings.
 */
export function procStartMatches(
  rawProcStart: unknown,
  pid: number,
  startSec: number,
  readTicks: (pid: number) => string | undefined = readLinuxProcStartTicks,
): boolean {
  if (typeof rawProcStart === 'string' && /^\d+$/.test(rawProcStart)) {
    const ticks = readTicks(pid);
    if (ticks !== undefined && ticks.length > 0 && rawProcStart === ticks) return true;
    const n = Number(rawProcStart);
    if (Number.isFinite(n) && n > 1e9) {
      const epochSec = n > 1e12 ? Math.floor(n / 1000) : n;
      return Math.abs(epochSec - startSec) <= 1;
    }
    return false;
  }
  const sec = procStartOf(rawProcStart);
  return sec !== undefined && Math.abs(sec - startSec) <= 1;
}

/** Desktop ownership is tied to the Codex home and thread, independent of the server PID.
 * It must never be interpreted as a process to signal or a pane to relaunch. */
export const isDesktopOwner = (owner: string | undefined): owner is `desktop:${string}` => owner?.startsWith('desktop:') === true;

const OWNER_KEY = /^pid:(\d+):(\d+)$/;

/** Whether two `pid:<pid>:<startSec>` owner keys name the same process (with ±1 s `ps lstart` tolerance). */
export function ownersMatch(a: string, b: string): boolean {
  if (a === b) return true;
  const ma = OWNER_KEY.exec(a);
  const mb = OWNER_KEY.exec(b);
  if (!ma || !mb) return false;
  return ma[1] === mb[1] && Math.abs(Number(ma[2]) - Number(mb[2])) <= 1;
}

/** Claude's project folder name for a cwd: every character outside `[A-Za-z0-9-]` becomes `-`. */
export const claudeSlug = (cwd: string): string => cwd.replace(/[^A-Za-z0-9-]/g, '-');

/** `$CLAUDE_CONFIG_DIR`, `~/.claude`, `~/.config/claude`: those that exist, once each. */
export function defaultClaudeConfigDirs(env: Readonly<Record<string, string | undefined>> = process.env, home = homedir()): string[] {
  return existingDirs([env.CLAUDE_CONFIG_DIR, join(home, '.claude'), join(home, '.config', 'claude')]);
}

/** `$CODEX_HOME`, `~/.codex`, `~/.config/codex`: those that exist, once each. */
export function defaultCodexHomes(env: Readonly<Record<string, string | undefined>> = process.env, home = homedir()): string[] {
  return existingDirs([env.CODEX_HOME, join(home, '.codex'), join(home, '.config', 'codex')]);
}

/** `$ANTIGRAVITY_CLI_CONFIG_DIR`, `~/.gemini/antigravity-cli`, `~/.config/antigravity-cli`: those that exist, once each. */
export function defaultAgyHomes(env: Readonly<Record<string, string | undefined>> = process.env, home = homedir()): string[] {
  return existingDirs([env.ANTIGRAVITY_CLI_CONFIG_DIR, join(home, '.gemini', 'antigravity-cli'), join(home, '.config', 'antigravity-cli')]);
}

function existingDirs(candidates: (string | undefined)[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const d of candidates) {
    if (!d) continue;
    try {
      const r = realpathSync(d);
      if (!statSync(r).isDirectory() || seen.has(r)) continue;
      seen.add(r);
      out.push(r);
    } catch {}
  }
  return out;
}

// ---------- the list ----------

export interface ObservedEntry {
  /** Stable while the process lives: `d_` + base32 of a hash of its owner key. */
  ref: string;
  /** The observe instance that adopts it (`open.harness`). */
  harness: 'observe-claude' | 'observe-codex' | 'observe-agy' | `observe-${NativeKind}`;
  kind: ObservedKind;
  /** Canonical harness kind (`claude-code`, `codex`, `agy`). */
  harnessKind?: string;
  nativeId?: string;
  /** Authoritative top-level conversation id when `bound` is true (never emitted on unbound/duplicate entries). */
  conversationId?: string;
  bound: boolean;
  live: true;
  /** Process start, epoch ms. */
  startedAt: number;
  /** With the home shortened to `~`. */
  cwd?: string;
  where: Where;
  /** In a herdr pane herdr's `agent_status` (`blocked` → `requires_action`), else the registry's status. */
  state: 'running' | 'idle' | 'requires_action' | 'unknown';
  /** `pane` types into a verified terminal pane. `native` sends directly to a verified app thread. */
  input: 'none' | 'pane' | 'native';
  note?: string;
  /**
   * herdr did not answer for its pane in the last scan (slow, or incomplete): its pane, state and
   * `input` are the ones herdr gave last for the same process. Never by itself a change of the list.
   */
  herdrStale?: true;
  /** Feature `origin` (SI-3, OV-8): registry metadata only, never titles or content. */
  version?: string;
  client?: string;
  /** Feature `dispatches` (EX-9, OV-8): count of currently running harness-spawned subagent children. */
  runningChildren?: number;
  /** Feature `dispatches` (EX-9, OV-8): harness-spawned subagent children (metadata only, never content/prompts). */
  children?: ExecObservedChild[];
  /** Optional generic parent conversation id when this entry is itself a subagent/side-chain. */
  parent?: string;
  /** Optional generic session kind when this entry is itself a subagent/side-chain. */
  sessionKind?: 'subagent';
  /**
   * Unbound because several conversations could be its (OV-2): those a person could choose from
   * (`observe.choose`), the last written first; ids and minute-rounded last writes only, never titles (OV-8).
   */
  candidates?: BindChoice[];
}

export interface ClaudeOrigin {
  home: string;
  settings?: string;
}

export function launchPathKey(path: string): string {
  return createHash('sha256').update(path).digest('hex');
}

function claudeOrigin(dir: string, command: string): ClaudeOrigin | undefined {
  const flags = [...command.matchAll(/(?:^|\s)--settings(?:=|\s+|$)(\S*)/g)];
  const file = flags[0]?.[1];
  if (flags.length && (flags.length !== 1 || !file?.startsWith('/') || /\s--\s/.test(command.slice(0, flags[0]!.index! + 1)))) return undefined;
  try {
    return { home: realpathSync(dir), ...(file ? { settings: launchPathKey(file) } : {}) };
  } catch {
    return undefined;
  }
}

/** What `--follow` needs beside the entry; never sent anywhere. */
export interface ObservedLocal {
  /** A user thread on the dedicated local Desktop server. Never part of the wire entry. */
  codexApp?: AppTarget;
  claudeOrigin?: ClaudeOrigin;
  entry: ObservedEntry;
  pid: number;
  startSec: number;
  owner: string;
  /** True when binding was permanently blocked (not a transient startup gap). */
  blocked?: boolean;
  /** True when the process's evidence source transiently failed (e.g. herdr did not answer / incomplete, or open-file lookup failed). */
  evidenceUnavailable?: boolean;
  /** The bound transcript (realpath). */
  path?: string;
  cwd?: string;
  /** Its herdr pane, when herdr answered and one matched (its status only when herdr detected the agent there). */
  nativeSteer?: true;
  herdr?: HerdrMatch;
  /** Ancestor session IDs when this Claude session continued via `parkedJobId`. */
  continuedFrom?: readonly string[];
}

/** Read-only summary of an observed scan entry used by process-proof attribution (RF-18). */
export interface LatestObservedEntry {
  owner: string;
  ref: string;
  kind: ObservedKind;
  bound: boolean;
  nativeId?: string;
  blocked: boolean;
  note?: string;
}

/** Open-file metadata for a single Codex process (cwd + open rollout paths under `<codexHome>/sessions/`). */
export interface OpenProcessFiles {
  cwd?: string;
  files: string[];
}

export interface DiscoverOptions {
  codexApp?: 'native' | 'read' | 'off';
  claudeConfigDirs?: readonly string[];
  codexHomes?: readonly string[];
  agyHomes?: readonly string[];
  /** The `ps` output (tests); default: run it, asynchronously, bounded by `timeoutMs` and stopped by `signal`. */
  ps?: (o: { timeoutMs: number; signal: AbortSignal }) => string | Promise<string>;
  /** Bounds of the `ps` timeout (`psTimeoutMs`; default 5 s to 30 s). */
  psTimeout?: { minMs?: number; maxMs?: number };
  /** Open files and cwd of a Codex pid (tests); default: `/proc/<pid>` on Linux or `lsof` on macOS. */
  openFiles?: (pid: number) => OpenProcessFiles | undefined;
  /** The `codex app-server` pids each Codex TUI pid is connected to (tests); default: `readCodexServerLinks`. */
  codexServerLinks?: (clientPids: readonly number[], serverPids: readonly number[]) => Map<number, number[]> | Promise<Map<number, number[]>>;
  /** Linux `/proc/<pid>/stat` starttime ticks reader (tests); default: `readLinuxProcStartTicks`. */
  procStartTicks?: (pid: number) => string | undefined;
  uid?: number;
  home?: string;
  nativeEnv?: NodeJS.ProcessEnv;
  kinds?: readonly ObservedKind[];
  /** Sessions whose cwd is outside these are not listed (the executor's `cwdRoots`). Default `/`. */
  cwdRoots?: readonly string[];
  /** `claude-code:<nativeId>` of sessions agents-io runs itself (its own driven bindings). */
  excluded?: () => Iterable<string>;
  /** Terminal UIs agents-io started in herdr tabs (its pane bindings): `claude-code:<nativeId>` and the pid it runs as. */
  launched?: () => Iterable<LaunchedPane>;
  /** A driven Claude conversation's own launch home, scoped to its herdr server. */
  claudePaneHomes?: () => ReadonlyMap<string, { server: string; home: string } | undefined>;
  now?: () => number;
  /** `observe.herdr`: `auto` (default: ask the machine's herdr when a listed process runs under one) or `off`. */
  herdr?: 'auto' | 'off';
  /** `observe.herdrPath` (default `herdr` on PATH). */
  herdrPath?: string;
  /** Tests: how the herdr binary is run. */
  herdrExec?: HerdrExec;
  /** `observe.input`: `pane` lists a terminal agent in a herdr pane as taking typed input (increment 4). Default `none`. */
  input?: 'pane' | 'none';
  /**
   * Where the binder's table is kept across restarts (the executor's `<stateDir>/observe-binder.json`):
   * read once before the first scan, written (0600) after a scan that changed it. Absent: memory only.
   */
  binderFile?: string;
  /**
   * Where the harnesses' session hooks write which session each harness process runs (the
   * executor's `<stateDir>/session-hooks/records`, `session-hooks.ts`): the harness's own word,
   * explicit (§3.3 rule 1), also after `/new`, `/clear` and resume. Absent: not read.
   */
  hookRecords?: string;
}

/**
 * A live process that holds a native id (session-placement §5.6 step 1c, the held check before a
 * pane's start again): by its live registry file or its argv (`--resume X`, `--session-id X`),
 * listed or not, with a terminal or without one (a headless `claude -p --resume X`); in a herdr pane
 * when herdr answered for it (`herdr`). Not seen: a process whose registry file is stale (or
 * missing) and whose argv names no id (PL-7 says so).
 */
export interface HeldBy {
  owner: string;
  pid: number;
  startSec: number;
  /** It runs under agents-io or still holds a journaled pane launch. Never a hand-opened holder. */
  agentsIo: boolean;
  where: Where;
  herdr?: HerdrMatch;
}

export const refOf = (owner: string): string => `d_${base32(createHash('sha256').update(owner).digest()).slice(0, 10)}`;

/** 8 base32 characters of a hash of the native id and the transcript's file name (§4.7). */
export const fileKeyOf = (nativeId: string, path: string): string =>
  base32(createHash('sha256').update(`${nativeId}/${basename(path)}`).digest()).slice(0, 8);

const HEADER_BYTES = 64 * 1024;
const HEADER_LINES = 24;
const TAIL_BYTES = 8 * 1024;
/** A subagent transcript without an explicit completion line is treated as running while modified within this window. */
const CHILD_ACTIVE_WINDOW_MS = 120_000;
const MAX_OBSERVED_CHILDREN = 64;

/** herdr's `agent_status` as an `observed` state (§3.1): `idle` and `done` are both ready for input. */
export function herdrState(status: string | undefined): ObservedEntry['state'] | undefined {
  switch (status) {
    case 'working':
      return 'running';
    case 'idle':
    case 'done':
      return 'idle';
    case 'blocked':
      return 'requires_action';
    default:
      return undefined;
  }
}

export class Discovery {
  readonly binder = new Binder();
  /** The machine's herdr, unless `observe.herdr` is `off`. */
  readonly herdr: HerdrClient | undefined;
  private readonly dirs: string[];
  private resolvedCodexDirs: string[] | undefined;
  private resolvedAgyDirs: string[] | undefined;
  /** Transcripts by id in this discovery's dirs (the executor's one locator, `transcripts.ts`). */
  private locate: TranscriptLocator | undefined;
  private readonly home: string;
  private readonly roots: string[];
  private readonly registryCache = new Map<string, { mtimeMs: number; size: number; reg: ClaudeRegistry | undefined }>();
  private last: { at: number; list: ObservedLocal[] } | undefined;
  /** Terminal agents the last scan left out because their cwd is outside `cwdRoots`. */
  outside = 0;
  /** The last scan's holders of each `kind:nativeId` (step 1c's held check), listed or not. */
  private holders = new Map<string, HeldBy[]>();

  /** Who holds `kind:nativeId` as of the last scan (none: an empty list). */
  heldBy(kind: string, nativeId: string): HeldBy[] {
    return this.holders.get(`${kind}:${nativeId}`) ?? [];
  }

  private readonly native: NativeCatalog;

  constructor(private readonly o: DiscoverOptions = {}) {
    this.home = o.home ?? homedir();
    this.native = new NativeCatalog(o.nativeEnv?.HOME || this.home, o.nativeEnv ?? (o.home ? {} : process.env));
    this.dirs = [...(o.claudeConfigDirs ?? defaultClaudeConfigDirs(process.env, this.home))];
    if (o.codexHomes) this.resolvedCodexDirs = [...o.codexHomes];
    if (o.agyHomes) this.resolvedAgyDirs = [...o.agyHomes];
    this.roots = (o.cwdRoots ?? ['/']).map((r) => resolve(r));
    this.herdr = o.herdr === 'off' ? undefined : new HerdrClient({ ...(o.herdrPath ? { path: o.herdrPath } : {}), ...(o.herdrExec ? { exec: o.herdrExec } : {}) });
    if (o.binderFile) {
      try {
        const text = readFileSync(o.binderFile, 'utf8');
        if (this.binder.restore(JSON.parse(text))) this.binderSaved = JSON.stringify(this.binder.state());
      } catch {
        // None yet, or unreadable: start from nothing, as before.
      }
    }
  }

  /** The binder's table as last written to `binderFile`. */
  private binderSaved = '';

  /** Write the binder's table when it changed (atomically, 0600); a failed write is tried again after the next scan. */
  private saveBinder(): void {
    const file = this.o.binderFile;
    if (!file) return;
    const text = JSON.stringify(this.binder.state());
    if (text === this.binderSaved) return;
    const tmp = `${file}.${process.pid}.tmp`;
    try {
      writeFileSync(tmp, text, { mode: 0o600 });
      renameSync(tmp, file);
      this.binderSaved = text;
    } catch {
      // The state directory is gone or full: kept in memory; the next scan tries again.
    }
  }

  private getCodexDirs(): string[] {
    if (!this.resolvedCodexDirs) this.resolvedCodexDirs = [...defaultCodexHomes(process.env, this.home)];
    return this.resolvedCodexDirs;
  }

  private getAgyDirs(): string[] {
    if (!this.resolvedAgyDirs) this.resolvedAgyDirs = [...defaultAgyHomes(process.env, this.home)];
    return this.resolvedAgyDirs;
  }

  /** The config dirs it reads (for a transcript found by id alone). */
  get configDirs(): readonly string[] {
    return this.dirs;
  }

  pinnedClaudeTranscript(home: string, nativeId: string, cwd?: string): string | undefined {
    const dir = this.dirs.find((candidate) => realOrSelf(candidate) === home);
    return dir ? findClaudeTranscriptInDirs([dir], nativeId, cwd) : undefined;
  }

  /**
   * The transcript of a conversation by its id alone (a session whose terminal agent exited
   * while the executor was down: its rest is drained, §3.4). Subagent transcripts are never returned.
   */
  findTranscript(nativeId: string, kind?: ObservedKind): string | undefined {
    if (kind && nativeKind(kind)) {
      const found = this.native.find(kind, nativeId);
      if (found && (!found.cwd || this.inRoots(found.cwd, realOrSelf(found.cwd)))) return found.path;
      return;
    }
    if (!SESSION_ID.test(nativeId)) return undefined;
    this.locate ??= transcriptLocator({ claudeConfigDirs: this.dirs, codexHomes: this.getCodexDirs(), agyHomes: this.getAgyDirs() }, {});
    for (const k of kind ? [kind] : transcriptKinds()) {
      const hit = this.locate(nativeId, k);
      if (hit) return hit.path;
    }
    return undefined;
  }

  /**
   * A person's choice for an unbound terminal agent (`observe.choose`): `nativeId` must be one of the
   * candidates the last scan offered for `ref`. Binds it as the binder's rule 4 says (`Binder.choose`);
   * the next scan lists it bound.
   */
  choose(ref: string, nativeId: string): { ok: true; already?: true } | { ok: false; code: string; message: string } {
    const l = this.last?.list.find((x) => x.entry.ref === ref);
    if (!l) return { ok: false, code: 'not_found', message: `no terminal agent ${ref} is listed now` };
    if (l.entry.bound) {
      return l.entry.nativeId === nativeId ? { ok: true, already: true } : { ok: false, code: 'bound', message: `${ref} is already in conversation ${l.entry.nativeId}` };
    }
    if (!l.entry.candidates?.some((c) => c.nativeId === nativeId)) return { ok: false, code: 'not_a_choice', message: `${nativeId} is not one of the conversations ${ref} could be in` };
    const path = this.findTranscript(nativeId, l.entry.kind);
    if (!path) return { ok: false, code: 'not_found', message: `no transcript of ${nativeId} on this machine` };
    if (!this.binder.choose(l.owner, l.entry.kind, nativeId, path)) return { ok: false, code: 'held', message: `${nativeId} is held by another terminal agent now` };
    return { ok: true };
  }

  /** The last list if it is younger than `maxAgeMs`, else a new scan. */
  async snapshot(maxAgeMs = 4000): Promise<ObservedLocal[]> {
    const now = (this.o.now ?? Date.now)();
    if (this.last && now - this.last.at < maxAgeMs) return this.last.list;
    return this.scan();
  }

  private scanning: Promise<ObservedLocal[]> | undefined;
  /** Exact `pid:<pid>:<startSec>` owners seen in the last successful `ps` snapshot (immune to PID reuse). */
  private liveOwnersSet = new Set<string>();
  /** Exact `pid:<pid>:<startSec>` owners hidden because agents-io runs, started, or drives them (RF-18). */
  private hiddenOwnersSet = new Set<string>();
  /** Latest observed scan entries formatted for read-only proof lookup (RF-18). */
  private latestList: LatestObservedEntry[] = [];
  /** Owners of Codex processes that have held at least one non-subagent open rollout FD while live. */
  private readonly codexSawOpenRollout = new Set<string>();
  /** Parsed hook records by file name and mtime (`hookRecords`). */
  private readonly hookCache = new Map<string, { mtimeMs: number; rec: HookRecord | undefined }>();
  private rev = 0;

  /** True when the process (`pid:<pid>:<startSec>`, ±1 s) was present in the last successful `ps` scan. */
  hasLiveOwner(owner: string): boolean {
    if (this.liveOwnersSet.has(owner)) return true;
    for (const live of this.liveOwnersSet) {
      if (ownersMatch(live, owner)) return true;
    }
    return false;
  }

  /** Read-only set of live `pid:<pid>:<startSec>` process owners from the last successful `ps` scan. */
  liveOwners(): ReadonlySet<string> {
    return this.liveOwnersSet;
  }

  /** Read-only set of process owners hidden because agents-io runs, started, or drives them. */
  hiddenHostedOwners(): ReadonlySet<string> {
    return this.hiddenOwnersSet;
  }

  /** Read-only view of the latest observed scan entries (with `owner`, `blocked`, `note`). */
  latestEntries(): readonly LatestObservedEntry[] {
    return this.latestList;
  }

  /** How long the last good `ps` took (ms): its next timeout is sized from it. */
  private psGoodMs: number | undefined;
  /** Stops the `ps` in flight (`cancel`). */
  private abort = new AbortController();
  /** The herdr pane each live owner (`pid:<pid>:<startSec>`) had when herdr last answered for it. */
  private readonly herdrLast = new Map<string, HerdrMatch>();

  /** The timeout the next `ps` gets. */
  psTimeoutMs(): number {
    return psTimeoutMs(this.psGoodMs, this.o.psTimeout);
  }

  /** Stop the `ps` in flight (the executor stops); the next scan runs a new one. */
  cancel(): void {
    this.abort.abort();
    this.abort = new AbortController();
  }

  /** Monotonic scan revision incremented on each completed scan. */
  scanRev(): number {
    return this.rev;
  }

  /** Epoch ms timestamp of the last completed scan (`0` if never scanned). */
  lastScanAt(): number {
    return this.last?.at ?? 0;
  }

  /**
   * List the terminal agents now. Asynchronous throughout (`ps`, herdr and `lsof` never hold the
   * event loop); one scan at a time: a caller during a scan gets that scan's list.
   */
  scan(): Promise<ObservedLocal[]> {
    if (this.scanning) return this.scanning;
    const p = this.scanOnce().finally(() => {
      if (this.scanning === p) this.scanning = undefined;
    });
    this.scanning = p;
    return p;
  }

  private async scanOnce(): Promise<ObservedLocal[]> {
    const now = (this.o.now ?? Date.now)();
    const uid = this.o.uid ?? process.getuid?.();
    if (uid === undefined) throw new Error('this platform has no user id to list processes by');
    const timeoutMs = this.psTimeoutMs();
    const signal = this.abort.signal;
    const t0 = Date.now();
    const text = this.o.ps ? await this.o.ps({ timeoutMs, signal }) : await runPs(uid, { timeoutMs, signal });
    this.psGoodMs = Date.now() - t0;
    const rows = parsePs(text);
    if (!this.o.ps) rememberPsRows(rows);
    this.liveOwnersSet = new Set(rows.map((r) => `pid:${r.pid}:${r.startSec}`));
    for (const owner of [...this.codexSawOpenRollout]) if (!this.hasLiveOwner(owner)) this.codexSawOpenRollout.delete(owner);
    let outside = 0;
    const byPid = new Map(rows.map((r) => [r.pid, r]));
    const lineage = (row: PsRow) => ancestry(row, byPid, this.o.herdrPath);
    // What the harnesses' own session hooks said: per harness process (owner) and per Codex app-server, newest first.
    const hooks = this.hookRecordsOf(byPid, now);
    const procs: BindProc[] = [];
    const branchBFallbacks = new Set<BindProc>();
    const meta = new Map<string, { row: PsRow; where: Where; reg?: ClaudeRegistry; dir?: string; openPath?: string; herdr?: HerdrMatch; herdrSilent?: boolean; herdrStale?: true }>();
    // The terminal agents, and for those in a herdr pane, herdr's word on which pane (§3.2 step 2a).
    const agents = rows.filter((row) => {
      if (row.tty === null) return false;
      const kind = harnessOf(row.command);
      return !!kind && (!nativeKind(kind) || !this.o.kinds || this.o.kinds.includes(kind));
    }).map((row) => ({ row, anc: lineage(row) }));
    const inHerdr = agents.filter((a) => !a.anc.parentSame && !a.anc.agentsIo && a.anc.where.mux === 'herdr').map((a) => a.row.pid);
    const herdrAnswer = inHerdr.length && this.herdr
      ? await this.herdr.scan(inHerdr, (pid) => chainOf(pid, byPid, this.o.herdrPath), (pid) => byPid.get(pid)?.startSec)
      : undefined;
    // A copy: the panes kept from herdr's last word below are this scan's, never written into herdr's answer.
    const herdr = herdrAnswer ? { ...herdrAnswer, byPid: new Map(herdrAnswer.byPid) } : undefined;
    // herdr that did not answer (or not for every pane) is no news about a pane: a process it answered
    // for before keeps that pane, its state and its input, marked `herdrStale` (a slow herdr never
    // flips a pane agent to read-only, nor its binding between pane and none).
    const herdrStale = new Set<number>();
    if (herdr && (!herdr.answered || herdr.incomplete)) {
      for (const pid of inHerdr) {
        if (herdr.byPid.has(pid)) continue;
        const row = byPid.get(pid)!;
        const last = this.herdrLast.get(`pid:${row.pid}:${row.startSec}`);
        if (!last) continue;
        herdr.byPid.set(pid, last);
        herdrStale.add(pid);
      }
    }
    // A complete miss supersedes the last match too. A later timeout must not restore a pane
    // that a successful scan already saw disappear while the process was still around.
    this.herdrLast.clear();
    if (herdr) for (const [pid, m] of herdr.byPid) this.herdrLast.set(`pid:${pid}:${byPid.get(pid)!.startSec}`, m);
    // Batch open-file / cwd lookup once per scan for Codex processes (including same-kind descendants
    // such as npm wrapper `node .../codex.js` -> native `codex` binary; async, non-blocking).
    const codexAgents = agents.filter((a) => !a.anc.agentsIo && harnessOf(a.row.command) === 'codex');
    const codexNonTty = rows
      .filter((row) => row.tty === null && harnessOf(row.command) === 'codex')
      .map((row) => ({ row, anc: lineage(row) }))
      .filter((a) => !a.anc.agentsIo && a.anc.parentHarnessPid !== undefined);
    const codexByPid = new Map([...codexAgents, ...codexNonTty].map((a) => [a.row.pid, a]));
    const ttyCodexOuter = new Set(codexAgents.filter((a) => !a.anc.parentSame).map((a) => a.row.pid));
    const codexOuterOf = (pid: number): number => {
      let cur = pid;
      for (let i = 0; i < 30; i++) {
        const a = codexByPid.get(cur);
        if (!a?.anc.parentHarnessPid) return cur;
        cur = a.anc.parentHarnessPid;
      }
      return cur;
    };
    const codexLookupPids: number[] = [];
    const codexTreePids = new Map<number, number[]>();
    for (const { row, anc } of codexAgents) {
      codexLookupPids.push(row.pid);
      const outer = codexOuterOf(row.pid);
      const tree = codexTreePids.get(outer) ?? [];
      if (!anc.parentSame) tree.unshift(row.pid);
      else tree.push(row.pid);
      codexTreePids.set(outer, tree);
    }
    for (const { row } of codexNonTty) {
      const outer = codexOuterOf(row.pid);
      if (!ttyCodexOuter.has(outer)) continue;
      codexLookupPids.push(row.pid);
      const tree = codexTreePids.get(outer) ?? [];
      tree.push(row.pid);
      codexTreePids.set(outer, tree);
    }
    const codexRawOpen = codexLookupPids.length ? await this.readCodexOpenFilesBatchWithStatus(codexLookupPids) : undefined;
    const codexOpenMap = new Map<number, OpenProcessFiles>();
    if (codexRawOpen) {
      for (const [outer, treePids] of codexTreePids) {
        let foundAny = false;
        let cwd: string | undefined;
        const files: string[] = [];
        const seen = new Set<string>();
        for (const pid of treePids) {
          const info = codexRawOpen.map.get(pid);
          if (!info) continue;
          foundAny = true;
          if (!cwd && info.cwd) cwd = info.cwd;
          for (const f of info.files) {
            if (!seen.has(f)) {
              seen.add(f);
              files.push(f);
            }
          }
        }
        if (foundAny) codexOpenMap.set(outer, { ...(cwd ? { cwd } : {}), files });
      }
    }
    // A Codex TUI of 0.174+ runs as a client of a shared `codex app-server --managed-daemon`, and that
    // server (not a descendant of the TUI) holds the rollout and its lock. For a TUI whose own tree
    // holds no rollout, follow its unix sockets to the app-servers it talks to and take the rollouts
    // they hold: the same rule as a TUI's own open rollout, applied to the process that holds it
    // (resolved after the loop, once every other process's explicit id is known).
    const serverRollouts = new Map<number, ServerRollout[]>();
    const serverEntered = new Map<number, Map<string, number>>();
    const needy = codexRawOpen ? [...codexTreePids].filter(([outer]) => !codexOpenMap.get(outer)?.files.length) : [];
    const serverRows = needy.length ? rows.filter((row) => isCodexAppServer(row.command) && !lineage(row).agentsIo) : [];
    if (serverRows.length) {
      let links = new Map<number, number[]>();
      try {
        links = await (this.o.codexServerLinks ?? readCodexServerLinks)(
          needy.flatMap(([, tree]) => tree),
          serverRows.map((r) => r.pid),
        );
      } catch {}
      const linked = [...new Set([...links.values()].flat())];
      if (linked.length) {
        const opened = await this.readCodexOpenFilesBatchWithStatus(linked);
        const bySrv = new Map<number, ServerRollout[]>();
        for (const sp of linked) {
          const list: ServerRollout[] = [];
          for (const f of opened.map.get(sp)?.files ?? []) {
            const real = realFile(f);
            if (!real || !this.isCodexRolloutPath(real)) continue;
            const m = codexRolloutMeta(real);
            if (!m?.id || m.notOurs || m.subagent || !SESSION_ID.test(m.id) || list.some((x) => x.id === m.id)) continue;
            let st: { birthtimeMs: number; mtimeMs: number };
            try {
              st = statSync(real);
            } catch {
              continue;
            }
            list.push({ id: m.id, path: real, ...(m.cwd ? { cwd: m.cwd } : {}), birthSec: m.metaSec ?? (st.birthtimeMs || st.mtimeMs) / 1000, mtimeSec: st.mtimeMs / 1000 });
          }
          bySrv.set(sp, list);
        }
        for (const [outer, tree] of needy) {
          const got: ServerRollout[] = [];
          for (const pid of tree) for (const sp of links.get(pid) ?? []) for (const r of bySrv.get(sp) ?? []) if (!got.some((x) => x.id === r.id)) got.push(r);
          if (got.length) serverRollouts.set(outer, got);
          // When each conversation of those servers was last entered, by their session hooks (start, /new, resume).
          const entered = new Map<string, number>();
          for (const pid of tree) for (const sp of links.get(pid) ?? []) for (const r of hooks.byServer.get(sp) ?? []) if ((entered.get(r.session) ?? 0) < r.atMs) entered.set(r.session, r.atMs);
          if (entered.size) serverEntered.set(outer, entered);
        }
      }
    }
    // The working directory of a process its hook names a session for, where nothing else says it (no pane, no registry):
    // the cwdRoots boundary holds for it as for every other.
    const hookCwdPids = agents
      .filter(({ row, anc }) => !anc.parentSame && !anc.agentsIo && harnessOf(row.command) !== 'codex' && (nativeKind(harnessOf(row.command)) || hooks.byOwner.has(`pid:${row.pid}:${row.startSec}`)) && !herdr?.byPid.get(row.pid)?.cwd)
      .map(({ row }) => row.pid);
    const hookCwd = hookCwdPids.length ? (await this.readCodexOpenFilesBatchWithStatus(hookCwdPids)).map : new Map<number, OpenProcessFiles>();
    const applyHookCwd = (p: BindProc, pid: number) => {
      const cwd = hookCwd.get(pid)?.cwd;
      if (p.cwd || !cwd) return;
      p.cwd = cwd;
      try {
        p.cwdReal = realpathSync(cwd);
      } catch {}
    };
    /** TUIs whose conversation the app-server they talk to holds: resolved after every other explicit id is known. */
    const serverHeld: ServerHeld[] = [];
    // Pre-scan live agy processes so we can detect when herdr reports a colliding workspace id across
    // multiple agy panes, while still allowing a non-colliding herdr id to supersede argv after /clear.
    const agyHerdrCounts = new Map<string, number>();
    const agyHintOwners = new Map<string, Set<string>>();
    for (const { row, anc } of agents) {
      if (anc.parentSame || harnessOf(row.command) !== 'agy') continue;
      const owner = `pid:${row.pid}:${row.startSec}`;
      const pane = anc.where.mux === 'herdr' ? herdr?.byPid.get(row.pid) : undefined;
      const hId = pane?.session ? this.herdrSessionId(pane.session, 'agy') : undefined;
      if (hId) agyHerdrCounts.set(hId, (agyHerdrCounts.get(hId) ?? 0) + 1);
      const hHint = argvSessionId(row.command, 'agy');
      if (hHint && SESSION_ID.test(hHint)) {
        let s = agyHintOwners.get(hHint);
        if (!s) {
          s = new Set<string>();
          agyHintOwners.set(hHint, s);
        }
        s.add(owner);
      }
    }
    // Live subagent children discovered from process inspection / open FDs during this scan (attributed to parents below).
    const detectedChildren: Array<{ kind: ObservedKind; child: ExecObservedChild }> = [];
    const openCodexSubagentPaths = new Set<string>();
    let paneHomes: ReturnType<NonNullable<DiscoverOptions['claudePaneHomes']>> | undefined;
    for (const { row, anc } of agents) {
      const kind = harnessOf(row.command)!;
      if (anc.parentSame) continue; // the outermost one only (walks full ancestor chain)
      const owner = `pid:${row.pid}:${row.startSec}`;
      const p: BindProc = { owner, kind, startSec: row.startSec };
      if (anc.agentsIo) p.agentsIo = true;
      const hint = argvSessionId(row.command, kind);
      if (hint) p.argvId = hint;
      const pane = anc.where.mux === 'herdr' ? herdr?.byPid.get(row.pid) : undefined;
      // herdr's integration saw the session in that pane: explicit, below a live registry file (§3.3 rules 1, 5).
      const herdrId = pane?.session ? this.herdrSessionId(pane.session, kind) : undefined;
      // Its own session hook's latest word (agy: the latest that is not one of its in-process subagents).
      const ownHooks = hooks.byOwner.get(owner) ?? [];
      const hookId = (k: ObservedKind): string | undefined =>
        ownHooks.find((r) => r.harness === k && (k !== 'agy' || !this.detectAgySubagent({ kind: 'id', value: r.session }, now)))?.session;
      let found = kind === 'claude-code' ? this.registry(row.pid, row.startSec, this.dirs, byPid) : undefined;
      // A hand resume can use the driven pane's own CLAUDE_CONFIG_DIR outside the
      // observer's search path. Argv only selects a lookup, never proves a binding.
      if (kind === 'claude-code' && !found?.live && hint && pane && !anc.agentsIo && this.o.claudePaneHomes &&
          (herdrId ?? hint) === hint && (hookId(kind) ?? hint) === hint) {
        const scope = (paneHomes ??= this.o.claudePaneHomes()).get(hint);
        if (scope?.server === pane.server && !this.dirs.includes(scope.home)) {
          const own = this.registry(row.pid, row.startSec, [scope.home], byPid);
          if (own?.live && (own.reg.sessionId === hint || own.reg.continuedFrom?.includes(hint))) found = own;
        }
      }
      const live = found?.live === true;
      const reg = live ? found!.reg : undefined;
      const prevBound = this.binder.bound.get(owner);
      let openPath: string | undefined;
      if (nativeKind(kind)) {
        if (pane?.cwd) {
          p.cwd = pane.cwd;
          try { p.cwdReal = realpathSync(p.cwd); } catch {}
        }
        applyHookCwd(p, row.pid);
        if (herdrId || hint) {
          p.explicitId = herdrId ?? this.native.resumeId(kind, hint!);
          if (!herdrId) p.argvId = p.explicitId;
          if (!p.cwd) {
            const file = this.native.find(kind, p.explicitId!);
            if (file?.cwd) { p.cwd = file.cwd; p.cwdReal = realOrSelf(file.cwd); }
          }
        }
        p.note = 'Terminal running. Waiting for a matching ' + kind + ' transcript.';
      } else if (kind === 'claude-code') {
        const regSub = reg?.sessionId ? this.detectClaudeSubagent(reg.sessionId, undefined, undefined, found?.dir) : undefined;
        const paneSub = !regSub && pane?.session ? this.detectClaudeSubagent(undefined, pane.session, undefined, found?.dir) : undefined;
        const hintSub = !regSub && !paneSub && hint ? this.detectClaudeSubagent(undefined, undefined, hint, found?.dir) : undefined;
        const subInfo = regSub ?? paneSub ?? hintSub;
        const paneParentRes =
          !regSub && !hintSub && paneSub && hint !== paneSub.id
            ? this.resolveParentFromPaneSubagent('claude-code', paneSub, prevBound)
            : undefined;
        const paneParentId = paneParentRes?.id;
        const regParentId = reg?.sessionId && SESSION_ID.test(reg.sessionId) && (!subInfo || reg.sessionId !== subInfo.id) ? reg.sessionId : undefined;
        // If a live registry file already names a non-subagent session, or pane subagent resolves safely to a parent,
        // never hide the parent process.
        const keepParentClaude = !regSub && subInfo !== undefined && (regParentId !== undefined || paneParentId !== undefined);
        if (subInfo && !keepParentClaude) {
          p.notOurs = 'subagent';
          if (subInfo.parentId) {
            detectedChildren.push({
              kind: 'claude-code',
              child: {
                id: subInfo.id,
                kind: 'subagent',
                parent: subInfo.parentId,
                state: 'running',
                ...(subInfo.role ? { role: subInfo.role } : {}),
                startedAt: subInfo.startedAt ?? row.startSec * 1000,
              },
            });
          }
        } else {
          if (subInfo?.parentId) {
            detectedChildren.push({
              kind: 'claude-code',
              child: {
                id: subInfo.id,
                kind: 'subagent',
                parent: subInfo.parentId,
                state: 'running',
                ...(subInfo.role ? { role: subInfo.role } : {}),
                startedAt: subInfo.startedAt ?? row.startSec * 1000,
              },
            });
          }
          if (reg) {
            if (reg.sessionId && SESSION_ID.test(reg.sessionId)) p.explicitId = reg.sessionId;
            else p.blocked = `its registry file names ${reg.sessionId ? 'a session id this observer does not accept' : 'no session id'}: can't tell which conversation is its`;
            if (reg.cwd) {
              p.cwd = reg.cwd;
              try {
                p.cwdReal = realpathSync(reg.cwd);
              } catch {}
            }
            if ((reg.entrypoint !== undefined && reg.entrypoint !== 'cli') || (reg.kind !== undefined && reg.kind !== 'interactive')) {
              p.notOurs = `started by ${reg.entrypoint !== 'cli' ? `entrypoint ${reg.entrypoint}` : `kind ${reg.kind}`}`;
            }
          } else if (hookId('claude-code')) {
            // Its own session hook named it (another CLAUDE_CONFIG_DIR, outside herdr; and again after /clear or a resume).
            p.explicitId = hookId('claude-code');
            applyHookCwd(p, row.pid);
          } else if (herdrId) {
            p.explicitId = herdrId;
          } else if (keepParentClaude && paneParentId) {
            p.explicitId = paneParentId;
            if (paneParentRes?.fromTranscript) branchBFallbacks.add(p);
          } else {
            if (!found && anc.where.mux === 'herdr' && this.herdr !== undefined && (!herdr?.answered || herdr.incomplete)) p.evidenceUnavailable = true;
            p.note = found
              ? "its registry file is from another process (stale): can't tell which conversation is its"
              : `no registry file in ${this.dirs.map((d) => this.short(d)).join(', ') || 'any Claude config dir'} (started with another CLAUDE_CONFIG_DIR? give aio exec the same one; or Claude Code before 2.1): can't tell which conversation is its`;
          }
          applyPaneCwd(p, pane);
        }
      } else if (kind === 'agy') {
        // agy: bound by explicit argv conversation id (`--conversation` / `--resume` / `-r`) when present,
        // else by herdr `agent_session` id (never guessed, OV-2); subagents are never listed or bound.
        // Because agy runs subagents in-process inside the parent CLI's pane, herdr can momentarily report
        // the subagent's id on the parent's pane while the subagent writes, or report a sibling pane's
        // conversation when multiple agy panes share a workspace directory. When argv explicitly names a
        // non-subagent conversation id, prefer it as per-process ground truth.
        const agyHintSub = hint ? this.detectAgySubagent({ kind: 'id', value: hint }, now) : undefined;
        const agyPaneSub = pane?.session ? this.detectAgySubagent(pane.session, now) : undefined;
        const agySub = agyHintSub ?? agyPaneSub;
        if (agySub?.parentId) {
          detectedChildren.push({
            kind: 'agy',
            child: {
              id: agySub.id,
              kind: 'subagent',
              parent: agySub.parentId,
              state: agySub.state ?? 'running',
              ...(agySub.role ? { role: agySub.role } : {}),
              startedAt: agySub.startedAt ?? row.startSec * 1000,
            },
          });
        }
        const validHint = hint && SESSION_ID.test(hint) && !agyHintSub ? hint : undefined;
        const agyParentRes =
          !validHint && !agyHintSub && agyPaneSub && hint !== agyPaneSub.id
            ? this.resolveParentFromPaneSubagent('agy', agyPaneSub, prevBound)
            : undefined;
        const agyParentId = agyParentRes?.id;
        const agyHook = hookId('agy');
        if (agyHintSub || (!agyHook && agyPaneSub && !validHint && !agyParentId)) {
          p.notOurs = 'subagent';
        } else {
          applyPaneCwd(p, pane);
          applyHookCwd(p, row.pid);
          // Only honor argv `--conversation` when inside a herdr pane with a known cwd (never bypassing cwdRoots
          // for agy outside herdr). If herdr reports a non-colliding conversation that switched away from argv
          // (e.g. after `/clear` or `/new`), let herdrId supersede validHint so conversation switches are detected.
          const canUseHint = validHint !== undefined && pane !== undefined && p.cwd !== undefined;
          const herdrCollides =
            herdrId !== undefined &&
            ((agyHerdrCounts.get(herdrId) ?? 0) > 1 ||
              (agyHintOwners.has(herdrId) && !agyHintOwners.get(herdrId)!.has(owner)));
          const herdrSwitched =
            canUseHint &&
            herdrId !== undefined &&
            herdrId !== validHint &&
            !herdrCollides &&
            (prevBound?.nativeId === herdrId ||
              this.agyTranscriptBornAfter(herdrId, row.startSec - 15));
          if (agyHook && (p.cwd !== undefined || this.roots.every((r) => r === sep))) {
            // Its own hook named the conversation it runs now (before each model call): in a pane or not, after /clear or /new too.
            p.explicitId = agyHook;
          } else if (agyHook) {
            p.blocked = "its working directory could not be read: can't tell whether it is inside cwdRoots";
          } else if (herdrSwitched) {
            p.explicitId = herdrId;
          } else if (canUseHint) {
            p.explicitId = validHint;
          } else if (agyParentId) {
            p.explicitId = agyParentId;
            if (agyParentRes?.fromTranscript) branchBFallbacks.add(p);
          } else if (herdrId) {
            p.explicitId = herdrId;
          } else if (anc.where.mux !== 'herdr') {
            p.blocked = 'agy outside herdr has no session id: run agy inside a herdr pane so agents-io can bind its transcript';
          } else if (!pane) {
            if (herdr?.answered && !herdr.incomplete) {
              p.blocked = 'herdr does not show this agy pane: wait for herdr to detect it or check the pane';
            } else {
              p.evidenceUnavailable = true;
              p.note = 'herdr did not answer: start herdr so agents-io can read this agy session id';
            }
          } else {
            p.blocked = 'herdr did not report a session id for this agy pane: wait for a conversation to start or enable herdr antigravity_cli integration';
          }
        }
      } else {
        // Codex: explicit id from herdr `agent_session`, argv `resume <id>`, or a sole open rollout held
        // by this process (never reading env or credentials, OV-1); cwd from herdr pane, process cwd, or
        // the open rollout's `session_meta`. Subagent/forked rollouts are never bound as standalone agents.
        const codexPaneSub = pane?.session ? this.detectCodexSubagent(pane.session, undefined, now) : undefined;
        const codexHintSub = !codexPaneSub && hint ? this.detectCodexSubagent(undefined, hint, now) : undefined;
        const codexSub = codexPaneSub ?? codexHintSub;
        const codexParentRes =
          !codexHintSub && codexPaneSub && hint !== codexPaneSub.id
            ? this.resolveParentFromPaneSubagent('codex', codexPaneSub, prevBound)
            : undefined;
        const codexParentId = codexParentRes?.id;
        const keepParentCodex = codexParentId !== undefined;
        // Its own SessionStart hook (a TUI that runs its conversation itself: on a shared app-server the server reports).
        const codexHook = hookId('codex');
        if (codexSub && !keepParentCodex && !codexHook) {
          p.notOurs = 'subagent';
          if (codexSub.parentId) {
            detectedChildren.push({
              kind: 'codex',
              child: {
                id: codexSub.id,
                kind: 'subagent',
                parent: codexSub.parentId,
                state: codexSub.state ?? 'running',
                ...(codexSub.role ? { role: codexSub.role } : {}),
                startedAt: codexSub.startedAt ?? row.startSec * 1000,
              },
            });
          }
        } else {
          if (codexSub?.parentId) {
            detectedChildren.push({
              kind: 'codex',
              child: {
                id: codexSub.id,
                kind: 'subagent',
                parent: codexSub.parentId,
                state: codexSub.state ?? 'running',
                ...(codexSub.role ? { role: codexSub.role } : {}),
                startedAt: codexSub.startedAt ?? row.startSec * 1000,
              },
            });
          }
          applyPaneCwd(p, pane);
          const held = new Map<string, { path: string; cwd?: string }>();
          const openSubagents: Array<{ path: string; meta: CodexRolloutMeta }> = [];
          const open = !anc.agentsIo ? codexOpenMap.get(row.pid) : undefined;
          if (open) {
            if (!p.cwd && open.cwd) {
              p.cwd = open.cwd;
              try {
                p.cwdReal = realpathSync(open.cwd);
              } catch {}
            }
            if (open.files.length) {
              for (const f of open.files) {
                const real = realFile(f);
                if (!real || !this.isCodexRolloutPath(real)) continue;
                const m = codexRolloutMeta(real);
                if (!m?.id || m.notOurs || !SESSION_ID.test(m.id)) continue;
                if (m.subagent) {
                  openSubagents.push({ path: real, meta: m });
                  openCodexSubagentPaths.add(real);
                  continue;
                }
                if (!held.has(m.id)) held.set(m.id, { path: real, ...(m.cwd ? { cwd: m.cwd } : {}) });
              }
              for (const sub of openSubagents) {
                if (sub.meta.parentId && sub.meta.id) {
                  let stMtime = now;
                  try {
                    stMtime = statSync(sub.path).mtimeMs;
                  } catch {}
                  detectedChildren.push({
                    kind: 'codex',
                    child: {
                      id: sub.meta.id,
                      kind: 'subagent',
                      parent: sub.meta.parentId,
                      state: codexSubagentState(sub.path, stMtime, now, true),
                      ...(sub.meta.role ? { role: sub.meta.role } : {}),
                      ...(sub.meta.metaSec !== undefined ? { startedAt: Math.floor(sub.meta.metaSec * 1000) } : {}),
                    },
                  });
                }
              }
            }
          }
          if (held.size > 0) this.codexSawOpenRollout.add(owner);
          const openClosedAll = this.codexSawOpenRollout.has(owner) && !codexRawOpen?.unavailable && open !== undefined && held.size === 0;
          const resolvedHerdrId = herdrId ?? codexParentId;
          // Rollouts the app-server this TUI talks to holds, in the TUI's own cwd (a shared server serves several),
          // born since the TUI started or written since: a managed server keeps the conversations of TUIs that
          // have exited loaded, and one neither born nor written since this TUI started is not its (§3.3).
          const viaServer =
            held.size === 0 && !anc.agentsIo
              ? (serverRollouts.get(row.pid) ?? []).filter(
                  (r) =>
                    r.cwd !== undefined &&
                    (r.cwd === p.cwd || (p.cwdReal !== undefined && realOrSelf(r.cwd) === p.cwdReal)) &&
                    (r.birthSec >= row.startSec - WINDOW_SEC || r.mtimeSec > row.startSec),
                )
              : [];
          if (codexHook && (held.size === 0 || held.has(codexHook))) {
            p.explicitId = codexHook;
            const info = held.get(codexHook);
            if (info) {
              openPath = info.path;
              if (!p.cwd && info.cwd) {
                p.cwd = info.cwd;
                try {
                  p.cwdReal = realpathSync(info.cwd);
                } catch {}
              }
            }
          } else if (held.size === 1) {
            const [id, info] = [...held.entries()][0]!;
            p.explicitId = id;
            openPath = info.path;
            if (!p.cwd && info.cwd) {
              p.cwd = info.cwd;
              try {
                p.cwdReal = realpathSync(info.cwd);
              } catch {}
            }
          } else if (held.size > 1) {
            if (resolvedHerdrId && held.has(resolvedHerdrId)) {
              const heldInfo = held.get(resolvedHerdrId)!;
              p.explicitId = resolvedHerdrId;
              openPath = heldInfo.path;
              if (!p.cwd && heldInfo.cwd) {
                p.cwd = heldInfo.cwd;
                try {
                  p.cwdReal = realpathSync(heldInfo.cwd);
                } catch {}
              }
            } else {
              p.blocked = `this codex process has ${held.size} rollouts open at once: can't tell which conversation is active; reopen with \`codex resume <id>\``;
            }
          } else if (!codexPaneSub && herdrId && (!openClosedAll || herdrId !== prevBound?.nativeId)) {
            p.explicitId = herdrId;
          } else if (!codexParentId && openSubagents.length === 0 && viaServer.length > 0) {
            serverHeld.push({
              p,
              cands: viaServer,
              ...(serverEntered.has(row.pid) ? { entered: serverEntered.get(row.pid)! } : {}),
              ...(hint && !openClosedAll ? { hint } : {}),
              unavailable: Boolean(codexRawOpen?.unavailable || (anc.where.mux === 'herdr' && this.herdr !== undefined && (!herdr?.answered || herdr.incomplete))),
            });
          } else if (codexParentId && !codexParentRes?.fromTranscript && !openClosedAll) {
            p.explicitId = codexParentId;
          } else if (openSubagents.length > 0) {
            // Process holds only subagent rollout(s): it is a child harness process, never a standalone agent.
            p.notOurs = 'subagent';
          } else if (codexParentId && !openClosedAll) {
            p.explicitId = codexParentId;
            branchBFallbacks.add(p);
          } else if (hint && !openClosedAll) {
            p.explicitId = hint;
          } else if (codexRawOpen?.unavailable || (anc.where.mux === 'herdr' && this.herdr !== undefined && (!herdr?.answered || herdr.incomplete) && !openClosedAll)) {
            p.evidenceUnavailable = true;
          }
          if (!p.notOurs && !p.explicitId && !p.cwd && !p.blocked) p.note = 'no explicit session id or known working directory for codex: can\'t tell which conversation is its; start in a herdr pane or with `codex resume <id>`';
        }
      }
      procs.push(p);
      const where: Where = pane
        ? {
            mux: 'herdr',
            server: pane.server,
            pane: pane.pane,
            ...(anc.where.terminal ? { terminal: anc.where.terminal } : {}),
            ...(pane.workspaceId ? { workspaceId: pane.workspaceId } : {}),
            ...(pane.workspaceLabel ? { workspaceLabel: pane.workspaceLabel } : {}),
            ...(pane.tabId ? { tabId: pane.tabId } : {}),
            ...(pane.tabLabel ? { tabLabel: pane.tabLabel } : {}),
          }
        : anc.where;
      const herdrSilent = anc.where.mux === 'herdr' && this.herdr !== undefined && !pane;
      meta.set(owner, { row, where, ...(reg ? { reg } : {}), ...(found && live && !found.ambiguous ? { dir: found.dir } : {}), ...(openPath ? { openPath } : {}), ...(pane ? { herdr: pane } : {}), ...(herdrSilent ? { herdrSilent } : {}), ...(pane && herdrStale.has(row.pid) ? { herdrStale: true as const } : {}) });
    }
    // Collect direct (non-fallback) explicit holders across TTY and headless processes first so
    // branch-(b) subagent-parent fallbacks resolve order-independently and never hijack a live
    // parent or pick a random stray pane when multiple fallbacks target an exited parent.
    const directHolders = new Set<string>();
    for (const p of procs) {
      if (!p.notOurs && !branchBFallbacks.has(p) && p.explicitId !== undefined) {
        directHolders.add(`${p.kind}:${p.explicitId}`);
      }
    }
    const headlessHolders: Array<{ key: string; held: HeldBy }> = [];
    // Processes without a terminal (a headless `claude -p --resume X`: a script, the SDK, a driven binding) hold
    // their ids too, by their argv or a live registry file (PL-7): never listed, but a start again counts them.
    for (const row of rows) {
      if (row.tty !== null || harnessOf(row.command) === undefined) continue;
      const anc = lineage(row);
      if (anc.parentSame) continue;
      const kind = harnessOf(row.command)!;
      const found = kind === 'claude-code' ? this.registry(row.pid, row.startSec, this.dirs, byPid) : undefined;
      const ids = new Set([argvSessionId(row.command, kind), found?.live && found.reg.sessionId && SESSION_ID.test(found.reg.sessionId) ? found.reg.sessionId : undefined].filter((i): i is string => i !== undefined));
      const held: HeldBy = { owner: `pid:${row.pid}:${row.startSec}`, pid: row.pid, startSec: row.startSec, agentsIo: anc.agentsIo, where: anc.where };
      for (const id of ids) {
        const k = `${kind}:${id}`;
        directHolders.add(k);
        headlessHolders.push({ key: k, held });
      }
    }
    const fallbackCounts = new Map<string, number>();
    for (const p of branchBFallbacks) {
      if (p.explicitId === undefined) continue;
      const k = `${p.kind}:${p.explicitId}`;
      fallbackCounts.set(k, (fallbackCounts.get(k) ?? 0) + 1);
    }
    for (const p of branchBFallbacks) {
      if (p.explicitId === undefined) continue;
      const k = `${p.kind}:${p.explicitId}`;
      if (directHolders.has(k) || (fallbackCounts.get(k) ?? 0) > 1) {
        delete p.explicitId;
        delete p.cwd;
        delete p.cwdReal;
        p.notOurs = 'subagent';
      }
    }
    // A conversation an app-server holds is a TUI's when no other live process holds it explicitly and
    // no other TUI talking to a server there could have it too (`resolveServerHeld`); else the TUI falls
    // through to its argv id, or to the guess (Binder rule 3).
    const resolved = resolveServerHeld(serverHeld, procs, directHolders);
    for (const h of serverHeld) {
      const c = resolved.get(h);
      if (c) {
        h.p.explicitId = c.id;
        const m = meta.get(h.p.owner);
        if (m) m.openPath = c.path;
      } else if (h.hint) h.p.explicitId = h.hint;
      else if (h.unavailable) h.p.evidenceUnavailable = true;
    }
    for (const p of procs) {
      // An unknown cwd (no live registry file) is listed: it can't bind or be followed, and its note says why.
      if (!p.notOurs && p.cwd && !this.inRoots(p.cwd, p.cwdReal)) {
        // Not listed, but in the round: its explicit id stays reserved and its claims are not retired.
        outside++;
        p.unlisted = 'its working directory is outside cwdRoots';
      }
    }
    const launchedList = [...(this.o.launched?.() ?? [])];
    const excluded = new Set(this.o.excluded?.() ?? []);
    const bindings = this.binder.round(procs, this.files(meta), excluded, launchedList);
    this.saveBinder();
    const holders = new Map<string, HeldBy[]>();
    for (const p of procs) {
      const m = meta.get(p.owner)!;
      const b = bindings.get(p.owner);
      const agentsIo = p.agentsIo === true || (b?.listed === false && b.reason === 'agents-io started it in a pane');
      const held: HeldBy = { owner: p.owner, pid: m.row.pid, startSec: p.startSec, agentsIo, where: m.where, ...(m.herdr ? { herdr: m.herdr } : {}) };
      for (const id of new Set([p.explicitId, p.argvId].filter((i): i is string => i !== undefined))) holders.set(`${p.kind}:${id}`, [...(holders.get(`${p.kind}:${id}`) ?? []), held]);
    }
    for (const h of headlessHolders) {
      holders.set(h.key, [...(holders.get(h.key) ?? []), h.held]);
    }
    this.holders = holders;
    const hiddenHosted = new Set<string>();
    for (const [owner, b] of bindings) {
      if (
        !b.listed &&
        (b.reason === 'agents-io runs it' ||
          b.reason === 'agents-io started it in a pane' ||
          b.reason === 'agents-io drives this session')
      ) {
        hiddenHosted.add(owner);
      }
    }
    for (const l of launchedList) {
      if (l.pid !== undefined && l.startSec !== undefined) {
        hiddenHosted.add(`pid:${l.pid}:${l.startSec}`);
        const row = byPid.get(l.pid);
        if (row && Math.abs(row.startSec - l.startSec) <= 1) {
          hiddenHosted.add(`pid:${row.pid}:${row.startSec}`);
        }
      }
    }
    // A terminal UI agents-io started in a tab is listed as every terminal is (decision 68: one kind of session; the host
    // tells it runs from this list), bound to the conversation it was launched on; it stays hidden from the binder (never a
    // candidate, never adopted: its host session already follows it) and from process proofs (`hiddenHostedOwners`).
    const list: ObservedLocal[] = [];
    for (const p of procs) {
      let b = bindings.get(p.owner);
      const m = meta.get(p.owner)!;
      if (b && !b.listed && b.reason === 'agents-io started it in a pane') {
        // Wait for pane.native before publishing a new launch. A pending id could otherwise
        // be adopted as a second session. A bare pane number never identifies its server.
        const launch = heldLaunch(p, launchedList);
        if (!launch?.id.startsWith(`${p.kind}:`) || (launch.server !== undefined && launch.server !== m.herdr?.server)) continue;
        const nativeId = launch.id.slice(p.kind.length + 1);
        const reported = p.explicitId ?? p.argvId;
        if (!nativeId || (reported !== undefined && reported !== nativeId)) continue;
        b = { owner: p.owner, listed: true, bound: true, kind: p.kind, nativeId, path: '' };
      }
      if (!b || !b.listed) continue;
      const status = m.reg?.status;
      const registryState: ObservedEntry['state'] = status === 'busy' || status === 'shell' ? 'running' : status === 'idle' ? 'idle' : 'unknown';
      // herdr's state first (§3.1); a pane herdr has not detected an agent in has none.
      const native = b.bound && nativeKind(p.kind) ? this.native.find(p.kind, b.nativeId, p) : undefined;
      const paneState = m.herdr?.detected ? herdrState(m.herdr.status) : undefined;
      const state = paneState && paneState !== 'unknown' ? paneState : native?.state ?? registryState;
      for (const child of native?.children ?? []) {
        detectedChildren.push({ kind: p.kind, child: { ...child, parent: native!.nativeId, kind: 'subagent',
          state: child.state === 'exited' ? 'completed' : child.state } });
      }
      const silent = m.herdrSilent ? (herdr?.answered && !herdr.incomplete ? 'herdr does not show its pane' : 'herdr did not answer') : undefined;
      // A Codex pane herdr reports no session id for, while a Codex home lacks herdr's hook: say how to get one (its own id ends the guess).
      const hook = !b.bound && p.kind === 'codex' && m.herdr && !m.herdr.session && !m.herdrStale ? this.codexHookHint(now) : undefined;
      const note = b.bound ? silent : [b.note, silent && !b.note.toLowerCase().includes('herdr') ? silent : undefined, hook].filter(Boolean).join('; ');
      const harnessKind = canonicalHarnessKind(p.kind) ?? p.kind;
      const conversationId = b.bound ? authoritativeConversationId(b.nativeId) : undefined;
      const entry: ObservedEntry = {
        ref: refOf(p.owner),
        harness: p.kind === 'claude-code' ? 'observe-claude' : `observe-${p.kind}`,
        kind: p.kind,
        harnessKind,
        ...(b.nativeId !== undefined ? { nativeId: b.nativeId } : {}),
        ...(conversationId !== undefined ? { conversationId } : {}),
        bound: b.bound,
        live: true,
        startedAt: p.startSec * 1000,
        ...(p.cwd ? { cwd: this.short(p.cwd) } : {}),
        where: m.where,
        state,
        input: this.o.input === 'pane' && m.herdr ? 'pane' : 'none',
        ...(note ? { note } : {}),
        ...(m.herdrStale ? { herdrStale: true as const } : {}),
        ...(native?.version ? { version: native.version } : {}),
        ...(m.reg?.version ? { version: m.reg.version.slice(0, 64) } : {}),
        ...(m.reg?.entrypoint ? { client: m.reg.entrypoint.slice(0, 64) } : {}),
        ...(!b.bound && b.candidates?.length ? { candidates: b.candidates.map((c) => ({ ...c })) } : {}),
      };
      const origin = m.dir && entry.bound && m.reg?.sessionId === entry.nativeId ? claudeOrigin(m.dir, m.row.command) : undefined;
      list.push({ entry, ...(native?.steer ? { nativeSteer: true as const } : {}), pid: m.row.pid, startSec: p.startSec, owner: p.owner, ...(origin ? { claudeOrigin: origin } : {}), ...(p.blocked !== undefined ? { blocked: true } : {}), ...(p.evidenceUnavailable === true ? { evidenceUnavailable: true } : {}), ...(b.bound && b.path ? { path: b.path } : {}), ...(p.cwd ? { cwd: p.cwd } : {}), ...(m.herdr ? { herdr: m.herdr } : {}), ...(m.reg?.continuedFrom?.length ? { continuedFrom: m.reg.continuedFrom } : {}) });
    }
    // A recorded server must match this listener in the same process snapshot (addDesktop).
    // Avoid probing Codex home directories and sockets on every scan of a terminal-only machine.
    if (this.o.codexApp !== 'off' && rows.some((row) => row.command.includes('--listen unix://'))) {
      for (const pane of launchedList) excluded.add(pane.id);
      for (const local of list) if (local.entry.nativeId) excluded.add(`${local.entry.kind}:${local.entry.nativeId}`);
      outside += await this.addDesktop(list, byPid, excluded);
    }
    this.attachChildren(list, detectedChildren, openCodexSubagentPaths, now);
    list.sort((a, b) => a.startSec - b.startSec || a.pid - b.pid);
    this.outside = outside;
    this.hiddenOwnersSet = hiddenHosted;
    this.latestList = list.map((l) => ({
      owner: l.owner,
      ref: l.entry.ref,
      kind: l.entry.kind,
      bound: l.entry.bound,
      ...(l.entry.nativeId !== undefined ? { nativeId: l.entry.nativeId } : {}),
      blocked: l.blocked === true,
      ...(l.entry.note !== undefined ? { note: l.entry.note } : {}),
    }));
    this.rev += 1;
    this.last = { at: now, list };
    return list;
  }

  /**
   * Collect live/recent harness-spawned subagent children for every bound parent in `list`
   * (agy brain transcripts with `sender=<parent>`, Claude `<parent>/subagents/agent-*.jsonl` &
   * legacy sidechain files, Codex open/recent subagent & forked rollouts) and attach OV-8
   * metadata (`runningChildren` + `children`) onto each parent entry.
   */
  private attachChildren(
    list: ObservedLocal[],
    detected: ReadonlyArray<{ kind: ObservedKind; child: ExecObservedChild }>,
    openCodexSubagentPaths: ReadonlySet<string>,
    now: number,
  ): void {
    const byParent = new Map<string, Map<string, ExecObservedChild>>();
    const addChild = (kind: ObservedKind, child: ExecObservedChild) => {
      const key = `${kind}:${child.parent}`;
      let map = byParent.get(key);
      if (!map) {
        map = new Map();
        byParent.set(key, map);
      }
      const prev = map.get(child.id);
      // Prefer 'running' over terminal states when seen from both an open FD / process and disk.
      if (!prev || (prev.state !== 'running' && child.state === 'running')) map.set(child.id, child);
    };
    for (const d of detected) addChild(d.kind, d.child);

    const agyParents = new Map<string, ObservedLocal>();
    const claudeParents = new Map<string, ObservedLocal>();
    const codexParents = new Map<string, ObservedLocal>();
    for (const item of list) {
      if (!item.entry.bound || !item.entry.nativeId) continue;
      if (item.entry.kind === 'agy') agyParents.set(item.entry.nativeId, item);
      else if (item.entry.kind === 'claude-code') claudeParents.set(item.entry.nativeId, item);
      else if (item.entry.kind === 'codex') codexParents.set(item.entry.nativeId, item);
    }

    // 1. agy: scan `<agyHome>/brain/<childId>/.system_generated/logs/transcript.jsonl` modified since earliest parent start.
    if (agyParents.size > 0) {
      const minStartMs = Math.min(...[...agyParents.values()].map((x) => x.startSec * 1000)) - 5000;
      for (const dir of this.getAgyDirs()) {
        const brain = join(dir, 'brain');
        let ids: string[] = [];
        try {
          ids = readdirSync(brain);
        } catch {
          continue;
        }
        for (const childId of ids) {
          if (!SESSION_ID.test(childId) || agyParents.has(childId)) continue;
          const logs = join(brain, childId, '.system_generated', 'logs');
          let logNames: string[] = [];
          try {
            logNames = readdirSync(logs);
          } catch {
            continue;
          }
          const pick = logNames.includes('transcript.jsonl')
            ? join(logs, 'transcript.jsonl')
            : logNames.includes('transcript_full.jsonl')
              ? join(logs, 'transcript_full.jsonl')
              : undefined;
          const f = pick ? realFile(pick) : undefined;
          if (!f) continue;
          let st;
          try {
            st = statSync(f);
          } catch {
            continue;
          }
          if (st.mtimeMs < minStartMs) continue;
          const m = agyTranscriptMeta(f, st.mtimeMs, now);
          if (!m?.subagent || !m.parentId || !agyParents.has(m.parentId)) continue;
          addChild('agy', {
            id: childId,
            kind: 'subagent',
            parent: m.parentId,
            state: m.state ?? 'ended',
            ...(m.role ? { role: m.role } : {}),
            startedAt: m.startedAt ?? Math.floor(st.birthtimeMs || st.mtimeMs),
          });
        }
      }
    }

    // 2. claude-code: `<project>/<parentId>/subagents/agent-*.jsonl` and legacy `<project>/agent-*.jsonl` sidechains.
    for (const [parentId, parent] of claudeParents) {
      if (!parent.path) continue;
      const projectDir = dirname(parent.path);
      const minStartMs = parent.startSec * 1000 - 5000;
      let projNames: string[] = [];
      try {
        projNames = readdirSync(projectDir);
      } catch {
        continue;
      }
      if (projNames.includes(parentId)) {
        const parentDir = join(projectDir, parentId);
        let parentEntries: string[] = [];
        try {
          parentEntries = readdirSync(parentDir);
        } catch {}
        if (parentEntries.includes('subagents')) {
          const subDir = join(parentDir, 'subagents');
          let subNames: string[] = [];
          try {
            subNames = readdirSync(subDir);
          } catch {}
          for (const name of subNames) {
            if (!name.endsWith('.jsonl') || !name.startsWith('agent-')) continue;
            const f = realFile(join(subDir, name));
            if (!f) continue;
            let st;
            try {
              st = statSync(f);
            } catch {
              continue;
            }
            if (st.mtimeMs < minStartMs) continue;
            const childId = name.slice(0, -'.jsonl'.length);
            const h = safeClaudeHeader(f);
            addChild('claude-code', {
              id: childId,
              kind: 'subagent',
              parent: parentId,
              state: claudeSubagentState(f, st.mtimeMs, now),
              ...(h?.role ? { role: h.role } : {}),
              startedAt: h?.startedAt ?? Math.floor(st.birthtimeMs || st.mtimeMs),
            });
          }
        }
      }
      // Legacy top-level `agent-*.jsonl` sidechain transcripts in the same project directory.
      for (const name of projNames) {
        if (!name.endsWith('.jsonl') || !name.startsWith('agent-')) continue;
        const f = realFile(join(projectDir, name));
        if (!f) continue;
        let st;
        try {
          st = statSync(f);
        } catch {
          continue;
        }
        if (st.mtimeMs < minStartMs) continue;
        const h = safeClaudeHeader(f);
        if (!h?.sidechain || h.parentId !== parentId) continue;
        const childId = name.slice(0, -'.jsonl'.length);
        addChild('claude-code', {
          id: childId,
          kind: 'subagent',
          parent: parentId,
          state: claudeSubagentState(f, st.mtimeMs, now),
          ...(h.role ? { role: h.role } : {}),
          startedAt: h.startedAt ?? Math.floor(st.birthtimeMs || st.mtimeMs),
        });
      }
    }

    // 3. codex: recent subagent / forked rollouts whose parentId matches a bound Codex parent.
    if (codexParents.size > 0) {
      const minStartMs = Math.min(...[...codexParents.values()].map((x) => x.startSec * 1000)) - 5000;
      for (const f of this.walkCodexRollouts(true)) {
        if (f.mtimeMs < minStartMs) continue;
        const m = codexRolloutMeta(f.path);
        if (!m?.subagent || !m.id || !m.parentId || !codexParents.has(m.parentId)) continue;
        const openFd = openCodexSubagentPaths.has(f.path);
        addChild('codex', {
          id: m.id,
          kind: 'subagent',
          parent: m.parentId,
          state: codexSubagentState(f.path, f.mtimeMs, now, openFd),
          ...(m.role ? { role: m.role } : {}),
          startedAt: m.metaSec !== undefined ? Math.floor(m.metaSec * 1000) : Math.floor(f.birthMs),
        });
      }
    }

    for (const item of list) {
      if (!item.entry.bound || !item.entry.nativeId) continue;
      const map = byParent.get(`${item.entry.kind}:${item.entry.nativeId}`);
      if (!map || map.size === 0) continue;
      const children = [...map.values()]
        .sort((a, b) => (a.state === 'running' ? 0 : 1) - (b.state === 'running' ? 0 : 1) || (b.startedAt ?? 0) - (a.startedAt ?? 0) || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
        .slice(0, MAX_OBSERVED_CHILDREN);
      item.entry.children = children;
      item.entry.runningChildren = children.filter((c) => c.state === 'running').length;
    }
  }

  /** Resolve current tab id, workspace & tab labels for a pane-hosted herdr tab via the local `HerdrClient` (OV-9). */
  resolveTabPlace(
    serverName: string,
    tabId?: string,
    paneId?: string,
  ): Promise<{ id?: string; workspaceId?: string; workspaceLabel?: string; label?: string } | undefined> {
    return this.herdr ? this.herdr.resolveTabPlace(serverName, tabId, paneId) : Promise.resolve(undefined);
  }

  /** herdr's `agent_session`: an id, or a transcript path under one of the config dirs (its file name is the id). Rejects subagents. */
  private herdrSessionId(s: { kind: 'id' | 'path'; value: string; agent?: string }, kind: ObservedKind = 'claude-code'): string | undefined {
    if (nativeKind(kind)) return s.kind === 'id' && (!s.agent || s.agent === kind || terminalKind(s.agent, []) === kind) && validSession(s.value) ? s.value : undefined;
    if (kind === 'agy' && s.agent && s.agent !== 'agy') return undefined;
    if (kind === 'codex' && s.agent && s.agent !== 'codex') return undefined;
    if (s.kind === 'id') {
      if (!SESSION_ID.test(s.value)) return undefined;
      if (kind === 'agy') {
        const f = this.findAgyTranscriptRaw(s.value);
        if (f && agyTranscriptMeta(f)?.subagent) return undefined;
      } else if (kind === 'codex') {
        const f = this.findCodexRolloutRaw(s.value);
        if (f && codexRolloutMeta(f)?.subagent) return undefined;
      } else {
        if (s.value.startsWith('agent-')) return undefined;
        const f = this.findClaudeTranscriptRaw(s.value);
        if (f && (isClaudeSubagentPath(f, s.value) || safeClaudeHeader(f)?.sidechain)) return undefined;
      }
      return s.value;
    }
    let real: string;
    try {
      real = realpathSync(s.value);
    } catch {
      return undefined;
    }
    if (!real.endsWith('.jsonl')) return undefined;
    if (kind === 'agy') {
      for (const dir of this.getAgyDirs()) {
        const brain = join(dir, 'brain') + sep;
        if (!real.startsWith(brain)) continue;
        const rest = real.slice(brain.length);
        const parts = rest.split(sep);
        const id = parts[0];
        if (id && SESSION_ID.test(id) && parts[1] === '.system_generated' && parts[2] === 'logs') {
          if (agyTranscriptMeta(real)?.subagent) return undefined;
          return id;
        }
      }
      return undefined;
    }
    if (kind === 'codex') {
      if (!codexSessionRoots(this.getCodexDirs()).some((r) => real.startsWith(r))) return undefined;
      const meta = codexRolloutMeta(real);
      return meta?.id && !meta.subagent && SESSION_ID.test(meta.id) ? meta.id : undefined;
    }
    if (!this.dirs.some((d) => real.startsWith(join(d, 'projects') + sep))) return undefined;
    const id = basename(real).slice(0, -'.jsonl'.length);
    if (!SESSION_ID.test(id) || isClaudeSubagentPath(real, id) || safeClaudeHeader(real)?.sidechain) return undefined;
    return id;
  }

  /** Detect whether a Claude process's registry/herdr/argv session refers to a subagent transcript. */
  private detectClaudeSubagent(
    regId: string | undefined,
    session: { kind: 'id' | 'path'; value: string; agent?: string } | undefined,
    argvId?: string,
    regDir?: string,
  ): { id: string; parentId?: string; role?: string; startedAt?: number } | undefined {
    const checkPath = (p: string, fallbackId?: string) => {
      const real = realFile(p);
      if (!real) return undefined;
      const id = fallbackId ?? basename(real, '.jsonl');
      const h = safeClaudeHeader(real);
      if (isClaudeSubagentPath(real, id) || h?.sidechain) {
        const parentFromDir = extractClaudeSubagentParent(real);
        return {
          id,
          ...((h?.parentId ?? parentFromDir) ? { parentId: h?.parentId ?? parentFromDir } : {}),
          ...(h?.role ? { role: h.role } : {}),
          ...(h?.startedAt !== undefined ? { startedAt: h.startedAt } : {}),
        };
      }
      return undefined;
    };
    if (regId) {
      if (regId.startsWith('agent-')) {
        const f = this.findClaudeTranscriptRaw(regId, regDir);
        const h = f ? safeClaudeHeader(f) : undefined;
        return {
          id: regId,
          ...(h?.parentId ? { parentId: h.parentId } : {}),
          ...(h?.role ? { role: h.role } : {}),
          ...(h?.startedAt !== undefined ? { startedAt: h.startedAt } : {}),
        };
      }
      const f = this.findClaudeTranscriptRaw(regId, regDir);
      if (f) {
        const sub = checkPath(f, regId);
        if (sub) return sub;
      }
    }
    if (session) {
      if (session.kind === 'path') {
        const sub = checkPath(session.value);
        if (sub) return sub;
      } else if (session.value.startsWith('agent-')) {
        const f = this.findClaudeTranscriptRaw(session.value, regDir);
        const h = f ? safeClaudeHeader(f) : undefined;
        return {
          id: session.value,
          ...(h?.parentId ? { parentId: h.parentId } : {}),
          ...(h?.role ? { role: h.role } : {}),
          ...(h?.startedAt !== undefined ? { startedAt: h.startedAt } : {}),
        };
      } else {
        const f = this.findClaudeTranscriptRaw(session.value, regDir);
        if (f) {
          const sub = checkPath(f, session.value);
          if (sub) return sub;
        }
      }
    }
    if (argvId) {
      if (argvId.startsWith('agent-')) {
        const f = this.findClaudeTranscriptRaw(argvId, regDir);
        const h = f ? safeClaudeHeader(f) : undefined;
        return {
          id: argvId,
          ...(h?.parentId ? { parentId: h.parentId } : {}),
          ...(h?.role ? { role: h.role } : {}),
          ...(h?.startedAt !== undefined ? { startedAt: h.startedAt } : {}),
        };
      }
      const f = this.findClaudeTranscriptRaw(argvId, regDir);
      if (f) {
        const sub = checkPath(f, argvId);
        if (sub) return sub;
      }
    }
    return undefined;
  }

  /** Detect whether an agy herdr session refers to a subagent transcript. */
  private detectAgySubagent(
    session: { kind: 'id' | 'path'; value: string; agent?: string },
    now: number,
  ): { id: string; parentId?: string; role?: string; startedAt?: number; state?: ExecObservedChild['state'] } | undefined {
    if (session.agent && session.agent !== 'agy') return undefined;
    let id: string | undefined;
    let path: string | undefined;
    if (session.kind === 'id') {
      if (!SESSION_ID.test(session.value)) return undefined;
      id = session.value;
      path = this.findAgyTranscriptRaw(id);
    } else {
      const real = realFile(session.value);
      if (!real) return undefined;
      for (const dir of this.getAgyDirs()) {
        const brain = join(dir, 'brain') + sep;
        if (!real.startsWith(brain)) continue;
        const parts = real.slice(brain.length).split(sep);
        if (parts[0] && SESSION_ID.test(parts[0]) && parts[1] === '.system_generated' && parts[2] === 'logs') {
          id = parts[0];
          path = real;
          break;
        }
      }
    }
    if (!id || !path) return undefined;
    let mtimeMs = now;
    try {
      mtimeMs = statSync(path).mtimeMs;
    } catch {}
    const meta = agyTranscriptMeta(path, mtimeMs, now);
    if (!meta?.subagent) return undefined;
    return { id, ...(meta.parentId ? { parentId: meta.parentId } : {}), ...(meta.role ? { role: meta.role } : {}), ...(meta.startedAt !== undefined ? { startedAt: meta.startedAt } : {}), ...(meta.state ? { state: meta.state } : {}) };
  }

  /** Detect whether a Codex herdr session or argv hint refers to a subagent / forked rollout. */
  private detectCodexSubagent(
    session: { kind: 'id' | 'path'; value: string; agent?: string } | undefined,
    hint: string | undefined,
    now: number,
  ): { id: string; parentId?: string; role?: string; startedAt?: number; state?: ExecObservedChild['state'] } | undefined {
    const check = (path: string | undefined) => {
      if (!path) return undefined;
      const meta = codexRolloutMeta(path);
      if (!meta?.subagent || !meta.id) return undefined;
      let mtimeMs = now;
      try {
        mtimeMs = statSync(path).mtimeMs;
      } catch {}
      return {
        id: meta.id,
        ...(meta.parentId ? { parentId: meta.parentId } : {}),
        ...(meta.role ? { role: meta.role } : {}),
        ...(meta.metaSec !== undefined ? { startedAt: Math.floor(meta.metaSec * 1000) } : {}),
        state: codexSubagentState(path, mtimeMs, now, true),
      };
    };
    if (session && (!session.agent || session.agent === 'codex')) {
      const p = session.kind === 'path' ? realFile(session.value) : SESSION_ID.test(session.value) ? this.findCodexRolloutRaw(session.value) : undefined;
      const hit = check(p);
      if (hit) return hit;
    }
    if (hint) {
      const hit = check(this.findCodexRolloutRaw(hint));
      if (hit) return hit;
    }
    return undefined;
  }

  /** Locate `<claudeDir>/projects/<slug>/<id>.jsonl` without filtering subagents (for subagent detection). */
  private findClaudeTranscriptRaw(id: string, preferDir?: string): string | undefined {
    const dirs = preferDir ? [preferDir, ...this.dirs.filter((d) => d !== preferDir)] : this.dirs;
    for (const dir of dirs) {
      let names: string[] = [];
      try {
        names = readdirSync(join(dir, 'projects'));
      } catch {}
      for (const s of names) {
        const f = realFile(join(dir, 'projects', s, `${id}.jsonl`));
        if (f) return f;
      }
    }
    return undefined;
  }

  /** Locate `<agyHome>/brain/<id>/.system_generated/logs/transcript.jsonl` without filtering subagents. */
  private findAgyTranscriptRaw(id: string): string | undefined {
    return findAgyTranscriptRawInDirs(this.getAgyDirs(), id);
  }

  /** Locate a non-subagent `<agyHome>/brain/<id>/.system_generated/logs/transcript.jsonl` (falling back to `transcript_full.jsonl`). */
  private findAgyTranscript(id: string): string | undefined {
    return findAgyTranscriptInDirs(this.getAgyDirs(), id);
  }

  /** Whether an agy conversation transcript was created at or after `sec` (epoch seconds). */
  private agyTranscriptBornAfter(id: string, sec: number): boolean {
    const f = this.findAgyTranscript(id);
    if (!f) return false;
    try {
      const st = statSync(f);
      const bornSec = (st.birthtimeMs > 0 ? st.birthtimeMs : st.mtimeMs) / 1000;
      return bornSec >= sec;
    } catch {
      return false;
    }
  }

  /** Locate the newest Codex rollout (including subagents, for subagent detection) whose id equals `id`. */
  private findCodexRolloutRaw(id: string): string | undefined {
    let best: { path: string; mtimeMs: number } | undefined;
    for (const f of this.walkCodexRollouts(false)) {
      if (!basename(f.path).includes(id)) continue;
      const meta = codexRolloutMeta(f.path);
      if (meta?.id === id) {
        if (!best || f.mtimeMs > best.mtimeMs) best = { path: f.path, mtimeMs: f.mtimeMs };
      }
    }
    return best?.path;
  }

  /** Whether `real` is a Codex rollout JSONL file under one of the configured Codex homes. */
  private isCodexRolloutPath(real: string): boolean {
    if (!real.endsWith('.jsonl') || !basename(real).startsWith('rollout-')) return false;
    return codexSessionRoots(this.getCodexDirs()).some((r) => real.startsWith(r));
  }

  /**
   * The session hooks' records (`hookRecords`) by who reported them among the live processes: a
   * harness process (`byOwner`, its records newest first) or a Codex app-server (`byServer`); records
   * of processes that are all gone are deleted.
   */
  private hookRecordsOf(byPid: ReadonlyMap<number, PsRow>, now: number): { byOwner: Map<string, HookRecord[]>; byServer: Map<number, HookRecord[]> } {
    const byOwner = new Map<string, HookRecord[]>();
    const byServer = new Map<number, HookRecord[]>();
    const dir = this.o.hookRecords;
    if (!dir) return { byOwner, byServer };
    const recs = readHookRecords(dir, this.hookCache);
    const live = new Set<HookRecord>();
    for (const r of recs) {
      const who = hookReporter(r, byPid, harnessOf, isCodexAppServer);
      if (!who) continue;
      live.add(r);
      const add = <K,>(m: Map<K, HookRecord[]>, k: K) => m.set(k, [...(m.get(k) ?? []), r]);
      if ('server' in who) add(byServer, who.server);
      else add(byOwner, who.owner);
    }
    pruneHookRecords(dir, recs, (r) => live.has(r), now);
    return { byOwner, byServer };
  }

  /**
   * Read open rollout paths (under `<codexHome>/sessions/`) and cwd for all listed Codex pids in one
   * async batch without touching process environments, credentials, or settings (OV-1).
   */
  private async readCodexOpenFilesBatchWithStatus(pids: readonly number[]): Promise<{ map: Map<number, OpenProcessFiles>; unavailable: boolean }> {
    if (this.o.openFiles) {
      const map = new Map<number, OpenProcessFiles>();
      let unavailable = false;
      for (const pid of pids) {
        try {
          const r = this.o.openFiles(pid);
          if (r) map.set(pid, r);
        } catch {
          unavailable = true;
        }
      }
      return { map, unavailable };
    }
    return readProcOpenCodexFilesBatchWithStatus(pids, this.getCodexDirs());
  }

  /** Locate the newest non-subagent Codex rollout whose `session_meta.payload.id` equals `id`. */
  private findCodexRollout(id: string): string | undefined {
    return findCodexRolloutInDirs(this.getCodexDirs(), id);
  }

  /** Walk `<codexHome>/sessions/YYYY/MM/DD/rollout-*.jsonl`; when `recentOnly`, keep only files modified within 14 days. */
  private walkCodexRollouts(recentOnly: boolean): { path: string; mtimeMs: number; birthMs: number }[] {
    return walkCodexRolloutsInDirs(this.getCodexDirs(), recentOnly, this.o.now);
  }

  /** One owner per (home, thread), even when many threads share a single server process. */
  private async addDesktop(list: ObservedLocal[], rows: ReadonlyMap<number, PsRow>, excluded: Set<string>): Promise<number> {
    let outside = 0;
    // The desktop can be started after this executor, creating a previously absent home.
    const homes = this.o.codexHomes ?? defaultCodexHomes(process.env, this.home);
    for (const home of homes) {
      const server = recordedAppServer(home);
      if (!server) continue;
      const row = rows.get(server.pid);
      if (!row || !row.command.includes(`--listen unix://${server.socket}`)) continue;
      const threads = await appThreads(server).catch(() => undefined);
      if (!threads) {
        // A missed RPC must not end live sessions on a busy server. A successful scan can
        // still tell the difference between a loaded thread and one the app has unloaded.
        for (const prev of this.last?.list ?? []) {
          if (prev.codexApp?.server.socket === server.socket && prev.pid === server.pid) this.liveOwnersSet.add(prev.owner);
        }
        continue;
      }
      for (const thread of threads) {
        const key = `codex:${thread.id}`;
        const owner = `desktop:${refOf(server.home)}:${thread.id}`;
        const where: Where = { mux: 'none', terminal: 'Codex App' };
        this.liveOwnersSet.add(owner);
        this.holders.set(key, [...(this.holders.get(key) ?? []), { owner, pid: server.pid, startSec: row.startSec, agentsIo: false, where }]);
        if (excluded.has(key)) continue;
        if (!this.inRoots(thread.cwd, thread.cwd)) {
          outside++;
          continue;
        }
        excluded.add(key);
        list.push({
          owner, pid: server.pid, startSec: row.startSec, path: thread.path, cwd: thread.cwd,
          codexApp: { server, thread },
          entry: {
            ref: refOf(owner), harness: 'observe-codex', kind: 'codex', harnessKind: 'codex',
            nativeId: thread.id, conversationId: thread.id, bound: true, live: true,
            startedAt: thread.startedAt, cwd: this.short(thread.cwd), state: thread.state,
            where, client: 'codex-app',
            ...(thread.version ? { version: thread.version } : {}),
            input: this.o.codexApp === 'read' ? 'none' : 'native',
          },
        });
      }
    }
    return outside;
  }

  private inRoots(cwd: string, real: string | undefined): boolean {
    const under = (p: string) => this.roots.some((r) => p === r || p.startsWith(r.endsWith(sep) ? r : r + sep));
    return under(resolve(cwd)) && (real === undefined || under(real));
  }

  private hookHint: { at: number; text: string | undefined } | undefined;

  /**
   * The Codex homes it reads that lack herdr's Codex hook (`hooks.json` or `config.toml` naming
   * herdr), as one line with the command that installs it there; undefined when none do. A Codex
   * started with such a home never tells herdr its session id, so its pane is only guessed. Read at
   * most every 30 s.
   */
  private codexHookHint(now: number): string | undefined {
    if (this.hookHint && now - this.hookHint.at < 30_000) return this.hookHint.text;
    const hooked = (home: string): boolean =>
      ['hooks.json', 'config.toml'].some((f) => {
        try {
          return readFileSync(join(home, f), 'utf8').includes('herdr');
        } catch {
          return false;
        }
      });
    const missing = this.getCodexDirs().filter((h) => !hooked(h)).map((h) => this.short(h));
    const text = missing.length
      ? `herdr's codex hook is not installed in ${missing.join(', ')}, so herdr cannot report the session id of a codex started with ${missing.length > 1 ? 'one of them' : 'it'}: ${missing.map((h) => `\`CODEX_HOME=${h} herdr integration install codex\``).join(', ')}`
      : undefined;
    this.hookHint = { at: now, text };
    return text;
  }

  private short(p: string): string {
    return p === this.home ? '~' : p.startsWith(this.home + sep) ? `~${p.slice(this.home.length)}` : p;
  }

  /**
   * Resolve a parent conversation id when a multiplexer pane reports a subagent session id:
   * (a) keep a live, existing prior binding on that process when it names a different session, or
   * (b) fall back to `sub.parentId` only when it resolves to an existing non-subagent transcript.
   */
  private resolveParentFromPaneSubagent(
    kind: ObservedKind,
    sub: { id: string; parentId?: string },
    prevBound: { kind: ObservedKind; nativeId: string; path: string } | undefined,
  ): { id: string; fromTranscript: boolean } | undefined {
    if (prevBound?.kind === kind && prevBound.nativeId !== sub.id && existsSync(prevBound.path)) {
      return { id: prevBound.nativeId, fromTranscript: false };
    }
    if (sub.parentId && sub.parentId !== sub.id && this.findTranscript(sub.parentId, kind)) {
      return { id: sub.parentId, fromTranscript: true };
    }
    return undefined;
  }

  /**
   * `<dir>/sessions/<pid>.json` across the config dirs: the one whose `procStart` matches this
   * process's start (live) wins, wherever it is; else the first one found (stale). Read again only
   * when it changed.
   */
  private registry(
    pid: number,
    startSec: number,
    dirs: readonly string[] = this.dirs,
    byPid?: ReadonlyMap<number, PsRow>,
  ): { dir: string; reg: ClaudeRegistry; live: boolean; ambiguous?: boolean } | undefined {
    let stale: { dir: string; reg: ClaudeRegistry; live: boolean } | undefined;
    let matched: typeof stale;
    const consider = (dir: string, reg: ClaudeRegistry) => {
      const live = procStartMatches(reg.rawProcStart ?? reg.procStartSec, pid, startSec, this.o.procStartTicks);
      if (!live) stale ??= { dir, reg, live };
      else if (!matched) matched = { dir, reg, live };
      else if (realOrSelf(matched.dir) !== realOrSelf(dir)) return { ...matched, ambiguous: true };
    };
    for (const dir of dirs) {
      const path = join(dir, 'sessions', `${pid}.json`);
      let st;
      try {
        st = statSync(path);
      } catch {
        continue;
      }
      const cached = this.registryCache.get(path);
      if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
        if (!cached.reg) continue;
        const conflict = consider(dir, cached.reg);
        if (conflict) return conflict;
        continue;
      }
      let reg: ClaudeRegistry | undefined;
      try {
        const raw = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
        const str = (k: string) => (typeof raw[k] === 'string' ? (raw[k] as string) : undefined);
        const procStartSec = procStartOf(raw.procStart);
        reg = {
          ...(str('sessionId') ? { sessionId: str('sessionId') } : {}),
          ...(str('cwd') ? { cwd: str('cwd') } : {}),
          ...(procStartSec !== undefined ? { procStartSec } : {}),
          ...(raw.procStart !== undefined ? { rawProcStart: raw.procStart } : {}),
          ...(str('status') ? { status: str('status') } : {}),
          ...(str('kind') ? { kind: str('kind') } : {}),
          ...(str('entrypoint') ? { entrypoint: str('entrypoint') } : {}),
          ...(str('version') ? { version: str('version') } : {}),
          ...(str('parkedJobId') ? { parkedJobId: str('parkedJobId') } : {}),
        };
      } catch {
        reg = undefined; // half written: next round
      }
      this.registryCache.set(path, { mtimeMs: st.mtimeMs, size: st.size, reg });
      if (!reg) continue;
      const conflict = consider(dir, reg);
      if (conflict) return conflict;
    }
    if (matched?.reg.parkedJobId) {
      const resolved = resolveParkedClaudeRegistry(
        matched.dir,
        matched.reg,
        {
          ...(byPid ? { alive: (bgPid) => byPid.has(bgPid), startSecOfPid: (bgPid) => byPid.get(bgPid)?.startSec } : {}),
          ...(this.o.procStartTicks ? { procStartTicks: this.o.procStartTicks } : {}),
        },
      );
      matched = {
        ...matched,
        reg: {
          ...matched.reg,
          ...(resolved.sessionId ? { sessionId: resolved.sessionId } : {}),
          ...(resolved.status ? { status: resolved.status } : {}),
          ...(resolved.continuedFrom?.length ? { continuedFrom: resolved.continuedFrom } : {}),
        },
      };
    }
    return matched ?? stale;
  }

  private files(meta: Map<string, { dir?: string; openPath?: string }>): BindFiles {
    const dirsFor = (p: BindProc) => {
      const d = meta.get(p.owner)?.dir;
      return d ? [d, ...this.dirs.filter((x) => x !== d)] : this.dirs;
    };
    return {
      find: (p, id) => {
        if (nativeKind(p.kind)) {
          const file = this.native.find(p.kind, id, p);
          if (file && (file.cwd || p.cwd) && (!file.cwd || this.inRoots(file.cwd, realOrSelf(file.cwd)))) return file.path;
          return;
        }
        if (!SESSION_ID.test(id)) return undefined;
        if (p.kind === 'codex') {
          const held = meta.get(p.owner)?.openPath;
          if (held && existsSync(held)) return held;
          return this.findCodexRollout(id);
        }
        if (p.kind === 'agy') return this.findAgyTranscript(id);
        if (id.startsWith('agent-')) return undefined;
        for (const dir of dirsFor(p)) {
          const projects = join(dir, 'projects');
          const slugs = [...new Set([p.cwd, p.cwdReal].filter((c): c is string => !!c).map(claudeSlug))];
          for (const s of slugs) {
            const f = realFile(join(projects, s, `${id}.jsonl`));
            if (f && !isClaudeSubagentPath(f, id) && !safeClaudeHeader(f)?.sidechain) return f;
          }
          let names: string[] = [];
          try {
            names = readdirSync(projects);
          } catch {}
          for (const s of names) {
            const f = realFile(join(projects, s, `${id}.jsonl`));
            if (f && !isClaudeSubagentPath(f, id) && !safeClaudeHeader(f)?.sidechain) return f;
          }
        }
        return undefined;
      },
      exists: (path) => this.native.exists(path) ?? existsSync(path),
      candidates: (p) => {
        const out: BindCandidate[] = [];
        if (nativeKind(p.kind)) return this.native.candidates(p.kind, p).filter(f => !f.cwd || this.inRoots(f.cwd, realOrSelf(f.cwd)));
        if (p.kind === 'agy') return out;
        if (p.kind === 'codex') {
          const cwds = new Set([p.cwd, p.cwdReal].filter((c): c is string => !!c));
          if (!cwds.size) return out;
          for (const f of this.walkCodexRollouts(true)) {
            if (f.mtimeMs / 1000 <= p.startSec || f.birthMs / 1000 < p.startSec - 5) continue;
            const meta = codexRolloutMeta(f.path);
            if (!meta || !meta.id || meta.subagent) continue;
            let metaCwdReal: string | undefined;
            if (meta.cwd) {
              try {
                metaCwdReal = realpathSync(meta.cwd);
              } catch {}
            }
            if (!(meta.cwd && cwds.has(meta.cwd)) && !(metaCwdReal && cwds.has(metaCwdReal))) continue;
            const birthSec = meta.metaSec ?? f.birthMs / 1000;
            out.push({
              path: f.path,
              nativeId: meta.id,
              birthSec,
              mtimeSec: f.mtimeMs / 1000,
              ...(meta.notOurs ? { notOurs: true } : {}),
              ...(meta.empty ? { empty: true } : {}),
            });
          }
          return out;
        }
        for (const dir of dirsFor(p)) {
          for (const s of new Set([p.cwd, p.cwdReal].filter((c): c is string => !!c).map(claudeSlug))) {
            const folder = join(dir, 'projects', s);
            let names: string[] = [];
            try {
              names = readdirSync(folder);
            } catch {}
            for (const n of names) {
              if (!n.endsWith('.jsonl') || n.startsWith('agent-') || !SESSION_ID.test(n.slice(0, -6))) continue;
              const f = join(folder, n);
              try {
                const st = statSync(f);
                if (!st.isFile() || !st.birthtimeMs) continue; // no birth time: never a candidate
                if (st.mtimeMs / 1000 <= p.startSec || st.birthtimeMs / 1000 < p.startSec - 5) continue; // cannot fit: not read
                out.push({ path: realpathSync(f), nativeId: n.slice(0, -6), birthSec: st.birthtimeMs / 1000, mtimeSec: st.mtimeMs / 1000, ...header(f) });
              } catch {}
            }
          }
        }
        return out;
      },
    };
  }
}

/** Fallback `cwd` from a matched multiplexer pane when the process has none yet. */
function applyPaneCwd(p: BindProc, pane: HerdrMatch | undefined): void {
  if (p.cwd !== undefined || pane?.cwd === undefined) return;
  p.cwd = pane.cwd;
  try {
    p.cwdReal = realpathSync(pane.cwd);
  } catch {}
}

/** A pid and its ancestors inside its server. An outer pane may contain the executor itself. */
function chainOf(pid: number, byPid: ReadonlyMap<number, PsRow>, herdrPath?: string): number[] {
  const out: number[] = [];
  let p = byPid.get(pid);
  for (let i = 0; p && i < 31; i++) {
    if (namedHerdrServer(p.command, herdrPath)) break;
    out.push(p.pid);
    if (p.ppid === p.pid) break;
    p = byPid.get(p.ppid);
  }
  return out;
}

/** The realpath of `p` when it is a file (gone between the two calls: none). */
function realOrSelf(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

function realFile(p: string): string | undefined {
  try {
    return statSync(p).isFile() ? realpathSync(p) : undefined;
  } catch {
    return undefined;
  }
}

/** Whether a Claude transcript path or id belongs to a subagent (`<parentId>/subagents/*.jsonl` or `agent-*.jsonl`). */
export function isClaudeSubagentPath(path: string, id?: string): boolean {
  if (id !== undefined && id.startsWith('agent-')) return true;
  if (basename(path).startsWith('agent-')) return true;
  return basename(dirname(path)) === 'subagents';
}

/** Extract parent session id from `<project>/<parentId>/subagents/agent-*.jsonl`. */
function extractClaudeSubagentParent(path: string): string | undefined {
  const parts = path.split(sep);
  const idx = parts.lastIndexOf('subagents');
  if (idx > 0) {
    const candidate = parts[idx - 1];
    if (candidate && SESSION_ID.test(candidate)) return candidate;
  }
  return undefined;
}

/** Read at most `TAIL_BYTES` from the end of a file as UTF-8 text (best-effort, bounded). */
function readTailText(path: string): string {
  try {
    const st = statSync(path);
    const len = Math.min(st.size, TAIL_BYTES);
    if (len <= 0) return '';
    const fd = openSync(path, 'r');
    try {
      const buf = Buffer.allocUnsafe(len);
      const n = readSync(fd, buf, 0, len, Math.max(0, st.size - len));
      return buf.subarray(0, n).toString('utf8');
    } finally {
      closeSync(fd);
    }
  } catch {
    return '';
  }
}

/** Parse the last complete JSON object line from a text slice. */
function lastJsonLine(text: string): Record<string, unknown> | undefined {
  const lines = text.split('\n');
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i]!.trim();
    if (!l) continue;
    try {
      const v = JSON.parse(l) as unknown;
      if (v && typeof v === 'object' && !Array.isArray(v)) return v as Record<string, unknown>;
    } catch {}
  }
  return undefined;
}

const AGY_SENDER = /\[Message\][^\n]*\bsender=([A-Za-z0-9][A-Za-z0-9_-]{0,127})\b/;
const SUBAGENT_ID = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

export interface AgyTranscriptMeta {
  subagent?: boolean;
  parentId?: string;
  role?: string;
  startedAt?: number;
  state?: ExecObservedChild['state'];
}

function jsonStringField(raw: string, key: string): string | undefined {
  const re = new RegExp(`"${key}"\\s*:\\s*"((?:[^"\\\\]|\\\\.)*)"`);
  const m = re.exec(raw);
  if (!m) return undefined;
  try {
    return JSON.parse(`"${m[1]}"`) as string;
  } catch {
    return m[1];
  }
}

const CODEX_SUBAGENT_SOURCE = /"source"\s*:\s*(?:"subagent"|\{\s*"sub[Aa]gent"\s*:)/;
const CODEX_THREAD_SOURCE_SUBAGENT = /"thread_source"\s*:\s*"subagent"/;

/**
 * Inspect an `agy` transcript's line 0 (and tail for state): detects subagents / workflow workers
 * spawned from another session via `SYSTEM_MESSAGE` carrying `[Message] ... sender=<parentId>` or
 * explicit `parentConversationId` / `isSubagent` metadata (OV-8: returns metadata only, never content).
 */
export function agyTranscriptMeta(path: string, mtimeMs?: number, now = Date.now()): AgyTranscriptMeta | undefined {
  let text: string;
  let truncated = false;
  try {
    const fd = openSync(path, 'r');
    try {
      const buf = Buffer.allocUnsafe(HEADER_BYTES);
      const n = readSync(fd, buf, 0, HEADER_BYTES, 0);
      truncated = n === HEADER_BYTES;
      text = buf.subarray(0, n).toString('utf8');
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  }
  const nonEmptyLines = text.split('\n').filter((l) => l.trim().length > 0).slice(0, 16);
  if (nonEmptyLines.length === 0) return undefined;
  let subagent = false;
  let parentId: string | undefined;
  let role: string | undefined;
  let startedAt: number | undefined;
  const pickId = (x: unknown) => (typeof x === 'string' && SUBAGENT_ID.test(x) ? x : undefined);

  let anyParsed = false;
  let lastParsed: Record<string, unknown> | undefined;
  for (let i = 0; i < nonEmptyLines.length; i++) {
    const line = nonEmptyLines[i]!;
    let parsedOk = false;
    let v: Record<string, unknown> | undefined;
    try {
      const parsed = JSON.parse(line) as unknown;
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        v = parsed as Record<string, unknown>;
        parsedOk = true;
        anyParsed = true;
        lastParsed = v;
      }
    } catch {
      // Line 0 may exceed HEADER_BYTES (e.g. a subagent invoked with a large prompt/diff): fall back to prefix scan.
    }

    if (parsedOk && v) {
      const explicitParent = pickId(v.parentConversationId) ?? pickId(v.parent_conversation_id) ?? pickId(v.parentId) ?? pickId(v.parent_id);
      if (explicitParent) {
        subagent = true;
        parentId ??= explicitParent;
      }
      if (v.isSubagent === true || v.is_subagent === true || v.source === 'SUBAGENT' || v.source === 'WORKFLOW') {
        subagent = true;
      }
      if (v.type === 'SYSTEM_MESSAGE' && typeof v.content === 'string') {
        const m = AGY_SENDER.exec(v.content);
        if (m) {
          subagent = true;
          parentId ??= m[1];
        }
      }
      if (role === undefined) {
        for (const k of ['role', 'subagentRole', 'agentRole', 'agent_role'] as const) {
          const r = v[k];
          if (typeof r === 'string' && r.trim()) {
            role = r.trim().slice(0, 128);
            break;
          }
        }
      }
      if (startedAt === undefined) {
        const rawTs = typeof v.created_at === 'string' ? v.created_at : typeof v.timestamp === 'string' ? v.timestamp : undefined;
        if (rawTs !== undefined) {
          const ms = Date.parse(rawTs);
          if (Number.isFinite(ms)) startedAt = ms;
        }
      }
      // Once we see an interactive user turn on an unflagged transcript, stop scanning further lines.
      if (v.type === 'USER_INPUT' && v.source === 'USER_EXPLICIT' && !subagent) break;
    } else if (truncated && i === nonEmptyLines.length - 1) {
      const explicitParent =
        pickId(jsonStringField(line, 'parentConversationId')) ??
        pickId(jsonStringField(line, 'parent_conversation_id')) ??
        pickId(jsonStringField(line, 'parentId')) ??
        pickId(jsonStringField(line, 'parent_id'));
      if (explicitParent) {
        subagent = true;
        parentId ??= explicitParent;
      }
      if (
        /"isSubagent"\s*:\s*true/.test(line) ||
        /"is_subagent"\s*:\s*true/.test(line) ||
        /"source"\s*:\s*"(?:SUBAGENT|WORKFLOW)"/.test(line)
      ) {
        subagent = true;
      }
      // On a truncated header line, `"type":"SYSTEM_MESSAGE"` may appear after a huge `"content"` field;
      // match `[Message] ... sender=<id>` unless the line is already explicitly a user prompt.
      const lineType = jsonStringField(line, 'type');
      const lineSource = jsonStringField(line, 'source');
      if (lineSource !== 'USER_EXPLICIT' && (lineType === undefined || lineType === 'SYSTEM_MESSAGE')) {
        const m = AGY_SENDER.exec(line);
        if (m) {
          subagent = true;
          parentId ??= m[1];
        }
      }
      if (role === undefined) {
        for (const k of ['role', 'subagentRole', 'agentRole', 'agent_role'] as const) {
          const r = jsonStringField(line, k);
          if (r && r.trim()) {
            role = r.trim().slice(0, 128);
            break;
          }
        }
      }
      if (startedAt === undefined) {
        const rawTs = jsonStringField(line, 'created_at') ?? jsonStringField(line, 'timestamp');
        if (rawTs !== undefined) {
          const ms = Date.parse(rawTs);
          if (Number.isFinite(ms)) startedAt = ms;
        }
      }
    }
  }
  if (!anyParsed && !truncated) return undefined;
  let state: ExecObservedChild['state'] | undefined;
  if (subagent) {
    const tail = lastJsonLine(readTailText(path)) ?? lastParsed;
    const status = typeof tail?.status === 'string' ? tail.status : undefined;
    const type = typeof tail?.type === 'string' ? tail.type : undefined;
    const hasTools = Array.isArray(tail?.tool_calls) && tail.tool_calls.length > 0;
    if (status === 'RUNNING') state = 'running';
    else if (type === 'ERROR_MESSAGE') state = status === 'CANCELLED' ? 'ended' : 'failed';
    else if (type === 'PLANNER_RESPONSE' && status === 'DONE' && !hasTools) state = 'completed';
    else {
      const mtime = mtimeMs ?? (() => { try { return statSync(path).mtimeMs; } catch { return 0; } })();
      state = now - mtime <= CHILD_ACTIVE_WINDOW_MS ? 'running' : 'ended';
    }
  }
  return {
    ...(subagent ? { subagent } : {}),
    ...(parentId ? { parentId } : {}),
    ...(role ? { role } : {}),
    ...(startedAt !== undefined ? { startedAt } : {}),
    ...(state ? { state } : {}),
  };
}

/** A candidate's first lines: empty (no user or assistant line), a side chain (with parentId), written by an SDK run. */
function header(path: string): { empty?: boolean; sidechain?: boolean; notOurs?: boolean; parentId?: string; role?: string; startedAt?: number } {
  const fd = openSync(path, 'r');
  let text: string;
  try {
    const buf = Buffer.allocUnsafe(HEADER_BYTES);
    const n = readSync(fd, buf, 0, HEADER_BYTES, 0);
    text = buf.subarray(0, n).toString('utf8');
  } finally {
    closeSync(fd);
  }
  let empty = true;
  let sidechain = false;
  let notOurs = false;
  let parentId: string | undefined;
  let role: string | undefined;
  let startedAt: number | undefined;
  let checked = 0;
  for (const line of text.split('\n')) {
    if (!line.trim() || line.startsWith('{"type":"api-request')) continue;
    if (checked++ >= HEADER_LINES) break;
    let v: Record<string, unknown>;
    try {
      v = JSON.parse(line);
    } catch {
      continue;
    }
    if (v.type === 'user' || v.type === 'assistant') {
      // A sidechain/subagent transcript starts with `isSidechain: true`; an inline sidechain line later in a parent transcript does not make the parent a subagent.
      if (empty && v.isSidechain === true) {
        sidechain = true;
        if (parentId === undefined) {
          const sid = typeof v.parentSessionId === 'string' && v.parentSessionId ? v.parentSessionId : typeof v.sessionId === 'string' && v.sessionId ? v.sessionId : undefined;
          if (sid && SUBAGENT_ID.test(sid)) parentId = sid;
        }
      }
      empty = false;
    }
    if (role === undefined) {
      for (const k of ['subagent_type', 'agentType', 'agent_role', 'role'] as const) {
        const r = v[k];
        if (typeof r === 'string' && r.trim() && r !== 'user' && r !== 'assistant') {
          role = r.trim().slice(0, 128);
          break;
        }
      }
    }
    if (startedAt === undefined && typeof v.timestamp === 'string') {
      const ms = Date.parse(v.timestamp);
      if (Number.isFinite(ms)) startedAt = ms;
    }
    if (typeof v.entrypoint === 'string' && v.entrypoint !== 'cli') notOurs = true;
  }
  return {
    ...(empty ? { empty } : {}),
    ...(sidechain ? { sidechain } : {}),
    ...(notOurs ? { notOurs } : {}),
    ...(parentId ? { parentId } : {}),
    ...(role ? { role } : {}),
    ...(startedAt !== undefined ? { startedAt } : {}),
  };
}

function safeClaudeHeader(path: string): ReturnType<typeof header> | undefined {
  try {
    return header(path);
  } catch {
    return undefined;
  }
}

/** Determine state of a Claude Code subagent transcript from its tail (OV-8: metadata only). */
function claudeSubagentState(path: string, mtimeMs: number, now: number): ExecObservedChild['state'] {
  const tail = lastJsonLine(readTailText(path));
  if (tail) {
    if (tail.isError === true || tail.subtype === 'error') return 'failed';
    if (tail.type === 'result') return tail.is_error === true ? 'failed' : 'completed';
    if (tail.type === 'assistant') {
      const msg = tail.message as { stop_reason?: unknown; content?: unknown } | undefined;
      const hasToolUse = Array.isArray(msg?.content) && msg!.content.some((b) => (b as { type?: unknown })?.type === 'tool_use');
      if (msg?.stop_reason === 'end_turn' || (!hasToolUse && msg?.stop_reason !== 'tool_use')) return 'completed';
    }
  }
  return now - mtimeMs <= CHILD_ACTIVE_WINDOW_MS ? 'running' : 'ended';
}

/** Locate a non-subagent Claude Code transcript `<dir>/projects/<slug>/<id>.jsonl`. */
export function findClaudeTranscriptInDirs(claudeDirs: readonly string[], id: string, cwd?: string): string | undefined {
  if (!SESSION_ID.test(id) || id.startsWith('agent-')) return undefined;
  const slugs: string[] = [];
  if (cwd) {
    slugs.push(claudeSlug(cwd));
    try {
      const real = realpathSync(cwd);
      const s = claudeSlug(real);
      if (!slugs.includes(s)) slugs.push(s);
    } catch {}
  }
  for (const dir of claudeDirs) {
    for (const s of slugs) {
      const f = realFile(join(dir, 'projects', s, `${id}.jsonl`));
      if (f && !isClaudeSubagentPath(f, id) && !safeClaudeHeader(f)?.sidechain) return f;
    }
    let names: string[] = [];
    try {
      names = readdirSync(join(dir, 'projects'));
    } catch {}
    for (const s of names) {
      const f = realFile(join(dir, 'projects', s, `${id}.jsonl`));
      if (f && !isClaudeSubagentPath(f, id) && !safeClaudeHeader(f)?.sidechain) return f;
    }
  }
  return undefined;
}

function findAgyTranscriptRawInDirs(agyDirs: readonly string[], id: string): string | undefined {
  for (const dir of agyDirs) {
    const logs = join(dir, 'brain', id, '.system_generated', 'logs');
    const primary = realFile(join(logs, 'transcript.jsonl'));
    if (primary) return primary;
    const full = realFile(join(logs, 'transcript_full.jsonl'));
    if (full) return full;
  }
  return undefined;
}

/** Locate a non-subagent `<agyHome>/brain/<id>/.system_generated/logs/transcript.jsonl` (falling back to `transcript_full.jsonl`). */
export function findAgyTranscriptInDirs(agyDirs: readonly string[], id: string): string | undefined {
  if (!SESSION_ID.test(id)) return undefined;
  const f = findAgyTranscriptRawInDirs(agyDirs, id);
  if (!f || agyTranscriptMeta(f)?.subagent) return undefined;
  return f;
}

/** Extract a non-subagent `agy` session id from a transcript path under `agyDirs`. */
export function agySessionIdFromPath(agyDirs: readonly string[], path: string): string | undefined {
  const real = realFile(path);
  if (!real || !real.endsWith('.jsonl')) return undefined;
  for (const dir of agyDirs) {
    const bases = new Set<string>([join(dir, 'brain') + sep]);
    try {
      bases.add(join(realpathSync(dir), 'brain') + sep);
    } catch {}
    for (const brain of bases) {
      if (!real.startsWith(brain)) continue;
      const parts = real.slice(brain.length).split(sep);
      const id = parts[0];
      if (id && SESSION_ID.test(id) && parts[1] === '.system_generated' && parts[2] === 'logs') {
        if (agyTranscriptMeta(real)?.subagent) return undefined;
        return id;
      }
    }
  }
  return undefined;
}

/** Walk `<codexHome>/sessions/YYYY/MM/DD/rollout-*.jsonl` (and `<codexHome>/archived_sessions/` when `includeArchived`); when `recentOnly`, keep only files modified within 14 days. */
function walkCodexRolloutsInDirs(
  codexDirs: readonly string[],
  recentOnly: boolean,
  now?: () => number,
  includeArchived = !recentOnly,
): { path: string; mtimeMs: number; birthMs: number }[] {
  const out: { path: string; mtimeMs: number; birthMs: number }[] = [];
  const cutoffMs = recentOnly ? (now ?? Date.now)() - 14 * 24 * 3600 * 1000 : 0;
  const pushRollout = (p: string) => {
    try {
      const st = statSync(p);
      if (!st.isFile() || (recentOnly && st.mtimeMs < cutoffMs)) return;
      out.push({ path: realpathSync(p), mtimeMs: st.mtimeMs, birthMs: st.birthtimeMs || st.mtimeMs });
    } catch {}
  };
  const scanDatedRoot = (root: string, allowFlat: boolean) => {
    let entries: string[] = [];
    try {
      entries = readdirSync(root);
    } catch {
      return;
    }
    for (const y of entries) {
      if (allowFlat && y.startsWith('rollout-') && y.endsWith('.jsonl')) {
        pushRollout(join(root, y));
        continue;
      }
      if (!/^\d{4}$/.test(y)) continue;
      let months: string[] = [];
      try {
        months = readdirSync(join(root, y));
      } catch {
        continue;
      }
      for (const mo of months) {
        if (!/^\d{2}$/.test(mo)) continue;
        let days: string[] = [];
        try {
          days = readdirSync(join(root, y, mo));
        } catch {
          continue;
        }
        for (const d of days) {
          if (!/^\d{2}$/.test(d)) continue;
          const folder = join(root, y, mo, d);
          let names: string[] = [];
          try {
            names = readdirSync(folder);
          } catch {
            continue;
          }
          for (const n of names) {
            if (!n.startsWith('rollout-') || !n.endsWith('.jsonl')) continue;
            pushRollout(join(folder, n));
          }
        }
      }
    }
  };
  for (const home of codexDirs) {
    scanDatedRoot(join(home, 'sessions'), false);
    if (includeArchived) scanDatedRoot(join(home, 'archived_sessions'), true);
  }
  return out;
}

/** Locate the newest non-subagent Codex rollout whose `session_meta.payload.id` equals `id`. */
export function findCodexRolloutInDirs(codexDirs: readonly string[], id: string): string | undefined {
  if (!SESSION_ID.test(id)) return undefined;
  let best: { path: string; mtimeMs: number } | undefined;
  for (const f of walkCodexRolloutsInDirs(codexDirs, false)) {
    if (!basename(f.path).includes(id)) continue;
    const meta = codexRolloutMeta(f.path);
    if (meta?.id === id && !meta.subagent) {
      if (!best || f.mtimeMs > best.mtimeMs) best = { path: f.path, mtimeMs: f.mtimeMs };
    }
  }
  return best?.path;
}

/** All canonical `<codexHome>/sessions/` and `<codexHome>/archived_sessions/` prefixes (including resolved symlink targets). */
export function codexSessionRoots(codexDirs: readonly string[]): string[] {
  const roots = new Set<string>();
  for (const d of codexDirs) {
    for (const sub of ['sessions', 'archived_sessions'] as const) {
      const s = join(d, sub);
      roots.add(s + sep);
      try {
        roots.add(join(realpathSync(d), sub) + sep);
      } catch {}
      try {
        roots.add(realpathSync(s) + sep);
      } catch {}
    }
  }
  return [...roots];
}

/** Decode `\xNN` UTF-8 byte escapes macOS `lsof -Fn` emits under `LC_ALL=C` for non-ASCII path segments. */
function decodeLsofPath(raw: string): string {
  if (!raw.includes('\\x')) return raw;
  const bytes: number[] = [];
  for (let i = 0; i < raw.length; ) {
    if (raw[i] === '\\' && raw[i + 1] === 'x' && i + 3 < raw.length && /^[0-9a-fA-F]{2}$/.test(raw.slice(i + 2, i + 4))) {
      bytes.push(parseInt(raw.slice(i + 2, i + 4), 16));
      i += 4;
    } else {
      const ch = Buffer.from(raw[i]!, 'utf8');
      for (const b of ch) bytes.push(b);
      i += 1;
    }
  }
  return Buffer.from(bytes).toString('utf8');
}

/**
 * Open rollout paths (under `<codexHome>/sessions/`) and cwd for a batch of Codex processes: Linux
 * reads `/proc/<pid>/cwd` and `/proc/<pid>/fd/*` symlinks; macOS runs one async
 * `lsof -n -P -a -p <pids> -d cwd,0-9999 -Fn` with a scrubbed environment (no DNS/port resolution,
 * non-blocking). Never reads process environment, credentials, or unrelated files (OV-1).
 */
export async function readProcOpenCodexFilesBatch(pids: readonly number[], codexDirs: readonly string[]): Promise<Map<number, OpenProcessFiles>> {
  return (await readProcOpenCodexFilesBatchWithStatus(pids, codexDirs)).map;
}

export async function readProcOpenCodexFilesBatchWithStatus(
  pids: readonly number[],
  codexDirs: readonly string[],
): Promise<{ map: Map<number, OpenProcessFiles>; unavailable: boolean }> {
  const out = new Map<number, OpenProcessFiles>();
  let unavailable = false;
  if (!pids.length) return { map: out, unavailable };
  const roots = codexSessionRoots(codexDirs);
  const isRollout = (p: string): boolean => {
    if (!p.endsWith('.jsonl') || !basename(p).startsWith('rollout-')) return false;
    return roots.some((r) => p.startsWith(r));
  };
  if (process.platform === 'linux') {
    for (const pid of pids) {
      let cwd: string | undefined;
      try {
        cwd = readlinkSync(`/proc/${pid}/cwd`);
      } catch {}
      const files: string[] = [];
      try {
        for (const fd of readdirSync(`/proc/${pid}/fd`)) {
          try {
            const target = readlinkSync(`/proc/${pid}/fd/${fd}`);
            if (isRollout(target)) files.push(target);
          } catch {}
        }
      } catch (e) {
        const code = (e as NodeJS.ErrnoException).code;
        if (code === 'EACCES' || code === 'EPERM') unavailable = true;
      }
      if (cwd || files.length) out.set(pid, { ...(cwd ? { cwd } : {}), files });
    }
    return { map: out, unavailable };
  }
  if (process.platform === 'darwin') {
    const res = await new Promise<{ text: string | undefined; failed: boolean }>((done) => {
      try {
        const child = execFile(
          'lsof',
          ['-n', '-P', '-a', '-p', pids.join(','), '-d', 'cwd,0-9999', '-Fn'],
          { encoding: 'utf8', env: { LC_ALL: 'C', PATH: '/usr/sbin:/usr/bin:/bin' }, timeout: 1500, killSignal: 'SIGKILL', maxBuffer: 4 * 1024 * 1024 },
          (err, stdout) => {
            const failed = Boolean(err && !stdout && (err.killed || Boolean(err.signal) || typeof (err as NodeJS.ErrnoException).code === 'string'));
            done({ text: err && !stdout ? undefined : stdout, failed });
          },
        );
        child.stdin?.end();
      } catch {
        done({ text: undefined, failed: true });
      }
    });
    if (res.failed) unavailable = true;
    const text = res.text;
    if (!text) return { map: out, unavailable };
    let curPid: number | undefined;
    let fd = '';
    for (const line of text.split('\n')) {
      if (!line) continue;
      const tag = line[0];
      const val = line.slice(1);
      if (tag === 'p') {
        const n = Number(val);
        curPid = Number.isInteger(n) ? n : undefined;
        fd = '';
      } else if (tag === 'f') {
        fd = val;
      } else if (tag === 'n' && curPid !== undefined) {
        const path = decodeLsofPath(val);
        const entry = out.get(curPid) ?? { files: [] };
        if (fd === 'cwd' && path.startsWith('/')) {
          entry.cwd = path;
          out.set(curPid, entry);
        } else if (/^\d+$/.test(fd) && isRollout(path)) {
          entry.files.push(path);
          out.set(curPid, entry);
        }
      }
    }
    return { map: out, unavailable };
  }
  return { map: out, unavailable };
}

/** A rollout a `codex app-server` holds open: its id, path, `session_meta` cwd, birth and last write (epoch s). */
export interface ServerRollout {
  id: string;
  path: string;
  cwd?: string;
  birthSec: number;
  mtimeSec: number;
}

/** A Codex TUI whose own processes hold no rollout, and the rollouts the app-servers it talks to hold in its cwd. */
export interface ServerHeld {
  p: BindProc;
  cands: ServerRollout[];
  /** When each conversation of the servers it talks to was last entered (start, `/new`, resume), by their session hooks: epoch ms. */
  entered?: ReadonlyMap<string, number>;
  hint?: string;
  unavailable: boolean;
}

/**
 * Which server-held rollout is each TUI's (§3.3, OV-2: never a guess between two). Not one another
 * live process holds explicitly (`directHolders`, `codex:<id>`). One born within `WINDOW_SEC` after
 * exactly one live Codex there started is that one's: it began it, so no other TUI has it. Then a TUI
 * left with exactly one, which no other TUI could have, has that one. Every other TUI gets none here.
 */
export function resolveServerHeld(entries: readonly ServerHeld[], procs: readonly BindProc[], directHolders: ReadonlySet<string>): Map<ServerHeld, ServerRollout> {
  const out = new Map<ServerHeld, ServerRollout>();
  const sets = new Map(entries.map((h) => [h, h.cands.filter((c) => !directHolders.has(`codex:${c.id}`))]));
  const sameCwd = (a: BindProc, b: BindProc) => a.cwd === b.cwd || (a.cwdReal !== undefined && a.cwdReal === b.cwdReal);
  const born = new Map<string, { c: ServerRollout; p: BindProc }>();
  for (const [h, list] of sets) for (const c of list) if (!born.has(c.id)) born.set(c.id, { c, p: h.p });
  for (const { c, p } of born.values()) {
    const starters = procs.filter((q) => q.kind === 'codex' && !q.notOurs && !q.agentsIo && sameCwd(q, p) && q.startSec >= c.birthSec - WINDOW_SEC && q.startSec <= c.birthSec);
    if (starters.length !== 1) continue;
    for (const [h, list] of sets) if (h.p.owner !== starters[0]!.owner) sets.set(h, list.filter((x) => x.id !== c.id));
  }
  const wanted = new Map<string, number>();
  for (const list of sets.values()) for (const c of list) wanted.set(c.id, (wanted.get(c.id) ?? 0) + 1);
  for (const [h, list] of sets) if (list.length === 1 && wanted.get(list[0]!.id) === 1) out.set(h, list[0]!);
  // Several left, and the server's session hook says which was entered last since the TUI started (its
  // start, a /new, a resume): that one is its conversation now, when no other TUI could have it.
  for (const [h, list] of sets) {
    if (out.has(h) || list.length < 2 || !h.entered) continue;
    let last: ServerRollout | undefined;
    let lastAt = -1;
    for (const c of list) {
      const at = h.entered.get(c.id);
      if (at !== undefined && at >= (h.p.startSec - WINDOW_SEC) * 1000 && at > lastAt) [last, lastAt] = [c, at];
    }
    if (last && wanted.get(last.id) === 1) out.set(h, last);
  }
  return out;
}

/**
 * Which of `serverPids` (`codex app-server` processes) each of `clientPids` is connected to over a
 * unix socket: a Codex TUI of 0.174+ is a client of a shared `codex app-server --managed-daemon`, and
 * that server, not the TUI, holds its rollout. macOS: one `lsof -U -Fdn` over both sets (a client's
 * socket names its peer's address, `->0x…`; the server's socket has that address as its device);
 * Linux: the socket inodes in `/proc/<pid>/fd` joined through `ss -xn`'s local and peer inodes.
 * Socket addresses only: never a payload, the environment or credentials (OV-1).
 */
export async function readCodexServerLinks(clientPids: readonly number[], serverPids: readonly number[]): Promise<Map<number, number[]>> {
  const out = new Map<number, number[]>();
  if (!clientPids.length || !serverPids.length) return out;
  const run = (cmd: string, args: string[]): Promise<string | undefined> =>
    new Promise((done) => {
      try {
        const child = execFile(cmd, args, { encoding: 'utf8', env: { LC_ALL: 'C', PATH: '/usr/sbin:/usr/bin:/bin:/sbin' }, timeout: 1500, killSignal: 'SIGKILL', maxBuffer: 4 * 1024 * 1024 }, (err, stdout) =>
          done(err && !stdout ? undefined : stdout),
        );
        child.stdin?.end();
      } catch {
        done(undefined);
      }
    });
  const servers = new Set(serverPids);
  const link = (client: number, server: number) => {
    const l = out.get(client) ?? [];
    if (!l.includes(server)) l.push(server);
    out.set(client, l);
  };
  if (process.platform === 'darwin') {
    const text = await run('lsof', ['-n', '-P', '-a', '-p', [...clientPids, ...serverPids].join(','), '-U', '-Fdn']);
    if (!text) return out;
    // Per pid: its own socket addresses (`d`) and its peers' (`n->0x…`).
    const own = new Map<number, Set<string>>();
    const peer = new Map<number, Set<string>>();
    const add = (m: Map<number, Set<string>>, pid: number, v: string) => {
      const set = m.get(pid) ?? new Set<string>();
      set.add(v);
      m.set(pid, set);
    };
    let pid: number | undefined;
    for (const line of text.split('\n')) {
      const tag = line[0];
      const val = line.slice(1);
      if (tag === 'p') pid = Number(val);
      else if (pid === undefined || !Number.isInteger(pid)) continue;
      else if (tag === 'd' && /^0x[0-9a-f]+$/i.test(val)) add(own, pid, val.toLowerCase());
      else if (tag === 'n' && /^->0x[0-9a-f]+$/i.test(val)) add(peer, pid, val.slice(2).toLowerCase());
    }
    for (const c of clientPids) {
      for (const sp of servers) {
        const so = own.get(sp);
        const sPeer = peer.get(sp);
        const cPeer = peer.get(c);
        const cOwn = own.get(c);
        if ((cPeer && so && [...cPeer].some((a) => so.has(a))) || (sPeer && cOwn && [...sPeer].some((a) => cOwn.has(a)))) link(c, sp);
      }
    }
    return out;
  }
  if (process.platform === 'linux') {
    const inodes = (p: number): Set<string> => {
      const set = new Set<string>();
      try {
        for (const fd of readdirSync(`/proc/${p}/fd`)) {
          try {
            const m = /^socket:\[(\d+)\]$/.exec(readlinkSync(`/proc/${p}/fd/${fd}`));
            if (m) set.add(m[1]!);
          } catch {}
        }
      } catch {}
      return set;
    };
    const serverOf = new Map<string, number>();
    for (const sp of servers) for (const i of inodes(sp)) serverOf.set(i, sp);
    if (!serverOf.size) return out;
    const text = await run('ss', ['-xn']);
    if (!text) return out;
    const peerOf = new Map<string, string>();
    for (const line of text.split('\n')) {
      const t = line.trim().split(/\s+/);
      if (t.length < 4 || t[0] === 'Netid') continue;
      const localIno = t[t.length - 3]!;
      const peerIno = t[t.length - 1]!;
      if (/^\d+$/.test(localIno) && /^\d+$/.test(peerIno) && peerIno !== '0') peerOf.set(localIno, peerIno);
    }
    for (const c of clientPids) {
      for (const i of inodes(c)) {
        const sp = serverOf.get(peerOf.get(i) ?? '');
        if (sp !== undefined) link(c, sp);
      }
    }
  }
  return out;
}

export interface CodexRolloutMeta {
  id?: string;
  cwd?: string;
  metaSec?: number;
  subagent?: boolean;
  parentId?: string;
  role?: string;
  notOurs?: boolean;
  empty?: boolean;
}

/** First lines of a Codex rollout: `session_meta` id, cwd, session creation time, subagent flags + parentId + role, originator, and whether any event exists. */
export function codexRolloutMeta(path: string): CodexRolloutMeta | undefined {
  let text: string;
  let truncated = false;
  try {
    const fd = openSync(path, 'r');
    try {
      const buf = Buffer.allocUnsafe(HEADER_BYTES);
      const n = readSync(fd, buf, 0, HEADER_BYTES, 0);
      truncated = n === HEADER_BYTES;
      text = buf.subarray(0, n).toString('utf8');
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  }
  const lines = text.split('\n').filter(Boolean);
  if (!lines.length) return undefined;
  let first: Record<string, any> | undefined;
  try {
    const parsed = JSON.parse(lines[0]!) as unknown;
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) first = parsed as Record<string, any>;
  } catch {
    // Line 0 may exceed HEADER_BYTES (e.g. large base_instructions): fall back to prefix scan when truncated.
  }

  let id: string | undefined;
  let cwd: string | undefined;
  let metaSec: number | undefined;
  let subagent = false;
  let parentId: string | undefined;
  let role: string | undefined;
  let notOurs = false;

  if (first) {
    if (first.type !== 'session_meta' || !first.payload || typeof first.payload !== 'object') return undefined;
    const p = first.payload as Record<string, any>;
    id = typeof p.id === 'string' ? p.id : undefined;
    cwd = typeof p.cwd === 'string' ? p.cwd : undefined;
    const parsedMetaMs = typeof p.timestamp === 'string' ? Date.parse(p.timestamp) : NaN;
    metaSec = Number.isFinite(parsedMetaMs) ? parsedMetaMs / 1000 : undefined;
    const hasSourceSubagent =
      p.source === 'subagent' ||
      (typeof p.source === 'object' && p.source !== null && ('subagent' in p.source || 'subAgent' in p.source));
    const subObj = typeof p.source === 'object' && p.source !== null ? (p.source.subagent ?? p.source.subAgent) : undefined;
    const explicitParent =
      subObj?.thread_spawn?.parent_thread_id ??
      subObj?.threadSpawn?.parentThreadId ??
      subObj?.parent_thread_id ??
      p.parent_thread_id ??
      p.parentThreadId;
    const hasExplicitParent = typeof explicitParent === 'string' && explicitParent.length > 0;
    // User-initiated `codex fork` sets `forked_from_id` with `source: "cli"` — never classify a user fork as a subagent.
    subagent = p.thread_source === 'subagent' || hasSourceSubagent || hasExplicitParent;
    const forkedFrom = typeof p.forked_from_id === 'string' && p.forked_from_id.length > 0 ? p.forked_from_id : undefined;
    const rawParent = subagent ? (explicitParent ?? forkedFrom) : undefined;
    parentId = typeof rawParent === 'string' && SUBAGENT_ID.test(rawParent) ? rawParent : undefined;
    const rawRole = p.agent_role ?? subObj?.thread_spawn?.agent_role ?? subObj?.threadSpawn?.agentRole ?? subObj?.agent_role;
    role = typeof rawRole === 'string' && rawRole.trim() ? rawRole.trim().slice(0, 128) : undefined;
    notOurs = p.originator === 'agents_io';
  } else if (truncated) {
    const l0 = lines[0]!;
    if (jsonStringField(l0, 'type') !== 'session_meta') return undefined;
    id = jsonStringField(l0, 'id');
    cwd = jsonStringField(l0, 'cwd');
    const ts = jsonStringField(l0, 'timestamp');
    const parsedMetaMs = ts !== undefined ? Date.parse(ts) : NaN;
    metaSec = Number.isFinite(parsedMetaMs) ? parsedMetaMs / 1000 : undefined;
    const explicitParent = jsonStringField(l0, 'parent_thread_id') ?? jsonStringField(l0, 'parentThreadId');
    subagent =
      CODEX_SUBAGENT_SOURCE.test(l0) ||
      CODEX_THREAD_SOURCE_SUBAGENT.test(l0) ||
      (explicitParent !== undefined && explicitParent.length > 0);
    const forkedFrom = jsonStringField(l0, 'forked_from_id');
    const rawParent = subagent ? (explicitParent ?? (forkedFrom && forkedFrom.length > 0 ? forkedFrom : undefined)) : undefined;
    parentId = rawParent !== undefined && SUBAGENT_ID.test(rawParent) ? rawParent : undefined;
    const rawRole = jsonStringField(l0, 'agent_role') ?? jsonStringField(l0, 'agentRole');
    role = rawRole && rawRole.trim() ? rawRole.trim().slice(0, 128) : undefined;
    notOurs = jsonStringField(l0, 'originator') === 'agents_io';
  } else {
    return undefined;
  }
  // A header-only rollout with no turns/messages yet is empty (not claimed by guessing).
  let empty = true;
  for (const raw of lines.slice(1, HEADER_LINES)) {
    try {
      const v = JSON.parse(raw) as Record<string, any>;
      if (v.type === 'event_msg' && (v.payload?.type === 'task_started' || v.payload?.type === 'item_completed' || v.payload?.type === 'user_message')) {
        empty = false;
        break;
      }
    } catch {}
  }
  return {
    ...(id ? { id } : {}),
    ...(cwd ? { cwd } : {}),
    ...(metaSec !== undefined ? { metaSec } : {}),
    ...(subagent ? { subagent } : {}),
    ...(parentId ? { parentId } : {}),
    ...(role ? { role } : {}),
    ...(notOurs ? { notOurs } : {}),
    ...(empty ? { empty } : {}),
  };
}

/** Determine state of a Codex subagent rollout from its tail and open-FD status (OV-8: metadata only). */
function codexSubagentState(path: string, mtimeMs: number, now: number, openFd: boolean): ExecObservedChild['state'] {
  const tail = lastJsonLine(readTailText(path));
  if (tail && tail.type === 'event_msg' && tail.payload && typeof tail.payload === 'object') {
    const pt = (tail.payload as { type?: unknown }).type;
    if (pt === 'task_complete' || pt === 'turn_complete') return 'completed';
    if (pt === 'turn_aborted' || pt === 'error') return 'failed';
    if (pt === 'task_started' || pt === 'user_message') return openFd || now - mtimeMs <= CHILD_ACTIVE_WINDOW_MS ? 'running' : 'ended';
  }
  return openFd || now - mtimeMs <= CHILD_ACTIVE_WINDOW_MS ? 'running' : 'ended';
}

export type { Binding };
