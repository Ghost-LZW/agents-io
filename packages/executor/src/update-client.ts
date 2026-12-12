import { randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
} from 'node:fs';
import { open } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import {
  downloadToFile,
  KeeperControlClient,
  KeeperControlError,
  sha256File,
} from '@agents-io/keeper';
import {
  compareSemver,
  describeTlsError,
  ensurePrivateDir,
  EXEC_UPDATE_LIMITS,
  type ExecReleaseOffer,
  type ExecUpdateApply,
  type ExecUpdateProgress,
  type ExecUpdateReport,
  type HostSlotsStatus,
} from '@agents-io/protocol';
import type { ExecLog } from './bindings.js';
import type { Dialer } from './link.js';

/*
 * Executor-side async WS/HTTPS update client and `@agents-io/keeper` control bridge
 * (docs/design/executor-update/README.md §2.3, §2.4; INVARIANTS EU-1..EU-3).
 */

export interface ExecutorKeeperContext {
  readonly slotsDir: string;
  readonly socketPath: string;
  readonly status: () => HostSlotsStatus | undefined;
  readonly subscribeStatus?: (fn: (status: HostSlotsStatus) => void) => () => void;
}

export class UpdateTransferStalledError extends Error {
  readonly code = 'update_transfer_stalled';
  constructor(message: string) {
    super(message);
    this.name = 'UpdateTransferStalledError';
  }
}

export interface ExecutorUpdateClientOptions {
  readonly stateDir: string;
  readonly log: ExecLog;
  readonly activeVersion: string;
  readonly keeper?: ExecutorKeeperContext;
  readonly dialers: Map<string, Dialer>;
  readonly fetchFn?: typeof fetch;
  /** Override per-chunk inactivity timeout for tests (defaults to `EXEC_UPDATE_LIMITS.chunkTimeoutMs`). */
  readonly chunkTimeoutMs?: number;
  /** How long the keeper may stay silent on the update connection (default `KEEPER_IDLE_TIMEOUT_MS`). */
  readonly keeperIdleTimeoutMs?: number;
  /** How often to read the keeper's state after losing the update connection (default 2 s). */
  readonly keeperPollMs?: number;
  /** How long to wait on the keeper's state after losing the update connection (default sized to the bundle). */
  readonly keeperWaitMs?: number;
}

/** A keeper sends a heartbeat every 10 s while it works; this much silence means it is not answering. */
export const KEEPER_IDLE_TIMEOUT_MS = 60_000;

/**
 * How long to wait for a keeper that went silent (one that predates heartbeats, or a dropped
 * connection) to finish an update, read from its state: ten minutes plus a minute per 4 MiB of bundle,
 * which unpacks to several times its size and is scanned file by file on a loaded machine.
 */
export function keeperWaitBudgetMs(bundleBytes: number): number {
  return 10 * 60_000 + Math.ceil(bundleBytes / (4 * 1024 * 1024)) * 60_000;
}

type KeeperOutcome =
  | { ok: true; status?: HostSlotsStatus }
  | { ok: false; message: string; status?: HostSlotsStatus }
  | { draining: true };

function isRegularFile(p: string): boolean {
  try {
    return statSync(p).isFile();
  } catch {
    return false;
  }
}

export class ExecutorUpdateClient {
  readonly updatesDir: string;
  private readonly offers = new Map<string, { dialer: Dialer; release: ExecReleaseOffer }>();
  private activeUpdate: { state: 'staging' | 'switching'; targetVersion: string; progress?: ExecUpdateProgress } | undefined;
  private lastError: { version: string; message: string; errorCode?: string } | undefined;
  private readonly autoFailedVersions = new Set<string>();
  private draining = false;
  private unsubSlots: (() => void) | undefined;
  /** The release being staged ahead of the host's switch (EU-7), and those staged so in this process. */
  private prestaging: { sha256: string; done: Promise<void> } | undefined;
  private readonly prestaged = new Set<string>();

  constructor(private readonly o: ExecutorUpdateClientOptions) {
    this.updatesDir = join(resolve(o.stateDir), 'updates');
    this.unsubSlots = o.keeper?.subscribeStatus?.((status) => {
      void this.onSlotsSync(status);
    });
  }

  /** Remove stale `.part` and `.tar.gz` artifacts under `<stateDir>/updates/`, except `keep`. */
  pruneStale(...keep: string[]): void {
    if (!existsSync(this.updatesDir)) return;
    let entries: string[];
    try {
      entries = readdirSync(this.updatesDir);
    } catch {
      return;
    }
    for (const name of entries) {
      if (!name.endsWith('.part') && !name.endsWith('.tar.gz')) continue;
      const p = join(this.updatesDir, name);
      if (keep.some((k) => resolve(p) === resolve(k))) continue;
      try {
        rmSync(p, { force: true });
      } catch {
        // Best-effort cleanup.
      }
    }
  }

  close(): void {
    this.draining = true;
    this.unsubSlots?.();
    this.unsubSlots = undefined;
  }

  private async queryKeeperStatus(): Promise<HostSlotsStatus | undefined> {
    if (!this.o.keeper) return undefined;
    try {
      const client = new KeeperControlClient(this.o.keeper.socketPath, { commandHintPrefix: 'aio exec' });
      const resp = await client.status({ timeoutMs: 2_000 });
      if (resp.ok && resp.status) return resp.status;
    } catch {
      // Fall back to latest pushed `slots.sync` snapshot if keeper.sock isn't ready yet.
    }
    return this.o.keeper.status();
  }

  async buildReport(preloadedStatus?: HostSlotsStatus): Promise<ExecUpdateReport> {
    if (!this.o.keeper) {
      return { managed: false, state: 'unmanaged' };
    }
    const status = preloadedStatus ?? (await this.queryKeeperStatus());
    const activeSlot = status?.activeSlot ?? undefined;
    const keeperRestartNeeded = status?.keeperRestartNeeded;
    // A quarantine of a version at or below the running one is stale (a later version passed probation).
    const failed = (status?.failed ?? []).filter((f) => {
      try {
        return compareSemver(f.version, this.o.activeVersion) > 0;
      } catch {
        return true;
      }
    });

    let quarantinedVersion: string | undefined;
    for (const { release } of this.offers.values()) {
      if (failed.some((f) => f.version === release.version)) {
        quarantinedVersion = release.version;
        break;
      }
    }
    if (!quarantinedVersion && failed.length > 0) {
      quarantinedVersion = failed[failed.length - 1]!.version;
    }

    if (this.activeUpdate) {
      return {
        managed: true,
        state: this.activeUpdate.state,
        targetVersion: this.activeUpdate.targetVersion,
        ...(activeSlot ? { activeSlot } : {}),
        ...(keeperRestartNeeded !== undefined ? { keeperRestartNeeded } : {}),
        ...(quarantinedVersion ? { quarantinedVersion } : {}),
        ...(this.activeUpdate.progress ? { progress: this.activeUpdate.progress } : {}),
      };
    }

    if (status?.state === 'probation' || status?.state === 'handing_over') {
      return {
        managed: true,
        state: 'probation',
        targetVersion: status.probation?.version ?? this.o.activeVersion,
        ...(activeSlot ? { activeSlot } : {}),
        ...(keeperRestartNeeded !== undefined ? { keeperRestartNeeded } : {}),
        ...(quarantinedVersion ? { quarantinedVersion } : {}),
      };
    }

    if (this.lastError) {
      return {
        managed: true,
        state: 'failed',
        targetVersion: this.lastError.version,
        ...(activeSlot ? { activeSlot } : {}),
        ...(keeperRestartNeeded !== undefined ? { keeperRestartNeeded } : {}),
        ...(quarantinedVersion ? { quarantinedVersion } : {}),
        ...(this.lastError.errorCode ? { errorCode: this.lastError.errorCode } : {}),
        error: this.lastError.message,
      };
    }

    let bestOffered: ExecReleaseOffer | undefined;
    for (const { release } of this.offers.values()) {
      if (release.policy === 'offered' && compareSemver(release.version, this.o.activeVersion) > 0) {
        if (!bestOffered || compareSemver(release.version, bestOffered.version) > 0) {
          bestOffered = release;
        }
      }
    }

    const lh = status?.lastHandover;
    if (
      lh &&
      (lh.outcome === 'stepped_back' ||
        lh.outcome === 'rescued' ||
        lh.outcome === 'failed' ||
        lh.outcome === 'degraded')
    ) {
      const offerMatchesRolledBack =
        !bestOffered || lh.to === bestOffered.version || failed.some((f) => f.version === bestOffered.version);
      if (offerMatchesRolledBack) {
        const qVer = quarantinedVersion ?? lh.to;
        const err = lh.reason ?? failed.find((f) => f.version === qVer)?.reason;
        return {
          managed: true,
          state: 'rolled_back',
          targetVersion: lh.to,
          ...(activeSlot ? { activeSlot } : {}),
          ...(keeperRestartNeeded !== undefined ? { keeperRestartNeeded } : {}),
          ...(qVer ? { quarantinedVersion: qVer } : {}),
          ...(err ? { error: err } : {}),
        };
      }
    }

    if (bestOffered) {
      return {
        managed: true,
        state: 'offered',
        targetVersion: bestOffered.version,
        ...(activeSlot ? { activeSlot } : {}),
        ...(keeperRestartNeeded !== undefined ? { keeperRestartNeeded } : {}),
        ...(quarantinedVersion ? { quarantinedVersion } : {}),
      };
    }

    return {
      managed: true,
      state: 'idle',
      ...(activeSlot ? { activeSlot } : {}),
      ...(keeperRestartNeeded !== undefined ? { keeperRestartNeeded } : {}),
      ...(quarantinedVersion ? { quarantinedVersion } : {}),
    };
  }

  private broadcastStatus(report: ExecUpdateReport): void {
    for (const d of this.o.dialers.values()) {
      d.sendUpdateStatus(report);
    }
  }

  private async emitCurrentStatus(preloadedStatus?: HostSlotsStatus): Promise<void> {
    const report = await this.buildReport(preloadedStatus);
    this.broadcastStatus(report);
  }

  async emitSwitching(): Promise<void> {
    this.draining = true;
    if (!this.o.keeper) return;
    const status = this.o.keeper.status();
    const activeSlot = status?.activeSlot ?? undefined;
    this.broadcastStatus({
      managed: true,
      state: 'switching',
      ...(this.activeUpdate ? { targetVersion: this.activeUpdate.targetVersion } : {}),
      ...(activeSlot ? { activeSlot } : {}),
      ...(status?.keeperRestartNeeded !== undefined ? { keeperRestartNeeded: status.keeperRestartNeeded } : {}),
    });
  }

  private async onSlotsSync(status: HostSlotsStatus): Promise<void> {
    if (this.draining) return;
    await this.emitCurrentStatus(status);
    if (status.state === 'steady' && !this.activeUpdate) {
      await this.evaluateOffers(status);
    }
  }

  async onLive(dialer: Dialer, release?: ExecReleaseOffer): Promise<void> {
    if (this.draining) return;
    if (dialer.hostId) {
      if (release) {
        if (this.lastError && compareSemver(release.version, this.lastError.version) > 0) {
          this.lastError = undefined;
        }
        this.offers.set(dialer.hostId, { dialer, release });
      } else {
        this.offers.delete(dialer.hostId);
      }
      await this.emitCurrentStatus();
      if (release) await this.evaluateOffers();
    }
  }

  async onOffer(dialer: Dialer, release: ExecReleaseOffer): Promise<void> {
    if (this.draining) return;
    if (this.lastError && compareSemver(release.version, this.lastError.version) > 0) {
      this.lastError = undefined;
    }
    if (dialer.hostId) {
      this.offers.set(dialer.hostId, { dialer, release });
    }
    await this.emitCurrentStatus();
    await this.evaluateOffers();
  }

  /**
   * The host is updating to `release` (`update.prestage`, EU-7): fetch it and have the keeper stage it into
   * the spare slot now, so the update that follows the host's switch only checks and hands over. Switches
   * nothing and reports nothing as an update: a failure here only means the update does the work itself.
   */
  async onPrestage(dialer: Dialer, release: ExecReleaseOffer): Promise<void> {
    if (!this.o.keeper || this.draining || this.activeUpdate || this.prestaging) return;
    if (compareSemver(release.version, this.o.activeVersion) <= 0) return;
    if (this.prestaged.has(release.sha256)) return;
    if (
      !/^[a-f0-9]{64}$/.test(release.sha256) ||
      !Number.isInteger(release.size) ||
      release.size <= 0 ||
      release.size > EXEC_UPDATE_LIMITS.maxBundleBytes
    ) {
      return;
    }
    const done = this.runPrestage(dialer, release);
    this.prestaging = { sha256: release.sha256, done };
    try {
      await done;
    } finally {
      if (this.prestaging?.done === done) this.prestaging = undefined;
    }
  }

  private async runPrestage(dialer: Dialer, release: ExecReleaseOffer): Promise<void> {
    const keeper = this.o.keeper!;
    const startedAt = Date.now();
    const partPath = join(this.updatesDir, `${release.sha256}.part`);
    const archivePath = join(this.updatesDir, `${release.sha256}.tar.gz`);
    try {
      ensurePrivateDir(this.updatesDir, 'executor updates directory');
      this.pruneStale(partPath, archivePath);
      const haveArchive =
        isRegularFile(archivePath) &&
        statSync(archivePath).size === release.size &&
        sha256File(archivePath) === release.sha256;
      if (!haveArchive) await this.fetchBundle(dialer, release, partPath, archivePath, () => undefined);
      const client = new KeeperControlClient(keeper.socketPath, { commandHintPrefix: 'aio exec' });
      const resp = await client.stage(
        { source: archivePath, sha256: release.sha256 },
        { timeoutMs: this.o.keeperIdleTimeoutMs ?? KEEPER_IDLE_TIMEOUT_MS },
      );
      if (resp.ok) {
        this.prestaged.add(release.sha256);
        this.o.log('info', `update v${release.version}: staged ahead of the host's switch in ${Date.now() - startedAt} ms; it switches when updated`);
      } else if (resp.code === 'invalid_request') {
        this.o.log('info', `update v${release.version}: downloaded ahead of the host's switch (this keeper predates staging ahead)`);
      } else {
        this.o.log('info', `update v${release.version}: not staged ahead (${resp.error ?? resp.code ?? 'refused'}); the update stages it`);
      }
    } catch (err) {
      if (!this.draining) {
        this.o.log('info', `update v${release.version}: not staged ahead (${(err as Error).message}); the update stages it`);
      }
    }
  }

  async onApply(dialer: Dialer, frame: ExecUpdateApply): Promise<void> {
    if (this.draining) return;
    if (!this.o.keeper) {
      dialer.sendUpdateStatus({
        managed: false,
        state: 'unmanaged',
        targetVersion: frame.release.version,
        error: "executor is unmanaged (start this executor with 'aio exec keep')",
      });
      return;
    }
    if (this.activeUpdate) {
      dialer.sendUpdateStatus(await this.buildReport());
      return;
    }
    this.autoFailedVersions.delete(frame.release.version);
    await this.executeUpdate(dialer, frame.release, {
      retry: frame.retry === true,
      force: frame.force === true,
    });
  }

  private async evaluateOffers(preloadedStatus?: HostSlotsStatus): Promise<void> {
    if (!this.o.keeper || this.activeUpdate || this.draining) return;
    const status = preloadedStatus ?? (await this.queryKeeperStatus());
    if (status && status.state !== 'steady') return;

    const failedVersions = new Set((status?.failed ?? []).map((f) => f.version));
    let best: { dialer: Dialer; release: ExecReleaseOffer } | undefined;
    for (const candidate of this.offers.values()) {
      const { release } = candidate;
      if (release.policy !== 'automatic') continue;
      if (compareSemver(release.version, this.o.activeVersion) <= 0) continue;
      if (failedVersions.has(release.version)) continue;
      if (this.autoFailedVersions.has(release.version)) continue;
      if (!best || compareSemver(release.version, best.release.version) > 0) {
        best = candidate;
      }
    }

    if (best) {
      await this.executeUpdate(best.dialer, best.release, { retry: false, force: false });
    }
  }

  private async executeUpdate(
    dialer: Dialer,
    release: ExecReleaseOffer,
    opts: { retry: boolean; force: boolean },
  ): Promise<void> {
    if (!this.o.keeper || this.activeUpdate || this.draining) return;
    if (
      !/^[a-f0-9]{64}$/.test(release.sha256) ||
      !Number.isInteger(release.size) ||
      release.size <= 0 ||
      release.size > EXEC_UPDATE_LIMITS.maxBundleBytes
    ) {
      const msg = 'invalid release offer metadata (sha256 or size out of range)';
      this.o.log('warn', `update to v${release.version} rejected: ${msg}`);
      this.lastError = { version: release.version, message: msg };
      if (release.policy === 'automatic') this.autoFailedVersions.add(release.version);
      await this.emitCurrentStatus();
      return;
    }

    this.lastError = undefined;
    this.activeUpdate = { state: 'staging', targetVersion: release.version };
    await this.emitCurrentStatus();
    // Staging ahead (EU-7) still running: let it finish, then take up what it staged.
    if (this.prestaging) await this.prestaging.done.catch(() => undefined);

    const partPath = join(this.updatesDir, `${release.sha256}.part`);
    const archivePath = join(this.updatesDir, `${release.sha256}.tar.gz`);
    let lastProgressAt = 0;
    const reportTransferProgress = (bytesDone: number, bytesTotal: number, bytesPerSec: number) => {
      if (!this.activeUpdate || this.draining) return;
      const now = Date.now();
      const done = bytesDone >= bytesTotal;
      if (!done && now - lastProgressAt < 500) return;
      lastProgressAt = now;
      const progress: ExecUpdateProgress = { bytesDone, bytesTotal, bytesPerSec };
      this.activeUpdate.progress = progress;
      const pct = bytesTotal > 0 ? Math.min(100, Math.round((bytesDone * 100) / bytesTotal)) : 0;
      const rateKiB = (bytesPerSec / 1024).toFixed(1);
      this.o.log('info', `update v${release.version}: ${bytesDone}/${bytesTotal} bytes (${pct}%, ${rateKiB} KiB/s)`);
      const status = this.o.keeper?.status();
      const activeSlot = status?.activeSlot ?? undefined;
      this.broadcastStatus({
        managed: true,
        state: this.activeUpdate.state,
        targetVersion: this.activeUpdate.targetVersion,
        ...(activeSlot ? { activeSlot } : {}),
        ...(status?.keeperRestartNeeded !== undefined ? { keeperRestartNeeded: status.keeperRestartNeeded } : {}),
        progress,
      });
    };

    try {
      ensurePrivateDir(this.updatesDir, 'executor updates directory');
      this.pruneStale(partPath, archivePath);

      // A retry resumes: the bundle verified by an earlier attempt is still here.
      const haveArchive =
        isRegularFile(archivePath) &&
        statSync(archivePath).size === release.size &&
        sha256File(archivePath) === release.sha256;
      if (!haveArchive) await this.fetchBundle(dialer, release, partPath, archivePath, reportTransferProgress);
      else this.o.log('info', `update v${release.version}: reusing the bundle already downloaded`);

      const outcome = await this.applyThroughKeeper(release, archivePath, opts);
      if ('draining' in outcome) {
        this.activeUpdate = undefined;
        return;
      }
      if (!outcome.ok) {
        this.o.log('warn', `update to v${release.version} failed: ${outcome.message}`);
        this.lastError = { version: release.version, message: outcome.message };
        if (release.policy === 'automatic') this.autoFailedVersions.add(release.version);
        this.activeUpdate = undefined;
        await this.emitCurrentStatus(outcome.status);
        return;
      }

      rmSync(archivePath, { force: true });
      this.activeUpdate = undefined;
      if (!this.draining) {
        await this.emitCurrentStatus(outcome.status);
      }
    } catch (err) {
      if (this.draining) {
        // Handover drain closed keeper.sock mid-call; do not misreport as failed.
        this.activeUpdate = undefined;
        return;
      }
      const msg = (err as Error).message;
      const errorCode =
        err instanceof UpdateTransferStalledError
          ? err.code
          : typeof (err as { code?: unknown }).code === 'string'
            ? (err as { code: string }).code
            : undefined;
      this.o.log('warn', `update to v${release.version} failed: ${msg}`);
      this.lastError = {
        version: release.version,
        message: msg,
        ...(errorCode ? { errorCode } : {}),
      };
      if (release.policy === 'automatic') this.autoFailedVersions.add(release.version);
      this.activeUpdate = undefined;
      await this.emitCurrentStatus();
    }
  }

  /** Download and verify the bundle into `archivePath` (HTTPS first when offered, then the link). */
  private async fetchBundle(
    dialer: Dialer,
    release: ExecReleaseOffer,
    partPath: string,
    archivePath: string,
    reportTransferProgress: (bytesDone: number, bytesTotal: number, bytesPerSec: number) => void,
  ): Promise<void> {
    let downloaded = false;
    let httpsStalledDetail: string | undefined;
    if (release.url) {
      try {
        await downloadToFile(release.url, partPath, this.o.fetchFn ?? fetch, {
          allowInsecureHttp: false,
          maxBytes: release.size,
          idleTimeoutMs: EXEC_UPDATE_LIMITS.httpsIdleTimeoutMs,
          onProgress: ({ bytesDone, bytesTotal, bytesPerSec }) => {
            reportTransferProgress(bytesDone, bytesTotal ?? release.size, bytesPerSec);
          },
        });
        if (statSync(partPath).size === release.size && sha256File(partPath) === release.sha256) {
          downloaded = true;
        } else {
          rmSync(partPath, { force: true });
        }
      } catch (err) {
        const tlsErr = describeTlsError(err, release.url);
        const detail = tlsErr ? tlsErr.message : (err as Error).message;
        if (/timed out/i.test(detail)) {
          httpsStalledDetail = detail;
        }
        this.o.log(tlsErr ? 'warn' : 'info', `update: direct HTTPS fetch failed (${detail}); falling back to WebSocket transfer`);
        rmSync(partPath, { force: true });
      }
    }

    if (!downloaded) {
      try {
        await this.pullOverWs(dialer, release, partPath, reportTransferProgress);
      } catch (wsErr) {
        if (
          httpsStalledDetail &&
          !(wsErr instanceof UpdateTransferStalledError) &&
          /disconnected|closed mid-transfer|link stopping/i.test((wsErr as Error).message)
        ) {
          throw new UpdateTransferStalledError(`update_transfer_stalled: ${httpsStalledDetail}`);
        }
        throw wsErr;
      }
    }

    const finalSize = statSync(partPath).size;
    if (finalSize !== release.size) {
      rmSync(partPath, { force: true });
      throw new Error(`downloaded bundle size mismatch (${finalSize} !== ${release.size})`);
    }
    const actualSha = sha256File(partPath);
    if (actualSha !== release.sha256) {
      rmSync(partPath, { force: true });
      throw new Error(`downloaded bundle SHA-256 mismatch (${actualSha} !== ${release.sha256})`);
    }

    renameSync(partPath, archivePath);
    try {
      chmodSync(archivePath, 0o600);
    } catch {
      // Ignore on unsupported filesystems.
    }
  }

  /** Tell the host the update is still moving (the host's wait is an idle deadline too). */
  private lastKeeperPulseAt = 0;
  private pulseStaging(): void {
    if (!this.activeUpdate || this.draining) return;
    const now = Date.now();
    if (now - this.lastKeeperPulseAt < 5_000) return;
    this.lastKeeperPulseAt = now;
    const status = this.o.keeper?.status();
    const activeSlot = status?.activeSlot ?? undefined;
    this.broadcastStatus({
      managed: true,
      state: this.activeUpdate.state,
      targetVersion: this.activeUpdate.targetVersion,
      ...(activeSlot ? { activeSlot } : {}),
      ...(status?.keeperRestartNeeded !== undefined ? { keeperRestartNeeded: status.keeperRestartNeeded } : {}),
      ...(this.activeUpdate.progress ? { progress: this.activeUpdate.progress } : {}),
    });
  }

  /**
   * Hand the verified bundle to the keeper and follow it to an outcome. The keeper streams progress
   * while it stages and checks, however long that takes on a slow machine; when the connection goes
   * silent or drops anyway (a keeper that predates heartbeats), the outcome is read from its state.
   */
  private async applyThroughKeeper(
    release: ExecReleaseOffer,
    archivePath: string,
    opts: { retry: boolean; force: boolean },
  ): Promise<KeeperOutcome> {
    const keeper = this.o.keeper!;
    const startedAt = Date.now();
    const client = new KeeperControlClient(keeper.socketPath, { commandHintPrefix: 'aio exec' });
    try {
      const resp = await client.update(
        {
          source: archivePath,
          sha256: release.sha256,
          retry: opts.retry,
          force: opts.force,
          wait: false,
        },
        {
          timeoutMs: this.o.keeperIdleTimeoutMs ?? KEEPER_IDLE_TIMEOUT_MS,
          onProgress: (ev) => {
            if (ev.event !== 'working') this.o.log('info', `update v${release.version}: ${ev.event}${ev.message ? `: ${ev.message}` : ''}`);
            this.pulseStaging();
          },
        },
      );
      if (this.draining) return { draining: true };
      if (!resp.ok) return { ok: false, message: resp.error ?? 'keeper rejected update', ...(resp.status ? { status: resp.status } : {}) };
      return { ok: true, ...(resp.status ? { status: resp.status } : {}) };
    } catch (err) {
      if (this.draining) return { draining: true };
      const lost = err instanceof KeeperControlError && (err.code === 'timeout' || err.code === 'connection_closed');
      if (!lost) throw err;
      this.o.log('info', `update v${release.version}: ${(err as Error).message}; following the keeper's state instead`);
      return this.awaitKeeperOutcome(release.version, startedAt, this.o.keeperWaitMs ?? keeperWaitBudgetMs(release.size));
    }
  }

  private async awaitKeeperOutcome(version: string, startedAt: number, waitMs: number): Promise<KeeperOutcome> {
    const deadline = Date.now() + waitMs;
    const pollMs = this.o.keeperPollMs ?? 2_000;
    let last: HostSlotsStatus | undefined;
    for (;;) {
      if (this.draining) return { draining: true };
      const status = await this.queryKeeperStatus();
      if (status) {
        last = status;
        const failed = status.failed.find((f) => f.version === version && f.at >= startedAt);
        if (failed) return { ok: false, message: `${failed.stage}: ${failed.reason}`, status };
        const active = status.activeSlot ? status.slots[status.activeSlot] : undefined;
        if (active?.version === version) return { ok: true, status };
        const working = status.state !== 'steady' && status.state !== 'degraded';
        // `op` is absent from keepers that predate it: those are followed until the deadline.
        if (!working && status.op === null) {
          return {
            ok: false,
            message: `the keeper finished the update to v${version} without applying it (see the keeper log)`,
            status,
          };
        }
      }
      if (Date.now() >= deadline) {
        return {
          ok: false,
          message: `the keeper did not finish the update to v${version} within ${Math.round(waitMs / 1000)}s`,
          ...(last ? { status: last } : {}),
        };
      }
      this.pulseStaging();
      await new Promise((r) => setTimeout(r, pollMs));
    }
  }

  private async pullOverWs(
    dialer: Dialer,
    release: ExecReleaseOffer,
    partPath: string,
    onProgress?: (bytesDone: number, bytesTotal: number, bytesPerSec: number) => void,
  ): Promise<void> {
    let offset = 0;
    if (isRegularFile(partPath)) {
      const existingSize = statSync(partPath).size;
      if (existingSize > 0 && existingSize <= release.size) {
        offset = existingSize;
      } else {
        unlinkSync(partPath);
      }
    }

    const initialOffset = offset;
    const transferStartedAt = Date.now();
    const chunkTimeoutMs = this.o.chunkTimeoutMs ?? EXEC_UPDATE_LIMITS.chunkTimeoutMs;
    let chunkLen = 65_536;

    const fh = await open(partPath, offset > 0 ? 'r+' : 'w', 0o600);
    try {
      while (offset < release.size) {
        if (this.draining) throw new Error('executor draining');
        const reqLen = Math.min(chunkLen, EXEC_UPDATE_LIMITS.maxChunkBytes, release.size - offset);
        const chunkStartedAt = Date.now();
        const res = await dialer.sendUpdateChunkGet(
          {
            t: 'update.chunk.get',
            id: randomUUID(),
            sha256: release.sha256,
            offset,
            length: reqLen,
          },
          chunkTimeoutMs,
        );
        if (!res.ok) {
          if (res.error.code === 'bundle_changed') {
            rmSync(partPath, { force: true });
          }
          if (res.error.code === 'update_transfer_stalled') {
            throw new UpdateTransferStalledError(res.error.message);
          }
          const err = new Error(res.error.message) as Error & { code?: string };
          err.code = res.error.code;
          throw err;
        }
        const chunk = Buffer.from(res.base64, 'base64');
        if (res.offset !== offset || chunk.byteLength !== res.size || offset + chunk.byteLength > release.size) {
          rmSync(partPath, { force: true });
          throw new Error(`invalid chunk metadata at offset ${offset}`);
        }
        if (chunk.byteLength === 0 && !res.eof) {
          throw new Error(`unexpected empty chunk at offset ${offset}`);
        }
        if (chunk.byteLength > 0) {
          await fh.write(chunk, 0, chunk.byteLength, offset);
          offset += chunk.byteLength;
          const chunkElapsedSec = Math.max(0.001, (Date.now() - chunkStartedAt) / 1000);
          const chunkBytesPerSec = chunk.byteLength / chunkElapsedSec;
          if (chunkBytesPerSec >= 256 * 1024) {
            chunkLen = Math.min(EXEC_UPDATE_LIMITS.maxChunkBytes, 262_144);
          } else if (chunkBytesPerSec < 128 * 1024) {
            chunkLen = 65_536;
          }
          const totalElapsedSec = Math.max(0.001, (Date.now() - transferStartedAt) / 1000);
          const bytesPerSec = Math.round((offset - initialOffset) / totalElapsedSec);
          onProgress?.(offset, release.size, bytesPerSec);
        }
        if (res.eof || offset >= release.size) break;
      }
      await fh.sync();
    } finally {
      await fh.close();
    }
  }
}
