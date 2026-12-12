import { Type, type Static } from '@sinclair/typebox';
import { V } from './common.js';

/*
 * Two-slot host update protocol (docs/design/two-slot/README.md; INVARIANTS TS-1..TS-10).
 * Shared by the standalone keeper supervisor (`packages/keeper`), the daemon (`aio serve` /
 * `aio host ...`), host protocol callers (`host.slots.status`, `slots.changed`), and Console
 * clients (`AdminStatus.slots`). Receivers ignore unknown fields so adjacent keeper and daemon
 * versions remain wire-compatible across handovers.
 */

export { KEEPER_PROTOCOL_VERSION } from './keeper-version.js';

/** Identifier of a host installation slot (`slots/a` or `slots/b`). */
export const SlotId = Type.Union([Type.Literal('a'), Type.Literal('b')]);
export type SlotId = Static<typeof SlotId>;

/** Lifecycle state of the two-slot keeper supervisor. */
export const SlotState = Type.Union([
  Type.Literal('starting'),
  Type.Literal('steady'),
  Type.Literal('prewarming'),
  Type.Literal('handing_over'),
  Type.Literal('probation'),
  Type.Literal('stepping_back'),
  Type.Literal('rescuing'),
  Type.Literal('degraded'),
]);
export type SlotState = Static<typeof SlotState>;

const PosInt = Type.Integer({ minimum: 1 });
const NonNegInt = Type.Integer({ minimum: 0 });
const NonNegNum = Type.Number({ minimum: 0 });

/** Startup sub-stage reported while a daemon or executor is booting or replaying. */
export const StartupStage = Type.Union([
  Type.Literal('starting'),
  Type.Literal('replaying'),
  Type.Literal('compacting'),
  Type.Literal('reopening'),
]);
export type StartupStage = Static<typeof StartupStage>;

/** Bounded startup progress snapshot shared across keeper status and executor link status. */
export const StartupProgress = Type.Object({
  stage: StartupStage,
  startedAt: Type.Number(),
  updatedAt: Type.Number(),
  bytesDone: Type.Optional(NonNegInt),
  bytesTotal: Type.Optional(NonNegInt),
  records: Type.Optional(NonNegInt),
  segmentsDone: Type.Optional(NonNegInt),
  segmentsTotal: Type.Optional(NonNegInt),
  message: Type.Optional(Type.String()),
});
export type StartupProgress = Static<typeof StartupProgress>;

/** Metadata for one staged installation slot (`slots/<a>/slot.json` and status view). */
export const SlotEntry = Type.Object({
  version: Type.String({ minLength: 1 }),
  schemaVersion: PosInt,
  minReaderVersion: PosInt,
  stagedAt: Type.Number(),
  lastServedAt: Type.Optional(Type.Number()),
  pid: Type.Optional(PosInt),
  source: Type.Optional(Type.String()),
  sha256: Type.Optional(Type.String()),
  entry: Type.Optional(Type.String()),
  keeperFingerprint: Type.Optional(Type.String({ minLength: 1 })),
});
export type SlotEntry = Static<typeof SlotEntry>;

/** Quarantined version record kept in `keeper.json` `failed[]`. */
export const FailedVersion = Type.Object({
  version: Type.String({ minLength: 1 }),
  at: Type.Number(),
  stage: Type.String({ minLength: 1 }),
  reason: Type.String({ minLength: 1 }),
  /** What else is known, in words: for `keeper_died_during_probation`, how that keeper ended and what it did last. */
  detail: Type.Optional(Type.String()),
});
export type FailedVersion = Static<typeof FailedVersion>;

/** Outcome of a slot handover recorded in `HandoverMetrics`. */
export const HandoverOutcome = Type.Union([
  Type.Literal('probation'),
  Type.Literal('confirmed'),
  Type.Literal('stepped_back'),
  Type.Literal('rescued'),
  Type.Literal('failed'),
  Type.Literal('degraded'),
  /** On probation, an update to a newer release was asked for, which took over from it: not failed. */
  Type.Literal('superseded'),
]);
export type HandoverOutcome = Static<typeof HandoverOutcome>;

/** Timing and outcome telemetry of the most recent handover. */
export const HandoverMetrics = Type.Object({
  at: Type.Number(),
  from: Type.String(),
  to: Type.String(),
  outcome: HandoverOutcome,
  handoverMs: NonNegNum,
  consumerGapMs: Type.Optional(NonNegNum),
  reason: Type.Optional(Type.String()),
});
export type HandoverMetrics = Static<typeof HandoverMetrics>;

/** Replay progress reported by the host and its modules on health probes. */
export const ReplayProgress = Type.Object({
  eventsApplied: NonNegInt,
  queuedEvents: NonNegInt,
  unackedBytes: NonNegInt,
});
export type ReplayProgress = Static<typeof ReplayProgress>;

/** Latest health telemetry reported by the active daemon over the keeper probe. */
export const HostHealthSnapshot = Type.Object({
  at: Type.Number(),
  ok: Type.Boolean(),
  eventLoopLagMs: NonNegNum,
  maxEventLoopDelayMs: Type.Optional(NonNegNum),
  replay: Type.Optional(ReplayProgress),
  unresponsiveSince: Type.Optional(Type.Number()),
});
export type HostHealthSnapshot = Static<typeof HostHealthSnapshot>;

/** Active probation window state while a newly promoted slot proves health. */
export const ProbationState = Type.Object({
  version: Type.String({ minLength: 1 }),
  fromVersion: Type.String({ minLength: 1 }),
  irreversible: Type.Boolean(),
  startedAt: Type.Number(),
  endsAt: Type.Number(),
  remainingMs: NonNegNum,
  healthyProbes: NonNegInt,
  consecutiveMisses: NonNegInt,
  unresponsiveSince: Type.Optional(Type.Number()),
  /** The version whose probation this update ended (`SupersededProbation`): the one it steps back to. */
  supersedes: Type.Optional(Type.String({ minLength: 1 })),
});

/**
 * A probation that ended as superseded: an update to a newer release was asked for while it ran, and was taken at
 * once (a release does not wait for a probation). Not failed: nothing is quarantined. The newer release steps back
 * to this version if it fails its own probation.
 */
export const SupersededProbation = Type.Object({
  version: Type.String({ minLength: 1 }),
  fromVersion: Type.String({ minLength: 1 }),
  /** The newer release: its version once staged, the source asked for until then. */
  by: Type.String({ minLength: 1 }),
  startedAt: Type.Number(),
  /** When it was superseded. */
  at: Type.Number(),
});
export type SupersededProbation = Static<typeof SupersededProbation>;
export type ProbationState = Static<typeof ProbationState>;

/**
 * Latest outcome of following the config file on disk (`console.liveChannels`) or applying it
 * via the console. Reported on `AdminStatus.configFollow`, `HostSlotsStatus.configFollow`, and
 * daemon->keeper IPC (`config.status` / `serving` / `healthy`). Never carries secret values.
 */
export const ConfigFollowStatus = Type.Object({
  /** `'ok'` when the on-disk file parsed and validated; `'invalid'` when it failed (running config unchanged). */
  state: Type.Union([Type.Literal('ok'), Type.Literal('invalid')]),
  /** Unix ms of the last reload attempt. */
  at: Type.Number(),
  /** Revision hash of the file that was checked, when readable. */
  revision: Type.Optional(Type.String()),
  /** Validation or parse error when `state === 'invalid'`. */
  error: Type.Optional(Type.String()),
  /** Whether the running daemon matches the file (`'live'`) or other/failed changes wait for the next start (`'restart'`). */
  applied: Type.Optional(Type.Union([Type.Literal('live'), Type.Literal('restart')])),
  /** Top-level config sections outside `channels` that differ from the running daemon (take effect at the next start). */
  restartSections: Type.Optional(Type.Array(Type.String())),
  /** Human-readable status detail (e.g. `"takes effect at the next start: agents, policy"`). */
  message: Type.Optional(Type.String()),
  /** Outcome of applying `channels` on the last valid reload. */
  channels: Type.Optional(
    Type.Object({
      started: Type.Array(Type.Object({ type: Type.String(), account: Type.String() })),
      stopped: Type.Array(Type.Object({ type: Type.String(), account: Type.String() })),
      failed: Type.Optional(
        Type.Array(Type.Object({ type: Type.String(), account: Type.String(), error: Type.String() })),
      ),
    }),
  ),
});
export type ConfigFollowStatus = Static<typeof ConfigFollowStatus>;

/**
 * Stable status snapshot returned identically by `aio host status --json`, host RPC
 * `host.slots.status`, `AdminStatus.slots` (`GET /api/status`), and `slots.changed`.
 */
export const HostSlotsStatus = Type.Object({
  keeperVersion: Type.String({ minLength: 1 }),
  keeperProtocol: PosInt,
  keeperPid: PosInt,
  keeperFingerprint: Type.Optional(Type.String({ minLength: 1 })),
  keeperRestartNeeded: Type.Boolean(),
  keeperRestartReason: Type.Optional(Type.String({ minLength: 1 })),
  state: SlotState,
  /**
   * The control command the keeper is carrying out right now (`update`, `reload`, ...), or `null` when
   * idle. Staging happens while `state` is still `steady`, so this is how a caller that lost its control
   * connection tells "still working" from "done". Absent from keepers that predate it.
   */
  op: Type.Optional(Type.Union([Type.String({ minLength: 1 }), Type.Null()])),
  activeSlot: Type.Union([SlotId, Type.Null()]),
  currentSymlink: Type.Union([SlotId, Type.Null()]),
  dbMinReaderVersion: PosInt,
  slots: Type.Object({
    a: Type.Optional(SlotEntry),
    b: Type.Optional(SlotEntry),
  }),
  probation: Type.Optional(ProbationState),
  health: Type.Optional(HostHealthSnapshot),
  configFollow: Type.Optional(ConfigFollowStatus),
  failed: Type.Array(FailedVersion),
  lastHandover: Type.Optional(HandoverMetrics),
  /** The probation the last handover superseded; absent once a later handover superseded none. */
  superseded: Type.Optional(SupersededProbation),
  startup: Type.Optional(StartupProgress),
  degradedReason: Type.Optional(Type.String()),
  backupPath: Type.Optional(Type.String()),
  /**
   * How the keeper before this one ended and what it did last (from `keeper-last.json` on the slots volume),
   * e.g. `keeper pid 1 v0.1.x ended: SIGTERM received at ...; last: probation on slot b at ...`.
   */
  previousKeeper: Type.Optional(Type.String()),
});
export type HostSlotsStatus = Static<typeof HostSlotsStatus>;

/**
 * Daemon -> host opt-in event (feature `host.slots`, `HostHello.optIn: ["slots"]`):
 * emitted to the host-role connection whenever the keeper status changes.
 */
export const SlotsChanged = Type.Object({
  v: V,
  type: Type.Literal('slots.changed'),
  status: HostSlotsStatus,
});
export type SlotsChanged = Static<typeof SlotsChanged>;

// ---- Live-state update preflight (`aio host preflight` & `aio host update`) -

/** Outcome of running live-state update preflight against a snapshot copy. */
export const HostPreflightOutcome = Type.Union([
  Type.Literal('ok'),
  Type.Literal('fatal'),
  Type.Literal('skipped'),
]);
export type HostPreflightOutcome = Static<typeof HostPreflightOutcome>;

/** Serialized RS-10 restore failure recorded during preflight startup restoration. */
export const HostPreflightRestoreFailure = Type.Object({
  kind: Type.String({ minLength: 1 }),
  key: Type.String({ minLength: 1 }),
  sessionKey: Type.Optional(Type.String()),
  tenant: Type.Optional(Type.String()),
  code: Type.String({ minLength: 1 }),
  reason: Type.String(),
  at: Type.Number(),
});
export type HostPreflightRestoreFailure = Static<typeof HostPreflightRestoreFailure>;

/** Live-state snapshot metrics collected during preflight. */
export const HostPreflightSnapshotReport = Type.Object({
  bytes: NonNegInt,
  durationMs: NonNegNum,
  files: NonNegInt,
  limitBytes: NonNegInt,
  existed: Type.Boolean(),
  /** `clone`: the live files cloned under a pinned read (reflink / server-side copy); `backup`: SQLite's page copy. */
  method: Type.Optional(Type.Union([Type.Literal('clone'), Type.Literal('backup')])),
});
export type HostPreflightSnapshotReport = Static<typeof HostPreflightSnapshotReport>;

/** Schema version/migration and rollback compatibility report from running on the snapshot copy. */
export const HostPreflightSchemaReport = Type.Object({
  before: Type.Object({
    schemaVersion: NonNegInt,
    minReaderVersion: NonNegInt,
  }),
  after: Type.Object({
    schemaVersion: PosInt,
    minReaderVersion: PosInt,
  }),
  migrated: Type.Boolean(),
  migrationMs: NonNegNum,
  liveStateMigrated: Type.Literal(false),
  againstSchema: Type.Optional(PosInt),
  rollbackCompatible: Type.Boolean(),
  rollbackWarning: Type.Optional(Type.String()),
});
export type HostPreflightSchemaReport = Static<typeof HostPreflightSchemaReport>;

/**
 * Structured output of `aio host preflight --json` and the preflight section of
 * `aio host update --json`.
 */
export const HostPreflightResult = Type.Object({
  ok: Type.Boolean(),
  outcome: HostPreflightOutcome,
  code: Type.Optional(Type.String()),
  version: Type.Optional(Type.String()),
  schemaVersion: Type.Optional(PosInt),
  minReaderVersion: Type.Optional(PosInt),
  fatal: Type.Optional(Type.String()),
  skipReason: Type.Optional(Type.Union([Type.Literal('degraded'), Type.Literal('flag')])),
  message: Type.Optional(Type.String()),
  snapshot: Type.Optional(HostPreflightSnapshotReport),
  schema: Type.Optional(HostPreflightSchemaReport),
  restoreMs: Type.Optional(NonNegNum),
  totalMs: Type.Optional(NonNegNum),
  restoreFailures: Type.Array(HostPreflightRestoreFailure),
  tenants: Type.Optional(Type.Array(Type.String())),
  snapshotDir: Type.Optional(Type.String()),
  logPath: Type.Optional(Type.String()),
  rerunCommand: Type.Optional(Type.String()),
});
export type HostPreflightResult = Static<typeof HostPreflightResult>;

// ---- Keeper <-> Daemon IPC messages (keeperProtocol = 1) ------------------

export const KeeperActivateMsg = Type.Object({
  t: Type.Literal('activate'),
  gen: PosInt,
});
export type KeeperActivateMsg = Static<typeof KeeperActivateMsg>;

export const KeeperBackupMsg = Type.Object({
  t: Type.Literal('backup'),
  id: Type.String({ minLength: 1 }),
  destDir: Type.String({ minLength: 1 }),
});
export type KeeperBackupMsg = Static<typeof KeeperBackupMsg>;

export const KeeperHealthMsg = Type.Object({
  t: Type.Literal('health'),
  id: Type.String({ minLength: 1 }),
});
export type KeeperHealthMsg = Static<typeof KeeperHealthMsg>;

export const KeeperDrainReason = Type.Union([
  Type.Literal('handover'),
  Type.Literal('rollback'),
  Type.Literal('shutdown'),
]);
export type KeeperDrainReason = Static<typeof KeeperDrainReason>;

export const KeeperDrainMsg = Type.Object({
  t: Type.Literal('drain'),
  reason: KeeperDrainReason,
  outboxDrainMs: Type.Optional(NonNegNum),
});
export type KeeperDrainMsg = Static<typeof KeeperDrainMsg>;

export const KeeperSlotsSyncMsg = Type.Object({
  t: Type.Literal('slots.sync'),
  status: HostSlotsStatus,
});
export type KeeperSlotsSyncMsg = Static<typeof KeeperSlotsSyncMsg>;

export const KeeperReloadingMsg = Type.Object({
  t: Type.Literal('keeper.reloading'),
  id: Type.String({ minLength: 1 }),
  socketPath: Type.String({ minLength: 1 }),
  token: Type.String({ minLength: 1 }),
  graceMs: PosInt,
});
export type KeeperReloadingMsg = Static<typeof KeeperReloadingMsg>;

export const KeeperAdoptMsg = Type.Object({
  t: Type.Literal('keeper.adopt'),
  token: Type.String({ minLength: 1 }),
  gen: PosInt,
});
export type KeeperAdoptMsg = Static<typeof KeeperAdoptMsg>;

/** Messages sent from the keeper supervisor to a daemon child over Node IPC or adopt Unix socket. */
export const KeeperToDaemonMsg = Type.Union([
  KeeperActivateMsg,
  KeeperBackupMsg,
  KeeperHealthMsg,
  KeeperDrainMsg,
  KeeperSlotsSyncMsg,
  KeeperReloadingMsg,
  KeeperAdoptMsg,
]);
export type KeeperToDaemonMsg = Static<typeof KeeperToDaemonMsg>;

export const DaemonStartupMsg = Type.Object({
  t: Type.Literal('starting'),
  gen: PosInt,
  pid: PosInt,
  stage: StartupStage,
  bytesDone: Type.Optional(NonNegInt),
  bytesTotal: Type.Optional(NonNegInt),
  records: Type.Optional(NonNegInt),
  segmentsDone: Type.Optional(NonNegInt),
  segmentsTotal: Type.Optional(NonNegInt),
  message: Type.Optional(Type.String()),
});
export type DaemonStartupMsg = Static<typeof DaemonStartupMsg>;

export const DaemonPrewarmedMsg = Type.Object({
  t: Type.Literal('prewarmed'),
  gen: PosInt,
  version: Type.String({ minLength: 1 }),
  protocol: PosInt,
  schemaVersion: PosInt,
  minReaderVersion: PosInt,
  dataDir: Type.String({ minLength: 1 }),
  logPath: Type.String({ minLength: 1 }),
  tenants: Type.Array(Type.String()),
});
export type DaemonPrewarmedMsg = Static<typeof DaemonPrewarmedMsg>;

export const DaemonBackupDoneMsg = Type.Object({
  t: Type.Literal('backup.done'),
  id: Type.String({ minLength: 1 }),
  ok: Type.Boolean(),
  files: Type.Optional(Type.Array(Type.String())),
  error: Type.Optional(Type.String()),
});
export type DaemonBackupDoneMsg = Static<typeof DaemonBackupDoneMsg>;

export const DaemonServingChannel = Type.Object({
  id: Type.String({ minLength: 1 }),
  account: Type.String({ minLength: 1 }),
  /** Named tenant holding this channel (omitted for the default tenant). */
  tenant: Type.Optional(Type.String()),
  state: Type.Union([
    Type.Literal('starting'),
    Type.Literal('running'),
    Type.Literal('failed'),
    Type.Literal('stopped'),
  ]),
  connected: Type.Boolean(),
  error: Type.Optional(Type.String()),
});
export type DaemonServingChannel = Static<typeof DaemonServingChannel>;

export const DaemonServingMsg = Type.Object({
  t: Type.Literal('serving'),
  gen: PosInt,
  pid: PosInt,
  startedAt: Type.Number(),
  dbMinReaderVersion: PosInt,
  channels: Type.Array(DaemonServingChannel),
  listeners: Type.Array(Type.String()),
  handoverReadyMs: NonNegNum,
  adoptSupported: Type.Optional(Type.Boolean()),
  configFollow: Type.Optional(ConfigFollowStatus),
});
export type DaemonServingMsg = Static<typeof DaemonServingMsg>;

export const DaemonHealthyMsg = Type.Object({
  t: Type.Literal('healthy'),
  id: Type.String({ minLength: 1 }),
  ok: Type.Boolean(),
  reason: Type.Optional(Type.String()),
  eventLoopLagMs: NonNegNum,
  maxEventLoopDelayMs: Type.Optional(NonNegNum),
  replay: Type.Optional(ReplayProgress),
  sqliteOk: Type.Boolean(),
  channelsFailed: NonNegInt,
  channelsDisconnected: NonNegInt,
  channelsTotal: NonNegInt,
  tenantsFailed: NonNegInt,
  connectedChannelKeys: Type.Optional(Type.Array(Type.String())),
  configFollow: Type.Optional(ConfigFollowStatus),
});
export type DaemonHealthyMsg = Static<typeof DaemonHealthyMsg>;

export const DaemonConfigStatusMsg = Type.Object({
  t: Type.Literal('config.status'),
  gen: PosInt,
  configFollow: ConfigFollowStatus,
});
export type DaemonConfigStatusMsg = Static<typeof DaemonConfigStatusMsg>;

export const DaemonReleasedMsg = Type.Object({
  t: Type.Literal('released'),
  gen: PosInt,
  clean: Type.Boolean(),
  timedOut: Type.Optional(Type.Array(Type.String())),
  drainedMs: NonNegNum,
  channelsClosedAt: Type.Optional(Type.Number()),
});
export type DaemonReleasedMsg = Static<typeof DaemonReleasedMsg>;

export const DaemonFatalMsg = Type.Object({
  t: Type.Literal('fatal'),
  gen: PosInt,
  stage: Type.String({ minLength: 1 }),
  message: Type.String(),
});
export type DaemonFatalMsg = Static<typeof DaemonFatalMsg>;

export const DaemonReloadReadyMsg = Type.Object({
  t: Type.Literal('keeper.reload_ready'),
  id: Type.String({ minLength: 1 }),
  ok: Type.Boolean(),
  error: Type.Optional(Type.String()),
});
export type DaemonReloadReadyMsg = Static<typeof DaemonReloadReadyMsg>;

/** Messages sent from a daemon child to the keeper supervisor over Node IPC or adopt Unix socket. */
export const DaemonToKeeperMsg = Type.Union([
  DaemonStartupMsg,
  DaemonPrewarmedMsg,
  DaemonBackupDoneMsg,
  DaemonServingMsg,
  DaemonHealthyMsg,
  DaemonConfigStatusMsg,
  DaemonReleasedMsg,
  DaemonFatalMsg,
  DaemonReloadReadyMsg,
]);
export type DaemonToKeeperMsg = Static<typeof DaemonToKeeperMsg>;

export interface ParsedSemver {
  major: number;
  minor: number;
  patch: number;
  prerelease: string[];
}

/** Parse a SemVer 2.0.0 string (`[v]MAJOR.MINOR.PATCH[-PRERELEASE][+BUILD]`), or null if invalid. */
export function parseSemver(input: string): ParsedSemver | null {
  const cleaned = input.trim().replace(/^v/, '').split('+')[0] ?? '';
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(cleaned);
  if (!match) return null;
  return {
    major: Number(match[1]),
    minor: Number(match[2]),
    patch: Number(match[3]),
    prerelease: match[4] ? match[4].split('.') : [],
  };
}

/**
 * Compare two SemVer strings per SemVer 2.0.0.
 * Returns `< 0` if `a < b`, `0` if equal, `> 0` if `a > b`.
 */
export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) {
    return a === b ? 0 : a < b ? -1 : 1;
  }
  if (pa.major !== pb.major) return pa.major - pb.major;
  if (pa.minor !== pb.minor) return pa.minor - pb.minor;
  if (pa.patch !== pb.patch) return pa.patch - pb.patch;

  const aPre = pa.prerelease;
  const bPre = pb.prerelease;
  if (aPre.length === 0 && bPre.length === 0) return 0;
  if (aPre.length === 0) return 1;
  if (bPre.length === 0) return -1;

  const len = Math.max(aPre.length, bPre.length);
  for (let i = 0; i < len; i++) {
    const ai = aPre[i];
    const bi = bPre[i];
    if (ai === undefined) return -1;
    if (bi === undefined) return 1;
    if (ai === bi) continue;
    const aNum = /^\d+$/.test(ai);
    const bNum = /^\d+$/.test(bi);
    if (aNum && bNum) return Number(ai) - Number(bi);
    if (aNum) return -1;
    if (bNum) return 1;
    return ai < bi ? -1 : 1;
  }
  return 0;
}
