import { randomUUID } from 'node:crypto';
import {
  agyContinuations,
  backgroundRun,
  execSrc,
  parseExecSrc,
  STEER_RESULTS,
  canonicalHarnessKind,
  EXEC_FEATURES,
  UNTITLED_TAB,
  EXEC_LIMITS,
  EXEC_RUN_FIELDS,
  execCid,
  type HarnessAdapter,
  type HarnessAvailability,
  type HarnessCaps,
  type HarnessEvent,
  type HarnessKernel,
  type HarnessOpenArgs,
  type ActivityControl,
  type ActivityReply,
  type HarnessPlace,
  type HarnessSession,
  type InputRecord,
  type PaneStartupPolicy,
  type RunSpec,
  type SessionEnvSupport,
  type SteerResult,
  type Decision,
  type ExecEv,
  type ExecInventoryEntry,
} from '@agents-io/protocol';
import { filterExecutorEph, filterExecutorEvent, LogTurns, refreshTurnView, turnReqKey, type TurnView } from './filter.js';
import { EXECUTORS_MODULE_ID, ExecutorHost, HARNESS_KIND_ALIASES, LOCAL_MACHINE_NAME, RemoteError, type BindingSession, type HostLog, type Route } from './host.js';
import type { MachineRow } from './tables.js';
import { WorkflowFence } from './workflow.js';

/*
 * The proxy (docs/design/host-executor §2.1, §6, §9.2): a `remote` instance's adapter. Its
 * sessions drive a harness of an executor's config on the machine the instance names, through the
 * host's outbox: a command is a row, sent when the machine is live and resent with the same `cid`
 * when it provably never arrived. `startTurn` never waits on the network (`dispatch: 'durable'`,
 * §6.2): with the session layer's seam, `prepareTurn` writes the row in the log's transaction;
 * without it, `startTurn` writes it. Events come back numbered; each is rebuilt and fenced
 * (`filterExecutorEvent`) when the lane pulls it, and acked once its log row is committed.
 *
 * While a session's machine is not connected the session is `away` (`availabilityOf`, §9.3): the session
 * layer keeps new input in the host's queue (one notice per away period, the sender told once,
 * expiry after 7 days) and starts it when the machine is back. The queue survives a host restart
 * (`keepsQueue`, §9.4), graceful (`detach`: nothing is sent, closed or interrupted) or not, and
 * a turn that was running on the machine is adopted by the restarted host (`adopts`, §7.3).
 *
 * Phase-2 limits on a remote instance: no session env (`sessionEnv: refused`), no host MCP (the
 * relay is §12.3 (4)), no `options`. A driven executor advertising `steer.driven` can take a
 * same-turn input on the durable command stream. `respond` goes as the `respond` command (cid `r:<requestId>`): to an executor listing
 * `respond` for pane/observe cards, and to an executor listing `respond.driven` for driven headless
 * bindings (`prepareRespond` writes the outbox row in the same log transaction as `request.resolved`,
 * fenced by `esid`, re-sent on reconnect / host restart, HX-11); to an older executor it is refused.
 */

export { LOCAL_MACHINE_NAME };

/** How long an input waits in the host's queue for an away machine (§9.3, Q3: 7 days). */
export const AWAY_EXPIRE_MS = 7 * 24 * 60 * 60 * 1000;

/** Closed wire-safe profile defaults declared on a `remote` harness instance (`EXEC_RUN_FIELDS` + `description`). */
export interface RemoteProfile {
  /** Executor-side profile name (must match the executor's configured profile on the target instance). */
  profile?: string;
  model?: string;
  effort?: string;
  mode?: 'default' | 'plan';
  description?: string;
}

/** A `remote` instance's own settings. */
export interface RemoteLaunch {
  /** The approved machine's name. */
  machine: string;
  /** A harness of that machine's executor config. */
  target: string;
  /** The working directory on that machine, sent as written (absent: the executor's `defaultCwd`). */
  remoteCwd?: string;
  /** Validated closed remote profiles declared on this instance (`harnesses.<name>.profiles`). */
  profiles?: Record<string, RemoteProfile>;
}

export const REMOTE_SESSION_ENV: SessionEnvSupport = { refused: 'on another machine: set env in its executor config' };

/** What a remote harness can do before its machine said (`probe` while it was never seen). */
const FALLBACK_CAPS: HarnessCaps = {
  steer: 'none',
  interrupt: true,
  approvals: true,
  questions: true,
  tokenDeltas: false,
  cancelQueued: false,
  injectWithoutTurn: false,
  resume: true,
  switchModelMidSession: true,
  switchProfileMidSession: true,
};

export interface RemoteHarnessOptions {
  /** The instance name (`harnesses.<name>`). */
  name: string;
  launch: RemoteLaunch;
  /**
   * A placed session's adapter (docs/design/session-placement §2.2, `@<machine>/<target>`): one per
   * machine and target, each session's directory the one it was created in (`cwdOf`, as written;
   * absent: the instance's `remoteCwd`, else the machine's default).
   */
  placed?: { cwdOf(sessionKey: string): string | undefined; paneOf?(sessionKey: string): { server?: string; managed?: boolean; label?: string; startupPolicy?: PaneStartupPolicy } | undefined; namedOf?(sessionKey: string): string | undefined };
  kernel?: HarnessKernel;
  log: HostLog;
  /** Tests: shorter deadlines. */
  openDeadlineMs?: number;
}

export class RemoteHarness implements HarnessAdapter {
  readonly id: string;
  readonly dispatch = 'durable' as const;
  // Only the cursor-aware Codex screen issuer mints v2 and never restores a v1 id.
  readonly screenQuestionMigration = { kind: 'codex', reason: 'superseded_codex_question' } as const;
  readonly sessionEnv = REMOTE_SESSION_ENV;
  readonly displayName: string;
  private readonly sessions = new Set<RemoteSession>();
  /** Its machine's availability (`availabilityOf`), one for every session: the lane subscribes to it once. */
  private avail: HarnessAvailability | undefined;
  /**
   * A turn left running on the machine is adopted after a host restart (§7.3), and queued input
   * waits for the machine across it (§9.4): a terminal a person opened outlives the host as the
   * machine does, so its session too (decision 68).
   */
  readonly adopts = true;
  readonly keepsQueue = true;

  constructor(private readonly o: RemoteHarnessOptions) {
    this.id = o.name;
    this.displayName = `${o.launch.target} on ${o.launch.machine}`;
  }

  /**
   * Static compact command declared by the instance's inventory (when known). A session typed into a
   * terminal says its own in its declaration (`paneCaps.compact`), which the daemon takes over this
   * (`sessionRun`), observed or not.
   */
  get compact(): { command: string } | undefined {
    return this.declares()?.compact;
  }

  /** Modes declared by the instance's inventory (when known, e.g. `['plan']`); a terminal's own `paneCaps.plan` goes over it, as for `compact`. */
  get modes(): HarnessAdapter['modes'] {
    return this.declares()?.modes as HarnessAdapter['modes'];
  }

  /** What the instance's machine said it declares (its last `hello`), when known. */
  private declares(): ExecInventoryEntry['declares'] | undefined {
    if (!this.o.kernel || !this.o.launch.target) return undefined;
    try {
      const m = this.host.machine(this.o.launch.machine);
      return (m ? this.host.inventory(m.machine_id, this.o.launch.target) : undefined)?.declares;
    } catch {
      return undefined;
    }
  }

  /**
   * `away` while the instance's machine (every session's here) is approved and not connected and this daemon
   * serves executors (§9.3); a machine that is unknown, pending or revoked, or a daemon without an
   * `executors` section, is `ready`, so the open says why it cannot run (and that queue is
   * rejected with the reply route).
   */
  availabilityOf(_sessionKey: string): HarnessAvailability | undefined {
    if (!this.o.kernel) return undefined;
    return (this.avail ??= this.machineAvailability(this.o.launch.machine));
  }

  /** The machine `name`'s availability (`availabilityOf`). */
  private machineAvailability(name: string): HarnessAvailability {
    const machine = () => {
      const m = this.host.machine(name);
      return m && m.state === 'approved' ? m : undefined;
    };
    return {
      state: () => {
        const m = machine();
        return m && this.serving && !this.host.isLive(m.machine_id) ? 'away' : 'ready';
      },
      since: () => {
        const m = machine();
        return m && this.serving ? this.host.awaySince(m.machine_id) : undefined;
      },
      on: (cb) => {
        const m = this.host.machine(name);
        return m ? this.host.watch(m.machine_id, cb) : () => {};
      },
      noticeAt: () => {
        const m = machine();
        return m ? this.host.awayNoticeAt(m.machine_id) : 0;
      },
      awayNotice: () => `${name} is offline. Your message is queued and will run when it is back.`,
      expireAfterMs: AWAY_EXPIRE_MS,
    };
  }

  /**
   * The host stops (or upgrades): every session ends here without a command, so nothing on the
   * machine is closed or interrupted and the outbox keeps what it holds; the lanes are detached and
   * their queues stay in the log (§7.3). The `executors` feature says `bye` to the machines.
   */
  async detach(): Promise<void> {
    for (const s of [...this.sessions]) s.end();
    this.sessions.clear();
  }

  /**
   * Whether this daemon serves executors: its config has the `executors` section (`HarnessKernel.moduleOn`),
   * known before the listener is up (it comes up after the restarted lanes adopt, §7.3). A kernel that
   * cannot say (an embedder's) counts as serving.
   */
  private get serving(): boolean {
    return this.o.kernel?.moduleOn?.(EXECUTORS_MODULE_ID) ?? true;
  }

  /** The host of the daemon's log database. */
  get host(): ExecutorHost {
    if (!this.o.kernel) throw new RemoteError('unavailable', `harness instance ${this.id}: a remote harness needs the host's records (it is built by the daemon)`);
    const k = this.o.kernel;
    return ExecutorHost.of(k.db, {
      events: (key, from) => k.events(key, from),
      ...(k.head ? { head: (key) => k.head!(key) } : {}),
      ...(k.turnView ? { turnView: (key) => k.turnView!(key) } : {}),
      log: this.o.log,
    });
  }

  /**
   * Where a session runs (feature `session.placement`, PL-1), from what the host keeps (no
   * network): the machine of the instance, its id and hostname from its row, the directory the
   * session or instance names (`remoteCwd`, as written) else the machine's default from its last
   * `hello`; a session that follows a terminal (its adoption record) the directory of that terminal
   * in the machine's last list. The kind behind the target from the machine's inventory. A machine
   * named `local` is the host's own (its local observe child).
   */
  placeOf(sessionKey: string): HarnessPlace | undefined {
    const launch = this.o.launch;
    let host: ExecutorHost | undefined;
    try {
      host = this.o.kernel ? this.host : undefined;
    } catch {
      host = undefined;
    }
    const m = host?.machine(launch.machine);
    const inv = m && host ? host.inventory(m.machine_id, launch.target) : undefined;
    const cwd = host?.observeRow(sessionKey)
      ? host.observedCwd(sessionKey, launch.machine)
      : (this.cwdOf(sessionKey) ?? (m && host ? host.execInfo(m.machine_id)?.defaultCwd : undefined));
    return {
      machine: launch.machine,
      ...(m ? { machineId: m.machine_id } : {}),
      ...(m?.hostname ? { hostname: m.hostname } : {}),
      ...(cwd ? { cwd } : {}),
      ...(launch.target ? { target: launch.target } : {}),
      ...(inv?.flavor ? { flavor: inv.flavor } : {}),
      ...(inv ? { kind: canonicalHarnessKind(inv.kind, HARNESS_KIND_ALIASES) ?? inv.kind } : {}),
      ...(launch.machine === LOCAL_MACHINE_NAME ? { self: true } : {}),
    };
  }

  /** The directory a session's open sends (as written): a placed session's own, else the instance's `remoteCwd`. */
  private cwdOf(sessionKey: string): string | undefined {
    return this.o.placed?.cwdOf(sessionKey) ?? this.o.launch.remoteCwd;
  }

  /**
   * Answered from the machine's last `hello` (its inventory entry of the target), also while it is
   * away. An observe instance's caps are the most any of its sessions can; what one takes is its
   * declaration (`session.bound.observe`).
   */
  async probe(): Promise<{ version: string; caps: HarnessCaps; assumed?: boolean }> {
    const m = this.host.machine(this.o.launch.machine);
    const inv = m ? this.host.inventory(m.machine_id, this.o.launch.target) : undefined;
    const caps = inv ? { ...inv.caps } : { ...FALLBACK_CAPS };
    // Only driven headless bindings use the steer command. A pane declares typeAhead separately.
    if (!m || inv?.mode === 'observe' || !this.host.execInfo(m.machine_id)?.features?.includes(EXEC_FEATURES.steerDriven)) caps.steer = 'none';
    caps.cancelQueued = false;
    caps.injectWithoutTurn = false;
    // Without its machine's word the fallback is a stand-in (`assumed`): not told to clients as what the session can do.
    return { version: inv?.version ?? 'unknown', caps, ...(inv ? {} : { assumed: true }) };
  }

  /**
   * Pin the session to the machine and record the `open`. While the machine is live this waits for
   * the executor's answer (bounded), so a refused open fails here as an in-process one would; while
   * it is away the open waits in the outbox and this returns at once (§7.3).
   */
  async open(args: HarnessOpenArgs): Promise<HarnessSession> {
    const host = this.host;
    // A session that follows a terminal a person opened (its adoption record, observe-only §2.3).
    const adoption = host.observeRow(args.sessionKey);
    if (adoption?.forgotten_at !== null && adoption?.forgotten_at !== undefined) {
      throw new RemoteError('observe_gone', 'this session was forgotten and no longer follows its terminal; nothing was typed — adopt it again from aio observe or type in its terminal');
    }
    // Ended only when it left its conversation or its conversation is gone: one whose terminal agent exited is opened again (decision 68).
    if (adoption?.ended_at !== null && adoption?.ended_at !== undefined) {
      throw new RemoteError('observe_gone', "this conversation ended (the terminal cleared it or started a new conversation, or it is gone); nothing was typed — open the pane's new conversation or type in its terminal");
    }
    const { machine: name, target } = this.o.launch;
    const remoteCwd = adoption ? undefined : this.cwdOf(args.sessionKey);
    // Without the `executors` section no executor can connect: say so now instead of leaving the turn waiting.
    // Without the listener either, unless the session was pinned before (the host is starting: the listener
    // comes up after the restarted lanes adopt, §7.3).
    if (!this.serving || (host.publicUrl === undefined && !host.bindingOf(args.sessionKey, this.id))) throw new RemoteError('unavailable', `harness instance ${this.id} runs on machine ${name}, but this daemon does not serve executors: add an "executors" section to its config`);
    const m = host.machine(name);
    if (!m) throw new RemoteError('machine_unknown', `machine ${name} is not enrolled: run aio executor invite ${name} on the host, then aio exec join <link> on that machine`);
    if (m.state === 'revoked') throw new RemoteError('machine_revoked', `machine ${name} was revoked: invite it again`);
    if (m.state !== 'approved') throw new RemoteError('machine_pending', `machine ${name} is not approved yet: aio executor approve ${name}`);
    // Feature `session.pane` (docs/design/session-placement §5.2): a session created to run in a new herdr tab there.
    // The tab opens at this open; the terminal UI starts with the first turn, whose input is its initial prompt.
    const pane = this.o.placed?.paneOf?.(args.sessionKey);
    // Feature `models` (§2.3): the catalog name the session runs, resolved on that machine (a name, never settings, PL-2).
    const namedOf = this.o.placed?.namedOf ? () => this.o.placed!.namedOf!(args.sessionKey) : undefined;
    const named = namedOf?.();
    if (named !== undefined && !(host.execInfo(m.machine_id)?.features ?? []).includes(EXEC_FEATURES.models))
      throw new RemoteError('model_unavailable', `${name}'s executor is too old to resolve model names (${named}); update it`);
    const row = host.pin(args.sessionKey, this.id, m);
    let resume: string | undefined;
    if (args.resume !== undefined && !args.resume.startsWith('pending:')) {
      const slash = args.resume.indexOf('/');
      if (slash < 0 || args.resume.slice(0, slash) !== m.machine_id) throw new RemoteError('resume_refused', `the native session to resume is not one of machine ${name}`);
      resume = args.resume.slice(slash + 1);
    }
    const session = new RemoteSession(host, row.bid, m, args.sessionKey, args.generation, this.o.kernel!, this.o.log, adoption !== undefined, namedOf, pane !== undefined);
    this.sessions.add(session);
    session.onEnd = () => this.sessions.delete(session);
    // After a host restart: the turn the log shows running there is adopted before anything the machine replays.
    host.adoptOpenTurn(host.route(row.bid)!);
    const cid = execCid.open(row.bid, host.hostEpoch, args.generation);
    host.enqueue(row.bid, 'open', cid, {
      gen: args.generation,
      // The live compute binding, if any: the executor rebinds it to this generation instead of opening anew.
      ...(row.esid ? { esid: row.esid } : {}),
      harness: target,
      ...(remoteCwd !== undefined ? { cwd: remoteCwd } : {}),
      ...(resume !== undefined ? { resume } : {}),
      ...(resume && args.importHistory && host.execInfo(m.machine_id)?.features?.includes(EXEC_FEATURES.acpHistory) ? { importHistory: true as const } : {}),
      run: runOf(args.run, host.execInfo(m.machine_id)?.features),
      ...(args.instructions !== undefined ? { instructions: args.instructions } : {}),
      ...(args.disallowedTools?.length ? { disallowedTools: [...args.disallowedTools] } : {}),
      ...(args.isolatedPosture ? { isolatedPosture: true } : {}),
      ...(pane
        ? {
            pane: {
              start: 'turn',
              ...(pane.server ? { server: pane.server } : {}),
              ...(pane.managed ? { managed: true } : {}),
              // An older executor would invent a fixed instance name if we omitted the label.
              ...(pane.label ? { label: pane.label.slice(0, 40) }
                : host.execInfo(m.machine_id)?.features?.includes(EXEC_FEATURES.paneLabel) ? {} : { label: UNTITLED_TAB }),
              ...(pane.startupPolicy && (host.execInfo(m.machine_id)?.features ?? []).includes(EXEC_FEATURES.paneStartupPolicy)
                ? { startupPolicy: pane.startupPolicy }
                : {}),
            },
          }
        : {}),
      ...(named !== undefined ? { namedModel: named } : {}),
    });
    if (!host.isLive(m.machine_id)) {
      if (pane !== undefined) session.setPanePending(true);
      host.pump();
      return session;
    }
    const answer = host.result(cid, this.o.openDeadlineMs ?? EXEC_LIMITS.resDeadlineMs.open);
    host.pump();
    const res = await answer;
    if (!res) {
      // Stays sent: resent at the next SYNC, answered from the executor's journal.
      if (pane !== undefined) session.setPanePending(true);
      return session;
    }
    if (!res.ok) {
      session.end();
      const e = res.error ?? { code: 'start_failed', message: 'refused', retryable: false };
      throw new RemoteError(e.code, `${name}: ${e.message}`, e.retryable, e.detail);
    }
    const openVal = res.value as { mode?: string; esid?: string; started?: HarnessSession['started']; tab?: NonNullable<HarnessSession['started']>['tab']; paneStart?: { state?: string } } | undefined;
    if (openVal?.started || openVal?.tab) {
      session.started = { ...(openVal.started ?? {}), ...(openVal.tab ? { tab: openVal.tab } : {}) };
    }
    if (typeof openVal?.esid === 'string') {
      session.setOpenBinding(openVal.esid, openVal.mode);
    }
    session.setPanePending(
      openVal?.paneStart?.state === 'pending',
      typeof openVal?.esid === 'string' ? openVal.esid : undefined,
    );
    return session;
  }
}

/**
 * Only `RunSpec` fields the executor takes (`EXEC_RUN_FIELDS`); `harness` is its own, it maps the name.
 * `aliases` only to an executor that lists `run.aliases` (an older one refuses the field): a create
 * refuses them there first, so this is only an executor rolled back since.
 */
function runOf(run: RunSpec, features: readonly string[] = []): RunSpec {
  const out: Record<string, unknown> = {};
  for (const k of EXEC_RUN_FIELDS) {
    if (run[k] === undefined) continue;
    if (k === 'aliases' && !features.includes(EXEC_FEATURES.aliases)) continue;
    // `settings` and `env` (feature `session.create.settings`) only to an executor that lists `run.settings`.
    if ((k === 'settings' || k === 'env') && !features.includes(EXEC_FEATURES.settings)) continue;
    // `provider` (feature `session.create.provider`) only to an executor that lists `run.provider`.
    if (k === 'provider' && !features.includes(EXEC_FEATURES.provider)) continue;
    out[k] = run[k];
  }
  return out as RunSpec;
}

export class RemoteSession implements HarnessSession, BindingSession {
  readonly events: AsyncIterable<HarnessEvent>;
  finalEvent?: HarnessEvent;
  started: HarnessSession['started'];
  private readonly route: Route;
  private readonly initialEsid: string | undefined;
  private readonly turns: TurnView;
  private readonly workflows: WorkflowFence;
  private readonly fenced = new Set<string>();
  private waiter: (() => void) | undefined;
  private ended = false;
  /** Its adapter forgets it (`RemoteHarness.detach`). */
  onEnd: (() => void) | undefined;
  /** End the stream once what is queued was pulled (the executor's journal was reset). */
  private ending = false;
  private panePending = false;
  private pendingEsid: string | undefined;
  private boundEsid: string | undefined;
  private openMode: string | undefined;
  private openAnswered = false;
  private readonly supersededEsids = new Set<string>();
  private observeEndCause: ObserveCloseCause | undefined;

  constructor(
    private readonly host: ExecutorHost,
    readonly bid: string,
    private readonly machine: MachineRow,
    readonly sessionKey: string,
    private readonly gen: number,
    private readonly kernel: HarnessKernel,
    private readonly log: HostLog,
    /** It follows a terminal a person opened (its adoption record, observe-only §2.3): typed through its pane. */
    private readonly adopted = false,
    /** Feature `models`: the catalog name the session's next turn runs (each `startTurn` carries it as `namedModel`). */
    readonly namedOf?: () => string | undefined,
    /** Feature `session.pane`: true when opened in a herdr pane (uses `respond` for menu cards, not `respond.driven`). */
    private readonly pane = false,
  ) {
    this.route = host.attach(bid, this);
    this.initialEsid = this.route.esid;
    this.turns = kernel.turnView?.(sessionKey) ?? host.turnViewFor(sessionKey) ?? new LogTurns((k, from) => kernel.events(k, from), sessionKey);
    const checkpoint = kernel.head && !refreshTurnView(this.turns).activeTurn?.() ? kernel.head(sessionKey) : 0;
    this.workflows = new WorkflowFence(sessionKey, gen, (key, from) => kernel.events(key, from), checkpoint);
    this.events = { [Symbol.asyncIterator]: () => this.stream() };
  }

  /** `<machineId>/<native id>` (§9.2): a resume never reaches another machine's transcript. */
  nativeId(): string | undefined {
    return this.route.nativeId !== undefined ? `${this.machine.machine_id}/${this.route.nativeId}` : undefined;
  }

  /** Whether a live harness process currently backs this remote session (false while pane-pending). */
  processLive(): boolean {
    return !this.ended && !this.panePending;
  }

  /** Detach locally without sending a remote `close` command (used when re-probing a pending pane session, RS-10). */
  detachSession(): void {
    this.end();
  }

  /** Advance the cursor past an executor event the lane cleanly absorbed without appending a log row. */
  ackDropped(src: string): void {
    const p = parseExecSrc(src);
    if (!p || p.bid !== this.bid || p.jid !== this.route.jid) return;
    this.host.droppedX(this.bid, p.x);
  }

  /** Record the compute binding established by this session's `open` answer (`esid` and `mode`). */
  setOpenBinding(esid: string, mode?: string): void {
    this.openAnswered = true;
    if (mode !== undefined) this.openMode = mode;
    if (this.boundEsid !== undefined && this.boundEsid !== esid) {
      this.supersededEsids.add(this.boundEsid);
    }
    if (this.initialEsid !== undefined && this.initialEsid !== esid) {
      this.supersededEsids.add(this.initialEsid);
    }
    this.boundEsid = esid;
  }

  /** Mark whether a pane-hosted session is waiting on a deferred tab launch (`paneStart.state === 'pending'`). */
  setPanePending(pending: boolean, esid?: string): void {
    this.panePending = pending;
    if (esid !== undefined) this.pendingEsid = esid;
    else if (!pending) this.pendingEsid = undefined;
  }

  /**
   * Single host fencing rule for binding-lifecycle events (`session.bound`, `session.closing`, `ev.closed`,
   * and clearing `panePending`; RS-10):
   * an event updates this session's placement or ends its live binding only when it belongs to this session's
   * current generation (`ev.gen >= this.gen`) and current compute binding (`ev.esid === boundEsid`).
   * Events from an older generation or a non-current compute binding are acked and ignored for placement and
   * live-binding state so stale tab/binding events never overwrite or close a newer binding.
   */
  private isBindingEventCurrent(ev: ExecEv, bodyType: string): boolean {
    if (this.supersededEsids.has(ev.esid) || this.route.supersededEsids.has(ev.esid)) return false;
    const expectedEsid = this.boundEsid ?? this.pendingEsid;
    if (ev.gen < this.gen) {
      if (this.adopted && !this.openAnswered && ev.closed !== undefined && this.initialEsid !== undefined && ev.esid === this.initialEsid) {
        return true;
      }
      if (this.openMode === 'rebound' && !ev.closed && !this.panePending && expectedEsid !== undefined && ev.esid === expectedEsid) {
        return true;
      }
      return false;
    }
    if (expectedEsid === undefined) {
      if (bodyType === 'session.bound' && !ev.closed) {
        if (this.initialEsid !== undefined && this.initialEsid !== ev.esid) {
          this.supersededEsids.add(this.initialEsid);
        }
        this.boundEsid = ev.esid;
      }
      return true;
    }
    if (ev.esid === expectedEsid) return true;
    if (!this.panePending && !ev.closed && bodyType === 'session.bound') {
      this.supersededEsids.add(expectedEsid);
      this.boundEsid = ev.esid;
      return true;
    }
    return false;
  }

  /** Inside the session layer's log transaction (§6.2): the dispatch commits with `turn.started`. */
  prepareTurn(turnId: string, inputs: InputRecord[], run?: RunSpec): void {
    // An ended session throws here, inside the transaction: no row, no `turn.started`, the inputs are rejected.
    this.alive();
    const named = this.namedOf?.();
    this.host.enqueue(this.bid, 'startTurn', execCid.startTurn(turnId), { gen: this.gen, turnId, inputs, ...(run ? { run: runOf(run, this.host.execInfo(this.machine.machine_id)?.features) } : {}), ...(named !== undefined ? { namedModel: named } : {}) }, turnId);
    this.agyDispatch = this.pane && !this.adopted && inputs.length === 1
      ? { turnId, inputId: inputs[0]!.inputId } : undefined;
  }

  /** Wakes the sender; never waits on the network. A refusal ends the turn `failed` through the stream (§5.3.1). */
  async startTurn(turnId: string, inputs: InputRecord[], run?: RunSpec): Promise<void> {
    this.alive();
    if (!this.host.hasCommand(this.bid, execCid.startTurn(turnId))) this.prepareTurn(turnId, inputs, run);
    this.host.pump();
  }

  /** Record a single dispatch in the host's current transaction. Only a definitive refusal permits
   *  fallback to the queue. Lost replies leave delivery to input.consumed and the turn's settlement. */
  prepareSteer(inputs: InputRecord[], expectedTurnId: string): (() => Promise<SteerResult>) | undefined {
    const machine = this.machine.machine_id;
    const esid = this.boundEsid ?? this.route.esid;
    if (this.ended || this.ending || this.pane || this.adopted || !esid || inputs.length !== 1 ||
        !this.host.isLive(machine) || !this.host.execInfo(machine)?.features?.includes(EXEC_FEATURES.steerDriven)) return undefined;
    const cid = execCid.steer(randomUUID());
    this.host.enqueue(this.bid, 'steer', cid, { gen: this.gen, esid, turnId: expectedTurnId, inputs }, expectedTurnId);
    return async () => {
      const answer = this.host.result(cid, EXEC_LIMITS.resDeadlineMs.other);
      this.host.pump();
      const res = await answer;
      const state = (res?.value as { state?: SteerResult } | undefined)?.state;
      if (res?.ok && state && STEER_RESULTS.includes(state)) return state;
      if (res && !res.ok && ['stale_binding', 'stale_gen', 'field_refused'].includes(res.error?.code ?? '')) return 'not_steerable';
      throw new RemoteError('unknown', 'steer delivery was not confirmed');
    };
  }

  async steer(inputs: InputRecord[], expectedTurnId: string): Promise<SteerResult> {
    return this.prepareSteer(inputs, expectedTurnId)?.() ?? 'not_steerable';
  }

  steerQueued(inputs: InputRecord[], expectedTurnId: string): Promise<SteerResult> {
    return this.steer(inputs, expectedTurnId);
  }

  async activity(q: ActivityControl): Promise<ActivityReply> {
    if (this.ended || this.ending || !this.route.esid) return { state: 'gone' };
    if (!this.host.execInfo(this.machine.machine_id)?.features?.includes(EXEC_FEATURES.activity)) return { state: 'unsupported' };
    const r = await this.host.query(this.machine.machine_id, 'session.activity', {
      bid: this.bid, gen: this.gen, esid: this.route.esid, ...q,
    }, 12_000);
    if (!r.ok) return { state: 'unconfirmed' };
    const v = r.value as ActivityReply;
    if (v?.state === 'available' && typeof v.token === 'string' && v.token.length <= 128)
      return { state: v.state, token: v.token, ...(v.stop === true ? { stop: true } : {}), ...(v.background === true ? { background: true } : {}) };
    if (['gone', 'unsupported', 'stopped', 'stopping', 'backgrounded', 'refused'].includes(v?.state)) return { state: v.state };
    return { state: 'unconfirmed' };
  }

  async interrupt(turnId: string): Promise<void> {
    this.alive();
    this.host.enqueue(this.bid, 'interrupt', execCid.interrupt(turnId), { gen: this.gen, turnId });
    this.host.pump();
  }

  private readonly requestMeta = new Map<string, { esid: string; turnId?: string; evX: number }>();
  private readonly resolvedEsids = new Map<string, string>();
  private readonly proxyRequests = new Set<string>();
  private scannedLogProxyRequests = false;

  private isProxyRequest(requestId: string): boolean {
    if (this.proxyRequests.has(requestId)) return true;
    if (!this.pane || this.adopted || this.scannedLogProxyRequests) return false;
    this.scannedLogProxyRequests = true;
    for (const ev of this.kernel.events(this.sessionKey, 0)) {
      if (ev.body.t === 'request.opened' && ev.body.requireHuman === true) {
        this.proxyRequests.add(ev.body.requestId);
      }
    }
    return this.proxyRequests.has(requestId);
  }

  private supportsRespond(isProxy = false): boolean {
    const needed = !isProxy && (this.adopted || this.pane) ? EXEC_FEATURES.respond : EXEC_FEATURES.respondDriven;
    return (this.host.execInfo(this.machine.machine_id)?.features ?? []).includes(needed);
  }

  private respondCid(requestId: string, turnId?: string, esid?: string): string {
    const isProxy = this.isProxyRequest(requestId);
    if (!isProxy && (this.adopted || this.pane)) return execCid.respond(requestId);
    const meta = this.requestMeta.get(requestId);
    const openReq = (refreshTurnView(this.turns).openRequests?.() ?? []).find((r) => r.requestId === requestId);
    const openTurnId = turnId ?? meta?.turnId ?? openReq?.turnId;
    const scope =
      openTurnId ??
      (openReq?.seq !== undefined ? `s${openReq.seq}` : undefined) ??
      (meta?.evX !== undefined ? `x${meta.evX}` : undefined) ??
      esid ??
      meta?.esid ??
      this.route.esid;
    return execCid.respond(requestId, scope);
  }

  private respondBody(requestId: string, decision: Decision, esid?: string): Record<string, unknown> {
    const isProxy = this.isProxyRequest(requestId);
    const targetEsid = esid ?? this.requestMeta.get(requestId)?.esid ?? this.route.esid;
    return {
      gen: this.gen,
      ...((isProxy || (!this.adopted && !this.pane)) && targetEsid ? { esid: targetEsid } : {}),
      requestId,
      decision,
    };
  }

  /**
   * Inside the session layer's log transaction (host-executor §9.3, HX-11): records the `respond`
   * outbox row atomically with `request.resolved` so a host crash in between never loses the answer.
   */
  prepareRespond(requestId: string, decision: Decision): void {
    const isProxy = this.isProxyRequest(requestId);
    if (this.ended || this.ending || !this.supportsRespond(isProxy)) return;
    const cid = this.respondCid(requestId);
    this.host.enqueue(this.bid, 'respond', cid, this.respondBody(requestId, decision));
  }

  /**
   * Feature `respond` (observe-only §6, pane cards) and `respond.driven` (host-executor §5.3, §9.3,
   * driven headless bindings): sends the durable `respond` command (turn/esid-scoped for driven
   * bindings so a reused `requestId` in a later turn never collides in the outbox), never waiting
   * on the network. An executor without the required feature is refused as before.
   */
  async respond(requestId: string, decision: Decision): Promise<void> {
    this.alive();
    const isProxy = this.isProxyRequest(requestId);
    if (!this.supportsRespond(isProxy))
      throw new RemoteError('unsupported', `answering requests of a harness on ${this.machine.name} is not carried yet (its executor is too old: update it)`);
    const cid = this.respondCid(requestId);
    if (!this.host.hasCommand(this.bid, cid)) {
      this.host.enqueue(this.bid, 'respond', cid, this.respondBody(requestId, decision));
    }
    this.host.pump();
  }

  async close(reason: string): Promise<void> {
    if (this.ended) return;
    this.host.revokeBindingTokens(this.bid);
    this.host.enqueue(this.bid, 'close', execCid.close(this.bid, this.host.hostEpoch, this.gen), { gen: this.gen, reason });
    this.host.pump();
    this.end();
  }

  /** End the stream now, without a command (a refused open). */
  end(): void {
    this.ended = true;
    this.host.detach(this.bid, this);
    this.onEnd?.();
    this.wake();
  }

  wake(): void {
    const w = this.waiter;
    this.waiter = undefined;
    w?.();
  }

  private agyDispatch?: { turnId: string; inputId: string; esid?: string };
  private wakeReceipt?: { frame: ExecEv; jid: string; native: string };

  journalReset(logSeq: number): void {
    this.wakeReceipt = undefined;
    this.agyDispatch = undefined;
    this.workflows.reset(logSeq);
  }

  lost(reason: string): void {
    this.log('warn', `session ${this.sessionKey}: ${reason}`);
    this.ending = true;
    this.wake();
  }

  /**
   * What a session whose terminal started another conversation says when it ends (decision 68): the
   * session that follows that conversation (every bound terminal is followed as soon as it is
   * listed, under its own key), or that one will.
   */
  private switchedMessage(nativeId: string): string {
    const ended = `the terminal on ${this.machine.name} started a new conversation; this session ended and its history is kept`;
    if (!VALID_NATIVE_ID.test(nativeId)) return ended;
    const next = this.host.observeSessionForNative(this.machine.machine_id, nativeId);
    return `${ended}. The pane's new conversation is ${next ?? 'followed as a session of its own'}`;
  }

  /** A notice the host writes itself (not the executor's: it passes no filter). */
  private hostNotice(code: 'continuity' | 'session_ended', message: string): HarnessEvent {
    return { ts: Date.now(), level: 'primary', audience: 'status', durability: 'durable', body: { t: 'notice', code, message } };
  }

  private workflowFence(frame: ExecEv, journal: string): WorkflowFence | undefined {
    if (frame.e.body.t !== 'item.completed' && frame.e.body.t !== 'turn.completed' && frame.e.body.t !== 'turn.started') return;
    const route = this.route;
    if (route.session !== this || route.sessionKey !== this.sessionKey || route.machineId !== this.machine.machine_id) return;
    if (this.ending || this.panePending || frame.closed !== undefined || frame.bid !== this.bid || journal !== route.jid) return;
    if (!Number.isSafeInteger(frame.x) || frame.x <= 0 || frame.gen !== this.gen) return;
    if (!frame.esid || frame.esid !== route.esid || frame.esid !== (this.boundEsid ?? this.initialEsid)) return;
    if (this.supersededEsids.has(frame.esid) || route.supersededEsids.has(frame.esid)) return;
    return this.workflows;
  }

  // Only an admitted, projected late receipt can arm the next pull. Consume
  // it even if that pull is dropped, ephemeral or generated by the proxy.
  private agyContinuation(ev: ExecEv, jid: string, event: HarnessEvent, previous?: RemoteSession['wakeReceipt']): void {
    const wake = ev.agyWake;
    const native = this.route.nativeId;
    const dispatch = this.agyDispatch;
    if (!dispatch || !this.pane || this.adopted || !wake || !native || !this.workflowFence(ev, jid)) return;
    const b = ev.e.body;
    if (b.t === 'item.completed' && event.turnId === undefined && ev.task && ev.x === ev.task.endX + 1) {
      const run = backgroundRun(ev.e);
      if (event.body.t === 'item.completed' && run?.kind === 'command' && run.run === 'completed' && run.itemId === wake.itemId && run.agentId === wake.jobId &&
          /^task-\d+$/.test(wake.jobId.slice(native.length + 1)) && wake.jobId.startsWith(native + ':') &&
          this.turns.settled(run.turnId) === 'completed' && !this.turns.activeTurn?.()) this.wakeReceipt = { frame: ev, jid, native };
      return;
    }
    if (!previous || previous.jid !== jid || previous.native !== native) return;
    const prior = previous.frame;
    const proof = prior.agyWake;
    if (!prior.task || !proof || !prior.e.turnId || prior.x + 1 !== ev.x || prior.esid !== ev.esid ||
        !this.workflowFence(prior, jid) || proof.itemId !== wake.itemId || proof.jobId !== wake.jobId ||
        proof.noticeStep !== wake.noticeStep || !Number.isSafeInteger(wake.noticeStep + 1)) return;
    const file = /^ag:([a-z2-7]{8}):s(\d+):t\d+$/.exec(wake.itemId);
    if (!file || Number(file[2]) >= wake.noticeStep || b.t !== 'turn.started' || b.initiator !== 'harness' ||
        b.turnId !== 'o:' + file[1] + ':s' + (wake.noticeStep + 1) || ev.e.turnId !== b.turnId || b.inputIds.length ||
        b.owner !== undefined || b.checked !== undefined || b.replyRoute !== null || b.nativeTurnId !== undefined || b.run ||
        ev.task || ev.e.parentItemId !== undefined || ev.e.itemId !== undefined || ev.e.durability !== 'durable' ||
        ev.e.level !== 'primary' || ev.e.audience !== 'status' || this.turns.activeTurn?.()) return;
    agyContinuations.set(event, {
      dispatch, nextTurnId: b.turnId, nextSrc: execSrc(jid, ev.bid, ev.x),
      sessionKey: this.sessionKey, gen: this.gen, nativeId: this.machine.machine_id + '/' + native,
      turnId: prior.e.turnId, itemId: wake.itemId, jobId: wake.jobId,
      launch: execSrc(jid, ev.bid, prior.task.launchX), end: execSrc(jid, ev.bid, prior.task.endX),
      receipt: execSrc(jid, ev.bid, prior.x),
      matchesTarget: (placementKind, target) => placementKind === 'acp' && target?.kind === 'acp' && target.flavor === 'agy',
      current: () => this.agyDispatch === dispatch && !this.ended && this.route.nativeId === native && !!this.workflowFence(ev, jid),
    });
  }

  private alive(): void {
    if (this.ended || this.ending) throw new RemoteError('closed', `the session on ${this.machine.name} has ended`);
  }

  /**
   * The lane's pull is the ack's signal (§6.3): the code after a `yield` runs when the lane asks for
   * the next event, by when the previous one's log rows are written. The filter runs at pull time,
   * against the log as it is then.
   */
  private async *stream(): AsyncGenerator<HarnessEvent> {
    const r = this.route;
    for (;;) {
      if (this.ended) return;
      const item = r.queue.shift();
      if (!item) {
        if (this.ending) return this.end();
        await new Promise<void>((resolve) => (this.waiter = resolve));
        continue;
      }
      const prior = this.wakeReceipt;
      this.wakeReceipt = undefined;
      if ('own' in item) {
        const t = item.own.body.t === 'turn.completed' ? item.own.body.turnId : undefined;
        // The proxy's own ending of a turn the log already settled (the executor's replay got there first).
        if (t !== undefined && refreshTurnView(this.turns).settled(t) !== undefined) continue;
        // The proxy's own withdrawal of a request the log already resolved in that turn (RQ-1).
        if (item.own.body.t === 'request.resolved' && refreshTurnView(this.turns).resolvedRequest?.(item.own.body.requestId, item.own.turnId) !== undefined) continue;
        if (t !== undefined) this.host.turnDone(this.bid, t);
        yield item.own;
        continue;
      }
      if ('eph' in item) {
        // A passing event (§5.4 `eph`): to the lane as its own harnesses' are (subscribers, never the log); no cursor moves.
        const e = filterExecutorEph(item.eph, {
          turns: refreshTurnView(this.turns),
          dispatched: (turnId) => this.host.hasCommand(this.bid, execCid.startTurn(turnId)),
          ...(this.adopted ? { observe: true } : {}),
          ...(this.pane ? { pane: true } : {}),
        });
        if (e) yield e;
        continue;
      }
      const { ev, jid } = item;
      if (this.agyDispatch) {
        this.agyDispatch.esid ??= ev.esid;
        if (this.agyDispatch.esid !== ev.esid || ev.gen !== this.gen || ev.closed) this.agyDispatch = undefined;
      }
      if (r.pulledJid !== jid) {
        r.pulledJid = jid;
        r.pulledX = 0;
      }
      if (ev.x <= r.pulledX) continue; // already handed to the lane in this process
      r.pulledX = ev.x;
      const rawBody = ev.e.body as { t?: unknown; nativeTitle?: unknown; requestId?: unknown; requireHuman?: unknown; observe?: { pane?: unknown }; turnId?: unknown };
      const bodyType = typeof rawBody.t === 'string' ? rawBody.t : '';
      if ((ev.e.confirmOnly || (bodyType === 'session.ready' && rawBody.nativeTitle !== undefined)) && (ev.gen !== this.gen || ev.esid !== (this.boundEsid ?? r.esid) ||
          this.supersededEsids.has(ev.esid) || r.supersededEsids.has(ev.esid))) {
        this.host.droppedX(this.bid, ev.x);
        continue;
      }
      const isBindingLifecycle = bodyType === 'session.bound' || bodyType === 'session.closing' || ev.closed !== undefined;
      if (isBindingLifecycle && !this.isBindingEventCurrent(ev, bodyType)) {
        // Stale binding-lifecycle event (older generation or non-current compute binding):
        // drop and ack without touching route.esid, session placement, panePending, or the live session (RS-10).
        this.host.droppedX(this.bid, ev.x);
        continue;
      }
      const known = r.nativeId;
      const out = filterExecutorEvent(ev, jid, {
        workflows: this.workflowFence(ev, jid),
        machineId: this.machine.machine_id,
        machineName: this.machine.name,
        turns: refreshTurnView(this.turns),
        dispatched: (turnId) => this.host.hasCommand(this.bid, execCid.startTurn(turnId)),
        fenced: this.fenced,
        resolvedEsid: (turnId, requestId) => this.resolvedEsids.get(turnReqKey(turnId, requestId)) ?? this.initialEsid,
        ...(this.adopted ? { observe: true } : {}),
        ...(this.pane ? { pane: true } : {}),
      });
      if (this.panePending) {
        if (this.isBindingEventCurrent(ev, bodyType)) {
          const isLiveBound = rawBody.t === 'session.bound' && rawBody.observe?.pane !== undefined && out.event !== undefined;
          const isLiveReady = rawBody.t === 'session.ready' && out.event !== undefined;
          const isLiveTurn =
            rawBody.t === 'turn.started' &&
            typeof rawBody.turnId === 'string' &&
            refreshTurnView(this.turns).settled(rawBody.turnId) === undefined;
          if (isLiveBound || isLiveReady || isLiveTurn) {
            this.panePending = false;
            this.pendingEsid = undefined;
          }
        }
      }
      const isRequireHumanOpen = rawBody.t === 'request.opened' && rawBody.requireHuman === true && typeof rawBody.requestId === 'string';
      if (isRequireHumanOpen) {
        this.proxyRequests.add(rawBody.requestId as string);
        if (this.proxyRequests.size > 1024) {
          const oldest = this.proxyRequests.values().next().value;
          if (oldest !== undefined) this.proxyRequests.delete(oldest);
        }
      }
      const fx = out.effects;
      if (this.adopted && fx.nativeId !== undefined && fx.nativeId !== known) {
        const switchedKnown = known !== undefined;
        const foreignOwner = !switchedKnown && !this.host.observedNative(this.sessionKey, fx.nativeId);
        if (switchedKnown || foreignOwner) {
          // Legacy executor switched conversations in-place or bound to a native id already owned by another session:
          // end the old session cleanly without stealing the new native id, and drain/ack queued frames.
          const drainDropped = () => {
            while (r.queue.length > 0) {
              const q = r.queue.shift()!;
              if ('ev' in q) {
                if (r.pulledJid !== q.jid) {
                  r.pulledJid = q.jid;
                  r.pulledX = 0;
                }
                if (q.ev.x > r.pulledX) r.pulledX = q.ev.x;
                this.host.droppedX(this.bid, q.ev.x);
              }
            }
          };
          this.host.droppedX(this.bid, ev.x);
          drainDropped();
          this.host.observeEnded(this.sessionKey, 'ended');
          try {
            yield this.hostNotice('session_ended', this.switchedMessage(fx.nativeId));
          } finally {
            drainDropped();
            void this.close(switchedKnown ? 'switched conversation' : 'native id owned by another session');
          }
          return;
        }
      }
      const nativeId = fx.nativeId !== undefined && !fx.nativeId.startsWith('pending:') ? fx.nativeId : undefined;
      if (fx.esid !== undefined || nativeId !== undefined) this.host.setBinding(this.bid, { ...(fx.esid !== undefined ? { esid: fx.esid } : {}), ...(nativeId !== undefined ? { nativeId } : {}) });
      if (fx.turnDone !== undefined) this.host.turnDone(this.bid, fx.turnDone);
      if (((!this.adopted && !this.pane) || isRequireHumanOpen) && out.event?.body.t === 'request.opened') {
        const reqTurnId = out.event.turnId ?? this.turns.activeTurn?.();
        this.requestMeta.set(out.event.body.requestId, { esid: ev.esid, ...(reqTurnId !== undefined ? { turnId: reqTurnId } : {}), evX: ev.x });
        this.resolvedEsids.set(turnReqKey(reqTurnId, out.event.body.requestId), ev.esid);
        if (this.requestMeta.size > 1024) {
          const oldest = this.requestMeta.keys().next().value;
          if (oldest !== undefined) this.requestMeta.delete(oldest);
        }
        if (this.resolvedEsids.size > 1024) {
          const oldest = this.resolvedEsids.keys().next().value;
          if (oldest !== undefined) this.resolvedEsids.delete(oldest);
        }
      } else if (out.event?.body.t === 'request.resolved') {
        this.requestMeta.delete(out.event.body.requestId);
      }
      const evTurnId = ev.e.turnId ?? this.turns.activeTurn?.();
      if (fx.resendRespond !== undefined) {
        const isProxy = this.isProxyRequest(fx.resendRespond.requestId);
        if (((!this.adopted && !this.pane) || isProxy) && this.supportsRespond(isProxy)) {
          const cid = this.respondCid(fx.resendRespond.requestId, evTurnId, ev.esid);
          if (!this.host.hasCommand(this.bid, cid)) {
            this.host.enqueue(this.bid, 'respond', cid, this.respondBody(fx.resendRespond.requestId, fx.resendRespond.decision ?? { kind: 'deny', message: 'already resolved on host' }, ev.esid));
          }
          this.host.pump();
        }
      }
      if (fx.deny !== undefined) {
        const isProxy = this.isProxyRequest(fx.deny);
        if (((!this.adopted && !this.pane) || isProxy) && this.supportsRespond(isProxy)) {
          const cid = this.respondCid(fx.deny, evTurnId, ev.esid);
          if (!this.host.hasCommand(this.bid, cid)) {
            this.host.enqueue(this.bid, 'respond', cid, this.respondBody(fx.deny, { kind: 'deny', message: 'the turn is already settled on the host' }, ev.esid));
          }
          this.host.pump();
        } else {
          this.log('warn', `session ${this.sessionKey}: request ${fx.deny} of a settled turn on ${this.machine.name} stays open there (answering it needs the respond command)`);
        }
      }
      // A terminal's session, observed or in a pane agents-io opened (decision 68: one kind): how it ended, in its notice.
      const followsTerminal = this.adopted || this.pane;
      const observeCloseNotice =
        followsTerminal && out.event?.body.t === 'notice' && out.event.body.code === 'other'
          ? parseObserveCloseNotice(out.event.body.message)
          : undefined;
      if (observeCloseNotice && !ev.closed && (observeCloseNotice.kind === 'switched' || observeCloseNotice.kind === 'unbound')) {
        this.observeEndCause = observeCloseNotice;
      }
      // What ends an observed session for good (decision 68): it left its conversation (switched, unbound), or its
      // conversation is gone. Any other end (its terminal agent exited, the tab it was started again in closed) leaves
      // it startable again, as a pane session whose terminal UI exited: the next message opens it again.
      const endCause = ev.closed && followsTerminal ? (observeCloseNotice && observeCloseNotice.kind !== 'exited' ? observeCloseNotice : (this.observeEndCause ?? observeCloseNotice)) : undefined;
      const endsObserved = endCause !== undefined && endCause.kind !== 'exited';
      const redundantObserveExit =
        followsTerminal &&
        out.event?.body.t === 'notice' &&
        out.event.body.code === 'other' &&
        (ev.closed ? endsObserved && observeCloseNotice !== undefined : observeCloseNotice?.kind === 'switched' || observeCloseNotice?.kind === 'unbound');
      if (!out.event || redundantObserveExit) {
        this.host.droppedX(this.bid, ev.x);
      } else {
        // Re-offered `request.opened` for a request already open in the log: Lane confirms
        // the hydrated entry without appending a duplicate log row carrying `ev.x`, so mark
        // `ev.x` via `droppedX` after yield to advance `appliedX` and `ack` cleanly.
        const refreshedTurns = out.event.body.t === 'request.opened' ? refreshTurnView(this.turns) : undefined;
        const openedTurnId = out.event.turnId ?? refreshedTurns?.activeTurn?.();
        const reofferedOpen =
          refreshedTurns !== undefined &&
          (refreshedTurns.openRequests?.() ?? []).some(
            (req) => req.requestId === (out.event!.body as { requestId: string }).requestId && req.turnId === openedTurnId,
          );
        // `Lane` never persists `session.state` unless it is `stalled` or `error`; mark non-logged
        // states via `droppedX` as well so standalone consumers advance `appliedX` cleanly.
        const nonLoggedState =
          out.event.body.t === 'session.state' &&
          out.event.body.state !== 'stalled' &&
          out.event.body.state !== 'error';
        if (ev.agyWake) this.agyContinuation(ev, jid, out.event, prior);
        // A pane's final notice can trigger the next input before the lane pulls again.
        // Only the current binding's closed frame proves the exit. A conversation change
        // still has its own session_ended notice to deliver below.
        if (this.pane && ev.closed && !endsObserved && out.event.body.t === 'notice') this.finalEvent = out.event;
        yield out.event;
        if (reofferedOpen || nonLoggedState) this.host.droppedX(this.bid, ev.x);
        else this.host.handled(this.bid);
      }
      if (endsObserved) {
        const cause = endCause;
        this.host.observeEnded(this.sessionKey, 'ended');
        if (cause?.kind === 'switched') {
          yield this.hostNotice('session_ended', this.switchedMessage(cause.newNativeId));
        } else if (cause?.kind === 'unbound') {
          const cleanNote = sanitizeObserveNote(cause.note);
          yield this.hostNotice(
            'session_ended',
            cleanNote
              ? `the terminal on ${this.machine.name} left this conversation and its new conversation is not proved yet (${cleanNote}); this session ended and its history is kept. Send a message in the terminal or reopen it with its session id to follow the new conversation`
              : `the terminal on ${this.machine.name} left this conversation and its new conversation is not proved yet; this session ended and its history is kept. Send a message in the terminal or reopen it with its session id to follow the new conversation`,
          );
        } else {
          yield this.hostNotice('session_ended', `the terminal agent on ${this.machine.name} exited and its conversation is gone; this session ended and its history is kept`);
        }
      }
      if (ev.closed) {
        // A new open reacting to the notice may already have detached this stream.
        if (!this.ended) this.end();
        return;
      }
    }
  }
}

type ObserveCloseCause = { kind: 'exited' } | { kind: 'gone' } | { kind: 'switched'; newNativeId: string } | { kind: 'unbound'; note: string };

const VALID_NATIVE_ID = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/;
const UNSAFE_NOTE_CHARS = /[\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069\u200e\u200f]/g;

function sanitizeObserveNote(note: string): string {
  return note.replace(/[\r\n]+/g, ' ').replace(UNSAFE_NOTE_CHARS, '').trim().slice(0, 512);
}

function parseObserveCloseNotice(message: string): ObserveCloseCause | undefined {
  if (message === 'the terminal agent exited') return { kind: 'exited' };
  if (message.startsWith('the terminal agent exited and its conversation is gone')) return { kind: 'gone' };
  const sw = /^switched to conversation ([^:]+):/.exec(message);
  if (sw) return { kind: 'switched', newNativeId: sw[1]! };
  const unb = /^left conversation without proving a new one \((.+)\): this session ended/s.exec(message);
  if (unb) return { kind: 'unbound', note: sanitizeObserveNote(unb[1]!) };
  return undefined;
}
