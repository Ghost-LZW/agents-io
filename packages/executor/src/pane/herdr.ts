import { execFile, spawn } from 'node:child_process';
import { visibleTail } from '../observe/screen.js';
import { herdrEnv, cleanMuxLabel, sessionOf, type HerdrAgentSession, type HerdrStatus } from '../observe/herdr.js';
import { resolveExecutableWithEnv } from '../shell-path.js';

/*
 * The machine's herdr, for agents agents-io starts in a tab (docs/design/session-placement §5.2,
 * step 1a; OV-9, #PL-9). The executor runs the `herdr` binary itself, as the observe client does
 * (`observe/herdr.ts`), and asks only this: which servers run (`session list --json`), a new tab
 * (`tab create --cwd --label --no-focus`, with its own timeout and never retried: an error or a
 * timeout does not prove that nothing opened), the new pane's shell (`pane process-info`), the one
 * launch line into that pane (`pane run`), herdr's state of the agent there (`agent list`), and
 * where that pane is now (`pane list`, by its terminal id: a pane moved to another workspace gets a
 * new pane id, step 1b). For pane input (observe-only §5.3, increment 4; session-placement §5.6 step
 * 2) also a pane's screen (`pane read --source visible`), the paste (`pane send-text`: literal text,
 * the caller wraps it in bracketed-paste marks) and Enter (`pane send-keys <pane> enter`), into a
 * pane the executor bound (its own tab's, or an adopted terminal agent's); for cards and stop
 * (increment 5, observe-only §6 and §5.7) also `escape`, `up` and `down`, one key per call (OV-5,
 * OV-10: `PANE_KEYS`). For closing what it opened (session-placement §5.7, PL-9 as amended) also
 * `pane close <pane>`: one pane id, no flag, only after the caller proved that pane its own (its
 * journal's terminal id in a fresh `pane list`, and the process it launched there or herdr's word
 * that it exited); herdr closes a tab with its last pane. A change of an owned tab's label reads
 * `tab list` before `tab rename`. Creation, closes and label writes are serialized per server.
 *
 * At open only, the dedicated named session can be started with --session NAME server.
 * Its first workspace supplies the initial shell (workspace create, then tab rename).
 * Every subsequent API argv passes `allowed`: a closed list of verbs, never `--env`, `--machine`, `--remote` or
 * `--focus`, so no tab or pane is ever moved, resized, split or focused, none is closed but by
 * `pane close <id>`, and herdr is never given an agent to start (`agent start`) or a command to
 * restore (`report-agent-session`).
 */

/** What one run of the binary gave: its stdout, or why not (`missing`: no such binary). */
export type PaneHerdrResult = { ok: true; stdout: string } | { ok: false; missing: boolean; timedOut: boolean; noWorkspace?: boolean };

/** Runs the binary. Tests replace it. */
export type PaneHerdrExec = (path: string, args: readonly string[], timeoutMs: number) => Promise<PaneHerdrResult>;

export const execPaneHerdr: PaneHerdrExec = async (path, args, timeoutMs) => {
  const resolved = await resolveExecutableWithEnv(path);
  const bin = resolved?.path ?? path;
  const env = herdrEnv(resolved?.envPath);
  return new Promise((done) => {
    try {
      const child = execFile(
        bin,
        [...args],
        { encoding: 'utf8', timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 8 * 1024 * 1024, env },
        (err, stdout, stderr) => {
          if (!err) return done({ ok: true, stdout });
          const e = err as NodeJS.ErrnoException & { killed?: boolean; signal?: string };
          const error = (resultOf(stderr) ?? resultOf(stdout))?.error as Json | undefined;
          done({ ok: false, ...(error?.code === 'workspace_not_found' && !e.killed ? { noWorkspace: true } : {}), missing: e.code === 'ENOENT', timedOut: e.killed === true || e.signal === 'SIGKILL' });
        },
      );
      child.stdin?.end();
    } catch {
      done({ ok: false, missing: false, timedOut: false });
    }
  });
};

/** The verbs (first two words after an optional `--session <name>`) this client may run. */
const VERBS = new Set(['session list', 'workspace list', 'workspace create', 'tab list', 'tab rename', 'tab create', 'pane process-info', 'pane run', 'agent list', 'pane list', 'pane read', 'pane send-text', 'pane send-keys', 'pane close']);
/** Verbs whose last argument is text herdr types (the launch line, a paste): only the flags before it are checked. */
const TEXT_VERBS = new Set(['pane run', 'pane send-text']);
/**
 * The keys `pane send-keys` may send, one per call: Enter (a typed input's, a card's choice), Escape
 * (a card's deny, a stop) and the arrows a card's choice moves by (observe-only §6, §5.7). No raw
 * keystroke passthrough (OV-10): no digit (it would choose at once in Claude Code's menus, without
 * the read before the confirming key), no letter, no control key.
 */
export const PANE_KEYS: ReadonlySet<string> = new Set(['enter', 'escape', 'up', 'down']);
/** Flags it never passes, whatever the verb. */
const NEVER = new Set(['--env', '--machine', '--remote', '--focus']);

/** Throws unless `argv` is one of the calls this client makes (#PL-9). */
export function allowed(argv: readonly string[]): void {
  const rest = argv[0] === '--session' ? argv.slice(2) : argv;
  const verb = rest.slice(0, 2).join(' ');
  if (!VERBS.has(verb)) throw new Error(`herdr: ${verb} is never run by agents-io`);
  // The launch line and a paste are one argument each (text herdr types); only flags around them are checked.
  const flags = TEXT_VERBS.has(verb) ? rest.slice(0, 3) : rest;
  const bad = flags.find((a) => NEVER.has(a) || NEVER.has(a.split('=')[0]!));
  if (bad) throw new Error(`herdr: ${bad} is never used`);
  if (verb === 'pane send-keys') {
    // One key per call: each is journaled and checked against a fresh read on its own (OV-5).
    const key = rest.slice(3).find((k) => !PANE_KEYS.has(k)) ?? (rest.length > 4 ? rest.slice(3).join(' ') : undefined);
    if (key !== undefined || rest.length < 4) throw new Error(`herdr: send-keys ${key ?? '(none)'} is never sent`);
  }
  // One pane by id, nothing else (§5.7): never `tab close`, never a flag.
  if (verb === 'pane close' && (rest.length !== 3 || rest[2]!.startsWith('-') || rest[2] === '')) throw new Error(`herdr: pane close takes one pane id`);
}

type Json = Record<string, unknown>;
const str = (v: unknown): string | undefined => (typeof v === 'string' && v !== '' ? v : undefined);
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);

function resultOf(text: string): Json | undefined {
  try {
    const v = JSON.parse(text) as unknown;
    if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
    const r = (v as Json).result;
    return r && typeof r === 'object' && !Array.isArray(r) ? (r as Json) : (v as Json);
  } catch {
    return undefined;
  }
}

/** A herdr server: its name (`default` for the default one) and whether it is the default (no `--session` then). */
export interface PaneServer {
  name: string;
  isDefault: boolean;
  /**
   * What herdr says identifies this running server (§5.7: its `id`, else its `pid` with its start),
   * when it says one: a tab journaled under another identity is another server's (herdr restarted
   * and may have renumbered). Absent: herdr says none **(check herdr 0.9.3's `session list`)**.
   */
  id?: string;
}

/** A pane `pane list` gives: its id, its terminal, its tab, and whether herdr says its process exited (§5.7). */
export interface ListedPane {
  pane: string;
  terminal?: string;
  tab?: string;
  workspaceLabel?: string;
  tabLabel?: string;
  /** herdr says the pane's process exited and keeps the pane (an explicit flag only; never guessed). */
  exited?: boolean;
}

export type HerdrUnavailable = { ok: false; reason: 'not_installed' | 'not_running' | 'server_unknown' | 'no_workspace'; message: string };

/** The new tab: its id, its root pane and that pane's terminal. */
export interface NewTab {
  tab: string;
  pane: string;
  terminal?: string;
  workspaceLabel?: string;
  tabLabel?: string;
}

/**
 * Whether a pane's `process-info` shows `pid` (step 1c): its shell (a terminal UI agents-io launched
 * `exec`s in the tab's shell) or its foreground (one a person started from the shell).
 */
export function holdsPid(p: PaneProcess, pid: number): boolean {
  return p.shellPid === pid || p.foregroundGroup === pid || p.foregroundPids.includes(pid);
}

/** `pane process-info` of the new pane: its shell and what runs in the foreground. */
export interface PaneProcess {
  shellPid?: number;
  foregroundGroup?: number;
  foregroundPids: number[];
}

export interface PaneHerdrOptions {
  /** `observe.herdrPath` (default `herdr` on PATH). */
  path?: string;
  exec?: PaneHerdrExec;
  /** Only this dedicated named session may be started on demand. */
  managedServer?: string;
  /** A read (`session list`, `pane process-info`, `agent list`, `pane read`): default 2 s. */
  readMs?: number;
  /** `pane send-text` and `pane send-keys`: default 3 s. */
  sendMs?: number;
  /** `tab create`: default 10 s, outside the observe scan's budget. */
  tabMs?: number;
  /** `pane run`: default 5 s. */
  runMs?: number;
  /** `pane close`: default 10 s. */
  closeMs?: number;
}

export class PaneHerdr {
  readonly path: string;
  private readonly managedServer: string | undefined;
  private readonly exec: PaneHerdrExec;
  private readonly readMs: number;
  private readonly tabMs: number;
  private readonly runMs: number;
  private readonly sendMs: number;
  private readonly closeMs: number;
  /** Every argv this client ran (the #PL-9 test reads it). */
  readonly calls: string[][] = [];

  constructor(o: PaneHerdrOptions = {}) {
    this.path = o.path ?? 'herdr';
    this.managedServer = o.managedServer;
    this.exec = o.exec ?? execPaneHerdr;
    this.readMs = o.readMs ?? 2000;
    this.tabMs = o.tabMs ?? 10_000;
    this.runMs = o.runMs ?? 5000;
    this.sendMs = o.sendMs ?? 3000;
    this.closeMs = o.closeMs ?? 10_000;
  }

  private run(server: PaneServer | undefined, args: string[], ms: number): Promise<PaneHerdrResult> {
    const argv = [...(server && server.name !== 'default' ? ['--session', server.name] : []), ...args];
    allowed(argv);
    this.calls.push(argv);
    return this.exec(this.path, argv, ms);
  }

  /**
   * Step 1 (§5.2): herdr answers here and the server is there: `want` by name, else the default
   * one. `not_installed`: no binary; `not_running`: it did not answer, or no server runs;
   * `server_unknown`: servers run, but not that one (or none is the default).
   */
  async check(want?: string, mode?: 'plan' | 'open', managed = false): Promise<{ ok: true; server: PaneServer } | HerdrUnavailable> {
    const r = await this.run(undefined, ['session', 'list', '--json'], this.readMs);
    if (!r.ok) return r.missing ? { ok: false, reason: 'not_installed', message: 'herdr is not installed' } : { ok: false, reason: 'not_running', message: 'herdr is not running' };
    const v = resultOf(r.stdout);
    if (!v || !Array.isArray(v.sessions)) return { ok: false, reason: 'not_running', message: 'herdr is not running' };
    const running = (v.sessions as Json[]).filter((s) => str(s?.name) && s.running !== false).map((s) => ({ name: str(s.name)!, isDefault: s.default === true, ...serverId(s) }));
    if (
      mode &&
      want &&
      want !== 'default' &&
      (managed || (this.managedServer !== undefined && want === this.managedServer)) &&
      /^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(want) &&
      !running.some((s) => s.name === want)
    ) {
      // Only a successful session inventory can authorize startup. Planning stays read-only.
      if (mode === 'plan') return { ok: true, server: { name: want, isDefault: false } };
      return this.serial(want, () => this.startNamed(want));
    }
    if (!running.length) return { ok: false, reason: 'not_running', message: 'herdr is not running' };
    const found = want !== undefined ? running.find((s) => s.name === want) : running.find((s) => s.isDefault);
    if (!found) return { ok: false, reason: 'server_unknown', message: want !== undefined ? `herdr has no server ${want}` : 'herdr has no default server running' };
    return { ok: true, server: found };
  }

  private async startNamed(name: string): ReturnType<PaneHerdr['check']> {
    const current = await this.check(name);
    if (current.ok || this.exec !== execPaneHerdr || current.reason === 'not_installed') return current;
    const resolved = await resolveExecutableWithEnv(this.path);
    // This persistent server outlives the executor. Never export executor credentials to its shells.
    const env = Object.fromEntries(Object.entries(herdrEnv(resolved?.envPath)).filter(([k]) =>
      /^(HOME|USER|LOGNAME|SHELL|PATH|LANG|LC_.*|TMPDIR|XDG_.*|HERDR_CONFIG_PATH)$/.test(k)));
    const child = spawn(resolved?.path ?? this.path, ['--session', name, 'server'], {
      detached: true, stdio: 'ignore', env, cwd: env.HOME ?? '/',
    });
    let failed = false;
    child.on('error', () => { failed = true; });
    child.unref();
    const deadline = Date.now() + this.tabMs;
    do {
      await new Promise((resolve) => setTimeout(resolve, 80));
      const ready = await this.check(name);
      if (ready.ok) return ready;
    } while (!failed && child.exitCode === null && child.signalCode === null && Date.now() < deadline);
    return { ok: false, reason: 'not_running', message: `herdr server ${name} did not start` };
  }

  /**
   * Whether `server` currently has at least one workspace (`workspace list`, strictly read-only):
   * `true` when at least one workspace exists, `false` when `workspaces` is explicitly empty, or
   * `undefined` when herdr did not answer / does not support `workspace list`.
   */
  async hasWorkspace(server: PaneServer): Promise<boolean | undefined> {
    const r = await this.run(server, ['workspace', 'list'], this.readMs);
    if (!r.ok) return undefined;
    const v = resultOf(r.stdout);
    if (!v || !Array.isArray(v.workspaces)) return undefined;
    return v.workspaces.length > 0;
  }

  /**
   * Whether herdr answers here, which servers run, and whether the target server has a workspace
   * (the `hello`'s `pane`, step 1b): `ready` with server names, `no_workspace` when the server is
   * running with zero workspaces, `server_unknown` when `want` (or a default server) is absent,
   * else `not_installed` / `not_running`. Strictly read-only (`session list` + `workspace list`).
   */
  async servers(
    want?: string,
  ): Promise<
    | { state: 'ready'; servers: string[] }
    | { state: 'no_workspace' | 'server_unknown'; servers: string[] }
    | { state: 'not_installed' | 'not_running' }
  > {
    const r = await this.run(undefined, ['session', 'list', '--json'], this.readMs);
    if (!r.ok) return { state: r.missing ? 'not_installed' : 'not_running' };
    const v = resultOf(r.stdout);
    const running: PaneServer[] = Array.isArray(v?.sessions)
      ? (v!.sessions as Json[])
          .filter((s) => str(s?.name) && s.running !== false)
          .map((s) => ({ name: str(s.name)!, isDefault: s.default === true, ...serverId(s) }))
      : [];
    if (!running.length) return { state: 'not_running' };
    const names = running.map((s) => s.name);
    const target = want !== undefined ? running.find((s) => s.name === want) : running.find((s) => s.isDefault);
    if (!target) return { state: 'server_unknown', servers: names };
    const hasWs = await this.hasWorkspace(target);
    if (hasWs === false) return { state: 'no_workspace', servers: names };
    return { state: 'ready', servers: names };
  }

  /**
   * Step 2: a new tab, never focused, in `cwd`, labelled. An error or a timeout may still have
   * opened one: the caller never asks again for the same open.
   */
  async tabCreate(server: PaneServer, o: { cwd: string; label: string }): Promise<{ ok: true; tab: NewTab } | { ok: false; message: string }> {
    return this.serial(server.name, async () => {
      const empty = (await this.hasWorkspace(server)) === false;
      return this.createRoot(server, o, empty);
    });
  }

  private async createRoot(server: PaneServer, o: { cwd: string; label: string }, empty: boolean): ReturnType<PaneHerdr['tabCreate']> {
    const verb = empty ? 'workspace' : 'tab';
    const r = await this.run(server, [verb, 'create', '--cwd', o.cwd, ...(empty ? [] : ['--label', o.label]), '--no-focus'], this.tabMs);
    // Older CLIs can lack workspace list. Only a definitive refusal permits a second verb.
    if (!empty && !r.ok && r.noWorkspace && !r.timedOut) {
      const current = await this.check(server.name);
      if (current.ok && current.server.id === server.id && (await this.hasWorkspace(server)) !== true)
        return this.createRoot(server, o, true);
    }
    if (!r.ok) return { ok: false, message: r.timedOut ? `herdr did not answer ${verb} create within ${this.tabMs / 1000} s` : `herdr refused ${verb} create` };
    const v = resultOf(r.stdout);
    const tab = v?.tab as Json | undefined;
    let root = (v?.root_pane ?? v?.pane) as Json | undefined;
    const workspace = v?.workspace as Json | undefined;
    const workspaceId = str(workspace?.workspace_id) ?? str(v?.workspace_id);
    if (empty && workspaceId && !root && !str(v?.root_pane_id)) {
      // Some versions return just the workspace. Never guess from focus or reuse another workspace.
      const listed = await this.run(server, ['pane', 'list'], this.readMs);
      const panes = listed.ok ? resultOf(listed.stdout)?.panes : undefined;
      const matches = Array.isArray(panes) ? panes.filter((p) => p?.workspace_id === workspaceId) : [];
      if (matches.length === 1) root = matches[0] as Json;
    }
    const tabId = str(tab?.tab_id) ?? str(tab?.id) ?? str(root?.tab_id) ?? str(v?.tab_id);
    const pane = str(root?.pane_id) ?? str(root?.id) ?? str(v?.root_pane_id);
    if (!pane) return { ok: false, message: `herdr answered ${verb} create without a pane` };
    const terminal = str(root?.terminal_id);
    const workspaceLabel = cleanMuxLabel(tab?.workspace_label) ?? cleanMuxLabel(root?.workspace_label) ?? cleanMuxLabel(workspace?.label);
    let tabLabel = cleanMuxLabel(tab?.label) ?? cleanMuxLabel(tab?.tab_label) ?? cleanMuxLabel(root?.tab_label);
    // workspace.create has already created the shell. Rename only its returned tab.
    if (empty && tabId && o.label && !NEVER.has(o.label.split('=')[0]!)) {
      const rename = await this.run(server, ['tab', 'rename', tabId, o.label], this.readMs);
      if (rename.ok) tabLabel = cleanMuxLabel(o.label);
    }
    return {
      ok: true,
      tab: {
        tab: tabId ?? '',
        pane,
        ...(terminal ? { terminal } : {}),
        ...(workspaceLabel ? { workspaceLabel } : {}),
        ...(tabLabel ? { tabLabel } : {}),
      },
    };
  }

  /** Exact raw label for a single, unambiguous tab. Never compare a display-normalized or
   * cached label for ownership. A missing label on a returned tab is an external change. */
  async currentTabLabel(server: PaneServer, tab: string): Promise<string | null | undefined> {
    const result = await this.run(server, ['tab', 'list'], this.readMs);
    const tabs = result.ok ? resultOf(result.stdout)?.tabs : undefined;
    if (!Array.isArray(tabs)) return undefined;
    const found = tabs.filter(t => t?.tab_id === tab);
    if (found.length !== 1) return undefined;
    return typeof found[0].label === 'string' ? found[0].label : null;
  }

  async renameTab(server: PaneServer, tab: string, label: string): Promise<boolean> {
    if (!tab || tab.startsWith('-') || !label || label.startsWith('-')) return false;
    return (await this.run(server, ['tab', 'rename', tab, label], this.readMs)).ok;
  }

  /** Step 3: the pane's shell and its foreground (`pane process-info`); undefined when herdr did not answer. */
  async processInfo(server: PaneServer, pane: string): Promise<PaneProcess | undefined> {
    const r = await this.run(server, ['pane', 'process-info', '--pane', pane], this.readMs);
    if (!r.ok) return undefined;
    const v = resultOf(r.stdout);
    const info = (v?.process_info && typeof v.process_info === 'object' ? v.process_info : v) as Json | undefined;
    if (!info) return undefined;
    const fg = Array.isArray(info.foreground_processes) ? (info.foreground_processes as unknown[]) : [];
    const foregroundPids = fg.map((p) => (typeof p === 'number' ? p : num((p as Json | null)?.pid))).filter((p): p is number => p !== undefined);
    const shellPid = num(info.shell_pid);
    const foregroundGroup = num(info.foreground_process_group_id);
    return { ...(shellPid !== undefined ? { shellPid } : {}), ...(foregroundGroup !== undefined ? { foregroundGroup } : {}), foregroundPids };
  }

  /** Step 4: the one launch line into the pane (`pane run`: the text and Enter). */
  async paneRun(server: PaneServer, pane: string, line: string): Promise<boolean> {
    const r = await this.run(server, ['pane', 'run', pane, line], this.runMs);
    return r.ok;
  }

  /**
   * The pane id the terminal `terminal` has now (`pane list`; step 1b): a pane moved to another
   * workspace gets a new id and keeps its terminal. Undefined when herdr did not answer or does not
   * list that terminal (it is gone, or herdr lists no terminal ids).
   */
  async paneOfTerminal(server: PaneServer, terminal: string): Promise<string | undefined> {
    return (await this.terminalPane(server, terminal)).pane;
  }

  /**
   * As `paneOfTerminal`, saying whether herdr answered (step 1c): `{ answered: true }` without a
   * pane is a terminal herdr does not list now (it ended, or herdr restarted and renumbered).
   */
  async terminalPane(server: PaneServer, terminal: string): Promise<{ answered: boolean; pane?: string; workspaceLabel?: string; tabLabel?: string }> {
    const panes = await this.panes(server);
    if (!panes) return { answered: false };
    const found = panes.find((p) => p.terminal === terminal);
    return {
      answered: true,
      ...(found ? { pane: found.pane } : {}),
      ...(found?.workspaceLabel ? { workspaceLabel: found.workspaceLabel } : {}),
      ...(found?.tabLabel ? { tabLabel: found.tabLabel } : {}),
    };
  }

  /** Every pane herdr lists on `server` with its terminal id (`pane list`); undefined when it did not answer. */
  async panes(server: PaneServer): Promise<ListedPane[] | undefined> {
    const r = await this.run(server, ['pane', 'list'], this.readMs);
    if (!r.ok) return undefined;
    const v = resultOf(r.stdout);
    if (!v || !Array.isArray(v.panes)) return undefined;
    return (v.panes as Json[]).flatMap((p) => {
      const pane = str(p?.pane_id);
      const terminal = str(p?.terminal_id);
      const tab = str(p?.tab_id);
      const workspaceLabel = cleanMuxLabel(p?.workspace_label);
      const tabLabel = cleanMuxLabel(p?.tab_label);
      // Only herdr's explicit word that the pane's process ended (§5.7) **(check herdr 0.9.3's field)**.
      const exited = p?.exited === true || p?.dead === true || p?.state === 'exited' || p?.status === 'exited';
      return pane
        ? [
            {
              pane,
              ...(terminal ? { terminal } : {}),
              ...(tab ? { tab } : {}),
              ...(workspaceLabel ? { workspaceLabel } : {}),
              ...(tabLabel ? { tabLabel } : {}),
              ...(exited ? { exited: true } : {}),
            },
          ]
        : [];
    });
  }

  /**
   * `pane close <pane>` (§5.7): only a pane the caller proved its own in the same `pane list` it
   * took the id from. Whether herdr answered; an error or a timeout may still have closed it (the
   * caller lists again).
   */
  async paneClose(server: PaneServer, pane: string): Promise<boolean> {
    return (await this.run(server, ['pane', 'close', pane], this.closeMs)).ok;
  }

  private readonly pending = new Map<string, Promise<unknown>>();
  /** Serialize workspace initialization and closes per herdr server (§5.7): every check lists the panes again. */
  serial<T>(server: string, fn: () => Promise<T>): Promise<T> {
    const run = (this.pending.get(server) ?? Promise.resolve()).then(fn, fn);
    this.pending.set(
      server,
      run.then(
        () => undefined,
        () => undefined,
      ),
    );
    return run;
  }

  /**
   * The pane that holds `pid` and its terminal (step 1c: a pane whose terminal id herdr no longer
   * lists, or lists under a pane that does not hold the process, after a herdr restart that kept it):
   * `pane list`, then `pane process-info` of each, read only (`holdsPid`: its shell, or its
   * foreground). Undefined when none is, or herdr did not answer.
   */
  async paneOfPid(server: PaneServer, pid: number): Promise<ListedPane | undefined> {
    for (const p of (await this.panes(server)) ?? []) {
      const info = await this.processInfo(server, p.pane);
      if (info && holdsPid(info, pid)) return p;
    }
    return undefined;
  }

  /**
   * The pane's screen as it shows now (`pane read --source visible`, plain text), its last `lines`
   * lines; undefined when herdr did not answer. herdr prints the text, or (an older or newer CLI)
   * its API envelope `{type: "pane_read", read: {text}}`: both are read.
   */
  async read(server: PaneServer, pane: string, lines = 40): Promise<string | undefined> {
    // With colours: Claude Code draws its suggested prompt dim in the empty box (`readClaudeScreen` tells it from typing).
    const r = await this.run(server, ['pane', 'read', pane, '--source', 'visible', '--ansi'], this.readMs);
    if (!r.ok) return undefined;
    const v = resultOf(r.stdout);
    const read = (v?.read && typeof v.read === 'object' ? v.read : v) as Json | undefined;
    const text = typeof read?.text === 'string' ? read.text : v ? undefined : r.stdout;
    if (text === undefined) return undefined;
    return visibleTail(text, lines).join('\n');
  }

  /** Literal text into the pane (`pane send-text`): herdr types it as it is. */
  async sendText(server: PaneServer, pane: string, text: string): Promise<boolean> {
    return (await this.run(server, ['pane', 'send-text', pane, text], this.sendMs)).ok;
  }

  /** Keys into the pane (`pane send-keys`): only those `PANE_KEYS` lists. */
  async sendKeys(server: PaneServer, pane: string, keys: readonly string[]): Promise<boolean> {
    return (await this.run(server, ['pane', 'send-keys', pane, ...keys], this.sendMs)).ok;
  }

  /** herdr's state and detected session of the agent in `pane` (`agent list`). */
  async agentInfo(server: PaneServer, pane: string): Promise<{ status?: HerdrStatus; session?: HerdrAgentSession }> {
    const r = await this.run(server, ['agent', 'list'], this.readMs);
    if (!r.ok) return {};
    const v = resultOf(r.stdout);
    const agents = Array.isArray(v?.agents) ? (v!.agents as Json[]) : [];
    const a = agents.find((x) => str(x?.pane_id) === pane);
    if (!a) return {};
    const s = str(a?.agent_status);
    const status: HerdrStatus | undefined = s === 'idle' || s === 'working' || s === 'blocked' || s === 'done' || s === 'unknown' ? s : undefined;
    const session = sessionOf(a?.agent_session);
    return { ...(status ? { status } : {}), ...(session ? { session } : {}) };
  }

  /** herdr's state of the agent it detected in `pane` (`agent list`), when it detected one. */
  async agentStatus(server: PaneServer, pane: string): Promise<HerdrStatus | undefined> {
    return (await this.agentInfo(server, pane)).status;
  }
}

/** A server's identity as `session list` gives it (§5.7): its `id`, else its `pid` and start; none when it says neither. */
function serverId(s: Json): { id?: string } {
  const id = str(s.id) ?? str(s.instance_id) ?? str(s.server_id);
  if (id) return { id };
  const pid = num(s.pid);
  const at = num(s.started_at) ?? num(s.start_time) ?? str(s.started_at);
  return pid !== undefined && at !== undefined ? { id: `pid:${pid}:${at}` } : {};
}

/** The shell is at its prompt: it is the foreground process group and nothing else runs in the foreground (as herdr's `agent.start` requires). */
export function shellReady(p: PaneProcess | undefined): p is PaneProcess & { shellPid: number } {
  if (!p || p.shellPid === undefined) return false;
  if (p.foregroundGroup !== undefined && p.foregroundGroup !== p.shellPid) return false;
  return p.foregroundPids.every((pid) => pid === p.shellPid);
}
