import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readAgyItemFullFile } from '../../src/observe/item-full.js';
import { describe, expect, it } from 'vitest';
import type { HarnessEvent, ItemSummary } from '@agents-io/protocol';
import { AgyTranscriptParser, agyCleanUserText, agyIsPlan, agyKey, agyOpensTurn, decodeAgyArg } from '../../src/observe/parse-agy.js';

function parseLines(lines: unknown[], after?: (p: AgyTranscriptParser) => HarnessEvent[]): HarnessEvent[] {
  const p = new AgyTranscriptParser({ fileKey: 'ag123456', cwd: '/home/dev/src/app', now: () => 0 });
  const out = lines.flatMap((v) => p.line(v));
  return after ? [...out, ...after(p)] : out;
}

describe('Antigravity CLI (agy) passive transcript parser (observe-only §15)', () => {
  it('keeps a running reply and the gap after a tool on the original turn across idle polls', () => {
    const p = new AgyTranscriptParser({ fileKey: 'fixture' });
    p.line({ step_index: 0, type: 'USER_INPUT', content: 'task' });
    const step = { step_index: 1, type: 'PLANNER_RESPONSE', content: 'running tests' };
    expect(p.line(step)).toMatchObject([{ body: { t: 'text.snapshot', final: false } }]);
    p.line({ ...step, status: 'RUNNING' });
    expect(p.idle()).toEqual([]);
    p.line({ ...step, status: 'DONE', tool_calls: [{ name: 'run_command', args: {} }] });
    p.line({ step_index: 2, type: 'GENERIC', status: 'DONE', content: 'passed' });
    expect(p.idle()).toEqual([]);
    const final = { ...step, step_index: 3, status: 'DONE', content: '{"data":{"ok":true}}' };
    expect(p.line(final)).toMatchObject([
      { turnId: 'o:fixture:s0', body: { t: 'text.snapshot', final: true, text: final.content } },
      { turnId: 'o:fixture:s0', body: { t: 'turn.completed', status: 'completed' } },
    ]);
    expect(p.line(final)).toEqual([]);
    expect(p.line({ ...step, status: 'DONE' })).toEqual([]);
    expect(p.end('process_exited')).toEqual([]);
  });

  it('never upgrades partial words on exit, cancellation, failure or an empty final', () => {
    for (const [status, expected] of [['exit', 'ambiguous'], ['CANCELED', 'interrupted'], ['ERROR', 'failed'], ['DONE', 'completed']]) {
      const p = new AgyTranscriptParser({ fileKey: 'fixture' });
      const step = { step_index: 1, type: 'PLANNER_RESPONSE', content: 'working' };
      p.line({ ...step, status: 'RUNNING' });
      const events = status === 'exit' ? p.end('process_exited') : p.line({ ...step, status, content: '' });
      expect(events.map(e => e.body)).toMatchObject([{ t: 'turn.completed', status: expected }]);
      expect(p.line({ ...step, status: 'DONE' })).toEqual([]);
    }
  });

  it('cleans user prompts, strips metadata tags, extracts attached image paths, and decodes JSON-encoded tool args', () => {
    const raw = [
      '<USER_REQUEST>',
      'Inspect the failing build.',
      '<attached_images>',
      '/home/dev/src/app/error.png',
      'file:///home/dev/src/app/trace.jpg',
      '</attached_images>',
      '</USER_REQUEST>',
      '<ADDITIONAL_METADATA>',
      'The current local time is: 2026-12-06T12:00:00Z.',
      '</ADDITIONAL_METADATA>',
      '<USER_SETTINGS_CHANGE>',
      'Model changed.',
      '</USER_SETTINGS_CHANGE>',
    ].join('\n');
    expect(agyCleanUserText(raw)).toEqual({
      text: 'Inspect the failing build.',
      attachedImages: ['/home/dev/src/app/error.png', '/home/dev/src/app/trace.jpg'],
    });
    expect(decodeAgyArg('"/home/dev/src/app/main.ts"')).toBe('/home/dev/src/app/main.ts');
    expect(decodeAgyArg('[{"status":"in_progress","title":"Step one"}]')).toEqual([{ status: 'in_progress', title: 'Step one' }]);
    expect(decodeAgyArg('"line one\\n<truncated 120 bytes>\nstill cut')).toBe('line one\n');
  });

  it('keeps a compact command a preview until its full sibling is available', async () => {
    const step = (value: string) => ({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'bash', args: { command: value } }] });
    const compact = step('"echo a<truncated 4096 bytes>');
    const items = parseLines([
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>test</USER_REQUEST>' },
      compact,
    ]).flatMap(e => e.body.t === 'item.started' ? [e.body.item] : []);
    expect(items[0]).toMatchObject({ inputSummary: 'echo a', full: { input: 4102 } });
    const dir = mkdtempSync(join(tmpdir(), 'agy-compact-'));
    try {
      const path = join(dir, 'transcript.jsonl');
      writeFileSync(path, JSON.stringify(compact));
      const q = { itemId: items[0]!.itemId };
      expect((await readAgyItemFullFile(path, q)).input).toBeUndefined();
      const whole = 'echo a' + 'b'.repeat(4096);
      writeFileSync(join(dir, 'transcript_full.jsonl'), JSON.stringify(step(JSON.stringify(whole))));
      expect((await readAgyItemFullFile(path, q)).input).toBe(whole);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each(['CommandLine', 'commandLine', 'command_line', 'command'])('offers the original command from %s with extra metadata', async key => {
    const command = 'echo "a  b"\n' + 'echo 界'.repeat(26);
    const rows = [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>test</USER_REQUEST>' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name: 'run_command', args: { [key]: JSON.stringify(command), Cwd: '"/work"', WaitMs: 3, Blocking: true } }] },
      { step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'done' },
    ];
    const items = parseLines(rows).flatMap(e => (e.body.t === 'item.started' || e.body.t === 'item.completed') && e.body.item.type === 'command' ? [e.body.item] : []);
    expect(items).toHaveLength(2);
    for (const item of items) expect(item.full).toEqual({ input: Buffer.byteLength(command) });
    const dir = mkdtempSync(join(tmpdir(), 'agy-command-'));
    try {
      const path = join(dir, 'transcript.jsonl');
      writeFileSync(path, rows.map(row => JSON.stringify(row)).join('\n'));
      const q = { itemId: items[0]!.itemId };
      expect(await readAgyItemFullFile(path, q)).toMatchObject({ found: true, input: command, result: 'done' });
      writeFileSync(path, JSON.stringify({ ...rows[1], tool_calls: [{ name: 'run_command', args: { [key]: '"echo\n<truncated 4096 bytes>' } }] }));
      expect((await readAgyItemFullFile(path, q)).input).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it.each(['run_workflow', 'swarm'])('carries %s as a workflow from launch through completion', name => {
    const events = parseLines([
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>review</USER_REQUEST>' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', tool_calls: [{ name, args: { Description: '"Review a patch"' } }] },
      { step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'done' },
    ]);
    const calls = events.filter(e => (e.body.t === 'item.started' || e.body.t === 'item.completed') && e.body.item.type === 'subagent');
    expect(calls).toHaveLength(2);
    expect(calls[0]?.itemId).toBe(calls[1]?.itemId);
    for (const event of calls) expect(event.body).toMatchObject({ item: { type: 'subagent', detail: { kind: 'subagent', agentType: 'workflow', description: 'Review a patch' } } });
  });

  it('projects a full turn: user prompt + media refs, reasoning, tool kinds, out-of-order results, plan, model, usage, and final reply', () => {
    const longPrompt = 'Please fix the parser bug.\nLine two of the prompt.\nLine three of the prompt.';
    const fakeBase64 = Buffer.from('synthetic-image-bytes').toString('base64');
    const lines = [
      {
        step_index: 0,
        source: 'USER_EXPLICIT',
        type: 'USER_INPUT',
        status: 'DONE',
        created_at: '2026-12-06T10:00:00Z',
        content: `<USER_REQUEST>\n${longPrompt}\n</USER_REQUEST>\n<ADDITIONAL_METADATA>\nCurrent time\n</ADDITIONAL_METADATA>`,
        media: [
          { mime_type: 'image/png', uri: 'file:///home/dev/src/app/shot.png' },
          { mime_type: 'image/jpeg', data: fakeBase64 },
        ],
      },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-06T10:00:01Z',
        model: 'agy-model-alpha',
        input_tokens: 1000,
        cache_read_tokens: 200,
        output_tokens: 90,
        thinking: 'Checking the source files and running tests.',
        content: 'Let me inspect the repository first.',
        tool_calls: [
          { name: 'read_file', args: { Path: '"/home/dev/src/app/src/parser.ts"' } },
          { name: 'read_file', args: { Path: '"/home/dev/src/app/diagram.png"' } },
          { name: 'run_command', args: { CommandLine: '"pnpm test"', toolSummary: '"Run unit tests"' } },
          { name: 'edit_file', args: { Path: '"/home/dev/src/app/src/parser.ts"' } },
          { name: 'grep_search', args: { Query: '"parseLine"', SearchPath: '"/home/dev/src/app/src"' } },
          { name: 'search_web', args: { query: '"vitest watch mode"' } },
          { name: 'invoke_subagent', args: { Role: '"Code Reviewer"', Prompt: '"Review parser edge cases"' } },
          { name: 'mcp__docs__lookup', args: { topic: '"streams"' } },
          { name: 'update_steps', args: { steps: JSON.stringify([{ title: 'Read parser', status: 'done' }, { title: 'Patch bug', status: 'in_progress' }]) } },
        ],
      },
      // Parallel tool result for tool #2 (step_index 4) lands BEFORE tool #1 (step_index 3) and tool #0 (step_index 2).
      {
        step_index: 4,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-06T10:00:02Z',
        content: 'Created At: 2026-12-06T10:00:02Z\nCompleted At: 2026-12-06T10:00:03Z\n14 tests passed',
      },
      {
        step_index: 2,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-06T10:00:02Z',
        content: 'Created At: 2026-12-06T10:00:02Z\nCompleted At: 2026-12-06T10:00:02Z\nexport function parseLine() {}',
      },
      {
        step_index: 3,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-06T10:00:02Z',
        content: 'Created At: 2026-12-06T10:00:02Z\nCompleted At: 2026-12-06T10:00:02Z\nRead image file',
        media: [{ mime_type: 'image/png', uri: 'file:///home/dev/src/app/diagram.png' }],
      },
      {
        step_index: 5,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'ERROR',
        created_at: '2026-12-06T10:00:03Z',
        error: 'Target text not found',
      },
      { step_index: 6, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: '2026-12-06T10:00:03Z', content: 'src/parser.ts:1' },
      { step_index: 7, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: '2026-12-06T10:00:03Z', content: '3 results' },
      { step_index: 8, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: '2026-12-06T10:00:03Z', content: 'All edge cases look solid.' },
      { step_index: 9, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: '2026-12-06T10:00:03Z', content: 'doc snippet' },
      { step_index: 10, source: 'MODEL', type: 'GENERIC', status: 'DONE', created_at: '2026-12-06T10:00:03Z', content: 'OK' },
      {
        step_index: 11,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-06T10:00:04Z',
        model: 'agy-model-alpha',
        input_tokens: 500,
        cache_read_tokens: 1000,
        output_tokens: 60,
        content: 'Fixed the parser bug and verified the tests pass.',
      },
    ];

    expect(agyOpensTurn(lines[0])).toBe(true);
    expect(agyOpensTurn(lines[1])).toBe(false);
    expect(agyIsPlan(lines[1])).toBe(true);
    expect(agyIsPlan(lines[11])).toBe(false);

    const parser = new AgyTranscriptParser({ fileKey: 'ag123456', cwd: '/home/dev/src/app', now: () => 0 });
    const events = lines.flatMap((v) => parser.line(v));
    expect(parser.modelId).toBe('agy-model-alpha');
    expect(parser.turnOpen).toBe(false);
    expect(events.every((e) => e.turnId === 'o:ag123456:s0')).toBe(true);
    expect(events[0]!.body).toMatchObject({ t: 'turn.started', turnId: 'o:ag123456:s0', initiator: 'foreign' });

    const completedItems = events.filter((e) => e.body.t === 'item.completed').map((e) => (e.body as { item: ItemSummary }).item);
    const user = completedItems.find((i) => i.type === 'user_message')!;
    expect(user.title).toBe('Please fix the parser bug. Line two of the prompt. Line three of the prompt. [2 images]');
    expect(user.inputSummary).toBe(longPrompt);
    expect(user.media).toEqual([
      { kind: 'image', source: 'user', mime: 'image/png', path: '/home/dev/src/app/shot.png' },
      { kind: 'image', source: 'user', mime: 'image/jpeg', bytes: expect.any(Number) },
    ]);
    // Raw base64 bytes must never appear anywhere in serialized events.
    expect(JSON.stringify(events)).not.toContain(fakeBase64);

    expect(completedItems.find((i) => i.type === 'reasoning')!.title).toBe('Checking the source files and running tests.');
    // Out-of-order step_index 4 matched `run_command` (tool #2), not `read_file` (tool #0).
    expect(completedItems.find((i) => i.type === 'command')).toMatchObject({
      title: 'Bash: pnpm test',
      status: 'completed',
      result: { preview: '14 tests passed', isError: false },
    });
    expect(completedItems.find((i) => i.itemId === 'ag:ag123456:s1:t0')).toMatchObject({
      type: 'tool',
      title: 'Read: /home/dev/src/app/src/parser.ts',
      result: { preview: 'export function parseLine() {}', isError: false },
    });
    expect(completedItems.find((i) => i.itemId === 'ag:ag123456:s1:t1')).toMatchObject({
      type: 'tool',
      title: 'Read: /home/dev/src/app/diagram.png',
      media: [{ kind: 'image', source: 'read', mime: 'image/png', path: '/home/dev/src/app/diagram.png' }],
    });
    expect(completedItems.find((i) => i.type === 'file_change')).toMatchObject({
      title: 'Edit: /home/dev/src/app/src/parser.ts',
      status: 'failed',
      result: { preview: 'Target text not found', isError: true },
    });
    expect(completedItems.find((i) => i.itemId === 'ag:ag123456:s1:t4')).toMatchObject({ type: 'tool', title: 'Grep: parseLine' });
    expect(completedItems.find((i) => i.type === 'web_search')).toMatchObject({ title: 'WebSearch: vitest watch mode' });
    expect(completedItems.find((i) => i.type === 'subagent')).toMatchObject({ title: 'Subagent(Code Reviewer): Review parser edge cases' });
    expect(completedItems.find((i) => i.type === 'mcp_tool')).toMatchObject({ title: 'docs.lookup', tool: { server: 'docs', name: 'lookup' } });

    const plan = events.find((e) => e.body.t === 'plan.updated')!.body as { steps: { text: string; status: string }[] };
    expect(plan.steps).toEqual([
      { text: 'Read parser', status: 'completed' },
      { text: 'Patch bug', status: 'in_progress' },
    ]);

    const texts = events.filter((e) => e.body.t === 'text.snapshot').map((e) => e.body as { text: string; final: boolean });
    expect(texts[0]).toMatchObject({ final: false, text: 'Let me inspect the repository first.' });
    expect(texts.at(-1)).toMatchObject({ final: true, text: 'Fixed the parser bug and verified the tests pass.' });

    const usageEv = events.find((e) => e.body.t === 'usage')!.body as { usage: Record<string, number> };
    expect(usageEv.usage).toEqual({ input_tokens: 1500, cache_read_tokens: 1200, output_tokens: 150 });
    expect(events.at(-1)!.body).toMatchObject({ t: 'turn.completed', status: 'completed' });
  });

  it('handles RUNNING → DONE duplicate step_index lines without duplicating items or prematurely ending the turn', () => {
    const p = new AgyTranscriptParser({ fileKey: 'ag999999', now: () => 0 });
    const e0 = p.line({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\nHello\n</USER_REQUEST>' });
    expect(p.turnOpen).toBe(true);
    expect(e0.some((e) => e.body.t === 'turn.started')).toBe(true);

    // Duplicate USER_INPUT step 0 is ignored.
    expect(p.line({ step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\nHello\n</USER_REQUEST>' })).toEqual([]);

    // Step 1 arrives RUNNING with thinking + tool_calls; tool result step 2 arrives RUNNING first, then DONE.
    const e1a = p.line({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'RUNNING', model: 'agy-model-beta', thinking: 'Checking', tool_calls: [{ name: 'run_command', args: { CommandLine: '"echo hi"' } }] });
    expect(e1a.filter((e) => e.body.t === 'item.completed' && e.body.item.type === 'reasoning')).toHaveLength(1);
    expect(e1a.filter((e) => e.body.t === 'item.started')).toHaveLength(1);
    expect(p.turnOpen).toBe(true);

    const e1b = p.line({ step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', model: 'agy-model-beta', thinking: 'Checking', tool_calls: [{ name: 'run_command', args: { CommandLine: '"echo hi"' } }] });
    expect(e1b).toEqual([]);

    expect(p.line({ step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'RUNNING', content: 'still running' })).toEqual([]);
    // idle() must not close while a tool is open.
    expect(p.idle()).toEqual([]);

    const e2 = p.line({ step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'hi' });
    expect(e2.filter((e) => e.body.t === 'item.completed')).toHaveLength(1);
    // Duplicate DONE for step 2 is ignored.
    expect(p.line({ step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'hi' })).toEqual([]);

    // Final planner response starts RUNNING (interim snapshot), then finishes DONE (final snapshot + turn.completed).
    const e3a = p.line({ step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'RUNNING', content: 'Working on answer...' });
    // What the agent writes names the model that wrote it: the turn's, as the transcript last said it.
    expect(e3a).toEqual([expect.objectContaining({ body: { t: 'text.snapshot', text: 'Working on answer...', final: false, model: 'agy-model-beta' } })]);
    expect(p.turnOpen).toBe(true);

    const e3b = p.line({ step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'All done.' });
    expect(e3b.map((e) => e.body.t)).toEqual(['text.snapshot', 'turn.completed']);
    expect(e3b[0]!.body).toEqual({ t: 'text.snapshot', text: 'All done.', final: true, model: 'agy-model-beta' });
    expect(p.turnOpen).toBe(false);
  });

  it('handles errors, cancellations, checkpoints, system wakes, idle fallback, and process exit', () => {
    const events = parseLines(
      [
        { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\nFirst\n</USER_REQUEST>' },
        { step_index: 1, source: 'SYSTEM', type: 'ERROR_MESSAGE', status: 'CANCELLED', error: 'User cancelled' },
        { step_index: 2, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\nSecond\n</USER_REQUEST>' },
        { step_index: 3, source: 'SYSTEM', type: 'ERROR_MESSAGE', status: 'ERROR', error: 'Rate limit exceeded' },
        { step_index: 4, source: 'SYSTEM', type: 'CHECKPOINT', status: 'DONE', content: 'Summary of earlier steps' },
        { step_index: 5, source: 'SYSTEM', type: 'SYSTEM_MESSAGE', status: 'DONE', content: '[Message] background task finished' },
        { step_index: 6, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', model: 'agy-model-gamma', tool_calls: [{ name: 'run_command', args: { CommandLine: '"ls"' } }] },
      ],
      (p) => p.end('process_exited'),
    );

    const completed = events.filter((e) => e.body.t === 'turn.completed').map((e) => e.body);
    expect(completed).toEqual([
      expect.objectContaining({ turnId: 'o:ag123456:s0', status: 'interrupted' }),
      expect.objectContaining({ turnId: 'o:ag123456:s2', status: 'failed', error: expect.objectContaining({ code: 'api_error', message: 'Rate limit exceeded' }) }),
      expect.objectContaining({ turnId: 'o:ag123456:s6', status: 'ambiguous', error: expect.objectContaining({ code: 'process_exited' }) }),
    ]);
    expect(events.some((e) => e.body.t === 'turn.started' && e.body.turnId === 'o:ag123456:s6' && e.body.initiator === 'harness')).toBe(true);
    expect(events.some((e) => e.body.t === 'notice' && e.body.code === 'compacting')).toBe(true);
    expect(events.some((e) => e.body.t === 'item.completed' && e.body.item.status === 'skipped')).toBe(true);
  });

  it('agyKey changes when a step mutates status or content in place', () => {
    const running = { step_index: 5, type: 'PLANNER_RESPONSE', status: 'RUNNING', created_at: '2026-12-06T10:00:00Z', content: 'hi' };
    const done = { step_index: 5, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-06T10:00:00Z', content: 'hi' };
    const edited = { step_index: 5, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-06T10:00:00Z', content: 'hi there' };
    expect(agyKey(running)).toBeDefined();
    expect(agyKey(running)).not.toBe(agyKey(done));
    expect(agyKey(done)).not.toBe(agyKey(edited));
  });

  it('interim text.snapshot between tool calls carries only that step text, precedes its tool calls, and does not duplicate on RUNNING -> DONE', () => {
    const events = parseLines([
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\nDo two checks\n</USER_REQUEST>' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'RUNNING', model: 'agy-model-alpha', content: 'First step.', tool_calls: [{ name: 'run_command', args: { CommandLine: '"ls"' } }] },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', model: 'agy-model-alpha', content: 'First step.', tool_calls: [{ name: 'run_command', args: { CommandLine: '"ls"' } }] },
      { step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'a.ts' },
      { step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', model: 'agy-model-alpha', content: 'Second step.', tool_calls: [{ name: 'run_command', args: { CommandLine: '"pwd"' } }] },
      { step_index: 4, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: '/app' },
      { step_index: 5, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', model: 'agy-model-alpha', content: 'All done.' },
    ]);

    const snaps = events.filter((e) => e.body.t === 'text.snapshot').map((e) => e.body);
    expect(snaps).toEqual([
      { t: 'text.snapshot', text: 'First step.', final: false, model: 'agy-model-alpha' },
      { t: 'text.snapshot', text: 'Second step.', final: false, model: 'agy-model-alpha' },
      { t: 'text.snapshot', text: 'All done.', final: true, model: 'agy-model-alpha' },
    ]);
    const order = events
      .filter((e) => e.body.t === 'text.snapshot' || e.body.t === 'item.started')
      .map((e) => (e.body.t === 'text.snapshot' ? `text:${e.body.text}` : `tool:${e.body.item.title}`));
    expect(order).toEqual(['text:First step.', 'tool:Bash: ls', 'text:Second step.', 'tool:Bash: pwd', 'text:All done.']);
  });

  it('classifies harness-injected USER_INPUT lines as quiet detail notices and drops pure reminder/metadata wrappers', () => {
    const events = parseLines([
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<EPHEMERAL_MESSAGE>reminder</EPHEMERAL_MESSAGE><USER_SETTINGS_CHANGE>changed</USER_SETTINGS_CHANGE>' },
      { step_index: 1, source: 'SYSTEM', type: 'USER_INPUT', status: 'DONE', content: 'Task finished with exit code 0' },
      { step_index: 2, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Noted.' },
      { step_index: 3, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\nReal user prompt\n</USER_REQUEST>' },
      { step_index: 4, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'Done.' },
    ]);
    const users = events.filter((e) => e.body.t === 'item.completed' && e.body.item.type === 'user_message');
    expect(users).toHaveLength(1);
    expect((users[0]!.body as { item: { title: string } }).item.title).toBe('Real user prompt');
    const wakes = events.filter((e) => e.body.t === 'notice' && e.level === 'detail');
    expect(wakes).toHaveLength(1);
    expect(wakes[0]!.turnId).toBe('o:ag123456:s1');
    expect((wakes[0]!.body as { message: string }).message).toBe('Task finished with exit code 0');
  });

  it('reports latest step context occupancy (input + cache_read + cache_write), never turn sum or guessed limit', () => {
    const events = parseLines([
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\nCheck\n</USER_REQUEST>' },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        model: 'agy-model-alpha',
        usage: { input_tokens: 1000, cache_read_tokens: 4000, cache_write_tokens: 200, output_tokens: 100 },
        tool_calls: [{ name: 'run_command', args: { CommandLine: '"ls"' } }],
      },
      { step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'ok' },
      {
        step_index: 3,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        model: 'agy-model-alpha',
        usage: { input_tokens: 1200, cache_read_tokens: 5500, cache_write_tokens: 100, output_tokens: 90 },
        content: 'Finished.',
      },
    ]);
    const usageEv = events.find((e) => e.body.t === 'usage')!.body as { usage: Record<string, number>; context?: { used: number; limit?: number } };
    // Turn sum is still in usage (2200 + 9500 + 300), while context.used is step 3's occupancy only: 1200 + 5500 + 100 = 6800.
    expect(usageEv.usage.input_tokens).toBe(2200);
    expect(usageEv.context).toMatchObject({ used: 6800 });
    expect(usageEv.context).not.toHaveProperty('limit');
    expect(usageEv.context).not.toHaveProperty('limitSource');

    // When a step or its usage explicitly reports context_window / model_context_window and cache aliases, limit + limitSource: 'harness' are populated.
    const withWindow = parseLines([
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\nCheck window\n</USER_REQUEST>' },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        model: 'agy-model-beta',
        usage: { input_tokens: 2000, cache_read_input_tokens: 8000, cache_creation_input_tokens: 500, cache_write_1h_tokens: 100, output_tokens: 250, model_context_window: 1048576 },
        content: 'Done.',
      },
    ]);
    const winUsage = withWindow.find((e) => e.body.t === 'usage')!.body as { context?: { used: number; limit?: number; limitSource?: string } };
    expect(winUsage.context).toMatchObject({ used: 10600, limit: 1048576, limitSource: 'harness' });

    const native = parseLines([
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: 'Size' },
      { step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', model: 'gemini-4-neon',
        usage: { input_tokens: 75724, context_window_size: 1048576 }, content: 'Done.' },
    ]);
    expect(native.find(e => e.body.t === 'usage')?.body).toMatchObject({ context: { used: 75724, limit: 1048576, limitSource: 'harness' } });

    // Explicit bracketed model-id marker (e.g. `[1m]`) populates limit with limitSource: 'model'.
    const withMarker = parseLines([
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\nCheck marker\n</USER_REQUEST>' },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        model: 'agy-model-beta[1m]',
        input_tokens: 3000,
        cache_read_tokens: 7000,
        output_tokens: 120,
        content: 'Done.',
      },
    ]);
    const markerUsage = withMarker.find((e) => e.body.t === 'usage')!.body as { context?: { used: number; limit?: number; limitSource?: string } };
    expect(markerUsage.context).toMatchObject({ used: 10000, limit: 1_000_000, limitSource: 'model' });
  });

  it('extracts file/read item.detail and diff.updated from untruncated args or unified diff output, omitting counts when truncated #SI-4', () => {
    const p = new AgyTranscriptParser({ fileKey: 'agfiles1', cwd: '/home/dev/repo', now: () => 1000 });
    const evs = [
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\nEdit files\n</USER_REQUEST>' },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        tool_calls: [
          { name: 'write_file', args: { Path: '"/home/dev/repo/src/new.ts"', Content: '"a\\nb\\nc\\n"' } },
          { name: 'edit_file', args: { Path: '"/home/dev/repo/src/app.ts"', Target: '"old1\\nold2"', Replacement: '"old1\\nnew2\\nnew3"' } },
          { name: 'edit_file', args: { Path: '"/home/dev/repo/src/clipped.ts"', Target: '"foo<truncated 500 bytes>', Replacement: '"bar"' } },
          { name: 'read_file', args: { Path: '"/home/dev/repo/src/app.ts"' } },
          { name: 'grep_search', args: { Query: '"secret_pattern"' } },
        ],
      },
      { step_index: 2, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'Created file.' },
      { step_index: 3, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'Edited file.' },
      { step_index: 4, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: '--- a/src/clipped.ts\n+++ b/src/clipped.ts\n@@ -1 +1 @@\n-foo\n+bar\n<truncated 120 bytes>' },
      { step_index: 5, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'file contents' },
      { step_index: 6, source: 'MODEL', type: 'GENERIC', status: 'DONE', content: 'no matches' },
      { step_index: 7, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', content: 'All done.' },
    ].flatMap((l) => p.line(l));

    const completed = evs.filter((e) => e.body.t === 'item.completed' && e.body.item.type !== 'user_message');
    const byId = (id: string) => completed.find((e) => e.body.t === 'item.completed' && e.body.item.itemId === id)?.body as { item: { detail?: unknown } };
    expect(byId('ag:agfiles1:s1:t0').item.detail).toEqual({ kind: 'file', files: [{ path: 'src/new.ts', op: 'create', added: 3, removed: 0 }] });
    expect(byId('ag:agfiles1:s1:t1').item.detail).toEqual({ kind: 'file', files: [{ path: 'src/app.ts', op: 'edit', added: 2, removed: 1 }] });
    // Truncated args AND truncated unified diff output must NOT invent line counts.
    expect(byId('ag:agfiles1:s1:t2').item.detail).toEqual({ kind: 'file', files: [{ path: 'src/clipped.ts', op: 'edit' }] });
    expect(byId('ag:agfiles1:s1:t3').item.detail).toEqual({ kind: 'read', files: [{ path: 'src/app.ts', op: 'read' }] });
    // Pattern-only grep_search without SearchPath omits detail (never treats regex as filename).
    expect(byId('ag:agfiles1:s1:t4').item.detail).toBeUndefined();

    const diffs = evs.filter((e) => e.body.t === 'diff.updated').map((e) => e.body);
    expect(diffs).toEqual([
      { t: 'diff.updated', files: [{ path: 'src/new.ts', added: 3, removed: 0 }] },
      {
        t: 'diff.updated',
        files: [
          { path: 'src/new.ts', added: 3, removed: 0 },
          { path: 'src/app.ts', added: 2, removed: 1 },
        ],
      },
    ]);
  });

  it('maps CANCELED PLANNER_RESPONSE and GENERIC steps to turn.completed interrupted once (not failed, not process_exited) and continues cleanly', () => {
    const evs = parseLines([
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-07T01:00:00Z', content: '<USER_REQUEST>\nFirst task\n</USER_REQUEST>' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'CANCELED', created_at: '2026-12-07T01:00:05Z', model: 'model-a', input_tokens: 100, output_tokens: 12, thinking: 'Starting work', tool_calls: [{ name: 'run_command', args: { CommandLine: '"sleep 10"' } }] },
      { step_index: 2, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-07T01:00:10Z', content: '<USER_REQUEST>\nSecond task\n</USER_REQUEST>' },
      { step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-07T01:00:11Z', model: 'model-a', tool_calls: [{ name: 'run_command', args: { CommandLine: '"sleep 30"' } }] },
      { step_index: 4, source: 'MODEL', type: 'GENERIC', status: 'CANCELED', created_at: '2026-12-07T01:00:13Z', content: 'Command canceled by user' },
      // A stray trailing canceled tool step or planner step after the turn already closed must not open another turn.
      { step_index: 5, source: 'MODEL', type: 'GENERIC', status: 'CANCELED', created_at: '2026-12-07T01:00:13Z', content: 'Canceled' },
      { step_index: 6, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'CANCELED', created_at: '2026-12-07T01:00:13Z', model: 'model-a', content: '' },
      { step_index: 7, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-07T01:00:15Z', content: '<USER_REQUEST>\nThird task\n</USER_REQUEST>' },
      { step_index: 8, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-07T01:00:16Z', model: 'model-a', content: 'All set.' },
    ]);

    const completions = evs.filter((e) => e.body.t === 'turn.completed').map((e) => e.body);
    expect(completions).toEqual([
      expect.objectContaining({ turnId: 'o:ag123456:s0', status: 'interrupted' }),
      expect.objectContaining({ turnId: 'o:ag123456:s2', status: 'interrupted' }),
      expect.objectContaining({ turnId: 'o:ag123456:s7', status: 'completed' }),
    ]);
    for (const c of completions) expect(c).not.toHaveProperty('error');
    expect(evs.filter((e) => e.body.t === 'notice')).toHaveLength(0);
    // Canceled PLANNER_RESPONSE does not emit item.started for its unexecuted tool_calls.
    expect(evs.some((e) => e.body.t === 'item.started' && e.body.item.itemId === 'ag:ag123456:s1:t0')).toBe(false);
    // Canceled GENERIC tool step completes as skipped (not failed/completed).
    const skipped = evs.find((e) => e.body.t === 'item.completed' && e.body.item.itemId === 'ag:ag123456:s3:t0')!.body as { item: ItemSummary };
    expect(skipped.item.status).toBe('skipped');
  });

  it('emits structured request.opened + request.resolved (human/terminal) when ask_question completes', () => {
    const evs = parseLines([
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-07T01:01:00Z', content: '<USER_REQUEST>\nPick one\n</USER_REQUEST>' },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-07T01:01:01Z',
        tool_calls: [
          {
            name: 'ask_question',
            args: { questions: JSON.stringify([{ question: 'Pick a color', options: ['Red', 'Blue'], is_multi_select: false }]) },
          },
        ],
      },
      {
        step_index: 2,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-07T01:01:05Z',
        content: 'Created At: 2026-12-07T01:01:01Z\nCompleted At: 2026-12-07T01:01:05Z\nDuration: 4s\nA1: Blue',
      },
      { step_index: 3, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', created_at: '2026-12-07T01:01:06Z', content: 'You picked Blue.' },
    ]);

    const opened = evs.find((e) => e.body.t === 'request.opened')!;
    const resolved = evs.find((e) => e.body.t === 'request.resolved')!;
    expect(opened.body).toMatchObject({
      t: 'request.opened',
      requestId: 'q:ag123456:s2',
      kind: 'question',
      title: 'Pick a color',
      questions: [{ id: 'q0', text: 'Pick a color', options: [{ label: 'Red' }, { label: 'Blue' }] }],
      allowedDecisions: [],
    });
    expect(resolved.body).toEqual({
      t: 'request.resolved',
      requestId: 'q:ag123456:s2',
      decision: { kind: 'answer', answers: { q0: 'Blue' } },
      by: { kind: 'human', where: 'terminal' },
    });

    // Skipped invalid question entry preserves original A2 -> q1 alignment and drops out-of-range labels.
    const evsAligned = parseLines([
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', created_at: '2026-12-07T01:02:00Z', content: '<USER_REQUEST>\nAnswer\n</USER_REQUEST>' },
      {
        step_index: 1,
        source: 'MODEL',
        type: 'PLANNER_RESPONSE',
        status: 'DONE',
        created_at: '2026-12-07T01:02:01Z',
        tool_calls: [
          {
            name: 'ask_question',
            args: { questions: JSON.stringify([{ question: '' }, { question: 'Second question', options: ['Yes', 'No'] }]) },
          },
        ],
      },
      {
        step_index: 2,
        source: 'MODEL',
        type: 'GENERIC',
        status: 'DONE',
        created_at: '2026-12-07T01:02:02Z',
        content: 'A2: Yes\nA9: Out of range',
      },
    ]);
    expect(evsAligned.find((e) => e.body.t === 'request.resolved')!.body).toEqual({
      t: 'request.resolved',
      requestId: 'q:ag123456:s2',
      decision: { kind: 'answer', answers: { q1: 'Yes' } },
      by: { kind: 'human', where: 'terminal' },
    });
  });

  it('a reply agy cut carries the item id session.item.full resolves against transcript_full.jsonl (#aio-agy-full-reply)', () => {
    const cutContent = 'Here is the fix:\n```ts\nexport const answer = 1;\n<truncated 4096 bytes>';
    const events = parseLines([
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\nFix it\n</USER_REQUEST>' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', model: 'agy-model-alpha', content: cutContent, truncated_fields: ['content'] },
    ]);
    const snap = events.find((e) => e.body.t === 'text.snapshot')!;
    expect(snap.body).toMatchObject({ t: 'text.snapshot', final: true, text: cutContent });
    // Named so a client can fetch the whole through `session.item.full` (`item-full.ts`'s `res` reader).
    expect(snap.itemId).toBe('ag:ag123456:s1:res');
  });

  it('a reply agy did not cut carries no item id (replies agy did not cut are unchanged)', () => {
    const events = parseLines([
      { step_index: 0, source: 'USER_EXPLICIT', type: 'USER_INPUT', status: 'DONE', content: '<USER_REQUEST>\nSay hi\n</USER_REQUEST>' },
      { step_index: 1, source: 'MODEL', type: 'PLANNER_RESPONSE', status: 'DONE', model: 'agy-model-alpha', content: 'Hi there.' },
    ]);
    const snap = events.find((e) => e.body.t === 'text.snapshot')!;
    expect(snap.body).toEqual({ t: 'text.snapshot', final: true, text: 'Hi there.', model: 'agy-model-alpha' });
    expect(snap.itemId).toBeUndefined();
  });
});
