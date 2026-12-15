import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Readable, Writable } from 'node:stream';
import type { PaneHerdrExec, PaneHerdrResult } from '../../src/pane/herdr.js';
import { paneLaunch } from '../../src/pane/launch.js';

/*
 * An in-process herdr for the pane tests (docs/design/session-placement §5.5): never the machine's
 * own herdr. It answers `session list`, `tab create`, `pane process-info`, `pane run`, `agent
 * list` and `pane list` from its state; a `pane run` line starts the launcher in this process (its "shell" is this
 * process, so the launcher's pid is the pane's shell pid), with a test `execve` that stands for the
 * harness: it records what it was given and writes the Claude registry file and transcript a real
 * Claude Code would. For typed input (step 2) also `pane read` (a Claude Code screen: its input box
 * holds what `pane send-text` typed, bracketed-paste marks removed; a dialog when the test says),
 * `pane send-text` and `pane send-keys` (Enter hands the box's text to `onEnter`, which writes the
 * transcript turn as Claude Code would, and empties the box). For cards and stop (increment 5) a test
 * may script the screen itself (`screen`) and what each key does (`onKey`). For closing (§5.7)
 * `pane close <pane>` (its terminal goes; `closeFails`: herdr refuses and keeps it), a server
 * identity in `session list` (`servers[].id`) and an exited flag in `pane list` (`exited`).
 */

export interface StubStart {
  file: string;
  argv: string[];
  env: Record<string, string>;
  cwd: string;
  /** The pid the launcher reported: its pane's own shell (`paneProc`), else `shellPid`. */
  pid: number;
}

export interface FakeHerdrState {
  installed: boolean;
  running: boolean;
  servers: { name: string; default: boolean; id?: string }[];
  /** Workspaces reported by `workspace list` (default one workspace `w1`; `[]` reports `no_workspace`; `undefined` keeps default). */
  workspaces?: { workspace_id: string; label?: string }[];
  /** `tab create` times out (it may still have opened one). */
  tabTimeout: boolean;
  /** `tab create` fails non-zero (refused). */
  tabRefused?: boolean;
  /** `pane process-info` reports another foreground process this many times first (an rc file); Infinity: never at its prompt. */
  busy: number;
  /** The shell pid it reports (default this process: the in-process launcher reports `process.pid`). */
  shellPid: number;
  /** A pane's own `process-info` (another shell, a process a person started in the foreground); others report `shellPid`. */
  paneProc?: Record<string, { shell: number; fg?: number }>;
  /** Panes herdr reports `blocked` (a startup screen, a menu). */
  blocked: Set<string>;
  tabs: { server: string; cwd: string; label: string; pane: string }[];
  /** Each tab's terminal id → its pane id now (`pane list`); a test moves a pane by giving its terminal another id. */
  terminals: Record<string, string>;
  /** A pane's tab id as `pane list` gives it (absent: herdr does not say). */
  paneTabs?: Record<string, string>;
  /** Every verb asked (the first two words), in order. */
  verbs: string[];
  lines: { pane: string; line: string }[];
  /** What the launcher gets as its pane's environment (the person's rc files may set more). */
  paneEnv: Record<string, string>;
  /** §5.7: panes whose process herdr says exited (it keeps them until closed). */
  exited: Set<string>;
  /** §5.7: `pane close` as asked, and whether herdr refuses it. */
  closed: string[];
  closeFails?: boolean;
  /** What the "harness" does once `exec`ed. */
  stub: (s: StubStart) => void;
  /** Override the pane id the launcher sees (a report from another pane). */
  launchAs?: string;
  starts: StubStart[];
  launcherOut: string[];
  /** Each pane's input box (what was typed into it), and the panes showing a dialog. */
  boxes: Record<string, string>;
  dialogs: Set<string>;
  /** `pane send-text` and `pane send-keys` as asked, raw. */
  sent: { pane: string; text: string }[];
  keys: { pane: string; keys: string[] }[];
  /** The agent takes an Enter: what its box held (the test writes the transcript). */
  onEnter: (pane: string, text: string) => void;
  /** Right after a paste (someone typing then). */
  afterPaste?: (pane: string) => void;
  /** The screen a test scripts (a menu, a working turn); undefined: the input box as above. */
  screen?: (pane: string) => string | undefined;
  /** Optional custom `agent list` entries (for codex/agy session reporting in tests). */
  agents?: () => Record<string, unknown>[];
  /** What a key does on a scripted screen (after it is recorded). */
  onKey?: (pane: string, key: string) => void;
}

const RULE = '─'.repeat(60);

/** A Claude Code 2.1 screen as `pane read --source visible` gives it: the idle box with its text, or a permission dialog. */
export function claudeScreen(box: string, dialog = false): string {
  const head = ['╭───────────────────────────────╮', '│ ✻ Welcome to Claude Code!     │', '╰───────────────────────────────╯', '', '> an earlier question', '⏺ an earlier answer', ''];
  if (dialog) return [...head, `╭${'─'.repeat(40)}╮`, '│ Do you want to proceed?                │', '│ ❯ 1. Yes                               │', '│   2. No                                │', `╰${'─'.repeat(40)}╯`].join('\n');
  const lines = box.split('\n');
  return [...head, RULE, `> ${lines[0]}`, ...lines.slice(1).map((l) => `  ${l}`), RULE, '  ? for shortcuts'].join('\n');
}

const ok = (v: unknown): PaneHerdrResult => ({ ok: true, stdout: JSON.stringify(v) });

export function fakeHerdr(over: Partial<FakeHerdrState> = {}): { exec: PaneHerdrExec; state: FakeHerdrState } {
  const state: FakeHerdrState = {
    installed: true,
    running: true,
    servers: [{ name: 'default', default: true }],
    tabTimeout: false,
    busy: 0,
    shellPid: process.pid,
    blocked: new Set(),
    exited: new Set(),
    closed: [],
    tabs: [],
    terminals: {},
    verbs: [],
    lines: [],
    paneEnv: { TERM: 'xterm-test', LANG: 'C.UTF-8', ANTHROPIC_MODEL: 'from-an-rc-file', CLAUDE_CONFIG_DIR: '/from/an/rc/file', HTTPS_PROXY: 'http://rc-proxy' },
    stub: () => undefined,
    starts: [],
    launcherOut: [],
    boxes: {},
    dialogs: new Set(),
    sent: [],
    keys: [],
    onEnter: () => undefined,
    ...over,
  };
  let n = 2;
  const exec: PaneHerdrExec = async (_path, argv) => {
    if (!state.installed) return { ok: false, missing: true, timedOut: false };
    const args = argv[0] === '--session' ? argv.slice(2) : [...argv];
    const server = argv[0] === '--session' ? argv[1]! : 'default';
    const verb = args.slice(0, 2).join(' ');
    state.verbs.push(verb);
    if (verb === 'session list') return state.running ? ok({ sessions: state.servers.map((s) => ({ name: s.name, default: s.default, running: true, ...(s.id ? { id: s.id } : {}) })) }) : { ok: false, missing: false, timedOut: false };
    if (!state.running) return { ok: false, missing: false, timedOut: false };
    switch (verb) {
      case 'workspace list': {
        const ws = state.workspaces ?? [{ workspace_id: 'w1', label: 'default' }];
        return ok({ id: '1', result: { workspaces: ws } });
      }
      case 'tab list':
        return ok({ result: { tabs: state.tabs.flatMap((t, i) => t.server === server ? [{ tab_id: `w1:t${i + 3}`, label: t.label }] : []) } });
      case 'tab rename': {
        const tab = state.tabs.find((t, i) => t.server === server && args[2] === `w1:t${i + 3}`);
        if (!tab) return { ok: false, missing: false, timedOut: false };
        tab.label = args[3]!;
        return ok({});
      }
      case 'workspace create':
      case 'tab create': {
        if (verb === 'workspace create') state.workspaces = [{ workspace_id: 'w1', label: 'default' }];
        if (state.tabRefused) return { ok: false, missing: false, timedOut: false };
        const pane = `w1:p${n++}`;
        state.tabs.push({ server, cwd: args[args.indexOf('--cwd') + 1]!, label: args[args.indexOf('--label') + 1]!, pane });
        state.terminals[`term-${n}`] = pane;
        if (state.tabTimeout) return { ok: false, missing: false, timedOut: true };
        return ok({ id: '1', result: { tab: { tab_id: `w1:t${n}` }, root_pane: { pane_id: pane, terminal_id: `term-${n}` } } });
      }
      case 'pane process-info': {
        const own = state.paneProc?.[args[args.indexOf('--pane') + 1]!];
        if (own) return ok({ id: '1', result: { process_info: { shell_pid: own.shell, foreground_process_group_id: own.fg ?? own.shell, foreground_processes: own.fg ? [{ pid: own.fg }] : [] } } });
        const busy = state.busy > 0;
        if (busy) state.busy -= 1;
        return ok({ id: '1', result: { process_info: { shell_pid: state.shellPid, foreground_process_group_id: busy ? 999_999 : state.shellPid, foreground_processes: busy ? [{ pid: 999_999 }] : [] } } });
      }
      case 'pane run': {
        const pane = args[2]!;
        const line = args[3]!;
        state.lines.push({ pane, line });
        // ` exec <state>/aio-launch <id>`: the socket is the one the script names, as the script would run it.
        const m = /^ exec (\S+) (l_\S+)$/.exec(line);
        const socket = m ? /'--socket' '([^']+)'/.exec(readFileSync(m[1]!.replace(/^'(.*)'$/, '$1'), 'utf8'))?.[1] : undefined;
        if (m && socket) setTimeout(() => void launchHere(state, pane, socket, m[2]!), 10);
        return ok({ id: '1', result: {} });
      }
      case 'agent list':
        return ok({
          id: '1',
          result: {
            agents: state.agents
              ? state.agents()
              : [...state.blocked].map((p) => ({ pane_id: p, agent: 'claude', agent_status: 'blocked' })),
          },
        });
      case 'pane list':
        return ok({ id: '1', result: { panes: Object.entries(state.terminals).map(([terminal, pane]) => ({ pane_id: pane, terminal_id: terminal, ...(state.paneTabs?.[pane] ? { tab_id: state.paneTabs[pane] } : {}), ...(state.exited.has(pane) ? { exited: true } : {}) })) } });
      case 'pane close': {
        const pane = args[2]!;
        state.closed.push(pane);
        if (state.closeFails) return { ok: false, missing: false, timedOut: false };
        for (const [terminal, p] of Object.entries(state.terminals)) if (p === pane) delete state.terminals[terminal];
        state.exited.delete(pane);
        return ok({ id: '1', result: {} });
      }
      case 'pane read': {
        const pane = args[2]!;
        return { ok: true, stdout: state.screen?.(pane) ?? claudeScreen(state.boxes[pane] ?? '', state.dialogs.has(pane)) };
      }
      case 'pane send-text': {
        const pane = args[2]!;
        const text = args[3]!;
        state.sent.push({ pane, text });
        state.boxes[pane] = (state.boxes[pane] ?? '') + text.replaceAll('\x1b[200~', '').replaceAll('\x1b[201~', '');
        state.afterPaste?.(pane);
        return ok({ id: '1', result: {} });
      }
      case 'pane send-keys': {
        const pane = args[2]!;
        state.keys.push({ pane, keys: args.slice(3) });
        if (state.screen?.(pane) !== undefined) {
          for (const k of args.slice(3)) state.onKey?.(pane, k);
          return ok({ id: '1', result: {} });
        }
        if (args.slice(3).includes('enter') && !state.dialogs.has(pane)) {
          const text = state.boxes[pane] ?? '';
          state.boxes[pane] = '';
          if (text) state.onEnter(pane, text);
        }
        return ok({ id: '1', result: {} });
      }
      default:
        return { ok: false, missing: false, timedOut: false };
    }
  };
  return { exec, state };
}

/** The launcher, in this process: its pane's environment, a test `execve` that starts the stub. */
async function launchHere(state: FakeHerdrState, pane: string, socket: string, id: string): Promise<void> {
  let cwd = '';
  const out = new Writable({ write: (c, _e, cb) => (state.launcherOut.push(String(c)), cb()) });
  // A pane with its own process (`paneProc`) launches as that process; the others as this one (`shellPid`'s default).
  const own = state.paneProc?.[state.launchAs ?? pane]?.shell;
  await paneLaunch({
    socket,
    id,
    env: { ...state.paneEnv, HERDR_PANE_ID: state.launchAs ?? pane },
    ...(own !== undefined ? { pid: own } : {}),
    chdir: (d) => (cwd = d),
    execve: (file, argv, env) => {
      const s = { file, argv, env, cwd, pid: own ?? process.pid };
      state.starts.push(s);
      state.stub(s);
    },
    out,
    input: Readable.from([]),
  });
}

const slug = (cwd: string) => cwd.replace(/[^A-Za-z0-9-]/g, '-');

/** What a Claude Code would write: its registry file (`<pid>.json`) naming the session. */
export function writeRegistry(configDir: string, pid: number, sessionId: string, cwd: string, status = 'busy'): void {
  mkdirSync(join(configDir, 'sessions'), { recursive: true });
  writeFileSync(join(configDir, 'sessions', `${pid}.json`), JSON.stringify({ pid, sessionId, cwd, kind: 'interactive', entrypoint: 'cli', status }));
}

/** One turn of a transcript: the prompt, an answer, its end (real-shaped lines). */
export function writeTurn(configDir: string, cwd: string, sessionId: string, prompt: string, answer: string, o: { model?: string; n?: number } = {}): string {
  const dir = join(configDir, 'projects', slug(cwd));
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${sessionId}.jsonl`);
  const k = o.n ?? 1;
  const ts = new Date().toISOString();
  const lines = [
    { type: 'user', message: { role: 'user', content: prompt }, uuid: `u-${k}`, promptId: `p-${sessionId.slice(0, 8)}-${k}`, timestamp: ts, sessionId, cwd, isSidechain: false, entrypoint: 'cli' },
    { type: 'assistant', message: { id: `msg_${k}`, role: 'assistant', model: o.model ?? 'claude-test', content: [{ type: 'text', text: answer }], stop_reason: 'end_turn', usage: { input_tokens: 3, output_tokens: 2 } }, uuid: `a-${k}`, timestamp: ts, sessionId, isSidechain: false },
    { type: 'system', subtype: 'turn_duration', durationMs: 5, uuid: `s-${k}`, timestamp: ts, sessionId, isSidechain: false },
  ];
  writeFileSync(path, lines.map((l) => JSON.stringify(l)).join('\n') + '\n', { flag: 'a' });
  return path;
}

/** The value after a flag in an argv. */
export const flag = (argv: readonly string[], f: string): string | undefined => {
  const i = argv.indexOf(f);
  return i >= 0 ? argv[i + 1] : undefined;
};
