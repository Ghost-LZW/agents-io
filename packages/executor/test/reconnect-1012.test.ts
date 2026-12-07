import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it } from 'vitest';
import WebSocket, { WebSocketServer } from 'ws';
import { EXEC_CLOSE, EXEC_PATH, EXEC_SUBPROTOCOL, EXEC_VERSION, type ExecHostFrame } from '@agents-io/protocol';
import { HostRuntime } from '../src/bindings.js';
import { Journal } from '../src/journal.js';
import { Dialer, HANDOVER_RECONNECT_SCHEDULE_MS } from '../src/link.js';
import { ExecutorHost } from '../../../harness/remote/src/host.js';
import { ExecutorListener } from '../../../harness/remote/src/listener.js';
import { HOST_ID, quietLog, tmp } from './helpers.js';

const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

async function until<T>(get: () => T | undefined | false, ms = 5000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = get();
    if (v !== undefined && v !== false) return v;
    if (Date.now() > deadline) throw new Error('timed out waiting for condition');
    await new Promise((r) => setTimeout(r, 15));
  }
}

describe('executor WS 1012 fast handover reconnect (#TS-4)', () => {
  it('resets failures on WS 1012 and runs the 3-step fast jittered schedule [200, 400, 700] ms before standard backoff #TS-4', async () => {
    expect(HANDOVER_RECONNECT_SCHEDULE_MS).toEqual([200, 400, 700]);

    const dir = tmp('aio-exec-1012-');
    const journal = Journal.open(dir);
    const logs: string[] = [];
    const runtime = new HostRuntime({
      hostId: HOST_ID,
      journal,
      config: {
        path: `${dir}/config.json`,
        hosts: new Map(),
        instances: new Map(),
        cwdRoots: [dir],
        defaultCwd: dir,
      },
      log: quietLog(logs),
    });
    cleanups.push(() => runtime.stop());

    const dialTimes: number[] = [];
    let attempt = 0;

    // Mock WS host that welcomes & resumes on attempt 1, then closes with WS 1012;
    // refuses attempts 2..4 (exercising all 3 fast steps), then accepts attempt 5.
    const wss = new WebSocketServer({ noServer: true, handleProtocols: (p) => (p.has(EXEC_SUBPROTOCOL) ? EXEC_SUBPROTOCOL : false) });
    const server = createServer();
    server.on('upgrade', (req, socket, head) => {
      attempt += 1;
      dialTimes.push(Date.now());
      if (attempt >= 2 && attempt <= 4) {
        // Reject upgrade with 503 during cutover so Dialer advances through all 3 fast steps,
        // then enters standard backoff on the 4th disconnect (between attempt 4 and 5).
        socket.write('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }
      wss.handleUpgrade(req, socket, head, (ws) => {
        const welcome: ExecHostFrame = {
          t: 'welcome',
          v: EXEC_VERSION,
          hostId: HOST_ID,
          hostEpoch: attempt === 1 ? 1 : 2,
          linkEpoch: attempt,
          limits: { maxFrame: 1024 * 1024, window: { events: 200, bytes: 1024 * 1024 } },
          features: [],
        };
        ws.send(JSON.stringify(welcome));
        ws.on('message', (data) => {
          const msg = JSON.parse(data.toString()) as { t?: string };
          if (msg.t === 'hello') {
            ws.send(
              JSON.stringify({
                t: 'resume',
                acks: {},
                racks: {},
                bindings: {},
                jidKnown: true,
                syncN: 1,
              } satisfies ExecHostFrame),
            );
            if (attempt === 1) {
              // Trigger handover close once live.
              setTimeout(() => {
                ws.send(JSON.stringify({ t: 'bye', reason: 'host_handover' } satisfies ExecHostFrame));
                ws.close(EXEC_CLOSE.handover, 'host handover');
              }, 30);
            }
          }
        });
      });
    });

    await new Promise<void>((res) => server.listen(0, '127.0.0.1', () => res()));
    const port = (server.address() as AddressInfo).port;
    cleanups.push(async () => {
      wss.close();
      server.closeAllConnections?.();
      await new Promise<void>((r) => server.close(() => r()));
    });

    // Use a large backoffMinMs (1500 ms) so fallback to standard backoff is clearly distinguishable from [200, 400, 700] ms.
    const dialer = new Dialer({
      url: `ws://127.0.0.1:${port}${EXEC_PATH}`,
      token: 'tok',
      runtime,
      log: quietLog(logs),
      timers: { backoffMinMs: 1500, backoffMaxMs: 5000 },
    });
    cleanups.push(() => dialer.stop());
    dialer.start();

    await until(() => attempt >= 5 && dialer.status === 'live', 8000).catch((e) => {
      throw new Error(`${(e as Error).message} (attempt=${attempt}, status=${dialer.status}, logs=${JSON.stringify(logs)})`);
    });

    // Delays between attempts:
    // attempt 1->2: ~30ms live + step 0 = 200ms ±20% (160..240ms)
    // attempt 2->3: step 1 = 400ms ±20% (320..480ms)
    // attempt 3->4: step 2 = 700ms ±20% (560..840ms)
    // attempt 4->5: standard backoff = 1500ms ±20% (1200..1800ms)
    const d12 = dialTimes[1]! - dialTimes[0]!;
    const d23 = dialTimes[2]! - dialTimes[1]!;
    const d34 = dialTimes[3]! - dialTimes[2]!;
    const d45 = dialTimes[4]! - dialTimes[3]!;

    expect(d12).toBeGreaterThanOrEqual(140);
    expect(d12).toBeLessThan(450);
    expect(d23).toBeGreaterThanOrEqual(280);
    expect(d23).toBeLessThan(650);
    expect(d34).toBeGreaterThanOrEqual(500);
    expect(d34).toBeLessThan(1050);
    // After 3 fast steps, fallback uses standard backoffMinMs (1500ms ±20%, i.e., >= 1100ms).
    expect(d45).toBeGreaterThanOrEqual(1100);
  }, 15_000);

  it('ExecutorHost.stop({ handover: true }) sends bye{host_handover} + WS 1012 with flush grace before listener close, and ExecutorListener.listen() retries EADDRINUSE #TS-4', async () => {
    const db = new DatabaseSync(':memory:');
    cleanups.push(() => db.close());
    const host = ExecutorHost.of(db, { events: () => [], log: () => {} });
    const listener = new ExecutorListener(host, { host: '127.0.0.1', port: 0 });
    const addr = await listener.listen();
    host.publicUrl = `http://127.0.0.1:${addr.port}`;
    cleanups.push(() => listener.close());

    // Enroll a machine and connect a raw WS client to observe exact frames and close code.
    const { link } = host.enroll.invite('box-handover', { approved: true });
    const inviteCode = /aioi_[a-z2-7]{26}$/.exec(link)![0];
    const joined = await host.enroll.join(
      inviteCode,
      { joinNonce: 'n'.repeat(22), hostname: 'box-handover', os: 'linux', exec: { version: '0.1.0' }, harnesses: [] },
      '127.0.0.1',
    );
    expect(joined.status).toBe(200);
    const token = (joined.body as { token: string }).token;

    const ws = new WebSocket(`ws://127.0.0.1:${addr.port}${EXEC_PATH}`, [EXEC_SUBPROTOCOL], {
      headers: { Authorization: `Bearer ${token}` },
    });
    cleanups.push(() => ws.terminate());

    const frames: ExecHostFrame[] = [];
    const liveP = new Promise<void>((resolve, reject) => {
      ws.once('error', reject);
      ws.on('message', (data) => {
        const f = JSON.parse(data.toString()) as ExecHostFrame;
        frames.push(f);
        if (f.t === 'welcome') {
          ws.send(
            JSON.stringify({
              t: 'hello',
              jid: `j_${'a'.repeat(26)}`,
              instanceId: `i_${'b'.repeat(26)}`,
              syncN: 0,
              exec: { impl: 'aio-exec', version: '0.1.0', features: [] },
              inventory: [],
              defaults: {},
              buffer: { state: 'ok', unackedBytes: 0 },
              bindings: [],
            }),
          );
        } else if (f.t === 'resume') {
          resolve();
        }
      });
    });
    await liveP;

    const closedP = new Promise<{ code: number; reason: string }>((res) => {
      ws.once('close', (code, reasonBuf) => res({ code, reason: reasonBuf.toString('utf8') }));
    });

    await host.stop({ handover: true });
    await listener.close();

    const closed = await closedP;
    expect(closed.code).toBe(EXEC_CLOSE.handover);
    expect(closed.reason).toBe('host handover');
    expect(frames.some((f) => f.t === 'bye' && f.reason === 'host_handover')).toBe(true);

    // ExecutorListener.listen() retries transient EADDRINUSE when the old listener releases the port shortly after.
    const blocker: Server = createServer();
    await new Promise<void>((r) => blocker.listen(0, '127.0.0.1', () => r()));
    const contestedPort = (blocker.address() as AddressInfo).port;
    setTimeout(() => {
      blocker.closeAllConnections?.();
      blocker.close();
    }, 120);

    const db2 = new DatabaseSync(':memory:');
    cleanups.push(() => db2.close());
    const host2 = ExecutorHost.of(db2, { events: () => [], log: () => {} });
    const listener2 = new ExecutorListener(host2, { host: '127.0.0.1', port: contestedPort });
    cleanups.push(() => listener2.close());
    const bound2 = await listener2.listen();
    expect(bound2.port).toBe(contestedPort);
  }, 10_000);
});
