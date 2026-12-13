import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { main } from '../src/main.js';
import { tokenPath } from '../src/paths.js';
import { HOST_ID, tmp } from './helpers.js';

/*
 * `aio exec status --json` (agents first: a stable machine-readable answer): which hosts this
 * machine joined, whether it has each one's token, and its harnesses; `joined: false` and exit 1
 * with no config here. The text output is unchanged.
 */

const dirs: string[] = [];
afterAll(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
});

async function capture(f: () => Promise<number>): Promise<{ code: number; out: string; err: string }> {
  let out = '';
  let err = '';
  const o = vi.spyOn(process.stdout, 'write').mockImplementation((s) => ((out += String(s)), true));
  const e = vi.spyOn(process.stderr, 'write').mockImplementation((s) => ((err += String(s)), true));
  try {
    return { code: await f(), out, err };
  } finally {
    o.mockRestore();
    e.mockRestore();
  }
}

describe('aio exec status --json', () => {
  it('no config here: {joined: false}, exit 1; the text is as before; the skill per target', async () => {
    const dir = tmp();
    dirs.push(dir);
    const missing = join(dir, 'config.json');
    const j = await capture(() => main(['status', '--json', '--config', missing, '--state', join(dir, 'state')], { ...process.env, PATH: '' }));
    expect(j.code).toBe(1);
    expect(JSON.parse(j.out)).toEqual({
      config: missing,
      joined: false,
      hosts: [],
      harnesses: [],
      aio: { path: null, target: null, kind: 'none', reachesExecutor: false, reason: 'no aio found on PATH' },
      // Where the aio skill is for the agents here, per target (read only).
      skill: { targets: expect.arrayContaining([{ path: join(process.env.HOME!, '.agents', 'skills', 'aio', 'SKILL.md'), state: expect.any(String) }]) },
    });
    const t = await capture(() => main(['status', '--config', missing, '--state', join(dir, 'state')]));
    expect(t).toMatchObject({ code: 1, out: `no executor config at ${missing}\n` });
  });

  it('a joined host: its url and whether its token is here, the harnesses, the aio skill per target', async () => {
    const dir = tmp();
    dirs.push(dir);
    const config = join(dir, 'config.json');
    const state = join(dir, 'state');
    writeFileSync(config, JSON.stringify({ hosts: { [HOST_ID]: { url: 'ws://127.0.0.1:1/executor' } }, harnesses: { claude: { use: 'claude-code' } }, cwdRoots: ['/'], defaultCwd: '~' }));
    const j = await capture(() => main(['status', '--json', '--config', config, '--state', state], { ...process.env, PATH: '' }));
    expect(j.code).toBe(0);
    expect(JSON.parse(j.out)).toEqual({
      config,
      joined: true,
      hosts: [{ id: HOST_ID, url: 'ws://127.0.0.1:1/executor', token: false }],
      harnesses: ['claude'],
      aio: { path: null, target: null, kind: 'none', reachesExecutor: false, reason: 'no aio found on PATH' },
      // Where the aio skill is for the agents here, per target (read only).
      skill: { targets: expect.arrayContaining([{ path: join(process.env.HOME!, '.agents', 'skills', 'aio', 'SKILL.md'), state: expect.any(String) }]) },
      // Each host's skill set as installed here (feature `skills`): none kept yet.
      skillSets: [],
    });
    mkdirSync(join(state, 'hosts', HOST_ID), { recursive: true });
    writeFileSync(tokenPath(state, HOST_ID), 'x');
    expect(JSON.parse((await capture(() => main(['status', '--json', '--config', config, '--state', state]))).out).hosts[0].token).toBe(true);
    const t = await capture(() => main(['status', '--config', config, '--state', state]));
    expect(t.out.startsWith(`${HOST_ID}  ws://127.0.0.1:1/executor  token: yes\nharnesses: claude\naio skill: `)).toBe(true);
    expect(t.out).toContain(` ${join(process.env.HOME!, '.agents', 'skills', 'aio', 'SKILL.md')}\n`);
    // A host's skill set kept here: its version, its skills and what became of them, the ones left named.
    const version = 'a'.repeat(64);
    const report = { version, at: 1, state: 'refused', counts: { installed: 1, conflict: 1 }, targets: [{ skill: 'mine', path: '/h/.claude/skills/mine', state: 'conflict', note: 'left as is' }] };
    mkdirSync(join(state, 'agent-tools', 'skill-sets'), { recursive: true });
    writeFileSync(join(state, 'agent-tools', 'skill-sets', `${HOST_ID}.json`), JSON.stringify({ version, skills: [{ name: 'deploy', files: [{ path: 'SKILL.md', text: 'x' }] }], report }));
    expect(JSON.parse((await capture(() => main(['status', '--json', '--config', config, '--state', state]))).out).skillSets).toEqual([{ host: HOST_ID, version, skills: ['deploy'], report }]);
    const s = await capture(() => main(['status', '--config', config, '--state', state]));
    expect(s.out).toContain(`skill set of ${HOST_ID}: aaaaaaaaaaaa (1 skill) refused: 1 installed, 1 conflict\n  conflict  /h/.claude/skills/mine (left as is)\n`);
  });

  it('pane default --json and models --json return clean JSON on stdout with no stderr noise', async () => {
    const dir = tmp();
    dirs.push(dir);
    const config = join(dir, 'config.json');
    const missing = join(dir, 'missing.json');
    writeFileSync(config, JSON.stringify({ hosts: { [HOST_ID]: { url: 'ws://127.0.0.1:1/executor' } }, harnesses: {}, cwdRoots: ['/'], defaultCwd: '~' }));

    // pane default --json (read unset -> set -> read set -> error)
    const pd0 = await capture(() => main(['pane', 'default', '--json', '--config', config], process.env, 'aio exec'));
    expect(pd0.code).toBe(0);
    expect(pd0.err).toBe('');
    expect(JSON.parse(pd0.out)).toEqual({ default: 'headless', configured: false, configPath: config });

    const pdSet = await capture(() => main(['pane', 'default', 'pane', '--json', '--config', config], process.env, 'aio exec'));
    expect(pdSet.code).toBe(0);
    expect(pdSet.err).toBe('');
    expect(JSON.parse(pdSet.out)).toEqual({ default: 'pane', configured: true, configPath: config });

    const pd1 = await capture(() => main(['pane', 'default', '--json', '--config', config], process.env, 'aio exec'));
    expect(pd1.code).toBe(0);
    expect(pd1.err).toBe('');
    expect(JSON.parse(pd1.out)).toEqual({ default: 'pane', configured: true, configPath: config });

    const pdErr = await capture(() => main(['pane', 'default', '--json', '--config', missing], process.env, 'aio exec'));
    expect(pdErr.code).toBe(1);
    expect(pdErr.err).toBe('');
    expect(JSON.parse(pdErr.out)).toMatchObject({ ok: false, error: expect.stringContaining(missing) });

    // models --json (unconfigured -> set -> get -> clear -> error)
    const m0 = await capture(() => main(['models', '--json', '--config', config]));
    expect(m0.code).toBe(0);
    expect(m0.err).toBe('');
    expect(JSON.parse(m0.out)).toEqual({ configured: false, configPath: config });

    const mSet = await capture(() =>
      main(['models', 'set', '--list', 'catalog list', '--resolve', 'catalog resolve {name}', '--timeout', '3000', '--json', '--config', config]),
    );
    expect(mSet.code).toBe(0);
    expect(mSet.err).toBe('');
    expect(JSON.parse(mSet.out)).toEqual({
      configured: true,
      list: ['catalog', 'list'],
      resolve: ['catalog', 'resolve', '{name}'],
      timeoutMs: 3000,
      configPath: config,
    });

    const m1 = await capture(() => main(['models', '--json', '--config', config]));
    expect(m1.code).toBe(0);
    expect(m1.err).toBe('');
    expect(JSON.parse(m1.out)).toEqual({
      configured: true,
      list: ['catalog', 'list'],
      resolve: ['catalog', 'resolve', '{name}'],
      timeoutMs: 3000,
      configPath: config,
    });

    const mClear = await capture(() => main(['models', 'clear', '--json', '--config', config]));
    expect(mClear.code).toBe(0);
    expect(mClear.err).toBe('');
    expect(JSON.parse(mClear.out)).toEqual({ configured: false, cleared: true, configPath: config });

    const mBad = await capture(() => main(['models', 'set', '--list', 'c', '--resolve', 'c', '--json', '--config', config]));
    expect(mBad.code).toBe(1);
    expect(mBad.err).toBe('');
    expect(JSON.parse(mBad.out)).toMatchObject({ ok: false, error: expect.any(String) });

    const mUsage = await capture(() => main(['models', 'set', '--json', '--config', config]));
    expect(mUsage.code).toBe(2);
    expect(mUsage.err).toBe('');
    expect(JSON.parse(mUsage.out)).toMatchObject({ ok: false, error: expect.stringContaining('usage:') });
  });

  it('--json is refused where it means nothing (exit 2), --follow still only observe\'s', async () => {
    const dir = tmp();
    dirs.push(dir);
    const r = await capture(() => main(['run', '--json', '--config', join(dir, 'c.json')]));
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/--json is an option of codex-app, observe, status, pane, models, panes clean, secret/);
    const f = await capture(() => main(['status', '--follow', 'x', '--config', join(dir, 'c.json')]));
    expect(f.code).toBe(2);
    expect(f.err).toMatch(/--follow is an option of observe/);
  });

  it('secret rejects unrelated aio-exec flags with usage exit code 2', async () => {
    const dir = tmp();
    dirs.push(dir);
    for (const flag of ['--follow', 'x', '--dry-run', '--list', 'cmd', '--resolve', 'cmd', '--timeout', '5', '--no-run', '--config', join(dir, 'c.json'), '--socket', join(dir, 's'), '--verbose']) {
      // Paired flags take a value; boolean flags are standalone.
      const argv = ['--follow', '--list', '--resolve', '--timeout', '--config', '--socket'].includes(flag)
        ? ['secret', 'list', flag, 'val']
        : flag === 'x' || flag === 'cmd' || flag === '5' || flag === 'val' || flag.endsWith('.json') || flag.endsWith('s')
          ? null
          : ['secret', 'list', flag];
      if (!argv) continue;
      const res = await capture(() => main(argv));
      expect(res.code).toBe(2);
      expect(res.err).toMatch(/unsupported option/);
    }
  });
});
