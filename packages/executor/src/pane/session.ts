import { randomUUID } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type {
  Decision,
  ExecPaneOpen,
  HarnessAdapter,
  HarnessCaps,
  HarnessEvent,
  HarnessOpenArgs,
  HarnessSession,
  InputRecord,
  ObserveDeclaration,
  RunSpec,
  SteerResult,
} from '@agents-io/protocol';
import type { Instance, PaneSettings } from '../config.js';
import { randomId } from '../ids.js';
import { claudeSlug, defaultClaudeConfigDirs, fileKeyOf } from '../observe/discover.js';
import { PaneCards, type CardsPace } from '../observe/cards.js';
import { PaneInput, type InputPace } from '../observe/input.js';
import { herdrPane, type InputPane } from '../observe/pane.js';
import { ClaudeTranscriptParser } from '../observe/parse-claude.js';
import { OBSERVE_CAPS, type InputOption } from '../observe/session.js';
import { CLAUDE_SKIP_PREFIXES, claudeKey, JsonlTail } from '../observe/tail.js';
import { claudePaneCommand, PANE_PROMPT_MAX, promptOf, type PaneCommand } from './command.js';
import { shellReady, type PaneHerdr, type PaneServer } from './herdr.js';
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
 *      is excluded from the observe scan), one `pane run` line, the launcher's report;
 *   5. bind: only a report from that pane by that pane's shell pid (it `exec`ed into the launcher);
 *   6. ready: the Claude registry file of that pid names the uuid. herdr `blocked`, or the
 *      process alive at the start timeout without it, is a startup screen: the session declares
 *      itself `starting`, opens the choiceless request, and waits while the process lives; gone
 *      before it was ready is `pane_start_failed exited`.
 *
 * Then the transcript of that uuid is read with the observe parser (observe-only §4.3); the first
 * turn its initial prompt opens is the host's turn (its receipt, with `input.consumed`). Turns typed
 * in the pane are `foreign` `o:` turns. Once it is up, a later host input is typed into the pane
 * (step 2; observe-only §5.3 `input.ts`: the exact-box rule, each step journaled before its bytes, the
 * receipt from the transcript); the session declares `input: "pane"` then. herdr's `blocked` opens
 * the choiceless request. When the process exits the
 * transcript is drained, an open turn ends `ambiguous process_exited`, and the session ends (the
 * binding's closing notice says so). A pane moved to another workspace gets a new pane id and keeps
 * its terminal: herdr's `pane list` is asked for the tab's terminal id (every `moveMs`), and a new id
 * is declared again (`session.bound` with the new `pane`, step 1b).
 * Cards and stop (step 3; observe-only §6, §5.7, `cards.ts`): once it is up, the declaration says
 * `answers: "screen"` and `interrupt: "keys"`; while herdr says `blocked`, a Claude Code menu read
 * stably on its screen replaces the choiceless request with a card, whose answer is pressed as the
 * menu's own keys (OV-5), and a stop of the open turn presses Escape once.
 * Nothing is typed into the pane but the launch line, a host input's paste and Enter, and a card's or
 * a stop's keys (#PL-9, OV-4, OV-5), and the pane is never closed.
 */

/** The executor-internal open option of a pane open (the host cannot send `options`). */
export const PANE_OPTION = 'paneHost';

export const PANE_VERSION = 'pane-1';

const coded = (code: string, message: string, detail?: Record<string, unknown>) => Object.assign(new Error(message), { code, ...(detail ? { detail } : {}) });

/** What the binding journals as the start goes (HX-5 for tabs: at most one tab per open). */
export interface PaneHooks {
  /** Before `tab create` (fsynced). */
  tab(): void;
  tabDone(t: { server: string; tab: string; pane: string; terminal?: string }): void;
  /** Before the launch line (fsynced): the uuid is excluded from the observe scan from here on. */
  launch(l: { uuid: string; server: string; pane: string; terminal?: string; pid: number; launchId: string }): void;
  /** The launcher `exec`ed the terminal UI (not journaled: the closing notice says `exited` rather than `did not start`). */
  started?(): void;
}

export interface PaneOpenOption {
  pane: ExecPaneOpen;
  /** The driven instance the terminal UI is of. */
  instance: Instance;
  hooks: PaneHooks;
  /** How typed input's steps are journaled (step 2). */
  input?: InputOption;
  /** Set by a `start: "now"` open: how its start settled (`started`, or `waiting` at a startup screen). */
  started?: 'started' | 'waiting';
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
  /** Tests: typed input's pace. */
  inputPace?: Partial<InputPace>;
  /** Tests: the cards' pace. */
  cardsPace?: Partial<CardsPace>;
}

/** Pane sessions' caps: what one session takes is declared per session (`session.bound.observe`: `input`, `answers`, `interrupt`). */
export const PANE_CAPS: HarnessCaps = { ...OBSERVE_CAPS };

/** Signal 0: is the pid there. */
function alive(pid: number): boolean {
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
    // 1. Check.
    if (d.settings.herdr === 'off') throw coded('herdr_unavailable', 'herdr is off on this machine (observe.herdr: "off")', { reason: 'off' });
    const want = opt.pane.server ?? d.settings.server;
    const check = await d.herdr.check(want);
    if (!check.ok) throw coded('herdr_unavailable', `${check.message} on this machine`, { reason: check.reason, ...(want !== undefined ? { server: want } : {}) });
    const server = check.server;
    // 2. Tab: one per open, never asked again.
    const label = (opt.pane.label || opt.instance.name).slice(0, 40);
    opt.hooks.tab();
    const made = await d.herdr.tabCreate(server, { cwd: args.cwd, label });
    if (!made.ok) throw coded('pane_start_failed', `${made.message}; a tab may have opened on this machine: close it if it is empty`, { step: 'tab' });
    const tab = made.tab;
    opt.hooks.tabDone({ server: server.name, tab: tab.tab, pane: tab.pane, ...(tab.terminal ? { terminal: tab.terminal } : {}) });
    const where = paneWhere(server, tab.pane);
    // 3. Shell: at its prompt, nothing else in the foreground, before anything is typed.
    const until = Date.now() + pace.shellMs;
    let shellPid: number | undefined;
    for (;;) {
      const p = await d.herdr.processInfo(server, tab.pane);
      if (shellReady(p)) {
        shellPid = p.shellPid;
        break;
      }
      if (Date.now() >= until) break;
      await sleep(pace.pollMs);
    }
    if (shellPid === undefined) throw coded('pane_start_failed', `the new tab's shell never reached its prompt; the tab ${where} stays open: close it when you have read it`, { step: 'tab', pane: tab.pane });
    const s = new PaneSession({ deps: d, pace, args, opt, server, tab, shellPid });
    this.sessions.add(s);
    s.ended.then(() => this.sessions.delete(s));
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

  async dispose(): Promise<void> {
    await Promise.all([...this.sessions].map((s) => s.close('shutdown')));
  }
}

function paceOf(p: Partial<PacePane> | undefined): PacePane {
  return { pollMs: 250, shellMs: 10_000, reportMs: 10_000, herdrMs: 1000, runningMs: 250, idleMs: 1000, moveMs: 4000, ...p };
}

/** `herdr w1:p3`, with the server when it is not the default. */
export function paneWhere(server: PaneServer, pane: string): string {
  return `herdr ${server.isDefault ? '' : `${server.name} `}${pane}`;
}

interface SessionOptions {
  deps: PaneDeps;
  pace: PacePane;
  args: HarnessOpenArgs;
  opt: PaneOpenOption;
  server: PaneServer;
  tab: { tab: string; pane: string; terminal?: string };
  shellPid: number;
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
  /** The host's turn whose input is the initial prompt, until the transcript's first turn takes its id (its receipt). */
  private hostTurn: { turnId: string; mapped?: string; done?: boolean } | undefined;
  private parser: ClaudeTranscriptParser | undefined;
  private tail: JsonlTail | undefined;
  private waiting = false;
  /** The choiceless request open now (a startup screen, or herdr's `blocked`). */
  private blocked: { requestId: string; turnId?: string } | undefined;
  private blockedCount = 0;
  private declared = '';
  private reportedModel: string | undefined;
  /** The tab's pane id now: a move to another workspace gives it a new one (found again by its terminal id). */
  private paneId: string;
  private where: string;
  private readonly configDirs: string[];
  private readonly realCwd: string;
  /** Resolves when the start settles: up, at a startup screen, or gone before it was ready. */
  private readonly settledP: Promise<'started' | 'waiting' | 'failed'>;
  private settle!: (s: 'started' | 'waiting' | 'failed') => void;
  /** Typed input (step 2) and the receipts that make a native turn the host's (the first message's too). */
  private readonly input: PaneInput;
  /** Menus as cards and stop (step 3). */
  private readonly cards: PaneCards;
  /** herdr's last word on the agent: `blocked` (a menu may show). */
  private herdrBlocked = false;
  /** When herdr first said blocked in this period (the choiceless request waits `graceMs` for a card). */
  private blockedSince: number | undefined;

  constructor(private readonly o: SessionOptions) {
    this.ended = new Promise((r) => (this.endedResolve = r));
    this.settledP = new Promise((r) => (this.settle = r));
    void this.ended.then(() => this.settle('failed'));
    this.events = { [Symbol.asyncIterator]: () => this.stream() };
    this.paneId = o.tab.pane;
    this.where = paneWhere(o.server, o.tab.pane);
    let real = o.args.cwd;
    try {
      real = realpathSync(o.args.cwd);
    } catch {}
    this.realCwd = real;
    this.configDirs = [];
    const port = o.opt.input;
    // Only once it is up (ready), and only where step 2's journal is there to record each step first.
    // It must still hold the terminal UI this session launched: its process, its tab's terminal under this pane id (PL-9).
    const paneNow = (): InputPane | undefined => (this.phase === 'ready' && port ? herdrPane(o.deps.herdr, o.server, () => this.paneId, { alive: () => this.isAlive(), terminal: () => o.tab.terminal }) : undefined);
    this.input = new PaneInput({
      pane: paneNow,
      step: (st) => port!.step(st),
      emit: (events) => {
        for (const e of events) this.track(e);
      },
      nativeId: () => this.uuid,
      ...(o.deps.log ? { log: (level, msg) => o.deps.log!(level, `pane ${this.where}: ${msg}`) } : {}),
      ...(o.deps.inputPace ? { pace: o.deps.inputPace } : {}),
    });
    this.cards = new PaneCards({
      pane: () => (this.takesCards() ? paneNow() : undefined),
      key: port?.key ? (cid, key) => port.key!(cid, key) : undefined,
      emit: (events) => this.out(events),
      base: () => `m:${this.uuid ?? 'pane'}`,
      turn: () => (this.parser?.turnOpen ? this.parser.turnId : undefined),
      mark: () => this.parser?.toolResults,
      ...(port?.keyed ? { keyed: (cid: string) => port.keyed!(cid) } : {}),
      beforeOpen: () => this.resolveBlocked(),
      ...(o.deps.log ? { log: (level, msg) => o.deps.log!(level, `pane ${this.where}: ${msg}`) } : {}),
      ...(o.deps.cardsPace ? { pace: o.deps.cardsPace } : {}),
    });
  }

  /** The pane, in `ObservePane`'s shape. */
  pane(): { mux: 'herdr'; server: string; id: string } {
    return { mux: 'herdr', server: this.o.server.name, id: this.paneId };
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

  async startTurn(turnId: string, inputs: InputRecord[], _run?: RunSpec): Promise<void> {
    if (this.phase === 'pending') {
      // The first message is the terminal UI's initial prompt: text only, and some text (nothing is dropped unsaid).
      const other = inputs.flatMap((i) => i.content).find((c) => c.type !== 'text');
      if (other) throw coded('input_unavailable', `the first message of an agent in a herdr tab is text only (this one has ${other.type === 'image' ? 'an image' : other.type === 'audio' ? 'an audio file' : other.type === 'event' ? 'an event' : `a ${other.type}`}); nothing was started in ${this.where}: send it as text, the next message starts it`);
      const prompt = promptOf(inputs);
      if (prompt === undefined) throw coded('input_unavailable', `the first message of an agent in a herdr tab needs text; nothing was started in ${this.where}: the next message starts it`);
      if (Buffer.byteLength(prompt) > PANE_PROMPT_MAX) throw coded('pane_start_failed', `the first message is longer than ${PANE_PROMPT_MAX / 1024} KiB; nothing was started in ${this.where}: send a shorter one, the next message starts it`, { step: 'launch', pane: this.o.tab.pane });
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
    if (!(await this.cards.interrupt(`i:${turnId}`)))
      this.out([{ ts: Date.now(), level: 'primary', audience: 'status', durability: 'durable', body: { t: 'notice', code: 'other', message: `Stop was not pressed: ${this.where} shows neither a running turn nor its card's menu; stop it in its terminal` } } as HarnessEvent]);
  }

  /** Cards and stop here: once up, keys journaled, and a host that takes them (`InputOption.cards`: its `welcome` lists `respond`). */
  private takesCards(): boolean {
    return this.phase === 'ready' && this.o.opt.input?.key !== undefined && this.o.opt.input.cards?.() === true;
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
    const { deps: d, opt, server, tab, args } = this.o;
    this.phase = 'launching';
    const uuid = randomUUID();
    const launchId = randomId('l');
    let command: PaneCommand;
    try {
      command = claudePaneCommand(opt.instance, { uuid, run: args.run, ...(args.instructions !== undefined ? { instructions: args.instructions } : {}), ...(args.disallowedTools ? { disallowedTools: args.disallowedTools } : {}), ...(args.isolatedPosture !== undefined ? { isolatedPosture: args.isolatedPosture } : {}), ...(prompt !== undefined ? { prompt } : {}), ...(args.env ? { modelEnv: args.env } : {}), ...(args.unsetEnv ? { modelUnset: args.unsetEnv } : {}) }, d.env);
    } catch (e) {
      this.phase = 'pending';
      const err = e as Error;
      throw Object.assign(err, { message: `${err.message}; nothing was started in ${this.where}: the next message tries again`, detail: { step: 'launch', pane: tab.pane } });
    }
    if (this.closing) throw coded('pane_start_failed', `the executor stopped following this session before its launch; nothing was started in ${this.where}`, { step: 'launch', pane: tab.pane });
    // The pid the launcher and then the terminal UI keep (the shell's): with the uuid, how the observe scan knows it (§5.2 step 4).
    opt.hooks.launch({ uuid, server: server.name, pane: tab.pane, ...(tab.terminal ? { terminal: tab.terminal } : {}), pid: this.o.shellPid, launchId });
    this.uuid = uuid;
    this.command = command;
    this.launchId = launchId;
    const fail = (why: string): never => {
      // The session ends here: the binding closes (`did not start`), its harness slot is free, and a later input is not taken as if it ran.
      this.finish();
      throw coded('pane_start_failed', `${why}; the tab ${this.where} stays open: close it when you have read it. This session cannot start again: create a new one`, { step: 'launch', pane: tab.pane });
    };
    const outcome = new Promise<LaunchOutcome>((done) =>
      d.launcher.expect(launchId, {
        ttlMs: this.o.pace.reportMs,
        accept: (r) => {
          // Bound by explicit id (step 5): the root pane of this tab, the shell herdr reported for it.
          if (r.pane !== tab.pane) return { ok: false, reason: `the launcher runs in pane ${r.pane ?? '(none)'}, not ${tab.pane}` };
          if (r.pid !== this.o.shellPid) return { ok: false, reason: `the launcher is pid ${r.pid}, not the shell ${this.o.shellPid} of ${tab.pane}` };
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
    d.log?.('info', `pane ${this.where}: ${opt.instance.name} started on session ${uuid} (pid ${report.pid})`);
    for (const dir of [command.env.CLAUDE_CONFIG_DIR, ...(d.settings.claudeConfigDirs ?? defaultClaudeConfigDirs(command.env))]) if (dir && !this.configDirs.includes(dir)) this.configDirs.push(dir);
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

  private finish(): void {
    if (this.done) return;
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

  // ---- declaration ----

  private declaration(): ObserveDeclaration {
    const input = this.phase === 'ready' && this.o.opt.input !== undefined;
    const keys = input && this.takesCards();
    const extra = this.command?.note ? ` (${this.command.note})` : '';
    return {
      input: input ? 'pane' : 'none',
      answers: keys ? 'screen' : 'none',
      interrupt: keys ? 'keys' : 'none',
      fidelity: 'transcript',
      where: this.where,
      pane: this.pane(),
      origin: 'pane',
      ...(this.waiting && this.phase !== 'ready' ? { starting: true, note: `answer the screen in ${this.where} first` } : { note: input ? `messages are typed into ${this.where}${extra}` : `type in ${this.where}${extra}` }),
    };
  }

  /** `session.bound` with the declaration, when it changed. */
  private bound(): void {
    const observe = this.declaration();
    const text = JSON.stringify(observe);
    if (text === this.declared) return;
    this.declared = text;
    this.push({ ts: Date.now(), level: 'primary', audience: 'status', durability: 'durable', body: { t: 'session.bound', nativeId: this.uuid!, observe } });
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

  private async run(): Promise<void> {
    const { pace, deps } = this.o;
    const startedAt = Date.now();
    let lastHerdr = 0;
    let lastMove = Date.now();
    // Step 6: ready when the registry names the uuid; a startup screen waits while the process lives.
    while (!this.closing && !this.done) {
      if (!this.isAlive()) {
        this.exitedBeforeReady();
        return this.finish();
      }
      if (this.registry()?.ours) break;
      let blocked = false;
      if (Date.now() - lastHerdr >= pace.herdrMs) {
        lastHerdr = Date.now();
        blocked = (await deps.herdr.agentStatus(this.o.server, this.paneId)) === 'blocked';
      }
      if (!this.waiting && (blocked || Date.now() - startedAt >= deps.settings.startTimeoutMs)) {
        this.waiting = true;
        this.bound();
        this.openBlocked('Claude Code is waiting at a startup screen in its terminal', `Answer it in its terminal, ${this.where}.`);
        this.settle('waiting');
      }
      await this.pause(pace.pollMs);
    }
    if (this.closing || this.done) return;
    this.phase = 'ready';
    this.resolveBlocked();
    this.bound();
    this.settle('started');
    // The transcript: read from its start (the whole conversation is this session's).
    while (!this.closing && !this.done) {
      if (!this.tail) {
        const path = this.transcript();
        if (path) {
          this.tail = new JsonlTail(path, { skipPrefixes: CLAUDE_SKIP_PREFIXES, keyOf: claudeKey, log: (m) => deps.log?.('debug', `pane ${this.where}: ${m}`) }, 0);
          this.parser = new ClaudeTranscriptParser({ fileKey: fileKeyOf(this.uuid!, path), cwd: this.realCwd });
        }
      }
      this.drain();
      const live = this.isAlive();
      if (!live) {
        this.drain();
        this.resolveBlocked();
        this.cards.drop();
        this.out(this.parser?.end('process_exited') ?? []);
        this.endHostTurn();
        this.input.exited(this.where);
        break;
      }
      if (this.registry()?.status === 'idle') {
        this.out(this.parser?.idle() ?? []);
        this.input.idle();
      }
      // The host's features may change with its link (cards: `welcome`): declared again when they do.
      this.bound();
      await this.input.poll();
      // Menus as cards (step 3): read while herdr says it is blocked, or while a card is open.
      await this.cards.poll(this.herdrBlocked);
      if (Date.now() - lastMove >= pace.moveMs) {
        lastMove = Date.now();
        await this.followMove();
      }
      if (Date.now() - lastHerdr >= pace.herdrMs) {
        lastHerdr = Date.now();
        const status = await deps.herdr.agentStatus(this.o.server, this.paneId);
        this.herdrBlocked = status === 'blocked';
        if (status === 'blocked') {
          this.blockedSince ??= Date.now();
          // A card shows what it waits for: no choiceless request beside it, nor one a card would replace at once (a card that closed: it opens again, a new id).
          const grace = this.takesCards() && Date.now() - this.blockedSince < this.cards.graceMs;
          if (!this.blocked && !this.cards.busy && !grace) this.openBlocked('Claude Code is waiting for an answer in its terminal', `Waiting for an answer in its terminal (${this.where}).`);
        } else if (status !== undefined) {
          this.blockedSince = undefined;
          this.resolveBlocked();
        }
      }
      await this.pause(this.parser?.turnOpen || this.input.busy ? pace.runningMs : pace.idleMs);
    }
    this.finish();
  }

  /**
   * A move (step 1b; observe-only §3.4's "pane moved" row): the tab's terminal under another pane id
   * is the same pane, declared again with its new id (`session.bound`, so placement and every
   * client follow it). A terminal herdr does not list (gone, or herdr answered nothing) changes
   * nothing: the process decides when the session ends.
   */
  private async followMove(): Promise<void> {
    const terminal = this.o.tab.terminal;
    if (terminal === undefined) return;
    const now = await this.o.deps.herdr.paneOfTerminal(this.o.server, terminal);
    if (now === undefined || now === this.paneId) return;
    this.o.deps.log?.('info', `pane ${this.where}: moved to ${now} (terminal ${terminal})`);
    this.paneId = now;
    this.where = paneWhere(this.o.server, now);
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
        continue;
      }
      for (const l of r.lines) {
        // The receipts (observe-only §5.3 step 6): the first message's turn, a typed input's turn.
        for (const e of this.input.lineEvents(l.value, l.offset, this.parser.line(l.value))) this.track(e);
        this.reportModel();
      }
      if (!r.lines.length) return;
    }
  }

  /** What the terminal UI runs, from its main-thread assistant lines (`placement.modelId`): `session.ready` when it changes. */
  private reportModel(): void {
    const model = this.parser?.modelId;
    if (model === undefined || model === this.reportedModel) return;
    this.reportedModel = model;
    this.push({ ts: Date.now(), level: 'debug', audience: 'internal', durability: 'durable', body: { t: 'session.ready', nativeId: this.uuid!, model } });
  }

  /** Events no line gave (the idle signal, the exit), with the host turn's id where a native turn is a host turn. */
  private out(events: HarnessEvent[]): void {
    for (const e of events) this.track(this.input.rewrite(e));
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
    this.push({ ts: Date.now(), turnId: h.turnId, level: 'primary', audience: 'status', durability: 'durable', body: { t: 'turn.completed', turnId: h.turnId, status: 'ambiguous', error: { code: 'process_exited', retryable: false, message: `the agent in ${this.where} exited before it took the message` } } });
  }

  /** Gone before it was ready: `pane_start_failed exited`, on the host's turn when there is one. */
  private exitedBeforeReady(): void {
    this.resolveBlocked();
    const message = `the agent in ${this.where} exited before it was ready; the tab ended with it`;
    const h = this.hostTurn;
    if (h && !h.done) {
      h.done = true;
      this.push({ ts: Date.now(), turnId: h.turnId, level: 'primary', audience: 'status', durability: 'durable', body: { t: 'turn.completed', turnId: h.turnId, status: 'failed', error: { code: 'pane_start_failed', retryable: false, message } } });
    }
  }

  private openBlocked(title: string, text: string): void {
    if (this.blocked) return;
    const turnId = this.hostTurn && !this.hostTurn.done ? this.hostTurn.turnId : (this.input.hostOf(this.parser?.turnId) ?? this.parser?.turnId);
    this.blockedCount += 1;
    const requestId = `b:${this.uuid}:${this.blockedCount}`;
    this.blocked = { requestId, ...(turnId ? { turnId } : {}) };
    this.push({
      ts: Date.now(),
      ...(turnId ? { turnId } : {}),
      level: 'primary',
      audience: 'status',
      durability: 'durable',
      body: { t: 'request.opened', requestId, kind: 'question', title, risk: {}, questions: [{ id: 'blocked', text }], allowedDecisions: [], allowAlways: false, defaultDeny: false },
    } as HarnessEvent);
  }

  private resolveBlocked(): void {
    const b = this.blocked;
    if (!b) return;
    this.blocked = undefined;
    this.push({ ts: Date.now(), ...(b.turnId ? { turnId: b.turnId } : {}), level: 'detail', audience: 'status', durability: 'durable', body: { t: 'request.resolved', requestId: b.requestId, decision: null, by: { kind: 'harness' } } } as HarnessEvent);
  }
}
