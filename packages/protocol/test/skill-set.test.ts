import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  check,
  ExecHostFrame,
  ExecExecutorFrame,
  installSkillSet,
  readSkillSetDir,
  SKILL_SET_LIMITS,
  skillSetProblem,
  skillSetReport,
  skillSetVersion,
  SkillSetError,
  type SkillSetContent,
} from '../src/index.js';

const skill = (name: string, body = `---\nname: ${name}\ndescription: ${name} things\n---\n\nDo ${name}.\n`, more: { path: string; text: string }[] = []) => ({
  name,
  files: [{ path: 'SKILL.md', text: body }, ...more],
});

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'aio-skillset-'));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('a skill set is checked and versioned by its content #SK-2', () => {
  it('takes plain text skills, each with SKILL.md; refuses reserved, duplicate, unsafe or binary content #SK-2', () => {
    expect(skillSetProblem({ skills: [skill('deploy'), skill('notes', undefined, [{ path: 'refs/a.md', text: 'a\n' }])] })).toBeUndefined();
    expect(skillSetProblem({ skills: [] })).toBeUndefined();
    expect(skillSetProblem({ skills: [skill('aio')] })).toMatch(/agents-io's own/);
    expect(skillSetProblem({ skills: [skill('aio-reach')] })).toMatch(/agents-io's own/);
    expect(skillSetProblem({ skills: [skill('Deploy'), skill('deploy')] })).toMatch(/twice/);
    expect(skillSetProblem({ skills: [{ name: 'x', files: [{ path: 'README.md', text: '' }] }] })).toMatch(/no SKILL.md/);
    expect(skillSetProblem({ skills: [skill('x', undefined, [{ path: '../evil', text: '' }])] })).toMatch(/plain relative path/);
    expect(skillSetProblem({ skills: [skill('x', undefined, [{ path: '/abs', text: '' }])] })).toMatch(/plain relative path/);
    expect(skillSetProblem({ skills: [skill('x', undefined, [{ path: '.hidden', text: '' }])] })).toMatch(/plain relative path/);
    expect(skillSetProblem({ skills: [skill('x', undefined, [{ path: 'bin', text: 'a\u0000b' }])] })).toMatch(/not a text file/);
    expect(skillSetProblem({ skills: [skill('x', undefined, [{ path: 'a', text: '' }, { path: 'a/b', text: '' }])] })).toMatch(/both a file and a folder/);
    const big = 'x'.repeat(SKILL_SET_LIMITS.maxFileBytes);
    const many = Array.from({ length: 4 }, (_, i) => skill(`s${i}`, big));
    expect(skillSetProblem({ skills: many })).toMatch(/larger than 768 KiB/);
  });

  it('has one version per content, whatever the order #SK-2', () => {
    const a: SkillSetContent = { skills: [skill('b'), skill('a', undefined, [{ path: 'z.md', text: 'z' }, { path: 'y.md', text: 'y' }])] };
    const b: SkillSetContent = { skills: [skill('a', undefined, [{ path: 'y.md', text: 'y' }, { path: 'z.md', text: 'z' }]), skill('b')] };
    expect(skillSetVersion(a)).toBe(skillSetVersion(b));
    expect(skillSetVersion(a)).toMatch(/^[a-f0-9]{64}$/);
    expect(skillSetVersion({ skills: [skill('a', 'changed')] })).not.toBe(skillSetVersion({ skills: [skill('a')] }));
  });

  it('reads a folder of skill folders, passing over hidden names and top files; refuses links and folders without SKILL.md #SK-2', () => {
    const src = join(root, 'src');
    mkdirSync(join(src, 'deploy', 'refs'), { recursive: true });
    mkdirSync(join(src, '.git'), { recursive: true });
    writeFileSync(join(src, 'README.md'), 'top\n');
    writeFileSync(join(src, 'deploy', 'SKILL.md'), '---\nname: deploy\n---\n');
    writeFileSync(join(src, 'deploy', 'refs', 'steps.md'), 'one\n');
    writeFileSync(join(src, 'deploy', '.DS_Store'), 'x');
    const set = readSkillSetDir(src);
    expect(set.skills.map((s) => [s.name, s.files.map((f) => f.path)])).toEqual([['deploy', ['SKILL.md', 'refs/steps.md']]]);

    mkdirSync(join(src, 'empty'));
    expect(() => readSkillSetDir(src)).toThrow(/empty has no SKILL.md/);
    rmSync(join(src, 'empty'), { recursive: true });
    symlinkSync('/etc/hosts', join(src, 'deploy', 'hosts'));
    expect(() => readSkillSetDir(src)).toThrow(SkillSetError);
    rmSync(join(src, 'deploy', 'hosts'));
    writeFileSync(join(src, 'deploy', 'logo.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]));
    expect(() => readSkillSetDir(src)).toThrow(/not a text file/);
  });

  it('goes in one frame each way, within the link frame size #SK-2', () => {
    const set = { skills: [skill('deploy')] };
    expect(check(ExecHostFrame, { t: 'skills.set', version: skillSetVersion(set), skills: set.skills })).toBe(true);
    expect(check(ExecHostFrame, { t: 'skills.set', version: 'nothex', skills: [] })).toBe(false);
    const report = skillSetReport({ version: skillSetVersion(set), targets: [{ skill: 'deploy', path: '/x/deploy', state: 'installed' }] });
    expect(report.state).toBe('ok');
    expect(check(ExecExecutorFrame, { t: 'skills.status', report })).toBe(true);
    // The largest text a set takes, escaped at worst, stays under the 2 MiB frame.
    expect(SKILL_SET_LIMITS.maxTotalBytes * 2 + 64 * 1024).toBeLessThan(2 * 1024 * 1024);
  });
});

describe('an executor installs its host set, keeps it current, removes what left, never touches what it did not install #SK-2', () => {
  const dirs = () => ({ claude: join(root, 'home', '.claude', 'skills'), agents: join(root, 'home', '.agents', 'skills'), record: join(root, 'state', 'agent-tools', 'skill-sets.json') });

  it.each([true, false])('reports a shared folder once per path with alias first = %s #SK-2', (aliasFirst) => {
    const { agents, claude, record } = dirs();
    mkdirSync(agents, { recursive: true });
    symlinkSync(dirname(agents), dirname(claude));
    const options = { owner: 'h_1', recordFile: record };
    const bases = [agents, claude];
    const run = (text: string) => installSkillSet({ ...options, bases, skills: [skill('deploy', text)] });
    const entries = () => Object.keys(JSON.parse(readFileSync(record, 'utf8')).entries);
    expect(run('one').map((t) => t.state)).toEqual(['installed', 'unchanged']);
    if (aliasFirst) bases.reverse();
    const targets = run('two');
    expect(targets).toEqual(bases.map((base) => ({
      skill: 'deploy', path: join(base, 'deploy'), state: base === agents ? 'updated' : 'unchanged',
    })));
    expect(skillSetReport({ targets })).toMatchObject({ state: 'ok', counts: { updated: 1, unchanged: 1 } });
    for (const base of bases) expect(readFileSync(join(base, 'deploy/SKILL.md'), 'utf8')).toBe('two');
    expect(run('two').map((t) => t.state)).toEqual(['unchanged', 'unchanged']);
    expect(entries()).toEqual([join(agents, 'deploy')]);
    expect(installSkillSet({ ...options, bases, skills: [] }).map((t) => t.state)).toEqual(['removed']);
    for (const base of bases) expect(existsSync(join(base, 'deploy'))).toBe(false);
    expect(entries()).toEqual([]);
  });

  it('refuses an identical manual copy and a direct skill link without recording either #SK-2', () => {
    const { agents, claude, record } = dirs();
    const manual = join(claude, 'deploy');
    mkdirSync(manual, { recursive: true });
    writeFileSync(join(manual, 'SKILL.md'), 'one');
    const linked = join(root, 'linked');
    mkdirSync(linked);
    symlinkSync(join(agents, 'deploy'), join(linked, 'deploy'));
    const options = { owner: 'h_1', recordFile: record, bases: [agents, claude, linked] };
    const targets = installSkillSet({ ...options, skills: [skill('deploy', 'one')] });
    expect(targets.map((t) => t.state)).toEqual(['installed', 'conflict', 'conflict']);
    expect(skillSetReport({ targets }).state).toBe('refused');
    expect(Object.keys(JSON.parse(readFileSync(record, 'utf8')).entries)).toEqual([join(agents, 'deploy')]);
    installSkillSet({ ...options, skills: [] });
    expect(readFileSync(join(manual, 'SKILL.md'), 'utf8')).toBe('one');
  });

  it('preserves another host’s record even when its path aliases a successful target #SK-2', () => {
    const { agents, claude, record } = dirs();
    mkdirSync(agents, { recursive: true });
    symlinkSync(dirname(agents), dirname(claude));
    const options = { owner: 'h_1', recordFile: record, bases: [agents, claude], skills: [skill('deploy')] };
    installSkillSet(options);
    const saved = JSON.parse(readFileSync(record, 'utf8'));
    saved.entries[join(claude, 'deploy')] = { ...saved.entries[join(agents, 'deploy')], owner: 'h_2' };
    writeFileSync(record, JSON.stringify(saved));
    expect(installSkillSet(options).map((t) => t.state)).toEqual(['unchanged', 'conflict']);
    expect(JSON.parse(readFileSync(record, 'utf8'))).toEqual(saved);
  });

  it('keeps an edited shared folder refused through both paths #SK-2', () => {
    const { agents, claude, record } = dirs();
    mkdirSync(agents, { recursive: true });
    symlinkSync(dirname(agents), dirname(claude));
    const options = { owner: 'h_1', recordFile: record, bases: [agents, claude], skills: [skill('deploy')] };
    installSkillSet(options);
    writeFileSync(join(agents, 'deploy/SKILL.md'), 'mine');
    expect(installSkillSet(options).map((t) => t.state)).toEqual(['modified', 'conflict']);
  });

  it('installs, updates, removes, and reports a conflict for a folder it did not write #SK-2', () => {
    const d = dirs();
    mkdirSync(join(d.claude, 'mine'), { recursive: true });
    writeFileSync(join(d.claude, 'mine', 'SKILL.md'), 'my own\n');
    const v1 = { skills: [skill('deploy', undefined, [{ path: 'refs/steps.md', text: 'one\n' }]), skill('notes'), skill('mine')] };
    const r1 = installSkillSet({ owner: 'h_1', skills: v1.skills, bases: [d.claude, d.agents], recordFile: d.record });
    const by = (r: typeof r1) => Object.fromEntries(r.map((t) => [`${t.path.startsWith(d.claude) ? 'claude' : 'agents'}/${t.skill}`, t.state]));
    expect(by(r1)).toEqual({ 'claude/deploy': 'installed', 'claude/notes': 'installed', 'claude/mine': 'conflict', 'agents/deploy': 'installed', 'agents/notes': 'installed', 'agents/mine': 'installed' });
    expect(readFileSync(join(d.claude, 'deploy', 'refs', 'steps.md'), 'utf8')).toBe('one\n');
    expect(readFileSync(join(d.claude, 'mine', 'SKILL.md'), 'utf8')).toBe('my own\n');

    // Same set again: nothing written.
    expect(new Set(installSkillSet({ owner: 'h_1', skills: v1.skills, bases: [d.claude, d.agents], recordFile: d.record }).filter((t) => t.skill !== 'mine' || t.path.startsWith(d.agents)).map((t) => t.state))).toEqual(new Set(['unchanged']));

    // v2: deploy changes (a file goes), notes leaves the set.
    const v2 = { skills: [skill('deploy', 'v2\n'), skill('mine')] };
    const r2 = installSkillSet({ owner: 'h_1', skills: v2.skills, bases: [d.claude, d.agents], recordFile: d.record });
    expect(by(r2)).toEqual({ 'claude/deploy': 'updated', 'claude/notes': 'removed', 'claude/mine': 'conflict', 'agents/deploy': 'updated', 'agents/notes': 'removed', 'agents/mine': 'unchanged' });
    expect(readFileSync(join(d.claude, 'deploy', 'SKILL.md'), 'utf8')).toBe('v2\n');
    expect(existsSync(join(d.claude, 'deploy', 'refs'))).toBe(false);
    expect(existsSync(join(d.claude, 'notes'))).toBe(false);
    expect(readFileSync(join(d.claude, 'mine', 'SKILL.md'), 'utf8')).toBe('my own\n');
  });

  it('leaves a skill it installed once someone edited it, also when it leaves the set #SK-2', () => {
    const d = dirs();
    const v1 = { skills: [skill('deploy'), skill('notes')] };
    installSkillSet({ owner: 'h_1', skills: v1.skills, bases: [d.claude], recordFile: d.record });
    writeFileSync(join(d.claude, 'deploy', 'SKILL.md'), 'edited by hand\n');
    writeFileSync(join(d.claude, 'notes', 'extra.md'), 'added by hand\n');
    const r = installSkillSet({ owner: 'h_1', skills: [skill('deploy', 'v2\n')], bases: [d.claude], recordFile: d.record });
    expect(r.map((t) => [t.skill, t.state])).toEqual([['notes', 'modified'], ['deploy', 'modified']]);
    expect(readFileSync(join(d.claude, 'deploy', 'SKILL.md'), 'utf8')).toBe('edited by hand\n');
    expect(existsSync(join(d.claude, 'notes', 'extra.md'))).toBe(true);
  });

  it("is a conflict for another host's skill of the same name; each host's own skills are its own #SK-2", () => {
    const d = dirs();
    installSkillSet({ owner: 'h_a', skills: [skill('deploy'), skill('a-only')], bases: [d.claude], recordFile: d.record });
    const rb = installSkillSet({ owner: 'h_b', skills: [skill('deploy', 'b\n'), skill('b-only')], bases: [d.claude], recordFile: d.record });
    expect(rb.map((t) => [t.skill, t.state])).toEqual([['deploy', 'conflict'], ['b-only', 'installed']]);
    expect(rb[0]!.note).toMatch(/h_a/);
    // h_b's empty set removes only h_b's skills.
    const rb2 = installSkillSet({ owner: 'h_b', skills: [], bases: [d.claude], recordFile: d.record });
    expect(rb2.map((t) => [t.skill, t.state])).toEqual([['b-only', 'removed']]);
    expect(existsSync(join(d.claude, 'a-only'))).toBe(true);
    expect(readFileSync(join(d.claude, 'deploy', 'SKILL.md'), 'utf8')).not.toBe('b\n');
  });

  it('refuses a skills folder others may write, and one place failing leaves the others done #SK-2', () => {
    const d = dirs();
    mkdirSync(d.claude, { recursive: true });
    chmodSync(d.claude, 0o777);
    const r = installSkillSet({ owner: 'h_1', skills: [skill('deploy')], bases: [d.claude, d.agents], recordFile: d.record });
    expect(r.map((t) => t.state)).toEqual(['unsafe', 'installed']);
    expect(skillSetReport({ targets: r }).state).toBe('refused');
    chmodSync(d.claude, 0o755);
  });
});
