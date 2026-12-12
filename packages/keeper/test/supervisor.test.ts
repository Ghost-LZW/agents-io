import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { errors, HostSlotsStatus as HostSlotsStatusSchema } from '@agents-io/protocol';
import {
  acquireSlotsLock,
  assertSocketPathFits,
  extractDaemonFatalLine,
  formatBothSlotsFailedReason,
  isPidAlive,
  KeeperControlClient,
  KeeperControlError,
  KeeperSupervisor,
  readCurrentSlot,
  readKeeperHistory,
  readKeeperLast,
  readKeeperState,
  readSlotMeta,
  resolveKeeperTimingConfig,
  seedSlot,
  slotDir,
  writeKeeperState,
  type HostSlotsStatus,
} from '../src/index.js';

interface FakeDaemonBehavior {
  version: string;
  schemaVersion?: number;
  minReaderVersion?: number;
  dbMinReaderVersion?: number;
  dataDir?: string;
  eventLogFile?: string;
  channels?: Array<{ id: string; account: string; tenant?: string; state: 'starting' | 'running' | 'failed' | 'stopped'; connected: boolean }>;
  health?: {
    ok?: boolean;
    sqliteOk?: boolean;
    channelsFailed?: number;
    channelsDisconnected?: number;
    channelsTotal?: number;
    tenantsFailed?: number;
    eventLoopLagMs?: number;
    maxEventLoopDelayMs?: number;
    replay?: { eventsApplied: number; queuedEvents: number; unackedBytes: number };
    delayMs?: number;
  };
  /** Delay health replies by `delayMs` starting from the Nth probe (1-indexed, optionally up to `to`). */
  delayFromProbe?: { from: number; to?: number; delayMs: number };
  /** Fail health probes starting from the Nth probe (1-indexed; 1 is readiness gate, 2+ are probation). */
  failHealthFromProbe?: number;
  /** Report channelsFailed=1 starting from Nth probe. */
  channelFailFromProbe?: number;
  /** Report tenantsFailed=1 starting from Nth probe. */
  tenantFailFromProbe?: number;
  /** Report channelsDisconnected=1 starting from Nth probe (while ok=true). */
  channelDisconnectFromProbe?: number;
  /** Drop health reply (timeout) starting from Nth probe. */
  timeoutHealthFromProbe?: number;
  /** Exit with code 1 after N ms of serving. */
  crashAfterServingMs?: number;
  /** Ignore drain message (never exit until SIGKILL) and spawn a non-detached helper child. */
  hangDrain?: boolean;
  /** Reply released(clean=false) and refuse to exit until SIGKILL. */
  uncleanDrain?: boolean;
  /** Reply released(clean=false), spawn a non-detached helper child, and exit IMMEDIATELY (tests P1-1). */
  fastUncleanExitWithHelper?: boolean;
  /** Delay host check by N ms (for concurrent operation serialization tests). */
  checkDelayMs?: number;
  /** Fail host check. */
  checkOk?: boolean;
  checkReason?: string;
  /** Write backup file content when receiving backup IPC. */
  backupContent?: string;
  /** Support zero-gap keeper-reload child adoption over adopt.sock. */
  adoptSupported?: boolean;
  /** Optional keeperFingerprint reported by host version --json. */
  keeperFingerprint?: string;
  /** Emit progressive `starting` IPC frames before `serving` (or stay silent/frozen). */
  startupSequence?: Array<{
    delayMs: number;
    stage: 'starting' | 'replaying' | 'compacting' | 'reopening';
    bytesDone?: number;
    bytesTotal?: number;
    records?: number;
    segmentsDone?: number;
    segmentsTotal?: number;
    message?: string;
  }>;
  /** Never emit `serving` after startupSequence (or emit nothing at all). */
  startupSilent?: boolean;
  /** After startupSequence, repeat frozen counters indefinitely without advancing. */
  startupFrozen?: {
    intervalMs: number;
    stage: 'starting' | 'replaying' | 'compacting' | 'reopening';
    bytesDone: number;
    records: number;
  };
  /** If this file exists when `startServing()` runs, emit `{ t: 'fatal', stage: 'activate', message }` from its contents and exit 1. */
  activateFatalFile?: string;
  /** Customize `host preflight` behavior in fake daemon release. */
  preflightOk?: boolean;
  preflightCode?: string;
  preflightExitCode?: number;
  preflightFatal?: string;
  preflightUnsupported?: boolean;
  preflightDelayMs?: number;
  preflightMarkerFile?: string;
  preflightRestoreFailures?: Array<{ kind: string; key: string; sessionKey?: string; code: string; reason: string; at: number }>;
  preflightRollbackIncompatible?: boolean;
}

const temps: string[] = [];
const activeKeepers: KeeperSupervisor[] = [];

function makeShortTempDir(prefix = 'ak-'): string {
  const base = process.platform === 'win32' ? tmpdir() : '/tmp';
  const dir = mkdtempSync(join(base, prefix));
  temps.push(dir);
  return dir;
}

function makeFakeDaemonRelease(dir: string, behavior: FakeDaemonBehavior): string {
  const cliDir = join(dir, 'packages', 'daemon', 'dist');
  mkdirSync(cliDir, { recursive: true });
  writeFileSync(join(dir, 'behavior.json'), JSON.stringify(behavior, null, 2));

  const cliCode = `#!/usr/bin/env node
import { appendFileSync, chmodSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { dirname, join } from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const rootDir = dirname(dirname(dirname(dirname(fileURLToPath(import.meta.url)))));
function loadBehavior() {
  return JSON.parse(readFileSync(join(rootDir, 'behavior.json'), 'utf8'));
}

const args = process.argv.slice(2);
const b0 = loadBehavior();
const schemaVersion = b0.schemaVersion ?? 1;
const minReaderVersion = b0.minReaderVersion ?? 1;

if (args[0] === 'host' && args[1] === 'version') {
  console.log(JSON.stringify({
    version: b0.version,
    protocol: 1,
    keeperProtocol: 1,
    schemaVersion,
    minReaderVersion,
    ...(b0.keeperFingerprint ? { keeperFingerprint: b0.keeperFingerprint } : {}),
  }));
  process.exit(0);
}

if (args[0] === 'host' && args[1] === 'check') {
  const runCheck = () => {
    const idx = args.indexOf('--against-schema');
    const against = idx >= 0 ? Number(args[idx + 1]) : 1;
    const ok = b0.checkOk !== false;
    if (!ok) {
      console.log(JSON.stringify({
        ok: false,
        code: 'check_failed',
        reason: b0.checkReason ?? 'check failed',
        version: b0.version,
        schemaVersion,
        minReaderVersion,
      }));
      process.exit(1);
    }
    if (minReaderVersion > against) {
      console.log(JSON.stringify({
        ok: false,
        code: 'incompatible_rollback_schema',
        reason: 'minReaderVersion ' + minReaderVersion + ' > active schema ' + against,
        version: b0.version,
        schemaVersion,
        minReaderVersion,
      }));
      process.exit(65);
    }
    console.log(JSON.stringify({
      ok: true,
      version: b0.version,
      schemaVersion,
      minReaderVersion,
    }));
    process.exit(0);
  };
  if (typeof b0.checkDelayMs === 'number' && b0.checkDelayMs > 0) {
    setTimeout(runCheck, b0.checkDelayMs);
  } else {
    runCheck();
  }
} else if (args[0] === 'host' && args[1] === 'preflight') {
  const runPf = () => {
    if (b0.preflightMarkerFile) {
      appendFileSync(b0.preflightMarkerFile, JSON.stringify({ version: b0.version, args }) + '\\n');
    }
    if (b0.preflightUnsupported) {
      console.error('unknown host subcommand "preflight" (run \`aio host --help\`)');
      process.exit(2);
    }
    const idx = args.indexOf('--against-schema');
    const against = idx >= 0 ? Number(args[idx + 1]) : 1;
    if (b0.preflightOk === false) {
      const exitCode = b0.preflightExitCode ?? 1;
      console.log(JSON.stringify({
        ok: false,
        outcome: 'fatal',
        code: b0.preflightCode ?? 'preflight_fatal',
        version: b0.version,
        schemaVersion,
        minReaderVersion,
        fatal: b0.preflightFatal ?? 'synthetic preflight fatal',
        restoreFailures: b0.preflightRestoreFailures ?? [],
        snapshotDir: join(rootDir, 'fake-snapshot'),
        logPath: join(rootDir, 'fake-preflight.log'),
        rerunCommand: 'aio host preflight ' + rootDir,
      }));
      process.exit(exitCode);
    }
    const rollbackCompatible = b0.preflightRollbackIncompatible ? false : minReaderVersion <= against;
    console.log(JSON.stringify({
      ok: true,
      outcome: 'ok',
      version: b0.version,
      schemaVersion,
      minReaderVersion,
      snapshot: { bytes: 4096, durationMs: 2, files: 1, limitBytes: 4294967296, existed: true },
      schema: {
        before: { schemaVersion: against, minReaderVersion: 1 },
        after: { schemaVersion, minReaderVersion: b0.preflightRollbackIncompatible ? against + 1 : minReaderVersion },
        migrated: schemaVersion > against,
        migrationMs: 1,
        liveStateMigrated: false,
        againstSchema: against,
        rollbackCompatible,
        ...(rollbackCompatible ? {} : { rollbackWarning: 'migration breaks rollback to schema ' + against }),
      },
      restoreMs: 3,
      totalMs: 5,
      restoreFailures: b0.preflightRestoreFailures ?? [],
      tenants: [],
    }));
    process.exit(0);
  };
  if (typeof b0.preflightDelayMs === 'number' && b0.preflightDelayMs > 0) {
    setTimeout(runPf, b0.preflightDelayMs);
  } else {
    runPf();
  }
} else if (args[0] === 'serve') {
  let gen = Number(process.env.AIO_KEEPER_GEN || '1');
  const slot = process.env.AIO_SLOT || 'a';
  const prewarm = process.env.AIO_PREWARM === '1';
  let probeCount = 0;
  let helperChild = null;
  let adoptSock = null;
  let adoptServer = null;
  let adoptPath = null;
  let adoptTimer = null;
  let awaitingAdopt = false;
  let startedAt = Date.now();

  function sendFrame(msg, cb) {
    if (adoptSock && !adoptSock.destroyed && adoptSock.writable) {
      adoptSock.write(JSON.stringify(msg) + '\\n', 'utf8', cb);
      return;
    }
    if (cb) process.send?.(msg, undefined, undefined, cb);
    else process.send?.(msg);
  }

  function cleanupAdopt() {
    awaitingAdopt = false;
    if (adoptTimer) { clearTimeout(adoptTimer); adoptTimer = null; }
    if (adoptServer) { try { adoptServer.close(); } catch {} adoptServer = null; }
    if (adoptPath) { try { unlinkSync(adoptPath); } catch {} adoptPath = null; }
  }

  function log(event, extra = {}) {
    const cur = loadBehavior();
    if (!cur.eventLogFile) return;
    appendFileSync(cur.eventLogFile, JSON.stringify({
      event,
      slot,
      version: cur.version,
      pid: process.pid,
      gen,
      at: Date.now(),
      ...extra,
    }) + '\\n');
  }

  function startServing() {
    const cur = loadBehavior();
    if (cur.activateFatalFile && existsSync(cur.activateFatalFile)) {
      const msg = readFileSync(cur.activateFatalFile, 'utf8').trim() || 'fatal activate error';
      log('fatal', { message: msg });
      sendFrame({ t: 'fatal', gen, stage: 'activate', message: msg }, () => process.exit(1));
      setTimeout(() => process.exit(1), 50);
      return;
    }
    startedAt = Date.now();
    log('serving');
    const channels = cur.channels ?? [{ id: 'demo', account: 'default', state: 'running', connected: true }];
    sendFrame({
      t: 'serving',
      gen,
      pid: process.pid,
      startedAt,
      dbMinReaderVersion: cur.dbMinReaderVersion ?? minReaderVersion,
      channels,
      listeners: ['local'],
      handoverReadyMs: 5,
      ...(cur.adoptSupported ? { adoptSupported: true } : {}),
    });
    if (cur.hangDrain || cur.fastUncleanExitWithHelper) {
      helperChild = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], { stdio: 'ignore' });
      log('subchild_started', { helperPid: helperChild.pid });
    }
    if (typeof cur.crashAfterServingMs === 'number' && cur.crashAfterServingMs >= 0) {
      setTimeout(() => {
        log('crashing');
        process.exit(1);
      }, cur.crashAfterServingMs);
    }
  }

  function beginActivateOrBoot() {
    const cur = loadBehavior();
    if (cur.startupSilent && !cur.startupSequence?.length && !cur.startupFrozen) {
      return;
    }
    const seq = cur.startupSequence ?? [];
    let idx = 0;
    const runNext = () => {
      if (idx < seq.length) {
        const step = seq[idx++];
        setTimeout(() => {
          sendFrame({
            t: 'starting',
            gen,
            pid: process.pid,
            stage: step.stage,
            ...(step.bytesDone !== undefined ? { bytesDone: step.bytesDone } : {}),
            ...(step.bytesTotal !== undefined ? { bytesTotal: step.bytesTotal } : {}),
            ...(step.records !== undefined ? { records: step.records } : {}),
            ...(step.segmentsDone !== undefined ? { segmentsDone: step.segmentsDone } : {}),
            ...(step.segmentsTotal !== undefined ? { segmentsTotal: step.segmentsTotal } : {}),
            ...(step.message !== undefined ? { message: step.message } : {}),
          });
          runNext();
        }, step.delayMs);
        return;
      }
      if (cur.startupFrozen) {
        const f = cur.startupFrozen;
        setInterval(() => {
          sendFrame({
            t: 'starting',
            gen,
            pid: process.pid,
            stage: f.stage,
            bytesDone: f.bytesDone,
            records: f.records,
          });
        }, f.intervalMs);
        return;
      }
      if (cur.startupSilent) return;
      startServing();
    };
    if (seq.length > 0 || cur.startupFrozen || cur.startupSilent) {
      runNext();
    } else {
      startServing();
    }
  }

  function handleMsg(msg) {
    const cur = loadBehavior();
    if (!msg || typeof msg !== 'object') return;
    if (msg.t === 'activate') {
      log('activate_received');
      beginActivateOrBoot();
    } else if (msg.t === 'slots.sync') {
      log('slots_sync', { state: msg.status?.state });
    } else if (msg.t === 'backup') {
      log('backup', { destDir: msg.destDir });
      mkdirSync(msg.destDir, { recursive: true, mode: 0o700 });
      const file = join(msg.destDir, 'log.sqlite');
      writeFileSync(file, cur.backupContent ?? 'BACKUP_DATA', { mode: 0o600 });
      chmodSync(file, 0o600);
      sendFrame({ t: 'backup.done', id: msg.id, ok: true, files: [file] });
    } else if (msg.t === 'keeper.reloading' && cur.adoptSupported) {
      cleanupAdopt();
      try { unlinkSync(msg.socketPath); } catch {}
      const expected = msg.token;
      const srv = createServer((s) => {
        let buf = '';
        let authed = false;
        s.on('error', () => {});
        s.on('data', (chunk) => {
          buf += chunk.toString('utf8');
          let nl;
          while ((nl = buf.indexOf('\\n')) >= 0) {
            const line = buf.slice(0, nl).trim();
            buf = buf.slice(nl + 1);
            if (!line) continue;
            const parsed = JSON.parse(line);
            if (!authed) {
              if (parsed.t !== 'keeper.adopt' || parsed.token !== expected) {
                s.destroy();
                return;
              }
              authed = true;
              cleanupAdopt();
              gen = parsed.gen;
              adoptSock = s;
              log('adopted', { gen });
              s.once('close', () => {
                if (adoptSock === s && !awaitingAdopt) process.exit(0);
              });
              const chs = loadBehavior().channels ?? [{ id: 'demo', account: 'default', state: 'running', connected: true }];
              sendFrame({
                t: 'serving',
                gen,
                pid: process.pid,
                startedAt,
                dbMinReaderVersion: loadBehavior().dbMinReaderVersion ?? minReaderVersion,
                channels: chs,
                listeners: ['local'],
                handoverReadyMs: 0,
                adoptSupported: true,
              });
            } else {
              handleMsg(parsed);
            }
          }
        });
      });
      srv.listen(msg.socketPath, () => {
        adoptServer = srv;
        adoptPath = msg.socketPath;
        awaitingAdopt = true;
        adoptTimer = setTimeout(() => {
          if (!awaitingAdopt) return;
          cleanupAdopt();
          log('adopt_timeout_exit');
          process.exit(0);
        }, msg.graceMs);
        sendFrame({ t: 'keeper.reload_ready', id: msg.id, ok: true });
      });
    } else if (msg.t === 'health') {
      probeCount++;
      if (cur.timeoutHealthFromProbe && probeCount >= cur.timeoutHealthFromProbe) {
        return; // Drop reply to trigger timeout.
      }
      const h = cur.health ?? {};
      const ok = cur.failHealthFromProbe && probeCount >= cur.failHealthFromProbe ? false : (h.ok ?? true);
      const channelsFailed = cur.channelFailFromProbe && probeCount >= cur.channelFailFromProbe ? 1 : (h.channelsFailed ?? 0);
      const tenantsFailed = cur.tenantFailFromProbe && probeCount >= cur.tenantFailFromProbe ? 1 : (h.tenantsFailed ?? 0);
      const channelsDisconnected = cur.channelDisconnectFromProbe && probeCount >= cur.channelDisconnectFromProbe ? 1 : (h.channelsDisconnected ?? 0);
      const sendReply = () => {
        sendFrame({
          t: 'healthy',
          id: msg.id,
          ok,
          reason: ok ? undefined : 'injected unhealthy',
          eventLoopLagMs: h.eventLoopLagMs ?? 1,
          ...(h.maxEventLoopDelayMs !== undefined ? { maxEventLoopDelayMs: h.maxEventLoopDelayMs } : {}),
          ...(h.replay !== undefined ? { replay: h.replay } : {}),
          sqliteOk: h.sqliteOk ?? true,
          channelsFailed,
          channelsDisconnected,
          channelsTotal: h.channelsTotal ?? (cur.channels?.length ?? 1),
          tenantsFailed,
        });
      };
      const probeDelay =
        cur.delayFromProbe &&
        probeCount >= cur.delayFromProbe.from &&
        (cur.delayFromProbe.to === undefined || probeCount <= cur.delayFromProbe.to)
          ? cur.delayFromProbe.delayMs
          : (h.delayMs ?? 0);
      if (probeDelay > 0) setTimeout(sendReply, probeDelay);
      else sendReply();
    } else if (msg.t === 'drain') {
      cleanupAdopt();
      log('drain_received', { reason: msg.reason });
      if (cur.hangDrain) {
        return; // Intentionally wedged until SIGKILL.
      }
      if (cur.fastUncleanExitWithHelper) {
        sendFrame({ t: 'released', gen, clean: false, timedOut: ['channel:demo'], drainedMs: 5 }, () => {
          process.exit(0);
        });
        return;
      }
      if (cur.uncleanDrain) {
        sendFrame({ t: 'released', gen, clean: false, timedOut: ['channel:demo'], drainedMs: 5 });
        return; // Intentionally stay alive so keeper escalates -pid SIGKILL.
      }
      const closedAt = Date.now();
      log('released');
      sendFrame({ t: 'released', gen, clean: true, drainedMs: 5, channelsClosedAt: closedAt }, () => {
        log('exiting');
        process.exit(0);
      });
    }
  }

  process.on('message', handleMsg);

  if (prewarm) {
    log('prewarmed');
    process.send?.({
      t: 'prewarmed',
      gen,
      version: b0.version,
      protocol: 1,
      schemaVersion,
      minReaderVersion,
      dataDir: b0.dataDir ?? rootDir,
      logPath: join(b0.dataDir ?? rootDir, 'log.sqlite'),
      tenants: [],
    });
  } else {
    beginActivateOrBoot();
  }

  setInterval(() => {}, 10_000);
}
`;

  writeFileSync(join(cliDir, 'cli.js'), cliCode, { mode: 0o755 });
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'fake-daemon', version: behavior.version, type: 'module' }));
  return dir;
}

function readEventLog(file: string): Array<Record<string, unknown>> {
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

async function waitFor(predicate: () => boolean, timeoutMs = 8_000, pollMs = 20): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((r) => setTimeout(r, pollMs));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

function fastTimings(overrides: Record<string, unknown> = {}) {
  return {
    prewarmTimeoutMs: 5_000,
    readyTimeoutMs: 5_000,
    drainTimeoutMs: 400,
    rollbackDrainTimeoutMs: 400,
    postReleasedExitMs: 150,
    outboxDrainMs: 100,
    backupTimeoutMs: 5_000,
    probationMs: 250,
    healthIntervalMs: 30,
    healthTimeoutMs: 120,
    healthMisses: 3,
    channelGraceMs: 90,
    steadyHealthIntervalMs: 40,
    rescueQuickCrashCount: 5,
    rescueQuickCrashWindowMs: 5_000,
    rescueTimeoutMs: 200,
    stepBackBackoffMs: [20, 20, 20],
    steadyRestartDelayMs: 20,
    orphanSelfDrainWaitMs: 60,
    orphanSigtermWaitMs: 100,
    orphanSigkillWaitMs: 500,
    installSignalHandlers: false,
    childStdio: ['ignore', 'ignore', 'ignore', 'ipc'] as ['ignore', 'ignore', 'ignore', 'ipc'],
    ...overrides,
  };
}

afterEach(async () => {
  for (const k of activeKeepers.splice(0)) {
    await k.stop();
  }
  for (const dir of temps.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('KeeperSupervisor state machine and control socket', () => {
  it('executes steady -> prewarming -> handing_over -> probation -> steady with zero PID overlap and single-keeper socket lock #TS-6 #TS-8', async () => {
    const base = makeShortTempDir();
    const slotsDir = join(base, 's');
    const dataDir = join(base, 'd');
    const eventLogFile = join(base, 'events.jsonl');

    const srcA = makeFakeDaemonRelease(join(base, 'src-a'), { version: '0.1.0', dataDir, eventLogFile });
    const srcB = makeFakeDaemonRelease(join(base, 'src-b'), { version: '0.2.0', dataDir, eventLogFile });

    const statesSeen: string[] = [];
    const keeper = new KeeperSupervisor({
      slotsDir,
      dataDir,
      seedDir: srcA,
      keeperVersion: '0.1.0',
      onStatusChange: (s: HostSlotsStatus) => statesSeen.push(s.state),
      ...fastTimings({ probationMs: 220 }),
    });
    activeKeepers.push(keeper);
    await keeper.start();

    expect(keeper.getStatus().state).toBe('steady');
    expect(errors(HostSlotsStatusSchema, keeper.getStatus())).toEqual([]);
    expect(keeper.getStatus().activeSlot).toBe('a');
    expect(readCurrentSlot(slotsDir)).toBe('a');
    expect(statSync(keeper.socketPath).mode & 0o777).toBe(0o600);

    // Second keeper on same slotsDir fails fast with exit 75 (`keeper_already_running`).
    const duplicate = new KeeperSupervisor({ slotsDir, ...fastTimings() });
    await expect(duplicate.start()).rejects.toMatchObject({ code: 'keeper_already_running', exitCode: 75 });

    // Oversized sun_path (>103 bytes on macOS) fails with clear actionable error.
    expect(() => assertSocketPathFits('/' + 'a'.repeat(120) + '/keeper.sock')).toThrow(KeeperControlError);

    // Run update via KeeperControlClient and collect streaming progress events.
    const client = new KeeperControlClient(keeper.socketPath);
    const progressEvents: string[] = [];
    const resp = await client.update(
      { source: srcB, wait: true },
      { onProgress: (e) => progressEvents.push(e.event) },
    );
    expect(resp.ok).toBe(true);
    expect(resp.exitCode).toBe(0);
    expect(resp.status?.state).toBe('probation');
    expect(errors(HostSlotsStatusSchema, resp.status)).toEqual([]);
    expect(resp.status?.activeSlot).toBe('b');
    // Reversible update must NOT flip slots/current during probation!
    expect(readCurrentSlot(slotsDir)).toBe('a');
    expect(progressEvents).toEqual(expect.arrayContaining(['staging', 'checking', 'prewarming', 'handing_over', 'probation']));

    // Wait for probation to confirm.
    const outcome = await keeper.waitForProbation();
    expect(outcome).toBe('confirmed');
    expect(keeper.getStatus().state).toBe('steady');
    expect(readCurrentSlot(slotsDir)).toBe('b');
    expect(keeper.getStatus().keeperRestartNeeded).toBe(true);
    expect(statesSeen).toEqual(expect.arrayContaining(['steady', 'prewarming', 'handing_over', 'probation']));

    // Verify strict zero PID overlap: old slot A logged `exiting` BEFORE slot B received `activate`.
    const events = readEventLog(eventLogFile);
    const oldExitIdx = events.findIndex((e) => e.slot === 'a' && e.event === 'exiting');
    const newActivateIdx = events.findIndex((e) => e.slot === 'b' && e.event === 'activate_received');
    expect(oldExitIdx).toBeGreaterThanOrEqual(0);
    expect(newActivateIdx).toBeGreaterThan(oldExitIdx);
    // Verify `slots.sync` was delivered to daemon.
    expect(events.some((e) => e.event === 'slots_sync')).toBe(true);
  });

  it('enforces -pid SIGKILL fence on hung drain and unclean release before activating spare #TS-6 #TS-8', async () => {
    const base = makeShortTempDir();
    const slotsDir = join(base, 's');
    const dataDir = join(base, 'd');
    const eventLogFile = join(base, 'events.jsonl');

    // Slot A ignores drain and keeps a non-detached helper child alive.
    const srcA = makeFakeDaemonRelease(join(base, 'src-a'), {
      version: '0.1.0',
      dataDir,
      eventLogFile,
      hangDrain: true,
    });
    const srcB = makeFakeDaemonRelease(join(base, 'src-b'), {
      version: '0.2.0',
      dataDir,
      eventLogFile,
      uncleanDrain: true,
    });
    const srcC = makeFakeDaemonRelease(join(base, 'src-c'), {
      version: '0.3.0',
      dataDir,
      eventLogFile,
    });

    const keeper = new KeeperSupervisor({
      slotsDir,
      dataDir,
      seedDir: srcA,
      ...fastTimings({ drainTimeoutMs: 180, probationMs: 120 }),
    });
    activeKeepers.push(keeper);
    await keeper.start();

    const oldPid = keeper.getStatus().slots.a?.pid!;
    expect(oldPid).toBeGreaterThan(0);

    await waitFor(() => readEventLog(eventLogFile).some((e) => e.event === 'subchild_started'));
    const helperPid = Number(readEventLog(eventLogFile).find((e) => e.event === 'subchild_started')?.helperPid);
    expect(isPidAlive(helperPid)).toBe(true);

    const client = new KeeperControlClient(keeper.socketPath);
    const res1 = await client.update({ source: srcB, waitProbation: true });
    expect(res1.ok).toBe(true);
    expect(isPidAlive(oldPid)).toBe(false);
    // Non-detached helper child in old process group must also be dead!
    expect(isPidAlive(helperPid)).toBe(false);

    // Now test `released(clean: false)` immediate -pid SIGKILL escalation on handover to 0.3.0.
    const slotBPid = keeper.getStatus().slots.b?.pid!;
    const res2 = await client.update({ source: srcC, waitProbation: true });
    expect(res2.ok).toBe(true);
    expect(isPidAlive(slotBPid)).toBe(false);
    expect(readCurrentSlot(slotsDir)).toBe('a');
    expect(keeper.getStatus().slots.a?.version).toBe('0.3.0');
  });

  it('steps back and quarantines on probation crash, 3x missed health, channel disconnect > grace, and refuses re-update without --retry #TS-6', async () => {
    const base = makeShortTempDir();
    const slotsDir = join(base, 's');
    const dataDir = join(base, 'd');

    const srcGood = makeFakeDaemonRelease(join(base, 'src-a'), {
      version: '0.1.0',
      dataDir,
      channels: [{ id: 'demo', account: 'main', state: 'running', connected: true }],
    });
    const srcCrash = makeFakeDaemonRelease(join(base, 'src-crash'), {
      version: '0.2.0',
      dataDir,
      crashAfterServingMs: 70,
    });
    const srcMissedHealth = makeFakeDaemonRelease(join(base, 'src-miss'), {
      version: '0.2.1',
      dataDir,
      failHealthFromProbe: 2,
    });
    const srcDisconnected = makeFakeDaemonRelease(join(base, 'src-disc'), {
      version: '0.2.2',
      dataDir,
      channels: [{ id: 'demo', account: 'main', state: 'running', connected: false }],
      channelDisconnectFromProbe: 1,
    });
    const srcChanFail = makeFakeDaemonRelease(join(base, 'src-chanfail'), {
      version: '0.2.3',
      dataDir,
      channelFailFromProbe: 2,
    });

    const keeper = new KeeperSupervisor({
      slotsDir,
      dataDir,
      seedDir: srcGood,
      ...fastTimings({ probationMs: 400, healthIntervalMs: 25, healthMisses: 3, channelGraceMs: 80 }),
    });
    activeKeepers.push(keeper);
    await keeper.start();
    const client = new KeeperControlClient(keeper.socketPath);

    // 1. Crash during probation -> automatic step-back + quarantine.
    const rCrash = await client.update({ source: srcCrash, waitProbation: true });
    expect(rCrash.ok).toBe(false);
    expect(keeper.getStatus().state).toBe('steady');
    expect(errors(HostSlotsStatusSchema, keeper.getStatus())).toEqual([]);
    expect(keeper.getStatus().activeSlot).toBe('a');
    expect(readCurrentSlot(slotsDir)).toBe('a');
    expect(keeper.getStatus().failed.some((f) => f.version === '0.2.0')).toBe(true);

    // Re-updating to quarantined 0.2.0 without `--retry` exits 65 (`version_failed`).
    const rBlocked = await client.update({ source: srcCrash });
    expect(rBlocked.ok).toBe(false);
    expect(rBlocked.exitCode).toBe(65);
    expect(rBlocked.code).toBe('version_failed');

    // Fix srcCrash and re-update with `retry: true` -> succeeds!
    writeFileSync(
      join(srcCrash, 'behavior.json'),
      JSON.stringify({ version: '0.2.0', dataDir, channels: [{ id: 'demo', account: 'main', state: 'running', connected: true }] }),
    );
    const rRetry = await client.update({ source: srcCrash, retry: true, waitProbation: true, probationMs: 120 });
    expect(rRetry.ok).toBe(true);
    expect(readCurrentSlot(slotsDir)).toBe('b');
    expect(keeper.getStatus().failed.some((f) => f.version === '0.2.0')).toBe(false);

    // 2. 3x missed/failed health probes -> automatic step-back + quarantine.
    const rMiss = await client.update({ source: srcMissedHealth, waitProbation: true });
    expect(rMiss.ok).toBe(false);
    expect(keeper.getStatus().state).toBe('steady');
    expect(keeper.getStatus().activeSlot).toBe('b');
    expect(keeper.getStatus().failed.some((f) => f.version === '0.2.1')).toBe(true);

    // 3. Channel disconnect regression > channelGraceMs -> automatic step-back + quarantine.
    const rDisc = await client.update({ source: srcDisconnected, waitProbation: true });
    expect(rDisc.ok).toBe(false);
    expect(keeper.getStatus().state).toBe('steady');
    expect(keeper.getStatus().activeSlot).toBe('b');
    const discFail = keeper.getStatus().failed.find((f) => f.version === '0.2.2');
    expect(discFail?.reason).toContain('channel disconnected');

    // 4. Immediate failure on channelsFailed > 0 -> automatic step-back.
    const rChan = await client.update({ source: srcChanFail, waitProbation: true });
    expect(rChan.ok).toBe(false);
    expect(keeper.getStatus().state).toBe('steady');
    expect(keeper.getStatus().failed.some((f) => f.version === '0.2.3')).toBe(true);

    // 5. Immediate failure on tenantsFailed > 0 -> automatic step-back.
    const srcTenantFail = makeFakeDaemonRelease(join(base, 'src-tenfail'), {
      version: '0.2.4',
      dataDir,
      tenantFailFromProbe: 2,
    });
    const rTenant = await client.update({ source: srcTenantFail, waitProbation: true });
    expect(rTenant.ok).toBe(false);
    expect(keeper.getStatus().state).toBe('steady');
    expect(keeper.getStatus().failed.some((f) => f.version === '0.2.4')).toBe(true);

    // 6. Operator rollback during probation steps back immediately and quarantines candidate.
    const srcSlowProb = makeFakeDaemonRelease(join(base, 'src-slow'), { version: '0.2.5', dataDir });
    const rSlow = await client.update({ source: srcSlowProb, wait: true, probationMs: 5_000 });
    expect(rSlow.ok).toBe(true);
    expect(keeper.getStatus().state).toBe('probation');
    const rRollback = await client.rollback();
    expect(rRollback.ok).toBe(true);
    expect(keeper.getStatus().state).toBe('steady');
    expect(keeper.getStatus().activeSlot).toBe('b');
    expect(keeper.getStatus().failed.some((f) => f.version === '0.2.5')).toBe(true);
  });

  it('handles irreversible migration backup, flip-at-cutover, degraded fallback, and restore-backup #TS-6 #TS-8', async () => {
    const base = makeShortTempDir();
    const slotsDir = join(base, 's');
    const dataDir = join(base, 'd');
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(dataDir, 'log.sqlite'), 'LIVE_V1');
    writeFileSync(join(dataDir, 'log.sqlite-wal'), 'STALE_WAL');

    const srcA = makeFakeDaemonRelease(join(base, 'src-a'), {
      version: '0.1.0',
      schemaVersion: 1,
      minReaderVersion: 1,
      dataDir,
      backupContent: 'CLEAN_BACKUP_V1',
    });
    const srcIrrevBad = makeFakeDaemonRelease(join(base, 'src-b'), {
      version: '0.2.0',
      schemaVersion: 2,
      minReaderVersion: 2,
      dbMinReaderVersion: 2,
      dataDir,
      crashAfterServingMs: 80,
    });

    const keeper = new KeeperSupervisor({
      slotsDir,
      dataDir,
      seedDir: srcA,
      ...fastTimings({ probationMs: 400 }),
    });
    activeKeepers.push(keeper);
    await keeper.start();
    const client = new KeeperControlClient(keeper.socketPath);

    // Without `--allow-irreversible-migration`: refused with exit 65.
    const refused = await client.update({ source: srcIrrevBad });
    expect(refused.ok).toBe(false);
    expect(refused.exitCode).toBe(65);
    expect(refused.code).toBe('incompatible_rollback_schema');
    expect(readCurrentSlot(slotsDir)).toBe('a');

    // With `--allow-irreversible-migration`: runs backup, flips slots/current at cutover,
    // and on probation crash enters `degraded` (keeping keeper.sock alive!) instead of boot-looping slot A.
    const irrevRes = await client.update({
      source: srcIrrevBad,
      allowIrreversibleMigration: true,
      wait: true,
    });
    expect(irrevRes.ok).toBe(true);
    expect(readCurrentSlot(slotsDir)).toBe('b');

    const probOutcome = await keeper.waitForProbation();
    expect(probOutcome).toBe('degraded');
    const degStatus = (await client.status()).status!;
    expect(degStatus.state).toBe('degraded');
    expect(errors(HostSlotsStatusSchema, degStatus)).toEqual([]);
    expect(degStatus.activeSlot).toBeNull();
    expect(degStatus.backupPath).toBeTruthy();
    expect(existsSync(join(degStatus.backupPath!, 'log.sqlite'))).toBe(true);

    // Restore backup back to slot A -> restores DB (0600), removes stale -wal, boots slot A to steady.
    const restored = await client.restoreBackup({ backupDir: degStatus.backupPath!, toSlot: 'a' });
    expect(restored.ok).toBe(true);
    expect(restored.status?.state).toBe('steady');
    expect(restored.status?.activeSlot).toBe('a');
    expect(readCurrentSlot(slotsDir)).toBe('a');
    expect(readFileSync(join(dataDir, 'log.sqlite'), 'utf8')).toBe('CLEAN_BACKUP_V1');
    expect(statSync(join(dataDir, 'log.sqlite')).mode & 0o777).toBe(0o600);
    expect(existsSync(join(dataDir, 'log.sqlite-wal'))).toBe(false);
  });

  it('triggers TS-9 post-probation crash-loop rescue once and prevents oscillation via anti-ping-pong #TS-9', async () => {
    const base = makeShortTempDir();
    const slotsDir = join(base, 's');
    const dataDir = join(base, 'd');

    const srcA = makeFakeDaemonRelease(join(base, 'src-a'), { version: '0.1.0', dataDir });
    const srcB = makeFakeDaemonRelease(join(base, 'src-b'), { version: '0.2.0', dataDir });

    const keeper = new KeeperSupervisor({
      slotsDir,
      dataDir,
      seedDir: srcA,
      ...fastTimings({
        probationMs: 120,
        rescueQuickCrashCount: 5,
        rescueQuickCrashWindowMs: 5_000,
        steadyRestartDelayMs: 15,
      }),
    });
    activeKeepers.push(keeper);
    await keeper.start();
    const client = new KeeperControlClient(keeper.socketPath);

    // Confirm upgrade to 0.2.0 (slot b).
    const up = await client.update({ source: srcB, waitProbation: true });
    expect(up.ok).toBe(true);
    expect(keeper.getStatus().state).toBe('steady');
    expect(keeper.getStatus().activeSlot).toBe('b');

    // Now inject a post-probation crash loop into staged slot b!
    const slotBBehaviorPath = join(slotDir(slotsDir, 'b'), 'behavior.json');
    writeFileSync(
      slotBBehaviorPath,
      JSON.stringify({ version: '0.2.0', dataDir, crashAfterServingMs: 15 }),
    );
    // Kill current slot B process to trigger the 5-crash loop.
    const currentBPid = keeper.getStatus().slots.b?.pid!;
    process.kill(currentBPid, 'SIGKILL');

    // Keeper should automatically rescue back to proven slot A (`0.1.0`) and confirm steady!
    await waitFor(
      () => keeper.getStatus().state === 'steady' && keeper.getStatus().activeSlot === 'a',
      8_000,
    );
    expect(readCurrentSlot(slotsDir)).toBe('a');
    expect(keeper.getStatus().lastHandover?.outcome).toBe('rescued');
    expect(keeper.getStatus().failed.some((f) => f.version === '0.2.0')).toBe(true);

    // Anti-ping-pong: if slot A now also crash-loops, slot B is quarantined (and edge spent),
    // so keeper MUST NOT oscillate back to slot B — it transitions to `degraded`.
    writeFileSync(
      join(slotDir(slotsDir, 'a'), 'behavior.json'),
      JSON.stringify({ version: '0.1.0', dataDir, crashAfterServingMs: 15 }),
    );
    const currentAPid = keeper.getStatus().slots.a?.pid!;
    process.kill(currentAPid, 'SIGKILL');

    await waitFor(() => keeper.getStatus().state === 'degraded', 8_000);
    expect(keeper.getStatus().activeSlot).toBeNull();
  });

  it('triggers TS-9 rescue on sustained unhealthiness and honors AIO_KEEPER_* env knobs #TS-9', async () => {
    const prevEnv = process.env.AIO_KEEPER_PROBATION_MS;
    process.env.AIO_KEEPER_PROBATION_MS = '1234';
    try {
      expect(resolveKeeperTimingConfig().probationMs).toBe(1234);
      expect(resolveKeeperTimingConfig({ probationMs: 555 }).probationMs).toBe(555);
    } finally {
      if (prevEnv === undefined) delete process.env.AIO_KEEPER_PROBATION_MS;
      else process.env.AIO_KEEPER_PROBATION_MS = prevEnv;
    }

    const base = makeShortTempDir();
    const slotsDir = join(base, 's');
    const dataDir = join(base, 'd');
    const srcA = makeFakeDaemonRelease(join(base, 'src-a'), { version: '0.1.0', dataDir });
    const srcB = makeFakeDaemonRelease(join(base, 'src-b'), { version: '0.2.0', dataDir });

    const keeper = new KeeperSupervisor({
      slotsDir,
      dataDir,
      seedDir: srcA,
      ...fastTimings({
        probationMs: 100,
        steadyHealthIntervalMs: 25,
        rescueTimeoutMs: 90,
      }),
    });
    activeKeepers.push(keeper);
    await keeper.start();
    const client = new KeeperControlClient(keeper.socketPath);

    const up = await client.update({ source: srcB, waitProbation: true });
    expect(up.ok).toBe(true);
    expect(keeper.getStatus().activeSlot).toBe('b');

    // Make confirmed slot B fail health probes continuously -> triggers sustained-unhealthy rescue.
    writeFileSync(
      join(slotDir(slotsDir, 'b'), 'behavior.json'),
      JSON.stringify({ version: '0.2.0', dataDir, failHealthFromProbe: 1 }),
    );

    await waitFor(
      () => keeper.getStatus().state === 'steady' && keeper.getStatus().activeSlot === 'a',
      8_000,
    );
    expect(keeper.getStatus().lastHandover?.outcome).toBe('rescued');
    expect(keeper.getStatus().failed.some((f) => f.version === '0.2.0')).toBe(true);
  });

  it('flushes keeper-reload ack, closes and unlinks keeper.sock before execve, and propagates stop() drain #TS-8', async () => {
    const base = makeShortTempDir();
    const slotsDir = join(base, 's');
    const dataDir = join(base, 'd');
    const eventLogFile = join(base, 'events.jsonl');

    const srcA = makeFakeDaemonRelease(join(base, 'src-a'), { version: '0.1.0', dataDir, eventLogFile });
    await seedSlot(slotsDir, srcA);

    let socketExistsAtExecve = true;
    const execveSpy = vi.fn((_file: string, _args?: readonly string[]) => {
      socketExistsAtExecve = existsSync(keeper.socketPath);
    });

    const keeper = new KeeperSupervisor({
      slotsDir,
      dataDir,
      keeperVersion: '0.0.9',
      originalKeepArgs: ['--slots-dir', slotsDir],
      execve: execveSpy,
      ...fastTimings(),
    });
    activeKeepers.push(keeper);
    await keeper.start();

    expect(keeper.getStatus().keeperRestartNeeded).toBe(true);
    const client = new KeeperControlClient(keeper.socketPath);
    const reloadResp = await client.keeperReload();
    expect(reloadResp.ok).toBe(true);
    expect(reloadResp.reloading).toBe(true);
    expect(reloadResp.nextSlot).toBe('a');
    expect(execveSpy).toHaveBeenCalledTimes(1);
    const [execFile, execArgs] = execveSpy.mock.calls[0]!;
    expect(execFile).toBe(process.execPath);
    // POSIX argv[0] MUST be the executable path (Node 24 process.execve maps args directly to argv[]).
    expect(execArgs?.[0]).toBe(process.execPath);
    expect(execArgs?.[1]).toBe(join(slotDir(slotsDir, 'a'), 'packages/daemon/dist/cli.js'));
    expect(execArgs?.slice(2, 4)).toEqual(['host', 'keep']);
    expect(socketExistsAtExecve).toBe(false);
    expect(readEventLog(eventLogFile).some((e) => e.event === 'drain_received' && e.reason === 'shutdown')).toBe(true);
    expect(readKeeperState(slotsDir).activePid).toBeUndefined();

    // Verify real Node 24 process.execve with `[process.execPath, script, 'host', 'keep']` executes cleanly.
    if (typeof (process as unknown as { execve?: unknown }).execve === 'function') {
      const targetScript = join(base, 'execve-target.mjs');
      writeFileSync(targetScript, `console.log(JSON.stringify(process.argv.slice(1)));\n`);
      const launcherScript = join(base, 'execve-launcher.mjs');
      writeFileSync(
        launcherScript,
        `process.execve(process.execPath, [process.execPath, ${JSON.stringify(targetScript)}, 'host', 'keep', '--slots-dir', '/tmp/x'], process.env);\n`,
      );
      const res = spawnSync(process.execPath, [launcherScript], { encoding: 'utf8', timeout: 5_000 });
      expect(res.status).toBe(0);
      expect(JSON.parse(res.stdout.trim())).toEqual([targetScript, 'host', 'keep', '--slots-dir', '/tmp/x']);
    }
  });

  it('reaps hung helper children on fast exit after released(clean=false) and protects live keeper from duplicate --seed #TS-6 #TS-8', async () => {
    const base = makeShortTempDir();
    const slotsDir = join(base, 's');
    const dataDir = join(base, 'd');
    const eventLogFile = join(base, 'events.jsonl');

    const srcA = makeFakeDaemonRelease(join(base, 'src-a'), {
      version: '0.1.0',
      dataDir,
      eventLogFile,
      fastUncleanExitWithHelper: true,
    });
    const srcB = makeFakeDaemonRelease(join(base, 'src-b'), { version: '0.2.0', dataDir, eventLogFile });
    const srcNewerSeed = makeFakeDaemonRelease(join(base, 'src-seed-9'), { version: '9.0.0', dataDir, eventLogFile });

    const keeper = new KeeperSupervisor({
      slotsDir,
      dataDir,
      seedDir: srcA,
      ...fastTimings({ probationMs: 120 }),
    });
    activeKeepers.push(keeper);
    await keeper.start();

    // P1-2: Duplicate keeper with `--seed <newer>` fails with exit 75 WITHOUT overwriting slot A or keeper.json!
    const dupWithSeed = new KeeperSupervisor({
      slotsDir,
      dataDir,
      seedDir: srcNewerSeed,
      ...fastTimings(),
    });
    await expect(dupWithSeed.start()).rejects.toMatchObject({ code: 'keeper_already_running', exitCode: 75 });
    expect(readSlotMeta(slotsDir, 'a')?.version).toBe('0.1.0');
    expect(readCurrentSlot(slotsDir)).toBe('a');

    // P1-1: Fast-exiting daemon after `released(clean: false)` still has its process group (-pid) SIGKILLed!
    await waitFor(() => readEventLog(eventLogFile).some((e) => e.event === 'subchild_started'));
    const helperPid = Number(readEventLog(eventLogFile).find((e) => e.event === 'subchild_started')?.helperPid);
    expect(isPidAlive(helperPid)).toBe(true);

    const client = new KeeperControlClient(keeper.socketPath);
    const up = await client.update({ source: srcB, waitProbation: true });
    expect(up.ok).toBe(true);
    await new Promise((r) => setTimeout(r, 50));
    expect(isPidAlive(helperPid)).toBe(false);
  });

  it('serializes concurrent mutating commands, maps SlotsLockError to exit 75, catches post-serving channel disconnects, and blocks broken configs under --allow-irreversible-migration #TS-5 #TS-6', async () => {
    const base = makeShortTempDir();
    const slotsDir = join(base, 's');
    const dataDir = join(base, 'd');

    // Slot A starts with channel disconnected at `serving`, then reports 1 of 2 channels connected on `health` (P1-4).
    const srcA = makeFakeDaemonRelease(join(base, 'src-a'), {
      version: '0.1.0',
      schemaVersion: 1,
      minReaderVersion: 1,
      dataDir,
      channels: [
        { id: 'demo', account: 'a1', state: 'starting', connected: false },
        { id: 'demo', account: 'a2', state: 'starting', connected: false },
      ],
      health: { channelsTotal: 2, channelsDisconnected: 1 },
    });
    // Slot B takes 150ms in check so we can fire concurrent rollback & update while it is in progress (P0-1).
    const srcSlowCheck = makeFakeDaemonRelease(join(base, 'src-b'), {
      version: '0.2.0',
      dataDir,
      checkDelayMs: 150,
      // On Slot B, ALL channels remain disconnected past channelGraceMs even though probationMs < channelGraceMs (P1-4 + P2-5).
      channels: [
        { id: 'demo', account: 'a1', state: 'running', connected: false },
        { id: 'demo', account: 'a2', state: 'running', connected: false },
      ],
      health: { channelsTotal: 2, channelsDisconnected: 2 },
    });
    // Broken config with higher minReaderVersion: MUST still fail at `check` even with `--allow-irreversible-migration` (P2-1).
    const srcBrokenIrrev = makeFakeDaemonRelease(join(base, 'src-broken-irrev'), {
      version: '0.3.0',
      schemaVersion: 2,
      minReaderVersion: 2,
      dataDir,
      checkOk: false,
      checkReason: 'syntax error in config',
    });

    const keeper = new KeeperSupervisor({
      slotsDir,
      dataDir,
      seedDir: srcA,
      ...fastTimings({
        probationMs: 60, // shorter than channelGraceMs=110 to verify P2-5 holds confirmation!
        channelGraceMs: 110,
        healthIntervalMs: 25,
        steadyHealthIntervalMs: 30_000, // never fires before update (verifies P1-4 pre-cutover/initial probe!)
      }),
    });
    activeKeepers.push(keeper);
    await keeper.start();
    const client = new KeeperControlClient(keeper.socketPath);

    // P2-1: Broken config under --allow-irreversible-migration fails at check (NOT bypassed to prewarm!).
    const brokenRes = await client.update({
      source: srcBrokenIrrev,
      allowIrreversibleMigration: true,
    });
    expect(brokenRes.ok).toBe(false);
    expect(brokenRes.code).toBe('check_failed');
    expect(brokenRes.exitCode).toBe(1);

    // P0-1: External `.lock` held -> update returns exit 75 (`handover_in_progress`), not exit 1 `internal_error`.
    const heldLock = await acquireSlotsLock(slotsDir, { waitTimeoutMs: 50 });
    try {
      const lockBusy = await client.update({ source: srcSlowCheck });
      expect(lockBusy.ok).toBe(false);
      expect(lockBusy.exitCode).toBe(75);
      expect(lockBusy.code).toBe('handover_in_progress');
    } finally {
      heldLock.release();
    }

    // P0-1: Concurrent rollback during in-flight update is rejected immediately with exit 75!
    const updatePromise = client.update({ source: srcSlowCheck, waitProbation: true });
    await new Promise((r) => setTimeout(r, 40));
    const concurrentRollback = await client.rollback();
    expect(concurrentRollback.ok).toBe(false);
    expect(concurrentRollback.exitCode).toBe(75);

    // P1-4 + P2-5: Because Slot A had 1 connected channel on health (total 2, disconnected 1) and
    // Slot B kept channels disconnected past channelGraceMs (110ms > probationMs 60ms),
    // probation MUST NOT falsely confirm at 60ms and MUST step back once 110ms expires!
    const updateRes = await updatePromise;
    expect(updateRes.ok).toBe(false);
    expect(keeper.getStatus().state).toBe('steady');
    expect(keeper.getStatus().activeSlot).toBe('a');
    expect(keeper.getStatus().failed.find((f) => f.version === '0.2.0')?.reason).toContain('channel disconnected');
  });

  it('adopts an already-serving child across keeper-reload without draining, rejects invalid adopt tokens by reaping first, and cleans up on adopt timeout #TS-8 #TS-10', async () => {
    const base = makeShortTempDir();
    const slotsDir = join(base, 's');
    const dataDir = join(base, 'd');
    const eventLogFile = join(base, 'events.jsonl');
    const fp1 = `sha256:${'1'.repeat(64)}`;
    const fp2 = `sha256:${'2'.repeat(64)}`;

    const srcA = makeFakeDaemonRelease(join(base, 'src-a'), {
      version: '0.2.0',
      dataDir,
      eventLogFile,
      adoptSupported: true,
      keeperFingerprint: fp2,
    });
    await seedSlot(slotsDir, srcA);

    // 1. keeper1 runs older keeperFingerprint fp1 -> keeperRestartNeeded === true.
    const execveSpy = vi.fn();
    const keeper1 = new KeeperSupervisor({
      slotsDir,
      dataDir,
      keeperVersion: '0.1.0',
      keeperFingerprint: fp1,
      originalKeepArgs: ['--slots-dir', slotsDir],
      execve: execveSpy,
      ...fastTimings({ adoptGraceMs: 4_000 }),
    });
    activeKeepers.push(keeper1);
    await keeper1.start();

    const st1 = keeper1.getStatus();
    expect(st1.keeperRestartNeeded).toBe(true);
    expect(st1.keeperRestartReason).toContain('keeper code differs from slot a');
    const childPid = st1.slots.a?.pid!;
    expect(childPid).toBeGreaterThan(0);

    const client = new KeeperControlClient(keeper1.socketPath);
    const reloadResp = await client.keeperReload();
    expect(reloadResp.ok).toBe(true);
    expect(reloadResp.reloading).toBe(true);
    expect(execveSpy).toHaveBeenCalledTimes(1);

    // Child was NOT drained and adopt record + activePid are persisted in keeper.json!
    expect(readEventLog(eventLogFile).some((e) => e.event === 'drain_received')).toBe(false);
    const savedState = readKeeperState(slotsDir);
    expect(savedState.activePid).toBe(childPid);
    expect(savedState.adopt?.pid).toBe(childPid);
    expect(existsSync(savedState.adopt!.socketPath)).toBe(true);

    // 2. keeper2 starts with matching keeperFingerprint fp2 and adopts childPid directly!
    const keeper2 = new KeeperSupervisor({
      slotsDir,
      dataDir,
      keeperVersion: '0.2.0',
      keeperFingerprint: fp2,
      originalKeepArgs: ['--slots-dir', slotsDir],
      ...fastTimings({ adoptGraceMs: 4_000 }),
    });
    activeKeepers.push(keeper2);
    await keeper2.start();

    const st2 = keeper2.getStatus();
    expect(st2.state).toBe('steady');
    expect(st2.activeSlot).toBe('a');
    expect(st2.slots.a?.pid).toBe(childPid);
    expect(st2.keeperRestartNeeded).toBe(false);
    expect(st2.keeperRestartReason).toContain('matches current slot');
    expect(readKeeperState(slotsDir).adopt).toBeUndefined();
    expect(readEventLog(eventLogFile).some((e) => e.event === 'adopted')).toBe(true);
    await keeper2.stop();
    await waitFor(() => !isPidAlive(childPid), 2_000);
    expect(isPidAlive(childPid)).toBe(false);

    // 3. Corrupted adopt token -> keeper3 refuses adoption, reaps livePid2 first, and boots fresh child!
    const keeper2b = new KeeperSupervisor({
      slotsDir,
      dataDir,
      keeperVersion: '0.2.0',
      keeperFingerprint: fp2,
      execve: vi.fn(),
      ...fastTimings({ adoptGraceMs: 4_000 }),
    });
    activeKeepers.push(keeper2b);
    await keeper2b.start();
    const livePid2 = keeper2b.getStatus().slots.a?.pid!;
    const client2b = new KeeperControlClient(keeper2b.socketPath);
    const r2 = await client2b.keeperReload();
    expect(r2.ok).toBe(true);
    const badAdoptState = readKeeperState(slotsDir);
    expect(badAdoptState.adopt?.pid).toBe(livePid2);
    badAdoptState.adopt!.token = 'wrong-token';
    writeKeeperState(slotsDir, badAdoptState);

    const keeper3 = new KeeperSupervisor({
      slotsDir,
      dataDir,
      keeperVersion: '0.2.0',
      keeperFingerprint: fp2,
      ...fastTimings({ orphanSelfDrainWaitMs: 300, orphanSigtermWaitMs: 300, orphanSigkillWaitMs: 300 }),
    });
    activeKeepers.push(keeper3);
    await keeper3.start();
    expect(keeper3.getStatus().state).toBe('steady');
    expect(keeper3.getStatus().slots.a?.pid).not.toBe(livePid2);
    await waitFor(() => !isPidAlive(livePid2), 2_000);
    expect(isPidAlive(livePid2)).toBe(false);
    expect(readKeeperState(slotsDir).adopt).toBeUndefined();
    await keeper3.stop();

    // 4. Mid-reload keeper death (no new keeper starts): child self-drains once adoptGraceMs expires!
    const keeper4 = new KeeperSupervisor({
      slotsDir,
      dataDir,
      keeperVersion: '0.2.0',
      keeperFingerprint: fp2,
      execve: vi.fn(),
      ...fastTimings({ adoptGraceMs: 1_000 }),
    });
    activeKeepers.push(keeper4);
    await keeper4.start();
    const orphanCandidatePid = keeper4.getStatus().slots.a?.pid!;
    const client4 = new KeeperControlClient(keeper4.socketPath);
    const r4 = await client4.keeperReload();
    expect(r4.ok).toBe(true);
    await waitFor(() => !isPidAlive(orphanCandidatePid), 4_000);
    expect(isPidAlive(orphanCandidatePid)).toBe(false);
    expect(readEventLog(eventLogFile).some((e) => e.event === 'adopt_timeout_exit')).toBe(true);

    // 5. Synchronous execve failure after preparing adoption clears adopt state and drains child cleanly!
    const keeper5 = new KeeperSupervisor({
      slotsDir,
      dataDir,
      keeperVersion: '0.2.0',
      keeperFingerprint: fp2,
      execve: () => {
        throw new Error('EACCES execve failed');
      },
      ...fastTimings({ adoptGraceMs: 4_000 }),
    });
    activeKeepers.push(keeper5);
    await keeper5.start();
    const failExecPid = keeper5.getStatus().slots.a?.pid!;
    const client5 = new KeeperControlClient(keeper5.socketPath);
    await client5.keeperReload();
    await waitFor(() => !isPidAlive(failExecPid), 3_000);
    expect(isPidAlive(failExecPid)).toBe(false);
    expect(readKeeperState(slotsDir).adopt).toBeUndefined();
  });

  it('namespaces DaemonServingMsg.channels[] by tenant in channelKey so identical tenant channel/accounts (mailbox:me) do not collide #TN-8 #TS-6', async () => {
    const root = makeShortTempDir();
    const slotsDir = join(root, 'slots');
    const dataDir = join(root, 'data');
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(dataDir, 'log.sqlite'), 'sqlite-data');

    const slotA = makeFakeDaemonRelease(join(root, 'slot-a'), {
      version: '1.0.0',
      dataDir,
      channels: [
        { id: 'mailbox', account: 'me', tenant: 'alice', state: 'running', connected: true },
        { id: 'mailbox', account: 'me', tenant: 'bob', state: 'running', connected: true },
      ],
    });
    const slotB = makeFakeDaemonRelease(join(root, 'slot-b'), {
      version: '1.1.0',
      dataDir,
      // alice's mailbox:me is disconnected while bob's mailbox:me is connected;
      // without tenant namespacing in channelKey, bob would overwrite alice in the map!
      channels: [
        { id: 'mailbox', account: 'me', tenant: 'alice', state: 'running', connected: false },
        { id: 'mailbox', account: 'me', tenant: 'bob', state: 'running', connected: true },
      ],
      channelDisconnectFromProbe: 1,
    });

    const keeper = new KeeperSupervisor({
      slotsDir,
      dataDir,
      seedDir: slotA,
      keeperVersion: '1.0.0',
      ...fastTimings({ probationMs: 600, channelGraceMs: 150, healthIntervalMs: 50 }),
    });
    activeKeepers.push(keeper);
    await keeper.start();
    expect(keeper.getStatus().activeSlot).toBe('a');

    const client = new KeeperControlClient(keeper.socketPath);
    const res = await client.update({ source: slotB, wait: true, waitProbation: true });
    expect(res.ok).toBe(false);
    expect(keeper.getStatus().activeSlot).toBe('a');
    expect(keeper.getStatus().lastHandover?.outcome).toBe('stepped_back');
  });

  it('tolerates slow/high-lag busy health answers and late healthy replies under healthUnresponsiveMs while reporting health telemetry #TS-6 #TS-10', async () => {
    const root = makeShortTempDir();
    const slotsDir = join(root, 'slots');
    const dataDir = join(root, 'data');
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(dataDir, 'log.sqlite'), 'sqlite-data');

    const slotA = makeFakeDaemonRelease(join(root, 'slot-a'), {
      version: '1.0.0',
      dataDir,
      channels: [{ id: 'demo', account: 'main', state: 'running', connected: true }],
    });
    // Candidate reports high eventLoopLagMs (8000ms > old 5000ms cutoff) AND delays probation replies
    // past healthTimeoutMs (60ms) so probes time out and late healthy replies arrive before healthUnresponsiveMs.
    const slotB = makeFakeDaemonRelease(join(root, 'slot-b'), {
      version: '1.1.0',
      dataDir,
      channels: [{ id: 'demo', account: 'main', state: 'running', connected: true }],
      health: {
        eventLoopLagMs: 8_000,
        maxEventLoopDelayMs: 9_200,
        replay: { eventsApplied: 1_234, queuedEvents: 56, unackedBytes: 7_890 },
      },
      delayFromProbe: { from: 2, to: 5, delayMs: 85 },
    });

    const keeper = new KeeperSupervisor({
      slotsDir,
      dataDir,
      seedDir: slotA,
      keeperVersion: '1.0.0',
      ...fastTimings({
        probationMs: 360,
        healthIntervalMs: 25,
        healthTimeoutMs: 55,
        healthUnresponsiveMs: 450,
        healthMisses: 3,
      }),
    });
    activeKeepers.push(keeper);
    await keeper.start();

    const client = new KeeperControlClient(keeper.socketPath);
    const res = await client.update({ source: slotB, wait: true, waitProbation: true });
    expect(res.ok).toBe(true);

    const status = keeper.getStatus();
    expect(status.state).toBe('steady');
    expect(status.activeSlot).toBe('b');
    expect(status.failed).toEqual([]);
    expect(status.health).toBeDefined();
    expect(status.health?.ok).toBe(true);
    expect(status.health?.eventLoopLagMs).toBe(8_000);
    expect(status.health?.maxEventLoopDelayMs).toBe(9_200);
    expect(status.health?.replay).toEqual({ eventsApplied: 1_234, queuedEvents: 56, unackedBytes: 7_890 });
    expect(status.health?.unresponsiveSince).toBeUndefined();
  });

  it('steps back and quarantines on continuous silence past healthUnresponsiveMs and on late unhealthy replies #TS-6', async () => {
    const root = makeShortTempDir();
    const slotsDir = join(root, 'slots');
    const dataDir = join(root, 'data');
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(dataDir, 'log.sqlite'), 'sqlite-data');

    const slotA = makeFakeDaemonRelease(join(root, 'slot-a'), {
      version: '1.0.0',
      dataDir,
      channels: [{ id: 'demo', account: 'main', state: 'running', connected: true }],
    });
    // 1. Continuous silence past healthUnresponsiveMs (even with probationMs < healthUnresponsiveMs).
    const slotSilent = makeFakeDaemonRelease(join(root, 'slot-silent'), {
      version: '1.1.0',
      dataDir,
      channels: [{ id: 'demo', account: 'main', state: 'running', connected: true }],
      timeoutHealthFromProbe: 2,
    });
    // 2. Late unhealthy reply (channelsFailed=1 arriving after probeHealth timed out) must NOT be ignored.
    const slotLateFail = makeFakeDaemonRelease(join(root, 'slot-late-fail'), {
      version: '1.2.0',
      dataDir,
      channels: [{ id: 'demo', account: 'main', state: 'running', connected: true }],
      delayFromProbe: { from: 2, to: 5, delayMs: 85 },
      channelFailFromProbe: 2,
    });

    const keeper = new KeeperSupervisor({
      slotsDir,
      dataDir,
      seedDir: slotA,
      keeperVersion: '1.0.0',
      ...fastTimings({
        probationMs: 120,
        healthIntervalMs: 25,
        healthTimeoutMs: 50,
        healthUnresponsiveMs: 220,
        healthMisses: 3,
      }),
    });
    activeKeepers.push(keeper);
    await keeper.start();

    const client = new KeeperControlClient(keeper.socketPath);
    const rSilent = await client.update({ source: slotSilent, wait: true, waitProbation: true });
    expect(rSilent.ok).toBe(false);
    expect(keeper.getStatus().state).toBe('steady');
    expect(keeper.getStatus().activeSlot).toBe('a');
    const silentFail = keeper.getStatus().failed.find((f) => f.version === '1.1.0');
    expect(silentFail?.reason).toContain('unresponsive');

    const rLateFail = await client.update({ source: slotLateFail, wait: true, waitProbation: true, probationMs: 500 });
    expect(rLateFail.ok).toBe(false);
    expect(keeper.getStatus().state).toBe('steady');
    expect(keeper.getStatus().activeSlot).toBe('a');
    const lateFail = keeper.getStatus().failed.find((f) => f.version === '1.2.0');
    expect(lateFail?.reason).toContain('channelsFailed=1');
  });

  it('starts in state starting with booting PID, keeps progressing starts alive past readyTimeoutMs (boot + handover), and kills silent or frozen children #TS-6 #TS-10', async () => {
    const root = makeShortTempDir();
    const slotsDir = join(root, 'slots');
    const dataDir = join(root, 'data');
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(dataDir, 'log.sqlite'), 'sqlite-data');

    // 1. Slow-but-progressing initial boot: 4 progress updates * 65ms = 260ms > readyTimeoutMs=140ms.
    const slowBoot = makeFakeDaemonRelease(join(root, 'slot-a'), {
      version: '1.0.0',
      dataDir,
      startupSequence: [
        { delayMs: 20, stage: 'starting', bytesDone: 0, bytesTotal: 4096, segmentsDone: 0, segmentsTotal: 2 },
        { delayMs: 65, stage: 'replaying', bytesDone: 1024, bytesTotal: 4096, records: 100, segmentsDone: 0, segmentsTotal: 2 },
        { delayMs: 65, stage: 'replaying', bytesDone: 2560, bytesTotal: 4096, records: 250, segmentsDone: 1, segmentsTotal: 2 },
        { delayMs: 65, stage: 'replaying', bytesDone: 4096, bytesTotal: 4096, records: 400, segmentsDone: 2, segmentsTotal: 2 },
        { delayMs: 65, stage: 'compacting', bytesDone: 512, bytesTotal: 1024, records: 20 },
      ],
    });

    const statuses: HostSlotsStatus[] = [];
    const keeper = new KeeperSupervisor({
      slotsDir,
      dataDir,
      seedDir: slowBoot,
      keeperVersion: '1.0.0',
      onStatusChange: (s) => statuses.push(s),
      ...fastTimings({
        readyTimeoutMs: 140,
        healthTimeoutMs: 250,
        probationMs: 120,
        healthIntervalMs: 30,
        stepBackBackoffMs: [20],
      }),
    });
    activeKeepers.push(keeper);
    expect(keeper.getStatus().state).toBe('starting');

    await keeper.start();
    expect(keeper.getStatus().state).toBe('steady');
    expect(keeper.getStatus().activeSlot).toBe('a');
    expect(keeper.getStatus().startup).toBeUndefined();
    // Observed starting state, booting slot PID, and replaying/compacting progress snapshots.
    const startingSnap = statuses.find((s) => s.state === 'starting' && s.startup?.stage === 'replaying');
    expect(startingSnap).toBeDefined();
    expect(startingSnap!.slots.a?.pid).toBeGreaterThan(0);
    expect(statuses.some((s) => s.state === 'starting' && s.startup?.stage === 'compacting')).toBe(true);
    expect(statuses[0]?.state).toBe('starting');
    expect(statuses.some((s) => s.state === 'degraded')).toBe(false);

    // 2. Slow-but-progressing handover during update (> readyTimeoutMs AND > client timeoutMs per total).
    const slowHandover = makeFakeDaemonRelease(join(root, 'slot-b'), {
      version: '1.1.0',
      dataDir,
      startupSequence: [
        { delayMs: 30, stage: 'replaying', bytesDone: 500, bytesTotal: 2000, records: 50 },
        { delayMs: 70, stage: 'replaying', bytesDone: 1000, bytesTotal: 2000, records: 100 },
        { delayMs: 70, stage: 'replaying', bytesDone: 1500, bytesTotal: 2000, records: 150 },
        { delayMs: 70, stage: 'replaying', bytesDone: 2000, bytesTotal: 2000, records: 200 },
      ],
    });
    const client = new KeeperControlClient(keeper.socketPath);
    const progressEvents: string[] = [];
    const up = await client.update(
      { source: slowHandover, wait: true, waitProbation: true },
      {
        timeoutMs: 2_000,
        onProgress: (ev) => {
          progressEvents.push(ev.event);
        },
      },
    );
    expect(up.ok).toBe(true);
    expect(keeper.getStatus().state).toBe('steady');
    expect(keeper.getStatus().activeSlot).toBe('b');
    expect(progressEvents).toContain('starting');

    // 3. Frozen-counter child during update activate MUST be killed at readyTimeoutMs and step back to slot b.
    const frozenRelease = makeFakeDaemonRelease(join(root, 'slot-frozen'), {
      version: '1.2.0',
      dataDir,
      startupFrozen: { intervalMs: 25, stage: 'replaying', bytesDone: 100, records: 5 },
    });
    const frozenRes = await client.update({ source: frozenRelease, wait: true, waitProbation: true });
    expect(frozenRes.ok).toBe(false);
    expect(frozenRes.code).toBe('activate_failed');
    expect(keeper.getStatus().state).toBe('steady');
    expect(keeper.getStatus().activeSlot).toBe('b');
    expect(keeper.getStatus().failed.some((f) => f.version === '1.2.0' && f.reason.includes('startup progress'))).toBe(true);

    // 4. Silent child during initial boot enters `degraded` at readyTimeoutMs (and frozen child on initial boot too).
    const silentDir = makeShortTempDir();
    const silentSlots = join(silentDir, 'slots');
    const silentData = join(silentDir, 'data');
    mkdirSync(silentData, { recursive: true });
    const silentRelease = makeFakeDaemonRelease(join(silentDir, 'slot-silent'), {
      version: '1.0.0',
      dataDir: silentData,
      startupSilent: true,
    });
    const silentKeeper = new KeeperSupervisor({
      slotsDir: silentSlots,
      dataDir: silentData,
      seedDir: silentRelease,
      keeperVersion: '1.0.0',
      ...fastTimings({
        readyTimeoutMs: 120,
        stepBackBackoffMs: [20],
      }),
    });
    activeKeepers.push(silentKeeper);
    await silentKeeper.start();
    expect(silentKeeper.getStatus().state).toBe('degraded');
    expect(silentKeeper.getStatus().startup).toBeUndefined();
    expect(silentKeeper.getStatus().degradedReason).toContain('startup progress');
  });

  it('resets progress watermarks on stage change so smaller counters in compacting stay alive past readyTimeoutMs #TS-10', async () => {
    const root = makeShortTempDir();
    const slotsDir = join(root, 'slots');
    const dataDir = join(root, 'data');
    mkdirSync(dataDir, { recursive: true });
    writeFileSync(join(dataDir, 'log.sqlite'), 'sqlite-data');

    // Replaying has large counters (bytesDone=500_000, records=50_000, segmentsDone=5),
    // then transitions into compacting with much smaller counters (100 -> 200 -> 300 -> 400)
    // spanning well past readyTimeoutMs=250ms and crossing the 200ms status notification debounce.
    const release = makeFakeDaemonRelease(join(root, 'slot-a'), {
      version: '1.0.0',
      dataDir,
      startupSequence: [
        { delayMs: 20, stage: 'replaying', bytesDone: 300_000, bytesTotal: 500_000, records: 30_000, segmentsDone: 3, segmentsTotal: 5 },
        { delayMs: 60, stage: 'replaying', bytesDone: 500_000, bytesTotal: 500_000, records: 50_000, segmentsDone: 5, segmentsTotal: 5 },
        { delayMs: 60, stage: 'compacting', bytesDone: 100, bytesTotal: 400, records: 5, segmentsDone: 0, segmentsTotal: 2 },
        { delayMs: 110, stage: 'compacting', bytesDone: 200, bytesTotal: 400, records: 10, segmentsDone: 1, segmentsTotal: 2 },
        { delayMs: 110, stage: 'compacting', bytesDone: 300, bytesTotal: 400, records: 15, segmentsDone: 2, segmentsTotal: 2 },
        { delayMs: 110, stage: 'compacting', bytesDone: 400, bytesTotal: 400, records: 20, segmentsDone: 2, segmentsTotal: 2 },
      ],
    });

    const statuses: HostSlotsStatus[] = [];
    const keeper = new KeeperSupervisor({
      slotsDir,
      dataDir,
      seedDir: release,
      keeperVersion: '1.0.0',
      onStatusChange: (s) => statuses.push(s),
      ...fastTimings({
        readyTimeoutMs: 250,
        healthTimeoutMs: 400,
        probationMs: 120,
        healthIntervalMs: 30,
        stepBackBackoffMs: [20],
      }),
    });
    activeKeepers.push(keeper);

    await keeper.start();
    expect(keeper.getStatus().state).toBe('steady');
    expect(keeper.getStatus().activeSlot).toBe('a');
    expect(keeper.getStatus().startup).toBeUndefined();

    const compactingUpdates = statuses
      .filter((s) => s.state === 'starting' && s.startup?.stage === 'compacting')
      .map((s) => s.startup?.bytesDone);
    expect(compactingUpdates.length).toBeGreaterThanOrEqual(2);
    expect(compactingUpdates[0]).toBe(100);
    expect(compactingUpdates.at(-1)).toBeGreaterThan(100);
  });

  it('diagnoses same-fatal vs distinct-fatal when both new slot and previous slot fail on step-back #TS-6 #TS-8', async () => {
    // 1. Unit assertions on pure extraction & formatting helpers.
    expect(extractDaemonFatalLine('activate failed: daemon fatal (activate): schema version 99 is newer than code')).toBe(
      'schema version 99 is newer than code',
    );
    expect(extractDaemonFatalLine('fatal (probation): line one\nline two')).toBe('line one');
    expect(extractDaemonFatalLine('outer fatal (inner): keep full text', { rawFatal: true })).toBe(
      'outer fatal (inner): keep full text',
    );
    expect(extractDaemonFatalLine('timed out after 5000ms waiting for daemon response')).toBeUndefined();
    expect(extractDaemonFatalLine('daemon exited unexpectedly (code=1, signal=null)')).toBeUndefined();

    const sameMsg = formatBothSlotsFailedReason({
      verb: 'step-back',
      failingSlot: 'b',
      failingVersion: '2.0.0',
      failingReason: 'activate failed: daemon fatal (activate): database disk image is malformed',
      targetSlot: 'a',
      targetVersion: '1.0.0',
      targetError: 'daemon fatal (activate): database disk image is malformed',
      attempts: 3,
    });
    expect(sameMsg).toContain('previous slot a (1.0.0) failed with the same fatal as slot b (2.0.0)');
    expect(sameMsg).toContain('state, data, or environment');
    expect(sameMsg).toContain('database disk image is malformed');

    const diffMsg = formatBothSlotsFailedReason({
      verb: 'step-back',
      failingSlot: 'b',
      failingVersion: '2.0.0',
      failingReason: 'activate failed: daemon fatal (activate): new release bug',
      targetSlot: 'a',
      targetVersion: '1.0.0',
      targetError: 'daemon fatal (activate): previous slot binary corrupt',
      attempts: 3,
    });
    expect(diffMsg).not.toContain('same fatal');
    expect(diffMsg).toContain('step-back to slot a (1.0.0) failed after 3 attempts');

    // 2. End-to-end keeper supervisor: both slots fail activate with the SAME fatal (e.g. damaged host state).
    const root = makeShortTempDir('ak-sf-');
    const slotsDir = join(root, 'slots');
    const dataDir = join(root, 'data');
    mkdirSync(dataDir, { recursive: true });
    const sharedFatalTrigger = join(root, 'shared-fatal.txt');

    const releaseA = makeFakeDaemonRelease(join(root, 'slot-a'), {
      version: '1.0.0',
      dataDir,
      activateFatalFile: sharedFatalTrigger,
    });
    const releaseB = makeFakeDaemonRelease(join(root, 'slot-b'), {
      version: '2.0.0',
      dataDir,
      activateFatalFile: sharedFatalTrigger,
    });

    const keeper = new KeeperSupervisor({
      slotsDir,
      dataDir,
      seedDir: releaseA,
      keeperVersion: '1.0.0',
      ...fastTimings({ stepBackBackoffMs: [20, 20] }),
    });
    activeKeepers.push(keeper);
    await keeper.start();
    expect(keeper.getStatus().state).toBe('steady');
    expect(keeper.getStatus().activeSlot).toBe('a');

    // Introduce shared state/environment fatal after Slot A is running, then update to Slot B.
    const fatalLine = 'schema version 99 is newer than this binary (max 4)';
    writeFileSync(sharedFatalTrigger, `${fatalLine}\n`);

    const client = new KeeperControlClient(keeper.socketPath);
    const res = await client.update({ source: releaseB, wait: true, waitProbation: true });
    expect(res.ok).toBe(false);
    expect(res.code).toBe('degraded');
    expect(res.error).toContain('previous slot a (1.0.0) failed with the same fatal as slot b (2.0.0)');
    expect(res.error).toContain('state, data, or environment');
    expect(res.error).toContain(fatalLine);

    const st = keeper.getStatus();
    expect(st.state).toBe('degraded');
    expect(st.degradedReason).toBe(res.error);
    expect(st.lastHandover?.outcome).toBe('degraded');
    expect(st.lastHandover?.reason).toBe(res.error);

    // 3. Distinct fatals on Slot B vs Slot A: degraded without falsely claiming "same fatal".
    const root2 = makeShortTempDir('ak-df-');
    const slotsDir2 = join(root2, 'slots');
    const dataDir2 = join(root2, 'data');
    mkdirSync(dataDir2, { recursive: true });
    const fatalA = join(root2, 'fatal-a.txt');
    const fatalB = join(root2, 'fatal-b.txt');

    const relA2 = makeFakeDaemonRelease(join(root2, 'slot-a'), {
      version: '1.0.0',
      dataDir: dataDir2,
      activateFatalFile: fatalA,
    });
    const relB2 = makeFakeDaemonRelease(join(root2, 'slot-b'), {
      version: '2.0.0',
      dataDir: dataDir2,
      activateFatalFile: fatalB,
    });

    const keeper2 = new KeeperSupervisor({
      slotsDir: slotsDir2,
      dataDir: dataDir2,
      seedDir: relA2,
      keeperVersion: '1.0.0',
      ...fastTimings({ stepBackBackoffMs: [20, 20] }),
    });
    activeKeepers.push(keeper2);
    await keeper2.start();
    expect(keeper2.getStatus().state).toBe('steady');

    writeFileSync(fatalA, 'slot-a specific failure\n');
    writeFileSync(fatalB, 'slot-b specific failure\n');

    const client2 = new KeeperControlClient(keeper2.socketPath);
    const res2 = await client2.update({ source: relB2, wait: true, waitProbation: true });
    expect(res2.ok).toBe(false);
    expect(res2.code).toBe('degraded');
    expect(res2.error).not.toContain('same fatal');
    expect(res2.error).toContain('slot-a specific failure');
    expect(keeper2.getStatus().degradedReason).toBe(res2.error);
  });

  it('live-state preflight: refuses fatal without handover or keeper state change, reports RS-10 failures on ok, respects skipPreflight and degraded auto-skip, and never silently skips oversized/timeout/unsupported #TS-5 #RS-10', async () => {
    const root = makeShortTempDir('ak-pf-');
    const slotsDir = join(root, 'slots');
    const dataDir = join(root, 'data');
    mkdirSync(dataDir, { recursive: true });
    const eventLog = join(root, 'events.jsonl');
    const pfMarker = join(root, 'pf-marker.jsonl');

    const relA = makeFakeDaemonRelease(join(root, 'slot-a'), {
      version: '1.0.0',
      dataDir,
      eventLogFile: eventLog,
    });
    const relFatal = makeFakeDaemonRelease(join(root, 'slot-fatal'), {
      version: '1.1.0',
      dataDir,
      eventLogFile: eventLog,
      preflightOk: false,
      preflightFatal: 'session log schema requires reader >= 99',
      preflightMarkerFile: pfMarker,
    });
    const relTooLarge = makeFakeDaemonRelease(join(root, 'slot-big'), {
      version: '1.2.0',
      dataDir,
      eventLogFile: eventLog,
      preflightOk: false,
      preflightCode: 'preflight_state_too_large',
      preflightExitCode: 65,
      preflightFatal: 'live SQLite state (5.00 GiB) exceeds preflight snapshot limit (4.00 GiB)',
    });
    const relUnsupported = makeFakeDaemonRelease(join(root, 'slot-old'), {
      version: '1.3.0',
      dataDir,
      eventLogFile: eventLog,
      preflightUnsupported: true,
    });
    const relTimeout = makeFakeDaemonRelease(join(root, 'slot-slow'), {
      version: '1.4.0',
      dataDir,
      eventLogFile: eventLog,
      preflightDelayMs: 1000,
    });
    const relOkWithFailures = makeFakeDaemonRelease(join(root, 'slot-ok-warn'), {
      version: '1.5.0',
      dataDir,
      eventLogFile: eventLog,
      preflightMarkerFile: pfMarker,
      preflightRestoreFailures: [
        {
          kind: 'session',
          key: 'broken:session:1',
          sessionKey: 'broken:session:1',
          code: 'agent_unavailable',
          reason: 'configured agent removed',
          at: Date.now(),
        },
      ],
    });
    const relSkip = makeFakeDaemonRelease(join(root, 'slot-skip'), {
      version: '1.6.0',
      dataDir,
      eventLogFile: eventLog,
      preflightOk: false,
      preflightFatal: 'should not run when skipped',
      preflightMarkerFile: pfMarker,
    });

    const keeper = new KeeperSupervisor({
      slotsDir,
      dataDir,
      seedDir: relA,
      keeperVersion: '1.0.0',
      ...fastTimings(),
    });
    activeKeepers.push(keeper);
    await keeper.start();
    const statusBefore = keeper.getStatus();
    const keeperJsonBefore = readFileSync(join(slotsDir, 'keeper.json'), 'utf8');
    const client = new KeeperControlClient(keeper.socketPath);

    // 1. Fatal preflight refuses BEFORE handover; old daemon never drained; keeper.json unchanged.
    const fatalRes = await client.update({ source: relFatal, wait: true });
    expect(fatalRes.ok).toBe(false);
    expect(fatalRes.exitCode).toBe(1);
    expect(fatalRes.code).toBe('preflight_fatal');
    expect(fatalRes.error).toContain('session log schema requires reader >= 99');
    expect(fatalRes.error).toContain('snapshot kept:');
    expect(fatalRes.error).toContain('preflight log:');
    expect(fatalRes.hint).toContain('run preflight alone:');
    expect(keeper.getStatus().state).toBe('steady');
    expect(keeper.getStatus().activeSlot).toBe('a');
    expect(keeper.getStatus().failed).toEqual(statusBefore.failed);
    expect(readFileSync(join(slotsDir, 'keeper.json'), 'utf8')).toBe(keeperJsonBefore);
    const eventsAfterFatal = readFileSync(eventLog, 'utf8');
    expect(eventsAfterFatal).not.toContain('"drain"');
    expect(eventsAfterFatal).not.toContain('"backup"');

    // 2. Oversized state refuses with exit 65 (never silently skipped).
    const bigRes = await client.update({ source: relTooLarge, wait: true });
    expect(bigRes.ok).toBe(false);
    expect(bigRes.exitCode).toBe(65);
    expect(bigRes.code).toBe('preflight_state_too_large');
    expect(bigRes.hint).toContain('--skip-preflight');
    expect(keeper.getStatus().activeSlot).toBe('a');

    // 3. Older target lacking `host preflight` refuses with exit 65 (never silently skipped).
    const oldRes = await client.update({ source: relUnsupported, wait: true });
    expect(oldRes.ok).toBe(false);
    expect(oldRes.exitCode).toBe(65);
    expect(oldRes.code).toBe('preflight_unsupported');
    expect(oldRes.hint).toContain('--skip-preflight');

    // 4. Timed-out preflight refuses with exit 124 (never silently skipped).
    const slowRes = await client.update({ source: relTimeout, preflightTimeoutMs: 120, wait: true });
    expect(slowRes.ok).toBe(false);
    expect(slowRes.exitCode).toBe(124);
    expect(slowRes.code).toBe('preflight_timeout');
    expect(slowRes.hint).toContain('--skip-preflight');

    // 5. `ok` with RS-10 restore failures proceeds and emits `preflight_ok` with failures BEFORE handover.
    const progressEvents: Array<{ event: string; data?: Record<string, unknown> }> = [];
    const okRes = await client.update(
      { source: relOkWithFailures, waitProbation: true },
      { onProgress: (ev) => progressEvents.push({ event: ev.event, data: ev.data }) },
    );
    expect(okRes.ok).toBe(true);
    expect(keeper.getStatus().activeSlot).toBe('b');
    const pfOkIdx = progressEvents.findIndex((e) => e.event === 'preflight_ok');
    const handIdx = progressEvents.findIndex((e) => e.event === 'handing_over');
    expect(pfOkIdx).toBeGreaterThanOrEqual(0);
    expect(handIdx).toBeGreaterThan(pfOkIdx);
    const pfPayload = okRes.data?.preflight as { restoreFailures?: Array<{ key: string }> } | undefined;
    expect(pfPayload?.restoreFailures?.map((f) => f.key)).toEqual(['broken:session:1']);

    // 6. Explicit `skipPreflight: true` skips live-state preflight cleanly and reports `skipReason: 'flag'`.
    const markerBeforeSkip = existsSync(pfMarker) ? readFileSync(pfMarker, 'utf8') : '';
    const skipEvents: string[] = [];
    const skipRes = await client.update(
      { source: relSkip, skipPreflight: true, waitProbation: true },
      { onProgress: (ev) => skipEvents.push(ev.event) },
    );
    expect(skipRes.ok).toBe(true);
    expect(skipEvents).toContain('preflight_skipped');
    expect((skipRes.data?.preflight as { skipReason?: string } | undefined)?.skipReason).toBe('flag');
    expect(readFileSync(pfMarker, 'utf8')).toBe(markerBeforeSkip);

    // 7. In `degraded` state (host already down), preflight auto-skips with `skipReason: 'degraded'`.
    const rootDeg = makeShortTempDir('ak-pfd-');
    const slotsDeg = join(rootDeg, 'slots');
    const dataDeg = join(rootDeg, 'data');
    mkdirSync(dataDeg, { recursive: true });
    const degFatal = join(rootDeg, 'deg-fatal.txt');
    writeFileSync(degFatal, 'boot died\n');
    const relBroken = makeFakeDaemonRelease(join(rootDeg, 'slot-a'), {
      version: '1.0.0',
      dataDir: dataDeg,
      activateFatalFile: degFatal,
    });
    const relRecover = makeFakeDaemonRelease(join(rootDeg, 'slot-b'), {
      version: '1.1.0',
      dataDir: dataDeg,
      preflightOk: false,
      preflightFatal: 'must be auto-skipped when degraded',
    });
    const keeperDeg = new KeeperSupervisor({
      slotsDir: slotsDeg,
      dataDir: dataDeg,
      seedDir: relBroken,
      keeperVersion: '1.0.0',
      ...fastTimings({ stepBackBackoffMs: [20, 20] }),
    });
    activeKeepers.push(keeperDeg);
    await keeperDeg.start();
    expect(keeperDeg.getStatus().state).toBe('degraded');
    const degClient = new KeeperControlClient(keeperDeg.socketPath);
    const degEvents: string[] = [];
    const degRes = await degClient.update(
      { source: relRecover, waitProbation: true },
      { onProgress: (ev) => degEvents.push(ev.event) },
    );
    expect(degRes.ok).toBe(true);
    expect(degEvents).toContain('preflight_skipped');
    expect((degRes.data?.preflight as { skipReason?: string } | undefined)?.skipReason).toBe('degraded');
    expect(keeperDeg.getStatus().state).toBe('steady');
    expect(keeperDeg.getStatus().activeSlot).toBe('b');
  });

  it('reload hands over onto the active slot after check+preflight, preserves standby slot, refuses broken configs without quarantining, and same_version hint agrees with --force #TS-5 #TS-10', async () => {
    const root = makeShortTempDir('ak-rl-');
    const slotsDir = join(root, 'slots');
    const dataDir = join(root, 'data');
    mkdirSync(dataDir, { recursive: true });
    const pfMarker = join(root, 'pf-reload.log');
    const relA = makeFakeDaemonRelease(join(root, 'rel-a'), {
      version: '1.0.0',
      dataDir,
      preflightOk: true,
      preflightMarkerFile: pfMarker,
    });
    const relB = makeFakeDaemonRelease(join(root, 'rel-b'), {
      version: '1.1.0',
      dataDir,
      preflightOk: true,
      preflightMarkerFile: pfMarker,
    });

    const keeper = new KeeperSupervisor({
      slotsDir,
      dataDir,
      seedDir: relA,
      keeperVersion: '1.0.0',
      ...fastTimings(),
    });
    activeKeepers.push(keeper);
    await keeper.start();

    const client = new KeeperControlClient(keeper.socketPath);
    // Upgrade to v1.1.0 in slot b so slot a holds standby v1.0.0.
    const up = await client.update({ source: relB, waitProbation: true });
    expect(up.ok).toBe(true);
    const beforeReload = keeper.getStatus();
    expect(beforeReload.activeSlot).toBe('b');
    expect(beforeReload.slots.a?.version).toBe('1.0.0');
    const pidBefore = beforeReload.slots.b!.pid!;

    // 1) Reload with failing check refuses BEFORE handover without quarantining active version.
    const slotBBehavior = join(slotsDir, 'b', 'behavior.json');
    writeFileSync(
      slotBBehavior,
      JSON.stringify({ version: '1.1.0', dataDir, checkOk: false, checkReason: 'bad config syntax', preflightOk: true, preflightMarkerFile: pfMarker }, null, 2),
    );
    const badCheck = await client.reload({ wait: true });
    expect(badCheck.ok).toBe(false);
    expect(badCheck.code).toBe('check_failed');
    expect(keeper.getStatus().state).toBe('steady');
    expect(keeper.getStatus().slots.b?.pid).toBe(pidBefore);
    expect(keeper.getStatus().failed).toEqual([]);

    // 2) Reload with passing check but failing preflight refuses BEFORE handover without touching PID or failed[].
    writeFileSync(
      slotBBehavior,
      JSON.stringify({ version: '1.1.0', dataDir, checkOk: true, preflightOk: false, preflightFatal: 'snapshot boot failed', preflightMarkerFile: pfMarker }, null, 2),
    );
    const badPf = await client.reload({ wait: true });
    expect(badPf.ok).toBe(false);
    expect(badPf.code).toBe('preflight_fatal');
    expect(keeper.getStatus().state).toBe('steady');
    expect(keeper.getStatus().slots.b?.pid).toBe(pidBefore);
    expect(keeper.getStatus().failed).toEqual([]);

    // 3) Valid reload runs check + preflight and hands over onto active slot b with a new PID,
    //    preserving standby slot a (v1.0.0).
    writeFileSync(
      slotBBehavior,
      JSON.stringify({ version: '1.1.0', dataDir, checkOk: true, preflightOk: true, preflightMarkerFile: pfMarker }, null, 2),
    );
    const okReload = await client.reload({ waitProbation: true });
    expect(okReload.ok).toBe(true);
    const afterReload = keeper.getStatus();
    expect(afterReload.state).toBe('steady');
    expect(afterReload.activeSlot).toBe('b');
    expect(afterReload.slots.a?.version).toBe('1.0.0');
    expect(afterReload.slots.b?.pid).not.toBe(pidBefore);
    expect(afterReload.lastHandover).toMatchObject({ from: '1.1.0', to: '1.1.0', outcome: 'confirmed' });

    // 4) Same-version update without --retry/--force refuses with hint mentioning reload, --retry, and --force;
    //    passing force: true succeeds.
    const sameRefused = await client.update({ source: relB, wait: true });
    expect(sameRefused.ok).toBe(false);
    expect(sameRefused.exitCode).toBe(65);
    expect(sameRefused.code).toBe('same_version');
    expect(sameRefused.hint).toContain('--force');
    expect(sameRefused.hint).toContain('reload');

    const forceOk = await client.update({ source: relB, force: true, waitProbation: true });
    expect(forceOk.ok).toBe(true);
    expect(keeper.getStatus().state).toBe('steady');
  });
});

describe('KeeperSupervisor stops once what owns it is gone (AIO-3)', () => {
  it('stops its serve child and reports why once the slots dir is removed #RS-11', async () => {
    const base = makeShortTempDir();
    const slotsDir = join(base, 's');
    const dataDir = join(base, 'd');
    const eventLogFile = join(base, 'events.jsonl');
    const srcA = makeFakeDaemonRelease(join(base, 'src-a'), { version: '0.1.0', dataDir, eventLogFile });

    let gone: string | undefined;
    const keeper = new KeeperSupervisor({
      slotsDir,
      dataDir,
      seedDir: srcA,
      ownershipWatchMs: 50,
      onOwnerGone: (why) => (gone = why),
      ...fastTimings(),
    });
    activeKeepers.push(keeper);
    await keeper.start();
    expect(keeper.getStatus().state).toBe('steady');
    const servePid = readKeeperState(slotsDir).activePid!;
    expect(isPidAlive(servePid)).toBe(true);

    rmSync(slotsDir, { recursive: true, force: true });
    await waitFor(() => gone !== undefined, 10_000);
    expect(gone).toMatch(/removed/);
    await waitFor(() => !isPidAlive(servePid), 5_000);
    // Stopping wrote nothing back: the abandoned slots dir stays gone.
    expect(existsSync(slotsDir)).toBe(false);
  });

  it('stops once keeper.sock is replaced, leaving the new socket in place #RS-11', async () => {
    const base = makeShortTempDir();
    const slotsDir = join(base, 's');
    const dataDir = join(base, 'd');
    const eventLogFile = join(base, 'events.jsonl');
    const srcA = makeFakeDaemonRelease(join(base, 'src-a'), { version: '0.1.0', dataDir, eventLogFile });

    let gone: string | undefined;
    const keeper = new KeeperSupervisor({
      slotsDir,
      dataDir,
      seedDir: srcA,
      ownershipWatchMs: 50,
      onOwnerGone: (why) => (gone = why),
      ...fastTimings(),
    });
    activeKeepers.push(keeper);
    await keeper.start();
    const servePid = readKeeperState(slotsDir).activePid!;

    const next = `${keeper.socketPath}.next`;
    writeFileSync(next, '');
    renameSync(next, keeper.socketPath);
    await waitFor(() => gone !== undefined, 10_000);
    expect(gone).toMatch(/replaced/);
    await waitFor(() => !isPidAlive(servePid), 5_000);
    expect(existsSync(keeper.socketPath)).toBe(true);
  });
});

describe('KeeperSupervisor stages a release ahead of an update (EU-7)', () => {
  it('stage puts a release into the spare slot and switches nothing; rollback refuses it; the update resumes it without unpacking again #EU-7 #TS-5', async () => {
    const root = makeShortTempDir('ak-st-');
    const slotsDir = join(root, 'slots');
    const dataDir = join(root, 'data');
    mkdirSync(dataDir, { recursive: true });
    const relA = makeFakeDaemonRelease(join(root, 'rel-a'), { version: '1.0.0', dataDir, preflightOk: true });
    const relB = makeFakeDaemonRelease(join(root, 'rel-b'), { version: '1.1.0', dataDir, preflightOk: true });
    const tgz = join(root, 'rel-b.tar.gz');
    expect(spawnSync('tar', ['-czf', tgz, '-C', relB, '.']).status).toBe(0);
    const sha256 = createHash('sha256').update(readFileSync(tgz)).digest('hex');

    const keeper = new KeeperSupervisor({ slotsDir, dataDir, seedDir: relA, keeperVersion: '1.0.0', ...fastTimings() });
    activeKeepers.push(keeper);
    await keeper.start();
    const client = new KeeperControlClient(keeper.socketPath);
    const pidA = keeper.getStatus().slots.a!.pid!;

    const staged = await client.stage({ source: tgz, sha256 });
    expect(staged).toMatchObject({ ok: true, data: { slot: 'b', version: '1.1.0' } });
    const st = keeper.getStatus();
    expect(st).toMatchObject({ state: 'steady', activeSlot: 'a', op: null });
    expect(st.slots.a?.pid).toBe(pidA);
    expect(st.slots.b?.version).toBe('1.1.0');
    expect(readSlotMeta(slotsDir, 'b')).toMatchObject({ version: '1.1.0', sha256, prestaged: true });

    // A release that never ran is no earlier release to return to.
    const rb = await client.rollback();
    expect(rb).toMatchObject({ ok: false, code: 'standby_prestaged', exitCode: 65 });
    expect(keeper.getStatus().slots.a?.pid).toBe(pidA);

    // The update with the same sha takes up the staged slot as it is (a file left in it survives).
    writeFileSync(join(slotsDir, 'b', 'left-by-stage'), 'x');
    const up = await client.update({ source: tgz, sha256, waitProbation: true });
    expect(up.ok).toBe(true);
    expect(keeper.getStatus()).toMatchObject({ state: 'steady', activeSlot: 'b' });
    expect(existsSync(join(slotsDir, 'b', 'left-by-stage'))).toBe(true);
    expect(readSlotMeta(slotsDir, 'b')?.prestaged).toBeUndefined();

    // Staging needs a steady keeper and a well-formed request.
    const bad = await client.request({ cmd: 'stage', source: tgz, sha256: 'nope' } as never);
    expect(bad).toMatchObject({ ok: false, code: 'invalid_request' });
  }, 30_000);
});

describe('KeeperSupervisor takes a newer update during a probation (supersede)', () => {
  it('ends the probation as superseded, hands over to the newer release on its own probation, and steps back to the superseded one when the newer fails; the same release again is already there #TS-6', async () => {
    const base = makeShortTempDir();
    const slotsDir = join(base, 's');
    const dataDir = join(base, 'd');
    const srcP = makeFakeDaemonRelease(join(base, 'src-p'), { version: '0.1.0', dataDir });
    const srcA = makeFakeDaemonRelease(join(base, 'src-a'), { version: '0.2.0', dataDir });
    const srcB = makeFakeDaemonRelease(join(base, 'src-b'), { version: '0.3.0', dataDir, crashAfterServingMs: 1_500 });

    const keeper = new KeeperSupervisor({ slotsDir, dataDir, seedDir: srcP, ...fastTimings({ probationMs: 20_000 }) });
    activeKeepers.push(keeper);
    await keeper.start();
    const client = new KeeperControlClient(keeper.socketPath);

    const rA = await client.update({ source: srcA, wait: true });
    expect(rA.ok).toBe(true);
    expect(rA.status?.state).toBe('probation');
    expect(rA.status?.activeSlot).toBe('b');

    // The same release again on its own probation: already there, and nothing changes (slot a still holds 0.1.0).
    const rSame = await client.update({ source: srcA });
    expect(rSame.ok).toBe(false);
    expect(rSame.code).toBe('same_version');
    expect(rSame.exitCode).toBe(65);
    expect(rSame.error).toContain('on probation');
    expect(keeper.getStatus().state).toBe('probation');
    expect(keeper.getStatus().probation?.version).toBe('0.2.0');
    expect(readSlotMeta(slotsDir, 'a')?.version).toBe('0.1.0');

    // A newer release during the probation is taken at once.
    const events: string[] = [];
    const rB = await client.update({ source: srcB, wait: true }, { onProgress: (e) => events.push(e.event) });
    expect(rB.ok).toBe(true);
    expect(events[0]).toBe('superseding');
    const st = rB.status!;
    expect(errors(HostSlotsStatusSchema, st)).toEqual([]);
    expect(st.state).toBe('probation');
    expect(st.activeSlot).toBe('a');
    expect(st.slots.a?.version).toBe('0.3.0');
    expect(st.slots.b?.version).toBe('0.2.0');
    expect(st.probation).toMatchObject({ version: '0.3.0', fromVersion: '0.2.0', supersedes: '0.2.0' });
    expect(st.superseded).toMatchObject({ version: '0.2.0', fromVersion: '0.1.0', by: '0.3.0' });
    expect(st.failed.map((f) => f.version)).toEqual([]);
    // `slots/current` names the superseded release: a keeper started again meanwhile runs it, not 0.3.0.
    expect(readCurrentSlot(slotsDir)).toBe('b');
    expect(readKeeperState(slotsDir).superseded).toMatchObject({ version: '0.2.0', by: '0.3.0' });

    // 0.3.0 fails its probation: the keeper steps back to the superseded 0.2.0, which is not marked failed.
    expect(await keeper.waitForProbation()).toBe('stepped_back');
    const after = keeper.getStatus();
    expect(after.state).toBe('steady');
    expect(after.activeSlot).toBe('b');
    expect(after.slots.b?.version).toBe('0.2.0');
    expect(after.failed.map((f) => f.version)).toEqual(['0.3.0']);
    expect(readCurrentSlot(slotsDir)).toBe('b');
  });

  it('a caller waiting on the superseded probation is answered ok, and the newer release passes its own #TS-6', async () => {
    const base = makeShortTempDir();
    const slotsDir = join(base, 's');
    const dataDir = join(base, 'd');
    const srcP = makeFakeDaemonRelease(join(base, 'src-p'), { version: '0.1.0', dataDir });
    const srcA = makeFakeDaemonRelease(join(base, 'src-a'), { version: '0.2.0', dataDir });
    const srcB = makeFakeDaemonRelease(join(base, 'src-b'), { version: '0.3.0', dataDir });

    const keeper = new KeeperSupervisor({ slotsDir, dataDir, seedDir: srcP, ...fastTimings({ probationMs: 20_000 }) });
    activeKeepers.push(keeper);
    await keeper.start();
    const client = new KeeperControlClient(keeper.socketPath);

    const pA = client.update({ source: srcA, waitProbation: true });
    await waitFor(() => keeper.getStatus().state === 'probation');
    const rB = await client.update({ source: srcB, waitProbation: true, probationMs: 200 });
    expect(rB.ok).toBe(true);
    const rA = await pA;
    expect(rA.ok).toBe(true);
    expect(rA.exitCode).toBe(0);

    const st = keeper.getStatus();
    expect(st.state).toBe('steady');
    expect(st.activeSlot).toBe('a');
    expect(st.slots.a?.version).toBe('0.3.0');
    expect(readCurrentSlot(slotsDir)).toBe('a');
    expect(st.failed).toEqual([]);
    expect(st.lastHandover).toMatchObject({ from: '0.2.0', to: '0.3.0', outcome: 'confirmed' });
  });
});

describe('a keeper that ends mid-probation leaves why on the slots volume (aio-keeper-died)', () => {
  async function onProbation() {
    const base = makeShortTempDir();
    const slotsDir = join(base, 's');
    const dataDir = join(base, 'd');
    const srcA = makeFakeDaemonRelease(join(base, 'src-a'), { version: '0.1.0', dataDir });
    const srcB = makeFakeDaemonRelease(join(base, 'src-b'), { version: '0.2.0', dataDir });
    const keeper = new KeeperSupervisor({ slotsDir, dataDir, seedDir: srcA, keeperVersion: '0.1.0', ...fastTimings({ probationMs: 60_000 }) });
    activeKeepers.push(keeper);
    await keeper.start();
    const resp = await new KeeperControlClient(keeper.socketPath).update({ source: srcB, wait: true });
    expect(resp.status?.state).toBe('probation');
    return { slotsDir, dataDir, keeper };
  }

  it('stopped by a signal: keeper-last.json says why before the drain and what it did last; the next keeper files it and cites it in the failed release', async () => {
    const { slotsDir, dataDir, keeper } = await onProbation();
    const during = readKeeperLast(slotsDir)!;
    expect(during).toMatchObject({ pid: process.pid, keeperVersion: '0.1.0', state: 'probation', activeSlot: 'b', pending: { slot: 'b', version: '0.2.0' } });
    expect(during.exit).toBeUndefined();
    expect(during.steps.map((s) => s.what)).toEqual(
      expect.arrayContaining([expect.stringMatching(/^update asked/), expect.stringMatching(/^staging /), 'state handing_over -> probation (active slot b)']),
    );

    await keeper.stop({ why: 'SIGTERM received' }); // what `aio host keep` does on SIGTERM
    const ended = readKeeperLast(slotsDir)!;
    expect(ended.exit?.why).toBe('SIGTERM received');
    expect(ended.pending?.version).toBe('0.2.0');
    expect(ended.steps.at(-2)?.what).toBe('stopping (SIGTERM received): the probation ends unfinished');
    expect(ended.steps.at(-1)?.what).toBe('stopped: serve child drained');

    const next = new KeeperSupervisor({ slotsDir, dataDir, keeperVersion: '0.1.1', ...fastTimings() });
    activeKeepers.push(next);
    await next.start();
    const st = next.getStatus();
    expect(st.activeSlot).toBe('a');
    const failed = st.failed.find((f) => f.version === '0.2.0');
    expect(failed?.reason).toBe('keeper_died_during_probation');
    expect(failed?.detail).toMatch(/^keeper pid \d+ v0\.1\.0 ended: SIGTERM received at \S+; last: stopped: serve child drained at /);
    expect(readKeeperState(slotsDir).failed.find((f) => f.version === '0.2.0')?.detail).toBe(failed?.detail);
    expect(st.previousKeeper).toBe(failed?.detail);
    expect(errors(HostSlotsStatusSchema, st)).toEqual([]);
    expect(readKeeperHistory(slotsDir).at(-1)?.exit?.why).toBe('SIGTERM received');
    const own = readKeeperLast(slotsDir)!;
    expect(own.keeperVersion).toBe('0.1.1');
    expect(own.exit).toBeUndefined();
    expect(own.steps.map((s) => s.what)).toEqual(
      expect.arrayContaining([expect.stringMatching(/^settled: start_steady on slot a \(v0\.2\.0 was on probation when the keeper before died: marked failed\)/)]),
    );
  });

  it('killed outright: no reason is left, but its last step is, and the next keeper says it ended without a word', async () => {
    const { slotsDir, dataDir, keeper } = await onProbation();
    // What a SIGKILL leaves: the record as of the last step, without `exit`.
    const asKilled = readFileSync(join(slotsDir, 'keeper-last.json'), 'utf8');
    await keeper.stop();
    writeFileSync(join(slotsDir, 'keeper-last.json'), asKilled);

    const next = new KeeperSupervisor({ slotsDir, dataDir, keeperVersion: '0.1.0', ...fastTimings() });
    activeKeepers.push(next);
    await next.start();
    const detail = next.getStatus().failed.find((f) => f.version === '0.2.0')?.detail;
    expect(detail).toMatch(/^keeper pid \d+ v0\.1\.0 ended without a word \(killed outright: SIGKILL, out of memory, or its pod or machine went away\); last: /);
  });

  it('a second keeper refused on the same slots dir leaves the running keeper\'s record alone', async () => {
    const { slotsDir, keeper } = await onProbation();
    const before = readFileSync(join(slotsDir, 'keeper-last.json'), 'utf8');
    const duplicate = new KeeperSupervisor({ slotsDir, ...fastTimings() });
    await expect(duplicate.start()).rejects.toMatchObject({ code: 'keeper_already_running' });
    expect(readFileSync(join(slotsDir, 'keeper-last.json'), 'utf8')).toBe(before);
    expect(existsSync(join(slotsDir, 'keeper-history.jsonl'))).toBe(false);
    await keeper.stop({ why: 'SIGTERM received' });
  });
});
