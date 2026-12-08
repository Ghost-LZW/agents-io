import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpsRequest } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { connect as tlsConnect } from 'node:tls';
import { afterEach, describe, expect, it } from 'vitest';
import { HttpMux } from '../src/http-mux.js';

let cleanup: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  for (const fn of cleanup.reverse()) await fn();
  cleanup = [];
});

function makeCert(dir: string, cn: string, ca?: { key: string; cert: string }) {
  const caKey = ca?.key ?? join(dir, 'ca.key');
  const caCert = ca?.cert ?? join(dir, 'ca.pem');
  if (!ca) {
    execFileSync('openssl', [
      'req', '-x509', '-newkey', 'rsa:2048', '-nodes',
      '-keyout', caKey, '-out', caCert, '-days', '2',
      '-subj', '/CN=MuxTestCA',
      '-addext', 'basicConstraints=critical,CA:TRUE',
      '-addext', 'keyUsage=critical,keyCertSign,cRLSign',
    ], { stdio: 'ignore' });
  }
  const slug = cn.replace(/[^a-z0-9]/gi, '_');
  const key = join(dir, `${slug}.key`);
  const csr = join(dir, `${slug}.csr`);
  const cert = join(dir, `${slug}.pem`);
  const ext = join(dir, `${slug}.ext`);
  writeFileSync(ext, 'subjectAltName=IP:127.0.0.1,DNS:localhost\nbasicConstraints=CA:FALSE\nkeyUsage=digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\n');
  execFileSync('openssl', ['req', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', csr, '-subj', `/CN=${cn}`], { stdio: 'ignore' });
  execFileSync('openssl', ['x509', '-req', '-in', csr, '-CA', caCert, '-CAkey', caKey, '-CAcreateserial', '-out', cert, '-days', '2', '-extfile', ext], { stdio: 'ignore' });
  return { caKey, caCert, key, cert };
}

function peerCn(port: number, ca: Buffer): Promise<string> {
  return new Promise((resolve, reject) => {
    const s = tlsConnect({ host: '127.0.0.1', port, ca }, () => {
      const cn = String(s.getPeerCertificate().subject?.CN ?? '');
      s.end();
      resolve(cn);
    });
    s.once('error', reject);
  });
}

describe('HttpMux native TLS', () => {
  it('serves https:// URLs, enforces TLS, reloads renewed certs, and keeps active cert on corrupt renewal', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aio-mux-tls-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));

    const c1 = makeCert(dir, 'mux-v1.local');
    const c2 = makeCert(dir, 'mux-v2.local', { key: c1.caKey, cert: c1.caCert });
    const liveCert = join(dir, 'live.pem');
    const liveKey = join(dir, 'live.key');
    writeFileSync(liveCert, readFileSync(c1.cert));
    writeFileSync(liveKey, readFileSync(c1.key));

    const logs: Array<{ level: string; msg: string }> = [];
    const mux = new HttpMux({
      surface: 'executors',
      host: '127.0.0.1',
      port: 0,
      tls: { cert: liveCert, key: liveKey },
      tlsPollMs: 60,
      tlsDebounceMs: 20,
      log: (level, msg) => logs.push({ level, msg }),
    });
    const addr = await mux.start();
    cleanup.push(() => mux.close());

    expect(mux.localUrl('')).toBe(`https://127.0.0.1:${addr.port}`);
    expect(mux.baseUrl('/t/alpha')).toBe(`https://127.0.0.1:${addr.port}/t/alpha`);

    mux.mount('', '/executor', {
      request: (_req, res) => {
        res.writeHead(200, { 'content-type': 'text/plain' });
        res.end('ok-tls');
      },
    });

    const ca = readFileSync(c1.caCert);
    const body = await new Promise<string>((resolve, reject) => {
      const req = httpsRequest({ host: '127.0.0.1', port: addr.port, path: '/executor', ca }, (res) => {
        let data = '';
        res.on('data', (d) => (data += String(d)));
        res.on('end', () => resolve(data));
      });
      req.once('error', reject);
      req.end();
    });
    expect(body).toBe('ok-tls');
    expect(await peerCn(addr.port, ca)).toBe('mux-v1.local');

    // Corrupt renewal keeps v1 active and logs once.
    writeFileSync(liveCert, 'broken');
    await new Promise((r) => setTimeout(r, 220));
    expect(logs.filter((l) => l.level === 'warn')).toHaveLength(1);
    expect(await peerCn(addr.port, ca)).toBe('mux-v1.local');

    // Atomic renewal swaps to v2.
    writeFileSync(`${liveKey}.new`, readFileSync(c2.key));
    writeFileSync(`${liveCert}.new`, readFileSync(c2.cert));
    renameSync(`${liveKey}.new`, liveKey);
    renameSync(`${liveCert}.new`, liveCert);

    const deadline = Date.now() + 3_000;
    let cn = '';
    while (Date.now() < deadline) {
      cn = await peerCn(addr.port, ca);
      if (cn === 'mux-v2.local') break;
      await new Promise((r) => setTimeout(r, 40));
    }
    expect(cn).toBe('mux-v2.local');
  });
});
