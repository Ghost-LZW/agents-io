import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import WebSocket from 'ws';
import {
  EXEC_CLOSE,
  EXEC_SUBPROTOCOL,
  EXEC_VERSION,
  execInviteLink,
  parseExecInviteLink,
  type HarnessAdapter,
} from '@agents-io/protocol';
import { HttpMux, LocalClient, readTokenFile, tokenPath, type GatewayOptions } from '@agents-io/kernel';
import { FakeHarness } from '@agents-io/testkit';
import { ExecutorHost, ExecutorListener, LocalChild } from '@agents-io/harness-remote';
import { Gateway, loadConfig, resolveConfig } from '../src/defaults.js';
import { Tenants } from '../src/tenants.js';
import { cleanups, tmp, until } from './helpers.js';

const REMOTE_HARNESS = { main: { use: 'remote', machine: 'laptop', target: 'claude-code' } };
const write = (path: string, v: unknown) => writeFileSync(path, typeof v === 'string' ? v : JSON.stringify(v, null, 2) + '\n', { mode: 0o600 });

interface MultiTenantHost {
  dir: string;
  configPath: string;
  gw: Gateway;
  tenants: Tenants;
  client(socket: string): Promise<LocalClient>;
}

async function startMultiTenantHost(o: {
  raw?: Record<string, unknown>;
  tenants?: Record<string, Record<string, unknown>>;
} = {}): Promise<MultiTenantHost> {
  const dir = tmp('aio-mux-');
  const configPath = join(dir, 'aio.config.json');
  write(configPath, {
    dataDir: dir,
    harnesses: REMOTE_HARNESS,
    tenants: {},
    ...o.raw,
  });
  write(join(dir, '.env.live'), '');
  for (const [name, raw] of Object.entries(o.tenants ?? {})) {
    mkdirSync(join(dir, 'tenants', name), { recursive: true, mode: 0o700 });
    write(join(dir, 'tenants', name, 'aio.config.json'), {
      dataDir: '.',
      harnesses: REMOTE_HARNESS,
      ...raw,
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
  return {
    dir,
    configPath,
    gw,
    tenants,
    client: async (socket: string) => {
      const c = await LocalClient.connect(socket);
      await c.hello({ token: readTokenFile(tokenPath(socket)), name: 'test' });
      cleanups.push(() => c.close());
      return c;
    },
  };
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
          `Sec-WebSocket-Protocol: ${EXEC_SUBPROTOCOL}\r\n${extra}\r\n`,
      );
    });
    s.once('data', (d) => {
      resolve(String(d).split('\r\n')[0]!);
      s.destroy();
    });
    s.on('error', reject);
  });
}

function rawHttpStatus(port: number, method: string, rawPath: string): Promise<{ status: number; location?: string }> {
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

async function untilAsync<T>(get: () => Promise<T | undefined | false> | T | undefined | false, ms = 3000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await get();
    if (v !== undefined && v !== false) return v;
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
}

async function moduleCall<T = unknown>(socketPath: string, module: string, hello: Record<string, unknown>): Promise<T> {
  const c = await LocalClient.connect(socketPath);
  try {
    const r = await c.exchange({ type: 'module.connect', module, hello });
    if (!r.ok) throw new Error(r.error?.message ?? r.error?.code ?? 'module error');
    return r.value as T;
  } finally {
    await c.close();
  }
}

function loopbackUrl(u: string): string {
  const parsed = new URL(u);
  parsed.hostname = '127.0.0.1';
  return parsed.toString();
}

async function inviteJoinApprove(socketPath: string, machineName: string) {
  const inv = (await moduleCall(socketPath, 'executors', { op: 'invite', name: machineName })) as {
    link: string;
    machineId: string;
  };
  const parsed = parseExecInviteLink(inv.link)!;
  expect(parsed).toBeDefined();
  const nonce = `join_${machineName}_${'a'.repeat(22)}`.slice(0, 22);
  const bodyPayload = JSON.stringify({
    joinNonce: nonce,
    hostname: `${machineName}.local`,
    os: 'darwin',
    exec: { version: '0.1.0' },
    harnesses: ['claude-code'],
  });
  // First join posts and long-polls; wait until the join is recorded, then approve.
  const joinPromise = fetch(loopbackUrl(parsed.joinUrl), {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: bodyPayload,
  });
  await untilAsync(async () => {
    const list = (await moduleCall(socketPath, 'executors', { op: 'list' })) as Array<{ name: string; hostname?: string }>;
    return list.some((m) => m.name === machineName && Boolean(m.hostname));
  });
  await moduleCall(socketPath, 'executors', { op: 'approve', name: machineName });
  const resp = await joinPromise;
  const body = (await resp.json()) as { machineId: string; hostId: string; wsUrl: string; token: string };
  return { inv, parsed, status: resp.status, body: { ...body, wsUrl: loopbackUrl(body.wsUrl) } };
}

function connectExecWs(wsUrl: string, token: string): Promise<{ ws: WebSocket; frames: unknown[]; closed: Promise<{ code: number; reason: string }> }> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(wsUrl, [EXEC_SUBPROTOCOL], { headers: { authorization: `Bearer ${token}` } });
    const frames: unknown[] = [];
    const closed = new Promise<{ code: number; reason: string }>((res) => {
      ws.once('close', (code, reason) => res({ code, reason: reason.toString('utf8') }));
    });
    ws.on('message', (d) => frames.push(JSON.parse(String(d))));
    ws.once('open', () => resolve({ ws, frames, closed }));
    ws.once('error', reject);
  });
}

describe('Part 1: Shared HttpMux + executors & mailbox mounts + mux drain lifecycle', () => {
  it('shares one executors HttpMux and one mailbox HttpMux across default and multiple non-local tenants; cross-tenant credentials and headers are rejected #TN-1 #TN-2 #HX-1', async () => {
    const h = await startMultiTenantHost({
      raw: {
        executors: { listen: { host: '127.0.0.1', port: 0 } },
        channels: [{ type: 'mailbox', listen: { host: '127.0.0.1', port: 0 } }],
      },
      tenants: {
        alice: { executors: {} },
        bob: { executors: {} },
      },
    });
    const hostSock = h.gw.config.socketPath;
    const aliceSock = h.tenants.gateway('alice')!.config.socketPath;
    const bobSock = h.tenants.gateway('bob')!.config.socketPath;

    // 1. Executors: default (/), alice (/t/alice), bob (/t/bob) all share the single mux port.
    const defExec = await inviteJoinApprove(hostSock, 'box-def');
    const aliceExec = await inviteJoinApprove(aliceSock, 'box-alice');
    const bobExec = await inviteJoinApprove(bobSock, 'box-bob');
    const execUrl = new URL(defExec.body.wsUrl);
    const execPort = Number(execUrl.port);
    expect(new URL(aliceExec.body.wsUrl).port).toBe(String(execPort));
    expect(new URL(bobExec.body.wsUrl).port).toBe(String(execPort));
    expect(new URL(aliceExec.body.wsUrl).pathname).toBe('/t/alice/executor');
    expect(new URL(bobExec.body.wsUrl).pathname).toBe('/t/bob/executor');

    const wsDef = await connectExecWs(defExec.body.wsUrl, defExec.body.token);
    const wsAlice = await connectExecWs(aliceExec.body.wsUrl, aliceExec.body.token);
    const wsBob = await connectExecWs(bobExec.body.wsUrl, bobExec.body.token);
    cleanups.push(() => {
      wsDef.ws.terminate();
      wsAlice.ws.terminate();
      wsBob.ws.terminate();
    });
    await until(() => wsDef.frames.length >= 1 && wsAlice.frames.length >= 1 && wsBob.frames.length >= 1);
    expect((wsAlice.frames[0] as { t: string; hostId: string }).t).toBe('welcome');
    expect((wsAlice.frames[0] as { hostId: string }).hostId).not.toBe((wsBob.frames[0] as { hostId: string }).hostId);

    // Cross-tenant machine token -> 401 on another tenant's path or default.
    expect(await rawUpgradeStatus(execPort, '/t/bob/executor', { Authorization: `Bearer ${aliceExec.body.token}` })).toMatch(/^HTTP\/1\.1 401 /);
    expect(await rawUpgradeStatus(execPort, '/executor', { Authorization: `Bearer ${aliceExec.body.token}` })).toMatch(/^HTTP\/1\.1 401 /);
    expect(await rawUpgradeStatus(execPort, '/t/alice/executor', { Authorization: `Bearer ${defExec.body.token}` })).toMatch(/^HTTP\/1\.1 401 /);

    // X-Tenant / query param / body field NEVER select a tenant (TN-2).
    expect(
      await rawUpgradeStatus(execPort, '/t/bob/executor', {
        Authorization: `Bearer ${aliceExec.body.token}`,
        'X-Tenant': 'alice',
      }),
    ).toMatch(/^HTTP\/1\.1 401 /);
    expect(
      await rawUpgradeStatus(execPort, '/executor?tenant=alice', {
        Authorization: `Bearer ${aliceExec.body.token}`,
        'X-Tenant': 'alice',
      }),
    ).toMatch(/^HTTP\/1\.1 401 /);

    // Cross-tenant invite code -> 404.
    const crossJoin = await fetch(execInviteLink(`http://127.0.0.1:${execPort}/t/bob`, aliceExec.parsed.code), {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        joinNonce: 'cross_tenant_nonce_123',
        hostname: 'x',
        os: 'darwin',
        exec: { version: '0.1.0' },
        harnesses: [],
        tenant: 'alice',
      }),
    });
    expect(crossJoin.status).toBe(404);

    // 2. Mailbox: works over /t/<name>/mailbox/v1 and /mailbox/v1 on the SAME shared mux port!
    await moduleCall(aliceSock, 'mailbox', { op: 'name', name: 'Alice' });
    await moduleCall(bobSock, 'mailbox', { op: 'name', name: 'Bob' });
    const invA = (await moduleCall(aliceSock, 'mailbox', { op: 'invite' })) as { link: string; url: string };
    const invB = (await moduleCall(bobSock, 'mailbox', { op: 'invite' })) as { link: string; url: string };
    const mbUrlA = new URL(invA.link);
    const mbUrlB = new URL(invB.link);
    expect(mbUrlA.port).toBe(mbUrlB.port);
    expect(mbUrlA.pathname).toBe('/t/alice/mailbox/v1/join');
    expect(mbUrlB.pathname).toBe('/t/bob/mailbox/v1/join');

    // Default tenant also shares the same mailbox mux port.
    const invDef = (await moduleCall(hostSock, 'mailbox', { op: 'invite' })) as { link: string };
    expect(new URL(invDef.link).port).toBe(mbUrlA.port);
    expect(new URL(invDef.link).pathname).toBe('/mailbox/v1/join');

    // Pair Alice <-> Bob and deliver a letter over the shared mux.
    const joined = (await moduleCall(bobSock, 'mailbox', { op: 'join', link: invA.link })) as { request: string };
    await moduleCall(aliceSock, 'mailbox', { op: 'approve', request: joined.request, mode: 'draft' });
    await untilAsync(async () => {
      const pals = ((await moduleCall(bobSock, 'mailbox', { op: 'pals' })) as { pals: Array<{ state: string }> }).pals;
      return pals.some((p) => p.state === 'approved');
    });
    await moduleCall(bobSock, 'mailbox', {
      op: 'send',
      to: ['alice'],
      kind: 'ask',
      subject: 'Mux hello',
      body: 'Cross-tenant mailbox over shared HttpMux',
    });
    await untilAsync(async () => {
      const threads = ((await moduleCall(aliceSock, 'mailbox', { op: 'threads' })) as { threads: Array<{ subject: string }> }).threads;
      return threads.some((t) => t.subject === 'Mux hello');
    });

    // Cross-tenant mailbox pal token -> real pal token from Bob's store works on /t/alice, 401 on /t/bob and /.
    const mbPort = Number(mbUrlA.port);
    const bobTokens = JSON.parse(readFileSync(join(h.dir, 'tenants', 'bob', 'channels', 'mailbox.me', 'tokens.json'), 'utf8')) as Record<string, string>;
    const realBobTokenForAlice = bobTokens.alice;
    expect(realBobTokenForAlice).toMatch(/^mbx_/);

    const validPoll = await fetch(`http://127.0.0.1:${mbPort}/t/alice/mailbox/v1/poll?wait=0`, {
      headers: { authorization: `Bearer ${realBobTokenForAlice}` },
    });
    expect(validPoll.status).toBe(200);

    for (const crossUrl of [
      `http://127.0.0.1:${mbPort}/t/bob/mailbox/v1/events`,
      `http://127.0.0.1:${mbPort}/mailbox/v1/events`,
    ]) {
      const r = await fetch(crossUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${realBobTokenForAlice}` },
        body: JSON.stringify({ events: [] }),
      });
      expect(r.status).toBe(401);
    }
    const crossPoll = await fetch(`http://127.0.0.1:${mbPort}/t/bob/mailbox/v1/poll?wait=0`, {
      headers: { authorization: `Bearer ${realBobTokenForAlice}` },
    });
    expect(crossPoll.status).toBe(401);
  }, 20_000);

  it('rejects traversal, encoded separators, /t/default, unknown /t/nope with 400/404, stopped tenant with 503, and 308 redirects /t/<name> on console #TN-2', async () => {
    const h = await startMultiTenantHost({
      raw: {
        executors: { listen: { host: '127.0.0.1', port: 0 } },
        channels: [{ type: 'mailbox', listen: { host: '127.0.0.1', port: 0 } }],
      },
      tenants: {
        alice: { executors: {} },
        bob: { executors: {} },
        carol: {},
      },
    });
    const aliceSock = h.tenants.gateway('alice')!.config.socketPath;
    const invA = (await moduleCall(aliceSock, 'executors', { op: 'invite', name: 'm1' })) as { link: string };
    const execPort = Number(new URL(invA.link).port);
    const mbInvA = (await moduleCall(aliceSock, 'mailbox', { op: 'invite' })) as { link: string };
    const mbPort = Number(new URL(mbInvA.link).port);

    // Path traversal, encoded separators, leading //, malformed prefixes, /t/default, unknown tenant.
    for (const bad of [
      '//t/alice/executor',
      '/t/alice/../bob/executor',
      '/t/alice/../../executor',
      '/t/alice/%2e%2e/bob/executor',
      '/t/alice%2fbob/executor',
      '/t/alice\\bob/executor',
      '/t/%61lice/executor',
      '/t/default/executor',
      '/t',
      '/t/',
      '/t/nope/executor',
    ]) {
      expect((await rawHttpStatus(execPort, 'GET', bad)).status).toBeOneOf([400, 404]);
      expect(await rawUpgradeStatus(execPort, bad)).toMatch(/^HTTP\/1\.1 (400|404) /);
    }
    expect((await rawHttpStatus(mbPort, 'GET', '/t/nope/mailbox/v1/join')).status).toBe(404);
    expect((await rawHttpStatus(mbPort, 'GET', '/t/alice/../bob/mailbox/v1/join')).status).toBeOneOf([400, 404]);
    // Running tenant without `executors` returns 404 (not 503).
    expect((await rawHttpStatus(execPort, 'GET', '/t/carol/executor')).status).toBe(404);

    // Exact subPath enforcement (regression guard against .endsWith() on raw req.url).
    const aliceCode = parseExecInviteLink(invA.link)!.code;
    expect(await rawUpgradeStatus(execPort, '/t/alice/prefix/executor')).toMatch(/^HTTP\/1\.1 404 /);
    expect((await rawHttpStatus(execPort, 'POST', `/t/alice/prefix/executor/join/${aliceCode}`)).status).toBe(404);
    expect((await rawHttpStatus(mbPort, 'GET', '/t/alice/prefix/mailbox/v1/join')).status).toBe(404);

    // Stopping bob unmounts bob (503) without closing the shared mux for alice or default!
    await h.tenants.stop('bob');
    expect((await rawHttpStatus(execPort, 'POST', '/t/bob/executor/join/aioi_aaaaaaaaaaaaaaaaaaaaaaaaaa')).status).toBe(503);
    expect(await rawUpgradeStatus(execPort, '/t/bob/executor')).toMatch(/^HTTP\/1\.1 503 /);
    expect((await rawHttpStatus(mbPort, 'GET', '/t/bob/mailbox/v1/join')).status).toBe(503);

    // Alice still works on both shared muxes!
    expect((await rawHttpStatus(mbPort, 'GET', '/t/alice/mailbox/v1/join')).status).toBe(200);
    const aliceExec = await inviteJoinApprove(aliceSock, 'm2');
    expect(aliceExec.status).toBe(200);

    // Console surface 308 redirect rule + stopped 503 + unknown 404.
    const consoleMux = new HttpMux({
      surface: 'console',
      host: '127.0.0.1',
      port: 0,
      isKnownTenant: (n) => n === 'alice' || n === 'bob',
    });
    const addr = await consoleMux.start();
    cleanups.push(() => consoleMux.close());
    consoleMux.mount('alice', '/', {
      request: (_req, res, subPath) => {
        res.writeHead(200).end(subPath);
      },
    });
    expect(await rawHttpStatus(addr.port, 'GET', '/t/alice')).toEqual({ status: 308, location: '/t/alice/' });
    expect(await rawHttpStatus(addr.port, 'GET', '/t/alice?foo=1')).toEqual({ status: 308, location: '/t/alice/?foo=1' });
    expect((await rawHttpStatus(addr.port, 'GET', '/t/bob')).status).toBe(503);
    expect((await rawHttpStatus(addr.port, 'GET', '/t/nope')).status).toBe(404);
  }, 20_000);

  it('enforces TN-3 refusals and no-fallback port-binding rules on non-local tenants while keeping default lazy mailbox fallback #TN-3', async () => {
    // 1. Resolve refusals: executors.local, mailbox.listen (non-false), mailbox.publicUrl.
    expect(() =>
      resolveConfig(
        { harnesses: REMOTE_HARNESS, executors: { local: true } },
        { env: {}, baseDir: '/srv/t/alice', tenant: { name: 'alice', local: false } },
      ),
    ).toThrow(/executors\.local:/);
    expect(() =>
      resolveConfig(
        { harnesses: REMOTE_HARNESS, channels: [{ type: 'mailbox', listen: { port: 7445 } }] },
        { env: {}, baseDir: '/srv/t/alice', tenant: { name: 'alice', local: false } },
      ),
    ).toThrow(/channels\[0\]\.listen:/);
    expect(() =>
      resolveConfig(
        { harnesses: REMOTE_HARNESS, channels: [{ type: 'mailbox', listen: false, publicUrl: 'http://x:1' }] },
        { env: {}, baseDir: '/srv/t/alice', tenant: { name: 'alice', local: false } },
      ),
    ).toThrow(/channels\[0\]\.publicUrl:/);

    // 2. Host has NO shared executors mux and NO explicit mailbox mux:
    //    - Non-local tenant with `executors: {}` fails closed (`no shared executor listener configured on host`), 0 ports bound.
    //    - Non-local tenant with implicit `mailbox:me` binds 0 host ports (poll-only).
    //    - Default tenant (`nonLocal: false`) still keeps lazy standalone MailboxListener.listen fallback on `aio mail invite`.
    const h = await startMultiTenantHost({
      raw: {},
      tenants: {
        alice: {},
        'fail-exec': { executors: {} },
      },
    });
    expect(h.tenants.list().find((t) => t.name === 'fail-exec')).toMatchObject({
      state: 'failed',
      reason: expect.stringContaining('no shared executor listener configured on host'),
    });
    const aliceSock = h.tenants.gateway('alice')!.config.socketPath;
    await expect(moduleCall(aliceSock, 'mailbox', { op: 'invite' })).rejects.toThrow(/does not listen/);

    const hostSock = h.gw.config.socketPath;
    const defInvite = (await moduleCall(hostSock, 'mailbox', { op: 'invite' })) as { link: string; port?: number };
    expect(defInvite.link).toMatch(/^http:\/\/.+:\d+\/mailbox\/v1\/join#c=/);
    expect(defInvite.port).toBeGreaterThan(0);

    // 3. LocalChild.start preserves tenant pathPrefix and IPv6 [::1] without double-bracketing.
    const lcDb = new DatabaseSync(':memory:');
    cleanups.push(() => lcDb.close());
    const lcHost = ExecutorHost.of(lcDb, { events: () => [] });
    const lcDir = tmp('aio-lc-');
    let spawnedConfigPath = '';
    const lc = new LocalChild(
      { dir: lcDir, instances: {} },
      {
        program: () => ({ command: 'true', args: [] }),
        spawn: ((_cmd: string, args: string[]) => {
          spawnedConfigPath = args[args.indexOf('--config') + 1] ?? '';
          return { pid: 1, exitCode: 0, signalCode: null, stdin: { on: () => {} }, stderr: { setEncoding: () => {}, on: () => {} }, on: () => {}, once: () => {}, kill: () => {} };
        }) as never,
      },
      () => undefined,
    );
    cleanups.push(() => lc.stop());
    expect(lc.start(lcHost, { url: 'http://[::1]:7443/t/localt' })).toBe(true);
    expect(spawnedConfigPath).not.toBe('');
    const lcCfg = JSON.parse(readFileSync(spawnedConfigPath, 'utf8')) as { hosts: Record<string, { url: string }> };
    expect(lcCfg.hosts[lcHost.hostId]!.url).toBe('ws://[::1]:7443/t/localt/executor');
  });

  it('supports agent.rpc isolated per tenant over authenticated HostLink #HX-12 #TN-1', async () => {
    const h = await startMultiTenantHost({
      raw: { executors: { listen: { host: '127.0.0.1', port: 0 } } },
      tenants: {
        alice: { executors: {} },
        bob: { executors: {} },
      },
    });
    const aliceGw = h.tenants.gateway('alice')!;
    const bobGw = h.tenants.gateway('bob')!;
    const aliceSock = aliceGw.config.socketPath;
    const bobSock = bobGw.config.socketPath;

    const aliceExec = await inviteJoinApprove(aliceSock, 'laptop');
    const bobExec = await inviteJoinApprove(bobSock, 'laptop');

    const connA = await connectExecWs(aliceExec.body.wsUrl, aliceExec.body.token);
    const connB = await connectExecWs(bobExec.body.wsUrl, bobExec.body.token);
    cleanups.push(() => {
      connA.ws.terminate();
      connB.ws.terminate();
    });

    await untilAsync(() => connA.frames.length >= 1 && connB.frames.length >= 1);
    const sendHello = (ws: WebSocket, jid: string, instanceId: string) =>
      ws.send(
        JSON.stringify({
          t: 'hello',
          jid,
          instanceId,
          syncN: 0,
          exec: { impl: 'test', version: '0.1.0', features: [] },
          inventory: [
            {
              name: 'claude-code',
              kind: 'claude-code',
              version: '1.0.0',
              mode: 'drive',
              caps: {
                steer: 'none',
                interrupt: true,
                approvals: true,
                questions: true,
                tokenDeltas: false,
                cancelQueued: false,
                injectWithoutTurn: false,
                resume: true,
                switchModelMidSession: true,
                switchProfileMidSession: true,
              },
              declares: {},
              methods: [],
            },
          ],
          defaults: {},
          buffer: { state: 'ok', unackedBytes: 0 },
          bindings: [],
        }),
      );
    sendHello(connA.ws, 'j_aaaaaaaaaaaaaaaaaaaaaaaaaa', 'i_aaaaaaaaaaaaaaaaaaaaaaaaaa');
    sendHello(connB.ws, 'j_bbbbbbbbbbbbbbbbbbbbbbbbbb', 'i_bbbbbbbbbbbbbbbbbbbbbbbbbb');
    await untilAsync(() => connA.frames.some((f) => (f as { t: string }).t === 'resume') && connB.frames.some((f) => (f as { t: string }).t === 'resume'));

    // Create a session on Alice and mint a session token bound to Alice's machine.
    const createdRes = await aliceGw.createSession(
      { opId: 'op-alice-1' },
      { kind: 'human', principal: { id: aliceGw.config.local.principal.id, labels: ['owner'] } },
    );
    if (!createdRes.ok) throw new Error(`${createdRes.code}: ${createdRes.message}`);
    const created = createdRes.value;
    const { token: aliceSessToken } = aliceGw.sessionTokens.mint({
      hostId: aliceExec.body.hostId,
      sessionKey: created.sessionKey,
      agent: 'default',
      machineId: aliceExec.body.machineId,
      bid: 'b_alice1',
    });

    connA.ws.send(JSON.stringify({ t: 'rpc', id: 'r1', token: aliceSessToken, op: 'caller.whoami', body: {} }));
    await untilAsync(() => connA.frames.some((f) => (f as { t: string; id?: string }).t === 'rpc.res' && (f as { id?: string }).id === 'r1'));
    const resA = connA.frames.find((f) => (f as { t: string; id?: string }).t === 'rpc.res' && (f as { id?: string }).id === 'r1') as {
      ok: boolean;
      value: { session: string; machine: string };
    };
    expect(resA).toMatchObject({ ok: true, value: { session: created.sessionKey, machine: 'laptop' } });

    // Presenting Alice's session token on Bob's HostLink fails unauthorized (TN-1).
    connB.ws.send(JSON.stringify({ t: 'rpc', id: 'r2', token: aliceSessToken, op: 'caller.whoami', body: {} }));
    await untilAsync(() => connB.frames.some((f) => (f as { t: string; id?: string }).t === 'rpc.res' && (f as { id?: string }).id === 'r2'));
    const resB = connB.frames.find((f) => (f as { t: string; id?: string }).t === 'rpc.res' && (f as { id?: string }).id === 'r2') as {
      ok: boolean;
      error?: { code: string };
    };
    expect(resB).toMatchObject({ ok: false, error: { code: 'unauthorized' } });
  }, 20_000);

  it('enforces same-tenant concurrent WS upgrade cap (4) and recovers on releaseUpgrade() #TN-2', async () => {
    const capTestMux = new HttpMux({ surface: 'executors', host: '127.0.0.1', port: 0 });
    const held: Array<() => void> = [];
    const completeUpgrade = (socket: import('node:stream').Duplex) => {
      socket.end(
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n` +
          `Sec-WebSocket-Accept: s3pPLMBiTxaQ9kYGzzhZRbK+xOo=\r\nSec-WebSocket-Protocol: ${EXEC_SUBPROTOCOL}\r\n\r\n`,
      );
    };
    let holdUpgrades = true;
    capTestMux.mount('alice', '/ws', {
      request: (_req, res) => res.writeHead(200).end(),
      upgrade: (_req, socket, _head, _sub, rate) => {
        const finish = () => {
          rate.releaseUpgrade?.();
          completeUpgrade(socket);
        };
        if (holdUpgrades) {
          held.push(finish);
          cleanups.push(() => socket.destroy());
        } else {
          finish();
        }
      },
    });
    capTestMux.mount('bob', '/ws', {
      request: (_req, res) => res.writeHead(200).end(),
      upgrade: (_req, socket, _head, _sub, rate) => {
        rate.releaseUpgrade?.();
        completeUpgrade(socket);
      },
    });
    const capAddr = await capTestMux.start();
    cleanups.push(() => capTestMux.close());
    const openRawUpgrade = (path: string) =>
      new Promise<import('node:net').Socket>((resolve, reject) => {
        const s = connect(capAddr.port, '127.0.0.1', () => {
          s.write(
            `GET ${path} HTTP/1.1\r\nHost: 127.0.0.1:${capAddr.port}\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n` +
              `Sec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nSec-WebSocket-Protocol: ${EXEC_SUBPROTOCOL}\r\n\r\n`,
          );
          resolve(s);
        });
        s.on('error', reject);
      });
    const heldSockets = await Promise.all([
      openRawUpgrade('/t/alice/ws'),
      openRawUpgrade('/t/alice/ws'),
      openRawUpgrade('/t/alice/ws'),
      openRawUpgrade('/t/alice/ws'),
    ]);
    cleanups.push(() => heldSockets.forEach((s) => s.destroy()));
    await untilAsync(() => held.length === 4);
    expect(await rawUpgradeStatus(capAddr.port, '/t/alice/ws')).toMatch(/^HTTP\/1\.1 429 /);
    expect(await rawUpgradeStatus(capAddr.port, '/t/bob/ws')).toMatch(/^HTTP\/1\.1 101 /);
    holdUpgrades = false;
    while (held.length > 0) held.shift()!();
    for (const s of heldSockets) s.destroy();
    expect(await rawUpgradeStatus(capAddr.port, '/t/alice/ws')).toMatch(/^HTTP\/1\.1 101 /);
  });

  it('allow >4 concurrent 1012 executor reconnects across N tenants behind loopback IP without self-429, rate-limits cross-tenant failures, and bounds maps to 4096 #TN-2', async () => {
    const tenantNamesList = ['t1', 't2', 't3', 't4', 't5', 't6'];
    const h = await startMultiTenantHost({
      raw: { executors: { listen: { host: '127.0.0.1', port: 0 } } },
      tenants: Object.fromEntries(tenantNamesList.map((t) => [t, { executors: {} }])),
    });
    const enrolled = await Promise.all(
      tenantNamesList.map(async (t) => inviteJoinApprove(h.tenants.gateway(t)!.config.socketPath, `box-${t}`)),
    );

    // 6 concurrent upgrades across 6 tenants from 127.0.0.1 (> MAX_UPGRADES_PER_ADDRESS = 4) succeed without 429!
    const conns = await Promise.all(enrolled.map((e) => connectExecWs(e.body.wsUrl, e.body.token)));
    cleanups.push(() => conns.forEach((c) => c.ws.terminate()));
    expect(conns).toHaveLength(6);

    // Bounded rate map check: >4096 distinct keys never exceed 4096 entries.
    const capMux = new HttpMux({ surface: 'executors', host: '127.0.0.1', port: 0 });
    for (let i = 0; i < 4200; i++) {
      const rate = (capMux as unknown as { rateFor(a: string, t: string): { noteFailure(): void } }).rateFor(
        `10.0.${Math.floor(i / 256)}.${i % 256}`,
        'alice',
      );
      rate.noteFailure();
    }
    expect((capMux as unknown as { failures: Map<string, number[]> }).failures.size).toBe(4096);

    // Global per-IP failure cap across /t/* blocks spraying across tenants after 10 failures (including HTTP join).
    const port = Number(new URL(enrolled[0]!.body.wsUrl).port);
    for (let i = 0; i < 10; i++) {
      const target = tenantNamesList[i % tenantNamesList.length]!;
      expect(await rawUpgradeStatus(port, `/t/${target}/executor`, { Authorization: 'Bearer bad-token' })).toMatch(/^HTTP\/1\.1 401 /);
    }
    expect(await rawUpgradeStatus(port, `/t/${tenantNamesList[0]}/executor`, { Authorization: 'Bearer bad-token' })).toMatch(/^HTTP\/1\.1 429 /);
    expect(await rawUpgradeStatus(port, `/t/${tenantNamesList[1]}/executor`, { Authorization: `Bearer ${enrolled[1]!.body.token}` })).toMatch(/^HTTP\/1\.1 429 /);
    const joinLimited = await fetch(`http://127.0.0.1:${port}/t/${tenantNamesList[0]}/executor/join/aioi_aaaaaaaaaaaaaaaaaaaaaaaaaa`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ joinNonce: 'rate_limit_nonce_12345', hostname: 'x', os: 'darwin', exec: { version: '0.1.0' }, harnesses: [] }),
    });
    expect(joinLimited.status).toBe(429);
  }, 20_000);

  it('keeps zero bound ports in new Tenants() / prepareAll(), sends 1012 on handover (including pre-hello links), keeps mux open across stopAll + gw.stop, and closes only in closeListeners() #TN-2 #TN-5 #TS-4', async () => {
    const dir = tmp('aio-handover-');
    const configPath = join(dir, 'aio.config.json');
    write(configPath, {
      dataDir: dir,
      harnesses: REMOTE_HARNESS,
      tenants: {},
      executors: { listen: { host: '127.0.0.1', port: 0 } },
    });
    write(join(dir, '.env.live'), '');
    mkdirSync(join(dir, 'tenants', 'alice'), { recursive: true, mode: 0o700 });
    write(join(dir, 'tenants', 'alice', 'aio.config.json'), { dataDir: '.', harnesses: REMOTE_HARNESS, executors: {} });
    write(join(dir, 'tenants', 'alice', '.env.live'), '');

    const tenants = new Tenants({
      configPath,
      print: () => undefined,
      readOnly: true,
      start: (g: GatewayOptions) => Gateway.start({ ...g, harness: new FakeHarness() as HarnessAdapter }),
    });
    const prep = await tenants.prepareAll();
    expect(prep).toEqual({ tenants: ['alice'], failed: [] });

    // Standalone ExecutorListener.close({ handover: true }) sends 1012 even on a pre-hello link.
    const standaloneDb = new DatabaseSync(':memory:');
    cleanups.push(() => standaloneDb.close());
    const standaloneHost = ExecutorHost.of(standaloneDb, { events: () => [] });
    const standaloneListener = new ExecutorListener(standaloneHost, { host: '127.0.0.1', port: 0, pollMs: 50 });
    const sa = await standaloneListener.listen();
    standaloneHost.publicUrl = `http://127.0.0.1:${sa.port}`;
    const inv = standaloneHost.enroll.invite('m_prehello');
    const code = parseExecInviteLink(inv.link)!.code;
    const body = JSON.stringify({ joinNonce: 'prehello_nonce_1234567', hostname: 'h', os: 'darwin', exec: { version: '0.1.0' }, harnesses: [] });
    const p1 = await fetch(`http://127.0.0.1:${sa.port}/executor/join/${code}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
    });
    expect(p1.status).toBe(202);
    standaloneHost.enroll.approve('m_prehello', 'owner');
    const jRes = await fetch(`http://127.0.0.1:${sa.port}/executor/join/${code}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body,
    });
    expect(jRes.status).toBe(200);
    const granted = (await jRes.json()) as { wsUrl: string; token: string };
    const preHelloConn = await connectExecWs(granted.wsUrl, granted.token);
    await until(() => preHelloConn.frames.length >= 1);
    await standaloneListener.close({ handover: true });
    expect((await preHelloConn.closed).code).toBe(EXEC_CLOSE.handover);

    // Full shared-mux handover: stopAll + gw.stop close links with 1012 while mux remains open until closeListeners().
    const liveTenants = new Tenants({
      configPath,
      print: () => undefined,
      start: (g: GatewayOptions) => Gateway.start({ ...g, harness: new FakeHarness() as HarnessAdapter }),
    });
    const cfg = loadConfig({ path: configPath, cwd: dir });
    await liveTenants.startListeners(cfg);
    const gw = await Gateway.start({
      config: cfg,
      harness: new FakeHarness() as HarnessAdapter,
      claimAccounts: liveTenants.claimFor(''),
      tenantFrames: liveTenants,
      http: liveTenants.httpFor('', true),
      logger: () => undefined,
    });
    await liveTenants.attach(gw);

    const aliceExec = await inviteJoinApprove(liveTenants.gateway('alice')!.config.socketPath, 'box-ho');
    const conn = await connectExecWs(aliceExec.body.wsUrl, aliceExec.body.token);
    await until(() => conn.frames.length >= 1);

    // Reconnect attempt during handover drain is refused cleanly without leaking a HostLink.
    const execPort = Number(new URL(aliceExec.body.wsUrl).port);
    const stopPromise = Promise.all([liveTenants.stopAll({ handover: true }), gw.stop({ handover: true })]);
    const midDrainStatus = await rawUpgradeStatus(execPort, '/t/alice/executor', { Authorization: `Bearer ${aliceExec.body.token}` });
    expect(midDrainStatus).toMatch(/^HTTP\/1\.1 503 /);
    await stopPromise;
    expect((await conn.closed).code).toBe(EXEC_CLOSE.handover);

    // Mux remains open and listening after stopAll + gw.stop until closeListeners() is called.
    expect((await rawHttpStatus(execPort, 'GET', '/t/alice/executor')).status).toBe(503);
    expect((await rawHttpStatus(execPort, 'GET', '/executor')).status).toBe(404);
    await liveTenants.closeListeners();
    await expect(rawHttpStatus(execPort, 'GET', '/executor')).rejects.toThrow();
  }, 20_000);

  it('keeps standalone (no tenants) Gateway.http undefined and listeners untouched #TN-5', async () => {
    const dir = tmp('aio-tn5-');
    const configPath = join(dir, 'aio.config.json');
    write(configPath, {
      dataDir: dir,
      harnesses: REMOTE_HARNESS,
      executors: { listen: { host: '127.0.0.1', port: 0 } },
    });
    write(join(dir, '.env.live'), '');
    const tenants = new Tenants({ configPath, print: () => undefined });
    const cfg = loadConfig({ path: configPath, cwd: dir });
    await tenants.startListeners(cfg);
    expect(tenants.httpFor('', true)).toBeUndefined();
    const gw = await Gateway.start({
      config: cfg,
      harness: new FakeHarness() as HarnessAdapter,
      claimAccounts: tenants.claimFor(''),
      tenantFrames: tenants,
      http: tenants.httpFor('', true),
      logger: () => undefined,
    });
    cleanups.push(async () => {
      await gw.stop();
      await tenants.closeListeners();
    });
    const joined = await inviteJoinApprove(gw.config.socketPath, 'box-standalone');
    expect(new URL(joined.body.wsUrl).pathname).toBe('/executor');
  });

  it('Tenants.healthProbe reports muxesOk: false and names the dead surface when a started shared HttpMux stops listening #TN-8', async () => {
    const h = await startMultiTenantHost({
      raw: {
        executors: { listen: { host: '127.0.0.1', port: 0 } },
        channels: [{ type: 'mailbox', listen: { host: '127.0.0.1', port: 0 } }],
      },
      tenants: {
        alice: { executors: {} },
      },
    });
    const probeOk = await h.tenants.healthProbe();
    expect(probeOk.muxesOk).toBe(true);
    expect(probeOk.muxError).toBeUndefined();

    const execMux = (h.tenants as unknown as { executorsMux?: { close(): Promise<void> } }).executorsMux;
    expect(execMux).toBeDefined();
    await execMux!.close();

    const probeDead = await h.tenants.healthProbe();
    expect(probeDead.muxesOk).toBe(false);
    expect(probeDead.muxError).toContain('executors');
  });
});
