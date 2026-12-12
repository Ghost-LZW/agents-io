import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createConnection, createServer, type AddressInfo, type Socket } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocketServer, type WebSocket } from 'ws';
import {
  EXEC_LIMITS,
  EXEC_SUBPROTOCOL,
  type ExecReleaseOffer,
  type ExecUpdateChunkGet,
  type ExecUpdateReport,
  type HostSlotsStatus,
} from '@agents-io/protocol';
import type { HostRuntime } from '../src/bindings.js';
import { Dialer } from '../src/link.js';
import { ExecutorUpdateClient, UpdateTransferStalledError } from '../src/update-client.js';
import { HOST_ID, TOKEN } from './helpers.js';

const tmpDirs: string[] = [];
const cleanups: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  for (const fn of cleanups.reverse()) await fn();
  cleanups.length = 0;
  for (const d of tmpDirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function startTcpByteProxy(
  targetPort: number,
  opts: { bytesPerTick?: number; tickMs?: number; blackholeServerData?: boolean },
): Promise<{ port: number; close: () => Promise<void> }> {
  const sockets = new Set<Socket>();
  const server = createServer((clientSock) => {
    sockets.add(clientSock);
    const upstream = createConnection({ host: '127.0.0.1', port: targetPort });
    sockets.add(upstream);

    clientSock.on('data', (chunk) => {
      if (!upstream.destroyed) upstream.write(chunk);
    });

    if (opts.blackholeServerData) {
      // Allow the HTTP 101 upgrade handshake + initial welcome/hello/resume to pass, then drop chunk payloads!
      let upgraded = false;
      let passedFrames = false;
      upstream.on('data', (chunk) => {
        if (!upgraded) {
          upgraded = true;
          clientSock.write(chunk);
          return;
        }
        if (!passedFrames) {
          // Pass initial welcome / resume frames, drop subsequent update.chunk payloads.
          const text = chunk.toString('utf8');
          if (!text.includes('update.chunk')) {
            clientSock.write(chunk);
            return;
          }
          passedFrames = true;
          return;
        }
        // Blackholed: discard chunk bytes (WS pings/pongs from Dialer/Server may still happen separately).
      });
    } else {
      const bytesPerTick = opts.bytesPerTick ?? 512;
      const tickMs = opts.tickMs ?? 25;
      let queue: Buffer = Buffer.alloc(0);
      let handshakeDone = false;
      let draining = false;
      const pump = () => {
        if (draining) return;
        draining = true;
        const step = () => {
          if (clientSock.destroyed || queue.length === 0) {
            draining = false;
            return;
          }
          const slice = queue.subarray(0, bytesPerTick);
          queue = queue.subarray(bytesPerTick);
          clientSock.write(slice);
          if (queue.length > 0) {
            const t = setTimeout(step, tickMs);
            t.unref?.();
          } else {
            draining = false;
          }
        };
        step();
      };
      upstream.on('data', (chunk) => {
        if (!handshakeDone) {
          handshakeDone = true;
          clientSock.write(chunk);
          return;
        }
        queue = Buffer.concat([queue, chunk]);
        pump();
      });
    }

    const closeBoth = () => {
      clientSock.destroy();
      upstream.destroy();
    };
    clientSock.once('error', closeBoth);
    upstream.once('error', closeBoth);
    clientSock.once('close', () => upstream.destroy());
    upstream.once('close', () => clientSock.destroy());
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    port,
    close: () =>
      new Promise<void>((resolve) => {
        for (const s of sockets) s.destroy();
        server.close(() => resolve());
      }),
  };
}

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

  it('completes slow 20 KB/s WS transfer across chunks exceeding chunkTimeoutMs with progress, and fails silent links with update_transfer_stalled #EU-1', async () => {
    const bundleBytes = Buffer.alloc(150 * 1024, 0x41);
    for (let i = 0; i < bundleBytes.length; i++) bundleBytes[i] = (i * 31) & 0xff;
    const sha = createHash('sha256').update(bundleBytes).digest('hex');

    let serverWs: WebSocket | undefined;
    let pingInterval: NodeJS.Timeout | undefined;
    const wss = new WebSocketServer({
      host: '127.0.0.1',
      port: 0,
      path: '/executor',
      handleProtocols: (p) => (p.has(EXEC_SUBPROTOCOL) ? EXEC_SUBPROTOCOL : false),
    });
    cleanups.push(async () => {
      if (pingInterval) clearInterval(pingInterval);
      await new Promise<void>((r) => wss.close(() => r()));
    });
    await new Promise<void>((r) => wss.once('listening', r));
    const wssPort = (wss.address() as AddressInfo).port;

    const receivedReports: ExecUpdateReport[] = [];
    let resolveArchiveDone: (() => void) | undefined;

    wss.on('connection', (ws) => {
      serverWs = ws;
      ws.send(
        JSON.stringify({
          t: 'welcome',
          v: 1,
          hostId: HOST_ID,
          hostEpoch: 1,
          linkEpoch: 1,
          limits: { maxFrame: EXEC_LIMITS.maxFrame, window: EXEC_LIMITS.window },
          features: ['update'],
        }),
      );
      ws.on('message', (raw) => {
        const msg = JSON.parse(raw.toString()) as { t: string; id?: string; offset?: number; length?: number; report?: ExecUpdateReport };
        if (msg.t === 'hello') {
          ws.send(JSON.stringify({ t: 'resume', acks: {}, racks: {}, bindings: {}, jidKnown: true, syncN: 1 }));
        } else if (msg.t === 'update.status' && msg.report) {
          receivedReports.push(msg.report);
        } else if (msg.t === 'update.chunk.get' && msg.id && msg.offset !== undefined && msg.length !== undefined) {
          const slice = bundleBytes.subarray(msg.offset, msg.offset + msg.length);
          ws.send(
            JSON.stringify({
              t: 'update.chunk',
              id: msg.id,
              ok: true,
              offset: msg.offset,
              size: slice.byteLength,
              base64: slice.toString('base64'),
              eof: msg.offset + slice.byteLength >= bundleBytes.length,
            }),
          );
        }
      });
    });

    // 1. Real 20 KB/s throttled TCP proxy: 512 bytes every 25 ms (~20.4 KB/s).
    // Each 64 KiB chunk (~88 KB base64 JSON) takes ~4.3s, which is >10x chunkTimeoutMs (350ms)!
    const slowProxy = await startTcpByteProxy(wssPort, { bytesPerTick: 512, tickMs: 25 });
    cleanups.push(() => slowProxy.close());

    const dir1 = mkdtempSync(join(tmpdir(), 'aio-slow-upd-'));
    tmpDirs.push(dir1);
    const dialers1 = new Map<string, Dialer>();
    let client1!: ExecutorUpdateClient;
    const fakeRuntime = {
      welcome: async (port: { send(f: unknown): void }) => {
        port.send({
          t: 'hello',
          jid: `j_${'a'.repeat(26)}`,
          instanceId: `i_${'a'.repeat(26)}`,
          syncN: 0,
          exec: { impl: 'aio-exec', version: '0.1.0', features: ['update'] },
          inventory: [],
          defaults: {},
          buffer: { state: 'ok', unackedBytes: 0 },
          bindings: [],
        });
        return true;
      },
      resume: async () => undefined,
      detach: () => undefined,
      command: () => undefined,
      badCommand: () => undefined,
      query: () => undefined,
      ack: () => undefined,
      rack: () => undefined,
      revokeAllTokens: () => undefined,
    } as unknown as HostRuntime;

    const dialer1 = new Dialer({
      url: `ws://127.0.0.1:${slowProxy.port}/executor`,
      token: TOKEN,
      runtime: fakeRuntime,
      log: () => undefined,
      timers: { backoffMinMs: 50, backoffMaxMs: 200, silenceMs: 10_000 },
    });
    dialers1.set(HOST_ID, dialer1);
    cleanups.push(() => dialer1.stop());
    const logs1: string[] = [];
    client1 = new ExecutorUpdateClient({
      stateDir: dir1,
      log: (_lvl, msg) => logs1.push(msg),
      activeVersion: '0.1.0',
      keeper: {
        slotsDir: join(dir1, 'slots'),
        socketPath: join(dir1, 'missing.sock'),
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
      dialers: dialers1,
      chunkTimeoutMs: 350,
    });
    dialer1.hostId = HOST_ID;
    dialer1.start();

    await new Promise<void>((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error('dialer1 never became live')), 5_000);
      const t = setInterval(() => {
        if (dialer1.status === 'live') {
          clearInterval(t);
          clearTimeout(deadline);
          resolve();
        }
      }, 20);
    });

    const release: ExecReleaseOffer = {
      version: '0.2.0',
      format: 'portable-js',
      sha256: sha,
      size: bundleBytes.length,
      policy: 'offered',
    };
    mkdirSync(client1.updatesDir, { recursive: true, mode: 0o700 });
    const partPath1 = join(client1.updatesDir, `${sha}.part`);
    // Run `pullOverWs` directly via executeUpdate (which verifies size+sha256, then tries keeper.sock which isn't needed for download check).
    await (client1 as unknown as {
      pullOverWs(
        d: Dialer,
        r: ExecReleaseOffer,
        p: string,
        cb: (done: number, total: number, rate: number) => void,
      ): Promise<void>;
    }).pullOverWs(dialer1, release, partPath1, (bytesDone, bytesTotal, bytesPerSec) => {
      receivedReports.push({
        managed: true,
        state: 'staging',
        targetVersion: release.version,
        progress: { bytesDone, bytesTotal, bytesPerSec },
      });
    });

    expect(existsSync(partPath1)).toBe(true);
    expect(readFileSync(partPath1).equals(bundleBytes)).toBe(true);
    const progReports = receivedReports.filter((r) => r.progress !== undefined);
    expect(progReports.length).toBeGreaterThanOrEqual(2);
    expect(progReports.at(-1)?.progress?.bytesDone).toBe(bundleBytes.length);
    expect(progReports.at(-1)?.progress?.bytesTotal).toBe(bundleBytes.length);
    expect(progReports.at(-1)?.progress?.bytesPerSec).toBeGreaterThan(5_000);
    await dialer1.stop();

    // 2. Silent/blackholed chunk transfer with WS pings/pongs running every 40ms -> MUST fail with update_transfer_stalled!
    const blackholeProxy = await startTcpByteProxy(wssPort, { blackholeServerData: true });
    cleanups.push(() => blackholeProxy.close());

    const dir2 = mkdtempSync(join(tmpdir(), 'aio-stall-upd-'));
    tmpDirs.push(dir2);
    const dialers2 = new Map<string, Dialer>();
    const stallReports: ExecUpdateReport[] = [];
    const dialer2 = new Dialer({
      url: `ws://127.0.0.1:${blackholeProxy.port}/executor`,
      token: TOKEN,
      runtime: fakeRuntime,
      log: () => undefined,
      timers: { backoffMinMs: 50, backoffMaxMs: 200, pingMs: 40, appPingMs: 40, silenceMs: 10_000 },
    });
    dialers2.set(HOST_ID, dialer2);
    cleanups.push(() => dialer2.stop());
    const client2 = new ExecutorUpdateClient({
      stateDir: dir2,
      log: () => undefined,
      activeVersion: '0.1.0',
      keeper: {
        slotsDir: join(dir2, 'slots'),
        socketPath: join(dir2, 'missing.sock'),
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
      dialers: dialers2,
      chunkTimeoutMs: 300,
    });
    dialer2.hostId = HOST_ID;
    dialer2.start();
    await new Promise<void>((resolve, reject) => {
      const deadline = setTimeout(() => reject(new Error('dialer2 never became live')), 5_000);
      const t = setInterval(() => {
        if (dialer2.status === 'live') {
          clearInterval(t);
          clearTimeout(deadline);
          resolve();
        }
      }, 20);
    });
    // Also send periodic server->client WS pings to prove pings do NOT keep stalled chunks alive!
    pingInterval = setInterval(() => {
      if (serverWs?.readyState === serverWs?.OPEN) serverWs.ping();
    }, 40);

    // Override sendUpdateStatus to capture `onApply` failure report cleanly.
    const origSendStatus = dialer2.sendUpdateStatus.bind(dialer2);
    dialer2.sendUpdateStatus = (r: ExecUpdateReport) => {
      stallReports.push(r);
      origSendStatus(r);
    };
    await client2.onApply(dialer2, { t: 'update.apply', id: 'u_stall', release });
    clearInterval(pingInterval);
    pingInterval = undefined;

    const failedReport = stallReports.find((r) => r.state === 'failed');
    expect(failedReport).toBeDefined();
    expect(failedReport?.errorCode).toBe('update_transfer_stalled');
    expect(failedReport?.error).toContain('update_transfer_stalled');
    expect(new UpdateTransferStalledError('x').code).toBe('update_transfer_stalled');
    void resolveArchiveDone;
    void (null as unknown as ExecUpdateChunkGet);
  }, 30_000);

  it('does not let WS pings (empty or 64-byte payload) or >=128-byte non-chunk JSON frames reset update chunk inactivity timers #EU-1', async () => {
    const bundleBytes = Buffer.alloc(32 * 1024, 0x42);
    const sha = createHash('sha256').update(bundleBytes).digest('hex');
    const release: ExecReleaseOffer = {
      version: '0.2.0',
      format: 'portable-js',
      sha256: sha,
      size: bundleBytes.length,
      policy: 'offered',
    };

    const fakeRuntime = {
      welcome: async (port: { send(f: unknown): void }) => {
        port.send({
          t: 'hello',
          jid: `j_${'b'.repeat(26)}`,
          instanceId: `i_${'b'.repeat(26)}`,
          syncN: 0,
          exec: { impl: 'aio-exec', version: '0.1.0', features: ['update'] },
          inventory: [],
          defaults: {},
          buffer: { state: 'ok', unackedBytes: 0 },
          bindings: [],
        });
        return true;
      },
      resume: async () => undefined,
      detach: () => undefined,
      command: () => undefined,
      badCommand: () => undefined,
      query: () => undefined,
      ack: () => undefined,
      rack: () => undefined,
      revokeAllTokens: () => undefined,
    } as unknown as HostRuntime;

    const runStallScenario = async (
      name: string,
      onChunkRequested: (ws: WebSocket) => NodeJS.Timeout,
    ): Promise<ExecUpdateReport[]> => {
      let timer: NodeJS.Timeout | undefined;
      const wss = new WebSocketServer({
        host: '127.0.0.1',
        port: 0,
        path: '/executor',
        handleProtocols: (p) => (p.has(EXEC_SUBPROTOCOL) ? EXEC_SUBPROTOCOL : false),
      });
      cleanups.push(async () => {
        if (timer) clearInterval(timer);
        await new Promise<void>((r) => wss.close(() => r()));
      });
      await new Promise<void>((r) => wss.once('listening', r));
      const port = (wss.address() as AddressInfo).port;

      wss.on('connection', (ws) => {
        ws.send(
          JSON.stringify({
            t: 'welcome',
            v: 1,
            hostId: HOST_ID,
            hostEpoch: 1,
            linkEpoch: 1,
            limits: { maxFrame: EXEC_LIMITS.maxFrame, window: EXEC_LIMITS.window },
            features: ['update'],
          }),
        );
        ws.on('message', (raw) => {
          const msg = JSON.parse(raw.toString()) as { t: string };
          if (msg.t === 'hello') {
            ws.send(JSON.stringify({ t: 'resume', acks: {}, racks: {}, bindings: {}, jidKnown: true, syncN: 1 }));
          } else if (msg.t === 'update.chunk.get') {
            // Deliberately omit update.chunk response, while flooding non-chunk WS traffic over the real socket.
            if (!timer) timer = onChunkRequested(ws);
          }
        });
      });

      const dir = mkdtempSync(join(tmpdir(), `aio-stall-${name}-`));
      tmpDirs.push(dir);
      const dialers = new Map<string, Dialer>();
      const reports: ExecUpdateReport[] = [];
      const dialer = new Dialer({
        url: `ws://127.0.0.1:${port}/executor`,
        token: TOKEN,
        runtime: fakeRuntime,
        log: () => undefined,
        timers: { backoffMinMs: 50, backoffMaxMs: 200, pingMs: 10_000, appPingMs: 10_000, silenceMs: 10_000 },
      });
      dialers.set(HOST_ID, dialer);
      cleanups.push(() => dialer.stop());
      const client = new ExecutorUpdateClient({
        stateDir: dir,
        log: () => undefined,
        activeVersion: '0.1.0',
        keeper: {
          slotsDir: join(dir, 'slots'),
          socketPath: join(dir, 'missing.sock'),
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
        chunkTimeoutMs: 280,
      });
      dialer.hostId = HOST_ID;
      dialer.start();
      await new Promise<void>((resolve, reject) => {
        const deadline = setTimeout(() => reject(new Error(`${name}: dialer never became live`)), 5_000);
        const t = setInterval(() => {
          if (dialer.status === 'live') {
            clearInterval(t);
            clearTimeout(deadline);
            resolve();
          }
        }, 20);
      });

      const origSendStatus = dialer.sendUpdateStatus.bind(dialer);
      dialer.sendUpdateStatus = (r: ExecUpdateReport) => {
        reports.push(r);
        origSendStatus(r);
      };
      await client.onApply(dialer, { t: 'update.apply', id: `u_${name}`, release });
      if (timer) {
        clearInterval(timer);
        timer = undefined;
      }
      return reports;
    };

    // (a) Empty pings (>= 35 frames * 2B = >= 70B > 64B threshold) + 64-byte payload pings must NOT extend chunk timeout.
    const pingReports = await runStallScenario('pings', (ws) => {
      let count = 0;
      const fire = () => {
        if (ws.readyState !== ws.OPEN) return;
        // Send burst of empty pings + 64-byte ping every 40ms across >280ms timeout window.
        for (let i = 0; i < 15; i++) ws.ping();
        ws.ping(Buffer.alloc(64, 0xaa));
        count += 15;
      };
      fire();
      const iv = setInterval(fire, 40);
      void count;
      return iv;
    });
    const pingFail = pingReports.find((r) => r.state === 'failed');
    expect(pingFail?.errorCode).toBe('update_transfer_stalled');

    // (b) Non-update.chunk JSON frames (>= 128 bytes each) sent every 40ms must NOT extend chunk timeout.
    const jsonReports = await runStallScenario('non-chunk-json', (ws) => {
      const paddedAck = JSON.stringify({ t: 'ack', a: {}, pad: 'x'.repeat(160) });
      const paddedPing = JSON.stringify({ t: 'ping', ts: Date.now(), pad: 'y'.repeat(160) });
      const sendNoise = () => {
        if (ws.readyState !== ws.OPEN) return;
        ws.send(paddedAck);
        ws.send(paddedPing);
      };
      sendNoise();
      return setInterval(sendNoise, 40);
    });
    const jsonFail = jsonReports.find((r) => r.state === 'failed');
    expect(jsonFail?.errorCode).toBe('update_transfer_stalled');
  }, 20_000);
});

describe('an update on a slow machine', () => {
  type FakeKeeper = {
    socketPath: string;
    updates: number;
    status: () => HostSlotsStatus;
  };

  /**
   * A keeper that predates heartbeats and the `op` field (as on a machine still running an older one).
   * `outlast`: its stage outlasts the caller's connection: it stays silent and activates the release only
   * once the caller has given up on the connection. Otherwise it turns the release down at once.
   */
  async function startOldKeeper(mode: 'outlast' | 'reject'): Promise<FakeKeeper> {
    let active = { slot: 'a' as 'a' | 'b', version: '0.1.0' };
    const status = (): HostSlotsStatus => ({
      keeperVersion: '0.1.0',
      keeperProtocol: 1,
      keeperPid: process.pid,
      keeperRestartNeeded: false,
      state: 'steady',
      activeSlot: active.slot,
      currentSymlink: active.slot,
      dbMinReaderVersion: 1,
      slots: { [active.slot]: { version: active.version, schemaVersion: 1, minReaderVersion: 1, stagedAt: 1 } },
      failed: [],
    });
    const dir = mkdtempSync('/tmp/aio-uk-');
    tmpDirs.push(dir);
    const fake: FakeKeeper = { socketPath: join(dir, 'keeper.sock'), updates: 0, status };
    const answer = (sock: Socket, body: Record<string, unknown>) => sock.end(JSON.stringify({ t: 'response', ...body }) + '\n');
    const sockets = new Set<Socket>();
    const server = createServer((sock) => {
      sockets.add(sock);
      sock.on('error', () => undefined);
      let buf = '';
      sock.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        const nl = buf.indexOf('\n');
        if (nl < 0) return;
        const req = JSON.parse(buf.slice(0, nl)) as { cmd: string };
        if (req.cmd !== 'update') return answer(sock, { ok: true, exitCode: 0, status: status() });
        fake.updates++;
        if (mode === 'reject') return answer(sock, { ok: false, code: 'check_failed', error: 'broken config', exitCode: 1, status: status() });
        sock.once('close', () => {
          setTimeout(() => {
            active = { slot: 'b', version: '0.2.0' };
          }, 50);
        });
      });
    });
    await new Promise<void>((resolve) => server.listen(fake.socketPath, resolve));
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          for (const s of sockets) s.destroy();
          server.close(() => resolve());
        }),
    );
    return fake;
  }

  function bundle(): { bytes: Buffer; release: ExecReleaseOffer } {
    const bytes = Buffer.from('a portable executor bundle, as far as this test is concerned');
    return {
      bytes,
      release: {
        version: '0.2.0',
        format: 'portable-js',
        sha256: createHash('sha256').update(bytes).digest('hex'),
        size: bytes.length,
        url: 'https://bundles.example/aio-exec-0.2.0.tar.gz',
        policy: 'offered',
      },
    };
  }

  function clientFor(dir: string, keeper: FakeKeeper, bytes: Buffer) {
    const reports: ExecUpdateReport[] = [];
    const fetches = { n: 0 };
    const dialer = {
      hostId: 'h_aaaaaaaaaaaaaaaa',
      sendUpdateStatus: (report: ExecUpdateReport) => reports.push(report),
    } as unknown as Dialer;
    const client = new ExecutorUpdateClient({
      stateDir: dir,
      log: () => undefined,
      activeVersion: '0.1.0',
      keeper: { slotsDir: join(dir, 'slots'), socketPath: keeper.socketPath, status: keeper.status },
      dialers: new Map([['h_aaaaaaaaaaaaaaaa', dialer]]),
      fetchFn: (async () => {
        fetches.n++;
        return new Response(bytes, { status: 200, headers: { 'content-length': String(bytes.length) } });
      }) as typeof fetch,
      keeperIdleTimeoutMs: 100,
      keeperPollMs: 25,
    });
    return { client, dialer, reports, fetches };
  }

  it('a stage that outlasts the keeper connection is followed through the keeper state to the outcome, not reported failed #EU-6', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aio-upd-slow-'));
    tmpDirs.push(dir);
    const keeper = await startOldKeeper('outlast');
    const { bytes, release } = bundle();
    const { client, dialer, reports } = clientFor(dir, keeper, bytes);

    await client.onApply(dialer, { t: 'update.apply', id: 'u_slow', release });

    expect(keeper.updates).toBe(1);
    expect(reports.some((r) => r.state === 'staging')).toBe(true);
    expect(reports.filter((r) => r.state === 'failed')).toEqual([]);
    expect(reports.at(-1)).toMatchObject({ managed: true, activeSlot: 'b' });
    expect(reports.at(-1)?.state).not.toBe('failed');
  }, 10_000);

  it('a retry after the keeper turned the release down resumes from the bundle already downloaded #EU-6', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aio-upd-resume-'));
    tmpDirs.push(dir);
    const keeper = await startOldKeeper('reject');
    const { bytes, release } = bundle();
    const { client, dialer, reports, fetches } = clientFor(dir, keeper, bytes);

    await client.onApply(dialer, { t: 'update.apply', id: 'u_1', release });
    expect(reports.at(-1)).toMatchObject({ state: 'failed', error: 'broken config' });
    expect(fetches.n).toBe(1);

    await client.onApply(dialer, { t: 'update.apply', id: 'u_2', release, retry: true });
    expect(keeper.updates).toBe(2);
    expect(fetches.n).toBe(1);
  });
});

describe('a release staged ahead of the host switch (EU-7)', () => {
  /** A keeper that records its commands: `stage` (unless `old`, which predates it) and an `update` that switches to 0.2.0. */
  async function startKeeper(o: { old?: boolean } = {}) {
    const cmds: Array<{ cmd: string; source?: string; sha256?: string }> = [];
    let active = { slot: 'a' as 'a' | 'b', version: '0.1.0' };
    const status = (): HostSlotsStatus => ({
      keeperVersion: '0.1.0',
      keeperProtocol: 1,
      keeperPid: process.pid,
      keeperRestartNeeded: false,
      state: 'steady',
      op: null,
      activeSlot: active.slot,
      currentSymlink: active.slot,
      dbMinReaderVersion: 1,
      slots: { [active.slot]: { version: active.version, schemaVersion: 1, minReaderVersion: 1, stagedAt: 1 } },
      failed: [],
    });
    const dir = mkdtempSync('/tmp/aio-pk-');
    tmpDirs.push(dir);
    const socketPath = join(dir, 'keeper.sock');
    const server = createServer((sock) => {
      sock.on('error', () => undefined);
      let buf = '';
      sock.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        const nl = buf.indexOf('\n');
        if (nl < 0) return;
        const req = JSON.parse(buf.slice(0, nl)) as { cmd: string; source?: string; sha256?: string };
        if (req.cmd !== 'status') cmds.push(req);
        const answer = (body: Record<string, unknown>) => sock.end(JSON.stringify({ t: 'response', ...body }) + '\n');
        if (req.cmd === 'stage' && o.old) return answer({ ok: false, code: 'invalid_request', error: 'unknown or malformed keeper control command', exitCode: 2 });
        if (req.cmd === 'stage') return answer({ ok: true, exitCode: 0, status: status(), data: { slot: 'b', version: '0.2.0' } });
        if (req.cmd === 'update') active = { slot: 'b', version: '0.2.0' };
        return answer({ ok: true, exitCode: 0, status: status() });
      });
    });
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    cleanups.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
    return { socketPath, status, cmds };
  }

  function setup(keeper: Awaited<ReturnType<typeof startKeeper>>) {
    const dir = mkdtempSync(join(tmpdir(), 'aio-upd-pre-'));
    tmpDirs.push(dir);
    const bytes = Buffer.from('the next release of the executor, as far as this test is concerned');
    const release: ExecReleaseOffer = {
      version: '0.2.0',
      format: 'portable-js',
      sha256: createHash('sha256').update(bytes).digest('hex'),
      size: bytes.length,
      url: 'https://bundles.example/aio-exec-0.2.0.tar.gz',
      policy: 'offered',
    };
    const reports: ExecUpdateReport[] = [];
    const fetches = { n: 0 };
    const logs: string[] = [];
    const dialer = { hostId: 'h_aaaaaaaaaaaaaaaa', sendUpdateStatus: (r: ExecUpdateReport) => reports.push(r) } as unknown as Dialer;
    const client = new ExecutorUpdateClient({
      stateDir: dir,
      log: (_l, m) => logs.push(m),
      activeVersion: '0.1.0',
      keeper: { slotsDir: join(dir, 'slots'), socketPath: keeper.socketPath, status: keeper.status },
      dialers: new Map([['h_aaaaaaaaaaaaaaaa', dialer]]),
      fetchFn: (async () => {
        fetches.n++;
        return new Response(bytes, { status: 200, headers: { 'content-length': String(bytes.length) } });
      }) as typeof fetch,
      keeperIdleTimeoutMs: 2_000,
    });
    return { client, dialer, release, reports, fetches, logs };
  }

  it('fetches and stages the release once, switches nothing and reports no update; the update after takes it up without fetching #EU-7', async () => {
    const keeper = await startKeeper();
    const { client, dialer, release, reports, fetches, logs } = setup(keeper);

    await client.onPrestage(dialer, release);
    expect(fetches.n).toBe(1);
    expect(keeper.cmds.map((c) => c.cmd)).toEqual(['stage']);
    expect(keeper.cmds[0]).toMatchObject({ sha256: release.sha256 });
    expect(keeper.status().activeSlot).toBe('a');
    expect(reports).toEqual([]);
    expect(logs.some((l) => l.includes('staged ahead'))).toBe(true);

    // Staged already: told again (a reconnect), nothing happens.
    await client.onPrestage(dialer, release);
    expect(keeper.cmds.length).toBe(1);

    await client.onApply(dialer, { t: 'update.apply', id: 'u_1', release });
    expect(fetches.n).toBe(1);
    expect(keeper.cmds.map((c) => c.cmd)).toEqual(['stage', 'update']);
    expect(keeper.cmds[1]!.source).toBe(keeper.cmds[0]!.source);
    expect(reports.filter((r) => r.state === 'failed')).toEqual([]);

    // An update asked while staging ahead still runs waits for it, then takes up what it staged.
    const k2 = await startKeeper();
    const second = setup(k2);
    const ahead = second.client.onPrestage(second.dialer, second.release);
    const apply = second.client.onApply(second.dialer, { t: 'update.apply', id: 'u_2', release: second.release });
    await Promise.all([ahead, apply]);
    expect(second.fetches.n).toBe(1);
    expect(k2.cmds.map((c) => c.cmd)).toEqual(['stage', 'update']);
  });

  it('a release no newer than its own is not staged; a keeper that predates staging only gets the bundle downloaded, and nothing fails #EU-7', async () => {
    const keeper = await startKeeper({ old: true });
    const { client, dialer, release, reports, fetches } = setup(keeper);

    await client.onPrestage(dialer, { ...release, version: '0.1.0' });
    expect(fetches.n).toBe(0);

    await client.onPrestage(dialer, release);
    expect(fetches.n).toBe(1);
    expect(keeper.cmds.map((c) => c.cmd)).toEqual(['stage']);
    expect(reports).toEqual([]);

    await client.onApply(dialer, { t: 'update.apply', id: 'u_1', release });
    expect(fetches.n).toBe(1);
    expect(reports.filter((r) => r.state === 'failed')).toEqual([]);
  });
});

describe('stale quarantine after a later version passed probation', () => {
  it('buildReport reports no quarantinedVersion for a failed version older than the running one', async () => {
    const { client } = makeClient();
    const status = (failedVersion: string) =>
      ({
        keeperVersion: '0.1.0',
        keeperProtocol: 1,
        keeperPid: process.pid,
        keeperRestartNeeded: false,
        state: 'steady',
        activeSlot: 'a',
        currentSymlink: 'a',
        dbMinReaderVersion: 1,
        slots: {},
        failed: [{ version: failedVersion, stage: 'probation', reason: 'boom', at: 1 }],
      }) as unknown as Parameters<typeof client.buildReport>[0];
    // Running 0.1.0: a failed 0.0.9 is stale, a failed 0.2.0 is still quarantined.
    expect((await client.buildReport(status('0.0.9')))?.quarantinedVersion).toBeUndefined();
    expect((await client.buildReport(status('0.2.0')))?.quarantinedVersion).toBe('0.2.0');
  });
});
