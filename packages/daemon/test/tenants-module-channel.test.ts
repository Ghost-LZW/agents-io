import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { Type } from '@sinclair/typebox';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChannelModule, HarnessAdapter } from '@agents-io/protocol';
import { FakeChannel, FakeHarness } from '@agents-io/testkit';
import {
  ChannelRegistry,
  ConfigError,
  loadTenantChannelModules,
  type GatewayOptions,
  type TenantContext,
} from '@agents-io/kernel';
import { builtinChannels } from '../src/bundle.js';
import { exitCodeFor, main } from '../src/cli.js';
import { Gateway, loadConfig, loadConfigModules, resolveConfig } from '../src/defaults.js';
import { ACCOUNTS_FILE, ACCOUNT_HELD, Tenants } from '../src/tenants.js';
import { cleanups, tmp, until } from './helpers.js';

const REMOTE = { main: { use: 'remote', machine: 'laptop', target: 'claude-code' } };
const write = (path: string, v: unknown) =>
  writeFileSync(path, typeof v === 'string' ? v : JSON.stringify(v, null, 2) + '\n', { mode: 0o600 });

const errorOf = (f: () => unknown): string => {
  try {
    f();
  } catch (e) {
    return (e as Error).message;
  }
  return '';
};

interface HostOpts {
  raw?: Record<string, unknown>;
  tenants?: Record<string, Record<string, unknown>>;
  env?: Record<string, string>;
  tenantEnvs?: Record<string, string>;
  withListeners?: boolean;
}

async function startHost(o: HostOpts = {}) {
  const dir = tmp('aio-tmc-');
  const configPath = join(dir, 'aio.config.json');
  write(configPath, {
    dataDir: dir,
    harnesses: REMOTE,
    tenants: { ...((o.raw?.tenants as Record<string, unknown>) ?? {}) },
    ...o.raw,
  });
  write(join(dir, '.env.live'), '');
  for (const [name, cfg] of Object.entries(o.tenants ?? {})) {
    const tDir = join(dir, 'tenants', name);
    mkdirSync(tDir, { recursive: true, mode: 0o700 });
    write(join(tDir, 'aio.config.json'), { dataDir: '.', harnesses: REMOTE, ...cfg });
    write(join(tDir, '.env.live'), o.tenantEnvs?.[name] ?? '');
  }
  const registries = await loadConfigModules({ path: configPath, ...(o.env ? { env: o.env } : {}) });
  const config = loadConfig({ path: configPath, ...registries, ...(o.env ? { env: o.env } : {}) });
  const tenants = new Tenants({
    configPath,
    registries,
    print: () => {},
    start: (g: GatewayOptions) => Gateway.start({ ...g, harness: new FakeHarness() as HarnessAdapter }),
  });
  if (o.withListeners) await tenants.startListeners(config);
  const http = tenants.httpFor('', true);
  const gw = await Gateway.start({
    config,
    ...registries,
    console: config.console.enabled,
    harness: new FakeHarness() as HarnessAdapter,
    claimAccounts: tenants.claimFor(''),
    tenantFrames: tenants,
    ...(http ? { http } : {}),
    logger: () => {},
  });
  cleanups.push(async () => {
    await Promise.all([tenants.stopAll(), gw.stop()]);
    await tenants.closeListeners();
  });
  await tenants.attach(gw);
  return { dir, configPath, gw, tenants };
}

const TYPEBOX_URL = pathToFileURL(createRequire(import.meta.url).resolve('@sinclair/typebox')).href;

/** Write a descriptor channel plugin .mjs into `dir` using `@agents-io/testkit`'s FakeChannel via global registry hook. */
function writeDescriptorPlugin(
  dir: string,
  fileName: string,
  opts: {
    type: string;
    ids?: string[];
    hasPlatformAccount?: boolean;
    hasAdmin?: boolean;
    tenantSafeClaim?: boolean;
    extraEntryFields?: string;
    platformAccountExpr?: string;
    stateKey?: string;
  },
): string {
  const file = join(dir, fileName);
  const key = opts.stateKey ?? `desc_${opts.type}_${Math.random().toString(36).slice(2, 8)}`;
  const code = `
import { Type } from ${JSON.stringify(TYPEBOX_URL)};

const store = ((globalThis.__tmcChannels ??= {})[${JSON.stringify(key)}] ??= {});

export const createChannel = {
  type: ${JSON.stringify(opts.type)},
  ${opts.tenantSafeClaim !== undefined ? `tenantSafe: ${opts.tenantSafeClaim},` : ''}
  ${opts.ids ? `ids: ${JSON.stringify(opts.ids)},` : ''}
  ${opts.hasPlatformAccount !== false ? `platformAccount: (e) => ${opts.platformAccountExpr ?? '`${e.baseUrl}:${e.userId}`'},` : ''}
  entry: {
    baseUrl: Type.String(),
    userId: Type.String(),
    authCode: Type.Optional(Type.String({ 'x-credential': true })),
    ${opts.extraEntryFields ?? ''}
  },
  resolve(entry, ctx) {
    return {
      ...entry,
      ...(entry.authCode !== undefined ? { authCode: ctx.substitute(entry.authCode, ctx.where + '.authCode') } : {}),
    };
  },
  create(entry, init) {
    const sent = [];
    const adapter = {
      id: ${JSON.stringify(opts.ids?.[0] ?? opts.type)},
      caps: () => ({
        text: { maxChars: 4000, markdown: 'basic' },
        edit: true,
        buttons: true,
        media: { in: ['image', 'file'], out: ['image', 'file'] },
        voiceOut: 'none',
        threads: true,
        approvals: 'buttons',
        defaultTier: 'card',
        evidence: ['platform_signed'],
        declaresSender: true,
      }),
      async start(ctx) {
        store[entry.account] = {
          entry,
          stateDir: init.stateDir,
          sent,
          inject: (p) => ctx.emit({
            v: 1,
            id: p.id,
            channel: ${JSON.stringify(opts.ids?.[0] ?? opts.type)},
            account: ctx.account,
            conversation: p.conversation,
            sender: p.sender,
            content: [{ type: 'text', text: p.text }],
            replyRoute: { channel: ${JSON.stringify(opts.ids?.[0] ?? opts.type)}, account: ctx.account, conversationId: p.conversation.id },
          }),
        };
        await new Promise((resolve) => ctx.signal.addEventListener('abort', () => resolve(), { once: true }));
      },
      async send(target, msg) {
        sent.push({ target, msg });
        return { messageId: 'm1' };
      },
    };
    return { adapter, config: entry, close: async () => { delete store[entry.account]; } };
  },
  ${
    opts.hasAdmin
      ? `admin: {
    routes: [{
      method: 'GET',
      path: '/api/${opts.type}/ping',
      status: 200,
      response: Type.Object({ pong: Type.Boolean() }),
      handle: () => ({ status: 200, body: { pong: true } }),
    }],
  },`
      : ''
  }
};
export default createChannel;
`;
  writeFileSync(file, code, 'utf8');
  return { file, key } as unknown as string;
}

function writeFactoryPlugin(
  dir: string,
  fileName: string,
  opts: { id: string; exportName?: 'default' | 'createChannel' | 'both' },
): string {
  const file = join(dir, fileName);
  const fnBody = `
(init) => ({
  id: ${JSON.stringify(opts.id)},
  caps: () => ({
    text: { maxChars: 4000, markdown: 'basic' },
    edit: true,
    buttons: true,
    media: { in: ['image', 'file'], out: ['image', 'file'] },
    voiceOut: 'none',
    threads: true,
    approvals: 'buttons',
    defaultTier: 'card',
    evidence: ['platform_signed'],
    declaresSender: true,
  }),
  async start(ctx) {
    await new Promise((resolve) => ctx.signal.addEventListener('abort', () => resolve(), { once: true }));
  },
  async send() { return { messageId: 'm1' }; },
})`;
  const lines: string[] = [];
  if (opts.exportName === 'createChannel' || opts.exportName === 'both') {
    lines.push(`export const createChannel = ${fnBody};`);
  }
  if (opts.exportName === 'default' || opts.exportName === 'both' || opts.exportName === undefined) {
    lines.push(`export default ${fnBody};`);
  }
  writeFileSync(file, lines.join('\n'), 'utf8');
  return file;
}

const getStore = (key: string) => ((globalThis as { __tmcChannels?: Record<string, Record<string, { entry: Record<string, unknown>; inject: (p: unknown) => Promise<{ accepted: boolean }>; sent: unknown[] }>> }).__tmcChannels ?? {})[key] ?? {};

describe('Part 3: deployment-declared module channels, CLI support & TN-6', () => {
  it('ChannelRegistry.with({ add, defaultEvidence }) and ChannelRegistry.platformAccount work uniformly #TN-3 #TN-6', () => {
    const modA: ChannelModule = {
      type: 'custom-a',
      tenantSafe: true,
      entry: {},
      resolve: (e) => e,
      platformAccount: (e) => (typeof e.acct === 'string' ? e.acct : undefined),
      create: () => ({ adapter: new FakeChannel('custom-a') }),
    };
    const modB: ChannelModule = {
      type: 'custom-b',
      tenantSafe: true,
      entry: {},
      resolve: (e) => e,
      create: () => ({ adapter: new FakeChannel('custom-b') }),
    };
    const reg = builtinChannels.with({ add: [modA, modB], defaultEvidence: { 'custom-a': 'caps', 'custom-b': 'ungranted' } });
    expect(reg.defaultEvidence('custom-a')).toBe('caps');
    expect(reg.defaultEvidence('custom-b')).toBe('ungranted');
    expect(reg.platformAccount({ type: 'custom-a', account: 'x', acct: 'acct-1' })).toEqual({ type: 'custom-a', account: 'acct-1' });
    expect(reg.platformAccount({ type: 'custom-b', account: 'x' })).toBeUndefined();
    const regSingle = builtinChannels.with({ add: [modA], defaultEvidence: 'caps' });
    expect(regSingle.defaultEvidence('custom-a')).toBe('caps');
  });

  it('stamps tenantSafe: true, strips admin by default vs keeps with allowAdmin: true, and applies defaultEvidence (ungranted vs caps) #TN-3 #ID-3', async () => {
    const plugDir = tmp('aio-tmc-plug-');
    const key1 = `desc_ungranted_${Date.now()}`;
    const descRes = writeDescriptorPlugin(plugDir, 'chat-a.mjs', {
      type: 'chat-a',
      hasAdmin: true,
      tenantSafeClaim: false, // plugin claims false; host stamps true!
      stateKey: key1,
    }) as unknown as { file: string; key: string };

    const key2 = `desc_caps_${Date.now()}`;
    const desc2Res = writeDescriptorPlugin(plugDir, 'chat-b.mjs', {
      type: 'chat-b',
      hasAdmin: true,
      stateKey: key2,
    }) as unknown as { file: string; key: string };

    const h = await startHost({
      withListeners: true,
      raw: {
        tenants: {
          console: { port: 0 },
          channelModules: [
            { module: descRes.file, tenantSafe: true }, // defaultEvidence omitted -> ungranted; allowAdmin omitted -> stripped
            { module: desc2Res.file, tenantSafe: true, defaultEvidence: 'caps', allowAdmin: true },
          ],
        },
      },
      tenants: {
        alice: {
          policy: { owners: ['chat-a:u1', 'chat-b:u1'] },
          channels: [
            { type: 'chat-a', account: 'a1', baseUrl: 'https://a.example', userId: 'u1' },
            { type: 'chat-b', account: 'b1', baseUrl: 'https://b.example', userId: 'u2' },
          ],
        },
      },
    });

    const aliceGw = h.tenants.gateway('alice')!;
    expect(aliceGw).toBeDefined();
    expect(aliceGw.channelRegistry.get('chat-a')?.tenantSafe).toBe(true);
    expect(aliceGw.channelRegistry.get('chat-a')?.admin).toBeUndefined();
    expect(aliceGw.channelRegistry.get('chat-b')?.admin).toBeDefined();

    // Check admin route stripping vs allowAdmin: true on tenant console
    const consoleUrl = new URL(aliceGw.console!.url);
    const pingA = await fetch(`${consoleUrl.origin}/t/alice/api/chat-a/ping`, {
      headers: { Authorization: `Bearer ${aliceGw.token}` },
    });
    expect(pingA.status).toBe(404);
    const pingB = await fetch(`${consoleUrl.origin}/t/alice/api/chat-b/ping`, {
      headers: { Authorization: `Bearer ${aliceGw.token}` },
    });
    expect(pingB.status).toBe(200);
    expect(await pingB.json()).toEqual({ pong: true });

    // Check defaultEvidence: chat-a (ungranted -> device_only / none) vs chat-b (caps -> platform_signed)
    await until(() => Boolean(getStore(key1).a1) && Boolean(getStore(key2).b1));
    await getStore(key1).a1!.inject({
      id: 'ev-a1',
      sender: { channelUserId: 'u1', evidence: 'platform_signed' },
      conversation: { id: 'dm1', kind: 'dm' },
      text: 'hi a',
    });
    await getStore(key2).b1!.inject({
      id: 'ev-b1',
      sender: { channelUserId: 'u1', evidence: 'platform_signed' },
      conversation: { id: 'dm1', kind: 'dm' },
      text: 'hi b',
    });
    await until(() => aliceGw.records.verify('channel:chat-a/ev-a1').found && aliceGw.records.verify('channel:chat-b/ev-b1').found);
    expect(aliceGw.records.verify('channel:chat-a/ev-a1').records[0]).toMatchObject({ evidence: 'none', principal: null });
    expect(aliceGw.records.verify('channel:chat-b/ev-b1').records[0]).toMatchObject({ evidence: 'platform_signed', principal: 'chat-b:u1' });

    // Entry without tenantSafe: true is NOT exposed to non-local tenants, even when the plugin itself claims tenantSafe: true
    const unsafeDir = tmp('aio-tmc-unsafe-');
    const unsafeRes = writeDescriptorPlugin(unsafeDir, 'unsafe.mjs', { type: 'chat-unsafe', tenantSafeClaim: true }) as unknown as { file: string };
    const loadedOmitted = await loadTenantChannelModules([{ module: unsafeRes.file }], { baseDir: unsafeDir });
    expect(loadedOmitted.modules).toEqual([]);
    const loadedFalse = await loadTenantChannelModules([{ module: unsafeRes.file, tenantSafe: false }], { baseDir: unsafeDir });
    expect(loadedFalse.modules).toEqual([]);
  });

  it('Round 2 P0-1 coexistence: default tenant type: "module" descriptor with ids set coexists with host tenants.channelModules without reservedIds collision #TN-3 #TN-6', async () => {
    const plugDir = tmp('aio-tmc-coex-');
    const key = `desc_coex_${Date.now()}`;
    const descRes = writeDescriptorPlugin(plugDir, 'custom-chat.mjs', {
      type: 'custom-chat',
      ids: ['custom-chat'],
      stateKey: key,
    }) as unknown as { file: string; key: string };

    const h = await startHost({
      raw: {
        channels: [
          { type: 'module', module: descRes.file, account: 'host-acct', config: { baseUrl: 'https://host.example', userId: 'u-host' } },
        ],
        tenants: {
          channelModules: [
            { module: descRes.file, tenantSafe: true, defaultEvidence: 'caps' },
          ],
        },
      },
      tenants: {
        alice: {
          channels: [
            { type: 'custom-chat', account: 'alice-acct', baseUrl: 'https://alice.example', userId: 'u-alice' },
          ],
        },
      },
    });

    // Default tenant did NOT register 'custom-chat' in its own ChannelRegistry (so reservedIds never blocked type: 'module')
    expect(h.gw.channelRegistry.get('custom-chat')).toBeUndefined();
    expect(h.gw.channelRegistry.reservedIds).not.toContain('custom-chat');
    // Both default tenant's type: 'module' and alice's custom-chat started cleanly!
    await until(() => Boolean(getStore(key)['host-acct']) && Boolean(getStore(key)['alice-acct']));
    expect(h.tenants.gateway('alice')?.adminStatus().channels.find((c) => c.id === 'custom-chat')).toMatchObject({ state: 'running', account: 'alice-acct' });
  });

  it('non-local tenant still refuses type: "module", host paths, and channels[].evidence #TN-3 #ID-3', async () => {
    const plugDir = tmp('aio-tmc-refuse-');
    const pathDesc = join(plugDir, 'path-desc.mjs');
    writeFileSync(
      pathDesc,
      `
import { Type } from ${JSON.stringify(TYPEBOX_URL)};
export const createChannel = {
  type: 'path-plug',
  platformAccount: () => 'acct-1',
  entry: { file: Type.String() },
  resolve: (e, ctx) => ({ ...e, file: ctx.path(e.file) }),
  create: () => ({ adapter: { id: 'path-plug', caps: () => ({ evidence: ['none'], declaresSender: false, delivery: 'text', maxTextLength: 100 }), start: () => () => {}, send: async () => ({ messageId: 'm1' }) } }),
};
export default createChannel;
`,
      'utf8',
    );
    const loaded = await loadTenantChannelModules([{ module: pathDesc, tenantSafe: true }], { baseDir: plugDir });
    const nonLocalReg = builtinChannels.with({ add: loaded.modules, defaultEvidence: loaded.defaultEvidence });
    const carol: TenantContext = { name: 'carol', local: false };

    expect(errorOf(() => resolveConfig({ harnesses: REMOTE, channels: [{ type: 'module', module: pathDesc }] }, { env: {}, baseDir: '/tmp/carol', tenant: carol, channelRegistry: nonLocalReg }))).toContain('TN-3');
    expect(errorOf(() => resolveConfig({ harnesses: REMOTE, channels: [{ type: 'path-plug', file: './local.txt' }] }, { env: {}, baseDir: '/tmp/carol', tenant: carol, channelRegistry: nonLocalReg }))).toContain('a path on the host (TN-3');
    expect(errorOf(() => resolveConfig({ harnesses: REMOTE, channels: [{ type: 'lark-bot', evidence: ['platform_signed'], config: { appId: 'a', appSecret: 'env:S' } }] }, { env: { S: 'x' }, baseDir: '/tmp/carol', tenant: carol, channelRegistry: nonLocalReg }))).toContain('channels[0].evidence');
  });

  it('aio --tenant <name> sessions|executor|backend|console-link|requests|answer works when tenant configures an installed module channel type #TN-3', async () => {
    const plugDir = tmp('aio-tmc-cli-');
    const descRes = writeDescriptorPlugin(plugDir, 'cli-plug.mjs', { type: 'cli-plug' }) as unknown as { file: string };
    const h = await startHost({
      withListeners: true,
      raw: {
        tenants: {
          console: { port: 0 },
          channelModules: [{ module: descRes.file, tenantSafe: true }],
        },
      },
      tenants: {
        alice: {
          channels: [{ type: 'cli-plug', account: 'a1', baseUrl: 'https://cli.example', userId: 'u1' }],
        },
      },
    });

    const out: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => void out.push(a.map(String).join(' ')));
    vi.spyOn(process.stdout, 'write').mockImplementation((chunk: unknown) => {
      out.push(String(chunk));
      return true;
    });
    vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(await main(['--config', h.configPath, '--tenant', 'alice', 'sessions', '--json'], {})).toBe(0);
      expect(JSON.parse(out.join('\n'))).toBeInstanceOf(Array);

      out.length = 0;
      expect(await main(['--config', h.configPath, '--tenant', 'alice', 'console-link'], {})).toBe(0);
      expect(out.join('\n')).toContain('/t/alice/#login=');

      out.length = 0;
      expect(await main(['--config', h.configPath, '--tenant', 'alice', 'executor', 'list', '--json'], {})).toBe(0);
      expect(JSON.parse(out.join('\n'))).toHaveProperty('machines');

      out.length = 0;
      expect(await main(['--config', h.configPath, '--tenant', 'alice', 'backend', 'list', '--json'], {})).toBe(0);
      expect(JSON.parse(out.join('\n'))).toHaveProperty('backends');

      out.length = 0;
      expect(await main(['--config', h.configPath, '--tenant', 'alice', 'requests', '--json'], {})).toBe(0);
      expect(JSON.parse(out.join('\n'))).toHaveProperty('requests');

      // `answer` connects to alice's socket and queries alice's daemon (rejects with "no session or run", never failing config validation)
      await expect(
        main(['--config', h.configPath, '--tenant', 'alice', 'answer', 'local:main', 'req-missing', '--allow', '--json'], {}),
      ).rejects.toThrow(/no session or run "local:main"/);

      // Also verify commands that call loadConfig on the tenant file (e.g., stop --dry-run uses sessionOf -> configAsync)
      out.length = 0;
      expect(await main(['--config', h.configPath, '--tenant', 'alice', 'stop', '--dry-run', '--json'], {})).toBe(0);
      expect(JSON.parse(out.join('\n'))).toMatchObject({ dryRun: true, sessionKey: 'local:main' });
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('TN-6: default-tenant descriptor AND factory type: "module" collide with named tenant <type> in accounts.json, and named tenants collide with each other #TN-6', async () => {
    const plugDir = tmp('aio-tmc-tn6-');
    const descRes = writeDescriptorPlugin(plugDir, 'desc-tn6.mjs', { type: 'tn6-desc' }) as unknown as { file: string };
    const factoryFile = writeFactoryPlugin(plugDir, 'fact-tn6.mjs', { id: 'tn6-fact', exportName: 'default' });

    const h = await startHost({
      raw: {
        channels: [
          {
            type: 'module',
            module: descRes.file,
            account: 'host-d',
            config: { baseUrl: 'https://shared.example', userId: 'u1' },
          },
          {
            type: 'module',
            module: factoryFile,
            account: 'host-f',
            config: { workspace: 'ws1', botId: 'bot1' },
          },
        ],
        tenants: {
          channelModules: [
            { module: descRes.file, tenantSafe: true },
            { module: factoryFile, export: 'default', type: 'tn6-fact', tenantSafe: true, accountFields: ['workspace', 'botId'] },
          ],
        },
      },
      tenants: {
        alice: {
          channels: [
            // Collides with default tenant's type: "module" descriptor!
            { type: 'tn6-desc', account: 'alice-d', baseUrl: 'https://shared.example', userId: 'u1' },
            // Collides with default tenant's type: "module" factory!
            { type: 'tn6-fact', account: 'alice-f', config: { workspace: 'ws1', botId: 'bot1' } },
            // Unique account claimed by alice:
            { type: 'tn6-desc', account: 'alice-ok', baseUrl: 'https://alice.example', userId: 'u2' },
          ],
        },
        erin: {
          channels: [
            // Collides with alice's unique account!
            { type: 'tn6-desc', account: 'erin-dup', baseUrl: 'https://alice.example', userId: 'u2' },
          ],
        },
      },
    });

    const claims = JSON.parse(readFileSync(join(h.dir, 'tenants', ACCOUNTS_FILE), 'utf8')).accounts as Array<{ type: string; account: string; tenant: string }>;
    expect(claims).toEqual([
      { type: 'tn6-desc', account: 'https://alice.example:u2', tenant: 'alice' },
      { type: 'tn6-desc', account: 'https://shared.example:u1', tenant: '' },
      { type: 'tn6-fact', account: 'ws1:bot1', tenant: '' },
    ]);

    const aliceRefused = h.tenants.gateway('alice')!.refusedAccounts();
    expect(aliceRefused.get('tn6-desc (alice-d)')).toBe(ACCOUNT_HELD);
    expect(aliceRefused.get('tn6-fact (alice-f)')).toBe(ACCOUNT_HELD);
    expect(aliceRefused.has('tn6-desc (alice-ok)')).toBe(false);

    const erinRefused = h.tenants.gateway('erin')!.refusedAccounts();
    expect(erinRefused.get('tn6-desc (erin-dup)')).toBe(ACCOUNT_HELD);

    // Releasing alice lets erin claim it on apply
    await h.tenants.remove('alice', true);
    const applied = await h.tenants.apply('erin');
    expect(applied.action).toBe('channels');
    expect(h.tenants.gateway('erin')!.refusedAccounts().size).toBe(0);
  });

  it('fail-closed on unclaimed deployment-installed module channel in resolveChannels, PUT /api/config, and Gateway.startChannels unless allowUnclaimed: true #TN-6', async () => {
    const plugDir = tmp('aio-tmc-unclaimed-');
    const unclaimedDesc = writeDescriptorPlugin(plugDir, 'unclaimed.mjs', {
      type: 'unclaimed-chat',
      hasPlatformAccount: false,
    }) as unknown as { file: string };
    const allowUnclaimedDesc = writeDescriptorPlugin(plugDir, 'allowed-unclaimed.mjs', {
      type: 'allowed-unclaimed',
      hasPlatformAccount: false,
    }) as unknown as { file: string };
    const factoryFile = writeFactoryPlugin(plugDir, 'fact-unclaimed.mjs', { id: 'fact-unclaimed' });

    const h = await startHost({
      withListeners: true,
      raw: {
        tenants: {
          console: { port: 0 },
          channelModules: [
            { module: unclaimedDesc.file, tenantSafe: true },
            { module: allowUnclaimedDesc.file, tenantSafe: true, allowUnclaimed: true },
            { module: factoryFile, type: 'fact-unclaimed', tenantSafe: true, accountFields: ['workspace'] },
          ],
        },
      },
      tenants: {
        alice: {
          channels: [{ type: 'allowed-unclaimed', account: 'ok', baseUrl: 'https://x', userId: 'u1' }],
        },
        bob: {
          // Unclaimed descriptor configured directly -> fails in prepare/resolveChannels
          channels: [{ type: 'unclaimed-chat', account: 'bad', baseUrl: 'https://x', userId: 'u1' }],
        },
      },
    });

    const aliceGw = h.tenants.gateway('alice')!;
    expect(aliceGw).toBeDefined();
    expect(h.tenants.list().find((t) => t.name === 'bob')).toMatchObject({
      state: 'failed',
      reason: expect.stringContaining('has no platformAccount'),
    });

    // PUT /api/config on alice's console rejects unclaimed module channel AND factory with missing accountFields
    const consoleUrl = new URL(aliceGw.console!.url);
    const putUnclaimed = await fetch(`${consoleUrl.origin}/t/alice/api/config`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${aliceGw.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        config: {
          dataDir: '.',
          harnesses: REMOTE,
          channels: [{ type: 'unclaimed-chat', account: 'bad', baseUrl: 'https://x', userId: 'u1' }],
        },
      }),
    });
    expect(putUnclaimed.status).toBe(422);
    const putBody = (await putUnclaimed.json()) as { valid: boolean; issues: Array<{ path: string; message: string }> };
    expect(putBody.valid).toBe(false);
    expect(putBody.issues.some((i) => i.path === '/channels/0' && i.message.includes('has no platformAccount'))).toBe(true);

    // PUT /api/config also rejects factory missing its configured accountFields (empty/missing workspace)
    const putMissingField = await fetch(`${consoleUrl.origin}/t/alice/api/config`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${aliceGw.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        config: {
          dataDir: '.',
          harnesses: REMOTE,
          channels: [{ type: 'fact-unclaimed', account: 'bad', config: {} }],
        },
      }),
    });
    expect(putMissingField.status).toBe(422);

    // PUT /api/config ALSO refuses channels[].evidence on non-local tenant (#TN-3 #ID-3)
    const putEvidence = await fetch(`${consoleUrl.origin}/t/alice/api/config`, {
      method: 'PUT',
      headers: { Authorization: `Bearer ${aliceGw.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        config: {
          dataDir: '.',
          harnesses: REMOTE,
          channels: [{ type: 'allowed-unclaimed', account: 'ok', evidence: ['platform_signed'], baseUrl: 'https://x', userId: 'u1' }],
        },
      }),
    });
    expect(putEvidence.status).toBe(422);
    const evBody = (await putEvidence.json()) as { issues: Array<{ code: string; message: string }> };
    expect(evBody.issues.some((i) => i.code === 'refused' && i.message.includes('channels[0].evidence'))).toBe(true);

    // Defense-in-depth in Gateway.startChannels if resolveChannels was bypassed
    const loaded = await loadTenantChannelModules([{ module: unclaimedDesc.file, tenantSafe: true }], { baseDir: plugDir });
    const reg = builtinChannels.with({ add: loaded.modules, defaultEvidence: loaded.defaultEvidence });
    const rawDir = tmp('aio-tmc-did-');
    const resolvedBase = resolveConfig({ dataDir: '.', harnesses: REMOTE }, { env: {}, baseDir: rawDir, tenant: { name: 'carol', local: false }, channelRegistry: reg });
    await expect(
      Gateway.start({
        config: {
          ...resolvedBase,
          channels: [{ type: 'unclaimed-chat', account: 'bypass', baseUrl: 'https://x', userId: 'u1' } as never],
        },
        channelRegistry: reg,
        harness: new FakeHarness() as HarnessAdapter,
        logger: () => {},
      }),
    ).rejects.toThrow(/has no platformAccount/);
  });

  it('SE-1: rejects secret-named accountFields in resolveConfig & loadTenantChannelModules, and rejects x-credential fields on descriptors #SE-1 #TN-6', async () => {
    const plugDir = tmp('aio-tmc-se1-');
    const factoryFile = writeFactoryPlugin(plugDir, 'fact-se1.mjs', { id: 'fact-se1' });
    const descRes = writeDescriptorPlugin(plugDir, 'desc-se1.mjs', {
      type: 'desc-se1',
      hasPlatformAccount: false,
    }) as unknown as { file: string };

    // Secret-named keys (including case variants and dotted paths) rejected by resolveConfig on host config
    for (const badKey of ['token', 'apiKey', 'API_KEY', 'Auth.Token', 'MyPassword', 'PRIVATE_KEY', 'secret', 'password', 'auth.pass']) {
      expect(
        errorOf(() =>
          resolveConfig(
            {
              harnesses: REMOTE,
              tenants: {
                channelModules: [{ module: factoryFile, type: 'fact-se1', tenantSafe: true, accountFields: [badKey] }],
              },
            },
            { env: {}, baseDir: plugDir },
          ),
        ),
      ).toContain('matches secret-key rule SE-1');
    }

    // Nested `x-credential: true` schema field (`nested.authCode`) rejected at load/wrap time
    const nestedDescRes = writeDescriptorPlugin(plugDir, 'desc-nested-se1.mjs', {
      type: 'desc-nested-se1',
      hasPlatformAccount: false,
      extraEntryFields: `nested: Type.Optional(Type.Object({ authCode: Type.String({ 'x-credential': true }) })),`,
    }) as unknown as { file: string };
    await expect(
      loadTenantChannelModules(
        [{ module: nestedDescRes.file, tenantSafe: true, accountFields: ['baseUrl', 'nested.authCode'] }],
        { baseDir: plugDir },
      ),
    ).rejects.toThrow(/marked as a credential \(SE-1\)/);

    // Non-secret-looking field marked `x-credential: true` (`authCode`) rejected at load/wrap time
    await expect(
      loadTenantChannelModules(
        [{ module: descRes.file, tenantSafe: true, accountFields: ['baseUrl', 'authCode'] }],
        { baseDir: plugDir },
      ),
    ).rejects.toThrow(/marked as a credential \(SE-1\)/);

    // POST /t/alice/api/config/validate also rejects unclaimed module channel & channels[].evidence
    const unclaimedRes = writeDescriptorPlugin(plugDir, 'desc-val-unclaimed.mjs', {
      type: 'desc-val-unclaimed',
      hasPlatformAccount: false,
    }) as unknown as { file: string };
    const hVal = await startHost({
      withListeners: true,
      raw: {
        tenants: {
          console: { port: 0 },
          channelModules: [{ module: unclaimedRes.file, tenantSafe: true }],
        },
      },
      tenants: { alice: {} },
    });
    const aliceValGw = hVal.tenants.gateway('alice')!;
    const valOrigin = new URL(aliceValGw.console!.url).origin;
    const valRes = await fetch(`${valOrigin}/t/alice/api/config/validate`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${aliceValGw.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        config: {
          dataDir: '.',
          harnesses: REMOTE,
          channels: [{ type: 'desc-val-unclaimed', account: 'a', evidence: ['platform_signed'], baseUrl: 'https://x', userId: 'u' }],
        },
      }),
    });
    expect(valRes.status).toBe(200);
    const valBody = (await valRes.json()) as { valid: boolean; issues: Array<{ code: string; message: string }> };
    expect(valBody.valid).toBe(false);
    expect(valBody.issues.some((i) => i.code === 'refused' && i.message.includes('channels[0].evidence'))).toBe(true);
  });

  it('prepareAll() validates tenants.channelModules read-only #TN-3 #TN-6', async () => {
    const plugDir = tmp('aio-tmc-prep-');
    const descRes = writeDescriptorPlugin(plugDir, 'prep-plug.mjs', { type: 'prep-plug' }) as unknown as { file: string };

    const dir = tmp('aio-tmc-prephost-');
    const configPath = join(dir, 'aio.config.json');
    write(configPath, {
      dataDir: dir,
      harnesses: REMOTE,
      tenants: {
        channelModules: [{ module: descRes.file, tenantSafe: true }],
      },
    });
    write(join(dir, '.env.live'), '');
    mkdirSync(join(dir, 'tenants', 'alice'), { recursive: true, mode: 0o700 });
    write(join(dir, 'tenants', 'alice', 'aio.config.json'), {
      dataDir: '.',
      harnesses: REMOTE,
      channels: [{ type: 'prep-plug', account: 'a1', baseUrl: 'https://prep.example', userId: 'u1' }],
    });
    write(join(dir, 'tenants', 'alice', '.env.live'), '');

    const supOk = new Tenants({ configPath, readOnly: true });
    const res = await supOk.prepareAll();
    expect(res).toEqual({ tenants: ['alice'], failed: [] });
    // Read-only: accounts.json and alice log.sqlite were NOT created
    expect(existsSync(join(dir, 'tenants', ACCOUNTS_FILE))).toBe(false);
    expect(existsSync(join(dir, 'tenants', 'alice', 'log.sqlite'))).toBe(false);

    // Invalid tenants.channelModules (missing file) fails prepareAll()
    write(configPath, {
      dataDir: dir,
      harnesses: REMOTE,
      tenants: {
        channelModules: [{ module: join(plugDir, 'missing.mjs'), tenantSafe: true }],
      },
    });
    const supBad = new Tenants({ configPath, readOnly: true });
    await expect(supBad.prepareAll()).rejects.toThrow(ConfigError);
  });

  it('descriptor without platformAccount uses accountFields fallback across default type: "module" and named tenant <type>; factory export: undefined matches export: "default" #TN-6', async () => {
    const plugDir = tmp('aio-tmc-edge-');
    const descNoPa = writeDescriptorPlugin(plugDir, 'desc-nopa.mjs', {
      type: 'desc-nopa',
      hasPlatformAccount: false,
    }) as unknown as { file: string };
    const factoryDefaultOnly = writeFactoryPlugin(plugDir, 'fact-def.mjs', { id: 'fact-def', exportName: 'default' });

    const h = await startHost({
      raw: {
        channels: [
          { type: 'module', module: descNoPa.file, account: 'hd', config: { baseUrl: 'https://d.example', userId: 'u9' } },
          // Default omits `export`, while tenants.channelModules specifies `export: 'default'`
          { type: 'module', module: factoryDefaultOnly, account: 'hf', config: { workspace: 'ws-def' } },
        ],
        tenants: {
          channelModules: [
            { module: descNoPa.file, tenantSafe: true, accountFields: ['baseUrl', 'userId'] },
            { module: factoryDefaultOnly, export: 'default', type: 'fact-def', tenantSafe: true, accountFields: ['workspace'] },
          ],
        },
      },
      tenants: {
        alice: {
          channels: [
            { type: 'desc-nopa', account: 'ad', baseUrl: 'https://d.example', userId: 'u9' },
            { type: 'fact-def', account: 'af', config: { workspace: 'ws-def' } },
          ],
        },
      },
    });

    const aliceRefused = h.tenants.gateway('alice')!.refusedAccounts();
    expect(aliceRefused.get('desc-nopa (ad)')).toBe(ACCOUNT_HELD);
    expect(aliceRefused.get('fact-def (af)')).toBe(ACCOUNT_HELD);
  });

  it('P0-1 regression: non-tenantSafe host entry with x-credential accountFields never leaks secret into accounts.json #SE-1 #TN-6', async () => {
    const plugDir = tmp('aio-tmc-p01-');
    const descRes = writeDescriptorPlugin(plugDir, 'p01-desc.mjs', {
      type: 'p01-desc',
      hasPlatformAccount: false,
    }) as unknown as { file: string };
    const SECRET_VAL = 'super-secret-auth-code-never-in-accounts-json';

    const h = await startHost({
      env: { SECRET_AUTH_CODE: SECRET_VAL },
      raw: {
        channels: [
          {
            type: 'module',
            module: descRes.file,
            account: 'host-p01',
            config: { baseUrl: 'https://p01.example', userId: 'u1', authCode: 'env:SECRET_AUTH_CODE' },
          },
        ],
        tenants: {
          channelModules: [
            { module: descRes.file, type: 'p01-desc', tenantSafe: false, accountFields: ['baseUrl', 'authCode'] },
          ],
        },
      },
      tenants: { alice: {} },
    });

    const accountsText = readFileSync(join(h.dir, 'tenants', ACCOUNTS_FILE), 'utf8');
    expect(accountsText).not.toContain(SECRET_VAL);
    expect(accountsText).not.toContain('p01-desc');
  });

  it('P1-1 regression: readConfigField has no implicit obj.config fallback and accountFields:["baseUrl","account"] collides across default and named tenant #SE-1 #TN-6', async () => {
    const plugDir = tmp('aio-tmc-p11-');
    // Descriptor with top-level `account` and nested `config: Type.Object({ authCode: Type.String({ "x-credential": true }) })`
    const asymFile = join(plugDir, 'p11-asym.mjs');
    writeFileSync(
      asymFile,
      `
import { Type } from ${JSON.stringify(TYPEBOX_URL)};
export const createChannel = {
  type: 'p11-asym',
  entry: {
    baseUrl: Type.String(),
    userId: Type.String(),
    authCode: Type.Optional(Type.String()),
    config: Type.Optional(Type.Object({ authCode: Type.String({ 'x-credential': true }) })),
  },
  resolve: (e, ctx) => ({
    ...e,
    ...(e.config?.authCode ? { config: { authCode: ctx.substitute(e.config.authCode, ctx.where + '.config.authCode') } } : {}),
  }),
  create: () => ({
    adapter: {
      id: 'p11-asym',
      caps: () => ({ text: { maxChars: 4000, markdown: 'basic' }, edit: true, buttons: true, media: { in: ['image'], out: ['image'] }, voiceOut: 'none', threads: true, approvals: 'buttons', defaultTier: 'card', evidence: ['platform_signed'], declaresSender: true }),
      async start(ctx) { await new Promise((r) => ctx.signal.addEventListener('abort', () => r(), { once: true })); },
      async send() { return { messageId: 'm1' }; },
    },
  }),
};
export default createChannel;
`,
      'utf8',
    );
    const SECRET_VAL = 'nested-secret-auth-code';
    const hAsym = await startHost({
      env: { P11_SECRET: SECRET_VAL },
      raw: {
        channels: [
          {
            type: 'module',
            module: asymFile,
            account: 'hd',
            config: { baseUrl: 'https://p11.example', userId: 'u1', config: { authCode: 'env:P11_SECRET' } },
          },
        ],
        tenants: {
          channelModules: [
            // `authCode` is absent at top level; without implicit obj.config fallback, readConfigField returns undefined (must not leak config.authCode)
            { module: asymFile, tenantSafe: true, allowUnclaimed: true, accountFields: ['authCode'] },
          ],
        },
      },
      tenants: { alice: {} },
    });
    expect(readFileSync(join(hAsym.dir, 'tenants', ACCOUNTS_FILE), 'utf8')).not.toContain(SECRET_VAL);

    // `accountFields: ['baseUrl', 'account']` matches identically on default type: 'module' and named tenant <type>
    const descRes = writeDescriptorPlugin(plugDir, 'p11-acct.mjs', {
      type: 'p11-acct',
      hasPlatformAccount: false,
    }) as unknown as { file: string };
    const hAcct = await startHost({
      raw: {
        channels: [
          { type: 'module', module: descRes.file, account: 'shared-lbl', config: { baseUrl: 'https://lbl.example', userId: 'u1' } },
        ],
        tenants: {
          channelModules: [
            { module: descRes.file, tenantSafe: true, accountFields: ['baseUrl', 'account'] },
          ],
        },
      },
      tenants: {
        alice: {
          channels: [{ type: 'p11-acct', account: 'shared-lbl', baseUrl: 'https://lbl.example', userId: 'u2' }],
        },
      },
    });
    expect(hAcct.tenants.gateway('alice')!.refusedAccounts().get('p11-acct (shared-lbl)')).toBe(ACCOUNT_HELD);
  });

  it('P1-2 & P1-3 regression: runtime tenants.channelModules edit restarts running tenant & re-claims default; tenants.local collides and ignores bad host channelModules in CLI #TN-3 #TN-6', async () => {
    const plugDir = tmp('aio-tmc-p12-');
    const factFile = writeFactoryPlugin(plugDir, 'p12-fact.mjs', { id: 'p12-fact' });
    const descRes = writeDescriptorPlugin(plugDir, 'p12-desc.mjs', { type: 'p12-desc' }) as unknown as { file: string };

    // 1. Host starts WITHOUT tenants.channelModules, while default has a factory type: 'module' channel, and alice is running
    const h = await startHost({
      raw: {
        channels: [
          { type: 'module', module: factFile, account: 'hf', config: { workspace: 'ws-live' } },
        ],
        tenants: {
          local: ['local-t'],
        },
      },
      tenants: {
        alice: {},
        'local-t': {
          channels: [
            { type: 'module', module: factFile, account: 'lf', config: { workspace: 'ws-local' } },
          ],
        },
      },
    });

    // 2. Host adds tenants.channelModules at runtime, and alice updates config to use both p12-desc and p12-fact
    write(h.configPath, {
      dataDir: h.dir,
      harnesses: REMOTE,
      channels: [{ type: 'module', module: factFile, account: 'hf', config: { workspace: 'ws-live' } }],
      tenants: {
        local: ['local-t'],
        channelModules: [
          { module: descRes.file, tenantSafe: true },
          { module: factFile, type: 'p12-fact', tenantSafe: true, accountFields: ['workspace'] },
        ],
      },
    });
    write(join(h.dir, 'tenants', 'alice', 'aio.config.json'), {
      dataDir: '.',
      harnesses: REMOTE,
      channels: [
        { type: 'p12-desc', account: 'a1', baseUrl: 'https://live.example', userId: 'u1' },
        // Tries to claim both default's 'ws-live' and local-t's 'ws-local'
        { type: 'p12-fact', account: 'a-host', config: { workspace: 'ws-live' } },
        { type: 'p12-fact', account: 'a-local', config: { workspace: 'ws-local' } },
      ],
    });
    const beforeGw = h.tenants.gateway('alice');
    const applied = await h.tenants.apply('alice');
    expect(applied.action).toBe('restarted');
    expect(h.tenants.gateway('alice')).not.toBe(beforeGw);
    const aliceRefused = h.tenants.gateway('alice')!.refusedAccounts();
    expect(aliceRefused.get('p12-fact (a-host)')).toBe(ACCOUNT_HELD);

    // P1-2: local-t's type: 'module' factory channel also collides with a non-local tenant when prepared
    mkdirSync(join(h.dir, 'tenants', 'bob'), { recursive: true, mode: 0o700 });
    write(join(h.dir, 'tenants', 'bob', 'aio.config.json'), {
      dataDir: '.',
      harnesses: REMOTE,
      channels: [{ type: 'p12-fact', account: 'b-local', config: { workspace: 'ws-local' } }],
    });
    write(join(h.dir, 'tenants', 'bob', '.env.live'), '');
    // Verify local-t claim is in accounts.json once tenants.local restarts/attaches with channelModules
    await h.tenants.stop('local-t');
    await h.tenants.apply('local-t');
    await h.tenants.apply('bob');
    expect(h.tenants.gateway('bob')!.refusedAccounts().get('p12-fact (b-local)')).toBe(ACCOUNT_HELD);

    // P1-3: if host channelModules has an unrelated bad entry, local-t CLI still succeeds (never loads host channelModules for local tenants)
    // while non-local alice fails with ConfigError (exitCode 2) when loading config
    write(h.configPath, {
      dataDir: h.dir,
      harnesses: REMOTE,
      tenants: {
        local: ['local-t'],
        channelModules: [{ module: join(plugDir, 'does-not-exist.mjs'), tenantSafe: true }],
      },
    });
    const out: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => void out.push(a.map(String).join(' ')));
    vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      expect(await main(['--config', h.configPath, '--tenant', 'local-t', 'stop', '--dry-run', '--json'], {})).toBe(0);
      const err = await main(['--config', h.configPath, '--tenant', 'alice', 'stop', '--dry-run', '--json'], {}).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(ConfigError);
      expect(exitCodeFor(err)).toBe(2);
    } finally {
      vi.restoreAllMocks();
    }
  });
});
