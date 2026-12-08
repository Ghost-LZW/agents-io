import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ExecReleaseOffer, ExecUpdateReport } from '@agents-io/protocol';
import type { Dialer } from '../src/link.js';
import { ExecutorUpdateClient } from '../src/update-client.js';

const tmpDirs: string[] = [];

afterEach(() => {
  for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function makeClient() {
  const dir = mkdtempSync(join(tmpdir(), 'aio-upd-cli-'));
  tmpDirs.push(dir);
  const reports: ExecUpdateReport[] = [];
  const dialer = {
    hostId: 'h_aaaaaaaaaaaaaaaa',
    sendUpdateStatus: (report: ExecUpdateReport) => reports.push(report),
    sendUpdateChunkGet: async () => {
      throw new Error('should not be called');
    },
  } as unknown as Dialer;
  const dialers = new Map<string, Dialer>([['h_aaaaaaaaaaaaaaaa', dialer]]);
  const client = new ExecutorUpdateClient({
    stateDir: dir,
    log: () => undefined,
    activeVersion: '0.1.0',
    keeper: {
      slotsDir: join(dir, 'slots'),
      socketPath: join(dir, 'nonexistent.sock'),
      status: () => ({
        keeperVersion: '0.1.0',
        keeperProtocol: 1,
        keeperPid: process.pid,
        keeperRestartNeeded: false,
        state: 'steady',
        activeSlot: 'a',
        currentSymlink: 'a',
        dbMinReaderVersion: 1,
        slots: {},
        failed: [],
      }),
    },
    dialers,
  });
  return { dir, dialer, reports, client };
}

describe('ExecutorUpdateClient validation & offer state (#EU-1, #EU-3)', () => {
  it('rejects malformed sha256 or oversized size locally before filesystem path construction #EU-1', async () => {
    const { dialer, reports, client } = makeClient();
    const badRelease: ExecReleaseOffer = {
      version: '0.2.0',
      format: 'portable-js',
      sha256: '../../escape',
      size: 1024,
      policy: 'offered',
    };
    await client.onApply(dialer, { t: 'update.apply', id: 'u1', release: badRelease });
    expect(reports.at(-1)).toMatchObject({
      managed: true,
      state: 'failed',
      targetVersion: '0.2.0',
      error: expect.stringContaining('invalid release offer metadata'),
    });

    const hugeRelease: ExecReleaseOffer = {
      version: '0.2.1',
      format: 'portable-js',
      sha256: 'a'.repeat(64),
      size: Number.MAX_SAFE_INTEGER,
      policy: 'offered',
    };
    await client.onApply(dialer, { t: 'update.apply', id: 'u2', release: hugeRelease });
    expect(reports.at(-1)).toMatchObject({
      managed: true,
      state: 'failed',
      targetVersion: '0.2.1',
      error: expect.stringContaining('invalid release offer metadata'),
    });
  });

  it('clears stale offers when reconnecting without release and clears older lastError when newer version is offered #EU-3', async () => {
    const { dialer, reports, client } = makeClient();
    await client.onApply(dialer, {
      t: 'update.apply',
      id: 'u1',
      release: {
        version: '0.2.0',
        format: 'portable-js',
        sha256: '../bad',
        size: 100,
        policy: 'offered',
      },
    });
    expect(reports.at(-1)?.state).toBe('failed');

    await client.onOffer(dialer, {
      version: '0.3.0',
      format: 'portable-js',
      sha256: 'b'.repeat(64),
      size: 100,
      policy: 'offered',
    });
    expect(reports.at(-1)).toMatchObject({
      managed: true,
      state: 'offered',
      targetVersion: '0.3.0',
    });

    await client.onLive(dialer, undefined);
    expect(reports.at(-1)).toMatchObject({
      managed: true,
      state: 'idle',
    });
  });
});
