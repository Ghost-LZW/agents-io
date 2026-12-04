import { execFileSync } from 'node:child_process';
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve, sep } from 'node:path';
import { createHash } from 'node:crypto';
import { base32 } from '../ids.js';
import { Binder, type BindCandidate, type BindFiles, type BindProc, type Binding } from './bind.js';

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
 * Increment 1a: Claude Code only; no panes, no `lsof` (cwd from the registry).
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

/** `claude-code` when the process is Claude Code itself (or the node wrapper running its CLI). */
export function harnessOf(command: string): 'claude-code' | undefined {
  const argv = command.split(/\s+/);
  const prog = programOf(command);
  if (prog === 'claude') return 'claude-code';
  if (WRAPPERS.test(prog)) {
    const s = scriptOf(argv);
    if (s && CLAUDE_SCRIPT.test(s)) return 'claude-code';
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
  terminal?: string;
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
const BAD_VALUE = /^-|[/*?[]/;

/** The session id argv names (`--resume X`, `-r X`, `--session-id X`, `=X` forms): a hint only (§3.3 rule 5). */
export function argvSessionId(command: string): string | undefined {
  const argv = command.split(/\s+/);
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

function procStartOf(v: unknown): number | undefined {
  if (typeof v === 'string') return parseUtcStart(v);
  if (typeof v === 'number' && Number.isFinite(v)) return v > 1e12 ? Math.floor(v / 1000) : v;
  return undefined;
}

/** Claude's project folder name for a cwd: every character outside `[A-Za-z0-9-]` becomes `-`. */
export const claudeSlug = (cwd: string): string => cwd.replace(/[^A-Za-z0-9-]/g, '-');

/** `$CLAUDE_CONFIG_DIR`, `~/.claude`, `~/.config/claude`: those that exist, once each. */
export function defaultClaudeConfigDirs(env: Readonly<Record<string, string | undefined>> = process.env, home = homedir()): string[] {
  const dirs = [env.CLAUDE_CONFIG_DIR, join(home, '.claude'), join(home, '.config', 'claude')].filter((d): d is string => !!d);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const d of dirs) {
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
  harness: 'observe-claude';
  kind: 'claude-code';
  nativeId?: string;
  bound: boolean;
  live: true;
  /** Process start, epoch ms. */
  startedAt: number;
  /** With the home shortened to `~`. */
  cwd?: string;
  where: Where;
  state: 'running' | 'idle' | 'unknown';
  input: 'none';
  note?: string;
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
}

export interface DiscoverOptions {
  claudeConfigDirs?: readonly string[];
  /** The `ps` output (tests); default: run it. */
  ps?: () => string;
  uid?: number;
  home?: string;
  /** Sessions whose cwd is outside these are not listed (the executor's `cwdRoots`). Default `/`. */
  cwdRoots?: readonly string[];
  /** `claude-code:<nativeId>` of sessions agents-io runs itself (its own driven bindings). */
  excluded?: () => Iterable<string>;
  now?: () => number;
}

export const refOf = (owner: string): string => `d_${base32(createHash('sha256').update(owner).digest()).slice(0, 10)}`;

/** 8 base32 characters of a hash of the native id and the transcript's file name (§4.7). */
export const fileKeyOf = (nativeId: string, path: string): string =>
  base32(createHash('sha256').update(`${nativeId}/${basename(path)}`).digest()).slice(0, 8);

const HEADER_BYTES = 64 * 1024;
const HEADER_LINES = 24;

export class Discovery {
  readonly binder = new Binder();
  private readonly dirs: string[];
  private readonly home: string;
  private readonly roots: string[];
  private readonly registryCache = new Map<string, { mtimeMs: number; size: number; reg: ClaudeRegistry | undefined }>();
  private last: { at: number; list: ObservedLocal[] } | undefined;
  /** Terminal agents the last scan left out because their cwd is outside `cwdRoots`. */
  outside = 0;

  constructor(private readonly o: DiscoverOptions = {}) {
    this.home = o.home ?? homedir();
    this.dirs = [...(o.claudeConfigDirs ?? defaultClaudeConfigDirs(process.env, this.home))];
    this.roots = (o.cwdRoots ?? ['/']).map((r) => resolve(r));
  }

  /** The last list if it is younger than `maxAgeMs`, else a new scan. */
  snapshot(maxAgeMs = 4000): ObservedLocal[] {
    const now = (this.o.now ?? Date.now)();
    if (this.last && now - this.last.at < maxAgeMs) return this.last.list;
    return this.scan();
  }

  scan(): ObservedLocal[] {
    const now = (this.o.now ?? Date.now)();
    const uid = this.o.uid ?? process.getuid?.();
    if (uid === undefined) throw new Error('this platform has no user id to list processes by');
    const rows = parsePs(this.o.ps ? this.o.ps() : runPs(uid));
    let outside = 0;
    const byPid = new Map(rows.map((r) => [r.pid, r]));
    const procs: BindProc[] = [];
    const meta = new Map<string, { row: PsRow; where: Where; reg?: ClaudeRegistry; dir?: string }>();
    for (const row of rows) {
      if (row.tty === null) continue; // a scripted or driven run
      const kind = harnessOf(row.command);
      if (!kind) continue;
      const anc = ancestry(row, byPid);
      if (anc.parentSame) continue; // the outermost one only
      const owner = `pid:${row.pid}:${row.startSec}`;
      const found = this.registry(row.pid, row.startSec);
      const live = found?.live === true;
      const reg = live ? found!.reg : undefined;
      const p: BindProc = { owner, kind, startSec: row.startSec };
      if (anc.agentsIo) p.agentsIo = true;
      const hint = argvSessionId(row.command);
      if (hint) p.argvId = hint;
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
      } else {
        p.note = found
          ? "its registry file is from another process (stale): can't tell which conversation is its"
          : `no registry file in ${this.dirs.map((d) => this.short(d)).join(', ') || 'any Claude config dir'} (started with another CLAUDE_CONFIG_DIR? give aio-exec the same one; or Claude Code before 2.1): can't tell which conversation is its`;
      }
      // An unknown cwd (no live registry file) is listed: it can't bind or be followed, and its note says why.
      if (p.cwd && !this.inRoots(p.cwd, p.cwdReal)) {
        // Not listed, but in the round: its explicit id stays reserved and its claims are not retired.
        outside++;
        p.unlisted = 'its working directory is outside cwdRoots';
      }
      procs.push(p);
      meta.set(owner, { row, where: anc.where, ...(reg ? { reg } : {}), ...(found && live ? { dir: found.dir } : {}) });
    }
    const bindings = this.binder.round(procs, this.files(meta), this.o.excluded?.() ?? []);
    const list: ObservedLocal[] = [];
    for (const p of procs) {
      const b = bindings.get(p.owner);
      if (!b || !b.listed) continue;
      const m = meta.get(p.owner)!;
      const status = m.reg?.status;
      const entry: ObservedEntry = {
        ref: refOf(p.owner),
        harness: 'observe-claude',
        kind: 'claude-code',
        ...(b.nativeId !== undefined ? { nativeId: b.nativeId } : {}),
        bound: b.bound,
        live: true,
        startedAt: p.startSec * 1000,
        ...(p.cwd ? { cwd: this.short(p.cwd) } : {}),
        where: m.where,
        state: status === 'busy' || status === 'shell' ? 'running' : status === 'idle' ? 'idle' : 'unknown',
        input: 'none',
        ...(b.bound ? {} : { note: b.note }),
      };
      list.push({ entry, pid: m.row.pid, startSec: p.startSec, owner: p.owner, ...(b.bound ? { path: b.path } : {}), ...(p.cwd ? { cwd: p.cwd } : {}) });
    }
    list.sort((a, b) => a.startSec - b.startSec || a.pid - b.pid);
    this.outside = outside;
    this.last = { at: now, list };
    return list;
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

  private files(meta: Map<string, { dir?: string }>): BindFiles {
    const dirsFor = (p: BindProc) => {
      const d = meta.get(p.owner)?.dir;
      return d ? [d, ...this.dirs.filter((x) => x !== d)] : this.dirs;
    };
    return {
      find: (p, id) => {
        if (!SESSION_ID.test(id)) return undefined;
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

export type { Binding };
