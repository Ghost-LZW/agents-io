import { randomUUID } from 'node:crypto';
import { AgyTranscriptParser } from '../observe/parse-agy.js';
import { CodexTranscriptParser, codexLaunchDigest } from '../observe/parse-codex.js';
import { existsSync, lstatSync, realpathSync, rmSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import {
  execCid,
  UNTITLED_TAB,
  sessionTabLabel,
  mergePaneStartupPolicy,
  removeSessionFile,
  type Decision,
  type ExecPaneOpen,
  type HarnessAdapter,
  type HarnessCaps,
  type HarnessEvent,
  type HarnessOpenArgs,
  type HarnessSession,
  type InputRecord,
  type MediaBlock,
  type ObserveDeclaration,
  type PaneStartupPolicy,
  type RunSpec,
  type SteerResult,
} from '@agents-io/protocol';
import type { ExecutorBlobClient } from '../blobs.js';
import type { Instance, PaneSettings } from '../config.js';
import { randomId } from '../ids.js';
import { expandHome } from '../paths.js';
import { shortenHome } from '../query.js';
import { fileKeyOf, ownersMatch, procStat } from '../observe/discover.js';
import { answerLaunchPrompt, harnessLabel, PaneCards, textNamesDir, type CardsPace } from '../observe/cards.js';
import {
  attachDirOf,
  attachmentStager,
  ensureAttachDir,
  fingerprint,
  PaneInput,
  renderInputWithAttachments,
  STAGED_KINDS,
  type InputPace,
  type InputState,
} from '../observe/input.js';
import { isFeedbackPrompt, promptQuestion, readMenu, readScreen, SCREEN_LINES, TYPES_WHILE_WORKING, type PaneMenu, type ScreenKind } from '../observe/screen.js';
import { herdrPane, type InputPane } from '../observe/pane.js';
import { SubagentWatch } from '../observe/subagents.js';
import { ScreenWatch } from '../observe/watch.js';
import { ConversationCheck, endConversation, type ConversationEnd } from '../observe/conversation.js';
import { claudeContinuedIn, claudeInputLine, ClaudeTranscriptParser, onceKey } from '../observe/parse-claude.js';
import { OBSERVE_CAPS, primeClaude, resolveReopenStart, restoreCodexQuestions, type InputOption, type ObsCursor } from '../observe/session.js';
import { findOpening, JsonlTail, scanContinuationFile, type TailLine } from '../observe/tail.js';
import { PANE_PROMPT_MAX, type PaneCommand } from './command.js';
import { declaredPaneCaps, paneDriverFor, type PaneDriver, type PaneProcessProof, type TranscriptParser } from './drivers.js';
import { holdsPid, shellReady, type NewTab, type PaneHerdr, type PaneServer } from './herdr.js';
import { launchLine, type LaunchOutcome, type LaunchServer } from './launch.js';
import { claudeTitle, codexTitle } from './native-title.js';

/*
 * A pane-hosted session (docs/design/session-placement §5.2, docs/design/pane-kinds): an ordinary
 * host session whose executor binding runs the harness's own terminal UI in a herdr tab this
 * executor opened, driven via its `PaneDriver`.
 *
 *   1. check: herdr answers and the server is there (`herdr_unavailable`, nothing created);
 *   2. tab: journal `tab` (fsync), `tab create` (own timeout, never retried), journal `tab.done`;
 *   3. shell: poll `pane process-info` until the shell is at its prompt (`pane_start_failed tab`);
 *   4. launch (at the open with `start: "now"`, else at the first `startTurn`, whose input is the
 *      initial prompt): create per-session `<sessionFiles>/attachments/<bid>/`, mint uuid when
 *      `driver.preassignsId`, journal `launch` (fsync), one `pane run` line, launcher's report;
 *   5. bind: only a report from that pane by that pane's shell pid (it `exec`ed into the launcher);
 *   6. ready: `driver.proveProcess` confirms identity (or `start: "now"` reaches an idle box for
 *      `preassignsId: false` kinds). Startup prompts follow `launchAutoPolicy` / `ScreenWatch`.
 *
 * Once up, transcripts are tailed through the driver's parser with `ObsCursor` tracking, typed
 * inputs go through `PaneInput` (staging attachments by copy `0600` into `<attachmentsDir>`), and
 * pre-turn `model` / `effort` / `mode` changes are typed as `driver.controlCommands` by the same
 * `PaneInput` (`applyRun`), as for an observed terminal: whoever started it, the terminal is one kind.
 *
 * A session is one conversation, as a followed terminal's is (decision 68): `driver.proveProcess`
 * says the id the process holds now, and `observe/conversation.ts` decides and ends for both kinds.
 * Once the tab's process proves another conversation (a `/clear`, a `/resume`), this session reads
 * what the old transcript holds and ends (`PaneHooks.ended` `switched`); the process and its tab are
 * the new conversation's from then on.
 */

/** The executor-internal open option of a pane open (the host cannot send `options`). */
export const PANE_OPTION = 'paneHost';

export const PANE_VERSION = 'pane-1';

const SENT_CAP = 16_384;

const coded = (code: string, message: string, detail?: Record<string, unknown>) =>
  Object.assign(new Error(message), { code, ...(detail ? { detail } : {}) });

/** What the binding journals as the start goes (HX-5 for tabs: never asked twice by one command; PL-9: at most one per open). `cid`: a start again's `startTurn` (default the open's). */
export interface PaneHooks {
  /** Before `tab create` (fsynced). */
  tab(cid?: string): void;
  tabDone(t: { server: string; tab: string; pane: string; terminal?: string; label?: string; labelId?: string; serverId?: string; at?: number }, cid?: string): void;
  labelId?(server: string, pane: string, terminal?: string): string | undefined;
  /** Before the launch line (fsynced): excluded from the observe scan from here on. */
  launch(l: { uuid?: string; server: string; pane: string; terminal?: string; pid: number; start?: number; resume?: true; launchId: string }, cid?: string): void;
  /** Post-launch discovery of native id (`preassignsId: false` kinds). */
  nativeId?(nativeId: string): void;
  /** Live non-replay `foreign` turn seen in the terminal (`tab.human`). */
  humanTyped?(): void;
  /** The launcher `exec`ed the terminal UI (not journaled: the closing notice says `exited` rather than `did not start`). */
  started?(): void;
  /** §5.7: the tab's terminal found under another pane or terminal id (a move, a herdr restart): journaled as `tab.moved`. */
  moved?(pane: string, terminal: string | undefined): void;
  /**
   * §5.7: how the session ended by itself: `exited` once it was up (its process gone), `failed` before
   * (its tab keeps the reason); `switched` / `unbound` its terminal left this conversation (a `/clear`,
   * a `/resume`; decision 68, `observe/conversation.ts`): the process runs on, another conversation's.
   */
  ended?(how: PaneEndHow, info?: { transcriptPath?: string; hadOpenTurn?: boolean; newNativeId?: string }): void;
}

/** How a pane session ended by itself (`PaneHooks.ended`). */
export type PaneEndHow = 'exited' | 'failed' | ConversationEnd['kind'];

/** A terminal UI to follow again (step 1c): no tab, no launch. */
export interface PaneFollow {
  /** The native id it holds (the session's), optional if unproved at restart. */
  nativeId?: string;
  pid: number;
  /** Its start time, epoch seconds (the owner key `pid:<pid>:<start>`). */
  startSec?: number;
  server: string;
  pane: string;
  terminal?: string;
  /** Started by another hand (herdr restoring it, a person's `--resume`): declared without `origin`, with a notice. */
  hand?: boolean;
  /** Whether a person previously typed directly in the terminal tab. */
  humanTyped?: boolean;
  /** The binding's last transcript cursor: read again from it, nothing sent twice. */
  cursor?: ObsCursor;
  /** Gone (or the pid runs something else now): what it wrote is read, then it ends as an exit does. */
  gone?: boolean;
}

export interface PaneOpenOption {
  claudeHome?: string;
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
  /**
   * A first tab that continues a conversation another provider's session held (`open.resume`): its first
   * launch is `--resume <nativeId>` (not a new id), with the same steps as any first launch.
   */
  resume?: string;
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
  /** The executor's environment (what the headless adapter starts from). */
  env: Readonly<Record<string, string | undefined>>;
  log?: (level: 'debug' | 'info' | 'warn' | 'error', msg: string) => void;
  pace?: Partial<PacePane>;
  /** Tests: whether a pid is there (default signal 0). */
  alive?: (pid: number) => boolean;
  /** Tests: how a close signals the process it launched (§5.7; default `process.kill`). */
  kill?: (pid: number, sig: 'SIGTERM' | 'SIGKILL') => void;
  /** Tests: the live children of a pid (a person's shell after a retire ended its agent; default `ps`, `procChildren`). */
  children?: (pid: number) => Promise<number[] | undefined>;
  /** A pid's start time and command line (default `ps`, `procStat`): journaled at the launch, compared at a follow (step 1c). */
  proc?: (pid: number) => { startSec: number; command: string } | undefined | Promise<{ startSec: number; command: string } | undefined>;
  /**
   * Who holds a native id now (step 1c's held check before a start again): live processes by their
   * registry file or argv, with their herdr pane; undefined when it could not be checked.
   * `maxAgeMs`: a scan at most this old will do (default 0: a new one, as right before a tab).
   */
  held?: (nativeId: string, o?: { maxAgeMs?: number; kind?: string }) => Promise<PaneHolder[] | undefined>;
  /** Tests: typed input's pace. */
  inputPace?: Partial<InputPace>;
  /** Tests: the cards' pace. */
  cardsPace?: Partial<CardsPace>;
  /**
   * The executor's session files directory (`sessionFilesDir`): where a launch with a resolved model's
   * settings file gets its private settings overlay, and `<sessionFiles>/attachments/<bid>/` lives.
   */
  sessionFiles?: string;
  /** The host this runtime serves (its id): a pane's overlay is named by host and binding (a binding id is only the host's). */
  sessionFilesHost?: string;
  /** Pull-based blob client for staging image/file/audio attachments. */
  blobs?: ExecutorBlobClient;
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
    const driver = paneDriverFor(opt.instance.kind);
    if (!driver) throw coded('pane_unsupported', `${opt.instance.kind} cannot run in a pane`, { reason: 'kind', kind: opt.instance.kind });
    const sup = driver.supports(opt.instance);
    if (!sup.ok) throw coded('pane_unsupported', sup.reason, { reason: 'kind', kind: opt.instance.kind });
    const d = this.deps;
    const pace = paceOf(d.pace);
    if (opt.follow) {
      // Step 1c: the same terminal UI (or one another hand started on its id), followed again: no tab, no launch.
      const f = opt.follow;
      const server: PaneServer = { name: f.server, isDefault: f.server === 'default' };
      const s = this.track(new PaneSession({ deps: d, pace, driver, args, opt, server, tab: { tab: '', pane: f.pane, ...(f.terminal ? { terminal: f.terminal } : {}) }, shellPid: f.pid }));
      s.follow(f);
      return s;
    }
    if (opt.again) {
      // Step 1c: it exited; the tab opens with the next `startTurn` (steps 1-3 then), never at the open.
      const want = opt.pane.server ?? d.settings.server;
      const server: PaneServer = { name: want ?? 'default', isDefault: want === undefined || want === 'default' };
      return this.track(new PaneSession({ deps: d, pace, driver, args, opt, server, again: opt.again.nativeId }));
    }
    const exeCheck = driver.checkExecutable(opt.instance, d.env, args.cwd, {
      ...(args.env ? { env: args.env } : {}),
      ...(args.unsetEnv ? { unsetEnv: args.unsetEnv } : {}),
    });
    if (!exeCheck.ok) {
      throw coded('pane_start_failed', exeCheck.reason, { step: 'launch', reason: 'program_missing' });
    }
    const { server, tab, shellPid } = await openTab(d, pace, args.cwd, opt);
    const where = paneWhere(server, tab.pane, tab);
    const s = this.track(new PaneSession({ deps: d, pace, driver, args, opt, server, tab, shellPid }));
    if (opt.pane.start === 'now') {
      try {
        await s.launch(undefined, undefined, [], []);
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
  const managedServer = opt.pane.managed === true && typeof opt.pane.server === 'string' && opt.pane.server !== '';
  const check = await d.herdr.check(want, 'open', managedServer);
  if (!check.ok) throw coded('herdr_unavailable', `${check.message} on this machine`, { reason: check.reason, ...(want !== undefined ? { server: want } : {}) });
  const server = check.server;
  // 2. Tab: one per command, never asked again (the binding allows a start again one per open, PL-9).
  const label = sessionTabLabel(opt.pane.label ?? '') ?? UNTITLED_TAB;
  opt.hooks.tab(cid);
  const made = await d.herdr.tabCreate(server, { cwd, label });
  if (!made.ok) throw coded('pane_start_failed', `${made.message}; a tab may have opened on this machine: close it if it is empty`, { step: 'tab' });
  const tab = made.tab;
  const managed = opt.pane.label === undefined && tab.tab && tab.terminal && (!tab.tabLabel || tab.tabLabel === label);
  opt.hooks.tabDone({
    server: server.name, tab: tab.tab, pane: tab.pane, ...(tab.terminal ? { terminal: tab.terminal } : {}), label,
    ...(managed ? { labelId: randomUUID() } : {}),
    ...(server.id !== undefined ? { serverId: server.id } : {}), at: Date.now(),
  }, cid);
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
  kind?: ScreenKind;
  isolatedPosture?: boolean;
  permissionMode?: string;
  injectedApiKey?: boolean;
  /** Working directory of the pane session (matched against `policy.trustRoots`). */
  cwd?: string;
  /** Executor-created per-session attachments directory passed via `--add-dir`. */
  attachmentsDir?: string;
  /** Executor's session-files root directory (bounds `attachmentsDir` realpath verification). */
  sessionFilesDir?: string;
  /** Directories explicitly passed via `--add-dir` on the launch command line (guards against mid-session `/add-dir` during startup). */
  launchAddDirs?: readonly string[];
  /** Composed machine + agent startup prompt policy (default: auto-answer folder trust unless restricted). */
  policy?: PaneStartupPolicy;
}

export type LaunchPolicyDecision = { action: 'terminal' } | { action: 'request' } | { action: 'auto'; targetOption: number };

const TRUST_YES_LABEL = /^(?:yes,?\s*(?:i trust this folder|proceed|continue)|trust and continue)\.?$/i;
const ADD_DIR_YES_LABEL = /^yes,?\s*(?:add it|i trust this directory|proceed|continue)\.?$/i;

/**
 * Resolve `p` to its canonical real path, peeling only truly nonexistent (`ENOENT`) trailing
 * segments. Fails closed (`undefined`) on broken symlinks, symlink loops (`ELOOP`), or unreadable
 * paths (`EACCES`) so they can never masquerade as paths inside a trusted root.
 */
function canonicalDir(p: string): string | undefined {
  const abs = resolve(expandHome(p));
  let cur = abs;
  const tail: string[] = [];
  for (;;) {
    try {
      const real = realpathSync(cur);
      return tail.length ? join(real, ...tail) : real;
    } catch {
      try {
        // `cur` exists (e.g. broken symlink or unreadable target) — fail closed.
        lstatSync(cur);
        return undefined;
      } catch (lsErr) {
        if ((lsErr as NodeJS.ErrnoException).code !== 'ENOENT') return undefined;
      }
      const parent = dirname(cur);
      if (parent === cur) return abs;
      tail.unshift(basename(cur));
      cur = parent;
    }
  }
}

function stripTrailingSlashes(p: string): string {
  const trimmed = p.replace(/\/+$/, '');
  return trimmed || '/';
}

function hasDotSegments(p: string): boolean {
  return p.split('/').some((seg) => seg === '.' || seg === '..');
}

/** Verify no path component from `child` up to (exclusively) `ancestor` is a symlink. */
function noSymlinkComponentsUnder(child: string, ancestor: string): boolean {
  const prefix = ancestor.endsWith(sep) ? ancestor : ancestor + sep;
  if (!child.startsWith(prefix)) return false;
  let cur = child;
  while (cur !== ancestor) {
    const st = lstatSync(cur);
    if (!st.isDirectory() || st.isSymbolicLink()) return false;
    const parent = dirname(cur);
    if (parent === cur) return false;
    cur = parent;
  }
  return true;
}

/**
 * True iff `namedDir` and `attachmentsDir` both exist as real (non-symlink) directories, resolve
 * to the exact same real path without `.`/`..` or external intermediate symlinks, and (when
 * `sessionFilesDir` is given) live strictly inside the real `sessionFilesDir` tree with no
 * symlinked intermediate components inside `sessionFilesDir`.
 */
export function isOwnAttachmentsDir(
  namedDir: string | undefined,
  attachmentsDir: string | undefined,
  sessionFilesDir?: string,
): boolean {
  if (!namedDir || !attachmentsDir) return false;
  const expNamed = expandHome(namedDir.trim());
  const expAttach = expandHome(attachmentsDir.trim());
  if (!isAbsolute(expNamed) || !isAbsolute(expAttach)) return false;
  if (hasDotSegments(expNamed) || hasDotSegments(expAttach)) return false;
  const cleanNamed = stripTrailingSlashes(expNamed);
  const cleanAttach = stripTrailingSlashes(expAttach);
  try {
    const stNamed = lstatSync(cleanNamed);
    const stAttach = lstatSync(cleanAttach);
    if (!stNamed.isDirectory() || stNamed.isSymbolicLink()) return false;
    if (!stAttach.isDirectory() || stAttach.isSymbolicLink()) return false;
    const realNamed = realpathSync(cleanNamed);
    const realAttach = realpathSync(cleanAttach);
    if (realNamed !== realAttach) return false;
    // Allow logical path matching `attachmentsDir` or its realpath (e.g. macOS `/var` -> `/private/var`),
    // but reject external intermediate symlinks pointing into `attachments`.
    if (cleanNamed !== cleanAttach && cleanNamed !== realAttach) return false;
    if (sessionFilesDir !== undefined) {
      const expState = expandHome(sessionFilesDir.trim());
      if (!isAbsolute(expState) || hasDotSegments(expState)) return false;
      const cleanState = stripTrailingSlashes(expState);
      const realState = realpathSync(cleanState);
      const prefix = realState.endsWith(sep) ? realState : realState + sep;
      if (!realAttach.startsWith(prefix)) return false;
      const anchor = cleanAttach.startsWith(cleanState === sep ? sep : cleanState + sep)
        ? cleanState
        : cleanAttach.startsWith(prefix)
          ? realState
          : undefined;
      if (!anchor || !noSymlinkComponentsUnder(cleanAttach, anchor)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/** True iff `cwd` is equal to or strictly inside one of `roots` (after `~` expansion and realpath). */
export function isTrustedDir(cwd: string | undefined, roots: readonly string[] | undefined): boolean {
  if (!cwd || !roots?.length) return false;
  const expCwd = expandHome(cwd.trim());
  if (!isAbsolute(expCwd)) return false;
  const realCwd = canonicalDir(expCwd);
  if (realCwd === undefined) return false;
  for (const root of roots) {
    if (!root) continue;
    const expRoot = expandHome(root.trim());
    if (!isAbsolute(expRoot)) continue;
    const realRoot = canonicalDir(expRoot);
    if (realRoot === undefined) continue;
    const prefix = realRoot.endsWith(sep) ? realRoot : realRoot + sep;
    if (realCwd === realRoot || realCwd.startsWith(prefix)) return true;
  }
  return false;
}

function matchesLaunchAddDir(namedDir: string, launchAddDirs: readonly string[]): boolean {
  const expNamed = expandHome(namedDir.trim());
  if (!isAbsolute(expNamed)) return false;
  const realNamed = canonicalDir(expNamed);
  if (realNamed === undefined) return false;
  for (const dir of launchAddDirs) {
    if (!dir) continue;
    const expDir = expandHome(dir.trim());
    if (!isAbsolute(expDir)) continue;
    const realDir = canonicalDir(expDir);
    if (realDir !== undefined && realDir === realNamed) return true;
  }
  return false;
}

/**
 * Pure launch-time prompt policy (`origin: "pane"` only): decides whether a startup menu is
 * auto-answered, surfaced as a request card, or terminal-only.
 * Outside non-bypass Codex, folder trust is auto-answered by default and under `trust: 'auto'`, asked under `trust: 'ask'`,
 * and when `trust` is unset with `trustRoots` given, auto-answered inside those roots and asked
 * outside (falling back to a request whenever no non-held "yes" option is found).
 * Add-directory trust is auto-answered at launch only for directories passed via `--add-dir` when
 * `trust !== 'ask'` and either the named directory resolves to this session's executor-created
 * attachments directory (exact real-path match inside the state directory) or another launch
 * `--add-dir` directory is allowed by `trust: 'auto'` or `trustRoots`.
 */
export function launchAutoPolicy(menu: PaneMenu, ctx: LaunchAutoContext): LaunchPolicyDecision {
  if (menu.promptClass === 'login') return { action: 'terminal' };
  const policy = ctx.policy;
  if (menu.promptClass === 'trust') {
    // Codex persists trust for the project. Ordinary profiles choose it on the card.
    if (ctx.kind === 'codex' && ctx.permissionMode !== 'bypass') return { action: 'request' };
    if (policy?.trust === 'ask') return { action: 'request' };
    const allowed = policy?.trust === 'auto' || policy?.trustRoots === undefined || isTrustedDir(ctx.cwd, policy.trustRoots);
    if (!allowed) return { action: 'request' };
    const yes = menu.options.find((o) => TRUST_YES_LABEL.test(o.label) && !o.held);
    return yes ? { action: 'auto', targetOption: yes.n } : { action: 'request' };
  }
  if (menu.promptClass === 'add_dir') {
    if (policy?.trust === 'ask') return { action: 'request' };
    if (!menu.trustDir) return { action: 'request' };
    const isOwnAttach = isOwnAttachmentsDir(menu.trustDir, ctx.attachmentsDir, ctx.sessionFilesDir);
    if (!isOwnAttach) {
      if (ctx.launchAddDirs !== undefined && !matchesLaunchAddDir(menu.trustDir, ctx.launchAddDirs)) return { action: 'request' };
      const allowed = policy?.trust === 'auto' || isTrustedDir(menu.trustDir, policy?.trustRoots);
      if (!allowed) return { action: 'request' };
    }
    const yes = menu.options.find((o) => ADD_DIR_YES_LABEL.test(o.label) && !o.held);
    return yes ? { action: 'auto', targetOption: yes.n } : { action: 'request' };
  }
  if (menu.promptClass === 'cosmetic') {
    if (policy?.cosmetic === 'ask') return { action: 'request' };
    const pick =
      menu.options.find((o) => /^skip\b/i.test(o.label) && !o.held) ??
      menu.options.find((o) => o.n === menu.cursor && !o.held) ??
      menu.options.find((o) => o.n === 1 && !o.held);
    return pick ? { action: 'auto', targetOption: pick.n } : { action: 'request' };
  }
  if (menu.promptClass === 'bypass_warning') {
    if (policy?.bypassWarning === 'ask') return { action: 'request' };
    const accept = !ctx.isolatedPosture && ctx.permissionMode === 'bypassPermissions' ? menu.options.find((o) => /^yes,?\s*i accept\b/i.test(o.label) && !o.held) : undefined;
    return accept ? { action: 'auto', targetOption: accept.n } : { action: 'request' };
  }
  if (menu.promptClass === 'hooks') {
    // Codex's "Hooks need review": the hooks of the harness's own home (agents-io trusts its own and herdr's when it
    // installs them; this is any other). The owner's policy: trusted at launch unless `hooks: "ask"`.
    if (policy?.hooks === 'ask') return { action: 'request' };
    const all = menu.options.find((o) => /^trust all\b/i.test(o.label) && !o.held);
    return all ? { action: 'auto', targetOption: all.n } : { action: 'request' };
  }
  if (menu.promptClass === 'api_key') {
    if (policy?.apiKey === 'ask') return { action: 'request' };
    const yes = ctx.injectedApiKey === true ? menu.options.find((o) => /^yes\b/i.test(o.label) && !o.held) : undefined;
    return yes ? { action: 'auto', targetOption: yes.n } : { action: 'request' };
  }
  return { action: 'request' };
}

interface SessionOptions {
  deps: PaneDeps;
  pace: PacePane;
  driver: PaneDriver;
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
  private startSec: number | undefined;
  /** Only for a newly launched UI with no native id yet. Never applied to an explicit resume. */
  private firstLaunch?: { sinceMs: number; promptDigest?: string };
  private command: PaneCommand | undefined;
  /** Its private settings overlay (a resolved model's settings file): the terminal UI reads it at its start and again later; removed when this session ends. */
  private settingsFile: string | undefined;
  private attachDir: string | undefined;
  private keepAttachOnClose = false;

  get activeSettingsFile(): string | undefined {
    return this.settingsFile;
  }

  get activeAttachDir(): string | undefined {
    return this.attachDir;
  }

  get isHumanTyped(): boolean {
    return this.humanTyped;
  }

  get lastActivity(): number {
    return this.lastActivityAt;
  }

  get hasOpenTurn(): boolean {
    return (
      this.phase === 'launching' ||
      this.phase === 'starting' ||
      this.parser?.turnOpen === true ||
      this.input.busy ||
      this.cards.isAnswering ||
      this.cards.card !== undefined ||
      this.watch.blocked !== undefined ||
      this.lastStatus === 'busy'
    );
  }

  /** The host's turn whose input is the initial prompt, until the transcript's first turn takes its id (its receipt). */
  private hostTurn: { turnId: string; mapped?: string; done?: boolean } | undefined;
  private parser: TranscriptParser | undefined;
  private reader: ReturnType<PaneDriver['createTranscriptReader']> | undefined;
  private tail: JsonlTail | undefined;
  private waiting = false;
  private blockedCount = 0;
  private declared = '';
  private declaredNativeId = '';
  private reportedModel: string | undefined;
  private titleCandidate?: ReturnType<typeof claudeTitle>;
  private titleSettled = false;
  private titleChecked = false;
  private lastStatus: 'busy' | 'idle' | undefined;
  private provedTranscriptPath: string | undefined;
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
  private readonly driver: PaneDriver;
  /** Which terminal UI screen grammar this session reads (`claude-code`, `agy`, or `codex`). */
  private readonly kind: ScreenKind;
  /** Launch-prompt fingerprints already auto-answered (or exhausted retries) (`origin: "pane"`), so stale reads never retry forever. */
  private readonly autoAnsweredFps = new Set<string>();
  private readonly autoAnswerTries = new Map<string, number>();
  /** Typed input (step 2) and the receipts that make a native turn the host's (the first message's too). */
  private readonly input: PaneInput;
  /** Menus as cards and stop (step 3). */
  private readonly cards: PaneCards;
  /** Shared screen-card polling and choiceless blocked-request state. */
  private readonly watch: ScreenWatch;
  /** The session's subagents while they run (`item.progress`; a background run's end, observe/subagents.ts), as for an observed session. */
  private readonly subagents: SubagentWatch;
  /** herdr's last word on the agent: `blocked` (a menu may show); and when it was asked. */
  private herdrBlocked = false;
  private herdrAt: number | undefined;
  /** Step 1c: the native id a start again resumes (`--resume`), until its `startTurn` launches it. */
  private again: string | undefined;
  /** Step 1c: followed again (no launch), and how. */
  private followed: PaneFollow | undefined;
  /** The process's owner key (`pid:<pid>:<start>`), in the cursor. */
  private owner: string | undefined;
  /** The cursor of the next event (observe-only §4.6): the restart point, its line key, and how many events came since it. */
  private fileKey: string | undefined;
  private turnStart = 0;
  private turnKey: string | undefined;
  private n = 0;
  private pendingTurnStart: { offset: number; key?: string } | undefined;
  /** A follow drops every event at or below its cursor. */
  private skipTo: { turnStart: number; n: number } | undefined;
  private readonly sent = new Set<string>();
  private replaying = false;
  /** True only during `openTail()`'s initial restart replay of a followed session. */
  private followReplaying = false;
  /** Key of the last transcript line processed, used to seek cleanly across Claude Code `continued-in` files. */
  private lastLineKey: string | undefined;
  /** Deferred Claude Code `continued-in` continuation while waiting for the new transcript file to materialize. */
  private pendingContinuation: { nextId: string; seekKey: string | undefined; lastSize: number; misses: number } | undefined;
  /** Step 1c: the pane is asked whether it shows the process at the next move check (a follow's first; typed input found it without). */
  private recheck = false;
  /** Where the transcript is read from once found: its start for a first launch, its end at a start again. */
  private readFrom: number | 'end' = 0;
  private humanTyped = false;
  private lastActivityAt = Date.now();
  /** Which conversation its terminal holds (`observe/conversation.ts`, one rule with a followed terminal's). */
  private readonly conversation = new ConversationCheck(true);

  constructor(private readonly o: SessionOptions) {
    this.driver = o.driver;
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
    else if (o.opt.resume !== undefined) this.uuid = o.opt.resume;
    let real = o.args.cwd;
    try {
      real = realpathSync(o.args.cwd);
    } catch {}
    this.realCwd = real;
    this.kind = this.driver.screenKind(o.opt.instance);
    this.configDirs = o.opt.claudeHome ? [o.opt.claudeHome] : [...this.driver.dataDirs(o.opt.instance, o.deps.env, o.deps.settings)];
    const initReader = this.driver.createTranscriptReader({ fileKey: 'init', cwd: this.realCwd });
    const port = o.opt.input;
    const paneHandle = (): InputPane | undefined =>
      port && this.tab
        ? herdrPane(o.deps.herdr, this.server, () => this.paneId, {
            alive: () => this.isAlive(),
            terminal: () => this.terminal,
            pid: () => this.pid,
            lost: () => void (this.recheck = true),
            place: () => ({ workspaceLabel: this.workspaceLabel, tabLabel: this.tabLabel }),
          })
        : undefined;
    const paneNow = (): InputPane | undefined => (this.phase === 'ready' ? paneHandle() : undefined);
    // Attachments are staged as for an observed session (one input path): into this binding's directory.
    const stage = attachmentStager(o.deps.blobs, () => this.ensureAttachDir());
    this.input = new PaneInput({
      kind: this.kind,
      inputLine: initReader.inputLine,
      rolloutOffset: () => this.tail?.receiptOffset(),
      pane: paneNow,
      step: (st) => port!.step(st),
      emit: (events) => this.signal(events),
      nativeId: () => this.uuid,
      ...(stage ? { stageAttachment: stage } : {}),
      ...(o.deps.log ? { log: (level, msg) => o.deps.log!(level, `pane ${this.where}: ${msg}`) } : {}),
      ...(o.deps.inputPace ? { pace: o.deps.inputPace } : {}),
      ...(this.driver.controlCommands ? { controls: this.driver.controlCommands } : {}),
      drain: () => {
        this.openTail();
        this.drain();
      },
    });
    this.cards = new PaneCards({
      ...(port?.requestTurn ? { requestTurn: port.requestTurn } : {}),
      drainQuestions: () => this.drain(),
      canReoffer: () => {
        const cursor = this.followed?.cursor;
        const owner = this.owner;
        return this.parser instanceof CodexTranscriptParser && !this.parser.restoringQuestions &&
          (!cursor?.questions?.some(q => q.state === 'pending') || (!!cursor.owner && !!owner && ownersMatch(cursor.owner, owner)));
      },
      questions: () => this.parser instanceof CodexTranscriptParser ? this.parser.asyncQueue : undefined,
      kind: this.kind,
      pane: () => (this.takesCards() ? paneHandle() : undefined),
      key: port?.key ? (cid, key) => port.key!(cid, key) : undefined,
      emit: (events) => this.signal(events),
      base: () => `m:${this.uuid ?? this.launchId ?? 'pane'}`,
      turn: () => (this.parser?.turnOpen ? this.parser.turnId : this.phase === 'starting' && this.hostTurn && !this.hostTurn.done ? this.hostTurn.turnId : undefined),
      cwd: () => this.realCwd,
      isStartup: () => this.phase === 'starting',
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
        return `b:${this.uuid ?? this.launchId ?? 'pane'}:${this.launchId ?? this.owner ?? 'f'}:${this.blockedCount}`;
      },
      emit: (events) => this.signal(events),
      ...(o.deps.cardsPace?.readEveryMs !== undefined ? { idleWatchMs: Math.max(o.deps.cardsPace.readEveryMs * 2, 20) } : {}),
      statusAt: () => this.herdrAt,
    });
    this.subagents = new SubagentWatch({
      kind: this.kind,
      transcript: () => this.tail?.path ?? this.transcript() ?? '',
      find: (id) => this.driver.findTranscript(this.configDirs, id, this.realCwd),
      emit: (events) => this.signal(events),
    });
  }

  /** The binding (`sessionKey`). */
  get key(): string {
    return this.o.args.sessionKey;
  }

  private ensureAttachDir(): string | undefined {
    const base = this.o.deps.sessionFiles;
    if (!base) return undefined;
    this.attachDir ??= attachDirOf(base, this.o.args.sessionKey);
    return ensureAttachDir(this.attachDir);
  }

  private addDataDirs(dirs: readonly string[]): void {
    if (this.o.opt.claudeHome) return;
    for (const dir of dirs) if (dir && !this.configDirs.includes(dir)) this.configDirs.push(dir);
  }

  private paneHandle(): InputPane | undefined {
    return this.o.opt.input && this.tab
      ? herdrPane(this.o.deps.herdr, this.server, () => this.paneId, {
          alive: () => this.isAlive(),
          terminal: () => this.terminal,
          pid: () => this.pid,
          lost: () => void (this.recheck = true),
          place: () => ({ workspaceLabel: this.workspaceLabel, tabLabel: this.tabLabel }),
        })
      : undefined;
  }

  private async refreshProof(): Promise<PaneProcessProof | undefined> {
    // A gone process with no recorded id can no longer prove what a reused pane now advertises.
    if (this.pid === undefined || (this.followed?.gone && !this.uuid && this.kind === 'codex')) return undefined;
    const proof = await this.driver.proveProcess({
      pid: this.pid,
      ...(this.startSec !== undefined ? { startSec: this.startSec } : {}),
      ...(this.uuid !== undefined ? { knownNativeId: this.uuid } : { firstLaunch: this.firstLaunch }),
      dirs: this.configDirs,
      inst: this.o.opt.instance,
      herdr: this.o.deps.herdr,
      server: this.server,
      paneId: this.paneId,
      ...(this.o.deps.alive ? { alive: this.o.deps.alive } : {}),
    });
    if (this.uuid === undefined && proof?.nativeId !== undefined) {
      this.uuid = proof.nativeId;
      this.firstLaunch = undefined;
      this.o.opt.hooks.nativeId?.(proof.nativeId);
    }
    // What another conversation's proof says (its status, its transcript) is not this session's: the loop's switch rule acts on it.
    if (proof?.nativeId === undefined || proof.nativeId === this.uuid) {
      if (proof?.status) this.lastStatus = proof.status;
      if (proof?.transcriptPath) this.provedTranscriptPath = proof.transcriptPath;
    }
    return proof;
  }

  /**
   * §5.7: what a close must refuse now, or undefined.
   */
  async closeRefusal(force: boolean, cid: string, stopMs = 15_000): Promise<{ code: 'session_busy' | 'input_pending'; message: string } | undefined> {
    const where = this.where;
    if (this.phase === 'launching') return force ? undefined : { code: 'session_busy', message: `the agent in ${where} is starting with a message; stop it, or close with --force` };
    if (this.phase === 'starting' && this.waiting) return force ? undefined : { code: 'input_pending', message: `${where} shows a startup screen (someone may be answering it there); close with --force to end it anyway` };
    if (this.phase !== 'ready') return undefined;
    if (!force && this.pid !== undefined) await this.refreshProof().catch(() => undefined);
    const busy = () => !this.done && (this.parser?.turnOpen === true || this.input.busy || this.cards.isAnswering || this.cards.card !== undefined || this.watch.blocked !== undefined || this.lastStatus === 'busy');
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

  private managedLabelId(): string | undefined {
    if (!this.tab || this.followed?.hand || this.closing || this.done || this.phase !== 'ready') return undefined;
    return this.o.opt.hooks.labelId?.(this.server.name, this.paneId, this.terminal);
  }

  /** The current harness process still holds the conversation this binding named. */
  async confirmsLabel(id: string, nativeId: string): Promise<boolean> {
    if (this.managedLabelId() !== id || this.uuid !== nativeId) return false;
    const proof = await this.refreshProof();
    return proof?.nativeId === nativeId && this.managedLabelId() === id && this.uuid === nativeId;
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

  async startTurn(turnId: string, inputs: InputRecord[], run?: RunSpec): Promise<void> {
    this.lastActivityAt = Date.now();
    if (this.phase === 'pending') {
      const where = this.tab ? this.where : 'a herdr tab';
      const attachDir = this.ensureAttachDir();
      const stageFn =
        this.o.deps.blobs && this.o.deps.blobs.available && attachDir
          ? (block: MediaBlock) => this.o.deps.blobs!.stageForSession(attachDir, block)
          : undefined;
      const { text: prompt, imagePaths } = await renderInputWithAttachments(inputs, where, this.kind, stageFn, {
        maxBytes: PANE_PROMPT_MAX,
        tooLongCode: 'pane_start_failed',
        checkShellPrefixes: false,
        forLaunch: true,
      });
      if (!this.tab) {
        const exeCheck = this.driver.checkExecutable(this.o.opt.instance, this.o.deps.env, this.o.args.cwd, {
          ...(this.o.args.env ? { env: this.o.args.env } : {}),
          ...(this.o.args.unsetEnv ? { unsetEnv: this.o.args.unsetEnv } : {}),
        });
        if (!exeCheck.ok) {
          throw coded('pane_start_failed', exeCheck.reason, { step: 'launch', reason: 'program_missing' });
        }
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
      await this.launch(turnId, prompt, inputs.map((i) => i.inputId), imagePaths, run);
      return;
    }
    if (this.phase === 'launching' || (this.phase === 'starting' && this.waiting)) throw coded('input_unavailable', `answer the screen in ${this.where} first`);
    if (this.phase === 'starting') {
      // Said again with `session.state idle` once it is up and its box is empty.
      this.input.armReady();
      throw coded('agent_blocked', `${this.where}: it is still starting`);
    }
    if (this.phase !== 'ready' || !this.o.opt.input) throw coded('input_unavailable', `read only: type in ${this.where}`);
    // A changed model, effort or mode first, as its own slash commands (the same typed-input path).
    await this.input.applyRun(run);
    // Step 2: typed into the pane (observe-only §5.3); the receipt is looked for after what the transcript holds now.
    this.openTail();
    this.drain();
    await this.input.start(turnId, inputs, this.tail?.offset ?? 0);
    this.lastActivityAt = Date.now();
    this.wake?.();
  }

  /**
   * A model, effort or mode chosen from here, typed into its idle terminal now (`applyRun` command, executor
   * feature `run.apply`) instead of before the next message: `applied`, or `deferred` while it is not up, a
   * turn is open, a message is being typed, a card waits or the screen does not take typing right now (it is
   * then typed before the next message, as without this).
   */
  async applyRunNow(run: Partial<Pick<RunSpec, 'model' | 'effort' | 'mode'>>): Promise<'applied' | 'deferred'> {
    if (this.phase !== 'ready' || !this.o.opt.input || this.hasOpenTurn) return 'deferred';
    try {
      await this.input.applyRun(run);
      this.lastActivityAt = Date.now();
      return 'applied';
    } catch (e) {
      if ((e as { code?: string }).code === 'agent_blocked') return 'deferred';
      throw e;
    }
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

  /** A host rebound this binding: its pending Codex questions again, once the transcript has proved them (`PaneCards.reofferQuestions`). */
  reofferQuestions(turns?: ReadonlyMap<string, string>): void {
    if (this.kind === 'codex') this.cards.reofferQuestions(turns);
  }

  /** A card's answer as the menu's keys (step 3, OV-5); a choiceless request has nothing to press. */
  async respond(requestId: string, decision: Decision): Promise<void> {
    this.lastActivityAt = Date.now();
    await this.cards.respond(requestId, decision);
  }

  /** The host stopped following it: the terminal UI and its tab stay as they are (they are the person's now). */
  async close(reason: string): Promise<void> {
    if (reason === 'shutdown') this.keepAttachOnClose = true;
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
   * `pane_start_failed` (`launch`) otherwise.
   */
  async launch(turnId: string | undefined, prompt: string | undefined, inputIds: string[], imagePaths: string[] = [], run?: RunSpec): Promise<void> {
    const { deps: d, opt, args } = this.o;
    const tab = this.tab!;
    const server = this.server;
    const shellPid = this.shellPid!;
    this.phase = 'launching';
    this.lastActivityAt = Date.now();
    const attachDir = this.ensureAttachDir();
    // A start again resumes the session's native id (step 1c); a first launch mints one only when driver preassigns it.
    const resume = this.again ?? this.o.opt.resume;
    const uuid = resume ?? (this.driver.preassignsId ? randomUUID() : undefined);
    const effectiveRun = run ?? args.run;
    const launchId = randomId('l');
    let command: PaneCommand;
    try {
      command = this.driver.buildCommand(
        opt.instance,
        {
          ...(uuid !== undefined ? { uuid } : {}),
          ...(resume !== undefined ? { resume: true } : {}),
          run: effectiveRun,
          ...(args.instructions !== undefined ? { instructions: args.instructions } : {}),
          ...(args.disallowedTools ? { disallowedTools: args.disallowedTools } : {}),
          ...(args.isolatedPosture !== undefined ? { isolatedPosture: args.isolatedPosture } : {}),
          ...(prompt !== undefined ? { prompt } : {}),
          ...(attachDir !== undefined ? { attachmentsDir: attachDir } : {}),
          ...(imagePaths.length > 0 ? { imagePaths } : {}),
          ...(args.env ? { modelEnv: args.env } : {}),
          ...(args.secret ? { secret: args.secret } : {}),
          ...(args.unsetEnv ? { modelUnset: args.unsetEnv } : {}),
          ...(args.launchArgs ? { modelLaunchArgs: args.launchArgs } : {}),
          sessionFiles: { dir: d.sessionFiles, session: args.sessionKey, ...(d.sessionFilesHost !== undefined ? { host: d.sessionFilesHost } : {}) },
        },
        d.env,
      );
      this.keepSettingsFile(command.settingsFile);
      if (opt.claudeHome) {
        const home = command.env.CLAUDE_CONFIG_DIR ?? join(command.env.HOME ?? '', '.claude');
        if (!isAbsolute(home) || !existsSync(home) || realpathSync(home) !== opt.claudeHome)
          throw coded('input_unavailable', `the Claude home changed; run claude --resume ${resume} manually with the original profile`);
      }
    } catch (e) {
      this.phase = 'pending';
      const err = e as Error;
      throw Object.assign(err, { message: `${err.message}; nothing was started in ${this.where}: the next message tries again`, detail: { step: 'launch', pane: tab.pane } });
    }
    this.input.launched(effectiveRun);
    if (this.closing) throw coded('pane_start_failed', `the executor stopped following this session before its launch; nothing was started in ${this.where}`, { step: 'launch', pane: tab.pane });
    this.addDataDirs(this.driver.dataDirs(opt.instance, command.env, d.settings));
    // A start again reads the transcript from where it ends now: its first new turn is this message's.
    const from = resume !== undefined ? this.transcriptSize() : 0;
    // The shell's start time (step 1c): with its pid, how a restarted executor knows the same process again.
    const startSec = (await (d.proc ?? defaultProc)(shellPid))?.startSec;
    this.startSec = startSec;
    this.firstLaunch = uuid === undefined && this.kind === 'codex'
      ? { sinceMs: Date.now(), ...(prompt ? { promptDigest: codexLaunchDigest(prompt) } : {}) } : undefined;
    // The pid the launcher and then the terminal UI keep (the shell's): with the uuid, how the observe scan knows it (§5.2 step 4).
    opt.hooks.launch({ ...(uuid !== undefined ? { uuid } : {}), server: server.name, pane: tab.pane, ...(tab.terminal ? { terminal: tab.terminal } : {}), pid: shellPid, ...(startSec !== undefined ? { start: startSec } : {}), ...(resume !== undefined ? { resume: true as const } : {}), launchId }, turnId !== undefined && resume !== undefined ? execCid.startTurn(turnId) : undefined);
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
        opt.input.step({ step: 'intent', turnId, fp: fingerprint(prompt), offset: from, inputIds, ...(uuid !== undefined ? { nativeId: uuid } : {}) });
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
    if (!(await d.herdr.paneRun(server, tab.pane, launchLine(d.launcher.script, launchId)))) {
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
    d.log?.('info', `pane ${this.where}: ${opt.instance.name} started${uuid ? ` on session ${uuid}` : ''}${resume !== undefined ? ' again (--resume)' : ''} (pid ${report.pid})`);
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
    // Its own terminal UI runs what it was started with; one another hand started runs what that person chose: taken as it is, a change chosen after is typed.
    if (f.hand) this.input.followed(args.run);
    else this.input.launched(args.run);
    this.recheck = true;
    this.uuid = f.nativeId;
    this.firstLaunch = !f.hand && this.kind === 'codex' && !f.nativeId && f.startSec !== undefined
      ? { sinceMs: f.startSec * 1000 } : undefined;
    this.pid = f.pid;
    this.startSec = f.startSec;
    if (f.humanTyped) this.humanTyped = true;
    this.lastActivityAt = Date.now();
    if (f.startSec !== undefined) this.owner = `pid:${f.pid}:${f.startSec}`;
    this.ensureAttachDir();
    this.phase = 'starting';
    let env: Record<string, string> = {};
    try {
      const cmd = this.driver.buildCommand(
        opt.instance,
        {
          ...(f.nativeId !== undefined ? { uuid: f.nativeId, resume: true } : {}),
          run: args.run,
          ...(args.isolatedPosture !== undefined ? { isolatedPosture: args.isolatedPosture } : {}),
          ...(args.env ? { modelEnv: args.env } : {}),
          ...(args.secret ? { secret: args.secret } : {}),
          ...(args.unsetEnv ? { modelUnset: args.unsetEnv } : {}),
          ...(args.launchArgs ? { modelLaunchArgs: args.launchArgs } : {}),
          ...(args.launchArgs?.length
            ? { sessionFiles: { dir: d.sessionFiles, session: args.sessionKey, ...(d.sessionFilesHost !== undefined ? { host: d.sessionFilesHost } : {}) } }
            : {}),
        },
        d.env,
      );
      env = cmd.env;
      if (args.launchArgs?.length) this.keepSettingsFile(cmd.settingsFile);
    } catch (e) {
      if (args.launchArgs?.length) {
        d.log?.('warn', `pane ${this.where}: its settings overlay was not written again (the terminal UI keeps what it read at its start): ${e instanceof Error ? e.message : String(e)}`);
      }
    }
    this.addDataDirs(this.driver.dataDirs(opt.instance, env, d.settings));
    const c = f.cursor && f.nativeId !== undefined && f.cursor.nativeId === f.nativeId ? f.cursor : undefined;
    if (c?.blocked) this.watch.restore(c.blocked);
    if (c?.card) this.cards.restore(c.card);
    this.readFrom = f.nativeId !== undefined ? 'end' : 0;
    d.log?.('info', `pane ${this.where}: following ${f.hand ? 'a terminal UI started by another hand' : 'its terminal UI'}${f.nativeId ? ` on session ${f.nativeId}` : ''} again (pid ${f.pid})`);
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
    if (this.attachDir && !this.keepAttachOnClose) {
      if (this.o.deps.blobs) this.o.deps.blobs.cleanupSessionAttachments(this.attachDir);
      else {
        try {
          rmSync(this.attachDir, { recursive: true, force: true });
        } catch {}
      }
    }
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

  private rememberSent(key: string): void {
    if (this.sent.has(key)) return;
    this.sent.add(key);
    if (this.sent.size > SENT_CAP) {
      const oldest = this.sent.values().next().value;
      if (oldest !== undefined) this.sent.delete(oldest);
    }
  }

  /** An event with the cursor it came from (observe-only §4.6, step 1c); one at or below a follow's cursor is dropped. */
  private out(e: HarnessEvent, cursor: { turnStart: number; n: number; turnKey?: string } = { turnStart: this.turnStart, n: this.n, ...(this.turnKey ? { turnKey: this.turnKey } : {}) }): void {
    this.subagents.saw(e);
    if (this.skipTo) {
      if (cursor.turnStart === this.skipTo.turnStart && cursor.n <= this.skipTo.n) return;
      this.skipTo = undefined;
    }
    if (!this.followReplaying) {
      this.lastActivityAt = Date.now();
      if (e.body.t === 'turn.started' && e.body.initiator === 'foreign' && !this.humanTyped) {
        this.humanTyped = true;
        this.o.opt.hooks.humanTyped?.();
      }
    }
    if (this.fileKey === undefined || this.uuid === undefined) return this.track(e);
    const prior = e.native as Record<string, unknown> | undefined;
    const questions = this.parser instanceof CodexTranscriptParser ? this.parser.questionCursor() : undefined;
    const obs: ObsCursor = {
      ...(questions?.length ? { questions } : {}),
      nativeId: this.uuid,
      fileKey: this.fileKey,
      turnStart: cursor.turnStart,
      n: cursor.n,
      ...(cursor.turnKey ? { turnKey: cursor.turnKey } : {}),
      ...(this.owner ? { owner: this.owner } : {}),
      ...(this.watch.blocked ? { blocked: { requestId: this.watch.blocked.requestId, ...(this.watch.blocked.turnId ? { turnId: this.watch.blocked.turnId } : {}) } } : {}),
      ...(this.cards.card ? { card: this.cards.card } : {}),
    };
    this.track({ ...e, native: { ...(prior && typeof prior === 'object' ? prior : {}), obs } });
  }

  /** Events no line gave: between turns the restart point moves past what was read; within one it stays at the turn's start. */
  private signal(events: HarnessEvent[]): void {
    if (!events.length) return;
    // A confirmation already names the host turn. It advances no transcript cursor.
    if (events.every(e => e.confirmOnly)) {
      for (const e of events) this.push(e);
      return;
    }
    if (!this.parser?.turnOpen) {
      this.turnStart = this.tail?.offset ?? this.turnStart;
      this.turnKey = undefined;
      this.n = 0;
    }
    for (const e of events) this.out(this.input.rewrite(e));
  }

  /** Events of one transcript line: the cursor restarts at a line read between turns and at the line that opens a turn. Returns true when a Claude `continued-in` switched (or armed) the tail. */
  private line(l: TailLine): boolean {
    if (this.kind === 'claude-code') {
      const nextId = claudeContinuedIn(l.value);
      if (nextId !== undefined && nextId !== this.uuid) {
        this.tryContinue(nextId, this.lastLineKey);
        return true;
      }
    }
    if (this.kind === 'claude-code' && !this.titleChecked && !this.replaying && this.uuid && this.managedLabelId()) {
      const candidate = claudeTitle(l.value, this.uuid);
      if (candidate && (!this.titleCandidate?.custom || candidate.custom)) {
        this.titleCandidate = candidate;
        if (this.titleSettled) queueMicrotask(() => this.reportTitle());
      }
    }
    const parser = this.parser!;
    const reader = this.reader!;
    const prevOpen = parser.turnOpen;
    const prevTurnId = parser.turnId;
    const lineKey = reader.keyOf(l.value);
    if (lineKey !== undefined) this.lastLineKey = lineKey;
    if (!prevOpen) {
      this.turnStart = l.offset;
      this.turnKey = lineKey;
      this.n = 0;
      this.pendingTurnStart = undefined;
    }
    // The receipts (observe-only §5.3 step 6): the first message's turn, a typed input's turn.
    // A reread can reconstruct display events but cannot prove live adjacency.
    const events = this.parser instanceof AgyTranscriptParser
      ? this.replaying ? this.parser.replayLine(l.value) : this.parser.line(l.value, this.tail?.path)
      : parser.line(l.value);
    for (const e of this.input.lineEvents(l.value, l.offset, events)) {
      if (e.body.t === 'turn.started') {
        if (this.pendingTurnStart !== undefined) {
          this.turnStart = this.pendingTurnStart.offset;
          this.turnKey = this.pendingTurnStart.key;
          this.pendingTurnStart = undefined;
        } else {
          this.turnStart = l.offset;
          this.turnKey = lineKey;
          this.n = 0;
        }
      }
      this.n += 1;
      const key = onceKey(e);
      if (key !== undefined) {
        if (this.replaying && this.sent.has(key)) continue;
        this.rememberSent(key);
      }
      this.out(e, { turnStart: this.turnStart, n: this.n, ...(this.turnKey ? { turnKey: this.turnKey } : {}) });
    }
    this.n += this.input.codexReceiptCursorPadding;
    if (parser.turnStartPending && (!prevOpen || parser.turnId !== prevTurnId)) {
      this.turnStart = l.offset;
      this.turnKey = lineKey;
      this.n = 0;
      this.pendingTurnStart = { offset: l.offset, ...(lineKey ? { key: lineKey } : {}) };
    }
    this.reportModel();
    return false;
  }

  /**
   * Seamlessly continue this Claude Code session into `nextId` after a `continued-in` marker or a
   * `parkedJobId`-resolved registry continuation. Preserves the live parser so an in-progress turn
   * completes without duplicates and persists the updated native id to the journal and host.
   */
  private tryContinue(nextId: string, seekKey: string | undefined, knownPath?: string): boolean {
    const nextPath = knownPath ?? this.driver.findTranscript(this.configDirs, nextId, this.realCwd);
    if (!nextPath) {
      this.pendingContinuation = { nextId, seekKey, lastSize: -1, misses: 0 };
      return false;
    }
    if (!this.tail || !this.reader || !this.parser) {
      const oldId = this.uuid;
      this.uuid = nextId;
      this.provedTranscriptPath = nextPath;
      this.pendingContinuation = undefined;
      this.o.deps.log?.('info', `pane ${this.where}: conversation continued ${oldId ?? 'pending'} -> ${nextId}`);
      this.o.opt.hooks.nativeId?.(nextId);
      this.bound();
      return this.openTail();
    }
    const scan = scanContinuationFile(
      nextPath,
      seekKey,
      this.parser.turnOpen ? this.turnKey : undefined,
      this.reader.keyOf,
      this.reader.skipPrefixes,
    );
    if (!scan) {
      this.pendingContinuation = { nextId, seekKey, lastSize: -1, misses: 0 };
      return false;
    }
    let resumeOffset = scan.resumeOffset;
    if (seekKey !== undefined && !scan.found) {
      const prev = this.pendingContinuation?.nextId === nextId ? this.pendingContinuation : undefined;
      const misses = prev && prev.lastSize === scan.size ? prev.misses + 1 : 0;
      if (misses < 3) {
        this.pendingContinuation = { nextId, seekKey, lastSize: scan.size, misses };
        return false;
      }
      this.o.deps.log?.('debug', `pane ${this.where}: continuation ${nextId} missing seekKey ${seekKey}; reading from start`);
      resumeOffset = 0;
    }
    const oldId = this.uuid;
    const newFileKey = fileKeyOf(nextId, nextPath);
    this.uuid = nextId;
    this.fileKey = newFileKey;
    this.provedTranscriptPath = nextPath;
    this.pendingContinuation = undefined;
    if (this.parser instanceof ClaudeTranscriptParser) this.parser.setFileKey(newFileKey);
    if (this.parser.turnOpen) {
      if (scan.turnStart !== undefined) {
        this.turnStart = scan.turnStart;
      } else {
        this.turnStart = resumeOffset;
        this.turnKey = undefined;
      }
    } else {
      this.turnStart = resumeOffset;
      this.turnKey = undefined;
      this.n = 0;
      this.pendingTurnStart = undefined;
    }
    this.skipTo = undefined;
    this.tail = new JsonlTail(
      nextPath,
      {
        skipPrefixes: this.reader.skipPrefixes,
        keyOf: this.reader.keyOf,
        ...(this.reader.verifyTail ? { verifyTail: true } : {}),
        log: (m) => this.o.deps.log?.('debug', `pane ${this.where}: ${m}`),
      },
      resumeOffset,
    );
    if (seekKey !== undefined) this.tail.lastKey = seekKey;
    this.input.transcriptContinued(resumeOffset);
    this.o.deps.log?.('info', `pane ${this.where}: conversation continued ${oldId ?? 'pending'} -> ${nextId}`);
    this.o.opt.hooks.nativeId?.(nextId);
    this.bound();
    return true;
  }

  // ---- declaration ----

  private declaration(): ObserveDeclaration {
    const input = this.phase === 'ready' && this.o.opt.input !== undefined;
    const keys = this.takesCards();
    const extra = this.command?.note ? ` (${this.command.note})` : '';
    const hand = this.followed?.hand === true;
    const labelId = this.managedLabelId();
    const why = hand ? ` (running without agents-io's settings: model, environment)` : extra;
    const pane = this.pane();
    // What its terminal takes from here (model, effort, plan, compact), as for every terminal typed into; read only, its efforts.
    const caps = declaredPaneCaps(this.driver.terminalCaps(this.o.opt.instance), input);
    return {
      input: input ? 'pane' : 'none',
      answers: keys ? 'screen' : 'none',
      interrupt: input && keys ? 'keys' : 'none',
      fidelity: 'transcript',
      where: this.where,
      // What typed input stages (as for an observed session): none without a store or session files.
      attachments: input && this.o.deps.blobs?.available === true && this.o.deps.sessionFiles !== undefined ? [...STAGED_KINDS] : [],
      // Its terminal takes a message while the agent works (IN-11): the lane types at once instead of holding it.
      ...(input && TYPES_WHILE_WORKING[this.kind] && (this.kind !== 'codex' || (pane && this.parser instanceof CodexTranscriptParser)) ? { typeAhead: true } : {}),
      ...(pane ? { pane } : {}),
      // Started by agents-io in its tab; one another hand started says no origin (step 1c).
      ...(hand ? {} : { origin: 'pane' as const }),
      ...(labelId ? { labelId } : {}),
      ...(caps ? { paneCaps: caps } : {}),
      ...(this.waiting && this.phase !== 'ready' ? { starting: true, note: `answer the screen in ${this.where} first` } : { note: input ? `messages are typed into ${this.where}${why}` : `type in ${this.where}${why}` }),
    };
  }

  /** `session.bound` with the declaration, when it or `nativeId` changed. */
  private bound(): void {
    const nativeId = this.uuid ?? `pending:${this.launchId ?? 'pane'}`;
    const observe = this.declaration();
    const text = JSON.stringify(observe);
    if (text === this.declared && nativeId === this.declaredNativeId) return;
    this.declared = text;
    this.declaredNativeId = nativeId;
    this.signal([{ ts: Date.now(), level: 'primary', audience: 'status', durability: 'durable', body: { t: 'session.bound', nativeId, observe } }]);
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

  /** The uuid's transcript, once the harness wrote it. */
  private transcript(): string | undefined {
    if (this.provedTranscriptPath && existsSync(this.provedTranscriptPath)) return this.provedTranscriptPath;
    if (this.uuid === undefined) return undefined;
    return this.driver.findTranscript(this.configDirs, this.uuid, this.realCwd);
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
    if (!path || this.uuid === undefined) return false;
    const fileKey = fileKeyOf(this.uuid, path);
    this.fileKey = fileKey;
    const reader = this.driver.createTranscriptReader({ fileKey, cwd: this.realCwd });
    this.reader = reader;
    this.parser = reader.parser;
    const c = this.followed?.cursor;
    let from: number;
    if (c?.nativeId === this.uuid && this.parser instanceof CodexTranscriptParser) {
      restoreCodexQuestions(this.parser, c, c.fileKey === fileKey,
        !c.owner || (!!this.owner && ownersMatch(c.owner, this.owner)), this.o.opt.input, e => this.push(e));
    }
    if (this.followed && c && c.nativeId === this.uuid && c.fileKey === fileKey) {
      const resolved = resolveReopenStart(path, c.turnStart, c.turnKey, reader.keyOf, reader.skipPrefixes);
      if (resolved) {
        from = resolved.start;
        this.turnKey = resolved.exact ? c.turnKey : undefined;
        this.skipTo = resolved.exact ? { turnStart: resolved.start, n: c.n } : undefined;
      } else {
        let start = 0;
        try {
          start = findOpening(path, { opensTurn: reader.opensTurn, skipPrefixes: reader.skipPrefixes }).start;
        } catch {}
        from = start;
        this.turnKey = undefined;
        this.skipTo = undefined;
      }
    } else if (this.readFrom === 'end') {
      from = this.sizeOf(path);
    } else {
      from = Math.min(this.readFrom, this.sizeOf(path));
    }
    if (from > 0) primeClaude(this.parser, path, from, reader.skipPrefixes);
    // What the primed lines said of the model is not said again.
    this.reportedModel = this.parser.modelId;
    this.turnStart = from;
    this.n = 0;
    this.tail = new JsonlTail(
      path,
      {
        skipPrefixes: reader.skipPrefixes,
        keyOf: reader.keyOf,
        ...(reader.verifyTail ? { verifyTail: true } : {}),
        log: (m) => this.o.deps.log?.('debug', `pane ${this.where}: ${m}`),
      },
      from,
    );
    if (this.followed) {
      // Deliveries an earlier process journaled: their receipts are looked for in what is read again (§5.4); a follow's replay is read at once, past it nothing is dropped.
      const resume = this.o.opt.input?.resume;
      if (resume?.length) this.input.resume(resume as InputState[]);
      this.replaying = true;
      this.followReplaying = true;
      try {
        this.drain();
      } finally {
        this.replaying = false;
        this.followReplaying = false;
        this.skipTo = undefined;
      }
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
      // A follow: up already when proof matches or transcript exists (or unproved preassignsId: false kinds when alive).
      const initProof = await this.refreshProof().catch(() => undefined);
      if (initProof?.nativeId !== undefined || this.transcript() !== undefined) this.phase = 'ready';
      if (f.hand) {
        const label = harnessLabel(this.kind);
        this.signal([notice(`following ${this.where}, where ${label} runs on this session's conversation without agents-io's settings (model, environment); after it exits, the next message starts it again in a new tab`)]);
      }
      // Its pane now: by terminal, else by its process (a herdr restart that kept it).
      await this.followMove();
    }
    // Step 6: ready once proved AND a fresh screen read shows no menu or dialog (or `start: "now"` idle prompt for `preassignsId: false`).
    const port = this.o.opt.input;
    const startupPolicy = mergePaneStartupPolicy(deps.settings.startupPolicy, this.o.opt.pane.startupPolicy);
    const launchCtx: LaunchAutoContext = {
      kind: this.kind,
      isolatedPosture: this.o.args.isolatedPosture,
      cwd: this.realCwd,
      ...(this.attachDir !== undefined ? { attachmentsDir: this.attachDir } : {}),
      ...(deps.sessionFiles !== undefined ? { sessionFilesDir: deps.sessionFiles } : {}),
      launchAddDirs: this.command?.addDirs ?? [],
      ...(startupPolicy ? { policy: startupPolicy } : {}),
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
    const displayCwd = shortenHome(this.realCwd);
    const startupTitle = `${harnessLabel(this.kind)} is waiting at a startup screen in its terminal`;
    // The question in words, never the screen's lines (`promptQuestion`).
    const startupText = (question?: string) => {
      const dirLine = question && textNamesDir(question, this.realCwd, displayCwd) ? '' : `Directory: ${displayCwd}\n`;
      return question ? `${dirLine}${question}\n\nAnswer it in its terminal, ${this.where}.` : `${dirLine}Answer it in its terminal, ${this.where}.`;
    };

    let lastProgressAt = startedAt;
    let lastScreen: string | undefined;
    let lastMenu: PaneMenu | undefined;
    let lastDialog = false;
    let justAnswered: { fp: string; until: number } | undefined;

    while (!this.closing && !this.done && this.phase !== 'ready') {
      if (!this.isAlive()) {
        this.exitedBeforeReady();
        this.o.opt.hooks.ended?.('failed');
        return this.finish();
      }
      const proof = await this.refreshProof().catch(() => undefined);
      const proved = this.uuid !== undefined && (this.driver.preassignsId ? proof?.nativeId === this.uuid : proof?.nativeId !== undefined);
      const dueHerdr = Date.now() - lastHerdr >= pace.herdrMs;
      const needLaunchCheck = !this.followed && this.waiting && !this.cards.card && !this.cards.hasCandidate && !this.cards.isAnswering;
      if (proved || !this.driver.preassignsId || dueHerdr || needLaunchCheck) {
        if (dueHerdr) {
          lastHerdr = Date.now();
          this.herdrBlocked = (await deps.herdr.agentStatus(this.server, this.paneId)) === 'blocked';
          this.herdrAt = lastHerdr;
        }
        lastScreen = await deps.herdr.read(this.server, this.paneId, SCREEN_LINES);
        if (this.closing || this.done) break;
        lastMenu = lastScreen !== undefined ? readMenu(this.kind, lastScreen, { cwd: this.realCwd }) : undefined;
        // A dialog that may ask (not the harness's own navigation: a completion list, a picker).
        const verdict = lastScreen !== undefined ? readScreen(this.kind, lastScreen) : undefined;
        lastDialog = verdict?.kind === 'dialog' && verdict.nav !== true;
        const idleNow =
          !this.driver.preassignsId &&
          this.hostTurn === undefined &&
          lastScreen !== undefined &&
          !isFeedbackPrompt(this.kind, lastScreen) &&
          readScreen(this.kind, lastScreen).kind === 'idle' &&
          !this.herdrBlocked;
        if ((proved || idleNow) && lastScreen !== undefined && lastMenu === undefined && !lastDialog && !this.cards.isAnswering) break;
      }
      if (!this.followed && lastMenu && port?.key && this.tab && !this.cards.isAnswering && this.cards.card?.fp !== lastMenu.fp) {
        const policy = launchAutoPolicy(lastMenu, launchCtx);
        if (policy.action === 'auto' && !this.autoAnsweredFps.has(lastMenu.fp)) {
          const cid = `l:${this.launchId ?? this.uuid ?? 'pane'}:${lastMenu.promptClass ?? 'launch'}:${lastMenu.fp}`;
          if (port.keyed?.(cid)) {
            this.autoAnsweredFps.add(lastMenu.fp);
          } else {
            const res = await answerLaunchPrompt({
              pane: startupPane,
              kind: this.kind,
              key: (c, k) => port.key!(c, k),
              cid,
              expectedFp: lastMenu.fp,
              targetOption: policy.targetOption,
              cwd: this.realCwd,
              closed: () => this.closing || this.done,
              ...(deps.cardsPace?.keySettleMs !== undefined ? { keySettleMs: deps.cardsPace.keySettleMs } : {}),
              ...(deps.cardsPace?.keyPollMs !== undefined ? { keyPollMs: deps.cardsPace.keyPollMs } : {}),
            });
            if (res === 'answered') {
              const answeredFp = lastMenu.fp;
              this.autoAnsweredFps.add(answeredFp);
              justAnswered = { fp: answeredFp, until: Date.now() + Math.max(1500, pace.pollMs * 4) };
              deps.log?.('info', `pane ${this.where}: auto-answered ${lastMenu.promptClass ?? 'launch'} prompt at launch`);
              lastProgressAt = Date.now();
              lastScreen = undefined;
              lastMenu = undefined;
              lastDialog = false;
              lastHerdr = 0;
              await this.pause(pace.pollMs);
              continue;
            }
            const tries = (this.autoAnswerTries.get(lastMenu.fp) ?? 0) + 1;
            this.autoAnswerTries.set(lastMenu.fp, tries);
            if (tries >= 2) this.autoAnsweredFps.add(lastMenu.fp);
          }
        }
      }
      const settlingAutoAnswer =
        justAnswered !== undefined &&
        Date.now() < justAnswered.until &&
        (lastMenu === undefined || lastMenu.fp === justAnswered.fp);
      if (justAnswered !== undefined && (!settlingAutoAnswer || (lastMenu === undefined && !lastDialog && !this.herdrBlocked))) {
        justAnswered = undefined;
      }
      const isFeedback = lastScreen !== undefined && isFeedbackPrompt(this.kind, lastScreen);
      const activeStartupPrompt = !isFeedback && !settlingAutoAnswer && (lastMenu !== undefined || lastDialog || this.herdrBlocked);
      if (this.cards.busy || activeStartupPrompt || settlingAutoAnswer) lastProgressAt = Date.now();
      const timedOut = Date.now() - lastProgressAt >= deps.settings.startTimeoutMs;
      if (!isFeedback && (activeStartupPrompt || timedOut)) {
        if (!this.waiting) this.waiting = true;
      }
      if (this.waiting) {
        this.bound();
        await this.watch.poll(true, this.herdrBlocked, { sync: false });
        if (this.cards.busy) lastProgressAt = Date.now();
        if ((!lastMenu || !this.takesCards()) && !this.cards.busy) {
          const question = this.cards.unrecognizedQuestion ?? (lastScreen !== undefined ? promptQuestion(this.kind, lastScreen) : undefined);
          // At its startup herdr's word stands (the pane is not ready until a read shows no screen in the way).
          this.watch.sync(false, {
            also: this.herdrBlocked || lastDialog || timedOut || (lastMenu !== undefined && !this.takesCards()),
            immediate: timedOut || !this.takesCards(),
            ...(question ? { question } : {}),
            title: startupTitle,
            text: startupText(question),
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
    while (!this.closing && !this.done) {
      this.openTail();
      this.drain();
      this.subagents.poll();
      const live = this.isAlive();
      if (!live) {
        this.drain();
        this.watch.resolve();
        this.cards.drop();
        const hadOpenTurn = this.parser?.turnOpen === true;
        const transcriptPath = this.tail?.path ?? this.provedTranscriptPath ?? this.transcript();
        this.signal(this.parser?.end('process_exited') ?? []);
        this.endHostTurn();
        this.input.exited(this.where);
        this.o.opt.hooks.ended?.('exited', { ...(transcriptPath ? { transcriptPath } : {}), hadOpenTurn });
        break;
      }
      const dueHerdr = Date.now() - lastHerdr >= pace.herdrMs;
      let idleFailureId: string | undefined;
      if (this.uuid === undefined || this.driver.preassignsId || dueHerdr) {
        const candidate = this.parser instanceof ClaudeTranscriptParser ? this.parser.idleFailureId : undefined;
        const proof = await this.refreshProof().catch(() => undefined);
        if (this.closing || this.done) break;
        let continuationPending = false;
        if (
          this.kind === 'claude-code' &&
          proof?.nativeId !== undefined &&
          this.uuid !== undefined &&
          proof.nativeId !== this.uuid &&
          (proof.continuedFrom?.includes(this.uuid) === true || this.pendingContinuation?.nextId === proof.nativeId)
        ) {
          this.drain();
          if (this.uuid !== proof.nativeId) {
            this.tryContinue(proof.nativeId, this.lastLineKey, proof.transcriptPath);
          }
          if (this.uuid === proof.nativeId) {
            if (proof.status) this.lastStatus = proof.status;
            if (proof.transcriptPath) this.provedTranscriptPath = proof.transcriptPath;
            this.drain();
          } else {
            continuationPending = true;
          }
        }
        if (proof?.status === 'idle' && proof.nativeId === this.uuid) idleFailureId = candidate;
        // Which conversation it holds (decision 68: the rule a followed terminal's session follows): a proved other one ends this session.
        const held =
          this.uuid === undefined || continuationPending
            ? 'wait'
            : this.conversation.look(this.uuid, { ...(proof?.nativeId !== undefined ? { nativeId: proof.nativeId } : {}), bound: proof?.nativeId !== undefined, transient: proof?.nativeId === undefined });
        if (held !== 'held' && held !== 'wait') {
          this.conversationEnded(held);
          break;
        }
        if (this.uuid !== undefined && !this.tail) {
          this.openTail();
          this.drain();
        }
      }
      if (dueHerdr) {
        lastHerdr = Date.now();
        const st = await deps.herdr.agentStatus(this.server, this.paneId);
        this.herdrBlocked = st === 'blocked';
        this.herdrAt = lastHerdr;
        if (st === 'idle' || st === 'done') this.lastStatus = 'idle';
        else if (st === 'working') this.lastStatus = 'busy';
      }
      if (this.lastStatus === 'idle') {
        this.signal(this.parser?.idle() ?? []);
        this.input.idle();
      }
      // The host's features or nativeId may change: declared again when they do.
      this.bound();
      await this.input.poll();
      const activeTurn = this.parser?.turnOpen === true || this.input.busy || this.lastStatus === 'busy';
      await this.watch.poll(activeTurn, this.herdrBlocked);
      if (idleFailureId && this.lastStatus === 'idle') await this.confirmIdleFailure(idleFailureId);
      if (Date.now() - lastMove >= pace.moveMs) {
        lastMove = Date.now();
        await this.followMove();
      }
      await this.pause(this.parser?.turnOpen || this.input.busy || this.subagents.size > 0 ? pace.runningMs : pace.idleMs);
    }
    this.finish();
  }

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
        if (!holdsPid(info, this.pid)) now = undefined;
      }
    } else {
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
    if (!this.followed?.hand && (now !== this.paneId || terminal !== this.terminal)) this.o.opt.hooks.moved?.(now, terminal);
    this.paneId = now;
    this.terminal = terminal;
    this.workspaceLabel = workspaceLabel;
    this.tabLabel = tabLabel;
    this.where = nextWhere;
    this.bound();
  }

  private async confirmIdleFailure(failureId: string): Promise<void> {
    if (this.herdrBlocked || this.watch.blocked || this.cards.busy || this.cards.hasCandidate || this.cards.hasUnrecognizedDialog) return;
    const screen = await this.o.deps.herdr.read(this.server, this.paneId);
    if (this.closing || this.done || !screen || readScreen(this.kind, screen).kind !== 'idle') return;
    this.drain();
    if (this.parser instanceof ClaudeTranscriptParser) this.signal(this.parser.confirmIdleFailure(failureId));
  }

  private drain(): void {
    if (!this.tail || !this.parser || !this.reader) return;
    outer: for (;;) {
      if (this.pendingContinuation) {
        if (!this.tryContinue(this.pendingContinuation.nextId, this.pendingContinuation.seekKey)) return;
        continue;
      }
      const r = this.tail.poll();
      if (r.rewritten) {
        this.input.rolloutRewritten(r.rewritten === 'lost');
        if (this.parser instanceof AgyTranscriptParser) this.parser.breakLineage();
      }
      if (r.rewritten === 'lost') {
        if (this.reader.rewritesInPlace) {
          this.o.deps.log?.('debug', `pane ${this.where}: transcript rewritten in place; re-reading from checkpoint/turn`);
        } else {
          this.signal([notice('the transcript was rewritten; reading from the start of its last turn')]);
        }
        this.replaying = true;
        let start: number | undefined =
          this.turnKey !== undefined
            ? resolveReopenStart(this.tail.path, this.turnStart, this.turnKey, this.reader.keyOf, this.reader.skipPrefixes)?.start
            : undefined;
        if (start === undefined) {
          start = 0;
          try {
            start = findOpening(this.tail.path, { opensTurn: this.reader.opensTurn, skipPrefixes: this.reader.skipPrefixes, turns: 2 }).start;
          } catch {}
        }
        const fileKey = fileKeyOf(this.uuid!, this.tail.path);
        const nextReader = this.driver.createTranscriptReader({ fileKey, cwd: this.realCwd });
        this.reader = nextReader;
        if (nextReader.parser instanceof CodexTranscriptParser && this.parser instanceof CodexTranscriptParser) {
          nextReader.parser.restoreQuestions(this.parser.questionCursor());
        }
        this.parser = nextReader.parser;
        this.pendingTurnStart = undefined;
        primeClaude(this.parser, this.tail.path, start, nextReader.skipPrefixes);
        this.reportedModel = this.parser.modelId;
        this.tail.reset(start);
        this.turnStart = start;
        this.turnKey = undefined;
        this.n = 0;
        continue;
      }
      for (const l of r.lines) {
        if (this.line(l)) {
          if (this.pendingContinuation) return;
          continue outer;
        }
      }
      if (!r.lines.length) {
        this.replaying = false;
        const missing = this.parser instanceof CodexTranscriptParser ? this.parser.finishQuestionReplay() : undefined;
        if (missing) {
          this.skipTo = undefined;
          this.cards.reconcileQuestions(missing);
        }
        return;
      }
    }
  }

  /** What the terminal UI runs, from its main-thread assistant lines (`placement.modelId`): `session.ready` when it changes. */
  private reportModel(): void {
    const model = this.parser?.modelId;
    if (model === undefined || model === this.reportedModel) return;
    this.reportedModel = model;
    this.out({ ts: Date.now(), level: 'debug', audience: 'internal', durability: 'durable', body: { t: 'session.ready', nativeId: this.uuid!, model } });
  }

  /** Resolve one native name after the first settled turn. A late Claude title is picked up by
   * the existing tail. This metadata has no transcript cursor and needs no additional poll. */
  private reportTitle(): void {
    const labelId = this.managedLabelId();
    const nativeId = this.uuid;
    if (!nativeId || !labelId || this.titleChecked || !this.titleSettled) return;
    const report = (title?: string) => {
      if (!title || this.uuid !== nativeId || this.managedLabelId() !== labelId) return;
      this.push({ ts: Date.now(), level: 'debug', audience: 'internal', durability: 'durable',
        body: { t: 'session.ready', nativeId, nativeTitle: { labelId, title } } });
    };
    if (this.kind === 'codex' && this.tail) {
      this.titleChecked = true;
      void codexTitle(this.configDirs, this.tail.path, nativeId).then(report);
    } else if (this.titleCandidate) {
      this.titleChecked = true;
      report(this.titleCandidate.title);
    }
  }

  /** Push one event, noting the first message's turn: mapped (its `turn.started`), ended (its `turn.completed`). */
  private track(e: HarnessEvent): void {
    if (!this.titleSettled && !this.replaying && !this.followReplaying && e.body.t === 'turn.completed' && this.managedLabelId()) {
      this.titleSettled = true;
      queueMicrotask(() => this.reportTitle());
    }
    const h = this.hostTurn;
    if (h && !h.done && e.turnId === h.turnId) {
      if (e.body.t === 'turn.started') h.mapped = h.turnId;
      if (e.body.t === 'turn.completed') h.done = true;
    }
    this.push(e);
  }

  /** The host's turn never reached the transcript: it ends here, so the host is not left waiting. */
  private endHostTurn(code = 'process_exited', why = 'exited'): void {
    const h = this.hostTurn;
    if (!h || h.done || h.mapped !== undefined) return;
    h.done = true;
    this.signal([{ ts: Date.now(), turnId: h.turnId, level: 'primary', audience: 'status', durability: 'durable', body: { t: 'turn.completed', turnId: h.turnId, status: 'ambiguous', error: { code, retryable: false, message: `the agent in ${this.where} ${why} before it took the message` } } }]);
  }

  /** Its terminal left this conversation (`observe/conversation.ts`): this session ends as a followed terminal's does; the process runs on, not ours to end. */
  private conversationEnded(end: ConversationEnd): void {
    endConversation({ drain: () => this.drain(), watch: this.watch, cards: this.cards, ...(this.parser ? { parser: this.parser } : {}), input: this.input, signal: (e) => this.signal(e), where: this.where }, end);
    this.endHostTurn('conversation_cleared', end.kind === 'switched' ? `switched to conversation ${end.nativeId}` : 'left this conversation');
    this.o.opt.hooks.ended?.(end.kind, end.kind === 'switched' ? { newNativeId: end.nativeId } : {});
    this.o.deps.log?.('info', `pane ${this.where}: ${end.kind === 'switched' ? `switched to conversation ${end.nativeId}` : `left conversation ${this.uuid}`}; this session ended`);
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
