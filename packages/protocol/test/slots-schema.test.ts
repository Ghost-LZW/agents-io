import { describe, expect, it } from 'vitest';
import {
  AdminConfigPutResult,
  AdminStatus,
  ConfigFollowStatus,
  DaemonToKeeperMsg,
  EXEC_BYE_REASONS,
  EXEC_CLOSE,
  ExecBye,
  HOST_EVENT_FRAME_TYPES,
  HOST_REQUEST_FRAME_TYPES,
  HOST_RESULT_VALUES,
  HostEventFrame,
  HostRequestFrame,
  HostSlotsStatus,
  KEEPER_PROTOCOL_VERSION,
  KeeperToDaemonMsg,
  SlotsChanged,
  check,
  errors,
} from '../src/index.js';

const slotA = {
  version: '0.1.0',
  schemaVersion: 1,
  minReaderVersion: 1,
  stagedAt: 1733500000000,
  lastServedAt: 1733599999000,
};

const slotB = {
  version: '0.2.0',
  schemaVersion: 1,
  minReaderVersion: 1,
  stagedAt: 1733599990000,
  pid: 12400,
  source: '/opt/releases/0.2.0.tar.gz',
  sha256: 'a'.repeat(64),
  entry: 'packages/daemon/dist/cli.js',
};

const probationStatus = {
  keeperVersion: '0.1.0',
  keeperProtocol: KEEPER_PROTOCOL_VERSION,
  keeperPid: 12345,
  keeperRestartNeeded: false,
  state: 'probation' as const,
  activeSlot: 'b' as const,
  currentSymlink: 'a' as const,
  dbMinReaderVersion: 1,
  slots: { a: slotA, b: slotB },
  probation: {
    version: '0.2.0',
    fromVersion: '0.1.0',
    irreversible: false,
    startedAt: 1733600000000,
    endsAt: 1733600600000,
    remainingMs: 540000,
    healthyProbes: 30,
    consecutiveMisses: 0,
    unresponsiveSince: 1733600050000,
  },
  health: {
    at: 1733600060000,
    ok: true,
    eventLoopLagMs: 12,
    maxEventLoopDelayMs: 42,
    replay: {
      eventsApplied: 500,
      queuedEvents: 12,
      unackedBytes: 4096,
    },
    unresponsiveSince: 1733600050000,
  },
  failed: [{ version: '0.1.9', at: 1733550000000, stage: 'probation', reason: 'health probe missed 3x' }],
  lastHandover: {
    at: 1733600000000,
    from: '0.1.0',
    to: '0.2.0',
    outcome: 'probation' as const,
    handoverMs: 840,
    consumerGapMs: 620,
  },
};

const steadyStatus = {
  keeperVersion: '0.2.0',
  keeperProtocol: KEEPER_PROTOCOL_VERSION,
  keeperPid: 12345,
  keeperFingerprint: `sha256:${'1'.repeat(64)}`,
  keeperRestartNeeded: true,
  keeperRestartReason: 'keeper code differs from slot a (running sha256:111111111111 != slot sha256:222222222222)',
  state: 'steady' as const,
  activeSlot: 'a' as const,
  currentSymlink: 'a' as const,
  dbMinReaderVersion: 1,
  slots: { a: { ...slotA, pid: 12346 } },
  failed: [],
  lastHandover: {
    at: 1733600600000,
    from: '0.1.0',
    to: '0.2.0',
    outcome: 'confirmed' as const,
    handoverMs: 750,
    consumerGapMs: 510,
  },
};

const degradedStatus = {
  keeperVersion: '0.2.0',
  keeperProtocol: KEEPER_PROTOCOL_VERSION,
  keeperPid: 12345,
  keeperRestartNeeded: false,
  state: 'degraded' as const,
  activeSlot: null,
  currentSymlink: 'b' as const,
  dbMinReaderVersion: 2,
  slots: { a: slotA, b: { ...slotB, schemaVersion: 2, minReaderVersion: 2 } },
  failed: [{ version: '0.2.0', at: 1733601000000, stage: 'probation', reason: 'fatal exit' }],
  lastHandover: {
    at: 1733601000000,
    from: '0.1.0',
    to: '0.2.0',
    outcome: 'degraded' as const,
    handoverMs: 900,
    reason: 'irreversible migration failed; restore backup required',
  },
  degradedReason: 'step-back forbidden: dbMinReaderVersion=2 > slot a schemaVersion=1',
  backupPath: '/data/backups/pre-0.2.0-1733600000000',
};

describe('two-slot protocol schemas', () => {
  it('validates HostSlotsStatus across steady, probation, and degraded states and rejects malformed payloads #TS-10 #PR-1', () => {
    expect(KEEPER_PROTOCOL_VERSION).toBe(1);
    const startingStatus = {
      ...steadyStatus,
      state: 'starting' as const,
      activeSlot: null,
      startup: {
        stage: 'replaying' as const,
        startedAt: 1733600000000,
        updatedAt: 1733600005000,
        bytesDone: 1024,
        bytesTotal: 4096,
        records: 42,
        segmentsDone: 1,
        segmentsTotal: 2,
        message: 'replaying journal',
      },
    };
    expect(errors(HostSlotsStatus, startingStatus)).toEqual([]);
    expect(errors(HostSlotsStatus, steadyStatus)).toEqual([]);
    expect(errors(HostSlotsStatus, probationStatus)).toEqual([]);
    expect(errors(HostSlotsStatus, degradedStatus)).toEqual([]);
    // Forward compatibility: unknown extra fields are ignored.
    expect(errors(HostSlotsStatus, { ...steadyStatus, futureField: true })).toEqual([]);

    // Malformed payloads rejected.
    expect(check(HostSlotsStatus, { ...steadyStatus, state: 'unknown_state' })).toBe(false);
    expect(check(HostSlotsStatus, { ...steadyStatus, activeSlot: 'c' })).toBe(false);
    expect(check(HostSlotsStatus, { ...steadyStatus, keeperProtocol: 0 })).toBe(false);
    expect(check(HostSlotsStatus, { ...steadyStatus, dbMinReaderVersion: 0 })).toBe(false);
    expect(check(HostSlotsStatus, { ...probationStatus, probation: { ...probationStatus.probation, consecutiveMisses: -1 } })).toBe(false);
    expect(check(HostSlotsStatus, { ...probationStatus, lastHandover: { ...probationStatus.lastHandover, handoverMs: -5 } })).toBe(false);
    expect(check(HostSlotsStatus, { ...steadyStatus, slots: { a: { ...slotA, schemaVersion: 1.5 } } })).toBe(false);
    expect(check(HostSlotsStatus, { ...probationStatus, health: { ...probationStatus.health, eventLoopLagMs: -1 } })).toBe(false);
    expect(check(HostSlotsStatus, { ...probationStatus, health: { ...probationStatus.health, replay: { eventsApplied: -1, queuedEvents: 0, unackedBytes: 0 } } })).toBe(false);
  });

  it('validates KeeperToDaemonMsg and DaemonToKeeperMsg IPC unions and rejects malformed frames #TS-10 #PR-1', () => {
    const k2d = [
      { t: 'activate', gen: 1 },
      { t: 'backup', id: 'bk_1', destDir: '/data/backups/pre-0.2.0' },
      { t: 'health', id: 'h_1' },
      { t: 'drain', reason: 'handover', outboxDrainMs: 2000 },
      { t: 'drain', reason: 'shutdown' },
      { t: 'drain', reason: 'rollback', outboxDrainMs: 0 },
      { t: 'slots.sync', status: probationStatus },
      { t: 'keeper.reloading', id: 'rl_1', socketPath: '/tmp/adopt.sock', token: 'abc', graceMs: 15000 },
      { t: 'keeper.adopt', token: 'abc', gen: 2 },
    ];
    for (const msg of k2d) expect(errors(KeeperToDaemonMsg, msg)).toEqual([]);

    expect(check(KeeperToDaemonMsg, { t: 'activate', gen: 0 })).toBe(false);
    expect(check(KeeperToDaemonMsg, { t: 'drain', reason: 'crash' })).toBe(false);
    expect(check(KeeperToDaemonMsg, { t: 'backup', id: '', destDir: '/tmp/b' })).toBe(false);
    expect(check(KeeperToDaemonMsg, { t: 'slots.sync', status: { state: 'steady' } })).toBe(false);
    expect(check(KeeperToDaemonMsg, { t: 'unknown' })).toBe(false);

    const d2k = [
      {
        t: 'starting',
        gen: 2,
        pid: 12400,
        stage: 'replaying',
        bytesDone: 1024,
        bytesTotal: 4096,
        records: 42,
        segmentsDone: 1,
        segmentsTotal: 2,
      },
      {
        t: 'prewarmed',
        gen: 2,
        version: '0.2.0',
        protocol: 1,
        schemaVersion: 1,
        minReaderVersion: 1,
        dataDir: '/data',
        logPath: '/data/log.sqlite',
        tenants: ['alpha', 'beta'],
      },
      { t: 'backup.done', id: 'bk_1', ok: true, files: ['/data/backups/log.sqlite'] },
      { t: 'backup.done', id: 'bk_2', ok: false, error: 'ENOSPC' },
      {
        t: 'serving',
        gen: 2,
        pid: 12400,
        startedAt: 1733600000000,
        dbMinReaderVersion: 1,
        channels: [
          { id: 'lark-bot', account: 'default', state: 'running', connected: true },
          { id: 'mailbox', account: 'me', tenant: 'alice', state: 'running', connected: true },
        ],
        listeners: ['local', 'console'],
        handoverReadyMs: 420,
        adoptSupported: true,
      },
      {
        t: 'healthy',
        id: 'h_1',
        ok: true,
        eventLoopLagMs: 4.5,
        maxEventLoopDelayMs: 28,
        replay: { eventsApplied: 100, queuedEvents: 0, unackedBytes: 0 },
        sqliteOk: true,
        channelsFailed: 0,
        channelsDisconnected: 0,
        channelsTotal: 1,
        tenantsFailed: 0,
      },
      {
        t: 'released',
        gen: 1,
        clean: true,
        timedOut: [],
        drainedMs: 180,
        channelsClosedAt: 1733599999900,
      },
      { t: 'fatal', gen: 2, stage: 'prewarm', message: 'invalid config' },
      {
        t: 'config.status',
        gen: 2,
        configFollow: {
          state: 'invalid',
          at: 1733600001000,
          revision: '0123456789abcdef',
          error: 'the config file is not valid JSON',
          message: 'invalid config file; running config unchanged',
        },
      },
      { t: 'keeper.reload_ready', id: 'rl_1', ok: true },
      { t: 'keeper.reload_ready', id: 'rl_2', ok: false, error: 'daemon draining' },
    ];
    for (const msg of d2k) expect(errors(DaemonToKeeperMsg, msg)).toEqual([]);

    expect(check(DaemonToKeeperMsg, { t: 'prewarmed', gen: 1, version: '0.2.0' })).toBe(false);
    expect(check(DaemonToKeeperMsg, { t: 'healthy', id: 'h_1', ok: true, eventLoopLagMs: -1, sqliteOk: true, channelsFailed: 0, channelsDisconnected: 0, channelsTotal: 0, tenantsFailed: 0 })).toBe(false);
    expect(check(DaemonToKeeperMsg, { t: 'serving', gen: 1, pid: 0, startedAt: 1, dbMinReaderVersion: 1, channels: [], listeners: [], handoverReadyMs: 1 })).toBe(false);
    expect(check(DaemonToKeeperMsg, { t: 'released', gen: 1, clean: 'yes', drainedMs: 10 })).toBe(false);
  });

  it('registers host.slots.status, slots.changed, AdminStatus.slots, and EXEC_CLOSE.handover #TS-10 #PR-1', () => {
    expect(HOST_REQUEST_FRAME_TYPES).toContain('host.slots.status');
    expect(HOST_RESULT_VALUES['host.slots.status']).toBe(HostSlotsStatus);
    expect(errors(HostRequestFrame, { v: 1, type: 'host.slots.status', id: 'req_1' })).toEqual([]);
    expect(check(HostRequestFrame, { v: 1, type: 'host.slots.status' })).toBe(false);

    expect(HOST_EVENT_FRAME_TYPES).toContain('slots.changed');
    expect(errors(SlotsChanged, { v: 1, type: 'slots.changed', status: probationStatus })).toEqual([]);
    expect(errors(HostEventFrame, { v: 1, type: 'slots.changed', status: steadyStatus })).toEqual([]);
    expect(check(HostEventFrame, { v: 1, type: 'slots.changed', status: { state: 'bogus' } })).toBe(false);

    const baseAdminStatus = {
      version: '0.2.0',
      protocol: 1,
      pid: 12400,
      startedAt: 1733600000000,
      now: 1733600050000,
      dataDir: '/data',
      socket: '/data/run/aio.sock',
      host: { connected: false },
      channels: [],
      agents: [],
      sessions: { total: 0, live: 0, running: 0 },
      runs: { running: [] },
      queue: { head: 0 },
    };
    expect(errors(AdminStatus, baseAdminStatus)).toEqual([]);
    expect(errors(AdminStatus, { ...baseAdminStatus, slots: probationStatus })).toEqual([]);
    const okFollow = {
      state: 'ok' as const,
      at: 1733600000000,
      revision: 'abcdef0123456789',
      applied: 'restart' as const,
      restartSections: ['agents', 'policy'],
      message: 'takes effect at the next start: agents, policy',
      channels: { started: [{ type: 'bridge', account: 'b1' }], stopped: [] },
    };
    expect(errors(ConfigFollowStatus, okFollow)).toEqual([]);
    expect(errors(HostSlotsStatus, { ...steadyStatus, configFollow: okFollow })).toEqual([]);
    expect(errors(AdminStatus, { ...baseAdminStatus, configFollow: okFollow })).toEqual([]);
    expect(
      errors(AdminConfigPutResult, {
        revision: 'abcdef0123456789',
        issues: [],
        applied: 'restart',
        restartSections: ['policy'],
      }),
    ).toEqual([]);
    expect(check(AdminStatus, { ...baseAdminStatus, slots: { state: 'invalid' } })).toBe(false);

    expect(EXEC_CLOSE.handover).toBe(1012);
    expect(EXEC_BYE_REASONS).toContain('host_handover');
    expect(errors(ExecBye, { t: 'bye', reason: 'host_handover' })).toEqual([]);
  });
});
