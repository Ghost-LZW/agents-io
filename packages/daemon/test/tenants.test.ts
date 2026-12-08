import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Type } from '@sinclair/typebox';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AdminContext, ChannelModule, HarnessAdapter, ModuleManifest } from '@agents-io/protocol';
import { FakeChannel, FakeHarness } from '@agents-io/testkit';
import { ChannelRegistry, LocalClient, ModuleRegistry, readTokenFile, tokenPath, type GatewayOptions, type TenantContext } from '@agents-io/kernel';
import { builtinChannels, builtinHarnesses, builtinModules } from '../src/bundle.js';
import { main } from '../src/cli.js';
import { ConfigStore, Gateway, loadConfig, resolveConfig } from '../src/defaults.js';
import { ACCOUNTS_FILE, ACCOUNT_HELD, ACCOUNT_UNKNOWN, Tenants } from '../src/tenants.js';
import { cleanups, tmp } from './helpers.js';

const REMOTE = { main: { use: 'remote', machine: 'laptop', target: 'claude-code' } };
const lark = (appId: string, account?: string) => ({ type: 'lark-bot', ...(account ? { account } : {}), config: { appId, appSecret: 'env:LARK_SECRET' } });
const carol: TenantContext = { name: 'carol', local: false };
const write = (path: string, v: unknown) => writeFileSync(path, typeof v === 'string' ? v : JSON.stringify(v, null, 2) + '\n', { mode: 0o600 });
const errorOf = (f: () => unknown): string => {
  try {
    f();
  } catch (e) {
    return (e as Error).message;
  }
  return '';
};

/** A tenant's config resolved as its kernel reads it (built-in registries unless given). */
function asTenant(raw: Record<string, unknown>, o: { local?: boolean; env?: Record<string, string>; moduleRegistry?: ModuleRegistry; channelRegistry?: ChannelRegistry } = {}) {
  return resolveConfig({ harnesses: REMOTE, ...raw }, { env: o.env ?? {}, baseDir: '/srv/aio/tenants/carol', tenant: { name: 'carol', local: o.local === true }, ...(o.moduleRegistry ? { moduleRegistry: o.moduleRegistry } : {}), ...(o.channelRegistry ? { channelRegistry: o.channelRegistry } : {}) });
}

describe('TN-3: what a tenant\'s config may say', () => {
  const refused: [string, Record<string, unknown>][] = [
    ['modules', { modules: [{ module: './plugin.js' }] }],
    ['dataDir', { dataDir: '/srv/other' }],
    ['logPath', { logPath: 'log.sqlite' }],
    ['socketPath', { socketPath: 'aio.sock' }],
    ['cwd', { cwd: '/' }],
    ['blobs.dir', { blobs: { dir: 'b' } }],
    ['host.tokenFile', { host: { tokenFile: 'token' } }],
    ['console', { console: { port: 1 } }],
    ['agents.a.cwd', { agents: { a: { harness: 'main', cwd: '/' } } }],
    ['agents.a.instructionsFile', { agents: { a: { harness: 'main', instructionsFile: 'AGENTS.md' } } }],
    ['channels[0].type', { channels: [{ type: 'bridge', id: 'b', command: 'sh' }] }],
    ['channels[0].type', { channels: [{ type: 'provider', id: 'p', command: 'sh' }] }],
    ['channels[0].type', { channels: [{ type: 'http-webhook', port: 1 }] }],
    ['channels[0].type', { channels: [{ type: 'persona', port: 1 }] }],
    ['channels[0].type', { channels: [{ type: 'module', module: './channel.js' }] }],
    ['harnesses.h.use', { harnesses: { h: { use: 'claude-code' } } }],
    ['harnesses.h.use', { harnesses: { h: { use: 'codex' } } }],
    ['harnesses.h.use', { harnesses: { h: { use: 'module', module: './harness.js' } } }],
    ['harness', { harness: { use: 'claude-code' } }],
    ['nativeDispatch', { nativeDispatch: {} }],
    ['externalMcp', { externalMcp: {} }],
    ['agUi', { agUi: {} }],
    ['executors.listen', { executors: { listen: { port: 7443 } } }],
    ['executors.publicUrl', { executors: { publicUrl: 'http://h:1' } }],
    ['executors.local', { executors: { local: true } }],
  ];

  it.each(refused)('%s is refused, naming the key; a tenant in tenants.local may write it #TN-3', (key, raw) => {
    const msg = errorOf(() => asTenant(raw));
    expect(msg).toContain(`${key}:`);
    expect(msg).toContain('TN-3');
    // Lifted for a tenant trusted like the operator: whatever else is wrong with the file, not TN-3.
    expect(errorOf(() => asTenant(raw, { local: true }))).not.toContain('TN-3');
  });

  it('`tenants` is the host\'s own: refused in any tenant\'s config, local too #TN-3', () => {
    expect(errorOf(() => asTenant({ tenants: {} }))).toContain('tenants: only the host');
    expect(errorOf(() => asTenant({ tenants: {} }, { local: true }))).toContain('tenants: only the host');
  });

  it('the harness a file without `harnesses` gets runs on the host: refused; so is a module on by default or a channel type that is not tenantSafe #TN-3', () => {
    expect(errorOf(() => resolveConfig({}, { env: {}, baseDir: '/srv/t/carol', tenant: carol }))).toMatch(/^harnesses: none configured, and the default \(claude-code\) runs on the host \(TN-3/);
    // A third party's feature module on by default (no `tenantSafe`): refused even without its section.
    const plugin: ModuleManifest<object> = { id: 'plugin', kind: 'feature', config: { section: 'plugin', schema: {}, defaultEnabled: true, resolve: () => ({}) }, setup: () => ({}) };
    const modules = new ModuleRegistry([...builtinModules.modules, plugin]);
    expect(errorOf(() => asTenant({}, { moduleRegistry: modules }))).toContain('module plugin is on and is not tenantSafe');
    expect(errorOf(() => asTenant({ plugin: {} }, { moduleRegistry: modules }))).toContain('plugin: module plugin is not tenantSafe');
    // A channel type without the mark.
    const notes: ChannelModule = { type: 'notes', entry: {}, resolve: (e) => e, create: () => ({ adapter: new FakeChannel('notes') }) };
    expect(errorOf(() => asTenant({ channels: [{ type: 'notes' }] }, { channelRegistry: new ChannelRegistry([notes]) }))).toContain('channels[0].type: channel type "notes" is not tenantSafe');
    // The built-in tenant-safe ones resolve: lark-bot, mail, mailbox, the remote kind.
    const ok = asTenant({ channels: [lark('cli_a', 'a'), { type: 'mail', account: 'm', config: { imap: { host: 'imap.example.com', port: 993, secure: true, auth: { user: 'me' } }, smtp: { host: 'smtp.example.com', port: 465, secure: true }, from: 'me@example.com' } }] }, { env: { LARK_SECRET: 's' } });
    expect(ok.channels.map((c) => c.type)).toEqual(['lark-bot', 'mail', 'mailbox']);
    expect(ok.harnesses.main!.kind).toBe('remote');
    expect(ok.tenant).toEqual(carol);
    // Its data defaults to its own directory, never the operator's.
    expect(ok.dataDir).toBe('/srv/aio/tenants/carol');
  });

  it('env: never the process env and never a parent directory\'s env file; AGENTS_IO_OWNERS is the host\'s only #TN-3', () => {
    const parent = tmp();
    write(join(parent, '.env.live'), 'LARK_SECRET=from-parent\n');
    const dir = join(parent, 'carol');
    mkdirSync(dir, { mode: 0o700 });
    const path = join(dir, 'aio.config.json');
    write(path, { dataDir: '.', harnesses: REMOTE, channels: [lark('cli_a')], policy: { owners: ['lark-bot:ou_carol'] } });
    const env = { LARK_SECRET: 'from-process', AGENTS_IO_OWNERS: 'lark-bot:ou_operator' };
    // Without an env file of its own: the process's value and the parent's file are not there.
    expect(errorOf(() => loadConfig({ path, tenant: carol, env, cwd: parent }))).toBe('channels[0].config.appSecret: environment variable LARK_SECRET is not set');
    write(join(dir, '.env.live'), 'LARK_SECRET=its-own\n');
    const c = loadConfig({ path, tenant: carol, env, cwd: parent });
    expect((c.channels[0] as unknown as { config: { appSecret: string } }).config.appSecret).toBe('its-own');
    expect(c.policy.owners).toEqual(['lark-bot:ou_carol']);
    expect(c.source).toEqual({ path, envFile: join(dir, '.env.live') });
    // A tenant in tenants.local reads the process env too (it wins, as on the host); still not AGENTS_IO_OWNERS.
    const local = loadConfig({ path, tenant: { name: 'carol', local: true }, env, cwd: parent });
    expect((local.channels[0] as unknown as { config: { appSecret: string } }).config.appSecret).toBe('from-process');
    expect(local.policy.owners).toEqual(['lark-bot:ou_carol']);
  });
});

describe('TN-3 on the live paths', () => {
  const SECRET = 'AIO_TN3_OPERATOR_SECRET';
  afterEach(() => {
    delete process.env[SECRET];
  });

  it('PUT /api/config and validate refuse a process variable and a modules entry, writing nothing; live apply imports no module file #TN-3', async () => {
    process.env[SECRET] = 'the operator\'s';
    const dir = tmp();
    const path = join(dir, 'aio.config.json');
    write(path, { dataDir: '.', harnesses: REMOTE });
    const before = readFileSync(path, 'utf8');
    const importModules = vi.fn(async () => {
      throw new Error('imported');
    });
    const store = new ConfigStore({ path, tenant: carol, importModules });
    // A channel reading the operator's variable: not set, for this tenant.
    const withSecret = { dataDir: '.', harnesses: REMOTE, channels: [{ type: 'lark-bot', config: { appId: 'cli_a', appSecret: `env:${SECRET}` } }] };
    const v = await store.validate(withSecret);
    expect(v.valid).toBe(false);
    expect(v.issues.map((i) => i.message).join('; ')).toContain(`environment variable ${SECRET} is not set`);
    const put = await store.put(withSecret);
    expect(put.status).toBe(422);
    expect(store.lookup(SECRET)).toBeUndefined();
    expect(store.defined([SECRET])).toEqual([]);
    // A module file: refused on the document as written, before anything is imported.
    const withModule = { dataDir: '.', harnesses: REMOTE, modules: [{ module: './plugin.js' }] };
    const put2 = await store.put(withModule);
    expect(put2).toMatchObject({ status: 422, body: { valid: false, issues: [{ path: '/modules', code: 'refused' }] } });
    expect((await store.validate(withModule)).valid).toBe(false);
    await expect(store.resolveImported(withModule)).rejects.toThrow(/^refused: modules: /);
    expect(importModules).not.toHaveBeenCalled();
    expect(readFileSync(path, 'utf8')).toBe(before);
    // The host's own store (no tenant) reads the process env as before.
    expect(new ConfigStore({ path }).lookup(SECRET)).toBe('the operator\'s');
  });

  it('admin contributions get the tenant\'s own env file, never the process env; the store gets no module import #TN-3', async () => {
    process.env[SECRET] = 'the operator\'s';
    const dir = tmp();
    const path = join(dir, 'aio.config.json');
    write(path, { dataDir: '.', harnesses: REMOTE, channels: [{ type: 'notes' }] });
    write(join(dir, '.env.live'), 'NOTES_TOKEN=its-own\n');
    const mounted: AdminContext[] = [];
    const notes: ChannelModule = {
      type: 'notes',
      tenantSafe: true,
      entry: {},
      resolve: (e) => e,
      create: () => ({ adapter: new FakeChannel('notes') }),
      admin: { routes: [{ method: 'GET', path: '/api/notes', status: 200, response: Type.Object({}), handle: () => ({ status: 200, body: {} }) }], mount: (ctx) => void mounted.push(ctx) },
    };
    const channelRegistry = new ChannelRegistry([notes]);
    const config = loadConfig({ path, tenant: carol, channelRegistry });
    // The supervisor gives tenants no console of their own yet (T3); one is turned on here to mount the contributions.
    config.console = { ...config.console, enabled: true, port: 0 };
    const importModules = vi.fn(async () => {
      throw new Error('imported');
    });
    const gw = await Gateway.start({ config, channelRegistry, harness: new FakeHarness() as HarnessAdapter, console: true, importModules, logger: () => {} });
    cleanups.push(() => gw.stop());
    expect(mounted).toHaveLength(1);
    expect(mounted[0]!.env).toEqual({ NOTES_TOKEN: 'its-own' });
    expect(gw.configStore!.lookup(SECRET)).toBeUndefined();
    expect(gw.configStore!.lookup('NOTES_TOKEN')).toBe('its-own');
    // A document naming a module file: refused as written; the daemon's import is never asked.
    expect((await gw.configStore!.validate({ dataDir: '.', harnesses: REMOTE, modules: [{ module: './plugin.js' }] })).valid).toBe(false);
    expect((await gw.configStore!.validate({ dataDir: '.', harnesses: REMOTE, channels: [{ type: 'notes' }] })).valid).toBe(true);
    expect(importModules).not.toHaveBeenCalled();
  });
});

/** A host (the default tenant) and its supervisor over `<dir>/tenants`, each kernel's channels fake, every harness the FakeHarness. */
async function host(o: { raw?: Record<string, unknown>; tenants?: Record<string, Record<string, unknown>>; env?: string; start?: (o: GatewayOptions) => Promise<Gateway>; attach?: false } = {}) {
  const dir = tmp('aio-tn-');
  const configPath = join(dir, 'aio.config.json');
  write(configPath, { dataDir: dir, harnesses: REMOTE, ...o.raw });
  write(join(dir, '.env.live'), o.env ?? 'LARK_SECRET=s\n');
  for (const [name, raw] of Object.entries(o.tenants ?? {})) {
    mkdirSync(join(dir, 'tenants', name), { recursive: true, mode: 0o700 });
    write(join(dir, 'tenants', name, 'aio.config.json'), { dataDir: '.', harnesses: REMOTE, ...raw });
    write(join(dir, 'tenants', name, '.env.live'), 'LARK_SECRET=s\n');
  }
  const channels = new Map<string, FakeChannel>();
  const fake = (who: string) => () => {
    const c = new FakeChannel('lark-bot');
    channels.set(who, c);
    return c;
  };
  const lines: string[] = [];
  const tenants = new Tenants({
    configPath,
    print: (l) => void lines.push(l),
    start: (g) => {
      const name = g.config.tenant!.name;
      const opts = { ...g, harness: new FakeHarness() as HarnessAdapter, channelAdapter: fake(name), channelStartGraceMs: 50 };
      return o.start ? o.start(opts) : Gateway.start(opts);
    },
  });
  const config = loadConfig({ path: configPath, cwd: dir });
  const gw = await Gateway.start({ config, harness: new FakeHarness() as HarnessAdapter, channelAdapter: fake(''), claimAccounts: tenants.claimFor(''), tenantFrames: tenants, logger: () => {} });
  cleanups.push(() => Promise.all([gw.stop(), tenants.stopAll()]).then(() => undefined));
  if (o.attach !== false) await tenants.attach(gw);
  const hello = async (socket: string) => {
    const c = await LocalClient.connect(socket);
    cleanups.push(() => c.close());
    return { c, hello: await c.hello({ token: readTokenFile(tokenPath(socket)), name: 'test' }) };
  };
  return { dir, configPath, gw, tenants, channels, lines, hello };
}

describe('TN-6: one platform account, one tenant', () => {
  it('the same lark app in two tenants: the holder keeps it, the newcomer is refused at boot and on a live apply; the host claims first; removal releases #TN-6 #CF-3', async () => {
    const h = await host({
      raw: { tenants: {}, channels: [lark('cli_host')] },
      tenants: {
        alice: { channels: [lark('cli_x')] },
        erin: { channels: [lark('cli_x', 'x'), lark('cli_host', 'h'), lark('cli_erin', 'b')] },
      },
    });
    const view = (name: string) => h.tenants.list().find((t) => t.name === name)!;
    // Both the host and tenant-safe tenants get the implicit agent mailbox (CF-4, TN-3).
    expect(view('').channels).toEqual(['lark-bot (default)', 'mailbox (me)']);
    expect(view('alice')).toMatchObject({ state: 'running', channels: ['lark-bot (default)', 'mailbox (me)'] });
    // erin runs, without the two accounts others hold.
    expect(view('erin')).toMatchObject({ state: 'running', channels: ['lark-bot (b)', 'mailbox (me)', `lark-bot (x): ${ACCOUNT_HELD}`, `lark-bot (h): ${ACCOUNT_HELD}`] });
    expect(h.lines).toContain(`[aio erin] error: channel lark-bot (x) not started: ${ACCOUNT_HELD}`);
    const claims = () => JSON.parse(readFileSync(join(h.dir, 'tenants', ACCOUNTS_FILE), 'utf8')).accounts;
    expect(claims()).toEqual([
      { type: 'lark-bot', account: 'feishu:cli_erin', tenant: 'erin' },
      { type: 'lark-bot', account: 'feishu:cli_host', tenant: '' },
      { type: 'lark-bot', account: 'feishu:cli_x', tenant: 'alice' },
    ]);
    expect(statSync(join(h.dir, 'tenants', ACCOUNTS_FILE)).mode & 0o777).toBe(0o600);

    // Live: alice changes her bot to erin's app: refused for her, erin keeps it; her old app is released.
    write(join(h.dir, 'tenants', 'alice', 'aio.config.json'), { dataDir: '.', harnesses: REMOTE, channels: [lark('cli_erin')] });
    const r = await h.tenants.apply('alice');
    expect(r.action).toBe('channels');
    expect(r.tenant.channels).toEqual(['mailbox (me)', `lark-bot (default): ${ACCOUNT_HELD}`]);
    expect(view('erin').channels).toContain('lark-bot (b)');
    expect(claims().map((c: { account: string; tenant: string }) => `${c.tenant}:${c.account}`)).toEqual(['erin:feishu:cli_erin', ':feishu:cli_host']);

    // alice gone: cli_x was already released; erin's apply now takes it.
    await h.tenants.remove('alice', false);
    expect(existsSync(join(h.dir, 'tenants', 'alice'))).toBe(false);
    const b = await h.tenants.apply('erin');
    expect(b.action).toBe('channels');
    expect(b.tenant.channels).toEqual(['lark-bot (b)', 'mailbox (me)', 'lark-bot (x)', `lark-bot (h): ${ACCOUNT_HELD}`]);
    expect(claims().map((c: { account: string; tenant: string }) => `${c.tenant}:${c.account}`)).toEqual(['erin:feishu:cli_erin', ':feishu:cli_host', 'erin:feishu:cli_x']);
  });
});

describe('TN-4: one tenant\'s failure is its own', () => {
  it('a refused config and a start that throws are failed with the reason; the others serve; stopping one leaves the others #TN-4', async () => {
    const h = await host({
      raw: { tenants: {} },
      tenants: { alice: {}, erin: { modules: [{ module: './plugin.js' }] }, carol: {}, dave: {} },
      start: (o) => (o.config.tenant?.name === 'carol' ? Promise.reject(new Error('boom')) : Gateway.start(o)),
    });
    const states = () => Object.fromEntries(h.tenants.list().map((t) => [t.name, t.state === 'failed' ? `failed: ${t.reason}` : t.state]));
    expect(states()).toEqual({ '': 'running', alice: 'running', erin: expect.stringMatching(/^failed: refused: modules: /), carol: 'failed: boom', dave: 'running' });
    const aliceSocket = join(h.dir, 'tenants', 'alice', 'run', 'aio.sock');
    expect((await h.hello(aliceSocket)).hello.tenant).toBe('alice');

    const s = await h.tenants.stop('dave');
    expect(s).toMatchObject({ action: 'stopped', tenant: { name: 'dave', state: 'stopped' } });
    expect(states()).toMatchObject({ '': 'running', alice: 'running', dave: 'stopped' });
    expect((await h.hello(aliceSocket)).hello.tenant).toBe('alice');
    // It stays stopped (the next start of the daemon too) until applied again.
    expect(JSON.parse(readFileSync(join(h.dir, 'tenants', 'dave', 'tenant.json'), 'utf8'))).toEqual({ stopped: true });
    expect((await h.tenants.apply('dave')).action).toBe('started');
    expect(states().dave).toBe('running');

    // erin fixed: applied, it starts.
    write(join(h.dir, 'tenants', 'erin', 'aio.config.json'), { dataDir: '.', harnesses: REMOTE });
    expect(await h.tenants.apply('erin')).toMatchObject({ action: 'started', tenant: { state: 'running' } });
  });
});

describe('TN-6: the registry and the platform account keys', () => {
  it('an unreadable accounts.json drops no claim: every channel that claims an account is refused, nothing is rewritten, remove refuses before moving #TN-6', async () => {
    const h = await host({ raw: { tenants: {} }, tenants: { alice: { channels: [lark('cli_x')] } } });
    const file = join(h.dir, 'tenants', ACCOUNTS_FILE);
    writeFileSync(file, '{"accounts": [');
    write(join(h.dir, 'tenants', 'alice', 'aio.config.json'), { dataDir: '.', harnesses: REMOTE, channels: [lark('cli_y')] });
    const r = await h.tenants.apply('alice');
    expect(r.tenant.channels).toEqual(['mailbox (me)', `lark-bot (default): ${ACCOUNT_UNKNOWN}`]);
    expect(readFileSync(file, 'utf8')).toBe('{"accounts": [');
    await expect(h.tenants.remove('alice', false)).rejects.toThrow(/account registry .* unreadable/);
    expect(existsSync(join(h.dir, 'tenants', 'alice', 'aio.config.json'))).toBe(true);
  });

  it('a mailbox is one account whatever the case of its login and its server #TN-6', () => {
    const mail = builtinChannels.get('mail')!;
    const key = (user: string, server: string) => mail.platformAccount!({ type: 'mail', account: 'default', config: { imap: { host: server, auth: { user } } } } as never);
    expect(key('OPS@corp.example', 'IMAP.corp.example')).toBe('ops@corp.example@imap.corp.example');
    expect(key('ops@corp.example', 'imap.corp.example')).toBe(key('OPS@corp.example', 'IMAP.corp.example'));
  });
});

describe('the supervisor: one kernel per tenant, whatever arrives when', () => {
  const frame = (type: 'tenant.list' | 'tenant.apply' | 'tenant.stop', name?: string) => ({ v: 1, type, id: 't', name }) as unknown as Parameters<Tenants['handle']>[0];

  it('a tenant.apply sent while the tenants start at boot waits for them: one kernel, never two; once stopping, nothing starts #TN-4', async () => {
    let starts = 0;
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const h = await host({ raw: { tenants: {} }, tenants: { erin: {} }, attach: false, start: async (o) => (starts++, await gate, Gateway.start(o)) });
    const booting = h.tenants.attach(h.gw);
    const applied = h.tenants.handle(frame('tenant.apply', 'erin'));
    release();
    await booting;
    expect(await applied).toMatchObject({ ok: true, value: { action: 'unchanged', tenant: { name: 'erin', state: 'running' } } });
    expect(starts).toBe(1);
    const stopping = h.tenants.stopAll();
    expect(await h.tenants.handle(frame('tenant.apply', 'erin'))).toMatchObject({ ok: false, code: 'stopping' });
    await stopping;
    expect(starts).toBe(1);
    expect(h.tenants.gateway('erin')).toBeUndefined();
  });

  it('an edit beyond its channels restarts that tenant alone; one that does not resolve leaves it running as before #TN-4', async () => {
    const h = await host({ raw: { tenants: {} }, tenants: { erin: {}, alice: {} } });
    const path = join(h.dir, 'tenants', 'erin', 'aio.config.json');
    const before = h.tenants.gateway('erin');
    write(path, '{ "dataDir": ".", ');
    expect(await h.tenants.handle(frame('tenant.apply', 'erin'))).toMatchObject({ ok: false, code: 'invalid', message: expect.stringMatching(/^tenant erin: not applied, it runs as before: /) });
    write(path, { dataDir: '.', harnesses: REMOTE, modules: [{ module: './plugin.js' }] });
    await expect(h.tenants.apply('erin')).rejects.toThrow(/not applied, it runs as before: .*modules: /);
    expect(h.tenants.gateway('erin')).toBe(before);
    expect(h.tenants.list().find((t) => t.name === 'erin')?.state).toBe('running');

    write(path, { dataDir: '.', harnesses: REMOTE, policy: { owners: ['lark-bot:ou_erin'] } });
    expect(await h.tenants.apply('erin')).toMatchObject({ action: 'restarted', tenant: { name: 'erin', state: 'running', owners: 1 } });
    expect(h.tenants.gateway('erin')).not.toBe(before);
    expect(h.tenants.list().find((t) => t.name === 'alice')?.state).toBe('running');
    expect((await h.tenants.apply('erin')).action).toBe('unchanged');
  });

  it('the tenants section taken out while tenants run: those running are still listed and can be stopped or removed; none starts #TN-4', async () => {
    const h = await host({ raw: { tenants: {} }, tenants: { alice: {}, dave: {}, erin: {} } });
    await h.tenants.stop('dave');
    write(h.configPath, { dataDir: h.dir, harnesses: REMOTE });
    const listed = async () => ((await h.tenants.handle(frame('tenant.list'))) as { value: { tenants: { name: string; state: string }[] } }).value.tenants.map((t) => [t.name, t.state]);
    expect(await listed()).toEqual([['', 'running'], ['alice', 'running'], ['erin', 'running']]);
    await expect(h.tenants.apply('dave')).rejects.toThrow(/serves no tenants/);
    expect(await h.tenants.stop('erin')).toMatchObject({ action: 'stopped', tenant: { name: 'erin', state: 'stopped' } });
    expect(await h.tenants.remove('alice', false)).toMatchObject({ name: 'alice', removed: 'moved' });
    expect(await listed()).toEqual([['', 'running']]);
    await expect(h.tenants.stop('erin')).rejects.toThrow(/serves no tenants/);
  });
});

describe('TN-5: without tenants nothing changes', () => {
  it('no `tenants` section: no tenants directory, no registry file, no `tenants` feature, no `tenant` in hello, nothing claimed; tenant.list is the host alone #TN-5', async () => {
    const plain = await host({ raw: { channels: [lark('cli_host')] } });
    expect(existsSync(join(plain.dir, 'tenants'))).toBe(false);
    expect(plain.tenants.enabled()).toBe(false);
    expect(plain.tenants.claimFor('')([{ type: 'lark-bot', account: 'feishu:cli_host' }])).toEqual([undefined]);
    const { c, hello } = await plain.hello(plain.gw.config.socketPath);
    expect(hello.features).not.toContain('tenants');
    expect(hello).not.toHaveProperty('tenant');
    expect(plain.gw.config).not.toHaveProperty('tenant');
    expect(plain.gw.config).not.toHaveProperty('tenants');
    // The same features as a gateway started without a supervisor at all.
    const bare = await Gateway.start({
      config: { ...loadConfig({ path: plain.configPath }), dataDir: join(plain.dir, 'bare'), logPath: join(plain.dir, 'bare', 'log.sqlite'), socketPath: join(plain.dir, 'bare.sock') },
      harness: new FakeHarness() as HarnessAdapter,
      channelAdapter: () => new FakeChannel('lark-bot'),
      logger: () => {},
    });
    cleanups.push(() => bare.stop());
    const b = await LocalClient.connect(join(plain.dir, 'bare.sock'));
    cleanups.push(() => b.close());
    expect((await b.hello({ token: readTokenFile(tokenPath(join(plain.dir, 'bare.sock'))), name: 'test' })).features).toEqual(hello.features);
    expect(await c.tenantList()).toEqual({ tenants: [{ name: '', state: 'running', local: true, owners: 0, channels: ['lark-bot (default)', 'mailbox (me)'] }] });
    await expect(c.tenantApply('carol')).rejects.toThrow(/serves no tenants/);
    expect(existsSync(join(plain.dir, 'tenants'))).toBe(false);
    expect(plain.lines).toEqual([]);
  });

  it('with tenants: the host advertises `tenants`; a tenant\'s kernel says which it is and serves no tenant frames #TN-5', async () => {
    const h = await host({ raw: { tenants: {} }, tenants: { alice: {} } });
    expect((await h.hello(h.gw.config.socketPath)).hello.features).toContain('tenants');
    const a = await h.hello(join(h.dir, 'tenants', 'alice', 'run', 'aio.sock'));
    expect(a.hello.tenant).toBe('alice');
    expect(a.hello.features).not.toContain('tenants');
    await expect(a.c.tenantList()).rejects.toThrow(/serves no tenants/);
  });
});

describe('TN-1: a tenant\'s own socket and token', () => {
  let log: { mock: { calls: unknown[][] }; mockClear(): void; mockRestore(): void };
  beforeEach(() => {
    log = vi.spyOn(console, 'log').mockImplementation(() => {});
  });
  afterEach(() => {
    log.mockRestore();
    delete process.env.AIO_SOCKET;
  });

  it('`aio --tenant <name>` (or AIO_TENANT) reaches that tenant\'s kernel with its own token, never the host\'s socket #TN-1', async () => {
    const h = await host({ raw: { tenants: {}, policy: { owners: ['lark-bot:ou_operator'] } }, tenants: { alice: { policy: { owners: ['lark-bot:ou_alice'] } }, erin: { policy: { owners: ['lark-bot:ou_erin'] } } } });
    // $AIO_SOCKET names the host's: a tenant's command does not follow it.
    process.env.AIO_SOCKET = h.gw.config.socketPath;
    const out = async (argv: string[], env: NodeJS.ProcessEnv = {}) => {
      log.mockClear();
      expect(await main(argv, env)).toBe(0);
      return log.mock.calls.map((c) => String(c[0])).join('\n');
    };
    const alice = await out(['--config', h.configPath, '--tenant', 'alice', 'bindings', 'get']);
    expect(alice).toContain('ou_alice');
    expect(alice).not.toContain('ou_operator');
    const erin = await out(['bindings', 'get', '--config', h.configPath], { AIO_TENANT: 'erin' });
    expect(erin).toContain('ou_erin');
    expect(erin).not.toContain('ou_alice');
    expect(await out(['--config', h.configPath, 'bindings', 'get'])).toContain('ou_operator');
    await expect(main(['--config', h.configPath, '--tenant', 'nobody', 'sessions'], {})).rejects.toThrow(/no tenant nobody/);
    await expect(main(['--config', h.configPath, '--tenant', 'alice', '--env-file', '/x', 'sessions'], {})).rejects.toThrow(/drop --env-file/);
  });
});

describe('the registries a tenant is resolved with', () => {
  it('mark lark-bot, mail, the remote kind and kernel-logic feature modules tenantSafe, and nothing that spawns, binds or drives the host\'s sessions #TN-3', () => {
    expect(builtinChannels.modules.filter((m) => m.tenantSafe).map((m) => m.type)).toEqual(['lark-bot', 'mail', 'mailbox']);
    expect(builtinHarnesses.modules.filter((m) => m.tenantSafe).map((m) => m.kind)).toEqual(['remote']);
    expect(builtinModules.modules.filter((r) => !r.manifest.tenantSafe).map((r) => r.manifest.id)).toEqual(['acp-server', 'ag-ui', 'native-dispatch', 'persona-runtime', 'external-mcp']);
  });
});
