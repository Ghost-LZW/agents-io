import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { HarnessAdapter } from '@agents-io/protocol';
import { FakeHarness } from '@agents-io/testkit';
import { exitCodeFor, main } from '../src/cli.js';
import { tokenPath } from '@agents-io/kernel';
import { Gateway, loadConfig } from '../src/defaults.js';
import { Tenants } from '../src/tenants.js';
import { cleanups, tmp } from './helpers.js';

describe('aio tenant', () => {
  let out: string[];
  let err: string[];
  beforeEach(() => {
    out = [];
    err = [];
    vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => void out.push(a.map(String).join(' ')));
    vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => void err.push(a.map(String).join(' ')));
  });
  afterEach(() => vi.restoreAllMocks());

  const hostDir = () => {
    const dir = tmp('aio-tc-');
    const configPath = join(dir, 'aio.config.json');
    writeFileSync(configPath, JSON.stringify({ dataDir: dir, harnesses: { main: { use: 'remote', machine: 'box', target: 'claude-code' } } }, null, 2) + '\n', { mode: 0o600 });
    return { dir, configPath };
  };

  it('add without a running daemon: the host gets its tenants section, the tenant a private home that resolves as its kernel reads it; list, stop, start, remove', async () => {
    const { dir, configPath } = hostDir();
    expect(await main(['--config', configPath, 'tenant', 'add', 'carol', '--title', 'Carol', '--owner', 'lark-bot:ou_carol', '--machine', 'carol-mac'], {})).toBe(0);
    expect(JSON.parse(readFileSync(configPath, 'utf8')).tenants).toEqual({});
    const home = join(dir, 'tenants', 'carol');
    expect(statSync(home).mode & 0o777).toBe(0o700);
    expect(statSync(join(home, '.env.live')).mode & 0o777).toBe(0o600);
    expect(readFileSync(join(home, '.env.live'), 'utf8')).toBe('');
    expect(JSON.parse(readFileSync(join(home, 'aio.config.json'), 'utf8'))).toEqual({ dataDir: '.', harnesses: { main: { use: 'remote', machine: 'carol-mac', target: 'claude-code' } }, policy: { owners: ['lark-bot:ou_carol'] } });
    const c = loadConfig({ path: join(home, 'aio.config.json'), tenant: { name: 'carol', local: false } });
    expect(c.socketPath).toBe(join(home, 'run', 'aio.sock'));
    expect(c.logPath).toBe(join(home, 'log.sqlite'));
    expect(out.join('\n')).toContain('it starts with `aio serve`');

    await expect(main(['--config', configPath, 'tenant', 'add', 'carol'], {})).rejects.toThrow(/tenant carol exists/);
    await expect(main(['--config', configPath, 'tenant', 'add', 'default'], {})).rejects.toThrow(/is the host's own/);
    await expect(main(['--config', configPath, 'tenant', 'add', 'Bad_Name'], {})).rejects.toThrow(/not a tenant name/);
    await expect(main(['--config', configPath, '--tenant', 'carol', 'tenant', 'list'], {})).rejects.toThrow(/drop --tenant/);

    out = [];
    expect(await main(['--config', configPath, 'tenant', 'list', '--json'], {})).toBe(0);
    expect(JSON.parse(out.join('\n')).tenants.map((t: { name: string; title?: string }) => [t.name, t.title])).toEqual([['', undefined], ['carol', 'Carol']]);
    // The daemon does not run: owners and channels as the files say.
    writeFileSync(join(home, 'aio.config.json'), JSON.stringify({ dataDir: '.', harnesses: { main: { use: 'remote', machine: 'carol-mac', target: 'claude-code' } }, policy: { owners: ['lark-bot:ou_carol'] }, channels: [{ type: 'lark-bot', account: 'c', config: { appId: 'cli_c', appSecret: 'env:S' } }] }));
    out = [];
    expect(await main(['--config', configPath, 'tenant', 'list'], {})).toBe(0);
    expect(out.join('\n')).toMatch(/^carol\s+stopped\s+owners 1\s+lark-bot \(c\)/m);

    expect(await main(['--config', configPath, 'tenant', 'stop', 'carol'], {})).toBe(0);
    expect(JSON.parse(readFileSync(join(home, 'tenant.json'), 'utf8'))).toEqual({ title: 'Carol', stopped: true });
    expect(await main(['--config', configPath, 'tenant', 'start', 'carol'], {})).toBe(0);
    expect(JSON.parse(readFileSync(join(home, 'tenant.json'), 'utf8'))).toEqual({ title: 'Carol' });

    expect(await main(['--config', configPath, 'tenant', 'remove', 'carol'], {})).toBe(0);
    expect(existsSync(home)).toBe(false);
    expect(readdirSync(join(dir, 'tenants', '.removed'))[0]).toMatch(/^carol-\d{8}T\d{6}Z$/);
  });

  it('the first add keeps the host config as it is: a symlink stays one, its mode and formatting stay; only the tenants section is added', async () => {
    const dir = tmp('aio-tc-');
    mkdirSync(join(dir, 'etc'));
    const real = join(dir, 'etc', 'host.json');
    const text = `{\n    "dataDir": ${JSON.stringify(dir)},\n    "harnesses": { "main": { "use": "remote", "machine": "box", "target": "claude-code" } }\n}\n`;
    writeFileSync(real, text);
    chmodSync(real, 0o640);
    const configPath = join(dir, 'aio.config.json');
    symlinkSync(real, configPath);
    expect(await main(['--config', configPath, 'tenant', 'add', 'carol'], {})).toBe(0);
    expect(lstatSync(configPath).isSymbolicLink()).toBe(true);
    expect(statSync(real).mode & 0o777).toBe(0o640);
    expect(readFileSync(real, 'utf8')).toBe(text.replace(/\n}\n$/, ',\n    "tenants": {}\n}\n'));
  });

  it('a host token that does not open the running daemon is "not authorized" (77): nothing is edited behind it', async () => {
    const { dir, configPath } = hostDir();
    writeFileSync(configPath, JSON.stringify({ dataDir: dir, harnesses: { main: { use: 'remote', machine: 'box', target: 'claude-code' } }, tenants: {} }));
    const tenants = new Tenants({ configPath, print: () => {}, start: (o) => Gateway.start({ ...o, harness: new FakeHarness() as HarnessAdapter }) });
    const gw = await Gateway.start({ config: loadConfig({ path: configPath }), harness: new FakeHarness() as HarnessAdapter, claimAccounts: tenants.claimFor(''), tenantFrames: tenants, logger: () => {} });
    cleanups.push(() => Promise.all([gw.stop(), tenants.stopAll()]).then(() => undefined));
    await tenants.attach(gw);
    expect(await main(['--config', configPath, 'tenant', 'add', 'dave'], {})).toBe(0);
    const token = tokenPath(gw.config.socketPath);
    chmodSync(token, 0o644);
    const e = await main(['--config', configPath, 'tenant', 'remove', 'dave'], {}).then(
      () => undefined,
      (x: unknown) => x,
    );
    expect(exitCodeFor(e)).toBe(77);
    expect(existsSync(join(dir, 'tenants', 'dave', 'aio.config.json'))).toBe(true);
    expect(tenants.gateway('dave')).toBeDefined();
    chmodSync(token, 0o600);
  });

  it('add while the daemon runs: the tenant starts at once and answers on its own socket', async () => {
    const { dir, configPath } = hostDir();
    const tenants = new Tenants({ configPath, print: () => {}, start: (o) => Gateway.start({ ...o, harness: new FakeHarness() as HarnessAdapter }) });
    const gw = await Gateway.start({ config: loadConfig({ path: configPath }), harness: new FakeHarness() as HarnessAdapter, claimAccounts: tenants.claimFor(''), tenantFrames: tenants, logger: () => {} });
    cleanups.push(() => Promise.all([gw.stop(), tenants.stopAll()]).then(() => undefined));
    await tenants.attach(gw);
    // The daemon started without a tenants section: the first add turns them on, live.
    expect(await main(['--config', configPath, 'tenant', 'add', 'dave'], {})).toBe(0);
    expect(out.join('\n')).toMatch(/^dave\s+running\s+owners 0\s+mailbox \(me\)/m);
    expect(tenants.enabled()).toBe(true);
    expect(existsSync(join(dir, 'tenants', 'dave', 'run', 'aio.sock'))).toBe(true);
    out = [];
    expect(await main(['--config', configPath, 'tenant', 'stop', 'dave'], {})).toBe(0);
    expect(out.join('\n')).toMatch(/^dave\s+stopped/m);
    out = [];
    expect(await main(['--config', configPath, 'tenant', 'remove', 'dave', '--purge'], {})).toBe(0);
    expect(out.join('\n')).toBe('tenant dave: deleted');
    expect(existsSync(join(dir, 'tenants', 'dave'))).toBe(false);
  });

  it('add --json emits clean JSON on stdout with no prose on stderr', async () => {
    const { dir, configPath } = hostDir();
    expect(await main(['--config', configPath, 'tenant', 'add', 'alice', '--title', 'Alice', '--json'], {})).toBe(0);
    expect(err).toEqual([]);
    expect(JSON.parse(out.join('\n'))).toEqual({
      name: 'alice',
      dir: join(dir, 'tenants', 'alice'),
      started: false,
    });
  });
});
