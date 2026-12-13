import { existsSync, lstatSync, readdirSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { ensurePrivateDir, EXEC_HOST_FEATURES, sessionFilesDir, type StartupProgress } from '@agents-io/protocol';
import { HostRuntime, type ExecLog, type HostRuntimeOptions } from './bindings.js';
import { ensurePrivateDirectory, ExecutorBlobClient } from './blobs.js';
import { loadConfig, loadExecutorHarnessModules } from './config.js';
import { readToken } from './join.js';
import { Journal } from './journal.js';
import { Dialer, type DialerOptions } from './link.js';
import { acquireLock } from './lock.js';
import { addObserveInstances } from './observe/instances.js';
import type { CardsPace } from './observe/cards.js';
import type { Observer } from './observe/observer.js';
import type { HerdrExec } from './observe/herdr.js';
import type { InputPace } from './observe/input.js';
import type { ObservePace } from './observe/session.js';
import { blobsDir, journalDir, reachSocketPath, readExecutorVersion, selfCommand, tokenPath } from './paths.js';
import { ReachServer, type ReachServerWitnessHost } from './reach-server.js';
import { proveCallerProcess, type ProofSource, type PsRunner } from './reach-proof.js';
import { paneDriverFor } from './pane/drivers.js';
import { PaneHerdr, type PaneHerdrExec } from './pane/herdr.js';
import { LaunchServer, socketPathFor } from './pane/launch.js';
import type { PacePane, PaneDeps, PaneHolder } from './pane/session.js';
import { defaultAgyHomes, defaultClaudeConfigDirs, defaultCodexHomes, Discovery, type DiscoverOptions } from './observe/discover.js';
import { whereLine } from './observe/session.js';
import { ExecutorSkillSets } from './skill-sets.js';
import { agentToolsNow, executorHerdrIntegrations, keepAgentTools, logHerdrHomes, logSessionHookHomes } from './agent-tools.js';
import { herdrHomesOfProviders } from './herdr-integration.js';
import { sessionHookHomesOfProviders, SessionHooks } from './session-hooks.js';
import { ExecutorUpdateClient, type ExecutorKeeperContext } from './update-client.js';

/*
 * `aio-exec run`: one link and one journal per host in the config (phase 2 serves one host; the
 * state is laid out per `hostId` so it can serve several). At start, before any link, the turns an
 * earlier process left open are settled `ambiguous executor_restarted` (§7.2).
 *
 * With observing on (the config's `observe`, on by default where Claude Code is installed), one
 * `Observer` lists the terminal agents a person started here every 4 s for every host, its observe
 * instances join the config's, and the observe bindings an earlier process had are reopened from
 * their last cursor (docs/design/observe-only §2.2, §4.6).
 *
 * Panes (docs/design/session-placement §5, feature `pane`): one local socket for the launchers of
 * every host's pane bindings (0600, in the state directory), one herdr client for tabs; the uuids
 * the journals' `launch` records name are never listed as terminal agents. Before a pane starts
 * again after an exit (step 1c) the native id's holders are asked of the observer's scan, or of a
 * discovery of its own where observing is off.
 *
 * Typed input into herdr panes (observe-only increment 4, `observe.input`): the same herdr client,
 * also where panes are off, for adopted terminal agents in herdr panes.
 */

export interface RunOptions {
  stateDir: string;
  configPath: string;
  log: ExecLog;
  /**
   * The executor's environment (default: this process's): where it finds the harnesses' homes (`HOME`,
   * `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, `XDG_*`…) that it puts the aio skill, herdr's integration and its
   * session hooks in, and what its harnesses and panes start with. Tests hand it private homes.
   */
  env?: NodeJS.ProcessEnv;
  /** Tests: shorter timers and deadlines. */
  timers?: DialerOptions['timers'];
  adapterDeadlineMs?: { open: number; other: number };
  /** Tests: the observer's `ps`, its scan and the sessions' pace (the e2e's `AIO_EXEC_OBSERVE_PS`), typed input's pace. */
  observe?: { ps?: DiscoverOptions['ps']; proofPs?: PsRunner; scanMs?: number; pace?: Partial<ObservePace>; inputPace?: Partial<InputPace>; cardsPace?: Partial<CardsPace>; herdrExec?: HerdrExec; alive?: (pid: number) => boolean };
  /** This program as a command line, for the launch line (default: this Node and its script, or the binary). */
  self?: string[];
  /** Tests: the pane sessions' pace, how herdr is run, and whether a pane's process lives. */
  pane?: { pace?: Partial<PacePane>; exec?: PaneHerdrExec; alive?: (pid: number) => boolean; execve?: boolean; inputPace?: Partial<InputPace>; cardsPace?: Partial<CardsPace>; proc?: PaneDeps['proc']; held?: PaneDeps['held']; kill?: PaneDeps['kill']; children?: PaneDeps['children'] };
  /** Keeper control context when running under `aio exec keep`. */
  keeper?: ExecutorKeeperContext;
  /** Optional abort signal to cancel startup / journal replay cleanly. */
  signal?: AbortSignal;
  /** Progress updates emitted during startup (`starting` / `replaying` / `compacting`). */
  onStartupProgress?: (p: StartupProgress) => void;
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) {
    throw new DOMException('The operation was aborted', 'AbortError');
  }
}

export { selfCommand };

export interface RunningExecutor {
  runtimes: Map<string, HostRuntime>;
  dialers: Map<string, Dialer>;
  observer?: Observer;
  reachSocket: string;
  keeper?: ExecutorKeeperContext;
  stop(opts?: { handover?: boolean }): Promise<void>;
}

export async function runExecutor(o: RunOptions): Promise<RunningExecutor> {
  throwIfAborted(o.signal);
  const env = o.env ?? process.env;
  ensurePrivateDir(o.stateDir, 'state directory');
  const release = acquireLock(o.stateDir);
  // Session files (a resolved model's settings overlays, PL-2): ensure 0700 dir now, and snapshot
  // pre-start entries BEFORE dialing/attaching runtimes so deferred cleanup only removes stale files
  // from an earlier process, never touching files created by newly arrived commands.
  const sessionFiles = sessionFilesDir(o.stateDir);
  const preStartSessionFiles = new Map<string, number>();
  const preStartAttachEntries = new Map<string, number>();
  const attachRoot = join(sessionFiles, 'attachments');
  try {
    ensurePrivateDirectory(sessionFiles);
    for (const name of readdirSync(sessionFiles)) {
      if (name === 'attachments') continue;
      try {
        preStartSessionFiles.set(name, lstatSync(join(sessionFiles, name)).mtimeMs);
      } catch {
        // Ignore transient entries that disappeared during snapshot.
      }
    }
    let attachRootSt: ReturnType<typeof lstatSync> | undefined;
    try {
      attachRootSt = lstatSync(attachRoot);
    } catch {
      // Absent before first pane session.
    }
    if (attachRootSt && !attachRootSt.isSymbolicLink() && attachRootSt.isDirectory()) {
      for (const entry of readdirSync(attachRoot)) {
        try {
          preStartAttachEntries.set(entry, lstatSync(join(attachRoot, entry)).mtimeMs);
        } catch {
          // Ignore transient entries.
        }
      }
    }
  } catch (e) {
    release();
    throw e;
  }
  const runtimes = new Map<string, HostRuntime>();
  const dialers = new Map<string, Dialer>();
  const openedJournals: Journal[] = [];
  let runtimeLiveAt = Date.now();
  let config!: Awaited<ReturnType<typeof loadConfig>>;
  const updateClient = new ExecutorUpdateClient({
    stateDir: o.stateDir,
    log: o.log,
    activeVersion: readExecutorVersion(),
    ...(o.keeper ? { keeper: o.keeper } : {}),
    dialers,
  });
  updateClient.pruneStale();
  // The aio skill, herdr's integration and `aio` for the agents here, at each start (so after each update): reported in `hello.agentTools`.
  const herdrIntegrations = executorHerdrIntegrations({ configPath: o.configPath, env });
  // agents-io's session hook in the same homes: each harness says which session its process runs (the observer reads it).
  const sessionHooks = new SessionHooks({ stateDir: o.stateDir });
  // The hosts' skill sets (feature `skills`): installed where the aio skill goes, again at each start.
  const skillSets = new ExecutorSkillSets({ stateDir: o.stateDir, log: o.log, home: resolve(env.HOME?.trim() || homedir()) });
  const agentTools = keepAgentTools({
    stateDir: o.stateDir,
    configPath: o.configPath,
    env,
    log: o.log,
    herdr: herdrIntegrations,
    sessionHooks,
    skillSets,
    ...(o.keeper ? { slotsDir: o.keeper.slotsDir } : {}),
  });
  const witnessHosts = new Map<string, ReachServerWitnessHost>();
  let observer: Observer | undefined;
  const sock = socketPathFor(o.stateDir);
  const self = o.self ?? selfCommand();
  const launcher = new LaunchServer(sock.path, o.log, { stateDir: o.stateDir, self });
  const reach = reachSocketPath(o.stateDir);
  const reachServer = new ReachServer(reach.path, dialers, o.log, {
    observeEnabled: () => observer !== undefined,
    hosts: witnessHosts,
    isAnchorLive: (anchor) => observer?.discovery.liveOwners().has(anchor) ?? false,
    prove: async (pid, nonce) => {
      if (!observer) {
        return {
          ok: false,
          code: 'unmapped',
          message: 'terminal agent observation is disabled',
          retryable: false,
        };
      }
      const obs = observer;
      const source: ProofSource = {
        latestEntries: () => obs.discovery.latestEntries(),
        hiddenHostedOwners: () => obs.discovery.hiddenHostedOwners(),
        lastScanAt: () => obs.discovery.lastScanAt(),
        scanRev: () => obs.rev,
        // A scan newer than the caller, shared with every other caller; while scans fail, not before the next one is due.
        rescan: async () => {
          await obs.snapshot(obs.failed ? obs.nextDelayMs() : 0);
        },
      };
      return proveCallerProcess(pid, nonce, source, { timeoutMs: obs.discovery.psTimeoutMs(), ...(o.observe?.proofPs ? { ps: o.observe.proofPs } : {}) });
    },
  });
  let resolveObserverReady!: () => void;
  const initialObserverReady = new Promise<void>((r) => {
    resolveObserverReady = r;
  });
  let observerReadySettled = false;
  const markObserverReady = () => {
    if (observerReadySettled) return;
    observerReadySettled = true;
    resolveObserverReady();
  };
  try {
    throwIfAborted(o.signal);
    config = await loadConfig(o.configPath, env, { sessionFiles, stateDir: o.stateDir, ...(o.self ? { self: o.self } : {}) });
    throwIfAborted(o.signal);
    for (const w of config.warnings ?? []) o.log('warn', w);
    // The sessions agents-io drives here itself are never listed as terminal agents (§3.5).
    const driven = function* () {
      for (const r of runtimes.values())
        for (const b of r.journal.bindings.values()) {
          // Following a person's terminal uses the pane harness but does not launch its process.
          // Hiding that native id would cut off the very observer that proves the caller (RF-18).
          if (b.ended || !r.hasLiveBinding(b.bid) || (b.open.pane && r.isHandPane(b.bid))) continue;
          const inst = config.instances.get(b.harness);
          if (inst && inst.mode !== 'observe' && b.nativeId !== undefined) yield `${inst.kind}:${b.nativeId}`;
        }
    };
    // Terminal UIs agents-io started in herdr tabs (pane bindings), §5.2 step 4: from the journals'
    // `launch` records, the uuid and the pid it runs as while live; ended/exited tabs are not excluded
    // so a person resuming that conversation by hand with `/resume` is observed.
    const launched = function* () {
      for (const r of runtimes.values()) {
        for (const p of r.journal.panes.values()) {
          const b = r.journal.bindings.get(p.bid);
          const active = r.hasLiveBinding(p.bid) || (b !== undefined && !b.ended && p.step === 'launch' && !p.again);
          // A process that left its binding's conversation (decision 68) is another conversation's: listed as any terminal is.
          if (!active || p.left) continue;
          if (p.uuid !== undefined || p.pid !== undefined) {
            const harness = b?.harness;
            const inst = harness !== undefined ? config.instances.get(harness) : undefined;
            const kind = p.kind ?? inst?.kind ?? 'claude-code';
            // A former launch still identifies its own pid. Once we follow a different, hand-opened
            // process, its conversation id alone must no longer exclude that process from observation.
            const screenKind = r.isHandPane(p.bid) ? undefined : paneDriverFor(kind)?.screenKind(inst);
            yield {
              id: p.uuid !== undefined && screenKind ? `${screenKind}:${p.uuid}` : '',
              ...(p.pid !== undefined ? { pid: p.pid } : {}),
              ...(p.start !== undefined ? { startSec: p.start } : {}),
            };
          }
        }
      }
    };
    // One herdr client for tabs and for typed input (its own timeouts, outside the observe scan's budget).
    const herdr = new PaneHerdr({ ...(config.pane?.herdrPath ? { path: config.pane.herdrPath } : {}), ...(o.pane?.exec ? { exec: o.pane.exec } : {}) });
    observer = addObserveInstances(config, {
      env,
      excluded: driven,
      launched,
      log: o.log,
      herdr,
      sessionFiles,
      binderFile: join(o.stateDir, 'observe-binder.json'),
      hookRecords: sessionHooks.recordsDir,
      ...(o.observe?.ps ? { ps: o.observe.ps } : {}),
      ...(o.observe?.scanMs !== undefined ? { scanMs: o.observe.scanMs } : {}),
      ...(o.observe?.pace ? { pace: o.observe.pace } : {}),
      ...(o.observe?.inputPace ? { inputPace: o.observe.inputPace } : {}),
      ...(o.observe?.cardsPace ? { cardsPace: o.observe.cardsPace } : {}),
      ...(o.observe?.herdrExec ? { herdrExec: o.observe.herdrExec } : {}),
      ...(o.observe?.alive ? { alive: o.observe.alive } : {}),
    });
    // Feature `pane` only where the launcher can replace itself (`process.execve`) and its socket listens; else headless only, said once.
    let pane: HostRuntimeOptions['pane'];
    if (!(o.pane?.execve ?? typeof process.execve === 'function')) o.log('warn', `panes are off: this Node (${process.version}) has no process.execve, which the launcher needs (Node 24, or 22.15+ / 23.11+)`);
    else {
      try {
        await launcher.start();
        // The held check before a pane starts again (step 1c, PL-7): the observer's scan, or one of its own where observing is off.
        let own: Discovery | undefined;
        // A scan younger than the caller's `maxAgeMs` is shared (an open's check: a burst of reopens at start runs one).
        let last: { at: number; d: Discovery } | undefined;
        const scan = async (maxAgeMs: number): Promise<Discovery | undefined> => {
          if (last && Date.now() - last.at < maxAgeMs) return last.d;
          const d = await scanNow(maxAgeMs);
          last = d ? { at: Date.now(), d } : undefined;
          return d;
        };
        const scanNow = async (maxAgeMs: number): Promise<Discovery | undefined> => {
          if (observer) {
            // The shared scan (one in flight; a failed attempt counts as fresh): a burst of checks while `ps` fails runs no `ps` each.
            await observer.snapshot(maxAgeMs);
            return observer.failed ? undefined : observer.discovery;
          }
          // Its instances' own config/home dirs too: where their registry files or transcripts live.
          const claudeDirs = [...new Set([...(config.pane?.claudeConfigDirs ?? defaultClaudeConfigDirs(env, env.HOME?.trim() || homedir())), ...[...config.instances.values()].flatMap((i) => ((i.launch as { configDir?: string } | undefined)?.configDir ? [(i.launch as { configDir: string }).configDir] : []))])];
          const codexDirs = [...new Set([...(config.pane?.codexHomes ?? defaultCodexHomes(env, env.HOME?.trim() || homedir())), ...[...config.instances.values()].flatMap((i) => ((i.launch as { codexHome?: string } | undefined)?.codexHome ? [(i.launch as { codexHome: string }).codexHome] : []))])];
          const agyDirs = [...new Set([...(config.pane?.agyHomes ?? defaultAgyHomes(env, env.HOME?.trim() || homedir())), ...[...config.instances.values()].flatMap((i) => (typeof i.env.ANTIGRAVITY_CLI_CONFIG_DIR === 'string' && i.env.ANTIGRAVITY_CLI_CONFIG_DIR ? [i.env.ANTIGRAVITY_CLI_CONFIG_DIR] : []))])];
          own ??= new Discovery({ claudeConfigDirs: claudeDirs, codexHomes: codexDirs, agyHomes: agyDirs, herdr: config.pane?.herdr === 'off' ? 'off' : 'auto', ...(config.pane?.herdrPath ? { herdrPath: config.pane.herdrPath } : {}), excluded: driven, launched, hookRecords: sessionHooks.recordsDir });
          try {
            await own.scan();
            return own;
          } catch {
            return undefined;
          }
        };
        const held = async (nativeId: string, h: { maxAgeMs?: number; kind?: string } = {}): Promise<PaneHolder[] | undefined> => {
          const d = await scan(h.maxAgeMs ?? 0);
          const driverKind = h.kind ?? 'claude-code';
          const instKind = paneDriverFor(driverKind)?.screenKind() ?? driverKind;
          return d?.heldBy(instKind, nativeId).map((x) => ({ pid: x.pid, startSec: x.startSec, agentsIo: x.agentsIo, where: whereLine(x.where), ...(x.herdr ? { herdr: { server: x.herdr.server, pane: x.herdr.pane, ...(x.herdr.terminal ? { terminal: x.herdr.terminal } : {}) } } : {}) }));
        };
        pane = {
          herdr,
          launcher,
          env,
          sessionFiles,
          held: o.pane?.held ?? held,
          ...(o.pane?.proc ? { proc: o.pane.proc } : {}),
          ...(o.pane?.kill ? { kill: o.pane.kill } : {}),
          ...(o.pane?.children ? { children: o.pane.children } : {}),
          ...(o.pane?.pace ? { pace: o.pane.pace } : {}),
          ...(o.pane?.alive ? { alive: o.pane.alive } : {}),
          ...(o.pane?.inputPace ? { inputPace: o.pane.inputPace } : {}),
          ...(o.pane?.cardsPace ? { cardsPace: o.pane.cardsPace } : {}),
        };
      } catch (e) {
        o.log('warn', `panes are off: the launcher's socket ${sock.path} does not listen (${e instanceof Error ? e.message : String(e)})`);
      }
    }
    const totalOpenTabs = (): number => {
      let total = 0;
      for (const r of runtimes.values()) total += r.openTabCount();
      return total;
    };
    const evictOldestIdleTab = async (): Promise<boolean> => {
      const candidates: Array<{ runtime: HostRuntime; bid: string; lastActivityAt: number }> = [];
      for (const r of runtimes.values()) {
        for (const c of r.eligibleIdleTabs()) {
          candidates.push({ runtime: r, bid: c.bid, lastActivityAt: c.lastActivityAt });
        }
      }
      candidates.sort((a, b) => a.lastActivityAt - b.lastActivityAt);
      for (const c of candidates) {
        if (await c.runtime.tryAutoCloseIdleTab(c.bid, false)) return true;
      }
      return false;
    };
    throwIfAborted(o.signal);
    const activeHosts: Array<{
      hostId: string;
      url: string;
      token: () => string;
      jDir: string;
      stat: { bytesTotal: number; segmentsTotal: number };
    }> = [];
    for (const [hostId, { url }] of Object.entries(config.hosts)) {
      if (!existsSync(tokenPath(o.stateDir, hostId))) {
        o.log('error', `no token for host ${hostId}: join it with an invite link (\`aio exec join <link>\`)`);
        continue;
      }
      // Read at every dial: a `join` with a new link while this runs takes effect at the next connection.
      const jDir = journalDir(o.stateDir, hostId);
      activeHosts.push({
        hostId,
        url,
        token: () => readToken(o.stateDir, hostId),
        jDir,
        stat: Journal.statSegments(jDir),
      });
    }
    if (!activeHosts.length) throw new Error('no host to serve: join one with an invite link (`aio exec join <link>`)');

    const startedAt = Date.now();
    const totalBytesAll = activeHosts.reduce((sum, h) => sum + h.stat.bytesTotal, 0);
    const totalSegmentsAll = activeHosts.reduce((sum, h) => sum + h.stat.segmentsTotal, 0);
    const emitStartup = (p: StartupProgress) => {
      o.onStartupProgress?.(p);
      for (const d of dialers.values()) d.reportStartup(p);
    };

    const runtimeRefs = new Map<string, HostRuntime>();
    for (const h of activeHosts) {
      const dialer = new Dialer({
        url: h.url,
        token: h.token,
        expectedHostId: h.hostId,
        log: o.log,
        onRevoked: () => runtimeRefs.get(h.hostId)?.revokeAllTokens(),
        onLive: (d, rel) => void updateClient.onLive(d, rel),
        onUpdateOffer: (d, rel) => void updateClient.onOffer(d, rel),
        onUpdatePrestage: (d, rel) => void updateClient.onPrestage(d, rel),
        onUpdateApply: (d, req) => void updateClient.onApply(d, req),
        // The host's skill set: installed, and what became of it said back.
        onSkillSet: (d, set) =>
          void skillSets.apply(h.hostId, set).then((report) => {
            if (runtimeRefs.get(h.hostId)?.hasHostFeature(EXEC_HOST_FEATURES.skills)) d.sendSkillsStatus(report);
          }),
        ...(o.timers ? { timers: o.timers } : {}),
      });
      dialers.set(h.hostId, dialer);
    }

    emitStartup({
      stage: 'starting',
      startedAt,
      updatedAt: startedAt,
      bytesDone: 0,
      bytesTotal: totalBytesAll,
      segmentsDone: 0,
      segmentsTotal: totalSegmentsAll,
    });
    for (const d of dialers.values()) d.start();
    throwIfAborted(o.signal);

    let completedBytes = 0;
    let completedRecords = 0;
    let completedSegments = 0;
    let prevReportedBytes = 0;
    let prevReportedRecords = 0;
    let prevReportedSegments = 0;

    for (const h of activeHosts) {
      throwIfAborted(o.signal);
      let lastHostBytes = 0;
      let lastHostRecords = 0;
      let lastHostSegments = 0;
      const journal = await Journal.openAsync(h.jDir, {
        ...(o.signal ? { signal: o.signal } : {}),
        onProgress: (jp) => {
          if (jp.stage === 'replaying') {
            lastHostBytes = jp.bytesDone;
            lastHostRecords = jp.records;
            lastHostSegments = jp.segmentsDone;
            const bytesTotal = Math.max(totalBytesAll, completedBytes + jp.bytesTotal);
            const segmentsTotal = Math.max(totalSegmentsAll, completedSegments + jp.segmentsTotal);
            const bytesDone = Math.max(prevReportedBytes, completedBytes + jp.bytesDone);
            const records = Math.max(prevReportedRecords, completedRecords + jp.records);
            const segmentsDone = Math.max(prevReportedSegments, completedSegments + jp.segmentsDone);
            prevReportedBytes = bytesDone;
            prevReportedRecords = records;
            prevReportedSegments = segmentsDone;
            emitStartup({
              stage: 'replaying',
              startedAt,
              updatedAt: Date.now(),
              bytesDone,
              bytesTotal,
              records,
              segmentsDone,
              segmentsTotal,
            });
            return;
          }
          emitStartup({
            stage: 'compacting',
            startedAt,
            updatedAt: Date.now(),
            bytesDone: jp.bytesDone,
            bytesTotal: jp.bytesTotal,
            records: jp.records,
            segmentsDone: jp.segmentsDone,
            segmentsTotal: jp.segmentsTotal,
          });
        },
      });
      openedJournals.push(journal);
      completedBytes += Math.max(h.stat.bytesTotal, lastHostBytes);
      completedRecords += lastHostRecords;
      completedSegments += Math.max(h.stat.segmentsTotal, lastHostSegments);
      throwIfAborted(o.signal);

      const dialerRef = dialers.get(h.hostId)!;
      let runtimeRef: HostRuntime | undefined;
      const blobs = new ExecutorBlobClient({
        blobsDir: blobsDir(o.stateDir),
        hasBlobsFeature: () => runtimeRef?.hasHostFeature(EXEC_HOST_FEATURES.blobs) ?? false,
        requestChunk: (req) => dialerRef.requestBlobChunk(req),
        hasPutFeature: () => runtimeRef?.hasHostFeature(EXEC_HOST_FEATURES.blobPut) ?? false,
        sendPut: (frame) => dialerRef.sendBlobPut(frame),
        log: o.log,
      });
      const runtime = new HostRuntime({
        hostId: h.hostId,
        journal,
        config,
        log: o.log,
        stateDir: o.stateDir,
        env,
        reachSocket: reach.path,
        blobs,
        totalOpenTabs,
        evictOldestIdleTab,
        getUpdateReport: () => updateClient.buildReport(),
        // herdr's integration as it is now: the providers' homes found since the start are in it.
        getAgentTools: async () => {
          const r = await agentTools;
          const herdr = await herdrIntegrations.report();
          const hooks = sessionHooks.report();
          return agentToolsNow({ ...r, ...(herdr ? { herdr } : {}), ...(hooks ? { sessionHooks: hooks } : {}) });
        },
        getSkillSet: () => skillSets.reportFor(h.hostId),
        waitObserverReady: () => initialObserverReady,
        ...(pane ? { pane } : {}),
        ...(o.adapterDeadlineMs ? { adapterDeadlineMs: o.adapterDeadlineMs } : {}),
        ...(observer ? { observer } : {}),
      });
      runtimeRef = runtime;
      runtimeRefs.set(h.hostId, runtime);
      runtimes.set(h.hostId, runtime);
      const adoptedBids = await runtime.adoptHeldSessions();
      throwIfAborted(o.signal);
      runtime.settleOrphans(adoptedBids);
      // Closes an earlier process left (session-placement §5.7): given up before their signal, finished after it, exit graces armed again.
      runtime.resumeCloses();
      throwIfAborted(o.signal);
      witnessHosts.set(h.hostId, {
        supportsWitness: () => runtime.hasHostFeature(EXEC_HOST_FEATURES.agentRpcAs),
        flushObservedIfNeeded: (minRev) => {
          runtime.flushObservedIfNeeded(minRev);
        },
      });
    }
    await reachServer.start();
    throwIfAborted(o.signal);
    runtimeLiveAt = Date.now();
    // Feature `providers` (decision 84): this run asks its providers at once, so a host's first listing is this version's answer.
    const first = runtimes.values().next().value;
    // herdr's integration also in every home the providers name (a launcher's, one added by path), whenever they name another set.
    if (first) {
      const modules = await loadExecutorHarnessModules();
      first.providers().onHomes((found) => {
        void agentTools
          .then(() => herdrIntegrations.ensure(herdrHomesOfProviders(found.map((p) => ({ kind: p.report.kind, homeAbs: p.homeAbs })), modules)))
          .then((decided) => logHerdrHomes(o.log, decided));
        void agentTools.then(() => {
          const decided = sessionHooks.ensure(sessionHookHomesOfProviders(found.map((p) => ({ kind: p.report.kind, homeAbs: p.homeAbs })), modules));
          if (decided.length) logSessionHookHomes(o.log, { homes: decided });
        });
      });
    }
    if (first) void first.providers().list().catch((e: unknown) => o.log('warn', `asking this machine's providers: ${e instanceof Error ? e.message : String(e)}`));
    for (const [hostId, dialer] of dialers.entries()) {
      dialer.attachRuntime(runtimes.get(hostId)!);
    }
    // Each host's kept skill set, installed again into the folders found at this start; its host is told when the link is live.
    for (const [hostId, dialer] of dialers.entries()) {
      void skillSets
        .reinstall(hostId)
        .then((report) => {
          if (report && runtimes.get(hostId)?.hasHostFeature(EXEC_HOST_FEATURES.skills)) dialer.sendSkillsStatus(report);
        })
        .catch((e: unknown) => o.log('warn', `skill set of host ${hostId}: ${e instanceof Error ? e.message : String(e)}`));
    }
  } catch (e) {
    markObserverReady();
    updateClient.close();
    await Promise.all([...dialers.values()].map((d) => d.stop().catch(() => undefined)));
    for (const r of runtimes.values()) {
      await r.stop({ handover: true }).catch(() => undefined);
      r.journal.close();
    }
    for (const j of openedJournals) {
      j.close();
    }
    await reachServer.stop();
    reach.cleanup();
    await launcher.stop();
    sock.cleanup();
    release();
    throw e;
  }
  const cleanupStaleSessionFiles = () => {
    const kept = new Set<string>(['attachments']);
    const keptAttach = new Set<string>();
    for (const r of runtimes.values()) {
      for (const file of r.keptSessionFiles()) {
        kept.add(file);
        kept.add(basename(file));
      }
      for (const dir of r.keptAttachDirs()) {
        keptAttach.add(dir);
      }
    }
    try {
      let n = 0;
      for (const [name, preMtime] of preStartSessionFiles) {
        const full = join(sessionFiles, name);
        if (kept.has(full) || kept.has(name)) continue;
        try {
          const curMtime = lstatSync(full).mtimeMs;
          if (curMtime > preMtime || (runtimeLiveAt > preMtime && curMtime >= runtimeLiveAt)) continue;
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
        }
        rmSync(full, { recursive: true, force: true });
        n += 1;
      }
      let cleanupAttachRootSt: ReturnType<typeof lstatSync> | undefined;
      try {
        cleanupAttachRootSt = lstatSync(attachRoot);
      } catch {
        // Absent.
      }
      if (cleanupAttachRootSt && !cleanupAttachRootSt.isSymbolicLink() && cleanupAttachRootSt.isDirectory()) {
        for (const [entry, preMtime] of preStartAttachEntries) {
          const p = join(attachRoot, entry);
          if (keptAttach.has(p)) continue;
          try {
            const curMtime = lstatSync(p).mtimeMs;
            if (curMtime > preMtime || (runtimeLiveAt > preMtime && curMtime >= runtimeLiveAt)) continue;
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue;
          }
          rmSync(p, { recursive: true, force: true });
        }
      }
      if (n) o.log('info', `removed ${n} session file${n === 1 ? '' : 's'} a previous executor left`);
    } catch (e) {
      o.log('warn', `cleaning session files: ${e instanceof Error ? e.message : String(e)}`);
    }
  };
  let needsAsyncReopen = Boolean(observer);
  if (!needsAsyncReopen) {
    for (const r of runtimes.values()) {
      if (r.journal.panes.size > 0) {
        needsAsyncReopen = true;
        break;
      }
      for (const b of r.journal.bindings.values()) {
        if (!b.ended && config.instances.get(b.harness)?.mode === 'observe') {
          needsAsyncReopen = true;
          break;
        }
      }
      if (needsAsyncReopen) break;
    }
  }
  if (!needsAsyncReopen) {
    markObserverReady();
    cleanupStaleSessionFiles();
  }
  const bgAbort = new AbortController();
  const bgStartupPromise = needsAsyncReopen
    ? (async () => {
        try {
          if (observer && !bgAbort.signal.aborted) {
            try {
              await observer.scan();
            } catch (e) {
              o.log('warn', `initial observer scan: ${e instanceof Error ? e.message : String(e)}`);
            }
            if (!bgAbort.signal.aborted) observer.start();
          }
        } finally {
          markObserverReady();
        }
        if (bgAbort.signal.aborted) return;
        // Read-only sessions get no command that would rebuild them: they are reopened now, from their last cursor; and
        // pane sessions whose terminal UI outlived the previous process are followed again (session-placement §5.6 step 1c).
        for (const r of runtimes.values()) {
          if (bgAbort.signal.aborted) return;
          await r.reopenObserved().catch((e: unknown) => o.log('error', `reopening observed sessions: ${e instanceof Error ? e.message : String(e)}`));
        }
        if (bgAbort.signal.aborted) return;
        cleanupStaleSessionFiles();
      })()
    : Promise.resolve();
  let stopping: Promise<void> | undefined;
  return {
    runtimes,
    dialers,
    ...(observer ? { observer } : {}),
    reachSocket: reach.path,
    ...(o.keeper ? { keeper: o.keeper } : {}),
    stop: (opts?: { handover?: boolean }) =>
      (stopping ??= (async () => {
        bgAbort.abort();
        observer?.stop();
        if (opts?.handover) await updateClient.emitSwitching();
        updateClient.close();
        await Promise.all([...dialers.values()].map((d) => d.stop(opts)));
        const runtimeStops = Promise.all([...runtimes.values()].map((r) => r.stop(opts)));
        markObserverReady();
        await bgStartupPromise.catch(() => undefined);
        await runtimeStops;
        await reachServer.stop();
        reach.cleanup();
        for (const r of runtimes.values()) r.journal.close();
        await launcher.stop();
        sock.cleanup();
        release();
      })()),
  };
}
