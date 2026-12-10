import { chmodSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AIO_SKILL_NAME, removeSkill, statusSkill } from '@agents-io/protocol';
import { collectExecutorSkillOptions } from '../src/agent-tools.js';
import { aioLauncher, main as execMain } from '../src/main.js';
import { tmp } from './helpers.js';

const CLEANUP: Array<() => Promise<void> | void> = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const fn of CLEANUP.splice(0).reverse()) await fn();
});

function makeHomeEnv(prefix = 'aio-exec-skill-'): { root: string; home: string; stateHome: string; env: Record<string, string> } {
  const root = realpathSync(tmp(prefix));
  CLEANUP.push(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, 'home');
  const stateHome = join(root, 'xdg-state');
  const configHome = join(root, 'xdg-config');
  mkdirSync(home, { recursive: true, mode: 0o755 });
  return {
    root,
    home,
    stateHome,
    env: {
      PATH: process.env.PATH ?? '/usr/bin:/bin',
      HOME: home,
      XDG_STATE_HOME: stateHome,
      XDG_CONFIG_HOME: configHome,
    },
  };
}

describe('executor aio skill launcher & join hint #SK-1', () => {
  it('executor aioLauncher routes skill standalone without socket/daemon/config, includes skill in help, collects executor configDirs, and hints on join #SK-1', async () => {
    const { root, home, env } = makeHomeEnv();
    const execCfgDir = join(root, 'exec-claude');
    mkdirSync(execCfgDir, { mode: 0o755 });
    const execCfgPath = join(root, 'exec-config.json');
    writeFileSync(
      execCfgPath,
      JSON.stringify({
        hosts: {},
        harnesses: {
          work: { use: 'claude-code', configDir: execCfgDir },
        },
      }),
    );

    // Help includes skill.
    let helpOut = '';
    const helpCode = await aioLauncher(['--help'], env, { out: (s) => void (helpOut += s) });
    expect(helpCode).toBe(0);
    expect(helpOut).toContain('aio skill');

    // Standalone launcher works with NO AIO_SOCKET, NO daemon, NO config file.
    const extraDir = join(root, 'standalone-dir');
    let out = '';
    let err = '';
    const code = await aioLauncher(
      ['skill', 'install', '--config', join(root, 'absent-exec.json'), '--dir', extraDir, '--json'],
      { ...env, AIO_SOCKET: '' },
      { out: (s) => void (out += s), err: (s) => void (err += s) },
    );
    expect(code, err).toBe(0);
    expect(JSON.parse(out)).toEqual({
      targets: [
        { path: join(home, '.agents', 'skills', AIO_SKILL_NAME, 'SKILL.md'), state: 'installed' },
        { path: join(extraDir, AIO_SKILL_NAME, 'SKILL.md'), state: 'installed' },
      ],
    });

    // collectExecutorSkillOptions reads executor config's existing harness configDir.
    const execOpts = await collectExecutorSkillOptions({ configPath: execCfgPath, env });
    expect(execOpts.instanceDirs).toEqual({ configDir: [execCfgDir] });
    const statusAfter = statusSkill(execOpts);
    expect(statusAfter.targets).toEqual([
      { path: join(home, '.agents', 'skills', AIO_SKILL_NAME, 'SKILL.md'), state: 'current' },
      { path: join(execCfgDir, 'skills', AIO_SKILL_NAME, 'SKILL.md'), state: 'absent' },
    ]);

    // collectExecutorSkillOptions without --config or XDG_CONFIG_HOME honours env.HOME (never process.env.HOME).
    const defaultCfgDir = join(home, '.config', 'aio-exec');
    mkdirSync(defaultCfgDir, { recursive: true, mode: 0o755 });
    writeFileSync(
      join(defaultCfgDir, 'config.json'),
      JSON.stringify({ hosts: {}, harnesses: { viaHome: { use: 'claude-code', configDir: execCfgDir } } }),
    );
    const homeOnlyOpts = await collectExecutorSkillOptions({ env: { PATH: env.PATH, HOME: home, XDG_STATE_HOME: env.XDG_STATE_HOME } });
    expect(homeOnlyOpts.instanceDirs).toEqual({ configDir: [execCfgDir] });

    // Remove shared skill so aio exec join sees !hasCurrentSkill and prints one-line hint.
    removeSkill({ home, env });

    const hostId = `h_${'a'.repeat(16)}`;
    const machineId = `m_${'a'.repeat(20)}`;
    const server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          hostId,
          machineId,
          wsUrl: 'ws://127.0.0.1:1/ws',
          token: `aiom_${machineId}_${'A'.repeat(43)}`,
          dialToken: `aiod_${'B'.repeat(43)}`,
        }),
      );
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', () => r()));
    CLEANUP.push(() => new Promise<void>((r) => server.close(() => r())));
    const port = (server.address() as { port: number }).port;

    const execStateDir = join(root, 'exec-state');
    const joinErrChunks: string[] = [];
    const stderrSpy = vi.spyOn(process.stderr, 'write').mockImplementation((s) => {
      joinErrChunks.push(String(s));
      return true;
    });
    try {
      const joinCode = await execMain(
        ['join', `http://127.0.0.1:${port}/executor/join/aioi_${'a'.repeat(26)}`, '--no-run', '--state', execStateDir, '--config', join(root, 'join-exec.json')],
        env,
        'aio exec',
      );
      expect(joinCode, joinErrChunks.join('')).toBe(0);
    } finally {
      stderrSpy.mockRestore();
    }
    expect(joinErrChunks.join('')).toContain('aio skill install');
  });

  it('executor aioLauncher and aio exec skill return exit 1 on state/IO error with --json and exit 2 on invalid args or disallowed flags #SK-1', async () => {
    const { root, stateHome, env } = makeHomeEnv('aio-exec-skill-err-');
    const badStateDir = join(stateHome, 'agents-io');
    mkdirSync(badStateDir, { recursive: true, mode: 0o755 });
    chmodSync(badStateDir, 0o777);

    // aioLauncher exit 1 with --json on state error.
    let out = '';
    let err = '';
    const errCode = await aioLauncher(
      ['skill', 'install', '--json'],
      env,
      { out: (s) => void (out += s), err: (s) => void (err += s) },
    );
    expect(errCode).toBe(1);
    expect(JSON.parse(out)).toMatchObject({
      ok: false,
      error: { code: 'skill_io_failed' },
    });
    expect(err).toContain('aio skill:');

    // aioLauncher exit 2 cases.
    const exit2Cases: string[][] = [
      ['skill'],
      ['skill', 'bogus'],
      ['skill', 'install', 'extra'],
      ['skill', 'install', '--dir', ''],
      ['skill', 'install', '--force'],
    ];
    for (const argv of exit2Cases) {
      let cOut = '';
      let cErr = '';
      const code = await aioLauncher(argv, env, { out: (s) => void (cOut += s), err: (s) => void (cErr += s) });
      expect(code, `aioLauncher ${argv.join(' ')} stderr=${cErr}`).toBe(2);
    }

    // execMain (`aio exec skill`) exit 1 and exit 2 cases + `--json` error message includes `skill`.
    const stdoutChunks: string[] = [];
    const stderrChunks: string[] = [];
    const outSpy = vi.spyOn(process.stdout, 'write').mockImplementation((s) => ((stdoutChunks.push(String(s))), true));
    const errSpy = vi.spyOn(process.stderr, 'write').mockImplementation((s) => ((stderrChunks.push(String(s))), true));
    try {
      const execErrCode = await execMain(['skill', 'install', '--json'], env, 'aio exec');
      expect(execErrCode).toBe(1);
      expect(JSON.parse(stdoutChunks.join(''))).toMatchObject({
        ok: false,
        error: { code: 'skill_io_failed' },
      });

      for (const argv of exit2Cases) {
        const code = await execMain(argv, env, 'aio exec');
        expect(code, `execMain ${argv.join(' ')}`).toBe(2);
      }

      stderrChunks.length = 0;
      const jsonErrCode = await execMain(['join', '--json'], env, 'aio exec');
      expect(jsonErrCode).toBe(2);
      expect(stderrChunks.join('')).toContain('skill');
    } finally {
      outSpy.mockRestore();
      errSpy.mockRestore();
    }
  });
});
