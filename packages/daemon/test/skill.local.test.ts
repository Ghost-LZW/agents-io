import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AIO_SKILL_NAME,
  AIO_SKILL_OLD_NAMES,
  AIO_SKILL_SHA256,
  AIO_SKILL_TEXT,
  SkillStateError,
  installSkill,
  removeSkill,
  resolveSkillStatePath,
  statusSkill,
} from '@agents-io/protocol';
import { claudeCodeHarnessModule } from '@agents-io/harness-claude-code';
import { exitCodeFor, main } from '../src/cli.js';
import { collectDaemonSkillOptions, serveSkillHint } from '../src/skill-cmd.js';
import { cli } from './cli-helpers.js';
import { tmp } from './helpers.js';

function makeHomeEnv(prefix = 'aio-skill-'): { root: string; home: string; stateHome: string; env: Record<string, string> } {
  const root = realpathSync(tmp(prefix));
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

function sha(s: string): string {
  return createHash('sha256').update(s, 'utf8').digest('hex');
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('aio skill install / status / remove & hardening #SK-1', () => {
  it('installs, reports status, upgrades, records matching unrecorded copies, and removes cleanly without touching missing harness config dirs #SK-1', () => {
    const { home, stateHome, env } = makeHomeEnv();
    const specs = claudeCodeHarnessModule.defaults?.skillDirs ?? [];
    const sharedSkill = join(home, '.agents', 'skills', AIO_SKILL_NAME, 'SKILL.md');
    const claudeDir = join(home, '.claude');
    const claudeSkill = join(claudeDir, 'skills', AIO_SKILL_NAME, 'SKILL.md');
    const stateFile = resolveSkillStatePath({ home, env });

    expect(stateFile).toBe(join(stateHome, 'agents-io', 'skills.json'));

    // Absent before install, and ~/.claude is NOT created.
    expect(statusSkill({ home, env, specs })).toEqual({ targets: [{ path: sharedSkill, state: 'absent' }] });
    expect(existsSync(claudeDir)).toBe(false);

    // Install creates ~/.agents/skills/aio/SKILL.md and 0700/0600 skills.json; no extra files in skill dir.
    const installed = installSkill({ home, env, specs });
    expect(installed).toEqual({ targets: [{ path: sharedSkill, state: 'installed' }] });
    expect(readFileSync(sharedSkill, 'utf8')).toBe(AIO_SKILL_TEXT);
    expect(readdirSync(join(home, '.agents', 'skills', AIO_SKILL_NAME))).toEqual(['SKILL.md']);
    expect(existsSync(claudeDir)).toBe(false);

    const stateDirStat = lstatSync(join(stateHome, 'agents-io'));
    expect(stateDirStat.mode & 0o777).toBe(0o700);
    const stateFileStat = lstatSync(stateFile);
    expect(stateFileStat.mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(stateFile, 'utf8'))).toEqual({ [sharedSkill]: AIO_SKILL_SHA256 });
    expect(readdirSync(join(stateHome, 'agents-io'))).toEqual(['skills.json']);

    // Re-running install is unchanged.
    expect(installSkill({ home, env, specs })).toEqual({ targets: [{ path: sharedSkill, state: 'unchanged' }] });
    expect(statusSkill({ home, env, specs })).toEqual({ targets: [{ path: sharedSkill, state: 'current' }] });

    // Once ~/.claude exists, it becomes an active target.
    mkdirSync(claudeDir, { mode: 0o755 });
    expect(statusSkill({ home, env, specs })).toEqual({
      targets: [
        { path: sharedSkill, state: 'current' },
        { path: claudeSkill, state: 'absent' },
      ],
    });

    // If an unrecorded file has exact current text, install records it as unchanged.
    mkdirSync(join(claudeDir, 'skills', AIO_SKILL_NAME), { recursive: true, mode: 0o755 });
    writeFileSync(claudeSkill, AIO_SKILL_TEXT, 'utf8');
    expect(installSkill({ home, env, specs })).toEqual({
      targets: [
        { path: sharedSkill, state: 'unchanged' },
        { path: claudeSkill, state: 'unchanged' },
      ],
    });
    expect(JSON.parse(readFileSync(stateFile, 'utf8'))[claudeSkill]).toBe(AIO_SKILL_SHA256);

    // Simulate an older version whose sha256 matches the recorded hash -> status outdated, install upgrades.
    const oldText = '---\nname: aio\ndescription: old\n---\nold body\n';
    writeFileSync(claudeSkill, oldText, 'utf8');
    const records = JSON.parse(readFileSync(stateFile, 'utf8')) as Record<string, string>;
    records[claudeSkill] = sha(oldText);
    writeFileSync(stateFile, JSON.stringify(records, null, 2) + '\n', 'utf8');

    expect(statusSkill({ home, env, specs })).toEqual({
      targets: [
        { path: sharedSkill, state: 'current' },
        { path: claudeSkill, state: 'outdated' },
      ],
    });
    expect(installSkill({ home, env, specs })).toEqual({
      targets: [
        { path: sharedSkill, state: 'unchanged' },
        { path: claudeSkill, state: 'updated' },
      ],
    });
    expect(readFileSync(claudeSkill, 'utf8')).toBe(AIO_SKILL_TEXT);

    // Remove deletes our files, drops empty aio dirs, and prunes state.
    expect(removeSkill({ home, env, specs })).toEqual({
      targets: [
        { path: sharedSkill, state: 'removed' },
        { path: claudeSkill, state: 'removed' },
      ],
    });
    expect(existsSync(join(home, '.agents', 'skills', AIO_SKILL_NAME))).toBe(false);
    expect(existsSync(join(claudeDir, 'skills', AIO_SKILL_NAME))).toBe(false);
    expect(JSON.parse(readFileSync(stateFile, 'utf8'))).toEqual({});
    expect(removeSkill({ home, env, specs })).toEqual({
      targets: [
        { path: sharedSkill, state: 'absent' },
        { path: claudeSkill, state: 'absent' },
      ],
    });
  });

  it('never overwrites or removes a user-edited or foreign SKILL.md #SK-1', () => {
    const { home, env } = makeHomeEnv();
    const sharedSkill = join(home, '.agents', 'skills', AIO_SKILL_NAME, 'SKILL.md');

    expect(installSkill({ home, env }).targets).toEqual([{ path: sharedSkill, state: 'installed' }]);

    const custom = `${AIO_SKILL_TEXT}\n# my custom note\n`;
    writeFileSync(sharedSkill, custom, 'utf8');

    expect(statusSkill({ home, env })).toEqual({
      targets: [{ path: sharedSkill, state: 'modified', note: 'left as is' }],
    });
    expect(installSkill({ home, env })).toEqual({
      targets: [{ path: sharedSkill, state: 'modified', note: 'left as is' }],
    });
    expect(readFileSync(sharedSkill, 'utf8')).toBe(custom);

    expect(removeSkill({ home, env })).toEqual({
      targets: [{ path: sharedSkill, state: 'modified', note: 'left as is' }],
    });
    expect(readFileSync(sharedSkill, 'utf8')).toBe(custom);
  });

  it('refuses symlinks, 0o022 writable dirs/files, foreign uid, and unsafe skills.json state dir/file #SK-1', () => {
    const { root, home, stateHome, env } = makeHomeEnv();
    const decoy = join(root, 'decoy');
    mkdirSync(decoy, { recursive: true });

    // 1. Symlink base dir -> unsafe.
    mkdirSync(join(home, '.agents'), { recursive: true });
    symlinkSync(decoy, join(home, '.agents', 'skills'));
    const symBase = installSkill({ home, env });
    expect(symBase.targets[0]?.state).toBe('unsafe');
    expect(symBase.targets[0]?.note).toBe('not ours');
    expect(existsSync(join(decoy, AIO_SKILL_NAME))).toBe(false);

    // 2. Symlink skill folder -> unsafe.
    const customBase = join(root, 'custom-base');
    mkdirSync(customBase, { mode: 0o755 });
    symlinkSync(decoy, join(customBase, AIO_SKILL_NAME));
    expect(installSkill({ home, env, includeDefaultTargets: false, extraDirs: [customBase] }).targets[0]?.state).toBe('unsafe');

    // 3. Symlink SKILL.md -> unsafe.
    const symFileBase = join(root, 'sym-file-base');
    mkdirSync(join(symFileBase, AIO_SKILL_NAME), { recursive: true, mode: 0o755 });
    const realFile = join(decoy, 'real.md');
    writeFileSync(realFile, 'do not touch', 'utf8');
    symlinkSync(realFile, join(symFileBase, AIO_SKILL_NAME, 'SKILL.md'));
    expect(installSkill({ home, env, includeDefaultTargets: false, extraDirs: [symFileBase] }).targets[0]?.state).toBe('unsafe');
    expect(readFileSync(realFile, 'utf8')).toBe('do not touch');

    // 4. 0o022 group/world-writable base dir -> unsafe.
    const writableBase = join(root, 'writable-base');
    mkdirSync(writableBase, { mode: 0o777 });
    chmodSync(writableBase, 0o775);
    const wRes = installSkill({ home, env, includeDefaultTargets: false, extraDirs: [writableBase] });
    expect(wRes.targets[0]?.state).toBe('unsafe');
    expect(wRes.targets[0]?.note).toContain('unsafe dir');

    // 5. Foreign uid -> not ours.
    const cleanBase = join(root, 'foreign-base');
    mkdirSync(cleanBase, { mode: 0o755 });
    const realGetuid = process.getuid;
    vi.spyOn(process, 'getuid').mockImplementation(() => (realGetuid ? realGetuid.call(process) + 1 : 99999));
    const uidRes = installSkill({ home, env, includeDefaultTargets: false, extraDirs: [cleanBase] });
    expect(uidRes.targets[0]).toMatchObject({ state: 'unsafe', note: 'not ours' });
    vi.restoreAllMocks();

    // 6. Unsafe state dir (0777) or symlinked skills.json throws SkillStateError.
    const badStateDir = join(stateHome, 'agents-io');
    mkdirSync(badStateDir, { recursive: true, mode: 0o755 });
    chmodSync(badStateDir, 0o777);
    expect(() => installSkill({ home, env, includeDefaultTargets: false, extraDirs: [cleanBase] })).toThrow(SkillStateError);

    chmodSync(badStateDir, 0o700);
    symlinkSync(realFile, join(badStateDir, 'skills.json'));
    expect(() => installSkill({ home, env, includeDefaultTargets: false, extraDirs: [cleanBase] })).toThrow(SkillStateError);
  });

  it('daemon CLI supports install/status/remove --dir --json without config, uses aio.config.json harness configDir, enforces non-local --tenant guard, and prints serve hint #SK-1', async () => {
    const { root, home, env } = makeHomeEnv();

    // No aio.config.json in cwd or --config -> still succeeds.
    const customDir = join(root, 'explicit-skills');
    const missingConfig = join(root, 'does-not-exist.json');
    const res1 = await cli(['skill', 'install', '--config', missingConfig, '--dir', customDir, '--json'], env);
    expect(res1.code).toBe(0);
    const parsed1 = JSON.parse(res1.out) as { targets: { path: string; state: string }[] };
    expect(parsed1.targets).toEqual([
      { path: join(home, '.agents', 'skills', AIO_SKILL_NAME, 'SKILL.md'), state: 'installed' },
      { path: join(customDir, AIO_SKILL_NAME, 'SKILL.md'), state: 'installed' },
    ]);

    // Explicit CLAUDE_CONFIG_DIR in env is honoured when it exists and redirectable per call.
    const envClaudeDir = join(root, 'env-claude');
    mkdirSync(envClaudeDir, { mode: 0o755 });
    const envWithClaude = { ...env, CLAUDE_CONFIG_DIR: envClaudeDir };
    const envClaudeRes = await cli(['skill', 'install', '--config', missingConfig, '--json'], envWithClaude);
    expect(envClaudeRes.code).toBe(0);
    expect(JSON.parse(envClaudeRes.out)).toEqual({
      targets: [
        { path: join(home, '.agents', 'skills', AIO_SKILL_NAME, 'SKILL.md'), state: 'unchanged' },
        { path: join(envClaudeDir, 'skills', AIO_SKILL_NAME, 'SKILL.md'), state: 'installed' },
      ],
    });
    expect((await cli(['skill', 'remove', '--config', missingConfig, '--json'], envWithClaude)).code).toBe(0);
    expect((await cli(['skill', 'install', '--config', missingConfig, '--dir', customDir, '--json'], env)).code).toBe(0);

    // Hint disappears once current skill is installed, reappears after remove.
    expect(serveSkillHint({ configPath: missingConfig, env })).toBeUndefined();

    // Config with custom claude-code instance configDir adds <configDir>/skills when it exists.
    const instConfigDir = join(root, 'claude-instance');
    mkdirSync(instConfigDir, { mode: 0o755 });
    const cfgPath = join(root, 'aio.config.json');
    writeFileSync(
      cfgPath,
      JSON.stringify({
        dataDir: join(root, 'data'),
        harnesses: {
          main: { use: 'claude-code', configDir: instConfigDir },
          absent: { use: 'claude-code', configDir: join(root, 'missing-instance') },
        },
      }),
    );

    const statusRes = await cli(['skill', 'status', '--config', cfgPath, '--json'], env);
    expect(statusRes.code).toBe(0);
    const statusParsed = JSON.parse(statusRes.out) as { targets: { path: string; state: string }[] };
    expect(statusParsed.targets).toEqual([
      { path: join(home, '.agents', 'skills', AIO_SKILL_NAME, 'SKILL.md'), state: 'current' },
      { path: join(instConfigDir, 'skills', AIO_SKILL_NAME, 'SKILL.md'), state: 'absent' },
    ]);

    const rmRes = await cli(['skill', 'remove', '--config', cfgPath, '--dir', customDir, '--json'], env);
    expect(rmRes.code).toBe(0);
    expect(serveSkillHint({ configPath: cfgPath, env })).toContain('aio skill install');

    // Help works.
    const helpRes = await cli(['skill', '--help'], env);
    expect(helpRes.code).toBe(0);
    expect(helpRes.out).toContain('aio skill');

    // Non-local --tenant: refuses host-home writes without --dir, allows explicit --dir without touching host home or CLAUDE_CONFIG_DIR.
    const hostCfg = join(root, 'host.config.json');
    const tenantHome = join(root, 'tenants', 'bob');
    mkdirSync(tenantHome, { recursive: true, mode: 0o700 });
    writeFileSync(join(tenantHome, '.env.live'), '', { mode: 0o600 });
    writeFileSync(join(tenantHome, 'aio.config.json'), JSON.stringify({ dataDir: '.', harnesses: { main: { use: 'remote', machine: 'm', target: 'claude-code' } } }));
    writeFileSync(
      hostCfg,
      JSON.stringify({
        dataDir: root,
        harnesses: { main: { use: 'remote', machine: 'm', target: 'claude-code' } },
        tenants: { dir: join(root, 'tenants') },
      }),
    );

    const errInstall = await main(['--config', hostCfg, '--tenant', 'bob', 'skill', 'install'], envWithClaude).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(exitCodeFor(errInstall)).toBe(77);
    expect(existsSync(join(home, '.agents', 'skills', AIO_SKILL_NAME, 'SKILL.md'))).toBe(false);
    expect(existsSync(join(envClaudeDir, 'skills', AIO_SKILL_NAME, 'SKILL.md'))).toBe(false);

    const errRemove = await main(['--config', hostCfg, '--tenant', 'bob', 'skill', 'remove'], envWithClaude).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(exitCodeFor(errRemove)).toBe(77);

    const tenantSkillDir = join(root, 'bob-skills');
    const okTenant = await cli(['--config', hostCfg, '--tenant', 'bob', 'skill', 'install', '--dir', tenantSkillDir, '--json'], envWithClaude);
    expect(okTenant.code).toBe(0);
    expect(JSON.parse(okTenant.out)).toEqual({
      targets: [{ path: join(tenantSkillDir, AIO_SKILL_NAME, 'SKILL.md'), state: 'installed' }],
    });
    expect(existsSync(join(home, '.agents', 'skills', AIO_SKILL_NAME, 'SKILL.md'))).toBe(false);
    expect(existsSync(join(envClaudeDir, 'skills', AIO_SKILL_NAME, 'SKILL.md'))).toBe(false);
    expect(existsSync(join(tenantHome, 'skills.json'))).toBe(true);

    // Non-local --tenant: status without --dir is refused, and --dir ~/... is rejected & contained.
    const errStatus = await main(['--config', hostCfg, '--tenant', 'bob', 'skill', 'status'], env).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(exitCodeFor(errStatus)).toBe(77);

    const errTildeInstall = await main(['--config', hostCfg, '--tenant', 'bob', 'skill', 'install', '--dir', '~/escaped'], env).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(exitCodeFor(errTildeInstall)).toBe(77);
    expect(existsSync(join(home, 'escaped'))).toBe(false);

    const errTildeStatus = await main(['--config', hostCfg, '--tenant', 'bob', 'skill', 'status', '--dir', '~/escaped'], env).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(exitCodeFor(errTildeStatus)).toBe(77);

    const collectedNonLocal = collectDaemonSkillOptions({
      configPath: hostCfg,
      dir: '~/contained',
      env,
      tenant: { name: 'bob', path: join(tenantHome, 'aio.config.json'), local: false },
    });
    expect(collectedNonLocal.home).toBe(tenantHome);
    expect(collectedNonLocal.includeDefaultTargets).toBe(false);
  });

  it('hardens remove/status against symlinks, 0o022 modes, unsafe existing parents, ENOTDIR ancestors, non-empty dirs, and reconciles state #SK-1', () => {
    const { root, home, stateHome, env } = makeHomeEnv('aio-skill-hard-');
    const decoy = join(root, 'decoy');
    mkdirSync(decoy, { recursive: true, mode: 0o755 });
    const decoyFile = join(decoy, 'target.md');
    writeFileSync(decoyFile, 'keep me', 'utf8');

    // 1. removeSkill leaves non-empty aio/ folder intact when another file exists inside it.
    const nonEmptyBase = join(root, 'non-empty');
    expect(installSkill({ home, env, includeDefaultTargets: false, extraDirs: [nonEmptyBase] }).targets[0]?.state).toBe('installed');
    const extraInside = join(nonEmptyBase, AIO_SKILL_NAME, 'notes.txt');
    writeFileSync(extraInside, 'user note', 'utf8');
    expect(removeSkill({ home, env, includeDefaultTargets: false, extraDirs: [nonEmptyBase] }).targets[0]?.state).toBe('removed');
    expect(existsSync(join(nonEmptyBase, AIO_SKILL_NAME, 'SKILL.md'))).toBe(false);
    expect(readFileSync(extraInside, 'utf8')).toBe('user note');

    // 2. removeSkill and statusSkill against symlinked skill dir and symlinked SKILL.md.
    const symDirBase = join(root, 'sym-skill-dir');
    mkdirSync(symDirBase, { mode: 0o755 });
    symlinkSync(decoy, join(symDirBase, AIO_SKILL_NAME));
    expect(statusSkill({ home, env, includeDefaultTargets: false, extraDirs: [symDirBase] }).targets[0]).toMatchObject({ state: 'unsafe', note: 'not ours' });
    expect(removeSkill({ home, env, includeDefaultTargets: false, extraDirs: [symDirBase] }).targets[0]).toMatchObject({ state: 'unsafe', note: 'not ours' });

    const symFileBase = join(root, 'sym-skill-file');
    mkdirSync(join(symFileBase, AIO_SKILL_NAME), { recursive: true, mode: 0o755 });
    symlinkSync(decoyFile, join(symFileBase, AIO_SKILL_NAME, 'SKILL.md'));
    expect(statusSkill({ home, env, includeDefaultTargets: false, extraDirs: [symFileBase] }).targets[0]).toMatchObject({ state: 'unsafe', note: 'not ours' });
    expect(removeSkill({ home, env, includeDefaultTargets: false, extraDirs: [symFileBase] }).targets[0]).toMatchObject({ state: 'unsafe', note: 'not ours' });
    expect(readFileSync(decoyFile, 'utf8')).toBe('keep me');

    // 3. 0o022 writable aio dir and 0o022 writable SKILL.md.
    const writableDirBase = join(root, 'writable-skill-dir');
    mkdirSync(join(writableDirBase, AIO_SKILL_NAME), { recursive: true, mode: 0o755 });
    writeFileSync(join(writableDirBase, AIO_SKILL_NAME, 'SKILL.md'), AIO_SKILL_TEXT, 'utf8');
    chmodSync(join(writableDirBase, AIO_SKILL_NAME), 0o775);
    expect(statusSkill({ home, env, includeDefaultTargets: false, extraDirs: [writableDirBase] }).targets[0]?.state).toBe('unsafe');
    expect(removeSkill({ home, env, includeDefaultTargets: false, extraDirs: [writableDirBase] }).targets[0]?.state).toBe('unsafe');
    expect(existsSync(join(writableDirBase, AIO_SKILL_NAME, 'SKILL.md'))).toBe(true);

    const writableFileBase = join(root, 'writable-skill-file');
    mkdirSync(join(writableFileBase, AIO_SKILL_NAME), { recursive: true, mode: 0o755 });
    const writableFile = join(writableFileBase, AIO_SKILL_NAME, 'SKILL.md');
    writeFileSync(writableFile, AIO_SKILL_TEXT, 'utf8');
    chmodSync(writableFile, 0o664);
    expect(statusSkill({ home, env, includeDefaultTargets: false, extraDirs: [writableFileBase] }).targets[0]?.state).toBe('unsafe');
    expect(removeSkill({ home, env, includeDefaultTargets: false, extraDirs: [writableFileBase] }).targets[0]?.state).toBe('unsafe');
    expect(existsSync(writableFile)).toBe(true);

    // 4. Symlinked and 0o022 writable parent dir when <base> exists!
    const symParentReal = join(root, 'sym-parent-real');
    mkdirSync(join(symParentReal, 'skills', AIO_SKILL_NAME), { recursive: true, mode: 0o755 });
    writeFileSync(join(symParentReal, 'skills', AIO_SKILL_NAME, 'SKILL.md'), AIO_SKILL_TEXT, 'utf8');
    const symParentLink = join(root, 'sym-parent-link');
    symlinkSync(symParentReal, symParentLink);
    const symParentBase = join(symParentLink, 'skills');
    expect(statusSkill({ home, env, includeDefaultTargets: false, extraDirs: [symParentBase] }).targets[0]).toMatchObject({ state: 'unsafe', note: 'not ours' });
    expect(installSkill({ home, env, includeDefaultTargets: false, extraDirs: [symParentBase] }).targets[0]).toMatchObject({ state: 'unsafe', note: 'not ours' });
    expect(removeSkill({ home, env, includeDefaultTargets: false, extraDirs: [symParentBase] }).targets[0]).toMatchObject({ state: 'unsafe', note: 'not ours' });

    const writableParent = join(root, 'writable-parent');
    const writableParentBase = join(writableParent, 'skills');
    mkdirSync(join(writableParentBase, AIO_SKILL_NAME), { recursive: true, mode: 0o755 });
    writeFileSync(join(writableParentBase, AIO_SKILL_NAME, 'SKILL.md'), AIO_SKILL_TEXT, 'utf8');
    chmodSync(writableParent, 0o775);
    expect(statusSkill({ home, env, includeDefaultTargets: false, extraDirs: [writableParentBase] }).targets[0]?.state).toBe('unsafe');
    expect(installSkill({ home, env, includeDefaultTargets: false, extraDirs: [writableParentBase] }).targets[0]?.state).toBe('unsafe');
    expect(removeSkill({ home, env, includeDefaultTargets: false, extraDirs: [writableParentBase] }).targets[0]?.state).toBe('unsafe');

    // 5. ENOTDIR parent file -> unsafe without throwing, and ENOTDIR state parent -> SkillStateError.
    const parentFile = join(root, 'parent-is-file');
    writeFileSync(parentFile, 'not a dir', 'utf8');
    const enotdirBase = join(parentFile, 'skills', 'nested');
    expect(statusSkill({ home, env, includeDefaultTargets: false, extraDirs: [enotdirBase] }).targets[0]?.state).toBe('unsafe');
    expect(installSkill({ home, env, includeDefaultTargets: false, extraDirs: [enotdirBase] }).targets[0]?.state).toBe('unsafe');
    expect(removeSkill({ home, env, includeDefaultTargets: false, extraDirs: [enotdirBase] }).targets[0]?.state).toBe('unsafe');
    expect(() => statusSkill({ home, env, stateFile: join(parentFile, 'agents-io', 'skills.json'), includeDefaultTargets: false, extraDirs: [nonEmptyBase] })).toThrow(SkillStateError);

    // 6. Vanished record pruning (missing + ENOTDIR) and stale-hash + current-text reconciliation.
    const stateFile = resolveSkillStatePath({ home, env });
    const reconcileBase = join(root, 'reconcile');
    const reconcileSkill = join(reconcileBase, AIO_SKILL_NAME, 'SKILL.md');
    mkdirSync(join(reconcileBase, AIO_SKILL_NAME), { recursive: true, mode: 0o755 });
    writeFileSync(reconcileSkill, AIO_SKILL_TEXT, 'utf8');
    const vanishedMissing = join(root, 'vanished', AIO_SKILL_NAME, 'SKILL.md');
    const vanishedEnotdir = join(parentFile, 'old', AIO_SKILL_NAME, 'SKILL.md');
    mkdirSync(join(stateHome, 'agents-io'), { recursive: true, mode: 0o700 });
    writeFileSync(
      stateFile,
      JSON.stringify({
        [vanishedMissing]: sha('old'),
        [vanishedEnotdir]: sha('old'),
        [reconcileSkill]: sha('stale-old-version'),
      }),
      { mode: 0o600 },
    );
    const reconciled = installSkill({ home, env, includeDefaultTargets: false, extraDirs: [reconcileBase] });
    expect(reconciled).toEqual({ targets: [{ path: reconcileSkill, state: 'unchanged' }] });
    expect(JSON.parse(readFileSync(stateFile, 'utf8'))).toEqual({
      [reconcileSkill]: AIO_SKILL_SHA256,
    });
  });

  it('daemon CLI returns exit 1 on state/IO error with --json and exit 2 on invalid args or disallowed flags #SK-1', async () => {
    const { stateHome, env } = makeHomeEnv('aio-skill-cli-err-');

    // Exit 1 on state/IO error with --json.
    const badStateDir = join(stateHome, 'agents-io');
    mkdirSync(badStateDir, { recursive: true, mode: 0o755 });
    chmodSync(badStateDir, 0o777);
    const errRes = await cli(['skill', 'install', '--json'], env);
    expect(errRes.code).toBe(1);
    expect(JSON.parse(errRes.out)).toMatchObject({
      ok: false,
      error: { code: 'skill_io_failed' },
    });
    expect(errRes.err).toContain('aio skill:');

    // Exit 2 cases.
    const exit2Cases: string[][] = [
      ['skill'],
      ['skill', 'bogus'],
      ['skill', 'install', 'extra'],
      ['skill', 'install', '--dir', ''],
      ['skill', 'install', '--force'],
      ['skill', 'status', '--dry-run'],
    ];
    for (const argv of exit2Cases) {
      const thrown = await main(argv, env).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(exitCodeFor(thrown), `expected exit 2 for ${argv.join(' ')}`).toBe(2);
    }
  });
});

describe('aio skill: a copy under the old name aio-reach #SK-1', () => {
  const OLD = AIO_SKILL_OLD_NAMES[0]!;
  const oldText = '---\nname: aio-reach\ndescription: old\n---\nold body\n';

  /** A home with only the shared target; an old copy in it, recorded in skills.json when `recorded` says so. */
  function withOldCopy(text: string, recorded: string | undefined) {
    const h = makeHomeEnv('aio-skill-old-');
    const base = join(h.home, '.agents', 'skills');
    const oldFile = join(base, OLD, 'SKILL.md');
    const newFile = join(base, AIO_SKILL_NAME, 'SKILL.md');
    mkdirSync(join(base, OLD), { recursive: true, mode: 0o755 });
    writeFileSync(oldFile, text, { encoding: 'utf8', mode: 0o644 });
    const stateFile = resolveSkillStatePath({ home: h.home, env: h.env });
    if (recorded !== undefined) {
      mkdirSync(join(h.stateHome, 'agents-io'), { recursive: true, mode: 0o700 });
      writeFileSync(stateFile, JSON.stringify({ [oldFile]: recorded }) + '\n', { encoding: 'utf8', mode: 0o600 });
    }
    const opts = { home: h.home, env: h.env, specs: [] };
    return { ...h, base, oldFile, newFile, stateFile, opts };
  }

  it('install writes aio and removes an aio-reach agents-io wrote that nobody edited; status and remove then see only aio #SK-1', () => {
    const t = withOldCopy(oldText, sha(oldText));

    expect(statusSkill(t.opts)).toEqual({
      targets: [
        { path: t.newFile, state: 'absent' },
        { path: t.oldFile, state: 'outdated', note: 'old name, now aio; install replaces it' },
      ],
    });
    expect(installSkill(t.opts)).toEqual({
      targets: [
        { path: t.newFile, state: 'installed' },
        { path: t.oldFile, state: 'removed', note: 'old name, now aio' },
      ],
    });
    expect(readFileSync(t.newFile, 'utf8')).toBe(AIO_SKILL_TEXT);
    expect(existsSync(join(t.base, OLD))).toBe(false);
    expect(JSON.parse(readFileSync(t.stateFile, 'utf8'))).toEqual({ [t.newFile]: AIO_SKILL_SHA256 });
    expect(statusSkill(t.opts)).toEqual({ targets: [{ path: t.newFile, state: 'current' }] });
    expect(installSkill(t.opts)).toEqual({ targets: [{ path: t.newFile, state: 'unchanged' }] });
  });

  it('an edited aio-reach (hash differs from the record) and a foreign one (no record) are left as is and reported by install, status and remove #SK-1', () => {
    for (const [label, recorded] of [['edited', sha(oldText)], ['foreign', undefined]] as const) {
      const text = label === 'edited' ? `${oldText}# my note\n` : '---\nname: aio-reach\ndescription: mine\n---\nmine\n';
      const t = withOldCopy(text, recorded);
      const left = { path: t.oldFile, state: 'modified', note: 'old name, now aio; left as is' };

      expect(statusSkill(t.opts), label).toEqual({ targets: [{ path: t.newFile, state: 'absent' }, left] });
      expect(installSkill(t.opts), label).toEqual({ targets: [{ path: t.newFile, state: 'installed' }, left] });
      expect(readFileSync(t.oldFile, 'utf8'), label).toBe(text);
      expect(statusSkill(t.opts), label).toEqual({ targets: [{ path: t.newFile, state: 'current' }, left] });
      expect(removeSkill(t.opts), label).toEqual({ targets: [{ path: t.newFile, state: 'removed' }, left] });
      expect(readFileSync(t.oldFile, 'utf8'), label).toBe(text);
      expect(existsSync(t.newFile), label).toBe(false);
    }
  });

  it('remove deletes an aio-reach agents-io wrote that nobody edited, with or without aio beside it #SK-1', () => {
    const t = withOldCopy(oldText, sha(oldText));
    expect(removeSkill(t.opts)).toEqual({
      targets: [
        { path: t.newFile, state: 'absent' },
        { path: t.oldFile, state: 'removed', note: 'old name, now aio' },
      ],
    });
    expect(existsSync(join(t.base, OLD))).toBe(false);
    expect(JSON.parse(readFileSync(t.stateFile, 'utf8'))).toEqual({});
  });

  it('install keeps an unedited aio-reach while aio cannot be put in place beside it (a foreign aio) #SK-1', () => {
    const t = withOldCopy(oldText, sha(oldText));
    const foreignAio = '---\nname: aio\ndescription: someone else\n---\nbody\n';
    mkdirSync(join(t.base, AIO_SKILL_NAME), { mode: 0o755 });
    writeFileSync(t.newFile, foreignAio, { encoding: 'utf8', mode: 0o644 });

    expect(installSkill(t.opts)).toEqual({
      targets: [
        { path: t.newFile, state: 'modified', note: 'left as is' },
        { path: t.oldFile, state: 'unchanged', note: 'old name, now aio; kept until aio is in place here' },
      ],
    });
    expect(readFileSync(t.newFile, 'utf8')).toBe(foreignAio);
    expect(readFileSync(t.oldFile, 'utf8')).toBe(oldText);
  });

  it('an unsafe aio-reach (symlinked file) is reported unsafe and never followed or deleted #SK-1', () => {
    const t = withOldCopy(oldText, sha(oldText));
    const decoy = join(t.root, 'decoy.md');
    writeFileSync(decoy, oldText, { encoding: 'utf8', mode: 0o644 });
    unlinkSync(t.oldFile);
    symlinkSync(decoy, t.oldFile);

    for (const r of [statusSkill(t.opts), installSkill(t.opts), removeSkill(t.opts)]) {
      expect(r.targets[1]).toEqual({ path: t.oldFile, state: 'unsafe', note: 'old name, now aio; not ours' });
    }
    expect(lstatSync(t.oldFile).isSymbolicLink()).toBe(true);
    expect(readFileSync(decoy, 'utf8')).toBe(oldText);
  });
});
