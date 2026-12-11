import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { skillSetVersion } from '@agents-io/protocol';
import { ExecutorSkillSets, readCachedSkillSet, skillSetCachePath } from '../src/skill-sets.js';
import { tmp } from './helpers.js';

const HOST = 'h_aaaaaaaaaaaaaaaa';
const skill = (name: string, text = `---\nname: ${name}\n---\n`) => ({ name, files: [{ path: 'SKILL.md', text }] });

describe("the executor keeps each host's skill set and installs it again at a start #SK-2", () => {
  it('keeps a checked set, waits for the skills folders, reports pending until installed; refuses a set whose version is not its content #SK-2', async () => {
    const base = tmp();
    const stateDir = join(base, 'state');
    const skills = join(base, 'home', '.agents', 'skills');
    const logs: string[] = [];
    const sets = new ExecutorSkillSets({ stateDir, log: (l, m) => void logs.push(`${l}: ${m}`) });
    expect(sets.reportFor(HOST)).toBeUndefined();

    const set = { skills: [skill('deploy')] };
    const version = skillSetVersion(set);
    const applying = sets.apply(HOST, { version, skills: set.skills });
    // Kept at once; installed once the folders are known.
    expect(readCachedSkillSet(stateDir, HOST)?.version).toBe(version);
    expect(sets.reportFor(HOST)).toMatchObject({ version, state: 'pending' });
    sets.setBases([skills]);
    const report = await applying;
    expect(report).toMatchObject({ version, state: 'ok', counts: { installed: 1 } });
    expect(sets.reportFor(HOST)).toMatchObject({ version, state: 'ok' });
    expect(existsSync(join(skills, 'deploy', 'SKILL.md'))).toBe(true);

    // A set whose version is not its hash, or that is not a set: refused, the one before kept.
    const bad = await sets.apply(HOST, { version: 'f'.repeat(64), skills: [skill('other')] });
    expect(bad).toMatchObject({ version, state: 'failed' });
    expect(bad.error).toMatch(/not the hash of its content/);
    const reserved = await sets.apply(HOST, { version: skillSetVersion({ skills: [skill('aio')] }), skills: [skill('aio')] });
    expect(reserved.error).toMatch(/agents-io's own/);
    expect(JSON.parse(readFileSync(skillSetCachePath(stateDir, HOST), 'utf8')).version).toBe(version);
    expect(existsSync(join(skills, 'other'))).toBe(false);

    // A new start: installed again from what was kept (a folder deleted meanwhile comes back).
    const again = new ExecutorSkillSets({ stateDir });
    mkdirSync(join(base, 'home', '.claude', 'skills'), { recursive: true });
    again.setBases([skills, join(base, 'home', '.claude', 'skills')]);
    const r = await again.reinstall(HOST);
    expect(r).toMatchObject({ version, counts: { unchanged: 1, installed: 1 } });
    expect(await again.reinstall('h_bbbbbbbbbbbbbbbb')).toBeUndefined();
    expect(logs.some((l) => l.startsWith('warn: skill set of host') && l.includes('refused'))).toBe(true);
  });
});
