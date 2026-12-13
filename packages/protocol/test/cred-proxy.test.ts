import { EventEmitter } from 'node:events';
import {
  createServer as createHttpServer,
  request as httpRequest,
  type IncomingMessage,
  type Server,
} from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import { mkdtempSync, realpathSync } from 'node:fs';
import { createConnection } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  activeProxyPorts,
  CredentialProxy,
  DEFAULT_MAX_REQUEST_BYTES,
  SecretStore,
  validateCredentialsConfig,
  wrapSessionWithCredProxy,
  type HarnessAdapter,
  type HarnessEvent,
  type HarnessSession,
  type InputRecord,
} from '../src/index.js';

const tmp = () => realpathSync(mkdtempSync(join(tmpdir(), 'aio-cred-proxy-')));

interface RecordedHit {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  rawHeaders: string[];
  body: string;
}

async function startTestHttpServer(
  handler?: (req: IncomingMessage, body: string) => { status?: number; headers?: Record<string, string>; body?: string },
): Promise<{
  port: number;
  hits: RecordedHit[];
  close: () => Promise<void>;
}> {
  const hits: RecordedHit[] = [];
  const server = createHttpServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString('utf8');
      hits.push({
        method: req.method ?? '',
        url: req.url ?? '',
        headers: req.headers,
        rawHeaders: req.rawHeaders,
        body,
      });
      const out = handler?.(req, body);
      res.writeHead(out?.status ?? 200, out?.headers ?? { 'Content-Type': 'text/plain' });
      res.end(out?.body ?? 'ok');
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('bad server addr');
  return {
    port: addr.port,
    hits,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

function sendRawHttp(port: number, rawPayload: string): Promise<{ statusLine: string; raw: string }> {
  return new Promise((resolve, reject) => {
    const sock = createConnection({ host: '127.0.0.1', port }, () => {
      sock.write(rawPayload);
    });
    const chunks: Buffer[] = [];
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      const raw = Buffer.concat(chunks).toString('utf8');
      resolve({ statusLine: raw.split('\r\n')[0] ?? '', raw });
    };
    sock.on('data', (c: Buffer) => chunks.push(c));
    sock.on('end', finish);
    sock.on('close', finish);
    sock.on('error', (err) => {
      if (!done && chunks.length > 0) finish();
      else reject(err);
    });
  });
}

function httpViaProxy(
  proxyPort: number,
  opts: { method?: string; path: string; headers?: Record<string, string>; body?: string },
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port: proxyPort,
        method: opts.method ?? 'GET',
        path: opts.path,
        headers: opts.headers,
        agent: false,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c: Buffer) => chunks.push(c));
        res.on('end', () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          });
        });
      },
    );
    req.on('error', reject);
    if (opts.body !== undefined) req.write(opts.body);
    req.end();
  });
}

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!();
  }
  vi.useRealTimers();
});

describe('CredentialProxy & validateCredentialsConfig #CP-1', () => {
  it('validates and normalizes credentials config strictly #CP-1', () => {
    const valid = validateCredentialsConfig({
      rules: [
        {
          host: 'API.Example.COM',
          pathPrefix: '/v1/repo/',
          header: 'X-Api-Key',
          template: 'Key {secret}',
          secret: 'svc_key',
          methods: ['GET', 'POST'],
        },
      ],
    });
    expect(valid.rules[0]!.id).toBe('rule-0');
    expect(valid.rules[0]!.host).toBe('api.example.com');
    expect(valid.rules[0]!.pathPrefix).toBe('/v1/repo');

    // Duplicate rule ids (including default rule-0 collision)
    expect(() =>
      validateCredentialsConfig({
        rules: [
          { host: 'a.example', secret: 's1' },
          { id: 'rule-0', host: 'b.example', secret: 's2' },
        ],
      }),
    ).toThrow(/duplicate/i);

    // Invalid hosts: port suffix, unbracketed IPv6, wildcard, @
    for (const badHost of ['api.example.com:8443', '::1', '*.example.com', 'u@example.com', 'api.example.com/path']) {
      expect(() => validateCredentialsConfig({ rules: [{ host: badHost, secret: 's1' }] })).toThrow();
    }

    // Bracketed IPv6 accepted & lowercased
    const v6 = validateCredentialsConfig({ rules: [{ host: '[2001:DB8::1]', secret: 's1' }] });
    expect(v6.rules[0]!.host).toBe('[2001:db8::1]');

    // Forbidden headers
    for (const badHeader of ['Host', 'Content-Length', 'Transfer-Encoding', 'Connection', 'Proxy-Authorization', 'Expect']) {
      expect(() => validateCredentialsConfig({ rules: [{ host: 'a.example', secret: 's1', header: badHeader }] })).toThrow();
    }

    // Template must have {secret} once and only HTTP-legal header chars
    for (const badTpl of ['Bearer no_marker', 'Bearer {secret} {secret}', 'Bearer {secret}\r\n', 'Bearer {secret}\x0b', 'Bearer {secret}\x7f', 'Bearer {secret}é']) {
      expect(() => validateCredentialsConfig({ rules: [{ host: 'a.example', secret: 's1', template: badTpl }] })).toThrow();
    }

    // Secret names ending in .tmp rejected by validateCredentialsConfig
    expect(() => validateCredentialsConfig({ rules: [{ host: 'a.example', secret: 'foo.tmp' }] })).toThrow();

    // Path prefix traversal / query / double slash rejected
    for (const badPrefix of ['/v1/../admin', '/v1//x', '/v1?a=1', '/v1#frag', '/v1/%2e', '/v1\\x']) {
      expect(() => validateCredentialsConfig({ rules: [{ host: 'a.example', secret: 's1', pathPrefix: badPrefix }] })).toThrow();
    }

    // Forbidden methods CONNECT / TRACE
    expect(() => validateCredentialsConfig({ rules: [{ host: 'a.example', secret: 's1', methods: ['CONNECT'] }] })).toThrow();
    expect(() => validateCredentialsConfig({ rules: [{ host: 'a.example', secret: 's1', methods: ['TRACE'] }] })).toThrow();
  });

  it('injects matched rule header, strips hop-by-hop, enforces prefix boundary, and audits cleanly #CP-1', async () => {
    const store = new SecretStore(join(tmp(), 'secrets'));
    const secretVal = 'tok_live_secret_value_xyz';
    store.set('api_tok', secretVal);

    const target = await startTestHttpServer();
    cleanups.push(target.close);
    const unmatched = await startTestHttpServer();
    cleanups.push(unmatched.close);

    const events: HarnessEvent[] = [];
    const proxy = new CredentialProxy({
      store,
      onEvent: (ev) => events.push(ev),
      config: {
        allowUnmatchedPrivate: true,
        rules: [
          {
            id: 'api-rule',
            host: '127.0.0.1',
            port: target.port,
            pathPrefix: '/v1/repo',
            header: 'Authorization',
            template: 'Bearer {secret}',
            secret: 'api_tok',
            upstream: 'http',
          },
        ],
      },
    });
    await proxy.start();
    cleanups.push(() => proxy.close());
    proxy.setTurn('turn-1', 'bypass');

    // Matched path with spoofed Authorization, hop-by-hop headers, and query string
    const res1 = await httpViaProxy(proxy.port, {
      method: 'POST',
      path: `http://127.0.0.1:${target.port}/v1/repo/items?api_key=query_secret_99`,
      headers: {
        Host: `127.0.0.1:${target.port}`,
        Authorization: 'Bearer spoofed_client_token',
        Connection: 'X-Custom-Hop',
        'X-Custom-Hop': 'should-be-stripped',
        'Proxy-Connection': 'keep-alive',
        'X-Keep': 'yes',
      },
      body: 'payload',
    });
    expect(res1.status).toBe(200);
    expect(target.hits).toHaveLength(1);
    expect(target.hits[0]!.url).toBe('/v1/repo/items?api_key=query_secret_99');
    expect(target.hits[0]!.headers.authorization).toBe(`Bearer ${secretVal}`);
    expect(target.hits[0]!.headers['x-custom-hop']).toBeUndefined();
    expect(target.hits[0]!.headers['proxy-connection']).toBeUndefined();
    expect(target.hits[0]!.headers['x-keep']).toBe('yes');
    expect(target.hits[0]!.body).toBe('payload');

    // Segment boundary: /v1/repos must NOT match /v1/repo
    const resBoundary = await httpViaProxy(proxy.port, {
      path: `http://127.0.0.1:${target.port}/v1/repos`,
      headers: { Host: `127.0.0.1:${target.port}` },
    });
    expect(resBoundary.status).toBe(200);
    expect(target.hits).toHaveLength(2);
    expect(target.hits[1]!.headers.authorization).toBeUndefined();

    // Unmatched host arrives without header and produces no audit event
    const resUnmatched = await httpViaProxy(proxy.port, {
      path: `http://127.0.0.1:${unmatched.port}/hello`,
      headers: { Host: `127.0.0.1:${unmatched.port}` },
    });
    expect(resUnmatched.status).toBe(200);
    expect(unmatched.hits).toHaveLength(1);
    expect(unmatched.hits[0]!.headers.authorization).toBeUndefined();

    // Exactly one audit notice was emitted (for the matched request), with NO secret value or query string
    expect(events).toHaveLength(1);
    const notice = events[0]!;
    expect(notice.turnId).toBe('turn-1');
    expect(notice.body.t).toBe('notice');
    if (notice.body.t === 'notice') {
      expect(notice.body.code).toBe('other');
      expect(notice.body.message).toContain('cred-proxy outcome=injected rule=api-rule secret=api_tok method=POST');
      expect(notice.body.message).toContain(`target=http://127.0.0.1:${target.port}/v1/repo/items`);
      expect(notice.body.message).toContain('status=200');
      expect(notice.body.message).not.toContain(secretVal);
      expect(notice.body.message).not.toContain('query_secret_99');
    }
  });

  it('supports /forward/ with fetch() and http.get({ agent: false }), rewrites Host, and fails closed on unmatched #CP-1', async () => {
    const store = new SecretStore(join(tmp(), 'secrets'));
    store.set('fwd_tok', 'secret_fwd_123');
    const target = await startTestHttpServer();
    cleanups.push(target.close);
    const unmatched = await startTestHttpServer();
    cleanups.push(unmatched.close);

    const proxy = new CredentialProxy({
      store,
      config: {
        allowUnmatchedPrivate: true,
        rules: [
          {
            id: 'fwd',
            host: '127.0.0.1',
            port: target.port,
            pathPrefix: '/api',
            header: 'X-Auth',
            template: 'Token {secret}',
            secret: 'fwd_tok',
            upstream: 'http',
          },
        ],
      },
    });
    await proxy.start();
    cleanups.push(() => proxy.close());
    const env = proxy.env();

    // Node fetch()
    const fetchRes = await fetch(`${env.AIO_CRED_PROXY}/forward/127.0.0.1:${target.port}/api/data?q=1`);
    expect(fetchRes.status).toBe(200);
    expect(await fetchRes.text()).toBe('ok');
    expect(target.hits[0]!.headers['x-auth']).toBe('Token secret_fwd_123');
    expect(target.hits[0]!.headers.host).toBe(`127.0.0.1:${target.port}`);

    // Node http.get({ agent: false })
    const getRes = await httpViaProxy(proxy.port, {
      path: `/forward/127.0.0.1:${target.port}/api`,
      headers: { Host: `127.0.0.1:${proxy.port}` },
    });
    expect(getRes.status).toBe(200);
    expect(target.hits).toHaveLength(2);

    // Unmatched /forward/ fails closed with 403
    const denied = await fetch(`${env.AIO_CRED_PROXY}/forward/127.0.0.1:${unmatched.port}/api`);
    expect(denied.status).toBe(403);
    expect(unmatched.hits).toHaveLength(0);

    // Non-loopback or wrong-port Host header on /forward/ fails closed with 403 (DNS rebinding guard)
    const rebind = await sendRawHttp(
      proxy.port,
      `GET /forward/127.0.0.1:${target.port}/api HTTP/1.1\r\nHost: evil.example:${proxy.port}\r\nConnection: close\r\n\r\n`,
    );
    expect(rebind.statusLine).toContain('403');
  });

  it('re-originates upstream TLS by default with RFC 6066 SNI and rejectUnauthorized: true #CP-1', async () => {
    const store = new SecretStore(join(tmp(), 'secrets'));
    store.set('tls_tok', 'tls_secret');

    const observedSni: Array<string | undefined> = [];
    const tlsServer = createHttpsServer({
      SNICallback(servername, cb) {
        observedSni.push(servername);
        cb(new Error('no cert in test'), undefined);
      },
    });
    await new Promise<void>((resolve) => tlsServer.listen(0, '127.0.0.1', resolve));
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          tlsServer.closeAllConnections?.();
          tlsServer.close(() => resolve());
        }),
    );
    const tlsPort = (tlsServer.address() as { port: number }).port;

    const proxy = new CredentialProxy({
      store,
      dnsLookup: (_host, _opts, cb) => cb(null, '127.0.0.1', 4),
      config: {
        rules: [
          {
            id: 'tls-host',
            host: 'api.tls.test',
            port: tlsPort,
            secret: 'tls_tok',
          },
          {
            id: 'tls-ip',
            host: '127.0.0.1',
            port: tlsPort,
            secret: 'tls_tok',
          },
        ],
      },
    });
    await proxy.start();
    cleanups.push(() => proxy.close());

    // Hostname rule sends SNI = 'api.tls.test' and fails closed 502 when TLS handshake cannot verify cert
    const resHost = await httpViaProxy(proxy.port, {
      path: `http://api.tls.test:${tlsPort}/v1`,
      headers: { Host: `api.tls.test:${tlsPort}` },
    });
    expect(resHost.status).toBe(502);
    expect(observedSni).toEqual(['api.tls.test']);

    // IP literal rule omits SNI per RFC 6066 (SNICallback not called with IP literal)
    const resIp = await httpViaProxy(proxy.port, {
      path: `http://127.0.0.1:${tlsPort}/v1`,
      headers: { Host: `127.0.0.1:${tlsPort}` },
    });
    expect(resIp.status).toBe(502);
    expect(observedSni).toEqual(['api.tls.test']);
  });

  it('blocks cross-session proxy pivots, cloud metadata, and private IPs including DNS rebinding #CP-1', async () => {
    const store = new SecretStore(join(tmp(), 'secrets'));
    store.set('pivot_tok', 'pivot_secret');
    const privTarget = await startTestHttpServer();
    cleanups.push(privTarget.close);

    // Second proxy instance simulating another session
    const proxyB = new CredentialProxy({
      store,
      config: {
        rules: [{ host: 'unused.example', secret: 'pivot_tok' }],
      },
    });
    await proxyB.start();
    cleanups.push(() => proxyB.close());

    let dnsResult = '127.0.0.1';
    const proxyA = new CredentialProxy({
      store,
      dnsLookup: (_host, _opts, cb) => cb(null, dnsResult, 4),
      config: {
        allowUnmatchedPrivate: true,
        rules: [
          // Even an explicitly matched rule targeting proxyB's port must be blocked!
          {
            id: 'to-proxy-b',
            host: '127.0.0.1',
            port: proxyB.port,
            upstream: 'http',
            secret: 'pivot_tok',
          },
          {
            id: 'rebind-rule',
            host: 'rebind.example.test',
            port: proxyB.port,
            upstream: 'http',
            secret: 'pivot_tok',
          },
        ],
      },
    });
    await proxyA.start();
    cleanups.push(() => proxyA.close());

    expect(activeProxyPorts.has(proxyA.port)).toBe(true);
    expect(activeProxyPorts.has(proxyB.port)).toBe(true);

    // Self-loop -> 508 Loop Detected
    const selfLoop = await httpViaProxy(proxyA.port, {
      path: `http://127.0.0.1:${proxyA.port}/x`,
      headers: { Host: `127.0.0.1:${proxyA.port}` },
    });
    expect(selfLoop.status).toBe(508);

    // Cross-session pivot -> 403 Forbidden (both direct and IPv4-mapped IPv6 and DNS rebinding)
    const pivot1 = await httpViaProxy(proxyA.port, {
      path: `http://127.0.0.1:${proxyB.port}/x`,
      headers: { Host: `127.0.0.1:${proxyB.port}` },
    });
    expect(pivot1.status).toBe(403);

    const pivotV6Mapped = await httpViaProxy(proxyA.port, {
      path: `http://[::ffff:127.0.0.1]:${proxyB.port}/x`,
      headers: { Host: `[::ffff:127.0.0.1]:${proxyB.port}` },
    });
    expect(pivotV6Mapped.status).toBe(403);

    const pivotV6Hex = await httpViaProxy(proxyA.port, {
      path: `http://[::ffff:7f00:1]:${proxyB.port}/x`,
      headers: { Host: `[::ffff:7f00:1]:${proxyB.port}` },
    });
    expect(pivotV6Hex.status).toBe(403);

    dnsResult = '127.0.0.1';
    const pivotDns = await httpViaProxy(proxyA.port, {
      path: `http://rebind.example.test:${proxyB.port}/x`,
      headers: { Host: `rebind.example.test:${proxyB.port}` },
    });
    expect(pivotDns.status).toBe(403);

    // Cloud metadata & link-local ALWAYS blocked on unmatched passthrough even with allowUnmatchedPrivate: true
    for (const metaHost of [
      '169.254.169.254',
      '[::ffff:169.254.169.254]',
      '[fe80::1]',
      '[fd00:ec2::254]',
      '100.100.100.200',
      'metadata.google.internal',
    ]) {
      const r = await httpViaProxy(proxyA.port, {
        path: `http://${metaHost}/latest/meta-data`,
        headers: { Host: metaHost },
      });
      expect(r.status).toBe(403);
    }

    // DNS rebinding to metadata IP blocked too
    dnsResult = '::ffff:169.254.169.254';
    const metaDns = await httpViaProxy(proxyA.port, {
      path: 'http://evil.nip.test/latest',
      headers: { Host: 'evil.nip.test' },
    });
    expect(metaDns.status).toBe(403);

    // Default allowUnmatchedPrivate: false blocks loopback, RFC1918, CGNAT, ULA
    const strictProxy = new CredentialProxy({
      store,
      dnsLookup: (_host, _opts, cb) => cb(null, dnsResult, dnsResult.includes(':') ? 6 : 4),
      config: {
        rules: [{ host: 'api.allowed.test', secret: 'pivot_tok' }],
      },
    });
    await strictProxy.start();
    cleanups.push(() => strictProxy.close());

    for (const privHost of [`127.0.0.1:${privTarget.port}`, '10.0.0.1', '172.16.0.1', '192.168.1.1', '100.64.0.1', '[::1]', '[fc00::1]']) {
      const r = await httpViaProxy(strictProxy.port, {
        path: `http://${privHost}/secret`,
        headers: { Host: privHost },
      });
      expect(r.status).toBe(403);
    }
    dnsResult = '192.168.1.50';
    const privDns = await httpViaProxy(strictProxy.port, {
      path: 'http://rebind-lan.test/secret',
      headers: { Host: 'rebind-lan.test' },
    });
    expect(privDns.status).toBe(403);
    expect(privTarget.hits).toHaveLength(0);
  });

  it('rejects CONNECT/TRACE (405), Expect (417), smuggling (400), and path traversal BEFORE new URL() #CP-1', async () => {
    const store = new SecretStore(join(tmp(), 'secrets'));
    store.set('sec', 'val');
    const target = await startTestHttpServer();
    cleanups.push(target.close);

    const proxy = new CredentialProxy({
      store,
      config: {
        rules: [
          {
            host: '127.0.0.1',
            port: target.port,
            pathPrefix: '/v1/public',
            upstream: 'http',
            secret: 'sec',
          },
        ],
      },
    });
    await proxy.start();
    cleanups.push(() => proxy.close());

    // CONNECT -> 405
    const connectRes = await sendRawHttp(
      proxy.port,
      `CONNECT 127.0.0.1:${target.port} HTTP/1.1\r\nHost: 127.0.0.1:${target.port}\r\n\r\n`,
    );
    expect(connectRes.statusLine).toContain('405');

    // TRACE -> 405
    const traceRes = await sendRawHttp(
      proxy.port,
      `TRACE http://127.0.0.1:${target.port}/v1/public HTTP/1.1\r\nHost: 127.0.0.1:${target.port}\r\nConnection: close\r\n\r\n`,
    );
    expect(traceRes.statusLine).toContain('405');

    // Expect: 100-continue -> 417 (and NO 100 Continue sent!)
    const expectRes = await sendRawHttp(
      proxy.port,
      `POST http://127.0.0.1:${target.port}/v1/public HTTP/1.1\r\nHost: 127.0.0.1:${target.port}\r\nExpect: 100-continue\r\nContent-Length: 4\r\nConnection: close\r\n\r\n`,
    );
    expect(expectRes.statusLine).toContain('417');
    expect(expectRes.raw).not.toContain('100 Continue');

    // Smuggling cases -> 400
    const smugglingPayloads = [
      // Duplicate Host
      `GET http://127.0.0.1:${target.port}/v1/public HTTP/1.1\r\nHost: 127.0.0.1:${target.port}\r\nHost: 127.0.0.1:${target.port}\r\nConnection: close\r\n\r\n`,
      // Duplicate Content-Length
      `POST http://127.0.0.1:${target.port}/v1/public HTTP/1.1\r\nHost: 127.0.0.1:${target.port}\r\nContent-Length: 0\r\nContent-Length: 5\r\nConnection: close\r\n\r\n`,
      // CL + TE
      `POST http://127.0.0.1:${target.port}/v1/public HTTP/1.1\r\nHost: 127.0.0.1:${target.port}\r\nContent-Length: 0\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n`,
      // Non-chunked TE
      `POST http://127.0.0.1:${target.port}/v1/public HTTP/1.1\r\nHost: 127.0.0.1:${target.port}\r\nTransfer-Encoding: gzip\r\nConnection: close\r\n\r\n`,
      // Host mismatch in Absolute-URI mode
      `GET http://127.0.0.1:${target.port}/v1/public HTTP/1.1\r\nHost: other.example:${target.port}\r\nConnection: close\r\n\r\n`,
      // Userinfo @
      `GET http://user@127.0.0.1:${target.port}/v1/public HTTP/1.1\r\nHost: 127.0.0.1:${target.port}\r\nConnection: close\r\n\r\n`,
      // Wrong scheme / origin-form
      `GET https://127.0.0.1:${target.port}/v1/public HTTP/1.1\r\nHost: 127.0.0.1:${target.port}\r\nConnection: close\r\n\r\n`,
      `GET /v1/public HTTP/1.1\r\nHost: 127.0.0.1:${target.port}\r\nConnection: close\r\n\r\n`,
    ];
    for (const payload of smugglingPayloads) {
      const res = await sendRawHttp(proxy.port, payload);
      expect(res.statusLine).toContain('400');
    }

    // Traversal & ambiguous encoded paths rejected 400 before matching/forwarding
    for (const badPath of [
      '/v1/public/../private',
      '/v1/public/./x',
      '/v1/public//x',
      '/v1/public/%2e%2e/private',
      '/v1/public/%2E/x',
      '/v1/public/%2f/x',
      '/v1/public/%5c/x',
      '/v1/public/%00',
      '/v1/public#frag',
    ]) {
      const rProxy = await sendRawHttp(
        proxy.port,
        `GET http://127.0.0.1:${target.port}${badPath} HTTP/1.1\r\nHost: 127.0.0.1:${target.port}\r\nConnection: close\r\n\r\n`,
      );
      expect(rProxy.statusLine).toContain('400');
      const rFwd = await sendRawHttp(
        proxy.port,
        `GET /forward/127.0.0.1:${target.port}${badPath} HTTP/1.1\r\nHost: 127.0.0.1:${proxy.port}\r\nConnection: close\r\n\r\n`,
      );
      expect(rFwd.statusLine).toContain('400');
    }
    expect(target.hits).toHaveLength(0);
  });

  it('handles bracketed IPv6, port-matching matrix, and single-hop 3xx verbatim #CP-1', async () => {
    const store = new SecretStore(join(tmp(), 'secrets'));
    store.set('v6_tok', 'v6_secret');

    // IPv6 loopback target server
    const v6Hits: RecordedHit[] = [];
    const v6Server: Server = createHttpServer((req, res) => {
      v6Hits.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers, rawHeaders: req.rawHeaders, body: '' });
      res.writeHead(302, { Location: 'http://other.example/redirected' });
      res.end();
    });
    await new Promise<void>((resolve) => v6Server.listen(0, '::1', resolve));
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          v6Server.closeAllConnections?.();
          v6Server.close(() => resolve());
        }),
    );
    const v6Port = (v6Server.address() as { port: number }).port;

    const target8080 = await startTestHttpServer();
    cleanups.push(target8080.close);

    const proxy = new CredentialProxy({
      store,
      config: {
        allowUnmatchedPrivate: true,
        rules: [
          { id: 'v6-rule', host: '[::1]', port: v6Port, upstream: 'http', secret: 'v6_tok' },
          // Default port-omitted HTTPS rule: must NOT match explicit :80!
          { id: 'https-default', host: '127.0.0.1', upstream: 'https', secret: 'v6_tok' },
        ],
      },
    });
    await proxy.start();
    cleanups.push(() => proxy.close());

    // Bracketed IPv6 via /forward/ streams 302 verbatim without following redirect
    const resV6 = await fetch(`${proxy.env().AIO_CRED_PROXY}/forward/[::1]:${v6Port}/hello`, { redirect: 'manual' });
    expect(resV6.status).toBe(302);
    expect(resV6.headers.get('location')).toBe('http://other.example/redirected');
    expect(v6Hits).toHaveLength(1);
    expect(v6Hits[0]!.headers.authorization).toBe('v6_secret');
    expect(v6Hits[0]!.headers.host).toBe(`[::1]:${v6Port}`);

    // Port matrix: explicit :8080 (or :80) must NOT match rule { port: undefined, upstream: 'https' }!
    const unmatchedPort = await httpViaProxy(proxy.port, {
      path: `http://127.0.0.1:${target8080.port}/test`,
      headers: { Host: `127.0.0.1:${target8080.port}` },
    });
    expect(unmatchedPort.status).toBe(200);
    expect(target8080.hits).toHaveLength(1);
    expect(target8080.hits[0]!.headers.authorization).toBeUndefined();
  });

  it('fails closed 502 on missing secret and supports live rotation & revocation #CP-1', async () => {
    const store = new SecretStore(join(tmp(), 'secrets'));
    const target = await startTestHttpServer();
    cleanups.push(target.close);

    const events: HarnessEvent[] = [];
    const proxy = new CredentialProxy({
      store,
      onEvent: (ev) => events.push(ev),
      config: {
        rules: [{ id: 'rot', host: '127.0.0.1', port: target.port, upstream: 'http', secret: 'rot_tok' }],
      },
    });
    await proxy.start();
    cleanups.push(() => proxy.close());

    // Missing secret -> 502 fail closed
    const missing = await httpViaProxy(proxy.port, {
      path: `http://127.0.0.1:${target.port}/x`,
      headers: { Host: `127.0.0.1:${target.port}` },
    });
    expect(missing.status).toBe(502);
    expect(target.hits).toHaveLength(0);

    // Live set -> works immediately without restarting proxy
    store.set('rot_tok', 'v1_secret');
    const r1 = await httpViaProxy(proxy.port, {
      path: `http://127.0.0.1:${target.port}/x`,
      headers: { Host: `127.0.0.1:${target.port}` },
    });
    expect(r1.status).toBe(200);
    expect(target.hits[0]!.headers.authorization).toBe('v1_secret');

    // Live rotation -> new value on next request
    store.set('rot_tok', 'v2_secret');
    const r2 = await httpViaProxy(proxy.port, {
      path: `http://127.0.0.1:${target.port}/x`,
      headers: { Host: `127.0.0.1:${target.port}` },
    });
    expect(r2.status).toBe(200);
    expect(target.hits[1]!.headers.authorization).toBe('v2_secret');

    // Live revocation -> 502 immediately
    store.rm('rot_tok');
    const r3 = await httpViaProxy(proxy.port, {
      path: `http://127.0.0.1:${target.port}/x`,
      headers: { Host: `127.0.0.1:${target.port}` },
    });
    expect(r3.status).toBe(502);
    expect(target.hits).toHaveLength(2);
  });

  it('handles approval: ask allow, deny, timeout (504), disconnect cancel, pending cap (429), body cap (413), and profiles #CP-1', async () => {
    const store = new SecretStore(join(tmp(), 'secrets'));
    store.set('ask_tok', 'ask_secret_xyz');
    const target = await startTestHttpServer();
    cleanups.push(target.close);

    const events: HarnessEvent[] = [];
    const proxy = new CredentialProxy({
      store,
      onEvent: (ev) => events.push(ev),
      maxPendingApprovals: 2,
      maxRequestBytes: 16,
      config: {
        approvalTimeoutMs: 1_000,
        allowUnmatchedPrivate: true,
        rules: [
          {
            id: 'ask-rule',
            host: '127.0.0.1',
            port: target.port,
            upstream: 'http',
            secret: 'ask_tok',
            approval: 'ask',
            profiles: ['bypass'],
          },
        ],
      },
    });
    await proxy.start();
    cleanups.push(() => proxy.close());

    // Profile narrowing: idle / restricted does NOT match
    proxy.setTurn('turn-r', 'restricted');
    const restrictedRes = await httpViaProxy(proxy.port, {
      path: `http://127.0.0.1:${target.port}/restricted?k=1`,
      headers: { Host: `127.0.0.1:${target.port}` },
    });
    expect(restrictedRes.status).toBe(200);
    expect(target.hits[0]!.headers.authorization).toBeUndefined();

    // Bypass profile matches & opens request.opened
    proxy.setTurn('turn-b', 'bypass');
    const reqAllow = fetch(`${proxy.env().AIO_CRED_PROXY}/forward/127.0.0.1:${target.port}/write?secretQ=99`, {
      method: 'POST',
      body: 'hello',
    });

    await vi.waitFor(() => {
      expect(proxy.openRequests()).toHaveLength(1);
    });
    const opened = proxy.openRequests()[0]!;
    expect(opened.kind).toBe('permissions');
    expect(opened.requireHuman).toBe(true);
    expect(opened.allowAlways).toBe(false);
    expect(opened.defaultDeny).toBe(true);
    expect(opened.risk).toEqual({ network: true, elevated: true, writes: true });
    expect(opened.inputPreview).not.toContain('secretQ=99');
    expect(opened.inputPreview).not.toContain('ask_secret_xyz');
    expect(proxy.ownsRequest(opened.requestId)).toBe(true);
    expect(proxy.hasPending(opened.requestId)).toBe(true);

    expect(proxy.resolveApproval(opened.requestId, { kind: 'allow_once' })).toBe(true);
    expect(proxy.hasPending(opened.requestId)).toBe(false);
    expect(proxy.wasAnswered(opened.requestId)).toBe(true);
    const allowedRes = await reqAllow;
    expect(allowedRes.status).toBe(200);
    expect(target.hits[1]!.headers.authorization).toBe('ask_secret_xyz');
    expect(target.hits[1]!.body).toBe('hello');

    // Deny -> 403
    const reqDeny = fetch(`${proxy.env().AIO_CRED_PROXY}/forward/127.0.0.1:${target.port}/deny-path`);
    await vi.waitFor(() => expect(proxy.openRequests()).toHaveLength(1));
    const denyId = proxy.openRequests()[0]!.requestId;
    proxy.resolveApproval(denyId, { kind: 'deny', message: 'nope' });
    expect((await reqDeny).status).toBe(403);

    // Oversized Content-Length fails fast with 413 without opening an approval prompt
    const reqBigCl = await fetch(`${proxy.env().AIO_CRED_PROXY}/forward/127.0.0.1:${target.port}/big-cl`, {
      method: 'POST',
      body: '0123456789abcdef_TOO_BIG',
    });
    expect(reqBigCl.status).toBe(413);
    expect(proxy.openRequests()).toHaveLength(0);

    // Chunked streaming body > maxRequestBytes -> 413 after approval (zero buffering before approval)
    const reqBigChunked = sendRawHttp(
      proxy.port,
      `POST /forward/127.0.0.1:${target.port}/big HTTP/1.1\r\nHost: 127.0.0.1:${proxy.port}\r\nTransfer-Encoding: chunked\r\nConnection: close\r\n\r\n18\r\n0123456789abcdef_TOO_BIG\r\n0\r\n\r\n`,
    );
    await vi.waitFor(() => expect(proxy.openRequests()).toHaveLength(1));
    proxy.resolveApproval(proxy.openRequests()[0]!.requestId, { kind: 'allow_once' });
    expect((await reqBigChunked).statusLine).toContain('413');

    // Pending cap (maxPendingApprovals = 2) -> 3rd gets 429
    const p1 = fetch(`${proxy.env().AIO_CRED_PROXY}/forward/127.0.0.1:${target.port}/cap1`);
    const p2 = fetch(`${proxy.env().AIO_CRED_PROXY}/forward/127.0.0.1:${target.port}/cap2`);
    await vi.waitFor(() => expect(proxy.openRequests()).toHaveLength(2));
    const p3 = await fetch(`${proxy.env().AIO_CRED_PROXY}/forward/127.0.0.1:${target.port}/cap3`);
    expect(p3.status).toBe(429);

    // Cancel turn clears p1 and p2 -> 503 + request.resolved(runtime_cancelled)
    proxy.cancelTurn('turn-b');
    expect((await p1).status).toBe(503);
    expect((await p2).status).toBe(503);
    expect(events.some((e) => e.body.t === 'request.resolved' && e.body.by === 'runtime_cancelled')).toBe(true);

    // Timeout (1000 ms) -> 504 + request.resolved(timeout)
    proxy.setTurn('turn-t', 'bypass');
    const pTimeout = await fetch(`${proxy.env().AIO_CRED_PROXY}/forward/127.0.0.1:${target.port}/slow-ask`);
    expect(pTimeout.status).toBe(504);
    expect(
      events.some(
        (e) => e.body.t === 'request.resolved' && e.body.by === 'timeout' && e.body.reason === 'approval_timeout',
      ),
    ).toBe(true);

    // Client disconnect cancels pending approval
    const ctrl = new AbortController();
    const pAbort = fetch(`${proxy.env().AIO_CRED_PROXY}/forward/127.0.0.1:${target.port}/abort-ask`, {
      signal: ctrl.signal,
    }).catch(() => undefined);
    await vi.waitFor(() => expect(proxy.openRequests()).toHaveLength(1));
    const abortId = proxy.openRequests()[0]!.requestId;
    ctrl.abort();
    await pAbort;
    await vi.waitFor(() => {
      expect(proxy.hasPending(abortId)).toBe(false);
    });
    expect(
      events.some(
        (e) =>
          e.body.t === 'request.resolved' &&
          e.body.requestId === abortId &&
          e.body.by === 'runtime_cancelled' &&
          e.body.reason === 'client_disconnected',
      ),
    ).toBe(true);
  });

  it('wrapSessionWithCredProxy merges events, guards requestId collisions, emits request.resolved, and disposes ownAdapter #CP-1', async () => {
    const store = new SecretStore(join(tmp(), 'secrets'));
    store.set('wrap_tok', 'wrap_secret');
    const target = await startTestHttpServer();
    cleanups.push(target.close);

    const proxy = new CredentialProxy({
      store,
      config: {
        rules: [
          {
            id: 'wrap-rule',
            host: '127.0.0.1',
            port: target.port,
            upstream: 'http',
            secret: 'wrap_tok',
            approval: 'ask',
          },
        ],
      },
    });
    await proxy.start();
    cleanups.push(() => proxy.close());

    const innerResponds: Array<{ requestId: string; kind: string }> = [];
    const innerEventEmitter = new EventEmitter();
    let disposedCount = 0;
    const ownAdapter: Pick<HarnessAdapter, 'dispose'> = {
      async dispose() {
        disposedCount += 1;
      },
    };

    const innerEvents: AsyncIterable<HarnessEvent> = {
      async *[Symbol.asyncIterator]() {
        const q: HarnessEvent[] = [];
        let wake: (() => void) | undefined;
        let done = false;
        innerEventEmitter.on('ev', (ev: HarnessEvent) => {
          q.push(ev);
          wake?.();
        });
        innerEventEmitter.on('end', () => {
          done = true;
          wake?.();
        });
        while (!done || q.length > 0) {
          if (q.length > 0) {
            yield q.shift()!;
          } else {
            await new Promise<void>((r) => {
              wake = r;
            });
            wake = undefined;
          }
        }
      },
    };

    const innerSession: HarnessSession = {
      nativeId: () => 'native-1',
      readItemFull: (id) => ({ found: true, result: 'lines for ' + id }),
      activity: async (q) => q.itemId === 'child' ? { state: 'gone' } : { state: 'unsupported' },
      startTurn: async () => {},
      steer: async () => 'steered',
      interrupt: async () => {},
      respond: async (requestId, decision) => {
        innerResponds.push({ requestId, kind: decision.kind });
      },
      events: innerEvents,
      close: async () => {
        innerEventEmitter.emit('end');
      },
    };

    const wrapped = wrapSessionWithCredProxy(innerSession, proxy, ownAdapter);
    expect(wrapped.readItemFull?.('child')).toEqual({ found: true, result: 'lines for child' });
    expect(await wrapped.activity?.({ itemId: 'child', action: 'inspect' })).toEqual({ state: 'gone' });
    const collected: HarnessEvent[] = [];
    const drainPromise = (async () => {
      for await (const ev of wrapped.events) {
        collected.push(ev);
      }
    })();

    const fakeInputs: InputRecord[] = [];
    await wrapped.startTurn('turn-w', fakeInputs, { harness: 'test', model: 'm', profile: 'bypass' });

    const req = fetch(`${proxy.env().AIO_CRED_PROXY}/forward/127.0.0.1:${target.port}/ok`);
    await vi.waitFor(() => {
      expect(collected.some((e) => e.body.t === 'request.opened')).toBe(true);
    });

    const proxyReqId = collected.find((e) => e.body.t === 'request.opened')!.body;
    if (proxyReqId.t !== 'request.opened') throw new Error('expected request.opened');

    // Harness trying to spoof/collide with proxy requestId must be dropped
    innerEventEmitter.emit('ev', {
      ts: Date.now(),
      level: 'primary',
      audience: 'approval',
      durability: 'durable',
      body: { t: 'request.resolved', requestId: proxyReqId.requestId, decision: { kind: 'deny' }, by: { kind: 'harness' } },
    } satisfies HarnessEvent);

    // Non-proxy request passes through to inner.respond
    await wrapped.respond('harness-req-1', { kind: 'allow_once' });
    expect(innerResponds).toEqual([{ requestId: 'harness-req-1', kind: 'allow_once' }]);

    // Proxy request goes to proxy.respond and emits request.resolved { by: { kind: 'host' } }
    await wrapped.respond(proxyReqId.requestId, { kind: 'allow_once' });
    expect(innerResponds).toHaveLength(1);
    expect((await req).status).toBe(200);

    await wrapped.close('done');
    await drainPromise;

    expect(disposedCount).toBe(1);
    expect(activeProxyPorts.has(proxy.port)).toBe(false);
    const resolvedByHost = collected.filter(
      (e) => e.body.t === 'request.resolved' && e.body.requestId === proxyReqId.requestId,
    );
    expect(resolvedByHost).toHaveLength(1);
    expect(resolvedByHost[0]!.body.t === 'request.resolved' && resolvedByHost[0]!.body.by).toEqual({ kind: 'host' });
    expect(resolvedByHost[0]!.turnId).toBe('turn-w');
  });

  it('preserves literal $ patterns in secrets, rejects illegal header chars with 502, and handles constructor/__proto__ headers #CP-1', async () => {
    const store = new SecretStore(join(tmp(), 'secrets'));
    const dollarSecret = "sk_$$_$&_$`_$'_end";
    store.set('dollar_tok', dollarSecret);
    store.set('ctrl_tok', 'bad\x0bval');
    store.set('utf8_tok', 'tok_é_🔑');

    const receivedRawHeaders: string[][] = [];
    const targetServer = createHttpServer((req, res) => {
      receivedRawHeaders.push([...req.rawHeaders]);
      const hdrs = Object.create(null) as Record<string, string>;
      hdrs['constructor'] = 'ctor-resp';
      hdrs['__proto__'] = 'proto-resp';
      hdrs['Content-Type'] = 'text/plain';
      res.writeHead(200, hdrs);
      res.end('ok');
    });
    await new Promise<void>((resolve) => targetServer.listen(0, '127.0.0.1', resolve));
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          targetServer.closeAllConnections?.();
          targetServer.close(() => resolve());
        }),
    );
    const targetPort = (targetServer.address() as { port: number }).port;

    const events: HarnessEvent[] = [];
    const proxy = new CredentialProxy({
      store,
      onEvent: (ev) => events.push(ev),
      config: {
        rules: [
          {
            id: 'dollar-rule',
            host: '127.0.0.1',
            port: targetPort,
            pathPrefix: '/dollar',
            template: 'Bearer {secret}',
            secret: 'dollar_tok',
            upstream: 'http',
          },
          {
            id: 'ctrl-rule',
            host: '127.0.0.1',
            port: targetPort,
            pathPrefix: '/ctrl',
            secret: 'ctrl_tok',
            upstream: 'http',
          },
          {
            id: 'utf8-rule',
            host: '127.0.0.1',
            port: targetPort,
            pathPrefix: '/utf8',
            secret: 'utf8_tok',
            upstream: 'http',
          },
        ],
      },
    });
    await proxy.start();
    cleanups.push(() => proxy.close());

    // Literal $ sequences + constructor/__proto__ outbound and inbound headers
    const rawRes = await sendRawHttp(
      proxy.port,
      `GET /forward/127.0.0.1:${targetPort}/dollar HTTP/1.1\r\nHost: 127.0.0.1:${proxy.port}\r\nconstructor: ctor-req\r\n__proto__: proto-req\r\nConnection: close\r\n\r\n`,
    );
    expect(rawRes.statusLine).toContain('200');
    expect(rawRes.raw).toContain('constructor: ctor-resp');
    expect(rawRes.raw).toContain('__proto__: proto-resp');
    expect(receivedRawHeaders).toHaveLength(1);
    const flat = receivedRawHeaders[0]!;
    const authIdx = flat.findIndex((x, idx) => idx % 2 === 0 && x.toLowerCase() === 'authorization');
    expect(authIdx).toBeGreaterThanOrEqual(0);
    expect(flat[authIdx + 1]).toBe(`Bearer ${dollarSecret}`);
    const ctorIdx = flat.findIndex((x, idx) => idx % 2 === 0 && x.toLowerCase() === 'constructor');
    expect(flat[ctorIdx + 1]).toBe('ctor-req');
    const protoIdx = flat.findIndex((x, idx) => idx % 2 === 0 && x.toLowerCase() === '__proto__');
    expect(flat[protoIdx + 1]).toBe('proto-req');

    // Illegal control and non-ASCII chars in secret fail closed 502 + audit outcome=error without crashing
    const ctrlRes = await fetch(`${proxy.env().AIO_CRED_PROXY}/forward/127.0.0.1:${targetPort}/ctrl`);
    expect(ctrlRes.status).toBe(502);
    const utf8Res = await fetch(`${proxy.env().AIO_CRED_PROXY}/forward/127.0.0.1:${targetPort}/utf8`);
    expect(utf8Res.status).toBe(502);
    expect(receivedRawHeaders).toHaveLength(1);
    expect(
      events.filter((e) => e.body.t === 'notice' && e.body.message.includes('outcome=error') && e.body.message.includes('reason=invalid_value')),
    ).toHaveLength(2);
  });

  it('handles LookupAddress[] DNS responses (mixed public+blocked, empty, valid) and numeric options #CP-1', async () => {
    const store = new SecretStore(join(tmp(), 'secrets'));
    store.set('dns_tok', 'dns_secret');
    const target = await startTestHttpServer();
    cleanups.push(target.close);

    let mode: 'mixed' | 'empty' | 'public_and_loopback' = 'mixed';
    const seenOpts: Array<Record<string, unknown>> = [];
    const proxy = new CredentialProxy({
      store,
      dnsLookup: (_host, opts, cb) => {
        seenOpts.push(opts as Record<string, unknown>);
        if (mode === 'mixed') {
          cb(null, [
            { address: '93.184.216.34', family: 4 },
            { address: '127.0.0.1', family: 4 },
          ]);
        } else if (mode === 'empty') {
          cb(null, []);
        } else {
          cb(null, [{ address: '127.0.0.1', family: 4 }]);
        }
      },
      config: {
        rules: [
          {
            id: 'dns-matched',
            host: 'matched.example.test',
            port: target.port,
            upstream: 'http',
            secret: 'dns_tok',
          },
        ],
      },
    });
    await proxy.start();
    cleanups.push(() => proxy.close());

    // Mixed [public, 127.0.0.1] on unmatched host -> 403
    mode = 'mixed';
    const mixedRes = await httpViaProxy(proxy.port, {
      path: 'http://unmatched.example.test/x',
      headers: { Host: 'unmatched.example.test' },
    });
    expect(mixedRes.status).toBe(403);

    // Empty LookupAddress[] -> 502
    mode = 'empty';
    const emptyRes = await httpViaProxy(proxy.port, {
      path: `http://matched.example.test:${target.port}/x`,
      headers: { Host: `matched.example.test:${target.port}` },
    });
    expect(emptyRes.status).toBe(502);

    // Valid array on matched host -> 200
    mode = 'public_and_loopback';
    const okRes = await httpViaProxy(proxy.port, {
      path: `http://matched.example.test:${target.port}/x`,
      headers: { Host: `matched.example.test:${target.port}` },
    });
    expect(okRes.status).toBe(200);
    expect(seenOpts.every((o) => o.verbatim === true)).toBe(true);

    // Numeric family option preserved in createSafeLookup
    const safeLookup = (proxy as unknown as {
      createSafeLookup: (port: number, isMatched: boolean) => (
        host: string,
        opts: number,
        cb: (err: unknown, addr: string, fam?: number) => void,
      ) => void;
    }).createSafeLookup(target.port, true);
    await new Promise<void>((resolve, reject) => {
      safeLookup('matched.example.test', 4, (err, addr) => {
        if (err) reject(err);
        else {
          expect(addr).toBe('127.0.0.1');
          resolve();
        }
      });
    });
    expect(seenOpts.at(-1)).toEqual({ family: 4, verbatim: true });
  });

  it('audits client disconnect after secret injection, handles start/close races, emit throws, and upstream streaming lifecycle #CP-1', async () => {
    const store = new SecretStore(join(tmp(), 'secrets'));
    store.set('life_tok', 'life_secret');

    let releaseUpstream: (() => void) | undefined;
    let holdResponse = false;
    let stallBody = false;
    let earlyRespond = false;
    let upstreamResDestroyed = false;

    const targetServer = createHttpServer((req, res) => {
      if (earlyRespond) {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('early');
        return;
      }
      if (stallBody) {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.write('head-');
        res.on('close', () => {
          upstreamResDestroyed = true;
        });
        return;
      }
      req.resume();
      req.on('end', () => {
        if (holdResponse) {
          releaseUpstream = () => {
            if (!res.destroyed) {
              res.writeHead(200);
              res.end('late');
            }
          };
          return;
        }
        res.writeHead(200);
        res.end('ok');
      });
    });
    await new Promise<void>((resolve) => targetServer.listen(0, '127.0.0.1', resolve));
    cleanups.push(
      () =>
        new Promise<void>((resolve) => {
          targetServer.closeAllConnections?.();
          targetServer.close(() => resolve());
        }),
    );
    const targetPort = (targetServer.address() as { port: number }).port;

    const events: HarnessEvent[] = [];
    let throwOnOpen = false;
    const proxy = new CredentialProxy({
      store,
      upstreamTimeoutMs: 120,
      maxRequestBytes: 16,
      onEvent: (ev) => {
        if (throwOnOpen && ev.body.t === 'request.opened') {
          throw new Error('listener_boom');
        }
        events.push(ev);
      },
      config: {
        rules: [
          {
            id: 'inject-rule',
            host: '127.0.0.1',
            port: targetPort,
            pathPrefix: '/inj',
            upstream: 'http',
            secret: 'life_tok',
          },
          {
            id: 'ask-rule',
            host: '127.0.0.1',
            port: targetPort,
            pathPrefix: '/ask',
            upstream: 'http',
            secret: 'life_tok',
            approval: 'ask',
          },
        ],
      },
    });

    // Concurrent start() deduplication
    const [s1, s2] = await Promise.all([proxy.start(), proxy.start()]);
    expect(s1.port).toBe(s2.port);
    expect(activeProxyPorts.has(proxy.port)).toBe(true);
    cleanups.push(() => proxy.close());

    // Client disconnect after secret injection but before upstream response -> audit outcome=cancelled
    holdResponse = true;
    const abortCtrl = new AbortController();
    const abortedReq = fetch(`${proxy.env().AIO_CRED_PROXY}/forward/127.0.0.1:${targetPort}/inj/abort`, {
      signal: abortCtrl.signal,
    }).catch(() => undefined);
    await vi.waitFor(() => expect(releaseUpstream).toBeDefined());
    abortCtrl.abort();
    await abortedReq;
    await vi.waitFor(() => {
      expect(
        events.some(
          (e) =>
            e.body.t === 'notice' &&
            e.body.message.includes('outcome=cancelled') &&
            e.body.message.includes('reason=client_disconnected'),
        ),
      ).toBe(true);
    });
    releaseUpstream?.();
    holdResponse = false;

    // Early upstream response before !req.complete injects Connection: close
    earlyRespond = true;
    const earlyRaw = await new Promise<string>((resolve, reject) => {
      const sock = createConnection({ host: '127.0.0.1', port: proxy.port }, () => {
        sock.write(
          `POST /forward/127.0.0.1:${targetPort}/inj/early HTTP/1.1\r\nHost: 127.0.0.1:${proxy.port}\r\nContent-Length: 10\r\n\r\nhello`,
        );
      });
      const chunks: Buffer[] = [];
      sock.on('data', (c: Buffer) => chunks.push(c));
      sock.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
      sock.on('close', () => resolve(Buffer.concat(chunks).toString('utf8')));
      sock.on('error', reject);
    });
    expect(earlyRaw).toContain('200 OK');
    expect(earlyRaw.toLowerCase()).toContain('connection: close');
    earlyRespond = false;

    // Stalled upstream response body triggers idle timeout & destroys upstreamRes
    stallBody = true;
    upstreamResDestroyed = false;
    const stallErr = await fetch(`${proxy.env().AIO_CRED_PROXY}/forward/127.0.0.1:${targetPort}/inj/stall`)
      .then((r) => r.text())
      .catch(() => 'stream_aborted');
    expect(stallErr === 'stream_aborted' || stallErr.startsWith('head-')).toBe(true);
    await vi.waitFor(() => expect(upstreamResDestroyed).toBe(true));
    stallBody = false;

    // Throwing onEvent during request.opened emit cleans up pending & returns 500 without crashing
    throwOnOpen = true;
    const emitFail = await fetch(`${proxy.env().AIO_CRED_PROXY}/forward/127.0.0.1:${targetPort}/ask/boom`);
    expect(emitFail.status).toBe(500);
    expect(proxy.openRequests()).toHaveLength(0);
    throwOnOpen = false;

    // Long rawPath is capped at 256 chars in request.opened title & inputPreview
    const longSeg = 'a'.repeat(300);
    const longAsk = fetch(`${proxy.env().AIO_CRED_PROXY}/forward/127.0.0.1:${targetPort}/ask/${longSeg}`);
    await vi.waitFor(() => expect(proxy.openRequests()).toHaveLength(1));
    const longOpened = proxy.openRequests()[0]!;
    expect(longOpened.title.length).toBeLessThan(350);
    expect(longOpened.inputPreview).not.toContain('a'.repeat(270));
    proxy.resolveApproval(longOpened.requestId, { kind: 'deny', message: 'no' });
    expect((await longAsk).status).toBe(403);

    // Concurrent close() during start() rejects start() cleanly and leaks no activeProxyPorts
    const raceProxy = new CredentialProxy({
      store,
      config: { rules: [{ host: '127.0.0.1', port: targetPort, upstream: 'http', secret: 'life_tok' }] },
    });
    const startP = raceProxy.start();
    const closeP = raceProxy.close();
    await expect(startP).rejects.toThrow(/closed/i);
    await closeP;
    expect(raceProxy.port).toBe(0);
  });

  it('wrapSessionWithCredProxy supports defaultProfile, prepareRespond guard, and disposal completion/error handling #CP-1', async () => {
    const store = new SecretStore(join(tmp(), 'secrets'));
    store.set('w2_tok', 'w2_secret');
    const target = await startTestHttpServer();
    cleanups.push(target.close);

    const proxy = new CredentialProxy({
      store,
      config: {
        rules: [
          {
            id: 'w2-rule',
            host: '127.0.0.1',
            port: target.port,
            upstream: 'http',
            secret: 'w2_tok',
            approval: 'ask',
            profiles: ['bypass'],
          },
        ],
      },
    });
    await proxy.start();
    cleanups.push(() => proxy.close());

    const innerPrepared: string[] = [];
    const innerEventEmitter = new EventEmitter();
    let disposeFinished = false;
    let releaseDispose: (() => void) | undefined;
    const ownAdapter: Pick<HarnessAdapter, 'dispose'> = {
      dispose: () =>
        new Promise<void>((resolve) => {
          releaseDispose = () => {
            disposeFinished = true;
            resolve();
          };
        }),
    };

    const innerEvents: AsyncIterable<HarnessEvent> = {
      async *[Symbol.asyncIterator]() {
        let wake: (() => void) | undefined;
        let done = false;
        innerEventEmitter.on('end', () => {
          done = true;
          wake?.();
        });
        while (!done) {
          await new Promise<void>((r) => {
            wake = r;
          });
          wake = undefined;
        }
      },
    };

    const innerSession: HarnessSession = {
      nativeId: () => 'native-2',
      startTurn: async () => {},
      steer: async () => 'steered',
      interrupt: async () => {},
      respond: async () => {},
      prepareRespond: (requestId) => {
        innerPrepared.push(requestId);
      },
      events: innerEvents,
      close: async () => {
        innerEventEmitter.emit('end');
      },
    };

    const wrapped = wrapSessionWithCredProxy(innerSession, proxy, ownAdapter, 'bypass');
    const collected: HarnessEvent[] = [];
    const drainPromise = (async () => {
      for await (const ev of wrapped.events) {
        collected.push(ev);
      }
    })();

    // startTurn without explicit run falls back to defaultProfile ('bypass')
    await wrapped.startTurn('turn-default', []);
    const req = fetch(`${proxy.env().AIO_CRED_PROXY}/forward/127.0.0.1:${target.port}/ok`);
    await vi.waitFor(() => expect(collected.some((e) => e.body.t === 'request.opened')).toBe(true));
    const opened = collected.find((e) => e.body.t === 'request.opened')!;
    if (opened.body.t !== 'request.opened') throw new Error('expected request.opened');

    // prepareRespond skips proxy-owned requestId and forwards non-proxy requestId
    wrapped.prepareRespond!(opened.body.requestId, { kind: 'allow_once' });
    wrapped.prepareRespond!('harness-req-2', { kind: 'allow_once' });
    expect(innerPrepared).toEqual(['harness-req-2']);

    await wrapped.respond(opened.body.requestId, { kind: 'allow_once' });
    expect((await req).status).toBe(200);

    // close() must wait for ownAdapter.dispose() even when inner.events triggers disposeAll() first
    const closePromise = wrapped.close('done');
    await vi.waitFor(() => expect(releaseDispose).toBeDefined());
    expect(disposeFinished).toBe(false);
    releaseDispose!();
    await closePromise;
    await drainPromise;
    expect(disposeFinished).toBe(true);

    // Error thrown by ownAdapter.dispose() finishes wrapped.events with rejection instead of hanging
    const proxy2 = new CredentialProxy({
      store,
      config: { rules: [{ host: '127.0.0.1', port: target.port, upstream: 'http', secret: 'w2_tok' }] },
    });
    await proxy2.start();
    cleanups.push(() => proxy2.close());
    const errSession: HarnessSession = {
      nativeId: () => 'native-err',
      startTurn: async () => {},
      steer: async () => 'steered',
      interrupt: async () => {},
      respond: async () => {},
      events: {
        async *[Symbol.asyncIterator]() {
          // ends immediately
        },
      },
      close: async () => {},
    };
    const wrappedErr = wrapSessionWithCredProxy(errSession, proxy2, {
      async dispose() {
        throw new Error('dispose_boom');
      },
    });
    const iter = wrappedErr.events[Symbol.asyncIterator]();
    await expect(iter.next()).rejects.toThrow('dispose_boom');
    await iter.return?.();
  });
});

// Touch DEFAULT_MAX_REQUEST_BYTES so export is verified at runtime too.
expect(DEFAULT_MAX_REQUEST_BYTES).toBe(10_485_760);
