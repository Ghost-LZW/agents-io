import { describe, expect, it } from 'vitest';
import { Value } from '@sinclair/typebox/value';
import {
  AIO_SKILL_TEXT,
  ExecAgentTools,
  formatAgentTools,
  planSkillProfiles,
  recheckSkillProfiles,
  skillProfileLabel,
  skillProfilesReport,
  type HarnessModule,
} from '../src/index.js';

const MODULES: Pick<HarnessModule, 'kind' | 'defaults'>[] = [
  { kind: 'acp', defaults: { skillDirs: [{ flavor: 'agy', homeDir: '~/.gemini/config', defaultDirs: ['~/.gemini/config'], subdir: 'skills', program: 'agy', programKey: 'command' }] } },
  {
    kind: 'claude-code',
    defaults: { skillDirs: [{ env: ['CLAUDE_CONFIG_DIR'], homeDir: '~/.claude', defaultDirs: ['~/.claude', '~/.config/claude'], instanceDirKey: 'configDir', subdir: 'skills', program: 'claude', programKey: 'executable' }] },
  },
  {
    kind: 'codex',
    defaults: { skillDirs: [{ env: ['CODEX_HOME'], homeDir: '~/.codex', defaultDirs: ['~/.codex', '~/.config/codex'], instanceDirKey: 'home', subdir: 'skills', program: 'codex', programKey: 'executable' }] },
  },
];

describe('the aio skill per harness + profile: one entry per config dir a harness reads skills from', () => {
  it('names every harness + profile the executor knows, with its instances and their profiles, and which dirs take the skill and why the others do not', () => {
    // A machine like the owner's: Claude Code by hand in ~/.claude, an instance on ~/.config/claude; Codex with a
    // second home that exists; agy configured, its own dir not made yet. Programs: claude and agy, no codex binary
    // on PATH but the codex instance names its own.
    const dirs = new Set(['/h/.claude', '/h/.config/claude', '/h/.codex', '/h/.config/codex']);
    const programs = new Set(['/bin/claude', '/opt/codex/codex', '/h/.local/bin/agy']);
    const plans = planSkillProfiles({
      modules: MODULES,
      home: '/h',
      env: { HOME: '/h' },
      paths: ['/bin', '/h/.local/bin'],
      harnesses: {
        'claude-work': { use: 'claude-code', configDir: '~/.config/claude', profiles: { bypass: {}, restricted: {} } },
        codex: { use: 'codex', executable: '/opt/codex/codex' },
        agy: { use: 'acp', command: '/h/.local/bin/agy', flavor: 'agy', profiles: { bypass: { mode: 'auto' } } },
        'claude-env': { use: 'claude-code', env: { CLAUDE_CONFIG_DIR: '/srv/claude-team' } },
      },
      existsSync: (p) => dirs.has(p),
      isProgram: (p) => programs.has(p),
    });
    const brief = plans.map((p) => ({ harness: p.harness, dir: p.configDir, via: p.via, inst: p.instances.map((i) => `${i.name}:${i.profiles.join('+')}`), install: p.install, state: p.state, code: p.reasonCode }));
    expect(brief).toEqual([
      { harness: 'shared', dir: '/h/.agents', via: ['shared'], inst: [], install: true, state: undefined, code: undefined },
      { harness: 'agy', dir: '/h/.gemini/config', via: ['default'], inst: ['agy:bypass'], install: false, state: 'missing', code: 'not_created' },
      { harness: 'claude-code', dir: '/h/.config/claude', via: ['known', 'instance'], inst: ['claude-work:bypass+restricted'], install: true, state: undefined, code: undefined },
      // Named by the instance's own env, not made yet, claude installed: made.
      { harness: 'claude-code', dir: '/srv/claude-team', via: ['instance'], inst: ['claude-env:'], install: true, state: undefined, code: undefined },
      { harness: 'claude-code', dir: '/h/.claude', via: ['default'], inst: [], install: true, state: undefined, code: undefined },
      { harness: 'codex', dir: '/h/.codex', via: ['default'], inst: ['codex:'], install: true, state: undefined, code: undefined },
      { harness: 'codex', dir: '/h/.config/codex', via: ['known'], inst: [], install: true, state: undefined, code: undefined },
    ]);
  });

  it('a harness that is not installed is not applicable where its dir does not exist, and an executor variable names the dir instances without their own read', () => {
    const plans = planSkillProfiles({
      modules: MODULES,
      home: '/h',
      env: { HOME: '/h', CODEX_HOME: '/data/codex' },
      paths: ['/bin'],
      harnesses: { cx: { use: 'codex' }, 'cx-none': { use: 'codex', env: { CODEX_HOME: null } } },
      existsSync: (p) => p === '/data/codex',
      isProgram: (p) => p === '/bin/codex',
    });
    const codex = plans.filter((p) => p.harness === 'codex').map((p) => ({ dir: p.configDir, via: p.via, env: p.env, inst: p.instances.map((i) => i.name), install: p.install, state: p.state }));
    expect(codex).toEqual([
      { dir: '/data/codex', via: ['env'], env: ['CODEX_HOME'], inst: ['cx'], install: true, state: undefined },
      // Removing the variable reads the harness's own; codex is installed, its home not made yet.
      { dir: '/h/.codex', via: ['default'], env: [], inst: ['cx-none'], install: false, state: 'missing' },
    ]);
    const claude = plans.find((p) => p.harness === 'claude-code')!;
    expect(claude).toMatchObject({ configDir: '/h/.claude', install: false, state: 'not_applicable', reasonCode: 'not_installed' });
    expect(claude.reason).toContain('claude is not installed');
  });

  it('reports the install per profile, with the catalog names its instances take, checks it again later, and says it in one line', () => {
    const plans = planSkillProfiles({
      modules: MODULES,
      home: '/h',
      env: { HOME: '/h' },
      paths: ['/bin'],
      harnesses: { 'claude-work': { use: 'claude-code', configDir: '/h/.config/claude', profiles: { bypass: {} } }, agy: { use: 'acp', command: 'agy', flavor: 'agy' } },
      existsSync: (p) => p === '/h/.config/claude' || p === '/h/.claude',
      isProgram: (p) => p === '/bin/claude',
    });
    const report = skillProfilesReport(plans, {
      targets: [
        { path: '/h/.agents/skills/aio/SKILL.md', state: 'unchanged' },
        { path: '/h/.config/claude/skills/aio/SKILL.md', state: 'installed' },
        { path: '/h/.claude/skills/aio/SKILL.md', state: 'unsafe', note: 'unsafe dir (mode 777)' },
      ],
      catalog: [
        { name: 'opus', harness: 'claude-code' },
        { name: 'neon', harness: 'agy' },
        { name: 'sol', harness: 'codex' },
      ],
      matches: (h, i) => h === i.kind || h === i.flavor,
    });
    expect(report.map((p) => [p.harness, p.configDir, p.state, p.reasonCode ?? '', (p.models ?? []).join(',')])).toEqual([
      ['shared', '/h/.agents', 'current', '', ''],
      ['claude-code', '/h/.config/claude', 'current', '', 'opus'],
      ['claude-code', '/h/.claude', 'refused', 'unsafe', ''],
      // What is not installed here comes last.
      ['agy', '/h/.gemini/config', 'not_applicable', 'not_installed', 'neon'],
      ['codex', '/h/.codex', 'not_applicable', 'not_installed', ''],
    ]);
    expect(report[1]).toMatchObject({ instances: [{ name: 'claude-work', profiles: ['bypass'] }], via: ['known', 'instance'] });
    expect(report[2]!.reason).toBe('unsafe dir (mode 777)');
    const tools = { at: 1, skill: { targets: [], profiles: report, home: '/h' } };
    expect(Value.Check(ExecAgentTools, tools)).toBe(true);
    expect(skillProfileLabel(report[1]!)).toBe('claude-code claude-work');
    expect(skillProfileLabel(report[2]!)).toBe('claude-code default');
    expect(formatAgentTools(tools)).toBe(
      'aio skill: 5 harness profiles: 2 current; claude-code default (~/.claude): refused, unsafe dir (mode 777); agy agy, default (~/.gemini/config): not applicable, agy is not installed on this machine (not found on PATH); codex default (~/.codex): not applicable, codex is not installed on this machine (not found on PATH)',
    );

    // The install could not run: what would have taken it is missing, with why.
    const failed = skillProfilesReport(plans, { error: 'EACCES' });
    expect(failed[1]).toMatchObject({ state: 'missing', reasonCode: 'install_error', reason: 'EACCES' });

    // At a later hello: one removed since is missing, one edited is refused, one put back is current again.
    const files: Record<string, string> = { '/h/.agents/skills/aio/SKILL.md': 'mine' };
    const later = recheckSkillProfiles(report, (p) => files[p]);
    expect(later[0]).toMatchObject({ state: 'refused', reasonCode: 'edited' });
    expect(later[1]).toMatchObject({ state: 'missing', reasonCode: 'removed' });
    expect(later[2]).toEqual(report[2]);
    files['/h/.config/claude/skills/aio/SKILL.md'] = AIO_SKILL_TEXT;
    expect(recheckSkillProfiles(later, (p) => files[p])[1]).toMatchObject({ state: 'current' });
    expect(recheckSkillProfiles(later, (p) => files[p])[1]!.reasonCode).toBeUndefined();
  });
});
