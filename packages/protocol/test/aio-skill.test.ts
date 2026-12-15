import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  AIO_SKILL_DESC_MAX_CHARS,
  AIO_SKILL_MAX_BYTES,
  AIO_SKILL_NAME,
  AIO_SKILL_OLD_NAMES,
  AIO_SKILL_SHA256,
  AIO_SKILL_TEXT,
  collectSkillInputsFromModules,
  resolveSkillTargets,
} from '../src/index.js';

function parseFrontmatter(md: string): { name?: string; description?: string; body: string } {
  const m = /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(md);
  if (!m) return { body: md };
  const fields: Record<string, string> = {};
  for (const line of m[1]!.split('\n')) {
    const idx = line.indexOf(':');
    if (idx > 0) {
      fields[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
    }
  }
  return { name: fields.name, description: fields.description, body: m[2]! };
}

describe('aio skill specification #SK-1', () => {
  it('stays within the 1536-byte UTF-8 budget, 200-char description, includes when-not-to-use, and matches sha256 #SK-1 #RF-24', () => {
    expect(AIO_SKILL_NAME).toBe('aio');
    expect(AIO_SKILL_OLD_NAMES).toEqual(['aio-reach']);
    expect(AIO_SKILL_MAX_BYTES).toBe(1536);
    expect(AIO_SKILL_DESC_MAX_CHARS).toBe(200);

    const bytes = Buffer.byteLength(AIO_SKILL_TEXT, 'utf8');
    expect(bytes).toBeGreaterThan(0);
    expect(bytes).toBeLessThanOrEqual(AIO_SKILL_MAX_BYTES);

    const fm = parseFrontmatter(AIO_SKILL_TEXT);
    expect(fm.name).toBe(AIO_SKILL_NAME);
    expect(typeof fm.description).toBe('string');
    expect(fm.description!.length).toBeGreaterThan(0);
    expect(fm.description!.length).toBeLessThanOrEqual(AIO_SKILL_DESC_MAX_CHARS);

    // Must state when NOT to use the skill.
    expect(fm.body).toMatch(/\bnot for\b/i);

    const expectedSha = createHash('sha256').update(AIO_SKILL_TEXT, 'utf8').digest('hex');
    expect(AIO_SKILL_SHA256).toBe(expectedSha);
    expect(AIO_SKILL_TEXT).toContain('- `aio agents`:');
    expect(AIO_SKILL_TEXT).toContain('(`you`: yours)');
    expect(AIO_SKILL_TEXT).toContain('role:<label>');
    expect(AIO_SKILL_TEXT).toContain('aio role handover');
    expect(AIO_SKILL_TEXT).toContain('quiet, one-way. `--topic <id>` groups, `--urgent` wakes');
    expect(AIO_SKILL_TEXT).toContain('`aio listen --summary`');
    expect(AIO_SKILL_TEXT).toContain('`aio tell reply:li_0123456789ab "done" --quiet`');
    expect(AIO_SKILL_TEXT).toContain('`aio listen --once --item ID`');
    expect(AIO_SKILL_TEXT).toContain('`aio ask <session> <line> --waiter me --topic <id>`. Topic optional.');
    expect(AIO_SKILL_TEXT).toContain('`aio items --request ask_ID`');
    expect(AIO_SKILL_TEXT).toContain('`aio items --original li_0123456789ab` reads one without claiming.');
    expect(AIO_SKILL_TEXT).toContain('Repeat `aio listen --once --for tell` until empty. `aio listen hold on`');
    expect(AIO_SKILL_TEXT).not.toContain('aio tell <sender>');
    // What #205 gave agents: rules scoped to their own session and a one-way letter to the owner.
    expect(AIO_SKILL_TEXT).toContain("- `aio rules`: your session's rules (list, add, remove, test).");
    expect(AIO_SKILL_TEXT).toContain('- `aio tell owner <line>`: a letter to the owner (<=200 chars)');
    expect(AIO_SKILL_TEXT).toContain('`aio --help` for the rest.');
    // The host's skill set (SK-2): named for agents, not backticked (a host's command, not the executor's `aio`).
    expect(AIO_SKILL_TEXT).toContain('Skills everywhere: aio skills publish <dir> (host).');
    // A problem is a letter of its own kind (`aio tell owner --kind problem`), and #207's read of another session.
    expect(AIO_SKILL_TEXT).toContain('`--kind problem`: what is wrong with your task.');
    expect(AIO_SKILL_TEXT).toContain('- `aio session read <session>`:');
    // A machine taken down is put into maintenance first, and taken out after.
    expect(AIO_SKILL_TEXT).toContain('`aio machine down <m> --why <text>`, then `aio machine up <m>`: maintenance.');
    // PL-14: done or parked, said plainly; writing a handoff is not handing the work to someone.
    expect(AIO_SKILL_TEXT).toContain('Keep manual owner chats open. Both retire modes end the agent.');
    expect(AIO_SKILL_TEXT).toContain('- `aio retire <line> --done`: nothing left; `--park <what>`: wait for owner/event. Open handoffs park unless --to session/role accepts.');
  });

  it('resolves shared target plus existing-only declared harness skillDirs and extraDirs without duplicates #SK-1', () => {
    const existing = new Set(['/home/u/.custom-agent', '/srv/inst-a']);
    const targets = resolveSkillTargets({
      home: '/home/u',
      env: { CUSTOM_HOME: '/home/u/.custom-agent', MISSING_HOME: '/home/u/.missing-env' },
      specs: [
        {
          env: ['CUSTOM_HOME', 'MISSING_HOME'],
          defaultDirs: ['~/.default-missing'],
          instanceDirKey: 'configDir',
          subdir: 'skills',
        },
      ],
      instanceDirs: { configDir: ['/srv/inst-a', '/srv/inst-missing', '/home/u/.custom-agent'] },
      extraDirs: ['/tmp/extra-skills', '/home/u/.agents/skills'],
      existsSync: (p) => existing.has(p),
    });

    expect(targets).toEqual([
      '/home/u/.agents/skills',
      '/home/u/.custom-agent/skills',
      '/srv/inst-a/skills',
      '/tmp/extra-skills',
    ]);
  });

  it('does not cross-pollinate instanceDirs across modules sharing instanceDirKey #SK-1', () => {
    const existing = new Set(['/srv/mod-a', '/srv/mod-b']);
    const { specs, instanceDirs } = collectSkillInputsFromModules({
      home: '/home/u',
      modules: [
        {
          kind: 'mod-a',
          defaults: { skillDirs: [{ instanceDirKey: 'configDir', subdir: 'skills-a' }] },
        },
        {
          kind: 'mod-b',
          defaults: { skillDirs: [{ instanceDirKey: 'configDir', subdir: 'skills-b' }] },
        },
      ],
      harnesses: {
        instA: { use: 'mod-a', configDir: '/srv/mod-a' },
        instB: { use: 'mod-b', configDir: '/srv/mod-b' },
      },
    });

    const targets = resolveSkillTargets({
      home: '/home/u',
      specs,
      instanceDirs,
      existsSync: (p) => existing.has(p),
    });

    expect(targets).toEqual([
      '/home/u/.agents/skills',
      '/srv/mod-a/skills-a',
      '/srv/mod-b/skills-b',
    ]);
  });
});
