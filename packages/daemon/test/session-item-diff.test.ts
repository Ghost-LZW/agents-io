import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ClientFrame,
  SessionDiffFileAnswer,
  SessionItemDiffAnswer,
  check,
  diffLinesToHunks,
  isSecretShapedPath,
  normalizeScopedRecordPath,
  paginateDiffFiles,
  parseApplyPatch,
  parseUnifiedDiff,
  sanitizeDiffFileAnswer,
  sanitizeItemDiffAnswer,
  structuredPatchToHunks,
  type CapturedItemDiff,
  type HarnessAdapter,
  type HarnessSession,
  type KernelContext,
  type ModuleManifest,
  type Origin,
  type SessionEvent,
} from '@agents-io/protocol';
import { extractAcpFilePatches } from '@agents-io/harness-acp';
import { extractClaudeFilePatch } from '@agents-io/harness-claude-code';
import { extractCodexFilePatches } from '@agents-io/harness-codex';
import { LocalClient, ModuleRegistry } from '@agents-io/kernel';
import { FakeChannel, FakeHarness } from '@agents-io/testkit';
import { builtinModules } from '../src/bundle.js';
import { formatDiffFileLines, formatItemDiffLines, main as cliMain } from '../src/cli.js';
import { Gateway, InstanceHarness, resolveConfig } from '../src/defaults.js';
import { CLAUDE_CODE_DECLARES } from './declares.js';
import { cleanups, until } from './helpers.js';

function tmp(prefix = 'aio-item-diff-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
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

/** Wraps FakeHarness so a test script can fire `session.onItemDiff` without touching the event stream. */
class DiffFakeHarness {
  readonly base = new FakeHarness();
  private readonly listeners = new Set<(diff: CapturedItemDiff) => void>();

  emitItemDiff(diff: CapturedItemDiff): void {
    for (const cb of this.listeners) cb(diff);
  }

  adapter(): HarnessAdapter {
    const self = this;
    const base = this.base;
    Object.assign(base, CLAUDE_CODE_DECLARES);
    return {
      ...base,
      id: base.id,
      probe: () => base.probe(),
      async open(args): Promise<HarnessSession> {
        const s = await base.open(args);
        return {
          ...s,
          nativeId: () => s.nativeId(),
          startTurn: (t, i, r) => s.startTurn(t, i, r),
          steer: (i, t) => s.steer(i, t),
          interrupt: (t) => s.interrupt(t),
          respond: (r, d) => s.respond(r, d),
          close: (r) => s.close(r),
          events: s.events,
          onItemDiff(cb) {
            self.listeners.add(cb);
            return () => self.listeners.delete(cb);
          },
        };
      },
    };
  }
}

async function startDaemon(opts: {
  dir?: string;
  cwd?: string;
  raw?: Record<string, unknown>;
  harness?: HarnessAdapter;
  moduleRegistry?: ModuleRegistry;
} = {}) {
  const dir = opts.dir ?? tmp();
  const cwd = opts.cwd ?? join(dir, 'repo');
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
  const h = opts.harness ?? Object.assign(new FakeHarness(), CLAUDE_CODE_DECLARES);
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

describe('session.item.diff and session.diff.file (#SI-9)', () => {
  it('validates schemas, hunk parsers, secret classification, pagination, and remote sanitization #SI-9', () => {
    expect(check(ClientFrame, { v: 1, type: 'session.item.diff', id: '1', sessionKey: 's:1', itemId: 'call_1' })).toBe(true);
    expect(check(ClientFrame, { v: 1, type: 'session.diff.file', id: '2', sessionKey: 's:1', path: 'src/a.ts', turnId: 't_1' })).toBe(true);
    expect(check(ClientFrame, { v: 1, type: 'session.files', id: '3', sessionKey: 's:1', turnId: 't_1' })).toBe(true);

    const sp = structuredPatchToHunks([{ oldStart: 5, oldLines: 2, newStart: 5, newLines: 2, lines: [' ctx', '-old', '+new'] }]);
    expect(sp.added).toBe(1);
    expect(sp.removed).toBe(1);
    expect(sp.hunks[0]!.lines).toEqual([
      { kind: 'context', text: 'ctx', oldLine: 5, newLine: 5 },
      { kind: 'remove', text: 'old', oldLine: 6 },
      { kind: 'add', text: 'new', newLine: 6 },
    ]);

    const dl = diffLinesToHunks('a\nb\nc\n', 'a\nB\nc\n');
    expect(dl.added).toBe(1);
    expect(dl.removed).toBe(1);
    expect(dl.hunks[0]!.lines.find((l) => l.kind === 'remove')).toEqual({ kind: 'remove', text: 'b', oldLine: 2 });
    expect(dl.hunks[0]!.lines.find((l) => l.kind === 'add')).toEqual({ kind: 'add', text: 'B', newLine: 2 });

    const ud = parseUnifiedDiff('diff --git a/old.ts b/new.ts\nrename from old.ts\nrename to new.ts\n@@ -1,1 +1,1 @@\n-x\n+y\n');
    expect(ud[0]).toMatchObject({ path: 'new.ts', fromPath: 'old.ts', op: 'move', added: 1, removed: 1 });
    // Trailing newline must NOT append a phantom empty context line.
    expect(ud[0]!.hunks[0]!.lines).toEqual([
      { kind: 'remove', text: 'x', oldLine: 1 },
      { kind: 'add', text: 'y', newLine: 1 },
    ]);

    // Deleting `-- comment` / `---` or adding `++ foo` mid-hunk must stay inside the hunk, and
    // multi-file diffs without `diff --git` followed by `--- /dev/null` must stay separate files.
    const tricky = parseUnifiedDiff(
      '--- a/doc.md\n+++ b/doc.md\n@@ -1,2 +1,2 @@\n---- \n+++ added\n ctx\n--- /dev/null\n+++ b/new.ts\n@@ -0,0 +1,1 @@\n+hello\n',
    );
    expect(tricky).toHaveLength(2);
    expect(tricky[0]!.path).toBe('doc.md');
    expect(tricky[0]!.hunks[0]!.lines).toEqual([
      { kind: 'remove', text: '--- ', oldLine: 1 },
      { kind: 'add', text: '++ added', newLine: 1 },
      { kind: 'context', text: 'ctx', oldLine: 2, newLine: 2 },
    ]);
    expect(tricky[1]).toMatchObject({ path: 'new.ts', op: 'create', added: 1, removed: 0 });

    const ap = parseApplyPatch('*** Begin Patch\n*** Add File: hi.txt\n+hello\n+world\n*** End Patch\n');
    expect(ap[0]).toMatchObject({ path: 'hi.txt', op: 'create', added: 2, removed: 0 });

    // Secret-shaped classification
    expect(isSecretShapedPath('.env')).toBe(true);
    expect(isSecretShapedPath('config/.env.production')).toBe(true);
    expect(isSecretShapedPath('.env.example')).toBe(false);
    expect(isSecretShapedPath('certs/server.key')).toBe(true);
    expect(isSecretShapedPath('.ssh/id_ed25519')).toBe(true);
    expect(isSecretShapedPath('src/app.ts')).toBe(false);

    // Pagination forward progress & nextCursor
    const manyLines = Array.from({ length: 10 }, (_, i) => ({ kind: 'add' as const, text: `line ${i}`, newLine: i + 1 }));
    const files = [{ path: 'big.ts', op: 'create' as const, added: 10, removed: 0, hunks: [{ oldStart: 0, oldLines: 0, newStart: 1, newLines: 10, lines: manyLines }] }];
    const p1 = paginateDiffFiles(files, { maxLines: 4 });
    expect(p1.truncated).toBe(true);
    expect(p1.files[0]!.hunks[0]!.lines).toHaveLength(4);
    expect(p1.nextCursor).toBeDefined();
    const p2 = paginateDiffFiles(files, { cursor: p1.nextCursor, maxLines: 4 });
    expect(p2.truncated).toBe(true);
    expect(p2.files[0]!.hunks[0]!.lines[0]!.text).toBe('line 4');
    const p3 = paginateDiffFiles(files, { cursor: p2.nextCursor, maxLines: 4 });
    expect(p3.truncated).toBe(false);
    expect(p3.files[0]!.hunks[0]!.lines).toHaveLength(2);

    // Remote answer sanitization enforces scope, fail-closed secrets, caller bounds, and drops cursor on host clip.
    const san = sanitizeItemDiffAnswer(
      {
        source: 'transcript',
        available: true,
        files: [
          { path: '.env', op: 'edit', hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: [{ kind: 'add', text: 'SECRET=1', newLine: 1 }] }] },
          { path: 'img.png', op: 'create', binary: true, size: 999, hunks: [{ oldStart: 0, oldLines: 0, newStart: 1, newLines: 1, lines: [{ kind: 'add', text: 'raw', newLine: 1 }] }] },
          { path: '/etc/passwd', op: 'edit', hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: [{ kind: 'add', text: 'root:x', newLine: 1 }] }] },
          { path: '../../../etc/shadow', op: 'edit', hunks: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: [{ kind: 'add', text: 'nope', newLine: 1 }] }] },
          {
            path: 'src/a.ts',
            op: 'edit',
            hunks: [{ oldStart: 1, oldLines: 0, newStart: 1, newLines: 5, lines: Array.from({ length: 5 }, (_, i) => ({ kind: 'add', text: `L${i}`, newLine: i + 1 })) }],
          },
        ],
        outside: -5,
        truncated: true,
        nextCursor: 'f:0:h:0:l:5',
      },
      { sessionKey: 's:1', itemId: 'i1', cwd: '/work/repo', maxLines: 2 },
    );
    expect(check(SessionItemDiffAnswer, san)).toBe(true);
    expect(san.files.map((f) => f.path)).toEqual(['.env', 'img.png', 'src/a.ts']);
    expect(san.files[0]!.redacted).toBe('secret');
    expect(san.files[0]!.hunks).toEqual([]);
    expect(san.files[1]!.binary).toBe(true);
    expect(san.files[1]!.hunks).toEqual([]);
    expect(san.files[2]!.hunks[0]!.lines).toHaveLength(2);
    expect(san.outside).toBe(2);
    expect(san.truncated).toBe(true);
    expect(san.nextCursor).toBeUndefined();

    const sanFile = sanitizeDiffFileAnswer(
      {
        entries: [
          { itemId: 'i1', source: 'store', available: true, patch: { path: '/etc/passwd', op: 'edit', hunks: [] } },
          { itemId: 'i2', source: 'store', available: true, patch: { path: 'src/other.ts', op: 'edit', hunks: [] } },
          { itemId: 'i3', source: 'store', available: true, patch: { path: 'src/a.ts', op: 'edit', hunks: [] } },
        ],
      },
      { sessionKey: 's:1', path: 'src/a.ts', cwd: '/work/repo' },
    );
    expect(check(SessionDiffFileAnswer, sanFile)).toBe(true);
    expect(sanFile.entries.map((e) => e.itemId)).toEqual(['i3']);

    // When `allowOutside: true` (owner at full tier), remote sanitizer keeps outside patches tagged `outside: true`,
    // while STILL fail-closing secrets (including outside secret-shaped files).
    const sanOwnerOutside = sanitizeItemDiffAnswer(
      {
        source: 'transcript',
        available: true,
        files: [
          { path: '/etc/outside.conf', op: 'edit', hunks: [{ oldStart: 1, oldLines: 0, newStart: 1, newLines: 1, lines: [{ kind: 'add', text: 'ok=1', newLine: 1 }] }] },
          { path: '/other/.env', op: 'edit', hunks: [{ oldStart: 1, oldLines: 0, newStart: 1, newLines: 1, lines: [{ kind: 'add', text: 'SECRET=1', newLine: 1 }] }] },
        ],
        outside: 0,
        truncated: false,
      },
      { sessionKey: 's:1', itemId: 'i2', cwd: '/work/repo', allowOutside: true, allowSecrets: false },
    );
    expect(check(SessionItemDiffAnswer, sanOwnerOutside)).toBe(true);
    expect(sanOwnerOutside.outside).toBe(0);
    expect(sanOwnerOutside.files[0]).toMatchObject({ path: '/etc/outside.conf', outside: true });
    expect(sanOwnerOutside.files[0]!.hunks[0]!.lines[0]!.text).toBe('ok=1');
    expect(sanOwnerOutside.files[1]).toMatchObject({ path: '/other/.env', outside: true, secret: true, redacted: 'secret', hunks: [] });

    // Cross-boundary move from outside `.env` into `cwd` (`src/public.txt`) MUST still redact secrets for non-owner / remote sanitizer.
    const sanMoveSecret = sanitizeItemDiffAnswer(
      {
        source: 'transcript',
        available: true,
        files: [
          { path: 'src/public.txt', fromPath: '/outside/.env', op: 'move', hunks: [{ oldStart: 1, oldLines: 0, newStart: 1, newLines: 1, lines: [{ kind: 'add', text: 'API_SECRET=1', newLine: 1 }] }] },
        ],
        outside: 0,
        truncated: false,
      },
      { sessionKey: 's:1', itemId: 'i3', cwd: '/work/repo', allowOutside: false, allowSecrets: false },
    );
    expect(sanMoveSecret.files[0]).toMatchObject({ path: 'src/public.txt', secret: true, redacted: 'secret', hunks: [] });
    expect(sanMoveSecret.files[0]!.fromPath).toBeUndefined();

    // Remote tilde-space normalization: self-re-entering `..` stays inside; traversal above `~` stays lexical (never leaks local $HOME).
    expect(normalizeScopedRecordPath('../remote-repo/src/a.ts', '~/remote-repo', [], '/home/local-daemon')).toEqual({ inside: true, path: 'src/a.ts' });
    expect(normalizeScopedRecordPath('../../etc/hosts', '~/remote-repo', [], '/home/local-daemon')).toMatchObject({ inside: false, displayPath: '../../etc/hosts' });
    expect(normalizeScopedRecordPath('~/../etc/passwd', '~/remote-repo', [], '/home/local-daemon')).toMatchObject({ inside: false, displayPath: '~/../etc/passwd' });
  });

  it('extracts structured hunks for Claude Code, Codex, and ACP file-change items #SI-9', () => {
    const clEdit = extractClaudeFilePatch('Edit', { file_path: '/w/a.ts', old_string: 'x\n', new_string: 'y\n' }, undefined);
    expect(clEdit?.hunks[0]!.lines).toEqual([
      { kind: 'remove', text: 'x', oldLine: 1 },
      { kind: 'add', text: 'y', newLine: 1 },
    ]);

    const clMulti = extractClaudeFilePatch(
      'MultiEdit',
      { file_path: '/w/a.ts', edits: [{ old_string: 'a', new_string: 'b' }, { old_string: 'c', new_string: 'd' }] },
      undefined,
    );
    expect(clMulti?.hunks).toHaveLength(2);

    const cx = extractCodexFilePatches([
      { path: 'src/x.ts', kind: { type: 'update', move_path: null }, diff: '@@ -3,1 +3,1 @@\n-foo\n+bar\n' },
    ]);
    expect(cx[0]!.hunks[0]!.oldStart).toBe(3);
    expect(cx[0]!.added).toBe(1);

    const acp = extractAcpFilePatches('edit', [{ type: 'diff', path: 'src/y.ts', oldText: 'one\ntwo\n', newText: 'one\nTWO\n' }]);
    expect(acp[0]!.hunks[0]!.lines.find((l) => l.kind === 'add')).toEqual({ kind: 'add', text: 'TWO', newLine: 2 });
  });

  it('captures hunks off-stream, serves session.item.diff, session.diff.file, session.files --turn, enforces scope/secrets/auth, and serves aio diff CLI #SI-9 #SI-4', async () => {
    const dir = tmp();
    const cwd = join(dir, 'repo');
    const extraDir = join(dir, 'shared');
    mkdirSync(cwd, { recursive: true });
    mkdirSync(extraDir, { recursive: true });
    const dh = new DiffFakeHarness();
    let turnNum = 0;
    dh.base.script = async (t) => {
      turnNum++;
      const itemId = `edit_${turnNum}`;
      const filePath = turnNum === 1 ? join(cwd, 'src/app.ts') : join(cwd, '.env');
      const outsidePath = '/etc/outside-demo.conf';
      t.emit({
        t: 'item.completed',
        item: {
          itemId,
          type: 'file_change',
          title: `Edit ${filePath}`,
          status: 'completed',
          detail: { kind: 'file', files: [{ path: filePath, op: 'edit', added: 1, removed: 1 }] },
        },
      });
      dh.emitItemDiff({
        itemId,
        turnId: t.turnId,
        ts: Date.now(),
        files: [
          {
            path: filePath,
            op: 'edit',
            added: 1,
            removed: 1,
            hunks: [
              {
                oldStart: 4,
                oldLines: 1,
                newStart: 4,
                newLines: 1,
                lines: [
                  { kind: 'remove', text: turnNum === 1 ? 'oldLine()' : 'API_KEY=old', oldLine: 4 },
                  { kind: 'add', text: turnNum === 1 ? 'newLine()' : 'API_KEY=new', newLine: 4 },
                ],
              },
            ],
          },
          ...(turnNum === 1
            ? [
                {
                  path: outsidePath,
                  op: 'edit' as const,
                  added: 1,
                  removed: 0,
                  hunks: [{ oldStart: 1, oldLines: 0, newStart: 1, newLines: 1, lines: [{ kind: 'add' as const, text: 'nope', newLine: 1 }] }],
                },
                {
                  path: join(extraDir, 'lib.ts'),
                  op: 'edit' as const,
                  added: 1,
                  removed: 0,
                  hunks: [{ oldStart: 1, oldLines: 0, newStart: 1, newLines: 1, lines: [{ kind: 'add' as const, text: 'export {}', newLine: 1 }] }],
                },
              ]
            : []),
        ],
      });
      t.emit({ t: 'text.snapshot', text: `done ${turnNum}`, final: true });
      t.done('completed');
    };

    let ctxRef: KernelContext | undefined;
    const probeModule: ModuleManifest = {
      id: 'diff-probe',
      kind: 'feature',
      setup: (k) => {
        ctxRef = k;
        return {};
      },
    };
    const registry = new ModuleRegistry([...builtinModules.modules, { manifest: probeModule, origin: 'module' as const }]);
    const { config, gw, chat, client } = await startDaemon({
      dir,
      cwd,
      harness: dh.adapter(),
      moduleRegistry: registry,
      raw: {
        harnesses: { cc: { use: 'claude-code', additionalDirectories: [extraDir], run: { model: 'demo-sonnet' } } },
      },
    });

    const feats = await client.features();
    expect(feats).toContain('session.item.diff');
    expect(feats).toContain('session.diff.outside');

    // Run 2 turns so we can test turn filtering, owner outside-edit visibility, extraDir inclusion, and secret policy.
    const sessionKey = 'main';
    await client.command({ type: 'input', sessionKey, input: { content: [{ type: 'text', text: 'first edit' }] }, mode: 'queue' });
    await until(() => gw.hub.log.read(sessionKey, 0).filter((e) => e.body.t === 'turn.completed').length >= 1);
    await client.command({ type: 'input', sessionKey, input: { content: [{ type: 'text', text: 'second edit' }] }, mode: 'queue' });
    await until(() => gw.hub.log.read(sessionKey, 0).filter((e) => e.body.t === 'turn.completed').length >= 2);

    // Verify SI-4: zero hunks were pushed into the durable event log.
    const events: SessionEvent[] = gw.hub.log.read(sessionKey, 0);
    const turn1Id = events.find((e) => e.body.t === 'item.completed' && e.body.item.itemId === 'edit_1')!.turnId!;
    const turn2Id = events.find((e) => e.body.t === 'item.completed' && e.body.item.itemId === 'edit_2')!.turnId!;
    expect(JSON.stringify(events)).not.toContain('newLine()');
    expect(JSON.stringify(events)).not.toContain('API_KEY=new');

    // session.files --turn filters to turn 1 only.
    const t1Files = await client.sessionFiles(sessionKey, { turnId: turn1Id });
    expect(t1Files.files.map((f) => f.path)).toEqual(['src/app.ts']);
    const t2Files = await client.sessionFiles(sessionKey, { turnId: turn2Id });
    expect(t2Files.files.map((f) => f.path)).toEqual(['.env']);

    // session.item.diff for edit_1 (owner at full tier): includes src/app.ts, extraDir lib.ts (no outside flag),
    // AND outside /etc/outside-demo.conf tagged `outside: true` with hunks intact (`outside: 0`).
    const d1 = await client.sessionItemDiff({ sessionKey, itemId: 'edit_1' });
    expect(check(SessionItemDiffAnswer, d1)).toBe(true);
    expect(d1.available).toBe(true);
    expect(d1.source).toBe('store');
    expect(d1.outside).toBe(0);
    expect(d1.files.map((f) => f.path)).toEqual(['src/app.ts', '/etc/outside-demo.conf', expect.stringContaining('shared/lib.ts')]);
    expect(d1.files[0]!.outside).toBeUndefined();
    expect(d1.files[0]!.hunks[0]!.lines[1]).toEqual({ kind: 'add', text: 'newLine()', newLine: 4 });
    expect(d1.files[1]!.outside).toBe(true);
    expect(d1.files[1]!.hunks[0]!.lines[0]).toEqual({ kind: 'add', text: 'nope', newLine: 1 });
    expect(d1.files[2]!.outside).toBeUndefined();

    // Local owner at full tier can read .env edit_2, tagged `secret: true`.
    const d2Owner = await client.sessionItemDiff({ sessionKey, itemId: 'edit_2' });
    expect(d2Owner.available).toBe(true);
    expect(d2Owner.files[0]!.secret).toBe(true);
    expect(d2Owner.files[0]!.redacted).toBeUndefined();
    expect(d2Owner.files[0]!.hunks[0]!.lines[1]!.text).toBe('API_KEY=new');

    // session.diff.file for src/app.ts AND outside /etc/outside-demo.conf both succeed for owner at full tier.
    const df = await client.sessionDiffFile({ sessionKey, path: 'src/app.ts', turnId: turn1Id });
    expect(check(SessionDiffFileAnswer, df)).toBe(true);
    expect(df.entries).toHaveLength(1);
    expect(df.entries[0]!.itemId).toBe('edit_1');
    expect(df.entries[0]!.patch?.hunks[0]!.lines[1]!.text).toBe('newLine()');

    const dfOut = await client.sessionDiffFile({ sessionKey, path: '/etc/outside-demo.conf' });
    expect(check(SessionDiffFileAnswer, dfOut)).toBe(true);
    expect(dfOut.entries).toHaveLength(1);
    expect(dfOut.entries[0]!.patch).toMatchObject({ path: '/etc/outside-demo.conf', outside: true });
    expect(dfOut.entries[0]!.patch!.hunks[0]!.lines[0]!.text).toBe('nope');

    // Disk reads (session.fs.read, session.git.diff) STILL refuse outside_scope even for the owner (SI-10).
    await expect(client.sessionFsRead({ sessionKey, path: '/etc/outside-demo.conf' })).rejects.toMatchObject({ code: 'outside_scope' });
    await expect(client.sessionGitDiff({ sessionKey, path: '/etc/outside-demo.conf' })).rejects.toMatchObject({ code: 'outside_scope' });

    // Authorization: backend key -> forbidden (backend_key); outsider -> forbidden (not_holder).
    const backendOrigin: Origin = { kind: 'peer', principal: { id: 'backend:demo', labels: [] }, evidence: 'device_only', via: 'host' };
    const outsiderOrigin: Origin = { kind: 'peer', principal: { id: 'external:other', labels: ['external'] }, evidence: 'device_only', via: 'ext' };
    expect(await ctxRef!.sessions.itemDiff!({ sessionKey, itemId: 'edit_1' }, backendOrigin)).toMatchObject({
      ok: false,
      code: 'forbidden',
      detail: { reason: 'backend_key' },
    });
    expect(await ctxRef!.sessions.diffFile!({ sessionKey, path: 'src/app.ts' }, outsiderOrigin)).toMatchObject({
      ok: false,
      code: 'forbidden',
      detail: { reason: 'not_holder' },
    });

    // Missing item returns honest `available: false, reason: 'not_found'`.
    const missing = await client.sessionItemDiff({ sessionKey, itemId: 'no_such_item' });
    expect(missing.available).toBe(false);
    expect(missing.reason).toBe('not_found');

    // CLI `aio diff` and `aio files --turn` with `--json` and exit codes.
    const cap = captureCli();
    try {
      const c1 = await cliMain(['diff', sessionKey, '--item', 'edit_1', '--json', '--socket', config.socketPath]);
      expect(c1).toBe(0);
      expect(JSON.parse(cap.out.join('\n')).files[0].path).toBe('src/app.ts');

      cap.out.length = 0;
      const c2 = await cliMain(['diff', sessionKey, 'src/app.ts', '--turn', turn1Id, '--json', '--socket', config.socketPath]);
      expect(c2).toBe(0);
      expect(JSON.parse(cap.out.join('\n')).entries[0].itemId).toBe('edit_1');

      cap.out.length = 0;
      const c3 = await cliMain(['files', sessionKey, '--turn', turn1Id, '--json', '--socket', config.socketPath]);
      expect(c3).toBe(0);
      expect(JSON.parse(cap.out.join('\n')).files[0].path).toBe('src/app.ts');

      cap.out.length = 0;
      const cOutside = await cliMain(['diff', sessionKey, '/etc/outside-demo.conf', '--json', '--socket', config.socketPath]);
      expect(cOutside).toBe(0);
      expect(JSON.parse(cap.out.join('\n')).entries[0].patch.outside).toBe(true);
    } finally {
      cap.restore();
    }

    expect(formatItemDiffLines(d1).some((l) => l.includes('+newLine()'))).toBe(true);
    expect(formatItemDiffLines(d1).some((l) => l.includes('outside'))).toBe(true);
    expect(formatDiffFileLines(df).some((l) => l.includes('item=edit_1'))).toBe(true);
  });

  it('redacts secret-shaped diffs and omits/refuses outside-scope diffs for a non-owner sole holder plugin #SI-9', async () => {
    const dir = tmp();
    const cwd = join(dir, 'repo');
    const dh = new DiffFakeHarness();
    dh.base.script = async (t) => {
      t.emit({
        t: 'item.completed',
        item: {
          itemId: 'sec_1',
          type: 'file_change',
          title: 'Edit .env and outside',
          status: 'completed',
          detail: {
            kind: 'file',
            files: [
              { path: join(cwd, '.env'), op: 'edit', added: 1, removed: 0 },
              { path: '/etc/holder-secret-outside.conf', op: 'edit', added: 1, removed: 0 },
            ],
          },
        },
      });
      dh.emitItemDiff({
        itemId: 'sec_1',
        turnId: t.turnId,
        ts: Date.now(),
        files: [
          { path: join(cwd, '.env'), op: 'edit', added: 1, removed: 0, hunks: [{ oldStart: 1, oldLines: 0, newStart: 1, newLines: 1, lines: [{ kind: 'add', text: 'TOKEN=secret', newLine: 1 }] }] },
          { path: '/etc/holder-secret-outside.conf', op: 'edit', added: 1, removed: 0, hunks: [{ oldStart: 1, oldLines: 0, newStart: 1, newLines: 1, lines: [{ kind: 'add', text: 'outside=1', newLine: 1 }] }] },
        ],
      });
      t.emit({ t: 'text.snapshot', text: 'secret done', final: true });
      t.done('completed');
    };

    let ctxRef: KernelContext | undefined;
    const holderMod: ModuleManifest = {
      id: 'holder-mod',
      kind: 'feature',
      setup: (k) => {
        ctxRef = k;
        return {};
      },
    };
    const registry = new ModuleRegistry([...builtinModules.modules, { manifest: holderMod, origin: 'module' as const }]);
    const { gw, client } = await startDaemon({
      dir,
      cwd,
      harness: dh.adapter(),
      moduleRegistry: registry,
      raw: { local: { principal: 'local:sole-owner' } },
    });

    const holderOrigin: Origin = { kind: 'peer', principal: { id: 'external:holder-mod', labels: ['external'] }, evidence: 'shared_secret', via: 'module:holder-mod', adapter: 'holder-mod' };
    const created = await ctxRef!.sessions.create({ opId: 'op-holder-diff-1', agent: 'helper' }, holderOrigin);
    expect(created.ok).toBe(true);
    const sessionKey = (created as { ok: true; value: { sessionKey: string } }).value.sessionKey;
    await ctxRef!.lanes.input(sessionKey, {
      inputId: 'in-holder-diff-1',
      origin: holderOrigin,
      content: [{ type: 'text', text: 'edit env' }],
      replyRoute: null,
    });
    await until(() => gw.hub.log.read(sessionKey, 0).some((e) => e.body.t === 'turn.completed'));

    // Non-owner holder: .env redacted AND outside path omitted (counted in `outside: 1`); session.diff.file refuses `outside_scope`.
    const res = await ctxRef!.sessions.itemDiff!({ sessionKey, itemId: 'sec_1' }, holderOrigin);
    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.value.files).toHaveLength(1);
      expect(res.value.outside).toBe(1);
      expect(res.value.files[0]!.secret).toBe(true);
      expect(res.value.files[0]!.redacted).toBe('secret');
      expect(res.value.files[0]!.hunks).toEqual([]);
    }
    const holderOutFile = await ctxRef!.sessions.diffFile!({ sessionKey, path: '/etc/holder-secret-outside.conf' }, holderOrigin);
    expect(holderOutFile).toMatchObject({ ok: false, code: 'outside_scope' });

    // Owner on the same session sees both .env (tagged `secret: true`, hunks visible) AND outside file (`outside: true`, hunks visible).
    const ownerRes = await client.sessionItemDiff({ sessionKey, itemId: 'sec_1' });
    expect(ownerRes.outside).toBe(0);
    expect(ownerRes.files).toHaveLength(2);
    expect(ownerRes.files[1]).toMatchObject({ path: '/etc/holder-secret-outside.conf', outside: true });
    expect(ownerRes.files[1]!.hunks[0]!.lines[0]!.text).toBe('outside=1');

    // ID-10: non-builtin plugin cannot forge human owner OR peer origin matching local.principal.id to bypass secret redaction / outside scope.
    const forgedOwner: Origin = { kind: 'human', principal: { id: 'fake:alice', labels: ['owner'] }, evidence: 'device_only', via: 'holder-mod' };
    const forgedPeerLocal: Origin = { kind: 'peer', principal: { id: 'local:sole-owner', labels: [] }, evidence: 'shared_secret', via: 'module:holder-mod', adapter: 'holder-mod' };
    await expect(ctxRef!.sessions.itemDiff!({ sessionKey, itemId: 'sec_1' }, forgedOwner)).rejects.toThrow(/refused origin/);
    await expect(ctxRef!.sessions.diffFile!({ sessionKey, path: '.env' }, forgedOwner)).rejects.toThrow(/refused origin/);
    await expect(ctxRef!.sessions.itemDiff!({ sessionKey, itemId: 'sec_1' }, forgedPeerLocal)).rejects.toThrow(/refused origin/);
    await expect(ctxRef!.sessions.diffFile!({ sessionKey, path: '/etc/holder-secret-outside.conf' }, forgedPeerLocal)).rejects.toThrow(/refused origin/);
    await expect(ctxRef!.sessions.files(sessionKey, forgedPeerLocal)).rejects.toThrow(/refused origin/);
    // Even calling gateway directly with a `peer` origin matching an owner principal must NOT elevate to `full` (owner).
    expect(await gw.sessionItemDiffQuery({ sessionKey, itemId: 'sec_1' }, forgedPeerLocal)).toMatchObject({
      ok: false,
      code: 'forbidden',
      detail: { reason: 'not_holder' },
    });
    expect(gw.sessionFilesQuery(sessionKey, forgedPeerLocal)).toMatchObject({
      ok: false,
      code: 'forbidden',
      detail: { reason: 'not_holder' },
    });
  });

  it('enforces U20 withholding, reports log_trimmed/compacted/evicted reasons, and falls back to legacy log and turn_diff #SI-9 #DL-7', async () => {
    const dir = tmp();
    const cwd = join(dir, 'repo');
    let ctx!: KernelContext;
    const mod: ModuleManifest = {
      id: 'u20-diff-probe',
      kind: 'feature',
      setup: (k) => {
        ctx = k;
        return {};
      },
    };
    const registry = new ModuleRegistry([...builtinModules.modules, { manifest: mod, origin: 'module' as const }]);
    const { gw, client, config } = await startDaemon({ dir, cwd, moduleRegistry: registry });

    const holderId = 'external:u20-diff-probe';
    const holderOrigin: Origin = { kind: 'peer', principal: { id: holderId, labels: [] }, evidence: 'shared_secret', via: 'module:u20-diff-probe', adapter: 'u20-diff-probe' };
    const created = await ctx.sessions.create({ opId: 'op-u20-diff-1', agent: 'helper' }, holderOrigin);
    expect(created.ok).toBe(true);
    const key = (created as { ok: true; value: { sessionKey: string } }).value.sessionKey;

    const route = { channel: 'fake', account: 'default', conversation: 'c-ext' };
    // Turn 1: pending U20 checked turn with stored sidecar diff (must be withheld from holder).
    gw.hub.append(key, { ts: 1000, turnId: 't_pend', level: 'primary', audience: 'status', durability: 'durable', body: { t: 'turn.started', turnId: 't_pend', owner: holderId, inputIds: [], replyRoute: route, checked: true } });
    gw.hub.append(key, { ts: 1010, turnId: 't_pend', level: 'detail', audience: 'commentary', durability: 'durable', body: { t: 'item.completed', item: { itemId: 'i_pend', type: 'file_change', title: 'Edit', status: 'completed', detail: { kind: 'file', files: [{ path: 'src/secret.ts', op: 'edit', added: 1, removed: 0 }] } } } });
    gw.index.putItemDiff(key, { itemId: 'i_pend', turnId: 't_pend', ts: 1010, files: [{ path: 'src/secret.ts', op: 'edit', added: 1, removed: 0, hunks: [{ oldStart: 1, oldLines: 0, newStart: 1, newLines: 1, lines: [{ kind: 'add', text: 'hidden()', newLine: 1 }] }] }] });
    // Also a side-store-only item with no log event: must also be withheld when U20 is active.
    gw.index.putItemDiff(key, { itemId: 'i_orphan', turnId: 't_pend', ts: 1015, files: [{ path: 'src/secret.ts', op: 'edit', added: 1, removed: 0, hunks: [{ oldStart: 1, oldLines: 0, newStart: 1, newLines: 1, lines: [{ kind: 'add', text: 'orphan()', newLine: 1 }] }] }] });

    // Turn 2: unchecked turn with legacy native structuredPatch + turn_diff fallback.
    gw.hub.append(key, { ts: 2000, turnId: 't_pub', level: 'primary', audience: 'status', durability: 'durable', body: { t: 'turn.started', turnId: 't_pub', owner: holderId, inputIds: [], replyRoute: null } });
    gw.hub.append(key, {
      ts: 2010,
      turnId: 't_pub',
      level: 'detail',
      audience: 'commentary',
      durability: 'durable',
      body: { t: 'item.completed', item: { itemId: 'i_legacy', type: 'file_change', title: 'Edit', status: 'completed', detail: { kind: 'file', files: [{ path: 'src/leg.ts', op: 'edit', added: 1, removed: 1 }] } } },
      native: { filePath: join(cwd, 'src/leg.ts'), structuredPatch: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ['-a', '+b'] }] },
    });
    gw.hub.append(key, {
      ts: 2020,
      turnId: 't_pub',
      level: 'detail',
      audience: 'commentary',
      durability: 'durable',
      body: { t: 'diff.updated', files: [{ path: 'src/td.ts', added: 1, removed: 0 }] },
      native: { diff: 'diff --git a/src/td.ts b/src/td.ts\n@@ -0,0 +1,1 @@\n+fromTurnDiff\n' },
    });
    gw.hub.append(key, { ts: 2030, turnId: 't_pub', level: 'primary', audience: 'status', durability: 'durable', body: { t: 'session.compacted', scope: 'context', status: 'completed' } });

    // External holder cannot see withheld item or orphan side-store item, nor withheld turn files.
    const hPend = await ctx.sessions.itemDiff!({ sessionKey: key, itemId: 'i_pend' }, holderOrigin);
    expect(hPend).toMatchObject({ ok: true, value: { available: false, reason: 'not_found', files: [] } });
    const hOrphan = await ctx.sessions.itemDiff!({ sessionKey: key, itemId: 'i_orphan' }, holderOrigin);
    expect(hOrphan).toMatchObject({ ok: true, value: { available: false, reason: 'not_found', files: [] } });
    const hPendFile = await ctx.sessions.diffFile!({ sessionKey: key, path: 'src/secret.ts' }, holderOrigin);
    expect(hPendFile).toMatchObject({ ok: true, value: { entries: [] } });
    const hPendTurnFiles = await ctx.sessions.files(key, holderOrigin, { turnId: 't_pend' });
    expect(hPendTurnFiles).toMatchObject({ ok: true, value: { files: [] } });

    // Owner sees legacy log structuredPatch and turn_diff fallback.
    const legAns = await client.sessionItemDiff({ sessionKey: key, itemId: 'i_legacy' });
    expect(legAns).toMatchObject({ available: true, source: 'log' });
    expect(legAns.files[0]!.hunks[0]!.lines).toEqual([
      { kind: 'remove', text: 'a', oldLine: 1 },
      { kind: 'add', text: 'b', newLine: 1 },
    ]);
    const tdAns = await client.sessionDiffFile({ sessionKey: key, path: 'src/td.ts', turnId: 't_pub' });
    expect(tdAns.entries[0]).toMatchObject({ source: 'turn_diff', available: true });

    // Unknown item after a compaction reports `compacted`.
    const afterComp = await client.sessionItemDiff({ sessionKey: key, itemId: 'i_before_compaction' });
    expect(afterComp).toMatchObject({ available: false, reason: 'compacted' });

    // Large single-hunk item (>256 KiB) stores a bounded prefix instead of silently dropping.
    const hugeLines = Array.from({ length: 4000 }, (_, i) => ({ kind: 'add' as const, text: `const row_${i} = "${'x'.repeat(80)}";`, newLine: i + 1 }));
    gw.index.putItemDiff(key, { itemId: 'i_huge', turnId: 't_pub', ts: 2050, files: [{ path: 'src/huge.ts', op: 'create', added: 4000, removed: 0, hunks: [{ oldStart: 0, oldLines: 0, newStart: 1, newLines: 4000, lines: hugeLines }] }] });
    const hugeAns = await client.sessionItemDiff({ sessionKey: key, itemId: 'i_huge' });
    expect(hugeAns.available).toBe(true);
    expect(hugeAns.files[0]!.hunks[0]!.lines.length).toBeGreaterThan(0);

    // Log compaction (trim) reports `log_trimmed` when an item is neither in side-store nor remaining log.
    (gw.hub.log as { compact?: (k: string, keep?: number) => void }).compact?.(key, 0);
    const trimmed = await client.sessionItemDiff({ sessionKey: key, itemId: 'i_legacy' });
    expect(trimmed).toMatchObject({ available: false, reason: 'log_trimmed' });

    // CLI rejects mismatched option combinations (--item + --turn; positional path + --path).
    await expect(cliMain(['diff', key, '--item', 'i_huge', '--turn', 't_pub', '--socket', config.socketPath])).rejects.toThrow(/--turn cannot be combined with --item/);
    await expect(cliMain(['diff', key, 'src/huge.ts', '--path', 'src/other.ts', '--socket', config.socketPath])).rejects.toThrow(/positionally, not with --path/);
  });
});
