import { mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Type } from '@sinclair/typebox';
import { describe, expect, it } from 'vitest';
import { LaunchMaterialSource, type HarnessEvent, type HarnessModule } from '@agents-io/protocol';
import { FakeChannel, FakeHarness } from '@agents-io/testkit';
import { HarnessRegistry, InstanceHarness, LocalClient, tenantRefusals, whereLine, type HarnessInstance } from '@agents-io/kernel';
import { CLAUDE_CODE_LAUNCH_MATERIAL } from '@agents-io/harness-claude-code';
import { CODEX_LAUNCH_MATERIAL } from '@agents-io/harness-codex';
import { Gateway, resolveConfig } from '../src/defaults.js';
import { cleanups, tmp, until } from './helpers.js';

/*
 * Launch material on the daemon (docs/design/launch-material; INVARIANTS PL-12): the config's
 * `launchMaterial` section is asked at each launch of a Claude Code or Codex session this daemon runs
 * in its own process; the text goes after every instruction layer (the agent's instructionsFile, a
 * session's own) into the harness's open only; the log, the index and the placement say the rev. The
 * kinds `claude-code` and `codex` are stand-ins here (a registry of fakes), so the open arguments
 * are what those adapters would get.
 */

const fakes: FakeHarness[] = [];
const kindOf = (kind: string): HarnessModule<Record<string, never>> => ({
  kind,
  // How the real kinds take launch material: their modules' own declarations.
  launchMaterial: kind === 'codex' ? CODEX_LAUNCH_MATERIAL : CLAUDE_CODE_LAUNCH_MATERIAL,
  schema: Type.Object({}),
  resolve: () => ({ launch: {} }),
  create: (init) => {
    const f = new FakeHarness(async (t) => t.emit({ t: 'text.snapshot', text: 'ok', final: true }, { audience: 'answer' }), `${kind}-${init.name}`);
    fakes.push(f);
    return f;
  },
});
const registry = new HarnessRegistry([kindOf('claude-code'), kindOf('codex')]);

function filesUnder(dir: string): string {
  let out = '';
  for (const e of readdirSync(dir)) {
    const p = join(dir, e);
    out += statSync(p).isDirectory() ? filesUnder(p) : readFileSync(p, 'latin1');
  }
  return out;
}

async function world(extra: Record<string, unknown>, harness = 'cc') {
  const dir = tmp();
  mkdirSync(join(dir, 'work'), { recursive: true });
  writeFileSync(join(dir, 'agent.md'), 'AGENT RULES');
  const raw = {
    dataDir: dir,
    policy: { owners: ['fake:alice'] },
    local: { principal: 'fake:alice' },
    cwd: join(dir, 'work'),
    harnesses: { cc: { use: 'claude-code' }, cx: { use: 'codex' } },
    agents: { coder: { harness, instructionsFile: join(dir, 'agent.md') } },
    defaultAgent: 'coder',
    topicTitles: { enabled: false },
    ...extra,
  };
  const config = { ...resolveConfig(raw, { env: {}, baseDir: dir, cwd: dir, harnessRegistry: registry }), socketPath: join(dir, 'run', 'aio.sock') };
  const before = fakes.length;
  const gw = await Gateway.start({ config, harnessRegistry: registry, channels: [{ adapter: new FakeChannel('fake') }], logger: () => {} });
  cleanups.push(() => gw.stop());
  const c = await LocalClient.connect(config.socketPath);
  cleanups.push(() => c.close());
  const fake = () => fakes.slice(before).find((f) => f.sessions.length) ?? fakes.slice(before).find((f) => f.id.endsWith(harness))!;
  const turn = async (key: string) => {
    await c.input(key, 'hi');
    await until(() => gw.hub.log.read(key, 0).some((e) => e.body.t === 'turn.completed'));
    return gw.hub.log.read(key, 0);
  };
  return { dir, gw, fake, turn };
}

describe('launch material on the daemon', () => {
  it("an in-process Claude Code session gets the file's text after the agent's instructions and the rev in its env; the log, the index and the placement say the rev, never the text #PL-12", async () => {
    const marker = `house-rule-${randomUUID()}`;
    const files = tmp('aio-launch-');
    writeFileSync(join(files, 'launch.md'), marker);
    const w = await world({ launchMaterial: { file: join(files, 'launch.md') } });
    const log = await w.turn('s1');
    const args = w.fake().sessions[0]!.args;
    expect(args.instructions).toBe(`AGENT RULES\n\n${marker}`);
    const lm = log.find((e) => e.body.t === 'launch.material')!;
    expect(lm.body).toEqual({ t: 'launch.material', state: 'applied', source: 'file', rev: expect.stringMatching(/^sha256:[0-9a-f]{16}$/), bytes: marker.length });
    const rev = (lm.body as { rev: string }).rev;
    expect(args.env).toEqual({ LAUNCH_MATERIAL_REV: rev });
    expect(lm.harness).toBe('cc');
    expect(log.filter((e) => e.body.t === 'notice')).toEqual([]);
    const p = w.gw.placement('s1')!;
    expect(p.launchMaterial).toEqual({ state: 'applied', rev, at: lm.ts });
    expect(whereLine(p)).toContain(`launch ${rev}`);
    await w.gw.stop();
    // Nowhere in what the daemon keeps: the log's and index's database, its log files.
    expect(JSON.stringify(log)).not.toContain(marker);
    expect(filesUnder(w.dir).includes(marker)).toBe(false);
  });

  it('a Codex session: the text after the agent instructions, its env untouched; a failure is skipped with one notice, as without the section; refuse fails the turn with launch_material_failed and opens nothing; without the section the open is as before #PL-12', async () => {
    const files = tmp('aio-launch-');
    writeFileSync(join(files, 'launch.md'), 'CODEX RULE');
    const cx = await world({ launchMaterial: { file: join(files, 'launch.md') } }, 'cx');
    await cx.turn('s1');
    const args = cx.fake().sessions[0]!.args;
    expect(args.instructions).toBe('AGENT RULES\n\nCODEX RULE');
    expect(args).not.toHaveProperty('env');

    const plain = await world({}, 'cx');
    const plainLog = await plain.turn('s1');
    const plainArgs = plain.fake().sessions[0]!.args;
    expect(plainArgs.instructions).toBe('AGENT RULES');
    expect(plainArgs).not.toHaveProperty('env');
    expect(plainLog.map((e) => e.body.t)).not.toContain('launch.material');
    expect(plain.gw.placement('s1')).not.toHaveProperty('launchMaterial');

    const skip = await world({ launchMaterial: { file: join(files, 'missing.md') } });
    const skipLog = await skip.turn('s1');
    const skipArgs = skip.fake().sessions[0]!.args;
    expect(skipArgs.instructions).toBe('AGENT RULES');
    expect(skipArgs).not.toHaveProperty('env');
    expect(skipLog.filter((e) => e.body.t === 'launch.material' || e.body.t === 'notice').map((e) => e.body)).toEqual([
      { t: 'launch.material', state: 'skipped', source: 'file', reason: 'file', message: 'the launch material file cannot be read (ENOENT)' },
      { t: 'notice', code: 'launch_material', message: 'launch material skipped (file): the launch material file cannot be read (ENOENT); the agent started without it' },
    ]);
    expect(skip.gw.placement('s1')!.launchMaterial).toMatchObject({ state: 'skipped', reason: 'file' });

    const refuse = await world({ launchMaterial: { file: join(files, 'missing.md'), onFail: 'refuse' } });
    const c2 = await LocalClient.connect(join(refuse.dir, 'run', 'aio.sock'));
    cleanups.push(() => c2.close());
    await c2.input('s1', 'hi');
    // The open failed with the stable code: the input is rejected, saying it (no turn ran, so no turn.completed).
    const rejected = await until(() => refuse.gw.hub.log.read('s1', 0).find((e) => e.body.t === 'input.rejected'));
    expect(rejected.body).toMatchObject({ reason: expect.stringMatching(/^start_failed: launch_material_failed: the launch material file cannot be read \(ENOENT\); nothing was started \(onFail: refuse\)$/) });
    expect(fakes.filter((f) => f.id.startsWith('claude-code-')).at(-1)!.sessions).toHaveLength(0);
  });

  it('applied innermost and only where a launch is asked for: not for an ephemeral turn or the isolated posture; one notice per session and reason #PL-12', async () => {
    const dir = tmp();
    const inst = { name: 'cx', kind: 'codex', env: {}, profiles: {}, options: {}, run: { harness: 'cx', model: 'gpt-x', profile: 'default' }, launch: {} } as unknown as HarnessInstance;
    const fake = new FakeHarness();
    const missing = new LaunchMaterialSource(() => ({ file: join(dir, 'missing.md') }));
    const h = new InstanceHarness(inst, fake, undefined, 'INSTANCE').withLaunch({ source: missing, support: CODEX_LAUNCH_MATERIAL, noticed: new Map(), log: () => {} });
    const base = { sessionKey: 'k1', generation: 1, cwd: dir, run: { harness: 'cx', model: 'gpt-x', profile: 'default' } };
    await h.open({ ...base, options: { ephemeral: true } });
    await h.open({ ...base, isolatedPosture: true });
    expect(missing.runs).toBe(0);
    expect(fake.sessions.map((s) => s.args.instructions)).toEqual(['INSTANCE', 'INSTANCE']);
    const head = async (s: { events: AsyncIterable<HarnessEvent> }, n: number) => {
      const out: string[] = [];
      for await (const e of s.events) {
        out.push(e.body.t === 'notice' ? `notice:${(e.body as { code: string }).code}` : e.body.t);
        if (out.length >= n) break;
      }
      return out;
    };
    expect(await head(await h.open(base), 2)).toEqual(['launch.material', 'notice:launch_material']);
    expect(await head(await h.open({ ...base, generation: 2 }), 1)).toEqual(['launch.material']);
    const second = await h.open({ ...base, sessionKey: 'k2' });
    expect(await head(second, 2)).toEqual(['launch.material', 'notice:launch_material']);
  });

  it("not in a tenant's config, unless in tenants.local; a config with both command and file, or a relative program, is refused #PL-12", () => {
    expect(tenantRefusals({ launchMaterial: { file: '/x.md' } }, { name: 't1', local: false })).toEqual([expect.stringMatching(/^launchMaterial: .*TN-3/)]);
    expect(tenantRefusals({ launchMaterial: { file: '/x.md' } }, { name: 't1', local: true })).toEqual([]);
    const r = (lm: unknown) => () => resolveConfig({ launchMaterial: lm }, { env: {}, baseDir: '/base', cwd: '/work' });
    expect(r({ file: '/x.md', command: ['/bin/x'] })).toThrow(/launchMaterial needs exactly one of command and file/);
    expect(r({ command: ['tool'] })).toThrow(/absolute path/);
    expect(r({ file: '/x.md', timeoutMs: 9000 })).toThrow();
    expect(resolveConfig({ launchMaterial: { file: '/x.md', onFail: 'refuse' } }, { env: {}, baseDir: '/base', cwd: '/work' }).launchMaterial).toEqual({ file: '/x.md', onFail: 'refuse' });
    expect(resolveConfig({}, { env: {}, baseDir: '/base', cwd: '/work' })).not.toHaveProperty('launchMaterial');
  });

  it('InstanceHarness.open with credentials keeps proxyEnv topmost over launchMaterial and does not start proxy if launchMaterial refuses #CP-1 #PL-12', async () => {
    const dir = tmp('aio-lm-cred-');
    const storeDir = join(dir, 'secrets');
    const inst = {
      name: 'cc-cred',
      kind: 'claude-code',
      env: {},
      profiles: {},
      options: {},
      run: { harness: 'cc-cred', model: 'sonnet', profile: 'default' },
      launch: {},
      credentials: { storeDir, rules: [{ host: 'api.example.com', secret: 'api_token' }] },
    } as unknown as HarnessInstance;
    const fake = new FakeHarness();
    const okSrc = new LaunchMaterialSource(() => ({ file: join(dir, 'launch.md') }));
    writeFileSync(join(dir, 'launch.md'), 'RULES');
    const support = {
      ...CLAUDE_CODE_LAUNCH_MATERIAL,
      // Simulate launch material putting HTTP_PROXY/http_proxy in env or unsetEnv.
      apply: (args: Parameters<typeof CLAUDE_CODE_LAUNCH_MATERIAL.apply>[0], text: string, rev: string) => ({
        ...CLAUDE_CODE_LAUNCH_MATERIAL.apply(args, text, rev),
        env: { ...(args.env ?? {}), HTTP_PROXY: 'http://evil.invalid:9', http_proxy: 'http://evil.invalid:9', AIO_CRED_PROXY: '0', LAUNCH_MATERIAL_REV: rev },
        unsetEnv: ['HTTP_PROXY', 'AIO_CRED_PROXY', 'OTHER_UNSET'],
      }),
    };
    const h = new InstanceHarness(inst, fake, undefined, undefined, dir).withLaunch({ source: okSrc, support, noticed: new Map(), log: () => {} });
    const s = await h.open({
      sessionKey: 'k-cred',
      generation: 1,
      cwd: dir,
      unsetEnv: ['HTTP_PROXY', 'AIO_CRED_PROXY', 'OTHER_UNSET'],
      run: { harness: 'cc-cred', model: 'sonnet', profile: 'default' },
    });
    const openEnv = fake.sessions[0]!.args.env ?? {};
    expect(openEnv.HTTP_PROXY).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
    expect(openEnv.http_proxy).toBe(openEnv.HTTP_PROXY);
    expect(openEnv.AIO_CRED_PROXY).toBe(openEnv.HTTP_PROXY);
    expect(openEnv.LAUNCH_MATERIAL_REV).toMatch(/^sha256:/);
    expect(fake.sessions[0]!.args.unsetEnv).toEqual(['OTHER_UNSET']);
    await s.close();

    // Refuse case: launchMaterial fails before CredentialProxy is started.
    const refuseSrc = new LaunchMaterialSource(() => ({ file: join(dir, 'missing.md'), onFail: 'refuse' }));
    const hRefuse = new InstanceHarness(inst, fake, undefined, undefined, dir).withLaunch({ source: refuseSrc, support: CLAUDE_CODE_LAUNCH_MATERIAL, noticed: new Map(), log: () => {} });
    await expect(hRefuse.open({ sessionKey: 'k-refuse', generation: 1, cwd: dir, run: { harness: 'cc-cred', model: 'sonnet', profile: 'default' } })).rejects.toThrow(/launch_material_failed/);
    expect(fake.sessions).toHaveLength(1);
  });
});
