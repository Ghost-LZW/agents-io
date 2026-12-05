import { HarnessServer, type HarnessServerRequest } from '@agents-io/harness-jsonl-bridge';
import {
  EXEC_ERRORS,
  EXEC_FEATURES,
  EXEC_HOST_FEATURES,
  EXEC_LIMITS,
  EXEC_OBSERVED_LIMITS,
  execError,
  type ExecAck,
  type ExecBye,
  type ExecCmd,
  type ExecError,
  type ExecEv,
  type ExecExecutorFrame,
  type ExecHello,
  type ExecHelloBinding,
  type ExecInventoryEntry,
  type ExecOpenCmd,
  type ExecQuery,
  type ExecRack,
  type ExecRes,
  type ExecRespondCmd,
  type ExecResume,
  type ExecStartTurnCmd,
  type ExecWelcome,
  type HarnessDeclares,
  type HarnessEvent,
  type HarnessOpenArgs,
  type ModelSourceError,
  type ModelSourceResult,
  type ProbeResult,
  type RunSpec,
  sameModelProcess,
} from '@agents-io/protocol';
import type { ExecutorConfig, Instance } from './config.js';
import { randomId } from './ids.js';
import { eventBytes, isOpen, Journal, type BindingState, type EvRecord, type EventClass, type JournalRecord, type ObsRecordCursor } from './journal.js';
import { instanceOf, openBodyOf, planOpen, refusedField, runFor, type OpenBody } from './open-args.js';
import { answerQuery, paneInfo, shortenHome, type QueryModels } from './query.js';
import { hasProcessSettings, ModelSource, type Resolution } from './models.js';
import type { Observer } from './observe/observer.js';
import type { InputRes, InputState } from './observe/input.js';
import { INPUT_OPTION, isObsCursor, OBSERVE_CURSOR_OPTION, type InputOption } from './observe/session.js';
import { PANE_OPTION, PaneHarness, type PaneDeps, type PaneOpenOption } from './pane/session.js';

/*
 * One host's bindings on this executor (docs/design/host-executor §5, §6, §7.2): the host's
 * commands applied at most once through the journal, the harness sessions behind them on
 * `HarnessServer` (one per harness instance, the session key is the opaque `bid`), and their
 * durable events numbered gaplessly per binding, journaled, then sent within the host's window.
 * It knows no sockets: a link attaches, gets frames through `send`, and detaches when it drops; a
 * drop never touches a session (§7.2).
 *
 * Observe instances (docs/design/observe-only §2.2, §4.6) run behind the same path: their inventory
 * entries say `mode: "observe"`; `hello.observed` and the `observed` frame carry the executor's list
 * of terminal agents (at most one frame per 2 s); an `open` of one gets the last transcript cursor
 * this journal has for its native id; each event's cursor (`native.obs`) goes into its `ev` record
 * and never on the wire; every observe binding is reopened at start and on a host's `resume`, from
 * its last cursor, since a read-only session gets no `startTurn` that would rebuild it.
 *
 * Pane-hosted bindings (docs/design/session-placement §5.2, step 1a; feature `pane`): an `open`
 * with `pane` runs on the instance's `PaneHarness` (served as `pane:<instance>`, never in the
 * inventory): a new herdr tab, the terminal UI launched there, the binding bound from the
 * launcher's report. Its steps are journaled under the open's `cid` (`tab`, `tab.done`, `launch`);
 * an open whose `tab` is journaled is never asked for a second tab; one that names the esid of a
 * pane binding this process follows is rebound like any live binding (a host restart). Read only in step 1a: a
 * `startTurn` after the first is `input_unavailable`, and a pane binding is never rebuilt (its
 * terminal UI is herdr's child, not this process's; following it again after a restart is §5.6
 * step 1c).
 *
 * Typed input into a pane (docs/design/observe-only §5.3, §5.4 increment 4; session-placement §5.6
 * step 2): an observe or pane binding's session gets a journal port (`paneInput`, executor-internal):
 * its steps `intent`, `pasted`, `entered` are journaled (fsync) before their bytes, and a receipt's
 * result (`native.input` on the event it came with) right after that event. At start the open turns
 * of an observe binding with such a delivery are left to its reopen (the receipt in the transcript
 * says how they ended, never typed again); a pane binding's are settled as any (it is not reopened).
 *
 * Cards and stop in a pane (observe-only §6, §5.7 increment 5; session-placement §5.6 step 3; feature
 * `respond`): the same port journals each key (`key`, fsync) under its command's `cid` before it is
 * pressed (`r:<requestId>` a card's answer, `i:<turnId>` a stop). A `respond` or `interrupt` whose
 * cid has a journaled key and no result (a crash while it pressed) is never run again: `respond`
 * answers `unknown` (and a card the cursor kept for it is not kept: the menu still there gets a fresh
 * card), `interrupt` `interrupting`. Sessions declare cards and stop only while the host's `welcome`
 * lists the host feature `respond` (`EXEC_HOST_FEATURES`). An `interrupt` of an observe or pane binding goes
 * to its session also for a turn the host did not dispatch (a turn typed in the terminal): the
 * session presses Escape only for the turn its transcript has open (PR-3).
 */

export const EXEC_IMPL_VERSION = '0.1.0';

export type ExecLog = (level: 'debug' | 'info' | 'warn' | 'error' | 'fatal', msg: string, data?: unknown) => void;

/** What a link gives the host runtime. */
export interface LinkPort {
  send(frame: ExecExecutorFrame): void;
  /** End the link (a protocol error, a stale host). */
  close(code: number, reason: string): void;
}

/** Bodies that are control (class A, §6.1); other durable bodies are content (class B). */
const CLASS_A = new Set(['session.bound', 'turn.started', 'turn.adopted', 'turn.completed', 'turn.delivery_added', 'input.consumed', 'request.opened', 'request.resolved', 'usage', 'notice']);

const classOf = (e: HarnessEvent): EventClass => (CLASS_A.has(e.body.t) ? 'A' : 'B');

class Timeout extends Error {}

function bounded<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([p, new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new Timeout(`no answer in ${ms} ms`)), ms)))]).finally(() => clearTimeout(timer));
}

/** An adapter's error as a command error: its own code when it is one of ours, else `fallback`. */
function adapterError(err: unknown, fallback: keyof typeof EXEC_ERRORS): ExecError {
  const code = (err as { code?: unknown } | null)?.code;
  const detail = (err as { detail?: unknown } | null)?.detail;
  const message = err instanceof Error ? err.message : String(err);
  const d = detail && typeof detail === 'object' && !Array.isArray(detail) ? (detail as Record<string, unknown>) : undefined;
  return typeof code === 'string' && code in EXEC_ERRORS ? execError(code as keyof typeof EXEC_ERRORS, message, d) : execError(fallback, message);
}

interface Served {
  instance: string;
  server: HarnessServer;
  probe: Promise<ProbeResult>;
}

interface Live {
  instance: string;
  /** Turns asked to stop whose `turn.completed` has not come yet. */
  interrupting: Set<string>;
}

export interface HostRuntimeOptions {
  hostId: string;
  journal: Journal;
  config: ExecutorConfig;
  log: ExecLog;
  /** This process (`hello.instanceId`). */
  instanceId?: string;
  /** Tests: shorter adapter deadlines. */
  adapterDeadlineMs?: { open: number; other: number };
  busyHoldMs?: number;
  /** The executor's terminal agents (observe-only), when observing is on. */
  observer?: Observer;
  /** Feature `pane`: what a pane open needs (herdr, the launcher's socket, this program); the settings are the config's. */
  pane?: Omit<PaneDeps, 'settings'>;
  /** Feature `models`: this machine's resolver (default: the config's `models` section). */
  models?: ModelSource;
}

export class HostRuntime {
  readonly hostId: string;
  readonly journal: Journal;
  readonly instanceId: string;
  private readonly cfg: ExecutorConfig;
  private readonly log: ExecLog;
  private readonly deadlines: { open: number; other: number };
  private readonly busyHoldMs: number;
  private readonly servers = new Map<string, Served>();
  /** Bindings whose harness session is open in this process. */
  private readonly live = new Map<string, Live>();
  /** Per binding: its commands run one after another, in the order they came (the host sends them in `n` order). */
  private readonly chains = new Map<string, Promise<void>>();
  private readonly turnWaiters = new Map<string, Array<() => void>>();
  /** Events of a binding whose open has not been answered yet: emitted once its `bind` record is written. */
  private readonly opening = new Map<string, HarnessEvent[]>();
  private inventoryCache: ExecInventoryEntry[] | undefined;

  // The attached link and what it has been sent.
  private link: LinkPort | undefined;
  private synced = false;
  private window: { events: number; bytes: number } = { ...EXEC_LIMITS.window };
  /** Per binding: the highest `x` sent on this link. */
  private readonly sentX = new Map<string, number>();
  /** Per binding: the highest `x` known to be on disk. */
  private readonly durableX = new Map<string, number>();
  /** Per binding: the `lastX` `hello` reported; its resent commands wait until the replay reached it (§5.2). */
  private readonly replayTo = new Map<string, number>();
  private replayWaiters: Array<{ bid: string; done: () => void }> = [];
  private readonly outQ: ExecExecutorFrame[] = [];
  private flushScheduled = false;
  private stopped = false;
  /**
   * The last host's `welcome.features` (kept while the link is down): pane sessions declare cards and
   * stop only while it lists `respond` (an older host's lane would decide a card by policy).
   */
  private hostFeatures: ReadonlySet<string> = new Set();
  private readonly observer: Observer | undefined;
  /** The `observed` rev this link has; a newer one goes out at most every `EXEC_OBSERVED_LIMITS.minMs`. */
  private sentRev = -1;
  private observedTimer: NodeJS.Timeout | undefined;
  private lastObservedAt = 0;
  private unwatch: (() => void) | undefined;
  private readonly paneDeps: PaneDeps | undefined;
  /** `pane:<instance>` → the instance's pane harness, made on first use (not in the config's instances, not in the inventory). */
  private readonly paneInstances = new Map<string, Instance>();
  /** Pane starts this process made, by binding: whether its terminal UI was `exec`ed (the closing notice says `exited` or `did not start`). */
  private readonly paneHere = new Map<string, boolean>();
  /** Feature `models` (session-placement §2.3): this machine's resolver. */
  readonly models: ModelSource;
  /** Per binding: the resolution its open used (in memory only, PL-2; re-run at an open, a rebuild and a `place.check` with its `bid`). */
  private readonly resolved = new Map<string, Resolution>();
  /**
   * Per binding: what the last `place.check` with that `bid` resolved, for the `startTurn` that
   * follows a change (no command at turn time). One per binding, dropped with the binding (PL-2).
   */
  private readonly checkedModels = new Map<string, Resolution>();
  /** A binding's harness on a process of its own for its resolved model (`modelLaunch: 'own-process'`), by its served name. */
  private readonly modelInstances = new Map<string, Instance>();

  constructor(o: HostRuntimeOptions) {
    this.hostId = o.hostId;
    this.journal = o.journal;
    this.cfg = o.config;
    this.log = o.log;
    this.instanceId = o.instanceId ?? randomId('i');
    this.deadlines = o.adapterDeadlineMs ?? EXEC_LIMITS.adapterDeadlineMs;
    this.busyHoldMs = o.busyHoldMs ?? EXEC_LIMITS.busyHoldMs;
    for (const b of this.journal.bindings.values()) this.durableX.set(b.bid, b.lastX);
    this.observer = o.observer;
    this.unwatch = this.observer?.onChange(() => this.sendObserved());
    this.paneDeps = o.pane && o.config.pane ? { ...o.pane, settings: o.config.pane } : undefined;
    this.models = o.models ?? new ModelSource(o.config, o.log);
  }

  // ---- model names (docs/design/session-placement §2.3, feature `models`) -------------

  /** What an instance's adapter declares (its `modelLaunch` and allowlist), from its probe. */
  private async declaresOf(inst: Instance): Promise<HarnessDeclares> {
    return (await this.served(inst).probe).declares ?? {};
  }

  private async resolveFor(name: string, inst: Instance): Promise<ModelSourceResult<Resolution>> {
    let declares: HarnessDeclares;
    try {
      declares = await this.declaresOf(inst);
    } catch (err) {
      return { ok: false, error: { code: 'model_unavailable', message: `${inst.name} cannot start on this machine: ${err instanceof Error ? err.message : String(err)}`, detail: { model: name } } };
    }
    return this.models.resolve(name, inst, declares);
  }

  /** What the queries ask of the resolver (`models.list`, `place.check` with `namedModel` / `bid`). */
  private queryModels(): QueryModels {
    return {
      list: async () => {
        if (!this.models.configured) return { source: { state: 'none' }, models: [] };
        const l = await this.models.listNow();
        if (!l.ok) return { source: { state: 'failed', message: l.error.message, ...(l.error.detail.stderr !== undefined ? { stderr: l.error.detail.stderr } : {}) }, models: [] };
        return {
          source: { state: 'ok' },
          models: l.value.map((e) => ({
            name: e.name,
            harness: e.harness,
            ready: e.ready !== false,
            ...(e.why !== undefined ? { why: e.why } : {}),
            ...(e.description !== undefined ? { description: e.description } : {}),
            ...(e.profile !== undefined ? { profile: e.profile } : {}),
            ...(e.model !== undefined ? { model: e.model } : {}),
            ...(e.effort !== undefined ? { effort: e.effort } : {}),
          })),
        };
      },
      entry: (name) => this.models.entry(name),
      check: async (name, inst, bid) => {
        const r = await this.resolveFor(name, inst);
        if (!r.ok) return r;
        if (bid === undefined) return { ok: true, value: { model: r.value.view } };
        // Kept for the `startTurn` of that binding that names it next (no command at turn time); only while it is open.
        if (this.journal.bindings.has(bid)) this.checkedModels.set(bid, r.value);
        const cur = this.resolved.get(bid);
        const same = (cur?.instance ?? this.journal.bindings.get(bid)?.harness) === inst.name && sameModelProcess(cur?.settings, r.value.settings);
        return { ok: true, value: { model: r.value.view, process: same ? 'same' : 'differs' } };
      },
    };
  }

  /** Per binding: the served name of its harness on a process of its own (`modelLaunch: 'own-process'`), while it has one. */
  private readonly ownServed = new Map<string, string>();
  private ownSeq = 0;

  /**
   * The open's arguments with a resolved model (§2.3): `model` from the resolution (over the host's
   * and the instance's), `effort` the host's run first (the session's choice), then the
   * resolution's; the process settings through the adapter's `modelLaunch`: per open (`'open'`, and
   * a pane's launcher), or a process of the binding's own (`'own-process'`, served as
   * `<instance>#<bid>`, ended with the binding).
   */
  private async withModel(
    bid: string,
    inst: Instance,
    args: Omit<HarnessOpenArgs, 'sessionKey' | 'generation'>,
    sent: RunSpec,
    r: Resolution,
    pane: boolean,
  ): Promise<{ ok: true; instance: Instance; args: Omit<HarnessOpenArgs, 'sessionKey' | 'generation'> } | { ok: false; error: ExecError }> {
    const effort = sent.effort ?? r.effort ?? args.run.effort;
    const run: RunSpec = { ...args.run, ...(r.model !== undefined ? { model: r.model } : {}), ...(effort !== undefined ? { effort } : {}) };
    const s = r.settings;
    const perOpen = {
      ...args,
      run,
      ...(Object.keys(s.env).length ? { env: { ...s.env } } : {}),
      ...(s.unset.length ? { unsetEnv: [...s.unset] } : {}),
      ...(s.launchArgs.length ? { launchArgs: [...s.launchArgs] } : {}),
    };
    const declares = await this.declaresOf(inst);
    if (pane || declares.modelLaunch === 'open' || !hasProcessSettings(s)) return { ok: true, instance: inst, args: perOpen };
    const base = inst.adapter(this.log);
    // Its settings would reach no process: refused rather than run on the instance's own endpoint.
    if (declares.modelLaunch !== 'own-process' || typeof base.ownProcess !== 'function')
      return { ok: false, error: execError('model_unavailable', `${inst.kind} on this machine (${inst.name}) cannot take a resolved model's settings`, { model: r.name, kind: inst.kind, reason: 'model_launch' }) };
    // A new name per open: the binding's previous process is closed by `openSession` (another instance), never reused.
    const name = `${inst.name}#${bid}#${++this.ownSeq}`;
    let adapter: ReturnType<Instance['adapter']> | undefined;
    const own: Instance = { ...inst, name, adapter: () => (adapter ??= base.ownProcess!({ env: { ...s.env }, cwd: args.cwd, unsetEnv: [...s.unset], launchArgs: [...s.launchArgs] })) };
    this.modelInstances.set(name, own);
    this.ownServed.set(bid, name);
    return { ok: true, instance: own, args: { ...args, run } };
  }

  /** Stop a binding's own-process harness (its binding closed, or it is replaced). */
  private async dropModelInstance(name: string): Promise<void> {
    if (!this.modelInstances.delete(name)) return;
    const s = this.servers.get(name);
    this.servers.delete(name);
    await s?.server.stop().catch(() => undefined);
  }

  /** A resolution's `warn` lines as one notice of the binding (`model_warn`), at the open that resolved it. */
  private warnModel(b: BindingState, r: Resolution): void {
    if (!r.warn.length) return;
    this.emit(b, { ts: Date.now(), level: 'detail', audience: 'status', durability: 'durable', body: { t: 'notice', code: 'model_warn', message: `${r.name}: ${r.warn.join('; ')}`.slice(0, 2000) } });
  }

  // ---- panes (docs/design/session-placement §5.2) -------------------------

  /** The pane harness of a driven instance (`pane:<name>`). */
  private paneInstance(inst: Instance): Instance {
    const name = `pane:${inst.name}`;
    let p = this.paneInstances.get(name);
    if (p) return p;
    const deps = this.paneDeps!;
    let adapter: PaneHarness | undefined;
    p = { ...inst, name, adapter: (log) => (adapter ??= new PaneHarness(name, { ...deps, log: (level, msg) => log(level, `${name}: ${msg}`) })) };
    this.paneInstances.set(name, p);
    return p;
  }

  /** An instance by the name a live binding runs on: the config's, or a pane harness. */
  private instanceNamed(name: string): Instance | undefined {
    return this.cfg.instances.get(name) ?? this.paneInstances.get(name) ?? this.modelInstances.get(name);
  }

  /** `herdr w1:p3` of a pane binding, from its journaled start. */
  private paneWhere(bid: string): string {
    const p = this.journal.panes.get(bid);
    return p?.pane ? `herdr ${p.server && p.server !== 'default' ? `${p.server} ` : ''}${p.pane}` : 'its herdr tab';
  }

  // ---- typed input (docs/design/observe-only §5.3, §5.4) ------------------

  /** The journal port of a binding's typed input: each step on disk (fsync) before its bytes. */
  private inputPort(bid: string, resume?: InputState[]): InputOption {
    return {
      step: (st) => {
        // Stopping: no new intent and no Enter; a paste already sent is still recorded (a restart then says it may be in the box).
        if (this.stopped && st.step !== 'pasted') throw Object.assign(new Error(`the executor is stopping${st.step === 'intent' ? '; nothing was typed' : ''}`), { code: 'input_unavailable' });
        this.journal.append({ k: 'input', bid, ...st }, true);
      },
      key: (cid, key) => {
        // A card's or a stop's key (OV-5): on disk before it is pressed; none while stopping.
        if (this.stopped) throw Object.assign(new Error('the executor is stopping; nothing was pressed'), { code: 'stale_request' });
        this.journal.append({ k: 'key', bid, cid, key }, true);
      },
      keyed: (cid) => this.journal.bindings.get(bid)?.keyed.has(cid) === true,
      cards: () => this.hostFeatures.has(EXEC_HOST_FEATURES.respond),
      ...(resume?.length ? { resume } : {}),
    };
  }

  /** Deliveries of a binding whose host turn is open: what a reopen looks for (a result `accepted` keeps its mapping). */
  private openInputs(b: BindingState): InputState[] {
    return [...b.inputs.values()].filter((x) => {
      const t = b.turns.get(x.turnId);
      return t !== undefined && isOpen(t) && (x.res === undefined || x.res.state === 'accepted');
    });
  }

  // ---- observe (docs/design/observe-only §2.5, §4.6) ----------------------

  private isObserve(harness: string): boolean {
    return this.cfg.instances.get(harness)?.mode === 'observe';
  }

  /** The `observed` frame when the list changed since this link last had it, at most every 2 s. */
  private sendObserved(): void {
    const link = this.link;
    if (!link || !this.synced || !this.observer || this.observer.rev === this.sentRev || this.observedTimer) return;
    const wait = this.lastObservedAt + EXEC_OBSERVED_LIMITS.minMs - Date.now();
    if (wait > 0) {
      this.observedTimer = setTimeout(() => {
        this.observedTimer = undefined;
        this.sendObserved();
      }, wait);
      this.observedTimer.unref();
      return;
    }
    this.lastObservedAt = Date.now();
    this.sentRev = this.observer.rev;
    link.send({ t: 'observed', rev: this.observer.rev, list: this.observer.entries() });
  }

  /**
   * Reopen the observe bindings whose sessions are not open in this process (at start, and on a
   * host's `resume` that keeps them): from the last cursor, so nothing is sent twice. One that cannot
   * be reopened (its terminal agent exited and its transcript is gone) ends with `closed`.
   */
  async reopenObserved(): Promise<void> {
    for (const b of [...this.journal.bindings.values()]) {
      if (!this.isObserve(b.harness) || b.ended || this.live.has(b.bid) || this.opening.has(b.bid) || b.nativeId === undefined) continue;
      const inst = this.cfg.instances.get(b.harness)!;
      const cursor = b.obs ?? this.journal.obsCursors.get(`${b.harness}:${b.nativeId}`);
      const pending = this.openInputs(b);
      const options = { ...(cursor ? { [OBSERVE_CURSOR_OPTION]: cursor } : {}), [INPUT_OPTION]: this.inputPort(b.bid, pending) };
      const opened = await this.openSession(b.bid, b.gen, inst, { cwd: '/', run: runFor(b.open.run, inst), resume: b.nativeId, options });
      if (opened.ok) {
        this.opened(b);
        continue;
      }
      this.log('warn', `observed session ${b.bid} could not be reopened: ${opened.error.message}`);
      // Its typed inputs' turns (left open by `settleOrphans` for this reopen) end here: never typed again.
      for (const x of pending)
        this.emit(b, { ts: Date.now(), turnId: x.turnId, level: 'primary', audience: 'status', durability: 'durable', body: { t: 'turn.completed', turnId: x.turnId, status: 'ambiguous', error: { code: 'delivery_unconfirmed', retryable: false, message: 'the executor restarted while this message was typed into the terminal, and the terminal agent is gone; it is not typed again' } } });
      this.emit(b, { ts: Date.now(), level: 'primary', audience: 'status', durability: 'durable', body: { t: 'notice', code: 'other', message: 'the terminal agent exited' } }, { reason: 'the terminal agent exited' });
    }
    this.flushNow();
  }

  /**
   * At start after a crash or an upgrade (§7.2): the harness sessions died with the process, so
   * every turn the journal shows started (an intent) and not ended gets `turn.completed ambiguous
   * executor_restarted`, journaled as class A. Its binding is rebuilt with `resume` on the next
   * command. Nothing is ever started again.
   */
  settleOrphans(): void {
    for (const b of this.journal.bindings.values()) {
      // An observe binding that is reopened: its typed inputs' turns end by their receipts (observe-only §5.4).
      const reopened = this.isObserve(b.harness) && !b.ended && b.nativeId !== undefined ? new Set(this.openInputs(b).map((x) => x.turnId)) : new Set<string>();
      for (const t of b.turns.values()) {
        if (t.state !== 'intent' && t.state !== 'accepted' && t.state !== 'running') continue;
        if (t.inst === this.instanceId) continue;
        if (reopened.has(t.turnId)) continue;
        this.emit(b, {
          ts: Date.now(),
          turnId: t.turnId,
          level: 'primary',
          audience: 'status',
          durability: 'durable',
          body: {
            t: 'turn.completed',
            turnId: t.turnId,
            status: 'ambiguous',
            error: { code: 'executor_restarted', retryable: false, message: 'the executor restarted while this turn was running; it may have done part of the work; it is not rerun' },
          },
        });
      }
    }
    this.flushNow();
  }

  // ---- link lifecycle -----------------------------------------------------

  /** A link authenticated: `welcome` is the first frame. Answers whether to go on (and sends `hello`), or a `bye`. */
  async welcome(link: LinkPort, w: ExecWelcome): Promise<boolean> {
    if (w.hostId !== this.hostId) {
      this.log('error', `the host at this address is ${w.hostId}, not ${this.hostId} that this machine joined; check the url in the executor config`);
      link.close(4400, 'wrong host');
      return false;
    }
    if (w.hostEpoch < this.journal.seenEpoch) {
      const bye: ExecBye = { t: 'bye', reason: 'stale_host_epoch', seen: this.journal.seenEpoch };
      link.send(bye);
      link.close(1000, 'stale_host_epoch');
      return false;
    }
    if (w.hostEpoch > this.journal.seenEpoch) this.journal.append({ k: 'epoch', he: w.hostEpoch }, true);
    this.link = link;
    this.synced = false;
    this.window = { ...w.limits.window };
    this.hostFeatures = new Set(w.features);
    this.sentX.clear();
    this.replayTo.clear();
    link.send(await this.hello());
    return true;
  }

  /** The link dropped. Sessions go on; their events go to the journal and wait (§7.2). */
  detach(link: LinkPort): void {
    if (this.link !== link) return;
    this.link = undefined;
    this.synced = false;
    this.outQ.length = 0;
    // Commands waiting for a replay on this link run when the next link's replay catches up.
  }

  /** `resume` (§5.2): store `syncN` first, trim to the host's cursors, close what it no longer has, then replay. */
  async resume(r: ExecResume): Promise<void> {
    this.journal.append({ k: 'sync', syncN: r.syncN }, true);
    for (const [bid, verdict] of Object.entries(r.bindings)) {
      if (verdict !== 'close' || !this.journal.bindings.has(bid)) continue;
      await this.closeLive(bid, 'the host no longer has this session');
      this.journal.append({ k: 'forget', bid }, true);
      this.sentX.delete(bid);
      this.durableX.delete(bid);
    }
    for (const b of this.journal.bindings.values()) {
      const acked = r.acks[b.bid] ?? 0;
      if (acked > b.ackX) this.journal.append({ k: 'ack', bid: b.bid, x: acked });
      if (acked > b.lastX) {
        // The host has more of this binding than the journal (it was rolled back): new events continue above the host's.
        this.log('warn', `binding ${b.bid}: the host has events up to ${acked}, this journal only to ${b.lastX}`);
        b.lastX = acked;
      }
      if (acked < b.ackX) this.log('warn', `binding ${b.bid}: the host asks for events from ${acked + 1}, already trimmed to ${b.ackX}`);
      this.sentX.set(b.bid, Math.max(acked, b.ackX));
      const rack = r.racks[b.bid];
      if (rack !== undefined && rack > b.rackN) this.journal.append({ k: 'rack', bid: b.bid, n: rack });
    }
    this.synced = true;
    this.pump();
    this.sendObserved();
    void this.reopenObserved().catch((e: unknown) => this.log('error', `reopening observed sessions: ${e instanceof Error ? e.message : String(e)}`));
  }

  ack(a: ExecAck): void {
    for (const [bid, x] of Object.entries(a.a)) {
      const b = this.journal.bindings.get(bid);
      if (b && x > b.ackX) this.journal.append({ k: 'ack', bid, x: Math.min(x, b.lastX) });
    }
    this.pump();
  }

  rack(r: ExecRack): void {
    for (const [bid, n] of Object.entries(r.r)) {
      const b = this.journal.bindings.get(bid);
      if (b && n > b.rackN) this.journal.append({ k: 'rack', bid, n });
    }
  }

  /** A host command: answered through the link once its result is journaled and fsynced. */
  command(c: ExecCmd): void {
    const prev = this.chains.get(c.bid) ?? Promise.resolve();
    const next = prev
      .then(() => this.replayed(c.bid))
      .then(() => this.run(c))
      .then((res) => this.answer(res))
      .catch((err: unknown) => this.log('error', `command ${c.cid}: ${err instanceof Error ? err.stack : String(err)}`));
    this.chains.set(c.bid, next);
  }

  /** A host's query (`q`, feature `query`): answered at once on the link it came on, never journaled. */
  query(q: ExecQuery, port: LinkPort): void {
    void answerQuery(q, this.cfg, this.paneDeps?.herdr, this.queryModels())
      .catch((err: unknown) => ({ t: 'qr' as const, qid: q.qid, ok: false, error: { code: 'internal', message: err instanceof Error ? err.message : String(err), retryable: true } }))
      .then((answer) => {
        try {
          port.send(answer);
        } catch {
          // the link dropped meanwhile: the host fails the question itself
        }
      });
  }

  /** A command that failed its schema: answered, never journaled. */
  badCommand(cid: string, message: string): void {
    this.answer({ t: 'res', cid, ok: false, error: execError('bad_command', message) });
  }

  /** Stop: close every session (their turns end; the next start settles any left open). */
  async stop(): Promise<void> {
    this.unwatch?.();
    clearTimeout(this.observedTimer);
    await Promise.all([...this.servers.values()].map((s) => s.server.stop().catch(() => undefined)));
    // What the sessions said as they closed is journaled; anything later is not.
    await new Promise((r) => setImmediate(r));
    this.stopped = true;
    this.flushNow();
  }

  // ---- hello --------------------------------------------------------------

  async hello(): Promise<ExecHello> {
    const bindings: ExecHelloBinding[] = [...this.journal.bindings.values()].map((b) => {
      this.replayTo.set(b.bid, b.lastX);
      return {
        bid: b.bid,
        esid: b.esid,
        gen: b.gen,
        lastX: b.lastX,
        ackX: b.ackX,
        he: b.he,
        ...(b.nativeId !== undefined ? { nativeId: b.nativeId } : {}),
        floorN: b.floorN,
        maxN: b.maxN,
        // Open turns, and those whose result the host has not recorded yet (`rack`): the rest it knows, so `hello` stays small.
        turns: [...b.turns.values()].filter((t) => t.n > b.floorN && (isOpen(t) || t.n > b.rackN)).map((t) => ({ turnId: t.turnId, n: t.n, state: Journal.helloState(t, this.instanceId) })),
      };
    });
    return {
      t: 'hello',
      jid: this.journal.jid,
      instanceId: this.instanceId,
      syncN: this.journal.syncN,
      // `query`: it answers the host's `q` (`place.check`, docs/design/session-placement §2.3).
      // `pane`: it opens agents in herdr tabs (`open.pane`, `place.check` with `pane`, §5.3).
      // `models`: it answers `models.list`, resolves `namedModel` (with or without a resolver configured here, §2.3).
      // `respond`: it takes a card's answer (observe-only §6, increment 5).
      exec: { impl: 'aio-exec', version: EXEC_IMPL_VERSION, features: [EXEC_FEATURES.query, ...(this.paneDeps ? [EXEC_FEATURES.pane] : []), EXEC_FEATURES.models, EXEC_FEATURES.respond] },
      inventory: await this.inventory(),
      defaults: { cwd: this.cfg.defaultCwd },
      buffer: { state: 'ok', unackedBytes: this.journal.unackedBytes() },
      bindings,
      ...(this.observer ? { observed: this.observedNow(), observedRev: this.observer.rev } : {}),
      ...(this.paneDeps ? { pane: await paneInfo(this.paneDeps.settings, this.paneDeps.herdr, this.cfg.path) } : {}),
    };
  }

  /** The list `hello` carries: this link has it from then on. */
  private observedNow() {
    const list = this.observer!.entries();
    this.sentRev = this.observer!.rev;
    this.lastObservedAt = Date.now();
    return list;
  }

  /** What the config offers, probed once per process; an instance that cannot start is left out (and logged). */
  private async inventory(): Promise<ExecInventoryEntry[]> {
    if (this.inventoryCache) return this.inventoryCache;
    const out: ExecInventoryEntry[] = [];
    let complete = true;
    for (const inst of this.cfg.instances.values()) {
      if (inst.unavailable) {
        this.log('warn', `harness ${inst.name} is not offered: ${inst.unavailable}`);
        continue;
      }
      try {
        const p = await this.served(inst).probe;
        out.push({ name: inst.name, kind: inst.kind, version: p.version, mode: inst.mode ?? 'drive', caps: p.caps, declares: p.declares ?? {}, methods: p.methods ?? [] });
      } catch (err) {
        complete = false;
        this.log('warn', `harness ${inst.name} is not offered: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
    if (complete) this.inventoryCache = out;
    return out;
  }

  // ---- commands -----------------------------------------------------------

  private async run(c: ExecCmd): Promise<ExecRes | undefined> {
    const b = this.journal.bindings.get(c.bid);
    // (1) A result already journaled answers every copy of the command (§5.3).
    const stored = b?.results.get(c.cid);
    if (stored) return { t: 'res', cid: c.cid, ok: stored.ok, ...(stored.ok ? { value: stored.value } : { error: stored.error! }), replayed: true };
    if (c.he < this.journal.seenEpoch) return { t: 'res', cid: c.cid, ok: false, error: execError('stale_host_epoch', `host epoch ${c.he} is older than ${this.journal.seenEpoch}`) };
    if (b) {
      // An intent with no result: an earlier process's, or this one's whose result could not be
      // journaled (a binding's commands run one at a time, so a copy never overlaps its first run).
      // It may have run; never again.
      const orphan = [...b.turns.values()].find((t) => t.cid === c.cid);
      if (orphan) return this.result(b, c, c.op === 'startTurn' ? { ok: true, value: { state: 'unknown' } } : { ok: false, error: execError('unknown', 'this command was started before and its result is not known; it is not run again') });
      if (c.n <= b.floorN) return this.result(b, c, { ok: false, error: execError('unknown', `command ${c.n} is below this journal's floor ${b.floorN}`) });
    }
    switch (c.op) {
      case 'open':
        return this.open(c, b);
      case 'startTurn':
        return this.startTurn(c, b);
      case 'interrupt': {
        if (!b) return { t: 'res', cid: c.cid, ok: true, value: { state: 'not_running' } };
        // Escape was journaled for it before a restart (OV-5): never pressed again.
        if (b.keyed.has(c.cid)) return this.result(b, c, { ok: true, value: { state: 'interrupting' } });
        const live = this.live.get(b.bid);
        const t = b.turns.get(c.turnId);
        // A pane's session (observed, or pane-hosted) also stops a turn typed in its terminal: it checks the turn itself (PR-3).
        const pane = live !== undefined && (this.isObserve(b.harness) || this.paneInstances.has(live.instance));
        if (!live || (t ? !isOpen(t) : !pane)) return this.result(b, c, { ok: true, value: { state: 'not_running' } });
        live.interrupting.add(c.turnId);
        try {
          await bounded(this.dispatch(live.instance, { type: 'interrupt', sessionKey: b.bid, turnId: c.turnId }), this.deadlines.other);
        } catch (err) {
          this.log('warn', `interrupt ${c.turnId}: ${err instanceof Error ? err.message : String(err)}`);
        }
        return this.result(b, c, { ok: true, value: { state: 'interrupting' } });
      }
      case 'respond':
        return this.respond(c, b);
      case 'close': {
        if (!b) return { t: 'res', cid: c.cid, ok: true };
        await this.closeLive(b.bid, c.reason);
        this.resolved.delete(b.bid);
        this.checkedModels.delete(b.bid);
        // A terminal agent the host stopped following is not reopened at the next start.
        if (this.isObserve(b.harness)) this.journal.append({ k: 'end', bid: b.bid });
        return this.result(b, c, { ok: true });
      }
    }
  }

  /**
   * `respond` (feature `respond`; observe-only §6): the decision goes to the binding's session, which
   * presses the menu's keys (each journaled first under this cid). Never run again once a key of it
   * is journaled (a crash while it pressed): `unknown`, nothing pressed.
   */
  private async respond(c: ExecRespondCmd, b: BindingState | undefined): Promise<ExecRes> {
    if (!b) return { t: 'res', cid: c.cid, ok: false, error: execError('stale_request', `no binding ${c.bid} on this machine; nothing was pressed`) };
    // The host does not wait for this answer: a refusal is also said in the session (a stale card's own notice comes with its fresh card).
    const refuse = (error: ExecError, say = error.code !== 'stale_request'): ExecRes => {
      if (say) this.emit(b, { ts: Date.now(), level: 'primary', audience: 'status', durability: 'durable', body: { t: 'notice', code: 'other', message: `the answer was not pressed: ${error.message}` } });
      return this.result(b, c, { ok: false, error });
    };
    if (b.keyed.has(c.cid)) return refuse(execError('unknown', 'it was being pressed when the executor restarted; it is not pressed again: look at the terminal'));
    const live = this.live.get(b.bid);
    if (!live) return refuse(execError('stale_request', 'this session is not followed here now; nothing was pressed'), true);
    // Cards of a pane only (increment 5): a driven harness's own requests are answered through `respond` with a later step
    // (host-executor §4.9: the decision written with the lane's `request.resolved`, re-sent after a host crash).
    if (!this.isObserve(b.harness) && !this.paneInstances.has(live.instance)) return refuse(execError('decision_unavailable', `answering a request of ${b.harness} on this machine from the host comes with a later step; nothing was sent`));
    try {
      await bounded(this.dispatch(live.instance, { type: 'respond', sessionKey: b.bid, requestId: c.requestId, decision: c.decision }), this.deadlines.other);
    } catch (err) {
      if (err instanceof Timeout) {
        this.log('warn', `respond ${c.requestId}: no answer within ${this.deadlines.other} ms`);
        return refuse(execError('unknown', 'it did not finish in time; some of its keys may have been pressed: look at the terminal'));
      }
      return refuse(adapterError(err, 'stale_request'));
    }
    return this.result(b, c, { ok: true, value: { state: 'applied' } });
  }

  private async open(c: ExecOpenCmd, b: BindingState | undefined): Promise<ExecRes> {
    const fail = (error: ExecError) => (b ? this.result(b, c, { ok: false, error }) : ({ t: 'res', cid: c.cid, ok: false, error } as ExecRes));
    if (b && c.gen < b.gen) return fail(execError('stale_gen', `generation ${c.gen} is older than ${b.gen}`));
    const plan = planOpen(c, this.cfg);
    if (!plan.ok) return fail(plan.error);
    const live = b && this.live.get(b.bid);
    // The live compute binding, named by its esid: rebind it to the new generation (§5.3).
    // A pane binding is live on its instance's pane harness (`pane:<instance>`), never on the instance itself;
    // one with a resolved model on a process of its own, on that (`<instance>#<bid>#<n>`), for the same name only.
    const own = b ? this.ownServed.get(b.bid) : undefined;
    const liveOn = c.pane ? `pane:${plan.value.instance.name}` : own !== undefined && this.resolved.get(b!.bid)?.name === c.namedModel ? own : plan.value.instance.name;
    if (b && live && c.esid === b.esid && live.instance === liveOn && this.resolved.get(b.bid)?.name === c.namedModel) {
      this.journal.append({ k: 'gen', bid: b.bid, gen: c.gen, he: c.he });
      return this.result(b, c, { ok: true, value: { esid: b.esid, mode: 'rebound', ...(b.nativeId !== undefined ? { nativeId: b.nativeId } : {}) } });
    }
    if (!b && this.journal.bindings.size >= this.cfg.maxBindings) return fail(execError('limit_reached', `this machine serves at most ${this.cfg.maxBindings} bindings per host`));
    if (!live && this.live.size >= this.cfg.maxConcurrentHarnesses) return fail(execError('limit_reached', `this machine runs at most ${this.cfg.maxConcurrentHarnesses} harness sessions at a time`));
    let args = plan.value.args;
    let inst = plan.value.instance;
    // Feature `models` (§2.3): the name resolved here, now; refused with the source's code before anything opens.
    let resolution: Resolution | undefined;
    if (c.namedModel !== undefined) {
      if (inst.mode === 'observe') return fail(execError('model_unavailable', `${inst.name} follows a terminal agent, which runs the model it was started with`, { model: c.namedModel }));
      const r = await this.resolveFor(c.namedModel, inst);
      if (!r.ok) return fail(modelError(r.error));
      resolution = r.value;
      const w = await this.withModel(c.bid, inst, args, c.run, r.value, c.pane !== undefined);
      if (!w.ok) return fail(w.error);
      ({ instance: inst, args } = w);
    }
    if (c.pane) return this.openPane(c, b, inst, args, fail, resolution);
    if (plan.value.instance.mode === 'observe' && args.resume !== undefined) {
      // A native id this journal has read before (a re-follow): continue from its cursor (§4.6).
      const cursor = (b?.nativeId === args.resume ? b.obs : undefined) ?? this.journal.obsCursors.get(`${plan.value.instance.name}:${args.resume}`);
      // Typed input (§5.3) journals its steps on this binding.
      args = { ...args, options: { ...(cursor ? { [OBSERVE_CURSOR_OPTION]: cursor } : {}), [INPUT_OPTION]: this.inputPort(c.bid) } };
    }
    const opened = await this.openSession(c.bid, c.gen, inst, args);
    if (!opened.ok) {
      if (inst !== plan.value.instance) await this.dropModelInstance(inst.name);
      return fail(opened.error);
    }
    if (inst === plan.value.instance) this.ownServed.delete(c.bid);
    if (resolution) this.resolved.set(c.bid, resolution);
    else this.resolved.delete(c.bid);
    const esid = randomId('e');
    // The journal keeps the open as sent: the model's name, never its settings (PL-2).
    this.journal.append({ k: 'bind', bid: c.bid, esid, gen: c.gen, he: c.he, harness: plan.value.instance.name, open: openBodyOf(c), ...(opened.nativeId !== undefined ? { nativeId: opened.nativeId } : {}) });
    const nb = this.journal.bindings.get(c.bid)!;
    if (!this.durableX.has(c.bid)) this.durableX.set(c.bid, nb.lastX);
    if (this.synced && !this.sentX.has(c.bid)) this.sentX.set(c.bid, nb.ackX);
    this.opened(nb);
    if (resolution) this.warnModel(nb, resolution);
    return this.result(nb, c, { ok: true, value: { esid, mode: b ? 'rebuilt' : 'opened', ...(opened.nativeId !== undefined ? { nativeId: opened.nativeId } : {}) } });
  }

  /**
   * `open` with `pane` (§5.2 steps 1-3, and 4-7 with `start: "now"`): on the instance's pane
   * harness, its steps journaled under this `cid`. An open whose tab is journaled already (a copy
   * after a crash, or a binding whose terminal UI an earlier process started) never asks herdr for
   * another tab. Answers `hosting: "pane"`, the pane, the directory (home shortened) and `paneStart`.
   */
  private async openPane(c: ExecOpenCmd, b: BindingState | undefined, inst: Instance, args: Omit<HarnessOpenArgs, 'sessionKey' | 'generation'>, fail: (e: ExecError) => ExecRes, resolution?: Resolution): Promise<ExecRes> {
    const d = this.paneDeps;
    if (!d) return fail(execError('pane_unsupported', 'this executor does not open panes', { reason: 'executor_too_old' }));
    if (inst.mode === 'observe' || !(d.settings.kinds as string[]).includes(inst.kind)) return fail(execError('pane_unsupported', `${inst.kind} on this machine cannot run in a pane (pane.kinds: ${d.settings.kinds.join(', ') || 'none'})`, { reason: 'kind', kind: inst.kind }));
    if (c.resume !== undefined) return fail(execError('pane_unsupported', 'resuming a session in a new tab comes with a later step; nothing was opened', { reason: 'resume' }));
    const prior = this.journal.panes.get(c.bid);
    if (prior) {
      const where = this.paneWhere(c.bid);
      const detail = { step: 'tab', ...(prior.pane ? { pane: prior.pane } : {}) };
      if (prior.cid === c.cid) return fail(execError('pane_start_failed', `this open asked herdr for a tab before and its answer is not known; a tab may have opened on this machine (${where}): close it if it is empty`, detail));
      // Never a second tab for one binding (step 1a): which case it is, said as it is.
      if (this.live.has(c.bid)) return fail(execError('pane_start_failed', `the agent of this session runs in ${where}, followed here under another binding id; nothing was opened`, detail));
      if (this.paneHere.has(c.bid)) return fail(execError('pane_start_failed', `the agent of this session in ${where} ${this.paneHere.get(c.bid) ? 'exited' : 'did not start'}; starting it again in a new tab comes with a later step: create a new session`, detail));
      return fail(execError('pane_start_failed', `the agent of this session was started in ${where} by an earlier executor process; following it again comes with a later step: nothing was opened`, detail));
    }
    const paneInst = this.paneInstance(inst);
    this.paneHere.set(c.bid, false);
    let launched = false;
    const opt: PaneOpenOption = {
      pane: c.pane!,
      instance: inst,
      hooks: {
        tab: () => this.journal.append({ k: 'tab', bid: c.bid, cid: c.cid }, true),
        tabDone: (t) => this.journal.append({ k: 'tab.done', bid: c.bid, cid: c.cid, ...t }, true),
        launch: (l) => {
          launched = true;
          this.journal.append({ k: 'launch', bid: c.bid, cid: c.cid, ...l }, true);
        },
        started: () => this.paneHere.set(c.bid, true),
      },
      input: this.inputPort(c.bid),
    };
    const opened = await this.openSession(c.bid, c.gen, paneInst, { ...args, options: { ...args.options, [PANE_OPTION]: opt } }, this.deadlines.open + d.settings.startTimeoutMs);
    if (!opened.ok) return fail(opened.error);
    // A resolved model's settings reach the terminal UI through the launcher only (its local socket, PL-2, PL-9).
    if (resolution) this.resolved.set(c.bid, resolution);
    const esid = randomId('e');
    this.journal.append({ k: 'bind', bid: c.bid, esid, gen: c.gen, he: c.he, harness: inst.name, open: openBodyOf(c), ...(opened.nativeId !== undefined ? { nativeId: opened.nativeId } : {}) });
    const nb = this.journal.bindings.get(c.bid)!;
    if (!this.durableX.has(c.bid)) this.durableX.set(c.bid, nb.lastX);
    if (this.synced && !this.sentX.has(c.bid)) this.sentX.set(c.bid, nb.ackX);
    this.opened(nb);
    const p = this.journal.panes.get(c.bid);
    const state = !launched ? 'pending' : (opt.started ?? 'started');
    return this.result(nb, c, {
      ok: true,
      value: {
        esid,
        mode: b ? 'rebuilt' : 'opened',
        ...(opened.nativeId !== undefined ? { nativeId: opened.nativeId } : {}),
        hosting: 'pane',
        ...(p?.pane ? { pane: { mux: 'herdr', ...(p.server ? { server: p.server } : {}), id: p.pane } } : {}),
        cwd: shortenHome(args.cwd),
        paneStart: { state },
      },
    });
  }

  /** Open the binding's harness session (replacing any older one of the bid), bounded by the open deadline. */
  private async openSession(
    bid: string,
    gen: number,
    instance: Instance,
    args: Omit<HarnessOpenArgs, 'sessionKey' | 'generation'>,
    deadlineMs = this.deadlines.open,
  ): Promise<{ ok: true; nativeId?: string } | { ok: false; error: ExecError }> {
    const old = this.live.get(bid);
    if (old && old.instance !== instance.name) await this.closeLive(bid, 'reopened on another harness');
    this.live.delete(bid);
    const request = { type: 'open', sessionKey: bid, generation: gen, ...args } as HarnessServerRequest;
    this.opening.set(bid, []);
    try {
      const value = (await bounded(this.dispatch(instance.name, request, instance), deadlineMs)) as { nativeId?: string };
      this.live.set(bid, { instance: instance.name, interrupting: new Set() });
      return { ok: true, ...(value?.nativeId !== undefined ? { nativeId: value.nativeId } : {}) };
    } catch (err) {
      this.opening.delete(bid);
      if (err instanceof Timeout) {
        // Whatever it opens late is closed, so nothing runs that the host does not know of.
        void this.dispatch(instance.name, { type: 'close', sessionKey: bid, reason: 'open timed out' }).catch(() => undefined);
        return { ok: false, error: execError('start_failed', `the harness did not open within ${deadlineMs} ms`) };
      }
      return { ok: false, error: adapterError(err, 'start_failed') };
    }
  }

  /** `startTurn` in the order of §5.3: stored answer, checks, busy, intent (fsync), the harness call, the result. */
  private async startTurn(c: ExecStartTurnCmd, b: BindingState | undefined): Promise<ExecRes> {
    if (!b) return { t: 'res', cid: c.cid, ok: false, error: execError('stale_binding', `no binding ${c.bid} on this machine; open it first`) };
    if (c.esid !== undefined && c.esid !== b.esid) return this.result(b, c, { ok: false, error: execError('stale_binding', `the binding's harness session is ${b.esid}, not ${c.esid}`) });
    if (c.gen < b.gen) return this.result(b, c, { ok: false, error: execError('stale_gen', `generation ${c.gen} is older than ${b.gen}`) });
    const inst = instanceOf(this.cfg, b.harness);
    if (!inst.ok) return this.result(b, c, { ok: false, error: inst.error });
    const refused = refusedField(c, inst.value);
    if (refused) return this.result(b, c, { ok: false, error: refused });
    let run = c.run ? runFor(c.run, inst.value) : undefined;

    // (3) One turn at a time: a turn still ending is waited for (bounded), a running one is `busy`.
    const running = [...b.turns.values()].find((t) => t.turnId !== c.turnId && isOpen(t));
    if (running) {
      const live = this.live.get(b.bid);
      if (!live?.interrupting.has(running.turnId) || !(await this.turnEnds(b.bid, running.turnId, this.busyHoldMs)))
        return this.result(b, c, { ok: false, error: execError('busy', `turn ${running.turnId} is still running on this binding`) });
    }

    // A pane binding whose terminal UI is not followed by this process (it exited, or an earlier process started it): read only in step 1a, never a second tab.
    if (b.open.pane && !this.live.has(b.bid)) {
      const where = this.paneWhere(b.bid);
      const here = this.paneHere.get(b.bid);
      const message = here === false ? `the agent in ${where} did not start; this session cannot start again: create a new one` : here ? `the agent in ${where} exited; starting it again in a new tab comes with a later step` : `read only: the agent in ${where} is not running here; starting it again in a new tab comes with a later step`;
      return this.result(b, c, { ok: false, error: execError('input_unavailable', message) });
    }
    // A binding whose harness is not open in this process (the executor restarted, or it timed out) is rebuilt with `resume` first.
    if (!this.live.has(b.bid)) {
      const rebuilt = await this.rebuild(b, c.he);
      if (!rebuilt.ok) return this.result(b, c, { ok: false, error: rebuilt.error });
    }
    const live = this.live.get(b.bid)!;

    // Feature `models` (§2.3): the turn's name. The binding's cached resolution answers it without a command; a
    // name a `place.check` with this `bid` resolved is taken from there; one whose process settings differ from
    // what the binding runs is `reopen_needed` (the host closes and reopens it with `resume`), before any intent.
    // A pane binding cannot be reopened so: its terminal UI keeps the settings it was started with.
    const cur = this.resolved.get(b.bid);
    if (c.namedModel !== undefined || cur !== undefined) {
      let r: Resolution | undefined;
      if (c.namedModel !== undefined) {
        const checked = this.checkedModels.get(b.bid);
        r = cur?.name === c.namedModel ? cur : checked?.name === c.namedModel ? checked : undefined;
        if (!r) {
          const x = await this.resolveFor(c.namedModel, inst.value);
          if (!x.ok) return this.result(b, c, { ok: false, error: modelError(x.error) });
          r = x.value;
        }
        this.checkedModels.delete(b.bid);
      }
      if (!sameModelProcess(cur?.settings, r?.settings) || (r !== undefined && cur !== undefined && r.instance !== cur.instance)) {
        const named = c.namedModel ?? "this turn's model";
        if (this.paneInstances.has(live.instance))
          return this.result(b, c, { ok: false, error: execError('model_unavailable', `${named} needs other settings than the terminal UI in ${this.paneWhere(b.bid)} was started with; start a new session for it`, { ...(c.namedModel !== undefined ? { model: c.namedModel } : {}), reason: 'pane' }) });
        return this.result(b, c, { ok: false, error: execError('reopen_needed', `${named} needs another harness process than this binding runs (${cur?.name ?? 'no model name'}); open it again with resume`, { ...(c.namedModel !== undefined ? { model: c.namedModel } : {}) }) });
      }
      // A new name with no run sent: the binding's own run, so the turn really runs the name's model and effort.
      if (r && r !== cur && !run) run = runFor(b.open.run, inst.value);
      if (r && run) {
        const effort = c.run?.effort ?? r.effort ?? run.effort;
        run = { ...run, ...(r.model !== undefined ? { model: r.model } : {}), ...(effort !== undefined ? { effort } : {}) };
      }
      if (r) this.resolved.set(b.bid, r);
      else this.resolved.delete(b.bid);
    }

    // (4) The intent is on disk before the harness hears of the turn: a crash after this point can never lead to a second run.
    this.journal.append({ k: 'intent', bid: b.bid, cid: c.cid, n: c.n, turnId: c.turnId, inst: this.instanceId }, true);
    // (5) The harness call, bounded.
    // A pane binding's first turn launches its terminal UI (the launch line and the launcher's report): the open's deadline.
    const deadline = b.open.pane ? this.deadlines.open : this.deadlines.other;
    try {
      await bounded(this.dispatch(live.instance, { type: 'startTurn', sessionKey: b.bid, turnId: c.turnId, inputs: c.inputs, ...(run ? { run } : {}) }), deadline);
    } catch (err) {
      if (err instanceof Timeout) {
        // Past the deadline the outcome is unknown (§5.3): the session is closed and rebuilt on the next command.
        this.log('warn', `turn ${c.turnId}: the harness did not accept it within ${deadline} ms; outcome unknown`);
        await this.closeLive(b.bid, 'adapter timeout');
        this.emit(b, {
          ts: Date.now(),
          turnId: c.turnId,
          level: 'primary',
          audience: 'status',
          durability: 'durable',
          body: { t: 'turn.completed', turnId: c.turnId, status: 'ambiguous', error: { code: 'adapter_timeout', retryable: false, message: 'the harness did not answer in time; it may have started this turn; it is not rerun' } },
        });
        return this.result(b, c, { ok: true, value: { state: 'unknown' } });
      }
      return this.result(b, c, { ok: false, error: adapterError(err, 'start_failed') });
    }
    // (6) Journaled, then answered.
    return this.result(b, c, { ok: true, value: { state: 'accepted' } });
  }

  /** Reopen a binding's harness from what its last `open` asked for, resuming its native session. */
  private async rebuild(b: BindingState, he: number): Promise<{ ok: true } | { ok: false; error: ExecError }> {
    const body: OpenBody = { ...b.open, ...(b.nativeId !== undefined ? { resume: b.nativeId } : {}) };
    const plan = planOpen(body, this.cfg);
    if (!plan.ok) return plan;
    if (this.live.size >= this.cfg.maxConcurrentHarnesses) return { ok: false, error: execError('limit_reached', `this machine runs at most ${this.cfg.maxConcurrentHarnesses} harness sessions at a time`) };
    let inst = plan.value.instance;
    let args = plan.value.args;
    // An observed terminal agent opened again on a command: its typed input journals here too (§5.3).
    if (inst.mode === 'observe') args = { ...args, options: { ...args.options, [INPUT_OPTION]: this.inputPort(b.bid) } };
    // The journal keeps the name: it is resolved again here (never replaced by another model, PL-3).
    let resolution: Resolution | undefined;
    if (body.namedModel !== undefined) {
      const r = await this.resolveFor(body.namedModel, inst);
      if (!r.ok) return { ok: false, error: modelError(r.error) };
      resolution = r.value;
      const w = await this.withModel(b.bid, inst, args, body.run, r.value, false);
      if (!w.ok) return w;
      ({ instance: inst, args } = w);
    }
    const opened = await this.openSession(b.bid, b.gen, inst, args);
    if (!opened.ok) {
      if (inst !== plan.value.instance) await this.dropModelInstance(inst.name);
      return opened;
    }
    if (inst === plan.value.instance) this.ownServed.delete(b.bid);
    if (resolution) this.resolved.set(b.bid, resolution);
    else this.resolved.delete(b.bid);
    const esid = randomId('e');
    const nativeId = opened.nativeId ?? b.nativeId;
    this.journal.append({ k: 'bind', bid: b.bid, esid, gen: b.gen, he: Math.max(b.he, he), harness: b.harness, open: b.open, ...(nativeId !== undefined ? { nativeId } : {}) });
    // The new compute binding is announced before any event of it (§5.3); every `ev` carries its esid too.
    if (nativeId !== undefined) this.emit(b, { ts: Date.now(), level: 'debug', audience: 'internal', durability: 'durable', body: { t: 'session.bound', nativeId } });
    this.opened(b);
    if (resolution) this.warnModel(b, resolution);
    return { ok: true };
  }

  /** What the session said while it opened (a `turn.adopted`), now under its binding's new esid. */
  private opened(b: BindingState): void {
    const held = this.opening.get(b.bid) ?? [];
    this.opening.delete(b.bid);
    for (const ev of held) this.onEvent(this.live.get(b.bid)?.instance ?? b.harness, b.bid, ev);
  }

  /**
   * Close a binding's harness session on the host's word (or to replace it). A turn it leaves open
   * ends here with a `turn` record (no event: the host closed the session and settles its own
   * turns), so the binding is not `busy` when it is opened again.
   */
  private async closeLive(bid: string, reason: string): Promise<void> {
    this.checkedModels.delete(bid);
    const live = this.live.get(bid);
    if (!live) return;
    this.live.delete(bid);
    try {
      await bounded(this.dispatch(live.instance, { type: 'close', sessionKey: bid, reason }), this.deadlines.other);
    } catch (err) {
      this.log('warn', `close ${bid}: ${err instanceof Error ? err.message : String(err)}`);
    }
    // Its own process for a resolved model ends with it.
    if (this.modelInstances.has(live.instance)) {
      await this.dropModelInstance(live.instance);
      if (this.ownServed.get(bid) === live.instance) this.ownServed.delete(bid);
    }
    const b = this.journal.bindings.get(bid);
    if (b) for (const t of b.turns.values()) if (isOpen(t)) this.journal.append({ k: 'turn', bid, turnId: t.turnId, state: 'lost' });
  }

  /** Journal a command's result (fsynced at the next flush, before it is sent) and make the answer. */
  private result(b: BindingState, c: ExecCmd, r: { ok: true; value?: unknown } | { ok: false; error: ExecError }): ExecRes {
    const rec: JournalRecord = r.ok
      ? { k: 'res', bid: b.bid, cid: c.cid, n: c.n, ok: true, ...(r.value !== undefined ? { value: r.value } : {}) }
      : { k: 'res', bid: b.bid, cid: c.cid, n: c.n, ok: false, error: r.error };
    this.journal.append(rec);
    return r.ok ? { t: 'res', cid: c.cid, ok: true, ...(r.value !== undefined ? { value: r.value } : {}) } : { t: 'res', cid: c.cid, ok: false, error: r.error };
  }

  private answer(res: ExecRes | undefined): void {
    if (!res || !this.link) return;
    this.outQ.push(res);
    this.scheduleFlush();
  }

  // ---- harness servers and their events -----------------------------------

  private served(inst: Instance): Served {
    let s = this.servers.get(inst.name);
    if (s) return s;
    const server = new HarnessServer(inst.adapter(this.log), {
      event: (key, _gen, ev) => this.onEvent(inst.name, key, ev),
      nativeId: (key, nativeId) => {
        // While a binding opens, its native id comes with the open's answer (the `bind` record).
        const b = this.journal.bindings.get(key);
        if (b && !this.opening.has(key) && b.nativeId !== nativeId) this.journal.append({ k: 'native', bid: key, nativeId });
      },
      closed: (key) => this.onClosed(inst.name, key),
      log: (level, msg, data) => this.log(level, `${inst.name}: ${msg}`, data),
      fatal: (err) => this.log('error', `${inst.name}: the harness could not be made: ${err instanceof Error ? err.message : String(err)}`),
    });
    const probe = bounded(server.dispatch({ type: 'probe' }) as Promise<ProbeResult>, this.deadlines.open);
    probe.catch(() => this.servers.delete(inst.name));
    s = { instance: inst.name, server, probe };
    this.servers.set(inst.name, s);
    return s;
  }

  private async dispatch(instanceName: string, req: HarnessServerRequest, inst?: Instance): Promise<unknown> {
    const i = inst ?? this.instanceNamed(instanceName);
    if (!i) throw Object.assign(new Error(`no harness ${instanceName}`), { code: 'harness_unknown' });
    const s = this.served(i);
    await s.probe;
    return s.server.dispatch(req);
  }

  private onEvent(instance: string, bid: string, ev: HarnessEvent): void {
    if (this.stopped) return;
    const held = this.opening.get(bid);
    if (held) return void held.push(ev);
    const b = this.journal.bindings.get(bid);
    if (!b) return;
    const live = this.live.get(bid);
    if (live && live.instance !== instance) return;
    // Ephemeral events (deltas) are not journaled and not sent in this increment: final text arrives in `item.completed`.
    if (ev.durability === 'ephemeral' || ev.body.t === 'text.delta') return;
    if (ev.body.t === 'turn.completed') live?.interrupting.delete(ev.body.turnId);
    // An observe session's transcript cursor goes into the record, never on the wire (§4.6); a typed
    // input's result (`native.input`, §5.4) is journaled right after its event.
    const native = ev.native as { obs?: unknown; input?: unknown } | undefined;
    if (native && (native.obs !== undefined || native.input !== undefined)) {
      const { native: _native, ...rest } = ev;
      this.emit(b, rest as HarnessEvent, undefined, isObsCursor(native.obs) ? native.obs : undefined);
      const res = native.input as InputRes | undefined;
      if (res?.step === 'res' && typeof res.turnId === 'string') this.journal.append({ k: 'input', bid, ...res });
    } else this.emit(b, ev);
    if (ev.body.t === 'turn.completed') this.wake(bid);
  }

  /**
   * The harness session ended by itself (it crashed, or exited): a turn it leaves open ends
   * `ambiguous harness_closed` (it may have done part of the work), then its last durable event
   * says the session is gone (`closed`), and the next command rebuilds it.
   */
  private onClosed(instance: string, bid: string): void {
    const b = this.journal.bindings.get(bid);
    if (!b || this.live.get(bid)?.instance !== instance) return;
    this.live.delete(bid);
    this.checkedModels.delete(bid);
    if (this.modelInstances.has(instance)) {
      void this.dropModelInstance(instance);
      if (this.ownServed.get(bid) === instance) this.ownServed.delete(bid);
    }
    // An observed terminal agent exited: its session drained the transcript and ended its own turn (§3.4).
    const reason = this.isObserve(instance) ? 'the terminal agent exited' : this.paneInstances.has(instance) ? `the agent in ${this.paneWhere(bid)} ${this.paneHere.get(bid) ? 'exited' : 'did not start'}` : undefined;
    for (const t of [...b.turns.values()].filter(isOpen)) {
      this.emit(b, {
        ts: Date.now(),
        turnId: t.turnId,
        level: 'primary',
        audience: 'status',
        durability: 'durable',
        body: { t: 'turn.completed', turnId: t.turnId, status: 'ambiguous', error: { code: 'harness_closed', retryable: false, message: 'the harness on this machine exited while this turn ran; it may have done part of the work; it is not rerun' } },
      });
    }
    this.emit(b, { ts: Date.now(), level: 'primary', audience: 'status', durability: 'durable', body: { t: 'notice', code: 'other', message: reason ?? 'the harness session on this machine ended' } }, { reason: reason ?? 'harness exited' });
    this.wake(bid);
  }

  /** Number, journal and queue one durable event of a binding (sent after the next fsync). */
  private emit(b: BindingState, e: HarnessEvent, closed?: { reason: string }, obs?: ObsRecordCursor): void {
    this.journal.append({ k: 'ev', bid: b.bid, esid: b.esid, gen: b.gen, x: b.lastX + 1, cls: classOf(e), e, ...(closed ? { closed } : {}), ...(obs ? { obs } : {}) });
    this.scheduleFlush();
  }

  // ---- sending ------------------------------------------------------------

  private scheduleFlush(): void {
    if (this.flushScheduled) return;
    this.flushScheduled = true;
    setImmediate(() => this.flushNow());
  }

  /** fsync what was appended, then send: durable events (within the window), then the answers, in order. */
  private flushNow(): void {
    this.flushScheduled = false;
    this.journal.sync();
    for (const b of this.journal.bindings.values()) this.durableX.set(b.bid, b.lastX);
    this.pump();
    const link = this.link;
    const q = this.outQ.splice(0);
    if (link) for (const f of q) link.send(f);
  }

  /** Send journaled, fsynced events above what this link has sent, binding by binding, while the window allows. */
  private pump(): void {
    const link = this.link;
    if (!link || !this.synced) return;
    let inflightEvents = 0;
    let inflightBytes = 0;
    for (const b of this.journal.bindings.values()) {
      const sent = this.sentX.get(b.bid) ?? b.ackX;
      for (const e of b.events) {
        if (e.x > sent) break;
        inflightEvents += 1;
        inflightBytes += eventBytes(e);
      }
    }
    for (const b of this.journal.bindings.values()) {
      let sent = this.sentX.get(b.bid) ?? b.ackX;
      const durable = this.durableX.get(b.bid) ?? 0;
      for (const e of b.events) {
        if (e.x <= sent) continue;
        if (e.x > durable) break;
        const bytes = eventBytes(e);
        if (inflightEvents >= this.window.events || (inflightBytes + bytes > this.window.bytes && inflightEvents > 0)) break;
        link.send(evFrame(e));
        sent = e.x;
        inflightEvents += 1;
        inflightBytes += bytes;
      }
      this.sentX.set(b.bid, sent);
    }
    this.checkReplays();
  }

  /** Resolves when this link's replay of the binding reached the `lastX` its `hello` reported (§5.2). */
  private replayed(bid: string): Promise<void> {
    if (this.replayCaughtUp(bid)) return Promise.resolve();
    return new Promise((done) => this.replayWaiters.push({ bid, done }));
  }

  private replayCaughtUp(bid: string): boolean {
    if (!this.synced) return false;
    const to = this.replayTo.get(bid);
    return to === undefined || (this.sentX.get(bid) ?? 0) >= to;
  }

  private checkReplays(): void {
    if (!this.replayWaiters.length) return;
    const waiting = this.replayWaiters;
    this.replayWaiters = [];
    for (const w of waiting) {
      if (this.replayCaughtUp(w.bid) || !this.journal.bindings.has(w.bid)) w.done();
      else this.replayWaiters.push(w);
    }
  }

  private turnEnds(bid: string, turnId: string, ms: number): Promise<boolean> {
    const ended = () => {
      const t = this.journal.bindings.get(bid)?.turns.get(turnId);
      return !t || t.state === 'completed' || t.state === 'lost';
    };
    if (ended()) return Promise.resolve(true);
    return new Promise((done) => {
      const timer = setTimeout(() => finish(), ms);
      const finish = () => {
        if (!ended() && Date.now() < deadline) return void this.waitTurn(bid, finish);
        clearTimeout(timer);
        done(ended());
      };
      const deadline = Date.now() + ms;
      this.waitTurn(bid, finish);
    });
  }

  private waitTurn(bid: string, cb: () => void): void {
    const list = this.turnWaiters.get(bid) ?? [];
    list.push(cb);
    this.turnWaiters.set(bid, list);
  }

  private wake(bid: string): void {
    const list = this.turnWaiters.get(bid);
    if (!list) return;
    this.turnWaiters.delete(bid);
    for (const cb of list) cb();
  }
}

/** A resolver's refusal as a command's (`model_unknown`, `model_unavailable`, `model_source_failed`, `model_source_invalid`). */
function modelError(e: ModelSourceError): ExecError {
  return execError(e.code, e.message, e.detail);
}

function evFrame(e: EvRecord): ExecEv {
  return { t: 'ev', bid: e.bid, esid: e.esid, gen: e.gen, x: e.x, e: e.e, ...(e.closed ? { closed: e.closed } : {}) };
}
