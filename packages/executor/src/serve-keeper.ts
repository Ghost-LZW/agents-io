import { timingSafeEqual } from 'node:crypto';
import { chmodSync, unlinkSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { resolve } from 'node:path';
import {
  computeOwnKeeperFingerprint,
  computeSlotKeeperFingerprint,
  keeperSocketPath,
  resolveReleaseRoot,
  type SlotProgramProfile,
} from '@agents-io/keeper';
import {
  KEEPER_PROTOCOL_VERSION,
  sessionFilesDir,
  type DaemonServingChannel,
  type DaemonToKeeperMsg,
  type HostSlotsStatus,
  type KeeperDrainReason,
  type KeeperToDaemonMsg,
} from '@agents-io/protocol';
import type { ExecLog } from './bindings.js';
import { loadConfig } from './config.js';
import { runExecutor, type RunOptions, type RunningExecutor } from './executor.js';
import { defaultSlotsDir, readExecutorVersion } from './paths.js';

/*
 * Two-slot keeper-controlled `aio exec run` lifecycle (docs/design/executor-update/README.md §2.4).
 *
 * Activated when `AIO_KEEPER_CONTROL=1` (spawned by `aio exec keep` with a Node IPC channel).
 * Supports:
 * - Prewarm phase (`AIO_PREWARM=1`): loads configured harness ESM modules and validates config with
 *   STRICTLY ZERO state locks, ZERO journal opens, ZERO socket binds, and ZERO host dials, then
 *   parks until `{ t: 'activate' }`.
 * - Activate / direct-boot phase: starts `runExecutor()`, emits `serving` with per-host channel
 *   status, serves `health` (with `connectedChannelKeys` for multi-host probation), `slots.sync`,
 *   `keeper.reloading` / `keeper.adopt`, and `drain`, and self-drains cleanly on IPC `disconnect`
 *   if the keeper dies.
 */

export const EXECUTOR_SLOT_PROFILE: SlotProgramProfile = {
  entryCandidates: ['packages/executor/dist/main.js', 'bin/aio-exec'],
  versionArgs: ['version', '--json'],
  checkArgs(opts) {
    const args = ['check'];
    if (opts.configPath) args.push('--config', opts.configPath);
    if (opts.stateDir) args.push('--state', opts.stateDir);
    args.push('--json');
    return args;
  },
  serveArgs(opts) {
    const args = ['run'];
    if (opts.stateDir) args.push('--state', opts.stateDir);
    if (opts.configPath) args.push('--config', opts.configPath);
    if (opts.daemonArgs) args.push(...opts.daemonArgs);
    return args;
  },
  keepArgs(originalKeepArgs) {
    return ['keep', ...originalKeepArgs];
  },
  fingerprintCompanions: {
    dist: [
      'packages/protocol/dist/slots.js',
      'packages/executor/dist/aio-link.js',
      'packages/executor/dist/keep.js',
      'packages/executor/dist/serve-keeper.js',
      'packages/executor/dist/paths.js',
      'packages/executor/dist/main.js',
    ],
    src: [
      'packages/protocol/src/slots.ts',
      'packages/executor/src/aio-link.ts',
      'packages/executor/src/keep.ts',
      'packages/executor/src/serve-keeper.ts',
      'packages/executor/src/paths.ts',
      'packages/executor/src/main.ts',
    ],
  },
  isExpectedProcess(_pid, cmdline, comm = '') {
    const firstArg = cmdline.trim().split(/\s+/)[0] ?? '';
    const pattern = /(?:^|\/)(?:node|nodejs|aio-exec|aio)(?:\b|$)/i;
    return pattern.test(comm) || pattern.test(firstArg);
  },
  defaultSchemaVersion: 1,
  defaultMinReaderVersion: 1,
  autoReloadKeeperAfterProbation: true,
  refuseDowngrade: true,
  commandHintPrefix: 'aio exec',
};

export interface ExecutorBuildInfo {
  version: string;
  schemaVersion: number;
  minReaderVersion: number;
  keeperProtocol: number;
  keeperFingerprint?: string;
}

export function getExecutorBuildInfo(env: NodeJS.ProcessEnv = process.env): ExecutorBuildInfo {
  const version = readExecutorVersion(env);
  const releaseRoot = resolveReleaseRoot({ env });
  const keeperFingerprint =
    (releaseRoot
      ? computeSlotKeeperFingerprint(releaseRoot, EXECUTOR_SLOT_PROFILE.fingerprintCompanions)
      : undefined) ??
    computeOwnKeeperFingerprint({
      companions: EXECUTOR_SLOT_PROFILE.fingerprintCompanions,
      env,
    });

  return {
    version,
    schemaVersion: EXECUTOR_SLOT_PROFILE.defaultSchemaVersion,
    minReaderVersion: EXECUTOR_SLOT_PROFILE.defaultMinReaderVersion,
    keeperProtocol: KEEPER_PROTOCOL_VERSION,
    ...(keeperFingerprint ? { keeperFingerprint } : {}),
  };
}

const MAX_ADOPT_LINE_BYTES = 1024 * 1024;

function tokenEquals(a: string, expected: Buffer): boolean {
  const actual = Buffer.from(a, 'utf8');
  return actual.length === expected.length && timingSafeEqual(actual, expected);
}

function sendNodeIpc(msg: DaemonToKeeperMsg): Promise<void> {
  return new Promise((resolvePromise) => {
    if (typeof process.send !== 'function' || !process.connected) {
      resolvePromise();
      return;
    }
    try {
      process.send(msg, undefined, undefined, () => resolvePromise());
    } catch {
      resolvePromise();
    }
  });
}

function sendSocketIpc(socket: Socket, msg: DaemonToKeeperMsg): Promise<void> {
  return new Promise((resolvePromise) => {
    if (socket.destroyed || !socket.writable) {
      resolvePromise();
      return;
    }
    try {
      socket.write(JSON.stringify(msg) + '\n', 'utf8', () => resolvePromise());
    } catch {
      resolvePromise();
    }
  });
}

function isKeeperMsg(raw: unknown): raw is KeeperToDaemonMsg {
  return typeof raw === 'object' && raw !== null && typeof (raw as { t?: unknown }).t === 'string';
}

async function measureEventLoopLagMs(): Promise<number> {
  const t0 = performance.now();
  await new Promise<void>((r) => setImmediate(r));
  return Math.max(0, Math.round((performance.now() - t0) * 100) / 100);
}

export interface ServeExecutorKeeperOptions {
  stateDir: string;
  configPath: string;
  log: ExecLog;
  env?: NodeJS.ProcessEnv;
  observe?: RunOptions['observe'];
}

/**
 * Run `aio exec run` under `aio exec keep` control (`AIO_KEEPER_CONTROL=1`).
 */
export async function serveUnderKeeper(opts: ServeExecutorKeeperOptions): Promise<number> {
  if (typeof process.send !== 'function') {
    throw new Error('AIO_KEEPER_CONTROL=1 requires a Node IPC channel (spawned by `aio exec keep`)');
  }

  const env = opts.env ?? process.env;
  const genRaw = Number(env.AIO_KEEPER_GEN);
  let gen = Number.isInteger(genRaw) && genRaw >= 1 ? genRaw : 1;
  const prewarmMode = env.AIO_PREWARM === '1';
  const info = getExecutorBuildInfo(env);
  const slotsDir = env.AIO_SLOTS_DIR?.trim()
    ? resolve(env.AIO_SLOTS_DIR.trim())
    : defaultSlotsDir(opts.stateDir);
  const keeperSock = keeperSocketPath(slotsDir);

  let exec: RunningExecutor | undefined;
  let latestSlotsStatus: HostSlotsStatus | undefined;
  const slotsListeners = new Set<(status: HostSlotsStatus) => void>();

  let activeAdoptSocket: Socket | null = null;
  let adoptServer: Server | null = null;
  let adoptSocketPath: string | null = null;
  let adoptTimer: NodeJS.Timeout | null = null;
  let adoptTokenBuf: Buffer | null = null;
  let awaitingAdopt = false;
  let servingStartedAt = 0;

  let draining = false;
  let drainPromise: Promise<void> | undefined;
  let pendingDrain: { reason: KeeperDrainReason; outboxDrainMs?: number; sendReleased: boolean } | undefined;
  let ipcDisconnected = false;

  let resolveActivate: (() => void) | undefined;
  let rejectActivate: ((err: Error) => void) | undefined;
  let activateReceived = false;

  const sendIpc = (msg: DaemonToKeeperMsg): Promise<void> => {
    if (activeAdoptSocket) {
      return sendSocketIpc(activeAdoptSocket, msg);
    }
    return sendNodeIpc(msg);
  };

  const cleanupAdoptServer = () => {
    awaitingAdopt = false;
    adoptTokenBuf = null;
    if (adoptTimer) {
      clearTimeout(adoptTimer);
      adoptTimer = null;
    }
    const srv = adoptServer;
    adoptServer = null;
    if (srv) {
      try {
        srv.close();
      } catch {
        // Ignore close errors.
      }
    }
    const sockPath = adoptSocketPath;
    adoptSocketPath = null;
    if (sockPath) {
      try {
        unlinkSync(sockPath);
      } catch {
        // Best-effort cleanup.
      }
    }
  };

  const buildChannels = (): DaemonServingChannel[] => {
    if (!exec) return [];
    return [...exec.dialers.entries()].map(([hostId, dialer]) => ({
      id: 'host',
      account: hostId,
      state:
        dialer.status === 'stopped'
          ? 'stopped'
          : dialer.status === 'live'
            ? 'running'
            : 'starting',
      connected: dialer.status === 'live',
    }));
  };

  const buildServingMsg = (handoverReadyMs: number): Extract<DaemonToKeeperMsg, { t: 'serving' }> => ({
    t: 'serving',
    gen,
    pid: process.pid,
    startedAt: servingStartedAt || Date.now(),
    dbMinReaderVersion: info.minReaderVersion,
    channels: buildChannels(),
    listeners: exec ? [exec.reachSocket] : [],
    handoverReadyMs,
    adoptSupported: true,
  });

  const performDrain = async (
    reason: KeeperDrainReason,
    _outboxDrainMs: number | undefined,
    sendReleased: boolean,
  ): Promise<void> => {
    if (drainPromise) return drainPromise;
    draining = true;
    cleanupAdoptServer();
    drainPromise = (async () => {
      const t0 = Date.now();
      let clean = true;
      const timedOut: string[] = [];
      const handover = reason === 'handover' || reason === 'rollback';
      if (exec) {
        try {
          await exec.stop({ handover });
        } catch (err) {
          clean = false;
          timedOut.push(`executor:${(err as Error).message}`);
        }
      }
      const channelsClosedAt = Date.now();
      const drainedMs = Math.max(0, channelsClosedAt - t0);

      if (sendReleased) {
        await sendIpc({
          t: 'released',
          gen,
          clean,
          ...(timedOut.length > 0 ? { timedOut } : {}),
          drainedMs,
          channelsClosedAt,
        });
      }
      process.exit(0);
    })();
    return drainPromise;
  };

  const armHardExitWatchdog = (ms = 15_000) => {
    const timer = setTimeout(() => {
      process.exit(1);
    }, ms);
    timer.unref();
  };

  const handleMessage = async (msg: KeeperToDaemonMsg): Promise<void> => {
    switch (msg.t) {
      case 'activate': {
        activateReceived = true;
        resolveActivate?.();
        break;
      }
      case 'slots.sync': {
        latestSlotsStatus = msg.status;
        for (const fn of [...slotsListeners]) {
          try {
            fn(msg.status);
          } catch {
            // Listener error must not disrupt keeper IPC loop.
          }
        }
        break;
      }
      case 'health': {
        if (!exec || draining) {
          await sendIpc({
            t: 'healthy',
            id: msg.id,
            ok: false,
            reason: draining ? 'executor draining' : 'executor not active',
            eventLoopLagMs: 0,
            sqliteOk: true,
            channelsFailed: 0,
            channelsDisconnected: 0,
            channelsTotal: 0,
            tenantsFailed: 0,
          });
          return;
        }
        try {
          const eventLoopLagMs = await measureEventLoopLagMs();
          const connectedChannelKeys = [...exec.dialers.entries()]
            .filter(([, dialer]) => dialer.status === 'live')
            .map(([hostId]) => `host:${hostId}`);
          const channelsTotal = exec.dialers.size;
          const channelsDisconnected = Math.max(0, channelsTotal - connectedChannelKeys.length);
          await sendIpc({
            t: 'healthy',
            id: msg.id,
            ok: true,
            eventLoopLagMs,
            sqliteOk: true,
            channelsFailed: 0,
            channelsDisconnected,
            channelsTotal,
            tenantsFailed: 0,
            connectedChannelKeys,
          });
        } catch (err) {
          await sendIpc({
            t: 'healthy',
            id: msg.id,
            ok: false,
            reason: `health probe error: ${(err as Error).message}`,
            eventLoopLagMs: 0,
            sqliteOk: true,
            channelsFailed: 0,
            channelsDisconnected: 0,
            channelsTotal: 0,
            tenantsFailed: 0,
          });
        }
        break;
      }
      case 'backup': {
        await sendIpc({ t: 'backup.done', id: msg.id, ok: true, files: [] });
        break;
      }
      case 'keeper.reloading': {
        if (!exec || draining) {
          await sendIpc({
            t: 'keeper.reload_ready',
            id: msg.id,
            ok: false,
            error: draining ? 'executor draining' : 'executor not active',
          });
          return;
        }
        cleanupAdoptServer();
        try {
          unlinkSync(msg.socketPath);
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
            await sendIpc({
              t: 'keeper.reload_ready',
              id: msg.id,
              ok: false,
              error: `failed to clear stale adopt socket: ${(err as Error).message}`,
            });
            return;
          }
        }

        const expectedToken = Buffer.from(msg.token, 'utf8');
        const server = createServer((sock) => {
          let buf = '';
          let handshaked = false;
          const hsTimer = setTimeout(() => {
            if (!handshaked && !sock.destroyed) sock.destroy();
          }, 5_000);
          hsTimer.unref?.();

          sock.on('error', () => {
            // Handled by 'close'.
          });

          const dispatchBufferedLines = () => {
            let nl: number;
            while ((nl = buf.indexOf('\n')) >= 0) {
              const line = buf.slice(0, nl).trim();
              buf = buf.slice(nl + 1);
              if (!line) continue;
              let parsed: unknown;
              try {
                parsed = JSON.parse(line);
              } catch {
                if (!handshaked) {
                  clearTimeout(hsTimer);
                  sock.destroy();
                  return;
                }
                continue;
              }
              if (!handshaked) {
                if (
                  !awaitingAdopt ||
                  draining ||
                  !exec ||
                  !adoptTokenBuf ||
                  !isKeeperMsg(parsed) ||
                  parsed.t !== 'keeper.adopt' ||
                  typeof parsed.token !== 'string' ||
                  !tokenEquals(parsed.token, adoptTokenBuf) ||
                  typeof parsed.gen !== 'number' ||
                  !Number.isInteger(parsed.gen) ||
                  parsed.gen < 1
                ) {
                  clearTimeout(hsTimer);
                  sock.destroy();
                  return;
                }
                handshaked = true;
                clearTimeout(hsTimer);
                const prevSock = activeAdoptSocket;
                cleanupAdoptServer();
                gen = parsed.gen;
                activeAdoptSocket = sock;
                if (prevSock && !prevSock.destroyed) {
                  prevSock.destroy();
                }
                sock.once('close', () => {
                  if (activeAdoptSocket === sock) {
                    activeAdoptSocket = null;
                    onKeeperDisconnect();
                  }
                });
                sock.once('end', () => {
                  if (!sock.destroyed) sock.destroy();
                });
                void sendSocketIpc(sock, buildServingMsg(0)).catch(() => {
                  if (!sock.destroyed) sock.destroy();
                });
              } else if (isKeeperMsg(parsed)) {
                void handleMessage(parsed);
              }
            }
          };

          sock.on('data', (chunk: Buffer) => {
            buf += chunk.toString('utf8');
            if (Buffer.byteLength(buf, 'utf8') > MAX_ADOPT_LINE_BYTES) {
              clearTimeout(hsTimer);
              sock.destroy();
              return;
            }
            dispatchBufferedLines();
          });
        });

        try {
          await new Promise<void>((res, rej) => {
            server.once('error', rej);
            server.listen(msg.socketPath, () => {
              server.removeListener('error', rej);
              res();
            });
          });
          try {
            chmodSync(msg.socketPath, 0o600);
          } catch {
            // Ignore on unsupported filesystems.
          }
        } catch (err) {
          try {
            server.close();
          } catch {
            // ignore
          }
          await sendIpc({
            t: 'keeper.reload_ready',
            id: msg.id,
            ok: false,
            error: `failed to bind adopt socket: ${(err as Error).message}`,
          });
          return;
        }

        adoptServer = server;
        adoptSocketPath = msg.socketPath;
        adoptTokenBuf = expectedToken;
        awaitingAdopt = true;
        adoptTimer = setTimeout(() => {
          if (!awaitingAdopt) return;
          cleanupAdoptServer();
          onKeeperDisconnect();
        }, Math.max(1_000, msg.graceMs));

        await sendIpc({ t: 'keeper.reload_ready', id: msg.id, ok: true });
        break;
      }
      case 'drain': {
        if (!exec && prewarmMode && !activateReceived) {
          await performDrain(msg.reason, msg.outboxDrainMs, true);
          return;
        }
        if (!exec) {
          pendingDrain = { reason: msg.reason, outboxDrainMs: msg.outboxDrainMs, sendReleased: true };
          startupAbort.abort();
          return;
        }
        await performDrain(msg.reason, msg.outboxDrainMs, true);
        break;
      }
    }
  };

  process.on('message', (raw: unknown) => {
    if (!isKeeperMsg(raw)) return;
    void handleMessage(raw);
  });

  const startupAbort = new AbortController();

  const onKeeperDisconnect = () => {
    if (awaitingAdopt) return;
    ipcDisconnected = true;
    armHardExitWatchdog(15_000);
    if (draining) return;
    if (prewarmMode && !activateReceived && !exec) {
      rejectActivate?.(new Error('keeper disconnected during prewarm'));
      process.exit(0);
    }
    if (!exec) {
      pendingDrain ??= { reason: 'shutdown', outboxDrainMs: 2_000, sendReleased: false };
      startupAbort.abort();
      return;
    }
    void performDrain('shutdown', 2_000, false);
  };

  process.on('disconnect', () => {
    if (activeAdoptSocket) return;
    onKeeperDisconnect();
  });

  const onSignal = () => {
    if (draining) return;
    armHardExitWatchdog(15_000);
    if (!exec && prewarmMode && !activateReceived) {
      process.exit(0);
    }
    if (!exec) {
      pendingDrain ??= { reason: 'shutdown', outboxDrainMs: 2_000, sendReleased: false };
      startupAbort.abort();
      return;
    }
    void performDrain('shutdown', 2_000, false);
  };
  process.on('SIGTERM', onSignal);
  process.on('SIGINT', onSignal);

  // ---- Phase 1: Optional Prewarm (strictly side-effect-free) --------------
  if (prewarmMode) {
    try {
      const prewarmConfig = await loadConfig(opts.configPath, env, {
        sessionFiles: sessionFilesDir(opts.stateDir),
        stateDir: opts.stateDir,
      });
      await sendIpc({
        t: 'prewarmed',
        gen,
        version: info.version,
        protocol: KEEPER_PROTOCOL_VERSION,
        schemaVersion: info.schemaVersion,
        minReaderVersion: info.minReaderVersion,
        dataDir: opts.stateDir,
        logPath: opts.configPath,
        tenants: Object.keys(prewarmConfig.hosts),
      });
    } catch (err) {
      opts.log('fatal', `prewarm failed: ${(err as Error).message}`);
      await sendIpc({
        t: 'fatal',
        gen,
        stage: 'prewarm',
        message: (err as Error).message,
      });
      return 1;
    }

    if (ipcDisconnected) return 0;

    if (!activateReceived) {
      try {
        await new Promise<void>((res, rej) => {
          resolveActivate = res;
          rejectActivate = rej;
          if (activateReceived) res();
        });
      } catch {
        return 0;
      }
    }
  }

  // ---- Phase 2: Activate (or Direct Boot) ---------------------------------
  const activateStart = Date.now();
  await sendIpc({
    t: 'starting',
    gen,
    pid: process.pid,
    stage: 'starting',
  });
  let lastStartupIpcAt = 0;
  let lastStartupStage: string | null = null;
  try {
    exec = await runExecutor({
      stateDir: opts.stateDir,
      configPath: opts.configPath,
      log: opts.log,
      signal: startupAbort.signal,
      onStartupProgress: (p) => {
        if (startupAbort.signal.aborted || draining) return;
        const now = Date.now();
        if (p.stage === lastStartupStage && now - lastStartupIpcAt < 200) return;
        lastStartupStage = p.stage;
        lastStartupIpcAt = now;
        void sendIpc({
          t: 'starting',
          gen,
          pid: process.pid,
          stage: p.stage,
          ...(p.bytesDone !== undefined ? { bytesDone: p.bytesDone } : {}),
          ...(p.bytesTotal !== undefined ? { bytesTotal: p.bytesTotal } : {}),
          ...(p.records !== undefined ? { records: p.records } : {}),
          ...(p.segmentsDone !== undefined ? { segmentsDone: p.segmentsDone } : {}),
          ...(p.segmentsTotal !== undefined ? { segmentsTotal: p.segmentsTotal } : {}),
          ...(p.message !== undefined ? { message: p.message } : {}),
        });
      },
      ...(opts.observe ? { observe: opts.observe } : {}),
      keeper: {
        slotsDir,
        socketPath: keeperSock,
        status: () => latestSlotsStatus,
        subscribeStatus: (fn) => {
          slotsListeners.add(fn);
          return () => slotsListeners.delete(fn);
        },
      },
    });

    const drainNow = pendingDrain;
    if (drainNow) {
      await performDrain(drainNow.reason, drainNow.outboxDrainMs, drainNow.sendReleased);
      return 0;
    }

    servingStartedAt = Date.now();
    await sendIpc(buildServingMsg(Math.max(0, servingStartedAt - activateStart)));
    opts.log('info', `serving (keeper slot ${env.AIO_SLOT ?? '?'} v${info.version}) hosts=${[...exec.dialers.keys()].join(',')}`);

    await new Promise<void>(() => {
      // Event loop kept alive by Dialer / ReachServer / IPC channel until drain/exit.
    });
    return 0;
  } catch (err) {
    if (startupAbort.signal.aborted || (err instanceof Error && err.name === 'AbortError')) {
      const drainNow = pendingDrain;
      if (drainNow?.sendReleased) {
        await sendIpc({
          t: 'released',
          gen,
          clean: true,
          drainedMs: 0,
          channelsClosedAt: Date.now(),
        });
      }
      return 0;
    }
    opts.log('fatal', `activate failed: ${(err as Error).message}`);
    if (exec) await exec.stop().catch(() => undefined);
    await sendIpc({
      t: 'fatal',
      gen,
      stage: 'activate',
      message: (err as Error).message,
    });
    return 1;
  }
}
