import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import {
  ADMIN_WS_BEARER_PREFIX,
  ADMIN_WS_SUBPROTOCOL,
  KEEPER_PROTOCOL_VERSION,
  type ChannelAdapter,
  type ChannelModule,
  type HostSlotsStatus,
  type ModuleManifest,
  type ModuleStopOptions,
  type SlotsChanged,
} from '@agents-io/protocol';
import { FakeChannel, FakeHarness } from '@agents-io/testkit';
import { CommandError, LocalClient } from '../src/client.js';
import { ChannelRegistry } from '../src/channel-registry.js';
import { ConfigError, resolveConfig } from '../src/config.js';
import { coreRegistries } from '../src/core.js';
import { Gateway } from '../src/gateway.js';
import { HostLock, resolveHostLockPath } from '../src/host-lock.js';
import { ModuleRegistry } from '../src/modules.js';
import { readTokenFile, tokenPath } from '../src/token.js';
import { consoleFactory } from '../../console/src/index.js';
import { cleanups, tmp, until } from './helpers.js';

const alice = { channelUserId: 'alice', evidence: 'platform_signed' as const };

function sampleSlotsStatus(overrides: Partial<HostSlotsStatus> = {}): HostSlotsStatus {
  return {
    keeperVersion: '0.1.0',
    keeperProtocol: KEEPER_PROTOCOL_VERSION,
    keeperPid: process.pid,
    keeperRestartNeeded: false,
    state: 'steady',
    activeSlot: 'a',
    currentSymlink: 'a',
    dbMinReaderVersion: 1,
    slots: {
      a: { version: '0.1.0', schemaVersion: 1, minReaderVersion: 1, stagedAt: 1_700_000_000_000 },
    },
    failed: [],
    ...overrides,
  };
}

describe('host.lock data-dir fencing (#TS-1)', () => {
  it('mutually excludes two gateways sharing logPath even across distinct --socket paths or listen:false, and releases on stop or setup failure #TS-1', async () => {
    const dir = tmp('aio-lock-');
    const reg = coreRegistries();
    const mkConfig = (sockName: string) => ({
      ...resolveConfig({ dataDir: dir, policy: { owners: ['fake:alice'] }, local: { principal: 'me' }, cwd: dir }, { env: {}, baseDir: dir, cwd: dir, ...reg }),
      socketPath: join(dir, 'run', sockName),
    });

    const gw1 = await Gateway.start({
      config: mkConfig('sock-a.sock'),
      ...reg,
      harness: new FakeHarness(),
      channels: [{ adapter: new FakeChannel('fake') }],
      logger: () => {},
    });
    cleanups.push(() => gw1.stop().then(() => undefined));

    // Distinct --socket path still hits host.lock and fails fast with ConfigError.
    await expect(
      Gateway.start({
        config: mkConfig('sock-b.sock'),
        ...reg,
        harness: new FakeHarness(),
        channels: [{ adapter: new FakeChannel('fake') }],
        logger: () => {},
      }),
    ).rejects.toThrow(ConfigError);

    // listen: false also hits host.lock.
    await expect(
      Gateway.start({
        config: mkConfig('sock-c.sock'),
        ...reg,
        listen: false,
        harness: new FakeHarness(),
        channels: [{ adapter: new FakeChannel('fake') }],
        logger: () => {},
      }),
    ).rejects.toThrow(ConfigError);

    // Once gw1 stops, host.lock is released and a new gateway can acquire it.
    await gw1.stop();

    // Verify setup failure releases host.lock cleanly so the next start succeeds.
    const failingMod: ModuleManifest = {
      id: 'fail-setup',
      kind: 'feature',
      setup() {
        throw new Error('setup boom');
      },
    };
    const failReg = { ...reg, moduleRegistry: new ModuleRegistry([failingMod]) };
    const failConfig = resolveConfig(
      { dataDir: dir, policy: { owners: ['fake:alice'] }, local: { principal: 'me' }, cwd: dir },
      { env: {}, baseDir: dir, cwd: dir, ...failReg },
    );
    await expect(
      Gateway.start({
        config: { ...failConfig, socketPath: join(dir, 'run', 'sock-fail.sock') },
        ...failReg,
        harness: new FakeHarness(),
        logger: () => {},
      }),
    ).rejects.toThrow(/setup boom/);

    const gw2 = await Gateway.start({
      config: mkConfig('sock-d.sock'),
      ...reg,
      harness: new FakeHarness(),
      channels: [{ adapter: new FakeChannel('fake') }],
      logger: () => {},
    });
    cleanups.push(() => gw2.stop().then(() => undefined));
    expect(gw2.dbMinReaderVersion).toBe(1);
    await gw2.stop();
  });

  it('recovers stale host.lock socket and stale O_EXCL micro-lock (dead PID / aged), and falls back to tmpdir hash when sun_path > 103 bytes #TS-1', async () => {
    const dir = tmp('aio-lock-stale-');
    const logPath = join(dir, 'log.sqlite');

    // 1. Create a stale Unix domain socket left behind by a SIGKILLed child listener.
    const lockPath = join(dir, 'host.lock');
    const staleSpawn = spawnSync(
      process.execPath,
      [
        '-e',
        `const net=require('node:net');const s=net.createServer();s.listen(${JSON.stringify(lockPath)},()=>{process.kill(process.pid,'SIGKILL');});`,
      ],
      { stdio: 'ignore' },
    );
    expect(staleSpawn.signal).toBe('SIGKILL');
    expect(lstatSync(lockPath).isSocket()).toBe(true);

    // 2. Also plant a stale O_EXCL micro-lock with a dead PID.
    const acquirePath = `${lockPath}.acquire`;
    writeFileSync(acquirePath, JSON.stringify({ pid: 999_999_999, startedAt: Date.now() }), { mode: 0o600 });

    const lock = await HostLock.acquire(logPath);
    expect(lock).toBeDefined();
    cleanups.push(() => lock!.release());
    expect(statSync(lock!.lockPath).mode & 0o777).toBe(0o600);
    expect(existsSync(acquirePath)).toBe(false);

    // Second acquire while held fails with ConfigError.
    await expect(HostLock.acquire(logPath)).rejects.toThrow(ConfigError);

    // Release unlinks our socket cleanly.
    await lock!.release();
    expect(existsSync(lock!.lockPath)).toBe(false);

    // 3. Aged micro-lock (> staleAcquireMs) with a live PID is also recovered.
    writeFileSync(acquirePath, JSON.stringify({ pid: process.pid, startedAt: Date.now() - 10_000 }), { mode: 0o600 });
    const lock2 = await HostLock.acquire(logPath, { staleAcquireMs: 100 });
    expect(lock2).toBeDefined();
    await lock2!.release();

    // 4. Long path (> 103 bytes) falls back to <tmpdir>/aio-lock-<uid>/<sha256>.sock (0700 dir, 0600 sock).
    const deep = join(dir, 'a'.repeat(45), 'b'.repeat(45), 'c'.repeat(30));
    const deepLog = join(deep, 'log.sqlite');
    const shortTmp = tmp('aio-lt-');
    const resolved = resolveHostLockPath(deepLog, { tmpDir: shortTmp });
    expect(resolved).toBeDefined();
    expect(resolved!.fallback).toBe(true);
    expect(Buffer.byteLength(resolved!.lockPath)).toBeLessThanOrEqual(103);
    expect(resolved!.lockPath.startsWith(shortTmp)).toBe(true);

    const longLock = await HostLock.acquire(deepLog, { tmpDir: shortTmp });
    expect(longLock).toBeDefined();
    cleanups.push(() => longLock!.release());
    expect(longLock!.fallback).toBe(true);
    expect(statSync(longLock!.lockPath).mode & 0o777).toBe(0o600);
    await expect(HostLock.acquire(deepLog, { tmpDir: shortTmp })).rejects.toThrow(ConfigError);
    await longLock!.release();

    // 5. :memory: skips host.lock completely.
    expect(await HostLock.acquire(':memory:')).toBeUndefined();
  });
});

describe('two-phase handover stop, concurrent channel close, healthProbe & backupTo (#TS-1 #TS-2 #TS-4 #TS-7)', () => {
  it('runs Phase A (early refusingInbound + prepareHandover + preserveQueue) then Phase B (concurrent channel close, WS 1012 console close, WAL checkpoint, lock release) #TS-2 #TS-4', async () => {
    const dir = tmp('aio-handover-');
    const events: string[] = [];
    let stopOptsSeen: ModuleStopOptions | undefined;

    const testMod: ModuleManifest = {
      id: 'handover-mod',
      kind: 'feature',
      setup() {
        return {
          prepareHandover: async () => {
            events.push('module.prepareHandover');
          },
          stop: async (o?: ModuleStopOptions) => {
            stopOptsSeen = o;
            events.push(`module.stop:${o?.handover === true ? 'handover' : 'normal'}`);
          },
        };
      },
    };

    const makeSlowChannel = (id: string, delayMs: number): ChannelModule => ({
      type: id,
      ids: [id],
      entry: {},
      resolve: (e) => e,
      create: (_entry, init) => {
        const adapter: ChannelAdapter = {
          id,
          caps: () => ({
            text: { maxChars: 10_000, markdown: 'plain' },
            edit: false,
            buttons: false,
            media: { in: [], out: [] },
            voiceOut: 'none',
            threads: false,
            approvals: 'none',
            defaultTier: 'final',
            evidence: ['platform_signed'],
            declaresSender: false,
          }),
          async start(ctx) {
            init.onState({ connected: true });
            await new Promise<void>((r) => ctx.signal.addEventListener('abort', () => r(), { once: true }));
          },
          async send() {
            return { providerMessageId: 'm' };
          },
        };
        return {
          adapter,
          close: async () => {
            events.push(`ch.close.start:${id}`);
            await new Promise((r) => setTimeout(r, delayMs));
            events.push(`ch.close.end:${id}`);
          },
        };
      },
    });

    const reg = {
      ...coreRegistries(),
      moduleRegistry: new ModuleRegistry([testMod]),
      channelRegistry: new ChannelRegistry([makeSlowChannel('slow-a', 150), makeSlowChannel('slow-b', 150)]),
    };

    let releaseTurn!: () => void;
    const turnStarted = new Promise<void>((r) => {
      releaseTurn = r;
    });
    let finishTurn!: () => void;
    const holdTurn = new Promise<void>((r) => {
      finishTurn = r;
    });

    const harness = new FakeHarness(async (t) => {
      releaseTurn();
      await holdTurn;
      t.emit({ t: 'text.snapshot', text: 'done', final: true }, { audience: 'answer' });
    });
    const chat = new FakeChannel('fake');

    const raw = {
      dataDir: dir,
      policy: { owners: ['fake:alice'] },
      local: { principal: 'me' },
      cwd: dir,
      console: { port: 0 },
      channels: [
        { type: 'slow-a', account: 'a1' },
        { type: 'slow-b', account: 'b1' },
      ],
    };
    const config = {
      ...resolveConfig(raw, { env: {}, baseDir: dir, cwd: dir, ...reg }),
      socketPath: join(dir, 'run', 'aio.sock'),
    };

    const gw = await Gateway.start({
      config,
      ...reg,
      harness,
      channels: [{ adapter: chat }],
      console: true,
      consoleFactory,
      consoleEnv: {},
      logger: () => {},
    });
    cleanups.push(() => gw.stop().then(() => undefined));

    // Connect a Console /ws client to verify WS 1012 'host handover' on handover stop.
    const wsUrl = gw.console!.url.replace(/^http/, 'ws') + '/ws';
    const ws = new WebSocket(wsUrl, [ADMIN_WS_SUBPROTOCOL, `${ADMIN_WS_BEARER_PREFIX}${gw.token}`]);
    cleanups.push(() => {
      if (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING) ws.close();
    });
    await new Promise<void>((res, rej) => {
      ws.addEventListener('open', () => res(), { once: true });
      ws.addEventListener('error', () => rej(new Error('ws open failed')), { once: true });
    });
    const wsCloseP = new Promise<{ code: number; reason: string }>((res) => {
      ws.addEventListener('close', (ev) => res({ code: ev.code, reason: ev.reason }), { once: true });
    });

    // Queue a second interactive input while the first turn is active so handover preserves it.
    await chat.inject({ id: 'm1', sender: alice, text: 'first' });
    await turnStarted;
    const r2 = await chat.inject({ id: 'm2', sender: alice, text: 'queued-during-handover' });
    expect(r2.accepted).toBe(true);
    // Release the turn shortly after stop starts so drain completes cleanly.
    setTimeout(() => finishTurn(), 20);

    const t0 = Date.now();
    const res = await gw.stop({ handover: true, outboxDrainMs: 1000 });
    const elapsedMs = Date.now() - t0;

    expect(res.clean).toBe(true);
    expect(res.timedOut).toEqual([]);
    expect(typeof res.channelsClosedAt).toBe('number');
    // Both 150ms channel closes ran concurrently (wall time < 280ms rather than >= 300ms sequential).
    expect(events.indexOf('ch.close.start:slow-a')).toBeGreaterThanOrEqual(0);
    expect(events.indexOf('ch.close.start:slow-b')).toBeGreaterThanOrEqual(0);
    expect(events.indexOf('ch.close.start:slow-b')).toBeLessThan(events.indexOf('ch.close.end:slow-a'));
    // Phase A prepareHandover ran BEFORE Phase B channel close and module.stop({ handover: true }).
    expect(events.indexOf('module.prepareHandover')).toBeLessThan(events.indexOf('ch.close.start:slow-a'));
    expect(events.indexOf('ch.close.end:slow-a')).toBeLessThan(events.indexOf('module.stop:handover'));
    expect(stopOptsSeen).toEqual({ handover: true });
    expect(elapsedMs).toBeLessThan(2000);

    // Console /ws received WS 1012 'host handover'.
    const wsClose = await wsCloseP;
    expect(wsClose.code).toBe(1012);
    expect(wsClose.reason).toBe('host handover');

    // Reopening the same dataDir confirms host.lock was released and the queued input was preserved (not rejected on handover).
    const gw2 = await Gateway.start({
      config: { ...config, socketPath: join(dir, 'run', 'aio2.sock') },
      ...reg,
      harness: new FakeHarness(),
      channels: [{ adapter: new FakeChannel('fake') }],
      logger: () => {},
    });
    cleanups.push(() => gw2.stop().then(() => undefined));
    await until(() =>
      gw2.hub.log
        .read('fake:default:c1', 0)
        .some((e) => e.body.t === 'input.consumed' && (e.body as { inputIds: string[] }).inputIds.includes(r2.inputId!)),
    );
    const evs = gw2.hub.log.read('fake:default:c1', 0);
    const rejectedIds = evs
      .filter((e) => e.body.t === 'input.rejected')
      .map((e) => (e.body as { inputId: string }).inputId);
    expect(rejectedIds).not.toContain(r2.inputId);
    await gw2.stop();
  });

  it('reports clean:false and timedOut labels when a channel close hangs past its handover budget #TS-2', async () => {
    const dir = tmp('aio-hang-');
    const hungChannel: ChannelModule = {
      type: 'hung',
      ids: ['hung'],
      entry: {},
      resolve: (e) => e,
      create: (_entry, init) => ({
        adapter: {
          id: 'hung',
          caps: () => ({
            text: { maxChars: 1000, markdown: 'plain' },
            edit: false,
            buttons: false,
            media: { in: [], out: [] },
            voiceOut: 'none',
            threads: false,
            approvals: 'none',
            defaultTier: 'final',
            evidence: ['none'],
            declaresSender: false,
          }),
          async start(ctx) {
            init.onState({ connected: true });
            await new Promise<void>((r) => ctx.signal.addEventListener('abort', () => r(), { once: true }));
          },
          async send() {
            return { providerMessageId: 'x' };
          },
        },
        close: () => new Promise<void>(() => {}), // never resolves
      }),
    };

    const reg = { ...coreRegistries(), channelRegistry: new ChannelRegistry([hungChannel]) };
    const config = {
      ...resolveConfig(
        { dataDir: dir, policy: { owners: ['fake:alice'] }, local: { principal: 'me' }, cwd: dir, channels: [{ type: 'hung', account: 'h1' }] },
        { env: {}, baseDir: dir, cwd: dir, ...reg },
      ),
      socketPath: join(dir, 'run', 'aio.sock'),
    };

    const gw = await Gateway.start({
      config,
      ...reg,
      harness: new FakeHarness(),
      logger: () => {},
    });
    const res = await gw.stop({ handover: true, outboxDrainMs: 200 });
    expect(res.clean).toBe(false);
    expect(res.timedOut).toContain('channel.close:hung:h1');
  }, 10_000);

  it('tracks live per-channel connected/disconnectedSince in healthProbe() and backs up log.sqlite + channel DBs as 0700/0600 #TS-1 #TS-2 #TS-7', async () => {
    const dir = tmp('aio-health-');
    let reportState!: (s: { connected: boolean; error?: string }) => void;
    let failFatal!: (err: Error) => void;

    const trackedChannel: ChannelModule = {
      type: 'tracked',
      ids: ['tracked'],
      entry: {},
      resolve: (e) => e,
      create: (_entry, init) => {
        reportState = init.onState;
        return {
          adapter: {
            id: 'tracked',
            caps: () => ({
              text: { maxChars: 1000, markdown: 'plain' },
              edit: false,
              buttons: false,
              media: { in: [], out: [] },
              voiceOut: 'none',
              threads: false,
              approvals: 'none',
              defaultTier: 'final',
              evidence: ['none'],
              declaresSender: false,
            }),
            async start(ctx) {
              await new Promise<void>((r) => ctx.signal.addEventListener('abort', () => r(), { once: true }));
            },
            async send() {
              return { providerMessageId: 'x' };
            },
          },
        };
      },
    };

    const fatalChannel: ChannelModule = {
      type: 'fatal',
      ids: ['fatal'],
      entry: {},
      resolve: (e) => e,
      create: () => ({
        adapter: {
          id: 'fatal',
          caps: () => ({
            text: { maxChars: 1000, markdown: 'plain' },
            edit: false,
            buttons: false,
            media: { in: [], out: [] },
            voiceOut: 'none',
            threads: false,
            approvals: 'none',
            defaultTier: 'final',
            evidence: ['none'],
            declaresSender: false,
          }),
          start(ctx) {
            return new Promise<void>((resolve, reject) => {
              failFatal = reject;
              ctx.signal.addEventListener('abort', () => resolve(), { once: true });
            });
          },
          async send() {
            return { providerMessageId: 'x' };
          },
        },
      }),
    };

    const reg = { ...coreRegistries(), channelRegistry: new ChannelRegistry([trackedChannel, fatalChannel]) };
    const config = {
      ...resolveConfig(
        {
          dataDir: dir,
          policy: { owners: ['fake:alice'] },
          local: { principal: 'me' },
          cwd: dir,
          channels: [
            { type: 'tracked', account: 't1' },
            { type: 'fatal', account: 'f1' },
          ],
        },
        { env: {}, baseDir: dir, cwd: dir, ...reg },
      ),
      socketPath: join(dir, 'run', 'aio.sock'),
    };

    const gw = await Gateway.start({
      config,
      ...reg,
      harness: new FakeHarness(),
      channels: [{ adapter: new FakeChannel('fake') }],
      logger: () => {},
    });
    cleanups.push(() => gw.stop().then(() => undefined));

    // Adapters that never wire onState fall back to connected: state === 'running',
    // while onState-capable channels that hang silently on initial connect stay connected: false
    // with disconnectedSince initialized to startup time (preventing false probation confirmation).
    const h0 = await gw.healthProbe();
    expect(h0.ok).toBe(true);
    expect(h0.sqliteOk).toBe(true);
    expect(h0.channelsTotal).toBe(3);
    expect(h0.channelsFailed).toBe(0);
    expect(h0.channelsDisconnected).toBe(1);
    expect(h0.channels.find((c) => c.id === 'fake')?.connected).toBe(true);
    expect(h0.channels.find((c) => c.id === 'fatal')?.connected).toBe(true);
    const tracked0 = h0.channels.find((c) => c.id === 'tracked')!;
    expect(tracked0.connected).toBe(false);
    expect(typeof tracked0.disconnectedSince).toBe('number');

    // Once tracked channel emits onState({ connected: false }), disconnectedSince stays recorded without marking ended fatal.
    reportState({ connected: false, error: 'ws dropped' });
    const h1 = await gw.healthProbe();
    expect(h1.ok).toBe(true);
    expect(h1.channelsDisconnected).toBe(1);
    const tracked1 = h1.channels.find((c) => c.id === 'tracked')!;
    expect(tracked1.connected).toBe(false);
    expect(typeof tracked1.disconnectedSince).toBe('number');
    expect(tracked1.error).toContain('ws dropped');

    // Reconnecting clears disconnectedSince and error.
    reportState({ connected: true });
    const h2 = await gw.healthProbe();
    expect(h2.channelsDisconnected).toBe(0);
    const tracked2 = h2.channels.find((c) => c.id === 'tracked')!;
    expect(tracked2.connected).toBe(true);
    expect(tracked2.disconnectedSince).toBeUndefined();

    // Plant a channel SQLite DB under <dataDir>/channels/ and verify backupTo() backs up both log.sqlite and channel DB with 0700/0600 perms.
    const chDbDir = join(dir, 'channels', 'http-webhook.default');
    mkdirSync(chDbDir, { recursive: true, mode: 0o700 });
    const chDbPath = join(chDbDir, 'webhooks.sqlite');
    const chDb = new DatabaseSync(chDbPath);
    chDb.exec('PRAGMA journal_mode = WAL; CREATE TABLE items (id TEXT PRIMARY KEY); INSERT INTO items VALUES (\'ev1\');');
    chDb.close();

    const backupDir = join(dir, 'backups', 'pre-0.2.0');
    const backedUp = gw.backupTo(backupDir);
    expect(backedUp).toContain(join(backupDir, 'log.sqlite'));
    expect(backedUp).toContain(join(backupDir, 'channels', 'http-webhook.default', 'webhooks.sqlite'));
    expect(statSync(backupDir).mode & 0o777).toBe(0o700);
    for (const f of backedUp) {
      expect(statSync(f).mode & 0o777).toBe(0o600);
    }
    const verifyCh = new DatabaseSync(join(backupDir, 'channels', 'http-webhook.default', 'webhooks.sqlite'), { readOnly: true });
    const row = verifyCh.prepare('SELECT id FROM items').get() as { id: string } | undefined;
    verifyCh.close();
    expect(row?.id).toBe('ev1');

    // Fatal channel exit (ended: true) immediately makes healthProbe().ok === false.
    failFatal(new Error('fatal crash'));
    const h3 = await until(async () => {
      const p = await gw.healthProbe();
      return p.channelsFailed === 1 ? p : undefined;
    });
    expect(h3.ok).toBe(false);
    expect(h3.channelsFailed).toBe(1);
    expect(h3.reason).toContain('channel(s) failed');
  });

  it('retries transient ENOENT/ECONNREFUSED in LocalClient.connect() across a simulated handover gap #TS-4', async () => {
    const dir = tmp('aio-client-retry-');
    const reg = coreRegistries();
    const config = {
      ...resolveConfig({ dataDir: dir, policy: { owners: ['fake:alice'] }, local: { principal: 'me' }, cwd: dir }, { env: {}, baseDir: dir, cwd: dir, ...reg }),
      socketPath: join(dir, 'run', 'aio.sock'),
    };

    // Start connecting BEFORE the gateway creates aio.sock; start the gateway 180 ms later.
    let gw: Gateway | undefined;
    const startTimer = setTimeout(async () => {
      gw = await Gateway.start({
        config,
        ...reg,
        harness: new FakeHarness(),
        logger: () => {},
      });
      cleanups.push(() => gw!.stop().then(() => undefined));
    }, 180);

    const client = await LocalClient.connect(config.socketPath, { retryTimeoutMs: 2500 });
    clearTimeout(startTimer);
    cleanups.push(() => client.close());
    const sessions = await client.sessions();
    expect(Array.isArray(sessions)).toBe(true);
  });

  it('guarantees store close and host.lock release even when channel.close() or console.close() throws synchronously #TS-1 #TS-2', async () => {
    const dir = tmp('aio-stop-throw-');
    const throwingChannel: ChannelModule = {
      type: 'sync-throw',
      ids: ['sync-throw'],
      entry: {},
      resolve: (e) => e,
      create: (_entry, init) => ({
        adapter: {
          id: 'sync-throw',
          caps: () => ({
            text: { maxChars: 1000, markdown: 'plain' },
            edit: false,
            buttons: false,
            media: { in: [], out: [] },
            voiceOut: 'none',
            threads: false,
            approvals: 'none',
            defaultTier: 'final',
            evidence: ['none'],
            declaresSender: false,
          }),
          async start(ctx) {
            init.onState({ connected: true });
            await new Promise<void>((r) => ctx.signal.addEventListener('abort', () => r(), { once: true }));
          },
          async send() {
            return { providerMessageId: 'x' };
          },
        },
        close: () => {
          throw new Error('sync channel close boom');
        },
      }),
    };

    const reg = { ...coreRegistries(), channelRegistry: new ChannelRegistry([throwingChannel]) };
    const config = {
      ...resolveConfig(
        {
          dataDir: dir,
          policy: { owners: ['fake:alice'] },
          local: { principal: 'me' },
          cwd: dir,
          console: { port: 0 },
          channels: [{ type: 'sync-throw', account: 's1' }],
        },
        { env: {}, baseDir: dir, cwd: dir, ...reg },
      ),
      socketPath: join(dir, 'run', 'aio.sock'),
    };

    const gw1 = await Gateway.start({
      config,
      ...reg,
      harness: new FakeHarness(),
      console: true,
      consoleFactory: {
        ...consoleFactory,
        server: (opts) => {
          const srv = consoleFactory.server(opts);
          return {
            get url() {
              return srv.url;
            },
            listen: () => srv.listen(),
            close: () => {
              void srv.close('cleanup');
              throw new Error('sync console close boom');
            },
          };
        },
      },
      consoleEnv: {},
      logger: () => {},
    });

    const stopRes = await gw1.stop({ handover: true, outboxDrainMs: 200 });
    expect(stopRes.clean).toBe(true);

    // host.lock and SQLite were released cleanly despite synchronous throws during stop().
    const gw2 = await Gateway.start({
      config: { ...config, socketPath: join(dir, 'run', 'aio2.sock') },
      ...reg,
      harness: new FakeHarness(),
      logger: () => {},
    });
    cleanups.push(() => gw2.stop().then(() => undefined));
    expect((await gw2.healthProbe()).ok).toBe(true);
    await gw2.stop();
  });
});

describe('host.slots feature, host.slots.status, slots.changed optIn & AdminStatus.slots (#TS-10)', () => {
  it('advertises host.slots only when slotsStatus is provided, serves host.slots.status & AdminStatus.slots, denies backend keys, and pushes slots.changed to host-role optIn:[slots] #TS-10', async () => {
    const reg = coreRegistries();

    // 1. Standalone gateway (no slotsStatus): no host.slots feature, host.slots.status -> unsupported, AdminStatus.slots absent.
    const dir1 = tmp('aio-slots-off-');
    const cfg1 = {
      ...resolveConfig({ dataDir: dir1, policy: { owners: ['fake:alice'] }, local: { principal: 'me' }, cwd: dir1 }, { env: {}, baseDir: dir1, cwd: dir1, ...reg }),
      socketPath: join(dir1, 'run', 'aio.sock'),
    };
    const gwOff = await Gateway.start({ config: cfg1, ...reg, harness: new FakeHarness(), logger: () => {} });
    cleanups.push(() => gwOff.stop().then(() => undefined));
    expect(gwOff.adminStatus().slots).toBeUndefined();

    const cOff = await LocalClient.connect(cfg1.socketPath);
    cleanups.push(() => cOff.close());
    const hOff = await cOff.hello({ token: readTokenFile(tokenPath(cfg1.socketPath)), name: 'ctrl', consumer: 'c1', optIn: ['slots'] });
    expect(hOff.features).not.toContain('host.slots');
    expect(hOff.optIn).toEqual([]);
    await expect(cOff.hostSlotsStatus()).rejects.toThrow(CommandError);
    await expect(cOff.hostSlotsStatus()).rejects.toMatchObject({ code: 'unsupported' });

    // 2. Keeper-managed gateway (with slotsStatus + configured backend): advertises host.slots, serves host.slots.status & AdminStatus.slots, pushes slots.changed, denies backend keys.
    const dir2 = tmp('aio-slots-on-');
    let current = sampleSlotsStatus({ state: 'steady' });
    const cfg2 = {
      ...resolveConfig(
        { dataDir: dir2, policy: { owners: ['fake:alice'] }, local: { principal: 'me' }, cwd: dir2, backends: { alpha: {} } },
        { env: {}, baseDir: dir2, cwd: dir2, ...reg },
      ),
      socketPath: join(dir2, 'run', 'aio.sock'),
    };
    const gwOn = await Gateway.start({
      config: cfg2,
      ...reg,
      harness: new FakeHarness(),
      slotsStatus: () => current,
      logger: () => {},
    });
    cleanups.push(() => gwOn.stop().then(() => undefined));
    expect(gwOn.adminStatus().slots).toEqual(current);

    const cHost = await LocalClient.connect(cfg2.socketPath);
    cleanups.push(() => cHost.close());
    const received: SlotsChanged[] = [];
    cHost.onSlotsChanged((f) => received.push(f));
    const hOn = await cHost.hello({ token: readTokenFile(tokenPath(cfg2.socketPath)), name: 'ctrl', consumer: 'c1', optIn: ['slots'] });
    expect(hOn.features).toContain('host.slots');
    expect(hOn.optIn).toContain('slots');
    expect(await cHost.hostSlotsStatus()).toEqual(current);

    // Push a status update -> AdminStatus.slots, host.slots.status, and slots.changed all reflect it.
    const next = sampleSlotsStatus({
      state: 'probation',
      activeSlot: 'b',
      currentSymlink: 'a',
      probation: {
        version: '0.2.0',
        fromVersion: '0.1.0',
        irreversible: false,
        startedAt: 1_700_000_100_000,
        endsAt: 1_700_000_700_000,
        remainingMs: 600_000,
        healthyProbes: 1,
        consecutiveMisses: 0,
      },
    });
    current = next;
    gwOn.updateSlotsStatus(next);

    await until(() => received.length === 1);
    expect(received[0]!.type).toBe('slots.changed');
    expect(received[0]!.status).toEqual(next);
    expect(gwOn.adminStatus().slots).toEqual(next);
    expect(await cHost.hostSlotsStatus()).toEqual(next);

    // Backend key is default-denied for host.slots.status (forbidden).
    const keyRes = await cHost.backendsKey('alpha', 'issue');
    const cBackend = await LocalClient.connect(cfg2.socketPath);
    cleanups.push(() => cBackend.close());
    const hBackend = await cBackend.hello({ token: keyRes.key!, name: 'alpha' });
    expect(hBackend.features).not.toContain('host.slots');
    await expect(cBackend.hostSlotsStatus()).rejects.toMatchObject({ code: 'forbidden' });
  });
});
