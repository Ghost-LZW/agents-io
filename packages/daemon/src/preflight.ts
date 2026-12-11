import { randomBytes } from 'node:crypto';
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  rmSync,
  statSync,
  statfsSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { ConfigError, type Config } from '@agents-io/kernel';
import type {
  HostPreflightRestoreFailure,
  HostPreflightResult,
  HostPreflightSchemaReport,
  HostPreflightSnapshotReport,
} from '@agents-io/protocol';
import { SchemaIncompatibleError, snapshotSqliteFile } from '@agents-io/session';
import { Gateway, loadConfig, loadConfigModules } from './defaults.js';
import { getDaemonBuildInfo } from './serve-keeper.js';
import { Tenants } from './tenants.js';

/** Default upper bound for snapshotting live SQLite state during preflight (4 GiB). */
export const DEFAULT_MAX_SNAPSHOT_BYTES = 4 * 1024 * 1024 * 1024;
/** Extra free-space headroom required on the data-dir volume beyond 1.25x live DB bytes (64 MiB). */
const MIN_DISK_HEADROOM_BYTES = 64 * 1024 * 1024;
/** Number of recent failed preflight directories to retain under `<dataDir>/preflight/`. */
const MAX_KEPT_FAILED_PREFLIGHTS = 3;

export interface LocalPreflightOptions {
  configPath?: string;
  envFile?: string;
  dataDir?: string;
  againstSchema?: number;
  maxSnapshotBytes?: number;
  timeoutMs?: number;
  keepSnapshot?: boolean;
  sourceLabel?: string;
  env?: NodeJS.ProcessEnv;
}

export interface LocalPreflightOutcome {
  exitCode: number;
  result: HostPreflightResult;
}

/** Parse a positive byte size (`4G`, `2GiB`, `512M`, `1048576`, etc.). */
export function parseByteSize(raw: string, flag = '--max-snapshot-bytes'): number {
  const trimmed = raw.trim();
  const match = /^(\d+(?:\.\d+)?)\s*(b|[kmgte]i?b?)?$/i.exec(trimmed);
  if (!match) {
    throw new ConfigError(`${flag}: invalid byte size ${JSON.stringify(raw)} (expected e.g. 512M, 4G, 4GiB, or bytes)`);
  }
  const value = Number(match[1]);
  const unit = (match[2] ?? '').toLowerCase();
  const mult =
    unit === '' || unit === 'b'
      ? 1
      : unit === 'k' || unit === 'kb' || unit === 'kib'
        ? 1024
        : unit === 'm' || unit === 'mb' || unit === 'mib'
          ? 1024 ** 2
          : unit === 'g' || unit === 'gb' || unit === 'gib'
            ? 1024 ** 3
            : unit === 't' || unit === 'tb' || unit === 'tib'
              ? 1024 ** 4
              : 1024 ** 5;
  const bytes = Math.floor(value * mult);
  if (!Number.isFinite(bytes) || bytes < 1) {
    throw new ConfigError(`${flag}: byte size must be a positive integer (got ${JSON.stringify(raw)})`);
  }
  return bytes;
}

export function resolveMaxSnapshotBytes(explicit: number | undefined, env: NodeJS.ProcessEnv): number {
  if (explicit !== undefined) return explicit;
  const raw = env.AIO_PREFLIGHT_MAX_BYTES?.trim();
  if (raw) return parseByteSize(raw, 'AIO_PREFLIGHT_MAX_BYTES');
  return DEFAULT_MAX_SNAPSHOT_BYTES;
}

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 ** 2) return `${(bytes / 1024).toFixed(1)} KiB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MiB`;
  return `${(bytes / 1024 ** 3).toFixed(2)} GiB`;
}

function sqliteLiveSize(dbPath: string): number {
  let total = 0;
  for (const p of [dbPath, `${dbPath}-wal`]) {
    try {
      if (existsSync(p)) total += statSync(p).size;
    } catch {
      // ignore transient disappearances
    }
  }
  return total;
}

function nearestExistingDir(path: string): string {
  let cur = resolve(path);
  while (!existsSync(cur)) {
    const parent = dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return cur;
}

function availableVolumeBytes(dir: string): number | undefined {
  try {
    const st = statfsSync(nearestExistingDir(dir));
    return Number(st.bavail) * Number(st.bsize);
  } catch {
    return undefined;
  }
}

function pruneOldPreflightRuns(preflightRoot: string, keepRunDir: string, keepCount = MAX_KEPT_FAILED_PREFLIGHTS): void {
  try {
    if (!existsSync(preflightRoot)) return;
    const entries = readdirSync(preflightRoot)
      .filter((name) => name.startsWith('run-'))
      .map((name) => {
        const full = join(preflightRoot, name);
        let mtimeMs = 0;
        try {
          mtimeMs = statSync(full).mtimeMs;
        } catch {
          // ignore
        }
        return { full, mtimeMs };
      })
      .sort((a, b) => b.mtimeMs - a.mtimeMs);
    let kept = 0;
    for (const e of entries) {
      if (resolve(e.full) === resolve(keepRunDir)) {
        kept++;
        continue;
      }
      if (kept < keepCount) {
        kept++;
        continue;
      }
      rmSync(e.full, { recursive: true, force: true });
    }
  } catch {
    // best-effort pruning only
  }
}

function buildRerunCommand(opts: LocalPreflightOptions): string {
  const parts = ['aio', 'host', 'preflight'];
  if (opts.sourceLabel) parts.push(opts.sourceLabel);
  if (opts.configPath) parts.push('--config', opts.configPath);
  if (opts.envFile) parts.push('--env-file', opts.envFile);
  if (opts.dataDir) parts.push('--data-dir', opts.dataDir);
  if (opts.againstSchema !== undefined) parts.push('--against-schema', String(opts.againstSchema));
  return parts.join(' ');
}

function snapshotConfigFor(base: Config, targetDir: string): Config {
  return {
    ...base,
    dataDir: targetDir,
    logPath: base.logPath === ':memory:' ? ':memory:' : join(targetDir, 'log.sqlite'),
    socketPath: join(targetDir, 'run', 'aio.sock'),
    blobs: {
      ...base.blobs,
      dir: join(targetDir, 'blobs'),
    },
    console: {
      ...base.console,
      enabled: false,
    },
  };
}

/**
 * Run live-state snapshot preflight in the current binary against a consistent read-only SQLite
 * snapshot placed under `<dataDir>/preflight/run-<ts>-<pid>-<rand>/` (same volume as live state).
 *
 * Guarantees:
 * - Zero writes to the live DB, zero `HostLock` on live state, zero channel connects, zero
 *   executor dials/accepts, zero outbox sends, zero timers/schedules firing, zero real sockets bound.
 * - Bounded in size (`maxSnapshotBytes` + free-space check): never silently skips.
 * - On `ok`: removes the scratch snapshot (unless `keepSnapshot: true`) and reports all RS-10
 *   `RestoreFailure`s, snapshot cost, schema migration time, and rollback compatibility.
 * - On `fatal`: keeps the scratch snapshot and `preflight.log` (pruning older failures to 3) so
 *   operators and agents can inspect and re-run preflight directly.
 */
export async function runLocalPreflight(opts: LocalPreflightOptions = {}): Promise<LocalPreflightOutcome> {
  const env = opts.env ?? process.env;
  const totalStart = Date.now();
  const info = getDaemonBuildInfo(env);
  const testHooks = env.AIO_TEST_HOOKS === '1';
  const maxSnapshotBytes = resolveMaxSnapshotBytes(opts.maxSnapshotBytes, env);
  const timeoutMs = opts.timeoutMs;
  const deadline = timeoutMs !== undefined && timeoutMs > 0 ? totalStart + timeoutMs : undefined;
  const rerunCommand = buildRerunCommand(opts);

  class PreflightTimeoutError extends Error {
    constructor() {
      super(`live-state preflight timed out after ${timeoutMs}ms`);
      this.name = 'PreflightTimeoutError';
    }
  }
  const checkDeadline = () => {
    if (deadline !== undefined && Date.now() >= deadline) {
      throw new PreflightTimeoutError();
    }
  };
  const withDeadline = <T>(promise: Promise<T>): Promise<T> => {
    if (deadline === undefined) return promise;
    const remaining = deadline - Date.now();
    if (remaining <= 0) return Promise.reject(new PreflightTimeoutError());
    return new Promise<T>((res, rej) => {
      const t = setTimeout(() => rej(new PreflightTimeoutError()), remaining);
      t.unref?.();
      promise.then(
        (v) => {
          clearTimeout(t);
          res(v);
        },
        (e) => {
          clearTimeout(t);
          rej(e);
        },
      );
    });
  };

  let runDir: string | undefined;
  let preflightRoot: string | undefined;
  let snapshotDir: string | undefined;
  let logPath: string | undefined;

  const appendLog = (line: string) => {
    if (!logPath) return;
    try {
      appendFileSync(logPath, `${new Date().toISOString()} ${line}\n`, { encoding: 'utf8', mode: 0o600 });
    } catch {
      // logging must never abort preflight reporting
    }
  };

  let snapshotReport: HostPreflightSnapshotReport | undefined;
  let schemaReport: HostPreflightSchemaReport | undefined;
  const restoreFailures: HostPreflightRestoreFailure[] = [];
  const tenantsList: string[] = [];

  try {
    // 1. Load live config & modules (and apply `--data-dir` override if given).
    const loadOpts = {
      ...(opts.configPath ? { path: opts.configPath } : {}),
      ...(opts.envFile ? { envFile: opts.envFile } : {}),
      env,
    };
    const registries = await loadConfigModules(loadOpts);
    const loaded = loadConfig({ ...loadOpts, ...registries });
    const liveDataDir = opts.dataDir ? resolve(opts.dataDir) : loaded.dataDir;
    const defaultLogAtLoadedDataDir =
      loaded.logPath !== ':memory:' &&
      resolve(loaded.logPath) === join(resolve(loaded.dataDir), 'log.sqlite');
    const liveLogPath =
      loaded.logPath === ':memory:'
        ? ':memory:'
        : opts.dataDir && defaultLogAtLoadedDataDir
          ? join(liveDataDir, 'log.sqlite')
          : loaded.logPath;
    const liveConfig: Config = {
      ...loaded,
      dataDir: liveDataDir,
      logPath: liveLogPath,
    };

    // 2. Prepare scratch run directory on the SAME volume as `liveDataDir`.
    preflightRoot = join(liveDataDir, 'preflight');
    mkdirSync(preflightRoot, { recursive: true, mode: 0o700 });
    try {
      chmodSync(preflightRoot, 0o700);
    } catch {
      // ignore chmod failure on unsupported filesystems
    }
    runDir = join(preflightRoot, `run-${Date.now()}-${process.pid}-${randomBytes(4).toString('hex')}`);
    // Prune stale runs left by any previously killed/timed-out preflight BEFORE creating a new snapshot.
    pruneOldPreflightRuns(preflightRoot, runDir, MAX_KEPT_FAILED_PREFLIGHTS - 1);
    snapshotDir = join(runDir, 'snapshot');
    logPath = join(runDir, 'preflight.log');
    mkdirSync(snapshotDir, { recursive: true, mode: 0o700 });
    writeFileSync(logPath, '', { encoding: 'utf8', mode: 0o600 });

    appendLog(`[aio] preflight start v${info.version} (schema ${info.schemaVersion}, min-reader ${info.minReaderVersion})`);

    // 3. Discover enabled tenants before sizing so we bound total live SQLite bytes honestly.
    const tenants = new Tenants({
      configPath: liveConfig.source!.path,
      registries,
      readOnly: true,
      ...(testHooks ? { testHooks: true } : {}),
    });
    const tenantPrep = await tenants.prepareEnabledConfigs();
    if (tenantPrep.failed.length > 0) {
      throw new ConfigError(
        `tenant config validation failed: ${tenantPrep.failed.map((f) => `${f.name}: ${f.error}`).join('; ')}`,
      );
    }
    for (const t of tenantPrep.prepared) tenantsList.push(t.name);

    // 4. Size bound & free-space check (NEVER a silent skip).
    const snapshotJobs: Array<{ label: string; src: string; dst: string }> = [];
    if (liveConfig.logPath !== ':memory:' && existsSync(liveConfig.logPath)) {
      snapshotJobs.push({ label: 'host', src: liveConfig.logPath, dst: join(snapshotDir, 'log.sqlite') });
    }
    for (const t of tenantPrep.prepared) {
      if (t.config.logPath !== ':memory:' && existsSync(t.config.logPath)) {
        snapshotJobs.push({
          label: `tenant:${t.name}`,
          src: t.config.logPath,
          dst: join(snapshotDir, 'tenants', t.name, 'log.sqlite'),
        });
      }
    }

    const totalLiveBytes = snapshotJobs.reduce((sum, job) => sum + sqliteLiveSize(job.src), 0);
    snapshotReport = {
      bytes: totalLiveBytes,
      durationMs: 0,
      files: snapshotJobs.length,
      limitBytes: maxSnapshotBytes,
      existed: snapshotJobs.length > 0,
    };

    if (totalLiveBytes > maxSnapshotBytes) {
      const msg = `live SQLite state (${formatBytes(totalLiveBytes)}) exceeds preflight snapshot limit (${formatBytes(maxSnapshotBytes)}); refusing without skipping — raise --max-snapshot-bytes (or AIO_PREFLIGHT_MAX_BYTES) or pass --skip-preflight`;
      appendLog(`[aio] fatal (preflight_state_too_large): ${msg}`);
      pruneOldPreflightRuns(preflightRoot, runDir);
      return {
        exitCode: 65,
        result: {
          ok: false,
          outcome: 'fatal',
          code: 'preflight_state_too_large',
          version: info.version,
          schemaVersion: info.schemaVersion,
          minReaderVersion: info.minReaderVersion,
          fatal: msg,
          snapshot: snapshotReport,
          totalMs: Math.max(0, Date.now() - totalStart),
          restoreFailures,
          tenants: tenantsList,
          snapshotDir,
          logPath,
          rerunCommand,
        },
      };
    }

    const availBytes = availableVolumeBytes(liveDataDir);
    const requiredBytes = Math.ceil(totalLiveBytes * 1.25) + MIN_DISK_HEADROOM_BYTES;
    if (availBytes !== undefined && totalLiveBytes > 0 && availBytes < requiredBytes) {
      const msg = `insufficient free space on ${liveDataDir} volume for live-state snapshot: need ~${formatBytes(requiredBytes)} (1.25x of ${formatBytes(totalLiveBytes)} + 64 MiB headroom), available ${formatBytes(availBytes)}; refusing without skipping — free disk space or pass --skip-preflight`;
      appendLog(`[aio] fatal (preflight_insufficient_space): ${msg}`);
      pruneOldPreflightRuns(preflightRoot, runDir);
      return {
        exitCode: 65,
        result: {
          ok: false,
          outcome: 'fatal',
          code: 'preflight_insufficient_space',
          version: info.version,
          schemaVersion: info.schemaVersion,
          minReaderVersion: info.minReaderVersion,
          fatal: msg,
          snapshot: snapshotReport,
          totalMs: Math.max(0, Date.now() - totalStart),
          restoreFailures,
          tenants: tenantsList,
          snapshotDir,
          logPath,
          rerunCommand,
        },
      };
    }

    // 5. Take consistent read-only SQLite snapshot(s) into `<runDir>/snapshot/`.
    checkDeadline();
    const snapStart = Date.now();
    let copiedBytes = 0;
    let method: 'clone' | 'backup' | undefined;
    for (const job of snapshotJobs) {
      checkDeadline();
      const r = await withDeadline(snapshotSqliteFile(job.src, job.dst));
      copiedBytes += r.bytes;
      // One file copied page by page makes the whole snapshot a backup.
      method = method === 'backup' ? 'backup' : r.method;
      appendLog(
        `[aio] snapshot ${job.label}: ${formatBytes(r.bytes)} in ${r.durationMs}ms (${r.method}${r.cloneError ? `; clone failed: ${r.cloneError}` : ''})`,
      );
    }
    snapshotReport = {
      bytes: copiedBytes,
      durationMs: Math.max(0, Date.now() - snapStart),
      files: snapshotJobs.length,
      limitBytes: maxSnapshotBytes,
      existed: snapshotJobs.length > 0,
      ...(method ? { method } : {}),
    };

    // 6. Run full `Gateway.start({ restoreOnly: true })` against the snapshot copy (host + enabled tenants).
    checkDeadline();
    const restoreStart = Date.now();
    const ephemeralToken = randomBytes(24).toString('hex');
    const hostSnapConfig = snapshotConfigFor(liveConfig, snapshotDir);
    const hostGw = await withDeadline(
      Gateway.start({
        config: hostSnapConfig,
        ...registries,
        restoreOnly: true,
        listen: false,
        console: false,
        token: ephemeralToken,
        ...(testHooks ? { testHooks: true } : {}),
        ...(info.schemaOverridden
          ? { schemaVersion: info.schemaVersion, minReaderVersion: info.minReaderVersion }
          : {}),
        logger: (level, msg) => appendLog(`[aio] ${level}: ${msg}`),
      }),
    );

    let hostSchemaInfo: Gateway['startupSchemaInfo'];
    try {
      hostSchemaInfo = hostGw.startupSchemaInfo;
      for (const f of hostGw.startupRestoreFailures) {
        restoreFailures.push({ ...f });
      }
    } finally {
      await hostGw.stop().catch(() => undefined);
    }

    let maxTenantMinReader = 1;
    let totalTenantMigrationMs = 0;
    let anyTenantMigrated = false;

    for (const t of tenantPrep.prepared) {
      checkDeadline();
      const tenantSnapDir = join(snapshotDir, 'tenants', t.name);
      mkdirSync(tenantSnapDir, { recursive: true, mode: 0o700 });
      const tenantSnapConfig = snapshotConfigFor(t.config, tenantSnapDir);
      const tgw = await withDeadline(
        Gateway.start({
          config: tenantSnapConfig,
          ...t.registries,
          restoreOnly: true,
          listen: false,
          console: false,
          token: ephemeralToken,
          ...(testHooks ? { testHooks: true } : {}),
          ...(info.schemaOverridden
            ? { schemaVersion: info.schemaVersion, minReaderVersion: info.minReaderVersion }
            : {}),
          logger: (level, msg) => appendLog(`[aio ${t.name}] ${level}: ${msg}`),
        }),
      );
      try {
        const tSchema = tgw.startupSchemaInfo;
        if (tSchema) {
          maxTenantMinReader = Math.max(maxTenantMinReader, tSchema.after.minReaderVersion);
          totalTenantMigrationMs += tSchema.migrationMs;
          if (tSchema.migrated) anyTenantMigrated = true;
        }
        for (const f of tgw.startupRestoreFailures) {
          restoreFailures.push({ ...f, tenant: t.name });
        }
      } finally {
        await tgw.stop().catch(() => undefined);
      }
    }

    const restoreMs = Math.max(0, Date.now() - restoreStart);

    // 7. Compute schema/migration & rollback compatibility report (reporting only).
    const before = hostSchemaInfo?.before ?? { schemaVersion: 0, minReaderVersion: 0 };
    const afterSchemaVersion = hostSchemaInfo?.after.schemaVersion ?? info.schemaVersion;
    const effectiveMinReaderVersion = Math.max(
      info.minReaderVersion,
      hostSchemaInfo?.after.minReaderVersion ?? 1,
      maxTenantMinReader,
    );
    const migrated = (hostSchemaInfo?.migrated ?? false) || anyTenantMigrated;
    const migrationMs = (hostSchemaInfo?.migrationMs ?? 0) + totalTenantMigrationMs;
    const againstSchema = opts.againstSchema;
    const rollbackCompatible = againstSchema === undefined ? true : effectiveMinReaderVersion <= againstSchema;
    const rollbackWarning = rollbackCompatible
      ? undefined
      : `schema migration raises minReaderVersion to ${effectiveMinReaderVersion}, which is newer than the current release's schemaVersion ${againstSchema}; stepping back to the old release will be impossible after handover`;

    schemaReport = {
      before,
      after: {
        schemaVersion: afterSchemaVersion,
        minReaderVersion: effectiveMinReaderVersion,
      },
      migrated,
      migrationMs,
      liveStateMigrated: false,
      ...(againstSchema !== undefined ? { againstSchema } : {}),
      rollbackCompatible,
      ...(rollbackWarning ? { rollbackWarning } : {}),
    };

    appendLog(
      `[aio] preflight ok in ${Date.now() - totalStart}ms (snapshot=${snapshotReport.durationMs}ms, restore=${restoreMs}ms, restoreFailures=${restoreFailures.length}, migrated=${migrated})`,
    );

    const keep = opts.keepSnapshot === true;
    if (!keep && runDir) {
      try {
        rmSync(runDir, { recursive: true, force: true });
      } catch {
        // ignore cleanup failure
      }
    }

    return {
      exitCode: 0,
      result: {
        ok: true,
        outcome: 'ok',
        version: info.version,
        schemaVersion: info.schemaVersion,
        minReaderVersion: info.minReaderVersion,
        snapshot: snapshotReport,
        schema: schemaReport,
        restoreMs,
        totalMs: Math.max(0, Date.now() - totalStart),
        restoreFailures,
        tenants: tenantsList,
        ...(keep && snapshotDir ? { snapshotDir } : {}),
        ...(keep && logPath ? { logPath } : {}),
        rerunCommand,
      },
    };
  } catch (err) {
    const isTimeout = err instanceof PreflightTimeoutError;
    const fatalMsg = err instanceof Error ? err.message : String(err);
    const code = isTimeout
      ? 'preflight_timeout'
      : err instanceof SchemaIncompatibleError
        ? 'incompatible_schema'
        : err instanceof ConfigError
          ? 'config_error'
          : 'preflight_fatal';
    appendLog(`[aio] fatal (${code}): ${fatalMsg}`);
    if (preflightRoot && runDir) {
      pruneOldPreflightRuns(preflightRoot, runDir);
    }
    return {
      exitCode: isTimeout ? 124 : 1,
      result: {
        ok: false,
        outcome: 'fatal',
        code,
        version: info.version,
        schemaVersion: info.schemaVersion,
        minReaderVersion: info.minReaderVersion,
        fatal: fatalMsg,
        ...(snapshotReport ? { snapshot: snapshotReport } : {}),
        ...(schemaReport ? { schema: schemaReport } : {}),
        totalMs: Math.max(0, Date.now() - totalStart),
        restoreFailures,
        tenants: tenantsList,
        ...(snapshotDir ? { snapshotDir } : {}),
        ...(logPath ? { logPath } : {}),
        rerunCommand,
      },
    };
  }
}

/** Format a `HostPreflightResult` for human operators on stdout/stderr. */
export function formatPreflightHuman(res: HostPreflightResult): string {
  const lines: string[] = [];
  if (res.outcome === 'skipped') {
    lines.push(`preflight: skipped (${res.skipReason ?? 'unknown'}): ${res.message ?? ''}`.trim());
    return lines.join('\n');
  }
  if (res.ok && res.outcome === 'ok') {
    const ver = res.version ? `v${res.version}` : 'release';
    const parts: string[] = [];
    if (res.snapshot) {
      parts.push(
        res.snapshot.existed
          ? `snapshot ${formatBytes(res.snapshot.bytes)} in ${res.snapshot.durationMs}ms${res.snapshot.method ? ` (${res.snapshot.method})` : ''}`
          : `fresh state (0 B)`,
      );
    }
    if (res.restoreMs !== undefined) parts.push(`restore ${res.restoreMs}ms`);
    if (res.totalMs !== undefined) parts.push(`total ${res.totalMs}ms`);
    lines.push(`preflight ok: ${ver}${parts.length ? ` (${parts.join(', ')})` : ''}`);
    if (res.schema) {
      if (res.schema.migrated) {
        lines.push(
          `schema: migrated on snapshot copy in ${res.schema.migrationMs}ms (v${res.schema.before.schemaVersion} -> v${res.schema.after.schemaVersion}, min-reader ${res.schema.after.minReaderVersion}); live state was NOT migrated`,
        );
      } else {
        lines.push(
          `schema: v${res.schema.after.schemaVersion} (min-reader ${res.schema.after.minReaderVersion}); no migration ran; live state was NOT migrated`,
        );
      }
      if (!res.schema.rollbackCompatible && res.schema.rollbackWarning) {
        lines.push(`warning: ${res.schema.rollbackWarning}`);
      }
    }
    if (res.restoreFailures.length > 0) {
      lines.push(`unrestorable items (${res.restoreFailures.length}; start survives per RS-10):`);
      for (const f of res.restoreFailures) {
        const scope = f.tenant ? `[tenant:${f.tenant}] ` : '';
        lines.push(`  - ${scope}[${f.kind}] ${f.key} (${f.code}): ${f.reason}`);
      }
    } else {
      lines.push('unrestorable items: 0');
    }
    if (res.snapshotDir) lines.push(`snapshot kept: ${res.snapshotDir}`);
    if (res.logPath) lines.push(`preflight log: ${res.logPath}`);
    return lines.join('\n');
  }

  lines.push(`preflight fatal${res.version ? ` (v${res.version})` : ''}: ${res.fatal ?? res.message ?? 'unknown error'}`);
  if (res.restoreFailures.length > 0) {
    lines.push(`unrestorable items before fatal (${res.restoreFailures.length}):`);
    for (const f of res.restoreFailures) {
      const scope = f.tenant ? `[tenant:${f.tenant}] ` : '';
      lines.push(`  - ${scope}[${f.kind}] ${f.key} (${f.code}): ${f.reason}`);
    }
  }
  if (res.snapshotDir) lines.push(`snapshot kept: ${res.snapshotDir}`);
  if (res.logPath) lines.push(`preflight log: ${res.logPath}`);
  if (res.rerunCommand) lines.push(`run alone: ${res.rerunCommand}`);
  return lines.join('\n');
}
