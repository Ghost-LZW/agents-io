import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { LaunchMaterialSource, prepareLaunch, type RunSpec } from '@agents-io/protocol';
import { loadConfig, writePaneDefault, type Instance } from '../src/config.js';
import { CLAUDE_CODE_LAUNCH_MATERIAL, CREDENTIAL_HELPERS } from '@agents-io/harness-claude-code';
import { claudePaneCommand } from '../src/pane/command.js';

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
});
