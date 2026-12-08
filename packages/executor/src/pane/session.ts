import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { join } from 'node:path';
import {
  execCid,
  removeSessionFile,
  type Decision,
  type ExecPaneOpen,
  type HarnessAdapter,
  type HarnessCaps,
  type HarnessEvent,
  type HarnessOpenArgs,
  type HarnessSession,
  type InputRecord,
  type ObserveDeclaration,
  type RunSpec,
  type SteerResult,
} from '@agents-io/protocol';
import type { Instance, PaneSettings } from '../config.js';
import { randomId } from '../ids.js';
import { claudeSlug, defaultClaudeConfigDirs, fileKeyOf, procStat } from '../observe/discover.js';
import { answerLaunchPrompt, harnessLabel, PaneCards, type CardsPace } from '../observe/cards.js';
import { fingerprint, PaneInput, type InputPace, type InputState } from '../observe/input.js';
import { extractUnrecognizedPrompt, isFeedbackPrompt, readMenu, readScreen, SCREEN_LINES, type PaneMenu, type ScreenKind } from '../observe/screen.js';
import { herdrPane, type InputPane } from '../observe/pane.js';
import { ScreenWatch } from '../observe/watch.js';
import { agyInputLine } from '../observe/parse-agy.js';
import { ClaudeTranscriptParser, claudeInputLine } from '../observe/parse-claude.js';
import { codexInputLine } from '../observe/parse-codex.js';
import { OBSERVE_CAPS, primeClaude, type InputOption, type ObsCursor } from '../observe/session.js';
import { CLAUDE_SKIP_PREFIXES, claudeKey, JsonlTail, type TailLine } from '../observe/tail.js';
import { claudePaneCommand, PANE_PROMPT_MAX, promptOf, type PaneCommand } from './command.js';
import { holdsPid, shellReady, type NewTab, type PaneHerdr, type PaneServer } from './herdr.js';
import { launchLine, type LaunchOutcome, type LaunchServer } from './launch.js';

/*
 * A pane-hosted session (docs/design/session-placement §5.2, step 1a): an ordinary host session
 * whose executor binding runs the harness's own terminal UI in a herdr tab this executor opened,
 * read only from clients while it runs (input, cards and stop come with steps 2 and 3).
 *
 *   1. check: herdr answers and the server is there (`herdr_unavailable`, nothing created);
 *   2. tab: journal `tab` (fsync), `tab create` (own timeout, never retried), journal `tab.done`;
 *   3. shell: poll `pane process-info` until the shell is at its prompt (`pane_start_failed tab`);
 *   4. launch (at the open with `start: "now"`, else at the first `startTurn`, whose input is the
 *      initial prompt): mint the uuid and a launch id, journal `launch` (fsync: from here the uuid
 *      is excluded from the observe scan; with the shell's pid and its start time, step 1c), one
 *      `pane run` line, the launcher's report;
 *   5. bind: only a report from that pane by that pane's shell pid (it `exec`ed into the launcher);
 *   6. ready: the Claude registry file of that pid names the uuid. herdr `blocked`, or the
 *      process alive at the start timeout without it, is a startup screen: the session declares
 *      itself `starting`, opens the choiceless request, and waits while the process lives; gone
 *      before it was ready is `pane_start_failed exited`.
 *
 * Then the transcript of that uuid is read with the observe parser (observe-only §4.3); the first
 * turn its initial prompt opens is the host's turn (its receipt, with `input.consumed`; journaled as
 * a delivery so a restarted executor maps it again). Turns typed in the pane are `foreign` `o:`
 * turns. Once it is up, a later host input is typed into the pane (step 2; observe-only §5.3
 * `input.ts`: the exact-box rule, each step journaled before its bytes, the receipt from the
 * transcript); the session declares `input: "pane"` then. herdr's `blocked` opens the choiceless
 * request. When the process exits the transcript is drained, an open turn ends `ambiguous
 * process_exited`, and the session ends (the binding's closing notice says so). A pane moved to
 * another workspace gets a new pane id and keeps its terminal: herdr's `pane list` is asked for the
 * tab's terminal id (every `moveMs`), and a new id is declared again (`session.bound` with the new
 * `pane`, step 1b); a terminal herdr no longer lists (a herdr restart that kept the process) is
 * looked for by the process's pid (step 1c).
 * Cards and stop (step 3; observe-only §6, §5.7, `cards.ts`): once it is up, the declaration says
 * `answers: "screen"` and `interrupt: "keys"`; while herdr says `blocked`, a Claude Code menu read
 * stably on its screen replaces the choiceless request with a card, whose answer is pressed as the
 * menu's own keys (OV-5), and a stop of the open turn presses Escape once.
 *
 * Exit and restarts (step 1c). Every event carries its transcript cursor (`native.obs`, as an
 * observed session's, observe-only §4.6: the restart point, the events since it, the process's
 * owner key, the choiceless request and the card open then), which the executor journals. Two more
 * ways to open:
 *
 *   - follow (`PaneOpenOption.follow`): the same terminal UI again, found alive by the executor
 *     (its pid and start time; after an executor restart, or a host's reopen), or a live process
 *     another hand started in a herdr pane on the session's native id (`hand`: declared without
 *     `origin`, with a notice that it runs without agents-io's settings). No tab, no launch: the
 *     transcript is read again from the cursor with nothing sent twice, the journaled deliveries
 *     are looked for (never typed again), a card the cursor names is kept while the same menu
 *     shows. A process gone meanwhile: what it wrote is read, then it ends as an exit does.
 *   - again (`PaneOpenOption.again`): the terminal UI exited; the next `startTurn` runs steps 1-6
 *     in one new tab (journaled under that command's `cid`) with `--resume <native id>` and the
 *     turn's input as its prompt, reading the transcript from where it ends now.
 *
 * Nothing is typed into the pane but the launch line, a host input's paste and Enter, and a card's or
 * a stop's keys (#PL-9, OV-4, OV-5). Closing (§5.7) is the executor's (`pane/close.ts`): this
 * session says what a close must refuse now (`closeRefusal`: a running turn, someone typing, a
 * startup screen), stops a running turn for a forced one (the Stop path), and says how it ended
 * (`PaneHooks.ended`: an exit after it was up, or a start that failed), for the exit's grace close.
 */

/** The executor-internal open option of a pane open (the host cannot send `options`). */
export const PANE_OPTION = 'paneHost';

export const PANE_VERSION = 'pane-1';

const coded = (code: string, message: string, detail?: Record<string, unknown>) => Object.assign(new Error(message), { code, ...(detail ? { detail } : {}) });

/** What the binding journals as the start goes (HX-5 for tabs: never asked twice by one command; PL-9: at most one per open). `cid`: a start again's `startTurn` (default the open's). */
export interface PaneHooks {
  /** Before `tab create` (fsynced). */
  tab(cid?: string): void;
  tabDone(t: { server: string; tab: string; pane: string; terminal?: string; label?: string; serverId?: string; at?: number }, cid?: string): void;
  /** Before the launch line (fsynced): the uuid is excluded from the observe scan from here on. */
  launch(l: { uuid: string; server: string; pane: string; terminal?: string; pid: number; start?: number; resume?: true; launchId: string }, cid?: string): void;
  /** The launcher `exec`ed the terminal UI (not journaled: the closing notice says `exited` rather than `did not start`). */
  started?(): void;
  /** §5.7: the tab's terminal found under another pane or terminal id (a move, a herdr restart): journaled as `tab.moved`. */
  moved?(pane: string, terminal: string | undefined): void;
  /** §5.7: how the session ended by itself: `exited` once it was up (its process gone), `failed` before (its tab keeps the reason). */
  ended?(how: 'exited' | 'failed'): void;
}

/** A terminal UI to follow again (step 1c): no tab, no launch. */
export interface PaneFollow {
  /** The native id it holds (the session's). */
  nativeId: string;
  pid: number;
  /** Its start time, epoch seconds (the owner key `pid:<pid>:<start>`). */
  startSec?: number;
  server: string;
  pane: string;
  terminal?: string;
  /** Started by another hand (herdr restoring it, a person's `claude --resume`): declared without `origin`, with a notice. */
  hand?: boolean;
  /** The binding's last transcript cursor: read again from it, nothing sent twice. */
  cursor?: ObsCursor;
  /** Gone (or the pid runs something else now): what it wrote is read, then it ends as an exit does. */
  gone?: boolean;
}

export interface PaneOpenOption {
  pane: ExecPaneOpen;
  /** The driven instance the terminal UI is of. */
  instance: Instance;
  hooks: PaneHooks;
  /** How typed input's steps are journaled (step 2), and the deliveries a follow looks for again. */
  input?: InputOption;
  /** Set by a `start: "now"` open: how its start settled (`started`, or `waiting` at a startup screen). */
  started?: 'started' | 'waiting';
  /** Step 1c: follow this process again instead of opening a tab. */
  follow?: PaneFollow;
  /** Step 1c: it exited; the next `startTurn` starts it again with `--resume <nativeId>` in one new tab. */
  again?: { nativeId: string };
}

export interface PacePane {
  /** Between polls (shell, launch, ready). Default 250 ms. */
  pollMs: number;
  /** The shell wait. Default 10 s. */
  shellMs: number;
  /** The launcher's report. Default 10 s. */
  reportMs: number;
  /** herdr's agent state while it runs. Default 1 s. */
  herdrMs: number;
  /** Transcript polls while a turn runs, and idle. */
  runningMs: number;
  idleMs: number;
  /** How often the pane is looked up by its terminal id (a move). Default 4 s, herdr's own scan pace. */
  moveMs: number;
}

export interface PaneDeps {
  settings: PaneSettings;
  herdr: PaneHerdr;
  launcher: LaunchServer;
  /** This program as a command line (`node … main.js`, or the binary). */
  self: string[];
  /** The executor's environment (what the headless adapter starts from). */
  env: Readonly<Record<string, string | undefined>>;
  log?: (level: 'debug' | 'info' | 'warn' | 'error', msg: string) => void;
  pace?: Partial<PacePane>;
  /** Tests: whether a pid is there (default signal 0). */
  alive?: (pid: number) => boolean;
  /** Tests: how a close signals the process it launched (§5.7; default `process.kill`). */
  kill?: (pid: number, sig: 'SIGTERM' | 'SIGKILL') => void;
  /** A pid's start time and command line (default `ps`, `procStat`): journaled at the launch, compared at a follow (step 1c). */
  proc?: (pid: number) => { startSec: number; command: string } | undefined;
  /**
   * Who holds a native id now (step 1c's held check before a start again): live processes by their
   * registry file or argv, with their herdr pane; undefined when it could not be checked.
   * `maxAgeMs`: a scan at most this old will do (default 0: a new one, as right before a tab).
   */
  held?: (nativeId: string, o?: { maxAgeMs?: number }) => Promise<PaneHolder[] | undefined>;
  /** Tests: typed input's pace. */
  inputPace?: Partial<InputPace>;
  /** Tests: the cards' pace. */
  cardsPace?: Partial<CardsPace>;
  /**
   * The executor's session files directory (`sessionFilesDir`): where a launch with a resolved model's
   * settings file gets its private settings overlay, removed when the session ends. Absent: such a model is refused.
   */
  sessionFiles?: string;
  /** The host this runtime serves (its id): a pane's overlay is named by host and binding (a binding id is only the host's). */
  sessionFilesHost?: string;
}

/** A live process holding a native id (`PaneDeps.held`). */
export interface PaneHolder {
  pid: number;
  startSec: number;
  /** Under an agents-io process (a driven binding). */
  agentsIo: boolean;
  /** Its herdr pane, when herdr answered for it. */
  herdr?: { server: string; pane: string; terminal?: string };
  /** Where it runs, said in a refusal (`tmux`, `iTerm2`, …). */
  where: string;
}

/** Pane sessions' caps: what one session takes is declared per session (`session.bound.observe`: `input`, `answers`, `interrupt`). */
export const PANE_CAPS: HarnessCaps = { ...OBSERVE_CAPS };

/** Signal 0: is the pid there. */
export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** One harness per driven instance that may run in a pane: `open` with the `paneHost` option. */
export class PaneHarness implements HarnessAdapter {
  readonly id: string;
  private readonly sessions = new Set<PaneSession>();

  constructor(
    name: string,
    private readonly deps: PaneDeps,
  ) {
    this.id = name;
  }

  async probe(): Promise<{ version: string; caps: HarnessCaps }> {
    return { version: PANE_VERSION, caps: { ...PANE_CAPS } };
  }

  async open(args: HarnessOpenArgs): Promise<HarnessSession> {
    const opt = args.options?.[PANE_OPTION] as PaneOpenOption | undefined;
    if (!opt) throw coded('pane_unsupported', 'a pane open needs its pane', { reason: 'kind' });
    const d = this.deps;
    const pace = paceOf(d.pace);
    if (opt.follow) {
      // Step 1c: the same terminal UI (or one another hand started on its id), followed again: no tab, no launch.
      const f = opt.follow;
      const server: PaneServer = { name: f.server, isDefault: f.server === (d.settings.server ?? 'default') || f.server === 'default' };
      const s = this.track(new PaneSession({ deps: d, pace, args, opt, server, tab: { tab: '', pane: f.pane, ...(f.terminal ? { terminal: f.terminal } : {}) }, shellPid: f.pid }));
      s.follow(f);
      return s;
    }
    if (opt.again) {
      // Step 1c: it exited; the tab opens with the next `startTurn` (steps 1-3 then), never at the open.
      const want = opt.pane.server ?? d.settings.server;
      const server: PaneServer = { name: want ?? 'default', isDefault: want === undefined || want === 'default' };
      return this.track(new PaneSession({ deps: d, pace, args, opt, server, again: opt.again.nativeId }));
    }
    const { server, tab, shellPid } = await openTab(d, pace, args.cwd, opt);
    const where = paneWhere(server, tab.pane, tab);
    const s = this.track(new PaneSession({ deps: d, pace, args, opt, server, tab, shellPid }));
    if (opt.pane.start === 'now') {
      try {
        await s.launch(undefined, undefined, []);
      } catch (e) {
        // The open fails: nothing follows this session (its tab stays, as the error says).
        await s.close('the launch failed');
        throw e;
      }
      // Answered once it is up, at a startup screen, or gone (§2.2 step 8).
      const settled = await s.settled();
      if (settled === 'failed') throw coded('pane_start_failed', `the agent in ${where} exited before it was ready; the tab ended with it`, { step: 'exited', pane: tab.pane });
      opt.started = settled;
    }
    return s;
  }

  /** The live session of a binding (`sessionKey`), for a close (§5.7). */
  sessionFor(key: string): PaneSession | undefined {
    for (const s of this.sessions) if (s.key === key) return s;
    return undefined;
  }

  private track(s: PaneSession): PaneSession {
    this.sessions.add(s);
    s.ended.then(() => this.sessions.delete(s));
    return s;
  }

  async dispose(): Promise<void> {
    await Promise.all([...this.sessions].map((s) => s.close('shutdown')));
  }
}

/** Steps 1-3: herdr answers, one new tab (journaled under `cid`, never asked again), its shell at its prompt. */
async function openTab(d: PaneDeps, pace: PacePane, cwd: string, opt: PaneOpenOption, cid?: string): Promise<{ server: PaneServer; tab: NewTab; shellPid: number }> {
  // 1. Check.
  if (d.settings.herdr === 'off') throw coded('herdr_unavailable', 'herdr is off on this machine (observe.herdr: "off")', { reason: 'off' });
  const want = opt.pane.server ?? d.settings.server;
  const check = await d.herdr.check(want);
  if (!check.ok) throw coded('herdr_unavailable', `${check.message} on this machine`, { reason: check.reason, ...(want !== undefined ? { server: want } : {}) });
  const server = check.server;
  // 2. Tab: one per command, never asked again (the binding allows a start again one per open, PL-9).
  const label = (opt.pane.label || opt.instance.name).slice(0, 40);
  opt.hooks.tab(cid);
  const made = await d.herdr.tabCreate(server, { cwd, label });
  if (!made.ok) throw coded('pane_start_failed', `${made.message}; a tab may have opened on this machine: close it if it is empty`, { step: 'tab' });
  const tab = made.tab;
  opt.hooks.tabDone({ server: server.name, tab: tab.tab, pane: tab.pane, ...(tab.terminal ? { terminal: tab.terminal } : {}), label, ...(server.id !== undefined ? { serverId: server.id } : {}), at: Date.now() }, cid);
  const where = paneWhere(server, tab.pane, tab);
  // 3. Shell: at its prompt, nothing else in the foreground, before anything is typed.
  const until = Date.now() + pace.shellMs;
  for (;;) {
    const p = await d.herdr.processInfo(server, tab.pane);
    if (shellReady(p)) return { server, tab, shellPid: p.shellPid };
    if (Date.now() >= until) break;
    await sleep(pace.pollMs);
  }
  throw coded('pane_start_failed', `the new tab's shell never reached its prompt; the tab ${where} stays open: close it when you have read it`, { step: 'tab', pane: tab.pane });
}

function paceOf(p: Partial<PacePane> | undefined): PacePane {
  return { pollMs: 250, shellMs: 10_000, reportMs: 10_000, herdrMs: 1000, runningMs: 250, idleMs: 1000, moveMs: 4000, ...p };
}

/** `herdr w1:p3` (or `herdr w1:p3 (workspace › tab)` when labels are present), with server when not default. */
export function paneWhere(server: PaneServer, pane: string, place?: { workspaceLabel?: string; tabLabel?: string }): string {
  const labels = [place?.workspaceLabel, place?.tabLabel].filter(Boolean).join(' › ');
  return `herdr ${server.isDefault ? '' : `${server.name} `}${pane}${labels ? ` (${labels})` : ''}`;
}

export interface LaunchAutoContext {
  isolatedPosture?: boolean;
  permissionMode?: string;
  injectedApiKey?: boolean;
}

export type LaunchPolicyDecision = { action: 'terminal' } | { action: 'request' } | { action: 'auto'; targetOption: number };

const TRUST_YES_LABEL = /^(?:yes,?\s*(?:i trust this folder|proceed|continue)|trust and continue)\b/i;

/** Pure launch-time prompt policy (`origin: "pane"` only): decides whether a startup menu is auto-answered, surfaced as a card, or terminal-only. */
export function launchAutoPolicy(menu: PaneMenu, ctx: LaunchAutoContext): LaunchPolicyDecision {
  if (menu.promptClass === 'login') return { action: 'terminal' };
  if (menu.promptClass === 'trust') {
    const yes = menu.options.find((o) => TRUST_YES_LABEL.test(o.label) && !o.held);
    return yes ? { action: 'auto', targetOption: yes.n } : { action: 'request' };
  }
  if (menu.promptClass === 'cosmetic') {
    const pick =
      menu.options.find((o) => /^skip\b/i.test(o.label) && !o.held) ??
      menu.options.find((o) => o.n === menu.cursor && !o.held) ??
      menu.options.find((o) => o.n === 1 && !o.held);
    return pick ? { action: 'auto', targetOption: pick.n } : { action: 'request' };
  }
  if (menu.promptClass === 'bypass_warning') {
    const accept = !ctx.isolatedPosture && ctx.permissionMode === 'bypassPermissions' ? menu.options.find((o) => /^yes,?\s*i accept\b/i.test(o.label) && !o.held) : undefined;
    return accept ? { action: 'auto', targetOption: accept.n } : { action: 'request' };
  }
  if (menu.promptClass === 'api_key') {
    const yes = ctx.injectedApiKey === true ? menu.options.find((o) => /^yes\b/i.test(o.label) && !o.held) : undefined;
    return yes ? { action: 'auto', targetOption: yes.n } : { action: 'request' };
  }
  return { action: 'request' };
}

interface SessionOptions {
  deps: PaneDeps;
  pace: PacePane;
  args: HarnessOpenArgs;
  opt: PaneOpenOption;
  server: PaneServer;
  /** The tab: absent for a start again before its `startTurn` opened one. */
  tab?: { tab: string; pane: string; terminal?: string; workspaceLabel?: string; tabLabel?: string };
  shellPid?: number;
  /** Step 1c: the native id a start again resumes. */
  again?: string;
}

type Phase = 'pending' | 'launching' | 'starting' | 'ready' | 'ended';

export class PaneSession implements HarnessSession {
  readonly events: AsyncIterable<HarnessEvent>;
  readonly ended: Promise<void>;
  private endedResolve!: () => void;
  private readonly queue: HarnessEvent[] = [];
  private waiter: (() => void) | undefined;
  private done = false;
  private closing = false;
  private wake: (() => void) | undefined;

  private phase: Phase = 'pending';
  private launchId: string | undefined;
  private uuid: string | undefined;
  private pid: number | undefined;
  private command: PaneCommand | undefined;
  /** Its private settings overlay (a resolved model's settings file): the terminal UI reads it at its start and again later; removed when this session ends. */
  private settingsFile: string | undefined;

  get activeSettingsFile(): string | undefined {
    return this.settingsFile;
  }
  /** The host's turn whose input is the initial prompt, until the transcript's first turn takes its id (its receipt). */
  private hostTurn: { turnId: string; mapped?: string; done?: boolean } | undefined;
  private parser: ClaudeTranscriptParser | undefined;
  private tail: JsonlTail | undefined;
  private waiting = false;
  private blockedCount = 0;
  private declared = '';
  private reportedModel: string | undefined;
  /** The tab (absent before a start again opened one), its shell pid, its pane id now (a move gives a new one), its terminal. */
  private tab: { tab: string; pane: string; terminal?: string; workspaceLabel?: string; tabLabel?: string } | undefined;
  private shellPid: number | undefined;
  private paneId: string;
  private terminal: string | undefined;
  private workspaceLabel: string | undefined;
  private tabLabel: string | undefined;
  private server: PaneServer;
  private where: string;
  private readonly configDirs: string[];
  private readonly realCwd: string;
  /** Resolves when the start settles: up, at a startup screen, or gone before it was ready. */
  private readonly settledP: Promise<'started' | 'waiting' | 'failed'>;
  private settle!: (s: 'started' | 'waiting' | 'failed') => void;
  /** Which terminal UI screen grammar this session reads (`claude-code`, `agy`, or `codex`). */
  private readonly kind: ScreenKind;
  /** Launch-prompt fingerprints already auto-answered (`origin: "pane"`), so stale reads never retry the same prompt. */
  private readonly autoAnsweredFps = new Set<string>();
  /** Typed input (step 2) and the receipts that make a native turn the host's (the first message's too). */
  private readonly input: PaneInput;
  /** Menus as cards and stop (step 3). */
  private readonly cards: PaneCards;
  /** Shared screen-card polling and choiceless blocked-request state. */
  private readonly watch: ScreenWatch;
  /** herdr's last word on the agent: `blocked` (a menu may show). */
  private herdrBlocked = false;
  /** Step 1c: the native id a start again resumes (`--resume`), until its `startTurn` launches it. */
  private again: string | undefined;
  /** Step 1c: followed again (no launch), and how. */
  private followed: PaneFollow | undefined;
  /** The process's owner key (`pid:<pid>:<start>`), in the cursor. */
  private owner: string | undefined;
  /** The cursor of the next event (observe-only §4.6): the restart point and how many events came since it. */
  private fileKey: string | undefined;
  private turnStart = 0;
  private n = 0;
  /** A follow drops every event at or below its cursor. */
  private skipTo: { turnStart: number; n: number } | undefined;
  /** Step 1c: the pane is asked whether it shows the process at the next move check (a follow's first; typed input found it without). */
  private recheck = false;
  /** Where the transcript is read from once found: its start for a first launch, its end at a start again. */
  private readFrom: number | 'end' = 0;

  constructor(private readonly o: SessionOptions) {
    this.ended = new Promise((r) => (this.endedResolve = r));
    this.settledP = new Promise((r) => (this.settle = r));
    void this.ended.then(() => this.settle('failed'));
    this.events = { [Symbol.asyncIterator]: () => this.stream() };
    this.tab = o.tab;
    this.shellPid = o.shellPid;
    this.server = o.server;
    this.paneId = o.tab?.pane ?? '';
    this.terminal = o.tab?.terminal;
    this.workspaceLabel = o.tab?.workspaceLabel;
    this.tabLabel = o.tab?.tabLabel;
    this.where = o.tab ? paneWhere(o.server, o.tab.pane, o.tab) : 'a new herdr tab';
    this.again = o.again;
    if (o.again !== undefined) this.uuid = o.again;
    let real = o.args.cwd;
    try {
      real = realpathSync(o.args.cwd);
    } catch {}
    this.realCwd = real;
    this.configDirs = [];
    this.kind = o.opt.instance.kind === 'agy' ? 'agy' : o.opt.instance.kind === 'codex' ? 'codex' : 'claude-code';
    const port = o.opt.input;
    // It must still hold the terminal UI this session launched: its process, its tab's terminal under this pane id (PL-9).
    const paneHandle = (): InputPane | undefined =>
      port && this.tab ? herdrPane(o.deps.herdr, this.server, () => this.paneId, { alive: () => this.isAlive(), terminal: () => this.terminal, pid: () => this.pid, lost: () => void (this.recheck = true), place: () => ({ workspaceLabel: this.workspaceLabel, tabLabel: this.tabLabel }) }) : undefined;
    // Typed input only once it is up (ready); cards also work on a non-trust startup screen.
    const paneNow = (): InputPane | undefined => (this.phase === 'ready' ? paneHandle() : undefined);
    this.input = new PaneInput({
      kind: this.kind,
      inputLine: this.kind === 'agy' ? agyInputLine : this.kind === 'codex' ? codexInputLine : claudeInputLine,
      pane: paneNow,
      step: (st) => port!.step(st),
      emit: (events) => this.signal(events),
      nativeId: () => this.uuid,
      ...(o.deps.log ? { log: (level, msg) => o.deps.log!(level, `pane ${this.where}: ${msg}`) } : {}),
      ...(o.deps.inputPace ? { pace: o.deps.inputPace } : {}),
    });
    this.cards = new PaneCards({
      kind: this.kind,
      pane: () => (this.takesCards() ? paneHandle() : undefined),
      key: port?.key ? (cid, key) => port.key!(cid, key) : undefined,
      emit: (events) => this.signal(events),
      base: () => `m:${this.uuid ?? 'pane'}`,
      turn: () => (this.parser?.turnOpen ? this.parser.turnId : undefined),
      cwd: () => this.realCwd,
      mark: () => this.parser?.toolResults,
      ...(port?.keyed ? { keyed: (cid: string) => port.keyed!(cid) } : {}),
      beforeOpen: () => this.watch.beforeOpen(),
      ...(o.deps.log ? { log: (level, msg) => o.deps.log!(level, `pane ${this.where}: ${msg}`) } : {}),
      ...(o.deps.cardsPace ? { pace: o.deps.cardsPace } : {}),
    });
    this.watch = new ScreenWatch({
      kind: this.kind,
      cards: this.cards,
      takesCards: () => this.takesCards(),
      hasPane: () => paneHandle() !== undefined && (this.phase === 'ready' || (this.phase === 'starting' && this.waiting)),
      turnId: () => (this.hostTurn && !this.hostTurn.done ? this.hostTurn.turnId : (this.input.hostOf(this.parser?.turnId) ?? this.parser?.turnId)),
      where: () => this.where,
      mintBase: () => {
        this.blockedCount += 1;
        return `b:${this.uuid}:${this.launchId ?? this.owner ?? 'f'}:${this.blockedCount}`;
      },
      emit: (events) => this.signal(events),
      ...(o.deps.cardsPace?.readEveryMs !== undefined ? { idleWatchMs: Math.max(o.deps.cardsPace.readEveryMs * 2, 20) } : {}),
    });
  }

  /** The binding (`sessionKey`). */
  get key(): string {
    return this.o.args.sessionKey;
  }

  /**
   * §5.7: what a close must refuse now, or undefined. A launch under way cannot meet a close (both
   * run on the binding's command order: the close waits for the open or message that launches);
   * should one, it is a turn starting (`session_busy` unless `force`). A startup screen (a
   * sign-in, a trust question: someone may be answering it) is `input_pending` unless `force`. Once
   * up: a running turn (its transcript, typed input under way, a card or the choiceless request, the
   * registry's `busy`) is `session_busy`; `force` presses Stop first (Escape after a read, OV-5,
   * journaled under `cid`) and waits up to `stopMs` for the turn to end. Then, unless `force`, one
   * read of the screen: only an empty input box passes (`working` is busy; text, a dialog, a screen
   * that cannot be read is `input_pending`).
   */
  async closeRefusal(force: boolean, cid: string, stopMs = 15_000): Promise<{ code: 'session_busy' | 'input_pending'; message: string } | undefined> {
    const where = this.where;
    // Not reached through the command order (above); never taken as idle.
    if (this.phase === 'launching') return force ? undefined : { code: 'session_busy', message: `the agent in ${where} is starting with a message; stop it, or close with --force` };
    if (this.phase === 'starting' && this.waiting) return force ? undefined : { code: 'input_pending', message: `${where} shows a startup screen (someone may be answering it there); close with --force to end it anyway` };
    if (this.phase !== 'ready') return undefined;
    const busy = () => !this.done && (this.parser?.turnOpen === true || this.input.busy || this.cards.busy || this.cards.card !== undefined || this.watch.blocked !== undefined || this.registry()?.status === 'busy');
    if (busy()) {
      if (!force) return { code: 'session_busy', message: `a turn is running in ${where}; stop it, or close with --force` };
      if (this.parser?.turnOpen || this.cards.card !== undefined) await this.cards.interrupt(cid).catch(() => false);
      const until = Date.now() + stopMs;
      while (busy() && Date.now() < until) await sleep(this.o.pace.pollMs);
      return busy() ? { code: 'session_busy', message: `the turn running in ${where} did not stop within ${Math.round(stopMs / 1000)} s; nothing was ended` } : undefined;
    }
    if (force) return undefined;
    const text = await this.o.deps.herdr.read(this.server, this.paneId);
    const sc = text === undefined ? ({ kind: 'unknown' } as const) : readScreen(this.kind, text);
    if (sc.kind === 'idle' && sc.box === '') return undefined;
    if (sc.kind === 'working') return { code: 'session_busy', message: `a turn is running in ${where}; stop it, or close with --force` };
    const what = sc.kind === 'idle' ? 'there is text in its input box' : sc.kind === 'dialog' ? 'a dialog is open there' : 'its screen could not be read';
    return { code: 'input_pending', message: `someone may be typing in ${where} (${what}); close with --force to discard it` };
  }

  /** §5.7: its transcript has not grown for `ms` (a forced close's SIGKILL waits for that). */
  transcriptQuiet(ms = 2000): boolean {
    const size = this.transcriptSize();
    if (size !== this.lastSize.size) this.lastSize = { size, at: Date.now() };
    return Date.now() - this.lastSize.at >= ms;
  }
  private lastSize = { size: -1, at: 0 };

  /** The pane, in `ObservePane`'s shape (none before a start again opened its tab). */
  pane(): { mux: 'herdr'; server: string; id: string } | undefined {
    return this.tab ? { mux: 'herdr', server: this.server.name, id: this.paneId } : undefined;
  }

  /** `started` once the terminal UI is up, `waiting` at a startup screen, `pending` before its launch (or while it starts). */
  startState(): 'started' | 'waiting' | 'pending' {
    return this.phase === 'ready' ? 'started' : this.phase === 'starting' && this.waiting ? 'waiting' : 'pending';
  }

  /** How the start settled (after `launch`): `started`, `waiting`, or `failed` (gone before it was ready, or closed). */
  settled(): Promise<'started' | 'waiting' | 'failed'> {
    return this.settledP;
  }

  nativeId(): string | undefined {
    return this.uuid;
  }

  /** Step 1c: a start again whose `startTurn` has not launched it yet. */
  get startsAgain(): boolean {
    return this.again !== undefined && this.phase === 'pending';
  }

  async startTurn(turnId: string, inputs: InputRecord[], _run?: RunSpec): Promise<void> {
    if (this.phase === 'pending') {
      const where = this.tab ? this.where : 'a herdr tab';
      // The first message is the terminal UI's initial prompt: text only, and some text (nothing is dropped unsaid).
      const other = inputs.flatMap((i) => i.content).find((c) => c.type !== 'text');
      if (other) throw coded('input_unavailable', `the first message of an agent in a herdr tab is text only (this one has ${other.type === 'image' ? 'an image' : other.type === 'audio' ? 'an audio file' : other.type === 'event' ? 'an event' : `a ${other.type}`}); nothing was started in ${where}: send it as text, the next message starts it`);
      const prompt = promptOf(inputs);
      if (prompt === undefined) throw coded('input_unavailable', `the first message of an agent in a herdr tab needs text; nothing was started in ${where}: the next message starts it`);
      if (Buffer.byteLength(prompt) > PANE_PROMPT_MAX) throw coded('pane_start_failed', `the first message is longer than ${PANE_PROMPT_MAX / 1024} KiB; nothing was started in ${where}: send a shorter one, the next message starts it`, { step: 'launch', ...(this.tab ? { pane: this.tab.pane } : {}) });
      if (!this.tab) {
        // Step 1c: started again in one new tab, under this command's cid (a copy of it never asks for a second).
        const opened = await openTab(this.o.deps, this.o.pace, this.o.args.cwd, this.o.opt, execCid.startTurn(turnId));
        this.tab = opened.tab;
        this.server = opened.server;
        this.shellPid = opened.shellPid;
        this.paneId = opened.tab.pane;
        this.terminal = opened.tab.terminal;
        this.workspaceLabel = opened.tab.workspaceLabel;
        this.tabLabel = opened.tab.tabLabel;
        this.where = paneWhere(opened.server, opened.tab.pane, opened.tab);
      }
      await this.launch(turnId, prompt, inputs.map((i) => i.inputId));
      return;
    }
    if (this.phase === 'launching' || (this.phase === 'starting' && this.waiting)) throw coded('input_unavailable', `answer the screen in ${this.where} first`);
    if (this.phase === 'starting') {
      // Said again with `session.state idle` once it is up and its box is empty.
      this.input.armReady();
      throw coded('agent_blocked', `${this.where}: it is still starting`);
    }
    if (this.phase !== 'ready' || !this.o.opt.input) throw coded('input_unavailable', `read only: type in ${this.where}`);
    // Step 2: typed into the pane (observe-only §5.3); the receipt is looked for after what the transcript holds now.
    this.openTail();
    this.drain();
    await this.input.start(turnId, inputs, this.tail?.offset ?? 0);
    this.wake?.();
  }

  async steer(_inputs: InputRecord[], _expectedTurnId: string): Promise<SteerResult> {
    return 'not_steerable';
  }

  /** Stop (step 3): only the turn its transcript has open (PR-3), Escape once after a read that shows it working or its card's menu. */
  async interrupt(turnId: string): Promise<void> {
    const native = this.parser?.turnOpen ? this.parser.turnId : undefined;
    if (native === undefined || (this.input.hostOf(native) ?? native) !== turnId) return;
    // Nothing to stop on its screen: said, so a Stop that pressed nothing is not taken for one that did.
    if (!(await this.cards.interrupt(`i:${turnId}`))) this.signal([notice(`Stop was not pressed: ${this.where} shows neither a running turn nor its card's menu; stop it in its terminal`)]);
  }

  /** Cards and stop here: once up (or at a startup screen), keys journaled, and a host that takes them (`InputOption.cards`: its `welcome` lists `respond`). */
  private takesCards(): boolean {
    return (this.phase === 'ready' || (this.phase === 'starting' && this.waiting)) && this.o.opt.input?.key !== undefined && this.o.opt.input.cards?.() === true;
  }

  /** A card's answer as the menu's keys (step 3, OV-5); a choiceless request has nothing to press. */
  async respond(requestId: string, decision: Decision): Promise<void> {
    await this.cards.respond(requestId, decision);
  }

  /** The host stopped following it: the terminal UI and its tab stay as they are (they are the person's now). */
  async close(_reason: string): Promise<void> {
    this.closing = true;
    this.input.close();
    this.cards.close();
    // A launch still waiting for its launcher is called off: a launcher that reports later is refused, nothing starts in a tab nobody follows.
    if (this.launchId !== undefined && this.phase === 'launching') this.o.deps.launcher.cancel(this.launchId, 'the executor stopped following this session');
    this.wake?.();
    this.finish();
    await this.ended;
  }

  /**
   * Steps 4 and 5: the launch line, then the launcher's report from that pane's shell pid. Resolves
   * once the harness was `exec`ed (the ready check goes on in the background); throws
   * `pane_start_failed` (`launch`) otherwise. `turnId`: the host's turn whose input is `prompt` (its inputs `inputIds`).
   */
  async launch(turnId: string | undefined, prompt: string | undefined, inputIds: string[]): Promise<void> {
    const { deps: d, opt, args } = this.o;
    const tab = this.tab!;
    const server = this.server;
    const shellPid = this.shellPid!;
    this.phase = 'launching';
    // A start again resumes the session's native id (step 1c); a first launch mints one.
    const resume = this.again;
    const uuid = resume ?? randomUUID();
    const launchId = randomId('l');
    let command: PaneCommand;
    try {
      command = claudePaneCommand(opt.instance, { uuid, ...(resume !== undefined ? { resume: true } : {}), run: args.run, ...(args.instructions !== undefined ? { instructions: args.instructions } : {}), ...(args.disallowedTools ? { disallowedTools: args.disallowedTools } : {}), ...(args.isolatedPosture !== undefined ? { isolatedPosture: args.isolatedPosture } : {}), ...(prompt !== undefined ? { prompt } : {}), ...(args.env ? { modelEnv: args.env } : {}), ...(args.unsetEnv ? { modelUnset: args.unsetEnv } : {}), ...(args.launchArgs ? { modelLaunchArgs: args.launchArgs } : {}), sessionFiles: { dir: d.sessionFiles, session: args.sessionKey, ...(d.sessionFilesHost !== undefined ? { host: d.sessionFilesHost } : {}) } }, d.env);
      this.keepSettingsFile(command.settingsFile);
    } catch (e) {
      this.phase = 'pending';
      const err = e as Error;
      throw Object.assign(err, { message: `${err.message}; nothing was started in ${this.where}: the next message tries again`, detail: { step: 'launch', pane: tab.pane } });
    }
    if (this.closing) throw coded('pane_start_failed', `the executor stopped following this session before its launch; nothing was started in ${this.where}`, { step: 'launch', pane: tab.pane });
    for (const dir of [command.env.CLAUDE_CONFIG_DIR, ...(d.settings.claudeConfigDirs ?? defaultClaudeConfigDirs(command.env))]) if (dir && !this.configDirs.includes(dir)) this.configDirs.push(dir);
    // A start again reads the transcript from where it ends now: its first new turn is this message's.
    const from = resume !== undefined ? this.transcriptSize() : 0;
    // The shell's start time (step 1c): with its pid, how a restarted executor knows the same process again.
    const startSec = (d.proc ?? defaultProc)(shellPid)?.startSec;
    // The pid the launcher and then the terminal UI keep (the shell's): with the uuid, how the observe scan knows it (§5.2 step 4).
    opt.hooks.launch({ uuid, server: server.name, pane: tab.pane, ...(tab.terminal ? { terminal: tab.terminal } : {}), pid: shellPid, ...(startSec !== undefined ? { start: startSec } : {}), ...(resume !== undefined ? { resume: true as const } : {}), launchId }, turnId !== undefined && resume !== undefined ? execCid.startTurn(turnId) : undefined);
    this.uuid = uuid;
    this.again = undefined;
    this.command = command;
    this.launchId = launchId;
    this.readFrom = from;
    if (startSec !== undefined) this.owner = `pid:${shellPid}:${startSec}`;
    const fail = (why: string): never => {
      // The session ends here: the binding closes (`did not start`), its harness slot is free, and a later input is not taken as if it ran.
      this.finish();
      throw coded('pane_start_failed', `${why}; the tab ${this.where} stays open: close it when you have read it. ${resume !== undefined ? 'The next message tries again in a new tab' : 'This session cannot start again: create a new one'}`, { step: 'launch', pane: tab.pane });
    };
    // The first message as a delivery (journaled before the launch line): a restarted executor that follows this process maps its turn again (step 1c).
    if (turnId !== undefined && prompt !== undefined && opt.input) {
      try {
        opt.input.step({ step: 'intent', turnId, fp: fingerprint(prompt), offset: from, inputIds, nativeId: uuid });
        opt.input.step({ step: 'entered', turnId, n: 1 });
      } catch (e) {
        d.launcher.cancel(launchId, 'the executor is stopping');
        fail(e instanceof Error ? e.message : String(e));
      }
    }
    const outcome = new Promise<LaunchOutcome>((done) =>
      d.launcher.expect(launchId, {
        ttlMs: this.o.pace.reportMs,
        accept: (r) => {
          // Bound by explicit id (step 5): the root pane of this tab, the shell herdr reported for it.
          if (r.pane !== tab.pane) return { ok: false, reason: `the launcher runs in pane ${r.pane ?? '(none)'}, not ${tab.pane}` };
          if (r.pid !== shellPid) return { ok: false, reason: `the launcher is pid ${r.pid}, not the shell ${shellPid} of ${tab.pane}` };
          return { ok: true, plan: { argv: command.argv, env: command.env, unset: command.unset, cwd: this.realCwd } };
        },
        done,
      }),
    );
    if (!(await d.herdr.paneRun(server, tab.pane, launchLine(d.self, d.launcher.path, launchId)))) {
      d.launcher.cancel(launchId, 'herdr did not take the launch line');
      fail(`herdr did not take the launch line in ${this.where}`);
    }
    const r = await outcome;
    if (!r.ok) fail(r.reason);
    if (this.closing || this.done) fail('the executor stopped following this session while it launched (the agent may run there, unfollowed)');
    const report = (r as { ok: true; report: { pid: number } }).report;
    this.pid = report.pid;
    opt.hooks.started?.();
    // The host's turn is the one whose text is the initial prompt (none: the first turn typed in the pane is the person's).
    if (turnId !== undefined && prompt !== undefined) {
      this.hostTurn = { turnId };
      this.input.expectFirst(turnId, inputIds);
    }
    this.phase = 'starting';
    d.log?.('info', `pane ${this.where}: ${opt.instance.name} started on session ${uuid}${resume !== undefined ? ' again (--resume)' : ''} (pid ${report.pid})`);
    void this.run().catch((e: unknown) => {
      d.log?.('error', `pane ${this.where}: ${e instanceof Error ? e.stack : String(e)}`);
      this.finish();
    });
  }

  /**
   * Step 1c: follow a terminal UI again (no tab, no launch): its process, its pane, the transcript
   * from the cursor (nothing sent twice), the deliveries the journal holds (looked for, never typed
   * again), the card and the choiceless request the cursor names.
   */
  follow(f: PaneFollow): void {
    const { deps: d, opt, args } = this.o;
    this.followed = f;
    this.recheck = true;
    this.uuid = f.nativeId;
    this.pid = f.pid;
    if (f.startSec !== undefined) this.owner = `pid:${f.pid}:${f.startSec}`;
    this.phase = 'starting';
    let env: Record<string, string> = {};
    try {
      env = claudePaneCommand(opt.instance, { uuid: f.nativeId, run: args.run, ...(args.env ? { modelEnv: args.env } : {}), ...(args.unsetEnv ? { modelUnset: args.unsetEnv } : {}) }, d.env).env;
    } catch {}
    // Its settings overlay written again (a restarted executor removed the last one at its start): the terminal UI reads it again later.
    if (args.launchArgs?.length) {
      try {
        const c = claudePaneCommand(opt.instance, { uuid: f.nativeId, run: args.run, ...(args.isolatedPosture !== undefined ? { isolatedPosture: args.isolatedPosture } : {}), ...(args.env ? { modelEnv: args.env } : {}), ...(args.unsetEnv ? { modelUnset: args.unsetEnv } : {}), modelLaunchArgs: args.launchArgs, sessionFiles: { dir: d.sessionFiles, session: args.sessionKey, ...(d.sessionFilesHost !== undefined ? { host: d.sessionFilesHost } : {}) } }, d.env);
        this.keepSettingsFile(c.settingsFile);
      } catch (e) {
        d.log?.('warn', `pane ${this.where}: its settings overlay was not written again (the terminal UI keeps what it read at its start): ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    for (const dir of [env.CLAUDE_CONFIG_DIR ?? opt.instance.env.CLAUDE_CONFIG_DIR, ...(d.settings.claudeConfigDirs ?? defaultClaudeConfigDirs(env))]) if (dir && !this.configDirs.includes(dir)) this.configDirs.push(dir);
    const c = f.cursor && f.cursor.nativeId === f.nativeId ? f.cursor : undefined;
    if (c?.blocked) this.watch.restore(c.blocked);
    if (c?.card) this.cards.restore(c.card);
    this.readFrom = 'end';
    d.log?.('info', `pane ${this.where}: following ${f.hand ? 'a terminal UI started by another hand' : 'its terminal UI'} on session ${f.nativeId} again (pid ${f.pid})`);
    void this.run().catch((e: unknown) => {
      d.log?.('error', `pane ${this.where}: ${e instanceof Error ? e.stack : String(e)}`);
      this.finish();
    });
  }

  // ---- the stream ----

  private push(e: HarnessEvent): void {
    if (this.done) return;
    this.queue.push(e);
    const w = this.waiter;
    this.waiter = undefined;
    w?.();
  }

  /** The settings overlay of its terminal UI (the previous one removed); one written after this session ended is removed at once. */
  private keepSettingsFile(file: string | undefined): void {
    if (file === this.settingsFile) return;
    removeSessionFile(this.settingsFile);
    this.settingsFile = this.done ? (removeSessionFile(file), undefined) : file;
  }

  private finish(): void {
    if (this.done) return;
    removeSessionFile(this.settingsFile);
    this.settingsFile = undefined;
    this.done = true;
    this.phase = 'ended';
    this.endedResolve();
    const w = this.waiter;
    this.waiter = undefined;
    w?.();
  }

  private async *stream(): AsyncGenerator<HarnessEvent> {
    for (;;) {
      const e = this.queue.shift();
      if (e) {
        yield e;
        continue;
      }
      if (this.done) return;
      await new Promise<void>((r) => (this.waiter = r));
    }
  }

  /** An event with the cursor it came from (observe-only §4.6, step 1c); one at or below a follow's cursor is dropped. */
  private out(e: HarnessEvent, cursor: { turnStart: number; n: number } = { turnStart: this.turnStart, n: this.n }): void {
    if (this.skipTo) {
      if (cursor.turnStart === this.skipTo.turnStart && cursor.n <= this.skipTo.n) return;
      this.skipTo = undefined;
    }
    if (this.fileKey === undefined || this.uuid === undefined) return this.track(e);
    const prior = e.native as Record<string, unknown> | undefined;
    const obs: ObsCursor = {
      nativeId: this.uuid,
      fileKey: this.fileKey,
      turnStart: cursor.turnStart,
      n: cursor.n,
      ...(this.owner ? { owner: this.owner } : {}),
      ...(this.watch.blocked ? { blocked: { requestId: this.watch.blocked.requestId, ...(this.watch.blocked.turnId ? { turnId: this.watch.blocked.turnId } : {}) } } : {}),
      ...(this.cards.card ? { card: this.cards.card } : {}),
    };
    this.track({ ...e, native: { ...(prior && typeof prior === 'object' ? prior : {}), obs } });
  }

  /** Events no line gave: between turns the restart point moves past what was read; within one it stays at the turn's start. */
  private signal(events: HarnessEvent[]): void {
    if (!events.length) return;
    if (!this.parser?.turnOpen) {
      this.turnStart = this.tail?.offset ?? this.turnStart;
      this.n = 0;
    }
    for (const e of events) this.out(this.input.rewrite(e));
  }

  /** Events of one transcript line: the cursor restarts at a line read between turns and at the line that opens a turn. */
  private line(l: TailLine): void {
    const parser = this.parser!;
    if (!parser.turnOpen) {
      this.turnStart = l.offset;
      this.n = 0;
    }
    // The receipts (observe-only §5.3 step 6): the first message's turn, a typed input's turn.
    for (const e of this.input.lineEvents(l.value, l.offset, parser.line(l.value))) {
      if (e.body.t === 'turn.started') {
        this.turnStart = l.offset;
        this.n = 0;
      }
      this.n += 1;
      this.out(e, { turnStart: this.turnStart, n: this.n });
    }
    this.reportModel();
  }

  // ---- declaration ----

  private declaration(): ObserveDeclaration {
    const input = this.phase === 'ready' && this.o.opt.input !== undefined;
    const keys = this.takesCards();
    const extra = this.command?.note ? ` (${this.command.note})` : '';
    const hand = this.followed?.hand === true;
    const why = hand ? ` (running without agents-io's settings: model, environment)` : extra;
    const pane = this.pane();
    return {
      input: input ? 'pane' : 'none',
      answers: keys ? 'screen' : 'none',
      interrupt: input && keys ? 'keys' : 'none',
      fidelity: 'transcript',
      where: this.where,
      ...(pane ? { pane } : {}),
      // Started by agents-io in its tab; one another hand started says no origin (step 1c).
      ...(hand ? {} : { origin: 'pane' as const }),
      ...(this.waiting && this.phase !== 'ready' ? { starting: true, note: `answer the screen in ${this.where} first` } : { note: input ? `messages are typed into ${this.where}${why}` : `type in ${this.where}${why}` }),
    };
  }

  /** `session.bound` with the declaration, when it changed. */
  private bound(): void {
    const observe = this.declaration();
    const text = JSON.stringify(observe);
    if (text === this.declared) return;
    this.declared = text;
    this.signal([{ ts: Date.now(), level: 'primary', audience: 'status', durability: 'durable', body: { t: 'session.bound', nativeId: this.uuid!, observe } }]);
  }

  // ---- the loop ----

  private async pause(ms: number): Promise<void> {
    await new Promise<void>((done) => {
      const timer = setTimeout(done, ms);
      this.wake = () => (clearTimeout(timer), done());
    });
    this.wake = undefined;
  }

  private isAlive(): boolean {
    if (this.followed?.gone) return false;
    return this.pid !== undefined && (this.o.deps.alive ?? alive)(this.pid);
  }

  /** The registry file of the pane's process: whether it names the uuid, and its status. */
  private registry(): { ours: boolean; status?: string } | undefined {
    for (const dir of this.configDirs) {
      const path = join(dir, 'sessions', `${this.pid}.json`);
      let raw: Record<string, unknown>;
      try {
        raw = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
      } catch {
        continue;
      }
      return { ours: raw.sessionId === this.uuid, ...(typeof raw.status === 'string' ? { status: raw.status } : {}) };
    }
    return undefined;
  }

  /** The uuid's transcript, once Claude Code wrote it. */
  private transcript(): string | undefined {
    const name = `${this.uuid}.jsonl`;
    const slugs = [...new Set([this.o.args.cwd, this.realCwd].map(claudeSlug))];
    for (const dir of this.configDirs) {
      for (const s of slugs) {
        const p = join(dir, 'projects', s, name);
        if (existsSync(p)) return p;
      }
      let names: string[] = [];
      try {
        names = readdirSync(join(dir, 'projects'));
      } catch {}
      for (const s of names) {
        const p = join(dir, 'projects', s, name);
        try {
          if (statSync(p).isFile()) return p;
        } catch {}
      }
    }
    return undefined;
  }

  /** The transcript's size now (0 when there is none yet). */
  private transcriptSize(): number {
    const p = this.transcript();
    try {
      return p ? statSync(p).size : 0;
    } catch {
      return 0;
    }
  }

  /**
   * Open the transcript's tail once it exists: from its start (a first launch), from where it ended
   * at a start again, or (a follow) from the cursor's restart point with the parser primed and every
   * event up to the cursor dropped; a follow without a usable cursor reads on from its end.
   */
  private openTail(): boolean {
    if (this.tail) return true;
    const path = this.transcript();
    if (!path) return false;
    const fileKey = fileKeyOf(this.uuid!, path);
    this.fileKey = fileKey;
    this.parser = new ClaudeTranscriptParser({ fileKey, cwd: this.realCwd });
    const c = this.followed?.cursor;
    let from: number;
    if (this.followed && c && c.nativeId === this.uuid && c.fileKey === fileKey) {
      from = c.turnStart;
      this.skipTo = { turnStart: c.turnStart, n: c.n };
    } else if (this.readFrom === 'end') {
      from = this.sizeOf(path);
    } else from = Math.min(this.readFrom, this.sizeOf(path));
    if (from > 0) primeClaude(this.parser, path, from);
    // What the primed lines said of the model is not said again.
    this.reportedModel = this.parser.modelId;
    this.turnStart = from;
    this.n = 0;
    this.tail = new JsonlTail(path, { skipPrefixes: CLAUDE_SKIP_PREFIXES, keyOf: claudeKey, log: (m) => this.o.deps.log?.('debug', `pane ${this.where}: ${m}`) }, from);
    if (this.followed) {
      // Deliveries an earlier process journaled: their receipts are looked for in what is read again (§5.4); a follow's replay is read at once, past it nothing is dropped.
      const resume = this.o.opt.input?.resume;
      if (resume?.length) this.input.resume(resume as InputState[]);
      this.drain();
      this.skipTo = undefined;
    }
    return true;
  }

  private sizeOf(path: string): number {
    try {
      return statSync(path).size;
    } catch {
      return 0;
    }
  }

  private async run(): Promise<void> {
    const { pace, deps } = this.o;
    const startedAt = Date.now();
    let lastHerdr = 0;
    let lastMove = Date.now();
    const f = this.followed;
    if (f) {
      // A follow: up already when its registry names the id, or it wrote the transcript before (a /clear or a startup screen does not hold it back).
      if (this.registry()?.ours || this.transcript() !== undefined) this.phase = 'ready';
      if (f.hand) this.signal([notice(`following ${this.where}, where Claude Code runs on this session's conversation without agents-io's settings (model, environment); after it exits, the next message starts it again in a new tab`)]);
      // Its pane now: by terminal, else by its process (a herdr restart that kept it).
      await this.followMove();
    }
    // Step 6: ready only when the registry names our uuid AND a fresh screen read shows no menu or dialog.
    // For sessions agents-io itself launched (`origin: "pane"`, not hand-followed), auto-answer only
    // policy-implied launch prompts; surface every other startup prompt after `this.bound()`.
    const port = this.o.opt.input;
    const launchCtx: LaunchAutoContext = {
      isolatedPosture: this.o.args.isolatedPosture,
      ...(this.command?.permissionMode !== undefined ? { permissionMode: this.command.permissionMode } : {}),
      ...(this.command?.injectedApiKey !== undefined ? { injectedApiKey: this.command.injectedApiKey } : {}),
    };
    const startupPane = herdrPane(deps.herdr, this.server, () => this.paneId, {
      alive: () => this.isAlive(),
      terminal: () => this.terminal,
      pid: () => this.pid,
      lost: () => void (this.recheck = true),
      place: () => ({ workspaceLabel: this.workspaceLabel, tabLabel: this.tabLabel }),
    });
    const startupTitle = `${harnessLabel(this.kind)} is waiting at a startup screen in its terminal`;
    const startupText = (lines?: string) => (lines ? `${lines}\n\nAnswer it in its terminal, ${this.where}.` : `Answer it in its terminal, ${this.where}.`);

    let lastScreen: string | undefined;
    let lastMenu: PaneMenu | undefined;
    let lastDialog = false;

    while (!this.closing && !this.done && this.phase !== 'ready') {
      if (!this.isAlive()) {
        this.exitedBeforeReady();
        this.o.opt.hooks.ended?.('failed');
        return this.finish();
      }
      const ours = this.registry()?.ours === true;
      const dueHerdr = Date.now() - lastHerdr >= pace.herdrMs;
      const needLaunchCheck = !this.followed && this.waiting && !this.cards.card && !this.cards.hasCandidate && !this.cards.isAnswering;
      if (ours || dueHerdr || needLaunchCheck) {
        if (dueHerdr) {
          lastHerdr = Date.now();
          this.herdrBlocked = (await deps.herdr.agentStatus(this.server, this.paneId)) === 'blocked';
        }
        lastScreen = await deps.herdr.read(this.server, this.paneId, SCREEN_LINES);
        if (this.closing || this.done) break;
        lastMenu = lastScreen !== undefined ? readMenu(this.kind, lastScreen, { cwd: this.realCwd }) : undefined;
        lastDialog = lastScreen !== undefined && readScreen(this.kind, lastScreen).kind === 'dialog';
        if (ours && lastScreen !== undefined && lastMenu === undefined && !lastDialog && !this.cards.isAnswering) break;
      }
      if (!this.followed && lastMenu && port?.key && this.tab && !this.cards.isAnswering && this.cards.card?.fp !== lastMenu.fp) {
        const policy = launchAutoPolicy(lastMenu, launchCtx);
        if (policy.action === 'auto' && !this.autoAnsweredFps.has(lastMenu.fp)) {
          this.autoAnsweredFps.add(lastMenu.fp);
          const cid = `l:${this.uuid ?? 'pane'}:${lastMenu.promptClass ?? 'launch'}:${lastMenu.fp}`;
          if (!port.keyed?.(cid)) {
            const res = await answerLaunchPrompt({
              pane: startupPane,
              kind: this.kind,
              key: (c, k) => port.key!(c, k),
              cid,
              expectedFp: lastMenu.fp,
              targetOption: policy.targetOption,
              cwd: this.realCwd,
              closed: () => this.closing || this.done,
            });
            if (res === 'answered') {
              deps.log?.('info', `pane ${this.where}: auto-answered ${lastMenu.promptClass ?? 'launch'} prompt at launch`);
              lastScreen = undefined;
              lastMenu = undefined;
              lastDialog = false;
              lastHerdr = 0;
              await this.pause(pace.pollMs);
              continue;
            }
          }
        }
      }
      const timedOut = Date.now() - startedAt >= deps.settings.startTimeoutMs;
      const isFeedback = lastScreen !== undefined && isFeedbackPrompt(this.kind, lastScreen);
      if (!isFeedback && (lastMenu !== undefined || lastDialog || this.herdrBlocked || timedOut)) {
        if (!this.waiting) this.waiting = true;
      }
      if (this.waiting) {
        this.bound();
        await this.watch.poll(true, this.herdrBlocked, { sync: false });
        if ((!lastMenu || !this.takesCards()) && !this.cards.busy) {
          const lines = this.cards.unrecognizedText ?? (lastScreen !== undefined ? extractUnrecognizedPrompt(this.kind, lastScreen) : undefined);
          this.watch.sync(this.herdrBlocked || lastDialog || timedOut || (lastMenu !== undefined && !this.takesCards()), {
            immediate: timedOut || !this.takesCards(),
            ...(lines ? { lines } : {}),
            title: startupTitle,
            text: startupText(lines),
          });
        }
        if (this.watch.blocked !== undefined || this.cards.card !== undefined) this.settle('waiting');
      }
      await this.pause(pace.pollMs);
    }
    if (this.closing || this.done) return;
    this.phase = 'ready';
    // A choiceless request a follow's cursor names stays open while herdr says blocked (resolved below when it does not).
    if (!f) {
      this.watch.resolve();
      this.cards.drop();
    }
    this.openTail();
    this.bound();
    this.settle('started');
    // The transcript: a first launch reads it from its start (the whole conversation is this session's).
    while (!this.closing && !this.done) {
      this.openTail();
      this.drain();
      const live = this.isAlive();
      if (!live) {
        this.drain();
        this.watch.resolve();
        this.cards.drop();
        this.signal(this.parser?.end('process_exited') ?? []);
        this.endHostTurn();
        this.input.exited(this.where);
        this.o.opt.hooks.ended?.('exited');
        break;
      }
      if (this.registry()?.status === 'idle') {
        this.signal(this.parser?.idle() ?? []);
        this.input.idle();
      }
      // The host's features may change with its link (cards: `welcome`): declared again when they do.
      this.bound();
      await this.input.poll();
      if (Date.now() - lastHerdr >= pace.herdrMs) {
        lastHerdr = Date.now();
        this.herdrBlocked = (await deps.herdr.agentStatus(this.server, this.paneId)) === 'blocked';
      }
      const activeTurn = this.parser?.turnOpen === true || this.input.busy || this.registry()?.status === 'busy';
      await this.watch.poll(activeTurn, this.herdrBlocked);
      if (Date.now() - lastMove >= pace.moveMs) {
        lastMove = Date.now();
        await this.followMove();
      }
      await this.pause(this.parser?.turnOpen || this.input.busy ? pace.runningMs : pace.idleMs);
    }
    this.finish();
  }

  /**
   * A move (step 1b; observe-only §3.4's "pane moved" row): the tab's terminal under another pane id
   * is the same pane, declared again with its new id (`session.bound`, so placement and every
   * client follow it). Step 1c: a terminal under another pane id, or every terminal while a check is
   * due (a follow's first, or typed input found the pane without the process), counts only when that
   * pane's `process-info` shows the process (a herdr restart reuses terminal ids); a terminal herdr
   * answers without, or under a pane without the process, is looked for by the process's pid and
   * taken with its new terminal. herdr not answering, or the process in no pane it lists, changes
   * nothing: the process decides when the session ends (and typed input checks the pane holds it, PL-9).
   */
  private async followMove(): Promise<void> {
    if (!this.tab) return;
    const herdr = this.o.deps.herdr;
    const recheck = this.recheck;
    let now: string | undefined;
    let terminal = this.terminal;
    let workspaceLabel = this.workspaceLabel;
    let tabLabel = this.tabLabel;
    if (terminal !== undefined) {
      const t = await herdr.terminalPane(this.server, terminal);
      if (!t.answered) return;
      now = t.pane;
      if (now !== undefined) {
        workspaceLabel = t.workspaceLabel;
        tabLabel = t.tabLabel;
      }
      if (now !== undefined && this.pid !== undefined && (now !== this.paneId || recheck)) {
        const info = await herdr.processInfo(this.server, now);
        if (!info) return;
        // That terminal id names another process's pane now: not ours.
        if (!holdsPid(info, this.pid)) now = undefined;
      }
    } else {
      // No terminal id to go by: the pane is asked only while a check is due.
      if (!recheck || this.pid === undefined) return;
      const info = await herdr.processInfo(this.server, this.paneId);
      if (!info) return;
      if (holdsPid(info, this.pid)) return void (this.recheck = false);
    }
    this.recheck = false;
    if (now === undefined && this.pid !== undefined && this.isAlive()) {
      const byPid = await herdr.paneOfPid(this.server, this.pid);
      if (byPid) {
        now = byPid.pane;
        terminal = byPid.terminal;
        workspaceLabel = byPid.workspaceLabel;
        tabLabel = byPid.tabLabel;
      }
    }
    if (now === undefined || (now === this.paneId && terminal === this.terminal && workspaceLabel === this.workspaceLabel && tabLabel === this.tabLabel)) return;
    const nextWhere = paneWhere(this.server, now, { workspaceLabel, tabLabel });
    this.o.deps.log?.('info', `pane ${this.where}: now ${now}${terminal !== undefined ? ` (terminal ${terminal})` : ''}`);
    // A start of this session's own (not one another hand started): its tab record follows (§5.7).
    if (!this.followed?.hand && (now !== this.paneId || terminal !== this.terminal)) this.o.opt.hooks.moved?.(now, terminal);
    this.paneId = now;
    this.terminal = terminal;
    this.workspaceLabel = workspaceLabel;
    this.tabLabel = tabLabel;
    this.where = nextWhere;
    this.bound();
  }

  private drain(): void {
    if (!this.tail || !this.parser) return;
    for (;;) {
      const r = this.tail.poll();
      if (r.rewritten === 'lost') {
        // Rewritten under it: read again from the start with a fresh parser (ids are deterministic; what was sent is not sent twice by the host's fence).
        this.parser = new ClaudeTranscriptParser({ fileKey: fileKeyOf(this.uuid!, this.tail.path), cwd: this.realCwd });
        this.tail.reset(0);
        this.turnStart = 0;
        this.n = 0;
        continue;
      }
      for (const l of r.lines) this.line(l);
      if (!r.lines.length) return;
    }
  }

  /** What the terminal UI runs, from its main-thread assistant lines (`placement.modelId`): `session.ready` when it changes. */
  private reportModel(): void {
    const model = this.parser?.modelId;
    if (model === undefined || model === this.reportedModel) return;
    this.reportedModel = model;
    this.out({ ts: Date.now(), level: 'debug', audience: 'internal', durability: 'durable', body: { t: 'session.ready', nativeId: this.uuid!, model } });
  }

  /** Push one event, noting the first message's turn: mapped (its `turn.started`), ended (its `turn.completed`). */
  private track(e: HarnessEvent): void {
    const h = this.hostTurn;
    if (h && !h.done && e.turnId === h.turnId) {
      if (e.body.t === 'turn.started') h.mapped = h.turnId;
      if (e.body.t === 'turn.completed') h.done = true;
    }
    this.push(e);
  }

  /** The host's turn never reached the transcript: it ends here, so the host is not left waiting. */
  private endHostTurn(): void {
    const h = this.hostTurn;
    if (!h || h.done || h.mapped !== undefined) return;
    h.done = true;
    this.signal([{ ts: Date.now(), turnId: h.turnId, level: 'primary', audience: 'status', durability: 'durable', body: { t: 'turn.completed', turnId: h.turnId, status: 'ambiguous', error: { code: 'process_exited', retryable: false, message: `the agent in ${this.where} exited before it took the message` } } }]);
  }

  /** Gone before it was ready: `pane_start_failed exited`, on the host's turn when there is one. */
  private exitedBeforeReady(): void {
    this.cards.drop();
    this.watch.resolve();
    const message = `the agent in ${this.where} exited before it was ready; the tab ended with it`;
    const h = this.hostTurn;
    if (h && !h.done) {
      h.done = true;
      this.signal([{ ts: Date.now(), turnId: h.turnId, level: 'primary', audience: 'status', durability: 'durable', body: { t: 'turn.completed', turnId: h.turnId, status: 'failed', error: { code: 'pane_start_failed', retryable: false, message } } }]);
    }
  }
}

const notice = (message: string): HarnessEvent => ({ ts: Date.now(), level: 'primary', audience: 'status', durability: 'durable', body: { t: 'notice', code: 'other', message } });

/** `ps` of one pid. */
const defaultProc = procStat;
