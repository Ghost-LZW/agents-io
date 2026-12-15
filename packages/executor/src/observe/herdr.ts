import { execFile } from 'node:child_process';
import { resolveExecutableWithEnv } from '../shell-path.js';

/*
 * The machine's herdr, read directly (docs/design/observe-only §3.2 step 2a, increment 1c, OV-9): the
 * executor runs the `herdr` binary itself, as `native-dispatch/src/herdr.ts` does, and asks it which
 * servers run (`session list --json`), then per server (`--session <name>` for a named one) which
 * agents it sees (`agent list`) and which panes it has (`pane list`), and per pane its shell's pid
 * (`pane process-info --pane <id>`). Read only: no `pane read`, no keys (they come with input,
 * increment 4). Never `--machine` or `--remote`, which forward the API to another machine's herdr;
 * no display, node or hub in between.
 *
 * herdr's CLI prints a JSON envelope `{"id": …, "result": …}` (`session list --json` prints its
 * object bare). Every call runs asynchronously (`execFile`: a slow herdr never holds the executor's
 * event loop, its links, acks and pings) and is bounded (1 s, more while herdr answers slowly: three
 * times its latency, at most 5 s), and a whole scan is bounded too (2 s, or two calls' worth: calls
 * past it are not made); one that fails, times out or is not made makes that server, or herdr,
 * "did not answer" for this scan, never an error. One scan runs at a time. `title` and `terminal_title*` are never kept
 * (they are generated from the conversation, OV-8); `foreground_processes` is never kept either
 * (argv is read only from `ps`, OV-1).
 */

/** herdr's `agent_status` (`idle` and `done` both mean ready for input). */
export type HerdrStatus = 'idle' | 'working' | 'blocked' | 'done' | 'unknown';

/** What herdr reported for the session its integration saw in a pane, when it has one. */
export interface HerdrAgentSession {
  kind: 'id' | 'path';
  value: string;
  agent?: string;
  source?: string;
}

/** One pane of one herdr server, as discovery keeps it. */
export interface HerdrPane {
  /** The herdr server's session name (`default` for the default one). */
  server: string;
  /** The pane id its API uses (`w1:p1`), unique only within `server`. */
  pane: string;
  terminal?: string;
  /** Changes when herdr's view of this pane changes, within the lifetime of a server. */
  revision?: number;
  /** The agent herdr detected in the pane (`claude`, `codex`), if any. */
  agent?: string;
  cwd?: string;
  status?: HerdrStatus;
  session?: HerdrAgentSession;
  /** herdr's progress counters (a seq that moves is progress). */
  stateSeq?: number;
  completionSeq?: number;
  /** Multiplexer workspace & tab metadata (from `pane`/`agent`/`workspace`/`tab list`; OV-8: never screen content or `terminal_title*`). */
  workspaceId?: string;
  workspaceLabel?: string;
  tabId?: string;
  tabLabel?: string;
}

export interface HerdrServer {
  name: string;
  isDefault: boolean;
}

/** Shell lifetime from the same process snapshot as the ancestor chains. */
type StartOf = (pid: number) => number | undefined;

/** Runs the binary; `undefined` when it is missing, fails or times out. Tests replace it. */
export type HerdrExec = (path: string, args: readonly string[], timeoutMs: number) => Promise<string | undefined>;

/** A caller inside another pane can inherit its socket, overriding --session. */
export function herdrEnv(path?: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, ...(path ? { PATH: path } : {}) };
  delete env.HERDR_SOCKET_PATH;
  delete env.HERDR_SESSION;
  delete env.HERDR_SESSION_NAME;
  return env;
}

export const execHerdr: HerdrExec = async (path, args, timeoutMs) => {
  const resolved = await resolveExecutableWithEnv(path);
  const bin = resolved?.path ?? path;
  const env = herdrEnv(resolved?.envPath);
  return new Promise((done) => {
    try {
      const child = execFile(
        bin,
        [...args],
        { encoding: 'utf8', timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 8 * 1024 * 1024, env },
        (err, stdout) => done(err ? undefined : stdout),
      );
      child.stdin?.end();
    } catch {
      done(undefined);
    }
  });
};

const STATUSES = new Set<HerdrStatus>(['idle', 'working', 'blocked', 'done', 'unknown']);
const FORWARDING = new Set(['--machine', '--remote']);

type Json = Record<string, unknown>;

const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const CTRL_BIDI = /[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;

/** Clean a multiplexer workspace or tab label (single line, stripped of control/bidi chars, max 128 chars). */
export function cleanMuxLabel(v: unknown): string | undefined {
  if (typeof v !== 'string') return undefined;
  const s = v.replace(/[\r\n\t]+/g, ' ').replace(CTRL_BIDI, '').replace(/\s+/g, ' ').trim();
  if (!s) return undefined;
  return s.length > 128 ? s.slice(0, 128) : s;
}

/** Validate a multiplexer workspace or tab id (non-empty, no control/bidi chars, ≤128 chars to fit wire bounds). */
function cleanMuxId(v: unknown): string | undefined {
  const s = str(v);
  if (!s || s.length > 128 || CTRL_BIDI.test(s)) return undefined;
  return s;
}

function parse(text: string | undefined): unknown {
  if (text === undefined) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** The `result` of a herdr envelope (or the object itself when it has none). */
function resultOf(text: string | undefined): Json | undefined {
  const v = parse(text);
  if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
  const r = (v as Json).result;
  return r && typeof r === 'object' && !Array.isArray(r) ? (r as Json) : (v as Json);
}

export function sessionOf(v: unknown): HerdrAgentSession | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const o = v as Json;
  const value = str(o.value);
  if (!value || (o.kind !== 'id' && o.kind !== 'path')) return undefined;
  const agent = str(o.agent);
  const source = str(o.source);
  return { kind: o.kind, value, ...(agent ? { agent } : {}), ...(source ? { source } : {}) };
}

function paneOf(server: string, v: unknown): HerdrPane | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const o = v as Json;
  const pane = str(o.pane_id);
  if (!pane) return undefined;
  const status = typeof o.agent_status === 'string' && STATUSES.has(o.agent_status as HerdrStatus) ? (o.agent_status as HerdrStatus) : undefined;
  const session = sessionOf(o.agent_session);
  return {
    server,
    pane,
    ...(str(o.terminal_id) ? { terminal: str(o.terminal_id) } : {}),
    ...(num(o.revision) !== undefined ? { revision: num(o.revision) } : {}),
    ...(str(o.agent) ? { agent: str(o.agent) } : {}),
    ...((str(o.foreground_cwd) ?? str(o.cwd)) ? { cwd: str(o.foreground_cwd) ?? str(o.cwd) } : {}),
    ...(status ? { status } : {}),
    ...(session ? { session } : {}),
    ...(num(o.state_change_seq) !== undefined ? { stateSeq: num(o.state_change_seq) } : {}),
    ...(num(o.completion_seq) !== undefined ? { completionSeq: num(o.completion_seq) } : {}),
    ...(cleanMuxId(o.workspace_id) ? { workspaceId: cleanMuxId(o.workspace_id) } : {}),
    ...(cleanMuxId(o.tab_id) ? { tabId: cleanMuxId(o.tab_id) } : {}),
  };
}

export interface HerdrClientOptions {
  /** The binary (`observe.herdrPath`, default `herdr` on PATH). */
  path?: string;
  exec?: HerdrExec;
  /** One call (default 1 s). */
  timeoutMs?: number;
  /** One whole scan (default 2 s): calls past it are not made. */
  budgetMs?: number;
  /** The most a call's timeout grows to on a slow herdr (default 5 s); a scan's budget grows to twice that at most. */
  maxTimeoutMs?: number;
}

/** A pane matched to a listed process. */
export interface HerdrMatch extends HerdrPane {
  /** herdr detected an agent in that pane (its status and session are herdr's). */
  detected: boolean;
}

/** One scan's answer: the matches by process pid, and whether any server/pane lookup was incomplete. */
export interface HerdrScan {
  /** herdr answered `session list` (it runs, and is new enough). */
  answered: boolean;
  /** True if any `agent list`, `pane list`, or `pane process-info` call failed, timed out, or hit `budgetMs`. */
  incomplete?: boolean;
  byPid: Map<number, HerdrMatch>;
}

export class HerdrClient {
  readonly path: string;
  private readonly exec: HerdrExec;
  private readonly baseTimeoutMs: number;
  private readonly baseBudgetMs: number;
  private readonly maxTimeoutMs: number;
  /** How long herdr took to answer lately (a call that timed out counts as at least its timeout). */
  private latencyMs = 0;
  /** The running scan (one at a time). */
  private scanning: Promise<HerdrScan> | undefined;
  /** A restarted server can reuse both the pane number and its revision. Check the terminal
   * and the shell's lifetime in the existing ps snapshot before reusing process-info. */
  private readonly shells = new Map<string, { revision: number; terminal?: string; shellPid: number; startSec?: number }>();
  /** Last workspace/tab label snapshot per server (bounded cache for `resolveTabPlace`). */
  private readonly places = new Map<string, { at: number; workspaces: Map<string, string>; tabs: Map<string, { workspaceId?: string; label?: string }>; paneTab: Map<string, string> }>();
  /** Every argv this client ran (the #OV-9 test reads it). */
  readonly calls: string[][] = [];

  constructor(o: HerdrClientOptions = {}) {
    this.path = o.path ?? 'herdr';
    this.exec = o.exec ?? execHerdr;
    this.baseTimeoutMs = o.timeoutMs ?? 1000;
    this.baseBudgetMs = o.budgetMs ?? 2000;
    this.maxTimeoutMs = Math.max(this.baseTimeoutMs, o.maxTimeoutMs ?? 5000);
  }

  /**
   * One call's timeout, sized from herdr's latency as `ps`'s is: `max(base, 3x latency)`, at most
   * `maxTimeoutMs`. A herdr slowed by a loaded machine gets more time instead of "did not answer" on
   * every scan; one that answers fast again gets the base back.
   */
  get timeoutMs(): number {
    return Math.min(this.maxTimeoutMs, Math.max(this.baseTimeoutMs, Math.ceil(this.latencyMs * 3)));
  }

  /** One scan's budget: the base, or room for two calls at the current timeout, whichever is more. */
  get budgetMs(): number {
    return Math.max(this.baseBudgetMs, Math.min(2 * this.maxTimeoutMs, 2 * this.timeoutMs));
  }

  private async timed(argv: readonly string[], timeoutMs: number): Promise<string | undefined> {
    const t0 = Date.now();
    const out = await this.exec(this.path, argv, timeoutMs);
    const took = Date.now() - t0;
    if (out !== undefined) this.latencyMs = took;
    else if (took >= timeoutMs - 5) this.latencyMs = Math.max(this.latencyMs, timeoutMs);
    return out;
  }

  private async run(server: HerdrServer | undefined, args: string[], deadline = Infinity): Promise<string | undefined> {
    const argv = [...(server && server.name !== 'default' ? ['--session', server.name] : []), ...args];
    // OV-9: only this machine's herdr, never forwarded to another machine's.
    if (argv.some((a) => FORWARDING.has(a))) throw new Error('herdr: --machine and --remote are never used');
    const left = deadline - Date.now();
    if (left <= 0) return undefined; // the operation's time is up: this call "did not answer"
    this.calls.push(argv);
    return this.timed(argv, Math.min(this.timeoutMs, left));
  }

  /** The running servers (`session list --json`); `undefined` when herdr did not answer. */
  async servers(deadline = Infinity): Promise<HerdrServer[] | undefined> {
    const r = resultOf(await this.run(undefined, ['session', 'list', '--json'], deadline));
    if (!r || !Array.isArray(r.sessions)) return undefined;
    const out: HerdrServer[] = [];
    for (const s of r.sessions as Json[]) {
      const name = str(s?.name);
      if (!name || s.running === false) continue;
      out.push({ name, isDefault: s.default === true });
    }
    return out;
  }

  /** The agents a server sees (`agent list`); `undefined` when it did not answer. */
  async agents(server: HerdrServer, deadline = Infinity): Promise<HerdrPane[] | undefined> {
    const r = resultOf(await this.run(server, ['agent', 'list'], deadline));
    if (!r || !Array.isArray(r.agents)) return undefined;
    return (r.agents as unknown[]).map((a) => paneOf(server.name, a)).filter((p): p is HerdrPane => !!p);
  }

  /** Every pane of a server (`pane list`), for agents herdr has not detected. */
  async panes(server: HerdrServer, deadline = Infinity): Promise<HerdrPane[] | undefined> {
    const r = resultOf(await this.run(server, ['pane', 'list'], deadline));
    if (!r || !Array.isArray(r.panes)) return undefined;
    return (r.panes as unknown[]).map((p) => paneOf(server.name, p)).filter((p): p is HerdrPane => !!p);
  }

  /** Workspaces of a server (`workspace list`): id → cleaned label (OV-8 metadata only; undefined if unsupported/failed). */
  async workspaces(server: HerdrServer, deadline = Infinity): Promise<Map<string, string> | undefined> {
    const r = resultOf(await this.run(server, ['workspace', 'list'], deadline));
    if (!r || !Array.isArray(r.workspaces)) return undefined;
    const out = new Map<string, string>();
    for (const w of r.workspaces as Json[]) {
      const id = cleanMuxId(w?.workspace_id);
      const label = cleanMuxLabel(w?.label);
      if (id && label) out.set(id, label);
    }
    return out;
  }

  /** Tabs of a server (`tab list`): id → { workspaceId?, label? } (OV-8 metadata only; undefined if unsupported/failed). */
  async tabs(server: HerdrServer, deadline = Infinity): Promise<Map<string, { workspaceId?: string; label?: string }> | undefined> {
    const r = resultOf(await this.run(server, ['tab', 'list'], deadline));
    if (!r || !Array.isArray(r.tabs)) return undefined;
    const out = new Map<string, { workspaceId?: string; label?: string }>();
    for (const t of r.tabs as Json[]) {
      const id = cleanMuxId(t?.tab_id);
      if (!id) continue;
      const workspaceId = cleanMuxId(t?.workspace_id);
      const label = cleanMuxLabel(t?.label);
      out.set(id, { ...(workspaceId ? { workspaceId } : {}), ...(label ? { label } : {}) });
    }
    return out;
  }

  /**
   * Look up current tab id, workspace & tab labels for a pane-hosted tab (OV-9 local-only): uses
   * the cached scan snapshot when fresh (< 5 s), else runs bounded local calls under its own
   * deadline without touching any running scan's budget. Resolves by `paneId` first (handles moved
   * panes), falling back to `tabId`.
   */
  async resolveTabPlace(
    serverName: string,
    tabId?: string,
    paneId?: string,
  ): Promise<{ id?: string; workspaceId?: string; workspaceLabel?: string; label?: string } | undefined> {
    const cached = this.places.get(serverName);
    const format = (ws: Map<string, string>, ts: Map<string, { workspaceId?: string; label?: string }>, paneTab: Map<string, string>) => {
      const effectiveTabId = (paneId ? paneTab.get(paneId) : undefined) ?? tabId;
      if (!effectiveTabId) return undefined;
      const t = ts.get(effectiveTabId);
      if (!t) return effectiveTabId !== tabId ? { id: effectiveTabId } : undefined;
      const wsLabel = t.workspaceId ? ws.get(t.workspaceId) : undefined;
      return {
        id: effectiveTabId,
        ...(t.workspaceId ? { workspaceId: t.workspaceId } : {}),
        ...(wsLabel ? { workspaceLabel: wsLabel } : {}),
        ...(t.label ? { label: t.label } : {}),
      };
    };
    if (cached && Date.now() - cached.at < 5_000) return format(cached.workspaces, cached.tabs, cached.paneTab);
    if (this.scanning) return cached ? format(cached.workspaces, cached.tabs, cached.paneTab) : undefined;
    const deadline = Date.now() + Math.min(500, this.timeoutMs);
    const srv: HerdrServer = { name: serverName, isDefault: serverName === 'default' };
    const [ws, ts, ps] = await Promise.all([this.workspaces(srv, deadline), this.tabs(srv, deadline), paneId ? this.panes(srv, deadline) : Promise.resolve(undefined)]);
    if (!ws && !ts && !ps) return undefined;
    const wsMap = ws ?? new Map<string, string>();
    const tabMap = ts ?? new Map<string, { workspaceId?: string; label?: string }>();
    const paneTab = new Map<string, string>();
    for (const p of ps ?? []) if (p.tabId) paneTab.set(p.pane, p.tabId);
    this.places.set(serverName, { at: Date.now(), workspaces: wsMap, tabs: tabMap, paneTab });
    return format(wsMap, tabMap, paneTab);
  }

  /** The pane's shell pid (`pane process-info --pane <id>`), cached by the pane's revision. */
  async shellPid(server: HerdrServer, p: HerdrPane, deadline = Infinity): Promise<number | undefined> {
    return (await this.shellPidStatus(server, p, deadline)).shellPid;
  }

  private async shellPidStatus(server: HerdrServer, p: HerdrPane, deadline = Infinity, startOf?: StartOf): Promise<{ shellPid: number | undefined; failed: boolean }> {
    const key = `${server.name}\0${p.pane}`;
    const cached = this.shells.get(key);
    if (cached && cached.revision === p.revision && cached.terminal === p.terminal && (!startOf || cached.startSec === startOf(cached.shellPid))) {
      return { shellPid: cached.shellPid, failed: false };
    }
    this.shells.delete(key);
    const r = resultOf(await this.run(server, ['pane', 'process-info', '--pane', p.pane], deadline));
    if (!r) return { shellPid: undefined, failed: true };
    const info = r.process_info && typeof r.process_info === 'object' ? (r.process_info as Json) : r;
    const shellPid = num(info?.shell_pid);
    // A starting pane may not have a shell yet, even when the call succeeded.
    if (shellPid !== undefined && p.revision !== undefined) {
      const startSec = startOf?.(shellPid);
      this.shells.set(key, { revision: p.revision, shellPid, ...(p.terminal ? { terminal: p.terminal } : {}), ...(startSec !== undefined ? { startSec } : {}) });
    }
    return { shellPid, failed: false };
  }

  /**
   * Match listed processes (`ancestors(pid)`: the pid and its ancestors in the `ps` snapshot, nearest
   * first) to herdr panes by the pane's shell pid on that chain (§3.2 step 2a): agent panes first;
   * a process no agent pane matched gets its pane through `pane list` (no herdr state then).
   * One scan at a time (a second caller waits for the first to end); the whole scan is bounded by
   * `budgetMs`.
   */
  async scan(pids: readonly number[], ancestors: (pid: number) => readonly number[], startOf?: StartOf): Promise<HerdrScan> {
    while (this.scanning) await this.scanning.catch(() => undefined);
    const p = this.scanOnce(pids, ancestors, startOf);
    this.scanning = p;
    try {
      return await p;
    } finally {
      this.scanning = undefined;
    }
  }

  private async scanOnce(pids: readonly number[], ancestors: (pid: number) => readonly number[], startOf?: StartOf): Promise<HerdrScan> {
    const deadline = Date.now() + this.budgetMs;
    const byPid = new Map<number, HerdrMatch>();
    const servers = await this.servers(deadline);
    if (!servers) return { answered: false, byPid };
    let incomplete = false;
    const chains = new Map(pids.map((pid) => [pid, ancestors(pid)]));
    const seen = new Set<string>();
    const paneTabsByServer = new Map<string, Map<string, string>>();
    for (const [key] of this.shells) if (!servers.some((s) => key.startsWith(`${s.name}\0`))) this.shells.delete(key);
    const assign = async (server: HerdrServer, panes: readonly HerdrPane[], detected: boolean) => {
      let pt = paneTabsByServer.get(server.name);
      if (!pt) paneTabsByServer.set(server.name, (pt = new Map()));
      for (const p of panes) {
        if (p.tabId) pt.set(p.pane, p.tabId);
        if (seen.has(`${server.name}\0${p.pane}`)) continue;
        if (![...chains.keys()].some((pid) => !byPid.has(pid))) return;
        const { shellPid: shell, failed } = await this.shellPidStatus(server, p, deadline, startOf);
        if (failed) incomplete = true;
        if (shell === undefined) continue;
        seen.add(`${server.name}\0${p.pane}`);
        for (const [pid, chain] of chains) {
          if (byPid.has(pid) || !chain.includes(shell)) continue;
          const { status: _s, session: _x, ...bare } = p;
          byPid.set(pid, detected ? { ...p, detected } : { ...bare, detected });
        }
      }
    };
    for (const s of servers) {
      const agents = await this.agents(s, deadline);
      if (!agents) incomplete = true;
      else await assign(s, agents, true);
    }
    for (const s of servers) {
      if (![...chains.keys()].some((pid) => !byPid.has(pid))) break;
      const panes = await this.panes(s, deadline);
      if (!panes) incomplete = true;
      else await assign(s, panes, false);
    }
    // Enrich matched panes with workspace & tab labels (one workspace list + tab list per matched server, within budgetMs; OV-8/OV-9).
    if (byPid.size > 0) {
      const matchedServers = new Set([...byPid.values()].map((m) => m.server));
      for (const s of servers) {
        if (!matchedServers.has(s.name)) continue;
        const ws = await this.workspaces(s, deadline);
        const ts = await this.tabs(s, deadline);
        if (!ws && !ts) continue;
        const wsMap = ws ?? new Map<string, string>();
        const tabMap = ts ?? new Map<string, { workspaceId?: string; label?: string }>();
        this.places.set(s.name, { at: Date.now(), workspaces: wsMap, tabs: tabMap, paneTab: paneTabsByServer.get(s.name) ?? new Map() });
        for (const [pid, m] of byPid) {
          if (m.server !== s.name) continue;
          const tabInfo = m.tabId ? tabMap.get(m.tabId) : undefined;
          const workspaceId = m.workspaceId ?? tabInfo?.workspaceId;
          const workspaceLabel = workspaceId ? wsMap.get(workspaceId) : undefined;
          const tabLabel = tabInfo?.label;
          if (workspaceId || workspaceLabel || tabLabel) {
            byPid.set(pid, {
              ...m,
              ...(workspaceId ? { workspaceId } : {}),
              ...(workspaceLabel ? { workspaceLabel } : {}),
              ...(tabLabel ? { tabLabel } : {}),
            });
          }
        }
      }
    }
    return { answered: true, ...(incomplete ? { incomplete: true } : {}), byPid };
  }
}
