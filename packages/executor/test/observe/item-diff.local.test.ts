import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ExecutorItemDiffStore } from '../../src/item-diff-store.js';
import { readAgyItemDiffFile, readObservedItemDiff } from '../../src/observe/item-diff.js';

const temps: string[] = [];
afterEach(() => {
  while (temps.length) rmSync(temps.pop()!, { recursive: true, force: true });
});

function tmp(): string {
  const dir = mkdtempSync(join(tmpdir(), 'aio-exec-item-diff-'));
  temps.push(dir);
  return dir;
}

describe('executor observe item diff readers (#SI-9)', () => {
  it('reads Claude Code JSONL structuredPatch, Edit fallback, and Write content by itemId and by path #SI-9', async () => {
    const dir = tmp();
    const file = join(dir, 'sess.jsonl');
    const lines = [
      JSON.stringify({ type: 'user', uuid: 'u1', cwd: '/work/proj', message: { role: 'user', content: 'edit files' } }),
      JSON.stringify({
        type: 'assistant',
        message: {
          role: 'assistant',
          content: [
            { type: 'tool_use', id: 'toolu_edit1', name: 'Edit', input: { file_path: '/work/proj/src/a.ts', old_string: 'const x = 1;', new_string: 'const x = 2;' } },
            { type: 'tool_use', id: 'toolu_write1', name: 'Write', input: { file_path: '/work/proj/src/new.ts', content: 'export const ok = true;\n' } },
          ],
        },
      }),
      JSON.stringify({
        type: 'user',
        timestamp: '2026-01-01T00:00:05.000Z',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_edit1', content: 'ok' }] },
        toolUseResult: {
          filePath: '/work/proj/src/a.ts',
          structuredPatch: [{ oldStart: 10, oldLines: 1, newStart: 10, newLines: 1, lines: ['-const x = 1;', '+const x = 2;'] }],
        },
      }),
      JSON.stringify({
        type: 'user',
        timestamp: '2026-01-01T00:00:06.000Z',
        message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'toolu_write1', content: 'ok' }] },
        toolUseResult: {
          type: 'create',
          filePath: '/work/proj/src/new.ts',
          content: 'export const ok = true;\n',
        },
      }),
    ];
    writeFileSync(file, lines.join('\n') + '\n');

    const editRes = await readObservedItemDiff('claude-code', file, { itemId: 'toolu_edit1', cwd: '/work/proj' });
    expect(editRes.found).toBe(true);
    expect(editRes.turnId).toBe('o:u1');
    expect(editRes.files).toHaveLength(1);
    expect(editRes.files[0]!.hunks[0]!.oldStart).toBe(10);
    expect(editRes.files[0]!.hunks[0]!.lines).toEqual([
      { kind: 'remove', text: 'const x = 1;', oldLine: 10 },
      { kind: 'add', text: 'const x = 2;', newLine: 10 },
    ]);

    const writeRes = await readObservedItemDiff('claude-code', file, { itemId: 'toolu_write1', cwd: '/work/proj' });
    expect(writeRes.found).toBe(true);
    expect(writeRes.files[0]!.op).toBe('create');
    expect(writeRes.files[0]!.hunks[0]!.lines[0]).toEqual({ kind: 'add', text: 'export const ok = true;', newLine: 1 });

    const byPath = await readObservedItemDiff('claude-code', file, { path: 'src/a.ts', cwd: '/work/proj' });
    expect(byPath.found).toBe(true);
    expect(byPath.entries).toHaveLength(1);
    expect(byPath.entries![0]!.itemId).toBe('toolu_edit1');
  });

  it('reads Codex rollout FileChange diffs (unified diff and apply_patch) by itemId and by path #SI-9', async () => {
    const dir = tmp();
    const file = join(dir, 'rollout-demo.jsonl');
    const lines = [
      JSON.stringify({ type: 'session_meta', payload: { id: 'thr_1', cwd: '/work/proj' } }),
      JSON.stringify({ type: 'event_msg', payload: { type: 'task_started', turn_id: 't1' } }),
      JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-01-01T00:01:00.000Z',
        payload: {
          type: 'item_completed',
          item: {
            type: 'FileChange',
            id: 'fc_1',
            changes: [
              {
                path: 'src/app.ts',
                kind: { type: 'update', move_path: null },
                diff: '--- a/src/app.ts\n+++ b/src/app.ts\n@@ -2,2 +2,2 @@\n-old\n+new\n ctx\n',
              },
            ],
          },
        },
      }),
      JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-01-01T00:01:05.000Z',
        payload: {
          type: 'item_completed',
          item: {
            type: 'FileChange',
            id: 'fc_2',
            patch: '*** Begin Patch\n*** Update File: src/app.ts\n*** Move to: src/main.ts\n@@\n-new\n+newer\n*** End Patch\n',
          },
        },
      }),
    ];
    writeFileSync(file, lines.join('\n') + '\n');

    const fc1 = await readObservedItemDiff('codex', file, { itemId: 'fc_1', cwd: '/work/proj' });
    expect(fc1.found).toBe(true);
    expect(fc1.turnId).toBe('o:t1');
    expect(fc1.files[0]!.hunks[0]!.lines[0]).toEqual({ kind: 'remove', text: 'old', oldLine: 2 });
    expect(fc1.files[0]!.hunks[0]!.lines[1]).toEqual({ kind: 'add', text: 'new', newLine: 2 });

    const fc2 = await readObservedItemDiff('codex', file, { itemId: 'fc_2', cwd: '/work/proj' });
    expect(fc2.found).toBe(true);
    expect(fc2.files[0]!.op).toBe('move');
    expect(fc2.files[0]!.fromPath).toBe('src/app.ts');
    expect(fc2.files[0]!.path).toBe('src/main.ts');

    const byPath = await readObservedItemDiff('codex', file, { path: 'src/app.ts', cwd: '/work/proj' });
    expect(byPath.found).toBe(true);
    expect(byPath.entries).toHaveLength(2);
  });

  it('reads Agy transcripts preferring transcript_full.jsonl, detecting truncated_in_transcript and rewritten steps #SI-9', async () => {
    const dir = tmp();
    const logs = join(dir, 'logs');
    mkdirSync(logs, { recursive: true });
    const compact = join(logs, 'transcript.jsonl');
    const full = join(logs, 'transcript_full.jsonl');

    // Case 1: compact transcript has <truncated N bytes> and no transcript_full.jsonl -> truncated_in_transcript.
    const compactLines = [
      JSON.stringify({ step_index: 5, type: 'USER_INPUT', content: 'edit file' }),
      JSON.stringify({
        step_index: 6,
        type: 'PLANNER_RESPONSE',
        tool_calls: [
          {
            name: 'edit_file',
            args: {
              Path: '"/work/proj/src/big.ts"',
              Target: '"line1\\n<truncated 500 bytes>',
              Replacement: '"line2\\n<truncated 500 bytes>',
            },
          },
        ],
      }),
      JSON.stringify({ step_index: 7, type: 'GENERIC', content: 'Made 1 replacement' }),
    ];
    writeFileSync(compact, compactLines.join('\n') + '\n');

    const truncRes = await readAgyItemDiffFile(compact, { itemId: 'ag:abc:s6:t0', cwd: '/work/proj' });
    expect(truncRes.found).toBe(true);
    expect(truncRes.reason).toBe('truncated_in_transcript');
    expect(truncRes.files).toHaveLength(0);

    // Asking for an earlier step dropped by a rewrite -> rewritten.
    const rewrittenRes = await readAgyItemDiffFile(compact, { itemId: 'ag:abc:s2:t0', cwd: '/work/proj' });
    expect(rewrittenRes.found).toBe(false);
    expect(rewrittenRes.reason).toBe('rewritten');

    // Case 2: transcript_full.jsonl exists alongside transcript.jsonl -> recovers untruncated hunks!
    const fullLines = [
      JSON.stringify({ step_index: 5, type: 'USER_INPUT', content: 'edit file' }),
      JSON.stringify({
        step_index: 6,
        type: 'PLANNER_RESPONSE',
        status: 'RUNNING',
        tool_calls: [{ name: 'edit_file', args: { Path: '"/work/proj/src/big.ts"', Target: '"const a = 1;"', Replacement: '"const a = 1;"' } }],
      }),
      JSON.stringify({
        step_index: 6,
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [
          {
            name: 'edit_file',
            args: {
              Path: '"/work/proj/src/big.ts"',
              Target: '"const a = 1;\\nconst b = 2;"',
              Replacement: '"const a = 1;\\nconst b = 3;"',
            },
          },
          { name: 'read_file', args: { Path: '"/work/proj/src/other.ts"' } },
        ],
      }),
      JSON.stringify({ step_index: 7, type: 'GENERIC', status: 'RUNNING', content: 'running...' }),
      JSON.stringify({ step_index: 7, type: 'GENERIC', status: 'DONE', content: 'Made 1 replacement' }),
      JSON.stringify({ step_index: 8, type: 'GENERIC', status: 'DONE', content: 'file content of other.ts' }),
    ];
    writeFileSync(full, fullLines.join('\n') + '\n');

    const fullRes = await readAgyItemDiffFile(compact, { itemId: 'ag:abc:s6:t0', cwd: '/work/proj', nativeId: 'conv-1' });
    expect(fullRes.found).toBe(true);
    expect(fullRes.files).toHaveLength(1);
    expect(fullRes.turnId).toMatch(/^o:.+:s5$/);
    expect(fullRes.files[0]!.hunks[0]!.lines.some((l) => l.kind === 'remove' && l.text === 'const b = 2;')).toBe(true);
    expect(fullRes.files[0]!.hunks[0]!.lines.some((l) => l.kind === 'add' && l.text === 'const b = 3;')).toBe(true);

    // Asking for a non-file tool on an existing step returns not_found, not rewritten.
    const nonEdit = await readAgyItemDiffFile(compact, { itemId: 'ag:abc:s6:t1', cwd: '/work/proj' });
    expect(nonEdit.found).toBe(false);
    expect(nonEdit.reason).toBe('not_found');
  });

  it('bounds ExecutorItemDiffStore per binding with FIFO eviction and tracks wasEvicted #SI-9', () => {
    const store = new ExecutorItemDiffStore();
    for (let i = 0; i < 510; i++) {
      store.put('b1', {
        itemId: `i_${i}`,
        turnId: 't1',
        ts: 1000 + i,
        files: [{ path: `f${i}.ts`, op: 'edit', added: 1, removed: 0, hunks: [] }],
      });
    }
    expect(store.get('b1', 'i_0')).toBeUndefined();
    expect(store.get('b1', 'i_509')).toBeDefined();
    expect(store.wasEvicted('b1')).toBe(true);
    expect(store.list('b1')).toHaveLength(500);
    store.drop('b1');
    expect(store.list('b1')).toEqual([]);
  });

  it('matches outside-cwd paths across Claude Code, Codex, and Agy transcripts whether queried as ~/… or absolute #SI-9', async () => {
    const dir = tmp();
    const home = homedir();
    const homeOutAbs = join(home, 'demo-outside-notes', 'plan.md');
    const homeOutTilde = '~/demo-outside-notes/plan.md';
    const tmpOutAbs = '/tmp/demo-outside-edit.txt';

    // Claude Code transcript editing outside files (under $HOME and /tmp)
    const claudeFile = join(dir, 'claude.jsonl');
    writeFileSync(
      claudeFile,
      [
        JSON.stringify({ type: 'user', uuid: 'u1', cwd: '/work/proj', message: { role: 'user', content: 'edit outside' } }),
        JSON.stringify({
          type: 'assistant',
          message: {
            role: 'assistant',
            content: [
              { type: 'tool_use', id: 'tu_home', name: 'Edit', input: { file_path: homeOutAbs, old_string: 'v1', new_string: 'v2' } },
              { type: 'tool_use', id: 'tu_tmp', name: 'Write', input: { file_path: tmpOutAbs, content: 'hello\n' } },
            ],
          },
        }),
        JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_home', content: 'ok' }] } }),
        JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu_tmp', content: 'ok' }] } }),
      ].join('\n') + '\n',
    );
    const clByTilde = await readObservedItemDiff('claude-code', claudeFile, { path: homeOutTilde, cwd: '/work/proj' });
    expect(clByTilde.found).toBe(true);
    expect(clByTilde.entries![0]!.itemId).toBe('tu_home');
    const clByTmp = await readObservedItemDiff('claude-code', claudeFile, { path: tmpOutAbs, cwd: '/work/proj' });
    expect(clByTmp.found).toBe(true);
    expect(clByTmp.entries![0]!.itemId).toBe('tu_tmp');

    // Codex rollout editing an outside file under $HOME
    const codexFile = join(dir, 'codex.jsonl');
    writeFileSync(
      codexFile,
      [
        JSON.stringify({ type: 'session_meta', payload: { id: 'thr_out', cwd: '/work/proj' } }),
        JSON.stringify({ type: 'event_msg', payload: { type: 'task_started', turn_id: 't1' } }),
        JSON.stringify({
          type: 'event_msg',
          payload: {
            type: 'item_completed',
            item: {
              type: 'FileChange',
              id: 'fc_out',
              changes: [
                {
                  path: homeOutAbs,
                  kind: { type: 'update', move_path: null },
                  diff: `--- a/${homeOutAbs}\n+++ b/${homeOutAbs}\n@@ -1,1 +1,1 @@\n-before\n+after\n`,
                },
              ],
            },
          },
        }),
      ].join('\n') + '\n',
    );
    const cxByTilde = await readObservedItemDiff('codex', codexFile, { path: homeOutTilde, cwd: '/work/proj' });
    expect(cxByTilde.found).toBe(true);
    expect(cxByTilde.entries![0]!.itemId).toBe('fc_out');

    // Agy transcript editing an outside file under $HOME
    const agyFile = join(dir, 'transcript.jsonl');
    writeFileSync(
      agyFile,
      [
        JSON.stringify({ step_index: 1, type: 'USER_INPUT', content: 'edit outside' }),
        JSON.stringify({
          step_index: 2,
          type: 'PLANNER_RESPONSE',
          status: 'DONE',
          tool_calls: [
            { name: 'edit_file', args: { Path: JSON.stringify(homeOutAbs), Target: '"old"', Replacement: '"new"' } },
          ],
        }),
        JSON.stringify({ step_index: 3, type: 'GENERIC', status: 'DONE', content: 'Made 1 replacement' }),
      ].join('\n') + '\n',
    );
    const agByTilde = await readObservedItemDiff('agy', agyFile, { path: homeOutTilde, cwd: '/work/proj', nativeId: 'conv-out' });
    expect(agByTilde.found).toBe(true);
    expect(agByTilde.entries).toHaveLength(1);
    expect(agByTilde.entries![0]!.patch!.hunks[0]!.lines.some((l) => l.kind === 'add' && l.text === 'new')).toBe(true);
  });

  it('extracts Codex rollout FileChange items when changes is a path-keyed object map (update/add/delete/move) #SI-9', async () => {
    const dir = tmp();
    const home = homedir();
    const outUpdate = join(home, 'demo-outside-notes', 'guide.md');
    const outUpdateTilde = '~/demo-outside-notes/guide.md';
    const outAdd = join(home, 'demo-outside-notes', 'new-file.txt');
    const outDel = '/tmp/demo-removed-file.txt';
    const outMoveFrom = '/tmp/demo-old-name.txt';
    const outMoveTo = '/tmp/demo-new-name.txt';

    const codexFile = join(dir, 'codex-map.jsonl');
    writeFileSync(
      codexFile,
      [
        JSON.stringify({ type: 'session_meta', payload: { id: 'thr_map', cwd: '/work/proj' } }),
        JSON.stringify({ type: 'event_msg', payload: { type: 'task_started', turn_id: 't1' } }),
        JSON.stringify({
          type: 'event_msg',
          payload: {
            type: 'item_completed',
            item: {
              type: 'FileChange',
              id: 'exec-map-1',
              status: 'completed',
              changes: {
                [outUpdate]: {
                  type: 'update',
                  move_path: null,
                  unified_diff: '@@ -10,2 +10,3 @@\n line10\n-old11\n+new11\n+new12\n',
                },
                [outAdd]: {
                  type: 'add',
                  content: 'first\nsecond\n',
                },
                [outDel]: {
                  type: 'delete',
                  content: 'gone\n',
                },
                [outMoveFrom]: {
                  type: 'update',
                  move_path: outMoveTo,
                  unified_diff: '@@ -1,1 +1,1 @@\n-from\n+to\n',
                },
              },
            },
          },
        }),
      ].join('\n') + '\n',
    );

    const byItem = await readObservedItemDiff('codex', codexFile, { itemId: 'exec-map-1', cwd: '/work/proj' });
    expect(byItem.found).toBe(true);
    expect(byItem.files).toHaveLength(4);
    expect(byItem.files[0]).toMatchObject({ path: outUpdate, op: 'edit', added: 2, removed: 1 });
    expect(byItem.files[0]!.hunks[0]!.oldStart).toBe(10);
    expect(byItem.files[1]).toMatchObject({ path: outAdd, op: 'create', added: 2, removed: 0 });
    expect(byItem.files[1]!.hunks[0]!.lines.map((l) => l.text)).toEqual(['first', 'second']);
    expect(byItem.files[2]).toMatchObject({ path: outDel, op: 'delete', added: 0, removed: 1 });
    expect(byItem.files[3]).toMatchObject({ path: outMoveTo, fromPath: outMoveFrom, op: 'move', added: 1, removed: 1 });

    const byPath = await readObservedItemDiff('codex', codexFile, { path: outUpdateTilde, cwd: '/work/proj' });
    expect(byPath.found).toBe(true);
    expect(byPath.entries).toHaveLength(1);
    expect(byPath.entries![0]!.itemId).toBe('exec-map-1');
    expect(byPath.entries![0]!.available).toBe(true);
    expect(byPath.entries![0]!.patch!.added).toBe(2);

    // Edge cases: relative ---/+++ headers must not override canonical outside map key or move_path;
    // pure moves without unified_diff remain available on q.path; empty add/delete content and declined items handled cleanly.
    const edgeFile = join(dir, 'codex-map-edge.jsonl');
    const outHeadered = join(home, 'demo-outside-notes', 'headered.md');
    const pureMoveFrom = '/tmp/demo-pure-from.txt';
    const pureMoveTo = '/tmp/demo-pure-to.txt';
    const emptyAdd = '/tmp/demo-empty-add.txt';
    writeFileSync(
      edgeFile,
      [
        JSON.stringify({ type: 'session_meta', payload: { id: 'thr_edge', cwd: '/work/proj' } }),
        JSON.stringify({ type: 'event_msg', payload: { type: 'task_started', turn_id: 't1' } }),
        JSON.stringify({
          type: 'event_msg',
          payload: {
            type: 'item_completed',
            item: {
              type: 'FileChange',
              id: 'exec-declined',
              status: 'declined',
              changes: { [outHeadered]: { type: 'update', unified_diff: '@@ -1,1 +1,1 @@\n-x\n+y\n' } },
            },
          },
        }),
        JSON.stringify({
          type: 'event_msg',
          payload: {
            type: 'item_completed',
            item: {
              type: 'FileChange',
              id: 'exec-edge-1',
              status: 'completed',
              changes: {
                [outHeadered]: {
                  type: 'update',
                  move_path: null,
                  unified_diff: '--- a/headered.md\n+++ b/headered.md\n@@ -1,1 +1,1 @@\n-a\n+b\n',
                },
                [pureMoveFrom]: {
                  type: 'update',
                  move_path: pureMoveTo,
                  unified_diff: '',
                },
                [emptyAdd]: {
                  type: 'add',
                  content: '',
                },
              },
            },
          },
        }),
      ].join('\n') + '\n',
    );
    expect((await readObservedItemDiff('codex', edgeFile, { itemId: 'exec-declined', cwd: '/work/proj' })).found).toBe(false);
    const edgeByItem = await readObservedItemDiff('codex', edgeFile, { itemId: 'exec-edge-1', cwd: '/work/proj' });
    expect(edgeByItem.found).toBe(true);
    expect(edgeByItem.files[0]!.path).toBe(outHeadered);
    expect(edgeByItem.files[1]).toMatchObject({ path: pureMoveTo, fromPath: pureMoveFrom, op: 'move', hunks: [] });
    expect(edgeByItem.files[2]).toMatchObject({ path: emptyAdd, op: 'create', added: 0, removed: 0, hunks: [] });

    const headeredByTilde = await readObservedItemDiff('codex', edgeFile, { path: '~/demo-outside-notes/headered.md', cwd: '/work/proj' });
    expect(headeredByTilde.found).toBe(true);
    expect(headeredByTilde.entries).toHaveLength(1);
    const pureMoveByPath = await readObservedItemDiff('codex', edgeFile, { path: pureMoveTo, cwd: '/work/proj' });
    expect(pureMoveByPath.found).toBe(true);
    expect(pureMoveByPath.entries![0]!.available).toBe(true);
  });
});
