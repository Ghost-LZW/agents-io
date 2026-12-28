import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { LaunchMaterialSource, prepareLaunch, type RunSpec } from '@agents-io/protocol';
import { loadConfig, readConfigFile, writePaneDefault, writePaneStartupPolicy, type Instance } from '../src/config.js';
import { main } from '../src/main.js';
import { CLAUDE_CODE_LAUNCH_MATERIAL, CREDENTIAL_HELPERS } from '@agents-io/harness-claude-code';
import { claudePaneCommand, codexPaneCommand, acpPaneCommand } from '../src/pane/command.js';
import { paneDriverFor, paneDriverKinds } from '../src/pane/drivers.js';

/*
 * The terminal UI's command line in a pane (docs/design/session-placement §5.2): what it is given
 * of the open's run, checked against the interactive CLI's own flags (`claude --help`: `--effort
 * <level>` is one).
 */
const inst = { name: 'claude', kind: 'claude-code', env: {}, profiles: {}, options: {}, run: {}, launch: { claudePath: '/opt/stub/claude' } } as unknown as Instance;
const run = (o: Partial<RunSpec> = {}) => ({ profile: 'restricted', ...o }) as RunSpec;

describe('pane: the Claude Code command line', () => {
  it("launch material in a pane: --append-system-prompt holds the session's text then the material, LAUNCH_MATERIAL_REV is in its environment; without the section the command line and environment are byte for byte as before #PL-12", async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aio-pane-launch-'));
    const marker = `pane-rule-${randomUUID()}`;
    writeFileSync(join(dir, 'launch.md'), marker);
    const args = { cwd: dir, run: run({ model: 'opus-x' }), instructions: 'OWN', options: { sdk: { systemPrompt: 'ignored by a pane' } } };
    const before = claudePaneCommand(inst, { uuid: 'u-lm', run: args.run, instructions: args.instructions }, { PATH: '/usr/bin' });
    // No section: the very same arguments, so the very same command.
    const none = await prepareLaunch(undefined, args, { kind: 'claude-code', support: CLAUDE_CODE_LAUNCH_MATERIAL, hosting: 'pane' });
    expect(none.ok && none.args).toBe(args);
    const src = new LaunchMaterialSource(() => ({ file: join(dir, 'launch.md') }));
    const r = await prepareLaunch(src, args, { kind: 'claude-code', support: CLAUDE_CODE_LAUNCH_MATERIAL, hosting: 'pane' });
    if (!r.ok) throw new Error('refused');
    expect(r.outcome).toMatchObject({ state: 'applied', source: 'file', rev: expect.stringMatching(/^sha256:/) });
    const c = claudePaneCommand(inst, { uuid: 'u-lm', run: r.args.run, instructions: r.args.instructions!, ...(r.args.env ? { modelEnv: r.args.env } : {}) }, { PATH: '/usr/bin' });
    const at = c.argv.indexOf('--append-system-prompt');
    expect(c.argv[at + 1]).toBe(`OWN\n\n${marker}`);
    expect(c.argv.filter((a) => a !== `OWN\n\n${marker}`)).toEqual(before.argv.filter((a) => a !== 'OWN'));
    expect(c.env).toEqual({ ...before.env, LAUNCH_MATERIAL_REV: r.outcome!.rev });
    expect(c.unset).toEqual(before.unset);
  });

  it('an effort Claude Code takes goes as --effort, with nothing noted; one it does not take is left out and named in the note #PL-9', () => {
    const c = claudePaneCommand(inst, { uuid: 'u-1', run: run({ model: 'opus-x', effort: 'high' }), prompt: 'hi' }, {});
    expect(c.argv.slice(0, 7)).toEqual(['/opt/stub/claude', '--session-id', 'u-1', '--model', 'opus-x', '--effort', 'high']);
    expect(c.argv.slice(-2)).toEqual(['--', 'hi']);
    expect(c.note).toBeUndefined();
    const odd = claudePaneCommand(inst, { uuid: 'u-2', run: run({ effort: 'turbo' }) }, {});
    expect(odd.argv).not.toContain('--effort');
    expect(odd.note).toBe('the terminal UI does not take effort turbo');
    expect(claudePaneCommand(inst, { uuid: 'u-3', run: run() }, {}).argv).not.toContain('--effort');
  });

  it('the instance\'s env over the executor\'s, a null one removed; its settings, setting sources, plugin and extra directories as the CLI\'s flags, none in the isolated posture #PL-9', () => {
    const withSettings = { ...inst, env: { A: 'inst', GONE: undefined }, launch: { claudePath: '/opt/stub/claude', settings: { env: { X: '1' } }, settingSources: ['user'], plugins: ['/p'], additionalDirectories: ['/d'] } } as unknown as Instance;
    const c = claudePaneCommand(withSettings, { uuid: 'u-4', run: run() }, { A: 'base', GONE: 'x', KEEP: 'k' });
    expect(c.env).toMatchObject({ A: 'inst', KEEP: 'k' });
    expect(c.env).not.toHaveProperty('GONE');
    const at = c.argv.indexOf('--settings');
    expect(c.argv.slice(at, at + 8)).toEqual(['--settings', '{"env":{"X":"1"}}', '--setting-sources', 'user', '--plugin-dir', '/p', '--add-dir', '/d']);
    const iso = claudePaneCommand(withSettings, { uuid: 'u-5', run: run(), isolatedPosture: true }, {});
    expect(iso.argv).not.toContain('--settings');
    expect(iso.argv).not.toContain('--add-dir');
  });

  it('a pane-only instance as the local executor\'s config writes it: env null unsets, env:NAME resolves from the executor\'s environment; pane default is written by a rename, 0600 #PL-9', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aio-pane-cfg-'));
    const path = join(dir, 'config.json');
    writeFileSync(path, JSON.stringify({ hosts: { h_aaaaaaaaaaaaaaaa: { url: 'ws://127.0.0.1:1/executor' } }, harnesses: { cc: { use: 'claude-code', mode: 'pane', settings: { env: { T: 'env:AIO_T_TOK' } }, env: { GONE: null, K: 'env:AIO_T_SRC' } } } }));
    const cfg = await loadConfig(path, { AIO_T_SRC: 'v', AIO_T_TOK: 't' });
    const cc = cfg.instances.get('cc')!;
    expect(cc.unavailable).toBeUndefined();
    expect(cc.env).toEqual({ GONE: undefined, K: 'v', T: 't' });
    expect(cc.mode).toBe('pane');
    writePaneDefault(path, 'pane');
    expect(JSON.parse(readFileSync(path, 'utf8')).pane).toEqual({ default: 'pane' });
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(readdirSync(dir)).toEqual(['config.json']);
  });

  it('a resolved model\'s settings file is laid over the instance\'s in a private session file (0600, in a 0700 directory) named by host and binding: its own file\'s permissions kept, the routing env over its env, the unset variable and the credential helpers emptied; isolated, the routing alone; an unreadable own file or no directory is refused model_unavailable, naming no value #PL-2 #PL-8', () => {
    const dir = mkdtempSync(join(tmpdir(), 'aio-pane-settings-'));
    const files = join(dir, 'session-files');
    const key = `made-up-key-${randomUUID()}`;
    const route = join(dir, 'route.json');
    writeFileSync(route, JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://gateway.example.test', ANTHROPIC_AUTH_TOKEN: key } }));
    const ownFile = join(dir, 'owner-settings.json');
    writeFileSync(ownFile, JSON.stringify({ env: { KEEP: '1', ANTHROPIC_API_KEY: 'made-up-owner' }, permissions: { deny: ['Bash(rm:*)'] } }));
    const args = { uuid: 'u-1', run: run(), modelLaunchArgs: ['--settings', route], modelUnset: ['ANTHROPIC_API_KEY'], sessionFiles: { dir: files, session: 'b_1', host: 'h_a' } };
    // The catalog routes elsewhere: every credential helper emptied (no helper of the person's, in any settings layer, hands its key to that endpoint).
    const helpers = Object.fromEntries(CREDENTIAL_HELPERS.map((h) => [h, '']));
    const at = (argv: string[]) => argv[argv.indexOf('--settings') + 1]!;
    const withFile = { ...inst, launch: { claudePath: '/opt/stub/claude', settings: ownFile } } as unknown as Instance;
    const c = claudePaneCommand(withFile, args, {});
    expect(c.settingsFile).toBe(at(c.argv));
    expect(c.settingsFile!.startsWith(files + '/')).toBe(true);
    expect(statSync(c.settingsFile!).mode & 0o777).toBe(0o600);
    expect(statSync(files).mode & 0o777).toBe(0o700);
    expect(JSON.parse(readFileSync(c.settingsFile!, 'utf8'))).toEqual({ env: { KEEP: '1', ANTHROPIC_API_KEY: '', ANTHROPIC_BASE_URL: 'https://gateway.example.test', ANTHROPIC_AUTH_TOKEN: key }, permissions: { deny: ['Bash(rm:*)'] }, ...helpers });
    // Never the content on the command line or in the environment it is given.
    expect(JSON.stringify([c.argv, c.env, c.unset, c.note])).not.toContain(key);
    const withObject = { ...inst, launch: { claudePath: '/opt/stub/claude', settings: { env: { KEEP: '2' }, permissions: { deny: ['WebFetch'] } } } } as unknown as Instance;
    const o = claudePaneCommand(withObject, args, {});
    expect(JSON.parse(readFileSync(at(o.argv), 'utf8'))).toEqual({ env: { KEEP: '2', ANTHROPIC_API_KEY: '', ANTHROPIC_BASE_URL: 'https://gateway.example.test', ANTHROPIC_AUTH_TOKEN: key }, permissions: { deny: ['WebFetch'] }, ...helpers });
    const iso = claudePaneCommand(withFile, { ...args, isolatedPosture: true }, {});
    expect(JSON.parse(readFileSync(at(iso.argv), 'utf8'))).toEqual({ env: { ANTHROPIC_API_KEY: '', ANTHROPIC_BASE_URL: 'https://gateway.example.test', ANTHROPIC_AUTH_TOKEN: key }, ...helpers });
    // One name per host and binding (a restarted executor writes it again where the terminal UI points; another host's same binding id is another file).
    expect(readdirSync(files)).toEqual(['pane-h_a~b_1.json']);
    const other = claudePaneCommand(withFile, { ...args, sessionFiles: { dir: files, session: 'b_1', host: 'h_b' } }, {});
    expect(readdirSync(files).sort()).toEqual(['pane-h_a~b_1.json', 'pane-h_b~b_1.json']);
    rmSync(other.settingsFile!);
    const missing = { ...inst, launch: { claudePath: '/opt/stub/claude', settings: join(dir, 'none.json') } } as unknown as Instance;
    for (const [i, a] of [[missing, args], [withFile, { ...args, sessionFiles: { dir: undefined, session: 'b_1' } }]] as const) {
      let err: (Error & { code?: string; detail?: unknown }) | undefined;
      try {
        claudePaneCommand(i, a, {});
      } catch (e) {
        err = e as Error & { code?: string };
      }
      expect(err).toMatchObject({ code: 'model_unavailable', detail: { reason: 'settings_overlay' } });
      expect(JSON.stringify([err!.message, err!.detail])).not.toContain('made-up');
    }
    expect(readdirSync(files)).toEqual(['pane-h_a~b_1.json']);
    // Without a resolved settings file: the instance's own, as it was.
    expect(at(claudePaneCommand(withFile, { uuid: 'u-2', run: run() }, {}).argv)).toBe(ownFile);
    rmSync(dir, { recursive: true, force: true });
  });

  it('the session\'s own roles\' models (run.aliases) go into its environment and over the settings layers in its private overlay, with or without a catalog file; none in the command line #session.create.aliases #HS-2', () => {
    const files = mkdtempSync(join(tmpdir(), 'aio-pane-roles-'));
    try {
      const aliases = { subagent: 'sub-made-up', opus: 'opus-made-up' };
      const withSettings = { ...inst, launch: { claudePath: '/opt/stub/claude', settings: { env: { ANTHROPIC_DEFAULT_OPUS_MODEL: 'own' }, permissions: { deny: ['WebFetch'] } } } } as unknown as Instance;
      const c = claudePaneCommand(withSettings, { uuid: 'u-r', run: run({ aliases }), sessionFiles: { dir: files, session: 'b_r', host: 'h_a' } }, { PATH: '/usr/bin' });
      expect(c.env).toMatchObject({ CLAUDE_CODE_SUBAGENT_MODEL: 'sub-made-up', ANTHROPIC_DEFAULT_OPUS_MODEL: 'opus-made-up' });
      expect(c.argv.join(' ')).not.toContain('opus-made-up');
      const at = c.argv.indexOf('--settings');
      expect(c.settingsFile).toBe(c.argv[at + 1]);
      expect(JSON.parse(readFileSync(c.settingsFile!, 'utf8'))).toEqual({ permissions: { deny: ['WebFetch'] }, env: { ANTHROPIC_DEFAULT_OPUS_MODEL: 'opus-made-up', CLAUDE_CODE_SUBAGENT_MODEL: 'sub-made-up' } });
      // None: as before, no file.
      const plain = claudePaneCommand(withSettings, { uuid: 'u-r2', run: run(), sessionFiles: { dir: files, session: 'b_r2', host: 'h_a' } }, { PATH: '/usr/bin' });
      expect(plain.settingsFile).toBeUndefined();
      expect(plain.env).not.toHaveProperty('CLAUDE_CODE_SUBAGENT_MODEL');
    } finally {
      rmSync(files, { recursive: true, force: true });
    }
  });

  it('the session\'s own settings and variables (run.settings, run.env) go over every layer: the overlay holds them, a secret is read here and never on the command line, permissions.defaultMode is its mode; none in the isolated posture #session.create.settings #HS-1', () => {
    const files = mkdtempSync(join(tmpdir(), 'aio-pane-own-'));
    try {
      const withSettings = { ...inst, launch: { claudePath: '/opt/stub/claude', configDir: '/home/u/.claude', settings: { env: { ANTHROPIC_BASE_URL: 'https://own.example' }, permissions: { deny: ['WebFetch'] } } } } as unknown as Instance;
      const r = run({ settings: { 'permissions.defaultMode': 'acceptEdits', 'hooks.Stop': [{ hooks: [{ type: 'command', command: 'true' }] }] }, env: { ANTHROPIC_BASE_URL: 'https://gw.example', ANTHROPIC_API_KEY: { secret: 'gw' }, CLAUDE_CONFIG_DIR: '/home/u/.config/claude' } });
      const c = claudePaneCommand(withSettings, { uuid: 'u-o', run: r, secret: (n) => (n === 'gw' ? 'sk-made-up' : undefined), sessionFiles: { dir: files, session: 'b_o', host: 'h_a' } }, { PATH: '/usr/bin' });
      expect(c.env).toMatchObject({ ANTHROPIC_BASE_URL: 'https://gw.example', ANTHROPIC_API_KEY: 'sk-made-up', CLAUDE_CONFIG_DIR: '/home/u/.config/claude' });
      expect(c.argv.join(' ')).not.toContain('sk-made-up');
      expect(c.argv[c.argv.indexOf('--permission-mode') + 1]).toBe('acceptEdits');
      const file = JSON.parse(readFileSync(c.argv[c.argv.indexOf('--settings') + 1]!, 'utf8'));
      expect(file).toEqual({
        permissions: { deny: ['WebFetch'], defaultMode: 'acceptEdits' },
        hooks: { Stop: [{ hooks: [{ type: 'command', command: 'true' }] }] },
        env: { ANTHROPIC_BASE_URL: 'https://gw.example', ANTHROPIC_API_KEY: 'sk-made-up', CLAUDE_CONFIG_DIR: '/home/u/.config/claude' },
      });
      // A secret this machine does not have: refused, naming it.
      expect(() => claudePaneCommand(withSettings, { uuid: 'u-o2', run: r, sessionFiles: { dir: files, session: 'b_o2', host: 'h_a' } }, { PATH: '/usr/bin' })).toThrow(/gw/);
      // The isolated posture: none of them.
      const iso = claudePaneCommand(withSettings, { uuid: 'u-o3', run: r, isolatedPosture: true, sessionFiles: { dir: files, session: 'b_o3', host: 'h_a' } }, { PATH: '/usr/bin' });
      expect(iso.env).not.toHaveProperty('ANTHROPIC_API_KEY');
      expect(iso.argv[iso.argv.indexOf('--permission-mode') + 1]).toBe('default');
    } finally {
      rmSync(files, { recursive: true, force: true });
    }
  });

  it('Codex in a pane: the session\'s own config.toml keys as -c after the instance\'s, its approval policy and sandbox instead of the profile\'s flags, its variables over CODEX_HOME #session.create.settings #HS-1', () => {
    const cx = { name: 'codex', kind: 'codex', env: {}, profiles: {}, options: {}, run: {}, launch: { bin: '/opt/stub/codex', codexHome: '/home/u/.codex', config: { model_verbosity: 'low' } } } as unknown as Instance;
    const c = codexPaneCommand(cx, { run: run({ settings: { model_verbosity: 'high', approval_policy: 'on-request', 'sandbox_workspace_write.network_access': true }, env: { CODEX_HOME: '/home/u/.codex-b', OPENAI_API_KEY: { secret: 'oa' } } }), secret: () => 'sk-x' }, { PATH: '/usr/bin' });
    const line = c.argv.join(' ');
    expect(line).not.toContain('--dangerously-bypass-approvals-and-sandbox');
    expect(line).not.toContain(' -a ');
    expect(line).toMatch(/ -s [a-z-]+ /);
    expect(line.indexOf('model_verbosity="low"')).toBeLessThan(line.indexOf('model_verbosity="high"'));
    expect(line).toContain('approval_policy="on-request"');
    expect(line).toContain('sandbox_workspace_write.network_access=true');
    expect(c.env).toMatchObject({ CODEX_HOME: '/home/u/.codex-b', OPENAI_API_KEY: 'sk-x' });
    expect(line).not.toContain('sk-x');
  });

  it('agy in a pane: the session\'s own settings as --settings, its variables in the environment #session.create.settings #HS-1', () => {
    const agy = { name: 'agy', kind: 'acp', env: {}, profiles: {}, options: {}, run: {}, launch: { command: '/opt/stub/agy', flavor: 'agy' } } as unknown as Instance;
    const c = acpPaneCommand(agy, { run: run({ settings: { 'permissions.allow': ['Bash(ls)'] }, env: { AGY_X: '1' } }) }, { PATH: '/usr/bin' });
    expect(JSON.parse(c.argv[c.argv.indexOf('--settings') + 1]!)).toEqual({ permissions: { allow: ['Bash(ls)'] } });
    expect(c.env.AGY_X).toBe('1');
  });

  it('computes injectedApiKey strictly from inst.env/modelEnv minus modelUnset (never ambient base) and populates permissionMode #PL-9 #OV-5', () => {
    // 1. Ambient base ANTHROPIC_API_KEY -> injectedApiKey: false.
    const ambient = claudePaneCommand(inst, { uuid: 'u-amb', run: run() }, { ANTHROPIC_API_KEY: 'sk-ambient' });
    expect(ambient.injectedApiKey).toBe(false);
    expect(ambient.permissionMode).toBe('default');

    // 2. Non-empty inst.env.ANTHROPIC_API_KEY -> injectedApiKey: true.
    const fromInst = { ...inst, env: { ANTHROPIC_API_KEY: 'sk-inst' } } as unknown as Instance;
    expect(claudePaneCommand(fromInst, { uuid: 'u-inst', run: run() }, {}).injectedApiKey).toBe(true);

    // 3. Non-empty modelEnv.ANTHROPIC_API_KEY (even if inst.env cleared it) -> injectedApiKey: true.
    const clearedInst = { ...inst, env: { ANTHROPIC_API_KEY: undefined } } as unknown as Instance;
    expect(claudePaneCommand(clearedInst, { uuid: 'u-mod', run: run(), modelEnv: { ANTHROPIC_API_KEY: 'sk-model' } }, { ANTHROPIC_API_KEY: 'sk-ambient' }).injectedApiKey).toBe(true);

    // 4. Empty string in inst.env or modelEnv -> injectedApiKey: false.
    const emptyInst = { ...inst, env: { ANTHROPIC_API_KEY: '' } } as unknown as Instance;
    expect(claudePaneCommand(emptyInst, { uuid: 'u-empty-1', run: run() }, {}).injectedApiKey).toBe(false);
    expect(claudePaneCommand(fromInst, { uuid: 'u-empty-2', run: run(), modelEnv: { ANTHROPIC_API_KEY: '' } }, {}).injectedApiKey).toBe(false);

    // 5. Cleared by inst.env undefined (null in config) or modelUnset -> injectedApiKey: false.
    expect(claudePaneCommand(clearedInst, { uuid: 'u-null', run: run() }, { ANTHROPIC_API_KEY: 'sk-ambient' }).injectedApiKey).toBe(false);
    expect(claudePaneCommand(fromInst, { uuid: 'u-unset', run: run(), modelUnset: ['ANTHROPIC_API_KEY'] }, {}).injectedApiKey).toBe(false);

    // 6. permissionMode reflects profile and isolatedPosture.
    expect(claudePaneCommand(inst, { uuid: 'u-bp', run: run({ profile: 'bypass' }) }, {}).permissionMode).toBe('bypassPermissions');
    expect(claudePaneCommand(inst, { uuid: 'u-iso', run: run({ profile: 'bypass' }), isolatedPosture: true }, {}).permissionMode).toBe('default');
  });

  it('honours run.mode=plan unless isolatedPosture, and always includes attachmentsDir via --add-dir even in isolatedPosture #PL-9', () => {
    const withExtra = { ...inst, launch: { claudePath: '/opt/stub/claude', additionalDirectories: ['/extra'] } } as unknown as Instance;
    const planCmd = claudePaneCommand(withExtra, { uuid: 'u-plan', run: run({ mode: 'plan' }), attachmentsDir: '/tmp/attach/b_1' }, {});
    expect(planCmd.permissionMode).toBe('plan');
    expect(planCmd.argv).toContain('--permission-mode');
    expect(planCmd.argv[planCmd.argv.indexOf('--permission-mode') + 1]).toBe('plan');
    expect(planCmd.argv).toContain('/extra');
    expect(planCmd.argv).toContain('/tmp/attach/b_1');

    const isoPlan = claudePaneCommand(withExtra, { uuid: 'u-iso-plan', run: run({ mode: 'plan' }), isolatedPosture: true, attachmentsDir: '/tmp/attach/b_1' }, {});
    expect(isoPlan.permissionMode).toBe('default');
    expect(isoPlan.argv).not.toContain('/extra');
    expect(isoPlan.argv).toContain('--add-dir');
    expect(isoPlan.argv[isoPlan.argv.indexOf('--add-dir') + 1]).toBe('/tmp/attach/b_1');
  });
});

describe('pane: Codex and ACP/agy command lines & drivers', () => {
  const codexInst = {
    name: 'codex-main',
    kind: 'codex',
    env: { OPENAI_API_KEY: 'sk-codex' },
    profiles: {
      restricted: { approvalPolicy: 'untrusted', sandbox: 'workspace-write' },
      bypass: { approvalPolicy: 'never', sandbox: 'danger-full-access' },
      onfail: { approvalPolicy: 'on-failure', sandbox: 'workspace-write' },
    },
    options: {},
    run: {},
    launch: { bin: '/opt/stub/codex', codexHome: '/tmp/codex-home', config: { 'mcp_servers.foo.enabled': false }, enable: ['shell_tool'], disable: ['legacy_mode'] },
  } as unknown as Instance;

  it('builds initial and resume codex invocations with clamped approvals, -- before positionals, images, modelLaunchArgs, and plan note #PL-9 #PL-8', () => {
    const init = codexPaneCommand(
      codexInst,
      {
        run: run({ profile: 'restricted', model: 'gpt-5', effort: 'high' }),
        instructions: 'Follow repo style',
        attachmentsDir: '/tmp/attach/b_1',
        imagePaths: ['/tmp/attach/b_1/1-a.png', '/tmp/attach/b_1/2-b.png'],
        modelLaunchArgs: ['-c', 'model_provider="custom"'],
        prompt: '-start-with-dash',
      },
      {},
    );
    expect(init.env.CODEX_HOME).toBe('/tmp/codex-home');
    expect(init.argv[0]).toBe('/opt/stub/codex');
    expect(init.argv.slice(-2)).toEqual(['--', '-start-with-dash']);
    expect(init.argv).toContain('-m');
    expect(init.argv[init.argv.indexOf('-m') + 1]).toBe('gpt-5');
    expect(init.argv).toContain('model_reasoning_effort="high"');
    // untrusted is clamped to on-request
    expect(init.argv[init.argv.indexOf('-a') + 1]).toBe('on-request');
    expect(init.argv[init.argv.indexOf('-s') + 1]).toBe('workspace-write');
    expect(init.argv).toContain('mcp_servers.foo.enabled=false');
    expect(init.argv).toContain('--enable');
    expect(init.argv).toContain('--disable');
    expect(init.argv).toContain('--add-dir');
    expect(init.argv[init.argv.indexOf('--add-dir') + 1]).toBe('/tmp/attach/b_1');
    expect(init.argv).toContain('developer_instructions="Follow repo style"');
    expect(init.argv.filter((a) => a === '-i')).toHaveLength(2);
    expect(init.argv.slice(-4)).toEqual(['-c', 'model_provider="custom"', '--', '-start-with-dash']);

    // Subcommand-like initial prompt stays after -- so it cannot invoke `codex review`
    const subLike = codexPaneCommand(codexInst, { run: run({ profile: 'onfail' }), prompt: 'review' }, {});
    expect(subLike.argv.slice(-2)).toEqual(['--', 'review']);
    expect(subLike.argv[subLike.argv.indexOf('-a') + 1]).toBe('on-request');

    // Resume puts `resume` before options, omits `--add-dir` (Codex 0.180+ refuses it on resume), and puts `-- <nativeId> [prompt]` at the end
    const res = codexPaneCommand(codexInst, { resume: true, uuid: 'th_123', run: run({ profile: 'bypass' }), attachmentsDir: '/tmp/attach/b_1', prompt: 'continue' }, {});
    expect(res.argv.slice(0, 2)).toEqual(['/opt/stub/codex', 'resume']);
    expect(res.argv).toContain('--dangerously-bypass-approvals-and-sandbox');
    expect(res.argv).not.toContain('-a');
    expect(res.argv).not.toContain('--add-dir');
    expect(res.addDirs).toBeUndefined();
    expect(res.argv.slice(-3)).toEqual(['--', 'th_123', 'continue']);

    // The built-in bypass (an instance that configures no profiles) is YOLO too: no sandbox, never ask.
    const builtIn = { ...codexInst, profiles: {} } as unknown as Instance;
    const yolo = codexPaneCommand(builtIn, { run: run({ profile: 'bypass' }) }, {});
    expect(yolo.permissionMode).toBe('bypass');
    const narrowed = codexPaneCommand(builtIn, { run: run({ profile: 'bypass', settings: { approval_policy: 'on-request' } }) }, {});
    expect(narrowed.permissionMode).toBe('on-request');
    expect(yolo.argv).toContain('--dangerously-bypass-approvals-and-sandbox');
    expect(yolo.argv).not.toContain('-s');
    expect(yolo.argv).not.toContain('workspace-write');
    const builtInRestricted = codexPaneCommand(builtIn, { run: run({ profile: 'restricted' }) }, {});
    expect(builtInRestricted.argv[builtInRestricted.argv.indexOf('-s') + 1]).toBe('workspace-write');

    // isolatedPosture overrides bypass -> -a on-request -s read-only
    const iso = codexPaneCommand(codexInst, { run: run({ profile: 'bypass' }), isolatedPosture: true, attachmentsDir: '/tmp/attach/b_1' }, {});
    expect(iso.argv).not.toContain('--dangerously-bypass-approvals-and-sandbox');
    expect(iso.argv[iso.argv.indexOf('-a') + 1]).toBe('on-request');
    expect(iso.argv[iso.argv.indexOf('-s') + 1]).toBe('read-only');

    // mode: 'plan' applies -s read-only and notes lack of native plan flag without passing collaboration_mode="plan"
    const planCmd = codexPaneCommand(codexInst, { run: run({ profile: 'bypass', mode: 'plan' }) }, {});
    expect(planCmd.argv).not.toContain('--dangerously-bypass-approvals-and-sandbox');
    expect(planCmd.argv[planCmd.argv.indexOf('-s') + 1]).toBe('read-only');
    expect(planCmd.argv.join(' ')).not.toContain('collaboration_mode');
    expect(planCmd.note).toMatch(/native plan flag/i);
  });

  it('a codex that has the shared app-server daemon (0.174+, its --help names --no-daemon) runs its own server in a pane: started and resumed; one without it, or a launch naming its server, is not told; --help is asked once per binary #PL-9', () => {
    const dir = mkdtempSync(join(tmpdir(), 'aio-codex-nodaemon-'));
    try {
      const stub = (name: string, help: string) => {
        const file = join(dir, name);
        // Each run of `--help` leaves a line, so the test counts how often the binary was asked.
        writeFileSync(file, `#!/bin/sh\necho x >> '${file}.asked'\n[ "$1" = --help ] && printf '%s\\n' '${help}' && exit 0\nexit 3\n`, { mode: 0o755 });
        return file;
      };
      const daemon = stub('codex-0177', 'Usage: codex [OPTIONS] [PROMPT]\n      --no-alt-screen\n      --no-daemon\n  -h, --help');
      const old = stub('codex-0171', 'Usage: codex [OPTIONS] [PROMPT]\n      --no-alt-screen\n  -h, --help');
      const asked = (file: string) => (readFileSync(`${file}.asked`, 'utf8').match(/x/g) ?? []).length;
      const withBin = (bin: string) => ({ ...codexInst, launch: { ...(codexInst.launch as object), bin } }) as unknown as Instance;

      const init = codexPaneCommand(withBin(daemon), { run: run({ profile: 'bypass', model: 'gpt-x' }), prompt: 'hi' }, { PATH: '/usr/bin:/bin' });
      expect(init.argv.slice(0, 2)).toEqual([daemon, '--no-daemon']);
      expect(init.argv.slice(-2)).toEqual(['--', 'hi']);
      const res = codexPaneCommand(withBin(daemon), { resume: true, uuid: 'th_1', run: run({ profile: 'bypass' }) }, { PATH: '/usr/bin:/bin' });
      expect(res.argv.slice(0, 3)).toEqual([daemon, 'resume', '--no-daemon']);
      expect(res.argv.slice(-2)).toEqual(['--', 'th_1']);
      expect(asked(daemon)).toBe(1);

      // A launch that names its own server keeps it (the flag would contradict it); one that already says it is not told twice.
      const remote = codexPaneCommand(withBin(daemon), { run: run({ profile: 'bypass' }), modelLaunchArgs: ['--remote', 'unix:///tmp/s.sock'] }, { PATH: '/usr/bin:/bin' });
      expect(remote.argv).not.toContain('--no-daemon');
      const said = codexPaneCommand(withBin(daemon), { run: run({ profile: 'bypass' }), modelLaunchArgs: ['--no-daemon'] }, { PATH: '/usr/bin:/bin' });
      expect(said.argv.filter((a) => a === '--no-daemon')).toHaveLength(1);

      const before = codexPaneCommand(withBin(old), { run: run({ profile: 'bypass' }) }, { PATH: '/usr/bin:/bin' });
      expect(before.argv).not.toContain('--no-daemon');
      // A binary that is missing or cannot be asked is not given the flag.
      expect(codexPaneCommand(codexInst, { run: run({ profile: 'bypass' }) }, {}).argv).not.toContain('--no-daemon');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('builds agy-flavored ACP invocations and rejects generic stdio ACP servers #PL-9 #PL-8', () => {
    const agyInst = {
      name: 'agy-main',
      kind: 'acp',
      env: {},
      profiles: { bypass: 'bypass' },
      options: {},
      run: {},
      launch: { command: '/opt/stub/agy', args: ['acp', '--extra'] },
    } as unknown as Instance;
    const genericAcp = {
      name: 'claude-acp',
      kind: 'acp',
      env: {},
      profiles: {},
      options: {},
      run: {},
      launch: { command: '/opt/stub/claude-agent-acp', args: [] },
    } as unknown as Instance;

    expect(paneDriverKinds()).toEqual(['claude-code', 'codex', 'acp']);
    expect(paneDriverFor('acp')!.supports(agyInst)).toEqual({ ok: true });
    expect(paneDriverFor('acp')!.supports(genericAcp)).toEqual({
      ok: false,
      reason: 'ACP server /opt/stub/claude-agent-acp has no interactive terminal UI; runs headless',
    });
    expect(() => acpPaneCommand(genericAcp, { run: run() }, {})).toThrow(/has no interactive terminal UI/);

    const cmd = acpPaneCommand(
      agyInst,
      {
        resume: true,
        uuid: 'conv_99',
        run: run({ profile: 'restricted', model: 'gemini-3', effort: 'high', mode: 'plan' }),
        attachmentsDir: '/tmp/attach/b_2',
        prompt: 'hello agy',
        instructions: 'Be brief',
      },
      {},
    );
    expect(cmd.argv).toEqual([
      '/opt/stub/agy',
      '--extra',
      '--conversation',
      'conv_99',
      '--model',
      'gemini-3',
      '--effort',
      'high',
      '--mode',
      'plan',
      '--add-dir',
      '/tmp/attach/b_2',
      '--prompt-interactive',
      'hello agy',
    ]);
    expect(cmd.note).toMatch(/--append-system-prompt/);

    const selected = (model: string, effort?: string) => acpPaneCommand(agyInst, { run: run({ model, effort }) }, {}).argv.slice(2);
    expect(selected('gemini-4-neon-high', 'xhigh')).toEqual(['--model', 'gemini-4-neon', '--effort', 'xhigh']);
    expect(selected('Gemini 4 Neon (High)', 'low')).toEqual(['--model', 'gemini-4-neon', '--effort', 'low']);
    expect(selected('claude-sonnet-5-5-medium', 'high')).toEqual(['--model', 'claude-sonnet-5-5', '--effort', 'high']);
    expect(selected('gemini-4-neon-low')).toEqual(['--model', 'gemini-4-neon-low']);
    expect(selected('custom-high', 'low')).toContain('custom-high');
    expect(selected('gemini-pro-orchestrator-neon')).toEqual(['--model', 'gemini-pro-orchestrator-neon']);

    const isoAgy = acpPaneCommand(agyInst, { run: run({ profile: 'bypass', mode: 'plan' }), isolatedPosture: true }, {});
    expect(isoAgy.argv).toContain('--sandbox');
    expect(isoAgy.argv).not.toContain('--mode');
    expect(isoAgy.argv).not.toContain('--dangerously-skip-permissions');

    expect(() => acpPaneCommand(agyInst, { run: run(), modelLaunchArgs: ['--model-arg'] }, {})).toThrow(/resolved model launch arguments/);
  });
});

describe('pane startup-policy CLI (executor)', () => {
  async function captureMain(argv: readonly string[], prog = 'aio-exec') {
    let out = '';
    let err = '';
    const o = vi.spyOn(process.stdout, 'write').mockImplementation((s) => ((out += String(s)), true));
    const e = vi.spyOn(process.stderr, 'write').mockImplementation((s) => ((err += String(s)), true));
    try {
      return { code: await main(argv, process.env, prog), out, err };
    } finally {
      o.mockRestore();
      e.mockRestore();
    }
  }

  it('reads, sets, merges, validates, and clears pane.startupPolicy atomically (0600) with and without --json #PL-9 #OV-5', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aio-pane-policy-'));
    try {
      const cfgPath = join(dir, 'config.json');
      writeFileSync(
        cfgPath,
        JSON.stringify({
          hosts: { h_aaaaaaaaaaaaaaaa: { url: 'ws://127.0.0.1:1/executor' } },
          harnesses: { cc: { use: 'claude-code' } },
          pane: { default: 'pane' },
        }),
        { mode: 0o600 },
      );

      // Initial read (unset)
      const r0 = await captureMain(['pane', 'startup-policy', '--json', '--config', cfgPath], 'aio exec');
      expect(r0.code).toBe(0);
      expect(r0.err).toBe('');
      expect(JSON.parse(r0.out)).toEqual({ startupPolicy: {}, configured: false, configPath: cfgPath });

      const r0Text = await captureMain(['pane', 'startup-policy', '--config', cfgPath], 'aio exec');
      expect(r0Text.code).toBe(0);
      expect(r0Text.out).toContain('startupPolicy: (not set)');
      expect(r0Text.err).toContain('aio pane startup-policy --local');

      // Set with repeatable --trust-root and mode flags
      const rSet = await captureMain(
        [
          'pane',
          'startup-policy',
          'set',
          '--trust',
          'ask',
          '--cosmetic',
          'auto',
          '--trust-root',
          '~/repos',
          '--trust-root',
          '/opt/work',
          '--json',
          '--config',
          cfgPath,
        ],
        'aio exec',
      );
      expect(rSet.code).toBe(0);
      expect(rSet.err).toBe('');
      expect(JSON.parse(rSet.out)).toEqual({
        startupPolicy: {
          trust: 'ask',
          cosmetic: 'auto',
          trustRoots: ['~/repos', '/opt/work'],
        },
        configured: true,
        configPath: cfgPath,
      });
      expect(readConfigFile(cfgPath).pane).toEqual({
        default: 'pane',
        startupPolicy: {
          trust: 'ask',
          cosmetic: 'auto',
          trustRoots: ['~/repos', '/opt/work'],
        },
      });
      expect(statSync(cfgPath).mode & 0o777).toBe(0o600);
      expect(readdirSync(dir)).toEqual(['config.json']);

      // Merge update: clear trust, set bypassWarning and apiKey, clear trustRoots
      const rMerge = await captureMain(
        [
          'pane',
          'startup-policy',
          'set',
          '--trust',
          'clear',
          '--bypass-warning',
          'auto',
          '--api-key',
          'ask',
          '--clear-trust-roots',
          '--json',
          '--config',
          cfgPath,
        ],
      );
      expect(rMerge.code).toBe(0);
      expect(JSON.parse(rMerge.out)).toEqual({
        startupPolicy: {
          cosmetic: 'auto',
          bypassWarning: 'auto',
          apiKey: 'ask',
        },
        configured: true,
        configPath: cfgPath,
      });

      // Validation errors return exit 2 and clean JSON when --json is set
      const badRoot = await captureMain([
        'pane',
        'startup-policy',
        'set',
        '--trust-root',
        'relative/dir',
        '--json',
        '--config',
        cfgPath,
      ]);
      expect(badRoot.code).toBe(2);
      expect(badRoot.err).toBe('');
      expect(JSON.parse(badRoot.out)).toMatchObject({ ok: false, error: expect.stringContaining('absolute path') });

      const badMode = await captureMain([
        'pane',
        'startup-policy',
        'set',
        '--trust',
        'always',
        '--json',
        '--config',
        cfgPath,
      ]);
      expect(badMode.code).toBe(2);
      expect(JSON.parse(badMode.out)).toMatchObject({ ok: false, error: expect.stringContaining('ask, auto, or clear') });

      const noFlags = await captureMain(['pane', 'startup-policy', 'set', '--json', '--config', cfgPath]);
      expect(noFlags.code).toBe(2);
      expect(JSON.parse(noFlags.out)).toMatchObject({ ok: false, error: expect.stringContaining('at least one setting') });

      // Clear preserves pane.default and leaves 0600
      const rClear = await captureMain(['pane', 'startup-policy', 'clear', '--json', '--config', cfgPath]);
      expect(rClear.code).toBe(0);
      expect(rClear.err).toBe('');
      expect(JSON.parse(rClear.out)).toEqual({
        startupPolicy: {},
        configured: false,
        cleared: true,
        configPath: cfgPath,
      });
      expect(readConfigFile(cfgPath).pane).toEqual({ default: 'pane' });
      expect(statSync(cfgPath).mode & 0o777).toBe(0o600);

      // Direct helper rejects invalid path
      expect(() => writePaneStartupPolicy(cfgPath, { trustRoots: ['not-abs'] })).toThrow(/absolute path/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
