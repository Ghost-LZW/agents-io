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
  it('no config here: {joined: false}, exit 1; the text is as before', async () => {
    const dir = tmp();
    dirs.push(dir);
    const missing = join(dir, 'config.json');
    const j = await capture(() => main(['status', '--json', '--config', missing, '--state', join(dir, 'state')]));
    expect(j.code).toBe(1);
    expect(JSON.parse(j.out)).toEqual({ config: missing, joined: false, hosts: [], harnesses: [] });
    const t = await capture(() => main(['status', '--config', missing, '--state', join(dir, 'state')]));
    expect(t).toMatchObject({ code: 1, out: `no executor config at ${missing}\n` });
  });

  it('a joined host: its url and whether its token is here, the harnesses; text lines unchanged', async () => {
    const dir = tmp();
    dirs.push(dir);
    const config = join(dir, 'config.json');
    const state = join(dir, 'state');
    writeFileSync(config, JSON.stringify({ hosts: { [HOST_ID]: { url: 'ws://127.0.0.1:1/executor' } }, harnesses: { claude: { use: 'claude-code' } }, cwdRoots: ['/'], defaultCwd: '~' }));
    const j = await capture(() => main(['status', '--json', '--config', config, '--state', state]));
    expect(j.code).toBe(0);
    expect(JSON.parse(j.out)).toEqual({ config, joined: true, hosts: [{ id: HOST_ID, url: 'ws://127.0.0.1:1/executor', token: false }], harnesses: ['claude'] });
    mkdirSync(join(state, 'hosts', HOST_ID), { recursive: true });
    writeFileSync(tokenPath(state, HOST_ID), 'x');
    expect(JSON.parse((await capture(() => main(['status', '--json', '--config', config, '--state', state]))).out).hosts[0].token).toBe(true);
    const t = await capture(() => main(['status', '--config', config, '--state', state]));
    expect(t.out).toBe(`${HOST_ID}  ws://127.0.0.1:1/executor  token: yes\nharnesses: claude\n`);
  });

  it('--json is refused where it means nothing (exit 2), --follow still only observe\'s', async () => {
    const dir = tmp();
    dirs.push(dir);
    const r = await capture(() => main(['pane', 'default', '--json', '--config', join(dir, 'c.json')]));
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/--json is an option of observe, status, panes clean, secret/);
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
