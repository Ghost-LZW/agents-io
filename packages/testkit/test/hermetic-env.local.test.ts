import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  CANARY_CONFIG_DIR_VARS,
  CANARY_ROOT_ENV,
  HERMETIC_ENV_ALLOWLIST,
  HERMETIC_ROOT_ENV,
  buildHermeticEnv,
  createCanaryScaffold,
  diffRealHomeHarnessRoots,
  snapshotRealHomeHarnessRoots,
  verifyCanaryUntouched,
} from '../../../scripts/hermetic-env.mjs';

const temps: string[] = [];
function makeTmp(prefix = 'aio-hermetic-test-'): string {
  const d = mkdtempSync(join(tmpdir(), prefix));
  temps.push(d);
  return d;
}

afterEach(() => {
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('hermetic test & gate environment', () => {
  it('worker process.env has no caller multiplexer, coding-agent, or external API variables', () => {
    expect(process.env[HERMETIC_ROOT_ENV]).toBeTruthy();
    for (const forbidden of [
      'ANTHROPIC_API_KEY',
      'ANTHROPIC_AUTH_TOKEN',
      'ANTHROPIC_BASE_URL',
      'OPENAI_API_KEY',
      'CLAUDECODE',
      'CLAUDE_PID',
      'CLAUDE_CODE_ENTRYPOINT',
      'HERDR_SOCKET_PATH',
      'HERDR_PANE_ID',
      'HERDR_TAB_ID',
      'HERDR_WORKSPACE_ID',
      'HERDR_ENV',
      'HERDR_BIN_PATH',
      'TMUX',
      'TMUX_PANE',
      'ZELLIJ',
      'WEZTERM_PANE',
      'KITTY_WINDOW_ID',
    ]) {
      expect(process.env[forbidden], `${forbidden} must not leak into tests`).toBeUndefined();
    }

    const canaryRoot = process.env[CANARY_ROOT_ENV];
    if (canaryRoot) {
      for (const k of CANARY_CONFIG_DIR_VARS) {
        expect(process.env[k]?.startsWith(canaryRoot), `${k} must stay inside canaryRoot`).toBe(true);
      }
    } else {
      for (const k of CANARY_CONFIG_DIR_VARS) {
        expect(process.env[k], `${k} must be absent outside gate canary mode`).toBeUndefined();
      }
    }
  });

  it('buildHermeticEnv uses a strict allow-list and drops unknown, harness, mux, and API variables', () => {
    const base = makeTmp();
    const dirty: NodeJS.ProcessEnv = {
      PATH: '/usr/bin:/bin',
      LANG: 'en_US.UTF-8',
      CI: 'true',
      HOME: '/real/home',
      XDG_CONFIG_HOME: '/real/xdg-config',
      XDG_STATE_HOME: '/real/xdg-state',
      CLAUDECODE: '1',
      CLAUDE_CONFIG_DIR: '/real/claude',
      CLAUDE_CODE_ENTRYPOINT: 'cli',
      CLAUDE_PID: '12345',
      CODEX_HOME: '/real/codex',
      ANTIGRAVITY_CLI_CONFIG_DIR: '/real/agy',
      PERSONA_HOME: '/real/persona',
      HERDR_SOCKET_PATH: '/tmp/real-herdr.sock',
      HERDR_PANE_ID: 'w1:p1',
      HERDR_TAB_ID: 't1',
      HERDR_WORKSPACE_ID: 'w1',
      HERDR_ENV: '1',
      HERDR_BIN_PATH: '/usr/local/bin/herdr',
      ANTHROPIC_BASE_URL: 'https://api.example.invalid',
      ANTHROPIC_AUTH_TOKEN: 'secret-token',
      OPENAI_API_KEY: 'sk-fake',
      AIO_CONFIG: '/real/aio.config.json',
      AIO_SOCKET: '/real/aio.sock',
      FUTURE_HARNESS_CONFIG_DIR: '/some/future/dir',
      RANDOM_CALLER_VAR: 'should-not-pass',
    };

    const clean = buildHermeticEnv(dirty, {
      home: join(base, 'home'),
      xdgConfigHome: join(base, 'xdg-config'),
      xdgStateHome: join(base, 'xdg-state'),
      xdgCacheHome: join(base, 'xdg-cache'),
      xdgDataHome: join(base, 'xdg-data'),
      xdgRuntimeDir: join(base, 'xdg-runtime'),
      tmpDir: join(base, 'tmp'),
    });

    expect(HERMETIC_ENV_ALLOWLIST.has('PATH')).toBe(true);
    expect(clean.PATH).toBe('/usr/bin:/bin');
    expect(clean.LANG).toBe('en_US.UTF-8');
    expect(clean.CI).toBe('true');
    expect(clean.HOME).toBe(join(base, 'home'));
    expect(clean.XDG_CONFIG_HOME).toBe(join(base, 'xdg-config'));
    expect(clean.XDG_STATE_HOME).toBe(join(base, 'xdg-state'));
    expect(clean.TMPDIR).toBe(join(base, 'tmp'));

    for (const dropped of [
      'CLAUDECODE',
      'CLAUDE_CONFIG_DIR',
      'CLAUDE_CODE_ENTRYPOINT',
      'CLAUDE_PID',
      'CODEX_HOME',
      'ANTIGRAVITY_CLI_CONFIG_DIR',
      'PERSONA_HOME',
      'HERDR_SOCKET_PATH',
      'HERDR_PANE_ID',
      'HERDR_TAB_ID',
      'HERDR_WORKSPACE_ID',
      'HERDR_ENV',
      'HERDR_BIN_PATH',
      'ANTHROPIC_BASE_URL',
      'ANTHROPIC_AUTH_TOKEN',
      'OPENAI_API_KEY',
      'AIO_CONFIG',
      'AIO_SOCKET',
      'FUTURE_HARNESS_CONFIG_DIR',
      'RANDOM_CALLER_VAR',
    ]) {
      expect(clean[dropped], `${dropped} must be dropped`).toBeUndefined();
    }
  });

  it('verifyCanaryUntouched passes on a clean scaffold and names every created path on violation', () => {
    const base = makeTmp();
    const canary = createCanaryScaffold(base);
    expect(verifyCanaryUntouched(canary.canaryRoot, canary.expectedDirs)).toEqual([]);

    const leakedSkill = join(canary.dirs.CLAUDE_CONFIG_DIR, 'skills', 'aio-reach', 'SKILL.md');
    mkdirSync(join(canary.dirs.CLAUDE_CONFIG_DIR, 'skills', 'aio-reach'), { recursive: true });
    writeFileSync(leakedSkill, 'leaked');
    const leakedHomeFile = join(canary.dirs.HOME, 'stray.txt');
    writeFileSync(leakedHomeFile, 'stray');

    const violations = verifyCanaryUntouched(canary.canaryRoot, canary.expectedDirs);
    expect(violations).toContain(leakedSkill);
    expect(violations).toContain(leakedHomeFile);
  });

  it('snapshotRealHomeHarnessRoots + diffRealHomeHarnessRoots detects new harness roots, new skill files, and modified skills.json', () => {
    const fakeRealHome = makeTmp('aio-realhome-');
    const customClaude = join(fakeRealHome, 'custom-claude');
    mkdirSync(customClaude, { recursive: true });
    const origEnv = { HOME: fakeRealHome, CLAUDE_CONFIG_DIR: customClaude };

    const before = snapshotRealHomeHarnessRoots(fakeRealHome, origEnv);
    expect(diffRealHomeHarnessRoots(before, snapshotRealHomeHarnessRoots(fakeRealHome, origEnv))).toEqual([]);

    // Creating a previously-absent ~/.codex and writing into CLAUDE_CONFIG_DIR/skills/aio-reach/SKILL.md are both caught.
    mkdirSync(join(fakeRealHome, '.codex'), { recursive: true });
    mkdirSync(join(customClaude, 'skills', 'aio-reach'), { recursive: true });
    const skillPath = join(customClaude, 'skills', 'aio-reach', 'SKILL.md');
    writeFileSync(skillPath, 'oops');

    const after = snapshotRealHomeHarnessRoots(fakeRealHome, origEnv);
    const diff = diffRealHomeHarnessRoots(before, after);
    expect(diff.some((d) => d.includes(join(fakeRealHome, '.codex')))).toBe(true);
    expect(diff.some((d) => d.includes(skillPath))).toBe(true);
  });
});
