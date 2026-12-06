import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { answerQuery, type ExecutorConfig } from '../src/query.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('executor workspace.* queries (#SI-10)', () => {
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
