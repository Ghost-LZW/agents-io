import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { FakeChannel, FakeHarness } from '@agents-io/testkit';
import { AdminStatus, check } from '@agents-io/protocol';
import { Gateway, InstanceHarness, loadConfig, loadConfigModules } from '../src/defaults.js';
import { cleanups, tmp, until } from './helpers.js';
import { RAW_CHILD, alive, bridge, live } from './live-channels-helpers.js';

interface StartedConfigFollow {
  gw: Gateway;
  dir: string;
  configPath: string;
  envFile: string;
  logs: Array<{ level: string; msg: string }>;
  api: (path: string, init?: { method?: string; json?: unknown }) => Promise<{ status: number; body: any }>;
  channels: () => ReturnType<Gateway['adminStatus']>['channels'];
}

async function startWithConfigFile(o: {
  configPath: string;
  envFile: string;
  dataDir: string;
  consoleEnabled?: boolean;
  consoleEnv?: NodeJS.ProcessEnv;
  debounceMs?: number;
  channelAdapter?: (ch: any) => FakeChannel | undefined;
}): Promise<StartedConfigFollow> {
  const logs: Array<{ level: string; msg: string }> = [];
  const loadOpts = { path: o.configPath, envFile: o.envFile, env: o.consoleEnv ?? {} };
  const registries = await loadConfigModules(loadOpts);
  const config = loadConfig({ ...loadOpts, ...registries });
  const chat = new FakeChannel('fake');
  const harness = new FakeHarness();
  const gw = await Gateway.start({
    config,
    ...registries,
    buildHarness: (i) => new InstanceHarness(i, harness),
    channels: [{ adapter: chat }],
    console: o.consoleEnabled !== false,
    consoleEnv: o.consoleEnv ?? {},
    channelStartGraceMs: 100,
    configWatchDebounceMs: o.debounceMs ?? 40,
    ...(o.channelAdapter ? { channelAdapter: o.channelAdapter } : {}),
    logger: (level, msg) => logs.push({ level, msg }),
  });
  cleanups.push(() => gw.stop());
  const api = async (path: string, init: { method?: string; json?: unknown } = {}) => {
    const r = await fetch(gw.console!.url + path, {
      method: init.method ?? 'GET',
      headers: {
        Authorization: `Bearer ${gw.token}`,
        ...(init.json !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      ...(init.json !== undefined ? { body: JSON.stringify(init.json) } : {}),
    });
    const text = await r.text();
    return { status: r.status, body: text ? JSON.parse(text) : undefined };
  };
  const channels = () => gw.adminStatus().channels.filter((c) => c.id !== 'mailbox');
  return { gw, dir: o.dataDir, configPath: o.configPath, envFile: o.envFile, logs, api, channels };
}

function baseRaw(dataDir: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    dataDir,
    policy: { owners: ['fake:alice'] },
    local: { principal: 'me' },
    cwd: join(dataDir, 'work'),
    console: { port: 0, liveChannels: true },
    ...extra,
  };
}

describe('config file following (console.liveChannels)', () => {
  it('follows in-place editor writes, atomic renames, and debounce bursts (including with console API disabled) #CF-2', async () => {
    const dir = tmp('aio-cf-');
    mkdirSync(join(dir, 'work'), { recursive: true });
    const configPath = join(dir, 'aio.config.json');
    const envFile = join(dir, '.env.live');
    const pids = join(dir, 'pids');
    writeFileSync(configPath, JSON.stringify(baseRaw(dir, { console: { enabled: false, port: 0, liveChannels: true } }), null, 2) + '\n', { mode: 0o600 });

    const s = await startWithConfigFile({
      configPath,
      envFile,
      dataDir: dir,
      consoleEnabled: false,
      consoleEnv: { T_PIDS: pids },
      debounceMs: 50,
    });
    expect(s.gw.console).toBeUndefined();

    // 1) In-place editor write (plus rapid burst to exercise debounce).
    const c1 = bridge('b1', { env: { PIDS_FILE: 'env:T_PIDS' } });
    const c2 = bridge('b2', { env: { PIDS_FILE: 'env:T_PIDS' } });
    writeFileSync(configPath, JSON.stringify(baseRaw(dir, { console: { enabled: false, port: 0, liveChannels: true }, channels: [c1] }), null, 2) + '\n');
    writeFileSync(configPath, JSON.stringify(baseRaw(dir, { console: { enabled: false, port: 0, liveChannels: true }, channels: [c1, c2] }), null, 2) + '\n');
    await until(() => s.channels().filter((c) => c.id === 'raw' && c.state === 'running').length === 2, 20_000);
    await until(() => existsSync(pids) && readFileSync(pids, 'utf8').trim().split('\n').length === 2, 15_000);
    const [p1, p2] = readFileSync(pids, 'utf8').trim().split('\n').map(Number);

    // 2) Atomic rename (temp file + renameSync): update b1, remove b2.
    const tmpCfg = join(dir, 'aio.config.json.new');
    const nextRaw = baseRaw(dir, {
      console: { enabled: false, port: 0, liveChannels: true },
      channels: [bridge('b1', { env: { PIDS_FILE: 'env:T_PIDS' }, args: [RAW_CHILD, 'v2'] })],
    });
    writeFileSync(tmpCfg, JSON.stringify(nextRaw, null, 2) + '\n', { mode: 0o600 });
    renameSync(tmpCfg, configPath);

    await until(() => !alive(p1!) && !alive(p2!), 20_000);
    await until(() => s.channels().filter((c) => c.id === 'raw' && c.state === 'running').map((c) => c.account).join(',') === 'b1', 20_000);
    expect(s.gw.adminStatus().configFollow).toMatchObject({ state: 'ok', applied: 'live' });
  }, 45_000);

  it('follows Kubernetes ConfigMap ..data symlink swaps repeatedly (config file and env file) #CF-2', async () => {
    const dir = tmp('aio-cm-');
    mkdirSync(join(dir, 'work'), { recursive: true });
    const cmDir = join(dir, 'cm');
    mkdirSync(cmDir, { recursive: true });
    const pids = join(dir, 'pids');

    const writeVersionDir = (tag: string, raw: Record<string, unknown>, envText: string) => {
      const vDir = join(cmDir, `..${tag}`);
      mkdirSync(vDir, { recursive: true });
      writeFileSync(join(vDir, 'aio.config.json'), JSON.stringify(raw, null, 2) + '\n', { mode: 0o600 });
      writeFileSync(join(vDir, '.env.live'), envText, { mode: 0o600 });
      return vDir;
    };
    const swapData = (tag: string, prevDir?: string) => {
      const tmpLink = join(cmDir, '..data_tmp');
      rmSync(tmpLink, { force: true });
      symlinkSync(`..${tag}`, tmpLink);
      renameSync(tmpLink, join(cmDir, '..data'));
      if (prevDir) rmSync(prevDir, { recursive: true, force: true });
    };

    const v1Dir = writeVersionDir('2026_12_09_001', baseRaw(dir), 'T_SECRET=one\n');
    symlinkSync('..2026_12_09_001', join(cmDir, '..data'));
    symlinkSync(join('..data', 'aio.config.json'), join(cmDir, 'aio.config.json'));
    symlinkSync(join('..data', '.env.live'), join(cmDir, '.env.live'));

    const configPath = join(cmDir, 'aio.config.json');
    const envFile = join(cmDir, '.env.live');

    const s = await startWithConfigFile({
      configPath,
      envFile,
      dataDir: dir,
      consoleEnv: { T_PIDS: pids },
      debounceMs: 40,
    });

    // Swap 1: add a bridge channel via ConfigMap ..data atomic swap; remove old timestamped dir.
    const ch = bridge('cm1', { env: { PIDS_FILE: 'env:T_PIDS', SECRET: 'env:T_SECRET' } });
    const v2Dir = writeVersionDir('2026_12_09_002', baseRaw(dir, { channels: [ch] }), 'T_SECRET=one\n');
    swapData('2026_12_09_002', v1Dir);

    await until(() => s.channels().some((c) => c.id === 'raw' && c.account === 'cm1' && c.state === 'running'), 20_000);
    await until(() => existsSync(pids) && readFileSync(pids, 'utf8').trim().split('\n').length === 1, 15_000);

    // Swap 2: same config JSON, rotated secret in .env.live via ConfigMap ..data swap!
    const v3Dir = writeVersionDir('2026_12_09_003', baseRaw(dir, { channels: [ch] }), 'T_SECRET=two\n');
    swapData('2026_12_09_003', v2Dir);

    await until(() => readFileSync(pids, 'utf8').trim().split('\n').length === 2, 20_000);
    await until(() => (s.gw.adminStatus().configFollow?.channels?.stopped.length ?? 0) === 1, 15_000);
    expect(s.gw.adminStatus().configFollow).toMatchObject({
      state: 'ok',
      applied: 'live',
      channels: {
        started: [{ type: 'bridge', account: 'cm1' }],
        stopped: [{ type: 'bridge', account: 'cm1' }],
      },
    });
    void v3Dir;
  }, 45_000);

  it('reports invalid config files (log + console status) without changing running config, and reports non-channel sections as taking effect at the next start #CF-2', async () => {
    const dir = tmp('aio-inv-');
    mkdirSync(join(dir, 'work'), { recursive: true });
    const configPath = join(dir, 'aio.config.json');
    const envFile = join(dir, '.env.live');
    const started: string[] = [];
    const adapter = (ch: any) => (ch.type === 'bridge' ? (started.push(ch.account), new FakeChannel(`ch-${ch.account}`)) : undefined);
    const ch1 = bridge('a1');

    writeFileSync(configPath, JSON.stringify(baseRaw(dir, { channels: [ch1] }), null, 2) + '\n', { mode: 0o600 });
    const s = await startWithConfigFile({
      configPath,
      envFile,
      dataDir: dir,
      debounceMs: 40,
      channelAdapter: adapter,
    });
    await until(() => s.channels().some((c) => c.id === 'ch-a1' && c.state === 'running'), 5_000);

    // 1) Write invalid JSON: running channel stays, status reports state: 'invalid', log warns.
    writeFileSync(configPath, '{ broken json', { mode: 0o600 });
    await until(() => s.gw.adminStatus().configFollow?.state === 'invalid', 5_000);
    const stInvalid = (await s.api('/api/status')).body;
    expect(check(AdminStatus, stInvalid)).toBe(true);
    expect(stInvalid.configFollow).toMatchObject({
      state: 'invalid',
      error: expect.stringContaining('not valid JSON'),
    });
    expect(s.logs.some((l) => l.level === 'warn' && l.msg.includes('running config unchanged'))).toBe(true);
    expect(s.channels().some((c) => c.id === 'ch-a1' && c.state === 'running')).toBe(true);

    // 2) Write valid JSON with schema error (unknown key): still invalid, running channel untouched.
    writeFileSync(configPath, JSON.stringify(baseRaw(dir, { channels: [ch1], bogusTopKey: 123 }), null, 2) + '\n', { mode: 0o600 });
    await until(() => s.gw.adminStatus().configFollow?.error?.includes('invalid config'), 5_000);
    expect(s.gw.adminStatus().configFollow?.state).toBe('invalid');
    expect(s.channels().some((c) => c.id === 'ch-a1' && c.state === 'running')).toBe(true);

    // 3) Fix file + add a channel AND change a non-channel section (`outputTools`):
    //    channels apply live, status + log report "takes effect at the next start" with section list.
    const ch2 = bridge('a2');
    writeFileSync(
      configPath,
      JSON.stringify(baseRaw(dir, { outputTools: false, channels: [ch1, ch2] }), null, 2) + '\n',
      { mode: 0o600 },
    );
    await until(() => s.gw.adminStatus().configFollow?.state === 'ok' && s.channels().some((c) => c.id === 'ch-a2'), 5_000);
    const stRestart = (await s.api('/api/status')).body;
    expect(check(AdminStatus, stRestart)).toBe(true);
    expect(stRestart.configFollow).toMatchObject({
      state: 'ok',
      applied: 'restart',
      restartSections: ['outputTools'],
      message: 'takes effect at the next start: outputTools',
    });
    expect(s.logs.some((l) => l.msg.includes('takes effect at the next start') && l.msg.includes('outputTools'))).toBe(true);

    // 4) Revert non-channel section: applied returns to 'live', restartSections cleared.
    writeFileSync(configPath, JSON.stringify(baseRaw(dir, { channels: [ch1, ch2] }), null, 2) + '\n', { mode: 0o600 });
    await until(() => s.gw.adminStatus().configFollow?.applied === 'live', 5_000);
    expect(s.gw.adminStatus().configFollow?.restartSections).toBeUndefined();
  }, 20_000);

  it('does not watch disk when console.liveChannels is off, and console PUT returns restartSections without duplicate apply #CF-2', async () => {
    const off = await live({ liveChannels: false });
    const cfgPath = off.w.config.source!.path;
    const dOff = await off.doc();
    writeFileSync(cfgPath, JSON.stringify({ ...dOff.config, channels: [bridge('ignored')] }, null, 2) + '\n', { mode: 0o600 });
    await new Promise((r) => setTimeout(r, 350));
    expect(off.status().map((c) => c.id)).toEqual(['fake']);
    expect(off.w.gw.adminStatus().configFollow).toBeUndefined();

    const on = await live({ liveChannels: true });
    const dOn = await on.doc();
    const putRes = await on.put({ ...dOn.config, outputTools: false, channels: [bridge('b1')] });
    expect(putRes.applied).toBe('restart');
    expect(putRes.restartSections).toEqual(['outputTools']);
    expect(on.w.gw.adminStatus().configFollow).toMatchObject({
      state: 'ok',
      applied: 'restart',
      restartSections: ['outputTools'],
    });
  }, 20_000);
});
