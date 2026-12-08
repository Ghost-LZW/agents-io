import { DEFAULT_HOST_FINGERPRINT_COMPANIONS, type FingerprintCompanions } from './fingerprint.js';
import { isLikelyDaemonProcess } from './slots.js';

export interface ProfileCheckArgsOptions {
  configPath?: string;
  envFile?: string;
  againstSchema: number;
  stateDir?: string;
}

export interface ProfilePreflightArgsOptions {
  configPath?: string;
  envFile?: string;
  dataDir?: string;
  againstSchema: number;
  maxSnapshotBytes?: number;
  timeoutMs?: number;
  sourceLabel?: string;
}

export interface ProfileServeArgsOptions {
  configPath?: string;
  envFile?: string;
  tokenFile?: string;
  stateDir?: string;
  daemonArgs?: readonly string[];
}

/**
 * Program-specific behavior profile for `@agents-io/keeper` (`HOST_SLOT_PROFILE` for the host
 * daemon, or a custom profile such as `EXECUTOR_SLOT_PROFILE` for remote executors).
 */
export interface SlotProgramProfile {
  /** Candidate relative entry scripts inside a slot (checked before package.json `bin`). */
  entryCandidates: readonly string[];
  /** CLI arguments passed to probe a slot's version (`--json`). */
  versionArgs: readonly string[];
  /** Build CLI arguments for the read-only pre-flight check. */
  checkArgs(opts: ProfileCheckArgsOptions): string[];
  /**
   * Optional live-state snapshot preflight invoked after static `checkArgs` and before prewarm/handover.
   * Profiles whose daemon has no SQLite/Gateway startup restoration (e.g. `EXECUTOR_SLOT_PROFILE`) omit this.
   */
  preflightArgs?(opts: ProfilePreflightArgsOptions): string[];
  /** Build CLI arguments for spawning the managed child process. */
  serveArgs(opts: ProfileServeArgsOptions): string[];
  /** Build CLI arguments for `keeper-reload` `process.execve` (preceded by `[command, ...prefixArgs]`). */
  keepArgs(originalKeepArgs: readonly string[]): string[];
  /** Relative companion paths under the slot root hashed into the keeper code fingerprint. */
  fingerprintCompanions: FingerprintCompanions;
  /** Predicate verifying a recorded or adopted PID is an expected program process before signaling. */
  isExpectedProcess(pid: number, cmdline: string, comm?: string): boolean;
  /** Default schema version when not overridden by DB/probe. */
  defaultSchemaVersion: number;
  /** Default minimum reader version when not overridden by DB/probe. */
  defaultMinReaderVersion: number;
  /** Optional hook to read current schema metadata when starting without slot metadata. */
  readSchemaMeta?: () => { schemaVersion: number; minReaderVersion: number };
  /** Automatically trigger zero-gap `keeper-reload` after probation confirms if keeper code changed. */
  autoReloadKeeperAfterProbation?: boolean;
  /** Refuse SemVer downgrades in `update` unless `force: true` is passed. */
  refuseDowngrade?: boolean;
  /** CLI command prefix used in user-facing hints (default `'aio host'`). */
  commandHintPrefix?: string;
}

/** Default profile for the two-slot host daemon (`aio host ...`). */
export const HOST_SLOT_PROFILE: SlotProgramProfile = {
  entryCandidates: ['packages/daemon/dist/cli.js', 'bin/aio'],
  versionArgs: ['host', 'version', '--json'],
  checkArgs(opts) {
    const args = ['host', 'check'];
    if (opts.configPath) args.push('--config', opts.configPath);
    if (opts.envFile) args.push('--env-file', opts.envFile);
    args.push('--against-schema', String(opts.againstSchema), '--json');
    return args;
  },
  preflightArgs(opts) {
    const args = ['host', 'preflight'];
    if (opts.configPath) args.push('--config', opts.configPath);
    if (opts.envFile) args.push('--env-file', opts.envFile);
    if (opts.dataDir) args.push('--data-dir', opts.dataDir);
    args.push('--against-schema', String(opts.againstSchema));
    if (opts.maxSnapshotBytes !== undefined) {
      args.push('--max-snapshot-bytes', String(opts.maxSnapshotBytes));
    }
    if (opts.timeoutMs !== undefined) {
      args.push('--timeout', `${opts.timeoutMs}ms`);
    }
    if (opts.sourceLabel) {
      args.push('--source-label', opts.sourceLabel);
    }
    args.push('--json');
    return args;
  },
  serveArgs(opts) {
    const args = ['serve'];
    if (opts.configPath) args.push('--config', opts.configPath);
    if (opts.envFile && !opts.daemonArgs?.includes('--env-file')) {
      args.push('--env-file', opts.envFile);
    }
    if (opts.tokenFile) args.push('--token-file', opts.tokenFile);
    if (opts.daemonArgs) args.push(...opts.daemonArgs);
    return args;
  },
  keepArgs(originalKeepArgs) {
    return ['host', 'keep', ...originalKeepArgs];
  },
  fingerprintCompanions: DEFAULT_HOST_FINGERPRINT_COMPANIONS,
  isExpectedProcess(pid, cmdline, comm = '') {
    return isLikelyDaemonProcess({ pgid: pid, comm, args: cmdline });
  },
  defaultSchemaVersion: 1,
  defaultMinReaderVersion: 1,
  autoReloadKeeperAfterProbation: false,
  refuseDowngrade: false,
  commandHintPrefix: 'aio host',
};
