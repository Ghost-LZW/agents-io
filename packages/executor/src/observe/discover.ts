import { execFile, execFileSync } from 'node:child_process';
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readlinkSync, readSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve, sep } from 'node:path';
import { createHash } from 'node:crypto';
import { base32 } from '../ids.js';
import { Binder, type BindCandidate, type BindFiles, type BindProc, type Binding, type LaunchedPane, type ObservedKind } from './bind.js';
import { HerdrClient, type HerdrExec, type HerdrMatch } from './herdr.js';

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

export function runPs(uid: number): string {
  return execFileSync('ps', psArgs(uid), {
    encoding: 'utf8',
    env: { LC_ALL: 'C', TZ: 'UTC', PATH: process.env.PATH ?? '/usr/bin:/bin' },
    timeout: 5000,
    maxBuffer: 32 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
}

/**
 * One process's start time (epoch seconds, UTC as `ps` gives it under `TZ=UTC`) and command line
 * (session-placement §5.6 step 1c: a pane's process is followed again only when its pid and start
 * match the journal's); undefined when it is not there or `ps` did not answer.
 */
export function procStat(pid: number): { startSec: number; command: string } | undefined {
  let out: string;
  try {
    out = execFileSync('ps', ['-ww', '-o', 'lstart=,command=', '-p', String(pid)], { encoding: 'utf8', env: { LC_ALL: 'C', TZ: 'UTC', PATH: process.env.PATH ?? '/usr/bin:/bin' }, timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return undefined;
  }
  const m = /^\s*(\w{3}\s+\w{3}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\s+\d{4})\s(.*)$/m.exec(out);
  const startSec = m ? parseUtcStart(m[1]!) : undefined;
  return m && startSec !== undefined ? { startSec, command: m[2]!.trim() } : undefined;
}

/** `ps` state of one pid (`Z`: a zombie, ended and not reaped yet); undefined when `ps` does not list it. */
export function procState(pid: number): string | undefined {
  try {
    const out = execFileSync('ps', ['-o', 'stat=', '-p', String(pid)], { encoding: 'utf8', env: { LC_ALL: 'C', PATH: process.env.PATH ?? '/usr/bin:/bin' }, timeout: 3000, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
    return out || undefined;
  } catch {
    return undefined;
  }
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

/** `'claude-code'`, `'codex'`, or `'agy'` when the process is a terminal harness (never `codex app-server` or `agy acp`). */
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
  }
  return undefined;
}

const AGENTS_IO = /(^|\/)(aio|aio-exec)$|(^|\/)packages\/(daemon|executor)\/(dist|src)\/|@agents-io\/(daemon|executor)\//;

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

/** Walk up at most 30 parents: an agents-io ancestor, the first multiplexer, the first terminal. */
export function ancestry(row: PsRow, byPid: ReadonlyMap<number, PsRow>): { agentsIo: boolean; where: Where; parentSame: boolean } {
  const kind = harnessOf(row.command);
  let mux: string | undefined;
  let terminal: string | undefined;
  let agentsIo = false;
  const parent = byPid.get(row.ppid);
  const parentSame = !!parent && kind !== undefined && harnessOf(parent.command) === kind;
  let p = parent;
  for (let i = 0; p && i < 30; i++) {
    if (isAgentsIo(p.command)) agentsIo = true;
    const prog = programOf(p.command);
    if (!mux && MUX[prog]) mux = MUX[prog];
    else if (!terminal && !SHELLS.has(prog) && !MUX[prog] && !ROOTS.has(prog) && harnessOf(p.command) === undefined) terminal = TERMINALS[prog] ?? prog;
    if (p.ppid === p.pid) break;
    p = byPid.get(p.ppid);
  }
  return { agentsIo, where: { mux: mux ?? 'none', ...(terminal ? { terminal } : {}) }, parentSame };
}

const SESSION_FLAGS = new Set(['--resume', '-r', '--session-id']);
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

/** The session id argv names (`--resume X`, `-r X`, `--session-id X`, `=X` forms; or Codex `resume [flags] <id>` subcommand). */
export function argvSessionId(command: string, kind: ObservedKind = 'claude-code'): string | undefined {
  if (kind === 'agy') return undefined;
  const argv = command.split(/\s+/);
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

/** What discovery keeps of a registry file: never its name, socket or job fields. */
export interface ClaudeRegistry {
  sessionId?: string;
  cwd?: string;
  procStartSec?: number;
  status?: string;
  kind?: string;
  entrypoint?: string;
  version?: string;
}

const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9-]{0,127}$/;

/** A registry file's `procStart` in epoch seconds: `ps lstart` text (UTC), or a number in seconds or milliseconds. */
export function procStartOf(v: unknown): number | undefined {
  if (typeof v === 'string') return parseUtcStart(v);
  if (typeof v === 'number' && Number.isFinite(v)) return v > 1e12 ? Math.floor(v / 1000) : v;
  return undefined;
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
  harness: 'observe-claude' | 'observe-codex' | 'observe-agy';
  kind: ObservedKind;
  nativeId?: string;
  bound: boolean;
  live: true;
  /** Process start, epoch ms. */
  startedAt: number;
  /** With the home shortened to `~`. */
  cwd?: string;
  where: Where;
  /** In a herdr pane herdr's `agent_status` (`blocked` → `requires_action`), else the registry's status. */
  state: 'running' | 'idle' | 'requires_action' | 'unknown';
  /** `pane`: in a herdr pane herdr answered for, with `observe.input: "pane"` (typed input, increment 4); else `none`. */
  input: 'none' | 'pane';
  note?: string;
  /** Feature `origin` (SI-3, OV-8): registry metadata only, never titles or content. */
  version?: string;
  client?: string;
}

/** What `--follow` needs beside the entry; never sent anywhere. */
export interface ObservedLocal {
  entry: ObservedEntry;
  pid: number;
  startSec: number;
  owner: string;
  /** The bound transcript (realpath). */
  path?: string;
  cwd?: string;
  /** Its herdr pane, when herdr answered and one matched (its status only when herdr detected the agent there). */
  herdr?: HerdrMatch;
}

/** Open-file metadata for a single Codex process (cwd + open rollout paths under `<codexHome>/sessions/`). */
export interface OpenProcessFiles {
  cwd?: string;
  files: string[];
}

export interface DiscoverOptions {
  claudeConfigDirs?: readonly string[];
  codexHomes?: readonly string[];
  agyHomes?: readonly string[];
  /** The `ps` output (tests); default: run it. */
  ps?: () => string;
  /** Open files and cwd of a Codex pid (tests); default: `/proc/<pid>` on Linux or `lsof` on macOS. */
  openFiles?: (pid: number) => OpenProcessFiles | undefined;
  uid?: number;
  home?: string;
  /** Sessions whose cwd is outside these are not listed (the executor's `cwdRoots`). Default `/`. */
  cwdRoots?: readonly string[];
  /** `claude-code:<nativeId>` of sessions agents-io runs itself (its own driven bindings). */
  excluded?: () => Iterable<string>;
  /** Terminal UIs agents-io started in herdr tabs (its pane bindings): `claude-code:<nativeId>` and the pid it runs as. */
  launched?: () => Iterable<LaunchedPane>;
  now?: () => number;
  /** `observe.herdr`: `auto` (default: ask the machine's herdr when a listed process runs under one) or `off`. */
  herdr?: 'auto' | 'off';
  /** `observe.herdrPath` (default `herdr` on PATH). */
  herdrPath?: string;
  /** Tests: how the herdr binary is run. */
  herdrExec?: HerdrExec;
  /** `observe.input`: `pane` lists a terminal agent in a herdr pane as taking typed input (increment 4). Default `none`. */
  input?: 'pane' | 'none';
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
  /** It runs under an agents-io process (a driven binding of some host session). */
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

  constructor(private readonly o: DiscoverOptions = {}) {
    this.home = o.home ?? homedir();
    this.dirs = [...(o.claudeConfigDirs ?? defaultClaudeConfigDirs(process.env, this.home))];
    if (o.codexHomes) this.resolvedCodexDirs = [...o.codexHomes];
    if (o.agyHomes) this.resolvedAgyDirs = [...o.agyHomes];
    this.roots = (o.cwdRoots ?? ['/']).map((r) => resolve(r));
    this.herdr = o.herdr === 'off' ? undefined : new HerdrClient({ ...(o.herdrPath ? { path: o.herdrPath } : {}), ...(o.herdrExec ? { exec: o.herdrExec } : {}) });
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

  /**
   * The transcript of a conversation by its id alone (a session whose terminal agent exited
   * while the executor was down: its rest is drained, §3.4).
   */
  findTranscript(nativeId: string, kind?: ObservedKind): string | undefined {
    if (!SESSION_ID.test(nativeId)) return undefined;
    if (!kind || kind === 'claude-code') {
      for (const dir of this.dirs) {
        let names: string[] = [];
        try {
          names = readdirSync(join(dir, 'projects'));
        } catch {}
        for (const s of names) {
          const f = realFile(join(dir, 'projects', s, `${nativeId}.jsonl`));
          if (f) return f;
        }
      }
    }
    if (!kind || kind === 'codex') {
      const f = this.findCodexRollout(nativeId);
      if (f) return f;
    }
    if (!kind || kind === 'agy') {
      const f = this.findAgyTranscript(nativeId);
      if (f) return f;
    }
    return undefined;
  }

  /** The last list if it is younger than `maxAgeMs`, else a new scan. */
  async snapshot(maxAgeMs = 4000): Promise<ObservedLocal[]> {
    const now = (this.o.now ?? Date.now)();
    if (this.last && now - this.last.at < maxAgeMs) return this.last.list;
    return this.scan();
  }

  private scanning: Promise<ObservedLocal[]> | undefined;

  /**
   * List the terminal agents now. Asynchronous only for herdr (its calls never hold the event loop);
   * one scan at a time: a caller during a scan gets that scan's list.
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
    const rows = parsePs(this.o.ps ? this.o.ps() : runPs(uid));
    let outside = 0;
    const byPid = new Map(rows.map((r) => [r.pid, r]));
    const procs: BindProc[] = [];
    const meta = new Map<string, { row: PsRow; where: Where; reg?: ClaudeRegistry; dir?: string; openPath?: string; herdr?: HerdrMatch; herdrSilent?: boolean }>();
    // The terminal agents, and for those in a herdr pane, herdr's word on which pane (§3.2 step 2a).
    const agents = rows.filter((row) => row.tty !== null && harnessOf(row.command) !== undefined).map((row) => ({ row, anc: ancestry(row, byPid) }));
    const inHerdr = agents.filter((a) => !a.anc.parentSame && !a.anc.agentsIo && a.anc.where.mux === 'herdr').map((a) => a.row.pid);
    const herdr = inHerdr.length && this.herdr ? await this.herdr.scan(inHerdr, (pid) => chainOf(pid, byPid)) : undefined;
    // Batch open-file / cwd lookup once per scan for Codex processes that still need an explicit id or cwd (async, non-blocking).
    const codexLookupPids: number[] = [];
    for (const { row, anc } of agents) {
      if (anc.parentSame || anc.agentsIo || harnessOf(row.command) !== 'codex') continue;
      const pane = anc.where.mux === 'herdr' ? herdr?.byPid.get(row.pid) : undefined;
      const herdrId = pane?.session ? this.herdrSessionId(pane.session, 'codex') : undefined;
      const hint = argvSessionId(row.command, 'codex');
      if ((!herdrId && !hint) || !pane?.cwd) codexLookupPids.push(row.pid);
    }
    const codexOpenMap = codexLookupPids.length ? await this.readCodexOpenFilesBatch(codexLookupPids) : undefined;
    for (const { row, anc } of agents) {
      const kind = harnessOf(row.command)!;
      if (anc.parentSame) continue; // the outermost one only
      const owner = `pid:${row.pid}:${row.startSec}`;
      const found = kind === 'claude-code' ? this.registry(row.pid, row.startSec) : undefined;
      const live = found?.live === true;
      const reg = live ? found!.reg : undefined;
      const p: BindProc = { owner, kind, startSec: row.startSec };
      if (anc.agentsIo) p.agentsIo = true;
      const hint = argvSessionId(row.command, kind);
      if (hint) p.argvId = hint;
      const pane = anc.where.mux === 'herdr' ? herdr?.byPid.get(row.pid) : undefined;
      // herdr's integration saw the session in that pane: explicit, below a live registry file (§3.3 rules 1, 5).
      const herdrId = pane?.session ? this.herdrSessionId(pane.session, kind) : undefined;
      let openPath: string | undefined;
      if (kind === 'claude-code') {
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
        } else if (herdrId) {
          p.explicitId = herdrId;
        } else {
          p.note = found
            ? "its registry file is from another process (stale): can't tell which conversation is its"
            : `no registry file in ${this.dirs.map((d) => this.short(d)).join(', ') || 'any Claude config dir'} (started with another CLAUDE_CONFIG_DIR? give aio exec the same one; or Claude Code before 2.1): can't tell which conversation is its`;
        }
      } else if (kind === 'agy') {
        // agy: bound strictly by herdr `agent_session` id (never guessed, OV-2); outside herdr or without an id stays unbound.
        if (pane?.cwd) {
          p.cwd = pane.cwd;
          try {
            p.cwdReal = realpathSync(pane.cwd);
          } catch {}
        }
        if (herdrId) {
          p.explicitId = herdrId;
        } else if (anc.where.mux !== 'herdr') {
          p.blocked = 'agy outside herdr has no session id: run agy inside a herdr pane so agents-io can bind its transcript';
        } else if (!pane) {
          p.blocked = herdr?.answered
            ? 'herdr does not show this agy pane: wait for herdr to detect it or check the pane'
            : 'herdr did not answer: start herdr so agents-io can read this agy session id';
        } else {
          p.blocked = 'herdr did not report a session id for this agy pane: wait for a conversation to start or enable herdr antigravity_cli integration';
        }
      } else {
        // Codex: explicit id from herdr `agent_session`, argv `resume <id>`, or a sole open rollout held
        // by this process (never reading env or credentials, OV-1); cwd from herdr pane, process cwd, or
        // the open rollout's `session_meta`.
        if (herdrId) p.explicitId = herdrId;
        else if (hint) p.explicitId = hint;
        if (pane?.cwd) {
          p.cwd = pane.cwd;
          try {
            p.cwdReal = realpathSync(pane.cwd);
          } catch {}
        }
        if (!anc.agentsIo && (!p.explicitId || !p.cwd)) {
          const open = codexOpenMap?.get(row.pid);
          if (open) {
            if (!p.cwd && open.cwd) {
              p.cwd = open.cwd;
              try {
                p.cwdReal = realpathSync(open.cwd);
              } catch {}
            }
            if (!p.explicitId && open.files.length) {
              const held = new Map<string, { path: string; cwd?: string }>();
              for (const f of open.files) {
                const real = realFile(f);
                if (!real || !this.isCodexRolloutPath(real)) continue;
                const m = codexRolloutMeta(real);
                if (!m?.id || m.subagent || m.notOurs || !SESSION_ID.test(m.id)) continue;
                if (!held.has(m.id)) held.set(m.id, { path: real, ...(m.cwd ? { cwd: m.cwd } : {}) });
              }
              if (held.size === 1) {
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
                p.blocked = `this codex process has ${held.size} rollouts open at once: can't tell which conversation is active; reopen with \`codex resume <id>\``;
              }
            }
          }
        }
        if (!p.explicitId && !p.cwd && !p.blocked) p.note = 'no explicit session id or known working directory for codex: can\'t tell which conversation is its; start in a herdr pane or with `codex resume <id>`';
      }
      // An unknown cwd (no live registry file) is listed: it can't bind or be followed, and its note says why.
      if (p.cwd && !this.inRoots(p.cwd, p.cwdReal)) {
        // Not listed, but in the round: its explicit id stays reserved and its claims are not retired.
        outside++;
        p.unlisted = 'its working directory is outside cwdRoots';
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
      meta.set(owner, { row, where, ...(reg ? { reg } : {}), ...(found && live ? { dir: found.dir } : {}), ...(openPath ? { openPath } : {}), ...(pane ? { herdr: pane } : {}), ...(herdrSilent ? { herdrSilent } : {}) });
    }
    const holders = new Map<string, HeldBy[]>();
    for (const p of procs) {
      const m = meta.get(p.owner)!;
      const held: HeldBy = { owner: p.owner, pid: m.row.pid, startSec: p.startSec, agentsIo: p.agentsIo === true, where: m.where, ...(m.herdr ? { herdr: m.herdr } : {}) };
      for (const id of new Set([p.explicitId, p.argvId].filter((i): i is string => i !== undefined))) holders.set(`${p.kind}:${id}`, [...(holders.get(`${p.kind}:${id}`) ?? []), held]);
    }
    // Processes without a terminal (a headless `claude -p --resume X`: a script, the SDK, a driven binding) hold
    // their ids too, by their argv or a live registry file (PL-7): never listed, but a start again counts them.
    for (const row of rows) {
      if (row.tty !== null || harnessOf(row.command) === undefined) continue;
      const anc = ancestry(row, byPid);
      if (anc.parentSame) continue;
      const kind = harnessOf(row.command)!;
      const found = kind === 'claude-code' ? this.registry(row.pid, row.startSec) : undefined;
      const ids = new Set([argvSessionId(row.command, kind), found?.live && found.reg.sessionId && SESSION_ID.test(found.reg.sessionId) ? found.reg.sessionId : undefined].filter((i): i is string => i !== undefined));
      const held: HeldBy = { owner: `pid:${row.pid}:${row.startSec}`, pid: row.pid, startSec: row.startSec, agentsIo: anc.agentsIo, where: anc.where };
      for (const id of ids) holders.set(`${kind}:${id}`, [...(holders.get(`${kind}:${id}`) ?? []), held]);
    }
    this.holders = holders;
    const bindings = this.binder.round(procs, this.files(meta), this.o.excluded?.() ?? [], this.o.launched?.() ?? []);
    const list: ObservedLocal[] = [];
    for (const p of procs) {
      const b = bindings.get(p.owner);
      if (!b || !b.listed) continue;
      const m = meta.get(p.owner)!;
      const status = m.reg?.status;
      const registryState: ObservedEntry['state'] = status === 'busy' || status === 'shell' ? 'running' : status === 'idle' ? 'idle' : 'unknown';
      // herdr's state first (§3.1); a pane herdr has not detected an agent in has none.
      const state = (m.herdr?.detected ? herdrState(m.herdr.status) : undefined) ?? registryState;
      const silent = m.herdrSilent ? (herdr?.answered ? 'herdr does not show its pane' : 'herdr did not answer') : undefined;
      const note = b.bound ? silent : [b.note, silent && !b.note.toLowerCase().includes('herdr') ? silent : undefined].filter(Boolean).join('; ');
      const entry: ObservedEntry = {
        ref: refOf(p.owner),
        harness: p.kind === 'codex' ? 'observe-codex' : p.kind === 'agy' ? 'observe-agy' : 'observe-claude',
        kind: p.kind,
        ...(b.nativeId !== undefined ? { nativeId: b.nativeId } : {}),
        bound: b.bound,
        live: true,
        startedAt: p.startSec * 1000,
        ...(p.cwd ? { cwd: this.short(p.cwd) } : {}),
        where: m.where,
        state,
        input: this.o.input === 'pane' && m.herdr ? 'pane' : 'none',
        ...(note ? { note } : {}),
        ...(m.reg?.version ? { version: m.reg.version.slice(0, 64) } : {}),
        ...(m.reg?.entrypoint ? { client: m.reg.entrypoint.slice(0, 64) } : {}),
      };
      list.push({ entry, pid: m.row.pid, startSec: p.startSec, owner: p.owner, ...(b.bound ? { path: b.path } : {}), ...(p.cwd ? { cwd: p.cwd } : {}), ...(m.herdr ? { herdr: m.herdr } : {}) });
    }
    list.sort((a, b) => a.startSec - b.startSec || a.pid - b.pid);
    this.outside = outside;
    this.last = { at: now, list };
    return list;
  }

  /** Resolve current tab id, workspace & tab labels for a pane-hosted herdr tab via the local `HerdrClient` (OV-9). */
  resolveTabPlace(
    serverName: string,
    tabId?: string,
    paneId?: string,
  ): Promise<{ id?: string; workspaceId?: string; workspaceLabel?: string; label?: string } | undefined> {
    return this.herdr ? this.herdr.resolveTabPlace(serverName, tabId, paneId) : Promise.resolve(undefined);
  }

  /** herdr's `agent_session`: an id, or a transcript path under one of the config dirs (its file name is the id). */
  private herdrSessionId(s: { kind: 'id' | 'path'; value: string; agent?: string }, kind: ObservedKind = 'claude-code'): string | undefined {
    if (kind === 'agy' && s.agent && s.agent !== 'agy') return undefined;
    if (kind === 'codex' && s.agent && s.agent !== 'codex') return undefined;
    if (s.kind === 'id') return SESSION_ID.test(s.value) ? s.value : undefined;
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
        if (id && SESSION_ID.test(id) && parts[1] === '.system_generated' && parts[2] === 'logs') return id;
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
    return SESSION_ID.test(id) ? id : undefined;
  }

  /** Locate `<agyHome>/brain/<id>/.system_generated/logs/transcript.jsonl` (falling back to `transcript_full.jsonl`). */
  private findAgyTranscript(id: string): string | undefined {
    for (const dir of this.getAgyDirs()) {
      const logs = join(dir, 'brain', id, '.system_generated', 'logs');
      const primary = realFile(join(logs, 'transcript.jsonl'));
      if (primary) return primary;
      const full = realFile(join(logs, 'transcript_full.jsonl'));
      if (full) return full;
    }
    return undefined;
  }

  /** Whether `real` is a Codex rollout JSONL file under one of the configured Codex homes. */
  private isCodexRolloutPath(real: string): boolean {
    if (!real.endsWith('.jsonl') || !basename(real).startsWith('rollout-')) return false;
    return codexSessionRoots(this.getCodexDirs()).some((r) => real.startsWith(r));
  }

  /**
   * Read open rollout paths (under `<codexHome>/sessions/`) and cwd for all listed Codex pids in one
   * async batch without touching process environments, credentials, or settings (OV-1).
   */
  private async readCodexOpenFilesBatch(pids: readonly number[]): Promise<Map<number, OpenProcessFiles>> {
    if (this.o.openFiles) {
      const out = new Map<number, OpenProcessFiles>();
      for (const pid of pids) {
        const r = this.o.openFiles(pid);
        if (r) out.set(pid, r);
      }
      return out;
    }
    return readProcOpenCodexFilesBatch(pids, this.getCodexDirs());
  }

  /** Locate the newest non-subagent Codex rollout whose `session_meta.payload.id` equals `id`. */
  private findCodexRollout(id: string): string | undefined {
    let best: { path: string; mtimeMs: number } | undefined;
    for (const f of this.walkCodexRollouts(false)) {
      // Fast filter: filename usually contains the thread id; fall back to session_meta check on match.
      if (!basename(f.path).includes(id)) continue;
      const meta = codexRolloutMeta(f.path);
      if (meta?.id === id && !meta.subagent) {
        if (!best || f.mtimeMs > best.mtimeMs) best = { path: f.path, mtimeMs: f.mtimeMs };
      }
    }
    return best?.path;
  }

  /** Walk `<codexHome>/sessions/YYYY/MM/DD/rollout-*.jsonl`; when `recentOnly`, keep only files modified within 14 days. */
  private walkCodexRollouts(recentOnly: boolean): { path: string; mtimeMs: number; birthMs: number }[] {
    const out: { path: string; mtimeMs: number; birthMs: number }[] = [];
    const cutoffMs = recentOnly ? (this.o.now ?? Date.now)() - 14 * 24 * 3600 * 1000 : 0;
    for (const home of this.getCodexDirs()) {
      const root = join(home, 'sessions');
      let years: string[] = [];
      try {
        years = readdirSync(root);
      } catch {
        continue;
      }
      for (const y of years) {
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
              const p = join(folder, n);
              try {
                const st = statSync(p);
                if (!st.isFile() || (recentOnly && st.mtimeMs < cutoffMs)) continue;
                out.push({ path: realpathSync(p), mtimeMs: st.mtimeMs, birthMs: st.birthtimeMs || st.mtimeMs });
              } catch {}
            }
          }
        }
      }
    }
    return out;
  }

  private inRoots(cwd: string, real: string | undefined): boolean {
    const under = (p: string) => this.roots.some((r) => p === r || p.startsWith(r.endsWith(sep) ? r : r + sep));
    return under(resolve(cwd)) && (real === undefined || under(real));
  }

  private short(p: string): string {
    return p === this.home ? '~' : p.startsWith(this.home + sep) ? `~${p.slice(this.home.length)}` : p;
  }

  /**
   * `<dir>/sessions/<pid>.json` across the config dirs: the one whose `procStart` matches this
   * process's start (live) wins, wherever it is; else the first one found (stale). Read again only
   * when it changed.
   */
  private registry(pid: number, startSec: number): { dir: string; reg: ClaudeRegistry; live: boolean } | undefined {
    let stale: { dir: string; reg: ClaudeRegistry; live: boolean } | undefined;
    const pickOf = (dir: string, reg: ClaudeRegistry) => {
      const live = reg.procStartSec !== undefined && Math.abs(reg.procStartSec - startSec) <= 1;
      return { dir, reg, live };
    };
    for (const dir of this.dirs) {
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
        const r = pickOf(dir, cached.reg);
        if (r.live) return r;
        stale ??= r;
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
          ...(str('status') ? { status: str('status') } : {}),
          ...(str('kind') ? { kind: str('kind') } : {}),
          ...(str('entrypoint') ? { entrypoint: str('entrypoint') } : {}),
          ...(str('version') ? { version: str('version') } : {}),
        };
      } catch {
        reg = undefined; // half written: next round
      }
      this.registryCache.set(path, { mtimeMs: st.mtimeMs, size: st.size, reg });
      if (!reg) continue;
      const r = pickOf(dir, reg);
      if (r.live) return r;
      stale ??= r;
    }
    return stale;
  }

  private files(meta: Map<string, { dir?: string; openPath?: string }>): BindFiles {
    const dirsFor = (p: BindProc) => {
      const d = meta.get(p.owner)?.dir;
      return d ? [d, ...this.dirs.filter((x) => x !== d)] : this.dirs;
    };
    return {
      find: (p, id) => {
        if (!SESSION_ID.test(id)) return undefined;
        if (p.kind === 'codex') {
          const held = meta.get(p.owner)?.openPath;
          if (held && existsSync(held)) return held;
          return this.findCodexRollout(id);
        }
        if (p.kind === 'agy') return this.findAgyTranscript(id);
        for (const dir of dirsFor(p)) {
          const projects = join(dir, 'projects');
          const slugs = [...new Set([p.cwd, p.cwdReal].filter((c): c is string => !!c).map(claudeSlug))];
          for (const s of slugs) {
            const f = realFile(join(projects, s, `${id}.jsonl`));
            if (f) return f;
          }
          let names: string[] = [];
          try {
            names = readdirSync(projects);
          } catch {}
          for (const s of names) {
            const f = realFile(join(projects, s, `${id}.jsonl`));
            if (f) return f;
          }
        }
        return undefined;
      },
      exists: (path) => existsSync(path),
      candidates: (p) => {
        const out: BindCandidate[] = [];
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
              if (!n.endsWith('.jsonl') || !SESSION_ID.test(n.slice(0, -6))) continue;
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

/** A pid and its ancestors in the snapshot, nearest first (at most 30 steps). */
function chainOf(pid: number, byPid: ReadonlyMap<number, PsRow>): number[] {
  const out: number[] = [];
  let p = byPid.get(pid);
  for (let i = 0; p && i < 31; i++) {
    out.push(p.pid);
    if (p.ppid === p.pid) break;
    p = byPid.get(p.ppid);
  }
  return out;
}

/** The realpath of `p` when it is a file (gone between the two calls: none). */
function realFile(p: string): string | undefined {
  try {
    return statSync(p).isFile() ? realpathSync(p) : undefined;
  } catch {
    return undefined;
  }
}

/** A candidate's first lines: empty (no user or assistant line), a side chain, written by an SDK run. */
function header(path: string): { empty?: boolean; sidechain?: boolean; notOurs?: boolean } {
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
  for (const line of text.split('\n').slice(0, HEADER_LINES)) {
    if (line.startsWith('{"type":"api-request')) continue;
    let v: Record<string, unknown>;
    try {
      v = JSON.parse(line);
    } catch {
      continue;
    }
    if (v.isSidechain === true) sidechain = true;
    if (typeof v.entrypoint === 'string' && v.entrypoint !== 'cli') notOurs = true;
    if (v.type === 'user' || v.type === 'assistant') empty = false;
  }
  return { ...(empty ? { empty } : {}), ...(sidechain ? { sidechain } : {}), ...(notOurs ? { notOurs } : {}) };
}

/** All canonical `<codexHome>/sessions/` prefixes (including resolved symlink targets of `sessions/` itself). */
function codexSessionRoots(codexDirs: readonly string[]): string[] {
  const roots = new Set<string>();
  for (const d of codexDirs) {
    const s = join(d, 'sessions');
    roots.add(s + sep);
    try {
      roots.add(join(realpathSync(d), 'sessions') + sep);
    } catch {}
    try {
      roots.add(realpathSync(s) + sep);
    } catch {}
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
  const out = new Map<number, OpenProcessFiles>();
  if (!pids.length) return out;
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
      } catch {}
      if (cwd || files.length) out.set(pid, { ...(cwd ? { cwd } : {}), files });
    }
    return out;
  }
  if (process.platform === 'darwin') {
    const text = await new Promise<string | undefined>((done) => {
      try {
        const child = execFile(
          'lsof',
          ['-n', '-P', '-a', '-p', pids.join(','), '-d', 'cwd,0-9999', '-Fn'],
          { encoding: 'utf8', env: { LC_ALL: 'C', PATH: '/usr/sbin:/usr/bin:/bin' }, timeout: 1500, killSignal: 'SIGKILL', maxBuffer: 4 * 1024 * 1024 },
          (err, stdout) => done(err && !stdout ? undefined : stdout),
        );
        child.stdin?.end();
      } catch {
        done(undefined);
      }
    });
    if (!text) return out;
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
    return out;
  }
  return out;
}

/** First lines of a Codex rollout: `session_meta` id, cwd, session creation time, subagent flag, originator, and whether any event exists. */
function codexRolloutMeta(path: string): { id?: string; cwd?: string; metaSec?: number; subagent?: boolean; notOurs?: boolean; empty?: boolean } | undefined {
  let text: string;
  try {
    const fd = openSync(path, 'r');
    try {
      const buf = Buffer.allocUnsafe(HEADER_BYTES);
      const n = readSync(fd, buf, 0, HEADER_BYTES, 0);
      text = buf.subarray(0, n).toString('utf8');
    } finally {
      closeSync(fd);
    }
  } catch {
    return undefined;
  }
  const lines = text.split('\n').filter(Boolean);
  if (!lines.length) return undefined;
  let first: Record<string, any>;
  try {
    first = JSON.parse(lines[0]!);
  } catch {
    return undefined;
  }
  if (first.type !== 'session_meta' || !first.payload || typeof first.payload !== 'object') return undefined;
  const p = first.payload as Record<string, any>;
  const id = typeof p.id === 'string' ? p.id : undefined;
  const cwd = typeof p.cwd === 'string' ? p.cwd : undefined;
  const parsedMetaMs = typeof p.timestamp === 'string' ? Date.parse(p.timestamp) : NaN;
  const metaSec = Number.isFinite(parsedMetaMs) ? parsedMetaMs / 1000 : undefined;
  const subagent = p.thread_source === 'subagent' || (typeof p.source === 'object' && p.source !== null && 'subagent' in p.source);
  const notOurs = p.originator === 'agents_io';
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
  return { ...(id ? { id } : {}), ...(cwd ? { cwd } : {}), ...(metaSec !== undefined ? { metaSec } : {}), ...(subagent ? { subagent } : {}), ...(notOurs ? { notOurs } : {}), ...(empty ? { empty } : {}) };
}

export type { Binding };
