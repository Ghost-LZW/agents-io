import { timingSafeEqual } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, unlinkSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { dirname, join, resolve } from 'node:path';
import { computeOwnKeeperFingerprint, computeSlotKeeperFingerprint } from '@agents-io/keeper';
import {
  ConfigError,
  TokenError,
  checkHarnessModule,
  loadOrCreateTokenFile,
  testHooksFromEnv,
  tokenPath,
  type GatewayStopOptions,
  type LoadOptions,
  type ModuleLaunch,
} from '@agents-io/kernel';
import {
  KEEPER_PROTOCOL_VERSION,
  PROTOCOL_VERSION,
  type DaemonToKeeperMsg,
  type HostSlotsStatus,
  type KeeperDrainReason,
  type KeeperToDaemonMsg,
  type ReplayProgress,
} from '@agents-io/protocol';
import { MIN_READER_VERSION, SCHEMA_VERSION } from '@agents-io/session';
import { Gateway, loadConfig, loadConfigModules, type Config } from './defaults.js';
import { DAEMON_REPO_ROOT, readReleaseVersion, resolveReleaseRoot } from './release.js';
import { serveSkillHint } from './skill-cmd.js';
import { Tenants, type TenantsHealthProbe } from './tenants.js';

export { readReleaseVersion, resolveReleaseRoot };

/*
 * Two-slot keeper-controlled `aio serve` lifecycle (docs/design/two-slot/README.md §2.2, §2.3;
 * INVARIANTS TS-1..TS-4, TS-6..TS-8, TS-10).
 *
 * Activated when `AIO_KEEPER_CONTROL=1` (spawned by `aio host keep` with a Node IPC channel).
 * Supports:
 * - Prewarm phase (`AIO_PREWARM=1`): loads ESM modules and validates host + tenant configs with
 *   STRICTLY ZERO SQLite opens, ZERO channel connects, ZERO socket binds, and ZERO harness probes,
 *   then parks until `{ t: 'activate' }`.
 * - Activate / direct-boot phase: re-reads live config & tenants, auto-provisions stable
 *   `<dataDir>/run/host.token`, starts `Gateway` + `Tenants`, emits `serving` before any async
 *   harness probe, serves `health`, `backup`, `slots.sync`, and `drain`, and self-drains cleanly
 *   on IPC `disconnect` if the keeper dies (`TS-8`).
 */

export interface DaemonBuildInfo {
  version: string;
  protocolVersion: number;
  schemaVersion: number;
  minReaderVersion: number;
  keeperProtocol: number;
  keeperFingerprint?: string;
  schemaOverridden: boolean;
}

export interface ServeOverrides {
  dataDir?: string;
  socket?: string;
  console?: boolean;
  listen?: string;
}

export interface ServeKeeperOptions {
  loadOpts: LoadOptions;
  tokenFile?: string;
  overrides?: ServeOverrides;
}

let cachedPkgVersion: string | undefined;

function readPackageVersion(): string {
  if (cachedPkgVersion !== undefined) return cachedPkgVersion;
  try {
    const raw = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version?: unknown };
    cachedPkgVersion = typeof raw.version === 'string' && raw.version.length > 0 ? raw.version : '0.1.0';
  } catch {
    cachedPkgVersion = '0.1.0';
  }
  return cachedPkgVersion;
}

function parsePositiveIntEnv(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === '') return undefined;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 ? n : undefined;
}

/**
 * Resolve binary version & schema metadata.
 * Reads `<releaseRoot>/release.json` `"version"` when present, otherwise `package.json` version,
 * alongside `SCHEMA_VERSION` / `MIN_READER_VERSION`.
 * Test overrides (`AIO_TEST_SLOT_VERSION`, `AIO_TEST_SCHEMA_VERSION`, `AIO_TEST_MIN_READER_VERSION`)
 * are honored ONLY when `AIO_TEST_HOOKS=1` (matching SE-6).
 */
export function getDaemonBuildInfo(env: NodeJS.ProcessEnv = process.env): DaemonBuildInfo {
  const testHooks = testHooksFromEnv(env);
  const vOverride = testHooks ? env.AIO_TEST_SLOT_VERSION?.trim() : undefined;
  let version = vOverride || readReleaseVersion(env) || readPackageVersion();
  let schemaVersion: number = SCHEMA_VERSION;
  let minReaderVersion: number = MIN_READER_VERSION;
  let schemaOverridden = false;

  if (testHooks) {
    const sOverride = parsePositiveIntEnv(env.AIO_TEST_SCHEMA_VERSION);
    const mOverride = parsePositiveIntEnv(env.AIO_TEST_MIN_READER_VERSION);
    if (sOverride !== undefined) {
      schemaVersion = sOverride;
      schemaOverridden = true;
    }
    if (mOverride !== undefined) {
      minReaderVersion = mOverride;
      schemaOverridden = true;
    }
  }

  const fpOverride = testHooks ? env.AIO_TEST_KEEPER_FINGERPRINT?.trim() : undefined;
  const releaseRoot = resolveReleaseRoot(env);
  const keeperFingerprint =
    fpOverride ||
    (releaseRoot ? computeSlotKeeperFingerprint(releaseRoot) : undefined) ||
    computeOwnKeeperFingerprint({ ownRoot: DAEMON_REPO_ROOT });

  return {
    version,
    protocolVersion: PROTOCOL_VERSION,
    schemaVersion,
    minReaderVersion,
    keeperProtocol: KEEPER_PROTOCOL_VERSION,
    ...(keeperFingerprint ? { keeperFingerprint } : {}),
    schemaOverridden,
  };
}

/** Parse a `host:port` listen string for `--listen`. */
function parseHostPort(spec: string): { host: string; port: number } {
  const trimmed = spec.trim();
  const bracket = /^\[([^\]]+)\]:(\d+)$/.exec(trimmed);
  if (bracket) {
    const port = Number(bracket[2]);
    if (!Number.isInteger(port) || port < 0 || port > 65535) throw new ConfigError(`--listen: invalid port in ${spec}`);
    return { host: bracket[1]!, port };
  }
  const colon = trimmed.lastIndexOf(':');
  if (colon <= 0) throw new ConfigError(`--listen: expected host:port (got ${JSON.stringify(spec)})`);
  const host = trimmed.slice(0, colon);
  const port = Number(trimmed.slice(colon + 1));
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw new ConfigError(`--listen: invalid port in ${spec}`);
  return { host, port };
}

/** Apply CLI runtime overrides (`--data-dir`, `--socket`, `--console`, `--listen`) to a resolved config. */
export function applyServeOverrides(c: Config, overrides?: ServeOverrides): Config {
  if (!overrides) return c;
  let next: Config = c;

  if (overrides.dataDir) {
    const prevDataDir = resolve(next.dataDir);
    const newDataDir = resolve(overrides.dataDir);
    const defaultLogPath = join(prevDataDir, 'log.sqlite');
    const defaultSocketPath = join(prevDataDir, 'run', 'aio.sock');
    const logPath = resolve(next.logPath) === defaultLogPath ? join(newDataDir, 'log.sqlite') : next.logPath;
    const socketPath = resolve(next.socketPath) === defaultSocketPath ? join(newDataDir, 'run', 'aio.sock') : next.socketPath;
    next = { ...next, dataDir: newDataDir, logPath, socketPath };
  }

  if (overrides.socket) {
    next = { ...next, socketPath: resolve(overrides.socket) };
  }

  if (overrides.console === true || overrides.listen !== undefined) {
    const listen = overrides.listen ? parseHostPort(overrides.listen) : undefined;
    next = {
      ...next,
      console: {
        ...next.console,
        enabled: true,
        ...(listen ? { host: listen.host, port: listen.port } : {}),
      },
    };
  }

  return next;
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

/** Retain the `keep` newest backup directories under `<dataDir>/backups/`, never deleting `justCreated`. */
function pruneBackups(dataDir: string, keep: number, justCreated?: string): void {
  const backupsRoot = join(dataDir, 'backups');
  let entries: string[];
  try {
    entries = readdirSync(backupsRoot);
  } catch {
    return;
  }
  const keepPath = justCreated ? resolve(justCreated) : undefined;
  const dirs: Array<{ path: string; name: string; mtimeMs: number }> = [];
  for (const name of entries) {
    const full = join(backupsRoot, name);
    try {
      const st = statSync(full);
      if (st.isDirectory()) dirs.push({ path: resolve(full), name, mtimeMs: st.mtimeMs });
    } catch {
      // Ignore vanished entries.
    }
  }
  dirs.sort((a, b) => (b.mtimeMs !== a.mtimeMs ? b.mtimeMs - a.mtimeMs : b.name.localeCompare(a.name)));
  for (let i = keep; i < dirs.length; i++) {
    const item = dirs[i]!;
    if (keepPath && item.path === keepPath) continue;
    try {
      rmSync(item.path, { recursive: true, force: true });
    } catch {
      // Best-effort pruning.
    }
  }
}

/** Auto-provision a stable `<dataDir>/run/host.token` (`0600`) when no explicit token file is configured. */
function resolveKeeperTokenFile(c: Config, explicitTokenFile?: string): string {
  const configured = explicitTokenFile ? resolve(explicitTokenFile) : c.host?.tokenFile;
  if (configured) return configured;

  const runDir = join(c.dataDir, 'run');
  mkdirSync(runDir, { recursive: true, mode: 0o700 });
  const sockToken = resolve(tokenPath(c.socketPath));
  let candidate = join(runDir, 'host.token');
  if (resolve(candidate) === sockToken) {
    candidate = join(runDir, 'keeper-host.token');
  }
  loadOrCreateTokenFile(candidate);
  return candidate;
}

/**
 * Run `aio serve` under `aio host keep` control (`AIO_KEEPER_CONTROL=1`).
 */
export async function serveUnderKeeper(opts: ServeKeeperOptions): Promise<number> {
  if (typeof process.send !== 'function') {
    throw new ConfigError('AIO_KEEPER_CONTROL=1 requires a Node IPC channel (spawned by `aio host keep`)');
  }

  const genRaw = Number(process.env.AIO_KEEPER_GEN);
  let gen = Number.isInteger(genRaw) && genRaw >= 1 ? genRaw : 1;
  const prewarmMode = process.env.AIO_PREWARM === '1';
  const testHooks = testHooksFromEnv(process.env);
  const info = getDaemonBuildInfo(process.env);

  let gw: Gateway | undefined;
  let tenants: Tenants | undefined;
  let activeConfig: Config | undefined;
  let latestSlotsStatus: HostSlotsStatus | undefined;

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

  const buildServingMsg = async (handoverReadyMs: number): Promise<Extract<DaemonToKeeperMsg, { t: 'serving' }>> => {
    const probe = await gw!.healthProbe();
    const listeners: string[] = [activeConfig!.socketPath];
    if (gw!.console) listeners.push(gw!.console.url);
    if (tenants) {
      for (const u of tenants.muxListeners()) {
        if (!listeners.includes(u)) listeners.push(u);
      }
      for (const w of tenants.refusedAccountWarnings()) {
        console.error(`[aio] warn: ${w}`);
      }
    }
    const tenantChannels = tenants ? await tenants.servingChannels() : [];
    return {
      t: 'serving',
      gen,
      pid: process.pid,
      startedAt: servingStartedAt || Date.now(),
      dbMinReaderVersion: gw!.dbMinReaderVersion,
      channels: [
        ...probe.channels.map((ch) => ({
          id: ch.id,
          account: ch.account,
          state: ch.state,
          connected: ch.connected,
          ...(ch.error !== undefined ? { error: ch.error } : {}),
        })),
        ...tenantChannels,
      ],
      listeners,
      handoverReadyMs,
      adoptSupported: true,
      ...(probe.configFollow ? { configFollow: probe.configFollow } : {}),
    };
  };

  const performDrain = async (
    reason: KeeperDrainReason,
    outboxDrainMs: number | undefined,
    sendReleased: boolean,
  ): Promise<void> => {
    if (drainPromise) return drainPromise;
    draining = true;
    cleanupAdoptServer();
    drainPromise = (async () => {
      const t0 = Date.now();
      const stopOpts: GatewayStopOptions = {
        handover: true,
        ...(outboxDrainMs !== undefined ? { outboxDrainMs } : { outboxDrainMs: 2_000 }),
      };

      const [tenantRes, gwRes] = await Promise.all([
        tenants
          ? tenants.stopAll(stopOpts).catch((e: Error) => ({
              clean: false,
              timedOut: [`tenants:${e.message}`],
              channelsClosedAt: Date.now() as number | undefined,
            }))
          : Promise.resolve({ clean: true, timedOut: [] as string[], channelsClosedAt: undefined as number | undefined }),
        gw
          ? gw.stop(stopOpts).catch((e: Error) => ({
              clean: false,
              timedOut: [`gateway:${e.message}`],
              channelsClosedAt: Date.now() as number | undefined,
            }))
          : Promise.resolve({ clean: true, timedOut: [] as string[], channelsClosedAt: undefined as number | undefined }),
      ]);
      if (tenants) {
        await tenants.closeListeners().catch((e: Error) => {
          console.error(`[aio] warn: closeListeners failed during drain: ${e.message}`);
        });
      }

      const timedOut = [...tenantRes.timedOut, ...gwRes.timedOut];
      const clean = tenantRes.clean && gwRes.clean && timedOut.length === 0;
      const drainedMs = Math.max(0, Date.now() - t0);
      const closedTimes = [gwRes.channelsClosedAt, tenantRes.channelsClosedAt].filter(
        (t): t is number => t !== undefined,
      );
      const channelsClosedAt = closedTimes.length > 0 ? Math.max(...closedTimes) : undefined;

      if (sendReleased) {
        await sendIpc({
          t: 'released',
          gen,
          clean,
          ...(timedOut.length > 0 ? { timedOut } : {}),
          drainedMs,
          ...(channelsClosedAt !== undefined ? { channelsClosedAt } : {}),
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
        gw?.updateSlotsStatus(msg.status);
        break;
      }
      case 'health': {
        if (!gw || draining) {
          await sendIpc({
            t: 'healthy',
            id: msg.id,
            ok: false,
            reason: draining ? 'daemon draining' : 'gateway not active',
            eventLoopLagMs: 0,
            sqliteOk: false,
            channelsFailed: 0,
            channelsDisconnected: 0,
            channelsTotal: 0,
            tenantsFailed: 0,
          });
          return;
        }
        try {
          const [gwProbe, tenantProbe] = await Promise.all([
            gw.healthProbe(),
            tenants
              ? tenants.healthProbe()
              : Promise.resolve({ tenantsFailed: 0, tenants: [], channels: [], muxesOk: true } as TenantsHealthProbe),
          ]);
          const tenantsFailed = tenantProbe.tenantsFailed;
          const tenantChannels = tenants?.enabled() ? tenantProbe.channels : [];
          const ok = gwProbe.ok && tenantsFailed === 0 && tenantProbe.muxesOk;
          const reason =
            gwProbe.reason ??
            tenantProbe.muxError ??
            (tenantsFailed > 0
              ? `${tenantsFailed} tenant(s) unhealthy: ${tenantProbe.tenants
                  .filter((t) => !t.ok)
                  .map((t) => `${t.name}(${t.error ?? t.state})`)
                  .join(', ')}`
              : undefined);
          const tenantFailed = tenantChannels.filter((c) => c.state === 'failed').length;
          const tenantDisconnected = tenantChannels.filter((c) => c.state !== 'stopped' && !c.connected).length;
          const connectedChannelKeys = tenants?.enabled()
            ? [
                ...gwProbe.channels.filter((c) => c.connected).map((c) => `${c.id}:${c.account}`),
                ...tenantChannels.filter((c) => c.connected).map((c) => (c.tenant ? `${c.tenant}:${c.id}:${c.account}` : `${c.id}:${c.account}`)),
              ]
            : undefined;
          const maxEventLoopDelayMs =
            tenantProbe.maxEventLoopDelayMs !== undefined
              ? Math.max(gwProbe.maxEventLoopDelayMs ?? 0, tenantProbe.maxEventLoopDelayMs)
              : gwProbe.maxEventLoopDelayMs;
          const replay: ReplayProgress | undefined =
            gwProbe.replay && tenantProbe.replay
              ? {
                  eventsApplied: gwProbe.replay.eventsApplied + tenantProbe.replay.eventsApplied,
                  queuedEvents: gwProbe.replay.queuedEvents + tenantProbe.replay.queuedEvents,
                  unackedBytes: gwProbe.replay.unackedBytes + tenantProbe.replay.unackedBytes,
                }
              : (gwProbe.replay ?? tenantProbe.replay);
          await sendIpc({
            t: 'healthy',
            id: msg.id,
            ok,
            ...(reason !== undefined ? { reason } : {}),
            eventLoopLagMs: gwProbe.eventLoopLagMs,
            ...(maxEventLoopDelayMs !== undefined ? { maxEventLoopDelayMs } : {}),
            ...(replay !== undefined ? { replay } : {}),
            sqliteOk: gwProbe.sqliteOk,
            channelsFailed: gwProbe.channelsFailed + tenantFailed,
            channelsDisconnected: gwProbe.channelsDisconnected + tenantDisconnected,
            channelsTotal: gwProbe.channelsTotal + tenantChannels.length,
            tenantsFailed,
            ...(connectedChannelKeys !== undefined ? { connectedChannelKeys } : {}),
            ...(gwProbe.configFollow ? { configFollow: gwProbe.configFollow } : {}),
          });
        } catch (err) {
          await sendIpc({
            t: 'healthy',
            id: msg.id,
            ok: false,
            reason: `health probe error: ${(err as Error).message}`,
            eventLoopLagMs: 0,
            sqliteOk: false,
            channelsFailed: 0,
            channelsDisconnected: 0,
            channelsTotal: 0,
            tenantsFailed: 0,
          });
        }
        break;
      }
      case 'backup': {
        if (!gw || !activeConfig) {
          await sendIpc({ t: 'backup.done', id: msg.id, ok: false, error: 'gateway not active' });
          return;
        }
        try {
          const hostFiles = gw.backupTo(msg.destDir);
          const tenantFiles = tenants ? await tenants.backupAll(msg.destDir) : [];
          pruneBackups(activeConfig.dataDir, 3, msg.destDir);
          await sendIpc({
            t: 'backup.done',
            id: msg.id,
            ok: true,
            files: [...hostFiles, ...tenantFiles],
          });
        } catch (err) {
          await sendIpc({
            t: 'backup.done',
            id: msg.id,
            ok: false,
            error: (err as Error).message,
          });
        }
        break;
      }
      case 'keeper.reloading': {
        if (!gw || draining) {
          await sendIpc({
            t: 'keeper.reload_ready',
            id: msg.id,
            ok: false,
            error: draining ? 'daemon draining' : 'gateway not active',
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
                  !gw ||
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
                void buildServingMsg(0)
                  .then((servingMsg) => sendSocketIpc(sock, servingMsg))
                  .catch(() => {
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
        if (!gw && prewarmMode && !activateReceived) {
          // Still parked in prewarm: nothing opened, exit immediately.
          await performDrain(msg.reason, msg.outboxDrainMs, true);
          return;
        }
        if (!gw) {
          // Drain arrived mid-activate: defer until Gateway finishes starting.
          pendingDrain = { reason: msg.reason, outboxDrainMs: msg.outboxDrainMs, sendReleased: true };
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

  // TS-8: Orphan self-drain on keeper death (skipped only while awaiting planned `keeper-reload`
  // adoption, which is itself guarded by the hard `adoptTimer` deadline).
  const onKeeperDisconnect = () => {
    if (awaitingAdopt) return;
    ipcDisconnected = true;
    armHardExitWatchdog(15_000);
    if (draining) return;
    if (prewarmMode && !activateReceived && !gw) {
      rejectActivate?.(new Error('keeper disconnected during prewarm'));
      process.exit(0);
    }
    if (!gw) {
      pendingDrain = { reason: 'shutdown', outboxDrainMs: 2_000, sendReleased: false };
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
    if (!gw && prewarmMode && !activateReceived) {
      process.exit(0);
    }
    if (!gw) {
      pendingDrain = { reason: 'shutdown', outboxDrainMs: 2_000, sendReleased: false };
      return;
    }
    void performDrain('shutdown', 2_000, false);
  };
  process.on('SIGTERM', onSignal);
  process.on('SIGINT', onSignal);

  // ---- Phase 1: Optional Prewarm (strictly side-effect-free) --------------
  if (prewarmMode) {
    try {
      const registries = await loadConfigModules(opts.loadOpts);
      const prewarmConfig = applyServeOverrides(loadConfig({ ...opts.loadOpts, ...registries }), opts.overrides);
      for (const [name, inst] of Object.entries(prewarmConfig.harnesses)) {
        if (inst.kind === 'module' && !inst.unavailable) {
          await checkHarnessModule({ name, module: inst.launch as ModuleLaunch });
        }
      }
      const prewarmTenants = new Tenants({
        configPath: prewarmConfig.source!.path,
        registries,
        readOnly: true,
        ...(testHooks ? { testHooks: true } : {}),
      });
      const prep = await prewarmTenants.prepareAll();
      if (prep.failed.length > 0) {
        throw new ConfigError(
          `tenant config validation failed: ${prep.failed.map((f) => `${f.name}: ${f.error}`).join('; ')}`,
        );
      }

      await sendIpc({
        t: 'prewarmed',
        gen,
        version: info.version,
        protocol: KEEPER_PROTOCOL_VERSION,
        schemaVersion: info.schemaVersion,
        minReaderVersion: info.minReaderVersion,
        dataDir: prewarmConfig.dataDir,
        logPath: prewarmConfig.logPath,
        tenants: prep.tenants,
      });
    } catch (err) {
      console.error(`[aio] fatal (prewarm): ${(err as Error).message}`);
      await sendIpc({
        t: 'fatal',
        gen,
        stage: 'prewarm',
        message: (err as Error).message,
      });
      return 1;
    }

    if (ipcDisconnected) return 0;

    // Park until `{ t: 'activate' }` arrives.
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
  try {
    // Re-read and re-resolve live config and tenant configs so edits made during prewarm are never lost.
    const registries = await loadConfigModules(opts.loadOpts);
    const c = applyServeOverrides(loadConfig({ ...opts.loadOpts, ...registries }), opts.overrides);
    activeConfig = c;

    // Auto-provision stable `<dataDir>/run/host.token` (`0600`) when not configured by operator.
    const effectiveTokenFile = resolveKeeperTokenFile(c, opts.tokenFile);

    const tenantSup = new Tenants({
      configPath: c.source!.path,
      registries,
      ...(testHooks ? { testHooks: true } : {}),
    });
    tenants = tenantSup;
    await tenantSup.startListeners(c);

    let startedGw: Gateway;
    try {
      const http = tenantSup.httpFor('', true);
      const releaseRoot =
        resolveReleaseRoot() ??
        (existsSync(join(DAEMON_REPO_ROOT, 'packages', 'daemon', 'package.json')) ? DAEMON_REPO_ROOT : undefined);
      startedGw = await Gateway.start({
        config: c,
        ...registries,
        console: c.console.enabled,
        tokenFile: effectiveTokenFile,
        ...(testHooks ? { testHooks: true } : {}),
        ...(info.schemaOverridden
          ? { schemaVersion: info.schemaVersion, minReaderVersion: info.minReaderVersion }
          : {}),
        slotsStatus: () => latestSlotsStatus,
        release: {
          version: info.version,
          ...(releaseRoot ? { root: releaseRoot } : {}),
          dataDir: c.dataDir,
        },
        logger: (level, msg) => console.error(`[aio] ${level}: ${msg}`),
        claimAccounts: tenantSup.claimFor(''),
        tenantFrames: tenantSup,
        ...(http ? { http } : {}),
      });
    } catch (e) {
      if (e instanceof TokenError) throw new ConfigError(e.message);
      throw e;
    }
    gw = startedGw;
    gw.onConfigFollowChange((configFollow) => {
      if (!draining) {
        void sendIpc({ t: 'config.status', gen, configFollow });
      }
    });
    if (latestSlotsStatus) {
      gw.updateSlotsStatus(latestSlotsStatus);
    }

    // If a drain or disconnect happened while Gateway.start() was running, drain immediately without attaching tenants.
    const getPendingDrain = (): typeof pendingDrain => pendingDrain;
    let drainNow = getPendingDrain();
    if (drainNow) {
      await performDrain(drainNow.reason, drainNow.outboxDrainMs, drainNow.sendReleased);
      return 0;
    }

    await tenantSup.attach(gw);

    // If a drain or disconnect happened while tenantSup.attach() was running, drain immediately.
    drainNow = getPendingDrain();
    if (drainNow) {
      await performDrain(drainNow.reason, drainNow.outboxDrainMs, drainNow.sendReleased);
      return 0;
    }

    servingStartedAt = Date.now();
    // Emit `serving` BEFORE running any async harness version probe so cutover gap stays minimal.
    await sendIpc(await buildServingMsg(Math.max(0, servingStartedAt - activateStart)));

    console.error(
      `[aio] serving (keeper slot ${process.env.AIO_SLOT ?? '?'} v${info.version}) on ${c.socketPath} (host token in ${tokenPath(c.socketPath)})`,
    );
    if (gw.console) console.error(`[aio] console API on ${gw.console.url}`);
    try {
      const skillHint = serveSkillHint({ configPath: c.source?.path, env: process.env });
      if (skillHint) console.error(skillHint);
    } catch {
      // Best-effort hint only.
    }

    // Run default harness version probe asynchronously AFTER `serving` so it never blocks cutover.
    void gw
      .harness()
      .probe()
      .then((res) => {
        console.error(`[aio] default harness (${c.defaultHarness}) version ${res.version}`);
      })
      .catch((e: Error) => {
        if (!draining) console.error(`[aio] warn: harness probe failed: ${e.message}`);
      });

    // Stay alive until drained or disconnected (process exits inside `performDrain`).
    await new Promise<void>(() => {
      // Event loop kept alive by Gateway listeners & IPC channel until drain/exit.
    });
    return 0;
  } catch (err) {
    console.error(`[aio] fatal (activate): ${(err as Error).message}`);
    // Clean up any partial gateway/tenants before closing shared listeners and exiting with fatal.
    await Promise.all([
      tenants ? tenants.stopAll({ handover: true, outboxDrainMs: 500 }).catch(() => undefined) : Promise.resolve(),
      gw ? gw.stop({ handover: true, outboxDrainMs: 500 }).catch(() => undefined) : Promise.resolve(),
    ]);
    if (tenants) await tenants.closeListeners().catch(() => undefined);
    await sendIpc({
      t: 'fatal',
      gen,
      stage: 'activate',
      message: (err as Error).message,
    });
    return 1;
  }
}

export function resolveDefaultSlotsDir(
  configPath?: string,
  dataDirOverride?: string,
  env: NodeJS.ProcessEnv = process.env,
  envFile?: string,
): string {
  const fromEnv = env.AIO_SLOTS_DIR?.trim();
  if (fromEnv) return resolve(fromEnv);
  if (dataDirOverride) return join(resolve(dataDirOverride), 'slots');
  try {
    const c = loadConfig({
      ...(configPath ? { path: configPath } : {}),
      ...(envFile ? { envFile } : {}),
      channels: false,
      env,
    });
    return join(c.dataDir, 'slots');
  } catch {
    const fallbackBase = configPath ? dirname(resolve(configPath)) : process.cwd();
    return join(fallbackBase, '.aio', 'slots');
  }
}
