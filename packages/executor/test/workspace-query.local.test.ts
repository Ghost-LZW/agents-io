import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { answerQuery, type ExecutorConfig } from '../src/query.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('executor workspace.* queries (#SI-10)', () => {
  it('reads a named owner file across directories under machine roots, including chunks, without following escapes #SI-10', async () => {
    const tmp = mkdtempSync(join(tmpdir(), 'aio-exec-owner-'));
    dirs.push(tmp);
    const root = join(realpathSync(tmp), 'root');
    const cwd = join(root, 'repo');
    mkdirSync(cwd, { recursive: true });
    writeFileSync(join(root, '图.png'), Buffer.from([0, 1, 2, 3]));
    writeFileSync(join(root, '.env'), 'private\n');
    writeFileSync(join(tmp, 'outside.txt'), 'not allowed\n');
    symlinkSync(join(root, '.env'), join(root, 'alias.txt'));
    symlinkSync(join(tmp, 'outside.txt'), join(root, 'escape.txt'));
    const cfg = { cwdRoots: [root], defaultCwd: cwd, instances: new Map() } as unknown as ExecutorConfig;
    const read = (path: string, outside = true) => answerQuery({
      t: 'q', qid: 'q', op: 'workspace.fs.read', args: { cwd, path, outside, as: 'bytes', offset: 1, maxBytes: 2 },
    }, cfg);
    for (const path of ['../图.png', join(root, '图.png')]) {
      expect(await read(path)).toMatchObject({ ok: true, value: { kind: 'bytes', path, base64: 'AQI=', offset: 1, eof: false } });
      expect(await read(path, false)).toMatchObject({ ok: false, error: { code: 'outside_scope' } });
    }
    expect(await read('../alias.txt')).toMatchObject({ ok: true, value: { kind: 'secret', secret: true } });
    for (const path of ['../../outside.txt', '../escape.txt']) {
      expect(await read(path)).toMatchObject({ ok: false, error: { code: 'outside_scope' } });
    }
  });

  it('enforces cwdRoots and fail-closed allowSecrets: false on remote workspace queries #SI-10', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'aio-exec-ws-'));
    dirs.push(dir);
    const repo = join(dir, 'repo');
    mkdirSync(repo, { recursive: true });
    writeFileSync(join(repo, '.env'), 'SECRET_KEY=never-remote\n');
    writeFileSync(join(repo, 'hello.ts'), 'export const hi = 1;\n');

    const execCfg = {
      machine: 'm-test',
      defaultCwd: repo,
      cwdRoots: [repo],
      instances: new Map(),
      stateDir: join(dir, 'exec-state'),
    } as unknown as ExecutorConfig;

    const qHello = await answerQuery({ t: 'q', qid: 'q0', op: 'workspace.fs.read', args: { cwd: repo, path: 'hello.ts' } }, execCfg);
    expect(qHello.ok).toBe(true);
    if (qHello.ok) expect(qHello.value).toMatchObject({ kind: 'text', content: 'export const hi = 1;' });

    const qEnv = await answerQuery({ t: 'q', qid: 'q1', op: 'workspace.fs.read', args: { cwd: repo, path: '.env' } }, execCfg);
    expect(qEnv.ok).toBe(true);
    if (qEnv.ok) expect(qEnv.value).toMatchObject({ kind: 'secret', secret: true });

    const qOutsideRoot = await answerQuery({ t: 'q', qid: 'q2', op: 'workspace.fs.list', args: { cwd: dir } }, execCfg);
    expect(qOutsideRoot.ok).toBe(false);
    if (!qOutsideRoot.ok) expect(qOutsideRoot.error.code).toBe('cwd_refused');
  });
});
