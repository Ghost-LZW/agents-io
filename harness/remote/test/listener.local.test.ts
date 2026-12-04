import { connect } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { EXEC_SUBPROTOCOL } from '@agents-io/protocol';
import { ExecutorListener } from '../src/listener.js';
import { newHost } from './helpers.js';

/*
 * The listener is reachable by anyone who can reach its port, so nothing a peer does before it
 * shows a valid token may stop the daemon: a client that resets the connection on a refused
 * upgrade (ECONNRESET on a socket with no 'error' listener) once made `aio serve` exit.
 */

let cleanup: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  for (const c of cleanup.reverse()) await c();
  cleanup = [];
});

/** An upgrade with a wrong token whose answer is met with a TCP reset (RST), as a hostile or broken peer would. */
function resetOnAnswer(port: number): Promise<void> {
  return new Promise((resolve) => {
    const s = connect(port, '127.0.0.1', () => {
      s.write(
        `GET /executor HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n` +
          `Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Protocol: ${EXEC_SUBPROTOCOL}\r\n` +
          `Authorization: Bearer not-a-token\r\n\r\n`,
      );
    });
    s.once('data', () => s.resetAndDestroy());
    s.on('error', () => undefined);
    s.on('close', () => resolve());
  });
}

/** The status line of a plain upgrade with a wrong token: the listener still answers. */
function statusOf(port: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const s = connect(port, '127.0.0.1', () => {
      s.write(`GET /executor HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Protocol: ${EXEC_SUBPROTOCOL}\r\nAuthorization: Bearer not-a-token\r\n\r\n`);
    });
    s.once('data', (d) => {
      resolve(String(d).split('\r\n')[0]!);
      s.destroy();
    });
    s.on('error', reject);
  });
}

describe('executor listener: what a peer does before its token checks out', () => {
  it('a refused upgrade answered with a reset, five times over, leaves the daemon serving', async () => {
    const h = newHost();
    const listener = new ExecutorListener(h.host, { host: '127.0.0.1', port: 0, pollMs: 200 });
    const a = await listener.listen();
    cleanup.push(() => listener.close());
    for (let i = 0; i < 5; i++) await resetOnAnswer(a.port);
    await new Promise((r) => setTimeout(r, 50));
    expect(await statusOf(a.port)).toMatch(/^HTTP\/1\.1 (401|429) /);
  });
});
