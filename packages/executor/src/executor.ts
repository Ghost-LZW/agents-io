import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { basename, join } from 'node:path';
import { ensurePrivateDir, EXEC_HOST_FEATURES, resetSessionFiles, sessionFilesDir, type HostSlotsStatus } from '@agents-io/protocol';
import { HostRuntime, type ExecLog, type HostRuntimeOptions } from './bindings.js';
import { ExecutorBlobClient } from './blobs.js';
import { loadConfig } from './config.js';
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
import { defaultAgyHomes, defaultClaudeConfigDirs, defaultCodexHomes, Discovery } from './observe/discover.js';
import { whereLine } from './observe/session.js';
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
  /** Tests: shorter timers and deadlines. */
  timers?: DialerOptions['timers'];
  adapterDeadlineMs?: { open: number; other: number };
  /** Tests: the observer's `ps`, its scan and the sessions' pace (the e2e's `AIO_EXEC_OBSERVE_PS`), typed input's pace. */
  observe?: { ps?: () => string; proofPs?: PsRunner; scanMs?: number; pace?: Partial<ObservePace>; inputPace?: Partial<InputPace>; cardsPace?: Partial<CardsPace>; herdrExec?: HerdrExec; alive?: (pid: number) => boolean };
  /** This program as a command line, for the launch line (default: this Node and its script, or the binary). */
  self?: string[];
  /** Tests: the pane sessions' pace, how herdr is run, and whether a pane's process lives. */
  pane?: { pace?: Partial<PacePane>; exec?: PaneHerdrExec; alive?: (pid: number) => boolean; execve?: boolean; inputPace?: Partial<InputPace>; cardsPace?: Partial<CardsPace>; proc?: PaneDeps['proc']; held?: PaneDeps['held']; kill?: PaneDeps['kill'] };
  /** Keeper control context when running under `aio exec keep`. */
  keeper?: ExecutorKeeperContext;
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
  ensurePrivateDir(o.stateDir, 'state directory');
  const release = acquireLock(o.stateDir);
  // Session files (a resolved model's settings overlays, PL-2): ensure 0700 dir now, then defer cleanup
  // until after `adoptHeldSessions()` and `reopenObserved()` so adopted held CLIs and live panes keep theirs.
  const sessionFiles = sessionFilesDir(o.stateDir);
  try {
    mkdirSync(sessionFiles, { recursive: true, mode: 0o700 });
    if (!lstatSync(sessionFiles).isDirectory()) throw new Error(`${sessionFiles} is not a directory`);
    chmodSync(sessionFiles, 0o700);
  } catch (e) {
    release();
    throw e;
  }
  const runtimes = new Map<string, HostRuntime>();
  const dialers = new Map<string, Dialer>();
  const updateClient = new ExecutorUpdateClient({
    stateDir: o.stateDir,
    log: o.log,
    activeVersion: readExecutorVersion(),
    ...(o.keeper ? { keeper: o.keeper } : {}),
    dialers,
  });
  updateClient.pruneStale();
  const witnessHosts = new Map<string, ReachServerWitnessHost>();
  let observer: Observer | undefined;
  const sock = socketPathFor(o.stateDir);
  const launcher = new LaunchServer(sock.path, o.log);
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
        rescan: async () => {
          await obs.scan();
        },
      };
      return proveCallerProcess(pid, nonce, source, o.observe?.proofPs ? { ps: o.observe.proofPs } : {});
    },
  });
  try {
    const config = await loadConfig(o.configPath, process.env, { sessionFiles, stateDir: o.stateDir, ...(o.self ? { self: o.self } : {}) });
    for (const w of config.warnings ?? []) o.log('warn', w);
    // The sessions agents-io drives here itself are never listed as terminal agents (§3.5).
    const driven = function* () {
      for (const r of runtimes.values())
        for (const b of r.journal.bindings.values()) {
          const inst = config.instances.get(b.harness);
          if (inst && inst.mode !== 'observe' && b.nativeId !== undefined) yield `${inst.kind}:${b.nativeId}`;
        }
    };
    // Terminal UIs agents-io started in herdr tabs (pane bindings), §5.2 step 4: from the journals'
    // `launch` records, the uuid and the pid it runs as; never listed as hand-started (§5.2 step 4).
    const launched = function* () {
      for (const r of runtimes.values()) {
        for (const p of r.journal.panes.values()) {
          if (p.uuid !== undefined || p.pid !== undefined) {
            const harness = r.journal.bindings.get(p.bid)?.harness;
            const inst = harness !== undefined ? config.instances.get(harness) : undefined;
            const kind = p.kind ?? inst?.kind ?? 'claude-code';
            const screenKind = paneDriverFor(kind)?.screenKind(inst);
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
      excluded: driven,
      launched,
      log: o.log,
      herdr,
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
          const d = await scanNow();
          last = d ? { at: Date.now(), d } : undefined;
          return d;
        };
        const scanNow = async (): Promise<Discovery | undefined> => {
          if (observer) {
            await observer.scan();
            return observer.failed ? undefined : observer.discovery;
          }
          // Its instances' own config/home dirs too: where their registry files or transcripts live.
          const claudeDirs = [...new Set([...(config.pane?.claudeConfigDirs ?? defaultClaudeConfigDirs()), ...[...config.instances.values()].flatMap((i) => ((i.launch as { configDir?: string } | undefined)?.configDir ? [(i.launch as { configDir: string }).configDir] : []))])];
          const codexDirs = [...new Set([...(config.pane?.codexHomes ?? defaultCodexHomes()), ...[...config.instances.values()].flatMap((i) => ((i.launch as { codexHome?: string } | undefined)?.codexHome ? [(i.launch as { codexHome: string }).codexHome] : []))])];
          const agyDirs = [...new Set([...(config.pane?.agyHomes ?? defaultAgyHomes()), ...[...config.instances.values()].flatMap((i) => (typeof i.env.ANTIGRAVITY_CLI_CONFIG_DIR === 'string' && i.env.ANTIGRAVITY_CLI_CONFIG_DIR ? [i.env.ANTIGRAVITY_CLI_CONFIG_DIR] : []))])];
          own ??= new Discovery({ claudeConfigDirs: claudeDirs, codexHomes: codexDirs, agyHomes: agyDirs, herdr: config.pane?.herdr === 'off' ? 'off' : 'auto', ...(config.pane?.herdrPath ? { herdrPath: config.pane.herdrPath } : {}), excluded: driven, launched });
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
          self: o.self ?? selfCommand(),
          env: process.env,
          sessionFiles,
          held: o.pane?.held ?? held,
          ...(o.pane?.proc ? { proc: o.pane.proc } : {}),
          ...(o.pane?.kill ? { kill: o.pane.kill } : {}),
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
    for (const [hostId, { url }] of Object.entries(config.hosts)) {
      if (!existsSync(tokenPath(o.stateDir, hostId))) {
        o.log('error', `no token for host ${hostId}: join it with an invite link (\`aio exec join <link>\`)`);
        continue;
      }
      // Read at every dial: a `join` with a new link while this runs takes effect at the next connection.
      const token = () => readToken(o.stateDir, hostId);
      const journal = Journal.open(journalDir(o.stateDir, hostId));
      let runtimeRef: HostRuntime | undefined;
      let dialerRef: Dialer | undefined;
      const blobs = new ExecutorBlobClient({
        blobsDir: blobsDir(o.stateDir),
        hasBlobsFeature: () => runtimeRef?.hasHostFeature(EXEC_HOST_FEATURES.blobs) ?? false,
        requestChunk: (req) =>
          dialerRef
            ? dialerRef.requestBlobChunk(req)
            : Promise.resolve({
                t: 'blob.chunk',
                reqId: req.reqId,
                ref: req.ref,
                error: { code: 'link_dropped', message: 'host link is not started' },
              }),
        log: o.log,
      });
      const runtime = new HostRuntime({
        hostId,
        journal,
        config,
        log: o.log,
        stateDir: o.stateDir,
        reachSocket: reach.path,
        blobs,
        totalOpenTabs,
        evictOldestIdleTab,
        getUpdateReport: () => updateClient.buildReport(),
        ...(pane ? { pane } : {}),
        ...(o.adapterDeadlineMs ? { adapterDeadlineMs: o.adapterDeadlineMs } : {}),
        ...(observer ? { observer } : {}),
      });
      runtimeRef = runtime;
      const adoptedBids = await runtime.adoptHeldSessions();
      runtime.settleOrphans(adoptedBids);
      // Closes an earlier process left (session-placement §5.7): given up before their signal, finished after it, exit graces armed again.
      runtime.resumeCloses();
      const dialer = new Dialer({
        url,
        token,
        runtime,
        log: o.log,
        onRevoked: () => runtime.revokeAllTokens(),
        onLive: (d, rel) => void updateClient.onLive(d, rel),
        onUpdateOffer: (d, rel) => void updateClient.onOffer(d, rel),
        onUpdateApply: (d, req) => void updateClient.onApply(d, req),
        ...(o.timers ? { timers: o.timers } : {}),
      });
      dialerRef = dialer;
      runtimes.set(hostId, runtime);
      dialers.set(hostId, dialer);
      witnessHosts.set(hostId, {
        supportsWitness: () => runtime.hasHostFeature(EXEC_HOST_FEATURES.agentRpcAs),
        flushObservedIfNeeded: (minRev) => {
          runtime.flushObservedIfNeeded(minRev);
        },
      });
    }
    if (!dialers.size) throw new Error('no host to serve: join one with an invite link (`aio exec join <link>`)');
  } catch (e) {
    updateClient.close();
    for (const r of runtimes.values()) {
      await r.stop({ handover: true }).catch(() => undefined);
      r.journal.close();
    }
    await reachServer.stop();
    reach.cleanup();
    await launcher.stop();
    sock.cleanup();
    release();
    throw e;
  }
  if (observer) {
    await observer.scan();
    observer.start();
  }
  // Read-only sessions get no command that would rebuild them: they are reopened now, from their last cursor; and
  // pane sessions whose terminal UI outlived the previous process are followed again (session-placement §5.6 step 1c).
  for (const r of runtimes.values()) await r.reopenObserved().catch((e: unknown) => o.log('error', `reopening observed sessions: ${e instanceof Error ? e.message : String(e)}`));
  // Deferred `session-files/` cleanup: preserve overlays of adopted held sessions, live panes, and active attachments.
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
    const n = resetSessionFiles(sessionFiles, kept);
    const attachRoot = join(sessionFiles, 'attachments');
    if (existsSync(attachRoot)) {
      for (const entry of readdirSync(attachRoot)) {
        const p = join(attachRoot, entry);
        if (!keptAttach.has(p)) rmSync(p, { recursive: true, force: true });
      }
    }
    if (n) o.log('info', `removed ${n} session file${n === 1 ? '' : 's'} a previous executor left`);
  } catch (e) {
    o.log('warn', `cleaning session files: ${e instanceof Error ? e.message : String(e)}`);
  }
  try {
    await reachServer.start();
  } catch (e) {
    for (const r of runtimes.values()) {
      await r.stop({ handover: true }).catch(() => undefined);
      r.journal.close();
    }
    await reachServer.stop();
    reach.cleanup();
    await launcher.stop();
    sock.cleanup();
    release();
    throw e;
  }
  for (const d of dialers.values()) d.start();
  let stopping: Promise<void> | undefined;
  return {
    runtimes,
    dialers,
    ...(observer ? { observer } : {}),
    reachSocket: reach.path,
    ...(o.keeper ? { keeper: o.keeper } : {}),
    stop: (opts?: { handover?: boolean }) =>
      (stopping ??= (async () => {
        observer?.stop();
        if (opts?.handover) await updateClient.emitSwitching();
        updateClient.close();
        await Promise.all([...dialers.values()].map((d) => d.stop(opts)));
        await Promise.all([...runtimes.values()].map((r) => r.stop(opts)));
        await reachServer.stop();
        reach.cleanup();
        for (const r of runtimes.values()) r.journal.close();
        await launcher.stop();
        sock.cleanup();
        release();
      })()),
  };
}
