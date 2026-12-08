import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { request as httpRequest } from 'node:http';
import { connect } from 'node:net';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { Type } from '@sinclair/typebox';
import {
  ADMIN_WS_BEARER_PREFIX,
  ADMIN_WS_SUBPROTOCOL,
  PROTOCOL_VERSION,
  type HarnessAdapter,
  type ModuleManifest,
} from '@agents-io/protocol';
import {
  ConfigError,
  HttpMux,
  ModuleRegistry,
  consoleUrlPath,
  type GatewayOptions,
} from '@agents-io/kernel';
import { FakeHarness } from '@agents-io/testkit';
import { builtinModules } from '../src/bundle.js';
import { main } from '../src/cli.js';
import { Gateway, loadConfig, resolveConfig } from '../src/defaults.js';
import { Tenants } from '../src/tenants.js';
import { cleanups, tmp } from './helpers.js';

const REMOTE_HARNESS = { main: { use: 'remote', machine: 'laptop', target: 'claude-code' } };
const write = (path: string, v: unknown) => writeFileSync(path, typeof v === 'string' ? v : JSON.stringify(v, null, 2) + '\n', { mode: 0o600 });

interface MultiTenantConsoleHost {
  dir: string;
  configPath: string;
  gw: Gateway;
  tenants: Tenants;
  alice: Gateway;
  bob: Gateway;
  muxUrl: string;
}

async function startMultiTenantConsoleHost(o: {
  tenantsConsole?: Record<string, unknown> | false;
  hostConsole?: Record<string, unknown>;
  aliceExtra?: Record<string, unknown>;
  bobExtra?: Record<string, unknown>;
} = {}): Promise<MultiTenantConsoleHost> {
  const dir = tmp('aio-tcon-');
  const configPath = join(dir, 'aio.config.json');
  const tenantsSection: Record<string, unknown> = {};
  if (o.tenantsConsole !== false) {
    tenantsSection.console = o.tenantsConsole ?? {
      port: 0,
      uiUrl: 'https://public.example.test',
      allowedHosts: ['public.example.test'],
    };
  }
  write(configPath, {
    dataDir: dir,
    harnesses: REMOTE_HARNESS,
    console: o.hostConsole ?? { port: 0 },
    tenants: tenantsSection,
  });
  write(join(dir, '.env.live'), '');
  for (const [name, extra] of [
    ['alice', o.aliceExtra],
    ['bob', o.bobExtra],
  ] as const) {
    mkdirSync(join(dir, 'tenants', name), { recursive: true, mode: 0o700 });
    write(join(dir, 'tenants', name, 'aio.config.json'), {
      dataDir: '.',
      harnesses: REMOTE_HARNESS,
      ...extra,
    });
    write(join(dir, 'tenants', name, '.env.live'), '');
  }
  const tenants = new Tenants({
    configPath,
    print: () => undefined,
    start: (g: GatewayOptions) => Gateway.start({ ...g, harness: new FakeHarness() as HarnessAdapter }),
  });
  const config = loadConfig({ path: configPath, cwd: dir });
  await tenants.startListeners(config);
  const http = tenants.httpFor('', true);
  const gw = await Gateway.start({
    config,
    harness: new FakeHarness() as HarnessAdapter,
    console: config.console.enabled,
    claimAccounts: tenants.claimFor(''),
    tenantFrames: tenants,
    ...(http ? { http } : {}),
    logger: () => undefined,
  });
  cleanups.push(async () => {
    await Promise.all([tenants.stopAll(), gw.stop()]);
    await tenants.closeListeners();
  });
  await tenants.attach(gw);
  const alice = tenants.gateway('alice')!;
  const bob = tenants.gateway('bob')!;
  const muxUrl = alice.console ? new URL(alice.console.url).origin : '';
  return { dir, configPath, gw, tenants, alice, bob, muxUrl };
}

function rawHttp(
  port: number,
  method: string,
  path: string,
  headers: Record<string, string> = {},
  body?: string,
): Promise<{ status: number; headers: Record<string, string | string[] | undefined>; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        host: '127.0.0.1',
        port,
        path,
        method,
        headers: {
          Host: `127.0.0.1:${port}`,
          ...headers,
          ...(body !== undefined ? { 'Content-Length': String(Buffer.byteLength(body)) } : {}),
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(c));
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
    if (body !== undefined) req.write(body);
    req.end();
  });
}

function rawPathStatus(port: number, method: string, rawPath: string): Promise<{ status: number; location?: string }> {
  return new Promise((resolve, reject) => {
    const s = connect(port, '127.0.0.1', () => {
      s.write(`${method} ${rawPath} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: close\r\n\r\n`);
    });
    const chunks: Buffer[] = [];
    s.on('data', (d) => chunks.push(d));
    s.on('end', () => {
      const text = Buffer.concat(chunks).toString('utf8');
      const head = text.split('\r\n\r\n')[0] ?? '';
      const lines = head.split('\r\n');
      const status = Number((/^HTTP\/1\.1 (\d+)/.exec(lines[0] ?? '') ?? [])[1] ?? 0);
      const locLine = lines.find((l) => l.toLowerCase().startsWith('location:'));
      const location = locLine ? locLine.slice(locLine.indexOf(':') + 1).trim() : undefined;
      resolve({ status, ...(location ? { location } : {}) });
    });
    s.on('error', reject);
  });
}

function rawUpgradeStatus(port: number, rawPath: string, headers: Record<string, string> = {}): Promise<string> {
  return new Promise((resolve, reject) => {
    const extra = Object.entries(headers)
      .map(([k, v]) => `${k}: ${v}\r\n`)
      .join('');
    const s = connect(port, '127.0.0.1', () => {
      s.write(
        `GET ${rawPath} HTTP/1.1\r\nHost: 127.0.0.1:${port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n` +
          `Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n` +
          `Sec-WebSocket-Protocol: ${ADMIN_WS_SUBPROTOCOL}\r\n${extra}\r\n`,
      );
    });
    s.once('data', (d) => {
      resolve(String(d).split('\r\n')[0]!);
      s.destroy();
    });
    s.on('error', reject);
  });
}

function openWs(url: string, protocols: string[], headers?: Record<string, string>): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url, protocols, headers ? { headers } : undefined);
    ws.once('open', () => resolve(ws));
    ws.once('error', reject);
    ws.once('unexpected-response', (_req, res) => {
      res.resume();
      reject(new Error(`unexpected HTTP ${res.statusCode}`));
    });
  });
}

describe('tenants.console schema and TN-3 / SE-3', () => {
  it('validates tenants.console with SE-3 loopback rules while leaving host console untouched and refusing tenant console keys #SE-3 #TN-3', () => {
    const dir = tmp('aio-tcon-cfg-');
    const base = { env: {}, baseDir: dir, cwd: dir };
    const ok = resolveConfig({ tenants: { console: {} } }, base);
    expect(ok.tenants?.console).toMatchObject({
      enabled: true,
      host: '127.0.0.1',
      allowRemote: false,
      allowedHosts: [],
      origins: [],
    });
    expect(ok.console).toMatchObject({ enabled: true, host: '127.0.0.1', port: 7464, allowRemote: false });

    expect(() => resolveConfig({ tenants: { console: { host: '0.0.0.0' } } }, base)).toThrow(ConfigError);
    expect(() => resolveConfig({ tenants: { console: { host: '0.0.0.0' } } }, base)).toThrow(/tenants\.console\.host.*not a loopback/);
    expect(() => resolveConfig({ tenants: { console: { host: '0.0.0.0', allowRemote: true } } }, base)).toThrow(/tenants\.console\.allowedHosts/);
    expect(() => resolveConfig({ tenants: { console: { origins: ['https://ui.example/bad'] } } }, base)).toThrow(/tenants\.console\.origins/);
    expect(() => resolveConfig({ tenants: { console: { uiUrl: 'ftp://bad' } } }, base)).toThrow(/tenants\.console\.uiUrl/);
    expect(resolveConfig({ tenants: { console: { host: '0.0.0.0', allowRemote: true, allowedHosts: ['console.example.test'] } } }, base).tenants?.console?.host).toBe('0.0.0.0');

    // Non-local tenant still refuses its own `console` key (TN-3).
    expect(() => resolveConfig({ harnesses: REMOTE_HARNESS, console: { port: 0 } }, { env: {}, baseDir: join(dir, 'tenants', 'alice'), tenant: { name: 'alice', local: false } })).toThrow(/console:.*TN-3/);
  });

  it('does not bind a standalone console listener for non-local tenants when tenants.console is absent #TN-3', async () => {
    const h = await startMultiTenantConsoleHost({ tenantsConsole: false });
    expect(h.gw.console).toBeDefined();
    expect(h.gw.console!.url).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(h.alice.console).toBeUndefined();
    expect(h.bob.console).toBeUndefined();
    expect(existsSync(consoleUrlPath(h.alice.config.socketPath))).toBe(false);

    // Even if Gateway.start is invoked directly with console: true on a non-local tenant without console mux, zero ports bind.
    const tDir = tmp('aio-tcon-nofallback-');
    const cfgPath = join(tDir, 'aio.config.json');
    write(cfgPath, { dataDir: '.', harnesses: REMOTE_HARNESS });
    write(join(tDir, '.env.live'), '');
    const tCfg = loadConfig({ path: cfgPath, tenant: { name: 'carol', local: false } });
    const closedMux = new HttpMux({ surface: 'console', host: '127.0.0.1', port: 0 });
    const gw = await Gateway.start({
      config: tCfg,
      harness: new FakeHarness() as HarnessAdapter,
      console: true,
      tenantConsole: h.gw.config.console,
      http: { nonLocal: true, mount: () => (closedMux.isListening() ? undefined : undefined) },
      logger: () => undefined,
    });
    cleanups.push(() => gw.stop());
    expect(gw.console).toBeUndefined();

    // Even when nonLocal is false (e.g. tenants.local with an unmounted console mux), ConsoleServer never falls back to binding tenants.console port.
    const localDir = tmp('aio-tcon-localnofb-');
    const localCfgPath = join(localDir, 'aio.config.json');
    write(localCfgPath, { dataDir: '.', harnesses: REMOTE_HARNESS });
    write(join(localDir, '.env.live'), '');
    const localCfg = loadConfig({ path: localCfgPath, tenant: { name: 'carol', local: true } });
    const localGw = await Gateway.start({
      config: localCfg,
      harness: new FakeHarness() as HarnessAdapter,
      console: true,
      tenantConsole: { ...h.gw.config.console, port: 0 },
      http: { nonLocal: false, mount: () => undefined },
      logger: () => undefined,
    });
    cleanups.push(() => localGw.stop());
    expect(localGw.console).toBeUndefined();
  });

  it('gives tenantSafe feature module admin routes only the tenant env file, never host process.env #TN-3', async () => {
    const secretKey = 'AIO_PART2_TEST_HOST_SECRET';
    const prev = process.env[secretKey];
    process.env[secretKey] = 'operator-only-secret';
    try {
      const tDir = tmp('aio-tcon-fenv-');
      const cfgPath = join(tDir, 'aio.config.json');
      write(cfgPath, { dataDir: '.', harnesses: REMOTE_HARNESS });
      write(join(tDir, '.env.live'), 'TENANT_FEATURE_TOKEN=tenant-only\n');
      let seenEnv: Record<string, string | undefined> | undefined;
      const featureMod: ModuleManifest<object> = {
        id: 'test-feature',
        kind: 'feature',
        tenantSafe: true,
        config: { section: 'testFeature', schema: {}, defaultEnabled: true, resolve: () => ({}) },
        admin: {
          routes: [
            {
              method: 'GET',
              path: '/api/test-feature/env',
              status: 200,
              response: Type.Object({ hasHostSecret: Type.Boolean(), tenantToken: Type.Optional(Type.String()) }),
              handle: (_req, ctx) => {
                seenEnv = { ...ctx.env };
                return {
                  status: 200,
                  body: {
                    hasHostSecret: ctx.env[secretKey] !== undefined,
                    ...(ctx.env.TENANT_FEATURE_TOKEN !== undefined ? { tenantToken: ctx.env.TENANT_FEATURE_TOKEN } : {}),
                  },
                };
              },
            },
          ],
        },
        setup: () => ({}),
      };
      const mux = new HttpMux({ surface: 'console', host: '127.0.0.1', port: 0 });
      const addr = await mux.start();
      cleanups.push(() => mux.close());
      const moduleRegistry = new ModuleRegistry([...builtinModules.modules, featureMod]);
      const cfg = loadConfig({ path: cfgPath, tenant: { name: 'carol', local: false }, moduleRegistry });
      const gw = await Gateway.start({
        config: cfg,
        moduleRegistry,
        harness: new FakeHarness() as HarnessAdapter,
        console: true,
        tenantConsole: { ...resolveConfig({}, { env: {}, baseDir: tDir, cwd: tDir }).console, port: addr.port },
        http: { nonLocal: true, mount: (surface, subPath, handler) => (surface === 'console' ? mux.mount('carol', subPath, handler) : undefined) },
        logger: () => undefined,
      });
      cleanups.push(() => gw.stop());

      const r = await rawHttp(addr.port, 'GET', '/t/carol/api/test-feature/env', { Authorization: `Bearer ${gw.token}` });
      expect(r.status).toBe(200);
      expect(JSON.parse(r.body)).toEqual({ hasHostSecret: false, tenantToken: 'tenant-only' });
      expect(seenEnv?.[secretKey]).toBeUndefined();
      expect(seenEnv?.TENANT_FEATURE_TOKEN).toBe('tenant-only');
    } finally {
      if (prev === undefined) delete process.env[secretKey];
      else process.env[secretKey] = prev;
    }
  });
});

describe('tenants.console shared HttpMux routing, TN-2 isolation, and lifecycle', () => {
  it('mounts tenants under /t/<name>/, keeps default loopback untouched, redirects /t/<name>, and serves relative HTML #TN-2 #SE-3', async () => {
    const h = await startMultiTenantConsoleHost();
    const muxPort = Number(new URL(h.muxUrl).port);

    // Default console stays on its own SE-3 loopback listener, completely separate from tenants.console.
    expect(h.gw.console).toBeDefined();
    const defaultPort = Number(new URL(h.gw.console!.url).port);
    expect(defaultPort).not.toBe(muxPort);

    // Root `/` on tenants.console is 404 (never shares default's Path=/ cookie), `/t/unknown` is 404.
    expect((await rawPathStatus(muxPort, 'GET', '/')).status).toBe(404);
    expect((await rawPathStatus(muxPort, 'GET', '/t/unknown')).status).toBe(404);
    expect((await rawPathStatus(muxPort, 'GET', '/t/unknown/')).status).toBe(404);

    // `/t/alice` redirects 308 -> `/t/alice/` (preserving query string).
    expect(await rawPathStatus(muxPort, 'GET', '/t/alice')).toEqual({ status: 308, location: '/t/alice/' });
    expect(await rawPathStatus(muxPort, 'GET', '/t/alice?x=1')).toEqual({ status: 308, location: '/t/alice/?x=1' });

    // `GET /t/alice/` returns 200 HTML using relative `fetch('api/login')` / `fetch('api/status')` (no hardcoded `/api/`).
    const landing = await rawHttp(muxPort, 'GET', '/t/alice/');
    expect(landing.status).toBe(200);
    expect(landing.body).toContain("fetch('api/login'");
    expect(landing.body).toContain("fetch('api/status'");
    expect(landing.body).not.toContain("fetch('/api/");

    // `originKind` accepts `https:` origin matching `Host` behind TLS termination, and rejects foreign Host / Origin.
    const behindTls = await rawHttp(muxPort, 'GET', '/t/alice/api/status', {
      Host: 'public.example.test',
      Origin: 'https://public.example.test',
      Authorization: `Bearer ${h.alice.token}`,
    });
    expect(behindTls.status).toBe(200);

    expect((await rawHttp(muxPort, 'GET', '/t/alice/api/status', { Host: 'evil.example', Authorization: `Bearer ${h.alice.token}` })).status).toBe(403);
    expect(
      (
        await rawHttp(muxPort, 'GET', '/t/alice/api/status', {
          Host: 'public.example.test',
          Origin: 'https://evil.example',
          Authorization: `Bearer ${h.alice.token}`,
        })
      ).status,
    ).toBe(403);
    // Malformed Origin with path/userinfo must not classify as 'self'.
    expect(
      (
        await rawHttp(muxPort, 'GET', '/t/alice/api/status', {
          Host: 'public.example.test',
          Origin: 'https://public.example.test/x',
          Authorization: `Bearer ${h.alice.token}`,
        })
      ).status,
    ).toBe(403);
    expect(
      await rawUpgradeStatus(muxPort, '/t/alice/ws', {
        Host: 'public.example.test',
        Origin: 'https://evil.example',
        Authorization: `Bearer ${h.alice.token}`,
      }),
    ).toMatch(/^HTTP\/1\.1 403 /);

    // Exact subPath matching: extra path prefix does not match `/api/status` or `/ws`.
    expect((await rawHttp(muxPort, 'GET', '/t/alice/prefix/api/status', { Authorization: `Bearer ${h.alice.token}` })).status).toBe(404);
    expect(await rawUpgradeStatus(muxPort, '/t/alice/prefix/ws', { Authorization: `Bearer ${h.alice.token}` })).toMatch(/^HTTP\/1\.1 404 /);
  });

  it('rejects cross-tenant host tokens, backend keys, session cookies, login tokens, console-proof, and traversal paths #TN-2 #PB-1', async () => {
    const h = await startMultiTenantConsoleHost({
      aliceExtra: { backends: { be1: { routes: [] } } },
      bobExtra: { backends: { be1: { routes: [] } } },
    });
    const muxPort = Number(new URL(h.muxUrl).port);

    // Per-kernel random cookie names.
    expect(h.alice.console!.cookieName).toMatch(/^aio_console_[0-9a-f]{16}$/);
    expect(h.bob.console!.cookieName).toMatch(/^aio_console_[0-9a-f]{16}$/);
    expect(h.alice.console!.cookieName).not.toBe(h.bob.console!.cookieName);
    expect(h.alice.console!.cookieName).not.toBe(h.gw.console!.cookieName);

    // 1. Alice's host token rejected on Bob's API and WS.
    expect((await rawHttp(muxPort, 'GET', '/t/bob/api/status', { Authorization: `Bearer ${h.alice.token}` })).status).toBe(401);
    expect((await rawHttp(muxPort, 'POST', '/t/bob/api/login-link', { Authorization: `Bearer ${h.alice.token}`, 'Content-Type': 'application/json' }, '{}')).status).toBe(401);
    expect(await rawUpgradeStatus(muxPort, '/t/bob/ws', { Authorization: `Bearer ${h.alice.token}` })).toMatch(/^HTTP\/1\.1 401 /);

    // 2. Backend key: Alice's backend key rejected on `/t/bob/ws`, succeeds on `/t/alice/ws` and exchanges frames with Alice only.
    const issued = h.alice.backendKey('be1', 'issue', 'readwrite');
    expect(issued.ok).toBe(true);
    if (!issued.ok) throw new Error('issue failed');
    const aliceBackendToken = (issued.value as { key: string }).key;
    expect(aliceBackendToken).toMatch(/^aiob_/);
    expect(await rawUpgradeStatus(muxPort, '/t/bob/ws', { Authorization: `Bearer ${aliceBackendToken}` })).toMatch(/^HTTP\/1\.1 401 /);

    const ws = await openWs(`${h.alice.console!.url.replace(/^http/, 'ws')}/ws`, [ADMIN_WS_SUBPROTOCOL, ADMIN_WS_BEARER_PREFIX + aliceBackendToken]);
    cleanups.push(() => ws.terminate());
    const reply = await new Promise<Record<string, unknown>>((resolve, reject) => {
      ws.once('message', (d) => resolve(JSON.parse(d.toString())));
      ws.once('error', reject);
      ws.send(JSON.stringify({ v: PROTOCOL_VERSION, type: 'host.hello', id: 'h1', token: aliceBackendToken, name: 'be1', consumer: 'be1' }));
    });
    expect(reply).toMatchObject({ type: 'result', id: 'h1', ok: true, value: { backend: { id: 'be1', access: 'readwrite' } } });
    expect(h.alice.backendsList().backends).toMatchObject([{ id: 'be1', connections: 1 }]);
    expect(h.bob.backendsList().backends).toMatchObject([{ id: 'be1', connections: 0 }]);

    // 3. Login link + session cookie (`Path=/t/alice/`, `Secure` for `https:` uiUrl) rejected on `/t/bob/*`.
    const linkRes = await rawHttp(muxPort, 'POST', '/t/alice/api/login-link', { Authorization: `Bearer ${h.alice.token}`, 'Content-Type': 'application/json' }, '{}');
    expect(linkRes.status).toBe(200);
    const linkBody = JSON.parse(linkRes.body) as { url: string; consoleUrl: string };
    expect(linkBody.url).toMatch(/^https:\/\/public\.example\.test\/t\/alice\/#login=[\w-]+$/);
    expect(linkBody.consoleUrl).toBe(`http://127.0.0.1:${muxPort}/t/alice`);
    const aliceLoginToken = linkBody.url.split('#login=')[1]!;

    // Alice's login token replayed to Bob's `/api/login` -> 401 (and does not consume Alice's token).
    const crossLogin = await rawHttp(
      muxPort,
      'POST',
      '/t/bob/api/login',
      { Host: 'public.example.test', 'Content-Type': 'application/json' },
      JSON.stringify({ loginToken: aliceLoginToken }),
    );
    expect(crossLogin.status).toBe(401);

    // Alice exchanges her login token on `/t/alice/api/login` -> gets `Path=/t/alice/` + `Secure` cookie.
    const aliceLogin = await rawHttp(
      muxPort,
      'POST',
      '/t/alice/api/login',
      { Host: 'public.example.test', 'Content-Type': 'application/json' },
      JSON.stringify({ loginToken: aliceLoginToken }),
    );
    expect(aliceLogin.status).toBe(200);
    const setCookie = String(aliceLogin.headers['set-cookie']);
    const loginBody = JSON.parse(aliceLogin.body) as { token: string };
    expect(setCookie).toMatch(new RegExp(`^${h.alice.console!.cookieName}=${loginBody.token}; HttpOnly; SameSite=Strict; Path=/t/alice/; Max-Age=\\d+; Secure$`));

    // Alice's cookie works on Alice and fails 401 on Bob (under either Alice's or Bob's cookieName) and default.
    expect((await rawHttp(muxPort, 'GET', '/t/alice/api/status', { Host: 'public.example.test', Cookie: `${h.alice.console!.cookieName}=${loginBody.token}` })).status).toBe(200);
    expect((await rawHttp(muxPort, 'GET', '/t/bob/api/status', { Host: 'public.example.test', Cookie: `${h.alice.console!.cookieName}=${loginBody.token}` })).status).toBe(401);
    expect((await rawHttp(muxPort, 'GET', '/t/bob/api/status', { Host: 'public.example.test', Cookie: `${h.bob.console!.cookieName}=${loginBody.token}` })).status).toBe(401);
    const defaultPort = Number(new URL(h.gw.console!.url).port);
    expect((await rawHttp(defaultPort, 'GET', '/api/status', { Cookie: `${h.alice.console!.cookieName}=${loginBody.token}` })).status).toBe(401);

    // 4. `POST /t/bob/api/console-proof` returns Bob's HMAC; fails Alice's `console-link` verification without sending Alice's token.
    const savedAliceConsoleUrl = readFileSync(consoleUrlPath(h.alice.config.socketPath), 'utf8');
    writeFileSync(consoleUrlPath(h.alice.config.socketPath), `http://127.0.0.1:${muxPort}/t/bob\n`, { mode: 0o600 });
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    try {
      await expect(main(['--config', h.configPath, '--tenant', 'alice', 'console-link'])).rejects.toThrow(/not this daemon's console; the host token was not sent/);
    } finally {
      errSpy.mockRestore();
      logSpy.mockRestore();
      writeFileSync(consoleUrlPath(h.alice.config.socketPath), savedAliceConsoleUrl, { mode: 0o600 });
    }

    // 5. Path traversal and encoded-separator / `/t/default` attacks rejected 400/404.
    for (const bad of ['/t/alice/../bob/ws', '/t/alice/../../ws', '/t/%61lice/ws', '/t/default/ws', '/t/alice/%2e%2e/bob/api/status']) {
      expect((await rawPathStatus(muxPort, 'GET', bad)).status).toBeOneOf([400, 404]);
      expect(await rawUpgradeStatus(muxPort, bad, { Authorization: `Bearer ${h.alice.token}` })).toMatch(/^HTTP\/1\.1 (400|404) /);
    }

    // 6. TN-3: `PUT /t/alice/api/config` still refuses adding `console` to Alice's non-local config.
    const cfgDoc = JSON.parse((await rawHttp(muxPort, 'GET', '/t/alice/api/config', { Authorization: `Bearer ${h.alice.token}` })).body) as { config: Record<string, unknown>; revision: string };
    const putBad = await rawHttp(
      muxPort,
      'PUT',
      '/t/alice/api/config',
      { Authorization: `Bearer ${h.alice.token}`, 'Content-Type': 'application/json' },
      JSON.stringify({ config: { ...cfgDoc.config, console: { port: 9999 } }, ifRevision: cfgDoc.revision }),
    );
    expect(putBad.status).toBe(422);
    expect(putBad.body).toContain('TN-3');
  });

  it('aio --tenant alice console-link uses localUrl from <socket>.console without hairpinning public uiUrl #TN-2', async () => {
    // public.example.test does NOT resolve; CLI talks only to 127.0.0.1:<port>/t/alice from <socket>.console.
    const h = await startMultiTenantConsoleHost();
    const muxPort = Number(new URL(h.muxUrl).port);
    const consoleFile = consoleUrlPath(h.alice.config.socketPath);
    expect(readFileSync(consoleFile, 'utf8').trim()).toBe(`http://127.0.0.1:${muxPort}/t/alice`);

    const printed: string[] = [];
    const logSpy = vi.spyOn(console, 'log').mockImplementation((...args) => printed.push(args.join(' ')));
    const errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      expect(await main(['--config', h.configPath, '--tenant', 'alice', 'console-link'])).toBe(0);
    } finally {
      logSpy.mockRestore();
      errSpy.mockRestore();
    }
    expect(printed).toHaveLength(1);
    expect(printed[0]).toMatch(/^https:\/\/public\.example\.test\/t\/alice\/#login=[\w-]+$/);
    const token = printed[0]!.split('#login=')[1]!;
    const login = await rawHttp(muxPort, 'POST', '/t/alice/api/login', { Host: 'public.example.test', 'Content-Type': 'application/json' }, JSON.stringify({ loginToken: token }));
    expect(login.status).toBe(200);
  });

  it('tenant.stop unmounts alice (503) and closes alice WS without stopping bob or shared mux; closeListeners tears down mux #TN-2', async () => {
    const h = await startMultiTenantConsoleHost();
    const muxPort = Number(new URL(h.muxUrl).port);

    const wsAlice = await openWs(`${h.alice.console!.url.replace(/^http/, 'ws')}/ws`, [ADMIN_WS_SUBPROTOCOL, ADMIN_WS_BEARER_PREFIX + h.alice.token]);
    const wsBob = await openWs(`${h.bob.console!.url.replace(/^http/, 'ws')}/ws`, [ADMIN_WS_SUBPROTOCOL, ADMIN_WS_BEARER_PREFIX + h.bob.token]);
    cleanups.push(() => wsAlice.terminate(), () => wsBob.terminate());

    const aliceClosed = new Promise<number>((resolve) => wsAlice.once('close', (code) => resolve(code)));
    await h.tenants.stop('alice');
    expect(await aliceClosed).toBe(1001);
    expect(existsSync(consoleUrlPath(h.alice.config.socketPath))).toBe(false);

    // Alice returns 503 (even on bare `/t/alice`, no 308 redirect for stopped tenant).
    expect((await rawPathStatus(muxPort, 'GET', '/t/alice')).status).toBe(503);
    expect((await rawPathStatus(muxPort, 'GET', '/t/alice/')).status).toBe(503);
    expect(await rawUpgradeStatus(muxPort, '/t/alice/ws', { Authorization: `Bearer ${h.alice.token}` })).toMatch(/^HTTP\/1\.1 503 /);

    // Bob's WS and HTTP remain completely live!
    expect(wsBob.readyState).toBe(WebSocket.OPEN);
    expect((await rawHttp(muxPort, 'GET', '/t/bob/api/status', { Authorization: `Bearer ${h.bob.token}` })).status).toBe(200);
    // Default's SE-3 loopback console remains live!
    expect((await fetch(`${h.gw.console!.url}/api/status`, { headers: { Authorization: `Bearer ${h.gw.token}` } })).status).toBe(200);

    // Stop remaining kernels with handover: sends 1012 on bob's WS and keeps shared mux answering 503 until closeListeners().
    const bobHandoverClosed = new Promise<number>((resolve) => wsBob.once('close', (code) => resolve(code)));
    await Promise.all([h.tenants.stopAll({ handover: true }), h.gw.stop({ handover: true })]);
    expect(await bobHandoverClosed).toBe(1012);
    expect((await rawPathStatus(muxPort, 'GET', '/t/bob')).status).toBe(503);
    expect((await rawPathStatus(muxPort, 'GET', '/t/bob/api/status')).status).toBe(503);

    // Removing alice transitions /t/alice from 503 back to 404.
    await h.tenants.remove('alice', false);
    expect((await rawPathStatus(muxPort, 'GET', '/t/alice')).status).toBe(404);
    expect((await rawPathStatus(muxPort, 'GET', '/t/alice/')).status).toBe(404);

    await h.tenants.closeListeners();
    await expect(rawHttp(muxPort, 'GET', '/t/bob/api/status')).rejects.toThrow();
  });

  it('marks tenant stopped on mux before gw.stop() drain so unmount switches atomically to 503 #TN-2', async () => {
    const h = await startMultiTenantConsoleHost();
    const muxPort = Number(new URL(h.muxUrl).port);

    // Hold a long-running gateway stop hook (watch/outbox/slow channel) or probe immediately while stop() runs.
    let midStopStatus: number | undefined;
    const origStop = h.alice.stop.bind(h.alice);
    let releaseSlowStop!: () => void;
    const slowStop = new Promise<void>((r) => (releaseSlowStop = r));
    vi.spyOn(h.alice, 'stop').mockImplementationOnce(async (opts) => {
      const res = await origStop(opts);
      // Console has already unmounted inside origStop; before stopKernel finishes, mux must answer 503 (never 404).
      midStopStatus = (await rawPathStatus(muxPort, 'GET', '/t/alice')).status;
      await slowStop;
      return res;
    });

    const stopPromise = h.tenants.stop('alice');
    await vi.waitFor(() => expect(midStopStatus).toBeDefined());
    expect(midStopStatus).toBe(503);
    releaseSlowStop();
    await stopPromise;
  });

  it('enforces HttpMux rate limits on 401/403 and releases upgrade slots on refused WS upgrades #TN-2', async () => {
    const h = await startMultiTenantConsoleHost();
    const muxPort = Number(new URL(h.muxUrl).port);

    // 6 sequential failed WS upgrades (> MAX_UPGRADES_PER_ADDRESS = 4) must not exhaust upgrade slots;
    // instead, after 10 failures total, rate limiter answers 429.
    for (let i = 0; i < 6; i++) {
      expect(await rawUpgradeStatus(muxPort, '/t/alice/ws', { Authorization: 'Bearer wrong' })).toMatch(/^HTTP\/1\.1 401 /);
    }
    for (let i = 0; i < 4; i++) {
      expect((await rawHttp(muxPort, 'GET', '/t/bob/api/status', { Authorization: 'Bearer wrong' })).status).toBe(401);
    }
    // 11th request from same IP hits 429 across the shared mux (even with valid token!).
    expect((await rawHttp(muxPort, 'GET', '/t/alice/api/status', { Authorization: `Bearer ${h.alice.token}` })).status).toBe(429);
    expect(await rawUpgradeStatus(muxPort, '/t/alice/ws', { Authorization: `Bearer ${h.alice.token}` })).toMatch(/^HTTP\/1\.1 429 /);
  });
});
