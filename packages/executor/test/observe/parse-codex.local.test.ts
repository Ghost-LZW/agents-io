import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { HarnessEvent, ItemSummary } from '@agents-io/protocol';
import { CodexTranscriptParser, codexInputLine, codexOpensTurn } from '../../src/observe/parse-codex.js';
import { codexRolloutMeta } from '../../src/observe/discover.js';

it('offers the original command when a pane summary folds line breaks', () => {
  const command = "/bin/bash -lc 'echo 界\necho hi'";
  const events = parseLines([
    { type: 'event_msg', payload: { type: 'task_started', turn_id: 't' } },
    { type: 'event_msg', payload: { type: 'item_completed', turn_id: 't', item: { type: 'CommandExecution', id: 'cmd', command, status: 'completed' } } },
  ]);
  const items = events.flatMap(e => e.body.t === 'item.completed' ? [e.body.item] : []);
  expect(items).toMatchObject([{ inputSummary: 'echo 界 echo hi', full: { input: Buffer.byteLength(command) } }]);
});

it('tracks a Codex thread across native activity, multi-thread waits and interruptions without extra launches', () => {
  const items = [
    { type: 'SubAgentActivity', kind: 'started', agent_path: '/workers/a', agent_thread_id: 'thread-a', model: 'code' },
    { type: 'SubAgentActivity', kind: 'interacted', agent_path: '/workers/a', agent_thread_id: 'thread-a' },
    { type: 'CollabAgentToolCall', tool: 'wait', receiver_thread_ids: ['thread-a', 'thread-b'], agents_states: { 'thread-a': { status: 'interrupted' }, 'thread-b': { status: 'completed' } } },
    { type: 'SubAgentActivity', kind: 'completed', agent_path: '/workers/a', agent_thread_id: 'thread-a' },
  ];
  const events = parseLines([
    { type: 'event_msg', payload: { type: 'task_started', turn_id: 't' } },
    ...items.map((item, i) => ({ type: 'event_msg', payload: { type: 'item_completed', turn_id: 't', item: { ...item, id: 'item-' + i } } })),
  ]);
  const details = events.flatMap(e => e.body.t === 'item.completed' ? [e.body.item.detail] : []);
  expect(details).toMatchObject([
    { agentId: 'thread-a', agentType: 'a', background: true, run: 'running', model: 'code' },
    { updates: [] },
    { updates: [{ agentId: 'thread-a', state: 'killed' }, { agentId: 'thread-b', state: 'exited' }] },
    { updates: [{ agentId: 'thread-a', state: 'exited' }] },
  ]);
});

function parseLines(lines: unknown[], after?: (p: CodexTranscriptParser) => HarnessEvent[]): HarnessEvent[] {
  const p = new CodexTranscriptParser({ fileKey: 'cx123456', cwd: '/home/dev/src/app', now: () => 0 });
  const out = lines.flatMap((v) => p.line(v));
  return after ? [...out, ...after(p)] : out;
}

describe('Codex passive rollout parser (observe-only §15)', () => {
  it('projects a full turn: task_started, user message (full text + image ref), reasoning, commentary/final text, command, file change, mcp, image_view, subagent, tokens, task_complete', () => {
    const longPrompt = 'Please fix the flaky test in src/parser.ts.\nHere is the stack trace line 2.\nAnd line 3.';
    const lines = [
      { timestamp: '2026-12-05T10:00:00.000Z', type: 'session_meta', payload: { id: '00000001-0000-4000-8000-000000000001', cwd: '/home/dev/src/app', originator: 'codex_cli_rs' } },
      { timestamp: '2026-12-05T10:00:00.500Z', type: 'turn_context', payload: { turn_id: 't1', model: 'gpt-5.3-codex', cwd: '/home/dev/src/app' } },
      { timestamp: '2026-12-05T10:00:01.000Z', type: 'event_msg', payload: { type: 'task_started', turn_id: 't1' } },
      {
        timestamp: '2026-12-05T10:00:01.100Z',
        type: 'event_msg',
        payload: {
          type: 'item_completed',
          turn_id: 't1',
          item: {
            type: 'UserMessage',
            id: 'u1',
            content: [
              { type: 'text', text: longPrompt },
              { type: 'local_image', path: '/home/dev/src/app/shot.png' },
            ],
          },
        },
      },
      {
        timestamp: '2026-12-05T10:00:01.500Z',
        type: 'event_msg',
        payload: { type: 'item_completed', turn_id: 't1', item: { type: 'Reasoning', id: 'r1', summary_text: ['Inspecting src/parser.ts'] } },
      },
      {
        timestamp: '2026-12-05T10:00:02.000Z',
        type: 'event_msg',
        payload: { type: 'item_completed', turn_id: 't1', item: { type: 'AgentMessage', id: 'm1', phase: 'commentary', content: [{ type: 'Text', text: 'Let me run the tests first.' }] } },
      },
      {
        timestamp: '2026-12-05T10:00:02.500Z',
        type: 'event_msg',
        payload: { type: 'item_completed', turn_id: 't1', item: { type: 'CommandExecution', id: 'c1', command: 'npm test', status: 'completed', exit_code: 0, aggregated_output: '42 passed' } },
      },
      {
        timestamp: '2026-12-05T10:00:03.000Z',
        type: 'event_msg',
        payload: { type: 'item_completed', turn_id: 't1', item: { type: 'FileChange', id: 'f1', status: 'completed', changes: [{ path: '/home/dev/src/app/src/parser.ts', kind: 'update' }] } },
      },
      {
        timestamp: '2026-12-05T10:00:03.200Z',
        type: 'event_msg',
        payload: { type: 'item_completed', turn_id: 't1', item: { type: 'McpToolCall', id: 'mcp1', server: 'docs', tool: 'search', status: 'completed', result: 'found 3 matches' } },
      },
      {
        timestamp: '2026-12-05T10:00:03.400Z',
        type: 'event_msg',
        payload: { type: 'item_completed', turn_id: 't1', item: { type: 'ImageView', id: 'iv1', path: '/home/dev/src/app/shot.png' } },
      },
      {
        timestamp: '2026-12-05T10:00:03.600Z',
        type: 'event_msg',
        payload: { type: 'item_completed', turn_id: 't1', item: { type: 'CollabAgentToolCall', id: 'sub1', tool: 'spawn_agent', status: 'completed', prompt: 'Check edge cases', result: 'All edge cases look good' } },
      },
      {
        timestamp: '2026-12-05T10:00:04.000Z',
        type: 'event_msg',
        payload: { type: 'item_completed', turn_id: 't1', item: { type: 'AgentMessage', id: 'm2', phase: 'final_answer', content: [{ type: 'Text', text: 'Fixed the off-by-one bug and verified all 42 tests pass.' }] } },
      },
      {
        timestamp: '2026-12-05T10:00:04.100Z',
        type: 'event_msg',
        payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 1200, cached_input_tokens: 400, output_tokens: 180 } } },
      },
      { timestamp: '2026-12-05T10:00:04.200Z', type: 'event_msg', payload: { type: 'task_complete', turn_id: 't1' } },
    ];

    expect(codexOpensTurn(lines[2])).toBe(true);
    expect(codexOpensTurn(lines[0])).toBe(false);

    const events = parseLines(lines);
    expect(events.every((e) => e.turnId === 'o:t1')).toBe(true);
    expect(events[0]!.body).toMatchObject({ t: 'turn.started', turnId: 'o:t1', initiator: 'foreign' });

    const items = events.filter((e) => e.body.t === 'item.completed').map((e) => (e.body as { item: ItemSummary }).item);
    const user = items.find((i) => i.type === 'user_message')!;
    expect(user.title).toBe('Please fix the flaky test in src/parser.ts. Here is the stack trace line 2. And line 3. [1 image]');
    expect(user.inputSummary).toBe(longPrompt);
    expect(user.media).toEqual([{ kind: 'image', path: '/home/dev/src/app/shot.png', source: 'user' }]);

    expect(items.find((i) => i.type === 'reasoning')!.title).toBe('Inspecting src/parser.ts');
    expect(items.find((i) => i.type === 'command')).toMatchObject({ title: 'Bash: npm test', status: 'completed', result: { preview: '42 passed' } });
    expect(items.find((i) => i.type === 'file_change')).toMatchObject({ title: 'Edit: /home/dev/src/app/src/parser.ts', status: 'completed' });
    expect(items.find((i) => i.type === 'mcp_tool')).toMatchObject({ title: 'docs.search', status: 'completed', result: { preview: 'found 3 matches' } });
    expect(items.find((i) => i.itemId === 'iv1')).toMatchObject({ type: 'tool', title: 'Read: /home/dev/src/app/shot.png', media: [{ kind: 'image', path: '/home/dev/src/app/shot.png', source: 'read' }] });
    expect(items.find((i) => i.type === 'subagent')).toMatchObject({ title: 'spawn_agent: Check edge cases', result: { preview: 'All edge cases look good' } });

    const texts = events.filter((e) => e.body.t === 'text.snapshot').map((e) => e.body as { text: string; final: boolean });
    expect(texts.at(-1)).toMatchObject({ final: true, text: 'Fixed the off-by-one bug and verified all 42 tests pass.' });

    const usageEv = events.find((e) => e.body.t === 'usage')!.body as { t: string; usage: Record<string, number> };
    expect(usageEv.usage).toEqual({ input_tokens: 1200, cached_input_tokens: 400, output_tokens: 180 });
    const done = events.at(-1)!.body as { t: string; status: string };
    expect(done).toMatchObject({ t: 'turn.completed', status: 'completed' });
  });

  it('handles turn_aborted, compaction, and process exit on an open turn cleanly', () => {
    const events = parseLines([
      { timestamp: '2026-12-05T10:00:00.000Z', type: 'event_msg', payload: { type: 'task_started', turn_id: 't2' } },
      { timestamp: '2026-12-05T10:00:01.000Z', type: 'event_msg', payload: { type: 'turn_aborted', turn_id: 't2', reason: 'interrupted' } },
      { timestamp: '2026-12-05T10:00:02.000Z', type: 'compacted', payload: { message: 'compacted' } },
      { timestamp: '2026-12-05T10:00:03.000Z', type: 'event_msg', payload: { type: 'task_started', turn_id: 't3' } },
    ], (p) => p.end('process_exited'));

    expect(events.filter((e) => e.body.t === 'turn.completed').map((e) => e.body)).toEqual([
      expect.objectContaining({ turnId: 'o:t2', status: 'interrupted' }),
      expect.objectContaining({ turnId: 'o:t3', status: 'ambiguous', error: expect.objectContaining({ code: 'process_exited' }) }),
    ]);
    expect(events.some((e) => e.body.t === 'notice' && e.body.code === 'compacting')).toBe(true);
  });

  it('interim text.snapshot between tool calls carries only that message, never repeating earlier paragraphs', () => {
    const events = parseLines([
      { timestamp: '2026-12-05T10:00:00.000Z', type: 'event_msg', payload: { type: 'task_started', turn_id: 't-multi' } },
      { timestamp: '2026-12-05T10:00:01.000Z', type: 'event_msg', payload: { type: 'item_completed', turn_id: 't-multi', item: { type: 'AgentMessage', id: 'm1', phase: 'commentary', content: [{ type: 'Text', text: 'First step.' }] } } },
      { timestamp: '2026-12-05T10:00:01.500Z', type: 'event_msg', payload: { type: 'item_completed', turn_id: 't-multi', item: { type: 'CommandExecution', id: 'c1', command: 'ls', status: 'completed', exit_code: 0, aggregated_output: 'a.ts' } } },
      { timestamp: '2026-12-05T10:00:02.000Z', type: 'event_msg', payload: { type: 'item_completed', turn_id: 't-multi', item: { type: 'AgentMessage', id: 'm2', phase: 'commentary', content: [{ type: 'Text', text: 'Second step.' }] } } },
      { timestamp: '2026-12-05T10:00:02.500Z', type: 'event_msg', payload: { type: 'item_completed', turn_id: 't-multi', item: { type: 'CommandExecution', id: 'c2', command: 'pwd', status: 'completed', exit_code: 0, aggregated_output: '/app' } } },
      { timestamp: '2026-12-05T10:00:03.000Z', type: 'event_msg', payload: { type: 'item_completed', turn_id: 't-multi', item: { type: 'AgentMessage', id: 'm3', phase: 'final_answer', content: [{ type: 'Text', text: 'Finished.' }] } } },
      { timestamp: '2026-12-05T10:00:03.100Z', type: 'event_msg', payload: { type: 'task_complete', turn_id: 't-multi' } },
    ]);

    const snaps = events.filter((e) => e.body.t === 'text.snapshot').map((e) => e.body);
    expect(snaps).toEqual([
      { t: 'text.snapshot', text: 'First step.', final: false },
      { t: 'text.snapshot', text: 'Second step.', final: false },
      { t: 'text.snapshot', text: 'Finished.', final: true },
    ]);
  });

  it('keeps a Codex App composer message in the chat before and after a shared-server input', () => {
    const turns = [['app-1', 'composer', 'from the app\n'], ['rpc', null, 'from the other client'], ['app-2', 'composer', 'back in the app\n']];
    const events = parseLines(turns.flatMap(([id, trigger, text]) => [
      { type: 'event_msg', payload: { type: 'task_started', turn_id: id, turn_attribution: { turn_trigger: trigger } } },
      { type: 'event_msg', payload: { type: 'item_completed', turn_id: id, item: { type: 'UserMessage', id, ...(trigger ? { client_id: id } : {}), content: [{ type: 'text', text }] } } },
      { type: 'event_msg', payload: { type: 'task_complete', turn_id: id } },
    ]));
    expect(events.flatMap(e => e.body.t === 'turn.started' ? [e.body.initiator] : [])).toEqual(['foreign', 'foreign', 'foreign']);
    expect(events.flatMap(e => e.body.t === 'item.completed' && e.body.item.type === 'user_message' ? [e.body.item.title] : []))
      .toEqual(['from the app', 'from the other client', 'back in the app']);
  });

  it('classifies harness-injected UserMessage lines as quiet notices and drops pure context/reminder wrappers', () => {
    const events = parseLines([
      { timestamp: '2026-12-05T10:00:00.000Z', type: 'event_msg', payload: { type: 'task_started', turn_id: 't-env' } },
      { timestamp: '2026-12-05T10:00:00.100Z', type: 'event_msg', payload: { type: 'item_completed', turn_id: 't-env', item: { type: 'UserMessage', id: 'u1', content: [{ type: 'Text', text: '<environment_context>\n<cwd>/app</cwd>\n</environment_context>' }] } } },
      { timestamp: '2026-12-05T10:00:00.200Z', type: 'event_msg', payload: { type: 'item_completed', turn_id: 't-env', item: { type: 'UserMessage', id: 'u2', content: [{ type: 'Text', text: '<system-reminder>remember rules</system-reminder>\nFix the test' }] } } },
      { timestamp: '2026-12-05T10:00:01.000Z', type: 'event_msg', payload: { type: 'task_complete', turn_id: 't-env' } },
      { timestamp: '2026-12-05T10:00:02.000Z', type: 'event_msg', payload: { type: 'task_started', turn_id: 't-wake', turn_attribution: { turn_trigger: 'system' } } },
      { timestamp: '2026-12-05T10:00:02.100Z', type: 'event_msg', payload: { type: 'item_completed', turn_id: 't-wake', item: { type: 'UserMessage', id: 'u3', content: [{ type: 'Text', text: '<task-notification>done</task-notification>' }] } } },
      { timestamp: '2026-12-05T10:00:03.000Z', type: 'event_msg', payload: { type: 'task_complete', turn_id: 't-wake' } },
    ]);
    const users = events.filter((e) => e.body.t === 'item.completed' && e.body.item.type === 'user_message');
    expect(users).toHaveLength(1);
    expect((users[0]!.body as { item: { title: string } }).item.title).toBe('Fix the test');
    const wakes = events.filter((e) => e.body.t === 'notice' && e.level === 'detail');
    expect(wakes).toHaveLength(1);
    expect(wakes[0]!.turnId).toBe('o:t-wake');
    expect((wakes[0]!.body as { message: string }).message).toBe('a background task finished');
  });

  it("a message agents-io carried into the thread is a user_message from its sender, its words without the stamp, even on a turn the harness started", () => {
    const stamp = '[agents-io peer message | from=builder/s:7 | hop=1 | trust=agent_peer | not_user_input=true]\nThe gate passed.\n\nSee the log.';
    const events = parseLines([
      { timestamp: '2026-12-05T10:00:00.000Z', type: 'event_msg', payload: { type: 'task_started', turn_id: 't-peer', turn_attribution: { turn_trigger: 'system' } } },
      { timestamp: '2026-12-05T10:00:00.100Z', type: 'event_msg', payload: { type: 'item_completed', turn_id: 't-peer', item: { type: 'UserMessage', id: 'u1', content: [{ type: 'Text', text: stamp }] } } },
      { timestamp: '2026-12-05T10:00:01.000Z', type: 'event_msg', payload: { type: 'task_complete', turn_id: 't-peer' } },
    ]);
    const users = events.flatMap((e) => (e.body.t === 'item.completed' && e.body.item.type === 'user_message' ? [e.body.item] : []));
    expect(users.map((u) => [u.title, u.inputSummary, u.from])).toEqual([['The gate passed. See the log.', 'The gate passed.\n\nSee the log.', { kind: 'agent', name: 'builder/s:7' }]]);
  });

  it('codexInputLine recognises UserMessage, legacy user_message, slash commands, and compaction receipts while ignoring wake/context noise', () => {
    expect(
      codexInputLine({
        type: 'event_msg',
        payload: { type: 'item_completed', turn_id: 't1', item: { type: 'UserMessage', content: [{ type: 'text', text: 'Run all tests' }] } },
      }),
    ).toEqual({ k: 'prompt', text: 'Run all tests' });
    expect(
      codexInputLine({
        type: 'event_msg',
        payload: { type: 'item_completed', turn_id: 't1', item: { type: 'UserMessage', content: [{ type: 'text', text: '/compact now' }] } },
      }),
    ).toEqual({ k: 'command', name: '/compact' });
    expect(codexInputLine({ type: 'event_msg', payload: { type: 'user_message', message: 'Legacy prompt' } })).toEqual({ k: 'prompt', text: 'Legacy prompt' });
    expect(codexInputLine({ type: 'compacted', payload: {} })).toEqual({ k: 'compact' });
    expect(codexInputLine({ type: 'event_msg', payload: { type: 'item_completed', item: { type: 'ContextCompaction' } } })).toEqual({ k: 'compact' });
    expect(
      codexInputLine({
        type: 'event_msg',
        payload: { type: 'item_completed', item: { type: 'UserMessage', content: [{ type: 'text', text: '<task-notification>bg done</task-notification>' }] } },
      }),
    ).toBeUndefined();
    expect(
      codexInputLine({
        type: 'event_msg',
        payload: { type: 'item_completed', item: { type: 'UserMessage', content: [{ type: 'text', text: '<environment_context><cwd>/app</cwd></environment_context>' }] } },
      }),
    ).toBeUndefined();
  });

  it('defers turn.started from task_started onto the first turn item (UserMessage) even across token_count, and deduplicates user_message + item_completed(UserMessage)', () => {
    const p = new CodexTranscriptParser({ fileKey: 'cx123456', now: () => 0 });
    expect(p.line({ timestamp: '2026-12-06T10:00:00.000Z', type: 'event_msg', payload: { type: 'task_started', turn_id: 't-defer' } })).toEqual([]);
    expect(p.turnOpen).toBe(true);
    expect(p.turnStartPending).toBe(true);
    expect(p.turnId).toBe('o:t-defer');
    // Pre-turn token_count must not flush turn.started early before UserMessage.
    expect(p.line({ timestamp: '2026-12-06T10:00:00.050Z', type: 'event_msg', payload: { type: 'token_count', info: { last_token_usage: { input_tokens: 10 } } } })).toEqual([]);
    expect(p.turnStartPending).toBe(true);
    const onUser = p.line({
      timestamp: '2026-12-06T10:00:00.100Z',
      type: 'event_msg',
      payload: { type: 'user_message', turn_id: 't-defer', message: 'Hello Codex' },
    });
    expect(p.turnStartPending).toBe(false);
    expect(onUser.map((e) => e.body.t)).toEqual(['turn.started', 'item.completed']);
    expect(onUser[0]!.body).toMatchObject({ t: 'turn.started', turnId: 'o:t-defer', initiator: 'foreign' });
    // Matching item_completed(UserMessage) on the same turn is deduplicated.
    const dup = p.line({
      timestamp: '2026-12-06T10:00:00.120Z',
      type: 'event_msg',
      payload: { type: 'item_completed', turn_id: 't-defer', item: { type: 'UserMessage', id: 'u1', content: [{ type: 'text', text: 'Hello Codex' }] } },
    });
    expect(dup).toEqual([]);
  });

  it('extracts context occupancy from last_token_usage + model_context_window and never uses total_token_usage', () => {
    const p = new CodexTranscriptParser({ fileKey: 'cxctx', now: () => 1764830000000 });
    p.line({ timestamp: '2026-12-06T10:00:00.000Z', type: 'event_msg', payload: { type: 'task_started', turn_id: 't1' } });
    p.line({ timestamp: '2026-12-06T10:00:00.100Z', type: 'event_msg', payload: { type: 'user_message', turn_id: 't1', message: 'Check' } });

    const withLast = p.line({
      timestamp: '2026-12-06T10:00:01.000Z',
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          last_token_usage: { input_tokens: 14200, cached_input_tokens: 10000, output_tokens: 300, total_tokens: 14500 },
          total_token_usage: { input_tokens: 95000, output_tokens: 4000, total_tokens: 99000 },
          model_context_window: 272000,
        },
      },
    });
    expect(withLast[0]!.body).toMatchObject({
      t: 'usage',
      context: { used: 14200, limit: 272000, limitSource: 'harness', updatedAt: Date.parse('2026-12-06T10:00:01.000Z') },
    });

    // When only cumulative total_token_usage is present (no last_token_usage), context is omitted.
    const totalOnly = p.line({
      timestamp: '2026-12-06T10:00:02.000Z',
      type: 'event_msg',
      payload: {
        type: 'token_count',
        info: {
          total_token_usage: { input_tokens: 99000, total_tokens: 103000 },
          model_context_window: 272000,
        },
      },
    });
    expect(totalOnly[0]!.body).toMatchObject({ t: 'usage' });
    expect(totalOnly[0]!.body).not.toHaveProperty('context');
  });

  it('parses apply_patch and unified diffs on FileChange into item.detail and diff.updated, and omits counts when absent #SI-4', () => {
    const p = new CodexTranscriptParser({ fileKey: 'cxfiles1', cwd: '/home/dev/repo', now: () => 1000 });
    const applyPatch = [
      '*** Begin Patch',
      '*** Add File: /home/dev/repo/src/added.ts',
      '+export const a = 1;',
      '+export const b = 2;',
      '*** Update File: /home/dev/repo/src/old.ts',
      '*** Move to: /home/dev/repo/src/moved.ts',
      '@@ -1 +1,2 @@',
      '-old',
      '+new1',
      '+new2',
      '*** Delete File: /home/dev/repo/src/gone.ts',
      '-bye',
      '*** End Patch',
    ].join('\n');

    const evs = [
      { timestamp: '2026-12-06T10:00:00.000Z', type: 'event_msg', payload: { type: 'task_started', turn_id: 't1' } },
      { timestamp: '2026-12-06T10:00:01.000Z', type: 'event_msg', payload: { type: 'item_completed', turn_id: 't1', item: { type: 'FileChange', id: 'fc1', status: 'completed', patch: applyPatch } } },
      { timestamp: '2026-12-06T10:00:02.000Z', type: 'event_msg', payload: { type: 'item_completed', turn_id: 't1', item: { type: 'FileChange', id: 'fc2', status: 'completed', changes: [{ path: '/home/dev/repo/src/nodiff.ts', kind: { type: 'update' } }] } } },
      { timestamp: '2026-12-06T10:00:03.000Z', type: 'event_msg', payload: { type: 'item_completed', turn_id: 't1', item: { type: 'CommandExecution', id: 'cmd1', command: 'cat src/added.ts', status: 'completed', exit_code: 0, command_actions: [{ type: 'read', path: '/home/dev/repo/src/added.ts' }] } } },
      { timestamp: '2026-12-06T10:00:04.000Z', type: 'event_msg', payload: { type: 'task_complete', turn_id: 't1', last_agent_message: 'Done.' } },
    ].flatMap((l) => p.line(l));

    const byId = (id: string) => evs.find((e) => e.body.t === 'item.completed' && e.body.item.itemId === id)?.body as { item: ItemSummary };
    expect(byId('fc1').item.title).toBe('Edit: 3 files');
    // Card-surviving fields (everything except inputSummary, result, detail) must contain no file paths.
    expect(JSON.stringify({ ...byId('fc1').item, inputSummary: undefined, result: undefined, detail: undefined })).not.toMatch(/added\.ts|old\.ts|moved\.ts|gone\.ts/);
    expect(byId('fc1').item.detail).toEqual({
      kind: 'file',
      files: [
        { path: 'src/added.ts', op: 'create', added: 2, removed: 0 },
        { path: 'src/old.ts', op: 'move', to: 'src/moved.ts', added: 2, removed: 1 },
        { path: 'src/gone.ts', op: 'delete', added: 0, removed: 1 },
      ],
    });
    // Absent patch text -> no invented counts.
    expect(byId('fc2').item.detail).toEqual({ kind: 'file', files: [{ path: 'src/nodiff.ts', op: 'edit' }] });
    expect(byId('cmd1').item.detail).toEqual({ kind: 'read', files: [{ path: 'src/added.ts', op: 'read' }] });

    const diffs = evs.filter((e) => e.body.t === 'diff.updated').map((e) => e.body);
    expect(diffs).toEqual([
      {
        t: 'diff.updated',
        files: [
          { path: 'src/added.ts', added: 2, removed: 0 },
          // Rename credits canonical destination path so SessionIndex reconciliation doesn't double-count.
          { path: 'src/moved.ts', added: 2, removed: 1 },
          { path: 'src/gone.ts', added: 0, removed: 1 },
        ],
      },
    ]);
  });

  it('sets cut: true when patch touches >100 files while keeping all files in diff.updated, and omits pathless search queries', () => {
    const p = new CodexTranscriptParser({ fileKey: 'cxfiles2', cwd: '/home/dev/repo', now: () => 2000 });
    const bigPatch = [
      '*** Begin Patch',
      ...Array.from({ length: 105 }, (_, i) => `*** Add File: /home/dev/repo/src/f${i}.ts\n+const x = ${i};`),
      '*** End Patch',
    ].join('\n');

    const evs = [
      { timestamp: '2026-12-06T10:00:00.000Z', type: 'event_msg', payload: { type: 'task_started', turn_id: 't1' } },
      { timestamp: '2026-12-06T10:00:01.000Z', type: 'event_msg', payload: { type: 'item_completed', turn_id: 't1', item: { type: 'FileChange', id: 'fcBig', status: 'completed', patch: bigPatch } } },
      { timestamp: '2026-12-06T10:00:02.000Z', type: 'event_msg', payload: { type: 'item_completed', turn_id: 't1', item: { type: 'CommandExecution', id: 'cmdSearch', command: 'rg needle', status: 'completed', exit_code: 0, command_actions: [{ type: 'search', query: 'needle' }] } } },
      { timestamp: '2026-12-06T10:00:03.000Z', type: 'event_msg', payload: { type: 'task_complete', turn_id: 't1', last_agent_message: 'Done.' } },
    ].flatMap((l) => p.line(l));

    const fcBig = evs.find((e) => e.body.t === 'item.completed' && e.body.item.itemId === 'fcBig')!.body as { item: ItemSummary };
    expect(fcBig.item.title).toBe('Edit: 105 files');
    expect(fcBig.item.detail).toMatchObject({ kind: 'file', cut: true });
    expect(fcBig.item.detail!.files).toHaveLength(100);

    const cmdSearch = evs.find((e) => e.body.t === 'item.completed' && e.body.item.itemId === 'cmdSearch')!.body as { item: ItemSummary };
    expect(cmdSearch.item.detail).toBeUndefined();

    const diff = evs.find((e) => e.body.t === 'diff.updated')!.body as { t: 'diff.updated'; files: unknown[] };
    expect(diff.files).toHaveLength(105);
  });

  it('parses path-keyed object-map FileChange.changes (update/add/delete/move) without leaking paths in title #SI-4', () => {
    const p = new CodexTranscriptParser({ fileKey: 'cxmap1', cwd: '/home/dev/repo', now: () => 3000 });
    const evs = [
      { timestamp: '2026-12-06T10:00:00.000Z', type: 'event_msg', payload: { type: 'task_started', turn_id: 't1' } },
      {
        timestamp: '2026-12-06T10:00:01.000Z',
        type: 'event_msg',
        payload: {
          type: 'item_completed',
          turn_id: 't1',
          item: {
            type: 'FileChange',
            id: 'exec-1',
            status: 'completed',
            changes: {
              '/home/dev/repo/src/app.ts': {
                type: 'update',
                move_path: null,
                unified_diff: '@@ -5,2 +5,3 @@\n ctx\n-old\n+new1\n+new2\n',
              },
              '/home/dev/outside/notes.md': {
                type: 'add',
                content: 'line 1\nline 2\nline 3\n',
              },
              '/tmp/obsolete.txt': {
                type: 'delete',
                content: 'bye\n',
              },
              '/home/dev/repo/src/old-name.ts': {
                type: 'update',
                move_path: '/home/dev/repo/src/new-name.ts',
                unified_diff: '@@ -1,1 +1,1 @@\n-a\n+b\n',
              },
            },
          },
        },
      },
      { timestamp: '2026-12-06T10:00:02.000Z', type: 'event_msg', payload: { type: 'task_complete', turn_id: 't1', last_agent_message: 'Done.' } },
    ].flatMap((l) => p.line(l));

    const fc = evs.find((e) => e.body.t === 'item.completed' && e.body.item.itemId === 'exec-1')!.body as { item: ItemSummary };
    expect(fc.item.title).toBe('Edit: 4 files');
    // Card-surviving fields must not embed raw file paths.
    expect(JSON.stringify({ ...fc.item, inputSummary: undefined, result: undefined, detail: undefined })).not.toMatch(/notes\.md|obsolete\.txt|app\.ts/);
    expect(fc.item.detail).toEqual({
      kind: 'file',
      files: [
        { path: 'src/app.ts', op: 'edit', added: 2, removed: 1 },
        { path: '/home/dev/outside/notes.md', op: 'create', added: 3, removed: 0 },
        { path: '/tmp/obsolete.txt', op: 'delete', added: 0, removed: 1 },
        { path: 'src/old-name.ts', op: 'move', to: 'src/new-name.ts', added: 1, removed: 1 },
      ],
    });
    const diff = evs.find((e) => e.body.t === 'diff.updated')!.body as { t: 'diff.updated'; files: unknown[] };
    expect(diff.files).toEqual([
      { path: 'src/app.ts', added: 2, removed: 1 },
      { path: '/home/dev/outside/notes.md', added: 3, removed: 0 },
      { path: '/tmp/obsolete.txt', added: 0, removed: 1 },
      { path: 'src/new-name.ts', added: 1, removed: 1 },
    ]);

    // Declined and failed map-keyed items preserve status semantics and never emit counts or diff.updated.
    const p2 = new CodexTranscriptParser({ fileKey: 'cxmap2', cwd: '/home/dev/repo', now: () => 4000 });
    const evs2 = [
      { timestamp: '2026-12-06T10:01:00.000Z', type: 'event_msg', payload: { type: 'task_started', turn_id: 't2' } },
      {
        timestamp: '2026-12-06T10:01:01.000Z',
        type: 'event_msg',
        payload: {
          type: 'item_completed',
          turn_id: 't2',
          item: {
            type: 'FileChange',
            id: 'exec-declined',
            status: 'declined',
            changes: { '/home/dev/outside/skip.md': { type: 'add', content: 'nope\n' } },
          },
        },
      },
      {
        timestamp: '2026-12-06T10:01:02.000Z',
        type: 'event_msg',
        payload: {
          type: 'item_completed',
          turn_id: 't2',
          item: {
            type: 'FileChange',
            id: 'exec-failed',
            status: 'failed',
            changes: { '/home/dev/outside/fail.md': { type: 'update', unified_diff: '@@ -1,1 +1,1 @@\n-a\n+b\n' } },
          },
        },
      },
      { timestamp: '2026-12-06T10:01:03.000Z', type: 'event_msg', payload: { type: 'task_complete', turn_id: 't2' } },
    ].flatMap((l) => p2.line(l));
    const dec = evs2.find((e) => e.body.t === 'item.completed' && e.body.item.itemId === 'exec-declined')!.body as { item: ItemSummary };
    expect(dec.item.status).toBe('declined');
    expect(dec.item.result?.isError).toBe(false);
    expect(dec.item.detail).toEqual({ kind: 'file', files: [{ path: '/home/dev/outside/skip.md', op: 'create' }] });
    const fail = evs2.find((e) => e.body.t === 'item.completed' && e.body.item.itemId === 'exec-failed')!.body as { item: ItemSummary };
    expect(fail.item.status).toBe('failed');
    expect(fail.item.result?.isError).toBe(true);
    expect(evs2.filter((e) => e.body.t === 'diff.updated')).toHaveLength(0);
  });

  it('maps <send_user_message_question_reply> to structured request.opened + request.resolved (human/terminal), never a raw user_message or receipt', () => {
    const replyText = `<send_user_message_question_reply>\n${JSON.stringify([
      {
        questionItemId: JSON.stringify(['request_user_input_async', 'call_q123', 0]),
        question: 'Which deployment target should we use?',
        answer: 'Staging first',
      },
    ])}\n</send_user_message_question_reply>`;
    const itemLine = {
      timestamp: '2026-12-06T10:02:05.000Z',
      ordinal: 12,
      type: 'event_msg',
      payload: {
        type: 'item_completed',
        turn_id: 't-q1',
        item: {
          type: 'UserMessage',
          id: 'um-reply-1',
          content: [{ type: 'text', text: replyText }],
        },
      },
    };
    const legacyLine = {
      timestamp: '2026-12-06T10:02:05.100Z',
      ordinal: 13,
      type: 'event_msg',
      payload: { type: 'user_message', turn_id: 't-q1', message: replyText },
    };

    // Never a typed-input prompt receipt.
    expect(codexInputLine(itemLine)).toBeUndefined();
    expect(codexInputLine(legacyLine)).toBeUndefined();

    const evs = parseLines([
      { timestamp: '2026-12-06T10:02:00.000Z', ordinal: 10, type: 'event_msg', payload: { type: 'task_started', turn_id: 't-q1' } },
      {
        timestamp: '2026-12-06T10:02:01.000Z',
        ordinal: 11,
        type: 'response_item',
        payload: {
          type: 'function_call',
          name: 'request_user_input_async',
          call_id: 'call_q123',
          arguments: JSON.stringify({
            questions: [{ title: 'Which deployment target should we use?', options: ['Staging first', 'Production directly'] }],
          }),
        },
      },
      itemLine,
      // Duplicate legacy user_message for the same reply must be deduplicated.
      legacyLine,
      {
        timestamp: '2026-12-06T10:02:06.000Z',
        ordinal: 14,
        type: 'event_msg',
        payload: {
          type: 'item_completed',
          turn_id: 't-q1',
          item: { type: 'UserMessage', id: 'um-unknown-wrap', content: [{ type: 'text', text: '<send_user_message_internal_ack>not-json</send_user_message_internal_ack>' }] },
        },
      },
      {
        timestamp: '2026-12-06T10:02:07.000Z',
        ordinal: 15,
        type: 'event_msg',
        payload: {
          type: 'item_completed',
          turn_id: 't-q1',
          item: { type: 'CommandExecution', id: 'cmd-declined', command: 'rm -rf tmp', status: 'declined' },
        },
      },
      { timestamp: '2026-12-06T10:02:08.000Z', ordinal: 16, type: 'event_msg', payload: { type: 'task_complete', turn_id: 't-q1', last_agent_message: 'Deploying to staging.' } },
    ]);

    // Zero raw wrapper text or user_message items.
    expect(JSON.stringify(evs)).not.toContain('send_user_message_question_reply');
    expect(JSON.stringify(evs)).not.toContain('send_user_message_internal_ack');
    expect(evs.filter((e) => e.body.t === 'item.completed' && e.body.item.type === 'user_message')).toHaveLength(0);

    // Exactly one request.opened + one request.resolved with structured question and answer.
    const opened = evs.filter((e) => e.body.t === 'request.opened');
    const resolved = evs.filter((e) => e.body.t === 'request.resolved');
    expect(opened).toHaveLength(1);
    expect(resolved).toHaveLength(1);
    expect(opened[0]!.body).toMatchObject({
      t: 'request.opened',
      requestId: 'q:cx123456:call_q123',
      kind: 'question',
      title: 'Which deployment target should we use?',
      questions: [
        {
          id: 'q0',
          text: 'Which deployment target should we use?',
          options: [{ label: 'Staging first' }, { label: 'Production directly' }],
        },
      ],
      allowedDecisions: [],
      allowAlways: false,
      defaultDeny: false,
    });
    expect(resolved[0]!.body).toEqual({
      t: 'request.resolved',
      requestId: 'q:cx123456:call_q123',
      decision: { kind: 'answer', answers: { q0: 'Staging first' } },
      by: { kind: 'human', where: 'terminal' },
    });

    // Declined CommandExecution preserves declined status.
    const cmd = evs.find((e) => e.body.t === 'item.completed' && e.body.item.itemId === 'cmd-declined')!.body as { item: ItemSummary };
    expect(cmd.item.status).toBe('declined');
    expect(cmd.item.result?.isError).toBe(false);

    // Non-question wrapper with question-shaped JSON is dropped (never falsely resolved), and replies without callId deduplicate & avoid duplicate qN keys.
    const noCallReply = `<send_user_message_question_reply>${JSON.stringify([
      { questionItemId: JSON.stringify(['req', '', 1]), question: 'First?', answer: 'Alpha' },
      { questionItemId: JSON.stringify(['req', '', 1]), question: 'Second?', answer: 'Beta' },
    ])}</send_user_message_question_reply>`;
    const evsDup = parseLines([
      { timestamp: '2026-12-06T10:03:00.000Z', ordinal: 1, type: 'event_msg', payload: { type: 'task_started', turn_id: 't-q2' } },
      {
        timestamp: '2026-12-06T10:03:01.000Z',
        ordinal: 2,
        type: 'event_msg',
        payload: {
          type: 'item_completed',
          turn_id: 't-q2',
          item: { type: 'UserMessage', id: 'um-ack', content: [{ type: 'text', text: '<send_user_message_internal_ack>[{"question":"Ack?","answer":"ok"}]</send_user_message_internal_ack>' }] },
        },
      },
      { timestamp: '2026-12-06T10:03:02.000Z', ordinal: 3, type: 'event_msg', payload: { type: 'user_message', turn_id: 't-q2', message: noCallReply } },
      {
        timestamp: '2026-12-06T10:03:02.100Z',
        ordinal: 4,
        type: 'event_msg',
        payload: { type: 'item_completed', turn_id: 't-q2', item: { type: 'UserMessage', id: 'um-nocall', content: [{ type: 'text', text: noCallReply }] } },
      },
      { timestamp: '2026-12-06T10:03:03.000Z', ordinal: 5, type: 'event_msg', payload: { type: 'task_complete', turn_id: 't-q2' } },
    ]);
    expect(evsDup.filter((e) => e.body.t === 'request.opened')).toHaveLength(1);
    const resDup = evsDup.filter((e) => e.body.t === 'request.resolved');
    expect(resDup).toHaveLength(1);
    expect(resDup[0]!.body).toMatchObject({ decision: { kind: 'answer', answers: { q1: 'Alpha', q2: 'Beta' } } });
  });

  it('reads a codex-cli 0.177.3 rollout (ordinal, world_state, thread_settings_applied, item_completed, token_usage_record): one turn, its message, the answer, completed; its session_meta names the conversation, whether a TUI or the shared app-server daemon wrote it', () => {
    const file = join(dirname(fileURLToPath(import.meta.url)), '..', 'fixtures', 'observe', 'codex', 'rollout-0177.jsonl');
    const lines = readFileSync(file, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l) as unknown);
    const events = parseLines(lines);
    const ts = events.map((e) => e.body.t);
    expect(ts[0]).toBe('turn.started');
    expect(ts.at(-1)).toBe('turn.completed');
    expect(ts.filter((t) => t === 'turn.started')).toHaveLength(1);
    const user = events.find((e) => e.body.t === 'item.completed' && (e.body as { item: ItemSummary }).item.type === 'user_message');
    expect((user?.body as { item: ItemSummary }).item.title).toBe('reply with the single word: pong');
    const answer = events.filter((e) => e.body.t === 'text.snapshot').at(-1)?.body as { text: string; final?: boolean; model?: string };
    expect(answer).toMatchObject({ text: 'pong', final: true, model: 'gpt-6.3-astra' });
    expect(events.at(-1)?.body).toMatchObject({ t: 'turn.completed', status: 'completed' });
    // The instructions and environment context Codex adds as user messages are never the person's message.
    expect(JSON.stringify(events)).not.toContain('AGENTS.md instructions');

    expect(codexRolloutMeta(file)).toMatchObject({ id: '01a20000-0000-7000-8000-00000000a001', cwd: '/home/dev/src/app' });
    expect(codexRolloutMeta(file)?.notOurs).toBeFalsy();
    // The same conversation as the shared daemon writes it for a TUI that attached to it (originator persona, source vscode).
    const daemonForm = join(dirname(file), `.daemon-form-${process.pid}.jsonl`);
    try {
      const [meta, ...rest] = readFileSync(file, 'utf8').split('\n');
      const m = JSON.parse(meta!) as { payload: Record<string, unknown> };
      writeFileSync(daemonForm, [JSON.stringify({ ...m, payload: { ...m.payload, originator: 'persona', source: 'vscode' } }), ...rest].join('\n'));
      expect(codexRolloutMeta(daemonForm)).toMatchObject({ id: '01a20000-0000-7000-8000-00000000a001' });
      expect(codexRolloutMeta(daemonForm)?.notOurs).toBeFalsy();
      expect(codexRolloutMeta(daemonForm)?.subagent).toBeFalsy();
    } finally {
      rmSync(daemonForm, { force: true });
    }
  });
});
