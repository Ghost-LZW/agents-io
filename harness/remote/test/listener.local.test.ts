import { execFileSync } from 'node:child_process';
import { readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { request as httpsRequest } from 'node:https';
import { connect } from 'node:net';
import { join } from 'node:path';
import { connect as tlsConnect } from 'node:tls';
import { afterEach, describe, expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { EXEC_SUBPROTOCOL } from '@agents-io/protocol';
import { ExecutorListener } from '../src/listener.js';
import { enrolled, joinReq, newHost, tmp } from './helpers.js';

/*
 * The listener is reachable by anyone who can reach its port, so nothing a peer does before it
 * shows a valid token may stop the daemon: a client that resets the connection on a refused
 * upgrade (ECONNRESET on a socket with no 'error' listener) once made `aio serve` exit.
 * Also covers native TLS (`executors.listen.tls`): leaf+chain PEM, TLS 1.2 minimum, live renewal,
 * and keeping the active certificate while logging renewal errors once.
 */

let cleanup: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  for (const c of cleanup.reverse()) await c();
  cleanup = [];
});

/** Generate a test root CA, intermediate CA, and leaf+chain PEM bundle signed for 127.0.0.1 / localhost. */
function makeChainCerts(dir: string, leafCn: string, caFiles?: { rootKey: string; rootCert: string; interKey: string; interCert: string }) {
  let rootKey: string;
  let rootCert: string;
  let interKey: string;
  let interCert: string;
  if (caFiles) {
    ({ rootKey, rootCert, interKey, interCert } = caFiles);
  } else {
    rootKey = join(dir, 'root.key');
    rootCert = join(dir, 'root.pem');
    interKey = join(dir, 'inter.key');
    interCert = join(dir, 'inter.pem');
    execFileSync('openssl', [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
      '-keyout', rootKey, '-out', rootCert, '-days', '2',
      '-subj', '/CN=TestRootCA',
      '-addext', 'basicConstraints=critical,CA:TRUE',
      '-addext', 'keyUsage=critical,keyCertSign,cRLSign',
    ], { stdio: 'ignore' });
    const interCsr = join(dir, 'inter.csr');
    const interExt = join(dir, 'inter.ext');
    writeFileSync(interExt, 'basicConstraints=critical,CA:TRUE,pathlen:0\nkeyUsage=critical,keyCertSign,cRLSign\n');
    execFileSync('openssl', ['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', interKey, '-out', interCsr, '-subj', '/CN=TestInterCA'], { stdio: 'ignore' });
    execFileSync('openssl', ['x509', '-req', '-in', interCsr, '-CA', rootCert, '-CAkey', rootKey, '-CAcreateserial', '-out', interCert, '-days', '2', '-extfile', interExt], { stdio: 'ignore' });
  }
  const slug = leafCn.replace(/[^a-z0-9]/gi, '_');
  const keyPath = join(dir, `${slug}.key`);
  const csrPath = join(dir, `${slug}.csr`);
  const leafPath = join(dir, `${slug}.leaf.pem`);
  const fullChainPath = join(dir, `${slug}.fullchain.pem`);
  const extPath = join(dir, `${slug}.ext`);
  writeFileSync(extPath, 'subjectAltName=IP:127.0.0.1,DNS:localhost\nbasicConstraints=CA:FALSE\nkeyUsage=digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\n');
  execFileSync('openssl', ['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', keyPath, '-out', csrPath, '-subj', `/CN=${leafCn}`], { stdio: 'ignore' });
  execFileSync('openssl', ['x509', '-req', '-in', csrPath, '-CA', interCert, '-CAkey', interKey, '-CAcreateserial', '-out', leafPath, '-days', '2', '-extfile', extPath], { stdio: 'ignore' });
  // Leaf first, then intermediate chain.
  writeFileSync(fullChainPath, readFileSync(leafPath, 'utf8') + '\n' + readFileSync(interCert, 'utf8'));
  return { rootKey, rootCert, interKey, interCert, keyPath, certPath: fullChainPath };
}

function peerCertCn(port: number, ca: Buffer, opts: { maxVersion?: 'TLSv1' | 'TLSv1.1' | 'TLSv1.2' | 'TLSv1.3' } = {}): Promise<{ cn: string; protocol: string | null }> {
  return new Promise((resolve, reject) => {
    const s = tlsConnect({ host: '127.0.0.1', port, ca, ...(opts.maxVersion ? { maxVersion: opts.maxVersion } : {}) }, () => {
      const cert = s.getPeerCertificate();
      const protocol = s.getProtocol();
      s.end();
      resolve({ cn: String(cert.subject?.CN ?? ''), protocol });
    });
    s.once('error', reject);
  });
}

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

describe('executor listener: native TLS (executors.listen.tls)', () => {
  it('serves wss:// and https:// with leaf+chain PEM, enforces TLS 1.2 minimum, reloads renewed certs, and keeps active cert on unreadable renewal logging once', async () => {
    const dir = tmp();
    const first = makeChainCerts(dir, 'exec-v1.local');
    const second = makeChainCerts(dir, 'exec-v2.local', first);
    const liveCert = join(dir, 'live.pem');
    const liveKey = join(dir, 'live.key');
    writeFileSync(liveCert, readFileSync(first.certPath));
    writeFileSync(liveKey, readFileSync(first.keyPath));

    const logs: Array<{ level: string; msg: string }> = [];
    const h = newHost();
    h.host.log = (level, msg) => logs.push({ level, msg });
    const { token } = await enrolled(h.host, 'box-a');

    const listener = new ExecutorListener(h.host, {
      host: '127.0.0.1',
      port: 0,
      pollMs: 200,
      tls: { cert: liveCert, key: liveKey },
      tlsPollMs: 60,
      tlsDebounceMs: 20,
    });
    const a = await listener.listen();
    cleanup.push(() => listener.close());

    const ca = readFileSync(first.rootCert);

    // 1. Serves TLS 1.2+ with leaf+intermediate chain (verifiable against root CA alone).
    const info1 = await peerCertCn(a.port, ca);
    expect(info1.cn).toBe('exec-v1.local');
    expect(info1.protocol).toMatch(/^TLSv1\.[23]$/);

    // 2. Rejects TLS 1.1 (TLS 1.2 is the oldest accepted).
    await expect(peerCertCn(a.port, ca, { maxVersion: 'TLSv1.1' })).rejects.toThrow();

    // 3. Rejects untrusted client (without root CA) and serves authenticated wss:// with root CA.
    await expect(
      new Promise((resolve, reject) => {
        const ws = new WebSocket(`wss://127.0.0.1:${a.port}/executor`, [EXEC_SUBPROTOCOL], {
          headers: { Authorization: `Bearer ${token}` },
        });
        ws.once('open', () => {
          ws.close();
          resolve('open');
        });
        ws.once('error', reject);
      }),
    ).rejects.toThrow();

    const welcome = await new Promise<Record<string, unknown>>((resolve, reject) => {
      const ws = new WebSocket(`wss://127.0.0.1:${a.port}/executor`, [EXEC_SUBPROTOCOL], {
        headers: { Authorization: `Bearer ${token}` },
        ca,
      });
      ws.once('message', (d) => {
        ws.close();
        resolve(JSON.parse(String(d)) as Record<string, unknown>);
      });
      ws.once('error', reject);
    });
    expect(welcome.t).toBe('welcome');

    // Also verifies HTTPS join endpoint returns 404 for unknown code over TLS.
    const status = await new Promise<number>((resolve, reject) => {
      const body = JSON.stringify(joinReq());
      const req = httpsRequest(
        {
          host: '127.0.0.1',
          port: a.port,
          path: '/executor/join/aioi_' + 'a'.repeat(26),
          method: 'POST',
          headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) },
          ca,
        },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.once('error', reject);
      req.end(body);
    });
    expect(status).toBe(404);

    // 4. Corrupt renewal keeps active cert in use and logs warning ONCE across multiple poll ticks.
    writeFileSync(liveCert, 'not-a-pem-certificate\n');
    await new Promise((r) => setTimeout(r, 240));
    const warnLogs = logs.filter((l) => l.level === 'warn' && l.msg.includes('TLS certificate renewal failed'));
    expect(warnLogs).toHaveLength(1);
    expect((await peerCertCn(a.port, ca)).cn).toBe('exec-v1.local');

    // Unreadable/missing renewal file also keeps active cert in use and logs once.
    unlinkSync(liveCert);
    await new Promise((r) => setTimeout(r, 200));
    const warnAfterMissing = logs.filter((l) => l.level === 'warn' && l.msg.includes('TLS certificate renewal failed'));
    expect(warnAfterMissing).toHaveLength(2);
    expect((await peerCertCn(a.port, ca)).cn).toBe('exec-v1.local');

    const tmpCert2 = join(dir, 'live2.pem.tmp');
    const tmpKey2 = join(dir, 'live2.key.tmp');
    writeFileSync(tmpCert2, readFileSync(second.certPath));
    writeFileSync(tmpKey2, readFileSync(second.keyPath));
    renameSync(tmpKey2, liveKey);
    renameSync(tmpCert2, liveCert);

    // 5. Valid atomic renewal installs exec-v2.local without restarting the listener.
    await new Promise<void>((resolve, reject) => {
      const deadline = Date.now() + 3_000;
      const check = async () => {
        try {
          const cur = await peerCertCn(a.port, ca);
          if (cur.cn === 'exec-v2.local') return resolve();
        } catch {
          // retry until reload finishes
        }
        if (Date.now() > deadline) return reject(new Error('timed out waiting for renewed cert'));
        setTimeout(() => void check(), 40);
      };
      void check();
    });

    // 6. After a valid reload, a new failure logs once again.
    writeFileSync(liveCert, 'still-not-a-pem\n');
    await new Promise((r) => setTimeout(r, 220));
    const warnLogsAfter = logs.filter((l) => l.level === 'warn' && l.msg.includes('TLS certificate renewal failed'));
    expect(warnLogsAfter).toHaveLength(3);
    expect((await peerCertCn(a.port, ca)).cn).toBe('exec-v2.local');
  });

  it('refuses to start when initial cert or key is missing or mismatched', async () => {
    const dir = tmp();
    const c1 = makeChainCerts(dir, 'c1.local');
    const c2 = makeChainCerts(dir, 'c2.local', c1);
    const h = newHost();
    const badMissing = new ExecutorListener(h.host, {
      host: '127.0.0.1',
      port: 0,
      tls: { cert: join(dir, 'nope.pem'), key: c1.keyPath },
    });
    await expect(badMissing.listen()).rejects.toThrow(/cannot read TLS certificate/);

    const badMismatch = new ExecutorListener(h.host, {
      host: '127.0.0.1',
      port: 0,
      tls: { cert: c1.certPath, key: c2.keyPath },
    });
    await expect(badMismatch.listen()).rejects.toThrow(/invalid TLS certificate\/key pair/);
  });
});
