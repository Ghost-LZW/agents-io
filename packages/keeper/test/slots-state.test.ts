import { spawn } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  acquireSlotsLock,
  clearFailedVersionsUpTo,
  checkStepBackCompatibility,
  defaultInspectPid,
  findFailedVersion,
  getOwnPgid,
  inspectPidFromProc,
  isPidAlive,
  isPidRunningNonZombie,
  keeperLockPath,
  keeperStatePath,
  otherSlot,
  readCurrentSlot,
  readKeeperState,
  readOwnPgidFromProc,
  readSlotMeta,
  reapOrphanPid,
  recordFailedVersion,
  setCurrentSlot,
  settle,
  SlotsLockError,
  writeKeeperState,
  writeSlotMeta,
  type SlotMetadata,
} from '../src/index.js';

const temps: string[] = [];
const spawnedPids: number[] = [];

function makeTempDir(prefix = 'aio-keeper-slots-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  temps.push(dir);
  return dir;
}

function sampleMeta(overrides: Partial<SlotMetadata> = {}): SlotMetadata {
  return {
    version: '0.1.0',
    schemaVersion: 1,
    minReaderVersion: 1,
    source: '/src/0.1.0',
    stagedAt: 1733500000000,
    entry: 'packages/daemon/dist/cli.js',
    ...overrides,
  };
}

afterEach(() => {
  for (const pid of spawnedPids.splice(0)) {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch {
      try {
        process.kill(pid, 'SIGKILL');
      } catch {
        // Already exited.
      }
    }
  }
  for (const dir of temps.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('slots state, locking, and crash settlement', () => {
  it('swaps slots/current symlink atomically and reads/writes slot.json metadata #TS-8', () => {
    const slotsDir = makeTempDir();
    expect(otherSlot('a')).toBe('b');
    expect(otherSlot('b')).toBe('a');
    expect(readCurrentSlot(slotsDir)).toBeNull();

    writeSlotMeta(slotsDir, 'a', sampleMeta({ version: '0.1.0', keeperFingerprint: `sha256:${'a'.repeat(64)}` }));
    writeSlotMeta(slotsDir, 'b', sampleMeta({ version: '0.2.0', schemaVersion: 2 }));

    setCurrentSlot(slotsDir, 'a');
    expect(readCurrentSlot(slotsDir)).toBe('a');

    setCurrentSlot(slotsDir, 'b');
    expect(readCurrentSlot(slotsDir)).toBe('b');

    expect(readSlotMeta(slotsDir, 'a')?.version).toBe('0.1.0');
    expect(readSlotMeta(slotsDir, 'a')?.keeperFingerprint).toBe(`sha256:${'a'.repeat(64)}`);
    expect(readSlotMeta(slotsDir, 'b')?.schemaVersion).toBe(2);
    expect(readSlotMeta(slotsDir, 'b')?.keeperFingerprint).toBeUndefined();
  });

  it('writes keeper.json atomically with 0600 permissions while preserving unknown top-level keys #TS-8', () => {
    const slotsDir = makeTempDir();
    const stateFile = keeperStatePath(slotsDir);

    // Simulate a future keeper version having written unknown top-level keys.
    writeFileSync(
      stateFile,
      JSON.stringify(
        {
          v: 1,
          active: 'a',
          dbMinReaderVersion: 1,
          served: { '0.1.0': 1733500000000 },
          failed: [],
          futureFlag: true,
          futureNested: { rollout: 'canary', weights: [1, 2] },
        },
        null,
        2,
      ),
      { mode: 0o600 },
    );

    const loaded = readKeeperState(slotsDir);
    expect(loaded.active).toBe('a');
    expect(loaded.futureFlag).toBe(true);
    expect(loaded.futureNested).toEqual({ rollout: 'canary', weights: [1, 2] });

    // Mutate known fields and persist.
    loaded.active = 'b';
    loaded.activePid = 42424;
    recordFailedVersion(loaded, {
      version: '0.1.9',
      at: 1733550000000,
      stage: 'probation',
      reason: 'health missed',
    });
    writeKeeperState(slotsDir, loaded);

    // Permissions must be 0600.
    const mode = statSync(stateFile).mode & 0o777;
    expect(mode).toBe(0o600);

    // Unknown top-level keys survive read-modify-write.
    const raw = JSON.parse(readFileSync(stateFile, 'utf8')) as Record<string, unknown>;
    expect(raw.active).toBe('b');
    expect(raw.activePid).toBe(42424);
    expect(raw.futureFlag).toBe(true);
    expect(raw.futureNested).toEqual({ rollout: 'canary', weights: [1, 2] });
    expect(findFailedVersion(readKeeperState(slotsDir), '0.1.9')?.reason).toBe('health missed');

    // Even writing a fresh object without spreading extras preserves disk unknown keys.
    writeKeeperState(slotsDir, {
      v: 1,
      active: 'a',
      dbMinReaderVersion: 2,
      served: { '0.1.0': 1733500000000 },
      failed: [],
    });
    const rawAfter = JSON.parse(readFileSync(stateFile, 'utf8')) as Record<string, unknown>;
    expect(rawAfter.active).toBe('a');
    expect(rawAfter.activePid).toBeUndefined();
    expect(rawAfter.dbMinReaderVersion).toBe(2);
    expect(rawAfter.futureFlag).toBe(true);
    expect(rawAfter.futureNested).toEqual({ rollout: 'canary', weights: [1, 2] });
  });

  it('enforces O_EXCL .lock and recovers stale dead-PID and expired locks with inode verification #TS-8', async () => {
    const slotsDir = makeTempDir();
    const lockFile = keeperLockPath(slotsDir);

    // Acquire lock -> second concurrent acquire fails with SlotsLockError.
    const handle = await acquireSlotsLock(slotsDir, { waitTimeoutMs: 50 });
    expect(statSync(lockFile).mode & 0o777).toBe(0o600);

    await expect(acquireSlotsLock(slotsDir, { waitTimeoutMs: 80, pollMs: 10 })).rejects.toBeInstanceOf(SlotsLockError);

    // Release cleans up the lock file.
    handle.release();
    expect(existsSync(lockFile)).toBe(false);

    // Stale dead PID (ESRCH) is recovered automatically.
    writeFileSync(lockFile, JSON.stringify({ pid: 999_999_999, startedAt: Date.now() }), { mode: 0o600 });
    const recoveredDead = await acquireSlotsLock(slotsDir, {
      waitTimeoutMs: 200,
      isPidAlive: () => false,
    });
    expect(JSON.parse(readFileSync(lockFile, 'utf8')).pid).toBe(process.pid);
    recoveredDead.release();

    // Stale age > staleAfterMs is recovered even if PID looks alive.
    writeFileSync(lockFile, JSON.stringify({ pid: process.pid, startedAt: Date.now() - 60_000 }), { mode: 0o600 });
    const recoveredAge = await acquireSlotsLock(slotsDir, {
      staleAfterMs: 30_000,
      waitTimeoutMs: 200,
      isPidAlive: () => true,
    });
    const acquiredIno = recoveredAge.ino;
    expect(lstatSync(lockFile).ino).toBe(acquiredIno);

    // Replace lock file externally; calling release() on old handle must NOT unlink the new file,
    // regardless of whether the filesystem reuses inode numbers (ext4 vs APFS).
    rmSync(lockFile);
    writeFileSync(lockFile, JSON.stringify({ pid: 12345, startedAt: Date.now(), token: 'external-holder' }), {
      mode: 0o600,
    });
    recoveredAge.release();
    expect(existsSync(lockFile)).toBe(true);
    expect(JSON.parse(readFileSync(lockFile, 'utf8')).token).toBe('external-holder');
    rmSync(lockFile);

    // Scenario A: Stale lock holder wakes up and calls release() AFTER another holder recovered
    // the expired lock (even on filesystems like ext4 that immediately reuse freed inodes).
    let clockOffset = 0;
    const movingClock = () => Date.now() + clockOffset;
    const staleHolderA = await acquireSlotsLock(slotsDir, {
      now: movingClock,
      staleAfterMs: 1_000,
      waitTimeoutMs: 50,
    });
    clockOffset = 5_000;
    const liveHolderB = await acquireSlotsLock(slotsDir, {
      now: movingClock,
      staleAfterMs: 1_000,
      waitTimeoutMs: 200,
      isPidAlive: () => true,
    });
    expect(liveHolderB.token).not.toBe(staleHolderA.token);
    // Old holder A releases -> must NOT delete live holder B's lock!
    staleHolderA.release();
    expect(existsSync(lockFile)).toBe(true);
    expect(JSON.parse(readFileSync(lockFile, 'utf8')).token).toBe(liveHolderB.token);
    // Third caller C must still be blocked while B holds the lock.
    await expect(
      acquireSlotsLock(slotsDir, {
        now: movingClock,
        staleAfterMs: 1_000,
        waitTimeoutMs: 60,
        pollMs: 10,
        isPidAlive: () => true,
      }),
    ).rejects.toBeInstanceOf(SlotsLockError);
    liveHolderB.release();
    expect(existsSync(lockFile)).toBe(false);

    // Scenario B: Concurrent stale dead-PID recovery race with immediate inode reuse — Recoverer C
    // reads a dead lock, and before C unlinks it, Recoverer B unlinks the dead lock and creates its
    // own live lock (which reuses the exact same inode on Linux ext4). C must NOT unlink B's live
    // lock as stale!
    writeFileSync(lockFile, JSON.stringify({ pid: 999_999_999, startedAt: Date.now() }) + '\n', { mode: 0o600 });
    let injected = false;
    await expect(
      acquireSlotsLock(slotsDir, {
        waitTimeoutMs: 60,
        pollMs: 10,
        isPidAlive: (pid) => {
          if (pid === 999_999_999 && !injected) {
            injected = true;
            rmSync(lockFile);
            writeFileSync(
              lockFile,
              JSON.stringify({ pid: process.pid, startedAt: Date.now(), token: 'live-holder-b' }) + '\n',
              { mode: 0o600 },
            );
          }
          return pid === process.pid;
        },
      }),
    ).rejects.toBeInstanceOf(SlotsLockError);
    expect(existsSync(lockFile)).toBe(true);
    expect(JSON.parse(readFileSync(lockFile, 'utf8')).token).toBe('live-holder-b');
    rmSync(lockFile);

    // Concurrent contention on a stale dead-PID lock: strictly one recoverer wins mutual exclusion.
    writeFileSync(lockFile, JSON.stringify({ pid: 999_999_998, startedAt: Date.now() }) + '\n', { mode: 0o600 });
    const raceResults = await Promise.allSettled([
      acquireSlotsLock(slotsDir, { waitTimeoutMs: 80, pollMs: 10, isPidAlive: (p) => p === process.pid }),
      acquireSlotsLock(slotsDir, { waitTimeoutMs: 80, pollMs: 10, isPidAlive: (p) => p === process.pid }),
      acquireSlotsLock(slotsDir, { waitTimeoutMs: 80, pollMs: 10, isPidAlive: (p) => p === process.pid }),
      acquireSlotsLock(slotsDir, { waitTimeoutMs: 80, pollMs: 10, isPidAlive: (p) => p === process.pid }),
    ]);
    const winners = raceResults.filter((r) => r.status === 'fulfilled');
    const losers = raceResults.filter((r) => r.status === 'rejected');
    expect(winners.length).toBe(1);
    expect(losers.length).toBe(3);
    for (const w of winners) {
      if (w.status === 'fulfilled') w.value.release();
    }
    expect(existsSync(lockFile)).toBe(false);
  });

  it('settle() marks reversible pending failed and resumes irreversible pending on keeper crash #TS-8 #TS-7', async () => {
    const slotsDir = makeTempDir();
    writeSlotMeta(slotsDir, 'a', sampleMeta({ version: '0.1.0', schemaVersion: 1, minReaderVersion: 1 }));
    writeSlotMeta(slotsDir, 'b', sampleMeta({ version: '0.2.0', schemaVersion: 2, minReaderVersion: 1 }));
    setCurrentSlot(slotsDir, 'a');

    // Case 1: Reversible pending (`pending.slot = 'b' !== currentSlot = 'a'`).
    writeKeeperState(slotsDir, {
      v: 1,
      active: 'b',
      dbMinReaderVersion: 1,
      pending: { slot: 'b', version: '0.2.0', from: '0.1.0', at: 1733600000000 },
      served: { '0.1.0': 1733500000000 },
      failed: [],
    });

    const revDecision = await settle(slotsDir);
    expect(revDecision.action).toBe('start_steady');
    if (revDecision.action === 'start_steady') {
      expect(revDecision.slot).toBe('a');
      expect(revDecision.meta.version).toBe('0.1.0');
      expect(revDecision.failedPending?.version).toBe('0.2.0');
    }
    const afterRev = readKeeperState(slotsDir);
    expect(afterRev.pending).toBeUndefined();
    expect(afterRev.active).toBe('a');
    expect(findFailedVersion(afterRev, '0.2.0')?.reason).toBe('keeper_died_during_probation');

    // Case 2: Irreversible pending (`pending.slot = 'b' === currentSlot = 'b'` and `irreversible: true`).
    writeSlotMeta(slotsDir, 'b', sampleMeta({ version: '0.3.0', schemaVersion: 2, minReaderVersion: 2 }));
    setCurrentSlot(slotsDir, 'b');
    writeKeeperState(slotsDir, {
      v: 1,
      active: 'b',
      dbMinReaderVersion: 2,
      pending: {
        slot: 'b',
        version: '0.3.0',
        from: '0.1.0',
        at: 1733600000000,
        irreversible: true,
        backupPath: '/data/backups/pre-0.3.0',
      },
      served: { '0.1.0': 1733500000000 },
      failed: [],
    });

    const irrevDecision = await settle(slotsDir);
    expect(irrevDecision.action).toBe('resume_probation');
    if (irrevDecision.action === 'resume_probation') {
      expect(irrevDecision.slot).toBe('b');
      expect(irrevDecision.pending.irreversible).toBe(true);
      expect(irrevDecision.pending.backupPath).toBe('/data/backups/pre-0.3.0');
    }
    expect(readKeeperState(slotsDir).pending?.version).toBe('0.3.0');
  });

  it('refuses schema-incompatible step-back in settle() and checkStepBackCompatibility() #TS-6 #TS-7', async () => {
    const slotsDir = makeTempDir();
    const metaA = sampleMeta({ version: '0.1.0', schemaVersion: 1, minReaderVersion: 1 });
    writeSlotMeta(slotsDir, 'a', metaA);
    setCurrentSlot(slotsDir, 'a');

    // Schema gate check helper.
    const gate = checkStepBackCompatibility({
      dbMinReaderVersion: 2,
      targetSlot: 'a',
      targetMeta: metaA,
      irreversible: false,
    });
    expect(gate.ok).toBe(false);
    if (!gate.ok) expect(gate.code).toBe('incompatible_rollback_schema');

    const irrevGate = checkStepBackCompatibility({
      dbMinReaderVersion: 1,
      targetSlot: 'a',
      targetMeta: metaA,
      irreversible: true,
    });
    expect(irrevGate.ok).toBe(false);

    // `settle()` enters degraded instead of boot-looping incompatible slot A.
    writeKeeperState(slotsDir, {
      v: 1,
      active: 'b',
      dbMinReaderVersion: 2,
      pending: {
        slot: 'b',
        version: '0.2.0',
        from: '0.1.0',
        at: 1733600000000,
        backupPath: '/data/backups/pre-0.2.0',
      },
      served: { '0.1.0': 1733500000000 },
      failed: [],
    });

    const decision = await settle(slotsDir);
    expect(decision.action).toBe('degraded');
    if (decision.action === 'degraded') {
      expect(decision.reason).toContain('dbMinReaderVersion (2)');
      expect(decision.backupPath).toBe('/data/backups/pre-0.2.0');
    }
  });

  it('reaps real orphan child processes via self-drain, SIGTERM, and process-group -pid SIGKILL #TS-8', async () => {
    const slotsDir = makeTempDir();
    writeSlotMeta(slotsDir, 'a', sampleMeta({ version: '0.1.0' }));
    setCurrentSlot(slotsDir, 'a');

    // 1. Orphan that self-drains quickly.
    const selfDraining = spawn(process.execPath, ['-e', 'setTimeout(() => process.exit(0), 60)'], {
      detached: true,
      stdio: 'ignore',
    });
    spawnedPids.push(selfDraining.pid!);
    selfDraining.unref();
    const r1 = await reapOrphanPid(selfDraining.pid!, {
      selfDrainWaitMs: 1_000,
      sigtermWaitMs: 200,
      sigkillWaitMs: 500,
      pollMs: 15,
    });
    expect(r1.outcome).toBe('self_drained');
    expect(isPidRunningNonZombie(selfDraining.pid!)).toBe(false);

    // 2. Orphan that waits until SIGTERM.
    const sigtermChild = spawn(
      process.execPath,
      ['-e', 'process.on("SIGTERM", () => process.exit(0)); setInterval(() => {}, 1000);'],
      { detached: true, stdio: 'ignore' },
    );
    spawnedPids.push(sigtermChild.pid!);
    sigtermChild.unref();
    const r2 = await reapOrphanPid(sigtermChild.pid!, {
      selfDrainWaitMs: 60,
      sigtermWaitMs: 1_000,
      sigkillWaitMs: 500,
      pollMs: 15,
    });
    expect(r2.outcome).toBe('sigterm');
    expect(isPidRunningNonZombie(sigtermChild.pid!)).toBe(false);

    // 3. Wedged orphan ignoring SIGTERM and holding a non-detached sub-child in its process group.
    const childPidFile = join(slotsDir, 'subchild.pid');
    const wedged = spawn(
      process.execPath,
      [
        '-e',
        `
        const fs = require('node:fs');
        const { spawn } = require('node:child_process');
        process.on('SIGTERM', () => {});
        const sub = spawn(process.execPath, ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);'], { stdio: 'ignore' });
        fs.writeFileSync(${JSON.stringify(childPidFile)}, String(sub.pid));
        setInterval(() => {}, 1000);
        `,
      ],
      { detached: true, stdio: 'ignore' },
    );
    spawnedPids.push(wedged.pid!);
    wedged.unref();

    // Wait for sub-child PID file to appear.
    const deadline = Date.now() + 3_000;
    while (!existsSync(childPidFile) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 20));
    }
    const subPid = Number(readFileSync(childPidFile, 'utf8').trim());
    expect(subPid).toBeGreaterThan(0);
    expect(isPidAlive(wedged.pid!)).toBe(true);
    expect(isPidAlive(subPid)).toBe(true);

    // Wire wedged PID into keeper.json `activePid` and run `settle()`.
    writeKeeperState(slotsDir, {
      v: 1,
      active: 'a',
      activePid: wedged.pid!,
      dbMinReaderVersion: 1,
      served: { '0.1.0': 1733500000000 },
      failed: [],
    });

    const settled = await settle(slotsDir, {
      selfDrainWaitMs: 60,
      sigtermWaitMs: 120,
      sigkillWaitMs: 1_000,
      pollMs: 15,
    });
    expect(settled.action).toBe('start_steady');
    expect(settled.reaped[0]?.outcome).toBe('sigkill');
    expect(isPidRunningNonZombie(wedged.pid!)).toBe(false);
    // Process-group -pid SIGKILL must also have reaped the non-detached sub-child!
    await new Promise((r) => setTimeout(r, 50));
    expect(isPidRunningNonZombie(subPid)).toBe(false);
    expect(readKeeperState(slotsDir).activePid).toBeUndefined();
  });

  it('guards reapOrphanPid against pid<=1, own PGID, unrelated reused PIDs, and EPERM #TS-8', async () => {
    const sentSignals: Array<{ pid: number; sig: NodeJS.Signals }> = [];
    const sendSpy = (pid: number, sig: NodeJS.Signals) => {
      sentSignals.push({ pid, sig });
    };

    // 1. pid <= 1, self, and ppid are never signaled (prevents kill(-1, SIGKILL)!).
    for (const badPid of [-5, 0, 1, process.pid, process.ppid]) {
      const res = await reapOrphanPid(badPid, {
        isPidAlive: () => true,
        sendSignal: sendSpy,
        selfDrainWaitMs: 10,
        sigtermWaitMs: 10,
        sigkillWaitMs: 10,
      });
      expect(res.outcome).toBe('already_gone');
    }
    expect(sentSignals).toEqual([]);

    // 2. PID sharing keeper's own PGID is never signaled.
    const samePgidRes = await reapOrphanPid(44444, {
      isPidAlive: () => true,
      inspectPid: () => ({ pgid: 7777, comm: 'node', args: 'node cli.js serve' }),
      ownPgid: 7777,
      sendSignal: sendSpy,
      selfDrainWaitMs: 10,
      sigtermWaitMs: 10,
      sigkillWaitMs: 10,
    });
    expect(samePgidRes.outcome).toBe('already_gone');
    expect(sentSignals).toEqual([]);

    // 3. Reused PID running an unrelated command (not node/aio) is never signaled.
    const reusedRes = await reapOrphanPid(55555, {
      isPidAlive: () => true,
      inspectPid: () => ({ pgid: 55555, comm: 'sshd', args: 'sshd: user@pts/0' }),
      ownPgid: 7777,
      sendSignal: sendSpy,
      selfDrainWaitMs: 10,
      sigtermWaitMs: 10,
      sigkillWaitMs: 10,
    });
    expect(reusedRes.outcome).toBe('already_gone');
    expect(sentSignals).toEqual([]);

    // 4. EPERM (another UID owns the reused PID) is treated as already_gone, never still_alive.
    const epermRes = await reapOrphanPid(55556, {
      isPidAlive: () => true,
      inspectPid: () => ({ pgid: 55556, comm: 'node', args: 'node server.js' }),
      ownPgid: 7777,
      sendSignal: () => {
        const err = new Error('EPERM') as NodeJS.ErrnoException;
        err.code = 'EPERM';
        throw err;
      },
      selfDrainWaitMs: 10,
      sigtermWaitMs: 10,
      sigkillWaitMs: 10,
    });
    expect(epermRes.outcome).toBe('already_gone');

    // 5. Non-group-leader node PID (pgid !== pid) gets direct pid SIGKILL, never -pid.
    let alive = true;
    const nonLeaderRes = await reapOrphanPid(66666, {
      isPidAlive: () => alive,
      inspectPid: () => ({ pgid: 66000, comm: 'node', args: 'node cli.js serve' }),
      ownPgid: 7777,
      sendSignal: (target, sig) => {
        sentSignals.push({ pid: target, sig });
        if (sig === 'SIGKILL') alive = false;
      },
      selfDrainWaitMs: 10,
      sigtermWaitMs: 15,
      sigkillWaitMs: 50,
      pollMs: 5,
    });
    expect(nonLeaderRes.outcome).toBe('sigkill');
    expect(sentSignals).toEqual([
      { pid: 66666, sig: 'SIGTERM' },
      { pid: 66666, sig: 'SIGKILL' },
    ]);
  });

  it('reaps orphans via Linux /proc without requiring ps (handles spaces/parens in comm, NUL cmdline, PID 1 ownPgid, and safety guards) #TS-8', async () => {
    const procRoot = makeTempDir('aio-fake-proc-');
    const writeProc = (pid: number, comm: string, ppid: number, pgrp: number, cmdline: string[]) => {
      const pdir = join(procRoot, String(pid));
      mkdirSync(pdir, { recursive: true });
      writeFileSync(pdir + '/stat', `${pid} (${comm}) S ${ppid} ${pgrp} ${pgrp} 0 -1 4194304 0 0 0 0 0 0 0 0 20 0 1 0 100 0 0\n`);
      writeFileSync(pdir + '/cmdline', cmdline.length > 0 ? cmdline.join('\0') + '\0' : '');
    };

    // Container PID 1 keeper + own process PGID.
    writeProc(1, 'node', 0, 1, ['/usr/local/bin/node', '/srv/aio/slots/a/packages/daemon/dist/cli.js', 'host', 'keep']);
    writeProc(process.pid, 'node', 1, 7777, ['/usr/local/bin/node', 'keeper.js']);

    // Detached orphan daemon whose comm contains spaces and parentheses.
    writeProc(42001, 'node (worker 1)', 1, 42001, ['/usr/local/bin/node', '/srv/aio/slots/a/packages/daemon/dist/cli.js', 'serve']);
    // Unrelated reused PID (`sshd`).
    writeProc(42002, 'sshd', 1, 42002, ['/usr/sbin/sshd', '-D']);
    // Process sharing keeper's own PGID (must NOT be signaled).
    writeProc(42003, 'node', process.pid, 7777, ['/usr/local/bin/node', 'sibling.js']);
    // Process with empty cmdline (falls back to comm).
    writeProc(42004, 'aio', 1, 42004, []);

    expect(readOwnPgidFromProc(procRoot, 1)).toBe(1);
    expect(getOwnPgid({ procRoot, pid: 1 })).toBe(1);
    expect(inspectPidFromProc(42001, procRoot)).toEqual({
      pgid: 42001,
      comm: 'node (worker 1)',
      args: '/usr/local/bin/node /srv/aio/slots/a/packages/daemon/dist/cli.js serve',
    });
    expect(defaultInspectPid(42004, { procRoot })).toEqual({
      pgid: 42004,
      comm: 'aio',
      args: 'aio',
    });
    expect(defaultInspectPid(999999, { procRoot })).toBeNull();

    // 1. Reaping detached node orphan through fake /proc root escalates SIGTERM -> group -pid SIGKILL without calling ps.
    const sent: Array<{ pid: number; sig: NodeJS.Signals }> = [];
    let alive = true;
    const prevPath = process.env.PATH;
    process.env.PATH = ''; // Ensure `ps` cannot be executed even if anything tried!
    try {
      const r1 = await reapOrphanPid(42001, {
        procRoot,
        isPidAlive: () => alive,
        sendSignal: (target, sig) => {
          sent.push({ pid: target, sig });
          if (sig === 'SIGKILL') alive = false;
        },
        selfDrainWaitMs: 10,
        sigtermWaitMs: 15,
        sigkillWaitMs: 50,
        pollMs: 5,
      });
      expect(r1.outcome).toBe('sigkill');
      expect(sent).toEqual([
        { pid: 42001, sig: 'SIGTERM' },
        { pid: -42001, sig: 'SIGKILL' },
      ]);

      // 2. Unrelated sshd process is refused.
      sent.length = 0;
      const r2 = await reapOrphanPid(42002, {
        procRoot,
        isPidAlive: () => true,
        sendSignal: (target, sig) => sent.push({ pid: target, sig }),
        selfDrainWaitMs: 10,
        sigtermWaitMs: 10,
        sigkillWaitMs: 10,
      });
      expect(r2.outcome).toBe('already_gone');
      expect(sent).toEqual([]);

      // 3. Process sharing keeper's own PGID is refused.
      const r3 = await reapOrphanPid(42003, {
        procRoot,
        isPidAlive: () => true,
        sendSignal: (target, sig) => sent.push({ pid: target, sig }),
        selfDrainWaitMs: 10,
        sigtermWaitMs: 10,
        sigkillWaitMs: 10,
      });
      expect(r3.outcome).toBe('already_gone');
      expect(sent).toEqual([]);

      // 4. Zombie (`Z`) process is treated as already_gone without burning timers or entering degraded.
      const zombieDir = join(procRoot, '42005');
      mkdirSync(zombieDir, { recursive: true });
      writeFileSync(
        zombieDir + '/stat',
        '42005 (node) Z 1 42005 42005 0 -1 4194304 0 0 0 0 0 0 0 0 20 0 1 0 100 0 0\n',
      );
      writeFileSync(zombieDir + '/cmdline', '');
      expect(inspectPidFromProc(42005, procRoot)).toBeNull();
      const r4 = await reapOrphanPid(42005, {
        procRoot,
        isPidAlive: () => true,
        sendSignal: (target, sig) => sent.push({ pid: target, sig }),
        selfDrainWaitMs: 10,
        sigtermWaitMs: 10,
        sigkillWaitMs: 10,
      });
      expect(r4.outcome).toBe('already_gone');
      expect(sent).toEqual([]);
    } finally {
      process.env.PATH = prevPath;
    }
  });
});

describe('clearFailedVersionsUpTo', () => {
  it('a version that passed probation clears quarantines of older versions, keeps newer ones', () => {
    const f = (version: string) => ({ version, stage: 'probation', reason: 'x', at: 1 });
    const state = { failed: [f('0.1.0'), f('0.2.0'), f('0.9.0')] } as unknown as Parameters<typeof clearFailedVersionsUpTo>[0];
    clearFailedVersionsUpTo(state, '0.2.0');
    expect(state.failed.map((x) => x.version)).toEqual(['0.9.0']);
  });
});
