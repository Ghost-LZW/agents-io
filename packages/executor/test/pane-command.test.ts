import { mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import type { RunSpec } from '@agents-io/protocol';
import { loadConfig, writePaneDefault, type Instance } from '../src/config.js';
import { claudePaneCommand } from '../src/pane/command.js';

/*
 * The terminal UI's command line in a pane (docs/design/session-placement §5.2): what it is given
 * of the open's run, checked against the interactive CLI's own flags (`claude --help`: `--effort
 * <level>` is one).
 */
const inst = { name: 'claude', kind: 'claude-code', env: {}, profiles: {}, options: {}, run: {}, launch: { claudePath: '/opt/stub/claude' } } as unknown as Instance;
const run = (o: Partial<RunSpec> = {}) => ({ profile: 'restricted', ...o }) as RunSpec;

describe('pane: the Claude Code command line', () => {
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

  it('a resolved model\'s settings file is layered with the instance\'s: alone, the file; over an object, its env merged in; over the instance\'s own file, refused model_unavailable #PL-8', () => {
    const dir = mkdtempSync(join(tmpdir(), 'aio-pane-settings-'));
    const file = join(dir, 'route.json');
    writeFileSync(file, JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://gateway.example.com' } }));
    const args = { uuid: 'u-1', run: run(), modelLaunchArgs: ['--settings', file] };
    const at = (argv: string[]) => argv[argv.indexOf('--settings') + 1];
    expect(at(claudePaneCommand(inst, args, {}).argv)).toBe(file);
    const withObject = { ...inst, launch: { claudePath: '/opt/stub/claude', settings: { env: { KEEP: '1' }, permissions: { deny: ['Bash(rm:*)'] } } } } as unknown as Instance;
    expect(JSON.parse(at(claudePaneCommand(withObject, args, {}).argv))).toEqual({ env: { KEEP: '1', ANTHROPIC_BASE_URL: 'https://gateway.example.com' }, permissions: { deny: ['Bash(rm:*)'] } });
    const withFile = { ...inst, launch: { claudePath: '/opt/stub/claude', settings: '/etc/owner-settings.json' } } as unknown as Instance;
    expect(() => claudePaneCommand(withFile, args, {})).toThrow(expect.objectContaining({ code: 'model_unavailable' }));
    expect(at(claudePaneCommand(withFile, { uuid: 'u-2', run: run() }, {}).argv)).toBe('/etc/owner-settings.json');
  });
});
