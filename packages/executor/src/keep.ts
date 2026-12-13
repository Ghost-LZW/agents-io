import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  KeeperControlClient,
  KeeperControlError,
  KeeperSupervisor,
  keeperSocketPath,
  readCurrentSlot,
  readSlotMeta,
  resolveReleaseRoot,
  StageError,
} from '@agents-io/keeper';
import type { HostSlotsStatus } from '@agents-io/protocol';
import { reachSocketPathFor, registerRunningExecutor, sessionFilesDir } from '@agents-io/protocol/lite';
import { defaultSlotsDir } from './paths.js';
import { EXECUTOR_SLOT_PROFILE, getExecutorBuildInfo } from './slot-profile.js';

export const DEFAULT_EXECUTOR_PROBATION_MS = 60_000;

/** Parse a duration string (`500ms`, `60s`, `5m`, `1h`, or bare integer ms). */
export function parseDurationMs(raw: string): number {
  const trimmed = raw.trim();
  const m = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)?$/i.exec(trimmed);
  if (!m) {
    throw new Error(`invalid duration ${JSON.stringify(raw)}`);
  }
  const num = Number(m[1]);
  const unit = (m[2] ?? 'ms').toLowerCase();
  const mult =
    unit === 'ms'
      ? 1
      : unit === 's'
        ? 1_000
        : unit === 'm'
          ? 60_000
          : unit === 'h'
            ? 3_600_000
            : 86_400_000;
  const ms = Math.round(num * mult);
  if (!Number.isFinite(ms) || ms < 0) {
    throw new Error(`duration out of range: ${JSON.stringify(raw)}`);
  }
  return ms;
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

export function formatHumanKeeperStatus(s: HostSlotsStatus): string {
  const lines: string[] = [];
  lines.push(
    `state: ${s.state}  active: ${s.activeSlot ?? 'none'}  current: ${s.currentSymlink ?? 'none'}`,
  );
  if (s.startup) {
    lines.push(formatStartupLine(s.startup));
  }
  const reloadHint = s.keeperRestartNeeded
    ? `, reload needed: aio exec keeper-reload${s.keeperRestartReason ? ` (${s.keeperRestartReason})` : ''}`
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
    lines.push(`slot ${id}: v${slot.version}${tags.length ? ` (${tags.join(', ')})` : ''}`);
  }
  if (s.probation) {
    lines.push(
      `probation: v${s.probation.version} from v${s.probation.fromVersion} (${formatDurationShort(s.probation.remainingMs)} left, probes ok=${s.probation.healthyProbes} misses=${s.probation.consecutiveMisses})`,
    );
  }
  if (s.lastHandover) {
    const gap =
      s.lastHandover.consumerGapMs !== undefined
        ? `, gap ${s.lastHandover.consumerGapMs}ms`
        : '';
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
  return lines.join('\n');
}

function emitErrorOutput(
  prog: string,
  asJson: boolean,
  err: { code: string; message: string; exitCode: number; hint?: string; status?: HostSlotsStatus },
): number {
  if (asJson) {
    process.stdout.write(
      JSON.stringify(
        {
          ok: false,
          code: err.code,
          error: err.message,
          ...(err.hint ? { hint: err.hint } : {}),
          ...(err.status ? { status: err.status } : {}),
        },
        null,
        2,
      ) + '\n',
    );
  } else {
    process.stderr.write(`${prog}: ${err.message}\n`);
    if (err.hint) process.stderr.write(`hint: ${err.hint}\n`);
  }
  return err.exitCode;
}

export async function queryKeeperStatus(
  slotsDir: string,
  timeoutMs = 5_000,
): Promise<{ ok: true; status: HostSlotsStatus } | { ok: false; err: { code: string; message: string; exitCode: number; hint?: string } }> {
  const kSock = keeperSocketPath(slotsDir);
  try {
    const client = new KeeperControlClient(kSock, { commandHintPrefix: 'aio exec' });
    const resp = await client.status({ timeoutMs });
    if (resp.ok && resp.status) {
      return { ok: true, status: resp.status };
    }
    return {
      ok: false,
      err: {
        code: resp.code ?? 'error',
        message: resp.error ?? 'failed to query keeper status',
        exitCode: resp.exitCode || 1,
        hint: resp.hint,
      },
    };
  } catch (err) {
    if (err instanceof KeeperControlError) {
      return {
        ok: false,
        err: { code: err.code, message: err.message, exitCode: err.exitCode, hint: err.hint },
      };
    }
    return {
      ok: false,
      err: { code: 'no_keeper', message: (err as Error).message, exitCode: 69 },
    };
  }
}

export function runVersionCommand(opts: {
  json: boolean;
  env?: NodeJS.ProcessEnv;
  prog?: string;
}): number {
  const env = opts.env ?? process.env;
  const prog = opts.prog ?? 'aio-exec';
  try {
    const info = getExecutorBuildInfo(env);
    if (opts.json) {
      process.stdout.write(
        JSON.stringify(
          {
            version: info.version,
            schemaVersion: info.schemaVersion,
            minReaderVersion: info.minReaderVersion,
            keeperProtocol: info.keeperProtocol,
            ...(info.keeperFingerprint ? { keeperFingerprint: info.keeperFingerprint } : {}),
          },
          null,
          2,
        ) + '\n',
      );
    } else {
      process.stdout.write(
        `${prog} ${info.version} (schema ${info.schemaVersion}, min-reader ${info.minReaderVersion}, keeper-protocol ${info.keeperProtocol})\n`,
      );
    }
    return 0;
  } catch (err) {
    return emitErrorOutput(prog, opts.json, {
      code: 'version_error',
      message: (err as Error).message,
      exitCode: 1,
    });
  }
}

/**
 * Strictly read-only pre-flight check (`aio exec check`):
 * validates config, loads configured harness runtime modules, and reads release version,
 * with ZERO state locks, ZERO journal opens, and ZERO host dials.
 */
export async function runCheckCommand(opts: {
  configPath: string;
  stateDir: string;
  json: boolean;
  env?: NodeJS.ProcessEnv;
  prog?: string;
}): Promise<number> {
  const env = opts.env ?? process.env;
  const prog = opts.prog ?? 'aio-exec';
  let info: ReturnType<typeof getExecutorBuildInfo> | undefined;

  try {
    info = getExecutorBuildInfo(env);
    const { loadConfig } = await import('./config.js');
    const cfg = await loadConfig(opts.configPath, env, {
      sessionFiles: sessionFilesDir(opts.stateDir),
      stateDir: opts.stateDir,
    });

    if (opts.json) {
      process.stdout.write(
        JSON.stringify(
          {
            ok: true,
            version: info.version,
            schemaVersion: info.schemaVersion,
            minReaderVersion: info.minReaderVersion,
            keeperProtocol: info.keeperProtocol,
            stateDir: opts.stateDir,
            configPath: opts.configPath,
            hosts: Object.keys(cfg.hosts),
            harnesses: [...cfg.instances.keys()],
          },
          null,
          2,
        ) + '\n',
      );
    } else {
      process.stdout.write(
        `ok: v${info.version} (hosts: ${Object.keys(cfg.hosts).length}, harnesses: ${cfg.instances.size})\n`,
      );
    }
    return 0;
  } catch (err) {
    const reason = (err as Error).message;
    if (opts.json) {
      process.stdout.write(
        JSON.stringify(
          {
            ok: false,
            code: 'check_failed',
            reason,
            ...(info ? { version: info.version } : {}),
            schemaVersion: EXECUTOR_SLOT_PROFILE.defaultSchemaVersion,
            minReaderVersion: EXECUTOR_SLOT_PROFILE.defaultMinReaderVersion,
          },
          null,
          2,
        ) + '\n',
      );
    } else {
      process.stderr.write(`${prog} check: ${reason}\n`);
    }
    return 1;
  }
}

export async function runKeepCommand(opts: {
  slotsDir?: string;
  stateDir: string;
  configPath: string;
  seedDir?: string;
  link?: boolean;
  probation?: string;
  verbose?: boolean;
  env?: NodeJS.ProcessEnv;
  prog?: string;
}): Promise<number> {
  const env = opts.env ?? process.env;
  const prog = opts.prog ?? 'aio-exec';
  const resolvedStateDir = resolve(opts.stateDir);
  const resolvedConfigPath = resolve(opts.configPath);
  const resolvedSlotsDir = opts.slotsDir ? resolve(opts.slotsDir) : defaultSlotsDir(resolvedStateDir);

  let probationMs: number;
  try {
    if (opts.probation !== undefined) {
      probationMs = parseDurationMs(opts.probation);
    } else {
      const envProb = env.AIO_EXEC_PROBATION_MS?.trim() ?? env.AIO_KEEPER_PROBATION_MS?.trim();
      probationMs = envProb ? parseDurationMs(envProb) : DEFAULT_EXECUTOR_PROBATION_MS;
    }
  } catch (err) {
    process.stderr.write(`${prog} keep: --probation: ${(err as Error).message}\n`);
    return 2;
  }

  let effectiveSeedDir: string | undefined;
  let effectiveSeedLink = false;
  if (opts.seedDir) {
    effectiveSeedDir = resolve(opts.seedDir);
    effectiveSeedLink = opts.link === true;
  } else {
    const current = readCurrentSlot(resolvedSlotsDir);
    const currentMeta = current ? readSlotMeta(resolvedSlotsDir, current) : null;
    if (!current || !currentMeta) {
      const ownRoot = resolveReleaseRoot({ env });
      if (ownRoot && existsSync(join(ownRoot, 'release.json'))) {
        // Safe auto-seed only from an explicit packaged release root carrying `release.json`.
        effectiveSeedDir = ownRoot;
        effectiveSeedLink = false;
      } else {
        process.stderr.write(
          `${prog} keep: no active slot in ${resolvedSlotsDir} and no release.json at own root; pass --seed <dir> --link in a dev checkout\n`,
        );
        return 2;
      }
    }
  }

  const originalKeepArgs: string[] = [
    '--slots-dir',
    resolvedSlotsDir,
    '--state',
    resolvedStateDir,
    '--config',
    resolvedConfigPath,
  ];
  if (opts.probation !== undefined) originalKeepArgs.push('--probation', opts.probation);
  if (opts.seedDir) originalKeepArgs.push('--seed', resolve(opts.seedDir));
  if (opts.link) originalKeepArgs.push('--link');
  if (opts.verbose) originalKeepArgs.push('--verbose');

  let info: ReturnType<typeof getExecutorBuildInfo>;
  try {
    info = getExecutorBuildInfo(env);
  } catch (err) {
    process.stderr.write(`${prog} keep: ${(err as Error).message}\n`);
    return 2;
  }

  let resolveRunExit: ((code: number) => void) | null = null;
  let registration: { unregister(): void } | undefined;
  let ownerGone = false;
  const supervisor = new KeeperSupervisor({
    profile: EXECUTOR_SLOT_PROFILE,
    slotsDir: resolvedSlotsDir,
    stateDir: resolvedStateDir,
    configPath: resolvedConfigPath,
    probationMs,
    ...(effectiveSeedDir ? { seedDir: effectiveSeedDir } : {}),
    ...(effectiveSeedLink ? { seedLink: true } : {}),
    ...(opts.verbose ? { daemonArgs: ['--verbose'] } : {}),
    originalKeepArgs,
    keeperVersion: info.version,
    ...(info.keeperFingerprint ? { keeperFingerprint: info.keeperFingerprint } : {}),
    installSignalHandlers: false,
    recoverCurrentAfterRescueTimeout: true,
    onRescueExitTimeout: (pid) => {
      try {
        supervisor.noteExit(`executor rescue timed out waiting for pid ${pid} to exit after SIGKILL`);
        registration?.unregister();
      } finally {
        process.exit(1);
      }
    },
    // The slots dir or keeper.sock is gone (watchOwnership): nothing can reach this keeper again.
    onOwnerGone: (reason) => {
      process.stderr.write(`[keeper] ${reason}: stopped the executor and exiting\n`);
      ownerGone = true;
      registration?.unregister();
      resolveRunExit?.(0);
    },
    onFatalReloadError: (err) => {
      registration?.unregister();
      process.stderr.write(`[keeper] fatal keeper-reload execve error: ${err.message}\n`);
      resolveRunExit?.(1);
    },
  });

  try {
    await supervisor.start();
  } catch (err) {
    if (err instanceof KeeperControlError) {
      process.stderr.write(`${prog} keep: ${err.message}\n`);
      if (err.hint) process.stderr.write(`hint: ${err.hint}\n`);
      return err.exitCode;
    }
    if (err instanceof StageError) {
      process.stderr.write(`${prog} keep: ${err.message}\n`);
      return err.exitCode;
    }
    throw err;
  }

  try {
    registration = registerRunningExecutor(
      {
        stateDir: resolvedStateDir,
        slotsDir: resolvedSlotsDir,
        configPath: resolvedConfigPath,
        reachSocket: reachSocketPathFor(resolvedStateDir),
        keeperSocket: supervisor.socketPath,
      },
      env,
    );
  } catch (err) {
    process.stderr.write(
      `[keeper] warning: failed to register running executor for default lookup: ${(err as Error).message}\n`,
    );
  }

  // `aio` for the agents here: the executor makes sure of it at each start (agent-tools.ts), and reports it.

  const st = supervisor.getStatus();
  process.stderr.write(
    `[keeper] v${st.keeperVersion} (pid ${process.pid}) listening on ${supervisor.socketPath}; state=${st.state} active=${st.activeSlot ?? 'none'}\n`,
  );

  if (ownerGone) {
    registration?.unregister();
    return 0;
  }
  return await new Promise<number>((resolveExit) => {
    resolveRunExit = resolveExit;
    let stopping = false;
    const shutdown = (sig: 'SIGTERM' | 'SIGINT') => {
      if (stopping) {
        registration?.unregister();
        process.exit(130);
      }
      stopping = true;
      registration?.unregister();
      process.stderr.write(`[keeper] ${sig}: draining active executor and stopping\n`);
      void supervisor
        .stop()
        .then(() => resolveExit(sig === 'SIGINT' ? 130 : 0))
        .catch((err: Error) => {
          process.stderr.write(`[keeper] error during shutdown: ${err.message}\n`);
          resolveExit(1);
        });
    };
    process.on('SIGTERM', () => shutdown('SIGTERM'));
    process.on('SIGINT', () => shutdown('SIGINT'));
  });
}

export async function runUpdateCommand(opts: {
  source?: string;
  sha256?: string;
  force?: boolean;
  retry?: boolean;
  wait?: boolean;
  waitProbation?: boolean;
  link?: boolean;
  probation?: string;
  timeout?: string;
  slotsDir?: string;
  stateDir: string;
  json: boolean;
  prog?: string;
}): Promise<number> {
  const prog = opts.prog ?? 'aio-exec';
  if (!opts.source) {
    return emitErrorOutput(prog, opts.json, {
      code: 'usage',
      message: `${prog} update: <source> is required (directory, .tar.gz/.tgz, or manifest URL/path)`,
      exitCode: 2,
    });
  }

  let probationMs: number | undefined;
  let explicitTimeoutMs: number | undefined;
  try {
    if (opts.probation !== undefined) probationMs = parseDurationMs(opts.probation);
    if (opts.timeout !== undefined) explicitTimeoutMs = parseDurationMs(opts.timeout);
  } catch (err) {
    return emitErrorOutput(prog, opts.json, {
      code: 'usage',
      message: (err as Error).message,
      exitCode: 2,
    });
  }

  const timeoutMs =
    explicitTimeoutMs ??
    (opts.waitProbation ? (probationMs ?? DEFAULT_EXECUTOR_PROBATION_MS) + 120_000 : 120_000);
  const resolvedSlotsDir = opts.slotsDir ? resolve(opts.slotsDir) : defaultSlotsDir(opts.stateDir);
  const client = new KeeperControlClient(keeperSocketPath(resolvedSlotsDir), {
    commandHintPrefix: 'aio exec',
  });
  const normalizedSource = /^https?:\/\//i.test(opts.source) ? opts.source : resolve(opts.source);

  try {
    const resp = await client.update(
      {
        source: normalizedSource,
        ...(opts.sha256 ? { sha256: opts.sha256 } : {}),
        ...(opts.link ? { link: true } : {}),
        ...(opts.retry ? { retry: true } : {}),
        ...(opts.force ? { force: true } : {}),
        ...(probationMs !== undefined ? { probationMs } : {}),
        ...(opts.wait ? { wait: true } : {}),
        ...(opts.waitProbation ? { waitProbation: true } : {}),
      },
      {
        timeoutMs,
        onProgress: opts.json
          ? undefined
          : (ev) => {
              const msg = ev.message ? `: ${ev.message}` : '';
              process.stderr.write(`[exec] ${ev.event}${msg}\n`);
            },
      },
    );

    if (!resp.ok) {
      return emitErrorOutput(prog, opts.json, {
        code: resp.code ?? 'update_failed',
        message: resp.error ?? 'update failed',
        exitCode: resp.exitCode || 1,
        hint: resp.hint,
        status: resp.status,
      });
    }

    if (opts.json) {
      process.stdout.write(JSON.stringify({ ok: true, status: resp.status }, null, 2) + '\n');
    } else if (resp.status) {
      process.stdout.write(formatHumanKeeperStatus(resp.status) + '\n');
    } else {
      process.stdout.write('ok\n');
    }
    return resp.exitCode;
  } catch (err) {
    if (err instanceof KeeperControlError) {
      return emitErrorOutput(prog, opts.json, {
        code: err.code,
        message: err.message,
        exitCode: err.exitCode,
        hint: err.hint,
      });
    }
    throw err;
  }
}

export async function runReloadCommand(opts: {
  wait?: boolean;
  waitProbation?: boolean;
  probation?: string;
  timeout?: string;
  slotsDir?: string;
  stateDir: string;
  json: boolean;
  prog?: string;
}): Promise<number> {
  const prog = opts.prog ?? 'aio-exec';
  let probationMs: number | undefined;
  let explicitTimeoutMs: number | undefined;
  try {
    if (opts.probation !== undefined) probationMs = parseDurationMs(opts.probation);
    if (opts.timeout !== undefined) explicitTimeoutMs = parseDurationMs(opts.timeout);
  } catch (err) {
    return emitErrorOutput(prog, opts.json, {
      code: 'usage',
      message: (err as Error).message,
      exitCode: 2,
    });
  }

  const timeoutMs =
    explicitTimeoutMs ??
    (opts.waitProbation ? (probationMs ?? DEFAULT_EXECUTOR_PROBATION_MS) + 120_000 : 120_000);
  const resolvedSlotsDir = opts.slotsDir ? resolve(opts.slotsDir) : defaultSlotsDir(opts.stateDir);
  const client = new KeeperControlClient(keeperSocketPath(resolvedSlotsDir), {
    commandHintPrefix: 'aio exec',
  });

  try {
    const resp = await client.reload(
      {
        ...(probationMs !== undefined ? { probationMs } : {}),
        ...(opts.wait ? { wait: true } : {}),
        ...(opts.waitProbation ? { waitProbation: true } : {}),
      },
      {
        timeoutMs,
        onProgress: opts.json
          ? undefined
          : (ev) => {
              const msg = ev.message ? `: ${ev.message}` : '';
              process.stderr.write(`[exec] ${ev.event}${msg}\n`);
            },
      },
    );

    if (!resp.ok) {
      return emitErrorOutput(prog, opts.json, {
        code: resp.code ?? 'reload_failed',
        message: resp.error ?? 'reload failed',
        exitCode: resp.exitCode || 1,
        hint: resp.hint,
        status: resp.status,
      });
    }

    if (opts.json) {
      process.stdout.write(JSON.stringify({ ok: true, status: resp.status }, null, 2) + '\n');
    } else if (resp.status) {
      process.stdout.write(formatHumanKeeperStatus(resp.status) + '\n');
    } else {
      process.stdout.write('ok\n');
    }
    return resp.exitCode;
  } catch (err) {
    if (err instanceof KeeperControlError) {
      return emitErrorOutput(prog, opts.json, {
        code: err.code,
        message: err.message,
        exitCode: err.exitCode,
        hint: err.hint,
      });
    }
    throw err;
  }
}

export async function runRollbackCommand(opts: {
  wait?: boolean;
  waitProbation?: boolean;
  timeout?: string;
  slotsDir?: string;
  stateDir: string;
  json: boolean;
  prog?: string;
}): Promise<number> {
  const prog = opts.prog ?? 'aio-exec';
  let explicitTimeoutMs: number | undefined;
  try {
    if (opts.timeout !== undefined) explicitTimeoutMs = parseDurationMs(opts.timeout);
  } catch (err) {
    return emitErrorOutput(prog, opts.json, {
      code: 'usage',
      message: (err as Error).message,
      exitCode: 2,
    });
  }

  const timeoutMs = explicitTimeoutMs ?? (opts.waitProbation ? 180_000 : 120_000);
  const resolvedSlotsDir = opts.slotsDir ? resolve(opts.slotsDir) : defaultSlotsDir(opts.stateDir);
  const client = new KeeperControlClient(keeperSocketPath(resolvedSlotsDir), {
    commandHintPrefix: 'aio exec',
  });

  try {
    const resp = await client.rollback(
      {
        ...(opts.wait ? { wait: true } : {}),
        ...(opts.waitProbation ? { waitProbation: true } : {}),
      },
      {
        timeoutMs,
        onProgress: opts.json
          ? undefined
          : (ev) => {
              const msg = ev.message ? `: ${ev.message}` : '';
              process.stderr.write(`[exec] ${ev.event}${msg}\n`);
            },
      },
    );

    if (!resp.ok) {
      return emitErrorOutput(prog, opts.json, {
        code: resp.code ?? 'rollback_failed',
        message: resp.error ?? 'rollback failed',
        exitCode: resp.exitCode || 1,
        hint: resp.hint,
        status: resp.status,
      });
    }

    if (opts.json) {
      process.stdout.write(JSON.stringify({ ok: true, status: resp.status }, null, 2) + '\n');
    } else if (resp.status) {
      process.stdout.write(formatHumanKeeperStatus(resp.status) + '\n');
    } else {
      process.stdout.write('ok\n');
    }
    return resp.exitCode;
  } catch (err) {
    if (err instanceof KeeperControlError) {
      return emitErrorOutput(prog, opts.json, {
        code: err.code,
        message: err.message,
        exitCode: err.exitCode,
        hint: err.hint,
      });
    }
    throw err;
  }
}

export async function runKeeperReloadCommand(opts: {
  timeout?: string;
  slotsDir?: string;
  stateDir: string;
  json: boolean;
  prog?: string;
}): Promise<number> {
  const prog = opts.prog ?? 'aio-exec';
  let timeoutMs = 30_000;
  try {
    if (opts.timeout !== undefined) timeoutMs = parseDurationMs(opts.timeout);
  } catch (err) {
    return emitErrorOutput(prog, opts.json, {
      code: 'usage',
      message: (err as Error).message,
      exitCode: 2,
    });
  }

  const resolvedSlotsDir = opts.slotsDir ? resolve(opts.slotsDir) : defaultSlotsDir(opts.stateDir);
  const client = new KeeperControlClient(keeperSocketPath(resolvedSlotsDir), {
    commandHintPrefix: 'aio exec',
  });
  const startedAt = Date.now();

  try {
    const resp = await client.keeperReload({ timeoutMs });
    if (!resp.ok) {
      return emitErrorOutput(prog, opts.json, {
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

    if (opts.json) {
      process.stdout.write(
        JSON.stringify({ ok: true, reloaded: true, status: readyStatus }, null, 2) + '\n',
      );
    } else {
      process.stdout.write(
        `keeper reloaded: v${readyStatus.keeperVersion} (pid ${readyStatus.keeperPid}), state=${readyStatus.state}, active=${readyStatus.activeSlot ?? 'none'}\n`,
      );
    }
    return 0;
  } catch (err) {
    if (err instanceof KeeperControlError) {
      return emitErrorOutput(prog, opts.json, {
        code: err.code,
        message: err.message,
        exitCode: err.exitCode,
        hint: err.hint,
      });
    }
    throw err;
  }
}
