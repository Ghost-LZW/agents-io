import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import {
  KeeperControlClient,
  KeeperControlError,
  KeeperSupervisor,
  StageError,
  buildEntryInvocation,
  defaultCommandRunner,
  keeperSocketPath,
  readCurrentSlot,
  readSlotMeta,
  resolveReleaseSourceForInspect,
  resolveSlotEntry,
  slotDir,
} from '@agents-io/keeper';
import {
  CommandError,
  ConfigError,
  DaemonUnavailable,
  LocalClient,
  TokenError,
  checkHarnessModule,
  readTokenFile,
  tokenPath,
  type ModuleLaunch,
} from '@agents-io/kernel';
import type { HostPreflightResult, HostSlotsStatus, SlotId } from '@agents-io/protocol';
import { loadConfig, loadConfigModules } from './defaults.js';
import {
  DEFAULT_MAX_SNAPSHOT_BYTES,
  formatPreflightHuman,
  parseByteSize,
  runLocalPreflight,
} from './preflight.js';
import { getDaemonBuildInfo, resolveDefaultSlotsDir } from './serve-keeper.js';
import { Tenants } from './tenants.js';
import { parseDuration } from './watch-spec.js';

/*
 * `aio host <subcommand>` CLI (docs/design/two-slot/README.md §5.1, §5.2; INVARIANTS TS-5..TS-10).
 *
 * Dispatched early from `cli.ts` `main()` with its own `parseArgs()` so `--wait` and
 * `--wait-probation` are both clean booleans and `$AIO_TENANT` never hijacks host operations.
 */

export const HOST_USAGE = `aio host — manage a two-slot agents-io host (keeper supervisor, updates, rollback)

usage
  aio host keep           [--slots-dir <dir>] [--config <path>] [--env-file <path>] [--token-file <path>]
                          [--probation <dur>] [--seed <dir>] [--link]
                          [--data-dir <dir>] [--socket <path>] [--console] [--listen <host:port>]
  aio host status         [--slots-dir <dir>] [--socket <path>] [--config <path>] [--json]
  aio host check          [<source>] [--config <path>] [--env-file <path>] [--against-schema <n>] [--json]
  aio host preflight      [<source|a|b>] [--config <path>] [--env-file <path>] [--data-dir <dir>]
                          [--slots-dir <dir>] [--against-schema <n>] [--max-snapshot-bytes <size>]
                          [--timeout <dur>] [--sha256 <hex>] [--keep-snapshot] [--json]
  aio host update <src>   [--wait] [--wait-probation] [--timeout <dur>] [--retry] [--force]
                          [--probation <dur>] [--allow-irreversible-migration]
                          [--skip-preflight] [--preflight-timeout <dur>] [--max-snapshot-bytes <size>]
                          [--link] [--sha256 <hex>] [--slots-dir <dir>] [--json]
  aio host reload         [--wait] [--wait-probation] [--timeout <dur>] [--probation <dur>]
                          [--skip-preflight] [--preflight-timeout <dur>] [--max-snapshot-bytes <size>]
                          [--slots-dir <dir>] [--config <path>] [--data-dir <dir>] [--json]
  aio host rollback       [--wait] [--wait-probation] [--timeout <dur>] [--slots-dir <dir>] [--json]
  aio host restore-backup <dir> --to-slot <a|b> [--yes] [--slots-dir <dir>] [--json]
  aio host version        [--json]
  aio host keeper-reload  [--timeout <dur>] [--slots-dir <dir>] [--json]

exit codes
  0    success
  1    operation failed / stepped back / check failed
  2    usage, config, or source error
  65   refused: version_failed, incompatible_rollback_schema, same_version, no_standby_slot, unsupported
  69   no keeper listening and daemon unavailable or lacks host.slots
  75   handover or keeper operation already in progress / keeper already running
  124  timed out waiting for operation or reload
  130  interrupted by SIGINT`;

export const HOST_UPDATE_USAGE = `aio host update <source> — stage, preflight on a live-state snapshot, and hand over to the spare slot

usage
  aio host update <source> [--wait] [--wait-probation] [--timeout <dur>] [--retry] [--force]
                           [--probation <dur>] [--allow-irreversible-migration]
                           [--skip-preflight] [--preflight-timeout <dur>] [--max-snapshot-bytes <size>]
                           [--link] [--sha256 <hex>] [--slots-dir <dir>] [--json]

preflight (on by default; auto-skipped when host is degraded; bypass with --skip-preflight)
  Proves the new release boots, migrates, and restores live state on an isolated SQLite snapshot.
  Does not prove live channel connections, remote executors, or post-handover traffic.

run preflight alone without handing over
  aio host preflight [<source|a|b>] [--config <path>] [--data-dir <dir>] [--json]`;

export const HOST_RELOAD_USAGE = `aio host reload — apply a config change on the active version via preflight and handover

usage
  aio host reload [--wait] [--wait-probation] [--timeout <dur>] [--probation <dur>]
                  [--skip-preflight] [--preflight-timeout <dur>] [--max-snapshot-bytes <size>]
                  [--slots-dir <dir>] [--config <path>] [--data-dir <dir>] [--json]

Validates the on-disk config and env file with \`aio host check\` and live-state preflight first;
refuses (changing nothing) if either fails, then hands over onto the active version.`;

function strVal(values: Record<string, string | boolean | undefined>, key: string): string | undefined {
  const v = values[key];
  return typeof v === 'string' ? v : undefined;
}

function boolVal(values: Record<string, string | boolean | undefined>, key: string): boolean {
  return values[key] === true;
}

/** Extract the `host` subcommand and its arguments, preserving flags passed before or after `host`. */
function extractHostSubcommand(argv: readonly string[]): { sub?: string; subArgs: string[] } {
  const hostIdx = argv.indexOf('host');
  if (hostIdx < 0) return { sub: argv[0], subArgs: argv.slice(1) };
  const before = argv.slice(0, hostIdx);
  const after = argv.slice(hostIdx + 1);
  if (after.length === 0) return { sub: undefined, subArgs: [...before] };
  const firstAfter = after[0]!;
  if (firstAfter === '--help' || firstAfter === '-h') return { sub: firstAfter, subArgs: [...before, ...after.slice(1)] };
  const subIdx = after.findIndex((a) => !a.startsWith('-'));
  if (subIdx < 0) return { sub: undefined, subArgs: [...before, ...after] };
  const sub = after[subIdx]!;
  const subArgs = [...before, ...after.slice(0, subIdx), ...after.slice(subIdx + 1)];
  return { sub, subArgs };
}

/** Print `aio host version` / `aio --version` output. */
export function printHostVersion(asJson: boolean, env: NodeJS.ProcessEnv = process.env): number {
  const info = getDaemonBuildInfo(env);
  if (asJson) {
    console.log(
      JSON.stringify(
        {
          version: info.version,
          protocolVersion: info.protocolVersion,
          schemaVersion: info.schemaVersion,
          minReaderVersion: info.minReaderVersion,
          keeperProtocol: info.keeperProtocol,
          ...(info.keeperFingerprint ? { keeperFingerprint: info.keeperFingerprint } : {}),
        },
        null,
        2,
      ),
    );
  } else {
    console.log(
      `aio ${info.version} (protocol ${info.protocolVersion}, schema ${info.schemaVersion}, min-reader ${info.minReaderVersion}, keeper-protocol ${info.keeperProtocol})`,
    );
  }
  return 0;
}

function parseDurOpt(raw: string | undefined, flag: string): number | undefined {
  if (raw === undefined) return undefined;
  try {
    const ms = parseDuration(raw);
    if (!Number.isFinite(ms) || ms < 0) throw new Error('must be non-negative');
    return ms;
  } catch (err) {
    throw new ConfigError(`${flag}: invalid duration ${JSON.stringify(raw)} (${(err as Error).message})`);
  }
}

function resolveSlotsDirForCmd(
  values: Record<string, string | boolean | undefined>,
  env: NodeJS.ProcessEnv,
): string {
  const explicit = strVal(values, 'slots-dir');
  if (explicit) return resolve(explicit);
  return resolveDefaultSlotsDir(strVal(values, 'config'), strVal(values, 'data-dir'), env, strVal(values, 'env-file'));
}

function resolveDataDirForKeep(
  values: Record<string, string | boolean | undefined>,
  env: NodeJS.ProcessEnv,
): string | undefined {
  const explicit = strVal(values, 'data-dir');
  if (explicit) return resolve(explicit);
  try {
    const configPath = strVal(values, 'config');
    const envFile = strVal(values, 'env-file');
    const c = loadConfig({
      ...(configPath ? { path: configPath } : {}),
      ...(envFile ? { envFile } : {}),
      channels: false,
      env,
    });
    return c.dataDir;
  } catch {
    return undefined;
  }
}

function formatDurationShort(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)}ms`;
  const secs = Math.round(ms / 1000);
  if (secs < 60) return `${secs}s`;
  const mins = Math.floor(secs / 60);
  const rem = secs % 60;
  return rem > 0 ? `${mins}m ${rem}s` : `${mins}m`;
}

function formatStartupLine(startup: NonNullable<HostSlotsStatus['startup']>): string {
  const parts: string[] = [];
  const fmtBytes = (b: number) => (b < 1024 ? `${b} B` : b < 1024 * 1024 ? `${(b / 1024).toFixed(1)} KiB` : `${(b / (1024 * 1024)).toFixed(1)} MiB`);
  if (startup.bytesDone !== undefined && startup.bytesTotal !== undefined) {
    parts.push(`${fmtBytes(startup.bytesDone)} / ${fmtBytes(startup.bytesTotal)}`);
  } else if (startup.bytesDone !== undefined) {
    parts.push(fmtBytes(startup.bytesDone));
  }
  if (startup.records !== undefined) parts.push(`${startup.records} records`);
  if (startup.segmentsDone !== undefined && startup.segmentsTotal !== undefined) {
    parts.push(`${startup.segmentsDone}/${startup.segmentsTotal} segments`);
  }
  const detail = parts.length > 0 ? ` (${parts.join(', ')})` : '';
  const msg = startup.message ? ` — ${startup.message}` : '';
  return `startup: ${startup.stage}${detail}${msg}`;
}

function formatHumanStatus(s: HostSlotsStatus): string {
  const lines: string[] = [];
  lines.push(
    `state: ${s.state}  active: ${s.activeSlot ?? 'none'}  current: ${s.currentSymlink ?? 'none'}  dbMinReader: ${s.dbMinReaderVersion}`,
  );
  if (s.startup) {
    lines.push(formatStartupLine(s.startup));
  }
  const reloadHint = s.keeperRestartNeeded
    ? `, reload needed: aio host keeper-reload${s.keeperRestartReason ? ` (${s.keeperRestartReason})` : ''}`
    : s.keeperRestartReason
      ? `, ${s.keeperRestartReason}`
      : '';
  lines.push(
    `keeper: v${s.keeperVersion} (pid ${s.keeperPid}, protocol ${s.keeperProtocol}${reloadHint})`,
  );
  for (const id of ['a', 'b'] as const) {
    const slot = s.slots[id];
    if (!slot) {
      lines.push(`slot ${id}: (empty)`);
      continue;
    }
    const tags: string[] = [];
    if (s.activeSlot === id) tags.push('active');
    if (s.currentSymlink === id) tags.push('current');
    if (slot.pid !== undefined) tags.push(`pid ${slot.pid}`);
    lines.push(
      `slot ${id}: v${slot.version} (schema ${slot.schemaVersion}, min-reader ${slot.minReaderVersion}${tags.length ? `, ${tags.join(', ')}` : ''})`,
    );
  }
  if (s.probation) {
    const unresp =
      s.probation.unresponsiveSince !== undefined
        ? `, unresponsive ${formatDurationShort(Math.max(0, Date.now() - s.probation.unresponsiveSince))}`
        : '';
    lines.push(
      `probation: v${s.probation.version} from v${s.probation.fromVersion} (${formatDurationShort(s.probation.remainingMs)} left, probes ok=${s.probation.healthyProbes} misses=${s.probation.consecutiveMisses}${unresp}${s.probation.irreversible ? ', irreversible' : ''})`,
    );
  }
  if (s.health) {
    const maxPart = s.health.maxEventLoopDelayMs !== undefined ? `, max=${s.health.maxEventLoopDelayMs}ms` : '';
    const replayPart = s.health.replay
      ? `, replay applied=${s.health.replay.eventsApplied} queued=${s.health.replay.queuedEvents} unacked=${s.health.replay.unackedBytes}B`
      : '';
    const unrespPart =
      s.health.unresponsiveSince !== undefined
        ? `, unresponsive=${formatDurationShort(Math.max(0, Date.now() - s.health.unresponsiveSince))}`
        : '';
    lines.push(
      `health: ${s.health.ok ? 'ok' : 'unhealthy'} (lag=${s.health.eventLoopLagMs}ms${maxPart}${replayPart}${unrespPart})`,
    );
  }
  if (s.configFollow) {
    const cf = s.configFollow;
    if (cf.state === 'invalid') {
      lines.push(`config: invalid (${cf.error ?? 'validation failed'}; running config unchanged)`);
    } else if (cf.restartSections && cf.restartSections.length > 0) {
      lines.push(`config: ok (takes effect at the next start: ${cf.restartSections.join(', ')})`);
    } else if (cf.applied === 'restart' && cf.channels?.failed && cf.channels.failed.length > 0) {
      lines.push(
        `config: ok (applied=restart, failed channels: ${cf.channels.failed.map((f) => `${f.type}:${f.account}`).join(', ')})`,
      );
    } else {
      lines.push(`config: ok (${cf.applied ?? 'live'})`);
    }
  }
  if (s.lastHandover) {
    const gap = s.lastHandover.consumerGapMs !== undefined ? `, consumer gap ${s.lastHandover.consumerGapMs}ms` : '';
    lines.push(
      `last handover: v${s.lastHandover.from} -> v${s.lastHandover.to} (${s.lastHandover.outcome}, ${s.lastHandover.handoverMs}ms${gap})`,
    );
  }
  if (s.failed.length > 0) {
    lines.push('failed versions:');
    for (const f of s.failed) {
      lines.push(`  - v${f.version} (${f.stage}): ${f.reason}`);
    }
  }
  if (s.degradedReason) {
    lines.push(`degraded: ${s.degradedReason}`);
  }
  if (s.backupPath) {
    lines.push(`backup: ${s.backupPath}`);
  }
  return lines.join('\n');
}

function emitErrorOutput(
  asJson: boolean,
  err: {
    code: string;
    message: string;
    exitCode: number;
    hint?: string;
    status?: HostSlotsStatus;
    preflight?: HostPreflightResult;
  },
): number {
  if (asJson) {
    console.log(
      JSON.stringify(
        {
          ok: false,
          code: err.code,
          error: err.message,
          ...(err.hint ? { hint: err.hint } : {}),
          ...(err.status ? { status: err.status } : {}),
          ...(err.preflight ? { preflight: err.preflight } : {}),
        },
        null,
        2,
      ),
    );
  } else {
    console.error(`aio host: ${err.message}`);
    if (err.hint) console.error(`hint: ${err.hint}`);
  }
  return err.exitCode;
}

async function queryStatusViaDaemonSocket(socketPath: string): Promise<HostSlotsStatus> {
  const token = readTokenFile(tokenPath(socketPath));
  const client = await LocalClient.connect(socketPath);
  try {
    const hello = await client.hello({ token, name: 'aio-host-status' });
    if (!hello.features?.includes('host.slots')) {
      throw new CommandError('unsupported', 'running daemon does not advertise feature host.slots (not started under `aio host keep`)');
    }
    return await client.hostSlotsStatus();
  } finally {
    client.close();
  }
}

async function runKeep(args: string[], env: NodeJS.ProcessEnv): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args,
      allowPositionals: true,
      options: {
        'slots-dir': { type: 'string' },
        config: { type: 'string' },
        'env-file': { type: 'string' },
        'token-file': { type: 'string' },
        probation: { type: 'string' },
        seed: { type: 'string' },
        link: { type: 'boolean' },
        'data-dir': { type: 'string' },
        socket: { type: 'string' },
        console: { type: 'boolean' },
        listen: { type: 'string' },
        harness: { type: 'string' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (e) {
    throw new ConfigError((e as Error).message);
  }
  const { values, positionals } = parsed;
  if (boolVal(values, 'help')) {
    console.log(HOST_USAGE);
    return 0;
  }
  if (positionals.length > 0) {
    throw new ConfigError(`aio host keep: unexpected positional argument ${JSON.stringify(positionals[0])}`);
  }

  const slotsDir = resolveSlotsDirForCmd(values, env);
  const dataDir = resolveDataDirForKeep(values, env);
  const configPath = strVal(values, 'config') ? resolve(strVal(values, 'config')!) : undefined;
  const envFile = strVal(values, 'env-file') ? resolve(strVal(values, 'env-file')!) : undefined;
  const tokenFile = strVal(values, 'token-file') ? resolve(strVal(values, 'token-file')!) : undefined;
  const probationMs = parseDurOpt(strVal(values, 'probation'), '--probation');
  const seedDir = strVal(values, 'seed') ? resolve(strVal(values, 'seed')!) : undefined;
  const seedLink = boolVal(values, 'link');

  const daemonArgs: string[] = [];
  if (strVal(values, 'data-dir')) daemonArgs.push('--data-dir', resolve(strVal(values, 'data-dir')!));
  if (strVal(values, 'socket')) daemonArgs.push('--socket', resolve(strVal(values, 'socket')!));
  if (boolVal(values, 'console')) daemonArgs.push('--console');
  if (strVal(values, 'listen')) daemonArgs.push('--listen', strVal(values, 'listen')!);
  if (strVal(values, 'harness')) daemonArgs.push('--harness', strVal(values, 'harness')!);

  // Canonicalize paths in `originalKeepArgs` so `keeper-reload` (`process.execve`) is cwd-independent.
  const originalKeepArgs: string[] = ['--slots-dir', slotsDir];
  if (configPath) originalKeepArgs.push('--config', configPath);
  if (envFile) originalKeepArgs.push('--env-file', envFile);
  if (tokenFile) originalKeepArgs.push('--token-file', tokenFile);
  if (strVal(values, 'probation')) originalKeepArgs.push('--probation', strVal(values, 'probation')!);
  if (seedDir) originalKeepArgs.push('--seed', seedDir);
  if (seedLink) originalKeepArgs.push('--link');
  if (strVal(values, 'data-dir')) originalKeepArgs.push('--data-dir', resolve(strVal(values, 'data-dir')!));
  if (strVal(values, 'socket')) originalKeepArgs.push('--socket', resolve(strVal(values, 'socket')!));
  if (boolVal(values, 'console')) originalKeepArgs.push('--console');
  if (strVal(values, 'listen')) originalKeepArgs.push('--listen', strVal(values, 'listen')!);
  if (strVal(values, 'harness')) originalKeepArgs.push('--harness', strVal(values, 'harness')!);

  const info = getDaemonBuildInfo(env);
  let resolveRunExit: ((code: number) => void) | null = null;
  let ownerGone = false;
  const supervisor = new KeeperSupervisor({
    slotsDir,
    ...(dataDir ? { dataDir } : {}),
    ...(configPath ? { configPath } : {}),
    ...(envFile ? { envFile } : {}),
    ...(tokenFile ? { tokenFile } : {}),
    ...(probationMs !== undefined ? { probationMs } : {}),
    ...(seedDir ? { seedDir } : {}),
    ...(seedLink ? { seedLink: true } : {}),
    ...(daemonArgs.length > 0 ? { daemonArgs } : {}),
    originalKeepArgs,
    keeperVersion: info.version,
    ...(info.keeperFingerprint ? { keeperFingerprint: info.keeperFingerprint } : {}),
    installSignalHandlers: false,
    // The slots dir or keeper.sock is gone (watchOwnership): nothing can reach this keeper again.
    onOwnerGone: (reason) => {
      console.error(`[keeper] ${reason}: stopped the daemon and exiting`);
      ownerGone = true;
      resolveRunExit?.(0);
    },
    onFatalReloadError: (err) => {
      console.error(`[keeper] fatal keeper-reload execve error: ${err.message}`);
      resolveRunExit?.(1);
    },
  });

  try {
    await supervisor.start();
  } catch (err) {
    if (err instanceof KeeperControlError) {
      console.error(`aio host keep: ${err.message}`);
      if (err.hint) console.error(`hint: ${err.hint}`);
      return err.exitCode;
    }
    if (err instanceof StageError) {
      console.error(`aio host keep: ${err.message}`);
      return err.exitCode;
    }
    throw err;
  }

  const st = supervisor.getStatus();
  console.error(
    `[keeper] v${st.keeperVersion} (pid ${process.pid}) listening on ${supervisor.socketPath}; state=${st.state} active=${st.activeSlot ?? 'none'}`,
  );

  if (ownerGone) return 0;
  return await new Promise<number>((resolveExit) => {
    resolveRunExit = resolveExit;
    let stopping = false;
    const shutdown = (sig: 'SIGTERM' | 'SIGINT') => {
      if (stopping) {
        process.exit(130);
      }
      stopping = true;
      console.error(`[keeper] ${sig}: draining active daemon and stopping`);
      void supervisor
        .stop()
        .then(() => resolveExit(sig === 'SIGINT' ? 130 : 0))
        .catch((err: Error) => {
          console.error(`[keeper] error during shutdown: ${err.message}`);
          resolveExit(1);
        });
    };
    process.on('SIGTERM', () => shutdown('SIGTERM'));
    process.on('SIGINT', () => shutdown('SIGINT'));
  });
}

async function runStatus(args: string[], env: NodeJS.ProcessEnv): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args,
      allowPositionals: true,
      options: {
        'slots-dir': { type: 'string' },
        socket: { type: 'string' },
        config: { type: 'string' },
        'data-dir': { type: 'string' },
        json: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (e) {
    throw new ConfigError((e as Error).message);
  }
  const { values } = parsed;
  if (boolVal(values, 'help')) {
    console.log(HOST_USAGE);
    return 0;
  }

  const asJson = boolVal(values, 'json');
  const explicitSlotsDir = strVal(values, 'slots-dir');
  const explicitSocket = strVal(values, 'socket');
  const slotsDir = resolveSlotsDirForCmd(values, env);
  const kSock = keeperSocketPath(slotsDir);

  let status: HostSlotsStatus | undefined;
  let lastErr: { code: string; message: string; exitCode: number; hint?: string } | undefined;

  const tryKeeper = async (): Promise<HostSlotsStatus | undefined> => {
    try {
      const client = new KeeperControlClient(kSock);
      const resp = await client.status({ timeoutMs: 10_000 });
      if (resp.ok && resp.status) return resp.status;
      lastErr = {
        code: resp.code ?? 'error',
        message: resp.error ?? 'failed to query keeper status',
        exitCode: resp.exitCode || 1,
        hint: resp.hint,
      };
      return undefined;
    } catch (err) {
      if (err instanceof KeeperControlError) {
        lastErr = { code: err.code, message: err.message, exitCode: err.exitCode, hint: err.hint };
        return undefined;
      }
      lastErr = { code: 'no_keeper', message: (err as Error).message, exitCode: 69 };
      return undefined;
    }
  };

  const resolveFallbackSocket = (): string | undefined => {
    if (explicitSocket) return resolve(explicitSocket);
    if (env.AIO_SOCKET?.trim()) return resolve(env.AIO_SOCKET.trim());
    try {
      const cfgPath = strVal(values, 'config');
      const c = loadConfig({ ...(cfgPath ? { path: cfgPath } : {}), channels: false, env });
      return c.socketPath;
    } catch {
      return undefined;
    }
  };

  const tryDaemon = async (sock: string): Promise<HostSlotsStatus | undefined> => {
    try {
      return await queryStatusViaDaemonSocket(sock);
    } catch (err) {
      if (err instanceof DaemonUnavailable || err instanceof TokenError) {
        lastErr = {
          code: 'no_keeper',
          message: err.message,
          exitCode: 69,
          hint: `start the host under \`aio host keep\` (or pass --slots-dir / --socket)`,
        };
        return undefined;
      }
      if (err instanceof CommandError && err.code === 'unsupported') {
        lastErr = {
          code: 'no_host_slots',
          message: err.message,
          exitCode: 69,
          hint: `start the host under \`aio host keep\` to enable two-slot updates`,
        };
        return undefined;
      }
      throw err;
    }
  };

  if (explicitSocket && !explicitSlotsDir) {
    status = await tryDaemon(resolve(explicitSocket));
    if (!status) {
      const daemonErr = lastErr;
      status = await tryKeeper();
      if (!status && daemonErr?.code === 'no_host_slots') lastErr = daemonErr;
    }
  } else {
    status = await tryKeeper();
    if (!status && (explicitSocket || !explicitSlotsDir)) {
      const keeperErr = lastErr;
      const sock = resolveFallbackSocket();
      if (sock) status = await tryDaemon(sock);
      if (!status && keeperErr) lastErr = keeperErr;
    }
  }

  if (!status) {
    return emitErrorOutput(
      asJson,
      lastErr ?? {
        code: 'no_keeper',
        message: `no keeper listening at ${kSock} and daemon socket unavailable`,
        exitCode: 69,
        hint: `start the host under \`aio host keep\` (or pass --slots-dir)`,
      },
    );
  }

  if (asJson) {
    console.log(JSON.stringify(status, null, 2));
  } else {
    console.log(formatHumanStatus(status));
  }
  return 0;
}

async function runCheck(args: string[], env: NodeJS.ProcessEnv): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args,
      allowPositionals: true,
      options: {
        config: { type: 'string' },
        'env-file': { type: 'string' },
        'against-schema': { type: 'string' },
        json: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (e) {
    throw new ConfigError((e as Error).message);
  }
  const { values, positionals } = parsed;
  if (boolVal(values, 'help')) {
    console.log(HOST_USAGE);
    return 0;
  }

  const asJson = boolVal(values, 'json');
  const configPath = strVal(values, 'config');
  const envFile = strVal(values, 'env-file');
  const againstRaw = strVal(values, 'against-schema');

  let againstSchema: number | undefined;
  if (againstRaw !== undefined) {
    const n = Number(againstRaw);
    if (!Number.isInteger(n) || n < 1) {
      throw new ConfigError(`--against-schema: expected a positive integer (got ${JSON.stringify(againstRaw)})`);
    }
    againstSchema = n;
  }

  // If `<source>` is given, delegate read-only `host check` to that source's entrypoint.
  if (positionals.length > 0) {
    const sourceDir = resolve(positionals[0]!);
    let entry: string;
    try {
      entry = resolveSlotEntry(sourceDir);
    } catch (err) {
      if (err instanceof StageError) {
        return emitErrorOutput(asJson, { code: err.code, message: err.message, exitCode: err.exitCode });
      }
      throw err;
    }
    const { command, prefixArgs } = buildEntryInvocation(sourceDir, entry);
    const childArgs = [...prefixArgs, 'host', 'check'];
    if (configPath) childArgs.push('--config', resolve(configPath));
    if (envFile) childArgs.push('--env-file', resolve(envFile));
    if (againstSchema !== undefined) childArgs.push('--against-schema', String(againstSchema));
    if (asJson) childArgs.push('--json');

    const res = await defaultCommandRunner(command, childArgs, {
      cwd: sourceDir,
      env: { ...env, AIO_SLOT_DIR: sourceDir },
    });
    if (res.stdout) process.stdout.write(res.stdout);
    if (res.stderr) process.stderr.write(res.stderr);
    return res.exitCode;
  }

  // Strictly read-only local check: zero SQLite opens, zero listeners, zero channel connects.
  const info = getDaemonBuildInfo(env);
  let tenantsList: string[] = [];
  let dataDir: string | undefined;

  try {
    const loadOpts = {
      ...(configPath ? { path: configPath } : {}),
      ...(envFile ? { envFile } : {}),
      env,
    };
    const registries = await loadConfigModules(loadOpts);
    const c = loadConfig({ ...loadOpts, ...registries });
    dataDir = c.dataDir;

    for (const [name, inst] of Object.entries(c.harnesses)) {
      if (inst.kind === 'module' && !inst.unavailable) {
        await checkHarnessModule({ name, module: inst.launch as ModuleLaunch });
      }
    }

    const tenants = new Tenants({ configPath: c.source!.path, registries, readOnly: true });
    const prep = await tenants.prepareAll();
    tenantsList = prep.tenants;
    if (prep.failed.length > 0) {
      const reason = `tenant config validation failed: ${prep.failed.map((f) => `${f.name}: ${f.error}`).join('; ')}`;
      if (asJson) {
        console.log(
          JSON.stringify(
            {
              ok: false,
              code: 'check_failed',
              reason,
              version: info.version,
              schemaVersion: info.schemaVersion,
              minReaderVersion: info.minReaderVersion,
            },
            null,
            2,
          ),
        );
      } else {
        console.error(`aio host check: ${reason}`);
      }
      return 1;
    }
  } catch (err) {
    const reason = (err as Error).message;
    if (asJson) {
      console.log(
        JSON.stringify(
          {
            ok: false,
            code: 'check_failed',
            reason,
            version: info.version,
            schemaVersion: info.schemaVersion,
            minReaderVersion: info.minReaderVersion,
          },
          null,
          2,
        ),
      );
    } else {
      console.error(`aio host check: ${reason}`);
    }
    return 1;
  }

  // Static schema rollback compatibility gate (checked AFTER config/modules so broken configs fail with exit 1).
  if (againstSchema !== undefined && info.minReaderVersion > againstSchema) {
    const reason = `target ${info.version} requires schema reader >= ${info.minReaderVersion}, but rollback slot supports up to ${againstSchema}`;
    if (asJson) {
      console.log(
        JSON.stringify(
          {
            ok: false,
            code: 'incompatible_rollback_schema',
            reason,
            version: info.version,
            schemaVersion: info.schemaVersion,
            minReaderVersion: info.minReaderVersion,
            againstSchema,
          },
          null,
          2,
        ),
      );
    } else {
      console.error(`aio host check: ${reason}`);
      console.error(
        `hint: upgrade through an additive intermediate release, or pass --allow-irreversible-migration`,
      );
    }
    return 65;
  }

  if (asJson) {
    console.log(
      JSON.stringify(
        {
          ok: true,
          version: info.version,
          protocolVersion: info.protocolVersion,
          schemaVersion: info.schemaVersion,
          minReaderVersion: info.minReaderVersion,
          keeperProtocol: info.keeperProtocol,
          ...(dataDir ? { dataDir } : {}),
          tenants: tenantsList,
        },
        null,
        2,
      ),
    );
  } else {
    console.log(
      `ok: v${info.version} (schema ${info.schemaVersion}, min-reader ${info.minReaderVersion}, tenants: ${tenantsList.length})`,
    );
  }
  return 0;
}

async function runPreflight(args: string[], env: NodeJS.ProcessEnv): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args,
      allowPositionals: true,
      options: {
        config: { type: 'string' },
        'env-file': { type: 'string' },
        'data-dir': { type: 'string' },
        'slots-dir': { type: 'string' },
        'against-schema': { type: 'string' },
        'max-snapshot-bytes': { type: 'string' },
        timeout: { type: 'string' },
        sha256: { type: 'string' },
        'keep-snapshot': { type: 'boolean' },
        'source-label': { type: 'string' },
        json: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (e) {
    throw new ConfigError((e as Error).message);
  }
  const { values, positionals } = parsed;
  if (boolVal(values, 'help')) {
    console.log(HOST_USAGE);
    return 0;
  }

  const asJson = boolVal(values, 'json');
  const configPath = strVal(values, 'config');
  const envFile = strVal(values, 'env-file');
  const dataDir = strVal(values, 'data-dir');
  const sha256 = strVal(values, 'sha256');
  const keepSnapshot = boolVal(values, 'keep-snapshot');
  const sourceLabel = strVal(values, 'source-label');
  const againstRaw = strVal(values, 'against-schema');
  const maxBytesRaw = strVal(values, 'max-snapshot-bytes');
  const timeoutMs = parseDurOpt(strVal(values, 'timeout'), '--timeout') ?? 120_000;

  let againstSchema: number | undefined;
  if (againstRaw !== undefined) {
    const n = Number(againstRaw);
    if (!Number.isInteger(n) || n < 1) {
      throw new ConfigError(`--against-schema: expected a positive integer (got ${JSON.stringify(againstRaw)})`);
    }
    againstSchema = n;
  } else {
    // Auto-detect active slot's schemaVersion if a two-slot directory exists so standalone
    // `aio host preflight <release>` reports irreversible migrations against the active slot.
    try {
      const slotsDir = resolveSlotsDirForCmd(values, env);
      const cur = readCurrentSlot(slotsDir);
      if (cur) {
        const meta = readSlotMeta(slotsDir, cur);
        if (meta?.schemaVersion) againstSchema = meta.schemaVersion;
      }
    } catch {
      // No slots dir configured or readable — omit againstSchema.
    }
  }

  const maxSnapshotBytes =
    maxBytesRaw !== undefined ? parseByteSize(maxBytesRaw, '--max-snapshot-bytes') : undefined;

  if (positionals.length > 0) {
    const source = positionals[0]!;
    let inspected: { dir: string; entry: string; cleanup: () => void };
    try {
      if (source === 'a' || source === 'b') {
        const slotsDir = resolveSlotsDirForCmd(values, env);
        const dir = resolve(slotDir(slotsDir, source));
        const meta = readSlotMeta(slotsDir, source);
        const entry = meta?.entry ?? resolveSlotEntry(dir);
        inspected = { dir, entry, cleanup: () => undefined };
      } else {
        inspected = await resolveReleaseSourceForInspect(source, {
          ...(sha256 ? { sha256 } : {}),
        });
      }
    } catch (err) {
      if (err instanceof StageError) {
        return emitErrorOutput(asJson, { code: err.code, message: err.message, exitCode: err.exitCode });
      }
      throw err;
    }

    try {
      const { command, prefixArgs } = buildEntryInvocation(inspected.dir, inspected.entry);
      const childArgs = [...prefixArgs, 'host', 'preflight'];
      if (configPath) childArgs.push('--config', resolve(configPath));
      if (envFile) childArgs.push('--env-file', resolve(envFile));
      if (dataDir) childArgs.push('--data-dir', resolve(dataDir));
      if (againstSchema !== undefined) childArgs.push('--against-schema', String(againstSchema));
      if (maxSnapshotBytes !== undefined) childArgs.push('--max-snapshot-bytes', String(maxSnapshotBytes));
      if (keepSnapshot) childArgs.push('--keep-snapshot');
      childArgs.push('--source-label', sourceLabel ?? source);
      if (asJson) childArgs.push('--json');

      const res = await defaultCommandRunner(command, childArgs, {
        cwd: inspected.dir,
        timeoutMs,
        env: { ...env, AIO_SLOT_DIR: inspected.dir },
      });
      if (res.exitCode === 124 && !res.stdout.trim()) {
        const timeoutPayload: HostPreflightResult = {
          ok: false,
          outcome: 'fatal',
          code: 'preflight_timeout',
          fatal: `live-state preflight timed out after ${timeoutMs}ms`,
          message: `pass a higher --timeout (e.g. --timeout 5m) or check snapshot size (--max-snapshot-bytes default ${Math.round(DEFAULT_MAX_SNAPSHOT_BYTES / 1024 ** 3)} GiB)`,
          restoreFailures: [],
        };
        if (asJson) console.log(JSON.stringify(timeoutPayload, null, 2));
        else console.error(formatPreflightHuman(timeoutPayload));
        return 124;
      }
      if (res.exitCode !== 0 && /unknown host subcommand.*preflight/i.test(`${res.stderr}\n${res.stdout}`)) {
        const unsupPayload: HostPreflightResult = {
          ok: false,
          outcome: 'fatal',
          code: 'preflight_unsupported',
          fatal: `target release (${source}) does not support \`aio host preflight\``,
          restoreFailures: [],
        };
        if (asJson) console.log(JSON.stringify(unsupPayload, null, 2));
        else console.error(formatPreflightHuman(unsupPayload));
        return 65;
      }
      if (res.stdout) process.stdout.write(res.stdout);
      if (res.stderr) process.stderr.write(res.stderr);
      return res.exitCode;
    } finally {
      inspected.cleanup();
    }
  }

  const outcome = await runLocalPreflight({
    ...(configPath ? { configPath: resolve(configPath) } : {}),
    ...(envFile ? { envFile: resolve(envFile) } : {}),
    ...(dataDir ? { dataDir: resolve(dataDir) } : {}),
    ...(againstSchema !== undefined ? { againstSchema } : {}),
    ...(maxSnapshotBytes !== undefined ? { maxSnapshotBytes } : {}),
    timeoutMs,
    ...(keepSnapshot ? { keepSnapshot: true } : {}),
    ...(sourceLabel ? { sourceLabel } : {}),
    env,
  });

  if (asJson) {
    console.log(JSON.stringify(outcome.result, null, 2));
  } else if (outcome.exitCode === 0) {
    console.log(formatPreflightHuman(outcome.result));
  } else {
    console.error(formatPreflightHuman(outcome.result));
  }
  return outcome.exitCode;
}

async function runUpdate(args: string[], env: NodeJS.ProcessEnv): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args,
      allowPositionals: true,
      options: {
        wait: { type: 'boolean' },
        'wait-probation': { type: 'boolean' },
        timeout: { type: 'string' },
        retry: { type: 'boolean' },
        force: { type: 'boolean' },
        probation: { type: 'string' },
        'allow-irreversible-migration': { type: 'boolean' },
        'skip-preflight': { type: 'boolean' },
        'preflight-timeout': { type: 'string' },
        'max-snapshot-bytes': { type: 'string' },
        link: { type: 'boolean' },
        sha256: { type: 'string' },
        'slots-dir': { type: 'string' },
        config: { type: 'string' },
        'data-dir': { type: 'string' },
        json: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (e) {
    throw new ConfigError((e as Error).message);
  }
  const { values, positionals } = parsed;
  if (boolVal(values, 'help')) {
    console.log(HOST_UPDATE_USAGE);
    return 0;
  }
  const source = positionals[0];
  if (!source) {
    throw new ConfigError('aio host update: <source> is required (directory, .tar.gz/.tgz, or manifest URL/path)');
  }

  const asJson = boolVal(values, 'json');
  const wait = boolVal(values, 'wait');
  const waitProbation = boolVal(values, 'wait-probation');
  const retry = boolVal(values, 'retry');
  const force = boolVal(values, 'force');
  const allowIrreversibleMigration = boolVal(values, 'allow-irreversible-migration');
  const skipPreflight = boolVal(values, 'skip-preflight');
  const preflightTimeoutMs = parseDurOpt(strVal(values, 'preflight-timeout'), '--preflight-timeout');
  const maxBytesRaw = strVal(values, 'max-snapshot-bytes');
  const maxSnapshotBytes =
    maxBytesRaw !== undefined ? parseByteSize(maxBytesRaw, '--max-snapshot-bytes') : undefined;
  const link = boolVal(values, 'link');
  const sha256 = strVal(values, 'sha256');
  const probationMs = parseDurOpt(strVal(values, 'probation'), '--probation');
  const explicitTimeoutMs = parseDurOpt(strVal(values, 'timeout'), '--timeout');
  const baseTimeoutMs = waitProbation ? (probationMs ?? 600_000) + 120_000 : 120_000;
  const timeoutMs = explicitTimeoutMs ?? Math.max(baseTimeoutMs, (preflightTimeoutMs ?? 120_000) + 60_000);

  const slotsDir = resolveSlotsDirForCmd(values, env);
  const client = new KeeperControlClient(keeperSocketPath(slotsDir));

  // Resolve local filesystem paths so keeper (whose cwd may be slots/a) finds relative sources.
  const normalizedSource = /^https?:\/\//i.test(source) ? source : resolve(source);

  try {
    const resp = await client.update(
      {
        source: normalizedSource,
        ...(sha256 ? { sha256 } : {}),
        ...(link ? { link: true } : {}),
        ...(retry ? { retry: true } : {}),
        ...(force ? { force: true } : {}),
        ...(probationMs !== undefined ? { probationMs } : {}),
        ...(allowIrreversibleMigration ? { allowIrreversibleMigration: true } : {}),
        ...(skipPreflight ? { skipPreflight: true } : {}),
        ...(preflightTimeoutMs !== undefined ? { preflightTimeoutMs } : {}),
        ...(maxSnapshotBytes !== undefined ? { maxSnapshotBytes } : {}),
        ...(wait ? { wait: true } : {}),
        ...(waitProbation ? { waitProbation: true } : {}),
      },
      {
        timeoutMs,
        onProgress: asJson
          ? undefined
          : (ev) => {
              const msg = ev.message ? `: ${ev.message}` : '';
              console.error(`[host] ${ev.event}${msg}`);
              if (ev.event === 'preflight_ok' && ev.data?.preflight) {
                const pf = ev.data.preflight as HostPreflightResult;
                if (pf.schema && !pf.schema.rollbackCompatible && pf.schema.rollbackWarning) {
                  console.error(`[host] warning: ${pf.schema.rollbackWarning}`);
                }
                if (pf.restoreFailures.length > 0) {
                  console.error(
                    `[host] preflight met ${pf.restoreFailures.length} unrestorable item(s) (non-fatal per RS-10):`,
                  );
                  for (const f of pf.restoreFailures) {
                    const scope = f.tenant ? `[tenant:${f.tenant}] ` : '';
                    console.error(`  - ${scope}[${f.kind}] ${f.key} (${f.code}): ${f.reason}`);
                  }
                }
              }
            },
      },
    );

    const preflightData = resp.data?.preflight as HostPreflightResult | undefined;

    if (!resp.ok) {
      return emitErrorOutput(asJson, {
        code: resp.code ?? 'update_failed',
        message: resp.error ?? 'update failed',
        exitCode: resp.exitCode || 1,
        hint: resp.hint,
        status: resp.status,
        ...(preflightData ? { preflight: preflightData } : {}),
      });
    }

    if (asJson) {
      console.log(
        JSON.stringify(
          {
            ok: true,
            status: resp.status,
            ...(preflightData ? { preflight: preflightData } : {}),
          },
          null,
          2,
        ),
      );
    } else if (resp.status) {
      console.log(formatHumanStatus(resp.status));
    } else {
      console.log('ok');
    }
    return resp.exitCode;
  } catch (err) {
    if (err instanceof KeeperControlError) {
      return emitErrorOutput(asJson, {
        code: err.code,
        message: err.message,
        exitCode: err.exitCode,
        hint: err.hint,
      });
    }
    throw err;
  }
}

async function runReload(args: string[], env: NodeJS.ProcessEnv): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args,
      allowPositionals: true,
      options: {
        wait: { type: 'boolean' },
        'wait-probation': { type: 'boolean' },
        timeout: { type: 'string' },
        probation: { type: 'string' },
        'skip-preflight': { type: 'boolean' },
        'preflight-timeout': { type: 'string' },
        'max-snapshot-bytes': { type: 'string' },
        'slots-dir': { type: 'string' },
        config: { type: 'string' },
        'data-dir': { type: 'string' },
        json: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (e) {
    throw new ConfigError((e as Error).message);
  }
  const { values, positionals } = parsed;
  if (boolVal(values, 'help')) {
    console.log(HOST_RELOAD_USAGE);
    return 0;
  }
  if (positionals.length > 0) {
    throw new ConfigError(`aio host reload: unexpected positional argument ${JSON.stringify(positionals[0])}`);
  }

  const asJson = boolVal(values, 'json');
  const wait = boolVal(values, 'wait');
  const waitProbation = boolVal(values, 'wait-probation');
  const skipPreflight = boolVal(values, 'skip-preflight');
  const preflightTimeoutMs = parseDurOpt(strVal(values, 'preflight-timeout'), '--preflight-timeout');
  const maxBytesRaw = strVal(values, 'max-snapshot-bytes');
  const maxSnapshotBytes =
    maxBytesRaw !== undefined ? parseByteSize(maxBytesRaw, '--max-snapshot-bytes') : undefined;
  const probationMs = parseDurOpt(strVal(values, 'probation'), '--probation');
  const explicitTimeoutMs = parseDurOpt(strVal(values, 'timeout'), '--timeout');
  const baseTimeoutMs = waitProbation ? (probationMs ?? 600_000) + 120_000 : 120_000;
  const timeoutMs = explicitTimeoutMs ?? Math.max(baseTimeoutMs, (preflightTimeoutMs ?? 120_000) + 60_000);

  const slotsDir = resolveSlotsDirForCmd(values, env);
  const client = new KeeperControlClient(keeperSocketPath(slotsDir));

  try {
    const resp = await client.reload(
      {
        ...(probationMs !== undefined ? { probationMs } : {}),
        ...(skipPreflight ? { skipPreflight: true } : {}),
        ...(preflightTimeoutMs !== undefined ? { preflightTimeoutMs } : {}),
        ...(maxSnapshotBytes !== undefined ? { maxSnapshotBytes } : {}),
        ...(wait ? { wait: true } : {}),
        ...(waitProbation ? { waitProbation: true } : {}),
      },
      {
        timeoutMs,
        onProgress: asJson
          ? undefined
          : (ev) => {
              const msg = ev.message ? `: ${ev.message}` : '';
              console.error(`[host] ${ev.event}${msg}`);
              if (ev.event === 'preflight_ok' && ev.data?.preflight) {
                const pf = ev.data.preflight as HostPreflightResult;
                if (pf.restoreFailures.length > 0) {
                  console.error(
                    `[host] preflight met ${pf.restoreFailures.length} unrestorable item(s) (non-fatal per RS-10):`,
                  );
                  for (const f of pf.restoreFailures) {
                    const scope = f.tenant ? `[tenant:${f.tenant}] ` : '';
                    console.error(`  - ${scope}[${f.kind}] ${f.key} (${f.code}): ${f.reason}`);
                  }
                }
              }
            },
      },
    );

    const preflightData = resp.data?.preflight as HostPreflightResult | undefined;

    if (!resp.ok) {
      return emitErrorOutput(asJson, {
        code: resp.code ?? 'reload_failed',
        message: resp.error ?? 'reload failed',
        exitCode: resp.exitCode || 1,
        hint: resp.hint,
        status: resp.status,
        ...(preflightData ? { preflight: preflightData } : {}),
      });
    }

    if (asJson) {
      console.log(
        JSON.stringify(
          {
            ok: true,
            status: resp.status,
            ...(preflightData ? { preflight: preflightData } : {}),
          },
          null,
          2,
        ),
      );
    } else if (resp.status) {
      console.log(formatHumanStatus(resp.status));
    } else {
      console.log('ok');
    }
    return resp.exitCode;
  } catch (err) {
    if (err instanceof KeeperControlError) {
      return emitErrorOutput(asJson, {
        code: err.code,
        message: err.message,
        exitCode: err.exitCode,
        hint: err.hint,
      });
    }
    throw err;
  }
}

async function runRollback(args: string[], env: NodeJS.ProcessEnv): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args,
      allowPositionals: true,
      options: {
        wait: { type: 'boolean' },
        'wait-probation': { type: 'boolean' },
        timeout: { type: 'string' },
        'slots-dir': { type: 'string' },
        config: { type: 'string' },
        'data-dir': { type: 'string' },
        json: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (e) {
    throw new ConfigError((e as Error).message);
  }
  const { values } = parsed;
  if (boolVal(values, 'help')) {
    console.log(HOST_USAGE);
    return 0;
  }

  const asJson = boolVal(values, 'json');
  const wait = boolVal(values, 'wait');
  const waitProbation = boolVal(values, 'wait-probation');
  const explicitTimeoutMs = parseDurOpt(strVal(values, 'timeout'), '--timeout');
  const timeoutMs = explicitTimeoutMs ?? (waitProbation ? 720_000 : 120_000);

  const slotsDir = resolveSlotsDirForCmd(values, env);
  const client = new KeeperControlClient(keeperSocketPath(slotsDir));

  try {
    const resp = await client.rollback(
      {
        ...(wait ? { wait: true } : {}),
        ...(waitProbation ? { waitProbation: true } : {}),
      },
      {
        timeoutMs,
        onProgress: asJson
          ? undefined
          : (ev) => {
              const msg = ev.message ? `: ${ev.message}` : '';
              console.error(`[host] ${ev.event}${msg}`);
            },
      },
    );

    if (!resp.ok) {
      return emitErrorOutput(asJson, {
        code: resp.code ?? 'rollback_failed',
        message: resp.error ?? 'rollback failed',
        exitCode: resp.exitCode || 1,
        hint: resp.hint,
        status: resp.status,
      });
    }

    if (asJson) {
      console.log(JSON.stringify({ ok: true, status: resp.status }, null, 2));
    } else if (resp.status) {
      console.log(formatHumanStatus(resp.status));
    } else {
      console.log('ok');
    }
    return resp.exitCode;
  } catch (err) {
    if (err instanceof KeeperControlError) {
      return emitErrorOutput(asJson, {
        code: err.code,
        message: err.message,
        exitCode: err.exitCode,
        hint: err.hint,
      });
    }
    throw err;
  }
}

async function runRestoreBackup(args: string[], env: NodeJS.ProcessEnv): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args,
      allowPositionals: true,
      options: {
        'to-slot': { type: 'string' },
        yes: { type: 'boolean' },
        timeout: { type: 'string' },
        'slots-dir': { type: 'string' },
        config: { type: 'string' },
        'data-dir': { type: 'string' },
        json: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (e) {
    throw new ConfigError((e as Error).message);
  }
  const { values, positionals } = parsed;
  if (boolVal(values, 'help')) {
    console.log(HOST_USAGE);
    return 0;
  }

  const asJson = boolVal(values, 'json');
  const backupDir = positionals[0];
  if (!backupDir) {
    throw new ConfigError('aio host restore-backup: <dir> is required');
  }
  const toSlotRaw = strVal(values, 'to-slot');
  if (toSlotRaw !== 'a' && toSlotRaw !== 'b') {
    throw new ConfigError('aio host restore-backup: --to-slot must be "a" or "b"');
  }
  const toSlot: SlotId = toSlotRaw;

  if (!boolVal(values, 'yes')) {
    return emitErrorOutput(asJson, {
      code: 'confirmation_required',
      message: `restoring backup ${backupDir} to slot ${toSlot} will stop the daemon and overwrite live SQLite databases (discarding any rows written after the backup was taken)`,
      exitCode: 2,
      hint: `pass --yes to confirm: aio host restore-backup ${backupDir} --to-slot ${toSlot} --yes`,
    });
  }

  const timeoutMs = parseDurOpt(strVal(values, 'timeout'), '--timeout') ?? 120_000;
  const slotsDir = resolveSlotsDirForCmd(values, env);
  const client = new KeeperControlClient(keeperSocketPath(slotsDir));

  try {
    const resp = await client.restoreBackup(
      { backupDir: resolve(backupDir), toSlot },
      {
        timeoutMs,
        onProgress: asJson
          ? undefined
          : (ev) => {
              const msg = ev.message ? `: ${ev.message}` : '';
              console.error(`[host] ${ev.event}${msg}`);
            },
      },
    );

    if (!resp.ok) {
      return emitErrorOutput(asJson, {
        code: resp.code ?? 'restore_failed',
        message: resp.error ?? 'restore-backup failed',
        exitCode: resp.exitCode || 1,
        hint: resp.hint,
        status: resp.status,
      });
    }

    if (asJson) {
      console.log(
        JSON.stringify(
          { ok: true, status: resp.status, ...(resp.data ? { data: resp.data } : {}) },
          null,
          2,
        ),
      );
    } else if (resp.status) {
      console.log(formatHumanStatus(resp.status));
    } else {
      console.log('ok');
    }
    return resp.exitCode;
  } catch (err) {
    if (err instanceof KeeperControlError) {
      return emitErrorOutput(asJson, {
        code: err.code,
        message: err.message,
        exitCode: err.exitCode,
        hint: err.hint,
      });
    }
    throw err;
  }
}

async function runKeeperReload(args: string[], env: NodeJS.ProcessEnv): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args,
      allowPositionals: true,
      options: {
        timeout: { type: 'string' },
        'slots-dir': { type: 'string' },
        config: { type: 'string' },
        'data-dir': { type: 'string' },
        json: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (e) {
    throw new ConfigError((e as Error).message);
  }
  const { values } = parsed;
  if (boolVal(values, 'help')) {
    console.log(HOST_USAGE);
    return 0;
  }

  const asJson = boolVal(values, 'json');
  const timeoutMs = parseDurOpt(strVal(values, 'timeout'), '--timeout') ?? 30_000;
  const slotsDir = resolveSlotsDirForCmd(values, env);
  const client = new KeeperControlClient(keeperSocketPath(slotsDir));
  const startedAt = Date.now();

  try {
    const resp = await client.keeperReload({ timeoutMs });
    if (!resp.ok) {
      return emitErrorOutput(asJson, {
        code: resp.code ?? 'reload_failed',
        message: resp.error ?? 'keeper-reload failed',
        exitCode: resp.exitCode || 1,
        hint: resp.hint,
        status: resp.status,
      });
    }

    const remainingMs = Math.max(1_000, timeoutMs - (Date.now() - startedAt));
    const readyStatus = await client.waitForReady({
      timeoutMs: remainingMs,
      pollMs: 100,
      predicate: (s) => s.state === 'steady' && s.keeperRestartNeeded === false,
    });

    if (asJson) {
      console.log(JSON.stringify({ ok: true, reloaded: true, status: readyStatus }, null, 2));
    } else {
      console.log(
        `keeper reloaded: v${readyStatus.keeperVersion} (pid ${readyStatus.keeperPid}), state=${readyStatus.state}, active=${readyStatus.activeSlot ?? 'none'}`,
      );
    }
    return 0;
  } catch (err) {
    if (err instanceof KeeperControlError) {
      return emitErrorOutput(asJson, {
        code: err.code,
        message: err.message,
        exitCode: err.exitCode,
        hint: err.hint,
      });
    }
    throw err;
  }
}

async function runVersion(args: string[], env: NodeJS.ProcessEnv): Promise<number> {
  let parsed;
  try {
    parsed = parseArgs({
      args,
      allowPositionals: true,
      options: {
        json: { type: 'boolean' },
        help: { type: 'boolean', short: 'h' },
      },
    });
  } catch (e) {
    throw new ConfigError((e as Error).message);
  }
  if (boolVal(parsed.values, 'help')) {
    console.log(HOST_USAGE);
    return 0;
  }
  return printHostVersion(boolVal(parsed.values, 'json'), env);
}

/**
 * Entry point for `aio host <subcommand> ...`.
 * Receives `argv` after `--tenant` stripping (with `host` still present).
 */
export async function runHostCommand(argv: string[], env: NodeJS.ProcessEnv = process.env): Promise<number> {
  const { sub, subArgs } = extractHostSubcommand(argv);
  if (!sub || sub === 'help' || sub === '--help' || sub === '-h') {
    console.log(HOST_USAGE);
    return 0;
  }

  switch (sub) {
    case 'keep':
      return runKeep(subArgs, env);
    case 'status':
      return runStatus(subArgs, env);
    case 'check':
      return runCheck(subArgs, env);
    case 'preflight':
      return runPreflight(subArgs, env);
    case 'update':
      return runUpdate(subArgs, env);
    case 'reload':
      return runReload(subArgs, env);
    case 'rollback':
      return runRollback(subArgs, env);
    case 'restore-backup':
      return runRestoreBackup(subArgs, env);
    case 'version':
      return runVersion(subArgs, env);
    case 'keeper-reload':
      return runKeeperReload(subArgs, env);
    default:
      throw new ConfigError(`unknown host subcommand ${JSON.stringify(sub)} (run \`aio host --help\`)`);
  }
}
