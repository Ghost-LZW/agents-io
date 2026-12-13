import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it } from 'vitest';
import { WorkspaceCheckpoints } from '../src/workspace-checkpoint.js';

let dir: string;
afterEach(() => { if (dir) rmSync(dir, { recursive: true, force: true }); });
function fixture() {
  dir = mkdtempSync(join(tmpdir(), 'aio-checkpoint-'));
  const base = join(dir, 'checkout'), cwd = join(base, 'project'), state = join(dir, 'state');
  mkdirSync(cwd, { recursive: true });
  mkdirSync(state);
  const git = (...args: string[]) => execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'commit.gpgSign=false',
    '-c', 'user.name=test', '-c', 'user.email=test@example.invalid', ...args], { cwd: base, encoding: 'utf8' });
  const put = (file: string, text: string | Buffer) => writeFileSync(join(cwd, file), text);
  const get = (file: string) => readFileSync(join(cwd, file), 'utf8');
  git('init', '-q');
  put('a', 'aaa'); put('b', 'bbb'); put('d', 'old'); put('../outside', 'untouched');
  put('.gitignore', 'logs/\n');
  git('add', '.'); git('commit', '-qm', 'base');
  const store = new WorkspaceCheckpoints(state, 'host');
  const preview = (...turns: string[]) => store.query(cwd, { action: 'preview', turns });
  return { store, cwd, state, put, get, git, preview };
}

it('restores only selected paths across commits and turns, preserving the live index and preexisting user work', async () => {
  const { cwd, state, store, git, put, get, preview } = fixture();
  put('a', 'staged');
  git('add', 'project/a');
  put('a', 'personal');
  put('notes', 'untracked');
  put('.env', 'excluded');
  chmodSync(join(cwd, 'notes'), 0o700);
  await store.begin(cwd, 't1');
  put('a', 'step1'); put('.env', 'ignored'); put('notes', Buffer.from([4, 3, 2, 1]));
  put('新增 file', 'new'); put('../outside', 'should stay');
  renameSync(join(cwd, 'b'), join(cwd, 'renamed'));
  git('add', '-A', 'project');
  git('commit', '-qm', 'step1');
  void store.finish('t1');
  await store.begin(cwd, 't2');
  put('a', 'step2'); unlinkSync(join(cwd, 'd'));
  put('more', 'leave this file');
  await store.finish('t2');
  const turns = ['t1', 't2'];
  const plan = await preview(...turns);
  expect(plan).toMatchObject({ captured: 2, missing: 0 });
  expect(plan.files.map(f => f.path).sort()).toEqual(['a', 'b', 'd', 'more', 'notes', 'renamed', '新增 file'].sort());
  expect(JSON.stringify(plan)).not.toMatch(/personal|excluded|step1|\.env|outside/);
  const files = plan.files.map(f => f.path).filter(p => p !== 'more');
  const request = { turns, action: 'restore' as const, files, preview: plan.preview, opId: 'op' };
  const head = git('rev-parse', 'HEAD'), index = git('ls-files', '-s');
  const answer = await store.query(cwd, request);
  expect(answer.applied).toEqual(files);
  expect(await store.query(cwd, request)).toEqual(answer);
  expect([get('a'), get('b'), get('d'), get('notes')]).toEqual(['personal', 'bbb', 'old', 'untracked']);
  expect([get('.env'), get('../outside'), get('more')]).toEqual(['ignored', 'should stay', 'leave this file']);
  expect(lstatSync(join(cwd, 'notes')).mode & 0o777).toBe(0o700);
  expect(existsSync(join(cwd, '新增 file'))).toBe(false);
  expect(git('rev-parse', 'HEAD')).toBe(head);
  expect(git('ls-files', '-s')).toBe(index);
  put('b', 'manual after restore');
  const restarted = new WorkspaceCheckpoints(state, 'host');
  expect((await restarted.query(cwd, { turns, action: 'preview' })).undoId).toBe(answer.undoId);
  const undo = { turns: ['t1'], action: 'undo' as const, undoId: answer.undoId };
  const reverted = await restarted.query(cwd, undo);
  expect(reverted.applied).toEqual(files.filter(p => p !== 'b'));
  expect(get('a')).toBe('step2');
  expect(get('b')).toBe('manual after restore');
  expect(get('新增 file')).toBe('new');
  expect(await restarted.query(cwd, undo)).toEqual(reverted);
});

it('invalidates a stale selection, handles another turn between ours, and rejects paths outside the preview', async () => {
  const { cwd, state, store, put, get, preview } = fixture();
  await store.begin(cwd, 't1'); put('a', 'step1'); put('d', 'step1'); await store.finish('t1');
  put('a', 'manual');
  await store.begin(cwd, 't2'); put('a', 'step2'); put('b', 'step2'); await store.finish('t2');
  const turns = ['t1', 't2'];
  const plan = await preview(...turns);
  expect(plan.files.find(f => f.path === 'a')?.conflict).toBe('changed');
  const req = { turns, action: 'restore' as const, files: ['b', 'd'], preview: plan.preview, opId: 'op' };
  for (const file of ['../outside', '.git/config', 'a', 'unknown']) {
    expect((await store.query(cwd, { ...req, files: [file] })).stale).toBe(true);
  }
  put('d', 'newer');
  expect((await store.query(cwd, req)).stale).toBe(true);
  expect(get('d')).toBe('newer');
  expect(get('b')).toBe('step2');
  expect((await new WorkspaceCheckpoints(state, 'other').query(cwd, { turns, action: 'preview' })).missing).toBe(2);
  expect((await preview('missing')).missing).toBe(1);
});

it('protects symlink replacements and marks overlapping sessions', async () => {
  const { cwd, store, put, get, preview } = fixture();
  mkdirSync(join(cwd, 'nested'));
  put('nested/path', 'before');
  await store.begin(cwd, 't1');
  put('nested/path', 'after');
  await store.finish('t1');
  const old = await preview('t1');
  renameSync(join(cwd, 'nested'), join(cwd, '../other'));
  symlinkSync(join(cwd, '../other'), join(cwd, 'nested'));
  const result = await store.query(cwd, { turns: ['t1'], action: 'restore', preview: old.preview, files: ['nested/path'], opId: 'op' });
  expect(result.stale).toBe(true);
  expect(get('../other/path')).toBe('after');
  await store.begin(cwd, 'a');
  await store.begin(cwd, 'b');
  put('a', 'both');
  await Promise.all([store.finish('a'), store.finish('b')]);
  expect((await preview('a')).files.find(f => f.path === 'a')?.conflict).toBe('overlap');
  expect((await preview('b')).files.find(f => f.path === 'a')?.conflict).toBe('overlap');
});

it('does not remove files that were ignored or hidden by the Git index before a commit', async () => {
  const { cwd, store, put, git, preview } = fixture();
  mkdirSync(join(cwd, 'logs'));
  put('logs/saved', 'private');
  git('update-index', '--assume-unchanged', 'project/a');
  put('a', 'start');
  await store.begin(cwd, 't');
  put('a', 'later');
  git('update-index', '--no-assume-unchanged', 'project/a');
  git('add', '-f', 'project/logs/saved', 'project/a');
  git('commit', '-qm', 'hidden');
  await store.finish('t');
  expect(await preview('t')).toMatchObject({ files: [], skipped: 2, captured: 1 });
});

it('preserves private tracked modes, skips changed conversion rules, and makes active writes visible', async () => {
  const { cwd, store, put, git, preview } = fixture();
  put('.gitattributes', 'a eol=crlf\n');
  git('add', 'project/.gitattributes');
  git('commit', '-qm', 'config');
  chmodSync(join(cwd, 'b'), 0o600);
  await store.begin(cwd, 'old');
  unlinkSync(join(cwd, 'b'));
  unlinkSync(join(cwd, '.gitattributes'));
  put('a', 'later');
  git('add', 'project'); git('commit', '-qm', 'update');
  await store.finish('old');
  const plan = await preview('old');
  expect(plan.files.some(f => f.path === 'a')).toBe(false);
  expect(plan.skipped).toBeGreaterThan(0);
  const request = { turns: ['old'], action: 'restore' as const, preview: plan.preview, files: ['b'], opId: 'p' };
  await store.begin(cwd, 'current');
  expect((await preview('old')).busy).toBe(true);
  expect((await store.query(cwd, request)).busy).toBe(true);
  await store.finish('current', true);
  const answer = await store.query(cwd, request);
  expect(answer.applied).toEqual(['b']);
  expect(lstatSync(join(cwd, 'b')).mode & 0o777).toBe(0o600);
  await store.begin(cwd, 'active');
  expect((await store.query(cwd, { turns: ['old'], action: 'undo', undoId: answer.undoId })).busy).toBe(true);
  await store.finish('active', true);
});
