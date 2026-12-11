import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { join as execJoin } from '../../../packages/executor/src/join.js';
import { startExecutor } from '../../../packages/executor/test/helpers.js';
import { ExecutorListener } from '../src/listener.js';
import { skillSetView } from '../src/skills-cli.js';
import { newHost, tmp } from './helpers.js';

/*
 * The host's skill set against the real executor (in process) over a loopback link, in temporary
 * harness homes: published, installed into `~/.claude/skills` and `~/.agents/skills`, updated,
 * a skill removed when it leaves the set, one of the same name the executor did not install left
 * as a conflict, and a machine that was away given the set when it comes back.
 */

const root = join(import.meta.dirname, '..', '..', '..');
const loader = ['--experimental-transform-types', '--disable-warning=ExperimentalWarning', '--import', join(root, 'scripts', 'source-loader.mjs')];
const fakeHarness = join(root, 'harness', 'jsonl-bridge', 'test', 'fixtures', 'fake_harness.mjs');

let cleanup: Array<() => Promise<unknown> | unknown> = [];
afterEach(async () => {
  for (const c of cleanup.reverse()) await c();
  cleanup = [];
});

async function waitFor<T>(pred: () => T | undefined | false, ms = 15_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = pred();
    if (v) return v;
    if (Date.now() > deadline) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
}

const skill = (name: string, text = `---\nname: ${name}\ndescription: ${name}\n---\n\n${name}\n`, more: { path: string; text: string }[] = []) => ({ name, files: [{ path: 'SKILL.md', text }, ...more] });
const read = (p: string) => readFileSync(p, 'utf8');

describe('a host skill set on a real executor in temporary harness homes #SK-2', () => {
  it('installs, updates, removes, leaves a conflict, and reaches a machine that was away when it comes back #SK-2', async () => {
    const h = newHost();
    h.host.ackDelayMs = 10;
    const listener = new ExecutorListener(h.host, { host: '127.0.0.1', port: 0, pollMs: 200 });
    const a = await listener.listen();
    cleanup.push(() => listener.close());
    h.host.publicUrl = `http://127.0.0.1:${a.port}`;

    const base = tmp();
    const home = join(base, 'home');
    const claudeSkills = join(home, '.claude', 'skills');
    const agentsSkills = join(home, '.agents', 'skills');
    mkdirSync(join(claudeSkills, 'mine'), { recursive: true });
    writeFileSync(join(claudeSkills, 'mine', 'SKILL.md'), 'mine, by hand\n');
    const env = { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: home, XDG_STATE_HOME: join(base, 'xdg-state'), XDG_CONFIG_HOME: join(base, 'xdg-config') };
    const stateDir = join(base, 'state');
    const work = join(base, 'work');
    mkdirSync(work);
    const configPath = join(base, 'config.json');
    writeFileSync(configPath, JSON.stringify({ hosts: {}, harnesses: { fake: { use: 'bridge', command: process.execPath, args: [...loader, fakeHarness] } }, cwdRoots: [work], defaultCwd: work, observe: { enabled: false } }));
    const logs: string[] = [];
    const log = (level: string, msg: string) => void logs.push(`${level}: ${msg}`);
    const { link } = h.host.enroll.invite('box-a', { approved: true });
    const joined = await execJoin(link, { stateDir, configPath, log, hostname: 'box-a.lan', pollTimeoutMs: 5_000, retryMs: { min: 20, max: 50 } });

    const start = async () => {
      const exec = await startExecutor({ stateDir, configPath, log, env, timers: { backoffMinMs: 20, backoffMaxMs: 100, refusedMs: 200 } });
      let stopped = false;
      const stop = async () => {
        if (stopped) return;
        stopped = true;
        await exec.stop();
      };
      cleanup.push(stop);
      await waitFor(() => h.host.isLive(joined.machineId));
      return stop;
    };
    /** The machine's row in `aio skills list` once it has the host's version. */
    const current = () => waitFor(() => skillSetView(h.host).machines.find((m) => m.machine === 'box-a' && m.state === 'current' && m.at));

    let stop = await start();
    // Publish: both homes get the skills; `mine` (by hand) is a conflict in ~/.claude, installed in ~/.agents.
    h.host.publishSkillSet({ skills: [skill('deploy', undefined, [{ path: 'refs/steps.md', text: 'one\n' }]), skill('notes'), skill('mine')] }, 'test');
    let row = await current();
    expect(read(join(claudeSkills, 'deploy', 'refs', 'steps.md'))).toBe('one\n');
    expect(read(join(agentsSkills, 'deploy', 'SKILL.md'))).toContain('name: deploy');
    expect(existsSync(join(claudeSkills, 'notes', 'SKILL.md'))).toBe(true);
    expect(read(join(claudeSkills, 'mine', 'SKILL.md'))).toBe('mine, by hand\n');
    expect(read(join(agentsSkills, 'mine', 'SKILL.md'))).toContain('name: mine');
    expect(row.report).toMatchObject({ state: 'refused', counts: { installed: 5, conflict: 1 } });
    expect(row.report!.left).toEqual([expect.objectContaining({ skill: 'mine', state: 'conflict', path: join(claudeSkills, 'mine') })]);
    // The aio skill is still there beside them (the same folders).
    expect(existsSync(join(claudeSkills, 'aio', 'SKILL.md'))).toBe(true);

    // Update: deploy changes and drops a file; notes leaves the set.
    h.host.publishSkillSet({ skills: [skill('deploy', 'deploy v2\n'), skill('mine')] }, 'test');
    row = await current();
    expect(read(join(claudeSkills, 'deploy', 'SKILL.md'))).toBe('deploy v2\n');
    expect(existsSync(join(claudeSkills, 'deploy', 'refs'))).toBe(false);
    expect(existsSync(join(claudeSkills, 'notes'))).toBe(false);
    expect(existsSync(join(agentsSkills, 'notes'))).toBe(false);
    expect(read(join(claudeSkills, 'mine', 'SKILL.md'))).toBe('mine, by hand\n');
    expect(row.report!.counts).toMatchObject({ updated: 2, removed: 2, conflict: 1, unchanged: 1 });

    // Away: a new set is published meanwhile, and a copy it installed is deleted by hand; back, it has both.
    await stop();
    await waitFor(() => !h.host.isLive(joined.machineId));
    rmSync(join(agentsSkills, 'deploy'), { recursive: true });
    const v3 = h.host.publishSkillSet({ skills: [skill('deploy', 'deploy v2\n'), skill('later')] }, 'test');
    expect(v3.sent).toEqual([]);
    expect(skillSetView(h.host).machines[0]).toMatchObject({ state: 'behind', live: false });
    stop = await start();
    row = await current();
    expect(row.version).toBe(v3.version);
    expect(read(join(agentsSkills, 'deploy', 'SKILL.md'))).toBe('deploy v2\n');
    expect(existsSync(join(claudeSkills, 'later', 'SKILL.md'))).toBe(true);
    expect(existsSync(join(agentsSkills, 'mine'))).toBe(false);
    expect(read(join(claudeSkills, 'mine', 'SKILL.md'))).toBe('mine, by hand\n');
    expect(row.report!.state).toBe('ok');

    // Cleared: everything it installed goes; what it did not install stays.
    h.host.publishSkillSet({ skills: [] }, 'test');
    row = await current();
    for (const d of [claudeSkills, agentsSkills]) for (const n of ['deploy', 'later']) expect(existsSync(join(d, n))).toBe(false);
    expect(read(join(claudeSkills, 'mine', 'SKILL.md'))).toBe('mine, by hand\n');
    expect(logs.some((l) => /skill set [a-f0-9]{12} of host h_/.test(l))).toBe(true);
  }, 60_000);
});
