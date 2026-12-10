import { readFileSync } from 'node:fs';
import { computeOwnKeeperFingerprint, computeSlotKeeperFingerprint } from '@agents-io/keeper';
import { testHooksFromEnv } from '@agents-io/kernel/lite';
import { KEEPER_PROTOCOL_VERSION, PROTOCOL_VERSION } from '@agents-io/protocol/lite';
import { MIN_READER_VERSION, SCHEMA_VERSION } from '@agents-io/session/lite';
import { DAEMON_REPO_ROOT, readReleaseVersion, resolveReleaseRoot } from './release.js';

/*
 * What `aio --version`, `aio host version` and `aio host --help` print, apart from the host's commands
 * (host-cmd.ts) and its lifecycle (serve-keeper.ts), so they load neither the gateway nor any module.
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

export interface DaemonBuildInfo {
  version: string;
  protocolVersion: number;
  schemaVersion: number;
  minReaderVersion: number;
  keeperProtocol: number;
  keeperFingerprint?: string;
  schemaOverridden: boolean;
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
