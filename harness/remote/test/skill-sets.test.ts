import { describe, expect, it } from 'vitest';
import { EXEC_FEATURES, EXEC_HOST_FEATURES, skillSetReport, skillSetVersion, type ExecHello } from '@agents-io/protocol';
import type { ExecutorHost } from '../src/host.js';
import { formatMachineSkillSet, renderSkillSetView, skillsConnect, skillSetView } from '../src/skills-cli.js';
import { enrolled, FakeLink, hello, newHost } from './helpers.js';

const skill = (name: string, text = `---\nname: ${name}\n---\n${name}\n`) => ({ name, files: [{ path: 'SKILL.md', text }] });

/** A link whose executor lists `features` (the real link takes them from its `hello`), live once it synced. */
class SkillLink extends FakeLink {
  features: string[] = [];
  constructor(
    private readonly h: ExecutorHost,
    machineId: string,
  ) {
    super(h, machineId);
  }
  up(o: Partial<ExecHello> = {}, features: string[] = [EXEC_FEATURES.skills]) {
    this.features = features;
    const r = this.connect(hello({ ...o, exec: { impl: 'aio-exec', version: '0.1.0', features } }));
    this.h.becameLive(this);
    return r;
  }
}

describe('a host holds one skill set, sends it to its executors and knows which version each has #SK-2', () => {
  it('offers feature skills; sends the set to a machine that comes live with another version, not to one that has it #SK-2', async () => {
    const { host } = newHost();
    const { machineId } = await enrolled(host);
    const first = new SkillLink(host, machineId);
    first.up();
    // Nothing published: the empty set, sent so the executor can say it has it.
    expect(first.frames('welcome')[0]!.features).toContain(EXEC_HOST_FEATURES.skills);
    const empty = first.frames('skills.set');
    expect(empty).toHaveLength(1);
    expect(empty[0]!.skills).toEqual([]);
    expect(empty[0]!.version).toBe(skillSetVersion({ skills: [] }));

    host.publishSkillSet({ skills: [skill('deploy')] }, 'test');
    const v1 = host.skillSets.current().version;
    expect(first.frames('skills.set').at(-1)!.version).toBe(v1);
    host.skillsStatus(first, { t: 'skills.status', report: skillSetReport({ version: v1, targets: [{ skill: 'deploy', path: '/h/.claude/skills/deploy', state: 'installed' }] }) });
    first.close(1000, 'bye');

    // It comes back with v1 (hello.skills): nothing sent. Away while v2 is published: sent v2 when it comes back.
    const again = new SkillLink(host, machineId);
    again.up({ skills: skillSetReport({ version: v1, targets: [] }) });
    expect(again.frames('skills.set')).toHaveLength(0);
    again.close(1000, 'bye');
    const r = host.publishSkillSet({ skills: [skill('deploy', 'v2\n'), skill('notes')] }, 'test');
    expect(r.sent).toEqual([]);
    const back = new SkillLink(host, machineId);
    back.up({ skills: skillSetReport({ version: v1, targets: [] }) });
    expect(back.frames('skills.set').map((f) => [f.version, f.skills.map((s) => s.name)])).toEqual([[r.version, ['deploy', 'notes']]]);
  });

  it('sends nothing to an executor that does not take sets, and lists it as unsupported #SK-2', async () => {
    const { host } = newHost();
    const { machineId } = await enrolled(host);
    const old = new SkillLink(host, machineId);
    old.up({}, []);
    host.publishSkillSet({ skills: [skill('deploy')] }, 'test');
    expect(old.frames('skills.set')).toHaveLength(0);
    expect(skillSetView(host).machines).toEqual([{ machine: 'box-a', live: true, state: 'unsupported' }]);
  });

  it('replaces the set whole with a content version; refuses one that is not a set and keeps the one before #SK-2', async () => {
    const { host } = newHost();
    const a = host.publishSkillSet({ skills: [skill('a'), skill('b')] }, 'test');
    expect(a.changed).toBe(true);
    expect(host.publishSkillSet({ skills: [skill('b'), skill('a')] }, 'again').changed).toBe(false);
    const refused = skillsConnect(host, { op: 'skills.publish', skills: [skill('aio')] });
    expect(refused).toMatchObject({ ok: false, code: 'invalid_skill_set' });
    expect(skillsConnect(host, { op: 'skills.publish', skills: 'nope' })).toMatchObject({ ok: false, code: 'invalid_skill_set' });
    expect(host.skillSets.current().version).toBe(a.version);
    const c = skillsConnect(host, { op: 'skills.publish', skills: [skill('c')], by: 'cli' });
    expect(c).toMatchObject({ ok: true });
    expect(host.skillSets.current().skills.map((s) => s.name)).toEqual(['c']);
  });

  it('lists the set and per machine its version: current, behind, what it left #SK-2', async () => {
    const { host } = newHost();
    const one = await enrolled(host, 'box-a', 'a'.repeat(22));
    const two = await enrolled(host, 'box-b', 'b'.repeat(22));
    host.publishSkillSet({ skills: [skill('deploy'), skill('notes')] }, 'test');
    const v = host.skillSets.current().version;
    const la = new SkillLink(host, one.machineId);
    la.up();
    host.skillsStatus(la, {
      t: 'skills.status',
      report: skillSetReport({
        version: v,
        targets: [
          { skill: 'deploy', path: '/h/.claude/skills/deploy', state: 'installed' },
          { skill: 'notes', path: '/h/.claude/skills/notes', state: 'conflict', note: 'a skill of that name agents-io did not install is there: left as is' },
        ],
      }),
    });
    const lb = new SkillLink(host, two.machineId);
    lb.up({ skills: skillSetReport({ version: skillSetVersion({ skills: [] }), targets: [] }) });
    lb.close(1000, 'bye');
    const view = skillSetView(host);
    expect(view.skills).toEqual([
      { name: 'deploy', files: 1, bytes: Buffer.byteLength(skill('deploy').files[0]!.text) },
      { name: 'notes', files: 1, bytes: Buffer.byteLength(skill('notes').files[0]!.text) },
    ]);
    const byName = Object.fromEntries(view.machines.map((m) => [m.machine, m]));
    expect(byName['box-a']).toMatchObject({ state: 'current', live: true, report: { state: 'refused', counts: { installed: 1, conflict: 1 } } });
    expect(byName['box-a']!.report!.left.map((t) => t.skill)).toEqual(['notes']);
    expect(byName['box-b']).toMatchObject({ state: 'behind', live: false });
    const text = renderSkillSetView(view);
    expect(text).toMatch(/skill set [a-f0-9]{12}: 2 skills, published .* by test/);
    expect(text).toMatch(/box-a\s+current .*refused: 1 installed, 1 conflict/);
    expect(text).toMatch(/conflict notes at \/h\/.claude\/skills\/notes/);
    expect(text).toMatch(/box-b\s+behind .*away: gets the set when it comes back/);
    expect(formatMachineSkillSet(byName['box-a']!)).toMatch(/^skill set: current [a-f0-9]{12} \(refused: 1 installed, 1 conflict\)$/);
  });
});
