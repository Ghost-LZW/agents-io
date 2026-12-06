import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ClientFrame,
  SessionFsFindAnswer,
  SessionFsListAnswer,
  SessionFsReadAnswer,
  SessionGitDiffAnswer,
  SessionGitStatusAnswer,
  WORKSPACE_LIMITS,
  check,
  sanitizeFsFindAnswer,
  sanitizeFsListAnswer,
  sanitizeFsReadAnswer,
  sanitizeGitDiffAnswer,
  sanitizeGitStatusAnswer,
  type KernelContext,
  type ModuleManifest,
  type Origin,
} from '@agents-io/protocol';
import { LocalClient, ModuleRegistry } from '@agents-io/kernel';
import { FakeChannel, FakeHarness } from '@agents-io/testkit';
import { builtinModules } from '../src/bundle.js';
import {
  formatFsEntriesLines,
  formatFsReadLines,
  formatGitDiffLines,
  formatGitStatusLines,
  main as cliMain,
} from '../src/cli.js';
import { Gateway, InstanceHarness, resolveConfig } from '../src/defaults.js';
import { CLAUDE_CODE_DECLARES } from './declares.js';
import { cleanups, until } from './helpers.js';

function tmp(prefix = 'aio-workspace-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'Test Author',
      GIT_AUTHOR_EMAIL: 'test@example.com',
      GIT_COMMITTER_NAME: 'Test Author',
      GIT_COMMITTER_EMAIL: 'test@example.com',
      GIT_CONFIG_NOSYSTEM: '1',
    },
  });
}

function captureCli() {
  const out: string[] = [];
  const err: string[] = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (...a: unknown[]) => out.push(a.map(String).join(' '));
  console.error = (...a: unknown[]) => err.push(a.map(String).join(' '));
  return {
    out,
    err,
    restore() {
      console.log = origLog;
      console.error = origErr;
    },
  };
}

async function startDaemon(opts: {
  dir?: string;
  cwd?: string;
  raw?: Record<string, unknown>;
  harness?: FakeHarness;
  moduleRegistry?: ModuleRegistry;
} = {}) {
  const dir = opts.dir ?? tmp();
  const cwd = opts.cwd ?? join(dir, 'repo');
  mkdirSync(cwd, { recursive: true });
  const registry = opts.moduleRegistry ?? builtinModules;
  const base = resolveConfig(
    {
      policy: { owners: ['fake:alice'] },
      local: { principal: 'fake:alice' },
      dataDir: dir,
      agents: { helper: { harness: 'cc', cwd } },
      harnesses: { cc: { use: 'claude-code', run: { model: 'demo-sonnet' } } },
      defaultAgent: 'helper',
      topicTitles: { enabled: false },
      ...opts.raw,
    },
    { env: {}, baseDir: dir, cwd, moduleRegistry: registry },
  );
  const config = { ...base, socketPath: join(dir, 'run', 'aio.sock') };
  const chat = new FakeChannel('fake');
  const h = Object.assign(opts.harness ?? new FakeHarness(), CLAUDE_CODE_DECLARES);
  const gw = await Gateway.start({
    config,
    buildHarness: (inst) => new InstanceHarness(inst, h),
    channels: [{ adapter: chat }],
    moduleRegistry: registry,
    logger: () => {},
  });
  let stopped = false;
  const stop = async () => {
    if (!stopped) await gw.stop();
    stopped = true;
  };
  cleanups.push(stop);
  const client = await LocalClient.connect(config.socketPath);
  cleanups.push(() => client.close());
  return { dir, cwd, config, gw, chat, client, stop };
}

describe('session.git.* and session.fs.* (#SI-10)', () => {
  it('validates schemas and remote sanitizers (scope, fail-closed secrets, binary/oversized, bounds, host-clip cursor) #SI-10', () => {
    expect(check(ClientFrame, { v: 1, type: 'session.git.status', id: '1', sessionKey: 's:1', limit: 20 })).toBe(true);
    expect(check(ClientFrame, { v: 1, type: 'session.git.diff', id: '2', sessionKey: 's:1', path: 'src/a.ts', scope: 'staged' })).toBe(true);
    expect(check(ClientFrame, { v: 1, type: 'session.fs.list', id: '3', sessionKey: 's:1', path: 'src', includeIgnored: false })).toBe(true);
    expect(check(ClientFrame, { v: 1, type: 'session.fs.read', id: '4', sessionKey: 's:1', path: 'src/a.ts', startLine: 1, maxLines: 50 })).toBe(true);
    expect(check(ClientFrame, { v: 1, type: 'session.fs.find', id: '5', sessionKey: 's:1', glob: '**/*.ts', maxDepth: 4 })).toBe(true);

    // sanitizeGitStatusAnswer drops outside paths, enforces caller limit, drops cursor on host clip, recomputes changed/secret.
    const gs = sanitizeGitStatusAnswer(
      {
        isGit: true,
        branch: 'main',
        head: 'abc1234',
        entries: [
          { path: '/etc/passwd', index: ' ', worktree: 'M', status: 'modified', changed: false },
          { path: '../escape.ts', index: ' ', worktree: 'M', status: 'modified', changed: false },
          { path: '.env', index: '?', worktree: '?', status: 'untracked', changed: true },
          { path: 'src/a.ts', index: 'M', worktree: ' ', status: 'modified', changed: false },
          { path: 'src/b.ts', index: 'M', worktree: ' ', status: 'modified', changed: false },
        ],
        total: 5,
        truncated: true,
        nextCursor: '3',
      },
      { cwd: '/work/repo', limit: 2, changedPaths: new Set(['src/a.ts']) },
    );
    expect(check(SessionGitStatusAnswer, gs)).toBe(true);
    expect(gs.isGit).toBe(true);
    if (gs.isGit) {
      expect(gs.entries.map((e) => e.path)).toEqual(['.env', 'src/a.ts']);
      expect(gs.entries[0]!.secret).toBe(true);
      expect(gs.entries[0]!.changed).toBe(false);
      expect(gs.entries[1]!.changed).toBe(true);
      expect(gs.truncated).toBe(true);
      expect(gs.nextCursor).toBeUndefined();
    }

    // sanitizeGitDiffAnswer fail-closes secrets, strips binary hunks, clamps lines, drops cursor on clip.
    const gdSecret = sanitizeGitDiffAnswer(
      {
        isGit: true,
        path: '.env',
        scope: 'head',
        status: 'modified',
        hunks: [{ oldStart: 1, oldLines: 0, newStart: 1, newLines: 1, lines: [{ kind: 'add', text: 'SECRET=1', newLine: 1 }] }],
        truncated: false,
      },
      { path: '.env', scope: 'head', cwd: '/work/repo', allowSecrets: false },
    );
    expect(check(SessionGitDiffAnswer, gdSecret)).toBe(true);
    if (gdSecret.isGit) {
      expect(gdSecret.secret).toBe(true);
      expect(gdSecret.redacted).toBe('secret');
      expect(gdSecret.hunks).toEqual([]);
    }

    const gdClip = sanitizeGitDiffAnswer(
      {
        isGit: true,
        path: 'src/a.ts',
        scope: 'unstaged',
        status: 'modified',
        hunks: [
          {
            oldStart: 1,
            oldLines: 0,
            newStart: 1,
            newLines: 5,
            lines: Array.from({ length: 5 }, (_, i) => ({ kind: 'add', text: `L${i}`, newLine: i + 1 })),
          },
        ],
        truncated: true,
        nextCursor: 'f:0:h:0:l:5',
      },
      { path: 'src/a.ts', scope: 'unstaged', cwd: '/work/repo', maxLines: 2 },
    );
    expect(check(SessionGitDiffAnswer, gdClip)).toBe(true);
    if (gdClip.isGit) {
      expect(gdClip.hunks[0]!.lines).toHaveLength(2);
      expect(gdClip.truncated).toBe(true);
      expect(gdClip.nextCursor).toBeUndefined();
    }

    // sanitizeFsListAnswer & sanitizeFsFindAnswer drop outside entries and enforce limit.
    const fl = sanitizeFsListAnswer(
      {
        path: '.',
        entries: [
          { name: 'bad', path: '../../etc/passwd', kind: 'file', ignored: false, changed: false },
          { name: '.env', path: '.env', kind: 'file', size: 12, mtimeMs: 100, ignored: false, changed: true },
          { name: 'a.ts', path: 'a.ts', kind: 'file', size: 20, mtimeMs: 100, ignored: false, changed: false },
        ],
        truncated: false,
      },
      { path: '.', cwd: '/work/repo', limit: 1, changedPaths: new Set(['a.ts']) },
    );
    expect(check(SessionFsListAnswer, fl)).toBe(true);
    expect(fl.entries.map((e) => e.path)).toEqual(['.env']);
    expect(fl.entries[0]!.secret).toBe(true);
    expect(fl.entries[0]!.changed).toBe(false);
    expect(fl.truncated).toBe(true);

    // sanitizeFsReadAnswer fail-closes secrets, binary, oversized, and clamps lines.
    const frSecret = sanitizeFsReadAnswer(
      { path: '.env', kind: 'text', size: 20, mtimeMs: 1, startLine: 1, endLine: 1, content: 'TOKEN=abc', truncated: false },
      { path: '.env', cwd: '/work/repo', allowSecrets: false },
    );
    expect(check(SessionFsReadAnswer, frSecret)).toBe(true);
    expect(frSecret).toEqual({ path: '.env', kind: 'secret', size: 20, mtimeMs: 1, secret: true });

    const frOver = sanitizeFsReadAnswer(
      { path: 'big.txt', kind: 'text', size: WORKSPACE_LIMITS.maxTextFileBytes + 1, mtimeMs: 1, startLine: 1, endLine: 1, content: 'oops', truncated: false },
      { path: 'big.txt', cwd: '/work/repo' },
    );
    expect(check(SessionFsReadAnswer, frOver)).toBe(true);
    expect(frOver.kind).toBe('oversized');

    const frClip = sanitizeFsReadAnswer(
      { path: 'a.ts', kind: 'text', size: 50, mtimeMs: 1, startLine: 10, endLine: 14, content: 'a\nb\nc\nd\ne', truncated: false },
      { path: 'a.ts', cwd: '/work/repo', maxLines: 2 },
    );
    expect(check(SessionFsReadAnswer, frClip)).toBe(true);
    expect(frClip).toMatchObject({ kind: 'text', startLine: 10, endLine: 11, content: 'a\nb', truncated: true, nextStartLine: 12 });

    const ff = sanitizeFsFindAnswer(
      { path: '.', entries: [{ name: 'x.ts', path: 'src/x.ts', kind: 'file', ignored: false, changed: false }], truncated: false },
      { path: '.', cwd: '/work/repo', changedPaths: new Set(['src/x.ts']) },
    );
    expect(check(SessionFsFindAnswer, ff)).toBe(true);
    expect(ff.entries[0]!.changed).toBe(true);

    // Fail-closed remote sanitizers against path spoofing, out-of-scope content, fake extraDirs, ANSI cursors, and NaN bounds.
    const spoofRead = sanitizeFsReadAnswer(
      { path: 'safe.txt', kind: 'text', size: 20, mtimeMs: 1, startLine: 1, endLine: 1, content: 'SECRET=1', truncated: false },
      { path: '.env', cwd: '/work/repo', allowSecrets: false },
    );
    expect(spoofRead).toMatchObject({ kind: 'secret', secret: true });

    const escapeRead = sanitizeFsReadAnswer(
      { path: '/etc/passwd', kind: 'text', size: 20, mtimeMs: 1, startLine: 1, endLine: 1, content: 'root:x:0:0', truncated: false },
      { path: 'app.ts', cwd: '/work/repo', allowSecrets: false },
    );
    expect(escapeRead).toMatchObject({ kind: 'text', content: '', endLine: 0 });

    const spoofDiff = sanitizeGitDiffAnswer(
      {
        isGit: true,
        path: 'safe.txt',
        fromPath: '../other/.env',
        scope: 'head',
        status: 'renamed',
        hunks: [{ oldStart: 1, oldLines: 0, newStart: 1, newLines: 1, lines: [{ kind: 'add', text: 'LEAK=1', newLine: 1 }] }],
        truncated: false,
      },
      { path: 'safe.txt', scope: 'head', cwd: '/work/repo', allowSecrets: false },
    );
    expect(spoofDiff).toMatchObject({ isGit: true, secret: true, redacted: 'secret', hunks: [] });

    const escapeDiff = sanitizeGitDiffAnswer(
      {
        isGit: true,
        path: '/etc/passwd',
        scope: 'head',
        status: 'modified',
        hunks: [{ oldStart: 1, oldLines: 0, newStart: 1, newLines: 1, lines: [{ kind: 'add', text: 'root:x', newLine: 1 }] }],
        truncated: false,
      },
      { path: 'app.ts', scope: 'head', cwd: '/work/repo', allowSecrets: false },
    );
    expect(escapeDiff).toMatchObject({ isGit: true, status: 'clean', hunks: [] });

    const fakeExtra = sanitizeFsListAnswer(
      { path: '.', extraDirs: ['/etc'], entries: [], truncated: true, nextCursor: '\x1b]52;evil' },
      { path: '.', cwd: '/work/repo', limit: Number.NaN },
    );
    expect(fakeExtra.extraDirs).toBeUndefined();
    expect(fakeExtra.nextCursor).toBeUndefined();

    const badAnsiStatus = sanitizeGitStatusAnswer(
      {
        isGit: true,
        head: '\x1b[2Jevil',
        entries: [{ path: 'src/a.ts', index: '\x1b[', worktree: 'M', status: 'modified', changed: false }],
        total: 1,
        truncated: true,
        nextCursor: '\x1b[31m',
      },
      { cwd: '/work/repo', limit: Number.NaN },
    );
    expect(badAnsiStatus.isGit).toBe(true);
    if (badAnsiStatus.isGit) {
      expect(badAnsiStatus.head).toBeUndefined();
      expect(badAnsiStatus.entries[0]!.index).toBe('.');
      expect(badAnsiStatus.nextCursor).toBeUndefined();
    }
  });

  it('serves git status/diff (unborn HEAD, staged/unstaged/head, rename, delete, untracked, binary, oversized, pagination, non-git) #SI-10', async () => {
    const dir = tmp();
    const repo = join(dir, 'repo');
    const nonGit = join(dir, 'plain');
    mkdirSync(repo, { recursive: true });
    mkdirSync(nonGit, { recursive: true });
    writeFileSync(join(nonGit, 'hello.txt'), 'plain dir\n');

    git(repo, 'init', '-b', 'main');
    writeFileSync(join(repo, 'staged-new.txt'), 'first\nsecond\n');
    writeFileSync(join(repo, 'untracked-init.txt'), 'u1\n');
    git(repo, 'add', 'staged-new.txt');

    const { gw, client, config } = await startDaemon({
      dir,
      cwd: repo,
      raw: {
        agents: {
          helper: { harness: 'cc', cwd: repo },
          plain: { harness: 'cc', cwd: nonGit },
        },
      },
    });

    const features = await client.features();
    expect(features).toContain('session.git');
    expect(features).toContain('session.fs');

    // Create a session in the git repo and one in the non-git dir.
    const createdGit = await client.createSession({ opId: 'op-git-1', agent: 'helper' });
    const gitKey = createdGit.sessionKey;
    const createdPlain = await client.createSession({ opId: 'op-plain-1', agent: 'plain' });
    const plainKey = createdPlain.sessionKey;

    // 1) Non-git directory returns honest isGit: false.
    const nonGitStatus = await client.sessionGitStatus({ sessionKey: plainKey });
    expect(check(SessionGitStatusAnswer, nonGitStatus)).toBe(true);
    expect(nonGitStatus).toEqual({ isGit: false, reason: 'not_a_git_repo' });
    const nonGitDiff = await client.sessionGitDiff({ sessionKey: plainKey, path: 'hello.txt' });
    expect(check(SessionGitDiffAnswer, nonGitDiff)).toBe(true);
    expect(nonGitDiff).toEqual({ isGit: false, reason: 'not_a_git_repo' });

    // 2) Unborn HEAD: staged file shows as added against empty tree, untracked shows as untracked.
    const unbornStatus = await client.sessionGitStatus({ sessionKey: gitKey });
    expect(unbornStatus.isGit).toBe(true);
    if (unbornStatus.isGit) {
      expect(unbornStatus.head).toBeUndefined();
      expect(unbornStatus.entries.map((e) => [e.path, e.status])).toEqual([
        ['staged-new.txt', 'added'],
        ['untracked-init.txt', 'untracked'],
      ]);
    }
    const unbornDiff = await client.sessionGitDiff({ sessionKey: gitKey, path: 'staged-new.txt', scope: 'head' });
    expect(unbornDiff.isGit).toBe(true);
    if (unbornDiff.isGit) {
      expect(unbornDiff.status).toBe('added');
      expect(unbornDiff.added).toBe(2);
      expect(unbornDiff.hunks[0]!.lines[0]).toEqual({ kind: 'add', text: 'first', newLine: 1 });
    }

    // 3) Make an initial commit, then test modified (staged vs unstaged vs head), rename, delete, untracked text/binary/oversized, tracked binary, clean.
    writeFileSync(join(repo, '.gitignore'), 'ignored.log\n');
    writeFileSync(join(repo, 'app.ts'), 'line1\nline2\nline3\nline4\nline5\n');
    writeFileSync(join(repo, 'old-name.ts'), 'export const moved = 1;\nexport const same = 2;\n');
    writeFileSync(join(repo, 'gone.ts'), 'bye\n');
    writeFileSync(join(repo, 'clean.ts'), 'untouched\n');
    writeFileSync(join(repo, 'img.bin'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01, 0x02]));
    git(repo, 'add', '.');
    git(repo, 'commit', '-m', 'init');

    // Stage a change to app.ts, then modify it further in worktree.
    writeFileSync(join(repo, 'app.ts'), 'line1\nSTAGED\nline3\nline4\nline5\n');
    git(repo, 'add', 'app.ts');
    writeFileSync(join(repo, 'app.ts'), 'line1\nSTAGED\nline3\nUNSTAGED\nline5\n');

    // Rename old-name.ts -> new-name.ts (staged).
    git(repo, 'mv', 'old-name.ts', 'new-name.ts');

    // Delete gone.ts (unstaged).
    rmSync(join(repo, 'gone.ts'));

    // Modify tracked binary.
    writeFileSync(join(repo, 'img.bin'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff, 0xfe]));

    // Untracked text, untracked binary, untracked oversized (>4 MiB), ignored file.
    writeFileSync(join(repo, 'notes.md'), 'alpha\nbeta\ngamma\ndelta\n');
    writeFileSync(join(repo, 'raw.dat'), Buffer.from([0x00, 0x01, 0x02, 0x03]));
    writeFileSync(join(repo, 'huge.txt'), 'a'.repeat(WORKSPACE_LIMITS.maxTextFileBytes + 64));
    writeFileSync(join(repo, 'ignored.log'), 'ignore me\n');

    // Mark app.ts as changed in session so `changed: true` badge is exercised.
    gw.hub.append(gitKey, {
      ts: Date.now(),
      turnId: 't_1',
      level: 'detail',
      audience: 'commentary',
      durability: 'durable',
      body: {
        t: 'item.completed',
        item: {
          itemId: 'i_1',
          type: 'file_change',
          title: 'Edit app.ts',
          status: 'completed',
          detail: { kind: 'file', files: [{ path: join(repo, 'app.ts'), op: 'edit', added: 1, removed: 1 }] },
        },
      },
    });

    // Status pagination.
    const stPage1 = await client.sessionGitStatus({ sessionKey: gitKey, limit: 3 });
    expect(check(SessionGitStatusAnswer, stPage1)).toBe(true);
    expect(stPage1.isGit).toBe(true);
    if (stPage1.isGit) {
      expect(stPage1.branch).toBe('main');
      expect(stPage1.head).toMatch(/^[0-9a-f]{40}$/);
      expect(stPage1.entries).toHaveLength(3);
      expect(stPage1.truncated).toBe(true);
      expect(stPage1.nextCursor).toBe('o:3');
      const stPage2 = await client.sessionGitStatus({ sessionKey: gitKey, limit: 20, cursor: stPage1.nextCursor });
      expect(stPage2.isGit).toBe(true);
      if (stPage2.isGit) {
        const all = [...stPage1.entries, ...stPage2.entries];
        expect(all.length).toBe(stPage1.total);
        expect(all.find((e) => e.path === 'ignored.log')).toBeUndefined();
        expect(all.find((e) => e.path === 'app.ts')?.changed).toBe(true);
        expect(all.find((e) => e.path === 'new-name.ts')).toMatchObject({ status: 'renamed', fromPath: 'old-name.ts' });
        expect(all.find((e) => e.path === 'gone.ts')?.status).toBe('deleted');
      }
    }

    // Staged vs unstaged vs head diff for app.ts.
    const dStaged = await client.sessionGitDiff({ sessionKey: gitKey, path: 'app.ts', scope: 'staged' });
    const dUnstaged = await client.sessionGitDiff({ sessionKey: gitKey, path: 'app.ts', scope: 'unstaged' });
    const dHead = await client.sessionGitDiff({ sessionKey: gitKey, path: 'app.ts', scope: 'head' });
    expect(dStaged.isGit && dStaged.hunks.some((h) => h.lines.some((l) => l.text === 'STAGED'))).toBe(true);
    expect(dStaged.isGit && dStaged.hunks.some((h) => h.lines.some((l) => l.text === 'UNSTAGED'))).toBe(false);
    expect(dUnstaged.isGit && dUnstaged.hunks.some((h) => h.lines.some((l) => l.text === 'UNSTAGED'))).toBe(true);
    expect(dHead.isGit && dHead.hunks.some((h) => h.lines.some((l) => l.text === 'STAGED'))).toBe(true);
    expect(dHead.isGit && dHead.hunks.some((h) => h.lines.some((l) => l.text === 'UNSTAGED'))).toBe(true);

    // Rename diff.
    const dRen = await client.sessionGitDiff({ sessionKey: gitKey, path: 'new-name.ts', scope: 'head' });
    expect(dRen).toMatchObject({ isGit: true, path: 'new-name.ts', fromPath: 'old-name.ts', status: 'renamed' });

    // Deleted diff.
    const dDel = await client.sessionGitDiff({ sessionKey: gitKey, path: 'gone.ts', scope: 'head' });
    expect(dDel).toMatchObject({ isGit: true, path: 'gone.ts', status: 'deleted', removed: 1 });

    // Untracked text diff + cursor pagination.
    const dUnt1 = await client.sessionGitDiff({ sessionKey: gitKey, path: 'notes.md', maxLines: 2 });
    expect(dUnt1.isGit).toBe(true);
    if (dUnt1.isGit) {
      expect(dUnt1.status).toBe('untracked');
      expect(dUnt1.truncated).toBe(true);
      expect(dUnt1.hunks[0]!.lines).toHaveLength(2);
      const dUnt2 = await client.sessionGitDiff({ sessionKey: gitKey, path: 'notes.md', maxLines: 2, cursor: dUnt1.nextCursor });
      expect(dUnt2.isGit).toBe(true);
      if (dUnt2.isGit) {
        expect(dUnt2.truncated).toBe(false);
        expect(dUnt2.hunks[0]!.lines.map((l) => l.text)).toEqual(['gamma', 'delta']);
      }
    }

    // Untracked binary, tracked binary, untracked oversized, clean file.
    const dBinUnt = await client.sessionGitDiff({ sessionKey: gitKey, path: 'raw.dat' });
    expect(dBinUnt).toMatchObject({ isGit: true, status: 'untracked', binary: true, hunks: [] });

    const dBinTrk = await client.sessionGitDiff({ sessionKey: gitKey, path: 'img.bin' });
    expect(dBinTrk).toMatchObject({ isGit: true, binary: true, hunks: [] });

    const dOver = await client.sessionGitDiff({ sessionKey: gitKey, path: 'huge.txt' });
    expect(dOver).toMatchObject({ isGit: true, status: 'untracked', oversized: true, hunks: [] });

    const dClean = await client.sessionGitDiff({ sessionKey: gitKey, path: 'clean.ts' });
    expect(dClean).toMatchObject({ isGit: true, status: 'clean', hunks: [] });

    // CLI `aio git status`, `aio git diff`, `aio diff --git`, `aio diff --git-status`.
    const cap = captureCli();
    try {
      expect(await cliMain(['git', 'status', gitKey, '--json', '--socket', config.socketPath])).toBe(0);
      expect(JSON.parse(cap.out.join('\n')).isGit).toBe(true);

      cap.out.length = 0;
      expect(await cliMain(['git', 'diff', gitKey, 'app.ts', '--scope', 'staged', '--json', '--socket', config.socketPath])).toBe(0);
      expect(JSON.parse(cap.out.join('\n')).scope).toBe('staged');

      cap.out.length = 0;
      expect(await cliMain(['diff', gitKey, '--git', 'app.ts', '--json', '--socket', config.socketPath])).toBe(0);
      expect(JSON.parse(cap.out.join('\n')).path).toBe('app.ts');

      cap.out.length = 0;
      expect(await cliMain(['diff', gitKey, '--git-status', '--json', '--socket', config.socketPath])).toBe(0);
      expect(JSON.parse(cap.out.join('\n')).isGit).toBe(true);
    } finally {
      cap.restore();
    }

    expect(formatGitStatusLines(stPage1)[0]).toContain('branch=main');
    expect(formatGitDiffLines(dHead)[0]).toContain('app.ts');
  });

  it('serves fs.list, fs.read, fs.find with extraDirs, symlinks, gitignore, binary/oversized guards, and CLI #SI-10', async () => {
    const dir = tmp();
    const repo = join(dir, 'repo');
    const extraDir = join(dir, 'shared');
    const outsideDir = join(dir, 'outside');
    mkdirSync(join(repo, 'src', 'nested'), { recursive: true });
    mkdirSync(extraDir, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });

    git(repo, 'init', '-b', 'main');
    writeFileSync(join(repo, '.gitignore'), 'build/\n*.log\n');
    mkdirSync(join(repo, 'build'), { recursive: true });
    writeFileSync(join(repo, 'build', 'out.ts'), 'ignored\n');
    writeFileSync(join(repo, 'debug.log'), 'ignored log\n');
    writeFileSync(join(repo, 'src', 'index.ts'), 'l1\nl2\nl3\nl4\nl5\nl6\n');
    writeFileSync(join(repo, 'src', 'nested', 'deep.ts'), 'deep\n');
    writeFileSync(join(repo, 'src', 'photo.bin'), Buffer.from([0x00, 0x01, 0x02, 0x03]));
    writeFileSync(join(repo, 'src', 'giant.txt'), 'z'.repeat(WORKSPACE_LIMITS.maxTextFileBytes + 128));
    writeFileSync(join(repo, '.env'), 'LOCAL_SECRET=ok\n');
    writeFileSync(join(extraDir, 'lib.ts'), 'export const extra = true;\n');
    writeFileSync(join(outsideDir, 'secret.txt'), 'outside!\n');
    symlinkSync(join(outsideDir, 'secret.txt'), join(repo, 'escape-link.txt'));
    symlinkSync(outsideDir, join(repo, 'escape-dir'));

    const { gw, client, config } = await startDaemon({
      dir,
      cwd: repo,
      raw: {
        harnesses: { cc: { use: 'claude-code', additionalDirectories: [extraDir], run: { model: 'demo-sonnet' } } },
      },
    });
    const created = await client.createSession({ opId: 'op-fs-1', agent: 'helper' });
    const key = created.sessionKey;

    // Mark src/index.ts as changed in session so `src` dir and `src/index.ts` both show `changed: true`.
    gw.hub.append(key, {
      ts: Date.now(),
      turnId: 't_fs',
      level: 'detail',
      audience: 'commentary',
      durability: 'durable',
      body: {
        t: 'item.completed',
        item: {
          itemId: 'i_fs',
          type: 'file_change',
          title: 'Edit src/index.ts',
          status: 'completed',
          detail: { kind: 'file', files: [{ path: join(repo, 'src/index.ts'), op: 'edit', added: 1, removed: 0 }] },
        },
      },
    });

    // fs.list at root: dirs first, gitignored tagged `ignored: true` by default, escaping symlinks flagged, extraDirs advertised.
    const rootList = await client.sessionFsList({ sessionKey: key });
    expect(check(SessionFsListAnswer, rootList)).toBe(true);
    expect(rootList.extraDirs).toHaveLength(1);
    expect(rootList.entries.find((e) => e.name === 'build')?.ignored).toBe(true);
    expect(rootList.entries.find((e) => e.name === 'debug.log')?.ignored).toBe(true);
    const srcEntry = rootList.entries.find((e) => e.name === 'src');
    expect(srcEntry).toMatchObject({ kind: 'dir', changed: true });
    // Dirs come before files.
    const firstFileIdx = rootList.entries.findIndex((e) => e.kind === 'file');
    const srcIdx = rootList.entries.findIndex((e) => e.name === 'src');
    expect(srcIdx).toBeLessThan(firstFileIdx);
    expect(rootList.entries.find((e) => e.name === 'escape-link.txt')).toMatchObject({ kind: 'symlink', symlinkTargetOutside: true });
    expect(rootList.entries.find((e) => e.name === '.env')?.secret).toBe(true);

    // includeIgnored: false hides gitignored entries.
    const withoutIgn = await client.sessionFsList({ sessionKey: key, includeIgnored: false });
    expect(withoutIgn.entries.find((e) => e.name === 'build')).toBeUndefined();
    expect(withoutIgn.entries.find((e) => e.name === 'debug.log')).toBeUndefined();

    // Pagination on fs.list.
    const lp1 = await client.sessionFsList({ sessionKey: key, limit: 2 });
    expect(lp1.truncated).toBe(true);
    expect(lp1.entries).toHaveLength(2);
    const lp2 = await client.sessionFsList({ sessionKey: key, limit: 2, cursor: lp1.nextCursor });
    expect(lp2.entries[0]!.name).not.toBe(lp1.entries[0]!.name);

    // extraDirs browsing & reading work.
    const extraList = await client.sessionFsList({ sessionKey: key, path: extraDir });
    expect(extraList.entries.map((e) => e.name)).toEqual(['lib.ts']);
    const extraRead = await client.sessionFsRead({ sessionKey: key, path: join(extraDir, 'lib.ts') });
    expect(extraRead).toMatchObject({ kind: 'text', content: 'export const extra = true;' });

    // fs.read bounded line range, binary, oversized, local owner secret, directory refusal.
    const r1 = await client.sessionFsRead({ sessionKey: key, path: 'src/index.ts', startLine: 2, maxLines: 2 });
    expect(check(SessionFsReadAnswer, r1)).toBe(true);
    expect(r1).toMatchObject({ kind: 'text', startLine: 2, endLine: 3, content: 'l2\nl3', truncated: true, nextStartLine: 4 });
    const r2 = await client.sessionFsRead({ sessionKey: key, path: 'src/index.ts', startLine: 4, maxLines: 10 });
    expect(r2).toMatchObject({ kind: 'text', startLine: 4, endLine: 6, content: 'l4\nl5\nl6', truncated: false });

    const rBin = await client.sessionFsRead({ sessionKey: key, path: 'src/photo.bin' });
    expect(rBin.kind).toBe('binary');
    expect('content' in rBin).toBe(false);

    const rOver = await client.sessionFsRead({ sessionKey: key, path: 'src/giant.txt' });
    expect(rOver.kind).toBe('oversized');
    expect('content' in rOver).toBe(false);

    const rOwnerEnv = await client.sessionFsRead({ sessionKey: key, path: '.env' });
    expect(rOwnerEnv).toMatchObject({ kind: 'text', secret: true, content: 'LOCAL_SECRET=ok' });

    await expect(client.sessionFsRead({ sessionKey: key, path: 'src' })).rejects.toMatchObject({ code: 'not_a_file' });
    await expect(client.sessionFsRead({ sessionKey: key, path: 'no-such.ts' })).rejects.toMatchObject({ code: 'not_found' });

    // Scope escapes refused everywhere.
    await expect(client.sessionFsRead({ sessionKey: key, path: '../outside/secret.txt' })).rejects.toMatchObject({ code: 'outside_scope' });
    await expect(client.sessionFsRead({ sessionKey: key, path: 'escape-link.txt' })).rejects.toMatchObject({ code: 'outside_scope' });
    await expect(client.sessionFsList({ sessionKey: key, path: 'escape-dir' })).rejects.toMatchObject({ code: 'outside_scope' });
    await expect(client.sessionFsFind({ sessionKey: key, path: '../outside' })).rejects.toMatchObject({ code: 'outside_scope' });
    await expect(client.sessionGitDiff({ sessionKey: key, path: '../outside/secret.txt' })).rejects.toMatchObject({ code: 'outside_scope' });

    // fs.find by glob, query, maxDepth, gitignore, never follows escape-dir symlink.
    const fGlob = await client.sessionFsFind({ sessionKey: key, glob: '**/*.ts' });
    expect(check(SessionFsFindAnswer, fGlob)).toBe(true);
    expect(fGlob.entries.map((e) => e.path)).toEqual(['src/index.ts', 'src/nested/deep.ts']);
    expect(fGlob.entries[0]!.changed).toBe(true);
    expect(fGlob.entries.some((e) => e.path.includes('build'))).toBe(false);
    expect(fGlob.entries.some((e) => e.path.includes('outside'))).toBe(false);

    const fDepth = await client.sessionFsFind({ sessionKey: key, glob: '*.ts', maxDepth: 2 });
    expect(fDepth.entries.map((e) => e.path)).toEqual(['src/index.ts']);

    const fQuery = await client.sessionFsFind({ sessionKey: key, query: 'deep' });
    expect(fQuery.entries.map((e) => e.path)).toEqual(['src/nested/deep.ts']);

    const fIgn = await client.sessionFsFind({ sessionKey: key, glob: '**/*.ts', includeIgnored: true });
    expect(fIgn.entries.map((e) => e.path)).toContain('build/out.ts');

    // CLI `aio fs ls`, `aio fs read`, `aio fs find` + exit codes.
    const cap = captureCli();
    try {
      expect(await cliMain(['fs', 'ls', key, '--json', '--socket', config.socketPath])).toBe(0);
      expect(JSON.parse(cap.out.join('\n')).entries.length).toBeGreaterThan(0);

      cap.out.length = 0;
      expect(await cliMain(['fs', 'read', key, 'src/index.ts', '--start-line', '1', '--max-lines', '2', '--json', '--socket', config.socketPath])).toBe(0);
      expect(JSON.parse(cap.out.join('\n')).content).toBe('l1\nl2');

      cap.out.length = 0;
      expect(await cliMain(['fs', 'find', key, '--glob', '**/*.ts', '--json', '--socket', config.socketPath])).toBe(0);
      expect(JSON.parse(cap.out.join('\n')).entries.map((e: { path: string }) => e.path)).toEqual(['src/index.ts', 'src/nested/deep.ts']);

      expect(await cliMain(['fs', 'read', key, '../outside/secret.txt', '--socket', config.socketPath])).toBe(65);
    } finally {
      cap.restore();
    }

    expect(formatFsEntriesLines(rootList.entries, false).some((l) => l.includes('outside-link'))).toBe(true);
    expect(formatFsReadLines(rBin)[0]).toContain('binary');
    expect(formatFsReadLines(rOver)[0]).toContain('oversized');
  });

  it('enforces ACLs (backend key, outsider, non-owner secret redaction, ID-10 forged origin, U20 withholding) #SI-10 #ID-10 #DL-7', async () => {
    const dir = tmp();
    const repo = join(dir, 'repo');
    mkdirSync(repo, { recursive: true });
    git(repo, 'init', '-b', 'main');
    writeFileSync(join(repo, '.env'), 'API_TOKEN=supersecret\n');
    writeFileSync(join(repo, 'pub.ts'), 'export const ok = 1;\n');
    git(repo, 'add', 'pub.ts');
    git(repo, 'commit', '-m', 'init');
    writeFileSync(join(repo, 'pub.ts'), 'export const ok = 2;\n');

    let ctx!: KernelContext;
    const mod: ModuleManifest = {
      id: 'ws-acl-probe',
      kind: 'feature',
      setup: (k) => {
        ctx = k;
        return {};
      },
    };
    const registry = new ModuleRegistry([...builtinModules.modules, { manifest: mod, origin: 'module' as const }]);
    const { gw } = await startDaemon({ dir, cwd: repo, moduleRegistry: registry });

    const holderId = 'external:ws-acl-probe';
    const holderOrigin: Origin = { kind: 'peer', principal: { id: holderId, labels: ['external'] }, evidence: 'shared_secret', via: 'module:ws-acl-probe', adapter: 'ws-acl-probe' };
    const backendOrigin: Origin = { kind: 'peer', principal: { id: 'backend:demo', labels: [] }, evidence: 'device_only', via: 'host' };
    const outsiderOrigin: Origin = { kind: 'peer', principal: { id: 'external:other', labels: ['external'] }, evidence: 'device_only', via: 'ext' };
    const forgedOwner: Origin = { kind: 'human', principal: { id: 'fake:alice', labels: ['owner'] }, evidence: 'device_only', via: 'ws-acl-probe' };

    const created = await ctx.sessions.create({ opId: 'op-ws-acl-1', agent: 'helper' }, holderOrigin);
    expect(created.ok).toBe(true);
    const key = (created as { ok: true; value: { sessionKey: string } }).value.sessionKey;

    // Pending U20 checked turn touches pub.ts -> must NOT mark pub.ts `changed: true` for non-owner holder.
    const route = { channel: 'fake', account: 'default', conversation: 'c-ext' };
    gw.hub.append(key, { ts: 1000, turnId: 't_pend', level: 'primary', audience: 'status', durability: 'durable', body: { t: 'turn.started', turnId: 't_pend', owner: holderId, inputIds: [], replyRoute: route, checked: true } });
    gw.hub.append(key, {
      ts: 1010,
      turnId: 't_pend',
      level: 'detail',
      audience: 'commentary',
      durability: 'durable',
      body: { t: 'item.completed', item: { itemId: 'i_pend', type: 'file_change', title: 'Edit pub.ts', status: 'completed', detail: { kind: 'file', files: [{ path: join(repo, 'pub.ts'), op: 'edit', added: 1, removed: 1 }] } } },
    });

    // Backend key -> forbidden (backend_key); outsider -> forbidden (not_holder).
    expect(await ctx.sessions.gitStatus!({ sessionKey: key }, backendOrigin)).toMatchObject({ ok: false, code: 'forbidden', detail: { reason: 'backend_key' } });
    expect(await ctx.sessions.fsRead!({ sessionKey: key, path: 'pub.ts' }, outsiderOrigin)).toMatchObject({ ok: false, code: 'forbidden', detail: { reason: 'not_holder' } });

    // Non-owner sole holder gets secret blocked (zero bytes/hunks) for .env in fs.read and git.diff, and does NOT see withheld `changed: true`.
    const envRead = await ctx.sessions.fsRead!({ sessionKey: key, path: '.env' }, holderOrigin);
    expect(envRead).toMatchObject({ ok: true, value: { kind: 'secret', secret: true } });
    if (envRead.ok) expect('content' in envRead.value).toBe(false);

    const envDiff = await ctx.sessions.gitDiff!({ sessionKey: key, path: '.env' }, holderOrigin);
    expect(envDiff).toMatchObject({ ok: true, value: { isGit: true, secret: true, redacted: 'secret', hunks: [] } });

    // Pathspec magic (:(literal).env, .en*) and directory paths MUST NOT bypass secret redaction.
    mkdirSync(join(repo, 'cfg'), { recursive: true });
    writeFileSync(join(repo, 'cfg', '.env'), 'NESTED_SECRET=1\n');
    git(repo, 'add', 'cfg/.env');
    const magic1 = await ctx.sessions.gitDiff!({ sessionKey: key, path: ':(literal).env' }, holderOrigin);
    expect(magic1).toMatchObject({ ok: true, value: { isGit: true, status: 'clean', hunks: [] } });
    const magic2 = await ctx.sessions.gitDiff!({ sessionKey: key, path: '.en*' }, holderOrigin);
    expect(magic2).toMatchObject({ ok: true, value: { isGit: true, status: 'clean', hunks: [] } });
    const dirDiff = await ctx.sessions.gitDiff!({ sessionKey: key, path: 'cfg' }, holderOrigin);
    expect(dirDiff).toMatchObject({ ok: false, code: 'not_a_file' });

    // Dangling symlink intermediate component must fail closed with outside_scope.
    symlinkSync(join(dir, 'nonexistent-outside-target'), join(repo, 'dangling-dir'));
    const dang = await ctx.sessions.fsRead!({ sessionKey: key, path: 'dangling-dir/foo.txt' }, holderOrigin);
    expect(dang).toMatchObject({ ok: false, code: 'outside_scope' });

    // ReDoS-resistance: pathological glob pattern against a long filename completes fast (<250ms).
    writeFileSync(join(repo, `${'a'.repeat(40)}.txt`), 'x\n');
    const t0 = Date.now();
    const redos = await ctx.sessions.fsFind!({ sessionKey: key, glob: `${'*a'.repeat(25)}b` }, holderOrigin);
    expect(redos.ok).toBe(true);
    expect(Date.now() - t0).toBeLessThan(250);

    // CLI mutually exclusive flags & validate-before-connect.
    await expect(cliMain(['diff', key, '--git-status', '--git', 'pub.ts'])).rejects.toThrow(/cannot be combined/);
    await expect(cliMain(['fs', 'bogus', key, '--socket', '/nonexistent/aio.sock'])).rejects.toThrow(/usage: aio fs/);

    const holderSt = await ctx.sessions.gitStatus!({ sessionKey: key }, holderOrigin);
    expect(holderSt.ok).toBe(true);
    if (holderSt.ok && holderSt.value.isGit) {
      expect(holderSt.value.entries.find((e) => e.path === 'pub.ts')?.changed).toBe(false);
    }
    const holderLs = await ctx.sessions.fsList!({ sessionKey: key }, holderOrigin);
    expect(holderLs.ok).toBe(true);
    if (holderLs.ok) {
      expect(holderLs.value.entries.find((e) => e.name === 'pub.ts')?.changed).toBe(false);
    }

    // ID-10: non-builtin module cannot forge owner Origin on any Stage 2 method.
    await expect(ctx.sessions.gitStatus!({ sessionKey: key }, forgedOwner)).rejects.toThrow(/refused origin/);
    await expect(ctx.sessions.gitDiff!({ sessionKey: key, path: '.env' }, forgedOwner)).rejects.toThrow(/refused origin/);
    await expect(ctx.sessions.fsList!({ sessionKey: key }, forgedOwner)).rejects.toThrow(/refused origin/);
    await expect(ctx.sessions.fsRead!({ sessionKey: key, path: '.env' }, forgedOwner)).rejects.toThrow(/refused origin/);
    await expect(ctx.sessions.fsFind!({ sessionKey: key }, forgedOwner)).rejects.toThrow(/refused origin/);
  });
});
