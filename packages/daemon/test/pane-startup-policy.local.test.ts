import { chmodSync, lstatSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { cli } from './cli-helpers.js';
import { tmp } from './helpers.js';

describe('aio pane startup-policy', () => {
  it('reads, sets, merges, and clears local (default) and per-agent startupPolicy, preserving symlinks and mode', async () => {
    const dir = tmp('aio-pane-pol-');
    const cfgDir = join(dir, 'etc');
    mkdirSync(cfgDir, { recursive: true });
    const real = join(cfgDir, 'aio.config.json');
    writeFileSync(
      real,
      JSON.stringify(
        {
          dataDir: dir,
          executors: { local: true },
          agents: {
            coder: { harness: 'claude-code', mode: 'interactive' },
          },
        },
        null,
        2,
      ) + '\n',
    );
    chmodSync(real, 0o640);
    const cfgPath = join(dir, 'aio.config.json');
    symlinkSync(real, cfgPath);

    // Help works
    const help = await cli(['pane', '--help']);
    expect(help.code).toBe(0);
    expect(help.out).toContain('aio pane      startup-policy');

    // Default target is local (unset initially)
    const r0 = await cli(['--config', cfgPath, 'pane', 'startup-policy', '--json']);
    expect(r0.code).toBe(0);
    expect(r0.err).toBe('');
    expect(JSON.parse(r0.out)).toEqual({
      target: 'local',
      startupPolicy: {},
      configured: false,
      configPath: cfgPath,
    });

    // Setting --local promotes `executors.local: true` to `{ pane: { startupPolicy } }`
    const setLocal = await cli([
      '--config',
      cfgPath,
      'pane',
      'startup-policy',
      'set',
      '--trust',
      'ask',
      '--trust-root',
      '~/repos',
      '--trust-root',
      '/srv/app',
      '--json',
    ]);
    expect(setLocal.code).toBe(0);
    expect(setLocal.err).toBe('');
    expect(JSON.parse(setLocal.out)).toEqual({
      target: 'local',
      startupPolicy: {
        trust: 'ask',
        trustRoots: ['~/repos', '/srv/app'],
      },
      configured: true,
      configPath: cfgPath,
    });
    expect(lstatSync(cfgPath).isSymbolicLink()).toBe(true);
    expect(statSync(real).mode & 0o777).toBe(0o640);
    expect(JSON.parse(readFileSync(real, 'utf8')).executors.local).toEqual({
      pane: {
        startupPolicy: {
          trust: 'ask',
          trustRoots: ['~/repos', '/srv/app'],
        },
      },
    });

    // Merge on local and clear trustRoots
    const mergeLocal = await cli([
      '--config',
      cfgPath,
      'pane',
      'startup-policy',
      'set',
      '--local',
      '--cosmetic',
      'auto',
      '--clear-trust-roots',
      '--json',
    ]);
    expect(mergeLocal.code).toBe(0);
    expect(JSON.parse(mergeLocal.out)).toEqual({
      target: 'local',
      startupPolicy: {
        trust: 'ask',
        cosmetic: 'auto',
      },
      configured: true,
      configPath: cfgPath,
    });

    // Clear local startupPolicy
    const clearLocal = await cli(['--config', cfgPath, 'pane', 'startup-policy', 'clear', '--local', '--json']);
    expect(clearLocal.code).toBe(0);
    expect(JSON.parse(clearLocal.out)).toEqual({
      target: 'local',
      startupPolicy: {},
      configured: false,
      cleared: true,
      configPath: cfgPath,
    });
    expect(JSON.parse(readFileSync(real, 'utf8')).executors.local).toEqual({});

    // Per-agent read, set, human output, clear
    const setAgent = await cli([
      '--config',
      cfgPath,
      'pane',
      'startup-policy',
      'set',
      '--agent',
      'coder',
      '--bypass-warning',
      'auto',
      '--api-key',
      'ask',
      '--json',
    ]);
    expect(setAgent.code).toBe(0);
    expect(setAgent.err).toBe('');
    expect(JSON.parse(setAgent.out)).toEqual({
      target: 'agent',
      agent: 'coder',
      startupPolicy: {
        bypassWarning: 'auto',
        apiKey: 'ask',
      },
      configured: true,
      configPath: cfgPath,
    });
    expect(JSON.parse(readFileSync(real, 'utf8')).agents.coder.startupPolicy).toEqual({
      bypassWarning: 'auto',
      apiKey: 'ask',
    });

    const readAgentText = await cli(['--config', cfgPath, 'pane', 'startup-policy', '--agent', 'coder']);
    expect(readAgentText.code).toBe(0);
    expect(readAgentText.out).toContain('bypassWarning: auto');
    expect(readAgentText.out).toContain('apiKey: ask');

    const clearAgent = await cli(['--config', cfgPath, 'pane', 'startup-policy', 'clear', '--agent', 'coder', '--json']);
    expect(clearAgent.code).toBe(0);
    expect(JSON.parse(clearAgent.out)).toEqual({
      target: 'agent',
      agent: 'coder',
      startupPolicy: {},
      configured: false,
      cleared: true,
      configPath: cfgPath,
    });
    expect(JSON.parse(readFileSync(real, 'utf8')).agents.coder).not.toHaveProperty('startupPolicy');
  });

  it('refuses --local + --agent, unknown agent, disabled executors.local, and invalid flags/paths with exit 2', async () => {
    const dir = tmp('aio-pane-pol-err-');
    const cfgPath = join(dir, 'aio.config.json');
    writeFileSync(
      cfgPath,
      JSON.stringify({
        dataDir: dir,
        executors: { local: false },
        agents: { main: { harness: 'claude-code', mode: 'interactive' } },
      }),
    );

    const both = await cli(['--config', cfgPath, 'pane', 'startup-policy', '--local', '--agent', 'main', '--json']);
    expect(both.code).toBe(2);
    expect(both.err).toBe('');
    expect(JSON.parse(both.out)).toMatchObject({ ok: false, error: expect.stringContaining('not both') });

    const unknown = await cli(['--config', cfgPath, 'pane', 'startup-policy', '--agent', 'missing', '--json']);
    expect(unknown.code).toBe(2);
    expect(JSON.parse(unknown.out)).toMatchObject({ ok: false, error: expect.stringContaining('unknown agent') });

    const disabled = await cli(['--config', cfgPath, 'pane', 'startup-policy', 'set', '--trust', 'ask', '--json']);
    expect(disabled.code).toBe(2);
    expect(JSON.parse(disabled.out)).toMatchObject({
      ok: false,
      error: expect.stringContaining('executors.local is not enabled'),
    });

    // Also refuse silently enabling executors.local when unset.
    const unsetCfgPath = join(dir, 'unset.config.json');
    writeFileSync(
      unsetCfgPath,
      JSON.stringify({
        dataDir: dir,
        agents: { main: { harness: 'claude-code', mode: 'interactive', startupPolicy: {} } },
      }),
    );
    const unsetLocal = await cli(['--config', unsetCfgPath, 'pane', 'startup-policy', 'set', '--trust', 'ask', '--json']);
    expect(unsetLocal.code).toBe(2);
    expect(JSON.parse(unsetLocal.out)).toMatchObject({
      ok: false,
      error: expect.stringContaining('executors.local is not enabled'),
    });
    expect(JSON.parse(readFileSync(unsetCfgPath, 'utf8')).executors).toBeUndefined();

    // Empty {} startupPolicy normalizes to configured: false in JSON mode.
    const emptyAgent = await cli(['--config', unsetCfgPath, 'pane', 'startup-policy', '--agent', 'main', '--json']);
    expect(emptyAgent.code).toBe(0);
    expect(JSON.parse(emptyAgent.out)).toMatchObject({
      target: 'agent',
      agent: 'main',
      startupPolicy: {},
      configured: false,
    });

    const badRoot = await cli([
      '--config',
      cfgPath,
      'pane',
      'startup-policy',
      'set',
      '--agent',
      'main',
      '--trust-root',
      'relative/path',
    ]);
    expect(badRoot.code).toBe(2);
    expect(badRoot.err).toContain('absolute path');

    const badMode = await cli([
      '--config',
      cfgPath,
      'pane',
      'startup-policy',
      'set',
      '--agent',
      'main',
      '--cosmetic',
      'bogus',
      '--json',
    ]);
    expect(badMode.code).toBe(2);
    expect(JSON.parse(badMode.out)).toMatchObject({ ok: false, error: expect.stringContaining('ask, auto, or clear') });
  });
});
