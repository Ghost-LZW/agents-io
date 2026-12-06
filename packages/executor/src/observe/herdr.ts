import { execFile } from 'node:child_process';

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
 * event loop, its links, acks and pings) and is bounded (1 s), and a whole scan is bounded too (2 s:
 * calls past it are not made); one that fails, times out or is not made makes that server, or herdr,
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
  /** Changes whenever herdr's view of the pane changes: process-info is asked again only then. */
  revision?: number;
  /** The agent herdr detected in the pane (`claude`, `codex`), if any. */
  agent?: string;
  cwd?: string;
  status?: HerdrStatus;
  session?: HerdrAgentSession;
  /** herdr's progress counters (a seq that moves is progress). */
  stateSeq?: number;
  completionSeq?: number;
}

export interface HerdrServer {
  name: string;
  isDefault: boolean;
}

/** Runs the binary; `undefined` when it is missing, fails or times out. Tests replace it. */
export type HerdrExec = (path: string, args: readonly string[], timeoutMs: number) => Promise<string | undefined>;

export const execHerdr: HerdrExec = (path, args, timeoutMs) =>
  new Promise((done) => {
    try {
      const child = execFile(path, [...args], { encoding: 'utf8', timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => done(err ? undefined : stdout));
      child.stdin?.end();
    } catch {
      done(undefined);
    }
  });

const STATUSES = new Set<HerdrStatus>(['idle', 'working', 'blocked', 'done', 'unknown']);
const FORWARDING = new Set(['--machine', '--remote']);

type Json = Record<string, unknown>;

const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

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

function sessionOf(v: unknown): HerdrAgentSession | undefined {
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
}

/** A pane matched to a listed process. */
export interface HerdrMatch extends HerdrPane {
  /** herdr detected an agent in that pane (its status and session are herdr's). */
  detected: boolean;
}

/** One scan's answer: the matches by process pid, and the servers that did not answer. */
export interface HerdrScan {
  /** herdr answered `session list` (it runs, and is new enough). */
  answered: boolean;
  byPid: Map<number, HerdrMatch>;
}

export class HerdrClient {
  readonly path: string;
  private readonly exec: HerdrExec;
  private readonly timeoutMs: number;
  private readonly budgetMs: number;
  /** The running scan's deadline (calls past it are not made), and the scan itself (one at a time). */
  private deadline = Infinity;
  private scanning: Promise<HerdrScan> | undefined;
  /** `server\0pane` → the revision and shell pid last read: process-info is asked again only when the revision moved. */
  private readonly shells = new Map<string, { revision: number | undefined; shellPid: number | undefined }>();
  /** Every argv this client ran (the #OV-9 test reads it). */
  readonly calls: string[][] = [];

  constructor(o: HerdrClientOptions = {}) {
    this.path = o.path ?? 'herdr';
    this.exec = o.exec ?? execHerdr;
    this.timeoutMs = o.timeoutMs ?? 1000;
    this.budgetMs = o.budgetMs ?? 2000;
  }

  private async run(server: HerdrServer | undefined, args: string[]): Promise<string | undefined> {
    const argv = [...(server && !server.isDefault ? ['--session', server.name] : []), ...args];
    // OV-9: only this machine's herdr, never forwarded to another machine's.
    if (argv.some((a) => FORWARDING.has(a))) throw new Error('herdr: --machine and --remote are never used');
    const left = this.deadline - Date.now();
    if (left <= 0) return undefined; // the scan's time is up: this call "did not answer"
    this.calls.push(argv);
    return this.exec(this.path, argv, Math.min(this.timeoutMs, left));
  }

  /** The running servers (`session list --json`); `undefined` when herdr did not answer. */
  async servers(): Promise<HerdrServer[] | undefined> {
    const r = resultOf(await this.run(undefined, ['session', 'list', '--json']));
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
  async agents(server: HerdrServer): Promise<HerdrPane[] | undefined> {
    const r = resultOf(await this.run(server, ['agent', 'list']));
    if (!r || !Array.isArray(r.agents)) return undefined;
    return (r.agents as unknown[]).map((a) => paneOf(server.name, a)).filter((p): p is HerdrPane => !!p);
  }

  /** Every pane of a server (`pane list`), for agents herdr has not detected. */
  async panes(server: HerdrServer): Promise<HerdrPane[] | undefined> {
    const r = resultOf(await this.run(server, ['pane', 'list']));
    if (!r || !Array.isArray(r.panes)) return undefined;
    return (r.panes as unknown[]).map((p) => paneOf(server.name, p)).filter((p): p is HerdrPane => !!p);
  }

  /** The pane's shell pid (`pane process-info --pane <id>`), cached by the pane's revision. */
  async shellPid(server: HerdrServer, p: HerdrPane): Promise<number | undefined> {
    const key = `${server.name}\0${p.pane}`;
    const cached = this.shells.get(key);
    if (cached && p.revision !== undefined && cached.revision === p.revision) return cached.shellPid;
    const r = resultOf(await this.run(server, ['pane', 'process-info', '--pane', p.pane]));
    const info = r?.process_info && typeof r.process_info === 'object' ? (r.process_info as Json) : r;
    const shellPid = num(info?.shell_pid);
    // A call that did not answer is not cached: the next scan asks again.
    if (r) this.shells.set(key, { revision: p.revision, shellPid });
    return shellPid;
  }

  /**
   * Match listed processes (`ancestors(pid)`: the pid and its ancestors in the `ps` snapshot, nearest
   * first) to herdr panes by the pane's shell pid on that chain (§3.2 step 2a): agent panes first;
   * a process no agent pane matched gets its pane through `pane list` (no herdr state then).
   * One scan at a time (a second caller waits for the first to end); the whole scan is bounded by
   * `budgetMs`.
   */
  async scan(pids: readonly number[], ancestors: (pid: number) => readonly number[]): Promise<HerdrScan> {
    while (this.scanning) await this.scanning.catch(() => undefined);
    const p = this.scanOnce(pids, ancestors);
    this.scanning = p;
    try {
      return await p;
    } finally {
      this.scanning = undefined;
      this.deadline = Infinity;
    }
  }

  private async scanOnce(pids: readonly number[], ancestors: (pid: number) => readonly number[]): Promise<HerdrScan> {
    this.deadline = Date.now() + this.budgetMs;
    const byPid = new Map<number, HerdrMatch>();
    const servers = await this.servers();
    if (!servers) return { answered: false, byPid };
    const chains = new Map(pids.map((pid) => [pid, ancestors(pid)]));
    const seen = new Set<string>();
    for (const [key] of this.shells) if (!servers.some((s) => key.startsWith(`${s.name}\0`))) this.shells.delete(key);
    const assign = async (server: HerdrServer, panes: readonly HerdrPane[], detected: boolean) => {
      for (const p of panes) {
        if (seen.has(`${server.name}\0${p.pane}`)) continue;
        if (![...chains.keys()].some((pid) => !byPid.has(pid))) return;
        const shell = await this.shellPid(server, p);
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
      const agents = await this.agents(s);
      if (agents) await assign(s, agents, true);
    }
    for (const s of servers) {
      if (![...chains.keys()].some((pid) => !byPid.has(pid))) break;
      const panes = await this.panes(s);
      if (panes) await assign(s, panes, false);
    }
    return { answered: true, byPid };
  }
}
