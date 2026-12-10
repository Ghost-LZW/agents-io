import {
  computeOwnKeeperFingerprint,
  computeSlotKeeperFingerprint,
  resolveReleaseRoot,
  type SlotProgramProfile,
} from '@agents-io/keeper';
import { KEEPER_PROTOCOL_VERSION } from '@agents-io/protocol/lite';
import { readExecutorVersion } from './paths.js';

/*
 * The executor's program profile for the two-slot keeper, and what `aio exec version` reports. Apart
 * from serve-keeper.ts (which runs the executor), so `version` loads neither the executor nor its harnesses.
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
      'packages/protocol/dist/keeper-version.js',
      'packages/executor/dist/aio-link.js',
      'packages/executor/dist/keep.js',
      'packages/executor/dist/serve-keeper.js',
      'packages/executor/dist/slot-profile.js',
      'packages/executor/dist/paths.js',
      'packages/executor/dist/main.js',
    ],
    src: [
      'packages/protocol/src/slots.ts',
      'packages/protocol/src/keeper-version.ts',
      'packages/executor/src/aio-link.ts',
      'packages/executor/src/keep.ts',
      'packages/executor/src/serve-keeper.ts',
      'packages/executor/src/slot-profile.ts',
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
